# Network Capital ledger

The Network projects its own events into the private Capital ledger. This module governs which events reach the ledger and which credits count. The shell validates event shape, loads prior records, persists source events, and computes decimals and entries with the existing category multipliers and rounding. The shell marks a member and need pair as used on a qualifying confirmation, before it checks whether an entry can be earned.

## Story: Count what I contributed once and preserve its history

> As a member, I want my verified contributions counted at most once, and I want a correction to preserve the original entry.

### Validate and deduplicate an event before applying it

Validate each event before looking up its ID. A well-formed replay of an event ID has no effect, even after the ledger has advanced. An unseen event must be at or after the last accepted time. Append an admitted event to the configured store before updating the in-memory ledger. Only a successful append moves the event to applying (`recordLedgerAppend`). The shell records the append only after the store accepts it, so after a failed append the event stays in the appending phase and is never applied. The service checks a batch in order against committed app events. Only newly inserted events can produce lifecycle notifications. Publish the ledger and these notifications after commit. A rollback leaves the previous ledger intact. Each unit checks for new events in stored order (`seq`). Within an equal-time group use the [contribution evidence order](contributionHistory.md). Keep sequence order within each priority. Rebuild when a new event must precede an event at the last indexed time. This also applies to a late age restriction admitted at that time. After an erasure, rebuild from the remaining events. When an inviter leaves, remove their identifier from another member's join without deleting that member's own join. Changed 2026-11-19: the service stored the events that the ledger refused (SD-156), and a restart replayed them by time and ID, so two events of one unit could change places and the activation of a new member was lost (SD-153).

```quint
type CapitalEventPhase =
  CapitalEventStarting | InvalidCapitalEvent | InspectingCapitalEvent | DuplicateCapitalEvent |
  OutOfOrderCapitalEvent | AppendingCapitalEvent | ApplyingCapitalEvent
type CapitalEventFlow = { phase: CapitalEventPhase }
pure val initial: CapitalEventFlow = { phase: CapitalEventStarting }

pure def canValidateLedgerEvent(flow: CapitalEventFlow): bool = flow.phase == CapitalEventStarting
pure def validateLedgerEvent(flow: CapitalEventFlow, valid: bool): CapitalEventFlow =
  { phase: if (valid) InspectingCapitalEvent else InvalidCapitalEvent }

pure def canCheckLedgerSource(flow: CapitalEventFlow): bool = flow.phase == InspectingCapitalEvent
pure def checkLedgerSource(flow: CapitalEventFlow, duplicate: bool, inOrder: bool): CapitalEventFlow =
  { phase: if (duplicate) DuplicateCapitalEvent else if (inOrder) AppendingCapitalEvent else OutOfOrderCapitalEvent }

pure def canRecordLedgerAppend(flow: CapitalEventFlow): bool = flow.phase == AppendingCapitalEvent
pure def recordLedgerAppend(flow: CapitalEventFlow): CapitalEventFlow = { phase: ApplyingCapitalEvent }

pure def stepApplyFollowsLedgerAppend(before: CapitalEventFlow, via: str, after: CapitalEventFlow): bool =
  after.phase == ApplyingCapitalEvent implies (before.phase == AppendingCapitalEvent and via == "recordLedgerAppend")

pure def sometimesAppliesLedgerEvent(flow: CapitalEventFlow): bool = flow.phase == ApplyingCapitalEvent
pure def sometimesSkipsDuplicateLedgerEvent(flow: CapitalEventFlow): bool = flow.phase == DuplicateCapitalEvent
pure def sometimesRejectsTimeOrder(flow: CapitalEventFlow): bool = flow.phase == OutOfOrderCapitalEvent
```

### A clock correction cannot keep an underage member eligible

A service that learns that a member is ineligible while the Clock is behind the ledger records the restriction at the last admitted time. Keep the original event ID. This never advances the effective time of a credit, join or restoration of adult eligibility.

```quint
pure def capitalAdmissionTime(restrictsAge: bool, observed: int, previous: int): int =
  if (restrictsAge and observed < previous) previous else observed

pure def lawOnlyRestrictionCanCatchUp(restrictsAge: bool, observed: int, previous: int): bool =
  capitalAdmissionTime(restrictsAge, observed, previous) != observed implies
    (restrictsAge and observed < previous and capitalAdmissionTime(restrictsAge, observed, previous) == previous)

pure def lawAgeRestrictionInOrder(observed: int, previous: int): bool =
  capitalAdmissionTime(true, observed, previous) >= previous
```

