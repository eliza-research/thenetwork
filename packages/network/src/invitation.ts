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
// Patience with me is the same depth statement in every phrasing, in
// one table instead of one pattern per phrasing: her being so, always,
// incredibly or endlessly patient with me, having always been patient
// with me, showing or having so much or endless patience with me,
// never losing patience or her patience with me, never running out of
// patience with me, being patient with me even when I am difficult or
// when I am struggling, putting up with me, all my nonsense or my
// moods, putting up with me no matter what, tolerating my nonsense or
// all my quirks, bearing with me or bearing with me through
// everything, giving me time or space to figure things out, never
// rushing or hurrying me, letting me take my time or go at my own
// pace, waiting for me without complaining, waiting patiently for me,
// being patient while I learn, patiently helping me learn, explaining
// things to me or answering all my questions, never getting annoyed or
// frustrated with me, never snapping at me, never raising her voice at
// me, staying calm with me, keeping her cool with me, being patient
// with my mistakes, flaws or anxiety, us being patient with each
// other or having endless patience with each other, her treating me
// with patience or patiently, her patience with me never running out
// or being endless, having the patience of a saint with me, and being
// a saint for putting up with me all read as well depth. Her never
// being patient with me, not being patient with me, having no patience
// with or for me, losing or always losing patience with me, running
// out of patience with me, being impatient or so impatient with me,
// never putting up with me, not being willing to put up with me, not
// tolerating my quirks, always rushing or hurrying me, never letting
// me take my time, getting annoyed or frustrated with me, snapping at
// me, raising her voice at me, and never bearing with me read as
// somewhat, however the negation is spelled: isn't or isn’t patient
// with me, not very patient with me, never been patient with me,
// doesn't put up with me, never waits patiently for me, never stays
// calm with me, and never gives me time to figure things out. Being a patient at a hospital, working with patients,
// patience as a virtue or in a book, being patient with students,
// children or customers, putting up with a boss, tolerating spicy
// food, waiting for a bus or patiently in line, never rushing work,
// letting students take their time, staying calm under pressure, never
// snapping at colleagues, simply being patient, having patience,
// being a patient person, explaining things patiently at work,
// answering questions at a help desk, and her patience being endless
// in the abstract state no depth: the patience has to be with me.
const patiencePhrase =
  String.raw`(?:so\s+|always\s+|incredibly\s+|endlessly\s+)?patient\s+with\s+me\b` +
  String.raw`|always\s+been\s+patient\s+with\s+me\b` +
  String.raw`|(?:shows?|has)\s+(?:so\s+much|endless)\s+patience\s+with\s+me\b` +
  String.raw`|never\s+loses?\s+(?:her\s+|his\s+|their\s+)?patience\s+with\s+me\b` +
  String.raw`|never\s+runs?\s+out\s+of\s+patience\s+with\s+me\b` +
  String.raw`|patient\s+with\s+me\s+(?:even\s+)?when\s+i\s+am\s+(?:difficult|struggling)\b` +
  String.raw`|puts?\s+up\s+with\s+(?:me|all\s+my\s+nonsense|my\s+moods)\b` +
  String.raw`|puts?\s+up\s+with\s+me\s+no\s+matter\s+what\b` +
  String.raw`|tolerates?\s+(?:my\s+nonsense|all\s+my\s+quirks)\b` +
  String.raw`|bears?\s+with\s+me(?:\s+through\s+everything)?\b` +
  String.raw`|gives?\s+me\s+(?:time|space)\s+to\s+figure\s+things\s+out\b` +
  String.raw`|never\s+(?:rushes?|hurries?)\s+me\b` +
  String.raw`|lets?\s+me\s+(?:take\s+my\s+time|go\s+at\s+my\s+own\s+pace)\b` +
  String.raw`|waits?\s+for\s+me\s+without\s+complaining\b` +
  String.raw`|waits?\s+patiently\s+for\s+me\b` +
  String.raw`|patient\s+while\s+i\s+learn\b` +
  String.raw`|patiently\s+(?:helps?\s+me\s+learn|explains?\s+things\s+to\s+me|answers?\s+all\s+my\s+questions)\b` +
  String.raw`|never\s+gets?\s+(?:annoyed|frustrated)\s+with\s+me\b` +
  String.raw`|never\s+snaps?\s+at\s+me\b` +
  String.raw`|never\s+raises?\s+(?:her|his|their)\s+voice\s+at\s+me\b` +
  String.raw`|(?:stays?\s+calm|keeps?\s+(?:her|his|their)\s+cool)\s+with\s+me\b` +
  String.raw`|patient\s+with\s+my\s+(?:mistakes|flaws|anxiety)\b` +
  String.raw`|patient\s+with\s+each\s+other\b` +
  String.raw`|endless\s+patience\s+with\s+each\s+other\b` +
  String.raw`|treats?\s+me\s+(?:with\s+patience|patiently)\b` +
  String.raw`|patience\s+with\s+me\s+(?:never\s+runs?\s+out|is\s+endless)\b` +
  String.raw`|patience\s+of\s+a\s+saint\s+with\s+me\b` +
  String.raw`|a\s+saint\s+for\s+putting\s+up\s+with\s+me\b`;
