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

/-- Plan and result identity after parsing: stage, target and local check ID. -/
abbrev CheckKey := String × String × String

structure PlannedCheck where
  key : CheckKey
  optional : Bool := false

def mandatoryAt (stage : String) (checks : List PlannedCheck) : List CheckKey :=
  (checks.filter fun c => c.key.1 == stage && !c.optional).map PlannedCheck.key

def behaviorRefs (checks : List PlannedCheck) (stage target : String) (ids : List String) : Bool :=
  !ids.isEmpty && decide ids.Nodup &&
    ids.all (fun id => (mandatoryAt stage checks).contains (stage, target, id))

theorem behavior_refs_iff (checks : List PlannedCheck) (stage target : String) (ids : List String) :
    behaviorRefs checks stage target ids = true ↔
      ids ≠ [] ∧ ids.Nodup ∧ ∀ id ∈ ids, ∃ c ∈ checks,
        c.key = (stage, target, id) ∧ c.optional = false := by
  simp [behaviorRefs, mandatoryAt, and_assoc]
  intro _ _
  constructor
  · intro valid id m
    obtain ⟨c, found, _, required, key⟩ := valid id m
    exact ⟨c, found, key, required⟩
  · intro valid id m
    obtain ⟨c, found, key, required⟩ := valid id m
    exact ⟨c, found, by simp [key], required, key⟩

inductive StageVerdict where
  | pass | pending | fail
  deriving DecidableEq

/-- TS checks the concrete revision, commit, tree, artifact and assertion.
    For eligible rows a wrong rejection or verifier error is fail, not_run is pending. -/
structure StageRow where
  key : CheckKey
  direct : Bool
  matched : Bool
  outcome : StageVerdict

def StageRow.failed (required : List CheckKey) (r : StageRow) : Bool :=
  required.contains r.key && r.direct && r.matched && decide (r.outcome = .fail)

def onePass (rows : List StageRow) (key : CheckKey) : Bool :=
  match rows.filter (·.key == key) with
  | [r] => r.direct && r.matched && decide (r.outcome = .pass)
  | _ => false

def stageVerdict (required : List CheckKey) (rows : List StageRow) : StageVerdict :=
  if rows.any (StageRow.failed required) then .fail
  else if !required.isEmpty && required.all (onePass rows) then .pass
  else .pending

private theorem one_pass_iff (rows : List StageRow) (key : CheckKey) :
    onePass rows key = true ↔ ∃ r, rows.filter (·.key == key) = [r] ∧
      r.direct = true ∧ r.matched = true ∧ r.outcome = .pass := by
  unfold onePass
  cases rows.filter (·.key == key) with
  | nil => simp
  | cons r rest => cases rest <;> simp [and_assoc]

theorem stage_pass_iff (required : List CheckKey) (rows : List StageRow) :
    stageVerdict required rows = .pass ↔ required ≠ [] ∧ ∀ key ∈ required,
      ∃ r, rows.filter (·.key == key) = [r] ∧
        r.direct = true ∧ r.matched = true ∧ r.outcome = .pass := by
  unfold stageVerdict
  split
  · rename_i failed
    obtain ⟨r, m, h⟩ := List.any_eq_true.mp failed
    simp [StageRow.failed, and_assoc] at h
    have member : r ∈ rows.filter (·.key == r.key) := List.mem_filter.mpr ⟨m, by simp⟩
    refine iff_of_false (by decide) ?_
    intro good
    obtain ⟨key, _, _, fail⟩ := h
    obtain ⟨s, eq, _, _, pass⟩ := good.2 r.key key
    rw [eq, List.mem_singleton] at member
    exact StageVerdict.noConfusion (pass.symm.trans (member ▸ fail))
  · simp [one_pass_iff]

theorem stage_failure_dominates (required : List CheckKey) (rows : List StageRow)
    (r : StageRow) (m : r ∈ rows) (k : r.key ∈ required)
    (d : r.direct = true) (a : r.matched = true) (f : r.outcome = .fail) :
    stageVerdict required rows = .fail := by
  unfold stageVerdict
  exact if_pos (List.any_eq_true.mpr ⟨r, m, by simp [StageRow.failed, k, d, a, f]⟩)

theorem stage_permutation (required : List CheckKey) (xs ys : List StageRow) (p : xs.Perm ys) :
    stageVerdict required xs = stageVerdict required ys := by
  have failed : xs.any (StageRow.failed required) = ys.any (StageRow.failed required) := by
    apply Bool.eq_iff_iff.mpr
    simp [p.mem_iff]
  have same : onePass xs = onePass ys := by
    funext key
    apply Bool.eq_iff_iff.mpr
    simp only [one_pass_iff]
    have q := p.filter (·.key == key)
    constructor
    · rintro ⟨r, e, h⟩
      rw [e] at q
      exact ⟨r, q.singleton_eq.symm, h⟩
    · rintro ⟨r, e, h⟩
      rw [e] at q
      exact ⟨r, q.eq_singleton, h⟩
  simp only [stageVerdict, failed, same]

/-- The same plan and runs are exercised by the CLI in behavior-acceptance.test.ts. -/
def stageSamples : List (String × StageVerdict) :=
  let denial : StageRow := ⟨("candidate", "checkout", "deny"), true, true, .pass⟩
  let safe := { denial with key := ("candidate", "checkout", "unchanged") }
  let other := { denial with key := ("candidate", "checkout", "other") }
  let api := { denial with key := ("candidate", "api", "deny") }
  let live := { denial with key := ("activation", "checkout", "deny") }
  let slow := { denial with key := ("candidate", "checkout", "time"), outcome := .fail }
  let checks := [denial, safe, other, api, live].map (fun r => PlannedCheck.mk r.key false)
                ++ [⟨slow.key, true⟩]
  let candidate := stageVerdict (mandatoryAt "candidate" checks)
  let activation := stageVerdict (mandatoryAt "activation" checks)
  let complete := [api, denial, safe, other, slow]
  let conflict := [api, { denial with outcome := .fail }, denial, other]
  [("optionalFailure", candidate complete),
   ("wrongStage", activation complete),
   ("activated", activation [live]),
   ("unmappedMissing", candidate [api, denial, safe]),
   ("stale", candidate [api, { denial with matched := false }, safe, other]),
   ("indirect", candidate [api, { denial with direct := false }, safe, other]),
   ("duplicate", candidate (denial :: complete)),
   ("failureWithGap", candidate conflict),
   ("failureLast", candidate conflict.reverse)]

end DevNorm
