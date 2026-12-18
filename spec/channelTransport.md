# Multi-channel transport routing and brand sender firewall

This module governs outbound message transport selection across Blooio iMessage, Twilio A2P 10DLC SMS, Twilio RCS Career Messaging, WhatsApp Career API, Telegram opt-in, MCP inbox, and Web/PWA email. It enforces brand sender pool isolation (`BrandLove != BrandCareer`), channel-scoped express consent with universal cross-channel STOP suppression, mandatory LeakGuard clearance before wire send, and deterministic failover preserving single-delivery idempotency. The shell owns HTTP transport calls, LeakGuard execution, cost ledger writes, and TCPA consent proof persistence.

## Story: Isolate brand sender pools across apps

> As a platform operator, I want dating (`slop.date`) and enterprise work (`peon.biz` / `ntwrk.work`) messages to use strictly separate sender pools so that no brand identity leaks across sender numbers, 10DLC campaigns, RCS agents, or WhatsApp senders.

### Each brand family uses only its own sender pool

A message for one brand family may leave only through a sender pool that belongs to that exact brand family. Distinct brand families must never share a phone number, 10DLC campaign ID, RCS agent ID, or WhatsApp Career sender ID.

```quint
type BrandFamily = BrandNtwrk | BrandLove | BrandCareer | BrandFriendship

type TransportChannel =
  | ChannelBlooio
  | ChannelTwilioRcs
  | ChannelTwilioSms
  | ChannelWhatsApp
  | ChannelTelegram
  | ChannelMcp
  | ChannelWebEmail

type DeliveryOutcome = DeliveryPending | DeliverySent | DeliverySuppressed

type SelectedChannel = Selected({ channel: TransportChannel }) | NoUsableChannel

type SenderPool = {
  brand: BrandFamily,
  phoneNumber: str,
  campaignId: str,
  rcsAgentId: str,
  whatsappSenderId: str
}

pure def brandSenderFirewallOk(messageBrand: BrandFamily, senderBrand: BrandFamily): bool =
  messageBrand == senderBrand

pure def senderPoolsIsolated(a: SenderPool, b: SenderPool): bool =
  (a.brand == b.brand) or (
    a.phoneNumber != b.phoneNumber
      and a.campaignId != b.campaignId
      and a.rcsAgentId != b.rcsAgentId
      and a.whatsappSenderId != b.whatsappSenderId
  )

pure def lawLoveAndCareerNeverShareSenderBrand(senderBrand: BrandFamily): bool =
  not(brandSenderFirewallOk(BrandLove, senderBrand) and brandSenderFirewallOk(BrandCareer, senderBrand))

pure def lawBrandSenderMustMatchMessageBrand(messageBrand: BrandFamily, senderBrand: BrandFamily): bool =
  brandSenderFirewallOk(messageBrand, senderBrand) iff (messageBrand == senderBrand)
```

## Story: Enforce channel-scoped consent and universal cross-channel STOP

> As a recipient, I want outbound messages on each channel to require prior express consent for that channel and brand, and I want STOP or FCC consent revocation on any channel to halt outbound messaging across every channel immediately.

### Channel-scoped express consent requires opt-in and yields to universal STOP

A channel may deliver only when express consent exists for that channel and brand family, and no universal STOP is in force at or after that consent timestamp. A tie between consent and STOP resolves in favor of STOP.

```quint
pure def channelExpressConsentAllows(
  hasChannelConsent: bool,
  globalStopped: bool,
  consentAt: int,
  stopAt: int
): bool =
  hasChannelConsent and (not(globalStopped) or consentAt > stopAt)

pure def lawUniversalStopSuppressesAllChannels(hasChannelConsent: bool, at: int): bool =
  not(channelExpressConsentAllows(hasChannelConsent, true, at, at))

pure def lawNoChannelConsentBlocksSend(globalStopped: bool, consentAt: int, stopAt: int): bool =
  not(channelExpressConsentAllows(false, globalStopped, consentAt, stopAt))
```

## Story: Fail over deterministically while preserving single delivery and LeakGuard clearance

