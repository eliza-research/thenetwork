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
// Respect between us is the same depth statement in every phrasing,
// in one table instead of one pattern per phrasing: her respecting
// me, really respecting me, having a lot of, great or deep respect
// for me, treating me with respect, always treating me with respect,
// treating me with great respect or with dignity, respecting my
// boundaries, decisions, choices, opinion, views, privacy, time,
// feelings, wishes, independence or space, honouring or honoring my
// boundaries, valuing my opinion, input, judgment, judgement or what
// I think, taking my opinion, my views or me seriously, treating me
// as or like an equal, us treating each other as equals or with
// respect, there being mutual respect between us, us having mutual
// respect, respecting each other or having a lot of respect for each
// other, her never talking down to me, never belittling me, never
// putting me down, never patronising or patronizing me, never being
// condescending to me, respecting when I say no, speaking or talking
// to me with respect, holding me in high regard, having high regard
// for me, and looking up to me all read as well depth. Her not
// respecting me, having no respect for me, never respecting my
// boundaries, not respecting my boundaries, decisions, opinion or
// privacy, talking or always talking down to me, belittling me,
// putting me down, patronising or patronizing me, being condescending
// to me, treating me like a child or like I am stupid, dismissing my
// opinion or views, ignoring, crossing or violating my boundaries,
// not or never taking me seriously, not valuing my opinion, treating
// me with no respect or without respect, disrespecting me, insulting
// me, calling me names, treating me as inferior, and us having no
// respect for each other read as somewhat. Respecting her boss,
// elders or parents, being very respectful, respecting the law, the
// rules, a deadline or the schedule, having respect for nature,
// valuing honesty or her own privacy, taking her job seriously,
// treating her patients or everyone with respect, admiring a
// painting, looking up to her mentor, me respecting her, speaking
// respectfully in meetings, honouring a contract, never talking down
// to her students, and being respected in her field state no
// depth: the respect has to be for me, between us.
const respectPhrase =
  String.raw`(?:really\s+)?respects?\s+me\b` +
  String.raw`|has\s+(?:a\s+lot\s+of|great|deep|so\s+much)\s+respect\s+for\s+me\b` +
  String.raw`|always\s+treats?\s+me\s+with\s+respect\b` +
  String.raw`|treats?\s+me\s+with\s+(?:great\s+)?(?:respect|dignity)\b` +
  String.raw`|respects?\s+my\s+(?:boundaries|decisions|choices|opinion|opinions|views|privacy|time|feelings|wishes|independence|space)\b` +
  String.raw`|(?:honours?|honors?)\s+my\s+boundaries\b` +
  String.raw`|values?\s+my\s+(?:opinion|opinions|input|judgment|judgement)\b` +
  String.raw`|values?\s+what\s+i\s+think\b` +
  String.raw`|takes?\s+my\s+(?:opinion|opinions|views)\s+seriously\b` +
  String.raw`|takes?\s+me\s+seriously\b` +
  String.raw`|treats?\s+me\s+(?:as|like)\s+an\s+equal\b` +
  String.raw`|treat\s+each\s+other\s+as\s+equals\b` +
  String.raw`|treat\s+each\s+other\s+with\s+respect\b` +
  String.raw`|mutual\s+respect\s+between\s+us\b` +
  String.raw`|have\s+mutual\s+respect\b` +
  String.raw`|respect\s+each\s+other\b` +
  String.raw`|have\s+(?:a\s+lot\s+of|great|deep)\s+respect\s+for\s+each\s+other\b` +
  String.raw`|never\s+talks?\s+down\s+to\s+me\b` +
  String.raw`|never\s+belittles?\s+me\b` +
  String.raw`|never\s+puts?\s+me\s+down\b` +
  String.raw`|never\s+(?:patronises?|patronizes?)\s+me\b` +
  String.raw`|never\s+condescending\s+to\s+me\b` +
  String.raw`|respects?\s+when\s+i\s+say\s+no\b` +
  String.raw`|(?:speaks?|talks?)\s+to\s+me\s+with\s+respect\b` +
  String.raw`|holds?\s+me\s+in\s+high\s+regard\b` +
  String.raw`|has\s+high\s+regard\s+for\s+me\b` +
  String.raw`|looks?\s+up\s+to\s+me\b`;
