/**
 * Replaces values that legitimately differ between runs (ids, clocks, ports)
 * with stable placeholders. Placeholders are numbered by first appearance within
 * a test, so a golden file still proves that two fields refer to the same entity
 * without one failing test renumbering the others.
 *
 * Everything else, including key order inside arrays, is part of the contract.
 */
const ISO_DATE = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
const NANOID = /(?<![\w-])[\w-]{21}(?![\w-])/g
/** Storage paths are `<nanoid>-<sanitized file name>`. */
const STORAGE_PATH = /^([\w-]{21})(?=-)/
const ID_IN_URL = /(?<=\/)[\w-]{21}(?=[/?]|$)/g
const OAUTH_STATE = /([?&]state=)[\w-]{43}(?![\w-])/g
const BCRYPT = /\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}/g

/**
 * About 3% of nanoids contain no digit, so digits alone cannot tell an id from
 * an identifier such as `functionCallingConfig`. The amount of capitals can.
 */
const looksRandom = (value: string) => /\d/.test(value) || (value.match(/[A-Z]/g)?.length ?? 0) >= 5

/** The AI SDK makes ids of 16 letters and digits. Used only where an id is expected. */
const isShortId = (value: string) => /^[A-Za-z0-9]{16}$/.test(value) && /[A-Z].*[A-Z]/.test(value)

const isIdKey = (key: string) => /^(id|.*Id|ownerId|parent)$/.test(key)

export class Normalizer {
  private readonly ids = new Map<string, string>()
  private readonly literals = new Map<string, string>()

  constructor(origin: string) {
    this.literals.set(origin, '<origin>')
  }

  /** Names a value explicitly, for ids a test wants to be readable or secrets. */
  alias(value: string, label: string) {
    this.literals.set(value, `<${label}>`)
  }

  startTest() {
    this.ids.clear()
  }

  private idPlaceholder(value: string) {
    let placeholder = this.ids.get(value)
    if (!placeholder) {
      placeholder = `<id:${this.ids.size + 1}>`
      this.ids.set(value, placeholder)
    }
    return placeholder
  }

  text(input: string): string {
    let output = input
    for (const [value, placeholder] of this.literals) output = output.replaceAll(value, placeholder)
    return output
      .replace(BCRYPT, '<bcrypt>')
      .replace(OAUTH_STATE, '$1<state>')
      .replace(ISO_DATE, '<date>')
      .replace(UUID, (match) => this.idPlaceholder(match))
      .replace(ID_IN_URL, (match) => this.idPlaceholder(match))
      .replace(NANOID, (match) => (looksRandom(match) ? this.idPlaceholder(match) : match))
  }

  value(input: unknown, key = ''): unknown {
    if (typeof input === 'string' && /path$/i.test(key)) {
      return this.text(input.replace(STORAGE_PATH, (match) => this.idPlaceholder(match)))
    }
    if (typeof input === 'string') {
      const text = this.text(input)
      // Generated ids that do not follow a known format are still ids.
      if (!isIdKey(key) || text !== input) return text
      const generated =
        /^[\w-]{21}$/.test(input) ||
        isShortId(input) ||
        (/^[\w-]{16,}$/.test(input) && looksRandom(input))
      return generated ? this.idPlaceholder(input) : text
    }
    if (Array.isArray(input)) return input.map((item) => this.value(item, key))
    if (input !== null && typeof input === 'object') {
      return Object.fromEntries(
        Object.entries(input).map(([name, item]) => [this.text(name), this.value(item, name)])
      )
    }
    return input
  }
}
