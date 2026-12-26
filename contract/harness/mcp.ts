import http from 'node:http'
import type { AddressInfo } from 'node:net'

/** Answers one JSON-RPC message as a server with a single tool. Notifications get no answer. */
export const answerMcp = (
  message: any,
  callResult: (args: any) => unknown,
  readResource?: (uri: string) => unknown
) => {
  const { id, method, params } = message
  if (id === undefined) return undefined
  const results: Record<string, () => unknown> = {
    initialize: () => ({
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {}, ...(readResource ? { resources: {} } : {}) },
      serverInfo: { name: 'fake', version: '1' },
    }),
    'tools/list': () => ({
      tools: [
        {
          name: 'lookup',
          description: 'Looks something up',
          inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
        },
      ],
    }),
    'tools/call': () => callResult(params.arguments),
    'resources/read': () => readResource?.(params.uri),
    ping: () => ({}),
  }
  return { jsonrpc: '2.0', id, result: results[method]() }
}

/** The older MCP transport: answers travel on one event stream, whatever the request. */
export const startSseMcpServer = async (callResult: (args: any) => unknown) => {
  const messages: { authorization?: string; body: any }[] = []
  let stream: http.ServerResponse | undefined
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET') {
      stream = res
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('event: endpoint\ndata: /messages?session=1\n\n')
      return
    }
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    messages.push({ authorization: req.headers.authorization, body })
    res.writeHead(202).end()
    const answer = answerMcp(body, callResult)
    if (answer) stream?.write(`event: message\ndata: ${JSON.stringify(answer)}\n\n`)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    messages,
    /** Drops the event stream, as a proxy does with an idle connection. */
    disconnect: () => stream?.destroy(),
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}
