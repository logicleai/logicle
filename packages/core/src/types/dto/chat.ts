import {
  assistantDraftSchema,
  AssistantIdentification,
  assistantIdentificationSchema,
  assistantUsabilitySchema,
  AssistantUsability,
} from './assistant'
import { z } from 'zod'
import { JSONValue } from 'ai'
import { iso8601UtcDateTimeSchema } from './common'

export const conversationSchema = z.object({
  assistantId: z.string(),
  id: z.string(),
  name: z.string(),
  ownerId: z.string(),
  createdAt: iso8601UtcDateTimeSchema,
  lastMsgSentAt: iso8601UtcDateTimeSchema.nullable(),
}).meta({ id: 'Conversation' })

export type Conversation = z.infer<typeof conversationSchema>

export const insertableConversationSchema = conversationSchema.omit({
  id: true,
  createdAt: true,
  lastMsgSentAt: true,
  ownerId: true,
}).extend({
  // PostgreSQL cannot store NUL in text.
  name: z.string().refine((name) => !name.includes('\0'), 'Invalid character'),
}).meta({ id: 'InsertableConversation' })

export type InsertableConversation = z.infer<typeof insertableConversationSchema>

export const updateableConversationSchema = insertableConversationSchema
  .omit({
    assistantId: true,
  })
  .partial()
  .meta({ id: 'UpdateableConversation' })

export type UpdateableConversation = z.infer<typeof updateableConversationSchema>

export const conversationFragmentSchema = z.object({
  id: z.string(),
  lastMessageId: z.string(),
}).meta({ id: 'ConversationFragment' })

export type ConversationFragment = z.infer<typeof conversationFragmentSchema>

export type ConversationSharing = ConversationFragment

export const chatRunStatusSchema = z.enum(['running', 'completed', 'failed', 'stopped'])

export type ChatRunStatus = z.infer<typeof chatRunStatusSchema>

export const chatRunSchema = z.object({
  id: z.string(),
  conversationId: z.string(),
  ownerId: z.string(),
  requestMessageId: z.string(),
  status: chatRunStatusSchema,
  stopRequestedAt: iso8601UtcDateTimeSchema.nullable(),
  createdAt: iso8601UtcDateTimeSchema,
  updatedAt: iso8601UtcDateTimeSchema,
  completedAt: iso8601UtcDateTimeSchema.nullable(),
  lastEventSequence: z.number().int().nonnegative(),
  error: z.string().nullable(),
}).meta({ id: 'ChatRun' })

export type ChatRun = z.infer<typeof chatRunSchema>

export const activeChatRunResponseSchema = z
  .object({
    run: chatRunSchema.nullable(),
  })
  .meta({ id: 'ActiveChatRunResponse' })

export type ActiveChatRunResponse = z.infer<typeof activeChatRunResponseSchema>

export interface Attachment {
  id: string
  mimetype: string
  name: string
  size: number
}

export const ConversationWithFolderIdSchema = conversationSchema.extend({
  folderId: z.string().nullable(),
}).meta({ id: 'ConversationWithFolderId' })

export type ConversationWithFolderId = z.infer<typeof ConversationWithFolderIdSchema>

export const ConversationWithFolderSchema = ConversationWithFolderIdSchema.extend({
  assistant: assistantIdentificationSchema,
}).meta({ id: 'ConversationWithFolder' })

export const ConversationWithMessagesSchema = z.object({
  conversation: ConversationWithFolderIdSchema,
  messages: z.array(z.record(z.string(), z.unknown())) as unknown as z.ZodType<Message[]>,
}).meta({ id: 'ConversationWithMessages' })

export type ConversationWithFolder = z.infer<typeof ConversationWithFolderSchema>

export const conversationPageSchema = z
  .object({
    conversations: ConversationWithFolderSchema.array(),
    nextCursor: z.string().nullable(),
  })
  .meta({ id: 'ConversationPage' })