> As a reliability engineer, I want disabling Blooio (`BLOOIO_DISABLED=1`) or losing a primary transport to fail over deterministically to the next healthy, consented channel with zero dropped approved messages, zero duplicate deliveries, and zero LeakGuard bypasses.

### Deterministic failover skips disabled Blooio and selects the first healthy consented channel

When the preferred channel is usable, the router selects it. Otherwise it walks the deterministic failover order (`ChannelBlooio`, `ChannelTwilioRcs`, `ChannelTwilioSms`, `ChannelWhatsApp`, `ChannelTelegram`, `ChannelMcp`, `ChannelWebEmail`) and selects the first healthy, consented channel. When Blooio is disabled, `ChannelBlooio` is never usable and never selected.

```quint
pure val failoverOrder: List[TransportChannel] = List(
  ChannelBlooio,
  ChannelTwilioRcs,
  ChannelTwilioSms,
  ChannelWhatsApp,
  ChannelTelegram,
  ChannelMcp,
  ChannelWebEmail
)

pure def channelUsable(
  ch: TransportChannel,
  blooioEnabled: bool,
  consented: Set[TransportChannel],
  healthy: Set[TransportChannel]
): bool =
  (ch != ChannelBlooio or blooioEnabled) and consented.contains(ch) and healthy.contains(ch)

pure def selectFailoverChannel(
  preferred: TransportChannel,
  blooioEnabled: bool,
  consented: Set[TransportChannel],
  healthy: Set[TransportChannel]
): SelectedChannel =
  if (channelUsable(preferred, blooioEnabled, consented, healthy)) Selected({ channel: preferred })
  else failoverOrder.foldl(NoUsableChannel, (acc, cand) =>
    match acc {
      | Selected(_) => acc
      | NoUsableChannel =>
        if (channelUsable(cand, blooioEnabled, consented, healthy)) Selected({ channel: cand })
        else NoUsableChannel
    }
  )

pure def lawBlooioDisabledNeverSelectsBlooio(
  preferred: TransportChannel,
  consented: Set[TransportChannel],
  healthy: Set[TransportChannel]
): bool =
  selectFailoverChannel(preferred, false, consented, healthy) != Selected({ channel: ChannelBlooio })
```

### Each approved message delivers at most once, only after LeakGuard passes and never while stopped

A transport delivery record starts pending with zero deliveries. Consent, brand assignment, Blooio availability, and LeakGuard checks occur before delivery. Delivery succeeds at most once, requires channel consent, requires no active universal STOP, requires LeakGuard clearance, requires a matching brand sender pool, and skips Blooio whenever Blooio is disabled.

