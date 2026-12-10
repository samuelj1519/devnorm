--------------------------- MODULE InputGate ---------------------------
EXTENDS Naturals, TLC
CONSTANTS DisabledGuard, MaxWait
VARIABLE s
vars == <<s>>
Actors == {1, 2}
Kinds == {"plain", "approval", "partial", "unauthorized", "generationChanged"}

Init == \E k \in Kinds:
  s = [phase |-> "ready", kind |-> k, owner |-> 0, actor |-> 0,
       generation |-> 1, acquiredGeneration |-> 0, refused |-> FALSE,
       sends |-> 0, sentLocked |-> FALSE, sentSameGeneration |-> FALSE,
       sentPrompt |-> FALSE, sentInMenu |-> FALSE, completeRequest |-> FALSE,
       authorized |-> FALSE, releaseFailed |-> FALSE, notice |-> FALSE, waits |-> 0]

Acquire == \E a \in Actors:
  /\ s.phase = "ready" /\ s.owner = 0
  /\ s' = [s EXCEPT !.phase = "locked", !.actor = a, !.owner = a, !.acquiredGeneration = s.generation]

Contender ==
  /\ s.phase \in {"locked", "checked", "sent", "unknown", "verified"} /\ s.owner # 0 /\ ~s.refused
  /\ s' = [s EXCEPT !.refused = TRUE]

GenerationChange ==
  /\ s.phase \in {"locked", "checked"} /\ s.kind = "generationChanged" /\ s.generation = 1
  /\ s' = [s EXCEPT !.generation = 2]

Check ==
  /\ s.phase = "locked" /\ s.acquiredGeneration = s.generation
  /\ s' = [s EXCEPT !.phase = "checked"]

Send ==
  /\ ((s.phase = "checked" /\ s.owner = s.actor /\ s.owner # 0 /\ s.acquiredGeneration = s.generation)
      \/ (DisabledGuard = "unlocked" /\ s.phase = "ready"))
  /\ (s.kind \in {"plain", "approval", "generationChanged"} \/ DisabledGuard = "partialApproval")
  /\ LET inMenu == (s.kind \notin {"plain", "generationChanged"})
         isPrompt == (s.kind \in {"plain", "generationChanged"}) \/ (DisabledGuard = "promptInMenu" /\ s.kind = "approval")
     IN s' = [s EXCEPT !.phase = "sent", !.sends = @ + 1,
                       !.sentLocked = (s.owner = s.actor /\ s.owner # 0),
                       !.sentSameGeneration = (s.acquiredGeneration = s.generation),
                       !.sentPrompt = isPrompt, !.sentInMenu = inMenu,
                       !.completeRequest = (s.kind = "approval"),
                       !.authorized = (s.kind \in {"plain", "approval", "generationChanged"})]

Escalate ==
  /\ s.phase = "checked" /\ s.kind \in {"partial", "unauthorized"}
  /\ s' = [s EXCEPT !.phase = "waitingApproval", !.owner = 0]

WaitNoDecision ==
  /\ s.phase = "waitingApproval" /\ s.waits < MaxWait
  /\ s' = [s EXCEPT !.waits = @ + 1]

DecisionArrives ==
  /\ s.phase = "waitingApproval"
  /\ s' = [s EXCEPT !.phase = "ready", !.kind = "approval", !.actor = 0, !.acquiredGeneration = 0]

ReceiptUnknown ==
  /\ s.phase = "sent" /\ s' = [s EXCEPT !.phase = "unknown"]

ResendOnUnknown ==
  /\ DisabledGuard = "resendUnknown" /\ s.phase = "unknown" /\ s.sends = 1
  /\ s' = [s EXCEPT !.sends = 2]

ConfirmReceipt ==
  /\ s.phase \in {"sent", "unknown"} /\ s' = [s EXCEPT !.phase = "verified"]

Release ==
  /\ s.phase = "verified" /\ s.owner = s.actor /\ s.owner # 0
  /\ s' = [s EXCEPT !.phase = "done", !.owner = 0]

ReleaseFailure ==
  /\ s.phase = "verified"
  /\ s' = [s EXCEPT !.phase = "blocked", !.releaseFailed = TRUE, !.notice = TRUE]

Stop ==
  /\ s.phase \notin {"done", "blocked"}
  /\ s' = [s EXCEPT !.phase = "blocked", !.owner = 0, !.notice = TRUE]

End ==
  /\ s.phase \in {"done", "blocked"} /\ UNCHANGED vars

Next == Acquire \/ Contender \/ GenerationChange \/ Check \/ Send \/ Escalate
        \/ WaitNoDecision \/ DecisionArrives \/ ReceiptUnknown \/ ResendOnUnknown
        \/ ConfirmReceipt \/ Release \/ ReleaseFailure \/ Stop \/ End

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

TypeOK == s.owner \in {0,1,2} /\ s.actor \in {0,1,2} /\ s.generation \in {1,2} /\ s.sends \in 0..2 /\ s.waits \in 0..MaxWait
NoSendWithoutLock == s.sends > 0 => s.sentLocked
SameGenerationAtSend == s.sends > 0 => s.sentSameGeneration
NoPromptInApprovalMenu == s.sends > 0 => ~(s.sentPrompt /\ s.sentInMenu)
ApprovalNeedsCompleteRequest == (s.sends > 0 /\ ~s.sentPrompt) => s.completeRequest /\ s.authorized
NoResendUnknown == s.sends <= 1
OneInputOwner == s.owner # 0 => s.owner = s.actor
ReleaseBeforeSuccess == s.phase = "done" => s.owner = 0
FailedReleaseStopsInput == s.releaseFailed => s.phase = "blocked" /\ s.notice
BlockedNotified == s.phase = "blocked" => s.notice
EventuallyTerminal == <> (s.phase \in {"done", "blocked"})
=========================================================================
