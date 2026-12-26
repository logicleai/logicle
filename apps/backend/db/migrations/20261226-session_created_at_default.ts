import { Kysely, sql } from 'kysely'

/**
 * The default of Session.createdAt was evaluated once, when the table was
 * created, so it was a fixed past date. The backend always provides the value.
 * PostgreSQL already lost the default in 20260708-postgres_timestamp_columns;
 * SQLite cannot drop one, so the table is rebuilt. Nothing references Session.
 */
export async function up(db: Kysely<any>, dialect: 'sqlite' | 'postgresql'): Promise<void> {
  if (dialect !== 'sqlite') return

  await db.schema
    .createTable('Session_new')
    .addColumn('id', 'text', (col) => col.notNull().primaryKey())
    .addColumn('userId', 'text', (col) => col.notNull())
    .addColumn('authMethod', 'text', (col) => col.notNull().defaultTo('password'))
    .addColumn('idpConnectionId', 'text', (col) => col.references('IdpConnection.id'))
    .addColumn('lastSeenAt', 'text')
    .addColumn('userAgent', 'text')
    .addColumn('ipAddress', 'text')
    .addColumn('createdAt', 'text', (col) => col.notNull())
    .addColumn('expiresAt', 'timestamp', (col) => col.notNull())
    .addForeignKeyConstraint('fk_Session_User', ['userId'], 'User', ['id'], (cb) =>
      cb.onDelete('cascade')
    )
    .addForeignKeyConstraint('fk_Session_IdpConnection', ['idpConnectionId'], 'IdpConnection', [
      'id',
    ])
    .execute()

  const columns = sql.raw(
    [
      'id',
      'userId',
      'authMethod',
      'idpConnectionId',
      'lastSeenAt',
      'userAgent',
      'ipAddress',
      'createdAt',
      'expiresAt',
    ]
      .map((column) => `"${column}"`)
      .join(', ')
  )
  await sql`INSERT INTO "Session_new" (${columns}) SELECT ${columns} FROM "Session"`.execute(db)

  await db.schema.dropTable('Session').execute()
  await db.schema.alterTable('Session_new').renameTo('Session').execute()
}
