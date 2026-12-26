import { connectionKey } from '../hosts'
import type { HostIdentity } from '../hosts'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { hasCompleteCoverage } from '@rook/core'
import type {
  Activity,
  CommandKind,
  HostCommand,
  ModelLimits,
  Progress,
  ProgressChannel,
  Phase,
  Provider,
  PullRequest,
  Repository,
  RepositoryDefaults,
  Review,
  ThreadOutcome,
} from '@rook/core'
import {
  and,
  asc,
  desc,
  eq,
  getColumns,
  gt,
  gte,
  lt,
  or,
  inArray,
  isNull,
  ne,
  notInArray,
  sql,
} from 'drizzle-orm'
import { makeWithDefaults } from 'drizzle-orm/effect-sqlite-node'
import { migrate } from 'drizzle-orm/effect-sqlite-node/migrator'
import { Data, Effect, Layer } from 'effect'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import {
  DEAD_PHASES,
  commands as commandsTable,
  events as eventsTable,
  hostConnection as hostTable,
  hostActions as actionsTable,
  hostProgress as deliveryTable,
  meta as metaTable,
  providers as providersTable,
  pullStates as pullStatesTable,
  repositories as repositoriesTable,
  reviews as reviewsTable,
  threadReplies as threadRepliesTable,
} from './schema'
import type { CommandOutcome, Continuation, EventKind, SeriesProgress } from './schema'
import { FIX_DAYS, fixCounts, readFollowUp } from '../fixes'
import { makeReplyStore } from './replies'

export const migrationsFolder = fileURLToPath(new URL('../../drizzle', import.meta.url))

const ACTIVE_PHASES: Array<Phase> = ['preparing', 'investigating', 'verifying', 'publishing']
export const TERMINAL_PHASES: Array<Phase> = [
  'completed',
  'incomplete',
  'failed',
  'cancelled',
  'superseded',
]

export type ReviewRow = typeof reviewsTable.$inferSelect
export type ActionRow = typeof actionsTable.$inferSelect
export type NewReview = Omit<typeof reviewsTable.$inferInsert, 'createdAt' | 'updatedAt' | 'phase'>
export type NewAction = Omit<typeof actionsTable.$inferInsert, 'id' | 'createdAt' | 'updatedAt'>

/** The activity line of an automatic run stopped by a pause. */
export const PAUSED_MESSAGE = 'Stopped because automatic reviews of this pull request were paused'

/** Rook's own reply to a command, from what the command did. */
export interface CommandReply {
  kind: CommandKind
  outcome: CommandOutcome
  /** The revision a queued review covers. */
  head?: string
  /** A pause found a review already posting. */
  posting: boolean
}

export interface CommandInput {
  command: HostCommand
  host: HostIdentity
  polled: Repository
  /** The open pull request as listed in this poll, without its description. */
  pr?: PullRequest
  /** The PR currently qualifies for an automatic review. */
  eligible: boolean
  provider?: { id: string; model: string }
  review: (pr: PullRequest, provider: { id: string; model: string }) => NewReview
  runKey: (pr: PullRequest) => string
  reply: (reply: CommandReply) => string
}

/** The repository changed while a command was being handled. Nothing is written. */
class StaleCommand extends Data.TaggedError('StaleCommand') {}
export type { EventKind }
export interface EventRow {
  readonly id: number
  readonly reviewId: string | null
  readonly kind: EventKind
}

/** Meta key holding UI-set review limits as a JSON object. */
const defaultProviderKey = 'settings.defaultProvider'
const providerPriority = sql`CASE WHEN ${providersTable.id} = (SELECT value FROM meta WHERE key = ${defaultProviderKey}) THEN 0 ELSE 1 END`
export const REVIEW_SETTINGS_KEY = 'settings.review'
/** Meta key for the settings given to newly discovered repositories. */
export const REPOSITORY_DEFAULTS_KEY = 'settings.repositoryDefaults'
/** Meta key for webhook wake-ups of the active connection: JSON `HostWebhook`. */
const WEBHOOK_KEY = 'host.webhook'
/** Meta key naming the connection whose status check was refused for lack of permission. */
const CHECKS_DENIED_KEY = 'host.checksDenied'

export const DEFAULT_REPOSITORY_SETTINGS: RepositoryDefaults = {
  mode: 'manual',
  summary: 'description',
}

/** Malformed or missing values fall back to manual, which never starts paid or public work. */
export const parseRepositoryDefaults = (json: string | undefined): RepositoryDefaults => {
  try {
    const value: unknown = json ? JSON.parse(json) : undefined
    if (value && typeof value === 'object' && 'mode' in value && 'summary' in value) {
      const { mode, summary } = value
      if (
        (mode === 'manual' || mode === 'private' || mode === 'publish') &&
        (summary === 'description' || summary === 'comment' || summary === 'disabled')
      ) {
        return { mode, summary }
      }
    }
  } catch {
    // fall through
  }
  return DEFAULT_REPOSITORY_SETTINGS
}

/** Sealed with the connection identity as associated data. The secret never leaves the server. */
export interface HostWebhook {
  readonly connection: string
  readonly url: string
  readonly secretSealed: string
  readonly deliveredAt?: string
}

const parseWebhook = (json: string | undefined): HostWebhook | undefined => {
  try {
    const value: unknown = json ? JSON.parse(json) : undefined
    if (
      value &&
      typeof value === 'object' &&
      'connection' in value &&
      'url' in value &&
      'secretSealed' in value &&
      typeof value.connection === 'string' &&
      typeof value.url === 'string' &&
      typeof value.secretSealed === 'string'
    ) {
      const deliveredAt =
        'deliveredAt' in value && typeof value.deliveredAt === 'string'
          ? value.deliveredAt
          : undefined
      return {
        connection: value.connection,
        url: value.url,
        secretSealed: value.secretSealed,
        ...(deliveredAt ? { deliveredAt } : null),
      }
    }
  } catch {
    // fall through
  }
  return undefined
}

const now = () => new Date().toISOString()

/** SQLite may hand back bigint for aggregates; keep JSON/SSE boundaries numeric. */
export const toNumber = (value: unknown): number => {
  if (typeof value === 'bigint') {
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new RangeError('integer exceeds safe range')
    }
    return Number(value)
  }
  if (typeof value === 'number') {
    return value
  }
  if (value === null || value === undefined) {
    return 0
  }
  return Number(value)
}

export type ProviderRow = typeof providersTable.$inferSelect

/** Operator overrides of a provider row; unset columns are omitted. */
export const manualLimits = (row: ProviderRow): ModelLimits => ({
  ...(row.contextWindowTokens === null ? null : { contextWindowTokens: row.contextWindowTokens }),
  ...(row.maxInputTokens === null ? null : { maxInputTokens: row.maxInputTokens }),
  ...(row.maxOutputTokens === null ? null : { maxOutputTokens: row.maxOutputTokens }),
})

/** Endpoint-reported limits of a provider row; unset columns are omitted. */
export const detectedLimits = (row: ProviderRow): ModelLimits => ({
  ...(row.detectedContextWindowTokens === null
    ? null
    : { contextWindowTokens: row.detectedContextWindowTokens }),
  ...(row.detectedMaxInputTokens === null ? null : { maxInputTokens: row.detectedMaxInputTokens }),
  ...(row.detectedMaxOutputTokens === null
    ? null
    : { maxOutputTokens: row.detectedMaxOutputTokens }),
})

export const hasLimits = (limits: ModelLimits) => Object.keys(limits).length > 0

const toRepository = (row: typeof repositoriesTable.$inferSelect): Repository => ({
  id: row.id,
  fullName: row.fullName,
  ...(row.installationId ? { installationId: toNumber(row.installationId) } : null),
  ...(!row.progressChecks ? { progressChecks: false } : null),
  ...(!row.progressComment ? { progressComment: false } : null),
  enabled: row.enabled,
  ...(row.enabled && row.automaticSince ? { automaticSince: row.automaticSince } : null),
  ...(row.baseBranches ? { baseBranches: row.baseBranches } : null),
  publish: row.publish,
  ...(row.summaryDisabled ? { summaryDisabled: true } : null),
  ...(row.descriptionSummary ? { descriptionSummary: true } : null),
  ...(row.pathFilters && row.pathFilters.length > 0 ? { pathFilters: [...row.pathFilters] } : null),
  ...(row.skipAuthors?.length ? { skipAuthors: [...row.skipAuthors] } : null),
  ...(row.skipTitleKeywords?.length ? { skipTitleKeywords: [...row.skipTitleKeywords] } : null),
  ...(row.resolveAddressed ? null : { resolveAddressed: false }),
  ...(row.replyInThreads ? null : { replyInThreads: false }),
  ...(row.approveLearnings ? { approveLearnings: true } : null),
})

/** Bound on the stored checkpoint; a larger one just makes the review non-continuable. */
export const MAX_CHECKPOINT_JSON = 512 * 1024

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/** Stored continuation, or undefined when absent or not a well-formed version 1 checkpoint. */
export const continuationOf = (row: Pick<ReviewRow, 'continuation'>): Continuation | undefined => {
  const stored: unknown = row.continuation
  if (typeof stored !== 'object' || stored === null) {
    return undefined
  }
  const { checkpoint: c, model, origin, pathFilters, learnings } = stored as Partial<Continuation>
  if (
    typeof model !== 'string' ||
    typeof origin !== 'string' ||
    !Array.isArray(pathFilters) ||
    !pathFilters.every((f) => typeof f === 'string') ||
    typeof c !== 'object' ||
    c === null ||
    c.version !== 1 ||
    typeof c.key !== 'string' ||
    !Array.isArray(c.files) ||
    !c.files.every(
      (f) => Array.isArray(f) && f.length === 2 && isCount(f[0]) && Number.isSafeInteger(f[1]),
    ) ||
    !isCount(c.completedFiles) ||
    !isCount(c.totalFiles) ||
    !isCount(c.reviewedLines) ||
    typeof c.canContinue !== 'boolean'
  ) {
    return undefined
  }
  return {
    checkpoint: c,
    model,
    origin,
    pathFilters,
    ...(typeof learnings === 'string' && learnings ? { learnings } : null),
  }
}

/** A run can be continued only from an incomplete result with a usable stored checkpoint. */
export const continuable = (row: ReviewRow) =>
  row.phase === 'incomplete' &&
  row.series !== null &&
  row.result !== null &&
  continuationOf(row)?.checkpoint.canContinue === true

