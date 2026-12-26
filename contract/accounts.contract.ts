import { describe, expect, it } from 'vitest'
import { Client } from './harness/client'
import { PNG_DATA_URI } from './harness/fixtures'
import { createUser, expectReply, expectRows, PASSWORD, signIn, useWorld } from './harness/world'

const world = useWorld({ ENABLE_CHAT_FOLDERS: '1' })

describe('public endpoints', () => {
  it('describe the service', async () => {
    expectReply(world, await world.anonymous.get('/api/health'), 200)
    expectReply(world, await world.anonymous.get('/api/v1'), 200)
    expectReply(world, await world.anonymous.get('/api/environment'), 200)
    expectReply(world, await world.anonymous.get('/api/auth/login'), 200)
  })
})

describe('sign up', () => {
  it('is closed once an administrator exists', async () => {
    const reply = await world.anonymous.post('/api/auth/join', {
      name: 'Eve',
      email: 'eve@example.com',
      password: PASSWORD,
    })
    expectReply(world, reply, 400)
  })

  it('reports an existing email', async () => {
    const reply = await world.anonymous.post('/api/auth/join', {
      name: 'Alice',
      email: 'alice@example.com',
      password: PASSWORD,
    })
    expectReply(world, reply, 400)
  })
})

describe('sessions', () => {
  it('start with a cookie and end at logout', async () => {
    const client = new Client(world.backend.origin)
    const credentials = { email: 'alice@example.com', password: PASSWORD }
    expectReply(world, await client.post('/api/auth/login', credentials), 204)
    expectReply(world, await client.post('/api/auth/refresh'), 200)
    const stolen = new Client(world.backend.origin)
    for (const [name, value] of client.cookies) stolen.cookies.set(name, value)
    expectReply(world, await client.post('/api/auth/logout'), 204)
    expectReply(world, await stolen.get('/api/me/profile'), 401)
  })

  it.each([
    ['wrong password', { email: 'alice@example.com', password: 'nope' }],
    ['unknown user', { email: 'nobody@example.com', password: 'nope' }],
    ['invalid email', { email: 'not-an-email', password: 'nope' }],
    ['missing password', { email: 'alice@example.com' }],
  ])('reject %s', async (_name, credentials) => {
    expectReply(world, await world.anonymous.post('/api/auth/login', credentials), 400)
  })

  it('can be listed and revoked individually', async () => {
    await createUser(world.admin, 'Carol')
    const laptop = await signIn(world.backend.origin, 'carol@example.com')
    const phone = await signIn(world.backend.origin, 'carol@example.com')
    const sessions = (await laptop.get('/api/auth/sessions')).json()
    expect(sessions).toHaveLength(2)
    const phoneId = phone.cookies.get('session')
    const revoked = sessions.find((session: { id: string }) => session.id === phoneId)
    expect(revoked).toBeDefined()
    expectReply(world, await laptop.delete(`/api/auth/sessions/${revoked.id}`), 204)
    expectReply(world, await phone.get('/api/me/profile'), 401)
    expectReply(world, await laptop.get('/api/auth/sessions'), 200)
  })

  it('cannot be revoked by another user', async () => {
    const id = world.alice.cookies.get('session')
    const reply = await world.bob.delete(`/api/auth/sessions/${id}`)
    expect(reply.status).toBeGreaterThanOrEqual(400)
    expect((await world.alice.get('/api/me/profile')).status).toBe(200)
  })

  it('store client metadata', async () => {
    await expectRows(
      world,
      `select "userId", "authMethod", "userAgent", "ipAddress" from "Session"
       where "userId" = ? order by "createdAt" limit 1`,
      world.aliceId
    )
  })
})

describe('own profile', () => {
  it('is read and updated', async () => {
    expectReply(world, await world.alice.get('/api/me/profile'), 200)
    expectReply(
      world,
      await world.alice.patch('/api/me/profile', { name: 'Alice Liddell', image: PNG_DATA_URI }),
      204
    )
    const profile = expectReply(world, await world.alice.get('/api/me/profile'), 200).json()
    expectReply(world, await world.alice.get(profile.image), 200)
  })

  it('stores preferences', async () => {
    expectReply(
      world,
      await world.alice.put('/api/me/preferences', { language: 'it', showIconsInChatbar: false }),
      204
    )
    expect((await world.alice.get('/api/me/profile')).json().preferences).toMatchObject({
      language: 'it',
      showIconsInChatbar: false,
    })
  })

  it('cannot escalate privileges', async () => {
    const reply = await world.bob.patch('/api/me/profile', { name: 'Bob', role: 'ADMIN' })
    expect(reply.status).toMatchSnapshot()
    expect((await world.bob.get('/api/me/profile')).json().role).toBe('USER')
  })

  it('changes the password only with the current one', async () => {
    await createUser(world.admin, 'Dave')
    const dave = await signIn(world.backend.origin, 'dave@example.com')
    const wrong = { currentPassword: 'wrong', newPassword: 'Another-Passw0rd!' }
    const refused = await dave.put('/api/me/password', wrong)
    expect(refused.status).toBeGreaterThanOrEqual(400)
    expectReply(world, refused, refused.status)
    const right = { currentPassword: PASSWORD, newPassword: 'Another-Passw0rd!' }
    expectReply(world, await dave.put('/api/me/password', right), 204)
    const old = { email: 'dave@example.com', password: PASSWORD }
    expect((await world.anonymous.post('/api/auth/login', old)).status).toBe(400)
  })
})

