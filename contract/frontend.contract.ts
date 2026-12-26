import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { temporaryRoot } from './harness/paths'
import { expectReply, useWorld } from './harness/world'

// The server reads the built frontend from `apps/frontend-vite/dist` under its
// working directory. This one stands in for it.
const directory = mkdtempSync(path.join(temporaryRoot, 'logicle-contract-frontend-'))
const dist = path.join(directory, 'apps/frontend-vite/dist')
const brand = path.join(directory, 'brand')
mkdirSync(path.join(dist, 'assets'), { recursive: true })
mkdirSync(brand)
const write = (name: string, content: string) => writeFileSync(path.join(dist, name), content)
write(
  'index.html',
  '<!doctype html><html><head><title>App</title><link rel="icon" href="/x.ico" /></head>' +
    '<body><div id="root"></div></body></html>'
)
write('assets/app-1a2b.js', 'console.log("app")')
write('assets/logo.png', 'png')
write('robots.txt', 'User-agent: *')
write('openapi.yaml', 'openapi: 3.0.0')
write('private.txt', 'not listed as public')
writeFileSync(path.join(brand, 'theme.css'), ':root { --brand: red } </style><script>')
afterAll(() => rmSync(directory, { recursive: true, force: true }))

const world = useWorld(
  { API_ONLY: 'false', APP_DISPLAY_NAME: 'Acme <AI>', PROVISION_BRAND_PATH: brand },
  {},
  directory
)

describe('pages', () => {
  it('ask an unknown visitor to log in', async () => {
    for (const page of ['/', '/chat', '/admin/users?tab=all&q=a b', '/private.txt']) {
      expectReply(world, await world.anonymous.get(page), 307)
    }
  })

  it('are shown to an unknown visitor only for login and sign-up', async () => {
    const page = await world.anonymous.get('/auth/login')
    // The environment has its own golden file. Here only the document around it matters.
    const text = page.text.replace(/("application\/json">).*?(<\/script>)/g, '$1...$2')
    expectReply(world, { ...page, text }, 200)
    expect((await world.anonymous.get('/auth/join')).status).toBe(200)
  })

  it('are one document for a user, whatever the address', async () => {
    const pages = ['/chat', '/chat/some-id', '/admin/users', '/private.txt']
    const replies = await Promise.all(pages.map((page) => world.alice.get(page)))
    for (const reply of replies) {
      expect(reply.status).toBe(200)
      expect(reply.text).toBe(replies[0].text)
      expect(reply.text).not.toContain('not listed as public')
    }
    expectReply(world, await world.alice.get('/auth/login'), 307)
  })

  it('carry the environment and the brand, safely quoted', async () => {
    const { text } = await world.alice.get('/chat')
    const scripts = [...text.matchAll(/<script id="([^"]+)" type="application\/json">(.*?)<\/script>/g)]
    const environment = (await world.alice.get('/api/environment')).json()
    expect(scripts.map(([, id]) => id)).toMatchSnapshot()
    expect(JSON.parse(scripts[0][2])).toEqual(environment)
    expect(text).toContain('<title>Acme &lt;AI&gt;</title>')
    expect(text).not.toContain('</style><script>')
  })
})

describe('assets', () => {
  it('are public and cached', async () => {
    const names = ['/assets/app-1a2b.js', '/assets/logo.png', '/robots.txt', '/openapi.yaml']
    for (const name of names) expectReply(world, await world.anonymous.get(name), 200)
    const plain = await world.anonymous.get('/assets/app-1a2b.js', {
      headers: { 'accept-encoding': 'identity' },
    })
    expect(plain.headers.get('content-encoding')).toBeNull()
    expect(plain.text).toBe('console.log("app")')
  })

  it('do not lead anywhere else', async () => {
    const names = ['/assets/', '/assets/missing.js', '/assets/%2e%2e/private.txt', '/favicon.ico']
    for (const name of names) {
      const reply = await world.anonymous.get(name)
      expect(reply.text).not.toContain('not listed')
      expect({ name, status: reply.status }).toMatchSnapshot()
    }
  })
})

it('an unknown API address is not a page', async () => {
  expectReply(world, await world.anonymous.get('/api/nothing-here'), 404)
})
