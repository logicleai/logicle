import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  createConversation,
  PNG_DATA_URI,
  storeMessage,
  uploadFile,
  userMessage,
} from './harness/fixtures'
import { isModelRequest, obedientModel } from './harness/model'
import { assistantWithTools, createOpenAiBackend } from './harness/tools'
import { startUpstream } from './harness/upstream'
import { expectReply, expectRows, useWorld } from './harness/world'

const upstream = await startUpstream(obedientModel)
afterAll(() => upstream.close())
beforeEach(() => {
  upstream.requests.length = 0
})

const world = useWorld({ OPENAI_BASE_URL: `${upstream.origin}/openai/v1` })
let assistantId: string

beforeAll(async () => {
  assistantId = await assistantWithTools(world, await createOpenAiBackend(world.admin), [])
})

const PNG = Buffer.from(PNG_DATA_URI.split(',')[1], 'base64')
const call = { toolCallId: 'call-1', toolName: 'lookup' }

type Row = [role: string, content: unknown]

/** Stores a thread, each message in reply to the one before. */
const store = async (version: number | null, rows: Row[], prefix: string) => {
  const conversationId = await createConversation(world.alice, assistantId, prefix)
  let parent: string | null = null
  for (const [index, [role, content]] of rows.entries()) {
    const id = `${prefix}-${String(index).padStart(2, '0')}`
    await storeMessage(world.backend.database, {
      id,
      conversationId,
      parent,
      role,
      content: typeof content === 'string' ? content : JSON.stringify(content),
      sentAt: new Date(Date.UTC(2024, 0, 1, 0, 0, index)).toISOString(),
      version,
    })
    parent = id
  }
  return { conversationId, last: parent as string }
}

/** Messages are converted when they are read. The rows stay as they were written. */
describe('messages written by older versions', () => {
  const file = { id: '', mimetype: 'image/png', name: 'dot.png', size: PNG.length }
  beforeAll(async () => {
    file.id = await uploadFile(world.alice, 'dot.png', 'image/png', PNG)
  })

  const threads: Record<string, { version: number | null; rows: () => Row[] }> = {
    'plain text': {
      version: null,
      rows: () => [
        ['user', 'Just text'],
        ['assistant', 'An answer'],
        ['user-request', ''],
        ['user-response', ''],
      ],
    },
    'one message for each step': {
      version: 1,
      rows: () => [
        ['user', { content: 'Look it up', attachments: [file] }],
        ['assistant', { content: 'With a thought', reasoning: 'Hm', reasoning_signature: 'sig', attachments: [] }],
        ['tool-call', { content: '', attachments: [], reasoning: 'I should', toolCall: { ...call, args: { key: 'a' } } }],
        ['tool-auth-request', { content: '', attachments: [], toolCallAuthRequest: { ...call, args: { key: 'a' } } }],
        ['tool-auth-response', { content: '', attachments: [], toolCallAuthResponse: { allow: true } }],
        ['tool-result', { content: '', attachments: [], toolCallResult: { ...call, result: { found: 1 } } }],
        ['tool-result', { content: '', attachments: [], toolCallResult: { ...call, result: 'a string' } }],
        ['tool-result', { content: '', attachments: [file], toolCallResult: { ...call, result: { result: 'with a file' } } }],
        ['tool-result', { content: '', attachments: [file], toolCallResult: { ...call, result: { found: 2 } } }],
        ['tool-output', { content: '', attachments: [file], toolOutput: { ignored: true } }],
        ['tool-debug', { content: '', attachments: [], displayMessage: 'Debug', data: { a: 1 } }],
        ['error', { content: 'Something broke', attachments: [] }],
      ],
    },
    'a tool that only wrote a text': {
      version: null,
      rows: () => [
        ['user', { content: 'Look it up', attachments: [] }],
        ['tool', { content: 'Found it', attachments: [] }],
        ['assistant', { content: 'It is there', attachments: [] }],
      ],
    },
    'messages in parts': {
      version: 2,
      rows: () => [
        ['user', { content: 'Look it up', attachments: [] }],
        [
          'assistant',
          {
            attachments: [],
            parts: [
              { type: 'reasoning', reasoning: 'Hm', reasoning_signature: 'sig' },
              { type: 'tool-call', ...call, args: { key: 'a' } },
              { type: 'builtin-tool-call', toolCallId: 'web-1', toolName: 'web_search', args: {} },
              { type: 'builtin-tool-result', toolCallId: 'web-1', toolName: 'web_search', result: [{ url: 'u' }] },
            ],
          },
        ],
        [
          'tool',
          {
            attachments: [],
            parts: [
              {
                type: 'tool-result',
                ...call,
                result: {
                  type: 'content',
                  value: [
                    { type: 'text', text: 'see' },
                    { type: 'media', data: 'AAAA', mediaType: 'image/png' },
                  ],
                },
              },
              { type: 'debug', displayMessage: 'Debug', data: {} },
            ],
          },
        ],
      ],
    },
    'attachments beside the results': {
      version: 3,
      rows: () => [
        ['user', { content: 'Look it up', attachments: [] }],
        ['tool-auth-request', { ...call, args: { key: 'a' }, attachments: [] }],
        ['tool-auth-response', { allow: false, attachments: [] }],
        ...[
          { type: 'text', value: 'as text' },
          { type: 'json', value: { found: 1 } },
          { type: 'content', value: [{ type: 'text', text: 'as content' }] },
        ].map(
          (result): Row => [
            'tool',
            { attachments: [file], parts: [{ type: 'tool-result', ...call, result }] },
          ]
        ),
      ],
    },
    'no attachments at all': {
      version: 3,
      rows: () => [
        ['user', { content: 'Look it up', attachments: [] }],
        ['assistant', { parts: [{ type: 'tool-call', ...call, args: { key: 'a' } }] }],
        ['tool-auth-request', { ...call, args: { key: 'a' } }],
        ['tool-auth-response', { allow: true }],
        ...[
          { type: 'text', value: 'as text' },
          { type: 'json', value: { found: 1 } },
          { type: 'content', value: [{ type: 'text', text: 'as content' }] },
        ].map((result): Row => ['tool', { parts: [{ type: 'tool-result', ...call, result }] }]),
        ['assistant', { parts: [{ type: 'text', text: 'It is there' }] }],
      ],
    },
  }

  it.each(Object.entries(threads))('are read (%s)', async (name, { version, rows }) => {
    const { conversationId } = await store(version, rows(), name.replaceAll(' ', '-'))
    const url = `/api/conversations/${conversationId}/messages`
    expectReply(world, await world.alice.get(url), 200)
  })

  it.each(Object.entries(threads))('go back to the model (%s)', async (name, { version, rows }) => {
    const { conversationId, last } = await store(version, rows(), `again-${name.replaceAll(' ', '-')}`)
    const next = userMessage(conversationId, `${conversationId}-next`, 'Go on', { parent: last })
    const reply = await world.alice.post('/api/chat', next)
    expect(reply.status).toBe(200)
    const requests = upstream.requests.filter(isModelRequest)
    expect(world.normalizer.value(requests.map(({ body }) => body.input))).toMatchSnapshot()
    expectReply(world, reply, 200)
  })
})

