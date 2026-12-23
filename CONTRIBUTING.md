# Contributing to DevNorm

This repository contains a generated Kit. To change a skill, command or document, edit [DevNorm source](https://github.com/samuelj1519/devnorm-source). A new build replaces edits made here.

- **Report a bug or request a change** through [DevNorm Issues](https://github.com/samuelj1519/devnorm-source/issues/new/choose). Include a [safe example](#voluntary-feedback).
- **Report a security issue** through the [private channel](SECURITY.md).
- **Propose a patch** using the [source contribution guide](https://github.com/samuelj1519/devnorm-source/blob/main/CONTRIBUTING.md). Edit the [guide sources and page templates](https://github.com/samuelj1519/devnorm-source/tree/main/kit). Review the rendered preview.

[Support](SUPPORT.md) · [Code of conduct](CODE_OF_CONDUCT.md) · [Troubleshooting](docs/troubleshooting.md)

## Verify a build

This is a **preview** build of `0.1.0`. Check its [metadata](release.json) and origin before running the CLI.

**Preview.** Check `dirty` in `release.json`. Use the recorded `sourceCommit`, confirm its tree matches `sourceTree` and prepare the [source dependencies](https://github.com/samuelj1519/devnorm-source/blob/main/CONTRIBUTING.md).

- For `dirty=false`, start from a clean checkout and run `bun run build --out "$(mktemp -d)"`.
- For `dirty=true`, keep the original local edits and run `bun run build --dirty --out "$(mktemp -d)"`. The commit alone cannot recover those edits.

Use the same build options, including any version override. Compare all files and executable bits with the original preview.

**Published release.** Confirm the intended tag in [source](https://github.com/samuelj1519/devnorm-source/tags) and [Kit](https://github.com/samuelj1519/devnorm/tags). If either tag is missing, stop. Record the original `sourceCommit` and `sourceTree` from `release.json` for investigation. A rebuild from a known commit can confirm file contents, but cannot establish the missing tag. Never substitute `main`.

Use Git, `tar` and the Bun version pinned in the trusted source tag's `.bun-version`. Set `TAG` in your shell to the exact tag name, including the leading `v`. This check downloads both tags and installs the source build dependencies in a new directory.

```sh
(
  set -e
  : "${TAG:?Set TAG to the approved release tag}"
  work=$(mktemp -d)
  printf 'Checkouts saved in %s\n' "$work"
  cd "$work"
  git clone --branch "$TAG" --depth 1 https://github.com/samuelj1519/devnorm-source.git source
  git clone --branch "$TAG" --depth 1 https://github.com/samuelj1519/devnorm.git kit
  git -C source rev-parse --verify "refs/tags/$TAG^{commit}"
  git -C kit rev-parse --verify "refs/tags/$TAG^{commit}"
  cd source
  bun install --frozen-lockfile
  bun run verify-kit "$TAG" --kit ../kit
)
```

Require exit 0 and `ok=true`. On a mismatch, stop and keep both checkouts for diagnosis. Success verifies the Git tree for that Kit tag. To [try the CLI](README.md#quick-start), open the printed directory and enter `kit/`. Check any existing installation, host loading and real tasks separately.

## Voluntary feedback

Keep project evidence local. You can share a synthetic comparison like this one.

> A job with a missing tool reported `partial`. The dashboard showed green because it used the exit code. Reading `status` fixed the display without another run. Complete jobs stayed green. We couldn't assess jobs that never started.

Include applicable versions, cost and limits. A successful simplification is useful feedback too.

- `dn health feedback` creates an offline draft. `dn health feedback --finding F --format json` adds only blocking and resolution flags from the selected finding. Neither command uploads anything.
- Keep the public ID when forwarding. Increment the revision when editing. Obtain approval for the exact text and destination before sharing. Never include private data, traces, reports or logs.

## Optional follow-up

Follow-up is off by default. If later evidence could change a decision, use the existing issue or milestone. Address known defects now.

> At the next release, the release owner will compare planned health jobs with the dashboard. If an incomplete check appeared green, correct the consumer or its example. Use existing runs only. Stop at that release.

1. Start with all planned jobs, including cancellations. Match the first report to the dashboard by run and attempt. Count retries as cost. A later pass cannot erase a false green.
2. Mark missing records as gaps. If only selected cases survive, give examples without a rate. In a review, the first signature alone cannot establish how the first implementation behaved.
3. Use only authorized records. If they expire early, shorten the window or obtain approval to retain minimal IDs, versions, order and results locally in the existing job. Stop on withdrawal, decision or expiry. Extend only for new evidence and set a new deadline. Honor retention rules and open obligations.
