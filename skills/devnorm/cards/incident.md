# Recover unknown writes

1. Contain within authority. Keep prior state, working version, original ID and reservation.
2. Use the real read-only status query with that ID. Never infer progress from source or mock the query. If access or side effects are unclear, report unverified and request a safe lookup. Never redispatch while unknown.
3. Retry only after confirming all attempts absent, or with the same scope and target, valid idempotency key, authority and extra budget.
4. Check rollback compatibility with in-flight and written data. Address irreversible effects. Verify recovery at real entrypoints separately from deployment.
