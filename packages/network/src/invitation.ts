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
// Financial and legal trust between us is the same depth statement
// in every phrasing, in one table instead of one pattern per
// phrasing: her or him lending me a stated sum in pounds or dollars
// or her or his savings, me lending her or him a stated sum or my
// savings, her or him covering my rent for months or when I lost my
// job, me covering her rent, bailing each other out over rent or
// debt, and helping each other clear debts all read as well depth,
// as do co-signing each other's loan or mortgage, acting or being
// guarantor for each other's flat, and guaranteeing each other's
// loan. Having, sharing or opening a joint bank or savings account,
// sharing our finances, our finances being intertwined, adding each
// other to a bank account and having access to each other's bank
// account read the same, as do being or naming each other executor
// of a will, being, listing or putting each other down as next of
// kin, having, holding or being given power of attorney for each
// other or over my affairs, being a beneficiary of my will, leaving
// each other a house or flat in a will, and being in her will.
// Knowing all or any of each other's passwords, giving each other
// passwords, knowing my bank PIN and knowing my online banking
// login read the same. Never or refusing to lend each other
// anything or a stated sum, never lending me a penny, never or
// refusing to co-sign each other's loan or mortgage, refusing or
// never being or acting as guarantor, not sharing finances, never
// sharing a bank account with me, never naming each other executor
// of a will, never listing her as my next of kin, never giving
// each other power of attorney, never telling her my passwords,
// never sharing her passwords with me and never bailing me out read
// as somewhat. Her lending her sister a stated sum, me lending my
// brother one, borrowing an umbrella or a pen, working in a bank,
// being a bank manager, my accountant or my solicitor, her having
// a savings account, me having a joint account with my sister,
// sharing a calendar, splitting the dinner bill, owing a coffee,
// writing or making a will, being executor of her mother's will,
// knowing my address, forgetting or changing a password, being my
// landlord, me renting my flat from her, working together, plain
// "we are friends", her being my neighbour and her taking out a
// mortgage state no depth: the money or legal standing has to be
// entrusted between the two of us. Bare trust, trusting her with my
// kids, home or pets, holding a spare key and being my emergency
// contact, and abstract support stay in their own tables; this one
// is the financial and legal trust itself.
const financialLegalTrustPhrase =
  String.raw`(?:she|he)\s+lent\s+me\s+(?:(?:£|\$)[\d,]+|(?:\w+\s+){0,2}(?:pounds|dollars)|(?:her|his)\s+savings)\b` +
  String.raw`|i\s+lent\s+(?:her|him)\s+(?:(?:£|\$)[\d,]+|(?:\w+\s+){0,2}(?:pounds|dollars)|my\s+savings)\b` +
  String.raw`|(?:she|he)\s+covered\s+my\s+rent\b|i\s+covered\s+(?:her|his)\s+rent\b` +
  String.raw`|(?:she|he)\s+bailed\s+me\s+out\b|i\s+bailed\s+(?:her|him)\s+out\b` +
  String.raw`|(?:she|he)\s+helped\s+me\s+clear\s+my\s+debts?\b|i\s+helped\s+(?:her|him)\s+clear\s+(?:her|his)\s+debts?\b` +
  String.raw`|(?:she|he)\s+co-?signed\s+my\s+(?:loan|mortgage)\b|i\s+co-?signed\s+(?:her|his)\s+(?:loan|mortgage)\b` +
  String.raw`|(?:she|he)\s+(?:acted\s+as|is|was)\s+(?:my\s+)?guarantor\b|i\s+(?:acted\s+as|was)\s+guarantor\s+for\s+(?:her|him|her\s+flat|his\s+flat)\b` +
  String.raw`|(?:she|he)\s+guaranteed\s+my\s+loan\b|i\s+guaranteed\s+(?:her|his)\s+loan\b` +
  String.raw`|we\s+(?:have|share|opened)\s+a\s+joint\s+(?:bank\s+|savings\s+)?account\b` +
  String.raw`|we\s+share\s+(?:our\s+)?finances\b|our\s+finances\s+are\s+intertwined\b` +
  String.raw`|(?:she|he)\s+added\s+me\s+to\s+(?:her|his)\s+bank\s+account\b|i\s+added\s+(?:her|him)\s+to\s+my\s+bank\s+account\b` +
  String.raw`|(?:she|he)\s+has\s+access\s+to\s+my\s+bank\s+account\b|i\s+have\s+access\s+to\s+(?:her|his)\s+bank\s+account\b` +
  String.raw`|(?:she|he)\s+is\s+(?:the\s+)?executor\s+of\s+my\s+will\b|i\s+named\s+(?:her|him)\s+(?:as\s+)?executor\s+of\s+my\s+will\b` +
  String.raw`|(?:she|he)\s+named\s+me\s+(?:as\s+)?executor\s+of\s+(?:her|his)\s+will\b` +
  String.raw`|(?:she|he)\s+is\s+my\s+next\s+of\s+kin\b|i\s+am\s+(?:her|his)\s+next\s+of\s+kin\b` +
  String.raw`|i\s+(?:listed|put)\s+(?:her|him)\s+(?:down\s+)?as\s+my\s+next\s+of\s+kin\b` +
  String.raw`|(?:she|he)\s+(?:listed|put)\s+me\s+(?:down\s+)?as\s+(?:her|his)\s+next\s+of\s+kin\b` +
  String.raw`|(?:she|he)\s+(?:has|holds)\s+power\s+of\s+attorney\s+(?:for\s+me|over\s+my\s+affairs)\b` +
  String.raw`|i\s+hold\s+power\s+of\s+attorney\s+for\s+(?:her|him)\b` +
  String.raw`|i\s+gave\s+(?:her|him)\s+power\s+of\s+attorney\b` +
  String.raw`|(?:she|he)\s+is\s+a\s+beneficiary\s+of\s+my\s+will\b|i\s+am\s+a\s+beneficiary\s+of\s+(?:her|his)\s+will\b` +
  String.raw`|i\s+left\s+(?:her|him)\s+(?:my\s+)?(?:house|flat)\s+in\s+my\s+will\b` +
  String.raw`|(?:she|he)\s+left\s+me\s+(?:her|his)\s+(?:house|flat)\s+in\s+(?:her|his)\s+will\b` +
  String.raw`|i\s+am\s+in\s+(?:her|his)\s+will\b|(?:she|he)\s+is\s+in\s+my\s+will\b` +
  String.raw`|(?:she|he)\s+knows\s+(?:all\s+)?my\s+passwords?\b|i\s+know\s+(?:her|his)\s+passwords?\b` +
  String.raw`|(?:she|he)\s+gave\s+me\s+(?:her|his)\s+passwords?\b|i\s+gave\s+(?:her|him)\s+my\s+passwords?\b` +
  String.raw`|(?:she|he)\s+knows\s+my\s+(?:bank\s+pin|online\s+banking\s+login)\b`;
