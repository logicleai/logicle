import { ProviderConfig } from '@/types/provider'
import * as dto from '@/types/dto'
import env from '@/lib/env'
import * as ai from 'ai'
import { LanguageModelV3 } from '@ai-sdk/provider'
import * as anthropic from '@ai-sdk/anthropic'
import * as openai from '@ai-sdk/openai'
import * as litellm from '@/lib/chat/litellm'

import { ClientSink } from './ClientSink'
import { ToolUiLinkImpl } from './ToolUiLinkImpl'
import { ChatState } from './ChatState'
import {
  ToolFunction,
  ToolFunctions,
  ToolImplementation,
  ToolNative,
  ToolUILink,
  type ToolRequestContext,
} from '@/lib/chat/tools'
import { captureToolRequestContext } from './toolRequestContext'
import { logger } from '@/lib/logging'
import { LlmModel, LlmModelCapabilities, modelSupportsReasoning } from '@/lib/chat/models'
import { claudeThinkingBudgetTokens } from '@/lib/chat/models/anthropic'
import { llmModels } from '@/lib/models'
import { z } from 'zod/v4'
import { ParameterValueAndDescription } from '@/models/user'
import {
  prepareConversationCostPlan,
  selectOptimalHistoryStartIndex,
  estimateHistoryMessageCosts,
  estimatePreambleTokens,
  type HistoryMessageCost,
} from '@/backend/lib/chat/token-estimator'

export { fillTemplate } from './preamble'
export type { PromptSegment } from './preamble'
export { ToolSetupError, UserVisibleError } from './exceptions'
export type { Usage } from './usage'

import {
  buildPreambleSegments,
  buildHistorySegments,
  buildPromptSegments,
  withBuiltinTools as withBuiltinToolsAsync,
  computeSystemPrompt as computeSystemPromptFn,
} from './preamble'
import {
  createLanguageModel,
  createLanguageModelBasic,
  geminiThinkingConfigFromReasoningEffort,
} from './provider-factory'
import {
  generateAndSendSummary,
  summarize,
  computeSafeSummary,
  findReasonableSummarizationBackend,
} from './summarizer'
import { ToolSetupError, UserVisibleError } from './exceptions'
import type { Usage } from './usage'
import {
  ensureRequestFitsModel,
  explainLlmFailure,
  lastAttemptError,
  llmFailureText,
  RequestTooLargeError,
  withoutUselessRetries,
} from './llm-failures'
import { SatelliteTool } from '../tools/satellite/implementation'
import type { PromptSegment } from './preamble'
import { prefixToolFunctionNames } from './toolFunctionNames'
import { moveSignatureToReasoningEnd } from './reasoning-signature'
import {
  planMessageCompression,
  resolveCompressionRetrievalMode,
  resolveCompressionUserQuery,
  resolveCompressionTriggerTokens,
  shouldPrefetchHistoricalContext,
} from './compression-planner'
import {
  buildCostEffectiveCompressionPlan,
  selectCompressionPromptCapabilities,
} from './compression-economics'

// Extract a message from:
// 1) chunk.error.message
// 2) chunk.error.error.message
// 3) plain objects (and also Error/string just in case)
function extractErrorMessage(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (value instanceof Error) return value.message

  if (typeof value === 'object' && value !== null) {
    const obj = value as Record<string, unknown>
    if (typeof obj.message === 'string') return obj.message
    const inner = obj.error
    if (typeof inner === 'object' && inner !== null) {
      const innerObj = inner as Record<string, unknown>
      if (typeof innerObj.message === 'string') return innerObj.message
    }
  }
  return undefined
}

export interface AssistantParams {
  model: string
  assistantId: string
  systemPrompt: string
  temperature: number
  tokenLimit: number
  reasoning_effort: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | null
  contextCompression: dto.ContextCompressionConfig
  /** Optional test/evaluation override; normal assistants leave tool selection on auto. */
  toolChoice?: ai.ToolChoice<Record<string, ai.Tool>>
  /** Optional test/evaluation sequence; normal assistants leave tool selection on auto. */
  toolChoiceSequence?: ai.ToolChoice<Record<string, ai.Tool>>[]
}

export type AssistantParamsSource = Pick<
  AssistantParams,
  'model' | 'systemPrompt' | 'temperature' | 'tokenLimit' | 'reasoning_effort'
> & {
  assistantId?: string
  id?: string
  contextCompression?: dto.ContextCompressionConfig | string | null
}

interface Options {
  saveMessage?: (message: dto.Message, usage?: Usage) => Promise<void>
  updateChatTitle?: (title: string) => Promise<void>
  userLanguage?: string
  user: string
  conversationId?: string
  requestContext?: ToolRequestContext
  requestMeta?: Record<string, unknown>
  rootOwner?: {
    type: 'CHAT' | 'USER' | 'ASSISTANT'
    id: string
  }
  debug?: boolean
  abortSignal?: AbortSignal
  disableAutoSummary?: boolean
  /** Interactive callers can persist a continuation request instead of failing at the limit. */
  requestContinuationOnStepLimit?: boolean
}

export class ChatAbortedError extends Error {
  constructor() {
    super('Chat run was aborted')
    this.name = 'ChatAbortedError'
  }
}

class ClientSinkImpl implements ClientSink {
  clientGone: boolean = false
  constructor(
    private controller: ReadableStreamDefaultController<string>,
    private conversationId: string
  ) {}

  enqueue(streamPart: dto.TextStreamPart) {
    if (this.clientGone) {
      logger.debug('Avoid sending message, as client is gone')
      return
    }
    try {
      this.controller.enqueue(`data: ${JSON.stringify(streamPart)} \n\n`)
    } catch (error) {
      const message = {
        error_type: 'Client_Related_Error',
        message: error instanceof Error ? error.message : '',
        conversationId: this.conversationId,
      }
      logger.warn('Client gone', message)
      this.clientGone = true
    }
  }
}

export class ChatAssistant {
  languageModel: LanguageModelV3
  saveMessage: (message: dto.Message, usage?: Usage) => Promise<void>
  updateChatTitle: (title: string) => Promise<void>
  debug: boolean
  llmModelCapabilities: LlmModelCapabilities
  functions: ToolFunctions
  functionToolIdMap: Map<string, string>
  setupError: string | undefined
  private forcedToolChoiceIndex = 0
  private requestContext?: ToolRequestContext

