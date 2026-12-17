import type { AppId, MemberId } from "@thenetwork/core";
import { publicSignupUsesBrowser } from "../../core/src/generated/siteEnrollment.ts";

export type InviteRelationship = "friend" | "coworker" | "roommate" | "family";
export type InviteDepth = "met_once" | "somewhat" | "well";
export type InviteReviewReason = "weak_vouch" | "burst" | "risk_language";

export interface MemberInviteEvidence {
  durationMonths: number;
  depth: InviteDepth;
}

export interface MemberInviteRequest extends MemberInviteEvidence {
  inviterId: MemberId;
  requestId: string;
  messageId: string;
  firstName: string;
  relationship: InviteRelationship;
  reviewReasons: readonly InviteReviewReason[];
  disposition: "issue" | "review";
  at: number;
}

export type MemberInviteResult = { status: "issued"; url: string } | { status: "review"; reviewId?: string };

const personalRelationships = {
  friend: "friend", "best friend": "friend", "close friend": "friend", "old friend": "friend", "childhood friend": "friend", "good friend": "friend", "dear friend": "friend", "longtime friend": "friend", "long-time friend": "friend", "long time friend": "friend", buddy: "friend", pal: "friend", coworker: "coworker", "co-worker": "coworker", colleague: "coworker", roommate: "roommate", housemate: "roommate", "house-mate": "roommate", flatmate: "roommate", "flat-mate": "roommate",
  cousin: "family", sister: "family", brother: "family", mother: "family", mom: "family", father: "family", dad: "family",
  parent: "family", daughter: "family", son: "family", aunt: "family", uncle: "family", niece: "family", nephew: "family",
  grandmother: "family", grandma: "family", grandfather: "family", grandpa: "family", wife: "family", husband: "family", spouse: "family",
  partner: "family", girlfriend: "family", boyfriend: "family", fiancé: "family", fiancée: "family", fiance: "family", fiancee: "family",
  "sister-in-law": "family", "brother-in-law": "family", "mother-in-law": "family", "father-in-law": "family",
  "daughter-in-law": "family", "son-in-law": "family", stepmother: "family", stepfather: "family", stepdaughter: "family", stepson: "family",
  granddaughter: "family", grandson: "family", grandparent: "family", grandchild: "family",
  "flat mate": "roommate", workmate: "coworker", "work mate": "coworker", "work-mate": "coworker",
} as const satisfies Record<string, InviteRelationship>;

const namedVouch = /\b[Mm]y (?:(?:(?:older|younger|elder|little|big|baby|twin)[- ]|(?:step|half)[- ]?)(?=(?:sister|brother) ))?(best friend|close friend|old friend|childhood friend|good friend|dear friend|longtime friend|long-time friend|long time friend|friend|buddy|pal|coworker|co-worker|colleague|roommate|housemate|house-mate|flat mate|flatmate|flat-mate|work mate|workmate|work-mate|cousin|sister-in-law|brother-in-law|mother-in-law|father-in-law|daughter-in-law|son-in-law|stepmother|stepfather|stepdaughter|stepson|granddaughter|grandson|grandparent|grandchild|sister|brother|mother|mom|father|dad|parent|daughter|son|aunt|uncle|niece|nephew|grandmother|grandma|grandfather|grandpa|wife|husband|spouse|partner|girlfriend|boyfriend|fiancé|fiancée|fiance|fiancee) (\p{Lu}[\p{L}\p{M}'’-]{0,39})(?=$|[^\p{L}\p{M}'’-])/u;
const requestBeforeVouch = /^(?:please\s+)?(?:invite|i (?:want|would like) to invite|i['’]d like to invite|(?:can|could|would) you (?:please )?invite|(?:please )?send me an invite link for|(?:i (?:want|would like)|i['’]d like) an invite(?: link)? for|(?:can|could) i (?:get|have) an invite(?: link)? for|get me an invite(?: link)? for)\s*$/i;
const requestAfterVouch = /(?:^|,\s*|\band\s+)(?:can|could|would) you (?:please )?invite (?:them|her|him)\s*$/i;
const restOfRequest = /^(?:to (?:the network|join)\b)?(?:\s*(,\s*)?please)?$/i;

