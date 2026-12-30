import { describe, expect, it } from 'vitest'
import { contentDispositionFor } from '@/backend/lib/files/contentDisposition'

describe('contentDispositionFor', () => {
  it.each([
    ['text/plain', 'note.txt', 'attachment; filename="note.txt"'],
    ['image/png', 'dot.png', 'inline; filename="dot.png"'],
    ['image/svg+xml', 'dot.svg', 'attachment; filename="dot.svg"'],
    ['text/plain', 'è già.txt', 'attachment; filename="è già.txt"'],
    ['text/plain', 'a"b\\c\r\nd\u0001.txt', 'attachment; filename="a_b_c__d_.txt"'],
    [
      'text/plain',
      'Offerta — è.txt',
      `attachment; filename="Offerta _ è.txt"; filename*=UTF-8''Offerta%20%E2%80%94%20%C3%A8.txt`,
    ],
    [
      'text/plain',
      "💡'(1)*.txt",
      `attachment; filename="_'(1)*.txt"; filename*=UTF-8''%F0%9F%92%A1%27%281%29%2A.txt`,
    ],
    ['text/plain', 'cut\ud83d.txt', 'attachment; filename="cut_.txt"'],
  ])('names a %s called %j', (type, name, expected) => {
    expect(contentDispositionFor(type, name)).toBe(expected)
    expect(() => new Headers({ 'content-disposition': expected })).not.toThrow()
  })
})
