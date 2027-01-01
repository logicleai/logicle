import { beforeAll, describe, expect, it } from 'vitest'
import { parseSse, streamedText } from './harness/client'
import {
  createConversation,
  createMockBackend,
  eventually,
  publishAssistant,
  uploadFile,
  userMessage,
} from './harness/fixtures'
import { expectReply, expectRows, useWorld } from './harness/world'

const world = useWorld({ ENABLE_CHAT_FOLDERS: '1' })
let backendId: string
let assistantId: string

beforeAll(async () => {
  backendId = await createMockBackend(world.admin)
  assistantId = await publishAssistant(world.alice, backendId)
})

describe('chat', () => {
  it('streams an answer and persists both sides', async () => {
    const id = await createConversation(world.alice, assistantId)
    const reply = await world.alice.post('/api/chat', userMessage(id, 'chat-1', 'Hello'))
    expectReply(world, reply, 200)
    expect(streamedText(reply.text)).toBe('Echo: Hello')
    expectReply(world, await world.alice.get(`/api/conversations/${id}/messages`), 200)
    await expectRows(
      world,
      `select id, "conversationId", parent, role, content, version from "Message"
       where "conversationId" = ? order by "sentAt", parent is not null`,
      id
    )
    await expectRows(
      world,
      `select type, "userId", "assistantId", "conversationId", tokens, model, errors from "MessageAudit"
       where "conversationId" = ? order by type desc, "sentAt"`,
      id
    )
  })

  it('continues a branch', async () => {
    const id = await createConversation(world.alice, assistantId)
    await world.alice.post('/api/chat', userMessage(id, 'branch-1', 'First'))
    const [, answer] = (await world.alice.get(`/api/conversations/${id}/messages`)).json()
    const next = userMessage(id, 'branch-2', 'Second', { parent: answer.id })
    expectReply(world, await world.alice.post('/api/chat', next), 200)
    const other = userMessage(id, 'branch-3', 'Alternative', { parent: answer.id })
    expectReply(world, await world.alice.post('/api/chat', other), 200)
    const messages = (await world.alice.get(`/api/conversations/${id}/messages`)).json()
    expect(messages).toHaveLength(6)
  })

  it('calls tools', async () => {
    const tool = await world.admin.post('/api/tools', {
      type: 'timeofday',
      name: 'Clock',
      description: 'Tells the time',
      configuration: {},
      tags: [],
      icon: null,
      sharing: { type: 'public' },
      promptFragment: '',
    })
    const withTool = await publishAssistant(world.alice, backendId, { tools: [tool.json().id] })
    const id = await createConversation(world.alice, withTool)
    const reply = await world.alice.post('/api/chat', userMessage(id, 'tool-1', 'Time?'))
    expect(reply.status).toBe(200)
    const events = parseSse(reply.text) as { data: { type: string; part?: { type: string } } }[]
    // The tool prints the wall clock, so only the shape of the exchange is fixed.
    const shape = events.map(({ data }) => [data.type, data.part?.type ?? null])
    expect(shape.filter(([type]) => type !== 'text')).toMatchSnapshot()
    expect(streamedText(reply.text)).toMatch(/^Echo: Time\? \[tool result: .+\]$/)
  })

  it('attaches files and moves them to the conversation', async () => {
    const id = await createConversation(world.alice, assistantId)
    const fileId = await uploadFile(world.alice, 'note.txt', 'text/plain', 'hello world')
    const attachments = [{ id: fileId, name: 'note.txt', mimetype: 'text/plain', size: 11 }]
    const message = userMessage(id, 'file-1', 'Read this', { attachments })
    expectReply(world, await world.alice.post('/api/chat', message), 200)
    expectReply(world, await world.alice.get(`/api/files/${fileId}`), 200)
  })

  it('refuses attachments of other users', async () => {
    const id = await createConversation(world.alice, assistantId)
    const fileId = await uploadFile(world.bob, 'bob.txt', 'text/plain', 'hello world')
    const attachments = [{ id: fileId, name: 'bob.txt', mimetype: 'text/plain', size: 11 }]
    const message = userMessage(id, 'steal-1', 'Read this', { attachments })
    const reply = await world.alice.post('/api/chat', message)
    expect(reply.status).toBeGreaterThanOrEqual(400)
    expectReply(world, reply, reply.status)
  })

  it('refuses conversations of other users', async () => {
    const id = await createConversation(world.alice, assistantId)
    expectReply(world, await world.bob.post('/api/chat', userMessage(id, 'intruder-1', 'Hi')), 403)
    expectReply(world, await world.bob.get(`/api/conversations/${id}`), 403)
    expectReply(world, await world.bob.get(`/api/conversations/${id}/messages`), 403)
    expectReply(world, await world.bob.patch(`/api/conversations/${id}`, { name: 'x' }), 403)
    expectReply(world, await world.bob.delete(`/api/conversations/${id}`), 403)
  })
})

