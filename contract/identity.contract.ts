import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { Client } from './harness/client'
import {
  createCertificate,
  samlMetadata,
  signSamlResponse,
  startOidcProvider,
} from './harness/identity'
import { startUpstream } from './harness/upstream'
import { expectReply, expectRows, useWorld } from './harness/world'

const tls = createCertificate()
const oidc = await startOidcProvider(tls, 'contract-client')
const authorizationServer = await startUpstream(({ path: url }) => {
  const { origin } = authorizationServer
  if (url === '/.well-known/oauth-protected-resource/mcp') {
    const metadata = { resource: `${origin}/mcp`, authorization_servers: [origin] }
    return { body: JSON.stringify({ ...metadata, scopes_supported: ['tools'] }) }
  }
  if (url === '/.well-known/oauth-authorization-server') {
    const endpoints = {
      authorization_endpoint: `${origin}/authorize`,
      token_endpoint: `${origin}/token`,
    }
    return { body: JSON.stringify({ ...endpoints, scopes_supported: ['tools', 'offline_access'] }) }
  }
  if (url === '/token') {
    const tokens = { access_token: 'mcp-access-token', refresh_token: 'mcp-refresh-token' }
    return { body: JSON.stringify({ ...tokens, token_type: 'Bearer', expires_in: 3600 }) }
  }
  return { status: 404, body: '{}' }
})
const brand = mkdtempSync(path.join(os.tmpdir(), 'logicle-contract-brand-'))
writeFileSync(path.join(brand, 'theme.css'), ':root { --brand: red; }')

afterAll(async () => {
  await Promise.all([oidc.close(), authorizationServer.close()])
  tls.dispose()
  rmSync(brand, { recursive: true, force: true })
})

const world = useWorld({
  NODE_EXTRA_CA_CERTS: tls.certificatePath,
  SSL_CERT_FILE: tls.certificatePath,
  PROVISION_BRAND_PATH: brand,
})

const connectionId = async (name: string) => {
  const connections = (await world.admin.get('/api/sso')).json()
  return connections.find((connection: { name: string }) => connection.name === name).id as string
}

const redirectOf = (reply: { headers: Headers }) => new URL(reply.headers.get('location') as string)

