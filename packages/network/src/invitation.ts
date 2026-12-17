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
// A chosen role at the other's wedding, or as godparent to the
// other's child, is the same depth statement in every phrasing, in
// one table instead of one pattern per phrasing: her being my maid
// or matron of honour, chief bridesmaid or one of my bridesmaids,
// him being my best man or one of my groomsmen, her or him being in
// my wedding party, me being her maid of honour or bridesmaid, his
// best man or groomsman, or in her or his wedding party, me asking
// her or him to take one of those roles, her or him asking me, her
// or him being godmother, godfather or godparent to my daughter,
// son or children, me being godmother, godfather or godparent to
// her or his child, us choosing or asking her or him as godparent,
// her or him walking me down the aisle or giving me away, giving a
// speech at my wedding or the maid-of-honour or best-man speech, me
// giving a speech at her or his wedding, her or him being a witness
// at my wedding or me at hers, and her standing up with me at my
// wedding or me with her at hers, all read as well depth. Me not
// being invited to her or his wedding, her or him not inviting me,
// me not inviting her or him to mine, her or him not being at or
// not coming to or missing my wedding, me missing hers, neither of
// us being in the other's wedding party, me not being her
// bridesmaid or his best man, her not being my maid of honour, and
// neither of us asking the other to take such a role read as
// somewhat. Her or me simply getting or being married, them
// marrying, us attending or going to a wedding together, her
// attending or coming to my wedding as a guest, me attending or
// going to hers, a wedding present or card, her wedding being in
// June or being planned, loving weddings, catching a bouquet,
// watching The Godfather, playing a godfather in a film, being a
// flower girl at six, liking bridesmaid dresses, planning or
// photographing weddings, her being my neighbour, us working
// together, and plain "we are friends" state no depth: the role has
// to be chosen by one of us for the other, not just a wedding
// attended. Sharing the year's occasions is a separate table; this
// one is the chosen roles.
const weddingRole =
  String.raw`(?:maid\s+of\s+hono[u]?r|matron\s+of\s+hono[u]?r|chief\s+bridesmaid|bridesmaids?|best\s+man|groomsm[ae]n)`;
const godRole = String.raw`god(?:mother|father|parent)`;
const childWord = String.raw`(?:daughter|son|child|children|kids|baby)`;
const weddingRolesPhrase =
  String.raw`(?:she|he)(?:\s+(?:was|is)|['’]s)\s+(?:one\s+of\s+)?my\s+${weddingRole}\b` +
  String.raw`|i(?:\s+(?:was|am)|['’]m)\s+(?:one\s+of\s+)?(?:her|his)\s+${weddingRole}\b` +
  String.raw`|(?:she|he)\s+was\s+in\s+my\s+wedding\s+party\b` +
  String.raw`|i\s+was\s+in\s+(?:her|his)\s+wedding\s+party\b` +
  String.raw`|i\s+asked\s+(?:her|him)\s+to\s+be\s+my\s+${weddingRole}\b` +
  String.raw`|(?:she|he)\s+asked\s+me\s+to\s+be\s+(?:her|his)\s+${weddingRole}\b` +
  String.raw`|(?:she|he)(?:\s+is|['’]s)\s+${godRole}\s+to\s+my\s+${childWord}\b` +
  String.raw`|(?:she|he)(?:\s+is|['’]s)\s+my\s+${childWord}['’]s\s+${godRole}\b` +
  String.raw`|i(?:\s+am|['’]m)\s+${godRole}\s+to\s+(?:her|his)\s+${childWord}\b` +
  String.raw`|i(?:\s+am|['’]m)\s+(?:her|his)\s+${childWord}['’]s\s+${godRole}\b` +
  String.raw`|we\s+(?:chose|asked)\s+(?:her|him)\s+(?:as|to\s+be)\s+${godRole}\b` +
  String.raw`|(?:she|he)\s+walked\s+me\s+down\s+the\s+aisle\b` +
  String.raw`|(?:she|he)\s+gave\s+me\s+away(?:\s+at\s+my\s+wedding)?\b` +
  String.raw`|(?:she|he)\s+gave\s+a\s+speech\s+at\s+my\s+wedding\b` +
  String.raw`|i\s+gave\s+a\s+speech\s+at\s+(?:her|his)\s+wedding\b` +
  String.raw`|(?:she|he)\s+gave\s+the\s+(?:maid\s+of\s+hono[u]?r|best\s+man(?:['’]s)?)\s+speech\b` +
  String.raw`|(?:she|he)\s+was\s+a\s+witness\s+at\s+my\s+wedding\b` +
  String.raw`|i\s+was\s+a\s+witness\s+at\s+(?:her|his)\s+wedding\b` +
  String.raw`|(?:she|he)\s+stood\s+up\s+with\s+me\s+at\s+my\s+wedding\b` +
  String.raw`|i\s+stood\s+up\s+with\s+(?:her|him)\s+at\s+(?:her|his)\s+wedding\b`;
