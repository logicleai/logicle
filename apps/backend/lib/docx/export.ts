import { MathRun, TextRun, XmlComponent } from 'docx'
import type { IRunOptions } from 'docx'
import { getFileWithId } from '@/models/file'
import { canAccessFile } from '@/backend/lib/files/authorization'
import { logger } from '@/lib/logging'
import { storage } from '@/lib/storage'
import { fileReadOptions } from '@/lib/storage/file-options'
import { safeFetch } from '@/backend/lib/net/safeFetch'
import type * as schema from '@/db/schema'
import type {
  Image as MdastImage,
  InlineCode as MdastInlineCode,
  Root,
  RootContent,
  Text as MdastText,
} from 'mdast'
import docx from 'remark-docx'
import { htmlPlugin } from 'remark-docx/plugins/html'
import { imagePlugin } from 'remark-docx/plugins/image'
import { latexPlugin } from 'remark-docx/plugins/latex'
import { shikiPlugin } from 'remark-docx/plugins/shiki'
import type { RemarkDocxPlugin } from 'remark-docx'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import remarkParse from 'remark-parse'
import type { Plugin } from 'unified'
import { unified } from 'unified'
import { visit } from 'unist-util-visit'

declare module 'mdast' {
  interface TextData {
    color?: string
  }

  interface InlineCodeData {
    color?: string
  }
}

