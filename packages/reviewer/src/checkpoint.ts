// Private cursors track two independent things: progress through the pinned diff
// and screened claims still waiting for a verdict. Never store chats or tool results.
import { Schema } from 'effect'
import { Candidate } from './prompts'
import { boundCandidate } from './candidates'
import { createHash } from 'node:crypto'
import { normalizeTitle, similarTitles } from './assemble'
import type { DonePart } from './assemble'
import type { DiffLine, FileDiff } from './diff'
import type { ImportEdge } from './relationships'
import type { Change } from './git'
import type { Policy } from './policy'

/** Older checkpoints identify an issue by line alone, then by line and title.
 * New ones also remember which proposed failure was verified, without storing
 * its text or allowing the model to choose a deduplication key. */
export type ReportedAnchor =
  | [number, number]
  | [number, number, string]
  | [number, number, string, string]

export const REPORTED_TITLE_CHARS = 120

const failureKey = (c: Candidate) =>
  createHash('sha256')
    .update(JSON.stringify([c.trigger.trim(), c.consequence.trim()]))
    .digest('hex')

export const wasReported = (
  reported: ReadonlyArray<ReportedAnchor>,
  index: number,
  candidate: Candidate,
  saved = false,
) => {
  const title = normalizeTitle(candidate.title).slice(0, REPORTED_TITLE_CHARS)
  return reported.some(([i, line, known, key]) => {
    if (i !== index || line !== candidate.line) {
      return false
    }
    if (known === undefined) {
      return true
    }
    // Pending claims already passed title-only screening before being saved.
    if (key === undefined) {
      return !saved && similarTitles(known, title)
    }
    return similarTitles(known, title) && key === failureKey(candidate)
  })
}

// The page offset lets the verifier re-read the original diff even after the
// coverage cursor has moved past that page. It grants no access to the file.
export interface PendingClaim {
  candidate: Candidate
  offset: number
  /** A full check already ended undecided. The next one that does settles the claim. */
  undecided?: true
}

export interface ReviewCheckpoint {
  pending?: Array<PendingClaim>
  version: 1
  /** Largest captured inventory in this pinned series; a sizing hint, not spend. */
  inventoryTokens?: number
  /** Optional bounded import hints between manifest indexes. Never coverage. */
  links?: Array<ImportEdge>
  /** Verified findings already returned in this series. */
  reported?: Array<ReportedAnchor>
  key: string
  /** [manifest index, value]: positive = completed prefix in changed lines,
   * zero = binary, negative = run of -value completed files. */
  files: Array<[number, number]>
  completedFiles: number
  totalFiles: number
  reviewedLines: number
  canContinue: boolean
}

export const FINISHED = -1
const BINARY = -2

export interface Pass {
  key: string
  manifest: ReadonlyArray<Change>
  offsets: Map<number, number>
  more: Set<string>
  /** Largest captured inventory in this pinned series; a sizing hint, not spend. */
  inventoryTokens?: number
  links?: Array<ImportEdge>
  reported?: Array<ReportedAnchor>
  pending: Array<PendingClaim>
  resuming: boolean
  priorLines: number
}

export function startPass(
  manifest: ReadonlyArray<Change>,
  policy: Policy,
  identity: ReadonlyArray<string>,
  resume?: ReviewCheckpoint,
): Pass {
  // Replan with the current per-pass budget. Changing the revisions, access rules,
  // provider/model, guidance or even Git's rename ordering invalidates offsets.
  const { exclusions, includes, operatorIncludes, guidance, settings, learnings } = policy
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        1,
        identity,
        exclusions,
        includes,
        operatorIncludes,
        guidance,
        settings,
        manifest,
        // Only present with learnings, so earlier checkpoints stay valid without any.
        ...(learnings?.length ? [learnings] : []),
      ]),
    )
    .digest('hex')
  const offsets = new Map<number, number>()
  if (resume) {
    if (resume.version !== 1 || resume.key !== key || !resume.canContinue) {
      throw new Error('Review revision, provider or policy changed. Start a new review instead.')
    }
    let completed = 0
    let binary = 0
    let end = 0
    for (const [index, count] of resume.files) {
      if (!Number.isSafeInteger(index) || index < end || !Number.isSafeInteger(count)) {
        throw new Error('Invalid review checkpoint. Start a new review instead.')
      }
      end = index + (count < 0 ? -count : 1)
      if (end > manifest.length) {
        throw new Error('Invalid review checkpoint. Start a new review instead.')
      }
      if (count < 0) {
        completed -= count
        for (let i = index; i < end; i++) {
          offsets.set(i, FINISHED)
        }
      } else if (count === 0) {
        binary++
        offsets.set(index, BINARY)
      } else {
        offsets.set(index, count)
      }
    }
    if (
      completed !== resume.completedFiles ||
      manifest.length - binary !== resume.totalFiles ||
      (resume.inventoryTokens !== undefined &&
        (!Number.isSafeInteger(resume.inventoryTokens) || resume.inventoryTokens < 0)) ||
      !Number.isSafeInteger(resume.reviewedLines) ||
      resume.reviewedLines < 0
    ) {
      throw new Error('Invalid review checkpoint. Start a new review instead.')
    }
  }
  const reported = resume?.reported ?? []
  if (
    !Array.isArray(reported) ||
    reported.length > 4096 ||
    reported.some(
      (pair) =>
        !Array.isArray(pair) ||
        (pair.length !== 2 && pair.length !== 3 && pair.length !== 4) ||
        (pair.length === 4 && (typeof pair[3] !== 'string' || !/^[0-9a-f]{64}$/.test(pair[3]))) ||
        (pair.length >= 3 &&
          (typeof pair[2] !== 'string' || pair[2].length > REPORTED_TITLE_CHARS)) ||
        typeof pair[0] !== 'number' ||
        typeof pair[1] !== 'number' ||
        !Number.isSafeInteger(pair[0]) ||
        !Number.isSafeInteger(pair[1]) ||
        pair[0] < 0 ||
        pair[0] >= manifest.length ||
        pair[1] < 1,
    )
  ) {
    throw new Error('Invalid review checkpoint. Start a new review instead.')
  }
  const pending = resume?.pending ?? []
  const allowed = new Set(manifest.map((f) => f.path))
  if (
    !Array.isArray(pending) ||
    pending.length > 4096 ||
    pending.some(
      (job) =>
        !job ||
        !Number.isSafeInteger(job.offset) ||
        job.offset < 0 ||
        !Schema.is(Candidate)(job.candidate) ||
        !allowed.has(job.candidate.path) ||
        job.candidate.line < 1,
    )
  ) {
    throw new Error('Invalid review checkpoint. Start a new review instead.')
  }
  return {
    pending: pending.map(({ candidate, offset, undecided }) => ({
      ...(undecided === true ? { undecided } : null),
      candidate: boundCandidate(candidate),
      offset,
    })),
    reported,
    key,
    manifest,
    offsets,
    more: new Set(),
    inventoryTokens: resume?.inventoryTokens,
    links: resume?.links,
    resuming: Boolean(resume),
    priorLines: resume?.reviewedLines ?? 0,
  }
}

