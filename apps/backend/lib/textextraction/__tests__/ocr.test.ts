import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { FileDbRow } from '@/backend/models/file'
import { storage } from '@/lib/storage'
import { ocrExtractor } from '../ocr'
import { extractedTextCache } from '../text-cache'

const { execFile } = vi.hoisted(() => ({ execFile: vi.fn() }))

vi.mock('node:child_process', () => ({
  execFile: Object.assign(() => {}, { [Symbol.for('nodejs.util.promisify.custom')]: execFile }),
}))

vi.mock('node:fs/promises', () => ({
  mkdtemp: vi.fn(async () => '/tmp/mock-ocr'),
  readdir: vi.fn(async () => ['page-1.png']),
  rm: vi.fn(async () => {}),
  writeFile: vi.fn(async () => {}),
}))

vi.mock('@/lib/storage', () => ({ storage: { readBuffer: vi.fn() } }))
vi.mock('@/lib/logging', () => ({ logger: { warn: vi.fn() } }))

const file = (id: string): FileDbRow => ({
  id,
  path: `files/${id}`,
  type: 'application/pdf',
  name: `${id}.pdf`,
  origin: 'uploaded',
  ownerType: 'USER',
  ownerId: 'owner',
  createdAt: '2026-12-10',
  encryption: null,
})

const text = '[OCR page 1]\nRecognized text'
const extract = (id: string) => ocrExtractor.extractFromFile(file(id), undefined)

describe('PDF OCR job sharing', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    extractedTextCache.clear()
    vi.mocked(storage.readBuffer).mockResolvedValue(Buffer.from('same PDF bytes'))
    execFile.mockImplementation(async (_command, args: string[]) => ({
      stdout: args.includes('--psm') ? 'Recognized text' : 'Pages: 1',
    }))
  })

  test('runs one OCR job for overlapping requests with identical bytes and reuses the result', async () => {
    await expect(Promise.all([extract('first'), extract('second')])).resolves.toEqual([text, text])
    expect(execFile).toHaveBeenCalledTimes(3)

    await expect(extract('third')).resolves.toBe(text)
    expect(execFile).toHaveBeenCalledTimes(3)
  })

  test('runs independent jobs for different PDF contents', async () => {
    vi.mocked(storage.readBuffer).mockResolvedValueOnce(Buffer.from('different PDF bytes'))

    await expect(Promise.all([extract('first'), extract('second')])).resolves.toEqual([text, text])
    expect(execFile).toHaveBeenCalledTimes(6)
  })

  test('lets all waiters observe a failure and allows a later retry', async () => {
    execFile.mockRejectedValueOnce(new Error('renderer unavailable'))

    await expect(Promise.all([extract('first'), extract('second')])).resolves.toEqual([
      undefined,
      undefined,
    ])
    expect(execFile).toHaveBeenCalledTimes(1)

    await expect(extract('first')).resolves.toBe(text)
    expect(execFile).toHaveBeenCalledTimes(4)
  })
})