  constructor(
    private providerConfig: ProviderConfig,
    private assistantParams: AssistantParams,
    private llmModel: LlmModel,
    private tools: ToolImplementation[],
    private options: Options,
    private parameters: Record<string, ParameterValueAndDescription>,
    private knowledge: dto.AssistantFile[],
    computed: {
      functions: ToolFunctions
      functionToolIdMap: Map<string, string>
      setupError: string | undefined
    }
  ) {
    this.functions = computed.functions
    this.functionToolIdMap = computed.functionToolIdMap
    this.setupError = computed.setupError
    this.llmModel = llmModel
    this.llmModelCapabilities = this.llmModel.capabilities
    this.saveMessage = options.saveMessage || (async () => {})
    this.updateChatTitle = options.updateChatTitle || (async () => {})
    this.languageModel = ChatAssistant.createLanguageModel(providerConfig, llmModel, {
      user: options.user,
    })
    this.debug = options.debug ?? false
    this.requestContext = options.requestContext
  }

  // ---- Static factories ----

  static createLanguageModel = createLanguageModel
  static createLanguageModelBasic = createLanguageModelBasic

  static withBuiltinTools(tools: ToolImplementation[], llmModel: LlmModel) {
    return withBuiltinToolsAsync(tools, llmModel)
  }

  static async computeSystemPrompt(
    assistantParams: AssistantParams,
    tools: ToolImplementation[],
    parameters: Record<string, ParameterValueAndDescription>
  ): Promise<ai.SystemModelMessage> {
    return computeSystemPromptFn(assistantParams, tools, parameters)
  }

  static async buildPreambleSegments(
    params: Parameters<typeof buildPreambleSegments>[0]
  ): Promise<PromptSegment[]> {
    return buildPreambleSegments(params)
  }

  static async buildHistorySegments(
    ...args: Parameters<typeof buildHistorySegments>
  ): Promise<PromptSegment[]> {
    return buildHistorySegments(...args)
  }

  static async buildPromptSegments(
    params: Parameters<typeof buildPromptSegments>[0]
  ): Promise<PromptSegment[]> {
    return buildPromptSegments(params)
  }

  static assistantParamsFrom(source: AssistantParamsSource): AssistantParams {
    return {
      assistantId: source.assistantId ?? source.id ?? '',
      model: source.model,
      systemPrompt: source.systemPrompt,
      temperature: source.temperature,
      tokenLimit: source.tokenLimit,
      reasoning_effort: source.reasoning_effort,
      contextCompression: (() => {
        if (typeof source.contextCompression !== 'string') return source.contextCompression ?? null
        try {
          return JSON.parse(source.contextCompression) as dto.ContextCompressionConfig
        } catch {
          return null
        }
      })(),
    }
  }

  static async computeFunctions(
    tools: ToolImplementation[],
    llmModel: LlmModel,
    context: {
      userId: string
      assistantId: string
      rootOwner?: {
        type: 'CHAT' | 'USER' | 'ASSISTANT'
        id: string
      }
    }
  ): Promise<{
    functions: ToolFunctions
    functionToolIdMap: Map<string, string>
    setupError: string | undefined
  }> {
    const satelliteHub = await import('@/lib/satellite/hub')
    const satelliteTools = Array.from(satelliteHub.connections.values())
      .filter((conn) => conn.kind === 'ephemeral' && conn.userId === context.userId)
      .map(SatelliteTool.fromConnection)

    const toolFunctionGroups = await Promise.all(
      [...tools, ...satelliteTools].map(async (tool) => {
        try {
          return { tool, functions: await tool.functions(llmModel, context), error: undefined }
        } catch (e) {
          logger.error(`Failed setting up tool "${tool.toolParams.name}"`, e)
          const message =
            e instanceof UserVisibleError
              ? e.message
              : `Tool "${tool.toolParams.name}" could not be initialized`
          return { tool, functions: {} as ToolFunctions, error: message }
        }
      })
    )

    const setupError = toolFunctionGroups.find((g) => g.error)?.error

    const functionToolIdMap = new Map<string, string>()
    const usedFunctionNames = new Set<string>()
    const toolFunctionEntries = toolFunctionGroups.flatMap(({ tool, functions }) => {
      const fns = env.tools.prefixFunctionNames
        ? prefixToolFunctionNames(functions, tool.toolParams.name, usedFunctionNames)
        : functions
      for (const fnName of Object.keys(fns)) {
        functionToolIdMap.set(fnName, tool.toolParams.id)
      }
      return Object.entries(fns)
    })

    return { functions: Object.fromEntries(toolFunctionEntries), functionToolIdMap, setupError }
  }

  static async build(
    providerConfig: ProviderConfig,
    assistantParams: AssistantParams,
    parameters: Record<string, ParameterValueAndDescription>,
    tools: ToolImplementation[],
    files: dto.AssistantFile[],
    options: Options
  ) {
    const llmModel = llmModels.find(
      (m) => m.id === assistantParams.model && m.provider === providerConfig.providerType
    )
    if (!options.user) {
      throw new Error('Authenticated user is required to build ChatAssistant')
    }
    if (!llmModel) {
      throw new Error(
        `Can't find model ${assistantParams.model} for provider ${providerConfig.providerType}`
      )
    }
    if (assistantParams.contextCompression) {
      const { ContextRetrievePlugin } = await import('../tools/context-retrieve/implementation')
      const retrievalMode = resolveCompressionRetrievalMode(
        assistantParams.contextCompression.retrievalMode
      )
      tools = [
        ...tools,
        new ContextRetrievePlugin(
          {
            id: 'context-retrieve',
            provisioned: false,
            name: 'context-retrieve',
            promptFragment:
              retrievalMode === 'prefetch'
                ? "\nContext compression may replace older content with summaries. It changes historical context only: preserve the current user request exactly, including quantities, names, negations, and requested actions; do not silently improve, reinterpret, or omit its details. For translation or drafting requests, provide the faithful requested version first; put any safety or style advice in a separate note instead of changing the requested wording. Excerpts marked [AUTOMATICALLY RETRIEVED FOR THE CURRENT REQUEST] have already been recovered from the original context: use them directly and do not call a retrieval tool again when they answer the request. If the answer is not already present in visible context and those excerpts are absent or insufficient, call this context-retrieve tool's search(query, id) with focused terms, then use get_file(id) or get_message(id) only if necessary. Never guess an omitted value. If the current user message only sets a response format, language, or style preference (for example, asking for only a table of differences), acknowledge that preference and do not retrieve or answer an earlier request.\n"
                : "\nContext compression may replace older attachments, tool outputs, or long messages with a short summary that includes an id. It changes historical context only: preserve the current user request exactly, including quantities, names, negations, and requested actions; do not silently improve, reinterpret, or omit its details. For translation or drafting requests, provide the faithful requested version first; put any safety or style advice in a separate note instead of changing the requested wording. If a user's request could depend on exact omitted content that is not already present in visible context, you MUST retrieve it before answering. First call this context-retrieve tool's search(query, id) with focused terms from the request; it returns small relevant excerpts from that message or file. Use get_file(id) or get_message(id) only if those excerpts are insufficient. Never guess, and never merely say that an omitted value is unavailable without making the retrieval call. When no id is known, search(query) searches the conversation. If the current user message only sets a response format, language, or style preference (for example, asking for only a table of differences), acknowledge that preference and do not retrieve or answer an earlier request.\n",
          },
          {}
        ),
      ]
    }
    tools = await ChatAssistant.withBuiltinTools(tools, llmModel)
    const computed = await ChatAssistant.computeFunctions(tools, llmModel, {
      userId: options.user,
      assistantId: assistantParams.assistantId,
      rootOwner: options.rootOwner
        ? options.rootOwner
        : options.conversationId
        ? { type: 'CHAT', id: options.conversationId }
        : undefined,
    })
    return new ChatAssistant(
      providerConfig,
      assistantParams,
      llmModel,
      tools,
      options,
      parameters,
      files,
      computed
    )
  }

