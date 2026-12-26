import { beforeAll, describe, expect, it } from 'vitest'
import {
  assistantDraft,
  createConversation,
  createMockBackend,
  publishAssistant,
  userMessage,
} from './harness/fixtures'
import { useWorld } from './harness/world'

/**
 * Requests that SQLite and PostgreSQL would answer differently if left to
 * themselves. The API must hide the difference.
 */
const world = useWorld({ ENABLE_CHAT_FOLDERS: '1' })
let backendId: string
let assistantId: string

beforeAll(async () => {
  backendId = await createMockBackend(world.admin)
  assistantId = await publishAssistant(world.admin, backendId)
})

const search = async (query: string) => {
  const reply = await world.alice.post(
    `/api/conversations/search?query=${encodeURIComponent(query)}`
  )
  expect(reply.status).toBe(200)
  return reply.json().map(({ conversation }: any) => conversation.name)
}

it('refreshing the shares of a conversation that has none', async () => {
  const id = await createConversation(world.alice, assistantId, 'Never shared')
  await world.alice.post('/api/chat', userMessage(id, 'unshared-1', 'Hello'))
  const reply = await world.alice.patch(`/api/conversations/${id}/share`)
  expect(reply.status).toBe(204)
})

it('conversations without messages in a folder', async () => {
  const folder = (await world.alice.post('/api/me/folders', { name: 'Mixed' })).json()
  const used = await createConversation(world.alice, assistantId, 'Used')
  await world.alice.post('/api/chat', userMessage(used, 'folder-1', 'Hello'))
  const empty = await createConversation(world.alice, assistantId, 'Empty')
  for (const id of [used, empty]) {
    await world.backend.database.change(
      'insert into "ConversationFolderMembership" ("conversationId", "folderId") values (?, ?)',
      id,
      folder.id
    )
  }
  const listed = await world.alice.get(`/api/me/folders/${folder.id}/conversations`)
  expect(listed.json().map(({ name }: any) => name)).toEqual(['Used', 'Empty'])
})

it('searching ignores the case of accented capitals', async () => {
  await createConversation(world.alice, assistantId, 'CITTÀ')
  expect(await search('citt')).toEqual(['CITTÀ'])
  expect(await search('città')).toEqual(['CITTÀ'])
})

it('a NUL character in a name', async () => {
  const conversation = { assistantId, name: 'a\u0000b' }
  const reply = await world.alice.post('/api/conversations', conversation)
  expect(reply.status).toBe(400)
  const { id } = { id: await createConversation(world.alice, assistantId) }
  const renamed = await world.alice.patch(`/api/conversations/${id}`, { name: 'a\u0000b' })
  expect(renamed.status).toBe(400)
})

describe('a token limit', () => {
  it.each([
    ['beyond 32 bits', 3_000_000_000],
    ['with a fraction', 1000.5],
  ])('%s', async (_, tokenLimit) => {
    const reply = await world.admin.post(
      '/api/assistants',
      assistantDraft(backendId, { tokenLimit })
    )
    expect(reply.status).toBe(400)
  })
})

it('filtering feedback by something that is not a date', async () => {
  const reply = await world.admin.get('/api/feedbacks?from=garbage')
  expect(reply.status).toBe(400)
})

it.each([
  ['2020-01-01', 1],
  ['2020-01-01T00:00:00Z', 1],
  ['2020-01-01T00:00:00+02:00', 1],
  ['2100-01-01', 0],
])('filtering feedback from %s', async (from, count) => {
  const id = await createConversation(world.alice, assistantId, 'Rated')
  const messageId = `rated-${from}`
  await world.alice.post('/api/chat', userMessage(id, messageId, 'Rate me'))
  const url = `/api/conversations/${id}/messages/${messageId}/feedback`
  expect((await world.alice.put(url, { feedback: 'like' })).status).toBeLessThan(300)
  const query = `from=${encodeURIComponent(from)}&conversationIds=${id}`
  const reply = await world.admin.get(`/api/feedbacks?${query}`)
  expect(reply.status).toBe(200)
  expect(reply.json().items).toHaveLength(count)
})

it('the messages of a conversation come oldest first', async () => {
  const id = await createConversation(world.alice, assistantId, 'Chronology')
  for (const messageId of ['order-b', 'order-a', 'order-c']) {
    await world.alice.post('/api/chat', userMessage(id, messageId, 'Hello'))
  }
  // Rewriting a row moves it to the end of a PostgreSQL table.
  for (const [messageId, sentAt] of [
    ['order-c', '2024-01-01T00:00:00.000Z'],
    ['order-b', '2024-01-02T00:00:00.000Z'],
    ['order-a', '2024-01-02T00:00:00.000Z'],
  ]) {
    await world.backend.database.change(
      'update "Message" set "sentAt" = ? where id = ?',
      sentAt,
      messageId
    )
  }
  const questions = (messages: any[]) =>
    messages.filter(({ role }) => role === 'user').map((message) => message.id)
  const expected = ['order-c', 'order-a', 'order-b']
  const listed = await world.alice.get(`/api/conversations/${id}/messages`)
  expect(questions(listed.json())).toEqual(expected)
  const found = await world.alice.post('/api/conversations/search?query=Chronology')
  expect(questions(found.json()[0].messages)).toEqual(expected)
})

// Ids sort before and after any generated one, so an id cannot decide by luck.
it.each(['-question', 'zzzzz-question'])(
  'an answer of the same millisecond follows its question (%s)',
  async (questionId) => {
    const id = await createConversation(world.alice, assistantId, 'Tie')
    await world.alice.post('/api/chat', userMessage(id, questionId, 'Hello'))
    await world.backend.database.change(
      'update "Message" set "sentAt" = ? where "conversationId" = ?',
      '2024-01-01T00:00:00.000Z',
      id
    )
    const listed = await world.alice.get(`/api/conversations/${id}/messages`)
    expect(listed.json().map(({ role }: any) => role)).toEqual(['user', 'assistant'])
  }
)

it('dates keep their milliseconds, trailing zeros included', async () => {
  const id = await createConversation(world.alice, assistantId, 'Milliseconds')
  const dates = ['17.000Z', '17.001Z', '17.090Z', '17.099Z', '17.880Z', '17.885Z', '17.900Z'].map(
    (seconds) => `2024-01-01T00:00:${seconds}`
  )
  for (const [index, sentAt] of dates.entries()) {
    await world.alice.post('/api/chat', userMessage(id, `digits-${index}`, 'Hello', { sentAt }))
  }
  const listed = (await world.alice.get(`/api/conversations/${id}/messages`)).json()
  const questions = listed.filter(({ role }: any) => role === 'user')
  expect(questions.map(({ sentAt }: any) => sentAt)).toEqual(dates)
})
