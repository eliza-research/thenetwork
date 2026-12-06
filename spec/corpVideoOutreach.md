# Disclosed AI video-calling B2B, sponsor, and accredited 506(c) demo outreach

This module governs autonomous AI video-calling outreach for opt-in B2B sales, sponsorships, and verified accredited Rule 506(c) demos. It enforces B2B, sponsor, or explicit adult opt-in gating, strictly bans AI video outreach and cold solicitation under Reg D 506(b) (506(b) VC raises are human-only), requires upfront EU AI Act Art. 50 and CA SB 1001 AI disclosure before call connection, enforces a pre-buffer two-party recording consent gate, and enforces a strict per-call budget ceiling. The shell manages WebRTC sessions, avatar synthesis, transcripts, and suppression lists.

## Story: Schedule compliant adult outreach with strict Reg D 506(b) human-only and 506(c) accredited gates

> As a compliance officer, I want AI video outreach restricted to non-suppressed B2B, sponsor, or opted-in adults, strictly barring AI cold solicitation and all AI video calls under Rule 506(b) so 506(b) VC raises remain human-only, and permitting AI video only for opt-in B2B, sponsor, or verified accredited Rule 506(c) demos.

### Scheduling enforces adult B2B, sponsor, or opt-in consent, bars AI 506(b) outreach, and requires 506(c) accreditation

A video outreach session can be scheduled only for a verified adult aged 18 through 120 who is not on the suppression list and is a B2B or sponsor contact or has explicitly opted in. Rule 506(b) VC raises are human-only: AI video outreach under `OutreachInvestor506b` (cold or warm) is strictly prohibited. AI video is permitted only for `OutreachSalesB2B`, `OutreachSponsor`, or `OutreachInvestor506c` when accredited-investor status is verified.

```quint
import memberAge as Age from "./memberAge"

type OutreachKind = OutreachSalesB2B | OutreachSponsor | OutreachInvestor506b | OutreachInvestor506c
type RelationshipKind = ColdContact | PreExistingWarm
type VideoCallPhase = CallIdle | CallScheduled | CallDisclosed | CallConnected | CallEnded | CallHalted

type VideoCallSession = {
  phase: VideoCallPhase,
  kind: OutreachKind,
  relationship: RelationshipKind,
  accreditedVerified: bool,
  recipientAdult: bool,
  b2bOrOptIn: bool,
  aiDisclosed: bool,
  twoPartyRecordingConsent: bool,
  recordingBufferActive: bool,
  spentCents: int
}

pure val maxCallBudgetCents: int = 2500

pure val initial: VideoCallSession = {
  phase: CallIdle,
  kind: OutreachSalesB2B,
  relationship: PreExistingWarm,
  accreditedVerified: false,
  recipientAdult: false,
  b2bOrOptIn: false,
  aiDisclosed: false,
  twoPartyRecordingConsent: false,
  recordingBufferActive: false,
  spentCents: 0
}

pure def outreachSecuritiesCompliant(
  kind: OutreachKind,
  relationship: RelationshipKind,
  accreditedVerified: bool
): bool =
  match kind {
    | OutreachSalesB2B => true
    | OutreachSponsor => true
    | OutreachInvestor506b => false
    | OutreachInvestor506c => accreditedVerified
  }

pure def canScheduleCall(
  c: VideoCallSession,
  kind: OutreachKind,
  relationship: RelationshipKind,
  accreditedVerified: bool,
  recipientAge: int,
  isB2BContact: bool,
  hasExplicitOptIn: bool,
  onSuppressionList: bool
): bool =
  c.phase == CallIdle
    and Age::matchableAge(recipientAge)
    and (isB2BContact or hasExplicitOptIn)
    and not(onSuppressionList)
    and outreachSecuritiesCompliant(kind, relationship, accreditedVerified)

pure def scheduleCall(
  c: VideoCallSession,
  kind: OutreachKind,
  relationship: RelationshipKind,
  accreditedVerified: bool,
  recipientAge: int,
  isB2BContact: bool,
  hasExplicitOptIn: bool,
  onSuppressionList: bool
): VideoCallSession =
  {
    ...c,
    phase: CallScheduled,
    kind: kind,
    relationship: relationship,
    accreditedVerified: accreditedVerified,
    recipientAdult: true,
    b2bOrOptIn: true,
    aiDisclosed: false,
    twoPartyRecordingConsent: false,
    recordingBufferActive: false,
    spentCents: 0
  }

pure def alwaysSecuritiesRulesHold(c: VideoCallSession): bool =
  c.phase != CallIdle implies (c.kind != OutreachInvestor506b and outreachSecuritiesCompliant(c.kind, c.relationship, c.accreditedVerified))

pure def alwaysAdultAndB2BOrOptIn(c: VideoCallSession): bool =
  c.phase != CallIdle implies (c.recipientAdult and c.b2bOrOptIn)

pure def lawRegD506bBlocksColdSolicitation(accreditedVerified: bool): bool =
  not(outreachSecuritiesCompliant(OutreachInvestor506b, ColdContact, accreditedVerified))

pure def lawRegD506bIsHumanOnly(relationship: RelationshipKind, accreditedVerified: bool): bool =
  not(outreachSecuritiesCompliant(OutreachInvestor506b, relationship, accreditedVerified))

pure def lawRegD506cRequiresAccreditation(relationship: RelationshipKind): bool =
  not(outreachSecuritiesCompliant(OutreachInvestor506c, relationship, false))

pure def lawMinorBlockedFromVideoOutreach(
  kind: OutreachKind,
  relationship: RelationshipKind,
  accreditedVerified: bool,
  recipientAge: int
): bool =
  (recipientAge < Age::adultAge)
    implies not(canScheduleCall(initial, kind, relationship, accreditedVerified, recipientAge, true, true, false))

pure def lawSuppressionListBlocksScheduling(
  kind: OutreachKind,
  relationship: RelationshipKind,
  accreditedVerified: bool,
  recipientAge: int
): bool =
  not(canScheduleCall(initial, kind, relationship, accreditedVerified, recipientAge, true, true, true))

pure val kindValues = Set(OutreachSalesB2B, OutreachSponsor, OutreachInvestor506b, OutreachInvestor506c)
pure val relationshipValues = Set(ColdContact, PreExistingWarm)
pure val accreditedVerifiedValues = Set(false, true)
pure val recipientAgeValues = Set(12, 17, 18, 35, 121)
pure val isB2BContactValues = Set(false, true)
pure val hasExplicitOptInValues = Set(false, true)
pure val onSuppressionListValues = Set(false, true)
```

