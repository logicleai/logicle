import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PNG_DATA_URI, publishAssistant, uploadFile } from './harness/fixtures'
import { answerMcp } from './harness/mcp'
import { callTool, isModelRequest, obedientModel } from './harness/model'
import { assistantWithTools } from './harness/tools'
import {
  describeUpstream,
  json,
  startUpstream,
  type UpstreamReply,
  type UpstreamRequest,
} from './harness/upstream'
import { useWorld } from './harness/world'

/** Every external service, played on localhost. */
let respond: (request: UpstreamRequest) => UpstreamReply
const upstream = await startUpstream((request) =>
  isModelRequest(request) ? obedientModel(request) : respond(request)
)
afterAll(() => upstream.close())

const world = useWorld({
  OPENAI_BASE_URL: `${upstream.origin}/openai/v1`,
  ENABLE_LOGICLE_CLOUD_IMAGE_PROXY: '1',
  LOGICLE_CLOUD_IMAGE_PROXY_URL: `${upstream.origin}/image-proxy/v1`,
  TOGETHER_BASE_URL: `${upstream.origin}/together/v1`,
  MCP_RECONNECTION_MAX_RETRIES: '0',
  TENANT_ID: 'contract-tenant',
})

const PNG = Buffer.from(PNG_DATA_URI.split(',')[1], 'base64')
let backendId: string

beforeAll(async () => {
  world.normalizer.alias(upstream.origin, 'upstream')
  const reply = await world.admin.post('/api/backends', {
    providerType: 'openai',
    name: 'OpenAI',
    apiKey: 'openai-key',
  })
  if (reply.status !== 201) throw new Error(reply.text)
  backendId = reply.json().id
})

const assistantWith = async (type: string, configuration: Record<string, unknown>) => {
  const tool = await world.admin.post('/api/tools', {
    type,
    name: type,
    description: type,
    configuration,
    tags: [],
    icon: null,
    sharing: { type: 'public' },
    promptFragment: '',
  })
  if (tool.status !== 201) throw new Error(tool.text)
  return publishAssistant(world.alice, backendId, {
    name: type,
    model: 'gpt-4o',
    tools: [tool.json().id],
  })
}

/** Runs one call and locks the traffic with the service, the result and the events. */
const expectCall = async (
  assistantId: string,
  call: string,
  args: unknown,
  overrides?: Record<string, unknown>
) => {
  const run = await callTool(world.alice, upstream.requests, assistantId, call, args, overrides)
  const { normalizer } = world
  expect({
    service: await describeUpstream(run.serviceRequests, normalizer),
    output: normalizer.value(run.output),
    events: normalizer.value(run.events),
  }).toMatchSnapshot()
  return run
}

const attach = async (name: string, type: string, content: Uint8Array | string) => {
  const id = await uploadFile(world.alice, name, type, content)
  world.normalizer.alias(id, `file ${name}`)
  const size = Buffer.byteLength(content as string)
  return { id, overrides: { attachments: [{ id, name, mimetype: type, size }] } }
}

const contentOfOutputFile = async (conversationId: string) => {
  const messages = (await world.alice.get(`/api/conversations/${conversationId}/messages`)).json()
  const text = JSON.stringify(messages.filter(({ role }: any) => role !== 'user'))
  const id = text.match(/"type":"file","id":"([^"]+)"/)?.[1]
  expect(id, text).toBeDefined()
  expect((await world.bob.get(`/api/files/${id}/content`)).status).toBeGreaterThanOrEqual(400)
  return world.alice.get(`/api/files/${id}/content`)
}

