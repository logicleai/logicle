import { LRUCache } from 'lru-cache'

export const extractedTextCache = new LRUCache<string, string>({
  maxSize: 100 * 1024 * 1024,
  sizeCalculation: (value) => value.length,
  ttl: 5 * 60 * 1000,
})