## Story: Disclose AI identity upfront under EU AI Act Art. 50 and CA SB 1001, gate recording pre-buffer on two-party consent, and cap call spend

> As a call recipient and budget steward, I want verified upfront EU AI Act Art. 50 and CA SB 1001 AI disclosure before the call connects, no recording buffer active until both parties consent, immediate opt-out halt, and a strict per-call budget ceiling.

### Call connection requires verified upfront AI disclosure, recording buffer requires two-party consent, and spend stays within ceiling

A scheduled call must deliver a verified EU AI Act Art. 50 / CA SB 1001 AI disclosure notice before connecting. No recording buffer starts until the call is connected and both the host and recipient explicitly consent. Metered call spend never exceeds the $25.00 per-call budget ceiling. Any opt-out or stop signal halts the session and stops the recording buffer immediately.

```quint
pure def canDeliverAiDisclosure(c: VideoCallSession, disclosureNoticeValid: bool): bool =
  c.phase == CallScheduled and disclosureNoticeValid

pure def deliverAiDisclosure(c: VideoCallSession, disclosureNoticeValid: bool): VideoCallSession =
  { ...c, phase: CallDisclosed, aiDisclosed: true }

pure def canConnectCall(c: VideoCallSession, initialCostCents: int): bool =
  c.phase == CallDisclosed and c.aiDisclosed and initialCostCents >= 0 and initialCostCents <= maxCallBudgetCents

pure def connectCall(c: VideoCallSession, initialCostCents: int): VideoCallSession =
  { ...c, phase: CallConnected, spentCents: initialCostCents }

pure def canStartRecording(c: VideoCallSession, hostConsented: bool, recipientConsented: bool): bool =
  c.phase == CallConnected and not(c.recordingBufferActive) and hostConsented and recipientConsented

pure def startRecording(c: VideoCallSession, hostConsented: bool, recipientConsented: bool): VideoCallSession =
  { ...c, twoPartyRecordingConsent: true, recordingBufferActive: true }

pure def canMeterCallCost(c: VideoCallSession, deltaCents: int): bool =
  c.phase == CallConnected and deltaCents > 0 and c.spentCents + deltaCents <= maxCallBudgetCents

pure def meterCallCost(c: VideoCallSession, deltaCents: int): VideoCallSession =
  { ...c, spentCents: c.spentCents + deltaCents }

pure def canEndCall(c: VideoCallSession): bool =
  c.phase == CallConnected

pure def endCall(c: VideoCallSession): VideoCallSession =
  { ...c, phase: CallEnded, recordingBufferActive: false }

pure def canHaltCallOnOptOut(c: VideoCallSession): bool =
  c.phase == CallScheduled or c.phase == CallDisclosed or c.phase == CallConnected

pure def haltCallOnOptOut(c: VideoCallSession): VideoCallSession =
  { ...c, phase: CallHalted, recordingBufferActive: false }

pure def alwaysConnectRequiresUpfrontAiDisclosure(c: VideoCallSession): bool =
  (c.phase == CallDisclosed or c.phase == CallConnected or c.phase == CallEnded) implies c.aiDisclosed

pure def alwaysRecordingRequiresTwoPartyConsent(c: VideoCallSession): bool =
  c.recordingBufferActive implies (c.phase == CallConnected and c.twoPartyRecordingConsent)

pure def alwaysCallBudgetBounded(c: VideoCallSession): bool =
  c.spentCents >= 0 and c.spentCents <= maxCallBudgetCents

pure def stepConnectFollowsDisclosure(before: VideoCallSession, via: str, after: VideoCallSession): bool =
  (before.phase != CallConnected and after.phase == CallConnected)
    implies (before.phase == CallDisclosed and before.aiDisclosed and via == "connectCall")

pure def stepRecordingStartsOnlyAfterTwoPartyConsent(before: VideoCallSession, via: str, after: VideoCallSession): bool =
  (not(before.recordingBufferActive) and after.recordingBufferActive)
    implies (before.phase == CallConnected and after.twoPartyRecordingConsent and via == "startRecording")

pure def sometimesCallConnectedAndRecorded(c: VideoCallSession): bool =
  c.phase == CallConnected and c.recordingBufferActive

pure def sometimesSponsorCallEnded(c: VideoCallSession): bool =
  c.phase == CallEnded and c.kind == OutreachSponsor

pure def sometimesRegD506cAccreditedCallConnected(c: VideoCallSession): bool =
  c.phase == CallConnected and c.kind == OutreachInvestor506c

pure def sometimesCallHalted(c: VideoCallSession): bool =
  c.phase == CallHalted

pure val disclosureNoticeValidValues = Set(false, true)
pure val initialCostCentsValues = Set(-10, 0, 200, 2500, 3000)
pure val deltaCentsValues = Set(0, 100, 500, 2600)
pure val hostConsentedValues = Set(false, true)
pure val recipientConsentedValues = Set(false, true)
```