describe('the responses API', () => {
  it('gives the attached files to the model', async () => {
    const assistantId = await publishAssistant(world.alice, backendId, { model: 'gpt-4o' })
    const attachments = [
      (await attach('note.txt', 'text/plain', 'the attached note')).id,
      (await attach('dot.png', 'image/png', PNG)).id,
    ]
    upstream.requests.length = 0
    const request = { assistant: assistantId, content: 'Read these', attachments }
    const reply = await world.alice.post('/api/v1/responses', request)
    expect(reply.status, reply.text).toBe(200)
    const [asked] = upstream.requests.filter(isModelRequest)
    const question = JSON.stringify(asked.body.input.at(-1))
    expect(question).toContain('the attached note')
    expect(question).toContain(PNG.toString('base64'))

    const [{ conversationId }] = await world.backend.database.query(
      'select "conversationId" from "Message" where id = ?',
      reply.json().id
    )
    const messages = await world.alice.get(`/api/conversations/${conversationId}/messages`)
    expect(messages.json()[0].attachments).toEqual([
      { id: attachments[0], name: 'note.txt', mimetype: 'text/plain', size: 17 },
      { id: attachments[1], name: 'dot.png', mimetype: 'image/png', size: PNG.length },
    ])
  })
})

describe('web search', () => {
  const configuration = { apiKey: 'exa-key', apiUrl: `${upstream.origin}/exa` }

  it('returns results and citations', async () => {
    respond = () =>
      json({
        requestId: 'r1',
        results: [
          {
            id: 'https://example.com/a',
            title: 'Result A',
            url: 'https://example.com/a',
            summary: 'About A',
            favicon: 'https://example.com/a.ico',
          },
          { id: 'b', title: 'Result B', url: 'https://example.com/b', summary: 'About B' },
        ],
      })
    await expectCall(await assistantWith('websearch', configuration), 'WebSearch', { query: 'è' })
  })

  it('reports a refusal to the model', async () => {
    respond = () => ({ status: 402, body: 'no credits' })
    await expectCall(await assistantWith('websearch', configuration), 'WebSearch', { query: 'x' })
  })
})

describe('OpenAPI', () => {
  const spec = (securitySchemes: Record<string, unknown> = {}) =>
    JSON.stringify({
      openapi: '3.0.0',
      info: { title: 'Orders', version: '1' },
      servers: [{ url: `${upstream.origin}/orders` }],
      paths: {
        '/items/{id}': {
          get: {
            operationId: 'getItem',
            description: 'Reads an item',
            parameters: [
              { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
              { name: 'lang', in: 'query', schema: { type: 'string' } },
              { name: 'limit', in: 'query', schema: { type: 'integer' } },
            ],
            responses: { 200: { description: 'ok' } },
          },
        },
        '/items': {
          post: {
            operationId: 'createItem',
            summary: 'Creates an item',
            requestBody: {
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      name: { type: 'string' },
                      tags: { type: 'array', items: { type: 'string' } },
                    },
                    required: ['name'],
                  },
                },
              },
            },
            responses: { 200: { description: 'ok' } },
          },
        },
        '/login': {
          post: {
            operationId: 'login',
            requestBody: {
              content: {
                'application/x-www-form-urlencoded': {
                  schema: {
                    type: 'object',
                    properties: { user: { type: 'string' }, note: { type: 'string' } },
                    required: ['user'],
                  },
                },
              },
            },
            responses: { 200: { description: 'ok' } },
          },
        },
        '/upload': {
          post: {
            operationId: 'upload',
            requestBody: {
              content: {
                'multipart/form-data': {
                  schema: {
                    type: 'object',
                    properties: {
                      title: { type: 'string' },
                      document: { type: 'string', format: 'binary' },
                    },
                  },
                },
              },
            },
            responses: { 200: { description: 'ok' } },
          },
        },
      },
      components: { securitySchemes },
    })

  it('encodes parameters and returns JSON', async () => {
    respond = () => json({ id: 'a/b', price: 1.5, note: null })
    const assistantId = await assistantWith('openapi', { spec: spec() })
    const run = await expectCall(assistantId, 'getItem', { id: 'a/b è', lang: 'it&en' })
    expect(world.normalizer.value(run.modelRequests[0].body.tools)).toMatchSnapshot()
  })

  it.each([
    ['apiKey', { type: 'apiKey', in: 'header', name: 'x-api-key' }],
    ['bearer', { type: 'http', scheme: 'bearer' }],
  ])('authenticates with %s', async (name, scheme) => {
    respond = () => json({ ok: true })
    const configuration = { spec: spec({ [name]: scheme }), [name]: 'orders-secret' }
    const assistantId = await assistantWith('openapi', configuration)
    const run = await expectCall(assistantId, 'createItem', {
      body: { name: 'Pen', tags: ['a', 'b'] },
    })
    expect(run.serviceRequests[0].body).toEqual({ name: 'Pen', tags: ['a', 'b'] })
    expect(run.reply.text).not.toContain('orders-secret')
    expect(world.backend.logs().includes('Invoking post at')).toBe(true)
    expect(world.backend.logs().includes('orders-secret')).toBe(false)
    expect(JSON.stringify(run.modelRequests.map(({ body }) => body))).not.toContain('orders-secret')
  })

  it('uploads a file of the user', async () => {
    respond = () => ({ headers: { 'content-type': 'text/plain' }, body: 'stored' })
    const { id, overrides } = await attach('note.txt', 'text/plain', 'hello')
    const assistantId = await assistantWith('openapi', { spec: spec() })
    for (const document of [id, `logicle://files/${id}`]) {
      const args = { body: { title: 'T', document } }
      const run = await expectCall(assistantId, 'upload', args, overrides)
      expect(run.serviceRequests).toHaveLength(1)
    }
  })

  it('refuses the file of another user', async () => {
    respond = () => json({})
    const document = await uploadFile(world.bob, 'private.txt', 'text/plain', 'private')
    const assistantId = await assistantWith('openapi', { spec: spec() })
    const run = await expectCall(assistantId, 'upload', { body: { title: 'T', document } })
    expect(run.serviceRequests).toHaveLength(0)
  })

  it('sends a URL-encoded form', async () => {
    respond = () => json({ ok: true })
    const assistantId = await assistantWith('openapi', { spec: spec() })
    const run = await expectCall(assistantId, 'login', { body: { user: 'a&b', note: null } })
    expect(run.serviceRequests[0].body).toBe('user=a%26b')
  })

  it('reports an HTTP error', async () => {
    respond = () => ({ status: 503, body: 'try later' })
    await expectCall(await assistantWith('openapi', { spec: spec() }), 'getItem', { id: '1' })
  })

  it('gives an attachment to the user', async () => {
    respond = () => ({
      headers: {
        'content-type': 'text/csv',
        'content-disposition': 'attachment; filename="report.csv"',
      },
      body: 'a,b\n1,2\n',
    })
    const assistantId = await assistantWith('openapi', { spec: spec() })
    const run = await expectCall(assistantId, 'getItem', { id: '1' })
    expect((await contentOfOutputFile(run.conversationId)).text).toBe('a,b\n1,2\n')
  })
})

