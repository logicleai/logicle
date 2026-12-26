import { mkdtempSync, rmSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Client } from './harness/client'
import { eventually, PNG_DATA_URI, publishAssistant, uploadFile } from './harness/fixtures'
import { callTool, callTools, isModelRequest, obedientModel, openAiText } from './harness/model'
import { installFakeOcr } from './harness/ocr'
import { temporaryRoot } from './harness/paths'
import { describeUpstream, startUpstream, type UpstreamRequest } from './harness/upstream'
import { expectReply, expectRows, useWorld } from './harness/world'

const isIndexing = (request: UpstreamRequest) => isModelRequest(request) && !request.body.stream

/** What the model answers while documents are being indexed. */
let index: (request: UpstreamRequest) => string
const upstream = await startUpstream((request) =>
  isIndexing(request) ? openAiText(index(request)) : obedientModel(request)
)
const programs = mkdtempSync(path.join(temporaryRoot, 'logicle-contract-ocr-'))
afterAll(async () => {
  await upstream.close()
  rmSync(programs, { recursive: true, force: true })
})

const world = useWorld({
  OPENAI_BASE_URL: `${upstream.origin}/openai/v1`,
  KNOWLEDGE_BOX_POLL_INTERVAL_SECONDS: '1',
  ...installFakeOcr(programs),
})

let backendId: string

beforeAll(async () => {
  world.normalizer.alias(upstream.origin, 'upstream')
  const reply = await world.admin.post('/api/backends', {
    providerType: 'openai',
    name: 'OpenAI',
    apiKey: 'openai-key',
  })
  if (reply.status !== 201) throw new Error(reply.text)
  backendId = reply.json().id
})

beforeEach(() => {
  index = () => 'N/A'
  upstream.requests.length = 0
})

interface Document {
  name: string
  type?: string
  content: string | Uint8Array
}

const MANUAL: Document = {
  name: 'manual.md',
  content: [
    'Before any heading: the pump is called Fontana.',
    '# Pump',
    'General notes about the pump.',
    '## Maintenance',
    'Grease the bearing every 500 hours.',
    'Replace the gasket every winter.',
    '### Tools',
    'Use a 13 mm wrench.',
    '## Warranty',
    'The warranty lasts 24 months. È esclusa la guarnizione.',
  ].join('\r\n\r\n'),
}

const CATALOG: Document = {
  name: 'Catalog.txt',
  type: 'text/plain',
  content: 'Spare gasket: code G-77, price 12 euro.\n\nSpare bearing: code B-13, price 40 euro.',
}

const attach = async (owner: Client, { name, type = 'text/markdown', content }: Document) => {
  const id = await uploadFile(owner, name, type, content)
  world.normalizer.alias(id, `file ${name}`)
  return { id, name, type, size: Buffer.byteLength(content) }
}

const boxStatus = async (boxId: string) =>
  (await world.admin.get(`/api/tools/${boxId}/knowledge-box`)).json().documents as {
    fileId: string
    status: string
  }[]

/** The documents are listed in no defined order. */
const describeStatus = async (boxId: string) => {
  const documents = world.normalizer.value(await boxStatus(boxId)) as { fileId: string }[]
  return documents.sort((a, b) => (a.fileId < b.fileId ? -1 : 1))
}

const settled = (boxId: string) =>
  eventually(async () => {
    const documents = await boxStatus(boxId)
    const busy = documents.some(({ status }) => status === 'pending' || status === 'running')
    return busy ? undefined : documents
  })

const createBox = async (documents: Document[], options: Record<string, unknown> = {}) => {
  const files: Awaited<ReturnType<typeof attach>>[] = []
  for (const document of documents) files.push(await attach(world.admin, document))
  const configuration = { files, ...options }
  const reply = await world.admin.post('/api/tools', {
    type: 'knowledge_box',
    name: 'Box',
    description: 'Documents',
    configuration,
    tags: [],
    icon: null,
    sharing: { type: 'public' },
    promptFragment: 'Look here first.',
  })
  if (reply.status !== 201) throw new Error(reply.text)
  const { id } = reply.json()
  await settled(id)
  return { id: id as string, files, configuration }
}