describe('cloning a shared conversation', () => {
  const shareThread = async (rows: Row[], prefix: string) => {
    const { conversationId } = await store(4, rows, prefix)
    const share = await world.alice.post(`/api/conversations/${conversationId}/share`)
    expect(share.status).toBe(200)
    return share.json().id as string
  }

  it('copies its files', async () => {
    const files: { id: string; name: string; mimetype: string; size: number }[] = []
    for (const name of ['question.png', 'result.png']) {
      const id = await uploadFile(world.alice, name, 'image/png', PNG)
      files.push({ id, name, mimetype: 'image/png', size: PNG.length })
    }
    const [question, result] = files
    const value = [{ type: 'text', text: 'Found' }, { type: 'file', ...result }]
    const shareId = await shareThread(
      [
        ['user', { content: 'Look', attachments: [question] }],
        ['assistant', { parts: [{ type: 'tool-call', ...call, args: {} }] }],
        ['tool', { parts: [{ type: 'tool-result', ...call, result: { type: 'content', value } }] }],
        ['tool', { parts: [{ type: 'tool-result', ...call, result: { type: 'text', value: 'no file' } }] }],
        ['assistant', { parts: [{ type: 'text', text: 'Here' }] }],
      ],
      'with-files'
    )
    for (const { id } of files) {
      await world.backend.database.change(
        `update "File" set "ownerType" = 'CHAT', "ownerId" =
         (select "conversationId" from "Message" where id = 'with-files-00') where id = ?`,
        id
      )
    }
    const cloned = expectReply(world, await world.bob.post(`/api/share/${shareId}/clone`), 200)
    const { conversation, messages } = cloned.json()
    const copy = messages[0].attachments[0].id
    expect(copy).not.toBe(question.id)
    expect((await world.bob.get(`/api/files/${copy}/content`)).status).toBe(200)
    await expectRows(
      world,
      'select name, type, size, "ownerType", "ownerId" from "File" where "ownerId" = ? order by name',
      conversation.id
    )
  })

  it('takes only the branch that was shared', async () => {
    const shareId = await shareThread(
      [
        ['user', { content: 'First', attachments: [] }],
        ['assistant', { parts: [{ type: 'text', text: 'Last' }] }],
      ],
      'branched'
    )
    const conversationId = (
      await world.backend.database.query(`select "conversationId" from "Message" where id = 'branched-00'`)
    )[0].conversationId as string
    await storeMessage(world.backend.database, {
      id: 'branched-other',
      conversationId,
      parent: 'branched-00',
      role: 'assistant',
      content: '{"parts":[{"type":"text","text":"Other branch"}]}',
      sentAt: '2024-01-02T00:00:00.000Z',
      version: 4,
    })
    const cloned = (await world.bob.post(`/api/share/${shareId}/clone`)).json()
    expect(cloned.messages.map(({ role }: any) => role)).toEqual(['user', 'assistant'])
    expect(JSON.stringify(cloned.messages)).not.toContain('Other branch')
  })

  it('needs access to the assistant', async () => {
    const shareId = await shareThread([['user', { content: 'Private', attachments: [] }]], 'private')
    await world.alice.post(`/api/assistants/${assistantId}/sharing`, [])
    try {
      expectReply(world, await world.bob.post(`/api/share/${shareId}/clone`), 403)
    } finally {
      await world.alice.post(`/api/assistants/${assistantId}/sharing`, [{ type: 'all' }])
    }
    expectReply(world, await world.bob.post('/api/share/unknown/clone'), 404)
  })
})
