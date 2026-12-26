import { expect, it } from 'vitest'
import { createStorage, startBackend } from './harness/server'
import { signIn, useWorld } from './harness/world'

const world = useWorld()

// The only golden file per dialect: everything else must not depend on the database.
it('creates this schema', async () => {
  const { database } = world.backend
  const schema = world.normalizer.value(await database.describeSchema())
  await expect(`${JSON.stringify(schema, null, 2)}\n`).toMatchFileSnapshot(
    `__snapshots__/schema.${database.dialect}.json`
  )
})

it('records these migrations', async () => {
  const rows = await world.backend.database.query('select name from kysely_migration')
  // Sorted here, because databases collate punctuation differently.
  expect(rows.map(({ name }) => name).sort()).toMatchSnapshot()
})

it('starts again on an existing database', async () => {
  const storage = await createStorage()
  try {
    const first = await startBackend({}, storage)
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
    const second = await startBackend({}, storage)
    const admin = await signIn(second.origin, 'admin@example.com')
    expect((await admin.get('/api/me/profile')).json().role).toBe('ADMIN')
    await second.stop()
  } finally {
    await storage.dispose()
  }
})
