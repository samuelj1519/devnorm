-------------------------- MODULE ReleaseRefs --------------------------
\* One claimed operation, two repository pairs. A represents the original pair,
\* B a different clone or a redirected push URL. Each side is an atomic Git
\* transaction. A preview has no claim. A separate authorized execution starts
\* a fresh trace. Object identity, authorization and ancestry are inputs.
EXTENDS Naturals
CONSTANT DisabledGuard
VARIABLES intent, request, phase, refs, observed, claim, attempts, effects,
          outstanding, interrupts, overwrote, kitBeforeSrc, unsafeRetry

vars == <<intent, request, phase, refs, observed, claim, attempts, effects,
          outstanding, interrupts, overwrote, kitBeforeSrc, unsafeRetry>>
Sides == {"source", "kit"}
Targets == {"A", "B"}
Old == [main |-> "C0", tag |-> "absent", peeled |-> "absent"]
Wanted(s) ==
  LET commit == IF s = "source" THEN "C2" ELSE "projection"
  IN [main |-> commit, tag |-> s, peeled |-> commit]
Foreign == {[Old EXCEPT !.main = "C1"],
            [Old EXCEPT !.tag = "foreign", !.peeled = "C1"]}
Empty == [s \in Sides |-> "none"]
Terminal == phase \in {"confirmed", "blocked", "previewed", "pending"}

Init ==
  /\ intent \in {[id |-> 1, target |-> "A", mode |-> m, old |-> [s \in Sides |-> Old]]
                : m \in {"preview", "local", "push"}}
  /\ request = intent /\ phase = "read" /\ claim = 0
  /\ refs = [t \in Targets |-> intent.old] /\ observed = Empty
  /\ attempts = [s \in Sides |-> 0] /\ effects = attempts
  /\ outstanding = "none" /\ interrupts = 0
  /\ overwrote = FALSE /\ kitBeforeSrc = FALSE /\ unsafeRetry = FALSE

