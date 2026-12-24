<!-- GENERATED FROM src/spec/rules.ts -->
# DevNorm Routing Decision Table

Exhaustively verified over all **64** fact combinations in `src/spec/rules.ts`: **1** direct, **63** formal (**60** require mandatory non-author prior design review).

| Condition | Prior Design Review | Route | Required Guards |
| --- | --- | --- | --- |
| `known ∧ reversible ∧ bounded ∧ ¬contractChange ∧ ¬coreProduct ∧ ¬guaranteeChange` | No | `direct` | `currentProof`, `authorized` (+ `trustedFull` if target write) |
| `¬known ∨ ¬reversible ∨ coreProduct ∨ guaranteeChange` | **Mandatory (non-author)** | `formal` | `priorReview`, `currentProof`, `independentReview`, `authorized` (+ `trustedFull` if target write) |
| `known ∧ reversible ∧ ¬coreProduct ∧ ¬guaranteeChange ∧ (¬bounded ∨ contractChange)` | Conditional | `formal` | `currentProof`, `independentReview`, `authorized` (+ `trustedFull` if target write) |