describe('OIDC login', () => {
  const begin = async () => {
    const client = new Client(world.backend.origin)
    const id = await connectionId('Corporate')
    const reply = await client.get(`/api/auth/saml/login?connection=${id}`)
    expect(reply.status, reply.text).toBe(302)
    return { client, location: redirectOf(reply) }
  }

  it('redirects to the provider with PKCE', async () => {
    const created = await world.admin.post('/api/sso/oidc', {
      name: 'Corporate',
      description: 'Corporate login',
      discoveryUrl: oidc.origin,
      clientId: 'contract-client',
      clientSecret: 'contract-secret',
    })
    expect(created.status, created.text).toBeLessThan(300)
    const { location } = await begin()
    expect(location.origin + location.pathname).toBe(`${oidc.origin}/authorize`)
    const { state, code_challenge, redirect_uri, ...parameters } = Object.fromEntries(
      location.searchParams
    )
    expect(state.length).toBeGreaterThan(16)
    expect(code_challenge).toHaveLength(43)
    expect(redirect_uri).toBe(`${world.backend.origin}/api/oauth/oidc`)
    expect(parameters).toMatchSnapshot()
  })

  it('creates the user on first login', async () => {
    oidc.setClaims({ sub: 'subject-1', email: 'Heidi@Example.com', name: 'Heidi' })
    const { client, location } = await begin()
    const state = location.searchParams.get('state')
    oidc.tokenRequests.length = 0
    const reply = await client.get(`/api/oauth/oidc?code=code-1&state=${state}`)
    expectReply(world, reply, 303)
    const [{ code_verifier, redirect_uri, ...parameters }] = oidc.tokenRequests
    expect(code_verifier.length).toBeGreaterThanOrEqual(43)
    // A provider compares it with the one that began the login.
    expect(redirect_uri).toBe(location.searchParams.get('redirect_uri'))
    expect(parameters).toMatchSnapshot()
    expectReply(world, await client.get('/api/me/profile'), 200)
    await expectRows(world, `select "authMethod" from "Session" order by "createdAt" desc limit 1`)
  })

  const logInAs = async (claims: Record<string, unknown>) => {
    oidc.setClaims(claims)
    const { client, location } = await begin()
    const state = location.searchParams.get('state')
    const reply = await client.get(`/api/oauth/oidc?code=c&state=${state}`)
    return { client, reply }
  }
  const nameAfter = async (claims: Record<string, unknown>) => {
    const { client, reply } = await logInAs(claims)
    expect(reply.status, reply.text).toBe(303)
    const { id, name, email } = (await client.get('/api/me/profile')).json()
    return { id: id as string, name, email }
  }

  it('proves who it is with its secret, in the way that the provider accepts', async () => {
    const basic = `Basic ${Buffer.from('contract%2Dclient:contract%2Dsecret').toString('base64')}`
    const cases = [
      { methods: ['client_secret_basic', 'client_secret_post'], secret: 'contract-secret' },
      { methods: ['client_secret_basic'], authorization: basic },
      // The default of OpenID Connect.
      { methods: undefined, authorization: basic },
      { methods: ['none'] },
    ]
    for (const { methods, secret, authorization } of cases) {
      oidc.setAuthenticationMethods(methods)
      oidc.tokenRequests.length = oidc.authorizations.length = 0
      const { reply } = await logInAs({ sub: 'secret', email: 'secret@example.com' })
      expect(reply.status, reply.text).toBe(303)
      expect(oidc.tokenRequests[0].client_secret).toBe(secret)
      expect(oidc.authorizations).toEqual([authorization])
    }
  })

  it('is a public client without a secret', async () => {
    const connection = { name: 'Public', description: '', discoveryUrl: oidc.origin }
    const secretless = { ...connection, clientId: 'contract-client', clientSecret: '' }
    expect((await world.admin.post('/api/sso/oidc', secretless)).status).toBe(200)
    oidc.setClaims({ sub: 'public', email: 'public@example.com' })
    oidc.tokenRequests.length = oidc.authorizations.length = 0
    const client = new Client(world.backend.origin)
    const id = await connectionId('Public')
    const location = redirectOf(await client.get(`/api/auth/saml/login?connection=${id}`))
    const state = location.searchParams.get('state')
    expect((await client.get(`/api/oauth/oidc?code=c&state=${state}`)).status).toBe(303)
    expect(oidc.tokenRequests[0]).toMatchObject({ client_id: 'contract-client' })
    expect(oidc.tokenRequests[0]).not.toHaveProperty('client_secret')
    expect(oidc.authorizations).toEqual([undefined])
  })

  it('names the user as the provider does', async () => {
    const parts = { sub: 'p', email: 'parts@example.com', given_name: 'Ada', family_name: ' King ' }
    expect(await nameAfter(parts)).toMatchObject({ name: 'Ada King' })
  })

  it('completes a missing name later, and respects the one given by the administrator', async () => {
    const email = 'late@example.com'
    const { id, name } = await nameAfter({ sub: 'l', email })
    expect(name).toBe('late')
    expect((await nameAfter({ sub: 'l', email, name: 'Late  Name' })).name).toBe('Late Name')
    const renamed = await world.admin.patch(`/api/users/${id}`, { name: 'Chosen' })
    expect(renamed.status, renamed.text).toBeLessThan(300)
    expect(await nameAfter({ sub: 'l', email, name: 'Another' })).toMatchObject({ id, name: 'Chosen' })
  })

  it('lets two people have the same name', async () => {
    const claims = { sub: 'h1', email: 'homonym-1@example.com', name: 'Same Name' }
    expect((await nameAfter(claims)).name).toBe('Same Name')
    const second = { sub: 'h2', email: 'homonym-2@example.com', name: 'Same Name' }
    expect((await nameAfter(second)).name).toMatch(/^Same Name-[\w-]{8}$/)
    // The same when the name is learned at a later login.
    const third = { sub: 'h3', email: 'homonym-3@example.com' }
    expect((await nameAfter(third)).name).toBe('homonym-3')
    const { name } = await nameAfter({ ...third, name: 'Same Name' })
    expect(name).toMatch(/^Same Name-[\w-]{8}$/)
    expect((await nameAfter({ ...third, name: 'Same Name' })).name).toBe(name)
  })

  it('accepts a user without an email address', async () => {
    const { id, name, email } = await nameAfter({ sub: 'Only-Subject' })
    expect({ name, email }).toEqual({ name: 'only-subject', email: 'only-subject' })
    // Neither the administrator nor the other users are affected.
    const users = (await world.admin.get('/api/users')).json()
    expect(users.map((user: { email: string }) => user.email)).toContain('only-subject')
    expect((await world.admin.get(`/api/users/${id}`)).json().email).toBe('only-subject')
  })

  it('refuses a disabled user', async () => {
    const claims = { sub: 'd', email: 'disabled@example.com' }
    const { id } = await nameAfter(claims)
    const disabled = await world.admin.patch(`/api/users/${id}`, { enabled: false })
    expect(disabled.status, disabled.text).toBeLessThan(300)
    const { client, reply } = await logInAs(claims)
    expectReply(world, reply, 403)
    expect((await client.get('/api/me/profile')).status).toBe(401)
  })

  it('rejects a forged state', async () => {
    const { client } = await begin()
    expectReply(world, await client.get('/api/oauth/oidc?code=code-1&state=forged'), 400)
    expectReply(world, await world.anonymous.get('/api/oauth/oidc?code=c&state=s'), 400)
  })
})

