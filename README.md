# dsh-release

Manual release pipeline for the `indiv1d/deepseek-harness` fork. GitHub Actions
builds unsigned Desktop installers and the npm tarball set, then publishes both
to [Forgejo](https://forgejo.indi.one/deepseek-harness/-/packages).

The pipeline lives here so the source fork can keep GitHub Actions disabled and
never runs an upstream workflow.

## Prerequisites

- Actions in `indiv1d/deepseek-harness` stay disabled.
- Repository secret `FORGEJO_TOKEN`: a Forgejo access token with the
  `write:package` scope.
- Optional repository variables: `FORGEJO_URL` (default
  `https://forgejo.indi.one`) and `FORGEJO_OWNER` (default
  `deepseek-harness`).
- Optional repository secret `SOURCE_REPOSITORY_TOKEN`: a fine-grained GitHub
  token with read access to the source fork. Only needed when the source
  repository is private or the default `GITHUB_TOKEN` cannot read it.

## Running it

Actions -> **Fork release** -> **Run workflow**.

| Input | Default | Meaning |
| --- | --- | --- |
| `source_repository` | `indiv1d/deepseek-harness` | Repository to build |
| `source_ref` | `fork` | Branch or tag to build |
| `publish` | `true` | Publish to Forgejo after every build succeeds; `false` only retains Actions artifacts |
| `verify_install` | `true` | Install the published version from Forgejo in a clean directory and run `dsh --version` |

The version is read from the source `package.json`; the workflow never rewrites
it. Forgejo keeps npm versions immutable in practice, so publishing changed
content under an existing version fails the run. Either bump the source version
(for example `pnpm run release:dsh 0.2.3-alpha.4-fork.1`) or unpublish the
existing version first:

```sh
# dry run, then delete every @deepseek-ai package at this version
node scripts/delete-forgejo-packages.mjs --type npm --name '@deepseek-ai/*' --version 0.2.3-alpha.4
node scripts/delete-forgejo-packages.mjs --type npm --name '@deepseek-ai/*' --version 0.2.3-alpha.4 --yes
# the generic installer package, when that version was already uploaded
node scripts/delete-forgejo-packages.mjs --type generic --name deepseek-harness --version 0.2.3-alpha.4 --yes
```

## Publishing locally

Generic package uploads stream each file from disk and retry a request that
moves no bytes for ten minutes, so a slow runner link no longer hits an HTTP
client's response-header deadline. A file that already exists is skipped, so a
re-run finishes a partial upload. When the runner's upload path still makes a
build impractical, download the completed build artifacts and publish them from
your own machine:

```sh
gh run download <run-id> -R indiv1d/dsh-release -n npm-tarballs      -D artifacts
gh run download <run-id> -R indiv1d/dsh-release -n windows-installer -D artifacts/windows
gh run download <run-id> -R indiv1d/dsh-release -n macos-installer   -D artifacts/macos
gh run download <run-id> -R indiv1d/dsh-release -n release-meta      -D artifacts/meta

export FORGEJO_TOKEN=...   # write:package
node scripts/publish-locally.mjs --artifacts ./artifacts --concurrency 8
```

The layout is `artifacts/npm`, `artifacts/npm-vendor`, `artifacts/npm-native`,
`artifacts/windows`, `artifacts/macos`, and `artifacts/meta/meta.json`. The
command mirrors external `@deepseek-ai` packages, publishes the npm tarballs,
optionally verifies a clean install with `--verify`, then uploads the
installers, update manifests, tarball archive, `BUILD.txt`, and `SHA256SUMS` to
the generic package. Use `--dry-run` to validate the artifacts without network
writes.

## Publishing an existing build

Publication is a separate reusable workflow, so it can run without rebuilding:

- A build started with `publish=false` keeps its artifacts; dispatch
  **Publish existing build** with that run's ID. Artifacts are retained for 14
  days. Uncheck `verify_install` to skip the clean install check, which is the
  slowest step after publication.
- When the Publish job of a normal run fails, use **Re-run failed jobs** on that
  run. Publication skips packages already carrying identical bytes, so a retry
  is safe.
- `publish.yml` can also be called from another workflow with a `run_id` input.

## What it produces

- **Windows** (`windows-latest`, x64): `deepseek-harness-<version>-win-x64-unsigned.exe`.
- **macOS** (`macos-latest`, Apple Silicon): `deepseek-harness-<version>-mac-arm64-unsigned.dmg`.

Both Desktop installers use the official client profile
(`DSH_CLIENT_BUILD_PROFILE=official`) with official branding while remaining
unsigned.

The Windows and macOS jobs also produce `latest.yml`/`latest-mac.yml`, the
macOS ZIP, and Windows blockmaps. They are uploaded with the installers to the
same generic package, which the Desktop app queries for the newest published
version; no DeepSeek update or policy endpoint is contacted.
- **npm** (`ubuntu-24.04`): every tarball of the `dsh` and `vendor` release
  families plus the `@deepseek-ai/node-addon-system` entry, verified by
  `release:verify-packed-install` before upload.

The publish job uploads:

- npm packages under the `@deepseek-ai` scope to
  `<FORGEJO_URL>/api/packages/<FORGEJO_OWNER>/npm/`;
- a generic package `deepseek-harness@<version>` containing both installers,
  `SHA256SUMS`, `BUILD.txt`, and `npm-tarballs-<version>.tar.gz`.

Because installers point the whole `@deepseek-ai` scope at Forgejo, the job also
mirrors packages the fork does not build, such as
`@deepseek-ai/libreoffice-kit` and its per-platform binaries plus the published
`@deepseek-ai/node-addon-system` platform packages, from the public npm
registry. A published install is then exercised against Forgejo before the
generic package is uploaded.

## Installing

npm:

```ini
# .npmrc
@deepseek-ai:registry=https://forgejo.indi.one/api/packages/deepseek-harness/npm/
```

```sh
npm install -g @deepseek-ai/dsh@<version>
```

The Desktop installers are unsigned: Windows SmartScreen and macOS Gatekeeper
may warn, and automatic updates are not configured. Computer Use packages are
published without their native helper payload, so Computer Use reports the
missing helper instead of running.

Generic package files are downloadable from
`https://forgejo.indi.one/deepseek-harness/-/packages/generic/deepseek-harness/<version>`.
Package visibility defaults to private on first publication; make it public if
downloads should work without a Forgejo account.
