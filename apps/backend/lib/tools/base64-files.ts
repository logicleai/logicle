import { isUtf8 } from 'node:buffer'
import { lookup } from 'mime-types'

/**
 * Finds whole files that a tool returned as base64 inside a text. As text they are useless to the
 * model and cost it hundreds of times the tokens of the same file sent as an attachment.
 *
 * What is found is removed from the text, so everything that is not surely a file has to stay: a
 * string must be large, strictly valid, and either start like a known file or have its type
 * declared beside it.
 */

export interface FileHint {
  mimeType?: string
  name?: string
}

export interface Base64File {
  content: Buffer
  mimeType: string
  name?: string
}

/** Below this a text costs little, and it may be a key, a token or an icon. */
const minBase64Length = 8192
const maxDepth = 32
const zip = 'application/zip'
const oleContainer = 'application/x-ole-storage'
const unknownBinary = 'application/octet-stream'

const startsWith = (hex: string, offset = 0) => {
  const signature = Buffer.from(hex, 'hex')
  return (bytes: Buffer) => bytes.subarray(offset, offset + signature.length).equals(signature)
}

// Gzip is missing on purpose: opaque values that the model has to send back, such as the cursor of
// a page, are often compressed.
const signatures: [mimeType: string, matches: (bytes: Buffer) => boolean][] = [
  ['application/pdf', (bytes) => bytes.subarray(0, 1024).includes('%PDF-')],
  ['image/png', startsWith('89504e470d0a1a0a')],
  ['image/jpeg', startsWith('ffd8ff')],
  ['image/gif', startsWith('47494638')],
  ['image/webp', (bytes) => startsWith('52494646')(bytes) && startsWith('57454250', 8)(bytes)],
  ['audio/wav', (bytes) => startsWith('52494646')(bytes) && startsWith('57415645', 8)(bytes)],
  ['image/tiff', (bytes) => startsWith('49492a00')(bytes) || startsWith('4d4d002a')(bytes)],
  ['application/rtf', startsWith('7b5c727466')],
  [zip, startsWith('504b0304')],
  [oleContainer, startsWith('d0cf11e0a1b11ae1')],
]

const officeDocuments = [
  ['word/document.xml', 'docx'],
  ['xl/workbook.xml', 'xlsx'],
  ['ppt/presentation.xml', 'pptx'],
]

const isTextual = (mimeType: string) => /^text\/|[/+](json|xml|yaml|javascript)$/.test(mimeType)

const detectMimeType = (content: Buffer, hint: FileHint): string | undefined => {
  const detected = signatures.find(([, matches]) => matches(content))?.[0]
  const isContainer = detected === zip || detected === oleContainer
  if (detected && !isContainer) return detected

  const byName = (hint.name && lookup(hint.name)) || undefined
  if (detected) {
    const specific = [hint.mimeType, byName].find(
      (type) => type && type !== unknownBinary && !isTextual(type)
    )
    const office = officeDocuments.find(([entry]) => content.includes(entry!))?.[1]
    return specific ?? ((office && lookup(office)) || detected)
  }

  const declared = hint.mimeType
  // A declared type that the content contradicts is about something else.
  if (!declared || signatures.some(([mimeType]) => mimeType === declared)) return undefined
  if (isTextual(declared)) return isUtf8(content) && !content.includes(0) ? declared : undefined
  return declared === unknownBinary ? byName ?? declared : declared
}

const decodeStrictly = (encoded: string): Buffer | undefined => {
  if (encoded.length < minBase64Length) return undefined
  const isStandard = /^[A-Za-z0-9+/]+={0,2}$/.test(encoded)
  if (!isStandard && !/^[A-Za-z0-9_-]+={0,2}$/.test(encoded)) return undefined
  // Only the URL alphabet may leave the padding out.
  if (encoded.length % 4 !== 0 && (isStandard || encoded.includes('='))) return undefined
  if (encoded.length % 4 === 1) return undefined
  return Buffer.from(encoded, 'base64')
}

const dataUrlPrefix = /^data:([\w.+-]+\/[\w.+-]+)?(?:;[^\s,;]+)*;base64,/i

