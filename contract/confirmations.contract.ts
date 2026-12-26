import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type Client, parseSse } from './harness/client'
import { createConversation, userMessage } from './harness/fixtures'
import { answerMcp } from './harness/mcp'
import { isModelRequest, obedientModel } from './harness/model'
import { assistantWithTools, createOpenAiBackend, createTool } from './harness/tools'
import { json, startUpstream, type UpstreamReply, type UpstreamRequest } from './harness/upstream'
import { useWorld, type World } from './harness/world'

let respond: (request: UpstreamRequest) => UpstreamReply = () => json({ ok: true })
const upstream = await startUpstream((request) =>
  isModelRequest(request) ? obedientModel(request) : respond(request)
)
afterAll(() => upstream.close())

const spec = JSON.stringify({
  openapi: '3.0.0',
  info: { title: 'Orders', version: '1' },
  servers: [{ url: `${upstream.origin}/orders` }],
  paths: {
    '/items/{id}': {
      delete: {
        operationId: 'deleteItem',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: 'ok' } },
      },
    },
  },
})

const eventsOf = (text: string) => (parseSse(text) as { data: any }[]).map(({ data }) => data)
const calls = () => upstream.requests.filter((request) => !isModelRequest(request))

/** A chat that may stop to ask the user something. */
const startChat = async (world: World, assistantId: string, order: unknown) => {
  const id = await createConversation(world.alice, assistantId)
  upstream.requests.length = 0
  const message = userMessage(id, randomUUID(), JSON.stringify(order))
  const reply = await world.alice.post('/api/chat', message)
  expect(reply.status, reply.text).toBe(200)
  const events = eventsOf(reply.text)
  const request = events.find(({ msg }) => msg?.role === 'user-request')?.msg
  const answer = (allow: boolean, user: Client = world.alice) =>
    user.post('/api/chat', {
      id: randomUUID(),
      conversationId: id,
      parent: request.id,
      role: 'user-response',
      allow,
      sentAt: new Date().toISOString(),
    })
  return { id, events, request, answer }
}

describe('a call that needs a confirmation', () => {
  const world = useWorld({
    OPENAI_BASE_URL: `${upstream.origin}/openai/v1`,
    OPENAPI_TOOL_REQUIRE_CONFIRM: '1',
  })
  let assistantId: string
  beforeAll(async () => {
    const tool = await createTool(world.admin, 'openapi', { spec }, 'Orders')
    assistantId = await assistantWithTools(world, await createOpenAiBackend(world.admin), [tool])
  })
  const order = { call: 'deleteItem', args: { id: '7' } }

  it('waits, then runs when allowed', async () => {
    const chat = await startChat(world, assistantId, order)
    expect(world.normalizer.value(chat.events)).toMatchSnapshot()
    expect(calls()).toHaveLength(0)

    const reply = await chat.answer(true)
    expect(reply.status).toBe(200)
    expect(world.normalizer.value(eventsOf(reply.text))).toMatchSnapshot()
    expect(calls().map(({ method, path }) => `${method} ${path}`)).toEqual([
      'DELETE /orders/items/7',
    ])
    const stored = await world.alice.get(`/api/conversations/${chat.id}/messages`)
    expect(world.normalizer.value(stored.json())).toMatchSnapshot()
  })

  it('does not run when denied', async () => {
    const chat = await startChat(world, assistantId, order)
    const reply = await chat.answer(false)
    expect(world.normalizer.value(eventsOf(reply.text))).toMatchSnapshot()
    expect(calls()).toHaveLength(0)
    const { input } = upstream.requests.filter(isModelRequest).at(-1)?.body ?? {}
    expect(world.normalizer.value(input)).toMatchSnapshot()
  })

  it('is asked once for all calls of a turn', async () => {
    const parallel = ['1', '2'].map((id) => ({ call: 'deleteItem', args: { id } }))
    const chat = await startChat(world, assistantId, { parallel })
    expect(world.normalizer.value(chat.request)).toMatchSnapshot()
    expect((await chat.answer(true)).status).toBe(200)
    expect(
      calls()
        .map(({ path }) => path)
        .sort()
    ).toEqual(['/orders/items/1', '/orders/items/2'])
  })

  it('cannot be confirmed by another user', async () => {
    const chat = await startChat(world, assistantId, order)
    const reply = await chat.answer(true, world.bob)
    expect({ status: reply.status, text: world.normalizer.text(reply.text) }).toMatchSnapshot()
    expect(calls()).toHaveLength(0)
  })
})

describe('a long sequence of calls', () => {
  const world = useWorld({
    OPENAI_BASE_URL: `${upstream.origin}/openai/v1`,
    CHAT_MAX_TOOL_ITERATIONS: '2',
  })
  let assistantId: string
  beforeAll(async () => {
    const tool = await createTool(world.admin, 'openapi', { spec }, 'Orders')
    assistantId = await assistantWithTools(world, await createOpenAiBackend(world.admin), [tool])
  })
  const order = { calls: ['1', '2', '3'].map((id) => ({ call: 'deleteItem', args: { id } })) }

  it('continues when the user agrees', async () => {
    const chat = await startChat(world, assistantId, order)
    expect(world.normalizer.value(chat.request)).toMatchSnapshot()
    expect(calls()).toHaveLength(2)
    const reply = await chat.answer(true)
    expect(world.normalizer.value(eventsOf(reply.text))).toMatchSnapshot()
    expect(calls()).toHaveLength(3)
  })

  it('stops when the user refuses', async () => {
    const chat = await startChat(world, assistantId, order)
    const reply = await chat.answer(false)
    expect(world.normalizer.value(eventsOf(reply.text))).toMatchSnapshot()
    expect(calls()).toHaveLength(2)
  })

  it('runs the calls of one turn together', async () => {
    const parallel = ['1', '2', '3'].map((id) => ({ call: 'deleteItem', args: { id } }))
    const chat = await startChat(world, assistantId, { parallel })
    expect(chat.request).toBeUndefined()
    expect(calls()).toHaveLength(3)
    const { input } = upstream.requests.filter(isModelRequest).at(-1)?.body ?? {}
    expect(world.normalizer.value(input)).toMatchSnapshot()
  })
})

