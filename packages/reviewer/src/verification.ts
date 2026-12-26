// Screen and check individual claims in fresh conversations. Only confirmed issues become findings.
import type { FollowUp, Finding, ReviewResult, ReviewStopCode } from '@rook/core'
import { checkReplacement } from '@rook/core'
import { Effect, Ref, Schema } from 'effect'
import { Chat } from 'effect/ai'
import type { LanguageModel, Response, AiError } from 'effect/ai'
import { STOP_TEXT, plural, sameCandidate, selectCandidates, sentence } from './assemble'
import { estimateSchema, estimateText, isContextOverflow } from './context'
import { boundCandidate, boundExplanation, correctedOf, reportProblem } from './candidates'
import { wasReported } from './checkpoint'
import { patchFor } from './git'
import type { PendingClaim } from './checkpoint'
import type { Issue } from './memory'
import type { AddressedProof } from './follow-up'
import { excerptsFor, isLocated, parseLocation } from './excerpts'
import { describeError } from './model'
import { exclusionReason } from './policy'
import type { Candidate } from './prompts'
import {
  FINAL_VERDICT,
  FINAL_VERDICT_STOPPED,
  FINAL_VERDICT_TIGHT,
  FINAL_RECHECK,
  FINAL_RECHECK_STOPPED,
  RECHECK_SYSTEM,
  Recheck,
  VERIFIER_SYSTEM,
  PlainVerdict,
  Verdict,
  verifierPrompt,
} from './prompts'
import { noteStop, setStage } from './run'
import { CHECK, FINAL_OUTPUT, ROUND_OUTPUT, jobCeiling, leftUnder, roundStop } from './schedule'
import type { Ceiling } from './schedule'
import { claimSnapshot, makeReader, MAX_TOOL_LINE } from './snapshot'
import type { Reader, Snapshot } from './snapshot'
import {
  ReviewFailure,
  codeOf,
  flagOf,
  VERDICT_TOKENS,
  usageNow,
  hardStop,
  costsOf,
  makeTalk,
  investigate,
  decodeVerdict,
  directAnswer,
  structured,
  byDeadline,
} from './conversation'
import type { Engine } from './conversation'
import type { ToolScope } from './tools'
import type { Work } from './coverage'
import type { ReviewInput, ReviewOptions } from './review'

/**
 * Check that a located evidence entry points at readable, allowed lines of the snapshot.
 * Returns a rejection reason or undefined. The description after the location is model text and
 * is not checked here; the verifier is asked to read every cited location.
 */
const checkLocation = (snap: Snapshot, reader: Reader, entry: string) =>
  Effect.gen(function* () {
    const loc = parseLocation(reader, entry)
    if (!loc) {
      return 'its evidence has no file location'
    }
    if (exclusionReason(snap.policy, loc.path) !== undefined) {
      return 'its evidence cites an excluded file'
    }
    const lines = yield* reader.lines(loc.rev, loc.path)
    if (typeof lines === 'string') {
      return `its evidence cites ${loc.path}, which could not be read (${lines})`
    }
    if (loc.start < 1 || loc.end < loc.start) {
      return `its evidence cites an invalid range ${loc.path}:${loc.start}${loc.end !== loc.start ? `-${loc.end}` : ''}`
    }
    if (loc.end > lines.length) {
      return `its evidence cites ${loc.path}:${loc.end}, past the end of the file`
    }
    return undefined
  })

/** Check a candidate against the snapshot. Returns a rejection reason or undefined. */
export const validate = (snap: Snapshot, reader: Reader, c: Candidate) =>
  Effect.gen(function* () {
    const problem = reportProblem(snap.files, reader.normalize(c.path), c)
    if (problem) {
      return problem.reason
    }
    for (const e of c.evidence.filter(isLocated)) {
      const reason = yield* checkLocation(snap, reader, e)
      if (reason) {
        return reason
      }
    }
    return undefined
  })

