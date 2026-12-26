/* eslint-disable typescript/no-unsafe-call, typescript/no-unsafe-type-assertion -- assertions over parsed JSON responses */
import { EventFrame } from '@rook/api'
import { Effect, Schema } from 'effect'
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { Provider, HostProgress, ProgressChannel, CodeHost } from '@rook/core'
import { defineHost } from './hosts'
import type { JsonObject } from './model-metadata'
import type { Running } from './server'
import {
  Client,
  fakeEngines,
  FAKE_KEY,
  newState,
  pr,
  readEvents,
  removeDir,
  result,
  sha,
  startTest,
  tempDir,
  testConfig,
  sleep,
  waitFor,
} from './testing'
import type { FakeState } from './testing'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

const launch = async (
  dir: string,
  state: FakeState,
  env: Record<string, string> = {},
  extra = {},
) => {
  const running = await startTest(testConfig(dir, env), state, extra)
  let stopped = false
  const stop = async () => {
    if (stopped) {
      return
    }
    stopped = true
    await running.stop()
  }
  cleanups.push(stop)
  return Object.assign(running, { stop })
}

const fresh = () => {
  const dir = tempDir()
  cleanups.push(() => removeDir(dir))
  return dir
}

const token = (dir: string) => readFileSync(join(dir, 'setup-token'), 'utf8').trim()

/** Fresh instance with an admin session, GitHub App, provider and synced repositories. */
const ready = async (state = newState(), env: Record<string, string> = {}) => {
  const dir = fresh()
  const running = await launch(dir, state, env)
  const client = new Client(running.url)
  const setup = await client.post('/api/setup', {
    token: token(dir),
    username: 'operator',
    password: 'correct horse battery',
  })
  expect(setup.status).toBe(200)
  expect((await client.post('/api/github', { appId: '12345', privateKey: FAKE_KEY })).status).toBe(
    200,
  )
  const provider = await client.post('/api/providers', {
    name: 'Local',
    baseUrl: 'http://127.0.0.1:9/v1',
    model: 'synthetic',
    apiKey: 'sk-test-synthetic-key',
  })
  expect(provider.status).toBe(200)
  expect((await client.post('/api/github/sync')).status).toBe(200)
  return { dir, running, client, state, providerId: provider.json.id as string }
}

const authoredPull = (number: number, author: string, title: string) => ({
  ...pr(number, number),
  author,
  title,
})
const reviewedNumbers = async (c: Client) =>
  ((await c.get('/api/snapshot')).json.reviews as Array<{ pr: { number: number } }>)
    .map((r) => r.pr.number)
    .sort((a, b) => a - b)
const branchChange = (number: number, base: string, labels = ['ready']) =>
  pr(number, number, { defaultBranch: 'trunk', base, labels })

const drain = async (running: Running) => {
  while (await Effect.runPromise(running.rook.runNext)) {
    // run until the queue is empty
  }
}

describe('bootstrap and local auth', () => {
  it('accepts a hyphenated username for both setup and subsequent logins', async () => {
    const dir = fresh()
    const running = await launch(dir, newState())
    const credentials = { username: 'test-operator', password: 'synthetic password' }
    const setup = await new Client(running.url).post('/api/setup', {
      token: token(dir),
      ...credentials,
    })
    expect(setup.status).toBe(200)
    expect((await new Client(running.url).post('/api/login', credentials)).status).toBe(200)
  })

  it('requires the one-time setup token and then a session', async () => {
    const dir = fresh()
    const running = await launch(dir, newState())
    expect(running.rootSource).toBe('generated')
    const client = new Client(running.url)

    expect((await client.get('/api/status')).json).toEqual({ auth: 'setup', mode: 'local' })
    expect((await client.get('/api/snapshot')).status).toBe(401)

    const wrong = await client.post('/api/setup', {
      token: 'nope',
      username: 'operator',
      password: 'correct horse battery',
    })
    expect(wrong.status).toBe(403)
    expect(wrong.json).toEqual({ error: 'Invalid setup token' })

    const weak = await client.post('/api/setup', {
      token: token(dir),
      username: 'operator',
      password: 'short',
    })
    expect(weak.status).toBe(400)

    const ok = await client.post('/api/setup', {
      token: token(dir),
      username: 'Operator',
      password: 'correct horse battery',
    })
    expect(ok.status).toBe(200)
    expect(ok.json).toEqual({ auth: 'authenticated', username: 'operator', mode: 'local' })
    expect(ok.headers.getSetCookie().join(';')).toMatch(/HttpOnly/i)
    expect(ok.headers.getSetCookie().join(';')).toMatch(/SameSite=Strict/i)
    expect(existsSync(join(dir, 'setup-token'))).toBe(false)

    const again = await new Client(running.url).post('/api/setup', {
      token: 'x',
      username: 'other',
      password: 'correct horse battery',
    })
    expect(again.status).toBe(409)

    expect((await client.get('/api/status')).json.auth).toBe('authenticated')
    expect((await client.get('/api/snapshot')).status).toBe(200)

    const anon = new Client(running.url)
    expect((await anon.get('/api/status')).json).toEqual({ auth: 'anonymous', mode: 'local' })
    expect(
      (await anon.post('/api/login', { username: 'operator', password: 'wrong password!' })).status,
    ).toBe(401)
    const login = await anon.post('/api/login', {
      username: 'operator',
      password: 'correct horse battery',
    })
    expect(login.status).toBe(200)
    expect((await anon.get('/api/snapshot')).status).toBe(200)

    const logout = await anon.post('/api/logout')
    expect(logout.json.auth).toBe('anonymous')
    expect((await anon.get('/api/snapshot')).status).toBe(401)
    // The other session is unaffected.
    expect((await client.get('/api/snapshot')).status).toBe(200)
  })

  it('exposes no Better Auth routes or public registration', async () => {
    const { running } = await ready()
    for (const path of [
      '/api/auth/sign-up/email',
      '/api/auth/sign-in/username',
      '/api/auth/get-session',
    ]) {
      const response = await fetch(running.url + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: running.url },
        body: JSON.stringify({
          email: 'x@example.invalid',
          password: 'correct horse battery',
          name: 'x',
        }),
      })
      expect(response.status).toBe(404)
    }
  })

  it('rejects cross-origin and non-JSON mutations', async () => {
    const { client, running } = await ready()
    const noOrigin = await fetch(running.url + '/api/providers', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: client.cookie },
      body: '{}',
    })
    expect(noOrigin.status).toBe(403)
    const evil = await client.post('/api/providers', {}, { origin: 'https://evil.example' })
    expect(evil.status).toBe(403)
    const form = await fetch(running.url + '/api/logout', {
      method: 'POST',
      headers: { 'content-type': 'text/plain', origin: running.url, cookie: client.cookie },
      body: '{}',
    })
    expect(form.status).toBe(415)
    const fetchMeta = await client.post(
      '/api/github/sync',
      {},
      { origin: '', 'sec-fetch-site': 'same-origin' },
    )
    expect(fetchMeta.status).toBe(200)
  })

  it('throttles repeated failed logins', async () => {
    const { running } = await ready()
    const client = new Client(running.url)
    for (let i = 0; i < 10; i++) {
      await client.post('/api/login', { username: 'operator', password: `wrong password ${i}` })
    }
    const blocked = await client.post('/api/login', {
      username: 'operator',
      password: 'correct horse battery',
    })
    expect(blocked.status).toBe(429)
  })

  it('ignores conflicting Better Auth environment variables', async () => {
    const saved = { ...process.env }
    process.env.BETTER_AUTH_SECRET = 'attacker-chosen-secret-value-0123456789'
    process.env.BETTER_AUTH_SECRETS = '1:attacker-chosen-secret-value-0123456789'
    process.env.BETTER_AUTH_URL = 'https://evil.example'
    process.env.BETTER_AUTH_TELEMETRY = 'true'
    try {
      const { running, client } = await ready()
      expect(process.env.BETTER_AUTH_SECRET).toBeUndefined()
      expect(process.env.BETTER_AUTH_URL).toBeUndefined()
      const ctx = await running.localAuth!.auth.$context
      expect(ctx.secret).not.toContain('attacker')
      expect(ctx.baseURL).not.toContain('evil')
      expect((await client.get('/api/snapshot')).status).toBe(200)
    } finally {
      process.env = saved
    }
  })
})

describe('root secret lifecycle', () => {
  it('reuses the generated secret across restarts and refuses a missing or wrong key', async () => {
    const dir = fresh()
    const first = await launch(dir, newState())
    const client = new Client(first.url)
    await client.post('/api/setup', {
      token: token(dir),
      username: 'operator',
      password: 'correct horse battery',
    })
    await client.post('/api/providers', {
      name: 'P',
      baseUrl: 'http://127.0.0.1:9',
      model: 'm',
      apiKey: 'sk-synthetic-provider',
    })
    await first.stop()

    const second = await launch(dir, newState())
    expect(second.rootSource).toBe('data-file')
    const again = new Client(second.url)
    expect(
      (await again.post('/api/login', { username: 'operator', password: 'correct horse battery' }))
        .status,
    ).toBe(200)
    // Existing sessions survive restart (same derived auth key).
    const restored = new Client(second.url)
    restored.cookie = client.cookie
    expect((await restored.get('/api/snapshot')).status).toBe(200)
    await second.stop()

    const wrong = Buffer.alloc(32, 9).toString('base64')
    await expect(startTest(testConfig(dir, { ROOK_SECRET: wrong }), newState())).rejects.toThrow(
      /does not match/,
    )

    const backup = readFileSync(join(dir, 'rook.secret'), 'utf8')
    rmSync(join(dir, 'rook.secret'))
    await expect(startTest(testConfig(dir), newState())).rejects.toThrow(/will not be generated/)
    expect(existsSync(join(dir, 'rook.secret'))).toBe(false)

    // Restore from backup via ROOK_SECRET_FILE.
    const secrets = join(dir, 'mounted')
    mkdirSync(secrets)
    writeFileSync(join(secrets, 'root'), backup)
    const third = await launch(dir, newState(), {
      ROOK_SECRET_FILE: join(secrets, 'root'),
    })
    expect(third.rootSource).toBe('ROOK_SECRET_FILE')
    const snapshot = await (async () => {
      const c = new Client(third.url)
      await c.post('/api/login', { username: 'operator', password: 'correct horse battery' })
      return c.get('/api/snapshot')
    })()
    expect(snapshot.json.providers[0].hasKey).toBe(true)
  })

  it('stores credentials encrypted and never returns them', async () => {
    const { dir, client, state, providerId } = await ready()
    const db = new DatabaseSync(join(dir, 'rook.sqlite'), { readOnly: true })
    cleanups.push(() => db.close())
    const dump = JSON.stringify([
      db.prepare('select * from providers').all(),
      db.prepare('select * from github_app').all(),
    ])
    expect(dump).not.toContain('sk-test-synthetic-key')
    expect(dump).not.toContain('TESTONLYNOTAREALKEY')
    const snapshot = await client.get('/api/snapshot')
    const body =
      JSON.stringify(snapshot.json) + JSON.stringify((await client.get('/api/status')).json)
    expect(body).not.toContain('sk-test-synthetic-key')
    expect(body).not.toContain('TESTONLYNOTAREALKEY')
    expect(snapshot.json.providers[0]).toEqual({
      id: providerId,
      name: 'Local',
      baseUrl: 'http://127.0.0.1:9/v1',
      model: 'synthetic',
      hasKey: true,
    })
    // Provider test receives the decrypted key server-side only.
    const checks = await client.post(`/api/providers/${providerId}/test`)
    expect(checks.json).toEqual([{ name: 'tool round-trip', ok: true }])
    expect(state.providerTests[0]?.apiKey).toBe('sk-test-synthetic-key')
    expect(state.connectCalls[0]?.privateKey).toBe(FAKE_KEY)
  })
})

