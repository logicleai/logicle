import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createConversation, publishAssistant, uploadFile, userMessage } from './harness/fixtures'
import {
  isModelRequest,
  obedientModel,
  openAiAnswer,
  openAiText,
} from './harness/model'
import { describeUpstream, json, startUpstream } from './harness/upstream'
import { expectRows, useWorld } from './harness/world'

/** Distinct sentences, so that a search can find exactly one of them. */
const prose = (topic: string, sentences: number) =>
  Array.from({ length: sentences }, (_, n) => `The ${topic} of shelf ${n} costs ${n * 7} euro.`)
    .map((sentence, n) => (n % 10 === 9 ? `${sentence}\n\n` : `${sentence} `))
    .join('')
    .trim()

const LONG_ANSWER = 'Tell me everything about lamps'

const upstream = await startUpstream((request) => {
  if (!isModelRequest(request)) {
    return json({ results: [{ id: 'r', title: 'R', url: 'r', summary: prose('search', 90) }] })
  }
  if (!request.body.stream) return openAiText('Title')
  const asked = JSON.stringify(request.body.input.at(-1))
  return asked.includes(LONG_ANSWER) ? openAiAnswer(prose('lamp', 90)) : obedientModel(request)
})
afterAll(() => upstream.close())

const environment = { OPENAI_BASE_URL: `${upstream.origin}/openai/v1` }
/** Conversations are never compressed below this size, whatever the assistant says. */
const world = useWorld({ ...environment, CHAT_CONTEXT_COMPRESSION_TRIGGER_TOKENS: '500' })
const defaults = useWorld(environment)

const connect = async (target: typeof world) => {
  const reply = await target.admin.post('/api/backends', {
    providerType: 'openai',
    name: 'OpenAI',
    apiKey: 'openai-key',
  })
  if (reply.status !== 201) throw new Error(reply.text)
  return reply.json().id as string
}

let backendId: string
let searchTool: string

beforeAll(async () => {
  backendId = await connect(world)
  const reply = await world.admin.post('/api/tools', {
    type: 'websearch',
    name: 'Search',
    description: 'Search',
    configuration: { apiKey: 'exa-key', apiUrl: `${upstream.origin}/exa` },
    tags: [],
    icon: null,
    sharing: { type: 'public' },
    promptFragment: '',
  })
  if (reply.status !== 201) throw new Error(reply.text)
  searchTool = reply.json().id
})

type Compression = Record<string, unknown> | null

const assistantWith = (contextCompression: Compression, tools: string[] = []) =>
  publishAssistant(world.alice, backendId, {
    name: 'Compressed',
    model: 'gpt-4o',
    tokenLimit: 100_000,
    contextCompression,
    tools,
  })

interface Turn {
  content: string
  attachments?: { id: string; name: string; mimetype: string; size: number }[]
}

/** Plays the turns of a conversation and returns what the model received for the last one. */
const converse = async (assistantId: string, turns: Turn[], on = world) => {
  const conversationId = await createConversation(on.alice, assistantId)
  const messages = async () =>
    (await on.alice.get(`/api/conversations/${conversationId}/messages`)).json() as { id: string }[]
  let parent: string | null = null
  for (const [index, { content, attachments = [] }] of turns.entries()) {
    upstream.requests.length = 0
    const message = userMessage(conversationId, randomUUID(), content, {
      parent,
      attachments,
      sentAt: new Date(Date.now() - 60_000 + index * 1_000).toISOString(),
    })
    const reply = await on.alice.post('/api/chat', message)
    if (reply.status !== 200) throw new Error(reply.text)
    const parents = new Set((await messages()).map((item: any) => item.parent))
    parent = (await messages()).find(({ id }) => !parents.has(id))?.id ?? null
  }
  const requests = upstream.requests.filter(
    (request) => isModelRequest(request) && request.body.stream
  )
  return { conversationId, requests, messages: await messages() }
}

const isSummarized = (body: any) => JSON.stringify(body.input).includes('EXACT CONTENT OMITTED')
const canRetrieve = (body: any) => JSON.stringify(body.tools ?? []).includes('context-retrieve')

