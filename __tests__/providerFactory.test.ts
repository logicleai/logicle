import { beforeEach, describe, expect, test, vi } from 'vitest'

const {
  mockCreateOpenAI,
  mockCreateAnthropic,
  mockCreateGoogleGenerativeAI,
  mockCreateLitellm,
  mockCreatePerplexity,
  mockCreateVertex,
} = vi.hoisted(() => ({
  mockCreateOpenAI: vi.fn(),
  mockCreateAnthropic: vi.fn(),
  mockCreateGoogleGenerativeAI: vi.fn(),
  mockCreateLitellm: vi.fn(),
  mockCreatePerplexity: vi.fn(),
  mockCreateVertex: vi.fn(),
}))

vi.mock('@ai-sdk/openai', () => ({ createOpenAI: mockCreateOpenAI }))
vi.mock('@ai-sdk/anthropic', () => ({ createAnthropic: mockCreateAnthropic }))
vi.mock('@ai-sdk/google', () => ({ createGoogleGenerativeAI: mockCreateGoogleGenerativeAI }))
vi.mock('@/lib/chat/litellm', () => ({ createLitellm: mockCreateLitellm }))
vi.mock('@ai-sdk/google-vertex', () => ({ createVertex: mockCreateVertex }))
vi.mock('@ai-sdk/perplexity', () => ({ createPerplexity: mockCreatePerplexity }))
vi.mock('@/lib/env', () => ({
  default: {
    dumpLlmConversation: false,
  },
}))
vi.mock('@/lib/logging', () => ({
  loggingFetch: undefined,
}))

import { createLanguageModelBasic } from '@/backend/lib/chat/provider-factory'
import { gpt6LunaModel, gpt61TerraModel } from '@/lib/chat/models/openai'

const baseModel = {
  model: 'test-model',
  owned_by: 'openai',
} as any

describe('createLanguageModelBasic', () => {
  beforeEach(() => {
    mockCreateOpenAI.mockReset()
    mockCreateAnthropic.mockReset()
    mockCreateGoogleGenerativeAI.mockReset()
    mockCreateLitellm.mockReset()
    mockCreatePerplexity.mockReset()
    mockCreateVertex.mockReset()

    mockCreateOpenAI.mockReturnValue({ responses: vi.fn() })
    mockCreateAnthropic.mockReturnValue({ languageModel: vi.fn() })
    mockCreateGoogleGenerativeAI.mockReturnValue({ languageModel: vi.fn() })
    mockCreateLitellm.mockReturnValue({ languageModel: vi.fn() })
    mockCreatePerplexity.mockReturnValue({ languageModel: vi.fn() })
    mockCreateVertex.mockReturnValue({ languageModel: vi.fn() })
  })

  test('adds x-litellm-customer-id on logiclecloud OpenAI requests', () => {
    createLanguageModelBasic(
      {
        providerType: 'logiclecloud',
        apiKey: 'api-key',
        endPoint: 'https://proxy.example.com',
        provisioned: false,
      } as any,
      { ...baseModel, owned_by: 'openai' },
      { user: 'customer-1' }
    )

    expect(mockCreateOpenAI).toHaveBeenCalledWith(
      expect.objectContaining({
        headers: { 'x-litellm-customer-id': 'customer-1' },
      })
    )
  })

  test('adds x-litellm-customer-id on logiclecloud Anthropic requests', () => {
    createLanguageModelBasic(
      {
        providerType: 'logiclecloud',
        apiKey: 'api-key',
        endPoint: 'https://proxy.example.com',
        provisioned: false,
      } as any,
      { ...baseModel, owned_by: 'anthropic' },
      { user: 'customer-1' }
    )

    expect(mockCreateAnthropic).toHaveBeenCalledWith(
      expect.objectContaining({
        baseURL: 'https://proxy.example.com/v1',
        headers: { 'x-litellm-customer-id': 'customer-1' },
      })
    )
  })

  test('adds x-litellm-customer-id on logiclecloud Gemini requests', () => {
    createLanguageModelBasic(
      {
        providerType: 'logiclecloud',
        apiKey: 'api-key',
        endPoint: 'https://proxy.example.com',
        provisioned: false,
      } as any,
      { ...baseModel, owned_by: 'gemini' },
      { user: 'customer-1' }
    )

    expect(mockCreateGoogleGenerativeAI).toHaveBeenCalledWith(
      expect.objectContaining({
        headers: { 'x-litellm-customer-id': 'customer-1' },
      })
    )
  })

  test('adds x-litellm-customer-id on logiclecloud Perplexity requests', () => {
    createLanguageModelBasic(
      {
        providerType: 'logiclecloud',
        apiKey: 'api-key',
        endPoint: 'https://proxy.example.com',
        provisioned: false,
      } as any,
      { ...baseModel, owned_by: 'perplexity' },
      { user: 'customer-1' }
    )

    expect(mockCreateLitellm).toHaveBeenCalledWith(
      expect.objectContaining({
        baseURL: 'https://proxy.example.com',
        headers: { 'x-litellm-customer-id': 'customer-1' },
      })
    )
  })

  test('adds x-litellm-customer-id on generic logiclecloud LiteLLM requests', () => {
    createLanguageModelBasic(
      {
        providerType: 'logiclecloud',
        apiKey: 'api-key',
        endPoint: 'https://proxy.example.com',
        provisioned: false,
      } as any,
      { ...baseModel, owned_by: 'meta' },
      { user: 'customer-1' }
    )

    expect(mockCreateLitellm).toHaveBeenCalledWith(
      expect.objectContaining({
        headers: { 'x-litellm-customer-id': 'customer-1' },
      })
    )
  })

  test('does not add LiteLLM headers on direct provider requests', () => {
    createLanguageModelBasic(
      {
        providerType: 'openai',
        apiKey: 'api-key',
        provisioned: false,
      } as any,
      { ...baseModel, owned_by: 'openai' },
      { user: 'customer-1' }
    )

    expect(mockCreateOpenAI).toHaveBeenCalledWith(
      expect.not.objectContaining({
        headers: expect.anything(),
      })
    )
  })

  test.each([gpt6LunaModel, gpt61TerraModel])(
    'sends reasoning options directly to OpenAI for $model',
    async (model) => {
      const { createOpenAI } =
        await vi.importActual<typeof import('@ai-sdk/openai')>('@ai-sdk/openai')
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
        return new Response('', { headers: { 'Content-Type': 'text/event-stream' } })
      })
      mockCreateOpenAI.mockImplementation((options) => createOpenAI({ ...options, fetch }))

      const languageModel = createLanguageModelBasic(
        {
          providerType: 'openai',
          name: 'Test provider',
          apiKey: 'api-key',
          provisioned: false,
        },
        model
      )

      await languageModel.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
        providerOptions: {
          openai: { store: false, reasoningEffort: 'low', reasoningSummary: 'auto' },
        },
      })

      const body = fetch.mock.lastCall?.[1]?.body
      expect(JSON.parse(String(body))).toMatchObject({
        model: model.model,
        store: false,
        reasoning: { effort: 'low', summary: 'auto' },
        include: ['reasoning.encrypted_content'],
      })
    }
  )
})
