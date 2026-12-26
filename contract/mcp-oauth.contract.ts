import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { Client } from './harness/client'
import { answerMcp } from './harness/mcp'
import { callTool, isModelRequest, obedientModel } from './harness/model'
import { assistantWithTools, createOpenAiBackend, createTool } from './harness/tools'
import {
  json,
  startInternet,
  startUpstream,
  type UpstreamReply,
  type UpstreamRequest,
} from './harness/upstream'
import { expectReply, useWorld } from './harness/world'

/**
 * Tools that each user authorizes: how the authorization server is found, how it can refuse,
 * and what happens to a tool when its token expires.
 */
const GOOD_TOKENS = { access_token: 'token-1', refresh_token: 'refresh-1', expires_in: 3600 }
let answerToken: (form: Record<string, string>) => UpstreamReply
let tokenRequests: Record<string, string>[]

const respond = (request: UpstreamRequest): UpstreamReply => {
  if (isModelRequest(request)) return obedientModel(request)
  const { origin } = upstream
  const { path } = request
  const endpoints = { authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token` }
  const protectedBy = '/.well-known/oauth-protected-resource'
  if (path.startsWith(protectedBy)) {
    const servers: Record<string, string[] | undefined> = {
      '/mcp': [origin],
      '/mcp-oidc': [`${origin}/unknown`, `${origin}/tenant/v2.0`],
      '/mcp-incomplete': [`${origin}/incomplete`],
      '/mcp-unprotected': undefined,
    }
    const resource = path.slice(protectedBy.length)
    if (!(resource in servers)) return json({}, 404)
    const metadata = { resource: `${origin}${resource}`, authorization_servers: servers[resource] }
    return json(resource === '/mcp-oidc' ? { ...metadata, scopes_supported: ['tools'] } : metadata)
  }
  if (path === '/.well-known/oauth-authorization-server') return json(endpoints)
  if (path === '/.well-known/oauth-authorization-server/incomplete') return json({ issuer: origin })
  if (path === '/tenant/v2.0/.well-known/openid-configuration') {
    return json({ ...endpoints, scopes_supported: ['openid', 'offline_access'] })
  }
  if (path === '/token') {
    const form = Object.fromEntries(new URLSearchParams(request.body))
    tokenRequests.push(form)
    return answerToken(form)
  }
  if (path.startsWith('/mcp')) {
    if (request.method !== 'POST') return json({}, 405)
    const answer = answerMcp(request.body, () => ({ content: [{ type: 'text', text: 'found' }] }))
    return answer ? json(answer) : { status: 202, body: '' }
  }
  return json({}, 404)
}
const upstream = await startUpstream(respond)
const internet = await startInternet(['api.githubcopilot.com'], ({ path }) =>
  path.startsWith('/.well-known')
    ? json({ resource: 'https://api.githubcopilot.com/mcp', authorization_servers: [upstream.origin] })
    : json({}, 404)
)
afterAll(() => Promise.all([upstream.close(), internet.close()]))

const world = useWorld({
  OPENAI_BASE_URL: `${upstream.origin}/openai/v1`,
  MCP_RECONNECTION_MAX_RETRIES: '0',
  MCP_OAUTH_DEFAULT_CLIENT_ID: 'default-client',
  MCP_OAUTH_DEFAULT_CLIENT_SECRET: 'default-secret',
  MCP_OAUTH_GITHUB_CLIENT_ID: 'github-client',
  ...internet.environment,
})
const withoutClient = useWorld()

beforeEach(() => {
  world.normalizer.alias(upstream.origin, 'upstream')
  tokenRequests = []
  answerToken = () => json(GOOD_TOKENS)
})

const oauthTool = (path = '/mcp', authentication: Record<string, unknown> = {}, on = world) =>
  createTool(on.admin, 'mcp', {
    url: path.startsWith('https:') ? path : `${upstream.origin}${path}`,
    authentication: { type: 'oauth', ...authentication },
  })

const start = (toolId: string, user: Client = world.alice, extra = '') =>
  user.get(`/api/mcp/oauth/start?toolId=${toolId}${extra}`)

const begin = async (toolId: string, extra = '') => {
  const reply = await start(toolId, world.alice, extra)
  expect(reply.status, reply.text).toBe(302)
  const { state, code_challenge, ...parameters } = Object.fromEntries(
    new URL(reply.headers.get('location') as string).searchParams
  )
  return { state, parameters }
}

const callback = (query: string) => world.alice.get(`/api/mcp/oauth/callback?${query}`)

/** What the page tells the window that opened it. */
const messageOf = (text: string) => JSON.parse(text.match(/const data = (.*);/)?.[1] ?? 'null')

const connect = async (toolId: string, extra = '') => {
  const { state } = await begin(toolId, extra)
  const reply = await callback(`code=c&state=${state}`)
  return { status: reply.status, message: world.normalizer.value(messageOf(reply.text)) }
}

describe('the authorization server', () => {
  it.each(['/mcp', '/mcp-oidc', 'https://api.githubcopilot.com/mcp'])('of %s is found', async (url) => {
    const { state, parameters } = await begin(await oauthTool(url))
    expect(world.normalizer.value(parameters)).toMatchSnapshot()
    expect((await callback(`code=c&state=${state}`)).status).toBe(200)
    const [{ code_verifier, ...form }] = tokenRequests
    expect(world.normalizer.value(form)).toMatchSnapshot()
  })

  it.each(['/mcp-unprotected', '/mcp-incomplete', '/mcp-elsewhere'])('of %s is missing', async (url) => {
    expectReply(world, await start(await oauthTool(url)), 400)
  })

  it('needs a registered client', async () => {
    const id = await oauthTool('/mcp', {}, withoutClient)
    expectReply(withoutClient, await start(id, withoutClient.alice), 400)
  })
})

describe('an authorization', () => {
  it('is only for tools that use it, and that the user can see', async () => {
    expectReply(world, await world.alice.get('/api/mcp/oauth/start'), 400)
    expectReply(world, await start('unknown'), 404)
    expectReply(world, await start(await createTool(world.admin, 'timeofday', {})), 404)
    const open = { url: `${upstream.origin}/mcp`, authentication: { type: 'none' } }
    expectReply(world, await start(await createTool(world.admin, 'mcp', open)), 400)
    const hidden = await oauthTool()
    const change = await world.admin.patch(`/api/tools/${hidden}`, { sharing: { type: 'private' } })
    expect(change.status, change.text).toBe(204)
    expectReply(world, await start(hidden), 404)
  })

  it('returns only to this site', async () => {
    const id = await oauthTool()
    for (const page of [`${world.backend.origin}/chat/1`, 'https://evil.example.com', 'nonsense']) {
      expect(await connect(id, `&returnUrl=${encodeURIComponent(page)}`)).toMatchSnapshot()
    }
  })

  it('may be denied by the user', async () => {
    const { state } = await begin(await oauthTool())
    const denied = await callback(`error=access_denied&state=${state}`)
    expect([denied.status, messageOf(denied.text)]).toMatchSnapshot()
    // The attempt is over: its state cannot be used again.
    expect((await callback(`code=c&state=${state}`)).status).toBe(400)
    const { state: next } = await begin(await oauthTool())
    const empty = await callback(`state=${next}`)
    expect([empty.status, messageOf(empty.text)]).toMatchSnapshot()
    expect(tokenRequests).toEqual([])
  })

  const form = { 'content-type': 'application/x-www-form-urlencoded' }
  const plain = { 'content-type': 'text/plain' }
  it.each<[string, UpstreamReply]>([
    ['a described error', json({ error: 'invalid_grant', error_description: 'Code expired' }, 400)],
    ['an error', json({ error: 'invalid_client' }, 401)],
    ['an empty failure', json({}, 500)],
    ['a successful error', json({ error: 'bad_verification_code' })],
    ['a form with an error', { headers: form, body: 'error=e&error_description=As+a+form' }],
    ['no token', json({ token_type: 'Bearer' })],
    ['markup', json({ error: 'x', error_description: '</script><script>alert(1)</script>' }, 400)],
    ['tokens as a form', { headers: form, body: 'access_token=form-token&expires_in=60' }],
    ['tokens as plain text', { headers: plain, body: 'access_token=text-token' }],
    ['tokens as undeclared JSON', { headers: plain, body: '{"access_token":"json-token"}' }],
  ])('may be answered with %s', async (_name, answer) => {
    answerToken = () => answer
    const { state } = await begin(await oauthTool())
    const reply = await callback(`code=c&state=${state}`)
    expect(reply.text).not.toContain('<script>alert')
    expect([reply.status, world.normalizer.value(messageOf(reply.text))]).toMatchSnapshot()
  })
})

describe('a tool', () => {
  let backendId: string | undefined
  const use = async (toolId: string, user = world.alice) => {
    backendId ??= await createOpenAiBackend(world.admin)
    const assistantId = await assistantWithTools(world, backendId, [toolId])
    const run = await callTool(user, upstream.requests, assistantId, 'lookup', {})
    return {
      output: Array.isArray(run.output) ? run.output[0].text : run.output,
      offered: (run.modelRequests[0]?.body.tools ?? []).map(({ name }: any) => name),
      tokens: [
        ...new Set(
          run.serviceRequests
            .filter(({ path }) => path === '/mcp')
            .map(({ headers }) => headers.authorization)
        ),
      ],
      events: world.normalizer.value(run.events),
    }
  }
  /** Tokens are renewed a minute before they expire. */
  const EXPIRED = { ...GOOD_TOKENS, expires_in: 30 }
  const isConnected = async (toolId: string) =>
    (await world.alice.get('/api/me/secrets'))
      .json()
      .some((secret: Record<string, unknown>) => Object.values(secret).includes(toolId))

  it('asks each user to connect', async () => {
    const id = await oauthTool()
    expect(await use(id)).toMatchSnapshot()
    expect((await connect(id)).status).toBe(200)
    expect(await use(id)).toMatchObject({ output: 'found', tokens: ['Bearer token-1'] })
    expect((await use(id, world.bob)).tokens).toEqual([])
  })

  it('renews its token', async () => {
    const id = await oauthTool()
    answerToken = () => json(EXPIRED)
    await connect(id)
    tokenRequests = []
    // The new answer has no refresh token: the one already known stays valid.
    let issued = 1
    answerToken = () => json({ access_token: `token-${++issued}`, expires_in: 30 })
    const run = await use(id)
    expect(run.output).toBe('found')
    expect(run.tokens).not.toContain('Bearer token-1')
    expect(tokenRequests.length).toBeGreaterThan(0)
    for (const request of tokenRequests) expect(request.refresh_token).toBe('refresh-1')
    expect(world.normalizer.value(tokenRequests[0])).toMatchSnapshot()
  })

  it('is disconnected when the renewal is refused', async () => {
    const id = await oauthTool()
    answerToken = () => json(EXPIRED)
    await connect(id)
    expect(await isConnected(id)).toBe(true)
    answerToken = () => json({ error: 'invalid_grant' }, 400)
    expect(await use(id)).toMatchSnapshot()
    expect(await isConnected(id)).toBe(false)
  })

  it.each([503, 429])('stays connected when the server answers %s', async (status) => {
    const id = await oauthTool()
    answerToken = () => json(EXPIRED)
    await connect(id)
    answerToken = () => json({}, status)
    expect(await use(id)).toMatchSnapshot()
    expect(await isConnected(id)).toBe(true)
    answerToken = () => json(GOOD_TOKENS)
    expect((await use(id)).output).toBe('found')
  })

  it('cannot renew a token without the means to', async () => {
    const id = await oauthTool()
    answerToken = () => json({ access_token: 'short', expires_in: 30 })
    await connect(id)
    const run = await use(id)
    expect(run.tokens).toEqual([])
    expect(run).toMatchSnapshot()
  })
})
