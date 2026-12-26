import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { streamedText } from './harness/client'
import {
  createConversation,
  createMockBackend,
  eventually,
  PNG_DATA_URI,
  publishAssistant,
  userMessage,
} from './harness/fixtures'
import { expectReply, useWorld } from './harness/world'

const world = useWorld()
const PROTOCOL = 'logicle-satellite-v1'
const open: WebSocket[] = []

afterEach(() => {
  for (const socket of open.splice(0)) socket.terminate()
})

const connect = (token?: string, protocol: string | undefined = PROTOCOL) => {
  const url = `${world.backend.origin.replace('http', 'ws')}/api/rpc`
  const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {}
  const socket = new WebSocket(url, protocol ? [protocol] : [], { headers })
  open.push(socket)
  const messages: any[] = []
  const closed = new Promise<number | string>((resolve) => {
    socket.on('close', (code) => resolve(code))
    socket.on('error', (error) => resolve(error.message))
  })
  socket.on('message', (data) => messages.push(JSON.parse(String(data))))
  return {
    socket,
    messages,
    closed,
    opened: new Promise<void>((resolve) => socket.once('open', () => resolve())),
    received: (type: string) =>
      eventually(async () => messages.find((message) => message.type === type), 5_000),
  }
}

const echoTool = {
  name: 'echo',
  description: 'Echo input back',
  inputSchema: {
    type: 'object',
    properties: { input: { type: 'string' } },
    required: ['input'],
    additionalProperties: false,
  },
}

const createSatellite = async (name: string) => {
  const reply = await world.alice.post('/api/me/satellites', { name })
  const satellite = reply.json()
  world.normalizer.alias(satellite.secret, 'secret')
  return { reply, satellite, token: `${satellite.id}.${satellite.secret}` }
}

describe('satellite management', () => {
  it('covers the whole lifecycle', async () => {
    const { reply, satellite } = await createSatellite('Laptop')
    expectReply(world, reply, 201)
    const url = `/api/me/satellites/${satellite.id}`
    expectReply(world, await world.alice.get('/api/me/satellites'), 200)
    expectReply(world, await world.alice.get(url), 200)
    const foreign = await world.bob.get(url)
    expect(foreign.status).toBeGreaterThanOrEqual(400)
    expectReply(world, foreign, foreign.status)
    expectReply(world, await world.alice.patch(url, { name: 'Desktop' }), 200)
    const regenerated = await world.alice.post(`${url}/regenerate-secret`)
    const { secret } = regenerated.json()
    expect(secret).not.toBe(satellite.secret)
    world.normalizer.alias(secret, 'new-secret')
    expectReply(world, regenerated, regenerated.status)
    expect(regenerated.status).toBeLessThan(300)
    expectReply(world, await world.alice.delete(url), 204)
    expectReply(world, await world.alice.get(url), 404)
  })

  it('is available to administrators', async () => {
    const { satellite } = await createSatellite('Managed')
    const url = `/api/satellites/${satellite.id}`
    expectReply(world, await world.admin.get('/api/satellites'), 200)
    expectReply(world, await world.admin.get(url), 200)
    const updated = await world.admin.patch(url, { name: 'Renamed' })
    expectReply(world, updated, updated.status)
    expect(updated.status).toBeLessThan(300)
    expectReply(world, await world.admin.delete(url), 204)
  })
})

