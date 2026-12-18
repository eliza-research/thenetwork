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
// Being there through a breakup or divorce is the same depth
// statement in every phrasing, in one table instead of one pattern
// per phrasing: sitting with each other the night a boyfriend or
// girlfriend dumped one of us, staying with each other after a
// husband or wife left, being there when a marriage ended, helping
// pack up an ex's things or stuff, helping move out after a
// divorce, changing the locks after an ex moved out, and staying
// over the first night after a breakup read as well depth, as do
// listening to me cry about my ex, holding each other while crying
// over an ex, stopping me texting or talking me out of calling my
// ex, deleting my ex's number, coming over with ice cream or
// bringing wine over after, checking on or calling each other
// every day or night after, taking me out dancing or for dinner
// after, sitting with me while I told my husband I wanted a
// divorce, coming with me to tell my parents about my divorce,
// helping clear out the flat or sort through an ex's things,
// driving each other to collect things from an ex's flat, waiting
// outside while I collected mine, helping find a new flat or
// somewhere to live after, letting each other stay on the sofa
// after, staying on the phone the night an ex left or after a
// breakup, taking time off work to be with me after my divorce,
// flying home when a marriage ended, coming or going to court for
// a divorce hearing, sitting with me through mine, bringing meals
// over after an ex left, cooking for me or making sure I ate
// after a breakup, dragging me out of bed after, burning an ex's
// photos together or helping burn the letters, and throwing me a
// divorce party. Not calling when a boyfriend dumped me or after
// a divorce, not being there after a breakup, disappearing after
// a divorce, taking or siding with my ex, telling me to get over
// my ex or move on, saying I told you so, never asking how I was
// or checking on me after, inviting my ex to her party after we
// split up, blaming me for my divorce, saying my ex was better
// off without me, refusing to help move out or pack up an ex's
// things, never sitting with me after, being nowhere to be found
// after my marriage ended, stopping calling after my divorce and
// never mentioning my divorce again read as somewhat. Her breaking
// up with her boyfriend, him being divorced, working as a divorce
// lawyer or marriage counsellor, her dumping her boyfriend, my ex
// texting me, helping his sister move out, packing up her things,
// changing the locks on his flat, eating ice cream, bringing wine
// to dinner, checking on her neighbour, going dancing, cooking
// dinner, staying on the phone with her sister, flying home for
// Christmas, taking time off for a holiday, going to court for
// jury duty, celebrating his promotion, throwing a party, plain
// "we are friends", her being my neighbour, working together,
// talking about her ex and collecting his things from storage
// state no depth: the breakup has to be one of ours, shared
// between the two of us. Abstract support, kindness, caring
// through illness and bereavement, practical help with a move and
// financial and legal trust stay in their own tables; this one is
// the end of a relationship itself.
const breakupPhrase =
  String.raw`(?:she|he)\s+sat\s+with\s+me\s+the\s+night\s+my\s+(?:boyfriend|girlfriend)\s+dumped\s+me\b` +
  String.raw`|i\s+sat\s+with\s+(?:her|him)\s+the\s+night\s+(?:her|his)\s+(?:boyfriend|girlfriend)\s+dumped\s+(?:her|him)\b` +
  String.raw`|(?:she|he)\s+stayed\s+with\s+me\s+after\s+my\s+(?:husband|wife)\s+left\s+me\b` +
  String.raw`|i\s+stayed\s+with\s+(?:her|him)\s+after\s+(?:her|his)\s+(?:husband|wife)\s+left\s+(?:her|him)\b` +
  String.raw`|(?:she|he)\s+was\s+there\s+when\s+my\s+marriage\s+ended\b` +
  String.raw`|i\s+was\s+there\s+when\s+(?:her|his)\s+marriage\s+ended\b` +
  String.raw`|(?:she|he)\s+helped\s+me\s+pack\s+up\s+my\s+ex['’]s\s+(?:things|stuff)\b` +
  String.raw`|i\s+helped\s+(?:her|him)\s+pack\s+up\s+(?:her|his)\s+ex['’]s\s+(?:things|stuff)\b` +
  String.raw`|(?:she|he)\s+helped\s+me\s+move\s+out\s+after\s+my\s+divorce\b` +
  String.raw`|i\s+helped\s+(?:her|him)\s+move\s+out\s+after\s+(?:her|his)\s+divorce\b` +
  String.raw`|(?:she|he)\s+changed\s+the\s+locks\s+after\s+my\s+ex\s+moved\s+out\b` +
  String.raw`|(?:she|he)\s+stayed\s+over\s+the\s+first\s+night\s+after\s+my\s+breakup\b` +
  String.raw`|i\s+stayed\s+over\s+the\s+first\s+night\s+after\s+(?:her|his)\s+breakup\b` +
  String.raw`|(?:she|he)\s+listened\s+to\s+me\s+cry\s+about\s+my\s+ex\b` +
  String.raw`|(?:she|he)\s+held\s+me\s+while\s+i\s+cried\s+over\s+my\s+ex\b` +
  String.raw`|i\s+held\s+(?:her|him)\s+while\s+(?:she|he)\s+cried\s+over\s+(?:her|his)\s+ex\b` +
  String.raw`|(?:she|he)\s+stopped\s+me\s+(?:texting|calling)\s+my\s+ex\b` +
  String.raw`|(?:she|he)\s+talked\s+me\s+out\s+of\s+(?:calling|texting)\s+my\s+ex\b` +
  String.raw`|i\s+stopped\s+(?:her|him)\s+(?:texting|calling)\s+(?:her|his)\s+ex\b` +
  String.raw`|(?:she|he)\s+deleted\s+my\s+ex['’]s\s+number\s+from\s+my\s+phone\b` +
  String.raw`|(?:she|he)\s+came\s+over\s+with\s+ice\s+cream\s+after\s+my\s+(?:breakup|divorce)\b` +
  String.raw`|(?:she|he)\s+brought\s+wine\s+over\s+after\s+my\s+(?:breakup|divorce)\b` +
  String.raw`|i\s+came\s+over\s+with\s+ice\s+cream\s+after\s+(?:her|his)\s+(?:breakup|divorce)\b` +
  String.raw`|(?:she|he)\s+(?:checked\s+on|called)\s+me\s+every\s+(?:day|night)\s+after\s+my\s+(?:breakup|divorce)\b` +
  String.raw`|i\s+checked\s+on\s+(?:her|him)\s+every\s+(?:day|night)\s+after\s+(?:her|his)\s+(?:breakup|divorce)\b` +
  String.raw`|(?:she|he)\s+took\s+me\s+out\s+(?:dancing|for\s+dinner)\s+after\s+my\s+(?:breakup|divorce)\b` +
  String.raw`|(?:she|he)\s+sat\s+with\s+me\s+while\s+i\s+told\s+my\s+(?:husband|wife)\s+i\s+wanted\s+a\s+divorce\b` +
  String.raw`|i\s+sat\s+with\s+(?:her|him)\s+while\s+(?:she|he)\s+told\s+(?:her|his)\s+(?:husband|wife)\s+(?:she|he)\s+wanted\s+a\s+divorce\b` +
  String.raw`|(?:she|he)\s+came\s+with\s+me\s+to\s+tell\s+my\s+parents\s+about\s+my\s+divorce\b` +
  String.raw`|(?:she|he)\s+helped\s+me\s+clear\s+out\s+the\s+(?:flat|house)\s+after\s+my\s+ex\s+left\b` +
  String.raw`|(?:she|he)\s+helped\s+me\s+sort\s+through\s+my\s+ex['’]s\s+(?:things|stuff)\b` +
  String.raw`|(?:she|he)\s+drove\s+me\s+to\s+collect\s+my\s+things\s+from\s+my\s+ex['’]s\s+(?:flat|house)\b` +
  String.raw`|i\s+drove\s+(?:her|him)\s+to\s+collect\s+(?:her|his)\s+things\s+from\s+(?:her|his)\s+ex['’]s\s+(?:flat|house)\b` +
  String.raw`|(?:she|he)\s+waited\s+outside\s+while\s+i\s+collected\s+my\s+things\s+from\s+my\s+ex\b` +
  String.raw`|(?:she|he)\s+helped\s+me\s+find\s+(?:a\s+new\s+(?:flat|house|place)|somewhere\s+to\s+live)\s+after\s+my\s+(?:divorce|breakup)\b` +
  String.raw`|(?:she|he)\s+let\s+me\s+stay\s+on\s+(?:her|his)\s+sofa\s+after\s+my\s+(?:breakup|divorce)\b` +
  String.raw`|i\s+let\s+(?:her|him)\s+stay\s+on\s+my\s+sofa\s+after\s+(?:her|his)\s+(?:breakup|divorce)\b` +
  String.raw`|(?:she|he)\s+stayed\s+on\s+the\s+phone\s+with\s+me\s+(?:the\s+night\s+my\s+ex\s+left|after\s+my\s+(?:breakup|divorce))\b` +
  String.raw`|(?:she|he)\s+took\s+time\s+off\s+work\s+to\s+be\s+with\s+me\s+after\s+my\s+(?:divorce|breakup)\b` +
  String.raw`|(?:she|he)\s+flew\s+(?:home|back)\s+when\s+my\s+marriage\s+ended\b` +
  String.raw`|i\s+flew\s+(?:home|back)\s+when\s+(?:her|his)\s+marriage\s+ended\b` +
  String.raw`|(?:she|he)\s+came\s+to\s+court\s+with\s+me\s+for\s+my\s+divorce\s+hearing\b` +
  String.raw`|i\s+went\s+to\s+court\s+with\s+(?:her|him)\s+for\s+(?:her|his)\s+divorce\s+hearing\b` +
  String.raw`|(?:she|he)\s+sat\s+with\s+me\s+through\s+my\s+divorce\s+hearing\b` +
  String.raw`|(?:she|he)\s+brought\s+(?:meals|food)\s+over\s+after\s+my\s+ex\s+left\b` +
  String.raw`|(?:she|he)\s+cooked\s+for\s+me\s+after\s+my\s+(?:breakup|divorce)\b` +
  String.raw`|(?:she|he)\s+made\s+sure\s+i\s+ate\s+after\s+my\s+(?:breakup|divorce)\b` +
  String.raw`|(?:she|he)\s+dragged\s+me\s+out\s+of\s+bed\s+after\s+my\s+(?:breakup|divorce)\b` +
  String.raw`|we\s+burned\s+(?:my|her|his)\s+ex['’]s\s+photos\s+together\b` +
  String.raw`|(?:she|he)\s+helped\s+me\s+burn\s+my\s+ex['’]s\s+(?:letters|photos)\b` +
  String.raw`|(?:she|he)\s+threw\s+me\s+a\s+divorce\s+party\b`;