const financialLegalTrustDepth = new RegExp(String.raw`\b(?:${financialLegalTrustPhrase})`, "i");
const negatedFinancialLegalTrustPhrase =
  String.raw`(?:she|he)\s+(?:would\s+never|never|refused\s+to|wouldn['’]t|would\s+not)\s+lend\s+me\b` +
  String.raw`|i\s+(?:would\s+never|never|wouldn['’]t|would\s+not)\s+lend\s+(?:her|him)\b` +
  String.raw`|(?:she|he)\s+never\s+lends\s+me\b|(?:she|he)\s+never\s+lent\s+me\s+a\s+penny\b` +
  String.raw`|(?:she|he)\s+(?:wouldn['’]t|would\s+not|refused\s+to|would\s+never|never)\s+co-?sign\s+my\s+(?:loan|mortgage)\b` +
  String.raw`|i\s+(?:would\s+never|never|wouldn['’]t|would\s+not)\s+co-?sign\s+(?:her|his)\s+(?:loan|mortgage)\b` +
  String.raw`|(?:she|he)\s+(?:refused\s+to\s+be|would\s+never\s+(?:be|act\s+as))\s+(?:my\s+)?guarantor\b` +
  String.raw`|we\s+(?:do\s+not|don['’]t|never)\s+share\s+(?:our\s+)?finances\b` +
  String.raw`|(?:she|he)\s+would\s+never\s+share\s+a\s+bank\s+account\s+with\s+me\b` +
  String.raw`|i\s+would\s+never\s+name\s+(?:her|him)\s+executor\s+of\s+my\s+will\b` +
  String.raw`|(?:she|he)\s+would\s+never\s+name\s+me\s+executor\s+of\s+(?:her|his)\s+will\b` +
  String.raw`|i\s+would\s+never\s+list\s+(?:her|him)\s+as\s+my\s+next\s+of\s+kin\b` +
  String.raw`|(?:she|he)\s+would\s+never\s+give\s+me\s+power\s+of\s+attorney\b` +
  String.raw`|i\s+would\s+never\s+give\s+(?:her|him)\s+power\s+of\s+attorney\b` +
  String.raw`|i\s+would\s+never\s+tell\s+(?:her|him)\s+my\s+passwords?\b` +
  String.raw`|(?:she|he)\s+would\s+never\s+share\s+(?:her|his)\s+passwords?\s+with\s+me\b` +
  String.raw`|(?:she|he)\s+(?:wouldn['’]t|would\s+not|refused\s+to|would\s+never|never)\s+(?:bail\s+me\s+out|cover\s+my\s+rent)\b`;
const negatedFinancialLegalTrustDepth = new RegExp(String.raw`\b(?:${negatedFinancialLegalTrustPhrase})`, "i");
const individualDepths = [
  [singleMeetingDepth, "met_once"],
  [negatedStrongDepth, "somewhat"],
  [negatedFinancialLegalTrustDepth, "somewhat"],
  [/\b(?:not|never|hardly|barely|(?:are|is|were|was)n['’]?t|(?:do|would)(?:n['’]?t| not)\s+(?:really\s+)?say\s+(?:(?:we|they)(?:['’]?re| are)|(?:he|she)(?:['’]?s| is)))\s+(?:(?:really|very|super|all that|particularly|especially|too|that|been|my|her|his|their)\s+){0,3}(?:best\s+friends?|besties|bestie|inseparable)\b(?!['’])/i, "somewhat"],
  [/\b(?:somewhat|a little|acquaintances?|casually)\b/i, "somewhat"],
  [/\b(?:well|close(?: friends)?|very close|besties|bestie|inseparable)\b/i, "well"],
  [/(?:^|[.!;,\n])\s*(?:my\s+)?best\s+friends?\b(?!['’])|\b(?:we(?:['’]?re| are|['’]?ve been| have been)\s+best\s+friends|(?:(?:he|she)(?:['’]?s| is)\s+my\s+best\s+friend|they(?:['’]?re| are)\s+my\s+best\s+friends?))\b(?!['’])/i, "well"],
  [financialLegalTrustDepth, "well"],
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
