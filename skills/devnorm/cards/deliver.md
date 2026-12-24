# Integrate and deliver

Obtain separate authorization for commit, integrate, tag, push, deploy and install.

1. **Commit**: stage intended files and run `dn gate commit` (or let an already-verified DevNorm `pre-commit` hook run it). Require `ok=true`, `guard.verdict=pass` and `checkStatus=passed` for the staged tree. Never read `.git/hooks/*` directly; use `dn audit` to inspect hook status.
2. **Integrate**: on the candidate branch run `dn gate integrate --base <base>` to verify the isolated merged tree (`git merge-tree --write-tree`) with `dn guard tests` and `fullCmd`. Repeat review and verification whenever base or candidate moves.
3. **Verify receipt**: run `dn verify --mode full --base <base> --format md` (or `--mode quick` for direct PRs) and attach the machine-collected receipt. Never hand-edit pass claims; missing checks stay `not_run` / `pending`.
4. **Push & readback**: after `git push --atomic`, verify each exact ref with `dn gate push --remote origin --readback-ref <ref> --expected-sha <sha>`. For annotated tags check both `refs/tags/<tag>` and `refs/tags/<tag>^{}`.
5. **Production rollout**: pin artifacts, scope, observation window, stop criteria and rehearsed recovery first. Track delivery, live activation, user task completion and observed benefit separately. On stop criteria or unknown outcome, halt and load `incident.md`.
