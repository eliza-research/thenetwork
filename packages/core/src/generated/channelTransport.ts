// GENERATED from spec/channelTransport.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Isolate brand sender pools across apps / Each brand family uses only its own sender pool (spec/channelTransport.md) */
export type BrandFamily = "BrandNtwrk" | "BrandLove" | "BrandCareer" | "BrandFriendship";
/** Story: Isolate brand sender pools across apps / Each brand family uses only its own sender pool (spec/channelTransport.md) */
export type TransportChannel = "ChannelBlooio" | "ChannelTwilioRcs" | "ChannelTwilioSms" | "ChannelWhatsApp" | "ChannelTelegram" | "ChannelMcp" | "ChannelWebEmail";
/** Story: Isolate brand sender pools across apps / Each brand family uses only its own sender pool (spec/channelTransport.md) */
export type DeliveryOutcome = "DeliveryPending" | "DeliverySent" | "DeliverySuppressed";
/** Story: Isolate brand sender pools across apps / Each brand family uses only its own sender pool (spec/channelTransport.md) */
export type SelectedChannel =
  | { tag: "Selected"; channel: TransportChannel }
  | { tag: "NoUsableChannel" };
/** Story: Isolate brand sender pools across apps / Each brand family uses only its own sender pool (spec/channelTransport.md) */
export interface SenderPool { brand: BrandFamily; phoneNumber: string; campaignId: string; rcsAgentId: string; whatsappSenderId: string }
/** Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped (spec/channelTransport.md) */
export interface ChannelTransportState { blooioEnabled: boolean; consentedChannels: /* set */ TransportChannel[]; globalStopped: boolean; brandFamily: BrandFamily; senderBrand: BrandFamily; leakChecked: boolean; leakPassed: boolean; deliveredCount: number; deliveredChannel: TransportChannel; outcome: DeliveryOutcome }

/** One variant per transition in the spec. */
export type Event =
  | { type: "setMessageBrand"; brand: BrandFamily }
  | { type: "setBlooioEnabled"; isEnabled: boolean }
  | { type: "grantChannelConsent"; ch: TransportChannel }
  | { type: "recordUniversalStop" }
  | { type: "passLeakGuard" }
  | { type: "failLeakGuard" }
  | { type: "deliverMessage"; ch: TransportChannel; senderBrand: BrandFamily };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/channelTransport.md","transitions":{"setMessageBrand":"Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped","setBlooioEnabled":"Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped","grantChannelConsent":"Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped","recordUniversalStop":"Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped","passLeakGuard":"Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped","failLeakGuard":"Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped","deliverMessage":"Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped"},"guards":{"setMessageBrand":"Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped","setBlooioEnabled":"Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped","grantChannelConsent":"Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped","recordUniversalStop":"Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped","passLeakGuard":"Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped","failLeakGuard":"Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped","deliverMessage":"Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped"},"schemas":{"BrandFamily":"Story: Isolate brand sender pools across apps / Each brand family uses only its own sender pool","TransportChannel":"Story: Isolate brand sender pools across apps / Each brand family uses only its own sender pool","DeliveryOutcome":"Story: Isolate brand sender pools across apps / Each brand family uses only its own sender pool","SelectedChannel":"Story: Isolate brand sender pools across apps / Each brand family uses only its own sender pool","SenderPool":"Story: Isolate brand sender pools across apps / Each brand family uses only its own sender pool","ChannelTransportState":"Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped"}};

/** Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Deterministic failover skips disabled Blooio and selects the first healthy consented channel (spec/channelTransport.md) */
export const failoverOrder: TransportChannel[] = ["ChannelBlooio", "ChannelTwilioRcs", "ChannelTwilioSms", "ChannelWhatsApp", "ChannelTelegram", "ChannelMcp", "ChannelWebEmail"];
/** Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped (spec/channelTransport.md) */
export const initial: ChannelTransportState = { blooioEnabled: true, consentedChannels: ([] as TransportChannel[]), globalStopped: false, brandFamily: "BrandNtwrk", senderBrand: "BrandNtwrk", leakChecked: false, leakPassed: false, deliveredCount: 0, deliveredChannel: "ChannelTwilioSms", outcome: "DeliveryPending" };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: ChannelTransportState): boolean {
  return alwaysSingleDelivery(current) && alwaysSentRequiresLeakPass(current) && alwaysBrandSenderFirewall(current) && alwaysSentRequiresChannelConsent(current);
}

