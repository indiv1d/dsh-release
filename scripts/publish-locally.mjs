#!/usr/bin/env node
/**
 * Publish one already-built Fork release from a local machine.
 *
 * The CI build jobs stay on GitHub-hosted runners. This command takes their
 * downloaded artifacts, mirrors the external `@deepseek-ai` packages, publishes
 * the npm tarballs, and uploads the installers and update manifests to Forgejo.
 * It is idempotent: versions already carrying the same bytes are skipped.
 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const SCRIPT_ROOT = resolve(import.meta.dirname, '..')
const MIRROR_SCRIPT = join(SCRIPT_ROOT, 'scripts/mirror-external-deps.mjs')
const PUBLISH_SCRIPT = join(SCRIPT_ROOT, 'scripts/publish-forgejo.mjs')
const UPLOAD_SCRIPT = join(SCRIPT_ROOT, 'scripts/upload-forgejo-generic.mjs')

/**
 * Run one child process and fail with its exit status.
 * @param {string} command - executable.
 * @param {readonly string[]} args - arguments.
 * @param {NodeJS.ProcessEnv} env - child environment.
 * @param {string} [cwd] - working directory.
 * @returns {void}
 */
function run(command, args, env, cwd = SCRIPT_ROOT) {
  const result = spawnSync(command, args, { cwd, env, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} exited with ${String(result.status)}`)
}

/**
 * Read one JSON file.
 * @param {string} path - file path.
 * @returns {unknown} parsed JSON.
 */
function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

/**
 * Read the version from the downloaded release metadata, falling back to a packed tarball name.
 * @param {string} artifacts - artifacts root.
 * @returns {{ version: string, commit?: string, source?: string }} release identity.
 */
export function readReleaseMetadata(artifacts) {
  const metaPath = join(artifacts, 'meta/meta.json')
  if (existsSync(metaPath)) {
    const meta = readJson(metaPath)
    if (typeof meta !== 'object' || meta === null || typeof meta.version !== 'string' || meta.version === '') {
      throw new Error(`${metaPath} does not declare a version`)
    }
    return {
      version: meta.version,
      ...(typeof meta.commit === 'string' ? { commit: meta.commit } : {}),
      ...(typeof meta.source === 'string' ? { source: meta.source } : {}),
    }
  }
  const orderPath = join(artifacts, 'npm/publish-order.txt')
  if (!existsSync(orderPath)) throw new Error(`missing ${metaPath} and ${orderPath}`)
  const first = readFileSync(orderPath, 'utf8').split('\n').find(line => line.endsWith('.tgz'))
  const match = first === undefined ? null : /-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.tgz$/u.exec(first)
  if (match === null || match[1] === undefined) throw new Error(`cannot derive a version from ${orderPath}`)
  return { version: match[1] }
}

/**
 * Require a directory and return it.
 * @param {string} path - candidate directory.
 * @param {string} label - human label for diagnostics.
 * @returns {string} the directory.
 */
function requireDirectory(path, label) {
  if (!existsSync(path) || !statSync(path).isDirectory()) {
    throw new Error(`missing ${label} directory: ${path}; download the matching Actions artifact first`)
  }
  return path
}

/**
 * List regular files directly inside a directory.
 * @param {string} directory - directory to inspect.
 * @returns {string[]} file names.
 */
function listFiles(directory) {
  return readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => entry.name)
    .sort()
}

/**
 * Require one file name matching a pattern and label.
 * @param {readonly string[]} files - file names.
 * @param {RegExp} pattern - required pattern.
 * @param {string} label - human label.
 * @returns {string} matched file name.
 */
function requireFile(files, pattern, label) {
  const file = files.find(name => pattern.test(name))
  if (file === undefined) throw new Error(`missing ${label} in the downloaded artifacts`)
  return file
}

/**
 * Hash one file as SHA-256.
 * @param {string} path - file path.
 * @returns {Promise<string>} lowercase hex digest.
 */
async function sha256(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

/**
 * Validate the downloaded artifact layout and return the paths the publisher needs.
 * @param {string} artifacts - artifacts root.
 * @returns {{
 *   npm: string, native: string, vendor: string, windows: string, macos: string,
 *   windowsFiles: string[], macosFiles: string[],
 * }} required paths and file names.
 */
export function discoverArtifacts(artifacts) {
  const npm = requireDirectory(join(artifacts, 'npm'), 'npm-tarballs/npm')
  const native = requireDirectory(join(artifacts, 'npm-native'), 'npm-tarballs/npm-native')
  const vendor = requireDirectory(join(artifacts, 'npm-vendor'), 'npm-tarballs/npm-vendor')
  const windows = requireDirectory(join(artifacts, 'windows'), 'windows-installer')
  const macos = requireDirectory(join(artifacts, 'macos'), 'macos-installer')
  const windowsFiles = listFiles(windows)
  const macosFiles = listFiles(macos)
  if (windowsFiles.filter(name => name.endsWith('.exe')).length !== 1) {
    throw new Error(`expected exactly one Windows EXE in ${windows}`)
  }
  requireFile(windowsFiles, /^latest\.yml$/u, 'latest.yml')
  if (macosFiles.filter(name => name.endsWith('.dmg')).length !== 1) {
    throw new Error(`expected exactly one macOS DMG in ${macos}`)
  }
  if (macosFiles.filter(name => name.endsWith('.zip')).length !== 1) {
    throw new Error(`expected exactly one macOS ZIP in ${macos}`)
  }
  requireFile(macosFiles, /^latest-mac\.yml$/u, 'latest-mac.yml')
  if (listFiles(npm).filter(name => name.endsWith('.tgz')).length === 0) {
    throw new Error(`no npm tarballs in ${npm}`)
  }
  return { npm, native, vendor, windows, macos, windowsFiles, macosFiles }
}

/**
 * Write a release BUILD.txt and SHA256SUMS beside the uploaded files.
 * @param {string} release - release directory.
 * @param {{ version: string, commit?: string, source?: string }} metadata - release identity.
 * @returns {Promise<string[]>} uploaded file names, including SHA256SUMS.
 */
async function sealRelease(release, metadata) {
  writeFileSync(join(release, 'BUILD.txt'), [
    `version: ${metadata.version}`,
    `commit: ${metadata.commit ?? 'unknown'}`,
    `source: ${metadata.source ?? 'unknown'}`,
    `published at: ${new Date().toISOString()}`,
    'published from: local machine',
    '',
  ].join('\n'))
  const names = listFiles(release).filter(name => name !== 'SHA256SUMS')
  const lines = []
  for (const name of names) lines.push(`${await sha256(join(release, name))}  ${name}`)
  writeFileSync(join(release, 'SHA256SUMS'), `${lines.join('\n')}\n`)
  return listFiles(release)
}

async function main() {
  const { values } = parseArgs({
    options: {
      artifacts: { type: 'string', default: 'artifacts' },
      host: { type: 'string', default: 'https://forgejo.indi.one' },
      owner: { type: 'string', default: 'deepseek-harness' },
      package: { type: 'string', default: 'deepseek-harness' },
      concurrency: { type: 'string', default: '8' },
      token: { type: 'string', default: process.env.FORGEJO_TOKEN ?? '' },
      verify: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
    },
    allowPositionals: false,
  })

  const artifacts = resolve(values.artifacts)
  const host = values.host.replace(/\/+$/u, '')
  const owner = values.owner
  const packageName = values.package
  if (!/^[1-8]$/u.test(values.concurrency)) throw new Error('--concurrency must be an integer from 1 to 8')
  if (!values['dry-run'] && values.token === '') {
    throw new Error('set FORGEJO_TOKEN (write:package) or pass --token')
  }
  const npmRegistry = `${host}/api/packages/${encodeURIComponent(owner)}/npm/`
  const { version, commit, source } = readReleaseMetadata(artifacts)
  const layout = discoverArtifacts(artifacts)
  const external = join(artifacts, 'external')
  const release = join(artifacts, 'release')

  console.log(`Publishing ${version} to ${host} (owner ${owner}, package ${packageName})`)
  console.log(`  npm:      ${npmRegistry}`)
  console.log(`  installers: ${host}/${owner}/-/packages/generic/${packageName}/${version}`)
  console.log(`  npm dirs: ${layout.npm}, ${layout.vendor}, ${layout.native}`)
  console.log(`  installer dirs: ${layout.windows}, ${layout.macos}`)
  if (values['dry-run']) {
    console.log(`Dry run: ${basename(external)} will be mirrored, npm tarballs will be published with concurrency ${values.concurrency}`)
    console.log(`Release files: ${['windows', 'macos', 'npm-tarballs', 'BUILD.txt', 'SHA256SUMS'].join(', ')}`)
    return
  }

  const npmrc = join(artifacts, '.npmrc')
  const hostFragment = host.replace(/^https:\/\//u, '')
  writeFileSync(npmrc, [
    `@deepseek-ai:registry=${npmRegistry}`,
    `//${hostFragment}/api/packages/${encodeURIComponent(owner)}/npm/:_authToken=${values.token}`,
    '',
  ].join('\n'), { mode: 0o600 })
  const env = { ...process.env, NPM_CONFIG_USERCONFIG: npmrc, FORGEJO_TOKEN: values.token }

  try {
    run(process.execPath, [
      MIRROR_SCRIPT,
      '--out', external,
      '--target-registry', npmRegistry,
      '--dir', layout.native,
      '--dir', layout.vendor,
      '--dir', layout.npm,
    ], env)
    run(process.execPath, [
      PUBLISH_SCRIPT,
      '--registry', npmRegistry,
      '--concurrency', values.concurrency,
      '--dir', external,
      '--dir', layout.native,
      '--dir', layout.vendor,
      '--dir', layout.npm,
    ], env)
    if (values.verify) {
      const smoke = join(artifacts, 'smoke')
      rmSync(smoke, { recursive: true, force: true })
      mkdirSync(smoke, { recursive: true })
      writeFileSync(join(smoke, 'package.json'), '{"name":"dsh-local-publish-smoke","private":true}\n')
      run('npm', ['install', '--no-audit', '--no-fund', `@deepseek-ai/dsh@${version}`], env, smoke)
      const bin = join(smoke, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
      const installed = spawnSync(process.execPath, [bin, '--version'], { cwd: smoke, env, encoding: 'utf8' })
      if (installed.status !== 0) throw new Error(`installed dsh --version failed:\n${installed.stdout}${installed.stderr}`)
      if (installed.stdout.trim() !== version) {
        throw new Error(`installed dsh reports ${JSON.stringify(installed.stdout.trim())}, expected ${JSON.stringify(version)}`)
      }
      console.log(`Verified @deepseek-ai/dsh@${version} from Forgejo`)
    }
    rmSync(release, { recursive: true, force: true })
    mkdirSync(release, { recursive: true })
    for (const directory of [layout.windows, layout.macos]) {
      for (const name of listFiles(directory)) copyFileSync(join(directory, name), join(release, name))
    }
    run('tar', ['-czf', join(release, `npm-tarballs-${version}.tar.gz`), '-C', artifacts, 'npm', 'npm-vendor', 'npm-native'], env)
    const releaseFiles = await sealRelease(release, { version, commit, source })
    run(process.execPath, [
      UPLOAD_SCRIPT,
      '--base', `${host}/api/packages/${encodeURIComponent(owner)}/generic`,
      '--package', packageName,
      '--version', version,
      ...releaseFiles.map(name => join(release, name)),
    ], env)
    console.log(`Published ${version}: ${host}/${owner}/-/packages/generic/${packageName}/${version}`)
  } finally {
    rmSync(npmrc, { force: true })
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}
