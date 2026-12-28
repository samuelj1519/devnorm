# Integrate and deliver

Check formal reviews and separate authority for commit, integration, tag, push, installation and rollout.

1. Stage intended files. Run `dn gate commit` or use its verified pre-commit hook. Require `ok=true`, `guard.verdict=pass`, `checkStatus=passed` on the staged tree. Check hooks via `dn audit` only.
2. On the candidate branch run `dn gate integrate --base <base>`. Require trusted full checks of the isolated merged tree, including test protection. Repeat verification and review if either side moves.
3. Attach the original `dn verify --mode full --base <base> --format md` receipt (`--mode quick` for direct PRs). Missing checks stay pending.
4. After `git push --atomic`, check each ref via `dn gate push --remote origin --readback-ref <ref> --expected-sha <sha>`. Verify annotated tag object and peeled commit.
5. Pin artifacts, scope, observation window, stop criteria and rehearsed recovery before rollout. Track delivery, activation, user completion and benefit separately. Report outstanding acceptance and release decisions even after staging succeeds. On stop criteria, missing evidence or unknown outcome halt and read `incident.md`.
