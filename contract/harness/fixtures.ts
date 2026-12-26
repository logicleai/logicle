import type { Client } from './client'

const created = async (client: Client, path: string, json: unknown, status = 201) => {
  const reply = await client.post(path, json)
  if (reply.status !== status) throw new Error(`POST ${path} -> ${reply.status}: ${reply.text}`)
  return reply.json()
}

export const createMockBackend = async (admin: Client) =>
  (await created(admin, '/api/backends', { providerType: 'mock', name: 'Mock' })).id as string

export const assistantDraft = (backendId: string, overrides: Record<string, unknown> = {}) => ({
  backendId,
  name: 'Helper',
  description: 'A helpful assistant',
  model: 'mock-echo',
  systemPrompt: 'You are helpful.',
  temperature: 0.2,
  tokenLimit: 4096,
  reasoning_effort: null,
  tags: ['alpha', 'beta'],
  prompts: ['Say hello'],
  tools: [],
  files: [],
  iconUri: null,
  ...overrides,
})

export const createAssistant = async (
  owner: Client,
  backendId: string,
  overrides: Record<string, unknown> = {}
) => (await created(owner, '/api/assistants', assistantDraft(backendId, overrides))) as any

/** Creates an assistant everybody can use. */
export const publishAssistant = async (
  owner: Client,
  backendId: string,
  overrides: Record<string, unknown> = {}
) => {
  const { assistantId } = await createAssistant(owner, backendId, overrides)
  await created(owner, `/api/assistants/${assistantId}/sharing`, [{ type: 'all' }], 200)
  await created(owner, `/api/assistants/${assistantId}/publish`, {}, 200)
  return assistantId as string
}

export const createConversation = async (user: Client, assistantId: string, name = 'Chat') =>
  (await created(user, '/api/conversations', { assistantId, name })).id as string

export const userMessage = (
  conversationId: string,
  id: string,
  content: string,
  overrides: Record<string, unknown> = {}
) => ({
  id,
  conversationId,
  parent: null,
  role: 'user',
  content,
  attachments: [],
  sentAt: new Date(Date.now() - 1_000).toISOString(),
  ...overrides,
})

export const uploadFile = async (
  user: Client,
  name: string,
  type: string,
  content: Uint8Array | string
) => {
  const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content
  const { id } = await created(user, '/api/files', { name, type, size: bytes.length })
  const stored = await user.request('PUT', `/api/files/${id}/content`, {
    body: bytes as unknown as BodyInit,
    headers: { 'content-type': type },
  })
  if (stored.status !== 204) throw new Error(`Upload failed: ${stored.status} ${stored.text}`)
  return id as string
}

/** A valid 1x1 PNG. */
export const PNG_DATA_URI =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNgYAAAAAMAASsJTYQAAAAASUVORK5CYII='

export const eventually = async <T>(read: () => Promise<T | undefined>, timeoutMs = 20_000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await read()
    if (value !== undefined) return value
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`)
}

/** A message as an earlier exchange, or an earlier version of the server, left it. */
export const storeMessage = (
  database: { change: (sql: string, ...params: any[]) => Promise<unknown> },
  message: {
    id: string
    conversationId: string
    parent: string | null
    role: string
    content: string
    sentAt: string
    version: number | null
  }
) =>
  database.change(
    `insert into "Message" (id, "conversationId", parent, role, content, "sentAt", version)
     values (?, ?, ?, ?, ?, ?, ?)`,
    message.id,
    message.conversationId,
    message.parent,
    message.role,
    message.content,
    message.sentAt,
    message.version
  )
