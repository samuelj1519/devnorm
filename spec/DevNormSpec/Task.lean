import DevNormSpec.Core
import DevNormSpec.Route

namespace DevNorm

/-- Single-task workflow state (unbounded `rev` and `base`, replacing bounded TaskPolicy + Flow). -/
structure TaskState where
  phase : Phase
  facts : Facts
  rev : Rev
  base : Rev
  planRev : Rev          -- 0 = no non-author prior design review
  proofRev : Rev         -- 0 = no passing verification for current candidate
  reviewRev : Rev        -- 0 = no non-author independent review for current candidate
  full : Option Evidence
  auth : Auth
  op : Perm
deriving DecidableEq, Repr

def TaskState.pair (s : TaskState) : Pair := ⟨s.base, s.rev⟩

def TaskState.hasCurrentFull (s : TaskState) : Bool :=
  match s.full with
  | some e => e.trusted && decide (e.pair = s.pair)
  | none => false

def TaskState.needsPrior (s : TaskState) : Bool :=
  s.facts.needsPriorReview

def TaskState.needsIndep (s : TaskState) : Bool :=
  decide (route s.facts = .formal)

inductive TaskAct where
  | approvePlan
  | startWork
  | produceCandidate
  | recordProof
  | recordReview
  | recordTrustedFull
  | execute
  | revise
  | advanceBase
  | stop
deriving DecidableEq, Repr

def hasGuard (gs : List Guard) (g : Guard) : Bool :=
  gs.contains g

def canStartWork (gs : List Guard) (s : TaskState) : Bool :=
  decide (s.phase = .assess ∨ s.phase = .plan) &&
  (!hasGuard gs .priorReview || !s.needsPrior || decide (s.planRev = s.rev))

def canExecute (gs : List Guard) (s : TaskState) : Bool :=
  decide (s.phase = .ready) &&
  (!hasGuard gs .priorReview       || !s.needsPrior          || decide (s.planRev = s.rev)) &&
  (!hasGuard gs .currentProof      || decide (s.proofRev = s.rev)) &&
  (!hasGuard gs .independentReview || !s.needsIndep          || decide (s.reviewRev = s.rev)) &&
  (!hasGuard gs .trustedFull       || !s.op.needsTrustedFull || s.hasCurrentFull) &&
  (!hasGuard gs .authorized        || s.auth.contains s.op)

def taskStep (gs : List Guard) (s : TaskState) (a : TaskAct) : Option TaskState :=
  match a with
  | .approvePlan =>
    if s.phase = .assess ∨ s.phase = .plan then
      some { s with phase := .plan, planRev := s.rev }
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
      some { s with proofRev := s.rev }
    else none
  | .recordReview =>
    if s.phase = .ready then
      some { s with reviewRev := s.rev }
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
      some { s with phase := .work, rev := s.rev + 1, proofRev := 0, reviewRev := 0,
                    planRev := if s.needsPrior then s.rev + 1 else s.planRev }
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
    (s.needsPrior = true → s.planRev = s.rev) ∧
    s.proofRev = s.rev ∧
    (s.needsIndep = true → s.reviewRev = s.rev) ∧
    (s.op.needsTrustedFull = true → s.hasCurrentFull = true) ∧
    s.op ∈ s.auth

instance (s : TaskState) : Decidable (TaskInv s) := by
  unfold TaskInv
  infer_instance

