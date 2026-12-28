import { JSDOM } from 'jsdom'
import JSZip from 'jszip'
import { beforeAll, expect, it } from 'vitest'
import type { Client } from './harness/client'
import {
  createAssistant,
  createConversation,
  createMockBackend,
  PNG_DATA_URI,
  uploadFile,
} from './harness/fixtures'
import { useWorld } from './harness/world'

const world = useWorld()
let conversationId: string
beforeAll(async () => {
  const { assistantId } = await createAssistant(world.alice, await createMockBackend(world.admin))
  conversationId = await createConversation(world.alice, assistantId)
})

const PNG = Buffer.from(PNG_DATA_URI.split(',')[1], 'base64')
const parse = (xml: string) =>
  new JSDOM(xml, { contentType: 'text/xml' }).window.document.documentElement

const child = (node: Element, name: string) => [...node.children].find((c) => c.tagName === name)
const value = (node: Element | undefined) => node?.getAttribute('w:val') ?? undefined

/** What a reader sees: text, styles, lists, links, tables and pictures. */
const describeWord = async (bytes: Uint8Array) => {
  const archive = await JSZip.loadAsync(bytes)
  const read = async (name: string) => parse((await archive.file(name)?.async('string')) as string)
  const links = Object.fromEntries(
    [...(await read('word/_rels/document.xml.rels')).children].map((relation) => [
      relation.getAttribute('Id'),
      relation.getAttribute('Target'),
    ])
  )

  const runOf = (run: Element, link?: string | null) => {
    const style = child(run, 'w:rPr')
    const marks = [...(style?.children ?? [])]
      .filter(({ tagName }) => /^w:(b|i|strike|color|highlight)$/.test(tagName))
      .filter((mark) => value(mark) !== 'false')
      .map((mark) => [mark.tagName.slice(2), value(mark)].filter(Boolean).join('='))
    const text = [...run.children]
      .map(({ tagName, textContent }) => {
        if (tagName === 'w:t') return textContent
        if (tagName === 'w:br') return '\n'
        return tagName === 'w:drawing' ? '<picture>' : ''
      })
      .join('')
    if (marks.length === 0 && !link) return text
    return { text, ...(marks.length ? { marks } : {}), ...(link ? { link } : {}) }
  }

  const blockOf = (block: Element): unknown => {
    if (block.tagName === 'w:tbl') {
      return {
        table: [...block.children]
          .filter(({ tagName }) => tagName === 'w:tr')
          .map((row) =>
            [...row.children]
              .filter(({ tagName }) => tagName === 'w:tc')
              .map((cell) => blocksOf(cell))
          ),
      }
    }
    const properties = child(block, 'w:pPr')
    const numbering = properties && child(properties, 'w:numPr')
    const runs = [...block.children].flatMap((node): unknown[] => {
      if (node.tagName === 'w:r') return [runOf(node)]
      if (node.tagName === 'm:oMath') return [{ formula: node.textContent }]
      if (node.tagName !== 'w:hyperlink') return []
      const link = links[node.getAttribute('r:id') as string]
      return [...node.children].filter(({ tagName }) => tagName === 'w:r').map((r) => runOf(r, link))
    })
    const style = value(properties && child(properties, 'w:pStyle'))
    return {
      ...(style ? { style } : {}),
      ...(numbering ? { list: `level ${value(child(numbering, 'w:ilvl'))}` } : {}),
      runs,
    }
  }
  const blocksOf = (parent: Element) =>
    [...parent.children].filter(({ tagName }) => /^w:(p|tbl)$/.test(tagName)).map(blockOf)

  const body = child(await read('word/document.xml'), 'w:body') as Element
  const pictures = await Promise.all(
    Object.values(archive.files)
      .filter(({ name, dir }) => name.startsWith('word/media/') && !dir)
      .map((file) => file.async('nodebuffer'))
  )
  return { blocks: blocksOf(body), pictures }
}

const exportAs = async (user: Client, markdown: string) => {
  const url = `/api/conversations/${conversationId}/export/docx`
  const reply = await user.post(url, { markdown })
  expect(reply.status, reply.text).toBe(200)
  return describeWord(reply.bytes)
}

