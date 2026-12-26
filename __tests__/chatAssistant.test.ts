import { beforeEach, describe, expect, test, vi } from 'vitest'
import type * as dto from '@/types/dto'
import type { ToolFunction, ToolImplementation, ToolNative } from '@/lib/chat/tools'
import type { LlmModel } from '@/lib/chat/models'

// ---- Module mocks (must be hoisted before imports) ----

const {
  mockCreateOpenAI,
  mockCreateAnthropic,
  mockCreateGoogleGenerativeAI,
  mockCreateVertex,
  mockCreatePerplexity,
  mockCreateLitellm,
  mockWrapProvider,
  mockExtractReasoningMiddleware,
  mockGetBackends,
  mockContextRetrieveFunctions,
} = vi.hoisted(() => ({
  mockCreateOpenAI: vi.fn(),
  mockCreateAnthropic: vi.fn(),
  mockCreateGoogleGenerativeAI: vi.fn(),
  mockCreateVertex: vi.fn(),
  mockCreatePerplexity: vi.fn(),
  mockCreateLitellm: vi.fn(),
  mockWrapProvider: vi.fn(),
  mockExtractReasoningMiddleware: vi.fn(),
  mockGetBackends: vi.fn(),
  mockContextRetrieveFunctions: vi.fn().mockResolvedValue({}),
}))

vi.mock('@ai-sdk/openai', () => ({
  createOpenAI: mockCreateOpenAI,
}))
vi.mock('@ai-sdk/anthropic', () => ({
  createAnthropic: mockCreateAnthropic,
}))
vi.mock('@ai-sdk/google', () => ({
  createGoogleGenerativeAI: mockCreateGoogleGenerativeAI,
}))
vi.mock('@ai-sdk/google-vertex', () => ({
  createVertex: mockCreateVertex,
}))
vi.mock('@ai-sdk/perplexity', () => ({
  createPerplexity: mockCreatePerplexity,
}))
vi.mock('@/lib/chat/litellm', () => ({
  createLitellm: mockCreateLitellm,
}))
vi.mock('ai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ai')>()
  return {
    ...actual,
    wrapProvider: mockWrapProvider,
    extractReasoningMiddleware: mockExtractReasoningMiddleware,
  }
})
vi.mock('@/lib/env', () => ({
  default: {
    knowledge: { sendInPrompt: false },
    chat: { autoSummary: { enable: false, useChatBackend: false, maxLength: 500 }, maxOutputTokens: undefined, maxToolIterations: 30 },
    dumpLlmConversation: false,
    fileStorage: { encryptFiles: false },
    tools: { prefixFunctionNames: true },
  },
}))
vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), log: vi.fn() },
  loggingFetch: undefined,
}))
vi.mock('@/lib/models', () => ({ llmModels: [] }))
vi.mock('@/lib/satellite/hub', () => ({ connections: [], callSatelliteMethod: vi.fn() }))
vi.mock('@/lib/storage', () => ({ storage: { writeBuffer: vi.fn() } }))
vi.mock('@/models/file', () => ({ addFile: vi.fn() }))
vi.mock('@/models/backend', () => ({ getBackends: mockGetBackends }))
vi.mock('@/models/user', () => ({}))
vi.mock('@/db/database', () => ({ db: {} }))
vi.mock('@/db/dialect', () => ({ createDialect: () => null }))
vi.mock('@/backend/lib/tools/knowledge/implementation', () => ({
  KnowledgePlugin: class KnowledgePlugin {
    toolParams = { name: 'knowledge', promptFragment: '' }
  },
}))
vi.mock('@/backend/lib/tools/context-retrieve/implementation', () => ({
  ContextRetrievePlugin: class ContextRetrievePlugin {
    toolParams = { name: 'context-retrieve', promptFragment: '' }
    supportedMedia = []
    functions = mockContextRetrieveFunctions
  },
}))

import { ChatAssistant, fillTemplate, ToolSetupError } from '@/backend/lib/chat'
import type { ProviderConfig } from '@/types/provider'
import { ChatState } from '@/backend/lib/chat/ChatState'
import type { LanguageModelV3 } from '@ai-sdk/provider'

// ---- Helpers ----

const makeFakeLlmModel = (overrides: Partial<LlmModel> = {}): LlmModel =>
  ({
    id: 'test-model',
    model: 'test-model',
    name: 'Test Model',
    provider: 'openai',
    owned_by: 'openai',
    capabilities: { vision: false, supportedMedia: [], function_calling: true },
    ...overrides,
  }) as unknown as LlmModel

const makeToolImpl = (promptFragment = ''): ToolImplementation =>
  ({
    toolParams: { name: 'test-tool', promptFragment },
    functions: vi.fn().mockResolvedValue({}),
  }) as unknown as ToolImplementation

const makeChatAssistant = (overrides: Partial<InstanceType<typeof ChatAssistant>> = {}) => {
  const instance = Object.create(ChatAssistant.prototype) as ChatAssistant
  Object.assign(instance, {
    assistantParams: { assistantId: 'a1', model: 'gpt-4', systemPrompt: 'You are helpful', temperature: 0.7, tokenLimit: 1000, reasoning_effort: null },
    llmModel: makeFakeLlmModel(),
    tools: [],
    parameters: {},
    knowledge: [],
    options: { user: 'u1' },
    functions: {},
    debug: false,
    providerConfig: { providerType: 'openai' },
    languageModel: { provider: 'openai.responses' },
    llmModelCapabilities: { function_calling: true },
    saveMessage: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  })
  return instance
}

