import { reporting } from '../../../evals/scripted-provider'
import { afterEach, describe, expect, it } from 'vitest'
import { hasCompleteCoverage } from '@rook/core'
import { pathFiltersError, reviewWith, runEffect } from '../src/index'
import type { ReviewCheckpoint, ReviewOptions } from '../src/index'
import { exclusionReason, buildPolicy } from '../src/policy'
import { makeReader, prepare } from '../src/snapshot'
import { candidate, makeRepo, planned, startScriptedProvider, statuses, textOf } from './helpers'

const dispose: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const fn of dispose.splice(0).reverse()) {
    await fn()
  }
})

async function fixture(spec: Parameters<typeof makeRepo>[0], script = planned({})) {
  const repo = makeRepo(spec)
  dispose.push(repo.cleanup)
  const provider = await startScriptedProvider(script)
  dispose.push(() => provider.close())
  const input = {
    cwd: repo.dir,
    base: 'main',
    head: 'feature',
    model: { baseUrl: provider.baseUrl, model: 'fixture' },
  }
  const run = async (options: ReviewOptions = {}) => {
    const cursors: Array<ReviewCheckpoint> = []
    let diff = ''
    const result = await runEffect(
      reviewWith(
        {
          ...input,
          onContext: (c) => {
            diff = c.diff
          },
        },
        { ...options, onCheckpoint: (c) => cursors.push(c) },
      ),
    )
    expect(cursors).toHaveLength(1)
    return { result, diff, cursor: cursors[0] }
  }
  return { input, provider, run }
}