describe('answers of an OpenAPI service', () => {
  const spec = JSON.stringify({
    openapi: '3.0.0',
    info: { title: 'Answers', version: '1' },
    servers: [{ url: `${upstream.origin}/answers` }],
    paths: { '/': { get: { operationId: 'ask', responses: { 200: { description: 'ok' } } } } },
  })
  const multipart = [
    '--cut',
    'content-type: text/plain',
    'content-disposition: form-data; name="summary"',
    '',
    'Two parts',
    '--cut',
    'content-type: application/pdf',
    'content-disposition: attachment; filename="report.pdf"',
    '',
    '%PDF-1.4',
    '--cut--',
    '',
  ].join('\r\n')

  it.each([
    ['plain text', { 'content-type': 'text/plain' }, 'just text'],
    ['nothing', {}, ''],
    ['a file without a name', { 'content-type': 'application/pdf' }, '%PDF-1.4'],
    ['several parts', { 'content-type': 'multipart/mixed; boundary=cut' }, multipart],
    ['parts without a boundary', { 'content-type': 'multipart/mixed' }, multipart],
    [
      'an attachment with an accented name',
      {
        'content-type': 'text/csv',
        'content-disposition': "attachment; filename*=UTF-8''citt%C3%A0.csv",
      },
      'a,b',
    ],
  ])('may be %s', async (_name, headers, body) => {
    respond = () => ({ headers: headers as unknown as Record<string, string>, body })
    await expectCall(await assistantWith('openapi', { spec }), 'ask', {})
  })

  it.each([
    ['is not a document', 'not a specification'],
    ['lacks a secret', JSON.stringify({ ...JSON.parse(spec), components: { securitySchemes: { key: { type: 'apiKey', in: 'header', name: 'x-key' } } } })],
  ])('are not asked for when the specification %s', async (_name, broken) => {
    const tool = await world.admin.post('/api/tools', {
      type: 'openapi',
      name: 'broken',
      description: '',
      configuration: { spec: broken },
      tags: [],
      icon: null,
      sharing: { type: 'public' },
      promptFragment: '',
    })
    expect(tool.status, tool.text).toBe(201)
    const assistantId = await assistantWithTools(world, backendId, [tool.json().id])
    const run = await callTool(world.alice, upstream.requests, assistantId, 'ask', {})
    expect(world.normalizer.value({ events: run.events, output: run.output ?? null })).toMatchSnapshot()
    expect(run.serviceRequests).toEqual([])
  })
})

