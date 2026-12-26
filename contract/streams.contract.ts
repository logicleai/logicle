import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createConversation, userMessage } from './harness/fixtures'
import { openAiStream } from './harness/model'
import { temporaryRoot } from './harness/paths'
import { assistantWithTools, createTool } from './harness/tools'
import {
  describeUpstream,
  eventStream,
  json,
  startInternet,
  startUpstream,
  type UpstreamReply,
  type UpstreamRequest,
} from './harness/upstream'
import { expectReply, useWorld } from './harness/world'

/**
 * What a model streams besides plain text, in the language of every provider:
 * reasoning, tool calls, sources, and answers that go wrong halfway.
 */
type Part =
  | { reasoning: string }
  | { text: string }
  | { source: string }
  | { call: string; args: string; id?: string }
  | { error: string }

interface Dialect {
  name: string
  provider: string
  model: string
  isRequest: (request: UpstreamRequest) => boolean
  stream: (parts: Part[], end?: 'stop' | 'length' | 'filter' | 'none') => UpstreamReply
}

/** Providers cut arguments and texts anywhere. */
const halves = (text: string) => {
  const middle = Math.ceil(text.length / 2)
  return [text.slice(0, middle), text.slice(middle)].filter((half) => half !== '')
}

const named = (events: Record<string, any>[]) =>
  eventStream(events.map((data) => ({ event: data.type, data })))

const openai: Dialect = {
  name: 'openai',
  provider: 'openai',
  model: 'o-thinker',
  isRequest: ({ path }) => path.endsWith('/openai/v1/responses'),
  stream: (parts, end = 'stop') => {
    const events = parts.flatMap((part, output_index): Record<string, any>[] => {
      const item_id = `item_${output_index}`
      const at = { item_id, output_index }
      if ('error' in part) {
        return [
          {
            type: 'error',
            sequence_number: 9,
            error: { type: 'server_error', code: 'overloaded', message: part.error, param: null },
          },
        ]
      }
      if ('reasoning' in part) {
        const item = { type: 'reasoning', id: item_id, encrypted_content: null }
        const summary = [{ type: 'summary_text', text: part.reasoning }]
        return [
          { type: 'response.output_item.added', output_index, item: { ...item, summary: [] } },
          { type: 'response.reasoning_summary_part.added', ...at, summary_index: 0 },
          ...halves(part.reasoning).map((delta) => ({
            type: 'response.reasoning_summary_text.delta',
            ...at,
            summary_index: 0,
            delta,
          })),
          { type: 'response.reasoning_summary_part.done', ...at, summary_index: 0 },
          { type: 'response.output_item.done', output_index, item: { ...item, summary } },
        ]
      }
      if ('call' in part) {
        const call_id = part.id ?? `call_${output_index}`
        const item = { type: 'function_call', id: item_id, call_id, name: part.call }
        return [
          { type: 'response.output_item.added', output_index, item: { ...item, arguments: '' } },
          ...halves(part.args).map((delta) => ({
            type: 'response.function_call_arguments.delta',
            ...at,
            delta,
          })),
          {
            type: 'response.output_item.done',
            output_index,
            item: { ...item, arguments: part.args, status: 'completed' },
          },
        ]
      }
      const text = 'text' in part ? part.text : ''
      const annotations =
        'source' in part
          ? [{ type: 'url_citation', url: part.source, title: 'A page', start_index: 0, end_index: 1 }]
          : []
      const item = { type: 'message', id: item_id, role: 'assistant' }
      return [
        { type: 'response.output_item.added', output_index, item: { ...item, content: [] } },
        ...halves(text).map((delta) => ({
          type: 'response.output_text.delta',
          ...at,
          content_index: 0,
          delta,
        })),
        ...annotations.map((annotation, annotation_index) => ({
          type: 'response.output_text.annotation.added',
          ...at,
          content_index: 0,
          annotation_index,
          annotation,
        })),
        {
          type: 'response.output_item.done',
          output_index,
          item: { ...item, status: 'completed', content: [{ type: 'output_text', text, annotations }] },
        },
      ]
    })
    if (end === 'stop') return openAiStream(events)
    const response = { id: 'resp_1', created_at: 1767225600, model: 'upstream-model' }
    const reason = end === 'length' ? 'max_output_tokens' : 'content_filter'
    const usage = { input_tokens: 11, output_tokens: 7 }
    const incomplete = { ...response, incomplete_details: { reason }, usage }
    return named([
      { type: 'response.created', response },
      ...events,
      ...(end === 'none' ? [] : [{ type: 'response.incomplete', response: incomplete }]),
    ])
  },
}