const assistantWith = (boxId: string) =>
  publishAssistant(world.alice, backendId, { name: 'Box', model: 'gpt-4o', tools: [boxId] })

const search = (query: string, fileIds?: string[]) => ({
  call: '__search',
  args: { query, ...(fileIds ? { fileIds } : {}) },
})

const expectBoxRows = async (boxId: string) => {
  const document = `select d.*, f.name as file from "KnowledgeBoxDocument" d
    join "File" f on f.id = d."fileId" where d."boxId" = ? order by f.name`
  const chunks = `select f.name as file, c.seq, c.heading, c.text from "KnowledgeChunk" c
    join "File" f on f.id = c."fileId" where c."boxId" = ? order by f.name, c.seq`
  const answers = `select f.name as file, p."questionId", p.answer from "KnowledgeProjection" p
    join "File" f on f.id = p."fileId" where p."boxId" = ? order by f.name, p."questionId"`
  await expectRows(world, document, boxId)
  await expectRows(world, chunks, boxId)
  await expectRows(world, answers, boxId)
}

const indexingRequests = async () => {
  const requests = await describeUpstream(upstream.requests.filter(isIndexing), world.normalizer)
  // Documents queued in the same instant are indexed in either order.
  return requests.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1))
}

describe('indexing', () => {
  it('splits documents by section', async () => {
    const { id } = await createBox([MANUAL, CATALOG])
    await expectBoxRows(id)
    expect(upstream.requests).toEqual([])
  })

  it('splits long text with an overlap and long paragraphs by sentence', async () => {
    const sentence = (n: number) => `Sentence number ${n} describes the valve of row ${n}.`
    const range = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, offset) => sentence(from + offset))
    const { id } = await createBox([
      { name: 'paragraphs.md', content: `# Long\n\n${range(0, 60).join('\n\n')}` },
      { name: 'wall.md', content: `# Wall\n\n${range(100, 200).join(' ')}` },
      { name: 'unbroken.md', content: `# Unbroken\n\n${'xyz'.repeat(1700)}` },
      { name: 'words.md', content: `# Words\n\n${'valve '.repeat(900)}` },
    ])
    await expectBoxRows(id)
  })

  it('answers the questions of the administrator about each document', async () => {
    index = ({ body }) => {
      const text = JSON.stringify(body.input)
      if (text.includes('Which codes?')) return text.includes('G-77') ? ' G-77, B-13 ' : 'N/A'
      return text.includes('Fontana') ? 'The Fontana pump' : 'Spare parts'
    }
    const { id } = await createBox([MANUAL, CATALOG], {
      questions: [
        { id: 'topic', title: 'Topic', prompt: 'What is it about?' },
        { id: 'codes', title: 'Codes', prompt: 'Which codes?' },
      ],
    })
    await expectBoxRows(id)
    expect(await indexingRequests()).toMatchSnapshot()
    expect(await describeStatus(id)).toMatchSnapshot()
    const outputs = await callTools(world.alice, upstream.requests, await assistantWith(id), [
      { call: '__list_documents', args: {} },
      { call: '__list_documents', args: { query: 'fontana', limit: 1 } },
    ])
    expect(world.normalizer.value(outputs)).toMatchSnapshot()
  })

  it('reads a large document in parts and merges the answers', async () => {
    index = ({ body }) => {
      const text = JSON.stringify(body.input)
      if (text.includes('Partial answers')) return 'Merged'
      return text.match(/Part (\d) of/)?.[1] === '2' ? 'N/A' : `From ${text.match(/Part \d/)?.[0]}`
    }
    const line = 'The quick brown fox jumps over the lazy dog again.'
    const { id } = await createBox([{ name: 'large.md', content: `${line}\n\n`.repeat(2600) }], {
      questions: [{ id: 'q', title: 'Topic', prompt: 'What is it about?' }],
    })
    const requests = upstream.requests.filter(isIndexing).map(({ body }) => {
      const prompt = body.input.at(-1).content[0].text as string
      return { start: prompt.slice(0, 120), length: prompt.length }
    })
    expect(requests).toMatchSnapshot()
    expect(await describeStatus(id)).toMatchSnapshot()
    const answers = await world.backend.database.query(
      'select answer from "KnowledgeProjection" where "boxId" = ?',
      id
    )
    expect(answers).toEqual([{ answer: 'Merged' }])
  })

  it('describes pictures with a vision model and OCR', async () => {
    index = () => 'A red pump on a bench'
    const png = Buffer.from(PNG_DATA_URI.split(',')[1], 'base64')
    const { id } = await createBox([{ name: 'pump.png', type: 'image/png', content: png }], {
      questions: [{ id: 'q', title: 'Topic', prompt: 'What is it about?' }],
    })
    await expectBoxRows(id)
    // Encoders produce different bytes for the same picture.
    const requests = JSON.stringify(await indexingRequests())
    const picture = /data:image\/jpeg;base64,[\w+/=]+/g
    expect(requests.match(picture)).toHaveLength(1)
    expect(JSON.parse(requests.replace(picture, '<jpeg>'))).toMatchSnapshot()
  })

  it('reports documents without text', async () => {
    const { id } = await createBox([
      { name: 'empty.md', content: '  \n ' },
      { name: 'data.bin', type: 'application/octet-stream', content: new Uint8Array([0, 1, 2]) },
      CATALOG,
    ])
    await expectBoxRows(id)
    const outputs = await callTools(world.alice, upstream.requests, await assistantWith(id), [
      { call: '__list_documents', args: {} },
    ])
    expect(world.normalizer.value(outputs)).toMatchSnapshot()
  })

  it('reports a failure of the model', async () => {
    index = () => {
      throw new Error('out of order')
    }
    const { id } = await createBox([CATALOG], {
      questions: [{ id: 'q', title: 'Topic', prompt: 'What is it about?' }],
    })
    await expectBoxRows(id)

    index = () => 'Spare parts'
    const queued = await world.admin.post(`/api/tools/${id}/knowledge-box`)
    expect(queued.status).toBe(200)
    await settled(id)
    await expectBoxRows(id)
  })
})

