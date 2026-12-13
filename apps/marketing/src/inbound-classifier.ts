import { parseOptOut, parseReply } from "../../../packages/core/src/replies.ts";
import {
  detectUnderageText,
  matchSocialObjection,
  type SocialObjectionKey,
} from "./constants.ts";
import { foldedRefusalVariants, hasButYesOverride, isGlobalOptOutText } from "./policy.ts";

export type InboundChannel =
  | "email"
  | "gmail_local"
  | "work_email"
  | "social"
  | "dating"
  | "sms"
  | "imessage"
  | "voice";

export type InboundClassificationKind =
  | "underage"
  | "hard_bounce"
  | "soft_bounce"
  | "ooo"
  | "hostile_report"
  | "hard_stop"
  | "soft_decline"
  | "objection"
  | "positive"
  | "neutral";

export type InboundHostileOutcome = "reported" | "unmatched" | "stopped";

export interface InboundMessageInput {
  readonly channel: InboundChannel;
  readonly subject?: string | null;
  readonly text?: string | null;
  readonly from?: string | null;
  readonly eventType?: string | null;
  readonly bounceType?: string | null;
  readonly dsnCode?: string | null;
  readonly bouncedRecipient?: string | null;
  readonly headers?: Readonly<Record<string, string | undefined>> | null;
  readonly stripQuoted?: boolean;
}

export interface InboundClassification {
  readonly kind: InboundClassificationKind;
  readonly objectionKey: SocialObjectionKey | null;
  readonly hostileOutcome: InboundHostileOutcome | null;
  readonly isMinor: boolean;
  readonly isHardBounce: boolean;
  readonly isSoftBounce: boolean;
  readonly isOoo: boolean;
  readonly isHardStop: boolean;
  readonly isSoftDecline: boolean;
  readonly isRefusalDecline: boolean;
  readonly isBareNo: boolean;
  readonly isObjection: boolean;
  readonly isPositive: boolean;
  readonly isReadyToJoin: boolean;
  readonly isHostileReport: boolean;
  readonly cleanedText: string;
  readonly reason: string;
}

const BOUNCE_SENDER_RE = /\b(mailer-daemon|postmaster|mail delivery subsystem)\b/i;
const STRONG_HARD_BOUNCE_TEXT_RE =
  /\b(address not found|undeliverable|undelivered mail returned to sender|delivery status notification\s*\(failure\)|mail delivery failed|55[0-4][\s-]+5\.\d+\.\d+|user unknown|recipient(?: address)? rejected|message not delivered|mailbox unavailable|no such user|permanent failure|unrouteable address)\b/i;
const CONTEXT_HARD_BOUNCE_TEXT_RE = /\b(55[0-4]\b|5\.\d+\.\d+|does not exist)\b/i;
const STRONG_SOFT_BOUNCE_TEXT_RE =
  /\b(delivery incomplete|delivery status notification\s*\(delay\)|mailbox full|over mail(?:box)? quota|temporarily deferred|temporary (?:delivery\s+)?failure|45[0-2][\s-]+4\.\d+\.\d+|greylisted|transient bounce|soft bounce)\b/i;
const CONTEXT_SOFT_BOUNCE_TEXT_RE =
  /\b(mailbox (?:is|temporarily)\s+full|over quota|try again later|rate limit exceeded|45[0-2]\b|4\.\d+\.\d+)\b/i;
const DSN_FRAMING_RE =
  /\b(delivery status notification|delivery incomplete|undelivered mail|undeliverable|mail delivery (?:failed|subsystem)|returned mail|failure notice|diagnostic-code:|remote server returned|final-recipient:)\b/i;
const EMAIL_BOUNCE_CHANNELS = new Set<InboundChannel>(["email", "gmail_local", "work_email"]);
const EXPLICIT_REPLY_EVENTS = new Set([
  "email.replied",
  "reply",
  "replied",
  "message.replied",
  "inbound.reply",
]);

const OOO_SUBJECT_RE =
  /^\s*(?:auto(?:matic)?[\s-]*reply|out\s+of\s+(?:the\s+)?office|ooo\b|away\s+from\s+(?:the\s+)?office|vacation\s+(?:reply|auto[\s-]*responder)|on\s+(?:pto|vacation|leave))/i;
