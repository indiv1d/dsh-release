import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { distTagFor, integrityOf, listTarballs, packedIdentity, packedManifest } from '../scripts/publish-forgejo.mjs'
import { externalReferences } from '../scripts/mirror-external-deps.mjs'

/**
 * Create a throwaway packed tarball.
 * @param {{ name: string, version: string }} manifest - package identity.
 * @returns {{ root: string, tarball: string }} the directory and tarball path.
 */
function fixture(manifest) {
  const root = mkdtempSync(join(tmpdir(), 'publish-forgejo-'))
  mkdirSync(join(root, 'package'))
  writeFileSync(join(root, 'package/package.json'), JSON.stringify(manifest))
  const tarball = join(root, 'package.tgz')
  execFileSync('tar', ['-czf', tarball, '-C', root, 'package'])
  return { root, tarball }
}

test('distTagFor follows the release channel of a prerelease', () => {
  assert.equal(distTagFor('1.2.3'), undefined)
  assert.equal(distTagFor('0.2.3-alpha.4'), 'alpha')
  assert.equal(distTagFor('1.0.0-canary.2'), 'canary')
  assert.equal(distTagFor('1.0.0-beta.1'), 'next')
})

test('packedIdentity and integrityOf read the packed tarball', () => {
  const { root, tarball } = fixture({ name: '@deepseek-ai/dsh-test', version: '0.2.3-alpha.4' })
  try {
    assert.deepEqual(packedIdentity(tarball), { name: '@deepseek-ai/dsh-test', version: '0.2.3-alpha.4' })
    assert.match(integrityOf(tarball), /^sha512-/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('listTarballs honors the recorded publication order', () => {
  const root = mkdtempSync(join(tmpdir(), 'publish-forgejo-order-'))
  try {
    for (const name of ['second.tgz', 'first.tgz']) writeFileSync(join(root, name), '')
    writeFileSync(join(root, 'publish-order.txt'), 'second.tgz\nfirst.tgz\n')
    assert.deepEqual(listTarballs(root).map(path => path.slice(root.length + 1)), ['second.tgz', 'first.tgz'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('externalReferences lists only scope packages the packed set lacks', () => {
  const manifests = [
    { name: '@deepseek-ai/dsh', dependencies: { '@deepseek-ai/dsh-core': '1.0.0', '@deepseek-ai/libreoffice-kit': '0.2.4', zod: '4.0.0' } },
    { name: '@deepseek-ai/dsh-core', dependencies: { '@deepseek-ai/dsh-util': '1.0.0' } },
  ]
  assert.deepEqual(externalReferences(manifests, new Set(['@deepseek-ai/dsh', '@deepseek-ai/dsh-core'])), [
    { name: '@deepseek-ai/libreoffice-kit', range: '0.2.4' },
    { name: '@deepseek-ai/dsh-util', range: '1.0.0' },
  ])
})

test('packedManifest keeps the full manifest', () => {
  const { root, tarball } = fixture({ name: '@deepseek-ai/dsh-test', version: '1.0.0', dependencies: { zod: '4.0.0' } })
  try {
    assert.deepEqual(packedManifest(tarball).dependencies, { zod: '4.0.0' })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