/**
 * Verifier locations only fill in up to this many entries, so the verification note that follows
 * stays among the first entries compact renderers show.
 */
const MAX_LOCATED_WITH_VERIFIER = 3

/**
 * Evidence published with a finding: the candidate's checked locations, plus verifier entries
 * whose locations also check out. Entries without a checkable location are dropped, so a published
 * location always exists in the reviewed snapshot.
 */
const publishedEvidence = (
  snap: Snapshot,
  reader: Reader,
  candidate: ReadonlyArray<string>,
  verifier: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const seen = new Set(candidate.flatMap((e) => (isLocated(e) ? [e.trim()] : [])))
    for (const raw of verifier) {
      const e = raw.trim()
      if (seen.size >= MAX_LOCATED_WITH_VERIFIER) {
        break
      }
      if (!seen.has(e) && isLocated(e) && (yield* checkLocation(snap, reader, e)) === undefined) {
        seen.add(e)
      }
    }
    return [...seen]
  })

const VERDICT_LABEL: Record<Verdict['verdict'], string> = {
  confirmed: 'Confirmed',
  rejected: 'Ruled out',
  insufficient: 'Not verified',
}
/** Share of the wall time kept free at the end to assemble a partial result. */
export const VERIFY_TIME_MARGIN = 0.03
/** Stops that belong to the claim, not to what this pass had left. Another check ends the same. */
const REPEATS: ReadonlySet<ReviewStopCode> = new Set([
  'context-unavailable',
  'no-progress',
  'turns',
])
type VerifyOutcome =
  | { kind: 'verdict'; verdict: Verdict; tight: boolean; stopped: ReviewStopCode | undefined }
  | { kind: 'skipped'; code: ReviewStopCode; reason: string }

/** Claims are screened before deduplication. Previous attempts cannot vote
 * a claim through verification or displace a valid claim with a broken one. */
