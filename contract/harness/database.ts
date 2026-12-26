import { randomBytes } from 'node:crypto'
import path from 'node:path'
import Sqlite from 'better-sqlite3'
import pg from 'pg'
import type { Normalizer } from './normalize'

type Row = Record<string, unknown>

/**
 * The server's database, seen from outside it. Tests write SQL that both
 * dialects accept: quoted identifiers and `?` placeholders.
 */
export interface TestDatabase {
  dialect: 'sqlite' | 'postgres'
  /** What the server receives as DATABASE_URL. */
  url: string
  query: (sql: string, ...params: unknown[]) => Promise<Row[]>
  /** Prepares a state that the API can only reach by chance, such as equal timestamps. */
  change: (sql: string, ...params: unknown[]) => Promise<void>
  describeSchema: () => Promise<Row[]>
  dispose: () => Promise<void>
}

const createSqliteDatabase = (dataDir: string): TestDatabase => {
  const file = path.join(dataDir, 'logicle.sqlite')
  const withDatabase = <T>(options: Sqlite.Options, use: (db: Sqlite.Database) => T) => {
    const db = new Sqlite(file, options)
    try {
      return use(db)
    } finally {
      db.close()
    }
  }
  const query = async (sql: string, ...params: unknown[]) =>
    withDatabase({ readonly: true }, (db) => db.prepare(sql).all(...params) as Row[])
  return {
    dialect: 'sqlite',
    url: `file://${file}`,
    query,
    change: async (sql, ...params) => {
      withDatabase({}, (db) => db.prepare(sql).run(...params))
    },
    describeSchema: () =>
      query(
        `select type, name, tbl_name as "table", sql from sqlite_master
         where name not like 'sqlite_%' order by type, name`
      ),
    // The file goes away together with the data directory.
    dispose: async () => undefined,
  }
}

// Text for everything pg would turn into an object, numbers and dates as SQLite has them.
const NUMBERS = [20, 21, 23, 700, 701]
const TIMESTAMP = 1114
const types = {
  getTypeParser: (oid: number) => (value: string) => {
    if (oid === TIMESTAMP) return new Date(`${value.replace(' ', 'T')}Z`).toISOString()
    return NUMBERS.includes(oid) ? Number(value) : value
  },
} as pg.CustomTypesConfig

const POSTGRES_SCHEMA = `
  select 'column' as type, c.table_name as "table", c.column_name as name,
         concat_ws(' ', c.udt_name, case c.is_nullable when 'NO' then 'not null' end,
                   'default ' || c.column_default) as definition
  from information_schema.columns c where c.table_schema = 'public'
  union all
  select 'constraint', conrelid::regclass::text, conname, pg_get_constraintdef(oid)
  from pg_constraint where connamespace = 'public'::regnamespace
  union all
  select 'enum', '', t.typname, string_agg(e.enumlabel, ', ' order by e.enumsortorder)
  from pg_type t join pg_enum e on e.enumtypid = t.oid group by t.typname
  union all
  select 'index', tablename, indexname, indexdef from pg_indexes where schemaname = 'public'
  order by 1, 2, 3`

const createPostgresDatabase = async (adminUrl: string): Promise<TestDatabase> => {
  const name = `contract_${randomBytes(8).toString('hex')}`
  const url = new URL(adminUrl)
  url.pathname = `/${name}`
  const run = async (connectionString: string, sql: string, params: unknown[] = []) => {
    const client = new pg.Client({ connectionString, types })
    await client.connect()
    try {
      let index = 0
      return (
        await client.query(
          sql.replace(/\?/g, () => `$${++index}`),
          params
        )
      ).rows as Row[]
    } finally {
      await client.end()
    }
  }
  await run(adminUrl, `create database "${name}"`)
  return {
    dialect: 'postgres',
    url: url.href,
    query: (sql, ...params) => run(url.href, sql, params),
    change: async (sql, ...params) => {
      await run(url.href, sql, params)
    },
    describeSchema: () => run(url.href, POSTGRES_SCHEMA),
    dispose: async () => {
      await run(adminUrl, `drop database "${name}" with (force)`)
    },
  }
}

/** An empty database: SQLite, or PostgreSQL when CONTRACT_POSTGRES_URL is set. */
export const createDatabase = async (dataDir: string) => {
  const adminUrl = process.env.CONTRACT_POSTGRES_URL
  return adminUrl ? await createPostgresDatabase(adminUrl) : createSqliteDatabase(dataDir)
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
