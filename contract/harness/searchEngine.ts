import { json, startUpstream, type UpstreamReply, type UpstreamRequest } from './upstream'

type Document = Record<string, any> & { id: string }

/** The part of the Meilisearch API that keeps and searches one index. */
export const startSearchEngine = async () => {
  const documents = new Map<string, Document>()
  let created = false
  let tasks = 0
  const task = () => json({ taskUid: ++tasks, status: 'enqueued' }, 202)

  const search = ({ q, filter, limit }: any): UpstreamReply => {
    const [, field, operator, value] = /^(\w+) (=|>) "(.*)"$/.exec(filter) as string[]
    const hits = [...documents.values()]
      .filter((item) => (operator === '=' ? item[field] === value : item[field] > value))
      .filter((item) => !q || JSON.stringify(item).toLowerCase().includes(q.toLowerCase()))
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .slice(0, limit)
    return json({ hits, query: q ?? '', estimatedTotalHits: hits.length, limit, offset: 0 })
  }

  const respond = ({ method, path, body }: UpstreamRequest): UpstreamReply => {
    const now = '2026-01-01T00:00:00Z'
    switch (`${method} ${path.split('?')[0]}`) {
      case 'GET /indexes/conversations':
        return created
          ? json({ uid: 'conversations', primaryKey: 'id', createdAt: now, updatedAt: now })
          : json({ code: 'index_not_found', message: 'missing', type: 'invalid_request' }, 404)
      case 'POST /indexes':
        created = true
        return task()
      case 'PATCH /indexes/conversations/settings':
        return task()
      case 'POST /indexes/conversations/documents':
        for (const item of body) documents.set(item.id, item)
        return task()
      case 'POST /indexes/conversations/documents/delete-batch':
        for (const id of body) documents.delete(id)
        return task()
      case 'POST /indexes/conversations/search':
        return search(body)
      default:
        return path.startsWith('/tasks/')
          ? json({ uid: Number(path.split('/')[2]), status: 'succeeded' })
          : json({ message: 'unknown' }, 404)
    }
  }
  return { ...(await startUpstream(respond)), documents }
}
