import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { type Client, parseSse } from './harness/client'
import {
  createConversation,
  eventually,
  PNG_DATA_URI,
  uploadFile,
  userMessage,
} from './harness/fixtures'
import { isModelRequest, obedientModel, openAiAnswer } from './harness/model'
import { assistantWithTools, createOpenAiBackend, createTool } from './harness/tools'
import { json, startUpstream, type UpstreamReply, type UpstreamRequest } from './harness/upstream'
import { expectReply, useWorld } from './harness/world'

let respond: (request: UpstreamRequest) => UpstreamReply | Promise<UpstreamReply>
const upstream = await startUpstream((request) => respond(request))
afterAll(() => upstream.close())
beforeEach(() => {
  upstream.requests.length = 0
  respond = obedientModel
})

const world = useWorld({ OPENAI_BASE_URL: `${upstream.origin}/openai/v1` })
let backendId: string
let toolId: string
let assistantId: string

beforeAll(async () => {
  const spec = {
    openapi: '3.0.0',
    info: { title: 'Files', version: '1' },
    servers: [{ url: `${upstream.origin}/service` }],
    paths: {
      '/fetch': {
        get: { operationId: 'fetch', responses: { 200: { description: 'A file' } } },
      },
    },
  }
  backendId = await createOpenAiBackend(world.admin)
  toolId = await createTool(world.admin, 'openapi', { spec: JSON.stringify(spec) }, 'files')
  assistantId = await assistantWithTools(world, backendId, [toolId])
})

const typesOf = (text: string) =>
  (parseSse(text) as { data: any }[]).map(({ data }) => data.part?.type ?? data.type)

/** The answer that never comes to an end. */
const endless = (text: string): UpstreamReply => {
  const { headers, body } = openAiAnswer(text)
  const [started] = String(body).split('event: response.output_item.done')
  return { headers, body: started, ending: 'never' }
}

describe('stopping a run', () => {
  const start = async (id: string, content: string) => {
    const reply = await world.alice.post('/api/chat/runs', userMessage(id, randomUUID(), content))
    expect(reply.status).toBe(201)
    return reply.json().id as string
  }
  const stop = async (id: string, runId: string) => {
    const reply = await world.alice.post(`/api/chat/runs/${runId}/stop`)
    expect(reply.status).toBe(200)
    expect(reply.json().stopRequestedAt).not.toBeNull()
    await eventually(async () => {
      const active = (await world.alice.get(`/api/conversations/${id}/active-run`)).json()
      return active.run ? undefined : true
    })
  }

  it('keeps what the model had written', async () => {
    respond = () => endless('Once upon a time ')
    const id = await createConversation(world.alice, assistantId, 'Stop the model')
    const runId = await start(id, 'Tell me a story')
    const events = `/api/chat/runs/${runId}/events`
    // The events are followed while they happen.
    const following = world.alice.get(events)
    await eventually(async () => {
      const active = (await world.alice.get(`/api/conversations/${id}/active-run`)).json()
      return active.run?.lastEventSequence >= 6 ? true : undefined
    })
    const second = await world.alice.post('/api/chat/runs', userMessage(id, 'second', 'Me too'))
    expectReply(world, second, 409)
    expectReply(world, await world.alice.post('/api/chat', userMessage(id, 'third', 'And me')), 409)
    await stop(id, runId)
    expectReply(world, await following, 200)
    expectReply(world, await world.alice.get(`/api/conversations/${id}/messages`), 200)
    expectReply(world, await world.alice.post(`/api/chat/runs/${runId}/stop`), 200)

    respond = obedientModel
    const next = await world.alice.post('/api/chat', userMessage(id, 'fourth', 'Go on'))
    expect(next.status).toBe(200)
  })

  it('waits for a tool that is running', async () => {
    let release: () => void = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    respond = (request) =>
      isModelRequest(request)
        ? obedientModel(request)
        : released.then(() => json('done'))
    const id = await createConversation(world.alice, assistantId, 'Stop the tool')
    const runId = await start(id, '{"call":"fetch","args":{}}')
    await eventually(async () => upstream.requests.find((request) => !isModelRequest(request)))
    const stopped = await world.alice.post(`/api/chat/runs/${runId}/stop`)
    expect(stopped.json()).toMatchObject({ status: 'running', completedAt: null })
    release()
    await stop(id, runId)
    // The result is not sent to the model any more.
    expect(upstream.requests.filter(isModelRequest)).toHaveLength(1)
    expectReply(world, await world.alice.get(`/api/conversations/${id}/messages`), 200)
  })
})

