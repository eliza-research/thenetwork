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
// Concrete practical help with a move or a home project is the same
// depth statement in every phrasing, in one table instead of one
// pattern per phrasing: her or him helping me move house, flat or
// apartment, move in or out, pack up my flat or pack for my move,
// unpack or unpack my boxes, carrying my boxes when I moved or my
// sofa up the stairs, helping me carry or move my furniture or sofa
// or piano, me helping her or him move, pack, unpack or move her
// furniture, and us helping each other move house all read as well
// depth, as do her or him helping me paint my flat or bedroom,
// decorate my flat, put up shelves, hang pictures, assemble my
// furniture, build my wardrobe or bookcase, renovate my kitchen,
// redo my bathroom, lay my flooring, clear my garden, clear out my
// garage, fix my bike, car or computer or set up my computer,
// fixing or repairing my bike or car for me, me helping her paint
// her house, put up shelves, clear her garden, assemble his desk or
// fix her bike for her, and us redecorating or painting my flat or
// renovating her kitchen together. Coming over or round to help me
// move or paint, me going over to help her move, spending the day
// helping me move or the weekend helping me decorate, giving up her
// weekend or taking a day off to help me move, helping me get my
// flat ready to move into, helping me clean my old flat when I
// moved out or me cleaning hers when she moved out, and helping me
// change a tyre on my car or jump-start my car read the same. Her
// or him never helping me move, refusing or not being willing to
// help me move, paint, decorate, carry my boxes, unpack, pack,
// clear my garden, fix my bike or assemble my furniture, never
// coming over to help me move or paint, never lifting a finger to
// help me or for me, never helping me with anything practical, and
// me never or not being willing to help her or him move read as
// somewhat. Her or me simply moving house or flat, her painting
// houses for a living or being a painter, her helping her sister
// move or me helping my brother move, either of us packing or
// unpacking a suitcase, her carrying her shopping, him assembling
// his own furniture, her renovating her kitchen, him fixing his
// car, her being a mechanic, him working in a garage, her cleaning
// her flat, me painting my bedroom, bare "she helped me", her
// giving me a ride or taking me to the airport, us working
// together, plain "we are friends", her being my neighbour, either
// of us hiring a removal company or movers, and her helping a
// customer move state no depth: the practical help has to be for
// one of us, with our move or home. Abstract kindness and support,
// dropping everything to help me, looking after my kids, home or
// pets, and caring for me when ill stay in their own tables; this
// one is the concrete move-and-home-project help itself.
const practicalHelpPhrase =
  String.raw`(?:she|he)\s+helped\s+me\s+(?:move\s+(?:house|flat|apartment|in|out)|pack\s+(?:up\s+my\s+(?:flat|house)|for\s+my\s+move)|unpack(?:\s+my\s+boxes)?)\b` +
  String.raw`|i\s+helped\s+(?:her|him)\s+(?:move\s+(?:house|flat|apartment|in|out)|pack\s+up\s+(?:her|his)\s+(?:house|flat)|unpack)\b` +
  String.raw`|(?:she|he)\s+carried\s+my\s+(?:boxes\s+when\s+i\s+moved|sofa\s+up\s+the\s+stairs)\b` +
  String.raw`|(?:she|he)\s+helped\s+me\s+(?:carry|move)\s+my\s+(?:furniture|sofa|piano)\b` +
  String.raw`|i\s+helped\s+(?:her|him)\s+move\s+(?:her|his)\s+furniture\b` +
  String.raw`|we\s+helped\s+each\s+other\s+move\s+(?:house|flat|apartment)\b` +
  String.raw`|(?:she|he)\s+helped\s+me\s+(?:paint\s+my\s+(?:flat|bedroom|house|kitchen)|decorate\s+my\s+(?:flat|house|bedroom)|put\s+up\s+shelves|hang\s+pictures|assemble\s+my\s+(?:furniture|desk|wardrobe|bookcase)|build\s+my\s+(?:wardrobe|bookcase|desk)|renovate\s+my\s+(?:kitchen|bathroom|flat|house)|redo\s+my\s+(?:bathroom|kitchen)|lay\s+my\s+(?:flooring|floor)|clear\s+(?:out\s+)?my\s+(?:garden|garage|flat)|fix\s+my\s+(?:bike|car|computer)|set\s+up\s+my\s+computer)\b` +
  String.raw`|i\s+helped\s+(?:her|him)\s+(?:paint\s+(?:her|his)\s+(?:house|flat|bedroom)|put\s+up\s+shelves|clear\s+(?:her|his)\s+garden|assemble\s+(?:her|his)\s+(?:desk|furniture|wardrobe))\b` +
  String.raw`|(?:she|he)\s+(?:fixed|repaired)\s+my\s+(?:bike|car)\s+for\s+me\b` +
  String.raw`|i\s+(?:fixed|repaired)\s+(?:her|his)\s+(?:bike|car)\s+for\s+(?:her|him)\b` +
  String.raw`|we\s+(?:redecorated|painted|renovated)\s+(?:my|her|his)\s+(?:flat|house|kitchen|bedroom)\s+together\b` +
  String.raw`|(?:she|he)\s+came\s+(?:over|round)\s+to\s+help\s+me\s+(?:move|paint|decorate|unpack)\b` +
  String.raw`|i\s+went\s+over\s+to\s+help\s+(?:her|him)\s+(?:move|paint|decorate|unpack)\b` +
  String.raw`|(?:she|he)\s+spent\s+the\s+(?:day|weekend)\s+helping\s+me\s+(?:move|decorate|paint|unpack)\b` +
  String.raw`|(?:she|he)\s+(?:gave\s+up\s+(?:her|his)\s+weekend|took\s+a\s+day\s+off)\s+to\s+help\s+me\s+move\b` +
  String.raw`|(?:she|he)\s+helped\s+me\s+get\s+my\s+(?:flat|house)\s+ready\s+to\s+move\s+into\b` +
  String.raw`|(?:she|he)\s+helped\s+me\s+clean\s+my\s+old\s+(?:flat|house)\s+when\s+i\s+moved\s+out\b` +
  String.raw`|i\s+helped\s+(?:her|him)\s+clean\s+(?:her|his)\s+(?:flat|house)\s+when\s+(?:she|he)\s+moved\s+out\b` +
  String.raw`|(?:she|he)\s+helped\s+me\s+(?:change\s+a\s+(?:tyre|tire)\s+on\s+my\s+car|jump-start\s+my\s+car)\b`;