/** A concrete first name coupled to a direct request, with no phone number or third-party profile. */
export function directInviteVouch(body: string, purpose: "request" | "privacy" = "request"): Pick<MemberInviteRequest, "firstName" | "relationship"> | undefined {
  // "Mother in law" is the same relationship as the hyphenated "mother-in-law" in the table.
  const clauses = body.normalize("NFKC")
    .replace(/\b(sister|brother|mother|father|daughter|son) in law\b/gi, "$1-in-law")
    .split(/[.!?;\n]+/).map(clause => clause.trim()).filter(Boolean);
  for (const trimmed of clauses) {
    const vouch = namedVouch.exec(trimmed);
    if (!vouch) continue;
    const [whole, relationship, firstName] = vouch;
    const before = trimmed.slice(0, vouch.index);
    const after = trimmed.slice(vouch.index + whole.length);
    const suffix = restOfRequest.exec(after.trim());
    const direct = requestBeforeVouch.test(before) && suffix && (!suffix[1] || clauses.length === 1 || purpose === "privacy");
    if (direct || (vouch.index === 0 && requestAfterVouch.test(after))) {
      return { firstName: firstName!, relationship: personalRelationships[relationship as keyof typeof personalRelationships] };
    }
  }
  return undefined;
}

// Spelled amounts run past twelve ("fifteen years", "twenty-five years"), and a
// decade is a duration unit like a year ("a decade", "half a decade"): a long
// friendship stated in words is the same evidence as its digits, and a compound
// must read whole rather than as its unit ("twenty-five" is 25, never "five").
const spelledAmount = String.raw`(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[- ](?:one|two|three|four|five|six|seven|eight|nine))?|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen)`;
const dozenAmount = String.raw`(?:(?:half(?:\s+of)?|(?:a\s+quarter|three\s+quarters?)\s+of)\s+)?a\s+dozen|(?:(?:a\s+)?couple(?:\s+of)?|${spelledAmount}|\d{1,4})\s+dozen`;
const inviteDuration = new RegExp(
  String.raw`(?<![\d.])\b(half(?:\s+of\s+an?|\s+an?)?|(?:a\s+quarter|three\s+quarters?)(?:\s+of)?(?:\s+an?)?|(?:\d{1,4}(?:\.\d{1,2})?|an?|${spelledAmount}|couple(?:\s+of)?|${dozenAmount})(?:\s+and\s+(?:a\s+half|a\s+quarter|three\s+quarters?)(?:\s+of\s+an?)?)?)\s*(days?|weeks?|wks?|months?|mos?|years?|yrs?|decades?)(\s+and\s+a\s+half)?\b`,
  "i",
);
const secondDurationWithUnit = new RegExp(
  String.raw`^\s*,?\s*and\s+(\d{1,4}(?:\.\d{1,2})?|an?|${spelledAmount}|${dozenAmount})\s+(days?|weeks?|wks?|months?|mos?|years?|yrs?|decades?)\b(?!\s+(?:ago|back|earlier|before|prior|previously|later)\b)`,
  "i",
);
const durationWords = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const durationTens: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
function spelledAmountValue(text: string): number {
  const parts = text.split(/[- ]+/);
  return parts.length === 2 ? durationTens[parts[0]!]! + durationWords.indexOf(parts[1]!) : durationTens[text] ?? durationWords.indexOf(text);
}
function durationAmount(raw: string): number {
  const text = raw.toLowerCase().replace(/\s+/g, " ");
  const dozen = /^(.+) dozen$/.exec(text);
  if (dozen) return 12 * durationAmount(dozen[1]!);
  if (/^a quarter\b/.test(text)) return 0.25;
  if (/^three quarters?\b/.test(text)) return 0.75;
  if (/^(?:a )?half\b/.test(text)) return 0.5;
  if (/^(?:a )?couple\b/.test(text)) return 2;
  if (text === "a" || text === "an") return 1;
  return /^\d/.test(text) ? Number(text) : spelledAmountValue(text);
}
const durationPerMonth: Record<string, number> = { day: 1 / 30, week: 7 / 30, wk: 7 / 30, month: 1, mo: 1, year: 12, yr: 12, decade: 120 };
const unitKey = (unit: string) => unit.toLowerCase().replace(/s$/, "");
const recurringAfterOnce = String.raw`\s+(?:(?:per|every)\s+(?:(?:\d+|two|three|four|few|couple(?:\s+of)?|other)\s+)?(?:day|week|weekend|fortnight|month|quarter|semester|year)s?\b|a\s+(?:day|week|weekend|fortnight|month|quarter|semester|year)\b(?![^.!?;,\n]{0,30}\b(?:ago|back|earlier|before|prior|previously)\b)|or\s+twice\b)`;
const singleMeetingDepth = new RegExp(
  String.raw`\b(?:(?<!not )(?<!not just )(?<!not only )(?:met|spoken|talked|hung out)\b[^.!?;,\n]{0,30}(?<!more than )\bonce\b(?!${recurringAfterOnce})|(?:met|spoken|talked|hung out)(?: (?:them|her|him|\p{Lu}[\p{L}\p{M}'’-]{0,39}))? (?:just |only )?(?<!\bat\s)(?:one|a single) time(?!\s+or\s+another\b))\b`,
  "iu",
);
const negatedStrongDepth = /\b(?:(?:not|never|hardly|barely) (?:(?:really|very|super|all that|particularly|especially|too|that) )?(?:close|well)|(?:aren['’]?t|are not|isn['’]?t|is not|weren['’]?t|were not) (?:(?:really|very|super|all that|too|that) )?close|(?:don['’]?t|do not|wouldn['’]?t|would not) (?:really )?(?:know (?:them|her|him|each other|one another|\p{Lu}[\p{L}\p{M}'’-]{0,39}) (?:very |super |all that |too )?well|say (?:we(?:['’]?re| are) (?:very |super |that )?close|i know (?:them|her|him|\p{Lu}[\p{L}\p{M}'’-]{0,39}) (?:very |super |all that |too )?well)))\b/iu;
const discourseFillerWell = /(^|[.!?;,\n,]\s*)well(?:\s*,\s*|\s+)(?=(?:i(?:['’]?(?:ve|m|d))?|we(?:['’]?(?:ve|re|d))?|he(?:['’]?s)?|she(?:['’]?s)?|they(?:['’]?(?:ve|re))?|it(?:['’]?s)?|honestly|actually|basically|mostly|to be honest)\b)/gi;
// Ease between us is the same depth statement in every phrasing,
// in one table instead of one pattern per phrasing: our friendship
// being or feeling effortless, being with or around her being
// effortless, it being effortless with her or between us, us being
// able to sit or sitting in comfortable silence, there being
// comfortable silence between us, silence between us being
// comfortable, us not or never needing to fill the silence, us
// picking up, always picking up, picking up right or always picking
// up exactly where we left off, it being or feeling like no time
// has passed, as if no time had passed between us, conversation
// flowing easily between us, our conversations flowing easily,
// conversation always flowing with her, us never running out of
// things to talk about, things to say or conversation, it never
// being awkward between us or with her, there being no awkward
// silences between us, us never having awkward silences, there
// never being any awkwardness between us, her being easy or so
// easy to talk to, easy to be around or easy to be with, being
// around her being easy, being with her feeling easy or natural,
// everything feeling easy with her, talking to her coming
// naturally, conversation coming easily with her, me losing track
// of time with her, us losing track of time together, hours flying
// by with her, time flying when we are together or when I am with
// her, me never feeling awkward around her, and us being
// comfortable sitting in silence all read as well depth. It being
// awkward between us or always awkward with her, there being
// awkward or uncomfortable silences between us, us having lots of
// awkward silences, silence between us being uncomfortable or
// silence with her being awkward, conversation feeling forced with
// her, our conversations being forced, conversation always being
// forced between us, us running or quickly running out of things
// to talk about or to say, her being hard or difficult to talk to
// or hard to be around, being around her being draining, being
// with her being exhausting, her draining me, me feeling drained
// after seeing her, me walking on eggshells around or with her,
// our friendship feeling like hard work, being friends with her
// feeling like work, everything feeling forced with her, me never
// knowing what to say to her, us struggling to find things to talk
// about, me struggling to make conversation with her, us only or
// only ever making small talk, it never feeling natural with her,
// being with her never feeling easy, and conversation never flowing
// with her read as somewhat. Her making it look effortless, her
// style being effortless, her enjoying comfortable silence alone,
// me picking up where I left off in a book, her picking up a book,
// no time having passed in a novel, conversation flowing in a
// meeting, her never being awkward on stage, a presentation being
// easy to follow, me losing track of time reading, hours flying by
// at work, time flying when I am busy, an awkward silence in a
// meeting, a job being draining, a meeting being exhausting, her
// walking on eggshells around her boss, hard work paying off, her
// making small talk with clients, us making small talk at
// networking events, her talking easily to strangers, her feeling
// at ease on stage, and plain "we are friends" state no depth: the
// ease has to be between us.
const easePhrase =
  String.raw`our\s+friendship\s+(?:is|feels)\s+effortless\b` +
  String.raw`|being\s+(?:with|around)\s+(?:her|him|them)\s+is\s+effortless\b` +
  String.raw`|it(?:['’]s|\s+is)\s+effortless\s+(?:with\s+(?:her|him|them)|between\s+us)\b` +
  String.raw`|we\s+(?:can\s+)?sit\s+in\s+comfortable\s+silence\b` +
  String.raw`|there(?:['’]s|\s+is)\s+comfortable\s+silence\s+between\s+us\b` +
  String.raw`|silence\s+between\s+us\s+is\s+comfortable\b` +
  String.raw`|we\s+(?:don['’]t|do\s+not|never)\s+need\s+to\s+fill\s+the\s+silence\b` +
  String.raw`|we\s+(?:always\s+)?pick\s+up\s+(?:right\s+|exactly\s+)?where\s+we\s+left\s+off\b` +
  String.raw`|it(?:['’]s|\s+is|\s+feels)\s+like\s+no\s+time\s+has\s+passed\b` +
  String.raw`|as\s+if\s+no\s+time\s+had\s+passed\s+between\s+us\b` +
  String.raw`|conversation\s+flows\s+easily\s+between\s+us\b` +
  String.raw`|our\s+conversations?\s+flows?\s+easily\b` +
  String.raw`|conversation\s+always\s+flows\s+with\s+(?:her|him|them)\b` +
  String.raw`|we\s+never\s+run\s+out\s+of\s+(?:things\s+to\s+(?:talk\s+about|say)|conversation)\b` +
  String.raw`|it(?:['’]s|\s+is)\s+never\s+awkward\s+(?:between\s+us|with\s+(?:her|him|them))\b` +
  String.raw`|there\s+are\s+no\s+awkward\s+silences\s+between\s+us\b` +
  String.raw`|we\s+never\s+have\s+awkward\s+silences\b` +
  String.raw`|there\s+is\s+never\s+any\s+awkwardness\s+between\s+us\b` +
  String.raw`|(?:she|he)(?:['’]s|\s+is)\s+(?:so\s+)?easy\s+to\s+talk\s+to\b` +
  String.raw`|(?:she|he)(?:['’]s|\s+is)\s+easy\s+to\s+be\s+(?:around|with)\b` +
  String.raw`|being\s+around\s+(?:her|him|them)\s+is\s+easy\b` +
  String.raw`|being\s+with\s+(?:her|him|them)\s+feels\s+(?:easy|natural)\b` +
  String.raw`|everything\s+feels\s+easy\s+with\s+(?:her|him|them)\b` +
  String.raw`|talking\s+to\s+(?:her|him|them)\s+comes\s+naturally\b` +
  String.raw`|conversation\s+comes\s+easily\s+with\s+(?:her|him|them)\b` +
  String.raw`|i\s+lose\s+track\s+of\s+time\s+with\s+(?:her|him|them)\b` +
  String.raw`|we\s+lose\s+track\s+of\s+time\s+together\b` +
  String.raw`|hours\s+fly\s+by\s+with\s+(?:her|him|them)\b` +
  String.raw`|time\s+flies\s+when\s+we(?:['’]re|\s+are)\s+together\b` +
  String.raw`|time\s+flies\s+when\s+i(?:['’]m|\s+am)\s+with\s+(?:her|him|them)\b` +
  String.raw`|i\s+never\s+feel\s+awkward\s+around\s+(?:her|him|them)\b` +
  String.raw`|we(?:['’]re|\s+are)\s+comfortable\s+sitting\s+in\s+silence\b`;
