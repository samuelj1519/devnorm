# Security Policy

## Supported Versions

Only the latest stable release receives security fixes. Upgrade older installations to the latest stable Kit. Read its migration notes before opening an existing ledger for writes.

## Reporting a Vulnerability

Please report security issues privately via **GitHub Security Advisories** on [`samuelj1519/devnorm`](https://github.com/samuelj1519/devnorm/security/advisories/new) instead of opening a public issue.

Use a minimal sanitized example. Include the following details.

- Affected component (`dn` Harness, `test-guard`, `release`/`verify-kit`, host hooks, or Lean/TLA+ spec).
- Minimal reproduction steps and expected vs actual behavior.
- Any relevant commit SHA, tag, or `release.json` `buildHash`.

## Trust Boundaries & Security Model

DevNorm separates **application-layer guardrails** from **OS/container isolation**:

1. **No runtime auto-install**: `dn` and repository scripts never auto-install packages, toolchains, or remote binaries at runtime (`--no-install`, pinned `bun.lock` and `spec/lean-toolchain`).
2. **Externalized Harness state**: `dn` stores candidate pins, non-author review signatures, and atomic SQLite WAL dispatch budgets outside the repository worktree (`$TMPDIR/devnorm-state/<repoHash>` or `--state-dir` / `DEVNORM_STATE_DIR`) to separate gate state from source changes. Enforce write isolation separately through host permissions.
3. **Fail-closed remote protection**: `dn gate push` fails closed both when the push-URL sentinel is active and when the sentinel is tampered with. For hard isolation against untrusted code execution, layer OS/container sandboxing in addition to Git and host hooks.
4. **Zero-trust Kit verification**: [`samuelj1519/devnorm-kit`](https://github.com/samuelj1519/devnorm-kit) is a pure compiled projection. Never trust release notes alone—recompute the Kit tree from the matching trusted source tag via `bun run verify-kit vX.Y.Z --kit ../devnorm-kit`.
