import { describe, expect, it } from 'vitest'
import { describeReply } from './harness/client'
import { listEndpoints } from './harness/routes'
import { useWorld } from './harness/world'

const world = useWorld()
const endpoints = listEndpoints()

/** Every dynamic segment points at an entity that does not exist. */
const concrete = (route: string) =>
  route.replace(/\[\.\.\.[^\]]+\]/g, 'missing').replace(/\[[^\]]+\]/g, 'missing')

const restricted = endpoints.filter((endpoint) => endpoint.authentication !== 'public')
const adminOnly = endpoints.filter((endpoint) => endpoint.authentication === 'admin')
// Logging out would silently turn every later expectation into a 401.
const writes = endpoints.filter(
  ({ method, route }) => ['POST', 'PUT', 'PATCH'].includes(method) && route !== '/api/auth/logout'
)

describe('endpoint inventory', () => {
  it('declares exactly these endpoints', () => {
    expect(
      endpoints.map(({ method, route, authentication }) => `${method} ${route} (${authentication})`)
    ).toMatchSnapshot()
  })
})

describe('anonymous callers', () => {
  it.each(restricted)('are rejected by $method $route', async ({ method, route }) => {
    const reply = await world.anonymous.request(method, concrete(route))
    expect(reply.status).toBe(401)
    expect(describeReply(reply, world.normalizer).body).toMatchSnapshot()
  })
})

describe('cross-site requests', () => {
  it.each(restricted)('do not use the session on $method $route', async ({ method, route }) => {
    const reply = await world.admin.request(method, concrete(route), {
      headers: { 'sec-fetch-site': 'cross-site' },
    })
    expect(reply.status).toBe(401)
  })
})

describe('regular users', () => {
  it.each(adminOnly)('are rejected by $method $route', async ({ method, route }) => {
    const reply = await world.alice.request(method, concrete(route))
    expect(reply.status).toBe(403)
    expect(reply.json()).toEqual({ error: { message: 'Access limited to admios', values: {} } })
  })
})

describe('invalid input', () => {
  it.each(writes)('is reported by $method $route', async ({ method, route }) => {
    const reply = await world.admin.request(method, concrete(route), { json: 42 })
    expect(reply.status, 'the admin session must stay valid').not.toBe(401)
    expect(describeReply(reply, world.normalizer)).toMatchSnapshot()
  })
})

describe('missing entities', () => {
  const reads = endpoints.filter(
    ({ method, route }) => route.includes('[') && ['GET', 'DELETE'].includes(method)
  )
  it.each(reads)('are reported by $method $route', async ({ method, route }) => {
    const reply = await world.admin.request(method, concrete(route))
    expect(reply.status, 'the admin session must stay valid').not.toBe(401)
    expect(describeReply(reply, world.normalizer)).toMatchSnapshot()
  })
})

describe('routing', () => {
  it.each([
    ['GET', '/api/does-not-exist'],
    ['GET', '/api/health/'],
    ['POST', '/api/health'],
    ['DELETE', '/api/me/folders'],
    ['OPTIONS', '/api/users'],
    ['GET', '/api/files/%E0%A4%A'],
    ['GET', '/not-an-api-path'],
  ])('%s %s', async (method, path) => {
    const reply = await world.admin.request(method, path)
    expect(describeReply(reply, world.normalizer)).toMatchSnapshot()
  })
})