const patienceDepth = new RegExp(String.raw`\b(?:${patiencePhrase})`, "i");
// A negator before the phrase flips it, not only the forms spelled
// out next to the verb: contractions (isn't, doesn't), intervening
// adverbs or auxiliaries (not very, never been) and never or doesn't
// before the other patience verbs (waits patiently, stays calm,
// gives me time) all read as somewhat, never as well. The
// never-forms that are themselves the positive statement (never
// loses patience, never runs out of patience, never gets annoyed,
// never snaps, never raises her voice) are guarded by lookbehinds
// that accept the same whitespace as the positive patterns, so
// repeated spaces after never cannot flip them to somewhat.
const patienceNegator = String.raw`(?:never|doesn['’]t|does\s+not|don['’]t|do\s+not|won['’]t|will\s+not|wouldn['’]t|would\s+not)`;
const negatedPatiencePhrase =
  String.raw`(?:isn['’]t|aren['’]t|wasn['’]t|weren['’]t|hasn['’]t|haven['’]t|won['’]t|will\s+not|wouldn['’]t|is\s+not|are\s+not|was\s+not|were\s+not|not|never|hardly|barely)(?:\s+(?:very|really|so|always|been|being|be|ever|particularly|especially|too|that|all\s+that)){0,3}\s+patient\s+with\s+(?:me|my\s+(?:mistakes|flaws|anxiety)|each\s+other)\b` +
  String.raw`|(?:isn['’]t|aren['’]t|not|never)(?:\s+(?:very|really|ever)){0,2}\s+patient\s+while\s+i\s+learn\b` +
  String.raw`|no\s+patience\s+(?:with|for)\s+me\b` +
  String.raw`|(?<!never\s+)(?:always\s+)?loses?\s+patience\s+with\s+me\b` +
  String.raw`|(?<!never\s+)runs?\s+out\s+of\s+patience\s+with\s+me\b` +
  String.raw`|(?:so\s+)?impatient\s+with\s+me\b` +
  String.raw`|${patienceNegator}\s+(?:put|puts)\s+up\s+with\s+(?:me|all\s+my\s+nonsense|my\s+moods)\b` +
  String.raw`|(?:isn['’]t|aren['’]t|not|never)\s+(?:willing\s+to\s+put\s+up\s+with\s+me|putting\s+up\s+with\s+me|bearing\s+with\s+me|tolerating\s+(?:my\s+nonsense|(?:all\s+)?my\s+quirks))\b` +
  String.raw`|${patienceNegator}\s+(?:tolerate|tolerates)\s+(?:my\s+nonsense|(?:all\s+)?my\s+quirks)\b` +
  String.raw`|always\s+(?:rushes?|hurries?)\s+me\b` +
  String.raw`|${patienceNegator}\s+(?:let|lets)\s+me\s+(?:take\s+my\s+time|go\s+at\s+my\s+own\s+pace)\b` +
  String.raw`|(?<!never\s+)gets?\s+(?:annoyed|frustrated)\s+with\s+me\b` +
  String.raw`|(?<!never\s+)snaps?\s+at\s+me\b` +
  String.raw`|(?<!never\s+)raises?\s+(?:her|his|their)\s+voice\s+at\s+me\b` +
  String.raw`|${patienceNegator}\s+(?:bear|bears)\s+with\s+me\b` +
  String.raw`|${patienceNegator}\s+(?:wait|waits)\s+(?:patiently\s+for\s+me|for\s+me\s+without\s+complaining)\b` +
  String.raw`|${patienceNegator}\s+(?:stay|stays)\s+calm\s+with\s+me\b` +
  String.raw`|${patienceNegator}\s+(?:keep|keeps)\s+(?:her|his|their)\s+cool\s+with\s+me\b` +
  String.raw`|${patienceNegator}\s+(?:give|gives)\s+me\s+(?:time|space)\s+to\s+figure\s+things\s+out\b` +
  String.raw`|${patienceNegator}\s+(?:treat|treats)\s+me\s+(?:with\s+patience|patiently)\b` +
  String.raw`|${patienceNegator}\s+(?:show|shows|have|has)\s+(?:so\s+much|endless)\s+patience\s+with\s+(?:me|each\s+other)\b` +
  String.raw`|(?:doesn['’]t|does\s+not|never)\s+(?:have\s+)?(?:the\s+)?patience\s+of\s+a\s+saint\s+with\s+me\b` +
  String.raw`|not\s+a\s+saint\s+for\s+putting\s+up\s+with\s+me\b`;
const negatedPatienceDepth = new RegExp(String.raw`\b(?:${negatedPatiencePhrase})`, "i");
const individualDepths = [
  [singleMeetingDepth, "met_once"],
  [negatedStrongDepth, "somewhat"],
  [negatedPatienceDepth, "somewhat"],
  [/\b(?:not|never|hardly|barely|(?:are|is|were|was)n['’]?t|(?:do|would)(?:n['’]?t| not)\s+(?:really\s+)?say\s+(?:(?:we|they)(?:['’]?re| are)|(?:he|she)(?:['’]?s| is)))\s+(?:(?:really|very|super|all that|particularly|especially|too|that|been|my|her|his|their)\s+){0,3}(?:best\s+friends?|besties|bestie|inseparable)\b(?!['’])/i, "somewhat"],
  [/\b(?:somewhat|a little|acquaintances?|casually)\b/i, "somewhat"],
  [/\b(?:well|close(?: friends)?|very close|besties|bestie|inseparable)\b/i, "well"],
  [/(?:^|[.!;,\n])\s*(?:my\s+)?best\s+friends?\b(?!['’])|\b(?:we(?:['’]?re| are|['’]?ve been| have been)\s+best\s+friends|(?:(?:he|she)(?:['’]?s| is)\s+my\s+best\s+friend|they(?:['’]?re| are)\s+my\s+best\s+friends?))\b(?!['’])/i, "well"],
  [patienceDepth, "well"],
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