/** Story: Isolate brand sender pools across apps / Each brand family uses only its own sender pool (spec/channelTransport.md) @throws {never} */
//@ pure
export function brandSenderFirewallOk(messageBrand: BrandFamily, senderBrand: BrandFamily): boolean {
  return messageBrand === senderBrand;
}

/** Story: Isolate brand sender pools across apps / Each brand family uses only its own sender pool (spec/channelTransport.md) @throws {never} */
//@ pure
export function senderPoolsIsolated(a: SenderPool, b: SenderPool): boolean {
  return a.brand === b.brand || (a.phoneNumber !== b.phoneNumber && a.campaignId !== b.campaignId && a.rcsAgentId !== b.rcsAgentId && a.whatsappSenderId !== b.whatsappSenderId);
}

/** Story: Isolate brand sender pools across apps / Each brand family uses only its own sender pool (spec/channelTransport.md) @throws {never} */
//@ pure
export function lawLoveAndCareerNeverShareSenderBrand(senderBrand: BrandFamily): boolean {
  //@ ensures \result === true
  return !(brandSenderFirewallOk("BrandLove", senderBrand) && brandSenderFirewallOk("BrandCareer", senderBrand));
}

/** Story: Isolate brand sender pools across apps / Each brand family uses only its own sender pool (spec/channelTransport.md) @throws {never} */
//@ pure
export function lawBrandSenderMustMatchMessageBrand(messageBrand: BrandFamily, senderBrand: BrandFamily): boolean {
  //@ ensures \result === true
  return brandSenderFirewallOk(messageBrand, senderBrand) === (messageBrand === senderBrand);
}

/** Story: Enforce channel-scoped consent and universal cross-channel STOP / Channel-scoped express consent requires opt-in and yields to universal STOP (spec/channelTransport.md) @throws {never} */
//@ pure
export function channelExpressConsentAllows(hasChannelConsent: boolean, globalStopped: boolean, consentAt: number, stopAt: number): boolean {
  return hasChannelConsent && (!globalStopped || consentAt > stopAt);
}

/** Story: Enforce channel-scoped consent and universal cross-channel STOP / Channel-scoped express consent requires opt-in and yields to universal STOP (spec/channelTransport.md) @throws {never} */
//@ pure
export function lawUniversalStopSuppressesAllChannels(hasChannelConsent: boolean, at: number): boolean {
  //@ ensures \result === true
  return !channelExpressConsentAllows(hasChannelConsent, true, at, at);
}

/** Story: Enforce channel-scoped consent and universal cross-channel STOP / Channel-scoped express consent requires opt-in and yields to universal STOP (spec/channelTransport.md) @throws {never} */
//@ pure
export function lawNoChannelConsentBlocksSend(globalStopped: boolean, consentAt: number, stopAt: number): boolean {
  //@ ensures \result === true
  return !channelExpressConsentAllows(false, globalStopped, consentAt, stopAt);
}

/** Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Deterministic failover skips disabled Blooio and selects the first healthy consented channel (spec/channelTransport.md) @throws {never} */
//@ pure
export function channelUsable(ch: TransportChannel, blooioEnabled: boolean, consented: TransportChannel[], healthy: TransportChannel[]): boolean {
  return (ch !== "ChannelBlooio" || blooioEnabled) && consented.includes(ch) && healthy.includes(ch);
}

/** Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Deterministic failover skips disabled Blooio and selects the first healthy consented channel (spec/channelTransport.md) @throws {never} */
//@ pure
export function selectFailoverChannel(preferred: TransportChannel, blooioEnabled: boolean, consented: TransportChannel[], healthy: TransportChannel[]): SelectedChannel {
  return channelUsable(preferred, blooioEnabled, consented, healthy) ? ({ tag: "Selected", channel: preferred } as SelectedChannel) : failoverOrder.reduce((acc: SelectedChannel, cand: TransportChannel) => acc.tag === "Selected" ? acc : (channelUsable(cand, blooioEnabled, consented, healthy) ? ({ tag: "Selected", channel: cand } as SelectedChannel) : ({ tag: "NoUsableChannel" } as SelectedChannel)), ({ tag: "NoUsableChannel" } as SelectedChannel));
}

/** Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Deterministic failover skips disabled Blooio and selects the first healthy consented channel (spec/channelTransport.md) @throws {never} */
//@ pure
export function lawBlooioDisabledNeverSelectsBlooio(preferred: TransportChannel, consented: TransportChannel[], healthy: TransportChannel[]): boolean {
  //@ ensures \result === true
  return !equal_channelTransport(selectFailoverChannel(preferred, false, consented, healthy), ({ tag: "Selected", channel: "ChannelBlooio" } as SelectedChannel));
}

/** Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped (spec/channelTransport.md) @throws {never} */
//@ pure
export function canSetMessageBrand(s: ChannelTransportState, brand: BrandFamily): boolean {
  return s.outcome === "DeliveryPending";
}

/** Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped (spec/channelTransport.md) @throws {never} */
//@ pure
export function setMessageBrand(s: ChannelTransportState, brand: BrandFamily): ChannelTransportState {
  //@ ensures (inv(s) && canSetMessageBrand(s, brand)) ==> alwaysSingleDelivery(\result)
  //@ ensures (inv(s) && canSetMessageBrand(s, brand)) ==> alwaysSentRequiresLeakPass(\result)
  //@ ensures (inv(s) && canSetMessageBrand(s, brand)) ==> alwaysBrandSenderFirewall(\result)
  //@ ensures (inv(s) && canSetMessageBrand(s, brand)) ==> alwaysSentRequiresChannelConsent(\result)
  //@ ensures (inv(s) && canSetMessageBrand(s, brand)) ==> stepNeverDeliverWhenStopped(s, \result)
  //@ ensures (inv(s) && canSetMessageBrand(s, brand)) ==> stepNeverDeliverWithBlooioDisabled(s, \result)
  return { ...s, brandFamily: brand };
}

/** Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped (spec/channelTransport.md) @throws {never} */
//@ pure
export function canSetBlooioEnabled(s: ChannelTransportState, isEnabled: boolean): boolean {
  return s.blooioEnabled !== isEnabled;
}

/** Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped (spec/channelTransport.md) @throws {never} */
//@ pure
export function setBlooioEnabled(s: ChannelTransportState, isEnabled: boolean): ChannelTransportState {
  //@ ensures (inv(s) && canSetBlooioEnabled(s, isEnabled)) ==> alwaysSingleDelivery(\result)
  //@ ensures (inv(s) && canSetBlooioEnabled(s, isEnabled)) ==> alwaysSentRequiresLeakPass(\result)
  //@ ensures (inv(s) && canSetBlooioEnabled(s, isEnabled)) ==> alwaysBrandSenderFirewall(\result)
  //@ ensures (inv(s) && canSetBlooioEnabled(s, isEnabled)) ==> alwaysSentRequiresChannelConsent(\result)
  //@ ensures (inv(s) && canSetBlooioEnabled(s, isEnabled)) ==> stepNeverDeliverWhenStopped(s, \result)
  //@ ensures (inv(s) && canSetBlooioEnabled(s, isEnabled)) ==> stepNeverDeliverWithBlooioDisabled(s, \result)
  return { ...s, blooioEnabled: isEnabled };
}

/** Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped (spec/channelTransport.md) @throws {never} */
//@ pure
export function canGrantChannelConsent(s: ChannelTransportState, ch: TransportChannel): boolean {
  return s.outcome === "DeliveryPending";
}

/** Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped (spec/channelTransport.md) @throws {never} */
//@ pure
export function grantChannelConsent(s: ChannelTransportState, ch: TransportChannel): ChannelTransportState {
  //@ ensures (inv(s) && canGrantChannelConsent(s, ch)) ==> alwaysSingleDelivery(\result)
  //@ ensures (inv(s) && canGrantChannelConsent(s, ch)) ==> alwaysSentRequiresLeakPass(\result)
  //@ ensures (inv(s) && canGrantChannelConsent(s, ch)) ==> alwaysBrandSenderFirewall(\result)
  //@ ensures (inv(s) && canGrantChannelConsent(s, ch)) ==> alwaysSentRequiresChannelConsent(\result)
  //@ ensures (inv(s) && canGrantChannelConsent(s, ch)) ==> stepNeverDeliverWhenStopped(s, \result)
  //@ ensures (inv(s) && canGrantChannelConsent(s, ch)) ==> stepNeverDeliverWithBlooioDisabled(s, \result)
  return { ...s, consentedChannels: union0_channelTransport(s.consentedChannels, ([ch] as TransportChannel[])), globalStopped: false };
}

/** Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped (spec/channelTransport.md) @throws {never} */
//@ pure
export function canRecordUniversalStop(s: ChannelTransportState): boolean {
  return !s.globalStopped;
}

/** Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped (spec/channelTransport.md) @throws {never} */
//@ pure
export function recordUniversalStop(s: ChannelTransportState): ChannelTransportState {
  //@ ensures (inv(s) && canRecordUniversalStop(s)) ==> alwaysSingleDelivery(\result)
  //@ ensures (inv(s) && canRecordUniversalStop(s)) ==> alwaysSentRequiresLeakPass(\result)
  //@ ensures (inv(s) && canRecordUniversalStop(s)) ==> alwaysBrandSenderFirewall(\result)
  //@ ensures (inv(s) && canRecordUniversalStop(s)) ==> alwaysSentRequiresChannelConsent(\result)
  //@ ensures (inv(s) && canRecordUniversalStop(s)) ==> stepNeverDeliverWhenStopped(s, \result)
  //@ ensures (inv(s) && canRecordUniversalStop(s)) ==> stepNeverDeliverWithBlooioDisabled(s, \result)
  return { ...s, globalStopped: true, outcome: s.outcome === "DeliveryPending" ? "DeliverySuppressed" : s.outcome };
}

/** Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped (spec/channelTransport.md) @throws {never} */
//@ pure
export function canPassLeakGuard(s: ChannelTransportState): boolean {
  return s.outcome === "DeliveryPending" && !s.leakChecked;
}

/** Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped (spec/channelTransport.md) @throws {never} */
//@ pure
export function passLeakGuard(s: ChannelTransportState): ChannelTransportState {
  //@ ensures (inv(s) && canPassLeakGuard(s)) ==> alwaysSingleDelivery(\result)
  //@ ensures (inv(s) && canPassLeakGuard(s)) ==> alwaysSentRequiresLeakPass(\result)
  //@ ensures (inv(s) && canPassLeakGuard(s)) ==> alwaysBrandSenderFirewall(\result)
  //@ ensures (inv(s) && canPassLeakGuard(s)) ==> alwaysSentRequiresChannelConsent(\result)
  //@ ensures (inv(s) && canPassLeakGuard(s)) ==> stepNeverDeliverWhenStopped(s, \result)
  //@ ensures (inv(s) && canPassLeakGuard(s)) ==> stepNeverDeliverWithBlooioDisabled(s, \result)
  return { ...s, leakChecked: true, leakPassed: true };
}

/** Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped (spec/channelTransport.md) @throws {never} */
//@ pure
export function canFailLeakGuard(s: ChannelTransportState): boolean {
  return s.outcome === "DeliveryPending" && !s.leakChecked;
}

/** Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped (spec/channelTransport.md) @throws {never} */
//@ pure
export function failLeakGuard(s: ChannelTransportState): ChannelTransportState {
  //@ ensures (inv(s) && canFailLeakGuard(s)) ==> alwaysSingleDelivery(\result)
  //@ ensures (inv(s) && canFailLeakGuard(s)) ==> alwaysSentRequiresLeakPass(\result)
  //@ ensures (inv(s) && canFailLeakGuard(s)) ==> alwaysBrandSenderFirewall(\result)
  //@ ensures (inv(s) && canFailLeakGuard(s)) ==> alwaysSentRequiresChannelConsent(\result)
  //@ ensures (inv(s) && canFailLeakGuard(s)) ==> stepNeverDeliverWhenStopped(s, \result)
  //@ ensures (inv(s) && canFailLeakGuard(s)) ==> stepNeverDeliverWithBlooioDisabled(s, \result)
  return { ...s, leakChecked: true, leakPassed: false, outcome: "DeliverySuppressed" };
}

/** Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped (spec/channelTransport.md) @throws {never} */
//@ pure
export function canDeliverMessage(s: ChannelTransportState, ch: TransportChannel, senderBrand: BrandFamily): boolean {
  return s.outcome === "DeliveryPending" && s.deliveredCount === 0 && !s.globalStopped && s.consentedChannels.includes(ch) && (ch !== "ChannelBlooio" || s.blooioEnabled) && brandSenderFirewallOk(s.brandFamily, senderBrand) && s.leakChecked && s.leakPassed;
}

/** Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped (spec/channelTransport.md) @throws {never} */
//@ pure
export function deliverMessage(s: ChannelTransportState, ch: TransportChannel, senderBrand: BrandFamily): ChannelTransportState {
  //@ ensures (inv(s) && canDeliverMessage(s, ch, senderBrand)) ==> alwaysSingleDelivery(\result)
  //@ ensures (inv(s) && canDeliverMessage(s, ch, senderBrand)) ==> alwaysSentRequiresLeakPass(\result)
  //@ ensures (inv(s) && canDeliverMessage(s, ch, senderBrand)) ==> alwaysBrandSenderFirewall(\result)
  //@ ensures (inv(s) && canDeliverMessage(s, ch, senderBrand)) ==> alwaysSentRequiresChannelConsent(\result)
  //@ ensures (inv(s) && canDeliverMessage(s, ch, senderBrand)) ==> stepNeverDeliverWhenStopped(s, \result)
  //@ ensures (inv(s) && canDeliverMessage(s, ch, senderBrand)) ==> stepNeverDeliverWithBlooioDisabled(s, \result)
  return { ...s, outcome: "DeliverySent", deliveredCount: exact_channelTransport(s.deliveredCount + 1), deliveredChannel: ch, senderBrand: senderBrand };
}

/** Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped (spec/channelTransport.md) @throws {never} */
//@ pure
export function alwaysSingleDelivery(s: ChannelTransportState): boolean {
  return s.deliveredCount >= 0 && s.deliveredCount <= 1 && (s.deliveredCount === 1) === (s.outcome === "DeliverySent");
}

/** Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped (spec/channelTransport.md) @throws {never} */
//@ pure
export function alwaysSentRequiresLeakPass(s: ChannelTransportState): boolean {
  return !(s.outcome === "DeliverySent") || (s.leakChecked && s.leakPassed);
}

/** Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped (spec/channelTransport.md) @throws {never} */
//@ pure
export function alwaysBrandSenderFirewall(s: ChannelTransportState): boolean {
  return !(s.outcome === "DeliverySent") || brandSenderFirewallOk(s.brandFamily, s.senderBrand);
}

/** Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped (spec/channelTransport.md) @throws {never} */
//@ pure
export function alwaysSentRequiresChannelConsent(s: ChannelTransportState): boolean {
  return !(s.outcome === "DeliverySent") || s.consentedChannels.includes(s.deliveredChannel);
}

/** Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped (spec/channelTransport.md) @throws {never} */
//@ pure
export function stepNeverDeliverWhenStopped(before: ChannelTransportState, after: ChannelTransportState): boolean {
  return !(after.deliveredCount > before.deliveredCount) || !before.globalStopped;
}

/** Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped (spec/channelTransport.md) @throws {never} */
//@ pure
export function stepNeverDeliverWithBlooioDisabled(before: ChannelTransportState, after: ChannelTransportState): boolean {
  return !(after.deliveredCount > before.deliveredCount && !before.blooioEnabled) || after.deliveredChannel !== "ChannelBlooio";
}

/** Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped (spec/channelTransport.md) @throws {never} */
//@ pure
export function sometimesDeliveredViaFailoverWhenBlooioDisabled(s: ChannelTransportState): boolean {
  return s.outcome === "DeliverySent" && !s.blooioEnabled && s.deliveredChannel !== "ChannelBlooio";
}

/** Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped (spec/channelTransport.md) @throws {never} */
//@ pure
export function sometimesSuppressedByUniversalStop(s: ChannelTransportState): boolean {
  return s.outcome === "DeliverySuppressed" && s.globalStopped;
}

/** Story: Fail over deterministically while preserving single delivery and LeakGuard clearance / Each approved message delivers at most once, only after LeakGuard passes and never while stopped (spec/channelTransport.md) @throws {never} */
//@ pure
export function sometimesSuppressedByLeakGuard(s: ChannelTransportState): boolean {
  return s.outcome === "DeliverySuppressed" && s.leakChecked && !s.leakPassed;
}

