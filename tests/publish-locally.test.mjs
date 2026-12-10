import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { discoverArtifacts, readReleaseMetadata } from '../scripts/publish-locally.mjs'

/**
 * Create a downloaded-artifact layout.
 * @param {{ withMeta?: boolean, withWindowsExe?: boolean }} options - fixture variation.
 * @returns {string} artifacts root.
 */
function fixture({ withMeta = true, withWindowsExe = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-local-publish-'))
  for (const directory of ['npm', 'npm-vendor', 'npm-native', 'windows', 'macos', 'meta']) {
    mkdirSync(join(root, directory), { recursive: true })
  }
  writeFileSync(join(root, 'npm/deepseek-ai-dsh-0.2.3-alpha.4.tgz'), '')
  writeFileSync(join(root, 'npm/publish-order.txt'), 'deepseek-ai-dsh-0.2.3-alpha.4.tgz\n')
  writeFileSync(join(root, 'npm-vendor/deepseek-ai-cordis-1.0.0.tgz'), '')
  writeFileSync(join(root, 'npm-native/deepseek-ai-node-addon-system-0.1.2.tgz'), '')
  if (withWindowsExe) writeFileSync(join(root, 'windows/deepseek-harness-0.2.3-alpha.4-win-x64-unsigned.exe'), '')
  writeFileSync(join(root, 'windows/latest.yml'), '')
  writeFileSync(join(root, 'macos/deepseek-harness-0.2.3-alpha.4-mac-arm64-unsigned.dmg'), '')
  writeFileSync(join(root, 'macos/deepseek-harness-0.2.3-alpha.4-mac-arm64-unsigned.zip'), '')
  writeFileSync(join(root, 'macos/latest-mac.yml'), '')
  if (withMeta) {
    writeFileSync(join(root, 'meta/meta.json'), JSON.stringify({
      version: '0.2.3-alpha.4', commit: 'abcdef0', source: 'fork@example',
    }))
  }
  return root
}

test('validates the downloaded artifact layout', () => {
  const root = fixture()
  try {
    const layout = discoverArtifacts(root)
    assert.equal(layout.windowsFiles.includes('latest.yml'), true)
    assert.equal(layout.macosFiles.includes('latest-mac.yml'), true)
    assert.equal(layout.npm.endsWith('/npm'), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('reads metadata from meta.json and falls back to the tarball name', () => {
  const root = fixture()
  try {
    assert.deepEqual(readReleaseMetadata(root), {
      version: '0.2.3-alpha.4', commit: 'abcdef0', source: 'fork@example',
    })
    rmSync(join(root, 'meta/meta.json'))
    assert.deepEqual(readReleaseMetadata(root), { version: '0.2.3-alpha.4' })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('rejects a missing Windows installer', () => {
  const root = fixture({ withWindowsExe: false })
  try {
    assert.throws(() => discoverArtifacts(root), /exactly one Windows EXE/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
