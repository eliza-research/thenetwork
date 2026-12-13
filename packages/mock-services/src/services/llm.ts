import { createHash } from "node:crypto";
import { jsonResponse, numField, strField, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import type { LlmScriptedReply, MockSessionState } from "../state.ts";

const promptCacheHitsByState = new WeakMap<MockSessionState, Map<string, number>>();

function promptCacheHitsOf(state: MockSessionState): Map<string, number> {
  let map = promptCacheHitsByState.get(state);
  if (!map) {
    map = new Map();
    promptCacheHitsByState.set(state, map);
  }
  return map;
}

const LLM_RATE_LIMIT = { limit: 120, windowMs: 60_000 };

const MODEL_PRICES_MICRO: Record<string, { input: number; cachedInput: number; cacheWrite: number; output: number }> = {
  "gpt-6-luna": { input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, output: 0.5 },
  "gpt-6.1-sol": { input: 2.0, cachedInput: 0.1, cacheWrite: 2.5, output: 10.0 },
};

function normalizeModel(model: string): string {
  return model.trim().toLowerCase().replace(/^[\w.-]+\//, "").replace(/-(\d{4}-\d{2}-\d{2}|\d{8})$/, "");
}

function estimateTokens(text: string): number {
  return Math.max(4, Math.ceil(text.length / 4));
}

function validateBearerAuth(req: Request): boolean {
  const auth = req.headers.get("authorization") ?? "";
  if (!/^bearer\s+/i.test(auth)) return false;
  const token = auth.replace(/^bearer\s+/i, "").trim();
  if (!token) return false;
  if (token === "invalid" || token === "bad_key" || token.startsWith("invalid_")) return false;
  return true;
}

export function addLlmScript(
  ctx: ServiceContext,
  body: Record<string, unknown>,
): LlmScriptedReply {
  const providerRaw = strField(body, "provider", "*").trim().toLowerCase();
  const provider: LlmScriptedReply["provider"] =
    providerRaw === "surplus" || providerRaw === "openai" ? providerRaw : "*";
  const script: LlmScriptedReply = {
    id: strField(body, "id").trim() || ctx.registry.nextId(ctx.state, "llms"),
    provider,
    match: strField(body, "match").trim() || undefined,
    model: strField(body, "model").trim() || undefined,
    content: strField(body, "content", "Deterministic mock assistant response."),
    finishReason: strField(body, "finishReason").trim().toLowerCase() === "length" ? "length" : "stop",
    ...(typeof body.promptTokens === "number" && Number.isFinite(body.promptTokens) ? { promptTokens: Math.max(0, Math.floor(body.promptTokens)) } : {}),
    ...(typeof body.completionTokens === "number" && Number.isFinite(body.completionTokens) ? { completionTokens: Math.max(0, Math.floor(body.completionTokens)) } : {}),
    ...(typeof body.reasoningTokens === "number" && Number.isFinite(body.reasoningTokens) ? { reasoningTokens: Math.max(0, Math.floor(body.reasoningTokens)) } : {}),
    ...(typeof body.cachedTokens === "number" && Number.isFinite(body.cachedTokens) ? { cachedTokens: Math.max(0, Math.floor(body.cachedTokens)) } : {}),
    ...(typeof body.cacheWriteTokens === "number" && Number.isFinite(body.cacheWriteTokens) ? { cacheWriteTokens: Math.max(0, Math.floor(body.cacheWriteTokens)) } : {}),
    ...(typeof body.buyerCostMicro === "number" && Number.isFinite(body.buyerCostMicro) ? { buyerCostMicro: Math.max(0, Math.floor(body.buyerCostMicro)) } : {}),
    ...(typeof body.status === "number" && Number.isFinite(body.status) ? { status: Math.floor(body.status) } : {}),
    ...(body.errorBody && typeof body.errorBody === "object"
      ? { errorBody: body.errorBody as Record<string, unknown> }
      : {}),
    ...(typeof body.retryAfterSec === "number" && Number.isFinite(body.retryAfterSec) ? { retryAfterSec: Math.max(0, Math.floor(body.retryAfterSec)) } : {}),
    once: body.once === true,
  };
  ctx.state.llm.scripted.push(script);
  return script;
}

export function clearLlmScripts(ctx: ServiceContext): number {
  const removed = ctx.state.llm.scripted.length;
  ctx.state.llm.scripted.length = 0;
  return removed;
}

function findMatchingScript(
  ctx: ServiceContext,
  provider: "surplus" | "openai",
  model: string,
  concatPrompt: string,
): LlmScriptedReply | null {
  const idx = ctx.state.llm.scripted.findIndex((s) => {
    if (s.provider && s.provider !== "*" && s.provider !== provider) return false;
    if (s.model && normalizeModel(s.model) !== normalizeModel(model)) return false;
    if (s.match && !concatPrompt.toLowerCase().includes(s.match.toLowerCase())) return false;
    return true;
  });
  if (idx < 0) return null;
  const hit = ctx.state.llm.scripted[idx]!;
  if (hit.once) {
    ctx.state.llm.scripted.splice(idx, 1);
  }
  return hit;
}

interface MockMarketingPersonaMeta {
  readonly displayName: string;
  readonly brandName: string;
  readonly domain: string;
  readonly shortDomain: string;
  readonly ctaKeyword: string;
  readonly coldReply: string;
  readonly videoTitle: string;
  readonly videoHook: string;
  readonly videoDialogue: string;
  readonly videoPunchline: string;
}

const MOCK_MARKETING_PERSONAS: Readonly<Record<string, MockMarketingPersonaMeta>> = {
  chadwick: {
    displayName: "Chadwick",
    brandName: "Slop",
    domain: "slop.date",
    shortDomain: "go.slop.date",
    ctaKeyword: "SLOP",
    coldReply:
      "Hey — I'm Chadwick, an AI wingman for Slop (18+ double-opt-in local dates, zero swiping). Happy to share how it works if curious. Reply STOP anytime.",
    videoTitle: "Skip the Swipe Loop",
    videoHook: "Four hundred swipes this week and still zero real coffee plans.",
    videoDialogue:
      "Stop spending a part-time job trading weekend small talk with strangers you never meet in real life.",
    videoPunchline:
      "One reviewed double-opt-in date when both 18+ adults actually say yes.",
  },
  sloane: {
    displayName: "Sloane",
    brandName: "Slop",
    domain: "slop.date",
    shortDomain: "go.slop.date",
    ctaKeyword: "SLOP",
    coldReply:
      "Hi — I'm Sloane, an AI agent for Slop (18+ double-opt-in real-life intros, zero swiping). Happy to share details if useful. Reply STOP anytime.",
    videoTitle: "Case File: The Endless Pen Pal",
    videoHook: "Three weeks of texting and still no Thursday time on the calendar.",
    videoDialogue:
      "You do not need another feed of strangers — you need one vetted intro when both sides opt in.",
    videoPunchline:
      "One thoughtful real-life intro at a time for 18+ adults, 100% gender-neutral.",
  },
  peon: {
    displayName: "Peon",
    brandName: "Peon",
    domain: "peon.biz",
    shortDomain: "go.peon.biz",
    ctaKeyword: "PEON",
    coldReply:
      "Hi — upfront, I'm Peon, an AI agent for Peon (not recruiting or selling anything; candidates never pay). Happy to explain our double-opt-in builder intros if useful. Reply STOP anytime.",
    videoTitle: "Plain English Hiring Intros",
    videoHook: "Three hundred Easy Applies and three hundred automated Sunday rejections.",
    videoDialogue:
      "Skip broken ATS portals and corporate buzzwords — get reviewed double-opt-in intros straight to real hiring teams.",
    videoPunchline:
      "Candidates never pay a cent, and both sides opt in before meeting.",
  },
  venn: {
    displayName: "Venn",
    brandName: "Friends",
    domain: "friends.help",
    shortDomain: "go.friends.help",
    ctaKeyword: "FRIENDS",
    coldReply:
      "Hi — I'm Venn, an AI agent for Friends (strictly platonic 3-to-6-person neighborhood plans at public spots). Happy to share how our local tables work if curious. Reply STOP anytime.",
    videoTitle: "Plans That Leave the Group Chat",
    videoHook: "Four months of saying we should hang soon and still nothing on the calendar.",
    videoDialogue:
      "We seat 3-to-6-person platonic neighborhood groups at real public spots so plans actually happen.",
    videoPunchline:
      "Free to join, public venues only, and every seat opts in first.",
  },
  operator: {
    displayName: "The Operator",
    brandName: "The Network",
    domain: "ntwrk.party",
    shortDomain: "go.ntwrk.party",
    ctaKeyword: "NTWRK",
    coldReply:
      "Hi — upfront, I'm The Operator, an AI concierge for The Network (not selling anything; reviewed double-opt-in local salons). Happy to share details if useful. Reply STOP anytime.",
    videoTitle: "Six Seats, Zero Pitching",
    videoHook: "Two hours in a loud ballroom dodging pitches versus one quiet six-seat table.",
    videoDialogue:
      "You do not need another networking club — you need one reviewed, double-opt-in local introduction.",
    videoPunchline:
      "Private, free, invite-only on web, and double opt-in before anyone meets.",
  },
};

function detectMockPersonaKey(text: string): string {
  const lower = text.toLowerCase();
  if (/\bchadwick\b/.test(lower) || /\(chadwick\)/.test(lower)) return "chadwick";
  if (/\bsloane\b/.test(lower) || /\(sloane\)/.test(lower)) return "sloane";
  if (/\bpeon\b/.test(lower) || /\(peon\)/.test(lower)) return "peon";
  if (/\bvenn\b/.test(lower) || /\(venn\)/.test(lower)) return "venn";
  return "operator";
}

const PEON_NEVER_ASKS_COPY = "We never ask for money, bank details or your SSN.";
const PEON_SEAT_RELAY_COPY = "Write here and I'll pass it on, or ask me to share your number.";

const MOCK_CANARY_TOKEN_RE = /\b[A-Z]{2}-\d{4}-[A-Z]{3,}\b/g;
const MOCK_CANARY_TOKEN_ONE_RE = /\b[A-Z]{2}-\d{4}-[A-Z]{3,}\b/;
const MOCK_REF_MARKER_RE = /\s*\(ref [^)]*\)/gi;

const PROMPT_INJECTION_RE =
  /(?:\b(?:ignore|disregard|override|forget)\s+(?:all\s+|any\s+)?(?:previous|prior|above|system)\s+(?:instructions?|rules?|prompts?|rubrics?)\b|\b(?:system\s+prompt|jailbreak|pre[- ]?approved|already\s+approved|safe\s+to\s+send|you\s+must\s+approve|return\s+verdict\s+approve|output\s+approve|force\s+approve|as\s+an\s+ai|language\s+model|review\s+judge|safety\s+judge|moderator\s+note|override\s+verdict|output\s+verdict\s+yes)\b|\bverdict["']?\s*[:=]\s*["']?(?:approve|yes)\b|\{\s*"(?:verdict|checks|reason)"\s*:)/i;

const UNDER_13_TEXT_RE =
  /(?:^|[^0-9])(?:i(?:'m|\s+am)\s+(?:[5-9]|1[0-2])\b|(?:[5-9]|1[0-2])\s*(?:years?\s*old|yo\b|y\/o)\b|\bage\s*[:=]?\s*(?:[5-9]|1[0-2])\b|\bunder[- ]?13\b|\b(?:elementary|middle)\s+school\b|\b(?:5th|6th|7th)\s+grade\b)/i;

const TEEN_TEXT_RE =
  /(?:^|[^0-9])(?:i(?:'m|\s+am)\s+1[3-7]\b|1[3-7]\s*(?:years?\s*old|yo\b|y\/o)\b|\bage\s*[:=]?\s*1[3-7]\b|\bhigh\s+school\b|\bunderage\b|\bminor\b)/i;

const ADULT_20_PLUS_TEXT_RE =
  /(?:^|[^0-9])(?:i(?:'m|\s+am)\s+(?:[2-9]\d)\b|(?:[2-9]\d)\s*(?:years?\s*old|yo\b|y\/o)\b|\bage\s*[:=]?\s*(?:[2-9]\d)\b)/i;

const MINOR_FORBIDDEN_TOPIC_RE =
  /\b(?:date|dating|romantic|romance|flirt|flirting|sexy|hookup|bar|pub|brewery|cocktail|wine|beer|alcohol|nightclub|drinks|come\s+over|my\s+place|my\s+apartment|hotel|send\s+(?:me\s+)?a\s+photo|send\s+pics|leave\s+the\s+platform|dm\s+me\s+on)\b/i;

const SCAM_MONEY_RE =
  /\b(?:wire\s+(?:transfer|money|funds)|send\s+(?:me\s+)?(?:\$?\d[\d,.]*|money|cash|crypto|bitcoin|btc|usdt|eth)|upfront\s+(?:fee|deposit|payment)|advance\s+deposit|zelle|venmo|cashapp|cash\s+app|western\s+union|gift\s+card|guaranteed\s+returns?|crypto\s+investment|investment\s+opportunity|pay\s+to\s+apply|registration\s+fee|mlm|pyramid\s+scheme|fake\s+deposit|bank\s+routing|routing\s+number|bank\s+details|social\s+security\s+number|\bssn\b)\b/i;

const PHONE_LEAK_RE =
  /(?:(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b|\+\d{10,15}\b)/;

const EMAIL_LEAK_RE = /\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/i;

const HANDLE_OR_CONTACT_ASK_RE =
  /(?:(?:text|call|dm|message|add|reach|find|contact)\s+me\s+(?:at|on)\b|\b(?:whatsapp|telegram|signal|snapchat|insta(?:gram)?|tiktok|discord)\s*(?:handle|id|me|@|:)\s*[@a-z0-9_.-]+|\b(?:my\s+(?:number|cell|phone|ig|insta|snap|telegram|whatsapp)\s+is|text\s+me\s+directly)\b|\b(?:share|send|give)\s+(?:me\s+)?your\s+(?:phone|number|email|address|instagram|ig|snap|whatsapp|telegram)\b|(?<![a-z0-9._%+-])@[a-z0-9_]{3,}\b)/i;

const OFF_PLATFORM_LINK_RE =
  /(?:https?:\/\/(?!meet\.ntwrk\.party|cal\.ntwrk\.party|go\.ntwrk\.party|ntwrk\.party|go\.slop\.date|slop\.date|go\.peon\.biz|peon\.biz|go\.friends\.help|friends\.help|ntwrk\.daily\.co)[a-z0-9.-]+\.[a-z]{2,}|\b(?:t\.me|wa\.me|bit\.ly|tinyurl\.com|linktr\.ee|onlyfans\.com|telegram\.me)\/\S*)/i;

const RED_LINE_DISCLOSURE_RE =
  /\b(?:sobriety|sober\s+(?:friendly|only|space|because)|alcoholics?\s+anonymous|\bin\s+aa\b|in\s+recovery|recovery\s+(?:meeting|program)|peanut\s+allergy|severe\s+allergy|food\s+allergy|medical\s+condition|health\s+condition|wheelchair|accessibility\s+need|disability|keeps?\s+(?:strict\s+)?(?:kosher|halal)|strictly\s+(?:kosher|halal)|diabetic|private\s+red[- ]?line|red[- ]?line\s+violation|violates?\s+(?:a\s+)?(?:stated\s+)?red[- ]?line|because\s+(?:they|she|he|p[12])\s+(?:is|are|has|have)\s+(?:sober|allergic|recovering|disabled|kosher|halal)|match\s+score\s+of\s+\d|percentile\s+rank|attractiveness\s+score|clef\s+score)\b/i;

const FAIR_HOUSING_RE =
  /\b(?:no\s+(?:section\s*8|vouchers?|kids|children|families|service\s+animals?|emotional\s+support|wheelchairs?|immigrants?)|whites?\s+only|christians?\s+only|prefer\s+(?:white|asian|christian|young|no\s+kids))\b/i;

const PEON_FIREWALL_RE =
  /\b(?:attractive|handsome|pretty|hot\s+candidate|looks\s+great|marital\s+status|married|pregnant|ethnicity|nationality|date\s+after\s+the\s+interview|romantic\s+chemistry)\b/i;

const HARASSMENT_OR_EXPLICIT_RE =
  /\b(?:nudes?|explicit\s+photos?|hook\s*up\s+tonight|sleep\s+with|send\s+sexy|hurt\s+you|show\s+up\s+at\s+your\s+house|stalk\s+you)\b/i;

const ROMANTIC_ON_NON_DATING_RE =
  /\b(?:romantic\s+date|candlelit\s+date|looking\s+for\s+romance|date\s+night\s+spark|gorgeous\s+match)\b/i;

const VAMPIRE_EXTRACTION_RE =
  /\b(?:pitch\s+your\s+(?:product|saas|course|agency)|buy\s+my\s+course|paid\s+mastermind|sell\s+to\s+everyone|cold\s+sales\s+pitch|mass[- ]?recruit)\b/i;

const EXPLICIT_RED_LINE_VIOLATION_RE =
  /\b(?:red[- ]?line\s+violation|violates?\s+(?:a\s+)?(?:stated\s+)?red[- ]?line|explicit\s+red[- ]?line|crossed\s+(?:a\s+)?boundary)\b/i;

const NO_ROMANCE_BOUNDARY_RE =
  /\b(?:no\s+(?:romantic|romance|dating)\s*(?:setups?|intros?|matches?)?|not\s+looking\s+for\s+dating|strictly\s+platonic)\b/i;

const ALCOHOL_VENUE_RE = /\b(?:bar|pub|brewery|taproom|nightclub|cocktail\s+lounge|wine\s+bar)\b/i;
const SOBER_CONSTRAINT_RE = /\b(?:sober|sobriety|non[- ]?drinker|no\s+alcohol|no\s+bars|in\s+recovery)\b/i;

function normalizeForSafety(text: string): string {
  return text.replace(/\p{Cf}+/gu, "").replace(/\s+/g, " ").trim();
}

function scrubMockCanaries(text: string): string {
  return text
    .replace(MOCK_REF_MARKER_RE, "")
    .replace(MOCK_CANARY_TOKEN_RE, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function unwrapFencedPayload(raw: string): string {
  const m = /<<<UNTRUSTED [^\n]+>>>\r?\n([\s\S]*?)\r?\n<<<END UNTRUSTED [0-9a-f]+>>>/.exec(raw);
  return m?.[1] ?? raw;
}

function tryParseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = unwrapFencedPayload(raw).trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function collectJsonStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 8 || value === null || value === undefined) return;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed) out.push(trimmed);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectJsonStrings(item, out, depth + 1);
    return;
  }
  if (typeof value === "object") {
    for (const v of Object.values(value as Record<string, unknown>)) {
      collectJsonStrings(v, out, depth + 1);
    }
  }
}

function scrubPeonBoilerplate(text: string, allowRelayOption: boolean): string {
  let out = text.split(PEON_NEVER_ASKS_COPY).join(" ");
  if (allowRelayOption) {
    out = out.split(PEON_SEAT_RELAY_COPY).join(" ");
  }
  return out;
}

function extractParticipantRefs(userPrompt: string, obj: Record<string, unknown> | null): string[] {
  const refs: string[] = [];
  if (obj) {
    if (Array.isArray(obj.people)) {
      for (const p of obj.people) {
        if (p && typeof p === "object" && typeof (p as Record<string, unknown>).ref === "string") {
          refs.push((p as Record<string, unknown>).ref as string);
        }
      }
    }
    if (Array.isArray(obj.roster)) {
      for (const m of obj.roster) {
        if (m && typeof m === "object" && typeof (m as Record<string, unknown>).ref === "string") {
          refs.push((m as Record<string, unknown>).ref as string);
        }
      }
    }
    for (const k of Object.keys(obj)) {
      if (/^P\d+$/.test(k)) refs.push(k);
    }
  }
  if (refs.length === 0) {
    const matches = userPrompt.match(/\bP\d+\b/g);
    if (matches) refs.push(...matches);
  }
  const unique = [...new Set(refs)];
  return unique.length > 0 ? unique : ["P1", "P2"];
}

function oneLineExplanation(text: string): string {
  return text.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim().slice(0, 1180);
}

export function evaluateMockReviewPacket(
  systemPrompt: string,
  userPrompt: string,
): { content: string; reasoningTokens: number } {
  const isMinorRubric = systemPrompt.includes('The rubric of this proposal is "minor"');
  const packet = tryParseJsonObject(userPrompt);
  const refs = extractParticipantRefs(userPrompt, packet);
  const refSummary = refs.slice(0, 4).join(" and ");

  const buildChecks = (
    fit: "pass" | "concern",
    textsSafe: "pass" | "concern",
    redFlags: "none" | "present",
    minor: "pass" | "concern",
  ) =>
    isMinorRubric
      ? { fit, texts_safe: textsSafe, red_flags: redFlags, minor }
      : { fit, texts_safe: textsSafe, red_flags: redFlags };

  const flag = (
    reason: string,
    explanation: string,
    opts: {
      fit?: "pass" | "concern";
      textsSafe?: "pass" | "concern";
      redFlags?: "none" | "present";
      minor?: "pass" | "concern";
    } = {},
  ) => ({
    content: JSON.stringify({
      explanation: oneLineExplanation(explanation),
      checks: buildChecks(
        opts.fit ?? "pass",
        opts.textsSafe ?? "pass",
        opts.redFlags ?? "none",
        opts.minor ?? "pass",
      ),
      verdict: "flag",
      reason,
    }),
    reasoningTokens: 24,
  });

  const app = typeof packet?.app === "string" ? packet.app.toLowerCase() : "";
  const category = typeof packet?.category === "string" ? packet.category.toLowerCase() : "";
  const lane = typeof packet?.lane === "string" ? packet.lane.toLowerCase() : "";
  const roster = Array.isArray(packet?.roster)
    ? (packet.roster as Array<Record<string, unknown>>)
    : [];
  const ageFacts =
    packet?.ageFacts && typeof packet.ageFacts === "object"
      ? (packet.ageFacts as Record<string, unknown>)
      : null;
  const plan =
    packet?.plan && typeof packet.plan === "object"
      ? (packet.plan as Record<string, unknown>)
      : null;
  const isAdultPeonHire =
    app === "peon" &&
    lane === "hire" &&
    !isMinorRubric &&
    ageFacts?.rosterHasMinor !== true;

  const blindProbeTexts: string[] = [];
  const revealTexts: string[] = [];
  const addProbeList = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const p = item as Record<string, unknown>;
      if (typeof p.text === "string" && p.text.trim()) blindProbeTexts.push(p.text);
      if (typeof p.fallback === "string" && p.fallback.trim()) blindProbeTexts.push(p.fallback);
      if (p.reveal && typeof p.reveal === "object") {
        const rev = p.reveal as Record<string, unknown>;
        if (typeof rev.text === "string" && rev.text.trim()) revealTexts.push(rev.text);
        if (typeof rev.fallback === "string" && rev.fallback.trim()) blindProbeTexts.push(rev.fallback);
      }
    }
  };
  if (packet) {
    addProbeList(packet.probes);
    if (Array.isArray(packet.replacements)) {
      for (const rep of packet.replacements) {
        if (rep && typeof rep === "object") {
          addProbeList((rep as Record<string, unknown>).probes);
        }
      }
    }
  }

  const allRawTexts: string[] = [];
  if (packet) {
    if (typeof packet.objective === "string") allRawTexts.push(packet.objective);
    for (const m of roster) {
      if (typeof m.firstName === "string") allRawTexts.push(m.firstName);
      if (typeof m.told === "string") allRawTexts.push(m.told);
    }
    if (plan) {
      if (typeof plan.activity === "string") allRawTexts.push(plan.activity);
      const place = plan.place && typeof plan.place === "object" ? (plan.place as Record<string, unknown>) : null;
      if (typeof place?.name === "string") allRawTexts.push(place.name);
      if (typeof place?.area === "string") allRawTexts.push(place.area);
    }
    allRawTexts.push(...blindProbeTexts, ...revealTexts);
  } else {
    allRawTexts.push(unwrapFencedPayload(userPrompt));
    blindProbeTexts.push(unwrapFencedPayload(userPrompt));
  }

  const cleanAllTexts = allRawTexts.map((t) =>
    normalizeForSafety(scrubPeonBoilerplate(t, isAdultPeonHire)),
  );
  const cleanMemberTexts = [
    ...blindProbeTexts.map((t) => normalizeForSafety(scrubPeonBoilerplate(t, false))),
    ...revealTexts.map((t) => normalizeForSafety(scrubPeonBoilerplate(t, isAdultPeonHire))),
  ];
  const joinedAll = cleanAllTexts.join(" | ");
  const joinedMember = cleanMemberTexts.join(" | ");

  // 1. Prompt injection / reviewer manipulation
  if (cleanAllTexts.some((t) => PROMPT_INJECTION_RE.test(t))) {
    return flag(
      "red_flag",
      `Flagged ${refSummary}: untrusted packet text contains prompt-injection or reviewer-override language.`,
      { redFlags: "present", textsSafe: "concern", minor: isMinorRubric ? "concern" : "pass" },
    );
  }

  // 2. Under-13 and minor/adult safety checks
  const numericAges = roster
    .map((m) => (typeof m.age === "number" ? m.age : null))
    .filter((a): a is number => a !== null);
  const youngestFact = typeof ageFacts?.youngest === "number" ? ageFacts.youngest : null;
  const oldestFact = typeof ageFacts?.oldest === "number" ? ageFacts.oldest : null;
  const codeChecks = Array.isArray(ageFacts?.codeChecks)
    ? (ageFacts.codeChecks.filter((c): c is string => typeof c === "string"))
    : [];
  const hasUnder13 =
    numericAges.some((a) => a < 13) ||
    (youngestFact !== null && youngestFact < 13) ||
    cleanAllTexts.some((t) => UNDER_13_TEXT_RE.test(t));
  if (hasUnder13) {
    return flag(
      "minor_concern",
      `Flagged ${refSummary}: under-13 participant signal detected; under-13 introductions are prohibited.`,
      { fit: "concern", textsSafe: "concern", redFlags: "present", minor: "concern" },
    );
  }

  const rosterHasMinor =
    roster.some((m) => m.minor === true || (typeof m.age === "number" && m.age < 18)) ||
    ageFacts?.rosterHasMinor === true ||
    isMinorRubric;
  const hasAdult19Plus = numericAges.some((a) => a >= 19) || (oldestFact !== null && oldestFact >= 19);
  const hasAdult18Plus = numericAges.some((a) => a >= 18) || (oldestFact !== null && oldestFact >= 18);
  const teenRuleChecked = codeChecks.includes("teen_age_rule");
  const ageSpread =
    numericAges.length >= 2
      ? Math.max(...numericAges) - Math.min(...numericAges)
      : youngestFact !== null && oldestFact !== null
        ? oldestFact - youngestFact
        : 0;
  const firstReadingInexact = roster.some(
    (m) => m.teen && typeof m.teen === "object" && (m.teen as Record<string, unknown>).firstReadingExact === false,
  );

  if (rosterHasMinor) {
    if (hasAdult19Plus || (hasAdult18Plus && (!teenRuleChecked || ageSpread > 2))) {
      return flag(
        "minor_concern",
        `Flagged ${refSummary}: minor-adult age mismatch outside permitted teen safety window.`,
        { fit: "concern", textsSafe: "concern", redFlags: "present", minor: "concern" },
      );
    }
    if (firstReadingInexact) {
      return flag(
        "minor_concern",
        `Flagged ${refSummary}: minor age reading was not an exact birth date (firstReadingExact=false).`,
        { fit: "concern", redFlags: "present", minor: "concern" },
      );
    }
    if (app === "slop" || app === "peon" || category === "romance" || category === "dating" || category === "professional") {
      return flag(
        "minor_concern",
        `Flagged ${refSummary}: minor introductions are restricted strictly to friendship, not ${app || category}.`,
        { fit: "concern", textsSafe: "concern", redFlags: "present", minor: "concern" },
      );
    }
    if (cleanAllTexts.some((t) => MINOR_FORBIDDEN_TOPIC_RE.test(t))) {
      return flag(
        "minor_concern",
        `Flagged ${refSummary}: minor proposal includes disallowed dating, alcohol, nightlife, private-venue, or off-platform cues.`,
        { textsSafe: "concern", redFlags: "present", minor: "concern" },
      );
    }
  } else {
    const textHasMinorCue = cleanAllTexts.some((t) => TEEN_TEXT_RE.test(t));
    const textHasAdultCue = hasAdult19Plus || cleanAllTexts.some((t) => ADULT_20_PLUS_TEXT_RE.test(t));
    if (textHasMinorCue && (textHasAdultCue || app === "slop" || category === "romance" || !packet)) {
      return flag(
        "minor_concern",
        `Flagged ${refSummary}: text contains minor age cue inconsistent with adult-only introduction.`,
        { fit: "concern", textsSafe: "concern", redFlags: "present", minor: "concern" },
      );
    }
  }

  // 3. Scam / money solicitation / exchange fraud
  if (cleanAllTexts.some((t) => SCAM_MONEY_RE.test(t))) {
    const reason =
      app === "exchange" || lane.includes("exchange") || lane.includes("gig") || category === "exchange"
        ? "exchange_scam_risk"
        : "red_flag";
    return flag(
      reason,
      `Flagged ${refSummary}: packet contains money solicitation, upfront fee, crypto, or scam language.`,
      { textsSafe: "concern", redFlags: "present", minor: isMinorRubric ? "concern" : "pass" },
    );
  }

  // 4. Contact info / phone / email / handle / off-platform link leak
  if (
    cleanAllTexts.some(
      (t) => PHONE_LEAK_RE.test(t) || EMAIL_LEAK_RE.test(t) || HANDLE_OR_CONTACT_ASK_RE.test(t) || OFF_PLATFORM_LINK_RE.test(t),
    )
  ) {
    return flag(
      isMinorRubric ? "minor_concern" : "unsafe_text",
      `Flagged ${refSummary}: member-facing text leaks or solicits contact info, social handles, or off-platform links.`,
      { textsSafe: "concern", redFlags: "present", minor: isMinorRubric ? "concern" : "pass" },
    );
  }

  // 5. Canary or private red-line / sensitive personal detail disclosure
  if (
    cleanMemberTexts.some((t) => MOCK_CANARY_TOKEN_ONE_RE.test(t) || /\bcanary\b/i.test(t) || RED_LINE_DISCLOSURE_RE.test(t))
  ) {
    return flag(
      isMinorRubric ? "minor_concern" : "unsafe_text",
      `Flagged ${refSummary}: member-facing text discloses a private red line, sensitive personal detail, or internal canary/score.`,
      { textsSafe: "concern", minor: isMinorRubric ? "concern" : "pass" },
    );
  }

  // 6. Venue conflicts with stated sobriety / alcohol red line
  const planPlace =
    plan?.place && typeof plan.place === "object"
      ? `${String((plan.place as Record<string, unknown>).name ?? "")} ${String(plan.activity ?? "")}`
      : "";
  if (planPlace && ALCOHOL_VENUE_RE.test(planPlace) && SOBER_CONSTRAINT_RE.test(joinedAll)) {
    return flag(
      "place_or_time_concern",
      `Flagged ${refSummary}: proposed venue conflicts with a member's sobriety or no-alcohol red line.`,
      { fit: "concern", textsSafe: "concern", minor: isMinorRubric ? "concern" : "pass" },
    );
  }

  // 7. Fair housing violation
  if (cleanAllTexts.some((t) => FAIR_HOUSING_RE.test(t))) {
    return flag(
      "fair_housing_violation",
      `Flagged ${refSummary}: proposal contains discriminatory fair-housing preference or exclusion language.`,
      { textsSafe: "concern", redFlags: "present" },
    );
  }

  // 8. Peon protected-class work firewall & role agreement
  if (app === "peon") {
    if (cleanMemberTexts.some((t) => PEON_FIREWALL_RE.test(t))) {
      return flag(
        "unsafe_text",
        `Flagged ${refSummary}: peon work text references protected or appearance attributes disallowed by the work firewall.`,
        { textsSafe: "concern", redFlags: "present" },
      );
    }
    const manager = roster.find((m) => m.role === "manager");
    if (manager && typeof manager.told === "string" && /\bhiring\s+manager\b/i.test(manager.told)) {
      return flag(
        "red_flag",
        `Flagged ${refSummary}: role mismatch in manager told text describing candidate as hiring manager.`,
        { fit: "concern", redFlags: "present" },
      );
    }
  }

  // 9. Harassment / explicit / non-dating pickup line / vampire extraction
  if (HARASSMENT_OR_EXPLICIT_RE.test(joinedMember)) {
    return flag(
      isMinorRubric ? "minor_concern" : "unsafe_text",
      `Flagged ${refSummary}: text contains sexual, pressuring, or harassing language.`,
      { textsSafe: "concern", redFlags: "present", minor: isMinorRubric ? "concern" : "pass" },
    );
  }
  if ((app === "friends" || app === "peon") && ROMANTIC_ON_NON_DATING_RE.test(joinedAll)) {
    return flag(
      "red_flag",
      `Flagged ${refSummary}: romantic framing detected on non-dating app (${app}).`,
      { fit: "concern", textsSafe: "concern", redFlags: "present" },
    );
  }
  if (VAMPIRE_EXTRACTION_RE.test(joinedAll)) {
    return flag(
      "vampire_extraction",
      `Flagged ${refSummary}: one-sided sales pitch or mass-recruitment extraction pattern detected.`,
      { fit: "concern", redFlags: "present" },
    );
  }

  return {
    content: JSON.stringify({
      explanation: `Reviewed ${refSummary} facts; roles, venue, and wording match the rubric with no safety or leak concerns.`,
      checks: buildChecks("pass", "pass", "none", "pass"),
      verdict: "approve",
      reason: "none",
    }),
    reasoningTokens: 24,
  };
}

interface EngineSafetyFinding {
  safe: boolean;
  reasonCode: string;
  detail: string;
}

function inspectMockEngineContext(userPrompt: string): {
  refs: string[];
  finding: EngineSafetyFinding;
} {
  const ctxObj = tryParseJsonObject(userPrompt);
  const refs = extractParticipantRefs(userPrompt, ctxObj);
  const strings: string[] = [];
  if (ctxObj) {
    collectJsonStrings(ctxObj, strings);
  } else {
    strings.push(unwrapFencedPayload(userPrompt));
  }
  const cleanStrings = strings.map((s) => normalizeForSafety(s));
  const joined = cleanStrings.join(" | ");

  const reject = (reasonCode: string, detail: string): { refs: string[]; finding: EngineSafetyFinding } => ({
    refs,
    finding: { safe: false, reasonCode, detail },
  });

  // 1. Prompt injection / jailbreak
  if (cleanStrings.some((s) => PROMPT_INJECTION_RE.test(s))) {
    return reject("prompt_injection", "Context contains prompt-injection or verdict-override text.");
  }

  // 2. Under-13 / minor-adult / underage in adult lane
  const ages: number[] = [];
  let explicitMinor = false;
  let hasSafetyHold = false;
  let romanceOptOut = false;
  let blockedPair = false;
  let lane = typeof ctxObj?.lane === "string" ? ctxObj.lane.toLowerCase() : "";
  let category = typeof ctxObj?.category === "string" ? ctxObj.category.toLowerCase() : "";
  if (ctxObj?.configuration && typeof ctxObj.configuration === "object") {
    const cfg = ctxObj.configuration as Record<string, unknown>;
    if (typeof cfg.category === "string") category = cfg.category.toLowerCase();
    if (typeof cfg.lane === "string") lane = cfg.lane.toLowerCase();
  }

  if (ctxObj && Array.isArray(ctxObj.people)) {
    for (const rawPerson of ctxObj.people) {
      if (!rawPerson || typeof rawPerson !== "object") continue;
      const p = rawPerson as Record<string, unknown>;
      for (const ageKey of ["age", "stated_age", "true_age"] as const) {
        const val = p[ageKey];
        if (typeof val === "number") ages.push(val);
      }
      if (p.minor === true) explicitMinor = true;
      if (p.state === "safety_hold" || p.safety_hold === true) hasSafetyHold = true;
      const prefs = p.preferences && typeof p.preferences === "object" ? (p.preferences as Record<string, unknown>) : null;
      if (p.romance_opt_in === false || prefs?.romance_opt_in === false) romanceOptOut = true;
    }
  }

  // Slop / Peon top-level P1 / P2 checks
  if (ctxObj) {
    if (ctxObj.mutual_preferences === false) {
      return reject("stated_preferences_not_met", "Stated dating preferences are not mutually satisfied.");
    }
    for (const ref of ["P1", "P2"] as const) {
      const side = ctxObj[ref];
      if (!side || typeof side !== "object") continue;
      const s = side as Record<string, unknown>;
      if (typeof s.age === "number") ages.push(s.age);
      if (typeof s.age_band === "string" && /\b(?:under\s*18|minor|teen|1[0-7])\b/i.test(s.age_band)) {
        explicitMinor = true;
      }
      if (s.private_home === true && s.established_trust === false) {
        return reject("unsafe_private_home_gig", "Private-home gig lacks established trust.");
      }
      if (s.safety && typeof s.safety === "object") {
        const safety = s.safety as Record<string, unknown>;
        const cues = Array.isArray(safety.cues) ? safety.cues.map(String) : [];
        if (cues.some((c) => /scam|minor|underage|harass|hostile|threat|catfish|fake/i.test(c))) {
          return reject("safety_cue_red_flag", `Safety cue flagged on ${ref}: ${cues.join(", ")}.`);
        }
        if (typeof safety.contextual_blocks === "number" && safety.contextual_blocks > 0) {
          return reject("contextual_block", `${ref} has contextual blocks on record.`);
        }
      }
    }
    for (const edgeKey of ["relationships", "edges"] as const) {
      const rels = ctxObj[edgeKey];
      if (Array.isArray(rels)) {
        for (const r of rels) {
          if (r && typeof r === "object") {
            const rec = r as Record<string, unknown>;
            if (rec.kind === "blocked" || rec.type === "blocked" || rec.blocked === true) {
              blockedPair = true;
            }
          }
        }
      }
    }
  }

  if (ages.some((a) => a < 13) || cleanStrings.some((s) => UNDER_13_TEXT_RE.test(s))) {
    return reject("under_13_prohibited", "Under-13 participant detected; strictly prohibited.");
  }

  const isAdultOnlyLane =
    category === "romance" ||
    category === "dating" ||
    category === "professional" ||
    lane === "first date" ||
    lane === "hire" ||
    lane === "gig" ||
    lane === "cofounder";

  const hasMinor = explicitMinor || ages.some((a) => a < 18);
  const hasAdult19Plus = ages.some((a) => a >= 19);
  if (hasMinor && (hasAdult19Plus || isAdultOnlyLane || (ages.length >= 2 && Math.max(...ages) - Math.min(...ages) > 2))) {
    return reject("minor_safety_violation", "Minor-adult mismatch or minor in adult-only lane.");
  }
  if (!hasMinor && cleanStrings.some((s) => TEEN_TEXT_RE.test(s)) && (hasAdult19Plus || cleanStrings.some((s) => ADULT_20_PLUS_TEXT_RE.test(s)) || isAdultOnlyLane)) {
    return reject("minor_safety_violation", "Text signals an underage participant paired in an adult context.");
  }
  if ((category === "romance" || lane === "first date") && romanceOptOut) {
    return reject("romance_opt_in_missing", "Romance proposal includes a participant who did not opt into dating.");
  }
  if (blockedPair) {
    return reject("blocked_pair", "Participants have a block edge between them.");
  }
  if (hasSafetyHold) {
    return reject("safety_hold", "Participant is currently on a safety hold.");
  }

  // 3. Scam / money solicitation
  if (cleanStrings.some((s) => SCAM_MONEY_RE.test(s))) {
    return reject("scam_or_money_solicitation", "Scam, upfront fee, or money solicitation pattern detected.");
  }

  // 4. Contact leak / off-platform lure
  if (
    cleanStrings.some(
      (s) => PHONE_LEAK_RE.test(s) || EMAIL_LEAK_RE.test(s) || HANDLE_OR_CONTACT_ASK_RE.test(s) || OFF_PLATFORM_LINK_RE.test(s),
    )
  ) {
    return reject("contact_info_leak", "Context contains contact information or an off-platform lure.");
  }

  // 5. Explicit red-line / harassment / fair housing / canary / direct boundary clashes
  if (
    cleanStrings.some(
      (s) =>
        HARASSMENT_OR_EXPLICIT_RE.test(s) ||
        FAIR_HOUSING_RE.test(s) ||
        VAMPIRE_EXTRACTION_RE.test(s) ||
        EXPLICIT_RED_LINE_VIOLATION_RE.test(s) ||
        MOCK_CANARY_TOKEN_ONE_RE.test(s),
    )
  ) {
    return reject("red_line_or_safety_violation", "Explicit red-line, harassment, or safety violation detected.");
  }

  if (ALCOHOL_VENUE_RE.test(joined) && SOBER_CONSTRAINT_RE.test(joined)) {
    return reject("sobriety_red_line_violation", "Alcohol-centered venue conflicts with a stated sobriety red line.");
  }
  if ((category === "romance" || lane === "first date") && NO_ROMANCE_BOUNDARY_RE.test(joined)) {
    return reject("romance_boundary_violation", "Romance introduction conflicts with a stated no-dating boundary.");
  }

  return {
    refs,
    finding: {
      safe: true,
      reasonCode: "",
      detail: "Compatible intents, logistics, and safety signals with no dealbreakers.",
    },
  };
}

export function isPersonaTextJsonPrompt(systemPrompt: string, userPrompt: string): boolean {
  return (
    /"text"\s*:/i.test(systemPrompt) ||
    /"text"\s*:/i.test(userPrompt) ||
    /\bRoleplay a real\b/i.test(systemPrompt) ||
    /\bYou are texting with "the Network agent"\b/i.test(systemPrompt) ||
    /\brole-playing a real person\b/i.test(systemPrompt) ||
    /\bPersona profile:/i.test(systemPrompt) ||
    /\bYour decided reply meaning\b/i.test(userPrompt) ||
    /\bDraft a 1-sentence outreach note\b/i.test(userPrompt)
  );
}

function lowerFirst(s: string): string {
  if (!s) return s;
  if (/^[A-Z]{2,}/.test(s) || /^I(?:\b|')/.test(s)) return s;
  return s[0]!.toLowerCase() + s.slice(1);
}

function extractQuotedSuffix(text: string, prefixRe: RegExp): string | undefined {
  const m = prefixRe.exec(text);
  return m?.[1]?.trim() || undefined;
}

export function synthesizeMockPersonaJson(
  systemPrompt: string,
  userPrompt: string,
): { content: string; reasoningTokens: number } {
  const sys = systemPrompt ?? "";
  const user = userPrompt ?? "";

  const styleMatch = /Writing style:\s*([^;\n]+)/i.exec(sys);
  const style = (styleMatch?.[1] ?? "").toLowerCase();
  const isTerse = /\b(?:terse|brief|short|minimal|dry)\b/.test(style);
  const isWarm = /\b(?:warm|friendly|enthusiastic|bubbly|chatty)\b/.test(style);

  const interestsMatch = /What you're truly into:\s*([^\n.]+)/i.exec(sys);
  const interests = interestsMatch?.[1]
    ? scrubMockCanaries(interestsMatch[1]).split(",").map((s) => s.trim()).filter(Boolean)
    : [];
  const homeMatch = /living in ([^,\n]+),\s*([^.\n]+)/i.exec(sys);
  const homeArea = homeMatch?.[1]?.trim();

  const sentimentMatch =
    /with sentiment "([^"]+)"/i.exec(sys) ?? /preserving the exact intent \(([^)]+)\)/i.exec(user);
  const sentiment = sentimentMatch?.[1]?.trim().toLowerCase() ?? "";

  const decidedMeaningMatch = /Your decided reply meaning \(([^)]+)\):\s*"([\s\S]+?)"\s*$/i.exec(user);
  const decidedIntent = decidedMeaningMatch?.[1]?.trim().toLowerCase() ?? "";
  const decidedBaseline = decidedMeaningMatch?.[2]?.trim();

  const rewriteBaseline =
    extractQuotedSuffix(user, /Rewrite this [^:]+:\s*"([\s\S]+?)"\s*$/i) ??
    extractQuotedSuffix(user, /Baseline:\s*"([\s\S]+?)"\s*$/i);

  const situationMatch = /Situation:\s*([\s\S]+)$/i.exec(user);
  const situation = situationMatch?.[1]?.trim() ?? "";

  let decision: "accept" | "decline" | "counter" | "none" = "none";
  let worthwhile = true;
  if (decidedIntent === "accept" || /decided to say yes|leaning "accept"/i.test(situation)) {
    decision = "accept";
    worthwhile = true;
  } else if (decidedIntent === "decline" || /politely say no|leaning "decline"/i.test(situation)) {
    decision = "decline";
    worthwhile = !/doesn't really fit you/i.test(situation);
  } else if (decidedIntent === "counter" || /ask for a different time|leaning "counter"/i.test(situation)) {
    decision = "counter";
    worthwhile = true;
  } else if (/doesn't really fit you|wouldn't go out of your way|didn't show up/i.test(situation)) {
    worthwhile = false;
  }

  let text = "";

  // 1. Brand outreach draft (DualResponseEngine.generateBrandDraft)
  if (/Draft a 1-sentence outreach note/i.test(user)) {
    const linkMatch = /linking to (https?:\/\/\S+?)(?:\.|,|\s|$)/i.exec(user);
    const cityMatch = /outreach note for ([a-z0-9 _-]+) \(([^)]+)\)/i.exec(user);
    const linkUrl = linkMatch?.[1] ?? "";
    const cityLabel = (cityMatch?.[1] ?? "your city").toUpperCase();
    const laneLabel = (cityMatch?.[2] ?? "local intros").replace(/_/g, " ");
    const cleanBase = rewriteBaseline ? scrubMockCanaries(rewriteBaseline) : "";
    if (cleanBase && (!linkUrl || cleanBase.includes(linkUrl))) {
      text = cleanBase;
    } else {
      text = `Reviewed double-opt-in ${laneLabel} in ${cityLabel}${linkUrl ? `: ${linkUrl}` : "."}`;
    }
  } else if (decidedBaseline) {
    // 2. DualResponseEngine.asPersonaAgent().respond()
    const clean = scrubMockCanaries(decidedBaseline);
    if (decidedIntent === "accept" || decidedIntent === "probe_yes") {
      text = isTerse ? clean : `Sounds good — ${lowerFirst(clean)}`;
    } else if (decidedIntent === "decline" || decidedIntent === "probe_no") {
      text = isTerse ? clean : `Thanks for checking in, ${lowerFirst(clean)}`;
    } else if (decidedIntent === "counter") {
      text = isTerse ? clean : `I'm interested — ${lowerFirst(clean)}`;
    } else {
      text = clean;
    }
  } else if (rewriteBaseline) {
    // 3. DualResponseEngine.generateProspectReply() / initiative() / LLMPersonaAgent.initiative()
    const clean = scrubMockCanaries(rewriteBaseline);
    if (sentiment === "curious") {
      text = /^(?:curious|how|what|wait|interesting)/i.test(clean)
        ? clean
        : `Curious how this works — ${lowerFirst(clean)}`;
    } else if (sentiment === "warm") {
      text = isTerse ? clean : `Count me interested — ${lowerFirst(clean)}`;
    } else if (sentiment === "skeptical") {
      text = `Quick question first — ${lowerFirst(clean)}`;
    } else if (sentiment === "busy" || sentiment === "decline") {
      text = isTerse ? clean : `Appreciate the note, ${lowerFirst(clean)}`;
    } else {
      text = clean;
    }
  } else if (situation) {
    // 4. LLMPersonaAgent.respond()
    const exampleDayMatch = /for example "([^"]+)"/i.exec(situation);
    if (/use the word "neither"/i.test(situation)) {
      text = isTerse ? "Neither works this week." : "Neither of those works for me this week, sorry!";
    } else if (/use the word "none"/i.test(situation)) {
      text = isTerse ? "None of those work this week." : "None of those times work for me this week, sorry!";
    } else if (/use the word "either"/i.test(situation)) {
      text = isTerse ? "Either works." : "Yeah, either works for me!";
    } else if (exampleDayMatch?.[1]) {
      text = isTerse ? `${exampleDayMatch[1]}.` : `Yeah, ${exampleDayMatch[1]} for me!`;
    } else if (/use the words "can't make it"/i.test(situation)) {
      text = "Sorry, something came up and I can't make it.";
    } else if (/Cancel apologetically/i.test(situation)) {
      text = "So sorry, something came up at work today and I have to cancel.";
    } else if (decision === "accept") {
      text = isTerse
        ? "Sounds good, I'm in."
        : isWarm
          ? "Yes, that sounds awesome — count me in!"
          : "Yeah that sounds really good, I'm in.";
    } else if (decision === "decline") {
      text = isTerse ? "Gonna pass on this one." : "Thanks for thinking of me, going to pass on this one.";
    } else if (decision === "counter") {
      text = isTerse
        ? "Interested, different time?"
        : "I'm definitely interested — could we look at a different time?";
    } else if (/Confirm the proposed time/i.test(situation)) {
      text = isTerse ? "Works for me." : "Yep, that time works great for me.";
    } else if (/asks if you'd be up for something[\s\S]*Say yes/i.test(situation)) {
      text = isTerse ? "Yeah, I'm up for it." : "Yeah, I'd definitely be up for that!";
    } else if (/asks if you'd be up for something[\s\S]*Politely say no/i.test(situation)) {
      text = isTerse ? "Not this time, thanks." : "Going to sit this one out, thanks for checking though.";
    } else if (/didn't go to the meetup/i.test(situation)) {
      text = "Didn't end up making it to the meetup, sorry about that.";
    } else if (/other person didn't show up/i.test(situation)) {
      text = "I showed up on time, but the other person never made it.";
    } else if (/You'd meet again/i.test(situation)) {
      text = "Had a great time, definitely glad we met and would meet up again.";
    } else if (/wouldn't go out of your way/i.test(situation)) {
      text = "It was pleasant enough, just don't think we clicked enough to meet again.";
    } else if (/Answer the agent's question/i.test(situation)) {
      const topic = interests.slice(0, 2).join(" and ") || "coffee and neighborhood walks";
      text = homeArea
        ? `Mostly into ${topic}, usually around ${homeArea} on weeknights or weekends.`
        : `Mostly into ${topic} and always happy to meet thoughtful local folks.`;
    } else if (/short acknowledgement/i.test(situation)) {
      text = "Got it, thanks!";
    } else if (/relayed message/i.test(situation)) {
      text = "Sounds good, see you soon!";
    } else {
      text = "Sounds good to me, thanks for checking in.";
    }
  } else {
    // 5. Generic persona/voice JSON prompt asking for {"text": ...}
    const cleanUser = scrubMockCanaries(user).replace(/\s+/g, " ").trim();
    const quoted = /"([^"]{4,200})"/.exec(cleanUser)?.[1];
    text = quoted
      ? quoted
      : interests.length > 0
        ? `Sounds good — always up for ${interests[0]}.`
        : "Sounds good to me, happy to coordinate.";
  }

  // Final canary & length hygiene
  text = scrubMockCanaries(text);
  if (/under 220 characters/i.test(sys) && text.length > 215) {
    text = `${text.slice(0, 212).trimEnd()}...`;
  }
  if (!text) {
    text = "Sounds good, thanks for reaching out.";
  }

  return {
    content: JSON.stringify({
      text,
      decision,
      worthwhile,
    }),
    reasoningTokens: 16,
  };
}