function adapter_field_channelTransport(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: ChannelTransportState, event: Event): boolean {
  if (event.type === "setMessageBrand") return canSetMessageBrand(current, event.brand);
  if (event.type === "setBlooioEnabled") return canSetBlooioEnabled(current, event.isEnabled);
  if (event.type === "grantChannelConsent") return canGrantChannelConsent(current, event.ch);
  if (event.type === "recordUniversalStop") return canRecordUniversalStop(current);
  if (event.type === "passLeakGuard") return canPassLeakGuard(current);
  if (event.type === "failLeakGuard") return canFailLeakGuard(current);
  if (event.type === "deliverMessage") return canDeliverMessage(current, event.ch, event.senderBrand);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: ChannelTransportState, event: Event): ChannelTransportState {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "setMessageBrand") return canSetMessageBrand(current, event.brand) ? setMessageBrand(current, event.brand) : current;
  if (event.type === "setBlooioEnabled") return canSetBlooioEnabled(current, event.isEnabled) ? setBlooioEnabled(current, event.isEnabled) : current;
  if (event.type === "grantChannelConsent") return canGrantChannelConsent(current, event.ch) ? grantChannelConsent(current, event.ch) : current;
  if (event.type === "recordUniversalStop") return canRecordUniversalStop(current) ? recordUniversalStop(current) : current;
  if (event.type === "passLeakGuard") return canPassLeakGuard(current) ? passLeakGuard(current) : current;
  if (event.type === "failLeakGuard") return canFailLeakGuard(current) ? failLeakGuard(current) : current;
  if (event.type === "deliverMessage") return canDeliverMessage(current, event.ch, event.senderBrand) ? deliverMessage(current, event.ch, event.senderBrand) : current;
  return current;
}

/**
 * Turn an untrusted value into an event, or undefined if it is not one. Use it wherever events enter the program:
 * the proofs assume whole numbers and plain data, and this is what makes that true. The result is a fresh copy
 * with exactly the fields the event has, so nothing the caller keeps can change it afterwards. @throws {never}
 */
//@ skip
export function parseEvent(x: unknown): Event | undefined {
  try {
    if (typeof x !== "object" || x === null || Array.isArray(x)) return undefined;
    const raw = x as Record<string, unknown>;
    const type = Object.hasOwn(raw, "type") ? raw.type : undefined;
    if (type === "setMessageBrand") { const r0 = Object.hasOwn(raw, "brand") ? raw["brand"] : undefined; const p0 = (r0 === "BrandNtwrk" || r0 === "BrandLove" || r0 === "BrandCareer" || r0 === "BrandFriendship") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "setMessageBrand", brand: p0 }; }
    if (type === "setBlooioEnabled") { const r0 = Object.hasOwn(raw, "isEnabled") ? raw["isEnabled"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "setBlooioEnabled", isEnabled: p0 }; }
    if (type === "grantChannelConsent") { const r0 = Object.hasOwn(raw, "ch") ? raw["ch"] : undefined; const p0 = (r0 === "ChannelBlooio" || r0 === "ChannelTwilioRcs" || r0 === "ChannelTwilioSms" || r0 === "ChannelWhatsApp" || r0 === "ChannelTelegram" || r0 === "ChannelMcp" || r0 === "ChannelWebEmail") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "grantChannelConsent", ch: p0 }; }
    if (type === "recordUniversalStop") return { type: "recordUniversalStop" };
    if (type === "passLeakGuard") return { type: "passLeakGuard" };
    if (type === "failLeakGuard") return { type: "failLeakGuard" };
    if (type === "deliverMessage") { const r0 = Object.hasOwn(raw, "ch") ? raw["ch"] : undefined; const p0 = (r0 === "ChannelBlooio" || r0 === "ChannelTwilioRcs" || r0 === "ChannelTwilioSms" || r0 === "ChannelWhatsApp" || r0 === "ChannelTelegram" || r0 === "ChannelMcp" || r0 === "ChannelWebEmail") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "senderBrand") ? raw["senderBrand"] : undefined; const p1 = (r1 === "BrandNtwrk" || r1 === "BrandLove" || r1 === "BrandCareer" || r1 === "BrandFriendship") ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "deliverMessage", ch: p0, senderBrand: p1 }; }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Turn an untrusted value, such as a state loaded from storage, into a state, or undefined if it is not one. It must
 * have exactly the state's shape (no other fields, whole numbers within their declared bounds, sets that hold nothing
 * twice, prototype-free maps) and satisfy every `always` rule. The result is a fresh copy, so nothing the caller
 * keeps can change it afterwards. @throws {never}
 */
