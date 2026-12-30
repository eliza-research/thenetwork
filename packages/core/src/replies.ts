import { coordinatedStopClause, matchesSpokenAppDomain, refusalStopsLine, sharedLineStopStatementStops, stopWordAllowsCourtesy, textRefusalStops, type StopConjunct } from "./generated/carrierConsent.ts";
import { participationWithdrawalReading } from "./generated/probeReply.ts";
import { isDomainId, toAppId } from "./types.ts";

// Member reply understanding (audit 2026-10-08 network-consent-2, plugin-prototypes-12).
// Deterministic, no model. One shared parser for "did the member say yes?" and "does the member
// want us to stop texting?", so the Network, the simulator's stub Network and the Blooio keyword
// handler read member text the same way.
//
// parseReply reads a free-text answer to a yes/no question ("up for X on Thursday?"):
//  - negation-aware: "absolutely not", "not sure", "i'm not in", "don't think so", "ok no",
//    "yeah no" are not yes;
//  - hedges are "unsure" ("maybe", "probably", "idk", "who is it?"), so the caller asks again;
//  - "yes but not Thursday" is a yes with a time constraint; "sure, but only with a woman" is a
//    conditional yes, which is "unsure" (leaning yes): the member must confirm the condition;
//  - a later sentence that contradicts the first ("Sounds fun. I can't though.") is "unsure",
//    a reversal ("Yes. Actually no.", "sure... no") takes the last word;
//  - "Not this week" / "can't tonight" with nothing else is a no;
//  - emoji (👍 ✅ 👎 🤔) count only when the text has no words that decide;
//  - basic Spanish (sí, claro, dale, no gracias, no puedo, tal vez, pero no el jueves).
// Anything it cannot read confidently is "unsure". Consent code must treat only "yes" as yes.
//
// parseOptOut reads "please stop texting me", "unsubscribe", "para", "no más mensajes" etc.
// Exact carrier keywords are "exact"; free-text opt-outs are "likely" (the caller honors them
// and sends one confirmation, per the TCPA "reasonable means" rule).

export type ReplyAnswer = "yes" | "no" | "unsure";

export interface ReplyConstraint {
  /** "time": a day/time restriction ("not thursday", "after 7"). "condition": anything else ("only with women"). */
  kind: "time" | "condition";
  /** The folded fragment, for logs and for asking the member to confirm. */
  text: string;
}

export interface ParsedReply {
  answer: ReplyAnswer;
  /** Restrictions the member put on the answer. A "yes" can carry time constraints only. */
  constraints: ReplyConstraint[];
  /** The member asked for another day or time ("next week instead?", "otro día"). */
  counter: boolean;
  /** For "unsure": which way the text leans, when it does ("sure, but only if X" leans yes). */
  leaning?: "yes" | "no";
  /** Short code for logs and tests: why this answer. Never contains member text. */
  reason: string;
}

// ------------------------------------------------------------------------------------ normalize

const YES_EMOJI = /[👍👌✅🙌💯🔥🥳🎉🤙✔😍🤩🙋]|❤|♥/u;
const NO_EMOJI = /[👎❌🙅🚫⛔✋]/u;
const UNSURE_EMOJI = /[🤔🤷😬😐🫤]/u;