// Class-field arrow functions (computeSafeSummary, findReasonableSummarizationBackend) are
// instance-initialised, so they aren't on the prototype. We need a real constructed instance.
const makeRealAssistant = () => {
  vi
    .spyOn(ChatAssistant, 'createLanguageModel')
    .mockReturnValue({ provider: 'openai.responses' } as unknown as LanguageModelV3)
  return new ChatAssistant(
    { providerType: 'openai', apiKey: 'k', provisioned: false } as unknown as ProviderConfig,
    { assistantId: 'a1', model: 'gpt-4', systemPrompt: '', temperature: 0, tokenLimit: 1000, reasoning_effort: null, contextCompression: null },
    makeFakeLlmModel(),
    [],
    { user: 'u1' },
    {},
    [],
    { functions: {}, functionToolIdMap: new Map(), setupError: undefined }
  )
}

const makeUserMsg = (id = 'm1', conversationId = 'c1'): dto.UserMessage =>
  ({
    id,
    role: 'user',
    content: 'hello',
    attachments: [],
    parts: [],
    conversationId,
    sentAt: new Date().toISOString(),
    parent: null,
  }) as unknown as dto.UserMessage

const makeAssistantMsg = (id: string, text = 'response'): dto.AssistantMessage =>
  ({
    id,
    role: 'assistant',
    parts: [{ type: 'text', text }],
    conversationId: 'c1',
    sentAt: new Date().toISOString(),
    parent: null,
  }) as unknown as dto.AssistantMessage

const makeAssistantMsgWithToolCall = (
  id: string,
  toolCallId = 'tc1',
  toolName = 'search'
): dto.AssistantMessage =>
  ({
    id,
    role: 'assistant',
    parts: [{ type: 'tool-call', toolCallId, toolName, args: { q: 'test' } }],
    conversationId: 'c1',
    sentAt: new Date().toISOString(),
    parent: null,
  }) as unknown as dto.AssistantMessage

const makeToolResultMsg = (id: string, toolCallId = 'tc1', toolName = 'search'): dto.ToolMessage =>
  ({
    id,
    role: 'tool',
    parts: [
      {
        type: 'tool-result',
        toolCallId,
        toolName,
        result: { type: 'text', value: 'search results' },
      },
    ],
    conversationId: 'c1',
    sentAt: new Date().toISOString(),
    parent: null,
  }) as unknown as dto.ToolMessage

// ============================================================
// fillTemplate
// ============================================================

describe('fillTemplate', () => {
  const params = {
    name: { value: 'Alice', defaultValue: 'Default', description: 'User name' },
    lang: { value: null, defaultValue: 'English', description: 'Language' },
    empty: { value: null, defaultValue: null, description: 'Empty param' },
  } as any

  test('substitutes a basic placeholder', () => {
    expect(fillTemplate('Hello {{ name }}', params)).toBe('Hello Alice')
  })

  test('falls back to defaultValue when value is null', () => {
    expect(fillTemplate('Lang: {{ lang }}', params)).toBe('Lang: English')
  })

  test('keeps placeholder when key not in params', () => {
    expect(fillTemplate('{{ missing }}', params)).toBe('{{ missing }}')
  })

  test('keeps placeholder when both value and defaultValue are null', () => {
    expect(fillTemplate('{{ empty }}', params)).toBe('{{ empty }}')
  })

  test('substitutes .description subkey', () => {
    expect(fillTemplate('{{ name.description }}', params)).toBe('User name')
  })

  test('keeps placeholder for unknown subkey', () => {
    expect(fillTemplate('{{ name.unknown }}', params)).toBe('{{ name.unknown }}')
  })

  test('handles spaces around key name', () => {
    expect(fillTemplate('{{  name  }}', params)).toBe('Alice')
  })

  test('replaces multiple placeholders', () => {
    expect(fillTemplate('{{ name }} speaks {{ lang }}', params)).toBe('Alice speaks English')
  })

  test('returns template unchanged when no placeholders', () => {
    expect(fillTemplate('No placeholders here', params)).toBe('No placeholders here')
  })
})

// ============================================================
// ToolSetupError
// ============================================================

describe('ToolSetupError', () => {
  test('has correct name', () => {
    expect(new ToolSetupError('my-tool').name).toBe('ToolSetupError')
  })

  test('stores toolName', () => {
    expect(new ToolSetupError('my-tool').toolName).toBe('my-tool')
  })

  test('uses default message when none provided', () => {
    expect(new ToolSetupError('my-tool').message).toContain('my-tool')
  })

  test('uses custom message when provided', () => {
    expect(new ToolSetupError('my-tool', 'Custom error').message).toBe('Custom error')
  })

  test('is an instance of Error', () => {
    expect(new ToolSetupError('my-tool')).toBeInstanceOf(Error)
  })
})

// ============================================================
// ChatAssistant.assistantParamsFrom
// ============================================================

describe('ChatAssistant.assistantParamsFrom', () => {
  const base = {
    model: 'gpt-4',
    systemPrompt: 'Be helpful',
    temperature: 0.5,
    tokenLimit: 2000,
    reasoning_effort: null as null,
  }

  test('maps all required fields', () => {
    const params = ChatAssistant.assistantParamsFrom({ ...base, assistantId: 'a1' })
    expect(params.model).toBe('gpt-4')
    expect(params.systemPrompt).toBe('Be helpful')
    expect(params.temperature).toBe(0.5)
    expect(params.tokenLimit).toBe(2000)
    expect(params.reasoning_effort).toBeNull()
  })

  test('uses assistantId when provided', () => {
    const params = ChatAssistant.assistantParamsFrom({ ...base, assistantId: 'explicit-id' })
    expect(params.assistantId).toBe('explicit-id')
  })

  test('falls back to id when assistantId absent', () => {
    const params = ChatAssistant.assistantParamsFrom({ ...base, id: 'fallback-id' })
    expect(params.assistantId).toBe('fallback-id')
  })

  test('uses empty string when both assistantId and id are absent', () => {
    const params = ChatAssistant.assistantParamsFrom(base)
    expect(params.assistantId).toBe('')
  })
})

