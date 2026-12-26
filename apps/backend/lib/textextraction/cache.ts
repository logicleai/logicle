import type { FileDbRow } from '@/backend/models/file'
import { findExtractor, genericTextExtractor } from '.'
import { storage } from '../storage'
import { ensureFileAnalysisForFile, readExtractedTextFromAnalysis } from '@/lib/file-analysis'
import { logger } from '@/lib/logging'
import { ocrExtractor } from './ocr'
import { fileReadOptions } from '@/lib/storage/file-options'
import { fileAnalysisTimeoutPrefix } from '@/lib/file-analysis-timeout'
import { SpreadsheetLimitError, spreadsheetLimitMessage } from '@/lib/spreadsheet-budget'
import { extractedTextCache } from './text-cache'

const cacheExtractedText = (key: string, text: string): string | undefined => {
  if (text.trim().length === 0) return undefined
  extractedTextCache.set(key, text)
  return text
}

export const cachingExtractor = {
  extractFromFile: async (fileEntry: FileDbRow) => {
    // Files with the same bytes share the path, but their type decides how they are read.
    const key = `path:${fileEntry.path}:${fileEntry.type}`
    const cached = extractedTextCache.get(key)
    if (cached) {
      return cached
    }

    const analysis = await ensureFileAnalysisForFile(fileEntry)
    if (
      analysis?.kind === 'spreadsheet' &&
      analysis.status === 'failed' &&
      (analysis.error?.startsWith(spreadsheetLimitMessage) ||
        analysis.error?.startsWith(fileAnalysisTimeoutPrefix))
    ) {
      return undefined
    }
    const analyzedText = await readExtractedTextFromAnalysis(fileEntry, analysis)
    if (analyzedText?.trim()) {
      return cacheExtractedText(key, analyzedText)
    }

    const isUnknownText =
      analysis?.status === 'ready' &&
      analysis.payload?.kind === 'unknown' &&
      analysis.payload.isText
    const extractor =
      findExtractor(fileEntry.type) ?? (isUnknownText ? genericTextExtractor : undefined)
    if (extractor) {
      try {
        const fileContent = await storage.readBuffer(
          fileEntry.path,
          fileEntry.encryption,
          fileReadOptions(fileEntry)
        )
        const text = await extractor(fileContent)
        if (text.trim().length > 0) {
          extractedTextCache.set(key, text)
          return text
        }
      } catch (error) {
        if (error instanceof SpreadsheetLimitError) return undefined
        logger.warn('File text extraction failed; trying OCR fallback', {
          fileId: fileEntry.id,
          fileName: fileEntry.name,
          fileType: fileEntry.type,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    const ocrText = await ocrExtractor.extractFromFile(fileEntry, analysis)
    if (ocrText) {
      return cacheExtractedText(key, ocrText)
    }
    return undefined
  },
}