describe('providers and repositories', () => {
  it('retains keys only for the same endpoint origin', async () => {
    const { client, providerId } = await ready()
    const rename = await client.post('/api/providers', {
      id: providerId,
      name: 'Renamed',
      baseUrl: 'http://127.0.0.1:9/v2',
      model: 'synthetic',
    })
    expect(rename.status).toBe(200)
    expect(rename.json.hasKey).toBe(true)
    const moved = await client.post('/api/providers', {
      id: providerId,
      name: 'Moved',
      baseUrl: 'https://other.example.invalid/v1',
      model: 'synthetic',
    })
    expect(moved.status).toBe(400)
    const rekeyed = await client.post('/api/providers', {
      id: providerId,
      name: 'Moved',
      baseUrl: 'https://other.example.invalid/v1',
      model: 'synthetic',
      apiKey: 'sk-another-synthetic',
    })
    expect(rekeyed.status).toBe(200)
    expect(
      (await client.post('/api/providers', { name: 'x', baseUrl: 'ftp://x', model: 'm' })).status,
    ).toBe(400)
    expect(
      (await client.post('/api/providers', { name: 'x', baseUrl: 'http://user:pw@x', model: 'm' }))
        .status,
    ).toBe(400)
    expect((await client.del(`/api/providers/${providerId}`)).json).toEqual({ ok: true })
    expect((await client.del(`/api/providers/${providerId}`)).status).toBe(404)
  })

  it('syncs repositories with automation and publishing off by default', async () => {
    const { client } = await ready()
    const snapshot = await client.get('/api/snapshot')
    expect(snapshot.json.repositories).toEqual([
      {
        id: '102',
        fullName: 'example/gadgets',
        installationId: 7,
        enabled: false,
        publish: false,
        descriptionSummary: true,
      },
      {
        id: '101',
        fullName: 'example/widgets',
        installationId: 7,
        enabled: false,
        publish: false,
        descriptionSummary: true,
      },
    ])
    expect(
      (await client.patch('/api/repositories/101', { enabled: false, publish: true })).status,
    ).toBe(400)
    expect(
      (await client.patch('/api/repositories/101', { enabled: 'yes', publish: false })).status,
    ).toBe(400)
    const enabled = await client.patch('/api/repositories/101', { enabled: true, publish: false })
    expect(enabled.json).toMatchObject({ id: '101', enabled: true, publish: false })
    expect(
      (await client.patch('/api/repositories/999', { enabled: true, publish: false })).status,
    ).toBe(404)
    const pulls = await client.get('/api/repositories/101/pulls')
    expect(pulls.json[0].number).toBe(5)
    expect((await client.get('/api/status')).json.github).toEqual({
      appId: '12345',
      slug: 'rook-test-app',
    })
  })

  it('validates GitHub App input', async () => {
    const { client } = await ready()
    expect((await client.post('/api/github', { appId: 'abc', privateKey: FAKE_KEY })).status).toBe(
      400,
    )
    expect((await client.post('/api/github', { appId: '1', privateKey: 'not a key' })).status).toBe(
      400,
    )
  })
})

describe('current PR metadata and profile images', () => {
  it('refreshes an App rename on manual sync and polling, without changing credentials or posting', async () => {
    const { client, state, running } = await ready()
    state.appSlug = 'renamed-app'
    expect((await client.post('/api/github/sync')).status).toBe(200)
    expect((await client.get('/api/status')).json.github).toEqual({
      appId: '12345',
      slug: 'renamed-app',
    })
    state.appSlug = 'renamed-again'
    await Effect.runPromise(running.rook.pollOnce)
    expect((await client.get('/api/status')).json.github.slug).toBe('renamed-again')
    expect(state.connectCalls.at(-1)?.privateKey).toBe(FAKE_KEY)
    expect(state.published).toHaveLength(0)
  })
  it('reads live status by saved review id without changing the historical head or running another review', async () => {
    const { client, state, running, providerId } = await ready()
    const created = await client.post('/api/reviews', {
      repositoryId: '101',
      number: 5,
      providerId,
      headSha: sha(2),
    })
    const path = `/api/reviews/${created.json.id}`
    const url = `${path}/pull-status`
    await drain(running)
    state.pulls = [pr(5, 9, { draft: true, authorId: 123 })]
    expect((await new Client(client.base).get(url)).status).toBe(401)
    expect((await client.get(url)).json).toMatchObject({
      state: 'draft',
      authorId: 123,
      headSha: sha(9),
    })
    expect((await client.get(path)).json.pr.headSha).toBe(sha(2))
    expect((await client.get('/api/reviews/missing/pull-status')).status).toBe(404)
    expect(state.reviews).toHaveLength(1)
    expect(state.published).toHaveLength(0)
  })
  it('proxies only numeric avatar ids for authenticated viewers, with bounded caching, no redirects and no credentials', async () => {
    const { state, client } = await ready()
    const path = '/api/avatars/1234'
    const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, 0)
    state.modelsImpl = () => new Response(png, { headers: { 'content-type': 'image/png' } })
    expect((await new Client(client.base).get(path)).status).toBe(401)
    expect((await client.get('/api/avatars/not-a-url')).status).toBe(404)
    expect(state.modelRequests).toHaveLength(0)
    const get = () => fetch(client.base + path, { headers: { cookie: client.cookie } })
    const response = await get()
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/png')
    expect(response.headers.get('cache-control')).toContain('private')
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(png)
    await get()
    expect(state.modelRequests).toHaveLength(1)
    const [request] = state.modelRequests
    expect(request.url).toBe('https://avatars.githubusercontent.com/u/1234?s=80')
    expect(request.init).toMatchObject({
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
    })
    expect(new Headers(request.init.headers).has('authorization')).toBe(false)
    expect(new Headers(request.init.headers).has('cookie')).toBe(false)
    state.modelsImpl = () =>
      new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } })
    expect((await client.get('/api/avatars/2')).status).toBe(404)
    state.modelsImpl = () =>
      new Response('not an image', { headers: { 'content-type': 'image/png' } })
    expect((await client.get('/api/avatars/3')).status).toBe(404)
    state.modelsImpl = () =>
      new Response(new Uint8Array(100_000), { headers: { 'content-type': 'image/jpeg' } })
    expect((await client.get('/api/avatars/4')).status).toBe(404)
    state.modelsImpl = () => {
      throw new Error('offline')
    }
    expect((await client.get('/api/avatars/5')).status).toBe(404)
  })
})

describe('preview reviews', () => {
  it('runs an explicit preview end to end without publishing', async () => {
    const { client, running, state, providerId } = await ready()
    const created = await client.post('/api/reviews', {
      repositoryId: '101',
      number: 5,
      providerId,
      headSha: sha(2),
    })
    expect(created.status).toBe(200)
    expect(created.json).toMatchObject({
      phase: 'queued',
      preview: true,
      repo: 'example/widgets',
      model: 'synthetic',
    })

    const stale = await client.post('/api/reviews', {
      repositoryId: '101',
      number: 5,
      providerId,
      headSha: sha(3),
    })
    expect(stale.status).toBe(409)

    await drain(running)
    const detail = await client.get(`/api/reviews/${created.json.id}`)
    expect(detail.json.phase).toBe('completed')
    expect(detail.json.result.findings).toHaveLength(1)
    expect(detail.json.diff).toContain('return null')
    expect(detail.json.policy).toEqual(['AGENTS.md'])
    expect(detail.json.activity.map((a: { phase: string }) => a.phase)).toEqual([
      'preparing',
      'investigating',
      'verifying',
      'completed',
    ])
    expect(detail.json.activity.at(-1).message).toBe('Review complete')
    expect(state.published).toHaveLength(0)
    expect(state.reviews[0]).toMatchObject({
      base: sha(1),
      head: sha(2),
      model: { apiKey: 'sk-test-synthetic-key' },
    })

    const publication = await client.get(`/api/reviews/${created.json.id}/publication`)
    expect(publication.json.comments).toEqual([
      { path: 'src/a.ts', line: 3, body: 'Null dereference' },
    ])

    const snapshot = await client.get('/api/snapshot')
    expect(typeof snapshot.json.cursor).toBe('number')
    expect(snapshot.json.reviews[0].diff).toBeUndefined()
    expect(snapshot.json.reviews[0].activity).toHaveLength(1)

    const retried = await client.post(`/api/reviews/${created.json.id}/retry`)
    expect(retried.json).toMatchObject({ phase: 'queued', preview: true })
    expect(retried.json.id).not.toBe(created.json.id)
  })

  it('keeps the file count in one-event snapshots through searches but not verification', async () => {
    const { client, running, state, providerId } = await ready()
    await client.post('/api/reviews', {
      repositoryId: '101',
      number: 5,
      providerId,
      headSha: sha(2),
    })
    const files = { completed: 75, total: 319 }
    const observed: Array<unknown> = []
    state.reviewImpl = async (input) => {
      input.onProgress?.({ phase: 'investigating', message: 'Part 17', files })
      for (const phase of ['investigating', 'verifying'] as const) {
        input.onProgress?.({ phase, message: `Search: ${phase}`, tool: 'searchCode' })
        await waitFor(async () => {
          const activity = (await client.get('/api/snapshot')).json.reviews[0].activity
          if (activity.length !== 1 || activity[0].message !== `Search: ${phase}`) {
            return false
          }
          observed.push(activity[0].files)
          return true
        })
      }
      return result()
    }
    await drain(running)
    expect(observed).toEqual([files, undefined])
  })

  it('exposes the filtered patch on detail during investigation, not just after completion', async () => {
    const { client, running, state, providerId } = await ready()
    const created = await client.post('/api/reviews', {
      repositoryId: '101',
      number: 5,
      providerId,
      headSha: sha(2),
    })
    const path = `/api/reviews/${created.json.id}`
    const patch = 'diff --git a/cart.ts b/cart.ts\n+export const subtotal = 25'
    state.reviewImpl = async (input) => {
      input.onContext?.({ diff: patch, policy: [] })
      input.onProgress?.({ phase: 'investigating', message: 'Inspecting callers' })
      await waitFor(async () => {
        const detail = (await client.get(path)).json
        return detail.phase === 'investigating' && detail.diff === patch && !detail.result
      })
      return result(true)
    }
    await drain(running)
    expect((await client.get(path)).json.phase).toBe('completed')
    expect((await client.get('/api/snapshot')).json.reviews[0].diff).toBeUndefined()
  })

  it('never publishes previews even when the repository allows publishing', async () => {
    const { client, running, state, providerId } = await ready()
    await client.patch('/api/repositories/101', { enabled: true, publish: true })
    await client.post('/api/reviews', {
      repositoryId: '101',
      number: 5,
      providerId,
      headSha: sha(2),
    })
    await drain(running)
    expect(state.published).toHaveLength(0)
  })

  it('moves saved reviews to a renamed repository and still publishes one that was running', async () => {
    const { client, running, state, providerId } = await ready()
    const original = pr(5, 2).url
    expect(original).toContain('/example/widgets/')
    const saved = await client.post('/api/reviews', {
      repositoryId: '101',
      number: 5,
      providerId,
      headSha: sha(2),
    })
    await drain(running)
    const before = (await client.get(`/api/reviews/${saved.json.id}`)).json
    await client.patch('/api/repositories/101', { enabled: true, publish: true })
    await Effect.runPromise(running.rook.pollOnce)
    state.reviewImpl = async () => {
      state.hostRepos = [
        {
          id: '101',
          fullName: 'renamed/widgets',
          installationId: 7,
          enabled: false,
          publish: false,
        },
        {
          id: '102',
          fullName: 'example/gadgets',
          installationId: 7,
          enabled: false,
          publish: false,
        },
      ]
      expect((await client.post('/api/github/sync')).status).toBe(200)
      return result(true)
    }
    await drain(running)
    const { reviews } = (await client.get('/api/snapshot')).json
    expect(reviews).toHaveLength(2)
    for (const review of reviews) {
      expect(review.repo).toBe('renamed/widgets')
      expect(review.pr.url).toBe(original.replace('/example/', '/renamed/'))
    }
    // Only the name moves. The review itself isn't touched.
    expect((await client.get(`/api/reviews/${saved.json.id}`)).json).toEqual({
      ...before,
      repo: 'renamed/widgets',
      pr: { ...before.pr, url: original.replace('/example/', '/renamed/') },
    })
    expect(state.published.map((r) => r.repo)).toEqual(['renamed/widgets'])
  })

  it('records failures and cancellation', async () => {
    const state = newState()
    const { client, running, providerId } = await ready(state)
    state.reviewImpl = async () => {
      throw new Error('model said no with sk-test-synthetic-key')
    }
    const failed = await client.post('/api/reviews', {
      repositoryId: '101',
      number: 5,
      providerId,
      headSha: sha(2),
    })
    await drain(running)
    const detail = await client.get(`/api/reviews/${failed.json.id}`)
    expect(detail.json.phase).toBe('failed')
    expect(detail.json.error).toContain('model said no')
    expect(detail.json.error).not.toContain('sk-test-synthetic-key')

    const queued = await client.post('/api/reviews', {
      repositoryId: '101',
      number: 5,
      providerId,
      headSha: sha(2),
    })
    const cancelled = await client.post(`/api/reviews/${queued.json.id}/cancel`)
    expect(cancelled.json.phase).toBe('cancelled')

    // Cancel while running aborts the reviewer.
    let started = false
    state.reviewImpl = (_input, signal) =>
      new Promise((_resolve, reject) => {
        started = true
        signal.addEventListener('abort', () => reject(new Error('aborted')))
      })
    const live = await client.post('/api/reviews', {
      repositoryId: '101',
      number: 5,
      providerId,
      headSha: sha(2),
    })
    const run = Effect.runPromise(running.rook.runNext)
    await waitFor(() => started)
    await client.post(`/api/reviews/${live.json.id}/cancel`)
    await run
    expect((await client.get(`/api/reviews/${live.json.id}`)).json.phase).toBe('cancelled')
  })

  it('marks incomplete results and keeps them unpublished', async () => {
    const state = newState()
    const { client, running } = await ready(state)
    state.reviewImpl = async () => result(false)
    await client.patch('/api/repositories/101', { enabled: true, publish: true })
    await Effect.runPromise(running.rook.pollOnce)
    await drain(running)
    const snapshot = await client.get('/api/snapshot')
    expect(snapshot.json.reviews[0].phase).toBe('incomplete')
    expect(state.published).toHaveLength(0)
  })
})