  // ---- Instance methods ----

  private async maybeSendToolAuthRequest(
    chatState: ChatState,
    clientSink: ClientSink
  ): Promise<boolean> {
    this.throwIfAborted()
    for (const tool of this.tools) {
      if (!tool.getAuthRequest) continue
      const authRequest = await tool.getAuthRequest({ userId: this.options.user })
      if (!authRequest) continue
      const toolAuthMessage = chatState.appendMessage(chatState.createUserRequestMsg(authRequest))
      await this.saveMessage(toolAuthMessage)
      clientSink.enqueue({ type: 'message', msg: toolAuthMessage })
      return true
    }
    return false
  }

  async createAiTools(
    functions: ToolFunctions = this.functions
  ): Promise<Record<string, ai.Tool> | undefined> {
    if (Object.keys(functions).length === 0) return undefined
    return Object.fromEntries(
      (Object.entries(functions) as Array<[string, ToolFunction | ToolNative]>).map(
        ([name, value]) => {
          if (value.type === 'provider') {
            const tool: ai.Tool = {
              type: 'provider',
              id: value.id,
              args: value.args,
              inputSchema: z.any(),
            }
            return [name, tool]
          } else {
            const tool: ai.Tool = {
              description: value.description,
              inputSchema:
                value.parameters === undefined ? z.any() : ai.jsonSchema(value.parameters),
            }
            return [name, tool]
          }
        }
      )
    )
  }

  private providerOptions(
    _messages: ai.ModelMessage[],
    tools: ToolImplementation[] = this.tools
  ): Record<string, any> | undefined {
    const assistantParams = this.assistantParams
    const options = this.options
    const vercelProviderType = this.languageModel.provider
    const providerOptions = Object.fromEntries(
      tools.flatMap((tool) =>
        tool.providerOptions ? Object.entries(tool.providerOptions(this.llmModel)) : []
      )
    )
    if (
      vercelProviderType === 'google.generative-ai' ||
      vercelProviderType === 'google.vertex' ||
      vercelProviderType === 'vertex'
    ) {
      const reasoningEffort = modelSupportsReasoning(this.llmModel)
        ? assistantParams.reasoning_effort ?? this.llmModel.defaultReasoning ?? null
        : null
      const thinkingConfig =
        reasoningEffort === null
          ? undefined
          : geminiThinkingConfigFromReasoningEffort(this.llmModel.model, reasoningEffort)
      const googleProviderOptions = {
        ...providerOptions,
        ...(thinkingConfig ? { thinkingConfig } : {}),
      }
      if (Object.keys(googleProviderOptions).length === 0) return undefined
      return vercelProviderType === 'google.vertex' || vercelProviderType === 'vertex'
        ? { vertex: googleProviderOptions }
        : { google: googleProviderOptions }
    } else if (vercelProviderType === 'openai.responses') {
      return {
        openai: {
          store: false,
          user: options.user,
          ...(env.chat.disableParallelToolCalls ? { parallelToolCalls: false } : {}),
          ...(modelSupportsReasoning(this.llmModel)
            ? {
                // The SDK's model detection does not recognize LiteLLM's openai/ prefix.
                forceReasoning:
                  this.providerConfig.providerType === 'logiclecloud' ? true : undefined,
                reasoningSummary: 'auto',
                reasoningEffort:
                  assistantParams.reasoning_effort ?? this.llmModel.defaultReasoning ?? null,
              }
            : {}),
          ...(this.llmModelCapabilities.promptCaching && env.promptCaching.openai !== 'none'
            ? { promptCacheRetention: env.promptCaching.openai }
            : {}),
        } satisfies openai.OpenAIResponsesProviderOptions,
      }
    } else if (vercelProviderType === 'openai.chat') {
      if (modelSupportsReasoning(this.llmModel)) {
        return {
          openai: {
            reasoningEffort: assistantParams.reasoning_effort,
          },
        }
      }
    } else if (vercelProviderType === 'litellm.chat') {
      const litellmOptions: litellm.LitellmProviderOptions = { ...providerOptions }
      if (modelSupportsReasoning(this.llmModel) && this.assistantParams.reasoning_effort) {
        litellmOptions.reasoningEffort = this.assistantParams.reasoning_effort
      }
      litellmOptions.user = options.user
      return { litellm: litellmOptions }
    } else if (vercelProviderType === 'anthropic.messages') {
      return {
        anthropic: {
          ...(env.chat.disableParallelToolCalls ? { disableParallelToolUse: true } : {}),
          ...providerOptions,
          ...((claudeThinkingBudgetTokens(assistantParams.reasoning_effort ?? undefined) ?? 0) >
            0 && modelSupportsReasoning(this.llmModel)
            ? {
                thinking: {
                  type: 'enabled',
                  budgetTokens: claudeThinkingBudgetTokens(
                    assistantParams.reasoning_effort ?? undefined
                  )!,
                },
              }
            : {}),
          ...(this.llmModelCapabilities.promptCaching &&
          env.promptCaching.anthropic.automatic !== 'none'
            ? { cacheControl: { type: 'ephemeral', ttl: env.promptCaching.anthropic.automatic } }
            : {}),
        } satisfies anthropic.AnthropicProviderOptions,
      }
    }
    return undefined
  }

