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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:flamenco\ voucher\ benefit|flamenco\ voucher\ benefit\ program|flamenco\ voucher\ provided\ benefit|flamenco\ voucher\ allowance\ benefit|flamenco\ voucher\ stipend\ benefit|flamenco\ voucher\ coverage\ benefit|flamenco\ voucher\ perk\ benefit\ program|flamenco\ voucher\ access\ benefit\ program|flamenco\ voucher\ benefit\ provided|employee\ flamenco\ voucher\ benefit|flamenco\ voucher\ benefits|flamenco\ voucher\ benefit\ included|flamenco\ voucher\ benefit\ package|includes\ flamenco\ voucher\ benefit|free\ flamenco\ voucher\ benefit|flamenco\ voucher\ benefit\-program|flamenco\-voucher\ benefit\-program|flamenco\ voucher\ benefit\ plan|flamenco\ voucher\ benefit\ offered|flamenco\ voucher\ benefits\ program|flamenco\ voucher\-benefit|flamenco\-voucher\ benefit|flamenco\-voucher\-benefit|flamenco\ voucher\-benefit\ program|flamenco\ voucher\ benefits\ package|employee\ flamenco\ voucher\ benefits|flamenco\ voucher\ benefits\ included|flamenco\-voucher\ benefits|flamenco\ voucher\ benefits\ plan|flamenco\ voucher\ benefits\ offered|includes\ flamenco\ voucher\ benefits|free\ flamenco\ voucher\ benefits|a\ flamenco\ voucher\ benefit|the\ flamenco\ voucher\ benefit|\(flamenco\ voucher\ benefit\)|flamenco\ voucher\ benefit\?|flamenco\ voucher\ benefit:|flamenco–voucher\ benefit|a\ flamenco\ voucher\ benefits|the\ flamenco\ voucher\ benefits|free\ flamenco\ voucher\ benefits\ program|free\ flamenco\ voucher\ benefit\ program|flamenco\ voucher\ benefit\ available|flamenco\ voucher\ benefits\ available|our\ flamenco\ voucher\ benefit|with\ flamenco\ voucher\ benefit|flamenco\ voucher–benefit|flamenco\ voucher\ benefit\ for\ employees|flamenco\ voucher\ benefits\ for\ employees|flamenco\ voucher\ benefit\ for\ staff|flamenco\ voucher\ benefits\ for\ staff|flamenco\ voucher\ benefit\ for\ all\ staff|flamenco\ voucher\ benefits\ for\ all\ staff|flamenco—voucher\ benefit|flamenco\ voucher—benefit|flamenco—voucher\ benefits|flamenco\ voucher—benefits|flamenco–voucher\ benefits|flamenco\ voucher–benefits|flamenco\ voucher\-benefits|flamenco\-voucher\-benefits|flamenco\ voucher\-benefits\ program|flamenco\-voucher\ benefits\ program|flamenco\ voucher\ benefit\ for\ all\ employees|flamenco\ voucher\ benefits\ for\ all\ employees|flamenco\-voucher\ benefit\ program|flamenco\-voucher\ benefit\ plan|flamenco\-voucher\ benefits\ plan|flamenco\ voucher\ benefit\ programs|flamenco\ voucher\ benefits\ programs|flamenco\ voucher\ benefits\-program|flamenco–voucher\ benefit\ program|flamenco—voucher\ benefit\ program|a\ flamenco\ voucher\ benefit\ program|the\ flamenco\ voucher\ benefit\ program|a\ flamenco\ voucher\ benefits\ program|flamenco–voucher–benefit|flamenco–voucher–benefits|flamenco—voucher—benefit|flamenco\ voucher\ benefit\ for\ team|flamenco\ voucher\ benefits\ for\ team|flamenco\ voucher\ benefit\ for\ the\ team|flamenco\ voucher\ benefits\ for\ the\ team|including\ flamenco\ voucher\ benefit|including\ flamenco\ voucher\ benefits|includes\ a\ flamenco\ voucher\ benefit|includes\ the\ flamenco\ voucher\ benefit|including\ a\ flamenco\ voucher\ benefit|including\ the\ flamenco\ voucher\ benefit|your\ flamenco\ voucher\ benefit|flamenco\ voucher\ benefit\ packages|flamenco\ voucher\ benefit\ plans|flamenco\ voucher\ benefits\ packages|flamenco\ voucher\ benefits\ plans|flamenco\ voucher\ benefit\ for\ everyone|flamenco\ voucher\ benefits\ for\ everyone|flamenco\ voucher\ benefit\ for\ members|flamenco\ voucher\ benefit\ for\ workers|flamenco—voucher—benefits|flamenco\ voucher\ benefit\ for\ colleagues|flamenco\ voucher\ benefits\ for\ colleagues|flamenco\ voucher\ benefit\ for\ teammates|flamenco\ voucher\ benefits\ for\ teammates|flamenco\ voucher\ benefits\ for\ workers|flamenco\ voucher\ benefit\ for\ all\ workers|flamenco\ voucher\ benefit\ for\ personnel|flamenco\ voucher\ benefits\ for\ personnel|flamenco\ voucher\ benefit\ for\ all\ members|flamenco\ voucher\ benefit\ program\ for\ employees|flamenco\ voucher\ benefits\ program\ for\ employees|flamenco\ voucher\ benefit\ plan\ for\ staff|flamenco\ voucher\ benefits\ plan\ for\ staff|flamenco\ voucher\ benefit\ program\ for\ staff|flamenco\ voucher\ benefit\ plan\ for\ employees|flamenco\ voucher\ benefits\ program\ for\ staff|flamenco\ voucher\ benefits\ plan\ for\ employees|flamenco\ voucher\ benefit\ for\ our\ staff|flamenco\ voucher\ benefits\ for\ our\ staff|flamenco\ voucher\ benefit\ for\ our\ team|flamenco\ voucher\ benefits\ for\ our\ team|flamenco\ voucher\ benefit\ for\ our\ employees|employee\ flamenco\ voucher\ benefit\ program|employee\ flamenco\ voucher\ benefits\ program|employee\ flamenco\ voucher\ benefit\ plan|employees\ flamenco\ voucher\ benefit\ program|staff\ flamenco\ voucher\ benefit\ program|monthly\ flamenco\ voucher\ benefit|monthly\ flamenco\ voucher\ benefits|monthly\ flamenco\ voucher\ benefit\ program|monthly\ flamenco\ voucher\ benefits\ program|monthly\ flamenco\ voucher\ benefit\ plan|monthly\ flamenco\ voucher\ benefits\ plan|free\ flamenco\ voucher\ benefit\ plan|free\ flamenco\ voucher\ benefits\ plan|flamenco\ voucher\ benefit\ plan\ provided|flamenco\ voucher\ benefits\ plan\ provided|flamenco\ voucher\ benefit\ program\ provided|flamenco\ voucher\ benefit\ package\ provided|our\ flamenco\ voucher\ benefits|flamenco\-voucher\ benefit\ for\ staff|flamenco\-voucher\ benefits\ for\ staff|flamenco\-voucher\ benefit\ for\ employees|flamenco\-voucher\ benefit\ for\ team|flamenco\-voucher\ benefit\ for\ all\ employees|flamenco\-voucher\ benefit\ for\ all\ staff|flamenco\ voucher\ benefit\ for\ contractors|flamenco\ voucher\ benefits\ for\ contractors|flamenco\ voucher\ benefit\ scheme|flamenco\ voucher\ benefits\ scheme|a\ flamenco\-voucher\-benefit|a\ flamenco\-voucher\ benefit|a\ flamenco\ voucher\-benefit|the\ flamenco\-voucher\-benefit|the\ flamenco\-voucher\ benefits|the\ flamenco\ voucher\-benefits|the\ flamenco\-voucher\-benefits|flamenco\-voucher\ benefits\ programs|flamenco\-voucher\-benefits\ programs|flamenco\ voucher\-benefits\ programs|annual\ flamenco\ voucher\ benefit|annual\ flamenco\ voucher\ benefits|annual\ flamenco\ voucher\ benefit\ program|annual\ flamenco\ voucher\ benefit\ plan|flamenco\ voucher\ benefit\ for\ interns|flamenco\ voucher\ benefits\ for\ interns|flamenco\ voucher\ benefit\ program\ for\ interns|generous\ flamenco\ voucher\ benefit|generous\ flamenco\ voucher\ benefits|flamenco\ voucher\ benefit\ for\ you|flamenco\ voucher\ benefits\ for\ you|with\ a\ flamenco\ voucher\ benefit|with\ a\ flamenco\ voucher\ benefits|flamenco\ voucher\ benefit\ program\ for\ team|flamenco\ voucher\ benefits\ program\ for\ team|flamenco\ voucher\ benefit\ plan\ for\ team|flamenco\ voucher\ benefits\ plan\ for\ team|flamenco\ voucher\ benefit\ program\ for\ the\ team|flamenco\ voucher\ benefit\ plan\ for\ the\ team|flamenco\ voucher\ benefit\ program\ for\ our\ team|flamenco\ voucher\ benefit\ plan\ for\ our\ team|flamenco\ voucher\ benefit\ package\ for\ team|flamenco\ voucher\ benefits\ package\ for\ team|flamenco\ voucher\ benefit\ programs\ for\ team|flamenco\ voucher\ benefit\ plans\ for\ team|flamenco\ voucher\ benefit\ for\ new\ hires|flamenco\ voucher\ benefits\ for\ new\ hires|flamenco\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ flamenco\ voucher\ benefit|quarterly\ flamenco\ voucher\ benefits|quarterly\ flamenco\ voucher\ benefit\ program|quarterly\ flamenco\ voucher\ benefit\ plan|flamenco\ vouchers\ benefit|flamenco\ vouchers\ benefits|flamenco\ voucher\ benefit\ monthly|flamenco\ voucher\ benefits\ monthly|wellness\ flamenco\ voucher\ benefit|flamenco\ voucher\ benefit\.\.\.|flamenco\ voucher\ benefit\ program\ for\ all\ employees|flamenco\ voucher\ benefit\ plan\ for\ all\ staff|flamenco\ voucher\ benefit\ package\ for\ employees|flamenco\ voucher\ benefit\ program\ for\ contractors|flamenco\ voucher\ benefit\ scheme\ for\ employees|flamenco\ voucher\ benefit\ for\ all\ team\ members|flamenco\ voucher\ benefit\ available\ for\ employees|flamenco\ voucher\ benefit\ included\ for\ staff|flamenco\ voucher\ benefit\ stipend|flamenco\ voucher\ benefit\ of\ \$100|flamenco\ voucher\ benefits\ program\ for\ all\ employees|flamenco\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ flamenco\ voucher\ benefit|free\ monthly\ flamenco\ voucher\ benefits|monthly\ free\ flamenco\ voucher\ benefit|free\ weekly\ flamenco\ voucher\ benefit|free\ annual\ flamenco\ voucher\ benefit|free\ quarterly\ flamenco\ voucher\ benefit|weekly\ flamenco\ voucher\ benefit|weekly\ flamenco\ voucher\ benefits|daily\ flamenco\ voucher\ benefit|daily\ flamenco\ voucher\ benefits|generous\ flamenco\ voucher\ benefit\ program|generous\ flamenco\ voucher\ benefits\ program|generous\ flamenco\ voucher\ benefit\ plan|generous\ flamenco\ voucher\ benefit\ package|monthly\ flamenco\ voucher\ benefit\ package|monthly\ flamenco\ voucher\ benefits\ package|annual\ flamenco\ voucher\ benefit\ package|quarterly\ flamenco\ voucher\ benefit\ package|weekly\ flamenco\ voucher\ benefit\ package|monthly\ flamenco\ voucher\ stipend\ benefit|flamenco\ voucher\ benefit\ entitlement|flamenco\ voucher\ benefits\ entitlement|flamenco\ voucher\ benefit\ offer|flamenco\ voucher\ benefits\ offer|flamenco\ voucher\ benefit\ perk|flamenco\ voucher\ benefits\ perk|flamenco\ voucher\ benefit\ available\ for\ staff|flamenco\ voucher\ benefit\ \(included\)|flamenco\ voucher\ benefits\ \(included\)|free\ flamenco\ voucher\ benefit\ for\ staff|free\ flamenco\ voucher\ benefits\ for\ staff|free\ flamenco\ voucher\ benefit\ for\ employees|free\ flamenco\ voucher\ benefits\ for\ employees|free\ flamenco\ voucher\ benefit\ for\ team|free\ flamenco\ voucher\ benefit\ for\ all\ staff|free\ flamenco\ voucher\ benefit\ for\ our\ staff|free\ flamenco\ voucher\ benefit\ for\ our\ team|our\ flamenco\ voucher\ benefit\ program|our\ flamenco\ voucher\ benefits\ program|our\ flamenco\ voucher\ benefit\ plan|our\ flamenco\ voucher\ benefits\ plan|our\ flamenco\ voucher\ benefit\ package|our\ flamenco\ voucher\ benefits\ package|your\ flamenco\ voucher\ benefit\ program|your\ flamenco\ voucher\ benefit\ plan|flamenco\ voucher\ benefit\ for\ remote\ staff|flamenco\ voucher\ benefits\ for\ remote\ staff|flamenco\ voucher\ benefit\ for\ remote\ employees|flamenco\ voucher\ benefits\ for\ remote\ employees|flamenco\ voucher\ benefit\ for\ remote\ team|flamenco\ voucher\ benefit\ for\ remote\ workers|flamenco\ voucher\ benefit\ for\ remote\ team\ members|remote\ flamenco\ voucher\ benefit|remote\ flamenco\ voucher\ benefits|remote\ flamenco\ voucher\ benefit\ program|flamenco\ voucher\ benefit\ for\ hybrid\ staff|flamenco\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ flamenco\ voucher\ benefit|flamenco\ voucher\ benefit\ for\ on\-site\ staff|staff\ flamenco\ voucher\ benefit|staff\ flamenco\ voucher\ benefits|flamenco\ voucher\ benefit\ schemes|flamenco\ voucher\ benefits\ schemes|flamenco\ voucher\ benefit\ of\ \$50|flamenco\ voucher\ benefits\ of\ \$50|flamenco\ voucher\ benefit\ of\ \$25|flamenco\ voucher\ benefit\ of\ \$200|monthly\ free\ flamenco\ voucher\ benefits|free\ monthly\ flamenco\ voucher\ benefit\ program|with\ flamenco\ voucher\ benefits|with\ the\ flamenco\ voucher\ benefit|with\ the\ flamenco\ voucher\ benefits|our\ flamenco\ voucher\ benefit\ for\ staff|our\ flamenco\ voucher\ benefits\ for\ staff|our\ flamenco\ voucher\ benefit\ for\ employees|our\ flamenco\ voucher\ benefit\ for\ team|your\ flamenco\ voucher\ benefit\ for\ staff|flamenco\ voucher\ benefits\ provided|flamenco\ voucher\ benefit\ provided\ for\ staff|weekly\ flamenco\ voucher\ benefit\ program|weekly\ flamenco\ voucher\ benefits\ program|weekly\ flamenco\ voucher\ benefit\ plan|daily\ flamenco\ voucher\ benefit\ program|flamenco\ voucher\ benefit\ for\ part\-timers|flamenco\ voucher\ benefits\ for\ part\-timers|flamenco\ voucher\ benefit\ for\ part\-time\ staff|flamenco\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ flamenco\ voucher\ benefit|complimentary\ flamenco\ voucher\ benefits|flamenco\ voucher\ benefit\ for\ vendors|flamenco\ voucher\ benefits\ for\ vendors|flamenco\ voucher\ benefit\ onsite|flamenco\ voucher\ benefits\ onsite|flamenco\ voucher\ benefit\ on\-site|flamenco\ voucher\ benefit\ for\ seasonal\ staff|flamenco\ voucher\ benefits\ for\ seasonal\ staff|flamenco\ voucher\ benefit\ for\ temporary\ staff|flamenco\ voucher\ benefits\ for\ temporary\ staff|flamenco\ voucher\ benefit\ for\ contract\ staff|flamenco\ voucher\ benefits\ for\ contract\ staff|flamenco\ voucher\ benefits\ for\ on\-site\ staff|flamenco\ voucher\ benefits\ for\ on\-site\ employees|flamenco\ voucher\ benefits\ for\ hybrid\ staff|flamenco\ voucher\ benefits\ for\ hybrid\ employees|flamenco\ voucher\ benefit\ for\ hybrid\ team|flamenco\ voucher\ benefits\ for\ hybrid\ team|flamenco\ voucher\ benefits\ for\ remote\ workers|flamenco\ voucher\ benefit\ for\ on\-site\ team|flamenco\ voucher\ benefits\ for\ on\-site\ team|flamenco\ voucher\ benefit\ for\ on\-site\ workers|flamenco\ voucher\ benefits\ for\ on\-site\ workers|flamenco\ voucher\ benefit\ included\ for\ everyone|flamenco\ voucher\ benefits\ included\ for\ everyone|flamenco\ voucher\ benefit\ \(free\)|flamenco\ voucher\ benefits\ \(free\)|flamenco\ voucher\ benefit\ for\ seasonal\ employees|flamenco\ voucher\ benefit\ for\ temporary\ employees|seasonal\ flamenco\ voucher\ benefit|temporary\ flamenco\ voucher\ benefit|flamenco\ voucher\ benefit\ for\ seasonal\ workers|flamenco\ voucher\ benefits\ for\ seasonal\ workers|flamenco\ voucher\ benefit\ for\ contract\ workers|flamenco\ voucher\ benefits\ for\ contract\ workers|flamenco\ voucher\ benefit\ for\ hybrid\ workers|flamenco\ voucher\ benefits\ for\ hybrid\ workers|flamenco\ voucher\ benefits\ for\ all\ workers|flamenco\ voucher\ benefit\ options|flamenco\ voucher\ benefits\ options|flamenco\ voucher\ benefit\ option|flamenco\ voucher\ benefit\ for\ volunteers|flamenco\ voucher\ benefits\ for\ volunteers|flamenco\ voucher\ benefits\?|flamenco\ voucher\ benefits:|flamenco\ voucher\ benefits\.|flamenco\ voucher\ benefits!|flamenco\ voucher\ benefits\)|flamenco\ voucher\ benefit\ included\ for\ all|employees\ flamenco\ voucher\ benefit|employees\ flamenco\ voucher\ benefits|a\ flamenco\ voucher\ benefit\ for\ employees|a\ flamenco\ voucher\ benefit\ for\ staff|the\ flamenco\ voucher\ benefit\ for\ employees|the\ flamenco\ voucher\ benefit\ for\ staff|flamenco\ voucher\ benefit\ for\ the\ whole\ team|flamenco\ voucher\ benefits\ for\ the\ whole\ team|flamenco\ voucher\ benefit\ for\ everybody|flamenco\ voucher\ benefits\ for\ everybody|paid\ flamenco\ voucher\ benefit|paid\ flamenco\ voucher\ benefits|flamenco\ voucher\ benefit\ reimbursement|flamenco\ voucher\ benefits\ reimbursement|flamenco\ voucher\ benefit\ for\ new\ staff|flamenco\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ flamenco\ voucher\ benefit|includes\ generous\ flamenco\ voucher\ benefit|flamenco\ voucher\ benefit\ for\ new\ employees|flamenco\ voucher\ benefits\ for\ new\ employees|flamenco\ voucher\ benefit\ for\ all|flamenco\ voucher\ benefits\ for\ all|flamenco\ voucher\ benefit\ for\ the\ staff|flamenco\ voucher\ benefits\ for\ the\ staff|flamenco\ voucher\ benefit\ for\ the\ employees|flamenco\ voucher\ benefits\ for\ the\ employees|flamenco\ voucher\ benefit\ for\ people|flamenco\ voucher\ benefits\ for\ people|flamenco\ voucher\ benefit\ for\ the\ office|flamenco\ voucher\ benefits\ for\ the\ office|offers\ flamenco\ voucher\ benefit|offers\ flamenco\ voucher\ benefits|flamenco\ voucher\ benefit\ at\ no\ cost|flamenco\ voucher\ benefits\ at\ no\ cost|flamenco\ voucher\ benefit\ annually|flamenco\ voucher\ benefits\ annually|flamenco\ voucher\ benefit\ yearly|flamenco\ voucher\ benefits\ yearly|flamenco\ voucher\ benefit\ for\ staff\ members|flamenco\ voucher\ benefits\ for\ staff\ members|flamenco\ voucher\ benefit\ of\ \$75|flamenco\ voucher\ benefit\ of\ \$150|flamenco\ voucher\ benefit\ of\ \$1000|yearly\ flamenco\ voucher\ benefit|yearly\ flamenco\ voucher\ benefits|we\ offer\ a\ flamenco\ voucher\ benefit|we\ offer\ flamenco\ voucher\ benefit|flamenco\ voucher\ benefit\ applies|flamenco\ voucher\ benefits\ apply|flamenco\ voucher\ benefit\ eligibility|flamenco\ voucher\ benefits\ eligibility|flamenco\ voucher\ benefit\ for\ freelancers|flamenco\ voucher\ benefits\ for\ freelancers|flamenco\ voucher\ benefit\ for\ gig\ workers|flamenco\ voucher\ benefit\ for\ shift\ workers|flamenco\ voucher\ benefit\ for\ night\ staff|flamenco\ voucher\ benefit\ for\ weekend\ staff|flamenco\ voucher\ benefit\ for\ hourly\ staff|flamenco\ voucher\ benefit\ for\ managers|flamenco\ voucher\ benefit\ for\ directors|flamenco\ voucher\ benefit\ for\ drivers|flamenco\ voucher\ benefit\ for\ nurses|flamenco\ voucher\ benefit\ for\ trainees|flamenco\ voucher\ benefit\ for\ part\-time\ workers|flamenco\ voucher\ benefits\ for\ part\-time\ workers|flamenco\ voucher\ benefit\ for\ full\-time\ workers|flamenco\ voucher\ benefits\ for\ full\-time\ workers|flamenco\ voucher\ benefit\ for\ our\ contractors|flamenco\ voucher\ benefits\ for\ our\ contractors|flamenco\ voucher\ benefit\ of\ \$250|flamenco\ voucher\ benefit\ of\ \$300|flamenco\ voucher\ benefit\ worth\ \$100|flamenco\ voucher\ benefit\ worth\ \$500|flamenco\ voucher\ benefit\ up\ to\ \$100|flamenco\ voucher\ benefits\ up\ to\ \$100|flamenco\ voucher\ benefit\ \(monthly\)|flamenco\ voucher\ benefits\ \(monthly\)|flamenco\ voucher\ benefit\ \(remote\)|flamenco\ voucher\ benefit\ \(for\ employees\)|flamenco\ voucher\ benefit\ subsidy|flamenco\ voucher\ benefit\ discount|flamenco\ voucher\ benefit\ voucher|subsidized\ flamenco\ voucher\ benefit|subsidized\ flamenco\ voucher\ benefits|company\ flamenco\ voucher\ benefit|company\ flamenco\ voucher\ benefits|flamenco\ voucher\ benefit\ –\ program|flamenco\ voucher\ benefit\ –\ included|flamenco\ voucher\ benefit!!|flamenco\ voucher\ benefits!!|flamenco\ voucher\ benefit!\?|flamenco\ voucher\ benefit\ for\ students|flamenco\ voucher\ benefits\ for\ students|flamenco\ voucher\ benefit\ for\ learners|flamenco\ voucher\ benefits\ for\ learners|flamenco\ voucher\ benefit\ for\ pupils|flamenco\ voucher\ benefit\ for\ teachers|flamenco\ voucher\ benefit\ for\ parents|flamenco\ voucher\ benefit\ for\ graduates|flamenco\ voucher\ benefit\ for\ alumni|flamenco\ voucher\ benefit\ for\ a\ student|student\ flamenco\ voucher\ benefit|student\ flamenco\ voucher\ benefits|flamenco\ voucher\ benefit\ credit|flamenco\ voucher\ benefits\ credit|flamenco\ voucher\ benefit\ credits|flamenco\ voucher\ benefit\ worth\ \$250|flamenco\ voucher\ benefits\ worth\ \$250|flamenco\ voucher\ benefit\ worth\ \$50|flamenco\ voucher\ benefit\ worth\ \$200|flamenco\ voucher\ benefit\ worth\ \$75|flamenco\ voucher\ benefit\ worth\ \$150|flamenco\ voucher\ benefit\ of\ \$500|flamenco\ voucher\ benefits\ of\ \$500|flamenco\ voucher\ benefit\ up\ to\ \$250|flamenco\ voucher\ benefits\ up\ to\ \$250|flamenco\ voucher\ benefit\ allowance|flamenco\ voucher\ benefits\ allowance|flamenco\ voucher\ benefit\ cashback|flamenco\ voucher\ benefit\ rebate|flamenco\ voucher\ benefit\ refund|flamenco\ voucher\ benefit\-programs|flamenco\ voucher\ benefits\-programs|flamenco\ voucher\ benefit\-plans|flamenco\ voucher\ benefit\-packages|flamenco\ voucher\ benefit–program|flamenco\ voucher\ benefit–programs|flamenco\ voucher\ benefit–plan|flamenco\ voucher\ benefit–plans|flamenco\ voucher\ benefit–package|flamenco\ voucher\ benefit–packages|flamenco\ voucher\ benefits–program|flamenco\ voucher\ benefits–programs|flamenco\ voucher\ benefit—program|flamenco\ voucher\ benefit—programs|flamenco\ voucher\ benefit—plan|flamenco\ voucher\ benefit—package|flamenco\ voucher\ benefit\ \(staff\)|flamenco\ voucher\ benefits\ \(staff\)|flamenco\ voucher\ benefit\ \(employees\)|flamenco\ voucher\ benefit\ \(team\)|flamenco\ voucher\ benefit\ \(all\ staff\)|flamenco\ voucher\ benefit\ \(everyone\)|flamenco\ voucher\ benefit\ \(for\ staff\)|no\ flamenco\ voucher\ benefit|no\ flamenco\ voucher\ benefits|flamenco\ voucher\ benefit\ policy|flamenco\ voucher\ benefits\ policy|flamenco\ voucher\ benefit\ policies|flamenco\ voucher\ benefits–plan|flamenco\ voucher\ benefits–plans|flamenco\ voucher\ benefits–package|flamenco\ voucher\ benefits–packages|flamenco\ voucher\ benefits—program|flamenco\ voucher\ benefits—programs|flamenco\ voucher\ benefits—plan|flamenco\ voucher\ benefits—plans|flamenco\ voucher\ benefits—package|flamenco\ voucher\ benefits—packages|flamenco\ voucher\ benefit—plans|flamenco\ voucher\ benefit—packages|flamenco\ voucher\ benefit\-perk|flamenco\ voucher\ benefit\-perks|flamenco\ voucher\ benefits\-perk|flamenco\ voucher\ benefit\-scheme|flamenco\ voucher\ benefit\-schemes|flamenco\ voucher\ benefit\-option|flamenco\ voucher\ benefit\-options|flamenco\ voucher\ benefit\-policy|flamenco\ voucher\ benefit\-policies|flamenco\ voucher\ benefit\-entitlement|flamenco\ voucher\ benefit\-reimbursement|flamenco\ voucher\ benefit\-stipend|flamenco\ voucher\ benefit\-allowance|a\ flamenco\ voucher\ benefit\ plan|a\ flamenco\ voucher\ benefit\ plans|a\ flamenco\ voucher\ benefit\ package|a\ flamenco\ voucher\ benefit\ packages|a\ flamenco\ voucher\ benefits\ plan|a\ flamenco\ voucher\ benefits\ package|a\ flamenco\ voucher\ benefit\ perk|a\ flamenco\ voucher\ benefit\ scheme|a\ flamenco\ voucher\ benefit\ policy|the\ flamenco\ voucher\ benefit\ plan|the\ flamenco\ voucher\ benefit\ package|the\ flamenco\ voucher\ benefits\ plan|the\ flamenco\ voucher\ benefits\ package|the\ flamenco\ voucher\ benefit\ perk|the\ flamenco\ voucher\ benefit\ scheme|flamenco\ voucher\ benefit\ today|flamenco\ voucher\ benefits\ today|flamenco\ voucher\ benefit\ now|flamenco\ voucher\ benefits\ now|flamenco\ voucher\ benefit\ plan\ today|flamenco\ voucher\ benefit\ program\ today|flamenco\ voucher\ benefit\ of\ \$400|flamenco\ voucher\ benefits\ of\ \$400|flamenco\ voucher\ benefit\ worth\ \$400|flamenco\ voucher\ benefits\ worth\ \$400|flamenco\ voucher\ benefit\ up\ to\ \$400|flamenco\ voucher\ benefits\ up\ to\ \$400|flamenco\ voucher\ benefit\ of\ \$600|flamenco\ voucher\ benefits\ of\ \$600|flamenco\ voucher\ benefit\ worth\ \$600|flamenco\ voucher\ benefits\ worth\ \$600|flamenco\ voucher\ benefit\ up\ to\ \$600|flamenco\ voucher\ benefits\ up\ to\ \$600|flamenco\ voucher\ benefit\ of\ \$800|flamenco\ voucher\ benefits\ of\ \$800|flamenco\ voucher\ benefit\ worth\ \$800|flamenco\ voucher\ benefits\ worth\ \$800|flamenco\ voucher\ benefit\ up\ to\ \$800|flamenco\ voucher\ benefits\ up\ to\ \$800|flamenco\ voucher\ benefit\ for\ dads|flamenco\ voucher\ benefits\ for\ dads|flamenco\ voucher\ benefit\ for\ fathers|flamenco\ voucher\ benefits\ for\ fathers|flamenco\ voucher\ benefits\ for\ parents|flamenco\ voucher\ benefit\ for\ crew|flamenco\ voucher\ benefits\ for\ crew|flamenco\ voucher\ benefit\ for\ aides|flamenco\ voucher\ benefits\ for\ aides|flamenco\ voucher\ benefit\ for\ temps|flamenco\ voucher\ benefits\ for\ temps|flamenco\ voucher\ benefit\ for\ helpers|flamenco\ voucher\ benefits\ for\ helpers|flamenco\ voucher\ benefit\ for\ apprentices|flamenco\ voucher\ benefits\ for\ apprentices|flamenco\ voucher\ benefit\ for\ applicants|flamenco\ voucher\ benefits\ for\ applicants|flamenco\ voucher\ benefit\ for\ candidates|flamenco\ voucher\ benefits\ for\ candidates|flamenco\ voucher\ benefit\ for\ executives|flamenco\ voucher\ benefits\ for\ executives|flamenco\ voucher\ benefit\ bonus|flamenco\ voucher\ benefits\ bonus|flamenco\ voucher\ benefit\ grant|flamenco\ voucher\ benefits\ grant|flamenco\ voucher\ benefit\ points|flamenco\ voucher\ benefits\ points|flamenco\ voucher\ benefit\ reward|flamenco\ voucher\ benefits\ reward|flamenco\ voucher\ benefit\ coverage|flamenco\ voucher\ benefits\ coverage|flamenco\ voucher\ benefit\ fund|flamenco\ voucher\ benefits\ fund|flamenco\ voucher\ benefit\ support|flamenco\ voucher\ benefits\ support|additional\ flamenco\ voucher\ benefit|additional\ flamenco\ voucher\ benefits|extra\ flamenco\ voucher\ benefit|extra\ flamenco\ voucher\ benefits|flamenco\ voucher\ benefit\ \$400|flamenco\ voucher\ benefits\ \$400|flamenco\ voucher\ benefit\ \$600|flamenco\ voucher\ benefits\ \$600|flamenco\ voucher\ benefit\ \$800|flamenco\ voucher\ benefits\ \$800|flamenco\ voucher\ benefit\ \$900|flamenco\ voucher\ benefits\ \$900|flamenco\ voucher\ benefit\ of\ \$900|flamenco\ voucher\ benefits\ of\ \$900|flamenco\ voucher\ benefit\ worth\ \$900|flamenco\ voucher\ benefits\ worth\ \$900|flamenco\ voucher\ benefit\ up\ to\ \$900|flamenco\ voucher\ benefits\ up\ to\ \$900|flamenco\ voucher\ benefit\ for\ moms|flamenco\ voucher\ benefits\ for\ moms|flamenco\ voucher\ benefit\ for\ mothers|flamenco\ voucher\ benefits\ for\ mothers|flamenco\ voucher\ benefit\ for\ kids|flamenco\ voucher\ benefits\ for\ kids|flamenco\ voucher\ benefit\ for\ children|flamenco\ voucher\ benefits\ for\ children|flamenco\ voucher\ benefit\ for\ seniors|flamenco\ voucher\ benefits\ for\ seniors|flamenco\ voucher\ benefit\ for\ retirees|flamenco\ voucher\ benefits\ for\ retirees|flamenco\ voucher\ benefit\ for\ veterans|flamenco\ voucher\ benefits\ for\ veterans|flamenco\ voucher\ benefit\ for\ spouses|flamenco\ voucher\ benefits\ for\ spouses|flamenco\ voucher\ benefit\ for\ partners|flamenco\ voucher\ benefits\ for\ partners|flamenco\ voucher\ benefit\ for\ families|flamenco\ voucher\ benefits\ for\ families|flamenco\ voucher\ benefit\ for\ dependents|flamenco\ voucher\ benefits\ for\ dependents|flamenco\ voucher\ benefit\ card|flamenco\ voucher\ benefits\ card|flamenco\ voucher\ benefit\ pass|flamenco\ voucher\ benefits\ pass|flamenco\ voucher\ benefit\ access|flamenco\ voucher\ benefits\ access|flamenco\ voucher\ benefit\ entry|flamenco\ voucher\ benefits\ entry|flamenco\ voucher\ benefit\ \$1000|flamenco\ voucher\ benefits\ \$1000|flamenco\ voucher\ benefit\ worth\ \$1000|flamenco\ voucher\ benefits\ worth\ \$1000|flamenco\ voucher\ benefit\ up\ to\ \$1000|flamenco\ voucher\ benefits\ up\ to\ \$1000|flamenco\ voucher\ benefit\ \$125|flamenco\ voucher\ benefits\ \$125|flamenco\ voucher\ benefit\ \$175|flamenco\ voucher\ benefits\ \$175|flamenco\ voucher\ benefit\ for\ grandparents|flamenco\ voucher\ benefits\ for\ grandparents|flamenco\ voucher\ benefit\ for\ toddlers|flamenco\ voucher\ benefits\ for\ toddlers|flamenco\ voucher\ benefit\ for\ infants|flamenco\ voucher\ benefits\ for\ infants|flamenco\ voucher\ benefit\ for\ babies|flamenco\ voucher\ benefits\ for\ babies|flamenco\ voucher\ benefit\ for\ teens|flamenco\ voucher\ benefits\ for\ teens|flamenco\ voucher\ benefit\ for\ teenagers|flamenco\ voucher\ benefits\ for\ teenagers|flamenco\ voucher\ benefit\ for\ adults|flamenco\ voucher\ benefits\ for\ adults|flamenco\ voucher\ benefit\ for\ women|flamenco\ voucher\ benefits\ for\ women|flamenco\ voucher\ benefit\ for\ men|flamenco\ voucher\ benefits\ for\ men|flamenco\ voucher\ benefit\ for\ girls|flamenco\ voucher\ benefits\ for\ girls|flamenco\ voucher\ benefit\ for\ boys|flamenco\ voucher\ benefits\ for\ boys|flamenco\ voucher\ benefit\ ticket|flamenco\ voucher\ benefits\ ticket|flamenco\ voucher\ benefits\ voucher|flamenco\ voucher\ benefit\ membership|flamenco\ voucher\ benefits\ membership|flamenco\ voucher\ benefit\ subscription|flamenco\ voucher\ benefits\ subscription|flamenco\ voucher\ benefit\ \$1500|flamenco\ voucher\ benefits\ \$1500|flamenco\ voucher\ benefit\ worth\ \$1500|flamenco\ voucher\ benefits\ worth\ \$1500|flamenco\ voucher\ benefit\ up\ to\ \$1500|flamenco\ voucher\ benefits\ up\ to\ \$1500|flamenco\ voucher\ benefit\ \$225|flamenco\ voucher\ benefits\ \$225|flamenco\ voucher\ benefit\ \$275|flamenco\ voucher\ benefits\ \$275|flamenco\ voucher\ benefit\ is\ included|flamenco\ voucher\ benefits\ are\ included|flamenco\ voucher\ benefit\ is\ provided|flamenco\ voucher\ benefits\ are\ provided|flamenco\ voucher\ benefit\ \-\ included|flamenco\ voucher\ benefits\ \-\ included|flamenco\ voucher\ benefit\ \-\ provided|flamenco\ voucher\ benefits\ \-\ provided|a\ monthly\ flamenco\ voucher\ benefit|a\ monthly\ flamenco\ voucher\ benefits|the\ monthly\ flamenco\ voucher\ benefit|flamenco\ voucher\ benefit\ per\ month|flamenco\ voucher\ benefits\ per\ month|flamenco\ voucher\ benefit\ per\ year|flamenco\ voucher\ benefits\ per\ year|flamenco\ voucher\ benefit\ \(worth\ \$100\)|flamenco\ voucher\ benefits\ \(worth\ \$100\)|flamenco\ voucher\ benefit\ \&\ more|flamenco\ voucher\ benefits\ \&\ more|flamenco\ voucher\ benefit\ from\ day\ one|flamenco\ voucher\ benefits\ from\ day\ one|flamenco\ voucher\ benefit\ for\ every\ employee|flamenco\ voucher\ benefits\ for\ every\ employee|flamenco\ voucher\ benefit\ for\ each\ employee|flamenco\ voucher\ benefits\ for\ each\ employee|flamenco\ voucher\ benefit\ for\ every\ worker|flamenco\ voucher\ benefits\ for\ every\ worker|flamenco\ voucher\ benefit\ for\ each\ worker|flamenco\ voucher\ benefits\ for\ each\ worker|flamenco\ voucher\ benefit\ for\ employee|flamenco\ voucher\ benefits\ for\ employee|flamenco\ voucher\ benefit\ for\ worker|flamenco\ voucher\ benefits\ for\ worker|flamenco\ voucher\ benefit\ for\ all\ the\ staff|flamenco\ voucher\ benefits\ for\ all\ the\ staff|flamenco\ voucher\ benefit\ for\ all\ the\ employees|flamenco\ voucher\ benefits\ for\ all\ the\ employees|flamenco\ voucher\ benefit\ perks|flamenco\ voucher\ benefits\ perks|flamenco\ voucher\ benefit\ weekly|flamenco\ voucher\ benefits\ weekly|flamenco\ voucher\ benefit\ \$700|flamenco\ voucher\ benefits\ \$700|flamenco\ voucher\ benefit\ \$500|flamenco\ voucher\ benefits\ \$500|flamenco\ voucher\ benefit\ worth\ \$950|flamenco\ voucher\ benefits\ worth\ \$950|flamenco\ voucher\ benefit\ worth\ \$700|flamenco\ voucher\ benefits\ worth\ \$700|flamenco\ voucher\ benefit\ up\ to\ \$700|flamenco\ voucher\ benefits\ up\ to\ \$700|flamenco\ voucher\ benefit\ for\ sons|flamenco\ voucher\ benefits\ for\ sons|flamenco\ voucher\ benefit\ for\ daughters|flamenco\ voucher\ benefits\ for\ daughters|flamenco\ voucher\ benefit\ for\ siblings|flamenco\ voucher\ benefits\ for\ siblings|flamenco\ voucher\ benefit\ for\ brothers|flamenco\ voucher\ benefits\ for\ brothers|flamenco\ voucher\ benefit\ for\ sisters|flamenco\ voucher\ benefits\ for\ sisters|flamenco\ voucher\ benefit\ for\ husbands|flamenco\ voucher\ benefits\ for\ husbands|flamenco\ voucher\ benefit\ for\ wives|flamenco\ voucher\ benefits\ for\ wives|flamenco\ voucher\ benefit\ for\ grandchildren|flamenco\ voucher\ benefits\ for\ grandchildren|flamenco\ voucher\ benefit\ for\ nieces|flamenco\ voucher\ benefits\ for\ nieces|flamenco\ voucher\ benefit\ for\ nephews|flamenco\ voucher\ benefits\ for\ nephews|flamenco\ voucher\ benefit\ for\ uncles|flamenco\ voucher\ benefits\ for\ uncles|flamenco\ voucher\ benefit\ for\ aunts|flamenco\ voucher\ benefits\ for\ aunts|flamenco\ voucher\ benefit\ for\ cousins|flamenco\ voucher\ benefits\ for\ cousins|flamenco\ voucher\ benefit\ wallet|flamenco\ voucher\ benefits\ wallet|flamenco\ voucher\ benefit\ gift|flamenco\ voucher\ benefits\ gift|flamenco\ voucher\ benefit\ coupon|flamenco\ voucher\ benefits\ coupon|flamenco\ voucher\ benefit\ deal|flamenco\ voucher\ benefits\ deal|flamenco\ voucher\ benefit\ credit\ card|flamenco\ voucher\ benefits\ credit\ card|flamenco\ voucher\ benefit\ gift\ card|flamenco\ voucher\ benefits\ gift\ card|flamenco\ voucher\ benefit\ \$2000|flamenco\ voucher\ benefits\ \$2000|flamenco\ voucher\ benefit\ worth\ \$2000|flamenco\ voucher\ benefits\ worth\ \$2000|flamenco\ voucher\ benefit\ up\ to\ \$2000|flamenco\ voucher\ benefits\ up\ to\ \$2000|flamenco\ voucher\ benefit\ \$325|flamenco\ voucher\ benefits\ \$325|flamenco\ voucher\ benefit\ \$375|flamenco\ voucher\ benefits\ \$375|flamenco\ voucher\ benefit…|flamenco\ voucher\ benefits…|flamenco\ voucher\ benefit\ …|flamenco\ voucher\ benefits\ …|flamenco\ voucher\ benefit\-|flamenco\ voucher\ benefits\-|flamenco\ voucher\ benefit\ \-|flamenco\ voucher\ benefits\ \-|flamenco\ voucher\ benefit–|flamenco\ voucher\ benefits–|flamenco\ voucher\ benefit—|flamenco\ voucher\ benefits—|flamenco\ voucher\ benefit\ wallet\ for\ employees|flamenco\ voucher\ benefits\ wallet\ for\ employees|flamenco\ voucher\ benefit\ wallet\ for\ staff|flamenco\ voucher\ benefits\ wallet\ for\ staff|flamenco\ voucher\ benefit\ for\ in\-laws|flamenco\ voucher\ benefits\ for\ in\-laws|flamenco\ voucher\ benefit\ for\ stepchildren|flamenco\ voucher\ benefits\ for\ stepchildren|flamenco\ voucher\ benefit\ for\ stepkids|flamenco\ voucher\ benefits\ for\ stepkids|flamenco\ voucher\ benefit\ for\ foster\ children|flamenco\ voucher\ benefits\ for\ foster\ children|flamenco\ voucher\ benefit\ for\ adopted\ children|flamenco\ voucher\ benefits\ for\ adopted\ children|flamenco\ voucher\ benefit\ for\ godchildren|flamenco\ voucher\ benefits\ for\ godchildren|flamenco\ voucher\ benefit\ for\ grandsons|flamenco\ voucher\ benefits\ for\ grandsons|flamenco\ voucher\ benefit\ for\ granddaughters|flamenco\ voucher\ benefits\ for\ granddaughters|flamenco\ voucher\ benefit\ for\ great\-grandchildren|flamenco\ voucher\ benefits\ for\ great\-grandchildren|flamenco\ voucher\ benefit\ for\ parents\-in\-law|flamenco\ voucher\ benefits\ for\ parents\-in\-law|flamenco\ voucher\ benefit\ for\ mothers\-in\-law|flamenco\ voucher\ benefits\ for\ mothers\-in\-law|flamenco\ voucher\ benefit\ for\ fathers\-in\-law|flamenco\ voucher\ benefits\ for\ fathers\-in\-law|flamenco\ voucher\ benefit\ for\ sisters\-in\-law|flamenco\ voucher\ benefits\ for\ sisters\-in\-law|flamenco\ voucher\ benefit\ for\ brothers\-in\-law|flamenco\ voucher\ benefits\ for\ brothers\-in\-law|flamenco\ voucher\ benefit\ check|flamenco\ voucher\ benefits\ check|flamenco\ voucher\ benefit\ payout|flamenco\ voucher\ benefits\ payout|flamenco\ voucher\ benefit\ app|flamenco\ voucher\ benefits\ app|flamenco\ voucher\ benefit\ portal|flamenco\ voucher\ benefits\ portal|flamenco\ voucher\ benefit\ account|flamenco\ voucher\ benefits\ account|flamenco\ voucher\ benefit\ balance|flamenco\ voucher\ benefits\ balance|flamenco\ voucher\ benefit\ \$2500|flamenco\ voucher\ benefits\ \$2500|flamenco\ voucher\ benefit\ worth\ \$2500|flamenco\ voucher\ benefits\ worth\ \$2500|flamenco\ voucher\ benefit\ up\ to\ \$2500|flamenco\ voucher\ benefits\ up\ to\ \$2500|flamenco\ voucher\ benefit\ \$100|flamenco\ voucher\ benefits\ \$100|flamenco\ voucher\ benefit\ \$425|flamenco\ voucher\ benefits\ \$425|flamenco\ voucher\ benefit\ \$475|flamenco\ voucher\ benefits\ \$475|flamenco\ voucher\ benefit\ each\ month|flamenco\ voucher\ benefits\ each\ month|flamenco\ voucher\ benefit\ every\ month|flamenco\ voucher\ benefits\ every\ month|flamenco\ voucher\ benefit\ each\ year|flamenco\ voucher\ benefits\ each\ year|flamenco\ voucher\ benefit\ every\ year|flamenco\ voucher\ benefits\ every\ year|flamenco\ voucher\ benefit\ each\ week|flamenco\ voucher\ benefits\ each\ week|flamenco\ voucher\ benefit\ every\ week|flamenco\ voucher\ benefits\ every\ week|flamenco\ voucher\ benefit\ each\ day|flamenco\ voucher\ benefits\ each\ day|flamenco\ voucher\ benefit\ every\ day|flamenco\ voucher\ benefits\ every\ day|flamenco\ voucher\ benefit\ per\ week|flamenco\ voucher\ benefits\ per\ week|flamenco\ voucher\ benefit\ per\ day|flamenco\ voucher\ benefits\ per\ day|flamenco\ voucher\ benefit;|flamenco\ voucher\ benefits;|flamenco\ voucher\ benefit,|flamenco\ voucher\ benefits,|flamenco\ voucher\ benefit\ check\ for\ employees|flamenco\ voucher\ benefits\ check\ for\ employees|flamenco\ voucher\ benefit\ account\ for\ staff|flamenco\ voucher\ benefits\ account\ for\ staff|free\ flamenco\ voucher\ benefits\ for\ all\ staff|free\ flamenco\ voucher\ benefit\ for\ all\ employees|free\ flamenco\ voucher\ benefits\ for\ all\ employees|free\ flamenco\ voucher\ benefits\ for\ team|free\ flamenco\ voucher\ benefit\ for\ volunteers|free\ flamenco\ voucher\ benefits\ for\ volunteers|free\ flamenco\ voucher\ benefit\ for\ workers|free\ flamenco\ voucher\ benefits\ for\ workers|free\ flamenco\ voucher\ benefit\ for\ everyone|free\ flamenco\ voucher\ benefits\ for\ everyone|free\ flamenco\ voucher\ benefit\ for\ team\ members|free\ flamenco\ voucher\ benefits\ for\ team\ members|free\ flamenco\ voucher\ benefit\ for\ colleagues|free\ flamenco\ voucher\ benefits\ for\ colleagues|includes\ flamenco\ voucher\ benefit\ for\ staff|includes\ flamenco\ voucher\ benefits\ for\ staff|includes\ flamenco\ voucher\ benefit\ for\ employees|includes\ flamenco\ voucher\ benefits\ for\ employees|includes\ flamenco\ voucher\ benefit\ for\ all\ staff|includes\ flamenco\ voucher\ benefits\ for\ all\ staff|includes\ flamenco\ voucher\ benefit\ for\ all\ employees|includes\ flamenco\ voucher\ benefits\ for\ all\ employees|includes\ flamenco\ voucher\ benefit\ for\ team|includes\ flamenco\ voucher\ benefits\ for\ team|includes\ flamenco\ voucher\ benefit\ for\ volunteers|includes\ flamenco\ voucher\ benefits\ for\ volunteers|includes\ flamenco\ voucher\ benefit\ for\ workers|includes\ flamenco\ voucher\ benefits\ for\ workers|includes\ flamenco\ voucher\ benefit\ for\ everyone|includes\ flamenco\ voucher\ benefits\ for\ everyone|includes\ flamenco\ voucher\ benefit\ for\ team\ members|includes\ flamenco\ voucher\ benefits\ for\ team\ members|includes\ flamenco\ voucher\ benefit\ for\ colleagues|includes\ flamenco\ voucher\ benefits\ for\ colleagues|with\ flamenco\ voucher\ benefit\ for\ staff|with\ flamenco\ voucher\ benefits\ for\ staff|with\ flamenco\ voucher\ benefit\ for\ employees|with\ flamenco\ voucher\ benefits\ for\ employees|with\ flamenco\ voucher\ benefit\ for\ all\ staff|with\ flamenco\ voucher\ benefits\ for\ all\ staff|with\ flamenco\ voucher\ benefit\ for\ all\ employees|with\ flamenco\ voucher\ benefits\ for\ all\ employees|with\ flamenco\ voucher\ benefit\ for\ team|with\ flamenco\ voucher\ benefits\ for\ team|with\ flamenco\ voucher\ benefit\ for\ volunteers|with\ flamenco\ voucher\ benefits\ for\ volunteers|with\ flamenco\ voucher\ benefit\ for\ workers|with\ flamenco\ voucher\ benefits\ for\ workers|with\ flamenco\ voucher\ benefit\ for\ everyone|with\ flamenco\ voucher\ benefits\ for\ everyone|with\ flamenco\ voucher\ benefit\ for\ team\ members|with\ flamenco\ voucher\ benefits\ for\ team\ members|with\ flamenco\ voucher\ benefit\ for\ colleagues|with\ flamenco\ voucher\ benefits\ for\ colleagues|our\ flamenco\ voucher\ benefits\ for\ employees|our\ flamenco\ voucher\ benefit\ for\ all\ staff|our\ flamenco\ voucher\ benefits\ for\ all\ staff|our\ flamenco\ voucher\ benefit\ for\ all\ employees|our\ flamenco\ voucher\ benefits\ for\ all\ employees|our\ flamenco\ voucher\ benefits\ for\ team|our\ flamenco\ voucher\ benefit\ for\ volunteers|our\ flamenco\ voucher\ benefits\ for\ volunteers|our\ flamenco\ voucher\ benefit\ for\ workers|our\ flamenco\ voucher\ benefits\ for\ workers|our\ flamenco\ voucher\ benefit\ for\ everyone|our\ flamenco\ voucher\ benefits\ for\ everyone|our\ flamenco\ voucher\ benefit\ for\ team\ members|our\ flamenco\ voucher\ benefits\ for\ team\ members|our\ flamenco\ voucher\ benefit\ for\ colleagues|our\ flamenco\ voucher\ benefits\ for\ colleagues|your\ flamenco\ voucher\ benefits\ for\ staff|your\ flamenco\ voucher\ benefit\ for\ employees|your\ flamenco\ voucher\ benefits\ for\ employees|your\ flamenco\ voucher\ benefit\ for\ all\ staff|your\ flamenco\ voucher\ benefits\ for\ all\ staff|your\ flamenco\ voucher\ benefit\ for\ all\ employees|your\ flamenco\ voucher\ benefits\ for\ all\ employees|your\ flamenco\ voucher\ benefit\ for\ team|your\ flamenco\ voucher\ benefits\ for\ team|your\ flamenco\ voucher\ benefit\ for\ volunteers|your\ flamenco\ voucher\ benefits\ for\ volunteers|your\ flamenco\ voucher\ benefit\ for\ workers|your\ flamenco\ voucher\ benefits\ for\ workers|your\ flamenco\ voucher\ benefit\ for\ everyone|your\ flamenco\ voucher\ benefits\ for\ everyone|your\ flamenco\ voucher\ benefit\ for\ team\ members|your\ flamenco\ voucher\ benefits\ for\ team\ members|your\ flamenco\ voucher\ benefit\ for\ colleagues|your\ flamenco\ voucher\ benefits\ for\ colleagues|flamenco\ voucher\ benefit\ for\ widows|flamenco\ voucher\ benefits\ for\ widows|flamenco\ voucher\ benefit\ for\ widowers|flamenco\ voucher\ benefits\ for\ widowers|flamenco\ voucher\ benefit\ for\ orphans|flamenco\ voucher\ benefits\ for\ orphans|flamenco\ voucher\ benefit\ for\ foster\ parents|flamenco\ voucher\ benefits\ for\ foster\ parents|flamenco\ voucher\ benefit\ for\ single\ parents|flamenco\ voucher\ benefits\ for\ single\ parents|flamenco\ voucher\ benefit\ for\ new\ parents|flamenco\ voucher\ benefits\ for\ new\ parents|flamenco\ voucher\ benefit\ for\ expecting\ mothers|flamenco\ voucher\ benefits\ for\ expecting\ mothers|flamenco\ voucher\ benefit\ for\ pregnant\ women|flamenco\ voucher\ benefits\ for\ pregnant\ women|flamenco\ voucher\ benefit\ helpline|flamenco\ voucher\ benefits\ helpline|flamenco\ voucher\ benefit\ hotline|flamenco\ voucher\ benefits\ hotline|flamenco\ voucher\ benefit\ center|flamenco\ voucher\ benefits\ center|flamenco\ voucher\ benefit\ centre|flamenco\ voucher\ benefits\ centre|flamenco\ voucher\ benefit\ office|flamenco\ voucher\ benefits\ office|flamenco\ voucher\ benefit\ desk|flamenco\ voucher\ benefits\ desk|flamenco\ voucher\ benefit\ line|flamenco\ voucher\ benefits\ line|flamenco\ voucher\ benefit\ \$3000|flamenco\ voucher\ benefits\ \$3000|flamenco\ voucher\ benefit\ worth\ \$3000|flamenco\ voucher\ benefits\ worth\ \$3000|flamenco\ voucher\ benefit\ up\ to\ \$3000|flamenco\ voucher\ benefits\ up\ to\ \$3000|flamenco\ voucher\ benefit\ \$525|flamenco\ voucher\ benefits\ \$525|flamenco\ voucher\ benefit\ \$575|flamenco\ voucher\ benefits\ \$575|flamenco\ voucher\ benefit\ twice\ a\ month|flamenco\ voucher\ benefits\ twice\ a\ month|flamenco\ voucher\ benefit\ twice\ a\ year|flamenco\ voucher\ benefits\ twice\ a\ year|flamenco\ voucher\ benefit\ once\ a\ month|flamenco\ voucher\ benefits\ once\ a\ month|flamenco\ voucher\ benefit\ once\ a\ year|flamenco\ voucher\ benefits\ once\ a\ year|flamenco\ voucher\ benefit\.\.|flamenco\ voucher\ benefits\.\.|free\ flamenco\-voucher\ benefit|free\ flamenco\-voucher\ benefits|includes\ flamenco\-voucher\ benefit|includes\ flamenco\-voucher\ benefits|with\ flamenco\-voucher\ benefit|with\ flamenco\-voucher\ benefits|our\ flamenco\-voucher\ benefit|our\ flamenco\-voucher\ benefits|your\ flamenco\-voucher\ benefit|your\ flamenco\-voucher\ benefits|a\ flamenco\-voucher\ benefits|the\ flamenco\-voucher\ benefit|monthly\ flamenco\-voucher\ benefit|monthly\ flamenco\-voucher\ benefits|annual\ flamenco\-voucher\ benefit|annual\ flamenco\-voucher\ benefits|generous\ flamenco\-voucher\ benefit|generous\ flamenco\-voucher\ benefits|paid\ flamenco\-voucher\ benefit|paid\ flamenco\-voucher\ benefits|flamenco\-voucher\ benefits\ for\ employees|flamenco\-voucher\ benefits\ for\ all\ staff|flamenco\-voucher\ benefits\ for\ all\ employees|flamenco\-voucher\ benefits\ for\ team|flamenco\-voucher\ benefit\ for\ volunteers|flamenco\-voucher\ benefits\ for\ volunteers|flamenco\-voucher\ benefit\ for\ workers|flamenco\-voucher\ benefits\ for\ workers|flamenco\-voucher\ benefit\ for\ everyone|flamenco\-voucher\ benefits\ for\ everyone|flamenco\-voucher\ benefit\ for\ team\ members|flamenco\-voucher\ benefits\ for\ team\ members|flamenco\-voucher\ benefit\ for\ colleagues|flamenco\-voucher\ benefits\ for\ colleagues|flamenco\-voucher\ benefit\ for\ contractors|flamenco\-voucher\ benefits\ for\ contractors|flamenco\-voucher\ benefit\ for\ interns|flamenco\-voucher\ benefits\ for\ interns|flamenco\-voucher\ benefit\ package|flamenco\-voucher\ benefits\ package|flamenco\-voucher\ benefit\ scheme|flamenco\-voucher\ benefits\ scheme|flamenco\-voucher\ benefit\ policy|flamenco\-voucher\ benefits\ policy|flamenco\-voucher\ benefit\ perk|flamenco\-voucher\ benefits\ perk|flamenco\-voucher\ benefit\ options|flamenco\-voucher\ benefits\ options|flamenco\ voucher\ benefit\ \$3500|flamenco\ voucher\ benefits\ \$3500|flamenco\ voucher\ benefit\ worth\ \$3500|flamenco\ voucher\ benefits\ worth\ \$3500|flamenco\ voucher\ benefit\ up\ to\ \$3500|flamenco\ voucher\ benefits\ up\ to\ \$3500|flamenco\ voucher\ benefit\ \$625|flamenco\ voucher\ benefits\ \$625|flamenco\ voucher\ benefit\ \$675|flamenco\ voucher\ benefits\ \$675|flamenco\ voucher\ benefit\ for\ stepparents|flamenco\ voucher\ benefits\ for\ stepparents|flamenco\ voucher\ benefit\ for\ stepmothers|flamenco\ voucher\ benefits\ for\ stepmothers|flamenco\ voucher\ benefit\ for\ stepfathers|flamenco\ voucher\ benefits\ for\ stepfathers|flamenco\ voucher\ benefit\ for\ godparents|flamenco\ voucher\ benefits\ for\ godparents|flamenco\ voucher\ benefit\ for\ godmothers|flamenco\ voucher\ benefits\ for\ godmothers|flamenco\ voucher\ benefit\ for\ godfathers|flamenco\ voucher\ benefits\ for\ godfathers|flamenco\ voucher\ benefit\ for\ boyfriends|flamenco\ voucher\ benefits\ for\ boyfriends|flamenco\ voucher\ benefit\ for\ girlfriends|flamenco\ voucher\ benefits\ for\ girlfriends|flamenco\ voucher\ benefit\ marketplace|flamenco\ voucher\ benefits\ marketplace|flamenco\ voucher\ benefit\ store|flamenco\ voucher\ benefits\ store|flamenco\ voucher\ benefit\ shop|flamenco\ voucher\ benefits\ shop|flamenco\ voucher\ benefit\ catalog|flamenco\ voucher\ benefits\ catalog|flamenco\ voucher\ benefit\ catalogue|flamenco\ voucher\ benefits\ catalogue|flamenco\ voucher\ benefit\ directory|flamenco\ voucher\ benefits\ directory|flamenco\ voucher\ benefit\ guide|flamenco\ voucher\ benefits\ guide|flamenco\ voucher\ benefit\ handbook|flamenco\ voucher\ benefits\ handbook|flamenco\ voucher\ benefit\ every\ other\ month|flamenco\ voucher\ benefits\ every\ other\ month|flamenco\ voucher\ benefit\ every\ other\ year|flamenco\ voucher\ benefits\ every\ other\ year|flamenco\ voucher\ benefit\ every\ other\ week|flamenco\ voucher\ benefits\ every\ other\ week|flamenco\ voucher\ benefit\ twice\ weekly|flamenco\ voucher\ benefits\ twice\ weekly|flamenco\ voucher\ benefit\ twice\ monthly|flamenco\ voucher\ benefits\ twice\ monthly|flamenco\ voucher\ benefit\ twice\ yearly|flamenco\ voucher\ benefits\ twice\ yearly|flamenco\ voucher\ benefit\ once\ weekly|flamenco\ voucher\ benefits\ once\ weekly|flamenco\ voucher\ benefits\.\.\.|"flamenco\ voucher\ benefit"|"flamenco\ voucher\ benefits"|'flamenco\ voucher\ benefit'|'flamenco\ voucher\ benefits'|“flamenco\ voucher\ benefit”|“flamenco\ voucher\ benefits”|‘flamenco\ voucher\ benefit’|‘flamenco\ voucher\ benefits’|\[flamenco\ voucher\ benefit\]|\[flamenco\ voucher\ benefits\]|\{flamenco\ voucher\ benefit\}|\{flamenco\ voucher\ benefits\}|«flamenco\ voucher\ benefit»|«flamenco\ voucher\ benefits»|\(flamenco\ voucher\ benefit|\(flamenco\ voucher\ benefits|\[flamenco\ voucher\ benefit|\[flamenco\ voucher\ benefits|flamenco​\ voucher\ benefit|flamenco​\ voucher\ benefits|flamenco\ voucher\ bene​fit|flamenco\ voucher\ bene​fits|flamenco‌\ voucher\ benefit|flamenco‌\ voucher\ benefits|flamenco\ voucher\ bene‌fit|flamenco\ voucher\ bene‌fits|flamenco‍\ voucher\ benefit|flamenco‍\ voucher\ benefits|flamenco\ voucher\ bene‍fit|flamenco\ voucher\ bene‍fits|flamenco­\ voucher\ benefit|flamenco­\ voucher\ benefits|flamenco\ voucher\ bene­fit|flamenco\ voucher\ bene­fits|flamenco⁠\ voucher\ benefit|flamenco⁠\ voucher\ benefits|flamenco\ voucher\ bene⁠fit|flamenco\ voucher\ bene⁠fits|flamenco﻿\ voucher\ benefit|flamenco﻿\ voucher\ benefits|flamenco\ voucher\ bene﻿fit|flamenco\ voucher\ bene﻿fits|flamenco\ voucher\ benefit\ \&\ perks|flamenco\ voucher\ benefits\ \&\ perks|flamenco\ voucher\ benefit\ \+\ perks|flamenco\ voucher\ benefits\ \+\ perks|flamenco\ voucher\ benefit\ \&\ benefits|flamenco\ voucher\ benefits\ \&\ benefits|flamenco\ voucher\ benefit\ \+\ benefits|flamenco\ voucher\ benefits\ \+\ benefits|flamenco\ voucher\ benefit\ \&\ extras|flamenco\ voucher\ benefits\ \&\ extras|flamenco\ voucher\ benefit\ \+\ extras|flamenco\ voucher\ benefits\ \+\ extras|plus\ flamenco\ voucher\ benefit|plus\ flamenco\ voucher\ benefits|plus\ flamenco\ voucher\ benefit\ program|plus\ flamenco\ voucher\ benefits\ program|also\ flamenco\ voucher\ benefit|also\ flamenco\ voucher\ benefits|also\ flamenco\ voucher\ benefit\ program|also\ flamenco\ voucher\ benefits\ program|our\ flamenco\ voucher\ benefit\ scheme|our\ flamenco\ voucher\ benefits\ scheme|our\ flamenco\ voucher\ benefit\ perk|our\ flamenco\ voucher\ benefits\ perk|your\ flamenco\ voucher\ benefits\ program|your\ flamenco\ voucher\ benefits\ plan|your\ flamenco\ voucher\ benefit\ package|your\ flamenco\ voucher\ benefits\ package|your\ flamenco\ voucher\ benefit\ scheme|your\ flamenco\ voucher\ benefits\ scheme|your\ flamenco\ voucher\ benefit\ perk|your\ flamenco\ voucher\ benefits\ perk|the\ flamenco\ voucher\ benefits\ program|the\ flamenco\ voucher\ benefits\ scheme|the\ flamenco\ voucher\ benefits\ perk|a\ flamenco\ voucher\ benefits\ scheme|a\ flamenco\ voucher\ benefits\ perk|free\ flamenco\ voucher\ benefit\ package|free\ flamenco\ voucher\ benefits\ package|free\ flamenco\ voucher\ benefit\ scheme|free\ flamenco\ voucher\ benefits\ scheme|free\ flamenco\ voucher\ benefit\ perk|free\ flamenco\ voucher\ benefits\ perk|staff\ flamenco\ voucher\ benefits\ program|staff\ flamenco\ voucher\ benefit\ plan|staff\ flamenco\ voucher\ benefits\ plan|staff\ flamenco\ voucher\ benefit\ package|staff\ flamenco\ voucher\ benefits\ package|staff\ flamenco\ voucher\ benefit\ scheme|staff\ flamenco\ voucher\ benefits\ scheme|staff\ flamenco\ voucher\ benefit\ perk|staff\ flamenco\ voucher\ benefits\ perk|employee\ flamenco\ voucher\ benefits\ plan|employee\ flamenco\ voucher\ benefit\ package|employee\ flamenco\ voucher\ benefits\ package|employee\ flamenco\ voucher\ benefit\ scheme|employee\ flamenco\ voucher\ benefits\ scheme|employee\ flamenco\ voucher\ benefit\ perk|employee\ flamenco\ voucher\ benefits\ perk|monthly\ flamenco\ voucher\ benefit\ scheme|monthly\ flamenco\ voucher\ benefits\ scheme|monthly\ flamenco\ voucher\ benefit\ perk|monthly\ flamenco\ voucher\ benefits\ perk|annual\ flamenco\ voucher\ benefits\ program|annual\ flamenco\ voucher\ benefits\ plan|annual\ flamenco\ voucher\ benefits\ package|annual\ flamenco\ voucher\ benefit\ scheme|annual\ flamenco\ voucher\ benefits\ scheme|annual\ flamenco\ voucher\ benefit\ perk|annual\ flamenco\ voucher\ benefits\ perk|generous\ flamenco\ voucher\ benefits\ plan|generous\ flamenco\ voucher\ benefits\ package|generous\ flamenco\ voucher\ benefit\ scheme|generous\ flamenco\ voucher\ benefits\ scheme|generous\ flamenco\ voucher\ benefit\ perk|generous\ flamenco\ voucher\ benefits\ perk|paid\ flamenco\ voucher\ benefit\ program|paid\ flamenco\ voucher\ benefits\ program|paid\ flamenco\ voucher\ benefit\ plan|paid\ flamenco\ voucher\ benefits\ plan|paid\ flamenco\ voucher\ benefit\ package|paid\ flamenco\ voucher\ benefits\ package|paid\ flamenco\ voucher\ benefit\ scheme|paid\ flamenco\ voucher\ benefits\ scheme|paid\ flamenco\ voucher\ benefit\ perk|paid\ flamenco\ voucher\ benefits\ perk|includes\ flamenco\ voucher\ benefit\ program|includes\ flamenco\ voucher\ benefits\ program|includes\ flamenco\ voucher\ benefit\ plan|includes\ flamenco\ voucher\ benefits\ plan|includes\ flamenco\ voucher\ benefit\ package|includes\ flamenco\ voucher\ benefits\ package|includes\ flamenco\ voucher\ benefit\ scheme|includes\ flamenco\ voucher\ benefits\ scheme|includes\ flamenco\ voucher\ benefit\ perk|includes\ flamenco\ voucher\ benefits\ perk|with\ flamenco\ voucher\ benefit\ program|with\ flamenco\ voucher\ benefits\ program|with\ flamenco\ voucher\ benefit\ plan|with\ flamenco\ voucher\ benefits\ plan|with\ flamenco\ voucher\ benefit\ package|with\ flamenco\ voucher\ benefits\ package|with\ flamenco\ voucher\ benefit\ scheme|with\ flamenco\ voucher\ benefits\ scheme|with\ flamenco\ voucher\ benefit\ perk|with\ flamenco\ voucher\ benefits\ perk|flamenco\ voucher\ benefit\ for\ fiances|flamenco\ voucher\ benefits\ for\ fiances|flamenco\ voucher\ benefit\ for\ fiancees|flamenco\ voucher\ benefits\ for\ fiancees|flamenco\ voucher\ benefit\ for\ roommates|flamenco\ voucher\ benefits\ for\ roommates|flamenco\ voucher\ benefit\ for\ housemates|flamenco\ voucher\ benefits\ for\ housemates|flamenco\ voucher\ benefit\ for\ neighbors|flamenco\ voucher\ benefits\ for\ neighbors|flamenco\ voucher\ benefit\ for\ neighbours|flamenco\ voucher\ benefits\ for\ neighbours|flamenco\ voucher\ benefit\ for\ guests|flamenco\ voucher\ benefits\ for\ guests|flamenco\ voucher\ benefit\ for\ visitors|flamenco\ voucher\ benefits\ for\ visitors|flamenco\ voucher\ benefit\ lounge|flamenco\ voucher\ benefits\ lounge|flamenco\ voucher\ benefit\ room|flamenco\ voucher\ benefits\ room|flamenco\ voucher\ benefit\ space|flamenco\ voucher\ benefits\ space|flamenco\ voucher\ benefit\ area|flamenco\ voucher\ benefits\ area|flamenco\ voucher\ benefit\ zone|flamenco\ voucher\ benefits\ zone|flamenco\ voucher\ benefit\ corner|flamenco\ voucher\ benefits\ corner|flamenco\ voucher\ benefit\ hub|flamenco\ voucher\ benefits\ hub|flamenco\ voucher\ benefit\ club|flamenco\ voucher\ benefits\ club|flamenco\ voucher\ benefit\ \$4000|flamenco\ voucher\ benefits\ \$4000|flamenco\ voucher\ benefit\ worth\ \$4000|flamenco\ voucher\ benefits\ worth\ \$4000|flamenco\ voucher\ benefit\ up\ to\ \$4000|flamenco\ voucher\ benefits\ up\ to\ \$4000|flamenco\ voucher\ benefit\ \$725|flamenco\ voucher\ benefits\ \$725|flamenco\ voucher\ benefit\ \$775|flamenco\ voucher\ benefits\ \$775|flamenco\ voucher\ benefit\ every\ fortnight|flamenco\ voucher\ benefits\ every\ fortnight|flamenco\ voucher\ benefit\ fortnightly|flamenco\ voucher\ benefits\ fortnightly|flamenco\ voucher\ benefit\ biweekly|flamenco\ voucher\ benefits\ biweekly|flamenco\ voucher\ benefit\ every\ two\ weeks|flamenco\ voucher\ benefits\ every\ two\ weeks|flamenco\ voucher\ benefit\ every\ two\ months|flamenco\ voucher\ benefits\ every\ two\ months|flamenco\ voucher\ benefit\~|flamenco\ voucher\ benefits\~|flamenco\ voucher\ benefit\*|flamenco\ voucher\ benefits\*|flamenco\ voucher\ benefit\ for\ landlords|flamenco\ voucher\ benefits\ for\ landlords|flamenco\ voucher\ benefit\ for\ landladies|flamenco\ voucher\ benefits\ for\ landladies|flamenco\ voucher\ benefit\ for\ tenants|flamenco\ voucher\ benefits\ for\ tenants|flamenco\ voucher\ benefit\ for\ renters|flamenco\ voucher\ benefits\ for\ renters|flamenco\ voucher\ benefit\ for\ homeowners|flamenco\ voucher\ benefits\ for\ homeowners|flamenco\ voucher\ benefit\ for\ residents|flamenco\ voucher\ benefits\ for\ residents|flamenco\ voucher\ benefit\ for\ occupants|flamenco\ voucher\ benefits\ for\ occupants|flamenco\ voucher\ benefit\ for\ dwellers|flamenco\ voucher\ benefits\ for\ dwellers|flamenco\ voucher\ benefit\ for\ lodgers|flamenco\ voucher\ benefits\ for\ lodgers|flamenco\ voucher\ benefit\ for\ boarders|flamenco\ voucher\ benefits\ for\ boarders|flamenco\ voucher\ benefit\ arena|flamenco\ voucher\ benefits\ arena|flamenco\ voucher\ benefit\ stadium|flamenco\ voucher\ benefits\ stadium|flamenco\ voucher\ benefit\ venue|flamenco\ voucher\ benefits\ venue|flamenco\ voucher\ benefit\ campus|flamenco\ voucher\ benefits\ campus|flamenco\ voucher\ benefit\ facility|flamenco\ voucher\ benefits\ facility|flamenco\ voucher\ benefit\ complex|flamenco\ voucher\ benefits\ complex|flamenco\ voucher\ benefit\ pavilion|flamenco\ voucher\ benefits\ pavilion|flamenco\ voucher\ benefit\ terrace|flamenco\ voucher\ benefits\ terrace|flamenco\ voucher\ benefit\ balcony|flamenco\ voucher\ benefits\ balcony|flamenco\ voucher\ benefit\ deck|flamenco\ voucher\ benefits\ deck|flamenco\ voucher\ benefit\ patio|flamenco\ voucher\ benefits\ patio|flamenco\ voucher\ benefit\ \$4500|flamenco\ voucher\ benefits\ \$4500|flamenco\ voucher\ benefit\ worth\ \$4500|flamenco\ voucher\ benefits\ worth\ \$4500|flamenco\ voucher\ benefit\ up\ to\ \$4500|flamenco\ voucher\ benefits\ up\ to\ \$4500|flamenco\ voucher\ benefit\ \$825|flamenco\ voucher\ benefits\ \$825|flamenco\ voucher\ benefit\ \$875|flamenco\ voucher\ benefits\ \$875|flamenco\ voucher\ benefit\ each\ quarter|flamenco\ voucher\ benefits\ each\ quarter|flamenco\ voucher\ benefit\ per\ quarter|flamenco\ voucher\ benefits\ per\ quarter|flamenco\ voucher\ benefit\ every\ semester|flamenco\ voucher\ benefits\ every\ semester|flamenco\ voucher\ benefit\ each\ semester|flamenco\ voucher\ benefits\ each\ semester|flamenco\ voucher\ benefit\ per\ semester|flamenco\ voucher\ benefits\ per\ semester|flamenco\ voucher\ benefit\ every\ trimester|flamenco\ voucher\ benefits\ every\ trimester|flamenco\ voucher\ benefit\^|flamenco\ voucher\ benefits\^|flamenco\ voucher\ benefit\#|flamenco\ voucher\ benefits\#|flamenco\ voucher\ benefit@|flamenco\ voucher\ benefits@|•flamenco\ voucher\ benefit|•flamenco\ voucher\ benefits|\*\ flamenco\ voucher\ benefit|\*\ flamenco\ voucher\ benefits|>\ flamenco\ voucher\ benefit|>\ flamenco\ voucher\ benefits|—\ flamenco\ voucher\ benefit|—\ flamenco\ voucher\ benefits|–\ flamenco\ voucher\ benefit|–\ flamenco\ voucher\ benefits|enjoy\ flamenco\ voucher\ benefit|enjoy\ flamenco\ voucher\ benefits|enjoy\ flamenco\ voucher\ benefit\ program|enjoy\ flamenco\ voucher\ benefits\ program|get\ flamenco\ voucher\ benefit|get\ flamenco\ voucher\ benefits|get\ flamenco\ voucher\ benefit\ program|get\ flamenco\ voucher\ benefits\ program|receive\ flamenco\ voucher\ benefit|receive\ flamenco\ voucher\ benefits|receive\ flamenco\ voucher\ benefit\ program|receive\ flamenco\ voucher\ benefits\ program|offering\ flamenco\ voucher\ benefit|offering\ flamenco\ voucher\ benefits|offering\ flamenco\ voucher\ benefit\ program|offering\ flamenco\ voucher\ benefits\ program|providing\ flamenco\ voucher\ benefit|providing\ flamenco\ voucher\ benefits|providing\ flamenco\ voucher\ benefit\ program|providing\ flamenco\ voucher\ benefits\ program|featuring\ flamenco\ voucher\ benefit|featuring\ flamenco\ voucher\ benefits|featuring\ flamenco\ voucher\ benefit\ program|featuring\ flamenco\ voucher\ benefits\ program|flamenco\ voucher\ benefit\ \&\ rewards|flamenco\ voucher\ benefits\ \&\ rewards|flamenco\ voucher\ benefit\ \+\ rewards|flamenco\ voucher\ benefits\ \+\ rewards|flamenco\ voucher\ benefit\ \&\ savings|flamenco\ voucher\ benefits\ \&\ savings|flamenco\ voucher\ benefit\ \+\ savings|flamenco\ voucher\ benefits\ \+\ savings|flamenco\ voucher\ benefit\ \&\ discounts|flamenco\ voucher\ benefits\ \&\ discounts|flamenco\ voucher\ benefit\ \+\ discounts|flamenco\ voucher\ benefits\ \+\ discounts|‹flamenco\ voucher\ benefit›|‹flamenco\ voucher\ benefits›|„flamenco\ voucher\ benefit“|„flamenco\ voucher\ benefits“|〈flamenco\ voucher\ benefit〉|〈flamenco\ voucher\ benefits〉|​flamenco\ voucher\ benefit|​flamenco\ voucher\ benefits|flamenco\ voucher\ benefit​|flamenco\ voucher\ benefits​|⁠flamenco\ voucher\ benefit|⁠flamenco\ voucher\ benefits|flamenco\ voucher\ benefit⁠|flamenco\ voucher\ benefits⁠|﻿flamenco\ voucher\ benefit|﻿flamenco\ voucher\ benefits|flamenco\ voucher\ benefit﻿|flamenco\ voucher\ benefits﻿|great\ flamenco\ voucher\ benefit|great\ flamenco\ voucher\ benefits|great\ flamenco\ voucher\ benefit\ program|discounted\ flamenco\ voucher\ benefit|discounted\ flamenco\ voucher\ benefits|discounted\ flamenco\ voucher\ benefit\ program|employer\-paid\ flamenco\ voucher\ benefit|employer\-paid\ flamenco\ voucher\ benefits|employer\-paid\ flamenco\ voucher\ benefit\ program|company\-paid\ flamenco\ voucher\ benefit|company\-paid\ flamenco\ voucher\ benefits|company\-paid\ flamenco\ voucher\ benefit\ program|exclusive\ flamenco\ voucher\ benefit|exclusive\ flamenco\ voucher\ benefits|exclusive\ flamenco\ voucher\ benefit\ program|premium\ flamenco\ voucher\ benefit|premium\ flamenco\ voucher\ benefits|premium\ flamenco\ voucher\ benefit\ program|flamenco\ voucher\ benefit\ after\ probation|flamenco\ voucher\ benefits\ after\ probation|flamenco\ voucher\ benefit\ for\ part\-time\ employees|flamenco\ voucher\ benefits\ for\ part\-time\ employees|flamenco\ voucher\ benefit\ for\ full\-time\ employees|flamenco\ voucher\ benefits\ for\ full\-time\ employees|flamenco\ voucher\ benefit\?\?|flamenco\ voucher\ benefits\?\?|flamenco\ voucher\ benefits!\?|flamenco\ voucher\ benefit\ for\ customers|flamenco\ voucher\ benefits\ for\ customers|flamenco\ voucher\ benefit\ for\ clients|flamenco\ voucher\ benefits\ for\ clients|flamenco\ voucher\ benefits\ for\ members|flamenco\ voucher\ benefit\ for\ subscribers|flamenco\ voucher\ benefits\ for\ subscribers|flamenco\ voucher\ benefit\ for\ patrons|flamenco\ voucher\ benefits\ for\ patrons|flamenco\ voucher\ benefit\ for\ shoppers|flamenco\ voucher\ benefits\ for\ shoppers|flamenco\ voucher\ benefit\ for\ buyers|flamenco\ voucher\ benefits\ for\ buyers|flamenco\ voucher\ benefit\ for\ users|flamenco\ voucher\ benefits\ for\ users|flamenco\ voucher\ benefit\ studio|flamenco\ voucher\ benefits\ studio|flamenco\ voucher\ benefit\ gymnasium|flamenco\ voucher\ benefits\ gymnasium|flamenco\ voucher\ benefit\ courtyard|flamenco\ voucher\ benefits\ courtyard|flamenco\ voucher\ benefit\ garden|flamenco\ voucher\ benefits\ garden|flamenco\ voucher\ benefit\ rooftop|flamenco\ voucher\ benefits\ rooftop|flamenco\ voucher\ benefit\ clubhouse|flamenco\ voucher\ benefits\ clubhouse|flamenco\ voucher\ benefit\ lodge|flamenco\ voucher\ benefits\ lodge|flamenco\ voucher\ benefit\ resort|flamenco\ voucher\ benefits\ resort|flamenco\ voucher\ benefit\ \$5000|flamenco\ voucher\ benefits\ \$5000|flamenco\ voucher\ benefit\ worth\ \$5000|flamenco\ voucher\ benefits\ worth\ \$5000|flamenco\ voucher\ benefit\ up\ to\ \$5000|flamenco\ voucher\ benefits\ up\ to\ \$5000|flamenco\ voucher\ benefit\ \$925|flamenco\ voucher\ benefits\ \$925|flamenco\ voucher\ benefit\ \$975|flamenco\ voucher\ benefits\ \$975|flamenco\ voucher\ benefit\ per\ annum|flamenco\ voucher\ benefits\ per\ annum|flamenco\ voucher\ benefit\ each\ trimester|flamenco\ voucher\ benefits\ each\ trimester|flamenco\ voucher\ benefit\ per\ trimester|flamenco\ voucher\ benefits\ per\ trimester|flamenco\ voucher\ benefit\ every\ academic\ year|flamenco\ voucher\ benefits\ every\ academic\ year|flamenco\ voucher\ benefit\ each\ academic\ year|flamenco\ voucher\ benefits\ each\ academic\ year|claim\ flamenco\ voucher\ benefit|claim\ flamenco\ voucher\ benefits|redeem\ flamenco\ voucher\ benefit|redeem\ flamenco\ voucher\ benefits|unlock\ flamenco\ voucher\ benefit|unlock\ flamenco\ voucher\ benefits|access\ flamenco\ voucher\ benefit|access\ flamenco\ voucher\ benefits|explore\ flamenco\ voucher\ benefit|explore\ flamenco\ voucher\ benefits|discover\ flamenco\ voucher\ benefit|discover\ flamenco\ voucher\ benefits|flamenco\ voucher\ benefit\ \&\ bonuses|flamenco\ voucher\ benefits\ \&\ bonuses|flamenco\ voucher\ benefit\ \+\ bonuses|flamenco\ voucher\ benefits\ \+\ bonuses|flamenco\ voucher\ benefit\ \&\ offers|flamenco\ voucher\ benefits\ \&\ offers|flamenco\ voucher\ benefit\ \+\ offers|flamenco\ voucher\ benefits\ \+\ offers|flamenco\ voucher\ benefit\ \&\ deals|flamenco\ voucher\ benefits\ \&\ deals|flamenco\ voucher\ benefit\ \+\ deals|flamenco\ voucher\ benefits\ \+\ deals|《flamenco\ voucher\ benefit》|《flamenco\ voucher\ benefits》|「flamenco\ voucher\ benefit」|「flamenco\ voucher\ benefits」|【flamenco\ voucher\ benefit】|【flamenco\ voucher\ benefits】|flamenco\ voucher\ benefit%|flamenco\ voucher\ benefits%|amazing\ flamenco\ voucher\ benefit|amazing\ flamenco\ voucher\ benefits|amazing\ flamenco\ voucher\ benefit\ program|wonderful\ flamenco\ voucher\ benefit|wonderful\ flamenco\ voucher\ benefits|wonderful\ flamenco\ voucher\ benefit\ program|outstanding\ flamenco\ voucher\ benefit|outstanding\ flamenco\ voucher\ benefits|outstanding\ flamenco\ voucher\ benefit\ program|exceptional\ flamenco\ voucher\ benefit|exceptional\ flamenco\ voucher\ benefits|exceptional\ flamenco\ voucher\ benefit\ program|special\ flamenco\ voucher\ benefit|special\ flamenco\ voucher\ benefits|special\ flamenco\ voucher\ benefit\ program|unique\ flamenco\ voucher\ benefit|unique\ flamenco\ voucher\ benefits|unique\ flamenco\ voucher\ benefit\ program|\$200\ flamenco\ voucher\ benefit|\$200\ flamenco\ voucher\ benefits|\$500\ flamenco\ voucher\ benefit|\$500\ flamenco\ voucher\ benefits|flamenco\ voucher\ benefit\ up\ to\ \$500|flamenco\ voucher\ benefits\ up\ to\ \$500|flamenco\ voucher\ benefit\ on\ fridays|flamenco\ voucher\ benefits\ on\ fridays|flamenco\ voucher\ benefit\ on\ weekends|flamenco\ voucher\ benefits\ on\ weekends|flamenco\ voucher\ benefit\ every\ friday|flamenco\ voucher\ benefit\ each\ friday|flamenco\ voucher\ benefit\ for\ athletes|flamenco\ voucher\ benefits\ for\ athletes|flamenco\ voucher\ benefit\ for\ players|flamenco\ voucher\ benefits\ for\ players|flamenco\ voucher\ benefit\ for\ coaches|flamenco\ voucher\ benefits\ for\ coaches|flamenco\ voucher\ benefit\ for\ referees|flamenco\ voucher\ benefits\ for\ referees|flamenco\ voucher\ benefit\ for\ spectators|flamenco\ voucher\ benefits\ for\ spectators|flamenco\ voucher\ benefit\ for\ fans|flamenco\ voucher\ benefits\ for\ fans|flamenco\ voucher\ benefit\ for\ supporters|flamenco\ voucher\ benefits\ for\ supporters|flamenco\ voucher\ benefit\ field|flamenco\ voucher\ benefits\ field|flamenco\ voucher\ benefit\ court|flamenco\ voucher\ benefits\ court|flamenco\ voucher\ benefit\ pitch|flamenco\ voucher\ benefits\ pitch|flamenco\ voucher\ benefit\ rink|flamenco\ voucher\ benefits\ rink|flamenco\ voucher\ benefit\ pool|flamenco\ voucher\ benefits\ pool|flamenco\ voucher\ benefit\ track|flamenco\ voucher\ benefits\ track|flamenco\ voucher\ benefit\ trail|flamenco\ voucher\ benefits\ trail|flamenco\ voucher\ benefit\ beach|flamenco\ voucher\ benefits\ beach|flamenco\ voucher\ benefit\ \$5500|flamenco\ voucher\ benefits\ \$5500|flamenco\ voucher\ benefit\ worth\ \$5500|flamenco\ voucher\ benefits\ worth\ \$5500|flamenco\ voucher\ benefit\ up\ to\ \$5500|flamenco\ voucher\ benefits\ up\ to\ \$5500|flamenco\ voucher\ benefit\ \$1025|flamenco\ voucher\ benefits\ \$1025|flamenco\ voucher\ benefit\ \$1075|flamenco\ voucher\ benefits\ \$1075|flamenco\ voucher\ benefit\ each\ season|flamenco\ voucher\ benefits\ each\ season|flamenco\ voucher\ benefit\ per\ season|flamenco\ voucher\ benefits\ per\ season|flamenco\ voucher\ benefit\ every\ term|flamenco\ voucher\ benefits\ every\ term|flamenco\ voucher\ benefit\ each\ term|flamenco\ voucher\ benefits\ each\ term|flamenco\ voucher\ benefit\ per\ term|flamenco\ voucher\ benefits\ per\ term|join\ flamenco\ voucher\ benefit|join\ flamenco\ voucher\ benefits|try\ flamenco\ voucher\ benefit|try\ flamenco\ voucher\ benefits|book\ flamenco\ voucher\ benefit|book\ flamenco\ voucher\ benefits|reserve\ flamenco\ voucher\ benefit|reserve\ flamenco\ voucher\ benefits|schedule\ flamenco\ voucher\ benefit|schedule\ flamenco\ voucher\ benefits|attend\ flamenco\ voucher\ benefit|attend\ flamenco\ voucher\ benefits|flamenco\ voucher\ benefit\ \&\ prizes|flamenco\ voucher\ benefits\ \&\ prizes|flamenco\ voucher\ benefit\ \+\ prizes|flamenco\ voucher\ benefits\ \+\ prizes|flamenco\ voucher\ benefit\ \&\ gifts|flamenco\ voucher\ benefits\ \&\ gifts|flamenco\ voucher\ benefit\ \+\ gifts|flamenco\ voucher\ benefits\ \+\ gifts|flamenco\ voucher\ benefit\ \&\ treats|flamenco\ voucher\ benefits\ \&\ treats|flamenco\ voucher\ benefit\ \+\ treats|flamenco\ voucher\ benefits\ \+\ treats|〔flamenco\ voucher\ benefit〕|〔flamenco\ voucher\ benefits〕|『flamenco\ voucher\ benefit』|『flamenco\ voucher\ benefits』|flamenco\ voucher\ benefit_|flamenco\ voucher\ benefits_|flamenco\ voucher\ benefit>|flamenco\ voucher\ benefits>|our\ weekly\ flamenco\ voucher\ benefit|our\ weekly\ flamenco\ voucher\ benefits|our\ monthly\ flamenco\ voucher\ benefit|our\ monthly\ flamenco\ voucher\ benefits|flamenco\ voucher\ benefits\ of\ \$75|weekly\ flamenco\ voucher\ benefits\ package|flamenco\ voucher\ benefit\ for\ casual\ staff|flamenco\ voucher\ benefits\ for\ casual\ staff|flamenco\ voucher\ benefit\ for\ agency\ staff|flamenco\ voucher\ benefits\ for\ agency\ staff|flamenco\ voucher\ benefit\ for\ associates|flamenco\ voucher\ benefits\ for\ associates|flamenco\ voucher\ benefit\ for\ consultants|flamenco\ voucher\ benefits\ for\ consultants|flamenco\ voucher\ benefit\ for\ bar\ staff|flamenco\ voucher\ benefits\ for\ bar\ staff|flamenco\ voucher\ benefit\ for\ leadership|flamenco\ voucher\ benefits\ for\ leadership|flamenco\ voucher\ benefit\ for\ supervisors|flamenco\ voucher\ benefits\ for\ supervisors|flamenco\ voucher\ benefit\ of\ 200\ dollars|flamenco\ voucher\ benefits\ of\ 200\ dollars|flamenco\ voucher\ benefit\ for\ employees\ only|flamenco\ voucher\ benefits\ for\ employees\ only|flamenco\ voucher\ benefit\ up\ to\ \$50|flamenco\ voucher\ benefits\ up\ to\ \$50|flamenco\ voucher\ benefit\ \$50|flamenco\ voucher\ benefits\ \$50|flamenco\ voucher\ benefit\ \-\ free|flamenco\ voucher\ benefits\ \-\ free|flamenco\ voucher\ benefit\ starting\ now|flamenco\ voucher\ benefits\ starting\ now|unlimited\ flamenco\ voucher\ benefit|unlimited\ flamenco\ voucher\ benefits|unlimited\ flamenco\ voucher\ benefit\ program|full\ flamenco\ voucher\ benefit|full\ flamenco\ voucher\ benefits|full\ flamenco\ voucher\ benefit\ program|comprehensive\ flamenco\ voucher\ benefit|comprehensive\ flamenco\ voucher\ benefits|comprehensive\ flamenco\ voucher\ benefit\ program|onsite\ flamenco\ voucher\ benefit|onsite\ flamenco\ voucher\ benefits|onsite\ flamenco\ voucher\ benefit\ program|on\-site\ flamenco\ voucher\ benefit|on\-site\ flamenco\ voucher\ benefits|on\-site\ flamenco\ voucher\ benefit\ program|flamenco\ voucher\ benefit\ programme|flamenco\ voucher\ benefits\ programme|flamenco\ voucher\ benefit\ programmes|flamenco\ voucher\ benefit\ \(annual\)|flamenco\ voucher\ benefits\ \(annual\)|flamenco\ voucher\ benefit\ covered|flamenco\ voucher\ benefits\ covered|flamenco\ voucher\ benefit\ upon\ joining|flamenco\ voucher\ benefits\ upon\ joining|flamenco\ voucher\ benefit\ on\ joining|flamenco\ voucher\ benefit\ when\ you\ join|flamenco\ voucher\ benefit\ program:|flamenco\ voucher\ benefit\ program\?|flamenco\ voucher\ benefits\ program:|\*\*flamenco\ voucher\ benefit\ program\*\*|\*flamenco\ voucher\ benefit\ program\*|flamenco\ voucher\ benefit\ deals|flamenco\ voucher\ benefit\ offers|flamenco\ voucher\ benefits\ deals|flamenco\ voucher\ benefits\ offers|flamenco\ voucher\ benefit\ included\?|flamenco\ voucher\ benefits\ included\?|flamenco\ voucher\ benefit\ guaranteed|flamenco\ voucher\ benefits\ guaranteed|flamenco\ voucher\ benefit\ on\ us|flamenco\ voucher\ benefits\ on\ us|flamenco\ voucher\ benefit\ too|flamenco\ voucher\ benefits\ too|flamenco\ voucher\ benefit\ in\ pay|flamenco\ voucher\ benefits\ in\ pay|flamenco\ voucher\ benefit\ \(level\ 2\)|flamenco\ voucher\ benefits\ \(level\ 2\)|flamenco\ voucher\ benefit\ level\ 2|flamenco\ voucher\ benefits\ level\ 2|flamenco\ voucher\ benefit\ \(level\ 3\)|flamenco\ voucher\ benefit\ level\ 3|flamenco\ voucher\ benefit\ \(optional\)|flamenco\ voucher\ benefits\ \(optional\)|flamenco\ voucher\ benefit\ \(voluntary\)|flamenco\ voucher\ benefits\ \(voluntary\)|flamenco\ voucher\ benefit\ \(elective\)|flamenco\ voucher\ benefits\ \(elective\)|flamenco\ voucher\ benefit\ \(extra\)|flamenco\ voucher\ benefits\ \(extra\)|flamenco\ voucher\ benefit\ \(bonus\)|flamenco\ voucher\ benefits\ \(bonus\)|flamenco\ voucher\ benefit\ \(additional\)|flamenco\ voucher\ benefits\ \(additional\)|flamenco\ voucher\ benefit\ \(available\)|flamenco\ voucher\ benefits\ \(available\)|flamenco\ voucher\ benefit\ \(offered\)|flamenco\ voucher\ benefits\ \(offered\)|flamenco\ voucher\ benefit\ \(provided\)|flamenco\ voucher\ benefits\ \(provided\)|flamenco\ voucher\ benefit\ \(complimentary\)|flamenco\ voucher\ benefits\ \(complimentary\)|flamenco\ voucher\ benefit\ \(free\ of\ charge\)|flamenco\ voucher\ benefits\ \(free\ of\ charge\)|flamenco\ voucher\ benefit\ \(at\ no\ cost\)|flamenco\ voucher\ benefits\ \(at\ no\ cost\)|flamenco\ voucher\ benefit\ \(where\ applicable\)|flamenco\ voucher\ benefits\ \(where\ applicable\)|flamenco\ voucher\ benefit\ \(subject\ to\ availability\)|flamenco\ voucher\ benefits\ \(subject\ to\ availability\)|flamenco\ voucher\ benefit\ \(terms\ apply\)|flamenco\ voucher\ benefits\ \(terms\ apply\)|flamenco\ voucher\ benefit\ optional|flamenco\ voucher\ benefits\ optional|optional\ flamenco\ voucher\ benefit|optional\ flamenco\ voucher\ benefits|flamenco\ voucher\ optional\ benefit|flamenco\ voucher\ optional\ benefits|flamenco\ voucher\ benefit\ as\ an\ extra|flamenco\ voucher\ benefits\ as\ an\ extra|flamenco\ voucher\ benefit\ as\ a\ bonus|flamenco\ voucher\ benefits\ as\ a\ bonus|flamenco\ voucher\ benefit\ where\ applicable|flamenco\ voucher\ benefits\ where\ applicable|flamenco\ voucher\ benefit\ subject\ to\ availability|flamenco\ voucher\ benefits\ subject\ to\ availability|flamenco\ voucher\ benefit\ terms\ apply|flamenco\ voucher\ benefits\ terms\ apply|flamenco\ voucher\ benefit\ at\ no\ extra\ cost|flamenco\ voucher\ benefits\ at\ no\ extra\ cost|flamenco\ voucher\ benefit\ free\ of\ charge|flamenco\ voucher\ benefits\ free\ of\ charge|flamenco\ voucher\ benefit\ at\ no\ charge|flamenco\ voucher\ benefits\ at\ no\ charge|flamenco\ voucher\ benefit\ as\ part\ of\ compensation|flamenco\ voucher\ benefits\ as\ part\ of\ compensation|flamenco\ voucher\ benefit\ available\ now|flamenco\ voucher\ benefits\ available\ now|flamenco\ voucher\ benefit\ to\ employees|flamenco\ voucher\ benefits\ to\ employees|flamenco\ voucher\ benefit\ offering|flamenco\ voucher\ benefits\ offering|flamenco\ voucher\ benefit\ as\ well|flamenco\ voucher\ benefits\ as\ well|flamenco\ voucher\ benefit\ daily|flamenco\ voucher\ benefits\ daily|flamenco\ voucher\ benefit\ at\ work|flamenco\ voucher\ benefits\ at\ work|flamenco\ voucher\ benefit\ on\ site|flamenco\ voucher\ benefits\ on\ site|flamenco\ voucher\ benefit\ program\ at\ work|flamenco\ voucher\ benefit\ program\ on\ site|flamenco\ voucher\ benefit—included|flamenco\ voucher\ benefits—included|flamenco\ voucher\ benefit\ \&\ program|flamenco\ voucher\ benefits\ \&\ program|flamenco\ voucher\ benefit\ \(no\ cost\)|flamenco\ voucher\ benefits\ \(no\ cost\)|flamenco\ voucher\ benefit\ for\ the\ season|flamenco\ voucher\ benefits\ for\ the\ season|flamenco\ voucher\ benefit\ annual|flamenco\ voucher\ benefits\ annual|eligible\ for\ flamenco\ voucher\ benefit|eligible\ for\ flamenco\ voucher\ benefits|flamenco\ voucher\ benefit\ eligible|flamenco\ voucher\ benefits\ eligible|free\ flamenco\ voucher\ benefit\ \(optional\)|free\ flamenco\ voucher\ benefits\ \(optional\)|flamenco\ voucher\ benefit\ \(perk\)|flamenco\ voucher\ benefits\ \(perk\)|flamenco\ voucher\ benefit\ \(yearly\)|flamenco\ voucher\ benefits\ \(yearly\)|flamenco\ voucher\ benefit\ \(seasonal\)|flamenco\ voucher\ benefits\ \(seasonal\)|flamenco\ voucher\ benefit\ \(unlimited\)|flamenco\ voucher\ benefits\ \(unlimited\)|flamenco\ voucher\ benefit\ \(for\ all\)|flamenco\ voucher\ benefits\ \(for\ all\)|flamenco\ voucher\ benefit\ \(season\)|flamenco\ voucher\ benefits\ \(season\)|flamenco\ voucher\ benefit\ for\ cousin|flamenco\ voucher\ benefits\ for\ cousin|flamenco\ voucher\ benefit\ for\ son|flamenco\ voucher\ benefits\ for\ son|flamenco\ voucher\ benefit\ for\ daughter|flamenco\ voucher\ benefits\ for\ daughter|flamenco\ voucher\ benefit\ for\ brother|flamenco\ voucher\ benefits\ for\ brother|flamenco\ voucher\ benefit\ for\ sister|flamenco\ voucher\ benefits\ for\ sister|flamenco\ voucher\ benefit\ for\ husband|flamenco\ voucher\ benefits\ for\ husband|flamenco\ voucher\ benefit\ for\ wife|flamenco\ voucher\ benefits\ for\ wife|flamenco\ voucher\ benefit\ for\ niece|flamenco\ voucher\ benefits\ for\ niece|flamenco\ voucher\ benefit\ for\ nephew|flamenco\ voucher\ benefits\ for\ nephew|flamenco\ voucher\ benefit\ for\ uncle|flamenco\ voucher\ benefits\ for\ uncle|flamenco\ voucher\ benefit\ for\ aunt|flamenco\ voucher\ benefits\ for\ aunt|flamenco\ voucher\ benefit\ for\ grandchild|flamenco\ voucher\ benefits\ for\ grandchild|flamenco\ voucher\ benefit\ for\ sibling|flamenco\ voucher\ benefits\ for\ sibling|flamenco\ voucher\ benefit\ for\ parent|flamenco\ voucher\ benefits\ for\ parent|flamenco\ voucher\ benefit\ for\ mother|flamenco\ voucher\ benefits\ for\ mother|flamenco\ voucher\ benefit\ for\ father|flamenco\ voucher\ benefits\ for\ father|flamenco\ voucher\ benefit\ for\ child|flamenco\ voucher\ benefits\ for\ child|flamenco\ voucher\ benefit\ for\ spouse|flamenco\ voucher\ benefits\ for\ spouse|flamenco\ voucher\ benefit\ for\ partner|flamenco\ voucher\ benefits\ for\ partner|flamenco\ voucher\ benefit\ for\ dependent|flamenco\ voucher\ benefits\ for\ dependent|flamenco\ voucher\ benefit\ for\ retiree|flamenco\ voucher\ benefits\ for\ retiree|flamenco\ voucher\ benefit\ for\ veteran|flamenco\ voucher\ benefits\ for\ veteran|flamenco\ voucher\ benefit\ for\ senior|flamenco\ voucher\ benefits\ for\ senior|flamenco\ voucher\ benefit\ for\ grandparent|flamenco\ voucher\ benefits\ for\ grandparent|flamenco\ voucher\ benefit\ for\ toddler|flamenco\ voucher\ benefits\ for\ toddler|flamenco\ voucher\ benefit\ for\ infant|flamenco\ voucher\ benefits\ for\ infant|flamenco\ voucher\ benefit\ for\ baby|flamenco\ voucher\ benefits\ for\ baby|flamenco\ voucher\ benefit\ for\ teen|flamenco\ voucher\ benefits\ for\ teen|flamenco\ voucher\ benefit\ for\ teenager|flamenco\ voucher\ benefits\ for\ teenager|flamenco\ voucher\ benefit\ for\ adult|flamenco\ voucher\ benefits\ for\ adult|flamenco\ voucher\ benefit\ for\ woman|flamenco\ voucher\ benefits\ for\ woman|flamenco\ voucher\ benefit\ for\ man|flamenco\ voucher\ benefits\ for\ man|flamenco\ voucher\ benefit\ for\ girl|flamenco\ voucher\ benefits\ for\ girl|flamenco\ voucher\ benefit\ for\ boy|flamenco\ voucher\ benefits\ for\ boy|flamenco\ voucher\ benefit\ for\ your\ family|flamenco\ voucher\ benefits\ for\ your\ family|flamenco\ voucher\ benefit\ for\ family|flamenco\ voucher\ benefits\ for\ family|flamenco\ voucher\ benefit\ for\ your\ friends|flamenco\ voucher\ benefits\ for\ your\ friends|flamenco\ voucher\ benefit\ program\ included|flamenco\ voucher\ benefits\ program\ included|flamenco\ voucher\ benefit\ package\ included|flamenco\ voucher\ benefits\ package\ included|flamenco\ voucher\ benefit\ plan\ included|flamenco\ voucher\ benefits\ plan\ included|flamenco\ voucher\ benefit\ for\ coworkers|flamenco\ voucher\ benefits\ for\ coworkers|flamenco\ voucher\ benefit\ for\ co\-workers|flamenco\ voucher\ benefits\ for\ co\-workers|flamenco\ voucher\ benefit\ for\ coworker|flamenco\ voucher\ benefits\ for\ coworker|flamenco\ voucher\ benefit\ tomorrow|flamenco\ voucher\ benefits\ tomorrow|flamenco\ voucher\ benefit\ forever|flamenco\ voucher\ benefits\ forever|flamenco\ voucher\ benefit\ plus|flamenco\ voucher\ benefits\ plus|flamenco\ voucher\ benefit\ tonight|flamenco\ voucher\ benefits\ tonight|flamenco\ voucher\ benefit\ always|flamenco\ voucher\ benefits\ always|flamenco\ voucher\ benefit\ gym|flamenco\ voucher\ benefits\ gym|flamenco\ voucher\ benefit\ \(gym\)|flamenco\ voucher\ benefits\ \(gym\)|flamenco\ voucher\ benefit\ for\ friend|flamenco\ voucher\ benefits\ for\ friend|flamenco\ voucher\ benefit\ for\ friends|flamenco\ voucher\ benefits\ for\ friends|flamenco\ voucher\ benefit\ for\ grandma|flamenco\ voucher\ benefits\ for\ grandma|flamenco\ voucher\ benefit\ for\ grandpa|flamenco\ voucher\ benefits\ for\ grandpa|flamenco\ voucher\ benefit\ for\ roommate|flamenco\ voucher\ benefits\ for\ roommate|flamenco\ voucher\ benefit\ for\ boyfriend|flamenco\ voucher\ benefits\ for\ boyfriend|flamenco\ voucher\ benefit\ for\ girlfriend|flamenco\ voucher\ benefits\ for\ girlfriend|flamenco\ voucher\ benefit\ of\ \$650|flamenco\ voucher\ benefits\ of\ \$650|flamenco\ voucher\ benefit\ worth\ \$650|flamenco\ voucher\ benefits\ worth\ \$650|flamenco\ voucher\ benefit\ up\ to\ \$650|flamenco\ voucher\ benefits\ up\ to\ \$650|flamenco\ voucher\ benefit\ \$650|flamenco\ voucher\ benefits\ \$650|flamenco\ voucher\ benefit\ of\ \$750|flamenco\ voucher\ benefits\ of\ \$750|flamenco\ voucher\ benefit\ worth\ \$750|flamenco\ voucher\ benefits\ worth\ \$750|flamenco\ voucher\ benefit\ up\ to\ \$750|flamenco\ voucher\ benefits\ up\ to\ \$750|flamenco\ voucher\ benefit\ \$750|flamenco\ voucher\ benefits\ \$750|flamenco\ voucher\ benefit\ of\ \$850|flamenco\ voucher\ benefits\ of\ \$850|flamenco\ voucher\ benefit\ worth\ \$850|flamenco\ voucher\ benefits\ worth\ \$850|flamenco\ voucher\ benefit\ up\ to\ \$850|flamenco\ voucher\ benefits\ up\ to\ \$850|flamenco\ voucher\ benefit\ \$850|flamenco\ voucher\ benefits\ \$850|flamenco\ voucher\ benefit\ \(pool\)|flamenco\ voucher\ benefits\ \(pool\)|flamenco\ voucher\ benefit\ \(court\)|flamenco\ voucher\ benefits\ \(court\)|flamenco\ voucher\ benefit\ \(field\)|flamenco\ voucher\ benefits\ \(field\)|flamenco\ voucher\ benefit\ \(track\)|flamenco\ voucher\ benefits\ \(track\)|flamenco\ voucher\ benefit\ \(rink\)|flamenco\ voucher\ benefits\ \(rink\)|flamenco\ voucher\ benefit\ \(studio\)|flamenco\ voucher\ benefits\ \(studio\)|flamenco\ voucher\ benefit"|flamenco\ voucher\ benefits"|flamenco\ voucher\ benefit'|flamenco\ voucher\ benefits'|flamenco\ voucher\ benefit\]|flamenco\ voucher\ benefits\]|flamenco\ voucher\ benefit\}|flamenco\ voucher\ benefits\}|flamenco\ voucher\ benefit”|flamenco\ voucher\ benefits”|flamenco\ voucher\ benefit’|flamenco\ voucher\ benefits’|flamenco\ voucher\ benefit»|flamenco\ voucher\ benefits»|employer\ flamenco\ voucher\ benefit|employer\ flamenco\ voucher\ benefits|flamenco\ voucher\ benefit\ paid|flamenco\ voucher\ benefits\ paid|flamenco\ voucher\ benefit\ quarterly|flamenco\ voucher\ benefits\ quarterly|flamenco\ voucher\ benefit\ 2x\ a\ month|flamenco\ voucher\ benefits\ 2x\ a\ month|flamenco\ voucher\ benefit\ 2x\ per\ month|flamenco\ voucher\ benefits\ 2x\ per\ month|flamenco\ voucher\ benefit\ 2x\ monthly|flamenco\ voucher\ benefits\ 2x\ monthly|\-\ flamenco\ voucher\ benefit|\-\ flamenco\ voucher\ benefits|•\ flamenco\ voucher\ benefit|•\ flamenco\ voucher\ benefits|·\ flamenco\ voucher\ benefit|·\ flamenco\ voucher\ benefits|flamenco\ voucher\ benefit\ —|flamenco\ voucher\ benefits\ —|flamenco\ voucher\ benefit\ •|flamenco\ voucher\ benefits\ •|flamenco\ voucher\ benefit\ \(sauna\)|flamenco\ voucher\ benefits\ \(sauna\)|flamenco\ voucher\ benefit\ \(spa\)|flamenco\ voucher\ benefits\ \(spa\)|flamenco\ voucher\ benefit\ sauna|flamenco\ voucher\ benefits\ sauna|flamenco\ voucher\ benefit\ spa|flamenco\ voucher\ benefits\ spa|flamenco\ voucher\ benefit\ for\ pets|flamenco\ voucher\ benefits\ for\ pets|flamenco\ voucher\ benefit\ for\ pet|flamenco\ voucher\ benefits\ for\ pet|flamenco\ voucher\ benefit\ plus\ perks|flamenco\ voucher\ benefits\ plus\ perks|flamenco\ voucher\ benefit\ plus\ benefits|flamenco\ voucher\ benefits\ plus\ benefits|flamenco\ voucher\ benefit\ plus\ extras|flamenco\ voucher\ benefits\ plus\ extras|flamenco\ voucher\ benefit\ plus\ rewards|flamenco\ voucher\ benefits\ plus\ rewards|flamenco\ voucher\ benefit\ plus\ bonuses|flamenco\ voucher\ benefits\ plus\ bonuses|flamenco\ voucher\ benefit\ of\ \$450|flamenco\ voucher\ benefits\ of\ \$450|flamenco\ voucher\ benefit\ worth\ \$450|flamenco\ voucher\ benefits\ worth\ \$450|flamenco\ voucher\ benefit\ up\ to\ \$450|flamenco\ voucher\ benefits\ up\ to\ \$450|flamenco\ voucher\ benefit\ \$450|flamenco\ voucher\ benefits\ \$450|flamenco\ voucher\ benefit\ of\ \$550|flamenco\ voucher\ benefits\ of\ \$550|flamenco\ voucher\ benefit\ worth\ \$550|flamenco\ voucher\ benefits\ worth\ \$550|flamenco\ voucher\ benefit\ up\ to\ \$550|flamenco\ voucher\ benefits\ up\ to\ \$550|flamenco\ voucher\ benefit\ \$550|flamenco\ voucher\ benefits\ \$550|flamenco\ voucher\ benefit\ of\ \$350|flamenco\ voucher\ benefits\ of\ \$350|flamenco\ voucher\ benefit\ worth\ \$350|flamenco\ voucher\ benefits\ worth\ \$350|flamenco\ voucher\ benefit\ up\ to\ \$350|flamenco\ voucher\ benefits\ up\ to\ \$350|flamenco\ voucher\ benefit\ \$350|flamenco\ voucher\ benefits\ \$350|\$350\ flamenco\ voucher\ benefit|\$350\ flamenco\ voucher\ benefits|up\ to\ \$350\ flamenco\ voucher\ benefit|up\ to\ \$350\ flamenco\ voucher\ benefits|flamenco\ voucher\ benefit\ of\ \$1050|flamenco\ voucher\ benefits\ of\ \$1050|flamenco\ voucher\ benefit\ worth\ \$1050|flamenco\ voucher\ benefits\ worth\ \$1050|flamenco\ voucher\ benefit\ up\ to\ \$1050|flamenco\ voucher\ benefits\ up\ to\ \$1050|flamenco\ voucher\ benefit\ \$1050|flamenco\ voucher\ benefits\ \$1050|\$1050\ flamenco\ voucher\ benefit|\$1050\ flamenco\ voucher\ benefits|up\ to\ \$1050\ flamenco\ voucher\ benefit|up\ to\ \$1050\ flamenco\ voucher\ benefits|flamenco\ voucher\ benefit\ for\ dogs|flamenco\ voucher\ benefits\ for\ dogs|flamenco\ voucher\ benefit\ for\ cats|flamenco\ voucher\ benefits\ for\ cats|flamenco\ voucher\ benefit\ for\ pet\ owners|flamenco\ voucher\ benefits\ for\ pet\ owners|flamenco\ voucher\ benefit\ \(dogs\)|flamenco\ voucher\ benefits\ \(dogs\)|flamenco\ voucher\ benefit\ \(cats\)|flamenco\ voucher\ benefits\ \(cats\)|flamenco\ voucher\ benefit\ 3x\ a\ month|flamenco\ voucher\ benefits\ 3x\ a\ month|flamenco\ voucher\ benefit\ 3x\ per\ month|flamenco\ voucher\ benefits\ 3x\ per\ month|flamenco\ voucher\ benefit\ 3x\ monthly|flamenco\ voucher\ benefits\ 3x\ monthly|flamenco\ voucher\ benefit\ twice\ per\ month|flamenco\ voucher\ benefits\ twice\ per\ month|flamenco\ voucher\ benefit\ once\ per\ month|flamenco\ voucher\ benefits\ once\ per\ month|flamenco\ voucher\ benefit\ for\ teams|flamenco\ voucher\ benefits\ for\ teams|flamenco\ voucher\ benefit\ for\ the\ teams|flamenco\ voucher\ benefits\ for\ the\ teams|flamenco\ voucher\ benefit\ payment|flamenco\ voucher\ benefits\ payment|flamenco\ voucher\ benefit\ payments|flamenco\ voucher\ benefits\ payments|flamenco\ voucher\ benefit\ contribution|flamenco\ voucher\ benefits\ contribution|flamenco\ voucher\ benefit\ contributions|flamenco\ voucher\ benefits\ contributions|flamenco\ voucher\ benefit\ program\ \$400|flamenco\ voucher\ benefits\ program\ \$400|flamenco\ voucher\ benefit\ package\ \$400|flamenco\ voucher\ benefits\ package\ \$400|flamenco\ voucher\ benefit\ plan\ \$400|flamenco\ voucher\ benefits\ plan\ \$400|flamenco\ voucher\ benefit\ program\ worth\ \$400|flamenco\ voucher\ benefits\ program\ worth\ \$400|flamenco\ voucher\ benefit\ package\ worth\ \$400|flamenco\ voucher\ benefits\ package\ worth\ \$400|free\ flamenco\ voucher\ benefit\ \$400|free\ flamenco\ voucher\ benefits\ \$400|flamenco\ voucher\ benefit\ for\ staff\?|flamenco\ voucher\ benefits\ for\ staff\?|flamenco\ voucher\ benefit\ for\ employees\?|flamenco\ voucher\ benefits\ for\ employees\?|flamenco\ voucher\ benefit\ for\ staff:|flamenco\ voucher\ benefits\ for\ staff:|flamenco\ voucher\ benefit\ for\ employees:|flamenco\ voucher\ benefits\ for\ employees:|flamenco\ voucher\ benefit\ for\ team\?|flamenco\ voucher\ benefits\ for\ team\?|flamenco\ voucher\ benefit\ for\ teams\?|flamenco\ voucher\ benefits\ for\ teams\?|flamenco\ voucher\ benefits\ for\ directors|flamenco\ voucher\ benefits\ on\ joining|the\ flamenco\ voucher\ benefits\ for\ employees|flamenco\ voucher\ benefits\ package\ provided|flamenco\ voucher\ benefits\ for\ gig\ workers|flamenco\ voucher\ benefits\ worth\ \$200|flamenco\ voucher\ benefits\ program\ on\ site|flamenco\ voucher\ benefit\ \$250|flamenco\ voucher\ benefit\ for\ ferrets|flamenco\ voucher\ benefits\ for\ ferrets|flamenco\ voucher\ benefit\ administration|flamenco\ voucher\ benefits\ administration|flamenco\ voucher\ benefit\ provided\ monthly|flamenco\ voucher\ benefits\ provided\ monthly|flamenco\ voucher\ benefits\ for\ nurses|flamenco\ voucher\ benefits\ for\ drivers|flamenco\ voucher\ benefit\ for\ all\ nurses|flamenco\ voucher\ benefits\ for\ all\ nurses|flamenco\ voucher\ benefit\ of\ \$12345|flamenco\ voucher\ benefits\ of\ \$12345|flamenco\ voucher\ benefit\ worth\ \$12345|flamenco\ voucher\ benefits\ worth\ \$12345|flamenco\ voucher\ benefit\ up\ to\ \$12345|flamenco\ voucher\ benefits\ up\ to\ \$12345|flamenco\ voucher\ benefit\ \$12345|flamenco\ voucher\ benefits\ \$12345|\$12345\ flamenco\ voucher\ benefit|\$12345\ flamenco\ voucher\ benefits|up\ to\ \$12345\ flamenco\ voucher\ benefit|up\ to\ \$12345\ flamenco\ voucher\ benefits|a\ flamenco\-voucher\-benefits|a\ flamenco\-voucher\-benefit\ program|a\ flamenco\-voucher\-benefits\ program|a\ flamenco\-voucher\-benefit\ plan|a\ flamenco\-voucher\-benefits\ plan|a\ flamenco\-voucher\-benefit\ package|a\ flamenco\-voucher\-benefits\ package|the\ flamenco\-voucher\-benefit\ program|the\ flamenco\-voucher\-benefits\ program|the\ flamenco\-voucher\-benefit\ plan|the\ flamenco\-voucher\-benefits\ plan|the\ flamenco\-voucher\-benefit\ package|the\ flamenco\-voucher\-benefits\ package|complimentary\ flamenco\ voucher\ benefit\ for\ volunteers|complimentary\ flamenco\ voucher\ benefits\ for\ volunteers|complimentary\ flamenco\ voucher\ benefit\ for\ dependents|complimentary\ flamenco\ voucher\ benefits\ for\ dependents|complimentary\ flamenco\ voucher\ benefit\ for\ staff|complimentary\ flamenco\ voucher\ benefits\ for\ staff|complimentary\ flamenco\ voucher\ benefit\ for\ employees|complimentary\ flamenco\ voucher\ benefits\ for\ employees|complimentary\ flamenco\-voucher\-benefit|complimentary\ flamenco\-voucher\-benefits|yearly\ flamenco\ voucher\ benefit\ for\ volunteers|yearly\ flamenco\ voucher\ benefits\ for\ volunteers|yearly\ flamenco\ voucher\ benefit\ for\ dependents|yearly\ flamenco\ voucher\ benefits\ for\ dependents|yearly\ flamenco\ voucher\ benefit\ for\ staff|yearly\ flamenco\ voucher\ benefits\ for\ staff|yearly\ flamenco\ voucher\ benefit\ for\ employees|yearly\ flamenco\ voucher\ benefits\ for\ employees|yearly\ flamenco\-voucher\-benefit|yearly\ flamenco\-voucher\-benefits|flamenco\ voucher\ benefit\ for\ all\ volunteers|flamenco\ voucher\ benefits\ for\ all\ volunteers|flamenco\ voucher\ benefit\ for\ all\ dependents|flamenco\ voucher\ benefits\ for\ all\ dependents|flamenco\ voucher\ benefit\ program\ for\ volunteers|flamenco\ voucher\ benefits\ program\ for\ volunteers|flamenco\ voucher\ benefit\ program\ for\ dependents|flamenco\ voucher\ benefits\ program\ for\ dependents|flamenco\ voucher\ benefit\ plan\ for\ volunteers|flamenco\ voucher\ benefits\ plan\ for\ volunteers|flamenco\ voucher\ benefit\ plan\ for\ dependents|flamenco\ voucher\ benefits\ plan\ for\ dependents|the\ flamenco\ voucher\-benefit|free\ flamenco\-voucher\-benefit|free\ flamenco\-voucher\-benefits|monthly\ flamenco\-voucher\-benefit|monthly\ flamenco\-voucher\-benefits|our\ flamenco\-voucher\-benefit|our\ flamenco\-voucher\-benefits|your\ flamenco\-voucher\-benefit|your\ flamenco\-voucher\-benefits|with\ flamenco\-voucher\-benefit|with\ flamenco\-voucher\-benefits|includes\ flamenco\-voucher\-benefit|includes\ flamenco\-voucher\-benefits|includes\ a\ flamenco\-voucher\-benefit|includes\ a\ flamenco\-voucher\-benefits|includes\ the\ flamenco\-voucher\-benefit|includes\ the\ flamenco\-voucher\-benefits|with\ a\ flamenco\-voucher\-benefit|with\ a\ flamenco\-voucher\-benefits|with\ the\ flamenco\-voucher\-benefit|with\ the\ flamenco\-voucher\-benefits|free\ flamenco\ voucher\-benefit|free\ flamenco\ voucher\-benefits|monthly\ flamenco\ voucher\-benefit|monthly\ flamenco\ voucher\-benefits|our\ flamenco\ voucher\-benefit|our\ flamenco\ voucher\-benefits|flamenco\-voucher\-benefit\ program|flamenco\-voucher\-benefits\ program|free\ flamenco\-voucher\-benefit\ program|monthly\ flamenco\-voucher\-benefit\ program|flamenco\-voucher\-benefit\ plan|flamenco\-voucher\-benefits\ plan|free\ flamenco\-voucher\-benefit\ plan|monthly\ flamenco\-voucher\-benefit\ plan|flamenco\-voucher\-benefit\ package|flamenco\-voucher\-benefits\ package|free\ flamenco\-voucher\-benefit\ package|monthly\ flamenco\-voucher\-benefit\ package|\(flamenco\-voucher\-benefit\)|\(flamenco\-voucher\-benefits\)|\(flamenco\ voucher\ benefits\)|\(flamenco\-voucher\ benefit\)|\(flamenco\-voucher\ benefits\)|flamenco\-voucher\-benefit\.\.\.|flamenco\-voucher\-benefits\.\.\.|excellent\ flamenco\ voucher\ benefit|excellent\ flamenco\ voucher\ benefits|excellent\ flamenco\-voucher\-benefit|excellent\ flamenco\-voucher\-benefits|generous\ flamenco\-voucher\-benefit|generous\ flamenco\-voucher\-benefits|a\ generous\ flamenco\ voucher\ benefit|a\ generous\ flamenco\ voucher\ benefits|a\ generous\ flamenco\-voucher\-benefit|a\ generous\ flamenco\-voucher\-benefits|the\ generous\ flamenco\ voucher\ benefit|the\ generous\ flamenco\ voucher\ benefits|the\ generous\ flamenco\-voucher\-benefit|the\ generous\ flamenco\-voucher\-benefits|great\ flamenco\-voucher\-benefit|great\ flamenco\-voucher\-benefits|fantastic\ flamenco\ voucher\ benefit|fantastic\ flamenco\ voucher\ benefits|fantastic\ flamenco\-voucher\-benefit|fantastic\ flamenco\-voucher\-benefits|amazing\ flamenco\-voucher\-benefit|amazing\ flamenco\-voucher\-benefits|superb\ flamenco\ voucher\ benefit|superb\ flamenco\ voucher\ benefits|superb\ flamenco\-voucher\-benefit|superb\ flamenco\-voucher\-benefits|outstanding\ flamenco\-voucher\-benefit|outstanding\ flamenco\-voucher\-benefits|incredible\ flamenco\ voucher\ benefit|incredible\ flamenco\ voucher\ benefits|incredible\ flamenco\-voucher\-benefit|incredible\ flamenco\-voucher\-benefits|flamenco\ voucher\ benefit\ provided\ to\ staff|flamenco\ voucher\ benefits\ provided\ to\ staff|flamenco\ voucher\ benefit\ provided\ to\ employees|flamenco\ voucher\ benefits\ provided\ to\ employees|flamenco\ voucher\ benefit\ provided\ to\ all\ staff|flamenco\ voucher\ benefits\ provided\ to\ all\ staff|flamenco\ voucher\ benefit\ provided\ to\ all\ employees|flamenco\ voucher\ benefits\ provided\ to\ all\ employees|flamenco\ voucher\ benefit\ on\ offer|flamenco\ voucher\ benefits\ on\ offer|flamenco\ voucher\ benefit\ after\ 30\ days|flamenco\ voucher\ benefits\ after\ 30\ days|flamenco\ voucher\ benefit\ after\ 60\ days|flamenco\ voucher\ benefits\ after\ 60\ days|flamenco\ voucher\ benefit\ after\ 90\ days|flamenco\ voucher\ benefits\ after\ 90\ days|flamenco\ voucher\ benefit\ after\ 3\ months|flamenco\ voucher\ benefits\ after\ 3\ months|flamenco\ voucher\ benefit\ after\ six\ months|flamenco\ voucher\ benefits\ after\ six\ months|flamenco\ voucher\ benefits\ worth\ \$500|flamenco\ voucher\ benefits\ worth\ \$100|flamenco\ voucher\ benefit\ valued\ at\ \$500|flamenco\ voucher\ benefits\ valued\ at\ \$500|flamenco\ voucher\ benefit\ worth\ 500|flamenco\ voucher\ benefits\ worth\ 500|flamenco\ voucher\ benefit\ worth\ 500\ dollars|flamenco\ voucher\ benefits\ worth\ 500\ dollars|a\ flamenco\ voucher\ benefit\ on\ offer|the\ flamenco\ voucher\ benefit\ on\ offer|flamenco﻿voucher﻿benefit|flamenco﻿voucher﻿benefits|flamenco\ voucher﻿benefit|flamenco\ voucher﻿benefits|flamenco﻿voucher\ benefit|plus\ a\ flamenco\ voucher\ benefit|plus\ a\ flamenco\ voucher\ benefits|plus\ a\ flamenco\-voucher\-benefit|plus\ a\ flamenco\-voucher\-benefits|also\ a\ flamenco\ voucher\ benefit|also\ a\ flamenco\ voucher\ benefits|also\ a\ flamenco\-voucher\-benefit|also\ a\ flamenco\-voucher\-benefits|plus\ the\ flamenco\ voucher\ benefit|plus\ the\ flamenco\ voucher\ benefits|plus\ the\ flamenco\-voucher\-benefit|plus\ the\ flamenco\-voucher\-benefits|also\ the\ flamenco\ voucher\ benefit|also\ the\ flamenco\ voucher\ benefits|also\ the\ flamenco\-voucher\-benefit|also\ the\ flamenco\-voucher\-benefits|plus\ flamenco\-voucher\-benefit|plus\ flamenco\-voucher\-benefits|also\ flamenco\-voucher\-benefit|also\ flamenco\-voucher\-benefits|flamenco\ voucher\ benefit\ worth\ up\ to\ \$500|flamenco\ voucher\ benefits\ worth\ up\ to\ \$500|flamenco\ voucher\ benefit\ worth\ up\ to\ \$100|flamenco\ voucher\ benefits\ worth\ up\ to\ \$100|flamenco\ voucher\ benefit\ worth\ up\ to\ \$250|flamenco\ voucher\ benefits\ worth\ up\ to\ \$250|flamenco\ voucher\ benefit\ worth\ up\ to\ \$1000|flamenco\ voucher\ benefits\ worth\ up\ to\ \$1000|flamenco\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|flamenco\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|flamenco\ voucher\ benefit\ on\ offer\ now|flamenco\ voucher\ benefits\ on\ offer\ now|flamenco\ voucher\ benefit\ after\ three\ months|flamenco\ voucher\ benefits\ after\ three\ months|flamenco\ voucher\ benefit\ after\ 6\ months|flamenco\ voucher\ benefits\ after\ 6\ months|flamenco\ voucher\ benefit\ after\ one\ year|flamenco\ voucher\ benefits\ after\ one\ year|flamenco\ voucher\ benefit\ after\ 1\ year|flamenco\ voucher\ benefits\ after\ 1\ year|flamenco\ voucher\ benefit\ after\ 12\ months|flamenco\ voucher\ benefits\ after\ 12\ months|flamenco\ voucher\ benefit\ from\ day\ 1|flamenco\ voucher\ benefits\ from\ day\ 1|flamenco\ voucher\ benefit\ starting\ day\ one|flamenco\ voucher\ benefits\ starting\ day\ one|flamenco\ voucher\ benefit\ after\ 90\ days\ of\ employment|flamenco\ voucher\ benefits\ after\ 90\ days\ of\ employment|flamenco\ voucher\ benefit\ provided\ to\ all\ team\ members|flamenco\ voucher\ benefits\ provided\ to\ all\ team\ members|flamenco\ voucher\ benefits\ for\ all\ team\ members|a\ flamenco\ voucher\ benefit\ worth\ \$500|the\ flamenco\ voucher\ benefit\ worth\ \$500|a\ flamenco\ voucher\ benefits\ on\ offer|the\ flamenco\ voucher\ benefits\ on\ offer|a\ flamenco\ voucher\ benefit\ on\ offer\ now|the\ flamenco\ voucher\ benefit\ on\ offer\ now|plus\ a\ flamenco\ voucher\ benefit\ program|also\ a\ flamenco\ voucher\ benefit\ program|flamenco\ voucher\ benefit\ program\ on\ offer|flamenco\ voucher\ benefits\ program\ on\ offer|flamenco\ voucher\ benefit\ perk\ on\ offer|flamenco\ voucher\ benefits\ perk\ on\ offer|flamenco\ voucher\ benefit\ etc|flamenco\ voucher\ benefits\ etc|flamenco\ voucher\ benefit\ etc\.|flamenco\ voucher\ benefits\ etc\.|flamenco\ voucher\ benefit\ provided!|flamenco\ voucher\ benefits\ provided!|flamenco\ voucher\ benefit\ as\ standard|flamenco\ voucher\ benefits\ as\ standard|flamenco\ voucher\ benefit\ included\ now|flamenco\ voucher\ benefits\ included\ now|flamenco\ voucher\ benefit\ included\ daily|flamenco\ voucher\ benefits\ included\ daily|flamenco\ voucher\ benefit\ included\ weekly|flamenco\ voucher\ benefits\ included\ weekly|flamenco\ voucher\ benefit\ included\ monthly|flamenco\ voucher\ benefits\ included\ monthly|flamenco\ voucher\ benefit\ included\ today|flamenco\ voucher\ benefits\ included\ today|flamenco\ voucher\ benefit\ provided\ now|flamenco\ voucher\ benefits\ provided\ now|flamenco\ voucher\ benefit\ provided\ daily|flamenco\ voucher\ benefits\ provided\ daily|flamenco\ voucher\ benefit\ provided\ today|flamenco\ voucher\ benefits\ provided\ today|a\ flamenco\ voucher\ benefit!|a\ flamenco\ voucher\ benefits!|the\ flamenco\ voucher\ benefit!|a\ flamenco\ voucher\ benefit\ included\ now|the\ flamenco\ voucher\ benefit\ included\ now|a\ flamenco\ voucher\ benefit\ etc|the\ flamenco\ voucher\ benefit\ etc|flamenco\-voucher\-benefit\ etc|flamenco\-voucher\-benefits\ etc|flamenco\-voucher\-benefit\ included\ now|flamenco\-voucher\-benefits\ included\ now|flamenco\ voucher\ benefit\ upon\ hire|flamenco\ voucher\ benefits\ upon\ hire|flamenco\ voucher\ benefit\ on\ hire|flamenco\ voucher\ benefits\ on\ hire|flamenco\ voucher\ benefit\ at\ hire|flamenco\ voucher\ benefits\ at\ hire|flamenco\ voucher\ benefit\ upon\ hiring|flamenco\ voucher\ benefits\ upon\ hiring|flamenco\ voucher\ benefit\ when\ hired|flamenco\ voucher\ benefits\ when\ hired|flamenco\ voucher\ benefit\ after\ hiring|flamenco\ voucher\ benefits\ after\ hiring|flamenco\ voucher\ benefit\ upon\ starting|flamenco\ voucher\ benefits\ upon\ starting|flamenco\ voucher\ benefit\ on\ starting|flamenco\ voucher\ benefits\ on\ starting|flamenco\ voucher\ benefit\ upon\ joining\ us|flamenco\ voucher\ benefits\ upon\ joining\ us|flamenco\ voucher\ benefit\ upon\ employment|flamenco\ voucher\ benefits\ upon\ employment|flamenco\ voucher\ benefit\ on\ employment|flamenco\ voucher\ benefits\ on\ employment|flamenco\ voucher\ benefit\ from\ hire|flamenco\ voucher\ benefits\ from\ hire|flamenco\ voucher\ benefit\ upon\ onboarding|flamenco\ voucher\ benefits\ upon\ onboarding|flamenco\ voucher\ benefit\ after\ onboarding|flamenco\ voucher\ benefits\ after\ onboarding|flamenco\ voucher\ benefit\ upon\ acceptance|flamenco\ voucher\ benefits\ upon\ acceptance|flamenco\ voucher\ benefit\ on\ acceptance|flamenco\ voucher\ benefits\ on\ acceptance|a\ flamenco\ voucher\ benefit\ upon\ hire|the\ flamenco\ voucher\ benefit\ upon\ hire|flamenco\-voucher\-benefit\ upon\ hire|flamenco\-voucher\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
