// Image types every browser can render safely inline. SVG is intentionally excluded
// (it can carry scripts). For these, serve the file inline so links open it in a new
// tab instead of downloading it; anything else stays an attachment.
const INLINE_VIEWABLE_TYPES = ['image/jpeg', 'image/png', 'image/webp']

/**
 * A header can only carry Latin-1. A name with any other character, such as a
 * dash, an emoji or the separate accents of macOS, follows in the form of
 * RFC 5987, which every browser prefers.
 */
export function contentDispositionFor(type: string, name: string): string {
  const disposition = INLINE_VIEWABLE_TYPES.includes(type) ? 'inline' : 'attachment'
  // biome-ignore lint/suspicious/noControlCharactersInRegex: a header cannot carry them
  const clean = name.replace(/[\\"\x00-\x1f\x7f]|\p{Surrogate}/gu, '_')
  const latin1 = clean.replace(/[^\x20-\xff]/gu, '_')
  const header = `${disposition}; filename="${latin1}"`
  if (latin1 === clean) return header
  const encoded = encodeURIComponent(clean).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  )
  return `${header}; filename*=UTF-8''${encoded}`
}