// ============================================================
// ChatAssistant.withBuiltinTools
// ============================================================

describe('ChatAssistant.withBuiltinTools', () => {
  test('appends KnowledgePlugin when knowledge=true and sendInPrompt=false', async () => {
    const tools = [makeToolImpl()]
    const model = makeFakeLlmModel({ capabilities: { knowledge: true } } as unknown as Partial<LlmModel>)
    const result = await ChatAssistant.withBuiltinTools(tools, model)
    expect(result).toHaveLength(2)
  })

  test('does not append KnowledgePlugin when knowledge capability=false', async () => {
    const tools = [makeToolImpl()]
    const model = makeFakeLlmModel({ capabilities: { knowledge: false } } as unknown as Partial<LlmModel>)
    const result = await ChatAssistant.withBuiltinTools(tools, model)
    expect(result).toHaveLength(1)
  })

  test('does not append KnowledgePlugin when sendInPrompt=true (files go directly into prompt)', async () => {
    const { default: env } = await import('@/lib/env')
    ;(env as any).knowledge.sendInPrompt = true
    try {
      const tools = [makeToolImpl()]
      const model = makeFakeLlmModel({ capabilities: { knowledge: true } } as unknown as Partial<LlmModel>)
      const result = await ChatAssistant.withBuiltinTools(tools, model)
      expect(result).toHaveLength(1)
    } finally {
      ;(env as any).knowledge.sendInPrompt = false
    }
  })

  test('defaults to adding KnowledgePlugin when knowledge capability is undefined and sendInPrompt=false', async () => {
    const tools: ToolImplementation[] = []
    const model = makeFakeLlmModel({ capabilities: {} } as unknown as Partial<LlmModel>)
    const result = await ChatAssistant.withBuiltinTools(tools, model)
    expect(result).toHaveLength(1)
  })
})

describe('ChatAssistant.build', () => {
  test('throws when authenticated user is missing in options', async () => {
    const { llmModels } = await import('@/lib/models')
    ;(llmModels as unknown as LlmModel[]).splice(0, (llmModels as unknown as LlmModel[]).length)
    ;(llmModels as unknown as LlmModel[]).push(makeFakeLlmModel({ id: 'gpt-4', model: 'gpt-4' }))

    await expect(
      ChatAssistant.build(
        { providerType: 'openai', apiKey: 'k', provisioned: false } as unknown as ProviderConfig,
        {
          assistantId: 'a1',
          model: 'gpt-4',
          systemPrompt: '',
          temperature: 0,
          tokenLimit: 1000,
          reasoning_effort: null,
          contextCompression: null,
        },
        {},
        [],
        [],
        { user: '' }
      )
    ).rejects.toThrow('Authenticated user is required to build ChatAssistant')
  })

  test('adds context-retrieve when context compression is enabled', async () => {
    const { llmModels } = await import('@/lib/models')
    ;(llmModels as unknown as LlmModel[]).splice(0, (llmModels as unknown as LlmModel[]).length)
    ;(llmModels as unknown as LlmModel[]).push(makeFakeLlmModel({ id: 'gpt-4', model: 'gpt-4' }))
    mockCreateOpenAI.mockReturnValue({ responses: () => ({ provider: 'openai.responses' }) })

    const assistant = await ChatAssistant.build(
      { providerType: 'openai', apiKey: 'k', provisioned: false } as unknown as ProviderConfig,
      {
        assistantId: 'a1',
        model: 'gpt-4',
        systemPrompt: '',
        temperature: 0,
        tokenLimit: 1000,
        reasoning_effort: null,
        contextCompression: { preset: 'conservative' },
      },
      {},
      [],
      [],
      { user: 'u1' }
    )

    expect((assistant as any).tools.map((tool: ToolImplementation) => tool.toolParams.name)).toContain(
      'context-retrieve'
    )
  })
})

// ============================================================
// ChatAssistant.computeSystemPrompt
// ============================================================

const attachmentSystemPrompt = `
      Files uploaded by the user are described in the conversation.
      They are listed in the message to which they are attached. The content, if possible, is in the message. They can also be retrieved or processed by means of function calls referring to their id.
    `

describe('ChatAssistant.computeSystemPrompt', () => {
  test('no tools: system prompt + attachment notice, nothing else', async () => {
    const result = await ChatAssistant.computeSystemPrompt(
      { assistantId: 'a1', model: 'gpt-4', systemPrompt: 'Be helpful', temperature: 0, tokenLimit: 1000, reasoning_effort: null, contextCompression: null },
      [],
      {}
    )
    expect(result.role).toBe('system')
    expect(result.content).toBe(`Be helpful${attachmentSystemPrompt}`)
  })

  test('empty system prompt: only attachment notice', async () => {
    const result = await ChatAssistant.computeSystemPrompt(
      { assistantId: 'a1', model: 'gpt-4', systemPrompt: '', temperature: 0, tokenLimit: 1000, reasoning_effort: null, contextCompression: null },
      [],
      {}
    )
    expect(result.content).toBe(attachmentSystemPrompt)
  })

  test('tool fragments appended after attachment notice, joined without separator', async () => {
    const tools = [makeToolImpl('fragment-a'), makeToolImpl('fragment-b')]
    const result = await ChatAssistant.computeSystemPrompt(
      { assistantId: 'a1', model: 'gpt-4', systemPrompt: 'Base', temperature: 0, tokenLimit: 1000, reasoning_effort: null, contextCompression: null },
      tools,
      {}
    )
    expect(result.content).toBe(`Base${attachmentSystemPrompt}fragment-afragment-b`)
  })

  test('empty tool fragments are excluded', async () => {
    const tools = [makeToolImpl(''), makeToolImpl('non-empty'), makeToolImpl('')]
    const result = await ChatAssistant.computeSystemPrompt(
      { assistantId: 'a1', model: 'gpt-4', systemPrompt: 'S', temperature: 0, tokenLimit: 1000, reasoning_effort: null, contextCompression: null },
      tools,
      {}
    )
    expect(result.content).toBe(`S${attachmentSystemPrompt}non-empty`)
  })

  test('applies template substitution from parameters', async () => {
    const result = await ChatAssistant.computeSystemPrompt(
      { assistantId: 'a1', model: 'gpt-4', systemPrompt: 'Hello {{ user }}', temperature: 0, tokenLimit: 1000, reasoning_effort: null, contextCompression: null },
      [],
      { user: { value: 'Alice', defaultValue: '', description: 'user' } } as any
    )
    expect(result.content).toBe(`Hello Alice${attachmentSystemPrompt}`)
  })
})

