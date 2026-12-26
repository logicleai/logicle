import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parseSse } from './harness/client'
import { createConversation, PNG_DATA_URI, uploadFile, userMessage } from './harness/fixtures'
import { callTool, obedientModel, openAiAnswer, openAiStream } from './harness/model'
import { assistantWithTools, createTool } from './harness/tools'
import {
  eventStream,
  json,
  startInternet,
  startUpstream,
  type UpstreamReply,
  type UpstreamRequest,
} from './harness/upstream'
import { useWorld } from './harness/world'

let respond: (request: UpstreamRequest) => UpstreamReply
const upstream = await startUpstream((request) => respond(request))
const internet = await startInternet(['generativelanguage.googleapis.com'], (request) =>
  respond(request)
)
afterAll(() => Promise.all([upstream.close(), internet.close()]))

const world = useWorld({
  OPENAI_BASE_URL: `${upstream.origin}/openai/v1`,
  ANTHROPIC_BASE_URL: `${upstream.origin}/anthropic/v1`,
  ...internet.environment,
})
const backends: Record<string, string> = {}
beforeAll(async () => {
  for (const providerType of ['openai', 'anthropic', 'google-ai-studio', 'logiclecloud']) {
    const reply = await world.admin.post('/api/backends', {
      providerType,
      name: providerType,
      apiKey: 'provider-key',
      ...(providerType === 'logiclecloud' ? { endPoint: `${upstream.origin}/cloud` } : {}),
    })
    if (reply.status !== 201) throw new Error(reply.text)
    backends[providerType] = reply.json().id
  }
})

const PNG = PNG_DATA_URI.split(',')[1]
const SOURCE = { url: 'https://example.com/a', title: 'Source A' }

const openAiSearch = () => {
  const search = { type: 'web_search_call', id: 'ws_1' }
  const action = { type: 'search', query: 'weather' }
  const citation = { type: 'url_citation', ...SOURCE, start_index: 0, end_index: 5 }
  const message = { type: 'message', id: 'msg_1', role: 'assistant' }
  const content = [{ type: 'output_text', text: 'Sunny', annotations: [citation] }]
  return openAiStream([
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { ...search, status: 'in_progress' },
    },
    {
      type: 'response.output_item.done',
      output_index: 0,
      item: { ...search, status: 'completed', action },
    },
    {
      type: 'response.output_item.added',
      output_index: 1,
      item: { ...message, status: 'in_progress', content: [] },
    },
    {
      type: 'response.output_text.delta',
      item_id: 'msg_1',
      output_index: 1,
      content_index: 0,
      delta: 'Sunny',
    },
    {
      type: 'response.output_text.annotation.added',
      item_id: 'msg_1',
      output_index: 1,
      content_index: 0,
      annotation_index: 0,
      annotation: citation,
    },
    {
      type: 'response.output_item.done',
      output_index: 1,
      item: { ...message, status: 'completed', content },
    },
  ])
}

const openAiImage = () => {
  const item = { type: 'image_generation_call', id: 'ig_1' }
  return openAiStream([
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { ...item, status: 'in_progress' },
    },
    {
      type: 'response.output_item.done',
      output_index: 0,
      item: { ...item, status: 'completed', result: PNG },
    },
  ])
}

const anthropicSearch = () => {
  const message = { id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content: [] }
  const usage = { input_tokens: 11, output_tokens: 1 }
  const use = { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: {} }
  const found = { type: 'web_search_result', ...SOURCE, encrypted_content: 'abc', page_age: null }
  const result = { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [found] }
  const citation = {
    type: 'web_search_result_location',
    ...SOURCE,
    encrypted_index: 'i',
    cited_text: 'It is sunny',
  }
  return eventStream(
    [
      { type: 'message_start', message: { ...message, stop_reason: null, usage } },
      { type: 'content_block_start', index: 0, content_block: use },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"query":"weather"}' },
      },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: result },
      { type: 'content_block_stop', index: 1 },
      { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'Sunny' } },
      { type: 'content_block_delta', index: 2, delta: { type: 'citations_delta', citation } },
      { type: 'content_block_stop', index: 2 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 7 },
      },
      { type: 'message_stop' },
    ].map((data) => ({ event: data.type, data }))
  )
}