it('text keeps its structure', async () => {
  const { blocks } = await exportAs(
    world.alice,
    [
      '# Title',
      '## Section',
      'Plain, **bold**, *italic*, ~~old~~, `code`, ***both*** and a [link](https://example.com/a).',
      'First line  \nsecond line',
      '- one\n  - nested\n- two\n\n1. first\n2. second\n\n- [x] done\n- [ ] to do',
      '> A quote',
      '| Name | Price |\n| :- | -: |\n| Pen | **1.50** |',
      'Perché 日本語 🎉 <span style="color: red">red</span> <span style="color:#0f0">**green**</span>',
      '---',
    ].join('\n\n')
  )
  expect(blocks).toMatchSnapshot()
})

it('code and formulas keep their content', async () => {
  const { blocks } = await exportAs(
    world.alice,
    '```js\nconst a = 1\n\nconsole.log(a)\n```\n\nInline $a^2$ and\n\n$$\\frac{1}{2}$$\n'
  )
  const text = JSON.stringify(blocks)
  for (const part of ['const', 'console', 'log', '2']) expect(text).toContain(part)
  expect(blocks).toMatchSnapshot()
})

it('code without a known language is text in paragraphs', async () => {
  const markdown = 'Before\n\n```\nfirst\n\nthird\n```\n\n```nonsense\nfourth\n```\n\nAfter'
  const { blocks } = await exportAs(world.alice, markdown)
  const lines = blocks.map((block) => JSON.stringify(block))
  const text = ['Before', 'first', 'third', 'fourth', 'After']
  const positions = text.map((word) => lines.findIndex((line) => line.includes(word)))
  expect(positions).toEqual([...positions].sort((a, b) => a - b))
  expect(positions).not.toContain(-1)
})

it('an integral keeps every letter of its operand', async () => {
  const markdown = '$$\\int_0^1 x \\, dy$$\n\nInline $\\sum_i ab$'
  const url = `/api/conversations/${conversationId}/export/docx`
  const reply = await world.alice.post(url, { markdown })
  const archive = await JSZip.loadAsync(reply.bytes)
  const document = parse((await archive.file('word/document.xml')?.async('string')) as string)
  const formulas = [...document.getElementsByTagName('m:oMath')]
  // Word shows only the text that is in a run.
  const visible = (formula: Element) =>
    [...formula.getElementsByTagName('m:t')].map((node) => node.textContent?.trim()).join('')
  expect(formulas.map(visible)).toEqual(['01xdy', 'iab'])
})

it('pictures and files of the user are included', async () => {
  const picture = await uploadFile(world.alice, 'dot.png', 'image/png', PNG)
  const document = await uploadFile(world.alice, 'data.csv', 'text/csv', 'a,b')
  const { blocks, pictures } = await exportAs(
    world.alice,
    `![dot](/api/files/${picture}/content)\n\n![data](/api/files/${document}/content)\n\n` +
      `![inline](${PNG_DATA_URI})`
  )
  expect(world.normalizer.value(blocks)).toMatchSnapshot()
  expect(pictures.length).toBeGreaterThan(0)
  for (const content of pictures) expect(content.equals(PNG)).toBe(true)
})

it.each([
  ['the picture of another user', async () => `/api/files/${await foreign()}/content`],
  ['a picture on a private address', async () => 'http://127.0.0.1:9/a.png'],
])('%s is not included', async (_name, address) => {
  const url = `/api/conversations/${conversationId}/export/docx`
  const markdown = `Before\n\n![x](${await address()})\n\nAfter`
  const reply = await world.alice.post(url, { markdown })
  const result = reply.status === 200 ? await describeWord(reply.bytes) : { text: reply.text }
  if ('pictures' in result) expect(result.pictures).toEqual([])
  expect(world.normalizer.value({ status: reply.status, ...result })).toMatchSnapshot()
})
it('an unreadable picture does not prevent the export', async () => {
  const broken = await uploadFile(world.alice, 'broken.png', 'image/png', Buffer.from('not a png'))
  const { blocks, pictures } = await exportAs(
    world.alice,
    `Before\n\n![x](/api/files/${broken}/content)\n\n![dot](${PNG_DATA_URI})\n\nAfter`
  )
  expect(pictures).toHaveLength(1)
  for (const text of ['Before', 'After']) expect(JSON.stringify(blocks)).toContain(text)
})
const foreign = () => uploadFile(world.bob, 'private.png', 'image/png', PNG)
