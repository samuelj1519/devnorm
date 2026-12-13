---
id: review
rules: [formal-review-gate]
sources: [standard/2-任务与协作流程.md]
synced: 1.4.2
---
# Independent review

Use the author's `candidateId` as ID in `dn review open --candidate ID --base main --reviewer C`. Save `reviewId` as RID. Retained contributors cannot sign. If your edits enter the candidate run `dn review handoff --review RID` and change reviewers.

In a fresh session inspect contracts, exemptions, assumptions and the complete diff. Run critical paths on a clean copy. Separate your observations from author logs.

Use `dn review sign --review RID --reviewer C --verdict PASS` only with all evidence. Use FAIL for known mandatory failures or PENDING for missing evidence. List remaining items via `--gaps`. After repair, pin and review again. Link each earlier gap to evidence with `--resolutions '{"rev-xxxx":["evidence"]}'`. A recorded verdict can still block delivery.
