import { randomUUID } from 'node:crypto'
import { type Client, parseSse } from './client'
import { createConversation, userMessage } from './fixtures'
import { eventStream, type UpstreamReply, type UpstreamRequest } from './upstream'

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

const openAiStream = (items: Record<string, unknown>[]) =>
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

const openAiToolCall = (name: string, args: unknown): UpstreamReply => {
  const item = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name }
  const text = JSON.stringify(args)
  return openAiStream([
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { ...item, status: 'in_progress', arguments: '' },
    },
    {
      type: 'response.function_call_arguments.delta',
      item_id: 'fc_1',
      output_index: 0,
      delta: text,
    },
    {
      type: 'response.output_item.done',
      output_index: 0,
      item: { ...item, status: 'completed', arguments: text },
    },
  ])
}

const textsOf = (content: any): string[] =>
  typeof content === 'string' ? [content] : content.map(({ text }: any) => text ?? '')

/**
 * Plays a model that does what the user says: a message such as
 * `{"call":"WebSearch","args":{"query":"x"}}` becomes that tool call, and the
 * result of the call, like any other message, gets the answer "Done".
 */
export const obedientModel = ({ body }: UpstreamRequest): UpstreamReply => {
  const last = body.input.at(-1)
  if (last?.role !== 'user') return openAiAnswer('Done')
  // Attachments add their own parts next to what the user wrote.
  const request = textsOf(last.content).find((text) => text.startsWith('{"call":'))
  if (!request) return openAiAnswer('Done')
  const { call, args } = JSON.parse(request)
  // Function names are exposed with the name of the tool in front.
  const tool = (body.tools ?? []).find(({ name }: any) => name === call || name?.endsWith(call))
  return tool ? openAiToolCall(tool.name, args) : openAiAnswer(`No tool called ${call}`)
}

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
  const output = modelRequests
    .at(-1)
    ?.body.input.find((item: any) => item.type === 'function_call_output')?.output
  return {
    conversationId,
    reply,
    events: (parseSse(reply.text) as { data: any }[]).map(({ data }) => data),
    /** What the services were asked, without the traffic with the model. */
    serviceRequests: requests.filter((request) => !isModelRequest(request)),
    modelRequests,
    /** The result as the model reads it. */
    output: parseJson(output),
  }
}

const parseJson = (value: unknown) => {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}
