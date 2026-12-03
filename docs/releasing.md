# Releasing

Maintainer notes. Nothing here runs in CI.

## One-time account setup

The machine's `npm` points at a private mirror, so publishing to the public registry needs an
explicit `--registry`, and GitHub needs an authenticated client.

```sh
# GitHub CLI (repo creation + push without hand-editing a remote)
brew install gh
gh auth login            # GitHub.com → HTTPS → "Login with a web browser"

# npm, against the public registry
npm login --registry=https://registry.npmjs.org
npm whoami --registry=https://registry.npmjs.org
```

The package name `dsh-freehand` was free on `registry.npmjs.org` when this repository was prepared;
check again before the first publish: `npm view dsh-freehand version --registry=https://registry.npmjs.org`.

## Create the repository and push

```sh
cd dsh-freehand
gh repo create dsh-freehand --public --source=. --remote=origin --push
```

Then substitute `OWNER` in `CHANGELOG.md` and `package.json` (the `repository`, `homepage` and `bugs`
fields) with the account or organisation that owns the repository, add the GitHub badges to both
READMEs, and commit:

```sh
git add -A && git commit -m "docs: point metadata at the published repository"
git push
```

## Publish to npm

```sh
npm test                                        # offline suites must pass first
npm pack --dry-run                              # inspect the tarball contents
npm publish --registry=https://registry.npmjs.org
```

`files` in `package.json` decides what ships: the plugin (`index.js`), the patch, locale, icon, docs
and the two READMEs. The tests, the CI workflow and the icon source stay out of the tarball.

## Versioning

- `0.1.0` — first public release, matching DSH `0.2.2-rc.5`.
- A caret range never spans a minor version, so a plugin build serves one DSH minor line. When DSH
  moves to a new minor, publish a new plugin minor with a matching `engines.dsh` and say so in the
  README, exactly as the other DSH plugins do.
- Tag releases: `git tag v0.1.0 && git push --tags`, and keep `CHANGELOG.md` current — the links at
  its bottom assume `github.com/OWNER/dsh-freehand`.
