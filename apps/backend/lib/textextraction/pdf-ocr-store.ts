import { db } from '@/db/database'
import { AeadEncryptingStorage } from '@/backend/ee/AeadEncryptingStorage'
import { PgpEncryptingStorage } from '@/backend/ee/PgpEncryptingStorage'
import env from '@/lib/env'
import { MemoryStorage } from '@/lib/storage/MemoryStorage'
import type { StorageEncryption } from '@/lib/storage/api'

type PdfOcrKey = {
  fileBlobId: string
  contentHash: string
  version: string
  encryption: StorageEncryption
}

const storageForEncryption = (
  memory: MemoryStorage,
  encryption: Exclude<StorageEncryption, null>
) => {
  const key = env.fileStorage.encryptionKey
  if (!key) throw new Error('Missing file storage encryption key for PDF OCR')
  return encryption === 'aead'
    ? new AeadEncryptingStorage(memory, key)
    : new PgpEncryptingStorage(memory, key)
}

export const readPdfOcrResult = async (key: PdfOcrKey): Promise<string | undefined> => {
  const row = await db
    .selectFrom('PdfOcrResult')
    .select(['data', 'encryption'])
    .where('fileBlobId', '=', key.fileBlobId)
    .where('contentHash', '=', key.contentHash)
    .where('version', '=', key.version)
    .executeTakeFirst()
  if (!row || row.encryption !== key.encryption) return undefined

  if (!row.encryption) return row.data.toString('utf8')
  const memory = new MemoryStorage()
  memory.map[key.fileBlobId] = row.data
  const storage = storageForEncryption(memory, row.encryption)
  const data = await storage.readBuffer(key.fileBlobId, row.encryption)
  return data.toString('utf8')
}

export const savePdfOcrResult = async (key: PdfOcrKey, text: string): Promise<void> => {
  let data = Buffer.from(text, 'utf8')
  if (key.encryption) {
    const memory = new MemoryStorage()
    const storage = storageForEncryption(memory, key.encryption)
    await storage.writeBuffer(key.fileBlobId, data, key.encryption)
    data = Buffer.from(memory.map[key.fileBlobId])
  }

  const { fileBlobId, ...result } = { ...key, data }
  await db
    .insertInto('PdfOcrResult')
    .values({ fileBlobId, ...result })
    .onConflict((conflict) => conflict.column('fileBlobId').doUpdateSet(result))
    .execute()
}