export function normalizeReplyText(s: string): string {
  return s
    .normalize("NFKC")
    .replace(/[‘’ʼ`´]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\p{Cf}/gu, "")
    .toLowerCase()
    .normalize("NFD").replace(/\p{Mn}/gu, "").normalize("NFC") // "sí" → "si", "quizás" → "quizas"
    .replace(/\b(can|won|don|didn|doesn|isn|wouldn|couldn|shouldn|aren|wasn|ain)t\b/g, "$1't") // "cant" → "can't"
    .replace(/\bim\b/g, "i'm")
    .replace(/([a-z])\1{2,}/g, "$1") // "yesss" → "yes", "nooo" → "no"
    .replace(/[…]/g, "...");
}

const normalize = normalizeReplyText;

export const SPANISH_MONTHS: Readonly<Record<string, number>> = {
  enero: 1, ene: 1,
  febrero: 2, feb: 2,
  marzo: 3, mar: 3,
  abril: 4, abr: 4,
  mayo: 5,
  junio: 6, jun: 6,
  julio: 7, jul: 7,
  agosto: 8, ago: 8,
  septiembre: 9, setiembre: 9, sep: 9, sept: 9,
  octubre: 10, oct: 10,
  noviembre: 11, nov: 11,
  diciembre: 12, dic: 12,
};

export const REPLY_LEXICON = {
  spanishPositive: [
    "si claro", "claro que si", "por supuesto que si", "claro", "dale", "vale", "orale",
    "por supuesto", "de acuerdo", "me apunto", "cuenta conmigo", "me encantaria", "con gusto",
    "perfecto", "genial", "listo", "excelente", "encantado", "encantada", "hecho",
  ],
  spanishNegative: [
    "no gracias", "para nada", "de ninguna manera", "ni loco", "ni loca", "ni hablar",
    "mejor no", "no puedo", "no me interesa", "no quiero", "no voy", "no creo",
    "imposible", "paso", "esta vez no", "no podre", "no podria",
  ],
  spanishHedge: [
    "tal vez", "talvez", "quizas", "quiza", "a lo mejor", "no se", "puede ser",
    "depende", "lo pienso", "dejame ver", "dejame pensar", "ya veremos", "no estoy seguro", "no estoy segura",
  ],
  spanishCounter: [
    "otro dia", "otra fecha", "otra hora", "mas adelante", "la proxima", "otra vez",
    "la semana que viene", "la proxima semana",
  ],
  slangPositive: [
    "bet", "down", "i'm down", "im down", "i am down", "so down", "totally down",
    "fs", "for sure", "fosho", "ofc", "yessir", "lessgo", "lesgo", "lfg",
    "say less", "aight", "i'm game", "im game", "i'm in", "im in",
  ],
  slangNegative: [
    "nah", "nope", "naw", "i'm good", "im good", "pass", "hard pass", "i'm out", "im out",
  ],
  formalPositive: [
    "i would be delighted", "i'd be delighted", "would be delighted", "delighted to", "delighted",
    "certainly", "indeed", "by all means", "i accept", "absolutely", "of course",
    "i would be happy to", "i'd be happy to", "i would be glad to", "i'd be glad to",
    "that sounds wonderful", "sounds wonderful", "splendid", "gladly", "with pleasure",
    "yes sir", "yes ma'am", "yes maam",
  ],
  formalNegative: [
    "i'm afraid not", "i am afraid not", "afraid not", "regrettably",
    "i shall have to decline", "shall have to decline", "i must decline", "must decline",
    "i have to decline", "have to decline", "i'll have to decline", "i will have to decline",
    "i cannot attend", "cannot attend", "unable to attend", "i will not be able to",
    "i won't be able to", "unfortunately not", "sadly not", "i must pass", "i shall pass",
  ],
  doubleNegativeHedge: [
    "not not interested", "not not down", "not not in", "not not up for it",
    "wouldn't say no", "would not say no", "i wouldn't say no", "i would not say no",
    "not opposed", "not against it",
  ],
  positive: [
    "yes please", "yes", "yeah", "yea", "yah", "ya", "ye", "yep", "yup", "aye",
    "sure", "sure thing", "surely", "ok", "okay", "okie", "okey", "alright", "all right",
    "i'm in", "i am in", "count me in", "sign me up", "i'm down", "i am down", "so down", "totally down", "i'm there", "we're there",
    "i'm game", "absolutely", "definitely", "def", "for sure", "fs", "fosho", "of course", "ofc",
    "totally", "100%", "love to", "i'd love", "i would love", "would love", "love that",
    "i'd like that", "i would like that", "sounds good", "sounds great", "sounds fun",
    "sounds lovely", "sounds perfect", "sounds wonderful", "that works", "works for me",
    "say less", "let's do it", "let's go", "lfg", "lessgo", "yessir", "aight", "bet",
    "happy to", "glad to", "can do", "i can", "i will", "i'll be there", "looking forward",
    "go for it", "go ahead", "please do", "do it", "agreed", "intro me",
    "i would be delighted", "i'd be delighted", "would be delighted", "delighted",
    "certainly", "indeed", "by all means", "i accept", "splendid", "gladly", "with pleasure",
    "si", "si claro", "claro que si", "claro", "dale", "vale", "orale", "por supuesto",
    "de acuerdo", "me apunto", "cuenta conmigo", "me encantaria", "con gusto", "perfecto", "genial", "listo",
  ],
  negative: [
    "no thanks", "no thank you", "no ty", "no gracias", "no way", "hard pass", "pass",
    "i'll pass", "i will pass", "i'd pass", "gonna pass", "going to pass", "i pass",
    "count me out", "i'm out", "not interested", "no interest", "not for me", "not my thing",
    "not my scene", "not really", "rather not", "i'd rather not", "prefer not", "don't think so",
    "don't want to", "do not want", "not feeling it", "not up for", "not in the mood",
    "no can do", "i can't", "can't", "cannot", "won't", "will not", "i guess not", "not gonna make it", "not going to make it", "not in a million years",
    "doesn't work", "does not work", "i'm busy", "too busy", "i'm swamped", "booked up",
    "not available", "not free", "unavailable", "unable", "i decline", "decline",
    "probably not", "prob not", "likely not", "doubt it", "nope", "nah", "naw", "nay",
    "i'm good", "all good, thanks", "i'm all set", "all set",
    "i'm afraid not", "afraid not", "regrettably", "i shall have to decline", "i must decline",
    "i have to decline", "i cannot attend", "unable to attend", "unfortunately not", "sadly not",
    "para nada", "de ninguna manera", "ni loco", "ni loca", "ni hablar", "mejor no",
    "no puedo", "no me interesa", "no quiero", "no voy", "no creo", "imposible", "paso",
  ],
  hedge: [
    "not sure", "not certain", "unsure", "uncertain", "maybe", "perhaps", "possibly",
    "might", "probably", "prob", "potentially", "idk", "i don't know", "don't know", "dunno",
    "let me check", "let me see", "let me think", "get back to you", "depends", "it depends",
    "we'll see", "tbd", "kinda", "kind of", "sort of", "hmm",
    "tal vez", "talvez", "quizas", "quiza", "a lo mejor", "no se", "puede ser", "depende",
    "lo pienso", "dejame ver", "dejame pensar", "ya veremos", "no estoy seguro", "no estoy segura",
  ],
  counter: [
    "different day", "different time", "another day", "another time", "some other day",
    "some other time", "other day", "next week instead", "instead", "reschedule", "rain check",
    "raincheck", "later in the week", "otro dia", "otra fecha", "otra hora", "mas adelante", "la proxima",
  ],
} as const;

const WITHDRAWAL_WORDS = String.raw`\b(?:deal\s+me\s+out|go\s+ahead\s+without\s+me|(?:i'?ll|i will|i have to|i need to|i've got to|i gotta|i must|(?:i'm|i am) (?:going to|gonna)) (?:have to )?(?:sit (?:this|that|it)(?: one)? out|bow out))\b`;
const WITHDRAWAL_MENTION = new RegExp(WITHDRAWAL_WORDS);
const DIRECT_WITHDRAWAL = new RegExp(
  String.raw`^(?:(?:yes|yeah|sure|ok|okay|actually|sorry|thanks|thank you|please|but)[\s,.!;:]+)*` +
  WITHDRAWAL_WORDS + String.raw`(?:[\s,.!;:]+(?:please|thanks|thank you|sorry))*[.!]*$`,
);
const DIRECT_WITHDRAWAL_PHRASE = new RegExp(
  String.raw`^(?:(?:actually|sorry|thanks|thank you|please|but)[\s,.!;:]+)*` +
  String.raw`\b(?:never\s?mind|nvm|forget\s+it|not\s+anymore|leave\s+me\s+out|drop\s+me\s+out|i(?:'m|\s+am)\s+done|take\s+me\s+off|(?:i(?:'m|\s+am)\s+)?withdrawing\s+from\s+this)\b` +
  String.raw`(?:[\s,.!;:]+(?:please|thanks|thank you|sorry))*[.!]*$`,
);
export const directWithdrawalPhrase = (text: string): boolean => DIRECT_WITHDRAWAL_PHRASE.test(normalize(text ?? "").trim());
const WITHDRAWAL_QUOTE = /"[^"]*(?:"|$)|(?<![\p{L}\p{N}])'(?:[^']|'(?=[\p{L}\p{N}]))*(?:'(?![\p{L}\p{N}])|$)/gu;
const SHORT_REFUSAL = /^(?:(?:sorry|thanks|thank you)[\s,]+)*(?:(?:(?:i'm|i am)\s+)?afraid\s+not|not\s+a\s+chance|no\s+chance|that would(?:n't| not) work(?: for me)?|let'?s not do (?:that|this|it))(?:[\s,]+(?:thanks|thank you|sorry))*[.!]*$/;
const SHORT_REFUSAL_CLAUSES = /[.!?,;\n]/;
const OFFER_AGREEMENT = /\b(?:(?:i'm|i am) (?:totally|so|definitely|all|fully) in|(?:(?:(?:i'm|i am)(?: so| totally| really| definitely)?|i'd be|(?:i )?would be) )?up for (?:it|that|this))\b/;
const OFFER_ACKNOWLEDGMENT = /(?:thanks|thank you|please|appreciate it|lol|haha|looking forward to it|(?:honestly )?(?:(?:this is|that's) )?(?:great|perfect|good) timing|(?:i've )?been meaning to do more of (?:this|that)|(?:this|that) is (?:great|lovely|perfect))/;
const CONFIRMED_OFFER = new RegExp(
  String.raw`^(?:(?:yes|yeah)[\s,]+${OFFER_AGREEMENT.source}(?:[\s,.!]+${OFFER_ACKNOWLEDGMENT.source})?|(?:(?:yes|yeah)[\s,]+)?(?:i'm|i am) in (?:lol|haha))[.!]*(?:\s*(?::\)|[🙌😊👍✨🎉💯🔥]+))?$`, "u",
);
const DIRECT_AGREEMENT = new RegExp(
  String.raw`^(?:${OFFER_AGREEMENT.source}|(?:i )?(?:don't|do not|can't|cannot) see (?:any )?(?:reason )?why not|why (?:the )?(?:hell|heck) not|let'?s do (?:that|this)|(?:(?:that )?would|that'd) (?:be (?:great|awesome|fun)|work(?: for me)?)|i(?:'d| would) be down|(?:i'?m|i am) (?:so |really |very )?keen)(?:[\s,]+(?:thanks|thank you|please))*[.!]*$`,
);

/** A complete reply can answer an offer with a common affirmative phrase. */
export const directAgreementIdiom = (text: string): boolean => DIRECT_AGREEMENT.test(normalize(text).trim());

function readNormalizedWithdrawal(text: string) {
  const direct = DIRECT_WITHDRAWAL.test(text) || SHORT_REFUSAL.test(text);
  const hasShortRefusal = (body: string) => body.split(SHORT_REFUSAL_CLAUSES).some(clause => SHORT_REFUSAL.test(clause.trim()));
  let quotedRefusal = false;
  const unquoted = text.replace(WITHDRAWAL_QUOTE, quote => {
    if (!hasShortRefusal(quote.slice(1).replace(/["']$/, ""))) return quote;
    quotedRefusal = true;
    return " ".repeat(quote.length);
  });
  const shortRefusal = hasShortRefusal(unquoted);
  const reading = participationWithdrawalReading(WITHDRAWAL_MENTION.test(text) || shortRefusal || quotedRefusal, direct);
  if (reading !== "QualifiedWithdrawal") return { reading, text };
  if (shortRefusal) return { reading, text: "" };
  const omitMention = (clause: string) => WITHDRAWAL_MENTION.test(clause) ? " ".repeat(clause.length) : clause;
  return { reading, text: unquoted.replace(WITHDRAWAL_QUOTE, omitMention).replace(/[^.!?;\n]+/g, omitMention) };
}

export function readParticipationWithdrawal(text: string) {
  const result = readNormalizedWithdrawal(normalize(text).trim());
  return result.reading === "NoWithdrawalWords" ? { ...result, text } : result;
}

// ------------------------------------------------------------------------------------ lexicon
// Each entry is matched on the normalized text, in this order; a match masks its span so a later
// pattern does not match inside it ("no problem" is not a "no"; "absolutely not" is not a yes).

type Kind = "yes" | "no" | "unsure" | "timeNeg" | "counter" | "cond" | "reversal" | "neutral";
interface Rule { kind: Kind; re: RegExp; strong?: boolean }

const DAY = "(?:mon(?:day)?s?|tue(?:s|sday)?s?|wed(?:nesday)?s?|thu(?:r|rs|rsday)?s?|fri(?:day)?s?|sat(?:urday)?s?|sun(?:day)?s?|weekends?|weekdays?|mornings?|afternoons?|evenings?|nights?|tonight|today|tomorrow|tmrw|tmr|this week|next week|this weekend|lunes|martes|miercoles|jueves|viernes|sabados?|domingos?|fin de semana|fines de semana|manana|hoy|esta noche|esta semana|la semana que viene|la proxima semana)";
const CLOCK = "(?:\\d{1,2}(?::\\d{2})?\\s?(?:am|pm|a\\.m\\.|p\\.m\\.)|noon|midnight|\\d{1,2}(?::\\d{2})?)";
const OTHER_TIME_OFFERED = new RegExp(
  String.raw`^\s*,?\s*(?:but|pero)\s+(?:el\s+|los\s+|la\s+)?${DAY}\s+(?:works|perfect|great|awesome|cool|nice|fine|perfecto|genial|bueno|listo)(?:\s+for me)?[.!\s]*$`,
);
const TIME_WORD = new RegExp(`\\b(?:${DAY})\\b|\\b(?:after|before|by|until|till|from|despues de las|antes de las)\\s+${CLOCK}|\\b\\d{1,2}(?::\\d{2})?\\s?(?:am|pm)\\b|\\b(?:noon|midnight)\\b`);

const r = (kind: Kind, src: string, strong = false): Rule => ({ kind, re: new RegExp(src, "g"), strong });

const DOUBLE_NEGATIVE_HEDGE_SRC =
  "\\b(?:not not (?:interested|down|in|up for it|opposed)|(?:i )?(?:wouldn't|would not) say no|not opposed|not against it)\\b";
/** "No way I'd miss it": the "no" refuses the miss, so the reply is a yes. "No way I can miss work" is a refusal. */
const NO_WAY_MISS_SRC =
  "no way[^,.!?]*\\b(?:i|we)\\b[^,.!?]*\\b(?:(?:miss(?:ing)?|skip(?:ping)?) (?:it|this|that)|miss(?:ing)? out(?: on (?:it|this|that))?)";
const SHARED_STRONG_NO_SRC =
  "\\b(?:no thanks?|no thank you|no ty|no gracias|no way|hard pass|i'll pass|i will pass|i'd pass|ill pass|gonna pass|going to pass|(?:i'll|i will|i'd|ill|gonna|going to|i) have to pass(?=\\s*(?:$|[.!?,;:]|on (?:this|that|it)(?: one)?\\b|(?:this|that) (?:time|one)\\b|for now\\b|today\\b|tonight\\b))|pass on (?:this|that|it)|i pass|count me out|i'm out|not interested|no interest|not for me|not my thing|not my scene|not really|rather not|i'd rather not|prefer not|i don't think so|don't think so|i don't want|don't want to|do not want|not feeling it|not up for|not in the mood|no can do|i can't|can't|cannot|can not|won't|will not|i guess not|not (?:gonna|going to) make it|not in a million years|doesn't work|does not work|not work(?:ing)? for me|bail|i'm not (?:in|down|interested|up for it|available|free|going|coming)|i'm busy|too busy|i'm swamped|booked up|not available|not free|unavailable|unable(?: to attend)?|i (?:shall|must|have|'ll|will) (?:have to )?decline|i must pass|i shall pass|i (?:must|shall) have to pass(?=\\s*(?:$|[.!?,;:]|on (?:this|that|it)(?: one)?\\b|(?:this|that) (?:time|one)\\b|for now\\b|today\\b|tonight\\b))|i cannot attend|cannot attend|i (?:will not|won't) be able to|(?:i'm |i am )?afraid not|i decline|decline|leave me alone|stop texting|unsubscribe|probably not|prob not|likely not|i doubt it|doubt it|para nada|de ninguna manera|ni loco|ni loca|ni hablar|mejor no|no puedo|no me interesa|no quiero|no voy|no creo|esta vez no|no podr(?:e|ia)|imposible|paso)\\b";
const SHARED_HEDGE_SRC =
  "\\b(?:not (?:sure|certain|100%|positive|definitely|decided)|unsure|uncertain|maybe|mayb|perhaps|possibly|might|probably|prob|potentially|idk|i don't know|don't know|dunno|let me (?:check|see|think|get back)|lemme (?:check|see|think)|i'll (?:think|check|see|let you know|get back)|think about it|get back to you|depends|it depends|we'll see|tbd|kinda|kind of|sort of|hmm+|hm+|who is it|who's (?:coming|going|it)|who else|tal vez|talvez|quizas|quiza|a lo mejor|no se|puede ser|depende|lo pienso|dejame (?:ver|pensar)|ya veremos|no estoy segur[oa])\\b";
const SHARED_COUNTER_SRC =
  "\\b(?:different (?:day|time|date|week)|another (?:day|time|date|week)|some ?other (?:day|time)|other day|next week instead|instead|reschedule|rain ?check|raincheck|later in the week|otro dia|otra fecha|otra hora|mas adelante|la proxima|otra vez)\\b";
const SHARED_YES_SRC =
  "\\b(?:yes please|yes sir|yes ma'?am|yes|yess+|yesh|yessir|yeah|yea|yah|ya|ye|yep|yup|yas+|aye|sure|sure thing|surely|ok+|okay|okie|okey|k+|alright|all right|aight|i'm in|i am in|im in|count me in|please count me in|sign me up|i'm down|i am down|im down|so down|totally down|down for (?:it|that|this)|i'm game|i am game|im game|absolutely|definitely|def|deff|for sure|fs|fosho|of course|ofc|totally|100%|certainly|indeed|by all means|i accept|(?:i(?:'d| would)|would) be delighted|delighted(?: to)?|splendid|gladly|with pleasure|love to|i'd love|i would love|would love|love that|i'd like that|i would like that|sounds (?:good|great|fun|lovely|perfect|wonderful|amazing|awesome|nice|like a plan|like fun)|that works|works for me|say less|let's do it|lets do it|let's go|lessgo|lesgo|lfg|happy to|i(?:'d| would) be happy to|glad to|i(?:'d| would) be glad to|can do|i can|i will|i'll be there|i'm there|we're there|looking forward|go for it|go ahead|please do|do it|agreed|i guess|guess so|i think so|think so|intro me|in!|si claro|claro que si|por supuesto que si|claro|dale|vale|orale|por supuesto|de acuerdo|me apunto|cuenta conmigo|me encantaria|con gusto|encantad[oa]|excelente|perfecto)\\b";

export const SHARED_DOUBLE_NEGATIVE_RE = new RegExp(DOUBLE_NEGATIVE_HEDGE_SRC);
export const SHARED_NO_WAY_MISS_RE = new RegExp(`\\b${NO_WAY_MISS_SRC}\\b`);
export const SHARED_POSITIVE_RE = new RegExp(
  `${SHARED_YES_SRC}|(?<=^|[\\s,.!])si(?= *(?:$|[.,!;]|claro|gracias|porfa|por favor|me apunto|dale|va|perfecto|pero))`,
);
export const SHARED_NEGATIVE_RE = new RegExp(
  `${SHARED_STRONG_NO_SRC}|\\b(?:absolutely|definitely|certainly|totally|hell|heck|of course|obviously|surely|honestly|really|seriously|unfortunately|sadly|regrettably) (?:not|no)\\b|\\b(?:claro|por supuesto|obvio|desde luego) que no\\b|\\bregrettably\\b|\\b(?:nope|nop|nah|naw|nay|nel|negative)\\b`,
);
export const SHARED_HEDGE_RE = new RegExp(SHARED_HEDGE_SRC);
export const SHARED_COUNTER_RE = new RegExp(SHARED_COUNTER_SRC);

const RULES: Rule[] = [
  // Positive idioms that contain a negation word (incl. colloquial "no yeah" / "nah yeah").
  r("yes", "\\b(?:no problem|no prob(?:lem)?s?|not a problem|no doubt|no question|why not|why the hell not|por que no|can't wait|cannot wait|can not wait|wouldn't miss it|would not miss it|don't see why not|i don't mind|don't mind|no reason not to|how could i say no|never say no|not gonna say no|(?:no|nah),?\\s+yeah(?!\\s*,?\\s*(?:no|nah|nope)\\b)|" + NO_WAY_MISS_SRC + ")\\b", true),
  // Double negatives ("not not interested", "I wouldn't say no"): hedge/clarify, NEVER hard no.
  r("unsure", DOUBLE_NEGATIVE_HEDGE_SRC),
  // Reversals: what follows replaces what came before.
  r("reversal", "\\b(?:actually|on second thought|second thoughts|wait|jk|just kidding|nvm|never ?mind|scratch that|changed my mind|pensandolo bien|espera)\\b"),
  r("neutral", "\\b(?:no worries|no pressure|no rush|no stress|no biggie|no te preocupes|sin problema)\\b"),
  // "I'm good" / "I'm all set" / "all good, thanks" = no thanks (but "I'm good with that" = yes).
  r("yes", "\\bi'm (?:good|ok|okay|fine|cool) with (?:that|it|this|either|both|whatever)\\b", true),
  r("no", "\\bi'm (?:good|ok|okay|fine|all set|set)(?= *(?:$|[.,!?;)]|thanks|thank|tho|though|for now|for this|this time|on this))", true),
  r("no", "\\ball (?:good|set)(?= *(?:,? *(?:thanks|thank you|ty|thx)|for now|for this|this time|tho|though))", true),
  r("no", "^all set[.! ]*$", true),
  // Negated hedges ("not sure", "really not sure") before refusals.
  r("unsure", "\\b(?:not (?:sure|certain|100%|positive|definitely|decided)|no estoy segur[oa])\\b"),
  // Time refusals: "not thursday", "can't do tonight", "except fridays", "pero no el jueves".
  r("timeNeg", `(?:\\b(?:not(?: around| in town| free)?|no|except|excepto|menos|never|nunca)|\\b(?:can't|cannot|can not|won't|don't|no puedo)(?: do| make| make it)?)(?: on| the| el| los| la| this)?\\s+${DAY}\\b`),
  // Strong refusals (multi-word first).
  r("no", "\\b(?:absolutely|definitely|def|certainly|totally|hell|heck|of course|obviously|surely|honestly|really|seriously|unfortunately|sadly|regrettably) (?:not|no)\\b", true),
  r("no", "\\b(?:claro|por supuesto|obvio|desde luego) que no\\b", true),
  r("no", `\\bregrettably\\b(?!,?\\s+(?:not|can't|cannot|no puedo)\\b[^.!?]*\\b(?:${DAY})\\b)`, true),
  r("no", SHARED_STRONG_NO_SRC, true),
  // Hedges.
  r("unsure", SHARED_HEDGE_SRC),
  // Counter-offers.
  r("counter", SHARED_COUNTER_SRC),
  // Conditions.
  r("cond", "\\b(?:only if|if|as long as|provided|assuming|unless|only with|only on|only after|only before|only|solo si|solo con|siempre que|siempre y cuando|con tal (?:de )?que)\\b"),
  // Yes.
  r("yes", SHARED_YES_SRC),
  // Weak yes words count only at the start of a sentence or comma part, after at most two filler
  // words ("Great!", "oh perfect", "but friday works"), not inside a statement ("it was nice",
  // "honestly this is great timing").
  r("yes", "(?<=(?:^|[.,!?;:]\\s*)(?:(?:not|never|i'm|im|but|and|so|oh|ah|ok|okay|yeah|yes|that|that's|thats|sounds|very|really|super|totally|then|also|pero|y|muy|mon|monday|tue|tuesday|wed|wednesday|thu|thursday|fri|friday|sat|saturday|sun|sunday|tonight|today|tomorrow|lunes|martes|miercoles|jueves|viernes|sabado|domingo) ){0,2})(?:works|perfect|great|awesome|cool|deal|bet|nice|fine|down|interested|va|perfecto|genial|bueno|listo)\\b"),
  r("yes", "^in[!. ]*$"),
  r("no", "^pass[!. ]*$", true),
  // "si" is "yes" when it stands alone; "si + verb" is "if".
  r("yes", "(?<=^|[\\s,.!])si(?= *(?:$|[.,!;]|claro|gracias|porfa|por favor|me apunto|dale|va|perfecto|pero))"),
  r("cond", "(?<=^|[\\s,.!])si(?= +[a-z])"),
  // A bare "no" is a refusal when it is an interjection: at the start or end of a clause, or before
  // "thanks", "sorry", "I", "not"... "no heavy networking" is a determiner, not an answer.
  r("no", "\\b(?:nope|nop|nah|naw|nay|nel|negative|never|stop)\\b", true),
  r("no", "\\bno(?= *(?:$|[^a-z0-9' ]|thanks|thank|sorry|i |i'm|im |not|can't|lo siento|gracias|me |puedo|quiero|voy|creo|por ahora|for now|this time|esta vez|today|tonight|hoy|mate|man|dude|lol|haha))", true),
];

const NEGATOR = /\b(?:not|never|no|don't|dont|doesn't|didn't|can't|cannot|won't|isn't|ain't|wouldn't|couldn't|shouldn't|nah|hardly|nunca|tampoco|ni)\b/;
/** Yes words that a negation turns into a hedge, not a refusal ("not sure", "not definitely"). */
const HEDGE_WHEN_NEGATED = /^(?:sure|certain|definitely|100%|positive|absolutely)$/;
/** Benign "if" clauses that do not condition the yes ("if that works for them"). */
const BENIGN_COND = /^(?:if (?:(?:that|it|this) works|so|possible|needed|you (?:want|like|need|can|think)|they (?:want|like|can)|(?:that's|it's|thats|its) (?:ok|okay|fine|cool|alright)|you'd like|you would like|everyone)|si (?:quieres|puedes|te parece))/;
const CONTRAST = /\b(?:but|though|tho|although|however|except|pero|aunque|excepto)\b/;

interface Signal { kind: Kind; at: number; end: number; strong: boolean; sentence: number; text: string; bare?: boolean; condTime?: boolean; condSpan?: [number, number] }

function sentenceBounds(t: string): number[] {
  // Index where each sentence starts. "..." and other punctuation end a sentence.
  const starts = [0];
  const re = /[.!?;\n]+\s*|\s[-–—]\s/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(t))) if (m.index + m[0].length < t.length) starts.push(m.index + m[0].length);
  return starts;
}

function lastWords(t: string, from: number, to: number, count: number): string {
  const words: string[] = [];
  let i = to;
  while (i > from && words.length < count) {
    while (i > from && /\s/.test(t[i - 1]!)) i--;
    if (i <= from) break;
    let j = i;
    while (j > from && !/\s/.test(t[j - 1]!)) j--;
    words.unshift(t.slice(j, i));
    i = j;
  }
  return words.join(" ");
}

function extract(t: string): Signal[] {
  const starts = sentenceBounds(t);
  let work = t;
  const out: Signal[] = [];
  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    const found: { at: number; end: number; text: string }[] = [];
    let m: RegExpExecArray | null;
    while ((m = rule.re.exec(work))) {
      if (!m[0].trim()) { rule.re.lastIndex++; continue; }
      const lead = m[0].length - m[0].trimStart().length;
      found.push({ at: m.index + lead, end: m.index + m[0].length, text: m[0].trim() });
      if (m[0].length === 0) rule.re.lastIndex++;
    }
    let sentence = 0;
    for (const f of found) {
      while (sentence + 1 < starts.length && starts[sentence + 1]! <= f.at) sentence++;
      out.push({ kind: rule.kind, at: f.at, end: f.end, strong: !!rule.strong, sentence, text: f.text });
    }
    if (found.length) {
      const parts: string[] = [];
      let prev = 0;
      for (const f of found) { parts.push(work.slice(prev, f.at), " ".repeat(f.end - f.at)); prev = f.end; }
      parts.push(work.slice(prev));
      work = parts.join("");
    }
  }
  out.sort((a, b) => a.at - b.at);
  const condDelims: number[] = [];
  { const re = /[.!?;,\n]/g; let m: RegExpExecArray | null; while ((m = re.exec(t))) condDelims.push(m.index); }
  const clauseDelims: { start: number; end: number }[] = [];
  { const re = /[,;:]|\b(?:but|though|and|pero|y)\b/g; let m: RegExpExecArray | null; while ((m = re.exec(t))) clauseDelims.push({ start: m.index, end: m.index + m[0].length }); }
  const lastClauseDelim = (at: number) => {
    let lo = 0, hi = clauseDelims.length - 1, ans = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (clauseDelims[mid]!.end <= at) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
    return ans;
  };
  const firstCondDelim = (at: number) => {
    let lo = 0, hi = condDelims.length - 1, ans = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (condDelims[mid]! >= at) { ans = mid; hi = mid - 1; } else lo = mid + 1; }
    return ans;
  };
  // Negation scope: a yes word with a negator up to three words earlier in the same clause.
  for (const s of out) {
    if (s.kind !== "yes" || s.strong) continue;
    const sentStart = starts[s.sentence]!;
    let clauseStart = sentStart;
    const di = lastClauseDelim(s.at);
    if (di >= 0 && clauseDelims[di]!.start >= sentStart) clauseStart = clauseDelims[di]!.end;
    const prev = lastWords(t, clauseStart, s.at, 3);
    if (NEGATOR.test(prev)) {
      s.kind = HEDGE_WHEN_NEGATED.test(s.text) ? "unsure" : "no";
      s.strong = s.kind === "no";
    }
  }
  // Conditions: the clause after the condition word. Time conditions constrain a yes; others make it unsure.
  const timeSpans: { start: number; end: number }[] = [];
  { const re = new RegExp(TIME_WORD.source, "g"); let m: RegExpExecArray | null; while ((m = re.exec(t))) timeSpans.push({ start: m.index, end: m.index + m[0].length }); }
  for (const s of out) {
    if (s.kind !== "cond") continue;
    const di = firstCondDelim(s.at);
    const clauseEnd = di >= 0 ? condDelims[di]! : t.length;
    if (BENIGN_COND.test(t.slice(s.at, Math.min(clauseEnd, s.at + 32)))) { s.kind = "neutral"; continue; }
    s.condSpan = [s.at, clauseEnd];
    s.condTime = false;
    let lo = 0, hi = timeSpans.length - 1, first = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (timeSpans[mid]!.start >= s.at) { first = mid; hi = mid - 1; } else lo = mid + 1; }
    if (first >= 0) {
      const span = timeSpans[first]!;
      if (span.start < clauseEnd) {
        if (span.end <= clauseEnd) s.condTime = true;
        else if (TIME_WORD.test(t.slice(span.start, clauseEnd))) s.condTime = true;
      }
    }
  }
  // A "no" sentence with nothing else in it (bare refusal) can reverse an earlier yes.
  const cleanedSentences = new Map<number, string>();
  for (const s of out) {
    if (s.kind !== "no") continue;
    let sentence = cleanedSentences.get(s.sentence);
    if (sentence === undefined) {
      const sentEnd = starts[s.sentence + 1] ?? t.length;
      sentence = t.slice(starts[s.sentence]!, sentEnd).replace(/[^a-z' ]/g, " ").trim();
      cleanedSentences.set(s.sentence, sentence);
    }
    s.bare = /^(?:(?:and|but|ok|okay|yeah|yes|sure|um+|uh+|hmm+|so|then|sorry|thanks|thank you|lol|haha)\s+)*(?:no|nope|nah|naw|no thanks|no thank you|no gracias)(?:\s+(?:thanks|thank you|sorry|lol|haha|gracias|man|dude))*$/.test(sentence);
  }
  return out;
}

const DESCRIPTIVE_IN = new RegExp(
  String.raw`\b(?:i'?m|i am) (?:(?:so|all|totally|fully|definitely) )?in\s+(?!(?:(?:for|on|at) )?(?:${DAY}|${CLOCK}|thanks|thank you|please|if|unless|as long as)\b)\w`,
);

/** Parse a free-text answer to a yes/no question. See the file header for the rules. */
export function parseReply(text: string): ParsedReply {
  const raw = text ?? "";
  const withdrawal = readNormalizedWithdrawal(normalize(raw).trim());
  const t = withdrawal.text;
  const constraints: ReplyConstraint[] = [];
  const done = (answer: ReplyAnswer, reason: string, o: { counter?: boolean; leaning?: "yes" | "no" } = {}): ParsedReply =>
    ({ answer, constraints, counter: !!o.counter, ...(o.leaning ? { leaning: o.leaning } : {}), reason });

  if (withdrawal.reading === "DirectWithdrawal") return done("no", "refusal");
  if (DIRECT_AGREEMENT.test(t) || CONFIRMED_OFFER.test(t)) return done("yes", "yes");
  let sig = extract(t);
  // A reversal keeps only what follows it ("yes. actually no" → "no").
  const lastRev = sig.map(s => s.kind).lastIndexOf("reversal");
  if (lastRev >= 0 && sig.slice(lastRev + 1).some(s => s.kind === "yes" || s.kind === "no" || s.kind === "unsure")) sig = sig.slice(lastRev + 1);
  sig = sig.filter(s => s.kind !== "reversal" && s.kind !== "neutral");

  const decisive = sig.filter(s => s.kind === "yes" || s.kind === "no" || s.kind === "unsure" || s.kind === "timeNeg");
  const counter = sig.some(s => s.kind === "counter");
  const timeNegs = sig.filter(s => s.kind === "timeNeg");
  const conds = sig.filter(s => s.kind === "cond");

  if ((DESCRIPTIVE_IN.test(t) || !counter && OFFER_AGREEMENT.test(t)) && !decisive.some(s => s.kind === "no" || s.kind === "timeNeg")) {
    return done("unsure", "qualified_agreement");
  }
  if (!decisive.length) {
    if (counter) return done("unsure", "counter", { counter: true });
    if (conds.length) return done("unsure", "condition_only");
    if (withdrawal.reading === "QualifiedWithdrawal") return done("unsure", "withdrawal_context");
    // Emoji decide only when no word does, in a short reply (not an emoji at the end of a question).
    if ((t.match(/[a-z]+/g) ?? []).length > 3 || /\?/.test(t)) return done("unsure", /\?/.test(t) ? "question" : "no_signal");
    if (NO_EMOJI.test(raw)) return done("no", "emoji_no");
    if (UNSURE_EMOJI.test(raw)) return done("unsure", "emoji_unsure");
    if (YES_EMOJI.test(raw)) return done("yes", "emoji_yes");
    return done("unsure", /\?/.test(t) ? "question" : "no_signal");
  }

  const first = decisive[0]!;
  const after = (s: Signal) => s.at > first.at;

  if (first.kind === "no") {
    for (const s of timeNegs) constraints.push({ kind: "time", text: s.text });
    // "No. ... actually yes" is handled by the reversal rule; anything else after a refusal stays a refusal.
    return done("no", "refusal", { counter });
  }
  if (first.kind === "timeNeg") {
    for (const s of timeNegs) constraints.push({ kind: "time", text: s.text });
    // "Not Thursday, but Friday works" offers another time; "Not this week, thanks" is a no.
    const laterYes = sig.some(s => after(s) && s.kind === "yes") || OTHER_TIME_OFFERED.test(t.slice(first.end));
    if (laterYes) return done("unsure", "time_refused_other_offered", { counter: true, leaning: "yes" });
    return done("no", "time_refusal", { counter });
  }
  if (first.kind === "unsure") {
    const leanYes = sig.some(s => s.kind === "yes") || SHARED_DOUBLE_NEGATIVE_RE.test(first.text), leanNo = sig.some(s => s.kind === "no");
    if (counter) return done("unsure", "hedge_counter", { counter: true });
    return done("unsure", "hedge", leanYes && !leanNo ? { leaning: "yes" } : leanNo && !leanYes ? { leaning: "no" } : {});
  }

  // first.kind === "yes"
  const laterNo = sig.filter(s => after(s) && s.kind === "no");
  if (laterNo.length) {
    const sameSentence = laterNo.find(s => s.sentence === first.sentence && !CONTRAST.test(t.slice(first.end, s.at)));
    // "ok no", "yeah no", "sure... no": the last word is the answer.
    if (sameSentence && sig.filter(s => s.sentence === first.sentence && (s.kind === "yes" || s.kind === "no")).at(-1)!.kind === "no") return done("no", "yes_then_no");
    const last = laterNo.at(-1)!;
    if (last.bare && last.sentence !== first.sentence && !sig.some(s => s.kind === "yes" && s.at > last.at)) return done("no", "yes_then_bare_no");
    if (laterNo.some(s => s.strong)) return done("unsure", "yes_no_conflict");
  }
  for (const s of timeNegs) constraints.push({ kind: "time", text: s.text });
  for (const c of conds) constraints.push({ kind: c.condTime ? "time" : "condition", text: c.condSpan ? t.slice(c.condSpan[0], c.condSpan[1]).trim() : c.text });
  if (sig.some(s => after(s) && s.kind === "unsure")) return done("unsure", "yes_then_hedge", { leaning: "yes", counter });
  if (counter) return done("unsure", "yes_other_time", { counter: true, leaning: "yes" });
  if (conds.some(c => !c.condTime)) return done("unsure", "conditional_yes", { leaning: "yes" });
  return done("yes", constraints.length ? "yes_with_time_constraint" : "yes");
}

/** "yes" | "no" | "unsure" for a free-text answer to a yes/no question (see `parseReply`). */
export function classifyYesNo(text: string): ReplyAnswer {
  return parseReply(text).answer;
}

// -------------------------------------------------------------------------- repeat feedback

const EXPLICIT_REPEAT = /^(?:(?:yes|yeah)[, ]+)?(?:(?:i would|i'd|would)(?: definitely| really)?(?: love to| like to)? |(?:i want to|let's) )(?:do (?:it|that)|meet(?: up)?|see (?:you|them|him|her|each other)|hang out|get together) again(?:\s+(?:soon|sometime|tomorrow|next\s+(?:week|weekend|month|time)|this\s+(?:week|weekend)|please))*$/i;
const PLAN_REPEAT_COURTESY = /^\s*(?:no (?:worr(?:y|ies)|rush|pressure|problem|probs?|stress|sweat|biggie|plans that day)(?: at all| there)?|(?:it'?s a )?no[- ]brainer|sin problema|no te preocupes|no hay problema|no pasa nada|de nada)(?:\s*[,!.;:—–]+\s*|\s*$)/;
const PLAN_REPEAT_CONTEXT = /^(?:(?:we (?:all|both)|i) (?:came|made it|showed up)|(?:it|that) was (?:great|fun|nice)|we clicked)$/;
const PLAN_REPEAT_ANSWER = /^(?:(?:so )?(?:yes|yeah|yep|definitely|absolutely|for sure)(?: again)?|again for sure|count me in(?: for the next one| next time)?|sign me up|i'm down to do it again|sure(?: thing)?|sounds (?:good|great|fun|lovely|perfect|wonderful)|i'?m in|i am in|i'?m down|love to|i'?d love to|let'?s do it|of course|in a heartbeat|any day(?: of the week)?|s[ií] claro|claro que s[ií]|por supuesto(?: que s[ií])?|claro|dale|vale|me apunto|cuenta conmigo|con gusto|me encantar[ií]a|s[ií](?= *(?:$|[.,!;]|claro|gracias|porfa|por favor|me apunto|dale|va|perfecto|pero|otra vez|de nuevo))|otra vez|de nuevo|(?:hag[aá]moslo|vamos a hacerlo|quiero hacerlo|me encantar[ií]a hacerlo|vamos) (?:otra vez|de nuevo))[.!]*$/;
// Spanish plan-again answers. planAgainOf reads the raw lowercased text (accents kept), so the
// patterns accept accented and unaccented spellings. Refusals are clause-scoped like the shared
// reader's Spanish bare refusals: "nunca he ido" is attendance, not an answer about the group.
const PLAN_SPANISH_ATTENDANCE = /\b(?:no pude (?:ir|llegar)|no fui|nadie (?:m[aá]s )?(?:vino|fue|lleg[oó](?![a-záéíóú]))|no lleg[oó] nadie|(?:nunca|jam[aá]s)\s+(?:he|ha|hab[ií]a|fui|fue|volv[ií]|volvi[oó]|llegu[eé]|lleg[oó])(?![a-záéíóú]))\b/;
const PLAN_SPANISH_NO_CLAUSE = /(?:^|[.!?;,:—–]\s*)¡?(?:(?:lo siento|perd[oó]n|gracias|no)[,. ]+)?(?:nunca m[aá]s|nunca jam[aá]s|jam[aá]s|para nada|de ninguna (?:manera|forma)|ni loc[oa]|ni hablar|ni de broma|qu[eé] va|mejor no|esta vez no|imposible|paso|(?:nunca|jam[aá]s)(?: jam[aá]s)?(?: en (?:la|mi) vida)?(?: (?:otra vez|de nuevo))?)(?=\s*(?:$|[.!;,]|,?\s*(?:gracias|perd[oó]n|lo siento)\b))/;
const PLAN_SPANISH_NO_SCAN = /\b(?:nunca m[aá]s(?!\s+(?:mensajes|textos|fui|he|volv[ií])(?![a-záéíóú]))|para nada|de ninguna (?:manera|forma)|ni loc[oa]|ni hablar|ni de broma)\b/;
const PLAN_SPANISH_NO_ABSOLUTO = /(?:^|[.!?;,:—–]\s*)¡?(?:(?:lo siento|perd[oó]n|gracias|no)[,. ]+)?en absoluto(?=\s*(?:$|[.!;,]|,?\s*(?:gracias|perd[oó]n|lo siento)\b))/;
const PLAN_SPANISH_YES_CLAUSE = /(?:^|[.!?;,:—–]\s*)¡?(?:s[ií] claro|claro que s[ií]|por supuesto(?: que s[ií])?|claro|dale|vale|me apunto|cuenta conmigo|con gusto|me encantar[ií]a|otra vez|de nuevo|(?:hag[aá]moslo|vamos a hacerlo|quiero hacerlo|me encantar[ií]a hacerlo|vamos) (?:otra vez|de nuevo)|s[ií](?= *(?:$|[.,!;]|claro|gracias|porfa|por favor|me apunto|dale|va|perfecto|pero|otra vez|de nuevo)))(?=\s*(?:$|[.!;,]|,?\s*(?:gracias|porfa|por favor)\b))/;
const PLAN_SPANISH_ROSTER = /\b(?:con (?:otro|otra|otros|otras) (?:grupo|gente|personas)|otro grupo|otra gente|grupo diferente|gente diferente|sin (?:ellos|ellas)|con otros|otras personas)\b/;
const PLAN_SPANISH_EXPLICIT_REPEAT = /^(?:s[ií][, ]+)?(?:hag[aá]moslo|vamos a hacerlo|quiero hacerlo|me encantar[ií]a hacerlo) (?:otra vez|de nuevo)(?:\s+(?:pronto|mañana|manana|la pr[oó]xima semana|la proxima semana))*$/;

function pairRepeatContext(clause: string): boolean {
  return clause === "i had a good time" || PLAN_REPEAT_CONTEXT.test(clause);
}

function explicitRepeatClause(clause: string, context = (part: string) => PLAN_REPEAT_CONTEXT.test(part)): boolean {
  const parts = clause.split(",").map(part => part.trim());
  const hit = (c: string) => EXPLICIT_REPEAT.test(c) || PLAN_SPANISH_EXPLICIT_REPEAT.test(c);
  return hit(clause) ||
    (parts.length > 1 && context(parts[0]!) && hit(parts.slice(1).join(", ")));
}

/** Read a first-person follow-up request in its own clause. */
export function explicitRepeatRequest(body: string, options?: { requireCounterpart: true }): boolean {
  const text = body.toLowerCase().replace(/[‘’ʼ]/g, "'");
  if (planAgainOf(text) !== "yes") return false;
  const clauses = text.replace(PLAN_REPEAT_COURTESY, "").split(/[.!?;]/).map(clause => clause.trim()).filter(Boolean);
  if (!options?.requireCounterpart && clauses.some(clause => explicitRepeatClause(clause))) return true;
  if (text.includes("?")) return false;
  const statement = clauses.pop() ?? "";
  const request = statement.replace(/\bmeet them again$/, "meet again");
  return request !== statement && clauses.every(pairRepeatContext) && explicitRepeatClause(request, pairRepeatContext);
}

/** Idioms with a no-word that do not say no: "yes, no doubt", "no complaints", "wouldn't miss it". */
const AGAIN_YES_IDIOM = /\b(no (?:doubt|question|hesitation|complaints?|regrets?|notes)|(?:wouldn'?t|won'?t|would not|will not) (?:miss|change|hesitate|say no|swap (?:anyone|anybody|them))|(?:don'?t|do not) (?:want|wanna) to miss|(?:don'?t|do not) (?:want|wanna) a different (?:group|crowd|crew|table|lineup|roster)(?=\s*[,!.]?\s*(?:keep us together|stick with (?:this|the same)|same (?:group|people|crowd|crew)))|not gonna lie|not to lie)\b/g;

/**
 * The answer to "Would you do it again with this group?" after a plan (plans ask 8): yes, no, or
 * unclear. Facts about attendance come first ("couldn't make it", "nobody else came"): those are
 * not an answer about the group. A no-word inside a yes idiom is removed first; a negation before
 * "again" ("I would not do it again") is a no.
 */
const PLAN_ROSTER_CLAUSE_SPLIT = /[.!?;,:\n—–]+|(?<!\b(?:anyone|anybody|someone|somebody|everyone|everybody)\s)\bbut\b|\b(?:though|just)\b/;
const PLAN_ROSTER_CHANGE_DIRECT = /\b(not (?:with )?the same (?:group|people|crowd|crew|table|folks|members|bunch|ones)|without (?:them|these|those|this (?:group|crowd|crew|table|bunch|lineup))|(?:anyone|anybody|someone|somebody) (?:else|(?:but|except|other than) (?:them|these|those|this))|(?:with|for) (?:others|strangers|newcomers)|(?:my|our) own (?:friends|coworkers|colleagues|crowd|crew|group|people)|with (?:my|our) (?:friends|coworkers|colleagues|roommates) instead)\b/g;
const PLAN_ROSTER_SHUFFLE_VERB = /\b(?:(?:re)?(?:mix|switch|swap|change|rotate|shuffle)(?:ing)?|(?:pair|match|seat|group)(?:ing)? (?:me|us))\b/g;
const PLAN_ROSTER_SHUFFLE_TARGET = /^\s*(?:(?:up|out|around)\s+)?(?:with\s+|to\s+)?(?:a\s+|an\s+|the\s+|our\s+|this\s+|my\s+|some\s+)?(?:groups?|people|crowd|crew|table|folks|members|bunch|roster|lineup|company|strangers|guests|diners|who(?:'s| is)?|anyone|anybody|someone)\b/;
const PLAN_ALT_ROSTER_NP = /\b(different|another|other|fresh|new)\s+(?:(?:set|group|bunch|cast)\s+of\s+)?(groups?|people|crowd|crew|table|folks|members|bunch|mix|faces|ones|lineup|roster|company|guests|diners|strangers)\b/g;
const PLAN_ALT_ROSTER_NEG_OR_COMP = /\b(?:not|no|never|without|don'?t|do not|didn'?t|did not|rather than|instead of|better than|beats?)\b/;
const PLAN_ALT_ROSTER_ADDITIVE = /\b(?:add|adding|combine|merge)\s+$/;
const PLAN_RETROSPECTIVE_NEW = /\b(?:loved|liked|enjoyed|was\s+(?:so\s+|really\s+)?(?:great|fun|nice))\s+(?:to\s+)?(?:meet(?:ing)?|be(?:ing)?(?:\s+(?:in|with|around))?|hang(?:ing)?(?:\s+out)?\s+with|get(?:ting)?\s+to\s+know|talk(?:ing)?\s+(?:to|with)|chat(?:ting)?\s+with)\s+(?:a\s+|the\s+|some\s+)?$/;

function asksForDifferentGroup(s: string): boolean {
  for (const raw of s.split(PLAN_ROSTER_CLAUSE_SPLIT)) {
    const clause = raw.trim();
    if (!clause) continue;
    for (const d of clause.matchAll(PLAN_ROSTER_CHANGE_DIRECT)) {
      if (!d[0].startsWith("not ") && !d[0].startsWith("without ") && PLAN_ALT_ROSTER_NEG_OR_COMP.test(clause.slice(0, d.index!))) continue;
      return true;
    }
    for (const v of clause.matchAll(PLAN_ROSTER_SHUFFLE_VERB)) {
      if (PLAN_ALT_ROSTER_NEG_OR_COMP.test(clause.slice(0, v.index!))) continue;
      const after = clause.slice(v.index! + v[0].length);
      if (!/\bthe same\b/.test(after) && PLAN_ROSTER_SHUFFLE_TARGET.test(after)) return true;
    }
    for (const m of clause.matchAll(PLAN_ALT_ROSTER_NP)) {
      const prefix = clause.slice(0, m.index!);
      if (PLAN_ALT_ROSTER_NEG_OR_COMP.test(prefix) || PLAN_ALT_ROSTER_ADDITIVE.test(prefix)) continue;
      if (m[1] === "new" && PLAN_RETROSPECTIVE_NEW.test(prefix)) continue;
      return true;
    }
  }
  return false;
}

export function opposesRepeat(text: string): boolean {
  if (!text.includes("against")) return false;
  return text.split(/[.!?,;\n]+|\b(?:but|so)\b|\band\s+(?=(?:i'd|i would|would|let's)\s)/)
    .some(clause => /\bagainst\b.*\bagain\b|\b(?:i'?m|i am|decided)\s+against\s+(?:it|another meeting)\s*$/.test(clause));
}

export function planAgainOf(body: string): "yes" | "no" | "unclear" {
  const t = body.toLowerCase().replace(/[‘’ʼ]/g, "'");
  if (/\b(couldn'?t make it|didn'?t (go|make it)|nobody else|no one else|never showed|didn'?t show)\b/.test(t)) return "unclear";
  if (PLAN_SPANISH_ATTENDANCE.test(t)) return "unclear";
  const afterCourtesy = t.replace(PLAN_REPEAT_COURTESY, "");
  if (opposesRepeat(t)) return "no";
  // "No sé" and "no estoy seguro" are hedges: their "no" must not reach the refusal scan below.
  const s = afterCourtesy.replace(AGAIN_YES_IDIOM, " ").replace(/\bno s[eé](?![a-záéíóú])|\bno estoy segur[oa]\b/g, " ");
  if (/\b(probably not|(?:absolutely|definitely|certainly|surely) not|not a chance|not really|no\b|nah|nope|wouldn'?t|won'?t|would not|will not|not again|never again|don'?t think|(?:don'?t|do not) (?:really )?(?:want|wanna|sign me up)|(?:never|not) (?:\w+ ){0,4}again|once was enough|i'?ll pass|hard pass|count me out|of course not|not for me|rather not|not (?:with (?:this|that|the|these|those|them)|(?:(?:to|for) )?(?:(?:this|that) (?:group|crowd|crew|table|bunch|lineup)|(?:these|those) (?:people|folks|guys|ones|members)))|(?:wasn'?t|not) (?:really )?my (?:thing|crowd|scene|vibe))\b/.test(s)) return "no";
  if (PLAN_SPANISH_NO_CLAUSE.test(s) || PLAN_SPANISH_NO_SCAN.test(s)) return "no";
  // "En absoluto" intensifies a preceding yes ("sí, en absoluto"); alone it refuses.
  if (PLAN_SPANISH_NO_ABSOLUTO.test(s) && !PLAN_SPANISH_YES_CLAUSE.test(s)) return "no";
  if (asksForDifferentGroup(s)) return "unclear";
  if (PLAN_SPANISH_ROSTER.test(s)) return "unclear";
  if (DESCRIPTIVE_IN.test(t)) return "unclear";
  const answer = afterCourtesy.trim();
  if (/^(?:(?:i'?ll|i will|i'?m going to|i have to) skip (?:the next|next|this) (?:one|time|round)|skip me (?:next time|for the next one))[.!]*$/.test(answer)) return "no";
  if (/^(?:(?:i'?m|i am) (?:so |totally )?up for|let'?s do) another(?: one| round)?[.!]*$/.test(answer)) return "yes";
  if (afterCourtesy !== t) {
    // After a courtesy opener, require a direct answer to this plan. Ignore plain attendance and sentiment.
    const answers = s.split(/[.!;,:\n—–]+/).map(clause => clause.trim())
      .filter(clause => clause && clause !== "again" && !PLAN_REPEAT_CONTEXT.test(clause));
    return answers.length > 0 && answers.every(clause => EXPLICIT_REPEAT.test(clause) || PLAN_REPEAT_ANSWER.test(clause))
      ? "yes" : "unclear";
  }
  const answers = s.split(/[.!;,:\n—–]+/).map(clause => clause.trim())
    .filter(clause => clause && clause !== "again" && !PLAN_REPEAT_CONTEXT.test(clause));
  if (answers.length > 0 && answers.every(clause => EXPLICIT_REPEAT.test(clause) || PLAN_REPEAT_ANSWER.test(clause))) return "yes";
  const gratitudeFree = t.replace(/\b(?:thanks|thank you|thx)(?: so much| a lot| very much)? again\b/g, " ");
  if (/\b(yes|yeah|yep|definitely|absolutely|for sure|again|count me in|(?:wouldn'?t|would not) say no)\b/.test(gratitudeFree)) return "yes";
  // "Gracias otra vez" thanks again; it does not answer the plan-again question.
  const spanishFree = gratitudeFree.replace(/\bgracias (?:otra vez|de nuevo)\b/g, " ");
  if (/\b(?:otra vez|de nuevo)\b/.test(spanishFree) || PLAN_SPANISH_YES_CLAUSE.test(s)) return "yes";
  return "unclear";
}

// ------------------------------------------------------------------------------------ opt-out

export interface OptOutReading {
  /** "exact": a carrier keyword alone (STOP, UNSUBSCRIBE, PARAR...). "likely": a free-text opt-out. */
  match: "exact" | "likely" | "none";
  /** Opt out of everything, or of one app only ("leave love"). */
  scope: "all" | "app";
  lang: "en" | "es";
}

const EXACT_EN = /^(?:stop|stopall|stop all|unsubscribe|cancel|end|quit|optout|opt out|opt-out|revoke)$/;
const EXACT_ES = /^(?:para|parar|alto|baja|cancelar|detener|basta|no mas)$/;
const STOP_RECEIVING_ES = "(?:(?<!\\b(?:no|nunca|jamas) )(?:quiero|me gustaria|deseo) dejar de recibir|no quiero recibir) (?:(?:estos|esos|tus|sus|mas) )?(?:mensajes|textos)";
const FAVOR_DE_NO_ES = "(?:por favor |porfavor )?favor de no (?:volver a )?(?:enviarme|mandarme|escribirme|textearme|contactarme|llamarme|molestarme)(?: (?:mas|nunca|jamas|mensajes|textos|llamadas|sms|nada))*(?: (?:por favor|porfavor|gracias|ya))*";
const REMOVE_ME_ES = "(?:elimina|borra|saca|quita|elimine|borre|saque|quite|eliminen|borren|saquen|quiten)me";
const ES_NEGATION = "no|nunca|jamas|tampoco|ni";
const NOT_ES_NEGATED = `(?<!\\b(?:${ES_NEGATION})\\b.*)`;
const UNSUBSCRIBE_ES = "(?:darme|dame|dar|denme|deme|de|que me den) de baja";
const REMOVE_NUMBER_ES = "(?:elimina|borra|saca|quita|elimine|borre|saque|quite|eliminen|borren|saquen|quiten) (?:mi|este) (?:numero|telefono)(?! (?:de|en|del)\\b)";
const REMOVE_ACCOUNT_ES = "(?:(?:borra|elimina|cierra|borre|elimine|cierre|borren|eliminen|cierren) (?:mi|mis|esta|este|estos|estas) (?:cuenta|datos|perfil|informacion)|quiero (?:borrar|eliminar|cerrar) (?:mi|mis|esta|este|estos|estas) (?:cuenta|datos|perfil|informacion))";
const ES_NEGATION_BEFORE_UNSUBSCRIBE = new RegExp(`\\b(?:${ES_NEGATION})\\b.*\\b(?:${UNSUBSCRIBE_ES}|${REMOVE_NUMBER_ES}|${REMOVE_ACCOUNT_ES})\\b`);
const LIKELY_ES = new RegExp(`^(?:no\\.? )?${FAVOR_DE_NO_ES}$|\\b(?:no me (?:escribas|escriba|escriban|mandes|mande|manden|envies|envie|envien|contactes|contacte|contacten|textees|textee|texteen|mensajees|llames|llame|llamen)|(?<!\\b(?:no|nunca|jamas) )de(?:ja|jen) de (?:escribirme|mandarme|enviarme|mensajearme|textearme|contactarme|llamarme)|(?<!\\b(?:no|nunca|jamas) )deje de (?:escribirme|mandarme|enviarme|textearme|contactarme|llamarme)|no (?:mas|quiero) mensajes|ya no (?:quiero|me) (?:mensajes|escriban|escriba|manden|mande|envien|envie)|${NOT_ES_NEGATED}\\b(?:${UNSUBSCRIBE_ES}|${REMOVE_NUMBER_ES})|${REMOVE_ME_ES}|numero equivocado|${STOP_RECEIVING_ES})\\b`);
const MSGS = "(?:texts?|texting|messages?|messaging|msgs?|sms|notifications?|spam)";
const DONT_SEND_ME = "(?:don't|do not|dont|pls don't|please don't) (?:ever )?send (?:me|us)\\b";
const SEND_QUANTITY = "(?:any(?: more| further)?|anymore|another|further)";
const SENT_SET = "(?:these|those|them|this|that)";
const SENT_MESSAGE = ` (?:(?:${SEND_QUANTITY} (?:of ${SENT_SET}|${MSGS})|${MSGS})\\b|anything\\b(?!(?: (?!else\\b|further\\b|anymore\\b|again\\b|ever\\b))\\w))`;
const STOP_RECEIVING = `(?:stop|quit|cease) (?:receiving|getting) (?:(?:these|the|your|any|any more|all) )?${MSGS}`;
const RECEIVING_REQUEST = `(?:(?:(?:i|we) (?:want|need) to|(?:i|we)(?:'d| would) like to) )?${STOP_RECEIVING}`;
const LIKELY_EN = new RegExp(`\\b(?:(?:stop|quit|cease) (?:texting|messaging|sending|contacting|writing|bothering)|${STOP_RECEIVING}|don't (?:ever )?(?:text|message|contact)|${DONT_SEND_ME}|do not (?:ever )?(?:text|message|contact|send)|never (?:ever )?(?:text|message|contact|send) (?:me|us)|no more (?:texts|messages|msgs)|take me off|remove me|unsubscribe me|leave me alone|opt (?:me )?out|i want out|(?:delete|remove|erase) (?:my|this) (?:number|account)|lose (?:my|this) number|wrong number|stop (?:it|this|pls|please)|please stop|pls stop|stop already)\\b`);
const TEXT_REFUSAL = new RegExp(`^(?:please |pls )?i (?:don't|do not|dont|no longer) want (?:to (?:get|receive) )?(?:(these|your|any more|anymore|any|more|the|those) )?${MSGS}(?: (anymore|any more))?(?: (?:please|pls|thanks|thank you))?$`);

function readsTextRefusal(clause: string): boolean {
  const match = TEXT_REFUSAL.exec(clause);
  return match !== null && textRefusalStops(match[1] !== undefined, match[2] !== undefined);
}

const BOUNDED_HEAD = `(?:${RECEIVING_REQUEST}|(?:don't|do not|dont|never|stop|quit|cease|no more|no)\\s+(?:ever\\s+)?(?:text|message|contact|msg|sms|send|texting|messaging|contacting|sending|getting|receiving|write to|email|texts|messages|msgs)(?:\\s+(?:me|us))?(?:\\s+(?:${SEND_QUANTITY}(?: of ${SENT_SET})?(?: ${MSGS})?|(?:${MSGS}|anything)))?)`;
const BOUNDED_TIME = "(?:(?:1[0-2]|[1-9])(?:\\s*[0-5]\\d)?\\s*(?:[ap] ?m)|(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(?:\\s+thirty)?\\s*(?:[ap] ?m)|(?:[01]?\\d|2[0-3])\\s+[0-5]\\d|(?:12\\s+)?(?:midnight|noon))";
const BARE_STOP_REMAINDER = /\b(?:stop|unsubscribe)\b(?!\s+(?:by|at|in|over|for)\b)/;

function clauseRefusalStops(clause: string, refuses: (value: string) => boolean, boundedText?: string): boolean {
  const hasRefusal = refuses(clause);
  const timeBounded = hasRefusal && (readClockBoundedRefusal(clause) !== undefined
    || (boundedText !== undefined && readClockBoundedRefusal(boundedText) !== undefined));
  return refusalStopsLine(hasRefusal, timeBounded);
}

function onlyTimeBoundedRefusal(clause: string, refuses: (value: string) => boolean, boundedText?: string): boolean {
  return refuses(clause) && (readClockBoundedRefusal(clause) !== undefined
    || (boundedText !== undefined && readClockBoundedRefusal(boundedText) !== undefined));
}

export type ClockBoundedRefusal = { kind: "save"; start?: number; end?: number } | { kind: "ask"; scoped: boolean };

const BOUNDED_LEAD = "(?:(?:hey|hi|hello|please|pls|seriously|ok|okay|listen|look|lol|haha|lmao|jk) )*(?:just kidding )?(?:i (?:already |just )?(?:said|told you) )?";
const BOUNDED_ES_HEAD = `(?:(?:por favor|porfavor) )?(?:(?:(?:ya )?no me (?:escribas|escriba|escriban|mandes|mande|manden|envies|envie|envien|contactes|contacte|contacten|textees|textee|texteen|mensajees)|de(?:ja|je|jen) de (?:escribirme|mandarme|enviarme|textearme|contactarme))(?: (?:mas )?mensajes)?|${STOP_RECEIVING_ES}|${FAVOR_DE_NO_ES})`;
const BOUNDED_REQUEST = `(?:${BOUNDED_LEAD}${BOUNDED_HEAD}|${BOUNDED_ES_HEAD})`;
const BOUND_ES_DIRECTION = "(?:despues|antes) de las?";
const BOUND_DIRECTION = `(after|before|${BOUND_ES_DIRECTION})`;
const CLOCK_BOUND = `${BOUND_DIRECTION}\\s+(${BOUNDED_TIME})\\b(.*)$`;
const BOUNDED_CLAUSE = new RegExp(`^${BOUNDED_REQUEST}\\s+${CLOCK_BOUND}`);
const SECOND_BOUND = new RegExp(`^\\s*(?:(?:or|and|o|y)\\s+)?(?:${BOUNDED_REQUEST}\\s+)?${CLOCK_BOUND}`);
const CLOCK_BOUNDED_ES = new RegExp(`^${BOUNDED_ES_HEAD} ${BOUND_ES_DIRECTION} ${BOUNDED_TIME}\\b`);
const ES_COURTESY_SUFFIX = "(?: (?:por favor|porfavor|gracias))*";
const TEMPORARY_ES = new RegExp(`^(?:${BOUNDED_ES_HEAD} por ahora|por ahora ${BOUNDED_ES_HEAD})${ES_COURTESY_SUFFIX}$`);
const AMBIGUOUS_CLOCK_ES = new RegExp(`^${BOUNDED_ES_HEAD} ${BOUND_ES_DIRECTION} (?:[01]?\\d|2[0-3])${ES_COURTESY_SUFFIX}$`);
const SPANISH_SCOPE_MARKER = new RegExp(`\\b(?:${BOUND_ES_DIRECTION}|por ahora)\\b`);
const BOUNDED_DIRECT_REPORTER = /^i (?:already |just )?(?:said|told you)$/;
const SPANISH_REPORTER_TAIL = /\b(?:dijo|dice|pidio|pregunto)(?: que)?$/;
const BOUNDED_JOKE = /\b(?:lol|haha|lmao|jk|just kidding)\b/;
const BOUNDED_COURTESY_WORD = "(?:please|pls|plz|thanks|thank you|thx|ty|ok|okay|por favor|porfavor|gracias)";
const BOUNDED_COURTESY = new RegExp(`^${BOUNDED_COURTESY_WORD}(?: ${BOUNDED_COURTESY_WORD})*$`);
const BOUNDED_COURTESY_TAG = / (?:ok|okay)$/;
const SCOPED_WINDOW = "(?:tonight|today|tomorrow|weekends?|weekdays?|mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|sundays?|(?:this|next) week|for now)";
const BOUNDED_SCOPED = new RegExp(`\\b${SCOPED_WINDOW}\\b`);
const BOUNDED_CONDITIONAL = /\b(?:if|when|unless|maybe|sometimes|in case)\b/;
const ALL_TIMES = /^(?:(?:or|and) )?(?:any ?time|ever|forever|never|at all)\b/;
const refusesAllTimes = (rest: string) => ALL_TIMES.test(rest) && !BOUNDED_SCOPED.test(rest) && !BOUNDED_CONDITIONAL.test(rest);
const RECEIVING_MENTION = new RegExp(`\\b${STOP_RECEIVING}\\b`);
const DIRECT_RECEIVING = `${BOUNDED_LEAD}${RECEIVING_REQUEST}`;
const CLOCK_RECEIVING = new RegExp(`^${DIRECT_RECEIVING} (?:after|before) ${BOUNDED_TIME}\\b`);
const TEMPORARY_RECEIVING = new RegExp(`^(?:${DIRECT_RECEIVING} ${SCOPED_WINDOW}|${SCOPED_WINDOW} ${DIRECT_RECEIVING})(?: ${BOUNDED_COURTESY_WORD})*$`);
const AMBIGUOUS_RECEIVING_CLOCK = new RegExp(`^${DIRECT_RECEIVING} (?:after|before) (?:[01]?\\d|2[0-3])(?: ${BOUNDED_COURTESY_WORD})*$`);
const AMBIGUOUS_BOUNDED = new RegExp(`^${BOUNDED_REQUEST}\\s+${BOUND_DIRECTION}\\s+(?:[01]?\\d|2[0-3])(?:\\s+(?:(?:or|and|o|y)\\s+)?(?:${BOUNDED_REQUEST}\\s+)?${BOUND_DIRECTION}\\s+(?:${BOUNDED_TIME}|(?:[01]?\\d|2[0-3])))?(?:\\s+${BOUNDED_COURTESY_WORD})*$`);

const UNBOUNDED_RECEIVING = new RegExp(`^${DIRECT_RECEIVING}$`);

interface ReceivingScope {
  kind: "clock" | "temporary" | "ambiguous_clock";
  statement: string;
  combinesNext: boolean;
}

function receivingScope(clause: string, previous?: string, next?: string): ReceivingScope | undefined {
  const combinesNext = !!next && UNBOUNDED_RECEIVING.test(clause);
  const statement = combinesNext ? `${clause} ${next}` : clause;
  if (CLOCK_RECEIVING.test(statement)) return { kind: "clock", statement, combinesNext };
  if (TEMPORARY_RECEIVING.test(statement)) return { kind: "temporary", statement, combinesNext };
  if (previous !== undefined && TEMPORARY_RECEIVING.test(`${previous} ${clause}`)) {
    return { kind: "temporary", statement: clause, combinesNext: false };
  }
  if (AMBIGUOUS_RECEIVING_CLOCK.test(statement)) return { kind: "ambiguous_clock", statement, combinesNext };
}

function spanishRefusalScope(clause: string, previous?: string): "clock" | "temporary" | "ambiguous_clock" | undefined {
  if (CLOCK_BOUNDED_ES.test(clause)) return "clock";
  if (TEMPORARY_ES.test(clause) || (previous === "por ahora" && TEMPORARY_ES.test(`${previous} ${clause}`))) return "temporary";
  return AMBIGUOUS_CLOCK_ES.test(clause) ? "ambiguous_clock" : undefined;
}

function boundedHour(time: string): { hour: number; whole: boolean } {
  if (/^(?:12\s+)?midnight$/.test(time.trim())) return { hour: 0, whole: true };
  if (/^(?:12\s+)?noon$/.test(time.trim())) return { hour: 12, whole: true };
  const spelled = /^(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(\s+thirty)?\s*([ap]) ?m$/.exec(time.trim());
  if (spelled) {
    const hourWord = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"].indexOf(spelled[1]!) + 1;
    return { hour: (hourWord % 12) + (spelled[3] === "p" ? 12 : 0) + (spelled[2] ? 0.5 : 0), whole: true };
  }
  const meridiem = /^(1[0-2]|[1-9])(?:\s*([0-5]\d))?\s*([ap]) ?m$/.exec(time.trim());
  if (meridiem) {
    const mins = meridiem[2];
    const hour = (Number(meridiem[1]) % 12) + (meridiem[3] === "p" ? 12 : 0) + (mins === "30" ? 0.5 : 0);
    return { hour, whole: mins === undefined || mins === "00" || mins === "30" };
  }
  const military = /^([01]?\d|2[0-3])\s+([0-5]\d)$/.exec(time.trim())!;
  const mins = military[2]!;
  return { hour: Number(military[1]) + (mins === "30" ? 0.5 : 0), whole: mins === "00" || mins === "30" };
}

function boundedClauseRefuses(clause: string): boolean {
  if (!clause || NEGATED_OPT_OUT.test(clause)) return false;
  return readsTextRefusal(clause) || LIKELY_EN.test(clause) || LIKELY_ES.test(clause)
    || OPT_OUT_EN.some(r => r.test(clause)) || OPT_OUT_ES.some(r => r.test(clause)) || BARE_STOP_REMAINDER.test(clause);
}

export function readClockBoundedRefusal(text: string): ClockBoundedRefusal | undefined {
  const norm = (s: string) => foldKeywordText(s).toLowerCase().replace(/[^\p{L}\p{N}' ]+/gu, " ").replace(/\s+/g, " ").trim();
  const bounds: { start?: number; end?: number } = {};
  let found = false;
  let askWhole = false;
  let askScoped = false;
  let hasScopedRefusal = false;
  for (const { text: sentence, question } of splitOptOutParts(text, OPT_OUT_SENTENCE)) {
    if ((question && !BOUNDED_COURTESY_TAG.test(norm(sentence))) || /["“”«»]/.test(sentence) || /^\s*['‘]/.test(sentence)) continue;
    const clauses = sentence.split(/[,;]/).map(norm);
    const scopes = clauses.map((clause, index) => receivingScope(clause, clauses[index - 1], clauses[index + 1]));
    const spanishScopes = clauses.map((clause, index) => spanishRefusalScope(clause, clauses[index - 1]));
    const reported = clauses.map((_, index) => isIndirectReporter(clauses[index - 1] ?? ""));
    const boundedIndex = clauses.findIndex((clause, index) => !reported[index]
      && (BOUNDED_CLAUSE.test(clause) || scopes[index] !== undefined || spanishScopes[index] !== undefined || AMBIGUOUS_BOUNDED.test(clause)));
    if (boundedIndex === -1) {
      if (hasScopedRefusal && isStopKeyword(sentence)) return undefined;
      if (clauses.some((clause, index) => boundedClauseRefuses(clause)
        && !/\b(?:said|says|told|asked)\b/.test(clause)
        && !reported[index])) return undefined;
      continue;
    }
    const receivingClock = scopes[boundedIndex]?.kind === "clock";
    const spanishClock = spanishScopes[boundedIndex] === "clock";
    hasScopedRefusal ||= scopes[boundedIndex] !== undefined || spanishScopes[boundedIndex] !== undefined;
    for (const clause of clauses.slice(0, boundedIndex)) {
      if (!clause) continue;
      if (/\b(?:said|says|told|asked)\b/.test(clause) && !BOUNDED_DIRECT_REPORTER.test(clause)) return undefined;
      if (boundedClauseRefuses(clause)) return undefined;
      if (BOUNDED_SCOPED.test(clause) || BOUNDED_CONDITIONAL.test(clause) || (spanishClock && !BOUNDED_COURTESY.test(clause))) askScoped = true;
      if (BOUNDED_JOKE.test(clause)) askWhole = true;
    }
    found = true;
    for (const [index, clause] of clauses.slice(boundedIndex).entries()) {
      if (reported[boundedIndex + index]) continue;
      const scope = scopes[boundedIndex + index];
      if (index > 0 && scopes[boundedIndex + index - 1]?.combinesNext) continue;
      const kind = scope?.kind ?? spanishScopes[boundedIndex + index] ?? (AMBIGUOUS_BOUNDED.test(clause) ? "ambiguous_clock" : undefined);
      if (kind === "temporary") {
        askScoped = true;
        continue;
      }
      if (kind === "ambiguous_clock") {
        askWhole = true;
        continue;
      }
      const match = BOUNDED_CLAUSE.exec(scope?.statement ?? clause) ?? ((receivingClock || spanishClock) && index > 0 ? SECOND_BOUND.exec(clause) : null);
      if (!match) {
        if (boundedClauseRefuses(clause) || refusesAllTimes(clause)) return undefined;
        if (BOUNDED_SCOPED.test(clause) || BOUNDED_CONDITIONAL.test(clause) || (spanishClock && !BOUNDED_COURTESY.test(clause))) askScoped = true;
        if (BOUNDED_JOKE.test(clause)) askWhole = true;
        continue;
      }
      if (BOUNDED_JOKE.test(clause)) askWhole = true;
      const stated: [string, string][] = [[match[1]!, match[2]!]];
      let tail = match[3]!.trim();
      let second = SECOND_BOUND.exec(tail);
      while (second) {
        stated.push([second[1]!, second[2]!]);
        tail = second[3]!.trim();
        second = SECOND_BOUND.exec(tail);
      }
      for (const [direction, time] of stated) {
        const { hour, whole } = boundedHour(time);
        if (!whole) askWhole = true;
        const key = direction === "after" || direction.startsWith("despues") ? "start" : "end";
        if (bounds[key] !== undefined && bounds[key] !== hour) askWhole = true;
        bounds[key] = hour;
      }
      if (boundedClauseRefuses(tail) || refusesAllTimes(tail)) return undefined;
      if (BOUNDED_SCOPED.test(tail) || BOUNDED_CONDITIONAL.test(tail)) askScoped = true;
      else if (tail && !BOUNDED_COURTESY.test(tail)) askWhole = true;
    }
  }
  if (!found) return undefined;
  if (askScoped) return { kind: "ask", scoped: true };
  if (askWhole) return { kind: "ask", scoped: false };
  return { kind: "save", ...bounds };
}

// A negated STOP applies to its own clause. It must not suppress another explicit STOP.
const NEGATED_OPT_OUT = /\b(?:(?:don't|dont|do not|never|won't|wont|can't|cant|cannot|not)\s+(?:want (?:you )?to\s+)?)\b(?:stop|quit|cease|unsubscribe|remove|delete|lose|erase|opt)\b|\bstop (?:by|at|in|over|for|on by)\b/;
const REPORTED_OR_INSTRUCTIONAL_STOP = new RegExp(`\\b(?:said|says|told|asked) (?:me )?(?:to )?["']?(?:stop|quit|cease|unsubscribe|remove|delete|lose|erase|opt out|${DONT_SEND_ME})\\b|\\bhow (?:do|can) i (?:stop|quit|cease|unsubscribe|remove|delete|lose|erase|opt out)\\b|\\b(?:dijo|dice|pidio|pregunto)(?: que)? ["']?(?:para|basta|alto|borra|elimina|cierra|saca|quita|borre|elimine|cierre|saque|quite|borren|eliminen|cierren)\\b`);
const SEND_STATEMENT = new RegExp(`\\b(?:you|u|y'all|yall|they|she|he|it) (?:${DONT_SEND_ME}|never (?:ever )?send (?:me|us)\\b)`);
const STOP_REQUEST_SUBJECT = /\b([\w']+ )?([\w']+ )?([\w']+) (?:want(?:s|ed)?|need(?:s|ed)?|ask(?:s|ed)?|tells?|told) (?:\w+ )?to (?:stop|quit|cease)\b/;
const SPEAKER_OR_ADDRESSEE = new Set(["i", "we", "you", "u", "it", "yall", "y'all"]);
const SERVICE_SUBJECT = new Set(["app", "agent", "assistant", "bot", "network", "service", "site", "system", "platform"]);
const ADDRESSED_SERVICE = new Set(["your", "ur", "this"]);
const THIRD_PARTY = new Set(["she", "he", "they"]);

function isThirdPersonStopRequest(clause: string): boolean {
  const subject = STOP_REQUEST_SUBJECT.exec(clause);
  if (subject === null) return false;
  const words = subject.slice(1, 4).filter((word): word is string => word !== undefined).map(word => word.trim());
  const addressedService = words.join(" ") === "the network" || (words.length === 1 && words[0] === "this")
    || (ADDRESSED_SERVICE.has(words[0]!) && SERVICE_SUBJECT.has(subject[3]!));
  return words.some(word => THIRD_PARTY.has(word)) ||
    (!words.some(word => SPEAKER_OR_ADDRESSEE.has(word)) && !addressedService);
}
const REPORTED_BOUNDED_REFUSAL = new RegExp(`\\b(?:said|says|told|asked)\\b[^.!?]*\\b${BOUNDED_HEAD}\\s+(?:after|before)\\s+${BOUNDED_TIME}\\b`);
// A question about the words "unsubscribe" and "opt out" (what they mean, how or where they work, whether
// to use them, what happens after) names the words. That clause loses the words before the rows read it,
// so a request in the clause stands. A question that puts "you" before the word or the person after it
// is a request and keeps its words.
const OPT_OUT_WORD = "(?:unsubscribe|opt (?:me )?out)";
const OPT_OUT_WORD_GLOBAL = new RegExp(`\\b${OPT_OUT_WORD}\\b`, "g");
const QUESTION_ABOUT_OPT_OUT_WORD = new RegExp(`\\b(?:(?:how|what|where|when|why|which)(?:'s| is| are| was| were)? (?:(?!you\\b)\\w+ ){0,3}?|(?:is|are|was|were) (?:\\w+ ){0,2}?|(?:should|shall|must|might) i (?:(?!you\\b)\\w+ ){0,5}?|if i (?:(?!you\\b)\\w+ ){0,5}?|do i (?:have|need) to (?:(?!you\\b)\\w+ ){0,5}?)${OPT_OUT_WORD}\\b(?! (?:me|us|my number|this number)\\b)`);
const OPT_OUT_SENTENCE = /[.!?\n]+/y;
const OPT_OUT_CLAUSE = /[,;.!?\n]+|\b(?:but|however|though|so)\b/iy;
const OPT_OUT_COORDINATION = /\band\b/i;
const LEAVE_COURTESY = / (?:please|pls|plz|thanks|thx|ty|thank you|now|right now|rn|for now|for good|asap|today|immediately)$/;

interface AppLeaveName {
  name: string;
  ambiguousArticle: boolean;
}

export function readAppLeaveName(text: string): AppLeaveName | undefined {
  const folded = foldKeywordText(text).toLowerCase().replace(/[^\p{L}\p{N}. ]+/gu, " ").replace(/\s+/g, " ").trim().replace(/\.$/, "");
  const m = /^(?:(?:ok|okay|hey|yes|yeah) )?(?:please |pls |plz )?(?:(?:(?:i (?:want|need) to|i wanna|i d like to|id like to) )?(leave|quit|exit|stop|cancel|unsubscribe(?: from| me from)?|remove me from|take me off|get me out of|i want out of)|(?:can|could) you (?:please )?(remove me from|unsubscribe me from|take me off)) (.+)$/.exec(folded);
  if (!m) return undefined;
  const verb = (m[1] ?? m[2])!;
  const app = m[3]!;
  const ambiguousArticle = app.startsWith("the ") && !verb.startsWith("unsubscribe");
  let name = app.replace(/^the /, "").trim();
  for (let i = 0; i < 3; i++) {
    const next = name.replace(LEAVE_COURTESY, "").trim().replace(/\.$/, "").replace(/ app$/, "");
    if (next === name) break;
    name = next;
  }
  // “Remove me from love” pauses matching. A public site or an explicit “app” names the membership to leave.
  if (verb === "remove me from" && isDomainId(name) && !/\bapp\b/.test(app)) return undefined;
  return { name, ambiguousArticle };
}

export function appLeaveNamesDomain(leave: AppLeaveName, domain: string): boolean {
  return leave.name === domain || (domain.includes(".") && (leave.name === `www.${domain}`
    || matchesSpokenAppDomain(leave.name, domain.replaceAll(".", " "), domain.replaceAll(".", " dot "), leave.ambiguousArticle)));
}

function readStopConjunct(clause: string, startsStop: (clause: string) => boolean): StopConjunct {
  const command = clause.replace(/^(?:please|pls) /, "");
  const negated = NEGATED_OPT_OUT.exec(command);
  if (negated) {
    if (negated.index !== 0 && command.slice(0, negated.index) !== "i ") return "OtherClause";
    const complement = command.slice(negated.index + negated[0].length).trim().toUpperCase();
    return complement && !ONLY_STOP_COURTESY.test(complement) ? "CompleteNegation" : "IncompleteNegation";
  }
  return startsStop(command) ? "ExplicitStop" : "OtherClause";
}

function isDirectReportedStop(clause: string): boolean {
  return /^i (?:(?:already|just) )?said /.test(clause);
}

function isDirectReporter(clause: string): boolean {
  return /^i (?:(?:already|just) )?(?:said|told you)\b/.test(clause);
}

interface OptOutPart {
  text: string;
  sentenceStart: boolean;
  sentenceEnd: boolean;
  question: boolean;
}

const dottedMeridiemDot = (before: string, after: string) =>
  (/\d\s*[ap]$/i.test(before) && /^ ?m\b/i.test(after)) || /\d\s*[ap]\. ?m$/i.test(before);

function splitOptOutParts(text: string, separator = OPT_OUT_CLAUSE): OptOutPart[] {
  const parts: OptOutPart[] = [];
  let start = 0;
  let firstPart = 0;
  let closingQuote: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const apostrophe = ch === "'" || ch === "’";
    const followsWord = apostrophe && /[\p{L}\p{N}]/u.test(text[i - 1] ?? "");
    if (closingQuote) {
      if (ch === closingQuote && !(followsWord && /[\p{L}\p{N}]/u.test(text[i + 1] ?? ""))) closingQuote = undefined;
      continue;
    }
    if (ch === '"' || ch === "“" || ch === "«" || ch === "‘" || (ch === "'" && !followsWord)) {
      closingQuote = ch === "“" ? "”" : ch === "«" ? "»" : ch === "‘" ? "’" : ch;
      continue;
    }
    if (ch === "." && dottedMeridiemDot(text.slice(start, i), text.slice(i + 1))) continue;
    separator.lastIndex = i;
    const m = separator.exec(text);
    if (!m) continue;
    const sentenceEnd = /[.!?\n]/.test(m[0]);
    const question = m[0].includes("?");
    parts.push({ text: text.slice(start, i), sentenceStart: parts.length === firstPart, sentenceEnd, question });
    if (question) for (const part of parts.slice(firstPart)) part.question = true;
    if (sentenceEnd) firstPart = parts.length;
    i += m[0].length - 1;
    start = i + 1;
  }
  parts.push({ text: text.slice(start), sentenceStart: parts.length === firstPart, sentenceEnd: true, question: false });
  return parts;
}

const REPORTER_TAIL = /\b(?:said|says|told(?: me)?|asked(?: me)?)(?: to)?$/;
const DIRECT_REPORTER_TAIL = /^i (?:(?:already|just) )?said$/;

function isIndirectReporter(clause: string): boolean {
  return SPANISH_REPORTER_TAIL.test(clause) || (REPORTER_TAIL.test(clause) && !BOUNDED_DIRECT_REPORTER.test(clause));
}

function optOutClauses(
  text: string,
  norm: (value: string) => string,
  startsStop: (clause: string) => boolean,
  isLeave: (part: string) => boolean = () => false,
): { text: string; exactStop: boolean }[] {
  const t = norm(text);
  const hasNegated = NEGATED_OPT_OUT.test(t) || ES_NEGATION_BEFORE_UNSUBSCRIBE.test(t);
  const hasReported = (REPORTED_OR_INSTRUCTIONAL_STOP.test(t) && !isDirectReportedStop(t))
    || QUESTION_ABOUT_OPT_OUT_WORD.test(t)
    || (REPORTED_BOUNDED_REFUSAL.test(t) && !isDirectReporter(t)) || isThirdPersonStopRequest(t) || SEND_STATEMENT.test(t);
  const receiving = RECEIVING_MENTION.test(t);
  const mayHaveSpanishScope = SPANISH_SCOPE_MARKER.test(t);
  if (!hasNegated && !hasReported && !receiving && !mayHaveSpanishScope) return [{ text: t, exactStop: false }];
  const parts = splitOptOutParts(text);
  const normalized = parts.map(part => norm(part.text));
  const spanishScopes = mayHaveSpanishScope ? parts.map((part, index) =>
    spanishRefusalScope(normalized[index]!, part.sentenceStart ? undefined : normalized[index - 1])) : [];
  const hasSpanishScope = spanishScopes.some(scope => scope !== undefined);
  if ((receiving || hasSpanishScope) && splitOptOutParts(text, OPT_OUT_SENTENCE)
    .some(({ text: sentence, question }) => !question && stopStatementIsDirect(sentence) && isStopKeyword(sentence))) {
    return [{ text: t, exactStop: true }];
  }
  return parts.flatMap(({text: part, sentenceStart, sentenceEnd, question}, i) => {
    if ((receiving || mayHaveSpanishScope) && (question || !stopStatementIsDirect(part))) return [];
    if (spanishScopes[i] === "temporary" || spanishScopes[i] === "ambiguous_clock") return [];
    if (isLeave(part)) return [];
    const clause = normalized[i]!;
    if (receiving && receivingScope(clause, sentenceStart ? undefined : normalized[i - 1],
      sentenceEnd ? undefined : normalized[i + 1])) return [];
    if (i > 0) {
      const prev = normalized[i - 1]!;
      if ((REPORTER_TAIL.test(prev) && !DIRECT_REPORTER_TAIL.test(prev))
        || (!sentenceStart && (receiving || mayHaveSpanishScope) && SPANISH_REPORTER_TAIL.test(prev))) return [];
    }
    if (!clause) return [];
    if ((REPORTED_OR_INSTRUCTIONAL_STOP.test(clause) && !isDirectReportedStop(clause))
      || (REPORTED_BOUNDED_REFUSAL.test(clause) && !isDirectReporter(clause)) || isThirdPersonStopRequest(clause)
      || SEND_STATEMENT.exec(clause)?.index === 0) return [];
    if (QUESTION_ABOUT_OPT_OUT_WORD.test(clause)) return [{ text: clause.replace(OPT_OUT_WORD_GLOBAL, " "), exactStop: false }];
    if (!NEGATED_OPT_OUT.test(clause)) return [{text: clause, exactStop: false}];
    const [first, last, ...rest] = part.split(OPT_OUT_COORDINATION).map(norm);
    if (!first || !last || rest.length) return [];
    const result = coordinatedStopClause(readStopConjunct(first, startsStop), readStopConjunct(last, startsStop));
    if (result === "FirstStops") return [{text: first, exactStop: false}];
    return result === "LastStops" ? [{text: last, exactStop: false}] : [];
  });
}

/**
 * Does `text` ask us to stop messaging? Exact keywords as the whole message are "exact"; free-text
 * requests ("please stop texting me", "no me escribas más") are "likely". Quoted or reported speech
 * ("my friend said stop") and questions about stopping ("how do I stop?") are "none".
 */
export function parseOptOut(text: string, o: { apps?: readonly string[] } = {}): OptOutReading {
  const raw = text ?? "";
  const norm = (s: string) => normalize(s).replace(/[^a-z0-9.' -]/g, " ").replace(/\s+/g, " ").replace(/[. ]+$/, "").trim();
  const t = norm(raw);
  const courtesyLang = stopCourtesyLanguage(keywordKey(raw));
  const lang = courtesyLang ?? (LIKELY_ES.test(t) || EXACT_ES.test(t) ? "es" : "en");
  if (EXACT_EN.test(t) || EXACT_ES.test(t)) return { match: "exact", scope: "all", lang };
  const stopStatement = readSharedLineStopStatement(raw);
  if (stopStatement !== undefined) return { match: stopStatement ? "likely" : "none", scope: "all", lang };
  if (/^stop (?:it|this)\b.*\b(?:love|lol|haha|lmao|omg|amazing|cute|funny|so good|too good)\b/.test(t)) return { match: "none", scope: "all", lang };
  // "leave love" / "stop love": one app only (when the caller names its apps).
  const leave = o.apps?.length ? readAppLeaveName(raw) : undefined;
  const app = t.match(/^(?:leave|stop|quit|salir de|dejar) ([a-z0-9.]+)$/)?.[1];
  if (o.apps?.some(a => {
    const domain = a.toLowerCase();
    const id = domain.split(".")[0];
    const canonical = toAppId(id);
    return (leave && (appLeaveNamesDomain(leave, domain) || leave.name === id || (canonical && toAppId(leave.name) === canonical)))
      || (app && (domain === app || id === app.split(".")[0]));
  })) return { match: "likely", scope: "app", lang };
  const clauses = optOutClauses(raw, norm, clause => readsTextRefusal(clause)
    || LIKELY_EN.exec(clause)?.index === 0 || LIKELY_ES.exec(clause)?.index === 0);
  if (clauses.some(clause => clause.exactStop || clauseRefusalStops(clause.text, value => readsTextRefusal(value) || LIKELY_EN.test(value) || LIKELY_ES.test(value), raw))) return { match: "likely", scope: "all", lang };
  const boundedOnly = clauses.length === 1
    && onlyTimeBoundedRefusal(clauses[0]!.text, value => readsTextRefusal(value) || LIKELY_EN.test(value) || LIKELY_ES.test(value), raw);
  if (!boundedOnly && clauses.length === 1 && clauses[0]!.text === t && courtesyLang && !/\?\s*$/.test(raw.trim())) return { match: "likely", scope: "all", lang };
  if (!boundedOnly && clauses.length === 1 && clauses[0]!.text === t && (/^(?:stop|unsubscribe|para|basta)\b/.test(t) || /\b(?:stop|unsubscribe)$/.test(t)) && !/\?\s*$/.test(raw.trim())) return { match: "likely", scope: "all", lang };
  return { match: "none", scope: "all", lang };
}

// ------------------------------------------------------------------------------------ carrier keywords

/**
 * The one STOP / HELP / START keyword table (CTIA conventions). Every consumer reads it: the platform
 * consent ledger (platform/src/consent.ts detectKeyword, which adds the polite and Spanish stops and
 * the free-text reading below) and the simulated channel (sim/src/channel.ts). "YES" is deliberately
 * not an opt-in keyword: members answer "yes" to opportunities all the time.
 */
export const KEYWORDS = {
  stopAll: ["STOP ALL", "STOPALL"],
  stop: ["STOP", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "REVOKE", "OPTOUT", "OPT OUT"],
  /** "STOP PLEASE", "PLEASE STOP": a stop with a courtesy word (the platform ledger). */
  stopPolite: ["STOP PLEASE", "PLEASE STOP"],
  stopTail: ["PLEASE", "PLS", "PLZ", "NOW", "OK", "OKAY", "JUST", "ALREADY", "THANKS", "THANK YOU", "THX", "TY", "RN", "ASAP", "RIGHT NOW", "IMMEDIATELY", "FOR REAL"],
  stopTailEs: ["YA", "POR FAVOR", "PORFAVOR", "PLEASE", "PLS", "GRACIAS", "AHORA", "AHORA MISMO", "DE UNA VEZ"],
  /** Spanish whole-message opt-outs, accents folded. */
  stopEs: ["PARA", "PARAR", "ALTO", "BASTA", "BAJA", "CANCELAR", "DETENER", "NO MAS", "NO MAS MENSAJES"],
  start: ["START", "UNSTOP", "SUBSCRIBE", "RESUME"],
  help: ["HELP", "INFO"],
} as const;

const EXACT_STOP_WORDS = new Set<string>([...KEYWORDS.stop, ...KEYWORDS.stopEs, ...KEYWORDS.stopAll, ...KEYWORDS.stopPolite]);

function isStopKeyword(text: string): boolean {
  const key = keywordKey(text);
  return EXACT_STOP_WORDS.has(key) || stopCourtesyLanguage(key) !== undefined;
}

const STOP_TAIL = `(?:${KEYWORDS.stopTail.join("|")})`;
const ONLY_STOP_COURTESY = new RegExp(`^${STOP_TAIL}(?: ${STOP_TAIL})*$`);
const STOP_WITH_COURTESY = stopWithCourtesyPattern(KEYWORDS.stop, STOP_TAIL);
const SPANISH_STOP_WITH_COURTESY = stopWithCourtesyPattern(KEYWORDS.stopEs, `(?:${KEYWORDS.stopTailEs.join("|")})`);

function stopWithCourtesyPattern(commands: readonly string[], tail: string): RegExp {
  const head = `(?:${commands.filter(stopWordAllowsCourtesy).join("|")})`;
  return new RegExp(`^(?:${tail} )*${head}(?:(?: ${tail})* ${head})*(?: ${tail})*$`);
}

export function stopCourtesyLanguage(key: string): OptOutReading["lang"] | undefined {
  if (STOP_WITH_COURTESY.test(key)) return "en";
  if (SPANISH_STOP_WITH_COURTESY.test(key)) return "es";
  return undefined;
}

/** The carrier compliance copy for STOP and HELP on the Network's line. */
export const STOP_CONFIRMATION = "You're unsubscribed from The Network and won't get more messages here. Reply start to resume.";
export const HELP_TEXT = "The Network: an AI that connects you with people for friends, dates, and work. Reply STOP to opt out. Msg&data rates may apply.";

/** NFKC, no zero-width characters, no accents, straight apostrophes. */
export const foldKeywordText = (text: string) =>
  text.normalize("NFKC").replace(/\p{Cf}/gu, "").normalize("NFD").replace(/\p{M}+/gu, "").replace(/[‘’ʼ]/g, "'");

/** A whole message as a keyword key: folded, punctuation and emoji dropped, spaces collapsed, upper case ("Stop." -> "STOP"). */
export const keywordKey = (text: string) => foldKeywordText(text).replace(/[^\p{L}\p{N} ]+/gu, " ").replace(/\s+/g, " ").trim().toUpperCase();

// Reasonable means (TCPA): a person may opt out in their own words, in English or Spanish. A short
// message that clearly asks the sender to stop texting is a STOP. A sentence about something else
// ("cancel the date", "can you stop by at 7", "don't stop texting me") is not. This is the strict
// reading the consent ledger acts on; `parseOptOut` above is the conversational reading (it also
// reports "likely" for looser phrasings the agent should confirm).
const REPEATED_STOP_STATEMENT = /^(?:stop[!.,;]+\s*)?i (?:(?:already|just) )?(?:said|told you to) (?:stop|["']stop["'])(?:[, ]+(?:please|pls|thanks|thank you))?$/;
const PERMANENT_STOP_STATEMENT = /^(?:(?:please|pls)[, ]+)?(?:i (?:(?:already|just) )?said )?i (?:never(?: ever)? want to hear (?:anything )?from you(?: again)?|(?:don't|do not|dont) want to hear (?:anything )?from you (?:again|anymore|any more|ever))(?:[, ]+(?:please|pls|thanks|thank you))?$/;

export function stopStatementIsDirect(text: string): boolean {
  return !/^\s*["'“”«»]|\?/.test(foldKeywordText(text));
}

function readSharedLineStopStatement(text: string): boolean | undefined {
  const folded = foldKeywordText(text).toLowerCase().replace(/\s+/g, " ").trim();
  // Keep the raw envelope for authority. Remove it only when identifying a rejected candidate.
  const statement = folded.replace(/[.!?]+$/, "").replace(/^["'“«](.*)["'”»]$/, "$1").trim().replace(/[.!?]+$/, "");
  const repeated = REPEATED_STOP_STATEMENT.test(statement);
  const permanent = PERMANENT_STOP_STATEMENT.test(statement);
  if (!repeated && !permanent) return undefined;
  return sharedLineStopStatementStops(stopStatementIsDirect(text), repeated, permanent);
}

export function isDirectSharedLineStop(text: string): boolean {
  return readSharedLineStopStatement(text) === true;
}

const ME = "(?:me|us|this number|my number)";
const ACCOUNT_REMOVAL_LEAD = "(?:(?:please|pls|plz|just|stop|ok|okay|yes|yeah|so|and|also|then|now|actually) )*(?:i (?:want|need) you to (?:please |just )?|i(?:'d| would) like (?:you )?to |i (?:want|need) to )?";
const ACCOUNT_REMOVAL_TAIL = "(?: (?:please|pls|plz|now|right now|asap|today|immediately|thanks|thank you|thx|ty|too|already|for good|permanently|completely))*$";
const OPT_OUT_EN: RegExp[] = [
  new RegExp(`\\b(?:stop|quit|cease) (?:texting|messaging|contacting|sending|bothering|spamming|writing to|emailing|calling) ${ME}\\b`),
  new RegExp(`\\bstop (?:sending (?:me |us |these |the |your |all )?|the |these |your |all |all the |all these |all of these )${MSGS}\\b`),
  new RegExp(`\\b${STOP_RECEIVING}\\b`),
  new RegExp(`\\b(?:stop|quit|cease|no more|enough) ${MSGS}\\b`),
  /^(?:please |pls )?(?:stop|no more|enough) (?:calls|phone calls|robocalls)(?: (?:please|pls|thanks|thank you))*$/,
  /^(?:please |pls )?(?:don't|do not|dont|never) (?:ever )?call (?:me|us)(?: (?:again|anymore|any more|ever again))?(?: (?:please|pls|thanks|thank you))*$/,
  /\bunsubscribe\b/,
  /\bopt (?:me )?out\b/,
  new RegExp(`\\b(?:remove|take) ${ME} (?:off|from) (?:your|this|these|those|that|the|all of these|all of those|all|every|ur) (?:list|lists|texts?|messages|contacts)\\b`),
  /\b(?:remove|delete|lose|erase) (?:my|this) (?:number|phone number|info|contact)\b/,
  new RegExp(`^${ACCOUNT_REMOVAL_LEAD}(?:cancel|delete|remove|erase|close|deactivate|wipe|end) (?:all (?:of )?)?(?:my|this) (?:whole |entire )?(?:account|profile|data|subscriptions?|memberships?)${ACCOUNT_REMOVAL_TAIL}`),
  /^(?:please |pls )?i (?:just )?want out(?: of (?:this|(?:this|the|your) list))?(?: (?:please|pls|now|already))*$/,
  new RegExp(`^${ACCOUNT_REMOVAL_LEAD}(?:delete|erase|remove|wipe) everything (?:about me|you have on me)${ACCOUNT_REMOVAL_TAIL}`),
  new RegExp(`^${ACCOUNT_REMOVAL_LEAD}(?:(?:forget|wipe) (?:my|this) (?:number|phone number|info|contact|details)|(?:delete|remove) my details)${ACCOUNT_REMOVAL_TAIL}`),
  new RegExp(`\\b(?:don't|do not|dont|pls don't|please don't|never) (?:text|message|contact|msg|sms|write to|email) ${ME}\\b`),
  /^(?:please |pls )?(?:don't|do not|dont|never) (?:ever )?(?:text|message|contact|msg|sms|write to|email) (?:me|us)(?: (?:again|anymore|any more|ever again))?(?: (?:please|pls|thanks|thank you))*$/,
  new RegExp(`\\b${DONT_SEND_ME}${SENT_MESSAGE}`),
  /\bleave me alone\b/,
  /\bwrong number\b/,
  // "remove me", "take me off", "take me off the list" on their own.
  /^(?:please |pls )?(?:remove|take) me(?: off| out)?(?: (?:the|your|this) list)?(?: please| pls)?$/,
];
const OPT_OUT_ES: RegExp[] = [
  /(?<!\b(?:no|nunca|jamas) )\b(?:deja|dejen|deje) de (?:enviarme|mandarme|escribirme|textearme|contactarme)\b/,
  /^(?:por favor |porfavor )?(?:deja|dejen|deje) de (?:llamarme|molestarme)(?: (?:por favor|porfavor|gracias|ahora|ya))*$/,
  /\bno (?:me )?(?:envies|envie|envien|mandes|mande|manden|escribas|escriba|escriban|contactes|contacte) mas\b/,
  /^(?:por favor |porfavor )?no me (?:escribas|escriba|escriban|mandes|mande|manden|envies|envie|envien|contactes|contacte|contacten|textees|textee|texteen|llames|llame|llamen)(?: (?:mas|nunca|jamas))?(?: (?:por favor|porfavor|gracias|ya))*$/,
  new RegExp(`^(?:no )?${FAVOR_DE_NO_ES}$`),
  /\bno (?:me )?(?:envies|envie|envien|mandes|mande|manden) (?:mas )?mensajes\b/,
  /\bno quiero (?:recibir )?(?:mas )?mensajes\b/,
  new RegExp(`\\b${STOP_RECEIVING_ES}\\b`),
  new RegExp(`${NOT_ES_NEGATED}\\b${UNSUBSCRIBE_ES}\\b`),
  new RegExp(`\\b${REMOVE_ME_ES}\\b`),
  new RegExp(`${NOT_ES_NEGATED}\\b${REMOVE_NUMBER_ES}\\b`),
  new RegExp(`^(?:por favor |porfavor )?${REMOVE_ACCOUNT_ES}(?: (?:por favor|porfavor|gracias|ahora|ya))*$`),
  /\bya no me (?:escribas|escriba|escriban|envies|envie|mandes|mande)\b/,
  /\bno mas mensajes\b/,
  /\bnumero equivocado\b/,
];

/**
 * True when a short message asks, in the person's own words, to stop getting texts. `isLeave`: a
 * caller's per-app leave reading ("unsubscribe from career", "stop love"), which is a leave of that app
 * only, never a stop of everything.
 */
export function optOutPhrase(text: string, isLeave: (text: string) => boolean = () => false): boolean {
  const norm = (s: string) => foldKeywordText(s).toLowerCase().replace(/[^\p{L}\p{N}' ]+/gu, " ").replace(/\s+/g, " ").trim();
  const t = norm(text);
  if (!t || t.length > 160 || isLeave(text)) return false;
  const stopStatement = readSharedLineStopStatement(text);
  if (stopStatement !== undefined) return stopStatement;
  const startsStop = (clause: string) => !isLeave(clause)
    && (readsTextRefusal(clause) || OPT_OUT_EN.some(r => r.exec(clause)?.index === 0) || OPT_OUT_ES.some(r => r.exec(clause)?.index === 0));
  return optOutClauses(text, norm, startsStop, isLeave).some(clause =>
    clause.exactStop || clauseRefusalStops(clause.text, value => readsTextRefusal(value) || OPT_OUT_EN.some(r => r.test(value)) || OPT_OUT_ES.some(r => r.test(value)), text),
  );
}
