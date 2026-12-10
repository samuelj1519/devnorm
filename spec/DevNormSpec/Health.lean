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

end DevNorm
