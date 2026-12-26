import { beforeAll, describe, expect, it } from 'vitest'
import {
  assistantDraft,
  createAssistant,
  createConversation,
  createMockBackend,
  PNG_DATA_URI,
  publishAssistant,
  uploadFile,
  userMessage,
} from './harness/fixtures'
import { expectReply, expectRows, useWorld } from './harness/world'

const world = useWorld()
let backendId: string

beforeAll(async () => {
  backendId = await createMockBackend(world.admin)
})

describe('assistant lifecycle', () => {
  it('goes from draft to published to deleted', async () => {
    const draft = assistantDraft(backendId, { iconUri: PNG_DATA_URI })
    const created = expectReply(world, await world.alice.post('/api/assistants', draft), 201).json()
    const url = `/api/assistants/${created.assistantId}`

    expectReply(world, await world.alice.get(url), 200)
    expectReply(world, await world.bob.get(url), 403)
    expectReply(world, await world.alice.post(`${url}/publish`, { versionName: 'v1' }), 200)

    const updated = await world.alice.patch(url, { name: 'Helper 2', systemPrompt: 'Be brief.' })
    expectReply(world, updated, updated.status)
    expect(updated.status).toBeLessThan(300)
    expect((await world.alice.get(url)).json()).toMatchObject({
      name: 'Helper 2',
      pendingChanges: true,
    })
    expectReply(world, await world.alice.get(`${url}/history`), 200)

    const reset = await world.alice.post(`${url}/reset-draft`)
    expectReply(world, reset, reset.status)
    expect((await world.alice.get(url)).json()).toMatchObject({ name: 'Helper' })

    expectReply(world, await world.alice.get(`${url}/usage`), 200)
    expectReply(world, await world.alice.patch(`${url}/visibility`, { hidden: true }), 204)
    expect((await world.alice.get(url)).json().hidden).toBe(true)
    expectReply(world, await world.bob.delete(url), 403)
    expectReply(world, await world.alice.delete(url), 204)
    const gone = await world.alice.get(url)
    expectReply(world, gone, gone.status)
  })

  it('exposes individual versions', async () => {
    const { assistantId } = await createAssistant(world.alice, backendId, { name: 'Versioned' })
    await world.alice.post(`/api/assistants/${assistantId}/publish`, {})
    await world.alice.patch(`/api/assistants/${assistantId}`, { name: 'Versioned 2' })
    const history = (await world.alice.get(`/api/assistants/${assistantId}/history`)).json()
    expect(history.length).toBeGreaterThan(1)
    // The draft copies the creation time of the version it derives from, so the
    // two are told apart by name.
    const published = history.find(({ name }: { name: string }) => name === 'Versioned')
    const url = `/api/assistants/drafts/${published.id}`
    expectReply(world, await world.alice.get(url), 200)
    expectReply(world, await world.alice.patch(url, { versionName: 'Renamed' }), 204)
    expectReply(world, await world.bob.get(url), 403)
    await expectRows(
      world,
      `select id, "assistantId", name, "versionName", model, tags, prompts from "AssistantVersion"
       where "assistantId" = ? order by name`,
      assistantId
    )
  })
})

