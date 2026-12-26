import { describe, expect, it } from 'vitest'
import { createAssistant, createMockBackend } from './harness/fixtures'
import { expectReply, expectRows, useWorld } from './harness/world'

const world = useWorld()

describe('workspaces', () => {
  it('cover the whole lifecycle', async () => {
    const created = await world.admin.post('/api/workspaces', { name: 'Research & Dev' })
    const { id } = expectReply(world, created, 201).json()
    const url = `/api/workspaces/${id}`
    expectReply(world, await world.admin.get('/api/workspaces'), 200)
    expectReply(world, await world.admin.put(url, { name: 'R&D' }), 200)
    expectReply(world, await world.admin.get(url), 200)

    const members = [
      { userId: world.aliceId, role: 'MEMBER' },
      { userId: world.bobId, role: 'EDITOR' },
    ]
    expectReply(world, await world.admin.post(`${url}/members`, members), 204)
    expectReply(world, await world.admin.get(`${url}/members`), 200)
    expectReply(
      world,
      await world.admin.patch(`${url}/members/${world.aliceId}`, { role: 'ADMIN' }),
      204
    )
    expect((await world.alice.get('/api/me/profile')).json().workspaces).toEqual([
      { id, name: 'R&D', role: 'ADMIN' },
    ])
    const removed = await world.admin.delete(`${url}/members?memberId=${world.bobId}`)
    expectReply(world, removed, removed.status)
    expectReply(world, await world.admin.get(`${url}/members`), 200)
    expectReply(world, await world.admin.delete(url), 204)
    expectReply(world, await world.admin.get(url), 404)
    expectReply(world, await world.admin.put(url, { name: 'R&D' }), 404)
    expectReply(world, await world.admin.post(`${url}/members`, members), 404)
    const member = `${url}/members/${world.aliceId}`
    expectReply(world, await world.admin.patch(member, { role: 'ADMIN' }), 404)
    expectReply(world, await world.admin.delete(`${url}/members?memberId=${world.bobId}`), 404)
  })
})

describe('backends', () => {
  it('cover the whole lifecycle', async () => {
    const created = await world.admin.post('/api/backends', {
      providerType: 'openai',
      name: 'OpenAI',
      apiKey: 'sk-contract',
    })
    const { id } = expectReply(world, created, 201).json()
    const url = `/api/backends/${id}`
    expectReply(world, await world.admin.get(url), 200)
    expectReply(world, await world.admin.get('/api/backends'), 200)
    const visible = expectReply(world, await world.alice.get('/api/backends'), 200)
    expect(visible.text).not.toContain('sk-contract')
    const update = { providerType: 'openai', name: 'OpenAI EU' }
    const updated = await world.admin.patch(url, update)
    expectReply(world, updated, updated.status)
    expect((await world.admin.get(url)).json().name).toBe('OpenAI EU')
    const [{ models }] = (await world.alice.get('/api/backends/models')).json()
    expect(models.length).toBeGreaterThan(0)
    expect((await world.alice.get(`${url}/models`)).json()).toEqual(
      models.map((model: any) => ({ id: model.id, name: model.name, providerType: 'openai' }))
    )
    expectReply(world, await world.admin.delete(url), 204)
    expectReply(world, await world.admin.get(url), 404)
  })

  it.each([
    ['short name', { providerType: 'openai', name: 'x', apiKey: 'sk-contract' }],
    ['unknown provider', { providerType: 'acme', name: 'Acme', apiKey: 'sk-contract' }],
    ['bad endpoint', { providerType: 'logiclecloud', name: 'LC', apiKey: 'key', endPoint: 'x' }],
  ])('reject %s', async (_name, backend) => {
    expectReply(world, await world.admin.post('/api/backends', backend), 400)
  })

  it('cannot be deleted while an assistant uses them', async () => {
    const backendId = await createMockBackend(world.admin)
    await createAssistant(world.alice, backendId)
    const reply = await world.admin.delete(`/api/backends/${backendId}`)
    expect(reply.status).toBeGreaterThanOrEqual(400)
    expectReply(world, reply, reply.status)
  })
})