\* Preflight and every recovery compare actual main, tag object and peeled
\* commit against the recorded plan. The other writer can race the final CAS.
Observe ==
  /\ phase = "read"
  /\ observed' = [s \in Sides |->
       IF refs[request.target][s] = Wanted(s) THEN "match"
       ELSE IF refs[request.target][s] = intent.old[s] THEN "old" ELSE "conflict"]
  /\ phase' = CASE (\E s \in Sides : observed'[s] = "conflict") -> "blocked"
                [] request.mode = "preview" -> "previewed"
                [] (\A s \in Sides : observed'[s] = "match") -> "confirmed"
                [] (\E s \in Sides : observed'[s] = "old" /\ attempts[s] = 2) -> "blocked"
                [] OTHER -> "ready"
  /\ claim' = IF phase' = "ready" THEN request.id ELSE claim
  /\ outstanding' = "none"
  /\ UNCHANGED <<intent, request, refs, attempts, effects, interrupts, overwrote,
                 kitBeforeSrc, unsafeRetry>>

\* Rejection does not consume an effect. A lost receipt may follow an
\* effective write. Either way the next normal action must be readback.
Send(s) ==
  LET current == refs[request.target][s]
      lease == current = intent.old[s]
      allow == lease \/ DisabledGuard = (IF s = "source" THEN "noSourceLease" ELSE "noKitLease")
  IN
  /\ phase = "ready"
  /\ observed[s] = "old" /\ attempts[s] < 2
  /\ s = "source" \/ observed["source"] = "match" \/ DisabledGuard = "kitBeforeSource"
  /\ \E result \in {"rejected", "written", "lost"} :
       /\ result = "rejected" \/ allow
       /\ refs' = IF result = "rejected" THEN refs
                  ELSE [refs EXCEPT ![request.target][s] = Wanted(s)]
       /\ effects' = IF result = "rejected" THEN effects ELSE [effects EXCEPT ![s] = @ + 1]
       /\ overwrote' = (overwrote \/ (result # "rejected" /\ ~lease))
       /\ phase' = IF result = "lost" THEN "interrupted" ELSE "read"
  /\ attempts' = [attempts EXCEPT ![s] = @ + 1]
  /\ kitBeforeSrc' = (kitBeforeSrc \/ (s = "kit" /\ observed["source"] # "match"))
  /\ unsafeRetry' = (unsafeRetry \/ outstanding # "none")
  /\ outstanding' = s
  /\ observed' = [observed EXCEPT ![s] = IF DisabledGuard = "noReadback" THEN "match" ELSE "none"]
  /\ UNCHANGED <<intent, request, claim, interrupts>>

OtherWriter ==
  /\ ~Terminal
  /\ \E s \in Sides, change \in Foreign :
       /\ refs[intent.target][s] = intent.old[s]
       /\ refs' = [refs EXCEPT ![intent.target][s] = change]
  /\ UNCHANGED <<intent, request, phase, observed, claim, attempts, effects,
                 outstanding, interrupts, overwrote, kitBeforeSrc, unsafeRetry>>

Interrupt ==
  /\ phase \in {"read", "ready"} /\ interrupts < 2
  /\ phase' = "interrupted" /\ interrupts' = interrupts + 1
  /\ UNCHANGED <<intent, request, refs, observed, claim, attempts, effects,
                 outstanding, overwrote, kitBeforeSrc, unsafeRetry>>

\* The original invocation may be retried from either clone. A changed
\* identity, mode or destination must stop before a new claim or send.
Resume ==
  /\ phase = "interrupted"
  /\ request' \in {intent, [intent EXCEPT !.target = "B"],
                  [intent EXCEPT !.id = 2], [intent EXCEPT !.mode = "push"]}
  /\ phase' = IF (request'.target = intent.target \/ DisabledGuard = "noTarget")
                /\ (request'.id = intent.id \/ DisabledGuard = "noOpId")
                /\ (request'.mode = intent.mode \/ DisabledGuard = "noMode")
              THEN "read" ELSE "blocked"
  /\ observed' = Empty
  /\ UNCHANGED <<intent, refs, claim, attempts, effects, outstanding, interrupts,
                 overwrote, kitBeforeSrc, unsafeRetry>>

BlindRetry ==
  /\ DisabledGuard = "blindRetry" /\ phase = "interrupted"
  /\ outstanding \in Sides /\ attempts[outstanding] < 2
  /\ observed' = [observed EXCEPT ![outstanding] = "old"] /\ phase' = "ready"
  /\ UNCHANGED <<intent, request, refs, claim, attempts, effects, outstanding,
                 interrupts, overwrote, kitBeforeSrc, unsafeRetry>>

PermanentOutage ==
  /\ phase \in {"read", "interrupted"} /\ phase' = "pending"
  /\ UNCHANGED <<intent, request, refs, observed, claim, attempts, effects,
                 outstanding, interrupts, overwrote, kitBeforeSrc, unsafeRetry>>

Progress == Observe \/ Resume \/ (\E s \in Sides : Send(s))
Next == Progress \/ Interrupt \/ OtherWriter \/ PermanentOutage \/ BlindRetry
        \/ (Terminal /\ UNCHANGED vars)
\* Weakly fair scheduling, at most two transient interruptions and two
\* requests per side. A permanently unreadable target can only settle pending.
Spec == Init /\ [][Next]_vars /\ WF_vars(Progress)

PreserveForeign == ~overwrote
ExactReceipt ==
  /\ \A s \in Sides : observed[s] = "match" => refs[intent.target][s] = Wanted(s)
  /\ phase = "confirmed" => (\A s \in Sides : observed[s] = "match")
KitFollowsSource == ~kitBeforeSrc
AtMostOncePerRepo == \A s \in Sides : effects[s] <= 1 /\ effects[s] <= attempts[s]
PreviewReadOnly == intent.mode = "preview" => (claim = 0 /\ (\A s \in Sides : attempts[s] = 0))
PinnedTarget == refs["B"] = intent.old
SameOperation == claim = 0 \/ claim = intent.id
OnlySafeRetry == ~unsafeRetry
EventuallyTerminal == <> Terminal
=============================================================================