describe('SAML login', () => {
  const begin = async () => {
    const client = new Client(world.backend.origin)
    const id = await connectionId('SAML IdP')
    const reply = await client.get(`/api/auth/saml/login?connection=${id}`)
    expect(reply.status, reply.text).toBe(302)
    return { client, location: redirectOf(reply) }
  }
  const submit = (client: Client, SAMLResponse: string, RelayState: string) =>
    client.request('POST', '/api/oauth/saml', {
      body: new URLSearchParams({ SAMLResponse, RelayState }).toString(),
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'sec-fetch-site': 'cross-site',
      },
    })

  it('redirects to the provider', async () => {
    const created = await world.admin.post('/api/sso/saml', {
      name: 'SAML IdP',
      description: 'SAML login',
      rawMetadata: samlMetadata(tls),
    })
    expectReply(world, created, 200)
    const { location } = await begin()
    expect(location.origin + location.pathname).toBe('https://idp.example.com/sso')
    expect([...location.searchParams.keys()].sort()).toEqual(['RelayState', 'SAMLRequest'])
  })

  it('accepts a signed assertion', async () => {
    const { client, location } = await begin()
    const { origin } = world.backend
    const response = signSamlResponse(tls, { origin, email: 'ivan@example.com' })
    const relayState = location.searchParams.get('RelayState') as string
    expectReply(world, await submit(client, response, relayState), 303)
    expect((await client.get('/api/me/profile')).json().email).toBe('ivan@example.com')
    // The login attempt is consumed: replaying it must not open another session.
    expectReply(world, await submit(client, response, relayState), 400)
  })

  it('reads the attributes of each kind of provider', async () => {
    const { origin } = world.backend
    const microsoft = 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims'
    const kinds: Record<string, string>[] = [
      { mail: 'mail@example.com', displayName: 'By Mail' },
      {
        [`${microsoft}/emailaddress`]: 'adfs@example.com',
        [`${microsoft}/givenname`]: 'Grace',
        [`${microsoft}/surname`]: 'Hopper',
      },
      { email: 'not an address' },
    ]
    const names: unknown[] = []
    for (const attributes of kinds) {
      const { client, location } = await begin()
      const response = signSamlResponse(tls, { origin, email: 'nameid@example.com', attributes })
      const relayState = location.searchParams.get('RelayState') as string
      expect((await submit(client, response, relayState)).status).toBe(303)
      const { name, email } = (await client.get('/api/me/profile')).json()
      names.push([name, email])
    }
    expect(names).toEqual([
      ['By Mail', 'mail@example.com'],
      ['Grace Hopper', 'adfs@example.com'],
      ['nameid', 'nameid@example.com'],
    ])
  })

  it('rejects tampered, misdirected and unsolicited assertions', async () => {
    const { origin } = world.backend
    const genuine = signSamlResponse(tls, { origin, email: 'ivan@example.com' })
    const forged = Buffer.from(
      Buffer.from(genuine, 'base64').toString('utf8').replaceAll('ivan@', 'admin@')
    ).toString('base64')
    const foreign = signSamlResponse(tls, {
      origin,
      email: 'ivan@example.com',
      audience: 'https://other.example.com',
    })
    for (const response of [forged, foreign]) {
      const { client, location } = await begin()
      const relayState = location.searchParams.get('RelayState') as string
      expectReply(world, await submit(client, response, relayState), 500)
      expect((await client.get('/api/me/profile')).status).toBe(401)
    }
    const { location } = await begin()
    const relayState = location.searchParams.get('RelayState') as string
    const stranger = new Client(origin)
    expectReply(world, await submit(stranger, genuine, relayState), 400)
  })
})