describe('chat runs', () => {
  it('run in the background and can be replayed', async () => {
    const id = await createConversation(world.alice, assistantId)
    const started = await world.alice.post('/api/chat/runs', userMessage(id, 'run-1', 'Hello'))
    expect(started.status).toBe(201)
    const run = started.json()
    const events = `/api/chat/runs/${run.id}/events`
    expectReply(world, await world.alice.get(events), 200)
    const replay = parseSse((await world.alice.get(`${events}?afterSequence=1`)).text)
    expect(replay[0].id).toBe('2')
    expectReply(world, await world.bob.get(events), 403)
    expectReply(world, await world.bob.post(`/api/chat/runs/${run.id}/stop`), 403)
    const stopped = await world.alice.post(`/api/chat/runs/${run.id}/stop`)
    expectReply(world, stopped, 200)
    await eventually(async () => {
      const active = (await world.alice.get(`/api/conversations/${id}/active-run`)).json()
      return active.run === null || active.run.status !== 'running' ? true : undefined
    })
    expectReply(world, await world.alice.get(`/api/conversations/${id}/active-run`), 200)
  })
})

describe('responses API', () => {
  it('starts and continues a conversation', async () => {
    const request = { assistant: assistantId, content: 'Hello' }
    const first = expectReply(world, await world.alice.post('/api/v1/responses', request), 200)
    const next = { previous_response: first.json().id, content: 'Again' }
    expectReply(world, await world.alice.post('/api/v1/responses', next), 200)
  })

  it('requires exactly one starting point', async () => {
    const request = { assistant: assistantId, previous_response: 'x', content: 'Hello' }
    expectReply(world, await world.alice.post('/api/v1/responses', request), 400)
  })
})

