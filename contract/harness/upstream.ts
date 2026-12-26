import http from 'node:http'
import type { AddressInfo } from 'node:net'

export interface UpstreamRequest {
  method: string
  path: string
  headers: Record<string, unknown>
  body: any
}

type Responder = (request: UpstreamRequest) => {
  status?: number
  headers?: Record<string, string>
  body: string
}

/** A provider on localhost that records what it receives and plays back a script. */
export const startUpstream = async (respond: Responder) => {
  const requests: UpstreamRequest[] = []
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const text = Buffer.concat(chunks).toString('utf8')
    const isJson = req.headers['content-type']?.includes('json')
    const request: UpstreamRequest = {
      method: req.method ?? '',
      path: req.url ?? '',
      headers: req.headers,
      body: isJson ? JSON.parse(text) : text,
    }
    requests.push(request)
    const { status = 200, headers = {}, body } = respond(request)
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

export const eventStream = (events: { event?: string; data: unknown }[]) => ({
  headers: { 'content-type': 'text/event-stream' },
  body: events
    .map(({ event, data }) => {
      const payload = typeof data === 'string' ? data : JSON.stringify(data)
      return `${event ? `event: ${event}\n` : ''}data: ${payload}\n\n`
    })
    .join(''),
})
