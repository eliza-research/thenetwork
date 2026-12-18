import type { AppId, MemberId } from "@thenetwork/core";
import { publicSignupUsesBrowser } from "@thenetwork/core/rules/siteEnrollment";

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
// Being there through pregnancy, birth and a new baby is the
// same depth statement in every phrasing, in one table instead
// of one pattern per phrasing: being the first person told about
// a pregnancy, being there when one of us found out, coming to
// tell parents, coming to scans, antenatal and midwife
// appointments and antenatal classes, staying during bed rest,
// doing the shopping when heavily pregnant, setting up the
// nursery, putting together the cot, throwing or organising a
// baby shower and packing the hospital bag read as well depth,
// as do being each other's birth partner, holding a hand or
// staying through labour, timing contractions, massaging a back
// during labour, driving to hospital when labour started, being
// in or waiting outside the delivery room, being there when a
// baby, daughter or son was born, flying home for labour, taking
// time off when a baby was born, looking after a toddler or
// picking kids up from school during labour, staying overnight
// or moving in after the birth, bringing meals, cooking in the
// first weeks, doing or helping with night feeds, holding a baby
// or looking after a newborn so a parent could sleep, sitting
// through a 3am breastfeed, checking in or calling every day
// after the birth, cleaning the house, making sure a new parent
// ate, helping through postpartum or postnatal depression,
// sitting with or holding each other after a miscarriage,
// driving to hospital during a miscarriage, coming to fertility
// clinic or IVF appointments, sitting through IVF treatment,
// giving fertility injections, and being there through a whole
// pregnancy. Not calling when a baby was born, never visiting
// after, not being there at the birth, disappearing after a
// pregnancy began, never asking about a pregnancy or after a
// birth, refusing to help after a birth or visit in hospital,
// saying a baby was ruining a life, never holding the baby, not
// coming to a baby shower, never checking after a miscarriage,
// calling a miscarriage for the best, blaming a parent for one,
// stopping calling after a pregnancy, never mentioning the baby
// again, leaving when labour started, refusing a hospital drive
// in labour, dismissing postpartum depression and complaining
// about a baby crying read as somewhat. Her being pregnant, him
// having a baby, working as a midwife, obstetrician or at a
// fertility clinic, going to a sister's baby shower, holding a
// baby at the park, buying baby clothes or a cot, a baby crying,
// breastfeeding her own baby, going into labour, a baby being
// born, having a miscarriage or doing IVF on her own, painting a
// nursery or driving a sister to hospital, cooking dinner,
// visiting a hospital, taking time off for a holiday, flying
// home for Christmas, plain "we are friends", her being my
// neighbour, working together and her having a toddler state no
// depth: the pregnancy, birth or new baby has to be one of ours,
// shared between the two of us. Abstract support and kindness,
// caring through illness and hospital, chosen wedding and
// godparent roles, being trusted with kids, home and pets, and
// being there through bereavement or a breakup stay in their own
// tables; this one is pregnancy, birth and the new baby itself.
const pregnancyPhrase =
  String.raw`(?:she|he)\s+was\s+the\s+first\s+person\s+i\s+told\s+i\s+was\s+pregnant\b` +
  String.raw`|i\s+was\s+the\s+first\s+person\s+(?:she|he)\s+told\s+(?:she|he)\s+was\s+pregnant\b` +
  String.raw`|(?:she|he)\s+was\s+there\s+when\s+i\s+found\s+out\s+i\s+was\s+pregnant\b` +
  String.raw`|(?:she|he)\s+came\s+with\s+me\s+to\s+tell\s+my\s+parents\s+i\s+was\s+pregnant\b` +
  String.raw`|i\s+came\s+with\s+(?:her|him)\s+to\s+tell\s+(?:her|his)\s+parents\s+(?:she|he)\s+was\s+pregnant\b` +
  String.raw`|(?:she|he)\s+came\s+with\s+me\s+to\s+my\s+first\s+scan\b` +
  String.raw`|i\s+went\s+with\s+(?:her|him)\s+to\s+(?:her|his)\s+first\s+scan\b` +
  String.raw`|(?:she|he)\s+came\s+to\s+every\s+scan\s+with\s+me\b` +
  String.raw`|(?:she|he)\s+drove\s+me\s+to\s+my\s+antenatal\s+appointments\b` +
  String.raw`|i\s+drove\s+(?:her|him)\s+to\s+(?:her|his)\s+antenatal\s+appointments\b` +
  String.raw`|(?:she|he)\s+came\s+with\s+me\s+to\s+my\s+midwife\s+appointments\b` +
  String.raw`|(?:she|he)\s+came\s+to\s+antenatal\s+classes\s+with\s+me\b` +
  String.raw`|(?:she|he)\s+stayed\s+with\s+me\s+when\s+i\s+was\s+on\s+bed\s+rest\s+during\s+my\s+pregnancy\b` +
  String.raw`|(?:she|he)\s+did\s+my\s+shopping\s+when\s+i\s+was\s+heavily\s+pregnant\b` +
  String.raw`|(?:she|he)\s+helped\s+me\s+set\s+up\s+the\s+nursery\s+for\s+my\s+baby\b` +
  String.raw`|(?:she|he)\s+put\s+together\s+the\s+cot\s+for\s+my\s+baby\b` +
  String.raw`|(?:she|he)\s+(?:threw\s+me\s+a|organised\s+my|organized\s+my)\s+baby\s+shower\b` +
  String.raw`|(?:she|he)\s+packed\s+my\s+hospital\s+bag\s+with\s+me\s+before\s+the\s+birth\b` +
  String.raw`|(?:she|he)\s+was\s+my\s+birth\s+partner\b` +
  String.raw`|i\s+was\s+(?:her|his)\s+birth\s+partner\b` +
  String.raw`|(?:she|he)\s+held\s+my\s+hand\s+through\s+(?:labour|labor)\b` +
  String.raw`|(?:she|he)\s+stayed\s+with\s+me\s+through\s+(?:labour|labor)\b` +
  String.raw`|i\s+held\s+(?:her|his)\s+hand\s+through\s+(?:labour|labor)\b` +
  String.raw`|(?:she|he)\s+timed\s+my\s+contractions\b` +
  String.raw`|(?:she|he)\s+massaged\s+my\s+back\s+during\s+(?:labour|labor)\b` +
  String.raw`|(?:she|he)\s+drove\s+me\s+to\s+hospital\s+when\s+i\s+went\s+into\s+(?:labour|labor)\b` +
  String.raw`|(?:she|he)\s+was\s+in\s+the\s+delivery\s+room\s+with\s+me\b` +
  String.raw`|(?:she|he)\s+waited\s+outside\s+the\s+delivery\s+room\s+while\s+i\s+gave\s+birth\b` +
  String.raw`|(?:she|he)\s+was\s+there\s+when\s+my\s+(?:baby|daughter|son)\s+was\s+born\b` +
  String.raw`|i\s+was\s+there\s+when\s+(?:her|his)\s+(?:baby|daughter|son)\s+was\s+born\b` +
  String.raw`|(?:she|he)\s+flew\s+(?:home|back)\s+when\s+i\s+went\s+into\s+(?:labour|labor)\b` +
  String.raw`|(?:she|he)\s+took\s+time\s+off\s+work\s+when\s+my\s+baby\s+was\s+born\b` +
  String.raw`|(?:she|he)\s+looked\s+after\s+my\s+toddler\s+while\s+i\s+was\s+in\s+(?:labour|labor)\b` +
  String.raw`|(?:she|he)\s+picked\s+my\s+kids\s+up\s+from\s+school\s+when\s+i\s+was\s+in\s+(?:labour|labor)\b` +
  String.raw`|(?:she|he)\s+stayed\s+overnight\s+after\s+my\s+baby\s+was\s+born\b` +
  String.raw`|(?:she|he)\s+moved\s+in\s+for\s+the\s+first\s+month\s+after\s+my\s+baby\s+was\s+born\b` +
  String.raw`|(?:she|he)\s+brought\s+(?:meals|food)\s+over\s+after\s+my\s+baby\s+was\s+born\b` +
  String.raw`|(?:she|he)\s+cooked\s+for\s+us\s+in\s+the\s+first\s+weeks\s+after\s+our\s+baby\s+was\s+born\b` +
  String.raw`|(?:she|he)\s+did\s+the\s+night\s+feeds\s+so\s+i\s+could\s+sleep\b` +
  String.raw`|(?:she|he)\s+stayed\s+over\s+to\s+help\s+with\s+the\s+night\s+feeds\b` +
  String.raw`|(?:she|he)\s+held\s+my\s+baby\s+so\s+i\s+could\s+sleep\b` +
  String.raw`|(?:she|he)\s+looked\s+after\s+my\s+newborn\s+while\s+i\s+slept\b` +
  String.raw`|(?:she|he)\s+sat\s+with\s+me\s+while\s+i\s+breastfed\s+at\s+3\s*am\b` +
  String.raw`|(?:she|he)\s+(?:checked\s+on|called)\s+me\s+every\s+day\s+after\s+(?:i\s+gave\s+birth|my\s+baby\s+was\s+born)\b` +
  String.raw`|(?:she|he)\s+cleaned\s+my\s+house\s+after\s+my\s+baby\s+was\s+born\b` +
  String.raw`|(?:she|he)\s+made\s+sure\s+i\s+ate\s+after\s+i\s+gave\s+birth\b` +
  String.raw`|(?:she|he)\s+helped\s+me\s+through\s+my\s+(?:postpartum|postnatal)\s+depression\b` +
  String.raw`|(?:she|he)\s+stayed\s+with\s+me\s+when\s+i\s+had\s+(?:postpartum|postnatal)\s+depression\b` +
  String.raw`|(?:she|he)\s+(?:sat\s+with|held)\s+me\s+after\s+my\s+miscarriage\b` +
  String.raw`|(?:she|he)\s+drove\s+me\s+to\s+hospital\s+when\s+i\s+was\s+miscarrying\b` +
  String.raw`|(?:she|he)\s+came\s+with\s+me\s+to\s+my\s+fertility\s+clinic\s+appointments\b` +
  String.raw`|(?:she|he)\s+sat\s+with\s+me\s+through\s+my\s+ivf\s+treatment\b` +
  String.raw`|(?:she|he)\s+gave\s+me\s+my\s+fertility\s+injections\b` +
  String.raw`|i\s+came\s+with\s+(?:her|him)\s+to\s+(?:her|his)\s+ivf\s+appointments\b` +
  String.raw`|(?:she|he)\s+was\s+there\s+through\s+my\s+whole\s+pregnancy\b`;
