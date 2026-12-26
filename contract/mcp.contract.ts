import { randomUUID } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createConversation, uploadFile, userMessage } from './harness/fixtures'
import { startSseMcpServer } from './harness/mcp'
import { callTool, isModelRequest, obedientModel } from './harness/model'
import { repoRoot, temporaryRoot } from './harness/paths'
import { assistantWithTools, createTool } from './harness/tools'
import { startUpstream } from './harness/upstream'
import { useWorld } from './harness/world'

const upstream = await startUpstream(obedientModel)
const sse = await startSseMcpServer(({ key }) => ({
  content: [{ type: 'text', text: `value of ${key}` }],
}))
const directory = mkdtempSync(path.join(temporaryRoot, 'logicle-contract-mcp-'))
afterAll(async () => {
  await Promise.all([upstream.close(), sse.close()])
  rmSync(directory, { recursive: true, force: true })
})

const sandboxes = path.join(directory, 'sandboxes')
const discoveryLog = path.join(directory, 'discovery.jsonl')
const local = (overrides: Record<string, unknown> = {}) => ({
  transport: 'stdio',
  command: process.execPath,
  args: [path.join(repoRoot, 'contract/harness/stdio-mcp-server.mjs'), 'one', 'two words'],
  env: { FAKE_SETTING: 'on', HOME: '/not/this/one' },
  ...overrides,
})
// JSON is also YAML.
const provisioning = path.join(directory, 'provision.yaml')
writeFileSync(
  provisioning,
  JSON.stringify({
    backends: { openai: { providerType: 'openai', name: 'OpenAI', apiKey: 'openai-key' } },
    tools: {
      discovered: {
        type: 'mcp',
        name: 'Discovered',
        configuration: local({
          sandbox: { mode: 'conversation', root: sandboxes },
          env: { FAKE_SETTING: 'on', FAKE_DISCOVERY_LOG: discoveryLog },
        }),
      },
      local: { type: 'mcp', name: 'Local', configuration: local() },
      sandboxed: {
        type: 'mcp',
        name: 'Sandboxed',
        configuration: local({ sandbox: { mode: 'conversation', root: sandboxes } }),
      },
      remote: {
        type: 'mcp',
        name: 'Remote',
        configuration: {
          url: `${sse.origin}/provisioned/sse`,
          // Resolved from the environment of the server.
          authentication: { type: 'bearer', bearerToken: '${MCP_TOKEN}' },
        },
      },
    },
  })
)

const world = useWorld({
  OPENAI_BASE_URL: `${upstream.origin}/openai/v1`,
  PROVISION_PATH: provisioning,
  MCP_TOKEN: 'token-from-environment',
})
beforeAll(() => {
  world.normalizer.alias(directory, 'directory')
  world.normalizer.alias(repoRoot, 'repository')
})

const textOf = (output: any) => JSON.parse(output[0].text)
const assistantWith = (...tools: string[]) => assistantWithTools(world, 'openai', tools)
const call = (assistantId: string, name: string, args: unknown = {}) =>
  callTool(world.alice, upstream.requests, assistantId, name, args)

describe('MCP over SSE', () => {
  const tool = () =>
    createTool(world.admin, 'mcp', {
      url: `${sse.origin}/sse`,
      authentication: { type: 'bearer', bearerToken: 'sse-token' },
    })

  it('calls a tool', async () => {
    sse.messages.length = 0
    const run = await call(await assistantWith(await tool()), 'lookup', { key: 'k' })
    expect(world.normalizer.value({ output: run.output, messages: sse.messages })).toMatchSnapshot()
  })

  it('connects again after a dropped connection', async () => {
    const assistantId = await assistantWith(await tool())
    const first = await call(assistantId, 'lookup', { key: 'a' })
    sse.disconnect()
    const second = await call(assistantId, 'lookup', { key: 'b' })
    expect([first.output, second.output]).toMatchSnapshot()
  })

  it('takes the token of a provisioned tool from the environment', async () => {
    sse.messages.length = 0
    await call(await assistantWith('remote'), 'lookup', { key: 'k' })
    expect(new Set(sse.messages.map(({ authorization }) => authorization))).toEqual(
      new Set(['Bearer token-from-environment'])
    )
  })
})

describe('MCP over standard input and output', () => {
  it('starts the declared command', async () => {
    const run = await call(await assistantWith('local'), 'describe_process')
    const { directory: cwd, environment, ...rest } = textOf(run.output)
    expect(rest).toMatchSnapshot()
    expect(cwd).toBe(repoRoot)
    expect(environment.FAKE_SETTING).toBe('on')
    // The secrets of the server stay out of a process that is not sandboxed.
    expect(Object.keys(environment)).not.toContain('DATABASE_URL')
    expect(Object.keys(environment)).not.toContain('NEXTAUTH_SECRET')
  })

  it('survives a crash of the process', async () => {
    const assistantId = await assistantWith('local')
    const crashed = await call(assistantId, 'crash')
    expect(world.normalizer.value(crashed.output)).toMatchSnapshot()
    const next = await call(assistantId, 'describe_process')
    expect(textOf(next.output).arguments).toEqual(['one', 'two words'])
  })

  it('is reserved to provisioned tools', async () => {
    const id = await createTool(world.admin, 'mcp', local(), 'Forbidden')
    const run = await call(await assistantWith(id), 'describe_process')
    expect(run.output).toBeUndefined()
    expect(run.modelRequests[0].body.tools).toBeUndefined()
  })
})

