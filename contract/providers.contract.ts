import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { streamedText } from './harness/client'
import { createConversation, publishAssistant, userMessage } from './harness/fixtures'
import { eventStream, startUpstream, type UpstreamRequest } from './harness/upstream'
import { expectReply, expectRows, useWorld } from './harness/world'

type Script = { status?: number; headers?: Record<string, string>; body: string }

const openAiAnswer = (text: string): Script => {
  const item = { type: 'message', id: 'msg_1', role: 'assistant' }
  const response = {
    id: 'resp_1',
    object: 'response',
    created_at: 1767225600,
    model: 'upstream-model',
    status: 'completed',
    output: [],
  }
  return eventStream(
    [
      { type: 'response.created', response: { ...response, status: 'in_progress' } },
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { ...item, status: 'in_progress', content: [] },
      },
      {
        type: 'response.output_text.delta',
        item_id: 'msg_1',
        output_index: 0,
        content_index: 0,
        delta: text,
      },
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: {
          ...item,
          status: 'completed',
          content: [{ type: 'output_text', text, annotations: [] }],
        },
      },
      {
        type: 'response.completed',
        response: {
          ...response,
          usage: {
            input_tokens: 11,
            input_tokens_details: { cached_tokens: 4 },
            output_tokens: 7,
            output_tokens_details: { reasoning_tokens: 0 },
            total_tokens: 18,
          },
        },
      },
    ].map((data) => ({ event: data.type, data }))
  )
}

const anthropicAnswer = (text: string): Script =>
  eventStream(
    [
      {
        type: 'message_start',
        message: {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'upstream-model',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 11, output_tokens: 1 },
        },
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 7 },
      },
      { type: 'message_stop' },
    ].map((data) => ({ event: data.type, data }))
  )

const geminiAnswer = (text: string): Script =>
  eventStream([
    {
      data: {
        candidates: [
          { content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP', index: 0 },
        ],
        usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 7, totalTokenCount: 18 },
      },
    },
  ])

const chatCompletionAnswer = (text: string): Script => {
  const chunk = { id: 'chat_1', object: 'chat.completion.chunk', created: 1, model: 'upstream' }
  return eventStream([
    { data: { ...chunk, choices: [{ index: 0, delta: { role: 'assistant', content: text } }] } },
    {
      data: {
        ...chunk,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
      },
    },
    { data: '[DONE]' },
  ])
}

const answerFor = (request: UpstreamRequest, text: string): Script => {
  if (request.path.includes('/responses')) return openAiAnswer(text)
  if (request.path.includes('/messages')) return anthropicAnswer(text)
  if (request.path.includes('GenerateContent')) return geminiAnswer(text)
  return chatCompletionAnswer(text)
}

let respond: (request: UpstreamRequest) => Script
const upstream = await startUpstream((request) => respond(request))
afterAll(() => upstream.close())

const world = useWorld({
  OPENAI_BASE_URL: `${upstream.origin}/openai/v1`,
  ANTHROPIC_BASE_URL: `${upstream.origin}/anthropic/v1`,
})

/** Credentials and semantics matter to a provider. SDK fingerprints do not. */
const RELEVANT_HEADERS = [
  'accept',
  'anthropic-beta',
  'anthropic-version',
  'authorization',
  'content-type',
  'x-api-key',
  'x-goog-api-key',
  'x-litellm-customer-id',
]

const describeUpstream = (requests: UpstreamRequest[]) =>
  requests.map(({ method, path, headers, body }) => ({
    method,
    path,
    headers: Object.fromEntries(
      RELEVANT_HEADERS.filter((name) => headers[name] !== undefined).map((name) => [
        name,
        world.normalizer.text(String(headers[name])),
      ])
    ),
    body: world.normalizer.value(body),
  }))

