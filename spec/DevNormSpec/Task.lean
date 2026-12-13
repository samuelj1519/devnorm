import DevNormSpec.Core
import DevNormSpec.Route

namespace DevNorm

/-- Single-task workflow state (unbounded `rev` and `base`, replacing bounded TaskPolicy + Flow). -/
structure TaskState where
  phase : Phase
  facts : Facts
  rev : Rev
  base : Rev
  planRev : Rev
  approvedPlan : Option Rev := none
  proof : Option Pair := none
  contributors : List Nat := []
  review : Option (Pair × Nat) := none
  full : Option Evidence
  auth : Auth
  op : Perm
deriving DecidableEq, Repr

def TaskState.pair (s : TaskState) : Pair := ⟨s.base, s.rev⟩

def TaskState.hasCurrentFull (s : TaskState) : Bool :=
  match s.full with
  | some e => e.trusted && decide (e.pair = s.pair)
  | none => false

def TaskState.hasCurrentReview (s : TaskState) : Bool :=
  match s.review with
  | some (pair, reviewer) => decide (pair = s.pair ∧ reviewer ∉ s.contributors)
  | none => false

def TaskState.needsPrior (s : TaskState) : Bool :=
  s.facts.needsPriorReview

def TaskState.needsIndep (s : TaskState) : Bool :=
  s.op.needsTrustedFull && decide (route s.facts = .formal)

inductive TaskAct where
  | approvePlan
  | startWork
  | produceCandidate
  | recordProof
  | contribute (author : Nat)
  | recordReview (reviewer : Nat)
  | recordTrustedFull
  | execute
  | revise
  | revisePlan
  | advanceBase
  | stop
deriving DecidableEq, Repr

def hasGuard (gs : List Guard) (g : Guard) : Bool :=
  gs.contains g

def canStartWork (gs : List Guard) (s : TaskState) : Bool :=
  decide (s.phase = .assess ∨ s.phase = .plan) &&
  (!hasGuard gs .priorReview || !s.needsPrior || decide (s.approvedPlan = some s.planRev))

def canExecute (gs : List Guard) (s : TaskState) : Bool :=
  decide (s.phase = .ready) &&
  (!hasGuard gs .priorReview       || !s.needsPrior          || decide (s.approvedPlan = some s.planRev)) &&
  (!hasGuard gs .currentProof      || decide (s.proof = some s.pair)) &&
  (!hasGuard gs .independentReview || !s.needsIndep          || s.hasCurrentReview) &&
  (!hasGuard gs .trustedFull       || !s.op.needsTrustedFull || s.hasCurrentFull) &&
  (!hasGuard gs .authorized        || s.auth.contains s.op)

def taskStep (gs : List Guard) (s : TaskState) (a : TaskAct) : Option TaskState :=
  match a with
  | .approvePlan =>
    if s.phase = .assess ∨ s.phase = .plan then
      some { s with phase := .plan, approvedPlan := some s.planRev }
    else none
  | .startWork =>
    if canStartWork gs s then
      some { s with phase := .work }
    else none
  | .produceCandidate =>
    if s.phase = .work then
      some { s with phase := .ready }
    else none
  | .recordProof =>
    if s.phase = .ready then
      some { s with proof := some s.pair }
    else none
  | .contribute author =>
    if s.phase = .ready then
      some { s with contributors := author :: s.contributors }
    else none
  | .recordReview reviewer =>
    if s.phase = .ready ∧ reviewer ∉ s.contributors then
      some { s with review := some (s.pair, reviewer) }
    else none
  | .recordTrustedFull =>
    if s.phase = .ready then
      some { s with full := some { pair := s.pair, trusted := true } }
    else none
  | .execute =>
    if canExecute gs s then
      some { s with phase := .done }
    else none
  | .revise =>
    if s.phase = .ready then
      some { s with phase := .work, rev := s.rev + 1 }
    else none
  | .revisePlan =>
    if s.phase = .ready then
      some { s with phase := .assess, rev := s.rev + 1, planRev := s.planRev + 1, approvedPlan := none }
    else none
  | .advanceBase =>
    if s.phase = .ready then
      some { s with base := s.base + 1 }
    else none
  | .stop =>
    if s.phase ≠ .done ∧ s.phase ≠ .blocked then
      some { s with phase := .blocked }
    else none

