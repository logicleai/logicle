import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Normalizer } from './normalize'

export interface UpstreamRequest {
  method: string
  path: string
  headers: Record<string, unknown>
  /** Parsed when the request declares JSON, text otherwise. */
  body: any
  bytes: Buffer
}

export interface UpstreamReply {
  status?: number
  headers?: Record<string, string>
  body?: string | Uint8Array
}

type Responder = (request: UpstreamRequest) => UpstreamReply | Promise<UpstreamReply>

/** A service on localhost that records what it receives and plays back a script. */
export const startUpstream = async (respond: Responder) => {
  const requests: UpstreamRequest[] = []
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const bytes = Buffer.concat(chunks)
    const text = bytes.toString('utf8')
    const isJson = req.headers['content-type']?.includes('json') && text.length > 0
    const request: UpstreamRequest = {
      method: req.method ?? '',
      path: req.url ?? '',
      headers: req.headers,
      body: isJson ? JSON.parse(text) : text,
      bytes,
    }
    requests.push(request)
    // A mistake in a script must not leave the server under test waiting.
    const reply = await Promise.resolve(request)
      .then(respond)
      .catch((error): UpstreamReply => ({ status: 599, body: `Broken script: ${error}` }))
    const { status = 200, headers = {}, body } = reply
    res.writeHead(status, { 'content-type': 'application/json', ...headers })
    res.end(body)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}

export const json = (body: unknown, status = 200): UpstreamReply => ({
  status,
  body: JSON.stringify(body),
})

export const eventStream = (events: { event?: string; data: unknown }[]) => ({
  headers: { 'content-type': 'text/event-stream' },
  body: events
    .map(({ event, data }) => {
      const payload = typeof data === 'string' ? data : JSON.stringify(data)
      return `${event ? `event: ${event}\n` : ''}data: ${payload}\n\n`
    })
    .join(''),
})

/** Credentials and semantics matter to a provider. SDK fingerprints do not. */
const RELEVANT_HEADERS = [
  'accept',
  'anthropic-beta',
  'anthropic-version',
  'authorization',
  'content-type',
  'x-api-key',
  'x-goog-api-key',
  'x-litellm-customer-id',
  'x-tenant-id',
]

const describeForm = async ({ headers, bytes }: UpstreamRequest, normalizer: Normalizer) => {
  const contentType = String(headers['content-type'])
  const form = await new Response(new Uint8Array(bytes), {
    headers: { 'content-type': contentType },
  }).formData()
  return [...form].map(([name, value]) =>
    typeof value === 'string'
      ? [name, normalizer.text(value)]
      : [name, { file: normalizer.text(value.name), type: value.type, size: value.size }]
  )
}

/** Form boundaries are random, so a form is described by its fields. */
export const describeUpstream = (requests: UpstreamRequest[], normalizer: Normalizer) =>
  Promise.all(
    requests.map(async (request) => {
      const { method, path, headers, body } = request
      const isForm = String(headers['content-type']).startsWith('multipart/form-data')
      return {
        method,
        path: normalizer.text(path),
        headers: Object.fromEntries(
          RELEVANT_HEADERS.filter((name) => headers[name] !== undefined).map((name) => [
            name,
            isForm && name === 'content-type'
              ? 'multipart/form-data'
              : normalizer.text(String(headers[name])),
          ])
        ),
        body: isForm ? await describeForm(request, normalizer) : normalizer.value(body),
      }
    })
  )