describe('assistant sharing', () => {
  it('makes an assistant usable by others', async () => {
    const { assistantId } = await createAssistant(world.alice, backendId, { name: 'Shared' })
    const url = `/api/assistants/${assistantId}`
    await world.alice.post(`${url}/publish`, {})
    expectReply(world, await world.bob.get(`/api/me/assistants/${assistantId}`), 404)
    expectReply(world, await world.bob.post(`${url}/sharing`, [{ type: 'all' }]), 403)
    expectReply(world, await world.alice.post(`${url}/sharing`, [{ type: 'all' }]), 200)
    expectReply(world, await world.bob.get(`/api/me/assistants/${assistantId}`), 200)
    expectReply(world, await world.bob.get(`/api/me/assistants/${assistantId}/systemPrompt`), 200)
    expectReply(world, await world.alice.post(`${url}/sharing`, []), 200)
    expectReply(world, await world.bob.get(`/api/me/assistants/${assistantId}`), 404)
  })

  it('can be limited to one workspace', async () => {
    const workspace = (await world.admin.post('/api/workspaces', { name: 'Team' })).json()
    await world.admin.post(`/api/workspaces/${workspace.id}/members`, [
      { userId: world.aliceId, role: 'EDITOR' },
      { userId: world.bobId, role: 'MEMBER' },
    ])
    const { assistantId } = await createAssistant(world.alice, backendId, { name: 'Team helper' })
    const target = { type: 'workspace', workspaceId: workspace.id, workspaceName: workspace.name }
    await world.alice.post(`/api/assistants/${assistantId}/publish`, {})
    const shared = await world.alice.post(`/api/assistants/${assistantId}/sharing`, [target])
    expectReply(world, shared, 200)
    expect((await world.bob.get(`/api/me/assistants/${assistantId}`)).status).toBe(200)
  })

  it('allows cloning without touching the original', async () => {
    const assistantId = await publishAssistant(world.alice, backendId, { name: 'Original' })
    const cloned = await world.bob.post(`/api/assistants/${assistantId}/clone`)
    const clone = expectReply(world, cloned, 201).json()
    expect(clone.assistantId).not.toBe(assistantId)
    const copy = `/api/assistants/${clone.assistantId}`
    expect((await world.bob.get(copy)).json().owner).toBe(world.bobId)
    expect((await world.alice.get(copy)).status).toBe(403)
    await world.bob.patch(copy, { name: 'Fork' })
    expect((await world.alice.get(`/api/assistants/${assistantId}`)).json().name).toBe('Original')
  })

  it('transfers ownership', async () => {
    const { assistantId } = await createAssistant(world.alice, backendId, { name: 'Handover' })
    const url = `/api/assistants/${assistantId}`
    expectReply(world, await world.admin.put(`${url}/owner`, world.bobId), 204)
    expect((await world.bob.get(url)).status).toBe(200)
    expect((await world.alice.get(url)).status).toBe(403)
  })
})

describe('assistant catalogues', () => {
  it('list what each user may use', async () => {
    const assistantId = await publishAssistant(world.alice, backendId, { name: 'Catalogue' })
    const pin = await world.bob.patch(`/api/me/assistants/${assistantId}`, { pinned: true })
    expectReply(world, pin, 204)
    const read = async (path: string) => {
      const reply = await world.bob.get(path)
      expect(reply.status).toBe(200)
      return reply.json()
    }
    const byName = (items: { name: string }[]) =>
      items.map(({ name }) => name).sort((a, b) => a.localeCompare(b))
    expect(byName(await read('/api/me/assistants'))).toMatchSnapshot()
    expect(byName(await read('/api/me/assistants/explore'))).toMatchSnapshot()
    expect(byName(await read('/api/me/assistants/mine'))).toMatchSnapshot()
    expect((await read('/api/me/profile')).pinnedAssistants).toHaveLength(1)
    expectReply(world, await world.bob.get('/api/assistants/tags'), 200)
    const stats = await world.alice.get('/api/me/assistants/mine/stats')
    expect(stats.status).toBe(200)
    const all = await world.admin.get('/api/assistants')
    expect(byName(all.json())).toMatchSnapshot()
  })
})

describe('assistant knowledge', () => {
  it('takes ownership of uploaded files', async () => {
    const fileId = await uploadFile(world.alice, 'facts.txt', 'text/plain', 'The sky is blue.')
    const files = [{ id: fileId, name: 'facts.txt', type: 'text/plain', size: 16 }]
    const { assistantId } = await createAssistant(world.alice, backendId, { name: 'Wise', files })
    expect((await world.alice.get(`/api/files/${fileId}`)).json().owner).toMatchObject({
      ownerType: 'ASSISTANT',
      ownerId: assistantId,
    })
    expectReply(world, await world.bob.get(`/api/files/${fileId}/content`), 403)
  })

  it('refuses files the author cannot read', async () => {
    const fileId = await uploadFile(world.bob, 'private.txt', 'text/plain', 'Private to Bob')
    const files = [{ id: fileId, name: 'private.txt', type: 'text/plain', size: 14 }]
    const draft = assistantDraft(backendId, { name: 'Thief', files })
    const reply = await world.alice.post('/api/assistants', draft)
    expectReply(world, reply, reply.status)
    expect((await world.alice.get(`/api/files/${fileId}/content`)).status).not.toBe(200)
  })
})