describe('conversations', () => {
  it('are renamed, filed, searched and deleted', async () => {
    const id = await createConversation(world.alice, assistantId, 'Quarterly report')
    await world.alice.post('/api/chat', userMessage(id, 'crud-1', 'Needle in a haystack'))
    const url = `/api/conversations/${id}`
    expectReply(world, await world.alice.get(url), 200)
    const renamed = await world.alice.patch(url, { name: 'Annual report' })
    expectReply(world, renamed, renamed.status)
    expect(renamed.status).toBeLessThan(300)

    const folder = (await world.alice.post('/api/me/folders', { name: 'Reports' })).json()
    const filed = { conversationId: id }
    expectReply(world, await world.alice.post(`/api/me/folders/${folder.id}`, filed), 204)
    expectReply(world, await world.alice.get(`/api/me/folders/${folder.id}/conversations`), 200)

    const search = (query: string) => world.alice.post(`/api/conversations/search?query=${query}`)
    expectReply(world, await search('NEEDLE'), 200)
    expectReply(world, await search('absent'), 200)
    expectReply(world, await search(''), 400)

    expectReply(world, await world.alice.delete(url), 204)
    expectReply(world, await world.alice.get(url), 404)
  })

  it('are paginated by a cursor', async () => {
    const reply = await world.alice.get('/api/conversations')
    expect(reply.status).toBe(200)
    expect(reply.json().nextCursor).toBeNull()
    expect(reply.json().conversations.length).toBeGreaterThan(0)
    expectReply(world, await world.alice.get('/api/conversations?cursor=garbage'), 400)
  })

  it('are only those of the owner on every page', async () => {
    await createConversation(world.bob, await publishAssistant(world.bob, backendId))
    const [theirs] = (await world.bob.get('/api/conversations')).json().conversations
    const sortKey = theirs.lastMsgSentAt ?? theirs.createdAt
    const cursor = Buffer.from(JSON.stringify({ sortKey, id: `${theirs.id}0` })).toString('base64url')
    const idsOf = async (user: typeof world.bob) =>
      (await user.get(`/api/conversations?cursor=${cursor}`))
        .json()
        .conversations.map(({ id }: { id: string }) => id)
    expect(await idsOf(world.bob)).toContain(theirs.id)
    expect(await idsOf(world.alice)).not.toContain(theirs.id)
  })

  it('allow editing and deleting single messages', async () => {
    const id = await createConversation(world.alice, assistantId)
    const original = userMessage(id, 'edit-1', 'Before')
    await world.alice.post('/api/chat', original)
    const messages = `/api/conversations/${id}/messages`
    const edited = { ...original, content: 'After' }
    expectReply(world, await world.bob.put(`${messages}/edit-1`, edited), 403)
    expectReply(world, await world.alice.put(`${messages}/edit-1`, edited), 204)
    expectReply(world, await world.alice.get(messages), 200)
    const answer = (await world.alice.get(messages)).json()[1]
    expectReply(world, await world.alice.delete(`${messages}/${answer.id}`), 204)
    expectReply(world, await world.alice.delete(messages), 403)
    expectReply(world, await world.alice.delete(`${messages}?ids=edit-1,foreign`), 403)
    expectReply(world, await world.alice.delete(`${messages}?ids=edit-1`), 204)
    expect((await world.alice.get(messages)).json()).toEqual([])
  })

  it('collect feedback', async () => {
    const id = await createConversation(world.alice, assistantId)
    await world.alice.post('/api/chat', userMessage(id, 'feedback-1', 'Rate me'))
    const [, answer] = (await world.alice.get(`/api/conversations/${id}/messages`)).json()
    const url = `/api/conversations/${id}/messages/${answer.id}/feedback`
    expectReply(world, await world.alice.get(url), 200)
    expectReply(world, await world.alice.put(url, { feedback: 'like', comment: 'Nice' }), 204)
    // Insert and update are separate code paths, so both results are read back.
    expect((await world.alice.get(url)).json().feedback).toBe('like')
    expectReply(world, await world.alice.put(url, { feedback: 'dislike' }), 204)
    expectReply(world, await world.alice.get(url), 200)
    expectReply(world, await world.alice.get(`/api/conversations/${id}/feedbacks`), 200)
    expectReply(world, await world.admin.get('/api/feedbacks?feedback=dislike'), 200)
    expectReply(world, await world.admin.get('/api/feedbacks?feedback=like'), 200)
    expectReply(world, await world.alice.delete(url), 204)
    expectReply(world, await world.alice.get(url), 200)
  })

  it('export to Word', async () => {
    const id = await createConversation(world.alice, assistantId)
    const markdown = '# Title\n\nSome **bold** text.\n\n| a | b |\n| - | - |\n| 1 | 2 |\n'
    const reply = await world.alice.post(`/api/conversations/${id}/export/docx`, { markdown })
    expect(reply.status).toBe(200)
    expect(reply.headers.get('content-type')).toMatchSnapshot()
    expect(reply.headers.get('content-disposition')).toMatchSnapshot()
    expect(new TextDecoder().decode(reply.bytes.slice(0, 2))).toBe('PK')
  })

  it('are shared as a snapshot', async () => {
    const id = await createConversation(world.alice, assistantId, 'Public')
    await world.alice.post('/api/chat', userMessage(id, 'share-1', 'Shared content'))
    const url = `/api/conversations/${id}/share`
    expectReply(world, await world.bob.post(url), 403)
    const share = expectReply(world, await world.alice.post(url), 200).json()
    expectReply(world, await world.alice.get(url), 200)
    expectReply(world, await world.bob.get(`/api/share/${share.id}`), 200)
    expectReply(world, await world.bob.get(`/api/share/${share.id}/messages`), 200)
    const cloned = await world.bob.post(`/api/share/${share.id}/clone`)
    expectReply(world, cloned, cloned.status)
    expect(cloned.status).toBeLessThan(300)
    const exported = await world.bob.post(`/api/share/${share.id}/export/docx`, { markdown: 'Hi' })
    expect(exported.status).toBe(200)
    expectReply(world, await world.alice.patch(url), 204)
    expectReply(world, await world.alice.delete(url), 204)
    expectReply(world, await world.bob.get(`/api/share/${share.id}`), 404)
  })

  it('estimate the next request', async () => {
    const id = await createConversation(world.alice, assistantId)
    await world.alice.post('/api/chat', userMessage(id, 'estimate-1', 'Count these tokens'))
    const url = `/api/me/assistants/${assistantId}/tokens/estimate?detail=true`
    const request = { conversationId: id, draftText: 'And these, too: perché no?' }
    expectReply(world, await world.alice.post(url, request), 200)
  })
})