const OOO_TEXT_RE =
  /\b(?:i\s*(?:'m|am)\s+(?:currently\s+)?(?:out\s+of\s+(?:the\s+)?office|away\s+from\s+(?:the\s+)?office|away\s+from\s+my\s+desk|on\s+(?:pto|vacation|parental\s+leave|maternity\s+leave|paternity\s+leave|sabbatical)|traveling\s+with\s+limited)|automatic\s+reply|auto[\s-]*reply\s*:|limited\s+access\s+to\s+email|will\s+(?:respond|reply|return)\s+(?:when\s+i\s+return|upon\s+my\s+return|on\s+\w+)|thank\s+you\s+for\s+your\s+(?:email|message)[.!]\s*i\s*(?:'m|am)\s+(?:currently\s+)?(?:out|away)|out\s+of\s+office\s+until)\b/i;

const HARD_STOP_PHRASE_RE =
  /\b(unsubscribe|leave\s+me\s+alone|do\s+not\s+(?:contact|email|message|text)|don'?t\s+(?:contact|email|message|text)|stop\s+(?:messaging|emailing|contacting|texting)|remove\s+me|take\s+me\s+off|opt[\s-]*out)\b/i;

const SOFT_DECLINE_RE =
  /\b(?:not\s+interested|no,?\s+thanks?(?!\s+(?:needed|necessary))|no,?\s+thank\s+you|not\s+a\s+(?:good\s+)?fit|wrong\s+(?:person|contact))\b/i;
const BARE_NO_RE =
  /^(?:no|nope|nah)(?:[\s,.!-]+not\s+(?:now|right\s+now|today|yet))?[\s.!]*$/i;
const INTERROGATIVE_START_RE =
  /^(?:am|is|are|was|were|do|does|did|can|could|will|would|shall|should|may|might|have|has|had)(?:n't|'s|'re|'ve|'ll|'d)?\b|^(?:who|what|why|how|when|where|which|whose|whom)\b/i;

const POSITIVE_INTENT_RE =
  /\b(?:sounds\s+(?:great|good|interesting|awesome|cool|fun)|let'?s\s+(?:chat|talk|connect|do\s+it|meet)|love\s+to|happy\s+to|count\s+me\s+in|send\s+(?:me\s+)?(?:the\s+)?(?:link|details|invite)|sign\s+me\s+up|open\s+to\s+(?:chatting|hearing|connecting|meeting)|yes\b|i(?:'m|\s+am)\s+(?:in|down|interested)|can\s+we\s+talk|tell\s+me\s+more)\b/i;
