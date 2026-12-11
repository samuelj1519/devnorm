-------------------------- MODULE ReleaseRefs --------------------------
\* Two-repository atomic release protocol (devnorm source -> devnorm-kit projection).
\* Models concurrent remote writers, bounded push interrupts, readback, and idempotent resume.
EXTENDS Naturals
CONSTANT DisabledGuard
VARIABLES srcMain, srcTag, remoteSrcMain, remoteSrcTag, obsSrc, srcConfirmed, srcSends,
          kitMain, kitTag, remoteKitMain, remoteKitTag, obsKit, kitConfirmed, kitSends,
          overwrote, kitBeforeSrc, blocked, interrupts

vars == <<srcMain, srcTag, remoteSrcMain, remoteSrcTag, obsSrc, srcConfirmed, srcSends,
          kitMain, kitTag, remoteKitMain, remoteKitTag, obsKit, kitConfirmed, kitSends,
          overwrote, kitBeforeSrc, blocked, interrupts>>

Init ==
  /\ srcMain = "verified" /\ srcTag = "signed"
  /\ remoteSrcMain = "base" /\ remoteSrcTag = "absent" /\ obsSrc = "none" /\ srcConfirmed = FALSE /\ srcSends = 0
  /\ kitMain = "projected" /\ kitTag = "signed"
  /\ remoteKitMain = "base" /\ remoteKitTag = "absent" /\ obsKit = "none" /\ kitConfirmed = FALSE /\ kitSends = 0
  /\ overwrote = FALSE /\ kitBeforeSrc = FALSE /\ blocked = FALSE /\ interrupts = 0

ObserveSource ==
  /\ ~blocked /\ obsSrc = "none"
  /\ obsSrc' = IF remoteSrcMain = "verified" /\ remoteSrcTag = "signed" THEN "match"
               ELSE IF remoteSrcMain = "base" /\ remoteSrcTag = "absent" THEN "base" ELSE "conflict"
  /\ srcConfirmed' = (obsSrc' = "match")
  /\ UNCHANGED <<srcMain, srcTag, remoteSrcMain, remoteSrcTag, srcSends,
                 kitMain, kitTag, remoteKitMain, remoteKitTag, obsKit, kitConfirmed, kitSends,
                 overwrote, kitBeforeSrc, blocked, interrupts>>

PushSource ==
  /\ obsSrc = "base" /\ srcSends = 0 /\ ~blocked
  /\ (DisabledGuard = "noSourceLease" \/ (remoteSrcMain = "base" /\ remoteSrcTag = "absent"))
  /\ overwrote' = (overwrote \/ remoteSrcMain # "base" \/ remoteSrcTag # "absent")
  /\ remoteSrcMain' = "verified" /\ remoteSrcTag' = "signed"
  /\ obsSrc' = "none" /\ srcConfirmed' = FALSE /\ srcSends' = srcSends + 1
  /\ UNCHANGED <<srcMain, srcTag, kitMain, kitTag, remoteKitMain, remoteKitTag, obsKit, kitConfirmed, kitSends, kitBeforeSrc, blocked, interrupts>>

PushSourceRejected ==
  /\ obsSrc = "base" /\ srcSends = 0 /\ ~blocked
  /\ DisabledGuard # "noSourceLease"
  /\ (remoteSrcMain # "base" \/ remoteSrcTag # "absent")
  /\ obsSrc' = "none" /\ srcConfirmed' = FALSE /\ srcSends' = srcSends + 1
  /\ UNCHANGED <<srcMain, srcTag, remoteSrcMain, remoteSrcTag,
                 kitMain, kitTag, remoteKitMain, remoteKitTag, obsKit, kitConfirmed, kitSends,
                 overwrote, kitBeforeSrc, blocked, interrupts>>

ObserveKit ==
  /\ ~blocked /\ obsKit = "none"
  /\ obsKit' = IF remoteKitMain = "projected" /\ remoteKitTag = "signed" THEN "match"
               ELSE IF remoteKitMain = "base" /\ remoteKitTag = "absent" THEN "base" ELSE "conflict"
  /\ kitConfirmed' = (obsKit' = "match")
  /\ UNCHANGED <<srcMain, srcTag, remoteSrcMain, remoteSrcTag, obsSrc, srcConfirmed, srcSends,
                 kitMain, kitTag, remoteKitMain, remoteKitTag, kitSends,
                 overwrote, kitBeforeSrc, blocked, interrupts>>

PushKit ==
  /\ obsKit = "base" /\ kitSends = 0 /\ ~blocked
  /\ (srcConfirmed \/ DisabledGuard = "kitBeforeSource")
  /\ (DisabledGuard = "noKitLease" \/ (remoteKitMain = "base" /\ remoteKitTag = "absent"))
  /\ kitBeforeSrc' = (kitBeforeSrc \/ ~srcConfirmed)
  /\ overwrote' = (overwrote \/ remoteKitMain # "base" \/ remoteKitTag # "absent")
  /\ remoteKitMain' = "projected" /\ remoteKitTag' = "signed"
  /\ obsKit' = "none" /\ kitConfirmed' = FALSE /\ kitSends' = kitSends + 1
  /\ UNCHANGED <<srcMain, srcTag, remoteSrcMain, remoteSrcTag, obsSrc, srcConfirmed, srcSends, kitMain, kitTag, blocked, interrupts>>