describe('changes to a box', () => {
  const questions = [{ id: 'q', title: 'Topic', prompt: 'What is it about?' }]

  it('index again only when a question changes', async () => {
    index = () => 'First answer'
    const { id, configuration } = await createBox([CATALOG], { questions })
    const update = async (patch: Record<string, unknown>) => {
      upstream.requests.length = 0
      const reply = await world.admin.patch(`/api/tools/${id}`, {
        configuration: { ...configuration, ...patch },
      })
      expect(reply.status, reply.text).toBeLessThan(300)
      await settled(id)
      return upstream.requests.filter(isIndexing).length
    }
    index = () => 'Second answer'
    expect(await update({ maxSearchResults: 3 })).toBe(0)
    expect(await update({ questions: [{ ...questions[0], title: 'Subject' }] })).toBe(0)
    expect(await update({ questions: [{ ...questions[0], prompt: 'Which products?' }] })).toBe(1)
    await expectBoxRows(id)
  })

  it('add and remove documents', async () => {
    const { id, files, configuration } = await createBox([CATALOG], { questions })
    const added = await attach(world.admin, MANUAL)
    const replace = async (next: unknown[]) => {
      const reply = await world.admin.patch(`/api/tools/${id}`, {
        configuration: { ...configuration, files: next },
      })
      expect(reply.status, reply.text).toBeLessThan(300)
      await settled(id)
    }
    await replace([...files, added])
    expect((await boxStatus(id)).map(({ status }) => status)).toEqual(['ready', 'ready'])
    await replace([added])
    await expectBoxRows(id)
  })

  it('leave nothing behind when it is deleted', async () => {
    index = () => 'Answer'
    const { id } = await createBox([CATALOG], { questions })
    expect((await world.admin.delete(`/api/tools/${id}`)).status).toBe(204)
    for (const table of ['KnowledgeBoxDocument', 'KnowledgeChunk', 'KnowledgeProjection']) {
      const rows = await world.backend.database.query(
        `select * from "${table}" where "boxId" = ?`,
        id
      )
      expect(rows, table).toEqual([])
    }
  })
})

