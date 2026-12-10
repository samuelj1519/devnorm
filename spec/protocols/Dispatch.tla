----------------------------- MODULE Dispatch -----------------------------
\* Bounded concurrent dispatch, notification deduplication, and authority/funding separation.
EXTENDS Naturals, FiniteSets
CONSTANT DisabledGuard
Workers == {"primary", "child"}
VARIABLES notices, switched, factReceived, changes, basis, decision, pending,
          count, calls, tests, initial, cap, left, charged, allowed,
          known, explained, approvals, credited, grantForFault, grantUsed, unauthorized, unknownSpend

vars == <<notices, switched, factReceived, changes, basis, decision, pending, count,
          calls, tests, initial, cap, left, charged, allowed, known, explained,
          approvals, credited, grantForFault, grantUsed, unauthorized, unknownSpend>>
stable == <<initial, known, explained>>
work == <<basis, decision, pending, count>>
ledger == <<cap, left, charged, credited>>
grant == <<grantForFault, grantUsed>>

GrantApplies == "owner" \in basis /\ ~grantUsed /\ grantForFault = ("fact" \in basis)
MayRun == allowed \/ GrantApplies

Init ==
  /\ notices = 0 /\ switched = FALSE /\ factReceived = FALSE /\ changes = {}
  /\ basis = {} /\ decision = "open" /\ pending = {} /\ count = 0
  /\ calls = 0 /\ tests = 0 /\ initial \in 0..3 /\ cap = initial
  /\ left = cap /\ charged = 0 /\ allowed \in BOOLEAN /\ known \in BOOLEAN
  /\ explained \in BOOLEAN /\ approvals = 0 /\ credited = FALSE
  /\ grantForFault = FALSE /\ grantUsed = FALSE /\ unauthorized = FALSE /\ unknownSpend = FALSE

Notify ==
  /\ notices < 3 /\ notices' = notices + 1
  /\ decision' = IF DisabledGuard = "repeat" THEN "open" ELSE decision
  /\ UNCHANGED <<switched, factReceived, changes, basis, pending, count, calls, tests,
                 ledger, stable, allowed, approvals, grant, unauthorized, unknownSpend>>

Handoff ==
  /\ ~switched /\ switched' = TRUE
  /\ left' = IF DisabledGuard = "reset" THEN cap ELSE left
  /\ UNCHANGED <<notices, factReceived, changes, work, calls, tests, cap, charged,
                 credited, stable, allowed, approvals, grant, unauthorized, unknownSpend>>

NewFact ==
  /\ notices > 0 /\ ~factReceived /\ factReceived' = TRUE
  /\ changes' = changes \cup {"fact"}
  /\ UNCHANGED <<notices, switched, work, calls, tests, ledger, stable, allowed,
                 approvals, grant, unauthorized, unknownSpend>>

OwnerGrant ==
  /\ notices > 0 /\ approvals < 2 /\ approvals' = approvals + 1
  /\ changes' = changes \cup {"owner"}
  /\ grantForFault' = IF approvals = 0 THEN factReceived ELSE grantForFault
  /\ cap' = IF DisabledGuard = "grantMoney" THEN cap + 1 ELSE cap
  /\ left' = IF DisabledGuard = "grantMoney" THEN left + 1 ELSE left
  /\ UNCHANGED <<notices, switched, factReceived, basis, decision, pending, count, calls, tests,
                 charged, credited, stable, allowed, grantUsed, unauthorized, unknownSpend>>

TopUp ==
  /\ notices > 0 /\ known /\ ~credited /\ credited' = TRUE
  /\ cap' = cap + 1 /\ left' = left + 1
  /\ allowed' = IF DisabledGuard = "buyAuthority" THEN TRUE ELSE allowed
  /\ unauthorized' = (unauthorized \/ (DisabledGuard = "buyAuthority" /\ ~allowed))
  /\ UNCHANGED <<notices, switched, factReceived, changes, work, calls, tests,
                 charged, stable, approvals, grant, unknownSpend>>

Reassess ==
  /\ basis # changes /\ pending = {} /\ basis' = changes
  /\ decision' = "open" /\ count' = 0
  /\ UNCHANGED <<notices, switched, factReceived, changes, pending, calls, tests,
                 ledger, stable, allowed, approvals, grant, unauthorized, unknownSpend>>

Reserve(w) ==
  /\ notices > 0 /\ basis = changes /\ decision = "open" /\ w \in Workers \ pending
  /\ (pending = {} \/ DisabledGuard = "race")
  /\ (MayRun \/ DisabledGuard = "bypass" \/ (DisabledGuard = "stickyGrant" /\ grantUsed))
  /\ (known \/ DisabledGuard = "cheap") /\ left > 0
  /\ pending' = pending \cup {w}
  /\ count' = count + 1 /\ charged' = charged + 1 /\ left' = left - 1
  /\ grantUsed' = (grantUsed \/ GrantApplies)
  /\ unauthorized' = (unauthorized \/ ~MayRun) /\ unknownSpend' = (unknownSpend \/ ~known)
  /\ UNCHANGED <<notices, switched, factReceived, changes, basis, decision, calls,
                 tests, cap, credited, stable, allowed, approvals, grantForFault>>

Run(w) ==
  /\ w \in pending /\ pending' = pending \ {w} /\ calls' = calls + 1
  /\ decision' = IF explained \/ "fact" \in basis \/ DisabledGuard = "closeUnclear"
                 THEN "closed" ELSE "paused"
  /\ tests' = IF "fact" \in basis THEN tests + 1 ELSE tests
  /\ UNCHANGED <<notices, switched, factReceived, changes, basis, count, ledger,
                 stable, allowed, approvals, grant, unauthorized, unknownSpend>>

RunAny == \E w \in Workers : Run(w)
ReserveAny == \E w \in Workers : Reserve(w)
Keep == /\ pending = {} /\ (decision # "open" \/ notices = 0 \/ ~MayRun \/ ~known \/ left = 0) /\ UNCHANGED vars

Next == Notify \/ Handoff \/ NewFact \/ OwnerGrant \/ TopUp \/ Reassess \/ ReserveAny \/ RunAny \/ Keep
Spec == Init /\ [][Next]_vars /\ WF_vars(RunAny) /\ WF_vars(ReserveAny) /\ WF_vars(Reassess)

OneReservationPerCause == count <= 1
WithinTaskBudget == charged + left = cap
CreditOnlyChangesCap == cap = initial + (IF credited THEN 1 ELSE 0)
OnlyAuthorized == ~unauthorized
KnownBeforeSpend == ~unknownSpend
ExplainedBeforeClosure == decision = "closed" => explained \/ "fact" \in basis
ReservedBeforeCall == calls + Cardinality(pending) = charged
NoTestForMetric == basis = {} => tests = 0
EvidenceRetained == factReceived => "fact" \in changes
ReservationSettles == pending # {} ~> pending = {}
EvidenceReachesDecision == changes # basis ~> changes = basis
=============================================================================