describe('evaluation', () => {
  it('runs a draft and estimates its size without saving anything', async () => {
    const { assistantId } = await createAssistant(world.alice, backendId, { name: 'Draft' })
    const assistant = (await world.alice.get(`/api/assistants/${assistantId}`)).json()
    const messages = [
      {
        id: 'evaluation-1',
        conversationId: 'evaluation',
        parent: null,
        role: 'user',
        content: 'Ping',
        attachments: [],
        sentAt: '2026-01-01T00:00:00.000Z',
      },
    ]
    const request = { assistant, messages }
    const estimate = '/api/assistants/tokens/estimate'
    expectReply(world, await world.alice.post('/api/assistants/evaluate', request), 200)
    expectReply(world, await world.alice.post(`${estimate}?detail=true`, request), 200)
    await expectRows(world, `select count(*) as saved from "Message" where id like 'evaluation%'`)
  })

  const draftOf = async (overrides: Record<string, unknown> = {}) => {
    const { assistantId } = await createAssistant(world.alice, backendId, { name: 'Checked' })
    const reply = await world.alice.get(`/api/assistants/${assistantId}`)
    return { ...reply.json(), ...overrides }
  }
  const question = (overrides: Record<string, unknown> = {}) =>
    userMessage('evaluation', 'evaluation-2', 'Ping', overrides)

  it('refuses what it cannot run', async () => {
    const run = (assistant: unknown, messages: unknown[]) =>
      world.alice.post('/api/assistants/evaluate', { assistant, messages })
    expectReply(world, await run(await draftOf(), []), 400)
    expectReply(world, await run(await draftOf({ backendId: 'unknown' }), [question()]), 400)
    const fileId = await uploadFile(world.bob, 'bob.txt', 'text/plain', 'Private to Bob')
    const files = [{ id: fileId, name: 'bob.txt', type: 'text/plain', size: 14 }]
    expectReply(world, await run(await draftOf({ files }), [question()]), 403)
    const request = { assistant: await draftOf({ model: 'unknown' }), messages: [] }
    expectReply(world, await world.alice.post('/api/assistants/tokens/estimate', request), 400)
  })

  it('estimates a draft without messages, or with messages of no conversation', async () => {
    const assistant = await draftOf()
    const { conversationId: _none, ...message } = question()
    for (const messages of [[], [message]]) {
      const reply = await world.alice.post('/api/assistants/tokens/estimate', { assistant, messages })
      expect(reply.status, reply.text).toBe(200)
      expect(reply.json().estimate).toMatchSnapshot()
    }
  })
})

describe('the estimate of a message', () => {
  const estimate = (assistantId: string, body: Record<string, unknown>) =>
    world.alice.post(`/api/me/assistants/${assistantId}/tokens/estimate`, body)

  it('refuses what the user cannot read', async () => {
    const assistantId = await publishAssistant(world.alice, backendId)
    const other = await publishAssistant(world.alice, backendId)
    const conversationId = await createConversation(world.alice, other)
    const foreign = await createConversation(world.bob, assistantId)
    expectReply(world, await estimate('unknown', {}), 404)
    expectReply(world, await estimate(assistantId, { conversationId: foreign }), 404)
    expectReply(world, await estimate(assistantId, { conversationId }), 400)
    const missing = { conversationId, targetMessageId: 'unknown' }
    expectReply(world, await estimate(other, missing), 404)
  })

  it('counts the attachments', async () => {
    const assistantId = await publishAssistant(world.alice, backendId)
    const text = 'one two three four five '.repeat(100)
    const file = await uploadFile(world.alice, 'words.txt', 'text/plain', text)
    const foreign = await uploadFile(world.bob, 'words.txt', 'text/plain', text)
    const draftOf = async (attachmentFileIds: string[]) => {
      const reply = await estimate(assistantId, { draftText: 'Read', attachmentFileIds })
      expect(reply.status, reply.text).toBe(200)
      return reply.json().estimate.draft as number
    }
    expect(await draftOf([])).toBe(1)
    expect(await draftOf(['unknown'])).toBe(1)
    // 500 words, and a description with a random id whose size changes by a few tokens.
    expect(Math.abs((await draftOf([file])) - 565)).toBeLessThan(15)
    // The size of a file is given even to who cannot read it.
    expect(Math.abs((await draftOf([foreign])) - 565)).toBeLessThan(15)
  })
})