const respectDepth = new RegExp(String.raw`\b(?:${respectPhrase})`, "i");
const negatedRespectPhrase =
  String.raw`(?:doesn['’]t|does\s+not|do\s+not)\s+respect\s+me\b` +
  String.raw`|has\s+no\s+respect\s+for\s+me\b` +
  String.raw`|never\s+respects?\s+my\s+boundaries\b` +
  String.raw`|(?:doesn['’]t|does\s+not|do\s+not)\s+respect\s+my\s+(?:boundaries|decisions|choices|opinion|opinions|views|privacy|time|feelings|wishes)\b` +
  String.raw`|(?<!never\s)(?:always\s+)?talks?\s+down\s+to\s+me\b` +
  String.raw`|(?<!never\s)belittles?\s+me\b` +
  String.raw`|(?<!never\s)puts?\s+me\s+down\b` +
  String.raw`|(?<!never\s)(?:patronises?|patronizes?)\s+me\b` +
  String.raw`|(?<!never\s)condescending\s+to\s+me\b` +
  String.raw`|treats?\s+me\s+like\s+a\s+child\b` +
  String.raw`|treats?\s+me\s+like\s+i(?:['’]m|\s+am)\s+stupid\b` +
  String.raw`|dismisses?\s+my\s+(?:opinion|opinions|views)\b` +
  String.raw`|(?:ignores?|crosses?|violates?)\s+my\s+boundaries\b` +
  String.raw`|(?:doesn['’]t|does\s+not|do\s+not|never)\s+takes?\s+me\s+seriously\b` +
  String.raw`|(?:doesn['’]t|does\s+not|do\s+not)\s+value\s+my\s+(?:opinion|opinions|input)\b` +
  String.raw`|treats?\s+me\s+(?:with\s+no|without)\s+respect\b` +
  String.raw`|disrespects?\s+me\b` +
  String.raw`|insults?\s+me\b` +
  String.raw`|calls?\s+me\s+names\b` +
  String.raw`|treats?\s+me\s+as\s+inferior\b` +
  String.raw`|have\s+no\s+respect\s+for\s+each\s+other\b`;
const negatedRespectDepth = new RegExp(String.raw`\b(?:${negatedRespectPhrase})`, "i");
const individualDepths = [
  [singleMeetingDepth, "met_once"],
  [negatedStrongDepth, "somewhat"],
  [negatedRespectDepth, "somewhat"],
  [/\b(?:not|never|hardly|barely|(?:are|is|were|was)n['’]?t|(?:do|would)(?:n['’]?t| not)\s+(?:really\s+)?say\s+(?:(?:we|they)(?:['’]?re| are)|(?:he|she)(?:['’]?s| is)))\s+(?:(?:really|very|super|all that|particularly|especially|too|that|been|my|her|his|their)\s+){0,3}(?:best\s+friends?|besties|bestie|inseparable)\b(?!['’])/i, "somewhat"],
  [/\b(?:somewhat|a little|acquaintances?|casually)\b/i, "somewhat"],
  [/\b(?:well|close(?: friends)?|very close|besties|bestie|inseparable)\b/i, "well"],
  [/(?:^|[.!;,\n])\s*(?:my\s+)?best\s+friends?\b(?!['’])|\b(?:we(?:['’]?re| are|['’]?ve been| have been)\s+best\s+friends|(?:(?:he|she)(?:['’]?s| is)\s+my\s+best\s+friend|they(?:['’]?re| are)\s+my\s+best\s+friends?))\b(?!['’])/i, "well"],
  [respectDepth, "well"],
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