describe('the knowledge box tool', () => {
  let assistantId: string
  let files: { id: string }[]

  beforeAll(async () => {
    index = () => 'N/A'
    const box = await createBox([MANUAL, CATALOG], { maxSearchResults: 3 })
    files = box.files
    assistantId = await assistantWith(box.id)
  })

  const expectCalls = async (calls: { call: string; args: unknown }[]) => {
    const outputs = await callTools(world.alice, upstream.requests, assistantId, calls)
    expect(world.normalizer.value(outputs)).toMatchSnapshot()
    return outputs as string[]
  }

  it('is described to the model', async () => {
    const run = await callTool(world.alice, upstream.requests, assistantId, '__search', {
      query: 'gasket',
    })
    expect(await describeUpstream(run.modelRequests, world.normalizer)).toMatchSnapshot()
    expect(world.normalizer.value(run.events)).toMatchSnapshot()
  })

  it('ranks passages', async () => {
    const [accented, heading, repeated] = await expectCalls([
      search('È ESCLUSA'),
      search('tools'),
      search('bearing bearing price'),
    ])
    expect(accented).toContain('guarnizione')
    expect(heading).toContain('13 mm')
    expect(repeated).toContain('B-13')
  })

  it('does not repeat passages and limits the searches of a turn', async () => {
    const outputs = await expectCalls([
      search('gasket'),
      search('gasket'),
      search('nothing-like-this'),
      search('bearing'),
      search('wrench'),
    ])
    expect(outputs[4]).toContain('Search budget exhausted')
  })

  it('restricts a search to some documents', async () => {
    await expectCalls([
      search('gasket', [files[1].id]),
      search('bearing', [' catalog.TXT ']),
      search('gasket', ['unknown.txt']),
      search('   '),
    ])
  })

  it('reads ranges of a document', async () => {
    const read = (args: Record<string, unknown>) => ({ call: '__read', args })
    await expectCalls([
      read({ fileId: files[0].id }),
      read({ fileId: 'manual.md', from: 1, to: 2 }),
      read({ fileId: 'manual.md', from: 3, to: 1 }),
      read({ fileId: 'manual.md', from: 90 }),
      read({ fileId: 'unknown.md' }),
    ])
  })

  it('gives a file only after a search', async () => {
    const getFile = { call: '__get_file', args: { fileId: 'Catalog.txt' } }
    await expectCalls([
      getFile,
      search('gasket'),
      getFile,
      { call: '__get_file', args: { fileId: 'unknown.txt' } },
    ])
  })
})

describe('without a model provider', () => {
  const offline = useWorld({ KNOWLEDGE_BOX_POLL_INTERVAL_SECONDS: '1' })

  it('still indexes the text', async () => {
    const id = await uploadFile(offline.admin, 'a.txt', 'text/plain', 'Some text')
    offline.normalizer.alias(id, 'file a.txt')
    const reply = await offline.admin.post('/api/tools', {
      type: 'knowledge_box',
      name: 'Box',
      description: 'Documents',
      configuration: {
        files: [{ id, name: 'a.txt', type: 'text/plain', size: 9 }],
        questions: [{ id: 'q', title: 'Topic', prompt: 'What is it about?' }],
      },
      tags: [],
      icon: null,
      sharing: { type: 'public' },
      promptFragment: '',
    })
    expect(reply.status, reply.text).toBe(201)
    const url = `/api/tools/${reply.json().id}/knowledge-box`
    const status = await eventually(async () => {
      const current = await offline.admin.get(url)
      return current.json().documents[0].status === 'ready' ? current : undefined
    })
    expectReply(offline, status, 200)
  })
})