describe('user administration', () => {
  it('covers the whole lifecycle', async () => {
    const created = await world.admin.post('/api/users', {
      name: 'Frank',
      email: 'frank@example.com',
      password: PASSWORD,
      role: 'USER',
      ssoUser: false,
      preferences: '{}',
      image: null,
      properties: {},
    })
    const { id } = expectReply(world, created, 201).json()
    expectReply(world, await world.admin.get(`/api/users/${id}`), 200)
    expectReply(
      world,
      await world.admin.patch(`/api/users/${id}`, { name: 'Frank II', role: 'ADMIN' }),
      204
    )
    expectReply(world, await world.admin.get(`/api/users/${id}`), 200)
    const password = { newPassword: 'Reset-Passw0rd!' }
    expectReply(world, await world.admin.put(`/api/users/${id}/password`, password), 204)
    expectReply(world, await world.admin.delete(`/api/users/${id}/password`), 204)
    expectReply(
      world,
      await world.anonymous.post('/api/auth/login', { email: 'frank@example.com', password: 'x' }),
      400
    )
    expectReply(world, await world.admin.delete(`/api/users/${id}`), 204)
    expectReply(world, await world.admin.get(`/api/users/${id}`), 404)
  })

  it('hashes a password that arrives with other changes', async () => {
    const id = await createUser(world.admin, 'Heidi')
    const heidi = await signIn(world.backend.origin, 'heidi@example.com')
    const change = { name: 'Heidi II', password: 'Patched-Passw0rd!' }
    expect((await world.admin.patch(`/api/users/${id}`, change)).status).toBe(204)
    const stored = await world.backend.database.query(
      'select password from "User" where id = ?',
      id
    )
    expect(stored[0].password).toMatch(/^\$2[aby]\$12\$/)
    expect((await heidi.get('/api/me/profile')).status).toBe(401)
    const login = async (password: string) =>
      (await world.anonymous.post('/api/auth/login', { email: 'heidi@example.com', password }))
        .status
    expect(await login(PASSWORD)).toBe(400)
    expect(await login(change.password)).toBe(204)
    expect((await world.admin.patch(`/api/users/${id}`, { password: null })).status).toBe(204)
    expect(await login(change.password)).toBe(400)
    expect((await world.admin.delete(`/api/users/${id}`)).status).toBe(204)
  })

  it('lists everybody', async () => {
    const reply = await world.admin.get('/api/users')
    expect(reply.status).toBe(200)
    // The API does not promise an order, and PostgreSQL moves a row it updates.
    const users = reply.json().sort((a: any, b: any) => a.email.localeCompare(b.email))
    expect(world.normalizer.value(users)).toMatchSnapshot()
  })

  it('locks out disabled users immediately', async () => {
    const id = await createUser(world.admin, 'Grace')
    const grace = await signIn(world.backend.origin, 'grace@example.com')
    expect((await world.admin.patch(`/api/users/${id}`, { enabled: false })).status).toBe(204)
    expectReply(world, await grace.get('/api/me/profile'), 401)
    const credentials = { email: 'grace@example.com', password: PASSWORD }
    expectReply(world, await world.anonymous.post('/api/auth/login', credentials), 403)
  })

  it('protects the acting administrator', async () => {
    const self = `/api/users/${world.adminId}`
    expectReply(world, await world.admin.patch(self, { enabled: false }), 403)
    expectReply(world, await world.admin.patch(self, { role: 'USER' }), 403)
    expectReply(world, await world.admin.delete(self), 403)
  })

  it('reports a duplicate email', async () => {
    const reply = await world.admin.post('/api/users', {
      name: 'Alice again',
      email: 'alice@example.com',
      password: PASSWORD,
      role: 'USER',
      ssoUser: false,
      preferences: '{}',
      image: null,
      properties: {},
    })
    expectReply(world, reply, reply.status)
    expect(reply.status).toBeGreaterThanOrEqual(400)
  })
})

