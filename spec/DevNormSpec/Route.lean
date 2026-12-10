import DevNormSpec.Facts

namespace DevNorm

inductive Route where
  | direct
  | formal
deriving DecidableEq, Repr

def Route.toString : Route → String
  | .direct => "direct"
  | .formal => "formal"

/-- Total deterministic task routing function (Section 2.2). -/
def route (f : Facts) : Route :=
  if !f.needsPriorReview && f.bounded && !f.contractChange then .direct else .formal

/-- Exhaustive kernel-checked equivalence across all 2^6 = 64 fact combinations. -/
theorem route_direct_iff (f : Facts) :
    route f = .direct ↔
      (f.known = true ∧ f.reversible = true ∧ f.bounded = true ∧
       f.contractChange = false ∧ f.coreProduct = false ∧ f.guaranteeChange = false) := by
  cases f with
  | mk k r b c p g =>
    cases k <;> cases r <;> cases b <;> cases c <;> cases p <;> cases g <;> decide

theorem route_formal_iff (f : Facts) :
    route f = .formal ↔
      (f.known = false ∨ f.reversible = false ∨ f.bounded = false ∨
       f.contractChange = true ∨ f.coreProduct = true ∨ f.guaranteeChange = true) := by
  cases f with
  | mk k r b c p g =>
    cases k <;> cases r <;> cases b <;> cases c <;> cases p <;> cases g <;> decide

theorem core_product_never_direct (f : Facts) (h : f.coreProduct = true) :
    route f = .formal := by
  cases f with
  | mk k r b c p g =>
    cases p
    · cases h
    · cases k <;> cases r <;> cases b <;> cases c <;> cases g <;> decide

theorem unknown_never_direct (f : Facts) (h : f.known = false) :
    route f = .formal := by
  cases f with
  | mk k r b c p g =>
    cases k
    · cases r <;> cases b <;> cases c <;> cases p <;> cases g <;> decide
    · cases h

theorem prior_review_implies_formal (f : Facts) (h : f.needsPriorReview = true) :
    route f = .formal := by
  cases f with
  | mk k r b c p g =>
    cases k <;> cases r <;> cases b <;> cases c <;> cases p <;> cases g <;>
      simp_all [Facts.needsPriorReview, route]

end DevNorm
