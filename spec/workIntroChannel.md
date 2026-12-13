# Work introduction hand-off channels

Work introductions use double-opted-in digital hand-off channels for adults only. The channel set excludes in-person venues, group SMS, and cold three-way calls.

## Story: Hand off a work introduction over the right digital channel

> As a candidate or hiring manager, I want an introduction only after we both opt in, defaulting to warm email and scheduling video only when we both confirm a time slot.

### Work introductions select only WarmEmail, ScheduledVideo, RelayShare, or NoChannel

Both candidate and manager must have usable adult ages (18 to 120) and both must opt in; otherwise the decision is `NoChannel`. When both have email addresses and they have not both confirmed a requested video slot, the channel is `WarmEmail`. When a mutual video slot is confirmed (either because they want video or lack email), the channel is `ScheduledVideo`. Otherwise, the channel falls back to `RelayShare`.

```quint
import memberAge as Age from "./memberAge"

type WorkIntroChannel = NoChannel | WarmEmail | ScheduledVideo | RelayShare

pure def chooseWorkIntroChannel(
  candAge: int,
  mgrAge: int,
  candOptedIn: bool,
  mgrOptedIn: bool,
  candHasEmail: bool,
  mgrHasEmail: bool,
  mutualSlotConfirmed: bool,
  wantsVideo: bool
): WorkIntroChannel =
  if (not(Age::matchableAge(candAge)) or not(Age::matchableAge(mgrAge)) or not(candOptedIn) or not(mgrOptedIn)) NoChannel
  else if (candHasEmail and mgrHasEmail and not(wantsVideo and mutualSlotConfirmed)) WarmEmail
  else if (mutualSlotConfirmed) ScheduledVideo
  else RelayShare

pure def lawWorkIntroRequiresDoubleOptIn(
  candAge: int, mgrAge: int, candOptedIn: bool, mgrOptedIn: bool,
  candHasEmail: bool, mgrHasEmail: bool, mutualSlotConfirmed: bool, wantsVideo: bool
): bool =
  (not(candOptedIn) or not(mgrOptedIn))
    implies chooseWorkIntroChannel(candAge, mgrAge, candOptedIn, mgrOptedIn, candHasEmail, mgrHasEmail, mutualSlotConfirmed, wantsVideo) == NoChannel

pure def lawWorkIntroAdultsOnly(
  candAge: int, mgrAge: int, candOptedIn: bool, mgrOptedIn: bool,
  candHasEmail: bool, mgrHasEmail: bool, mutualSlotConfirmed: bool, wantsVideo: bool
): bool =
  (candAge < Age::adultAge or mgrAge < Age::adultAge)
    implies chooseWorkIntroChannel(candAge, mgrAge, candOptedIn, mgrOptedIn, candHasEmail, mgrHasEmail, mutualSlotConfirmed, wantsVideo) == NoChannel

pure def lawNoScheduledVideoWithoutConfirmedSlot(
  candAge: int, mgrAge: int, candOptedIn: bool, mgrOptedIn: bool,
  candHasEmail: bool, mgrHasEmail: bool, wantsVideo: bool
): bool =
  chooseWorkIntroChannel(candAge, mgrAge, candOptedIn, mgrOptedIn, candHasEmail, mgrHasEmail, false, wantsVideo) != ScheduledVideo

pure def lawWarmEmailDefaultWhenBothHaveEmail(
  candAge: int, mgrAge: int, candOptedIn: bool, mgrOptedIn: bool, mutualSlotConfirmed: bool
): bool =
  (Age::matchableAge(candAge) and Age::matchableAge(mgrAge) and candOptedIn and mgrOptedIn)
    implies chooseWorkIntroChannel(candAge, mgrAge, candOptedIn, mgrOptedIn, true, true, mutualSlotConfirmed, false) == WarmEmail

pure def lawWarmEmailRequiresBothEmails(
  candAge: int, mgrAge: int, candOptedIn: bool, mgrOptedIn: bool,
  candHasEmail: bool, mgrHasEmail: bool, mutualSlotConfirmed: bool, wantsVideo: bool
): bool =
  (chooseWorkIntroChannel(candAge, mgrAge, candOptedIn, mgrOptedIn, candHasEmail, mgrHasEmail, mutualSlotConfirmed, wantsVideo) == WarmEmail)
    implies (candHasEmail and mgrHasEmail)

pure val candAgeValues = Set(12, 13, 17, 18, 30, 121)
pure val mgrAgeValues = Set(12, 13, 17, 18, 35, 121)
```

