import * as ai from 'ai'
import type { LanguageModelV3 } from '@ai-sdk/provider'
import type { LlmModel } from '@/lib/chat/models'
import { logger } from '@/lib/logging'
import { countModelMessageTokens } from './prompt-token-counter'

/** The keys of the texts that explain a failure to the user. The frontend translates them. */
export const llmFailureText = {
  requestTooLarge: 'chat-request-too-large',
  rateLimit: 'chat-rate-limit-reached',
  other: 'chat-model-failure',
} as const

/**
 * How far over the limit an estimate must be before the request is not sent. The estimate can be
 * too high, and stopping a request that would have worked is worse than sending one that the
 * provider refuses: that refusal is explained in the same way.
 */
const estimateTolerance = 1.25

export class RequestTooLargeError extends Error {
  constructor(
    readonly estimatedTokens: number,
    readonly limit: number
  ) {
    super(`The request is estimated at ${estimatedTokens} tokens, over the limit of ${limit}`)
    this.name = 'RequestTooLargeError'
  }
}

/**
 * Counts what is really sent: a file sent as such is not text, whatever its size.
 * The limit is the one of the model, because the one of the assistant only says how much history
 * to keep. It counts when it is higher: it then corrects what is known about the model.
 */
export const ensureRequestFitsModel = async (
  model: LlmModel,
  tokenLimit: number,
  messages: ai.ModelMessage[]
) => {
  if (!model.context_length) return
  const limit = Math.max(model.context_length, tokenLimit)
  let estimatedTokens = 0
  try {
    for (const message of messages) estimatedTokens += await countModelMessageTokens(model, message)
  } catch (error) {
    // There is no estimate for the images of some models. They work all the same.
    logger.warn('Sending a request whose size cannot be estimated', error)
    return
  }
  if (estimatedTokens > limit * estimateTolerance) {
    throw new RequestTooLargeError(estimatedTokens, limit)
  }
}

const tooLargeTexts = [
  // LiteLLM, since it tells this case apart
  /This request alone is estimated at/i,
  /ContextWindowExceeded/i,
  // OpenAI
  /Request too large/i,
  /maximum context length/i,
  /context_length_exceeded/i,
  /exceeds the context window/i,
  // Anthropic
  /prompt is too long/i,
  // Google
  /input token count.*exceeds the maximum number of tokens/i,
]

/**
 * LiteLLM refuses with a rate limit also a request that alone exceeds the tokens per minute of
 * every deployment. It is that case when no deployment has any recorded use in this minute.
 * A zero is not enough: it is also what LiteLLM writes when it could not read the use.
 */
const exceedsUnusedDeployments = (text: string) => {
  const uses = [...text.matchAll(/'current_[tr]pm': ([^,}]+)/g)]
  return (
    /No deployments available/i.test(text) &&
    uses.length > 0 &&
    uses.every(([, use]) => use === 'None')
  )
}

const isRequestTooLarge = (error: unknown): boolean => {
  if (!(error instanceof Error)) return false
  const call = ai.APICallError.isInstance(error) ? error : undefined
  if (call?.statusCode === 413) return true
  // The message is only "Bad Request" when the SDK does not recognize the format of the answer.
  const text = `${error.message}\n${call?.responseBody ?? ''}`
  return tooLargeTexts.some((known) => known.test(text)) || exceedsUnusedDeployments(text)
}

/** The error of the last attempt, which has the details that the one about the retries lacks. */
export const lastAttemptError = (error: unknown): unknown =>
  ai.RetryError.isInstance(error) ? error.lastError : error

/**
 * What the user is told. Behind a LiteLLM proxy a message can name deployments, limits and keys of
 * whoever runs it, so it never gets here. The log has it.
 */
export const explainLlmFailure = (error: Error, isBehindProxy: boolean): string => {
  const cause = lastAttemptError(error)
  if (isRequestTooLarge(cause)) return llmFailureText.requestTooLarge
  if (ai.APICallError.isInstance(cause) && cause.statusCode === 429) return llmFailureText.rateLimit
  return isBehindProxy ? llmFailureText.other : error.message
}

/** The SDK retries every 429, but a request that is too large fails every time. */
export const withoutUselessRetries = (model: LanguageModelV3): LanguageModelV3 =>
  new Proxy(model, {
    get(target, property) {
      if (property !== 'doStream') return Reflect.get(target, property)
      return async (options: Parameters<LanguageModelV3['doStream']>[0]) => {
        try {
          return await target.doStream(options)
        } catch (error) {
          if (!ai.APICallError.isInstance(error) || !isRequestTooLarge(error)) throw error
          const { message, cause } = error
          throw new ai.APICallError({ ...error, message, cause, isRetryable: false })
        }
      }
    },
  })