describe('automatic polling and publication', () => {
  it('skips the backlog and old commands across sync, restart and reactivation', async () => {
    const { dir, client, running, state } = await ready()
    const path = '/api/repositories/101'
    const old = '2020-12-01T10:00:00Z'
    const enabled = await client.patch(path, { enabled: true, publish: false })
    const since = enabled.json.automaticSince as string
    expect(Date.parse(since)).toBeGreaterThan(Date.parse(old))
    state.pulls = [
      pr(5, 2, { createdAt: old }),
      pr(6, 3, { createdAt: since }),
      pr(7, 4, { createdAt: undefined }),
    ]
    state.commands = [{ id: 'old', number: 5, createdAt: old }]
    await Effect.runPromise(running.rook.pollOnce)
    expect((await client.get('/api/snapshot')).json.reviews).toHaveLength(0)
    await client.post('/api/host/sync')
    expect((await client.patch(path, { enabled: true, publish: true })).json.automaticSince).toBe(
      since,
    )
    await running.stop()
    const again = await launch(dir, state)
    const browser = new Client(again.url)
    browser.cookie = client.cookie
    state.pulls = [pr(5, 9, { createdAt: old }), pr(8, 5)]
    await Effect.runPromise(again.rook.pollOnce)
    const rows = (await browser.get('/api/snapshot')).json.reviews
    expect(rows).toHaveLength(1)
    expect(rows[0].pr.number).toBe(8)
    state.commands = [{ id: 'explicit', number: 5, createdAt: new Date().toISOString() }]
    await Effect.runPromise(again.rook.pollOnce)
    expect((await browser.get('/api/snapshot')).json.reviews).toHaveLength(2)
    await browser.patch(path, { enabled: false, publish: false })
    const next = await browser.patch(path, { enabled: true, publish: false })
    expect(Date.parse(next.json.automaticSince)).toBeGreaterThan(Date.parse(since))
    state.pulls = [pr(9, 8, { createdAt: since })]
    await Effect.runPromise(again.rook.pollOnce)
    expect((await browser.get('/api/snapshot')).json.reviews).toHaveLength(2)
  })

  it('applies pinned branch and label rules before creating a job, and respects operator overrides', async () => {
    const { client, running, state } = await ready()
    const path = '/api/repositories/101'
    const endpoint = `${path}/base-branches`
    const reads: Array<string> = []
    state.reviewConfig = async (base) => {
      reads.push(base)
      return 'version: 3\nreviews:\n  auto_review:\n    base_branches: ["^release/"]\n    labels: [ready, "!blocked"]'
    }
    state.pulls = [
      branchChange(5, 'trunk'),
      branchChange(6, 'main'),
      branchChange(7, 'release/1'),
      branchChange(8, 'release/2', ['ready', 'blocked']),
      branchChange(9, 'trunk', []),
    ]
    await client.patch(path, { enabled: true, publish: true })
    const poll = () => Effect.runPromise(running.rook.pollOnce)
    const numbers = async () =>
      ((await client.get('/api/snapshot')).json.reviews as Array<{ pr: { number: number } }>)
        .map((r) => r.pr.number)
        .sort((a, b) => a - b)
    await poll()
    await poll()
    expect(reads).toEqual([sha(1)])
    expect(await numbers()).toEqual([5, 7])
    expect((await client.patch(endpoint, { baseBranches: ['['] })).status).toBe(400)
    expect((await client.patch(endpoint, { baseBranches: [], publish: true })).status).toBe(400)
    expect((await client.patch(endpoint, { baseBranches: [] })).json.baseBranches).toEqual([])
    state.pulls = [branchChange(10, 'release/1'), branchChange(9, 'trunk'), branchChange(6, 'main')]
    await poll()
    expect(await numbers()).toEqual([5, 7, 9])
    expect((await client.patch(endpoint, { baseBranches: ['^main$'] })).status).toBe(200)
    await poll()
    expect(await numbers()).toEqual([5, 6, 7, 9])
    expect((await client.patch(endpoint, { baseBranches: null })).json).not.toHaveProperty(
      'baseBranches',
    )
    await poll()
    expect(await numbers()).toEqual([5, 6, 7, 9, 10])
  })

  it('skips automatic reviews when the description says @rook ignore, but still obeys commands', async () => {
    const { client, running, state } = await ready()
    await client.patch('/api/repositories/101', { enabled: true, publish: false })
    const ignore = 'Release notes.\n\n@rook ignore\n'
    state.pulls = [
      { ...pr(5, 2), description: ignore },
      { ...pr(6, 3), description: '```\n@coderabbitai ignore\n```' },
    ]
    const poll = () => Effect.runPromise(running.rook.pollOnce)
    const numbers = async () =>
      ((await client.get('/api/snapshot')).json.reviews as Array<{ pr: { number: number } }>)
        .map((r) => r.pr.number)
        .sort((a, b) => a - b)
    await poll()
    expect(await numbers()).toEqual([6])
    // The description never reaches stored reviews or the browser.
    const listed = (await client.get('/api/repositories/101/pulls')).json
    expect(JSON.stringify(listed)).not.toContain('Release notes')
    expect(JSON.stringify((await client.get('/api/snapshot')).json)).not.toContain('ignore')
    // An explicit command still runs on the ignored pull request.
    state.commands = [{ id: 'explicit', number: 5, createdAt: new Date().toISOString() }]
    await poll()
    expect(await numbers()).toEqual([5, 6])
    // Removing the line resumes automatic reviews on the next push.
    state.commands = []
    state.pulls = [{ ...pr(5, 7), description: 'Release notes.' }]
    await poll()
    expect(await numbers()).toEqual([5, 5, 6])
  })

  it('gives the reviewer the current description at run time and never stores it', async () => {
    const { dir, client, running, state, providerId } = await ready()
    const marker = 'DESCRIPTION_MARKER says the cache stays bounded'
    state.pulls = state.pulls.map((p) => (p.number === 5 ? { ...p, description: marker } : p))
    const created = await client.post('/api/reviews', {
      repositoryId: '101',
      number: 5,
      providerId,
      headSha: sha(2),
    })
    expect(created.status).toBe(200)
    await drain(running)
    expect(state.reviews.at(-1)?.description).toBe(marker)
    expect(
      JSON.stringify((await client.get(`/api/reviews/${created.json.id}`)).json),
    ).not.toContain('DESCRIPTION_MARKER')
    expect(JSON.stringify((await client.get('/api/snapshot')).json)).not.toContain(
      'DESCRIPTION_MARKER',
    )
    const db = new DatabaseSync(join(dir, 'rook.sqlite'), { readOnly: true })
    cleanups.push(() => db.close())
    const tables = db
      .prepare("select name from sqlite_master where type = 'table'")
      .all()
      .map((t) => String(t.name))
    const dump = JSON.stringify(tables.map((t) => db.prepare(`select * from "${t}"`).all()))
    expect(dump).not.toContain('DESCRIPTION_MARKER')
  })

  it('applies operator skip rules together with the repository lists, across restart', async () => {
    const { dir, client, running, state } = await ready()
    const path = '/api/repositories/101'
    const endpoint = `${path}/skip-rules`
    state.reviewConfig = async () =>
      'reviews:\n  auto_review:\n    ignore_usernames: [yaml-bot]\n    ignore_title_keywords: [WIP]'
    await client.patch(path, { enabled: true, publish: false })
    expect((await client.patch(endpoint, { authors: ['a b'], titleKeywords: [] })).status).toBe(400)
    expect((await client.patch(endpoint, { authors: [], titleKeywords: ['x\ny'] })).status).toBe(
      400,
    )
    expect((await client.patch(endpoint, { authors: [] })).status).toBe(400)
    const saved = await client.patch(endpoint, {
      authors: [' github-actions[bot] ', 'github-actions[bot]'],
      titleKeywords: ['chore(release)'],
    })
    expect(saved.json).toMatchObject({
      skipAuthors: ['github-actions[bot]'],
      skipTitleKeywords: ['chore(release)'],
    })
    state.pulls = [
      authoredPull(5, 'github-actions[bot]', 'Update docs'),
      authoredPull(6, 'GitHub-Actions[bot]', 'Update docs'),
      authoredPull(7, 'alice', 'chore(release): 1.2.0'),
      authoredPull(8, 'yaml-bot', 'Update docs'),
      authoredPull(9, 'alice', 'WIP: draft idea'),
      authoredPull(10, 'alice', 'Add search'),
    ]
    await Effect.runPromise(running.rook.pollOnce)
    // Author matches are exact and case-sensitive. Both lists apply.
    expect(await reviewedNumbers(client)).toEqual([6, 10])
    await running.stop()
    const again = await launch(dir, state)
    const browser = new Client(again.url)
    browser.cookie = client.cookie
    const repo = (
      (await browser.get('/api/snapshot')).json.repositories as Array<{ id: string }>
    ).find((r) => r.id === '101')
    expect(repo).toMatchObject({ skipAuthors: ['github-actions[bot]'] })
    const cleared = await browser.patch(endpoint, { authors: [], titleKeywords: [] })
    expect(cleared.json).not.toHaveProperty('skipAuthors')
    expect(cleared.json).not.toHaveProperty('skipTitleKeywords')
    state.pulls = [authoredPull(5, 'github-actions[bot]', 'Update docs')]
    await Effect.runPromise(again.rook.pollOnce)
    expect(await reviewedNumbers(browser)).toEqual([5, 6, 10])
  })

  it('reviews automatically with automatic reviews off only when the description has the keyword', async () => {
    const { client, running, state } = await ready()
    state.reviewConfig = async () =>
      'reviews:\n  auto_review:\n    enabled: false\n    description_keyword: "/review-please"'
    await client.patch('/api/repositories/101', { enabled: true, publish: false })
    state.pulls = [
      { ...pr(5, 2), description: 'Needs a look. /review-please' },
      { ...pr(6, 3), description: 'Needs a look. /REVIEW-PLEASE' },
      pr(7, 4),
    ]
    await Effect.runPromise(running.rook.pollOnce)
    const reviews = (await client.get('/api/snapshot')).json.reviews as Array<{
      pr: { number: number }
    }>
    expect(reviews.map((r) => r.pr.number)).toEqual([5])
  })

  it('fails closed on unavailable policy and does not enqueue from a stale poll', async () => {
    const { client, running, state } = await ready()
    const path = '/api/repositories/101'
    await client.patch(path, { enabled: true, publish: true })
    state.reviewConfig = async () => {
      throw new Error('not available')
    }
    await Effect.runPromise(running.rook.pollOnce)
    expect((await client.get('/api/snapshot')).json.reviews).toHaveLength(0)
    state.reviewConfig = async () => {
      await client.patch(path, { enabled: false, publish: false })
      await client.patch(path, { enabled: true, publish: true })
      return undefined
    }
    await Effect.runPromise(running.rook.pollOnce)
    expect((await client.get('/api/snapshot')).json.reviews).toHaveLength(0)
    expect(state.reviews).toHaveLength(0)
  })

  it('stops automatic reviews of merged or closed pull requests but keeps manual ones', async () => {
    const { client, running, state, providerId } = await ready()
    await client.patch('/api/repositories/101', { enabled: true, publish: true })
    state.pulls = [pr(5, 2), pr(6, 3)]
    await Effect.runPromise(running.rook.pollOnce)
    const manual = await client.post('/api/reviews', {
      repositoryId: '101',
      number: 6,
      providerId,
      headSha: sha(3),
    })
    expect(manual.status).toBe(200)
    // Merged #5 and closed #6 drop out of the open list. The manual review of #6 keeps going.
    state.pulls = []
    state.ended = new Map([
      [5, 'merged'],
      [6, 'closed'],
    ])
    await Effect.runPromise(running.rook.pollOnce)
    const reviews = (await client.get('/api/snapshot')).json.reviews as Array<{
      id: string
      phase: string
      pr: { number: number }
    }>
    const phase = (number: number, id?: string) =>
      reviews.find((r) => r.pr.number === number && (!id || r.id === id))?.phase
    expect(phase(5)).toBe('cancelled')
    expect(
      reviews
        .filter((r) => r.pr.number === 6)
        .map((r) => r.phase)
        .sort(),
    ).toEqual(['cancelled', 'queued'])
    expect(phase(6, manual.json.id)).toBe('queued')
    const automatic = reviews.find((r) => r.pr.number === 5)!
    const detail = (await client.get(`/api/reviews/${automatic.id}`)).json
    expect(detail.activity.map((a: { message: string }) => a.message)).toContain(
      'Stopping because the pull request was merged',
    )
    await drain(running)
    expect(state.published).toHaveLength(0)
  })

  it('deduplicates by run key and stays preview-only while publishing is off', async () => {
    const { client, running, state } = await ready()
    await Effect.runPromise(running.rook.pollOnce)
    expect((await client.get('/api/snapshot')).json.reviews).toHaveLength(0) // repository not enabled

    await client.patch('/api/repositories/101', { enabled: true, publish: false })
    state.pulls = [pr(5, 2), pr(6, 3, { draft: true }), pr(7, 4, { fork: true })]
    await Effect.runPromise(running.rook.pollOnce)
    await Effect.runPromise(running.rook.pollOnce)
    let reviews = (await client.get('/api/snapshot')).json.reviews
    expect(reviews).toHaveLength(1)
    expect(reviews[0]).toMatchObject({ preview: true, phase: 'queued' })
    expect(reviews[0].pr.number).toBe(5)

    // A new head supersedes queued automatic work on the same PR.
    state.pulls = [pr(5, 9)]
    await Effect.runPromise(running.rook.pollOnce)
    reviews = (await client.get('/api/snapshot')).json.reviews
    expect(reviews.map((r: { phase: string }) => r.phase)).toEqual(['queued', 'superseded'])
    await drain(running)
    expect(state.reviews).toHaveLength(1)
    expect(state.reviews[0].head).toBe(sha(9))
    expect(state.published).toHaveLength(0)

    // Restart: the durable run key prevents duplicate reviews of the same head.
    await running.stop()
    const again = await launch(running.rook.deps.config.dataDir, state)
    await Effect.runPromise(again.rook.pollOnce)
    const client2 = new Client(again.url)
    await client2.post('/api/login', { username: 'operator', password: 'correct horse battery' })
    expect((await client2.get('/api/snapshot')).json.reviews).toHaveLength(2)
  })

  it('uses the last complete automatic review across restart, never a private preview for publishing', async () => {
    const { client, running, state } = await ready()
    await client.patch('/api/repositories/101', { enabled: true, publish: false })
    await Effect.runPromise(running.rook.pollOnce)
    await drain(running)
    expect(state.reviews[0].baseline).toBeUndefined()
    await running.stop()
    const again = await launch(running.rook.deps.config.dataDir, state)
    const push = async (head: number, base = 1) => {
      state.pulls = [pr(5, head, { baseSha: sha(base) })]
      await Effect.runPromise(again.rook.pollOnce)
      await drain(again)
      expect(state.reviews.at(-1)?.head).toBe(sha(head))
      return state.reviews.at(-1)?.baseline
    }
    expect(await push(3)).toEqual({ head: sha(2), findingPaths: ['src/a.ts'] })
    const client2 = new Client(again.url)
    await client2.post('/api/login', { username: 'operator', password: 'correct horse battery' })
    await client2.patch('/api/repositories/101', { enabled: true, publish: true })
    expect(await push(4)).toBeUndefined()
    state.reviewImpl = async () => result(false)
    expect(await push(5)).toEqual({ head: sha(4), findingPaths: ['src/a.ts'] })
    state.reviewImpl = undefined
    expect(await push(6)).toEqual({ head: sha(4), findingPaths: ['src/a.ts'] })
    expect(await push(7, 8)).toBeUndefined()
  })

  it('passes bounded detail of earlier findings so a push can recheck them', async () => {
    const { client, running, state } = await ready()
    await client.patch('/api/repositories/101', { enabled: true, publish: false })
    state.reviewImpl = async (input) => {
      input.onMemory?.({
        version: 1,
        head: input.head,
        scope: 'synthetic',
        files: [['src/a.ts', 'digest']],
        links: [],
        reusable: false,
      })
      const value = result(true)
      return {
        ...value,
        findings: value.findings.map((f) => ({
          ...f,
          explanation: `${f.explanation} ${'x'.repeat(2000)}`,
          evidence: ['src/b.ts:10', ...Array.from({ length: 6 }, (_, i) => `src/c.ts:${i + 1}`)],
        })),
      }
    }
    await Effect.runPromise(running.rook.pollOnce)
    await drain(running)
    state.pulls = [pr(5, 3)]
    await Effect.runPromise(running.rook.pollOnce)
    await drain(running)
    const issue = state.reviews.at(-1)?.baseline?.issues?.[0]
    expect(issue).toMatchObject({
      path: 'src/a.ts',
      title: 'Null dereference',
      failureScenario: 'Missing key crashes caller.',
    })
    expect(issue?.explanation?.startsWith('Lookup can return null.')).toBe(true)
    expect(issue?.explanation).toHaveLength(1200)
    expect(issue?.evidence).toHaveLength(4)
  })

  it('aborts in-flight inference on a newer head and runs only the latest queued push', async () => {
    const { client, running, state } = await ready()
    await client.patch('/api/repositories/101', { enabled: true, publish: true })
    const poll = () => Effect.runPromise(running.rook.pollOnce)
    await poll()
    let signal: AbortSignal | undefined
    state.reviewImpl = (_input, current) =>
      new Promise((_resolve, reject) => {
        signal = current
        current.addEventListener('abort', () => reject(new Error('interrupted')), { once: true })
      })
    const work = Effect.runPromise(running.rook.runNext)
    await waitFor(() => Boolean(signal))
    await poll()
    expect(signal?.aborted).toBe(false)
    state.pulls = [pr(5, 3)]
    await poll()
    await work
    expect(signal?.aborted).toBe(true)
    state.pulls = [pr(5, 4)]
    await poll()
    state.reviewImpl = undefined
    await drain(running)
    expect(state.reviews.map((r) => r.head)).toEqual([sha(2), sha(4)])
    expect(state.published.map((r) => r.pr.headSha)).toEqual([sha(4)])
    expect(
      (await client.get('/api/snapshot')).json.reviews.map((r: { phase: string }) => r.phase),
    ).toEqual(['completed', 'superseded', 'superseded'])
  })

  it('keeps an explicit private review pinned when automatic work arrives for the next push', async () => {
    const { client, running, state, providerId } = await ready()
    await client.patch('/api/repositories/101', { enabled: true, publish: true })
    const manual = await client.post('/api/reviews', {
      repositoryId: '101',
      number: 5,
      providerId,
      headSha: sha(2),
    })
    state.reviewImpl = async (_input, signal) => {
      state.pulls = [pr(5, 9)]
      await Effect.runPromise(running.rook.pollOnce)
      expect(signal.aborted).toBe(false)
      return result()
    }
    await Effect.runPromise(running.rook.runNext)
    expect((await client.get(`/api/reviews/${manual.json.id}`)).json).toMatchObject({
      phase: 'completed',
      preview: true,
    })
    expect(state.published).toHaveLength(0)
  })

  it.each(['success', 'failure'])(
    'supersedes a running review before publication on %s',
    async (outcome) => {
      const { client, running, state } = await ready()
      await client.patch('/api/repositories/101', { enabled: true, publish: true })
      await Effect.runPromise(running.rook.pollOnce)
      const first = (await client.get('/api/snapshot')).json.reviews[0]
      state.reviewImpl = async () => {
        // A newer head arrives after the worker claimed the original job.
        state.pulls = [pr(5, 9)]
        await Effect.runPromise(running.rook.pollOnce)
        if (outcome === 'failure') {
          throw new Error('Original investigation stopped')
        }
        return result()
      }
      await Effect.runPromise(running.rook.runNext)
      const old = (await client.get(`/api/reviews/${first.id}`)).json
      expect(old.phase).toBe('superseded')
      expect(old.activity.at(-1).message).toBe('Superseded by a newer head')
      // The abort interrupts the effect before even a late successful answer can land.
      expect(old.result).toBeUndefined()
      expect(state.published).toHaveLength(0)
      state.reviewImpl = undefined
      await drain(running)
      expect(state.published.map((r) => r.pr.headSha)).toEqual([sha(9)])
    },
  )

  it('publishes automatic complete reviews once when enabled', async () => {
    const { client, running, state } = await ready()
    await client.patch('/api/repositories/101', { enabled: true, publish: true })
    await Effect.runPromise(running.rook.pollOnce)
    await drain(running)
    await Effect.runPromise(running.rook.pollOnce)
    await drain(running)
    expect(state.published).toHaveLength(1)
    expect(state.published[0].preview).toBe(false)
    const review = (await client.get('/api/snapshot')).json.reviews[0]
    expect(review.phase).toBe('completed')
    const detail = await client.get(`/api/reviews/${review.id}`)
    expect(detail.json.activity.map((a: { message: string }) => a.message)).toContain('Published')
  })

  it('does not publish when publishing is turned off mid-run', async () => {
    const state = newState()
    const { client, running } = await ready(state)
    await client.patch('/api/repositories/101', { enabled: true, publish: true })
    await Effect.runPromise(running.rook.pollOnce)
    state.reviewImpl = async () => {
      await client.patch('/api/repositories/101', { enabled: true, publish: false })
      return result(true)
    }
    await drain(running)
    expect(state.published).toHaveLength(0)
    expect((await client.get('/api/snapshot')).json.reviews[0].preview).toBe(true)
  })

  it('marks failed publication as ambiguous and never retries it', async () => {
    const state = newState()
    state.publishError = new Error('socket hang up')
    const { client, running } = await ready(state)
    await client.patch('/api/repositories/101', { enabled: true, publish: true })
    await Effect.runPromise(running.rook.pollOnce)
    await drain(running)
    const review = (await client.get('/api/snapshot')).json.reviews[0]
    expect(review.phase).toBe('completed')
    expect(review.error).toContain('Publishing failed')
    state.publishError = undefined
    await Effect.runPromise(running.rook.pollOnce)
    await drain(running)
    expect(state.published).toHaveLength(0)
  })

  it('does not send fork or draft code to a provider via comment commands', async () => {
    const { state, client, running } = await ready()
    state.pulls = [pr(6, 3, { draft: true }), pr(7, 4, { fork: true })]
    state.commands = state.pulls.map(({ number }) => ({
      id: `c${number}`,
      number,
      createdAt: new Date().toISOString(),
    }))
    await client.patch('/api/repositories/101', { enabled: true, publish: true })
    await Effect.runPromise(running.rook.pollOnce)
    await drain(running)
    expect((await client.get('/api/snapshot')).json.reviews).toHaveLength(0)
    expect(state.reviews).toHaveLength(0)
    expect(state.published).toHaveLength(0)
  })

  it('handles maintainer commands once per comment id', async () => {
    const state = newState()
    const { client, running } = await ready(state)
    await client.patch('/api/repositories/101', { enabled: true, publish: false })
    await Effect.runPromise(running.rook.pollOnce)
    await drain(running)
    state.commands = [{ id: 'c1', number: 5, createdAt: new Date().toISOString() }]
    await Effect.runPromise(running.rook.pollOnce)
    await Effect.runPromise(running.rook.pollOnce)
    const reviews = (await client.get('/api/snapshot')).json.reviews
    expect(reviews).toHaveLength(2)
    expect(reviews[0].phase).toBe('queued')
  })
})

