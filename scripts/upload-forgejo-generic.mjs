#!/usr/bin/env node
/**
 * Upload release files to a Forgejo generic package version.
 *
 * A Forgejo generic package is a versioned file set, which is how installers
 * and checksums are published when the repository has no Forgejo release to
 * attach them to. A file that already exists under the selected version is
 * skipped, so a retried run can finish a partial upload.
 */
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { parseArgs } from 'node:util'

/**
 * Upload one file to the selected generic package version.
 * @param {string} url - absolute file endpoint.
 * @param {string} token - Forgejo access token with package write permission.
 * @param {string} file - local file to upload.
 * @returns {Promise<'uploaded' | 'skipped'>} the outcome.
 */
async function upload(url, token, file) {
  const response = await fetch(url, {
    method: 'PUT',
    headers: {
      Authorization: `token ${token}`,
      'Content-Type': 'application/octet-stream',
    },
    body: readFileSync(file),
  })
  if (response.status === 409) return 'skipped'
  if (!response.ok) {
    const detail = await response.text()
    throw new Error(`upload ${file} failed with ${response.status} ${response.statusText}: ${detail}`)
  }
  return 'uploaded'
}

async function main() {
  const { values, positionals } = parseArgs({
    options: {
      base: { type: 'string' },
      package: { type: 'string' },
      version: { type: 'string' },
      token: { type: 'string', default: process.env.FORGEJO_TOKEN ?? '' },
    },
    allowPositionals: true,
  })
  if (values.base === undefined || values.package === undefined || values.version === undefined) {
    throw new Error('usage: upload-forgejo-generic.mjs --base <packages URL> --package <name> --version <version> <file> [file ...]')
  }
  if (values.token === '') throw new Error('FORGEJO_TOKEN must carry package write permission')
  if (positionals.length === 0) throw new Error('no files to upload')
  const base = values.base.replace(/\/+$/u, '')
  const endpoint = `${base}/${encodeURIComponent(values.package)}/${encodeURIComponent(values.version)}`
  let uploaded = 0
  let skipped = 0
  for (const file of positionals) {
    const outcome = await upload(`${endpoint}/${encodeURIComponent(basename(file))}`, values.token, file)
    if (outcome === 'skipped') {
      console.log(`generic: ${basename(file)} already present, skipping`)
      skipped += 1
    } else {
      console.log(`generic: ${basename(file)} uploaded`)
      uploaded += 1
    }
  }
  console.log(`generic: ${uploaded} uploaded, ${skipped} already present`)
}

await main()
