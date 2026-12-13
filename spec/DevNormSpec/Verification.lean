namespace DevNorm

/-- Typed step data after parsing. The outer receipt fields are checked separately. -/
structure CheckResult where
  id : String
  ok : Bool
  exit : Int

def CheckResult.passed (r : CheckResult) : Bool :=
  r.id != "" && r.ok && r.exit == 0

/-- The step loop of completeRun in src/kit/verify.ts. Only membership of seen IDs matters. -/
def scanChecks (required seen : List String) : List CheckResult → Bool
  | [] => required.all (seen.contains ·)
  | r :: rest => r.passed && !seen.contains r.id && scanChecks required (r.id :: seen) rest

theorem scan_checks_iff (required seen : List String) (rows : List CheckResult)
    (unique : seen.Nodup) :
    scanChecks required seen rows = true ↔
      (∀ r ∈ rows, r.passed = true) ∧
      (rows.map CheckResult.id ++ seen).Nodup ∧
      required ⊆ rows.map CheckResult.id ++ seen := by
  induction rows generalizing seen with
  | nil => simp [scanChecks, unique, List.subset_def]
  | cons r rest ih =>
    by_cases h : r.id ∈ seen
    · simp [scanChecks, h]
    · have p : (rest.map CheckResult.id ++ r.id :: seen).Perm
          (r.id :: (rest.map CheckResult.id ++ seen)) := List.perm_middle
      have coverage : required ⊆ rest.map CheckResult.id ++ r.id :: seen ↔
          required ⊆ r.id :: (rest.map CheckResult.id ++ seen) :=
        ⟨fun s _ m => p.mem_iff.mp (s m), fun s _ m => p.mem_iff.mpr (s m)⟩
      rw [scanChecks, Bool.and_eq_true, ih _ (List.nodup_cons.mpr ⟨h, unique⟩),
        p.nodup_iff, coverage]
      simp [h, and_assoc]

theorem checks_permutation (required : List String) (xs ys : List CheckResult)
    (p : xs.Perm ys) : scanChecks required [] xs = scanChecks required [] ys := by
  have ids := p.map CheckResult.id
  apply Bool.eq_iff_iff.mpr
  simp only [scan_checks_iff _ _ _ List.nodup_nil, List.append_nil, ids.nodup_iff]
  exact and_congr
    ⟨fun h x m => h x (p.mem_iff.mpr m), fun h x m => h x (p.mem_iff.mp m)⟩
    (and_congr_right fun _ =>
      ⟨fun s _ m => ids.mem_iff.mp (s m), fun s _ m => ids.mem_iff.mpr (s m)⟩)

theorem failed_check_blocks (required : List String) (xs ys : List CheckResult)
    (r : CheckResult) (bad : r.ok = false ∨ r.exit ≠ 0 ∨ r.id = "") :
    scanChecks required [] (xs ++ r :: ys) = false := by
  apply Bool.eq_false_iff.mpr
  intro passed
  have h := ((scan_checks_iff _ _ _ List.nodup_nil).mp passed).1 r (by simp)
  rcases bad with hbad | hbad | hbad <;> simp [CheckResult.passed, hbad] at h

theorem duplicate_check_blocks (required : List String) (xs ys zs : List CheckResult)
    (r s : CheckResult) (same : r.id = s.id) :
    scanChecks required [] (xs ++ r :: (ys ++ s :: zs)) = false := by
  rw [checks_permutation _ _ _ List.perm_middle]
  apply Bool.eq_false_iff.mpr
  intro passed
  have h := ((scan_checks_iff _ _ _ List.nodup_nil).mp passed).2.1
  simp [same] at h

/-- A last-value lookup accepts a failed run when a second row overwrites the failure. -/
theorem last_wins_counterexample :
    let rows : List CheckResult := [⟨"tests", false, 1⟩, ⟨"tests", true, 0⟩]
    (rows.reverse.find? (·.id == "tests")).any CheckResult.passed = true ∧
    scanChecks ["tests"] [] rows = false ∧
    scanChecks ["tests"] [] rows.tail = true := by
  decide

end DevNorm
