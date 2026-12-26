import { z } from 'zod'
import { OpenApiInterface } from '@/lib/tools/schemas'
import { buildOpenApiConfigSchema } from '@/backend/lib/tools/openapi/utils'
import { toolSchemaRegistry } from '@/lib/tools/registry'
import { maskSecretsInConfig } from './configSecrets'
import type * as dto from '@/types/dto'

const getSpecValue = (config: unknown): string | undefined => {
  if (!config) return undefined
  if (typeof config === 'string') {
    try {
      const parsed = JSON.parse(config) as { spec?: unknown }
      return typeof parsed?.spec === 'string' ? parsed.spec : undefined
    } catch {
      return undefined
    }
  }
  if (typeof config === 'object') {
    const spec = (config as { spec?: unknown }).spec
    return typeof spec === 'string' ? spec : undefined
  }
  return undefined
}

export const toolConfigSchema = async (
  type: string,
  config?: unknown,
  fallbackConfig?: unknown
): Promise<z.ZodType<Record<string, unknown>> | null> => {
  if (type === OpenApiInterface.toolName) {
    const spec = getSpecValue(config) ?? getSpecValue(fallbackConfig)
    return await buildOpenApiConfigSchema(spec)
  }
  return toolSchemaRegistry[type]?.schema ?? null
}

/** The tool as shown to an administrator, without secrets that are still in its configuration. */
export const hideToolSecrets = async (tool: dto.Tool): Promise<dto.Tool> => {
  const schema = await toolConfigSchema(tool.type, tool.configuration)
  if (!schema) return tool
  return { ...tool, configuration: maskSecretsInConfig(schema, tool.configuration) }
}
