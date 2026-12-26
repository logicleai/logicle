import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { parseSse } from './harness/client'
import {
  createConversation,
  createMockBackend,
  publishAssistant,
  uploadFile,
  userMessage,
} from './harness/fixtures'
import { openAiAnswer } from './harness/model'
import { assistantWithTools, createOpenAiBackend } from './harness/tools'
import {
  describeUpstream,
  json,
  startUpstream,
  type UpstreamReply,
  type UpstreamRequest,
} from './harness/upstream'
import { useWorld } from './harness/world'

/** The titles given to new conversations: by a model, or failing that from their own words. */
const isTitleRequest = ({ body }: UpstreamRequest) =>
  JSON.stringify(body).includes('Reply with a title')

let title: () => UpstreamReply
const upstream = await startUpstream((request) =>
  isTitleRequest(request) ? title() : openAiAnswer('It is sunny in Rome today.')
)
afterAll(() => upstream.close())
beforeEach(() => {
  upstream.requests.length = 0
  title = () => openAiAnswer('Roman Weather')
})

const environment = {
  OPENAI_BASE_URL: `${upstream.origin}/openai/v1`,
  ENABLE_CHAT_AUTOSUMMARY: '1',
}

describe.each([
  // A cheap model of the best provider writes the titles, whatever the chat uses.
  ['by the cheapest model', environment],
  ['by the model of the chat', { ...environment, CHAT_AUTOSUMMARY_USE_CHAT_BACKEND: '1' }],
])('titles written %s', (_name, env: Record<string, string>) => {
  const world = useWorld(env)
  let assistantId: string
  beforeAll(async () => {
    const backendId = await createOpenAiBackend(world.admin)
    assistantId = await assistantWithTools(world, backendId, [], { model: 'gpt-4.1' })
  })

  const ask = async (id: string, content: string, overrides: Record<string, unknown> = {}) => {
    const conversation = await createConversation(world.alice, assistantId, '')
    const message = userMessage(conversation, id, content, overrides)
    const headers = { 'accept-language': 'it-IT,it;q=0.9' }
    const reply = await world.alice.post('/api/chat', message, { headers })
    expect(reply.status).toBe(200)
    const events = (parseSse(reply.text) as { data: any }[]).map(({ data }) => data)
    const { name } = (await world.alice.get(`/api/conversations/${conversation}`)).json()
    return { conversation, name, summaries: events.filter(({ type }) => type === 'summary') }
  }

  it('name the conversation after its first answer only', async () => {
    const { conversation, name, summaries } = await ask('title-1', 'How is the weather in Rome?')
    expect(name).toBe('Roman Weather')
    expect(summaries).toEqual([{ type: 'summary', summary: 'Roman Weather' }])
    const requests = upstream.requests.filter(isTitleRequest)
    expect(await describeUpstream(requests, world.normalizer)).toMatchSnapshot()

    const messages = (await world.alice.get(`/api/conversations/${conversation}/messages`)).json()
    const parent = messages.find(({ role }: any) => role === 'assistant').id
    title = () => openAiAnswer('Another title')
    await world.alice.post('/api/chat', userMessage(conversation, 'title-2', 'And?', { parent }))
    expect((await world.alice.get(`/api/conversations/${conversation}`)).json().name).toBe(name)
  })

  it('are cut to one line of 128 characters', async () => {
    title = () => openAiAnswer(`  ${'long '.repeat(40)}\nsecond line`)
    const { name } = await ask('long', 'Hello')
    expect(name).toBe(`${'long '.repeat(40).slice(0, 128)}...`)
  })

  it('are written from the beginning of a long conversation', async () => {
    await ask('huge', 'word '.repeat(1000))
    const [request] = upstream.requests.filter(isTitleRequest)
    expect(JSON.stringify(request.body).length).toBeLessThan(2500)
    expect(JSON.stringify(request.body)).toContain('…')
  })

  it.each([
    ['fails', () => json({ error: { message: 'down', type: 'server' } }, 400)],
    ['is silent', () => openAiAnswer(' ')],
  ])('repeat the question when the model %s', async (reason, answer) => {
    title = answer
    const { name } = await ask(`question-${reason}`, 'How is the weather in Rome?\nThanks')
    expect(name).toBe('How is the weather in Rome?')
  })

  it('fall back on the name of an attachment', async () => {
    title = () => json({ error: { message: 'down', type: 'server' } }, 400)
    const id = await uploadFile(world.alice, 'forecast.txt', 'text/plain', 'sunny')
    const attachments = [{ id, name: 'forecast.txt', mimetype: 'text/plain', size: 5 }]
    expect((await ask('attachment', '', { attachments })).name).toBe('forecast.txt')
  })

  it('are given to conversations of the responses API', async () => {
    const reply = await world.alice.post('/api/v1/responses', { assistant: assistantId, content: 'Hi' })
    expect(reply.status).toBe(200)
    const { conversations } = (await world.alice.get('/api/conversations')).json()
    expect(conversations[0].name).toBe('Roman Weather')
  })
})

describe('without a provider that can write titles', () => {
  const world = useWorld(environment)

  it('the chat model does', async () => {
    const assistantId = await publishAssistant(world.alice, await createMockBackend(world.admin))
    const id = await createConversation(world.alice, assistantId, '')
    await world.alice.post('/api/chat', userMessage(id, 'mock-title', 'Hello'))
    const { name } = (await world.alice.get(`/api/conversations/${id}`)).json()
    expect(world.normalizer.text(name)).toMatchSnapshot()
  })
})
