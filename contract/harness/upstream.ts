import http from 'node:http'
import https from 'node:https'
import net, { type AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { createCertificate } from './identity'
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
  /** Drops the connection after the body, or never ends the answer. */
  ending?: 'dropped' | 'never'
}

type Responder = (request: UpstreamRequest) => UpstreamReply | Promise<UpstreamReply>

const listen = async (server: http.Server) => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

const close = (server: http.Server) =>
  new Promise<void>((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections()
  })

const playback =
  (respond: Responder, requests: UpstreamRequest[]): http.RequestListener =>
  async (req, res) => {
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
    const { status = 200, headers = {}, body, ending } = reply
    res.writeHead(status, { 'content-type': 'application/json', ...headers })
    if (!ending) return res.end(body)
    res.write(body ?? '', () => {
      // The client must have read the body before it learns that the rest is missing.
      if (ending === 'dropped') setTimeout(() => res.destroy(), 50)
    })
  }

/** A service on localhost that records what it receives and plays back a script. */
export const startUpstream = async (respond: Responder) => {
  const requests: UpstreamRequest[] = []
  const server = http.createServer(playback(respond, requests))
  const port = await listen(server)
  return { origin: `http://127.0.0.1:${port}`, requests, close: () => close(server) }
}

/**
 * Plays public hosts whose URLs are fixed in the server under test. The server
 * reaches them through its HTTPS proxy, which ends the TLS connection here with
 * a certificate the server was told to trust. Other hosts are refused.
 */
export const startInternet = async (hosts: string[], respond: Responder) => {
  const requests: UpstreamRequest[] = []
  const certificate = createCertificate(hosts)
  const tls = { cert: certificate.certificate, key: certificate.key }
  const server = https.createServer(tls, playback(respond, requests))
  const port = await listen(server)
  const tunnels = new Set<Duplex>()
  const proxy = http.createServer((_req, res) => res.writeHead(502).end())
  proxy.on('connect', (req, client: Duplex, head) => {
    const [host] = String(req.url).split(':')
    if (!hosts.includes(host)) return client.end('HTTP/1.1 502 Unknown host\r\n\r\n')
    const target = net.connect(port, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connected\r\n\r\n')
      target.write(head)
      client.pipe(target).pipe(client)
    })
    for (const [socket, other] of [
      [client, target],
      [target, client],
    ]) {
      tunnels.add(socket)
      socket.on('error', () => other.destroy())
      socket.on('close', () => {
        tunnels.delete(socket)
        other.destroy()
      })
    }
  })
  const proxyUrl = `http://127.0.0.1:${await listen(proxy)}`
  return {
    requests,
    key: certificate.key,
    /** Makes a server use this internet. */
    environment: {
      HTTPS_PROXY: proxyUrl,
      NODE_EXTRA_CA_CERTS: certificate.certificatePath,
      SSL_CERT_FILE: certificate.certificatePath,
    },
    close: async () => {
      for (const tunnel of tunnels) tunnel.destroy()
      await Promise.all([close(server), close(proxy)])
      certificate.dispose()
    },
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
      const host = String(headers.host)
      return {
        method,
        // Services on localhost are told apart by their path.
        ...(host.startsWith('127.0.0.1') ? {} : { host }),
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