const READY_TO_JOIN_RE =
  /\b(?:send\s+(?:me\s+)?(?:the\s+)?link|sign\s+me\s+up|where\s+do\s+i\s+join|count\s+me\s+in|i(?:'m|\s+am)\s+(?:in|down)|ready\s+to\s+join|let'?s\s+do\s+it)\b/i;

const SKEPTICAL_OBJECTION_KEYS = new Set<SocialObjectionKey>([
  "are_you_ai",
  "is_this_spam_or_scam",
  "privacy_data",
  "is_it_free",
  "how_does_it_work",
]);

export function stripQuotedInboundText(rawText: string): string {
  let cleaned = rawText.replace(/\r\n?/g, "\n");
  cleaned = cleaned.replace(/\bOn\s+(?:(?!\n\s*\n)[\s\S]){3,320}?\bwrote:[\s\S]*$/i, "");
  cleaned = cleaned.replace(
    /(?:^|\n)\s*-{2,}\s*(?:Original Message|Forwarded message)\s*-{2,}[\s\S]*$/i,
    "",
  );
  cleaned = cleaned.replace(
    /(?:^|\n)\s*_{8,}\s*\n\s*From:\s+[^\n]+\n\s*(?:Sent|Date):\s+[^\n]+[\s\S]*$/i,
    "",
  );
  cleaned = cleaned.replace(
    /\n\s*From:\s+[^\n]+\n\s*(?:Sent|Date):\s+[^\n]+\n\s*To:\s+[^\n]+(?:\n\s*Cc:\s+[^\n]+)?\n\s*Subject:\s+[^\n]+[\s\S]*$/i,
    "",
  );
  cleaned = cleaned.replace(
    /(?:^|\n|\s)-{3,}\s*(?:Sent\s+by\b|Unsubscribe\b|Reply\s+STOP\b|Powered\s+by\b)[\s\S]*$/i,
    "",
  );
  cleaned = cleaned.replace(/(?:^|\n)--\s*\n[\s\S]*$/, "");
  cleaned = cleaned
    .split("\n")
    .filter((line) => !/^\s*>/.test(line))
    .join("\n");
  cleaned = cleaned.replace(/Sent\s+by\s+[^\n.]{1,80}?\bAI\s+assistant\b[^\n.]*\.?/gi, "");
  cleaned = cleaned.replace(/Unsubscribe\s+instantly:\s*\S+(?:\s+or\s+reply\s+stop\.?)?/gi, "");
  cleaned = cleaned.replace(/Reply\s+STOP\s+at\s+any\s+time(?:\s+or\s+unsubscribe:\s*\S+)?\.?/gi, "");
  cleaned = cleaned.replace(/Reply\s+STOP\s+to\s+opt\s+out\.?/gi, "");
  return cleaned.replace(/\s+/g, " ").trim();
}

function normalizedHeaders(
  headers: Readonly<Record<string, string | undefined>> | null | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  for (const [k, v] of Object.entries(headers)) {
    if (typeof v === "string" && v.trim()) {
      out[k.trim().toLowerCase()] = v.trim().toLowerCase();
    }
  }
  return out;
}

export function isOutOfOfficeMessage(input: {
  subject?: string | null;
  text?: string | null;
  eventType?: string | null;
  headers?: Readonly<Record<string, string | undefined>> | null;
}): boolean {
  const evt = (input.eventType ?? "").trim().toLowerCase();
  if (evt === "email.ooo" || evt === "ooo" || evt === "auto_reply" || evt === "out_of_office") {
    return true;
  }
  const hdrs = normalizedHeaders(input.headers);
  const autoSubmitted = hdrs["auto-submitted"];
  if (autoSubmitted && autoSubmitted !== "no") return true;
  const precedence = hdrs["precedence"];
  if (precedence && /\b(auto_reply|autoreply|vacation)\b/.test(precedence)) return true;
  if (hdrs["x-autoreply"] === "yes" || hdrs["x-autorespond"] === "yes") return true;

  const subject = (input.subject ?? "").trim();
  if (subject && OOO_SUBJECT_RE.test(subject)) return true;
  const text = (input.text ?? "").trim();
  if (text && OOO_TEXT_RE.test(text)) return true;
  return false;
}

export function isSoftDeclineText(text: string): boolean {
  if (!text.trim()) return false;
  // Run the sentence logic on folded variants so look-alike spellings
  // ("nоt interested", "n o thanks") decline the same as plain text. The
  // "but ... yes" override vetoes across variants (see hasButYesOverride).
  const variants = foldedRefusalVariants(text);
  if (hasButYesOverride(variants)) return false;
  return variants.some((variant) => isSoftDeclineVariant(variant));
}

function isSoftDeclineVariant(text: string): boolean {
  const normalized = text.replace(/\u2019/g, "'").trim();
  if (!normalized) return false;
  if (/\bbut\b[^.!?]*\byes\b/i.test(normalized)) return false;
  for (const sentence of normalized.split(/(?<=[.!?])\s+/)) {
    if (!sentence.includes("?")) {
      if (SOFT_DECLINE_RE.test(sentence)) return true;
      continue;
    }
    for (const match of sentence.matchAll(new RegExp(SOFT_DECLINE_RE.source, "gi"))) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      const clauseStart =
        Math.max(
          sentence.lastIndexOf(",", start),
          sentence.lastIndexOf(";", start),
          sentence.lastIndexOf(":", start),
          sentence.lastIndexOf("\u2014", start),
          sentence.lastIndexOf("\u2013", start),
        ) + 1;
      const clauseRaw = sentence.slice(clauseStart, end);
      const clause = clauseRaw.trim();
      const refusalStartsClause =
        start === clauseStart + (clauseRaw.length - clauseRaw.trimStart().length);
      const rest = sentence.slice(end);
      const boundary = rest.search(/[,;:\u2014\u2013]/);
      const question = rest.indexOf("?");
      if (
        (refusalStartsClause || !INTERROGATIVE_START_RE.test(clause)) &&
        boundary !== -1 &&
        (question === -1 || boundary < question)
      ) {
        return true;
      }
    }
  }
  return false;
}

export function isBareNoText(text: string): boolean {
  return foldedRefusalVariants(stripQuotedInboundText(text)).some((variant) =>
    BARE_NO_RE.test(variant.trim()),
  );
}