PushKitRejected ==
  /\ obsKit = "base" /\ kitSends = 0 /\ ~blocked
  /\ (srcConfirmed \/ DisabledGuard = "kitBeforeSource")
  /\ DisabledGuard # "noKitLease"
  /\ (remoteKitMain # "base" \/ remoteKitTag # "absent")
  /\ obsKit' = "none" /\ kitConfirmed' = FALSE /\ kitSends' = kitSends + 1
  /\ UNCHANGED <<srcMain, srcTag, remoteSrcMain, remoteSrcTag, obsSrc, srcConfirmed, srcSends,
                 kitMain, kitTag, remoteKitMain, remoteKitTag,
                 overwrote, kitBeforeSrc, blocked, interrupts>>

OtherWriterSource ==
  /\ remoteSrcMain = "base" /\ remoteSrcTag = "absent" /\ ~blocked
  /\ \/ (remoteSrcMain' = "other" /\ UNCHANGED remoteSrcTag)
     \/ (remoteSrcTag' = "other" /\ UNCHANGED remoteSrcMain)
  /\ UNCHANGED <<srcMain, srcTag, obsSrc, srcConfirmed, srcSends,
                 kitMain, kitTag, remoteKitMain, remoteKitTag, obsKit, kitConfirmed, kitSends,
                 overwrote, kitBeforeSrc, blocked, interrupts>>

OtherWriterKit ==
  /\ remoteKitMain = "base" /\ remoteKitTag = "absent" /\ ~blocked
  /\ \/ (remoteKitMain' = "other" /\ UNCHANGED remoteKitTag)
     \/ (remoteKitTag' = "other" /\ UNCHANGED remoteKitMain)
  /\ UNCHANGED <<srcMain, srcTag, remoteSrcMain, remoteSrcTag, obsSrc, srcConfirmed, srcSends,
                 kitMain, kitTag, obsKit, kitConfirmed, kitSends,
                 overwrote, kitBeforeSrc, blocked, interrupts>>

\* Bounded transient network/session interrupts (cannot starve fair progress infinitely)
Interrupt ==
  /\ ~blocked /\ ~(srcConfirmed /\ kitConfirmed) /\ interrupts < 2
  /\ (obsSrc # "none" \/ obsKit # "none")
  /\ obsSrc' = "none" /\ srcConfirmed' = FALSE /\ obsKit' = "none" /\ kitConfirmed' = FALSE
  /\ interrupts' = interrupts + 1
  /\ UNCHANGED <<srcMain, srcTag, remoteSrcMain, remoteSrcTag, srcSends,
                 kitMain, kitTag, remoteKitMain, remoteKitTag, kitSends,
                 overwrote, kitBeforeSrc, blocked>>

BlockOnConflict ==
  /\ (obsSrc = "conflict" \/ obsKit = "conflict") /\ ~blocked
  /\ blocked' = TRUE
  /\ UNCHANGED <<srcMain, srcTag, remoteSrcMain, remoteSrcTag, obsSrc, srcConfirmed, srcSends,
                 kitMain, kitTag, remoteKitMain, remoteKitTag, obsKit, kitConfirmed, kitSends,
                 overwrote, kitBeforeSrc, interrupts>>

Done ==
  /\ ((srcConfirmed /\ kitConfirmed) \/ blocked) /\ UNCHANGED vars

Next == ObserveSource \/ PushSource \/ PushSourceRejected \/ ObserveKit \/ PushKit \/ PushKitRejected
        \/ OtherWriterSource \/ OtherWriterKit \/ Interrupt \/ BlockOnConflict \/ Done

Spec == Init /\ [][Next]_vars
        /\ WF_vars(ObserveSource) /\ WF_vars(PushSource) /\ WF_vars(PushSourceRejected)
        /\ WF_vars(ObserveKit) /\ WF_vars(PushKit) /\ WF_vars(PushKitRejected) /\ WF_vars(BlockOnConflict)

PreserveForeign == ~overwrote
ExactReceipt ==
  /\ (srcConfirmed => (remoteSrcMain = srcMain /\ remoteSrcTag = srcTag))
  /\ (kitConfirmed => (remoteKitMain = kitMain /\ remoteKitTag = kitTag))
KitFollowsSource == ~kitBeforeSrc
AtMostOncePerRepo == srcSends <= 1 /\ kitSends <= 1
EventuallyTerminal == <> ((srcConfirmed /\ kitConfirmed) \/ blocked)
=============================================================================
