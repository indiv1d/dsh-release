import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { upload } from '../scripts/upload-forgejo-generic.mjs'

/**
 * Start a loopback registry endpoint for one upload.
 * @param {import('node:http').RequestListener} handler - request handler.
 * @returns {Promise<{ url: string, close: () => Promise<void> }>} the endpoint and its shutdown.
 */
async function loopback(handler) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('loopback server has no port')
  return {
    url: `http://127.0.0.1:${String(address.port)}/generic/deepseek-harness/0.3.0-rc.1/artifact.bin`,
    async close() {
      server.closeAllConnections()
      await new Promise((resolveClose, rejectClose) => {
        server.close(error => error === undefined ? resolveClose(undefined) : rejectClose(error))
      })
    },
  }
}

/**
 * Write one throwaway artifact.
 * @param {string} content - file bytes.
 * @returns {{ root: string, file: string }} the temporary directory and file.
 */
function fixture(content) {
  const root = mkdtempSync(join(tmpdir(), 'upload-forgejo-'))
  const file = join(root, 'artifact.bin')
  writeFileSync(file, content)
  return { root, file }
}

test('streams the file with its length and token', async () => {
  const { root, file } = fixture('release-bytes')
  const captured = Promise.withResolvers()
  const server = await loopback((request, response) => {
    const chunks = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('end', () => {
      captured.resolve({
        method: request.method,
        authorization: request.headers.authorization,
        length: request.headers['content-length'],
        body: Buffer.concat(chunks).toString(),
      })
      response.writeHead(200)
      response.end('{"ok":true}')
    })
  })
  try {
    assert.equal(await upload(server.url, 'secret-token', file, { attempts: 1, stallTimeoutMs: 5_000 }), 'uploaded')
    assert.deepEqual(await captured.promise, {
      method: 'PUT',
      authorization: 'token secret-token',
      length: '13',
      body: 'release-bytes',
    })
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('treats an existing file as skipped', async () => {
  const { root, file } = fixture('already-published')
  const server = await loopback((request, response) => {
    request.resume()
    response.writeHead(409)
    response.end('conflict')
  })
  try {
    assert.equal(await upload(server.url, 'secret-token', file, { attempts: 1, stallTimeoutMs: 5_000 }), 'skipped')
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('retries a server failure and settles on the next attempt', async () => {
  const { root, file } = fixture('retry-me')
  let calls = 0
  const server = await loopback((request, response) => {
    request.resume()
    request.on('end', () => {
      calls += 1
      response.writeHead(calls === 1 ? 503 : 201)
      response.end()
    })
  })
  try {
    assert.equal(await upload(server.url, 'secret-token', file, { attempts: 2, backoffMs: 0, stallTimeoutMs: 5_000 }), 'uploaded')
    assert.equal(calls, 2)
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('does not retry a client rejection', async () => {
  const { root, file } = fixture('forbidden')
  let calls = 0
  const server = await loopback((request, response) => {
    request.resume()
    request.on('end', () => {
      calls += 1
      response.writeHead(403)
      response.end('denied')
    })
  })
  try {
    await assert.rejects(
      upload(server.url, 'secret-token', file, { attempts: 3, backoffMs: 0, stallTimeoutMs: 5_000 }),
      /upload .* failed with 403 Forbidden: denied/u,
    )
    assert.equal(calls, 1)
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('abandons a request that stops making progress', async () => {
  const { root, file } = fixture('stalled')
  const server = await loopback((request) => {
    request.resume()
  })
  try {
    await assert.rejects(
      upload(server.url, 'secret-token', file, { attempts: 1, stallTimeoutMs: 100 }),
      /no upload progress for 100 ms/u,
    )
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})