const weddingRolesDepth = new RegExp(String.raw`\b(?:${weddingRolesPhrase})`, "i");
const negatedWeddingRolesPhrase =
  String.raw`i\s+(?:wasn['’]t|was\s+not)\s+invited\s+to\s+(?:her|his)\s+wedding\b` +
  String.raw`|(?:she|he)\s+(?:didn['’]t|did\s+not)\s+invite\s+me\s+to\s+(?:her|his)\s+wedding\b` +
  String.raw`|i\s+(?:didn['’]t|did\s+not)\s+invite\s+(?:her|him)\s+to\s+my\s+wedding\b` +
  String.raw`|(?:she|he)\s+(?:wasn['’]t|was\s+not)\s+at\s+my\s+wedding\b` +
  String.raw`|i\s+(?:wasn['’]t|was\s+not)\s+at\s+(?:her|his)\s+wedding\b` +
  String.raw`|(?:she|he)\s+(?:didn['’]t|did\s+not)\s+come\s+to\s+my\s+wedding\b` +
  String.raw`|(?:she|he)\s+missed\s+my\s+wedding\b` +
  String.raw`|i\s+missed\s+(?:her|his)\s+wedding\b` +
  String.raw`|i\s+(?:wasn['’]t|was\s+not)\s+in\s+(?:her|his)\s+wedding\s+party\b` +
  String.raw`|(?:she|he)\s+(?:wasn['’]t|was\s+not)\s+in\s+my\s+wedding\s+party\b` +
  String.raw`|i\s+(?:wasn['’]t|was\s+not)\s+(?:her|his)\s+${weddingRole}\b` +
  String.raw`|(?:she|he)\s+(?:wasn['’]t|was\s+not)\s+my\s+${weddingRole}\b` +
  String.raw`|(?:she|he)\s+(?:didn['’]t|did\s+not)\s+ask\s+me\s+to\s+be\s+(?:her|his)\s+${weddingRole}\b` +
  String.raw`|i\s+(?:didn['’]t|did\s+not)\s+ask\s+(?:her|him)\s+to\s+be\s+my\s+${weddingRole}\b`;
const negatedWeddingRolesDepth = new RegExp(String.raw`\b(?:${negatedWeddingRolesPhrase})`, "i");
const individualDepths = [
  [singleMeetingDepth, "met_once"],
  [negatedStrongDepth, "somewhat"],
  [negatedWeddingRolesDepth, "somewhat"],
  [/\b(?:not|never|hardly|barely|(?:are|is|were|was)n['’]?t|(?:do|would)(?:n['’]?t| not)\s+(?:really\s+)?say\s+(?:(?:we|they)(?:['’]?re| are)|(?:he|she)(?:['’]?s| is)))\s+(?:(?:really|very|super|all that|particularly|especially|too|that|been|my|her|his|their)\s+){0,3}(?:best\s+friends?|besties|bestie|inseparable)\b(?!['’])/i, "somewhat"],
  [/\b(?:somewhat|a little|acquaintances?|casually)\b/i, "somewhat"],
  [/\b(?:well|close(?: friends)?|very close|besties|bestie|inseparable)\b/i, "well"],
  [/(?:^|[.!;,\n])\s*(?:my\s+)?best\s+friends?\b(?!['’])|\b(?:we(?:['’]?re| are|['’]?ve been| have been)\s+best\s+friends|(?:(?:he|she)(?:['’]?s| is)\s+my\s+best\s+friend|they(?:['’]?re| are)\s+my\s+best\s+friends?))\b(?!['’])/i, "well"],
  [weddingRolesDepth, "well"],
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
