# Releasing

The CLI ships two ways, both driven by the same version number:

| Channel | Artifact | Source of truth |
| --- | --- | --- |
| npm | `@etemaro/cli@<version>` | `packages/cli/package.json` |
| Homebrew | `Formula/etemaro.rb` in `romankurnovskii/homebrew-awesome-brew` | the npm tarball |

## Cut a release

```bash
# 1. everything merged, main green, working tree clean
git checkout main && git pull

# 2. bump every published package, then the tag
node -e "
const fs=require('fs');
for (const [p,v] of [['package.json','4.x.0'],['packages/cli/package.json','4.x.0'],['packages/daemon/package.json','4.x.0'],['packages/core/package.json','2.x.0']]) {
  const j=JSON.parse(fs.readFileSync(p,'utf8')); j.version=v; fs.writeFileSync(p,JSON.stringify(j,null,2)+'\n');
}"
git commit -am "chore(release): bump version to 4.x.0"
git tag -a v4.x.0 -m "v4.x.0"
git push origin main --follow-tags
```

The `v*` tag starts `.github/workflows/release-cli.yml`, which builds the web
console, bundles `dist/web` into the CLI package, publishes to npm and creates a
GitHub release with `Cli.cjs`.

The workflow reads the version from `packages/cli/package.json` (`VERSION`) and:

1. skips the npm publish if `@etemaro/cli@$VERSION` is already on the registry;
2. otherwise runs `npm publish --access public` **in `packages/cli`** (OIDC trusted
   publishing, no token — see [npm publishing](#npm-publishing-oidc-trusted-publishing));
3. creates the GitHub release for `tag_name: v$VERSION` with `Cli.cjs` attached.

Because the tag name is derived from `packages/cli/package.json`, the tag and the
package version must agree: a tag `v4.x.0` must accompany a committed
`packages/cli/package.json` at `4.x.0`. Steps 2 and 3 are both guarded by the
version check, so if the publish starts from a `workflow_dispatch` run on `main`
and the release step fails, a later tag push sees the version on npm and skips
**both** steps — create that release by hand (see
[Troubleshooting](#troubleshooting)).

Verify the published artifacts:

```bash
npm view @etemaro/cli version
cd packages/cli && npm pack --dry-run   # dist/web/index.html must be listed
```

## Homebrew formula

The formula is **hand-maintained** — `scripts/update_casks.py` wipes `Casks/` and
`Formula/` each run and only keeps the entries listed under `skip` in
`formula.json`. Keep `etemaro.rb` in that `skip` list.

After npm publishes, update the formula in the tap:

```ruby
url "https://registry.npmjs.org/@etemaro/cli/-/cli-4.x.0.tgz"
sha256 "<sha256 of the npm tarball>"
```

```bash
curl -sL https://registry.npmjs.org/@etemaro/cli/-/cli-4.x.0.tgz | shasum -a 256
brew install --build-from-source romankurnovskii/awesome-brew/etemaro
etemaro --version
```

The formula installs the tarball, strips `devDependencies` (they point at
workspace packages that are not on npm), runs `npm install --omit=dev`, and
symlinks `dist/Cli.cjs`. Do not copy `dist/` alone — the CLI needs `ws`.

## npm publishing (OIDC trusted publishing)

`release-cli.yml` publishes with **npm OIDC trusted publishing**. There is no
`NPM_TOKEN` secret to store, rotate or expire: GitHub mints a short-lived OIDC
token for the job and npm trusts it.

Requirements, all of which must hold for a publish to work:

- **Trusted publisher on npmjs** for `@etemaro/cli`: GitHub Actions,
  organization/user `romankurnovskii`, repository `etemaro`, workflow filename
  `release-cli.yml`, environment blank, permission **allow `npm publish`**.
  Change any of those four and the publish fails with the scoped-package 404
  (`E404 Not Found - PUT https://registry.npmjs.org/@etemaro%2fcli` — npm hides
  auth failures for scoped packages behind 404).
- **Workflow permissions:** `id-token: write` (plus `contents: write` for the
  GitHub release). Already set in `release-cli.yml`.
- **Node 24** in the workflow. OIDC trusted publishing needs npm **≥ 11.5.2**;
  Node 22 ships npm 10, which silently skips OIDC and fails with `ENEEDAUTH`
  instead of publishing. Do not pin `node-version` back to 22.
- **`repository` metadata in `packages/cli/package.json`**
  (`"repository": { "type": "git", "url": "git+https://github.com/romankurnovskii/etemaro.git", "directory": "packages/cli" }`).
  npm rejects a publish from CI without it (`E422` / "Automatic provenance
  generation … requires repository") or drops the provenance attestation. The
  published tarball's `gitHead` is the commit the workflow ran on, and the
  provenance attestation is visible via
  `npm view @etemaro/cli@<version> dist.attestations`.
- Publish must run **from `packages/cli`** (`working-directory: packages/cli`),
  because provenance derives the package path from the repository URL.

The GitHub release step uses the `GH_TOKEN` repository secret for
`softprops/action-gh-release` and passes `tag_name: v$VERSION`; without
`tag_name` it fails with `GitHub Releases requires a tag`.

If a publish ever needs a manual fix, do not add a token back: fix the trusted
publisher / Node version / metadata first, then re-run. A version that is
already on npm cannot be republished and makes the workflow skip the release
step too — create that release manually:

```bash
gh release create v4.x.0 --repo romankurnovskii/etemaro \
  --title "v4.x.0" --generate-notes \
  packages/cli/dist/Cli.cjs   # optional; must be built first
```

Re-run a failed job whose version is still unpublished with `gh run rerun <run-id>`
(no re-tag needed — the tag still points at the release commit).

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| `404 ... is not in this registry` on publish | trusted publisher on npmjs does not match the workflow (repo / workflow filename / permission) or the package has no trusted publisher configured |
| `ENEEDAUTH` / OIDC never attempted | npm < 11.5.2 in the runner — check `node -v` / `npm -v`; must be Node 24 |
| `E422` / provenance warning on publish | `repository` metadata missing from `packages/cli/package.json`, or publish was not run from `packages/cli` |
| `GitHub Releases requires a tag` | release step ran without `tag_name` — it must pass `tag_name: v$VERSION` |
| Release page missing after a successful publish | the version was already on npm when the workflow ran, so the release step was skipped — create it with `gh release create` |
| `dist/web` missing from the tarball | `apps/web` was not built first — the root `build` script does this |
| Formula installs but `etemaro` cannot find `ws` | `dist/` was copied without `npm install --omit=dev` |