describe('MCP over HTTP', () => {
  const serve = (callResult: (args: any) => unknown) => (request: UpstreamRequest) => {
    if (request.method !== 'POST') return { status: 405 }
    const answer = answerMcp(request.body, callResult)
    return answer ? json(answer) : { status: 202 }
  }
  const configuration = (path: string) => ({
    url: `${upstream.origin}/${path}`,
    authentication: { type: 'bearer', bearerToken: 'mcp-token' },
  })

  it('calls a tool', async () => {
    respond = serve(({ key }) => ({ content: [{ type: 'text', text: `value of ${key}` }] }))
    await expectCall(await assistantWith('mcp', configuration('mcp-a')), 'lookup', { key: 'k' })
  })

  it('uses a new bearer token at once', async () => {
    respond = serve(() => ({ content: [{ type: 'text', text: 'ok' }] }))
    const assistantId = await assistantWith('mcp', configuration('mcp-rotated'))
    const tokens = async () => {
      const run = await callTool(world.alice, upstream.requests, assistantId, 'lookup', {})
      return [...new Set(run.serviceRequests.map(({ headers }) => headers.authorization))]
    }
    expect(await tokens()).toEqual(['Bearer mcp-token'])
    const tools = (await world.admin.get('/api/tools')).json()
    const { id } = tools.find((tool: any) => tool.configuration.url?.endsWith('/mcp-rotated'))
    const authentication = { type: 'bearer', bearerToken: 'mcp-new-token' }
    const change = { configuration: { ...configuration('mcp-rotated'), authentication } }
    expect((await world.admin.patch(`/api/tools/${id}`, change)).status).toBe(204)
    expect(await tokens()).toEqual(['Bearer mcp-new-token'])
  })

  it('stores returned images', async () => {
    respond = serve(() => ({
      content: [
        { type: 'text', text: 'a picture' },
        { type: 'image', mimeType: 'image/png', data: PNG.toString('base64') },
      ],
    }))
    const assistantId = await assistantWith('mcp', configuration('mcp-b'))
    const run = await expectCall(assistantId, 'lookup', { key: 'k' })
    const file = await contentOfOutputFile(run.conversationId)
    expect(Buffer.from(file.bytes).equals(PNG)).toBe(true)
  })

  it('understands every kind of content', async () => {
    const blob = Buffer.from('%PDF-1.4').toString('base64')
    const content = [
      { type: 'resource', resource: { uri: 'doc://a', mimeType: 'text/plain', text: 'inline text' } },
      { type: 'resource', resource: { uri: 'a.pdf', mimeType: 'application/pdf', blob } },
      { type: 'resource_link', uri: 'link://text', name: 'text' },
      { type: 'resource_link', uri: 'link://file', name: 'linked.pdf', mimeType: 'application/pdf' },
      { type: 'resource_link', uri: 'link://broken', name: 'broken' },
      { type: 'audio', mimeType: 'audio/wav', data: 'UklGRg==' },
    ]
    const read = (uri: string) => {
      if (uri === 'link://text') return { contents: [{ uri, text: 'linked text' }] }
      if (uri === 'link://file') return { contents: [{ uri, blob }] }
      throw new Error('gone')
    }
    respond = (request) => {
      if (request.method !== 'POST') return { status: 405 }
      const structuredContent = { total: 6 }
      const answer = answerMcp(request.body, () => ({ content, structuredContent }), read)
      return answer ? json(answer) : { status: 202 }
    }
    await expectCall(await assistantWith('mcp', configuration('mcp-contents')), 'lookup', {})
  })

  it('takes a file out of a JSON text, and does not repeat the text', async () => {
    const bytes = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(9000, 'text ')])
    const structuredContent = {
      name: 'report.pdf',
      contentType: 'application/pdf',
      contentBytes: bytes.toString('base64'),
    }
    const content = [{ type: 'text', text: JSON.stringify(structuredContent) }]
    respond = serve(() => ({ content, structuredContent }))
    const assistantId = await assistantWith('mcp', configuration('mcp-json-file'))
    const run = await callTool(world.alice, upstream.requests, assistantId, 'lookup', {})
    expect(world.normalizer.value(run.events)).toMatchSnapshot()
    const file = await contentOfOutputFile(run.conversationId)
    expect(Buffer.from(file.bytes).equals(bytes)).toBe(true)
    // The model gets the document itself, and its base64 nowhere else.
    const base64 = structuredContent.contentBytes
    expect(JSON.stringify(run.output).split(base64)).toHaveLength(2)
    expect(JSON.stringify(run.output)).toContain(`data:application/pdf;base64,${base64}`)
  })

  it('returns an answer without content as it is', async () => {
    respond = serve(() => ({ content: [], isError: false }))
    await expectCall(await assistantWith('mcp', configuration('mcp-empty')), 'lookup', {})
  })

  it('reports a failed call', async () => {
    respond = serve(() => ({ isError: true, content: [{ type: 'text', text: 'not found' }] }))
    await expectCall(await assistantWith('mcp', configuration('mcp-c')), 'lookup', { key: 'k' })
  })

  it('answers the user when the server is down', async () => {
    respond = () => ({ status: 500, body: 'down' })
    const assistantId = await assistantWith('mcp', configuration('mcp-d'))
    await expectCall(assistantId, 'lookup', { key: 'k' })
  })
})