### Participation credit needs eligible members and verified outcomes

A help offer can be recorded once per help ID when the helper and recipient differ. The intended recipient can resolve that record once. Its credit requires that the recipient is eligible and says the help was useful. Attendance resolves a previously accepted plan once. If only counterparts verified attendance, at least one eligible counterpart must be a confirmer. Credits go to eligible members who have not been removed and have a positive base.

```quint
pure def capitalHelpSourceMayStart(sameMember: bool, sourceExists: bool): bool = not(sameMember) and not(sourceExists)
pure def capitalHelpMayResolve(resolved: bool, sameRecipient: bool): bool = not(resolved) and sameRecipient
pure def capitalHelpWasUseful(useful: bool, recipientEligible: bool): bool = useful and recipientEligible

pure def capitalAttendanceMayResolve(accepted: bool, resolved: bool): bool = accepted and not(resolved)

type AttendanceEvidence = AttendanceUnverified | AttendanceByCounterpart | AttendanceIndependentlyVerified
pure def capitalAttendanceEvidence(hasVerification: bool, independentlyVerified: bool): AttendanceEvidence =
  if (not(hasVerification)) AttendanceUnverified
  else if (independentlyVerified) AttendanceIndependentlyVerified
  else AttendanceByCounterpart

pure def acceptsCapitalAttendanceProof(evidence: AttendanceEvidence, hasEligibleConfirmer: bool): bool =
  evidence == AttendanceIndependentlyVerified or (evidence == AttendanceByCounterpart and hasEligibleConfirmer)

pure def mayEarnCapital(eligible: bool, removed: bool, positiveBase: bool): bool =
  eligible and not(removed) and positiveBase
```

### A meeting milestone needs confirmed attendance at an in-person plan

Count attendance once per plan in ledger order. Count only an approved plan with a settled attendance mark and a matching attendance entry that has not been reversed. Exclude work introductions by phone, video or email. The first qualifying attendance records a meeting. Each later attendance records a repeat. A repeat does not establish day 30 retention.

```quint
pure def capitalMeetingCounts(approved: bool, inPerson: bool, settledAttendance: bool, reversed: bool): bool =
  approved and inPerson and settledAttendance and not(reversed)

pure def lawReversedMeetingDoesNotCount(approved: bool, inPerson: bool, settledAttendance: bool): bool =
  not(capitalMeetingCounts(approved, inPerson, settledAttendance, true))

pure def lawRemoteMeetingDoesNotCount(approved: bool, settledAttendance: bool, reversed: bool): bool =
  not(capitalMeetingCounts(approved, false, settledAttendance, reversed))
```

### Organizing and needs use their original contribution source

Organizing credit requires a public venue and the configured number of eligible attendees other than the organizer. An organizer and plan pair becomes used when it earns an entry. A need answer needs staff confirmation or an eligible confirmer other than the member, and a member and need pair that is not used yet.

```quint
pure def organizingCapitalSourceOpen(publicVenue: bool, alreadyCredited: bool): bool =
  publicVenue and not(alreadyCredited)

pure def organizingCapitalQuorum(attendees: int, minimum: int): bool = attendees >= minimum

pure def needCapitalSourceOpen(alreadyCredited: bool, selfConfirmed: bool, allowedConfirmer: bool): bool =
  not(alreadyCredited) and not(selfConfirmed) and allowedConfirmer
```

### A reversal adds a new entry for the original owner

The original entry stays in the log. Append the reversal on the original owner's ledger. An entry can be reversed once. Confirmed fraud can reverse a positive credit when a named member confirmed or participated in it, or when the credit depends on another reversal. Feedback on an attendance that is already reversed earns nothing. A successful clawback records the original entry ID.

```quint
pure def mayReverseCapitalEntry(sameOwner: bool, alreadyReversed: bool): bool =
  sameOwner and not(alreadyReversed)

pure def isCapitalFraudCandidate(positiveSign: bool, positiveAmount: bool, alreadyReversed: bool): bool =
  positiveSign and positiveAmount and not(alreadyReversed)

pure def capitalFraudReverses(involved: bool, basisReversed: bool): bool = involved or basisReversed

pure def lawCapitalCannotReverseAgain(sameOwner: bool): bool =
  not(mayReverseCapitalEntry(sameOwner, true))
```

### A reversal restores room only for a credit in the same rolling period

A credit uses the configured rolling period's allowance. A clawback in the period restores room only when the original credit is also in that period. Other penalties do not restore room. An entry at the period boundary is outside it. The ledger subtracts spent credit from the cap using the existing decimal arithmetic, then applies the zero floor. A credit reduced to zero still records its provenance.