const toActivity = (row: typeof eventsTable.$inferSelect): Activity => ({
  phase: row.payload?.phase ?? 'queued',
  message: row.payload?.message ?? '',
  ...(row.payload?.tool ? { tool: row.payload.tool } : null),
  ...(row.payload?.path ? { path: row.payload.path } : null),
  ...(row.payload?.files ? { files: row.payload.files } : null),
  ...(typeof row.payload?.completed === 'number' ? { completed: row.payload.completed } : null),
  ...(typeof row.payload?.total === 'number' ? { total: row.payload.total } : null),
  id: toNumber(row.id),
  at: row.at,
})

/** Series link data resolved outside the row: the live child, if any. */
type Next = string | undefined

const toSeries = (row: ReviewRow, series: SeriesProgress, next: Next) => ({
  pass: series.pass,
  ...(row.parentId ? { previousId: row.parentId } : null),
  ...(next ? { nextId: next } : null),
  completedFiles: series.completedFiles,
  totalFiles: series.totalFiles,
  reviewedLines: series.reviewedLines,
  priorFindings: series.priorFindings,
  canContinue: next === undefined && continuable(row),
})

const toReview = (
  row: ReviewRow,
  activity: Array<Activity>,
  detail: boolean,
  next?: Next,
  extra: Pick<Review, 'paused' | 'threads'> = {},
): Review => ({
  ...(detail && row.learnings?.length ? { learnings: row.learnings } : null),
  ...(extra.paused ? { paused: true } : null),
  ...(extra.threads?.length ? { threads: extra.threads } : null),
  id: row.id,
  repo: row.repo,
  repositoryId: row.repositoryId,
  pr: row.pr,
  phase: row.phase,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  // The stored flag describes how the job started. Once the operator publishes
  // it, expose its actual posting state, including pending and ambiguous writes.
  preview: row.publication === 'none' && (row.preview || row.phase === 'completed'),
  model: row.model,
  ...(row.error ? { error: row.error } : null),
  ...(row.result ? { result: row.result } : null),
  activity,
  ...(detail && row.diff !== null ? { diff: row.diff } : null),
  ...(detail && row.policy ? { policy: row.policy } : null),
  ...(row.series ? { series: toSeries(row, row.series, next) } : null),
})

/** The browser's view of an address action. Last observed state, no host text. */
const threadOutcome = (row: ActionRow): ThreadOutcome | undefined => {
  const index = row.target?.index
  if (index === undefined) {
    return undefined
  }
  const reason = row.reason ?? undefined
  const state: ThreadOutcome['state'] =
    row.state === 'ready' || row.state === 'sending'
      ? 'waiting'
      : row.state === 'uncertain'
        ? 'unconfirmed'
        : row.state === 'done'
          ? 'resolved'
          : row.remoteId
            ? 'replied'
            : 'open'
  return { index, state, ...(reason ? { reason } : null) }
}