export const verifyQueue = (
  e: Engine,
  snap: Snapshot,
  work: Work,
  input: ReviewInput,
  options: ReviewOptions,
) => {
  const { run, ctx } = e
  const { outline, hard, excerptBytes, diffBytes, links } = work
  const maxVerifyTurns = options.maxVerificationTurns ?? 6
  const confirmed: Array<{ finding: Finding; candidate: Candidate }> = []
  const rejected: ReviewResult['rejected'] = []
  const pending: Array<PendingClaim> = []
  const restored = new Map((snap.pass?.pending ?? []).map((job) => [job.candidate, job]))
  const checked: Array<Candidate> = []
  const notVerified = (
    c: Candidate,
    reason: string,
    code: ReviewStopCode | undefined,
    undecided = false,
  ) => {
    const offset = snap.pass?.offsets.get(links.paths.indexOf(c.path)) ?? 0
    pending.push({
      ...(restored.get(c) ?? { candidate: c, offset: Math.max(0, offset) }),
      ...(undecided ? { undecided: true as const } : null),
    })
    rejected.push({ title: c.title, reason: `Not verified because ${reason}` })
    if (code) {
      noteStop(run, code)
    }
  }
  // Screen at admission, so optional reads reserve checks for exactly the
  // same eligible claims that will be verified. Preserve cross-pass scope.
  const across = new Map<Candidate, { scope: Snapshot; reader: Reader }>()
  let waiting: Array<Candidate> = []
  const enqueue = (pool: ReadonlyArray<Candidate>, scope: Snapshot = snap) =>
    Effect.gen(function* () {
      const source = scope === snap ? e.reader : makeReader(scope)
      const screened: Array<{ candidate: Candidate; invalid: string | undefined }> = waiting.map(
        (candidate) => ({ candidate, invalid: undefined }),
      )
      for (const raw of pool) {
        const saved = restored.has(raw)
        const candidate = saved
          ? raw
          : { ...boundCandidate(raw), path: e.reader.normalize(raw.path) }
        let invalid = saved ? undefined : yield* validate(scope, source, candidate)
        if (!invalid && scope !== snap) {
          across.set(candidate, { scope, reader: source })
          const paths = new Set(
            candidate.evidence
              .map((entry) => parseLocation(source, entry)?.path)
              .filter((path) => path !== undefined),
          )
          if (!paths.has(candidate.path) || paths.size < 2) {
            invalid = 'it spans earlier passes but lacks evidence with a location on both sides'
          }
        }
        const index = links.paths.indexOf(candidate.path)
        if (
          !invalid &&
          index >= 0 &&
          wasReported(snap.pass?.reported ?? [], index, candidate, saved)
        ) {
          invalid = 'it was already reported in an earlier pass'
        }
        if (!invalid && checked.some((prev) => sameCandidate(prev, candidate))) {
          continue
        }
        // Only optional looks add claims after a confirmation. They word the same failure
        // differently, so match the line and don't check or post it twice.
        if (
          !invalid &&
          confirmed.some(
            ({ finding }) => finding.path === candidate.path && finding.line === candidate.line,
          )
        ) {
          continue
        }
        // A cut parent and its successful child may return the same answer.
        if (
          work.orphans.includes(raw) &&
          screened.some(
            (s) =>
              !s.invalid &&
              s.candidate.severity === candidate.severity &&
              sameCandidate(s.candidate, candidate),
          )
        ) {
          continue
        }
        screened.push({ candidate, invalid })
      }
      const selected = selectCandidates(
        screened,
        input.previous ?? [],
        snap.policy.settings.findLast((s) => s.key === 'profile')?.value === 'quiet',
      )
      rejected.push(...selected.rejected)
      waiting = selected.accepted
    })
  const drain = (limit = hard) =>
    Effect.gen(function* () {
      const previous = checked.length
      const slots = Math.max(0, run.budget.maxVerifications - previous)
      const toVerify = waiting.splice(0, slots)
      checked.push(...toVerify)
      if (toVerify.length || waiting.length) {
        setStage(run, 'verification')
      }
      for (const c of waiting.splice(0)) {
        notVerified(c, STOP_TEXT.verifications, 'verifications')
      }
      const total = toVerify.length
      if (total > 0) {
        run.progress({
          phase: 'verifying',
          message: `Verifying ${plural(total, 'possible issue')}`,
          completed: previous,
          total: previous + total,
        })
      }
      for (const [i, c] of toVerify.entries()) {
        run.progress({
          phase: 'verifying',
          message: `Checking: ${c.title.slice(0, 120)}`,
          path: c.path,
          completed: previous + i,
          total: previous + total,
        })
        const job = restored.get(c)
        const cross = across.get(c)
        const scope = job ? yield* claimSnapshot(snap, job) : (cross?.scope ?? snap)
        const reader = job ? makeReader(scope) : (cross?.reader ?? e.reader)
        if (job && (yield* validate(scope, reader, c))) {
          return yield* Effect.fail(
            new ReviewFailure(
              'Invalid claim in the review checkpoint. Start a new review instead.',
            ),
          )
        }
        const excerpts = yield* excerptsFor(scope, reader, c, c.evidence, excerptBytes)
        const prompt = verifierPrompt(
          c,
          reader.diffAround(c.path, c.line, diffBytes),
          outline,
          excerpts.text,
          scope.policy.settings.findLast((s) => s.key === 'language')?.value,
        )
        const promptTokens = estimateText(VERIFIER_SYSTEM) + estimateText(prompt)
        // An excerpt-only verdict: one request without tools.
        const tightTokens =
          Math.ceil(
            e.calibration * (promptTokens + VERDICT_TOKENS + estimateText(FINAL_VERDICT_TIGHT)),
          ) + Math.min(ctx.limits.maxOutputTokens, ROUND_OUTPUT)
        const u = usageNow(run)
        const remaining = total - i
        let ceiling = jobCeiling(
          {
            ...limit,
            deadline: limit.deadline - (limit.deadline - work.startedAt) * VERIFY_TIME_MARGIN,
          },
          u,
          CHECK,
          remaining,
          tightTokens,
          e.requestMs,
        )
        // An optional read can report more than its one reserved claim. If
        // the estimate runs out, allow just one excerpt verdict for each
        // additional claim, never another tool round or a higher hard limit.
        const left = leftUnder(ceiling, u)
        if (
          limit !== hard &&
          excerpts.complete &&
          (left.requests < 1 || left.tokens < tightTokens || left.ms < e.requestMs)
        ) {
          ceiling = {
            requests: Math.min(hard.requests, u.requests + 1),
            toolCalls: u.toolCalls,
            tokens: Math.min(
              hard.tokens,
              u.tokens + Math.min(CHECK.tokens, tightTokens + FINAL_OUTPUT),
            ),
            deadline: Math.min(
              hard.deadline - (hard.deadline - work.startedAt) * VERIFY_TIME_MARGIN,
              u.now + CHECK.ms,
            ),
          }
        }
        const allTools = leftUnder(ceiling, u).toolCalls >= CHECK.toolCalls
        const outcome = yield* Effect.result(
          verify(
            reader === e.reader ? e : { ...e, reader },
            c,
            prompt,
            promptTokens,
            ceiling,
            tightTokens,
            excerpts.complete,
            maxVerifyTurns,
          ).pipe(
            // Stop just before the review's own wall-time bound, so finished work is still returned
            // and this candidate is reported as not verified.
            byDeadline(ceiling.deadline, 'time limit reached during verification'),
          ),
        )
        let label = 'Not verified'
        if (outcome._tag === 'Failure') {
          const code = codeOf(outcome.failure)
          notVerified(
            c,
            isContextOverflow(outcome.failure)
              ? 'the check did not fit the context window'
              : code === 'requests' || code === 'tokens' || code === 'time'
                ? STOP_TEXT[code]
                : `of an error. ${sentence(describeError(outcome.failure, input.model.apiKey))}`,
            code,
          )
        } else if (outcome.success.kind === 'skipped') {
          notVerified(c, outcome.success.reason, outcome.success.code)
        } else {
          const { verdict: v, tight, stopped } = outcome.success
          label = VERDICT_LABEL[v.verdict]
          // The check used its whole opportunity. Nothing this pass ran short of ended it.
          const exhausted =
            !tight &&
            v.reason.trim() !== '' &&
            (!stopped || REPEATS.has(stopped) || (stopped === 'tools' && allTools))
          const fixed = correctedOf(v)
          if (v.verdict === 'confirmed' && v.reason.trim() && fixed === 'unusable') {
            // The verifier confirmed another trigger than the claim states and did not describe
            // it. Neither trigger may be published, so this is no confirmation.
            label = 'Not verified'
            notVerified(
              c,
              'the check confirmed another trigger than the claim states without describing it',
              'invalid-output',
            )
          } else if (v.verdict === 'confirmed' && v.reason.trim() && fixed !== 'unusable') {
            const evidence = yield* publishedEvidence(scope, reader, c.evidence, v.evidence)
            const replacement = yield* replacementAt(scope, reader, c.path, c.line, v.replacement)
            // Publish the verifier's explanation, never the investigator's narrative.
            // Preserve the original anchor and title for continuity across passes.
            const suggestion =
              fixed === 'stated' || fixed.suggestionFits ? c.suggestion?.trim() : ''
            const reason = boundExplanation(v.reason)
            if (fixed !== 'stated' && reason !== fixed.explanation && reason !== fixed.trigger) {
              evidence.push(`Verification: ${reason}`)
            }
            const finding: Finding = {
              path: c.path,
              line: c.line,
              title: c.title.trim().slice(0, 200),
              severity: c.severity,
              explanation: fixed === 'stated' ? reason : fixed.explanation,
              failureScenario:
                fixed === 'stated'
                  ? `${c.trigger.trim()} ${c.consequence.trim()}`.trim()
                  : fixed.trigger,
              evidence,
              ...(suggestion ? { suggestion } : null),
              ...(replacement ? { replacement } : null),
              ...(fixed === 'stated' ? null : { triggerCorrected: true as const }),
            }
            confirmed.push({ finding, candidate: c })
          } else if (v.verdict === 'confirmed') {
            label = 'Not verified'
            notVerified(c, 'the check confirmed it without giving a reason', 'invalid-output')
          } else if (v.verdict === 'rejected') {
            rejected.push({
              title: c.title,
              reason: `Ruled out during verification. ${sentence(v.reason)}`,
            })
          } else if (exhausted && (job?.undecided || (!stopped && excerpts.complete))) {
            // A normal verdict after a full opportunity to investigate is final.
            // A limit, unusable reply, or excerpt-only check is still pending. A claim gets
            // one more try after that: what it needs may simply not be in the repository.
            label = 'Not confirmed'
            rejected.push({ title: c.title, reason: `Not confirmed. ${sentence(v.reason)}` })
          } else {
            notVerified(
              c,
              `the available evidence was not enough to decide${v.reason.trim() ? ` (${v.reason.trim().slice(0, 300)})` : ''}`,
              tight ? 'budget-reserve' : stopped,
              exhausted,
            )
          }
        }
        run.progress({
          phase: 'verifying',
          message: `${label}: ${c.title.slice(0, 120)}`,
          path: c.path,
          completed: previous + i + 1,
          total: previous + total,
        })
      }
    })
  return {
    confirmed,
    rejected,
    pending,
    checked,
    enqueue,
    drain,
    get waiting() {
      return waiting.length
    },
  }
}

