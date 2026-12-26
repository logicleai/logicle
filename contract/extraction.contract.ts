import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { publishAssistant, uploadFile, userMessage, createConversation } from './harness/fixtures'
import { isModelRequest, openAiAnswer, openAiText } from './harness/model'
import { installFakeOcr } from './harness/ocr'
import { temporaryRoot } from './harness/paths'
import { startUpstream } from './harness/upstream'
import { useWorld } from './harness/world'

const upstream = await startUpstream(({ body }) =>
  body.stream ? openAiAnswer('Done') : openAiText('Title')
)
const programs = mkdtempSync(path.join(temporaryRoot, 'logicle-contract-ocr-'))
afterAll(async () => {
  await upstream.close()
  rmSync(programs, { recursive: true, force: true })
})

const world = useWorld({
  OPENAI_BASE_URL: `${upstream.origin}/openai/v1`,
  ...installFakeOcr(programs),
})

let backendId: string

beforeAll(async () => {
  const reply = await world.admin.post('/api/backends', {
    providerType: 'openai',
    name: 'OpenAI',
    apiKey: 'openai-key',
  })
  if (reply.status !== 201) throw new Error(reply.text)
  backendId = reply.json().id
})

const sample = (name: string) =>
  readFileSync(new URL(`../apps/backend/scripts/data/${name}`, import.meta.url))

const OFFICE = 'application/vnd.openxmlformats-officedocument'
const WORD = `${OFFICE}.wordprocessingml.document`
const EXCEL = `${OFFICE}.spreadsheetml.sheet`
const POWERPOINT = `${OFFICE}.presentationml.presentation`
const OLD_EXCEL = 'application/vnd.ms-excel'

/** Uploads a document as the knowledge of an assistant: the model reads all its text. */
const readAsKnowledge = async (name: string, type: string, content: Uint8Array | string) => {
  const id = await uploadFile(world.alice, name, type, content)
  world.normalizer.alias(id, `file ${name}`)
  const file = { id, name, type, size: Buffer.byteLength(content) }
  const assistantId = await publishAssistant(world.alice, backendId, {
    name: 'Reader',
    // A model that cannot read any document by itself.
    model: 'o3-mini',
    tokenLimit: 100_000,
    files: [file],
  })
  const conversationId = await createConversation(world.alice, assistantId)
  upstream.requests.length = 0
  const reply = await world.alice.post(
    '/api/chat',
    userMessage(conversationId, randomUUID(), 'Read')
  )
  expect(reply.status, reply.text).toBe(200)
  const request = upstream.requests.find((item) => isModelRequest(item) && item.body.stream)
  return world.normalizer.value(request?.body.input) as unknown[]
}

const expectText = async (name: string, type: string, content: Uint8Array | string) => {
  const input = await readAsKnowledge(name, type, content)
  expect(input).toMatchSnapshot()
  return JSON.stringify(input)
}

const zip = (files: Record<string, string>) => {
  const archive = new JSZip()
  for (const [name, content] of Object.entries(files)) archive.file(name, content)
  return archive.generateAsync({ type: 'uint8array' })
}

/** A PDF with one content stream for each page. */
const pdf = (pages: string[]) => {
  const font = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'
  const kids = pages.map((_, index) => `${4 + index * 2} 0 R`).join(' ')
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`,
    font,
    ...pages.flatMap((content, index) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + index * 2} 0 R >>`,
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    ]),
  ]
  let file = '%PDF-1.4\n'
  const offsets = objects.map((object, index) => {
    const offset = file.length
    file += `${index + 1} 0 obj\n${object}\nendobj\n`
    return `${String(offset).padStart(10, '0')} 00000 n \n`
  })
  const count = objects.length + 1
  const start = file.length
  file += `xref\n0 ${count}\n0000000000 65535 f \n${offsets.join('')}`
  return `${file}trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`
}

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006'
const OFFICE_XML = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const relationships = (entries: [id: string, type: string, target: string][]) =>
  `${XML}<Relationships xmlns="${PACKAGE}/relationships">${entries
    .map(
      ([id, type, target]) =>
        `<Relationship Id="${id}" Type="${OFFICE_XML}/${type}" Target="${target}"/>`
    )
    .join('')}</Relationships>`
const contentTypes = (parts: Record<string, string>) =>
  `${XML}<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${Object.entries(
    parts
  )
    .map(([part, type]) => `<Override PartName="${part}" ContentType="${type}"/>`)
    .join('')}</Types>`

