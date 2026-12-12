#!/usr/bin/env node
/**
 * Upload release files to a Forgejo generic package version.
 *
 * A Forgejo generic package is a versioned file set, which is how installers
 * and checksums are published when the repository has no Forgejo release to
 * attach them to. A file that already exists under the selected version is
 * skipped, so a retried run can finish a partial upload.
 *
 * Each file streams from disk instead of being buffered, and a request that
 * moves no bytes for the stall timeout is retried. The GitHub runner's path to
 * Forgejo is slow enough that a multi-hundred-megabyte installer can outlast an
 * HTTP client's default response-header deadline.
 */
import { createReadStream, statSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { basename } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

/** How many times one file's upload is attempted before the run fails. */
const UPLOAD_ATTEMPTS = 4

/** Shortest retry backoff after a failed attempt. */
const RETRY_BASE_MS = 2_000

/** Abandon a request that receives no response and moves no bytes for this long. */
const STALL_TIMEOUT_MS = 10 * 60 * 1000

/** Bytes of an error response body kept for diagnostics. */
const ERROR_BODY_LIMIT = 16 * 1024

/**
 * Send one streaming PUT and return its response.
 * @param {string} url - absolute file endpoint.
 * @param {string} token - Forgejo access token with package write permission.
 * @param {string} file - local file to upload.
 * @param {{ stallTimeoutMs?: number }} [options] - stall timer override for tests.
 * @returns {Promise<{ status: number, statusText: string, body: string }>} the response.
 */
export function putFile(url, token, file, options = {}) {
  const stallTimeoutMs = options.stallTimeoutMs ?? STALL_TIMEOUT_MS
  const endpoint = new URL(url)
  const size = statSync(file).size
  return new Promise((resolveUpload, rejectUpload) => {
    let settled = false
    const finish = (action, value) => {
      if (settled) return
      settled = true
      action(value)
    }
    const send = endpoint.protocol === 'https:' ? httpsRequest : httpRequest
    const request = send(endpoint, {
      method: 'PUT',
      headers: {
        Authorization: `token ${token}`,
        'Content-Type': 'application/octet-stream',
        'Content-Length': size,
      },
    })
    const stream = createReadStream(file)
    // Inactivity rather than total duration: a slow but live upload keeps the socket busy,
    // while a dead connection or an unanswered request is abandoned and retried.
    request.setTimeout(stallTimeoutMs, () => {
      request.destroy(new Error(`no upload progress for ${stallTimeoutMs} ms`))
    })
    request.on('response', (response) => {
      const chunks = []
      let kept = 0
      response.on('data', (chunk) => {
        if (kept >= ERROR_BODY_LIMIT) return
        const slice = chunk.subarray(0, ERROR_BODY_LIMIT - kept)
        chunks.push(slice)
        kept += slice.length
      })
      response.on('end', () => {
        finish(resolveUpload, {
          status: response.statusCode ?? 0,
          statusText: response.statusMessage ?? '',
          body: Buffer.concat(chunks).toString('utf8'),
        })
        // A registry that answered before the body finished would otherwise keep the socket
        // open waiting for the remaining Content-Length bytes.
        request.destroy()
      })
      response.on('error', error => finish(rejectUpload, error))
      // A registry that already stores the file answers before the body finishes.
      stream.destroy()
    })
    request.on('error', (error) => {
      stream.destroy()
      finish(rejectUpload, error)
    })
    stream.on('error', (error) => {
      request.destroy()
      finish(rejectUpload, error)
    })
    stream.pipe(request)
  })
}

/**
 * Upload one file, retrying a request that did not settle.
 *
 * A retry that meets an existing file (409) counts as skipped: the previous
 * attempt may have landed even though its response never arrived.
 * @param {string} url - absolute file endpoint.
 * @param {string} token - Forgejo access token with package write permission.
 * @param {string} file - local file to upload.
 * @param {{ attempts?: number, backoffMs?: number, stallTimeoutMs?: number }} [options] - retry and stall overrides for tests.
 * @returns {Promise<'uploaded' | 'skipped'>} the outcome.
 * @throws when every attempt stops on a network failure or the server answers with an error.
 */
export async function upload(url, token, file, options = {}) {
  const attempts = options.attempts ?? UPLOAD_ATTEMPTS
  const backoffMs = options.backoffMs ?? RETRY_BASE_MS
  let failure
  for (let tries = 1; tries <= attempts; tries += 1) {
    let retryable = true
    try {
      const response = await putFile(url, token, file, options)
      if (response.status === 409) return 'skipped'
      if (response.status >= 200 && response.status < 300) return 'uploaded'
      const detail = response.body === '' ? '' : `: ${response.body}`
      failure = new Error(`upload ${file} failed with ${response.status} ${response.statusText}${detail}`)
      // A client error repeats the same answer; only server-side failures can settle on retry.
      retryable = response.status >= 500 || response.status === 429
    } catch (error) {
      failure = error
    }
    if (!retryable || tries === attempts) break
    const backoff = backoffMs * 2 ** (tries - 1)
    console.log(`generic: ${basename(file)} attempt ${tries} failed (${failure instanceof Error ? failure.message : String(failure)}), retrying in ${backoff}ms`)
    await sleep(backoff)
  }
  throw failure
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
    const name = basename(file)
    console.log(`generic: uploading ${name} (${String(statSync(file).size)} bytes)`)
    const outcome = await upload(`${endpoint}/${encodeURIComponent(name)}`, values.token, file)
    if (outcome === 'skipped') {
      console.log(`generic: ${name} already present, skipping`)
      skipped += 1
    } else {
      console.log(`generic: ${name} uploaded`)
      uploaded += 1
    }
  }
  console.log(`generic: ${uploaded} uploaded, ${skipped} already present`)
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) await main()