def runTrace (gs : List Guard) (s : TaskState) : List TaskAct → Option TaskState
  | [] => some s
  | a :: rest =>
    match taskStep gs s a with
    | some s' => runTrace gs s' rest
    | none => none

/-- Core safety invariant over unbounded revisions, base advances, and permissions. -/
def TaskInv (s : TaskState) : Prop :=
  s.phase = .done →
    (s.needsPrior = true → s.approvedPlan = some s.planRev) ∧
    s.proof = some s.pair ∧
    (s.needsIndep = true → s.hasCurrentReview = true) ∧
    (s.op.needsTrustedFull = true → s.hasCurrentFull = true) ∧
    s.op ∈ s.auth

instance (s : TaskState) : Decidable (TaskInv s) := by
  unfold TaskInv
  infer_instance

theorem inv_step (s s' : TaskState) (a : TaskAct)
    (_hInv : TaskInv s) (hStep : taskStep Guard.all s a = some s') : TaskInv s' := by
  cases a <;> simp [taskStep] at hStep <;> rcases hStep with ⟨hCan, rfl⟩ <;>
    intro hd <;> try simp [hCan] at hd
  simp [canExecute, hasGuard, Guard.all] at hCan
  rcases hCan with ⟨⟨⟨⟨⟨_, hPrior⟩, hProof⟩, hIndep⟩, hFull⟩, hAuth⟩
  simp only [TaskState.needsPrior, TaskState.needsIndep, TaskState.hasCurrentReview,
             TaskState.hasCurrentFull, TaskState.pair] at *
  refine ⟨?_, hProof, ?_, ?_, hAuth⟩
  · intro hp; simp_all
  · intro hi; simp_all
  · intro hf; simp_all

theorem inv_run (s s' : TaskState) (tr : List TaskAct)
    (hInv : TaskInv s) (hRun : runTrace Guard.all s tr = some s') : TaskInv s' := by
  induction tr generalizing s with
  | nil =>
    simp [runTrace] at hRun
    subst hRun
    exact hInv
  | cons a rest ih =>
    simp [runTrace] at hRun
    cases hStep : taskStep Guard.all s a with
    | none => rw [hStep] at hRun; cases hRun
    | some mid =>
      rw [hStep] at hRun
      exact ih mid (inv_step s mid a hInv hStep) hRun

/-- Authority monotonicity: no workflow transition can ever expand permissions. -/
theorem auth_mono (gs : List Guard) (s s' : TaskState) (a : TaskAct)
    (hStep : taskStep gs s a = some s') : s'.auth = s.auth := by
  cases a <;> simp [taskStep] at hStep <;> rcases hStep with ⟨_, rfl⟩ <;> rfl

theorem auth_mono_run (gs : List Guard) (s s' : TaskState) (tr : List TaskAct)
    (hRun : runTrace gs s tr = some s') : s'.auth = s.auth := by
  induction tr generalizing s with
  | nil =>
    simp [runTrace] at hRun
    subst hRun
    rfl
  | cons a rest ih =>
    simp [runTrace] at hRun
    cases hStep : taskStep gs s a with
    | none => rw [hStep] at hRun; cases hRun
    | some mid =>
      rw [hStep] at hRun
      rw [ih mid hRun, auth_mono gs s mid a hStep]

/-- Non-terminal states always admit explicit obstruction handling (`stop`), guaranteeing no deadlock. -/
theorem non_terminal_can_stop (gs : List Guard) (s : TaskState)
    (hNotDone : s.phase ≠ .done) (hNotBlocked : s.phase ≠ .blocked) :
    ∃ s', taskStep gs s .stop = some s' ∧ s'.phase = .blocked := by
  exact ⟨{ s with phase := .blocked }, by simp [taskStep, hNotDone, hNotBlocked], rfl⟩

/-- Representative initial states for witnesses and guard-necessity counterexamples. -/
def formalMergeFacts : Facts :=
  { known := true, reversible := true, bounded := true,
    contractChange := false, coreProduct := true, guaranteeChange := false }

def directTaskFacts : Facts :=
  { known := true, reversible := true, bounded := true,
    contractChange := false, coreProduct := false, guaranteeChange := false }

def initFormalMerge (auth : Auth) : TaskState :=
  { phase := .assess, facts := formalMergeFacts, rev := 1, base := 1,
    planRev := 1, full := none,
    auth := auth, op := .merge }

def initDirectCommit : TaskState :=
  { phase := .assess, facts := directTaskFacts, rev := 1, base := 1,
    planRev := 1, full := none,
    auth := [.commitTask], op := .commitTask }

/-- Reachability witnesses (concrete executable traces checked by kernel `decide`). -/
theorem reach_direct_done :
    (runTrace Guard.all initDirectCommit
      [.startWork, .produceCandidate, .recordProof, .execute]).map (·.phase) = some .done := by
  decide

theorem reach_formal_done :
    (runTrace Guard.all (initFormalMerge [.merge])
      [.approvePlan, .startWork, .produceCandidate, .recordProof, .recordReview 3, .recordTrustedFull, .execute]).map (·.phase)
      = some .done := by
  decide

theorem reach_rechecked_after_rework :
    (runTrace Guard.all (initFormalMerge [.merge])
      [.approvePlan, .startWork, .produceCandidate, .recordProof, .recordReview 3,
       .revise, .produceCandidate, .recordProof, .recordReview 3, .recordTrustedFull, .execute]).map (fun s => (s.phase, s.rev))
      = some (.done, 2) := by
  decide

theorem reach_rechecked_after_base_advance :
    (runTrace Guard.all (initFormalMerge [.merge])
      [.approvePlan, .startWork, .produceCandidate, .recordProof, .recordReview 3, .recordTrustedFull,
       .advanceBase, .recordProof, .recordReview 3, .recordTrustedFull, .execute]).map (fun s => (s.phase, s.base))
      = some (.done, 2) := by
  decide

theorem revise_preserves_plan (s t : TaskState)
    (h : taskStep Guard.all s .revise = some t) :
    t.planRev = s.planRev ∧ t.approvedPlan = s.approvedPlan ∧
    t.contributors = s.contributors ∧ t.pair ≠ s.pair := by
  simp [taskStep] at h
  rcases h with ⟨_, rfl⟩
  simp [TaskState.pair]

theorem revise_plan_requires_prior (s t : TaskState) (hp : s.needsPrior = true)
    (h : taskStep Guard.all s .revisePlan = some t) :
    t.approvedPlan = none ∧ taskStep Guard.all t .startWork = none := by
  simp [taskStep] at h
  rcases h with ⟨_, rfl⟩
  simp [TaskState.needsPrior] at hp
  simp [taskStep, canStartWork, TaskState.needsPrior, hasGuard, Guard.all, hp]

theorem contributor_cannot_review (s : TaskState) (a : Nat) (h : a ∈ s.contributors) :
    taskStep Guard.all s (.recordReview a) = none := by
  simp [taskStep, h]

theorem late_contribution_invalidates_review (s t : TaskState) (a : Nat)
    (hr : s.review = some (s.pair, a)) (h : taskStep Guard.all s (.contribute a) = some t) :
    t.hasCurrentReview = false := by
  simp [taskStep] at h
  rcases h with ⟨_, rfl⟩
  simp [TaskState.hasCurrentReview, hr]

theorem base_advance_invalidates_review (s t : TaskState)
    (hr : s.hasCurrentReview = true) (h : taskStep Guard.all s .advanceBase = some t) :
    t.hasCurrentReview = false := by
  simp [taskStep] at h
  rcases h with ⟨_, rfl⟩
  cases he : s.review with
  | none => simp [TaskState.hasCurrentReview, he] at hr
  | some r =>
    rcases r with ⟨p, a⟩
    simp [TaskState.hasCurrentReview, he] at hr
    simp [TaskState.hasCurrentReview, he, hr.1, TaskState.pair]

/-- Neither a rewrite nor a new base erases a contribution to this task. -/
theorem task_history_mono (gs : List Guard) (s t : TaskState) (tr : List TaskAct)
    (run : runTrace gs s tr = some t) :
    s.base ≤ t.base ∧ s.rev ≤ t.rev ∧ s.contributors ⊆ t.contributors := by
  induction tr generalizing s with
  | nil => simp [runTrace] at run; subst t; simp
  | cons a rest ih =>
    cases step : taskStep gs s a with
    | none => simp [runTrace, step] at run
    | some u =>
      have one : s.base ≤ u.base ∧ s.rev ≤ u.rev ∧ s.contributors ⊆ u.contributors := by
        cases a <;> simp [taskStep] at step <;> rcases step with ⟨_, rfl⟩ <;> simp
      have tail := ih u (by simpa [runTrace, step] using run)
      exact ⟨Nat.le_trans one.1 tail.1, Nat.le_trans one.2.1 tail.2.1, List.Subset.trans one.2.2 tail.2.2⟩

/-- A previously current proof, review or full check stays stale on every continuation
    once the base or candidate has advanced, even if the old record is retained. -/
theorem stale_evidence_stays_invalid (gs : List Guard) (s u t : TaskState)
    (before after : List TaskAct) (start : runTrace gs s before = some u)
    (changed : s.pair ≠ u.pair) (finish : runTrace gs u after = some t) :
    (t.proof = some s.pair → t.proof ≠ some t.pair) ∧
    (∀ a, t.review = some (s.pair, a) → t.hasCurrentReview = false) ∧
    (∀ trusted, t.full = some ⟨s.pair, trusted⟩ → t.hasCurrentFull = false) := by
  have ne : s.pair ≠ t.pair := by
    obtain ⟨b, r, _⟩ := task_history_mono _ _ _ _ start
    obtain ⟨b', r', _⟩ := task_history_mono _ _ _ _ finish
    intro same
    have hb : s.base = t.base := congrArg Pair.base same
    have hr : s.rev = t.rev := congrArg Pair.candidate same
    exact changed (by rw [TaskState.pair, TaskState.pair, Nat.le_antisymm b (hb.symm ▸ b'),
      Nat.le_antisymm r (hr.symm ▸ r')])
  exact ⟨fun h => by simp [h, ne],
    fun a h => by simp [TaskState.hasCurrentReview, h, ne],
    fun trusted h => by simp [TaskState.hasCurrentFull, h, ne]⟩

theorem contributor_excluded_after_trace (gs : List Guard) (s t : TaskState)
    (tr : List TaskAct) (run : runTrace gs s tr = some t)
    (a : Nat) (author : a ∈ s.contributors) :
    taskStep Guard.all t (.recordReview a) = none :=
  contributor_cannot_review t a ((task_history_mono _ _ _ _ run).2.2 author)

/-- Decision probes for the CLI tests. A and B are retained authors, C is independent. -/
def taskSamples : List (String × Bool) :=
  let ready : List TaskAct := [.approvePlan, .startWork, .produceCandidate, .contribute 1]
  let checks : List TaskAct := [.recordProof, .recordTrustedFull]
  let signed := ready ++ checks ++ [.recordReview 3]
  let next := signed ++ [.revise, .produceCandidate, .contribute 2] ++ checks
  let plan := signed ++ [.revisePlan]
  let test := fun (tr : List TaskAct) =>
    (runTrace Guard.all (initFormalMerge [.merge]) (tr ++ [.execute])).isSome
  [("unsigned", test (ready ++ checks)),
   ("signed", test signed),
   ("revised", test next),
   ("authorA", test (next ++ [.recordReview 1])),
   ("authorB", test (next ++ [.recordReview 2])),
   ("independent", test (next ++ [.recordReview 3])),
   ("newBase", test (signed ++ [.advanceBase] ++ checks)),
   ("newPlan", test (plan ++ [.startWork, .produceCandidate, .recordReview 3] ++ checks)),
   ("reapproved", test (plan ++ ready ++ [.recordReview 3] ++ checks))]

/-- Guard necessity: removing ANY single guard from `Guard.all` admits a concrete counterexample trace
    reaching a state that violates `TaskInv` (replaces 100+ legacy negative-control TLA+ runs). -/
def violatesAfter (g : Guard) (init : TaskState) (tr : List TaskAct) : Bool :=
  match runTrace (Guard.all.erase g) init tr with
  | some s' => !decide (TaskInv s')
  | none => false

theorem guards_necessary : ∀ g ∈ Guard.all, ∃ init tr, violatesAfter g init tr = true := by
  intro g hg
  simp [Guard.all] at hg
  rcases hg with rfl | rfl | rfl | rfl | rfl
  · -- Removing priorReview lets a coreProduct formal task complete without plan approval
    exact ⟨initFormalMerge [.merge],
      [.startWork, .produceCandidate, .recordProof, .recordReview 3, .recordTrustedFull, .execute],
      by decide⟩
  · -- Removing currentProof lets a task complete after rework with stale proof (old candidate)
    exact ⟨initFormalMerge [.merge],
      [.approvePlan, .startWork, .produceCandidate, .recordProof, .revise,
       .produceCandidate, .recordReview 3, .recordTrustedFull, .execute],
      by decide⟩
  · -- Removing independentReview lets a formal task complete without non-author review
    exact ⟨initFormalMerge [.merge],
      [.approvePlan, .startWork, .produceCandidate, .recordProof, .recordTrustedFull, .execute],
      by decide⟩
  · -- Removing trustedFull lets a merge execute after target base moved (stale full proof)
    exact ⟨initFormalMerge [.merge],
      [.approvePlan, .startWork, .produceCandidate, .recordProof, .recordReview 3,
       .recordTrustedFull, .advanceBase, .recordProof, .recordReview 3, .execute],
      by decide⟩
  · -- Removing authorized lets a merge execute with empty authority
    exact ⟨initFormalMerge [],
      [.approvePlan, .startWork, .produceCandidate, .recordProof, .recordReview 3, .recordTrustedFull, .execute],
      by decide⟩

/-- Outcome & follow-up operation separation (preserving real-work/Outcome.tla invariants:
    NewIdAfterResult, ServiceChecked, ObservedValue). -/
inductive OpEffect where
  | none
  | unknown
  | confirmed
  | absent
deriving DecidableEq, Repr

structure OutcomeState where
  opId : Nat
  effect : OpEffect
  serviceChecked : Bool
  delivered : Bool
  userTaskDone : Bool
  valueObserved : Bool
deriving DecidableEq, Repr

inductive OutcomeAct where
  | submit
  | confirmEffect
  | confirmAbsent
  | verifyService
  | observeUserTask
  | observeValue
  | openFollowUp
deriving DecidableEq, Repr

def outcomeStep (s : OutcomeState) (a : OutcomeAct) : Option OutcomeState :=
  match a with
  | .submit =>
    if s.effect = .none then some { s with effect := .unknown } else none
  | .confirmEffect =>
    if s.effect = .unknown then some { s with effect := .confirmed, delivered := true } else none
  | .confirmAbsent =>
    if s.effect = .unknown then some { s with effect := .absent } else none
  | .verifyService =>
    if s.effect = .confirmed then some { s with serviceChecked := true } else none
  | .observeUserTask =>
    if s.delivered && s.serviceChecked then some { s with userTaskDone := true } else none
  | .observeValue =>
    if s.userTaskDone then some { s with valueObserved := true } else none
  | .openFollowUp =>
    -- NewIdAfterResult: forbidden to allocate a new opId while current effect is still unknown;
    -- per-operation delivery and verification flags reset for the new operation.
    if s.effect = .confirmed ∨ s.effect = .absent then
      some { s with
        opId := s.opId + 1,
        effect := .none,
        delivered := false,
        serviceChecked := false,
        userTaskDone := false,
        valueObserved := false }
    else none

def OutcomeInv (s : OutcomeState) : Prop :=
  (s.effect = .confirmed → s.delivered = true) ∧
  (s.valueObserved = true → s.userTaskDone = true) ∧
  (s.userTaskDone = true → s.delivered = true ∧ s.serviceChecked = true) ∧
  (s.serviceChecked = true → s.delivered = true)

theorem outcome_new_id_never_while_unknown (s s' : OutcomeState)
    (h : outcomeStep s .openFollowUp = some s') : s.effect ≠ .unknown := by
  simp [outcomeStep] at h
  rcases h with ⟨hEff, _⟩
  intro hUnk
  rw [hUnk] at hEff
  cases hEff with
  | inl h1 => cases h1
  | inr h2 => cases h2

theorem outcome_followup_resets_verification (s s' : OutcomeState)
    (h : outcomeStep s .openFollowUp = some s') :
    s'.opId = s.opId + 1 ∧
    s'.effect = .none ∧
    s'.delivered = false ∧
    s'.serviceChecked = false ∧
    s'.userTaskDone = false ∧
    s'.valueObserved = false := by
  simp [outcomeStep] at h
  rcases h with ⟨_, rfl⟩
  exact ⟨rfl, rfl, rfl, rfl, rfl, rfl⟩

theorem outcome_inv_step (s s' : OutcomeState) (a : OutcomeAct)
    (hInv : OutcomeInv s) (hStep : outcomeStep s a = some s') : OutcomeInv s' := by
  rcases hInv with ⟨h0, h1, h2, h3⟩
  cases a <;> simp [outcomeStep] at hStep
  · rcases hStep with ⟨_, rfl⟩
    exact ⟨(fun h => by cases h), h1, h2, h3⟩
  · rcases hStep with ⟨_, rfl⟩
    exact ⟨(fun _ => rfl), h1, (fun hu => ⟨rfl, (h2 hu).2⟩), (fun _ => rfl)⟩
  · rcases hStep with ⟨_, rfl⟩
    exact ⟨(fun h => by cases h), h1, h2, h3⟩
  · rcases hStep with ⟨hConf, rfl⟩
    have hDel : s.delivered = true := h0 hConf
    exact ⟨h0, h1, (fun _ => ⟨hDel, rfl⟩), (fun _ => hDel)⟩
  · rcases hStep with ⟨⟨hDel, hSvc⟩, rfl⟩
    exact ⟨h0, (fun _ => rfl), (fun _ => ⟨hDel, hSvc⟩), h3⟩
  · rcases hStep with ⟨hDone, rfl⟩
    exact ⟨h0, (fun _ => hDone), h2, h3⟩
  · rcases hStep with ⟨_, rfl⟩
    exact ⟨(fun h => by cases h), (fun h => by cases h), (fun h => by cases h), (fun h => by cases h)⟩

/-- The original one-way invariant alone admits a spurious completion. -/
theorem outcome_inv_counterexample :
    let s : OutcomeState := ⟨1, .unknown, true, true, true, true⟩
    OutcomeInv s ∧ s.userTaskDone = true ∧ s.effect ≠ .confirmed := by
  simp [OutcomeInv]

def runOutcome (s : OutcomeState) : List OutcomeAct → Option OutcomeState
  | [] => some s
  | a :: rest => (outcomeStep s a).bind (fun u => runOutcome u rest)

theorem outcome_history (s t : OutcomeState) (tr : List OutcomeAct)
    (inv : OutcomeInv s) (known : s.delivered = true → s.effect = .confirmed)
    (run : runOutcome s tr = some t) :
    OutcomeInv t ∧ (t.delivered = true → t.effect = .confirmed) := by
  induction tr generalizing s with
  | nil => simp [runOutcome] at run; subst t; exact ⟨inv, known⟩
  | cons a rest ih =>
    cases step : outcomeStep s a with
    | none => simp [runOutcome, step] at run
    | some u =>
      apply ih u (outcome_inv_step s u a inv step) _ (by simpa [runOutcome, step] using run)
      cases a <;> simp [outcomeStep] at step <;> rcases step with ⟨h, rfl⟩ <;> simp_all

/-- From a fresh operation, completion always needs the current operation's confirmed
    effect and service check. The converse does not follow until the user task is observed. -/
theorem outcome_completion_requires_confirmation (id : Nat) (t : OutcomeState)
    (tr : List OutcomeAct)
    (run : runOutcome ⟨id, .none, false, false, false, false⟩ tr = some t)
    (done : t.userTaskDone = true ∨ t.valueObserved = true) :
    t.effect = .confirmed ∧ t.delivered = true ∧ t.serviceChecked = true ∧ t.userTaskDone = true := by
  have facts := outcome_history _ _ _ (by simp [OutcomeInv]) (by simp) run
  have user := done.elim (fun h => h) facts.1.2.1
  have ready := facts.1.2.2.1 user
  exact ⟨facts.2 ready.1, ready.1, ready.2, user⟩

-- Enumerate every effect and flag vector, including unreachable states. Also
-- check that a resolved operation actually opens a successor (no vacuous pass).
private def followUpCases : Bool := Id.run do
  for id in [0, 1, 1000000] do
    for effect in [OpEffect.none, .unknown, .confirmed, .absent] do
      for mask in List.range 16 do
        let s : OutcomeState := ⟨id, effect, mask.testBit 0, mask.testBit 1,
          mask.testBit 2, mask.testBit 3⟩
        let want : Option OutcomeState := match effect with
          | .confirmed | .absent => some ⟨id + 1, .none, false, false, false, false⟩
          | _ => none
        if outcomeStep s .openFollowUp != want then return false
  return true

#guard followUpCases

end DevNorm