### Short-term gig introductions default to RelayShare for consenting adults

Both gig worker and gig poster must have usable adult ages (18 to 120) and both must opt in; otherwise the decision is `NoChannel`. When they want video and confirm a mutual slot, the channel is `ScheduledVideo`. When they ask for email and both have email addresses, the channel is `WarmEmail`. Otherwise, a gig introduction defaults to `RelayShare` for rapid text coordination.

```quint
pure def chooseGigIntroChannel(
  workerAge: int,
  posterAge: int,
  workerOptedIn: bool,
  posterOptedIn: bool,
  workerHasEmail: bool,
  posterHasEmail: bool,
  wantsEmail: bool,
  mutualSlotConfirmed: bool,
  wantsVideo: bool
): WorkIntroChannel =
  if (not(Age::matchableAge(workerAge)) or not(Age::matchableAge(posterAge)) or not(workerOptedIn) or not(posterOptedIn)) NoChannel
  else if (wantsVideo and mutualSlotConfirmed) ScheduledVideo
  else if (wantsEmail and workerHasEmail and posterHasEmail) WarmEmail
  else RelayShare

pure val workerAgeValues = Set(12, 13, 17, 18, 28, 121)
pure val posterAgeValues = Set(12, 13, 17, 18, 34, 121)

pure def lawGigIntroRequiresDoubleOptIn(
  workerAge: int, posterAge: int, workerOptedIn: bool, posterOptedIn: bool,
  workerHasEmail: bool, posterHasEmail: bool, wantsEmail: bool, mutualSlotConfirmed: bool, wantsVideo: bool
): bool =
  (not(workerOptedIn) or not(posterOptedIn))
    implies chooseGigIntroChannel(workerAge, posterAge, workerOptedIn, posterOptedIn, workerHasEmail, posterHasEmail, wantsEmail, mutualSlotConfirmed, wantsVideo) == NoChannel

pure def lawGigIntroAdultsOnly(
  workerAge: int, posterAge: int, workerOptedIn: bool, posterOptedIn: bool,
  workerHasEmail: bool, posterHasEmail: bool, wantsEmail: bool, mutualSlotConfirmed: bool, wantsVideo: bool
): bool =
  (workerAge < Age::adultAge or posterAge < Age::adultAge)
    implies chooseGigIntroChannel(workerAge, posterAge, workerOptedIn, posterOptedIn, workerHasEmail, posterHasEmail, wantsEmail, mutualSlotConfirmed, wantsVideo) == NoChannel

pure def lawGigIntroDefaultsToRelayShare(
  workerAge: int, posterAge: int, workerHasEmail: bool, posterHasEmail: bool, mutualSlotConfirmed: bool
): bool =
  (Age::matchableAge(workerAge) and Age::matchableAge(posterAge))
    implies chooseGigIntroChannel(workerAge, posterAge, true, true, workerHasEmail, posterHasEmail, false, mutualSlotConfirmed, false) == RelayShare

pure def lawGigNoScheduledVideoWithoutConfirmedSlot(
  workerAge: int, posterAge: int, workerOptedIn: bool, posterOptedIn: bool,
  workerHasEmail: bool, posterHasEmail: bool, wantsEmail: bool, wantsVideo: bool
): bool =
  chooseGigIntroChannel(workerAge, posterAge, workerOptedIn, posterOptedIn, workerHasEmail, posterHasEmail, wantsEmail, false, wantsVideo) != ScheduledVideo
```

### A reminder checks the current email thread again before delivery

A warm email introduction can receive one reminder from 72 hours after the
email was sent until the outcome check becomes due. A hard bounce qualifies
even if the other person answered. The order of the two events has no effect.
An unanswered thread also qualifies. A reply, feedback or a successful relay
counts as an answer. Recheck the channel, both participants and the same
window after any delay, including quiet hours and restarts. A STOP from
either participant ends reminders for the pair.