//@ skip
export function parseState(x: unknown): ChannelTransportState | undefined {
  try {
    const parse_ChannelTransportState = (v: unknown): ChannelTransportState | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 10) return undefined; const f0_r0 = adapter_field_channelTransport(o0, "blooioEnabled"); const f0_v0 = typeof f0_r0 === "boolean" ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_channelTransport(o0, "consentedChannels"); const f0_v1 = ((v1: unknown): TransportChannel[] | undefined => { if (!Array.isArray(v1)) return undefined; const out1: TransportChannel[] = new Array(v1.length); const seen1 = new Set<TransportChannel>(); for (let i1 = 0; i1 < v1.length; i1++) { const r1 = adapter_field_channelTransport(v1, i1); const item1 = (r1 === "ChannelBlooio" || r1 === "ChannelTwilioRcs" || r1 === "ChannelTwilioSms" || r1 === "ChannelWhatsApp" || r1 === "ChannelTelegram" || r1 === "ChannelMcp" || r1 === "ChannelWebEmail") ? r1 : undefined; if (item1 === undefined) return undefined; if (seen1.has(item1)) return undefined; seen1.add(item1); out1[i1] = item1; } return out1; })(f0_r1); if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_channelTransport(o0, "globalStopped"); const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_channelTransport(o0, "brandFamily"); const f0_v3 = (f0_r3 === "BrandNtwrk" || f0_r3 === "BrandLove" || f0_r3 === "BrandCareer" || f0_r3 === "BrandFriendship") ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_channelTransport(o0, "senderBrand"); const f0_v4 = (f0_r4 === "BrandNtwrk" || f0_r4 === "BrandLove" || f0_r4 === "BrandCareer" || f0_r4 === "BrandFriendship") ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = adapter_field_channelTransport(o0, "leakChecked"); const f0_v5 = typeof f0_r5 === "boolean" ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = adapter_field_channelTransport(o0, "leakPassed"); const f0_v6 = typeof f0_r6 === "boolean" ? f0_r6 : undefined; if (f0_v6 === undefined) return undefined; const f0_r7 = adapter_field_channelTransport(o0, "deliveredCount"); const f0_v7 = typeof f0_r7 === "number" && Number.isSafeInteger(f0_r7) ? f0_r7 + 0 : undefined; if (f0_v7 === undefined) return undefined; const f0_r8 = adapter_field_channelTransport(o0, "deliveredChannel"); const f0_v8 = (f0_r8 === "ChannelBlooio" || f0_r8 === "ChannelTwilioRcs" || f0_r8 === "ChannelTwilioSms" || f0_r8 === "ChannelWhatsApp" || f0_r8 === "ChannelTelegram" || f0_r8 === "ChannelMcp" || f0_r8 === "ChannelWebEmail") ? f0_r8 : undefined; if (f0_v8 === undefined) return undefined; const f0_r9 = adapter_field_channelTransport(o0, "outcome"); const f0_v9 = (f0_r9 === "DeliveryPending" || f0_r9 === "DeliverySent" || f0_r9 === "DeliverySuppressed") ? f0_r9 : undefined; if (f0_v9 === undefined) return undefined; return { blooioEnabled: f0_v0, consentedChannels: f0_v1, globalStopped: f0_v2, brandFamily: f0_v3, senderBrand: f0_v4, leakChecked: f0_v5, leakPassed: f0_v6, deliveredCount: f0_v7, deliveredChannel: f0_v8, outcome: f0_v9 }; };
    const parsed: ChannelTransportState | undefined = parse_ChannelTransportState(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): ChannelTransportState {
  //@ ensures inv(\result)
  return initial;
}

/** Set union keeping elements unique without re-evaluating either operand. */
//@ pure
export function union0_channelTransport(a: TransportChannel[], b: TransportChannel[]): TransportChannel[] {
  return a.concat(b.filter((set_x: TransportChannel) => !a.includes(set_x)));
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_channelTransport(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}

/** Equality by structure, as Quint and the proof compare records, lists, maps and variants (none holds a set). @throws {never} */
export function equal_channelTransport(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!equal_channelTransport(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((k) => Object.hasOwn(b, k) && equal_channelTransport((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
