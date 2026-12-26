import { type ChildProcess, spawn } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { createDatabase, type TestDatabase } from './database'
import { repoRoot, temporaryRoot } from './paths'

const STARTUP_TIMEOUT_MS = 60_000
const SHUTDOWN_TIMEOUT_MS = 5_000

/** What outlives a server process: its database and its files. */
export interface Storage {
  dataDir: string
  database: TestDatabase
  dispose: () => Promise<void>
}

export interface Backend {
  origin: string
  dataDir: string
  database: TestDatabase
  logs: () => string
  stop: () => Promise<void>
}

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = net.createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo
      probe.close(() => resolve(port))
    })
  })

/**
 * The server under test. Any implementation that honours the documented
 * environment variables can be plugged in through CONTRACT_SERVER_COMMAND.
 */
const serverCommand = () =>
  process.env.CONTRACT_SERVER_COMMAND ??
  `"${process.execPath}" --enable-source-maps "${path.join(repoRoot, 'dist-server/server.js')}"`

/**
 * Only an explicit allowlist reaches the server, so a developer's exported
 * provider keys cannot leak into a run. The dead proxy makes any request that
 * leaves the machine fail immediately instead of reaching a real provider.
 */
const baseEnvironment = (): Record<string, string> => ({
  PATH: process.env.PATH ?? '',
  HOME: process.env.HOME ?? '',
  TZ: 'UTC',
  LANG: 'C.UTF-8',
  NODE_USE_ENV_PROXY: '1',
  HTTP_PROXY: 'http://127.0.0.1:9',
  HTTPS_PROXY: 'http://127.0.0.1:9',
  NO_PROXY: 'localhost,127.0.0.1',
  NODE_ENV: 'production',
  API_ONLY: 'true',
  NEXTAUTH_SECRET: 'contract-suite-session-secret-not-for-production',
  ALLOW_MOCK_PROVIDER: '1',
  ENABLE_APIKEYS: '1',
})

const waitForExit = (child: ChildProcess, timeoutMs: number) =>
  new Promise<boolean>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve(true)
    const timer = setTimeout(() => resolve(false), timeoutMs)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve(true)
    })
  })

export const createStorage = async (): Promise<Storage> => {
  const dataDir = mkdtempSync(path.join(temporaryRoot, 'logicle-contract-'))
  const database = await createDatabase(dataDir)
  const dispose = async () => {
    await database.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
  return { dataDir, database, dispose }
}

/** Starts a server on the given storage, or on a new one that stop() removes. */
export async function startBackend(
  overrides: Record<string, string> = {},
  existing?: Storage,
  cwd = repoRoot
): Promise<Backend> {
  const port = await freePort()
  const origin = `http://localhost:${port}`
  const storage = existing ?? (await createStorage())
  const { dataDir, database } = storage
  const logPath = path.join(dataDir, `server-${port}.log`)
  const logFd = openSync(logPath, 'a')

  // A process group lets stop() reach the real server behind wrapper processes.
  const child = spawn(serverCommand(), {
    cwd,
    shell: true,
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: {
      ...baseEnvironment(),
      PORT: String(port),
      APP_URL: origin,
      DATABASE_URL: database.url,
      FILE_STORAGE_LOCATION: path.join(dataDir, 'files'),
      ...overrides,
    } as unknown as NodeJS.ProcessEnv,
  })
  closeSync(logFd)

  const signalGroup = (signal: NodeJS.Signals) => {
    try {
      process.kill(-(child.pid as number), signal)
    } catch {
      // The group is already gone.
    }
  }
  const logs = () => readFileSync(logPath, 'utf8')

  const stop = async () => {
    signalGroup('SIGTERM')
    if (!(await waitForExit(child, SHUTDOWN_TIMEOUT_MS))) signalGroup('SIGKILL')
    if (!existing) await storage.dispose()
  }

  const deadline = Date.now() + STARTUP_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break
    try {
      const health = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(2_000) })
      if (health.ok) return { origin, dataDir, database, logs, stop }
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }

  const output = logs()
  await stop()
  throw new Error(`Backend did not become healthy at ${origin}\n${output}`)
}
