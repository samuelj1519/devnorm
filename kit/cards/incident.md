---
id: incident
rules: [production-recovery, bounded-dispatch]
sources: [standard/1-工程原则.md, standard/2-任务与协作流程.md]
synced: 1.2.0-b
---
# Incident & Unknown-Outcome Recovery

1. **Contain** within authority; preserve target state, normal version, and original operation IDs.
2. **Query read-only** whenever an external write/push/send outcome is unknown (`dn budget` holds the original reservation). Never allocate a new op ID while the prior op is still `unknown`.
3. **Retry** ONLY if (a) authoritative read confirms absence of all prior attempts, OR (b) same target/scope + valid idempotency key + authority + extra budget all hold.
4. **Rollback vs forward-fix**: confirm prior version handles already-written data/in-flight messages and handle irreversible side effects (emails, charges) explicitly.
5. **Verify recovery** from real entrypoints and record post-recovery status separately from deployment.
