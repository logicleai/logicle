import { randomUUID } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Client } from './harness/client'
import { createConversation, PNG_DATA_URI, storeMessage, uploadFile, userMessage } from './harness/fixtures'
import { assistantWithTools } from './harness/tools'
import { json, startInternet, startUpstream } from './harness/upstream'
import { useWorld } from './harness/world'

/**
 * How files reach a model: as they are when it can read them, as text otherwise.
 */
const PNG = Buffer.from(PNG_DATA_URI.split(',')[1], 'base64')
const PDF = readFileSync(new URL('../apps/backend/scripts/data/basic-text.pdf', import.meta.url))

const pdfWithPages = (count: number) => {
  const pages = Array.from({ length: count }, (_unused, index) => index + 3)
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${count} /Kids [${pages.map((id) => `${id} 0 R`).join(' ')}] >>`,
    ...pages.map(() => '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 9 9] >>'),
  ]
  let text = '%PDF-1.4\n'
  const offsets = objects.map((object, index) => {
    const offset = text.length
    text += `${index + 1} 0 obj\n${object}\nendobj\n`
    return `${String(offset).padStart(10, '0')} 00000 n \n`
  })
  const start = text.length
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join('')}`
  return `${text}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`
}

const FILES = {
  'dot.png': ['image/png', PNG],
  'drawing.svg': ['image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg"/>'],
  'basic.pdf': ['application/pdf', PDF],
  'note.txt': ['text/plain', 'a plain note'],
  'archive.zip': ['application/zip', Buffer.from('504b0304ff00ff00', 'hex')],
} as const

/** Only what the models receive matters here. */
const respond = () => json({ error: { message: 'not now', type: 'invalid' } }, 400)
const upstream = await startUpstream(respond)
const internet = await startInternet(['generativelanguage.googleapis.com'], respond)
afterAll(() => Promise.all([upstream.close(), internet.close()]))

const world = useWorld({
  OPENAI_BASE_URL: `${upstream.origin}/openai/v1`,
  ANTHROPIC_BASE_URL: `${upstream.origin}/anthropic/v1`,
  ...internet.environment,
})

const readers = [
  { name: 'openai', provider: 'openai', model: 'gpt-4o' },
  { name: 'openai without vision', provider: 'openai', model: 'gpt-3.5-turbo' },
  { name: 'anthropic', provider: 'anthropic', model: 'claude-sonnet-4-5' },
  { name: 'google', provider: 'google-ai-studio', model: 'gemini-2.5-pro' },
  { name: 'litellm', provider: 'logiclecloud', model: '' },
]
const assistants: Record<string, string> = {}

beforeAll(async () => {
  const { models } = (await world.alice.get('/api/environment')).json()
  readers[4].model = models.find(
    ({ provider, owned_by }: any) => provider === 'logiclecloud' && owned_by === 'perplexity'
  ).id
  for (const { name, provider, model } of readers) {
    const reply = await world.admin.post('/api/backends', {
      providerType: provider,
      name,
      apiKey: 'provider-key',
      ...(provider === 'logiclecloud' ? { endPoint: `${upstream.origin}/cloud` } : {}),
    })
    if (reply.status !== 201) throw new Error(reply.text)
    assistants[name] = await assistantWithTools(world, reply.json().id, [], { model })
  }
})

beforeEach(() => {
  upstream.requests.length = 0
  internet.requests.length = 0
})

const attach = async (user: Client, name: string, type: string, content: Uint8Array | string) => ({
  id: await uploadFile(user, name, type, content),
  name,
  mimetype: type,
  size: content.length,
})

/** Contents are long and known: a digest of each is enough. */
const shorten = (value: unknown): unknown => {
  if (typeof value === 'string') {
    let text = value
    for (const [name, [, content]] of Object.entries(FILES)) {
      text = text.replace(Buffer.from(content).toString('base64'), `<${name} in base64>`)
    }
    return world.normalizer.text(text)
  }
  if (Array.isArray(value)) return value.map(shorten)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shorten(item)]))
}

const conversationSent = () => {
  const [request] = [...upstream.requests, ...internet.requests]
  const { input, messages, contents } = request.body
  return (input ?? messages ?? contents).filter(({ role }: any) => role !== 'system')
}

describe.each(readers)('$name', ({ name }) => {
  it('receives the files of the user', async () => {
    const attachments: Awaited<ReturnType<typeof attach>>[] = []
    for (const [file, [type, content]] of Object.entries(FILES)) {
      attachments.push(await attach(world.alice, file, type, content))
    }
    const id = await createConversation(world.alice, assistants[name], 'Files')
    const message = userMessage(id, `${name}-files`, 'Look', { attachments })
    expect((await world.alice.post('/api/chat', message)).status).toBe(200)
    expect(shorten(conversationSent())).toMatchSnapshot()
  })

  it('receives the files of a tool', async () => {
    const id = await createConversation(world.alice, assistants[name], 'Tool files')
    const value: Record<string, unknown>[] = [{ type: 'text', text: 'Two files' }]
    for (const file of ['dot.png', 'basic.pdf', 'note.txt'] as const) {
      const [type, content] = FILES[file]
      value.push({ type: 'file', ...(await attach(world.alice, file, type, content)) })
    }
    // Written as a tool leaves them, because every provider asks for a tool in its own way.
    const call = { toolCallId: 'call-1', toolName: 'fetch' }
    const result = { type: 'content', value }
    let parent: string | null = null
    for (const [role, content] of [
      ['user', { content: 'Fetch', attachments: [] }],
      ['assistant', { parts: [{ type: 'tool-call', ...call, args: {} }] }],
      ['tool', { parts: [{ type: 'tool-result', ...call, result }] }],
    ] as const) {
      const message = { id: randomUUID(), conversationId: id, parent, role, version: 4 }
      const sentAt = '2024-01-01T00:00:00.000Z'
      await storeMessage(world.backend.database, {
        ...message,
        content: JSON.stringify(content),
        sentAt,
      })
      parent = message.id
    }
    const next = userMessage(id, `${name}-tool`, 'And?', { parent })
    expect((await world.alice.post('/api/chat', next)).status).toBe(200)
    expect(shorten(conversationSent())).toMatchSnapshot()
  })
})

it('a document with too many pages is not sent', async () => {
  const id = await createConversation(world.alice, assistants.anthropic, 'Pages')
  for (const [pages, isSent] of [
    [100, true],
    [101, false],
  ] as const) {
    upstream.requests.length = 0
    const attachment = await attach(world.alice, `${pages}.pdf`, 'application/pdf', pdfWithPages(pages))
    const attachments = [attachment]
    await world.alice.post('/api/chat', userMessage(id, `pages-${pages}`, 'Read', { attachments }))
    const [{ content }] = conversationSent()
    expect(content.some(({ type }: any) => type === 'document')).toBe(isSent)
    if (!isSent) expect(shorten(content)).toMatchSnapshot()
  }
})

it('a file that is no longer in the storage is reported', async () => {
  const id = await createConversation(world.alice, assistants.openai, 'Lost')
  const attachments = [await attach(world.alice, 'lost.png', 'image/png', Buffer.concat([PNG, PNG]))]
  const files = path.join(world.backend.dataDir, 'files')
  rmSync(files, { recursive: true })
  const message = userMessage(id, 'lost', 'Look', { attachments })
  const reply = await world.alice.post('/api/chat', message)
  expect(world.normalizer.text(reply.text)).toMatchSnapshot()
  expect(upstream.requests).toEqual([])
})