describe('satellite protocol', () => {
  it('refuses other subprotocols', async () => {
    expect(await connect('a.b', 'something-else').closed).toMatchSnapshot()
  })

  it.each([
    ['no credentials', undefined],
    ['an unknown credential', 'unknown.secret'],
  ])('closes connections with %s', async (_name, token) => {
    const connection = connect(token)
    void connection.opened.then(() =>
      connection.socket.send(JSON.stringify({ type: 'register', name: 'Intruder', tools: [] }))
    )
    expect(await connection.closed).toMatchSnapshot()
    expect(connection.messages.filter(({ type }) => type === 'registered')).toEqual([])
  })

  it('registers, announces itself and serves tool calls', async () => {
    const { satellite, token } = await createSatellite('Worker')
    const controller = new AbortController()
    // A server may hold back the headers until the first event, so nothing waits here.
    const pendingFeed = world.alice.fetch('GET', '/api/me/satellites/events', {
      signal: controller.signal,
    })
    const connection = connect(token)
    await connection.opened
    const { id, name } = satellite
    // The feed has no "ready" signal; give the server time to subscribe it.
    await new Promise((resolve) => setTimeout(resolve, 300))
    connection.socket.send(
      JSON.stringify({ type: 'register', satelliteId: id, name, tools: [echoTool] })
    )
    expect(world.normalizer.value(await connection.received('registered'))).toMatchSnapshot()
    const feed = await pendingFeed
    expect(feed.status).toBe(200)
    expect(feed.headers.get('content-type')).toBe('text/event-stream')
    const reader = (feed.body as ReadableStream<Uint8Array>).getReader()
    const announced = new TextDecoder().decode((await reader.read()).value)
    const event = JSON.parse(announced.replace(/^data: /, ''))
    expect(world.normalizer.value(event)).toMatchSnapshot()
    controller.abort()
    expectReply(world, await world.alice.get('/api/me/satellites/connected'), 200)

    connection.socket.on('message', (data) => {
      const call = JSON.parse(String(data))
      if (call.type !== 'tool-call') return
      const content = [{ type: 'text', text: 'satellite says hi' }]
      connection.socket.send(JSON.stringify({ type: 'tool-result', id: call.id, content }))
    })
    const backendId = await createMockBackend(world.admin)
    const assistantId = await publishAssistant(world.alice, backendId, { satellites: [id] })
    const conversationId = await createConversation(world.alice, assistantId)
    const message = userMessage(conversationId, 'satellite-1', 'Go')
    const reply = await world.alice.post('/api/chat', message)
    expect(streamedText(reply.text)).toBe('Echo: Go [tool result: satellite says hi]')
    expect(world.normalizer.value(await connection.received('tool-call'))).toMatchSnapshot()

    connection.socket.close()
    await connection.closed
    await eventually(async () => {
      const connected = await world.alice.get('/api/me/satellites/connected')
      return connected.text.includes(id) ? undefined : true
    })
  })
  const register = async (token: string, message: Record<string, unknown> = {}) => {
    const connection = connect(token)
    await connection.opened
    connection.socket.send(JSON.stringify({ type: 'register', name: 'X', tools: [echoTool], ...message }))
    return connection
  }

  it('refuses a satellite that is not its own', async () => {
    const mine = await createSatellite('Mine')
    const other = await createSatellite('Other')
    const connection = await register(mine.token, { satelliteId: other.satellite.id })
    expect(await connection.closed).toBe(1008)
  })

  it('refuses a second connection', async () => {
    const { token } = await createSatellite('Single')
    const first = await register(token)
    await first.received('registered')
    const second = await register(token)
    expect(await second.closed).toBe(1008)
    expect(first.socket.readyState).toBe(WebSocket.OPEN)
  })

  it('accepts an API key', async () => {
    const createKey = async (scope: string[] | null) => {
      const request = { description: 'satellite', expiresAt: null, scope }
      const reply = await world.alice.post('/api/me/apikeys', request)
      const { id, key } = reply.json()
      return key.includes('.') ? key : `${id}.${key}`
    }
    const forbidden = await register(await createKey(['chat:read']))
    expect(await forbidden.closed).toBe(1008)
    const limited = await register(await createKey(['satellite:connect']))
    await limited.received('registered')

    const key = await createKey(null)
    const temporary = await register(key)
    expect((await temporary.received('registered')).satelliteId).toMatch(/^ephemeral_/)

    const { satellite } = await createSatellite('By key')
    const registered = await register(key, { satelliteId: satellite.id })
    expect((await registered.received('registered')).name).toBe('By key')

    const unknown = await register(key, { satelliteId: 'unknown' })
    expect(await unknown.closed).toBe(1008)
  })
})

describe('calls to a satellite', () => {
  let backendId: string
  const ask = async (assistantId: string) => {
    const conversationId = await createConversation(world.alice, assistantId)
    const message = userMessage(conversationId, `call-${conversationId}`, 'Go')
    const reply = await world.alice.post('/api/chat', message)
    expect(reply.status).toBe(200)
    const messages = (await world.alice.get(`/api/conversations/${conversationId}/messages`)).json()
    return world.normalizer.value(messages.slice(1).map(({ role, parts }: any) => ({ role, parts })))
  }

  /** A connected satellite, and an assistant that uses it. */
  const prepare = async (name: string, onCall: (socket: WebSocket, call: any) => void) => {
    backendId ??= await createMockBackend(world.admin)
    const { satellite, token } = await createSatellite(name)
    const assistantId = await publishAssistant(world.alice, backendId, { satellites: [satellite.id] })
    const connection = connect(token)
    await connection.opened
    connection.socket.on('message', (data) => {
      const call = JSON.parse(String(data))
      if (call.type === 'tool-call') onCall(connection.socket, call)
    })
    connection.socket.send(JSON.stringify({ type: 'register', name, tools: [echoTool] }))
    await connection.received('registered')
    return { connection, assistantId }
  }

  it('return every kind of content', async () => {
    const png = PNG_DATA_URI.split(',')[1]
    const { assistantId } = await prepare('Contents', (socket, { id }) =>
      socket.send(
        JSON.stringify({
          type: 'tool-result',
          id,
          structuredContent: { total: 5 },
          content: [
            { type: 'text', text: 'some text' },
            { type: 'image', mimeType: 'image/png', data: png },
            { type: 'resource', resource: { uri: 'dot.png', mimeType: 'image/png', blob: png } },
            { type: 'resource', resource: { uri: 'a', text: 'a resource' } },
            { type: 'audio', mimeType: 'audio/wav', data: 'UklGRg==' },
          ],
        })
      )
    )
    expect(await ask(assistantId)).toMatchSnapshot()
  })

  it('survive messages it does not understand, and new tools', async () => {
    const { connection, assistantId } = await prepare('Noisy', (socket, { id, method }) => {
      const content = [{ type: 'text', text: `called ${method}` }]
      socket.send(JSON.stringify({ type: 'tool-result', id, content }))
    })
    const tools = [{ ...echoTool, name: 'renamed' }]
    for (const noise of [
      'not json',
      '{"type":"dance"}',
      '{"type":"tool-result","id":"999"}',
      // Registering again replaces the tools, without an answer.
      JSON.stringify({ type: 'register', name: 'X', tools }),
    ]) {
      connection.socket.send(noise)
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(await ask(assistantId)).toMatchSnapshot()
  })

  it('fail when it disconnects', async () => {
    const { assistantId } = await prepare('Gone', (socket) => socket.terminate())
    expect(await ask(assistantId)).toMatchSnapshot()
  })

  it('are not made while it is offline', async () => {
    const { connection, assistantId } = await prepare('Offline', () => {})
    connection.socket.close()
    await connection.closed
    await eventually(async () => {
      const connected = await world.alice.get('/api/me/satellites/connected')
      return connected.text.includes('Offline') ? undefined : true
    })
    expect(await ask(assistantId)).toMatchSnapshot()
  })
})