export type ConversationPage = z.infer<typeof conversationPageSchema>

export type ConversationWithMessages = z.infer<typeof ConversationWithMessagesSchema>

export interface ToolCall {
  toolCallId: string
  toolName: string
  args: Record<string, any>
  /** ID of the tool (from UserAssistant.tools) that registered this function */
  toolId?: string
  /** Gemini thinking-model thought signature; must be echoed back on subsequent turns */
  thoughtSignature?: string
}

export type ToolCallResultOutput =
  | {
      type: 'text'
      value: string
    }
  | {
      type: 'json'
      value: JSONValue
    }
  | {
      type: 'error-text'
      value: string
    }
  | {
      type: 'error-json'
      value: JSONValue
    }
  | {
      type: 'content'
      value: Array<
        | {
            type: 'text'
            text: string
          }
        | {
            type: 'file'
            id: string
            mimetype: string
            name: string
            size: number
            uiHidden?: boolean
          }
      >
    }

export interface ToolCallResult {
  toolCallId: string
  toolName: string
  result: ToolCallResultOutput
}

export type UserResponse = {
  allow: boolean
}

export type McpOAuthPendingAction = {
  toolCall: ToolCall
  result?: ToolCallResultOutput
}

export type McpOAuthUserRequest = {
  type: 'mcp-oauth'
  toolId: string
  toolName: string
  authorizationUrl: string
  topLevelNavigation: boolean
  status: 'missing' | 'expired' | 'unreadable'
  message?: string
  pendingAction?: McpOAuthPendingAction
}

export type ToolCallAuthorizationRequest = ToolCall & {
  type: 'tool-call-authorization'
  message?: string
}

export type ToolCallAuthorizationRequestMultiple = {
  type: 'tool-call-authorization-multiple'
  toolCalls: ToolCall[]
  message?: string
}

export type ToolStepLimitRequest = {
  type: 'tool-step-limit'
  maxIterations: number
}

export type UserRequest =
  | McpOAuthUserRequest
  | ToolCallAuthorizationRequest
  | ToolCallAuthorizationRequestMultiple
  | ToolStepLimitRequest

export type MessageRole =
  | 'user'
  | 'error'
  | 'assistant'
  | 'tool'
  | 'tool-result'
  | 'tool-call'
  | 'tool-debug'
  | 'tool-output'
  | 'tool-auth-request'
  | 'tool-auth-response'
  | 'user-request'
  | 'user-response'

export type FinishReason =
  | 'stop'
  | 'length'
  | 'content-filter'
  | 'tool-calls'
  | 'error'
  | 'other'

export interface BaseMessage {
  id: string
  conversationId: string
  parent: string | null
  sentAt: string
  version?: number | null
  citations?: Citation[]
}

export type UserMessage = BaseMessage & {
  content: string
  role: 'user'
  attachments: Attachment[]
  metadata?: Record<string, unknown>
}

export interface TextPart {
  type: 'text'
  text: string
}

export interface ReasoningPart {
  type: 'reasoning'
  reasoning: string
  reasoning_signature?: string
}

export type ToolCallPart = ToolCall & { type: 'tool-call' }

export type ToolCallResultPart = ToolCallResult & { type: 'tool-result' }

export type BuiltinToolCallPart = ToolCall & { type: 'builtin-tool-call' }

export type BuiltinToolCallResultPart = ToolCallResult & { type: 'builtin-tool-result' }

export type ErrorPart = {
  type: 'error'
  error: string
}

export type MessagePart =
  | TextPart
  | ReasoningPart
  | BuiltinToolCallPart
  | BuiltinToolCallResultPart
  | ToolCallPart
  | ToolCallResultPart
  | ErrorPart
  | DebugPart

export type AssistantMessagePart =
  | TextPart
  | ReasoningPart
  | ToolCallPart
  | BuiltinToolCallPart
  | BuiltinToolCallResultPart
  | ErrorPart
  | DebugPart