const cases = [
  { name: 'openai', provider: 'openai', model: 'gpt-4o' },
  { name: 'openai reasoning', provider: 'openai', model: 'o3', reasoning: 'high' },
  { name: 'anthropic', provider: 'anthropic', model: 'claude-sonnet-4-5' },
  { name: 'anthropic reasoning', provider: 'anthropic', model: 'claude-opus-4', reasoning: 'low' },
  { name: 'logiclecloud openai', provider: 'logiclecloud', owner: 'openai' },
  { name: 'logiclecloud anthropic', provider: 'logiclecloud', owner: 'anthropic' },
  { name: 'logiclecloud google', provider: 'logiclecloud', owner: 'google' },
  { name: 'logiclecloud perplexity', provider: 'logiclecloud', owner: 'perplexity' },
] as const

const backends: Record<string, string> = {}
let toolId: string

beforeAll(async () => {
  for (const providerType of ['openai', 'anthropic', 'logiclecloud']) {
    const reply = await world.admin.post('/api/backends', {
      providerType,
      name: providerType,
      apiKey: `${providerType}-key`,
      ...(providerType === 'logiclecloud' ? { endPoint: `${upstream.origin}/cloud` } : {}),
    })
    if (reply.status !== 201) throw new Error(reply.text)
    backends[providerType] = reply.json().id
  }
  const tool = await world.admin.post('/api/tools', {
    type: 'timeofday',
    name: 'Clock',
    description: 'Tells the time',
    configuration: {},
    tags: [],
    icon: null,
    sharing: { type: 'public' },
    promptFragment: 'Ask the clock.',
  })
  toolId = tool.json().id
})

const pickModel = async (testCase: (typeof cases)[number]) => {
  if ('model' in testCase) return testCase.model
  const catalogue = (await world.alice.get('/api/environment')).json().models
  const models = catalogue.filter(
    ({ provider }: { provider: string }) => provider === 'logiclecloud'
  )
  const model = models.find(({ owned_by }: { owned_by: string }) => owned_by === testCase.owner)
  if (!model) throw new Error(`No model for ${testCase.name}`)
  return model.id as string
}

const startChat = async (testCase: (typeof cases)[number]) => {
  const assistantId = await publishAssistant(world.alice, backends[testCase.provider], {
    name: testCase.name,
    model: await pickModel(testCase),
    tools: [toolId],
    reasoning_effort: 'reasoning' in testCase ? testCase.reasoning : null,
  })
  return createConversation(world.alice, assistantId, testCase.name)
}

const slug = (name: string) => name.replaceAll(' ', '-')

describe.each(cases)('$name', (testCase) => {
  it('sends the conversation and translates the answer', async () => {
    respond = (request) => answerFor(request, 'Hello from upstream')
    const id = await startChat(testCase)
    upstream.requests.length = 0
    const first = userMessage(id, `${slug(testCase.name)}-1`, 'First question')
    const reply = await world.alice.post('/api/chat', first)
    expectReply(world, reply, 200)
    expect(streamedText(reply.text)).toBe('Hello from upstream')

    const [, answer] = (await world.alice.get(`/api/conversations/${id}/messages`)).json()
    const second = userMessage(id, `${slug(testCase.name)}-2`, 'Second question', {
      parent: answer.id,
    })
    expect((await world.alice.post('/api/chat', second)).status).toBe(200)
    expect(upstream.requests.length).toBeGreaterThanOrEqual(2)
    expect(describeUpstream(upstream.requests)).toMatchSnapshot()
    await expectRows(
      world,
      `select type, tokens, "tokenDetails", model, errors from "MessageAudit"
       where "conversationId" = ? order by type desc, "sentAt"`,
      id
    )
  })

  it('reports an upstream failure to the user', async () => {
    respond = () => ({ status: 400, body: '{"error":{"message":"bad request","type":"invalid"}}' })
    const id = await startChat(testCase)
    const message = userMessage(id, `${slug(testCase.name)}-failure`, 'Fail')
    const reply = await world.alice.post('/api/chat', message)
    expect(reply.text).not.toContain('-key')
    expectReply(world, reply, 200)
  })
})
