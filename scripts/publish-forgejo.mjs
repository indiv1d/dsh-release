#!/usr/bin/env node
/**
 * Publish packed release tarballs to an npm-compatible registry.
 *
 * Publication is decided per tarball against the registry: an absent version is
 * uploaded, a version already carrying the same tarball integrity is skipped,
 * and a version carrying different content fails the run. That makes a retry
 * after a partial publication safe without hiding a changed version.
 *
 * The registry is passed explicitly and npm credentials come from the usual
 * user config, so a scoped registry mapping in `.npmrc` is what authenticates
 * the upload.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'

/** Registry codes that answer a write which did not settle instead of rejecting it. */
const TRANSIENT_CODES = ['E409', 'E429', 'E500', 'E502', 'E503', 'E504', 'ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN']

/** How many times one tarball's publish is attempted before the run fails. */
const PUBLISH_ATTEMPTS = 4

/** Shortest retry backoff after a registry write that did not settle. */
const RETRY_BASE_MS = 2_000

/** Parallel npm operations when no explicit limit is selected. */
const DEFAULT_CONCURRENCY = 4

/**
 * Validate the worker count.
 * @param {string | undefined} value - raw `--concurrency` value.
 * @returns {number} the worker count.
 */
export function parseConcurrency(value) {
  if (value === undefined) return DEFAULT_CONCURRENCY
  if (!/^[1-8]$/u.test(value)) throw new Error('--concurrency must be an integer from 1 to 8')
  return Number(value)
}

/**
 * Run one command and keep its output for diagnostics.
 * @param {string} command - executable name.
 * @param {readonly string[]} args - arguments.
 * @returns {import('node:child_process').SpawnSyncReturns<string>} the result.
 */
function run(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8' })
  if (result.error) throw result.error
  return result
}

/**
 * Read the manifest a packed tarball carries.
 * @param {string} tarball - absolute tarball path.
 * @returns {Record<string, unknown>} the package manifest.
 */
export function packedManifest(tarball) {
  const result = run('tar', ['-xOf', tarball, 'package/package.json'])
  if (result.status !== 0) throw new Error(`cannot read ${tarball}:\n${result.stderr}`)
  const manifest = JSON.parse(result.stdout)
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error(`${tarball} does not contain a package manifest`)
  }
  return manifest
}

/**
 * Read the published identity a packed tarball carries.
 * @param {string} tarball - absolute tarball path.
 * @returns {{ name: string, version: string }} the published identity.
 */
export function packedIdentity(tarball) {
  const manifest = packedManifest(tarball)
  if (typeof manifest.name !== 'string' || manifest.name === '' || typeof manifest.version !== 'string' || manifest.version === '') {
    throw new Error(`${tarball} does not declare a package name and version`)
  }
  return { name: manifest.name, version: manifest.version }
}

/**
 * The subresource integrity string npm records for a tarball.
 * @param {string} tarball - absolute tarball path.
 * @returns {string} a `sha512-<base64>` string.
 */
export function integrityOf(tarball) {
  return `sha512-${createHash('sha512').update(readFileSync(tarball)).digest('base64')}`
}

/**
 * Ask the registry for the integrity of one published version.
 * @param {string} name - package name.
 * @param {string} version - package version.
 * @param {string} registry - registry URL.
 * @returns {string | undefined} the recorded integrity, or undefined when absent.
 */
function registryIntegrity(name, version, registry) {
  const result = run('npm', ['view', `${name}@${version}`, 'dist.integrity', '--json', '--registry', registry])
  const output = `${result.stdout}${result.stderr}`
  if (result.status !== 0) {
    if (/E404|404 Not Found|404 page not found/u.test(output)) return undefined
    throw new Error(`npm view ${name}@${version} failed:\n${output}`)
  }
  const parsed = JSON.parse(result.stdout)
  if (typeof parsed !== 'string' || parsed === '') throw new Error(`registry reported no dist.integrity for ${name}@${version}`)
  return parsed
}

/**
 * The npm dist-tag a version publishes under, or undefined for npm's `latest`.
 * @param {string} version - package version.
 * @returns {string | undefined} the inherited channel tag.
 */
