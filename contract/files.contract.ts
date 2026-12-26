import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { eventually, PNG_DATA_URI, uploadFile } from './harness/fixtures'
import { expectReply, expectRows, useWorld } from './harness/world'

const sample = (name: string) =>
  readFileSync(new URL(`../apps/backend/scripts/data/${name}`, import.meta.url))

describe.each([
  ['plain', {}],
  [
    'encrypted',
    { FILE_STORAGE_ENCRYPTION_ENABLE: '1', FILE_STORAGE_ENCRYPTION_KEY: 'contract-file-key' },
  ],
])('files in %s storage', (_name, env: Record<string, string>) => {
  const world = useWorld(env)

  it('round-trip byte for byte', async () => {
    // Crosses several encryption chunks and is not a multiple of any block size.
    const content = Uint8Array.from({ length: 300_001 }, (_unused, index) => (index * 31) % 251)
    const id = await uploadFile(world.alice, 'data.bin', 'application/octet-stream', content)
    const reply = await world.alice.get(`/api/files/${id}/content`)
    expect(reply.status).toBe(200)
    expect(Buffer.from(reply.bytes).equals(Buffer.from(content))).toBe(true)

    for (const [range, from, to] of [
      ['bytes=0-0', 0, 1],
      ['bytes=65530-65550', 65530, 65551],
      ['bytes=300000-', 300_000, 300_001],
      ['bytes=-5', 299_996, 300_001],
    ] as const) {
      const part = await world.alice.get(`/api/files/${id}/content`, { headers: { range } })
      expect(part.status, range).toBe(206)
      expect(Buffer.from(part.bytes).equals(Buffer.from(content.slice(from, to))), range).toBe(true)
    }
    const beyond = { headers: { range: 'bytes=400000-' } }
    const outside = await world.alice.get(`/api/files/${id}/content`, beyond)
    expectReply(world, outside, outside.status)
  })

  it('are described and kept private', async () => {
    const id = await uploadFile(world.alice, 'è un file.txt', 'text/plain', 'hello world')
    expectReply(world, await world.alice.get(`/api/files/${id}`), 200)
    expectReply(world, await world.alice.get(`/api/files/${id}/content`), 200)
    const partial = { headers: { range: 'bytes=0-4' } }
    expectReply(world, await world.alice.get(`/api/files/${id}/content`, partial), 206)
    for (const suffix of ['', '/content', '/analysis']) {
      const reply = await world.bob.get(`/api/files/${id}${suffix}`)
      expect(reply.status, suffix).toBeGreaterThanOrEqual(400)
      expectReply(world, reply, reply.status)
    }
    const overwrite = { body: 'hacked', headers: { 'content-type': 'text/plain' } }
    const refused = await world.bob.request('PUT', `/api/files/${id}/content`, overwrite)
    expect(refused.status).toBeGreaterThanOrEqual(400)
    expect((await world.alice.get(`/api/files/${id}/content`)).text).toBe('hello world')
  })

  it('share storage between identical uploads', async () => {
    await uploadFile(world.alice, 'one.txt', 'text/plain', 'same content')
    await uploadFile(world.bob, 'two.txt', 'text/plain', 'same content')
    await expectRows(
      world,
      `select f.name, b.size, b."contentHash", b.encryption from "File" f
       join "FileBlob" b on b.id = f."fileBlobId" where f.name in ('one.txt', 'two.txt')
       order by f.name`
    )
  })

  it('are analysed after upload', async () => {
    const bytes = sample('basic-text.pdf')
    const id = await uploadFile(world.alice, 'basic.pdf', 'application/pdf', bytes)
    const analysis = await eventually(async () => {
      const reply = await world.alice.get(`/api/files/${id}/analysis`)
      const pending = ['pending', 'running'].includes(reply.json()?.status)
      return reply.status === 200 && !pending ? reply : undefined
    })
    expectReply(world, analysis, 200)
  })

  it('list images', async () => {
    const png = Buffer.from(PNG_DATA_URI.split(',')[1], 'base64')
    await uploadFile(world.alice, 'dot.png', 'image/png', png)
    expectReply(world, await world.alice.get('/api/files/images'), 200)
    expectReply(world, await world.bob.get('/api/files/images'), 200)
  })
})