describe('review continuations', () => {
  it('covers an immutable PR over fresh, bounded passes and never investigates an already completed file', async () => {
    const { run, provider } = await fixture({
      base: { 'README.md': 'start\n' },
      changes: [
        {
          'a.ts': 'const secretMarkerA=1\n',
          'b.ts': 'const secretMarkerB=1\n',
          'c.ts': 'const secretMarkerC=1\n',
          'd.ts': 'const secretMarkerD=1\n',
          'e.ts': 'const secretMarkerE=1\n',
          'bun.lock': 'generated\n',
        },
      ],
    })
    const seen = new Set<string>()
    let resume: ReviewCheckpoint | undefined
    for (const pass of [1, 2, 3]) {
      const before = provider.requests.length
      const { result, diff, cursor } = await run({ budget: { maxFiles: 2 }, resume })
      expect(result.complete).toBe(pass === 3)
      expect(hasCompleteCoverage(result)).toBe(pass === 3)
      expect(cursor).toMatchObject({
        totalFiles: 5,
        completedFiles: Math.min(pass * 2, 5),
        reviewedLines: Math.min(pass * 2, 5),
        canContinue: pass < 3,
      })
      const sent = provider.requests
        .slice(before)
        .flatMap((r) => r.messages.map(textOf))
        .join('\n')
      for (const marker of seen) {
        expect(sent).not.toContain(marker)
      }
      for (const m of diff.matchAll(/secretMarker[A-E]/g)) {
        expect(seen.has(m[0])).toBe(false)
        seen.add(m[0])
      }
      expect(JSON.stringify(cursor)).not.toContain('secretMarker')
      expect(cursor.files).toEqual([[0, -cursor.completedFiles]])
      resume = structuredClone(cursor)
    }
    expect(seen.size).toBe(5)
    await expect(run({ resume })).rejects.toThrow(/new review/i)
  })

  it('bounds the number of files per reply on a wide-window continuation without losing small files', async () => {
    const changes = Object.fromEntries(
      Array.from({ length: 42 }, (_, i) => [`lib/file-${i}.ts`, `export const v${i} = ${i}\n`]),
    )
    const { input, run, provider } = await fixture({
      base: { 'README.md': 'start\n' },
      changes: [changes],
    })
    const { cursor } = await run({ budget: { maxFiles: 1 } })
    const before = provider.requests.length
    const result = await runEffect(
      reviewWith(
        { ...input, model: { ...input.model, contextWindowTokens: 1_000_000 } },
        { resume: cursor },
      ),
    )
    const parts = provider.requests
      .slice(before)
      .filter((r) => !reporting(r))
      .map(
        (r) =>
          r.messages
            .map(textOf)
            .join('\n')
            .match(/^### File \d+:/gm)?.length ?? 0,
      )
      .filter(Boolean)
    expect(parts).toEqual([16, 16, 9])
    expect(result.complete).toBe(true)
  })

  it.each(['direct', 'report-only'])(
    'does not assume coverage after a %s no-tool answer omits files',
    async (kind) => {
      let resumed = false
      const { run, input, provider } = await fixture(
        {
          base: { 'README.md': 'start\n' },
          changes: [{ 'a.ts': 'const a = 1\n', 'b.ts': 'const b = 2\n', 'c.ts': 'const c = 3\n' }],
        },
        (req, index) => {
          if (!resumed) {
            return planned({})(req, index)
          }
          if (kind === 'report-only' && !reporting(req)) {
            return { content: 'done' }
          }
          return {
            review: {
              summary: 'already checked',
              candidates: [],
              walkthrough: [],
              ...statuses(
                req.messages
                  .map(textOf)
                  .join('\n')
                  .match(/^### File \d+: /gm)?.length ?? 0,
                req.messages.map(textOf).join('\n').includes('## Focused follow-up') ? [] : [1],
              ),
            },
          }
        },
      )
      const root = await run({ budget: { maxFiles: 1 } })
      resumed = true
      const start = provider.requests.length
      const events: Array<string> = []
      const partial = await runEffect(
        reviewWith(
          { ...input, onProgress: (p) => events.push(p.message) },
          { resume: root.cursor },
        ),
      )
      expect(partial.complete).toBe(false)
      expect(partial.coverage).toMatchObject({
        groupsCompleted: 0,
        filesCompleted: 1,
        filesPlanned: 2,
        reviewedLines: 1,
      })
      expect(partial.diagnostics?.stops).toContainEqual({
        stage: 'investigation',
        code: 'needs-context',
      })
      expect(events.some((e) => e.includes('Checked 1 of 2'))).toBe(true)
      expect(provider.requests.length - start).toBe(kind === 'direct' ? 2 : 4)
      expect(provider.requests.at(-1)?.messages.map(textOf).join('\n')).toContain(
        '## Focused follow-up',
      )
      expect(provider.requests[start].messages.map(textOf).join('\n')).toContain(
        'include each numbered File once',
      )
    },
  )

  it('keeps an explicit empty direct assessment pending instead of treating its summary as coverage', async () => {
    const { run } = await fixture(
      {
        base: { 'README.md': 'start\n' },
        changes: [{ 'a.ts': 'const a = 1\n', 'b.ts': 'const b = 2\n' }],
      },
      (req) => ({
        review: {
          summary: 'done',
          walkthrough: [],
          candidates: [],
          ...statuses(
            req.messages
              .map(textOf)
              .join('\n')
              .match(/^### File \d+: /gm)?.length ?? 0,
            req.messages.map(textOf).join('').includes('b.ts') ? [] : [1],
          ),
        },
      }),
    )
    const first = await run({ budget: { maxFiles: 1 } })
    const second = await run({ resume: first.cursor })
    expect(second.result.complete).toBe(false)
    expect(second.cursor).toMatchObject({ completedFiles: 1, canContinue: true })
    expect(second.result.coverage?.filesCompleted).toBe(0)
  })

  it('leaves room for an assessment after two read batches, retaining an unchanged cursor on insufficient evidence', async () => {
    let phase: 'initial' | 'insufficient' | 'assessed' = 'initial'
    const batches: Array<number> = []
    const { run } = await fixture(
      {
        base: { 'README.md': 'one\ntwo\nthree\nfour\nfive\n' },
        changes: [{ 'a.ts': 'const a = 1\n', 'b.ts': 'const b = 2\n' }],
      },
      (req) => {
        const rounds = req.messages.filter((m) => m.role === 'tool').length
        if (!reporting(req)) {
          if (phase === 'initial') {
            return { content: 'done' }
          }
          return {
            toolCalls: [
              {
                name: 'readFile',
                arguments: {
                  path: rounds === 0 ? 'b.ts' : 'README.md',
                  startLine: rounds || 1,
                  endLine: rounds || 1,
                },
              },
            ],
          }
        }
        if (phase !== 'initial') {
          expect(reporting(req)).toBe(true)
          batches.push(rounds)
        }
        return {
          review: {
            summary: 'Assessment',
            walkthrough: [],
            candidates: [],
            ...statuses(1, phase === 'insufficient' ? [] : [1]),
          },
        }
      },
    )
    const first = await run({ budget: { maxFiles: 1 } })
    phase = 'insufficient'
    const stalled = await run({ resume: first.cursor, maxInvestigationTurns: 2 })
    expect(stalled.cursor).toEqual(first.cursor)
    expect(stalled.result.complete).toBe(false)
    expect(stalled.result.coverage?.reviewedLines).toBe(0)
    phase = 'assessed'
    const end = await run({ resume: stalled.cursor })
    expect(end.cursor).toMatchObject({ canContinue: false, completedFiles: 2, reviewedLines: 2 })
    expect(end.result.complete).toBe(true)
    expect(batches).toEqual([2, 6])
  })

  it('points a later pass at a previously reviewed consumer without resending the diff or naming excluded paths', async () => {
    const { run, provider } = await fixture({
      base: { 'README.md': 'start\n' },
      changes: [
        {
          'src/caller.ts': "import { x } from './value'\nconst alreadyReviewed = x()\n",
          'src/value.ts': 'export const x = () => null\n',
          'src/ignored.ts': "import { x } from './value'\nconst excludedMarker = x()\n",
        },
      ],
    })
    const pathFilters = ['!src/ignored.ts']
    const a = await run({ budget: { maxFiles: 1 }, pathFilters })
    expect(a.cursor.links).toEqual([[0, 1]])
    const before = provider.requests.length
    const b = await run({ pathFilters, resume: structuredClone(a.cursor) })
    const prompt = provider.requests[before].messages.map(textOf).join('\n')
    expect(prompt).toContain('"src/caller.ts" imports "src/value.ts"')
    expect(prompt).not.toContain('alreadyReviewed')
    expect(prompt).not.toContain('excludedMarker')
    expect(prompt).not.toContain('"src/ignored.ts" imports')
    expect(b.result.complete).toBe(true)
  })

  const contracts = {
    base: { 'README.md': 'start\n' },
    changes: [
      {
        'src/caller.ts':
          "import { lookup } from './lookup'\nexport function render() { return lookup().name }\n",
        'src/ignored.ts': "import { lookup } from './lookup'\nconst excludedMarker = lookup()\n",
        'src/lookup.ts': 'export function lookup() { return null }\n',
      },
    ],
  }
  const boundary = candidate({
    path: 'src/caller.ts',
    line: 2,
    title: 'Missing lookup crashes render',
    evidence: ['src/caller.ts:2 uses name', 'src/lookup.ts:1 can return null'],
  })
  const filters = ['!src/ignored.ts']
  const noIssues = planned({})
  const crossCheck = planned({
    turns: [[{ name: 'getDiff', arguments: { path: 'src/caller.ts' } }]],
    final: { summary: 'The lookup contract changed.', walkthrough: [], candidates: [boundary] },
  })

  it('checks both ends across passes and verifies a real earlier anchor without double credit', async () => {
    const { run, provider } = await fixture(contracts, (req, index) => {
      const prompt = req.messages.map(textOf).join('\n')
      return (prompt.includes('## Cross-part check') ? crossCheck : noIssues)(req, index)
    })
    const first = await run({ pathFilters: filters, budget: { maxFiles: 1 } })
    expect(first.result.diagnostics?.stages.synthesis.requests).toBe(0)
    expect(first.cursor.links).toEqual([[0, 1]])
    const start = provider.requests.length
    const last = await run({ pathFilters: filters, resume: structuredClone(first.cursor) })
    const texts = provider.requests
      .slice(start)
      .map((req, index) => req.messages.map(textOf).join('\n'))
    expect(texts[0]).not.toContain('return lookup().name')
    const prompt = texts.find((t) => t.includes('## Cross-part check'))
    expect(prompt).toContain('Use files: [] in finishReview')
    expect(prompt).not.toContain('Mark checked only after')
    expect(prompt).toContain('+2 export function render() { return lookup().name }')
    expect(prompt).toContain('+1 export function lookup() { return null }')
    expect(texts.join('\n')).not.toContain('excludedMarker')
    expect(texts.some((t) => t.includes('### src/caller.ts (added)'))).toBe(true)
    const verifier = texts.find((t) => t.includes('independent verifier'))
    expect(verifier).toContain('## Source excerpts')
    expect(verifier).toContain('return lookup().name')
    expect(verifier).toContain('return null')
    expect(verifier).not.toContain('## Cross-part check')
    expect(last.result.complete).toBe(true)
    expect(last.result.findings).toMatchObject([{ path: 'src/caller.ts', line: 2 }])
    expect(last.result.coverage).toMatchObject({ filesCompleted: 1, reviewedLines: 1 })
    expect(last.cursor).toMatchObject({ completedFiles: 2, reviewedLines: 3 })
    expect(last.diff).not.toContain('src/caller.ts')
  })

  it('rejects invalid anchors and one-sided evidence, and respects a negative independent verdict', async () => {
    const script = planned({
      verdict: 'rejected',
      final: {
        summary: 'checked',
        walkthrough: [],
        candidates: [
          { ...boundary, line: 8 },
          { ...boundary, evidence: ['src/caller.ts:2 only'] },
          boundary,
        ],
      },
    })
    const { run } = await fixture(contracts, (req, index) =>
      req.messages
        .map(textOf)
        .join('\n')
        .match(/## Cross-part check|independent verifier/)
        ? script(req, index)
        : noIssues(req, index),
    )
    const first = await run({ pathFilters: filters, budget: { maxFiles: 1 } })
    const last = await run({ pathFilters: filters, resume: first.cursor })
    expect(last.result.findings).toEqual([])
    expect(last.result.rejected.map((r) => r.reason)).toEqual([
      expect.stringContaining('not an added line'),
      expect.stringContaining('both sides'),
      expect.stringContaining('Ruled out during verification'),
    ])
  })

  it('keeps an unresolved earlier anchor retryable and completes it after a checkpoint round trip', async () => {
    let undecided = true
    const { run } = await fixture(contracts, (req, index) => {
      const prompt = req.messages.map(textOf).join('\n')
      if (prompt.includes('independent verifier') && req.response_format && undecided) {
        return {
          content: JSON.stringify({
            verdict: 'insufficient',
            reason: 'Needs another check.',
            evidence: [],
          }),
        }
      }
      return (prompt.includes('## Cross-part check') ? crossCheck : noIssues)(req, index)
    })
    const first = await run({ pathFilters: filters, budget: { maxFiles: 1 } })
    const second = await run({
      pathFilters: filters,
      resume: first.cursor,
      maxVerificationTurns: 0,
    })
    expect(second.result.complete).toBe(false)
    expect(second.result.findings).toHaveLength(0)
    expect(second.cursor).toMatchObject({ canContinue: true, completedFiles: 2, reviewedLines: 3 })
    undecided = false
    const last = await run({ pathFilters: filters, resume: structuredClone(second.cursor) })
    expect(last.result.complete).toBe(true)
    expect(last.result.findings).toMatchObject([{ path: 'src/caller.ts', line: 2 }])
    expect(last.cursor).toMatchObject({ completedFiles: 2, reviewedLines: 3 })
  })

  it('stops asking for another pass when evidence outside the repository stays missing', async () => {
    const outside = [
      { name: 'readFile', arguments: { path: 'node_modules/@acme/dialogs/index.js' } },
    ]
    const { run } = await fixture(contracts, (req, index) => {
      const prompt = req.messages.map(textOf).join('\n')
      if (!prompt.includes('independent verifier')) {
        return (prompt.includes('## Cross-part check') ? crossCheck : noIssues)(req, index)
      }
      return req.messages.some((m) => m.role === 'tool')
        ? {
            content: JSON.stringify({
              verdict: 'insufficient',
              reason: 'The package source could not be read.',
              evidence: [],
            }),
          }
        : { toolCalls: outside }
    })
    const first = await run({ pathFilters: filters, budget: { maxFiles: 1 } })
    // Deferred before any real check, so the next pass is its first.
    const deferred = await run({
      pathFilters: filters,
      resume: first.cursor,
      maxVerificationTurns: 0,
    })
    expect(deferred.cursor.pending?.[0]?.undecided).toBeUndefined()
    const second = await run({ pathFilters: filters, resume: structuredClone(deferred.cursor) })
    expect(second.result.complete).toBe(false)
    expect(second.result.coverage?.unverified).toBe(1)
    expect(second.cursor.pending?.[0]?.undecided).toBe(true)
    // No room for tools in this pass says nothing about the claim.
    const starved = await run({
      pathFilters: filters,
      resume: structuredClone(second.cursor),
      maxVerificationTurns: 0,
    })
    expect(starved.result.complete).toBe(false)
    const last = await run({ pathFilters: filters, resume: structuredClone(starved.cursor) })
    expect(last.result.complete).toBe(true)
    expect(last.result.coverage?.unverified).toBeUndefined()
    expect(last.result.findings).toEqual([])
    expect(last.result.rejected).toMatchObject([
      { reason: expect.stringMatching(/^Not confirmed\. The package source/) },
    ])
    expect(last.cursor.canContinue).toBe(false)
  })

  it('will not let an ordinary investigator cite an earlier diff opened only for reconciliation', async () => {
    const ordinary = planned({
      final: { summary: 'Checked', walkthrough: [], candidates: [boundary] },
    })
    const { run } = await fixture(contracts, (req, index) => {
      const prompt = req.messages.map(textOf).join('\n')
      return (
        prompt.includes('export function lookup') && !prompt.includes('## Cross-part check')
          ? ordinary
          : noIssues
      )(req, index)
    })
    const first = await run({ pathFilters: filters, budget: { maxFiles: 1 } })
    const second = await run({ pathFilters: filters, resume: first.cursor })
    expect(second.result.rejected).toMatchObject([
      { reason: expect.stringContaining('not one of the reviewed changed files') },
    ])
    expect(second.result.findings).toHaveLength(0)
  })

  it('will not spend a verification reserve on an optional cross-pass review', async () => {
    const { run, provider } = await fixture(contracts)
    const first = await run({ pathFilters: filters, budget: { maxFiles: 1 } })
    const start = provider.requests.length
    const last = await run({
      pathFilters: filters,
      resume: first.cursor,
      budget: { maxRequests: 3 },
    })
    expect(provider.requests.length - start).toBeLessThanOrEqual(3)
    expect(last.result.diagnostics?.stages.synthesis.requests).toBe(0)
    expect(last.result.complete).toBe(true)
  })

  it('does not reissue previously verified anchors from the same immutable series', async () => {
    const already = planned({
      final: { summary: 'Checked', walkthrough: [], candidates: [boundary] },
    })
    const { run } = await fixture(contracts, (req, index) =>
      req.messages
        .map(textOf)
        .join('\n')
        .match(/## Cross-part check|return lookup\(\).name|independent verifier/)
        ? already(req, index)
        : noIssues(req, index),
    )
    const first = await run({ pathFilters: filters, budget: { maxFiles: 1 } })
    expect(first.result.findings).toHaveLength(1)
    expect(first.cursor.reported).toEqual([
      [0, 2, expect.any(String), expect.stringMatching(/^[0-9a-f]{64}$/)],
    ])
    const last = await run({ pathFilters: filters, resume: structuredClone(first.cursor) })
    expect(last.result.findings).toEqual([])
    expect(last.result.rejected).toMatchObject([
      { reason: expect.stringContaining('already reported') },
    ])
    expect(last.result.diagnostics?.stages.verification.requests).toBe(0)
  })

  it('does not suppress a new failure found across passes under an earlier title and anchor', async () => {
    const other = {
      ...boundary,
      trigger: 'The lookup returns a user without a name.',
      consequence: 'The rendered label is undefined.',
    }
    const firstReport = planned({
      final: { summary: 'First look', walkthrough: [], candidates: [boundary] },
    })
    const later = planned({
      final: { summary: 'Cross-file check', walkthrough: [], candidates: [boundary, other] },
    })
    const { run } = await fixture(contracts, (req, i) => {
      const text = req.messages.map(textOf).join('\n')
      if (text.includes('## Cross-part check')) {
        return later(req, i)
      }
      return (text.includes('return lookup().name') ? firstReport : noIssues)(req, i)
    })
    const first = await run({ pathFilters: filters, budget: { maxFiles: 1 } })
    expect(first.result.findings).toHaveLength(1)
    const last = await run({ pathFilters: filters, resume: structuredClone(first.cursor) })
    expect(last.result.complete).toBe(true)
    expect(last.result.findings.map((f) => f.failureScenario)).toEqual([
      `${other.trigger} ${other.consequence}`,
    ])
    expect(last.result.rejected).toMatchObject([
      { reason: expect.stringContaining('already reported') },
    ])
    expect(last.cursor.reported).toHaveLength(2)
  })

  it('verifies a second issue on a line whose first issue an earlier pass reported', async () => {
    const nullReturn = candidate({ line: 1, evidence: ['src/users.ts:1 returns null'] })
    const overflow = candidate({
      line: 1,
      title: 'Overflow when the id is negative',
      evidence: ['src/users.ts:1 returns null'],
    })
    const { run } = await fixture(
      {
        base: { 'README.md': 'test\n' },
        changes: [{ 'src/users.ts': 'return null\n', 'src/a.ts': 'unrelated\n' }],
      },
      planned({
        final: { summary: 'two files', walkthrough: [], candidates: [nullReturn, overflow] },
      }),
    )
    // One verification: the first issue is confirmed, the second stays unverified.
    const first = await run({ budget: { maxVerifications: 1 } })
    expect(first.result.findings.map((f) => f.title)).toEqual(['findUser can return null'])
    expect(first.result.complete).toBe(false)
    expect(first.cursor.reported).toEqual([[1, 1, 'finduser can return null', expect.any(String)]])
    expect(first.cursor.canContinue).toBe(true)
    // Verification resumes directly, even if a fresh investigator would report nothing.
    const next = await run({ resume: structuredClone(first.cursor) })
    expect(next.result.findings.map((f) => f.title)).toEqual(['Overflow when the id is negative'])
    expect(next.result.rejected).toEqual([])
    expect(next.result.diagnostics?.stages.investigation.requests).toBe(0)
    expect(next.result.complete).toBe(true)
    expect(next.cursor.reported).toEqual([
      [1, 1, 'finduser can return null', expect.any(String)],
      [1, 1, 'overflow when the id is negative', expect.any(String)],
    ])
  })

  it('resumes a distinct failure even when a confirmed issue has the same line and title', async () => {
    const first = candidate({ path: 'a.ts', line: 1, evidence: ['a.ts:1'] })
    const second = {
      ...first,
      trigger: 'An expired cached user.',
      consequence: 'The lookup returns stale data.',
    }
    const { run } = await fixture(
      { base: { 'README.md': 'start\n' }, changes: [{ 'a.ts': 'const bad = 1\n' }] },
      planned({ final: { summary: 'Two cases.', walkthrough: [], candidates: [first, second] } }),
    )
    const initial = await run({ budget: { maxVerifications: 1 } })
    expect(initial.result.findings).toHaveLength(1)
    expect(initial.cursor.pending).toMatchObject([{ candidate: second }])
    const next = await run({ resume: structuredClone(initial.cursor) })
    expect(next.result.findings).toMatchObject([
      { failureScenario: `${second.trigger} ${second.consequence}` },
    ])
    expect(next.result.complete).toBe(true)
    expect(next.result.diagnostics?.stages.investigation.requests).toBe(0)
  })

  it('matches an anchor from an older checkpoint by line alone, as that checkpoint was written', async () => {
    const nullReturn = candidate({ line: 1, evidence: ['src/users.ts:1 returns null'] })
    const { run } = await fixture(
      {
        base: { 'README.md': 'test\n' },
        changes: [{ 'src/users.ts': 'return null\n', 'src/a.ts': 'unrelated\n' }],
      },
      planned({ final: { summary: 'two files', walkthrough: [], candidates: [nullReturn] } }),
    )
    const first = await run({ budget: { maxVerifications: 0 } })
    expect(first.cursor.canContinue).toBe(true)
    // Before titles were stored, a pass kept one issue per line, so the line names the issue.
    const older = {
      ...structuredClone(first.cursor),
      reported: [[1, 1]] as Array<[number, number]>,
    }
    const next = await run({ resume: older })
    expect(next.result.findings).toEqual([])
    expect(next.result.rejected).toMatchObject([
      { reason: expect.stringContaining('already reported') },
    ])
    expect(next.cursor.reported).toEqual([[1, 1]])
    // A title longer than Rook stores, or an anchor outside the change, is not a checkpoint
    // Rook wrote.
    const anchors: Array<[number, number, string]> = [
      [1, 1, 'x'.repeat(500)],
      [99, 1, 'finduser can return null'],
      [1, 0, 'finduser can return null'],
    ]
    for (const anchor of anchors) {
      const broken = { ...structuredClone(first.cursor), reported: [anchor] }
      await expect(run({ resume: broken })).rejects.toThrow(/Invalid review checkpoint/)
    }
  })

  it('reads legacy title checkpoints and rejects malformed failure keys', async () => {
    const { run } = await fixture(contracts, (req, i) => {
      const prompt = req.messages.map(textOf).join('\n')
      return (prompt.includes('## Cross-part check') ? crossCheck : noIssues)(req, i)
    })
    const first = await run({ pathFilters: filters, budget: { maxFiles: 1 } })
    const title = 'missing lookup crashes render'
    const legacy = await run({
      pathFilters: filters,
      resume: { ...first.cursor, reported: [[0, 2, title]] },
    })
    expect(legacy.result.findings).toEqual([])
    expect(legacy.result.rejected[0].reason).toContain('already reported')
    await expect(
      run({
        pathFilters: filters,
        resume: { ...first.cursor, reported: [[0, 2, title, 'not a key']] },
      }),
    ).rejects.toThrow(/Invalid review checkpoint/)
  })

  it('resumes a single long hunk at the next changed line with absolute head coordinates', async () => {
    const count = 140
    const content =
      Array.from({ length: count }, (_, i) => `export const n_${i + 1} = 'marker_${i + 1}'`).join(
        '\n',
      ) + '\n'
    const { run, provider } = await fixture({
      base: { 'README.md': 'start\n' },
      changes: [{ 'src/large.ts': content }],
    })
    let resume: ReviewCheckpoint | undefined
    const ids: Array<number> = []
    for (let n = 0; n < 10; n++) {
      const first = provider.requests.length
      const { cursor, result } = await run({ budget: { maxFileDiffBytes: 1300 }, resume })
      const prompt = provider.requests[first].messages.map(textOf).join('\n')
      for (const m of prompt.matchAll(/^\s*(\d+) \+ export const n_(\d+) /gm)) {
        expect(Number(m[1])).toBe(Number(m[2]))
        ids.push(Number(m[1]))
      }
      expect(cursor.reviewedLines).toBe(ids.length)
      if (result.complete) {
        expect(cursor.completedFiles).toBe(1)
        break
      }
      expect(cursor.completedFiles).toBe(0)
      expect(cursor.canContinue).toBe(true)
      resume = cursor
    }
    expect(ids).toEqual(Array.from({ length: count }, (_, i) => i + 1))
  })

  it('keeps coverage and retries just the saved candidate, not its entire file', async () => {
    const { run } = await fixture(
      {
        base: { 'README.md': 'test\n' },
        changes: [{ 'src/users.ts': 'return null\n', 'src/a.ts': 'unrelated\n' }],
      },
      planned({
        final: {
          summary: 'two files',
          walkthrough: [],
          candidates: [candidate({ line: 1, evidence: ['src/users.ts:1 returns null'] })],
        },
      }),
    )
    const first = await run({ budget: { maxVerifications: 0 } })
    expect(first.result.complete).toBe(false)
    expect(first.cursor).toMatchObject({ completedFiles: 2, canContinue: true, reviewedLines: 2 })
    const next = await run({ resume: structuredClone(first.cursor) })
    expect(next.diff).not.toContain('unrelated')
    expect(next.result.diagnostics?.stages.investigation.requests).toBe(0)
    expect(next.result.findings).toHaveLength(1)
    expect(next.result.complete).toBe(true)
    expect(next.cursor.reviewedLines).toBe(2)
  })

  it('never loses a single-file pending claim or turns a stalled verification into a pass', async () => {
    const issue = candidate({ line: 1, evidence: ['src/users.ts:1'] })
    const { run, provider } = await fixture(
      { base: { 'README.md': 'start\n' }, changes: [{ 'src/users.ts': 'return null\n' }] },
      planned({ final: { summary: 'change', walkthrough: [], candidates: [issue] } }),
    )
    const first = await run({ budget: { maxVerifications: 0 } })
    expect(first.cursor).toMatchObject({ completedFiles: 1, canContinue: true, reviewedLines: 1 })
    const before = provider.requests.length
    const stalled = await run({ resume: first.cursor, budget: { maxVerifications: 0 } })
    expect(stalled.result.complete).toBe(false)
    expect(stalled.cursor).toEqual(first.cursor)
    await expect(
      run({
        resume: {
          ...first.cursor,
          pending: [{ candidate: { ...issue, severity: 'major', path: '../bad' }, offset: 0 }],
        },
      }),
    ).rejects.toThrow(/checkpoint/)
    expect(provider.requests).toHaveLength(before)
    const last = await run({ resume: stalled.cursor })
    expect(last.result.complete).toBe(true)
    expect(last.result.findings).toHaveLength(1)
    expect(last.cursor.pending).toBeUndefined()
    expect(
      provider.requests
        .slice(before)
        .every((r) => textOf(r.messages[0]).includes('independent verifier')),
    ).toBe(true)
  })

  it('checks a saved claim from a previous page while reviewing new files', async () => {
    const spec = {
      base: { 'README.md': 'start\n' },
      changes: [{ 'a.ts': 'const bad = 1\n', 'b.ts': 'const next = 2\n' }],
    }
    const issue = candidate({ path: 'a.ts', line: 1, evidence: ['a.ts:1'] })
    const firstPlan = planned({ final: { summary: 'First', walkthrough: [], candidates: [issue] } })
    const secondPlan = planned({})
    let resumed = false
    const { run, provider } = await fixture(spec, (req, i) =>
      (resumed ? secondPlan : firstPlan)(req, i),
    )
    const first = await run({ budget: { maxFiles: 1, maxVerifications: 0 } })
    expect(first.cursor.completedFiles).toBe(1)
    const before = provider.requests.length
    resumed = true
    const next = await run({ resume: first.cursor })
    expect(next.result.complete).toBe(true)
    expect(next.cursor.reviewedLines).toBe(2)
    expect(next.result.findings).toMatchObject([{ path: 'a.ts' }])
    const calls = provider.requests.slice(before).map((r) => r.messages.map(textOf).join('\n'))
    expect(calls[0]).not.toContain('const bad')
    expect(calls.find((t) => t.includes('independent verifier'))).toContain('const bad')
  })

  it('retains the original change size on a small tail but never overrides a lower operator or chain cap', async () => {
    const { input, run } = await fixture({
      base: { 'README.md': 'start\n' },
      changes: [{ 'a.ts': 'const a = 1\n', 'b.ts': 'const b = 2\n' }],
    })
    const { cursor } = await run({ budget: { maxFiles: 1 } })
    expect(cursor.inventoryTokens).toBeGreaterThan(0)
    const resume = { ...cursor, inventoryTokens: 442_779 }
    const messages: Array<string> = []
    const review = { ...input, onProgress: (p: { message: string }) => messages.push(p.message) }
    const next = await runEffect(reviewWith(review, { resume }))
    expect(next.complete).toBe(true)
    expect(messages.some((m) => m.includes('4,000,000 tokens'))).toBe(true)
    messages.length = 0
    await runEffect(
      reviewWith(review, { resume, budget: { maxTokens: 700_000 }, adaptive: ['maxTokens'] }),
    )
    expect(messages.some((m) => m.includes('700,000 tokens'))).toBe(true)
    messages.length = 0
    await runEffect(reviewWith(review, { resume, budget: { maxTokens: 100_000 } }))
    expect(messages.some((m) => m.includes('Large change: up to'))).toBe(false)
    const legacy = { ...cursor }
    delete legacy.inventoryTokens
    expect((await run({ resume: legacy })).result.complete).toBe(true)
    await expect(run({ resume: { ...cursor, inventoryTokens: -1 } })).rejects.toThrow(/checkpoint/)
  })

  it('refuses a stale revision, provider, policy, or malformed cursor before any model request', async () => {
    const { run, input, provider } = await fixture({
      base: { 'README.md': 'start\n' },
      changes: [{ 'a.ts': 'a\n', 'b.ts': 'b\n' }],
      mainAfter: { 'README.md': 'changed\n' },
    })
    const { cursor } = await run({ budget: { maxFiles: 1 } })
    const sent = provider.requests.length
    await expect(run({ resume: cursor, pathFilters: ['!a.ts'] })).rejects.toThrow(/changed/)
    await expect(run({ resume: { ...cursor, files: [[700, -1]] } })).rejects.toThrow(/checkpoint/)
    await expect(
      runEffect(reviewWith({ ...input, base: 'main~1' }, { resume: cursor })),
    ).rejects.toThrow(/changed/)
    await expect(
      runEffect(
        reviewWith({ ...input, model: { ...input.model, model: 'other' } }, { resume: cursor }),
      ),
    ).rejects.toThrow(/changed/)
    expect(provider.requests).toHaveLength(sent)
  })
})

describe('operator path_filters', () => {
  it('intersects positive filters with each trusted CodeRabbit format and keeps exclusions enforced', () => {
    for (const yaml of [
      'reviews:\n  path_filters: ["src/**", "!src/secret/**"]',
      'version: 3\nreviews:\n  behavior:\n    path_filters: ["src/**", "!src/secret/**"]',
    ]) {
      const policy = buildPolicy(new Map([['.coderabbit.yaml', yaml]]), undefined, [
        '**/*.ts',
        '!src/temp/**',
      ])
      expect(policy.errors).toEqual([])
      expect(exclusionReason(policy, 'src/ok.ts')).toBeUndefined()
      for (const path of [
        'src/file.js',
        'other/test.ts',
        'src/secret/key.ts',
        'src/temp/test.ts',
        'src/.env',
      ]) {
        expect(exclusionReason(policy, path)).toBeDefined()
      }
    }
    for (const text of ['!', '!!src/**', '../p', '/root', '\n', 'x'.repeat(257)]) {
      expect(pathFiltersError([text])).toBeDefined()
    }
  })

  it('checks both sides of renames and all read tools even if the denied rename falls after the first page', async () => {
    const { input } = await fixture({
      base: { 'blocked.txt': 'private_canary\n' },
      changes: [{ 'a.ts': 'visible\n', 'blocked.txt': null, 'z.txt': 'private_canary\n' }],
    })
    const snap = await runEffect(
      prepare({ ...input, pathFilters: ['!blocked.txt'], continuation: { profile: 'fixture' } }),
    )
    expect(snap.unifiedDiff).not.toContain('private_canary')
    const reader = makeReader(snap)
    expect(await runEffect(reader.lines('head', 'z.txt'))).toMatch(/excluded/)
    expect(await runEffect(reader.search('private_canary', undefined, 'head'))).not.toContain(
      'z.txt',
    )
    expect(await runEffect(reader.findFiles('**/*.txt', 'head'))).not.toContain('z.txt')
    expect(reader.getDiff('z.txt')).not.toContain('private_canary')
  })
})
