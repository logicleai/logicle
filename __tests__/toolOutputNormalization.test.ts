import { beforeEach, describe, expect, test, vi } from 'vitest'
import { createHash } from 'node:crypto'

const materializedByHash = new Map<
  string,
  { id: string; type: string; name: string; size: number }
>()
const materializeCalls: Array<{
  owner: { ownerType: string; ownerId: string }
}> = []

vi.mock('@/backend/lib/files/materialize', () => ({
  materializeFile: vi.fn(
    async (params: {
      content: Buffer
      name: string
      mimeType: string
      owner: { ownerType: string; ownerId: string }
    }) => {
      materializeCalls.push({ owner: params.owner })
      const hash = createHash('sha256').update(params.content).digest('hex')
      const existing = materializedByHash.get(hash)
      if (existing) return existing
      const created = {
        id: `file-${materializedByHash.size + 1}`,
        type: params.mimeType,
        name: params.name,
        size: params.content.byteLength,
      }
      materializedByHash.set(hash, created)
      return created
    }
  ),
}))

import {
  normalizeMcpToolResult,
  saveFile,
} from '@/backend/lib/tools/file-output-normalization'

describe('tool output normalization', () => {
  beforeEach(() => {
    materializedByHash.clear()
    materializeCalls.length = 0
  })

  test('normalizes MCP image/resource file-like outputs into file content items', async () => {
    const pngData = Buffer.from('fake-png').toString('base64')
    const res = await normalizeMcpToolResult(
      {
        content: [
          { type: 'image', data: pngData, mimeType: 'image/png' },
          {
            type: 'resource',
            resource: { blob: pngData, mimeType: 'image/png', name: 'resource.png' },
          },
        ],
      },
      { assistantId: 'a1', userId: 'u1' }
    )

    expect(res.type).toBe('content')
    if (res.type !== 'content') return
    expect(res.value.every((v) => v.type === 'file')).toBe(true)
    expect(res.value).toHaveLength(2)
  })

  test('openapi-like binary payload persists to stable file descriptor', async () => {
    const persisted = await saveFile({
      assistantId: 'a1',
      userId: 'u1',
      content: Buffer.from('binary-openapi'),
      mimeType: 'application/pdf',
      nameHint: 'report.pdf',
      source: 'OpenAPI',
    })
    expect(persisted.type).toBe('file')
    if (persisted.type === 'file') {
      expect(persisted.name).toBe('report.pdf')
      expect(persisted.mimetype).toBe('application/pdf')
    }
  })

  test('file-like tool outputs in a chat are persisted with CHAT ownership', async () => {
    const persisted = await saveFile({
      assistantId: 'a1',
      userId: 'u1',
      conversationId: 'c1',
      rootOwner: { type: 'CHAT', id: 'c1' },
      content: Buffer.from('chat-owned-output'),
      mimeType: 'image/png',
      source: 'MCP',
    })

    expect(persisted.type).toBe('file')
    expect(materializeCalls).toHaveLength(1)
    expect(materializeCalls[0].owner).toEqual({ ownerType: 'CHAT', ownerId: 'c1' })
  })

  test('dedup regression: repeated identical payload resolves to same file id', async () => {
    const content = Buffer.from('same-bytes')
    const first = await saveFile({
      assistantId: 'a1',
      userId: 'u1',
      content,
      mimeType: 'image/png',
      source: 'MCP',
    })
    const second = await saveFile({
      assistantId: 'a1',
      userId: 'u1',
      content,
      mimeType: 'image/png',
      source: 'MCP',
    })
    expect(first.type).toBe('file')
    expect(second.type).toBe('file')
    if (first.type === 'file' && second.type === 'file') {
      expect(first.id).toBe(second.id)
    }
  })

  describe('base64 inside text', () => {
    const params = {
      assistantId: 'a1',
      userId: 'u1',
      conversationId: 'c1',
      rootOwner: { type: 'CHAT' as const, id: 'c1' },
    }
    // Pseudo-random, so that the base64 looks like that of a real document.
    const noise = (length: number, seed = 'seed') => {
      const blocks: Buffer[] = []
      for (let i = 0; i * 32 < length; i++) {
        blocks.push(createHash('sha256').update(`${seed}${i}`).digest())
      }
      return Buffer.concat(blocks).subarray(0, length)
    }
    const pdf = (seed?: string) => Buffer.concat([Buffer.from('%PDF-1.7\n'), noise(20_000, seed)])
    const normalize = async (result: unknown) => {
      const res = await normalizeMcpToolResult(result, params)
      if (res.type !== 'content') throw new Error(`Unexpected ${res.type}`)
      return res.value
    }
    const ofText = (text: string) => normalize({ content: [{ type: 'text', text }] })
    const file = (over: Record<string, unknown>) => expect.objectContaining({ type: 'file', ...over })

    test('a text that is a whole file becomes a file with the usual owner', async () => {
      const encoded = pdf().toString('base64')
      const wrapped = encoded.replace(/.{76}/g, '$&\r\n')
      const urlSafe = pdf().toString('base64url')
      const dataUrl = `data:application/pdf;name=a.pdf;base64,${encoded}`
      for (const text of [encoded, wrapped, urlSafe, dataUrl]) {
        materializeCalls.length = 0
        expect(await ofText(text)).toEqual([
          file({ mimetype: 'application/pdf', size: pdf().length }),
        ])
        expect(materializeCalls).toEqual([{ owner: { ownerType: 'CHAT', ownerId: 'c1' } }])
      }
    })

    test('a file inside JSON takes the name and type beside it, the rest stays exact', async () => {
      const rest = '"id": 12345678901234567890, "ratio": 1.10'
      // Some serializers escape the plus sign and the slash.
      const encoded = pdf().toString('base64').replaceAll('+', '\\u002B').replaceAll('/', '\\/')
      const value = await ofText(
        `{${rest}, "attachment": {"name": "report.pdf", "contentType": "application/pdf", "contentBytes": "${encoded}"}}`
      )
      expect(value).toHaveLength(2)
      expect(value[1]).toEqual(file({ name: 'report.pdf', mimetype: 'application/pdf' }))
      const text = value[0].type === 'text' ? value[0].text : ''
      expect(text).toContain('"id":12345678901234567890,"ratio":1.10')
      expect(text).toContain('"contentBytes":"[')
      expect(text.length).toBeLessThan(300)
    })

    test('a file inside JSON inside JSON, or in the middle of a sentence, is found', async () => {
      const encoded = pdf().toString('base64')
      const nested = JSON.stringify({ result: JSON.stringify({ data: encoded }) })
      for (const text of [nested, `Here it is: ${encoded}. Done.`, `![x](data:image/png;base64,${encoded})`]) {
        const value = await ofText(text)
        expect(value.map((v) => v.type)).toEqual(['text', 'file'])
        expect(JSON.stringify(value)).not.toContain(encoded.slice(100, 200))
      }
    })

    test('a type beside the data is enough when nothing contradicts it', async () => {
      const csv = Buffer.from('city;people\nRome;1\n'.repeat(1000))
      const cases = [
        [{ mimeType: 'text/csv', data: csv.toString('base64') }, 'text/csv'],
        [{ media_type: 'video/x-custom', data: noise(9000).toString('base64') }, 'video/x-custom'],
      ] as const
      for (const [body, mimetype] of cases) {
        expect((await ofText(JSON.stringify(body)))[1]).toEqual(file({ mimetype }))
      }
    })

    test('Office documents are not mistaken for archives', async () => {
      const zip = (entry: string) =>
        Buffer.concat([Buffer.from('PK\x03\x04'), noise(9000), Buffer.from(entry)])
      const xlsx = zip('xl/workbook.xml').toString('base64')
      const sheet = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      expect(await ofText(xlsx)).toEqual([file({ mimetype: sheet })])
      const named = JSON.stringify({ filename: 'plan.ods', data: zip('content.xml').toString('base64') })
      expect((await ofText(named))[1]).toEqual(
        file({ mimetype: 'application/vnd.oasis.opendocument.spreadsheet' })
      )
    })

    test('anything else stays exactly as it was', async () => {
      const jwt = [{ alg: 'HS256' }, { groups: Array(2000).fill('people') }]
        .map((part) => Buffer.from(JSON.stringify(part)).toString('base64url'))
        .concat(noise(32).toString('base64url'))
        .join('.')
      for (const text of [
        'An ordinary sentence, repeated. '.repeat(2000),
        'word '.repeat(5000),
        'ACGT'.repeat(5000),
        createHash('sha256').update('x').digest('hex'),
        Array.from({ length: 500 }, (_, i) => noise(32, `${i}`).toString('hex')).join('\n'),
        noise(9000).toString('hex'),
        jwt,
        JSON.stringify({ token: jwt, contentType: 'application/json' }, null, 2),
        // Valid base64 that is no known file, and nothing says that it is one.
        noise(9000).toString('base64'),
        // An opaque cursor, which the model may have to send back.
        JSON.stringify({ next: Buffer.concat([Buffer.from('1f8b08', 'hex'), noise(9000)]).toString('base64') }),
        // The type is that of the page, not of a sequence of letters inside it.
        JSON.stringify({ mimeType: 'text/plain', sequence: 'ACGT'.repeat(5000) }),
        JSON.stringify({ mimeType: 'application/pdf', sequence: 'ACGT'.repeat(5000) }),
        // Too small to matter, broken, or cut.
        Buffer.from('%PDF-1.7 small').toString('base64'),
        `${pdf().toString('base64').slice(0, 20_001)}`,
      ]) {
        expect(await ofText(text)).toEqual([{ type: 'text', text }])
      }
      expect(materializeCalls).toEqual([])
    })

    test('deep JSON does not fail', async () => {
      const text = `${'['.repeat(5000)}"${'a'.repeat(9000)}"${']'.repeat(5000)}`
      expect(await ofText(text)).toEqual([{ type: 'text', text }])
    })

    test('the text of a resource and an audio are treated in the same way', async () => {
      const value = await normalize({
        content: [
          {
            type: 'resource',
            resource: { uri: 'doc://1', name: 'a.pdf', mimeType: 'application/pdf', text: pdf().toString('base64') },
          },
          { type: 'audio', mimeType: 'audio/x-custom', data: noise(9000).toString('base64') },
        ],
      })
      expect(value.map((v) => v.type)).toEqual(['file', 'text', 'file'])
      expect(value[0]).toEqual(file({ name: 'a.pdf' }))
      expect(value[2]).toEqual(file({ mimetype: 'audio/x-custom' }))
    })

    test('a file repeated in structuredContent is attached once', async () => {
      const data = pdf().toString('base64')
      for (const item of [
        { type: 'text', text: data },
        { type: 'image', mimeType: 'application/pdf', data },
      ]) {
        materializeCalls.length = 0
        const value = await normalize({ content: [item], structuredContent: { result: data } })
        expect(value.map((v) => v.type)).toEqual(['file', 'text'])
        expect(materializeCalls).toHaveLength(1)
      }
    })

    test('the parameters of a declared type are not part of the type of the file', async () => {
      const text = Buffer.from('city;people\nRome;1\n'.repeat(1000)).toString('base64')
      const resource = { uri: 'doc://1', mimeType: 'text/csv; charset=utf-8', text }
      expect(await normalize({ content: [{ type: 'resource', resource }] })).toEqual([
        file({ mimetype: 'text/csv' }),
      ])
    })
  })

  test('structuredContent is left out only when it repeats a text', async () => {
    const structuredContent = { total: 2, items: ['a', { b: null }] }
    const run = (text: string) =>
      normalizeMcpToolResult({ content: [{ type: 'text', text }], structuredContent }, { assistantId: 'a1', userId: 'u1' })
    const reordered = '{ "items": ["a", {"b": null}],\n "total": 2 }'
    expect(await run(reordered)).toEqual({ type: 'content', value: [{ type: 'text', text: reordered }] })
    for (const text of ['2 items', '{"total":2}', '{"total":"2","items":["a",{"b":null}]}']) {
      expect(await run(text)).toEqual({
        type: 'content',
        value: [
          { type: 'text', text },
          { type: 'text', text: JSON.stringify(structuredContent) },
        ],
      })
    }
  })

  test('any mime type is persisted as-is', async () => {
    const persisted = await saveFile({
      assistantId: 'a1',
      userId: 'u1',
      content: Buffer.from('fake'),
      mimeType: 'application/x-msdownload',
      source: 'MCP',
    })
    expect(persisted.type).toBe('file')
    if (persisted.type === 'file') {
      expect(persisted.mimetype).toBe('application/x-msdownload')
    }
  })
})
