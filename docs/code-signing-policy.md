# Code Signing Policy

Free code signing on Windows is provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

## Team Roles

- **Committers, Reviewers, and Approvers**: Repository commits, code reviews, and release signing approvals are managed by the project maintainer ([@arklee](https://github.com/arklee)).

## Build and Signing Process

- Official Windows release artifacts are built and signed exclusively via public GitHub Actions workflows ([`.github/workflows/release.yml`](../.github/workflows/release.yml) and [`.github/workflows/desktop.yml`](../.github/workflows/desktop.yml)) from tagged commits in [`arklee/argon-agent`](https://github.com/arklee/argon-agent).
- Signing is applied only to official release builds produced by the automated CI pipeline.

## Privacy

See [Privacy Policy](privacy-policy.md).
