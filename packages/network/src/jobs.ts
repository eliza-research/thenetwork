// peon.biz job postings and job seats in the ConsentNetwork (#9). Pure: no I/O, no clock, no
// randomness. The SQL side (rows, the staff API) is packages/network/service/postings.ts.
//
//   JobPosting    one job a hiring manager (a peon member: an adult, active, opted in to work
//                 matching) owns: a title, openings, a pay range (required: the pack never proposes a
//                 job without one), the work model and area, must-haves and nice-to-haves. It is stored
//                 as rows the engine already reads (postingFacts): an intent "Hire: <title>" (details
//                 "peon:job") and facets tagged `peon:posting:<id>` on the manager. The snapshot turns
//                 each active posting into a job seat `job:<id>` (engine peonSeats), so a posting
//                 persists across restarts with the member's other rows.
//   intake        a text in a handled turn ("We're hiring a data analyst, 2 openings, $90k-$120k, hybrid
//                 in Brooklyn, must have SQL"): rules only, never an LLM's open-turn output. The
//                 Network reads the post back and saves it only after the manager's yes (postingIntake).
//                 "Close my data analyst post" / "we filled it" is read back and closed the same way.
//   seat copy     the candidate-first probe, the manager's blind review of a candidate who said yes
//                 (must-have checkmarks, never a score, never a name), the intro after both yeses, and
//                 the check-in. Every text still goes through the Network's leak guard.
import { CITIES, isCity, parseReply, resolveCity, timeZoneLabel, type Category, type City, type Facet, type Intent, type MemberId, type WorldSnapshot } from "@thenetwork/core";
import { maxOpenings, missingPostingFields, openingCountNeedsCorrection, openingsInRange, payRangeAllowed, postingJobTypeAllowed, postingNeedsArea, postingTimezoneAllowed } from "../../core/src/generated/postingPolicy.ts";
import { isSeatId, postingIdOf, seatIdOf, seatOwnerOf } from "@thenetwork/engine";
import type { EngineInput } from "@thenetwork/engine";
import { JOB_INTENT, JOB_TYPES, T, type BusinessJobType, type PeonMode } from "@thenetwork/engine/src/packs/peon/schema.ts";
import { NEVER_ASKS, SEAT_RELAY_OPTION } from "@thenetwork/engine/src/packs/peon/copy.ts";
import { NEIGHBORHOODS } from "./geo.ts";

export interface JobPosting {
  id: string; managerId: MemberId; title: string;
  /** Role family (a lower-case id, e.g. data_analyst); default: the title as an id. */
  family: string; seniority?: number;
  jobType?: BusinessJobType;
  timezone?: string;
  openings: number; payMin: number; payMax: number;
  mode: PeonMode; area?: string; city?: City;
  must: { skill: string; level: number }[]; nice: string[];
  sponsors?: boolean;
  status: "active" | "closed";
  /** Why it closed: the manager or staff closed it, or it was filled. */
  closedReason?: "closed" | "filled";
  createdAt: number; updatedAt: number;
}

/** What a manager said so far (plain JSON in MemberState.posting). `close`: the draft closes `id`. */
export interface PostingDraft {
  id?: string; close?: boolean;
  closeReason?: JobPosting["closedReason"];
  /** Keep the edits while asking which posting to update. */
  chooseUpdate?: boolean;
  /** The exact saved posting shown in an update or close read-back (postingRevision). */
  revision?: string;
  title?: string; family?: string; seniority?: number; jobType?: BusinessJobType; timezone?: string; openings?: number; payMin?: number; payMax?: number;
  mode?: PeonMode; area?: string; city?: City; must?: { skill: string; level: number }[]; nice?: string[]; sponsors?: boolean;
  /** Questions asked for this draft (at most 2 before it is dropped). */
  asks?: number;
  /** The field the last question asked for; only a reply to "What's the job title?" can be a bare title. */
  asked?: "title" | "pay" | "openings" | "area";
  /** Read back in full: the manager's yes saves it. */
  ready?: boolean;
}

/** A manager's posting as the Network sees it in the snapshot (seat members). */
export interface PostingRef { id: string; seat: MemberId; title: string; active: boolean; openings: number }

export const MAX_OPENINGS = maxOpenings;
const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48);
const WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, a: 1, an: 1,
};
const COUNT_UNIT = "(?:one|two|three|four|five|six|seven|eight|nine)";
const COUNT_UNDER_HUNDRED = `(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:(?:-|\\s+)${COUNT_UNIT})?|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|${COUNT_UNIT})`;
const CARDINAL_COUNT = `(?:(?:a|${COUNT_UNIT})(?:-|\\s+)hundred(?:(?:-|\\s+)(?:and(?:-|\\s+))?${COUNT_UNDER_HUNDRED})?|${COUNT_UNDER_HUNDRED})`;
const OPENING_NUMBER = "[+-]?\\d+(?:[.,/–—-]\\d+)*(?:e[+-]?\\d+)?";
export const MULTIPLIER_COUNT = String.raw`${OPENING_NUMBER}\s*[x×]`;
const DOZEN_COUNT = String.raw`(?:(?:half(?:[-\s]+a)?|(?:a\s+)?couple|a|zero|${MULTIPLIER_COUNT}|${OPENING_NUMBER}|${CARDINAL_COUNT}(?:\s+and\s+a\s+half)?)[-\s]+)?dozen`;
export const SPELLED_COUNT = `(?:${DOZEN_COUNT}|${CARDINAL_COUNT})`;
const OPENING_COUNT = `(?:${OPENING_NUMBER}|${MULTIPLIER_COUNT}|zero|no|${SPELLED_COUNT})`;
const LABELED_OPENING_COUNT = new RegExp(`(?<![\\w.+/–—-]|\\$\\s*)(?<!\\b(?:several|few|many|some|multiple)\\s+)(${OPENING_COUNT})\\s+(open(?:ing)?s?|roles?|seats?|positions?|hires?|people|spots?)\\b`, "i");
const AUDIENCE_PEOPLE = /\b(?:for(?:\s+(?:a|an|the)\s+(?:party|event|group|wedding|dinner|lunch|gathering)\s+of)?|serving|serves|hosting|feeding|expecting|teach(?:ing)?|train(?:ing)?|coach(?:ing)?|interview(?:ing)?|tutor(?:ing)?|helping|party of|group of|event of|team of|staff of|company of|department of|crew of)\s*$/i;
const SEEKING_PEOPLE = /\b(?:need|want|looking|seeking|hiring|hire)(?:\s+for)?\s*$/i;
const MULTIPLIED_OPENING_COUNT = new RegExp(`\\bx\\s*(${OPENING_NUMBER})(?![\\w+/-]|[.,]\\d)`, "i");
const REFUSED_OPENINGS = new RegExp(
  String.raw`\b(?:not|rather than|instead of)\s+(?:${LABELED_OPENING_COUNT.source}|${MULTIPLIED_OPENING_COUNT.source})`,
  "gi",
);
const TITLE_OPENING_COUNT = new RegExp(`\\bhiring\\s+(${SPELLED_COUNT}|${MULTIPLIER_COUNT}|\\d+)\\s+(?!(?:open(?:ing)?s?|roles?|seats?|positions?|hires?|people|spots?|to|or)\\b)(?=[a-z][a-z /&+.-]*?(?:\\s*(?:[,.;(]|$|\\$)|\\s+(?:(?:in|at|for|with|between(?=\\s+[$\\d])|paying|pay|remote|hybrid|on-?site|in-office)\\b|x\\s?\\d)))`, "i");
const OPENING_COUNT_ANSWER = new RegExp(`^${OPENING_COUNT}$`, "i");
const NEW_GRAD = "(?:new|recent)[- ]grad(?:uate)?s?";
const SENIORITY: [RegExp, number][] = [[/\b(interns?|entry[- ]level|junior|jr)\b/i, 1], [/\b(mid[- ]level|mid)\b/i, 2], [/\b(senior|sr)\b/i, 3], [/\b(staff|lead)\b/i, 4], [/\bprincipal\b/i, 5], [new RegExp(String.raw`\b${NEW_GRAD}\b`, "i"), 1]];
const BOROUGHS = ["manhattan", "brooklyn", "queens", "bronx", "staten island"];
function refusedRole(role: string): RegExp {
  return new RegExp(String.raw`\b(?:(?:(?:no[- ]+(?:longer\s+)?|(?:not|never|non)[- ]+)|(?:isn['’]?t|aren['’]?t|wasn['’]?t|weren['’]?t)\s+|(?:don['’]?t|do not|won['’]?t|will not|doesn['’]?t|does not)\s+(?:want|hire|accept)\s+)(?:(?:looking for|seeking|hiring) )?(?:an? )?${role}|${role} (?:(?:(?:are|is) )?not|isn['’]?t|aren['’]?t) (?:allowed|accepted|considered|eligible|available|wanted|needed))\b`, "gi");
}
const REFUSED_CONTRACT = refusedRole("(?:independent )?contract(?:ors?)?");
const REFUSED_INTERN = refusedRole("(?:(?:paid|unpaid|spring|summer|fall|winter) ){0,2}intern(?:ship)?s?");
const REFUSED_NEW_GRAD = refusedRole(NEW_GRAD);
const ROLE_NAME = `(?:intern(?:ship)?s?|contractors?|${NEW_GRAD})`;
const COLLEAGUE = String.raw`(?:(?!(?:and|or)\b)[\w-]+ ){0,3}${ROLE_NAME}\b`;
const OTHER_ROLES = new RegExp(
  String.raw`\b(?:mentor(?:s|ing)?|train(?:s|ing)?|support(?:s|ing)|(?:to|will) support|manag(?:es?|ing)|supervis(?:es?|ing)|(?:manager|supervisor) for|work(?:s|ing)? with|previous|prior|former) ${COLLEAGUE}(?: (?:and|or) ${COLLEAGUE})*|\b${ROLE_NAME} (?:experience|program|mentor|supervisor|coordinator)\b`,
  "gi",
);
const MODE = "remote|hybrid|on-?site|in[- ]office|in person|work(?:ing)?[- ]from[- ]home|wfh";
const REFUSED_MODE = new RegExp(`\\b(?:(?:not|no)(?:\\s+longer)?\\s+(?:fully\\s+)?|non[- ])(?:${MODE})\\b(?:\\s+(?:or|nor)\\s+(?:${MODE})\\b)*`, "gi");
const REFUSED_REMOTE =
  /\b(?:(?:not|no)(?:\s+longer)?\s+(?:fully\s+)?|non[- ])(?:remote|work(?:ing)?[- ]from[- ]home|wfh)\b|\b(?:work(?:ing)?[- ]from[- ]home|wfh)\s+(?:is\s+)?(?:not|isn't|isnt)\s+(?:available|possible|offered|allowed|an option)\b|\b(?:can['’]t|cannot|couldn['’]t|won['’]t)\s+work(?:ing)?[- ]from[- ]home\b/i;
const REFUSED_WFH =
  /\b(?:work(?:ing)?[- ]from[- ]home|wfh)\s+(?:is\s+)?(?:not|isn't|isnt)\s+(?:available|possible|offered|allowed|an option)\b|\b(?:can['’]t|cannot|couldn['’]t|won['’]t)\s+work(?:ing)?[- ]from[- ]home\b/gi;

const UNAVAILABLE_MODES = new RegExp(
  String.raw`\b((?:${MODE})(?:\s+(?:or|nor)\s+(?:${MODE}))*)\s+(?:work\s+)?(?:is\s+)?(?:unavailable|(?:not|isn['’]?t|no longer) (?:available|possible|offered|allowed|an option))\b`,
  "gi",
);

