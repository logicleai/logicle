import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { uploadFile } from './harness/fixtures'
import { callTool, isModelRequest, obedientModel, openAiText } from './harness/model'
import { assistantWithTools, createOpenAiBackend } from './harness/tools'
import { startUpstream } from './harness/upstream'
import { useWorld } from './harness/world'

/** Installations where the model asks for the files of an assistant instead of receiving them. */
const PDF = readFileSync(new URL('../apps/backend/scripts/data/basic-text.pdf', import.meta.url))
const upstream = await startUpstream((request) =>
  isModelRequest(request) && request.body.stream ? obedientModel(request) : openAiText('Title')
)
afterAll(() => upstream.close())

const environment = {
  OPENAI_BASE_URL: `${upstream.origin}/openai/v1`,
  KNOWLEDGE_SEND_IN_PROMPT: '0',
}
const asText = useWorld(environment)
const asFiles = useWorld({
  ...environment,
  KNOWLEDGE_ALWAYS_CONVERT: '0',
  // The conversation with the model is also written to the log, and must still arrive intact.
  DUMP_LLM_CONVERSATION: '1',
})

describe.each([
  ['text', asText],
  ['files', asFiles],
])('knowledge given on request as %s', (kind, world) => {
  let assistantId: string
  const ids: Record<string, string> = {}

  beforeAll(async () => {
    const backendId = await createOpenAiBackend(world.admin)
    const contents = {
      'basic.pdf': ['application/pdf', PDF],
      'note.txt': ['text/plain', 'the note of the assistant'],
      'empty.bin': ['application/octet-stream', Buffer.from([0, 255, 0, 254])],
    } as const
    const files: Record<string, unknown>[] = []
    for (const [name, [type, content]] of Object.entries(contents)) {
      ids[name] = await uploadFile(world.alice, name, type, content)
      files.push({ id: ids[name], name, type, size: content.length })
    }
    ids.foreign = await uploadFile(world.bob, 'bob.txt', 'text/plain', 'the secret of Bob')
    ids.unknown = 'unknown'
    assistantId = await assistantWithTools(world, backendId, [], { files })
  })

  it.each(['basic.pdf', 'note.txt', 'empty.bin', 'foreign', 'unknown'])('%s', async (name) => {
    for (const [file, id] of Object.entries(ids)) world.normalizer.alias(id, file)
    const args = { id: ids[name] }
    const run = await callTool(world.alice, upstream.requests, assistantId, 'GetFile', args)
    const sent = JSON.stringify(run.modelRequests.map(({ body }) => body))
    expect(sent).not.toContain('the secret of Bob')
    // Nothing is given before the model asks for it.
    expect(JSON.stringify(run.modelRequests[0].body)).not.toContain('the note of the assistant')
    const output = JSON.stringify(run.output).replaceAll(PDF.toString('base64'), `<${kind} pdf>`)
    expect(world.normalizer.value(JSON.parse(output))).toMatchSnapshot()
    expect(world.normalizer.value(run.events)).toMatchSnapshot()
  })
})
