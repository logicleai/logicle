import fs from 'node:fs'
import path from 'node:path'
import PG from 'pg'
import { SqliteDialect, PostgresDialect, type Dialect } from 'kysely'
import env from '../../../packages/core/src/env.ts'
import { logger } from '../lib/logging.ts'

/**
 * PostgreSQL leaves out trailing zeros. Written back to three digits, as SQLite and
 * toISOString() have them, dates can be compared as text: "17.88Z" would follow "17.885Z".
 */
const toIsoTimestamp = (value: string) => {
  const [seconds, fraction = ''] = value.replace(' ', 'T').split('.')
  return `${seconds}.${fraction.padEnd(3, '0')}Z`
}

async function createDialect() {
  let dialect: Dialect

  let dbUrlString = env.databaseUrl
  if (dbUrlString === 'undefined') {
    dbUrlString = 'memory:'
  }
  const url = new URL(dbUrlString)
  const safeUrl = new URL(url)
  if (safeUrl.password) safeUrl.password = '[REDACTED]'
  logger.info(`Connecting to db @${safeUrl}`)
  if (url.protocol === 'file:' || url.protocol === 'memory:') {
    const dirName = path.dirname(url.pathname)
    if (!fs.existsSync(dirName)) {
      fs.mkdirSync(dirName, { recursive: true })
    }
    const sqliteModule = await import('better-sqlite3')
    const database = new sqliteModule.default(url.pathname)
    // The built-in lower() only knows ASCII, unlike PostgreSQL's.
    database.function('lower', { deterministic: true }, (value: unknown) =>
      typeof value === 'string' ? value.toLowerCase() : value
    )
    dialect = new SqliteDialect({ database })
  } else {
    // Disable JSON parsing, we will do the JSON parsing because sqlite does not
    // know anything about JSON
    PG.types.setTypeParser(114, 'text', (value) => value)
    PG.types.setTypeParser(3802, 'text', (value) => value)
    PG.types.setTypeParser(20, 'text', (value) => {
      return parseInt(value, 10)
    })
    PG.types.setTypeParser(1114, 'text', (value) => {
      return toIsoTimestamp(value)
    })
    const pool = new PG.Pool({
      database: url.pathname.substring(1),
      host: url.hostname,
      user: url.username,
      password: url.password,
      port: parseInt(url.port, 10),
      max: 10,
    })
    // pg emits 'error' on the pool when an idle client's connection dies
    // (e.g. the server closes it). Without a listener this throws as an
    // uncaught exception and can wedge the process.
    pool.on('error', (err) => {
      logger.error('Postgres pool idle client error', err)
    })
    dialect = new PostgresDialect({ pool })
  }
  return dialect
}

export default createDialect