const anthropic: Dialect = {
  name: 'anthropic',
  provider: 'anthropic',
  model: 'claude-thinker',
  isRequest: ({ path }) => path.endsWith('/messages'),
  stream: (parts, end = 'stop') => {
    const message = {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'upstream-model',
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 11, output_tokens: 1 },
    }
    const events = parts.flatMap((part, index): Record<string, any>[] => {
      const block = (content_block: Record<string, any>, deltas: Record<string, any>[]) => [
        { type: 'content_block_start', index, content_block },
        ...deltas.map((delta) => ({ type: 'content_block_delta', index, delta })),
        { type: 'content_block_stop', index },
      ]
      if ('error' in part) {
        return [{ type: 'error', error: { type: 'overloaded_error', message: part.error } }]
      }
      if ('reasoning' in part) {
        return block({ type: 'thinking', thinking: '', signature: '' }, [
          ...halves(part.reasoning).map((thinking) => ({ type: 'thinking_delta', thinking })),
          { type: 'signature_delta', signature: `signed:${part.reasoning}` },
        ])
      }
      if ('call' in part) {
        const id = part.id ?? `call_${index}`
        return block(
          { type: 'tool_use', id, name: part.call, input: {} },
          halves(part.args).map((partial_json) => ({ type: 'input_json_delta', partial_json }))
        )
      }
      if ('source' in part) {
        const results = [
          {
            type: 'web_search_result',
            url: part.source,
            title: 'A page',
            page_age: null,
            encrypted_content: 'sealed',
          },
        ]
        return block(
          { type: 'web_search_tool_result', tool_use_id: 'search_1', content: results },
          []
        )
      }
      return block(
        { type: 'text', text: '' },
        halves(part.text).map((text) => ({ type: 'text_delta', text }))
      )
    })
    const isCall = parts.some((part) => 'call' in part)
    const reasons = { stop: isCall ? 'tool_use' : 'end_turn', length: 'max_tokens', filter: 'refusal' }
    return named([
      { type: 'message_start', message },
      ...events,
      ...(end === 'none'
        ? []
        : [
            {
              type: 'message_delta',
              delta: { stop_reason: reasons[end], stop_sequence: null },
              usage: { output_tokens: 7 },
            },
            { type: 'message_stop' },
          ]),
    ])
  },
}

const google: Dialect = {
  name: 'google',
  provider: 'google-ai-studio',
  model: 'gemini-thinker',
  isRequest: ({ path }) => path.includes('GenerateContent'),
  stream: (parts, end = 'stop') => {
    const chunks = parts.flatMap((part): Record<string, any>[] => {
      const content = (piece: Record<string, any>) => ({
        candidates: [{ index: 0, content: { role: 'model', parts: [piece] } }],
      })
      if ('error' in part) {
        return [{ error: { code: 503, message: part.error, status: 'UNAVAILABLE' } }]
      }
      if ('reasoning' in part) {
        return halves(part.reasoning).map((text) => content({ text, thought: true }))
      }
      if ('call' in part) {
        // Arguments arrive as one object: a broken one cannot be expressed.
        const functionCall = { name: part.call, args: JSON.parse(part.args) }
        return [content({ functionCall, thoughtSignature: `signed:${part.call}` })]
      }
      if ('source' in part) {
        const groundingMetadata = {
          groundingChunks: [{ web: { uri: part.source, title: 'A page' } }],
        }
        return [{ candidates: [{ index: 0, groundingMetadata }] }]
      }
      return halves(part.text).map((text) => content({ text }))
    })
    const reasons = { stop: 'STOP', length: 'MAX_TOKENS', filter: 'SAFETY' }
    const usageMetadata = {
      promptTokenCount: 11,
      candidatesTokenCount: 5,
      thoughtsTokenCount: 2,
      totalTokenCount: 18,
    }
    const last = { candidates: [{ index: 0, finishReason: reasons[end as 'stop'] }], usageMetadata }
    return eventStream([...chunks, ...(end === 'none' ? [] : [last])].map((data) => ({ data })))
  },
}