describe('DeepL', () => {
  const configuration = {
    apiKey: 'deepl-key',
    apiUrl: `${upstream.origin}/deepl`,
    formality: 'more',
    pollIntervalMs: 1,
  }

  it('translates a text', async () => {
    respond = () => json({ translations: [{ detected_source_language: 'EN', text: 'Ciao' }] })
    const args = { text: 'Hello', targetLang: 'it', sourceLang: 'en-us' }
    await expectCall(await assistantWith('translate.deepl', configuration), 'translate_text', args)
  })

  it('translates a document', async () => {
    let polls = 0
    respond = ({ path }) => {
      if (path === '/deepl/v2/document') return json({ document_id: 'd1', document_key: 'k1' })
      if (path.endsWith('/result')) {
        return { headers: { 'content-type': 'text/plain' }, body: 'Ciao mondo' }
      }
      polls += 1
      return json({ document_id: 'd1', status: polls < 2 ? 'translating' : 'done' })
    }
    const { id, overrides } = await attach('hello.txt', 'text/plain', 'Hello world')
    const assistantId = await assistantWith('translate.deepl', configuration)
    const args = { fileId: id, targetLang: 'IT' }
    const run = await expectCall(assistantId, 'translate_document', args, overrides)
    expect((await contentOfOutputFile(run.conversationId)).text).toBe('Ciao mondo')
  })

  it('refuses the file of another user', async () => {
    respond = () => json({})
    const foreign = await uploadFile(world.bob, 'private.txt', 'text/plain', 'private')
    const assistantId = await assistantWith('translate.deepl', configuration)
    const args = { fileId: foreign, targetLang: 'IT' }
    const run = await expectCall(assistantId, 'translate_document', args)
    expect(run.serviceRequests).toHaveLength(0)
  })
})