describe('text of documents', () => {
  it.each([
    ['basic-text.pdf', 'application/pdf'],
    ['sample_100kB.docx', WORD],
    ['sample.xlsx', EXCEL],
    ['file_example_XLS_10.xls', OLD_EXCEL],
    ['sample.csv', 'text/csv'],
    ['sample_100kB.doc', 'application/msword'],
  ])('%s', async (name, type) => {
    await expectText(name, type, sample(name))
  })

  it('PDF with columns, a table, accents and several pages', async () => {
    const line = (x: number, y: number, text: string, size = 11) =>
      `BT /F1 ${size} Tf ${x} ${y} Td (${text}) Tj ET`
    const columns = Array.from({ length: 4 }, (_, row) => [
      line(50, 700 - row * 14, `Left line ${row + 1}`),
      line(320, 700 - row * 14, `Right line ${row + 1}`),
    ]).flat()
    const table = [
      ['Name', 'Price', 'Note'],
      ['Pen', '1.50', ''],
      ['Book', '12.00', 'perch\\351 no'],
    ].flatMap((cells, row) =>
      cells.map((cell, column) => line(50 + column * 150, 600 - row * 20, cell))
    )
    const pages = [
      [line(50, 750, 'A title', 20), ...columns, ...table],
      // Drawn from the bottom up, turned by 90 degrees, and split inside a word.
      [
        line(50, 100, 'Footer 2'),
        line(50, 700, 'Second page'),
        'BT /F1 11 Tf 0 1 -1 0 500 300 Tm (Turned) Tj ET',
        'BT /F1 11 Tf 50 650 Td [(Ker) 40 (ned wo) -20 (rd)] TJ ET',
      ],
      [],
    ]
    await expectText('layout.pdf', 'application/pdf', pdf(pages.map((page) => page.join('\n'))))
  })

  it('Word with headings, styles, lists, links and tables', async () => {
    const run = (text: string, style = '') =>
      `<w:r>${style && `<w:rPr>${style}</w:rPr>`}<w:t xml:space="preserve">${text}</w:t></w:r>`
    const paragraph = (content: string, properties = '') =>
      `<w:p>${properties && `<w:pPr>${properties}</w:pPr>`}${content}</w:p>`
    const item = (text: string, list: number, level = 0) =>
      paragraph(
        run(text),
        `<w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="${list}"/></w:numPr>`
      )
    const row = (...cells: string[]) =>
      `<w:tr>${cells.map((cell) => `<w:tc>${paragraph(run(cell))}</w:tc>`).join('')}</w:tr>`
    const level = (index: number, format: string) =>
      `<w:lvl w:ilvl="${index}"><w:numFmt w:val="${format}"/></w:lvl>`
    const namespace = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
    const text = await expectText(
      'rich.docx',
      WORD,
      await zip({
        '[Content_Types].xml': contentTypes({
          '/word/document.xml': `${WORD}.main+xml`,
          '/word/styles.xml': `${OFFICE}.wordprocessingml.styles+xml`,
          '/word/numbering.xml': `${OFFICE}.wordprocessingml.numbering+xml`,
        }),
        '_rels/.rels': relationships([['rId1', 'officeDocument', 'word/document.xml']]),
        'word/_rels/document.xml.rels': relationships([
          ['rId1', 'styles', 'styles.xml'],
          ['rId2', 'numbering', 'numbering.xml'],
          ['rId3', 'hyperlink', 'https://example.com/terms" TargetMode="External'],
        ]),
        'word/styles.xml': `${XML}<w:styles ${namespace}>${[1, 2]
          .map(
            (n) =>
              `<w:style w:type="paragraph" w:styleId="Heading${n}"><w:name w:val="heading ${n}"/></w:style>`
          )
          .join('')}</w:styles>`,
        'word/numbering.xml': `${XML}<w:numbering ${namespace}><w:abstractNum w:abstractNumId="0">${level(0, 'bullet')}${level(1, 'bullet')}</w:abstractNum><w:abstractNum w:abstractNumId="1">${level(0, 'decimal')}</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num></w:numbering>`,
        'word/document.xml': `${XML}<w:document ${namespace} xmlns:r="${OFFICE_XML}"><w:body>${[
          paragraph(run('Contratto è firmato'), '<w:pStyle w:val="Heading1"/>'),
          paragraph(
            `${run('Plain, ')}${run('bold', '<w:b/>')}${run(' and ')}${run('italic', '<w:i/>')}`
          ),
          paragraph(run('Special * characters_ # | &amp; &lt;b&gt;')),
          paragraph(run('Scope'), '<w:pStyle w:val="Heading2"/>'),
          item('First', 1),
          item('Nested', 1, 1),
          item('One', 2),
          item('Two', 2),
          paragraph(`<w:hyperlink r:id="rId3">${run('terms')}</w:hyperlink>`),
          `<w:tbl>${row('Name', 'Price')}${row('Pump', '12 | 13')}</w:tbl>`,
          paragraph(`${run('Line')}<w:r><w:br/></w:r>${run('break')}`),
        ].join('')}</w:body></w:document>`,
      })
    )
    for (const word of ['firmato', 'Nested', 'terms', 'Pump']) expect(text).toContain(word)
  })

  it('Excel with formulas, dates, merged cells, hidden and empty sheets', async () => {
    const book = new ExcelJS.Workbook()
    // The current time would change the size of the compressed file.
    book.created = book.modified = new Date('2026-01-01T00:00:00Z')
    const sheet = book.addWorksheet('Prezzi')
    sheet.addRow(['Name', 'Price', 'Date', 'Ok', 'Note'])
    sheet.addRow(['Pump', 12.5, new Date('2026-03-04T00:00:00Z'), true, 'a | b\nc'])
    sheet.addRow(['Città', -3, new Date('2026-03-04T15:30:00Z'), false, null])
    sheet.getCell('B4').value = { formula: 'SUM(B2:B3)', result: 9.5 }
    sheet.getCell('C4').value = { text: 'site', hyperlink: 'https://example.com/' }
    sheet.getCell('D4').value = { error: '#DIV/0!' } as ExcelJS.CellErrorValue
    sheet.getCell('A6').value = 'Merged'
    sheet.mergeCells('A6:C6')
    sheet.getCell('B7').value = 0.256
    sheet.getCell('B7').numFmt = '0.0%'
    book.addWorksheet('Empty')
    book.addWorksheet('Secret', { state: 'hidden' }).addRow(['hidden value'])
    const bytes = new Uint8Array(await book.xlsx.writeBuffer())
    expect(await expectText('rich.xlsx', EXCEL, bytes)).toContain('Città')
  })

  it('PowerPoint', async () => {
    const drawing = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
    const presentation = 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"'
    const slide = (text: string) =>
      `${XML}<p:sld ${drawing} ${presentation}><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`
    const text = await expectText(
      'deck.pptx',
      POWERPOINT,
      await zip({
        '[Content_Types].xml': contentTypes({
          '/ppt/slides/slide1.xml': `${OFFICE}.presentationml.slide+xml`,
          '/ppt/slides/slide2.xml': `${OFFICE}.presentationml.slide+xml`,
        }),
        '_rels/.rels': relationships([['rId1', 'officeDocument', 'ppt/presentation.xml']]),
        'ppt/presentation.xml': `${XML}<p:presentation ${presentation}/>`,
        'ppt/slides/slide1.xml': slide('Hello è'),
        'ppt/slides/slide2.xml': slide('World'),
      })
    )
    expect(text).toContain('Hello è')
    expect(text).toContain('World')
  })

  it.each([
    ['data.json', 'application/json', '{"a": [1, 2]}'],
    ['notes.md', 'text/markdown', '\uFEFF# Title\r\n\r\nPerché no'],
    ['page.html', 'text/html', '<h1>Title</h1><script>x()</script>'],
    ['latin1.txt', 'text/plain', new Uint8Array([0x63, 0x69, 0x74, 0x74, 0xe0])],
    ['code.xyz', 'application/x-unknown', 'plain text of an unknown type'],
    ['empty.txt', 'text/plain', ''],
    ['blob.bin', 'application/octet-stream', new Uint8Array([0, 1, 2, 255, 0, 7])],
  ])('%s', async (name, type, content) => {
    await expectText(name, type, content)
  })

  it.each([
    ['broken.pdf', 'application/pdf'],
    ['broken.docx', WORD],
    ['broken.xlsx', EXCEL],
    ['broken.pptx', POWERPOINT],
  ])('%s, which is not what it claims', async (name, type) => {
    await expectText(name, type, 'this is not a document')
  })
})