```quint
type ChannelTransportState = {
  blooioEnabled: bool,
  consentedChannels: Set[TransportChannel],
  globalStopped: bool,
  brandFamily: BrandFamily,
  senderBrand: BrandFamily,
  leakChecked: bool,
  leakPassed: bool,
  deliveredCount: int,
  deliveredChannel: TransportChannel,
  outcome: DeliveryOutcome
}

pure val initial: ChannelTransportState = {
  blooioEnabled: true,
  consentedChannels: Set(),
  globalStopped: false,
  brandFamily: BrandNtwrk,
  senderBrand: BrandNtwrk,
  leakChecked: false,
  leakPassed: false,
  deliveredCount: 0,
  deliveredChannel: ChannelTwilioSms,
  outcome: DeliveryPending
}

pure def canSetMessageBrand(s: ChannelTransportState, brand: BrandFamily): bool =
  s.outcome == DeliveryPending

pure def setMessageBrand(s: ChannelTransportState, brand: BrandFamily): ChannelTransportState =
  { ...s, brandFamily: brand }

pure def canSetBlooioEnabled(s: ChannelTransportState, isEnabled: bool): bool =
  s.blooioEnabled != isEnabled

pure def setBlooioEnabled(s: ChannelTransportState, isEnabled: bool): ChannelTransportState =
  { ...s, blooioEnabled: isEnabled }

pure def canGrantChannelConsent(s: ChannelTransportState, ch: TransportChannel): bool =
  s.outcome == DeliveryPending

pure def grantChannelConsent(s: ChannelTransportState, ch: TransportChannel): ChannelTransportState =
  { ...s, consentedChannels: s.consentedChannels.union(Set(ch)), globalStopped: false }

pure def canRecordUniversalStop(s: ChannelTransportState): bool =
  not(s.globalStopped)

pure def recordUniversalStop(s: ChannelTransportState): ChannelTransportState =
  {
    ...s,
    globalStopped: true,
    outcome: if (s.outcome == DeliveryPending) DeliverySuppressed else s.outcome
  }

pure def canPassLeakGuard(s: ChannelTransportState): bool =
  s.outcome == DeliveryPending and not(s.leakChecked)

pure def passLeakGuard(s: ChannelTransportState): ChannelTransportState =
  { ...s, leakChecked: true, leakPassed: true }

pure def canFailLeakGuard(s: ChannelTransportState): bool =
  s.outcome == DeliveryPending and not(s.leakChecked)

pure def failLeakGuard(s: ChannelTransportState): ChannelTransportState =
  { ...s, leakChecked: true, leakPassed: false, outcome: DeliverySuppressed }

pure def canDeliverMessage(
  s: ChannelTransportState,
  ch: TransportChannel,
  senderBrand: BrandFamily
): bool =
  s.outcome == DeliveryPending
    and s.deliveredCount == 0
    and not(s.globalStopped)
    and s.consentedChannels.contains(ch)
    and (ch != ChannelBlooio or s.blooioEnabled)
    and brandSenderFirewallOk(s.brandFamily, senderBrand)
    and s.leakChecked
    and s.leakPassed

pure def deliverMessage(
  s: ChannelTransportState,
  ch: TransportChannel,
  senderBrand: BrandFamily
): ChannelTransportState =
  {
    ...s,
    outcome: DeliverySent,
    deliveredCount: s.deliveredCount + 1,
    deliveredChannel: ch,
    senderBrand: senderBrand
  }

pure def alwaysSingleDelivery(s: ChannelTransportState): bool =
  s.deliveredCount >= 0
    and s.deliveredCount <= 1
    and ((s.deliveredCount == 1) iff (s.outcome == DeliverySent))

pure def alwaysSentRequiresLeakPass(s: ChannelTransportState): bool =
  s.outcome == DeliverySent implies (s.leakChecked and s.leakPassed)

pure def alwaysBrandSenderFirewall(s: ChannelTransportState): bool =
  s.outcome == DeliverySent implies brandSenderFirewallOk(s.brandFamily, s.senderBrand)

pure def alwaysSentRequiresChannelConsent(s: ChannelTransportState): bool =
  s.outcome == DeliverySent implies s.consentedChannels.contains(s.deliveredChannel)

pure def stepNeverDeliverWhenStopped(before: ChannelTransportState, after: ChannelTransportState): bool =
  (after.deliveredCount > before.deliveredCount) implies not(before.globalStopped)

pure def stepNeverDeliverWithBlooioDisabled(before: ChannelTransportState, after: ChannelTransportState): bool =
  (after.deliveredCount > before.deliveredCount and not(before.blooioEnabled))
    implies after.deliveredChannel != ChannelBlooio

pure def sometimesDeliveredViaFailoverWhenBlooioDisabled(s: ChannelTransportState): bool =
  s.outcome == DeliverySent and not(s.blooioEnabled) and s.deliveredChannel != ChannelBlooio

pure def sometimesSuppressedByUniversalStop(s: ChannelTransportState): bool =
  s.outcome == DeliverySuppressed and s.globalStopped

pure def sometimesSuppressedByLeakGuard(s: ChannelTransportState): bool =
  s.outcome == DeliverySuppressed and s.leakChecked and not(s.leakPassed)

pure val brandValues = Set(BrandNtwrk, BrandLove, BrandCareer, BrandFriendship)
pure val senderBrandValues = Set(BrandNtwrk, BrandLove, BrandCareer, BrandFriendship)
pure val chValues = Set(ChannelBlooio, ChannelTwilioRcs, ChannelTwilioSms, ChannelWhatsApp, ChannelTelegram, ChannelMcp, ChannelWebEmail)
pure val isEnabledValues = Set(false, true)
```