export const finished = (pass: Pass | undefined, index: number) =>
  pass?.offsets.get(index) === FINISHED

export function recordBinary(pass: Pass, index: number) {
  pass.offsets.set(index, BINARY)
}

/** Retire only a contiguous, reviewed prefix. A gap must not be hidden by a
 * successful later slice. The planner retains the actual immutable DiffLine
 * objects while splitting hunks, so no model-provided path or offset is trusted. */
export function checkpointOf(
  pass: Pass,
  files: ReadonlyArray<FileDiff>,
  done: ReadonlyArray<DonePart>,
  pending: Array<PendingClaim>,
  complete: boolean,
  published: ReadonlyArray<Candidate> = [],
): ReviewCheckpoint {
  const checked = new Set<DiffLine>()
  const visited = new Set<string>()
  for (const entry of done) {
    for (const [i, file] of entry.part.files.entries()) {
      if (entry.stopped && !entry.checked?.has(i + 1)) {
        continue
      }
      visited.add(file.path)
      for (const hunk of file.hunks) {
        for (const line of hunk.lines) {
          if (line.kind !== 'context' && !line.clipped) {
            checked.add(line)
          }
        }
      }
    }
  }
  const offsets = new Map(pass.offsets)
  const indices = new Map(pass.manifest.map((change, index) => [change.path, index]))
  const reported = [...(pass.reported ?? [])]
  for (const finding of published) {
    const index = indices.get(finding.path)
    if (index !== undefined && reported.length < 4096 && !wasReported(reported, index, finding)) {
      reported.push([
        index,
        finding.line,
        normalizeTitle(finding.title).slice(0, REPORTED_TITLE_CHARS),
        failureKey(finding),
      ])
    }
  }
  let reviewedLines = pass.priorLines
  let advanced = false
  for (const file of files) {
    const index = indices.get(file.path)
    if (index === undefined || !visited.has(file.path)) {
      continue
    }
    let count = 0
    let gap = false
    outer: for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.kind === 'context') {
          continue
        }
        if (!checked.has(line)) {
          gap = true
          break outer
        }
        count++
      }
    }
    if (!gap && !pass.more.has(file.path)) {
      offsets.set(index, FINISHED)
    } else if (count > 0) {
      offsets.set(index, (offsets.get(index) ?? 0) + count)
    } else {
      continue
    }
    reviewedLines += count
    advanced = true
  }
  let completedFiles = 0
  let totalFiles = pass.manifest.length
  // Completed prefixes are common on large PRs. Persist a run, not one row
  // per already-reviewed file on every subsequent pass.
  const encoded: Array<[number, number]> = []
  for (let i = 0; i < pass.manifest.length; i++) {
    const count = offsets.get(i)
    if (count === undefined) {
      continue
    }
    if (count === FINISHED) {
      completedFiles++
      const prev = encoded.at(-1)
      if (prev && prev[1] < 0 && prev[0] - prev[1] === i) {
        prev[1]--
      } else {
        encoded.push([i, -1])
      }
    } else if (count === BINARY) {
      totalFiles--
      encoded.push([i, 0])
    } else {
      encoded.push([i, count])
    }
  }
  return {
    version: 1,
    ...(pending.length ? { pending } : null),
    key: pass.key,
    ...(pass.inventoryTokens ? { inventoryTokens: pass.inventoryTokens } : null),
    ...(pass.links?.length ? { links: pass.links } : null),
    ...(reported.length ? { reported } : null),
    files: encoded,
    completedFiles,
    totalFiles,
    reviewedLines,
    // A paid attempt that stalled must not strand earlier completed work. This
    // only enables another explicit private pass; it never schedules one.
    canContinue:
      !complete &&
      (pending.length > 0 ||
        (completedFiles < totalFiles &&
          (advanced ||
            (pass.resuming && (pass.pending.length > 0 || done.some((d) => d.stopped)))))),
  }
}