const googleSearch = () => {
  const { url: uri, title } = SOURCE
  return eventStream([
    {
      data: {
        candidates: [
          {
            content: { role: 'model', parts: [{ text: 'Sunny' }] },
            finishReason: 'STOP',
            index: 0,
            groundingMetadata: {
              webSearchQueries: ['weather'],
              groundingChunks: [{ web: { uri, title } }],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 7, totalTokenCount: 18 },
      },
    },
  ])
}

/** One question, with what the provider was asked besides the conversation. */
const ask = async (assistantId: string, content = 'Weather?') => {
  upstream.requests.length = 0
  internet.requests.length = 0
  const id = await createConversation(world.alice, assistantId)
  const reply = await world.alice.post('/api/chat', userMessage(id, randomUUID(), content))
  expect(reply.status, reply.text).toBe(200)
  const [request] = [...upstream.requests, ...internet.requests]
  const { input, messages, contents, system, systemInstruction, ...options } = request.body
  const events = (parseSse(reply.text) as { data: any }[]).map(({ data }) => data)
  return { id, options, events }
}

const cases = [
  ['openai.web_search', 'openai', 'gpt-4.1', openAiSearch],
  ['openai.image_generation', 'openai', 'gpt-4.1', openAiImage],
  ['anthropic.web_search', 'anthropic', 'claude-sonnet-4-5', anthropicSearch],
  ['google_ai_studio.web_search', 'google-ai-studio', 'gemini-3.1-pro', googleSearch],
] as const

describe.each(cases)('%s', (type, backend, model, answer) => {
  it('is run by the provider', async () => {
    respond = answer
    const tool = await createTool(world.admin, type, {})
    const assistantId = await assistantWithTools(world, backends[backend], [tool], { model })
    const { id, options, events } = await ask(assistantId)
    expect(world.normalizer.value({ options, events })).toMatchSnapshot()

    // The next request must carry what the provider did before.
    const messages = (await world.alice.get(`/api/conversations/${id}/messages`)).json()
    expect(world.normalizer.value(messages)).toMatchSnapshot()
    upstream.requests.length = 0
    internet.requests.length = 0
    const next = userMessage(id, randomUUID(), 'And tomorrow?', { parent: messages.at(-1).id })
    expect((await world.alice.post('/api/chat', next)).status).toBe(200)
    const [{ body }] = [...upstream.requests, ...internet.requests]
    expect(
      world.normalizer.value(body.input ?? body.messages ?? body.contents)
    ).toMatchSnapshot()
  })
})

it('a provider tool named in the configuration is passed on', async () => {
  respond = openAiSearch
  for (const configuration of [
    { name: 'openai.web_search_preview' },
    { name: 'web_search', type: 'openai.web_search', args: { searchContextSize: 'low' } },
  ]) {
    const tool = await createTool(world.admin, 'native', configuration)
    const model = 'gpt-4.1'
    const assistantId = await assistantWithTools(world, backends.openai, [tool], { model })
    const { options } = await ask(assistantId)
    expect(world.normalizer.value(options)).toMatchSnapshot()
  }
})

it('logicle.web_search is offered to the models of every vendor', async () => {
  respond = () => json({ error: { message: 'stop here' } }, 400)
  const catalogue = (await world.alice.get('/api/environment')).json().models
  const capable = catalogue.filter(
    ({ provider, capabilities }: any) => provider === 'logiclecloud' && capabilities.web_search
  )
  const tool = await createTool(world.admin, 'logicle.web_search', {})
  const requests: Record<string, unknown> = {}
  for (const owner of new Set<string>(capable.map((model: any) => model.owned_by))) {
    const { id: model } = capable.find((model: any) => model.owned_by === owner)
    const assistantId = await assistantWithTools(world, backends.logiclecloud, [tool], { model })
    requests[owner] = (await ask(assistantId)).options
  }
  expect(world.normalizer.value(requests)).toMatchSnapshot()
})

it('a router picks the first choice that suits the model', async () => {
  respond = (request) =>
    request.path.includes('/messages') ? anthropicSearch() : openAiAnswer('Done')
  const configuration = {
    choices: [
      { type: 'anthropic.web_search', configuration: {} },
      { type: 'timeofday', configuration: {}, restrictions: { models: ['gpt-4o'] } },
      { type: 'openai.web_search', configuration: {} },
    ],
  }
  const tool = await createTool(world.admin, 'router', configuration)
  const offered = async (backend: string, model: string) => {
    const assistantId = await assistantWithTools(world, backends[backend], [tool], { model })
    return (await ask(assistantId)).options.tools
  }
  expect({
    'claude-sonnet-4-5': await offered('anthropic', 'claude-sonnet-4-5'),
    'gpt-4o': await offered('openai', 'gpt-4o'),
    'gpt-4.1': await offered('openai', 'gpt-4.1'),
    'o3-mini': await offered('openai', 'o3-mini'),
  }).toMatchSnapshot()
})

describe('sub-assistants', () => {
  const invoke = (assistantId: string, args: unknown) =>
    callTool(world.alice, upstream.requests, assistantId, 'invoke_assistant', args)
  const parentOf = (...subAssistants: string[]) =>
    assistantWithTools(world, backends.openai, [], { name: 'Parent', subAssistants })

  it('answer the assistant that invokes them', async () => {
    respond = obedientModel
    const clock = await createTool(world.admin, 'dummy', {})
    const child = await assistantWithTools(world, backends.openai, [clock], {
      name: 'Child',
      systemPrompt: 'You are the child.',
    })
    const file = await uploadFile(world.alice, 'note.txt', 'text/plain', 'the note')
    const foreign = await uploadFile(world.bob, 'other.txt', 'text/plain', 'the secret')
    const attachments = [{ id: file }, { id: foreign }]
    const run = await invoke(await parentOf(child), {
      assistantId: child,
      input: 'Help me',
      attachments,
    })
    expect(run.output).toBe('Done')
    expect(run.modelRequests).toHaveLength(3)
    const [asked, delegated] = run.modelRequests.map(({ body }) => body)
    expect(world.normalizer.value([asked, delegated.input])).toMatchSnapshot()
    expect(JSON.stringify(delegated)).not.toContain('the secret')
    // Only the parent's messages belong to the conversation.
    const messages = await world.alice.get(`/api/conversations/${run.conversationId}/messages`)
    expect(messages.json().map(({ role }: any) => role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
    ])
  })

  it('are offered only to users who can use them', async () => {
    respond = obedientModel
    const reply = await world.bob.post('/api/assistants', {
      backendId: backends.openai,
      name: 'Private',
      description: '',
      model: 'gpt-4o',
      systemPrompt: '',
      temperature: 0,
      tokenLimit: 4096,
      reasoning_effort: null,
      tags: [],
      prompts: [],
      tools: [],
      files: [],
      iconUri: null,
    })
    const { assistantId } = reply.json()
    await world.bob.post(`/api/assistants/${assistantId}/publish`, {})
    const run = await invoke(await parentOf(assistantId), { assistantId, input: 'Hi' })
    expect(run.output).toBeUndefined()
    expect(run.modelRequests[0].body.tools).toBeUndefined()
  })

  it('report their failure', async () => {
    const child = await assistantWithTools(world, backends.openai, [], {
      systemPrompt: 'You are the failing child.',
    })
    respond = (request) =>
      JSON.stringify(request.body).includes('failing child')
        ? json({ error: { message: 'overloaded', type: 'invalid' } }, 400)
        : obedientModel(request)
    const run = await invoke(await parentOf(child), { assistantId: child, input: 'Hi' })
    expect(run.output).toMatchSnapshot()
  })
})
