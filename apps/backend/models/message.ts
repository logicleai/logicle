import { db } from 'db/database'
import { dtoMessageFromDbMessage } from './utils'
import * as schema from '@/db/schema'
import * as dto from '@/types/dto'

/**
 * Sorts messages by time. Messages saved within the same millisecond follow the
 * message they reply to, whatever order the database returns them in.
 */
export const oldestFirst = (messages: schema.Message[]): schema.Message[] => {
  const parents = new Map(messages.map(({ id, parent }) => [id, parent]))
  const depths = new Map<string, number>()
  for (const { id } of messages) {
    const chain: string[] = []
    let current: string | null | undefined = id
    while (current && parents.has(current) && !depths.has(current)) {
      depths.set(current, 0)
      chain.push(current)
      current = parents.get(current)
    }
    let depth = (current && depths.get(current)) || 0
    for (const link of chain.reverse()) depths.set(link, ++depth)
  }
  const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
  return [...messages].sort(
    (a, b) =>
      compare(a.sentAt, b.sentAt) ||
      (depths.get(a.id) ?? 0) - (depths.get(b.id) ?? 0) ||
      compare(a.id, b.id)
  )
}

export const dtoMessageToDbMessage = (message: dto.Message): schema.Message => {
  const sentAt = message.sentAt ?? new Date().toISOString()
  message.sentAt = sentAt
  const content = JSON.stringify({
    ...message,
    id: undefined,
    conversationId: undefined,
    parent: undefined,
    role: undefined,
    sentAt: undefined,
  })
  return {
    content,
    id: message.id,
    conversationId: message.conversationId,
    parent: message.parent,
    role: message.role,
    sentAt,
    version: 4,
  }
}

export const saveMessage = async (message: dto.Message) => {
  const sentAt = message.sentAt ?? new Date().toISOString()
  message.sentAt = sentAt
  const content = JSON.stringify({
    ...message,
    id: undefined,
    conversationId: undefined,
    parent: undefined,
    role: undefined,
    sentAt: undefined,
  })
  const mapped = {
    content,
    id: message.id,
    conversationId: message.conversationId,
    parent: message.parent,
    role: message.role,
    sentAt,
    version: 4,
  } as schema.Message
  await db.transaction().execute(async (trx) => {
    await trx
      .updateTable('Conversation')
      .set('lastMsgSentAt', sentAt)
      .where('id', '=', message.conversationId)
      .execute()
    await trx.insertInto('Message').values(mapped).execute()
  })
}

export const getMessages = async (conversationId: string) => {
  const msgs = await db
    .selectFrom('Message')
    .selectAll()
    .where('conversationId', '=', conversationId)
    .execute()
  return oldestFirst(msgs).map(dtoMessageFromDbMessage)
}
