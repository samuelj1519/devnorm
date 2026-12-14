---
id: review
rules: [formal-review-gate, test-protection]
sources: [standard/1-工程原则.md, standard/2-任务与协作流程.md]
synced: 2.2.0
---
# Independent review

Use `candidateId` as ID in `dn review open --candidate ID --base main --reviewer C`. Save `reviewId` as RID. Retained contributors cannot sign. If your edits enter the candidate run `dn review handoff --review RID` and change reviewers.

In a fresh session check contracts, assumptions, exceptions and the full diff. Check whether changed facts warrant a different decision. Find omitted behaviors. Run critical paths on a clean copy, separate from author logs. Vary shared write order and check unrelated records and drafts. For test replacements verify exact approval, runner discovery, detection of the original error for the right reason and a valid neighbor. For retired contracts verify approved changes, compatibility and migration.

Use `dn review sign --review RID --reviewer C --verdict PASS` only with all required evidence. Use FAIL for mandatory failures, else PENDING for missing evidence. List all `--gaps`. After repair pin and review again. Link gaps via `--resolutions '{"rev-xxxx":["evidence"]}'`. Recording does not imply approval.