// ============================================================
// ChatAssistant.createLanguageModelBasic
// ============================================================

describe('ChatAssistant.createLanguageModelBasic', () => {
  const fakeModel = makeFakeLlmModel({ model: 'gpt-4o' })

  beforeEach(() => {
    vi.clearAllMocks()
    const makeModel = (name: string) => ({ provider: name })
    const makeProvider = (_modelFn: string) => (model: string) => makeModel(model)
    mockCreateOpenAI.mockReturnValue({ responses: makeProvider('openai') })
    mockCreateAnthropic.mockReturnValue({ languageModel: makeProvider('anthropic') })
    mockCreateGoogleGenerativeAI.mockReturnValue({ languageModel: makeProvider('gemini') })
    mockCreatePerplexity.mockReturnValue({ languageModel: makeProvider('perplexity') })
    mockCreateLitellm.mockReturnValue({ languageModel: makeProvider('litellm') })
    mockCreateVertex.mockReturnValue({ languageModel: makeProvider('vertex') })
  })

  test('creates OpenAI model', () => {
    const config: ProviderConfig = { providerType: 'openai', apiKey: 'key', provisioned: false } as any
    ChatAssistant.createLanguageModelBasic(config, fakeModel)
    expect(mockCreateOpenAI).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'key' }))
  })

  test('creates Anthropic model', () => {
    const config: ProviderConfig = { providerType: 'anthropic', apiKey: 'key', provisioned: false } as any
    ChatAssistant.createLanguageModelBasic(config, fakeModel)
    expect(mockCreateAnthropic).toHaveBeenCalled()
  })

  test('creates Perplexity model', () => {
    const config: ProviderConfig = { providerType: 'perplexity', apiKey: 'key', provisioned: false } as any
    ChatAssistant.createLanguageModelBasic(config, fakeModel)
    expect(mockCreatePerplexity).toHaveBeenCalled()
  })

  test('creates Gemini model', () => {
    const config: ProviderConfig = { providerType: 'google-ai-studio', apiKey: 'key', provisioned: false } as any
    ChatAssistant.createLanguageModelBasic(config, fakeModel)
    expect(mockCreateGoogleGenerativeAI).toHaveBeenCalled()
  })

  test('creates Vertex model', () => {
    const config: ProviderConfig = {
      providerType: 'gcp-vertex',
      credentials: JSON.stringify({ project_id: 'my-project' }),
      provisioned: false,
    } as any
    ChatAssistant.createLanguageModelBasic(config, fakeModel)
    expect(mockCreateVertex).toHaveBeenCalledWith(expect.objectContaining({ project: 'my-project' }))
  })

  test('throws for invalid Vertex credentials JSON', () => {
    const config: ProviderConfig = { providerType: 'gcp-vertex', credentials: 'not-json', provisioned: false } as any
    expect(() => ChatAssistant.createLanguageModelBasic(config, fakeModel)).toThrow('Invalid gcp configuration')
  })

  test('throws for unknown provider type', () => {
    const config = { providerType: 'unknown-provider' } as any
    expect(() => ChatAssistant.createLanguageModelBasic(config, fakeModel)).toThrow('Unknown provider type')
  })

  test('creates logiclecloud + openai-owned model using OpenAI responses', () => {
    const config: ProviderConfig = { providerType: 'logiclecloud', apiKey: 'key', endPoint: 'http://llm', provisioned: false } as any
    const model = makeFakeLlmModel({ model: 'gpt-4o', owned_by: 'openai' })
    ChatAssistant.createLanguageModelBasic(config, model)
    expect(mockCreateOpenAI).toHaveBeenCalledWith(expect.objectContaining({ baseURL: 'http://llm' }))
  })

  test('creates logiclecloud + anthropic-owned model using Anthropic', () => {
    const config: ProviderConfig = { providerType: 'logiclecloud', apiKey: 'key', endPoint: 'http://llm', provisioned: false } as any
    const model = makeFakeLlmModel({ model: 'claude-3', owned_by: 'anthropic' })
    ChatAssistant.createLanguageModelBasic(config, model)
    expect(mockCreateAnthropic).toHaveBeenCalled()
  })

  test('creates logiclecloud + gemini-owned model using Google', () => {
    const config: ProviderConfig = { providerType: 'logiclecloud', apiKey: 'key', endPoint: 'http://llm', provisioned: false } as any
    const model = makeFakeLlmModel({ model: 'gemini-pro', owned_by: 'gemini' })
    ChatAssistant.createLanguageModelBasic(config, model)
    expect(mockCreateGoogleGenerativeAI).toHaveBeenCalled()
  })

  test('creates logiclecloud + perplexity-owned model using LiteLLM', () => {
    const config: ProviderConfig = { providerType: 'logiclecloud', apiKey: 'key', endPoint: 'http://llm', provisioned: false } as any
    const model = makeFakeLlmModel({ model: 'sonar-pro', owned_by: 'perplexity' })
    ChatAssistant.createLanguageModelBasic(config, model)
    expect(mockCreateLitellm).toHaveBeenCalledWith(
      expect.objectContaining({ baseURL: 'http://llm' })
    )
  })

  test('creates logiclecloud + other model using LiteLLM', () => {
    const config: ProviderConfig = { providerType: 'logiclecloud', apiKey: 'key', endPoint: 'http://llm', provisioned: false } as any
    const model = makeFakeLlmModel({ model: 'some-model', owned_by: 'litellm' as any })
    ChatAssistant.createLanguageModelBasic(config, model)
    expect(mockCreateLitellm).toHaveBeenCalled()
  })
})