const expectPrompt = (request: { body: any }, summarized: boolean) => {
  const { body } = request
  expect(isSummarized(body)).toBe(summarized)
  // The means to recover the originals are offered only when something is missing.
  expect(canRetrieve(body)).toBe(summarized)
  expect(world.normalizer.value(body.input)).toMatchSnapshot()
}

const attachText = async (name: string, text: string) => {
  const id = await uploadFile(world.alice, name, 'text/plain', text)
  world.normalizer.alias(id, `file ${name}`)
  return { id, name, mimetype: 'text/plain', size: text.length }
}

describe('what is compressed', () => {
  it('nothing, unless the assistant asks for it', async () => {
    const attachments = [await attachText('plain.txt', prose('chair', 90))]
    const { requests } = await converse(await assistantWith(null), [
      { content: 'Read this', attachments },
      { content: 'And now?' },
    ])
    expectPrompt(requests[0], false)
  })

  it('old attachments', async () => {
    const attachments = [await attachText('chairs.txt', prose('chair', 90))]
    const { requests, conversationId } = await converse(
      await assistantWith({ preset: 'conservative' }),
      [{ content: 'Read this', attachments }, { content: 'And now?' }]
    )
    expect(isSummarized(requests[0].body)).toBe(true)
    expect(await describeUpstream(requests, world.normalizer)).toMatchSnapshot()
    await expectRows(
      world,
      `select c.* from "CompressedMessage" c join "Message" m on m.id = c."sourceMessageId"
        where m."conversationId" = ?`,
      conversationId
    )
  })

  it('not the attachments of the current turn', async () => {
    const attachments = [await attachText('now.txt', prose('chair', 90))]
    const { requests } = await converse(await assistantWith({ preset: 'aggressive' }), [
      { content: 'Read this', attachments },
    ])
    expectPrompt(requests[0], false)
  })

  it.each([
    ['conservative', false],
    ['aggressive', true],
  ])('long requests with the %s preset: %#', async (preset, summarized) => {
    const { requests } = await converse(await assistantWith({ preset }), [
      { content: prose('table', 90) },
      { content: 'And now?' },
    ])
    expectPrompt(requests[0], summarized)
  })

  it('long answers', async () => {
    const { requests } = await converse(await assistantWith({ preset: 'conservative' }), [
      { content: LONG_ANSWER },
      { content: 'And now?' },
    ])
    expectPrompt(requests[0], true)
  })

  it('long results and arguments of tools', async () => {
    const call = { call: 'WebSearch', args: { query: 'long query '.repeat(30) } }
    const { requests } = await converse(
      await assistantWith({ preset: 'conservative' }, [searchTool]),
      [{ content: JSON.stringify(call) }, { content: 'And now?' }]
    )
    expectPrompt(requests[0], true)
    const calls = requests[0].body.input.filter(({ type }: any) => type === 'function_call')
    expect(calls[0].arguments).toContain('redacted')
  })

  it('not the recent turns the assistant wants to keep', async () => {
    const { requests } = await converse(
      await assistantWith({ preset: 'aggressive', keepRecentTurns: 1 }),
      [{ content: prose('table', 90) }, { content: prose('sofa', 90) }, { content: 'And now?' }]
    )
    expectPrompt(requests[0], true)
    const text = JSON.stringify(requests[0].body.input)
    expect(text).toContain('The sofa of shelf 80')
    expect(text).not.toContain('The table of shelf 80')
  })

  it('nothing when it would save too little', async () => {
    const { requests } = await converse(await assistantWith({ preset: 'aggressive' }), [
      { content: `${prose('table', 40)}` },
      { content: 'And now?' },
    ])
    expectPrompt(requests[0], false)
  })

  it('nothing below the size chosen by the assistant', async () => {
    const { requests } = await converse(
      await assistantWith({ preset: 'aggressive', triggerAtTokens: 90_000 }),
      [{ content: prose('table', 90) }, { content: 'And now?' }]
    )
    expect(isSummarized(requests[0].body)).toBe(false)
  })

  it('nothing when the user asks for another format', async () => {
    const compression = { preset: 'aggressive', retrievalMode: 'prefetch' }
    const { requests } = await converse(await assistantWith(compression), [
      { content: prose('table', 90) },
      { content: 'Riscrivi la risposta come tabella' },
    ])
    expectPrompt(requests[0], false)
  })

  it('nothing below the default size, even if the assistant asks for less', async () => {
    const assistantId = await publishAssistant(defaults.alice, await connect(defaults), {
      model: 'gpt-4o',
      tokenLimit: 100_000,
      contextCompression: { preset: 'aggressive', triggerAtTokens: 1 },
    })
    const sizes = [90, 900].map((sentences) => [
      { content: prose('table', sentences) },
      { content: 'And now?' },
    ])
    const small = await converse(assistantId, sizes[0], defaults)
    expect(isSummarized(small.requests[0].body)).toBe(false)
    const large = await converse(assistantId, sizes[1], defaults)
    expect(isSummarized(large.requests[0].body)).toBe(true)
  })
})

