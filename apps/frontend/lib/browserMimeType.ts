const jsonMimeTypesByExtension: Record<string, string> = {
  '.json': 'application/json',
  '.jsonl': 'application/jsonl',
  '.ndjson': 'application/x-ndjson',
  '.jsonc': 'application/jsonc',
}

const extractExtension = (fileName: string) => {
  const parts = fileName.split('.')
  return parts.length >= 2 ? `.${parts[parts.length - 1]}` : null
}

export async function resolveUploadMimeType(fileName: string, browserType: string) {
  if (browserType && browserType !== 'application/octet-stream') return browserType

  const extension = extractExtension(fileName)
  const jsonType = extension ? jsonMimeTypesByExtension[extension.toLowerCase()] : undefined
  if (jsonType) return jsonType

  if (browserType) return browserType
  if (extension === '.py') return 'text/x-python'

  // The mime database is about 190 KiB and is only needed for files whose
  // browser-provided type is empty. Keep it out of the initial chat bundle.
  const { lookup } = await import('mime-types')
  return lookup(fileName) || ''
}
