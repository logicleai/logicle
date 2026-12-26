import { error, ok, operation, responseSpec, errorSpec } from '@/lib/routes'
import { logger } from '@/lib/logging'
import { createTool, getTools } from '@/models/tool'
import { extractSecretsFromConfig } from '@/backend/lib/tools/configSecrets'
import { hideToolSecrets, toolConfigSchema } from '@/backend/lib/tools/configSchema'
import { insertableToolSchema, toolSchema } from '@/types/dto/tool'

export const GET = operation({
  name: 'List tools',
  description: 'Fetch all tools.',
  authentication: 'admin',
  responses: [responseSpec(200, toolSchema.array())] as const,
  implementation: async () => {
    return ok(await Promise.all((await getTools()).map(hideToolSecrets)))
  },
})

export const POST = operation({
  name: 'Create tool',
  description: 'Create a new tool.',
  authentication: 'admin',
  requestBodySchema: insertableToolSchema,
  responses: [responseSpec(201, toolSchema), errorSpec(400), errorSpec(500)] as const,
  implementation: async ({ body, session }) => {
    const schema = await toolConfigSchema(body.type, body.configuration)
    if (schema && !schema.safeParse(body.configuration).success) {
      return error(400, 'Invalid tool configuration')
    }
    const { sanitizedConfig, secrets } = schema
      ? extractSecretsFromConfig(schema, body.configuration)
      : { sanitizedConfig: body.configuration, secrets: [] }
    try {
      const created = await createTool(
        { ...body, configuration: sanitizedConfig },
        session.userId,
        secrets
      )
      return ok(created, 201)
    } catch (e) {
      logger.error('Tool creation failed', e)
      return error(500, 'Creation failed')
    }
  },
})
