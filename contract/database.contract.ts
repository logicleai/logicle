import { mkdtempSync, rmSync } from 'node:fs'
import path from 'node:path'
import { expect, it } from 'vitest'
import { describeSchema, queryDatabase } from './harness/database'
import { temporaryRoot } from './harness/paths'
import { startBackend } from './harness/server'
import { signIn, useWorld } from './harness/world'

const world = useWorld()

it('creates this schema', () => {
  // Known defect, kept as is: the default of Session.createdAt is the moment the
  // migration ran, frozen into the schema. The normalizer hides that instant.
  const schema = describeSchema(world.backend.sqlitePath)
  expect(world.normalizer.value(schema)).toMatchSnapshot()
})

it('records these migrations', () => {
  const rows = queryDatabase(
    world.backend.sqlitePath,
    'select name from kysely_migration order by name'
  )
  expect(rows.map(({ name }) => name)).toMatchSnapshot()
})

it('starts again on an existing database', async () => {
  const dataDir = mkdtempSync(path.join(temporaryRoot, 'logicle-contract-restart-'))
  try {
    const first = await startBackend({}, { dataDir })
    const joined = await fetch(`${first.origin}/api/auth/join`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Admin',
        email: 'admin@example.com',
        password: 'Contract-Passw0rd!',
      }),
    })
    expect(joined.status).toBe(201)
    await first.stop()
    const second = await startBackend({}, { dataDir })
    const admin = await signIn(second.origin, 'admin@example.com')
    expect((await admin.get('/api/me/profile')).json().role).toBe('ADMIN')
    await second.stop()
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})
