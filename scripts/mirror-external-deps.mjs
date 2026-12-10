#!/usr/bin/env node
/**
 * Mirror the external `@deepseek-ai` dependencies of a packed release set.
 *
 * Users point the whole `@deepseek-ai` scope at the Forgejo registry, so every
 * package that scope resolves must exist there — including packages the fork
 * does not build, such as `@deepseek-ai/libreoffice-kit` and its per-platform
 * binaries. This script walks the packed manifests, downloads the referenced
 * packages from the public npm registry, follows their own `@deepseek-ai`
 * dependencies, and stages the tarballs for publication.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import { listTarballs, packedManifest } from './publish-forgejo.mjs'

/** Manifest sections that make npm resolve another package. */
const SECTIONS = ['dependencies', 'optionalDependencies', 'peerDependencies']

/**
 * Collect `@deepseek-ai` references that the packed set does not itself contain.
 * @param {readonly Record<string, unknown>[]} manifests - manifest of every packed tarball.
 * @param {ReadonlySet<string>} known - package names the packed set contains.
 * @returns {{ name: string, range: string }[]} unresolved references.
 */
export function externalReferences(manifests, known) {
  const references = []
  const seen = new Set()
  for (const manifest of manifests) {
    for (const section of SECTIONS) {
      const dependencies = manifest[section]
      if (dependencies === null || typeof dependencies !== 'object' || Array.isArray(dependencies)) continue
      for (const [name, range] of Object.entries(dependencies)) {
        if (!name.startsWith('@deepseek-ai/') || known.has(name) || typeof range !== 'string') continue
        const key = `${name}\u0000${range}`
        if (seen.has(key)) continue
        seen.add(key)
        references.push({ name, range })
      }
    }
  }
  return references
}

/**
 * Download one package version from the public registry.
 * @param {string} name - package name.
 * @param {string} range - version range from the referencing manifest.
 * @param {string} output - absolute staging directory.
 * @param {string} registry - public registry to read.
 * @returns {string | undefined} the downloaded tarball, or undefined when the registry does not carry it.
 */
function pack(name, range, output, registry) {
  const result = spawnSync('npm', ['pack', `${name}@${range}`, '--pack-destination', output, '--registry', registry], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    // Ignore any registry mapping written for the publication step: this step reads npmjs.
    env: { ...process.env, NPM_CONFIG_USERCONFIG: '/dev/null', NPM_CONFIG_REGISTRY: registry },
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    const detail = `${result.stdout}${result.stderr}`
    if (/E404|404 Not Found|404 page not found/u.test(detail)) return undefined
    throw new Error(`npm pack ${name}@${range} failed:\n${detail}`)
  }
  const filename = result.stdout.trim().split(/\r?\n/u).filter(line => line !== '').at(-1)
  if (filename === undefined) throw new Error(`npm pack ${name}@${range} reported no filename`)
  return join(output, filename)
}

async function main() {
  const { values } = parseArgs({
    options: {
      out: { type: 'string', default: 'dist/npm-external' },
      dir: { type: 'string', multiple: true },
      registry: { type: 'string', default: 'https://registry.npmjs.org' },
    },
    allowPositionals: false,
  })
  if (values.dir === undefined || values.dir.length === 0) {
    throw new Error('usage: mirror-external-deps.mjs --out <directory> --dir <packed directory> [--dir ...]')
  }
  const output = resolve(values.out)
  mkdirSync(output, { recursive: true })
  const manifests = []
  const known = new Set()
  for (const directory of values.dir) {
    for (const tarball of listTarballs(resolve(directory))) {
      const manifest = packedManifest(tarball)
      manifests.push(manifest)
      if (typeof manifest.name === 'string') known.add(manifest.name)
    }
  }
  const queue = externalReferences(manifests, known)
  let mirrored = 0
  while (queue.length > 0) {
    const { name, range } = queue.shift()
    if (known.has(name)) continue
    const tarball = pack(name, range, output, values.registry)
    if (tarball === undefined) {
      console.warn(`mirror: ${name}@${range} is not on the public registry; relying on an optional dependency`)
      known.add(name)
      continue
    }
    if (!existsSync(tarball)) throw new Error(`npm pack reported ${tarball}, which does not exist`)
    const manifest = packedManifest(tarball)
    known.add(manifest.name)
    mirrored += 1
    console.log(`mirror: ${manifest.name}@${manifest.version} staged`)
    queue.push(...externalReferences([manifest], known))
  }
  console.log(`mirror: ${mirrored} external package(s) staged in ${values.out}`)
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) await main()
