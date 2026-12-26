import { crc32, deflateSync } from 'node:zlib'
import { readFileSync } from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'
import { createAssistant, createMockBackend, userMessage } from './harness/fixtures'
import { useWorld } from './harness/world'

/**
 * The size of a conversation, part by part and model by model. It decides which messages are
 * left out of a long conversation, so another implementation has to agree on the numbers.
 */
const world = useWorld()
const PDF = readFileSync(new URL('../apps/backend/scripts/data/basic-text.pdf', import.meta.url))

const png = (width: number, height: number) => {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const frame = Buffer.alloc(body.length + 8)
    frame.writeUInt32BE(data.length)
    body.copy(frame, 4)
    frame.writeUInt32BE(crc32(body), body.length + 4)
    return frame
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header[8] = 8 // bits of a grey level
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc((width + 1) * height))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

const FILES = {
  'small.png': ['image/png', png(100, 50)],
  'wide.png': ['image/png', png(2000, 300)],
  'large.png': ['image/png', png(1500, 1500)],
  'basic.pdf': ['application/pdf', PDF],
  'note.txt': ['text/plain', Buffer.from('a plain note, with ünïcode')],
} as const

let assistant: Record<string, unknown>
const attachments: Record<string, Record<string, unknown>> = {}

beforeAll(async () => {
  const backendId = await createMockBackend(world.admin)
  const { assistantId } = await createAssistant(world.alice, backendId)
  assistant = (await world.alice.get(`/api/assistants/${assistantId}`)).json()
  for (const [name, [type, content]] of Object.entries(FILES)) {
    const file = { name, type, size: content.length }
    const { id: created } = (await world.alice.post('/api/files', file)).json()
    // Ids are part of what is counted: fixed ones give fixed numbers.
    const id = `file-${name}`
    await world.backend.database.change('update "File" set id = ? where id = ?', id, created)
    const stored = await world.alice.request('PUT', `/api/files/${id}/content`, {
      body: content,
      headers: { 'content-type': type },
    })
    if (stored.status !== 204) throw new Error(stored.text)
    attachments[name] = { id, name, mimetype: type, size: content.length }
  }
})

const base = { conversationId: 'sizes', sentAt: '2026-01-01T00:00:00.000Z' }
const user = (id: string, parent: string | null, content: string, files: string[] = []) =>
  userMessage('sizes', id, content, {
    ...base,
    parent,
    attachments: files.map((name) => attachments[name]),
  })
const result = (toolCallId: string, value: unknown) => ({
  type: 'tool-result',
  toolCallId,
  toolName: 'tool',
  result: value,
})
const file = (name: string) => ({ type: 'file', ...attachments[name] })

const conversation = () => [
  user('m1', null, 'Look at these', ['small.png', 'wide.png']),
  {
    ...base,
    id: 'm2',
    parent: 'm1',
    role: 'assistant',
    parts: [
      { type: 'reasoning', reasoning: 'I should call two tools.', reasoning_signature: 'signed' },
      { type: 'text', text: 'Let me check.' },
      { type: 'tool-call', toolCallId: 'c1', toolName: 'tool', args: { query: 'lamps' } },
      { type: 'tool-call', toolCallId: 'c2', toolName: 'tool', args: {} },
    ],
  },
  {
    ...base,
    id: 'm3',
    parent: 'm2',
    role: 'tool',
    parts: [
      result('c1', { type: 'json', value: { lamps: [1, 2, 3], found: true } }),
      result('c2', {
        type: 'content',
        value: [{ type: 'text', text: 'Two files' }, file('large.png'), file('note.txt')],
      }),
    ],
  },
  { ...base, id: 'm4', parent: 'm3', role: 'assistant', parts: [{ type: 'text', text: 'Done.' }] },
  user('m5', 'm4', 'And these?', ['basic.pdf', 'note.txt', 'large.png']),
]

describe.each(['gpt-4o', 'gpt-5', 'gpt-3.5-turbo', 'claude-sonnet-4-5', 'gemini-2.5-pro'])('%s', (model) => {
  it('counts every part', async () => {
    const request = { assistant: { ...assistant, model }, messages: conversation() }
    const url = '/api/assistants/tokens/estimate'
    const detailed = await world.alice.post(`${url}?detail=true`, request)
    expect(detailed.status, detailed.text).toBe(200)
    const { tokenizer, estimate, detail } = detailed.json()
    expect({ tokenizer, estimate, history: detail.history }).toMatchSnapshot()
    const reply = await world.alice.post(url, request)
    expect(reply.json().estimate).toEqual(estimate)
  })
})
