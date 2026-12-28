// SPDX-License-Identifier: GPL-3.0-or-later
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'

export const RESULT_FILE_LIMIT = 1024 * 1024

// The site serves the original bytes. A repeated key can hide text from
// JSON.parse, which keeps only the last value. In valid JSON each colon
// outside a string represents exactly one member of an object.
function parseUnique(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  let members = 0
  const result = JSON.parse(text, (_, value) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) members += Object.keys(value).length
    return value
  })
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') i++
    else if (text[i] === '"') quoted = !quoted
    else if (!quoted && text[i] === ':') members--
  }
  if (members !== 0) throw new Error('Duplicate JSON member')
  return result
}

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
    try { return { value: parseUnique(bytes), bytes } } catch { throw new Error(`${label} is not valid JSON with unique keys`) }
  } catch (error) {
    // Filesystem errors may include private paths; JSON errors may quote data.
    if (error.code) throw new Error(`Unable to read ${label.toLowerCase()}`)
    throw error
  } finally { await handle?.close() }
}