theorem inv_step (s s' : TaskState) (a : TaskAct)
    (_hInv : TaskInv s) (hStep : taskStep Guard.all s a = some s') : TaskInv s' := by
  cases a <;> simp [taskStep] at hStep
  · rcases hStep with ⟨_, rfl⟩; intro h; simp at h
  · rcases hStep with ⟨_, rfl⟩; intro h; simp at h
  · rcases hStep with ⟨_, rfl⟩; intro h; simp at h
  · rcases hStep with ⟨hReady, rfl⟩; intro h; simp [hReady] at h
  · rcases hStep with ⟨hReady, rfl⟩; intro h; simp [hReady] at h
  · rcases hStep with ⟨hReady, rfl⟩; intro h; simp [hReady] at h
  · rcases hStep with ⟨hCan, rfl⟩
    intro _
    simp [canExecute, hasGuard, Guard.all] at hCan
    rcases hCan with ⟨⟨⟨⟨⟨_, hPrior⟩, hProof⟩, hIndep⟩, hFull⟩, hAuth⟩
    simp only [TaskState.needsPrior, TaskState.needsIndep, TaskState.hasCurrentFull, TaskState.pair] at *
    refine ⟨?_, hProof, ?_, ?_, hAuth⟩
    · intro hp; simp_all
    · intro hi; simp_all
    · intro hf; simp_all
  · rcases hStep with ⟨_, rfl⟩; intro h; simp at h
  · rcases hStep with ⟨hReady, rfl⟩; intro h; simp [hReady] at h
  · rcases hStep with ⟨_, rfl⟩; intro h; simp at h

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
    planRev := 0, proofRev := 0, reviewRev := 0, full := none,
    auth := auth, op := .merge }

def initDirectCommit : TaskState :=
  { phase := .assess, facts := directTaskFacts, rev := 1, base := 1,
    planRev := 0, proofRev := 0, reviewRev := 0, full := none,
    auth := [.commitTask], op := .commitTask }

/-- Reachability witnesses (concrete executable traces checked by kernel `decide`). -/
theorem reach_direct_done :
    (runTrace Guard.all initDirectCommit
      [.startWork, .produceCandidate, .recordProof, .execute]).map (·.phase) = some .done := by
  decide

theorem reach_formal_done :
    (runTrace Guard.all (initFormalMerge [.merge])
      [.approvePlan, .startWork, .produceCandidate, .recordProof, .recordReview, .recordTrustedFull, .execute]).map (·.phase)
      = some .done := by
  decide

theorem reach_rechecked_after_rework :
    (runTrace Guard.all (initFormalMerge [.merge])
      [.approvePlan, .startWork, .produceCandidate, .recordProof, .recordReview,
       .revise, .produceCandidate, .recordProof, .recordReview, .recordTrustedFull, .execute]).map (fun s => (s.phase, s.rev))
      = some (.done, 2) := by
  decide

theorem reach_rechecked_after_base_advance :
    (runTrace Guard.all (initFormalMerge [.merge])
      [.approvePlan, .startWork, .produceCandidate, .recordProof, .recordReview, .recordTrustedFull,
       .advanceBase, .recordTrustedFull, .execute]).map (fun s => (s.phase, s.base))
      = some (.done, 2) := by
  decide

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
      [.startWork, .produceCandidate, .recordProof, .recordReview, .recordTrustedFull, .execute],
      by decide⟩
  · -- Removing currentProof lets a task complete after rework with stale proof (proofRev = 0 ≠ rev = 2)
    exact ⟨initFormalMerge [.merge],
      [.approvePlan, .startWork, .produceCandidate, .recordProof, .revise,
       .produceCandidate, .recordReview, .recordTrustedFull, .execute],
      by decide⟩
  · -- Removing independentReview lets a formal task complete without non-author review
    exact ⟨initFormalMerge [.merge],
      [.approvePlan, .startWork, .produceCandidate, .recordProof, .recordTrustedFull, .execute],
      by decide⟩
  · -- Removing trustedFull lets a merge execute after target base moved (stale full proof)
    exact ⟨initFormalMerge [.merge],
      [.approvePlan, .startWork, .produceCandidate, .recordProof, .recordReview,
       .recordTrustedFull, .advanceBase, .execute],
      by decide⟩
  · -- Removing authorized lets a merge execute with empty authority
    exact ⟨initFormalMerge [],
      [.approvePlan, .startWork, .produceCandidate, .recordProof, .recordReview, .recordTrustedFull, .execute],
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
    -- NewIdAfterResult: forbidden to allocate a new opId while current effect is still unknown
    if s.effect = .confirmed ∨ s.effect = .absent then
      some { s with opId := s.opId + 1, effect := .none }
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
    exact ⟨(fun h => by cases h), h1, h2, h3⟩

end DevNorm
