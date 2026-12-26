import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { UNREACHABLE_SUCCESS } from '../coverage-exceptions'
import { listEndpoints, matchEndpoint } from './routes'

/**
 * Fails the full run when an endpoint never answered successfully. Rejections
 * do not count: an endpoint that is only ever refused has not been tested.
 */
export default function setup() {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'logicle-contract-log-'))
  const log = path.join(directory, 'requests.jsonl')
  writeFileSync(log, '')
  process.env.CONTRACT_REQUEST_LOG = log

  return () => {
    const requests = readFileSync(log, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { method: string; path: string; status: number })
    rmSync(directory, { recursive: true, force: true })
    if (process.env.CONTRACT_REQUIRE_ALL_ENDPOINTS !== '1') return

    const endpoints = listEndpoints()
    const succeeded = new Set(
      requests
        .filter((request) => request.status < 400)
        .map((request) => matchEndpoint(endpoints, request.method, request.path))
        .filter((endpoint) => endpoint !== undefined)
        .map((endpoint) => `${endpoint.method} ${endpoint.route}`)
    )
    const names = endpoints.map((endpoint) => `${endpoint.method} ${endpoint.route}`)
    const missing = names.filter((name) => !succeeded.has(name) && !(name in UNREACHABLE_SUCCESS))
    const stale = Object.keys(UNREACHABLE_SUCCESS).filter(
      (name) => succeeded.has(name) || !names.includes(name)
    )
    process.stdout.write(
      `\nEndpoints with a successful response: ${succeeded.size}/${names.length}\n`
    )
    if (missing.length > 0) {
      throw new Error(`Endpoints without a successful contract test:\n  ${missing.join('\n  ')}`)
    }
    if (stale.length > 0) {
      throw new Error(`Remove these stale coverage exceptions:\n  ${stale.join('\n  ')}`)
    }
  }
}
