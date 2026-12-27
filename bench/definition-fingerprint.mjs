// SPDX-License-Identifier: GPL-3.0-or-later

/** Install the browser validator, or fingerprint extracted archive records. */
export async function installDefinitionValidator(archiveRecords, imageDimensions = {}) {
  // JMdict's glossary contains strings and structured-content nodes. Check the
  // returned data after stopping the clock; never create a popup or DOM renderer.
  const isImage = value => value.type === 'image' || value.tag === 'img'
  const hasContent = value => {
    if (typeof value === 'string') return value.trim().length > 0
    if (Array.isArray(value)) return value.some(hasContent)
    if (!value || typeof value !== 'object') return false
    if (value.type === 'text') return typeof value.text === 'string' && hasContent(value.text)
    if (isImage(value)) return typeof value.path === 'string' && value.path.trim().length > 0
    return hasContent(value.content)
  }
  // Equal-ranked definitions may move. Keep their readings, duplicate counts,
  // and the order of content inside each glossary in the fingerprint.
  const definitionKey = (readings, glossary) => JSON.stringify([readings.sort(), glossary], (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value)
  const mapGlossary = (value, transform) => {
    if (Array.isArray(value)) return value.map(item => mapGlossary(item, transform))
    if (!value || typeof value !== 'object') return value
    if (Object.hasOwn(value, 'content')) return { ...value, content: mapGlossary(value.content, transform) }
    return transform(value)
  }
  const materializeGlossary = (glossary, imageDimensions) => mapGlossary(glossary, value => {
    if (value.type === 'text') return value.text
    if (isImage(value)) {
      const [width, height] = Object.hasOwn(imageDimensions, value.path) ? imageDimensions[value.path] : [0, 0]
      const target = { ...value, width, height }
      delete target.preferredWidth
      delete target.preferredHeight
      if (typeof value.width === 'number') target.preferredWidth = value.width
      if (typeof value.height === 'number') target.preferredHeight = value.height
      return target
    }
    return value
  })
  // When the source has no dimensions, Manabitan's token reader can leave
  // all size fields absent. The resolved importer represents that as 0 × 0.
  const normalizeUnspecifiedSize = value => isImage(value) &&
    !['width', 'height', 'preferredWidth', 'preferredHeight'].some(key => Object.hasOwn(value, key))
    ? { ...value, width: 0, height: 0 } : value
  const fingerprint = async (expression, definitions) => {
    if (!definitions.length) throw new Error(`Lookup returned no definition for ${expression}`)
    const bytes = new TextEncoder().encode(JSON.stringify(definitions.sort()))
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
    const definitionSha256 = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
    return { definitionCount: definitions.length, definitionSha256 }
  }
  const evidence = async (lookup, entryCount, definitions) => {
    const result = { probe: lookup.term, entryCount, ...await fingerprint(lookup.expectedExpression, definitions) }
    const expected = lookup.expectedFingerprint
    if (expected && (expected.definitionCount !== result.definitionCount || expected.definitionSha256 !== result.definitionSha256)) {
      throw new Error(`Lookup definitions do not match the locked archive for ${lookup.expectedExpression}`)
    }
    return result
  }
  if (archiveRecords !== undefined) {
    const fingerprints = Object.create(null)
    for (const [expression, records] of Object.entries(archiveRecords)) {
      const rawDefinitions = []
      const noMetadataDefinitions = []
      const resolvedDefinitions = []
      for (const record of records) {
        if (hasContent(record.glossary)) {
          rawDefinitions.push(definitionKey([record.reading || expression], record.glossary))
          noMetadataDefinitions.push(definitionKey([record.reading || expression], materializeGlossary(record.glossary, {})))
          resolvedDefinitions.push(definitionKey([record.reading || expression], materializeGlossary(record.glossary, imageDimensions)))
        }
      }
      fingerprints[expression] = {
        raw: await fingerprint(expression, rawDefinitions),
        noMetadata: await fingerprint(expression, noMetadataDefinitions),
        resolved: await fingerprint(expression, resolvedDefinitions),
      }
    }
    return fingerprints
  }
  globalThis.__yomitanBenchmarkDefinitionEvidence = (response, lookup) => {
    if (lookup.projectId === 'hachidori') {
      if (response?.ok !== true || response.error) throw new Error(response?.error || 'No lookup response')
      const entries = response.results
      if (!Array.isArray(entries)) throw new Error('Lookup entries are missing')
      const definitions = []
      for (const { term } of entries) {
        if (term?.expression !== lookup.expectedExpression) continue
        for (const { dictionary, glossary } of term.glossaries ?? []) {
          if (dictionary !== lookup.title || typeof glossary !== 'string') continue
          const content = JSON.parse(glossary)
          if (hasContent(content)) definitions.push(definitionKey([term.reading || term.expression], content))
        }
      }
      return evidence(lookup, entries.length, definitions)
    }
    if (!response || response.error) throw new Error(JSON.stringify(response?.error ?? 'No lookup response'))
    const entries = response.result?.dictionaryEntries
    if (!Array.isArray(entries)) throw new Error('Lookup entries are missing')
    const definitions = []
    for (const entry of entries) {
      for (const definition of entry.definitions ?? []) {
        if (definition.dictionary !== lookup.title || !hasContent(definition.entries)) continue
        const readings = (definition.headwordIndices ?? []).flatMap(index => {
          const word = entry.headwords?.[index]
          return word?.term === lookup.expectedExpression ? [word.reading || word.term] : []
        })
        if (readings.length) {
          const glossary = lookup.projectId === 'manabitan' ? mapGlossary(definition.entries, normalizeUnspecifiedSize) : definition.entries
          definitions.push(definitionKey(readings, glossary))
        }
      }
    }
    return evidence(lookup, entries.length, definitions)
  }
}