describe('MCP OAuth', () => {
  it('connects a user to a protected tool', async () => {
    world.normalizer.alias(authorizationServer.origin, 'authorization-server')
    const tool = await world.admin.post('/api/tools', {
      type: 'mcp',
      name: 'Protected',
      description: 'Protected MCP server',
      configuration: {
        url: `${authorizationServer.origin}/mcp`,
        authentication: { type: 'oauth', clientId: 'mcp-client', clientSecret: 'mcp-secret' },
      },
      tags: [],
      icon: null,
      sharing: { type: 'public' },
      promptFragment: '',
    })
    const { id } = tool.json()
    const returnUrl = encodeURIComponent(`${world.backend.origin}/chat`)
    const started = await world.alice.get(
      `/api/mcp/oauth/start?toolId=${id}&returnUrl=${returnUrl}`
    )
    expect(started.status, started.text).toBe(302)
    const { state, code_challenge, ...parameters } = Object.fromEntries(
      redirectOf(started).searchParams
    )
    expect(code_challenge).toHaveLength(43)
    expect(world.normalizer.value(parameters)).toMatchSnapshot()

    const forged = await world.alice.get('/api/mcp/oauth/callback?code=c&state=forged')
    expect(forged.status).toBe(400)
    const finished = await world.alice.get(`/api/mcp/oauth/callback?code=c&state=${state}`)
    expectReply(world, finished, 200)
    const exchange = authorizationServer.requests.find((request) => request.path === '/token')
    const { code_verifier, ...form } = Object.fromEntries(new URLSearchParams(exchange?.body))
    expect(code_verifier.length).toBeGreaterThanOrEqual(43)
    expect(world.normalizer.value(form)).toMatchSnapshot()

    const secrets = expectReply(world, await world.alice.get('/api/me/secrets'), 200)
    expect(secrets.text).not.toContain('mcp-access-token')
    expect((await world.bob.get('/api/me/secrets')).json()).toEqual([])
  })
})

describe('branding', () => {
  it('serves files from the brand directory only', async () => {
    expectReply(world, await world.anonymous.get('/api/brands/theme.css'), 200)
    expectReply(world, await world.anonymous.get('/api/brands/%2e%2e%2fsecret'), 404)
    const missing = await world.anonymous.get('/api/brands/missing.css')
    expectReply(world, missing, missing.status)
  })
})