const decodeFile = (text: string, hint: FileHint): Base64File | undefined => {
  const prefix = dataUrlPrefix.exec(text.slice(0, 256))
  const encoded = text.slice(prefix?.[0].length ?? 0).replace(/[\r\n]+/g, '')
  const content = decodeStrictly(encoded)
  if (!content) return undefined
  const mimeType = detectMimeType(content, {
    ...hint,
    mimeType: prefix?.[1]?.toLowerCase() ?? hint.mimeType,
  })
  return mimeType ? { content, mimeType, name: hint.name } : undefined
}

const parseMimeType = (text: string) =>
  /^[\w.+-]+\/[\w.+-]+(?=\s*(;|$))/.exec(text)?.[0].toLowerCase()

/** The type and the name in the fields of an object, for the data in another field of it. */
const hintFromFields = (value: object): FileHint => {
  const hint: FileHint = {}
  for (const [key, field] of Object.entries(value)) {
    if (typeof field !== 'string' || field.length === 0 || field.length > 200) continue
    const name = key.toLowerCase().replace(/[^a-z]/g, '')
    if (/(mime|content|media|^)type$/.test(name)) {
      hint.mimeType ??= parseMimeType(field)
    } else if (name === 'filename') {
      hint.name = field
    } else if (name === 'name') {
      hint.name ??= field
    }
  }
  return hint
}

// Numbers keep their source text, or the long ids in the same answer would be rounded. The types
// of TypeScript do not know this part of JSON yet.
const { rawJSON } = JSON as unknown as { rawJSON: (text: string) => unknown }
const parseExactly = JSON.parse as (
  text: string,
  reviver: (key: string, value: unknown, context: { source: string }) => unknown
) => unknown

const parseContainer = (text: string): object | undefined => {
  if (!/^\s*[[{]/.test(text)) return undefined
  try {
    return parseExactly(text, (_key, value, { source }) =>
      typeof value === 'number' ? rawJSON(source) : value
    ) as object
  } catch {
    return undefined
  }
}

/**
 * Passes every file inside `text` to `replace` and puts its answer in the place of the file.
 * A text without files is returned exactly as it is.
 */
export const replaceBase64Files = async (
  text: string,
  replace: (file: Base64File) => Promise<string>,
  hint: FileHint = {},
  depth = 0
): Promise<string> => {
  if (text.length < minBase64Length || depth > maxDepth) return text

  const replaceInValue = async (
    value: unknown,
    valueHint: FileHint,
    valueDepth: number
  ): Promise<unknown> => {
    if (typeof value === 'string') return replaceBase64Files(value, replace, valueHint, valueDepth)
    if (typeof value !== 'object' || value === null || valueDepth > maxDepth) return value
    const fieldsHint = Array.isArray(value) ? valueHint : hintFromFields(value)
    let changed: any
    for (const [key, field] of Object.entries(value)) {
      const replaced = await replaceInValue(field, fieldsHint, valueDepth + 1)
      if (replaced === field) continue
      changed ??= Array.isArray(value) ? [...value] : { ...value }
      changed[key] = replaced
    }
    return changed ?? value
  }

  const container = parseContainer(text)
  if (container) {
    const replaced = await replaceInValue(container, {}, depth + 1)
    return replaced === container ? text : JSON.stringify(replaced)
  }

  // What a server declares can have parameters, as in `text/csv; charset=utf-8`.
  const mimeType = hint.mimeType && parseMimeType(hint.mimeType)
  const whole = decodeFile(text.trim(), { ...hint, mimeType })
  if (whole) return replace(whole)

  let result = ''
  let end = 0
  // No minimum length in the expression: V8 overflows its stack on long matches of `{8192,}`.
  for (const match of text.matchAll(/[A-Za-z0-9+/_-]+={0,2}/g)) {
    if (match[0].length < minBase64Length) continue
    const before = text.slice(Math.max(end, match.index - 256), match.index)
    const prefix = /data:[^\s,]*;base64,$/i.exec(before)?.[0] ?? ''
    const file = decodeFile(prefix + match[0], {})
    if (!file) continue
    result += text.slice(end, match.index - prefix.length) + (await replace(file))
    end = match.index + match[0].length
  }
  return result + text.slice(end)
}