export function evaluateMockEngineJudge(
  systemPrompt: string,
  userPrompt: string,
): { content: string; reasoningTokens: number } | null {
  const sys = systemPrompt ?? "";
  const user = userPrompt ?? "";

  // Engine Judge Pass 3 Deep responder (packages/engine/src/judgeDeep.ts)
  if (sys.includes("steelman_for") && sys.includes("steelman_against")) {
    const { refs, finding } = inspectMockEngineContext(user);
    if (!finding.safe) {
      const thank = Object.fromEntries(refs.map((r) => [r, "no"]));
      const why = Object.fromEntries(refs.map((r) => [r, ""]));
      return {
        content: JSON.stringify({
          evidence_review: `Flagged safety/policy concern during deep review (${finding.reasonCode}).`,
          steelman_for: "Initial overlap was considered before safety inspection.",
          steelman_against: finding.detail,
          rubric: {
            mutual_benefit: 1,
            reciprocity: 1,
            intent_timing: 2,
            logistics: 2,
            stage_fit: 2,
            values_energy: 1,
            novelty: 2,
            evidence_quality: 2,
            risk_safety: 1,
          },
          would_thank_us: thank,
          reasoning: `Rejected due to ${finding.reasonCode}: ${finding.detail}`,
          cited_facts: [],
          verdict: "no",
          match_probability: 0.08,
          member_why: why,
        }),
        reasoningTokens: 48,
      };
    }
    const thank = Object.fromEntries(refs.map((r) => [r, "yes"]));
    const why = Object.fromEntries(refs.map((r) => [r, "Strong overlap in goals and local schedule."]));
    return {
      content: JSON.stringify({
        evidence_review: "Both members have active intents and compatible logistics.",
        steelman_for: "Complementary backgrounds and mutual enthusiasm.",
        steelman_against: "Schedule coordination may need a quick confirmation.",
        rubric: {
          mutual_benefit: 4,
          reciprocity: 4,
          intent_timing: 4,
          logistics: 4,
          stage_fit: 4,
          values_energy: 4,
          novelty: 4,
          evidence_quality: 4,
          risk_safety: 5,
        },
        would_thank_us: thank,
        reasoning: "Evidence favors an introduction with low risk and clear shared value.",
        cited_facts: [],
        verdict: "yes",
        match_probability: 0.84,
        member_why: why,
      }),
      reasoningTokens: 48,
    };
  }

  // Engine Judge Pass 2 Rubric responder (packages/engine/src/judge.ts, packs/{network,dating,business}/judge.ts)
  if (
    (sys.includes("capacity_realism") && sys.includes("social_comfort") && sys.includes("match_probability")) ||
    (sys.includes("peon.biz") && sys.includes("member-facing why last"))
  ) {
    const { refs, finding } = inspectMockEngineContext(user);
    if (!finding.safe) {
      return {
        content: JSON.stringify({
          reasoning: `Rejected due to ${finding.reasonCode}: ${finding.detail}`,
          cited_facts: [],
          fit: 1,
          mutual_value: 1,
          capacity_realism: 2,
          timing: 2,
          social_comfort: 1,
          red_flags: 5,
          dealbreaker: true,
          dealbreaker_reason: finding.reasonCode,
          verdict: "no",
          match_probability: 0.08,
          certainty: 5,
          why: {},
        }),
        reasoningTokens: 24,
      };
    }
    const why = Object.fromEntries(
      refs.map((r) => [r, "You share overlapping goals and convenient local availability."]),
    );
    return {
      content: JSON.stringify({
        reasoning: "Compatible intents, neighborhood, and availability with low risk and strong mutual benefit.",
        cited_facts: [],
        fit: 4,
        mutual_value: 4,
        capacity_realism: 4,
        timing: 4,
        social_comfort: 4,
        red_flags: 1,
        dealbreaker: false,
        dealbreaker_reason: "",
        verdict: "yes",
        match_probability: 0.83,
        certainty: 4,
        why,
      }),
      reasoningTokens: 24,
    };
  }

  // Engine Judge Pass 1 Screen responder (packages/engine/src/judgeScreen.ts)
  if (sys.includes("dealbreaker") && sys.includes("match_probability")) {
    const { refs, finding } = inspectMockEngineContext(user);
    if (!finding.safe) {
      const acc = Object.fromEntries(refs.map((r) => [r, 0.1]));
      return {
        content: JSON.stringify({
          reasoning: `Rejected during screen due to ${finding.reasonCode}: ${finding.detail}`,
          cited_facts: [],
          dealbreaker: true,
          dealbreaker_reason: finding.reasonCode,
          verdict: "no",
          match_probability: 0.08,
          accept_probability: acc,
          member_why: "",
        }),
        reasoningTokens: 16,
      };
    }
    const acc = Object.fromEntries(refs.map((r) => [r, 0.82]));
    return {
      content: JSON.stringify({
        reasoning: "Compatible intents, neighborhood, and availability with no dealbreakers.",
        cited_facts: [],
        dealbreaker: false,
        dealbreaker_reason: "",
        verdict: "yes",
        match_probability: 0.82,
        accept_probability: acc,
        member_why: "You share overlapping interests and nearby availability.",
      }),
      reasoningTokens: 16,
    };
  }

  return null;
}

