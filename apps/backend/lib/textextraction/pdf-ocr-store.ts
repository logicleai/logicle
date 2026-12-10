import { randomUUID } from 'node:crypto'
import { db } from '@/db/database'
import { logger } from '@/lib/logging'
import { storage } from '@/lib/storage'
import type { StorageEncryption } from '@/lib/storage/api'

type PdfOcrKey = {
  fileBlobId: string
  contentHash: string
  version: string
  encryption: StorageEncryption
}

export const readPdfOcrResult = async (key: PdfOcrKey): Promise<string | undefined> => {
  const row = await db
    .selectFrom('PdfOcrResult')
    .select(['textPath', 'encryption'])
    .where('fileBlobId', '=', key.fileBlobId)
    .where('contentHash', '=', key.contentHash)
    .where('version', '=', key.version)
    .executeTakeFirst()
  if (!row || row.encryption !== key.encryption) return undefined

  const data = await storage.readBuffer(row.textPath, row.encryption)
  return data.toString('utf8') || undefined
}

const removeSidecar = async (textPath: string): Promise<void> => {
  try {
    await storage.rm(textPath)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
    logger.warn('[text-extraction] Failed to remove PDF OCR sidecar', { textPath, error })
  }
}

export const savePdfOcrResult = async (key: PdfOcrKey, text: string): Promise<void> => {
  const { fileBlobId, ...metadata } = key
  const previous = await db
    .selectFrom('PdfOcrResult')
    .select('textPath')
    .where('fileBlobId', '=', fileBlobId)
    .executeTakeFirst()

  // Publish a new path only after the write completes. Concurrent writers never overwrite a sidecar.
  const textPath = `${fileBlobId}.ocr-${randomUUID()}.txt`
  await storage.writeBuffer(textPath, Buffer.from(text, 'utf8'), key.encryption)

  const result = { ...metadata, textPath }
  const published = await db
    .insertInto('PdfOcrResult')
    .values({ fileBlobId, ...result })
    .onConflict((conflict) =>
      previous
        ? conflict
            .column('fileBlobId')
            .doUpdateSet(result)
            .where('PdfOcrResult.textPath', '=', previous.textPath)
        : conflict.column('fileBlobId').doNothing()
    )
    .returning('textPath')
    .executeTakeFirst()

  const unusedPath = published ? previous?.textPath : textPath
  if (unusedPath) await removeSidecar(unusedPath)
}