// ============================================================
// ChatAssistant.createLanguageModel — perplexity wrapping
// ============================================================

describe('ChatAssistant.createLanguageModel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCreatePerplexity.mockReturnValue({ languageModel: () => ({ provider: 'perplexity' }) })
    mockCreateOpenAI.mockReturnValue({ responses: () => ({ provider: 'openai.responses' }) })
    mockWrapProvider.mockReturnValue({ languageModel: () => ({ provider: 'wrapped' }) })
    mockExtractReasoningMiddleware.mockReturnValue({})
  })

  test('wraps perplexity model with reasoning middleware', () => {
    const config: ProviderConfig = { providerType: 'perplexity', apiKey: 'key', provisioned: false } as any
    const model = makeFakeLlmModel({ owned_by: 'perplexity' })
    ChatAssistant.createLanguageModel(config, model)
    expect(mockWrapProvider).toHaveBeenCalledWith(
      expect.objectContaining({ languageModelMiddleware: expect.anything() })
    )
  })

  test('does not wrap non-perplexity models', () => {
    const config: ProviderConfig = { providerType: 'openai', apiKey: 'key', provisioned: false } as any
    const model = makeFakeLlmModel({ owned_by: 'openai' })
    ChatAssistant.createLanguageModel(config, model)
    expect(mockWrapProvider).not.toHaveBeenCalled()
  })
})

// ============================================================
// ChatAssistant.createAiTools
// ============================================================

describe('ChatAssistant.createAiTools', () => {
  test('returns undefined when there are no functions', async () => {
    const assistant = makeChatAssistant({ functions: {} })
    const tools = await assistant.createAiTools()
    expect(tools).toBeUndefined()
  })

  test('maps a regular ToolFunction to an ai.Tool with description and inputSchema', async () => {
    const fn: ToolFunction = {
      description: 'Does stuff',
      parameters: { type: 'object', properties: {}, required: [] } as any,
      invoke: vi.fn(),
    }
    const assistant = makeChatAssistant({ functions: { myTool: fn } })
    const tools = await assistant.createAiTools()
    expect(tools).toBeDefined()
    expect(tools!.myTool).toMatchObject({ description: 'Does stuff' })
    expect(tools!.myTool.inputSchema).toBeDefined()
  })

  test('maps a ToolNative (provider type) to an ai.Tool with type=provider', async () => {
    const fn: ToolNative = {
      type: 'provider',
      id: 'anthropic.web_search_preview',
      args: {},
    }
    const assistant = makeChatAssistant({ functions: { webSearch: fn } })
    const tools = await assistant.createAiTools()
    expect(tools!.webSearch).toMatchObject({ type: 'provider', id: 'anthropic.web_search_preview' })
  })

  test('maps ToolFunction with undefined parameters to z.any() schema', async () => {
    const fn: ToolFunction = { description: 'No schema', invoke: vi.fn() }
    const assistant = makeChatAssistant({ functions: { noSchema: fn } })
    const tools = await assistant.createAiTools()
    expect(tools!.noSchema.inputSchema).toBeDefined()
  })
})

// ============================================================
// ChatAssistant.invokeFunctionByName
// ============================================================

describe('ChatAssistant.invokeFunctionByName', () => {
  const makeUserResponse = (allow: boolean): dto.UserResponse =>
    ({ id: 'r1', role: 'user-response', allow, conversationId: 'c1', sentAt: '', parent: 'm1', attachments: [], content: '' }) as unknown as dto.UserResponse

  const makeToolCall = (name = 'myTool'): dto.ToolCall =>
    ({ toolCallId: 'tc1', toolName: name, args: {} }) as unknown as dto.ToolCall

  test('returns error when function not found', async () => {
    const assistant = makeChatAssistant({ functions: {} })
    const chatState = { chatHistory: [makeUserMsg()] } as any
    const result = await assistant.invokeFunctionByName(makeToolCall('unknown'), makeUserResponse(true), chatState, {} as any)
    expect(result.type).toBe('error-text')
  })

  test('returns error when user denied', async () => {
    const fn: ToolFunction = { description: 'Test', invoke: vi.fn() }
    const assistant = makeChatAssistant({ functions: { myTool: fn } })
    const chatState = { chatHistory: [makeUserMsg()] } as any
    const result = await assistant.invokeFunctionByName(makeToolCall(), makeUserResponse(false), chatState, {} as any)
    expect(result.type).toBe('error-text')
    expect((result as (dto.ToolCallResultOutput & { value: string })).value).toContain('denied')
  })

  test('returns error for provider-type tool', async () => {
    const fn: ToolNative = { type: 'provider', id: 'anthropic.web_search', args: {} }
    const assistant = makeChatAssistant({ functions: { myTool: fn } })
    const chatState = { chatHistory: [makeUserMsg()] } as any
    const result = await assistant.invokeFunctionByName(makeToolCall(), makeUserResponse(true), chatState, {} as any)
    expect(result.type).toBe('error-text')
    expect((result as (dto.ToolCallResultOutput & { value: string })).value).toContain('provider')
  })

  test('invokes function when found and allowed', async () => {
    const invokeResult: dto.ToolCallResultOutput = { type: 'content', value: [{ type: 'text', text: 'ok' }] }
    const fn: ToolFunction = { description: 'Test', invoke: vi.fn().mockResolvedValue(invokeResult) }
    const assistant = makeChatAssistant({ functions: { myTool: fn } })
    const chatState = { chatHistory: [makeUserMsg()], conversationId: 'c1' } as any
    const result = await assistant.invokeFunctionByName(makeToolCall(), makeUserResponse(true), chatState, { attachments: [] } as any)
    expect(result).toEqual(invokeResult)
    expect(fn.invoke).toHaveBeenCalled()
  })
})