const easeDepth = new RegExp(String.raw`\b(?:${easePhrase})`, "i");
const negatedEasePhrase =
  String.raw`it(?:['’]s|\s+is)\s+(?:always\s+)?awkward\s+(?:between\s+us|with\s+(?:her|him|them))\b` +
  String.raw`|there\s+are\s+(?:awkward|uncomfortable)\s+silences\s+between\s+us\b` +
  String.raw`|we\s+have\s+lots\s+of\s+awkward\s+silences\b` +
  String.raw`|silence\s+between\s+us\s+is\s+uncomfortable\b` +
  String.raw`|silence\s+with\s+(?:her|him|them)\s+is\s+awkward\b` +
  String.raw`|conversation\s+feels\s+forced\s+with\s+(?:her|him|them)\b` +
  String.raw`|our\s+conversations?\s+(?:is|are)\s+forced\b` +
  String.raw`|conversation\s+is\s+always\s+forced\s+between\s+us\b` +
  String.raw`|we\s+(?:quickly\s+)?run\s+out\s+of\s+things\s+to\s+(?:talk\s+about|say)\b` +
  String.raw`|(?:she|he)(?:['’]s|\s+is)\s+(?:hard|difficult)\s+to\s+talk\s+to\b` +
  String.raw`|(?:she|he)(?:['’]s|\s+is)\s+hard\s+to\s+be\s+around\b` +
  String.raw`|being\s+around\s+(?:her|him|them)\s+is\s+draining\b` +
  String.raw`|being\s+with\s+(?:her|him|them)\s+is\s+exhausting\b` +
  String.raw`|(?:she|he)\s+drains\s+me\b` +
  String.raw`|i\s+feel\s+drained\s+after\s+seeing\s+(?:her|him|them)\b` +
  String.raw`|i(?:['’]m|\s+am)?\s*(?:walk|walking)\s+on\s+eggshells\s+(?:around|with)\s+(?:her|him|them)\b` +
  String.raw`|our\s+friendship\s+feels\s+like\s+hard\s+work\b` +
  String.raw`|being\s+friends\s+with\s+(?:her|him|them)\s+feels\s+like\s+work\b` +
  String.raw`|everything\s+feels\s+forced\s+with\s+(?:her|him|them)\b` +
  String.raw`|i\s+never\s+know\s+what\s+to\s+say\s+to\s+(?:her|him|them)\b` +
  String.raw`|we\s+struggle\s+to\s+find\s+things\s+to\s+talk\s+about\b` +
  String.raw`|i\s+struggle\s+to\s+make\s+conversation\s+with\s+(?:her|him|them)\b` +
  String.raw`|we\s+only\s+(?:ever\s+)?make\s+small\s+talk\b` +
  String.raw`|it\s+never\s+feels\s+natural\s+with\s+(?:her|him|them)\b` +
  String.raw`|being\s+with\s+(?:her|him|them)\s+never\s+feels\s+easy\b` +
  String.raw`|conversation\s+never\s+flows\s+with\s+(?:her|him|them)\b`;
