import { afterAll, beforeAll, expect, it } from 'vitest'
import {
  createConversation,
  createMockBackend,
  eventually,
  publishAssistant,
  userMessage,
} from './harness/fixtures'
import { startSearchEngine } from './harness/searchEngine'
import { useWorld } from './harness/world'

const engine = await startSearchEngine()
afterAll(() => engine.close())

const world = useWorld({
  MEILI_HOST: engine.origin,
  MEILI_API_KEY: 'search-key',
  SEARCH_SYNC_SLEEP_MS: '50',
})
let assistantId: string
beforeAll(async () => {
  assistantId = await publishAssistant(world.alice, await createMockBackend(world.admin))
})

const indexed = (title: string) =>
  eventually(async () => [...engine.documents.values()].find((item) => item.title === title))
const search = async (user: typeof world.alice, query: string) => {
  const reply = await user.post(`/api/conversations/search?query=${encodeURIComponent(query)}`)
  expect(reply.status, reply.text).toBe(200)
  return reply.json() as { conversation: any; messages: any[] }[]
}

it('prepares the index', async () => {
  await eventually(async () => engine.requests.find(({ method }) => method === 'PATCH'))
  const setup = engine.requests.filter(({ path }) => /^\/indexes(\/\w+(\/settings)?)?$/.test(path))
  expect(
    setup.slice(0, 3).map(({ method, path, headers, body }) => ({
      method,
      path,
      authorization: headers.authorization,
      body,
    }))
  ).toMatchSnapshot()
})

it('indexes conversations and searches only those of the user', async () => {
  const mine = await createConversation(world.alice, assistantId, 'Trip to Oslo')
  await world.alice.post('/api/chat', userMessage(mine, 'search-1', 'Fjords in winter'))
  const other = await createConversation(world.bob, assistantId, 'Oslo for Bob')
  await world.bob.post('/api/chat', userMessage(other, 'search-2', 'Fjords in summer'))
  await indexed('Oslo for Bob')
  const document = await eventually(async () => {
    const found = [...engine.documents.values()].find(({ title }) => title === 'Trip to Oslo')
    return found?.messages.length === 2 ? found : undefined
  })
  expect(Buffer.from(document.id, 'hex').toString()).toBe(mine)
  expect(world.normalizer.value({ ...document, id: '<hex of the id>' })).toMatchSnapshot()

  engine.requests.length = 0
  const found = await search(world.alice, 'fjords')
  expect(world.normalizer.value(found)).toMatchSnapshot()
  expect(found.map(({ conversation }) => conversation.id)).toEqual([mine])
  const request = engine.requests.find(({ body }) => body?.q === 'fjords')
  expect(world.normalizer.value(request?.body)).toMatchSnapshot()
  expect(await search(world.alice, 'desert')).toEqual([])
})

it('follows renamed and deleted conversations', async () => {
  const id = await createConversation(world.alice, assistantId, 'Before')
  await world.alice.post('/api/chat', userMessage(id, 'search-3', 'Text'))
  await indexed('Before')
  await world.alice.patch(`/api/conversations/${id}`, { name: 'After' })
  await indexed('After')
  await world.alice.delete(`/api/conversations/${id}`)
  await eventually(async () => {
    const titles = [...engine.documents.values()].map(({ title }) => title)
    return titles.includes('After') ? undefined : true
  })
  expect(await search(world.alice, 'After')).toEqual([])
})