describe('an MCP server that needs a login', () => {
  const world = useWorld({ OPENAI_BASE_URL: `${upstream.origin}/openai/v1` })
  let backendId: string
  beforeAll(async () => {
    world.normalizer.alias(upstream.origin, 'upstream')
    backendId = await createOpenAiBackend(world.admin)
  })

  let expiresIn = 3600
  let refresh: () => UpstreamReply
  let issued = 0
  const issue = () => {
    issued += 1
    return json({
      access_token: `access-${issued}`,
      refresh_token: `refresh-${issued}`,
      token_type: 'Bearer',
      expires_in: expiresIn,
    })
  }
  const protectedServer = (request: UpstreamRequest): UpstreamReply => {
    const { origin } = upstream
    if (request.path.startsWith('/.well-known/oauth-protected-resource/')) {
      return json({ resource: `${origin}/mcp`, authorization_servers: [origin] })
    }
    if (request.path === '/.well-known/oauth-authorization-server') {
      return json({
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
      })
    }
    if (request.path === '/token') {
      return String(request.body).includes('grant_type=refresh_token') ? refresh() : issue()
    }
    if (request.headers.authorization !== `Bearer access-${issued}`) return { status: 401 }
    if (request.method !== 'POST') return { status: 405 }
    const answer = answerMcp(request.body, ({ key }) => ({
      content: [{ type: 'text', text: `value of ${key}` }],
    }))
    return answer ? json(answer) : { status: 202 }
  }

  const assistantFor = async (path: string, activationMode: string) => {
    respond = protectedServer
    refresh = issue
    expiresIn = 3600
    const authentication = { type: 'oauth', clientId: 'client', activationMode }
    const configuration = { url: `${upstream.origin}/${path}`, authentication }
    const tool = await createTool(world.admin, 'mcp', configuration, 'Vault')
    return { tool, assistantId: await assistantWithTools(world, backendId, [tool]) }
  }
  const login = async (tool: string) => {
    const started = await world.alice.get(`/api/mcp/oauth/start?toolId=${tool}`)
    const state = new URL(started.headers.get('location') as string).searchParams.get('state')
    const finished = await world.alice.get(`/api/mcp/oauth/callback?code=c&state=${state}`)
    expect(finished.status, finished.text).toBe(200)
  }
  const order = { call: 'lookup', args: { key: 'k' } }

  it('asks before answering', async () => {
    const { tool, assistantId } = await assistantFor('mcp-preflight', 'preflight')
    const chat = await startChat(world, assistantId, order)
    expect(world.normalizer.value(chat.events)).toMatchSnapshot()
    await login(tool)
    const reply = await chat.answer(true)
    expect(world.normalizer.value(eventsOf(reply.text))).toMatchSnapshot()
  })

  it('reports a refused login', async () => {
    const { assistantId } = await assistantFor('mcp-refused', 'preflight')
    const chat = await startChat(world, assistantId, order)
    const reply = await chat.answer(false)
    expect(world.normalizer.value(eventsOf(reply.text))).toMatchSnapshot()
  })

  it('asks only when the model needs the server, in lazy mode', async () => {
    const { tool, assistantId } = await assistantFor('mcp-lazy', 'lazy')
    const chat = await startChat(world, assistantId, {
      calls: [{ call: 'enable', args: {} }, order],
    })
    expect(world.normalizer.value(chat.request)).toMatchSnapshot()
    await login(tool)
    const reply = await chat.answer(true)
    expect(world.normalizer.value(eventsOf(reply.text))).toMatchSnapshot()

    const denied = await startChat(world, (await assistantFor('mcp-denied', 'lazy')).assistantId, {
      call: 'enable',
      args: {},
    })
    const refusal = await denied.answer(false)
    expect(world.normalizer.value(eventsOf(refusal.text))).toMatchSnapshot()
  })

  it('renews an expired token', async () => {
    const { tool, assistantId } = await assistantFor('mcp-expired', 'preflight')
    expiresIn = 1
    await login(tool)
    expiresIn = 3600
    const chat = await startChat(world, assistantId, order)
    expect(chat.request).toBeUndefined()
    const [renewal] = calls().filter(({ path }) => path === '/token')
    const { refresh_token, ...form } = Object.fromEntries(new URLSearchParams(renewal.body))
    expect(refresh_token).toBe(`refresh-${issued - 1}`)
    expect(world.normalizer.value(form)).toMatchSnapshot()
  })

  it.each([
    ['asks again when the renewal is rejected', 400, true],
    ['does not ask when the login server is down', 503, false],
  ])('%s', async (_name, status, asks) => {
    const { tool, assistantId } = await assistantFor(`mcp-renewal-${status}`, 'preflight')
    expiresIn = 1
    await login(tool)
    refresh = () => json({ error: 'invalid_grant' }, status)
    const chat = await startChat(world, assistantId, order)
    expect(chat.request !== undefined).toBe(asks)
    expect(world.normalizer.value(chat.events)).toMatchSnapshot()
  })
})
