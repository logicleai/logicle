import { beforeEach, describe, expect, test, vi } from 'vitest'
import * as ai from 'ai'
import type { LanguageModelV3, LanguageModelV3StreamPart } from '@ai-sdk/provider'
import type * as dto from '@/types/dto'
import type { LlmModel } from '@/lib/chat/models'
import type { ProviderConfig } from '@/types/provider'

vi.mock('@/lib/env', () => ({
  default: {
    chat: { maxToolIterations: 5, autoSummary: { enable: false } },
    knowledge: { sendInPrompt: false },
    promptCaching: { anthropic: {} },
    tools: {},
    dumpLlmConversation: false,
    fileStorage: { encryptFiles: false },
  },
}))
vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), log: vi.fn() },
  loggingFetch: vi.fn(),
}))
vi.mock('@/lib/satellite/hub', () => ({ connections: new Map(), callSatelliteMethod: vi.fn() }))
vi.mock('@/lib/storage', () => ({
  storage: { readBuffer: vi.fn(async () => Buffer.alloc(3_000_000, 'pdf')) },
}))
vi.mock('@/models/user', () => ({}))
vi.mock('@/models/fileAnalysis', () => ({}))
vi.mock('@/models/file', () => ({
  getFileWithId: vi.fn(async (id: string) => ({
    id,
    name: 'report.pdf',
    type: 'application/pdf',
    path: id,
    size: 3_000_000,
    fileBlobId: 'blob',
  })),
}))
vi.mock('@/backend/lib/files/authorization', () => ({ canAccessFile: vi.fn(async () => true) }))
vi.mock('@/lib/file-analysis', () => ({
  ensureFileAnalysis: vi.fn(async () => ({ status: 'failed', payload: null })),
  isReadyFileAnalysis: vi.fn(() => false),
}))
vi.mock('@/lib/textextraction/cache', () => ({ cachingExtractor: { extractFromFile: vi.fn() } }))
vi.mock('@/db/database', () => ({ db: {} }))

import { ChatAssistant } from '@/backend/lib/chat'
import { ChatState } from '@/backend/lib/chat/ChatState'
import { logger } from '@/lib/logging'
import { getFileWithId } from '@/models/file'
import en from '@/frontend/locales/en/logicle.json'
import it_ from '@/frontend/locales/it/logicle.json'

const answer: LanguageModelV3StreamPart[] = [
  { type: 'stream-start', warnings: [] },
  { type: 'text-start', id: '1' },
  { type: 'text-delta', id: '1', delta: 'Hello' },
  { type: 'text-end', id: '1' },
  {
    type: 'finish',
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: {
      inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    },
  },
]

const doStream = vi.fn()
const answerNow = () => ({
  stream: new ReadableStream<LanguageModelV3StreamPart>({
    start(controller) {
      for (const part of answer) controller.enqueue(part)
      controller.close()
    },
  }),
})

const failure = (statusCode: number, message: string, responseBody = `body of: ${message}`) =>
  new ai.APICallError({
    message,
    statusCode,
    url: 'https://proxy.example.com/v1/messages',
    requestBodyValues: {},
    responseHeaders: { 'retry-after-ms': '1' },
    responseBody,
  })

const usage = (tpm: string, rpm: string) =>
  `'aaaa1111': {'current_tpm': ${tpm}, 'tpm_limit': 2000000, 'current_rpm': ${rpm}, 'rpm_limit': 4000}`
const noDeployments = (...deployments: string[]) =>
  failure(
    429,
    `litellm.RateLimitError: No deployments available for selected model. Passed model=some-model. Deployments={${deployments.join(
      ', '
    )}}. Received Model Group=some-model`
  )

const run = async (
  content: string,
  options: {
    attachments?: dto.Attachment[]
    model?: Partial<LlmModel>
    tokenLimit?: number
    providerType?: string
  } = {}
) => {
  vi.spyOn(ChatAssistant, 'createLanguageModel').mockReturnValue({
    specificationVersion: 'v3',
    provider: 'anthropic.messages',
    modelId: 'some-model',
    supportedUrls: {},
    doStream,
    doGenerate: vi.fn(),
  } as unknown as LanguageModelV3)
  const assistant = new ChatAssistant(
    { providerType: options.providerType ?? 'logiclecloud' } as unknown as ProviderConfig,
    {
      model: 'some-model',
      assistantId: 'a1',
      systemPrompt: '',
      temperature: 0,
      tokenLimit: options.tokenLimit ?? 1000,
      reasoning_effort: null,
      contextCompression: null,
    },
    {
      id: 'some-model',
      model: 'some-model',
      owned_by: 'anthropic',
      tokenizer: 'approx_4chars',
      context_length: 10_000,
      capabilities: { function_calling: true, vision: false, supportedMedia: ['application/pdf'] },
      ...options.model,
    } as unknown as LlmModel,
    [],
    { user: 'u1' },
    {},
    [],
    { functions: {}, functionToolIdMap: new Map(), setupError: undefined }
  )
  const message = {
    id: 'm1',
    role: 'user',
    conversationId: 'c1',
    parent: null,
    sentAt: new Date(0).toISOString(),
    content,
    attachments: options.attachments ?? [],
  } satisfies dto.UserMessage
  const events: dto.TextStreamPart[] = []
  const chatState = new ChatState([message])
  await assistant.invokeLlmAndProcessResponse(chatState, { enqueue: (part) => events.push(part) })
  const [part] = chatState.getLastMessageAssert<dto.AssistantMessage>('assistant').parts
  return { part, events }
}

const tooLarge = { type: 'error', error: 'chat-request-too-large' }
const hello = { type: 'text', text: 'Hello' }