const litellm: Dialect = {
  name: 'litellm',
  provider: 'logiclecloud',
  model: 'open-thinker',
  isRequest: ({ path }) => path.endsWith('/chat/completions'),
  stream: (parts, end = 'stop') => {
    const chunk = { id: 'chat_1', object: 'chat.completion.chunk', created: 1, model: 'upstream' }
    let index = 0
    const chunks = parts.flatMap((part): Record<string, any>[] => {
      const delta = (value: Record<string, any>) => ({ ...chunk, choices: [{ index: 0, delta: value }] })
      if ('error' in part) return [{ error: { message: part.error, type: 'server', code: '503' } }]
      if ('reasoning' in part) {
        return halves(part.reasoning).map((reasoning_content) => delta({ reasoning_content }))
      }
      if ('call' in part) {
        const at = { index: index++ }
        const id = part.id ?? `call_${at.index}`
        const start = { name: part.call, arguments: '' }
        return [
          delta({ tool_calls: [{ ...at, id, type: 'function', function: start }] }),
          ...halves(part.args).map((piece) =>
            delta({ tool_calls: [{ ...at, function: { arguments: piece } }] })
          ),
        ]
      }
      if ('source' in part) return [{ ...delta({}), citations: [part.source] }]
      return halves(part.text).map((content) => delta({ content }))
    })
    const isCall = parts.some((part) => 'call' in part)
    const reasons = { stop: isCall ? 'tool_calls' : 'stop', length: 'length', filter: 'content_filter' }
    const usage = {
      prompt_tokens: 11,
      completion_tokens: 7,
      total_tokens: 18,
      prompt_tokens_details: { cached_tokens: 4 },
      completion_tokens_details: { reasoning_tokens: 2 },
    }
    const last = {
      ...chunk,
      choices: [{ index: 0, delta: {}, finish_reason: reasons[end as 'stop'] }],
      usage,
    }
    return eventStream([
      ...[...chunks, ...(end === 'none' ? [] : [last])].map((data) => ({ data })),
      ...(end === 'none' ? [] : [{ data: '[DONE]' }]),
    ])
  },
}

const dialects = [openai, anthropic, google, litellm]
const isModelRequest = (request: UpstreamRequest) =>
  dialects.some((dialect) => dialect.isRequest(request))

/** What the model answers, one element per request. The last one repeats. */
let answers: UpstreamReply[] = []
const respond = (request: UpstreamRequest): UpstreamReply | Promise<UpstreamReply> => {
  if (!isModelRequest(request)) {
    const city = new URL(request.path, 'http://localhost').searchParams.get('city')
    const answer = json({ city, sky: 'clear' })
    // Results are listed as they arrive: Rome is always first.
    return city === 'Rome' ? answer : setTimeout(200, answer)
  }
  return answers.length > 1 ? (answers.shift() as UpstreamReply) : answers[0]
}
const upstream = await startUpstream(respond)
const internet = await startInternet(['generativelanguage.googleapis.com'], respond)