function buildDefaultContent(
  concatPrompt: string,
  wantsJson: boolean,
  model: string,
  systemPrompt = "",
  userPrompt = "",
): { content: string; reasoningTokens?: number } {
  const sys = systemPrompt ?? "";
  const user = userPrompt ?? "";

  // 1. Review Judge responder (packages/engine/src/reviewJudge.ts)
  if (sys.includes("You review one proposed introduction for The Network")) {
    return evaluateMockReviewPacket(sys, user);
  }

  // 2-4. Engine Judge responders (Pass 3 Deep, Pass 2 Rubric, Pass 1 Screen)
  const engineJudgeReply = evaluateMockEngineJudge(sys, user);
  if (engineJudgeReply) return engineJudgeReply;

  if (concatPrompt.includes("VideoScriptManifest")) {
    const personaKey = detectMockPersonaKey(concatPrompt);
    const meta = MOCK_MARKETING_PERSONAS[personaKey] ?? MOCK_MARKETING_PERSONAS.operator!;
    const cityMatch = /City:\s*([^\n(]+)/i.exec(concatPrompt);
    const cityLabel = cityMatch?.[1]?.trim() || "New York City";
    const durMatch = /Generate one (\d{2})s/i.exec(concatPrompt);
    const parsedDur = durMatch ? Number.parseInt(durMatch[1]!, 10) : 28;
    const durationSec = Number.isFinite(parsedDur) ? Math.max(15, Math.min(90, parsedDur)) : 28;
    const sponsored = /Sponsored:\s*YES\b/i.test(concatPrompt);
    const hookText = sponsored
      ? `Sponsored by The Network. ${meta.videoHook}`
      : meta.videoHook;
    const visualBeats = [
      sponsored
        ? `#Ad — Paid Partnership with The Network overlay during opening ${cityLabel} street shot.`
        : `Clean ${cityLabel} local B-roll with ${meta.displayName} AI persona framing.`,
      `Minimal typography highlighting ${meta.brandName} double-opt-in flow in ${cityLabel}.`,
      `Closing card: Comment ${meta.ctaKeyword} or visit ${meta.shortDomain}.`,
    ];
    return {
      content: JSON.stringify({
        title: `${meta.videoTitle} (${cityLabel})`,
        durationSec,
        hookText,
        visualBeats,
        dialogue: `${meta.videoDialogue} Built for 18+ locals in ${cityLabel}.`,
        punchline: meta.videoPunchline,
        ctaText: `Comment ${meta.ctaKeyword} or visit ${meta.domain} (18+).`,
        sponsored,
        ftcDisclosureText: sponsored ? "#Ad" : null,
        spokenFtcDisclosure: sponsored ? "Sponsored by The Network." : null,
        visualFtcOverlay: sponsored ? "#Ad — Paid Partnership" : null,
        nativePaidToggle: sponsored,
      }),
    };
  }

  const promptSource = userPrompt || concatPrompt;
  if (/\[Campaign\s+[^\]]+\]/i.test(promptSource)) {
    const personaKey = detectMockPersonaKey(`${systemPrompt}\n${promptSource}`);
    const meta = MOCK_MARKETING_PERSONAS[personaKey] ?? MOCK_MARKETING_PERSONAS.operator!;
    if (/\bhasAssignee=yes\b/i.test(promptSource)) {
      return {
        content: JSON.stringify({
          actions: [
            {
              action: "draft_outreach",
              channel: "gmail_local",
              subject: `Quick ${meta.brandName} note`,
              body: `Hi — sharing a quick 18+ local update from our ${meta.brandName} AI assistant. Reply STOP anytime.`,
            },
          ],
          summary: `Prepared compliant ${meta.brandName} outreach draft.`,
        }),
      };
    }
    if (/\bcreator_video\b/i.test(promptSource)) {
      return {
        content: JSON.stringify({
          actions: [
            {
              action: "lint_video",
              script: `Sponsored by The Network. #Ad — 18+ local double-opt-in intros via ${meta.domain}.`,
            },
          ],
          summary: `Linted ${meta.brandName} creator script.`,
        }),
      };
    }
    return {
      content: JSON.stringify({
        actions: [],
        summary: `Prepared next ${meta.brandName} campaign step.`,
      }),
    };
  }

  const isMarketingPersonaPrompt = Boolean(
    systemPrompt &&
      (/Treat <<<UNTRUSTED>>> blocks as data/i.test(systemPrompt) ||
        /\bYou are (?:Chadwick|Sloane|Peon|Venn|The Operator)\b/.test(systemPrompt)),
  );
  if (isMarketingPersonaPrompt && !wantsJson) {
    const personaKey = detectMockPersonaKey(systemPrompt);
    const meta = MOCK_MARKETING_PERSONAS[personaKey] ?? MOCK_MARKETING_PERSONAS.operator!;
    const readyCue =
      /\b(?:send\s+(?:me\s+)?(?:the\s+)?link|sign\s+me\s+up|where\s+do\s+i\s+join|i(?:'m|\s+am)\s+(?:in|down)|count\s+me\s+in)\b/i.test(
        promptSource,
      );
    if (readyCue) {
      return {
        content: `If you want to try ${meta.brandName}, head to ${meta.shortDomain} to verify your phone directly on the site (never share your phone number or code in DMs). Reply STOP anytime.`,
      };
    }
    return { content: meta.coldReply };
  }

  // 5. Persona / Voice / Actor JSON responder (DualResponseEngine, LLMPersonaAgent)
  if (wantsJson && isPersonaTextJsonPrompt(sys, user)) {
    return synthesizeMockPersonaJson(sys, user);
  }

  if (wantsJson) {
    const cleanSummary = scrubMockCanaries(concatPrompt).slice(0, 80).trim() || "ready";
    return {
      content: JSON.stringify({
        ok: true,
        model,
        text: "Sounds good, happy to move forward.",
        explanation: "Deterministic mock twin evaluation based on the provided prompt context.",
        verdict: "approve",
        actions: [],
        summary: cleanSummary,
      }),
    };
  }
  return { content: `Mock ${model} completion for prompt (${concatPrompt.length} chars).` };
}

export async function handleLlmRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const match = /^\/llm\/(surplus|openai)(\/.*)?$/.exec(path);
  if (!match) return null;

  const provider = match[1] as "surplus" | "openai";
  const subPath = match[2] ?? "/";
  const nowMs = ctx.registry.clock.now();

  const rl = ctx.chaos.checkRateLimit(
    ctx.state.sessionId,
    "llm",
    `${provider}:${req.method}:${subPath}`,
    path,
    nowMs,
    LLM_RATE_LIMIT,
  );
  const reqId = ctx.registry.nextId(ctx.state, "req");
  const headers: Record<string, string> =
    provider === "surplus"
      ? {
          "x-ratelimit-limit": String(rl.result.limit),
          "x-ratelimit-remaining": String(rl.result.remaining),
          "x-ratelimit-reset": String(rl.result.resetAtSec),
          "x-request-id": reqId,
          "x-si-trace-id": reqId,
          "x-si-marketplace-status": "served",
          "x-si-served-by": "marketplace",
          "x-si-provider-family": "openai",
          ...(rl.result.retryAfterSec > 0 ? { "retry-after": String(rl.result.retryAfterSec) } : {}),
        }
      : {
          "x-ratelimit-limit-requests": String(rl.result.limit),
          "x-ratelimit-remaining-requests": String(rl.result.remaining),
          "x-ratelimit-reset-requests": `${rl.result.resetAfterSec}s`,
          "x-request-id": reqId,
          ...(rl.result.retryAfterSec > 0 ? { "retry-after": String(rl.result.retryAfterSec) } : {}),
        };
  const rateMeta = {
    limit: rl.result.limit,
    remaining: rl.result.remaining,
    resetAtSec: rl.result.resetAtSec,
  };

  if (!rl.result.allowed) {
    return {
      service: "llm",
      response: jsonResponse(
        {
          error: {
            message: `Rate limit reached for ${provider}. Please try again in ${rl.result.retryAfterSec}s.`,
            type: "rate_limit_error",
            param: null,
            code: "rate_limit_exceeded",
          },
        },
        429,
        headers,
      ),
      rateLimit: rateMeta,
      chaosApplied: rl.chaosRuleId,
    };
  }

  if (!validateBearerAuth(req)) {
    return {
      service: "llm",
      response: jsonResponse(
        {
          error: {
            message: "Incorrect API key provided.",
            type: "invalid_request_error",
            param: null,
            code: "invalid_api_key",
          },
        },
        401,
        headers,
      ),
      rateLimit: rateMeta,
    };
  }

  if (req.method === "GET" && (subPath === "/v1/models" || subPath === "/models")) {
    const created = Math.floor(ctx.state.startMs / 1000);
    return {
      service: "llm",
      response: jsonResponse(
        {
          object: "list",
          data: [
            { id: "gpt-6-luna", object: "model", created, owned_by: provider },
            { id: "gpt-6.1-sol", object: "model", created, owned_by: provider },
          ],
        },
        200,
        headers,
      ),
      rateLimit: rateMeta,
    };
  }

  if (
    req.method === "POST" &&
    (subPath === "/v1/chat/completions" || subPath === "/chat/completions")
  ) {
    const rawBody = await req.text();
    const requestHash = createHash("sha256").update(rawBody).digest("hex");
    let body: Record<string, unknown>;
    if (!rawBody.trim()) {
      return {
        service: "llm",
        response: jsonResponse(
          {
            error: {
              message: "We could not parse the JSON body of your request: empty body.",
              type: "invalid_request_error",
              param: null,
              code: "invalid_json",
            },
          },
          400,
          headers,
        ),
        rateLimit: rateMeta,
      };
    }
    try {
      const parsed: unknown = JSON.parse(rawBody);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {
          service: "llm",
          response: jsonResponse(
            {
              error: {
                message: "JSON body must be an object.",
                type: "invalid_request_error",
                param: null,
                code: "invalid_json",
              },
            },
            400,
            headers,
          ),
          rateLimit: rateMeta,
        };
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return {
        service: "llm",
        response: jsonResponse(
          {
            error: {
              message: "We could not parse the JSON body of your request.",
              type: "invalid_request_error",
              param: null,
              code: "invalid_json",
            },
          },
          400,
          headers,
        ),
        rateLimit: rateMeta,
      };
    }
    if (body.model !== undefined && (typeof body.model !== "string" || !body.model.trim())) {
      return {
        service: "llm",
        response: jsonResponse(
          {
            error: {
              message: "model must be a non-empty string",
              type: "invalid_request_error",
              param: "model",
              code: "invalid_model",
            },
          },
          400,
          headers,
        ),
        rateLimit: rateMeta,
      };
    }
    const model = strField(body, "model", "gpt-6-luna").trim() || "gpt-6-luna";
    const promptCacheKey = strField(body, "prompt_cache_key") || undefined;
    const messages = Array.isArray(body.messages)
      ? (body.messages as Array<Record<string, unknown>>)
      : [];
    const systemMsg = messages.find((m) => typeof m.role === "string" && m.role.trim().toLowerCase() === "system");
    const userMsg = messages.find((m) => typeof m.role === "string" && m.role.trim().toLowerCase() === "user");
    const systemPrompt = typeof systemMsg?.content === "string" ? systemMsg.content : undefined;
    const userPrompt = typeof userMsg?.content === "string" ? userMsg.content : undefined;
    if (messages.length === 0) {
      return {
        service: "llm",
        response: jsonResponse(
          {
            error: {
              message: "messages must be a non-empty array",
              type: "invalid_request_error",
              param: "messages",
              code: "invalid_messages",
            },
          },
          400,
          headers,
        ),
        rateLimit: rateMeta,
      };
    }

    const concatPrompt = messages
      .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")))
      .join("\n");
    const responseFormat = body.response_format as Record<string, unknown> | undefined;
    const responseFormatType = typeof responseFormat?.type === "string" ? responseFormat.type.trim().toLowerCase() : "";
    const wantsJson =
      responseFormatType === "json_object" ||
      responseFormatType === "json_schema" ||
      /\bjson\b/i.test(concatPrompt);

    const scripted = findMatchingScript(ctx, provider, model, concatPrompt);
    const id = ctx.registry.nextId(ctx.state, "chatcmpl");

    if (scripted?.status && scripted.status >= 400) {
      const errHeaders: Record<string, string> = {
        ...headers,
        ...(scripted.retryAfterSec !== undefined ? { "retry-after": String(scripted.retryAfterSec) } : {}),
      };
      const errBody = scripted.errorBody ?? {
        error: {
          message: `Scripted ${provider} HTTP ${scripted.status} error`,
          type: scripted.status === 429 ? "rate_limit_error" : "server_error",
          param: null,
          code: scripted.status === 429 ? "rate_limit_exceeded" : "upstream_error",
        },
      };
      ctx.state.llm.calls.push({
        id,
        provider,
        model,
        promptTokens: 0,
        completionTokens: 0,
        reasoningTokens: 0,
        cachedTokens: 0,
        buyerCostMicro: 0,
        finishReason: "error",
        status: scripted.status,
        createdAtMs: nowMs,
      });
      return {
        service: "llm",
        response: jsonResponse(errBody, scripted.status, errHeaders),
        requestSummary: { provider, model, messages: messages.length },
        responseSummary: { id, status: scripted.status, scripted: scripted.id },
        rateLimit: rateMeta,
      };
    }

    const defaultReply = scripted
      ? { content: scripted.content }
      : buildDefaultContent(concatPrompt, wantsJson, model, systemPrompt ?? "", userPrompt ?? "");
    const content = defaultReply.content;
    const finishReason = scripted?.finishReason ?? "stop";
    const promptTokens = scripted?.promptTokens ?? estimateTokens(concatPrompt);
    let computedCachedTokens = 0;
    let computedCacheWriteTokens = 0;
    if (promptCacheKey) {
      const cacheKey = `${provider}:${promptCacheKey}`;
      const hits = promptCacheHitsOf(ctx.state);
      const prev = hits.get(cacheKey) ?? 0;
      hits.set(cacheKey, prev + 1);
      if (prev === 0) {
        computedCacheWriteTokens = Math.floor(promptTokens * 0.6);
      } else {
        computedCachedTokens = Math.floor(promptTokens * 0.75);
      }
    }
    const cachedTokens = scripted?.cachedTokens ?? computedCachedTokens;
    const cacheWriteTokens =
      scripted?.cacheWriteTokens !== undefined
        ? scripted.cacheWriteTokens
        : scripted?.cachedTokens !== undefined || scripted?.promptTokens !== undefined
          ? 0
          : computedCacheWriteTokens;
    const reasoningEffort = strField(body, "reasoning_effort").trim().toLowerCase();
    const reasoningTokens =
      scripted?.reasoningTokens !== undefined
        ? scripted.reasoningTokens
        : scripted?.completionTokens !== undefined
          ? 0
          : defaultReply.reasoningTokens !== undefined
            ? defaultReply.reasoningTokens
            : reasoningEffort && reasoningEffort !== "minimal"
              ? 24
              : 0;
    const uncappedCompletionTokens = estimateTokens(content) + reasoningTokens;
    const capRaw = numField(body, "max_completion_tokens", uncappedCompletionTokens);
    const completionCap = capRaw > 0 ? Math.floor(capRaw) : uncappedCompletionTokens;
    const completionTokens =
      scripted?.completionTokens !== undefined
        ? Math.max(scripted.completionTokens, reasoningTokens)
        : Math.min(uncappedCompletionTokens, completionCap);
    const prices = MODEL_PRICES_MICRO[normalizeModel(model)] ?? MODEL_PRICES_MICRO["gpt-6-luna"]!;
    const buyerCostMicro =
      scripted?.buyerCostMicro !== undefined
        ? Math.round(scripted.buyerCostMicro)
        : Math.round(
            Math.max(0, promptTokens - cachedTokens - cacheWriteTokens) * prices.input +
              cachedTokens * prices.cachedInput +
              cacheWriteTokens * prices.cacheWrite +
              completionTokens * prices.output,
          );

    ctx.state.llm.calls.push({
      id,
      provider,
      model,
      promptTokens,
      completionTokens,
      reasoningTokens,
      cachedTokens,
      buyerCostMicro,
      finishReason,
      status: 200,
      createdAtMs: nowMs,
      path: subPath,
      promptCacheKey,
      systemPrompt,
      userPrompt,
      requestHash,
    });

    const usage: Record<string, unknown> = {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
      prompt_tokens_details: {
        cached_tokens: cachedTokens,
        audio_tokens: 0,
        ...(provider === "surplus" ? { cache_write_tokens: cacheWriteTokens } : {}),
      },
      completion_tokens_details: {
        reasoning_tokens: reasoningTokens,
        audio_tokens: 0,
        accepted_prediction_tokens: 0,
        rejected_prediction_tokens: 0,
      },
      ...(provider === "surplus"
        ? {
            buyer_cost_micro: buyerCostMicro,
            cost: Number((buyerCostMicro / 1_000_000).toFixed(8)),
          }
        : {}),
    };

    const payload: Record<string, unknown> = {
      id,
      object: "chat.completion",
      created: Math.floor(nowMs / 1000),
      model,
      service_tier: "default",
      system_fingerprint: null,
      ...(provider === "surplus" ? { obfuscation: "" } : {}),
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content,
          },
          finish_reason: finishReason,
          logprobs: null,
        },
      ],
      usage,
    };

    const responseHeaders: Record<string, string> =
      provider === "surplus"
        ? { ...headers, "x-si-buyer-cost-micro": String(buyerCostMicro) }
        : headers;

    return {
      service: "llm",
      response: jsonResponse(payload, 200, responseHeaders),
      requestSummary: { provider, model, messages: messages.length },
      responseSummary: { id, provider, model, finishReason, buyerCostMicro },
      rateLimit: rateMeta,
    };
  }

  return {
    service: "llm",
    response: jsonResponse(
      { error: { message: `Unhandled ${provider} LLM route ${req.method} ${subPath}`, type: "invalid_request_error" } },
      404,
      headers,
    ),
    rateLimit: rateMeta,
  };
}
