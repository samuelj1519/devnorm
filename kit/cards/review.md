---
id: review
rules: [formal-review-gate]
sources: [standard/2-任务与协作流程.md]
synced: 1.2.0-b
---
# Independent Review (Non-Author)

Evidence review: judge a pinned candidate on a clean copy in a fresh session (use `recommended_roles.review` deep tier); never re-implement. Run `dn review open` first.

- Audit **contract alignment**, **assumption/exemption lists** (`not_run`, allowlists, `trusted`/axioms, skips), and **diff unslop** (flag restating comments, pointless single-use wrappers, dead shims, unrelated edits) before trusting green logs.
- Personally execute critical paths from real public entrypoints; cite other valid logs explicitly—never treat author logs as your own run.
- Verdict precedence: `FAIL` (any known mandatory violation; still list remaining gaps) > `PENDING` (missing required evidence) > `PASS`. Zero findings is valid.
- If your own code or assertions enter the candidate, stop and run `dn review handoff` so another non-author signs.
- Finish with `dn review sign --verdict <PASS|FAIL|PENDING>`.