// ============================================================
// ChatAssistant.invokeFunction
// ============================================================

describe('ChatAssistant.invokeFunction', () => {
  const makeToolCall = (): dto.ToolCall => ({ toolCallId: 'tc1', toolName: 'myTool', args: { x: 1 } }) as any

  test('calls func.invoke with the right params', async () => {
    const invokeResult: dto.ToolCallResultOutput = { type: 'content', value: [] }
    const fn: ToolFunction = { description: 'Test', invoke: vi.fn().mockResolvedValue(invokeResult) }
    const assistant = makeChatAssistant()
    ;(assistant as any).options = { user: 'u1', conversationId: 'c1' }
    const chatState = { chatHistory: [makeUserMsg()], conversationId: 'c1' } as any
    const toolUILink = { attachments: [] } as any

    const result = await assistant.invokeFunction(makeToolCall(), fn, chatState, toolUILink)

    expect(result).toEqual(invokeResult)
    expect(fn.invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        params: { x: 1 },
        toolName: 'myTool',
        toolCallId: 'tc1',
        rootOwner: { type: 'CHAT', id: 'c1' },
      })
    )
  })

  test('uses chat state conversation id for tool ownership when build options omit it', async () => {
    const invokeResult: dto.ToolCallResultOutput = { type: 'content', value: [] }
    const fn: ToolFunction = { description: 'Test', invoke: vi.fn().mockResolvedValue(invokeResult) }
    const assistant = makeChatAssistant()
    ;(assistant as any).options = { user: 'u1' }
    const chatState = { chatHistory: [makeUserMsg()], conversationId: 'c1' } as any
    const toolUILink = { attachments: [] } as any

    await assistant.invokeFunction(makeToolCall(), fn, chatState, toolUILink)

    expect(fn.invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'c1',
        rootOwner: { type: 'CHAT', id: 'c1' },
      })
    )
  })

  test('returns error-text when func.invoke throws', async () => {
    const fn: ToolFunction = { description: 'Test', invoke: vi.fn().mockRejectedValue(new Error('boom')) }
    const assistant = makeChatAssistant()
    const chatState = { chatHistory: [makeUserMsg()], conversationId: 'c1' } as any
    const toolUILink = { attachments: [] } as any

    const result = await assistant.invokeFunction(makeToolCall(), fn, chatState, toolUILink)

    expect(result.type).toBe('error-text')
    expect((result as (dto.ToolCallResultOutput & { value: string })).value).toContain('boom')
  })
})

// ============================================================
// ChatAssistant.computeSafeSummary
// ============================================================

describe('ChatAssistant.computeSafeSummary', () => {
  // Class-field arrow function — needs a real constructed instance
  let assistant: ChatAssistant
  beforeEach(() => { assistant = makeRealAssistant() })

  test('returns short text unchanged', async () => {
    expect(await assistant.computeSafeSummary('hello')).toBe('hello')
  })

  test('truncates at 128 chars with ellipsis', async () => {
    const long = 'a'.repeat(200)
    const result = await assistant.computeSafeSummary(long)
    expect(result).toHaveLength(131) // 128 + '...'
    expect(result.endsWith('...')).toBe(true)
  })

  test('stops at first newline', async () => {
    const result = await assistant.computeSafeSummary('first line\nsecond line')
    expect(result).toBe('first line')
  })

  test('stops at newline before truncation', async () => {
    const result = await assistant.computeSafeSummary(`short\n${'a'.repeat(200)}`)
    expect(result).toBe('short')
  })
})

// ============================================================
// ChatAssistant.findReasonableSummarizationBackend
// ============================================================

describe('ChatAssistant.findReasonableSummarizationBackend', () => {
  // Class-field arrow function — needs a real constructed instance
  beforeEach(() => {
    vi.clearAllMocks()
    mockCreateOpenAI.mockReturnValue({ responses: () => ({ provider: 'openai.responses' }) })
  })

  test('returns undefined when useChatBackend=true', async () => {
    const env = await import('@/lib/env')
    ;(env.default as any).chat.autoSummary.useChatBackend = true
    const assistant = makeRealAssistant()
    const result = await assistant.findReasonableSummarizationBackend()
    expect(result).toBeUndefined()
    ;(env.default as any).chat.autoSummary.useChatBackend = false
  })

  test('returns undefined when no backends exist', async () => {
    mockGetBackends.mockResolvedValue([])
    const assistant = makeRealAssistant()
    const result = await assistant.findReasonableSummarizationBackend()
    expect(result).toBeUndefined()
  })

  test('returns undefined when no models match the best backend provider', async () => {
    mockGetBackends.mockResolvedValue([{ providerType: 'openai', apiKey: 'k', provisioned: false }])
    const { llmModels } = await import('@/lib/models')
    ;(llmModels as any[]).splice(0) // clear all models

    const assistant = makeRealAssistant()
    const result = await assistant.findReasonableSummarizationBackend()
    expect(result).toBeUndefined()
  })
})