const negatedEaseDepth = new RegExp(String.raw`\b(?:${negatedEasePhrase})`, "i");
const individualDepths = [
  [singleMeetingDepth, "met_once"],
  [negatedStrongDepth, "somewhat"],
  [negatedEaseDepth, "somewhat"],
  [/\b(?:not|never|hardly|barely|(?:are|is|were|was)n['’]?t|(?:do|would)(?:n['’]?t| not)\s+(?:really\s+)?say\s+(?:(?:we|they)(?:['’]?re| are)|(?:he|she)(?:['’]?s| is)))\s+(?:(?:really|very|super|all that|particularly|especially|too|that|been|my|her|his|their)\s+){0,3}(?:best\s+friends?|besties|bestie|inseparable)\b(?!['’])/i, "somewhat"],
  [/\b(?:somewhat|a little|acquaintances?|casually)\b/i, "somewhat"],
  [/\b(?:well|close(?: friends)?|very close|besties|bestie|inseparable)\b/i, "well"],
  [/(?:^|[.!;,\n])\s*(?:my\s+)?best\s+friends?\b(?!['’])|\b(?:we(?:['’]?re| are|['’]?ve been| have been)\s+best\s+friends|(?:(?:he|she)(?:['’]?s| is)\s+my\s+best\s+friend|they(?:['’]?re| are)\s+my\s+best\s+friends?))\b(?!['’])/i, "well"],
  [easeDepth, "well"],
] as const;

/** A coarse relationship statement. Keep categories and whole months, never the source text. */
export function inviteVouchEvidence(body: string): MemberInviteEvidence | undefined {
  const text = body.normalize("NFKC");
  const duration = inviteDuration.exec(text);
  const depthText = text.replace(discourseFillerWell, "$1");
  const depth = individualDepths.find(([pattern]) => pattern.test(depthText))?.[1];
  if (!duration || !depth) return;
  const [whole, fraction] = duration[1]!.split(/\s+and\s+/i);
  let amount = durationAmount(whole!);
  if (Number.isInteger(amount) && !whole!.includes(".")) {
    if (fraction) amount += durationAmount(fraction);
    else if (duration[3]) amount += 0.5;
  }
  const unitMonths = durationPerMonth[unitKey(duration[2]!)]!;
  const before = text.slice(0, duration.index!);
  const rest = text.slice(duration.index! + duration[0].length);
  const bound = /(?:(\bno|\bnot|n['’]t)\s+)?\b(?:(?:less|fewer)\s+than|(?:just\s+)?under|below|(?:shy|short)\s+of)(?:\s+a)?\s*$/i.exec(before);
  const lowered = bound ? !bound[1] : /\b(?:almost|nearly|not\s+(?:quite|even|yet))(?:\s+a)?\s*$/i.test(before)
    || (/^\s+yet\b/i.test(rest) && /(?:\bnot\b|n['’]t\b)[^.!?;,]*$/i.test(before));
  const wholeMonths = (total: number) => lowered ? Math.max(0, Math.ceil(total) - 1) : Math.floor(total);
  const secondWithUnit = secondDurationWithUnit.exec(rest);
  const secondBare = secondWithUnit === null
    ? (/^\s*,?\s*and\s+(a\s+quarter|three\s+quarters?|half)(?:\s+of)?(?:\s+an?)?(?:\s+(days?|weeks?|wks?|months?|mos?|years?|yrs?|decades?)\b|(?=\s*(?:[,.!?;]|$)))(?!\s+(?:ago|back|earlier|before|prior|previously|later)\b)/i.exec(rest)
      ?? /^\s*,?\s*and\s+(a\s+couple(?:\s+of)?)\s+(days?|weeks?|wks?|months?|mos?|years?|yrs?|decades?)\b(?!\s+(?:ago|back|earlier|before|prior|previously|later)\b)/i.exec(rest))
    : null;
  const second = secondWithUnit ?? secondBare;
  if (second) {
    const sAmount = durationAmount(second[1]!);
    amount = amount * unitMonths + sAmount * durationPerMonth[unitKey(second[2] ?? duration[2]!)]!;
    return { durationMonths: wholeMonths(amount), depth };
  }
  return { durationMonths: wholeMonths(amount * unitMonths), depth };
}

const unusualInviteLanguage = /\b(?:strangers?|met online|underage|minors?|pay(?:ing|ment)?|paid|cash|money|deposit|investment|recruit(?:ing|ment)?|mass invit(?:e|es|ing)|promot(?:e|ion|ing)|pitch(?:ing)?)\b/i;

export function inviteVouchRisk(body: string): boolean {
  return unusualInviteLanguage.test(body.normalize("NFKC"));
}

export function inviteReviewReference(value: string | undefined): string | undefined {
  const normalized = value?.trim().toLowerCase();
  return normalized?.length === 36 && /^mir_[a-f0-9]{32}$/.test(normalized) ? normalized : undefined;
}

export function inviteReviewCommand(text: string): string | undefined {
  return /^(?:please\s+)?check invite (mir_[0-9a-f]{32})(?:\s*,\s*please|\s+please|\s+thanks?|\s+thank you)?[.!]?$/i.exec(text.trim())?.[1]?.toLowerCase();
}

/** The one exact review token the contact scan may omit from the issuer's private reply. */
export function inviteReviewContactToken(body: string, stagedReference: string | undefined): string | undefined {
  const reference = inviteReviewReference(stagedReference);
  if (!reference) return;
  const token = `${reference}.`;
  if (body.endsWith(` CHECK INVITE ${token}`) && body.indexOf(reference) === body.lastIndexOf(reference)) return token;
}

function invitationLinkPrefix(app: { id: AppId; domain: string }): string {
  const path = publicSignupUsesBrowser(app.id) ? "/join" : "/SKILL.md";
  return `https://${app.domain}${path}#invite=`;
}

export function memberInvitationLink(app: { id: AppId; domain: string }, token: string): string {
  return `${invitationLinkPrefix(app)}${token}`;
}

export function isMemberInvitationLink(app: { id: AppId; domain: string }, url: string): boolean {
  const prefix = invitationLinkPrefix(app);
  const token = url.slice(prefix.length);
  return url.startsWith(prefix) && token.length === 43 && /^[A-Za-z0-9_-]+$/.test(token);
}