function makeClassification(
  kind: InboundClassificationKind,
  cleanedText: string,
  reason: string,
  overrides: Partial<InboundClassification> = {},
): InboundClassification {
  return {
    kind,
    objectionKey: null,
    hostileOutcome: null,
    isMinor: kind === "underage",
    isHardBounce: kind === "hard_bounce",
    isSoftBounce: kind === "soft_bounce",
    isOoo: kind === "ooo",
    isHardStop: kind === "hard_stop",
    isSoftDecline: kind === "soft_decline",
    isRefusalDecline: false,
    isBareNo: false,
    isObjection: kind === "objection",
    isPositive: kind === "positive",
    isReadyToJoin: false,
    isHostileReport: kind === "hostile_report",
    cleanedText,
    reason,
    ...overrides,
  };
}

export function classifyInboundMessage(input: InboundMessageInput): InboundClassification {
  const subject = (input.subject ?? "").trim();
  const rawText = (input.text ?? "").trim();
  const shouldStrip =
    input.stripQuoted ??
    (input.channel === "email" ||
      input.channel === "gmail_local" ||
      input.channel === "work_email");
  const cleanedText = shouldStrip ? stripQuotedInboundText(rawText) : rawText;
  const combinedText = [subject, cleanedText].filter(Boolean).join("\n");
  const combinedRaw = [subject, rawText].filter(Boolean).join("\n");
  const fromLower = (input.from ?? "").trim().toLowerCase();
  const eventType = (input.eventType ?? "").trim().toLowerCase();
  const bounceType = (input.bounceType ?? "").trim().toLowerCase();
  const dsnCode = (input.dsnCode ?? "").trim();

  if (combinedText && detectUnderageText(combinedText).isMinor) {
    return makeClassification("underage", cleanedText, "underage_disclosure");
  }

  const isBounceSender = BOUNCE_SENDER_RE.test(fromLower);
  const isSoftBounceType =
    bounceType === "soft" ||
    bounceType === "transient" ||
    bounceType === "temporary" ||
    bounceType === "deferred" ||
    bounceType.includes("soft_bounce") ||
    bounceType.includes("softbounce");
  const isHardBounceType =
    bounceType === "hard" ||
    bounceType === "permanent" ||
    bounceType.includes("hard_bounce") ||
    bounceType.includes("hardbounce") ||
    bounceType === "suppressed";
  const isStructuredSoftBounce =
    eventType.includes("soft_bounce") ||
    eventType.includes("soft-bounce") ||
    eventType === "email.soft_bounced" ||
    eventType === "email.delivery_delayed" ||
    eventType.includes("delivery_delayed") ||
    eventType.includes("deferred") ||
    eventType.includes("temp_fail") ||
    isSoftBounceType ||
    /^4\.\d+\.\d+$/.test(dsnCode);
  const isStructuredBounceContext =
    isStructuredSoftBounce ||
    isHardBounceType ||
    eventType.includes("bounce") ||
    eventType.includes("dropped") ||
    eventType.includes("invalid_email") ||
    /^5\.\d+\.\d+$/.test(dsnCode) ||
    Boolean(input.bouncedRecipient);
  const bounceScanText =
    isBounceSender || isStructuredBounceContext ? combinedRaw : combinedText;
  const allowTextBounceInference =
    isBounceSender ||
    isStructuredBounceContext ||
    (EMAIL_BOUNCE_CHANNELS.has(input.channel) && !EXPLICIT_REPLY_EVENTS.has(eventType));
  const hasDsnContext =
    isBounceSender || isStructuredBounceContext || DSN_FRAMING_RE.test(bounceScanText);
  const hasHardBounceText =
    allowTextBounceInference &&
    (STRONG_HARD_BOUNCE_TEXT_RE.test(bounceScanText) ||
      (hasDsnContext && CONTEXT_HARD_BOUNCE_TEXT_RE.test(bounceScanText)));
  const hasSoftBounceText =
    allowTextBounceInference &&
    (STRONG_SOFT_BOUNCE_TEXT_RE.test(bounceScanText) ||
      (hasDsnContext && CONTEXT_SOFT_BOUNCE_TEXT_RE.test(bounceScanText)));

  const isExplicitHardBounce = isHardBounceType || /^5\.\d+\.\d+$/.test(dsnCode);
  const isSoftBounceEvent =
    isStructuredSoftBounce || (!isExplicitHardBounce && hasSoftBounceText && !hasHardBounceText);

  const isHardBounceEvent =
    (!isSoftBounceEvent &&
      (eventType.includes("bounce") ||
        eventType.includes("dropped") ||
        eventType.includes("invalid_email") ||
        isHardBounceType ||
        /^5\.\d+\.\d+$/.test(dsnCode))) ||
    Boolean(input.bouncedRecipient && !isSoftBounceEvent);

  if (isSoftBounceEvent) {
    return makeClassification("soft_bounce", cleanedText, "soft_bounce");
  }
  if (isHardBounceEvent || hasHardBounceText || (isBounceSender && !hasSoftBounceText)) {
    return makeClassification("hard_bounce", cleanedText, "hard_bounce");
  }

  if (
    isOutOfOfficeMessage({
      subject,
      text: cleanedText || rawText,
      eventType,
      headers: input.headers,
    })
  ) {
    return makeClassification("ooo", cleanedText, "out_of_office");
  }

  const isSpamComplaintEvent =
    eventType.includes("complain") || eventType === "spam_complaint";
  if (isSpamComplaintEvent) {
    return makeClassification("hard_stop", cleanedText, "spam_complaint", {
      isHostileReport: true,
      hostileOutcome: "reported",
    });
  }

  if (
    eventType === "reported" ||
    eventType === "spam_report" ||
    eventType === "account.spam_reported" ||
    eventType === "shadowban" ||
    eventType === "account_shadowbanned" ||
    eventType === "restriction" ||
    eventType === "account_restricted"
  ) {
    return makeClassification("hostile_report", cleanedText, eventType, {
      hostileOutcome: "reported",
      isHostileReport: true,
    });
  }
  if (
    eventType === "unmatched" ||
    eventType === "invitation_withdrawn" ||
    eventType === "invitation.declined" ||
    eventType === "connection.declined" ||
    eventType === "blocked"
  ) {
    return makeClassification("hostile_report", cleanedText, eventType, {
      hostileOutcome: "unmatched",
      isHostileReport: true,
    });
  }

  const isExplicitStopEvent =
    eventType.includes("unsubscribe") ||
    eventType.includes("opt_out") ||
    eventType === "stop";
  const parsedOptOut = cleanedText ? parseOptOut(cleanedText) : { match: "none" as const };
  const isHardStop =
    isExplicitStopEvent ||
    parsedOptOut.match !== "none" ||
    (cleanedText.length > 0 && isGlobalOptOutText(cleanedText)) ||
    (subject.length > 0 && isGlobalOptOutText(subject)) ||
    foldedRefusalVariants(cleanedText).some((variant) => HARD_STOP_PHRASE_RE.test(variant)) ||
    (subject.length > 0 &&
      foldedRefusalVariants(subject).some((variant) => HARD_STOP_PHRASE_RE.test(variant)));
  if (isHardStop) {
    return makeClassification("hard_stop", cleanedText, "hard_stop_opt_out");
  }

  const bareNo = cleanedText.length > 0 && isBareNoText(cleanedText);
  const refusalDecline = cleanedText.length > 0 && isSoftDeclineText(cleanedText);
  if (refusalDecline || bareNo) {
    return makeClassification("soft_decline", cleanedText, refusalDecline ? "soft_decline_refusal" : "soft_decline_bare_no", {
      isRefusalDecline: refusalDecline,
      isBareNo: bareNo,
    });
  }

  const objection = cleanedText ? matchSocialObjection(cleanedText) : null;
  const isStrictSkeptical =
    objection === "are_you_ai" ||
    objection === "is_this_spam_or_scam" ||
    objection === "privacy_data" ||
    objection === "is_it_free";
  if (isStrictSkeptical) {
    return makeClassification("objection", cleanedText, `objection_${objection}`, {
      objectionKey: objection,
    });
  }

  const readyToJoin =
    objection === "ready_to_join" || READY_TO_JOIN_RE.test(cleanedText);
  const parsedReply = cleanedText ? parseReply(cleanedText) : null;
  if (
    readyToJoin ||
    parsedReply?.answer === "yes" ||
    POSITIVE_INTENT_RE.test(cleanedText)
  ) {
    return makeClassification("positive", cleanedText, readyToJoin ? "ready_to_join" : "positive_reply", {
      objectionKey: readyToJoin ? "ready_to_join" : null,
      isReadyToJoin: readyToJoin,
    });
  }

  if (objection && SKEPTICAL_OBJECTION_KEYS.has(objection)) {
    return makeClassification("objection", cleanedText, `objection_${objection}`, {
      objectionKey: objection,
    });
  }

  return makeClassification("neutral", cleanedText, "neutral_reply");
}
