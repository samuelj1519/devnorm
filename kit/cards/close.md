---
id: close
rules: [integration-trusted-full, git-delivery]
sources: [standard/2-任务与协作流程.md, standard/5-Git与发布协作.md]
---
# Integrate, Push & Close

Commit, integrate, tag, push, and install require separate authorization.

- Task commit: `dn gate commit` checks the exact staged tree (`git write-tree`), never unstaged edits.
- Target integration (merge/rebase/squash/direct push): `dn gate integrate --base <target>` verifies trusted full checks on the exact combined tree; re-verify if either target or candidate moves.
- Remote delivery: push atomically (`git push --atomic`), then read back remote `main`, annotated tag, and peeled commit SHA via `dn gate push`.
- Unknown remote outcome → read-only readback first; never blind resend or force-overwrite foreign refs.
- Close with `dn report check`: separate author pass, review pending, merged, and pushed states honestly.
