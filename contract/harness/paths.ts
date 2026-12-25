import { accessSync, constants } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/**
 * Every backend starts by migrating an empty database, which is dominated by
 * fsync. Memory-backed storage makes that cheap without changing what is tested.
 */
const findTemporaryRoot = () => {
  try {
    accessSync('/dev/shm', constants.W_OK)
    return '/dev/shm'
  } catch {
    return os.tmpdir()
  }
}

export const temporaryRoot = findTemporaryRoot()