export type AssistantMessage = BaseMessage & {
  role: 'assistant'
  parts: AssistantMessagePart[]
  /** Why the model stopped generating this assistant response. */
  finishReason?: FinishReason
}

export type UserRequestMessage = BaseMessage & {
  role: 'user-request'
  request: UserRequest
}

export type UserResponseMessage = BaseMessage &
  UserResponse & {
    role: 'user-response'
  }

export interface DebugPart {
  type: 'debug'
  displayMessage: string
  data: Record<string, unknown>
}

type ToolMessagePart = DebugPart | ToolCallResultPart

export type ToolMessage = BaseMessage & {
  role: 'tool'
  parts: ToolMessagePart[]
}

export type Message =
  | UserMessage
  | AssistantMessage
  | UserRequestMessage
  | UserResponseMessage
  | ToolMessage

export type Citation =
  | string
  | {
      title: string
      summary: string
      url: string
      favicon?: string
    }
export type InsertableMessage = Omit<Message, 'id'>

/**
 * This is the payload of chat API
 */
interface TextStreamPartGeneric {
  type: string
}

interface TextStreamPartNewMessage extends TextStreamPartGeneric {
  type: 'message'
  msg: Message
}

interface TextStreamPartNewPart extends TextStreamPartGeneric {
  type: 'part'
  part: MessagePart
}

interface TextStreamPartText extends TextStreamPartGeneric {
  type: 'text'
  text: string
}

interface TextStreamPartReasoning extends TextStreamPartGeneric {
  type: 'reasoning'
  reasoning: string
}

interface TextStreamPartAttachment extends TextStreamPartGeneric {
  type: 'attachment'
  attachment: Attachment
}

interface TextStreamPartCitations extends TextStreamPartGeneric {
  type: 'citations'
  citations: Citation[]
}

interface TextStreamPartUserRequest extends TextStreamPartGeneric {
  type: 'user-request'
  request: UserRequestMessage
}

interface TextStreamPartSummary extends TextStreamPartGeneric {
  type: 'summary'
  summary: string
}

interface TextStreamPartFinish extends TextStreamPartGeneric {
  type: 'finish'
  finishReason: FinishReason
}

/** Emitted once per assistant turn, right after the LLM call finishes — carries the same token
 * counts already computed for DB persistence (see apps/backend/lib/chat/usage.ts's `Usage`), just
 * surfaced to the stream consumer too. Never mutates message history (see streamApply.ts). */
interface TextStreamPartUsage extends TextStreamPartGeneric {
  type: 'usage'
  inputTokens: number
  outputTokens: number
  totalTokens: number
  inputTokenDetails?: {
    noCacheTokens?: number
    cacheReadTokens?: number
    cacheWriteTokens?: number
  }
}

export type TextStreamPart =
  | TextStreamPartNewMessage
  | TextStreamPartNewPart
  | TextStreamPartText
  | TextStreamPartReasoning
  | TextStreamPartAttachment
  | TextStreamPartCitations
  | TextStreamPartUserRequest
  | TextStreamPartSummary
  | TextStreamPartFinish
  | TextStreamPartUsage

export const messageSchema = z.record(z.string(), z.unknown()) as unknown as z.ZodType<Message>

export const sharedConversationSchema = z.object({
  title: z.string(),
  assistant: assistantIdentificationSchema,
  assistantUsability: assistantUsabilitySchema.optional(),
  messages: messageSchema.array(),
}).meta({ id: 'SharedConversation' })
export type SharedConversation = {
  title: string
  assistant: AssistantIdentification
  assistantUsability?: AssistantUsability
  messages: Message[]
}

export const evaluateAssistantRequestSchema = z.object({
  assistant: assistantDraftSchema,
  messages: z.array(z.any()) as z.ZodType<Message[]>,
}).meta({ id: 'EvaluateAssistantRequest' })

export type EvaluateAssistantRequest = z.infer<typeof evaluateAssistantRequestSchema>
