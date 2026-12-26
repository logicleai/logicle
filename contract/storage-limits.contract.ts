import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { Client } from './harness/client'
import { eventually, uploadFile } from './harness/fixtures'
import { temporaryRoot } from './harness/paths'
import { expectReply, useWorld } from './harness/world'

/** The disk cache seen from the disk, and the limits of an upload. */
const cacheOf = (name: string) =>
  mkdtempSync(path.join(temporaryRoot, `logicle-contract-cache-${name}-`))
const cacheDir = cacheOf('encrypted')
const shortCacheDir = cacheOf('short')
afterAll(() => {
  for (const directory of [cacheDir, shortCacheDir]) rmSync(directory, { recursive: true })
})

const MEGABYTE = 1024 * 1024
const cached = useWorld({
  FILE_STORAGE_DISK_CACHE_DIR: cacheDir,
  FILE_STORAGE_DISK_CACHE_SIZE_MB: '1',
  FILE_STORAGE_DISK_CACHE_ENCRYPTION_KEY: 'cache-key',
})
const shortLived = useWorld({
  FILE_STORAGE_DISK_CACHE_DIR: shortCacheDir,
  FILE_STORAGE_DISK_CACHE_SIZE_MB: '1',
  FILE_STORAGE_DISK_CACHE_TTL_SECONDS: '1',
  CHAT_ATTACHMENTS_MAX_SIZE: '1000',
})

const entries = (directory: string) =>
  readdirSync(directory).map((name) => path.join(directory, name))
const read = (user: Client, id: string) => user.get(`/api/files/${id}/content`)

/** What the storage itself holds, without the cache. */
const removeStored = (dataDir: string) => {
  const files = path.join(dataDir, 'files')
  for (const entry of readdirSync(files, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) rmSync(path.join(entry.parentPath, entry.name))
  }
}

describe('the disk cache', () => {
  beforeEach(() => {
    for (const entry of entries(cacheDir)) rmSync(entry)
  })

  it('serves files without the storage, and hides their contents', async () => {
    const secret = 'a recognizable sentence'
    const id = await uploadFile(cached.alice, 'secret.txt', 'text/plain', secret)
    const [entry] = entries(cacheDir)
    expect(readFileSync(entry).includes(secret)).toBe(false)
    expect(statSync(entry).mode & 0o777).toBe(0o600)
    removeStored(cached.backend.dataDir)
    expect((await read(cached.alice, id)).text).toBe(secret)
  })

  it('goes back to the storage when an entry is damaged', async () => {
    const id = await uploadFile(cached.alice, 'damaged.txt', 'text/plain', 'intact')
    const [entry] = entries(cacheDir)
    const intact = readFileSync(entry)
    const lastByteChanged = Buffer.from(intact)
    lastByteChanged[intact.length - 1] ^= 1
    const damages = [
      lastByteChanged,
      intact.subarray(0, 30),
      Buffer.from('something else entirely'),
      Buffer.alloc(0),
    ]
    for (const content of damages) {
      writeFileSync(entry, content)
      expect((await read(cached.alice, id)).text).toBe('intact')
      // The entry is written again, maybe just after the answer.
      await eventually(async () => entries(cacheDir).includes(entry) || undefined)
      expect(readFileSync(entry).length).toBe(intact.length)
    }
  })

  it('stays below its size', async () => {
    const half = (fill: string) => Buffer.alloc(0.4 * MEGABYTE, fill)
    for (const fill of 'abcd') {
      await uploadFile(cached.alice, `${fill}.bin`, 'application/octet-stream', half(fill))
    }
    expect(entries(cacheDir)).toHaveLength(2)
    // What does not fit is never cached.
    const large = Buffer.alloc(1.5 * MEGABYTE, 'large')
    const id = await uploadFile(cached.alice, 'large.bin', 'application/octet-stream', large)
    expect(entries(cacheDir)).toHaveLength(2)
    expect(Buffer.from((await read(cached.alice, id)).bytes).equals(large)).toBe(true)
    expect(entries(cacheDir)).toHaveLength(2)
  })

  it('reads old entries again', async () => {
    const id = await uploadFile(shortLived.alice, 'old.txt', 'text/plain', 'short-lived')
    const [entry] = entries(shortCacheDir)
    const { ino } = statSync(entry)
    expect((await read(shortLived.alice, id)).text).toBe('short-lived')
    expect(statSync(entry).ino).toBe(ino)
    await new Promise((resolve) => setTimeout(resolve, 1_100))
    expect((await read(shortLived.alice, id)).text).toBe('short-lived')
    // The entry is replaced, maybe just after the answer.
    await eventually(async () => {
      const replaced = existsSync(entry) && statSync(entry).ino !== ino
      return replaced || undefined
    })
  })
})

describe('an upload', () => {
  const begin = async (size: number) => {
    const file = { name: 'upload.bin', type: 'application/octet-stream', size }
    return (await shortLived.alice.post('/api/files', file)).json().id as string
  }
  const send = (id: string, body?: BodyInit) =>
    shortLived.alice.request('PUT', `/api/files/${id}/content`, {
      ...(body === undefined ? {} : { body }),
      headers: { 'content-type': 'application/octet-stream' },
    })

  it('may not exceed the maximum size, declared or not', async () => {
    const id = await begin(1_001)
    expectReply(shortLived, await send(id, 'x'.repeat(1_001)), 400)
    // Without a declared length, the size is known only while it arrives.
    const stream = new ReadableStream({
      start(controller) {
        for (let part = 0; part < 3; part++) controller.enqueue(Buffer.alloc(500, 'y'))
        controller.close()
      },
    })
    expectReply(shortLived, await send(id, stream), 500)
    // A refused upload can be tried again.
    expect((await send(id, 'z'.repeat(1_000))).status).toBe(204)
    expect((await read(shortLived.alice, id)).text).toBe('z'.repeat(1_000))
  })

  it('happens once', async () => {
    const id = await begin(3)
    expect((await send(id, 'one')).status).toBe(204)
    expectReply(shortLived, await send(id, 'two'), 400)
    expect((await read(shortLived.alice, id)).text).toBe('one')
    expectReply(shortLived, await send('missing', 'one'), 404)
  })

  it('may be empty', async () => {
    const id = await begin(0)
    const reply = await send(id)
    expectReply(shortLived, reply, reply.status)
  })
})
