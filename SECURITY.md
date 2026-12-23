# Security policy

Keep sensitive details out of public issues, comments and pull requests. This policy covers both repositories, including the bundled CLI and optional hooks.

If a **Report a vulnerability** button is available on the [source security page](https://github.com/samuelj1519/devnorm-source/security), use that private channel. Otherwise, [ask the maintainers](https://github.com/samuelj1519/devnorm-source/issues/new) for a private contact with no technical details. Wait for a private channel before sharing a report.

## What to include

- The affected component, host and version. For a Kit build, include the tag or `buildHash` from `release.json` if available.
- The smallest sanitized reproduction, expected behavior, observed result and impact.
- Any condition needed to reproduce the issue, such as a particular hook or ledger version.

Use synthetic examples. Omit credentials, private project data, raw logs and ledger files.

## Supported versions

Only the latest tagged release receives security fixes. Check the [changelog](CHANGELOG.md) and [Kit upgrade instructions](https://github.com/samuelj1519/devnorm/blob/main/docs/troubleshooting.md#upgrades-and-recovery) before the first write to an existing ledger.

## What to verify before use

| Boundary | Check |
| --- | --- |
| Kit origin | Start with trusted source and Kit tags. Rebuild and compare the Kit tree with `bun run verify-kit vX.Y.Z --kit ../devnorm` from the matching source checkout. Follow the [build verification guide](https://github.com/samuelj1519/devnorm/blob/main/CONTRIBUTING.md#verify-a-build). |
| Dependencies | Prepare the pinned tools and locked dependencies explicitly. DevNorm does not install missing tools at runtime. Review project commands and host hooks before running them. |
| Review records | Keep the registered ledger outside the checkout and restrict write access through the host. Without registration or an explicit state directory, temporary state may be used. Preserve the original ledger if its location or identity is in doubt. |
| External writes | `dn gate push` rejects an active or damaged push-URL sentinel. Git checks and hooks cannot isolate arbitrary code. Use OS or container controls to restrict filesystem and network access. |