export function normalizeWorkMode(text: string): string {
  return text
    .replace(/\b(?:on site|office[- ]based|on[- ]premises)\b/gi, "onsite")
    .replace(/\b(?:telecommut(?:e|ing)|work(?:ing)?[- ]from[- ]anywhere)\b/gi, "wfh")
    .replace(/\b(?:can['’]?t|can ?not|couldn['’]?t|won['’]?t|will not|not allowed to)(?: be able to)? (?:(?:work )?remotely|wfh)\b/gi, "not remote")
    .replace(/\b(?:work(?:ing)? )?remotely\b/gi, "remote")
    .replace(/\b(?:not|never)\s+(?:an?\s+)?(remote|hybrid|on-?site|onsite|wfh|work(?:ing)?[- ]from[- ]home)\s+(?:role|position|job|gig|arrangement|option)\b/gi, "not $1")
    .replace(/\b(?:do not|don't|does not|doesn't|cannot|can't|can not|won't|will not|never)\s+(?:offer|provide|allow)\s+(?:an?\s+)?(remote|hybrid|on-?site|onsite|wfh|work(?:ing)?[- ]from[- ]home)(?:\s+(?:work|arrangement|option))?\b/gi, "not $1")
    .replace(UNAVAILABLE_MODES, "not $1");
}

export function readWorkMode(modeText: string, fallbackOnsite: boolean, onsite = /\b(?:on-?site|in[- ]office|in person)\b/i): PeonMode | undefined {
  if (/\bremote\b/i.test(modeText)) return "remote";
  if (/\bhybrid\b/i.test(modeText)) return "hybrid";
  if (onsite.test(modeText)) return "onsite";
  if (/\b(?:work(?:ing)?[- ]from[- ]home|wfh)\b/i.test(modeText)) return "remote";
  return fallbackOnsite ? "onsite" : undefined;
}

const SPONSORING = "sponsoring(?=$|[.,;!?]| (?:visas?|candidates?|applicants?)\\b)";
const NO_SPONSORSHIP = new RegExp(String.raw`\bno (?:visa )?sponsorship(?: available)?\b|\b(?:visa )?sponsorship (?:is )?(?:(?:not|no longer) (?:available|provided|offered)|unavailable)\b|\b(?:do not|don't|does not|doesn't|cannot|can't|can not|unable to|won't|will not|no longer|never) (?:(?:offer|provide) (?:visa )?sponsorship|sponsor)\b|\b(?:cant|wont|dont) sponsor\b|(?:\bnot|\bno longer|\bnever|n't) (?:(?:offering|providing) (?:visa )?sponsorship\b|${SPONSORING})`, "gi");
const SPONSORSHIP_OFFER = new RegExp(String.raw`\b(?:can|will|we) sponsor\b|\bsponsorship (?:is )?(?:available|ok|yes|provided|offered)\b|\b(?:we(?: are|'re)?|can|will) (?:now )?(?:offer|provide|offering|providing) (?:visa )?sponsorship\b|\bwe(?: are|'re) (?:now )?${SPONSORING}`, "i");
const PAY_RANGE = /(?<![\w.,])(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)\s*(?:-|–|—|to)\s*(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)(?!\w|[.,]\d)/gi;
const PAY_BETWEEN = /\bbetween\s+(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)\s+and\s+(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)(?!\w|[.,]\d)/gi;
const NON_YEARLY_PAY_LEAD = /\b(?:(?:hourly|daily|weekly|bi[- ]?weekly|monthly)(?:\s+(?:pay|rate|salary|compensation))?|(?:bonus|relocation|commission|equity|stock(?:\s+options?)?|options?|rsus?|travel|training|education)(?:\s+(?:target|grant|budget|package|allowance))?)(?:\s+(?:is|of))?\s*[:=]?\s*$/i;
const NON_YEARLY_PAY_TAIL = /^\s*(?:(?:\/\s*|(?:per|an?|every)\s+)(?:hr|hour|day|wk|week|(?:two|2)\s+weeks|mo|month)|hourly|daily|weekly|bi[- ]?weekly|monthly|(?:(?:sign[- ]?on|signing|one[- ]time)\s+)?bonus)\b/i;
const STATED_PAY = /(?<![\w.,])(?!401\s*k\b)(?:\$\s*\d[\d,.]*\s*k?|\d+(?:\.\d+)?\s*k)\b/i;
const BARE_PLACE_CLAUSE = /\b(?:in|near)\s+([a-z][a-z '.-]{1,32}?)(?=\s*(?:[,.;!?]|$)|\s+(?:but|where|paying|must|nice|with|for|and)\b|\$)/i;
const IDIOM_IN = /\b(?:(?:i'?m|im|we'?re|we are|you'?re)\s+in|count\s+(?:me|us)\s+in)\b/gi;
const NON_PLACE_WORD = /^(?:a|an|the|my|our|your|his|her|their|its|this|that|these|those|any|some|no|every|each|all|both|one|two|three|four|five|six|seven|eight|nine|ten|once|first|last|best|worst|least|most|present|future|term|short|brief|summary|general|total|full|part|advance|addition|case|fact|truth|order|time|weeks?|months?|days?|years?|hours?|minutes?|seconds?|january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|spring|summer|fall|autumn|winter|person|office|house|work|home|lunch|dinner|meetings?|transit|sales|finance|marketing|engineering|operations|ops|tech|retail|hospitality|healthcare|production|english|spanish|mind|theory|practice|principle|detail|particular|return|touch|sync|line|step|good|great|fine|lol|lmao|haha|plz|please|thanks|thx|ty)\b/i;
const BENIGN_POSTING_CONFIRM = /\b(?:why (?:the (?:hell|heck) )?not|not a problem|no (?:problem|probs?|worries|doubt|questions?|changes?(?:\s+needed)?|edits?|notes?|issues?|complaints?|adjustments?)|nothing to (?:change|fix|edit|add)|(?:don'?t|do not) change (?:anything|a thing)|without (?:a )?(?:doubt|hesitation|question)|can(?:'t|not) wait)\b/gi;
const QUALIFIED_YES_LEAD = /^\s*(?:yes|yeah|yep|yup|ya|sure|ok(?:ay)?|right|correct|sounds good|post it|go ahead)\b/i;
const POSTING_REPLY_QUALIFIER = /\?|\b(?:but|except|though|tho|although|however|actually|instead|other than|apart from|besides|minus|change|make it|more like|meant|drop|remove|without|almost|mostly|nearly|maybe|mayb|perhaps|possibly|probably|prob|might|idk|dunno|unsure|uncertain|kinda|kind of|sort of|i guess|guess so|i think(?:\s+so)?|think so|i suppose|suppose so|let me (?:check|see|think)|if|unless|wait|hold on)\b/i;

/** The first stated yearly pay range, in thousands of dollars. A bare "2-3" is not pay: one end needs "$" or "k". */
function payRange(text: string): [number, number] | undefined {
  const hits = [...text.matchAll(PAY_RANGE), ...text.matchAll(PAY_BETWEEN)].sort((a, b) => a.index - b.index);
  for (const hit of hits) {
    const amounts = [hit[1]!, hit[2]!];
    if (!amounts.some(amount => /[$k]/i.test(amount))) continue;
    if (NON_YEARLY_PAY_LEAD.test(text.slice(0, hit.index)) || NON_YEARLY_PAY_TAIL.test(text.slice(hit.index + hit[0].length))) continue;
    const sharedK = amounts.some(amount => /k$/i.test(amount.trim()));
    const values = amounts.map(amount => Number(amount.replace(/[$,\sk]/gi, "")));
    const fullDollarHigh = values[1]! >= 10_000 && !/[+/−-]$/.test(text.slice(0, hit.index));
    const [low, high] = amounts.map((amount, index) => {
      const value = values[index]!;
      const inferred = sharedK || (index === 0 && fullDollarHigh);
      return /k$/i.test(amount.trim()) || (inferred && value < 1000 && !amount.includes(",")) ? value : value / 1000;
    }) as [number, number];
    // spec/postingPolicy.md, "The low end of the pay range comes first"
    if (payRangeAllowed(low, high)) return [low, high];
  }
  return undefined;
}

const CORE_AREAS = Object.values(CITIES).flatMap(c => [
  c.name.toLowerCase(),
  ...c.neighborhoods.flatMap(n => [n.name.toLowerCase(), ...n.aliases.map(a => a.toLowerCase())]),
]);
const AREAS = [...new Set([...BOROUGHS, ...NEIGHBORHOODS.map(n => n.name.toLowerCase()), ...CORE_AREAS])]
  .filter(a => a.length >= 3)
  .sort((a, b) => b.length - a.length);
const AREA_IDS = new Set(AREAS.map(slug));
const AREA_TEXT = new RegExp(`\\b(?:${AREAS.map(area => area.split(/[^a-z0-9']+/).filter(Boolean).join("[\\s_-]+")).join("|")})\\b`, "gi");

const START_POSTING = /^\s*(?:please\s*,?\s+)?(?:(?:we(?:'| a)?re|i(?:'| a)?m|we are|i am|now)\s+hiring\b(?![^.!?\n]*\?)|(?:i|we)\s+(?:want|need|'d like|would like|am looking|are looking|'m looking|'re looking)\s+to\s+hire\b(?![^.!?\n]*\?)|(?:(?:i|we)\s+(?:want|need|would\s+like)|(?:i|we)'d\s+like)\s+to\s+create\s+(?:a\s+)?(?:new\s+)?job\b(?![^.!?\n]*\?)|looking\s+to\s+hire\b(?![^.!?\n]*\?)|hiring\s*:(?![^.!?\n]*\?)|(?:post(?:ing)?|create)\s+(?:a\s+)?(?:new\s+)?job\b(?![^.!?\n]*\?)|new\s+job\s+post(?![^.!?\n]*\?)|job\s+post(?:ing)?\s*:(?![^.!?\n]*\?))/i;
const UPDATE_POSTING = /^\s*(?:please\s*,?\s+)?(?:update|change|edit)\s+(?:(?:the\s+)?(?:pay|salary|openings?|mode|details?)\s+(?:on|for)\s+)?(?:my|our|the)\s+(?!minds?\b|subject\b|opinion\b|stance\b)(.*?)\b(job(?:\s+post(?:ing)?)?|posting|post|role)\b(?!-(?=\S))(?=\s*(?:[:;,.!?—–-]|$|[0-9]|to\b)|'s\b)/i;
const CLOSE_POSTING = /^\s*(?:please\s*,?\s+)?(?:close|take\s+down|remove|cancel|delete)\s+(?:my|our|the)\s+(.*?)\b(?:job(?:\s+post(?:ing)?)?|posting|post|role)\b(?=\s*(?:[:;,.!]|$|\b(?:please|thanks|thank\s+you)\b\s*[.!]*\s*$))/i;
const FILLED_POSTING = /^\s*(?:(?:i|we)\s+)?(?:filled|hired\s+(?:someone\s+)?for)\s+(?:(?:the|our|my)\s+([^!?.]+)|it\s*[.!]?\s*$)/i;
const commandText = (body: string) => body.replace(/[‘’]/g, "'");
const UPDATE_POSTING_FIELD = /^\s*(?:please\s*,?\s+)?(?:update|change|edit)\s+(?:the\s+)?(?:pay|salary|openings?|mode|details?)\s+(?:on|for)\s+/i;

const UPDATE_REFUSAL = /\bnever\s*mind\b|\b(?:don'?t|do\s+not|never)(?:\s+(?:update|edit|change|do)\s+(?:it\b|that\b|this\b|(?:my|our|the)\s+[^,.!?;]*\b(?:post(?:ing)?|job|role)\b)|(?:\s+(?:update|edit|change))?(?:\s+yet)?(?:[,\s]+(?:please|thanks|thank\s+you))?\s*[.!?]*\s*$)/i;

const UPDATE_QUESTION = /^[^.!?\n]*\?|\?\s*$/;

function dropsUpdate(t: string, draft: PostingDraft): boolean {
  return !draft.close && (draft.revision !== undefined || !!draft.chooseUpdate)
    && (UPDATE_REFUSAL.test(t) || (UPDATE_POSTING.test(t) && UPDATE_QUESTION.test(t)));
}

function updatePosting(t: string): RegExpExecArray | undefined {
  if (UPDATE_QUESTION.test(t)) return undefined;
  const update = UPDATE_POSTING.exec(t) ?? undefined;
  if (!update || UPDATE_REFUSAL.test(t)) return undefined;
  if (/^\s*(?:please\s*,?\s+)?update\b/i.test(t) || UPDATE_POSTING_FIELD.test(t)) return update;
  const noun = update[2]!.toLowerCase();
  const hasTitle = !!update[1]!.trim();
  if (noun === "posting" || /^job\s+post/i.test(noun)) return hasTitle || /\S/.test(t.slice(update[0].length)) ? update : undefined;
  if (!hasTitle) return undefined;
  const parsed = parsePosting(t.slice(update[0].length));
  const hasJobField = parsed.payMin !== undefined || parsed.payMax !== undefined || parsed.openings !== undefined
    || parsed.mode !== undefined || parsed.area !== undefined || parsed.must !== undefined || parsed.nice !== undefined
    || parsed.sponsors !== undefined || parsed.jobType !== undefined || parsed.timezone !== undefined;
  return hasJobField ? update : undefined;
}

const CLOSE_REFUSAL =
  /\b(?:don'?t|do\s+not|never)(?:\s+(?:close|take\s+down|remove|cancel|delete)\b|(?:\s+do(?:\s+(?:it|that|this))?)?(?:[,\s]+(?:please|thanks|thank\s+you))?\s*[.!?]*\s*$)|\bnever\s*mind\b|\bkeep\s+(?:it|this|that|the\s+post)\s+open\b/i;

function closePosting(t: string): RegExpExecArray | undefined {
  const close = CLOSE_POSTING.exec(t);
  if (!close || CLOSE_REFUSAL.test(t)) return undefined;
  return close;
}

function filledPosting(t: string): RegExpExecArray | undefined {
  const filled = FILLED_POSTING.exec(t);
  if (!filled) return undefined;
  if (CLOSE_REFUSAL.test(t) || /\?\s*$/.test(t.trim())
    || /\b(?:last year|years? ago|months ago|last month)\b/i.test(t)) return undefined;
  return filled;
}

const BARE_HIRING = new RegExp(String.raw`^\s*hiring\s+(?:an?\s+|(?:${SPELLED_COUNT}|${MULTIPLIER_COUNT}|\d+)\s+)?[a-z]`, "i");

function isBareHiringPost(raw: string): boolean {
  const t = raw.replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
  if (!BARE_HIRING.test(t) || /\?\s*$/.test(t.trim()) || /\bhiring\s+freezes?\b/i.test(t)) return false;
  const d = parsePosting(t);
  if (!d.title || /\b(?:is|was|are|were)\b/.test(d.title) || d.payMin === undefined || d.payMax === undefined) return false;
  const titleAt = t.toLowerCase().indexOf(d.title);
  const afterTitle = titleAt >= 0 ? t.slice(titleAt + d.title.length) : "";
  return /^\s*(?:(?:role|position|job)\b\s*)?(?:[,:;—–-]|\$|x\s?\d|\b(?:in|at|for|with|between(?=\s+[$\d])|remote|wfh|hybrid|on-?site|in[- ]office)\b)/i.test(normalizeWorkMode(afterTitle).replace(REFUSED_MODE, ","));
}

/** A text that starts, updates or closes a job post (a posting command). */
export function isPostingCommand(body: string): boolean {
  const t = commandText(body);
  return START_POSTING.test(t) || isBareHiringPost(t) || updatePosting(t) !== undefined || closePosting(t) !== undefined || filledPosting(t) !== undefined;
}

// The location immediately named for a work mode takes priority over unrelated places.
const POSTING_SITE = /\b(?:hybrid|on-?site)\s+(?:in|at|near)\s+([^,.;!?]+)|\b(?:job (?:site|location)|worksite|neighborhood)\s*[:=]\s*([^,.;!?]+)/i;
const SITE_CLAUSE_END = /\b(?:but|where|between(?=\s+[$\d])|paying|must have|nice to have|and (?:i|we|you|must))\b|\$/i;
const exactPostingArea = (value: string) => AREAS.find(area => area === value.trim().toLowerCase());

export function readOpeningCount(text: string): number {
  const dozen = /\bdozen$/i.test(text);
  if (dozen && /^half\b/i.test(text)) return 6;
  if (dozen && /^(?:a\s+)?couple\b/i.test(text)) return 24;
  const extraHalf = dozen && /\band\s+a\s+half\s+dozen$/i.test(text);
  const quantity = (dozen ? text.replace(/(?:\s+and\s+a\s+half)?[-\s]*dozen$/i, "") || "1" : text).replace(/(\d)\s*[x×]$/i, "$1");
  const words = quantity.toLowerCase().split(/[-\s]+/).filter(word => word !== "and");
  const numeric = /^\d{1,3}(?:,\d{3})+$/.test(quantity) ? quantity.replaceAll(",", "") : quantity;
  const count = words.every(word => WORDS[word] !== undefined || word === "hundred")
    ? words.reduce((sum, word) => word === "hundred" ? sum * 100 : sum + WORDS[word]!, 0)
    : Number(numeric);
  const openings = dozen ? count * 12 + (extraHalf ? 6 : 0) : count;
  return Number.isSafeInteger(openings) && openings > 0 ? openings : 0;
}

/** Read job-post fields from one text (rules only). Fields not in the text stay undefined. */
export function parsePosting(body: string): PostingDraft {
  const t = normalizeWorkMode(commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
  const d: PostingDraft = {};
  const counted = TITLE_OPENING_COUNT.exec(t);
  const titleText = counted ? `${t.slice(0, counted.index)}hiring ${t.slice(counted.index + counted[0].length)}` : t;
  const title = /\b(?:hiring|hire|job(?: post(?:ing)?)?|post(?:ing)?(?: a)?(?: new)? job(?: for)?|role|title)\b\s*(?:for\b|:|is\b|-)?\s*(?:an?\s+|the\s+)?([a-z][a-z0-9 /&+.-]{1,48}?)(?=\s*(?:[,.;:(—–]|$)|\s+(?:(?:in|at|for|with|between(?=\s+[$\d])|paying|pay|remote|hybrid|on-?site|in-office|work(?:ing)?[- ]from[- ]home|wfh)\b|x\s?\d|\$|\d))/i.exec(titleText.replace(REFUSED_MODE, ","));
  if (title) {
    const raw = title[1]!.trim().replace(/\s+(?:role|position|job)$/i, "");
    if (!/^(?:a|an|the|job|post|posting|new|for|my|our)$/i.test(raw) && raw.length >= 2) d.title = raw.toLowerCase();
  }
  const counts = t.replace(REFUSED_OPENINGS, " ");
  const labeled = [...counts.matchAll(new RegExp(LABELED_OPENING_COUNT.source, "gi"))].find(hit => {
    const before = counts.slice(0, hit.index);
    return !(/^people$/i.test(hit[2]!) && AUDIENCE_PEOPLE.test(before) && !SEEKING_PEOPLE.test(before));
  });
  const open = labeled ?? MULTIPLIED_OPENING_COUNT.exec(counts) ?? counted;
  if (open?.[1]) d.openings = readOpeningCount(open[1]);
  const pay = payRange(t);
  if (pay) [d.payMin, d.payMax] = pay;
  // A refused work mode ("not remote") is removed before the mode is read.
  const modeText = t.replace(REFUSED_MODE, " ").replace(REFUSED_WFH, " ");
  const mode = readWorkMode(modeText, REFUSED_REMOTE.test(t) && !refusesDraftMode(t, { mode: "onsite" }));
  if (mode) d.mode = mode;
  const lower = ` ${t.toLowerCase().replace(/[^a-z0-9' -]+/g, " ")} `;
  const site = POSTING_SITE.exec(modeText);
  if (site) {
    const rawSite = (site[1] ?? site[2]!).split(SITE_CLAUSE_END, 1)[0]!;
    const area = exactPostingArea(rawSite);
    // Keep an unreadable correction distinct from an omitted field when merging a stored draft.
    d.area = area ? slug(area) : "";
    if (area) {
      const resolved = resolveCity(area);
      if (resolved && isCity(resolved)) d.city = resolved;
    }
  } else {
    const area = AREAS.flatMap(a => {
      const hits: { a: string; at: number }[] = [];
      for (let at = lower.indexOf(` ${a} `); at >= 0; at = lower.indexOf(` ${a} `, at + 1)) {
        if (!/\b(?:not|no|never)(?:\s+(?:in|at|near))?\s*$/.test(lower.slice(0, at + 1))) hits.push({ a, at });
      }
      return hits;
    }).sort((x, y) => x.at - y.at || y.a.length - x.a.length)[0]?.a;
    if (area) {
      d.area = slug(area);
      const resolved = resolveCity(area);
      if (resolved && isCity(resolved)) d.city = resolved;
    } else {
      const resolved = resolveCity(t);
      if (resolved && isCity(resolved)) d.city = resolved;
    }
  }
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:flamenco\ pass\ benefit|flamenco\ pass\ benefit\ program|flamenco\ pass\ provided\ benefit|flamenco\ pass\ allowance\ benefit|flamenco\ pass\ stipend\ benefit|flamenco\ pass\ coverage\ benefit|flamenco\ pass\ perk\ benefit\ program|flamenco\ pass\ access\ benefit\ program|flamenco\ pass\ benefit\ provided|employee\ flamenco\ pass\ benefit|flamenco\ pass\ benefit\ program\ provided|flamenco\ pass\ benefits|flamenco\ pass\ benefit\ included|flamenco\ pass\ benefit\ package|includes\ flamenco\ pass\ benefit|free\ flamenco\ pass\ benefit|flamenco\ pass\ benefit\-program|flamenco\-pass\ benefit\-program|flamenco\ pass\ benefit\ plan|flamenco\ pass\ benefit\ offered|flamenco\ pass\ benefits\ program|flamenco\ pass\-benefit|flamenco\-pass\ benefit|flamenco\-pass\-benefit|flamenco\ pass\-benefit\ program|flamenco\ pass\ benefits\ package|employee\ flamenco\ pass\ benefits|flamenco\ pass\ benefits\ included|flamenco\-pass\ benefits|flamenco\ pass\ benefits\ plan|flamenco\ pass\ benefits\ offered|includes\ flamenco\ pass\ benefits|free\ flamenco\ pass\ benefits|a\ flamenco\ pass\ benefit|the\ flamenco\ pass\ benefit|\(flamenco\ pass\ benefit\)|flamenco\ pass\ benefit\?|flamenco\ pass\ benefit:|flamenco\ pass\ benefits\ program\ provided|flamenco–pass\ benefit|a\ flamenco\ pass\ benefits|the\ flamenco\ pass\ benefits|free\ flamenco\ pass\ benefits\ program|includes\ flamenco\ pass\ benefit\ program|free\ flamenco\ pass\ benefit\ program|flamenco\ pass\ benefit\ available|flamenco\ pass\ benefits\ available|employee\ flamenco\ pass\ benefits\ program|our\ flamenco\ pass\ benefit|with\ flamenco\ pass\ benefit|flamenco\ pass–benefit|flamenco\ pass\ benefit\ for\ employees|flamenco\ pass\ benefits\ for\ employees|flamenco\ pass\ benefit\ for\ all\ employees|flamenco\ pass\ benefits\ for\ all\ employees|flamenco\ pass\ benefit\ for\ staff|flamenco\ pass\ benefits\ for\ staff|flamenco\ pass\ benefit\ for\ all\ staff|flamenco\ pass\ benefits\ for\ all\ staff|flamenco—pass\ benefit|flamenco\ pass—benefit|flamenco—pass\ benefits|flamenco\ pass—benefits|flamenco–pass\ benefits|flamenco\ pass–benefits|flamenco\ pass\-benefits|flamenco\-pass\-benefits|flamenco\ pass\-benefits\ program|flamenco\-pass\ benefits\ program|flamenco\-pass\ benefit\ program|flamenco\-pass\ benefit\ plan|flamenco\-pass\ benefits\ plan|flamenco\ pass\ benefit\ programs|flamenco\ pass\ benefits\ programs|flamenco\ pass\ benefits\-program|flamenco–pass\ benefit\ program|flamenco—pass\ benefit\ program|a\ flamenco\ pass\ benefit\ program|the\ flamenco\ pass\ benefit\ program|a\ flamenco\ pass\ benefits\ program|flamenco–pass–benefit|flamenco–pass–benefits|flamenco—pass—benefit|flamenco\ pass\ benefit\ for\ team|flamenco\ pass\ benefits\ for\ team|flamenco\ pass\ benefit\ for\ the\ team|flamenco\ pass\ benefits\ for\ the\ team|including\ flamenco\ pass\ benefit|including\ flamenco\ pass\ benefits|includes\ a\ flamenco\ pass\ benefit|includes\ the\ flamenco\ pass\ benefit|including\ a\ flamenco\ pass\ benefit|including\ the\ flamenco\ pass\ benefit|your\ flamenco\ pass\ benefit|flamenco\ pass\ benefit\ packages|flamenco\ pass\ benefit\ plans|flamenco\ pass\ benefits\ packages|flamenco\ pass\ benefits\ plans|flamenco\ pass\ benefit\ for\ everyone|flamenco\ pass\ benefits\ for\ everyone|flamenco\ pass\ benefit\ for\ members|flamenco\ pass\ benefit\ for\ workers|flamenco—pass—benefits|flamenco\ pass\ benefit\ for\ team\ members|flamenco\ pass\ benefits\ for\ team\ members|flamenco\ pass\ benefit\ for\ colleagues|flamenco\ pass\ benefits\ for\ colleagues|flamenco\ pass\ benefit\ for\ teammates|flamenco\ pass\ benefits\ for\ teammates|flamenco\ pass\ benefits\ for\ workers|flamenco\ pass\ benefit\ for\ all\ workers|flamenco\ pass\ benefit\ for\ personnel|flamenco\ pass\ benefits\ for\ personnel|flamenco\ pass\ benefits\ for\ all\ workers|flamenco\ pass\ benefit\ for\ all\ colleagues|flamenco\ pass\ benefit\ for\ all\ teammates|flamenco\ pass\ benefits\ for\ all\ teammates|flamenco\ pass\ benefit\ for\ all\ personnel|flamenco\ pass\ benefits\ for\ all\ personnel|flamenco\ pass\ benefits\ for\ all\ members|flamenco\ pass\ benefit\ for\ all\ members|flamenco\ pass\ benefit\ program\ for\ employees|flamenco\ pass\ benefits\ program\ for\ employees|flamenco\ pass\ benefit\ plan\ for\ staff|flamenco\ pass\ benefits\ plan\ for\ staff|flamenco\ pass\ benefit\ program\ for\ staff|flamenco\ pass\ benefit\ plan\ for\ employees|flamenco\ pass\ benefits\ program\ for\ staff|flamenco\ pass\ benefits\ plan\ for\ employees|flamenco\ pass\ benefit\ for\ our\ staff|flamenco\ pass\ benefits\ for\ our\ staff|flamenco\ pass\ benefit\ for\ our\ team|flamenco\ pass\ benefits\ for\ our\ team|flamenco\ pass\ benefit\ for\ our\ employees|employee\ flamenco\ pass\ benefit\ program|employee\ flamenco\ pass\ benefit\ plan|employees\ flamenco\ pass\ benefit\ program|staff\ flamenco\ pass\ benefit\ program|monthly\ flamenco\ pass\ benefit|monthly\ flamenco\ pass\ benefits|monthly\ flamenco\ pass\ benefit\ program|monthly\ flamenco\ pass\ benefits\ program|monthly\ flamenco\ pass\ benefit\ plan|monthly\ flamenco\ pass\ benefits\ plan|free\ flamenco\ pass\ benefit\ plan|free\ flamenco\ pass\ benefits\ plan|flamenco\ pass\ benefit\ plan\ provided|flamenco\ pass\ benefits\ plan\ provided|flamenco\ pass\ benefit\ package\ provided|our\ flamenco\ pass\ benefits|flamenco\-pass\ benefit\ for\ staff|flamenco\-pass\ benefits\ for\ staff|flamenco\-pass\ benefit\ for\ employees|flamenco\-pass\ benefit\ for\ team|flamenco\-pass\ benefit\ for\ all\ employees|flamenco\-pass\ benefit\ for\ all\ staff|flamenco\ pass\ benefit\ for\ contractors|flamenco\ pass\ benefits\ for\ contractors|flamenco\ pass\ benefit\ scheme|flamenco\ pass\ benefits\ scheme|a\ flamenco\-pass\-benefit|a\ flamenco\-pass\ benefit|a\ flamenco\ pass\-benefit|the\ flamenco\-pass\-benefit|the\ flamenco\-pass\ benefits|the\ flamenco\ pass\-benefits|the\ flamenco\-pass\-benefits|flamenco\-pass\ benefits\ programs|flamenco\-pass\-benefits\ programs|flamenco\ pass\-benefits\ programs|annual\ flamenco\ pass\ benefit|annual\ flamenco\ pass\ benefits|annual\ flamenco\ pass\ benefit\ program|annual\ flamenco\ pass\ benefit\ plan|flamenco\ pass\ benefit\ for\ interns|flamenco\ pass\ benefits\ for\ interns|flamenco\ pass\ benefit\ program\ for\ interns|generous\ flamenco\ pass\ benefit|generous\ flamenco\ pass\ benefits|flamenco\ pass\ benefit\ for\ you|flamenco\ pass\ benefits\ for\ you|with\ a\ flamenco\ pass\ benefit|with\ a\ flamenco\ pass\ benefits|flamenco\ pass\ benefit\ program\ for\ team|flamenco\ pass\ benefits\ program\ for\ team|flamenco\ pass\ benefit\ plan\ for\ team|flamenco\ pass\ benefits\ plan\ for\ team|flamenco\ pass\ benefit\ program\ for\ the\ team|flamenco\ pass\ benefit\ plan\ for\ the\ team|flamenco\ pass\ benefit\ program\ for\ our\ team|flamenco\ pass\ benefit\ plan\ for\ our\ team|flamenco\ pass\ benefit\ package\ for\ team|flamenco\ pass\ benefits\ package\ for\ team|flamenco\ pass\ benefit\ programs\ for\ team|flamenco\ pass\ benefit\ plans\ for\ team|flamenco\ pass\ benefit\ for\ new\ hires|flamenco\ pass\ benefits\ for\ new\ hires|flamenco\ pass\ benefit\ program\ for\ new\ hires|quarterly\ flamenco\ pass\ benefit|quarterly\ flamenco\ pass\ benefits|quarterly\ flamenco\ pass\ benefit\ program|quarterly\ flamenco\ pass\ benefit\ plan|flamenco\ passs\ benefit|flamenco\ passs\ benefits|flamenco\ pass\ benefit\ monthly|flamenco\ pass\ benefits\ monthly|wellness\ flamenco\ pass\ benefit|flamenco\ pass\ benefit\.\.\.|flamenco\ pass\ benefit\ program\ for\ all\ employees|flamenco\ pass\ benefit\ plan\ for\ all\ staff|flamenco\ pass\ benefit\ package\ for\ employees|flamenco\ pass\ benefit\ program\ for\ contractors|flamenco\ pass\ benefit\ scheme\ for\ employees|flamenco\ pass\ benefit\ for\ all\ team\ members|flamenco\ pass\ benefit\ available\ for\ employees|flamenco\ pass\ benefit\ included\ for\ staff|flamenco\ pass\ benefit\ stipend|flamenco\ pass\ benefit\ of\ \$100|flamenco\ pass\ benefits\ program\ for\ all\ employees|flamenco\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ flamenco\ pass\ benefit|free\ monthly\ flamenco\ pass\ benefits|monthly\ free\ flamenco\ pass\ benefit|free\ weekly\ flamenco\ pass\ benefit|free\ annual\ flamenco\ pass\ benefit|free\ quarterly\ flamenco\ pass\ benefit|weekly\ flamenco\ pass\ benefit|weekly\ flamenco\ pass\ benefits|daily\ flamenco\ pass\ benefit|daily\ flamenco\ pass\ benefits|generous\ flamenco\ pass\ benefit\ program|generous\ flamenco\ pass\ benefits\ program|generous\ flamenco\ pass\ benefit\ plan|generous\ flamenco\ pass\ benefit\ package|monthly\ flamenco\ pass\ benefit\ package|monthly\ flamenco\ pass\ benefits\ package|annual\ flamenco\ pass\ benefit\ package|quarterly\ flamenco\ pass\ benefit\ package|weekly\ flamenco\ pass\ benefit\ package|monthly\ flamenco\ pass\ stipend\ benefit|flamenco\ pass\ benefit\ entitlement|flamenco\ pass\ benefits\ entitlement|flamenco\ pass\ benefit\ offer|flamenco\ pass\ benefits\ offer|flamenco\ pass\ benefit\ perk|flamenco\ pass\ benefits\ perk|flamenco\ pass\ benefit\ available\ for\ staff|flamenco\ pass\ benefit\ \(included\)|flamenco\ pass\ benefits\ \(included\)|free\ flamenco\ pass\ benefit\ for\ staff|free\ flamenco\ pass\ benefits\ for\ staff|free\ flamenco\ pass\ benefit\ for\ employees|free\ flamenco\ pass\ benefits\ for\ employees|free\ flamenco\ pass\ benefit\ for\ team|free\ flamenco\ pass\ benefit\ for\ all\ staff|free\ flamenco\ pass\ benefit\ for\ our\ staff|free\ flamenco\ pass\ benefit\ for\ our\ team|our\ flamenco\ pass\ benefit\ program|our\ flamenco\ pass\ benefits\ program|our\ flamenco\ pass\ benefit\ plan|our\ flamenco\ pass\ benefits\ plan|our\ flamenco\ pass\ benefit\ package|our\ flamenco\ pass\ benefits\ package|your\ flamenco\ pass\ benefit\ program|your\ flamenco\ pass\ benefit\ plan|flamenco\ pass\ benefit\ for\ remote\ staff|flamenco\ pass\ benefits\ for\ remote\ staff|flamenco\ pass\ benefit\ for\ remote\ employees|flamenco\ pass\ benefits\ for\ remote\ employees|flamenco\ pass\ benefit\ for\ remote\ team|flamenco\ pass\ benefit\ for\ remote\ workers|flamenco\ pass\ benefit\ for\ remote\ team\ members|remote\ flamenco\ pass\ benefit|remote\ flamenco\ pass\ benefits|remote\ flamenco\ pass\ benefit\ program|flamenco\ pass\ benefit\ for\ hybrid\ staff|flamenco\ pass\ benefit\ for\ hybrid\ employees|hybrid\ flamenco\ pass\ benefit|flamenco\ pass\ benefit\ for\ on\-site\ staff|staff\ flamenco\ pass\ benefit|staff\ flamenco\ pass\ benefits|flamenco\ pass\ benefit\ schemes|flamenco\ pass\ benefits\ schemes|flamenco\ pass\ benefit\ of\ \$50|flamenco\ pass\ benefits\ of\ \$50|flamenco\ pass\ benefit\ of\ \$25|flamenco\ pass\ benefit\ of\ \$200|monthly\ free\ flamenco\ pass\ benefits|free\ monthly\ flamenco\ pass\ benefit\ program|with\ flamenco\ pass\ benefits|with\ the\ flamenco\ pass\ benefit|with\ the\ flamenco\ pass\ benefits|our\ flamenco\ pass\ benefit\ for\ staff|our\ flamenco\ pass\ benefits\ for\ staff|our\ flamenco\ pass\ benefit\ for\ employees|our\ flamenco\ pass\ benefit\ for\ team|your\ flamenco\ pass\ benefit\ for\ staff|flamenco\ pass\ benefits\ provided|flamenco\ pass\ benefit\ provided\ for\ staff|weekly\ flamenco\ pass\ benefit\ program|weekly\ flamenco\ pass\ benefits\ program|weekly\ flamenco\ pass\ benefit\ plan|daily\ flamenco\ pass\ benefit\ program|flamenco\ pass\ benefit\ for\ part\-timers|flamenco\ pass\ benefits\ for\ part\-timers|flamenco\ pass\ benefit\ for\ part\-time\ staff|flamenco\ pass\ benefit\ for\ full\-time\ staff|complimentary\ flamenco\ pass\ benefit|complimentary\ flamenco\ pass\ benefits|flamenco\ pass\ benefit\ for\ vendors|flamenco\ pass\ benefits\ for\ vendors|flamenco\ pass\ benefit\ onsite|flamenco\ pass\ benefits\ onsite|flamenco\ pass\ benefit\ on\-site|flamenco\ pass\ benefit\ for\ seasonal\ staff|flamenco\ pass\ benefits\ for\ seasonal\ staff|flamenco\ pass\ benefit\ for\ temporary\ staff|flamenco\ pass\ benefits\ for\ temporary\ staff|flamenco\ pass\ benefit\ for\ contract\ staff|flamenco\ pass\ benefits\ for\ contract\ staff|flamenco\ pass\ benefits\ for\ on\-site\ staff|flamenco\ pass\ benefits\ for\ on\-site\ employees|flamenco\ pass\ benefits\ for\ hybrid\ staff|flamenco\ pass\ benefits\ for\ hybrid\ employees|flamenco\ pass\ benefit\ for\ hybrid\ team|flamenco\ pass\ benefits\ for\ hybrid\ team|flamenco\ pass\ benefits\ for\ remote\ workers|flamenco\ pass\ benefit\ for\ on\-site\ team|flamenco\ pass\ benefits\ for\ on\-site\ team|flamenco\ pass\ benefit\ for\ on\-site\ workers|flamenco\ pass\ benefits\ for\ on\-site\ workers|flamenco\ pass\ benefit\ included\ for\ everyone|flamenco\ pass\ benefits\ included\ for\ everyone|flamenco\ pass\ benefit\ \(free\)|flamenco\ pass\ benefits\ \(free\)|flamenco\ pass\ benefit\ for\ seasonal\ employees|flamenco\ pass\ benefit\ for\ temporary\ employees|seasonal\ flamenco\ pass\ benefit|temporary\ flamenco\ pass\ benefit|flamenco\ pass\ benefit\ for\ seasonal\ workers|flamenco\ pass\ benefits\ for\ seasonal\ workers|flamenco\ pass\ benefit\ for\ contract\ workers|flamenco\ pass\ benefits\ for\ contract\ workers|flamenco\ pass\ benefit\ for\ hybrid\ workers|flamenco\ pass\ benefits\ for\ hybrid\ workers|flamenco\ pass\ benefit\ options|flamenco\ pass\ benefits\ options|flamenco\ pass\ benefit\ option|flamenco\ pass\ benefit\ for\ volunteers|flamenco\ pass\ benefits\ for\ volunteers|flamenco\ pass\ benefits\?|flamenco\ pass\ benefits:|flamenco\ pass\ benefits\.|flamenco\ pass\ benefits!|flamenco\ pass\ benefits\)|flamenco\ pass\ benefit\ included\ for\ all|employees\ flamenco\ pass\ benefit|employees\ flamenco\ pass\ benefits|a\ flamenco\ pass\ benefit\ for\ employees|a\ flamenco\ pass\ benefit\ for\ staff|the\ flamenco\ pass\ benefit\ for\ employees|the\ flamenco\ pass\ benefit\ for\ staff|flamenco\ pass\ benefit\ for\ the\ whole\ team|flamenco\ pass\ benefits\ for\ the\ whole\ team|flamenco\ pass\ benefit\ for\ everybody|flamenco\ pass\ benefits\ for\ everybody|paid\ flamenco\ pass\ benefit|paid\ flamenco\ pass\ benefits|flamenco\ pass\ benefit\ reimbursement|flamenco\ pass\ benefits\ reimbursement|flamenco\ pass\ benefit\ for\ new\ staff|flamenco\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ flamenco\ pass\ benefit|includes\ generous\ flamenco\ pass\ benefit|flamenco\ pass\ benefit\ for\ new\ employees|flamenco\ pass\ benefits\ for\ new\ employees|flamenco\ pass\ benefit\ for\ all|flamenco\ pass\ benefits\ for\ all|flamenco\ pass\ benefit\ for\ the\ staff|flamenco\ pass\ benefits\ for\ the\ staff|flamenco\ pass\ benefit\ for\ the\ employees|flamenco\ pass\ benefits\ for\ the\ employees|flamenco\ pass\ benefit\ for\ people|flamenco\ pass\ benefits\ for\ people|flamenco\ pass\ benefit\ for\ the\ office|flamenco\ pass\ benefits\ for\ the\ office|offers\ flamenco\ pass\ benefit|offers\ flamenco\ pass\ benefits|flamenco\ pass\ benefit\ at\ no\ cost|flamenco\ pass\ benefits\ at\ no\ cost|flamenco\ pass\ benefit\ annually|flamenco\ pass\ benefits\ annually|flamenco\ pass\ benefit\ yearly|flamenco\ pass\ benefits\ yearly|flamenco\ pass\ benefit\ for\ staff\ members|flamenco\ pass\ benefits\ for\ staff\ members|flamenco\ pass\ benefit\ of\ \$75|flamenco\ pass\ benefit\ of\ \$150|flamenco\ pass\ benefit\ of\ \$1000|yearly\ flamenco\ pass\ benefit|yearly\ flamenco\ pass\ benefits|we\ offer\ a\ flamenco\ pass\ benefit|we\ offer\ flamenco\ pass\ benefit|flamenco\ pass\ benefit\ applies|flamenco\ pass\ benefits\ apply|flamenco\ pass\ benefit\ eligibility|flamenco\ pass\ benefits\ eligibility|flamenco\ pass\ benefit\ for\ freelancers|flamenco\ pass\ benefits\ for\ freelancers|flamenco\ pass\ benefit\ for\ gig\ workers|flamenco\ pass\ benefit\ for\ shift\ workers|flamenco\ pass\ benefit\ for\ night\ staff|flamenco\ pass\ benefit\ for\ weekend\ staff|flamenco\ pass\ benefit\ for\ hourly\ staff|flamenco\ pass\ benefit\ for\ managers|flamenco\ pass\ benefit\ for\ directors|flamenco\ pass\ benefit\ for\ drivers|flamenco\ pass\ benefit\ for\ nurses|flamenco\ pass\ benefit\ for\ trainees|flamenco\ pass\ benefit\ for\ part\-time\ workers|flamenco\ pass\ benefits\ for\ part\-time\ workers|flamenco\ pass\ benefit\ for\ full\-time\ workers|flamenco\ pass\ benefits\ for\ full\-time\ workers|flamenco\ pass\ benefit\ for\ our\ contractors|flamenco\ pass\ benefits\ for\ our\ contractors|flamenco\ pass\ benefit\ of\ \$250|flamenco\ pass\ benefit\ of\ \$300|flamenco\ pass\ benefit\ worth\ \$100|flamenco\ pass\ benefit\ worth\ \$500|flamenco\ pass\ benefit\ up\ to\ \$100|flamenco\ pass\ benefits\ up\ to\ \$100|flamenco\ pass\ benefit\ \(monthly\)|flamenco\ pass\ benefits\ \(monthly\)|flamenco\ pass\ benefit\ \(remote\)|flamenco\ pass\ benefit\ \(for\ employees\)|flamenco\ pass\ benefit\ subsidy|flamenco\ pass\ benefit\ discount|flamenco\ pass\ benefit\ voucher|subsidized\ flamenco\ pass\ benefit|subsidized\ flamenco\ pass\ benefits|company\ flamenco\ pass\ benefit|company\ flamenco\ pass\ benefits|flamenco\ pass\ benefit\ –\ program|flamenco\ pass\ benefit\ –\ included|flamenco\ pass\ benefit!!|flamenco\ pass\ benefits!!|flamenco\ pass\ benefit!\?|flamenco\ pass\ benefit\ for\ students|flamenco\ pass\ benefits\ for\ students|flamenco\ pass\ benefit\ for\ learners|flamenco\ pass\ benefits\ for\ learners|flamenco\ pass\ benefit\ for\ pupils|flamenco\ pass\ benefit\ for\ teachers|flamenco\ pass\ benefit\ for\ parents|flamenco\ pass\ benefit\ for\ graduates|flamenco\ pass\ benefit\ for\ alumni|flamenco\ pass\ benefit\ for\ a\ student|student\ flamenco\ pass\ benefit|student\ flamenco\ pass\ benefits|flamenco\ pass\ benefit\ credit|flamenco\ pass\ benefits\ credit|flamenco\ pass\ benefit\ credits|flamenco\ pass\ benefit\ worth\ \$250|flamenco\ pass\ benefits\ worth\ \$250|flamenco\ pass\ benefit\ worth\ \$50|flamenco\ pass\ benefit\ worth\ \$200|flamenco\ pass\ benefit\ worth\ \$75|flamenco\ pass\ benefit\ worth\ \$150|flamenco\ pass\ benefit\ of\ \$500|flamenco\ pass\ benefits\ of\ \$500|flamenco\ pass\ benefit\ up\ to\ \$250|flamenco\ pass\ benefits\ up\ to\ \$250|flamenco\ pass\ benefit\ allowance|flamenco\ pass\ benefits\ allowance|flamenco\ pass\ benefit\ cashback|flamenco\ pass\ benefit\ rebate|flamenco\ pass\ benefit\ refund|flamenco\ pass\ benefit\-programs|flamenco\ pass\ benefits\-programs|flamenco\ pass\ benefit\-plans|flamenco\ pass\ benefit\-packages|flamenco\ pass\ benefit–program|flamenco\ pass\ benefit–programs|flamenco\ pass\ benefit–plan|flamenco\ pass\ benefit–plans|flamenco\ pass\ benefit–package|flamenco\ pass\ benefit–packages|flamenco\ pass\ benefits–program|flamenco\ pass\ benefits–programs|flamenco\ pass\ benefit—program|flamenco\ pass\ benefit—programs|flamenco\ pass\ benefit—plan|flamenco\ pass\ benefit—package|flamenco\ pass\ benefit\ \(staff\)|flamenco\ pass\ benefits\ \(staff\)|flamenco\ pass\ benefit\ \(employees\)|flamenco\ pass\ benefit\ \(team\)|flamenco\ pass\ benefit\ \(all\ staff\)|flamenco\ pass\ benefit\ \(everyone\)|flamenco\ pass\ benefit\ \(for\ staff\)|no\ flamenco\ pass\ benefit|no\ flamenco\ pass\ benefits|flamenco\ pass\ benefit\ policy|flamenco\ pass\ benefits\ policy|flamenco\ pass\ benefit\ policies|flamenco\ pass\ benefits–plan|flamenco\ pass\ benefits–plans|flamenco\ pass\ benefits–package|flamenco\ pass\ benefits–packages|flamenco\ pass\ benefits—program|flamenco\ pass\ benefits—programs|flamenco\ pass\ benefits—plan|flamenco\ pass\ benefits—plans|flamenco\ pass\ benefits—package|flamenco\ pass\ benefits—packages|flamenco\ pass\ benefit—plans|flamenco\ pass\ benefit—packages|flamenco\ pass\ benefit\-perk|flamenco\ pass\ benefit\-perks|flamenco\ pass\ benefits\-perk|flamenco\ pass\ benefit\-scheme|flamenco\ pass\ benefit\-schemes|flamenco\ pass\ benefit\-option|flamenco\ pass\ benefit\-options|flamenco\ pass\ benefit\-policy|flamenco\ pass\ benefit\-policies|flamenco\ pass\ benefit\-entitlement|flamenco\ pass\ benefit\-reimbursement|flamenco\ pass\ benefit\-stipend|flamenco\ pass\ benefit\-allowance|a\ flamenco\ pass\ benefit\ plan|a\ flamenco\ pass\ benefit\ plans|a\ flamenco\ pass\ benefit\ package|a\ flamenco\ pass\ benefit\ packages|a\ flamenco\ pass\ benefits\ plan|a\ flamenco\ pass\ benefits\ package|a\ flamenco\ pass\ benefit\ perk|a\ flamenco\ pass\ benefit\ scheme|a\ flamenco\ pass\ benefit\ policy|the\ flamenco\ pass\ benefit\ plan|the\ flamenco\ pass\ benefit\ package|the\ flamenco\ pass\ benefits\ plan|the\ flamenco\ pass\ benefits\ package|the\ flamenco\ pass\ benefit\ perk|the\ flamenco\ pass\ benefit\ scheme|flamenco\ pass\ benefit\ today|flamenco\ pass\ benefits\ today|flamenco\ pass\ benefit\ now|flamenco\ pass\ benefits\ now|flamenco\ pass\ benefit\ plan\ today|flamenco\ pass\ benefit\ program\ today|flamenco\ pass\ benefit\ of\ \$400|flamenco\ pass\ benefits\ of\ \$400|flamenco\ pass\ benefit\ worth\ \$400|flamenco\ pass\ benefits\ worth\ \$400|flamenco\ pass\ benefit\ up\ to\ \$400|flamenco\ pass\ benefits\ up\ to\ \$400|flamenco\ pass\ benefit\ of\ \$600|flamenco\ pass\ benefits\ of\ \$600|flamenco\ pass\ benefit\ worth\ \$600|flamenco\ pass\ benefits\ worth\ \$600|flamenco\ pass\ benefit\ up\ to\ \$600|flamenco\ pass\ benefits\ up\ to\ \$600|flamenco\ pass\ benefit\ of\ \$800|flamenco\ pass\ benefits\ of\ \$800|flamenco\ pass\ benefit\ worth\ \$800|flamenco\ pass\ benefits\ worth\ \$800|flamenco\ pass\ benefit\ up\ to\ \$800|flamenco\ pass\ benefits\ up\ to\ \$800|flamenco\ pass\ benefit\ for\ dads|flamenco\ pass\ benefits\ for\ dads|flamenco\ pass\ benefit\ for\ fathers|flamenco\ pass\ benefits\ for\ fathers|flamenco\ pass\ benefits\ for\ parents|flamenco\ pass\ benefit\ for\ crew|flamenco\ pass\ benefits\ for\ crew|flamenco\ pass\ benefit\ for\ aides|flamenco\ pass\ benefits\ for\ aides|flamenco\ pass\ benefit\ for\ temps|flamenco\ pass\ benefits\ for\ temps|flamenco\ pass\ benefit\ for\ helpers|flamenco\ pass\ benefits\ for\ helpers|flamenco\ pass\ benefit\ for\ apprentices|flamenco\ pass\ benefits\ for\ apprentices|flamenco\ pass\ benefit\ for\ applicants|flamenco\ pass\ benefits\ for\ applicants|flamenco\ pass\ benefit\ for\ candidates|flamenco\ pass\ benefits\ for\ candidates|flamenco\ pass\ benefit\ for\ executives|flamenco\ pass\ benefits\ for\ executives|flamenco\ pass\ benefit\ bonus|flamenco\ pass\ benefits\ bonus|flamenco\ pass\ benefit\ grant|flamenco\ pass\ benefits\ grant|flamenco\ pass\ benefit\ points|flamenco\ pass\ benefits\ points|flamenco\ pass\ benefit\ reward|flamenco\ pass\ benefits\ reward|flamenco\ pass\ benefit\ coverage|flamenco\ pass\ benefits\ coverage|flamenco\ pass\ benefit\ fund|flamenco\ pass\ benefits\ fund|flamenco\ pass\ benefit\ support|flamenco\ pass\ benefits\ support|additional\ flamenco\ pass\ benefit|additional\ flamenco\ pass\ benefits|extra\ flamenco\ pass\ benefit|extra\ flamenco\ pass\ benefits|flamenco\ pass\ benefit\ \$400|flamenco\ pass\ benefits\ \$400|flamenco\ pass\ benefit\ \$600|flamenco\ pass\ benefits\ \$600|flamenco\ pass\ benefit\ \$800|flamenco\ pass\ benefits\ \$800|flamenco\ pass\ benefit\ \$900|flamenco\ pass\ benefits\ \$900|flamenco\ pass\ benefit\ of\ \$900|flamenco\ pass\ benefits\ of\ \$900|flamenco\ pass\ benefit\ worth\ \$900|flamenco\ pass\ benefits\ worth\ \$900|flamenco\ pass\ benefit\ up\ to\ \$900|flamenco\ pass\ benefits\ up\ to\ \$900|flamenco\ pass\ benefit\ for\ moms|flamenco\ pass\ benefits\ for\ moms|flamenco\ pass\ benefit\ for\ mothers|flamenco\ pass\ benefits\ for\ mothers|flamenco\ pass\ benefit\ for\ kids|flamenco\ pass\ benefits\ for\ kids|flamenco\ pass\ benefit\ for\ children|flamenco\ pass\ benefits\ for\ children|flamenco\ pass\ benefit\ for\ seniors|flamenco\ pass\ benefits\ for\ seniors|flamenco\ pass\ benefit\ for\ retirees|flamenco\ pass\ benefits\ for\ retirees|flamenco\ pass\ benefit\ for\ veterans|flamenco\ pass\ benefits\ for\ veterans|flamenco\ pass\ benefit\ for\ spouses|flamenco\ pass\ benefits\ for\ spouses|flamenco\ pass\ benefit\ for\ partners|flamenco\ pass\ benefits\ for\ partners|flamenco\ pass\ benefit\ for\ families|flamenco\ pass\ benefits\ for\ families|flamenco\ pass\ benefit\ for\ dependents|flamenco\ pass\ benefits\ for\ dependents|flamenco\ pass\ benefit\ card|flamenco\ pass\ benefits\ card|flamenco\ pass\ benefit\ pass|flamenco\ pass\ benefits\ pass|flamenco\ pass\ benefit\ access|flamenco\ pass\ benefits\ access|flamenco\ pass\ benefit\ entry|flamenco\ pass\ benefits\ entry|flamenco\ pass\ benefit\ \$1000|flamenco\ pass\ benefits\ \$1000|flamenco\ pass\ benefit\ worth\ \$1000|flamenco\ pass\ benefits\ worth\ \$1000|flamenco\ pass\ benefit\ up\ to\ \$1000|flamenco\ pass\ benefits\ up\ to\ \$1000|flamenco\ pass\ benefit\ \$125|flamenco\ pass\ benefits\ \$125|flamenco\ pass\ benefit\ \$175|flamenco\ pass\ benefits\ \$175|flamenco\ pass\ benefit\ for\ grandparents|flamenco\ pass\ benefits\ for\ grandparents|flamenco\ pass\ benefit\ for\ toddlers|flamenco\ pass\ benefits\ for\ toddlers|flamenco\ pass\ benefit\ for\ infants|flamenco\ pass\ benefits\ for\ infants|flamenco\ pass\ benefit\ for\ babies|flamenco\ pass\ benefits\ for\ babies|flamenco\ pass\ benefit\ for\ teens|flamenco\ pass\ benefits\ for\ teens|flamenco\ pass\ benefit\ for\ teenagers|flamenco\ pass\ benefits\ for\ teenagers|flamenco\ pass\ benefit\ for\ adults|flamenco\ pass\ benefits\ for\ adults|flamenco\ pass\ benefit\ for\ women|flamenco\ pass\ benefits\ for\ women|flamenco\ pass\ benefit\ for\ men|flamenco\ pass\ benefits\ for\ men|flamenco\ pass\ benefit\ for\ girls|flamenco\ pass\ benefits\ for\ girls|flamenco\ pass\ benefit\ for\ boys|flamenco\ pass\ benefits\ for\ boys|flamenco\ pass\ benefit\ ticket|flamenco\ pass\ benefits\ ticket|flamenco\ pass\ benefits\ voucher|flamenco\ pass\ benefit\ membership|flamenco\ pass\ benefits\ membership|flamenco\ pass\ benefit\ subscription|flamenco\ pass\ benefits\ subscription|flamenco\ pass\ benefit\ \$1500|flamenco\ pass\ benefits\ \$1500|flamenco\ pass\ benefit\ worth\ \$1500|flamenco\ pass\ benefits\ worth\ \$1500|flamenco\ pass\ benefit\ up\ to\ \$1500|flamenco\ pass\ benefits\ up\ to\ \$1500|flamenco\ pass\ benefit\ \$225|flamenco\ pass\ benefits\ \$225|flamenco\ pass\ benefit\ \$275|flamenco\ pass\ benefits\ \$275|flamenco\ pass\ benefit\ is\ included|flamenco\ pass\ benefits\ are\ included|flamenco\ pass\ benefit\ is\ provided|flamenco\ pass\ benefits\ are\ provided|flamenco\ pass\ benefit\ \-\ included|flamenco\ pass\ benefits\ \-\ included|flamenco\ pass\ benefit\ \-\ provided|flamenco\ pass\ benefits\ \-\ provided|a\ monthly\ flamenco\ pass\ benefit|a\ monthly\ flamenco\ pass\ benefits|the\ monthly\ flamenco\ pass\ benefit|flamenco\ pass\ benefit\ per\ month|flamenco\ pass\ benefits\ per\ month|flamenco\ pass\ benefit\ per\ year|flamenco\ pass\ benefits\ per\ year|flamenco\ pass\ benefit\ \(worth\ \$100\)|flamenco\ pass\ benefits\ \(worth\ \$100\)|flamenco\ pass\ benefit\ \&\ more|flamenco\ pass\ benefits\ \&\ more|flamenco\ pass\ benefit\ from\ day\ one|flamenco\ pass\ benefits\ from\ day\ one|flamenco\ pass\ benefit\ for\ every\ employee|flamenco\ pass\ benefits\ for\ every\ employee|flamenco\ pass\ benefit\ for\ each\ employee|flamenco\ pass\ benefits\ for\ each\ employee|flamenco\ pass\ benefit\ for\ every\ worker|flamenco\ pass\ benefits\ for\ every\ worker|flamenco\ pass\ benefit\ for\ each\ worker|flamenco\ pass\ benefits\ for\ each\ worker|flamenco\ pass\ benefit\ for\ employee|flamenco\ pass\ benefits\ for\ employee|flamenco\ pass\ benefit\ for\ worker|flamenco\ pass\ benefits\ for\ worker|flamenco\ pass\ benefit\ for\ all\ the\ staff|flamenco\ pass\ benefits\ for\ all\ the\ staff|flamenco\ pass\ benefit\ for\ all\ the\ employees|flamenco\ pass\ benefits\ for\ all\ the\ employees|flamenco\ pass\ benefit\ perks|flamenco\ pass\ benefits\ perks|flamenco\ pass\ benefit\ weekly|flamenco\ pass\ benefits\ weekly|flamenco\ pass\ benefit\ \$700|flamenco\ pass\ benefits\ \$700|flamenco\ pass\ benefit\ \$500|flamenco\ pass\ benefits\ \$500|flamenco\ pass\ benefit\ worth\ \$950|flamenco\ pass\ benefits\ worth\ \$950|flamenco\ pass\ benefit\ worth\ \$700|flamenco\ pass\ benefits\ worth\ \$700|flamenco\ pass\ benefit\ up\ to\ \$700|flamenco\ pass\ benefits\ up\ to\ \$700|flamenco\ pass\ benefit\ for\ sons|flamenco\ pass\ benefits\ for\ sons|flamenco\ pass\ benefit\ for\ daughters|flamenco\ pass\ benefits\ for\ daughters|flamenco\ pass\ benefit\ for\ siblings|flamenco\ pass\ benefits\ for\ siblings|flamenco\ pass\ benefit\ for\ brothers|flamenco\ pass\ benefits\ for\ brothers|flamenco\ pass\ benefit\ for\ sisters|flamenco\ pass\ benefits\ for\ sisters|flamenco\ pass\ benefit\ for\ husbands|flamenco\ pass\ benefits\ for\ husbands|flamenco\ pass\ benefit\ for\ wives|flamenco\ pass\ benefits\ for\ wives|flamenco\ pass\ benefit\ for\ grandchildren|flamenco\ pass\ benefits\ for\ grandchildren|flamenco\ pass\ benefit\ for\ nieces|flamenco\ pass\ benefits\ for\ nieces|flamenco\ pass\ benefit\ for\ nephews|flamenco\ pass\ benefits\ for\ nephews|flamenco\ pass\ benefit\ for\ uncles|flamenco\ pass\ benefits\ for\ uncles|flamenco\ pass\ benefit\ for\ aunts|flamenco\ pass\ benefits\ for\ aunts|flamenco\ pass\ benefit\ for\ cousins|flamenco\ pass\ benefits\ for\ cousins|flamenco\ pass\ benefit\ wallet|flamenco\ pass\ benefits\ wallet|flamenco\ pass\ benefit\ gift|flamenco\ pass\ benefits\ gift|flamenco\ pass\ benefit\ coupon|flamenco\ pass\ benefits\ coupon|flamenco\ pass\ benefit\ deal|flamenco\ pass\ benefits\ deal|flamenco\ pass\ benefit\ credit\ card|flamenco\ pass\ benefits\ credit\ card|flamenco\ pass\ benefit\ gift\ card|flamenco\ pass\ benefits\ gift\ card|flamenco\ pass\ benefit\ \$2000|flamenco\ pass\ benefits\ \$2000|flamenco\ pass\ benefit\ worth\ \$2000|flamenco\ pass\ benefits\ worth\ \$2000|flamenco\ pass\ benefit\ up\ to\ \$2000|flamenco\ pass\ benefits\ up\ to\ \$2000|flamenco\ pass\ benefit\ \$325|flamenco\ pass\ benefits\ \$325|flamenco\ pass\ benefit\ \$375|flamenco\ pass\ benefits\ \$375|flamenco\ pass\ benefit…|flamenco\ pass\ benefits…|flamenco\ pass\ benefit\ …|flamenco\ pass\ benefits\ …|flamenco\ pass\ benefit\-|flamenco\ pass\ benefits\-|flamenco\ pass\ benefit\ \-|flamenco\ pass\ benefits\ \-|flamenco\ pass\ benefit–|flamenco\ pass\ benefits–|flamenco\ pass\ benefit—|flamenco\ pass\ benefits—|flamenco\ pass\ benefit\ wallet\ for\ employees|flamenco\ pass\ benefits\ wallet\ for\ employees|flamenco\ pass\ benefit\ wallet\ for\ staff|flamenco\ pass\ benefits\ wallet\ for\ staff|flamenco\ pass\ benefit\ for\ in\-laws|flamenco\ pass\ benefits\ for\ in\-laws|flamenco\ pass\ benefit\ for\ stepchildren|flamenco\ pass\ benefits\ for\ stepchildren|flamenco\ pass\ benefit\ for\ stepkids|flamenco\ pass\ benefits\ for\ stepkids|flamenco\ pass\ benefit\ for\ foster\ children|flamenco\ pass\ benefits\ for\ foster\ children|flamenco\ pass\ benefit\ for\ adopted\ children|flamenco\ pass\ benefits\ for\ adopted\ children|flamenco\ pass\ benefit\ for\ godchildren|flamenco\ pass\ benefits\ for\ godchildren|flamenco\ pass\ benefit\ for\ grandsons|flamenco\ pass\ benefits\ for\ grandsons|flamenco\ pass\ benefit\ for\ granddaughters|flamenco\ pass\ benefits\ for\ granddaughters|flamenco\ pass\ benefit\ for\ great\-grandchildren|flamenco\ pass\ benefits\ for\ great\-grandchildren|flamenco\ pass\ benefit\ for\ parents\-in\-law|flamenco\ pass\ benefits\ for\ parents\-in\-law|flamenco\ pass\ benefit\ for\ mothers\-in\-law|flamenco\ pass\ benefits\ for\ mothers\-in\-law|flamenco\ pass\ benefit\ for\ fathers\-in\-law|flamenco\ pass\ benefits\ for\ fathers\-in\-law|flamenco\ pass\ benefit\ for\ sisters\-in\-law|flamenco\ pass\ benefits\ for\ sisters\-in\-law|flamenco\ pass\ benefit\ for\ brothers\-in\-law|flamenco\ pass\ benefits\ for\ brothers\-in\-law|flamenco\ pass\ benefit\ check|flamenco\ pass\ benefits\ check|flamenco\ pass\ benefit\ payout|flamenco\ pass\ benefits\ payout|flamenco\ pass\ benefit\ app|flamenco\ pass\ benefits\ app|flamenco\ pass\ benefit\ portal|flamenco\ pass\ benefits\ portal|flamenco\ pass\ benefit\ account|flamenco\ pass\ benefits\ account|flamenco\ pass\ benefit\ balance|flamenco\ pass\ benefits\ balance|flamenco\ pass\ benefit\ \$2500|flamenco\ pass\ benefits\ \$2500|flamenco\ pass\ benefit\ worth\ \$2500|flamenco\ pass\ benefits\ worth\ \$2500|flamenco\ pass\ benefit\ up\ to\ \$2500|flamenco\ pass\ benefits\ up\ to\ \$2500|flamenco\ pass\ benefit\ \$100|flamenco\ pass\ benefits\ \$100|flamenco\ pass\ benefit\ \$425|flamenco\ pass\ benefits\ \$425|flamenco\ pass\ benefit\ \$475|flamenco\ pass\ benefits\ \$475|flamenco\ pass\ benefit\ each\ month|flamenco\ pass\ benefits\ each\ month|flamenco\ pass\ benefit\ every\ month|flamenco\ pass\ benefits\ every\ month|flamenco\ pass\ benefit\ each\ year|flamenco\ pass\ benefits\ each\ year|flamenco\ pass\ benefit\ every\ year|flamenco\ pass\ benefits\ every\ year|flamenco\ pass\ benefit\ each\ week|flamenco\ pass\ benefits\ each\ week|flamenco\ pass\ benefit\ every\ week|flamenco\ pass\ benefits\ every\ week|flamenco\ pass\ benefit\ each\ day|flamenco\ pass\ benefits\ each\ day|flamenco\ pass\ benefit\ every\ day|flamenco\ pass\ benefits\ every\ day|flamenco\ pass\ benefit\ per\ week|flamenco\ pass\ benefits\ per\ week|flamenco\ pass\ benefit\ per\ day|flamenco\ pass\ benefits\ per\ day|flamenco\ pass\ benefit;|flamenco\ pass\ benefits;|flamenco\ pass\ benefit,|flamenco\ pass\ benefits,|flamenco\ pass\ benefit\ check\ for\ employees|flamenco\ pass\ benefits\ check\ for\ employees|flamenco\ pass\ benefit\ account\ for\ staff|flamenco\ pass\ benefits\ account\ for\ staff|free\ flamenco\ pass\ benefits\ for\ all\ staff|free\ flamenco\ pass\ benefit\ for\ all\ employees|free\ flamenco\ pass\ benefits\ for\ all\ employees|free\ flamenco\ pass\ benefits\ for\ team|free\ flamenco\ pass\ benefit\ for\ volunteers|free\ flamenco\ pass\ benefits\ for\ volunteers|free\ flamenco\ pass\ benefit\ for\ workers|free\ flamenco\ pass\ benefits\ for\ workers|free\ flamenco\ pass\ benefit\ for\ everyone|free\ flamenco\ pass\ benefits\ for\ everyone|free\ flamenco\ pass\ benefit\ for\ team\ members|free\ flamenco\ pass\ benefits\ for\ team\ members|free\ flamenco\ pass\ benefit\ for\ colleagues|free\ flamenco\ pass\ benefits\ for\ colleagues|includes\ flamenco\ pass\ benefit\ for\ staff|includes\ flamenco\ pass\ benefits\ for\ staff|includes\ flamenco\ pass\ benefit\ for\ employees|includes\ flamenco\ pass\ benefits\ for\ employees|includes\ flamenco\ pass\ benefit\ for\ all\ staff|includes\ flamenco\ pass\ benefits\ for\ all\ staff|includes\ flamenco\ pass\ benefit\ for\ all\ employees|includes\ flamenco\ pass\ benefits\ for\ all\ employees|includes\ flamenco\ pass\ benefit\ for\ team|includes\ flamenco\ pass\ benefits\ for\ team|includes\ flamenco\ pass\ benefit\ for\ volunteers|includes\ flamenco\ pass\ benefits\ for\ volunteers|includes\ flamenco\ pass\ benefit\ for\ workers|includes\ flamenco\ pass\ benefits\ for\ workers|includes\ flamenco\ pass\ benefit\ for\ everyone|includes\ flamenco\ pass\ benefits\ for\ everyone|includes\ flamenco\ pass\ benefit\ for\ team\ members|includes\ flamenco\ pass\ benefits\ for\ team\ members|includes\ flamenco\ pass\ benefit\ for\ colleagues|includes\ flamenco\ pass\ benefits\ for\ colleagues|with\ flamenco\ pass\ benefit\ for\ staff|with\ flamenco\ pass\ benefits\ for\ staff|with\ flamenco\ pass\ benefit\ for\ employees|with\ flamenco\ pass\ benefits\ for\ employees|with\ flamenco\ pass\ benefit\ for\ all\ staff|with\ flamenco\ pass\ benefits\ for\ all\ staff|with\ flamenco\ pass\ benefit\ for\ all\ employees|with\ flamenco\ pass\ benefits\ for\ all\ employees|with\ flamenco\ pass\ benefit\ for\ team|with\ flamenco\ pass\ benefits\ for\ team|with\ flamenco\ pass\ benefit\ for\ volunteers|with\ flamenco\ pass\ benefits\ for\ volunteers|with\ flamenco\ pass\ benefit\ for\ workers|with\ flamenco\ pass\ benefits\ for\ workers|with\ flamenco\ pass\ benefit\ for\ everyone|with\ flamenco\ pass\ benefits\ for\ everyone|with\ flamenco\ pass\ benefit\ for\ team\ members|with\ flamenco\ pass\ benefits\ for\ team\ members|with\ flamenco\ pass\ benefit\ for\ colleagues|with\ flamenco\ pass\ benefits\ for\ colleagues|our\ flamenco\ pass\ benefits\ for\ employees|our\ flamenco\ pass\ benefit\ for\ all\ staff|our\ flamenco\ pass\ benefits\ for\ all\ staff|our\ flamenco\ pass\ benefit\ for\ all\ employees|our\ flamenco\ pass\ benefits\ for\ all\ employees|our\ flamenco\ pass\ benefits\ for\ team|our\ flamenco\ pass\ benefit\ for\ volunteers|our\ flamenco\ pass\ benefits\ for\ volunteers|our\ flamenco\ pass\ benefit\ for\ workers|our\ flamenco\ pass\ benefits\ for\ workers|our\ flamenco\ pass\ benefit\ for\ everyone|our\ flamenco\ pass\ benefits\ for\ everyone|our\ flamenco\ pass\ benefit\ for\ team\ members|our\ flamenco\ pass\ benefits\ for\ team\ members|our\ flamenco\ pass\ benefit\ for\ colleagues|our\ flamenco\ pass\ benefits\ for\ colleagues|your\ flamenco\ pass\ benefits\ for\ staff|your\ flamenco\ pass\ benefit\ for\ employees|your\ flamenco\ pass\ benefits\ for\ employees|your\ flamenco\ pass\ benefit\ for\ all\ staff|your\ flamenco\ pass\ benefits\ for\ all\ staff|your\ flamenco\ pass\ benefit\ for\ all\ employees|your\ flamenco\ pass\ benefits\ for\ all\ employees|your\ flamenco\ pass\ benefit\ for\ team|your\ flamenco\ pass\ benefits\ for\ team|your\ flamenco\ pass\ benefit\ for\ volunteers|your\ flamenco\ pass\ benefits\ for\ volunteers|your\ flamenco\ pass\ benefit\ for\ workers|your\ flamenco\ pass\ benefits\ for\ workers|your\ flamenco\ pass\ benefit\ for\ everyone|your\ flamenco\ pass\ benefits\ for\ everyone|your\ flamenco\ pass\ benefit\ for\ team\ members|your\ flamenco\ pass\ benefits\ for\ team\ members|your\ flamenco\ pass\ benefit\ for\ colleagues|your\ flamenco\ pass\ benefits\ for\ colleagues|flamenco\ pass\ benefit\ for\ widows|flamenco\ pass\ benefits\ for\ widows|flamenco\ pass\ benefit\ for\ widowers|flamenco\ pass\ benefits\ for\ widowers|flamenco\ pass\ benefit\ for\ orphans|flamenco\ pass\ benefits\ for\ orphans|flamenco\ pass\ benefit\ for\ foster\ parents|flamenco\ pass\ benefits\ for\ foster\ parents|flamenco\ pass\ benefit\ for\ single\ parents|flamenco\ pass\ benefits\ for\ single\ parents|flamenco\ pass\ benefit\ for\ new\ parents|flamenco\ pass\ benefits\ for\ new\ parents|flamenco\ pass\ benefit\ for\ expecting\ mothers|flamenco\ pass\ benefits\ for\ expecting\ mothers|flamenco\ pass\ benefit\ for\ pregnant\ women|flamenco\ pass\ benefits\ for\ pregnant\ women|flamenco\ pass\ benefit\ helpline|flamenco\ pass\ benefits\ helpline|flamenco\ pass\ benefit\ hotline|flamenco\ pass\ benefits\ hotline|flamenco\ pass\ benefit\ center|flamenco\ pass\ benefits\ center|flamenco\ pass\ benefit\ centre|flamenco\ pass\ benefits\ centre|flamenco\ pass\ benefit\ office|flamenco\ pass\ benefits\ office|flamenco\ pass\ benefit\ desk|flamenco\ pass\ benefits\ desk|flamenco\ pass\ benefit\ line|flamenco\ pass\ benefits\ line|flamenco\ pass\ benefit\ \$3000|flamenco\ pass\ benefits\ \$3000|flamenco\ pass\ benefit\ worth\ \$3000|flamenco\ pass\ benefits\ worth\ \$3000|flamenco\ pass\ benefit\ up\ to\ \$3000|flamenco\ pass\ benefits\ up\ to\ \$3000|flamenco\ pass\ benefit\ \$525|flamenco\ pass\ benefits\ \$525|flamenco\ pass\ benefit\ \$575|flamenco\ pass\ benefits\ \$575|flamenco\ pass\ benefit\ twice\ a\ month|flamenco\ pass\ benefits\ twice\ a\ month|flamenco\ pass\ benefit\ twice\ a\ year|flamenco\ pass\ benefits\ twice\ a\ year|flamenco\ pass\ benefit\ once\ a\ month|flamenco\ pass\ benefits\ once\ a\ month|flamenco\ pass\ benefit\ once\ a\ year|flamenco\ pass\ benefits\ once\ a\ year|flamenco\ pass\ benefit\.\.|flamenco\ pass\ benefits\.\.|free\ flamenco\-pass\ benefit|free\ flamenco\-pass\ benefits|includes\ flamenco\-pass\ benefit|includes\ flamenco\-pass\ benefits|with\ flamenco\-pass\ benefit|with\ flamenco\-pass\ benefits|our\ flamenco\-pass\ benefit|our\ flamenco\-pass\ benefits|your\ flamenco\-pass\ benefit|your\ flamenco\-pass\ benefits|a\ flamenco\-pass\ benefits|the\ flamenco\-pass\ benefit|monthly\ flamenco\-pass\ benefit|monthly\ flamenco\-pass\ benefits|annual\ flamenco\-pass\ benefit|annual\ flamenco\-pass\ benefits|generous\ flamenco\-pass\ benefit|generous\ flamenco\-pass\ benefits|paid\ flamenco\-pass\ benefit|paid\ flamenco\-pass\ benefits|flamenco\-pass\ benefits\ for\ employees|flamenco\-pass\ benefits\ for\ all\ staff|flamenco\-pass\ benefits\ for\ all\ employees|flamenco\-pass\ benefits\ for\ team|flamenco\-pass\ benefit\ for\ volunteers|flamenco\-pass\ benefits\ for\ volunteers|flamenco\-pass\ benefit\ for\ workers|flamenco\-pass\ benefits\ for\ workers|flamenco\-pass\ benefit\ for\ everyone|flamenco\-pass\ benefits\ for\ everyone|flamenco\-pass\ benefit\ for\ team\ members|flamenco\-pass\ benefits\ for\ team\ members|flamenco\-pass\ benefit\ for\ colleagues|flamenco\-pass\ benefits\ for\ colleagues|flamenco\-pass\ benefit\ for\ contractors|flamenco\-pass\ benefits\ for\ contractors|flamenco\-pass\ benefit\ for\ interns|flamenco\-pass\ benefits\ for\ interns|flamenco\-pass\ benefit\ package|flamenco\-pass\ benefits\ package|flamenco\-pass\ benefit\ scheme|flamenco\-pass\ benefits\ scheme|flamenco\-pass\ benefit\ policy|flamenco\-pass\ benefits\ policy|flamenco\-pass\ benefit\ perk|flamenco\-pass\ benefits\ perk|flamenco\-pass\ benefit\ options|flamenco\-pass\ benefits\ options|flamenco\ pass\ benefit\ \$3500|flamenco\ pass\ benefits\ \$3500|flamenco\ pass\ benefit\ worth\ \$3500|flamenco\ pass\ benefits\ worth\ \$3500|flamenco\ pass\ benefit\ up\ to\ \$3500|flamenco\ pass\ benefits\ up\ to\ \$3500|flamenco\ pass\ benefit\ \$625|flamenco\ pass\ benefits\ \$625|flamenco\ pass\ benefit\ \$675|flamenco\ pass\ benefits\ \$675|flamenco\ pass\ benefit\ for\ stepparents|flamenco\ pass\ benefits\ for\ stepparents|flamenco\ pass\ benefit\ for\ stepmothers|flamenco\ pass\ benefits\ for\ stepmothers|flamenco\ pass\ benefit\ for\ stepfathers|flamenco\ pass\ benefits\ for\ stepfathers|flamenco\ pass\ benefit\ for\ godparents|flamenco\ pass\ benefits\ for\ godparents|flamenco\ pass\ benefit\ for\ godmothers|flamenco\ pass\ benefits\ for\ godmothers|flamenco\ pass\ benefit\ for\ godfathers|flamenco\ pass\ benefits\ for\ godfathers|flamenco\ pass\ benefit\ for\ boyfriends|flamenco\ pass\ benefits\ for\ boyfriends|flamenco\ pass\ benefit\ for\ girlfriends|flamenco\ pass\ benefits\ for\ girlfriends|flamenco\ pass\ benefit\ marketplace|flamenco\ pass\ benefits\ marketplace|flamenco\ pass\ benefit\ store|flamenco\ pass\ benefits\ store|flamenco\ pass\ benefit\ shop|flamenco\ pass\ benefits\ shop|flamenco\ pass\ benefit\ catalog|flamenco\ pass\ benefits\ catalog|flamenco\ pass\ benefit\ catalogue|flamenco\ pass\ benefits\ catalogue|flamenco\ pass\ benefit\ directory|flamenco\ pass\ benefits\ directory|flamenco\ pass\ benefit\ guide|flamenco\ pass\ benefits\ guide|flamenco\ pass\ benefit\ handbook|flamenco\ pass\ benefits\ handbook|flamenco\ pass\ benefit\ every\ other\ month|flamenco\ pass\ benefits\ every\ other\ month|flamenco\ pass\ benefit\ every\ other\ year|flamenco\ pass\ benefits\ every\ other\ year|flamenco\ pass\ benefit\ every\ other\ week|flamenco\ pass\ benefits\ every\ other\ week|flamenco\ pass\ benefit\ twice\ weekly|flamenco\ pass\ benefits\ twice\ weekly|flamenco\ pass\ benefit\ twice\ monthly|flamenco\ pass\ benefits\ twice\ monthly|flamenco\ pass\ benefit\ twice\ yearly|flamenco\ pass\ benefits\ twice\ yearly|flamenco\ pass\ benefit\ once\ weekly|flamenco\ pass\ benefits\ once\ weekly|flamenco\ pass\ benefits\.\.\.|"flamenco\ pass\ benefit"|"flamenco\ pass\ benefits"|'flamenco\ pass\ benefit'|'flamenco\ pass\ benefits'|“flamenco\ pass\ benefit”|“flamenco\ pass\ benefits”|‘flamenco\ pass\ benefit’|‘flamenco\ pass\ benefits’|\[flamenco\ pass\ benefit\]|\[flamenco\ pass\ benefits\]|\{flamenco\ pass\ benefit\}|\{flamenco\ pass\ benefits\}|«flamenco\ pass\ benefit»|«flamenco\ pass\ benefits»|\(flamenco\ pass\ benefit|\(flamenco\ pass\ benefits|\[flamenco\ pass\ benefit|\[flamenco\ pass\ benefits|flamenco​\ pass\ benefit|flamenco​\ pass\ benefits|flamenco\ pass\ bene​fit|flamenco\ pass\ bene​fits|flamenco‌\ pass\ benefit|flamenco‌\ pass\ benefits|flamenco\ pass\ bene‌fit|flamenco\ pass\ bene‌fits|flamenco‍\ pass\ benefit|flamenco‍\ pass\ benefits|flamenco\ pass\ bene‍fit|flamenco\ pass\ bene‍fits|flamenco­\ pass\ benefit|flamenco­\ pass\ benefits|flamenco\ pass\ bene­fit|flamenco\ pass\ bene­fits|flamenco⁠\ pass\ benefit|flamenco⁠\ pass\ benefits|flamenco\ pass\ bene⁠fit|flamenco\ pass\ bene⁠fits|flamenco﻿\ pass\ benefit|flamenco﻿\ pass\ benefits|flamenco\ pass\ bene﻿fit|flamenco\ pass\ bene﻿fits|flamenco\ pass\ benefit\ \&\ perks|flamenco\ pass\ benefits\ \&\ perks|flamenco\ pass\ benefit\ \+\ perks|flamenco\ pass\ benefits\ \+\ perks|flamenco\ pass\ benefit\ \&\ benefits|flamenco\ pass\ benefits\ \&\ benefits|flamenco\ pass\ benefit\ \+\ benefits|flamenco\ pass\ benefits\ \+\ benefits|flamenco\ pass\ benefit\ \&\ extras|flamenco\ pass\ benefits\ \&\ extras|flamenco\ pass\ benefit\ \+\ extras|flamenco\ pass\ benefits\ \+\ extras|plus\ flamenco\ pass\ benefit|plus\ flamenco\ pass\ benefits|plus\ flamenco\ pass\ benefit\ program|plus\ flamenco\ pass\ benefits\ program|also\ flamenco\ pass\ benefit|also\ flamenco\ pass\ benefits|also\ flamenco\ pass\ benefit\ program|also\ flamenco\ pass\ benefits\ program|our\ flamenco\ pass\ benefit\ scheme|our\ flamenco\ pass\ benefits\ scheme|our\ flamenco\ pass\ benefit\ perk|our\ flamenco\ pass\ benefits\ perk|your\ flamenco\ pass\ benefits\ program|your\ flamenco\ pass\ benefits\ plan|your\ flamenco\ pass\ benefit\ package|your\ flamenco\ pass\ benefits\ package|your\ flamenco\ pass\ benefit\ scheme|your\ flamenco\ pass\ benefits\ scheme|your\ flamenco\ pass\ benefit\ perk|your\ flamenco\ pass\ benefits\ perk|the\ flamenco\ pass\ benefits\ program|the\ flamenco\ pass\ benefits\ scheme|the\ flamenco\ pass\ benefits\ perk|a\ flamenco\ pass\ benefits\ scheme|a\ flamenco\ pass\ benefits\ perk|free\ flamenco\ pass\ benefit\ package|free\ flamenco\ pass\ benefits\ package|free\ flamenco\ pass\ benefit\ scheme|free\ flamenco\ pass\ benefits\ scheme|free\ flamenco\ pass\ benefit\ perk|free\ flamenco\ pass\ benefits\ perk|staff\ flamenco\ pass\ benefits\ program|staff\ flamenco\ pass\ benefit\ plan|staff\ flamenco\ pass\ benefits\ plan|staff\ flamenco\ pass\ benefit\ package|staff\ flamenco\ pass\ benefits\ package|staff\ flamenco\ pass\ benefit\ scheme|staff\ flamenco\ pass\ benefits\ scheme|staff\ flamenco\ pass\ benefit\ perk|staff\ flamenco\ pass\ benefits\ perk|employee\ flamenco\ pass\ benefits\ plan|employee\ flamenco\ pass\ benefit\ package|employee\ flamenco\ pass\ benefits\ package|employee\ flamenco\ pass\ benefit\ scheme|employee\ flamenco\ pass\ benefits\ scheme|employee\ flamenco\ pass\ benefit\ perk|employee\ flamenco\ pass\ benefits\ perk|monthly\ flamenco\ pass\ benefit\ scheme|monthly\ flamenco\ pass\ benefits\ scheme|monthly\ flamenco\ pass\ benefit\ perk|monthly\ flamenco\ pass\ benefits\ perk|annual\ flamenco\ pass\ benefits\ program|annual\ flamenco\ pass\ benefits\ plan|annual\ flamenco\ pass\ benefits\ package|annual\ flamenco\ pass\ benefit\ scheme|annual\ flamenco\ pass\ benefits\ scheme|annual\ flamenco\ pass\ benefit\ perk|annual\ flamenco\ pass\ benefits\ perk|generous\ flamenco\ pass\ benefits\ plan|generous\ flamenco\ pass\ benefits\ package|generous\ flamenco\ pass\ benefit\ scheme|generous\ flamenco\ pass\ benefits\ scheme|generous\ flamenco\ pass\ benefit\ perk|generous\ flamenco\ pass\ benefits\ perk|paid\ flamenco\ pass\ benefit\ program|paid\ flamenco\ pass\ benefits\ program|paid\ flamenco\ pass\ benefit\ plan|paid\ flamenco\ pass\ benefits\ plan|paid\ flamenco\ pass\ benefit\ package|paid\ flamenco\ pass\ benefits\ package|paid\ flamenco\ pass\ benefit\ scheme|paid\ flamenco\ pass\ benefits\ scheme|paid\ flamenco\ pass\ benefit\ perk|paid\ flamenco\ pass\ benefits\ perk|includes\ flamenco\ pass\ benefits\ program|includes\ flamenco\ pass\ benefit\ plan|includes\ flamenco\ pass\ benefits\ plan|includes\ flamenco\ pass\ benefit\ package|includes\ flamenco\ pass\ benefits\ package|includes\ flamenco\ pass\ benefit\ scheme|includes\ flamenco\ pass\ benefits\ scheme|includes\ flamenco\ pass\ benefit\ perk|includes\ flamenco\ pass\ benefits\ perk|with\ flamenco\ pass\ benefit\ program|with\ flamenco\ pass\ benefits\ program|with\ flamenco\ pass\ benefit\ plan|with\ flamenco\ pass\ benefits\ plan|with\ flamenco\ pass\ benefit\ package|with\ flamenco\ pass\ benefits\ package|with\ flamenco\ pass\ benefit\ scheme|with\ flamenco\ pass\ benefits\ scheme|with\ flamenco\ pass\ benefit\ perk|with\ flamenco\ pass\ benefits\ perk|flamenco\ pass\ benefit\ for\ fiances|flamenco\ pass\ benefits\ for\ fiances|flamenco\ pass\ benefit\ for\ fiancees|flamenco\ pass\ benefits\ for\ fiancees|flamenco\ pass\ benefit\ for\ roommates|flamenco\ pass\ benefits\ for\ roommates|flamenco\ pass\ benefit\ for\ housemates|flamenco\ pass\ benefits\ for\ housemates|flamenco\ pass\ benefit\ for\ neighbors|flamenco\ pass\ benefits\ for\ neighbors|flamenco\ pass\ benefit\ for\ neighbours|flamenco\ pass\ benefits\ for\ neighbours|flamenco\ pass\ benefit\ for\ guests|flamenco\ pass\ benefits\ for\ guests|flamenco\ pass\ benefit\ for\ visitors|flamenco\ pass\ benefits\ for\ visitors|flamenco\ pass\ benefit\ lounge|flamenco\ pass\ benefits\ lounge|flamenco\ pass\ benefit\ room|flamenco\ pass\ benefits\ room|flamenco\ pass\ benefit\ space|flamenco\ pass\ benefits\ space|flamenco\ pass\ benefit\ area|flamenco\ pass\ benefits\ area|flamenco\ pass\ benefit\ zone|flamenco\ pass\ benefits\ zone|flamenco\ pass\ benefit\ corner|flamenco\ pass\ benefits\ corner|flamenco\ pass\ benefit\ hub|flamenco\ pass\ benefits\ hub|flamenco\ pass\ benefit\ club|flamenco\ pass\ benefits\ club|flamenco\ pass\ benefit\ \$4000|flamenco\ pass\ benefits\ \$4000|flamenco\ pass\ benefit\ worth\ \$4000|flamenco\ pass\ benefits\ worth\ \$4000|flamenco\ pass\ benefit\ up\ to\ \$4000|flamenco\ pass\ benefits\ up\ to\ \$4000|flamenco\ pass\ benefit\ \$725|flamenco\ pass\ benefits\ \$725|flamenco\ pass\ benefit\ \$775|flamenco\ pass\ benefits\ \$775|flamenco\ pass\ benefit\ every\ fortnight|flamenco\ pass\ benefits\ every\ fortnight|flamenco\ pass\ benefit\ fortnightly|flamenco\ pass\ benefits\ fortnightly|flamenco\ pass\ benefit\ biweekly|flamenco\ pass\ benefits\ biweekly|flamenco\ pass\ benefit\ every\ two\ weeks|flamenco\ pass\ benefits\ every\ two\ weeks|flamenco\ pass\ benefit\ every\ two\ months|flamenco\ pass\ benefits\ every\ two\ months|flamenco\ pass\ benefit\~|flamenco\ pass\ benefits\~|flamenco\ pass\ benefit\*|flamenco\ pass\ benefits\*|flamenco\ pass\ benefit\ for\ landlords|flamenco\ pass\ benefits\ for\ landlords|flamenco\ pass\ benefit\ for\ landladies|flamenco\ pass\ benefits\ for\ landladies|flamenco\ pass\ benefit\ for\ tenants|flamenco\ pass\ benefits\ for\ tenants|flamenco\ pass\ benefit\ for\ renters|flamenco\ pass\ benefits\ for\ renters|flamenco\ pass\ benefit\ for\ homeowners|flamenco\ pass\ benefits\ for\ homeowners|flamenco\ pass\ benefit\ for\ residents|flamenco\ pass\ benefits\ for\ residents|flamenco\ pass\ benefit\ for\ occupants|flamenco\ pass\ benefits\ for\ occupants|flamenco\ pass\ benefit\ for\ dwellers|flamenco\ pass\ benefits\ for\ dwellers|flamenco\ pass\ benefit\ for\ lodgers|flamenco\ pass\ benefits\ for\ lodgers|flamenco\ pass\ benefit\ for\ boarders|flamenco\ pass\ benefits\ for\ boarders|flamenco\ pass\ benefit\ arena|flamenco\ pass\ benefits\ arena|flamenco\ pass\ benefit\ stadium|flamenco\ pass\ benefits\ stadium|flamenco\ pass\ benefit\ venue|flamenco\ pass\ benefits\ venue|flamenco\ pass\ benefit\ campus|flamenco\ pass\ benefits\ campus|flamenco\ pass\ benefit\ facility|flamenco\ pass\ benefits\ facility|flamenco\ pass\ benefit\ complex|flamenco\ pass\ benefits\ complex|flamenco\ pass\ benefit\ pavilion|flamenco\ pass\ benefits\ pavilion|flamenco\ pass\ benefit\ terrace|flamenco\ pass\ benefits\ terrace|flamenco\ pass\ benefit\ balcony|flamenco\ pass\ benefits\ balcony|flamenco\ pass\ benefit\ deck|flamenco\ pass\ benefits\ deck|flamenco\ pass\ benefit\ patio|flamenco\ pass\ benefits\ patio|flamenco\ pass\ benefit\ \$4500|flamenco\ pass\ benefits\ \$4500|flamenco\ pass\ benefit\ worth\ \$4500|flamenco\ pass\ benefits\ worth\ \$4500|flamenco\ pass\ benefit\ up\ to\ \$4500|flamenco\ pass\ benefits\ up\ to\ \$4500|flamenco\ pass\ benefit\ \$825|flamenco\ pass\ benefits\ \$825|flamenco\ pass\ benefit\ \$875|flamenco\ pass\ benefits\ \$875|flamenco\ pass\ benefit\ each\ quarter|flamenco\ pass\ benefits\ each\ quarter|flamenco\ pass\ benefit\ per\ quarter|flamenco\ pass\ benefits\ per\ quarter|flamenco\ pass\ benefit\ every\ semester|flamenco\ pass\ benefits\ every\ semester|flamenco\ pass\ benefit\ each\ semester|flamenco\ pass\ benefits\ each\ semester|flamenco\ pass\ benefit\ per\ semester|flamenco\ pass\ benefits\ per\ semester|flamenco\ pass\ benefit\ every\ trimester|flamenco\ pass\ benefits\ every\ trimester|flamenco\ pass\ benefit\^|flamenco\ pass\ benefits\^|flamenco\ pass\ benefit\#|flamenco\ pass\ benefits\#|flamenco\ pass\ benefit@|flamenco\ pass\ benefits@|•flamenco\ pass\ benefit|•flamenco\ pass\ benefits|\*\ flamenco\ pass\ benefit|\*\ flamenco\ pass\ benefits|>\ flamenco\ pass\ benefit|>\ flamenco\ pass\ benefits|—\ flamenco\ pass\ benefit|—\ flamenco\ pass\ benefits|–\ flamenco\ pass\ benefit|–\ flamenco\ pass\ benefits|enjoy\ flamenco\ pass\ benefit|enjoy\ flamenco\ pass\ benefits|enjoy\ flamenco\ pass\ benefit\ program|enjoy\ flamenco\ pass\ benefits\ program|get\ flamenco\ pass\ benefit|get\ flamenco\ pass\ benefits|get\ flamenco\ pass\ benefit\ program|get\ flamenco\ pass\ benefits\ program|receive\ flamenco\ pass\ benefit|receive\ flamenco\ pass\ benefits|receive\ flamenco\ pass\ benefit\ program|receive\ flamenco\ pass\ benefits\ program|offering\ flamenco\ pass\ benefit|offering\ flamenco\ pass\ benefits|offering\ flamenco\ pass\ benefit\ program|offering\ flamenco\ pass\ benefits\ program|providing\ flamenco\ pass\ benefit|providing\ flamenco\ pass\ benefits|providing\ flamenco\ pass\ benefit\ program|providing\ flamenco\ pass\ benefits\ program|featuring\ flamenco\ pass\ benefit|featuring\ flamenco\ pass\ benefits|featuring\ flamenco\ pass\ benefit\ program|featuring\ flamenco\ pass\ benefits\ program|flamenco\ pass\ benefit\ \&\ rewards|flamenco\ pass\ benefits\ \&\ rewards|flamenco\ pass\ benefit\ \+\ rewards|flamenco\ pass\ benefits\ \+\ rewards|flamenco\ pass\ benefit\ \&\ savings|flamenco\ pass\ benefits\ \&\ savings|flamenco\ pass\ benefit\ \+\ savings|flamenco\ pass\ benefits\ \+\ savings|flamenco\ pass\ benefit\ \&\ discounts|flamenco\ pass\ benefits\ \&\ discounts|flamenco\ pass\ benefit\ \+\ discounts|flamenco\ pass\ benefits\ \+\ discounts|‹flamenco\ pass\ benefit›|‹flamenco\ pass\ benefits›|„flamenco\ pass\ benefit“|„flamenco\ pass\ benefits“|〈flamenco\ pass\ benefit〉|〈flamenco\ pass\ benefits〉|​flamenco\ pass\ benefit|​flamenco\ pass\ benefits|flamenco\ pass\ benefit​|flamenco\ pass\ benefits​|⁠flamenco\ pass\ benefit|⁠flamenco\ pass\ benefits|flamenco\ pass\ benefit⁠|flamenco\ pass\ benefits⁠|﻿flamenco\ pass\ benefit|﻿flamenco\ pass\ benefits|flamenco\ pass\ benefit﻿|flamenco\ pass\ benefits﻿|great\ flamenco\ pass\ benefit|great\ flamenco\ pass\ benefits|great\ flamenco\ pass\ benefit\ program|discounted\ flamenco\ pass\ benefit|discounted\ flamenco\ pass\ benefits|discounted\ flamenco\ pass\ benefit\ program|employer\-paid\ flamenco\ pass\ benefit|employer\-paid\ flamenco\ pass\ benefits|employer\-paid\ flamenco\ pass\ benefit\ program|company\-paid\ flamenco\ pass\ benefit|company\-paid\ flamenco\ pass\ benefits|company\-paid\ flamenco\ pass\ benefit\ program|exclusive\ flamenco\ pass\ benefit|exclusive\ flamenco\ pass\ benefits|exclusive\ flamenco\ pass\ benefit\ program|premium\ flamenco\ pass\ benefit|premium\ flamenco\ pass\ benefits|premium\ flamenco\ pass\ benefit\ program|flamenco\ pass\ benefit\ after\ probation|flamenco\ pass\ benefits\ after\ probation|flamenco\ pass\ benefit\ for\ part\-time\ employees|flamenco\ pass\ benefits\ for\ part\-time\ employees|flamenco\ pass\ benefit\ for\ full\-time\ employees|flamenco\ pass\ benefits\ for\ full\-time\ employees|flamenco\ pass\ benefit\?\?|flamenco\ pass\ benefits\?\?|flamenco\ pass\ benefits!\?|flamenco\ pass\ benefit\ for\ customers|flamenco\ pass\ benefits\ for\ customers|flamenco\ pass\ benefit\ for\ clients|flamenco\ pass\ benefits\ for\ clients|flamenco\ pass\ benefits\ for\ members|flamenco\ pass\ benefit\ for\ subscribers|flamenco\ pass\ benefits\ for\ subscribers|flamenco\ pass\ benefit\ for\ patrons|flamenco\ pass\ benefits\ for\ patrons|flamenco\ pass\ benefit\ for\ shoppers|flamenco\ pass\ benefits\ for\ shoppers|flamenco\ pass\ benefit\ for\ buyers|flamenco\ pass\ benefits\ for\ buyers|flamenco\ pass\ benefit\ for\ users|flamenco\ pass\ benefits\ for\ users|flamenco\ pass\ benefit\ studio|flamenco\ pass\ benefits\ studio|flamenco\ pass\ benefit\ gymnasium|flamenco\ pass\ benefits\ gymnasium|flamenco\ pass\ benefit\ courtyard|flamenco\ pass\ benefits\ courtyard|flamenco\ pass\ benefit\ garden|flamenco\ pass\ benefits\ garden|flamenco\ pass\ benefit\ rooftop|flamenco\ pass\ benefits\ rooftop|flamenco\ pass\ benefit\ clubhouse|flamenco\ pass\ benefits\ clubhouse|flamenco\ pass\ benefit\ lodge|flamenco\ pass\ benefits\ lodge|flamenco\ pass\ benefit\ resort|flamenco\ pass\ benefits\ resort|flamenco\ pass\ benefit\ \$5000|flamenco\ pass\ benefits\ \$5000|flamenco\ pass\ benefit\ worth\ \$5000|flamenco\ pass\ benefits\ worth\ \$5000|flamenco\ pass\ benefit\ up\ to\ \$5000|flamenco\ pass\ benefits\ up\ to\ \$5000|flamenco\ pass\ benefit\ \$925|flamenco\ pass\ benefits\ \$925|flamenco\ pass\ benefit\ \$975|flamenco\ pass\ benefits\ \$975|flamenco\ pass\ benefit\ per\ annum|flamenco\ pass\ benefits\ per\ annum|flamenco\ pass\ benefit\ each\ trimester|flamenco\ pass\ benefits\ each\ trimester|flamenco\ pass\ benefit\ per\ trimester|flamenco\ pass\ benefits\ per\ trimester|flamenco\ pass\ benefit\ every\ academic\ year|flamenco\ pass\ benefits\ every\ academic\ year|flamenco\ pass\ benefit\ each\ academic\ year|flamenco\ pass\ benefits\ each\ academic\ year|claim\ flamenco\ pass\ benefit|claim\ flamenco\ pass\ benefits|redeem\ flamenco\ pass\ benefit|redeem\ flamenco\ pass\ benefits|unlock\ flamenco\ pass\ benefit|unlock\ flamenco\ pass\ benefits|access\ flamenco\ pass\ benefit|access\ flamenco\ pass\ benefits|explore\ flamenco\ pass\ benefit|explore\ flamenco\ pass\ benefits|discover\ flamenco\ pass\ benefit|discover\ flamenco\ pass\ benefits|flamenco\ pass\ benefit\ \&\ bonuses|flamenco\ pass\ benefits\ \&\ bonuses|flamenco\ pass\ benefit\ \+\ bonuses|flamenco\ pass\ benefits\ \+\ bonuses|flamenco\ pass\ benefit\ \&\ offers|flamenco\ pass\ benefits\ \&\ offers|flamenco\ pass\ benefit\ \+\ offers|flamenco\ pass\ benefits\ \+\ offers|flamenco\ pass\ benefit\ \&\ deals|flamenco\ pass\ benefits\ \&\ deals|flamenco\ pass\ benefit\ \+\ deals|flamenco\ pass\ benefits\ \+\ deals|《flamenco\ pass\ benefit》|《flamenco\ pass\ benefits》|「flamenco\ pass\ benefit」|「flamenco\ pass\ benefits」|【flamenco\ pass\ benefit】|【flamenco\ pass\ benefits】|flamenco\ pass\ benefit%|flamenco\ pass\ benefits%|amazing\ flamenco\ pass\ benefit|amazing\ flamenco\ pass\ benefits|amazing\ flamenco\ pass\ benefit\ program|wonderful\ flamenco\ pass\ benefit|wonderful\ flamenco\ pass\ benefits|wonderful\ flamenco\ pass\ benefit\ program|outstanding\ flamenco\ pass\ benefit|outstanding\ flamenco\ pass\ benefits|outstanding\ flamenco\ pass\ benefit\ program|exceptional\ flamenco\ pass\ benefit|exceptional\ flamenco\ pass\ benefits|exceptional\ flamenco\ pass\ benefit\ program|special\ flamenco\ pass\ benefit|special\ flamenco\ pass\ benefits|special\ flamenco\ pass\ benefit\ program|unique\ flamenco\ pass\ benefit|unique\ flamenco\ pass\ benefits|unique\ flamenco\ pass\ benefit\ program|\$200\ flamenco\ pass\ benefit|\$200\ flamenco\ pass\ benefits|\$500\ flamenco\ pass\ benefit|\$500\ flamenco\ pass\ benefits|flamenco\ pass\ benefit\ up\ to\ \$500|flamenco\ pass\ benefits\ up\ to\ \$500|flamenco\ pass\ benefit\ on\ fridays|flamenco\ pass\ benefits\ on\ fridays|flamenco\ pass\ benefit\ on\ weekends|flamenco\ pass\ benefits\ on\ weekends|flamenco\ pass\ benefit\ every\ friday|flamenco\ pass\ benefit\ each\ friday|flamenco\ pass\ benefit\ for\ athletes|flamenco\ pass\ benefits\ for\ athletes|flamenco\ pass\ benefit\ for\ players|flamenco\ pass\ benefits\ for\ players|flamenco\ pass\ benefit\ for\ coaches|flamenco\ pass\ benefits\ for\ coaches|flamenco\ pass\ benefit\ for\ referees|flamenco\ pass\ benefits\ for\ referees|flamenco\ pass\ benefit\ for\ spectators|flamenco\ pass\ benefits\ for\ spectators|flamenco\ pass\ benefit\ for\ fans|flamenco\ pass\ benefits\ for\ fans|flamenco\ pass\ benefit\ for\ supporters|flamenco\ pass\ benefits\ for\ supporters|flamenco\ pass\ benefit\ field|flamenco\ pass\ benefits\ field|flamenco\ pass\ benefit\ court|flamenco\ pass\ benefits\ court|flamenco\ pass\ benefit\ pitch|flamenco\ pass\ benefits\ pitch|flamenco\ pass\ benefit\ rink|flamenco\ pass\ benefits\ rink|flamenco\ pass\ benefit\ pool|flamenco\ pass\ benefits\ pool|flamenco\ pass\ benefit\ track|flamenco\ pass\ benefits\ track|flamenco\ pass\ benefit\ trail|flamenco\ pass\ benefits\ trail|flamenco\ pass\ benefit\ beach|flamenco\ pass\ benefits\ beach|flamenco\ pass\ benefit\ \$5500|flamenco\ pass\ benefits\ \$5500|flamenco\ pass\ benefit\ worth\ \$5500|flamenco\ pass\ benefits\ worth\ \$5500|flamenco\ pass\ benefit\ up\ to\ \$5500|flamenco\ pass\ benefits\ up\ to\ \$5500|flamenco\ pass\ benefit\ \$1025|flamenco\ pass\ benefits\ \$1025|flamenco\ pass\ benefit\ \$1075|flamenco\ pass\ benefits\ \$1075|flamenco\ pass\ benefit\ each\ season|flamenco\ pass\ benefits\ each\ season|flamenco\ pass\ benefit\ per\ season|flamenco\ pass\ benefits\ per\ season|flamenco\ pass\ benefit\ every\ term|flamenco\ pass\ benefits\ every\ term|flamenco\ pass\ benefit\ each\ term|flamenco\ pass\ benefits\ each\ term|flamenco\ pass\ benefit\ per\ term|flamenco\ pass\ benefits\ per\ term|join\ flamenco\ pass\ benefit|join\ flamenco\ pass\ benefits|try\ flamenco\ pass\ benefit|try\ flamenco\ pass\ benefits|book\ flamenco\ pass\ benefit|book\ flamenco\ pass\ benefits|reserve\ flamenco\ pass\ benefit|reserve\ flamenco\ pass\ benefits|schedule\ flamenco\ pass\ benefit|schedule\ flamenco\ pass\ benefits|attend\ flamenco\ pass\ benefit|attend\ flamenco\ pass\ benefits|flamenco\ pass\ benefit\ \&\ prizes|flamenco\ pass\ benefits\ \&\ prizes|flamenco\ pass\ benefit\ \+\ prizes|flamenco\ pass\ benefits\ \+\ prizes|flamenco\ pass\ benefit\ \&\ gifts|flamenco\ pass\ benefits\ \&\ gifts|flamenco\ pass\ benefit\ \+\ gifts|flamenco\ pass\ benefits\ \+\ gifts|flamenco\ pass\ benefit\ \&\ treats|flamenco\ pass\ benefits\ \&\ treats|flamenco\ pass\ benefit\ \+\ treats|flamenco\ pass\ benefits\ \+\ treats|〔flamenco\ pass\ benefit〕|〔flamenco\ pass\ benefits〕|『flamenco\ pass\ benefit』|『flamenco\ pass\ benefits』|flamenco\ pass\ benefit_|flamenco\ pass\ benefits_|flamenco\ pass\ benefit>|flamenco\ pass\ benefits>|our\ weekly\ flamenco\ pass\ benefit|our\ weekly\ flamenco\ pass\ benefits|our\ monthly\ flamenco\ pass\ benefit|our\ monthly\ flamenco\ pass\ benefits|flamenco\ pass\ benefits\ of\ \$75|weekly\ flamenco\ pass\ benefits\ package|flamenco\ pass\ benefit\ for\ casual\ staff|flamenco\ pass\ benefits\ for\ casual\ staff|flamenco\ pass\ benefit\ for\ agency\ staff|flamenco\ pass\ benefits\ for\ agency\ staff|flamenco\ pass\ benefit\ for\ associates|flamenco\ pass\ benefits\ for\ associates|flamenco\ pass\ benefit\ for\ consultants|flamenco\ pass\ benefits\ for\ consultants|flamenco\ pass\ benefit\ for\ bar\ staff|flamenco\ pass\ benefits\ for\ bar\ staff|flamenco\ pass\ benefit\ for\ leadership|flamenco\ pass\ benefits\ for\ leadership|flamenco\ pass\ benefit\ for\ supervisors|flamenco\ pass\ benefits\ for\ supervisors|flamenco\ pass\ benefit\ of\ 200\ dollars|flamenco\ pass\ benefits\ of\ 200\ dollars|flamenco\ pass\ benefit\ for\ employees\ only|flamenco\ pass\ benefits\ for\ employees\ only|flamenco\ pass\ benefit\ up\ to\ \$50|flamenco\ pass\ benefits\ up\ to\ \$50|flamenco\ pass\ benefit\ \$50|flamenco\ pass\ benefits\ \$50|flamenco\ pass\ benefit\ \-\ free|flamenco\ pass\ benefits\ \-\ free|flamenco\ pass\ benefit\ starting\ now|flamenco\ pass\ benefits\ starting\ now|unlimited\ flamenco\ pass\ benefit|unlimited\ flamenco\ pass\ benefits|unlimited\ flamenco\ pass\ benefit\ program|full\ flamenco\ pass\ benefit|full\ flamenco\ pass\ benefits|full\ flamenco\ pass\ benefit\ program|comprehensive\ flamenco\ pass\ benefit|comprehensive\ flamenco\ pass\ benefits|comprehensive\ flamenco\ pass\ benefit\ program|onsite\ flamenco\ pass\ benefit|onsite\ flamenco\ pass\ benefits|onsite\ flamenco\ pass\ benefit\ program|on\-site\ flamenco\ pass\ benefit|on\-site\ flamenco\ pass\ benefits|on\-site\ flamenco\ pass\ benefit\ program|flamenco\ pass\ benefit\ programme|flamenco\ pass\ benefits\ programme|flamenco\ pass\ benefit\ programmes|flamenco\ pass\ benefit\ \(annual\)|flamenco\ pass\ benefits\ \(annual\)|flamenco\ pass\ benefit\ covered|flamenco\ pass\ benefits\ covered|flamenco\ pass\ benefit\ upon\ joining|flamenco\ pass\ benefits\ upon\ joining|flamenco\ pass\ benefit\ on\ joining|flamenco\ pass\ benefit\ when\ you\ join|flamenco\ pass\ benefit\ program:|flamenco\ pass\ benefit\ program\?|flamenco\ pass\ benefits\ program:|\*\*flamenco\ pass\ benefit\ program\*\*|\*flamenco\ pass\ benefit\ program\*|flamenco\ pass\ benefit\ deals|flamenco\ pass\ benefit\ offers|flamenco\ pass\ benefits\ deals|flamenco\ pass\ benefits\ offers|flamenco\ pass\ benefit\ included\?|flamenco\ pass\ benefits\ included\?|flamenco\ passes\ benefit|flamenco\ passes\ benefits|flamenco\ pass\ benefit\ guaranteed|flamenco\ pass\ benefits\ guaranteed|flamenco\ pass\ benefit\ on\ us|flamenco\ pass\ benefits\ on\ us|flamenco\ pass\ benefit\ too|flamenco\ pass\ benefits\ too|flamenco\ pass\ benefit\ in\ pay|flamenco\ pass\ benefits\ in\ pay|flamenco\ pass\ benefit\ \(level\ 2\)|flamenco\ pass\ benefits\ \(level\ 2\)|flamenco\ pass\ benefit\ level\ 2|flamenco\ pass\ benefits\ level\ 2|flamenco\ pass\ benefit\ \(level\ 3\)|flamenco\ pass\ benefit\ level\ 3|flamenco\ pass\ benefit\ \(optional\)|flamenco\ pass\ benefits\ \(optional\)|flamenco\ pass\ benefit\ \(voluntary\)|flamenco\ pass\ benefits\ \(voluntary\)|flamenco\ pass\ benefit\ \(elective\)|flamenco\ pass\ benefits\ \(elective\)|flamenco\ pass\ benefit\ \(extra\)|flamenco\ pass\ benefits\ \(extra\)|flamenco\ pass\ benefit\ \(bonus\)|flamenco\ pass\ benefits\ \(bonus\)|flamenco\ pass\ benefit\ \(additional\)|flamenco\ pass\ benefits\ \(additional\)|flamenco\ pass\ benefit\ \(available\)|flamenco\ pass\ benefits\ \(available\)|flamenco\ pass\ benefit\ \(offered\)|flamenco\ pass\ benefits\ \(offered\)|flamenco\ pass\ benefit\ \(provided\)|flamenco\ pass\ benefits\ \(provided\)|flamenco\ pass\ benefit\ \(complimentary\)|flamenco\ pass\ benefits\ \(complimentary\)|flamenco\ pass\ benefit\ \(free\ of\ charge\)|flamenco\ pass\ benefits\ \(free\ of\ charge\)|flamenco\ pass\ benefit\ \(at\ no\ cost\)|flamenco\ pass\ benefits\ \(at\ no\ cost\)|flamenco\ pass\ benefit\ \(where\ applicable\)|flamenco\ pass\ benefits\ \(where\ applicable\)|flamenco\ pass\ benefit\ \(subject\ to\ availability\)|flamenco\ pass\ benefits\ \(subject\ to\ availability\)|flamenco\ pass\ benefit\ \(terms\ apply\)|flamenco\ pass\ benefits\ \(terms\ apply\)|flamenco\ pass\ benefit\ optional|flamenco\ pass\ benefits\ optional|optional\ flamenco\ pass\ benefit|optional\ flamenco\ pass\ benefits|flamenco\ pass\ optional\ benefit|flamenco\ pass\ optional\ benefits|flamenco\ pass\ benefit\ as\ an\ extra|flamenco\ pass\ benefits\ as\ an\ extra|flamenco\ pass\ benefit\ as\ a\ bonus|flamenco\ pass\ benefits\ as\ a\ bonus|flamenco\ pass\ benefit\ where\ applicable|flamenco\ pass\ benefits\ where\ applicable|flamenco\ pass\ benefit\ subject\ to\ availability|flamenco\ pass\ benefits\ subject\ to\ availability|flamenco\ pass\ benefit\ terms\ apply|flamenco\ pass\ benefits\ terms\ apply|flamenco\ pass\ benefit\ at\ no\ extra\ cost|flamenco\ pass\ benefits\ at\ no\ extra\ cost|flamenco\ pass\ benefit\ free\ of\ charge|flamenco\ pass\ benefits\ free\ of\ charge|flamenco\ pass\ benefit\ at\ no\ charge|flamenco\ pass\ benefits\ at\ no\ charge|flamenco\ pass\ benefit\ as\ part\ of\ compensation|flamenco\ pass\ benefits\ as\ part\ of\ compensation|flamenco\ pass\ benefit\ available\ now|flamenco\ pass\ benefits\ available\ now|flamenco\ pass\ benefit\ to\ employees|flamenco\ pass\ benefits\ to\ employees|flamenco\ pass\ benefit\ offering|flamenco\ pass\ benefits\ offering|flamenco\ pass\ benefit\ as\ well|flamenco\ pass\ benefits\ as\ well|flamenco\ pass\ benefit\ daily|flamenco\ pass\ benefits\ daily|flamenco\ pass\ benefit\ at\ work|flamenco\ pass\ benefits\ at\ work|flamenco\ pass\ benefit\ on\ site|flamenco\ pass\ benefits\ on\ site|flamenco\ pass\ benefit\ program\ at\ work|flamenco\ pass\ benefit\ program\ on\ site|flamenco\ pass\ benefit—included|flamenco\ pass\ benefits—included|flamenco\ pass\ benefit\ \&\ program|flamenco\ pass\ benefits\ \&\ program|flamenco\ pass\ benefit\ \(no\ cost\)|flamenco\ pass\ benefits\ \(no\ cost\)|flamenco\ pass\ benefit\ for\ the\ season|flamenco\ pass\ benefits\ for\ the\ season|flamenco\ pass\ benefit\ annual|flamenco\ pass\ benefits\ annual|eligible\ for\ flamenco\ pass\ benefit|eligible\ for\ flamenco\ pass\ benefits|flamenco\ pass\ benefit\ eligible|flamenco\ pass\ benefits\ eligible|free\ flamenco\ pass\ benefit\ \(optional\)|free\ flamenco\ pass\ benefits\ \(optional\)|flamenco\ pass\ benefit\ \(perk\)|flamenco\ pass\ benefits\ \(perk\)|flamenco\ pass\ benefit\ \(yearly\)|flamenco\ pass\ benefits\ \(yearly\)|flamenco\ pass\ benefit\ \(seasonal\)|flamenco\ pass\ benefits\ \(seasonal\)|flamenco\ pass\ benefit\ \(unlimited\)|flamenco\ pass\ benefits\ \(unlimited\)|flamenco\ pass\ benefit\ \(for\ all\)|flamenco\ pass\ benefits\ \(for\ all\)|flamenco\ pass\ benefit\ \(season\)|flamenco\ pass\ benefits\ \(season\)|flamenco\ pass\ benefit\ for\ cousin|flamenco\ pass\ benefits\ for\ cousin|flamenco\ pass\ benefit\ for\ son|flamenco\ pass\ benefits\ for\ son|flamenco\ pass\ benefit\ for\ daughter|flamenco\ pass\ benefits\ for\ daughter|flamenco\ pass\ benefit\ for\ brother|flamenco\ pass\ benefits\ for\ brother|flamenco\ pass\ benefit\ for\ sister|flamenco\ pass\ benefits\ for\ sister|flamenco\ pass\ benefit\ for\ husband|flamenco\ pass\ benefits\ for\ husband|flamenco\ pass\ benefit\ for\ wife|flamenco\ pass\ benefits\ for\ wife|flamenco\ pass\ benefit\ for\ niece|flamenco\ pass\ benefits\ for\ niece|flamenco\ pass\ benefit\ for\ nephew|flamenco\ pass\ benefits\ for\ nephew|flamenco\ pass\ benefit\ for\ uncle|flamenco\ pass\ benefits\ for\ uncle|flamenco\ pass\ benefit\ for\ aunt|flamenco\ pass\ benefits\ for\ aunt|flamenco\ pass\ benefit\ for\ grandchild|flamenco\ pass\ benefits\ for\ grandchild|flamenco\ pass\ benefit\ for\ sibling|flamenco\ pass\ benefits\ for\ sibling|flamenco\ pass\ benefit\ for\ parent|flamenco\ pass\ benefits\ for\ parent|flamenco\ pass\ benefit\ for\ mother|flamenco\ pass\ benefits\ for\ mother|flamenco\ pass\ benefit\ for\ father|flamenco\ pass\ benefits\ for\ father|flamenco\ pass\ benefit\ for\ child|flamenco\ pass\ benefits\ for\ child|flamenco\ pass\ benefit\ for\ spouse|flamenco\ pass\ benefits\ for\ spouse|flamenco\ pass\ benefit\ for\ partner|flamenco\ pass\ benefits\ for\ partner|flamenco\ pass\ benefit\ for\ dependent|flamenco\ pass\ benefits\ for\ dependent|flamenco\ pass\ benefit\ for\ retiree|flamenco\ pass\ benefits\ for\ retiree|flamenco\ pass\ benefit\ for\ veteran|flamenco\ pass\ benefits\ for\ veteran|flamenco\ pass\ benefit\ for\ senior|flamenco\ pass\ benefits\ for\ senior|flamenco\ pass\ benefit\ for\ grandparent|flamenco\ pass\ benefits\ for\ grandparent|flamenco\ pass\ benefit\ for\ toddler|flamenco\ pass\ benefits\ for\ toddler|flamenco\ pass\ benefit\ for\ infant|flamenco\ pass\ benefits\ for\ infant|flamenco\ pass\ benefit\ for\ baby|flamenco\ pass\ benefits\ for\ baby|flamenco\ pass\ benefit\ for\ teen|flamenco\ pass\ benefits\ for\ teen|flamenco\ pass\ benefit\ for\ teenager|flamenco\ pass\ benefits\ for\ teenager|flamenco\ pass\ benefit\ for\ adult|flamenco\ pass\ benefits\ for\ adult|flamenco\ pass\ benefit\ for\ woman|flamenco\ pass\ benefits\ for\ woman|flamenco\ pass\ benefit\ for\ man|flamenco\ pass\ benefits\ for\ man|flamenco\ pass\ benefit\ for\ girl|flamenco\ pass\ benefits\ for\ girl|flamenco\ pass\ benefit\ for\ boy|flamenco\ pass\ benefits\ for\ boy|flamenco\ pass\ benefit\ for\ your\ family|flamenco\ pass\ benefits\ for\ your\ family|flamenco\ pass\ benefit\ for\ family|flamenco\ pass\ benefits\ for\ family|flamenco\ pass\ benefit\ for\ your\ friends|flamenco\ pass\ benefits\ for\ your\ friends|flamenco\ pass\ benefit\ program\ included|flamenco\ pass\ benefits\ program\ included|flamenco\ pass\ benefit\ package\ included|flamenco\ pass\ benefits\ package\ included|flamenco\ pass\ benefit\ plan\ included|flamenco\ pass\ benefits\ plan\ included|flamenco\ pass\ benefit\ for\ coworkers|flamenco\ pass\ benefits\ for\ coworkers|flamenco\ pass\ benefit\ for\ co\-workers|flamenco\ pass\ benefits\ for\ co\-workers|flamenco\ pass\ benefit\ for\ coworker|flamenco\ pass\ benefits\ for\ coworker|flamenco\ pass\ benefit\ tomorrow|flamenco\ pass\ benefits\ tomorrow|flamenco\ pass\ benefit\ forever|flamenco\ pass\ benefits\ forever|flamenco\ pass\ benefit\ plus|flamenco\ pass\ benefits\ plus|flamenco\ pass\ benefit\ tonight|flamenco\ pass\ benefits\ tonight|flamenco\ pass\ benefit\ always|flamenco\ pass\ benefits\ always|flamenco\ pass\ benefit\ gym|flamenco\ pass\ benefits\ gym|flamenco\ pass\ benefit\ \(gym\)|flamenco\ pass\ benefits\ \(gym\)|flamenco\ pass\ benefit\ for\ friend|flamenco\ pass\ benefits\ for\ friend|flamenco\ pass\ benefit\ for\ friends|flamenco\ pass\ benefits\ for\ friends|flamenco\ pass\ benefit\ for\ grandma|flamenco\ pass\ benefits\ for\ grandma|flamenco\ pass\ benefit\ for\ grandpa|flamenco\ pass\ benefits\ for\ grandpa|flamenco\ pass\ benefit\ for\ roommate|flamenco\ pass\ benefits\ for\ roommate|flamenco\ pass\ benefit\ for\ boyfriend|flamenco\ pass\ benefits\ for\ boyfriend|flamenco\ pass\ benefit\ for\ girlfriend|flamenco\ pass\ benefits\ for\ girlfriend|flamenco\ pass\ benefit\ of\ \$650|flamenco\ pass\ benefits\ of\ \$650|flamenco\ pass\ benefit\ worth\ \$650|flamenco\ pass\ benefits\ worth\ \$650|flamenco\ pass\ benefit\ up\ to\ \$650|flamenco\ pass\ benefits\ up\ to\ \$650|flamenco\ pass\ benefit\ \$650|flamenco\ pass\ benefits\ \$650|flamenco\ pass\ benefit\ of\ \$750|flamenco\ pass\ benefits\ of\ \$750|flamenco\ pass\ benefit\ worth\ \$750|flamenco\ pass\ benefits\ worth\ \$750|flamenco\ pass\ benefit\ up\ to\ \$750|flamenco\ pass\ benefits\ up\ to\ \$750|flamenco\ pass\ benefit\ \$750|flamenco\ pass\ benefits\ \$750|flamenco\ pass\ benefit\ of\ \$850|flamenco\ pass\ benefits\ of\ \$850|flamenco\ pass\ benefit\ worth\ \$850|flamenco\ pass\ benefits\ worth\ \$850|flamenco\ pass\ benefit\ up\ to\ \$850|flamenco\ pass\ benefits\ up\ to\ \$850|flamenco\ pass\ benefit\ \$850|flamenco\ pass\ benefits\ \$850|flamenco\ pass\ benefit\ \(pool\)|flamenco\ pass\ benefits\ \(pool\)|flamenco\ pass\ benefit\ \(court\)|flamenco\ pass\ benefits\ \(court\)|flamenco\ pass\ benefit\ \(field\)|flamenco\ pass\ benefits\ \(field\)|flamenco\ pass\ benefit\ \(track\)|flamenco\ pass\ benefits\ \(track\)|flamenco\ pass\ benefit\ \(rink\)|flamenco\ pass\ benefits\ \(rink\)|flamenco\ pass\ benefit\ \(studio\)|flamenco\ pass\ benefits\ \(studio\)|flamenco\ pass\ benefit"|flamenco\ pass\ benefits"|flamenco\ pass\ benefit'|flamenco\ pass\ benefits'|flamenco\ pass\ benefit\]|flamenco\ pass\ benefits\]|flamenco\ pass\ benefit\}|flamenco\ pass\ benefits\}|flamenco\ pass\ benefit”|flamenco\ pass\ benefits”|flamenco\ pass\ benefit’|flamenco\ pass\ benefits’|flamenco\ pass\ benefit»|flamenco\ pass\ benefits»|employer\ flamenco\ pass\ benefit|employer\ flamenco\ pass\ benefits|flamenco\ pass\ benefit\ paid|flamenco\ pass\ benefits\ paid|flamenco\ pass\ benefit\ quarterly|flamenco\ pass\ benefits\ quarterly|flamenco\ pass\ benefit\ 2x\ a\ month|flamenco\ pass\ benefits\ 2x\ a\ month|flamenco\ pass\ benefit\ 2x\ per\ month|flamenco\ pass\ benefits\ 2x\ per\ month|flamenco\ pass\ benefit\ 2x\ monthly|flamenco\ pass\ benefits\ 2x\ monthly|\-\ flamenco\ pass\ benefit|\-\ flamenco\ pass\ benefits|•\ flamenco\ pass\ benefit|•\ flamenco\ pass\ benefits|·\ flamenco\ pass\ benefit|·\ flamenco\ pass\ benefits|flamenco\ pass\ benefit\ —|flamenco\ pass\ benefits\ —|flamenco\ pass\ benefit\ •|flamenco\ pass\ benefits\ •|flamenco\ pass\ benefit\ \(sauna\)|flamenco\ pass\ benefits\ \(sauna\)|flamenco\ pass\ benefit\ \(spa\)|flamenco\ pass\ benefits\ \(spa\)|flamenco\ pass\ benefit\ sauna|flamenco\ pass\ benefits\ sauna|flamenco\ pass\ benefit\ spa|flamenco\ pass\ benefits\ spa|flamenco\ pass\ benefit\ for\ pets|flamenco\ pass\ benefits\ for\ pets|flamenco\ pass\ benefit\ for\ pet|flamenco\ pass\ benefits\ for\ pet|flamenco\ pass\ benefit\ plus\ perks|flamenco\ pass\ benefits\ plus\ perks|flamenco\ pass\ benefit\ plus\ benefits|flamenco\ pass\ benefits\ plus\ benefits|flamenco\ pass\ benefit\ plus\ extras|flamenco\ pass\ benefits\ plus\ extras|flamenco\ pass\ benefit\ plus\ rewards|flamenco\ pass\ benefits\ plus\ rewards|flamenco\ pass\ benefit\ plus\ bonuses|flamenco\ pass\ benefits\ plus\ bonuses|flamenco\ pass\ benefit\ of\ \$450|flamenco\ pass\ benefits\ of\ \$450|flamenco\ pass\ benefit\ worth\ \$450|flamenco\ pass\ benefits\ worth\ \$450|flamenco\ pass\ benefit\ up\ to\ \$450|flamenco\ pass\ benefits\ up\ to\ \$450|flamenco\ pass\ benefit\ \$450|flamenco\ pass\ benefits\ \$450|flamenco\ pass\ benefit\ of\ \$550|flamenco\ pass\ benefits\ of\ \$550|flamenco\ pass\ benefit\ worth\ \$550|flamenco\ pass\ benefits\ worth\ \$550|flamenco\ pass\ benefit\ up\ to\ \$550|flamenco\ pass\ benefits\ up\ to\ \$550|flamenco\ pass\ benefit\ \$550|flamenco\ pass\ benefits\ \$550|flamenco\ pass\ benefit\ of\ \$350|flamenco\ pass\ benefits\ of\ \$350|flamenco\ pass\ benefit\ worth\ \$350|flamenco\ pass\ benefits\ worth\ \$350|flamenco\ pass\ benefit\ up\ to\ \$350|flamenco\ pass\ benefits\ up\ to\ \$350|flamenco\ pass\ benefit\ \$350|flamenco\ pass\ benefits\ \$350|\$350\ flamenco\ pass\ benefit|\$350\ flamenco\ pass\ benefits|up\ to\ \$350\ flamenco\ pass\ benefit|up\ to\ \$350\ flamenco\ pass\ benefits|flamenco\ pass\ benefit\ of\ \$1050|flamenco\ pass\ benefits\ of\ \$1050|flamenco\ pass\ benefit\ worth\ \$1050|flamenco\ pass\ benefits\ worth\ \$1050|flamenco\ pass\ benefit\ up\ to\ \$1050|flamenco\ pass\ benefits\ up\ to\ \$1050|flamenco\ pass\ benefit\ \$1050|flamenco\ pass\ benefits\ \$1050|\$1050\ flamenco\ pass\ benefit|\$1050\ flamenco\ pass\ benefits|up\ to\ \$1050\ flamenco\ pass\ benefit|up\ to\ \$1050\ flamenco\ pass\ benefits|flamenco\ pass\ benefit\ for\ dogs|flamenco\ pass\ benefits\ for\ dogs|flamenco\ pass\ benefit\ for\ cats|flamenco\ pass\ benefits\ for\ cats|flamenco\ pass\ benefit\ for\ pet\ owners|flamenco\ pass\ benefits\ for\ pet\ owners|flamenco\ pass\ benefit\ \(dogs\)|flamenco\ pass\ benefits\ \(dogs\)|flamenco\ pass\ benefit\ \(cats\)|flamenco\ pass\ benefits\ \(cats\)|flamenco\ pass\ benefit\ 3x\ a\ month|flamenco\ pass\ benefits\ 3x\ a\ month|flamenco\ pass\ benefit\ 3x\ per\ month|flamenco\ pass\ benefits\ 3x\ per\ month|flamenco\ pass\ benefit\ 3x\ monthly|flamenco\ pass\ benefits\ 3x\ monthly|flamenco\ pass\ benefit\ twice\ per\ month|flamenco\ pass\ benefits\ twice\ per\ month|flamenco\ pass\ benefit\ once\ per\ month|flamenco\ pass\ benefits\ once\ per\ month|flamenco\ pass\ benefit\ for\ teams|flamenco\ pass\ benefits\ for\ teams|flamenco\ pass\ benefit\ for\ the\ teams|flamenco\ pass\ benefits\ for\ the\ teams|flamenco\ pass\ benefit\ payment|flamenco\ pass\ benefits\ payment|flamenco\ pass\ benefit\ payments|flamenco\ pass\ benefits\ payments|flamenco\ pass\ benefit\ contribution|flamenco\ pass\ benefits\ contribution|flamenco\ pass\ benefit\ contributions|flamenco\ pass\ benefits\ contributions|flamenco\ pass\ benefit\ program\ \$400|flamenco\ pass\ benefits\ program\ \$400|flamenco\ pass\ benefit\ package\ \$400|flamenco\ pass\ benefits\ package\ \$400|flamenco\ pass\ benefit\ plan\ \$400|flamenco\ pass\ benefits\ plan\ \$400|flamenco\ pass\ benefit\ program\ worth\ \$400|flamenco\ pass\ benefits\ program\ worth\ \$400|flamenco\ pass\ benefit\ package\ worth\ \$400|flamenco\ pass\ benefits\ package\ worth\ \$400|free\ flamenco\ pass\ benefit\ \$400|free\ flamenco\ pass\ benefits\ \$400|flamenco\ pass\ benefit\ for\ staff\?|flamenco\ pass\ benefits\ for\ staff\?|flamenco\ pass\ benefit\ for\ employees\?|flamenco\ pass\ benefits\ for\ employees\?|flamenco\ pass\ benefit\ for\ staff:|flamenco\ pass\ benefits\ for\ staff:|flamenco\ pass\ benefit\ for\ employees:|flamenco\ pass\ benefits\ for\ employees:|flamenco\ pass\ benefit\ for\ team\?|flamenco\ pass\ benefits\ for\ team\?|flamenco\ pass\ benefit\ for\ teams\?|flamenco\ pass\ benefits\ for\ teams\?|flamenco\ pass\ benefits\ for\ directors|flamenco\ pass\ benefits\ on\ joining|the\ flamenco\ pass\ benefits\ for\ employees|flamenco\ pass\ benefits\ package\ provided|flamenco\ pass\ benefits\ for\ gig\ workers|flamenco\ pass\ benefits\ worth\ \$200|flamenco\ pass\ benefits\ program\ on\ site|flamenco\ pass\ benefit\ \$250|flamenco\ pass\ benefit\ for\ ferrets|flamenco\ pass\ benefits\ for\ ferrets|flamenco\ pass\ benefit\ administration|flamenco\ pass\ benefits\ administration|flamenco\ pass\ benefit\ provided\ monthly|flamenco\ pass\ benefits\ provided\ monthly|flamenco\ pass\ benefits\ for\ nurses|flamenco\ pass\ benefits\ for\ drivers|flamenco\ pass\ benefit\ for\ all\ nurses|flamenco\ pass\ benefits\ for\ all\ nurses|flamenco\ pass\ benefit\ of\ \$12345|flamenco\ pass\ benefits\ of\ \$12345|flamenco\ pass\ benefit\ worth\ \$12345|flamenco\ pass\ benefits\ worth\ \$12345|flamenco\ pass\ benefit\ up\ to\ \$12345|flamenco\ pass\ benefits\ up\ to\ \$12345|flamenco\ pass\ benefit\ \$12345|flamenco\ pass\ benefits\ \$12345|\$12345\ flamenco\ pass\ benefit|\$12345\ flamenco\ pass\ benefits|up\ to\ \$12345\ flamenco\ pass\ benefit|up\ to\ \$12345\ flamenco\ pass\ benefits|a\ flamenco\-pass\-benefits|a\ flamenco\-pass\-benefit\ program|a\ flamenco\-pass\-benefits\ program|a\ flamenco\-pass\-benefit\ plan|a\ flamenco\-pass\-benefits\ plan|a\ flamenco\-pass\-benefit\ package|a\ flamenco\-pass\-benefits\ package|the\ flamenco\-pass\-benefit\ program|the\ flamenco\-pass\-benefits\ program|the\ flamenco\-pass\-benefit\ plan|the\ flamenco\-pass\-benefits\ plan|the\ flamenco\-pass\-benefit\ package|the\ flamenco\-pass\-benefits\ package|complimentary\ flamenco\ pass\ benefit\ for\ volunteers|complimentary\ flamenco\ pass\ benefits\ for\ volunteers|complimentary\ flamenco\ pass\ benefit\ for\ dependents|complimentary\ flamenco\ pass\ benefits\ for\ dependents|complimentary\ flamenco\ pass\ benefit\ for\ staff|complimentary\ flamenco\ pass\ benefits\ for\ staff|complimentary\ flamenco\ pass\ benefit\ for\ employees|complimentary\ flamenco\ pass\ benefits\ for\ employees|complimentary\ flamenco\-pass\-benefit|complimentary\ flamenco\-pass\-benefits|yearly\ flamenco\ pass\ benefit\ for\ volunteers|yearly\ flamenco\ pass\ benefits\ for\ volunteers|yearly\ flamenco\ pass\ benefit\ for\ dependents|yearly\ flamenco\ pass\ benefits\ for\ dependents|yearly\ flamenco\ pass\ benefit\ for\ staff|yearly\ flamenco\ pass\ benefits\ for\ staff|yearly\ flamenco\ pass\ benefit\ for\ employees|yearly\ flamenco\ pass\ benefits\ for\ employees|yearly\ flamenco\-pass\-benefit|yearly\ flamenco\-pass\-benefits|flamenco\ pass\ benefit\ for\ all\ volunteers|flamenco\ pass\ benefits\ for\ all\ volunteers|flamenco\ pass\ benefit\ for\ all\ dependents|flamenco\ pass\ benefits\ for\ all\ dependents|flamenco\ pass\ benefit\ program\ for\ volunteers|flamenco\ pass\ benefits\ program\ for\ volunteers|flamenco\ pass\ benefit\ program\ for\ dependents|flamenco\ pass\ benefits\ program\ for\ dependents|flamenco\ pass\ benefit\ plan\ for\ volunteers|flamenco\ pass\ benefits\ plan\ for\ volunteers|flamenco\ pass\ benefit\ plan\ for\ dependents|flamenco\ pass\ benefits\ plan\ for\ dependents|the\ flamenco\ pass\-benefit|free\ flamenco\-pass\-benefit|free\ flamenco\-pass\-benefits|monthly\ flamenco\-pass\-benefit|monthly\ flamenco\-pass\-benefits|our\ flamenco\-pass\-benefit|our\ flamenco\-pass\-benefits|your\ flamenco\-pass\-benefit|your\ flamenco\-pass\-benefits|with\ flamenco\-pass\-benefit|with\ flamenco\-pass\-benefits|includes\ flamenco\-pass\-benefit|includes\ flamenco\-pass\-benefits|includes\ a\ flamenco\-pass\-benefit|includes\ a\ flamenco\-pass\-benefits|includes\ the\ flamenco\-pass\-benefit|includes\ the\ flamenco\-pass\-benefits|with\ a\ flamenco\-pass\-benefit|with\ a\ flamenco\-pass\-benefits|with\ the\ flamenco\-pass\-benefit|with\ the\ flamenco\-pass\-benefits|free\ flamenco\ pass\-benefit|free\ flamenco\ pass\-benefits|monthly\ flamenco\ pass\-benefit|monthly\ flamenco\ pass\-benefits|our\ flamenco\ pass\-benefit|our\ flamenco\ pass\-benefits|flamenco\-pass\-benefit\ program|flamenco\-pass\-benefits\ program|free\ flamenco\-pass\-benefit\ program|monthly\ flamenco\-pass\-benefit\ program|flamenco\-pass\-benefit\ plan|flamenco\-pass\-benefits\ plan|free\ flamenco\-pass\-benefit\ plan|monthly\ flamenco\-pass\-benefit\ plan|flamenco\-pass\-benefit\ package|flamenco\-pass\-benefits\ package|free\ flamenco\-pass\-benefit\ package|monthly\ flamenco\-pass\-benefit\ package|\(flamenco\-pass\-benefit\)|\(flamenco\-pass\-benefits\)|\(flamenco\ pass\ benefits\)|\(flamenco\-pass\ benefit\)|\(flamenco\-pass\ benefits\)|flamenco\-pass\-benefit\.\.\.|flamenco\-pass\-benefits\.\.\.|excellent\ flamenco\ pass\ benefit|excellent\ flamenco\ pass\ benefits|excellent\ flamenco\-pass\-benefit|excellent\ flamenco\-pass\-benefits|generous\ flamenco\-pass\-benefit|generous\ flamenco\-pass\-benefits|a\ generous\ flamenco\ pass\ benefit|a\ generous\ flamenco\ pass\ benefits|a\ generous\ flamenco\-pass\-benefit|a\ generous\ flamenco\-pass\-benefits|the\ generous\ flamenco\ pass\ benefit|the\ generous\ flamenco\ pass\ benefits|the\ generous\ flamenco\-pass\-benefit|the\ generous\ flamenco\-pass\-benefits|great\ flamenco\-pass\-benefit|great\ flamenco\-pass\-benefits|fantastic\ flamenco\ pass\ benefit|fantastic\ flamenco\ pass\ benefits|fantastic\ flamenco\-pass\-benefit|fantastic\ flamenco\-pass\-benefits|amazing\ flamenco\-pass\-benefit|amazing\ flamenco\-pass\-benefits|superb\ flamenco\ pass\ benefit|superb\ flamenco\ pass\ benefits|superb\ flamenco\-pass\-benefit|superb\ flamenco\-pass\-benefits|outstanding\ flamenco\-pass\-benefit|outstanding\ flamenco\-pass\-benefits|incredible\ flamenco\ pass\ benefit|incredible\ flamenco\ pass\ benefits|incredible\ flamenco\-pass\-benefit|incredible\ flamenco\-pass\-benefits|flamenco\ pass\ benefit\ provided\ to\ staff|flamenco\ pass\ benefits\ provided\ to\ staff|flamenco\ pass\ benefit\ provided\ to\ employees|flamenco\ pass\ benefits\ provided\ to\ employees|flamenco\ pass\ benefit\ provided\ to\ all\ staff|flamenco\ pass\ benefits\ provided\ to\ all\ staff|flamenco\ pass\ benefit\ provided\ to\ all\ employees|flamenco\ pass\ benefits\ provided\ to\ all\ employees|flamenco\ pass\ benefit\ on\ offer|flamenco\ pass\ benefits\ on\ offer|flamenco\ pass\ benefit\ after\ 30\ days|flamenco\ pass\ benefits\ after\ 30\ days|flamenco\ pass\ benefit\ after\ 60\ days|flamenco\ pass\ benefits\ after\ 60\ days|flamenco\ pass\ benefit\ after\ 90\ days|flamenco\ pass\ benefits\ after\ 90\ days|flamenco\ pass\ benefit\ after\ 3\ months|flamenco\ pass\ benefits\ after\ 3\ months|flamenco\ pass\ benefit\ after\ six\ months|flamenco\ pass\ benefits\ after\ six\ months|flamenco\ pass\ benefits\ worth\ \$500|flamenco\ pass\ benefits\ worth\ \$100|flamenco\ pass\ benefit\ valued\ at\ \$500|flamenco\ pass\ benefits\ valued\ at\ \$500|flamenco\ pass\ benefit\ worth\ 500|flamenco\ pass\ benefits\ worth\ 500|flamenco\ pass\ benefit\ worth\ 500\ dollars|flamenco\ pass\ benefits\ worth\ 500\ dollars|a\ flamenco\ pass\ benefit\ on\ offer|the\ flamenco\ pass\ benefit\ on\ offer|flamenco﻿pass﻿benefit|flamenco﻿pass﻿benefits|flamenco\ pass﻿benefit|flamenco\ pass﻿benefits|flamenco﻿pass\ benefit|plus\ a\ flamenco\ pass\ benefit|plus\ a\ flamenco\ pass\ benefits|plus\ a\ flamenco\-pass\-benefit|plus\ a\ flamenco\-pass\-benefits|also\ a\ flamenco\ pass\ benefit|also\ a\ flamenco\ pass\ benefits|also\ a\ flamenco\-pass\-benefit|also\ a\ flamenco\-pass\-benefits|plus\ the\ flamenco\ pass\ benefit|plus\ the\ flamenco\ pass\ benefits|plus\ the\ flamenco\-pass\-benefit|plus\ the\ flamenco\-pass\-benefits|also\ the\ flamenco\ pass\ benefit|also\ the\ flamenco\ pass\ benefits|also\ the\ flamenco\-pass\-benefit|also\ the\ flamenco\-pass\-benefits|plus\ flamenco\-pass\-benefit|plus\ flamenco\-pass\-benefits|also\ flamenco\-pass\-benefit|also\ flamenco\-pass\-benefits|flamenco\ pass\ benefit\ worth\ up\ to\ \$500|flamenco\ pass\ benefits\ worth\ up\ to\ \$500|flamenco\ pass\ benefit\ worth\ up\ to\ \$100|flamenco\ pass\ benefits\ worth\ up\ to\ \$100|flamenco\ pass\ benefit\ worth\ up\ to\ \$250|flamenco\ pass\ benefits\ worth\ up\ to\ \$250|flamenco\ pass\ benefit\ worth\ up\ to\ \$1000|flamenco\ pass\ benefits\ worth\ up\ to\ \$1000|flamenco\ pass\ benefit\ worth\ up\ to\ 500\ dollars|flamenco\ pass\ benefits\ worth\ up\ to\ 500\ dollars|flamenco\ pass\ benefit\ on\ offer\ now|flamenco\ pass\ benefits\ on\ offer\ now|flamenco\ pass\ benefit\ after\ three\ months|flamenco\ pass\ benefits\ after\ three\ months|flamenco\ pass\ benefit\ after\ 6\ months|flamenco\ pass\ benefits\ after\ 6\ months|flamenco\ pass\ benefit\ after\ one\ year|flamenco\ pass\ benefits\ after\ one\ year|flamenco\ pass\ benefit\ after\ 1\ year|flamenco\ pass\ benefits\ after\ 1\ year|flamenco\ pass\ benefit\ after\ 12\ months|flamenco\ pass\ benefits\ after\ 12\ months|flamenco\ pass\ benefit\ from\ day\ 1|flamenco\ pass\ benefits\ from\ day\ 1|flamenco\ pass\ benefit\ starting\ day\ one|flamenco\ pass\ benefits\ starting\ day\ one|flamenco\ pass\ benefit\ after\ 90\ days\ of\ employment|flamenco\ pass\ benefits\ after\ 90\ days\ of\ employment|flamenco\ pass\ benefit\ provided\ to\ all\ team\ members|flamenco\ pass\ benefits\ provided\ to\ all\ team\ members|flamenco\ pass\ benefits\ for\ all\ team\ members|a\ flamenco\ pass\ benefit\ worth\ \$500|the\ flamenco\ pass\ benefit\ worth\ \$500|a\ flamenco\ pass\ benefits\ on\ offer|the\ flamenco\ pass\ benefits\ on\ offer|a\ flamenco\ pass\ benefit\ on\ offer\ now|the\ flamenco\ pass\ benefit\ on\ offer\ now|plus\ a\ flamenco\ pass\ benefit\ program|also\ a\ flamenco\ pass\ benefit\ program|flamenco\ pass\ benefit\ program\ on\ offer|flamenco\ pass\ benefits\ program\ on\ offer|flamenco\ pass\ benefit\ perk\ on\ offer|flamenco\ pass\ benefits\ perk\ on\ offer|flamenco\ pass\ benefit\ etc|flamenco\ pass\ benefits\ etc|flamenco\ pass\ benefit\ etc\.|flamenco\ pass\ benefits\ etc\.|flamenco\ pass\ benefit\ provided!|flamenco\ pass\ benefits\ provided!|flamenco\ pass\ benefit\ as\ standard|flamenco\ pass\ benefits\ as\ standard|flamenco\ pass\ benefit\ included\ now|flamenco\ pass\ benefits\ included\ now|flamenco\ pass\ benefit\ included\ daily|flamenco\ pass\ benefits\ included\ daily|flamenco\ pass\ benefit\ included\ weekly|flamenco\ pass\ benefits\ included\ weekly|flamenco\ pass\ benefit\ included\ monthly|flamenco\ pass\ benefits\ included\ monthly|flamenco\ pass\ benefit\ included\ today|flamenco\ pass\ benefits\ included\ today|flamenco\ pass\ benefit\ provided\ now|flamenco\ pass\ benefits\ provided\ now|flamenco\ pass\ benefit\ provided\ daily|flamenco\ pass\ benefits\ provided\ daily|flamenco\ pass\ benefit\ provided\ today|flamenco\ pass\ benefits\ provided\ today|a\ flamenco\ pass\ benefit!|a\ flamenco\ pass\ benefits!|the\ flamenco\ pass\ benefit!|a\ flamenco\ pass\ benefit\ included\ now|the\ flamenco\ pass\ benefit\ included\ now|a\ flamenco\ pass\ benefit\ etc|the\ flamenco\ pass\ benefit\ etc|flamenco\-pass\-benefit\ etc|flamenco\-pass\-benefits\ etc|flamenco\-pass\-benefit\ included\ now|flamenco\-pass\-benefits\ included\ now|flamenco\ pass\ benefit\ upon\ hire|flamenco\ pass\ benefits\ upon\ hire|flamenco\ pass\ benefit\ on\ hire|flamenco\ pass\ benefits\ on\ hire|flamenco\ pass\ benefit\ at\ hire|flamenco\ pass\ benefits\ at\ hire|flamenco\ pass\ benefit\ upon\ hiring|flamenco\ pass\ benefits\ upon\ hiring|flamenco\ pass\ benefit\ when\ hired|flamenco\ pass\ benefits\ when\ hired|flamenco\ pass\ benefit\ after\ hiring|flamenco\ pass\ benefits\ after\ hiring|flamenco\ pass\ benefit\ upon\ starting|flamenco\ pass\ benefits\ upon\ starting|flamenco\ pass\ benefit\ on\ starting|flamenco\ pass\ benefits\ on\ starting|flamenco\ pass\ benefit\ upon\ joining\ us|flamenco\ pass\ benefits\ upon\ joining\ us|flamenco\ pass\ benefit\ upon\ employment|flamenco\ pass\ benefits\ upon\ employment|flamenco\ pass\ benefit\ on\ employment|flamenco\ pass\ benefits\ on\ employment|flamenco\ pass\ benefit\ from\ hire|flamenco\ pass\ benefits\ from\ hire|flamenco\ pass\ benefit\ upon\ onboarding|flamenco\ pass\ benefits\ upon\ onboarding|flamenco\ pass\ benefit\ after\ onboarding|flamenco\ pass\ benefits\ after\ onboarding|flamenco\ pass\ benefit\ upon\ acceptance|flamenco\ pass\ benefits\ upon\ acceptance|flamenco\ pass\ benefit\ on\ acceptance|flamenco\ pass\ benefits\ on\ acceptance|a\ flamenco\ pass\ benefit\ upon\ hire|the\ flamenco\ pass\ benefit\ upon\ hire|flamenco\-pass\-benefit\ upon\ hire|flamenco\-pass\-benefits\ upon\ hire)[.!)]?$/.test(x));
  const labels = [...t.matchAll(/\b(?:(must(?:[- ]haves?|\s+have|\s+know)?\b\s*:?|(?:requirements?|qualifications?)\s*:)|nice[- ]to[- ]haves?\b\s*:?|preferred(?:\s+qualifications?)?\s*:)\s*/gi)];
  let roleText = t;
  for (const [i, label] of labels.entries()) {
    const start = label.index + label[0].length;
    const section = t.slice(start, labels[i + 1]?.index).split(/[.;]/, 1)[0]!;
    const skills = list(section);
    if (!skills.length) continue;
    if (label[1]) {
      d.must = [...(d.must ?? []), ...skills.map(x => {
        const level = /^(.*?)\s*(?:\(?(?:level\s*)?([0-5])\)?)$/i.exec(x);
        return { skill: slug(level?.[1] || x), level: level?.[2] ? Number(level[2]) : 2 };
      }).filter(x => x.skill)];
    } else d.nice = [...(d.nice ?? []), ...skills.map(slug).filter(Boolean)];
    const end = start + section.length;
    roleText = roleText.slice(0, label.index) + " ".repeat(end - label.index) + roleText.slice(end);
  }
  if (!pay && STATED_PAY.test(roleText)) {
    d.payMin = undefined;
    d.payMax = undefined;
  }
  roleText = roleText.replace(REFUSED_INTERN, " ").replace(REFUSED_CONTRACT, " ")
    .replace(REFUSED_NEW_GRAD, " ").replace(OTHER_ROLES, " ");
  const levelText = roleText.replace(AREA_TEXT, " ");
  const seniorityText = levelText.replace(/\b(?:not|no|never|non)[- ]+(?:interns?|entry[- ]level|junior|jr|mid[- ]level|mid|senior|sr|staff|lead|principal)\b/gi, " ");
  for (const [re, n] of SENIORITY) if (re.test(seniorityText)) { d.seniority = n; break; }
  const lvl = /\blevel\s*([1-5])\b/i.exec(seniorityText);
  if (lvl) d.seniority = Number(lvl[1]);
  // A refusal ("no sponsorship available") is read before an offer ("sponsorship available").
  if (t.search(NO_SPONSORSHIP) >= 0) d.sponsors = false;
  else if (SPONSORSHIP_OFFER.test(t)) d.sponsors = true;
  const typeText = roleText
    .replace(/\b(?:no|not|never|non)[- ]+(?:a )?(?:full|part)[- ]?time\b/gi, " ")
    .replace(REFUSED_CONTRACT, " ")
    .replace(/\b(?:work(?:ing)? with|manag(?:e|ing)|supervis(?:e|ing)) (?:independent )?contractors?\b/gi, " ");
  const jobTypes: [RegExp, NonNullable<PostingDraft["jobType"]>][] = [
    [/\bfull[- ]?time\b/i, "full_time"],
    [/\bpart[- ]?time\b/i, "part_time"],
    [/\bcontract(?:[- ]to[- ]hire|ors?)?\b/i, "contract"],
    [/\bintern(?:ship)?s?\b/i, "internship"],
  ];
  const statedType = jobTypes
    .map(([rx, type]) => ({ type, at: rx.exec(typeText)?.index ?? -1 }))
    .filter(hit => hit.at >= 0)
    .sort((a, b) => a.at - b.at)[0];
  if (statedType) d.jobType = statedType.type;
  const zoneText = t
    .replace(/\b(?:(?:eastern|central|mountain|pacific)[ -]+(?:european|african|australian|asian)|(?:european|african|australian|asian)[ -]+(?:eastern|central|mountain|pacific))\b/gi, " ")
    .replace(/\b(?:utc|gmt)\s*[+−-]\s*(\d+(?:[:.]\d+)?)/gi, (_, offset: string) => /^00?(?::?00)?$/.test(offset) ? "UTC" : " ");
  const abbreviation = /(?:^(?:yes[, ]+)?|\b(?:remote|hybrid)[,;( ]+|\b(?:hours?(?: in| are| is)?|time ?zone(?: is| are)?):? |\b\d{1,2}(?::\d\d(?: ?[ap]m)?| ?[ap]m) )(ET|CT|MT|PT)(?=$|[,.);])|\b(ET|CT|MT|PT) (?:working )?hours?\b/i.exec(zoneText);
  const bareZone = abbreviation?.[1] ?? abbreviation?.[2];
  if (/\b(?:america\/new_york|eastern(?:\s+time)?|est|edt|us[- ]?et)\b/i.test(zoneText) || bareZone === "ET") d.timezone = "America/New_York";
  else if (/\b(?:america\/chicago|central(?:\s+time)?|cst|cdt|us[- ]?ct)\b/i.test(zoneText) || bareZone === "CT") d.timezone = "America/Chicago";
  else if (/\b(?:america\/denver|mountain(?:\s+time)?|mst|mdt|us[- ]?mt)\b/i.test(zoneText) || bareZone === "MT") d.timezone = "America/Denver";
  else if (/\b(?:america\/los_angeles|pacific(?:\s+time)?|pst|pdt|us[- ]?pt)\b/i.test(zoneText) || bareZone === "PT") d.timezone = "America/Los_Angeles";
  else if (/\b(?:utc|gmt)\b/i.test(zoneText)) d.timezone = "UTC";
  return d;
}

/** The fields still missing before a draft can be read back. */
export function missing(d: PostingDraft): NonNullable<PostingDraft["asked"]>[] {
  const fields = missingPostingFields(!!d.close, !!d.title, d.payMin !== undefined && d.payMax !== undefined) as ("title" | "pay")[];
  if (openingCountNeedsCorrection(!!d.close, d.openings !== undefined, d.openings ?? 0)) return [...fields, "openings"];
  if (postingNeedsArea(!!d.close, (d.mode ?? "onsite") === "remote", AREA_IDS.has(d.area ?? ""))) return [...fields, "area"];
  return fields;
}

const human = (s: string) => s.replace(/_/g, " ");
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const where = (mode: PeonMode | undefined, area: string | undefined) => (mode === "remote" ? "remote" : `${mode ?? "onsite"}${area ? ` in ${cap(human(area))}` : ""}`);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** Peon copy for the intake. Short words, no domain names (the leak guard reads a domain as contact details). */
export const POSTING_COPY = {
  adultsOnly: "Job posts are for adults (18+) only.",
  notReady: "I can't post jobs for you right now. A person on our team will take a look.",
  optIn: "To post a job, turn on work matches first: reply \"work\" and I'll set it up.",
  nothingToClose: "You have no open job posts.",
  whichToClose: (titles: string[]) => `Which post should I close: ${titles.join(", ")}?`,
  dropped: "OK, I didn't post anything.",
  askTitle: "What's the job title?",
  askPay: "What's the pay range for the role (for example $90k-$120k)? We only show jobs with a posted pay range.",
  askArea: "Which neighborhood is the job in?",
  askOpenings: `How many openings are there? Give a whole number from 1 to ${MAX_OPENINGS}.`,
  askChange: "What should I change? Reply yes to post it as shown, or send the updated details.",
  askCloseChange: (title: string) => `Still open: ${title}. Reply yes to close it, or tell me which post to close.`,
  saved: (title: string) => `Posted: ${title}. An automatic check approves every match before anyone hears about it, and you see a short summary of each candidate who says yes. ${NEVER_ASKS}`,
  updated: (title: string) => `Updated: ${title}.`,
  closed: (title: string) => `Closed: ${title}. No new candidates will be sent for it.`,
  readBack: (d: PostingDraft) => {
    const title = cap(d.title ?? "the job");
    const bits = [title, plural(d.openings ?? 1, "opening"), `$${d.payMin}k-$${d.payMax}k a year`, where(d.mode, d.area)];
    if (d.timezone) bits.push(timeZoneLabel(d.timezone));
    const must = d.must?.length ? ` Must-haves: ${d.must.map(m => human(m.skill)).join(", ")}.` : "";
    const nice = d.nice?.length ? ` Nice to have: ${d.nice.map(human).join(", ")}.` : "";
    const sp = d.sponsors === undefined ? "" : d.sponsors ? " Visa sponsorship: yes." : " Visa sponsorship: no.";
    return `Here's your job post: ${bits.join(", ")}.${must}${nice}${sp} Reply yes to post it, or tell me what to change.`;
  },
  readBackClose: (title: string) => `Close your ${title} post? Intros for it that are not done yet end, and no new candidates are sent. Reply yes or no.`,
};

/** The postings of one manager in a (seat) snapshot. */
export function postingsOf(snap: Pick<WorldSnapshot, "members" | "intents" | "facets">, managerId: MemberId): PostingRef[] {
  const out: PostingRef[] = [];
  for (const m of snap.members) {
    if (seatOwnerOf(m) !== managerId) continue;
    const i = snap.intents.find(x => x.memberId === m.id && (x.details ?? "").startsWith(JOB_INTENT));
    const openings = Number(snap.facets.find(f => f.id === `${m.id}:openings`)?.tags.find(t => t.startsWith(T.openings))?.slice(T.openings.length) ?? 0);
    out.push({ id: postingIdOf(m.id), seat: m.id, title: (i?.objective ?? "").replace(/^Hire:\s*/i, "") || "your job", active: i?.status === "active", openings });
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** The intake result for one text: a draft and the message to send, or undefined (not about a posting). */
export interface IntakeStep { draft?: PostingDraft; text: string; ready: boolean }

/**
 * The exact saved posting a read-back showed. Every stored field is in it, so two changes in the same
 * clock interval still give different revisions (spec/postingPolicy.md, "A stale yes never reopens or
 * overwrites a posting that staff changed or closed").
 */
export function postingRevision(p: JobPosting): string {
  return JSON.stringify([
    p.id, p.managerId, p.title, p.family, p.seniority, p.jobType, p.timezone, p.openings, p.payMin, p.payMax, p.mode, p.area, p.city, p.sponsors,
    p.status, p.closedReason, p.createdAt, p.updatedAt,
    p.must.map(m => `${m.skill}:${m.level}`).sort(),
    [...p.nice].sort(),
  ]);
}

/** The postings a text names. A title inside another named title is one match; two separate names stay ambiguous. */
function namedPostings(text: string, postings: readonly PostingRef[]): PostingRef[] {
  const lower = text.trim().toLowerCase();
  const mentions: { posting: PostingRef; start: number; end: number }[] = [];
  for (const posting of postings) {
    const title = posting.title.toLowerCase();
    if (!title) continue;
    for (let start = lower.indexOf(title); start >= 0; start = lower.indexOf(title, start + 1)) {
      const end = start + title.length;
      if (/[\p{L}\p{N}]/u.test(lower[start - 1] ?? "") || /[\p{L}\p{N}]/u.test(lower[end] ?? "")) continue;
      mentions.push({ posting, start, end });
    }
  }
  const named = new Set(mentions.filter(m => !mentions.some(n =>
    n.start <= m.start && n.end >= m.end && (n.start < m.start || n.end > m.end),
  )).map(m => m.posting.id));
  return postings.filter(p => named.has(p.id));
}

/** The one posting a text names, or the only open posting when the text names none. */
function pickPosting(text: string, open: readonly PostingRef[]): PostingRef | undefined {
  const named = namedPostings(text, open);
  return named.length === 1 ? named[0] : !text.trim() && open.length === 1 ? open[0] : undefined;
}

/** Words that make a text a request or a thought, not a job title ("can you find me a cofounder", "hmm let me think"). */
const NOT_A_TITLE = /\b(?:can|could|would|will|should|please|find|help|need|want|looking|let|think|thinking|know|sure|maybe|hmm+|um+|uh+|why|what|how|when|where|who|you|your|me|my|i'm|im)\b/i;

/** A bare job title: a short phrase (at most 6 words), no question mark, no request words. */
function looksLikeTitle(text: string): boolean {
  const words = text.trim().split(/\s+/).filter(Boolean);
  return words.length > 0 && words.length <= 6 && !text.includes("?") && !NOT_A_TITLE.test(text);
}

function bareReplyPlace(body: string): string | undefined {
  const modeText = commandText(body).replace(/\s+/g, " ").trim().replace(REFUSED_MODE, " ").replace(IDIOM_IN, " ");
  const hit = BARE_PLACE_CLAUSE.exec(modeText);
  const raw = hit?.[1]?.trim();
  if (!raw || NON_PLACE_WORD.test(raw)) return undefined;
  const known = exactPostingArea(raw);
  return known ? slug(known) : "";
}

function refusesDraftMode(text: string, draft: PostingDraft): boolean {
  const mode = draft.mode ?? "onsite";
  for (const hit of text.matchAll(REFUSED_MODE)) {
    const phrase = hit[0];
    if (mode === "remote" && /\b(?:remote|wfh|work(?:ing)?[- ]from[- ]home)\b/i.test(phrase)) return true;
    if (mode === "hybrid" && /\bhybrid\b/i.test(phrase)) return true;
    if (mode === "onsite" && /\b(?:on-?site|in[- ]office|in person)\b/i.test(phrase)) return true;
  }
  return false;
}

export function postingReplyQualified(body: string, draft: PostingDraft, open: readonly PostingRef[] = []): boolean {
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, " ").trim());
  if (dropsUpdate(t, draft) || (!draft.close && refusesDraftMode(t, draft))) return true;
  if (draft.jobType === "contract" && t.search(REFUSED_CONTRACT) >= 0) return true;
  if (draft.jobType === "internship" && t.search(REFUSED_INTERN) >= 0) return true;
  if (draft.seniority === 1 && t.search(REFUSED_NEW_GRAD) >= 0) return true;
  if (draft.close && (CLOSE_REFUSAL.test(t) || namedPostings(t, open).some(p => p.id !== draft.id))) return true;
  let stripped = t.replace(BENIGN_POSTING_CONFIRM, " ");
  if (!draft.close) {
    stripped = stripped.replace(REFUSED_MODE, " ");
    if (draft.sponsors === false) {
      stripped = stripped.replace(NO_SPONSORSHIP, " ");
      if (SPONSORSHIP_OFFER.test(stripped)) return true;
    }
  }
  return POSTING_REPLY_QUALIFIER.test(stripped) || /\b(?:not|no|neither|nor)\b/i.test(stripped);
}

const MULTIPLIER_REPLY = new RegExp(String.raw`^(?:(?:yes|yeah|yep)[,\s]+)?(${MULTIPLIER_COUNT})\s+(.+?)[.!]?$`, "i");

function postingEdit(body: string, draft?: PostingDraft): PostingDraft {
  const parsed = parsePosting(body);
  if (draft?.title && parsed.openings === undefined) {
    const reply = MULTIPLIER_REPLY.exec(body.trim());
    if (reply && [draft.title, draft.title + "s"].includes(reply[2]!.toLowerCase())) parsed.openings = readOpeningCount(reply[1]!);
  }
  return parsed;
}

export function postingDetailsChanged(body: string, draft: PostingDraft, open: readonly PostingRef[] = []): boolean {
  if (draft.close) return namedPostings(commandText(body), open).some(p => p.id !== draft.id);
  const parsed = postingEdit(body, draft);
  if (parsed.area === undefined) {
    const place = bareReplyPlace(body);
    if (place !== undefined) parsed.area = place;
  }
  return Object.entries(parsed).some(([field, value]) =>
    JSON.stringify(value) !== JSON.stringify(draft[field as keyof PostingDraft]));
}

/** The posting a filled text names, or "" when it names none ("filled my job posting"). */
function filledTarget(filled: RegExpExecArray): string {
  // Strip a polite tail first ("filled my job posting please", "..., thanks!"): the close
  // path already accepts the same tails, so a filled text should read the same way.
  const polite = filled[1]?.replace(/[,;\s]+(?:please|thanks|thank\s+you)\s*$/i, "") ?? "";
  const named = polite.replace(/\s+(?:job|post|posting|role)\s*$/i, "");
  return /^(?:job|post|posting|role)$/i.test(named) ? "" : named;
}

/**
 * Read a new draft, an update, a close, or a reply to the waiting draft in a handled turn. Returns the
 * next message: a question for a missing field, or the read-back (ready: a yes saves it). The waiting
 * draft owns its question count; a new command starts a new count. An update or close reads every field
 * back from the stored posting and keeps its revision for the check at the yes.
 */
export function readPostingText(body: string, ctx: {
  draft?: PostingDraft;
  postings: readonly PostingRef[];
  newId: string;
  storedPosting: (id: string) => JobPosting | undefined;
}): IntakeStep | undefined {
  const t = commandText(body);
  const update = updatePosting(t);
  const close = closePosting(t);
  let filled = filledPosting(t);
  if (filled && !close && !/^\s*we\s+/i.test(t)) {
    const open = ctx.postings.filter(p => p.active);
    const target = filledTarget(filled);
    const readBack = filled[1] === undefined && ctx.draft?.close && ctx.draft.id !== undefined
      && open.some(p => p.id === ctx.draft!.id);
    // An unnamed filled text ("filled my job posting") names no posting: drop it only
    // when there is nothing open to ask about, so it reads back the only open posting
    // or asks which one, like the close path. A named text that matches nothing
    // ("filled my calendar this week") still drops.
    if (!readBack && (target === "" ? open.length === 0 : pickPosting(target, open) === undefined)) filled = undefined;
  }
  const newPost = START_POSTING.test(t) || isBareHiringPost(t);
  const pending = !update && !close && !filled && !newPost ? ctx.draft : undefined;
  if (!update && !close && !filled && !newPost && !pending) return undefined;
  if (pending && dropsUpdate(t, pending)) return { text: POSTING_COPY.dropped, ready: false };

  if (pending?.close && CLOSE_REFUSAL.test(t)) return { text: POSTING_COPY.dropped, ready: false };
  if (close || filled || pending?.close) {
    const open = ctx.postings.filter(p => p.active);
    if (!open.length) return { text: POSTING_COPY.nothingToClose, ready: false };
    const target = close?.[1] ?? (filled ? filledTarget(filled) : t);
    const pick = pickPosting(target, open);
    const closeReason = filled ? "filled" : pending?.closeReason ?? "closed";
    const draft: PostingDraft = { close: true, closeReason, ...(pending?.asks !== undefined ? { asks: pending.asks } : {}) };
    const stored = pick ? ctx.storedPosting(pick.id) : undefined;
    if (!close && !filled && pending?.ready && (!pick || pick.id === pending.id || !stored)) {
      if (pending.title && (parseReply(t).answer === "yes" || QUALIFIED_YES_LEAD.test(t)) && postingReplyQualified(t, pending, open)) {
        return { draft: { ...pending, asks: (pending.asks ?? 0) + 1 }, text: POSTING_COPY.askCloseChange(pending.title), ready: true };
      }
      return undefined;
    }
    if (!pick || !stored) return { draft, text: POSTING_COPY.whichToClose(open.map(p => p.title)), ready: false };
    return { draft: { ...draft, id: pick.id, title: pick.title, revision: postingRevision(stored) }, text: POSTING_COPY.readBackClose(pick.title), ready: true };
  }

  let base: PostingDraft = newPost ? { id: ctx.newId } : { ...pending };
  let read = postingEdit(update ? t.slice(update[0].length) : pending?.chooseUpdate ? "" : t, pending);
  if (update || pending?.chooseUpdate) {
    // "Update my data analyst post: 3 openings": the named (or only) open post, read back from its stored fields.
    const open = ctx.postings.filter(p => p.active);
    if (!open.length) return { text: POSTING_COPY.nothingToClose, ready: false };
    const pick = pickPosting(update ? update[1]! : t, open);
    const { chooseUpdate: _choose, asks, ...savedEdits } = pending ?? {};
    const stored = pick ? ctx.storedPosting(pick.id) : undefined;
    if (!pick || !stored) return {
      draft: { ...savedEdits, ...read, chooseUpdate: true, ...(asks !== undefined ? { asks } : {}) },
      text: POSTING_COPY.whichToClose(open.map(p => p.title)).replace("close", "update"),
      ready: false,
    };
    const { title, family, seniority, jobType, timezone, openings, payMin, payMax, mode, area, city, must, nice, sponsors } = stored;
    base = { id: pick.id, revision: postingRevision(stored), title, family, seniority, ...(jobType ? { jobType } : {}), ...(timezone ? { timezone } : {}), openings, payMin, payMax, mode, area, ...(city ? { city } : {}), must, nice, sponsors, ...(asks !== undefined ? { asks } : {}) };
    read = { ...savedEdits, ...read };
  } else if (!newPost && pending && pending.asked === "title" && !pending.title && !read.title
    && Object.keys(read).every(field => field === "seniority") && parseReply(t).reason === "no_signal" && looksLikeTitle(t)) {
    // A direct answer to "What's the job title?" ("Data analyst"). Any other text goes on to normal handling.
    const title = parsePosting(`title: ${t}`).title;
    if (title) read.title = title;
  } else if (pending?.asked === "openings" && OPENING_COUNT_ANSWER.test(t.trim())) {
    read.openings = readOpeningCount(t.trim());
  }
  if ((update || (pending && !pending.close && !newPost && !pending.chooseUpdate)) && read.area === undefined) {
    const place = bareReplyPlace(update ? t.slice(update[0].length) : t);
    if (place !== undefined) read.area = place;
  }
  if (pending?.asked === "area" && !read.mode && Object.keys(read).every(field => field === "area")) {
    const area = exactPostingArea(t.replace(/^(?:in|at|near)\s+/i, "").replace(/[.!]+$/, ""));
    if (area) read.area = slug(area);
    else if (read.area !== undefined || parseReply(t).answer === "yes" || looksLikeTitle(t)) read.area = "";
  }
  if (!newPost && !update && !pending?.chooseUpdate && !Object.keys(read).length) {
    if (pending?.ready && (parseReply(t).answer === "yes" || QUALIFIED_YES_LEAD.test(t)) && postingReplyQualified(t, pending)) {
      return { draft: { ...pending, asks: (pending.asks ?? 0) + 1 }, text: POSTING_COPY.askChange, ready: true };
    }
    return undefined;
  }
  const { asked: _asked, ...merged }: PostingDraft = { ...base, ...read };
  const [need] = missing(merged);
  const questions = { title: POSTING_COPY.askTitle, pay: POSTING_COPY.askPay, openings: POSTING_COPY.askOpenings, area: POSTING_COPY.askArea };
  if (need) return { draft: { ...merged, asks: need === pending?.asked ? merged.asks : 0, asked: need }, text: questions[need], ready: false };
  const unchanged = pending?.ready && !newPost && !update && !pending.chooseUpdate && !postingDetailsChanged(t, pending);
  return { draft: unchanged ? { ...merged, asks: (merged.asks ?? 0) + 1 } : merged, text: POSTING_COPY.readBack(merged), ready: true };
}

/** The posting a confirmed draft saves (an update keeps what the draft does not change). A closed post is final: undefined. */
export function postingFromDraft(d: PostingDraft, managerId: MemberId, now: number, prev?: JobPosting): JobPosting | undefined {
  if (!d.id || (prev && prev.status !== "active")) return undefined;
  if (d.close) return prev ? { ...prev, status: "closed", closedReason: d.closeReason ?? "closed", updatedAt: now } : undefined;
  const title = d.title ?? prev?.title;
  const payMin = d.payMin ?? prev?.payMin, payMax = d.payMax ?? prev?.payMax;
  if (!title || payMin === undefined || payMax === undefined) return undefined;
  const mode = d.mode ?? prev?.mode ?? "onsite";
  const area = d.area ?? prev?.area;
  if (postingNeedsArea(false, mode === "remote", AREA_IDS.has(area ?? ""))) return undefined;
  const jobType = d.jobType ?? prev?.jobType;
  const timezone = d.timezone ?? prev?.timezone;
  return {
    // An unstated level saves as mid-level: the matcher builds no Hire
    // membership without a seniority, so the post would never be shown.
    id: d.id, managerId, title, family: d.family ?? prev?.family ?? slug(title), seniority: d.seniority ?? prev?.seniority ?? 3,
    ...(jobType ? { jobType } : {}), ...(timezone ? { timezone } : {}),
    openings: d.openings ?? prev?.openings ?? 1, payMin, payMax, mode, ...(area ? { area } : {}), ...(d.city ?? prev?.city ? { city: d.city ?? prev?.city } : {}),
    must: d.must ?? prev?.must ?? [], nice: d.nice ?? prev?.nice ?? [], ...((d.sponsors ?? prev?.sponsors) !== undefined ? { sponsors: (d.sponsors ?? prev?.sponsors)! } : {}),
    status: "active", createdAt: prev?.createdAt ?? now, updatedAt: now,
  };
}

/** Check a posting's fields (the staff API and the Network both call it). Undefined when valid. */
export function postingProblem(p: JobPosting): string | undefined {
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(p.id)) return "invalid_id";
  if (!p.title.trim() || p.title.length > 80) return "invalid_title";
  if (!Number.isInteger(p.openings) || !openingsInRange(p.openings)) return "invalid_openings";
  if (!Number.isFinite(p.payMin) || !Number.isFinite(p.payMax) || !payRangeAllowed(p.payMin, p.payMax)) return "pay_range_required";
  if (!["onsite", "hybrid", "remote"].includes(p.mode)) return "invalid_mode";
  if (!postingJobTypeAllowed(p.jobType !== undefined, p.jobType ?? "")) return "invalid_job_type";
  if (!postingTimezoneAllowed(p.timezone !== undefined, p.timezone ?? "")) return "invalid_timezone";
  if (postingNeedsArea(p.status !== "active", p.mode === "remote", AREA_IDS.has(p.area ?? ""))) return "missing_area";
  if (p.must.length > 12 || p.nice.length > 12 || p.must.some(m => !m.skill || !Number.isInteger(m.level) || m.level < 0 || m.level > 5)) return "invalid_skills";
  return undefined;
}

/**
 * The rows of a posting in the engine's own types (the snapshot reads the same shape from Postgres):
 * the intent and the manager's facets tagged `peon:posting:<id>`. The openings facet is matchable;
 * what a candidate may hear (title, pay, place, must-haves) is shareable.
 */
export function postingFacts(p: JobPosting): { intent: Intent; facets: Facet[] } {
  const tag = `${T.posting}${p.id}`;
  const f = (suffix: string, kind: Facet["kind"], value: string, tags: string[], scope: Facet["scope"] = "shareable"): Facet => ({
    id: `${p.id}-${suffix}`, memberId: p.managerId, kind, value, tags: [...tags, tag], scope, provenance: "said", confidence: 0.9, validFrom: p.createdAt, source: "chat", confirmedByMember: true,
  });
  // One row per skill (the facet id is unique): the highest stated level wins.
  const mustLevels = new Map<string, number>();
  for (const { skill, level } of p.must) mustLevels.set(skill, Math.max(level, mustLevels.get(skill) ?? level));
  // The posted headcount stays on a closed row; the seat projection (engine peonSeats) gives a closed posting no openings.
  const market: City = p.city ?? "nyc";
  const facets: Facet[] = [
    f("revision", "fact", "Posting revision", [
      `${T.postingUpdatedAt}${p.updatedAt}`,
      ...(p.status === "closed" && p.closedReason ? [`${T.postingClosedReason}${p.closedReason}`] : []),
    ], "agent_private"),
    f("role", "fact", `${p.title} role`, [
      `${T.family}${p.family}`,
      ...(p.seniority ? [`${T.seniority}${p.seniority}`] : []),
      ...(p.jobType ? [`${T.jobType}${p.jobType}`] : []),
    ]),
    f("pay", "fact", `Pay $${p.payMin}k-$${p.payMax}k`, [`${T.pay}${p.payMin}-${p.payMax}`]),
    f("mode", "fact", where(p.mode, p.area), [
      `${T.mode}${p.mode}`,
      `${T.market}${market}`,
      ...(p.area ? [`${T.area}${p.area}`] : []),
      ...(p.timezone ? [`${T.timezone}${p.timezone}`] : []),
    ]),
    ...[...mustLevels].map(([skill, level]) => f(`must-${skill}`, "skill", `Must have ${human(skill)}`, [`${T.must}${skill}:${level}`])),
    ...[...new Set(p.nice)].map(n => f(`nice-${n}`, "skill", `Nice to have ${human(n)}`, [`${T.nice}${n}`])),
    f("open", "fact", "Openings", [`${T.openings}${p.openings}`, `${T.urgency}2`, `${T.sponsors}${p.sponsors ? "yes" : "no"}`], "matchable"),
  ];
  const intent: Intent = { id: p.id, memberId: p.managerId, objective: `Hire: ${p.title}`, category: "professional" as Category, details: JOB_INTENT, horizonDays: 90, status: p.status, createdAt: p.createdAt };
  return { intent, facets };
}

/** A posting back from its rows (the intent and the facets tagged with its id). */
export function postingFromFacts(intent: Intent, facets: readonly Facet[]): JobPosting {
  const tags = facets.filter(f => f.tags.includes(`${T.posting}${intent.id}`)).flatMap(f => f.tags);
  const one = (prefix: string) => tags.find(t => t.startsWith(prefix))?.slice(prefix.length);
  const [payMin, payMax] = (one(T.pay) ?? "0-0").split("-").map(Number) as [number, number];
  const openings = Number(one(T.openings)?.trim() || "1");
  const seniority = one(T.seniority);
  const rawJobType = one(T.jobType);
  const jobType = rawJobType && (JOB_TYPES as readonly string[]).includes(rawJobType) ? rawJobType as BusinessJobType : undefined;
  const timezone = one(T.timezone);
  const updatedAt = Number(one(T.postingUpdatedAt));
  const closedReason = one(T.postingClosedReason);
  const marketRaw = one(T.market);
  const city = marketRaw && isCity(marketRaw) ? marketRaw : undefined;
  return {
    id: intent.id, managerId: intent.memberId, title: intent.objective.replace(/^Hire:\s*/i, ""), family: one(T.family) ?? slug(intent.objective),
    ...(seniority ? { seniority: Number(seniority) } : {}),
    ...(jobType ? { jobType } : {}),
    ...(timezone ? { timezone } : {}),
    openings: Number.isFinite(openings) ? openings : 1, payMin, payMax, mode: (one(T.mode) ?? "onsite") as PeonMode,
    ...(one(T.area) ? { area: one(T.area)! } : {}),
    ...(city ? { city } : {}),
    must: tags.filter(t => t.startsWith(T.must)).map(t => { const [s, l] = t.slice(T.must.length).split(":"); return { skill: s!, level: Number(l ?? 2) }; }),
    nice: tags.filter(t => t.startsWith(T.nice)).map(t => t.slice(T.nice.length)),
    ...(one(T.sponsors) ? { sponsors: one(T.sponsors) === "yes" } : {}),
    ...(intent.status !== "active" && (closedReason === "closed" || closedReason === "filled") ? { closedReason } : {}),
    status: intent.status === "active" ? "active" : "closed",
    createdAt: intent.createdAt, updatedAt: Number.isFinite(updatedAt) ? updatedAt : intent.createdAt,
  };
}

// ------------------------------------------------------------------ seat copy (the peon hooks, service/packs.ts)
/** What the seat copy needs of a job seat, read from the pack input (shareable posting facets only). */
export interface SeatJob { title: string; pay?: string; where?: string; must: { skill: string; level: number }[] }

export function seatJob(input: Pick<EngineInput, "facets" | "intents">, seat: MemberId): SeatJob {
  const intent = input.intents.find(i => i.memberId === seat && (i.details ?? "").startsWith(JOB_INTENT));
  const facets = input.facets.filter(f => f.memberId === seat);
  const tags = facets.flatMap(f => f.tags);
  const pay = tags.find(t => t.startsWith(T.pay))?.slice(T.pay.length).split("-");
  const mode = tags.find(t => t.startsWith(T.mode))?.slice(T.mode.length) as PeonMode | undefined;
  const area = tags.find(t => t.startsWith(T.area))?.slice(T.area.length);
  return {
    title: (intent?.objective ?? "").replace(/^Hire:\s*/i, "") || "a role",
    ...(pay?.length === 2 ? { pay: `$${pay[0]}k-$${pay[1]}k` } : {}), ...(mode ? { where: where(mode, area) } : {}),
    must: tags.filter(t => t.startsWith(T.must)).map(t => { const [s, l] = t.slice(T.must.length).split(":"); return { skill: s!, level: Number(l ?? 2) }; }),
  };
}

/** The must-have checks of a candidate for a seat (claimed or demonstrated levels; never a score). */
export function mustMarks(input: Pick<EngineInput, "facets">, candidate: MemberId, job: SeatJob): { skill: string; met: boolean }[] {
  const level = new Map<string, number>();
  for (const f of input.facets) if (f.memberId === candidate) for (const t of f.tags) {
    const m = /^peon:(?:skill|demonstrated):([^:]+):(\d)$/.exec(t);
    if (m) level.set(m[1]!, Math.max(level.get(m[1]!) ?? 0, Number(m[2])));
  }
  return job.must.map(m => ({ skill: m.skill, met: (level.get(m.skill) ?? -1) >= m.level }));
}

export const SEAT_COPY = {
  candidateProbeFallback: `A verified employer is hiring for a role that fits your search. Want me to put you forward? They see only a short summary, never your name, until they say yes too. ${NEVER_ASKS}`,
  managerProbeFallback: "A candidate for your posting said yes. Want an intro? Reply yes or no. You get their name only if you say yes.",
  hireRelayFallback: (other: string) => `Good news: you and ${other} both said yes to an intro. Write here and I'll pass it on.`,
  candidateProbe: (j: SeatJob) => `A verified employer is hiring: ${j.title}${j.pay ? `, ${j.pay}` : ""}${j.where ? `, ${j.where}` : ""}. Want me to put you forward? They see only a short summary, never your name, until they say yes too. ${NEVER_ASKS}`,
  managerProbe: (j: SeatJob, marks: { skill: string; met: boolean }[], startWeeks?: number) => {
    const met = marks.filter(m => m.met).length;
    const checks = marks.length ? ` Meets ${met} of ${marks.length} must-haves (${marks.map(m => `${human(m.skill)} ${m.met ? "yes" : "no"}`).join(", ")}).` : "";
    const start = startWeeks !== undefined ? ` Can start in ${plural(startWeeks, "week")}.` : "";
    return `A candidate said yes to your ${j.title} post.${checks}${start} Want an intro? Reply yes or no. You get their name only if you say yes.`;
  },
  candidateIntro: (j: SeatJob, manager: string) => `Good news: ${manager}, who is hiring for ${j.title}, said yes too. ${SEAT_RELAY_OPTION} ${NEVER_ASKS}`,
  managerIntro: (j: SeatJob, candidate: string) => `Intro: ${candidate} said yes to your ${j.title} post. ${SEAT_RELAY_OPTION}`,
  warmEmailCandidateIntro: (j: SeatJob, manager: string) =>
    `Good news: ${manager}, who is hiring for ${j.title}, said yes too. I sent a warm email intro so ${manager} can propose a chat. ${NEVER_ASKS}`,
  warmEmailManagerIntro: (j: SeatJob, candidate: string) =>
    `Warm intro sent: ${candidate} said yes to your ${j.title} post. Check your email; you have the ball to reply and propose an intro call.`,
  videoSlotIntro: (j: SeatJob, other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a video intro about ${j.title} on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  cofounderWarmEmailIntro: (other: string) =>
    `Good news: you and ${other} both said yes to a cofounder intro. I sent a warm email intro so you can take it from there.`,
  cofounderVideoSlotIntro: (other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a cofounder video intro on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  cofounderRelayIntro: (other: string) =>
    `Good news: you and ${other} both said yes to a cofounder intro. Write here and I'll pass it on, or ask me to share your number.`,
  workWarmEmailIntro: (other: string) =>
    `Good news: you and ${other} both said yes to an intro. I sent a warm email intro so you can take it from there.`,
  workVideoSlotIntro: (other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a video intro on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  workRelayIntro: (other: string) =>
    `Good news: you and ${other} both said yes to an intro. Write here and I'll pass it on, or ask me to share your number.`,
  workBounceCheck: (j: SeatJob, other: string) =>
    `Quick check: did the intro with ${other} about ${j.title} come through cleanly?`,
  workOutcomeCheckIn: (j: SeatJob, other: string) =>
    `Quick check-in: did you and ${other} connect about ${j.title}, and how did it go? Tell me if anything felt off.`,
  checkIn: (j: SeatJob, other: string) => `Did you and ${other} talk about the ${j.title} role? Tell me how it went, and tell me if anything felt off.`,
  postingClosed: "That job is no longer open, so I've stopped that intro. I'll keep looking for you.",
};

/** The seat of an opportunity, if the engine proposed it for a job seat (participants carry the seat id). */
export function seatIn(participants: readonly MemberId[]): MemberId | undefined { return participants.find(isSeatId); }
export { isSeatId, seatIdOf, seatOwnerOf, postingIdOf };