describe('tools', () => {
  const tool = (overrides: Record<string, unknown> = {}) => ({
    type: 'timeofday',
    name: 'Clock',
    description: 'Tells the time',
    configuration: {},
    tags: ['time'],
    icon: null,
    sharing: { type: 'public' },
    promptFragment: 'Use the clock.',
    ...overrides,
  })

  it('cover the whole lifecycle', async () => {
    const { id } = expectReply(world, await world.admin.post('/api/tools', tool()), 201).json()
    const url = `/api/tools/${id}`
    expectReply(world, await world.admin.get(url), 200)
    expectReply(world, await world.admin.get('/api/tools'), 200)
    expectReply(world, await world.admin.get('/api/tools/tags'), 200)
    expectReply(world, await world.alice.get('/api/me/tools'), 200)
    const update = { name: 'Wall clock', tags: ['time', 'wall'], sharing: { type: 'private' } }
    expectReply(world, await world.admin.patch(url, update), 204)
    expectReply(world, await world.admin.get(url), 200)
    expect((await world.alice.get('/api/me/tools')).text).not.toContain(id)
    expectReply(world, await world.admin.delete(url), 204)
    expectReply(world, await world.admin.get(url), 404)
  })

  it('are visible only to the workspaces they are shared with', async () => {
    const workspace = (await world.admin.post('/api/workspaces', { name: 'Tools' })).json()
    const member = [{ userId: world.aliceId, role: 'MEMBER' }]
    await world.admin.post(`/api/workspaces/${workspace.id}/members`, member)
    const sharing = { type: 'workspace', workspaces: [workspace.id] }
    const { id } = (await world.admin.post('/api/tools', tool({ sharing }))).json()
    expect((await world.alice.get('/api/me/tools')).text).toContain(id)
    expect((await world.bob.get('/api/me/tools')).text).not.toContain(id)
    expectReply(world, await world.admin.get(`/api/tools/${id}`), 200)
  })

  it('keep API keys out of the configuration', async () => {
    const configuration = { apiKey: 'search-api-key', apiUrl: 'https://search.example.com' }
    const created = await world.admin.post('/api/tools', tool({ type: 'websearch', configuration }))
    const { id } = expectReply(world, created, 201).json()
    const secrets = 'select key, value from "ToolSecret" where "toolId" = ?'
    await expectRows(world, secrets, id)
    for (const url of ['/api/tools', `/api/tools/${id}`]) {
      expect((await world.admin.get(url)).text).not.toContain('search-api-key')
    }

    // Saving the form without touching the key must not change it.
    const { configuration: shown } = (await world.admin.get(`/api/tools/${id}`)).json()
    const edited = { configuration: { ...shown, apiUrl: 'https://eu.search.example.com' } }
    expectReply(world, await world.admin.patch(`/api/tools/${id}`, edited), 204)
    await expectRows(world, secrets, id)
    expectReply(world, await world.admin.get(`/api/tools/${id}`), 200)
  })

  it('recover an API key stored in the configuration by older versions', async () => {
    const configuration = { apiKey: 'unused', apiUrl: 'https://search.example.com' }
    const { id } = (
      await world.admin.post('/api/tools', tool({ type: 'websearch', configuration }))
    ).json()
    const { change, query } = world.backend.database
    await change('delete from "ToolSecret" where "toolId" = ?', id)
    const legacy = JSON.stringify({ ...configuration, apiKey: 'legacy-api-key' })
    await change('update "Tool" set configuration = ? where id = ?', legacy, id)

    const { configuration: shown } = (await world.admin.get(`/api/tools/${id}`)).json()
    expect(shown.apiKey).toBe('********')
    const saved = await world.admin.patch(`/api/tools/${id}`, { configuration: shown })
    expect(saved.status).toBe(204)
    expect(await query('select value from "ToolSecret" where "toolId" = ?', id)).toEqual([
      { value: 'legacy-api-key' },
    ])
  })

  it('keep an MCP bearer token out of the configuration', async () => {
    const configuration = {
      url: 'https://mcp.example.com/mcp',
      authentication: { type: 'bearer', bearerToken: 'mcp-bearer-secret' },
    }
    const created = await world.admin.post('/api/tools', tool({ type: 'mcp', configuration }))
    const { id } = expectReply(world, created, 201).json()
    const url = `/api/tools/${id}`
    expectReply(world, await world.admin.get(url), 200)
    const { query, change } = world.backend.database
    const secrets = 'select key, value from "ToolSecret" where "toolId" = ?'
    const stored = [{ key: 'bearerToken', value: 'mcp-bearer-secret' }]
    expect(await query(secrets, id)).toEqual(stored)

    // Older versions left the token in the configuration.
    await change('delete from "ToolSecret" where "toolId" = ?', id)
    await change('update "Tool" set configuration = ? where id = ?', JSON.stringify(configuration), id)
    for (const path of ['/api/tools', url]) {
      expect((await world.admin.get(path)).text).not.toContain('mcp-bearer-secret')
    }
    const { configuration: shown } = (await world.admin.get(url)).json()
    expect((await world.admin.patch(url, { configuration: shown })).status).toBe(204)
    expect(await query(secrets, id)).toEqual(stored)
    expect((await world.admin.get(url)).json().configuration.authentication.bearerToken).toBe(
      '${secret.bearerToken}'
    )
  })

  it('validate the configuration on creation and on update', async () => {
    const invalid = { configuration: {} }
    const before = (await world.admin.get('/api/tools')).json().length
    const rejected = await world.admin.post('/api/tools', tool({ type: 'mcp', ...invalid }))
    expectReply(world, rejected, 400)
    expect((await world.admin.get('/api/tools')).json()).toHaveLength(before)

    const configuration = {
      url: 'https://mcp.example.com/mcp',
      authentication: { type: 'none' },
    }
    const created = await world.admin.post('/api/tools', tool({ type: 'mcp', configuration }))
    expect(created.status).toBe(201)
    expectReply(world, await world.admin.patch(`/api/tools/${created.json().id}`, invalid), 400)
  })

  it('expose the knowledge box status', async () => {
    const created = await world.admin.post(
      '/api/tools',
      tool({ type: 'knowledge_box', name: 'Box', configuration: { files: [] } })
    )
    expectReply(world, created, 201)
    const url = `/api/tools/${created.json().id}/knowledge-box`
    expectReply(world, await world.admin.get(url), 200)
    const reindexed = await world.admin.post(url)
    expectReply(world, reindexed, reindexed.status)
    expect(reindexed.status).toBeLessThan(400)
  })
})

