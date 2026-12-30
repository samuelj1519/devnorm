# Work on a task

[Choose a route](#choose-a-route) · [Check commits](#check-commits-and-diffs) · [Verify receipt](#collect-a-verification-receipt) · [Independent review](#prepare-an-independent-review) · [Integrate and push](#integrate-and-push) · [External writes](#track-interruptible-external-writes)

## Choose a route

Start with the user's goal, permissions and evidence of success. Choose how to investigate and verify. Keep explicit requirements and mandatory safeguards. Combine or omit optional steps. A private analysis can end with a reproducible calculation and its limits, without Git, CI or any command. To share work, use the **Delegation** section of `cards/design.md` in the main skill. No agent manager is required.

If a write times out, stop. Keep the original ID and query the destination read-only. Without a lookup, report the unknown result and do not resend, even if the original worker is gone.

### Software engineering

Apply engineering safeguards to code, repository edits, configuration, systems and delivery. Use `dn route` when risk is uncertain or to see which cards apply. Routing is stateless and grants no authority.

For mixed work, identify each actual engineering write and route it separately with applicable whole-task risks, permissions and restrictions. A read-only clause in a combined summary may hide the implementation card. Pause the write and reassess it. For example, after reading feedback, changing payment permissions still requires formal review.

```sh
dn route --task "Change payment permissions" --guarantee
```

Expect `formal` with `prior_review=true`. The full `cards` list includes `implement` even while `currentCards` starts with design. Keep a read-only request read-only. Missing cards cannot waive requirements.

| Situation | Route | Cards |
| --- | --- | --- |
| Known, reversible, bounded edit preserving contracts, core flows and guarantees | `direct` (`--direct`) | `implement` or `debug` |
| Core journeys, contracts, auth/trust, persistent data/migrations, concurrency, irreversible effects, unbounded edits, regressions or 2 failed repairs | `formal` | `design`, `verify-design` (when prior review applies), `implement`, `review`, `deliver` |
| Timeout, lost receipt or unknown external outcome | Pause the affected write | `incident` (query original op ID before any retry) |

```sh
dn route --task "Fix off-by-one in date formatter" --direct
dn route --task "Change OAuth session boundary" --core-product --contract --guarantee
dn route --task "Fix recurring checkout failure" --area debug --failed-attempts 2
```

Read `currentCards` first and keep later duties in view. Inspect any core rule with `dn explain <rule-id>`. When prior review applies, freeze the exact plan, architecture, applicable models and tests in the project record. Get fresh non-author approval before implementation.

For example, a team can reorder two internal tasks if the order is open and commitments stay intact. Changing a frozen restart check to use a memory stub invalidates approval. Pause dependent work, register the revision and repeat the applicable review. A passing stub cannot establish that data survived a restart.

Give the reviewer the original goal, confirmed decisions, permissions, exact baseline and one complete current design. If an isolated copy has a different commit, show how it matches the source. Point to evidence at the reviewed revision or include the relevant excerpts when the reviewer lacks access. Keep earlier versions and original verdicts available. Omit duplicate messages, terminal echoes and unrelated files.

For a revision, highlight what changed, why and which issues remain open. A fresh reviewer should be able to assess the full proposal without reconstructing it from the conversation. Explain which requirement a blocker affects and give a counterexample where possible. Optional suggestions stay outside the agreed scope unless adopted.

## Check commits and diffs

When authorized to commit, stage only intended files and run `dn gate commit`. Require `ok=true`, `guard.verdict=pass` and `checkStatus=passed` for the staged tree. Unstaged edits are not checked.

The gate includes the staged guard. Use `dn guard tests` separately for diagnostics, different options, a committed range or an explicit project requirement. Check which files it covered. An empty index diff tells you nothing about unstaged edits.

```sh
dn guard tests
dn guard tests --base main
dn guard tests --strict-antipatterns --max-files 15
```

It runs four checks together:

1. **Test protection**: flags deleted/renamed tests, assertion decreases, new skips and joint source+assertion edits.
2. **AI anti-patterns** (default warning, `--strict-antipatterns` for error): newly added assertionless tests, tautological/mock-only tests and silent empty `catch {}` blocks. Suppress verified exceptions with `// devnorm-ignore: <rule-id> <reason>`.
3. **Secrets & private paths**: scans added lines for API keys, tokens, PEM private keys and local home paths (`/Users/<name>/`, `/home/<name>/`, user SSH key paths, etc.).
4. **Scope guard**: optional `--allow-paths` globs and `--max-files` limit.

## Collect a verification receipt

`dn verify` replaces hand-written report files with a machine-collected JSON or Markdown receipt.

```sh
dn verify --mode quick --format md
dn verify --mode full --base main --out verify-receipt.json
```

It records Git identity (`headSha`, `headTree`, `baseSha`, `dirty`), test-guard findings, the check command result (run in an isolated tree when clean; marked in `uncovered` when dirty) and overall verdict with strict precedence: `fail` (guard fail or check failed/interrupted) > `pending` (guard pending, check `not_run`, or `dirty === true`) > `pass`. Dirty trees never return `verdict: "pass"`. Exit `0` only on `verdict === "pass"`.

## Prepare an independent review

Formal candidates require a fresh non-author session on a clean copy. Use `dn review prep` to create a detached worktree and collect a diff and risk summary:

```sh
dn review prep --base main --candidate HEAD
```

Inspect the returned `worktreePath`, `diffSummary`, `riskSignals`, `authorWorktreeDirty`, `overlappingWorktrees` and `guard`. Replay critical paths personally inside `worktreePath`. Report verdict by precedence: **FAIL** (mandatory failure, still listing gaps) > **PENDING** (missing evidence or `not_run`) > **PASS**.

Clean up the temporary worktree afterward:

```sh
dn review prep --cleanup "<worktreePath>"
```

No retained contributor may sign. Transfer sign-off if a reviewer's edits enter the candidate. A different model or provider may add perspective. It cannot make author self-checks independent. Authorized acceptance still requires the independent verdict.

## Integrate and push

Each write (commit, integrate, tag, push, install) requires separate authorization.

1. **Verify the merged tree** from your candidate branch using `git merge-tree --write-tree`:

   ```sh
   dn gate integrate --base main
   ```

   Repeat review and verification if either `base` or the candidate moves.
2. **Push atomically and read back every ref** against the SHA fixed before the push:

   ```sh
   git push --atomic origin main
   dn gate push --remote origin --readback-ref refs/heads/main --expected-sha "$COMMIT"
   ```

   For annotated release tags, verify both the tag object and peeled commit:

   ```sh
   dn gate push --remote origin --readback-ref "refs/tags/$TAG" --expected-sha "$TAG_OBJECT"
   dn gate push --remote origin --readback-ref "refs/tags/$TAG^{}" --expected-sha "$COMMIT"
   ```

For rejected or uncertain pushes, inspect live refs before retrying.

## Track interruptible external writes

Use the lightweight JSONL operation receipt store (`dn op`) for interruptible external side effects such as API calls, MCP writes, deployments or billing actions. Records live under `<gitCommonDir>/devnorm/ops.jsonl` (override with `--store DIR` or `DEVNORM_OP_STORE`).

```sh
# Before sending
dn op record --id op-1001 --action deploy --target prod-web --status started --key idem-1001

# After timeout or lost receipt (strictly read-only)
dn op status --id op-1001

# After confirming outcome at the real destination
dn op record --id op-1001 --action deploy --target prod-web --status succeeded
```

Never resend while `safeToRetry` is `false` (`started`, `unknown` or `succeeded`). Transitions are monotonic (`started -> unknown|succeeded|failed`, `unknown -> succeeded|failed`), and both `succeeded` and `failed` are terminal. Only retry when authorized, funded and either confirmed absent (`failed` with `safeToRetry=true`, using a **new `--id`** for the retry) or covered by a valid original idempotency key for the same action and target.

---

[DevNorm](../README.md) · [Setup](setup.md) · [Health checks](health.md) · [Troubleshooting](troubleshooting.md)
