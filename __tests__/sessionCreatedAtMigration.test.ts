import Database from 'better-sqlite3'
import { Kysely, SqliteDialect } from 'kysely'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { up } from '@/db/migrations/20261226-session_created_at_default'

let sqlite: Database.Database
let db: Kysely<any>

beforeEach(() => {
  sqlite = new Database(':memory:')
  sqlite.pragma('foreign_keys = ON')
  sqlite.exec(`
    create table "User" ("id" text primary key);
    create table "IdpConnection" ("id" text primary key);
    create table "Session" (
      "id" text not null primary key,
      "userId" text not null references "User" ("id") on delete cascade,
      "authMethod" text default 'password' not null,
      "idpConnectionId" text references "IdpConnection" ("id"),
      "lastSeenAt" text, "userAgent" text, "ipAddress" text,
      "createdAt" text default '2026-01-09T00:00:00.000Z' not null,
      "expiresAt" timestamp not null);
    insert into "User" values ('u1'), ('u2');
    insert into "IdpConnection" values ('idp');
    insert into "Session" values
      ('s1', 'u1', 'password', null, null, null, null, '2026-02-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z'),
      ('s2', 'u2', 'idp', 'idp', '2026-03-02T00:00:00.000Z', 'agent', '10.0.0.1', '2026-03-01T00:00:00.000Z', '2027-02-01T00:00:00.000Z');
  `)
  db = new Kysely({ dialect: new SqliteDialect({ database: sqlite }) })
})

afterEach(() => db.destroy())

const sessions = () => sqlite.prepare('select * from "Session" order by "id"').all()
// Migrations run inside a transaction, where foreign keys cannot be switched off.
const migrate = (dialect: 'sqlite' | 'postgresql') =>
  db.transaction().execute((trx) => up(trx, dialect))

test('keeps every session and removes only the default', async () => {
  const before = sessions()
  await migrate('sqlite')
  expect(sessions()).toEqual(before)
  expect(() =>
    sqlite.exec(`insert into "Session" ("id", "userId", "expiresAt") values ('s3', 'u1', 'later')`)
  ).toThrow('NOT NULL constraint failed: Session.createdAt')
})

test('keeps the foreign keys', async () => {
  await migrate('sqlite')
  sqlite.exec(`delete from "User" where "id" = 'u1'`)
  expect(sessions()).toHaveLength(1)
  expect(() => sqlite.exec(`delete from "IdpConnection"`)).toThrow('FOREIGN KEY')
})

test('leaves PostgreSQL alone, where the default is already gone', async () => {
  const before = sqlite.prepare('select sql from sqlite_master').all()
  await migrate('postgresql')
  expect(sqlite.prepare('select sql from sqlite_master').all()).toEqual(before)
})
