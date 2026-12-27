# DevNorm

DevNorm helps agents and people plan work, weigh risks and verify outcomes. Start with the [main skill](skills/devnorm/SKILL.md) or read [how to share work](skills/devnorm/cards/design.md#delegation). Use any model, alone or with others. A written analysis or draft needs no software setup.

Software engineering is the first fully supported field. Four skills and the bundled `dn` CLI help protect tests, review changes and verify delivery.

**[Quick start](#quick-start)** · [Connect a project](docs/setup.md) · [Work on a task](docs/workflow.md) · [Troubleshooting](docs/troubleshooting.md) · [Source](https://github.com/samuelj1519/devnorm-source)

**2.1.0 · release** · [Verify this build](CONTRIBUTING.md#verify-a-build) · [Tags](https://github.com/samuelj1519/devnorm/tags)

## Quick start

For the software examples you need Git and [Bun](https://bun.sh/). Use the version in `.bun-version` from the matching [source checkout](https://github.com/samuelj1519/devnorm-source). These examples use a POSIX shell and leave your repository untouched.

### Install the skills

With Node.js 22.20 or later, use the [Skills CLI](https://github.com/vercel-labs/skills). The command below installs from the default branch, which can differ from this tag or preview. For this exact build, skip to [local installation](#local-installation). Otherwise, check existing installations before replacing them and install all four skills for your host.

```sh
npx skills add samuelj1519/devnorm -g
npx skills list -g
```

Reload the host. Set `SKILL` to the absolute path of the directory containing the main `SKILL.md`.

```sh
SKILL="$HOME/.agents/skills/devnorm"
```

### Local installation

Skip this step if you chose the global installation. From the root of a [verified checkout](CONTRIBUTING.md#verify-a-build) or a trusted local preview, set `SKILL="$PWD/skills/devnorm"`. For a manual host install, copy all four directories under `skills/` together, preserving nested files and executable permissions.

### Verify the CLI (on install or upgrade)

Verify the build's origin before running it. Both commands must succeed with `ok=true` and `protocolVersion=2`.

```sh
"$SKILL/bin/dn" --version
"$SKILL/bin/dn" capabilities --json --expect "$SKILL/capabilities.json"
```

If either check fails, [repair the installation](docs/troubleshooting.md#common-problems) before writing anything. Otherwise, add the CLI to your `PATH` and verify the resolved binary matches `$SKILL/bin/dn`.

```sh
export PATH="$SKILL/bin:$PATH"
command -v dn
```

### Try a read-only task

```sh
dn route --task "Correct a typo in the checkout message" --direct
dn route --core-product --task "Retry checkout after a timeout"
```

The typo fix returns `direct`. The retry returns `formal` with `prior_review=true` and includes `verify-design` and `incident` cards. Routing is stateless and grants no write authority.

## Choose a skill

| Skill | Try asking your agent |
| --- | --- |
| [devnorm](skills/devnorm/SKILL.md) | “Fix this off-by-one bug, protect existing tests, and verify the result.” |
| [devnorm-adopt](skills/devnorm-adopt/SKILL.md) | “Audit this repo read-only and recommend L0, L1 or L2 adoption.” |
| [devnorm-verify-design](skills/devnorm-verify-design/SKILL.md) | “Verify this retry and lease design with the cheapest tier that can falsify it.” |
| [devnorm-health](skills/devnorm-health/SKILL.md) | “Run configured health checks and report `status` and `uncovered`.” |

Use `devnorm` for everyday work. Request the other three skills explicitly by name. For a first run, try `dn audit --format md` in the target repository (read-only).

## Next steps

- [Connect a project](docs/setup.md) using L0 zero-config, L1 Git hooks, or L2 CI enforcement.
- [Route, verify, review and deliver a task](docs/workflow.md) with `dn verify`, `dn review prep` and `dn op`.
- [Run health checks](docs/health.md) with `dn health run` and draft offline feedback.
- [Upgrade, recover or uninstall](docs/troubleshooting.md) and [check host loading](docs/troubleshooting.md#host-checks).

## Build and support

This repository is generated from [DevNorm source](https://github.com/samuelj1519/devnorm-source). Send issues and patches there.

- [CLI](skills/devnorm/bin/dn) (~894 KB) · [Capabilities](skills/devnorm/capabilities.json) · [Build metadata](release.json)
- [Routing decisions](decision.md) · [Gate requirements](gates.json) · 8 rules
- Source commit `af9e774dd0676753ca4dc42d2cf0f3cfd6bae2a8`
- Build hash `253f356f05c32b0cb0d5236272574bb17c7dce7f57852fd5fc9bfe180b9acc85`

[Help](SUPPORT.md) · [Contributing](CONTRIBUTING.md) · [Conduct](CODE_OF_CONDUCT.md) · [Security](SECURITY.md) · [Changes](CHANGELOG.md) · [MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