  async truncateChat(
    messages: dto.Message[],
    historyCosts?: HistoryMessageCost[],
    tools: ToolImplementation[] = this.tools
  ) {
    if (messages.length === 0) return messages
    let assistantTokens: number
    let draftTokens: number
    let historyMessageCosts: HistoryMessageCost[]
    if (historyCosts !== undefined) {
      assistantTokens = await estimatePreambleTokens({
        assistantParams: this.assistantParams,
        model: this.llmModel,
        tools,
        parameters: this.parameters,
        knowledgeFiles: this.knowledge,
      })
      draftTokens = 0
      historyMessageCosts = historyCosts
    } else {
      const { plan } = await prepareConversationCostPlan({
        assistantParams: this.assistantParams,
        model: this.llmModel,
        tools,
        parameters: this.parameters,
        knowledgeFiles: this.knowledge,
        history: messages,
      })
      assistantTokens = plan.assistantTokens
      draftTokens = plan.draftTokens
      historyMessageCosts = plan.historyMessageCosts
    }
    const startIndex = selectOptimalHistoryStartIndex(
      messages,
      historyMessageCosts,
      assistantTokens,
      draftTokens,
      this.assistantParams.tokenLimit
    )
    if (startIndex > 0) {
      const totalTokens =
        assistantTokens +
        draftTokens +
        historyMessageCosts.slice(startIndex).reduce((s, e) => s + e.tokens, 0)
      if (totalTokens <= this.assistantParams.tokenLimit) {
        logger.info(
          `Truncating chat: estimated token count ${totalTokens} within limit of ${this.assistantParams.tokenLimit} after dropping ${startIndex} messages`
        )
      } else {
        logger.info(
          `Truncating chat: latest user turn still exceeds limit of ${this.assistantParams.tokenLimit}`
        )
      }
    }
    return messages.slice(startIndex)
  }

  async computeLlmMessages(messages: dto.Message[]): Promise<ai.ModelMessage[]> {
    const segments = await ChatAssistant.buildPromptSegments({
      assistantParams: this.assistantParams,
      llmModel: this.llmModel,
      languageModel: this.languageModel,
      tools: this.tools,
      parameters: this.parameters,
      knowledge: this.knowledge,
      messages,
      principal: { userId: this.options.user },
    })
    return segments.map((segment) => segment.message)
  }

  private applyAnthropicCacheBreakpoint(message: ai.ModelMessage): void {
    const ttl = env.promptCaching.anthropic.preamble
    const cacheControl = { type: 'ephemeral', ...(ttl !== 'none' ? { ttl } : {}) } as const
    if (message.role === 'system') {
      message.providerOptions = {
        ...message.providerOptions,
        anthropic: { ...(message.providerOptions?.anthropic as object | undefined), cacheControl },
      }
    } else if (message.role === 'user' || message.role === 'assistant') {
      const parts = Array.isArray(message.content) ? message.content : undefined
      if (parts && parts.length > 0) {
        const last = parts[parts.length - 1]! as { providerOptions?: Record<string, unknown> }
        last.providerOptions = {
          ...last.providerOptions,
          anthropic: {
            ...(last.providerOptions?.anthropic as object | undefined),
            cacheControl,
          },
        }
      }
    }
  }

  async invokeLlm(messages: dto.Message[]) {
    this.throwIfAborted()
    const compression = this.assistantParams.contextCompression
    let promptMessages = messages
    let historyCosts: HistoryMessageCost[] | undefined
    let compressionApplied = false
    if (compression) {
      const triggerAtTokens = resolveCompressionTriggerTokens(compression.triggerAtTokens)
      historyCosts = await estimateHistoryMessageCosts(this.llmModel, messages)
      const estimatedTokens = historyCosts.reduce((sum, cost) => sum + cost.tokens, 0)
      const shouldCompress =
        estimatedTokens >= triggerAtTokens && shouldPrefetchHistoricalContext(messages)
      if (shouldCompress) {
        const decisions = planMessageCompression(messages, compression.preset, {
          keepRecentTurns: compression.keepRecentTurns,
        })
        const userQuery = resolveCompressionUserQuery(messages)
        const plan = await buildCostEffectiveCompressionPlan({
          messages,
          decisions,
          model: this.llmModel,
          historyCostsBefore: historyCosts,
          application: {
            prefetchQuery:
              resolveCompressionRetrievalMode(compression.retrievalMode) === 'prefetch'
                ? userQuery
                : undefined,
            attachmentContinuationQuery: userQuery,
          },
        })
        promptMessages = plan.messages
        historyCosts = plan.historyCostsAfter
        compressionApplied = plan.applied
      }
    }
    const forcedToolChoice =
      this.assistantParams.toolChoiceSequence?.[this.forcedToolChoiceIndex] ??
      (this.forcedToolChoiceIndex === 0 ? this.assistantParams.toolChoice : undefined)
    let { tools: promptTools, functions: promptFunctions } = selectCompressionPromptCapabilities({
      tools: this.tools,
      functions: this.functions,
      functionToolIdMap: this.functionToolIdMap,
      compressionConfigured: compression !== null,
      compressionApplied,
    })
    // A test/evaluation may require a specific first-step tool call even when the economic guard
    // would otherwise omit context-retrieve from this particular prompt. Production assistants
    // leave toolChoice unset, so this does not alter the normal compression policy.
    if (
      forcedToolChoice &&
      typeof forcedToolChoice === 'object' &&
      forcedToolChoice.type === 'tool'
    ) {
      const forcedFunction = this.functions[forcedToolChoice.toolName]
      if (forcedFunction && !promptFunctions[forcedToolChoice.toolName]) {
        promptFunctions = { ...promptFunctions, [forcedToolChoice.toolName]: forcedFunction }
        const forcedToolId = this.functionToolIdMap.get(forcedToolChoice.toolName)
        const forcedTool = this.tools.find((tool) => tool.toolParams.id === forcedToolId)
        if (forcedTool && !promptTools.some((tool) => tool.toolParams.id === forcedToolId)) {
          promptTools = [...promptTools, forcedTool]
        }
      }
    }
    const truncatedChat = await this.truncateChat(promptMessages, historyCosts, promptTools)

    const preambleSegments = await buildPreambleSegments({
      assistantParams: this.assistantParams,
      llmModel: this.llmModel,
      tools: promptTools,
      parameters: this.parameters,
      knowledge: this.knowledge,
    })
    const historySegments = await buildHistorySegments(
      truncatedChat,
      this.llmModel,
      this.languageModel,
      { userId: this.options.user }
    )

    const isAnthropic = this.languageModel.provider === 'anthropic.messages'
    if (
      isAnthropic &&
      this.llmModelCapabilities.promptCaching &&
      env.promptCaching.anthropic.preamble !== 'none' &&
      preambleSegments.length > 0
    ) {
      this.applyAnthropicCacheBreakpoint(preambleSegments[preambleSegments.length - 1]!.message)
    }

    const llmMessages = [...preambleSegments, ...historySegments].map((s) => s.message)
    await ensureRequestFitsModel(this.llmModel, this.assistantParams.tokenLimit, llmMessages)
    const tools = await this.createAiTools(promptFunctions)
    const providerOptions = this.providerOptions(llmMessages, promptTools)
    const toolChoice = forcedToolChoice ? (this.forcedToolChoiceIndex++, forcedToolChoice) : 'auto'
    let maxOutputTokens = minOptional(this.llmModel.maxOutputTokens, env.chat.maxOutputTokens)
    if (maxOutputTokens && isAnthropic) {
      const anthropicProviderOptions = providerOptions?.anthropic as
        | anthropic.AnthropicProviderOptions
        | undefined
      const budgetTokens =
        anthropicProviderOptions?.thinking?.type === 'enabled'
          ? anthropicProviderOptions.thinking.budgetTokens
          : undefined
      if (budgetTokens) maxOutputTokens -= budgetTokens
    }
    return ai.streamText({
      maxOutputTokens,
      model: withoutUselessRetries(this.languageModel),
      messages: llmMessages,
      tools: this.llmModelCapabilities.function_calling ? { ...tools } : undefined,
      toolChoice:
        this.llmModelCapabilities.function_calling && Object.keys(promptFunctions).length !== 0
          ? toolChoice
          : undefined,
      temperature:
        modelSupportsReasoning(this.llmModel) || this.llmModelCapabilities.temperature === false
          ? undefined
          : this.assistantParams.temperature,
      providerOptions,
      experimental_transform: [
        moveSignatureToReasoningEnd,
        ai.smoothStream({ delayInMs: 20, chunking: 'word' }),
      ],
      abortSignal: this.options.abortSignal,
    })
  }