Only a confirmed video appointment has a meeting time. Keep the outcome
deadline separate for all three channels. An email request without a clear
provider receipt stays pending. Retry with the same request key and only
while approval, both participants, their addresses and consent are current.
A pending dispatch cannot start a relay, reveal, reminder or outcome check.
Count both answers when they arrive. Count the introduction as revealed only
when its channel is ready. An email needs its send receipt and a video meeting
needs its room. A direct relay needs no external receipt. Keep an unknown
send time empty, including after expiry.
Close an unconfirmed dispatch when the outcome deadline arrives. A definite
provider refusal can select the existing relay fallback.

```quint
pure val workReminderDelayMs = 72 * 60 * 60 * 1000
pure val elapsedMsValues = Set(-1, 0, 259199999, 259200000, 604800000)

pure def workChannelReady(channel: WorkIntroChannel, pending: bool, sent: bool, hasRoom: bool): bool =
  not(pending) and (channel == RelayShare or (channel == WarmEmail and sent) or (channel == ScheduledVideo and hasRoom))

pure def lawPendingNeverOpensWorkChannel(channel: WorkIntroChannel, sent: bool, hasRoom: bool): bool =
  not(workChannelReady(channel, true, sent, hasRoom))

pure def lawConfirmedWorkChannelRequiresItsEvidence(sent: bool, hasRoom: bool): bool =
  (workChannelReady(WarmEmail, false, sent, hasRoom) == sent) and
  (workChannelReady(ScheduledVideo, false, sent, hasRoom) == hasRoom) and
  workChannelReady(RelayShare, false, sent, hasRoom) and not(workChannelReady(NoChannel, false, sent, hasRoom))

pure def workEmailReminderDue(
  warmEmail: bool, bounced: bool, answered: bool, elapsedMs: int, beforeOutcome: bool
): bool =
  warmEmail and (bounced or not(answered)) and elapsedMs >= workReminderDelayMs and beforeOutcome

pure def lawWorkReminderRespectsThreadAndWindow(
  warmEmail: bool, bounced: bool, answered: bool, elapsedMs: int, beforeOutcome: bool
): bool =
  workEmailReminderDue(warmEmail, bounced, answered, elapsedMs, beforeOutcome)
    implies (warmEmail and beforeOutcome and elapsedMs >= workReminderDelayMs and (answered implies bounced))

pure def lawWorkReminderCoversUnansweredEmail(bounced: bool): bool =
  workEmailReminderDue(true, bounced, false, workReminderDelayMs, true)
```

### Resolve a work email event to one sent introduction

Use only a sent warm introduction on peon or ntwrk. Check each supplied app,
opportunity ID or provider tag, provider message ID and address against that
same introduction. Ignore an ambiguous or unmatched event. A hard bounce
can identify the introduction by its ID without an address. A reply, STOP or
underage signal must identify exactly one recipient by address from that
introduction. Never guess the candidate or change a different member with
the same address on another app. A STOP applies to that app. An underage
signal follows the existing person-wide safety process. Report a suppression
only if the service applied it. Do not put the email address or reply in the
staff audit.

```quint
pure def workEmailCandidate(
  supportedApp: bool, sentWarmEmail: bool, identifiersAgree: bool, hasIdentifier: bool,
  hasAddress: bool, needRecipient: bool, candidateMatches: bool, managerMatches: bool
): bool =
  supportedApp and sentWarmEmail and identifiersAgree and
    (if (hasAddress) candidateMatches != managerMatches else hasIdentifier and not(needRecipient))

pure def workEmailUniqueTarget(found: bool, ambiguous: bool): bool =
  found and not(ambiguous)

pure def lawWorkEmailNeverGuessesRecipient(hasIdentifier: bool, sameAddress: bool): bool =
  not(workEmailCandidate(true, true, true, hasIdentifier, false, true, false, false)) and
  not(workEmailCandidate(true, true, true, hasIdentifier, true, true, sameAddress, sameAddress)) and
  not(workEmailUniqueTarget(true, true))
```
