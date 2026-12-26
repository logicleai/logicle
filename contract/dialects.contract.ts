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
 * The known places where the answer depends on the database. Both results are
 * recorded so that another implementation reproduces, or removes, them knowingly.
 * Everything else in this suite must be identical on SQLite and PostgreSQL.
 */
const world = useWorld({ ENABLE_CHAT_FOLDERS: '1' })
let backendId: string
let assistantId: string

beforeAll(async () => {
  backendId = await createMockBackend(world.admin)
  assistantId = await publishAssistant(world.admin, backendId)
})

const on = <T>(expected: { sqlite: T; postgres: T }) => expected[world.backend.database.dialect]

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
  expect(reply.status).toBe(on({ sqlite: 204, postgres: 500 }))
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
  expect(listed.json().map(({ name }: any) => name)).toEqual(
    on({ sqlite: ['Empty', 'Used'], postgres: ['Used', 'Empty'] })
  )
})

it('searching ignores the case of accented capitals', async () => {
  await createConversation(world.alice, assistantId, 'CITTÀ')
  expect(await search('citt')).toEqual(['CITTÀ'])
  expect(await search('città')).toEqual(on({ sqlite: [], postgres: ['CITTÀ'] }))
})

it('a NUL character in a name', async () => {
  const conversation = { assistantId, name: 'a\u0000b' }
  const reply = await world.alice.post('/api/conversations', conversation)
  expect(reply.status).toBe(on({ sqlite: 201, postgres: 500 }))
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
    expect(reply.status).toBe(on({ sqlite: 201, postgres: 500 }))
  })
})

it('filtering feedback by something that is not a date', async () => {
  const reply = await world.admin.get('/api/feedbacks?from=garbage')
  expect(reply.status).toBe(on({ sqlite: 200, postgres: 500 }))
})