describe('operator settings', () => {
  it('persists UI edits across restarts, invalidates snapshots and enforces them at job start', async () => {
    const state = newState()
    const { dir, client, running, providerId } = await ready(state)
    expect((await new Client(running.url).get('/api/settings')).status).toBe(401)
    expect((await new Client(running.url).patch('/api/settings', { wallSeconds: 60 })).status).toBe(
      401,
    )

    const initial = await client.get('/api/settings')
    expect(initial.status).toBe(200)
    expect(initial.json.wallSeconds).toEqual({ value: 3600, source: 'default' })
    expect(initial.json.investigators).toEqual({ value: 1, source: 'default' })
    expect((await client.patch('/api/settings', { investigators: 3 })).status).toBe(400)

    const crossOrigin = await client.req(
      'PATCH',
      '/api/settings',
      { wallSeconds: 60 },
      { origin: 'https://evil.example' },
    )
    expect(crossOrigin.status).toBe(403)
    for (const body of [{ wallSeconds: 5 }, { maxRequests: 1.5 }, { unknown: 1 }, {}]) {
      expect((await client.patch('/api/settings', body)).status).toBe(400)
    }
    expect((await client.get('/api/settings')).json).toEqual(initial.json)

    const before = (await client.get('/api/snapshot')).json.cursor as number
    const saved = await client.patch('/api/settings', { wallSeconds: 60, maxRequests: 12 })
    expect(saved.status).toBe(200)
    expect(saved.json.wallSeconds).toEqual({ value: 60, source: 'database' })
    expect(saved.json.maxRequests).toEqual({ value: 12, source: 'database' })
    const merged = await client.patch('/api/settings', { maxFindings: 3, investigators: 2 })
    expect(merged.json.wallSeconds).toEqual({ value: 60, source: 'database' })
    expect(merged.json.maxFindings).toEqual({ value: 3, source: 'database' })
    const events = await readEvents(
      `${running.url}/api/events?after=${before}`,
      {
        cookie: client.cookie,
      },
      1,
    )
    expect(events.events[0]).toMatchObject({ data: { type: 'snapshot' } })

    await client.post('/api/reviews', {
      repositoryId: '101',
      number: 5,
      providerId,
      headSha: sha(2),
    })
    await drain(running)
    expect(state.budgets).toHaveLength(1)
    expect(state.options[0]?.adaptive).toEqual(['maxTokens', 'maxToolCalls'])
    expect(state.budgets[0]).toEqual({
      wallSeconds: 60,
      maxRequests: 12,
      maxToolCalls: 400,
      maxFindings: 3,
      investigators: 2,
      maxFiles: 400,
      maxTokens: 4_000_000,
    })

    await running.stop()
    const restarted = await launch(dir, state)
    const again = new Client(restarted.url)
    again.cookie = client.cookie
    const after = await again.get('/api/settings')
    expect(after.json).toEqual(merged.json)
  })

  it('shows file and environment values as managed, rejects edits and never copies them', async () => {
    const state = newState()
    const { dir, client, running } = await ready(state)
    expect((await client.patch('/api/settings', { maxRequests: 12 })).status).toBe(200)
    await running.stop()

    const file = join(dir, 'rook.yaml')
    writeFileSync(file, 'review:\n  maxRequests: 20\n  maxToolCalls: 30\n')
    const managed = await launch(dir, state, {
      ROOK_CONFIG_FILE: file,
      ROOK_REVIEW_MAX_TOOL_CALLS: '40',
    })
    const operator = new Client(managed.url)
    operator.cookie = client.cookie
    const settings = await operator.get('/api/settings')
    expect(settings.json.maxRequests).toEqual({ value: 20, source: 'file' })
    expect(settings.json.maxToolCalls).toEqual({ value: 40, source: 'environment' })
    const rejected = await operator.patch('/api/settings', { maxRequests: 5 })
    expect(rejected.status).toBe(409)
    expect(rejected.json.error).toContain('ROOK_CONFIG_FILE')
    expect((await operator.patch('/api/settings', { maxToolCalls: 5 })).json.error).toContain(
      'ROOK_REVIEW_MAX_TOOL_CALLS',
    )
    // A mixed edit is rejected as a whole.
    expect(
      (await operator.patch('/api/settings', { wallSeconds: 90, maxToolCalls: 5 })).status,
    ).toBe(409)
    expect((await operator.get('/api/settings')).json.wallSeconds.source).toBe('default')
    await managed.stop()

    // Without the external sources, the earlier UI value applies again; nothing was copied.
    const plain = await launch(dir, state)
    const back = new Client(plain.url)
    back.cookie = client.cookie
    const restored = (await back.get('/api/settings')).json
    expect(restored.maxRequests).toEqual({ value: 12, source: 'database' })
    expect(restored.maxToolCalls).toEqual({ value: 400, source: 'default' })
  })

  it('refuses to start with an invalid external value', async () => {
    const dir = fresh()
    expect(() => testConfig(dir, { ROOK_REVIEW_MAX_FILES: '501' })).toThrow(
      'ROOK_REVIEW_MAX_FILES must be an integer between 1 and 500',
    )
  })
})

