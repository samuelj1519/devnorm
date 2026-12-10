---
name: devnorm
description: Route dev tasks, load stage micro-cards, and enforce gates via `dn`.
---
# DevNorm Router

Use `dn` on PATH (or this skill's bundled `bin/dn`).

1. Run `dn route --task "<summary>"`; obey its JSON (`class`, `prior_review`, `cards`).
2. `direct`: fix within bounds, verify against independent expectation, run `dn gate commit` if committing.
3. `formal`: read ONLY listed `cards/<id>.md` in order; if `prior_review: true`, get non-author approval BEFORE coding.
4. Run matching `dn gate` before commit/integrate/push/release; failures block.
5. Never weaken tests (`dn guard tests`). Unknown external effect → query original op ID; never resend.
6. End with `dn report check` (verified facts, exit codes/SHAs, gaps, `not_run`/`uncovered`).