const directory = mkdtempSync(path.join(temporaryRoot, 'logicle-contract-models-'))
const owners = {
  openai: 'openai',
  anthropic: 'anthropic',
  'google-ai-studio': 'google',
  logiclecloud: 'meta',
} as Record<string, string>
// A catalogue of its own replaces the built-in one, and has a LiteLLM model with tools.
writeFileSync(
  path.join(directory, 'models.json'),
  JSON.stringify(
    dialects.map(({ provider, model }) => ({
      id: model,
      model: `${model}-upstream`,
      name: model,
      provider,
      owned_by: owners[provider],
      description: 'Thinks aloud',
      context_length: 100_000,
      maxOutputTokens: 8_000,
      capabilities: { vision: true, function_calling: true },
      defaultReasoning: 'low',
      supportedReasoningEfforts: ['low', 'medium', 'high'],
    }))
  )
)
writeFileSync(path.join(directory, 'broken.json'), '[{')

afterAll(async () => {
  await Promise.all([upstream.close(), internet.close()])
  rmSync(directory, { recursive: true, force: true })
})

const world = useWorld({
  OPENAI_BASE_URL: `${upstream.origin}/openai/v1`,
  ANTHROPIC_BASE_URL: `${upstream.origin}/anthropic/v1`,
  PROVISION_MODELS_PATH: directory,
  ...internet.environment,
})

const assistants: Record<string, string> = {}

beforeAll(async () => {
  const spec = {
    openapi: '3.0.0',
    info: { title: 'Weather', version: '1' },
    servers: [{ url: `${upstream.origin}/weather` }],
    paths: {
      '/now': {
        get: {
          operationId: 'weather',
          description: 'The weather in a city',
          parameters: [{ name: 'city', in: 'query', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: 'The weather' } },
        },
      },
    },
  }
  const tool = await createTool(world.admin, 'openapi', { spec: JSON.stringify(spec) }, 'sky')
  for (const { name, provider, model } of dialects) {
    const backend = await world.admin.post('/api/backends', {
      providerType: provider,
      name,
      apiKey: `${name}-key`,
      ...(provider === 'logiclecloud' ? { endPoint: `${upstream.origin}/cloud` } : {}),
    })
    if (backend.status !== 201) throw new Error(backend.text)
    assistants[name] = await assistantWithTools(world, backend.json().id, [tool], {
      model,
      reasoning_effort: 'medium',
    })
  }
})

it('a catalogue of models replaces the built-in one', async () => {
  const { models } = (await world.alice.get('/api/environment')).json()
  expect(models).toMatchSnapshot()
})