describe('durability', () => {
  it('claims each job once under concurrent workers', async () => {
    const { client, running, providerId } = await ready()
    for (let i = 0; i < 5; i++) {
      await client.post('/api/reviews', {
        repositoryId: '101',
        number: 5,
        providerId,
        headSha: sha(2),
      })
    }
    const claims = await Promise.all(
      Array.from({ length: 8 }, () => Effect.runPromise(running.store.claim)),
    )
    const ids = claims.filter((id): id is string => id !== undefined)
    expect(ids).toHaveLength(5)
    expect(new Set(ids).size).toBe(5)
  })

  it('does not replay a running paid review on a development reload, but preserves queued work', async () => {
    const { running, client, providerId, state } = await ready()
    const payload = { repositoryId: '101', number: 5, providerId, headSha: sha(2) }
    const active = await client.post('/api/reviews', payload)
    await Effect.runPromise(running.store.claim)
    const queued = await client.post('/api/reviews', payload)
    await Effect.runPromise(running.rook.recover(true))
    expect((await client.get(`/api/reviews/${active.json.id}`)).json).toMatchObject({
      phase: 'failed',
      error: expect.stringContaining('will not be retried automatically'),
    })
    expect((await client.get(`/api/reviews/${queued.json.id}`)).json.phase).toBe('queued')
    await drain(running)
    expect(state.reviews).toHaveLength(1)
  })

  it('requeues interrupted reviews and flags interrupted publication on restart', async () => {
    const { dir, client, running, providerId } = await ready()
    const a = await client.post('/api/reviews', {
      repositoryId: '101',
      number: 5,
      providerId,
      headSha: sha(2),
    })
    const b = await client.post('/api/reviews', {
      repositoryId: '101',
      number: 5,
      providerId,
      headSha: sha(2),
    })
    await Effect.runPromise(running.store.claim)
    await Effect.runPromise(running.store.claim)
    await Effect.runPromise(running.store.transition(b.json.id, { phase: 'publishing' }))
    await running.stop()

    const state = newState()
    const again = await launch(dir, state)
    const c = new Client(again.url)
    await c.post('/api/login', { username: 'operator', password: 'correct horse battery' })
    expect((await c.get(`/api/reviews/${a.json.id}`)).json.phase).toBe('queued')
    const interrupted = (await c.get(`/api/reviews/${b.json.id}`)).json
    expect(interrupted.phase).toBe('completed')
    expect(interrupted.error).toContain('interrupted')
    await drain(again)
    expect((await c.get(`/api/reviews/${a.json.id}`)).json.phase).toBe('completed')
    expect(state.reviews).toHaveLength(1)
    expect(state.published).toHaveLength(0)
  })
})

describe('server-sent events', () => {
  it('replays from a cursor, resumes with Last-Event-ID and resets unknown cursors', async () => {
    const { client, running, providerId } = await ready()
    const headers = { cookie: client.cookie }
    const before = (await client.get('/api/snapshot')).json.cursor as number
    const created = await client.post('/api/reviews', {
      repositoryId: '101',
      number: 5,
      providerId,
      headSha: sha(2),
    })
    await drain(running)

    const replay = await readEvents(`${running.url}/api/events?after=${before}`, headers, 1)
    expect(replay.status).toBe(200)
    expect(replay.events[0]).toMatchObject({ data: { type: 'review', id: created.json.id } })
    const lastId = replay.events[0].id!
    expect(lastId).toBeGreaterThan(before)

    // Live: a new event after connecting arrives without polling.
    const live = readEvents(
      `${running.url}/api/events`,
      { ...headers, 'last-event-id': String(lastId) },
      1,
    )
    await sleep(100)
    await client.post('/api/providers', {
      name: 'Second',
      baseUrl: 'http://127.0.0.1:9',
      model: 'm2',
    })
    const liveResult = await live
    expect(liveResult.events[0]?.data).toEqual({ type: 'snapshot' })
    expect(liveResult.events[0].id!).toBeGreaterThan(lastId)

    const reset = await readEvents(`${running.url}/api/events?after=999999`, headers, 1)
    expect(reset.events[0]?.data).toEqual({ type: 'reset' })
    const garbage = await readEvents(`${running.url}/api/events?after=abc`, headers, 1)
    expect(garbage.events[0]?.data).toEqual({ type: 'reset' })

    expect((await readEvents(`${running.url}/api/events`, {}, 1)).status).toBe(401)
  })

  it('ends the stream after logout revokes the session', async () => {
    const dir = fresh()
    const running = await launch(dir, newState(), {}, { sse: { keepaliveMs: 50, recheckMs: 100 } })
    const client = new Client(running.url)
    await client.post('/api/setup', {
      token: token(dir),
      username: 'operator',
      password: 'correct horse battery',
    })
    const cookie = client.cookie
    const stream = readEvents(`${running.url}/api/events?after=0`, { cookie }, 100, 3000)
    await sleep(150)
    await client.post('/api/logout')
    const outcome = await stream
    expect(outcome.ended).toBe(true)
  })
})

const raw = (url: string, init: RequestInit) =>
  fetch(url, init).then(async (response) => ({
    status: response.status,
    text: await response.text(),
    headers: response.headers,
  }))

describe('typed API boundary', () => {
  it('authenticates and checks origin before decoding a payload', async () => {
    const { running, client } = await ready()
    const anonymous = new Client(running.url)
    // Malformed payloads from an anonymous caller are rejected as unauthenticated, not invalid.
    expect((await anonymous.post('/api/reviews', { number: 'x' })).status).toBe(401)
    expect((await anonymous.req('DELETE', '/api/providers/x', {})).status).toBe(401)
    expect((await anonymous.patch('/api/repositories/101', { enabled: 'x' })).json).toEqual({
      error: 'Sign in required',
    })
    const crossOrigin = await client.post(
      '/api/reviews',
      { number: 'x' },
      { origin: 'https://evil.example' },
    )
    expect(crossOrigin.status).toBe(403)
    expect(crossOrigin.json).toEqual({ error: 'Cross-origin request rejected' })
  })

  it('protects DELETE like every other mutation', async () => {
    const { running, client, providerId } = await ready()
    const path = `/api/providers/${providerId}`
    expect((await client.req('DELETE', path, {}, { origin: 'https://evil.example' })).status).toBe(
      403,
    )
    const noOrigin = await fetch(running.url + path, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json', cookie: client.cookie },
      body: '{}',
    })
    expect(noOrigin.status).toBe(403)
    const notJson = await fetch(running.url + path, {
      method: 'DELETE',
      headers: { origin: running.url, cookie: client.cookie },
    })
    expect(notJson.status).toBe(415)
    expect((await client.get('/api/snapshot')).json.providers).toHaveLength(1)
    expect((await client.del(path)).json).toEqual({ ok: true })
    expect((await client.del(path)).json).toEqual({ error: 'Provider not found' })
  })

  it('limits and validates request bodies before handlers run', async () => {
    const { running, client } = await ready()
    const post = (path: string, body: string) =>
      raw(running.url + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: running.url, cookie: client.cookie },
        body,
      })
    const large = await post(
      '/api/providers',
      JSON.stringify({ name: 'x'.repeat(70_000), baseUrl: 'http://x', model: 'm' }),
    )
    expect(large.status).toBe(413)
    expect(JSON.parse(large.text)).toEqual({ error: 'Request body is too large or unreadable' })
    for (const body of ['', '[]', '"text"', '{not json', 'null']) {
      const rejected = await post('/api/github/sync', body)
      expect(rejected.status).toBe(400)
      expect(JSON.parse(rejected.text)).toEqual({ error: 'Expected a JSON object' })
    }
    expect((await post('/api/github/sync', '{}')).status).toBe(200)
    const field = await client.post('/api/reviews', {
      repositoryId: '101',
      providerId: 'p',
      headSha: sha(1),
      number: 0,
    })
    expect(field.status).toBe(400)
    expect(field.json.error).toMatch(/^number /)
    // The router refuses parameters over 100 characters before any handler runs.
    expect((await client.get(`/api/reviews/${'x'.repeat(201)}`)).json).toEqual({
      error: 'Not found',
    })
  })

  it('never echoes submitted values in validation errors', async () => {
    const { client, running } = await ready()
    const leaked = 'sk-should-never-be-echoed'
    const responses = [
      await client.post('/api/providers', {
        name: 'x',
        baseUrl: 'http://127.0.0.1:9',
        model: 'm',
        apiKey: { leaked },
      }),
      await client.post('/api/providers', {
        name: 'x',
        baseUrl: 'http://127.0.0.1:9',
        model: 'm',
        apiKey: leaked.repeat(200),
      }),
      await client.post('/api/github', { appId: '1', privateKey: [leaked] }),
      await new Client(running.url).post('/api/login', {
        username: 'operator',
        password: [leaked],
      }),
    ]
    for (const response of responses) {
      expect(response.status).toBe(400)
      expect(Object.keys(response.json)).toEqual(['error'])
      expect(JSON.stringify(response.json)).not.toContain('should-never')
    }
  })

  it('keeps expected error texts, JSON 404s and response headers', async () => {
    const { client, running } = await ready()
    const missing = await client.get('/api/reviews/missing')
    expect(missing.status).toBe(404)
    expect(missing.json).toEqual({ error: 'Review not found' })
    expect((await client.get('/api/reviews/missing/publication')).json).toEqual({
      error: 'Review not found',
    })
    for (const [method, path] of [
      ['GET', '/api/nope'],
      ['PUT', '/api/snapshot'],
      ['POST', '/api/status'],
      ['GET', '/api/reviews/a/b/c'],
    ] as const) {
      const response = await client.req(method, path, method === 'GET' ? undefined : {})
      expect(response.status).toBe(404)
      expect(response.json).toEqual({ error: 'Not found' })
    }
    for (const response of [
      await client.get('/api/status'),
      await client.get('/api/snapshot'),
      missing,
      await new Client(running.url).get('/api/snapshot'),
    ]) {
      expect(response.headers.get('content-type')).toMatch(/^application\/json/)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(response.headers.get('x-frame-options')).toBe('DENY')
      expect(response.headers.get('x-content-type-options')).toBe('nosniff')
      expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    }
  })

  it('sets and clears session cookies through the typed handlers', async () => {
    const dir = fresh()
    const running = await launch(dir, newState())
    const client = new Client(running.url)
    const setup = await client.post('/api/setup', {
      token: token(dir),
      username: 'operator',
      password: 'correct horse battery',
    })
    const issued = setup.headers.getSetCookie()
    expect(issued.length).toBeGreaterThan(0)
    for (const cookie of issued) {
      expect(cookie).toMatch(/HttpOnly/i)
      expect(cookie).toMatch(/SameSite=Strict/i)
      expect(cookie).toMatch(/Path=\//i)
    }
    const logout = await client.post('/api/logout', {})
    expect(logout.json).toEqual({ auth: 'anonymous', mode: 'local' })
    expect(logout.headers.getSetCookie().join(';')).toMatch(/Max-Age=0/i)
    expect((await client.get('/api/snapshot')).status).toBe(401)
  })

  it('throttles setup attempts before trying the token', async () => {
    const dir = fresh()
    const running = await launch(dir, newState())
    const client = new Client(running.url)
    const attempt = () =>
      client.post('/api/setup', { token: 'nope', username: 'operator', password: 'whatever!' })
    for (let i = 0; i < 10; i++) {
      expect((await attempt()).status).toBe(403)
    }
    expect((await attempt()).json.error).toMatch(/^Too many attempts\. Try again in \d+ seconds\.$/)
    const valid = await client.post('/api/setup', {
      token: token(dir),
      username: 'operator',
      password: 'correct horse battery',
    })
    expect(valid.status).toBe(429)
  })

  it('sends only frames that decode with the shared event schema', async () => {
    const { client, running, providerId } = await ready()
    await client.post('/api/reviews', {
      repositoryId: '101',
      number: 5,
      providerId,
      headSha: sha(2),
    })
    await drain(running)
    const stream = await readEvents(
      `${running.url}/api/events?after=0`,
      { cookie: client.cookie },
      3,
    )
    expect(stream.events.length).toBeGreaterThan(0)
    for (const event of stream.events) {
      expect(() => Schema.decodeUnknownSync(EventFrame)(event.data)).not.toThrow()
      expect(Number.isSafeInteger(event.id)).toBe(true)
    }
  })
})

