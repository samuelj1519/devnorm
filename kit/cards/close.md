---
id: close
rules: [integration-trusted-full, git-delivery]
sources: [standard/2-任务与协作流程.md, standard/5-Git与发布协作.md]
---
# Integrate, Push & Close

Commit, integrate, tag, push, and install require separate authorization.

- Commit: `dn gate commit` runs read-only `commitCmd`/`quickCmd` + `dn guard tests` on the exact staged tree (never auto-mutates staged files; run `fixCmd` explicitly if prompted).
- Integrate: `dn gate integrate --base <target>` runs trusted `fullCmd` on the exact combined tree; re-verify if target or candidate moves.
- Push: `git push --atomic`, then verify remote `main`, tag, and peeled commit via `dn gate push`.
- Unknown remote outcome → read-only readback first; never blind resend or overwrite foreign refs.
- Close with `dn report check`: separate author pass, review pending, merged, and pushed states honestly.