const breakupDepth = new RegExp(String.raw`\b(?:${breakupPhrase})`, "i");
const negatedBreakupPhrase =
  String.raw`(?:she|he)\s+(?:(?:didn['’]t|did\s+not)\s+call|never\s+called)\s+(?:when\s+my\s+(?:boyfriend|girlfriend)\s+dumped\s+me|after\s+my\s+(?:divorce|breakup))\b` +
  String.raw`|(?:she|he)\s+(?:wasn['’]t|was\s+not)\s+there\s+after\s+my\s+(?:breakup|divorce)\b` +
  String.raw`|(?:she|he)\s+disappeared\s+after\s+my\s+(?:divorce|breakup)\b` +
  String.raw`|(?:she|he)\s+took\s+my\s+ex['’]s\s+side\s+in\s+the\s+divorce\b` +
  String.raw`|(?:she|he)\s+sided\s+with\s+my\s+ex\s+after\s+we\s+split\s+up\b` +
  String.raw`|(?:she|he)\s+told\s+me\s+to\s+(?:get\s+over\s+my\s+ex|move\s+on\s+after\s+my\s+(?:breakup|divorce))\b` +
  String.raw`|(?:she|he)\s+said\s+i\s+told\s+you\s+so\s+after\s+my\s+(?:breakup|divorce)\b` +
  String.raw`|(?:she|he)\s+never\s+(?:asked\s+how\s+i\s+was|checked\s+on\s+me|sat\s+with\s+me)\s+after\s+my\s+(?:divorce|breakup)\b` +
  String.raw`|(?:she|he)\s+invited\s+my\s+ex\s+to\s+(?:her|his)\s+party\s+after\s+we\s+split\s+up\b` +
  String.raw`|(?:she|he)\s+blamed\s+me\s+for\s+my\s+divorce\b` +
  String.raw`|(?:she|he)\s+said\s+my\s+ex\s+was\s+better\s+off\s+without\s+me\b` +
  String.raw`|(?:she|he)\s+(?:wouldn['’]t|would\s+not|refused\s+to)\s+help\s+me\s+(?:move\s+out\s+after\s+my\s+divorce|pack\s+up\s+my\s+ex['’]s\s+(?:things|stuff))\b` +
  String.raw`|(?:she|he)\s+was\s+nowhere\s+to\s+be\s+found\s+after\s+my\s+marriage\s+ended\b` +
  String.raw`|(?:she|he)\s+stopped\s+calling\s+after\s+my\s+(?:divorce|breakup)\b` +
  String.raw`|(?:she|he)\s+never\s+mentioned\s+my\s+divorce\s+again\b`;