describe('static web app', () => {
  it('serves the SPA with security headers and blocks traversal', async () => {
    const dir = fresh()
    const running = await launch(dir, newState())
    expect((await fetch(running.url + '/')).status).toBe(503)
    mkdirSync(join(dir, 'web', 'assets'), { recursive: true })
    writeFileSync(join(dir, 'web', 'index.html'), '<!doctype html><title>Rook</title>')
    writeFileSync(join(dir, 'web', 'assets', 'app.js'), 'console.log(1)')
    writeFileSync(join(dir, 'secret.txt'), 'nope')
    const index = await fetch(running.url + '/reviews/abc')
    expect(index.status).toBe(200)
    expect(await index.text()).toContain('<title>Rook</title>')
    expect(index.headers.get('content-security-policy')).toContain("default-src 'self'")
    expect(index.headers.get('x-frame-options')).toBe('DENY')
    const asset = await fetch(running.url + '/assets/app.js')
    expect(asset.headers.get('content-type')).toContain('javascript')
    expect(asset.headers.get('cache-control')).toContain('immutable')
    expect((await fetch(running.url + '/assets/missing.js')).status).toBe(404)
    expect((await fetch(running.url + '/..%2fsecret.txt')).status).toBe(404)
    expect((await fetch(running.url + '/api/nope')).status).toBe(404)
  })
})

const proxyEnv = (proxies: string) => ({
  ROOK_AUTH_MODE: 'trusted-proxy',
  ROOK_TRUSTED_PROXIES: proxies,
  ROOK_AUTH_USER_HEADER: 'Remote-User',
  ROOK_AUTH_ALLOWED_USERS: 'operator,second',
})