it('a user who leaves finds the whole answer later', async () => {
  let release: () => void = () => {}
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  const id = await createConversation(world.alice, assistantId, 'Leave')
  respond = () => released.then(() => openAiAnswer('Here it is'))
  const controller = new AbortController()
  const response = await world.alice.fetch('POST', '/api/chat', {
    json: userMessage(id, 'leave-1', 'Take your time'),
    signal: controller.signal,
  })
  expect(response.status).toBe(200)
  controller.abort()
  release()
  const answer = await eventually(async () => {
    const messages = (await world.alice.get(`/api/conversations/${id}/messages`)).json()
    return messages.find(({ role }: any) => role === 'assistant')
  })
  expect(answer.parts).toEqual([{ type: 'text', text: 'Here it is' }])
})

/** The two ways to ask an assistant. */
const ways = [
  {
    name: 'chat',
    ask: async (user: Client, id: string | undefined, assistant: string, files: string[] = []) => {
      const chat = id ?? (await createConversation(user, assistant))
      const attachments = files.map((file) => ({
        id: file,
        name: 'dot.png',
        mimetype: 'image/png',
        size: 1,
      }))
      return user.post('/api/chat', userMessage(chat, randomUUID(), 'Hello', { attachments }))
    },
  },
  {
    name: 'responses API',
    ask: async (user: Client, _id: string | undefined, assistant: string, files: string[] = []) =>
      user.post('/api/v1/responses', { assistant, content: 'Hello', attachments: files }),
  },
]

describe.each(ways)('$name', ({ ask, name }) => {
  it('refuses an assistant that is no longer shared', async () => {
    const mine = await assistantWithTools(world, backendId, [])
    const id = await createConversation(world.bob, mine)
    expect((await ask(world.bob, id, mine)).status).toBe(200)
    await world.alice.post(`/api/assistants/${mine}/sharing`, [])
    expectReply(world, await ask(world.bob, id, mine), 403)
  })

  it('refuses a deleted assistant', async () => {
    const mine = await assistantWithTools(world, backendId, [])
    const id = await createConversation(world.alice, mine)
    expect((await world.alice.delete(`/api/assistants/${mine}`)).status).toBe(204)
    const reply = await ask(world.alice, id, mine)
    expect(reply.status).toBeGreaterThanOrEqual(400)
    expectReply(world, reply, reply.status)
  })

  it('refuses the files of another user', async () => {
    const png = Buffer.from(PNG_DATA_URI.split(',')[1], 'base64')
    const file = await uploadFile(world.bob, 'dot.png', 'image/png', png)
    expectReply(world, await ask(world.alice, undefined, assistantId, [file]), 403)
    expect(upstream.requests).toEqual([])
  })

  it('uses the key of the user when the administrator asks for one', async () => {
    const reply = await world.admin.post('/api/backends', {
      providerType: 'openai',
      name: 'Bring your own key',
      apiKey: 'user_provided',
    })
    const backend = reply.json().id
    const mine = await assistantWithTools(world, backend, [])
    const missing = await ask(world.alice, undefined, mine)
    expectReply(world, missing, missing.status)
    expect(upstream.requests).toEqual([])

    const secret = { context: backend, type: 'backend-credentials', label: 'Mine', value: 'my-key' }
    expect((await world.alice.post('/api/me/secrets', secret)).status).toBe(201)
    expect((await ask(world.alice, undefined, mine)).status).toBe(200)
    expect(upstream.requests[0].headers.authorization).toBe('Bearer my-key')

    // As after a change of the key that encrypts the secrets.
    await world.backend.database.change('update "UserSecret" set value = ? where context = ?', 'x', backend)
    const unreadable = await ask(world.alice, undefined, mine)
    expectReply(world, unreadable, unreadable.status)
  })

  it('reports an assistant whose model no longer exists', async () => {
    const mine = await assistantWithTools(world, backendId, [])
    await world.backend.database.change(
      'update "AssistantVersion" set model = ? where "assistantId" = ?',
      'retired-model',
      mine
    )
    const reply = await ask(world.alice, undefined, mine)
    expectReply(world, reply, reply.status)
    if (name === 'chat') expect(typesOf(reply.text)).toContain('error')
  })
})