describe('settings', () => {
  it('are read and updated', async () => {
    expectReply(world, await world.admin.get('/api/settings'), 200)
    const update = { enable_signup: 'true' }
    const updated = await world.admin.patch('/api/settings', update)
    expectReply(world, updated, 204)
    expectReply(world, await world.admin.get('/api/settings'), 200)
    await expectRows(world, 'select name, value from "Property" order by name')
  })
})

describe('single sign-on', () => {
  it('manages an OIDC connection', async () => {
    const created = await world.admin.post('/api/sso/oidc', {
      name: 'Corporate',
      description: 'Corporate login',
      discoveryUrl: 'http://127.0.0.1:9/.well-known/openid-configuration',
      clientId: 'client',
      clientSecret: 'client-secret',
    })
    expectReply(world, created, created.status)
    expect(created.status).toBeLessThan(300)
    const listed = expectReply(world, await world.admin.get('/api/sso'), 200).json()
    const { id } = listed.find((item: { name: string }) => item.name === 'Corporate')
    const publicConfig = expectReply(world, await world.anonymous.get('/api/auth/login'), 200)
    expect(publicConfig.text).not.toContain('client-secret')
    expectReply(world, await world.admin.get(`/api/sso/${id}`), 200)
    const updated = await world.admin.patch(`/api/sso/${id}`, { description: 'Changed' })
    expectReply(world, updated, 204)
    expectReply(world, await world.admin.delete(`/api/sso/${id}`), 204)
    expectReply(world, await world.admin.get(`/api/sso/${id}`), 404)
  })

  it('rejects unusable SAML metadata', async () => {
    const connection = { name: 'Broken', description: '', rawMetadata: '<xml/>' }
    const reply = await world.admin.post('/api/sso/saml', connection)
    expect(reply.status).toBeGreaterThanOrEqual(400)
    expectReply(world, reply, reply.status)
  })
})
