// An MCP server on standard input and output, started by the server under test.
// Its tools show how it was started and use the file bridge on descriptor 3.
import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import readline from 'node:readline'

const bridge = process.env.LOGICLE_FILE_BRIDGE_FD
  ? new net.Socket({ fd: Number(process.env.LOGICLE_FILE_BRIDGE_FD) })
  : undefined

let received = Buffer.alloc(0)
let wake = () => {}
bridge?.on('data', (chunk) => {
  received = Buffer.concat([received, chunk])
  wake()
})
const take = async (length) => {
  while (length() === undefined) await new Promise((resolve) => (wake = resolve))
  const size = length()
  const taken = received.subarray(0, size)
  received = received.subarray(size)
  return taken
}
const readHeader = async () => {
  const line = await take(() => {
    const end = received.indexOf('\n')
    return end < 0 ? undefined : end + 1
  })
  return JSON.parse(line.toString('utf8'))
}

const ENVIRONMENT =
  /^(HOME|TMPDIR|LANG|MCP_SANDBOX_DIR|LOGICLE_.*|FAKE_.*|DATABASE_URL|NEXTAUTH_SECRET)$/

const tools = {
  describe_process: async () => ({
    arguments: process.argv.slice(2),
    directory: process.cwd(),
    environment: Object.fromEntries(
      Object.entries(process.env)
        .filter(([name]) => ENVIRONMENT.test(name))
        .sort(([a], [b]) => a.localeCompare(b))
    ),
  }),
  read_file: async ({ id }) => {
    bridge.write(`${JSON.stringify({ type: 'read-file', requestId: 'r1', id })}\n`)
    const header = await readHeader()
    const content = header.type === 'file' ? await take(() => bytesOr(header.size)) : undefined
    return { header, content: content?.toString('utf8') }
  },
  publish_file: async ({ text }) => {
    const data = Buffer.from(text)
    const header = { type: 'publish-artifact', requestId: 'r2', name: 'made.txt' }
    bridge.write(`${JSON.stringify({ ...header, mimeType: 'text/plain', size: data.length })}\n`)
    bridge.write(data)
    return { header: await readHeader() }
  },
  crash: async () => process.exit(1),
  // The first process dies. The one that serves the second attempt answers.
  crash_once: async ({ marker }) => {
    if (existsSync(marker)) return tools.describe_process()
    writeFileSync(marker, '')
    process.exit(1)
  },
}
const bytesOr = (size) => (received.length >= size ? size : undefined)

const answer = async ({ method, params }) => {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'stdio', version: '1' },
      }
    case 'tools/list':
      if (process.env.FAKE_DISCOVERY_LOG) {
        const names = JSON.stringify(Object.keys(process.env))
        appendFileSync(process.env.FAKE_DISCOVERY_LOG, `${names}\n`)
      }
      return {
        tools: Object.keys(tools).map((name) => ({ name, inputSchema: { type: 'object' } })),
      }
    case 'tools/call': {
      const result = await tools[params.name](params.arguments ?? {})
      return { content: [{ type: 'text', text: JSON.stringify(result) }] }
    }
    default:
      return {}
  }
}

const input = readline.createInterface({ input: process.stdin })
input.on('line', async (line) => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  const result = await answer(message)
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`)
})
input.on('close', () => process.exit(0))