describe('trusted proxy mode', () => {
  it('accepts allowlisted identities only from the trusted peer', async () => {
    const dir = fresh()
    const running = await launch(dir, newState(), proxyEnv('127.0.0.1/32'))
    const proxied = new Client(running.url, { 'remote-user': 'operator' })
    expect((await proxied.get('/api/status')).json).toEqual({
      auth: 'authenticated',
      username: 'operator',
      mode: 'trusted-proxy',
    })
    expect((await proxied.get('/api/snapshot')).status).toBe(200)
    expect(existsSync(join(dir, 'setup-token'))).toBe(false)
    expect(
      (
        await proxied.post('/api/login', {
          username: 'operator',
          password: 'correct horse battery',
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await proxied.post('/api/setup', {
          token: 'x',
          username: 'operator',
          password: 'correct horse battery',
        })
      ).status,
    ).toBe(400)

    expect((await new Client(running.url).get('/api/snapshot')).status).toBe(401)
    expect(
      (await new Client(running.url, { 'remote-user': 'mallory' }).get('/api/snapshot')).status,
    ).toBe(403)
    expect(
      (await new Client(running.url, { 'remote-user': 'operator, second' }).get('/api/snapshot'))
        .status,
    ).toBe(403)
    // Forwarded addresses never substitute for the socket peer.
    expect(
      (
        await new Client(running.url, { 'remote-user': '', 'x-forwarded-for': '127.0.0.1' }).get(
          '/api/snapshot',
        )
      ).status,
    ).toBe(403)
    expect((await readEvents(`${running.url}/api/events`, {}, 1)).status).toBe(401)
    expect(
      (await readEvents(`${running.url}/api/events`, { 'remote-user': 'operator' }, 1, 300)).status,
    ).toBe(200)
  })

  it('rejects direct connections even with spoofed identity headers', async () => {
    const dir = fresh()
    const running = await launch(dir, newState(), proxyEnv('172.30.0.5/32'))
    const spoofed = new Client(running.url, {
      'remote-user': 'operator',
      'x-forwarded-for': '172.30.0.5',
      forwarded: 'for=172.30.0.5',
    })
    for (const path of ['/api/status', '/api/snapshot', '/api/events', '/']) {
      expect((await spoofed.get(path)).status).toBe(403)
    }
  })
})

type LimitBody = JsonObject

const profile = (providerId: string, extra: LimitBody = {}): LimitBody => ({
  id: providerId,
  name: 'Local',
  baseUrl: 'http://127.0.0.1:9/v1',
  model: 'synthetic',
  ...extra,
})
const listed = async (client: Client): Promise<Provider> =>
  (await client.get('/api/snapshot')).json.providers[0] as Provider
const models = (entry: JsonObject) =>
  new Response(JSON.stringify({ data: [{ id: 'synthetic', ...entry }] }), { status: 200 })

describe('model limit profiles', () => {
  it('stores overrides, preserves them on a plain edit and clears one with null', async () => {
    const { client, providerId } = await ready()
    expect(await listed(client)).not.toHaveProperty('contextWindowTokens')
    const set = await client.post(
      '/api/providers',
      profile(providerId, {
        contextWindowTokens: 65_536,
        maxInputTokens: 50_000,
        maxOutputTokens: 8192,
      }),
    )
    expect(set.status).toBe(200)
    expect(set.json).toMatchObject({
      contextWindowTokens: 65_536,
      maxInputTokens: 50_000,
      maxOutputTokens: 8192,
      hasKey: true,
    })
    // Same profile with every limit omitted (rename, new key) keeps the overrides.
    const renamed = await client.post(
      '/api/providers',
      profile(providerId, { name: 'Renamed', apiKey: 'sk-rotated-synthetic' }),
    )
    expect(renamed.json).toMatchObject({ name: 'Renamed', contextWindowTokens: 65_536 })
    // Equivalent spellings of the same endpoint are the same profile.
    const spelled = await client.post(
      '/api/providers',
      profile(providerId, { baseUrl: 'HTTP://127.0.0.1:9/v1/chat/completions/' }),
    )
    expect(spelled.json.contextWindowTokens).toBe(65_536)
    // Providing one field changes only that field; null clears only that field.
    const patched = await client.post(
      '/api/providers',
      profile(providerId, { maxInputTokens: null, maxOutputTokens: 4096 }),
    )
    expect(patched.json).toMatchObject({ contextWindowTokens: 65_536, maxOutputTokens: 4096 })
    expect(patched.json).not.toHaveProperty('maxInputTokens')
    const cleared = await client.post(
      '/api/providers',
      profile(providerId, { contextWindowTokens: null, maxOutputTokens: null }),
    )
    for (const key of ['contextWindowTokens', 'maxInputTokens', 'maxOutputTokens']) {
      expect(cleared.json).not.toHaveProperty(key)
    }
  })

  it('rejects invalid, unsafe and contradictory limits without changing anything', async () => {
    const { client, providerId } = await ready()
    await client.post('/api/providers', profile(providerId, { contextWindowTokens: 65_536 }))
    for (const [body, message] of [
      [{ contextWindowTokens: 100 }, /contextWindowTokens must be an integer between 8192/],
      [{ maxOutputTokens: 10_000_000 }, /maxOutputTokens must be an integer between 256/],
      [{ maxInputTokens: 70_000 }, /Maximum input cannot exceed the context window/],
      [{ maxOutputTokens: 63_000 }, /Reserve at least 4096/],
      [{ contextWindowTokens: 1.5 }, /contextWindowTokens must be an integer or null/],
      [{ contextWindowTokens: '65536' }, /contextWindowTokens must be an integer or null/],
      [{ maxInputTokens: true }, /maxInputTokens must be an integer or null/],
      [{ maxInputTokens: 2 ** 60 }, /maxInputTokens must be an integer or null/],
    ] as const) {
      const rejected = await client.post('/api/providers', profile(providerId, body))
      expect(rejected.status).toBe(400)
      expect(rejected.json.error).toMatch(message)
    }
    // A preserved override must still be consistent with a new one.
    const shrunk = await client.post(
      '/api/providers',
      profile(providerId, { maxInputTokens: 70_000 }),
    )
    expect(shrunk.status).toBe(400)
    expect(await listed(client)).toMatchObject({ contextWindowTokens: 65_536 })
    expect((await listed(client)).maxInputTokens).toBeUndefined()
    // New providers validate the same way.
    const created = await client.post('/api/providers', {
      name: 'N',
      baseUrl: 'http://127.0.0.1:9',
      model: 'm',
      contextWindowTokens: 5,
    })
    expect(created.status).toBe(400)
  })

  it('never accepts client-supplied detected limits', async () => {
    const { client, providerId, dir } = await ready()
    const forged = await client.post(
      '/api/providers',
      profile(providerId, {
        detectedLimits: { contextWindowTokens: 1_000_000 },
        detectedContextWindowTokens: 1_000_000,
      }),
    )
    expect(forged.status).toBe(200)
    expect(forged.json).not.toHaveProperty('detectedLimits')
    const db = new DatabaseSync(join(dir, 'rook.sqlite'), { readOnly: true })
    cleanups.push(() => db.close())
    expect(db.prepare('select detected_context_window_tokens as d from providers').get()).toEqual({
      d: null,
    })
  })

  it('clears manual and detected limits when the endpoint or model changes, unless restated', async () => {
    const state = newState()
    state.modelsImpl = () => models({ context_length: 128_000, max_output_tokens: 16_000 })
    const { client, providerId } = await ready(state)
    await client.post(
      '/api/providers',
      profile(providerId, { contextWindowTokens: 65_536, maxOutputTokens: 8192 }),
    )
    await client.post(`/api/providers/${providerId}/test`)
    expect(await listed(client)).toMatchObject({
      contextWindowTokens: 65_536,
      detectedLimits: { contextWindowTokens: 128_000, maxOutputTokens: 16_000 },
    })

    // Same origin, new path: the key is kept but the route (and its limits) is not.
    const moved = await client.post(
      '/api/providers',
      profile(providerId, { baseUrl: 'http://127.0.0.1:9/other' }),
    )
    expect(moved.status).toBe(200)
    expect(moved.json.hasKey).toBe(true)
    for (const key of ['contextWindowTokens', 'maxOutputTokens', 'detectedLimits']) {
      expect(moved.json).not.toHaveProperty(key)
    }
    expect(await listed(client)).not.toHaveProperty('detectedLimits')

    // A model change clears too, while an explicitly provided value is kept.
    await client.post(
      '/api/providers',
      profile(providerId, { baseUrl: 'http://127.0.0.1:9/other', contextWindowTokens: 32_768 }),
    )
    await client.post(`/api/providers/${providerId}/test`)
    state.modelsImpl = () => models({ context_length: 64_000 })
    const swapped = await client.post(
      '/api/providers',
      profile(providerId, {
        baseUrl: 'http://127.0.0.1:9/other',
        model: 'another',
        maxOutputTokens: 4096,
      }),
    )
    expect(swapped.json).toMatchObject({ model: 'another', maxOutputTokens: 4096 })
    expect(swapped.json).not.toHaveProperty('contextWindowTokens')
    expect(swapped.json).not.toHaveProperty('detectedLimits')
  })

  it('refuses to move a key while changing the endpoint, with or without limits', async () => {
    const { client, providerId } = await ready()
    const moved = await client.post(
      '/api/providers',
      profile(providerId, {
        baseUrl: 'https://other.example.invalid/v1',
        contextWindowTokens: 65_536,
      }),
    )
    expect(moved.status).toBe(400)
    expect(await listed(client)).toMatchObject({ baseUrl: 'http://127.0.0.1:9/v1' })
    expect((await listed(client)).contextWindowTokens).toBeUndefined()
  })

  it('detects limits only on an explicit test and passes the profile to the reviewer', async () => {
    const state = newState()
    state.modelsImpl = () =>
      models({
        context_length: 200_000,
        top_provider: { context_length: 128_000, max_completion_tokens: 16_000 },
        per_request_limits: { prompt_tokens: 100_000 },
      })
    const { client, running, providerId } = await ready(state)
    await client.post('/api/providers', profile(providerId, { maxOutputTokens: 8192 }))
    expect(state.modelRequests).toHaveLength(0) // saving or listing never probes the endpoint

    const before = await Effect.runPromise(running.store.cursor)
    const checks = await client.post(`/api/providers/${providerId}/test`)
    expect(checks.json).toEqual([{ name: 'tool round-trip', ok: true }])
    expect(await Effect.runPromise(running.store.cursor)).toBeGreaterThan(before)

    expect(state.modelRequests).toHaveLength(1)
    const request = state.modelRequests[0]
    expect(request?.url).toBe('http://127.0.0.1:9/v1/models')
    expect(request?.init).toMatchObject({ method: 'GET', redirect: 'error', credentials: 'omit' })
    expect(JSON.stringify(request?.init.headers)).toContain('sk-test-synthetic-key')

    const detected = {
      contextWindowTokens: 128_000,
      maxInputTokens: 100_000,
      maxOutputTokens: 16_000,
    }
    expect(await listed(client)).toMatchObject({ maxOutputTokens: 8192, detectedLimits: detected })
    // The provider test already sees the freshly detected profile plus overrides.
    expect(state.providerTests[0]).toMatchObject({
      model: 'synthetic',
      maxOutputTokens: 8192,
      detectedLimits: detected,
    })

    // A review reads the stored profile, not the request body.
    await client.post('/api/reviews', {
      repositoryId: '101',
      number: 5,
      providerId,
      headSha: sha(2),
    })
    await drain(running)
    expect(state.reviews[0]?.model).toMatchObject({
      baseUrl: 'http://127.0.0.1:9/v1',
      maxOutputTokens: 8192,
      detectedLimits: detected,
    })
    expect(state.modelRequests).toHaveLength(1)
    expect(JSON.stringify(await client.get('/api/snapshot'))).not.toContain('sk-test-synthetic-key')

    // An unchanged answer does not wake clients again.
    const settled = await Effect.runPromise(running.store.cursor)
    await client.post(`/api/providers/${providerId}/test`)
    expect(await Effect.runPromise(running.store.cursor)).toBe(settled)
  })

  it('survives a restart', async () => {
    const state = newState()
    state.modelsImpl = () => models({ context_length: 64_000 })
    const { dir, client, running, providerId } = await ready(state)
    await client.post('/api/providers', profile(providerId, { maxOutputTokens: 4096 }))
    await client.post(`/api/providers/${providerId}/test`)
    await running.stop()

    const second = await launch(dir, state)
    const again = new Client(second.url)
    await again.post('/api/login', { username: 'operator', password: 'correct horse battery' })
    expect(await listed(again)).toMatchObject({
      maxOutputTokens: 4096,
      detectedLimits: { contextWindowTokens: 64_000 },
    })
    await again.post('/api/reviews', {
      repositoryId: '101',
      number: 5,
      providerId,
      headSha: sha(2),
    })
    await drain(second)
    expect(state.reviews.at(-1)?.model).toMatchObject({
      maxOutputTokens: 4096,
      detectedLimits: { contextWindowTokens: 64_000 },
    })
  })

  it('tolerates an endpoint without /models and adds no failed check', async () => {
    const state = newState()
    const { client, providerId } = await ready(state)
    const first = await client.post(`/api/providers/${providerId}/test`)
    expect(first.status).toBe(200)
    expect(first.json).toEqual([{ name: 'tool round-trip', ok: true }])
    expect(state.modelRequests).toHaveLength(1)
    expect(await listed(client)).not.toHaveProperty('detectedLimits')
    expect(state.providerTests[0]).not.toHaveProperty('detectedLimits')

    for (const impl of [
      () => Promise.reject(new TypeError('fetch failed sk-test-synthetic-key')),
      () => new Response('not json', { status: 200 }),
      () => models({ context_length: 'huge', max_input_tokens: 3 }),
      () => new Response('{"data":[{"id":"someone-else","context_length":999999}]}'),
    ]) {
      state.modelsImpl = impl
      const checks = await client.post(`/api/providers/${providerId}/test`)
      expect(checks.status).toBe(200)
      expect(checks.json).toEqual([{ name: 'tool round-trip', ok: true }])
      expect(await listed(client)).not.toHaveProperty('detectedLimits')
    }
  })

  it('keeps previous detections when a later answer carries no limits', async () => {
    const state = newState()
    state.modelsImpl = () => models({ context_length: 64_000 })
    const { client, providerId } = await ready(state)
    await client.post(`/api/providers/${providerId}/test`)
    state.modelsImpl = () => models({})
    await client.post(`/api/providers/${providerId}/test`)
    expect(await listed(client)).toMatchObject({ detectedLimits: { contextWindowTokens: 64_000 } })
    // A newer answer replaces the whole detected set, so a dropped field disappears.
    state.modelsImpl = () => models({ max_output_tokens: 8192 })
    await client.post(`/api/providers/${providerId}/test`)
    expect((await listed(client)).detectedLimits).toEqual({ maxOutputTokens: 8192 })
  })

  it('discards an answer for a profile that was edited while the request was in flight', async () => {
    const state = newState()
    const { client, providerId } = await ready(state)
    state.modelsImpl = async () => {
      const edited = await client.post(
        '/api/providers',
        profile(providerId, { model: 'replacement' }),
      )
      expect(edited.status).toBe(200)
      return models({ context_length: 1_000_000 })
    }
    const checks = await client.post(`/api/providers/${providerId}/test`)
    expect(checks.status).toBe(200)
    const after = await listed(client)
    expect(after.model).toBe('replacement')
    expect(after).not.toHaveProperty('detectedLimits')
    // The check ran against the profile as it is now.
    expect(state.providerTests[0]).toMatchObject({ model: 'replacement' })
    expect(state.providerTests[0]).not.toHaveProperty('detectedLimits')
  })

  it('does not discard a detection when only the name is edited', async () => {
    const state = newState()
    state.modelsImpl = () => models({ context_length: 64_000 })
    const { client, providerId } = await ready(state)
    await client.post(`/api/providers/${providerId}/test`)
    await client.post('/api/providers', profile(providerId, { name: 'Renamed' }))
    expect(await listed(client)).toMatchObject({ detectedLimits: { contextWindowTokens: 64_000 } })
  })

  it('probes nothing for a missing provider or an unauthenticated caller', async () => {
    const state = newState()
    const { running, client } = await ready(state)
    expect((await client.post('/api/providers/missing/test')).status).toBe(404)
    expect((await new Client(running.url).post('/api/providers/missing/test')).status).toBe(401)
    expect(state.modelRequests).toHaveLength(0)
  })
})

describe('operator workflow', () => {
  it('restores adaptive defaults without resetting other fields', async () => {
    const { client } = await ready()
    await client.patch('/api/settings', { maxTokens: 123_000, wallSeconds: 60 })
    const reset = await client.patch('/api/settings', { maxTokens: null })
    expect(reset.json.maxTokens).toEqual({ value: 4_000_000, source: 'default' })
    expect(reset.json.wallSeconds).toEqual({ value: 60, source: 'database' })
  })
  it('uses the selected automation provider after restart and falls back on deletion', async () => {
    const { client, running, state, dir, providerId } = await ready()
    const { json: other } = await client.post('/api/providers', {
      name: 'Second',
      baseUrl: 'https://example.invalid/v1',
      model: 'other',
    })
    expect((await client.post('/api/providers/missing/default')).status).toBe(404)
    expect((await client.post(`/api/providers/${other.id}/default`)).status).toBe(200)
    await client.patch('/api/repositories/101', { enabled: true, publish: false })
    await running.stop()
    const again = await launch(dir, state)
    const c = new Client(again.url)
    await c.post('/api/login', { username: 'operator', password: 'correct horse battery' })
    expect((await c.get('/api/snapshot')).json.providers[0].id).toBe(other.id)
    await Effect.runPromise(again.rook.pollOnce)
    await drain(again)
    expect(state.reviews[0].model.model).toBe('other')
    await c.req('DELETE', `/api/providers/${other.id}`, {})
    expect((await c.get('/api/snapshot')).json.providers[0].id).toBe(providerId)
  })
  it('searches and pages the complete repository archive without duplicating live inserts or exposing stored patches', async () => {
    const { client, running, providerId } = await ready()
    const create = (i: number) =>
      Effect.runPromise(
        running.store.insertReview({
          id: `archive-${i}`,
          repositoryId: '101',
          repo: 'example/widgets',
          number: i,
          pr: pr(i, 2, { title: `Change number ${i}` }),
          headSha: sha(2),
          baseSha: sha(1),
          trigger: 'manual',
          preview: true,
          providerId,
          model: 'fixture',
          diff: 'private sentinel',
        }),
      )
    for (let i = 1; i <= 203; i++) {
      await create(i)
    }
    const path = '/api/repositories/101/reviews'
    expect((await new Client(client.base).get(path)).status).toBe(401)
    const first = await client.get(path)
    expect(first.status).toBe(200)
    expect(first.json.items).toHaveLength(40)
    expect(JSON.stringify(first.json)).not.toContain('private sentinel')
    const next = first.json.next
    await create(204)
    const another = await client.get(`${path}?after=${next}`)
    expect(
      new Set([
        ...first.json.items.map((r: { id: string }) => r.id),
        ...another.json.items.map((r: { id: string }) => r.id),
      ]).size,
    ).toBe(80)
    const old = await client.get(`${path}?q=%231`)
    expect(old.json.items.map((r: { id: string }) => r.id)).toEqual(['archive-1'])
    expect(
      (await client.get(`${path}?q=CHANGE%20NUMBER%20203`)).json.items.map(
        (r: { id: string }) => r.id,
      ),
    ).toEqual(['archive-203'])
    expect((await client.get('/api/repositories/102/reviews')).json.items).toEqual([])
    expect((await client.get(`/api/repositories/102/reviews?after=${next}`)).status).toBe(400)
  })
  it('does not conflate summary suppression with posting or description permission', async () => {
    const { client } = await ready()
    const url = '/api/repositories/101/description-summary'
    expect(
      (await client.patch(url, { descriptionSummary: true, summaryDisabled: true })).status,
    ).toBe(400)
    expect(
      (await client.patch(url, { descriptionSummary: false, summaryDisabled: true })).json,
    ).toMatchObject({ summaryDisabled: true, publish: false, enabled: false })
    expect((await client.patch(url, { descriptionSummary: false })).json).not.toHaveProperty(
      'summaryDisabled',
    )
  })
})

describe('public review lifecycle', () => {
  const flags = '/api/repositories/101'
  const preferences = `${flags}/progress`
  const publicRun = async () => {
    const env = await ready()
    const { running, client } = env
    const reports: Array<{ channel: ProgressChannel; progress: HostProgress; remoteId?: string }> =
      []
    const driver = running.rook.deps.engines.hosts[0]
    driver.reportProgress = async (_config, _repo, channel, progress, delivery) => {
      expect(await delivery.canWrite()).toBe(true)
      if (!delivery.remoteId) {
        expect(await delivery.beforeCreate()).toBe(true)
      }
      reports.push({ channel, progress, remoteId: delivery.remoteId })
      return { status: 'sent', remoteId: channel === 'check' ? '43' : '61' }
    }
    await client.patch(flags, { enabled: true, publish: true })
    const poll = () => Effect.runPromise(running.rook.pollOnce)
    const tick = (time = 0) => Effect.runPromise(running.rook.flushProgress(time))
    return { ...env, reports, driver, poll, tick }
  }
  it('coalesces real counters on each channel, omits private details and finishes immediately', async () => {
    const { reports, poll, tick, running, state } = await publicRun()
    await poll()
    await poll()
    await Promise.all([tick(), tick()])
    expect(reports.map((r) => r.channel).sort()).toEqual(['check', 'comment'])
    expect(reports[0].progress.phase).toBe('queued')
    const id = await Effect.runPromise(running.store.claim)
    expect(id).toBe(reports[0].progress.runId)
    await Effect.runPromise(
      running.store.transition(
        id!,
        { phase: 'investigating' },
        {
          phase: 'investigating',
          message: 'private path or error',
          path: 'secrets.txt',
          completed: 1,
          total: 8,
          files: { completed: 12, total: 83 },
        },
      ),
    )
    await tick(19_999)
    expect(reports).toHaveLength(2)
    await tick(20_000)
    expect(reports[2].progress).toMatchObject({
      phase: 'investigating',
      files: { completed: 12, total: 83 },
    })
    expect(reports[2].remoteId).toBeTruthy()
    await tick(40_000)
    expect(reports).toHaveLength(4)
    await Effect.runPromise(
      running.store.transition(
        id!,
        { phase: 'verifying' },
        { phase: 'verifying', message: 'sensitive', completed: 2, total: 3 },
      ),
    )
    await tick(60_000)
    expect(reports[4].progress).toMatchObject({
      files: { completed: 12, total: 83 },
      verifications: { completed: 2, total: 3 },
    })
    await Effect.runPromise(
      running.store.transition(id!, {
        phase: 'completed',
        result: result(),
        publication: 'published',
      }),
    )
    await tick(60_001)
    await tick(60_002)
    expect(reports).toHaveLength(7)
    expect(reports.at(-1)).toMatchObject({
      channel: 'check',
      remoteId: '43',
      progress: { outcome: 'findings', findings: 1 },
    })
    expect(JSON.stringify(reports)).not.toMatch(
      /sensitive|secret|private path|contributor|Null dereference|Change 5|synthetic/,
    )
    expect(state.reviews).toHaveLength(0)
  })
  it('never signals private automatic jobs, private manual runs or retries even after publishing is enabled', async () => {
    const { tick, poll, client, running, providerId, reports } = await publicRun()
    await client.patch(flags, { enabled: true, publish: false })
    await poll()
    await client.patch(flags, { enabled: true, publish: true })
    await tick()
    await drain(running)
    await tick()
    const manual = await client.post('/api/reviews', {
      repositoryId: '101',
      number: 5,
      providerId,
      headSha: sha(2),
    })
    expect(manual.status).toBe(200)
    await tick()
    await drain(running)
    await tick()
    expect((await client.post(`/api/reviews/${manual.json.id}/retry`)).status).toBe(200)
    await tick()
    await drain(running)
    await tick()
    expect(reports).toHaveLength(0)
  })
  it('keeps preferences independent, authenticated and durable; withdraws consent before the next write', async () => {
    const { poll, tick, client, running, state, dir, reports } = await publicRun()
    const values = { progressChecks: false, progressComment: true }
    expect((await new Client(client.base).patch(preferences, values)).status).toBe(401)
    expect(
      (await client.req('PATCH', preferences, values, { origin: 'https://example.invalid' }))
        .status,
    ).toBe(403)
    expect((await client.patch(preferences, { ...values, publish: true })).status).toBe(400)
    expect((await client.patch(preferences, { progressChecks: true })).status).toBe(400)
    expect((await client.patch(preferences, values)).json).toMatchObject({
      progressChecks: false,
      enabled: true,
      publish: true,
    })
    await poll()
    await tick()
    expect(reports.map((r) => r.channel)).toEqual(['comment'])
    await client.patch(preferences, { progressChecks: false, progressComment: false })
    await tick(20_000)
    await client.post('/api/host/sync')
    await running.stop()
    const again = await launch(dir, state)
    expect(await Effect.runPromise(again.store.repository('101'))).toMatchObject({
      progressChecks: false,
      progressComment: false,
    })
    expect(await Effect.runPromise(again.rook.flushProgress())).toBe(0)
    await drain(again)
    expect(state.published).toHaveLength(1)
  })
  it('closes a superseded check without overwriting its successor and honors queued cancellations', async () => {
    const { poll, tick, client, reports, state } = await publicRun()
    await poll()
    await tick()
    const old = reports[0].progress.runId
    state.pulls = [pr(5, 3)]
    await poll()
    await tick(2)
    expect(
      reports.filter((r) => r.progress.runId === old && r.progress.outcome === 'superseded'),
    ).toHaveLength(2)
    const next = reports.find((r) => r.progress.runId !== old)!.progress.runId
    expect((await client.post(`/api/reviews/${next}/cancel`)).status).toBe(200)
    await tick(3)
    expect(reports.filter((r) => r.progress.outcome === 'cancelled')).toHaveLength(2)
  })
  it('honors provider cooldown after a definite refusal without losing the right to create', async () => {
    const { driver, poll, tick, reports } = await publicRun()
    const send = driver.reportProgress
    let reserved = false
    driver.reportProgress = async (c, r, k, p, d) => {
      if (k === 'check') {
        reserved = await d.beforeCreate()
        return { status: 'retry', createRefused: true, retryAfterMs: 45_000 }
      }
      return send(c, r, k, p, d)
    }
    await poll()
    await tick()
    expect(reserved).toBe(true)
    driver.reportProgress = send
    await tick(44_999)
    expect(reports.map((r) => r.channel)).toEqual(['comment'])
    await tick(45_000)
    expect(reports.map((r) => r.channel)).toEqual(['comment', 'check'])
  })
  it('reserves an uncertain comment across restart, never allowing a second create', async () => {
    const { driver, poll, tick, running, dir, state } = await publicRun()
    driver.reportProgress = async (_c, _r, channel, _p, d) => {
      if (channel === 'check') {
        return { status: 'unsupported' }
      }
      await d.beforeCreate()
      return { status: 'retry' }
    }
    await poll()
    await tick()
    await running.stop()
    const again = await launch(dir, state)
    let canPost: boolean | undefined
    again.rook.deps.engines.hosts[0].publish = async (_c, _r, _v, _sign, guard) => {
      canPost = await guard?.()
    }
    await drain(again)
    expect(canPost).toBe(false)
  })
  it('keeps a failed check request independent from posting and reconciles terminal delivery after restart', async () => {
    const { driver, poll, tick, running, state, dir, reports } = await publicRun()
    const send = driver.reportProgress
    driver.reportProgress = async (c, r, k, p, d) => {
      if (k === 'check') {
        await d.beforeCreate()
        throw new Error('simulated lost create response')
      }
      return send(c, r, k, p, d)
    }
    await poll()
    await tick()
    await drain(running)
    await tick(1)
    expect(state.published).toHaveLength(1)
    expect(reports.map((r) => r.channel)).toEqual(['comment'])
    await running.stop()
    const again = await launch(dir, state)
    const replay: Array<boolean> = []
    again.rook.deps.engines.hosts[0].reportProgress = async (_c, _r, channel, p, d) => {
      replay.push(
        channel === 'check' &&
          d.reconcileOnly &&
          p.outcome === 'findings' &&
          !(await d.beforeCreate()),
      )
      return { status: 'sent', remoteId: '43' }
    }
    await Effect.runPromise(again.rook.flushProgress())
    await Effect.runPromise(again.rook.flushProgress())
    expect(replay).toEqual([true])
    expect(state.reviews).toHaveLength(1)
    expect(state.published).toHaveLength(1)
  })
  it('reconciles an interrupted publishing step without retrying the review or posting again', async () => {
    const { running, dir, poll, tick, reports, state } = await publicRun()
    await poll()
    await tick()
    const id = reports[0].progress.runId
    await Effect.runPromise(
      running.store.transition(id, {
        phase: 'publishing',
        publication: 'pending',
        result: result(),
      }),
    )
    await running.stop()
    const again = await launch(dir, state)
    const terminal: Array<HostProgress> = []
    again.rook.deps.engines.hosts[0].reportProgress = async (_c, _r, _k, p, d) => {
      if (d.remoteId) {
        terminal.push(p)
      }
      return { status: 'sent', remoteId: '42' }
    }
    await Effect.runPromise(again.rook.flushProgress())
    await drain(again)
    expect(terminal.map((p) => p.outcome)).toEqual(['failure', 'failure'])
    expect(state.published).toEqual([])
  })
  it('does not present partial coverage or missing verification as success', async () => {
    const { running, poll, tick, reports, state } = await publicRun()
    state.reviewImpl = async () => result(false)
    await poll()
    await tick()
    await drain(running)
    await tick(1)
    expect(reports.slice(2).map((r) => r.progress.outcome)).toEqual(['incomplete', 'incomplete'])
    expect(reports[2].progress).not.toHaveProperty('findings')
    expect(state.published).toEqual([])
  })
})

it('routes the entire lifecycle through a second registered host without crossing instance boundaries', async () => {
  const dir = fresh()
  const state = newState()
  const engines = fakeEngines(state)
  const seen: Array<string> = []
  const provider = 'fixture'
  const origin = 'https://forge.example.invalid:8443'
  const target = { id: '101', fullName: 'group/subgroup/project', enabled: false, publish: false }
  const pull = pr(5, 2, {
    authorId: 12,
    url: `${origin}/group/subgroup/project/-/merge_requests/5`,
  })
  const api: CodeHost<string> = {
    connect: async (token) => {
      if (token !== 'fixture-credential') {
        throw new Error('invalid credential')
      }
      seen.push('connect')
      return { slug: 'test-bot' }
    },
    repositories: async () => [target],
    pulls: async (_c, r) => {
      seen.push(`pulls:${r.id}`)
      return [pull]
    },
    commands: async (_c, r) => {
      seen.push(`commands:${r.id}`)
      return []
    },
    pullStatus: async (_c, r, n) => {
      seen.push(`status:${r.id}:${n}`)
      return { state: 'open', headSha: pull.headSha, baseSha: pull.baseSha, authorId: 12 }
    },
    withSnapshot: async (_c, r, _pr, _signal, run) => {
      seen.push(`snapshot:${r.id}`)
      return run('/synthetic')
    },
    publication: () => ({ body: 'Fixture preview', comments: [] }),
    publish: async (_c, r) => {
      seen.push(`publish:${r.id}`)
    },
    publishOnce: async (_c, r, _review, approval) => {
      approval.onWrite()
      seen.push(`once:${r.id}`)
    },
    reportProgress: async (_c, r, channel, p) => {
      seen.push(`${channel}:${r.id}:${p.phase}`)
      return { status: 'sent', remoteId: '42' }
    },
  }
  const fixture = (instance: string) =>
    defineHost({ provider, origin: instance, validate: () => undefined }, api, (c) => c.credential)
  const local = {
    ...engines,
    hosts: [...engines.hosts, fixture(origin), fixture('https://another.invalid')],
  }
  const running = await launch(dir, state, {}, { engines: local })
  const client = new Client(running.url)
  await client.post('/api/setup', {
    token: token(dir),
    username: 'operator',
    password: 'synthetic password',
  })
  await client.post('/api/github', { appId: '12345', privateKey: FAKE_KEY })
  await client.post('/api/github/sync')
  await client.patch('/api/repositories/101', { enabled: true, publish: true })
  const credentials = { provider, origin, account: 'account', credential: 'fixture-credential' }
  expect(
    (await client.post('/api/host', { ...credentials, origin: 'https://unregistered.invalid' }))
      .status,
  ).toBe(400)
  expect(seen).toEqual([])
  expect((await client.post('/api/host', credentials)).status).toBe(200)
  const status = await client.get('/api/status')
  expect(status.json.host).toEqual({ provider, origin, slug: 'test-bot', account: 'account' })
  expect(status.json).not.toHaveProperty('github')
  expect(JSON.stringify(status.json)).not.toContain(credentials.credential)
  const repos = (await client.post('/api/host/sync')).json
  expect(repos[0]).toMatchObject({ fullName: target.fullName, enabled: false, publish: false })
  const id = repos[0].id as string
  expect(id).not.toBe('101')
  expect((await client.get('/api/repositories/101/pulls')).status).toBe(404)
  expect((await client.get(`/api/repositories/${id}/pulls`)).json[0]).not.toHaveProperty('authorId')
  const providerId = (
    await client.post('/api/providers', {
      name: 'Fixture',
      baseUrl: 'https://example.invalid/v1',
      model: 'fake',
    })
  ).json.id as string
  const preview = await client.post('/api/reviews', {
    repositoryId: id,
    number: 5,
    providerId,
    headSha: pull.headSha,
  })
  await drain(running)
  const path = `/api/reviews/${preview.json.id}`
  expect((await client.get(`${path}/pull-status`)).json.state).toBe('open')
  const plan = (await client.get(`${path}/publication`)).json
  expect(plan.body).toBe('Fixture preview')
  expect((await client.post(`${path}/publish`, { confirmation: plan.confirmation })).status).toBe(
    200,
  )
  await client.patch(`/api/repositories/${id}`, { enabled: true, publish: true })
  await running.stop()
  const again = await launch(dir, state, {}, { engines: local })
  await Effect.runPromise(again.rook.pollOnce)
  await Effect.runPromise(again.rook.flushProgress())
  await drain(again)
  await Effect.runPromise(again.rook.flushProgress())
  expect(seen).toEqual(
    expect.arrayContaining([
      'pulls:101',
      'commands:101',
      'snapshot:101',
      'status:101:5',
      'once:101',
      'publish:101',
      'check:101:queued',
      'comment:101:queued',
      'check:101:completed',
    ]),
  )
  expect(state.published).toEqual([])
  const other = new Client(again.url)
  other.cookie = client.cookie
  expect(
    (await other.post('/api/host', { ...credentials, origin: 'https://another.invalid' })).status,
  ).toBe(200)
  const next = (await other.post('/api/host/sync')).json[0]
  expect(next.id).not.toBe(id)
  expect(next.publish).toBe(false)
  expect((await other.get(`${path}/pull-status`)).status).toBe(404)
  expect((await other.get(`${path}/publication`)).status).toBe(409)
})
