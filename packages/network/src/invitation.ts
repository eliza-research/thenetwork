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
// Shared laughter and a matching sense of humour stated as depth are the
// same statement in every phrasing, in one table instead of one pattern per
// phrasing: her always making me laugh, making me laugh like no one else,
// nobody or no one making me laugh like her or like she does, her making me
// laugh every day, every time we talk or whenever we talk, her having me in
// stitches or crying with laughter, her making me cry laughing or laugh
// until I cry or until my stomach hurts, us laughing together all the time,
// always laughing together, laughing for hours, being able to laugh for
// hours, spending hours laughing together, never stopping laughing
// together, laughing at or finding the same things funny, sharing the same
// sense of humour, our senses of humour matching or being identical, her
// being the funniest person I know, her always knowing how to make me
// laugh or always being able to make me laugh, us laughing about
// everything or being able to laugh about anything, laughing even on bad
// days, her making even bad days funny, her cracking me up, us cracking
// each other up or cracking up laughing together, being in fits of
// laughter together, ending up in fits of laughter, laughing with her
// being my favourite thing, loving laughing with her, nobody else making
// me laugh that hard, her making me laugh harder than anyone, us laughing
// until we cry, sharing so much laughter, having so much laughter
// together, our friendship being full of laughter, there always being
// laughter when we are together, and her bringing so much laughter into my
// life or filling my life with laughter all read as well depth. Negating
// one, her never making me laugh, her not making me laugh, us never or not
// laughing together, us rarely, hardly or barely laughing together, us
// having different senses of humour, our senses of humour or our humour
// not matching, us not sharing a sense of humour, her having no sense of
// humour, me never finding her funny, us not finding the same things
// funny, me not being able to make her laugh, her never laughing at my
// jokes, her never cracking me up, or there being no laughter in our
// friendship reads as somewhat. Her being funny, her telling a funny joke,
// me laughing at a joke, laughing gas, a laugh track, her laughing a lot,
// her laugh being loud, a comedy making me laugh, us watching a comedy
// together, her having a good sense of humour, humour being important, me
// loving comedy, her laughing at work, us laughing at a film and a comedian
// making me laugh state no depth. Laughing about old memories together is
// the separate shared-memories table and is not repeated here.
const laughterPhrase =
  String.raw`(?:she|he|they)\s+always\s+makes?\s+me\s+laugh` +
  String.raw`|(?:she|he|they)\s+makes?\s+me\s+laugh\s+like\s+no\s+one\s+else` +
  String.raw`|(?:nobody|no\s+one)\s+makes\s+me\s+laugh\s+like\s+(?:her|him|them|she\s+does|he\s+does|they\s+do)` +
  String.raw`|(?:she|he|they)\s+makes?\s+me\s+laugh\s+(?:every\s+day|every\s+time\s+we\s+talk|whenever\s+we\s+talk)` +
  String.raw`|(?:she|he|they)\s+has\s+me\s+(?:in\s+stitches|crying\s+with\s+laughter)` +
  String.raw`|(?:she|he|they)\s+makes?\s+me\s+(?:cry\s+laughing|laugh\s+until\s+i\s+cry|laugh\s+until\s+my\s+stomach\s+hurts)` +
  String.raw`|we\s+laugh\s+together\s+all\s+the\s+time` +
  String.raw`|we(?:['’]re|\s+are)\s+always\s+laughing\s+together` +
  String.raw`|we\s+laugh\s+for\s+hours` +
  String.raw`|we\s+can\s+laugh\s+for\s+hours` +
  String.raw`|we\s+spend\s+hours\s+laughing\s+together` +
  String.raw`|we\s+never\s+stop\s+laughing\s+together` +
  String.raw`|we\s+laugh\s+at\s+the\s+same\s+things` +
  String.raw`|we\s+find\s+the\s+same\s+things\s+funny` +
  String.raw`|we\s+(?:have|share)\s+the\s+same\s+sense\s+of\s+humou?r` +
  String.raw`|our\s+senses\s+of\s+humou?r\s+(?:match|are\s+identical)` +
  String.raw`|our\s+humou?r\s+is\s+identical` +
  String.raw`|(?:she|he|they)(?:['’]s|\s+is|\s+are)\s+the\s+funniest\s+person\s+i\s+know` +
  String.raw`|(?:she|he|they)\s+always\s+knows?\s+how\s+to\s+make\s+me\s+laugh` +
  String.raw`|(?:she|he|they)\s+can\s+always\s+make\s+me\s+laugh` +
  String.raw`|we\s+laugh\s+about\s+everything` +
  String.raw`|we\s+can\s+laugh\s+about\s+anything` +
  String.raw`|we\s+laugh\s+even\s+on\s+bad\s+days` +
  String.raw`|(?:she|he|they)\s+makes?\s+even\s+bad\s+days\s+funny` +
  String.raw`|(?:she|he|they)\s+cracks?\s+me\s+up` +
  String.raw`|we\s+crack\s+each\s+other\s+up` +
  String.raw`|we\s+crack\s+up\s+laughing\s+together` +
  String.raw`|we(?:['’]re|\s+are)\s+in\s+fits\s+of\s+laughter\s+together` +
  String.raw`|we\s+end\s+up\s+in\s+fits\s+of\s+laughter` +
  String.raw`|laughing\s+with\s+(?:her|him|them)\s+is\s+my\s+(?:favourite|favorite)\s+thing` +
  String.raw`|i\s+love\s+laughing\s+with\s+(?:her|him|them)` +
  String.raw`|nobody\s+else\s+makes\s+me\s+laugh\s+that\s+hard` +
  String.raw`|(?:she|he|they)\s+makes?\s+me\s+laugh\s+harder\s+than\s+anyone` +
  String.raw`|we\s+laugh\s+until\s+we\s+cry` +
  String.raw`|we\s+share\s+so\s+much\s+laughter` +
  String.raw`|we\s+have\s+so\s+much\s+laughter\s+together` +
  String.raw`|our\s+friendship\s+is\s+full\s+of\s+laughter` +
  String.raw`|there(?:['’]s|\s+is)\s+always\s+laughter\s+when\s+we(?:['’]re|\s+are)\s+together` +
  String.raw`|(?:she|he|they)\s+brings?\s+so\s+much\s+laughter\s+into\s+my\s+life` +
  String.raw`|(?:she|he|they)\s+fills?\s+my\s+life\s+with\s+laughter`;
