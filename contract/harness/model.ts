import { randomUUID } from 'node:crypto'
import { type Client, parseSse } from './client'
import { createConversation, userMessage } from './fixtures'
import { eventStream, json, type UpstreamReply, type UpstreamRequest } from './upstream'

const RESPONSE = {
  id: 'resp_1',
  object: 'response',
  created_at: 1767225600,
  model: 'upstream-model',
  status: 'completed',
  output: [],
}

const USAGE = {
  input_tokens: 11,
  input_tokens_details: { cached_tokens: 4 },
  output_tokens: 7,
  output_tokens_details: { reasoning_tokens: 0 },
  total_tokens: 18,
}

export const openAiStream = (items: Record<string, unknown>[]) =>
  eventStream(
    [
      { type: 'response.created', response: { ...RESPONSE, status: 'in_progress' } },
      ...items,
      { type: 'response.completed', response: { ...RESPONSE, usage: USAGE } },
    ].map((data) => ({ event: data.type as string, data }))
  )

export const openAiAnswer = (text: string): UpstreamReply => {
  const item = { type: 'message', id: 'msg_1', role: 'assistant' }
  return openAiStream([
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
  ])
}

const openAiToolCalls = (calls: { name: string; args: unknown }[]): UpstreamReply =>
  openAiStream(
    calls.flatMap(({ name, args }, index) => {
      const id = index + 1
      const item = { type: 'function_call', id: `fc_${id}`, call_id: `call_${id}`, name }
      const text = JSON.stringify(args)
      return [
        {
          type: 'response.output_item.added',
          output_index: index,
          item: { ...item, status: 'in_progress', arguments: '' },
        },
        {
          type: 'response.function_call_arguments.delta',
          item_id: item.id,
          output_index: index,
          delta: text,
        },
        {
          type: 'response.output_item.done',
          output_index: index,
          item: { ...item, status: 'completed', arguments: text },
        },
      ]
    })
  )

const textsOf = (content: any): string[] =>
  typeof content === 'string' ? [content] : content.map(({ text }: any) => text ?? '')

/**
 * Plays a model that does what the user says: a message such as
 * `{"call":"WebSearch","args":{"query":"x"}}` becomes that tool call, and
 * `{"calls":[...]}` one call after the other, `{"parallel":[...]}` all of them at once. Then, as to any other message, the
 * answer is "Done".
 */
export const obedientModel = ({ body }: UpstreamRequest): UpstreamReply => {
  const lastUser = body.input.findLastIndex(({ role }: any) => role === 'user')
  // Attachments add their own parts next to what the user wrote.
  const request = textsOf(body.input[lastUser].content).find((text) => /^\{"(calls?|parallel)"/.test(text))
  if (!request) return openAiAnswer('Done')
  const order = JSON.parse(request)
  const done = body.input.slice(lastUser).filter(({ type }: any) => type === 'function_call').length
  const turns: { call: string; args: unknown }[][] = order.parallel
    ? [order.parallel]
    : (order.calls ?? [order]).map((call: any) => [call])
  const next = turns[done]
  if (!next) return openAiAnswer('Done')
  const calls: { name: string; args: unknown }[] = []
  for (const { call, args } of next) {
    // Function names are exposed with the name of the tool in front.
    const tool = (body.tools ?? []).find(({ name }: any) => name === call || name?.endsWith(call))
    if (!tool) return openAiAnswer(`No tool called ${call}`)
    calls.push({ name: tool.name, args })
  }
  return openAiToolCalls(calls)
}

/** The answer to a request that did not ask for a stream. */
export const openAiText = (text: string): UpstreamReply =>
  json({
    ...RESPONSE,
    output: [
      {
        type: 'message',
        id: 'msg_1',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text, annotations: [] }],
      },
    ],
    usage: USAGE,
  })

export const isModelRequest = ({ path }: UpstreamRequest) => path === '/openai/v1/responses'

/** Has the obedient model call a tool, and returns what the user and the model receive. */
export const callTool = async (
  user: Client,
  requests: UpstreamRequest[],
  assistantId: string,
  call: string,
  args: unknown,
  overrides: Record<string, unknown> = {}
) => {
  requests.length = 0
  const conversationId = await createConversation(user, assistantId, call)
  const content = JSON.stringify({ call, args })
  const messageId = randomUUID()
  const reply = await user.post(
    '/api/chat',
    userMessage(conversationId, messageId, content, overrides)
  )
  if (reply.status !== 200) throw new Error(reply.text)
  const modelRequests = requests.filter(isModelRequest)
  const outputs = (modelRequests.at(-1)?.body.input ?? [])
    .filter((item: any) => item.type === 'function_call_output')
    .map((item: any) => parseJson(item.output))
  return {
    conversationId,
    reply,
    events: (parseSse(reply.text) as { data: any }[]).map(({ data }) => data),
    /** What the services were asked, without the traffic with the model. */
    serviceRequests: requests.filter((request) => !isModelRequest(request)),
    modelRequests,
    /** The result as the model reads it. */
    output: outputs[0],
  }
}

/** Has the obedient model make several calls in one turn, and returns what it reads back. */
export const callTools = async (
  user: Client,
  requests: UpstreamRequest[],
  assistantId: string,
  calls: { call: string; args: unknown }[]
) => {
  requests.length = 0
  const conversationId = await createConversation(user, assistantId, 'calls')
  const content = JSON.stringify({ calls })
  const reply = await user.post('/api/chat', userMessage(conversationId, randomUUID(), content))
  if (reply.status !== 200) throw new Error(reply.text)
  const outputs: unknown[] = requests
    .filter(isModelRequest)
    .at(-1)
    ?.body.input.filter((item: any) => item.type === 'function_call_output')
    .map((item: any) => parseJson(item.output))
  if (outputs?.length !== calls.length) throw new Error(`Calls not made: ${reply.text}`)
  return outputs
}

const parseJson = (value: unknown) => {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}