describe('a sandboxed MCP server', () => {
  it('has a directory and a process for each conversation', async () => {
    const assistantId = await assistantWith('sandboxed')
    const run = await call(assistantId, 'describe_process')
    const description = textOf(run.output)
    expect(description.directory).toBe(path.join(sandboxes, run.conversationId))
    expect(readdirSync(description.directory).sort()).toEqual(['home', 'tmp'])
    world.normalizer.alias(run.conversationId, 'conversation')
    expect(world.normalizer.value(description)).toMatchSnapshot()
    const other = await call(assistantId, 'describe_process')
    expect(textOf(other.output).directory).toBe(path.join(sandboxes, other.conversationId))
  })

  it('stays in its sandbox when a call is tried again', async () => {
    const assistantId = await assistantWith('sandboxed')
    const run = await call(assistantId, 'crash_once', { marker: path.join(directory, 'crashed') })
    const { directory: cwd, environment } = textOf(run.output)
    expect(cwd).toBe(path.join(sandboxes, run.conversationId))
    expect(environment.MCP_SANDBOX_DIR).toBe(cwd)
  })

  it('lists its functions without the secrets of the server', async () => {
    const run = await call(await assistantWith('discovered'), 'describe_process')
    expect(textOf(run.output).environment.FAKE_SETTING).toBe('on')
    const processes = readFileSync(discoveryLog, 'utf8').trim().split('\n')
    for (const names of processes.map((line) => JSON.parse(line) as string[])) {
      expect(names).toEqual(expect.arrayContaining(['PATH', 'FAKE_SETTING', 'LOGICLE_MCP_SANDBOX']))
      for (const secret of ['DATABASE_URL', 'NEXTAUTH_SECRET', 'MCP_TOKEN']) {
        expect(names).not.toContain(secret)
      }
    }
  })

  it('reads only the files of the user', async () => {
    const assistantId = await assistantWith('sandboxed')
    const own = await uploadFile(world.alice, 'own.txt', 'text/plain', 'perché no?')
    const foreign = await uploadFile(world.bob, 'foreign.txt', 'text/plain', 'private')
    const results: unknown[] = []
    for (const id of [own, foreign, 'missing', '../etc/passwd']) {
      results.push(textOf((await call(assistantId, 'read_file', { id })).output))
    }
    expect(world.normalizer.value(results)).toMatchSnapshot()
  })

  it('gives files to the user', async () => {
    const run = await call(await assistantWith('sandboxed'), 'publish_file', { text: 'made è' })
    expect(world.normalizer.value(run.events)).toMatchSnapshot()
    const [, id] = /"type":"file","id":"([^"]+)"/.exec(JSON.stringify(run.events)) as string[]
    expect((await world.alice.get(`/api/files/${id}/content`)).text).toBe('made è')
    expect((await world.bob.get(`/api/files/${id}/content`)).status).toBeGreaterThanOrEqual(400)
  })
})

describe('the context sent with a call', () => {
  it('names the conversation, the user and the shared workspaces', async () => {
    const workspace = (await world.admin.post('/api/workspaces', { name: 'Shared' })).json()
    const other = (await world.admin.post('/api/workspaces', { name: 'Not shared' })).json()
    for (const { id } of [workspace, other]) {
      const members = [{ userId: world.aliceId, role: 'EDITOR' }]
      await world.admin.post(`/api/workspaces/${id}/members`, members)
    }
    const assistantId = await assistantWith('remote')
    const sharing = [{ type: 'workspace', workspaceId: workspace.id, workspaceName: 'Shared' }]
    const shared = await world.alice.post(`/api/assistants/${assistantId}/sharing`, sharing)
    expect(shared.status, shared.text).toBe(200)

    const id = await createConversation(world.alice, assistantId)
    sse.messages.length = 0
    const content = JSON.stringify({ call: 'lookup', args: { key: 'k' } })
    await world.alice.post('/api/chat', userMessage(id, randomUUID(), content))
    const { body } = sse.messages.find((message) => message.body.method === 'tools/call') as any
    world.normalizer.alias(workspace.id, 'shared workspace')
    world.normalizer.alias(id, 'conversation')
    expect(world.normalizer.value(body.params)).toMatchSnapshot()
    expect(upstream.requests.filter(isModelRequest).length).toBeGreaterThan(0)
  })
})
