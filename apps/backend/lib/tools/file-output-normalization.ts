import { resolveFileOwner } from '@/backend/lib/tools/ownership'
import { logger } from '@/lib/logging'
import type { ToolInvokeParams } from '@/lib/chat/tools'
import * as dto from '@/types/dto'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { extension as mimeExtension } from 'mime-types'
import { JSONValue } from 'ai'
import { type FileHint, replaceBase64Files } from './base64-files'

interface PersistFileLikeParams
  extends Pick<ToolInvokeParams, 'rootOwner' | 'conversationId' | 'userId' | 'assistantId'> {
  content: Buffer | Uint8Array
  mimeType: string
  nameHint?: string
  source: string
}

const defaultMimeType = 'application/octet-stream'

const makeFileName = (mimeType: string, nameHint?: string): string => {
  if (nameHint && nameHint.length > 0) return nameHint
  const ext = mimeExtension(mimeType) || 'bin'
  return `tool-output.${ext}`
}

const toFilePart = (fileEntry: {
  id: string
  type: string
  name: string
  size: number
}): Extract<dto.ToolCallResultOutput, { type: 'content' }>['value'][number] => ({
  type: 'file',
  id: fileEntry.id,
  mimetype: fileEntry.type,
  name: fileEntry.name,
  size: fileEntry.size,
})

export const saveFile = async (
  params: PersistFileLikeParams
): Promise<Extract<dto.ToolCallResultOutput, { type: 'content' }>['value'][number]> => {
  const mimeType = (params.mimeType || defaultMimeType).toLowerCase()
  const bytes = Buffer.from(params.content)
  const fileName = makeFileName(mimeType, params.nameHint)
  const { materializeFile } = await import('@/backend/lib/files/materialize')
  const dbFile = await materializeFile({
    content: bytes,
    name: fileName,
    mimeType,
    owner: resolveFileOwner(params),
  })
  logger.debug(`[${params.source}] Persisted file-like payload`, { mimeType, size: bytes.byteLength, name: fileName })
  return toFilePart({
    id: dbFile.id,
    type: dbFile.type,
    name: dbFile.name,
    size: dbFile.size ?? bytes.byteLength,
  })
}

type ReadResourceFn = (uri: string) => Promise<{ blob?: string; text?: string; mimeType?: string } | undefined>

interface NormalizeMcpOptions {
  readResource?: ReadResourceFn
  resolveResourceLinks?: boolean
}

/** MCP asks servers to repeat `structuredContent` as a JSON text, for clients that ignore it. */
const isRepeatedByText = (structuredContent: unknown, content: unknown[]): boolean =>
  content.some((item: any) => {
    if (item?.type !== 'text' || typeof item.text !== 'string') return false
    try {
      return isDeepStrictEqual(JSON.parse(item.text), structuredContent)
    } catch {
      return false
    }
  })

export const normalizeMcpToolResult = async (
  result: any,
  params: Pick<ToolInvokeParams, 'rootOwner' | 'conversationId' | 'userId' | 'assistantId'>,
  options: NormalizeMcpOptions = {}
): Promise<dto.ToolCallResultOutput> => {
  const { readResource, resolveResourceLinks = true } = options
  const contentParts: Extract<dto.ToolCallResultOutput, { type: 'content' }>['value'] = []
  const content: any[] = Array.isArray(result?.content) ? result.content : []

  // By content, so that a file that is there more than once is attached only the first time.
  const savedFiles = new Map<string, string>()
  const hashOf = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
  const save = async (content: Buffer, mimeType: string, nameHint?: string) => {
    const saved = await saveFile({ ...params, content, mimeType, nameHint, source: 'MCP' })
    const reference =
      saved.type === 'file' ? `[content saved as file "${saved.name}" with id ${saved.id}]` : ''
    savedFiles.set(hashOf(content), reference)
    return { saved, reference }
  }
  const addText = async (text: string, hint?: FileHint) => {
    const files: typeof contentParts = []
    const remaining = await replaceBase64Files(
      text,
      async (file) => {
        const known = savedFiles.get(hashOf(file.content))
        if (known) return known
        const { saved, reference } = await save(file.content, file.mimeType, file.name)
        files.push(saved)
        return reference
      },
      hint
    )
    // The file already says everything when there was nothing else.
    const isOnlyFile = files.length === 1 && [...savedFiles.values()].at(-1) === remaining
    if (!isOnlyFile) contentParts.push({ type: 'text', text: remaining })
    contentParts.push(...files)
  }

  for (const item of content) {
    if (item?.type === 'text' && typeof item.text === 'string') {
      await addText(item.text)
      continue
    }
    if (item?.type === 'image' && typeof item.data === 'string') {
      const content = Buffer.from(item.data, 'base64')
      contentParts.push((await save(content, item.mimeType ?? defaultMimeType)).saved)
      continue
    }
    if (item?.type === 'resource_link' && typeof item.uri === 'string') {
      if (resolveResourceLinks && readResource) {
        try {
          const contents = await readResource(item.uri)
          if (contents?.blob) {
            const content = Buffer.from(contents.blob, 'base64')
            const mimeType = contents.mimeType ?? item.mimeType ?? defaultMimeType
            contentParts.push((await save(content, mimeType, item.name)).saved)
            continue
          }
          if (contents?.text !== undefined) {
            await addText(contents.text, {
              mimeType: contents.mimeType ?? item.mimeType,
              name: item.name,
            })
            continue
          }
        } catch (e) {
          logger.warn(`Failed to resolve MCP resource_link ${item.uri}`, e)
        }
      }
    }
    if (item?.type === 'resource' && typeof item.resource?.blob === 'string') {
      const content = Buffer.from(item.resource.blob, 'base64')
      const mimeType = item.resource.mimeType ?? defaultMimeType
      const name = item.resource.name ?? item.resource.uri
      contentParts.push((await save(content, mimeType, name)).saved)
      continue
    }
    if (item?.type === 'resource' && typeof item.resource?.text === 'string') {
      await addText(item.resource.text, {
        mimeType: item.resource.mimeType,
        name: item.resource.name ?? item.resource.uri,
      })
      continue
    }
    await addText(JSON.stringify(item))
  }

  const structuredContent = result?.structuredContent
  if (structuredContent !== undefined && !isRepeatedByText(structuredContent, content)) {
    await addText(JSON.stringify(structuredContent))
  }

  if (contentParts.length === 0) {
    return { type: 'json', value: result as JSONValue }
  }
  return { type: 'content', value: contentParts }
}
