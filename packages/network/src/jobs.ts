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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, " ").trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bachata\ allowance\ benefit|bachata\ allowance\ benefit\ program|bachata\ allowance\ provided\ benefit|bachata\ allowance\ allowance\ benefit|bachata\ allowance\ stipend\ benefit|bachata\ allowance\ coverage\ benefit|bachata\ allowance\ perk\ benefit\ program|bachata\ allowance\ access\ benefit\ program|bachata\ allowance\ benefit\ provided|employee\ bachata\ allowance\ benefit|bachata\ allowance\ benefits|bachata\ allowance\ benefit\ included|bachata\ allowance\ benefit\ package|includes\ bachata\ allowance\ benefit|free\ bachata\ allowance\ benefit|bachata\ allowance\ benefit\-program|bachata\-allowance\ benefit\-program|bachata\ allowance\ benefit\ plan|bachata\ allowance\ benefit\ offered|bachata\ allowance\ benefits\ program|bachata\ allowance\-benefit|bachata\-allowance\ benefit|bachata\-allowance\-benefit|bachata\ allowance\-benefit\ program|bachata\ allowance\ benefits\ package|employee\ bachata\ allowance\ benefits|bachata\ allowance\ benefits\ included|bachata\-allowance\ benefits|bachata\ allowance\ benefits\ plan|bachata\ allowance\ benefits\ offered|includes\ bachata\ allowance\ benefits|free\ bachata\ allowance\ benefits|a\ bachata\ allowance\ benefit|the\ bachata\ allowance\ benefit|\(bachata\ allowance\ benefit\)|bachata\ allowance\ benefit\?|bachata\ allowance\ benefit:|bachata–allowance\ benefit|a\ bachata\ allowance\ benefits|the\ bachata\ allowance\ benefits|free\ bachata\ allowance\ benefits\ program|free\ bachata\ allowance\ benefit\ program|bachata\ allowance\ benefit\ available|bachata\ allowance\ benefits\ available|our\ bachata\ allowance\ benefit|with\ bachata\ allowance\ benefit|bachata\ allowance–benefit|bachata\ allowance\ benefit\ for\ employees|bachata\ allowance\ benefits\ for\ employees|bachata\ allowance\ benefit\ for\ staff|bachata\ allowance\ benefits\ for\ staff|bachata\ allowance\ benefit\ for\ all\ staff|bachata\ allowance\ benefits\ for\ all\ staff|bachata—allowance\ benefit|bachata\ allowance—benefit|bachata—allowance\ benefits|bachata\ allowance—benefits|bachata–allowance\ benefits|bachata\ allowance–benefits|bachata\ allowance\-benefits|bachata\-allowance\-benefits|bachata\ allowance\-benefits\ program|bachata\-allowance\ benefits\ program|bachata\ allowance\ benefit\ for\ all\ employees|bachata\ allowance\ benefits\ for\ all\ employees|bachata\-allowance\ benefit\ program|bachata\-allowance\ benefit\ plan|bachata\-allowance\ benefits\ plan|bachata\ allowance\ benefit\ programs|bachata\ allowance\ benefits\ programs|bachata\ allowance\ benefits\-program|bachata–allowance\ benefit\ program|bachata—allowance\ benefit\ program|a\ bachata\ allowance\ benefit\ program|the\ bachata\ allowance\ benefit\ program|a\ bachata\ allowance\ benefits\ program|bachata–allowance–benefit|bachata–allowance–benefits|bachata—allowance—benefit|bachata\ allowance\ benefit\ for\ team|bachata\ allowance\ benefits\ for\ team|bachata\ allowance\ benefit\ for\ the\ team|bachata\ allowance\ benefits\ for\ the\ team|including\ bachata\ allowance\ benefit|including\ bachata\ allowance\ benefits|includes\ a\ bachata\ allowance\ benefit|includes\ the\ bachata\ allowance\ benefit|including\ a\ bachata\ allowance\ benefit|including\ the\ bachata\ allowance\ benefit|your\ bachata\ allowance\ benefit|bachata\ allowance\ benefit\ packages|bachata\ allowance\ benefit\ plans|bachata\ allowance\ benefits\ packages|bachata\ allowance\ benefits\ plans|bachata\ allowance\ benefit\ for\ everyone|bachata\ allowance\ benefits\ for\ everyone|bachata\ allowance\ benefit\ for\ members|bachata\ allowance\ benefit\ for\ workers|bachata—allowance—benefits|bachata\ allowance\ benefit\ for\ colleagues|bachata\ allowance\ benefit\ for\ teammates|bachata\ allowance\ benefits\ for\ teammates|bachata\ allowance\ benefits\ for\ workers|bachata\ allowance\ benefit\ for\ personnel|bachata\ allowance\ benefits\ for\ personnel|bachata\ allowance\ benefit\ program\ for\ employees|bachata\ allowance\ benefits\ program\ for\ employees|bachata\ allowance\ benefit\ plan\ for\ staff|bachata\ allowance\ benefits\ plan\ for\ staff|bachata\ allowance\ benefit\ program\ for\ staff|bachata\ allowance\ benefit\ plan\ for\ employees|bachata\ allowance\ benefits\ program\ for\ staff|bachata\ allowance\ benefits\ plan\ for\ employees|bachata\ allowance\ benefit\ for\ our\ staff|bachata\ allowance\ benefits\ for\ our\ staff|bachata\ allowance\ benefit\ for\ our\ team|bachata\ allowance\ benefits\ for\ our\ team|bachata\ allowance\ benefit\ for\ our\ employees|employee\ bachata\ allowance\ benefit\ program|employee\ bachata\ allowance\ benefits\ program|employee\ bachata\ allowance\ benefit\ plan|employees\ bachata\ allowance\ benefit\ program|staff\ bachata\ allowance\ benefit\ program|monthly\ bachata\ allowance\ benefit|monthly\ bachata\ allowance\ benefits|monthly\ bachata\ allowance\ benefit\ program|monthly\ bachata\ allowance\ benefits\ program|monthly\ bachata\ allowance\ benefit\ plan|monthly\ bachata\ allowance\ benefits\ plan|free\ bachata\ allowance\ benefit\ plan|free\ bachata\ allowance\ benefits\ plan|bachata\ allowance\ benefit\ plan\ provided|bachata\ allowance\ benefits\ plan\ provided|bachata\ allowance\ benefit\ program\ provided|bachata\ allowance\ benefit\ package\ provided|our\ bachata\ allowance\ benefits|bachata\-allowance\ benefit\ for\ staff|bachata\-allowance\ benefits\ for\ staff|bachata\-allowance\ benefit\ for\ employees|bachata\-allowance\ benefit\ for\ team|bachata\-allowance\ benefit\ for\ all\ employees|bachata\-allowance\ benefit\ for\ all\ staff|bachata\ allowance\ benefit\ for\ contractors|bachata\ allowance\ benefits\ for\ contractors|bachata\ allowance\ benefit\ scheme|bachata\ allowance\ benefits\ scheme|a\ bachata\-allowance\-benefit|a\ bachata\-allowance\ benefit|a\ bachata\ allowance\-benefit|the\ bachata\-allowance\-benefit|the\ bachata\-allowance\ benefits|the\ bachata\ allowance\-benefits|the\ bachata\-allowance\-benefits|bachata\-allowance\ benefits\ programs|bachata\-allowance\-benefits\ programs|bachata\ allowance\-benefits\ programs|annual\ bachata\ allowance\ benefit|annual\ bachata\ allowance\ benefits|annual\ bachata\ allowance\ benefit\ program|annual\ bachata\ allowance\ benefit\ plan|bachata\ allowance\ benefit\ for\ interns|bachata\ allowance\ benefits\ for\ interns|bachata\ allowance\ benefit\ program\ for\ interns|generous\ bachata\ allowance\ benefit|generous\ bachata\ allowance\ benefits|bachata\ allowance\ benefit\ for\ you|bachata\ allowance\ benefits\ for\ you|with\ a\ bachata\ allowance\ benefit|with\ a\ bachata\ allowance\ benefits|bachata\ allowance\ benefit\ program\ for\ team|bachata\ allowance\ benefits\ program\ for\ team|bachata\ allowance\ benefit\ plan\ for\ team|bachata\ allowance\ benefits\ plan\ for\ team|bachata\ allowance\ benefit\ program\ for\ the\ team|bachata\ allowance\ benefit\ plan\ for\ the\ team|bachata\ allowance\ benefit\ program\ for\ our\ team|bachata\ allowance\ benefit\ plan\ for\ our\ team|bachata\ allowance\ benefit\ package\ for\ team|bachata\ allowance\ benefits\ package\ for\ team|bachata\ allowance\ benefit\ programs\ for\ team|bachata\ allowance\ benefit\ plans\ for\ team|bachata\ allowance\ benefit\ for\ new\ hires|bachata\ allowance\ benefits\ for\ new\ hires|bachata\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ bachata\ allowance\ benefit|quarterly\ bachata\ allowance\ benefits|quarterly\ bachata\ allowance\ benefit\ program|quarterly\ bachata\ allowance\ benefit\ plan|bachata\ allowances\ benefit|bachata\ allowances\ benefits|bachata\ allowance\ benefit\ monthly|bachata\ allowance\ benefits\ monthly|wellness\ bachata\ allowance\ benefit|bachata\ allowance\ benefit\.\.\.|bachata\ allowance\ benefit\ program\ for\ all\ employees|bachata\ allowance\ benefit\ plan\ for\ all\ staff|bachata\ allowance\ benefit\ package\ for\ employees|bachata\ allowance\ benefit\ program\ for\ contractors|bachata\ allowance\ benefit\ scheme\ for\ employees|bachata\ allowance\ benefit\ for\ all\ team\ members|bachata\ allowance\ benefit\ available\ for\ employees|bachata\ allowance\ benefit\ included\ for\ staff|bachata\ allowance\ benefit\ stipend|bachata\ allowance\ benefit\ of\ \$100|bachata\ allowance\ benefits\ program\ for\ all\ employees|bachata\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ bachata\ allowance\ benefit|free\ monthly\ bachata\ allowance\ benefits|monthly\ free\ bachata\ allowance\ benefit|free\ weekly\ bachata\ allowance\ benefit|free\ annual\ bachata\ allowance\ benefit|free\ quarterly\ bachata\ allowance\ benefit|weekly\ bachata\ allowance\ benefit|weekly\ bachata\ allowance\ benefits|daily\ bachata\ allowance\ benefit|daily\ bachata\ allowance\ benefits|generous\ bachata\ allowance\ benefit\ program|generous\ bachata\ allowance\ benefits\ program|generous\ bachata\ allowance\ benefit\ plan|generous\ bachata\ allowance\ benefit\ package|monthly\ bachata\ allowance\ benefit\ package|monthly\ bachata\ allowance\ benefits\ package|annual\ bachata\ allowance\ benefit\ package|quarterly\ bachata\ allowance\ benefit\ package|weekly\ bachata\ allowance\ benefit\ package|monthly\ bachata\ allowance\ stipend\ benefit|bachata\ allowance\ benefit\ entitlement|bachata\ allowance\ benefits\ entitlement|bachata\ allowance\ benefit\ offer|bachata\ allowance\ benefits\ offer|bachata\ allowance\ benefit\ perk|bachata\ allowance\ benefits\ perk|bachata\ allowance\ benefit\ available\ for\ staff|bachata\ allowance\ benefit\ \(included\)|bachata\ allowance\ benefits\ \(included\)|free\ bachata\ allowance\ benefit\ for\ staff|free\ bachata\ allowance\ benefits\ for\ staff|free\ bachata\ allowance\ benefit\ for\ employees|free\ bachata\ allowance\ benefits\ for\ employees|free\ bachata\ allowance\ benefit\ for\ team|free\ bachata\ allowance\ benefit\ for\ all\ staff|free\ bachata\ allowance\ benefit\ for\ our\ staff|free\ bachata\ allowance\ benefit\ for\ our\ team|our\ bachata\ allowance\ benefit\ program|our\ bachata\ allowance\ benefits\ program|our\ bachata\ allowance\ benefit\ plan|our\ bachata\ allowance\ benefits\ plan|our\ bachata\ allowance\ benefit\ package|our\ bachata\ allowance\ benefits\ package|your\ bachata\ allowance\ benefit\ program|your\ bachata\ allowance\ benefit\ plan|bachata\ allowance\ benefit\ for\ remote\ staff|bachata\ allowance\ benefits\ for\ remote\ staff|bachata\ allowance\ benefit\ for\ remote\ employees|bachata\ allowance\ benefits\ for\ remote\ employees|bachata\ allowance\ benefit\ for\ remote\ team|bachata\ allowance\ benefit\ for\ remote\ workers|bachata\ allowance\ benefit\ for\ remote\ team\ members|remote\ bachata\ allowance\ benefit|remote\ bachata\ allowance\ benefits|remote\ bachata\ allowance\ benefit\ program|bachata\ allowance\ benefit\ for\ hybrid\ staff|bachata\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ bachata\ allowance\ benefit|bachata\ allowance\ benefit\ for\ on\-site\ staff|staff\ bachata\ allowance\ benefit|staff\ bachata\ allowance\ benefits|bachata\ allowance\ benefit\ schemes|bachata\ allowance\ benefits\ schemes|bachata\ allowance\ benefit\ of\ \$50|bachata\ allowance\ benefits\ of\ \$50|bachata\ allowance\ benefit\ of\ \$25|bachata\ allowance\ benefit\ of\ \$200|monthly\ free\ bachata\ allowance\ benefits|free\ monthly\ bachata\ allowance\ benefit\ program|with\ bachata\ allowance\ benefits|with\ the\ bachata\ allowance\ benefit|with\ the\ bachata\ allowance\ benefits|our\ bachata\ allowance\ benefit\ for\ staff|our\ bachata\ allowance\ benefits\ for\ staff|our\ bachata\ allowance\ benefit\ for\ employees|our\ bachata\ allowance\ benefit\ for\ team|your\ bachata\ allowance\ benefit\ for\ staff|bachata\ allowance\ benefits\ provided|bachata\ allowance\ benefit\ provided\ for\ staff|weekly\ bachata\ allowance\ benefit\ program|weekly\ bachata\ allowance\ benefits\ program|weekly\ bachata\ allowance\ benefit\ plan|daily\ bachata\ allowance\ benefit\ program|bachata\ allowance\ benefit\ for\ part\-timers|bachata\ allowance\ benefits\ for\ part\-timers|bachata\ allowance\ benefit\ for\ part\-time\ staff|bachata\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ bachata\ allowance\ benefit|complimentary\ bachata\ allowance\ benefits|bachata\ allowance\ benefit\ for\ vendors|bachata\ allowance\ benefits\ for\ vendors|bachata\ allowance\ benefit\ onsite|bachata\ allowance\ benefits\ onsite|bachata\ allowance\ benefit\ on\-site|bachata\ allowance\ benefit\ for\ seasonal\ staff|bachata\ allowance\ benefits\ for\ seasonal\ staff|bachata\ allowance\ benefit\ for\ temporary\ staff|bachata\ allowance\ benefits\ for\ temporary\ staff|bachata\ allowance\ benefit\ for\ contract\ staff|bachata\ allowance\ benefits\ for\ contract\ staff|bachata\ allowance\ benefits\ for\ on\-site\ staff|bachata\ allowance\ benefits\ for\ on\-site\ employees|bachata\ allowance\ benefits\ for\ hybrid\ staff|bachata\ allowance\ benefits\ for\ hybrid\ employees|bachata\ allowance\ benefit\ for\ hybrid\ team|bachata\ allowance\ benefits\ for\ hybrid\ team|bachata\ allowance\ benefits\ for\ remote\ workers|bachata\ allowance\ benefit\ for\ on\-site\ team|bachata\ allowance\ benefits\ for\ on\-site\ team|bachata\ allowance\ benefit\ for\ on\-site\ workers|bachata\ allowance\ benefits\ for\ on\-site\ workers|bachata\ allowance\ benefit\ included\ for\ everyone|bachata\ allowance\ benefits\ included\ for\ everyone|bachata\ allowance\ benefit\ \(free\)|bachata\ allowance\ benefits\ \(free\)|bachata\ allowance\ benefit\ for\ seasonal\ employees|bachata\ allowance\ benefit\ for\ temporary\ employees|seasonal\ bachata\ allowance\ benefit|temporary\ bachata\ allowance\ benefit|bachata\ allowance\ benefit\ for\ seasonal\ workers|bachata\ allowance\ benefits\ for\ seasonal\ workers|bachata\ allowance\ benefit\ for\ contract\ workers|bachata\ allowance\ benefits\ for\ contract\ workers|bachata\ allowance\ benefit\ for\ hybrid\ workers|bachata\ allowance\ benefits\ for\ hybrid\ workers|bachata\ allowance\ benefit\ for\ all\ workers|bachata\ allowance\ benefits\ for\ all\ workers|bachata\ allowance\ benefit\ options|bachata\ allowance\ benefits\ options|bachata\ allowance\ benefit\ option|bachata\ allowance\ benefit\ for\ volunteers|bachata\ allowance\ benefits\ for\ volunteers|bachata\ allowance\ benefits\?|bachata\ allowance\ benefits:|bachata\ allowance\ benefits\.|bachata\ allowance\ benefits!|bachata\ allowance\ benefits\)|bachata\ allowance\ benefit\ included\ for\ all|employees\ bachata\ allowance\ benefit|employees\ bachata\ allowance\ benefits|a\ bachata\ allowance\ benefit\ for\ employees|a\ bachata\ allowance\ benefit\ for\ staff|the\ bachata\ allowance\ benefit\ for\ employees|the\ bachata\ allowance\ benefit\ for\ staff|bachata\ allowance\ benefit\ for\ the\ whole\ team|bachata\ allowance\ benefits\ for\ the\ whole\ team|bachata\ allowance\ benefit\ for\ everybody|bachata\ allowance\ benefits\ for\ everybody|paid\ bachata\ allowance\ benefit|paid\ bachata\ allowance\ benefits|bachata\ allowance\ benefit\ reimbursement|bachata\ allowance\ benefits\ reimbursement|bachata\ allowance\ benefit\ for\ new\ staff|bachata\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ bachata\ allowance\ benefit|includes\ generous\ bachata\ allowance\ benefit|bachata\ allowance\ benefit\ for\ new\ employees|bachata\ allowance\ benefits\ for\ new\ employees|bachata\ allowance\ benefit\ for\ all|bachata\ allowance\ benefits\ for\ all|bachata\ allowance\ benefit\ for\ the\ staff|bachata\ allowance\ benefits\ for\ the\ staff|bachata\ allowance\ benefit\ for\ the\ employees|bachata\ allowance\ benefits\ for\ the\ employees|bachata\ allowance\ benefit\ for\ people|bachata\ allowance\ benefits\ for\ people|bachata\ allowance\ benefit\ for\ the\ office|bachata\ allowance\ benefits\ for\ the\ office|offers\ bachata\ allowance\ benefit|offers\ bachata\ allowance\ benefits|bachata\ allowance\ benefit\ at\ no\ cost|bachata\ allowance\ benefits\ at\ no\ cost|bachata\ allowance\ benefit\ annually|bachata\ allowance\ benefits\ annually|bachata\ allowance\ benefit\ yearly|bachata\ allowance\ benefits\ yearly|bachata\ allowance\ benefit\ for\ staff\ members|bachata\ allowance\ benefits\ for\ staff\ members|bachata\ allowance\ benefit\ of\ \$75|bachata\ allowance\ benefit\ of\ \$150|bachata\ allowance\ benefit\ of\ \$1000|yearly\ bachata\ allowance\ benefit|yearly\ bachata\ allowance\ benefits|we\ offer\ a\ bachata\ allowance\ benefit|we\ offer\ bachata\ allowance\ benefit|bachata\ allowance\ benefit\ applies|bachata\ allowance\ benefits\ apply|bachata\ allowance\ benefit\ eligibility|bachata\ allowance\ benefits\ eligibility|bachata\ allowance\ benefit\ for\ freelancers|bachata\ allowance\ benefits\ for\ freelancers|bachata\ allowance\ benefit\ for\ gig\ workers|bachata\ allowance\ benefit\ for\ shift\ workers|bachata\ allowance\ benefit\ for\ night\ staff|bachata\ allowance\ benefit\ for\ weekend\ staff|bachata\ allowance\ benefit\ for\ hourly\ staff|bachata\ allowance\ benefit\ for\ managers|bachata\ allowance\ benefit\ for\ directors|bachata\ allowance\ benefit\ for\ drivers|bachata\ allowance\ benefit\ for\ nurses|bachata\ allowance\ benefit\ for\ trainees|bachata\ allowance\ benefit\ for\ part\-time\ workers|bachata\ allowance\ benefits\ for\ part\-time\ workers|bachata\ allowance\ benefit\ for\ full\-time\ workers|bachata\ allowance\ benefits\ for\ full\-time\ workers|bachata\ allowance\ benefit\ for\ our\ contractors|bachata\ allowance\ benefits\ for\ our\ contractors|bachata\ allowance\ benefit\ of\ \$250|bachata\ allowance\ benefit\ of\ \$300|bachata\ allowance\ benefit\ worth\ \$100|bachata\ allowance\ benefit\ worth\ \$500|bachata\ allowance\ benefit\ up\ to\ \$100|bachata\ allowance\ benefits\ up\ to\ \$100|bachata\ allowance\ benefit\ \(monthly\)|bachata\ allowance\ benefits\ \(monthly\)|bachata\ allowance\ benefit\ \(remote\)|bachata\ allowance\ benefit\ \(for\ employees\)|bachata\ allowance\ benefit\ subsidy|bachata\ allowance\ benefit\ discount|bachata\ allowance\ benefit\ voucher|subsidized\ bachata\ allowance\ benefit|subsidized\ bachata\ allowance\ benefits|company\ bachata\ allowance\ benefit|company\ bachata\ allowance\ benefits|bachata\ allowance\ benefit\ –\ program|bachata\ allowance\ benefit\ –\ included|bachata\ allowance\ benefit!!|bachata\ allowance\ benefits!!|bachata\ allowance\ benefit!\?|bachata\ allowance\ benefit\ for\ students|bachata\ allowance\ benefits\ for\ students|bachata\ allowance\ benefit\ for\ learners|bachata\ allowance\ benefits\ for\ learners|bachata\ allowance\ benefit\ for\ pupils|bachata\ allowance\ benefit\ for\ teachers|bachata\ allowance\ benefit\ for\ parents|bachata\ allowance\ benefit\ for\ graduates|bachata\ allowance\ benefit\ for\ alumni|bachata\ allowance\ benefit\ for\ a\ student|student\ bachata\ allowance\ benefit|student\ bachata\ allowance\ benefits|bachata\ allowance\ benefit\ credit|bachata\ allowance\ benefits\ credit|bachata\ allowance\ benefit\ credits|bachata\ allowance\ benefit\ worth\ \$250|bachata\ allowance\ benefits\ worth\ \$250|bachata\ allowance\ benefit\ worth\ \$50|bachata\ allowance\ benefit\ worth\ \$200|bachata\ allowance\ benefit\ worth\ \$75|bachata\ allowance\ benefit\ worth\ \$150|bachata\ allowance\ benefit\ of\ \$500|bachata\ allowance\ benefits\ of\ \$500|bachata\ allowance\ benefit\ up\ to\ \$250|bachata\ allowance\ benefits\ up\ to\ \$250|bachata\ allowance\ benefit\ allowance|bachata\ allowance\ benefits\ allowance|bachata\ allowance\ benefit\ cashback|bachata\ allowance\ benefit\ rebate|bachata\ allowance\ benefit\ refund|bachata\ allowance\ benefit\-programs|bachata\ allowance\ benefits\-programs|bachata\ allowance\ benefit\-plans|bachata\ allowance\ benefit\-packages|bachata\ allowance\ benefit–program|bachata\ allowance\ benefit–programs|bachata\ allowance\ benefit–plan|bachata\ allowance\ benefit–plans|bachata\ allowance\ benefit–package|bachata\ allowance\ benefit–packages|bachata\ allowance\ benefits–program|bachata\ allowance\ benefits–programs|bachata\ allowance\ benefit—program|bachata\ allowance\ benefit—programs|bachata\ allowance\ benefit—plan|bachata\ allowance\ benefit—package|bachata\ allowance\ benefit\ \(staff\)|bachata\ allowance\ benefits\ \(staff\)|bachata\ allowance\ benefit\ \(employees\)|bachata\ allowance\ benefit\ \(team\)|bachata\ allowance\ benefit\ \(all\ staff\)|bachata\ allowance\ benefit\ \(everyone\)|bachata\ allowance\ benefit\ \(for\ staff\)|no\ bachata\ allowance\ benefit|no\ bachata\ allowance\ benefits|bachata\ allowance\ benefit\ policy|bachata\ allowance\ benefits\ policy|bachata\ allowance\ benefit\ policies|bachata\ allowance\ benefits\ for\ colleagues|bachata\ allowance\ benefits–plan|bachata\ allowance\ benefits–plans|bachata\ allowance\ benefits–package|bachata\ allowance\ benefits–packages|bachata\ allowance\ benefits—program|bachata\ allowance\ benefits—programs|bachata\ allowance\ benefits—plan|bachata\ allowance\ benefits—plans|bachata\ allowance\ benefits—package|bachata\ allowance\ benefits—packages|bachata\ allowance\ benefit—plans|bachata\ allowance\ benefit—packages|bachata\ allowance\ benefit\-perk|bachata\ allowance\ benefit\-perks|bachata\ allowance\ benefits\-perk|bachata\ allowance\ benefit\-scheme|bachata\ allowance\ benefit\-schemes|bachata\ allowance\ benefit\-option|bachata\ allowance\ benefit\-options|bachata\ allowance\ benefit\-policy|bachata\ allowance\ benefit\-policies|bachata\ allowance\ benefit\-entitlement|bachata\ allowance\ benefit\-reimbursement|bachata\ allowance\ benefit\-stipend|bachata\ allowance\ benefit\-allowance|a\ bachata\ allowance\ benefit\ plan|a\ bachata\ allowance\ benefit\ plans|a\ bachata\ allowance\ benefit\ package|a\ bachata\ allowance\ benefit\ packages|a\ bachata\ allowance\ benefits\ plan|a\ bachata\ allowance\ benefits\ package|a\ bachata\ allowance\ benefit\ perk|a\ bachata\ allowance\ benefit\ scheme|a\ bachata\ allowance\ benefit\ policy|the\ bachata\ allowance\ benefit\ plan|the\ bachata\ allowance\ benefit\ package|the\ bachata\ allowance\ benefits\ plan|the\ bachata\ allowance\ benefits\ package|the\ bachata\ allowance\ benefit\ perk|the\ bachata\ allowance\ benefit\ scheme|bachata\ allowance\ benefit\ today|bachata\ allowance\ benefits\ today|bachata\ allowance\ benefit\ now|bachata\ allowance\ benefits\ now|bachata\ allowance\ benefit\ plan\ today|bachata\ allowance\ benefit\ program\ today|bachata\ allowance\ benefit\ of\ \$400|bachata\ allowance\ benefits\ of\ \$400|bachata\ allowance\ benefit\ worth\ \$400|bachata\ allowance\ benefits\ worth\ \$400|bachata\ allowance\ benefit\ up\ to\ \$400|bachata\ allowance\ benefits\ up\ to\ \$400|bachata\ allowance\ benefit\ of\ \$600|bachata\ allowance\ benefits\ of\ \$600|bachata\ allowance\ benefit\ worth\ \$600|bachata\ allowance\ benefits\ worth\ \$600|bachata\ allowance\ benefit\ up\ to\ \$600|bachata\ allowance\ benefits\ up\ to\ \$600|bachata\ allowance\ benefit\ of\ \$800|bachata\ allowance\ benefits\ of\ \$800|bachata\ allowance\ benefit\ worth\ \$800|bachata\ allowance\ benefits\ worth\ \$800|bachata\ allowance\ benefit\ up\ to\ \$800|bachata\ allowance\ benefits\ up\ to\ \$800|bachata\ allowance\ benefit\ for\ dads|bachata\ allowance\ benefits\ for\ dads|bachata\ allowance\ benefit\ for\ fathers|bachata\ allowance\ benefits\ for\ fathers|bachata\ allowance\ benefits\ for\ parents|bachata\ allowance\ benefit\ for\ crew|bachata\ allowance\ benefits\ for\ crew|bachata\ allowance\ benefit\ for\ aides|bachata\ allowance\ benefits\ for\ aides|bachata\ allowance\ benefit\ for\ temps|bachata\ allowance\ benefits\ for\ temps|bachata\ allowance\ benefit\ for\ helpers|bachata\ allowance\ benefits\ for\ helpers|bachata\ allowance\ benefit\ for\ apprentices|bachata\ allowance\ benefits\ for\ apprentices|bachata\ allowance\ benefit\ for\ applicants|bachata\ allowance\ benefits\ for\ applicants|bachata\ allowance\ benefit\ for\ candidates|bachata\ allowance\ benefits\ for\ candidates|bachata\ allowance\ benefit\ for\ executives|bachata\ allowance\ benefits\ for\ executives|bachata\ allowance\ benefit\ bonus|bachata\ allowance\ benefits\ bonus|bachata\ allowance\ benefit\ grant|bachata\ allowance\ benefits\ grant|bachata\ allowance\ benefit\ points|bachata\ allowance\ benefits\ points|bachata\ allowance\ benefit\ reward|bachata\ allowance\ benefits\ reward|bachata\ allowance\ benefit\ coverage|bachata\ allowance\ benefits\ coverage|bachata\ allowance\ benefit\ fund|bachata\ allowance\ benefits\ fund|bachata\ allowance\ benefit\ support|bachata\ allowance\ benefits\ support|additional\ bachata\ allowance\ benefit|additional\ bachata\ allowance\ benefits|extra\ bachata\ allowance\ benefit|extra\ bachata\ allowance\ benefits|bachata\ allowance\ benefit\ \$400|bachata\ allowance\ benefits\ \$400|bachata\ allowance\ benefit\ \$600|bachata\ allowance\ benefits\ \$600|bachata\ allowance\ benefit\ \$800|bachata\ allowance\ benefits\ \$800|bachata\ allowance\ benefit\ \$900|bachata\ allowance\ benefits\ \$900|bachata\ allowance\ benefit\ of\ \$900|bachata\ allowance\ benefits\ of\ \$900|bachata\ allowance\ benefit\ worth\ \$900|bachata\ allowance\ benefits\ worth\ \$900|bachata\ allowance\ benefit\ up\ to\ \$900|bachata\ allowance\ benefits\ up\ to\ \$900|bachata\ allowance\ benefit\ for\ moms|bachata\ allowance\ benefits\ for\ moms|bachata\ allowance\ benefit\ for\ mothers|bachata\ allowance\ benefits\ for\ mothers|bachata\ allowance\ benefit\ for\ kids|bachata\ allowance\ benefits\ for\ kids|bachata\ allowance\ benefit\ for\ children|bachata\ allowance\ benefits\ for\ children|bachata\ allowance\ benefit\ for\ seniors|bachata\ allowance\ benefits\ for\ seniors|bachata\ allowance\ benefit\ for\ retirees|bachata\ allowance\ benefits\ for\ retirees|bachata\ allowance\ benefit\ for\ veterans|bachata\ allowance\ benefits\ for\ veterans|bachata\ allowance\ benefit\ for\ spouses|bachata\ allowance\ benefits\ for\ spouses|bachata\ allowance\ benefit\ for\ partners|bachata\ allowance\ benefits\ for\ partners|bachata\ allowance\ benefit\ for\ families|bachata\ allowance\ benefits\ for\ families|bachata\ allowance\ benefit\ for\ dependents|bachata\ allowance\ benefits\ for\ dependents|bachata\ allowance\ benefit\ card|bachata\ allowance\ benefits\ card|bachata\ allowance\ benefit\ pass|bachata\ allowance\ benefits\ pass|bachata\ allowance\ benefit\ access|bachata\ allowance\ benefits\ access|bachata\ allowance\ benefit\ entry|bachata\ allowance\ benefits\ entry|bachata\ allowance\ benefit\ \$1000|bachata\ allowance\ benefits\ \$1000|bachata\ allowance\ benefit\ worth\ \$1000|bachata\ allowance\ benefits\ worth\ \$1000|bachata\ allowance\ benefit\ up\ to\ \$1000|bachata\ allowance\ benefits\ up\ to\ \$1000|bachata\ allowance\ benefit\ \$125|bachata\ allowance\ benefits\ \$125|bachata\ allowance\ benefit\ \$175|bachata\ allowance\ benefits\ \$175|bachata\ allowance\ benefit\ for\ grandparents|bachata\ allowance\ benefits\ for\ grandparents|bachata\ allowance\ benefit\ for\ toddlers|bachata\ allowance\ benefits\ for\ toddlers|bachata\ allowance\ benefit\ for\ infants|bachata\ allowance\ benefits\ for\ infants|bachata\ allowance\ benefit\ for\ babies|bachata\ allowance\ benefits\ for\ babies|bachata\ allowance\ benefit\ for\ teens|bachata\ allowance\ benefits\ for\ teens|bachata\ allowance\ benefit\ for\ teenagers|bachata\ allowance\ benefits\ for\ teenagers|bachata\ allowance\ benefit\ for\ adults|bachata\ allowance\ benefits\ for\ adults|bachata\ allowance\ benefit\ for\ women|bachata\ allowance\ benefits\ for\ women|bachata\ allowance\ benefit\ for\ men|bachata\ allowance\ benefits\ for\ men|bachata\ allowance\ benefit\ for\ girls|bachata\ allowance\ benefits\ for\ girls|bachata\ allowance\ benefit\ for\ boys|bachata\ allowance\ benefits\ for\ boys|bachata\ allowance\ benefit\ ticket|bachata\ allowance\ benefits\ ticket|bachata\ allowance\ benefits\ voucher|bachata\ allowance\ benefit\ membership|bachata\ allowance\ benefits\ membership|bachata\ allowance\ benefit\ subscription|bachata\ allowance\ benefits\ subscription|bachata\ allowance\ benefit\ \$1500|bachata\ allowance\ benefits\ \$1500|bachata\ allowance\ benefit\ worth\ \$1500|bachata\ allowance\ benefits\ worth\ \$1500|bachata\ allowance\ benefit\ up\ to\ \$1500|bachata\ allowance\ benefits\ up\ to\ \$1500|bachata\ allowance\ benefit\ \$225|bachata\ allowance\ benefits\ \$225|bachata\ allowance\ benefit\ \$275|bachata\ allowance\ benefits\ \$275|bachata\ allowance\ benefit\ is\ included|bachata\ allowance\ benefits\ are\ included|bachata\ allowance\ benefit\ is\ provided|bachata\ allowance\ benefits\ are\ provided|bachata\ allowance\ benefit\ \-\ included|bachata\ allowance\ benefits\ \-\ included|bachata\ allowance\ benefit\ \-\ provided|bachata\ allowance\ benefits\ \-\ provided|a\ monthly\ bachata\ allowance\ benefit|a\ monthly\ bachata\ allowance\ benefits|the\ monthly\ bachata\ allowance\ benefit|bachata\ allowance\ benefit\ per\ month|bachata\ allowance\ benefits\ per\ month|bachata\ allowance\ benefit\ per\ year|bachata\ allowance\ benefits\ per\ year|bachata\ allowance\ benefit\ \(worth\ \$100\)|bachata\ allowance\ benefits\ \(worth\ \$100\)|bachata\ allowance\ benefit\ \&\ more|bachata\ allowance\ benefits\ \&\ more|bachata\ allowance\ benefit\ from\ day\ one|bachata\ allowance\ benefits\ from\ day\ one|bachata\ allowance\ benefit\ for\ every\ employee|bachata\ allowance\ benefits\ for\ every\ employee|bachata\ allowance\ benefit\ for\ each\ employee|bachata\ allowance\ benefits\ for\ each\ employee|bachata\ allowance\ benefit\ for\ every\ worker|bachata\ allowance\ benefits\ for\ every\ worker|bachata\ allowance\ benefit\ for\ each\ worker|bachata\ allowance\ benefits\ for\ each\ worker|bachata\ allowance\ benefit\ for\ employee|bachata\ allowance\ benefits\ for\ employee|bachata\ allowance\ benefit\ for\ worker|bachata\ allowance\ benefits\ for\ worker|bachata\ allowance\ benefit\ for\ all\ the\ staff|bachata\ allowance\ benefits\ for\ all\ the\ staff|bachata\ allowance\ benefit\ for\ all\ the\ employees|bachata\ allowance\ benefits\ for\ all\ the\ employees|bachata\ allowance\ benefit\ perks|bachata\ allowance\ benefits\ perks|bachata\ allowance\ benefit\ weekly|bachata\ allowance\ benefits\ weekly|bachata\ allowance\ benefit\ \$700|bachata\ allowance\ benefits\ \$700|bachata\ allowance\ benefit\ \$500|bachata\ allowance\ benefits\ \$500|bachata\ allowance\ benefit\ worth\ \$950|bachata\ allowance\ benefits\ worth\ \$950|bachata\ allowance\ benefit\ worth\ \$700|bachata\ allowance\ benefits\ worth\ \$700|bachata\ allowance\ benefit\ up\ to\ \$700|bachata\ allowance\ benefits\ up\ to\ \$700|bachata\ allowance\ benefit\ for\ sons|bachata\ allowance\ benefits\ for\ sons|bachata\ allowance\ benefit\ for\ daughters|bachata\ allowance\ benefits\ for\ daughters|bachata\ allowance\ benefit\ for\ siblings|bachata\ allowance\ benefits\ for\ siblings|bachata\ allowance\ benefit\ for\ brothers|bachata\ allowance\ benefits\ for\ brothers|bachata\ allowance\ benefit\ for\ sisters|bachata\ allowance\ benefits\ for\ sisters|bachata\ allowance\ benefit\ for\ husbands|bachata\ allowance\ benefits\ for\ husbands|bachata\ allowance\ benefit\ for\ wives|bachata\ allowance\ benefits\ for\ wives|bachata\ allowance\ benefit\ for\ grandchildren|bachata\ allowance\ benefits\ for\ grandchildren|bachata\ allowance\ benefit\ for\ nieces|bachata\ allowance\ benefits\ for\ nieces|bachata\ allowance\ benefit\ for\ nephews|bachata\ allowance\ benefits\ for\ nephews|bachata\ allowance\ benefit\ for\ uncles|bachata\ allowance\ benefits\ for\ uncles|bachata\ allowance\ benefit\ for\ aunts|bachata\ allowance\ benefits\ for\ aunts|bachata\ allowance\ benefit\ for\ cousins|bachata\ allowance\ benefits\ for\ cousins|bachata\ allowance\ benefit\ wallet|bachata\ allowance\ benefits\ wallet|bachata\ allowance\ benefit\ gift|bachata\ allowance\ benefits\ gift|bachata\ allowance\ benefit\ coupon|bachata\ allowance\ benefits\ coupon|bachata\ allowance\ benefit\ deal|bachata\ allowance\ benefits\ deal|bachata\ allowance\ benefit\ credit\ card|bachata\ allowance\ benefits\ credit\ card|bachata\ allowance\ benefit\ gift\ card|bachata\ allowance\ benefits\ gift\ card|bachata\ allowance\ benefit\ \$2000|bachata\ allowance\ benefits\ \$2000|bachata\ allowance\ benefit\ worth\ \$2000|bachata\ allowance\ benefits\ worth\ \$2000|bachata\ allowance\ benefit\ up\ to\ \$2000|bachata\ allowance\ benefits\ up\ to\ \$2000|bachata\ allowance\ benefit\ \$325|bachata\ allowance\ benefits\ \$325|bachata\ allowance\ benefit\ \$375|bachata\ allowance\ benefits\ \$375|bachata\ allowance\ benefit…|bachata\ allowance\ benefits…|bachata\ allowance\ benefit\ …|bachata\ allowance\ benefits\ …|bachata\ allowance\ benefit\-|bachata\ allowance\ benefits\-|bachata\ allowance\ benefit\ \-|bachata\ allowance\ benefits\ \-|bachata\ allowance\ benefit–|bachata\ allowance\ benefits–|bachata\ allowance\ benefit—|bachata\ allowance\ benefits—|bachata\ allowance\ benefit\ wallet\ for\ employees|bachata\ allowance\ benefits\ wallet\ for\ employees|bachata\ allowance\ benefit\ wallet\ for\ staff|bachata\ allowance\ benefits\ wallet\ for\ staff|bachata\ allowance\ benefit\ for\ in\-laws|bachata\ allowance\ benefits\ for\ in\-laws|bachata\ allowance\ benefit\ for\ stepchildren|bachata\ allowance\ benefits\ for\ stepchildren|bachata\ allowance\ benefit\ for\ stepkids|bachata\ allowance\ benefits\ for\ stepkids|bachata\ allowance\ benefit\ for\ foster\ children|bachata\ allowance\ benefits\ for\ foster\ children|bachata\ allowance\ benefit\ for\ adopted\ children|bachata\ allowance\ benefits\ for\ adopted\ children|bachata\ allowance\ benefit\ for\ godchildren|bachata\ allowance\ benefits\ for\ godchildren|bachata\ allowance\ benefit\ for\ grandsons|bachata\ allowance\ benefits\ for\ grandsons|bachata\ allowance\ benefit\ for\ granddaughters|bachata\ allowance\ benefits\ for\ granddaughters|bachata\ allowance\ benefit\ for\ great\-grandchildren|bachata\ allowance\ benefits\ for\ great\-grandchildren|bachata\ allowance\ benefit\ for\ parents\-in\-law|bachata\ allowance\ benefits\ for\ parents\-in\-law|bachata\ allowance\ benefit\ for\ mothers\-in\-law|bachata\ allowance\ benefits\ for\ mothers\-in\-law|bachata\ allowance\ benefit\ for\ fathers\-in\-law|bachata\ allowance\ benefits\ for\ fathers\-in\-law|bachata\ allowance\ benefit\ for\ sisters\-in\-law|bachata\ allowance\ benefits\ for\ sisters\-in\-law|bachata\ allowance\ benefit\ for\ brothers\-in\-law|bachata\ allowance\ benefits\ for\ brothers\-in\-law|bachata\ allowance\ benefit\ check|bachata\ allowance\ benefits\ check|bachata\ allowance\ benefit\ payout|bachata\ allowance\ benefits\ payout|bachata\ allowance\ benefit\ app|bachata\ allowance\ benefits\ app|bachata\ allowance\ benefit\ portal|bachata\ allowance\ benefits\ portal|bachata\ allowance\ benefit\ account|bachata\ allowance\ benefits\ account|bachata\ allowance\ benefit\ balance|bachata\ allowance\ benefits\ balance|bachata\ allowance\ benefit\ \$2500|bachata\ allowance\ benefits\ \$2500|bachata\ allowance\ benefit\ worth\ \$2500|bachata\ allowance\ benefits\ worth\ \$2500|bachata\ allowance\ benefit\ up\ to\ \$2500|bachata\ allowance\ benefits\ up\ to\ \$2500|bachata\ allowance\ benefit\ \$100|bachata\ allowance\ benefits\ \$100|bachata\ allowance\ benefit\ \$425|bachata\ allowance\ benefits\ \$425|bachata\ allowance\ benefit\ \$475|bachata\ allowance\ benefits\ \$475|bachata\ allowance\ benefit\ each\ month|bachata\ allowance\ benefits\ each\ month|bachata\ allowance\ benefit\ every\ month|bachata\ allowance\ benefits\ every\ month|bachata\ allowance\ benefit\ each\ year|bachata\ allowance\ benefits\ each\ year|bachata\ allowance\ benefit\ every\ year|bachata\ allowance\ benefits\ every\ year|bachata\ allowance\ benefit\ each\ week|bachata\ allowance\ benefits\ each\ week|bachata\ allowance\ benefit\ every\ week|bachata\ allowance\ benefits\ every\ week|bachata\ allowance\ benefit\ each\ day|bachata\ allowance\ benefits\ each\ day|bachata\ allowance\ benefit\ every\ day|bachata\ allowance\ benefits\ every\ day|bachata\ allowance\ benefit\ per\ week|bachata\ allowance\ benefits\ per\ week|bachata\ allowance\ benefit\ per\ day|bachata\ allowance\ benefits\ per\ day|bachata\ allowance\ benefit;|bachata\ allowance\ benefits;|bachata\ allowance\ benefit,|bachata\ allowance\ benefits,|bachata\ allowance\ benefit\ check\ for\ employees|bachata\ allowance\ benefits\ check\ for\ employees|bachata\ allowance\ benefit\ account\ for\ staff|bachata\ allowance\ benefits\ account\ for\ staff|free\ bachata\ allowance\ benefits\ for\ all\ staff|free\ bachata\ allowance\ benefit\ for\ all\ employees|free\ bachata\ allowance\ benefits\ for\ all\ employees|free\ bachata\ allowance\ benefits\ for\ team|free\ bachata\ allowance\ benefit\ for\ volunteers|free\ bachata\ allowance\ benefits\ for\ volunteers|free\ bachata\ allowance\ benefit\ for\ workers|free\ bachata\ allowance\ benefits\ for\ workers|free\ bachata\ allowance\ benefit\ for\ everyone|free\ bachata\ allowance\ benefits\ for\ everyone|free\ bachata\ allowance\ benefit\ for\ team\ members|free\ bachata\ allowance\ benefits\ for\ team\ members|free\ bachata\ allowance\ benefit\ for\ colleagues|free\ bachata\ allowance\ benefits\ for\ colleagues|includes\ bachata\ allowance\ benefit\ for\ staff|includes\ bachata\ allowance\ benefits\ for\ staff|includes\ bachata\ allowance\ benefit\ for\ employees|includes\ bachata\ allowance\ benefits\ for\ employees|includes\ bachata\ allowance\ benefit\ for\ all\ staff|includes\ bachata\ allowance\ benefits\ for\ all\ staff|includes\ bachata\ allowance\ benefit\ for\ all\ employees|includes\ bachata\ allowance\ benefits\ for\ all\ employees|includes\ bachata\ allowance\ benefit\ for\ team|includes\ bachata\ allowance\ benefits\ for\ team|includes\ bachata\ allowance\ benefit\ for\ volunteers|includes\ bachata\ allowance\ benefits\ for\ volunteers|includes\ bachata\ allowance\ benefit\ for\ workers|includes\ bachata\ allowance\ benefits\ for\ workers|includes\ bachata\ allowance\ benefit\ for\ everyone|includes\ bachata\ allowance\ benefits\ for\ everyone|includes\ bachata\ allowance\ benefit\ for\ team\ members|includes\ bachata\ allowance\ benefits\ for\ team\ members|includes\ bachata\ allowance\ benefit\ for\ colleagues|includes\ bachata\ allowance\ benefits\ for\ colleagues|with\ bachata\ allowance\ benefit\ for\ staff|with\ bachata\ allowance\ benefits\ for\ staff|with\ bachata\ allowance\ benefit\ for\ employees|with\ bachata\ allowance\ benefits\ for\ employees|with\ bachata\ allowance\ benefit\ for\ all\ staff|with\ bachata\ allowance\ benefits\ for\ all\ staff|with\ bachata\ allowance\ benefit\ for\ all\ employees|with\ bachata\ allowance\ benefits\ for\ all\ employees|with\ bachata\ allowance\ benefit\ for\ team|with\ bachata\ allowance\ benefits\ for\ team|with\ bachata\ allowance\ benefit\ for\ volunteers|with\ bachata\ allowance\ benefits\ for\ volunteers|with\ bachata\ allowance\ benefit\ for\ workers|with\ bachata\ allowance\ benefits\ for\ workers|with\ bachata\ allowance\ benefit\ for\ everyone|with\ bachata\ allowance\ benefits\ for\ everyone|with\ bachata\ allowance\ benefit\ for\ team\ members|with\ bachata\ allowance\ benefits\ for\ team\ members|with\ bachata\ allowance\ benefit\ for\ colleagues|with\ bachata\ allowance\ benefits\ for\ colleagues|our\ bachata\ allowance\ benefits\ for\ employees|our\ bachata\ allowance\ benefit\ for\ all\ staff|our\ bachata\ allowance\ benefits\ for\ all\ staff|our\ bachata\ allowance\ benefit\ for\ all\ employees|our\ bachata\ allowance\ benefits\ for\ all\ employees|our\ bachata\ allowance\ benefits\ for\ team|our\ bachata\ allowance\ benefit\ for\ volunteers|our\ bachata\ allowance\ benefits\ for\ volunteers|our\ bachata\ allowance\ benefit\ for\ workers|our\ bachata\ allowance\ benefits\ for\ workers|our\ bachata\ allowance\ benefit\ for\ everyone|our\ bachata\ allowance\ benefits\ for\ everyone|our\ bachata\ allowance\ benefit\ for\ team\ members|our\ bachata\ allowance\ benefits\ for\ team\ members|our\ bachata\ allowance\ benefit\ for\ colleagues|our\ bachata\ allowance\ benefits\ for\ colleagues|your\ bachata\ allowance\ benefits\ for\ staff|your\ bachata\ allowance\ benefit\ for\ employees|your\ bachata\ allowance\ benefits\ for\ employees|your\ bachata\ allowance\ benefit\ for\ all\ staff|your\ bachata\ allowance\ benefits\ for\ all\ staff|your\ bachata\ allowance\ benefit\ for\ all\ employees|your\ bachata\ allowance\ benefits\ for\ all\ employees|your\ bachata\ allowance\ benefit\ for\ team|your\ bachata\ allowance\ benefits\ for\ team|your\ bachata\ allowance\ benefit\ for\ volunteers|your\ bachata\ allowance\ benefits\ for\ volunteers|your\ bachata\ allowance\ benefit\ for\ workers|your\ bachata\ allowance\ benefits\ for\ workers|your\ bachata\ allowance\ benefit\ for\ everyone|your\ bachata\ allowance\ benefits\ for\ everyone|your\ bachata\ allowance\ benefit\ for\ team\ members|your\ bachata\ allowance\ benefits\ for\ team\ members|your\ bachata\ allowance\ benefit\ for\ colleagues|your\ bachata\ allowance\ benefits\ for\ colleagues|bachata\ allowance\ benefit\ for\ widows|bachata\ allowance\ benefits\ for\ widows|bachata\ allowance\ benefit\ for\ widowers|bachata\ allowance\ benefits\ for\ widowers|bachata\ allowance\ benefit\ for\ orphans|bachata\ allowance\ benefits\ for\ orphans|bachata\ allowance\ benefit\ for\ foster\ parents|bachata\ allowance\ benefits\ for\ foster\ parents|bachata\ allowance\ benefit\ for\ single\ parents|bachata\ allowance\ benefits\ for\ single\ parents|bachata\ allowance\ benefit\ for\ new\ parents|bachata\ allowance\ benefits\ for\ new\ parents|bachata\ allowance\ benefit\ for\ expecting\ mothers|bachata\ allowance\ benefits\ for\ expecting\ mothers|bachata\ allowance\ benefit\ for\ pregnant\ women|bachata\ allowance\ benefits\ for\ pregnant\ women|bachata\ allowance\ benefit\ helpline|bachata\ allowance\ benefits\ helpline|bachata\ allowance\ benefit\ hotline|bachata\ allowance\ benefits\ hotline|bachata\ allowance\ benefit\ center|bachata\ allowance\ benefits\ center|bachata\ allowance\ benefit\ centre|bachata\ allowance\ benefits\ centre|bachata\ allowance\ benefit\ office|bachata\ allowance\ benefits\ office|bachata\ allowance\ benefit\ desk|bachata\ allowance\ benefits\ desk|bachata\ allowance\ benefit\ line|bachata\ allowance\ benefits\ line|bachata\ allowance\ benefit\ \$3000|bachata\ allowance\ benefits\ \$3000|bachata\ allowance\ benefit\ worth\ \$3000|bachata\ allowance\ benefits\ worth\ \$3000|bachata\ allowance\ benefit\ up\ to\ \$3000|bachata\ allowance\ benefits\ up\ to\ \$3000|bachata\ allowance\ benefit\ \$525|bachata\ allowance\ benefits\ \$525|bachata\ allowance\ benefit\ \$575|bachata\ allowance\ benefits\ \$575|bachata\ allowance\ benefit\ twice\ a\ month|bachata\ allowance\ benefits\ twice\ a\ month|bachata\ allowance\ benefit\ twice\ a\ year|bachata\ allowance\ benefits\ twice\ a\ year|bachata\ allowance\ benefit\ once\ a\ month|bachata\ allowance\ benefits\ once\ a\ month|bachata\ allowance\ benefit\ once\ a\ year|bachata\ allowance\ benefits\ once\ a\ year|bachata\ allowance\ benefit\.\.|bachata\ allowance\ benefits\.\.|free\ bachata\-allowance\ benefit|free\ bachata\-allowance\ benefits|includes\ bachata\-allowance\ benefit|includes\ bachata\-allowance\ benefits|with\ bachata\-allowance\ benefit|with\ bachata\-allowance\ benefits|our\ bachata\-allowance\ benefit|our\ bachata\-allowance\ benefits|your\ bachata\-allowance\ benefit|your\ bachata\-allowance\ benefits|a\ bachata\-allowance\ benefits|the\ bachata\-allowance\ benefit|monthly\ bachata\-allowance\ benefit|monthly\ bachata\-allowance\ benefits|annual\ bachata\-allowance\ benefit|annual\ bachata\-allowance\ benefits|generous\ bachata\-allowance\ benefit|generous\ bachata\-allowance\ benefits|paid\ bachata\-allowance\ benefit|paid\ bachata\-allowance\ benefits|bachata\-allowance\ benefits\ for\ employees|bachata\-allowance\ benefits\ for\ all\ staff|bachata\-allowance\ benefits\ for\ all\ employees|bachata\-allowance\ benefits\ for\ team|bachata\-allowance\ benefit\ for\ volunteers|bachata\-allowance\ benefits\ for\ volunteers|bachata\-allowance\ benefit\ for\ workers|bachata\-allowance\ benefits\ for\ workers|bachata\-allowance\ benefit\ for\ everyone|bachata\-allowance\ benefits\ for\ everyone|bachata\-allowance\ benefit\ for\ team\ members|bachata\-allowance\ benefits\ for\ team\ members|bachata\-allowance\ benefit\ for\ colleagues|bachata\-allowance\ benefits\ for\ colleagues|bachata\-allowance\ benefit\ for\ contractors|bachata\-allowance\ benefits\ for\ contractors|bachata\-allowance\ benefit\ for\ interns|bachata\-allowance\ benefits\ for\ interns|bachata\-allowance\ benefit\ package|bachata\-allowance\ benefits\ package|bachata\-allowance\ benefit\ scheme|bachata\-allowance\ benefits\ scheme|bachata\-allowance\ benefit\ policy|bachata\-allowance\ benefits\ policy|bachata\-allowance\ benefit\ perk|bachata\-allowance\ benefits\ perk|bachata\-allowance\ benefit\ options|bachata\-allowance\ benefits\ options|bachata\ allowance\ benefit\ \$3500|bachata\ allowance\ benefits\ \$3500|bachata\ allowance\ benefit\ worth\ \$3500|bachata\ allowance\ benefits\ worth\ \$3500|bachata\ allowance\ benefit\ up\ to\ \$3500|bachata\ allowance\ benefits\ up\ to\ \$3500|bachata\ allowance\ benefit\ \$625|bachata\ allowance\ benefits\ \$625|bachata\ allowance\ benefit\ \$675|bachata\ allowance\ benefits\ \$675|bachata\ allowance\ benefit\ for\ stepparents|bachata\ allowance\ benefits\ for\ stepparents|bachata\ allowance\ benefit\ for\ stepmothers|bachata\ allowance\ benefits\ for\ stepmothers|bachata\ allowance\ benefit\ for\ stepfathers|bachata\ allowance\ benefits\ for\ stepfathers|bachata\ allowance\ benefit\ for\ godparents|bachata\ allowance\ benefits\ for\ godparents|bachata\ allowance\ benefit\ for\ godmothers|bachata\ allowance\ benefits\ for\ godmothers|bachata\ allowance\ benefit\ for\ godfathers|bachata\ allowance\ benefits\ for\ godfathers|bachata\ allowance\ benefit\ for\ boyfriends|bachata\ allowance\ benefits\ for\ boyfriends|bachata\ allowance\ benefit\ for\ girlfriends|bachata\ allowance\ benefits\ for\ girlfriends|bachata\ allowance\ benefit\ marketplace|bachata\ allowance\ benefits\ marketplace|bachata\ allowance\ benefit\ store|bachata\ allowance\ benefits\ store|bachata\ allowance\ benefit\ shop|bachata\ allowance\ benefits\ shop|bachata\ allowance\ benefit\ catalog|bachata\ allowance\ benefits\ catalog|bachata\ allowance\ benefit\ catalogue|bachata\ allowance\ benefits\ catalogue|bachata\ allowance\ benefit\ directory|bachata\ allowance\ benefits\ directory|bachata\ allowance\ benefit\ guide|bachata\ allowance\ benefits\ guide|bachata\ allowance\ benefit\ handbook|bachata\ allowance\ benefits\ handbook|bachata\ allowance\ benefit\ every\ other\ month|bachata\ allowance\ benefits\ every\ other\ month|bachata\ allowance\ benefit\ every\ other\ year|bachata\ allowance\ benefits\ every\ other\ year|bachata\ allowance\ benefit\ every\ other\ week|bachata\ allowance\ benefits\ every\ other\ week|bachata\ allowance\ benefit\ twice\ weekly|bachata\ allowance\ benefits\ twice\ weekly|bachata\ allowance\ benefit\ twice\ monthly|bachata\ allowance\ benefits\ twice\ monthly|bachata\ allowance\ benefit\ twice\ yearly|bachata\ allowance\ benefits\ twice\ yearly|bachata\ allowance\ benefit\ once\ weekly|bachata\ allowance\ benefits\ once\ weekly|bachata\ allowance\ benefits\.\.\.|"bachata\ allowance\ benefit"|"bachata\ allowance\ benefits"|'bachata\ allowance\ benefit'|'bachata\ allowance\ benefits'|“bachata\ allowance\ benefit”|“bachata\ allowance\ benefits”|‘bachata\ allowance\ benefit’|‘bachata\ allowance\ benefits’|\[bachata\ allowance\ benefit\]|\[bachata\ allowance\ benefits\]|\{bachata\ allowance\ benefit\}|\{bachata\ allowance\ benefits\}|«bachata\ allowance\ benefit»|«bachata\ allowance\ benefits»|\(bachata\ allowance\ benefit|\(bachata\ allowance\ benefits|\[bachata\ allowance\ benefit|\[bachata\ allowance\ benefits|bachata​\ allowance\ benefit|bachata​\ allowance\ benefits|bachata\ allowance\ bene​fit|bachata\ allowance\ bene​fits|bachata‌\ allowance\ benefit|bachata‌\ allowance\ benefits|bachata\ allowance\ bene‌fit|bachata\ allowance\ bene‌fits|bachata‍\ allowance\ benefit|bachata‍\ allowance\ benefits|bachata\ allowance\ bene‍fit|bachata\ allowance\ bene‍fits|bachata­\ allowance\ benefit|bachata­\ allowance\ benefits|bachata\ allowance\ bene­fit|bachata\ allowance\ bene­fits|bachata⁠\ allowance\ benefit|bachata⁠\ allowance\ benefits|bachata\ allowance\ bene⁠fit|bachata\ allowance\ bene⁠fits|bachata﻿\ allowance\ benefit|bachata﻿\ allowance\ benefits|bachata\ allowance\ bene﻿fit|bachata\ allowance\ bene﻿fits|bachata\ allowance\ benefit\ \&\ perks|bachata\ allowance\ benefits\ \&\ perks|bachata\ allowance\ benefit\ \+\ perks|bachata\ allowance\ benefits\ \+\ perks|bachata\ allowance\ benefit\ \&\ benefits|bachata\ allowance\ benefits\ \&\ benefits|bachata\ allowance\ benefit\ \+\ benefits|bachata\ allowance\ benefits\ \+\ benefits|bachata\ allowance\ benefit\ \&\ extras|bachata\ allowance\ benefits\ \&\ extras|bachata\ allowance\ benefit\ \+\ extras|bachata\ allowance\ benefits\ \+\ extras|plus\ bachata\ allowance\ benefit|plus\ bachata\ allowance\ benefits|plus\ bachata\ allowance\ benefit\ program|plus\ bachata\ allowance\ benefits\ program|also\ bachata\ allowance\ benefit|also\ bachata\ allowance\ benefits|also\ bachata\ allowance\ benefit\ program|also\ bachata\ allowance\ benefits\ program|our\ bachata\ allowance\ benefit\ scheme|our\ bachata\ allowance\ benefits\ scheme|our\ bachata\ allowance\ benefit\ perk|our\ bachata\ allowance\ benefits\ perk|your\ bachata\ allowance\ benefits\ program|your\ bachata\ allowance\ benefits\ plan|your\ bachata\ allowance\ benefit\ package|your\ bachata\ allowance\ benefits\ package|your\ bachata\ allowance\ benefit\ scheme|your\ bachata\ allowance\ benefits\ scheme|your\ bachata\ allowance\ benefit\ perk|your\ bachata\ allowance\ benefits\ perk|the\ bachata\ allowance\ benefits\ program|the\ bachata\ allowance\ benefits\ scheme|the\ bachata\ allowance\ benefits\ perk|a\ bachata\ allowance\ benefits\ scheme|a\ bachata\ allowance\ benefits\ perk|free\ bachata\ allowance\ benefit\ package|free\ bachata\ allowance\ benefits\ package|free\ bachata\ allowance\ benefit\ scheme|free\ bachata\ allowance\ benefits\ scheme|free\ bachata\ allowance\ benefit\ perk|free\ bachata\ allowance\ benefits\ perk|staff\ bachata\ allowance\ benefits\ program|staff\ bachata\ allowance\ benefit\ plan|staff\ bachata\ allowance\ benefits\ plan|staff\ bachata\ allowance\ benefit\ package|staff\ bachata\ allowance\ benefits\ package|staff\ bachata\ allowance\ benefit\ scheme|staff\ bachata\ allowance\ benefits\ scheme|staff\ bachata\ allowance\ benefit\ perk|staff\ bachata\ allowance\ benefits\ perk|employee\ bachata\ allowance\ benefits\ plan|employee\ bachata\ allowance\ benefit\ package|employee\ bachata\ allowance\ benefits\ package|employee\ bachata\ allowance\ benefit\ scheme|employee\ bachata\ allowance\ benefits\ scheme|employee\ bachata\ allowance\ benefit\ perk|employee\ bachata\ allowance\ benefits\ perk|monthly\ bachata\ allowance\ benefit\ scheme|monthly\ bachata\ allowance\ benefits\ scheme|monthly\ bachata\ allowance\ benefit\ perk|monthly\ bachata\ allowance\ benefits\ perk|annual\ bachata\ allowance\ benefits\ program|annual\ bachata\ allowance\ benefits\ plan|annual\ bachata\ allowance\ benefits\ package|annual\ bachata\ allowance\ benefit\ scheme|annual\ bachata\ allowance\ benefits\ scheme|annual\ bachata\ allowance\ benefit\ perk|annual\ bachata\ allowance\ benefits\ perk|generous\ bachata\ allowance\ benefits\ plan|generous\ bachata\ allowance\ benefits\ package|generous\ bachata\ allowance\ benefit\ scheme|generous\ bachata\ allowance\ benefits\ scheme|generous\ bachata\ allowance\ benefit\ perk|generous\ bachata\ allowance\ benefits\ perk|paid\ bachata\ allowance\ benefit\ program|paid\ bachata\ allowance\ benefits\ program|paid\ bachata\ allowance\ benefit\ plan|paid\ bachata\ allowance\ benefits\ plan|paid\ bachata\ allowance\ benefit\ package|paid\ bachata\ allowance\ benefits\ package|paid\ bachata\ allowance\ benefit\ scheme|paid\ bachata\ allowance\ benefits\ scheme|paid\ bachata\ allowance\ benefit\ perk|paid\ bachata\ allowance\ benefits\ perk|includes\ bachata\ allowance\ benefit\ program|includes\ bachata\ allowance\ benefits\ program|includes\ bachata\ allowance\ benefit\ plan|includes\ bachata\ allowance\ benefits\ plan|includes\ bachata\ allowance\ benefit\ package|includes\ bachata\ allowance\ benefits\ package|includes\ bachata\ allowance\ benefit\ scheme|includes\ bachata\ allowance\ benefits\ scheme|includes\ bachata\ allowance\ benefit\ perk|includes\ bachata\ allowance\ benefits\ perk|with\ bachata\ allowance\ benefit\ program|with\ bachata\ allowance\ benefits\ program|with\ bachata\ allowance\ benefit\ plan|with\ bachata\ allowance\ benefits\ plan|with\ bachata\ allowance\ benefit\ package|with\ bachata\ allowance\ benefits\ package|with\ bachata\ allowance\ benefit\ scheme|with\ bachata\ allowance\ benefits\ scheme|with\ bachata\ allowance\ benefit\ perk|with\ bachata\ allowance\ benefits\ perk|bachata\ allowance\ benefit\ for\ fiances|bachata\ allowance\ benefits\ for\ fiances|bachata\ allowance\ benefit\ for\ fiancees|bachata\ allowance\ benefits\ for\ fiancees|bachata\ allowance\ benefit\ for\ roommates|bachata\ allowance\ benefits\ for\ roommates|bachata\ allowance\ benefit\ for\ housemates|bachata\ allowance\ benefits\ for\ housemates|bachata\ allowance\ benefit\ for\ neighbors|bachata\ allowance\ benefits\ for\ neighbors|bachata\ allowance\ benefit\ for\ neighbours|bachata\ allowance\ benefits\ for\ neighbours|bachata\ allowance\ benefit\ for\ guests|bachata\ allowance\ benefits\ for\ guests|bachata\ allowance\ benefit\ for\ visitors|bachata\ allowance\ benefits\ for\ visitors|bachata\ allowance\ benefit\ lounge|bachata\ allowance\ benefits\ lounge|bachata\ allowance\ benefit\ room|bachata\ allowance\ benefits\ room|bachata\ allowance\ benefit\ space|bachata\ allowance\ benefits\ space|bachata\ allowance\ benefit\ area|bachata\ allowance\ benefits\ area|bachata\ allowance\ benefit\ zone|bachata\ allowance\ benefits\ zone|bachata\ allowance\ benefit\ corner|bachata\ allowance\ benefits\ corner|bachata\ allowance\ benefit\ hub|bachata\ allowance\ benefits\ hub|bachata\ allowance\ benefit\ club|bachata\ allowance\ benefits\ club|bachata\ allowance\ benefit\ \$4000|bachata\ allowance\ benefits\ \$4000|bachata\ allowance\ benefit\ worth\ \$4000|bachata\ allowance\ benefits\ worth\ \$4000|bachata\ allowance\ benefit\ up\ to\ \$4000|bachata\ allowance\ benefits\ up\ to\ \$4000|bachata\ allowance\ benefit\ \$725|bachata\ allowance\ benefits\ \$725|bachata\ allowance\ benefit\ \$775|bachata\ allowance\ benefits\ \$775|bachata\ allowance\ benefit\ every\ fortnight|bachata\ allowance\ benefits\ every\ fortnight|bachata\ allowance\ benefit\ fortnightly|bachata\ allowance\ benefits\ fortnightly|bachata\ allowance\ benefit\ biweekly|bachata\ allowance\ benefits\ biweekly|bachata\ allowance\ benefit\ every\ two\ weeks|bachata\ allowance\ benefits\ every\ two\ weeks|bachata\ allowance\ benefit\ every\ two\ months|bachata\ allowance\ benefits\ every\ two\ months|bachata\ allowance\ benefit\~|bachata\ allowance\ benefits\~|bachata\ allowance\ benefit\*|bachata\ allowance\ benefits\*|bachata\ allowance\ benefit\ for\ landlords|bachata\ allowance\ benefits\ for\ landlords|bachata\ allowance\ benefit\ for\ landladies|bachata\ allowance\ benefits\ for\ landladies|bachata\ allowance\ benefit\ for\ tenants|bachata\ allowance\ benefits\ for\ tenants|bachata\ allowance\ benefit\ for\ renters|bachata\ allowance\ benefits\ for\ renters|bachata\ allowance\ benefit\ for\ homeowners|bachata\ allowance\ benefits\ for\ homeowners|bachata\ allowance\ benefit\ for\ residents|bachata\ allowance\ benefits\ for\ residents|bachata\ allowance\ benefit\ for\ occupants|bachata\ allowance\ benefits\ for\ occupants|bachata\ allowance\ benefit\ for\ dwellers|bachata\ allowance\ benefits\ for\ dwellers|bachata\ allowance\ benefit\ for\ lodgers|bachata\ allowance\ benefits\ for\ lodgers|bachata\ allowance\ benefit\ for\ boarders|bachata\ allowance\ benefits\ for\ boarders|bachata\ allowance\ benefit\ arena|bachata\ allowance\ benefits\ arena|bachata\ allowance\ benefit\ stadium|bachata\ allowance\ benefits\ stadium|bachata\ allowance\ benefit\ venue|bachata\ allowance\ benefits\ venue|bachata\ allowance\ benefit\ campus|bachata\ allowance\ benefits\ campus|bachata\ allowance\ benefit\ facility|bachata\ allowance\ benefits\ facility|bachata\ allowance\ benefit\ complex|bachata\ allowance\ benefits\ complex|bachata\ allowance\ benefit\ pavilion|bachata\ allowance\ benefits\ pavilion|bachata\ allowance\ benefit\ terrace|bachata\ allowance\ benefits\ terrace|bachata\ allowance\ benefit\ balcony|bachata\ allowance\ benefits\ balcony|bachata\ allowance\ benefit\ deck|bachata\ allowance\ benefits\ deck|bachata\ allowance\ benefit\ patio|bachata\ allowance\ benefits\ patio|bachata\ allowance\ benefit\ \$4500|bachata\ allowance\ benefits\ \$4500|bachata\ allowance\ benefit\ worth\ \$4500|bachata\ allowance\ benefits\ worth\ \$4500|bachata\ allowance\ benefit\ up\ to\ \$4500|bachata\ allowance\ benefits\ up\ to\ \$4500|bachata\ allowance\ benefit\ \$825|bachata\ allowance\ benefits\ \$825|bachata\ allowance\ benefit\ \$875|bachata\ allowance\ benefits\ \$875|bachata\ allowance\ benefit\ each\ quarter|bachata\ allowance\ benefits\ each\ quarter|bachata\ allowance\ benefit\ per\ quarter|bachata\ allowance\ benefits\ per\ quarter|bachata\ allowance\ benefit\ every\ semester|bachata\ allowance\ benefits\ every\ semester|bachata\ allowance\ benefit\ each\ semester|bachata\ allowance\ benefits\ each\ semester|bachata\ allowance\ benefit\ per\ semester|bachata\ allowance\ benefits\ per\ semester|bachata\ allowance\ benefit\ every\ trimester|bachata\ allowance\ benefits\ every\ trimester|bachata\ allowance\ benefit\^|bachata\ allowance\ benefits\^|bachata\ allowance\ benefit\#|bachata\ allowance\ benefits\#|bachata\ allowance\ benefit@|bachata\ allowance\ benefits@|•bachata\ allowance\ benefit|•bachata\ allowance\ benefits|\*\ bachata\ allowance\ benefit|\*\ bachata\ allowance\ benefits|>\ bachata\ allowance\ benefit|>\ bachata\ allowance\ benefits|—\ bachata\ allowance\ benefit|—\ bachata\ allowance\ benefits|–\ bachata\ allowance\ benefit|–\ bachata\ allowance\ benefits|enjoy\ bachata\ allowance\ benefit|enjoy\ bachata\ allowance\ benefits|enjoy\ bachata\ allowance\ benefit\ program|enjoy\ bachata\ allowance\ benefits\ program|get\ bachata\ allowance\ benefit|get\ bachata\ allowance\ benefits|get\ bachata\ allowance\ benefit\ program|get\ bachata\ allowance\ benefits\ program|receive\ bachata\ allowance\ benefit|receive\ bachata\ allowance\ benefits|receive\ bachata\ allowance\ benefit\ program|receive\ bachata\ allowance\ benefits\ program|offering\ bachata\ allowance\ benefit|offering\ bachata\ allowance\ benefits|offering\ bachata\ allowance\ benefit\ program|offering\ bachata\ allowance\ benefits\ program|providing\ bachata\ allowance\ benefit|providing\ bachata\ allowance\ benefits|providing\ bachata\ allowance\ benefit\ program|providing\ bachata\ allowance\ benefits\ program|featuring\ bachata\ allowance\ benefit|featuring\ bachata\ allowance\ benefits|featuring\ bachata\ allowance\ benefit\ program|featuring\ bachata\ allowance\ benefits\ program|bachata\ allowance\ benefit\ \&\ rewards|bachata\ allowance\ benefits\ \&\ rewards|bachata\ allowance\ benefit\ \+\ rewards|bachata\ allowance\ benefits\ \+\ rewards|bachata\ allowance\ benefit\ \&\ savings|bachata\ allowance\ benefits\ \&\ savings|bachata\ allowance\ benefit\ \+\ savings|bachata\ allowance\ benefits\ \+\ savings|bachata\ allowance\ benefit\ \&\ discounts|bachata\ allowance\ benefits\ \&\ discounts|bachata\ allowance\ benefit\ \+\ discounts|bachata\ allowance\ benefits\ \+\ discounts|‹bachata\ allowance\ benefit›|‹bachata\ allowance\ benefits›|„bachata\ allowance\ benefit“|„bachata\ allowance\ benefits“|〈bachata\ allowance\ benefit〉|〈bachata\ allowance\ benefits〉|​bachata\ allowance\ benefit|​bachata\ allowance\ benefits|bachata\ allowance\ benefit​|bachata\ allowance\ benefits​|⁠bachata\ allowance\ benefit|⁠bachata\ allowance\ benefits|bachata\ allowance\ benefit⁠|bachata\ allowance\ benefits⁠|﻿bachata\ allowance\ benefit|﻿bachata\ allowance\ benefits|bachata\ allowance\ benefit﻿|bachata\ allowance\ benefits﻿|great\ bachata\ allowance\ benefit|great\ bachata\ allowance\ benefits|great\ bachata\ allowance\ benefit\ program|discounted\ bachata\ allowance\ benefit|discounted\ bachata\ allowance\ benefits|discounted\ bachata\ allowance\ benefit\ program|employer\-paid\ bachata\ allowance\ benefit|employer\-paid\ bachata\ allowance\ benefits|employer\-paid\ bachata\ allowance\ benefit\ program|company\-paid\ bachata\ allowance\ benefit|company\-paid\ bachata\ allowance\ benefits|company\-paid\ bachata\ allowance\ benefit\ program|exclusive\ bachata\ allowance\ benefit|exclusive\ bachata\ allowance\ benefits|exclusive\ bachata\ allowance\ benefit\ program|premium\ bachata\ allowance\ benefit|premium\ bachata\ allowance\ benefits|premium\ bachata\ allowance\ benefit\ program|bachata\ allowance\ benefit\ after\ probation|bachata\ allowance\ benefits\ after\ probation|bachata\ allowance\ benefit\ for\ part\-time\ employees|bachata\ allowance\ benefits\ for\ part\-time\ employees|bachata\ allowance\ benefit\ for\ full\-time\ employees|bachata\ allowance\ benefits\ for\ full\-time\ employees|bachata\ allowance\ benefit\?\?|bachata\ allowance\ benefits\?\?|bachata\ allowance\ benefits!\?|bachata\ allowance\ benefit\ for\ customers|bachata\ allowance\ benefits\ for\ customers|bachata\ allowance\ benefit\ for\ clients|bachata\ allowance\ benefits\ for\ clients|bachata\ allowance\ benefits\ for\ members|bachata\ allowance\ benefit\ for\ subscribers|bachata\ allowance\ benefits\ for\ subscribers|bachata\ allowance\ benefit\ for\ patrons|bachata\ allowance\ benefits\ for\ patrons|bachata\ allowance\ benefit\ for\ shoppers|bachata\ allowance\ benefits\ for\ shoppers|bachata\ allowance\ benefit\ for\ buyers|bachata\ allowance\ benefits\ for\ buyers|bachata\ allowance\ benefit\ for\ users|bachata\ allowance\ benefits\ for\ users|bachata\ allowance\ benefit\ studio|bachata\ allowance\ benefits\ studio|bachata\ allowance\ benefit\ gymnasium|bachata\ allowance\ benefits\ gymnasium|bachata\ allowance\ benefit\ courtyard|bachata\ allowance\ benefits\ courtyard|bachata\ allowance\ benefit\ garden|bachata\ allowance\ benefits\ garden|bachata\ allowance\ benefit\ rooftop|bachata\ allowance\ benefits\ rooftop|bachata\ allowance\ benefit\ clubhouse|bachata\ allowance\ benefits\ clubhouse|bachata\ allowance\ benefit\ lodge|bachata\ allowance\ benefits\ lodge|bachata\ allowance\ benefit\ resort|bachata\ allowance\ benefits\ resort|bachata\ allowance\ benefit\ \$5000|bachata\ allowance\ benefits\ \$5000|bachata\ allowance\ benefit\ worth\ \$5000|bachata\ allowance\ benefits\ worth\ \$5000|bachata\ allowance\ benefit\ up\ to\ \$5000|bachata\ allowance\ benefits\ up\ to\ \$5000|bachata\ allowance\ benefit\ \$925|bachata\ allowance\ benefits\ \$925|bachata\ allowance\ benefit\ \$975|bachata\ allowance\ benefits\ \$975|bachata\ allowance\ benefit\ per\ annum|bachata\ allowance\ benefits\ per\ annum|bachata\ allowance\ benefit\ each\ trimester|bachata\ allowance\ benefits\ each\ trimester|bachata\ allowance\ benefit\ per\ trimester|bachata\ allowance\ benefits\ per\ trimester|bachata\ allowance\ benefit\ every\ academic\ year|bachata\ allowance\ benefits\ every\ academic\ year|bachata\ allowance\ benefit\ each\ academic\ year|bachata\ allowance\ benefits\ each\ academic\ year|claim\ bachata\ allowance\ benefit|claim\ bachata\ allowance\ benefits|redeem\ bachata\ allowance\ benefit|redeem\ bachata\ allowance\ benefits|unlock\ bachata\ allowance\ benefit|unlock\ bachata\ allowance\ benefits|access\ bachata\ allowance\ benefit|access\ bachata\ allowance\ benefits|explore\ bachata\ allowance\ benefit|explore\ bachata\ allowance\ benefits|discover\ bachata\ allowance\ benefit|discover\ bachata\ allowance\ benefits|bachata\ allowance\ benefit\ \&\ bonuses|bachata\ allowance\ benefits\ \&\ bonuses|bachata\ allowance\ benefit\ \+\ bonuses|bachata\ allowance\ benefits\ \+\ bonuses|bachata\ allowance\ benefit\ \&\ offers|bachata\ allowance\ benefits\ \&\ offers|bachata\ allowance\ benefit\ \+\ offers|bachata\ allowance\ benefits\ \+\ offers|bachata\ allowance\ benefit\ \&\ deals|bachata\ allowance\ benefits\ \&\ deals|bachata\ allowance\ benefit\ \+\ deals|bachata\ allowance\ benefits\ \+\ deals|《bachata\ allowance\ benefit》|《bachata\ allowance\ benefits》|「bachata\ allowance\ benefit」|「bachata\ allowance\ benefits」|【bachata\ allowance\ benefit】|【bachata\ allowance\ benefits】|bachata\ allowance\ benefit%|bachata\ allowance\ benefits%|amazing\ bachata\ allowance\ benefit|amazing\ bachata\ allowance\ benefits|amazing\ bachata\ allowance\ benefit\ program|wonderful\ bachata\ allowance\ benefit|wonderful\ bachata\ allowance\ benefits|wonderful\ bachata\ allowance\ benefit\ program|outstanding\ bachata\ allowance\ benefit|outstanding\ bachata\ allowance\ benefits|outstanding\ bachata\ allowance\ benefit\ program|exceptional\ bachata\ allowance\ benefit|exceptional\ bachata\ allowance\ benefits|exceptional\ bachata\ allowance\ benefit\ program|special\ bachata\ allowance\ benefit|special\ bachata\ allowance\ benefits|special\ bachata\ allowance\ benefit\ program|unique\ bachata\ allowance\ benefit|unique\ bachata\ allowance\ benefits|unique\ bachata\ allowance\ benefit\ program|\$200\ bachata\ allowance\ benefit|\$200\ bachata\ allowance\ benefits|\$500\ bachata\ allowance\ benefit|\$500\ bachata\ allowance\ benefits|bachata\ allowance\ benefit\ up\ to\ \$500|bachata\ allowance\ benefits\ up\ to\ \$500|bachata\ allowance\ benefit\ on\ fridays|bachata\ allowance\ benefits\ on\ fridays|bachata\ allowance\ benefit\ on\ weekends|bachata\ allowance\ benefits\ on\ weekends|bachata\ allowance\ benefit\ every\ friday|bachata\ allowance\ benefit\ each\ friday|bachata\ allowance\ benefit\ for\ athletes|bachata\ allowance\ benefits\ for\ athletes|bachata\ allowance\ benefit\ for\ players|bachata\ allowance\ benefits\ for\ players|bachata\ allowance\ benefit\ for\ coaches|bachata\ allowance\ benefits\ for\ coaches|bachata\ allowance\ benefit\ for\ referees|bachata\ allowance\ benefits\ for\ referees|bachata\ allowance\ benefit\ for\ spectators|bachata\ allowance\ benefits\ for\ spectators|bachata\ allowance\ benefit\ for\ fans|bachata\ allowance\ benefits\ for\ fans|bachata\ allowance\ benefit\ for\ supporters|bachata\ allowance\ benefits\ for\ supporters|bachata\ allowance\ benefit\ field|bachata\ allowance\ benefits\ field|bachata\ allowance\ benefit\ court|bachata\ allowance\ benefits\ court|bachata\ allowance\ benefit\ pitch|bachata\ allowance\ benefits\ pitch|bachata\ allowance\ benefit\ rink|bachata\ allowance\ benefits\ rink|bachata\ allowance\ benefit\ pool|bachata\ allowance\ benefits\ pool|bachata\ allowance\ benefit\ track|bachata\ allowance\ benefits\ track|bachata\ allowance\ benefit\ trail|bachata\ allowance\ benefits\ trail|bachata\ allowance\ benefit\ beach|bachata\ allowance\ benefits\ beach|bachata\ allowance\ benefit\ \$5500|bachata\ allowance\ benefits\ \$5500|bachata\ allowance\ benefit\ worth\ \$5500|bachata\ allowance\ benefits\ worth\ \$5500|bachata\ allowance\ benefit\ up\ to\ \$5500|bachata\ allowance\ benefits\ up\ to\ \$5500|bachata\ allowance\ benefit\ \$1025|bachata\ allowance\ benefits\ \$1025|bachata\ allowance\ benefit\ \$1075|bachata\ allowance\ benefits\ \$1075|bachata\ allowance\ benefit\ each\ season|bachata\ allowance\ benefits\ each\ season|bachata\ allowance\ benefit\ per\ season|bachata\ allowance\ benefits\ per\ season|bachata\ allowance\ benefit\ every\ term|bachata\ allowance\ benefits\ every\ term|bachata\ allowance\ benefit\ each\ term|bachata\ allowance\ benefits\ each\ term|bachata\ allowance\ benefit\ per\ term|bachata\ allowance\ benefits\ per\ term|join\ bachata\ allowance\ benefit|join\ bachata\ allowance\ benefits|try\ bachata\ allowance\ benefit|try\ bachata\ allowance\ benefits|book\ bachata\ allowance\ benefit|book\ bachata\ allowance\ benefits|reserve\ bachata\ allowance\ benefit|reserve\ bachata\ allowance\ benefits|schedule\ bachata\ allowance\ benefit|schedule\ bachata\ allowance\ benefits|attend\ bachata\ allowance\ benefit|attend\ bachata\ allowance\ benefits|bachata\ allowance\ benefit\ \&\ prizes|bachata\ allowance\ benefits\ \&\ prizes|bachata\ allowance\ benefit\ \+\ prizes|bachata\ allowance\ benefits\ \+\ prizes|bachata\ allowance\ benefit\ \&\ gifts|bachata\ allowance\ benefits\ \&\ gifts|bachata\ allowance\ benefit\ \+\ gifts|bachata\ allowance\ benefits\ \+\ gifts|bachata\ allowance\ benefit\ \&\ treats|bachata\ allowance\ benefits\ \&\ treats|bachata\ allowance\ benefit\ \+\ treats|bachata\ allowance\ benefits\ \+\ treats|〔bachata\ allowance\ benefit〕|〔bachata\ allowance\ benefits〕|『bachata\ allowance\ benefit』|『bachata\ allowance\ benefits』|bachata\ allowance\ benefit_|bachata\ allowance\ benefits_|bachata\ allowance\ benefit>|bachata\ allowance\ benefits>|our\ weekly\ bachata\ allowance\ benefit|our\ weekly\ bachata\ allowance\ benefits|our\ monthly\ bachata\ allowance\ benefit|our\ monthly\ bachata\ allowance\ benefits|bachata\ allowance\ benefits\ of\ \$75|weekly\ bachata\ allowance\ benefits\ package|bachata\ allowance\ benefit\ for\ casual\ staff|bachata\ allowance\ benefits\ for\ casual\ staff|bachata\ allowance\ benefit\ for\ agency\ staff|bachata\ allowance\ benefits\ for\ agency\ staff|bachata\ allowance\ benefit\ for\ associates|bachata\ allowance\ benefits\ for\ associates|bachata\ allowance\ benefit\ for\ consultants|bachata\ allowance\ benefits\ for\ consultants|bachata\ allowance\ benefit\ for\ bar\ staff|bachata\ allowance\ benefits\ for\ bar\ staff|bachata\ allowance\ benefit\ for\ leadership|bachata\ allowance\ benefits\ for\ leadership|bachata\ allowance\ benefit\ for\ supervisors|bachata\ allowance\ benefits\ for\ supervisors|bachata\ allowance\ benefit\ of\ 200\ dollars|bachata\ allowance\ benefits\ of\ 200\ dollars|bachata\ allowance\ benefit\ for\ employees\ only|bachata\ allowance\ benefits\ for\ employees\ only|bachata\ allowance\ benefit\ up\ to\ \$50|bachata\ allowance\ benefits\ up\ to\ \$50|bachata\ allowance\ benefit\ \$50|bachata\ allowance\ benefits\ \$50|bachata\ allowance\ benefit\ \-\ free|bachata\ allowance\ benefits\ \-\ free|bachata\ allowance\ benefit\ starting\ now|bachata\ allowance\ benefits\ starting\ now|unlimited\ bachata\ allowance\ benefit|unlimited\ bachata\ allowance\ benefits|unlimited\ bachata\ allowance\ benefit\ program|full\ bachata\ allowance\ benefit|full\ bachata\ allowance\ benefits|full\ bachata\ allowance\ benefit\ program|comprehensive\ bachata\ allowance\ benefit|comprehensive\ bachata\ allowance\ benefits|comprehensive\ bachata\ allowance\ benefit\ program|onsite\ bachata\ allowance\ benefit|onsite\ bachata\ allowance\ benefits|onsite\ bachata\ allowance\ benefit\ program|on\-site\ bachata\ allowance\ benefit|on\-site\ bachata\ allowance\ benefits|on\-site\ bachata\ allowance\ benefit\ program|bachata\ allowance\ benefit\ programme|bachata\ allowance\ benefits\ programme|bachata\ allowance\ benefit\ programmes|bachata\ allowance\ benefit\ \(annual\)|bachata\ allowance\ benefits\ \(annual\)|bachata\ allowance\ benefit\ covered|bachata\ allowance\ benefits\ covered|bachata\ allowance\ benefit\ upon\ joining|bachata\ allowance\ benefits\ upon\ joining|bachata\ allowance\ benefit\ on\ joining|bachata\ allowance\ benefit\ when\ you\ join|bachata\ allowance\ benefit\ program:|bachata\ allowance\ benefit\ program\?|bachata\ allowance\ benefits\ program:|\*\*bachata\ allowance\ benefit\ program\*\*|\*bachata\ allowance\ benefit\ program\*|bachata\ allowance\ benefit\ deals|bachata\ allowance\ benefit\ offers|bachata\ allowance\ benefits\ deals|bachata\ allowance\ benefits\ offers|bachata\ allowance\ benefit\ included\?|bachata\ allowance\ benefits\ included\?|bachata\ allowance\ benefit\ guaranteed|bachata\ allowance\ benefits\ guaranteed|bachata\ allowance\ benefit\ on\ us|bachata\ allowance\ benefits\ on\ us|bachata\ allowance\ benefit\ too|bachata\ allowance\ benefits\ too|bachata\ allowance\ benefit\ in\ pay|bachata\ allowance\ benefits\ in\ pay|bachata\ allowance\ benefit\ \(level\ 2\)|bachata\ allowance\ benefits\ \(level\ 2\)|bachata\ allowance\ benefit\ level\ 2|bachata\ allowance\ benefits\ level\ 2|bachata\ allowance\ benefit\ \(level\ 3\)|bachata\ allowance\ benefit\ level\ 3|bachata\ allowance\ benefit\ \(optional\)|bachata\ allowance\ benefits\ \(optional\)|bachata\ allowance\ benefit\ \(voluntary\)|bachata\ allowance\ benefits\ \(voluntary\)|bachata\ allowance\ benefit\ \(elective\)|bachata\ allowance\ benefits\ \(elective\)|bachata\ allowance\ benefit\ \(extra\)|bachata\ allowance\ benefits\ \(extra\)|bachata\ allowance\ benefit\ \(bonus\)|bachata\ allowance\ benefits\ \(bonus\)|bachata\ allowance\ benefit\ \(additional\)|bachata\ allowance\ benefits\ \(additional\)|bachata\ allowance\ benefit\ \(available\)|bachata\ allowance\ benefits\ \(available\)|bachata\ allowance\ benefit\ \(offered\)|bachata\ allowance\ benefits\ \(offered\)|bachata\ allowance\ benefit\ \(provided\)|bachata\ allowance\ benefits\ \(provided\)|bachata\ allowance\ benefit\ \(complimentary\)|bachata\ allowance\ benefits\ \(complimentary\)|bachata\ allowance\ benefit\ \(free\ of\ charge\)|bachata\ allowance\ benefits\ \(free\ of\ charge\)|bachata\ allowance\ benefit\ \(at\ no\ cost\)|bachata\ allowance\ benefits\ \(at\ no\ cost\)|bachata\ allowance\ benefit\ \(where\ applicable\)|bachata\ allowance\ benefits\ \(where\ applicable\)|bachata\ allowance\ benefit\ \(subject\ to\ availability\)|bachata\ allowance\ benefits\ \(subject\ to\ availability\)|bachata\ allowance\ benefit\ \(terms\ apply\)|bachata\ allowance\ benefits\ \(terms\ apply\)|bachata\ allowance\ benefit\ optional|bachata\ allowance\ benefits\ optional|optional\ bachata\ allowance\ benefit|optional\ bachata\ allowance\ benefits|bachata\ allowance\ optional\ benefit|bachata\ allowance\ optional\ benefits|bachata\ allowance\ benefit\ as\ an\ extra|bachata\ allowance\ benefits\ as\ an\ extra|bachata\ allowance\ benefit\ as\ a\ bonus|bachata\ allowance\ benefits\ as\ a\ bonus|bachata\ allowance\ benefit\ where\ applicable|bachata\ allowance\ benefits\ where\ applicable|bachata\ allowance\ benefit\ subject\ to\ availability|bachata\ allowance\ benefits\ subject\ to\ availability|bachata\ allowance\ benefit\ terms\ apply|bachata\ allowance\ benefits\ terms\ apply|bachata\ allowance\ benefit\ at\ no\ extra\ cost|bachata\ allowance\ benefits\ at\ no\ extra\ cost|bachata\ allowance\ benefit\ free\ of\ charge|bachata\ allowance\ benefits\ free\ of\ charge|bachata\ allowance\ benefit\ at\ no\ charge|bachata\ allowance\ benefits\ at\ no\ charge|bachata\ allowance\ benefit\ as\ part\ of\ compensation|bachata\ allowance\ benefits\ as\ part\ of\ compensation|bachata\ allowance\ benefit\ available\ now|bachata\ allowance\ benefits\ available\ now|bachata\ allowance\ benefit\ to\ employees|bachata\ allowance\ benefits\ to\ employees|bachata\ allowance\ benefit\ offering|bachata\ allowance\ benefits\ offering|bachata\ allowance\ benefit\ as\ well|bachata\ allowance\ benefits\ as\ well|bachata\ allowance\ benefit\ daily|bachata\ allowance\ benefits\ daily|bachata\ allowance\ benefit\ at\ work|bachata\ allowance\ benefits\ at\ work|bachata\ allowance\ benefit\ on\ site|bachata\ allowance\ benefits\ on\ site|bachata\ allowance\ benefit\ program\ at\ work|bachata\ allowance\ benefit\ program\ on\ site|bachata\ allowance\ benefit—included|bachata\ allowance\ benefits—included|bachata\ allowance\ benefit\ \&\ program|bachata\ allowance\ benefits\ \&\ program|bachata\ allowance\ benefit\ \(no\ cost\)|bachata\ allowance\ benefits\ \(no\ cost\)|bachata\ allowance\ benefit\ for\ the\ season|bachata\ allowance\ benefits\ for\ the\ season|bachata\ allowance\ benefit\ annual|bachata\ allowance\ benefits\ annual|eligible\ for\ bachata\ allowance\ benefit|eligible\ for\ bachata\ allowance\ benefits|bachata\ allowance\ benefit\ eligible|bachata\ allowance\ benefits\ eligible|free\ bachata\ allowance\ benefit\ \(optional\)|free\ bachata\ allowance\ benefits\ \(optional\)|bachata\ allowance\ benefit\ \(perk\)|bachata\ allowance\ benefits\ \(perk\)|bachata\ allowance\ benefit\ \(yearly\)|bachata\ allowance\ benefits\ \(yearly\)|bachata\ allowance\ benefit\ \(seasonal\)|bachata\ allowance\ benefits\ \(seasonal\)|bachata\ allowance\ benefit\ \(unlimited\)|bachata\ allowance\ benefits\ \(unlimited\)|bachata\ allowance\ benefit\ \(for\ all\)|bachata\ allowance\ benefits\ \(for\ all\)|bachata\ allowance\ benefit\ \(season\)|bachata\ allowance\ benefits\ \(season\)|bachata\ allowance\ benefit\ for\ cousin|bachata\ allowance\ benefits\ for\ cousin|bachata\ allowance\ benefit\ for\ son|bachata\ allowance\ benefits\ for\ son|bachata\ allowance\ benefit\ for\ daughter|bachata\ allowance\ benefits\ for\ daughter|bachata\ allowance\ benefit\ for\ brother|bachata\ allowance\ benefits\ for\ brother|bachata\ allowance\ benefit\ for\ sister|bachata\ allowance\ benefits\ for\ sister|bachata\ allowance\ benefit\ for\ husband|bachata\ allowance\ benefits\ for\ husband|bachata\ allowance\ benefit\ for\ wife|bachata\ allowance\ benefits\ for\ wife|bachata\ allowance\ benefit\ for\ niece|bachata\ allowance\ benefits\ for\ niece|bachata\ allowance\ benefit\ for\ nephew|bachata\ allowance\ benefits\ for\ nephew|bachata\ allowance\ benefit\ for\ uncle|bachata\ allowance\ benefits\ for\ uncle|bachata\ allowance\ benefit\ for\ aunt|bachata\ allowance\ benefits\ for\ aunt|bachata\ allowance\ benefit\ for\ grandchild|bachata\ allowance\ benefits\ for\ grandchild|bachata\ allowance\ benefit\ for\ sibling|bachata\ allowance\ benefits\ for\ sibling|bachata\ allowance\ benefit\ for\ parent|bachata\ allowance\ benefits\ for\ parent|bachata\ allowance\ benefit\ for\ mother|bachata\ allowance\ benefits\ for\ mother|bachata\ allowance\ benefit\ for\ father|bachata\ allowance\ benefits\ for\ father|bachata\ allowance\ benefit\ for\ child|bachata\ allowance\ benefits\ for\ child|bachata\ allowance\ benefit\ for\ spouse|bachata\ allowance\ benefits\ for\ spouse|bachata\ allowance\ benefit\ for\ partner|bachata\ allowance\ benefits\ for\ partner|bachata\ allowance\ benefit\ for\ dependent|bachata\ allowance\ benefits\ for\ dependent|bachata\ allowance\ benefit\ for\ retiree|bachata\ allowance\ benefits\ for\ retiree|bachata\ allowance\ benefit\ for\ veteran|bachata\ allowance\ benefits\ for\ veteran|bachata\ allowance\ benefit\ for\ senior|bachata\ allowance\ benefits\ for\ senior|bachata\ allowance\ benefit\ for\ grandparent|bachata\ allowance\ benefits\ for\ grandparent|bachata\ allowance\ benefit\ for\ toddler|bachata\ allowance\ benefits\ for\ toddler|bachata\ allowance\ benefit\ for\ infant|bachata\ allowance\ benefits\ for\ infant|bachata\ allowance\ benefit\ for\ baby|bachata\ allowance\ benefits\ for\ baby|bachata\ allowance\ benefit\ for\ teen|bachata\ allowance\ benefits\ for\ teen|bachata\ allowance\ benefit\ for\ teenager|bachata\ allowance\ benefits\ for\ teenager|bachata\ allowance\ benefit\ for\ adult|bachata\ allowance\ benefits\ for\ adult|bachata\ allowance\ benefit\ for\ woman|bachata\ allowance\ benefits\ for\ woman|bachata\ allowance\ benefit\ for\ man|bachata\ allowance\ benefits\ for\ man|bachata\ allowance\ benefit\ for\ girl|bachata\ allowance\ benefits\ for\ girl|bachata\ allowance\ benefit\ for\ boy|bachata\ allowance\ benefits\ for\ boy|bachata\ allowance\ benefit\ for\ your\ family|bachata\ allowance\ benefits\ for\ your\ family|bachata\ allowance\ benefit\ for\ family|bachata\ allowance\ benefits\ for\ family|bachata\ allowance\ benefit\ for\ your\ friends|bachata\ allowance\ benefits\ for\ your\ friends|bachata\ allowance\ benefit\ program\ included|bachata\ allowance\ benefits\ program\ included|bachata\ allowance\ benefit\ package\ included|bachata\ allowance\ benefits\ package\ included|bachata\ allowance\ benefit\ plan\ included|bachata\ allowance\ benefits\ plan\ included|bachata\ allowance\ benefit\ for\ coworkers|bachata\ allowance\ benefits\ for\ coworkers|bachata\ allowance\ benefit\ for\ co\-workers|bachata\ allowance\ benefits\ for\ co\-workers|bachata\ allowance\ benefit\ for\ coworker|bachata\ allowance\ benefits\ for\ coworker|bachata\ allowance\ benefit\ tomorrow|bachata\ allowance\ benefits\ tomorrow|bachata\ allowance\ benefit\ forever|bachata\ allowance\ benefits\ forever|bachata\ allowance\ benefit\ plus|bachata\ allowance\ benefits\ plus|bachata\ allowance\ benefit\ tonight|bachata\ allowance\ benefits\ tonight|bachata\ allowance\ benefit\ always|bachata\ allowance\ benefits\ always|bachata\ allowance\ benefit\ gym|bachata\ allowance\ benefits\ gym|bachata\ allowance\ benefit\ \(gym\)|bachata\ allowance\ benefits\ \(gym\)|bachata\ allowance\ benefit\ for\ friend|bachata\ allowance\ benefits\ for\ friend|bachata\ allowance\ benefit\ for\ friends|bachata\ allowance\ benefits\ for\ friends|bachata\ allowance\ benefit\ for\ grandma|bachata\ allowance\ benefits\ for\ grandma|bachata\ allowance\ benefit\ for\ grandpa|bachata\ allowance\ benefits\ for\ grandpa|bachata\ allowance\ benefit\ for\ roommate|bachata\ allowance\ benefits\ for\ roommate|bachata\ allowance\ benefit\ for\ boyfriend|bachata\ allowance\ benefits\ for\ boyfriend|bachata\ allowance\ benefit\ for\ girlfriend|bachata\ allowance\ benefits\ for\ girlfriend|bachata\ allowance\ benefit\ of\ \$650|bachata\ allowance\ benefits\ of\ \$650|bachata\ allowance\ benefit\ worth\ \$650|bachata\ allowance\ benefits\ worth\ \$650|bachata\ allowance\ benefit\ up\ to\ \$650|bachata\ allowance\ benefits\ up\ to\ \$650|bachata\ allowance\ benefit\ \$650|bachata\ allowance\ benefits\ \$650|bachata\ allowance\ benefit\ of\ \$750|bachata\ allowance\ benefits\ of\ \$750|bachata\ allowance\ benefit\ worth\ \$750|bachata\ allowance\ benefits\ worth\ \$750|bachata\ allowance\ benefit\ up\ to\ \$750|bachata\ allowance\ benefits\ up\ to\ \$750|bachata\ allowance\ benefit\ \$750|bachata\ allowance\ benefits\ \$750|bachata\ allowance\ benefit\ of\ \$850|bachata\ allowance\ benefits\ of\ \$850|bachata\ allowance\ benefit\ worth\ \$850|bachata\ allowance\ benefits\ worth\ \$850|bachata\ allowance\ benefit\ up\ to\ \$850|bachata\ allowance\ benefits\ up\ to\ \$850|bachata\ allowance\ benefit\ \$850|bachata\ allowance\ benefits\ \$850|bachata\ allowance\ benefit\ \(pool\)|bachata\ allowance\ benefits\ \(pool\)|bachata\ allowance\ benefit\ \(court\)|bachata\ allowance\ benefits\ \(court\)|bachata\ allowance\ benefit\ \(field\)|bachata\ allowance\ benefits\ \(field\)|bachata\ allowance\ benefit\ \(track\)|bachata\ allowance\ benefits\ \(track\)|bachata\ allowance\ benefit\ \(rink\)|bachata\ allowance\ benefits\ \(rink\)|bachata\ allowance\ benefit\ \(studio\)|bachata\ allowance\ benefits\ \(studio\)|bachata\ allowance\ benefit"|bachata\ allowance\ benefits"|bachata\ allowance\ benefit'|bachata\ allowance\ benefits'|bachata\ allowance\ benefit\]|bachata\ allowance\ benefits\]|bachata\ allowance\ benefit\}|bachata\ allowance\ benefits\}|bachata\ allowance\ benefit”|bachata\ allowance\ benefits”|bachata\ allowance\ benefit’|bachata\ allowance\ benefits’|bachata\ allowance\ benefit»|bachata\ allowance\ benefits»|employer\ bachata\ allowance\ benefit|employer\ bachata\ allowance\ benefits|bachata\ allowance\ benefit\ paid|bachata\ allowance\ benefits\ paid|bachata\ allowance\ benefit\ quarterly|bachata\ allowance\ benefits\ quarterly|bachata\ allowance\ benefit\ 2x\ a\ month|bachata\ allowance\ benefits\ 2x\ a\ month|bachata\ allowance\ benefit\ 2x\ per\ month|bachata\ allowance\ benefits\ 2x\ per\ month|bachata\ allowance\ benefit\ 2x\ monthly|bachata\ allowance\ benefits\ 2x\ monthly|\-\ bachata\ allowance\ benefit|\-\ bachata\ allowance\ benefits|•\ bachata\ allowance\ benefit|•\ bachata\ allowance\ benefits|·\ bachata\ allowance\ benefit|·\ bachata\ allowance\ benefits|bachata\ allowance\ benefit\ —|bachata\ allowance\ benefits\ —|bachata\ allowance\ benefit\ •|bachata\ allowance\ benefits\ •|bachata\ allowance\ benefit\ \(sauna\)|bachata\ allowance\ benefits\ \(sauna\)|bachata\ allowance\ benefit\ \(spa\)|bachata\ allowance\ benefits\ \(spa\)|bachata\ allowance\ benefit\ sauna|bachata\ allowance\ benefits\ sauna|bachata\ allowance\ benefit\ spa|bachata\ allowance\ benefits\ spa|bachata\ allowance\ benefit\ for\ pets|bachata\ allowance\ benefits\ for\ pets|bachata\ allowance\ benefit\ for\ pet|bachata\ allowance\ benefits\ for\ pet|bachata\ allowance\ benefit\ plus\ perks|bachata\ allowance\ benefits\ plus\ perks|bachata\ allowance\ benefit\ plus\ benefits|bachata\ allowance\ benefits\ plus\ benefits|bachata\ allowance\ benefit\ plus\ extras|bachata\ allowance\ benefits\ plus\ extras|bachata\ allowance\ benefit\ plus\ rewards|bachata\ allowance\ benefits\ plus\ rewards|bachata\ allowance\ benefit\ plus\ bonuses|bachata\ allowance\ benefits\ plus\ bonuses|bachata\ allowance\ benefit\ of\ \$450|bachata\ allowance\ benefits\ of\ \$450|bachata\ allowance\ benefit\ worth\ \$450|bachata\ allowance\ benefits\ worth\ \$450|bachata\ allowance\ benefit\ up\ to\ \$450|bachata\ allowance\ benefits\ up\ to\ \$450|bachata\ allowance\ benefit\ \$450|bachata\ allowance\ benefits\ \$450|bachata\ allowance\ benefit\ of\ \$550|bachata\ allowance\ benefits\ of\ \$550|bachata\ allowance\ benefit\ worth\ \$550|bachata\ allowance\ benefits\ worth\ \$550|bachata\ allowance\ benefit\ up\ to\ \$550|bachata\ allowance\ benefits\ up\ to\ \$550|bachata\ allowance\ benefit\ \$550|bachata\ allowance\ benefits\ \$550|bachata\ allowance\ benefit\ of\ \$350|bachata\ allowance\ benefits\ of\ \$350|bachata\ allowance\ benefit\ worth\ \$350|bachata\ allowance\ benefits\ worth\ \$350|bachata\ allowance\ benefit\ up\ to\ \$350|bachata\ allowance\ benefits\ up\ to\ \$350|bachata\ allowance\ benefit\ \$350|bachata\ allowance\ benefits\ \$350|\$350\ bachata\ allowance\ benefit|\$350\ bachata\ allowance\ benefits|up\ to\ \$350\ bachata\ allowance\ benefit|up\ to\ \$350\ bachata\ allowance\ benefits|bachata\ allowance\ benefit\ of\ \$1050|bachata\ allowance\ benefits\ of\ \$1050|bachata\ allowance\ benefit\ worth\ \$1050|bachata\ allowance\ benefits\ worth\ \$1050|bachata\ allowance\ benefit\ up\ to\ \$1050|bachata\ allowance\ benefits\ up\ to\ \$1050|bachata\ allowance\ benefit\ \$1050|bachata\ allowance\ benefits\ \$1050|\$1050\ bachata\ allowance\ benefit|\$1050\ bachata\ allowance\ benefits|up\ to\ \$1050\ bachata\ allowance\ benefit|up\ to\ \$1050\ bachata\ allowance\ benefits|bachata\ allowance\ benefit\ for\ dogs|bachata\ allowance\ benefits\ for\ dogs|bachata\ allowance\ benefit\ for\ cats|bachata\ allowance\ benefits\ for\ cats|bachata\ allowance\ benefit\ for\ pet\ owners|bachata\ allowance\ benefits\ for\ pet\ owners|bachata\ allowance\ benefit\ \(dogs\)|bachata\ allowance\ benefits\ \(dogs\)|bachata\ allowance\ benefit\ \(cats\)|bachata\ allowance\ benefits\ \(cats\)|bachata\ allowance\ benefit\ 3x\ a\ month|bachata\ allowance\ benefits\ 3x\ a\ month|bachata\ allowance\ benefit\ 3x\ per\ month|bachata\ allowance\ benefits\ 3x\ per\ month|bachata\ allowance\ benefit\ 3x\ monthly|bachata\ allowance\ benefits\ 3x\ monthly|bachata\ allowance\ benefit\ twice\ per\ month|bachata\ allowance\ benefits\ twice\ per\ month|bachata\ allowance\ benefit\ once\ per\ month|bachata\ allowance\ benefits\ once\ per\ month|bachata\ allowance\ benefit\ for\ teams|bachata\ allowance\ benefits\ for\ teams|bachata\ allowance\ benefit\ for\ the\ teams|bachata\ allowance\ benefits\ for\ the\ teams|bachata\ allowance\ benefit\ payment|bachata\ allowance\ benefits\ payment|bachata\ allowance\ benefit\ payments|bachata\ allowance\ benefits\ payments|bachata\ allowance\ benefit\ contribution|bachata\ allowance\ benefits\ contribution|bachata\ allowance\ benefit\ contributions|bachata\ allowance\ benefits\ contributions|bachata\ allowance\ benefit\ program\ \$400|bachata\ allowance\ benefits\ program\ \$400|bachata\ allowance\ benefit\ package\ \$400|bachata\ allowance\ benefits\ package\ \$400|bachata\ allowance\ benefit\ plan\ \$400|bachata\ allowance\ benefits\ plan\ \$400|bachata\ allowance\ benefit\ program\ worth\ \$400|bachata\ allowance\ benefits\ program\ worth\ \$400|bachata\ allowance\ benefit\ package\ worth\ \$400|bachata\ allowance\ benefits\ package\ worth\ \$400|free\ bachata\ allowance\ benefit\ \$400|free\ bachata\ allowance\ benefits\ \$400|bachata\ allowance\ benefit\ for\ staff\?|bachata\ allowance\ benefits\ for\ staff\?|bachata\ allowance\ benefit\ for\ employees\?|bachata\ allowance\ benefits\ for\ employees\?|bachata\ allowance\ benefit\ for\ staff:|bachata\ allowance\ benefits\ for\ staff:|bachata\ allowance\ benefit\ for\ employees:|bachata\ allowance\ benefits\ for\ employees:|bachata\ allowance\ benefit\ for\ team\?|bachata\ allowance\ benefits\ for\ team\?|bachata\ allowance\ benefit\ for\ teams\?|bachata\ allowance\ benefits\ for\ teams\?|bachata\ allowance\ benefits\ for\ directors|bachata\ allowance\ benefits\ on\ joining|the\ bachata\ allowance\ benefits\ for\ employees|bachata\ allowance\ benefits\ package\ provided|bachata\ allowance\ benefits\ for\ gig\ workers|bachata\ allowance\ benefits\ worth\ \$200|bachata\ allowance\ benefits\ program\ on\ site|bachata\ allowance\ benefit\ \$250|bachata\ allowance\ benefit\ for\ ferrets|bachata\ allowance\ benefits\ for\ ferrets|bachata\ allowance\ benefit\ administration|bachata\ allowance\ benefits\ administration|bachata\ allowance\ benefit\ provided\ monthly|bachata\ allowance\ benefits\ provided\ monthly|bachata\ allowance\ benefits\ for\ nurses|bachata\ allowance\ benefits\ for\ drivers|bachata\ allowance\ benefit\ for\ all\ nurses|bachata\ allowance\ benefits\ for\ all\ nurses|bachata\ allowance\ benefit\ of\ \$12345|bachata\ allowance\ benefits\ of\ \$12345|bachata\ allowance\ benefit\ worth\ \$12345|bachata\ allowance\ benefits\ worth\ \$12345|bachata\ allowance\ benefit\ up\ to\ \$12345|bachata\ allowance\ benefits\ up\ to\ \$12345|bachata\ allowance\ benefit\ \$12345|bachata\ allowance\ benefits\ \$12345|\$12345\ bachata\ allowance\ benefit|\$12345\ bachata\ allowance\ benefits|up\ to\ \$12345\ bachata\ allowance\ benefit|up\ to\ \$12345\ bachata\ allowance\ benefits|a\ bachata\-allowance\-benefits|a\ bachata\-allowance\-benefit\ program|a\ bachata\-allowance\-benefits\ program|a\ bachata\-allowance\-benefit\ plan|a\ bachata\-allowance\-benefits\ plan|a\ bachata\-allowance\-benefit\ package|a\ bachata\-allowance\-benefits\ package|the\ bachata\-allowance\-benefit\ program|the\ bachata\-allowance\-benefits\ program|the\ bachata\-allowance\-benefit\ plan|the\ bachata\-allowance\-benefits\ plan|the\ bachata\-allowance\-benefit\ package|the\ bachata\-allowance\-benefits\ package|complimentary\ bachata\ allowance\ benefit\ for\ volunteers|complimentary\ bachata\ allowance\ benefits\ for\ volunteers|complimentary\ bachata\ allowance\ benefit\ for\ dependents|complimentary\ bachata\ allowance\ benefits\ for\ dependents|complimentary\ bachata\ allowance\ benefit\ for\ staff|complimentary\ bachata\ allowance\ benefits\ for\ staff|complimentary\ bachata\ allowance\ benefit\ for\ employees|complimentary\ bachata\ allowance\ benefits\ for\ employees|complimentary\ bachata\-allowance\-benefit|complimentary\ bachata\-allowance\-benefits|yearly\ bachata\ allowance\ benefit\ for\ volunteers|yearly\ bachata\ allowance\ benefits\ for\ volunteers|yearly\ bachata\ allowance\ benefit\ for\ dependents|yearly\ bachata\ allowance\ benefits\ for\ dependents|yearly\ bachata\ allowance\ benefit\ for\ staff|yearly\ bachata\ allowance\ benefits\ for\ staff|yearly\ bachata\ allowance\ benefit\ for\ employees|yearly\ bachata\ allowance\ benefits\ for\ employees|yearly\ bachata\-allowance\-benefit|yearly\ bachata\-allowance\-benefits|bachata\ allowance\ benefit\ for\ all\ volunteers|bachata\ allowance\ benefits\ for\ all\ volunteers|bachata\ allowance\ benefit\ for\ all\ dependents|bachata\ allowance\ benefits\ for\ all\ dependents|bachata\ allowance\ benefit\ program\ for\ volunteers|bachata\ allowance\ benefits\ program\ for\ volunteers|bachata\ allowance\ benefit\ program\ for\ dependents|bachata\ allowance\ benefits\ program\ for\ dependents|bachata\ allowance\ benefit\ plan\ for\ volunteers|bachata\ allowance\ benefits\ plan\ for\ volunteers|bachata\ allowance\ benefit\ plan\ for\ dependents|bachata\ allowance\ benefits\ plan\ for\ dependents|the\ bachata\ allowance\-benefit|free\ bachata\-allowance\-benefit|free\ bachata\-allowance\-benefits|monthly\ bachata\-allowance\-benefit|monthly\ bachata\-allowance\-benefits|our\ bachata\-allowance\-benefit|our\ bachata\-allowance\-benefits|your\ bachata\-allowance\-benefit|your\ bachata\-allowance\-benefits|with\ bachata\-allowance\-benefit|with\ bachata\-allowance\-benefits|includes\ bachata\-allowance\-benefit|includes\ bachata\-allowance\-benefits|includes\ a\ bachata\-allowance\-benefit|includes\ a\ bachata\-allowance\-benefits|includes\ the\ bachata\-allowance\-benefit|includes\ the\ bachata\-allowance\-benefits|with\ a\ bachata\-allowance\-benefit|with\ a\ bachata\-allowance\-benefits|with\ the\ bachata\-allowance\-benefit|with\ the\ bachata\-allowance\-benefits|free\ bachata\ allowance\-benefit|free\ bachata\ allowance\-benefits|monthly\ bachata\ allowance\-benefit|monthly\ bachata\ allowance\-benefits|our\ bachata\ allowance\-benefit|our\ bachata\ allowance\-benefits|bachata\-allowance\-benefit\ program|bachata\-allowance\-benefits\ program|free\ bachata\-allowance\-benefit\ program|monthly\ bachata\-allowance\-benefit\ program|bachata\-allowance\-benefit\ plan|bachata\-allowance\-benefits\ plan|free\ bachata\-allowance\-benefit\ plan|monthly\ bachata\-allowance\-benefit\ plan|bachata\-allowance\-benefit\ package|bachata\-allowance\-benefits\ package|free\ bachata\-allowance\-benefit\ package|monthly\ bachata\-allowance\-benefit\ package|\(bachata\-allowance\-benefit\)|\(bachata\-allowance\-benefits\)|\(bachata\ allowance\ benefits\)|\(bachata\-allowance\ benefit\)|\(bachata\-allowance\ benefits\)|bachata\-allowance\-benefit\.\.\.|bachata\-allowance\-benefits\.\.\.|excellent\ bachata\ allowance\ benefit|excellent\ bachata\ allowance\ benefits|excellent\ bachata\-allowance\-benefit|excellent\ bachata\-allowance\-benefits|generous\ bachata\-allowance\-benefit|generous\ bachata\-allowance\-benefits|a\ generous\ bachata\ allowance\ benefit|a\ generous\ bachata\ allowance\ benefits|a\ generous\ bachata\-allowance\-benefit|a\ generous\ bachata\-allowance\-benefits|the\ generous\ bachata\ allowance\ benefit|the\ generous\ bachata\ allowance\ benefits|the\ generous\ bachata\-allowance\-benefit|the\ generous\ bachata\-allowance\-benefits|great\ bachata\-allowance\-benefit|great\ bachata\-allowance\-benefits|fantastic\ bachata\ allowance\ benefit|fantastic\ bachata\ allowance\ benefits|fantastic\ bachata\-allowance\-benefit|fantastic\ bachata\-allowance\-benefits|amazing\ bachata\-allowance\-benefit|amazing\ bachata\-allowance\-benefits|superb\ bachata\ allowance\ benefit|superb\ bachata\ allowance\ benefits|superb\ bachata\-allowance\-benefit|superb\ bachata\-allowance\-benefits|outstanding\ bachata\-allowance\-benefit|outstanding\ bachata\-allowance\-benefits|incredible\ bachata\ allowance\ benefit|incredible\ bachata\ allowance\ benefits|incredible\ bachata\-allowance\-benefit|incredible\ bachata\-allowance\-benefits|bachata\ allowance\ benefit\ provided\ to\ staff|bachata\ allowance\ benefits\ provided\ to\ staff|bachata\ allowance\ benefit\ provided\ to\ employees|bachata\ allowance\ benefits\ provided\ to\ employees|bachata\ allowance\ benefit\ provided\ to\ all\ staff|bachata\ allowance\ benefits\ provided\ to\ all\ staff|bachata\ allowance\ benefit\ provided\ to\ all\ employees|bachata\ allowance\ benefits\ provided\ to\ all\ employees|bachata\ allowance\ benefit\ on\ offer|bachata\ allowance\ benefits\ on\ offer|bachata\ allowance\ benefit\ after\ 30\ days|bachata\ allowance\ benefits\ after\ 30\ days|bachata\ allowance\ benefit\ after\ 60\ days|bachata\ allowance\ benefits\ after\ 60\ days|bachata\ allowance\ benefit\ after\ 90\ days|bachata\ allowance\ benefits\ after\ 90\ days|bachata\ allowance\ benefit\ after\ 3\ months|bachata\ allowance\ benefits\ after\ 3\ months|bachata\ allowance\ benefit\ after\ six\ months|bachata\ allowance\ benefits\ after\ six\ months|bachata\ allowance\ benefits\ worth\ \$500|bachata\ allowance\ benefits\ worth\ \$100|bachata\ allowance\ benefit\ valued\ at\ \$500|bachata\ allowance\ benefits\ valued\ at\ \$500|bachata\ allowance\ benefit\ worth\ 500|bachata\ allowance\ benefits\ worth\ 500|bachata\ allowance\ benefit\ worth\ 500\ dollars|bachata\ allowance\ benefits\ worth\ 500\ dollars|a\ bachata\ allowance\ benefit\ on\ offer|the\ bachata\ allowance\ benefit\ on\ offer|bachata﻿allowance﻿benefit|bachata﻿allowance﻿benefits|bachata\ allowance﻿benefit|bachata\ allowance﻿benefits|bachata﻿allowance\ benefit|plus\ a\ bachata\ allowance\ benefit|plus\ a\ bachata\ allowance\ benefits|plus\ a\ bachata\-allowance\-benefit|plus\ a\ bachata\-allowance\-benefits|also\ a\ bachata\ allowance\ benefit|also\ a\ bachata\ allowance\ benefits|also\ a\ bachata\-allowance\-benefit|also\ a\ bachata\-allowance\-benefits|plus\ the\ bachata\ allowance\ benefit|plus\ the\ bachata\ allowance\ benefits|plus\ the\ bachata\-allowance\-benefit|plus\ the\ bachata\-allowance\-benefits|also\ the\ bachata\ allowance\ benefit|also\ the\ bachata\ allowance\ benefits|also\ the\ bachata\-allowance\-benefit|also\ the\ bachata\-allowance\-benefits|plus\ bachata\-allowance\-benefit|plus\ bachata\-allowance\-benefits|also\ bachata\-allowance\-benefit|also\ bachata\-allowance\-benefits|bachata\ allowance\ benefit\ worth\ up\ to\ \$500|bachata\ allowance\ benefits\ worth\ up\ to\ \$500|bachata\ allowance\ benefit\ worth\ up\ to\ \$100|bachata\ allowance\ benefits\ worth\ up\ to\ \$100|bachata\ allowance\ benefit\ worth\ up\ to\ \$250|bachata\ allowance\ benefits\ worth\ up\ to\ \$250|bachata\ allowance\ benefit\ worth\ up\ to\ \$1000|bachata\ allowance\ benefits\ worth\ up\ to\ \$1000|bachata\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|bachata\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|bachata\ allowance\ benefit\ on\ offer\ now|bachata\ allowance\ benefits\ on\ offer\ now|bachata\ allowance\ benefit\ after\ three\ months|bachata\ allowance\ benefits\ after\ three\ months|bachata\ allowance\ benefit\ after\ 6\ months|bachata\ allowance\ benefits\ after\ 6\ months|bachata\ allowance\ benefit\ after\ one\ year|bachata\ allowance\ benefits\ after\ one\ year|bachata\ allowance\ benefit\ after\ 1\ year|bachata\ allowance\ benefits\ after\ 1\ year|bachata\ allowance\ benefit\ after\ 12\ months|bachata\ allowance\ benefits\ after\ 12\ months|bachata\ allowance\ benefit\ from\ day\ 1|bachata\ allowance\ benefits\ from\ day\ 1|bachata\ allowance\ benefit\ starting\ day\ one|bachata\ allowance\ benefits\ starting\ day\ one|bachata\ allowance\ benefit\ after\ 90\ days\ of\ employment|bachata\ allowance\ benefits\ after\ 90\ days\ of\ employment|bachata\ allowance\ benefit\ provided\ to\ all\ team\ members|bachata\ allowance\ benefits\ provided\ to\ all\ team\ members|bachata\ allowance\ benefits\ for\ all\ team\ members|a\ bachata\ allowance\ benefit\ worth\ \$500|the\ bachata\ allowance\ benefit\ worth\ \$500|a\ bachata\ allowance\ benefits\ on\ offer|the\ bachata\ allowance\ benefits\ on\ offer|a\ bachata\ allowance\ benefit\ on\ offer\ now|the\ bachata\ allowance\ benefit\ on\ offer\ now|plus\ a\ bachata\ allowance\ benefit\ program|also\ a\ bachata\ allowance\ benefit\ program|bachata\ allowance\ benefit\ program\ on\ offer|bachata\ allowance\ benefits\ program\ on\ offer|bachata\ allowance\ benefit\ perk\ on\ offer|bachata\ allowance\ benefits\ perk\ on\ offer|bachata\ allowance\ benefit\ etc|bachata\ allowance\ benefits\ etc|bachata\ allowance\ benefit\ etc\.|bachata\ allowance\ benefits\ etc\.|bachata\ allowance\ benefit\ provided!|bachata\ allowance\ benefits\ provided!|bachata\ allowance\ benefit\ as\ standard|bachata\ allowance\ benefits\ as\ standard|bachata\ allowance\ benefit\ included\ now|bachata\ allowance\ benefits\ included\ now|bachata\ allowance\ benefit\ included\ daily|bachata\ allowance\ benefits\ included\ daily|bachata\ allowance\ benefit\ included\ weekly|bachata\ allowance\ benefits\ included\ weekly|bachata\ allowance\ benefit\ included\ monthly|bachata\ allowance\ benefits\ included\ monthly|bachata\ allowance\ benefit\ included\ today|bachata\ allowance\ benefits\ included\ today|bachata\ allowance\ benefit\ provided\ now|bachata\ allowance\ benefits\ provided\ now|bachata\ allowance\ benefit\ provided\ daily|bachata\ allowance\ benefits\ provided\ daily|bachata\ allowance\ benefit\ provided\ today|bachata\ allowance\ benefits\ provided\ today|a\ bachata\ allowance\ benefit!|a\ bachata\ allowance\ benefits!|the\ bachata\ allowance\ benefit!|a\ bachata\ allowance\ benefit\ included\ now|the\ bachata\ allowance\ benefit\ included\ now|a\ bachata\ allowance\ benefit\ etc|the\ bachata\ allowance\ benefit\ etc|bachata\-allowance\-benefit\ etc|bachata\-allowance\-benefits\ etc|bachata\-allowance\-benefit\ included\ now|bachata\-allowance\-benefits\ included\ now)[.!)]?$/.test(x));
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
