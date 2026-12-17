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
// Growing up and school together is the same depth statement in
// every phrasing, in one table instead of one pattern per phrasing:
// us growing up together or side by side, me growing up with her
// or him, her or him growing up with me, us being raised or brought
// up together, me being raised with her, her being raised with me,
// us growing up in the same town, village, neighbourhood or on the
// same street, knowing her, him or each other since childhood,
// since we were kids, children, little or young, since she or I
// was a kid or a child, since school, primary school or our school
// days, us going to school, primary, secondary, high or elementary
// school together, going to or attending the same school, being at
// school together, being in the same class or the same year at
// school, being or having been classmates, her or him being or
// having been my classmate, us having been school friends, her or
// him being or having been my school friend, and us playing or
// having played together as kids or children, or when we were kids
// or children, all read as well depth. Us not or never growing up
// together, me not growing up with her, her not growing up with
// me, us growing up apart or in different towns, countries or
// places, not knowing each other as kids or children, me not
// knowing or never having known her as a child or a kid, us only
// meeting or meeting as adults, me only meeting her as an adult,
// us not meeting until adulthood or until we were adults, never
// going to school together, not going to the same school, going to
// or attending different schools, never having been or not being
// classmates or school friends, her never having been my classmate
// or my school friend, never or not playing together as kids, and
// not having been raised together read as somewhat. Me or her
// growing up in London or Berlin, them growing up together, me
// growing up with my sister, her growing up with her brother, my
// childhood being happy, her having a happy childhood, missing my
// childhood, visiting my childhood home, her having two children
// or working with children, me being a shy child, me going to
// school in London, her going to a good school, them going to
// school together or being classmates, my classmate being my
// brother, her being a teacher at a school, me working at a
// school, the school being closed, her kids going to school, her
// being my sister's childhood friend, us meeting at university,
// her being my neighbour, us working together, me playing football
// as a kid, her playing with her sister as a kid, and plain "we
// are friends" state no depth: the childhood has to be ours,
// shared. The childhood-friend and friends-since noun forms are a
// separate table; this one is the growing-up and school verbs.
const growingUpPhrase =
  String.raw`we\s+grew\s+up\s+(?:together|side\s+by\s+side)\b` +
  String.raw`|i\s+grew\s+up\s+with\s+(?:her|him)\b` +
  String.raw`|(?:she|he)\s+grew\s+up\s+with\s+me\b` +
  String.raw`|we\s+were\s+(?:raised|brought\s+up)\s+together\b` +
  String.raw`|i\s+was\s+raised\s+with\s+(?:her|him)\b` +
  String.raw`|(?:she|he)\s+was\s+raised\s+with\s+me\b` +
  String.raw`|we\s+grew\s+up\s+(?:in\s+the\s+same\s+(?:town|village|neighbourhood|neighborhood|area|city)|on\s+the\s+same\s+street)\b` +
  String.raw`|(?:(?:i|we)(?:['’]ve|\s+have)\s+)?known\s+(?:her|him|each\s+other)\s+since\s+(?:childhood|school|primary\s+school|our\s+school\s+days|we\s+were\s+(?:kids|children|little|young))\b` +
  String.raw`|i(?:['’]ve|\s+have)\s+known\s+(?:her|him)\s+since\s+(?:she|he|i)\s+was\s+(?:a\s+(?:kid|child)|little)\b` +
  String.raw`|we\s+went\s+to\s+(?:(?:primary|secondary|high|elementary|grade)\s+)?school\s+together\b` +
  String.raw`|we\s+(?:went\s+to|attended)\s+the\s+same\s+school\b` +
  String.raw`|we\s+were\s+at\s+school\s+together\b` +
  String.raw`|we\s+were\s+in\s+the\s+same\s+(?:class|year\s+at\s+school)\b` +
  String.raw`|we(?:['’]re|\s+are|\s+were)\s+classmates\b` +
  String.raw`|(?:she|he)(?:['’]s|\s+is|\s+was)\s+my\s+classmate\b` +
  String.raw`|we\s+were\s+school\s+friends\b` +
  String.raw`|(?:she|he)(?:['’]s|\s+is|\s+was)\s+my\s+school\s+friend\b` +
  String.raw`|we\s+(?:used\s+to\s+play|played)\s+together\s+(?:as\s+(?:kids|children)|when\s+we\s+were\s+(?:kids|children))\b`;
