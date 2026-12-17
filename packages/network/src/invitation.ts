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
// Being trusted with the other's children, home, pets or plants is
// the same depth statement in every phrasing, in one table instead
// of one pattern per phrasing: her or him looking after my kids,
// children, daughter, son, cat, dog, house, flat or plants, me
// looking after hers or his, her or him babysitting my children or
// babysitting for me, me babysitting hers or his or for her,
// house-sitting for each other, feeding each other's cat or dog,
// watering each other's plants, walking each other's dog, me
// leaving my kids, children or dog with her or him, her or him
// leaving theirs with me, me trusting her or him with my kids,
// children, house or dog, her or him trusting me with theirs,
// picking each other's children up from school, her or him
// collecting my post or mail, checking on or keeping an eye on my
// house or flat while I am away, me checking on hers, her or him
// staying at mine while I am away, dog-sitting, cat-sitting or
// pet-sitting for each other, and her being the only person I would
// leave my kids with all read as well depth. Me not trusting her or
// him with my kids, children, house or dog, her or him not trusting
// me with theirs, me never leaving my kids, children or dog with
// her or him, her or him never looking after my kids, refusing or
// not being willing to babysit, feed my cat, water my plants,
// house-sit for me, look after or check on my house, walk my dog or
// pick my kids up from school, and me not babysitting hers or
// looking after her dog read as somewhat. Her looking after her own
// kids or taking care of her dog, being a babysitter or dog walker,
// babysitting for the neighbours, walking dogs for a living, feeding
// her cat or watering her plants, me feeding my cat or watering my
// plants, looking after houseplants in general, house-sitting for
// strangers, trusting her judgment, either of us picking up our own
// kids from school, her checking on her own house or staying at a
// hotel, her being my neighbour, us working together, plain "we are
// friends", her loving my dog or liking cats, my kids liking her,
// her buying my daughter a present, and her having a cat state no
// depth: what matters has to be entrusted by one of us to the other.
// Holding a spare key and being my emergency contact are the
// separate reliability table; this one is the entrusted care itself.
const caredForMine =
  String.raw`my\s+(?:kids|children|daughter|son|baby|cat|dog|house|flat|apartment|home|plants)`;
const caredForTheirs =
  String.raw`(?:her|his)\s+(?:kids|children|daughter|son|baby|cat|dog|house|flat|apartment|home|plants)`;
const entrustedCarePhrase =
  String.raw`(?:she|he)\s+(?:always\s+)?(?:looks|looked|is\s+looking|has\s+looked)\s+after\s+${caredForMine}\b` +
  String.raw`|i\s+(?:always\s+)?(?:look|looked|am\s+looking)\s+after\s+${caredForTheirs}\b` +
  String.raw`|(?:she|he)\s+(?:always\s+)?(?:babysits|babysat|is\s+babysitting|has\s+babysat)\s+(?:my\s+(?:kids|children|daughter|son|baby)|for\s+(?:me|us))\b` +
  String.raw`|i\s+(?:babysit|babysat|am\s+babysitting)\s+(?:(?:her|his)\s+(?:kids|children|daughter|son|baby)|for\s+(?:her|him))\b` +
  String.raw`|(?:she|he)\s+(?:house-sits|house-sat|is\s+house-sitting|has\s+house-sat)\s+for\s+(?:me|us)\b` +
  String.raw`|i\s+(?:house-sit|house-sat|am\s+house-sitting)\s+for\s+(?:her|him)\b` +
  String.raw`|(?:she|he)\s+(?:feeds|fed|is\s+feeding)\s+my\s+(?:cat|dog)\b` +
  String.raw`|i\s+(?:feed|fed|am\s+feeding)\s+(?:her|his)\s+(?:cat|dog)\b` +
  String.raw`|(?:she|he)\s+(?:waters|watered|is\s+watering)\s+my\s+plants\b` +
  String.raw`|i\s+(?:water|watered|am\s+watering)\s+(?:her|his)\s+plants\b` +
  String.raw`|(?:she|he)\s+(?:walks|walked|is\s+walking)\s+my\s+dog\b` +
  String.raw`|i\s+(?:walk|walked|am\s+walking)\s+(?:her|his)\s+dog\b` +
  String.raw`|i\s+(?:can\s+|could\s+)?(?:leave|left)\s+my\s+(?:kids|children|daughter|son|baby|dog|cat)\s+with\s+(?:her|him)\b` +
  String.raw`|(?:she|he)\s+(?:leaves|left)\s+(?:her|his)\s+(?:kids|children|daughter|son|baby|dog|cat)\s+with\s+me\b` +
  String.raw`|i(?:['’]d|\s+would|\s+can)?\s+trust\s+(?:her|him)\s+with\s+my\s+(?:kids|children|daughter|son|baby|house|flat|home|dog|cat)\b` +
  String.raw`|(?:she|he)\s+trusts\s+me\s+with\s+(?:her|his)\s+(?:kids|children|daughter|son|baby|house|flat|home|dog|cat)\b` +
  String.raw`|(?:she|he)\s+(?:picks|picked)\s+(?:up\s+)?my\s+(?:kids|children|daughter|son)(?:\s+up)?\s+from\s+school\b` +
  String.raw`|i\s+(?:pick|picked)\s+(?:up\s+)?(?:her|his)\s+(?:kids|children|daughter|son)(?:\s+up)?\s+from\s+school\b` +
  String.raw`|(?:she|he)\s+(?:collects|collected)\s+my\s+(?:post|mail)\b` +
  String.raw`|(?:she|he)\s+(?:checks|checked)\s+on\s+my\s+(?:house|flat|place|home)\b` +
  String.raw`|i\s+(?:check|checked)\s+on\s+(?:her|his)\s+(?:house|flat|place|home)\b` +
  String.raw`|(?:she|he)\s+(?:keeps|kept)\s+an\s+eye\s+on\s+my\s+(?:house|flat|place|home)\b` +
  String.raw`|(?:she|he)\s+(?:stayed|stays|is\s+staying)\s+at\s+(?:mine|my\s+(?:house|flat|place))\s+(?:while|when)\s+i(?:['’]m|\s+am|\s+was)\s+away\b` +
  String.raw`|(?:she|he)\s+(?:dog-sits|dog-sat|cat-sits|cat-sat|pet-sits|pet-sat)\s+(?:my\s+(?:dog|cat)|for\s+(?:me|us))\b` +
  String.raw`|i\s+(?:dog-sit|dog-sat|cat-sit|cat-sat|pet-sit|pet-sat)\s+(?:(?:her|his)\s+(?:dog|cat)|for\s+(?:her|him))\b` +
  String.raw`|(?:she|he)\s+is\s+the\s+only\s+person\s+i(?:['’]d|\s+would)\s+leave\s+my\s+(?:kids|children|baby)\s+with\b`;
