# Releasing

Maintainer notes. Publishing is driven by a tag, so a release is three commands and no local
`npm publish`.

## One-time setup

**npm (once per package).** On <https://www.npmjs.com/package/dsh-freehand> → *Settings* →
*Publishing access* → *Trusted Publishers* → *Add trusted publisher*:

| Field | Value |
| --- | --- |
| Provider | GitHub Actions |
| Organization or user | `overboming` |
| Repository | `dsh-freehand` |
| Workflow filename | `release.yml` |
| Environment | *(blank)* |

No `NPM_TOKEN` secret is created: the workflow exchanges its OIDC token for a short-lived publish
credential and attaches provenance to the tarball. This machine's `npm` points at a private mirror,
which is why the release runs in Actions against `registry.npmjs.org` rather than locally.

**GitHub (once).** Nothing to configure: `.github/workflows/release.yml` uses the default
`GITHUB_TOKEN` to open the release.

## Cut a release

```sh
# 1. bump the version and describe it
npm version patch --no-git-tag-version    # or minor / major; edit CHANGELOG.md by hand
git commit -am "chore: release 0.1.1"
git push

# 2. tag it — this is what publishes
git tag v0.1.1
git push origin v0.1.1
```

The workflow then:

1. refuses to continue unless the tag equals `v$(package.json version)`;
2. runs both offline suites and `node --check index.js`;
3. publishes to npm under `latest` (or under the prerelease label — `0.2.0-alpha.1` publishes as
   `alpha`) with provenance;
4. opens a GitHub release titled `dsh-freehand vX.Y.Z` with generated notes, marked prerelease when
   the version has a suffix.

## Staged publishing (npm's default for new packages since 2026)

When npm stages a publish instead of publishing it directly, the registry creates a public
placeholder version `0.0.0-stage` and holds the real tarball in the staging queue; `latest` only
moves once a maintainer approves the staged version. Approve it on
<https://www.npmjs.com/settings/overboming/staged-packages> (or with `npm stage approve <stage-id>`,
which needs npm CLI 11.15+ and a 2FA prompt). `0.0.0-stage` stays in the version list afterwards and
is harmless: `npm install dsh-freehand` resolves `latest`. Note that `npm stage publish` never asks
for 2FA, which is what makes it usable from CI.

## Bootstrapping the first version (choose one)

**Option A — publish from CI, no local 2FA.** Create a Classic token of type *Automation* on
<https://www.npmjs.com/settings/overboming/tokens> (automation tokens are exempt from 2FA), then add
it as the repository secret `NPM_TOKEN`
(<https://github.com/overboming/dsh-freehand/settings/secrets/actions>). Pushing the first `v*` tag
then publishes from Actions; delete the secret afterwards and switch to a trusted publisher.

**Option B — publish once by hand.** `npm publish --registry=https://registry.npmjs.org --access public`
on a machine logged into npmjs.com, answering the OTP prompt. Afterwards configure the trusted
publisher above.

Without either, the tag still opens a GitHub release: the publish step reports that it has no
credential and skips.

## Before the first tag

`gh repo create dsh-freehand --public --source=. --remote=origin --push` creates the repository; the
npm trusted publisher above must name it before the first `v*` tag is pushed, or the publish step
fails with `403`.

Want to publish by hand instead (a machine already logged into the public registry)?

```sh
npm test
npm pack --dry-run
npm publish --registry=https://registry.npmjs.org --access public
```

## Versioning policy

- `0.1.0` — first public release, DSH `0.2.2-rc.5`.
- A caret range never spans a minor version, so one plugin minor serves one DSH minor line. When DSH
  moves to `0.3`, publish a plugin `0.2.0` with a matching `engines.dsh` and say so in both READMEs.
- Keep `CHANGELOG.md` current: its comparison links and the release notes both point at
  `github.com/overboming/dsh-freehand`.
