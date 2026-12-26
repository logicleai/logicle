import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { repoRoot } from './paths'

export type AuthLevel = 'public' | 'user' | 'admin'

export interface Endpoint {
  method: string
  route: string
  authentication: AuthLevel
}

const apiRoot = path.join(repoRoot, 'apps', 'backend', 'api')

/** Routes written as plain functions instead of operation(...). */
const PLAIN_HANDLERS: Record<string, AuthLevel> = {
  'GET /api/brands/[...path]': 'public',
  'GET /api/me/satellites/events': 'user',
  'GET /api/v1': 'public',
}

/**
 * The endpoint inventory, read from the route sources rather than from the
 * server, so a new route shows up here before anyone writes a test for it.
 */
export const listEndpoints = (): Endpoint[] =>
  readdirSync(apiRoot, { recursive: true, encoding: 'utf8' })
    .filter((file) => path.basename(file) === 'route.ts')
    .sort()
    .flatMap((file) => {
      const source = readFileSync(path.join(apiRoot, file), 'utf8')
      const route = `/api/${path.dirname(file).split(path.sep).join('/')}`
      const exported = [
        ...source.matchAll(
          /export (?:const|async function|function) (GET|POST|PUT|PATCH|DELETE)\b/g
        ),
      ]
      return exported.map((match, index) => {
        const method = match[1]
        const block = source.slice(match.index, exported[index + 1]?.index)
        const declared = block.match(/authentication: '(public|user|admin)'/)?.[1]
        const authentication = declared ?? PLAIN_HANDLERS[`${method} ${route}`]
        if (!authentication) throw new Error(`Unknown authentication for ${method} ${route}`)
        return { method, route, authentication: authentication as AuthLevel }
      })
    })

const specificity = (route: string) =>
  route
    .split('/')
    .reduce(
      (score, part) => score + (part.startsWith('[...') ? 1 : part.startsWith('[') ? 5 : 10),
      0
    )

export const matchEndpoint = (endpoints: Endpoint[], method: string, url: string) => {
  const pathname = url.split('?', 1)[0]
  return endpoints
    .filter((endpoint) => {
      const pattern = endpoint.route
        .replace(/\[\.\.\.[^\]]+\]/g, '.+')
        .replace(/\[[^\]]+\]/g, '[^/]+')
      return endpoint.method === method && new RegExp(`^${pattern}$`).test(pathname)
    })
    .sort((a, b) => specificity(b.route) - specificity(a.route))[0]
}