describe.each(dialects)('$name', ({ name, stream }) => {
  const ask = async (test: string, content = 'Is it sunny in Rome?', parent: string | null = null, chat?: string) => {
    const id = chat ?? (await createConversation(world.alice, assistants[name], test))
    upstream.requests.length = 0
    internet.requests.length = 0
    const message = userMessage(id, `${name}-${test}`, content, { parent })
    const reply = await world.alice.post('/api/chat', message)
    const requests = [...upstream.requests, ...internet.requests]
    const messages = (await world.alice.get(`/api/conversations/${id}/messages`)).json() as any[]
    return { id, reply, requests, messages }
  }

  it('reasons, calls tools and answers with a source', async () => {
    answers = [
      stream([
        { reasoning: 'I need the weather.' },
        { text: 'Let me look.' },
        { call: 'sky__weather', args: '{"city":"Rome"}', id: 'rome' },
        { call: 'sky__weather', args: '{"city":"Oslo"}', id: 'oslo' },
      ]),
      stream([
        { reasoning: 'It is clear.' },
        { source: 'https://weather.example.com/rome' },
        { text: 'Yes, it is sunny.' },
      ]),
    ]
    const first = await ask('tools')
    expectReply(world, first.reply, 200)
    const answer = first.messages.at(-1)
    expect(answer.role).toBe('assistant')
    answers = [stream([{ text: 'Clear, too.' }])]
    // Everything above goes back to the model with the next question.
    const second = await ask('next', 'And in Oslo?', answer.id, first.id)
    expect(second.reply.status).toBe(200)
    const requests = [...first.requests, ...second.requests].filter(isModelRequest)
    expect(requests).toHaveLength(3)
    expect(await describeUpstream(requests, world.normalizer)).toMatchSnapshot()
  })

  it.each(['length', 'filter'] as const)('stops early (%s)', async (end) => {
    answers = [stream([{ text: 'Once upon a' }], end)]
    const { reply } = await ask(end)
    expectReply(world, reply, 200)
  })

  it('reports an error after half an answer', async () => {
    answers = [stream([{ text: 'Well, ' }, { error: 'Overloaded' }], 'none')]
    const { reply, messages } = await ask('error')
    expectReply(world, reply, 200)
    expect(messages.at(-1).parts).toMatchSnapshot()
  })

  it('answers a call to a tool that does not exist', async () => {
    answers = [stream([{ call: 'teleport', args: '{}', id: 'gone' }]), stream([{ text: 'Sorry.' }])]
    const { reply } = await ask('unknown-tool')
    expectReply(world, reply, 200)
  })

  it('sends something that is not JSON', async () => {
    const reply = stream([{ text: 'Well, ' }], 'none')
    answers = [{ ...reply, body: `${reply.body}data: {"broken\n\n` }]
    expectReply(world, (await ask('broken')).reply, 200)
  })

  it('drops the connection', async () => {
    answers = [{ ...stream([{ text: 'Well, ' }], 'none'), ending: 'dropped' }]
    const { reply, messages } = await ask('dropped')
    expectReply(world, reply, 200)
    expect(messages.at(-1).parts[0]).toEqual({ type: 'text', text: 'Well, ' })
  })

  it('says nothing at all', async () => {
    answers = [stream([])]
    expectReply(world, (await ask('empty')).reply, 200)
  })

  // Gemini sends arguments as an object, which cannot be broken this way.
  it.skipIf(name === 'google')('calls a tool with broken arguments', async () => {
    answers = [
      stream([{ call: 'sky__weather', args: '{"city":', id: 'broken' }]),
      stream([{ text: 'Sorry.' }]),
    ]
    expectReply(world, (await ask('broken-arguments')).reply, 200)
  })
})

describe('a LiteLLM stream', () => {
  const chunk = (delta: Record<string, unknown>) => ({
    data: { id: 'chat_1', created: 1, model: 'upstream', choices: [{ index: 0, delta }] },
  })
  const ask = async (test: string) => {
    const id = await createConversation(world.alice, assistants.litellm, test)
    return world.alice.post('/api/chat', userMessage(id, `litellm-only-${test}`, 'Go'))
  }

  it('may repeat its reasoning after the answer', async () => {
    answers = [
      eventStream([chunk({ content: 'Hello' }), chunk({ reasoning_content: 'late' }), { data: '[DONE]' }]),
    ]
    expectReply(world, await ask('late-reasoning'), 200)
  })

  it('may send a whole call at once', async () => {
    const call = { index: 0, id: 'whole', type: 'function' }
    const args = '{"city":"Rome"}'
    answers = [
      eventStream([
        chunk({ tool_calls: [{ ...call, function: { name: 'sky__weather', arguments: args } }] }),
        { data: '[DONE]' },
      ]),
      litellm.stream([{ text: 'Clear.' }]),
    ]
    expectReply(world, await ask('whole-call'), 200)
  })

  it.each([
    ['an id', { index: 0, type: 'function', function: { name: 'sky__weather', arguments: '{}' } }],
    ['a name', { index: 0, type: 'function', id: 'nameless', function: { arguments: '{}' } }],
    ['a type', { index: 0, id: 'untyped', function: { name: 'sky__weather', arguments: '{}' } }],
  ])('may send a call without %s', async (what, call) => {
    answers = [eventStream([chunk({ tool_calls: [call] }), { data: '[DONE]' }])]
    expectReply(world, await ask(`without-${what.split(' ')[1]}`), 200)
  })
})