describe('api keys', () => {
  const bearer = (key: string) => ({ headers: { authorization: `Bearer ${key}` } })

  it('authenticate until they are deleted', async () => {
    const request = { description: 'CI', expiresAt: null, scope: ['chat:read'] }
    const created = await world.alice.post('/api/me/apikeys', request)
    const { id, key } = created.json()
    world.normalizer.alias(key, 'api-key')
    expectReply(world, created, 201)
    const bearerKey = key.includes('.') ? key : `${id}.${key}`
    expectReply(world, await world.anonymous.get('/api/me/apikeys', bearer(bearerKey)), 200)
    expectReply(world, await world.anonymous.get('/api/users', bearer(bearerKey)), 403)
    expectReply(world, await world.bob.delete(`/api/me/apikeys/${id}`), 403)
    expectReply(world, await world.alice.delete(`/api/me/apikeys/${id}`), 204)
    expectReply(world, await world.anonymous.get('/api/me/apikeys', bearer(bearerKey)), 401)
  })

  it('expire', async () => {
    const request = { description: 'Old', expiresAt: '2020-01-01T00:00:00.000Z', scope: null }
    const { id, key } = (await world.alice.post('/api/me/apikeys', request)).json()
    const bearerKey = key.includes('.') ? key : `${id}.${key}`
    expectReply(world, await world.anonymous.get('/api/me/profile', bearer(bearerKey)), 401)
  })

  it('are managed by administrators', async () => {
    const collection = `/api/users/${world.bobId}/apiKeys`
    const request = { description: 'Issued', expiresAt: null }
    const created = await world.admin.post(collection, request)
    const { id, key } = created.json()
    world.normalizer.alias(key, 'issued-key')
    expectReply(world, created, 201)
    expectReply(world, await world.admin.get(collection), 200)
    expectReply(world, await world.admin.delete(`${collection}/${id}`), 204)
    expectReply(world, await world.admin.get(collection), 200)
  })

  it.each([
    ['malformed', 'Bearer nonsense'],
    ['unknown', 'Bearer abc.def'],
    ['not bearer', 'Basic YTpi'],
  ])('reject a %s credential', async (_name, authorization) => {
    const reply = await world.anonymous.get('/api/me/profile', { headers: { authorization } })
    expectReply(world, reply, 401)
  })
})

describe('personal data', () => {
  it('keeps prompts private to their owner', async () => {
    const prompt = { name: 'Greet', description: 'Greeting', content: 'Hello {{name}}' }
    const { id } = expectReply(world, await world.alice.post('/api/me/prompts', prompt), 201).json()
    const url = `/api/me/prompts/${id}`
    expectReply(world, await world.alice.get('/api/me/prompts'), 200)
    expectReply(world, await world.alice.get(url), 200)
    expectReply(world, await world.alice.put(url, { ...prompt, content: 'Ciao' }), 204)
    const foreign = await world.bob.get(url)
    expectReply(world, foreign, foreign.status)
    expect(foreign.text).not.toContain('Ciao')
    const stolen = await world.bob.delete(url)
    expectReply(world, stolen, stolen.status)
    expect((await world.alice.get(url)).json().content).toBe('Ciao')
    expectReply(world, await world.alice.delete(url), 204)
    expectReply(world, await world.alice.get(url), 404)
  })

  it('never returns stored secrets', async () => {
    const secret = {
      context: 'backend-1',
      type: 'backend-credentials',
      label: 'My key',
      value: 'top-secret-value',
    }
    const created = expectReply(world, await world.alice.post('/api/me/secrets', secret), 201)
    const duplicate = await world.alice.post('/api/me/secrets', secret)
    expectReply(world, duplicate, duplicate.status)
    const listed = expectReply(world, await world.alice.get('/api/me/secrets'), 200)
    expect(listed.text).not.toContain('top-secret-value')
    const [row] = await expectRowsWithoutSecret()
    expect(JSON.stringify(row)).not.toContain('top-secret-value')
    const { id } = created.json()
    const foreign = await world.bob.delete(`/api/me/secrets/${id}`)
    expectReply(world, foreign, foreign.status)
    expect((await world.alice.get('/api/me/secrets')).json()).toHaveLength(1)
    expectReply(world, await world.alice.delete(`/api/me/secrets/${id}`), 204)
  })

  const expectRowsWithoutSecret = () =>
    expectRows(world, 'select "userId", context, type, label from "UserSecret"')

  it('organises folders', async () => {
    const created = expectReply(
      world,
      await world.alice.post('/api/me/folders', { name: 'A' }),
      201
    )
    const url = `/api/me/folders/${created.json().id}`
    expectReply(world, await world.alice.get('/api/me/folders'), 200)
    expectReply(world, await world.alice.patch(url, { name: 'B' }), 204)
    expectReply(world, await world.alice.get(url), 200)
    expectReply(world, await world.bob.get(url), 403)
    expectReply(world, await world.bob.patch(url, { name: 'C' }), 403)
    expectReply(world, await world.bob.delete(url), 403)
    expectReply(world, await world.alice.delete(url), 204)
    expectReply(world, await world.alice.get(url), 404)
  })

  it('reports rate limits', async () => {
    expectReply(world, await world.alice.get('/api/me/token-rate-limit'), 200)
  })
})
