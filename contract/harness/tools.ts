import type { Client } from './client'
import { publishAssistant } from './fixtures'
import type { World } from './world'

export const createOpenAiBackend = async (admin: Client) => {
  const backend = { providerType: 'openai', name: 'OpenAI', apiKey: 'openai-key' }
  const reply = await admin.post('/api/backends', backend)
  if (reply.status !== 201) throw new Error(reply.text)
  return reply.json().id as string
}

export const createTool = async (
  admin: Client,
  type: string,
  configuration: Record<string, unknown>,
  name = type
) => {
  const reply = await admin.post('/api/tools', {
    type,
    name,
    description: type,
    configuration,
    tags: [],
    icon: null,
    sharing: { type: 'public' },
    promptFragment: '',
  })
  if (reply.status !== 201) throw new Error(reply.text)
  return reply.json().id as string
}

/** An assistant everybody can use, with the given tools. */
export const assistantWithTools = (
  world: World,
  backendId: string,
  tools: string[],
  overrides: Record<string, unknown> = {}
) => publishAssistant(world.alice, backendId, { name: 'Tools', model: 'gpt-4o', tools, ...overrides })
