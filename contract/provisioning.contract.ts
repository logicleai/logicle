import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client, streamedText } from './harness/client'
import { createConversation, userMessage } from './harness/fixtures'
import { temporaryRoot } from './harness/paths'
import { createStorage, startBackend } from './harness/server'
import { expectReply, expectRows, useWorld } from './harness/world'

const directory = mkdtempSync(path.join(temporaryRoot, 'logicle-contract-provision-'))
afterAll(() => rmSync(directory, { recursive: true, force: true }))

const write = (name: string, content: string) => {
  const file = path.join(directory, name)
  writeFileSync(file, content)
  return file
}

const provisioning = (suffix = '') => `
backends:
  mock-backend:
    providerType: mock
    name: Mock${suffix}
users:
  root:
    name: Root${suffix}
    email: admin@example.com
    role: ADMIN
    # The suite's password, hashed
    password: $2b$04$EEU15BPVVpOFSjrgltzNIO3EAnjDH4aLACdM.b7EOWEvPkhzMWPte
apiKeys:
  root-key:
    # The hash of "provisioned-key"
    key: $2b$04$0XepLE8vsiZV3q/S1PHPw.IH33DNcnLb1AemQCOYW3fPvASZkal7i
    userId: root
    description: Automation${suffix}
    expiresAt: null
tools:
  clock:
    type: timeofday
    name: Clock${suffix}
    capability: true
  search:
    type: websearch
    name: Search
    configuration:
      apiKey: \${SEARCH_KEY}
assistants:
  helper:
    owner: root
    backendId: mock-backend
    name: Helper${suffix}
    description: Provisioned
    model: mock-echo
    systemPrompt: Be kind.
    temperature: 0
    tokenLimit: 4096
    tags: [a]
    prompts: [Hi]
    tools: [clock]
assistantSharing:
  helper-sharing:
    assistantId: helper
    workspaceId: null
parameters:
  region:
    name: region
    description: Region${suffix}
    defaultValue: eu
`

describe('a provisioned server', () => {
  const file = write('provision.yaml', provisioning())
  const world = useWorld({ PROVISION_PATH: file, SEARCH_KEY: 'search-secret' }, { adminId: 'root' })
  let automation: Client

  beforeAll(() => {
    automation = new Client(world.backend.origin, {
      authorization: 'Bearer root-key.provisioned-key',
    })
  })

  it('has the declared entities', async () => {
    for (const url of [
      '/api/backends/mock-backend',
      '/api/users/root',
      '/api/tools/clock',
      '/api/tools/search',
      '/api/assistants/helper',
    ]) {
      expectReply(world, await world.admin.get(url), 200)
    }
    await expectRows(world, 'select * from "Parameter"')
  })

  it('protects them from changes', async () => {
    const entities = [
      ['/api/backends/mock-backend', { providerType: 'mock', name: 'Changed' }],
      ['/api/users/root', { name: 'Changed' }],
      ['/api/tools/clock', { name: 'Changed' }],
      ['/api/assistants/helper', { name: 'Changed' }],
    ] as const
    for (const [url, change] of entities) {
      const updated = await world.admin.patch(url, change)
      expectReply(world, updated, updated.status)
      const deleted = await world.admin.delete(url)
      expectReply(world, deleted, deleted.status)
      expect((await world.admin.get(url)).text).not.toContain('Changed')
    }
  })

  it('accepts the declared API key', async () => {
    expectReply(world, await automation.get('/api/me/profile'), 200)
    const stranger = new Client(world.backend.origin, {
      authorization: 'Bearer root-key.other-key',
    })
    expectReply(world, await stranger.get('/api/me/profile'), 401)
  })

  it('offers the assistant to everybody', async () => {
    const id = await createConversation(world.alice, 'helper')
    const reply = await world.alice.post('/api/chat', userMessage(id, 'provisioned-1', 'Hello'))
    expect(streamedText(reply.text)).toContain('Echo: Hello')
  })
})

it('applies changes to the file at the next start', async () => {
  const storage = await createStorage()
  const file = write('changing.yaml', provisioning())
  const env = { PROVISION_PATH: file }
  const names = async (origin: string) => {
    const client = new Client(origin, { authorization: 'Bearer root-key.provisioned-key' })
    const urls = ['backends/mock-backend', 'users/root', 'tools/clock', 'assistants/helper']
    const replies = await Promise.all(urls.map((url) => client.get(`/api/${url}`)))
    return replies.map((reply) => reply.json().name)
  }
  try {
    const first = await startBackend(env, storage)
    expect(await names(first.origin)).toEqual(['Mock', 'Root', 'Clock', 'Helper'])
    await first.stop()
    write('changing.yaml', provisioning(' 2'))
    const second = await startBackend(env, storage)
    expect(await names(second.origin)).toEqual(['Mock 2', 'Root 2', 'Clock 2', 'Helper 2'])
    await second.stop()
  } finally {
    await storage.dispose()
  }
})

it.each([
  ['an unknown tool type', 'tools: { x: { type: nonsense, name: X } }', 'nonsense'],
  ['a missing field', 'backends: { x: { providerType: mock } }', 'backends.x'],
  ['an invalid tool configuration', 'tools: { x: { type: websearch, name: X } }', 'apiKey'],
])('refuses to start with %s', async (_, content, reason) => {
  const file = write('invalid.yaml', content)
  await expect(startBackend({ PROVISION_PATH: file })).rejects.toThrow(reason)
})
