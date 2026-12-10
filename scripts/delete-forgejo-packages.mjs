#!/usr/bin/env node
/**
 * Delete Forgejo package versions selected by type, name globs and version globs.
 *
 * Deletion is a dry run unless --yes is given. The list endpoint returns one
 * entry per version, so filtering happens client-side before any DELETE. This
 * is the supported way to reuse a version: Forgejo keeps published versions
 * immutable, so changed content must be unpublished first.
 */
import { parseArgs } from 'node:util'

/**
 * Convert a shell-style glob into an anchored regular expression.
 * @param {string} glob - pattern such as `@deepseek-ai/*`.
 * @returns {RegExp} anchored matcher.
 */
function globToRegExp(glob) {
  let source = '^'
  for (const character of glob) {
    if (character === '*') source += '.*'
    else if (character === '?') source += '.'
    else source += character.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  }
  return new RegExp(`${source}$`, 'u')
}

/**
 * Whether a value matches any of the patterns.
 * @param {readonly string[]} patterns - globs.
 * @param {string} value - candidate.
 * @returns {boolean} true when one pattern matches.
 */
function matchesAny(patterns, value) {
  return patterns.some(pattern => globToRegExp(pattern).test(value))
}

async function main() {
  const { values } = parseArgs({
    options: {
      host: { type: 'string', default: 'https://forgejo.indi.one' },
      owner: { type: 'string', default: 'deepseek-harness' },
      type: { type: 'string', default: 'npm' },
      name: { type: 'string', multiple: true },
      version: { type: 'string', multiple: true },
      token: { type: 'string', default: process.env.FORGEJO_TOKEN ?? '' },
      'all-packages': { type: 'boolean', default: false },
      yes: { type: 'boolean', default: false },
    },
    allowPositionals: false,
  })

  const names = values.name ?? []
  const versions = values.version ?? ['*']
  if (!values['all-packages'] && names.length === 0) {
    throw new Error('Select packages with --name <glob> (repeatable) or --all-packages.')
  }
  if (values.yes && values.token === '') {
    throw new Error('Deletion requires FORGEJO_TOKEN with the write:package scope.')
  }

  const host = values.host.replace(/\/+$/u, '')
  const owner = encodeURIComponent(values.owner)
  const headers = { accept: 'application/json', 'user-agent': 'forgejo-package-cleanup' }
  if (values.token !== '') headers.authorization = `token ${values.token}`

  const selected = []
  for (let page = 1; ; page += 1) {
    const url = `${host}/api/v1/packages/${owner}?type=${encodeURIComponent(values.type)}&page=${page}&limit=50`
    const response = await fetch(url, { headers })
    if (!response.ok) throw new Error(`listing packages failed: ${response.status} ${await response.text()}`)
    const entries = await response.json()
    if (!Array.isArray(entries) || entries.length === 0) break
    for (const entry of entries) {
      if (values['all-packages'] || matchesAny(names, entry.name)) {
        if (matchesAny(versions, entry.version)) selected.push(entry)
      }
    }
    if (entries.length < 50) break
  }

  console.log(`Matched ${selected.length} ${values.type} package version(s).`)
  for (const entry of selected) console.log(`  ${entry.type} ${entry.name}@${entry.version}`)
  if (selected.length === 0) return
  if (!values.yes) {
    console.log('Dry run. Re-run with --yes to delete these versions.')
    return
  }

  let deleted = 0
  let missing = 0
  let failed = 0
  for (const entry of selected) {
    const url = `${host}/api/v1/packages/${owner}/${encodeURIComponent(entry.type)}/${encodeURIComponent(entry.name)}/${encodeURIComponent(entry.version)}`
    const response = await fetch(url, { method: 'DELETE', headers })
    if (response.status === 204) {
      deleted += 1
      console.log(`deleted ${entry.name}@${entry.version}`)
    } else if (response.status === 404) {
      missing += 1
      console.log(`missing ${entry.name}@${entry.version}`)
    } else {
      failed += 1
      console.error(`failed ${entry.name}@${entry.version}: ${response.status} ${await response.text()}`)
    }
  }
  console.log(`Deleted ${deleted}, already missing ${missing}, failed ${failed}.`)
  if (failed > 0) process.exitCode = 1
}

await main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