beforeEach(() => {
  vi.clearAllMocks()
  doStream.mockReset().mockImplementation(async () => answerNow())
})

describe('a request that cannot fit the model', () => {
  test('is not sent, and the user is told why', async () => {
    const { part, events } = await run('x'.repeat(4 * 20_000))
    expect(doStream).not.toHaveBeenCalled()
    expect(part).toEqual(tooLarge)
    expect(events).toContainEqual({ type: 'part', part: tooLarge })
    expect(logger.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ error_type: 'Request_Too_Large', limit: 10_000 })
    )
  })

  test.each([
    ['is over the limit of the assistant only', 4 * 5_000, {}],
    ['is over the limit by less than the error of the estimate', 4 * 11_000, {}],
    ['is within a limit that the assistant raises', 4 * 20_000, { tokenLimit: 20_000 }],
    ['is for a model without a known limit', 4 * 20_000, { model: { context_length: undefined } }],
  ])('is sent when it %s', async (_name, length, options) => {
    expect((await run('x'.repeat(length), options)).part).toEqual(hello)
    expect(doStream).toHaveBeenCalledOnce()
  })

  test('does not count as text a PDF that is sent natively', async () => {
    const attachments = [
      { id: 'f1', name: 'report.pdf', mimetype: 'application/pdf', size: 3_000_000 },
    ]
    expect((await run('Read it', { attachments })).part).toEqual(hello)
    expect(doStream.mock.calls[0][0].prompt.at(-1).content).toContainEqual(
      expect.objectContaining({ type: 'file', mediaType: 'application/pdf' })
    )
  })

  test('is sent when there is no estimate for its images', async () => {
    const attachments = [{ id: 'f1', name: 'photo.png', mimetype: 'image/png', size: 3_000_000 }]
    const model: Partial<LlmModel> = {
      owned_by: 'meta',
      capabilities: { function_calling: true, vision: true },
    }
    vi.mocked(getFileWithId).mockResolvedValue({ id: 'f1', type: 'image/png' } as any)
    expect((await run('Look', { attachments, model })).part).toEqual(hello)
  })
})

describe('retries', () => {
  test.each([
    ['LiteLLM has no use in this minute', noDeployments(usage('None', 'None'))],
    [
      'LiteLLM says so',
      failure(
        429,
        'litellm.RateLimitError: No deployments available for selected model. Passed model=m. This request alone is estimated at 2500000 input tokens, over the largest tpm limit'
      ),
    ],
    [
      'only the body says so',
      failure(
        429,
        'Too Many Requests',
        JSON.stringify({ error: { message: noDeployments(usage('None', 'None')).message } })
      ),
    ],
    [
      'OpenAI says so',
      failure(
        429,
        'Request too large for some-model in organization org-1 on tokens per min (TPM): Limit 30000, Requested 45000.'
      ),
    ],
  ])('a request that is too large is sent once (%s)', async (_name, error) => {
    doStream.mockRejectedValue(error)
    expect((await run('Hi')).part).toEqual(tooLarge)
    expect(doStream).toHaveBeenCalledOnce()
  })

  test.each([
    ['some use in this minute', noDeployments(usage('1500000', '12'))],
    ['use of one of two deployments', noDeployments(usage('None', 'None'), usage('9', '1'))],
    ['use that is not known', noDeployments(usage('0', '0'))],
    [
      'a cooldown',
      failure(429, 'No deployments available for selected model, Try again in 5 seconds.'),
    ],
    ['an ordinary rate limit', failure(429, 'Rate limit reached')],
  ])('a passing rate limit is retried (%s)', async (_name, error) => {
    doStream.mockRejectedValueOnce(error)
    expect((await run('Hi')).part).toEqual(hello)
    expect(doStream).toHaveBeenCalledTimes(2)
  })
})

describe('what the user sees', () => {
  test('a rate limit that does not pass, with the details only in the log', async () => {
    const error = noDeployments(usage('1500000', '12'))
    doStream.mockRejectedValue(error)
    const { part, events } = await run('Hi')
    expect(doStream).toHaveBeenCalledTimes(3)
    expect(part).toEqual({ type: 'error', error: 'chat-rate-limit-reached' })
    expect(JSON.stringify(events)).not.toMatch(/litellm|aaaa1111|tpm|2000000/i)
    expect(logger.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        message: expect.stringContaining(error.message),
        status_code: 429,
        responseBody: error.responseBody,
      })
    )
  })

  test.each([
    'This model has a maximum context length of 128000 tokens.',
    'prompt is too long: 208310 tokens > 200000 maximum',
    'Your input exceeds the context window of this model.',
    'The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).',
  ])('the refusal of a long request: %s', async (text) => {
    doStream.mockRejectedValue(failure(400, text))
    expect((await run('Hi', { providerType: 'openai' })).part).toEqual(tooLarge)
  })

  test('nothing of the other errors of the proxy', async () => {
    doStream.mockRejectedValue(failure(401, 'Invalid proxy server token. Key Hash (Token) =abc'))
    expect((await run('Hi')).part).toEqual({ type: 'error', error: 'chat-model-failure' })
  })

  test('the explanation of a provider that is called directly', async () => {
    doStream.mockRejectedValue(failure(400, 'The image is not valid'))
    const { part } = await run('Hi', { providerType: 'openai' })
    expect(part).toEqual({ type: 'error', error: 'The image is not valid' })
  })

  test('a text in every language', () => {
    for (const key of ['chat-request-too-large', 'chat-rate-limit-reached', 'chat-model-failure']) {
      expect(en).toHaveProperty(key)
      expect(it_).toHaveProperty(key)
    }
  })
})