// ============================================================
// invokeLlmAndProcessResponse — empty placeholder not sent to LLM
// ============================================================

describe('invokeLlmAndProcessResponse', () => {
  test('persists a step-limit request and continues repeatedly without replaying tools', async () => {
    const { default: env } = await import('@/lib/env')
    const previousLimit = env.chat.maxToolIterations
    env.chat.maxToolIterations = 2
    const saved: dto.Message[] = []
    const events: dto.TextStreamPart[] = []
    const sink = { enqueue: (part: dto.TextStreamPart) => events.push(part) }
    const tool = vi.fn().mockResolvedValue({ type: 'text', value: 'saved tool result' })
    let round = 0
    const modelHistories: dto.Message[][] = []
    const buildAssistant = () => {
      const assistant = makeChatAssistant({
        functions: { work: { description: 'Work', invoke: tool } },
        saveMessage: async (message) => {
          saved.push(structuredClone(message))
        },
      })
      Object.assign(assistant, {
        options: { user: 'u1', requestContinuationOnStepLimit: true },
        functionToolIdMap: new Map(),
      })
      vi.spyOn(assistant, 'invokeLlm').mockImplementation(async (history) => {
        modelHistories.push(structuredClone(history))
        const currentRound = ++round
        return {
          fullStream: (async function* () {
            if (currentRound <= 4) {
              for (const parallelCall of [1, 2]) {
                yield {
                  type: 'tool-call',
                  toolCallId: `${currentRound}-${parallelCall}`,
                  toolName: 'work',
                  input: { round: currentRound },
                }
              }
            } else {
              yield { type: 'text-start' }
              yield { type: 'text-delta', text: 'Done' }
            }
            yield {
              type: 'finish',
              finishReason: currentRound <= 4 ? 'tool-calls' : 'stop',
              totalUsage: { totalTokens: 0, inputTokens: 0, outputTokens: 0 },
            }
          })(),
        } as any
      })
      return assistant
    }
    try {
      saved.push(makeUserMsg())
      await buildAssistant().processUserMessageWithSink(structuredClone(saved), sink)
      expect(round).toBe(2)
      expect(tool).toHaveBeenCalledTimes(4)
      const firstPause = saved.at(-1) as dto.UserRequestMessage
      expect(firstPause.request).toEqual({ type: 'tool-step-limit', maxIterations: 2 })
      expect(firstPause.parent).toBe(saved.at(-2)!.id)
      const originalMessages = structuredClone(saved)

      for (const responseId of ['continue-1', 'continue-2']) {
        const request = saved.at(-1)!
        saved.push({
          id: responseId,
          role: 'user-response',
          allow: true,
          parent: request.id,
          conversationId: 'c1',
          sentAt: new Date().toISOString(),
        })
        // A fresh assistant and history snapshot simulate continuing after a reload.
        await buildAssistant().processUserMessageWithSink(structuredClone(saved), sink)
      }

      expect(round).toBe(5)
      expect(tool).toHaveBeenCalledTimes(8)
      expect(saved.slice(0, originalMessages.length)).toEqual(originalMessages)
      expect(saved.filter((message) => message.role === 'user-request')).toHaveLength(2)
      expect(saved.at(-1)).toMatchObject({
        role: 'assistant',
        parts: [{ type: 'text', text: 'Done' }],
      })
      expect(
        events.filter((event) => event.type === 'part' && event.part.type === 'error')
      ).toEqual([])
      // Control messages are not model prompts; the final result of the previous batch remains.
      const projected = await buildAssistant().computeLlmMessages(modelHistories[2]!)
      expect(projected.filter((message) => message.role === 'user')).toHaveLength(1)
      expect(projected.at(-1)).toMatchObject({
        role: 'tool',
        content: [
          expect.objectContaining({
            toolCallId: '2-1',
            output: { type: 'text', value: 'saved tool result' },
          }),
          expect.objectContaining({
            toolCallId: '2-2',
            output: { type: 'text', value: 'saved tool result' },
          }),
        ],
      })
    } finally {
      env.chat.maxToolIterations = previousLimit
    }
  })

  test('aborting a step-limit request makes no model or tool calls', async () => {
    const assistant = makeChatAssistant()
    const invoke = vi.spyOn(assistant, 'invokeLlm')
    const sink = { enqueue: vi.fn() }
    const user = makeUserMsg()
    const request: dto.UserRequestMessage = {
      ...user,
      id: 'pause',
      role: 'user-request',
      parent: user.id,
      request: { type: 'tool-step-limit', maxIterations: 30 },
    }
    await assistant.processUserMessageWithSink(
      [
        user,
        request,
        { ...user, id: 'abort', role: 'user-response', parent: request.id, allow: false },
      ],
      sink
    )
    expect(invoke).not.toHaveBeenCalled()
    expect(assistant.saveMessage).not.toHaveBeenCalled()
    expect(sink.enqueue).not.toHaveBeenCalled()
  })

  test('stops at the configured round limit and retains parallel tool results', async () => {
    const { default: env } = await import('@/lib/env')
    const previousLimit = env.chat.maxToolIterations
    env.chat.maxToolIterations = 2
    try {
      const assistant = makeChatAssistant()
      Object.assign(assistant, { functionToolIdMap: new Map() })
      const invokeLlmSpy = vi.spyOn(assistant, 'invokeLlm').mockImplementation(async () => ({
        fullStream: (async function* () {
          // Unknown calls get synthetic results and still require another model round.
          // Multiple calls in a round must not each consume an iteration.
          for (const id of ['first', 'second']) {
            yield { type: 'tool-call', toolCallId: id, toolName: 'unknown', input: {} }
          }
          yield { type: 'finish', totalUsage: { totalTokens: 0, inputTokens: 0, outputTokens: 0 } }
        })(),
      }) as any)
      const chatState = new ChatState([makeUserMsg('m1')])

      await expect(
        assistant.invokeLlmAndProcessResponse(chatState, { enqueue: vi.fn() })
      ).rejects.toThrow('Iteration count exceeded')

      expect(invokeLlmSpy).toHaveBeenCalledTimes(2)
      expect(chatState.chatHistory.map((message) => message.role)).toEqual([
        'user', 'assistant', 'tool', 'assistant', 'tool',
      ])
      expect(chatState.getLastMessageAssert<dto.ToolMessage>('tool').parts).toHaveLength(2)
    } finally {
      env.chat.maxToolIterations = previousLimit
    }
  })

  // A fake stream that immediately finishes without producing any content.
  // Used to stub invokeLlm so tests don't need to wire up the full LLM chain.
  const makeFakeFinishStream = () => ({
    fullStream: (async function* () {
      yield {
        type: 'finish' as const,
        totalUsage: { totalTokens: 0, inputTokens: 0, outputTokens: 0 },
      }
    })(),
  })

  test('the last message passed to invokeLlm is not an empty assistant placeholder', async () => {
    const assistant = makeChatAssistant()
    const invokeLlmSpy = vi
      .spyOn(assistant, 'invokeLlm')
      .mockResolvedValue(makeFakeFinishStream() as any)

    const userMsg = makeUserMsg('m1')
    const chatState = new ChatState([userMsg])
    const clientSink = { enqueue: vi.fn() }

    await assistant.invokeLlmAndProcessResponse(chatState, clientSink)

    expect(invokeLlmSpy).toHaveBeenCalledOnce()
    // Support both the pre-fix signature (ChatState) and the post-fix signature (dto.Message[])
    // to produce a meaningful failure message before the fix is applied.
    const firstArg = invokeLlmSpy.mock.calls[0][0] as any
    const messages: dto.Message[] = Array.isArray(firstArg) ? firstArg : firstArg.chatHistory
    const lastMsg = messages[messages.length - 1]
    // An empty assistant placeholder has role='assistant' and parts=[]
    expect(
      lastMsg.role === 'assistant' && (lastMsg as dto.AssistantMessage).parts.length === 0
    ).toBe(false)
  })

  test('invokeLlm receives the original history as a plain array, not a ChatState', async () => {
    const assistant = makeChatAssistant()
    const invokeLlmSpy = vi
      .spyOn(assistant, 'invokeLlm')
      .mockResolvedValue(makeFakeFinishStream() as any)

    const userMsg = makeUserMsg('m1')
    const chatState = new ChatState([userMsg])
    const clientSink = { enqueue: vi.fn() }

    await assistant.invokeLlmAndProcessResponse(chatState, clientSink)

    expect(invokeLlmSpy).toHaveBeenCalledOnce()
    const passedArg = invokeLlmSpy.mock.calls[0][0]
    expect(Array.isArray(passedArg)).toBe(true)
    const messages = passedArg as dto.Message[]
    expect(messages).toHaveLength(1)
    expect(messages[0].id).toBe(userMsg.id)
  })
})