describe('what the model can still read', () => {
  it('receives the relevant passages when they are fetched in advance', async () => {
    const attachments = [await attachText('stools.txt', prose('stool', 90))]
    const { requests } = await converse(
      await assistantWith({ preset: 'aggressive', retrievalMode: 'prefetch' }),
      [
        { content: 'Read this', attachments },
        { content: prose('table', 90) },
        { content: 'How much is the stool of shelf 77?' },
      ]
    )
    expectPrompt(requests[0], true)
    expect(JSON.stringify(requests[0].body.input)).toContain('The stool of shelf 77 costs 539 euro')
  })

  it('is told what an attachment without text answers to', async () => {
    const { requests } = await converse(await assistantWith({ preset: 'aggressive' }), [
      { content: prose('table', 90) },
      { content: 'Which form do you need?' },
      { content: '', attachments: [await attachText('form.txt', 'Form 12')] },
    ])
    expectPrompt(requests[0], true)
    expect(JSON.stringify(requests[0].body.input)).toContain('CONVERSATION CONTINUATION')
  })

  it('searches and reads the originals', async () => {
    const attachments = [await attachText('beds.txt', prose('bed', 90))]
    const hidden = await uploadFile(world.bob, 'bob.txt', 'text/plain', 'The secret of Bob')
    world.normalizer.alias(hidden, 'file of Bob')
    const assistantId = await assistantWith({ preset: 'aggressive' })
    const tool = (name: string, args: unknown) => ({ call: `retrieve__${name}`, args })
    // Ids are known only after the first turn, so the request is written afterwards.
    const conversationId = await createConversation(world.alice, assistantId)
    const first = randomUUID()
    const start = await world.alice.post(
      '/api/chat',
      userMessage(conversationId, first, prose('wardrobe', 90), {
        attachments,
        sentAt: new Date(Date.now() - 30_000).toISOString(),
      })
    )
    expect(start.status, start.text).toBe(200)
    const url = `/api/conversations/${conversationId}/messages`
    const answer = (await world.alice.get(url)).json().find((item: any) => item.parent === first)
    const calls = [
      tool('search', { query: 'wardrobe shelf 42' }),
      tool('search', { query: 'wardrobe shelf 42', id: first }),
      tool('search', { query: 'bed shelf 42', id: attachments[0].id }),
      tool('search', { query: 'elephant' }),
      tool('search', { query: 'elephant', id: first }),
      tool('search', { query: 'secret', id: hidden }),
      tool('search', { query: '  ' }),
      tool('get_file', { id: attachments[0].id }),
      tool('get_file', { id: hidden }),
      tool('get_file', { id: 'missing' }),
      tool('get_message', { id: answer.id }),
      tool('get_message', { id: 'missing' }),
    ]
    upstream.requests.length = 0
    const content = JSON.stringify({ calls })
    const reply = await world.alice.post(
      '/api/chat',
      userMessage(conversationId, randomUUID(), content, { parent: answer.id })
    )
    expect(reply.status, reply.text).toBe(200)
    const outputs = upstream.requests
      .filter(isModelRequest)
      .at(-1)
      ?.body.input.filter(({ type }: any) => type === 'function_call_output')
      .map(({ output }: any) => output)
    expect(JSON.stringify(outputs)).not.toContain('secret of Bob')
    expect(world.normalizer.value(outputs)).toMatchSnapshot()
  })
})