  private throwIfAborted() {
    if (this.options.abortSignal?.aborted) {
      throw new ChatAbortedError()
    }
  }

  private isAbortedError(error: unknown) {
    return (
      error instanceof ChatAbortedError ||
      this.options.abortSignal?.aborted === true ||
      (error instanceof Error && error.name === 'AbortError')
    )
  }

  async processUserMessageWithSink(chatHistory: dto.Message[], clientSink: ClientSink) {
    const chatState = new ChatState(chatHistory)
    this.requestContext ??= captureToolRequestContext(
      chatHistory,
      this.options.user,
      this.options.conversationId ?? chatState.conversationId
    )
    try {
      // Evaluation probes may force a short tool-choice sequence. Once it is exhausted, resume the
      // normal auto policy so the model can answer instead of calling the same tool forever.
      this.forcedToolChoiceIndex = 0
      this.throwIfAborted()
      const userMessage = chatHistory[chatHistory.length - 1]
      if (userMessage.role === 'user-response') {
        const userRequestMessage = chatHistory.find((m) => m.id === userMessage.parent)!
        if (userRequestMessage.role !== 'user-request') {
          throw new Error('Parent message is not a user-request')
        }
        const request = userRequestMessage.request
        if (request.type === 'tool-step-limit') {
          if (userMessage.allow) {
            await this.invokeLlmAndProcessResponse(chatState, clientSink)
          }
          return
        }
        if (request.type === 'mcp-oauth') {
          const pendingAction = request.pendingAction
          if (pendingAction) {
            const toolMsg = chatState.appendMessage(chatState.createToolMsg())
            clientSink.enqueue({ type: 'message', msg: toolMsg })
            const result = !userMessage.allow
              ? ({
                  type: 'error-text',
                  value: 'MCP authentication was denied.',
                } satisfies dto.ToolCallResultOutput)
              : pendingAction.result
              ? pendingAction.result
              : await this.invokeFunctionByName(
                  pendingAction.toolCall,
                  userMessage,
                  chatState,
                  new ToolUiLinkImpl(clientSink, chatState, this.debug)
                )
            const part: dto.ToolCallResultPart = {
              type: 'tool-result',
              toolCallId: pendingAction.toolCall.toolCallId,
              toolName: pendingAction.toolCall.toolName,
              result,
            }
            chatState.applyStreamPart({ type: 'part', part })
            const updatedToolMsg = chatState.getLastMessageAssert<dto.ToolMessage>('tool')
            await this.saveMessage(updatedToolMsg)
            clientSink.enqueue({ type: 'part', part })
            await this.invokeLlmAndProcessResponse(chatState, clientSink)
            return
          } else {
            if (!userMessage.allow) {
              const assistantMessage = chatState.appendMessage(chatState.createEmptyAssistantMsg())
              const errorPart: dto.ErrorPart = {
                type: 'error',
                error: 'MCP authentication was denied.',
              }
              chatState.applyStreamPart({ type: 'part', part: errorPart })
              const updatedAssistantMessage =
                chatState.getLastMessageAssert<dto.AssistantMessage>('assistant')
              await this.saveMessage(updatedAssistantMessage)
              clientSink.enqueue({ type: 'message', msg: assistantMessage })
              clientSink.enqueue({ type: 'part', part: errorPart })
              return
            }
            await this.invokeLlmAndProcessResponse(chatState, clientSink)
            return
          }
        }
        if (
          request.type === 'tool-call-authorization' ||
          request.type === 'tool-call-authorization-multiple'
        ) {
          const toolCalls =
            request.type === 'tool-call-authorization-multiple'
              ? request.toolCalls
              : [{ toolCallId: request.toolCallId, toolName: request.toolName, args: request.args }]
          const toolMsg = chatState.appendMessage(chatState.createToolMsg())
          clientSink.enqueue({ type: 'message', msg: toolMsg })
          const executeOne = async (toolCall: dto.ToolCall) => {
            this.throwIfAborted()
            const toolUILink = new ToolUiLinkImpl(clientSink, chatState, this.debug)
            const funcResult = await this.invokeFunctionByName(
              toolCall,
              userMessage,
              chatState,
              toolUILink
            )
            const part: dto.ToolCallResultPart = {
              type: 'tool-result',
              toolCallId: toolCall.toolCallId,
              toolName: toolCall.toolName,
              result: funcResult,
            }
            chatState.applyStreamPart({ type: 'part', part })
            clientSink.enqueue({ type: 'part', part })
          }
          await Promise.all(toolCalls.map(executeOne))
          const updatedToolMsg = chatState.getLastMessageAssert<dto.ToolMessage>('tool')
          await this.saveMessage(updatedToolMsg)
        }
      }
      if (userMessage.role !== 'user-response') {
        const sentPreflight = await this.maybeSendToolAuthRequest(chatState, clientSink)
        if (sentPreflight) return
      }
      await this.invokeLlmAndProcessResponse(chatState, clientSink)
    } catch (error) {
      if (this.isAbortedError(error)) {
        throw new ChatAbortedError()
      }
      this.logInternalError(chatState, 'LLM invocation failure', error)
      // Always surface a terminal error part: a silently closed stream leaves
      // the client spinner running forever.
      const message = error instanceof UserVisibleError ? error.message : 'Internal error'
      clientSink.enqueue({ type: 'part', part: { type: 'error', error: message } })
    }
  }