describe('audio transcription', () => {
  const configuration = {
    apiKey: 'assembly-key',
    apiUrl: `${upstream.origin}/assembly`,
    pollIntervalMs: 1,
  }

  it('returns the transcript as a file', async () => {
    let polls = 0
    respond = ({ path }) => {
      if (path.endsWith('/upload')) return json({ upload_url: 'https://cdn.example.com/a' })
      if (path.endsWith('/transcript')) return json({ id: 't1', status: 'queued' })
      polls += 1
      if (polls < 2) return json({ id: 't1', status: 'processing' })
      return json({
        id: 't1',
        status: 'completed',
        text: 'Good morning. Hello.',
        language_code: 'en',
        audio_duration: 4200,
        utterances: [
          { speaker: 'A', text: 'Good morning.', start: 0, end: 1239 },
          { speaker: 'B', text: 'Hello.', start: 1500, end: 2000 },
        ],
      })
    }
    const { id, overrides } = await attach('call.mp3', 'audio/mpeg', Uint8Array.of(1, 2, 3))
    const assistantId = await assistantWith('audiotranscribe.assemblyai', configuration)
    const run = await expectCall(assistantId, 'transcribe_audio', { fileId: id }, overrides)
    expect((await contentOfOutputFile(run.conversationId)).text).toMatchSnapshot()
  })
})

describe('code interpreter', () => {
  const configuration = () => ({
    apiBaseUrl: `${upstream.origin}/containers-api`,
    executionMode: { mode: 'tool', apiKey: 'interpreter-key' },
  })

  it('creates a container', async () => {
    respond = () => json({ id: 'c1', name: 'box', status: 'running', created_at: 1 })
    const assistantId = await assistantWith('code_interpreter', configuration())
    await expectCall(assistantId, 'create_container', { name: 'box' })
  })

  it('uploads files, runs code and downloads the result', async () => {
    const listed = { id: 'cf2', path: '/mnt/data/out.csv', bytes: 4, created_at: 1 }
    respond = ({ method, path }) => {
      if (path.endsWith('/responses')) {
        const text = { type: 'output_text', text: '42', annotations: [] }
        const message = { type: 'message', role: 'assistant', content: [text] }
        return json({ id: 'r1', object: 'response', output: [message] })
      }
      if (path.endsWith('/content')) {
        return { headers: { 'content-type': 'text/csv' }, body: 'a,b\n' }
      }
      if (method === 'POST') return json({ id: 'cf1', path: '/mnt/data/in.txt', bytes: 5 })
      return json({ object: 'list', data: [listed], has_more: false })
    }
    const { id, overrides } = await attach('in.txt', 'text/plain', 'input')
    const assistantId = await assistantWith('code_interpreter', configuration())
    const upload = { containerId: 'c1', files: [{ fileId: id, path: 'in.txt' }] }
    await expectCall(assistantId, 'upload_files', upload, overrides)
    await expectCall(assistantId, 'execute', { containerId: 'c1', code: 'print(42)' })
    const download = { containerId: 'c1', files: [{ fileId: 'cf2', path: '/mnt/data/out.csv' }] }
    const run = await expectCall(assistantId, 'download_files', download)
    expect((await contentOfOutputFile(run.conversationId)).text).toBe('a,b\n')
  })
})

describe.each([
  ['dall-e', { apiKey: 'image-key', model: 'gpt-image-1' }],
  ['imagegen.openai', { apiKey: 'image-key', model: 'gpt-image-1' }],
  ['imagegen.together', { apiKey: 'image-key', model: 'FLUX.1-kontext-max' }],
])('image generation with %s', (type, configuration) => {
  it('creates and edits an image', async () => {
    respond = () => json({ created: 1, data: [{ b64_json: PNG.toString('base64') }] })
    const assistantId = await assistantWith(type, configuration)
    const run = await expectCall(assistantId, 'GenerateImage', { prompt: 'a dot' })
    const image = await contentOfOutputFile(run.conversationId)
    expect(Buffer.from(image.bytes).equals(PNG)).toBe(true)
    const { id, overrides } = await attach('dot.png', 'image/png', PNG)
    await expectCall(assistantId, 'EditImage', { prompt: 'bigger', fileId: [id] }, overrides)
  })

  it('reports a refusal', async () => {
    respond = () => json({ error: { message: 'policy', type: 'invalid_request_error' } }, 400)
    const run = await expectCall(await assistantWith(type, configuration), 'GenerateImage', {
      prompt: 'forbidden',
    })
    expect(run.reply.text).not.toContain('image-key')
  })
})