it('reads the same bytes as the type of each file says', async () => {
  const table = '"Name","Price"\n"Pump","$1,200"\n'
  const plain = await expectText('table.txt', 'text/plain', table)
  const excel = await expectText('table.xls', OLD_EXCEL, table)
  expect(plain).toContain('\\"Pump\\"')
  expect(excel).not.toContain('\\"Pump\\"')
})

/** A PDF whose only page has no text, like a scan. */
const scannedPdf = (note: string) => {
  const objects = [
    '<</Type/Catalog/Pages 2 0 R>>',
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>',
    `<</Title(${note})>>`,
  ]
  let body = '%PDF-1.4\n'
  const offsets = objects.map((object, index) => {
    const offset = body.length
    body += `${index + 1} 0 obj\n${object}\nendobj\n`
    return String(offset).padStart(10, '0')
  })
  const table = offsets.map((offset) => `${offset} 00000 n \n`).join('')
  return `${body}xref\n0 5\n0000000000 65535 f \n${table}trailer\n<</Size 5/Root 1 0 R/Info 4 0 R>>\nstartxref\n${body.length}\n%%EOF\n`
}

describe('text of scans', () => {
  it('is recognized page by page and remembered', async () => {
    const stored = async () =>
      (await world.backend.database.query('select * from "PdfOcrResult"')).length
    const before = await stored()
    const text = await expectText('scan.pdf', 'application/pdf', scannedPdf('first'))
    expect(text).toContain('[OCR page 2]')
    expect(await stored()).toBe(before + 1)
    // The same bytes under another name do not need another recognition.
    await readAsKnowledge('copy.pdf', 'application/pdf', scannedPdf('first'))
    expect(await stored()).toBe(before + 1)
  })

  it('is recognized in pictures', async () => {
    await expectText('photo.tiff', 'image/tiff', new Uint8Array([73, 73, 42, 0, 8, 0, 0, 0]))
    await expectText('blank.tiff', 'image/tiff', 'BLANK')
  })
})
