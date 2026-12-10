import { Kysely } from 'kysely'

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('PdfOcrResult')
    .addColumn('fileBlobId', 'text', (col) =>
      col.primaryKey().notNull().references('FileBlob.id').onDelete('cascade')
    )
    .addColumn('contentHash', 'text', (col) => col.notNull())
    .addColumn('version', 'text', (col) => col.notNull())
    .addColumn('encryption', 'text')
    .addColumn('textPath', 'text', (col) => col.notNull())
    .execute()
}