const entrustedCareDepth = new RegExp(String.raw`\b(?:${entrustedCarePhrase})`, "i");
const negatedEntrustedCarePhrase =
  String.raw`i\s+(?:wouldn['’]t|would\s+never|would\s+not|don['’]t|do\s+not|couldn['’]t|could\s+never)\s+trust\s+(?:her|him)\s+with\s+my\s+(?:kids|children|daughter|son|baby|house|flat|home|dog|cat)\b` +
  String.raw`|(?:she|he)\s+(?:wouldn['’]t|would\s+never|would\s+not|doesn['’]t|does\s+not)\s+trust\s+me\s+with\s+(?:her|his)\s+(?:kids|children|daughter|son|baby|house|flat|home|dog|cat)\b` +
  String.raw`|i\s+(?:never|wouldn['’]t|would\s+never|would\s+not)\s+leave\s+my\s+(?:kids|children|daughter|son|baby|dog|cat)\s+with\s+(?:her|him)\b` +
  String.raw`|(?:she|he)\s+(?:never|doesn['’]t|does\s+not|won['’]t|wouldn['’]t|would\s+not|refused\s+to)\s+(?:look|looks)\s+after\s+my\s+(?:kids|children|daughter|son|baby|cat|dog|house|flat|home|plants)\b` +
  String.raw`|(?:she|he)\s+(?:refused\s+to|won['’]t|wouldn['’]t|would\s+not|never)\s+babysit\s+(?:my\s+(?:kids|children|daughter|son|baby)|for\s+(?:me|us))\b` +
  String.raw`|(?:she|he)\s+(?:won['’]t|wouldn['’]t|would\s+not|never)\s+(?:feeds?\s+my\s+(?:cat|dog)|waters?\s+my\s+plants|house-sits?\s+for\s+(?:me|us)|checks?\s+on\s+my\s+(?:house|flat|place|home)|walks?\s+my\s+dog)\b` +
  String.raw`|(?:she|he)\s+(?:wouldn['’]t|would\s+not|won['’]t|never)\s+pick\s+up\s+my\s+(?:kids|children|daughter|son)\s+from\s+school\b` +
  String.raw`|i\s+(?:wouldn['’]t|would\s+not|never)\s+(?:babysit\s+(?:her|his)\s+(?:kids|children|daughter|son|baby)|look\s+after\s+(?:her|his)\s+(?:kids|children|cat|dog|house|flat|plants))\b`;
const negatedEntrustedCareDepth = new RegExp(String.raw`\b(?:${negatedEntrustedCarePhrase})`, "i");
const individualDepths = [
  [singleMeetingDepth, "met_once"],
  [negatedStrongDepth, "somewhat"],
  [negatedEntrustedCareDepth, "somewhat"],
  [/\b(?:not|never|hardly|barely|(?:are|is|were|was)n['’]?t|(?:do|would)(?:n['’]?t| not)\s+(?:really\s+)?say\s+(?:(?:we|they)(?:['’]?re| are)|(?:he|she)(?:['’]?s| is)))\s+(?:(?:really|very|super|all that|particularly|especially|too|that|been|my|her|his|their)\s+){0,3}(?:best\s+friends?|besties|bestie|inseparable)\b(?!['’])/i, "somewhat"],
  [/\b(?:somewhat|a little|acquaintances?|casually)\b/i, "somewhat"],
  [/\b(?:well|close(?: friends)?|very close|besties|bestie|inseparable)\b/i, "well"],
  [/(?:^|[.!;,\n])\s*(?:my\s+)?best\s+friends?\b(?!['’])|\b(?:we(?:['’]?re| are|['’]?ve been| have been)\s+best\s+friends|(?:(?:he|she)(?:['’]?s| is)\s+my\s+best\s+friend|they(?:['’]?re| are)\s+my\s+best\s+friends?))\b(?!['’])/i, "well"],
  [entrustedCareDepth, "well"],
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