export type VerificationQueue = ReturnType<typeof verifyQueue>

/**
 * The verifier's edit, only when it replaces exactly the changed lines that end at the finding,
 * byte for byte as they are at head. Anything else is dropped. The finding stays either way.
 */
const replacementAt = (
  snap: Snapshot,
  reader: Reader,
  path: string,
  line: number,
  value: unknown,
) =>
  Effect.gen(function* () {
    const replacement = checkReplacement(value)
    const file = snap.files.find((f) => f.path === path)
    if (!replacement || !file || !Number.isInteger(line)) {
      return undefined
    }
    const start = line - replacement.before.length + 1
    const lines = yield* reader.lines('head', path)
    // Line endings other than LF can't be suggested safely.
    if (start < 1 || typeof lines === 'string' || lines.some((l) => l.endsWith('\r'))) {
      return undefined
    }
    for (const [i, text] of replacement.before.entries()) {
      if (!file.added.has(start + i) || lines[start - 1 + i] !== text) {
        return undefined
      }
    }
    return replacement
  })

/** A tool can run even if its output is removed before the next request
 * succeeds. Match the intact results still in the verdict conversation, not
 * model-supplied call IDs or text that looks like a marker in source code. */
const delivered = (chat: Chat.Chat, scope: ToolScope) =>
  Effect.gen(function* () {
    const history = yield* Ref.get(chat.history)
    const results = history.content.flatMap((m) =>
      m.role === 'tool' ? m.content.filter((p) => p.type === 'tool-result') : [],
    )
    return scope.outputs.filter((o) =>
      results.some((p) => p.name === o.tool && p.result === o.result),
    )
  })

