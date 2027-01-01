import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { streamedText } from './harness/client'
import { createConversation, publishAssistant, userMessage } from './harness/fixtures'
import { openAiAnswer } from './harness/model'
import {
  describeUpstream,
  eventStream,
  json,
  startInternet,
  startUpstream,
  type UpstreamReply,
  type UpstreamRequest,
} from './harness/upstream'
import { expectReply, expectRows, useWorld } from './harness/world'

const anthropicAnswer = (text: string): UpstreamReply =>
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

const geminiAnswer = (text: string): UpstreamReply =>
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

const chatCompletionAnswer = (text: string): UpstreamReply => {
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

const answerFor = (request: UpstreamRequest, text: string): UpstreamReply => {
  if (request.path.includes('/responses')) return openAiAnswer(text)
  if (request.path.includes('/messages')) return anthropicAnswer(text)
  if (request.path.includes('GenerateContent')) return geminiAnswer(text)
  return chatCompletionAnswer(text)
}

let respond: (request: UpstreamRequest) => UpstreamReply
const upstream = await startUpstream((request) => respond(request))
const internet = await startInternet(
  [
    'api.perplexity.ai',
    'generativelanguage.googleapis.com',
    'us-central1-aiplatform.googleapis.com',
    'oauth2.googleapis.com',
    'www.googleapis.com',
  ],
  (request) => {
    if (!/token$/.test(request.path)) return respond(request)
    return json({ access_token: 'vertex-token', token_type: 'Bearer', expires_in: 3600 })
  }
)
afterAll(() => Promise.all([upstream.close(), internet.close()]))

const world = useWorld({
  OPENAI_BASE_URL: `${upstream.origin}/openai/v1`,
  ANTHROPIC_BASE_URL: `${upstream.origin}/anthropic/v1`,
  ...internet.environment,
})

const cases = [
  { name: 'openai', provider: 'openai', model: 'gpt-4o' },
  { name: 'openai reasoning', provider: 'openai', model: 'o3', reasoning: 'high' },
  { name: 'anthropic', provider: 'anthropic', model: 'claude-sonnet-4-5' },
  { name: 'anthropic reasoning', provider: 'anthropic', model: 'claude-opus-4', reasoning: 'low' },
  { name: 'logiclecloud openai', provider: 'logiclecloud', owner: 'openai' },
  { name: 'logiclecloud anthropic', provider: 'logiclecloud', owner: 'anthropic' },
  { name: 'logiclecloud google', provider: 'logiclecloud', owner: 'google' },
  { name: 'logiclecloud perplexity', provider: 'logiclecloud', owner: 'perplexity' },
  { name: 'google ai studio', provider: 'google-ai-studio', model: 'gemini-2.5-pro' },
  { name: 'google ai studio reasoning', provider: 'google-ai-studio', model: 'gemini-3.1-pro', reasoning: 'low' },
  { name: 'vertex', provider: 'gcp-vertex', model: 'gemini-2.5-flash' },
  { name: 'perplexity', provider: 'perplexity', model: 'sonar' },
  { name: 'perplexity reasoning', provider: 'perplexity', model: 'sonar-reasoning-pro', reasoning: 'high' },
] as const

const credentials = JSON.stringify({
  type: 'service_account',
  project_id: 'contract-project',
  private_key_id: 'k1',
  private_key: internet.key,
  client_email: 'vertex@contract-project.iam.gserviceaccount.com',
})
const backends: Record<string, string> = {}
let toolId: string

beforeAll(async () => {
  for (const providerType of new Set(cases.map(({ provider }) => provider))) {
    const reply = await world.admin.post('/api/backends', {
      providerType,
      name: providerType,
      ...(providerType === 'gcp-vertex' ? { credentials } : { apiKey: `${providerType}-key` }),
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

/** A Google login is a signed claim. Its signature and times differ in every run. */
const readAssertion = (request: UpstreamRequest): UpstreamRequest => {
  const form = new URLSearchParams(String(request.bytes))
  const assertion = form.get('assertion')
  if (!assertion) return request
  const claims = JSON.parse(Buffer.from(assertion.split('.')[1], 'base64url').toString('utf8'))
  expect(claims.exp - claims.iat).toBe(3600)
  return { ...request, body: { ...claims, iat: '<now>', exp: '<now + 1h>' } }
}

const slug = (name: string) => name.replaceAll(' ', '-')

describe.each(cases)('$name', (testCase) => {
  it('sends the conversation and translates the answer', async () => {
    respond = (request) => answerFor(request, 'Hello from upstream')
    const id = await startChat(testCase)
    upstream.requests.length = 0
    internet.requests.length = 0
    const first = userMessage(id, `${slug(testCase.name)}-1`, 'First question')
    const reply = await world.alice.post('/api/chat', first)
    expectReply(world, reply, 200)
    expect(streamedText(reply.text)).toBe('Hello from upstream')

    const [, answer] = (await world.alice.get(`/api/conversations/${id}/messages`)).json()
    const second = userMessage(id, `${slug(testCase.name)}-2`, 'Second question', {
      parent: answer.id,
    })
    expect((await world.alice.post('/api/chat', second)).status).toBe(200)
    const requests = [...upstream.requests, ...internet.requests].map(readAssertion)
    expect(requests.length).toBeGreaterThanOrEqual(2)
    expect(await describeUpstream(requests, world.normalizer)).toMatchSnapshot()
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

it('explains a request that is too large for the proxy, and sends it once', async () => {
  const testCase = cases.find(({ name }) => name === 'logiclecloud anthropic') as (typeof cases)[number]
  const use = "{'current_tpm': None, 'tpm_limit': 1000, 'current_rpm': None, 'rpm_limit': 10}"
  const message = `litellm.RateLimitError: No deployments available for selected model. Passed model=m. Deployments={'secret-id': ${use}}`
  respond = () => ({ status: 429, body: JSON.stringify({ error: { message, code: '429' } }) })
  const id = await startChat(testCase)
  upstream.requests.length = 0
  const reply = await world.alice.post('/api/chat', userMessage(id, 'too-large', 'Read it all'))
  expect(upstream.requests).toHaveLength(1)
  expect(reply.text).not.toContain('secret-id')
  expectReply(world, reply, 200)
})

// Anthropic refuses or ignores reasoning whose signature does not come back with it.
it.each([
  ['ends with a word', 'Let me think'],
  ['ends with a space', 'Let me think '],
  ['has no text', ''],
])('sends signed reasoning back when it %s', async (_name, thinking) => {
  const testCase = cases.find(({ name }) => name === 'anthropic reasoning') as (typeof cases)[number]
  respond = () => {
    const [start, ...answer] = String(anthropicAnswer('Hello').body).split(/(?<=\n\n)/)
    const index = 0
    const block = { type: 'thinking', thinking: '', signature: '' }
    const thought = [
      { type: 'content_block_start', index, content_block: block },
      { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking } },
      { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: 'sig' } },
      { type: 'content_block_stop', index },
    ].map((data) => ({ event: data.type, data }))
    const text = answer.join('').replaceAll('"index":0', '"index":1')
    return { ...eventStream([]), body: `${start}${eventStream(thought).body}${text}` }
  }
  const id = await startChat(testCase)
  const messageId = `signed-${thinking.length}`
  await world.alice.post('/api/chat', userMessage(id, messageId, 'First question'))
  const messages = (await world.alice.get(`/api/conversations/${id}/messages`)).json()
  const answer = messages.find(({ role }: { role: string }) => role === 'assistant')
  expect(answer.parts).toEqual([
    { type: 'reasoning', reasoning: thinking, reasoning_signature: 'sig' },
    { type: 'text', text: 'Hello' },
  ])
  upstream.requests.length = 0
  const next = userMessage(id, `${messageId}-next`, 'Second question', { parent: answer.id })
  await world.alice.post('/api/chat', next)
  const [, sentAnswer] = upstream.requests[0].body.messages
  expect(sentAnswer).toEqual({
    role: 'assistant',
    content: [
      { type: 'thinking', thinking, signature: 'sig' },
      { type: 'text', text: 'Hello' },
    ],
  })
})