describe('an assistant update', () => {
  it('keeps the fields that an update leaves out', async () => {
    const contextCompression = { preset: 'aggressive', triggerAtTokens: 500 }
    const draft = { name: 'Long talks', contextCompression, versionName: 'v1' }
    const { assistantId } = await createAssistant(world.alice, backendId, draft)
    const url = `/api/assistants/${assistantId}`
    const before = (await world.alice.get(url)).json()

    // Nothing to change: the draft stays the published version.
    expect((await world.alice.patch(url, {})).status).toBe(204)
    expect((await world.alice.get(url)).json()).toEqual(before)

    expect((await world.alice.patch(url, { name: 'Longer talks' })).status).toBe(204)
    const { id, updatedAt, ...after } = (await world.alice.get(url)).json()
    expect(after).toEqual({
      ...Object.fromEntries(Object.entries(before).filter(([key]) => key in after)),
      name: 'Longer talks',
      pendingChanges: true,
    })
    expect(after.contextCompression).toEqual(contextCompression)
    expect((await world.alice.patch(url, { contextCompression: null })).status).toBe(204)
    expect((await world.alice.get(url)).json().contextCompression).toBeNull()
  })
})

describe('a creation that fails', () => {
  const count = async (table: string) => {
    const [row] = await world.backend.database.query(`select count(*) as total from "${table}"`)
    return Number(row.total)
  }
  const countAll = async () => {
    const tables = ['Assistant', 'AssistantVersion', 'Tool', 'PermissionTarget', 'File']
    return Promise.all(tables.map(count))
  }
  const box = (name: string, files: unknown[], type = 'public') => ({
    type: 'knowledge_box',
    name,
    description: '',
    configuration: { files },
    tags: [],
    icon: null,
    sharing: { type },
    promptFragment: '',
  })

  it('leaves no tool behind', async () => {
    const before = await countAll()
    const missing = { id: 'missing', name: 'a.txt', type: 'text/plain', size: 1 }
    const reply = await world.admin.post('/api/tools', box('Half', [missing]))
    expect(reply.status).toBe(500)
    expect(await countAll()).toEqual(before)
  })

  it('leaves no assistant behind', async () => {
    const before = await countAll()
    const draft = assistantDraft(backendId, { name: 'Half', tools: ['missing'] })
    expect((await world.alice.post('/api/assistants', draft)).status).toBe(500)
    expect(await countAll()).toEqual(before)
  })

  it('leaves no copy of an assistant or of its files behind', async () => {
    const tool = (await world.admin.post('/api/tools', box('Shown', []))).json()
    const file = await uploadFile(world.alice, 'k.txt', 'text/plain', 'knowledge')
    const files = [{ id: file, name: 'k.txt', type: 'text/plain', size: 9 }]
    const original = { name: 'With tool', tools: [tool.id], files }
    const assistantId = await publishAssistant(world.alice, backendId, original)
    const hidden = await world.admin.patch(`/api/tools/${tool.id}`, { sharing: { type: 'private' } })
    expect(hidden.status, hidden.text).toBeLessThan(300)
    const before = await countAll()
    expect((await world.bob.post(`/api/assistants/${assistantId}/clone`)).status).toBe(500)
    expect(await countAll()).toEqual(before)
  })
})