// ============================================================
// computeLlmMessages — dto-to-LLM conversion for realistic scenarios
//
// These tests use the real dtoMessageToLlmMessage conversion (no mock)
// and verify the exact shape of what gets sent to the AI SDK in common
// chat patterns.
// ============================================================

describe('computeLlmMessages — dto-to-LLM conversion scenarios', () => {
  // computeLlmMessages does not call countPromptSegmentsTokens (that is
  // truncateChat's job), so the tokenizer on the model is irrelevant here.
  const assistant = makeChatAssistant()

  test('first user message: SDK receives [system, user]', async () => {
    const llmMessages = await assistant.computeLlmMessages([makeUserMsg('m1')])

    expect(llmMessages).toHaveLength(2)
    expect(llmMessages[0].role).toBe('system')
    expect(llmMessages[1]).toMatchObject({ role: 'user', content: 'hello' })
  })

  test('user → assistant → user: SDK receives [system, user, assistant, user]', async () => {
    const llmMessages = await assistant.computeLlmMessages([
      makeUserMsg('m1'),
      makeAssistantMsg('m2', 'Hi there'),
      makeUserMsg('m3'),
    ])

    expect(llmMessages).toHaveLength(4)
    expect(llmMessages[0].role).toBe('system')
    expect(llmMessages[1]).toMatchObject({ role: 'user', content: 'hello' })
    expect(llmMessages[2]).toMatchObject({
      role: 'assistant',
      content: [{ type: 'text', text: 'Hi there' }],
    })
    expect(llmMessages[3]).toMatchObject({ role: 'user', content: 'hello' })
  })

  test('tool result: SDK receives [system, user, assistant(tool-call), tool(result)]', async () => {
    const llmMessages = await assistant.computeLlmMessages([
      makeUserMsg('m1'),
      makeAssistantMsgWithToolCall('m2', 'tc1', 'search'),
      makeToolResultMsg('m3', 'tc1', 'search'),
    ])

    expect(llmMessages).toHaveLength(4)
    expect(llmMessages[0].role).toBe('system')
    expect(llmMessages[1]).toMatchObject({ role: 'user' })
    expect(llmMessages[2]).toMatchObject({
      role: 'assistant',
      content: [
        expect.objectContaining({ type: 'tool-call', toolName: 'search', toolCallId: 'tc1' }),
      ],
    })
    expect(llmMessages[3]).toMatchObject({
      role: 'tool',
      content: [
        expect.objectContaining({ type: 'tool-result', toolName: 'search', toolCallId: 'tc1' }),
      ],
    })
  })
})
