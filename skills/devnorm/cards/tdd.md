# Choose tests

Test the error where it is first reliably observable.

- Use types or constraints for invalid states, decision tables for rule conflicts, property or differential tests for parsers, state machines and rewrites.
- Pin supported behavior before refactoring. For risky combinations let tools vary inputs, event order or interruptions against an independent invariant. Keep a replayable failure and a valid neighbor. Exercise real dependencies for concurrency or recovery. Verify critical journeys end-to-end. Add cases only for distinct protection or diagnostic value.

For clear rules or cheaply reproducible defects, write the smallest test from an independent expectation. Confirm failure for the **target behavior**. Wrong reasons and setup errors do not count. Make it pass, refactor on green and replay affected checks. No unit-first requirement for exploration.

Keep existing protection. Failures and rework share the task budget (`dn budget`). Stop at its limit.