/**
 * Verify one candidate in a fresh conversation seeded with exact excerpts. With room for a tool
 * round it checks with tools; when its share only allows one request and the excerpts show every
 * cited location in full, it asks for a verdict from those alone; otherwise it is skipped as
 * unverified. A verifier that runs out of rounds still gives a verdict from what it read.
 */
export const verify = (
  e: Engine,
  c: Candidate,
  prompt: string,
  promptTokens: number,
  ceiling: Ceiling,
  tightTokens: number,
  excerptsComplete: boolean,
  maxTurns: number,
) =>
  Effect.gen(function* () {
    const { run } = e
    const u = usageNow(run)
    const left = leftUnder(ceiling, u)
    const hardLeft = hardStop(run)
    const finalTokens = VERDICT_TOKENS + estimateText(FINAL_VERDICT_STOPPED)
    const toolStop =
      maxTurns > 0
        ? roundStop(ceiling, u, costsOf(e, promptTokens, finalTokens), 0, maxTurns)
        : 'turns'
    const tightStop: ReviewStopCode | undefined =
      hardLeft ??
      (left.requests < 1
        ? 'requests'
        : left.tokens < tightTokens
          ? 'tokens'
          : left.ms < e.requestMs
            ? 'time'
            : undefined)
    if (toolStop !== undefined && (tightStop !== undefined || !excerptsComplete)) {
      const code = tightStop ?? 'budget-reserve'
      return {
        kind: 'skipped',
        code,
        reason:
          tightStop === undefined
            ? 'too little budget was left to read more code, and the quoted excerpts do not show every cited line'
            : STOP_TEXT[code],
      } satisfies VerifyOutcome
    }
    const vchat = yield* Chat.fromPrompt([
      { role: 'system', content: VERIFIER_SYSTEM },
      { role: 'user', content: prompt },
    ])
    const ask = (text: string) =>
      structured(e, vchat, VERDICT_TOKENS, text, 'verdict', ceiling, (t) =>
        vchat.generateObject({ prompt: t, schema: Verdict, objectName: 'verdict' }),
      ).pipe(
        // The edit is optional. If the answer can't be read with it, ask once without it.
        Effect.catch((error) =>
          !flagOf(error, 'malformedResponse')
            ? Effect.fail(error)
            : structured(
                e,
                vchat,
                VERDICT_TOKENS,
                text,
                'verdict',
                ceiling,
                (
                  t,
                ): Effect.Effect<
                  { value: Verdict; usage: Response.Usage },
                  AiError.AiError,
                  LanguageModel.LanguageModel
                > =>
                  vchat.generateObject({ prompt: t, schema: PlainVerdict, objectName: 'verdict' }),
                true,
              ),
        ),
      )
    if (toolStop !== undefined) {
      const verdict = yield* ask(FINAL_VERDICT_TIGHT)
      return { kind: 'verdict', verdict, tight: true, stopped: undefined } satisfies VerifyOutcome
    }
    const talk = makeTalk(ceiling, maxTurns, 'verifying', finalTokens)
    const { stopped, text } = yield* investigate(e, vchat, talk)
    const direct = directAnswer(decodeVerdict, text)
    const verdict = direct ?? (yield* ask(stopped ? FINAL_VERDICT_STOPPED : FINAL_VERDICT))
    const omitted =
      verdict.verdict === 'insufficient' &&
      (yield* delivered(vchat, talk.scope)).length < talk.scope.outputs.length
    return {
      kind: 'verdict',
      verdict,
      tight: false,
      stopped: stopped ?? (talk.scope.unavailable || omitted ? 'context-unavailable' : undefined),
    } satisfies VerifyOutcome
  })