const pregnancyDepth = new RegExp(String.raw`\b(?:${pregnancyPhrase})`, "i");
const negatedPregnancyPhrase =
  String.raw`(?:she|he)\s+(?:(?:didn['’]t|did\s+not)\s+call\s+when\s+my\s+baby\s+was\s+born|never\s+visited\s+after\s+my\s+baby\s+was\s+born)\b` +
  String.raw`|(?:she|he)\s+(?:wasn['’]t|was\s+not)\s+there\s+when\s+i\s+gave\s+birth\b` +
  String.raw`|(?:she|he)\s+disappeared\s+after\s+i\s+got\s+pregnant\b` +
  String.raw`|(?:she|he)\s+never\s+asked\s+(?:about\s+my\s+pregnancy|how\s+i\s+was\s+after\s+i\s+gave\s+birth)\b` +
  String.raw`|(?:she|he)\s+refused\s+to\s+(?:help\s+after\s+my\s+baby\s+was\s+born|visit\s+me\s+in\s+hospital\s+after\s+the\s+birth)\b` +
  String.raw`|(?:she|he)\s+told\s+me\s+i\s+was\s+ruining\s+my\s+life\s+by\s+having\s+a\s+baby\b` +
  String.raw`|(?:she|he)\s+never\s+held\s+my\s+baby\b` +
  String.raw`|(?:she|he)\s+(?:didn['’]t|did\s+not)\s+come\s+to\s+my\s+baby\s+shower\b` +
  String.raw`|(?:she|he)\s+never\s+checked\s+on\s+me\s+after\s+my\s+miscarriage\b` +
  String.raw`|(?:she|he)\s+said\s+my\s+miscarriage\s+was\s+for\s+the\s+best\b` +
  String.raw`|(?:she|he)\s+blamed\s+me\s+for\s+my\s+miscarriage\b` +
  String.raw`|(?:she|he)\s+stopped\s+calling\s+after\s+i\s+got\s+pregnant\b` +
  String.raw`|(?:she|he)\s+never\s+mentioned\s+my\s+baby\s+again\b` +
  String.raw`|(?:she|he)\s+left\s+when\s+my\s+(?:labour|labor)\s+started\b` +
  String.raw`|(?:she|he)\s+(?:wouldn['’]t|would\s+not)\s+drive\s+me\s+to\s+hospital\s+when\s+i\s+was\s+in\s+(?:labour|labor)\b` +
  String.raw`|(?:she|he)\s+said\s+my\s+(?:postpartum|postnatal)\s+depression\s+was\s+all\s+in\s+my\s+head\b` +
  String.raw`|(?:she|he)\s+complained\s+about\s+my\s+baby\s+crying\b`;