const laughterDepth = new RegExp(String.raw`\b(?:${laughterPhrase})\b`, "i");
const negatedLaughterPhrase =
  String.raw`(?:she|he|they)\s+never\s+makes?\s+me\s+laugh` +
  String.raw`|(?:she|he|they)\s+(?:doesn['’]t|don['’]t)\s+make\s+me\s+laugh` +
  String.raw`|we\s+never\s+laugh\s+together` +
  String.raw`|we\s+don['’]t\s+laugh\s+together` +
  String.raw`|we\s+(?:rarely|hardly|barely)\s+laugh\s+together` +
  String.raw`|we\s+have\s+different\s+senses\s+of\s+humou?r` +
  String.raw`|our\s+senses\s+of\s+humou?r\s+don['’]t\s+match` +
  String.raw`|our\s+humou?r\s+doesn['’]t\s+match` +
  String.raw`|we\s+don['’]t\s+share\s+a\s+sense\s+of\s+humou?r` +
  String.raw`|(?:she|he|they)\s+has\s+no\s+sense\s+of\s+humou?r` +
  String.raw`|i\s+never\s+find\s+(?:her|him|them)\s+funny` +
  String.raw`|we\s+don['’]t\s+find\s+the\s+same\s+things\s+funny` +
  String.raw`|i\s+can['’]t\s+make\s+(?:her|him|them)\s+laugh` +
  String.raw`|(?:she|he|they)\s+never\s+laughs?\s+at\s+my\s+jokes` +
  String.raw`|(?:she|he|they)\s+never\s+cracks?\s+me\s+up` +
  String.raw`|there(?:['’]s|\s+is)\s+no\s+laughter\s+in\s+our\s+friendship`;
const negatedLaughterDepth = new RegExp(String.raw`\b(?:${negatedLaughterPhrase})\b`, "i");
const individualDepths = [
  [singleMeetingDepth, "met_once"],
  [negatedStrongDepth, "somewhat"],
  [negatedLaughterDepth, "somewhat"],
  [/\b(?:not|never|hardly|barely|(?:are|is|were|was)n['’]?t|(?:do|would)(?:n['’]?t| not)\s+(?:really\s+)?say\s+(?:(?:we|they)(?:['’]?re| are)|(?:he|she)(?:['’]?s| is)))\s+(?:(?:really|very|super|all that|particularly|especially|too|that|been|my|her|his|their)\s+){0,3}(?:best\s+friends?|besties|bestie|inseparable)\b(?!['’])/i, "somewhat"],
  [/\b(?:somewhat|a little|acquaintances?|casually)\b/i, "somewhat"],
  [/\b(?:well|close(?: friends)?|very close|besties|bestie|inseparable)\b/i, "well"],
  [/(?:^|[.!;,\n])\s*(?:my\s+)?best\s+friends?\b(?!['’])|\b(?:we(?:['’]?re| are|['’]?ve been| have been)\s+best\s+friends|(?:(?:he|she)(?:['’]?s| is)\s+my\s+best\s+friend|they(?:['’]?re| are)\s+my\s+best\s+friends?))\b(?!['’])/i, "well"],
  [laughterDepth, "well"],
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
