import { afterAll, beforeAll, beforeEach, expect } from 'vitest'
import { Client, describeReply, type Reply } from './client'
import { describeRows } from './database'
import { Normalizer } from './normalize'
import { type Backend, startBackend } from './server'

export const PASSWORD = 'Contract-Passw0rd!'

export interface World {
  backend: Backend
  normalizer: Normalizer
  anonymous: Client
  admin: Client
  alice: Client
  bob: Client
  adminId: string
  aliceId: string
  bobId: string
}

export const signIn = async (origin: string, email: string) => {
  const client = new Client(origin)
  const reply = await client.post('/api/auth/login', { email, password: PASSWORD })
  if (reply.status !== 204) throw new Error(`Login failed for ${email}: ${reply.text}`)
  return client
}

export const createUser = async (admin: Client, name: string) => {
  const reply = await admin.post('/api/users', {
    name,
    email: `${name.toLowerCase()}@example.com`,
    password: PASSWORD,
    role: 'USER',
    ssoUser: false,
    preferences: '{}',
    image: null,
    properties: {},
  })
  if (reply.status !== 201) throw new Error(`Cannot create ${name}: ${reply.text}`)
  return reply.json().id as string
}

/**
 * One isolated backend per test file: an administrator and two regular users,
 * because most authorization bugs need a second, unrelated user to show up.
 */
export const useWorld = (
  env: Record<string, string> | (() => Record<string, string>) = {},
  /** The id of admin@example.com when the configuration already creates that user. */
  provisioned: { adminId?: string } = {},
  cwd?: string
) => {
  const world = {} as World

  beforeAll(async () => {
    const backend = await startBackend(
      typeof env === 'function' ? env() : env,
      undefined,
      cwd
    )
    const anonymous = new Client(backend.origin)
    let { adminId } = provisioned
    if (!adminId) {
      const joined = await anonymous.post('/api/auth/join', {
        name: 'Admin',
        email: 'admin@example.com',
        password: PASSWORD,
      })
      if (joined.status !== 201) throw new Error(`Cannot create the administrator: ${joined.text}`)
      adminId = joined.json().id as string
    }
    const admin = await signIn(backend.origin, 'admin@example.com')
    const aliceId = await createUser(admin, 'Alice')
    const bobId = await createUser(admin, 'Bob')
    const normalizer = new Normalizer(backend.origin)
    normalizer.alias(adminId, 'admin')
    normalizer.alias(aliceId, 'alice')
    normalizer.alias(bobId, 'bob')
    Object.assign(world, {
      backend,
      normalizer,
      anonymous,
      admin,
      alice: await signIn(backend.origin, 'alice@example.com'),
      bob: await signIn(backend.origin, 'bob@example.com'),
      adminId,
      aliceId,
      bobId,
    } satisfies World)
  })

  beforeEach(() => world.normalizer.startTest())

  afterAll(async () => {
    await world.backend?.stop()
  })

  return world
}

/** Asserts the status explicitly, then locks the whole response in the golden file. */
export const expectReply = (world: World, reply: Reply, status: number) => {
  expect(reply.status, `${reply.method} ${reply.path}\n${reply.text}`).toBe(status)
  expect(describeReply(reply, world.normalizer)).toMatchSnapshot()
  return reply
}

export const expectRows = async (world: World, sql: string, ...params: unknown[]) => {
  const rows = await world.backend.database.query(sql, ...params)
  expect(describeRows(rows, world.normalizer)).toMatchSnapshot()
  return rows
}
