import { db } from 'db/database'
import * as schema from '@/db/schema'
import type { Kysely } from 'kysely'
import { nanoid } from 'nanoid'

export const getToolSecretValue = async (
  toolId: string,
  key: string
): Promise<{ status: 'ok'; value: string } | { status: 'missing' }> => {
  const secret = await db
    .selectFrom('ToolSecret')
    .select(['value'])
    .where('toolId', '=', toolId)
    .where('key', '=', key)
    .executeTakeFirst()
  if (!secret) return { status: 'missing' }
  return { status: 'ok', value: secret.value }
}

export type ToolSecretValue = { key: string; value: string }

export const upsertToolSecret = async (
  toolId: string,
  key: string,
  value: string,
  executor: Kysely<schema.DB> = db
) => {
  const now = new Date().toISOString()
  const existing = await executor
    .selectFrom('ToolSecret')
    .select(['id'])
    .where('toolId', '=', toolId)
    .where('key', '=', key)
    .executeTakeFirst()
  if (existing) {
    await executor
      .updateTable('ToolSecret')
      .set({ value, updatedAt: now })
      .where('id', '=', existing.id)
      .execute()
    return
  }
  const record: schema.ToolSecret = {
    id: nanoid(),
    toolId,
    key,
    value,
    createdAt: now,
    updatedAt: now,
  }
  await executor.insertInto('ToolSecret').values(record).execute()
}
