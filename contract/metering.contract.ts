import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eventually, PNG_DATA_URI, uploadFile } from './harness/fixtures'
import { callTool, isModelRequest, obedientModel } from './harness/model'
import { assistantWithTools, createOpenAiBackend, createTool } from './harness/tools'
import {
  describeUpstream,
  json,
  startInternet,
  startUpstream,
  type UpstreamReply,
  type UpstreamRequest,
} from './harness/upstream'
import { useWorld } from './harness/world'

const PNG = Buffer.from(PNG_DATA_URI.split(',')[1], 'base64')

let respond: (request: UpstreamRequest) => UpstreamReply
const upstream = await startUpstream((request) => {
  if (isModelRequest(request)) return obedientModel(request)
  if (request.path.startsWith('/meter/')) return { status: 204 }
  return respond(request)
})
const internet = await startInternet(
  ['generativelanguage.googleapis.com', 'api.replicate.com', 'replicate.delivery'],
  (request) => respond(request)
)
afterAll(() => Promise.all([upstream.close(), internet.close()]))

const world = useWorld({
  OPENAI_BASE_URL: `${upstream.origin}/openai/v1`,
  OPENMETER_BASE_URL: `${upstream.origin}/meter`,
  OPENMETER_API_KEY: 'meter-key',
  OPENMETER_CUSTOMER_TENANT_ID: 'customer-1',
  ...internet.environment,
  // Traces and logs are sent after this time.
  OTEL_EXPORTER_OTLP_ENDPOINT: `${upstream.origin}/telemetry`,
  OTEL_BSP_SCHEDULE_DELAY: '100',
  OTEL_BLRP_SCHEDULE_DELAY: '100',
})
let backendId: string
beforeAll(async () => {
  world.normalizer.alias(upstream.origin, 'upstream')
  backendId = await createOpenAiBackend(world.admin)
})

/** The usage events of a call, which are sent before it ends. */
const metered = () =>
  upstream.requests
    .filter(({ path }) => path.startsWith('/meter/'))
    .map(({ method, path, headers, body }) => {
      const request = { method, path, type: headers['content-type'] }
      return world.normalizer.value({ ...request, authorization: headers.authorization, body })
    })

const run = async (assistantId: string, call: string, args: unknown) => {
  internet.requests.length = 0
  const result = await callTool(world.alice, upstream.requests, assistantId, call, args)
  return result
}

const imageOf = async (events: unknown) => {
  const [, id] = /"type":"file","id":"([^"]+)"/.exec(JSON.stringify(events)) ?? []
  expect(id, JSON.stringify(events)).toBeDefined()
  return Buffer.from((await world.alice.get(`/api/files/${id}/content`)).bytes)
}

const inlineData = { mimeType: 'image/png', data: PNG.toString('base64') }
const candidates = [{ content: { role: 'model', parts: [{ inlineData }] }, finishReason: 'STOP' }]

describe('images made by Google', () => {
  const assistantWith = async (model: string) =>
    assistantWithTools(world, backendId, [
      await createTool(world.admin, 'imagegen.google', { apiKey: 'google-key', model }),
    ])

  it('Gemini creates and edits', async () => {
    respond = ({ path }) =>
      path.includes('stream')
        ? {
            headers: { 'content-type': 'text/event-stream' },
            body: `data: ${JSON.stringify({ candidates })}\r\n\r\n`,
          }
        : json({ candidates })
    const assistantId = await assistantWith('gemini-2.5-flash-image')
    const created = await run(assistantId, 'GenerateImage', { prompt: 'a dot', aspectRatio: '3:4' })
    expect((await imageOf(created.events)).equals(PNG)).toBe(true)
    expect(await describeUpstream(internet.requests, world.normalizer)).toMatchSnapshot()
    expect(metered()).toMatchSnapshot()

    const fileId = [await uploadFile(world.alice, 'dot.png', 'image/png', PNG)]
    const edited = await run(assistantId, 'EditImage', { prompt: 'bigger', fileId })
    expect((await imageOf(edited.events)).equals(PNG)).toBe(true)
    expect(await describeUpstream(internet.requests, world.normalizer)).toMatchSnapshot()
    expect(metered()).toMatchSnapshot()
  })

  it('Imagen creates', async () => {
    const prediction = { mimeType: 'image/png', bytesBase64Encoded: inlineData.data }
    respond = () => json({ predictions: [prediction] })
    const assistantId = await assistantWith('imagen-4.0-generate-001')
    const created = await run(assistantId, 'GenerateImage', { prompt: 'a dot' })
    expect((await imageOf(created.events)).equals(PNG)).toBe(true)
    expect(await describeUpstream(internet.requests, world.normalizer)).toMatchSnapshot()
    expect(metered()).toMatchSnapshot()
  })

  it('a refusal is reported and not metered', async () => {
    respond = () => json({ error: { code: 400, message: 'policy', status: 'INVALID' } }, 400)
    const refused = await run(await assistantWith('gemini-2.5-flash-image'), 'GenerateImage', {
      prompt: 'forbidden',
    })
    expect(internet.requests).toHaveLength(1)
    expect(world.normalizer.value(refused.output)).toMatchSnapshot()
    expect(refused.reply.text).not.toContain('google-key')
    expect(metered()).toEqual([])
  })
})

