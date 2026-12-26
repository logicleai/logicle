import { appendFileSync } from 'node:fs'
import type { Normalizer } from './normalize'

/** Transport details that are allowed to change with the HTTP stack. */
const IGNORED_HEADERS = new Set([
  'connection',
  'content-length',
  'date',
  'keep-alive',
  'transfer-encoding',
])

export interface Reply {
  method: string
  path: string
  status: number
  headers: Headers
  bytes: Uint8Array
  text: string
  /** Parsed body. Throws when the response is not JSON. */
  json: <T = any>() => T
}

export interface RequestOptions {
  json?: unknown
  body?: BodyInit
  headers?: Record<string, string>
  signal?: AbortSignal
}

const record = (method: string, path: string, status: number) => {
  const log = process.env.CONTRACT_REQUEST_LOG
  if (log) appendFileSync(log, `${JSON.stringify({ method, path, status })}\n`)
}

export class Client {
  readonly cookies = new Map<string, string>()

  constructor(
    readonly origin: string,
    private readonly defaultHeaders: Record<string, string> = {}
  ) {}

  /** The raw response, for tests that read a stream incrementally. */
  async fetch(method: string, path: string, options: RequestOptions = {}): Promise<Response> {
    const headers: Record<string, string> = {
      'sec-fetch-site': 'same-origin',
      'user-agent': 'logicle-contract-suite',
      ...this.defaultHeaders,
      ...(options.json !== undefined ? { 'content-type': 'application/json' } : {}),
      ...options.headers,
    }
    if (this.cookies.size > 0) {
      headers.cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ')
    }
    const response = await fetch(`${this.origin}${path}`, {
      method,
      headers,
      body: options.json !== undefined ? JSON.stringify(options.json) : options.body,
      // Needed to send a stream, and not yet in the type of the options.
      ...{ duplex: 'half' },
      redirect: 'manual',
      signal: options.signal ?? AbortSignal.timeout(30_000),
    })
    record(method, path, response.status)
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(';', 1)
      const separator = pair.indexOf('=')
      const value = pair.slice(separator + 1)
      if (value) this.cookies.set(pair.slice(0, separator), value)
      else this.cookies.delete(pair.slice(0, separator))
    }
    return response
  }

  async request(method: string, path: string, options: RequestOptions = {}): Promise<Reply> {
    const response = await this.fetch(method, path, options)
    const bytes = new Uint8Array(await response.arrayBuffer())
    const text = new TextDecoder().decode(bytes)
    return {
      method,
      path,
      status: response.status,
      headers: response.headers,
      bytes,
      text,
      json: () => JSON.parse(text),
    }
  }

  get = (path: string, options?: RequestOptions) => this.request('GET', path, options)
  delete = (path: string, options?: RequestOptions) => this.request('DELETE', path, options)
  post = (path: string, json?: unknown, options?: RequestOptions) =>
    this.request('POST', path, { json, ...options })
  put = (path: string, json?: unknown, options?: RequestOptions) =>
    this.request('PUT', path, { json, ...options })
  patch = (path: string, json?: unknown, options?: RequestOptions) =>
    this.request('PATCH', path, { json, ...options })
}

/** Splits an SSE body into frames without assuming how it was chunked. */
export const parseSse = (text: string) =>
  text
    .split('\n\n')
    .filter((frame) => frame.length > 0)
    .map((frame) => {
      const fields: Record<string, unknown> = {}
      for (const line of frame.split('\n')) {
        const separator = line.indexOf(': ')
        fields[line.slice(0, separator)] = line.slice(separator + 2)
      }
      if (typeof fields.data === 'string') fields.data = JSON.parse(fields.data)
      return fields
    })

/** The answer a user would read, joined from its streamed deltas. */
export const streamedText = (text: string) =>
  (parseSse(text) as { data: { type: string; text?: string } }[])
    .filter(({ data }) => data.type === 'text')
    .map(({ data }) => data.text)
    .join('')

const describeCookie = (cookie: string) =>
  cookie
    .replace(/^([^=]+)=([^;]+)/, '$1=<value>')
    .replace(/(expires)=[^;]+/i, '$1=<date>')
    .replace(/(max-age)=(\d+)/i, (_match, name, seconds) =>
      // The remaining lifetime is floored, so it can lose one second in flight.
      Number(seconds) === 0 ? `${name}=0` : `${name}=~${Math.round(Number(seconds) / 60)}min`
    )

/** The stable, reviewable form of a response that is written to golden files. */
export const describeReply = (reply: Reply, normalizer: Normalizer) => {
  const headers: Record<string, unknown> = {}
  for (const [name, value] of [...reply.headers].sort(([a], [b]) => a.localeCompare(b))) {
    if (IGNORED_HEADERS.has(name) || name === 'set-cookie') continue
    headers[name] = normalizer.text(value)
  }
  const cookies = reply.headers.getSetCookie().map(describeCookie)
  if (cookies.length > 0) headers['set-cookie'] = cookies

  const contentType = reply.headers.get('content-type') ?? ''
  let body: unknown
  if (reply.bytes.length === 0) body = null
  else if (contentType.includes('json')) body = normalizer.value(JSON.parse(reply.text))
  else if (contentType.includes('event-stream')) body = normalizer.value(parseSse(reply.text))
  else if (contentType.startsWith('text/')) body = normalizer.text(reply.text)
  else body = `<${reply.bytes.length} bytes>`

  return {
    request: `${reply.method} ${normalizer.text(reply.path)}`,
    status: reply.status,
    headers,
    body,
  }
}