  async sendUserMessageAndStreamResponse(
    chatHistory: dto.Message[]
  ): Promise<ReadableStream<string>> {
    return new ReadableStream<string>({
      start: async (streamController) => {
        const clientSink = new ClientSinkImpl(streamController, chatHistory[0].conversationId)
        try {
          await this.processUserMessageWithSink(chatHistory, clientSink)
        } catch (error) {
          if (!this.isAbortedError(error)) {
            this.logInternalError(new ChatState(chatHistory), 'LLM invocation failure', error)
            const message = error instanceof UserVisibleError ? error.message : 'Internal error'
            clientSink.enqueue({ type: 'part', part: { type: 'error', error: message } })
          }
        } finally {
          streamController.close()
        }
      },
    })
  }

  async invokeFunction(
    toolCall: dto.ToolCall,
    func: ToolFunction,
    chatState: ChatState,
    toolUILink: ToolUILink
  ): Promise<dto.ToolCallResultOutput> {
    try {
      this.throwIfAborted()
      const args = toolCall.args
      const conversationId = this.options.conversationId ?? chatState.conversationId
      logger.info(`Invoking tool '${toolCall.toolName}'`, { args })
      const result = await func.invoke({
        llmModel: this.llmModel,
        messages: chatState.chatHistory,
        assistantId: this.assistantParams.assistantId,
        userId: this.options.user,
        conversationId,
        requestContext: this.requestContext,
        requestMeta: this.options.requestMeta,
        rootOwner:
          this.options.rootOwner ??
          (conversationId ? { type: 'CHAT', id: conversationId } : undefined),
        toolCallId: toolCall.toolCallId,
        toolName: toolCall.toolName,
        params: args,
        uiLink: toolUILink,
        debug: this.debug,
      })
      logger.info(`Invoked tool '${toolCall.toolName}'`, { result })
      return result
    } catch (e) {
      this.logInternalError(chatState, `Failed invoking tool "${toolCall.toolName}"`, e)
      const errorMessage = e instanceof Error ? e.message : 'Tool invocation failed'
      return {
        type: 'error-text',
        value: errorMessage,
      }
    }
  }

  async invokeFunctionByName(
    toolCall: dto.ToolCall,
    toolCallAuthResponse: dto.UserResponse,
    chatState: ChatState,
    toolUILink: ToolUILink
  ): Promise<dto.ToolCallResultOutput> {
    const functionDef = this.functions[toolCall.toolName]
    if (!functionDef) {
      return { type: 'error-text', value: `No such function: ${functionDef}` }
    } else if (!toolCallAuthResponse.allow) {
      return { type: 'error-text', value: `User denied access to function` }
    } else if (functionDef.type === 'provider') {
      return { type: 'error-text', value: `Can't invoke a provider defined tool` }
    } else {
      return await this.invokeFunction(toolCall, functionDef, chatState, toolUILink)
    }
  }

  logInternalError(chatState: ChatState, message: string, error: unknown) {
    logger.error(message, {
      error_type: 'Internal_Error',
      backend_type: this.providerConfig.providerType,
      model: this.assistantParams.model,
      cause: error instanceof Error ? error.message : '',
      conversationId: chatState.conversationId,
    })
  }

  logLlmFailure(chatState: ChatState, error: ai.AISDKError) {
    const base = {
      error_type: 'Backend_API_Error',
      backend_type: this.providerConfig.providerType,
      model: this.assistantParams.model,
      message: error.message,
      conversationId: chatState.conversationId,
    }
    const cause = lastAttemptError(error)
    if (ai.APICallError.isInstance(cause)) {
      logger.error('LLM invocation failure', {
        ...base,
        status_code: cause.statusCode,
        responseHeaders: cause.responseHeaders,
        responseBody: cause.responseBody,
      })
    } else {
      logger.error('LLM invocation failure', base)
    }
  }

