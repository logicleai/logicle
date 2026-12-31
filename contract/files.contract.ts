import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { eventually, PNG_DATA_URI, uploadFile } from './harness/fixtures'
import { startObjectStore } from './harness/objectStore'
import { temporaryRoot } from './harness/paths'
import { expectReply, expectRows, useWorld } from './harness/world'

const sample = (name: string) =>
  readFileSync(new URL(`../apps/backend/scripts/data/${name}`, import.meta.url))

const encryption = { FILE_STORAGE_ENCRYPTION_ENABLE: '1', FILE_STORAGE_ENCRYPTION_KEY: 'file-key' }
const cacheDir = mkdtempSync(path.join(temporaryRoot, 'logicle-contract-cache-'))
const bucket = await startObjectStore('contract-bucket')
const s3 = {
  FILE_STORAGE_LOCATION: 's3://contract-bucket',
  AWS_ENDPOINT_URL: bucket.origin,
  AWS_DEFAULT_REGION: 'eu-west-1',
  AWS_ACCESS_KEY_ID: 'access-key',
  AWS_SECRET_ACCESS_KEY: 'secret-key',
}
// The cases share the bucket, one after the other, each with a new database.
beforeEach(() => bucket.objects.clear())

afterAll(async () => {
  await bucket.close()
  rmSync(cacheDir, { recursive: true, force: true })
})

/** Everything the storage holds, wherever it is. */
const storedObjects = (dataDir: string): Buffer[] => {
  const files = path.join(dataDir, 'files')
  if (!existsSync(files)) return [...bucket.objects.values()]
  return readdirSync(files, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(path.join(entry.parentPath, entry.name)))
}

describe.each([
  ['plain', {}],
  ['encrypted', encryption],
  ['PGP encrypted', { ...encryption, FILE_STORAGE_ENCRYPTION_PROVIDER: 'pgp' }],
  ['S3', s3],
  ['encrypted S3', { ...s3, ...encryption }],
  [
    'disk-cached S3',
    { ...s3, FILE_STORAGE_DISK_CACHE_DIR: cacheDir, FILE_STORAGE_DISK_CACHE_SIZE_MB: '50' },
  ],
  ['memory-cached', { FILE_STORAGE_CACHE_SIZE_MB: '50' }],
])('files in %s storage', (_name, env: Record<string, string>) => {
  const world = useWorld(env)

  it('are encrypted only when configured', async () => {
    const before = storedObjects(world.backend.dataDir).length
    const secret = 'a recognizable sentence that must not be readable'
    const id = await uploadFile(world.alice, 'secret.txt', 'text/plain', secret)
    for (let read = 0; read < 2; read++) {
      expect((await world.alice.get(`/api/files/${id}/content`)).text).toBe(secret)
    }
    const stored = storedObjects(world.backend.dataDir)
    expect(stored).toHaveLength(before + 1)
    const readable = stored.some((content) => content.includes(secret))
    expect(readable).toBe(!env.FILE_STORAGE_ENCRYPTION_ENABLE)
  })

  it('may exceed the size of one upload part', async () => {
    const content = Buffer.alloc(6 * 1024 * 1024 + 7, 'large file ')
    const id = await uploadFile(world.alice, 'large.bin', 'application/octet-stream', content)
    const reply = await world.alice.get(`/api/files/${id}/content`)
    expect(Buffer.from(reply.bytes).equals(content)).toBe(true)
  })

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
      // A PGP stream cannot be read from the middle: the server sends all of it.
      const isWhole = env.FILE_STORAGE_ENCRYPTION_PROVIDER === 'pgp'
      expect(part.status, range).toBe(isWhole ? 200 : 206)
      const expected = Buffer.from(isWhole ? content : content.slice(from, to))
      expect(Buffer.from(part.bytes).equals(expected), range).toBe(true)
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
    const partialReply = await world.alice.get(`/api/files/${id}/content`, partial)
    expectReply(world, partialReply, env.FILE_STORAGE_ENCRYPTION_PROVIDER === 'pgp' ? 200 : 206)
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

  it('keep their own type when their bytes were already stored with another one', async () => {
    const markup = '<p>same bytes, other type</p>'
    await uploadFile(world.bob, 'first.html', 'text/html', markup)
    const id = await uploadFile(world.alice, 'second.txt', 'text/plain', markup)
    expect((await world.alice.get(`/api/files/${id}`)).json().type).toBe('text/plain')
    const content = await world.alice.get(`/api/files/${id}/content`)
    expect(content.headers.get('content-type')).toContain('text/plain')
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

describe('files', () => {
  const world = useWorld()

  it.each([
    ['a dash', 'Offerta — finale.docx'],
    ['an emoji', "l'idea 💡 (1).txt"],
    ['separate accents', 'citta\u0300.txt'],
    ['quotes and lines', 'a "b"\\c\r\nd.txt'],
  ])('are downloaded with %s in the name', async (_name, name) => {
    const id = await uploadFile(world.alice, name, 'text/plain', 'hello world')
    expectReply(world, await world.alice.get(`/api/files/${id}/content`), 200)
    const partial = { headers: { range: 'bytes=0-4' } }
    expectReply(world, await world.alice.get(`/api/files/${id}/content`, partial), 206)
  })

  it('written before files had an owner are described', async () => {
    const id = await uploadFile(world.alice, 'old.txt', 'text/plain', 'an old file')
    const { database } = world.backend
    await database.change(
      'update "File" set "ownerType" = null, "ownerId" = null where id = ?',
      id
    )
    expectReply(world, await world.alice.get(`/api/files/${id}`), 200)
  })
})