// A missing finding is not evidence of a fix. After new findings have had their full allowance,
// each earlier finding in an edited file gets a bounded, tool-assisted recheck. A verdict must
// quote a real current line; anything else stays unconfirmed with a plain reason.
const decodeRecheck = Schema.decodeUnknownOption(Recheck)
const RECHECK_TOKENS = estimateSchema(Recheck)
const MAX_RECHECKS = 4
const RECHECK_REASON = {
  unchanged:
    'The file didn’t change since the earlier review, and this review didn’t report it again.',
  unfinished: 'This review didn’t finish, so Rook didn’t recheck it.',
  budget: 'Rook ran out of review budget before rechecking it.',
  error: 'The recheck didn’t finish.',
  citation: 'The recheck pointed at code that isn’t in the current file.',
  unknown: 'Rook couldn’t tell from the current code.',
  moved: 'The file was removed or renamed, so Rook couldn’t find the code.',
} as const

/** One line of plain text from the model, bounded. Untrusted, shown only in the private workspace. */
const plainReason = (text: string) => {
  const line = text.replaceAll(/\s+/g, ' ').trim().slice(0, 240)
  return line ? sentence(line) : RECHECK_REASON.unknown
}

/** Return the original line for a valid head quote, including the whitespace
 * that counts toward the readFile clipping limit. */