const negatedPregnancyDepth = new RegExp(String.raw`\b(?:${negatedPregnancyPhrase})`, "i");
const individualDepths = [
  [singleMeetingDepth, "met_once"],
  [negatedStrongDepth, "somewhat"],
  [negatedPregnancyDepth, "somewhat"],
  [/\b(?:not|never|hardly|barely|(?:are|is|were|was)n['’]?t|(?:do|would)(?:n['’]?t| not)\s+(?:really\s+)?say\s+(?:(?:we|they)(?:['’]?re| are)|(?:he|she)(?:['’]?s| is)))\s+(?:(?:really|very|super|all that|particularly|especially|too|that|been|my|her|his|their)\s+){0,3}(?:best\s+friends?|besties|bestie|inseparable)\b(?!['’])/i, "somewhat"],
  [/\b(?:somewhat|a little|acquaintances?|casually)\b/i, "somewhat"],
  [/\b(?:well|close(?: friends)?|very close|besties|bestie|inseparable)\b/i, "well"],
  [/(?:^|[.!;,\n])\s*(?:my\s+)?best\s+friends?\b(?!['’])|\b(?:we(?:['’]?re| are|['’]?ve been| have been)\s+best\s+friends|(?:(?:he|she)(?:['’]?s| is)\s+my\s+best\s+friend|they(?:['’]?re| are)\s+my\s+best\s+friends?))\b(?!['’])/i, "well"],
  [pregnancyDepth, "well"],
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