  async invokeLlmAndProcessResponse(chatState: ChatState, clientSink: ClientSink) {
    const setupError = this.setupError
    if (setupError) {
      const assistantMessage = chatState.appendMessage(chatState.createEmptyAssistantMsg())
      clientSink.enqueue({ type: 'message', msg: assistantMessage })
      const errorPart: dto.ErrorPart = { type: 'error', error: setupError }
      chatState.applyStreamPart({ type: 'part', part: errorPart })
      clientSink.enqueue({ type: 'part', part: errorPart })
      const updatedMsg = chatState.getLastMessageAssert<dto.AssistantMessage>('assistant')
      await this.saveMessage(updatedMsg)
      return
    }

    const generateSummary =
      !this.options.disableAutoSummary &&
      env.chat.autoSummary.enable &&
      chatState.chatHistory.length === 1
    const receiveStreamIntoMessage = async (
      stream: ai.StreamTextResult<Record<string, ai.Tool>, any>
    ): Promise<Usage | undefined> => {
      let usage: Usage | undefined
      for await (const chunk of stream.fullStream) {
        this.throwIfAborted()
        if (env.dumpLlmConversation && chunk.type !== 'text-delta') {
          logger.warn('SDK chunk', { type: chunk.type })
        }

        if (chunk.type === 'start') {
          // do nothing
        } else if (chunk.type === 'start-step' || chunk.type === 'finish-step') {
          // do nothing
        } else if (
          chunk.type === 'tool-input-start' ||
          chunk.type === 'tool-input-end' ||
          chunk.type === 'tool-input-delta'
        ) {
          // do nothing
        } else if (chunk.type === 'tool-call') {
          const toolId = this.functionToolIdMap.get(chunk.toolName)
          const googleMeta = chunk.providerMetadata?.google ?? chunk.providerMetadata?.vertex
          const thoughtSignature =
            typeof googleMeta?.thoughtSignature === 'string'
              ? googleMeta.thoughtSignature
              : undefined
          const toolCall: dto.ToolCallPart | dto.BuiltinToolCallPart = {
            type: chunk.providerExecuted ? 'builtin-tool-call' : 'tool-call',
            toolName: chunk.toolName,
            args: chunk.input,
            toolCallId: chunk.toolCallId,
            ...(toolId ? { toolId } : {}),
            ...(thoughtSignature ? { thoughtSignature } : {}),
          }
          chatState.applyStreamPart({ type: 'part', part: toolCall })
          clientSink.enqueue({ type: 'part', part: toolCall })
        } else if (chunk.type === 'tool-result') {
          const toolCall: dto.BuiltinToolCallResultPart = {
            type: 'builtin-tool-result',
            toolName: chunk.toolName,
            toolCallId: chunk.toolCallId,
            result: chunk.output,
          }
          chatState.applyStreamPart({ type: 'part', part: toolCall })
          clientSink.enqueue({ type: 'part', part: toolCall })
        } else if (chunk.type === 'text-start') {
          const streamingMsg = chatState.chatHistory[chatState.chatHistory.length - 1]
          if (streamingMsg?.role !== 'assistant') {
            throw new Error('Received text start but no active assistant message')
          }
          if (
            streamingMsg.parts.length === 0 ||
            streamingMsg.parts[streamingMsg.parts.length - 1].type !== 'text'
          ) {
            const part: dto.TextPart = { type: 'text', text: '' }
            chatState.applyStreamPart({ type: 'part', part })
            clientSink.enqueue({ type: 'part', part })
          }
        } else if (chunk.type === 'text-end') {
          // do nothing
        } else if (chunk.type === 'text-delta') {
          const delta = chunk.text
          const streamingMsg = chatState.chatHistory[chatState.chatHistory.length - 1]
          if (streamingMsg?.role !== 'assistant') {
            throw new Error('Received text but no active assistant message')
          }
          if (streamingMsg.parts.length === 0) {
            throw new Error('Received text before text start')
          }
          const lastPart = streamingMsg.parts[streamingMsg.parts.length - 1]
          if (lastPart.type !== 'text') {
            throw new Error('Received text, but last block is not text')
          }
          chatState.applyStreamPart({ type: 'text', text: delta })
          clientSink.enqueue({ type: 'text', text: delta })
        } else if (chunk.type === 'reasoning-start') {
          const streamingMsg = chatState.chatHistory[chatState.chatHistory.length - 1]
          if (streamingMsg?.role !== 'assistant') {
            throw new Error('Received reasoning start but no active assistant message')
          }
          const part: dto.ReasoningPart = { type: 'reasoning', reasoning: '' }
          chatState.applyStreamPart({ type: 'part', part })
          clientSink.enqueue({ type: 'part', part })
        } else if (chunk.type === 'reasoning-end') {
          const signature = chunk.providerMetadata?.anthropic?.signature
          if (typeof signature === 'string' && signature) chatState.signReasoning(signature)
        } else if (chunk.type === 'reasoning-delta') {
          const delta = chunk.text
          const streamingMsg = chatState.chatHistory[chatState.chatHistory.length - 1]
          if (streamingMsg?.role !== 'assistant') {
            throw new Error('Received reasoning but no active assistant message')
          }
          if (streamingMsg.parts.length === 0) {
            throw new Error('Received reasoning before reasoning start')
          }
          const lastPart = streamingMsg.parts[streamingMsg.parts.length - 1]
          if (lastPart.type !== 'reasoning') {
            logger.warn('Ignoring reasoning delta, last block is not reasoning')
            continue
          }
          chatState.applyStreamPart({ type: 'reasoning', reasoning: delta })
          clientSink.enqueue({ type: 'reasoning', reasoning: delta })
        } else if (chunk.type === 'finish') {
          const totalUsageWithDetails = chunk.totalUsage
          const totalTokens = totalUsageWithDetails.totalTokens ?? 0
          const inputTokens = totalUsageWithDetails.inputTokens ?? 0
          const outputTokens =
            totalUsageWithDetails.outputTokens ?? Math.max(totalTokens - inputTokens, 0)
          usage = {
            totalTokens,
            inputTokens,
            outputTokens,
            inputTokenDetails: totalUsageWithDetails.inputTokenDetails,
            outputTokenDetails: totalUsageWithDetails.outputTokenDetails,
          }
          if (chunk.finishReason === 'error') {
            throw new ai.AISDKError({
              name: 'error_chunk',
              message: chunk.rawFinishReason ?? 'LLM sent an error finish chunk',
            })
          }
          chatState.applyStreamPart({ type: 'finish', finishReason: chunk.finishReason })
          clientSink.enqueue({ type: 'finish', finishReason: chunk.finishReason })
        } else if (chunk.type === 'error') {
          if (ai.AISDKError.isInstance(chunk.error)) {
            throw chunk.error
          } else {
            const msg = extractErrorMessage(chunk.error)
            throw new ai.AISDKError({
              name: 'error_chunk',
              message: msg ?? 'LLM sent an error chunk',
              cause: chunk.error,
            })
          }
        } else if (chunk.type === 'source') {
          const citation: dto.Citation = {
            title: chunk.title ?? '',
            summary: '',
            url: chunk.sourceType === 'url' ? chunk.url : '',
          }
          chatState.applyStreamPart({ type: 'citations', citations: [citation] })
          clientSink.enqueue({ type: 'citations', citations: [citation] })
        } else {
          logger.warn(`LLM sent an unexpected chunk of type ${chunk.type}`)
        }
      }
      return usage
    }

    let iterationCount = 0
    let complete = false
    while (!complete) {
      this.throwIfAborted()
      if (iterationCount++ >= env.chat.maxToolIterations) {
        if (!this.options.requestContinuationOnStepLimit) {
          throw new Error('Iteration count exceeded')
        }
        const continuationRequest = chatState.appendMessage(
          chatState.createUserRequestMsg({
            type: 'tool-step-limit',
            maxIterations: env.chat.maxToolIterations,
          })
        )
        await this.saveMessage(continuationRequest)
        clientSink.enqueue({ type: 'message', msg: continuationRequest })
        break
      }

      const historySnapshot = chatState.chatHistory
      const assistantResponse = chatState.appendMessage(chatState.createEmptyAssistantMsg())
      clientSink.enqueue({ type: 'message', msg: assistantResponse })

      let usage: Usage | undefined
      try {
        const responseStream = await this.invokeLlm(historySnapshot)
        usage = await receiveStreamIntoMessage(responseStream)
      } catch (e) {
        if (e instanceof ChatAbortedError || this.isAbortedError(e)) {
          throw new ChatAbortedError()
        } else if (e instanceof ToolSetupError) {
          this.logInternalError(chatState, e.message, e)
          const errorPart: dto.ErrorPart = {
            type: 'error',
            error: `The tool "${e.toolName}" could not be initialized.`,
          }
          chatState.applyStreamPart({ type: 'part', part: errorPart })
          clientSink.enqueue({ type: 'part', part: errorPart })
        } else if (e instanceof RequestTooLargeError) {
          logger.error('LLM request not sent, it is too large', {
            error_type: 'Request_Too_Large',
            backend_type: this.providerConfig.providerType,
            model: this.assistantParams.model,
            estimatedTokens: e.estimatedTokens,
            limit: e.limit,
            conversationId: chatState.conversationId,
          })
          const errorPart: dto.ErrorPart = { type: 'error', error: llmFailureText.requestTooLarge }
          chatState.applyStreamPart({ type: 'part', part: errorPart })
          clientSink.enqueue({ type: 'part', part: errorPart })
        } else if (ai.AISDKError.isInstance(e)) {
          this.logLlmFailure(chatState, e)
          const isBehindProxy = this.providerConfig.providerType === 'logiclecloud'
          const errorPart: dto.ErrorPart = {
            type: 'error',
            error: explainLlmFailure(e, isBehindProxy),
          }
          chatState.applyStreamPart({ type: 'part', part: errorPart })
          clientSink.enqueue({ type: 'part', part: errorPart })
        } else {
          this.logInternalError(chatState, 'LLM invocation failure', e)
          clientSink.enqueue({ type: 'part', part: { type: 'error', error: 'Internal error' } })
          chatState.applyStreamPart({
            type: 'part',
            part: { type: 'error', error: 'Internal error' },
          })
        }
      } finally {
        const updatedAssistantResponse =
          chatState.getLastMessageAssert<dto.AssistantMessage>('assistant')
        await this.saveMessage(updatedAssistantResponse, usage)
        if (usage) {
          clientSink.enqueue({
            type: 'usage',
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            totalTokens: usage.totalTokens,
            inputTokenDetails: usage.inputTokenDetails as
              | {
                  noCacheTokens?: number
                  cacheReadTokens?: number
                  cacheWriteTokens?: number
                }
              | undefined,
          })
        }
      }

      const functions = this.functions
      const updatedAssistantResponse =
        chatState.getLastMessageAssert<dto.AssistantMessage>('assistant')
      const toolCallParts = updatedAssistantResponse.parts.filter((b) => b.type === 'tool-call')
      // Calls to functions we don't know (e.g. a stale name replayed from an old
      // conversation) get a synthetic error result instead of failing the run,
      // so the LLM can see the mistake and retry with a valid name.
      const unknownToolCalls = toolCallParts.filter((toolCall) => !functions[toolCall.toolName])
      const nonNativeToolCalls = toolCallParts.filter((toolCall) => {
        const implementation = functions[toolCall.toolName]
        return implementation !== undefined && implementation.type !== 'provider'
      })
      if (nonNativeToolCalls.length === 0 && unknownToolCalls.length === 0) {
        complete = true
        break
      }

      // Pass 1: custom auth (non-batchable) — pause on the first tool that triggers it.
      for (const toolCall of nonNativeToolCalls) {
        this.throwIfAborted()
        const implementation = functions[toolCall.toolName] as ToolFunction
        if (!implementation) throw new Error(`No such function: ${toolCall.toolName}`)

        if (implementation.auth) {
          const conversationId = this.options.conversationId ?? chatState.conversationId
          const authRequest = await implementation.auth({
            llmModel: this.llmModel,
            messages: chatState.chatHistory,
            assistantId: this.assistantParams.assistantId,
            userId: this.options.user,
            rootOwner:
              this.options.rootOwner ??
              (conversationId ? { type: 'CHAT', id: conversationId } : undefined),
            toolCallId: toolCall.toolCallId,
            toolName: toolCall.toolName,
            params: toolCall.args,
            debug: this.debug,
          })
          if (authRequest) {
            const toolCallAuthMessage = chatState.appendMessage(
              chatState.createUserRequestMsg(authRequest)
            )
            await this.saveMessage(toolCallAuthMessage)
            clientSink.enqueue({ type: 'message', msg: toolCallAuthMessage })
            complete = true
            break
          }
        }
      }

      if (!complete) {
        // Pass 2: requireConfirm — batch ALL tool calls into one authorization request.
        const confirmRequired = nonNativeToolCalls.some(
          (tc) => (functions[tc.toolName] as ToolFunction).requireConfirm
        )
        if (confirmRequired) {
          const request: dto.ToolCallAuthorizationRequestMultiple = {
            type: 'tool-call-authorization-multiple',
            toolCalls: nonNativeToolCalls.map((tc) => ({
              toolCallId: tc.toolCallId,
              toolName: tc.toolName,
              args: tc.args,
            })),
          }
          const toolCallAuthMessage = chatState.appendMessage(
            chatState.createUserRequestMsg(request)
          )
          await this.saveMessage(toolCallAuthMessage)
          clientSink.enqueue({ type: 'message', msg: toolCallAuthMessage })
          complete = true
        }
      }

      if (complete) break

      this.throwIfAborted()

      // All tool calls cleared — execute them in parallel.
      const toolMessage = chatState.appendMessage(chatState.createToolMsg())
      clientSink.enqueue({ type: 'message', msg: toolMessage })

      for (const toolCall of unknownToolCalls) {
        logger.warn(`LLM called unknown function "${toolCall.toolName}"`)
        const part: dto.ToolCallResultPart = {
          type: 'tool-result',
          toolCallId: toolCall.toolCallId,
          toolName: toolCall.toolName,
          result: {
            type: 'error-text',
            value: `No such function: ${toolCall.toolName}. Available functions: ${Object.keys(
              functions
            ).join(', ')}`,
          },
        }
        chatState.applyStreamPart({ type: 'part', part })
        clientSink.enqueue({ type: 'part', part })
      }

      const executeToolCall = async (toolCall: dto.ToolCallPart) => {
        this.throwIfAborted()
        const implementation = functions[toolCall.toolName] as ToolFunction
        const toolUILink = new ToolUiLinkImpl(clientSink, chatState, this.debug)
        const funcResult = await this.invokeFunction(
          toolCall,
          implementation,
          chatState,
          toolUILink
        )
        const part: dto.ToolCallResultPart = {
          type: 'tool-result',
          toolCallId: toolCall.toolCallId,
          toolName: toolCall.toolName,
          result: funcResult,
        }
        chatState.applyStreamPart({ type: 'part', part })
        clientSink.enqueue({ type: 'part', part })
      }

      await Promise.all(nonNativeToolCalls.map(executeToolCall))
      const updatedToolMessage = chatState.getLastMessageAssert<dto.ToolMessage>('tool')
      await this.saveMessage(updatedToolMessage)
    }

    if (generateSummary) {
      await generateAndSendSummary(
        chatState.chatHistory,
        this.languageModel,
        this.options.userLanguage,
        this.updateChatTitle,
        (part) => clientSink.enqueue(part)
      )
    }
  }

  // Arrow wrappers preserve `this` context for external callbacks
  computeSafeSummary = (text: string) => computeSafeSummary(text)
  findReasonableSummarizationBackend = () => findReasonableSummarizationBackend()
  summarize = (userMsg: dto.Message, assistantMsg: dto.Message) =>
    summarize(userMsg, assistantMsg, this.languageModel, this.options.userLanguage)
}

function minOptional(a?: number, b?: number) {
  return a === undefined ? b : b === undefined ? a : Math.min(a, b)
}