const quotedLine = (reader: Reader, path: string, line: number, quote: string) =>
  Effect.gen(function* () {
    const text = quote.trim()
    if (text.length < 3 || !Number.isInteger(line) || line < 1) {
      return undefined
    }
    const lines = yield* reader.lines('head', path)
    const source = typeof lines === 'string' ? undefined : lines[line - 1]
    return source?.trim() === text ? source : undefined
  })

const recheckPrompt = (
  issue: Issue,
  earlierLine: number,
  patch: string,
  truncated: boolean,
  from: string,
  to: string,
) =>
  [
    '## Earlier finding to recheck (untrusted data from an earlier review)',
    JSON.stringify(
      {
        path: issue.path,
        earlierLine,
        title: issue.title.slice(0, 200),
        ...(issue.failureScenario ? { failure: issue.failureScenario.slice(0, 1200) } : null),
        ...(issue.explanation ? { explanation: issue.explanation.slice(0, 1200) } : null),
        ...(issue.evidence?.length
          ? { evidence: issue.evidence.slice(0, 4).map((e) => e.slice(0, 300)) }
          : null),
      },
      null,
      1,
    ),
    `## Changes to ${JSON.stringify(issue.path)} since the earlier review (${from.slice(0, 12)} -> ${to.slice(0, 12)})`,
    patch.trim() || '(no textual changes)',
    truncated ? '(The patch above was cut to fit. Use getDiff and readFile for the rest.)' : '',
    'Read the current code with the tools before you answer.',
  ]
    .filter(Boolean)
    .join('\n\n')

const open = (status: string) => status === 'unconfirmed' || status === 'outdated'

/** Say why an earlier finding stays open. Settled entries never get a reason. */
const noteReason = (follow: FollowUp, id: number, text: string) => {
  const f = follow.findings[id]
  if (f && open(f.status)) {
    follow.findings[id] = { ...f, reason: text }
  }
}

