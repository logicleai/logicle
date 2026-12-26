import Database from 'better-sqlite3'
import type { Normalizer } from './normalize'

type Row = Record<string, unknown>

/** Runs a read-only query against the server's database, from outside it. */
export const queryDatabase = (sqlitePath: string, sql: string, ...params: unknown[]): Row[] => {
  const db = new Database(sqlitePath, { readonly: true })
  try {
    return db.prepare(sql).all(...params) as Row[]
  } finally {
    db.close()
  }
}

/** Prepares a state that the API can only reach by chance, such as equal timestamps. */
export const changeDatabase = (sqlitePath: string, sql: string, ...params: unknown[]) => {
  const db = new Database(sqlitePath)
  try {
    db.prepare(sql).run(...params)
  } finally {
    db.close()
  }
}

const isJsonText = (value: unknown): value is string =>
  typeof value === 'string' && /^[[{]/.test(value)

/**
 * Stored rows as another implementation would have to read them back. JSON
 * columns are expanded so that key order inside the text does not matter.
 */
export const describeRows = (rows: Row[], normalizer: Normalizer) =>
  rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([column, value]) => {
        if (Buffer.isBuffer(value)) return [column, `<${value.length} bytes>`]
        if (isJsonText(value)) {
          try {
            return [column, { json: normalizer.value(JSON.parse(value), column) }]
          } catch {
            // Not JSON after all.
          }
        }
        return [column, normalizer.value(value, column)]
      })
    )
  )

export const describeSchema = (sqlitePath: string) =>
  queryDatabase(
    sqlitePath,
    `select type, name, tbl_name as "table", sql from sqlite_master
     where name not like 'sqlite_%' order by type, name`
  )