const growingUpDepth = new RegExp(String.raw`\b(?:${growingUpPhrase})`, "i");
const negatedGrowingUpPhrase =
  String.raw`we\s+(?:didn['’]t|did\s+not)\s+grow\s+up\s+together\b` +
  String.raw`|we\s+never\s+grew\s+up\s+together\b` +
  String.raw`|i\s+(?:didn['’]t|did\s+not)\s+grow\s+up\s+with\s+(?:her|him)\b` +
  String.raw`|(?:she|he)\s+(?:didn['’]t|did\s+not)\s+grow\s+up\s+with\s+me\b` +
  String.raw`|we\s+grew\s+up\s+apart\b` +
  String.raw`|we\s+grew\s+up\s+in\s+different\s+(?:towns|countries|places|cities)\b` +
  String.raw`|we\s+(?:didn['’]t|did\s+not)\s+know\s+each\s+other\s+as\s+(?:kids|children)\b` +
  String.raw`|i\s+(?:(?:didn['’]t|did\s+not)\s+know|never\s+knew)\s+(?:her|him)\s+as\s+a\s+(?:child|kid)\b` +
  String.raw`|we\s+(?:only\s+)?met\s+as\s+adults\b` +
  String.raw`|i\s+only\s+met\s+(?:her|him)\s+as\s+an\s+adult\b` +
  String.raw`|we\s+(?:didn['’]t|did\s+not)\s+meet\s+until\s+(?:adulthood|we\s+were\s+adults)\b` +
  String.raw`|we\s+never\s+went\s+to\s+school\s+together\b` +
  String.raw`|we\s+(?:didn['’]t|did\s+not)\s+go\s+to\s+the\s+same\s+school\b` +
  String.raw`|we\s+(?:went\s+to|attended)\s+different\s+schools\b` +
  String.raw`|we\s+(?:were\s+never|weren['’]t|were\s+not)\s+(?:classmates|school\s+friends)\b` +
  String.raw`|(?:she|he)\s+was\s+never\s+my\s+(?:classmate|school\s+friend)\b` +
  String.raw`|we\s+(?:never\s+played|(?:didn['’]t|did\s+not)\s+play)\s+together\s+as\s+(?:kids|children)\b` +
  String.raw`|we\s+(?:weren['’]t|were\s+not)\s+raised\s+together\b`;
const negatedGrowingUpDepth = new RegExp(String.raw`\b(?:${negatedGrowingUpPhrase})`, "i");
const individualDepths = [
  [singleMeetingDepth, "met_once"],
  [negatedStrongDepth, "somewhat"],
  [negatedGrowingUpDepth, "somewhat"],
  [/\b(?:not|never|hardly|barely|(?:are|is|were|was)n['’]?t|(?:do|would)(?:n['’]?t| not)\s+(?:really\s+)?say\s+(?:(?:we|they)(?:['’]?re| are)|(?:he|she)(?:['’]?s| is)))\s+(?:(?:really|very|super|all that|particularly|especially|too|that|been|my|her|his|their)\s+){0,3}(?:best\s+friends?|besties|bestie|inseparable)\b(?!['’])/i, "somewhat"],
  [/\b(?:somewhat|a little|acquaintances?|casually)\b/i, "somewhat"],
  [/\b(?:well|close(?: friends)?|very close|besties|bestie|inseparable)\b/i, "well"],
  [/(?:^|[.!;,\n])\s*(?:my\s+)?best\s+friends?\b(?!['’])|\b(?:we(?:['’]?re| are|['’]?ve been| have been)\s+best\s+friends|(?:(?:he|she)(?:['’]?s| is)\s+my\s+best\s+friend|they(?:['’]?re| are)\s+my\s+best\s+friends?))\b(?!['’])/i, "well"],
  [growingUpDepth, "well"],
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