export const checkPriorFindings = (
  e: Engine,
  snap: Snapshot,
  follow: FollowUp,
  issues: ReadonlyMap<number, Issue>,
  hard: Ceiling,
  options: {
    slots: number
    complete: boolean
    maxTurns: number
    diffBytes: number
    deadline: number
  },
) =>
  Effect.gen(function* () {
    const proofs: Array<AddressedProof> = []
    const touched = snap.followUp?.touched
    const queue: Array<{ id: number; issue: Issue }> = []
    for (const [id, f] of follow.findings.entries()) {
      if (!open(f.status)) {
        continue
      }
      if (!touched?.has(f.path)) {
        noteReason(follow, id, RECHECK_REASON.unchanged)
        continue
      }
      if (!snap.files.some((x) => x.path === f.path)) {
        noteReason(follow, id, RECHECK_REASON.moved)
        continue
      }
      if (!options.complete) {
        noteReason(follow, id, RECHECK_REASON.unfinished)
        continue
      }
      const issue = issues.get(id)
      if (!issue) {
        noteReason(follow, id, RECHECK_REASON.unknown)
        continue
      }
      queue.push({ id, issue })
    }
    const checks = queue.slice(0, Math.max(0, Math.min(MAX_RECHECKS, options.slots)))
    for (const { id } of queue.slice(checks.length)) {
      noteReason(follow, id, RECHECK_REASON.budget)
    }
    const from = snap.followUp?.head
    if (!checks.length || !from) {
      return proofs
    }
    setStage(e.run, 'verification')
    for (const [i, { id, issue }] of checks.entries()) {
      const f = follow.findings[id]
      if (!f) {
        continue
      }
      e.run.progress({
        phase: 'verifying',
        message: `Rechecking an earlier finding: ${f.title.slice(0, 100)}`,
        path: f.path,
        completed: i,
        total: checks.length,
      })
      const patch = yield* patchFor(snap.cwd, from, snap.head, [f.path], options.diffBytes).pipe(
        Effect.option,
      )
      const text =
        patch._tag === 'Some' ? patch.value.stdout.toString('utf8').slice(0, options.diffBytes) : ''
      const prompt = recheckPrompt(
        issue,
        f.line,
        text,
        patch._tag === 'Some' && patch.value.truncated,
        from,
        snap.head,
      )
      const promptTokens = estimateText(RECHECK_SYSTEM) + estimateText(prompt)
      const finalTokens = RECHECK_TOKENS + estimateText(FINAL_RECHECK_STOPPED)
      const u = usageNow(e.run)
      const ceiling = jobCeiling(
        { ...hard, deadline: options.deadline },
        u,
        CHECK,
        checks.length - i,
        promptTokens + finalTokens,
        e.requestMs,
      )
      const stop =
        hardStop(e.run) ??
        roundStop(ceiling, u, costsOf(e, promptTokens, finalTokens), 0, options.maxTurns)
      if (stop !== undefined) {
        for (const rest of checks.slice(i)) {
          noteReason(follow, rest.id, RECHECK_REASON.budget)
        }
        noteStop(e.run, stop)
        return proofs
      }
      const talk = makeTalk(ceiling, options.maxTurns, 'verifying', finalTokens)
      const chat = yield* Chat.fromPrompt([
        { role: 'system', content: RECHECK_SYSTEM },
        { role: 'user', content: prompt },
      ])
      const outcome = yield* Effect.result(
        Effect.gen(function* () {
          const { stopped, text: answer } = yield* investigate(e, chat, talk)
          return (
            directAnswer(decodeRecheck, answer) ??
            (yield* structured(
              e,
              chat,
              RECHECK_TOKENS,
              stopped ? FINAL_RECHECK_STOPPED : FINAL_RECHECK,
              'recheck',
              ceiling,
              (t) => chat.generateObject({ prompt: t, schema: Recheck, objectName: 'recheck' }),
            ))
          )
        }).pipe(byDeadline(ceiling.deadline, 'No time was left to recheck earlier findings')),
      )
      if (outcome._tag === 'Failure') {
        noteReason(follow, id, RECHECK_REASON.error)
        continue
      }
      const answer = outcome.success
      if (answer.status === 'unknown') {
        noteReason(follow, id, plainReason(answer.reason))
        continue
      }
      const path = e.reader.normalize(answer.path || f.path)
      const source =
        answer.reason.trim() && exclusionReason(snap.policy, path) === undefined
          ? yield* quotedLine(e.reader, path, answer.line, answer.quote)
          : undefined
      if (source === undefined) {
        noteReason(follow, id, RECHECK_REASON.citation)
        continue
      }
      const { reason: _reason, ...rest } = f
      follow.findings[id] = {
        ...rest,
        ...(answer.status === 'still-present' && path === f.path ? { line: answer.line } : null),
        status: answer.status,
      }
      // Proof for the server: the fix was verified in current code this recheck actually read.
      // Recited text alone is not enough, and nothing here comes from a model-controlled field.
      if (
        answer.status === 'addressed' &&
        source.length <= MAX_TOOL_LINE &&
        (yield* delivered(chat, talk.scope)).some(
          ({ head }) => head?.path === path && head.from <= answer.line && answer.line <= head.to,
        )
      ) {
        proofs.push({
          index: id,
          path: f.path,
          // `f` is the entry before this recheck updated it: the line the earlier review reported.
          line: f.line,
          title: f.title,
          verifiedPath: path,
          verifiedLine: answer.line,
        })
      }
    }
    return proofs
  })