export const makeStore = Effect.gen(function* () {
  const db = yield* makeWithDefaults()
  const client = yield* SqliteClient.SqliteClient

  const append = (reviewId: string | null, kind: EventKind, payload?: Progress) =>
    db
      .insert(eventsTable)
      .values({ reviewId, kind, payload: payload ?? null, at: now() })
      .returning({ id: eventsTable.id })
      .pipe(Effect.map((rows) => toNumber(rows[0]?.id)))

  const activityFor = (reviewId: string) =>
    db
      .select()
      .from(eventsTable)
      .where(and(eq(eventsTable.reviewId, reviewId), eq(eventsTable.kind, 'activity')))
      .orderBy(asc(eventsTable.id))
      .pipe(Effect.map((rows) => rows.map(toActivity)))

  const latestActivity = (q: Pick<typeof db, 'select'>, reviewIds: Array<string>) =>
    reviewIds.length === 0
      ? Effect.succeed(new Map<string, Activity>())
      : q
          .select()
          .from(eventsTable)
          .where(
            inArray(
              eventsTable.id,
              q
                .select({ id: sql<number>`max(${eventsTable.id})` })
                .from(eventsTable)
                .where(
                  and(inArray(eventsTable.reviewId, reviewIds), eq(eventsTable.kind, 'activity')),
                )
                .groupBy(eventsTable.reviewId),
            ),
          )
          .pipe(
            Effect.map((rows) => new Map(rows.map((row) => [row.reviewId ?? '', toActivity(row)]))),
          )

  // Older zero-progress passes dropped their cursor even though the previous
  // checkpoint was still valid. Reuse it only for the identical pinned change
  // and cumulative totals. Never infer progress from a summary or skipped paths.
  const restoreStalled = (q: Pick<typeof db, 'select'>, rows: Array<ReviewRow>) =>
    Effect.gen(function* () {
      const stalled = rows.filter(
        (row) =>
          row.parentId &&
          row.phase === 'incomplete' &&
          row.preview &&
          row.trigger === 'manual' &&
          row.series &&
          row.continuation === null &&
          row.result?.coverage?.reviewedLines === 0 &&
          row.result.coverage.groupsCompleted === 0 &&
          !row.result.coverage.unverified &&
          row.result.diagnostics?.stops.some(
            (s) =>
              s.stage === 'investigation' &&
              [
                'requests',
                'tokens',
                'time',
                'tools',
                'turns',
                'budget-reserve',
                'needs-context',
                'invalid-output',
              ].includes(s.code),
          ),
      )
      if (stalled.length === 0) {
        return rows
      }
      const parents = yield* q
        .select({
          id: reviewsTable.id,
          repo: reviewsTable.repositoryId,
          number: reviewsTable.number,
          head: reviewsTable.headSha,
          base: reviewsTable.baseSha,
          provider: reviewsTable.providerId,
          model: reviewsTable.model,
          series: reviewsTable.series,
          continuation: reviewsTable.continuation,
        })
        .from(reviewsTable)
        .where(
          and(
            eq(reviewsTable.phase, 'incomplete'),
            inArray(
              reviewsTable.id,
              stalled.flatMap((r) => (r.parentId ? [r.parentId] : [])),
            ),
          ),
        )
      const byId = new Map(parents.map((r) => [r.id, r]))
      for (const row of stalled) {
        const p = row.parentId ? byId.get(row.parentId) : undefined
        if (
          !p?.series ||
          !row.series ||
          p.series.pass + 1 !== row.series.pass ||
          p.repo !== row.repositoryId ||
          p.number !== row.number ||
          p.head !== row.headSha ||
          p.base !== row.baseSha ||
          p.provider !== row.providerId ||
          p.model !== row.model
        ) {
          continue
        }
        const prior = continuationOf(p)
        if (
          prior?.checkpoint.canContinue &&
          prior.checkpoint.completedFiles === row.series.completedFiles &&
          prior.checkpoint.reviewedLines === row.series.reviewedLines &&
          prior.checkpoint.totalFiles === row.series.totalFiles
        ) {
          row.continuation = prior
        }
      }
      return rows
    })
  const reviewById = (q: Pick<typeof db, 'select'>, id: string) =>
    q
      .select()
      .from(reviewsTable)
      .where(eq(reviewsTable.id, id))
      .pipe(
        Effect.flatMap((rows) => restoreStalled(q, rows)),
        Effect.map((rows) => rows[0]),
      )

  /** Live (not failed/cancelled) continuation of each given review, by parent id. */
  const liveChildren = (q: Pick<typeof db, 'select'>, ids: Array<string>) =>
    ids.length === 0
      ? Effect.succeed(new Map<string, string>())
      : q
          .select({ id: reviewsTable.id, parentId: reviewsTable.parentId })
          .from(reviewsTable)
          .where(
            and(
              inArray(reviewsTable.parentId, ids),
              notInArray(reviewsTable.phase, [...DEAD_PHASES]),
            ),
          )
          .pipe(
            Effect.map(
              (rows) =>
                new Map(rows.flatMap((r) => (r.parentId ? [[r.parentId, r.id] as const] : []))),
            ),
          )

  /** A child's state changed: its parent's continue/next link changed with it. */
  const touchParent = (tx: Pick<typeof db, 'select' | 'insert'>, id: string, at: string) =>
    Effect.gen(function* () {
      const rows = yield* tx
        .select({ parentId: reviewsTable.parentId })
        .from(reviewsTable)
        .where(eq(reviewsTable.id, id))
      const parentId = rows[0]?.parentId
      if (parentId) {
        yield* tx.insert(eventsTable).values({ reviewId: parentId, kind: 'review', at })
      }
    })

  type Tx = Pick<typeof db, 'select' | 'insert' | 'update' | 'delete'>

  /**
   * Insert the next pass of an incomplete review as a private manual preview of the same pinned
   * PR, provider and model. The caller owns the transaction; a unique index backs the live-child
   * check.
   */
  const insertChild = (tx: Tx, parentId: string, childId: string) =>
    Effect.gen(function* () {
      const parent = yield* reviewById(tx, parentId)
      if (!parent) {
        return { status: 'missing' as const }
      }
      const existing = (yield* liveChildren(tx, [parentId])).get(parentId)
      if (existing) {
        return { status: 'existing' as const, id: existing }
      }
      const continuation = continuationOf(parent)
      if (!continuable(parent) || !continuation || !parent.series || !parent.result) {
        return { status: 'unavailable' as const }
      }
      const at = now()
      const inserted = yield* tx
        .insert(reviewsTable)
        .values({
          id: childId,
          repositoryId: parent.repositoryId,
          repo: parent.repo,
          number: parent.number,
          pr: parent.pr,
          headSha: parent.headSha,
          baseSha: parent.baseSha,
          phase: 'queued',
          // Continuations are always private manual previews, whatever the parent was.
          preview: true,
          trigger: 'manual',
          providerId: parent.providerId,
          model: parent.model,
          parentId,
          series: {
            pass: parent.series.pass + 1,
            priorFindings: parent.series.priorFindings + parent.result.findings.length,
            completedFiles: continuation.checkpoint.completedFiles,
            totalFiles: continuation.checkpoint.totalFiles,
            reviewedLines: continuation.checkpoint.reviewedLines,
          },
          createdAt: at,
          updatedAt: at,
        })
        .onConflictDoNothing()
        .returning({ id: reviewsTable.id })
      if (!inserted[0]) {
        const raced = (yield* liveChildren(tx, [parentId])).get(parentId)
        return raced
          ? { status: 'existing' as const, id: raced }
          : { status: 'unavailable' as const }
      }
      yield* tx.insert(eventsTable).values({ reviewId: childId, kind: 'review', at })
      yield* tx.insert(eventsTable).values({ reviewId: parentId, kind: 'review', at })
      return { status: 'created' as const, id: childId }
    })

  /**
   * A slow host lookup can race a mode change, reconnect or new activation. Only act on the exact
   * policy that was polled.
   */
  const samePolicy = (tx: Tx, host: HostIdentity, polled: Repository, repositoryId: string) =>
    Effect.gen(function* () {
      const [connection] = yield* tx.select().from(hostTable).limit(1)
      const [repo] = yield* tx
        .select()
        .from(repositoriesTable)
        .where(eq(repositoriesTable.id, repositoryId))
      if (
        !connection ||
        connectionKey(connection) !== connectionKey(host) ||
        !repo?.active ||
        !repo.enabled ||
        repo.publish !== polled.publish ||
        repo.fullName !== polled.fullName ||
        repo.installationId !== (polled.installationId ?? 0) ||
        repo.automaticSince !== (polled.automaticSince ?? null) ||
        JSON.stringify(repo.baseBranches) !== JSON.stringify(polled.baseBranches ?? null) ||
        // A skip rule saved during the poll must not be outrun by a stale enqueue.
        JSON.stringify(repo.skipAuthors?.length ? repo.skipAuthors : null) !==
          JSON.stringify(polled.skipAuthors ?? null) ||
        JSON.stringify(repo.skipTitleKeywords?.length ? repo.skipTitleKeywords : null) !==
          JSON.stringify(polled.skipTitleKeywords ?? null)
      ) {
        return undefined
      }
      return repo
    })

  const pausedTx = (tx: Tx, repositoryId: string, number: number) =>
    tx
      .select({ paused: pullStatesTable.paused })
      .from(pullStatesTable)
      .where(
        and(eq(pullStatesTable.repositoryId, repositoryId), eq(pullStatesTable.number, number)),
      )
      .pipe(Effect.map((rows) => rows[0]?.paused === true))

  const insertReviewTx = (tx: Tx, row: NewReview, host?: HostIdentity, polled?: Repository) =>
    Effect.gen(function* () {
      if (host && polled && !(yield* samePolicy(tx, host, polled, row.repositoryId))) {
        return undefined
      }
      if (row.trigger === 'automatic') {
        // A maintainer paused automatic reviews of this pull request.
        if (yield* pausedTx(tx, row.repositoryId, row.number)) {
          return undefined
        }
        // A requested review of this exact revision already covers it.
        const [covered] = yield* tx
          .select({ id: reviewsTable.id })
          .from(reviewsTable)
          .where(
            and(
              eq(reviewsTable.repositoryId, row.repositoryId),
              eq(reviewsTable.number, row.number),
              eq(reviewsTable.trigger, 'command'),
              eq(reviewsTable.headSha, row.headSha),
              eq(reviewsTable.baseSha, row.baseSha),
              notInArray(reviewsTable.phase, [...DEAD_PHASES]),
            ),
          )
          .limit(1)
        if (covered) {
          return undefined
        }
      }
      const at = now()
      const inserted = yield* tx
        .insert(reviewsTable)
        .values({ ...row, phase: 'queued', createdAt: at, updatedAt: at })
        .onConflictDoNothing()
        .returning()
      const created = inserted[0]
      if (!created) {
        return undefined
      }
      // Only new, expressly public jobs create delivery intent. Inserting the
      // review and both pending signals is atomic; never backfill historic runs.
      if (
        host &&
        !created.preview &&
        created.trigger !== 'manual' &&
        !created.parentId &&
        !created.pr.fork &&
        !created.pr.draft
      ) {
        const [connection] = yield* tx.select().from(hostTable).limit(1)
        const [repo] = yield* tx
          .select()
          .from(repositoriesTable)
          .where(eq(repositoriesTable.id, created.repositoryId))
        if (
          connection &&
          connectionKey(connection) === connectionKey(host) &&
          repo?.active &&
          repo.enabled &&
          repo.publish &&
          repo.fullName === created.repo
        ) {
          const channels: Array<ProgressChannel> = []
          if (repo.progressChecks) {
            channels.push('check')
          }
          if (repo.progressComment) {
            channels.push('comment')
          }
          for (const channel of channels) {
            yield* tx.insert(deliveryTable).values({
              reviewId: created.id,
              channel,
              connection: connectionKey(host),
              installationId: repo.installationId || null,
            })
          }
        }
      }
      const interrupted: Array<string> = []
      if (row.trigger !== 'manual') {
        // Newer work replaces queued automatic work on the same PR. A queued request for the
        // same revision stays: each maintainer request runs.
        const superseded = yield* tx
          .update(reviewsTable)
          .set({ phase: 'superseded', updatedAt: at })
          .where(
            and(
              eq(reviewsTable.repositoryId, row.repositoryId),
              eq(reviewsTable.number, row.number),
              ne(reviewsTable.id, created.id),
              eq(reviewsTable.phase, 'queued'),
              ne(reviewsTable.trigger, 'manual'),
              or(eq(reviewsTable.trigger, 'automatic'), ne(reviewsTable.headSha, row.headSha)),
            ),
          )
          .returning({ id: reviewsTable.id })
        for (const old of superseded) {
          yield* tx.insert(eventsTable).values({ reviewId: old.id, kind: 'review', at })
        }
        // Abort only after this transaction commits. A GitHub write already
        // in flight is reconciled by the publisher, never retried here.
        const stale = yield* tx
          .update(reviewsTable)
          .set({ cancelRequested: true, updatedAt: at })
          .where(
            and(
              eq(reviewsTable.repositoryId, row.repositoryId),
              eq(reviewsTable.number, row.number),
              ne(reviewsTable.id, created.id),
              inArray(reviewsTable.phase, ['preparing', 'investigating', 'verifying']),
              ne(reviewsTable.trigger, 'manual'),
              ne(reviewsTable.headSha, row.headSha),
            ),
          )
          .returning({ id: reviewsTable.id })
        interrupted.push(...stale.map((r) => r.id))
      }
      yield* tx.insert(eventsTable).values({ reviewId: created.id, kind: 'review', at })
      return { ...created, interrupted }
    })

  /** Stop automatic work on one PR for a pause. Explicit requests and posting runs keep going. */
  const pauseAutomatic = (tx: Tx, repositoryId: string, number: number, at: string) =>
    Effect.gen(function* () {
      const scope = and(
        eq(reviewsTable.repositoryId, repositoryId),
        eq(reviewsTable.number, number),
        eq(reviewsTable.trigger, 'automatic'),
      )
      // Release the run key, so resuming can queue the same revision again.
      const queued = yield* tx
        .update(reviewsTable)
        .set({ phase: 'cancelled', cancelRequested: true, runKey: null, updatedAt: at })
        .where(and(scope, eq(reviewsTable.phase, 'queued')))
        .returning({ id: reviewsTable.id })
      for (const { id } of queued) {
        yield* tx.insert(eventsTable).values({
          reviewId: id,
          kind: 'activity',
          payload: { phase: 'cancelled', message: PAUSED_MESSAGE },
          at,
        })
      }
      const running = yield* tx
        .update(reviewsTable)
        .set({ cancelRequested: true, runKey: null, updatedAt: at })
        .where(and(scope, inArray(reviewsTable.phase, ['preparing', 'investigating', 'verifying'])))
        .returning({ id: reviewsTable.id })
      for (const { id } of running) {
        yield* tx.insert(eventsTable).values({
          reviewId: id,
          kind: 'activity',
          payload: { phase: 'cancelled', message: PAUSED_MESSAGE },
          at,
        })
      }
      const [posting] = yield* tx
        .select({ id: reviewsTable.id })
        .from(reviewsTable)
        .where(and(scope, eq(reviewsTable.phase, 'publishing')))
        .limit(1)
      return { interrupted: running.map((r) => r.id), posting: Boolean(posting) }
    })

  const setPaused = (
    tx: Tx,
    repositoryId: string,
    number: number,
    paused: boolean,
    commandId: string,
    at: string,
  ) =>
    tx
      .insert(pullStatesTable)
      .values({ repositoryId, number, paused, commandId, updatedAt: at })
      .onConflictDoUpdate({
        target: [pullStatesTable.repositoryId, pullStatesTable.number],
        set: { paused, commandId, updatedAt: at },
      })

  const insertAction = (tx: Tx, action: NewAction) =>
    Effect.gen(function* () {
      const at = now()
      const inserted = yield* tx
        .insert(actionsTable)
        .values({
          id: randomBytes(16).toString('hex'),
          ...action,
          createdAt: at,
          updatedAt: at,
        })
        .onConflictDoNothing()
        .returning({ id: actionsTable.id })
      return inserted[0]?.id
    })

  const applyCommandTx = (tx: Tx, input: CommandInput) =>
    Effect.gen(function* () {
      const { command, host, polled, pr } = input
      const repo = yield* samePolicy(tx, host, polled, polled.id)
      if (!repo) {
        return { status: 'stale' as const }
      }
      const at = now()
      const [recorded] = yield* tx
        .insert(commandsTable)
        .values({
          id: command.id,
          repositoryId: polled.id,
          number: command.number,
          createdAt: command.createdAt,
          kind: command.kind,
          actorId: command.actorId,
        })
        .onConflictDoNothing()
        .returning({ id: commandsTable.id })
      if (!recorded) {
        return { status: 'duplicate' as const }
      }
      const publish = repo.publish
      let outcome: CommandOutcome
      let reviewId: string | undefined
      let head = pr?.headSha
      let posting = false
      const interrupted: Array<string> = []
      // A comment cannot substitute for explicit consent to send fork or draft code.
      if (!pr || pr.fork || pr.draft) {
        outcome = 'ignored'
      } else if (command.kind === 'review' || command.kind === 'full-review') {
        if (input.provider) {
          const created = yield* insertReviewTx(
            tx,
            {
              ...input.review(pr, input.provider),
              trigger: 'command',
              command: command.kind,
              runKey: null,
            },
            host,
            polled,
          )
          if (!created) {
            return yield* Effect.fail(new StaleCommand())
          }
          reviewId = created.id
          interrupted.push(...created.interrupted)
          outcome = 'queued'
        } else {
          outcome = 'no-provider'
        }
      } else if (command.kind === 'pause') {
        if (yield* pausedTx(tx, polled.id, command.number)) {
          outcome = 'already-paused'
        } else {
          yield* setPaused(tx, polled.id, command.number, true, command.id, at)
          const stopped = yield* pauseAutomatic(tx, polled.id, command.number, at)
          interrupted.push(...stopped.interrupted)
          posting = stopped.posting
          outcome = 'paused'
        }
      } else if (command.kind === 'resume') {
        if (yield* pausedTx(tx, polled.id, command.number)) {
          yield* setPaused(tx, polled.id, command.number, false, command.id, at)
          outcome = 'resumed'
          // Catch up once on the latest revision, under the normal automatic rules.
          if (input.provider && input.eligible) {
            const created = yield* insertReviewTx(
              tx,
              {
                ...input.review(pr, input.provider),
                trigger: 'automatic',
                runKey: input.runKey(pr),
              },
              host,
              polled,
            )
            if (created) {
              reviewId = created.id
              interrupted.push(...created.interrupted)
            } else {
              head = undefined
            }
          } else {
            head = undefined
          }
        } else {
          outcome = 'already-on'
        }
      } else if (command.kind === 'resolve') {
        outcome = publish ? 'resolving' : 'unavailable'
      } else {
        outcome = publish ? 'help' : 'unavailable'
      }
      yield* tx
        .update(commandsTable)
        .set({ outcome, ...(reviewId ? { reviewId } : null) })
        .where(eq(commandsTable.id, command.id))
      // Private repositories never get a reply. Nothing is written for an ignored comment.
      if (publish && outcome !== 'ignored' && outcome !== 'unavailable') {
        const base = {
          connection: connectionKey(host),
          installationId: repo.installationId || null,
          repositoryId: polled.id,
          number: command.number,
          commandId: command.id,
          reviewId: reviewId ?? null,
        }
        if (outcome === 'resolving') {
          yield* insertAction(tx, {
            ...base,
            key: `resolve:${command.id}`,
            kind: 'resolve',
            step: 'discover',
            target: { requestedAt: command.createdAt },
          })
        } else {
          yield* insertAction(tx, {
            ...base,
            key: `ack:${command.id}`,
            kind: 'ack',
            step: 'reply',
            body: input.reply({ kind: command.kind, outcome, head, posting }),
          })
        }
      }
      return { status: 'applied' as const, outcome, interrupted, reviewId }
    })

  return {
    db,
    ...makeReplyStore(db),

    // --- meta ---
    getMeta: (key: string) =>
      db
        .select()
        .from(metaTable)
        .where(eq(metaTable.key, key))
        .pipe(Effect.map((rows) => rows[0]?.value)),
    setMeta: (key: string, value: string) =>
      db
        .insert(metaTable)
        .values({ key, value })
        .onConflictDoUpdate({ target: metaTable.key, set: { value } }),

    repositoryDefaults: db
      .select()
      .from(metaTable)
      .where(eq(metaTable.key, REPOSITORY_DEFAULTS_KEY))
      .pipe(Effect.map((rows) => parseRepositoryDefaults(rows[0]?.value))),
    saveRepositoryDefaults: (defaults: RepositoryDefaults) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const value = JSON.stringify({ mode: defaults.mode, summary: defaults.summary })
          yield* tx
            .insert(metaTable)
            .values({ key: REPOSITORY_DEFAULTS_KEY, value })
            .onConflictDoUpdate({ target: metaTable.key, set: { value } })
          yield* tx.insert(eventsTable).values({ reviewId: null, kind: 'snapshot', at: now() })
          return parseRepositoryDefaults(value)
        }),
      ),

    /** Webhook settings, only while they belong to the active connection. */
    hostWebhook: (host: HostIdentity) =>
      db
        .select()
        .from(metaTable)
        .where(eq(metaTable.key, WEBHOOK_KEY))
        .pipe(
          Effect.map((rows) => {
            const hook = parseWebhook(rows[0]?.value)
            return hook && hook.connection === connectionKey(host) ? hook : undefined
          }),
        ),
    /** Replace the webhook secret of the active connection. A stale request changes nothing. */
    saveHostWebhook: (host: HostIdentity, url: string, secretSealed: string) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const [current] = yield* tx.select().from(hostTable).limit(1)
          if (!current || connectionKey(current) !== connectionKey(host)) {
            return false
          }
          const value = JSON.stringify({ connection: connectionKey(host), url, secretSealed })
          yield* tx
            .insert(metaTable)
            .values({ key: WEBHOOK_KEY, value })
            .onConflictDoUpdate({ target: metaTable.key, set: { value } })
          yield* tx.insert(eventsTable).values({ reviewId: null, kind: 'snapshot', at: now() })
          return true
        }),
      ),
    /** Record an authenticated delivery. True when it is the first since setup. */
    markWebhookDelivery: (host: HostIdentity, at: string) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const [row] = yield* tx.select().from(metaTable).where(eq(metaTable.key, WEBHOOK_KEY))
          const hook = parseWebhook(row?.value)
          if (!hook || hook.connection !== connectionKey(host)) {
            return false
          }
          yield* tx
            .update(metaTable)
            .set({ value: JSON.stringify({ ...hook, deliveredAt: at }) })
            .where(eq(metaTable.key, WEBHOOK_KEY))
          if (!hook.deliveredAt) {
            yield* tx.insert(eventsTable).values({ reviewId: null, kind: 'snapshot', at })
          }
          return !hook.deliveredAt
        }),
      ),

    checksDenied: (host: HostIdentity) =>
      db
        .select()
        .from(metaTable)
        .where(eq(metaTable.key, CHECKS_DENIED_KEY))
        .pipe(Effect.map((rows) => rows[0]?.value === connectionKey(host))),
    /** Remember (or forget) that the host refused a status check. True when this changed. */
    setChecksDenied: (host: HostIdentity, denied: boolean) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const key = connectionKey(host)
          const [current] = yield* tx.select().from(hostTable).limit(1)
          const [row] = yield* tx
            .select()
            .from(metaTable)
            .where(eq(metaTable.key, CHECKS_DENIED_KEY))
          const was = row?.value === key
          if (was === denied || !current || connectionKey(current) !== key) {
            return false
          }
          if (denied) {
            yield* tx
              .insert(metaTable)
              .values({ key: CHECKS_DENIED_KEY, value: key })
              .onConflictDoUpdate({ target: metaTable.key, set: { value: key } })
          } else {
            yield* tx.delete(metaTable).where(eq(metaTable.key, CHECKS_DENIED_KEY))
          }
          yield* tx.insert(eventsTable).values({ reviewId: null, kind: 'snapshot', at: now() })
          return true
        }),
      ),

    /** Replace the UI-set review limits and invalidate snapshots in one transaction. */
    saveReviewSettings: (json: string) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          yield* tx
            .insert(metaTable)
            .values({ key: REVIEW_SETTINGS_KEY, value: json })
            .onConflictDoUpdate({ target: metaTable.key, set: { value: json } })
          yield* tx.insert(eventsTable).values({ reviewId: null, kind: 'snapshot', at: now() })
        }),
      ),

    // --- events ---
    cursor: client<{ m: number | bigint | null }>`select max(id) as m from events`.pipe(
      Effect.map((rows) => toNumber(rows[0]?.m)),
    ),
    eventsAfter: (after: number, limit: number) =>
      db
        .select({ id: eventsTable.id, reviewId: eventsTable.reviewId, kind: eventsTable.kind })
        .from(eventsTable)
        .where(gt(eventsTable.id, after))
        .orderBy(asc(eventsTable.id))
        .limit(limit)
        .pipe(
          Effect.map((rows): Array<EventRow> =>
            rows.map((row) => ({
              id: toNumber(row.id),
              reviewId: row.reviewId,
              kind: row.kind,
            })),
          ),
        ),
    oldestEventId: client<{ m: number | bigint | null }>`select min(id) as m from events`.pipe(
      Effect.map((rows) => toNumber(rows[0]?.m)),
    ),

    // --- providers ---
    providers: db
      .select()
      .from(providersTable)
      .orderBy(providerPriority, asc(providersTable.createdAt), asc(providersTable.id)),
    provider: (id: string) =>
      db
        .select()
        .from(providersTable)
        .where(eq(providersTable.id, id))
        .pipe(Effect.map((rows) => rows[0])),
    /**
     * Insert or update a provider. Detected limits are only touched when `resetDetected` is set
     * (the endpoint or model changed), so a concurrent provider test is never overwritten by a
     * plain rename.
     */
    upsertProvider: (row: typeof providersTable.$inferInsert, resetDetected = false) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          yield* tx
            .insert(providersTable)
            .values(row)
            .onConflictDoUpdate({
              target: providersTable.id,
              set: {
                name: row.name,
                baseUrl: row.baseUrl,
                model: row.model,
                apiKeySealed: row.apiKeySealed,
                contextWindowTokens: row.contextWindowTokens ?? null,
                maxInputTokens: row.maxInputTokens ?? null,
                maxOutputTokens: row.maxOutputTokens ?? null,
                ...(resetDetected
                  ? {
                      detectedContextWindowTokens: null,
                      detectedMaxInputTokens: null,
                      detectedMaxOutputTokens: null,
                    }
                  : null),
              },
            })
          yield* tx.insert(eventsTable).values({ reviewId: null, kind: 'snapshot', at: now() })
        }),
      ),
    /**
     * Store limits an endpoint reported, only if the profile is still exactly the one that was
     * asked (id, endpoint, model, key). Returns whether anything changed; a stale answer from an
     * edited profile is dropped without a write or notification.
     */
    saveDetectedLimits: (
      expected: Pick<
        typeof providersTable.$inferSelect,
        'id' | 'baseUrl' | 'model' | 'apiKeySealed'
      >,
      detected: ModelLimits,
    ) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const values = {
            detectedContextWindowTokens: detected.contextWindowTokens ?? null,
            detectedMaxInputTokens: detected.maxInputTokens ?? null,
            detectedMaxOutputTokens: detected.maxOutputTokens ?? null,
          }
          const updated = yield* tx
            .update(providersTable)
            .set(values)
            .where(
              and(
                eq(providersTable.id, expected.id),
                eq(providersTable.baseUrl, expected.baseUrl),
                eq(providersTable.model, expected.model),
                expected.apiKeySealed === null
                  ? isNull(providersTable.apiKeySealed)
                  : eq(providersTable.apiKeySealed, expected.apiKeySealed),
              ),
            )
            .returning({ id: providersTable.id })
          if (updated.length > 0) {
            yield* tx.insert(eventsTable).values({ reviewId: null, kind: 'snapshot', at: now() })
          }
          return updated.length > 0
        }),
      ),
    setDefaultProvider: (id: string) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const [row] = yield* tx.select().from(providersTable).where(eq(providersTable.id, id))
          if (!row) {
            return undefined
          }
          yield* tx
            .insert(metaTable)
            .values({ key: defaultProviderKey, value: id })
            .onConflictDoUpdate({ target: metaTable.key, set: { value: id } })
          yield* tx.insert(eventsTable).values({ reviewId: null, kind: 'snapshot', at: now() })
          return row
        }),
      ),
    deleteProvider: (id: string) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const deleted = yield* tx
            .delete(providersTable)
            .where(eq(providersTable.id, id))
            .returning({ id: providersTable.id })
          if (deleted.length > 0) {
            yield* tx
              .delete(metaTable)
              .where(and(eq(metaTable.key, defaultProviderKey), eq(metaTable.value, id)))
            yield* tx.insert(eventsTable).values({ reviewId: null, kind: 'snapshot', at: now() })
          }
          return deleted.length > 0
        }),
      ),
    toProvider: (row: ProviderRow): Provider => ({
      id: row.id,
      name: row.name,
      baseUrl: row.baseUrl,
      model: row.model,
      hasKey: row.apiKeySealed !== null,
      ...manualLimits(row),
      ...(hasLimits(detectedLimits(row)) ? { detectedLimits: detectedLimits(row) } : null),
    }),

    // --- active code host ---
    hostConnection: db
      .select()
      .from(hostTable)
      .where(eq(hostTable.id, 1))
      .pipe(Effect.map((rows) => rows[0])),
    // A rename updates neither credentials nor automation. A stale sync for a
    // different App must never overwrite the newly connected identity.
    refreshHostSlug: (host: HostIdentity, slug: string) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const [changed] = yield* tx
            .update(hostTable)
            .set({ slug, updatedAt: now() })
            .where(
              and(
                eq(hostTable.provider, host.provider),
                eq(hostTable.origin, host.origin),
                eq(hostTable.account, host.account),
                ne(hostTable.slug, slug),
              ),
            )
            .returning({ id: hostTable.id })
          if (changed) {
            yield* tx.insert(eventsTable).values({ reviewId: null, kind: 'snapshot', at: now() })
          }
          return Boolean(changed)
        }),
      ),
    saveHost: (
      host: HostIdentity,
      slug: string,
      credentialSealed: string,
      webhook?: { url: string; secretSealed: string },
    ) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const [old] = yield* tx.select().from(hostTable).limit(1)
          if (old && connectionKey(old) !== connectionKey(host)) {
            // Credentials for another account/instance cannot inherit active access or posting consent.
            yield* tx
              .update(repositoriesTable)
              .set({ active: false, enabled: false, publish: false, descriptionSummary: false })
            yield* tx.delete(deliveryTable)
            yield* tx.delete(pullStatesTable)
            yield* tx
              .update(actionsTable)
              .set({ state: 'skipped', reason: 'connection', updatedAt: now() })
              .where(inArray(actionsTable.state, ['ready', 'sending']))
            yield* tx.delete(metaTable).where(eq(metaTable.key, WEBHOOK_KEY))
          }
          // New credentials may come with new permissions. The next check delivery finds out.
          yield* tx.delete(metaTable).where(eq(metaTable.key, CHECKS_DENIED_KEY))
          if (webhook) {
            const value = JSON.stringify({ connection: connectionKey(host), ...webhook })
            yield* tx
              .insert(metaTable)
              .values({ key: WEBHOOK_KEY, value })
              .onConflictDoUpdate({ target: metaTable.key, set: { value } })
          }
          const values = {
            id: 1,
            provider: host.provider,
            origin: host.origin,
            account: host.account,
            slug,
            credentialSealed,
            updatedAt: now(),
          }
          yield* tx
            .insert(hostTable)
            .values(values)
            .onConflictDoUpdate({ target: hostTable.id, set: values })
          yield* tx.insert(eventsTable).values({ reviewId: null, kind: 'snapshot', at: now() })
        }),
      ),

    // --- repositories ---
    repositories: db
      .select()
      .from(repositoriesTable)
      .where(eq(repositoriesTable.active, true))
      .orderBy(asc(repositoriesTable.fullName))
      .pipe(Effect.map((rows) => rows.map(toRepository))),
    repository: (id: string) =>
      db
        .select()
        .from(repositoriesTable)
        .where(and(eq(repositoriesTable.id, id), eq(repositoriesTable.active, true)))
        .pipe(Effect.map((rows) => (rows[0] ? toRepository(rows[0]) : undefined))),
    repositoryRow: (id: string) =>
      db
        .select()
        .from(repositoriesTable)
        .where(eq(repositoriesTable.id, id))
        .pipe(Effect.map((rows) => rows[0])),
    /** Replace the accessible set. Existing flags are kept; vanished repos are deactivated and switched off. */
    syncRepositories: (repos: Array<Repository>, host: HostIdentity) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const [current] = yield* tx.select().from(hostTable).limit(1)
          if (!current || connectionKey(current) !== connectionKey(host)) {
            return false
          }
          const ids = repos.map((r) => r.id)
          const [stored] = yield* tx
            .select()
            .from(metaTable)
            .where(eq(metaTable.key, REPOSITORY_DEFAULTS_KEY))
          const defaults = parseRepositoryDefaults(stored?.value)
          const automatic = defaults.mode !== 'manual'
          // Like turning Automatic on by hand: only pull requests and commands after discovery.
          const discoveredAt = now()
          for (const repo of repos) {
            yield* tx
              .insert(repositoriesTable)
              .values({
                id: repo.id,
                fullName: repo.fullName,
                installationId: repo.installationId ?? 0,
                // First discovery only. Resync and upgrades never change these.
                enabled: automatic,
                publish: defaults.mode === 'publish',
                automaticSince: automatic ? discoveredAt : null,
                commandsSince: automatic ? discoveredAt : null,
                descriptionSummary: defaults.summary === 'description',
                summaryDisabled: defaults.summary === 'disabled',
                active: true,
              })
              .onConflictDoUpdate({
                target: repositoriesTable.id,
                set: {
                  fullName: repo.fullName,
                  installationId: repo.installationId ?? 0,
                  active: true,
                },
              })
            // The host ID outlives a rename or transfer, so saved reviews move to the new name.
            const link = sql`json_extract(${reviewsTable.pr}, '$.url')`
            const renamed = yield* tx
              .update(reviewsTable)
              .set({
                repo: repo.fullName,
                pr: sql`json_set(${reviewsTable.pr}, '$.url', replace(${link}, '/' || ${reviewsTable.repo} || '/', ${`/${repo.fullName}/`}))`,
              })
              .where(
                and(eq(reviewsTable.repositoryId, repo.id), ne(reviewsTable.repo, repo.fullName)),
              )
              .returning({ id: reviewsTable.id })
            for (const { id } of renamed) {
              yield* tx.insert(eventsTable).values({ reviewId: id, kind: 'review', at: now() })
            }
          }
          yield* tx
            .update(repositoriesTable)
            .set({
              active: false,
              enabled: false,
              publish: false,
              descriptionSummary: false,
              summaryDisabled: false,
            })
            .where(ids.length > 0 ? sql`${repositoriesTable.id} not in ${ids}` : sql`1 = 1`)
          yield* tx
            .delete(pullStatesTable)
            .where(ids.length > 0 ? sql`${pullStatesTable.repositoryId} not in ${ids}` : sql`1 = 1`)
          yield* tx.insert(eventsTable).values({ reviewId: null, kind: 'snapshot', at: now() })
          return true
        }),
      ),
    setRepositoryProgress: (
      id: string,
      options: { progressChecks: boolean; progressComment: boolean },
    ) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const [row] = yield* tx
            .update(repositoriesTable)
            .set(options)
            .where(and(eq(repositoriesTable.id, id), eq(repositoriesTable.active, true)))
            .returning()
          if (!row) {
            return undefined
          }
          yield* tx.insert(eventsTable).values({ kind: 'snapshot', at: now() })
          return toRepository(row)
        }),
      ),
    /** Only a publishing repository can change it. Undefined when that isn't the case now. */
    setResolveAddressed: (id: string, resolveAddressed: boolean) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const [row] = yield* tx
            .update(repositoriesTable)
            .set({ resolveAddressed })
            .where(
              and(
                eq(repositoriesTable.id, id),
                eq(repositoriesTable.active, true),
                eq(repositoriesTable.enabled, true),
                eq(repositoriesTable.publish, true),
              ),
            )
            .returning()
          if (!row) {
            return undefined
          }
          if (!resolveAddressed) {
            // Turning it off stops closures that haven't started. A write already sent is looked up.
            yield* tx
              .update(actionsTable)
              .set({ state: 'skipped', reason: 'off', updatedAt: now() })
              .where(
                and(
                  eq(actionsTable.repositoryId, id),
                  eq(actionsTable.kind, 'address'),
                  eq(actionsTable.state, 'ready'),
                  eq(actionsTable.step, 'reply'),
                ),
              )
          }
          yield* tx.insert(eventsTable).values({ kind: 'snapshot', at: now() })
          return toRepository(row)
        }),
      ),
    /**
     * Answer people in Rook's threads, only for a publishing repository. Turning it on starts a
     * new window, so earlier replies never get an answer. Turning it off lets queued ones go.
     */
    setReplyInThreads: (id: string, replyInThreads: boolean) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const at = now()
          const [row] = yield* tx
            .update(repositoriesTable)
            .set({
              replyInThreads,
              repliesSince: replyInThreads
                ? sql`CASE WHEN ${repositoriesTable.replyInThreads} THEN ${repositoriesTable.repliesSince} ELSE ${at} END`
                : sql`${repositoriesTable.repliesSince}`,
            })
            .where(
              and(
                eq(repositoriesTable.id, id),
                eq(repositoriesTable.active, true),
                eq(repositoriesTable.enabled, true),
                eq(repositoriesTable.publish, true),
              ),
            )
            .returning()
          if (!row) {
            return undefined
          }
          if (!replyInThreads) {
            yield* tx
              .update(threadRepliesTable)
              .set({ state: 'skipped', reason: 'off', updatedAt: at })
              .where(
                and(
                  eq(threadRepliesTable.repositoryId, id),
                  eq(threadRepliesTable.state, 'queued'),
                ),
              )
            // An answer that hasn't gone out stays unsent. One already sending is looked up.
            yield* tx
              .update(actionsTable)
              .set({ state: 'skipped', reason: 'off', updatedAt: at })
              .where(
                and(
                  eq(actionsTable.repositoryId, id),
                  eq(actionsTable.kind, 'answer'),
                  eq(actionsTable.state, 'ready'),
                ),
              )
          }
          yield* tx.insert(eventsTable).values({ kind: 'snapshot', at })
          return toRepository(row)
        }),
      ),
    /** Whether new learnings wait for approval. Existing learnings keep their state. */
    setApproveLearnings: (id: string, approveLearnings: boolean) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const [row] = yield* tx
            .update(repositoriesTable)
            .set({ approveLearnings })
            .where(and(eq(repositoriesTable.id, id), eq(repositoriesTable.active, true)))
            .returning()
          if (!row) {
            return undefined
          }
          yield* tx.insert(eventsTable).values({ kind: 'snapshot', at: now() })
          return toRepository(row)
        }),
      ),
    /** What earlier publications of this PR posted inline, to find a finding's thread again. */
    publishedInline: (repositoryId: string, number: number, before: string) =>
      db
        .select({ inline: reviewsTable.inline })
        .from(reviewsTable)
        .where(
          and(
            eq(reviewsTable.repositoryId, repositoryId),
            eq(reviewsTable.number, number),
            eq(reviewsTable.publication, 'published'),
            lt(reviewsTable.createdAt, before),
          ),
        )
        .pipe(Effect.map((rows) => rows.flatMap((r) => r.inline ?? []))),
    setDescriptionSummary: (id: string, descriptionSummary: boolean, summaryDisabled = false) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const [row] = yield* tx
            .update(repositoriesTable)
            .set({ descriptionSummary, summaryDisabled })
            .where(and(eq(repositoriesTable.id, id), eq(repositoriesTable.active, true)))
            .returning()
          if (!row) {
            return undefined
          }
          yield* tx.insert(eventsTable).values({ kind: 'snapshot', at: now() })
          return toRepository(row)
        }),
      ),
    setRepositoryFlags: (id: string, enabled: boolean, publish: boolean) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const at = now()
          // Start a new opt-in window only on manual -> automatic. Switching
          // publication mode must not lose follow-up reviews or replay comments.
          const rows = yield* tx
            .update(repositoriesTable)
            .set({
              enabled,
              publish,
              automaticSince: enabled
                ? sql`CASE WHEN ${repositoriesTable.enabled} THEN ${repositoriesTable.automaticSince} ELSE ${at} END`
                : null,
              commandsSince: enabled
                ? sql`CASE WHEN ${repositoriesTable.enabled} THEN ${repositoriesTable.commandsSince} ELSE ${at} END`
                : null,
              // Starting to publish starts a new window for answers in threads, never a backlog.
              repliesSince:
                enabled && publish
                  ? sql`CASE WHEN ${repositoriesTable.enabled} AND ${repositoriesTable.publish} THEN ${repositoriesTable.repliesSince} ELSE ${at} END`
                  : sql`${repositoriesTable.repliesSince}`,
            })
            .where(and(eq(repositoriesTable.id, id), eq(repositoriesTable.active, true)))
            .returning()
          if (rows[0] && !enabled) {
            // Manual mode forgets paused pull requests. Turning automation on again starts fresh.
            yield* tx.delete(pullStatesTable).where(eq(pullStatesTable.repositoryId, id))
          }
          if (rows[0]) {
            yield* tx.insert(eventsTable).values({ reviewId: null, kind: 'snapshot', at: now() })
          }
          return rows[0] ? toRepository(rows[0]) : undefined
        }),
      ),
    /** Null inherits repository YAML; an explicit empty branch list means default only. */
    setFilters: (
      id: string,
      filters:
        | { pathFilters: Array<string> | null }
        | { baseBranches: Array<string> | null }
        | { skipAuthors: Array<string> | null; skipTitleKeywords: Array<string> | null },
    ) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const rows = yield* tx
            .update(repositoriesTable)
            .set(filters)
            .where(and(eq(repositoriesTable.id, id), eq(repositoriesTable.active, true)))
            .returning()
          if (rows[0]) {
            yield* tx.insert(eventsTable).values({ reviewId: null, kind: 'snapshot', at: now() })
          }
          return rows[0] ? toRepository(rows[0]) : undefined
        }),
      ),
    /** Commands always move on. `replies` moves the separate reply cursor after a complete look. */
    markPolled: (repo: Repository, at: string, replies?: string) =>
      db
        .update(repositoriesTable)
        .set({
          lastPolledAt: at,
          commandsSince: at,
          ...(replies ? { repliesCursor: replies } : null),
        })
        .where(
          and(
            eq(repositoriesTable.id, repo.id),
            eq(repositoriesTable.enabled, true),
            repo.automaticSince
              ? eq(repositoriesTable.automaticSince, repo.automaticSince)
              : isNull(repositoriesTable.automaticSince),
          ),
        ),

    // --- reviews ---
    /** Keyset pagination stays stable when another run arrives. Only send the
     * searchable identity and outcome, never review text, policy or patches. */
    repositoryReviews: (repositoryId: string, query: string, after?: string) =>
      Effect.gen(function* () {
        const t = reviewsTable
        const cursor = after
          ? (yield* db
              .select({ id: t.id, at: t.createdAt })
              .from(t)
              .where(and(eq(t.id, after), eq(t.repositoryId, repositoryId))))[0]
          : undefined
        if (after && !cursor) {
          return undefined
        }
        const term = query.trim().toLowerCase()
        const number = /^#?\d{1,15}$/.test(term) ? Number(term.replace('#', '')) : undefined
        const search =
          number !== undefined
            ? eq(t.number, number)
            : term
              ? sql`instr(lower(json_extract(${t.pr},'$.title') || ' ' || json_extract(${t.pr},'$.head') || ' ' || json_extract(${t.pr},'$.author') || ' ' || ${t.headSha} || ' ' || ${t.model}),${term}) > 0`
              : undefined
        const rows = yield* db
          .select({
            id: t.id,
            pr: t.pr,
            phase: t.phase,
            createdAt: t.createdAt,
            model: t.model,
            publication: t.publication,
            preview: t.preview,
            pass: sql<number | null>`json_extract(${t.series},'$.pass')`,
            findings: sql<
              number | null
            >`json_array_length(${t.result},'$.findings') + coalesce(json_extract(${t.series},'$.priorFindings'),0)`,
          })
          .from(t)
          .where(
            and(
              eq(t.repositoryId, repositoryId),
              search,
              cursor
                ? or(
                    lt(t.createdAt, cursor.at),
                    and(eq(t.createdAt, cursor.at), lt(t.id, cursor.id)),
                  )
                : undefined,
            ),
          )
          .orderBy(desc(t.createdAt), desc(t.id))
          .limit(41)
        const fixes =
          after || term
            ? undefined
            : fixCounts(
                yield* db
                  .select({
                    number: t.number,
                    inline: t.inline,
                    followUp: sql<unknown>`json_extract(${t.result},'$.followUp.findings')`.mapWith(
                      readFollowUp,
                    ),
                  })
                  .from(t)
                  .where(
                    and(
                      eq(t.repositoryId, repositoryId),
                      eq(t.publication, 'published'),
                      gte(t.createdAt, new Date(Date.now() - FIX_DAYS * 86_400_000).toISOString()),
                    ),
                  )
                  .orderBy(asc(t.createdAt), asc(t.id)),
              )
        return {
          ...(fixes?.posted ? { fixes: { days: FIX_DAYS, ...fixes } } : null),
          items: rows.slice(0, 40).map(({ publication, preview, pass, findings, ...row }) => ({
            ...row,
            preview: publication === 'none' && (preview || row.phase === 'completed'),
            publicationIssue: publication === 'ambiguous',
            ...(pass === null ? null : { pass: Number(pass) }),
            ...(findings === null ? null : { findings: Number(findings) }),
          })),
          ...(rows.length > 40 ? { next: rows[39].id } : null),
        }
      }),
    pullTarget: (id: string) =>
      db
        .select({ repositoryId: reviewsTable.repositoryId, number: reviewsTable.number })
        .from(reviewsTable)
        .where(eq(reviewsTable.id, id))
        .pipe(Effect.map((rows) => rows[0])),
    reviewRow: (id: string) => reviewById(db, id),
    /** A manual preview is never a baseline, even if it reviewed the same PR.
     * Scope validation in the reviewer gates reuse of any prior findings. */
    automaticBaseline: (row: ReviewRow) =>
      Effect.gen(function* () {
        // The automatic run key without its head. A plain `review` command may reuse the same
        // history; `full review` and manual runs never do.
        let prefix: string
        if (row.trigger === 'automatic' && row.runKey) {
          prefix = row.runKey.slice(0, -row.headSha.length)
        } else if (row.trigger === 'command' && row.command === 'review') {
          const [repo] = yield* db
            .select({ installationId: repositoriesTable.installationId })
            .from(repositoriesTable)
            .where(eq(repositoriesTable.id, row.repositoryId))
          if (!repo) {
            return undefined
          }
          prefix = [repo.installationId, row.repositoryId, row.number, row.pr.base, ''].join(':')
        } else {
          return undefined
        }
        const t = reviewsTable
        const [old] = yield* db
          .select({ id: t.id, head: t.headSha, key: t.runKey, result: t.result, memory: t.memory })
          .from(t)
          .where(
            and(
              eq(t.repositoryId, row.repositoryId),
              eq(t.number, row.number),
              eq(t.baseSha, row.baseSha),
              ne(t.headSha, row.headSha),
              eq(t.trigger, 'automatic'),
              eq(t.providerId, row.providerId),
              eq(t.model, row.model),
              // A review posted with a gap is the latest published state of the PR. It is never a
              // baseline itself, and it hides older ones, so the next push reviews everything.
              or(
                eq(t.phase, 'completed'),
                and(eq(t.phase, 'incomplete'), eq(t.publication, 'published')),
              ),
              eq(t.preview, row.preview),
              eq(t.publication, row.preview ? 'none' : 'published'),
            ),
          )
          .orderBy(desc(t.createdAt), desc(t.id))
          .limit(1)
        if (!old?.result || !hasCompleteCoverage(old.result) || old.key !== prefix + old.head) {
          return undefined
        }
        return {
          head: old.head,
          ...(old.memory
            ? {
                previousId: old.id,
                memory: old.memory,
                walkthrough: old.result.walkthrough,
                // Bounded detail so the next push can recheck the same failure.
                issues: [
                  ...old.result.findings,
                  ...(old.result.followUp?.findings.filter(
                    (f) =>
                      f.status === 'unconfirmed' ||
                      (f.status === 'still-present' &&
                        !old.result?.findings.some(
                          (n) =>
                            n.path === f.path &&
                            n.title === f.title &&
                            (!f.failureScenario || n.failureScenario === f.failureScenario),
                        )),
                  ) ?? []),
                ]
                  .slice(0, 100)
                  .map((f) => ({
                    path: f.path,
                    line: f.line,
                    title: f.title,
                    ...(f.explanation ? { explanation: f.explanation.slice(0, 1200) } : null),
                    ...(f.failureScenario
                      ? { failureScenario: f.failureScenario.slice(0, 1200) }
                      : null),
                    ...('evidence' in f && Array.isArray(f.evidence)
                      ? { evidence: f.evidence.slice(0, 4).map((e) => e.slice(0, 300)) }
                      : null),
                  })),
              }
            : null),
          findingPaths: Array.from(new Set(old.result.findings.map((f) => f.path))),
        }
      }),
    reviewDetail: (id: string) =>
      Effect.gen(function* () {
        const row = yield* reviewById(db, id)
        if (!row) {
          return undefined
        }
        const next = (yield* liveChildren(db, [id])).get(id)
        const paused = yield* pausedTx(db, row.repositoryId, row.number)
        const actions = yield* db
          .select()
          .from(actionsTable)
          .where(and(eq(actionsTable.reviewId, id), eq(actionsTable.kind, 'address')))
        const threads = actions
          .flatMap((a) => threadOutcome(a) ?? [])
          .sort((a, b) => a.index - b.index)
        return toReview(row, yield* activityFor(id), true, next, { paused, threads })
      }),
    /** Consistent snapshot: cursor and rows from one read transaction. */
    snapshot: (limit: number) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const cursorRows = yield* tx
            .select({ m: sql<number | bigint | null>`max(${eventsTable.id})` })
            .from(eventsTable)
          const rows = yield* (
            tx
              // The inbox never returns patches or policy documents. Avoid
              // materializing up to 200 multi-megabyte diffs on every live refresh.
              .select({
                ...getColumns(reviewsTable),
                memory: sql<null>`null`,
                diff: sql<null>`null`,
                policy: sql<null>`null`,
              })
              .from(reviewsTable)
              .orderBy(desc(reviewsTable.createdAt), desc(reviewsTable.id))
              .limit(limit)
          )
          yield* restoreStalled(tx, rows)
          const latest = yield* latestActivity(
            tx,
            rows.map((r) => r.id),
          )
          const next = yield* liveChildren(
            tx,
            rows.filter((r) => r.series !== null).map((r) => r.id),
          )
          const repositories = yield* tx
            .select()
            .from(repositoriesTable)
            .where(eq(repositoriesTable.active, true))
            .orderBy(asc(repositoriesTable.fullName))
          const providers = yield* tx
            .select()
            .from(providersTable)
            .orderBy(providerPriority, asc(providersTable.createdAt), asc(providersTable.id))
          const paused = new Set(
            (yield* tx
              .select({
                repositoryId: pullStatesTable.repositoryId,
                number: pullStatesTable.number,
              })
              .from(pullStatesTable)
              .where(eq(pullStatesTable.paused, true))).map((p) => `${p.repositoryId}#${p.number}`),
          )
          return {
            cursor: toNumber(cursorRows[0]?.m),
            reviews: rows.map((row) => {
              const last = latest.get(row.id)
              return toReview(row, last ? [last] : [], false, next.get(row.id), {
                paused: paused.has(`${row.repositoryId}#${row.number}`),
              })
            }),
            repositories: repositories.map(toRepository),
            providers,
          }
        }),
      ),

    /**
     * Insert a queued review and its first event. Automatic runs carry a unique
     * run key; a duplicate key is a no-op and returns undefined.
     */
    insertReview: (row: NewReview, host?: HostIdentity, polled?: Repository) =>
      db.transaction((tx) => insertReviewTx(tx, row, host, polled)),

    /**
     * Handle one verified comment command: record it, apply its effect, queue any review and
     * reserve the public reply, all in one transaction. A replayed comment ID changes nothing.
     * `stale` means the repository changed during the poll and nothing was written.
     */
    applyCommand: (input: CommandInput) =>
      db
        .transaction((tx) => applyCommandTx(tx, input))
        .pipe(Effect.catchTag('StaleCommand', () => Effect.succeed({ status: 'stale' as const }))),

    /** Whether automatic reviews of this pull request are paused. */
    paused: (repositoryId: string, number: number) =>
      db
        .select({ paused: pullStatesTable.paused })
        .from(pullStatesTable)
        .where(
          and(eq(pullStatesTable.repositoryId, repositoryId), eq(pullStatesTable.number, number)),
        )
        .pipe(Effect.map((rows) => rows[0]?.paused === true)),

    liveChild: (parentId: string) =>
      liveChildren(db, [parentId]).pipe(Effect.map((children) => children.get(parentId))),
    /**
     * Queue the next pass of an incomplete review as a private manual preview of the same pinned
     * PR, provider and model. Check and insert share one transaction and a unique index backs
     * them, so duplicate or concurrent requests (and replays after a restart) resolve to the one
     * live child: `created` tells whether this call made it.
     */
    insertContinuation: (parentId: string, childId: string) =>
      db.transaction((tx) => insertChild(tx, parentId, childId)),

    /** Atomically claim the oldest queued review (raw SQL: single UPDATE ... RETURNING). */
    claim: Effect.gen(function* () {
      const at = now()
      const rows = yield* client<{ id: string }>`
          update reviews set phase = 'preparing', attempts = attempts + 1, updated_at = ${at}
          where id = (
            select id from reviews where phase = 'queued' and cancel_requested = 0
            order by created_at asc, id asc limit 1
          ) and phase = 'queued'
          returning id`
      const id = rows[0]?.id
      if (!id) {
        return undefined
      }
      yield* append(id, 'activity', {
        phase: 'preparing',
        message: 'Preparing repository snapshot',
      })
      return id
    }),
    /** One outstanding explicit publication per review. Claim and notify in
     * one transaction before any GitHub I/O. Restart treats it as ambiguous. */
    claimPublication: (
      id: string,
      updatedAt: string,
      descriptionSummary = false,
      summaryDisabled = false,
    ) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const at = now()
          const [claimed] = yield* tx
            .update(reviewsTable)
            .set({
              phase: 'publishing',
              publication: 'pending',
              descriptionSummary,
              summaryDisabled,
              updatedAt: at,
            })
            .where(
              and(
                eq(reviewsTable.id, id),
                eq(reviewsTable.phase, 'completed'),
                eq(reviewsTable.publication, 'none'),
                eq(reviewsTable.updatedAt, updatedAt),
                eq(reviewsTable.cancelRequested, false),
                isNull(reviewsTable.error),
              ),
            )
            .returning({ id: reviewsTable.id })
          if (!claimed) {
            return false
          }
          yield* tx.insert(eventsTable).values({
            reviewId: id,
            kind: 'activity',
            at,
            payload: { phase: 'publishing', message: 'Publishing confirmed review to GitHub' },
          })
          return true
        }),
      ),
    /** Update review state and log an activity entry in the same transaction. */
    transition: (
      id: string,
      update: Partial<
        Pick<
          ReviewRow,
          | 'phase'
          | 'error'
          | 'result'
          | 'memory'
          | 'diff'
          | 'policy'
          | 'publication'
          | 'descriptionSummary'
          | 'summaryDisabled'
          | 'series'
          | 'continuation'
          | 'proofs'
          | 'inline'
        >
      >,
      activity?: Omit<Activity, 'id' | 'at'>,
      /** Durable follow-up writes that exist only if this transition commits. */
      actions: ReadonlyArray<NewAction> = [],
    ) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const at = now()
          for (const action of actions) {
            yield* insertAction(tx, action)
          }
          yield* tx
            .update(reviewsTable)
            .set({ ...update, updatedAt: at })
            .where(eq(reviewsTable.id, id))
          if (update.phase && (DEAD_PHASES as ReadonlyArray<string>).includes(update.phase)) {
            yield* touchParent(tx, id, at)
          }
          if (activity) {
            yield* tx
              .insert(eventsTable)
              .values({ reviewId: id, kind: 'activity', payload: activity, at })
          } else {
            yield* tx.insert(eventsTable).values({ reviewId: id, kind: 'review', at })
          }
        }),
      ),
    /**
     * Move a finished automatic or command run to publishing, only if nobody asked it to stop
     * meanwhile. Checked and set in one statement, so a pause or a newer push either lands first
     * and this returns false, or finds the run already publishing and leaves it alone.
     */
    beginPublishing: (
      id: string,
      update: Partial<
        Pick<
          ReviewRow,
          | 'result'
          | 'memory'
          | 'diff'
          | 'policy'
          | 'descriptionSummary'
          | 'summaryDisabled'
          | 'series'
          | 'continuation'
          | 'proofs'
        >
      >,
    ) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const at = now()
          const [moved] = yield* tx
            .update(reviewsTable)
            .set({ ...update, phase: 'publishing', publication: 'pending', updatedAt: at })
            .where(
              and(
                eq(reviewsTable.id, id),
                eq(reviewsTable.cancelRequested, false),
                inArray(reviewsTable.phase, ['preparing', 'investigating', 'verifying']),
              ),
            )
            .returning({ id: reviewsTable.id })
          if (moved) {
            yield* tx.insert(eventsTable).values({
              reviewId: id,
              kind: 'activity',
              payload: { phase: 'publishing', message: 'Publishing to GitHub' },
              at,
            })
          }
          return Boolean(moved)
        }),
      ),
    /**
     * Cancel a review. Queued work is cancelled immediately; running work is flagged for the
     * worker. `id` is the review that was cancelled or flagged.
     */
    requestCancel: (id: string) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const at = now()
          const queued = yield* tx
            .update(reviewsTable)
            .set({ phase: 'cancelled', cancelRequested: true, updatedAt: at })
            .where(and(eq(reviewsTable.id, id), eq(reviewsTable.phase, 'queued')))
            .returning({ id: reviewsTable.id })
          if (queued[0]) {
            yield* tx.insert(eventsTable).values({
              reviewId: id,
              kind: 'activity',
              payload: { phase: 'cancelled', message: 'Cancelled' },
              at,
            })
            yield* touchParent(tx, id, at)
            return { outcome: 'cancelled' as const, id }
          }
          const running = yield* tx
            .update(reviewsTable)
            .set({ cancelRequested: true, updatedAt: at })
            .where(
              and(
                eq(reviewsTable.id, id),
                inArray(reviewsTable.phase, ['preparing', 'investigating', 'verifying']),
              ),
            )
            .returning({ id: reviewsTable.id })
          if (running.length > 0) {
            yield* tx.insert(eventsTable).values({ reviewId: id, kind: 'review', at })
          }
          return { outcome: running.length > 0 ? ('requested' as const) : ('noop' as const), id }
        }),
      ),
    /** Automatic and command reviews still waiting or investigating, for one repository. */
    openAutomatic: (repositoryId: string) =>
      db
        .select({ id: reviewsTable.id, number: reviewsTable.number })
        .from(reviewsTable)
        .where(
          and(
            eq(reviewsTable.repositoryId, repositoryId),
            ne(reviewsTable.trigger, 'manual'),
            inArray(reviewsTable.phase, ['queued', 'preparing', 'investigating', 'verifying']),
          ),
        ),
    newerReviewExists: (row: ReviewRow) =>
      db
        .select({ id: reviewsTable.id })
        .from(reviewsTable)
        .where(
          and(
            eq(reviewsTable.repositoryId, row.repositoryId),
            eq(reviewsTable.number, row.number),
            ne(reviewsTable.id, row.id),
            ne(reviewsTable.trigger, 'manual'),
            gt(reviewsTable.createdAt, row.createdAt),
          ),
        )
        .limit(1)
        .pipe(Effect.map((rows) => rows.length > 0)),

    /**
     * Startup recovery. Work interrupted before publishing is requeued (bounded
     * attempts). Interrupted publication is never retried blindly; it is marked
     * ambiguous for operator inspection.
     */
    recover: (maxAttempts: number, development = false) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const at = now()
          const rows = yield* tx
            .select()
            .from(reviewsTable)
            .where(inArray(reviewsTable.phase, ACTIVE_PHASES))
          for (const row of rows) {
            let update: Partial<ReviewRow>
            let message: string
            let phase: Phase
            if (row.phase === 'publishing') {
              // A review posted with a gap stays incomplete either way.
              phase = row.result && !hasCompleteCoverage(row.result) ? 'incomplete' : 'completed'
              update = {
                phase,
                publication: 'ambiguous',
                error:
                  'Publishing was interrupted. Check the pull request on GitHub before trying again.',
              }
              message = 'A restart interrupted publishing. It will not be retried automatically.'
            } else if (row.cancelRequested) {
              phase = 'cancelled'
              update = { phase }
              message = 'Cancelled'
            } else if (development) {
              // Watch mode can restart on every backend edit. Replaying a paid
              // investigation on each save could spend several review budgets.
              phase = 'failed'
              message =
                'The development server restarted and interrupted this review. It will not be retried automatically.'
              update = { phase, error: message }
            } else if (row.attempts >= maxAttempts) {
              phase = 'failed'
              update = { phase, error: 'This review was interrupted too many times.' }
              message = 'Failed after repeated interruptions'
            } else {
              phase = 'queued'
              update = { phase }
              message = 'Requeued after restart'
            }
            yield* tx
              .update(reviewsTable)
              .set({ ...update, leaseUntil: null, updatedAt: at })
              .where(eq(reviewsTable.id, row.id))
            yield* tx
              .insert(eventsTable)
              .values({ reviewId: row.id, kind: 'activity', payload: { phase, message }, at })
            if (phase === 'failed' || phase === 'cancelled') {
              yield* touchParent(tx, row.id, at)
            }
          }
          return rows.length
        }),
      ),

    // The delivery loop is independent of model work. Terminal signals bypass
    // the normal rate limit but never their retry backoff.
    dueProgress: (time: number) =>
      db
        .select({ delivery: deliveryTable })
        .from(deliveryTable)
        .innerJoin(reviewsTable, eq(reviewsTable.id, deliveryTable.reviewId))
        .where(
          or(
            sql`${deliveryTable.dueAt} <= ${time}`,
            and(eq(deliveryTable.failures, 0), inArray(reviewsTable.phase, TERMINAL_PHASES)),
          ),
        )
        .orderBy(asc(deliveryTable.dueAt), asc(reviewsTable.createdAt))
        .limit(24),
    progressRow: (reviewId: string, channel: ProgressChannel) =>
      db
        .select({
          delivery: deliveryTable,
          id: reviewsTable.id,
          repositoryId: reviewsTable.repositoryId,
          repo: reviewsTable.repo,
          pr: reviewsTable.pr,
          phase: reviewsTable.phase,
          preview: reviewsTable.preview,
          trigger: reviewsTable.trigger,
          parentId: reviewsTable.parentId,
          cancelRequested: reviewsTable.cancelRequested,
          publication: reviewsTable.publication,
          createdAt: reviewsTable.createdAt,
          updatedAt: reviewsTable.updatedAt,
          result: reviewsTable.result,
          files: sql<
            string | null
          >`(select json_extract(payload,'$.files') from events where review_id=${reviewsTable.id} and json_extract(payload,'$.files') is not null order by id desc limit 1)`,
          verification: sql<
            string | null
          >`(select payload from events where review_id=${reviewsTable.id} and json_extract(payload,'$.phase')='verifying' and json_extract(payload,'$.completed') is not null order by id desc limit 1)`,
        })
        .from(deliveryTable)
        .innerJoin(reviewsTable, eq(deliveryTable.reviewId, reviewsTable.id))
        .where(and(eq(deliveryTable.reviewId, reviewId), eq(deliveryTable.channel, channel)))
        .pipe(Effect.map((rows) => rows[0])),
    // A summary POST can be accepted before it becomes visible to list requests.
    // Shared by automatic, manual and progress publishers inside the provider lock.
    unresolvedComment: (repositoryId: string, number: number) =>
      db
        .select({ id: deliveryTable.reviewId })
        .from(deliveryTable)
        .innerJoin(reviewsTable, eq(reviewsTable.id, deliveryTable.reviewId))
        .where(
          and(
            eq(reviewsTable.repositoryId, repositoryId),
            eq(reviewsTable.number, number),
            eq(deliveryTable.channel, 'comment'),
            eq(deliveryTable.attempted, true),
            isNull(deliveryTable.remoteId),
          ),
        )
        .limit(1)
        .pipe(Effect.map((rows) => rows.length > 0)),
    beginProgressCreate: (id: string, channel: ProgressChannel) =>
      db
        .update(deliveryTable)
        .set({ attempted: true })
        .where(
          and(
            eq(deliveryTable.reviewId, id),
            eq(deliveryTable.channel, channel),
            eq(deliveryTable.attempted, false),
            isNull(deliveryTable.remoteId),
          ),
        )
        .returning({ id: deliveryTable.reviewId })
        .pipe(Effect.map((rows) => rows.length === 1)),
    deferProgress: (
      id: string,
      channel: ProgressChannel,
      update: Pick<typeof deliveryTable.$inferSelect, 'dueAt' | 'failures'> & {
        remoteId?: string
        lastSent?: string
        attempted?: false
      },
    ) =>
      db
        .update(deliveryTable)
        .set(update)
        .where(and(eq(deliveryTable.reviewId, id), eq(deliveryTable.channel, channel))),
    endProgress: (id: string, channel: ProgressChannel) =>
      db
        .delete(deliveryTable)
        .where(and(eq(deliveryTable.reviewId, id), eq(deliveryTable.channel, channel))),

    // --- host actions ---
    /**
     * Threads on this PR that Rook resolved, or may have resolved, through any earlier action.
     * If one is open again, a person reopened it, and Rook never resolves it again.
     */
    rookResolvedThreads: (repositoryId: string, number: number, except: string) =>
      db
        .select()
        .from(actionsTable)
        .where(
          and(
            eq(actionsTable.repositoryId, repositoryId),
            eq(actionsTable.number, number),
            ne(actionsTable.id, except),
            inArray(actionsTable.kind, ['address', 'resolve']),
          ),
        )
        .pipe(
          Effect.map(
            (rows) =>
              new Set(
                rows.flatMap((row) => {
                  if (row.kind === 'resolve') {
                    return (row.target?.threads ?? [])
                      .filter((t) => ['resolved', 'sending', 'unknown'].includes(t.state))
                      .map((t) => t.threadId)
                  }
                  const id = row.target?.threadId
                  const resolvedByRook =
                    (row.state === 'done' && row.step === 'done' && row.reason === null) ||
                    (row.step === 'resolve' &&
                      (row.state === 'sending' || row.state === 'uncertain'))
                  return id && resolvedByRook ? [id] : []
                }),
              ),
          ),
        ),
    /** Rook's latest answer in this thread at this commit, if it is posted and confirmed the fix. */
    fixedAnswer: (at: {
      repositoryId: string
      number: number
      threadId: string
      headSha: string
    }) =>
      db
        .select()
        .from(actionsTable)
        .where(
          and(
            eq(actionsTable.repositoryId, at.repositoryId),
            eq(actionsTable.number, at.number),
            eq(actionsTable.kind, 'answer'),
            eq(actionsTable.headSha, at.headSha),
            // An answer that may be out counts, so a newer one can take an older one back.
            notInArray(actionsTable.state, ['skipped', 'failed']),
          ),
        )
        .orderBy(desc(actionsTable.createdAt))
        .pipe(
          Effect.map((rows) => {
            const latest = rows.find((row) => row.target?.threadId === at.threadId)
            return latest?.state === 'done' && latest.target?.fixed ? latest : undefined
          }),
        ),
    /** Actions due now: new work, and writes whose outcome still has to be looked up. */
    dueActions: (time: number) =>
      db
        .select({ id: actionsTable.id })
        .from(actionsTable)
        .where(
          and(
            inArray(actionsTable.state, ['ready', 'sending']),
            sql`${actionsTable.dueAt} <= ${time}`,
          ),
        )
        .orderBy(asc(actionsTable.dueAt), asc(actionsTable.createdAt))
        .limit(16)
        .pipe(Effect.map((rows) => rows.map((r) => r.id))),
    action: (id: string) =>
      db
        .select()
        .from(actionsTable)
        .where(eq(actionsTable.id, id))
        .pipe(Effect.map((rows) => rows[0])),
    /**
     * Move an action on, only from the state it was read in, so two workers or a stale read can
     * never repeat a write. True when this call made the change.
     */
    advanceAction: (
      id: string,
      from: { state: ActionRow['state']; step: ActionRow['step'] },
      update: Partial<
        Pick<
          ActionRow,
          'state' | 'step' | 'reason' | 'remoteId' | 'attempts' | 'dueAt' | 'target' | 'body'
        >
      >,
    ) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const at = now()
          const [row] = yield* tx
            .update(actionsTable)
            .set({ ...update, updatedAt: at })
            .where(
              and(
                eq(actionsTable.id, id),
                eq(actionsTable.state, from.state),
                eq(actionsTable.step, from.step),
              ),
            )
            .returning({ reviewId: actionsTable.reviewId })
          if (row?.reviewId) {
            yield* tx.insert(eventsTable).values({ reviewId: row.reviewId, kind: 'review', at })
          }
          return row !== undefined
        }),
      ),
  }
})

export type Store = Effect.Success<typeof makeStore>

/** Open the SQLite database (WAL), apply reviewed migrations and build the store. */
/** Requires a Scope: the connection closes when the scope closes. */
export const openStore = (filename: string) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(SqliteClient.layer({ filename }))
    const store = yield* makeStore.pipe(Effect.provide(context))
    yield* migrate(store.db, { migrationsFolder })
    return store
  })