const practicalHelpDepth = new RegExp(String.raw`\b(?:${practicalHelpPhrase})`, "i");
const negatedPracticalHelpPhrase =
  String.raw`(?:she|he)\s+(?:never|didn['’]t|did\s+not|refused\s+to|wouldn['’]t|would\s+not)\s+help(?:ed)?\s+me\s+(?:move(?:\s+(?:house|flat|apartment|in|out))?|paint\s+my\s+(?:flat|house|bedroom)|decorate(?:\s+my\s+(?:flat|house))?|carry\s+my\s+boxes|unpack|pack|clear\s+my\s+garden|fix\s+my\s+(?:bike|car)|assemble\s+my\s+furniture)\b` +
  String.raw`|i\s+(?:never|wouldn['’]t|would\s+not)\s+help(?:ed)?\s+(?:her|him)\s+move\b` +
  String.raw`|(?:she|he)\s+never\s+lifts?\s+a\s+finger\s+to\s+help\s+me\b` +
  String.raw`|(?:she|he)\s+(?:wouldn['’]t|would\s+not|never)\s+lift\s+a\s+finger\s+for\s+me\b` +
  String.raw`|(?:she|he)\s+never\s+came\s+(?:over|round)\s+to\s+help\s+me\s+(?:move|paint|decorate)\b` +
  String.raw`|(?:she|he)\s+(?:wouldn['’]t|would\s+not|never)\s+come\s+(?:over|round)\s+to\s+help\s+me\s+(?:move|paint|decorate)\b` +
  String.raw`|(?:she|he)\s+never\s+helps\s+me\s+with\s+anything\s+practical\b`;
const negatedPracticalHelpDepth = new RegExp(String.raw`\b(?:${negatedPracticalHelpPhrase})`, "i");
const individualDepths = [
  [singleMeetingDepth, "met_once"],
  [negatedStrongDepth, "somewhat"],
  [negatedPracticalHelpDepth, "somewhat"],
  [/\b(?:not|never|hardly|barely|(?:are|is|were|was)n['’]?t|(?:do|would)(?:n['’]?t| not)\s+(?:really\s+)?say\s+(?:(?:we|they)(?:['’]?re| are)|(?:he|she)(?:['’]?s| is)))\s+(?:(?:really|very|super|all that|particularly|especially|too|that|been|my|her|his|their)\s+){0,3}(?:best\s+friends?|besties|bestie|inseparable)\b(?!['’])/i, "somewhat"],
  [/\b(?:somewhat|a little|acquaintances?|casually)\b/i, "somewhat"],
  [/\b(?:well|close(?: friends)?|very close|besties|bestie|inseparable)\b/i, "well"],
  [/(?:^|[.!;,\n])\s*(?:my\s+)?best\s+friends?\b(?!['’])|\b(?:we(?:['’]?re| are|['’]?ve been| have been)\s+best\s+friends|(?:(?:he|she)(?:['’]?s| is)\s+my\s+best\s+friend|they(?:['’]?re| are)\s+my\s+best\s+friends?))\b(?!['’])/i, "well"],
  [practicalHelpDepth, "well"],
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
