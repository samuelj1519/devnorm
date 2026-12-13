---
id: review
rules: [formal-review-gate]
sources: [standard/2-任务与协作流程.md]
synced: 2.0.0
---
# Independent review

Use `candidateId` as ID in `dn review open --candidate ID --base main --reviewer C`. Save `reviewId` as RID. Retained contributors cannot sign. If your edits enter the candidate run `dn review handoff --review RID` and change reviewers.

In a fresh session check contracts, exemptions, assumptions and the full diff. Run critical paths on a clean copy. For shared writes vary entrypoint or timing. Verify unrelated records and drafts stay intact. Separate author logs from your runs.

Use `dn review sign --review RID --reviewer C --verdict PASS` only with all evidence. Use FAIL for mandatory failures, else PENDING for missing evidence. List all `--gaps`. After repair pin and review again. Link each gap via `--resolutions '{"rev-xxxx":["evidence"]}'`. Recording does not imply approval.
