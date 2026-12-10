---
name: devnorm-sources
description: Check or pull curated upstream vendor deltas inside the DevNorm source repository.
disable-model-invocation: true
---
# DevNorm Source Maintenance (Explicit Only)

Run ONLY inside the `devnorm` source repository when explicitly asked to inspect or update upstream vendors.
1. `bun run vendor:status` checks upstream HEADs via `git ls-remote` (read-only, no background daemon).
2. Update pinned commits/notes in `vendor/UPSTREAM.json` and verbatim license/NOTICE files under `delivery/licenses/`, then inspect `git diff`.
3. Run `bun run verify` and commit through normal PR/review—never auto-adopt or run inside consumer repos.
