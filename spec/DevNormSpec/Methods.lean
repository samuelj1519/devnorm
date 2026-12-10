import DevNormSpec.Core

namespace DevNorm

/-- Section 2.4: Parameterized work-method & rework budget termination.
    Proves strict rank decrease for ANY `maxRework : Nat` (unbounded, replacing `MaxRework = 2`). -/
inductive MethodPhase where
  | diagnose
  | redTest
  | implement
  | greenVerify
  | settled
  | paused
deriving DecidableEq, Repr

def MethodPhase.rank : MethodPhase → Nat
  | .diagnose    => 4
  | .redTest     => 3
  | .implement   => 2
  | .greenVerify => 1
  | .settled     => 0
  | .paused      => 0

structure MethodState where
  phase : MethodPhase
  budgetLeft : Nat
  redObserved : Bool
  isEnvFailure : Bool
deriving DecidableEq, Repr

inductive MethodAct where
  | writeFailingTest
  | envFailure          -- consumes budget, does NOT count as green/red product proof
  | applyFix
  | verifyGreen
  | rework              -- consumes 1 budget unit
  | settle
  | pauseAtLimit
deriving DecidableEq, Repr

/-- Lexicographic termination measure encoded as a single Nat: `budgetLeft * 5 + phase.rank`. -/
def MethodState.measure (s : MethodState) : Nat :=
  s.budgetLeft * 5 + s.phase.rank

def methodStep (s : MethodState) (a : MethodAct) : Option MethodState :=
  match a with
  | .writeFailingTest =>
    if s.phase = .diagnose then
      some { s with phase := .redTest, redObserved := true, isEnvFailure := false }
    else none
  | .envFailure =>
    if s.phase ≠ .settled ∧ s.phase ≠ .paused ∧ s.budgetLeft > 0 then
      some { s with budgetLeft := s.budgetLeft - 1, isEnvFailure := true }
    else none
  | .applyFix =>
    if s.phase = .redTest ∧ s.redObserved ∧ !s.isEnvFailure then
      some { s with phase := .implement }
    else none
  | .verifyGreen =>
    if s.phase = .implement then
      some { s with phase := .greenVerify }
    else none
  | .rework =>
    if s.phase = .greenVerify ∧ s.budgetLeft > 0 then
      some { s with phase := .diagnose, budgetLeft := s.budgetLeft - 1, redObserved := false }
    else none
  | .settle =>
    if s.phase = .greenVerify ∧ s.redObserved ∧ !s.isEnvFailure then
      some { s with phase := .settled }
    else none
  | .pauseAtLimit =>
    if s.phase ≠ .settled ∧ s.phase ≠ .paused then
      some { s with phase := .paused }
    else none

/-- Every transition strictly decreases `MethodState.measure`, proving termination for all `budgetLeft : Nat`. -/
theorem method_step_decreases_measure (s s' : MethodState) (a : MethodAct)
    (hStep : methodStep s a = some s') : s'.measure < s.measure := by
  cases a <;> simp [methodStep] at hStep
  · rcases hStep with ⟨hP, rfl⟩
    simp [MethodState.measure, MethodPhase.rank, hP]
  · rcases hStep with ⟨⟨_, hPos⟩, rfl⟩
    simp [MethodState.measure]
    omega
  · rcases hStep with ⟨⟨hP, _⟩, rfl⟩
    simp [MethodState.measure, MethodPhase.rank, hP]
  · rcases hStep with ⟨hP, rfl⟩
    simp [MethodState.measure, MethodPhase.rank, hP]
  · rcases hStep with ⟨⟨hP, hPos⟩, rfl⟩
    simp [MethodState.measure, MethodPhase.rank, hP]
    omega
  · rcases hStep with ⟨⟨hP, _⟩, rfl⟩
    simp [MethodState.measure, MethodPhase.rank, hP]
  · rcases hStep with ⟨⟨h1, h2⟩, rfl⟩
    cases hP : s.phase <;> simp_all [MethodState.measure, MethodPhase.rank]

/-- Environment failure alone never satisfies TDD red-test prerequisite (`applyFix`). -/
theorem env_failure_blocks_apply_fix (s : MethodState) (hEnv : s.isEnvFailure = true) :
    methodStep s .applyFix = none := by
  simp [methodStep, hEnv]

end DevNorm
