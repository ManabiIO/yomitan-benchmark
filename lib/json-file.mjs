// SPDX-License-Identifier: GPL-3.0-or-later
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'

export const RESULT_FILE_LIMIT = 1024 * 1024

/** Read a bounded regular file once, retaining the exact bytes that were parsed. */
export async function readJsonFile(file, { limit = RESULT_FILE_LIMIT, label = 'Result' } = {}) {
  let handle
  const checkSize = stat => {
    if (!stat.isFile() || stat.size > limit) {
      throw new Error(`${label} must be a regular JSON file no larger than ${limit / 1024 / 1024} MiB`)
    }
  }
  try {
    checkSize(await lstat(file))
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    checkSize(await handle.stat())
    const buffer = Buffer.alloc(64 * 1024)
    const chunks = []
    let size = 0
    while (true) {
      const { bytesRead } = await handle.read(buffer)
      if (!bytesRead) break
      size += bytesRead
      if (size > limit) throw new Error(`${label} exceeds its size limit`)
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)))
    }
    const bytes = Buffer.concat(chunks)
    try { return { value: JSON.parse(bytes.toString('utf8')), bytes } } catch { throw new Error(`${label} is not valid JSON`) }
  } catch (error) {
    // Filesystem errors may include private paths; JSON errors may quote data.
    if (error.code) throw new Error(`Unable to read ${label.toLowerCase()}`)
    throw error
  } finally { await handle?.close() }
}