```quint
pure def capitalEntryUsesPeriodCap(entryAge: int, period: int, positiveSign: bool, reversesCurrentCredit: bool): bool =
  entryAge < period and (positiveSign or reversesCurrentCredit)

pure def capitalPeriodRoom(remaining: int): int = if (remaining <= 0) 0 else remaining

pure def lawCapitalPeriodRoomIsNonnegative(remaining: int): bool = capitalPeriodRoom(remaining) >= 0
```

### A vouch credit does not back-fill ineligible time

A voucher earns the vouch credit when the invitee is active, has creditable value inside the value window, has no safety flag, and both the invitee and the voucher are eligible. Value received while the invitee or the voucher is ineligible does not count toward the vouch. When eligibility returns, accrual starts from then: a later activation or later creditable value can complete the vouch, but an age update writes no credit for activation and value completed while either member was ineligible. A safety flag, a removal, a taken stake, or the end of the value window stops the credit. The credit is written at most once for one invitee.

```quint
pure def vouchValueCounts(inviteeEligible: bool, voucherEligible: bool, inviteeRemoved: bool, voucherRemoved: bool): bool =
  inviteeEligible and voucherEligible and not(inviteeRemoved) and not(voucherRemoved)

pure def vouchCreditMayEarn(activated: bool, valueCounted: bool, safetyFlagged: bool, removed: bool, credited: bool, stakeTaken: bool, withinWindow: bool, inviteeEligible: bool, voucherEligible: bool, voucherRemoved: bool): bool =
  activated and valueCounted and not(safetyFlagged) and not(removed) and not(credited) and not(stakeTaken) and withinWindow and inviteeEligible and voucherEligible and not(voucherRemoved)

pure def lawVouchCreditAtMostOnce(activated: bool, valueCounted: bool, safetyFlagged: bool, removed: bool, stakeTaken: bool, withinWindow: bool, inviteeEligible: bool, voucherEligible: bool, voucherRemoved: bool): bool =
  not(vouchCreditMayEarn(activated, valueCounted, safetyFlagged, removed, true, stakeTaken, withinWindow, inviteeEligible, voucherEligible, voucherRemoved))

pure def lawVouchValueWhileIneligibleDoesNotCount(inviteeRemoved: bool, voucherRemoved: bool): bool =
  not(vouchValueCounts(false, true, inviteeRemoved, voucherRemoved)) and not(vouchValueCounts(true, false, inviteeRemoved, voucherRemoved))
```

### A vouch stake waits when the voucher is ineligible at removal

When an invitee is removed for serious abuse, the voucher pays the vouch stake only if the voucher is eligible at that removal. If the voucher is ineligible at that removal, the stake waits. The ledger marks the stake as pending, and it writes no stake entry and no vouch credit reversal at that removal. The stake is not spent, and it is not lost. When the voucher becomes eligible again, the ledger takes the pending stake on that age update. It reverses the vouch credit and writes the vouch stake penalty at that time. The stake is taken at most once for one invitee. The stake window is set at the removal: the window runs from the invitee's join time to the confirmed abuse time, and the later age update does not extend it. If the voucher never becomes eligible again, the pending stake is never taken.

```quint
pure def vouchStakeMayDefer(seriousAbuse: bool, vouched: bool, stakeTaken: bool, withinWindow: bool, voucherEligible: bool): bool =
  seriousAbuse and vouched and not(stakeTaken) and withinWindow and not(voucherEligible)

pure def vouchStakeMayTake(pending: bool, stakeTaken: bool, voucherEligible: bool): bool =
  pending and not(stakeTaken) and voucherEligible

pure def lawVouchStakeTakenAtMostOnce(seriousAbuse: bool, vouched: bool, withinWindow: bool, pending: bool, voucherEligible: bool): bool =
  not(vouchStakeMayDefer(seriousAbuse, vouched, true, withinWindow, voucherEligible))
    and not(vouchStakeMayTake(pending, true, voucherEligible))

pure def lawVouchStakeNotDeferredAndTaken(seriousAbuse: bool, vouched: bool, stakeTaken: bool, withinWindow: bool, pending: bool, voucherEligible: bool): bool =
  not(vouchStakeMayDefer(seriousAbuse, vouched, stakeTaken, withinWindow, voucherEligible)
    and vouchStakeMayTake(pending, stakeTaken, voucherEligible))
```
