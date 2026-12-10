namespace DevNorm

/-- Unified task-classification facts (eliminating the legacy TaskPolicy vs Flow vocabulary split). -/
structure Facts where
  known : Bool
  reversible : Bool
  bounded : Bool
  contractChange : Bool
  coreProduct : Bool
  guaranteeChange : Bool
deriving DecidableEq, Repr

/-- Section 2.3 mandatory prior-design-review trigger.
    Notice `coreProduct` triggers prior review even when reversible and contract-preserving. -/
def Facts.needsPriorReview (f : Facts) : Bool :=
  !f.known || !f.reversible || f.guaranteeChange || f.coreProduct

def Facts.all : List Facts :=
  let bs := [false, true]
  bs.flatMap fun k =>
  bs.flatMap fun r =>
  bs.flatMap fun b =>
  bs.flatMap fun c =>
  bs.flatMap fun p =>
  bs.map     fun g =>
    { known := k, reversible := r, bounded := b,
      contractChange := c, coreProduct := p, guaranteeChange := g }

theorem facts_all_count : Facts.all.length = 64 := by decide

end DevNorm
