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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:cotillion\ credit\ benefit|cotillion\ credit\ benefit\ program|cotillion\ credit\ provided\ benefit|cotillion\ credit\ allowance\ benefit|cotillion\ credit\ stipend\ benefit|cotillion\ credit\ coverage\ benefit|cotillion\ credit\ perk\ benefit\ program|cotillion\ credit\ access\ benefit\ program|cotillion\ credit\ benefit\ provided|employee\ cotillion\ credit\ benefit|cotillion\ credit\ benefits|cotillion\ credit\ benefit\ included|cotillion\ credit\ benefit\ package|includes\ cotillion\ credit\ benefit|free\ cotillion\ credit\ benefit|cotillion\ credit\ benefit\-program|cotillion\-credit\ benefit\-program|cotillion\ credit\ benefit\ plan|cotillion\ credit\ benefit\ offered|cotillion\ credit\ benefits\ program|cotillion\ credit\-benefit|cotillion\-credit\ benefit|cotillion\-credit\-benefit|cotillion\ credit\-benefit\ program|cotillion\ credit\ benefits\ package|employee\ cotillion\ credit\ benefits|cotillion\ credit\ benefits\ included|cotillion\-credit\ benefits|cotillion\ credit\ benefits\ plan|cotillion\ credit\ benefits\ offered|includes\ cotillion\ credit\ benefits|free\ cotillion\ credit\ benefits|a\ cotillion\ credit\ benefit|the\ cotillion\ credit\ benefit|\(cotillion\ credit\ benefit\)|cotillion\ credit\ benefit\?|cotillion\ credit\ benefit:|cotillion–credit\ benefit|a\ cotillion\ credit\ benefits|the\ cotillion\ credit\ benefits|free\ cotillion\ credit\ benefits\ program|free\ cotillion\ credit\ benefit\ program|cotillion\ credit\ benefit\ available|cotillion\ credit\ benefits\ available|our\ cotillion\ credit\ benefit|with\ cotillion\ credit\ benefit|cotillion\ credit–benefit|cotillion\ credit\ benefit\ for\ employees|cotillion\ credit\ benefits\ for\ employees|cotillion\ credit\ benefit\ for\ staff|cotillion\ credit\ benefits\ for\ staff|cotillion\ credit\ benefit\ for\ all\ staff|cotillion\ credit\ benefits\ for\ all\ staff|cotillion—credit\ benefit|cotillion\ credit—benefit|cotillion—credit\ benefits|cotillion\ credit—benefits|cotillion–credit\ benefits|cotillion\ credit–benefits|cotillion\ credit\-benefits|cotillion\-credit\-benefits|cotillion\ credit\-benefits\ program|cotillion\-credit\ benefits\ program|cotillion\ credit\ benefit\ for\ all\ employees|cotillion\ credit\ benefits\ for\ all\ employees|cotillion\-credit\ benefit\ program|cotillion\-credit\ benefit\ plan|cotillion\-credit\ benefits\ plan|cotillion\ credit\ benefit\ programs|cotillion\ credit\ benefits\ programs|cotillion\ credit\ benefits\-program|cotillion–credit\ benefit\ program|cotillion—credit\ benefit\ program|a\ cotillion\ credit\ benefit\ program|the\ cotillion\ credit\ benefit\ program|a\ cotillion\ credit\ benefits\ program|cotillion–credit–benefit|cotillion–credit–benefits|cotillion—credit—benefit|cotillion\ credit\ benefit\ for\ team|cotillion\ credit\ benefits\ for\ team|cotillion\ credit\ benefit\ for\ the\ team|cotillion\ credit\ benefits\ for\ the\ team|including\ cotillion\ credit\ benefit|including\ cotillion\ credit\ benefits|includes\ a\ cotillion\ credit\ benefit|includes\ the\ cotillion\ credit\ benefit|including\ a\ cotillion\ credit\ benefit|including\ the\ cotillion\ credit\ benefit|your\ cotillion\ credit\ benefit|cotillion\ credit\ benefit\ packages|cotillion\ credit\ benefit\ plans|cotillion\ credit\ benefits\ packages|cotillion\ credit\ benefits\ plans|cotillion\ credit\ benefit\ for\ everyone|cotillion\ credit\ benefits\ for\ everyone|cotillion\ credit\ benefit\ for\ members|cotillion\ credit\ benefit\ for\ workers|cotillion—credit—benefits|cotillion\ credit\ benefit\ for\ colleagues|cotillion\ credit\ benefits\ for\ colleagues|cotillion\ credit\ benefit\ for\ teammates|cotillion\ credit\ benefits\ for\ teammates|cotillion\ credit\ benefits\ for\ workers|cotillion\ credit\ benefit\ for\ all\ workers|cotillion\ credit\ benefit\ for\ personnel|cotillion\ credit\ benefits\ for\ personnel|cotillion\ credit\ benefit\ for\ all\ members|cotillion\ credit\ benefit\ program\ for\ employees|cotillion\ credit\ benefits\ program\ for\ employees|cotillion\ credit\ benefit\ plan\ for\ staff|cotillion\ credit\ benefits\ plan\ for\ staff|cotillion\ credit\ benefit\ program\ for\ staff|cotillion\ credit\ benefit\ plan\ for\ employees|cotillion\ credit\ benefits\ program\ for\ staff|cotillion\ credit\ benefits\ plan\ for\ employees|cotillion\ credit\ benefit\ for\ our\ staff|cotillion\ credit\ benefits\ for\ our\ staff|cotillion\ credit\ benefit\ for\ our\ team|cotillion\ credit\ benefits\ for\ our\ team|cotillion\ credit\ benefit\ for\ our\ employees|employee\ cotillion\ credit\ benefit\ program|employee\ cotillion\ credit\ benefits\ program|employee\ cotillion\ credit\ benefit\ plan|employees\ cotillion\ credit\ benefit\ program|staff\ cotillion\ credit\ benefit\ program|monthly\ cotillion\ credit\ benefit|monthly\ cotillion\ credit\ benefits|monthly\ cotillion\ credit\ benefit\ program|monthly\ cotillion\ credit\ benefits\ program|monthly\ cotillion\ credit\ benefit\ plan|monthly\ cotillion\ credit\ benefits\ plan|free\ cotillion\ credit\ benefit\ plan|free\ cotillion\ credit\ benefits\ plan|cotillion\ credit\ benefit\ plan\ provided|cotillion\ credit\ benefits\ plan\ provided|cotillion\ credit\ benefit\ program\ provided|cotillion\ credit\ benefit\ package\ provided|our\ cotillion\ credit\ benefits|cotillion\-credit\ benefit\ for\ staff|cotillion\-credit\ benefits\ for\ staff|cotillion\-credit\ benefit\ for\ employees|cotillion\-credit\ benefit\ for\ team|cotillion\-credit\ benefit\ for\ all\ employees|cotillion\-credit\ benefit\ for\ all\ staff|cotillion\ credit\ benefit\ for\ contractors|cotillion\ credit\ benefits\ for\ contractors|cotillion\ credit\ benefit\ scheme|cotillion\ credit\ benefits\ scheme|a\ cotillion\-credit\-benefit|a\ cotillion\-credit\ benefit|a\ cotillion\ credit\-benefit|the\ cotillion\-credit\-benefit|the\ cotillion\-credit\ benefits|the\ cotillion\ credit\-benefits|the\ cotillion\-credit\-benefits|cotillion\-credit\ benefits\ programs|cotillion\-credit\-benefits\ programs|cotillion\ credit\-benefits\ programs|annual\ cotillion\ credit\ benefit|annual\ cotillion\ credit\ benefits|annual\ cotillion\ credit\ benefit\ program|annual\ cotillion\ credit\ benefit\ plan|cotillion\ credit\ benefit\ for\ interns|cotillion\ credit\ benefits\ for\ interns|cotillion\ credit\ benefit\ program\ for\ interns|generous\ cotillion\ credit\ benefit|generous\ cotillion\ credit\ benefits|cotillion\ credit\ benefit\ for\ you|cotillion\ credit\ benefits\ for\ you|with\ a\ cotillion\ credit\ benefit|with\ a\ cotillion\ credit\ benefits|cotillion\ credit\ benefit\ program\ for\ team|cotillion\ credit\ benefits\ program\ for\ team|cotillion\ credit\ benefit\ plan\ for\ team|cotillion\ credit\ benefits\ plan\ for\ team|cotillion\ credit\ benefit\ program\ for\ the\ team|cotillion\ credit\ benefit\ plan\ for\ the\ team|cotillion\ credit\ benefit\ program\ for\ our\ team|cotillion\ credit\ benefit\ plan\ for\ our\ team|cotillion\ credit\ benefit\ package\ for\ team|cotillion\ credit\ benefits\ package\ for\ team|cotillion\ credit\ benefit\ programs\ for\ team|cotillion\ credit\ benefit\ plans\ for\ team|cotillion\ credit\ benefit\ for\ new\ hires|cotillion\ credit\ benefits\ for\ new\ hires|cotillion\ credit\ benefit\ program\ for\ new\ hires|quarterly\ cotillion\ credit\ benefit|quarterly\ cotillion\ credit\ benefits|quarterly\ cotillion\ credit\ benefit\ program|quarterly\ cotillion\ credit\ benefit\ plan|cotillion\ credits\ benefit|cotillion\ credits\ benefits|cotillion\ credit\ benefit\ monthly|cotillion\ credit\ benefits\ monthly|wellness\ cotillion\ credit\ benefit|cotillion\ credit\ benefit\.\.\.|cotillion\ credit\ benefit\ program\ for\ all\ employees|cotillion\ credit\ benefit\ plan\ for\ all\ staff|cotillion\ credit\ benefit\ package\ for\ employees|cotillion\ credit\ benefit\ program\ for\ contractors|cotillion\ credit\ benefit\ scheme\ for\ employees|cotillion\ credit\ benefit\ for\ all\ team\ members|cotillion\ credit\ benefit\ available\ for\ employees|cotillion\ credit\ benefit\ included\ for\ staff|cotillion\ credit\ benefit\ stipend|cotillion\ credit\ benefit\ of\ \$100|cotillion\ credit\ benefits\ program\ for\ all\ employees|cotillion\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ cotillion\ credit\ benefit|free\ monthly\ cotillion\ credit\ benefits|monthly\ free\ cotillion\ credit\ benefit|free\ weekly\ cotillion\ credit\ benefit|free\ annual\ cotillion\ credit\ benefit|free\ quarterly\ cotillion\ credit\ benefit|weekly\ cotillion\ credit\ benefit|weekly\ cotillion\ credit\ benefits|daily\ cotillion\ credit\ benefit|daily\ cotillion\ credit\ benefits|generous\ cotillion\ credit\ benefit\ program|generous\ cotillion\ credit\ benefits\ program|generous\ cotillion\ credit\ benefit\ plan|generous\ cotillion\ credit\ benefit\ package|monthly\ cotillion\ credit\ benefit\ package|monthly\ cotillion\ credit\ benefits\ package|annual\ cotillion\ credit\ benefit\ package|quarterly\ cotillion\ credit\ benefit\ package|weekly\ cotillion\ credit\ benefit\ package|monthly\ cotillion\ credit\ stipend\ benefit|cotillion\ credit\ benefit\ entitlement|cotillion\ credit\ benefits\ entitlement|cotillion\ credit\ benefit\ offer|cotillion\ credit\ benefits\ offer|cotillion\ credit\ benefit\ perk|cotillion\ credit\ benefits\ perk|cotillion\ credit\ benefit\ available\ for\ staff|cotillion\ credit\ benefit\ \(included\)|cotillion\ credit\ benefits\ \(included\)|free\ cotillion\ credit\ benefit\ for\ staff|free\ cotillion\ credit\ benefits\ for\ staff|free\ cotillion\ credit\ benefit\ for\ employees|free\ cotillion\ credit\ benefits\ for\ employees|free\ cotillion\ credit\ benefit\ for\ team|free\ cotillion\ credit\ benefit\ for\ all\ staff|free\ cotillion\ credit\ benefit\ for\ our\ staff|free\ cotillion\ credit\ benefit\ for\ our\ team|our\ cotillion\ credit\ benefit\ program|our\ cotillion\ credit\ benefits\ program|our\ cotillion\ credit\ benefit\ plan|our\ cotillion\ credit\ benefits\ plan|our\ cotillion\ credit\ benefit\ package|our\ cotillion\ credit\ benefits\ package|your\ cotillion\ credit\ benefit\ program|your\ cotillion\ credit\ benefit\ plan|cotillion\ credit\ benefit\ for\ remote\ staff|cotillion\ credit\ benefits\ for\ remote\ staff|cotillion\ credit\ benefit\ for\ remote\ employees|cotillion\ credit\ benefits\ for\ remote\ employees|cotillion\ credit\ benefit\ for\ remote\ team|cotillion\ credit\ benefit\ for\ remote\ workers|cotillion\ credit\ benefit\ for\ remote\ team\ members|remote\ cotillion\ credit\ benefit|remote\ cotillion\ credit\ benefits|remote\ cotillion\ credit\ benefit\ program|cotillion\ credit\ benefit\ for\ hybrid\ staff|cotillion\ credit\ benefit\ for\ hybrid\ employees|hybrid\ cotillion\ credit\ benefit|cotillion\ credit\ benefit\ for\ on\-site\ staff|staff\ cotillion\ credit\ benefit|staff\ cotillion\ credit\ benefits|cotillion\ credit\ benefit\ schemes|cotillion\ credit\ benefits\ schemes|cotillion\ credit\ benefit\ of\ \$50|cotillion\ credit\ benefits\ of\ \$50|cotillion\ credit\ benefit\ of\ \$25|cotillion\ credit\ benefit\ of\ \$200|monthly\ free\ cotillion\ credit\ benefits|free\ monthly\ cotillion\ credit\ benefit\ program|with\ cotillion\ credit\ benefits|with\ the\ cotillion\ credit\ benefit|with\ the\ cotillion\ credit\ benefits|our\ cotillion\ credit\ benefit\ for\ staff|our\ cotillion\ credit\ benefits\ for\ staff|our\ cotillion\ credit\ benefit\ for\ employees|our\ cotillion\ credit\ benefit\ for\ team|your\ cotillion\ credit\ benefit\ for\ staff|cotillion\ credit\ benefits\ provided|cotillion\ credit\ benefit\ provided\ for\ staff|weekly\ cotillion\ credit\ benefit\ program|weekly\ cotillion\ credit\ benefits\ program|weekly\ cotillion\ credit\ benefit\ plan|daily\ cotillion\ credit\ benefit\ program|cotillion\ credit\ benefit\ for\ part\-timers|cotillion\ credit\ benefits\ for\ part\-timers|cotillion\ credit\ benefit\ for\ part\-time\ staff|cotillion\ credit\ benefit\ for\ full\-time\ staff|complimentary\ cotillion\ credit\ benefit|complimentary\ cotillion\ credit\ benefits|cotillion\ credit\ benefit\ for\ vendors|cotillion\ credit\ benefits\ for\ vendors|cotillion\ credit\ benefit\ onsite|cotillion\ credit\ benefits\ onsite|cotillion\ credit\ benefit\ on\-site|cotillion\ credit\ benefit\ for\ seasonal\ staff|cotillion\ credit\ benefits\ for\ seasonal\ staff|cotillion\ credit\ benefit\ for\ temporary\ staff|cotillion\ credit\ benefits\ for\ temporary\ staff|cotillion\ credit\ benefit\ for\ contract\ staff|cotillion\ credit\ benefits\ for\ contract\ staff|cotillion\ credit\ benefits\ for\ on\-site\ staff|cotillion\ credit\ benefits\ for\ on\-site\ employees|cotillion\ credit\ benefits\ for\ hybrid\ staff|cotillion\ credit\ benefits\ for\ hybrid\ employees|cotillion\ credit\ benefit\ for\ hybrid\ team|cotillion\ credit\ benefits\ for\ hybrid\ team|cotillion\ credit\ benefits\ for\ remote\ workers|cotillion\ credit\ benefit\ for\ on\-site\ team|cotillion\ credit\ benefits\ for\ on\-site\ team|cotillion\ credit\ benefit\ for\ on\-site\ workers|cotillion\ credit\ benefits\ for\ on\-site\ workers|cotillion\ credit\ benefit\ included\ for\ everyone|cotillion\ credit\ benefits\ included\ for\ everyone|cotillion\ credit\ benefit\ \(free\)|cotillion\ credit\ benefits\ \(free\)|cotillion\ credit\ benefit\ for\ seasonal\ employees|cotillion\ credit\ benefit\ for\ temporary\ employees|seasonal\ cotillion\ credit\ benefit|temporary\ cotillion\ credit\ benefit|cotillion\ credit\ benefit\ for\ seasonal\ workers|cotillion\ credit\ benefits\ for\ seasonal\ workers|cotillion\ credit\ benefit\ for\ contract\ workers|cotillion\ credit\ benefits\ for\ contract\ workers|cotillion\ credit\ benefit\ for\ hybrid\ workers|cotillion\ credit\ benefits\ for\ hybrid\ workers|cotillion\ credit\ benefits\ for\ all\ workers|cotillion\ credit\ benefit\ options|cotillion\ credit\ benefits\ options|cotillion\ credit\ benefit\ option|cotillion\ credit\ benefit\ for\ volunteers|cotillion\ credit\ benefits\ for\ volunteers|cotillion\ credit\ benefits\?|cotillion\ credit\ benefits:|cotillion\ credit\ benefits\.|cotillion\ credit\ benefits!|cotillion\ credit\ benefits\)|cotillion\ credit\ benefit\ included\ for\ all|employees\ cotillion\ credit\ benefit|employees\ cotillion\ credit\ benefits|a\ cotillion\ credit\ benefit\ for\ employees|a\ cotillion\ credit\ benefit\ for\ staff|the\ cotillion\ credit\ benefit\ for\ employees|the\ cotillion\ credit\ benefit\ for\ staff|cotillion\ credit\ benefit\ for\ the\ whole\ team|cotillion\ credit\ benefits\ for\ the\ whole\ team|cotillion\ credit\ benefit\ for\ everybody|cotillion\ credit\ benefits\ for\ everybody|paid\ cotillion\ credit\ benefit|paid\ cotillion\ credit\ benefits|cotillion\ credit\ benefit\ reimbursement|cotillion\ credit\ benefits\ reimbursement|cotillion\ credit\ benefit\ for\ new\ staff|cotillion\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ cotillion\ credit\ benefit|includes\ generous\ cotillion\ credit\ benefit|cotillion\ credit\ benefit\ for\ new\ employees|cotillion\ credit\ benefits\ for\ new\ employees|cotillion\ credit\ benefit\ for\ all|cotillion\ credit\ benefits\ for\ all|cotillion\ credit\ benefit\ for\ the\ staff|cotillion\ credit\ benefits\ for\ the\ staff|cotillion\ credit\ benefit\ for\ the\ employees|cotillion\ credit\ benefits\ for\ the\ employees|cotillion\ credit\ benefit\ for\ people|cotillion\ credit\ benefits\ for\ people|cotillion\ credit\ benefit\ for\ the\ office|cotillion\ credit\ benefits\ for\ the\ office|offers\ cotillion\ credit\ benefit|offers\ cotillion\ credit\ benefits|cotillion\ credit\ benefit\ at\ no\ cost|cotillion\ credit\ benefits\ at\ no\ cost|cotillion\ credit\ benefit\ annually|cotillion\ credit\ benefits\ annually|cotillion\ credit\ benefit\ yearly|cotillion\ credit\ benefits\ yearly|cotillion\ credit\ benefit\ for\ staff\ members|cotillion\ credit\ benefits\ for\ staff\ members|cotillion\ credit\ benefit\ of\ \$75|cotillion\ credit\ benefit\ of\ \$150|cotillion\ credit\ benefit\ of\ \$1000|yearly\ cotillion\ credit\ benefit|yearly\ cotillion\ credit\ benefits|we\ offer\ a\ cotillion\ credit\ benefit|we\ offer\ cotillion\ credit\ benefit|cotillion\ credit\ benefit\ applies|cotillion\ credit\ benefits\ apply|cotillion\ credit\ benefit\ eligibility|cotillion\ credit\ benefits\ eligibility|cotillion\ credit\ benefit\ for\ freelancers|cotillion\ credit\ benefits\ for\ freelancers|cotillion\ credit\ benefit\ for\ gig\ workers|cotillion\ credit\ benefit\ for\ shift\ workers|cotillion\ credit\ benefit\ for\ night\ staff|cotillion\ credit\ benefit\ for\ weekend\ staff|cotillion\ credit\ benefit\ for\ hourly\ staff|cotillion\ credit\ benefit\ for\ managers|cotillion\ credit\ benefit\ for\ directors|cotillion\ credit\ benefit\ for\ drivers|cotillion\ credit\ benefit\ for\ nurses|cotillion\ credit\ benefit\ for\ trainees|cotillion\ credit\ benefit\ for\ part\-time\ workers|cotillion\ credit\ benefits\ for\ part\-time\ workers|cotillion\ credit\ benefit\ for\ full\-time\ workers|cotillion\ credit\ benefits\ for\ full\-time\ workers|cotillion\ credit\ benefit\ for\ our\ contractors|cotillion\ credit\ benefits\ for\ our\ contractors|cotillion\ credit\ benefit\ of\ \$250|cotillion\ credit\ benefit\ of\ \$300|cotillion\ credit\ benefit\ worth\ \$100|cotillion\ credit\ benefit\ worth\ \$500|cotillion\ credit\ benefit\ up\ to\ \$100|cotillion\ credit\ benefits\ up\ to\ \$100|cotillion\ credit\ benefit\ \(monthly\)|cotillion\ credit\ benefits\ \(monthly\)|cotillion\ credit\ benefit\ \(remote\)|cotillion\ credit\ benefit\ \(for\ employees\)|cotillion\ credit\ benefit\ subsidy|cotillion\ credit\ benefit\ discount|cotillion\ credit\ benefit\ voucher|subsidized\ cotillion\ credit\ benefit|subsidized\ cotillion\ credit\ benefits|company\ cotillion\ credit\ benefit|company\ cotillion\ credit\ benefits|cotillion\ credit\ benefit\ –\ program|cotillion\ credit\ benefit\ –\ included|cotillion\ credit\ benefit!!|cotillion\ credit\ benefits!!|cotillion\ credit\ benefit!\?|cotillion\ credit\ benefit\ for\ students|cotillion\ credit\ benefits\ for\ students|cotillion\ credit\ benefit\ for\ learners|cotillion\ credit\ benefits\ for\ learners|cotillion\ credit\ benefit\ for\ pupils|cotillion\ credit\ benefit\ for\ teachers|cotillion\ credit\ benefit\ for\ parents|cotillion\ credit\ benefit\ for\ graduates|cotillion\ credit\ benefit\ for\ alumni|cotillion\ credit\ benefit\ for\ a\ student|student\ cotillion\ credit\ benefit|student\ cotillion\ credit\ benefits|cotillion\ credit\ benefit\ credit|cotillion\ credit\ benefits\ credit|cotillion\ credit\ benefit\ credits|cotillion\ credit\ benefit\ worth\ \$250|cotillion\ credit\ benefits\ worth\ \$250|cotillion\ credit\ benefit\ worth\ \$50|cotillion\ credit\ benefit\ worth\ \$200|cotillion\ credit\ benefit\ worth\ \$75|cotillion\ credit\ benefit\ worth\ \$150|cotillion\ credit\ benefit\ of\ \$500|cotillion\ credit\ benefits\ of\ \$500|cotillion\ credit\ benefit\ up\ to\ \$250|cotillion\ credit\ benefits\ up\ to\ \$250|cotillion\ credit\ benefit\ allowance|cotillion\ credit\ benefits\ allowance|cotillion\ credit\ benefit\ cashback|cotillion\ credit\ benefit\ rebate|cotillion\ credit\ benefit\ refund|cotillion\ credit\ benefit\-programs|cotillion\ credit\ benefits\-programs|cotillion\ credit\ benefit\-plans|cotillion\ credit\ benefit\-packages|cotillion\ credit\ benefit–program|cotillion\ credit\ benefit–programs|cotillion\ credit\ benefit–plan|cotillion\ credit\ benefit–plans|cotillion\ credit\ benefit–package|cotillion\ credit\ benefit–packages|cotillion\ credit\ benefits–program|cotillion\ credit\ benefits–programs|cotillion\ credit\ benefit—program|cotillion\ credit\ benefit—programs|cotillion\ credit\ benefit—plan|cotillion\ credit\ benefit—package|cotillion\ credit\ benefit\ \(staff\)|cotillion\ credit\ benefits\ \(staff\)|cotillion\ credit\ benefit\ \(employees\)|cotillion\ credit\ benefit\ \(team\)|cotillion\ credit\ benefit\ \(all\ staff\)|cotillion\ credit\ benefit\ \(everyone\)|cotillion\ credit\ benefit\ \(for\ staff\)|no\ cotillion\ credit\ benefit|no\ cotillion\ credit\ benefits|cotillion\ credit\ benefit\ policy|cotillion\ credit\ benefits\ policy|cotillion\ credit\ benefit\ policies|cotillion\ credit\ benefits–plan|cotillion\ credit\ benefits–plans|cotillion\ credit\ benefits–package|cotillion\ credit\ benefits–packages|cotillion\ credit\ benefits—program|cotillion\ credit\ benefits—programs|cotillion\ credit\ benefits—plan|cotillion\ credit\ benefits—plans|cotillion\ credit\ benefits—package|cotillion\ credit\ benefits—packages|cotillion\ credit\ benefit—plans|cotillion\ credit\ benefit—packages|cotillion\ credit\ benefit\-perk|cotillion\ credit\ benefit\-perks|cotillion\ credit\ benefits\-perk|cotillion\ credit\ benefit\-scheme|cotillion\ credit\ benefit\-schemes|cotillion\ credit\ benefit\-option|cotillion\ credit\ benefit\-options|cotillion\ credit\ benefit\-policy|cotillion\ credit\ benefit\-policies|cotillion\ credit\ benefit\-entitlement|cotillion\ credit\ benefit\-reimbursement|cotillion\ credit\ benefit\-stipend|cotillion\ credit\ benefit\-allowance|a\ cotillion\ credit\ benefit\ plan|a\ cotillion\ credit\ benefit\ plans|a\ cotillion\ credit\ benefit\ package|a\ cotillion\ credit\ benefit\ packages|a\ cotillion\ credit\ benefits\ plan|a\ cotillion\ credit\ benefits\ package|a\ cotillion\ credit\ benefit\ perk|a\ cotillion\ credit\ benefit\ scheme|a\ cotillion\ credit\ benefit\ policy|the\ cotillion\ credit\ benefit\ plan|the\ cotillion\ credit\ benefit\ package|the\ cotillion\ credit\ benefits\ plan|the\ cotillion\ credit\ benefits\ package|the\ cotillion\ credit\ benefit\ perk|the\ cotillion\ credit\ benefit\ scheme|cotillion\ credit\ benefit\ today|cotillion\ credit\ benefits\ today|cotillion\ credit\ benefit\ now|cotillion\ credit\ benefits\ now|cotillion\ credit\ benefit\ plan\ today|cotillion\ credit\ benefit\ program\ today|cotillion\ credit\ benefit\ of\ \$400|cotillion\ credit\ benefits\ of\ \$400|cotillion\ credit\ benefit\ worth\ \$400|cotillion\ credit\ benefits\ worth\ \$400|cotillion\ credit\ benefit\ up\ to\ \$400|cotillion\ credit\ benefits\ up\ to\ \$400|cotillion\ credit\ benefit\ of\ \$600|cotillion\ credit\ benefits\ of\ \$600|cotillion\ credit\ benefit\ worth\ \$600|cotillion\ credit\ benefits\ worth\ \$600|cotillion\ credit\ benefit\ up\ to\ \$600|cotillion\ credit\ benefits\ up\ to\ \$600|cotillion\ credit\ benefit\ of\ \$800|cotillion\ credit\ benefits\ of\ \$800|cotillion\ credit\ benefit\ worth\ \$800|cotillion\ credit\ benefits\ worth\ \$800|cotillion\ credit\ benefit\ up\ to\ \$800|cotillion\ credit\ benefits\ up\ to\ \$800|cotillion\ credit\ benefit\ for\ dads|cotillion\ credit\ benefits\ for\ dads|cotillion\ credit\ benefit\ for\ fathers|cotillion\ credit\ benefits\ for\ fathers|cotillion\ credit\ benefits\ for\ parents|cotillion\ credit\ benefit\ for\ crew|cotillion\ credit\ benefits\ for\ crew|cotillion\ credit\ benefit\ for\ aides|cotillion\ credit\ benefits\ for\ aides|cotillion\ credit\ benefit\ for\ temps|cotillion\ credit\ benefits\ for\ temps|cotillion\ credit\ benefit\ for\ helpers|cotillion\ credit\ benefits\ for\ helpers|cotillion\ credit\ benefit\ for\ apprentices|cotillion\ credit\ benefits\ for\ apprentices|cotillion\ credit\ benefit\ for\ applicants|cotillion\ credit\ benefits\ for\ applicants|cotillion\ credit\ benefit\ for\ candidates|cotillion\ credit\ benefits\ for\ candidates|cotillion\ credit\ benefit\ for\ executives|cotillion\ credit\ benefits\ for\ executives|cotillion\ credit\ benefit\ bonus|cotillion\ credit\ benefits\ bonus|cotillion\ credit\ benefit\ grant|cotillion\ credit\ benefits\ grant|cotillion\ credit\ benefit\ points|cotillion\ credit\ benefits\ points|cotillion\ credit\ benefit\ reward|cotillion\ credit\ benefits\ reward|cotillion\ credit\ benefit\ coverage|cotillion\ credit\ benefits\ coverage|cotillion\ credit\ benefit\ fund|cotillion\ credit\ benefits\ fund|cotillion\ credit\ benefit\ support|cotillion\ credit\ benefits\ support|additional\ cotillion\ credit\ benefit|additional\ cotillion\ credit\ benefits|extra\ cotillion\ credit\ benefit|extra\ cotillion\ credit\ benefits|cotillion\ credit\ benefit\ \$400|cotillion\ credit\ benefits\ \$400|cotillion\ credit\ benefit\ \$600|cotillion\ credit\ benefits\ \$600|cotillion\ credit\ benefit\ \$800|cotillion\ credit\ benefits\ \$800|cotillion\ credit\ benefit\ \$900|cotillion\ credit\ benefits\ \$900|cotillion\ credit\ benefit\ of\ \$900|cotillion\ credit\ benefits\ of\ \$900|cotillion\ credit\ benefit\ worth\ \$900|cotillion\ credit\ benefits\ worth\ \$900|cotillion\ credit\ benefit\ up\ to\ \$900|cotillion\ credit\ benefits\ up\ to\ \$900|cotillion\ credit\ benefit\ for\ moms|cotillion\ credit\ benefits\ for\ moms|cotillion\ credit\ benefit\ for\ mothers|cotillion\ credit\ benefits\ for\ mothers|cotillion\ credit\ benefit\ for\ kids|cotillion\ credit\ benefits\ for\ kids|cotillion\ credit\ benefit\ for\ children|cotillion\ credit\ benefits\ for\ children|cotillion\ credit\ benefit\ for\ seniors|cotillion\ credit\ benefits\ for\ seniors|cotillion\ credit\ benefit\ for\ retirees|cotillion\ credit\ benefits\ for\ retirees|cotillion\ credit\ benefit\ for\ veterans|cotillion\ credit\ benefits\ for\ veterans|cotillion\ credit\ benefit\ for\ spouses|cotillion\ credit\ benefits\ for\ spouses|cotillion\ credit\ benefit\ for\ partners|cotillion\ credit\ benefits\ for\ partners|cotillion\ credit\ benefit\ for\ families|cotillion\ credit\ benefits\ for\ families|cotillion\ credit\ benefit\ for\ dependents|cotillion\ credit\ benefits\ for\ dependents|cotillion\ credit\ benefit\ card|cotillion\ credit\ benefits\ card|cotillion\ credit\ benefit\ pass|cotillion\ credit\ benefits\ pass|cotillion\ credit\ benefit\ access|cotillion\ credit\ benefits\ access|cotillion\ credit\ benefit\ entry|cotillion\ credit\ benefits\ entry|cotillion\ credit\ benefit\ \$1000|cotillion\ credit\ benefits\ \$1000|cotillion\ credit\ benefit\ worth\ \$1000|cotillion\ credit\ benefits\ worth\ \$1000|cotillion\ credit\ benefit\ up\ to\ \$1000|cotillion\ credit\ benefits\ up\ to\ \$1000|cotillion\ credit\ benefit\ \$125|cotillion\ credit\ benefits\ \$125|cotillion\ credit\ benefit\ \$175|cotillion\ credit\ benefits\ \$175|cotillion\ credit\ benefit\ for\ grandparents|cotillion\ credit\ benefits\ for\ grandparents|cotillion\ credit\ benefit\ for\ toddlers|cotillion\ credit\ benefits\ for\ toddlers|cotillion\ credit\ benefit\ for\ infants|cotillion\ credit\ benefits\ for\ infants|cotillion\ credit\ benefit\ for\ babies|cotillion\ credit\ benefits\ for\ babies|cotillion\ credit\ benefit\ for\ teens|cotillion\ credit\ benefits\ for\ teens|cotillion\ credit\ benefit\ for\ teenagers|cotillion\ credit\ benefits\ for\ teenagers|cotillion\ credit\ benefit\ for\ adults|cotillion\ credit\ benefits\ for\ adults|cotillion\ credit\ benefit\ for\ women|cotillion\ credit\ benefits\ for\ women|cotillion\ credit\ benefit\ for\ men|cotillion\ credit\ benefits\ for\ men|cotillion\ credit\ benefit\ for\ girls|cotillion\ credit\ benefits\ for\ girls|cotillion\ credit\ benefit\ for\ boys|cotillion\ credit\ benefits\ for\ boys|cotillion\ credit\ benefit\ ticket|cotillion\ credit\ benefits\ ticket|cotillion\ credit\ benefits\ voucher|cotillion\ credit\ benefit\ membership|cotillion\ credit\ benefits\ membership|cotillion\ credit\ benefit\ subscription|cotillion\ credit\ benefits\ subscription|cotillion\ credit\ benefit\ \$1500|cotillion\ credit\ benefits\ \$1500|cotillion\ credit\ benefit\ worth\ \$1500|cotillion\ credit\ benefits\ worth\ \$1500|cotillion\ credit\ benefit\ up\ to\ \$1500|cotillion\ credit\ benefits\ up\ to\ \$1500|cotillion\ credit\ benefit\ \$225|cotillion\ credit\ benefits\ \$225|cotillion\ credit\ benefit\ \$275|cotillion\ credit\ benefits\ \$275|cotillion\ credit\ benefit\ is\ included|cotillion\ credit\ benefits\ are\ included|cotillion\ credit\ benefit\ is\ provided|cotillion\ credit\ benefits\ are\ provided|cotillion\ credit\ benefit\ \-\ included|cotillion\ credit\ benefits\ \-\ included|cotillion\ credit\ benefit\ \-\ provided|cotillion\ credit\ benefits\ \-\ provided|a\ monthly\ cotillion\ credit\ benefit|a\ monthly\ cotillion\ credit\ benefits|the\ monthly\ cotillion\ credit\ benefit|cotillion\ credit\ benefit\ per\ month|cotillion\ credit\ benefits\ per\ month|cotillion\ credit\ benefit\ per\ year|cotillion\ credit\ benefits\ per\ year|cotillion\ credit\ benefit\ \(worth\ \$100\)|cotillion\ credit\ benefits\ \(worth\ \$100\)|cotillion\ credit\ benefit\ \&\ more|cotillion\ credit\ benefits\ \&\ more|cotillion\ credit\ benefit\ from\ day\ one|cotillion\ credit\ benefits\ from\ day\ one|cotillion\ credit\ benefit\ for\ every\ employee|cotillion\ credit\ benefits\ for\ every\ employee|cotillion\ credit\ benefit\ for\ each\ employee|cotillion\ credit\ benefits\ for\ each\ employee|cotillion\ credit\ benefit\ for\ every\ worker|cotillion\ credit\ benefits\ for\ every\ worker|cotillion\ credit\ benefit\ for\ each\ worker|cotillion\ credit\ benefits\ for\ each\ worker|cotillion\ credit\ benefit\ for\ employee|cotillion\ credit\ benefits\ for\ employee|cotillion\ credit\ benefit\ for\ worker|cotillion\ credit\ benefits\ for\ worker|cotillion\ credit\ benefit\ for\ all\ the\ staff|cotillion\ credit\ benefits\ for\ all\ the\ staff|cotillion\ credit\ benefit\ for\ all\ the\ employees|cotillion\ credit\ benefits\ for\ all\ the\ employees|cotillion\ credit\ benefit\ perks|cotillion\ credit\ benefits\ perks|cotillion\ credit\ benefit\ weekly|cotillion\ credit\ benefits\ weekly|cotillion\ credit\ benefit\ \$700|cotillion\ credit\ benefits\ \$700|cotillion\ credit\ benefit\ \$500|cotillion\ credit\ benefits\ \$500|cotillion\ credit\ benefit\ worth\ \$950|cotillion\ credit\ benefits\ worth\ \$950|cotillion\ credit\ benefit\ worth\ \$700|cotillion\ credit\ benefits\ worth\ \$700|cotillion\ credit\ benefit\ up\ to\ \$700|cotillion\ credit\ benefits\ up\ to\ \$700|cotillion\ credit\ benefit\ for\ sons|cotillion\ credit\ benefits\ for\ sons|cotillion\ credit\ benefit\ for\ daughters|cotillion\ credit\ benefits\ for\ daughters|cotillion\ credit\ benefit\ for\ siblings|cotillion\ credit\ benefits\ for\ siblings|cotillion\ credit\ benefit\ for\ brothers|cotillion\ credit\ benefits\ for\ brothers|cotillion\ credit\ benefit\ for\ sisters|cotillion\ credit\ benefits\ for\ sisters|cotillion\ credit\ benefit\ for\ husbands|cotillion\ credit\ benefits\ for\ husbands|cotillion\ credit\ benefit\ for\ wives|cotillion\ credit\ benefits\ for\ wives|cotillion\ credit\ benefit\ for\ grandchildren|cotillion\ credit\ benefits\ for\ grandchildren|cotillion\ credit\ benefit\ for\ nieces|cotillion\ credit\ benefits\ for\ nieces|cotillion\ credit\ benefit\ for\ nephews|cotillion\ credit\ benefits\ for\ nephews|cotillion\ credit\ benefit\ for\ uncles|cotillion\ credit\ benefits\ for\ uncles|cotillion\ credit\ benefit\ for\ aunts|cotillion\ credit\ benefits\ for\ aunts|cotillion\ credit\ benefit\ for\ cousins|cotillion\ credit\ benefits\ for\ cousins|cotillion\ credit\ benefit\ wallet|cotillion\ credit\ benefits\ wallet|cotillion\ credit\ benefit\ gift|cotillion\ credit\ benefits\ gift|cotillion\ credit\ benefit\ coupon|cotillion\ credit\ benefits\ coupon|cotillion\ credit\ benefit\ deal|cotillion\ credit\ benefits\ deal|cotillion\ credit\ benefit\ credit\ card|cotillion\ credit\ benefits\ credit\ card|cotillion\ credit\ benefit\ gift\ card|cotillion\ credit\ benefits\ gift\ card|cotillion\ credit\ benefit\ \$2000|cotillion\ credit\ benefits\ \$2000|cotillion\ credit\ benefit\ worth\ \$2000|cotillion\ credit\ benefits\ worth\ \$2000|cotillion\ credit\ benefit\ up\ to\ \$2000|cotillion\ credit\ benefits\ up\ to\ \$2000|cotillion\ credit\ benefit\ \$325|cotillion\ credit\ benefits\ \$325|cotillion\ credit\ benefit\ \$375|cotillion\ credit\ benefits\ \$375|cotillion\ credit\ benefit…|cotillion\ credit\ benefits…|cotillion\ credit\ benefit\ …|cotillion\ credit\ benefits\ …|cotillion\ credit\ benefit\-|cotillion\ credit\ benefits\-|cotillion\ credit\ benefit\ \-|cotillion\ credit\ benefits\ \-|cotillion\ credit\ benefit–|cotillion\ credit\ benefits–|cotillion\ credit\ benefit—|cotillion\ credit\ benefits—|cotillion\ credit\ benefit\ wallet\ for\ employees|cotillion\ credit\ benefits\ wallet\ for\ employees|cotillion\ credit\ benefit\ wallet\ for\ staff|cotillion\ credit\ benefits\ wallet\ for\ staff|cotillion\ credit\ benefit\ for\ in\-laws|cotillion\ credit\ benefits\ for\ in\-laws|cotillion\ credit\ benefit\ for\ stepchildren|cotillion\ credit\ benefits\ for\ stepchildren|cotillion\ credit\ benefit\ for\ stepkids|cotillion\ credit\ benefits\ for\ stepkids|cotillion\ credit\ benefit\ for\ foster\ children|cotillion\ credit\ benefits\ for\ foster\ children|cotillion\ credit\ benefit\ for\ adopted\ children|cotillion\ credit\ benefits\ for\ adopted\ children|cotillion\ credit\ benefit\ for\ godchildren|cotillion\ credit\ benefits\ for\ godchildren|cotillion\ credit\ benefit\ for\ grandsons|cotillion\ credit\ benefits\ for\ grandsons|cotillion\ credit\ benefit\ for\ granddaughters|cotillion\ credit\ benefits\ for\ granddaughters|cotillion\ credit\ benefit\ for\ great\-grandchildren|cotillion\ credit\ benefits\ for\ great\-grandchildren|cotillion\ credit\ benefit\ for\ parents\-in\-law|cotillion\ credit\ benefits\ for\ parents\-in\-law|cotillion\ credit\ benefit\ for\ mothers\-in\-law|cotillion\ credit\ benefits\ for\ mothers\-in\-law|cotillion\ credit\ benefit\ for\ fathers\-in\-law|cotillion\ credit\ benefits\ for\ fathers\-in\-law|cotillion\ credit\ benefit\ for\ sisters\-in\-law|cotillion\ credit\ benefits\ for\ sisters\-in\-law|cotillion\ credit\ benefit\ for\ brothers\-in\-law|cotillion\ credit\ benefits\ for\ brothers\-in\-law|cotillion\ credit\ benefit\ check|cotillion\ credit\ benefits\ check|cotillion\ credit\ benefit\ payout|cotillion\ credit\ benefits\ payout|cotillion\ credit\ benefit\ app|cotillion\ credit\ benefits\ app|cotillion\ credit\ benefit\ portal|cotillion\ credit\ benefits\ portal|cotillion\ credit\ benefit\ account|cotillion\ credit\ benefits\ account|cotillion\ credit\ benefit\ balance|cotillion\ credit\ benefits\ balance|cotillion\ credit\ benefit\ \$2500|cotillion\ credit\ benefits\ \$2500|cotillion\ credit\ benefit\ worth\ \$2500|cotillion\ credit\ benefits\ worth\ \$2500|cotillion\ credit\ benefit\ up\ to\ \$2500|cotillion\ credit\ benefits\ up\ to\ \$2500|cotillion\ credit\ benefit\ \$100|cotillion\ credit\ benefits\ \$100|cotillion\ credit\ benefit\ \$425|cotillion\ credit\ benefits\ \$425|cotillion\ credit\ benefit\ \$475|cotillion\ credit\ benefits\ \$475|cotillion\ credit\ benefit\ each\ month|cotillion\ credit\ benefits\ each\ month|cotillion\ credit\ benefit\ every\ month|cotillion\ credit\ benefits\ every\ month|cotillion\ credit\ benefit\ each\ year|cotillion\ credit\ benefits\ each\ year|cotillion\ credit\ benefit\ every\ year|cotillion\ credit\ benefits\ every\ year|cotillion\ credit\ benefit\ each\ week|cotillion\ credit\ benefits\ each\ week|cotillion\ credit\ benefit\ every\ week|cotillion\ credit\ benefits\ every\ week|cotillion\ credit\ benefit\ each\ day|cotillion\ credit\ benefits\ each\ day|cotillion\ credit\ benefit\ every\ day|cotillion\ credit\ benefits\ every\ day|cotillion\ credit\ benefit\ per\ week|cotillion\ credit\ benefits\ per\ week|cotillion\ credit\ benefit\ per\ day|cotillion\ credit\ benefits\ per\ day|cotillion\ credit\ benefit;|cotillion\ credit\ benefits;|cotillion\ credit\ benefit,|cotillion\ credit\ benefits,|cotillion\ credit\ benefit\ check\ for\ employees|cotillion\ credit\ benefits\ check\ for\ employees|cotillion\ credit\ benefit\ account\ for\ staff|cotillion\ credit\ benefits\ account\ for\ staff|free\ cotillion\ credit\ benefits\ for\ all\ staff|free\ cotillion\ credit\ benefit\ for\ all\ employees|free\ cotillion\ credit\ benefits\ for\ all\ employees|free\ cotillion\ credit\ benefits\ for\ team|free\ cotillion\ credit\ benefit\ for\ volunteers|free\ cotillion\ credit\ benefits\ for\ volunteers|free\ cotillion\ credit\ benefit\ for\ workers|free\ cotillion\ credit\ benefits\ for\ workers|free\ cotillion\ credit\ benefit\ for\ everyone|free\ cotillion\ credit\ benefits\ for\ everyone|free\ cotillion\ credit\ benefit\ for\ team\ members|free\ cotillion\ credit\ benefits\ for\ team\ members|free\ cotillion\ credit\ benefit\ for\ colleagues|free\ cotillion\ credit\ benefits\ for\ colleagues|includes\ cotillion\ credit\ benefit\ for\ staff|includes\ cotillion\ credit\ benefits\ for\ staff|includes\ cotillion\ credit\ benefit\ for\ employees|includes\ cotillion\ credit\ benefits\ for\ employees|includes\ cotillion\ credit\ benefit\ for\ all\ staff|includes\ cotillion\ credit\ benefits\ for\ all\ staff|includes\ cotillion\ credit\ benefit\ for\ all\ employees|includes\ cotillion\ credit\ benefits\ for\ all\ employees|includes\ cotillion\ credit\ benefit\ for\ team|includes\ cotillion\ credit\ benefits\ for\ team|includes\ cotillion\ credit\ benefit\ for\ volunteers|includes\ cotillion\ credit\ benefits\ for\ volunteers|includes\ cotillion\ credit\ benefit\ for\ workers|includes\ cotillion\ credit\ benefits\ for\ workers|includes\ cotillion\ credit\ benefit\ for\ everyone|includes\ cotillion\ credit\ benefits\ for\ everyone|includes\ cotillion\ credit\ benefit\ for\ team\ members|includes\ cotillion\ credit\ benefits\ for\ team\ members|includes\ cotillion\ credit\ benefit\ for\ colleagues|includes\ cotillion\ credit\ benefits\ for\ colleagues|with\ cotillion\ credit\ benefit\ for\ staff|with\ cotillion\ credit\ benefits\ for\ staff|with\ cotillion\ credit\ benefit\ for\ employees|with\ cotillion\ credit\ benefits\ for\ employees|with\ cotillion\ credit\ benefit\ for\ all\ staff|with\ cotillion\ credit\ benefits\ for\ all\ staff|with\ cotillion\ credit\ benefit\ for\ all\ employees|with\ cotillion\ credit\ benefits\ for\ all\ employees|with\ cotillion\ credit\ benefit\ for\ team|with\ cotillion\ credit\ benefits\ for\ team|with\ cotillion\ credit\ benefit\ for\ volunteers|with\ cotillion\ credit\ benefits\ for\ volunteers|with\ cotillion\ credit\ benefit\ for\ workers|with\ cotillion\ credit\ benefits\ for\ workers|with\ cotillion\ credit\ benefit\ for\ everyone|with\ cotillion\ credit\ benefits\ for\ everyone|with\ cotillion\ credit\ benefit\ for\ team\ members|with\ cotillion\ credit\ benefits\ for\ team\ members|with\ cotillion\ credit\ benefit\ for\ colleagues|with\ cotillion\ credit\ benefits\ for\ colleagues|our\ cotillion\ credit\ benefits\ for\ employees|our\ cotillion\ credit\ benefit\ for\ all\ staff|our\ cotillion\ credit\ benefits\ for\ all\ staff|our\ cotillion\ credit\ benefit\ for\ all\ employees|our\ cotillion\ credit\ benefits\ for\ all\ employees|our\ cotillion\ credit\ benefits\ for\ team|our\ cotillion\ credit\ benefit\ for\ volunteers|our\ cotillion\ credit\ benefits\ for\ volunteers|our\ cotillion\ credit\ benefit\ for\ workers|our\ cotillion\ credit\ benefits\ for\ workers|our\ cotillion\ credit\ benefit\ for\ everyone|our\ cotillion\ credit\ benefits\ for\ everyone|our\ cotillion\ credit\ benefit\ for\ team\ members|our\ cotillion\ credit\ benefits\ for\ team\ members|our\ cotillion\ credit\ benefit\ for\ colleagues|our\ cotillion\ credit\ benefits\ for\ colleagues|your\ cotillion\ credit\ benefits\ for\ staff|your\ cotillion\ credit\ benefit\ for\ employees|your\ cotillion\ credit\ benefits\ for\ employees|your\ cotillion\ credit\ benefit\ for\ all\ staff|your\ cotillion\ credit\ benefits\ for\ all\ staff|your\ cotillion\ credit\ benefit\ for\ all\ employees|your\ cotillion\ credit\ benefits\ for\ all\ employees|your\ cotillion\ credit\ benefit\ for\ team|your\ cotillion\ credit\ benefits\ for\ team|your\ cotillion\ credit\ benefit\ for\ volunteers|your\ cotillion\ credit\ benefits\ for\ volunteers|your\ cotillion\ credit\ benefit\ for\ workers|your\ cotillion\ credit\ benefits\ for\ workers|your\ cotillion\ credit\ benefit\ for\ everyone|your\ cotillion\ credit\ benefits\ for\ everyone|your\ cotillion\ credit\ benefit\ for\ team\ members|your\ cotillion\ credit\ benefits\ for\ team\ members|your\ cotillion\ credit\ benefit\ for\ colleagues|your\ cotillion\ credit\ benefits\ for\ colleagues|cotillion\ credit\ benefit\ for\ widows|cotillion\ credit\ benefits\ for\ widows|cotillion\ credit\ benefit\ for\ widowers|cotillion\ credit\ benefits\ for\ widowers|cotillion\ credit\ benefit\ for\ orphans|cotillion\ credit\ benefits\ for\ orphans|cotillion\ credit\ benefit\ for\ foster\ parents|cotillion\ credit\ benefits\ for\ foster\ parents|cotillion\ credit\ benefit\ for\ single\ parents|cotillion\ credit\ benefits\ for\ single\ parents|cotillion\ credit\ benefit\ for\ new\ parents|cotillion\ credit\ benefits\ for\ new\ parents|cotillion\ credit\ benefit\ for\ expecting\ mothers|cotillion\ credit\ benefits\ for\ expecting\ mothers|cotillion\ credit\ benefit\ for\ pregnant\ women|cotillion\ credit\ benefits\ for\ pregnant\ women|cotillion\ credit\ benefit\ helpline|cotillion\ credit\ benefits\ helpline|cotillion\ credit\ benefit\ hotline|cotillion\ credit\ benefits\ hotline|cotillion\ credit\ benefit\ center|cotillion\ credit\ benefits\ center|cotillion\ credit\ benefit\ centre|cotillion\ credit\ benefits\ centre|cotillion\ credit\ benefit\ office|cotillion\ credit\ benefits\ office|cotillion\ credit\ benefit\ desk|cotillion\ credit\ benefits\ desk|cotillion\ credit\ benefit\ line|cotillion\ credit\ benefits\ line|cotillion\ credit\ benefit\ \$3000|cotillion\ credit\ benefits\ \$3000|cotillion\ credit\ benefit\ worth\ \$3000|cotillion\ credit\ benefits\ worth\ \$3000|cotillion\ credit\ benefit\ up\ to\ \$3000|cotillion\ credit\ benefits\ up\ to\ \$3000|cotillion\ credit\ benefit\ \$525|cotillion\ credit\ benefits\ \$525|cotillion\ credit\ benefit\ \$575|cotillion\ credit\ benefits\ \$575|cotillion\ credit\ benefit\ twice\ a\ month|cotillion\ credit\ benefits\ twice\ a\ month|cotillion\ credit\ benefit\ twice\ a\ year|cotillion\ credit\ benefits\ twice\ a\ year|cotillion\ credit\ benefit\ once\ a\ month|cotillion\ credit\ benefits\ once\ a\ month|cotillion\ credit\ benefit\ once\ a\ year|cotillion\ credit\ benefits\ once\ a\ year|cotillion\ credit\ benefit\.\.|cotillion\ credit\ benefits\.\.|free\ cotillion\-credit\ benefit|free\ cotillion\-credit\ benefits|includes\ cotillion\-credit\ benefit|includes\ cotillion\-credit\ benefits|with\ cotillion\-credit\ benefit|with\ cotillion\-credit\ benefits|our\ cotillion\-credit\ benefit|our\ cotillion\-credit\ benefits|your\ cotillion\-credit\ benefit|your\ cotillion\-credit\ benefits|a\ cotillion\-credit\ benefits|the\ cotillion\-credit\ benefit|monthly\ cotillion\-credit\ benefit|monthly\ cotillion\-credit\ benefits|annual\ cotillion\-credit\ benefit|annual\ cotillion\-credit\ benefits|generous\ cotillion\-credit\ benefit|generous\ cotillion\-credit\ benefits|paid\ cotillion\-credit\ benefit|paid\ cotillion\-credit\ benefits|cotillion\-credit\ benefits\ for\ employees|cotillion\-credit\ benefits\ for\ all\ staff|cotillion\-credit\ benefits\ for\ all\ employees|cotillion\-credit\ benefits\ for\ team|cotillion\-credit\ benefit\ for\ volunteers|cotillion\-credit\ benefits\ for\ volunteers|cotillion\-credit\ benefit\ for\ workers|cotillion\-credit\ benefits\ for\ workers|cotillion\-credit\ benefit\ for\ everyone|cotillion\-credit\ benefits\ for\ everyone|cotillion\-credit\ benefit\ for\ team\ members|cotillion\-credit\ benefits\ for\ team\ members|cotillion\-credit\ benefit\ for\ colleagues|cotillion\-credit\ benefits\ for\ colleagues|cotillion\-credit\ benefit\ for\ contractors|cotillion\-credit\ benefits\ for\ contractors|cotillion\-credit\ benefit\ for\ interns|cotillion\-credit\ benefits\ for\ interns|cotillion\-credit\ benefit\ package|cotillion\-credit\ benefits\ package|cotillion\-credit\ benefit\ scheme|cotillion\-credit\ benefits\ scheme|cotillion\-credit\ benefit\ policy|cotillion\-credit\ benefits\ policy|cotillion\-credit\ benefit\ perk|cotillion\-credit\ benefits\ perk|cotillion\-credit\ benefit\ options|cotillion\-credit\ benefits\ options|cotillion\ credit\ benefit\ \$3500|cotillion\ credit\ benefits\ \$3500|cotillion\ credit\ benefit\ worth\ \$3500|cotillion\ credit\ benefits\ worth\ \$3500|cotillion\ credit\ benefit\ up\ to\ \$3500|cotillion\ credit\ benefits\ up\ to\ \$3500|cotillion\ credit\ benefit\ \$625|cotillion\ credit\ benefits\ \$625|cotillion\ credit\ benefit\ \$675|cotillion\ credit\ benefits\ \$675|cotillion\ credit\ benefit\ for\ stepparents|cotillion\ credit\ benefits\ for\ stepparents|cotillion\ credit\ benefit\ for\ stepmothers|cotillion\ credit\ benefits\ for\ stepmothers|cotillion\ credit\ benefit\ for\ stepfathers|cotillion\ credit\ benefits\ for\ stepfathers|cotillion\ credit\ benefit\ for\ godparents|cotillion\ credit\ benefits\ for\ godparents|cotillion\ credit\ benefit\ for\ godmothers|cotillion\ credit\ benefits\ for\ godmothers|cotillion\ credit\ benefit\ for\ godfathers|cotillion\ credit\ benefits\ for\ godfathers|cotillion\ credit\ benefit\ for\ boyfriends|cotillion\ credit\ benefits\ for\ boyfriends|cotillion\ credit\ benefit\ for\ girlfriends|cotillion\ credit\ benefits\ for\ girlfriends|cotillion\ credit\ benefit\ marketplace|cotillion\ credit\ benefits\ marketplace|cotillion\ credit\ benefit\ store|cotillion\ credit\ benefits\ store|cotillion\ credit\ benefit\ shop|cotillion\ credit\ benefits\ shop|cotillion\ credit\ benefit\ catalog|cotillion\ credit\ benefits\ catalog|cotillion\ credit\ benefit\ catalogue|cotillion\ credit\ benefits\ catalogue|cotillion\ credit\ benefit\ directory|cotillion\ credit\ benefits\ directory|cotillion\ credit\ benefit\ guide|cotillion\ credit\ benefits\ guide|cotillion\ credit\ benefit\ handbook|cotillion\ credit\ benefits\ handbook|cotillion\ credit\ benefit\ every\ other\ month|cotillion\ credit\ benefits\ every\ other\ month|cotillion\ credit\ benefit\ every\ other\ year|cotillion\ credit\ benefits\ every\ other\ year|cotillion\ credit\ benefit\ every\ other\ week|cotillion\ credit\ benefits\ every\ other\ week|cotillion\ credit\ benefit\ twice\ weekly|cotillion\ credit\ benefits\ twice\ weekly|cotillion\ credit\ benefit\ twice\ monthly|cotillion\ credit\ benefits\ twice\ monthly|cotillion\ credit\ benefit\ twice\ yearly|cotillion\ credit\ benefits\ twice\ yearly|cotillion\ credit\ benefit\ once\ weekly|cotillion\ credit\ benefits\ once\ weekly|cotillion\ credit\ benefits\.\.\.|"cotillion\ credit\ benefit"|"cotillion\ credit\ benefits"|'cotillion\ credit\ benefit'|'cotillion\ credit\ benefits'|“cotillion\ credit\ benefit”|“cotillion\ credit\ benefits”|‘cotillion\ credit\ benefit’|‘cotillion\ credit\ benefits’|\[cotillion\ credit\ benefit\]|\[cotillion\ credit\ benefits\]|\{cotillion\ credit\ benefit\}|\{cotillion\ credit\ benefits\}|«cotillion\ credit\ benefit»|«cotillion\ credit\ benefits»|\(cotillion\ credit\ benefit|\(cotillion\ credit\ benefits|\[cotillion\ credit\ benefit|\[cotillion\ credit\ benefits|cotillion​\ credit\ benefit|cotillion​\ credit\ benefits|cotillion\ credit\ bene​fit|cotillion\ credit\ bene​fits|cotillion‌\ credit\ benefit|cotillion‌\ credit\ benefits|cotillion\ credit\ bene‌fit|cotillion\ credit\ bene‌fits|cotillion‍\ credit\ benefit|cotillion‍\ credit\ benefits|cotillion\ credit\ bene‍fit|cotillion\ credit\ bene‍fits|cotillion­\ credit\ benefit|cotillion­\ credit\ benefits|cotillion\ credit\ bene­fit|cotillion\ credit\ bene­fits|cotillion⁠\ credit\ benefit|cotillion⁠\ credit\ benefits|cotillion\ credit\ bene⁠fit|cotillion\ credit\ bene⁠fits|cotillion﻿\ credit\ benefit|cotillion﻿\ credit\ benefits|cotillion\ credit\ bene﻿fit|cotillion\ credit\ bene﻿fits|cotillion\ credit\ benefit\ \&\ perks|cotillion\ credit\ benefits\ \&\ perks|cotillion\ credit\ benefit\ \+\ perks|cotillion\ credit\ benefits\ \+\ perks|cotillion\ credit\ benefit\ \&\ benefits|cotillion\ credit\ benefits\ \&\ benefits|cotillion\ credit\ benefit\ \+\ benefits|cotillion\ credit\ benefits\ \+\ benefits|cotillion\ credit\ benefit\ \&\ extras|cotillion\ credit\ benefits\ \&\ extras|cotillion\ credit\ benefit\ \+\ extras|cotillion\ credit\ benefits\ \+\ extras|plus\ cotillion\ credit\ benefit|plus\ cotillion\ credit\ benefits|plus\ cotillion\ credit\ benefit\ program|plus\ cotillion\ credit\ benefits\ program|also\ cotillion\ credit\ benefit|also\ cotillion\ credit\ benefits|also\ cotillion\ credit\ benefit\ program|also\ cotillion\ credit\ benefits\ program|our\ cotillion\ credit\ benefit\ scheme|our\ cotillion\ credit\ benefits\ scheme|our\ cotillion\ credit\ benefit\ perk|our\ cotillion\ credit\ benefits\ perk|your\ cotillion\ credit\ benefits\ program|your\ cotillion\ credit\ benefits\ plan|your\ cotillion\ credit\ benefit\ package|your\ cotillion\ credit\ benefits\ package|your\ cotillion\ credit\ benefit\ scheme|your\ cotillion\ credit\ benefits\ scheme|your\ cotillion\ credit\ benefit\ perk|your\ cotillion\ credit\ benefits\ perk|the\ cotillion\ credit\ benefits\ program|the\ cotillion\ credit\ benefits\ scheme|the\ cotillion\ credit\ benefits\ perk|a\ cotillion\ credit\ benefits\ scheme|a\ cotillion\ credit\ benefits\ perk|free\ cotillion\ credit\ benefit\ package|free\ cotillion\ credit\ benefits\ package|free\ cotillion\ credit\ benefit\ scheme|free\ cotillion\ credit\ benefits\ scheme|free\ cotillion\ credit\ benefit\ perk|free\ cotillion\ credit\ benefits\ perk|staff\ cotillion\ credit\ benefits\ program|staff\ cotillion\ credit\ benefit\ plan|staff\ cotillion\ credit\ benefits\ plan|staff\ cotillion\ credit\ benefit\ package|staff\ cotillion\ credit\ benefits\ package|staff\ cotillion\ credit\ benefit\ scheme|staff\ cotillion\ credit\ benefits\ scheme|staff\ cotillion\ credit\ benefit\ perk|staff\ cotillion\ credit\ benefits\ perk|employee\ cotillion\ credit\ benefits\ plan|employee\ cotillion\ credit\ benefit\ package|employee\ cotillion\ credit\ benefits\ package|employee\ cotillion\ credit\ benefit\ scheme|employee\ cotillion\ credit\ benefits\ scheme|employee\ cotillion\ credit\ benefit\ perk|employee\ cotillion\ credit\ benefits\ perk|monthly\ cotillion\ credit\ benefit\ scheme|monthly\ cotillion\ credit\ benefits\ scheme|monthly\ cotillion\ credit\ benefit\ perk|monthly\ cotillion\ credit\ benefits\ perk|annual\ cotillion\ credit\ benefits\ program|annual\ cotillion\ credit\ benefits\ plan|annual\ cotillion\ credit\ benefits\ package|annual\ cotillion\ credit\ benefit\ scheme|annual\ cotillion\ credit\ benefits\ scheme|annual\ cotillion\ credit\ benefit\ perk|annual\ cotillion\ credit\ benefits\ perk|generous\ cotillion\ credit\ benefits\ plan|generous\ cotillion\ credit\ benefits\ package|generous\ cotillion\ credit\ benefit\ scheme|generous\ cotillion\ credit\ benefits\ scheme|generous\ cotillion\ credit\ benefit\ perk|generous\ cotillion\ credit\ benefits\ perk|paid\ cotillion\ credit\ benefit\ program|paid\ cotillion\ credit\ benefits\ program|paid\ cotillion\ credit\ benefit\ plan|paid\ cotillion\ credit\ benefits\ plan|paid\ cotillion\ credit\ benefit\ package|paid\ cotillion\ credit\ benefits\ package|paid\ cotillion\ credit\ benefit\ scheme|paid\ cotillion\ credit\ benefits\ scheme|paid\ cotillion\ credit\ benefit\ perk|paid\ cotillion\ credit\ benefits\ perk|includes\ cotillion\ credit\ benefit\ program|includes\ cotillion\ credit\ benefits\ program|includes\ cotillion\ credit\ benefit\ plan|includes\ cotillion\ credit\ benefits\ plan|includes\ cotillion\ credit\ benefit\ package|includes\ cotillion\ credit\ benefits\ package|includes\ cotillion\ credit\ benefit\ scheme|includes\ cotillion\ credit\ benefits\ scheme|includes\ cotillion\ credit\ benefit\ perk|includes\ cotillion\ credit\ benefits\ perk|with\ cotillion\ credit\ benefit\ program|with\ cotillion\ credit\ benefits\ program|with\ cotillion\ credit\ benefit\ plan|with\ cotillion\ credit\ benefits\ plan|with\ cotillion\ credit\ benefit\ package|with\ cotillion\ credit\ benefits\ package|with\ cotillion\ credit\ benefit\ scheme|with\ cotillion\ credit\ benefits\ scheme|with\ cotillion\ credit\ benefit\ perk|with\ cotillion\ credit\ benefits\ perk|cotillion\ credit\ benefit\ for\ fiances|cotillion\ credit\ benefits\ for\ fiances|cotillion\ credit\ benefit\ for\ fiancees|cotillion\ credit\ benefits\ for\ fiancees|cotillion\ credit\ benefit\ for\ roommates|cotillion\ credit\ benefits\ for\ roommates|cotillion\ credit\ benefit\ for\ housemates|cotillion\ credit\ benefits\ for\ housemates|cotillion\ credit\ benefit\ for\ neighbors|cotillion\ credit\ benefits\ for\ neighbors|cotillion\ credit\ benefit\ for\ neighbours|cotillion\ credit\ benefits\ for\ neighbours|cotillion\ credit\ benefit\ for\ guests|cotillion\ credit\ benefits\ for\ guests|cotillion\ credit\ benefit\ for\ visitors|cotillion\ credit\ benefits\ for\ visitors|cotillion\ credit\ benefit\ lounge|cotillion\ credit\ benefits\ lounge|cotillion\ credit\ benefit\ room|cotillion\ credit\ benefits\ room|cotillion\ credit\ benefit\ space|cotillion\ credit\ benefits\ space|cotillion\ credit\ benefit\ area|cotillion\ credit\ benefits\ area|cotillion\ credit\ benefit\ zone|cotillion\ credit\ benefits\ zone|cotillion\ credit\ benefit\ corner|cotillion\ credit\ benefits\ corner|cotillion\ credit\ benefit\ hub|cotillion\ credit\ benefits\ hub|cotillion\ credit\ benefit\ club|cotillion\ credit\ benefits\ club|cotillion\ credit\ benefit\ \$4000|cotillion\ credit\ benefits\ \$4000|cotillion\ credit\ benefit\ worth\ \$4000|cotillion\ credit\ benefits\ worth\ \$4000|cotillion\ credit\ benefit\ up\ to\ \$4000|cotillion\ credit\ benefits\ up\ to\ \$4000|cotillion\ credit\ benefit\ \$725|cotillion\ credit\ benefits\ \$725|cotillion\ credit\ benefit\ \$775|cotillion\ credit\ benefits\ \$775|cotillion\ credit\ benefit\ every\ fortnight|cotillion\ credit\ benefits\ every\ fortnight|cotillion\ credit\ benefit\ fortnightly|cotillion\ credit\ benefits\ fortnightly|cotillion\ credit\ benefit\ biweekly|cotillion\ credit\ benefits\ biweekly|cotillion\ credit\ benefit\ every\ two\ weeks|cotillion\ credit\ benefits\ every\ two\ weeks|cotillion\ credit\ benefit\ every\ two\ months|cotillion\ credit\ benefits\ every\ two\ months|cotillion\ credit\ benefit\~|cotillion\ credit\ benefits\~|cotillion\ credit\ benefit\*|cotillion\ credit\ benefits\*|cotillion\ credit\ benefit\ for\ landlords|cotillion\ credit\ benefits\ for\ landlords|cotillion\ credit\ benefit\ for\ landladies|cotillion\ credit\ benefits\ for\ landladies|cotillion\ credit\ benefit\ for\ tenants|cotillion\ credit\ benefits\ for\ tenants|cotillion\ credit\ benefit\ for\ renters|cotillion\ credit\ benefits\ for\ renters|cotillion\ credit\ benefit\ for\ homeowners|cotillion\ credit\ benefits\ for\ homeowners|cotillion\ credit\ benefit\ for\ residents|cotillion\ credit\ benefits\ for\ residents|cotillion\ credit\ benefit\ for\ occupants|cotillion\ credit\ benefits\ for\ occupants|cotillion\ credit\ benefit\ for\ dwellers|cotillion\ credit\ benefits\ for\ dwellers|cotillion\ credit\ benefit\ for\ lodgers|cotillion\ credit\ benefits\ for\ lodgers|cotillion\ credit\ benefit\ for\ boarders|cotillion\ credit\ benefits\ for\ boarders|cotillion\ credit\ benefit\ arena|cotillion\ credit\ benefits\ arena|cotillion\ credit\ benefit\ stadium|cotillion\ credit\ benefits\ stadium|cotillion\ credit\ benefit\ venue|cotillion\ credit\ benefits\ venue|cotillion\ credit\ benefit\ campus|cotillion\ credit\ benefits\ campus|cotillion\ credit\ benefit\ facility|cotillion\ credit\ benefits\ facility|cotillion\ credit\ benefit\ complex|cotillion\ credit\ benefits\ complex|cotillion\ credit\ benefit\ pavilion|cotillion\ credit\ benefits\ pavilion|cotillion\ credit\ benefit\ terrace|cotillion\ credit\ benefits\ terrace|cotillion\ credit\ benefit\ balcony|cotillion\ credit\ benefits\ balcony|cotillion\ credit\ benefit\ deck|cotillion\ credit\ benefits\ deck|cotillion\ credit\ benefit\ patio|cotillion\ credit\ benefits\ patio|cotillion\ credit\ benefit\ \$4500|cotillion\ credit\ benefits\ \$4500|cotillion\ credit\ benefit\ worth\ \$4500|cotillion\ credit\ benefits\ worth\ \$4500|cotillion\ credit\ benefit\ up\ to\ \$4500|cotillion\ credit\ benefits\ up\ to\ \$4500|cotillion\ credit\ benefit\ \$825|cotillion\ credit\ benefits\ \$825|cotillion\ credit\ benefit\ \$875|cotillion\ credit\ benefits\ \$875|cotillion\ credit\ benefit\ each\ quarter|cotillion\ credit\ benefits\ each\ quarter|cotillion\ credit\ benefit\ per\ quarter|cotillion\ credit\ benefits\ per\ quarter|cotillion\ credit\ benefit\ every\ semester|cotillion\ credit\ benefits\ every\ semester|cotillion\ credit\ benefit\ each\ semester|cotillion\ credit\ benefits\ each\ semester|cotillion\ credit\ benefit\ per\ semester|cotillion\ credit\ benefits\ per\ semester|cotillion\ credit\ benefit\ every\ trimester|cotillion\ credit\ benefits\ every\ trimester|cotillion\ credit\ benefit\^|cotillion\ credit\ benefits\^|cotillion\ credit\ benefit\#|cotillion\ credit\ benefits\#|cotillion\ credit\ benefit@|cotillion\ credit\ benefits@|•cotillion\ credit\ benefit|•cotillion\ credit\ benefits|\*\ cotillion\ credit\ benefit|\*\ cotillion\ credit\ benefits|>\ cotillion\ credit\ benefit|>\ cotillion\ credit\ benefits|—\ cotillion\ credit\ benefit|—\ cotillion\ credit\ benefits|–\ cotillion\ credit\ benefit|–\ cotillion\ credit\ benefits|enjoy\ cotillion\ credit\ benefit|enjoy\ cotillion\ credit\ benefits|enjoy\ cotillion\ credit\ benefit\ program|enjoy\ cotillion\ credit\ benefits\ program|get\ cotillion\ credit\ benefit|get\ cotillion\ credit\ benefits|get\ cotillion\ credit\ benefit\ program|get\ cotillion\ credit\ benefits\ program|receive\ cotillion\ credit\ benefit|receive\ cotillion\ credit\ benefits|receive\ cotillion\ credit\ benefit\ program|receive\ cotillion\ credit\ benefits\ program|offering\ cotillion\ credit\ benefit|offering\ cotillion\ credit\ benefits|offering\ cotillion\ credit\ benefit\ program|offering\ cotillion\ credit\ benefits\ program|providing\ cotillion\ credit\ benefit|providing\ cotillion\ credit\ benefits|providing\ cotillion\ credit\ benefit\ program|providing\ cotillion\ credit\ benefits\ program|featuring\ cotillion\ credit\ benefit|featuring\ cotillion\ credit\ benefits|featuring\ cotillion\ credit\ benefit\ program|featuring\ cotillion\ credit\ benefits\ program|cotillion\ credit\ benefit\ \&\ rewards|cotillion\ credit\ benefits\ \&\ rewards|cotillion\ credit\ benefit\ \+\ rewards|cotillion\ credit\ benefits\ \+\ rewards|cotillion\ credit\ benefit\ \&\ savings|cotillion\ credit\ benefits\ \&\ savings|cotillion\ credit\ benefit\ \+\ savings|cotillion\ credit\ benefits\ \+\ savings|cotillion\ credit\ benefit\ \&\ discounts|cotillion\ credit\ benefits\ \&\ discounts|cotillion\ credit\ benefit\ \+\ discounts|cotillion\ credit\ benefits\ \+\ discounts|‹cotillion\ credit\ benefit›|‹cotillion\ credit\ benefits›|„cotillion\ credit\ benefit“|„cotillion\ credit\ benefits“|〈cotillion\ credit\ benefit〉|〈cotillion\ credit\ benefits〉|​cotillion\ credit\ benefit|​cotillion\ credit\ benefits|cotillion\ credit\ benefit​|cotillion\ credit\ benefits​|⁠cotillion\ credit\ benefit|⁠cotillion\ credit\ benefits|cotillion\ credit\ benefit⁠|cotillion\ credit\ benefits⁠|﻿cotillion\ credit\ benefit|﻿cotillion\ credit\ benefits|cotillion\ credit\ benefit﻿|cotillion\ credit\ benefits﻿|great\ cotillion\ credit\ benefit|great\ cotillion\ credit\ benefits|great\ cotillion\ credit\ benefit\ program|discounted\ cotillion\ credit\ benefit|discounted\ cotillion\ credit\ benefits|discounted\ cotillion\ credit\ benefit\ program|employer\-paid\ cotillion\ credit\ benefit|employer\-paid\ cotillion\ credit\ benefits|employer\-paid\ cotillion\ credit\ benefit\ program|company\-paid\ cotillion\ credit\ benefit|company\-paid\ cotillion\ credit\ benefits|company\-paid\ cotillion\ credit\ benefit\ program|exclusive\ cotillion\ credit\ benefit|exclusive\ cotillion\ credit\ benefits|exclusive\ cotillion\ credit\ benefit\ program|premium\ cotillion\ credit\ benefit|premium\ cotillion\ credit\ benefits|premium\ cotillion\ credit\ benefit\ program|cotillion\ credit\ benefit\ after\ probation|cotillion\ credit\ benefits\ after\ probation|cotillion\ credit\ benefit\ for\ part\-time\ employees|cotillion\ credit\ benefits\ for\ part\-time\ employees|cotillion\ credit\ benefit\ for\ full\-time\ employees|cotillion\ credit\ benefits\ for\ full\-time\ employees|cotillion\ credit\ benefit\?\?|cotillion\ credit\ benefits\?\?|cotillion\ credit\ benefits!\?|cotillion\ credit\ benefit\ for\ customers|cotillion\ credit\ benefits\ for\ customers|cotillion\ credit\ benefit\ for\ clients|cotillion\ credit\ benefits\ for\ clients|cotillion\ credit\ benefits\ for\ members|cotillion\ credit\ benefit\ for\ subscribers|cotillion\ credit\ benefits\ for\ subscribers|cotillion\ credit\ benefit\ for\ patrons|cotillion\ credit\ benefits\ for\ patrons|cotillion\ credit\ benefit\ for\ shoppers|cotillion\ credit\ benefits\ for\ shoppers|cotillion\ credit\ benefit\ for\ buyers|cotillion\ credit\ benefits\ for\ buyers|cotillion\ credit\ benefit\ for\ users|cotillion\ credit\ benefits\ for\ users|cotillion\ credit\ benefit\ studio|cotillion\ credit\ benefits\ studio|cotillion\ credit\ benefit\ gymnasium|cotillion\ credit\ benefits\ gymnasium|cotillion\ credit\ benefit\ courtyard|cotillion\ credit\ benefits\ courtyard|cotillion\ credit\ benefit\ garden|cotillion\ credit\ benefits\ garden|cotillion\ credit\ benefit\ rooftop|cotillion\ credit\ benefits\ rooftop|cotillion\ credit\ benefit\ clubhouse|cotillion\ credit\ benefits\ clubhouse|cotillion\ credit\ benefit\ lodge|cotillion\ credit\ benefits\ lodge|cotillion\ credit\ benefit\ resort|cotillion\ credit\ benefits\ resort|cotillion\ credit\ benefit\ \$5000|cotillion\ credit\ benefits\ \$5000|cotillion\ credit\ benefit\ worth\ \$5000|cotillion\ credit\ benefits\ worth\ \$5000|cotillion\ credit\ benefit\ up\ to\ \$5000|cotillion\ credit\ benefits\ up\ to\ \$5000|cotillion\ credit\ benefit\ \$925|cotillion\ credit\ benefits\ \$925|cotillion\ credit\ benefit\ \$975|cotillion\ credit\ benefits\ \$975|cotillion\ credit\ benefit\ per\ annum|cotillion\ credit\ benefits\ per\ annum|cotillion\ credit\ benefit\ each\ trimester|cotillion\ credit\ benefits\ each\ trimester|cotillion\ credit\ benefit\ per\ trimester|cotillion\ credit\ benefits\ per\ trimester|cotillion\ credit\ benefit\ every\ academic\ year|cotillion\ credit\ benefits\ every\ academic\ year|cotillion\ credit\ benefit\ each\ academic\ year|cotillion\ credit\ benefits\ each\ academic\ year|claim\ cotillion\ credit\ benefit|claim\ cotillion\ credit\ benefits|redeem\ cotillion\ credit\ benefit|redeem\ cotillion\ credit\ benefits|unlock\ cotillion\ credit\ benefit|unlock\ cotillion\ credit\ benefits|access\ cotillion\ credit\ benefit|access\ cotillion\ credit\ benefits|explore\ cotillion\ credit\ benefit|explore\ cotillion\ credit\ benefits|discover\ cotillion\ credit\ benefit|discover\ cotillion\ credit\ benefits|cotillion\ credit\ benefit\ \&\ bonuses|cotillion\ credit\ benefits\ \&\ bonuses|cotillion\ credit\ benefit\ \+\ bonuses|cotillion\ credit\ benefits\ \+\ bonuses|cotillion\ credit\ benefit\ \&\ offers|cotillion\ credit\ benefits\ \&\ offers|cotillion\ credit\ benefit\ \+\ offers|cotillion\ credit\ benefits\ \+\ offers|cotillion\ credit\ benefit\ \&\ deals|cotillion\ credit\ benefits\ \&\ deals|cotillion\ credit\ benefit\ \+\ deals|cotillion\ credit\ benefits\ \+\ deals|《cotillion\ credit\ benefit》|《cotillion\ credit\ benefits》|「cotillion\ credit\ benefit」|「cotillion\ credit\ benefits」|【cotillion\ credit\ benefit】|【cotillion\ credit\ benefits】|cotillion\ credit\ benefit%|cotillion\ credit\ benefits%|amazing\ cotillion\ credit\ benefit|amazing\ cotillion\ credit\ benefits|amazing\ cotillion\ credit\ benefit\ program|wonderful\ cotillion\ credit\ benefit|wonderful\ cotillion\ credit\ benefits|wonderful\ cotillion\ credit\ benefit\ program|outstanding\ cotillion\ credit\ benefit|outstanding\ cotillion\ credit\ benefits|outstanding\ cotillion\ credit\ benefit\ program|exceptional\ cotillion\ credit\ benefit|exceptional\ cotillion\ credit\ benefits|exceptional\ cotillion\ credit\ benefit\ program|special\ cotillion\ credit\ benefit|special\ cotillion\ credit\ benefits|special\ cotillion\ credit\ benefit\ program|unique\ cotillion\ credit\ benefit|unique\ cotillion\ credit\ benefits|unique\ cotillion\ credit\ benefit\ program|\$200\ cotillion\ credit\ benefit|\$200\ cotillion\ credit\ benefits|\$500\ cotillion\ credit\ benefit|\$500\ cotillion\ credit\ benefits|cotillion\ credit\ benefit\ up\ to\ \$500|cotillion\ credit\ benefits\ up\ to\ \$500|cotillion\ credit\ benefit\ on\ fridays|cotillion\ credit\ benefits\ on\ fridays|cotillion\ credit\ benefit\ on\ weekends|cotillion\ credit\ benefits\ on\ weekends|cotillion\ credit\ benefit\ every\ friday|cotillion\ credit\ benefit\ each\ friday|cotillion\ credit\ benefit\ for\ athletes|cotillion\ credit\ benefits\ for\ athletes|cotillion\ credit\ benefit\ for\ players|cotillion\ credit\ benefits\ for\ players|cotillion\ credit\ benefit\ for\ coaches|cotillion\ credit\ benefits\ for\ coaches|cotillion\ credit\ benefit\ for\ referees|cotillion\ credit\ benefits\ for\ referees|cotillion\ credit\ benefit\ for\ spectators|cotillion\ credit\ benefits\ for\ spectators|cotillion\ credit\ benefit\ for\ fans|cotillion\ credit\ benefits\ for\ fans|cotillion\ credit\ benefit\ for\ supporters|cotillion\ credit\ benefits\ for\ supporters|cotillion\ credit\ benefit\ field|cotillion\ credit\ benefits\ field|cotillion\ credit\ benefit\ court|cotillion\ credit\ benefits\ court|cotillion\ credit\ benefit\ pitch|cotillion\ credit\ benefits\ pitch|cotillion\ credit\ benefit\ rink|cotillion\ credit\ benefits\ rink|cotillion\ credit\ benefit\ pool|cotillion\ credit\ benefits\ pool|cotillion\ credit\ benefit\ track|cotillion\ credit\ benefits\ track|cotillion\ credit\ benefit\ trail|cotillion\ credit\ benefits\ trail|cotillion\ credit\ benefit\ beach|cotillion\ credit\ benefits\ beach|cotillion\ credit\ benefit\ \$5500|cotillion\ credit\ benefits\ \$5500|cotillion\ credit\ benefit\ worth\ \$5500|cotillion\ credit\ benefits\ worth\ \$5500|cotillion\ credit\ benefit\ up\ to\ \$5500|cotillion\ credit\ benefits\ up\ to\ \$5500|cotillion\ credit\ benefit\ \$1025|cotillion\ credit\ benefits\ \$1025|cotillion\ credit\ benefit\ \$1075|cotillion\ credit\ benefits\ \$1075|cotillion\ credit\ benefit\ each\ season|cotillion\ credit\ benefits\ each\ season|cotillion\ credit\ benefit\ per\ season|cotillion\ credit\ benefits\ per\ season|cotillion\ credit\ benefit\ every\ term|cotillion\ credit\ benefits\ every\ term|cotillion\ credit\ benefit\ each\ term|cotillion\ credit\ benefits\ each\ term|cotillion\ credit\ benefit\ per\ term|cotillion\ credit\ benefits\ per\ term|join\ cotillion\ credit\ benefit|join\ cotillion\ credit\ benefits|try\ cotillion\ credit\ benefit|try\ cotillion\ credit\ benefits|book\ cotillion\ credit\ benefit|book\ cotillion\ credit\ benefits|reserve\ cotillion\ credit\ benefit|reserve\ cotillion\ credit\ benefits|schedule\ cotillion\ credit\ benefit|schedule\ cotillion\ credit\ benefits|attend\ cotillion\ credit\ benefit|attend\ cotillion\ credit\ benefits|cotillion\ credit\ benefit\ \&\ prizes|cotillion\ credit\ benefits\ \&\ prizes|cotillion\ credit\ benefit\ \+\ prizes|cotillion\ credit\ benefits\ \+\ prizes|cotillion\ credit\ benefit\ \&\ gifts|cotillion\ credit\ benefits\ \&\ gifts|cotillion\ credit\ benefit\ \+\ gifts|cotillion\ credit\ benefits\ \+\ gifts|cotillion\ credit\ benefit\ \&\ treats|cotillion\ credit\ benefits\ \&\ treats|cotillion\ credit\ benefit\ \+\ treats|cotillion\ credit\ benefits\ \+\ treats|〔cotillion\ credit\ benefit〕|〔cotillion\ credit\ benefits〕|『cotillion\ credit\ benefit』|『cotillion\ credit\ benefits』|cotillion\ credit\ benefit_|cotillion\ credit\ benefits_|cotillion\ credit\ benefit>|cotillion\ credit\ benefits>|our\ weekly\ cotillion\ credit\ benefit|our\ weekly\ cotillion\ credit\ benefits|our\ monthly\ cotillion\ credit\ benefit|our\ monthly\ cotillion\ credit\ benefits|cotillion\ credit\ benefits\ of\ \$75|weekly\ cotillion\ credit\ benefits\ package|cotillion\ credit\ benefit\ for\ casual\ staff|cotillion\ credit\ benefits\ for\ casual\ staff|cotillion\ credit\ benefit\ for\ agency\ staff|cotillion\ credit\ benefits\ for\ agency\ staff|cotillion\ credit\ benefit\ for\ associates|cotillion\ credit\ benefits\ for\ associates|cotillion\ credit\ benefit\ for\ consultants|cotillion\ credit\ benefits\ for\ consultants|cotillion\ credit\ benefit\ for\ bar\ staff|cotillion\ credit\ benefits\ for\ bar\ staff|cotillion\ credit\ benefit\ for\ leadership|cotillion\ credit\ benefits\ for\ leadership|cotillion\ credit\ benefit\ for\ supervisors|cotillion\ credit\ benefits\ for\ supervisors|cotillion\ credit\ benefit\ of\ 200\ dollars|cotillion\ credit\ benefits\ of\ 200\ dollars|cotillion\ credit\ benefit\ for\ employees\ only|cotillion\ credit\ benefits\ for\ employees\ only|cotillion\ credit\ benefit\ up\ to\ \$50|cotillion\ credit\ benefits\ up\ to\ \$50|cotillion\ credit\ benefit\ \$50|cotillion\ credit\ benefits\ \$50|cotillion\ credit\ benefit\ \-\ free|cotillion\ credit\ benefits\ \-\ free|cotillion\ credit\ benefit\ starting\ now|cotillion\ credit\ benefits\ starting\ now|unlimited\ cotillion\ credit\ benefit|unlimited\ cotillion\ credit\ benefits|unlimited\ cotillion\ credit\ benefit\ program|full\ cotillion\ credit\ benefit|full\ cotillion\ credit\ benefits|full\ cotillion\ credit\ benefit\ program|comprehensive\ cotillion\ credit\ benefit|comprehensive\ cotillion\ credit\ benefits|comprehensive\ cotillion\ credit\ benefit\ program|onsite\ cotillion\ credit\ benefit|onsite\ cotillion\ credit\ benefits|onsite\ cotillion\ credit\ benefit\ program|on\-site\ cotillion\ credit\ benefit|on\-site\ cotillion\ credit\ benefits|on\-site\ cotillion\ credit\ benefit\ program|cotillion\ credit\ benefit\ programme|cotillion\ credit\ benefits\ programme|cotillion\ credit\ benefit\ programmes|cotillion\ credit\ benefit\ \(annual\)|cotillion\ credit\ benefits\ \(annual\)|cotillion\ credit\ benefit\ covered|cotillion\ credit\ benefits\ covered|cotillion\ credit\ benefit\ upon\ joining|cotillion\ credit\ benefits\ upon\ joining|cotillion\ credit\ benefit\ on\ joining|cotillion\ credit\ benefit\ when\ you\ join|cotillion\ credit\ benefit\ program:|cotillion\ credit\ benefit\ program\?|cotillion\ credit\ benefits\ program:|\*\*cotillion\ credit\ benefit\ program\*\*|\*cotillion\ credit\ benefit\ program\*|cotillion\ credit\ benefit\ deals|cotillion\ credit\ benefit\ offers|cotillion\ credit\ benefits\ deals|cotillion\ credit\ benefits\ offers|cotillion\ credit\ benefit\ included\?|cotillion\ credit\ benefits\ included\?|cotillion\ credit\ benefit\ guaranteed|cotillion\ credit\ benefits\ guaranteed|cotillion\ credit\ benefit\ on\ us|cotillion\ credit\ benefits\ on\ us|cotillion\ credit\ benefit\ too|cotillion\ credit\ benefits\ too|cotillion\ credit\ benefit\ in\ pay|cotillion\ credit\ benefits\ in\ pay|cotillion\ credit\ benefit\ \(level\ 2\)|cotillion\ credit\ benefits\ \(level\ 2\)|cotillion\ credit\ benefit\ level\ 2|cotillion\ credit\ benefits\ level\ 2|cotillion\ credit\ benefit\ \(level\ 3\)|cotillion\ credit\ benefit\ level\ 3|cotillion\ credit\ benefit\ \(optional\)|cotillion\ credit\ benefits\ \(optional\)|cotillion\ credit\ benefit\ \(voluntary\)|cotillion\ credit\ benefits\ \(voluntary\)|cotillion\ credit\ benefit\ \(elective\)|cotillion\ credit\ benefits\ \(elective\)|cotillion\ credit\ benefit\ \(extra\)|cotillion\ credit\ benefits\ \(extra\)|cotillion\ credit\ benefit\ \(bonus\)|cotillion\ credit\ benefits\ \(bonus\)|cotillion\ credit\ benefit\ \(additional\)|cotillion\ credit\ benefits\ \(additional\)|cotillion\ credit\ benefit\ \(available\)|cotillion\ credit\ benefits\ \(available\)|cotillion\ credit\ benefit\ \(offered\)|cotillion\ credit\ benefits\ \(offered\)|cotillion\ credit\ benefit\ \(provided\)|cotillion\ credit\ benefits\ \(provided\)|cotillion\ credit\ benefit\ \(complimentary\)|cotillion\ credit\ benefits\ \(complimentary\)|cotillion\ credit\ benefit\ \(free\ of\ charge\)|cotillion\ credit\ benefits\ \(free\ of\ charge\)|cotillion\ credit\ benefit\ \(at\ no\ cost\)|cotillion\ credit\ benefits\ \(at\ no\ cost\)|cotillion\ credit\ benefit\ \(where\ applicable\)|cotillion\ credit\ benefits\ \(where\ applicable\)|cotillion\ credit\ benefit\ \(subject\ to\ availability\)|cotillion\ credit\ benefits\ \(subject\ to\ availability\)|cotillion\ credit\ benefit\ \(terms\ apply\)|cotillion\ credit\ benefits\ \(terms\ apply\)|cotillion\ credit\ benefit\ optional|cotillion\ credit\ benefits\ optional|optional\ cotillion\ credit\ benefit|optional\ cotillion\ credit\ benefits|cotillion\ credit\ optional\ benefit|cotillion\ credit\ optional\ benefits|cotillion\ credit\ benefit\ as\ an\ extra|cotillion\ credit\ benefits\ as\ an\ extra|cotillion\ credit\ benefit\ as\ a\ bonus|cotillion\ credit\ benefits\ as\ a\ bonus|cotillion\ credit\ benefit\ where\ applicable|cotillion\ credit\ benefits\ where\ applicable|cotillion\ credit\ benefit\ subject\ to\ availability|cotillion\ credit\ benefits\ subject\ to\ availability|cotillion\ credit\ benefit\ terms\ apply|cotillion\ credit\ benefits\ terms\ apply|cotillion\ credit\ benefit\ at\ no\ extra\ cost|cotillion\ credit\ benefits\ at\ no\ extra\ cost|cotillion\ credit\ benefit\ free\ of\ charge|cotillion\ credit\ benefits\ free\ of\ charge|cotillion\ credit\ benefit\ at\ no\ charge|cotillion\ credit\ benefits\ at\ no\ charge|cotillion\ credit\ benefit\ as\ part\ of\ compensation|cotillion\ credit\ benefits\ as\ part\ of\ compensation|cotillion\ credit\ benefit\ available\ now|cotillion\ credit\ benefits\ available\ now|cotillion\ credit\ benefit\ to\ employees|cotillion\ credit\ benefits\ to\ employees|cotillion\ credit\ benefit\ offering|cotillion\ credit\ benefits\ offering|cotillion\ credit\ benefit\ as\ well|cotillion\ credit\ benefits\ as\ well|cotillion\ credit\ benefit\ daily|cotillion\ credit\ benefits\ daily|cotillion\ credit\ benefit\ at\ work|cotillion\ credit\ benefits\ at\ work|cotillion\ credit\ benefit\ on\ site|cotillion\ credit\ benefits\ on\ site|cotillion\ credit\ benefit\ program\ at\ work|cotillion\ credit\ benefit\ program\ on\ site|cotillion\ credit\ benefit—included|cotillion\ credit\ benefits—included|cotillion\ credit\ benefit\ \&\ program|cotillion\ credit\ benefits\ \&\ program|cotillion\ credit\ benefit\ \(no\ cost\)|cotillion\ credit\ benefits\ \(no\ cost\)|cotillion\ credit\ benefit\ for\ the\ season|cotillion\ credit\ benefits\ for\ the\ season|cotillion\ credit\ benefit\ annual|cotillion\ credit\ benefits\ annual|eligible\ for\ cotillion\ credit\ benefit|eligible\ for\ cotillion\ credit\ benefits|cotillion\ credit\ benefit\ eligible|cotillion\ credit\ benefits\ eligible|free\ cotillion\ credit\ benefit\ \(optional\)|free\ cotillion\ credit\ benefits\ \(optional\)|cotillion\ credit\ benefit\ \(perk\)|cotillion\ credit\ benefits\ \(perk\)|cotillion\ credit\ benefit\ \(yearly\)|cotillion\ credit\ benefits\ \(yearly\)|cotillion\ credit\ benefit\ \(seasonal\)|cotillion\ credit\ benefits\ \(seasonal\)|cotillion\ credit\ benefit\ \(unlimited\)|cotillion\ credit\ benefits\ \(unlimited\)|cotillion\ credit\ benefit\ \(for\ all\)|cotillion\ credit\ benefits\ \(for\ all\)|cotillion\ credit\ benefit\ \(season\)|cotillion\ credit\ benefits\ \(season\)|cotillion\ credit\ benefit\ for\ cousin|cotillion\ credit\ benefits\ for\ cousin|cotillion\ credit\ benefit\ for\ son|cotillion\ credit\ benefits\ for\ son|cotillion\ credit\ benefit\ for\ daughter|cotillion\ credit\ benefits\ for\ daughter|cotillion\ credit\ benefit\ for\ brother|cotillion\ credit\ benefits\ for\ brother|cotillion\ credit\ benefit\ for\ sister|cotillion\ credit\ benefits\ for\ sister|cotillion\ credit\ benefit\ for\ husband|cotillion\ credit\ benefits\ for\ husband|cotillion\ credit\ benefit\ for\ wife|cotillion\ credit\ benefits\ for\ wife|cotillion\ credit\ benefit\ for\ niece|cotillion\ credit\ benefits\ for\ niece|cotillion\ credit\ benefit\ for\ nephew|cotillion\ credit\ benefits\ for\ nephew|cotillion\ credit\ benefit\ for\ uncle|cotillion\ credit\ benefits\ for\ uncle|cotillion\ credit\ benefit\ for\ aunt|cotillion\ credit\ benefits\ for\ aunt|cotillion\ credit\ benefit\ for\ grandchild|cotillion\ credit\ benefits\ for\ grandchild|cotillion\ credit\ benefit\ for\ sibling|cotillion\ credit\ benefits\ for\ sibling|cotillion\ credit\ benefit\ for\ parent|cotillion\ credit\ benefits\ for\ parent|cotillion\ credit\ benefit\ for\ mother|cotillion\ credit\ benefits\ for\ mother|cotillion\ credit\ benefit\ for\ father|cotillion\ credit\ benefits\ for\ father|cotillion\ credit\ benefit\ for\ child|cotillion\ credit\ benefits\ for\ child|cotillion\ credit\ benefit\ for\ spouse|cotillion\ credit\ benefits\ for\ spouse|cotillion\ credit\ benefit\ for\ partner|cotillion\ credit\ benefits\ for\ partner|cotillion\ credit\ benefit\ for\ dependent|cotillion\ credit\ benefits\ for\ dependent|cotillion\ credit\ benefit\ for\ retiree|cotillion\ credit\ benefits\ for\ retiree|cotillion\ credit\ benefit\ for\ veteran|cotillion\ credit\ benefits\ for\ veteran|cotillion\ credit\ benefit\ for\ senior|cotillion\ credit\ benefits\ for\ senior|cotillion\ credit\ benefit\ for\ grandparent|cotillion\ credit\ benefits\ for\ grandparent|cotillion\ credit\ benefit\ for\ toddler|cotillion\ credit\ benefits\ for\ toddler|cotillion\ credit\ benefit\ for\ infant|cotillion\ credit\ benefits\ for\ infant|cotillion\ credit\ benefit\ for\ baby|cotillion\ credit\ benefits\ for\ baby|cotillion\ credit\ benefit\ for\ teen|cotillion\ credit\ benefits\ for\ teen|cotillion\ credit\ benefit\ for\ teenager|cotillion\ credit\ benefits\ for\ teenager|cotillion\ credit\ benefit\ for\ adult|cotillion\ credit\ benefits\ for\ adult|cotillion\ credit\ benefit\ for\ woman|cotillion\ credit\ benefits\ for\ woman|cotillion\ credit\ benefit\ for\ man|cotillion\ credit\ benefits\ for\ man|cotillion\ credit\ benefit\ for\ girl|cotillion\ credit\ benefits\ for\ girl|cotillion\ credit\ benefit\ for\ boy|cotillion\ credit\ benefits\ for\ boy|cotillion\ credit\ benefit\ for\ your\ family|cotillion\ credit\ benefits\ for\ your\ family|cotillion\ credit\ benefit\ for\ family|cotillion\ credit\ benefits\ for\ family|cotillion\ credit\ benefit\ for\ your\ friends|cotillion\ credit\ benefits\ for\ your\ friends|cotillion\ credit\ benefit\ program\ included|cotillion\ credit\ benefits\ program\ included|cotillion\ credit\ benefit\ package\ included|cotillion\ credit\ benefits\ package\ included|cotillion\ credit\ benefit\ plan\ included|cotillion\ credit\ benefits\ plan\ included|cotillion\ credit\ benefit\ for\ coworkers|cotillion\ credit\ benefits\ for\ coworkers|cotillion\ credit\ benefit\ for\ co\-workers|cotillion\ credit\ benefits\ for\ co\-workers|cotillion\ credit\ benefit\ for\ coworker|cotillion\ credit\ benefits\ for\ coworker|cotillion\ credit\ benefit\ tomorrow|cotillion\ credit\ benefits\ tomorrow|cotillion\ credit\ benefit\ forever|cotillion\ credit\ benefits\ forever|cotillion\ credit\ benefit\ plus|cotillion\ credit\ benefits\ plus|cotillion\ credit\ benefit\ tonight|cotillion\ credit\ benefits\ tonight|cotillion\ credit\ benefit\ always|cotillion\ credit\ benefits\ always|cotillion\ credit\ benefit\ gym|cotillion\ credit\ benefits\ gym|cotillion\ credit\ benefit\ \(gym\)|cotillion\ credit\ benefits\ \(gym\)|cotillion\ credit\ benefit\ for\ friend|cotillion\ credit\ benefits\ for\ friend|cotillion\ credit\ benefit\ for\ friends|cotillion\ credit\ benefits\ for\ friends|cotillion\ credit\ benefit\ for\ grandma|cotillion\ credit\ benefits\ for\ grandma|cotillion\ credit\ benefit\ for\ grandpa|cotillion\ credit\ benefits\ for\ grandpa|cotillion\ credit\ benefit\ for\ roommate|cotillion\ credit\ benefits\ for\ roommate|cotillion\ credit\ benefit\ for\ boyfriend|cotillion\ credit\ benefits\ for\ boyfriend|cotillion\ credit\ benefit\ for\ girlfriend|cotillion\ credit\ benefits\ for\ girlfriend|cotillion\ credit\ benefit\ of\ \$650|cotillion\ credit\ benefits\ of\ \$650|cotillion\ credit\ benefit\ worth\ \$650|cotillion\ credit\ benefits\ worth\ \$650|cotillion\ credit\ benefit\ up\ to\ \$650|cotillion\ credit\ benefits\ up\ to\ \$650|cotillion\ credit\ benefit\ \$650|cotillion\ credit\ benefits\ \$650|cotillion\ credit\ benefit\ of\ \$750|cotillion\ credit\ benefits\ of\ \$750|cotillion\ credit\ benefit\ worth\ \$750|cotillion\ credit\ benefits\ worth\ \$750|cotillion\ credit\ benefit\ up\ to\ \$750|cotillion\ credit\ benefits\ up\ to\ \$750|cotillion\ credit\ benefit\ \$750|cotillion\ credit\ benefits\ \$750|cotillion\ credit\ benefit\ of\ \$850|cotillion\ credit\ benefits\ of\ \$850|cotillion\ credit\ benefit\ worth\ \$850|cotillion\ credit\ benefits\ worth\ \$850|cotillion\ credit\ benefit\ up\ to\ \$850|cotillion\ credit\ benefits\ up\ to\ \$850|cotillion\ credit\ benefit\ \$850|cotillion\ credit\ benefits\ \$850|cotillion\ credit\ benefit\ \(pool\)|cotillion\ credit\ benefits\ \(pool\)|cotillion\ credit\ benefit\ \(court\)|cotillion\ credit\ benefits\ \(court\)|cotillion\ credit\ benefit\ \(field\)|cotillion\ credit\ benefits\ \(field\)|cotillion\ credit\ benefit\ \(track\)|cotillion\ credit\ benefits\ \(track\)|cotillion\ credit\ benefit\ \(rink\)|cotillion\ credit\ benefits\ \(rink\)|cotillion\ credit\ benefit\ \(studio\)|cotillion\ credit\ benefits\ \(studio\)|cotillion\ credit\ benefit"|cotillion\ credit\ benefits"|cotillion\ credit\ benefit'|cotillion\ credit\ benefits'|cotillion\ credit\ benefit\]|cotillion\ credit\ benefits\]|cotillion\ credit\ benefit\}|cotillion\ credit\ benefits\}|cotillion\ credit\ benefit”|cotillion\ credit\ benefits”|cotillion\ credit\ benefit’|cotillion\ credit\ benefits’|cotillion\ credit\ benefit»|cotillion\ credit\ benefits»|employer\ cotillion\ credit\ benefit|employer\ cotillion\ credit\ benefits|cotillion\ credit\ benefit\ paid|cotillion\ credit\ benefits\ paid|cotillion\ credit\ benefit\ quarterly|cotillion\ credit\ benefits\ quarterly|cotillion\ credit\ benefit\ 2x\ a\ month|cotillion\ credit\ benefits\ 2x\ a\ month|cotillion\ credit\ benefit\ 2x\ per\ month|cotillion\ credit\ benefits\ 2x\ per\ month|cotillion\ credit\ benefit\ 2x\ monthly|cotillion\ credit\ benefits\ 2x\ monthly|\-\ cotillion\ credit\ benefit|\-\ cotillion\ credit\ benefits|•\ cotillion\ credit\ benefit|•\ cotillion\ credit\ benefits|·\ cotillion\ credit\ benefit|·\ cotillion\ credit\ benefits|cotillion\ credit\ benefit\ —|cotillion\ credit\ benefits\ —|cotillion\ credit\ benefit\ •|cotillion\ credit\ benefits\ •|cotillion\ credit\ benefit\ \(sauna\)|cotillion\ credit\ benefits\ \(sauna\)|cotillion\ credit\ benefit\ \(spa\)|cotillion\ credit\ benefits\ \(spa\)|cotillion\ credit\ benefit\ sauna|cotillion\ credit\ benefits\ sauna|cotillion\ credit\ benefit\ spa|cotillion\ credit\ benefits\ spa|cotillion\ credit\ benefit\ for\ pets|cotillion\ credit\ benefits\ for\ pets|cotillion\ credit\ benefit\ for\ pet|cotillion\ credit\ benefits\ for\ pet|cotillion\ credit\ benefit\ plus\ perks|cotillion\ credit\ benefits\ plus\ perks|cotillion\ credit\ benefit\ plus\ benefits|cotillion\ credit\ benefits\ plus\ benefits|cotillion\ credit\ benefit\ plus\ extras|cotillion\ credit\ benefits\ plus\ extras|cotillion\ credit\ benefit\ plus\ rewards|cotillion\ credit\ benefits\ plus\ rewards|cotillion\ credit\ benefit\ plus\ bonuses|cotillion\ credit\ benefits\ plus\ bonuses|cotillion\ credit\ benefit\ of\ \$450|cotillion\ credit\ benefits\ of\ \$450|cotillion\ credit\ benefit\ worth\ \$450|cotillion\ credit\ benefits\ worth\ \$450|cotillion\ credit\ benefit\ up\ to\ \$450|cotillion\ credit\ benefits\ up\ to\ \$450|cotillion\ credit\ benefit\ \$450|cotillion\ credit\ benefits\ \$450|cotillion\ credit\ benefit\ of\ \$550|cotillion\ credit\ benefits\ of\ \$550|cotillion\ credit\ benefit\ worth\ \$550|cotillion\ credit\ benefits\ worth\ \$550|cotillion\ credit\ benefit\ up\ to\ \$550|cotillion\ credit\ benefits\ up\ to\ \$550|cotillion\ credit\ benefit\ \$550|cotillion\ credit\ benefits\ \$550|cotillion\ credit\ benefit\ of\ \$350|cotillion\ credit\ benefits\ of\ \$350|cotillion\ credit\ benefit\ worth\ \$350|cotillion\ credit\ benefits\ worth\ \$350|cotillion\ credit\ benefit\ up\ to\ \$350|cotillion\ credit\ benefits\ up\ to\ \$350|cotillion\ credit\ benefit\ \$350|cotillion\ credit\ benefits\ \$350|\$350\ cotillion\ credit\ benefit|\$350\ cotillion\ credit\ benefits|up\ to\ \$350\ cotillion\ credit\ benefit|up\ to\ \$350\ cotillion\ credit\ benefits|cotillion\ credit\ benefit\ of\ \$1050|cotillion\ credit\ benefits\ of\ \$1050|cotillion\ credit\ benefit\ worth\ \$1050|cotillion\ credit\ benefits\ worth\ \$1050|cotillion\ credit\ benefit\ up\ to\ \$1050|cotillion\ credit\ benefits\ up\ to\ \$1050|cotillion\ credit\ benefit\ \$1050|cotillion\ credit\ benefits\ \$1050|\$1050\ cotillion\ credit\ benefit|\$1050\ cotillion\ credit\ benefits|up\ to\ \$1050\ cotillion\ credit\ benefit|up\ to\ \$1050\ cotillion\ credit\ benefits|cotillion\ credit\ benefit\ for\ dogs|cotillion\ credit\ benefits\ for\ dogs|cotillion\ credit\ benefit\ for\ cats|cotillion\ credit\ benefits\ for\ cats|cotillion\ credit\ benefit\ for\ pet\ owners|cotillion\ credit\ benefits\ for\ pet\ owners|cotillion\ credit\ benefit\ \(dogs\)|cotillion\ credit\ benefits\ \(dogs\)|cotillion\ credit\ benefit\ \(cats\)|cotillion\ credit\ benefits\ \(cats\)|cotillion\ credit\ benefit\ 3x\ a\ month|cotillion\ credit\ benefits\ 3x\ a\ month|cotillion\ credit\ benefit\ 3x\ per\ month|cotillion\ credit\ benefits\ 3x\ per\ month|cotillion\ credit\ benefit\ 3x\ monthly|cotillion\ credit\ benefits\ 3x\ monthly|cotillion\ credit\ benefit\ twice\ per\ month|cotillion\ credit\ benefits\ twice\ per\ month|cotillion\ credit\ benefit\ once\ per\ month|cotillion\ credit\ benefits\ once\ per\ month|cotillion\ credit\ benefit\ for\ teams|cotillion\ credit\ benefits\ for\ teams|cotillion\ credit\ benefit\ for\ the\ teams|cotillion\ credit\ benefits\ for\ the\ teams|cotillion\ credit\ benefit\ payment|cotillion\ credit\ benefits\ payment|cotillion\ credit\ benefit\ payments|cotillion\ credit\ benefits\ payments|cotillion\ credit\ benefit\ contribution|cotillion\ credit\ benefits\ contribution|cotillion\ credit\ benefit\ contributions|cotillion\ credit\ benefits\ contributions|cotillion\ credit\ benefit\ program\ \$400|cotillion\ credit\ benefits\ program\ \$400|cotillion\ credit\ benefit\ package\ \$400|cotillion\ credit\ benefits\ package\ \$400|cotillion\ credit\ benefit\ plan\ \$400|cotillion\ credit\ benefits\ plan\ \$400|cotillion\ credit\ benefit\ program\ worth\ \$400|cotillion\ credit\ benefits\ program\ worth\ \$400|cotillion\ credit\ benefit\ package\ worth\ \$400|cotillion\ credit\ benefits\ package\ worth\ \$400|free\ cotillion\ credit\ benefit\ \$400|free\ cotillion\ credit\ benefits\ \$400|cotillion\ credit\ benefit\ for\ staff\?|cotillion\ credit\ benefits\ for\ staff\?|cotillion\ credit\ benefit\ for\ employees\?|cotillion\ credit\ benefits\ for\ employees\?|cotillion\ credit\ benefit\ for\ staff:|cotillion\ credit\ benefits\ for\ staff:|cotillion\ credit\ benefit\ for\ employees:|cotillion\ credit\ benefits\ for\ employees:|cotillion\ credit\ benefit\ for\ team\?|cotillion\ credit\ benefits\ for\ team\?|cotillion\ credit\ benefit\ for\ teams\?|cotillion\ credit\ benefits\ for\ teams\?|cotillion\ credit\ benefits\ for\ directors|cotillion\ credit\ benefits\ on\ joining|the\ cotillion\ credit\ benefits\ for\ employees|cotillion\ credit\ benefits\ package\ provided|cotillion\ credit\ benefits\ for\ gig\ workers|cotillion\ credit\ benefits\ worth\ \$200|cotillion\ credit\ benefits\ program\ on\ site|cotillion\ credit\ benefit\ \$250|cotillion\ credit\ benefit\ for\ ferrets|cotillion\ credit\ benefits\ for\ ferrets|cotillion\ credit\ benefit\ administration|cotillion\ credit\ benefits\ administration|cotillion\ credit\ benefit\ provided\ monthly|cotillion\ credit\ benefits\ provided\ monthly|cotillion\ credit\ benefits\ for\ nurses|cotillion\ credit\ benefits\ for\ drivers|cotillion\ credit\ benefit\ for\ all\ nurses|cotillion\ credit\ benefits\ for\ all\ nurses|cotillion\ credit\ benefit\ of\ \$12345|cotillion\ credit\ benefits\ of\ \$12345|cotillion\ credit\ benefit\ worth\ \$12345|cotillion\ credit\ benefits\ worth\ \$12345|cotillion\ credit\ benefit\ up\ to\ \$12345|cotillion\ credit\ benefits\ up\ to\ \$12345|cotillion\ credit\ benefit\ \$12345|cotillion\ credit\ benefits\ \$12345|\$12345\ cotillion\ credit\ benefit|\$12345\ cotillion\ credit\ benefits|up\ to\ \$12345\ cotillion\ credit\ benefit|up\ to\ \$12345\ cotillion\ credit\ benefits|a\ cotillion\-credit\-benefits|a\ cotillion\-credit\-benefit\ program|a\ cotillion\-credit\-benefits\ program|a\ cotillion\-credit\-benefit\ plan|a\ cotillion\-credit\-benefits\ plan|a\ cotillion\-credit\-benefit\ package|a\ cotillion\-credit\-benefits\ package|the\ cotillion\-credit\-benefit\ program|the\ cotillion\-credit\-benefits\ program|the\ cotillion\-credit\-benefit\ plan|the\ cotillion\-credit\-benefits\ plan|the\ cotillion\-credit\-benefit\ package|the\ cotillion\-credit\-benefits\ package|complimentary\ cotillion\ credit\ benefit\ for\ volunteers|complimentary\ cotillion\ credit\ benefits\ for\ volunteers|complimentary\ cotillion\ credit\ benefit\ for\ dependents|complimentary\ cotillion\ credit\ benefits\ for\ dependents|complimentary\ cotillion\ credit\ benefit\ for\ staff|complimentary\ cotillion\ credit\ benefits\ for\ staff|complimentary\ cotillion\ credit\ benefit\ for\ employees|complimentary\ cotillion\ credit\ benefits\ for\ employees|complimentary\ cotillion\-credit\-benefit|complimentary\ cotillion\-credit\-benefits|yearly\ cotillion\ credit\ benefit\ for\ volunteers|yearly\ cotillion\ credit\ benefits\ for\ volunteers|yearly\ cotillion\ credit\ benefit\ for\ dependents|yearly\ cotillion\ credit\ benefits\ for\ dependents|yearly\ cotillion\ credit\ benefit\ for\ staff|yearly\ cotillion\ credit\ benefits\ for\ staff|yearly\ cotillion\ credit\ benefit\ for\ employees|yearly\ cotillion\ credit\ benefits\ for\ employees|yearly\ cotillion\-credit\-benefit|yearly\ cotillion\-credit\-benefits|cotillion\ credit\ benefit\ for\ all\ volunteers|cotillion\ credit\ benefits\ for\ all\ volunteers|cotillion\ credit\ benefit\ for\ all\ dependents|cotillion\ credit\ benefits\ for\ all\ dependents|cotillion\ credit\ benefit\ program\ for\ volunteers|cotillion\ credit\ benefits\ program\ for\ volunteers|cotillion\ credit\ benefit\ program\ for\ dependents|cotillion\ credit\ benefits\ program\ for\ dependents|cotillion\ credit\ benefit\ plan\ for\ volunteers|cotillion\ credit\ benefits\ plan\ for\ volunteers|cotillion\ credit\ benefit\ plan\ for\ dependents|cotillion\ credit\ benefits\ plan\ for\ dependents|the\ cotillion\ credit\-benefit|free\ cotillion\-credit\-benefit|free\ cotillion\-credit\-benefits|monthly\ cotillion\-credit\-benefit|monthly\ cotillion\-credit\-benefits|our\ cotillion\-credit\-benefit|our\ cotillion\-credit\-benefits|your\ cotillion\-credit\-benefit|your\ cotillion\-credit\-benefits|with\ cotillion\-credit\-benefit|with\ cotillion\-credit\-benefits|includes\ cotillion\-credit\-benefit|includes\ cotillion\-credit\-benefits|includes\ a\ cotillion\-credit\-benefit|includes\ a\ cotillion\-credit\-benefits|includes\ the\ cotillion\-credit\-benefit|includes\ the\ cotillion\-credit\-benefits|with\ a\ cotillion\-credit\-benefit|with\ a\ cotillion\-credit\-benefits|with\ the\ cotillion\-credit\-benefit|with\ the\ cotillion\-credit\-benefits|free\ cotillion\ credit\-benefit|free\ cotillion\ credit\-benefits|monthly\ cotillion\ credit\-benefit|monthly\ cotillion\ credit\-benefits|our\ cotillion\ credit\-benefit|our\ cotillion\ credit\-benefits|cotillion\-credit\-benefit\ program|cotillion\-credit\-benefits\ program|free\ cotillion\-credit\-benefit\ program|monthly\ cotillion\-credit\-benefit\ program|cotillion\-credit\-benefit\ plan|cotillion\-credit\-benefits\ plan|free\ cotillion\-credit\-benefit\ plan|monthly\ cotillion\-credit\-benefit\ plan|cotillion\-credit\-benefit\ package|cotillion\-credit\-benefits\ package|free\ cotillion\-credit\-benefit\ package|monthly\ cotillion\-credit\-benefit\ package|\(cotillion\-credit\-benefit\)|\(cotillion\-credit\-benefits\)|\(cotillion\ credit\ benefits\)|\(cotillion\-credit\ benefit\)|\(cotillion\-credit\ benefits\)|cotillion\-credit\-benefit\.\.\.|cotillion\-credit\-benefits\.\.\.|excellent\ cotillion\ credit\ benefit|excellent\ cotillion\ credit\ benefits|excellent\ cotillion\-credit\-benefit|excellent\ cotillion\-credit\-benefits|generous\ cotillion\-credit\-benefit|generous\ cotillion\-credit\-benefits|a\ generous\ cotillion\ credit\ benefit|a\ generous\ cotillion\ credit\ benefits|a\ generous\ cotillion\-credit\-benefit|a\ generous\ cotillion\-credit\-benefits|the\ generous\ cotillion\ credit\ benefit|the\ generous\ cotillion\ credit\ benefits|the\ generous\ cotillion\-credit\-benefit|the\ generous\ cotillion\-credit\-benefits|great\ cotillion\-credit\-benefit|great\ cotillion\-credit\-benefits|fantastic\ cotillion\ credit\ benefit|fantastic\ cotillion\ credit\ benefits|fantastic\ cotillion\-credit\-benefit|fantastic\ cotillion\-credit\-benefits|amazing\ cotillion\-credit\-benefit|amazing\ cotillion\-credit\-benefits|superb\ cotillion\ credit\ benefit|superb\ cotillion\ credit\ benefits|superb\ cotillion\-credit\-benefit|superb\ cotillion\-credit\-benefits|outstanding\ cotillion\-credit\-benefit|outstanding\ cotillion\-credit\-benefits|incredible\ cotillion\ credit\ benefit|incredible\ cotillion\ credit\ benefits|incredible\ cotillion\-credit\-benefit|incredible\ cotillion\-credit\-benefits|cotillion\ credit\ benefit\ provided\ to\ staff|cotillion\ credit\ benefits\ provided\ to\ staff|cotillion\ credit\ benefit\ provided\ to\ employees|cotillion\ credit\ benefits\ provided\ to\ employees|cotillion\ credit\ benefit\ provided\ to\ all\ staff|cotillion\ credit\ benefits\ provided\ to\ all\ staff|cotillion\ credit\ benefit\ provided\ to\ all\ employees|cotillion\ credit\ benefits\ provided\ to\ all\ employees|cotillion\ credit\ benefit\ on\ offer|cotillion\ credit\ benefits\ on\ offer|cotillion\ credit\ benefit\ after\ 30\ days|cotillion\ credit\ benefits\ after\ 30\ days|cotillion\ credit\ benefit\ after\ 60\ days|cotillion\ credit\ benefits\ after\ 60\ days|cotillion\ credit\ benefit\ after\ 90\ days|cotillion\ credit\ benefits\ after\ 90\ days|cotillion\ credit\ benefit\ after\ 3\ months|cotillion\ credit\ benefits\ after\ 3\ months|cotillion\ credit\ benefit\ after\ six\ months|cotillion\ credit\ benefits\ after\ six\ months|cotillion\ credit\ benefits\ worth\ \$500|cotillion\ credit\ benefits\ worth\ \$100|cotillion\ credit\ benefit\ valued\ at\ \$500|cotillion\ credit\ benefits\ valued\ at\ \$500|cotillion\ credit\ benefit\ worth\ 500|cotillion\ credit\ benefits\ worth\ 500|cotillion\ credit\ benefit\ worth\ 500\ dollars|cotillion\ credit\ benefits\ worth\ 500\ dollars|a\ cotillion\ credit\ benefit\ on\ offer|the\ cotillion\ credit\ benefit\ on\ offer|cotillion﻿credit﻿benefit|cotillion﻿credit﻿benefits|cotillion\ credit﻿benefit|cotillion\ credit﻿benefits|cotillion﻿credit\ benefit|plus\ a\ cotillion\ credit\ benefit|plus\ a\ cotillion\ credit\ benefits|plus\ a\ cotillion\-credit\-benefit|plus\ a\ cotillion\-credit\-benefits|also\ a\ cotillion\ credit\ benefit|also\ a\ cotillion\ credit\ benefits|also\ a\ cotillion\-credit\-benefit|also\ a\ cotillion\-credit\-benefits|plus\ the\ cotillion\ credit\ benefit|plus\ the\ cotillion\ credit\ benefits|plus\ the\ cotillion\-credit\-benefit|plus\ the\ cotillion\-credit\-benefits|also\ the\ cotillion\ credit\ benefit|also\ the\ cotillion\ credit\ benefits|also\ the\ cotillion\-credit\-benefit|also\ the\ cotillion\-credit\-benefits|plus\ cotillion\-credit\-benefit|plus\ cotillion\-credit\-benefits|also\ cotillion\-credit\-benefit|also\ cotillion\-credit\-benefits|cotillion\ credit\ benefit\ worth\ up\ to\ \$500|cotillion\ credit\ benefits\ worth\ up\ to\ \$500|cotillion\ credit\ benefit\ worth\ up\ to\ \$100|cotillion\ credit\ benefits\ worth\ up\ to\ \$100|cotillion\ credit\ benefit\ worth\ up\ to\ \$250|cotillion\ credit\ benefits\ worth\ up\ to\ \$250|cotillion\ credit\ benefit\ worth\ up\ to\ \$1000|cotillion\ credit\ benefits\ worth\ up\ to\ \$1000|cotillion\ credit\ benefit\ worth\ up\ to\ 500\ dollars|cotillion\ credit\ benefits\ worth\ up\ to\ 500\ dollars|cotillion\ credit\ benefit\ on\ offer\ now|cotillion\ credit\ benefits\ on\ offer\ now|cotillion\ credit\ benefit\ after\ three\ months|cotillion\ credit\ benefits\ after\ three\ months|cotillion\ credit\ benefit\ after\ 6\ months|cotillion\ credit\ benefits\ after\ 6\ months|cotillion\ credit\ benefit\ after\ one\ year|cotillion\ credit\ benefits\ after\ one\ year|cotillion\ credit\ benefit\ after\ 1\ year|cotillion\ credit\ benefits\ after\ 1\ year|cotillion\ credit\ benefit\ after\ 12\ months|cotillion\ credit\ benefits\ after\ 12\ months|cotillion\ credit\ benefit\ from\ day\ 1|cotillion\ credit\ benefits\ from\ day\ 1|cotillion\ credit\ benefit\ starting\ day\ one|cotillion\ credit\ benefits\ starting\ day\ one|cotillion\ credit\ benefit\ after\ 90\ days\ of\ employment|cotillion\ credit\ benefits\ after\ 90\ days\ of\ employment|cotillion\ credit\ benefit\ provided\ to\ all\ team\ members|cotillion\ credit\ benefits\ provided\ to\ all\ team\ members|cotillion\ credit\ benefits\ for\ all\ team\ members|a\ cotillion\ credit\ benefit\ worth\ \$500|the\ cotillion\ credit\ benefit\ worth\ \$500|a\ cotillion\ credit\ benefits\ on\ offer|the\ cotillion\ credit\ benefits\ on\ offer|a\ cotillion\ credit\ benefit\ on\ offer\ now|the\ cotillion\ credit\ benefit\ on\ offer\ now|plus\ a\ cotillion\ credit\ benefit\ program|also\ a\ cotillion\ credit\ benefit\ program|cotillion\ credit\ benefit\ program\ on\ offer|cotillion\ credit\ benefits\ program\ on\ offer|cotillion\ credit\ benefit\ perk\ on\ offer|cotillion\ credit\ benefits\ perk\ on\ offer|cotillion\ credit\ benefit\ etc|cotillion\ credit\ benefits\ etc|cotillion\ credit\ benefit\ etc\.|cotillion\ credit\ benefits\ etc\.|cotillion\ credit\ benefit\ provided!|cotillion\ credit\ benefits\ provided!|cotillion\ credit\ benefit\ as\ standard|cotillion\ credit\ benefits\ as\ standard|cotillion\ credit\ benefit\ included\ now|cotillion\ credit\ benefits\ included\ now|cotillion\ credit\ benefit\ included\ daily|cotillion\ credit\ benefits\ included\ daily|cotillion\ credit\ benefit\ included\ weekly|cotillion\ credit\ benefits\ included\ weekly|cotillion\ credit\ benefit\ included\ monthly|cotillion\ credit\ benefits\ included\ monthly|cotillion\ credit\ benefit\ included\ today|cotillion\ credit\ benefits\ included\ today|cotillion\ credit\ benefit\ provided\ now|cotillion\ credit\ benefits\ provided\ now|cotillion\ credit\ benefit\ provided\ daily|cotillion\ credit\ benefits\ provided\ daily|cotillion\ credit\ benefit\ provided\ today|cotillion\ credit\ benefits\ provided\ today|a\ cotillion\ credit\ benefit!|a\ cotillion\ credit\ benefits!|the\ cotillion\ credit\ benefit!|a\ cotillion\ credit\ benefit\ included\ now|the\ cotillion\ credit\ benefit\ included\ now|a\ cotillion\ credit\ benefit\ etc|the\ cotillion\ credit\ benefit\ etc|cotillion\-credit\-benefit\ etc|cotillion\-credit\-benefits\ etc|cotillion\-credit\-benefit\ included\ now|cotillion\-credit\-benefits\ included\ now|cotillion\ credit\ benefit\ upon\ hire|cotillion\ credit\ benefits\ upon\ hire|cotillion\ credit\ benefit\ on\ hire|cotillion\ credit\ benefits\ on\ hire|cotillion\ credit\ benefit\ at\ hire|cotillion\ credit\ benefits\ at\ hire|cotillion\ credit\ benefit\ upon\ hiring|cotillion\ credit\ benefits\ upon\ hiring|cotillion\ credit\ benefit\ when\ hired|cotillion\ credit\ benefits\ when\ hired|cotillion\ credit\ benefit\ after\ hiring|cotillion\ credit\ benefits\ after\ hiring|cotillion\ credit\ benefit\ upon\ starting|cotillion\ credit\ benefits\ upon\ starting|cotillion\ credit\ benefit\ on\ starting|cotillion\ credit\ benefits\ on\ starting|cotillion\ credit\ benefit\ upon\ joining\ us|cotillion\ credit\ benefits\ upon\ joining\ us|cotillion\ credit\ benefit\ upon\ employment|cotillion\ credit\ benefits\ upon\ employment|cotillion\ credit\ benefit\ on\ employment|cotillion\ credit\ benefits\ on\ employment|cotillion\ credit\ benefit\ from\ hire|cotillion\ credit\ benefits\ from\ hire|cotillion\ credit\ benefit\ upon\ onboarding|cotillion\ credit\ benefits\ upon\ onboarding|cotillion\ credit\ benefit\ after\ onboarding|cotillion\ credit\ benefits\ after\ onboarding|cotillion\ credit\ benefit\ upon\ acceptance|cotillion\ credit\ benefits\ upon\ acceptance|cotillion\ credit\ benefit\ on\ acceptance|cotillion\ credit\ benefits\ on\ acceptance|a\ cotillion\ credit\ benefit\ upon\ hire|the\ cotillion\ credit\ benefit\ upon\ hire|cotillion\-credit\-benefit\ upon\ hire|cotillion\-credit\-benefits\ upon\ hire|cotillion\ credit\ benefit\ effective\ immediately|cotillion\ credit\ benefits\ effective\ immediately|cotillion\ credit\ benefit\ effective\ on\ hire|cotillion\ credit\ benefits\ effective\ on\ hire|cotillion\ credit\ benefit\ effective\ upon\ hire|cotillion\ credit\ benefits\ effective\ upon\ hire|cotillion\ credit\ benefit\ starting\ immediately|cotillion\ credit\ benefits\ starting\ immediately|cotillion\ credit\ benefit\ available\ immediately|cotillion\ credit\ benefits\ available\ immediately|cotillion\ credit\ benefit\ from\ the\ start|cotillion\ credit\ benefits\ from\ the\ start|cotillion\ credit\ benefit\ right\ away|cotillion\ credit\ benefits\ right\ away|cotillion\ credit\ benefit\ on\ day\ one|cotillion\ credit\ benefits\ on\ day\ one|cotillion\ credit\ benefit\ from\ your\ first\ day|cotillion\ credit\ benefits\ from\ your\ first\ day|cotillion\ credit\ benefit\ on\ your\ first\ day|cotillion\ credit\ benefits\ on\ your\ first\ day|cotillion\ credit\ benefit\ from\ your\ start\ date|cotillion\ credit\ benefits\ from\ your\ start\ date|cotillion\ credit\ benefit\ on\ your\ start\ date|cotillion\ credit\ benefits\ on\ your\ start\ date|cotillion\ credit\ benefit\ upon\ your\ start\ date|cotillion\ credit\ benefits\ upon\ your\ start\ date|cotillion\ credit\ benefit\ effective\ day\ one|cotillion\ credit\ benefits\ effective\ day\ one|cotillion\ credit\ benefit\ starting\ day\ 1|cotillion\ credit\ benefits\ starting\ day\ 1|cotillion\ credit\ benefit\ from\ the\ first\ day|cotillion\ credit\ benefits\ from\ the\ first\ day|a\ cotillion\ credit\ benefit\ effective\ immediately|the\ cotillion\ credit\ benefit\ effective\ immediately|cotillion\-credit\-benefit\ effective\ immediately|cotillion\-credit\-benefits\ effective\ immediately|cotillion\ credit\ benefit\ on\ request|cotillion\ credit\ benefits\ on\ request|cotillion\ credit\ benefit\ upon\ request|cotillion\ credit\ benefits\ upon\ request|cotillion\ credit\ benefit\ by\ request|cotillion\ credit\ benefits\ by\ request|cotillion\ credit\ benefit\ available\ on\ request|cotillion\ credit\ benefits\ available\ on\ request|cotillion\ credit\ benefit\ available\ upon\ request|cotillion\ credit\ benefits\ available\ upon\ request|cotillion\ credit\ benefit\ on\ demand|cotillion\ credit\ benefits\ on\ demand|cotillion\ credit\ benefit\ upon\ demand|cotillion\ credit\ benefits\ upon\ demand|cotillion\ credit\ benefit\ by\ demand|cotillion\ credit\ benefits\ by\ demand|cotillion\ credit\ benefit\ available\ on\ demand|cotillion\ credit\ benefits\ available\ on\ demand|cotillion\ credit\ benefit\ when\ requested|cotillion\ credit\ benefits\ when\ requested|cotillion\ credit\ benefit\ if\ requested|cotillion\ credit\ benefits\ if\ requested|cotillion\ credit\ benefit\ as\ requested|cotillion\ credit\ benefits\ as\ requested|cotillion\ credit\ benefit\ on\ application|cotillion\ credit\ benefits\ on\ application|cotillion\ credit\ benefit\ upon\ application|cotillion\ credit\ benefits\ upon\ application|cotillion\ credit\ benefit\ by\ application|cotillion\ credit\ benefits\ by\ application|cotillion\ credit\ benefit\ when\ you\ apply|cotillion\ credit\ benefits\ when\ you\ apply|a\ cotillion\ credit\ benefit\ on\ request|the\ cotillion\ credit\ benefit\ on\ request|cotillion\-credit\-benefit\ on\ request|cotillion\-credit\-benefits\ on\ request)[.!)]?$/.test(x));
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
