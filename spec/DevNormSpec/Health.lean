import DevNormSpec.Core

namespace DevNorm

/-- Section 3.1 & 3.2: Periodic health check & second-occurrence structural prevention.
    When a reviewer finds the same issue class a second time, a ticket or non-automatable reason
    MUST be recorded before the cycle can close. -/
structure HealthState where
  findings : Nat
  hasPreventionRecord : Bool  -- ticket for automated check OR documented non-automatable rationale
  blockersOpen : Bool
  closed : Bool
deriving DecidableEq, Repr

inductive HealthAct where
  | recordFinding
  | registerPrevention
  | resolveBlockers
  | closeCycle
deriving DecidableEq, Repr

def canCloseHealth (requirePrevention : Bool) (s : HealthState) : Bool :=
  !s.blockersOpen &&
  (!requirePrevention || decide (s.findings < 2) || s.hasPreventionRecord)

def healthStep (requirePrevention : Bool) (s : HealthState) (a : HealthAct) : Option HealthState :=
  match a with
  | .recordFinding =>
    if !s.closed then some { s with findings := s.findings + 1 } else none
  | .registerPrevention =>
    if !s.closed then some { s with hasPreventionRecord := true } else none
  | .resolveBlockers =>
    if !s.closed then some { s with blockersOpen := false } else none
  | .closeCycle =>
    if !s.closed && canCloseHealth requirePrevention s then
      some { s with closed := true }
    else none

def HealthInv (s : HealthState) : Prop :=
  s.closed = true → s.blockersOpen = false ∧ (s.findings ≥ 2 → s.hasPreventionRecord = true)

theorem health_inv_step (s s' : HealthState) (a : HealthAct)
    (_hInv : HealthInv s) (hStep : healthStep true s a = some s') : HealthInv s' := by
  cases a <;> simp [healthStep] at hStep
  · rcases hStep with ⟨hNotClosed, rfl⟩
    intro hC; simp_all
  · rcases hStep with ⟨hNotClosed, rfl⟩
    intro hC; simp_all
  · rcases hStep with ⟨hNotClosed, rfl⟩
    intro hC; simp_all
  · rcases hStep with ⟨⟨_, hCan⟩, rfl⟩
    intro _
    simp [canCloseHealth] at hCan
    rcases hCan with ⟨hNoBlock, hPrev⟩
    refine ⟨hNoBlock, ?_⟩
    intro hGe
    dsimp at hGe
    rcases hPrev with hLt | hRec
    · omega
    · exact hRec

theorem health_prevention_guard_necessary :
    let s0 : HealthState := { findings := 2, hasPreventionRecord := false, blockersOpen := false, closed := false }
    ∃ s', healthStep false s0 .closeCycle = some s' ∧ ¬ HealthInv s' := by
  refine ⟨{ findings := 2, hasPreventionRecord := false, blockersOpen := false, closed := true }, by decide, ?_⟩
  intro h
  have h2 := (h rfl).2 (by decide)
  cases h2


/-- Projection for one rule, target and measure. Inputs describe confirmed facts.
    An event identity is immutable. Only a fresh applicable event invalidates proof. -/
structure Safeguard where
  seen : List Nat
  revision : Nat
  active : Bool
  outstanding : List Nat
deriving DecidableEq, Repr

def observeEvent (s : Safeguard) (id : Nat) (applies : Bool) : Safeguard :=
  if id ∈ s.seen then s else
  if applies then
    ⟨id :: s.seen, s.revision + 1, false, id :: s.outstanding⟩
  else { s with seen := id :: s.seen }

def activateMeasure (s : Safeguard) (base : Nat) (checked : List Nat)
    (verified deployed : Bool) : Option Safeguard :=
  if s.revision = base ∧ verified ∧ deployed ∧ s.outstanding.all (· ∈ checked) then
    some { s with revision := base + 1, active := true, outstanding := [] }
  else none

def closeWithOwner (s : Safeguard) (owner : Bool) : Option (List Nat × Safeguard) :=
  if s.outstanding.isEmpty || owner then some (s.outstanding, s) else none

theorem event_replay (s : Safeguard) (id : Nat) (a : Bool) :
    observeEvent (observeEvent s id a) id a = observeEvent s id a := by
  by_cases h : id ∈ s.seen <;> cases a <;> simp [observeEvent, h]

theorem applicable_event_reopens (s : Safeguard) (id : Nat) (h : id ∉ s.seen) :
    (observeEvent s id true).active = false ∧
    (observeEvent s id true).outstanding = id :: s.outstanding := by
  simp [observeEvent, h]

theorem old_proof_rejected (s : Safeguard) (id : Nat) (h : id ∉ s.seen) (checked : List Nat) :
    activateMeasure (observeEvent s id true) s.revision checked true true = none := by
  simp [activateMeasure, observeEvent, h]

theorem activation_covers_events (s t : Safeguard) (base : Nat) (checked : List Nat)
    (v d : Bool) (h : activateMeasure s base checked v d = some t) :
    s.revision = base ∧ v = true ∧ d = true ∧ ∀ id ∈ s.outstanding, id ∈ checked := by
  simp [activateMeasure] at h
  exact h.1

theorem closure_preserves_debt (s t : Safeguard) (snapshot : List Nat) (owner : Bool)
    (h : closeWithOwner s owner = some (snapshot, t)) :
    snapshot = s.outstanding ∧ t = s ∧ (s.outstanding ≠ [] → owner = true) := by
  simp [closeWithOwner] at h
  rcases h with ⟨ho, rfl, rfl⟩
  exact ⟨rfl, rfl, ho.resolve_left⟩

end DevNorm