describe('the responses API', () => {
  const ask = (body: Record<string, unknown>, user = world.alice) =>
    user.post('/api/v1/responses', body)

  it('returns the files of the tools', async () => {
    const png = Buffer.from(PNG_DATA_URI.split(',')[1], 'base64')
    for (const [name, type, content] of [
      ['image', 'image/png', png],
      ['document', 'application/pdf', '%PDF-1.4'],
    ] as const) {
      respond = (request) => {
        if (isModelRequest(request)) return obedientModel(request)
        const disposition = `attachment; filename="file.${name}"`
        return { headers: { 'content-type': type, 'content-disposition': disposition }, body: content }
      }
      const reply = await ask({ assistant: assistantId, content: '{"call":"fetch","args":{}}' })
      expectReply(world, reply, 200)
    }
  })

  it('refuses an unknown starting point', async () => {
    expectReply(world, await ask({ assistant: 'unknown', content: 'Hello' }), 400)
    expectReply(world, await ask({ previous_response: 'unknown', content: 'Hello' }), 400)
    expectReply(world, await ask({ content: 'Hello' }), 400)
  })

  it('refuses the conversation of another user', async () => {
    const first = await ask({ assistant: assistantId, content: 'Hello' })
    const next = { previous_response: first.json().id, content: 'And?' }
    expectReply(world, await ask(next, world.bob), 403)
  })

  it('reports a failure of the model', async () => {
    respond = () => json({ error: { message: 'bad request', type: 'invalid' } }, 400)
    const reply = await ask({ assistant: assistantId, content: 'Hello' })
    expectReply(world, reply, reply.status)
  })
})

describe('starting a run', () => {
  const start = (message: Record<string, unknown>) => world.alice.post('/api/chat/runs', message)

  it('needs a conversation', async () => {
    expectReply(world, await start(userMessage('unknown', 'lost', 'Hello')), 400)
  })

  it('needs a message of the user', async () => {
    const id = await createConversation(world.alice, assistantId)
    const forged = { role: 'assistant', parts: [{ type: 'text', text: 'I said so' }] }
    const reply = await start(userMessage(id, 'forged', '', forged))
    expectReply(world, reply, 400)
  })

  it('needs a request to answer to', async () => {
    const id = await createConversation(world.alice, assistantId)
    await world.alice.post('/api/chat', userMessage(id, 'plain', 'Hello'))
    const response = { role: 'user-response', allow: true, parent: 'plain' }
    expectReply(world, await start(userMessage(id, 'eager', '', response)), 400)
  })

  it('needs an identifier that is free', async () => {
    const id = await createConversation(world.alice, assistantId)
    await world.alice.post('/api/chat', userMessage(id, 'taken', 'Hello'))
    const reply = await start(userMessage(id, 'taken', 'Hello again'))
    expect(reply.status).toBeGreaterThanOrEqual(400)
    expectReply(world, reply, reply.status)
  })
})