const negatedBreakupDepth = new RegExp(String.raw`\b(?:${negatedBreakupPhrase})`, "i");
const individualDepths = [
  [singleMeetingDepth, "met_once"],
  [negatedStrongDepth, "somewhat"],
  [negatedBreakupDepth, "somewhat"],
  [/\b(?:not|never|hardly|barely|(?:are|is|were|was)n['’]?t|(?:do|would)(?:n['’]?t| not)\s+(?:really\s+)?say\s+(?:(?:we|they)(?:['’]?re| are)|(?:he|she)(?:['’]?s| is)))\s+(?:(?:really|very|super|all that|particularly|especially|too|that|been|my|her|his|their)\s+){0,3}(?:best\s+friends?|besties|bestie|inseparable)\b(?!['’])/i, "somewhat"],
  [/\b(?:somewhat|a little|acquaintances?|casually)\b/i, "somewhat"],
  [/\b(?:well|close(?: friends)?|very close|besties|bestie|inseparable)\b/i, "well"],
  [/(?:^|[.!;,\n])\s*(?:my\s+)?best\s+friends?\b(?!['’])|\b(?:we(?:['’]?re| are|['’]?ve been| have been)\s+best\s+friends|(?:(?:he|she)(?:['’]?s| is)\s+my\s+best\s+friend|they(?:['’]?re| are)\s+my\s+best\s+friends?))\b(?!['’])/i, "well"],
  [breakupDepth, "well"],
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