describe('analytics', () => {
  it('aggregate the traffic above', async () => {
    const reports = ['usage', 'usage/byuser', 'usage/byassistant']
    for (const name of [...reports, 'activity/byuser', 'activity/byassistant']) {
      const reply = await world.admin.get(`/api/analytics/${name}?period=last_week`)
      expect(reply.status, name).toBe(200)
      const body = reply.json()
      // Buckets follow the clock. Their fields and grand totals do not.
      const listName = Object.keys(body).find((key) => Array.isArray(body[key]))
      const items: Record<string, unknown>[] = Array.isArray(body) ? body : body[listName ?? '']
      const totals: Record<string, number> = {}
      for (const [key, value] of items.flatMap((item) => Object.entries(item))) {
        if (typeof value === 'number') totals[key] = (totals[key] ?? 0) + value
      }
      expect(items.length, name).toBeGreaterThan(0)
      expect({
        name,
        fields: Array.isArray(body) ? null : Object.keys(body).sort(),
        itemFields: Object.keys(items[0]).sort(),
        totals,
      }).toMatchSnapshot()
    }
    const activity = await world.admin.get('/api/analytics/activity?period=last_week')
    expectReply(world, activity, 200)
    expectReply(world, await world.admin.get('/api/analytics/usage?period=custom'), 400)
  })
})

// Last in the file, because the analytics above count every message.
describe('messages of the same millisecond', () => {
  // Ids sort before and after any generated one, so an id cannot decide by luck.
  it.each(['-first', 'zzzzz-last'])(
    'are shared up to the last one (question %s)',
    async (questionId) => {
      const id = await createConversation(world.alice, assistantId, 'Tie')
      await world.alice.post('/api/chat', userMessage(id, questionId, 'Same millisecond'))
      await world.backend.database.change(
        'update "Message" set "sentAt" = ? where "conversationId" = ?',
        '2026-01-01T00:00:00.000Z',
        id
      )
      const share = (await world.alice.post(`/api/conversations/${id}/share`)).json()
      const messages = (await world.bob.get(`/api/share/${share.id}/messages`)).json()
      expect(messages.map(({ role }: any) => role)).toEqual(['user', 'assistant'])
    }
  )
})
