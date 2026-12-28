# Recover unknown writes

For interruptible external writes (API, MCP, deploy, billing), record intent before sending with `dn op record --id <ID> --action <action> --target <target> --status started [--key <idempotencyKey>]`.

1. **Contain** within authority. Keep prior state, working version and the **original** operation ID.
2. **Query read-only**: run `dn op status --id <ID>` and inspect the real destination status using that **original** ID. If unavailable, hand off the unresolved effect with its original ID and next read-only check. Never infer progress from source code or mock the lookup.
3. **Never resend** while the outcome is `started` or `unknown`. Do not mint a new ID to work around a timeout or lost receipt.
4. **Retry only** when authorized, funded, and either every earlier attempt is confirmed absent (`safeToRetry=true` on confirmed `failed`) or the original idempotency key is still valid for the exact same action and target. Both `succeeded` and `failed` are terminal in `dn op`: record terminal outcomes on the original ID, then mint a **new `--id`** for any authorized retry after confirmed `failed`.
5. **Recover safely**: check rollback compatibility with in-flight and written data. Address irreversible effects explicitly. Verify recovery at real entrypoints separately from deployment.
