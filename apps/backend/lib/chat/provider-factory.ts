import * as ai from 'ai'
import { LanguageModelV3, ProviderV2 } from '@ai-sdk/provider'
import * as openai from '@ai-sdk/openai'
import * as anthropic from '@ai-sdk/anthropic'
import * as google from '@ai-sdk/google'
import * as vertex from '@ai-sdk/google-vertex'
import * as perplexity from '@ai-sdk/perplexity'
import * as litellm from '@/lib/chat/litellm'
import { JWTInput } from 'google-auth-library'
import { expandEnv } from 'templates'
import env from '@/lib/env'
import { loggingFetch } from '@/lib/logging'
import { LlmModel } from '@/lib/chat/models'
import { ProviderConfig } from '@/types/provider'
import { EchoLanguageModel } from './echo-language-model'

type CreateLanguageModelOptions = {
  user?: string
}

export type AssistantReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'

export const geminiThinkingConfigFromReasoningEffort = (
  modelId: string,
  reasoningEffort: AssistantReasoningEffort
):
  | { thinkingLevel: AssistantReasoningEffort; includeThoughts: true }
  | { thinkingBudget: number; includeThoughts: true } => {
  if (modelId.includes('gemini-3')) {
    return { thinkingLevel: reasoningEffort, includeThoughts: true }
  }
  // Gemini 2.5 models use a budget; 0 disables thinking.
  return {
    thinkingBudget:
      reasoningEffort === 'none'
        ? 0
        : reasoningEffort === 'high'
        ? 8192
        : reasoningEffort === 'medium'
        ? 4096
        : 1024,
    includeThoughts: true,
  }
}

export function createLanguageModelBasic(
  params: ProviderConfig,
  model: LlmModel,
  options: CreateLanguageModelOptions = {}
): LanguageModelV3 {
  const fetch = env.dumpLlmConversation ? loggingFetch : undefined
  switch (params.providerType) {
    case 'openai':
      return openai
        .createOpenAI({
          apiKey: params.provisioned ? expandEnv(params.apiKey) : params.apiKey,
          fetch,
        })
        .responses(model.model)
    case 'anthropic':
      return anthropic
        .createAnthropic({
          apiKey: params.provisioned ? expandEnv(params.apiKey) : params.apiKey,
          fetch,
        })
        .languageModel(model.model)
    case 'perplexity':
      return perplexity
        .createPerplexity({
          apiKey: params.provisioned ? expandEnv(params.apiKey) : params.apiKey,
          fetch,
        })
        .languageModel(model.model)
    case 'gcp-vertex': {
      let credentials: JWTInput
      try {
        credentials = JSON.parse(
          params.provisioned ? expandEnv(params.credentials) : params.credentials
        ) as JWTInput
      } catch {
        throw new Error('Invalid gcp configuration, it must be a JSON object')
      }
      return vertex
        .createVertex({
          location: 'us-central1',
          project: credentials.project_id,
          googleAuthOptions: {
            credentials: credentials,
          },
          fetch,
        })
        .languageModel(model.model)
    }
    case 'google-ai-studio':
      return google
        .createGoogleGenerativeAI({
          apiKey: params.provisioned ? expandEnv(params.apiKey) : params.apiKey,
          headers: options.user ? { 'x-litellm-customer-id': options.user } : undefined,
          fetch,
        })
        .languageModel(model.model)
    case 'logiclecloud': {
      if (model.owned_by === 'openai') {
        return openai
          .createOpenAI({
            apiKey: params.provisioned ? expandEnv(params.apiKey) : params.apiKey,
            baseURL: params.endPoint,
            headers: options.user ? { 'x-litellm-customer-id': options.user } : undefined,
            fetch,
          })
          .responses(`openai/${model.model}`)
      } else if (model.owned_by === 'anthropic') {
        return anthropic
          .createAnthropic({
            apiKey: params.provisioned ? expandEnv(params.apiKey) : params.apiKey,
            baseURL: `${params.endPoint}/v1`,
            headers: options.user ? { 'x-litellm-customer-id': options.user } : undefined,
            fetch,
          })
          .languageModel(model.model)
      } else if (model.owned_by === 'gemini' || model.owned_by === 'google') {
        return google
          .createGoogleGenerativeAI({
            apiKey: params.provisioned ? expandEnv(params.apiKey) : params.apiKey,
            baseURL: `${params.endPoint}/gemini/v1beta`,
            headers: options.user ? { 'x-litellm-customer-id': options.user } : undefined,
            fetch,
          })
          .languageModel(model.model)
      } else {
        return litellm
          .createLitellm({
            name: 'litellm',
            apiKey: params.provisioned ? expandEnv(params.apiKey) : params.apiKey,
            baseURL: params.endPoint,
            headers: options.user ? { 'x-litellm-customer-id': options.user } : undefined,
            fetch,
          })
          .languageModel(model.model)
      }
    }
    case 'mock': {
      if (!env.allowMockProvider) {
        throw new Error('Mock provider is not enabled (set ALLOW_MOCK_PROVIDER=1)')
      }
      return new EchoLanguageModel()
    }
    default: {
      throw new Error('Unknown provider type')
    }
  }
}

export function createLanguageModel(
  params: ProviderConfig,
  model: LlmModel,
  options: CreateLanguageModelOptions = {}
): LanguageModelV3 {
  const languageModel = createLanguageModelBasic(params, model, options)
  if (model.owned_by === 'perplexity') {
    // LiteLLM models follow an older version of the interface. wrapProvider converts
    // them, while wrapLanguageModel would lose their token counts.
    const provider = { languageModel: () => languageModel } as unknown as ProviderV2
    return ai
      .wrapProvider({
        provider,
        languageModelMiddleware: ai.extractReasoningMiddleware({ tagName: 'think' }),
      })
      .languageModel(model.model)
  }
  return languageModel
}
