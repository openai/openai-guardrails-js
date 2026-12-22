# Releasing @openai/guardrails

Changesets manages release notes and version pull requests. The release workflow
publishes the package and creates the GitHub Release. Follow the [Changesets release guide](.changeset/README.md)
for contributor instructions, first-release notes, and recovery procedures.

## Release process

1. Include a changeset with each user-visible feature or fix. Internal-only
   tooling, CI, tests, docs, and refactors do not need release notes.
2. Merging changesets to `main` opens or updates `changeset-release/main` using
   the `openai-sdks` GitHub App. Review the version and changelog and wait for
   required checks to pass.
3. Merge the version PR through the normal review and merge-queue process.
   `publish.yml` builds, tests, and lints, publishes to npm through trusted
   publishing (OIDC), and creates the `v<version>` tag and GitHub Release.

No manual tag push is required.
Existing release tags and GitHub Releases remain unchanged. Version `0.3.0` is
the first release managed by Changesets; see the [changelog](CHANGELOG.md) and
[upgrade guide](docs/sdk_migration.md) for its changes. Keep the package pre-1.0
until an explicit stable-release decision,
using minor bumps for features and breaking changes and patches for compatible
fixes. Version `0.3.0` requires Node.js `^22.13.0 || >=24.0.0`, including removal of
Node.js 18 and 20 support.

## Publishing authority

Protected `main` is the release boundary. Only the isolated npm publishing
job receives OIDC authority. Version PR preparation uses the GitHub App.

## Repository setup

Follow the [release guide](.changeset/README.md#publishing-trust-boundary)
for environment restrictions, App provisioning, npm trusted publisher
configuration, and recovery. Keep the repository token read-only and retain
required reviews, checks and the merge queue.