export function distTagFor(version) {
  const separator = version.indexOf('-')
  if (separator === -1) return undefined
  const channel = version.slice(separator + 1).split('.')[0]
  return channel === 'alpha' || channel === 'canary' ? channel : 'next'
}

/**
 * Publish one tarball, retrying a registry write that did not settle.
 * @param {string} tarball - absolute tarball path.
 * @param {string} name - package name.
 * @param {string} version - package version.
 * @param {string} registry - registry URL.
 * @param {string | undefined} tag - explicit dist-tag override.
 * @returns {Promise<void>} resolves once the registry carries this version.
 */
async function publishTarball(tarball, name, version, registry, tag) {
  const args = ['publish', tarball, '--registry', registry]
  const selected = tag ?? distTagFor(version)
  if (selected !== undefined) args.push('--tag', selected)
  for (let tries = 1; tries <= PUBLISH_ATTEMPTS; tries += 1) {
    const result = run('npm', args)
    if (result.status === 0) return
    const output = `${result.stdout}${result.stderr}`
    // A reported failure can still have landed; compare integrity before retrying.
    const settled = registryIntegrity(name, version, registry)
    if (settled === integrityOf(tarball)) {
      console.log(`publish: ${name}@${version} landed despite a reported failure, continuing`)
      return
    }
    const transient = TRANSIENT_CODES.some(code => output.includes(`code ${code}`))
    if (tries === PUBLISH_ATTEMPTS || !transient) throw new Error(`npm publish ${name}@${version} failed:\n${output}`)
    const backoff = RETRY_BASE_MS * 2 ** (tries - 1)
    console.log(`publish: ${name}@${version} hit a transient registry failure (attempt ${tries}), retrying in ${backoff}ms`)
    await sleep(backoff)
  }
}

/**
 * List the tarballs of one packed directory in publication order.
 * @param {string} directory - absolute directory holding tarballs.
 * @returns {string[]} absolute tarball paths.
 */
export function listTarballs(directory) {
  const orderFile = join(directory, 'publish-order.txt')
  const names = existsSync(orderFile)
    ? readFileSync(orderFile, 'utf8').split('\n').filter(line => line !== '')
    : readdirSync(directory).filter(name => name.endsWith('.tgz')).sort()
  const tarballs = names.map(name => join(directory, name))
  for (const tarball of tarballs) {
    if (!existsSync(tarball)) throw new Error(`${directory} lists ${tarball}, which does not exist`)
  }
  return tarballs
}

async function main() {
  const { values } = parseArgs({
    options: {
      registry: { type: 'string' },
      dir: { type: 'string', multiple: true },
      tag: { type: 'string' },
      concurrency: { type: 'string' },
    },
    allowPositionals: false,
  })
  if (values.registry === undefined || values.dir === undefined || values.dir.length === 0) {
    throw new Error('usage: publish-forgejo.mjs --registry <url> --dir <packed directory> [--dir ...] [--tag <tag>] [--concurrency 1-8]')
  }
  const concurrency = parseConcurrency(values.concurrency)
  const tarballs = values.dir.flatMap(directory => listTarballs(resolve(directory)))
  const total = tarballs.length
  let next = 0
  let published = 0
  let skipped = 0
  let failure
  const worker = async () => {
    for (;;) {
      if (failure !== undefined) return
      const index = next
      next += 1
      if (index >= total) return
      const tarball = tarballs[index]
      const progress = `[${String(index + 1)}/${String(total)}]`
      try {
        const { name, version } = packedIdentity(tarball)
        const local = integrityOf(tarball)
        const remote = registryIntegrity(name, version, values.registry)
        if (remote !== undefined) {
          if (remote !== local) {
            throw new Error(`${name}@${version} is already published with different content\n  registry: ${remote}\n  packed:   ${local}`)
          }
          console.log(`publish: ${progress} ${name}@${version} already published, skipping`)
          skipped += 1
          continue
        }
        await publishTarball(tarball, name, version, values.registry, values.tag)
        console.log(`publish: ${progress} ${name}@${version} published`)
        published += 1
      } catch (error) {
        failure ??= error
        return
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, total) }, () => worker()))
  if (failure !== undefined) throw failure
  console.log(`publish: ${published} published, ${skipped} already present`)
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) await main()
