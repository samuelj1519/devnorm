# DevNorm

DevNorm helps coding agents decide when a change needs review, catch weakened tests and resume work from a recorded plan. Four agent skills share a bundled CLI called `dn`.

**[Quick start](#quick-start)** · [Connect a project](docs/setup.md) · [Work on a task](docs/workflow.md) · [Troubleshooting](docs/troubleshooting.md) · [Source](https://github.com/samuelj1519/devnorm-source)

**0.1.0 · preview** · [Verify this build](CONTRIBUTING.md#verify-a-build) · [Tags](https://github.com/samuelj1519/devnorm/tags)

## Quick start

You need Git and [Bun](https://bun.sh/). Use the version in `.bun-version` from the matching [source checkout](https://github.com/samuelj1519/devnorm-source). These examples use a POSIX shell. You can try both routes below without changing project settings or installing hooks.

### Install the skills

With Node.js 22.20 or later, use the [Skills CLI](https://github.com/vercel-labs/skills). The command below installs from the default branch, which can differ from this tag or preview. For this exact build, skip to [local installation](#local-installation). Otherwise, check existing installations before replacing them and choose all four skills for your host.

```sh
npx skills add samuelj1519/devnorm -g
npx skills list -g
```

Reload the host. Use the absolute path to the directory containing the main `SKILL.md`. A typical shared installation uses the following path.

```sh
SKILL="$HOME/.agents/skills/devnorm"
```

### Local installation

Skip this step if you chose the global installation. From the root of a [verified checkout](CONTRIBUTING.md#verify-a-build) or a trusted local preview, set `SKILL="$PWD/skills/devnorm"` instead. For a manual host install, copy all four directories under `skills/` together, preserving nested files and executable permissions.

### Verify the CLI

Verify the build's origin before running it. Both commands must succeed. Check the version and look for `ok=true`.

```sh
"$SKILL/bin/dn" --version
"$SKILL/bin/dn" capabilities --json --expect "$SKILL/capabilities.json"
```

If either check fails, [repair the installation](docs/troubleshooting.md#common-problems) before writing anything. Otherwise, make the verified CLI available in this shell. Confirm that the printed path matches `$SKILL/bin/dn`.

```sh
export PATH="$SKILL/bin:$PATH"
command -v dn
```

### Try a read-only task

```sh
dn route --task "Correct a typo in the checkout message" --direct --brief
dn route --brief --core-product --task "Retry checkout after a timeout"
```

The text fix returns `direct`. The retry returns `formal` and `prior_review=true` because the original charge might have succeeded. Both return `taskRoutePersisted=false`. The flags describe what you know about the change. The title alone cannot establish its risk.

## Choose a skill

| Skill | Try asking your agent |
| --- | --- |
| [devnorm](skills/devnorm/SKILL.md) | “Resume T1. Which checks still need evidence?” |
| [devnorm-adopt](skills/devnorm-adopt/SKILL.md) | “Inspect the setup as a newcomer. Leave files and hooks alone. Skip project checks.” |
| [devnorm-recall](skills/devnorm-recall/SKILL.md) | “Why did we rule out automatic retries? What would change that decision?” |
| [devnorm-health](skills/devnorm-health/SKILL.md) | “Has this failure recurred? Inspect recorded findings only.” |

Use `devnorm` for everyday work. Request the other three skills by name. For a first run, compare the agent's read-only assessment with `dn audit --format md` in the target repository. A probe marked `not_run` means no project checks ran.

## Next steps

- [Connect a project](docs/setup.md) and decide which checks and hooks to enable.
- [Register, resume and review a task](docs/workflow.md) from a plan through delivery.
- [Check project health](docs/health.md) with `dn health status` and investigate repeat failures.
- [Upgrade, recover or uninstall](docs/troubleshooting.md) and [check host loading](docs/troubleshooting.md#host-checks).

## Build and support

This repository is generated from [DevNorm source](https://github.com/samuelj1519/devnorm-source). Send issues and patches there.

- [CLI](skills/devnorm/bin/dn) (~1020 KB) · [Capabilities](skills/devnorm/capabilities.json) · [Build metadata](release.json)
- [Routing decisions](decision.md) · [Gate requirements](gates.json) · 48 audited Lean 4 theorems
- Source commit `6438595fdc44e078428f8b182972d5695315bc24`
- Build hash `4fa79e9fe78b030da571d0380c84850688d8ded9ab3fbf21a204cbffa1e9814d`

[Help](SUPPORT.md) · [Contributing](CONTRIBUTING.md) · [Conduct](CODE_OF_CONDUCT.md) · [Security](SECURITY.md) · [Changes](CHANGELOG.md) · [MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