function cssColorToHex(color: string): string | undefined {
  const s = color.trim().toLowerCase()
  const named: Record<string, string> = {
    aqua: '00FFFF',
    black: '000000',
    blue: '0000FF',
    brown: 'A52A2A',
    fuchsia: 'FF00FF',
    gray: '808080',
    green: '008000',
    lime: '00FF00',
    maroon: '800000',
    navy: '000080',
    olive: '808000',
    orange: 'FFA500',
    pink: 'FFC0CB',
    purple: '800080',
    red: 'FF0000',
    silver: 'C0C0C0',
    teal: '008080',
    white: 'FFFFFF',
    yellow: 'FFFF00',
  }
  if (named[s]) return named[s]
  if (s.startsWith('#')) {
    const hex = s.slice(1)
    if (hex.length === 3)
      return `${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`.toUpperCase()
    if (hex.length === 6) return hex.toUpperCase()
    if (hex.length === 8) return hex.slice(0, 6).toUpperCase()
  }
  const rgb = s.match(/^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/)
  if (rgb) {
    return [rgb[1], rgb[2], rgb[3]]
      .map((n) => Number.parseInt(n, 10).toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase()
  }
  return undefined
}

interface NodeWithChildren {
  children: RootContent[]
}

function hasChildren(node: unknown): node is NodeWithChildren {
  return Array.isArray((node as NodeWithChildren)?.children)
}

export const remarkColoredSpans: Plugin<[], Root> = () => {
  return (tree: Root) => {
    processNode(tree)
  }
}

function processNode(node: unknown) {
  if (!hasChildren(node)) return

  const original = node.children
  const result: RootContent[] = []
  let i = 0

  while (i < original.length) {
    const child = original[i]

    if (
      child.type === 'html' &&
      /<span\b[^>]+style\s*=\s*["'][^"']*color[^"']*["'][^>]*>/i.test(child.value)
    ) {
      const colorMatch = child.value.match(/color\s*:\s*([^;"'>]+)/i)
      const color = colorMatch ? cssColorToHex(colorMatch[1].trim()) : undefined

      i++
      let depth = 1
      const inner: RootContent[] = []

      while (i < original.length && depth > 0) {
        const cur = original[i]
        if (cur.type === 'html') {
          if (/^<\/span\b/i.test(cur.value)) {
            depth--
            if (depth === 0) {
              i++
              break
            }
          } else if (/<span\b/i.test(cur.value)) {
            depth++
          }
        }
        inner.push(cur)
        i++
      }

      const spanContent = { children: inner }
      processNode(spanContent)

      for (const n of spanContent.children) {
        processNode(n)
        if (color) {
          annotateTextDescendants(n, color)
        }
        result.push(n)
      }
      continue
    }

    processNode(child)
    result.push(child)
    i++
  }

  node.children = result
}

function annotateTextDescendants(node: RootContent, color: string) {
  if (node.type === 'text') {
    const textNode = node as MdastText
    textNode.data = textNode.data?.color ? textNode.data : { ...textNode.data, color }
    return
  }

  if (node.type === 'inlineCode') {
    const inlineCodeNode = node as MdastInlineCode
    inlineCodeNode.data = inlineCodeNode.data?.color
      ? inlineCodeNode.data
      : { ...inlineCodeNode.data, color }
    return
  }

  if (!hasChildren(node)) return

  for (const child of node.children) {
    annotateTextDescendants(child, color)
  }
}

const HYPERLINK_STYLE_ID = 'Hyperlink'

export const coloredHtmlPlugin = (): RemarkDocxPlugin => {
  const fallback = htmlPlugin()
  return async (pluginCtx) => {
    const fallbackBuilders = await fallback(pluginCtx)
    const buildTextRun = (
      value: string,
      ctx: Parameters<NonNullable<typeof fallbackBuilders.text>>[1],
      color?: string
    ) => {
      const options: IRunOptions = {
        text: value,
        bold: ctx.style.bold,
        italics: ctx.style.italic,
        strike: ctx.style.strike,
        ...(color ? { color } : {}),
        ...(ctx.style.inlineCode ? { highlight: 'lightGray' as const } : {}),
        ...(ctx.style.link ? { style: HYPERLINK_STYLE_ID } : {}),
        ...(ctx.rtl ? { rightToLeft: true } : {}),
      }
      return new TextRun(options)
    }

    return {
      html: fallbackBuilders.html,
      text: (node, ctx) => {
        const color = (node as MdastText).data?.color
        return buildTextRun(node.value, ctx, color)
      },
      inlineCode: (node, ctx) => {
        const color = (node as MdastInlineCode).data?.color
        return buildTextRun(
          node.value,
          { ...ctx, style: { ...ctx.style, inlineCode: true } },
          color
        )
      },
    }
  }
}

const FILE_URL_PATTERN = /^\/api\/files\/([^/]+)\/content$/

type AccessPrincipal = { userId: string; userRole?: schema.UserRole }

const remarkNonImageFileLinks: Plugin<[string, AccessPrincipal], Root> = (
  baseUrl: string,
  principal: AccessPrincipal
) => {
  return async (tree: Root) => {
    type Replacement = {
      parent: { children: RootContent[] }
      index: number
      text: string
      url: string
    }
    const replacements: Replacement[] = []
    const tasks: Promise<void>[] = []

    visit(tree, 'image', (node: MdastImage, index, parent) => {
      const fileMatch = node.url.match(FILE_URL_PATTERN)
      if (!fileMatch || index === undefined || !parent) return

      const fileId = fileMatch[1]
      const p = parent as { children: RootContent[] }
      const idx = index

      tasks.push(
        canAccessFile(principal, fileId).then(async (allowed) => {
          if (!allowed) return
          const file = await getFileWithId(fileId)
          if (!file?.type.startsWith('image/')) {
            replacements.push({
              parent: p,
              index: idx,
              text: node.alt || file?.name || 'attachment',
              url: `${baseUrl}${node.url}`,
            })
          }
        })
      )
    })

    await Promise.all(tasks)

    replacements.sort((a, b) => (a.parent === b.parent ? b.index - a.index : 0))
    for (const { parent, index, text, url } of replacements) {
      parent.children.splice(index, 1, {
        type: 'link',
        url,
        children: [{ type: 'text', value: text }],
      } as RootContent)
    }
  }
}

function dataUrlToArrayBuffer(url: string): ArrayBuffer {
  const [, payload = ''] = url.split(',', 2)
  const buffer = Buffer.from(payload, 'base64')
  return Uint8Array.from(buffer).buffer
}

function createLoadImageData(principal: AccessPrincipal) {
  return async function loadImageData(url: string): Promise<ArrayBuffer> {
    if (url.startsWith('data:')) {
      return dataUrlToArrayBuffer(url)
    }

    const pathname = (() => {
      if (url.startsWith('/')) return url
      try {
        return new URL(url).pathname
      } catch {
        return url
      }
    })()

    const fileMatch = pathname.match(/^\/api\/files\/([^/]+)\/content$/)
    if (fileMatch) {
      const fileId = fileMatch[1]
      if (!(await canAccessFile(principal, fileId))) {
        throw new Error(`Not authorized to access file for DOCX export image: ${fileId}`)
      }
      const file = await getFileWithId(fileId)
      if (!file) {
        throw new Error(`Missing file for DOCX export image: ${fileId}`)
      }
      const data = await storage.readBuffer(file.path, file.encryption, fileReadOptions(file))
      return Uint8Array.from(data).buffer
    }

    return await safeFetch(url)
  }
}

/** Code without a language, or in an unknown one, is highlighted as plain text. */
const codePlugin = (): RemarkDocxPlugin => {
  const highlight = shikiPlugin({ theme: 'github-light' })
  return async (pluginCtx) => {
    const { code } = await highlight(pluginCtx)
    if (!code) return {}
    return {
      code: (node, ctx) => code(node, ctx) ?? code({ ...node, lang: 'text' }, ctx),
    }
  }
}

/** Letters outside of a run, which the conversion of formulas leaves after an
 * integral or a sum, are invisible in Word. */
const putTextInRuns = (component: XmlComponent) => {
  const { rootKey, root } = component as unknown as { rootKey: string; root: unknown[] }
  if (rootKey === 'm:t') return
  root.forEach((child, index) => {
    if (child instanceof XmlComponent) putTextInRuns(child)
    else if (typeof child === 'string' && rootKey.startsWith('m:')) root[index] = new MathRun(child)
  })
}

const formulaPlugin = (): RemarkDocxPlugin => {
  const convert = latexPlugin()
  return async (pluginCtx) => {
    const { math, inlineMath } = await convert(pluginCtx)
    const repair = <T>(result: T): T => {
      for (const component of [result].flat()) {
        if (component instanceof XmlComponent) putTextInRuns(component)
      }
      return result
    }
    return {
      math: math && ((node, ctx) => repair(math(node, ctx))),
      inlineMath: inlineMath && ((node, ctx) => repair(inlineMath(node, ctx))),
    }
  }
}

/** Loads each picture on its own: one that cannot be read is left out. */
const picturePlugin = (principal: AccessPrincipal): RemarkDocxPlugin => {
  const include = imagePlugin({
    load: createLoadImageData(principal),
    fallbackSvg: fallbackSvgToBuffer,
  })
  return async (pluginCtx) => {
    const pictures = new Map<string, MdastImage>()
    visit(pluginCtx.root, 'image', (node: MdastImage) => {
      pictures.set(node.url, node)
    })
    visit(pluginCtx.root, 'imageReference', (node) => {
      const url = pluginCtx.definition(node.identifier)?.url
      if (url) pictures.set(url, { type: 'image', url })
    })
    await Promise.all(
      [...pictures.values()].map(async (picture) => {
        const root: Root = { type: 'root', children: [picture as unknown as RootContent] }
        try {
          await include({ ...pluginCtx, root })
        } catch (e) {
          logger.warn('A picture cannot be read and is not in the exported document', e)
        }
      })
    )
    return {}
  }
}

async function fallbackSvgToBuffer({ buffer }: { buffer: ArrayBuffer }) {
  return buffer
}

export async function renderDocxFromMarkdown(
  markdown: string,
  principal: AccessPrincipal
): Promise<Uint8Array> {
  const baseUrl = process.env.APP_URL ?? ''
  const processor = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkMath)
    .use(remarkColoredSpans)
    .use(remarkNonImageFileLinks, baseUrl, principal)
    .use(docx, {
      thematicBreak: 'line',
      plugins: [
        coloredHtmlPlugin(),
        formulaPlugin(),
        codePlugin(),
        picturePlugin(principal),
      ],
    })

  const file = await processor.process(markdown)
  return new Uint8Array(await file.result)
}
