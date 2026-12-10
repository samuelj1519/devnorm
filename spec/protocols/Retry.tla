------------------------------ MODULE Retry ------------------------------
\* Lost-receipt external action recovery, idempotent retry, and follow-up opId safety
\* (incorporates Outcome.tla NewIdAfterResult).
EXTENDS Naturals
CONSTANT DisabledGuard
VARIABLES result, lookup, lookupEpoch, keyValid, retryPermit, known, initial, initialEffect, left,
          requests, queries, effects, unsafe, unsettled, costVerified, absenceSeen, opId, badNewId

vars == <<result, lookup, lookupEpoch, keyValid, retryPermit, known, initial, initialEffect, left,
          requests, queries, effects, unsafe, unsettled, costVerified, absenceSeen, opId, badNewId>>
settings == <<retryPermit, known, initial, initialEffect>>

Init ==
  /\ result = "unknown" /\ lookup = "notRun" /\ lookupEpoch = 0 /\ keyValid \in BOOLEAN
  /\ retryPermit \in BOOLEAN /\ known \in BOOLEAN /\ initial \in 1..3
  /\ left = initial - 1 /\ requests = 1 /\ queries = 0 /\ initialEffect \in 0..1 /\ effects = initialEffect
  /\ unsafe = FALSE /\ unsettled = 1 /\ costVerified = FALSE /\ absenceSeen = FALSE
  /\ opId = 1 /\ badNewId = FALSE

Query ==
  /\ result = "unknown"
  /\ (lookupEpoch # requests \/ lookup # "absent" \/ DisabledGuard = "forgetAbsent")
  /\ queries < 3 /\ queries' = queries + 1
  /\ lookup' \in {"inconclusive", IF effects = 0 THEN "absent" ELSE "found"}
  /\ result' = IF lookup' = "found" THEN "confirmed" ELSE result
  /\ lookupEpoch' = requests
  /\ absenceSeen' = ((lookupEpoch = requests /\ absenceSeen) \/ lookup' = "absent")
  /\ UNCHANGED <<keyValid, settings, left, requests, effects, unsafe, unsettled, costVerified, opId, badNewId>>

Expire ==
  /\ keyValid /\ keyValid' = FALSE
  /\ UNCHANGED <<result, lookup, lookupEpoch, settings, left, requests, queries, effects, unsafe, unsettled, costVerified, absenceSeen, opId, badNewId>>

Retry ==
  /\ result = "unknown" /\ lookup \in {"inconclusive","absent"} /\ requests < 3
  /\ (lookupEpoch = requests \/ (DisabledGuard = "staleAbsence" /\ lookup = "absent"))
  /\ retryPermit /\ (known \/ DisabledGuard = "unknownCost") /\ (left > 0 \/ DisabledGuard = "freeRetry")
  /\ (lookup = "absent" \/ keyValid \/ DisabledGuard = "expiredKey")
  /\ requests' = requests + 1
  /\ effects' = IF keyValid THEN 1 ELSE effects + 1
  /\ left' = IF DisabledGuard = "freeRetry" THEN left ELSE left - 1
  /\ unsafe' = (~known \/ lookupEpoch # requests \/ (lookup # "absent" /\ ~keyValid))
  /\ result' \in {"confirmed","unknown"}
  /\ unsettled' = IF DisabledGuard = "releaseOnRetry" THEN 0 ELSE unsettled
  /\ UNCHANGED <<lookup, lookupEpoch, keyValid, settings, queries, costVerified, absenceSeen, opId, badNewId>>

OpenFollowUp ==
  /\ opId = 1
  /\ (result = "confirmed" \/ (lookupEpoch = requests /\ lookup = "absent") \/ DisabledGuard = "newIdWhileUnknown")
  /\ badNewId' = (badNewId \/ (result = "unknown" /\ ~(lookupEpoch = requests /\ lookup = "absent")))
  /\ opId' = 2
  /\ UNCHANGED <<result, lookup, lookupEpoch, keyValid, settings, left, requests, queries, effects, unsafe, unsettled, costVerified, absenceSeen>>

VerifyOriginalCost ==
  /\ ~costVerified /\ costVerified' = TRUE /\ unsettled' = 0
  /\ UNCHANGED <<result, lookup, lookupEpoch, keyValid, settings, left, requests, queries, effects, unsafe, absenceSeen, opId, badNewId>>

Keep == UNCHANGED vars

Next == Query \/ Expire \/ Retry \/ OpenFollowUp \/ VerifyOriginalCost \/ Keep
Spec == Init /\ [][Next]_vars /\ WF_vars(Query) /\ WF_vars(Expire) /\ WF_vars(Retry) /\ WF_vars(VerifyOriginalCost)

EventuallyTerminal == <> (result = "confirmed" \/ queries >= 3 \/ (~ ENABLED Query /\ ~ ENABLED Retry))
OnlySafeRetry == ~unsafe
AtMostOneEffect == effects <= 1
EveryRequestFunded == requests + left = initial
HoldOriginal == ~costVerified => unsettled = 1
AbsencePreserved == (lookupEpoch = requests /\ absenceSeen) => lookup = "absent"
NewIdAfterResult == ~badNewId
=============================================================================
