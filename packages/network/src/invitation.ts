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
  friend: "friend", "best friend": "friend", buddy: "friend", pal: "friend", coworker: "coworker", "co-worker": "coworker", colleague: "coworker", roommate: "roommate", housemate: "roommate", "house-mate": "roommate", flatmate: "roommate", "flat-mate": "roommate",
  cousin: "family", sister: "family", brother: "family", mother: "family", mom: "family", father: "family", dad: "family",
  parent: "family", daughter: "family", son: "family", aunt: "family", uncle: "family", niece: "family", nephew: "family",
  grandmother: "family", grandma: "family", grandfather: "family", grandpa: "family", wife: "family", husband: "family", spouse: "family",
  "flat mate": "roommate", workmate: "coworker", "work mate": "coworker", "work-mate": "coworker",
} as const satisfies Record<string, InviteRelationship>;

const namedVouch = /\b[Mm]y (best friend|friend|buddy|pal|coworker|co-worker|colleague|roommate|housemate|house-mate|flat mate|flatmate|flat-mate|work mate|workmate|work-mate|cousin|sister|brother|mother|mom|father|dad|parent|daughter|son|aunt|uncle|niece|nephew|grandmother|grandma|grandfather|grandpa|wife|husband|spouse) (\p{Lu}[\p{L}\p{M}'’-]{0,39}|\p{Ll}[\p{L}\p{M}'’-]{1,39})(?=$|[^\p{L}\p{M}'’-])/u;
const notAFirstName = /^(?:please|pls|thanks|thank|thx|over|tomorrow|today|tonight|later|now|again|too|also|here|there|home|out|along|sometime|someday|soon|next|first|this|that|it|them|her|him|is|was|are|to|join|back|around|with|for|and|or|but|if|when|then|more|very|really|just|only|even|still|already|always|never|maybe|yes|no|ok|okay|sure|hi|hey|hello|sorry|lol|instead|nobody|none|done|perfect|awesome|great|nice|cool|good|fine|friend|buddy|pal|coworker|colleague|roommate|cousin|sister|brother|mother|father|wife|husband|spouse)$/i;
const vouchFirstName = (raw: string): string =>
  raw === raw.toLowerCase() || raw === raw.toUpperCase() ? raw[0]!.toUpperCase() + raw.slice(1).toLowerCase() : raw;
const requestBeforeVouch = /^(?:please\s+)?(?:invite|i (?:want|would like) to invite|i['’]d like to invite|(?:can|could|would) you (?:please )?invite|(?:please )?send me an invite link for)\s*$/i;
const requestAfterVouch = /(?:^|,\s*|\band\s+)(?:can|could|would) you (?:please )?invite (?:them|her|him)\s*$/i;
const restOfRequest = /^\s*(?:to (?:the network|join))?\s*(?:please)?\s*$/i;

/** A concrete first name coupled to a direct request, with no phone number or third-party profile. */
export function directInviteVouch(body: string): Pick<MemberInviteRequest, "firstName" | "relationship"> | undefined {
  for (const clause of body.normalize("NFKC").split(/[.!?;\n]+/)) {
    const vouch = namedVouch.exec(clause.trim());
    if (!vouch) continue;
    const [whole, relationship, firstName] = vouch;
    const trimmed = clause.trim();
    const before = trimmed.slice(0, vouch.index);
    const after = trimmed.slice(vouch.index + whole.length);
    if (!notAFirstName.test(firstName!) && ((requestBeforeVouch.test(before) && restOfRequest.test(after)) || (vouch.index === 0 && requestAfterVouch.test(after)))) {
      return { firstName: vouchFirstName(firstName!), relationship: personalRelationships[relationship as keyof typeof personalRelationships] };
    }
  }
  return undefined;
}

const inviteDuration = /(?<![\d.])\b(half\s+an?|(?:\d{1,4}(?:\.\d{1,2})?|an?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|couple(?:\s+of)?)(?:\s+and\s+a\s+half)?)\s*(day|week|month|year)s?(\s+and\s+a\s+half)?\b/i;
const durationWords = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
const durationPerMonth: Record<string, number> = { day: 1 / 30, week: 7 / 30, month: 1, year: 12 };
const recurringAfterOnce = String.raw`\s+(?:(?:per|every)\s+(?:(?:\d+|two|three|four|few|couple(?:\s+of)?|other)\s+)?(?:day|week|weekend|fortnight|month|quarter|semester|year)s?\b|a\s+(?:day|week|weekend|fortnight|month|quarter|semester|year)\b(?![^.!?;,\n]{0,30}\b(?:ago|back|earlier|before|prior|previously)\b)|or\s+twice\b)`;
const singleMeetingDepth = new RegExp(
  String.raw`\b(?:(?<!not )(?<!not just )(?<!not only )(?:met|spoken|talked|hung out)\b[^.!?;,\n]{0,30}(?<!more than )\bonce\b(?!${recurringAfterOnce})|(?:met|spoken|talked|hung out)(?: (?:them|her|him|\p{Lu}[\p{L}\p{M}'’-]{0,39}))? (?:just |only )?(?<!\bat\s)(?:one|a single) time(?!\s+or\s+another\b))\b`,
  "iu",
);
const negatedStrongDepth = /\b(?:(?:not|never|hardly|barely) (?:(?:really|very|super|all that|particularly|especially|too|that) )?(?:close|well)|(?:aren['’]?t|are not|isn['’]?t|is not|weren['’]?t|were not) (?:(?:really|very|super|all that|too|that) )?close|(?:don['’]?t|do not|wouldn['’]?t|would not) (?:really )?(?:know (?:them|her|him|each other|one another|\p{Lu}[\p{L}\p{M}'’-]{0,39}) (?:very |super |all that |too )?well|say (?:we(?:['’]?re| are) (?:very |super |that )?close|i know (?:them|her|him|\p{Lu}[\p{L}\p{M}'’-]{0,39}) (?:very |super |all that |too )?well)))\b/iu;
const discourseFillerWell = /(^|[.!?;,\n,]\s*)well(?:\s*,\s*|\s+)(?=(?:i(?:['’]?(?:ve|m|d))?|we(?:['’]?(?:ve|re|d))?|he(?:['’]?s)?|she(?:['’]?s)?|they(?:['’]?(?:ve|re))?|it(?:['’]?s)?|honestly|actually|basically|mostly|to be honest)\b)/gi;
const individualDepths = [
  [singleMeetingDepth, "met_once"],
  [negatedStrongDepth, "somewhat"],
  [/\b(?:somewhat|a little|acquaintances?|casually)\b/i, "somewhat"],
  [/\b(?:well|close(?: friends)?|very close)\b/i, "well"],
] as const;

/** A coarse relationship statement. Keep categories and whole months, never the source text. */
export function inviteVouchEvidence(body: string): MemberInviteEvidence | undefined {
  const text = body.normalize("NFKC");
  const duration = inviteDuration.exec(text);
  const depthText = text.replace(discourseFillerWell, "$1");
  const depth = individualDepths.find(([pattern]) => pattern.test(depthText))?.[1];
  if (!duration || !depth) return;
  const stated = duration[1]!.toLowerCase();
  const head = stated.split(/\s+/)[0]!;
  const base = head === "half" ? 0.5 : /^\d/.test(head) ? Number(head) : head === "a" || head === "an" ? 1 : head === "couple" ? 2 : durationWords.indexOf(head);
  const addHalf = head !== "half" && !head.includes(".") && (/\band\s+a\s+half\b/.test(stated) || Boolean(duration[3]));
  let amount = base + (addHalf ? 0.5 : 0);
  const unitMonths = durationPerMonth[duration[2]!.toLowerCase()]!;
  const rest = text.slice(duration.index! + duration[0].length);
  const secondWithUnit = /^\s*,?\s*and\s+(\d{1,4}(?:\.\d{1,2})?|an?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(day|week|month|year)s?\b(?!\s+(?:ago|back|earlier|before|prior|previously|later)\b)/i.exec(rest);
  const secondBare = secondWithUnit === null
    ? (/^\s*,?\s*and\s+(a\s+quarter)(?:\s+(day|week|month|year)s?\b|(?=\s*(?:[,.!?;]|$)))(?!\s+(?:ago|back|earlier|before|prior|previously|later)\b)/i.exec(rest)
      ?? /^\s*,?\s*and\s+(a\s+couple(?:\s+of)?)\s+(day|week|month|year)s?\b(?!\s+(?:ago|back|earlier|before|prior|previously|later)\b)/i.exec(rest))
    : null;
  const second = secondWithUnit ?? secondBare;
  if (second) {
    const sHead = second[1]!.toLowerCase();
    const sAmount = sHead === "a quarter" ? 0.25 : /^a\s+couple\b/.test(sHead) ? 2 : /^\d/.test(sHead) ? Number(sHead) : sHead === "a" || sHead === "an" ? 1 : durationWords.indexOf(sHead);
    amount = amount * unitMonths + sAmount * durationPerMonth[(second[2] ?? duration[2])!.toLowerCase()]!;
    return { durationMonths: Math.floor(amount), depth };
  }
  return { durationMonths: Math.floor(amount * unitMonths), depth };
}

const unusualInviteLanguage = /\b(?:strangers?|met online|underage|minors?|pay(?:ing|ment)?|paid|cash|money|deposit|investment|recruit(?:ing|ment)?|mass invit(?:e|es|ing)|promot(?:e|ion|ing)|pitch(?:ing)?)\b/i;

export function inviteVouchRisk(body: string): boolean {
  return unusualInviteLanguage.test(body.normalize("NFKC"));
}

export function inviteReviewReference(value: string | undefined): string | undefined {
  return value?.length === 36 && /^mir_[a-f0-9]{32}$/.test(value) ? value : undefined;
}

export function inviteReviewCommand(text: string): string | undefined {
  return /^check invite (mir_[0-9a-f]{32})[.!]?$/i.exec(text.trim())?.[1]?.toLowerCase();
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