describe('images made by Replicate', () => {
  const assistant = async () =>
    assistantWithTools(world, backendId, [
      await createTool(world.admin, 'imagegen.replicate', {
        apiKey: 'replicate-key',
        model: 'version-1',
        input: { steps: 4 },
      }),
    ])

  it('are awaited and downloaded', async () => {
    let polls = 0
    const prediction = { id: 'p1', version: 'version-1', input: {} }
    respond = ({ headers, method }) => {
      if (headers.host === 'replicate.delivery') {
        return { headers: { 'content-type': 'image/png' }, body: PNG }
      }
      if (method === 'POST') return json({ ...prediction, status: 'starting' }, 201)
      polls += 1
      if (polls < 2) return json({ ...prediction, status: 'processing' })
      const output = ['https://replicate.delivery/out.png']
      return json({ ...prediction, status: 'succeeded', output })
    }
    const created = await run(await assistant(), 'GenerateImage', { prompt: 'a dot' })
    expect((await imageOf(created.events)).equals(PNG)).toBe(true)
    expect(await describeUpstream(internet.requests, world.normalizer)).toMatchSnapshot()
    expect(metered()).toMatchSnapshot()
  })

  it('may fail', async () => {
    respond = () => json({ id: 'p1', status: 'failed', error: 'out of memory' }, 201)
    const failed = await run(await assistant(), 'GenerateImage', { prompt: 'a dot' })
    expect(internet.requests).toHaveLength(1)
    expect(world.normalizer.value(failed.output)).toMatchSnapshot()
    expect(metered()).toEqual([])
  })
})

it('transcriptions are metered by duration', async () => {
  respond = ({ path }) => {
    if (path.endsWith('/upload')) return json({ upload_url: 'https://cdn.example.com/a' })
    return json({ id: 't1', status: 'completed', text: 'Hello.', audio_duration: 75 })
  }
  const tool = await createTool(world.admin, 'audiotranscribe.assemblyai', {
    apiKey: 'assembly-key',
    apiUrl: `${upstream.origin}/assembly`,
    pollIntervalMs: 1,
  })
  const fileId = await uploadFile(world.alice, 'a.mp3', 'audio/mpeg', Uint8Array.of(1, 2))
  await run(await assistantWithTools(world, backendId, [tool]), 'transcribe_audio', { fileId })
  expect(metered()).toMatchSnapshot()
})

describe('telemetry', () => {
  const attributesOf = (list: any[]) =>
    Object.fromEntries(list.map(({ key, value }) => [key, Object.values(value)[0]]))
  const exported = (signal: string) =>
    upstream.requests
      .filter(({ path }) => path === `/telemetry/v1/${signal}`)
      // Traces are also sent as protobuf, which tests do not read.
      .filter(({ headers }) => String(headers['content-type']).includes('json'))
      .map(({ body }) => body)

  it('has the requests to other services and the log', async () => {
    respond = () => json({ results: [] })
    const tool = await createTool(world.admin, 'websearch', {
      apiKey: 'exa-key',
      apiUrl: `${upstream.origin}/exa`,
    })
    const assistantId = await assistantWithTools(world, backendId, [tool])
    await run(assistantId, 'WebSearch', { query: 'x' })

    const [resource, span] = await eventually(async () => {
      for (const { resource, scopeSpans } of exported('traces').flatMap((b) => b.resourceSpans)) {
        for (const span of scopeSpans.flatMap(({ spans }: any) => spans)) {
          if (attributesOf(span.attributes)['http.url'].endsWith('/exa')) return [resource, span]
        }
      }
    })
    expect(attributesOf(resource.attributes)['service.name']).toBe('logicle-app')
    const { 'http.method': method, 'http.status_code': status } = attributesOf(span.attributes)
    expect({ kind: span.kind, method, status }).toEqual({ kind: 3, method: 'POST', status: 200 })

    const [group, record] = await eventually(async () => {
      for (const group of exported('logs').flatMap(({ resourceLogs }) => resourceLogs)) {
        for (const record of group.scopeLogs.flatMap(({ logRecords }: any) => logRecords)) {
          if (/^Invoked tool .*WebSearch/.test(record.body.stringValue)) return [group, record]
        }
      }
    })
    expect(attributesOf(group.resource.attributes)['service.name']).toBe('logicle-app')
    const { severityNumber, severityText, body } = record
    expect({ severityNumber, severityText, body }).toMatchSnapshot()
    expect(JSON.stringify([...exported('traces'), ...exported('logs')])).not.toContain('exa-key')
  })
})
