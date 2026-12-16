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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:cuju\ voucher\ benefit|cuju\ voucher\ benefit\ program|cuju\ voucher\ provided\ benefit|cuju\ voucher\ allowance\ benefit|cuju\ voucher\ stipend\ benefit|cuju\ voucher\ coverage\ benefit|cuju\ voucher\ perk\ benefit\ program|cuju\ voucher\ access\ benefit\ program|cuju\ voucher\ benefit\ provided|employee\ cuju\ voucher\ benefit|cuju\ voucher\ benefit\ program\ provided|cuju\ voucher\ benefits|cuju\ voucher\ benefit\ included|cuju\ voucher\ benefit\ package|includes\ cuju\ voucher\ benefit|free\ cuju\ voucher\ benefit|cuju\ voucher\ benefit\-program|cuju\-voucher\ benefit\-program|cuju\ voucher\ benefit\ plan|cuju\ voucher\ benefit\ offered|cuju\ voucher\ benefits\ program|cuju\ voucher\-benefit|cuju\-voucher\ benefit|cuju\-voucher\-benefit|cuju\ voucher\-benefit\ program|cuju\ voucher\ benefits\ package|employee\ cuju\ voucher\ benefits|cuju\ voucher\ benefits\ included|cuju\-voucher\ benefits|cuju\ voucher\ benefits\ plan|cuju\ voucher\ benefits\ offered|includes\ cuju\ voucher\ benefits|free\ cuju\ voucher\ benefits|a\ cuju\ voucher\ benefit|the\ cuju\ voucher\ benefit|\(cuju\ voucher\ benefit\)|cuju\ voucher\ benefit\?|cuju\ voucher\ benefit:|cuju\ voucher\ benefits\ program\ provided|cuju–voucher\ benefit|a\ cuju\ voucher\ benefits|the\ cuju\ voucher\ benefits|free\ cuju\ voucher\ benefits\ program|includes\ cuju\ voucher\ benefit\ program|free\ cuju\ voucher\ benefit\ program|cuju\ voucher\ benefit\ available|cuju\ voucher\ benefits\ available|employee\ cuju\ voucher\ benefits\ program|our\ cuju\ voucher\ benefit|with\ cuju\ voucher\ benefit|cuju\ voucher–benefit|cuju\ voucher\ benefit\ for\ employees|cuju\ voucher\ benefits\ for\ employees|cuju\ voucher\ benefit\ for\ all\ employees|cuju\ voucher\ benefits\ for\ all\ employees|cuju\ voucher\ benefit\ for\ staff|cuju\ voucher\ benefits\ for\ staff|cuju\ voucher\ benefit\ for\ all\ staff|cuju\ voucher\ benefits\ for\ all\ staff|cuju—voucher\ benefit|cuju\ voucher—benefit|cuju—voucher\ benefits|cuju\ voucher—benefits|cuju–voucher\ benefits|cuju\ voucher–benefits|cuju\ voucher\-benefits|cuju\-voucher\-benefits|cuju\ voucher\-benefits\ program|cuju\-voucher\ benefits\ program|cuju\-voucher\ benefit\ program|cuju\-voucher\ benefit\ plan|cuju\-voucher\ benefits\ plan|cuju\ voucher\ benefit\ programs|cuju\ voucher\ benefits\ programs|cuju\ voucher\ benefits\-program|cuju–voucher\ benefit\ program|cuju—voucher\ benefit\ program|a\ cuju\ voucher\ benefit\ program|the\ cuju\ voucher\ benefit\ program|a\ cuju\ voucher\ benefits\ program|cuju–voucher–benefit|cuju–voucher–benefits|cuju—voucher—benefit|cuju\ voucher\ benefit\ for\ team|cuju\ voucher\ benefits\ for\ team|cuju\ voucher\ benefit\ for\ the\ team|cuju\ voucher\ benefits\ for\ the\ team|including\ cuju\ voucher\ benefit|including\ cuju\ voucher\ benefits|includes\ a\ cuju\ voucher\ benefit|includes\ the\ cuju\ voucher\ benefit|including\ a\ cuju\ voucher\ benefit|including\ the\ cuju\ voucher\ benefit|your\ cuju\ voucher\ benefit|cuju\ voucher\ benefit\ packages|cuju\ voucher\ benefit\ plans|cuju\ voucher\ benefits\ packages|cuju\ voucher\ benefits\ plans|cuju\ voucher\ benefit\ for\ everyone|cuju\ voucher\ benefits\ for\ everyone|cuju\ voucher\ benefit\ for\ members|cuju\ voucher\ benefit\ for\ workers|cuju—voucher—benefits|cuju\ voucher\ benefit\ for\ team\ members|cuju\ voucher\ benefits\ for\ team\ members|cuju\ voucher\ benefit\ for\ colleagues|cuju\ voucher\ benefits\ for\ colleagues|cuju\ voucher\ benefit\ for\ teammates|cuju\ voucher\ benefits\ for\ teammates|cuju\ voucher\ benefits\ for\ workers|cuju\ voucher\ benefit\ for\ all\ workers|cuju\ voucher\ benefit\ for\ personnel|cuju\ voucher\ benefits\ for\ personnel|cuju\ voucher\ benefits\ for\ all\ workers|cuju\ voucher\ benefit\ for\ all\ colleagues|cuju\ voucher\ benefits\ for\ all\ colleagues|cuju\ voucher\ benefit\ for\ all\ teammates|cuju\ voucher\ benefits\ for\ all\ teammates|cuju\ voucher\ benefit\ for\ all\ personnel|cuju\ voucher\ benefits\ for\ all\ personnel|cuju\ voucher\ benefits\ for\ all\ members|cuju\ voucher\ benefit\ for\ all\ members|cuju\ voucher\ benefit\ program\ for\ employees|cuju\ voucher\ benefits\ program\ for\ employees|cuju\ voucher\ benefit\ plan\ for\ staff|cuju\ voucher\ benefits\ plan\ for\ staff|cuju\ voucher\ benefit\ program\ for\ staff|cuju\ voucher\ benefit\ plan\ for\ employees|cuju\ voucher\ benefits\ program\ for\ staff|cuju\ voucher\ benefits\ plan\ for\ employees|cuju\ voucher\ benefit\ for\ our\ staff|cuju\ voucher\ benefits\ for\ our\ staff|cuju\ voucher\ benefit\ for\ our\ team|cuju\ voucher\ benefits\ for\ our\ team|cuju\ voucher\ benefit\ for\ our\ employees|employee\ cuju\ voucher\ benefit\ program|employee\ cuju\ voucher\ benefit\ plan|employees\ cuju\ voucher\ benefit\ program|staff\ cuju\ voucher\ benefit\ program|monthly\ cuju\ voucher\ benefit|monthly\ cuju\ voucher\ benefits|monthly\ cuju\ voucher\ benefit\ program|monthly\ cuju\ voucher\ benefits\ program|monthly\ cuju\ voucher\ benefit\ plan|monthly\ cuju\ voucher\ benefits\ plan|free\ cuju\ voucher\ benefit\ plan|free\ cuju\ voucher\ benefits\ plan|cuju\ voucher\ benefit\ plan\ provided|cuju\ voucher\ benefits\ plan\ provided|cuju\ voucher\ benefit\ package\ provided|our\ cuju\ voucher\ benefits|cuju\-voucher\ benefit\ for\ staff|cuju\-voucher\ benefits\ for\ staff|cuju\-voucher\ benefit\ for\ employees|cuju\-voucher\ benefit\ for\ team|cuju\-voucher\ benefit\ for\ all\ employees|cuju\-voucher\ benefit\ for\ all\ staff|cuju\ voucher\ benefit\ for\ contractors|cuju\ voucher\ benefits\ for\ contractors|cuju\ voucher\ benefit\ scheme|cuju\ voucher\ benefits\ scheme|a\ cuju\-voucher\-benefit|a\ cuju\-voucher\ benefit|a\ cuju\ voucher\-benefit|the\ cuju\-voucher\-benefit|the\ cuju\-voucher\ benefits|the\ cuju\ voucher\-benefits|the\ cuju\-voucher\-benefits|cuju\-voucher\ benefits\ programs|cuju\-voucher\-benefits\ programs|cuju\ voucher\-benefits\ programs|annual\ cuju\ voucher\ benefit|annual\ cuju\ voucher\ benefits|annual\ cuju\ voucher\ benefit\ program|annual\ cuju\ voucher\ benefit\ plan|cuju\ voucher\ benefit\ for\ interns|cuju\ voucher\ benefits\ for\ interns|cuju\ voucher\ benefit\ program\ for\ interns|generous\ cuju\ voucher\ benefit|generous\ cuju\ voucher\ benefits|cuju\ voucher\ benefit\ for\ you|cuju\ voucher\ benefits\ for\ you|with\ a\ cuju\ voucher\ benefit|with\ a\ cuju\ voucher\ benefits|cuju\ voucher\ benefit\ program\ for\ team|cuju\ voucher\ benefits\ program\ for\ team|cuju\ voucher\ benefit\ plan\ for\ team|cuju\ voucher\ benefits\ plan\ for\ team|cuju\ voucher\ benefit\ program\ for\ the\ team|cuju\ voucher\ benefit\ plan\ for\ the\ team|cuju\ voucher\ benefit\ program\ for\ our\ team|cuju\ voucher\ benefit\ plan\ for\ our\ team|cuju\ voucher\ benefit\ package\ for\ team|cuju\ voucher\ benefits\ package\ for\ team|cuju\ voucher\ benefit\ programs\ for\ team|cuju\ voucher\ benefit\ plans\ for\ team|cuju\ voucher\ benefit\ for\ new\ hires|cuju\ voucher\ benefits\ for\ new\ hires|cuju\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ cuju\ voucher\ benefit|quarterly\ cuju\ voucher\ benefits|quarterly\ cuju\ voucher\ benefit\ program|quarterly\ cuju\ voucher\ benefit\ plan|cuju\ vouchers\ benefit|cuju\ vouchers\ benefits|cuju\ voucher\ benefit\ monthly|cuju\ voucher\ benefits\ monthly|wellness\ cuju\ voucher\ benefit|cuju\ voucher\ benefit\.\.\.|cuju\ voucher\ benefit\ program\ for\ all\ employees|cuju\ voucher\ benefit\ plan\ for\ all\ staff|cuju\ voucher\ benefit\ package\ for\ employees|cuju\ voucher\ benefit\ program\ for\ contractors|cuju\ voucher\ benefit\ scheme\ for\ employees|cuju\ voucher\ benefit\ for\ all\ team\ members|cuju\ voucher\ benefit\ available\ for\ employees|cuju\ voucher\ benefit\ included\ for\ staff|cuju\ voucher\ benefit\ stipend|cuju\ voucher\ benefit\ of\ \$100|cuju\ voucher\ benefits\ program\ for\ all\ employees|cuju\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ cuju\ voucher\ benefit|free\ monthly\ cuju\ voucher\ benefits|monthly\ free\ cuju\ voucher\ benefit|free\ weekly\ cuju\ voucher\ benefit|free\ annual\ cuju\ voucher\ benefit|free\ quarterly\ cuju\ voucher\ benefit|weekly\ cuju\ voucher\ benefit|weekly\ cuju\ voucher\ benefits|daily\ cuju\ voucher\ benefit|daily\ cuju\ voucher\ benefits|generous\ cuju\ voucher\ benefit\ program|generous\ cuju\ voucher\ benefits\ program|generous\ cuju\ voucher\ benefit\ plan|generous\ cuju\ voucher\ benefit\ package|monthly\ cuju\ voucher\ benefit\ package|monthly\ cuju\ voucher\ benefits\ package|annual\ cuju\ voucher\ benefit\ package|quarterly\ cuju\ voucher\ benefit\ package|weekly\ cuju\ voucher\ benefit\ package|monthly\ cuju\ voucher\ stipend\ benefit|cuju\ voucher\ benefit\ entitlement|cuju\ voucher\ benefits\ entitlement|cuju\ voucher\ benefit\ offer|cuju\ voucher\ benefits\ offer|cuju\ voucher\ benefit\ perk|cuju\ voucher\ benefits\ perk|cuju\ voucher\ benefit\ available\ for\ staff|cuju\ voucher\ benefit\ \(included\)|cuju\ voucher\ benefits\ \(included\)|free\ cuju\ voucher\ benefit\ for\ staff|free\ cuju\ voucher\ benefits\ for\ staff|free\ cuju\ voucher\ benefit\ for\ employees|free\ cuju\ voucher\ benefits\ for\ employees|free\ cuju\ voucher\ benefit\ for\ team|free\ cuju\ voucher\ benefit\ for\ all\ staff|free\ cuju\ voucher\ benefit\ for\ our\ staff|free\ cuju\ voucher\ benefit\ for\ our\ team|our\ cuju\ voucher\ benefit\ program|our\ cuju\ voucher\ benefits\ program|our\ cuju\ voucher\ benefit\ plan|our\ cuju\ voucher\ benefits\ plan|our\ cuju\ voucher\ benefit\ package|our\ cuju\ voucher\ benefits\ package|your\ cuju\ voucher\ benefit\ program|your\ cuju\ voucher\ benefit\ plan|cuju\ voucher\ benefit\ for\ remote\ staff|cuju\ voucher\ benefits\ for\ remote\ staff|cuju\ voucher\ benefit\ for\ remote\ employees|cuju\ voucher\ benefits\ for\ remote\ employees|cuju\ voucher\ benefit\ for\ remote\ team|cuju\ voucher\ benefit\ for\ remote\ workers|cuju\ voucher\ benefit\ for\ remote\ team\ members|remote\ cuju\ voucher\ benefit|remote\ cuju\ voucher\ benefits|remote\ cuju\ voucher\ benefit\ program|cuju\ voucher\ benefit\ for\ hybrid\ staff|cuju\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ cuju\ voucher\ benefit|cuju\ voucher\ benefit\ for\ on\-site\ staff|staff\ cuju\ voucher\ benefit|staff\ cuju\ voucher\ benefits|cuju\ voucher\ benefit\ schemes|cuju\ voucher\ benefits\ schemes|cuju\ voucher\ benefit\ of\ \$50|cuju\ voucher\ benefits\ of\ \$50|cuju\ voucher\ benefit\ of\ \$25|cuju\ voucher\ benefit\ of\ \$200|monthly\ free\ cuju\ voucher\ benefits|free\ monthly\ cuju\ voucher\ benefit\ program|with\ cuju\ voucher\ benefits|with\ the\ cuju\ voucher\ benefit|with\ the\ cuju\ voucher\ benefits|our\ cuju\ voucher\ benefit\ for\ staff|our\ cuju\ voucher\ benefits\ for\ staff|our\ cuju\ voucher\ benefit\ for\ employees|our\ cuju\ voucher\ benefit\ for\ team|your\ cuju\ voucher\ benefit\ for\ staff|cuju\ voucher\ benefits\ provided|cuju\ voucher\ benefit\ provided\ for\ staff|weekly\ cuju\ voucher\ benefit\ program|weekly\ cuju\ voucher\ benefits\ program|weekly\ cuju\ voucher\ benefit\ plan|daily\ cuju\ voucher\ benefit\ program|cuju\ voucher\ benefit\ for\ part\-timers|cuju\ voucher\ benefits\ for\ part\-timers|cuju\ voucher\ benefit\ for\ part\-time\ staff|cuju\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ cuju\ voucher\ benefit|complimentary\ cuju\ voucher\ benefits|cuju\ voucher\ benefit\ for\ vendors|cuju\ voucher\ benefits\ for\ vendors|cuju\ voucher\ benefit\ onsite|cuju\ voucher\ benefits\ onsite|cuju\ voucher\ benefit\ on\-site|cuju\ voucher\ benefit\ for\ seasonal\ staff|cuju\ voucher\ benefits\ for\ seasonal\ staff|cuju\ voucher\ benefit\ for\ temporary\ staff|cuju\ voucher\ benefits\ for\ temporary\ staff|cuju\ voucher\ benefit\ for\ contract\ staff|cuju\ voucher\ benefits\ for\ contract\ staff|cuju\ voucher\ benefits\ for\ on\-site\ staff|cuju\ voucher\ benefits\ for\ on\-site\ employees|cuju\ voucher\ benefits\ for\ hybrid\ staff|cuju\ voucher\ benefits\ for\ hybrid\ employees|cuju\ voucher\ benefit\ for\ hybrid\ team|cuju\ voucher\ benefits\ for\ hybrid\ team|cuju\ voucher\ benefits\ for\ remote\ workers|cuju\ voucher\ benefit\ for\ on\-site\ team|cuju\ voucher\ benefits\ for\ on\-site\ team|cuju\ voucher\ benefit\ for\ on\-site\ workers|cuju\ voucher\ benefits\ for\ on\-site\ workers|cuju\ voucher\ benefit\ included\ for\ everyone|cuju\ voucher\ benefits\ included\ for\ everyone|cuju\ voucher\ benefit\ \(free\)|cuju\ voucher\ benefits\ \(free\)|cuju\ voucher\ benefit\ for\ seasonal\ employees|cuju\ voucher\ benefit\ for\ temporary\ employees|seasonal\ cuju\ voucher\ benefit|temporary\ cuju\ voucher\ benefit|cuju\ voucher\ benefit\ for\ seasonal\ workers|cuju\ voucher\ benefits\ for\ seasonal\ workers|cuju\ voucher\ benefit\ for\ contract\ workers|cuju\ voucher\ benefits\ for\ contract\ workers|cuju\ voucher\ benefit\ for\ hybrid\ workers|cuju\ voucher\ benefits\ for\ hybrid\ workers|cuju\ voucher\ benefit\ options|cuju\ voucher\ benefits\ options|cuju\ voucher\ benefit\ option|cuju\ voucher\ benefit\ for\ volunteers|cuju\ voucher\ benefits\ for\ volunteers|cuju\ voucher\ benefits\?|cuju\ voucher\ benefits:|cuju\ voucher\ benefits\.|cuju\ voucher\ benefits!|cuju\ voucher\ benefits\)|cuju\ voucher\ benefit\ included\ for\ all|employees\ cuju\ voucher\ benefit|employees\ cuju\ voucher\ benefits|a\ cuju\ voucher\ benefit\ for\ employees|a\ cuju\ voucher\ benefit\ for\ staff|the\ cuju\ voucher\ benefit\ for\ employees|the\ cuju\ voucher\ benefit\ for\ staff|cuju\ voucher\ benefit\ for\ the\ whole\ team|cuju\ voucher\ benefits\ for\ the\ whole\ team|cuju\ voucher\ benefit\ for\ everybody|cuju\ voucher\ benefits\ for\ everybody|paid\ cuju\ voucher\ benefit|paid\ cuju\ voucher\ benefits|cuju\ voucher\ benefit\ reimbursement|cuju\ voucher\ benefits\ reimbursement|cuju\ voucher\ benefit\ for\ new\ staff|cuju\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ cuju\ voucher\ benefit|includes\ generous\ cuju\ voucher\ benefit|cuju\ voucher\ benefit\ for\ new\ employees|cuju\ voucher\ benefits\ for\ new\ employees|cuju\ voucher\ benefit\ for\ all|cuju\ voucher\ benefits\ for\ all|cuju\ voucher\ benefit\ for\ the\ staff|cuju\ voucher\ benefits\ for\ the\ staff|cuju\ voucher\ benefit\ for\ the\ employees|cuju\ voucher\ benefits\ for\ the\ employees|cuju\ voucher\ benefit\ for\ people|cuju\ voucher\ benefits\ for\ people|cuju\ voucher\ benefit\ for\ the\ office|cuju\ voucher\ benefits\ for\ the\ office|offers\ cuju\ voucher\ benefit|offers\ cuju\ voucher\ benefits|cuju\ voucher\ benefit\ at\ no\ cost|cuju\ voucher\ benefits\ at\ no\ cost|cuju\ voucher\ benefit\ annually|cuju\ voucher\ benefits\ annually|cuju\ voucher\ benefit\ yearly|cuju\ voucher\ benefits\ yearly|cuju\ voucher\ benefit\ for\ staff\ members|cuju\ voucher\ benefits\ for\ staff\ members|cuju\ voucher\ benefit\ of\ \$75|cuju\ voucher\ benefit\ of\ \$150|cuju\ voucher\ benefit\ of\ \$1000|yearly\ cuju\ voucher\ benefit|yearly\ cuju\ voucher\ benefits|we\ offer\ a\ cuju\ voucher\ benefit|we\ offer\ cuju\ voucher\ benefit|cuju\ voucher\ benefit\ applies|cuju\ voucher\ benefits\ apply|cuju\ voucher\ benefit\ eligibility|cuju\ voucher\ benefits\ eligibility|cuju\ voucher\ benefit\ for\ freelancers|cuju\ voucher\ benefits\ for\ freelancers|cuju\ voucher\ benefit\ for\ gig\ workers|cuju\ voucher\ benefit\ for\ shift\ workers|cuju\ voucher\ benefit\ for\ night\ staff|cuju\ voucher\ benefit\ for\ weekend\ staff|cuju\ voucher\ benefit\ for\ hourly\ staff|cuju\ voucher\ benefit\ for\ managers|cuju\ voucher\ benefit\ for\ directors|cuju\ voucher\ benefit\ for\ drivers|cuju\ voucher\ benefit\ for\ nurses|cuju\ voucher\ benefit\ for\ trainees|cuju\ voucher\ benefit\ for\ part\-time\ workers|cuju\ voucher\ benefits\ for\ part\-time\ workers|cuju\ voucher\ benefit\ for\ full\-time\ workers|cuju\ voucher\ benefits\ for\ full\-time\ workers|cuju\ voucher\ benefit\ for\ our\ contractors|cuju\ voucher\ benefits\ for\ our\ contractors|cuju\ voucher\ benefit\ of\ \$250|cuju\ voucher\ benefit\ of\ \$300|cuju\ voucher\ benefit\ worth\ \$100|cuju\ voucher\ benefit\ worth\ \$500|cuju\ voucher\ benefit\ up\ to\ \$100|cuju\ voucher\ benefits\ up\ to\ \$100|cuju\ voucher\ benefit\ \(monthly\)|cuju\ voucher\ benefits\ \(monthly\)|cuju\ voucher\ benefit\ \(remote\)|cuju\ voucher\ benefit\ \(for\ employees\)|cuju\ voucher\ benefit\ subsidy|cuju\ voucher\ benefit\ discount|cuju\ voucher\ benefit\ voucher|subsidized\ cuju\ voucher\ benefit|subsidized\ cuju\ voucher\ benefits|company\ cuju\ voucher\ benefit|company\ cuju\ voucher\ benefits|cuju\ voucher\ benefit\ –\ program|cuju\ voucher\ benefit\ –\ included|cuju\ voucher\ benefit!!|cuju\ voucher\ benefits!!|cuju\ voucher\ benefit!\?|cuju\ voucher\ benefit\ for\ students|cuju\ voucher\ benefits\ for\ students|cuju\ voucher\ benefit\ for\ learners|cuju\ voucher\ benefits\ for\ learners|cuju\ voucher\ benefit\ for\ pupils|cuju\ voucher\ benefit\ for\ teachers|cuju\ voucher\ benefit\ for\ parents|cuju\ voucher\ benefit\ for\ graduates|cuju\ voucher\ benefit\ for\ alumni|cuju\ voucher\ benefit\ for\ a\ student|student\ cuju\ voucher\ benefit|student\ cuju\ voucher\ benefits|cuju\ voucher\ benefit\ credit|cuju\ voucher\ benefits\ credit|cuju\ voucher\ benefit\ credits|cuju\ voucher\ benefit\ worth\ \$250|cuju\ voucher\ benefits\ worth\ \$250|cuju\ voucher\ benefit\ worth\ \$50|cuju\ voucher\ benefit\ worth\ \$200|cuju\ voucher\ benefit\ worth\ \$75|cuju\ voucher\ benefit\ worth\ \$150|cuju\ voucher\ benefit\ of\ \$500|cuju\ voucher\ benefits\ of\ \$500|cuju\ voucher\ benefit\ up\ to\ \$250|cuju\ voucher\ benefits\ up\ to\ \$250|cuju\ voucher\ benefit\ allowance|cuju\ voucher\ benefits\ allowance|cuju\ voucher\ benefit\ cashback|cuju\ voucher\ benefit\ rebate|cuju\ voucher\ benefit\ refund|cuju\ voucher\ benefit\-programs|cuju\ voucher\ benefits\-programs|cuju\ voucher\ benefit\-plans|cuju\ voucher\ benefit\-packages|cuju\ voucher\ benefit–program|cuju\ voucher\ benefit–programs|cuju\ voucher\ benefit–plan|cuju\ voucher\ benefit–plans|cuju\ voucher\ benefit–package|cuju\ voucher\ benefit–packages|cuju\ voucher\ benefits–program|cuju\ voucher\ benefits–programs|cuju\ voucher\ benefit—program|cuju\ voucher\ benefit—programs|cuju\ voucher\ benefit—plan|cuju\ voucher\ benefit—package|cuju\ voucher\ benefit\ \(staff\)|cuju\ voucher\ benefits\ \(staff\)|cuju\ voucher\ benefit\ \(employees\)|cuju\ voucher\ benefit\ \(team\)|cuju\ voucher\ benefit\ \(all\ staff\)|cuju\ voucher\ benefit\ \(everyone\)|cuju\ voucher\ benefit\ \(for\ staff\)|no\ cuju\ voucher\ benefit|no\ cuju\ voucher\ benefits|cuju\ voucher\ benefit\ policy|cuju\ voucher\ benefits\ policy|cuju\ voucher\ benefit\ policies|cuju\ voucher\ benefits–plan|cuju\ voucher\ benefits–plans|cuju\ voucher\ benefits–package|cuju\ voucher\ benefits–packages|cuju\ voucher\ benefits—program|cuju\ voucher\ benefits—programs|cuju\ voucher\ benefits—plan|cuju\ voucher\ benefits—plans|cuju\ voucher\ benefits—package|cuju\ voucher\ benefits—packages|cuju\ voucher\ benefit—plans|cuju\ voucher\ benefit—packages|cuju\ voucher\ benefit\-perk|cuju\ voucher\ benefit\-perks|cuju\ voucher\ benefits\-perk|cuju\ voucher\ benefit\-scheme|cuju\ voucher\ benefit\-schemes|cuju\ voucher\ benefit\-option|cuju\ voucher\ benefit\-options|cuju\ voucher\ benefit\-policy|cuju\ voucher\ benefit\-policies|cuju\ voucher\ benefit\-entitlement|cuju\ voucher\ benefit\-reimbursement|cuju\ voucher\ benefit\-stipend|cuju\ voucher\ benefit\-allowance|a\ cuju\ voucher\ benefit\ plan|a\ cuju\ voucher\ benefit\ plans|a\ cuju\ voucher\ benefit\ package|a\ cuju\ voucher\ benefit\ packages|a\ cuju\ voucher\ benefits\ plan|a\ cuju\ voucher\ benefits\ package|a\ cuju\ voucher\ benefit\ perk|a\ cuju\ voucher\ benefit\ scheme|a\ cuju\ voucher\ benefit\ policy|the\ cuju\ voucher\ benefit\ plan|the\ cuju\ voucher\ benefit\ package|the\ cuju\ voucher\ benefits\ plan|the\ cuju\ voucher\ benefits\ package|the\ cuju\ voucher\ benefit\ perk|the\ cuju\ voucher\ benefit\ scheme|cuju\ voucher\ benefit\ today|cuju\ voucher\ benefits\ today|cuju\ voucher\ benefit\ now|cuju\ voucher\ benefits\ now|cuju\ voucher\ benefit\ plan\ today|cuju\ voucher\ benefit\ program\ today|cuju\ voucher\ benefit\ of\ \$400|cuju\ voucher\ benefits\ of\ \$400|cuju\ voucher\ benefit\ worth\ \$400|cuju\ voucher\ benefits\ worth\ \$400|cuju\ voucher\ benefit\ up\ to\ \$400|cuju\ voucher\ benefits\ up\ to\ \$400|cuju\ voucher\ benefit\ of\ \$600|cuju\ voucher\ benefits\ of\ \$600|cuju\ voucher\ benefit\ worth\ \$600|cuju\ voucher\ benefits\ worth\ \$600|cuju\ voucher\ benefit\ up\ to\ \$600|cuju\ voucher\ benefits\ up\ to\ \$600|cuju\ voucher\ benefit\ of\ \$800|cuju\ voucher\ benefits\ of\ \$800|cuju\ voucher\ benefit\ worth\ \$800|cuju\ voucher\ benefits\ worth\ \$800|cuju\ voucher\ benefit\ up\ to\ \$800|cuju\ voucher\ benefits\ up\ to\ \$800|cuju\ voucher\ benefit\ for\ dads|cuju\ voucher\ benefits\ for\ dads|cuju\ voucher\ benefit\ for\ fathers|cuju\ voucher\ benefits\ for\ fathers|cuju\ voucher\ benefits\ for\ parents|cuju\ voucher\ benefit\ for\ crew|cuju\ voucher\ benefits\ for\ crew|cuju\ voucher\ benefit\ for\ aides|cuju\ voucher\ benefits\ for\ aides|cuju\ voucher\ benefit\ for\ temps|cuju\ voucher\ benefits\ for\ temps|cuju\ voucher\ benefit\ for\ helpers|cuju\ voucher\ benefits\ for\ helpers|cuju\ voucher\ benefit\ for\ apprentices|cuju\ voucher\ benefits\ for\ apprentices|cuju\ voucher\ benefit\ for\ applicants|cuju\ voucher\ benefits\ for\ applicants|cuju\ voucher\ benefit\ for\ candidates|cuju\ voucher\ benefits\ for\ candidates|cuju\ voucher\ benefit\ for\ executives|cuju\ voucher\ benefits\ for\ executives|cuju\ voucher\ benefit\ bonus|cuju\ voucher\ benefits\ bonus|cuju\ voucher\ benefit\ grant|cuju\ voucher\ benefits\ grant|cuju\ voucher\ benefit\ points|cuju\ voucher\ benefits\ points|cuju\ voucher\ benefit\ reward|cuju\ voucher\ benefits\ reward|cuju\ voucher\ benefit\ coverage|cuju\ voucher\ benefits\ coverage|cuju\ voucher\ benefit\ fund|cuju\ voucher\ benefits\ fund|cuju\ voucher\ benefit\ support|cuju\ voucher\ benefits\ support|additional\ cuju\ voucher\ benefit|additional\ cuju\ voucher\ benefits|extra\ cuju\ voucher\ benefit|extra\ cuju\ voucher\ benefits|cuju\ voucher\ benefit\ \$400|cuju\ voucher\ benefits\ \$400|cuju\ voucher\ benefit\ \$600|cuju\ voucher\ benefits\ \$600|cuju\ voucher\ benefit\ \$800|cuju\ voucher\ benefits\ \$800|cuju\ voucher\ benefit\ \$900|cuju\ voucher\ benefits\ \$900|cuju\ voucher\ benefit\ of\ \$900|cuju\ voucher\ benefits\ of\ \$900|cuju\ voucher\ benefit\ worth\ \$900|cuju\ voucher\ benefits\ worth\ \$900|cuju\ voucher\ benefit\ up\ to\ \$900|cuju\ voucher\ benefits\ up\ to\ \$900|cuju\ voucher\ benefit\ for\ moms|cuju\ voucher\ benefits\ for\ moms|cuju\ voucher\ benefit\ for\ mothers|cuju\ voucher\ benefits\ for\ mothers|cuju\ voucher\ benefit\ for\ kids|cuju\ voucher\ benefits\ for\ kids|cuju\ voucher\ benefit\ for\ children|cuju\ voucher\ benefits\ for\ children|cuju\ voucher\ benefit\ for\ seniors|cuju\ voucher\ benefits\ for\ seniors|cuju\ voucher\ benefit\ for\ retirees|cuju\ voucher\ benefits\ for\ retirees|cuju\ voucher\ benefit\ for\ veterans|cuju\ voucher\ benefits\ for\ veterans|cuju\ voucher\ benefit\ for\ spouses|cuju\ voucher\ benefits\ for\ spouses|cuju\ voucher\ benefit\ for\ partners|cuju\ voucher\ benefits\ for\ partners|cuju\ voucher\ benefit\ for\ families|cuju\ voucher\ benefits\ for\ families|cuju\ voucher\ benefit\ for\ dependents|cuju\ voucher\ benefits\ for\ dependents|cuju\ voucher\ benefit\ card|cuju\ voucher\ benefits\ card|cuju\ voucher\ benefit\ pass|cuju\ voucher\ benefits\ pass|cuju\ voucher\ benefit\ access|cuju\ voucher\ benefits\ access|cuju\ voucher\ benefit\ entry|cuju\ voucher\ benefits\ entry|cuju\ voucher\ benefit\ \$1000|cuju\ voucher\ benefits\ \$1000|cuju\ voucher\ benefit\ worth\ \$1000|cuju\ voucher\ benefits\ worth\ \$1000|cuju\ voucher\ benefit\ up\ to\ \$1000|cuju\ voucher\ benefits\ up\ to\ \$1000|cuju\ voucher\ benefit\ \$125|cuju\ voucher\ benefits\ \$125|cuju\ voucher\ benefit\ \$175|cuju\ voucher\ benefits\ \$175|cuju\ voucher\ benefit\ for\ grandparents|cuju\ voucher\ benefits\ for\ grandparents|cuju\ voucher\ benefit\ for\ toddlers|cuju\ voucher\ benefits\ for\ toddlers|cuju\ voucher\ benefit\ for\ infants|cuju\ voucher\ benefits\ for\ infants|cuju\ voucher\ benefit\ for\ babies|cuju\ voucher\ benefits\ for\ babies|cuju\ voucher\ benefit\ for\ teens|cuju\ voucher\ benefits\ for\ teens|cuju\ voucher\ benefit\ for\ teenagers|cuju\ voucher\ benefits\ for\ teenagers|cuju\ voucher\ benefit\ for\ adults|cuju\ voucher\ benefits\ for\ adults|cuju\ voucher\ benefit\ for\ women|cuju\ voucher\ benefits\ for\ women|cuju\ voucher\ benefit\ for\ men|cuju\ voucher\ benefits\ for\ men|cuju\ voucher\ benefit\ for\ girls|cuju\ voucher\ benefits\ for\ girls|cuju\ voucher\ benefit\ for\ boys|cuju\ voucher\ benefits\ for\ boys|cuju\ voucher\ benefit\ ticket|cuju\ voucher\ benefits\ ticket|cuju\ voucher\ benefits\ voucher|cuju\ voucher\ benefit\ membership|cuju\ voucher\ benefits\ membership|cuju\ voucher\ benefit\ subscription|cuju\ voucher\ benefits\ subscription|cuju\ voucher\ benefit\ \$1500|cuju\ voucher\ benefits\ \$1500|cuju\ voucher\ benefit\ worth\ \$1500|cuju\ voucher\ benefits\ worth\ \$1500|cuju\ voucher\ benefit\ up\ to\ \$1500|cuju\ voucher\ benefits\ up\ to\ \$1500|cuju\ voucher\ benefit\ \$225|cuju\ voucher\ benefits\ \$225|cuju\ voucher\ benefit\ \$275|cuju\ voucher\ benefits\ \$275|cuju\ voucher\ benefit\ is\ included|cuju\ voucher\ benefits\ are\ included|cuju\ voucher\ benefit\ is\ provided|cuju\ voucher\ benefits\ are\ provided|cuju\ voucher\ benefit\ \-\ included|cuju\ voucher\ benefits\ \-\ included|cuju\ voucher\ benefit\ \-\ provided|cuju\ voucher\ benefits\ \-\ provided|a\ monthly\ cuju\ voucher\ benefit|a\ monthly\ cuju\ voucher\ benefits|the\ monthly\ cuju\ voucher\ benefit|cuju\ voucher\ benefit\ per\ month|cuju\ voucher\ benefits\ per\ month|cuju\ voucher\ benefit\ per\ year|cuju\ voucher\ benefits\ per\ year|cuju\ voucher\ benefit\ \(worth\ \$100\)|cuju\ voucher\ benefits\ \(worth\ \$100\)|cuju\ voucher\ benefit\ \&\ more|cuju\ voucher\ benefits\ \&\ more|cuju\ voucher\ benefit\ from\ day\ one|cuju\ voucher\ benefits\ from\ day\ one|cuju\ voucher\ benefit\ for\ every\ employee|cuju\ voucher\ benefits\ for\ every\ employee|cuju\ voucher\ benefit\ for\ each\ employee|cuju\ voucher\ benefits\ for\ each\ employee|cuju\ voucher\ benefit\ for\ every\ worker|cuju\ voucher\ benefits\ for\ every\ worker|cuju\ voucher\ benefit\ for\ each\ worker|cuju\ voucher\ benefits\ for\ each\ worker|cuju\ voucher\ benefit\ for\ employee|cuju\ voucher\ benefits\ for\ employee|cuju\ voucher\ benefit\ for\ worker|cuju\ voucher\ benefits\ for\ worker|cuju\ voucher\ benefit\ for\ all\ the\ staff|cuju\ voucher\ benefits\ for\ all\ the\ staff|cuju\ voucher\ benefit\ for\ all\ the\ employees|cuju\ voucher\ benefits\ for\ all\ the\ employees|cuju\ voucher\ benefit\ perks|cuju\ voucher\ benefits\ perks|cuju\ voucher\ benefit\ weekly|cuju\ voucher\ benefits\ weekly|cuju\ voucher\ benefit\ \$700|cuju\ voucher\ benefits\ \$700|cuju\ voucher\ benefit\ \$500|cuju\ voucher\ benefits\ \$500|cuju\ voucher\ benefit\ worth\ \$950|cuju\ voucher\ benefits\ worth\ \$950|cuju\ voucher\ benefit\ worth\ \$700|cuju\ voucher\ benefits\ worth\ \$700|cuju\ voucher\ benefit\ up\ to\ \$700|cuju\ voucher\ benefits\ up\ to\ \$700|cuju\ voucher\ benefit\ for\ sons|cuju\ voucher\ benefits\ for\ sons|cuju\ voucher\ benefit\ for\ daughters|cuju\ voucher\ benefits\ for\ daughters|cuju\ voucher\ benefit\ for\ siblings|cuju\ voucher\ benefits\ for\ siblings|cuju\ voucher\ benefit\ for\ brothers|cuju\ voucher\ benefits\ for\ brothers|cuju\ voucher\ benefit\ for\ sisters|cuju\ voucher\ benefits\ for\ sisters|cuju\ voucher\ benefit\ for\ husbands|cuju\ voucher\ benefits\ for\ husbands|cuju\ voucher\ benefit\ for\ wives|cuju\ voucher\ benefits\ for\ wives|cuju\ voucher\ benefit\ for\ grandchildren|cuju\ voucher\ benefits\ for\ grandchildren|cuju\ voucher\ benefit\ for\ nieces|cuju\ voucher\ benefits\ for\ nieces|cuju\ voucher\ benefit\ for\ nephews|cuju\ voucher\ benefits\ for\ nephews|cuju\ voucher\ benefit\ for\ uncles|cuju\ voucher\ benefits\ for\ uncles|cuju\ voucher\ benefit\ for\ aunts|cuju\ voucher\ benefits\ for\ aunts|cuju\ voucher\ benefit\ for\ cousins|cuju\ voucher\ benefits\ for\ cousins|cuju\ voucher\ benefit\ wallet|cuju\ voucher\ benefits\ wallet|cuju\ voucher\ benefit\ gift|cuju\ voucher\ benefits\ gift|cuju\ voucher\ benefit\ coupon|cuju\ voucher\ benefits\ coupon|cuju\ voucher\ benefit\ deal|cuju\ voucher\ benefits\ deal|cuju\ voucher\ benefit\ credit\ card|cuju\ voucher\ benefits\ credit\ card|cuju\ voucher\ benefit\ gift\ card|cuju\ voucher\ benefits\ gift\ card|cuju\ voucher\ benefit\ \$2000|cuju\ voucher\ benefits\ \$2000|cuju\ voucher\ benefit\ worth\ \$2000|cuju\ voucher\ benefits\ worth\ \$2000|cuju\ voucher\ benefit\ up\ to\ \$2000|cuju\ voucher\ benefits\ up\ to\ \$2000|cuju\ voucher\ benefit\ \$325|cuju\ voucher\ benefits\ \$325|cuju\ voucher\ benefit\ \$375|cuju\ voucher\ benefits\ \$375|cuju\ voucher\ benefit…|cuju\ voucher\ benefits…|cuju\ voucher\ benefit\ …|cuju\ voucher\ benefits\ …|cuju\ voucher\ benefit\-|cuju\ voucher\ benefits\-|cuju\ voucher\ benefit\ \-|cuju\ voucher\ benefits\ \-|cuju\ voucher\ benefit–|cuju\ voucher\ benefits–|cuju\ voucher\ benefit—|cuju\ voucher\ benefits—|cuju\ voucher\ benefit\ wallet\ for\ employees|cuju\ voucher\ benefits\ wallet\ for\ employees|cuju\ voucher\ benefit\ wallet\ for\ staff|cuju\ voucher\ benefits\ wallet\ for\ staff|cuju\ voucher\ benefit\ for\ in\-laws|cuju\ voucher\ benefits\ for\ in\-laws|cuju\ voucher\ benefit\ for\ stepchildren|cuju\ voucher\ benefits\ for\ stepchildren|cuju\ voucher\ benefit\ for\ stepkids|cuju\ voucher\ benefits\ for\ stepkids|cuju\ voucher\ benefit\ for\ foster\ children|cuju\ voucher\ benefits\ for\ foster\ children|cuju\ voucher\ benefit\ for\ adopted\ children|cuju\ voucher\ benefits\ for\ adopted\ children|cuju\ voucher\ benefit\ for\ godchildren|cuju\ voucher\ benefits\ for\ godchildren|cuju\ voucher\ benefit\ for\ grandsons|cuju\ voucher\ benefits\ for\ grandsons|cuju\ voucher\ benefit\ for\ granddaughters|cuju\ voucher\ benefits\ for\ granddaughters|cuju\ voucher\ benefit\ for\ great\-grandchildren|cuju\ voucher\ benefits\ for\ great\-grandchildren|cuju\ voucher\ benefit\ for\ parents\-in\-law|cuju\ voucher\ benefits\ for\ parents\-in\-law|cuju\ voucher\ benefit\ for\ mothers\-in\-law|cuju\ voucher\ benefits\ for\ mothers\-in\-law|cuju\ voucher\ benefit\ for\ fathers\-in\-law|cuju\ voucher\ benefits\ for\ fathers\-in\-law|cuju\ voucher\ benefit\ for\ sisters\-in\-law|cuju\ voucher\ benefits\ for\ sisters\-in\-law|cuju\ voucher\ benefit\ for\ brothers\-in\-law|cuju\ voucher\ benefits\ for\ brothers\-in\-law|cuju\ voucher\ benefit\ check|cuju\ voucher\ benefits\ check|cuju\ voucher\ benefit\ payout|cuju\ voucher\ benefits\ payout|cuju\ voucher\ benefit\ app|cuju\ voucher\ benefits\ app|cuju\ voucher\ benefit\ portal|cuju\ voucher\ benefits\ portal|cuju\ voucher\ benefit\ account|cuju\ voucher\ benefits\ account|cuju\ voucher\ benefit\ balance|cuju\ voucher\ benefits\ balance|cuju\ voucher\ benefit\ \$2500|cuju\ voucher\ benefits\ \$2500|cuju\ voucher\ benefit\ worth\ \$2500|cuju\ voucher\ benefits\ worth\ \$2500|cuju\ voucher\ benefit\ up\ to\ \$2500|cuju\ voucher\ benefits\ up\ to\ \$2500|cuju\ voucher\ benefit\ \$100|cuju\ voucher\ benefits\ \$100|cuju\ voucher\ benefit\ \$425|cuju\ voucher\ benefits\ \$425|cuju\ voucher\ benefit\ \$475|cuju\ voucher\ benefits\ \$475|cuju\ voucher\ benefit\ each\ month|cuju\ voucher\ benefits\ each\ month|cuju\ voucher\ benefit\ every\ month|cuju\ voucher\ benefits\ every\ month|cuju\ voucher\ benefit\ each\ year|cuju\ voucher\ benefits\ each\ year|cuju\ voucher\ benefit\ every\ year|cuju\ voucher\ benefits\ every\ year|cuju\ voucher\ benefit\ each\ week|cuju\ voucher\ benefits\ each\ week|cuju\ voucher\ benefit\ every\ week|cuju\ voucher\ benefits\ every\ week|cuju\ voucher\ benefit\ each\ day|cuju\ voucher\ benefits\ each\ day|cuju\ voucher\ benefit\ every\ day|cuju\ voucher\ benefits\ every\ day|cuju\ voucher\ benefit\ per\ week|cuju\ voucher\ benefits\ per\ week|cuju\ voucher\ benefit\ per\ day|cuju\ voucher\ benefits\ per\ day|cuju\ voucher\ benefit;|cuju\ voucher\ benefits;|cuju\ voucher\ benefit,|cuju\ voucher\ benefits,|cuju\ voucher\ benefit\ check\ for\ employees|cuju\ voucher\ benefits\ check\ for\ employees|cuju\ voucher\ benefit\ account\ for\ staff|cuju\ voucher\ benefits\ account\ for\ staff|free\ cuju\ voucher\ benefits\ for\ all\ staff|free\ cuju\ voucher\ benefit\ for\ all\ employees|free\ cuju\ voucher\ benefits\ for\ all\ employees|free\ cuju\ voucher\ benefits\ for\ team|free\ cuju\ voucher\ benefit\ for\ volunteers|free\ cuju\ voucher\ benefits\ for\ volunteers|free\ cuju\ voucher\ benefit\ for\ workers|free\ cuju\ voucher\ benefits\ for\ workers|free\ cuju\ voucher\ benefit\ for\ everyone|free\ cuju\ voucher\ benefits\ for\ everyone|free\ cuju\ voucher\ benefit\ for\ team\ members|free\ cuju\ voucher\ benefits\ for\ team\ members|free\ cuju\ voucher\ benefit\ for\ colleagues|free\ cuju\ voucher\ benefits\ for\ colleagues|includes\ cuju\ voucher\ benefit\ for\ staff|includes\ cuju\ voucher\ benefits\ for\ staff|includes\ cuju\ voucher\ benefit\ for\ employees|includes\ cuju\ voucher\ benefits\ for\ employees|includes\ cuju\ voucher\ benefit\ for\ all\ staff|includes\ cuju\ voucher\ benefits\ for\ all\ staff|includes\ cuju\ voucher\ benefit\ for\ all\ employees|includes\ cuju\ voucher\ benefits\ for\ all\ employees|includes\ cuju\ voucher\ benefit\ for\ team|includes\ cuju\ voucher\ benefits\ for\ team|includes\ cuju\ voucher\ benefit\ for\ volunteers|includes\ cuju\ voucher\ benefits\ for\ volunteers|includes\ cuju\ voucher\ benefit\ for\ workers|includes\ cuju\ voucher\ benefits\ for\ workers|includes\ cuju\ voucher\ benefit\ for\ everyone|includes\ cuju\ voucher\ benefits\ for\ everyone|includes\ cuju\ voucher\ benefit\ for\ team\ members|includes\ cuju\ voucher\ benefits\ for\ team\ members|includes\ cuju\ voucher\ benefit\ for\ colleagues|includes\ cuju\ voucher\ benefits\ for\ colleagues|with\ cuju\ voucher\ benefit\ for\ staff|with\ cuju\ voucher\ benefits\ for\ staff|with\ cuju\ voucher\ benefit\ for\ employees|with\ cuju\ voucher\ benefits\ for\ employees|with\ cuju\ voucher\ benefit\ for\ all\ staff|with\ cuju\ voucher\ benefits\ for\ all\ staff|with\ cuju\ voucher\ benefit\ for\ all\ employees|with\ cuju\ voucher\ benefits\ for\ all\ employees|with\ cuju\ voucher\ benefit\ for\ team|with\ cuju\ voucher\ benefits\ for\ team|with\ cuju\ voucher\ benefit\ for\ volunteers|with\ cuju\ voucher\ benefits\ for\ volunteers|with\ cuju\ voucher\ benefit\ for\ workers|with\ cuju\ voucher\ benefits\ for\ workers|with\ cuju\ voucher\ benefit\ for\ everyone|with\ cuju\ voucher\ benefits\ for\ everyone|with\ cuju\ voucher\ benefit\ for\ team\ members|with\ cuju\ voucher\ benefits\ for\ team\ members|with\ cuju\ voucher\ benefit\ for\ colleagues|with\ cuju\ voucher\ benefits\ for\ colleagues|our\ cuju\ voucher\ benefits\ for\ employees|our\ cuju\ voucher\ benefit\ for\ all\ staff|our\ cuju\ voucher\ benefits\ for\ all\ staff|our\ cuju\ voucher\ benefit\ for\ all\ employees|our\ cuju\ voucher\ benefits\ for\ all\ employees|our\ cuju\ voucher\ benefits\ for\ team|our\ cuju\ voucher\ benefit\ for\ volunteers|our\ cuju\ voucher\ benefits\ for\ volunteers|our\ cuju\ voucher\ benefit\ for\ workers|our\ cuju\ voucher\ benefits\ for\ workers|our\ cuju\ voucher\ benefit\ for\ everyone|our\ cuju\ voucher\ benefits\ for\ everyone|our\ cuju\ voucher\ benefit\ for\ team\ members|our\ cuju\ voucher\ benefits\ for\ team\ members|our\ cuju\ voucher\ benefit\ for\ colleagues|our\ cuju\ voucher\ benefits\ for\ colleagues|your\ cuju\ voucher\ benefits\ for\ staff|your\ cuju\ voucher\ benefit\ for\ employees|your\ cuju\ voucher\ benefits\ for\ employees|your\ cuju\ voucher\ benefit\ for\ all\ staff|your\ cuju\ voucher\ benefits\ for\ all\ staff|your\ cuju\ voucher\ benefit\ for\ all\ employees|your\ cuju\ voucher\ benefits\ for\ all\ employees|your\ cuju\ voucher\ benefit\ for\ team|your\ cuju\ voucher\ benefits\ for\ team|your\ cuju\ voucher\ benefit\ for\ volunteers|your\ cuju\ voucher\ benefits\ for\ volunteers|your\ cuju\ voucher\ benefit\ for\ workers|your\ cuju\ voucher\ benefits\ for\ workers|your\ cuju\ voucher\ benefit\ for\ everyone|your\ cuju\ voucher\ benefits\ for\ everyone|your\ cuju\ voucher\ benefit\ for\ team\ members|your\ cuju\ voucher\ benefits\ for\ team\ members|your\ cuju\ voucher\ benefit\ for\ colleagues|your\ cuju\ voucher\ benefits\ for\ colleagues|cuju\ voucher\ benefit\ for\ widows|cuju\ voucher\ benefits\ for\ widows|cuju\ voucher\ benefit\ for\ widowers|cuju\ voucher\ benefits\ for\ widowers|cuju\ voucher\ benefit\ for\ orphans|cuju\ voucher\ benefits\ for\ orphans|cuju\ voucher\ benefit\ for\ foster\ parents|cuju\ voucher\ benefits\ for\ foster\ parents|cuju\ voucher\ benefit\ for\ single\ parents|cuju\ voucher\ benefits\ for\ single\ parents|cuju\ voucher\ benefit\ for\ new\ parents|cuju\ voucher\ benefits\ for\ new\ parents|cuju\ voucher\ benefit\ for\ expecting\ mothers|cuju\ voucher\ benefits\ for\ expecting\ mothers|cuju\ voucher\ benefit\ for\ pregnant\ women|cuju\ voucher\ benefits\ for\ pregnant\ women|cuju\ voucher\ benefit\ helpline|cuju\ voucher\ benefits\ helpline|cuju\ voucher\ benefit\ hotline|cuju\ voucher\ benefits\ hotline|cuju\ voucher\ benefit\ center|cuju\ voucher\ benefits\ center|cuju\ voucher\ benefit\ centre|cuju\ voucher\ benefits\ centre|cuju\ voucher\ benefit\ office|cuju\ voucher\ benefits\ office|cuju\ voucher\ benefit\ desk|cuju\ voucher\ benefits\ desk|cuju\ voucher\ benefit\ line|cuju\ voucher\ benefits\ line|cuju\ voucher\ benefit\ \$3000|cuju\ voucher\ benefits\ \$3000|cuju\ voucher\ benefit\ worth\ \$3000|cuju\ voucher\ benefits\ worth\ \$3000|cuju\ voucher\ benefit\ up\ to\ \$3000|cuju\ voucher\ benefits\ up\ to\ \$3000|cuju\ voucher\ benefit\ \$525|cuju\ voucher\ benefits\ \$525|cuju\ voucher\ benefit\ \$575|cuju\ voucher\ benefits\ \$575|cuju\ voucher\ benefit\ twice\ a\ month|cuju\ voucher\ benefits\ twice\ a\ month|cuju\ voucher\ benefit\ twice\ a\ year|cuju\ voucher\ benefits\ twice\ a\ year|cuju\ voucher\ benefit\ once\ a\ month|cuju\ voucher\ benefits\ once\ a\ month|cuju\ voucher\ benefit\ once\ a\ year|cuju\ voucher\ benefits\ once\ a\ year|cuju\ voucher\ benefit\.\.|cuju\ voucher\ benefits\.\.|free\ cuju\-voucher\ benefit|free\ cuju\-voucher\ benefits|includes\ cuju\-voucher\ benefit|includes\ cuju\-voucher\ benefits|with\ cuju\-voucher\ benefit|with\ cuju\-voucher\ benefits|our\ cuju\-voucher\ benefit|our\ cuju\-voucher\ benefits|your\ cuju\-voucher\ benefit|your\ cuju\-voucher\ benefits|a\ cuju\-voucher\ benefits|the\ cuju\-voucher\ benefit|monthly\ cuju\-voucher\ benefit|monthly\ cuju\-voucher\ benefits|annual\ cuju\-voucher\ benefit|annual\ cuju\-voucher\ benefits|generous\ cuju\-voucher\ benefit|generous\ cuju\-voucher\ benefits|paid\ cuju\-voucher\ benefit|paid\ cuju\-voucher\ benefits|cuju\-voucher\ benefits\ for\ employees|cuju\-voucher\ benefits\ for\ all\ staff|cuju\-voucher\ benefits\ for\ all\ employees|cuju\-voucher\ benefits\ for\ team|cuju\-voucher\ benefit\ for\ volunteers|cuju\-voucher\ benefits\ for\ volunteers|cuju\-voucher\ benefit\ for\ workers|cuju\-voucher\ benefits\ for\ workers|cuju\-voucher\ benefit\ for\ everyone|cuju\-voucher\ benefits\ for\ everyone|cuju\-voucher\ benefit\ for\ team\ members|cuju\-voucher\ benefits\ for\ team\ members|cuju\-voucher\ benefit\ for\ colleagues|cuju\-voucher\ benefits\ for\ colleagues|cuju\-voucher\ benefit\ for\ contractors|cuju\-voucher\ benefits\ for\ contractors|cuju\-voucher\ benefit\ for\ interns|cuju\-voucher\ benefits\ for\ interns|cuju\-voucher\ benefit\ package|cuju\-voucher\ benefits\ package|cuju\-voucher\ benefit\ scheme|cuju\-voucher\ benefits\ scheme|cuju\-voucher\ benefit\ policy|cuju\-voucher\ benefits\ policy|cuju\-voucher\ benefit\ perk|cuju\-voucher\ benefits\ perk|cuju\-voucher\ benefit\ options|cuju\-voucher\ benefits\ options|cuju\ voucher\ benefit\ \$3500|cuju\ voucher\ benefits\ \$3500|cuju\ voucher\ benefit\ worth\ \$3500|cuju\ voucher\ benefits\ worth\ \$3500|cuju\ voucher\ benefit\ up\ to\ \$3500|cuju\ voucher\ benefits\ up\ to\ \$3500|cuju\ voucher\ benefit\ \$625|cuju\ voucher\ benefits\ \$625|cuju\ voucher\ benefit\ \$675|cuju\ voucher\ benefits\ \$675|cuju\ voucher\ benefit\ for\ stepparents|cuju\ voucher\ benefits\ for\ stepparents|cuju\ voucher\ benefit\ for\ stepmothers|cuju\ voucher\ benefits\ for\ stepmothers|cuju\ voucher\ benefit\ for\ stepfathers|cuju\ voucher\ benefits\ for\ stepfathers|cuju\ voucher\ benefit\ for\ godparents|cuju\ voucher\ benefits\ for\ godparents|cuju\ voucher\ benefit\ for\ godmothers|cuju\ voucher\ benefits\ for\ godmothers|cuju\ voucher\ benefit\ for\ godfathers|cuju\ voucher\ benefits\ for\ godfathers|cuju\ voucher\ benefit\ for\ boyfriends|cuju\ voucher\ benefits\ for\ boyfriends|cuju\ voucher\ benefit\ for\ girlfriends|cuju\ voucher\ benefits\ for\ girlfriends|cuju\ voucher\ benefit\ marketplace|cuju\ voucher\ benefits\ marketplace|cuju\ voucher\ benefit\ store|cuju\ voucher\ benefits\ store|cuju\ voucher\ benefit\ shop|cuju\ voucher\ benefits\ shop|cuju\ voucher\ benefit\ catalog|cuju\ voucher\ benefits\ catalog|cuju\ voucher\ benefit\ catalogue|cuju\ voucher\ benefits\ catalogue|cuju\ voucher\ benefit\ directory|cuju\ voucher\ benefits\ directory|cuju\ voucher\ benefit\ guide|cuju\ voucher\ benefits\ guide|cuju\ voucher\ benefit\ handbook|cuju\ voucher\ benefits\ handbook|cuju\ voucher\ benefit\ every\ other\ month|cuju\ voucher\ benefits\ every\ other\ month|cuju\ voucher\ benefit\ every\ other\ year|cuju\ voucher\ benefits\ every\ other\ year|cuju\ voucher\ benefit\ every\ other\ week|cuju\ voucher\ benefits\ every\ other\ week|cuju\ voucher\ benefit\ twice\ weekly|cuju\ voucher\ benefits\ twice\ weekly|cuju\ voucher\ benefit\ twice\ monthly|cuju\ voucher\ benefits\ twice\ monthly|cuju\ voucher\ benefit\ twice\ yearly|cuju\ voucher\ benefits\ twice\ yearly|cuju\ voucher\ benefit\ once\ weekly|cuju\ voucher\ benefits\ once\ weekly|cuju\ voucher\ benefits\.\.\.|"cuju\ voucher\ benefit"|"cuju\ voucher\ benefits"|'cuju\ voucher\ benefit'|'cuju\ voucher\ benefits'|“cuju\ voucher\ benefit”|“cuju\ voucher\ benefits”|‘cuju\ voucher\ benefit’|‘cuju\ voucher\ benefits’|\[cuju\ voucher\ benefit\]|\[cuju\ voucher\ benefits\]|\{cuju\ voucher\ benefit\}|\{cuju\ voucher\ benefits\}|«cuju\ voucher\ benefit»|«cuju\ voucher\ benefits»|\(cuju\ voucher\ benefit|\(cuju\ voucher\ benefits|\[cuju\ voucher\ benefit|\[cuju\ voucher\ benefits|cuju​\ voucher\ benefit|cuju​\ voucher\ benefits|cuju\ voucher\ bene​fit|cuju\ voucher\ bene​fits|cuju‌\ voucher\ benefit|cuju‌\ voucher\ benefits|cuju\ voucher\ bene‌fit|cuju\ voucher\ bene‌fits|cuju‍\ voucher\ benefit|cuju‍\ voucher\ benefits|cuju\ voucher\ bene‍fit|cuju\ voucher\ bene‍fits|cuju­\ voucher\ benefit|cuju­\ voucher\ benefits|cuju\ voucher\ bene­fit|cuju\ voucher\ bene­fits|cuju⁠\ voucher\ benefit|cuju⁠\ voucher\ benefits|cuju\ voucher\ bene⁠fit|cuju\ voucher\ bene⁠fits|cuju﻿\ voucher\ benefit|cuju﻿\ voucher\ benefits|cuju\ voucher\ bene﻿fit|cuju\ voucher\ bene﻿fits|cuju\ voucher\ benefit\ \&\ perks|cuju\ voucher\ benefits\ \&\ perks|cuju\ voucher\ benefit\ \+\ perks|cuju\ voucher\ benefits\ \+\ perks|cuju\ voucher\ benefit\ \&\ benefits|cuju\ voucher\ benefits\ \&\ benefits|cuju\ voucher\ benefit\ \+\ benefits|cuju\ voucher\ benefits\ \+\ benefits|cuju\ voucher\ benefit\ \&\ extras|cuju\ voucher\ benefits\ \&\ extras|cuju\ voucher\ benefit\ \+\ extras|cuju\ voucher\ benefits\ \+\ extras|plus\ cuju\ voucher\ benefit|plus\ cuju\ voucher\ benefits|plus\ cuju\ voucher\ benefit\ program|plus\ cuju\ voucher\ benefits\ program|also\ cuju\ voucher\ benefit|also\ cuju\ voucher\ benefits|also\ cuju\ voucher\ benefit\ program|also\ cuju\ voucher\ benefits\ program|our\ cuju\ voucher\ benefit\ scheme|our\ cuju\ voucher\ benefits\ scheme|our\ cuju\ voucher\ benefit\ perk|our\ cuju\ voucher\ benefits\ perk|your\ cuju\ voucher\ benefits\ program|your\ cuju\ voucher\ benefits\ plan|your\ cuju\ voucher\ benefit\ package|your\ cuju\ voucher\ benefits\ package|your\ cuju\ voucher\ benefit\ scheme|your\ cuju\ voucher\ benefits\ scheme|your\ cuju\ voucher\ benefit\ perk|your\ cuju\ voucher\ benefits\ perk|the\ cuju\ voucher\ benefits\ program|the\ cuju\ voucher\ benefits\ scheme|the\ cuju\ voucher\ benefits\ perk|a\ cuju\ voucher\ benefits\ scheme|a\ cuju\ voucher\ benefits\ perk|free\ cuju\ voucher\ benefit\ package|free\ cuju\ voucher\ benefits\ package|free\ cuju\ voucher\ benefit\ scheme|free\ cuju\ voucher\ benefits\ scheme|free\ cuju\ voucher\ benefit\ perk|free\ cuju\ voucher\ benefits\ perk|staff\ cuju\ voucher\ benefits\ program|staff\ cuju\ voucher\ benefit\ plan|staff\ cuju\ voucher\ benefits\ plan|staff\ cuju\ voucher\ benefit\ package|staff\ cuju\ voucher\ benefits\ package|staff\ cuju\ voucher\ benefit\ scheme|staff\ cuju\ voucher\ benefits\ scheme|staff\ cuju\ voucher\ benefit\ perk|staff\ cuju\ voucher\ benefits\ perk|employee\ cuju\ voucher\ benefits\ plan|employee\ cuju\ voucher\ benefit\ package|employee\ cuju\ voucher\ benefits\ package|employee\ cuju\ voucher\ benefit\ scheme|employee\ cuju\ voucher\ benefits\ scheme|employee\ cuju\ voucher\ benefit\ perk|employee\ cuju\ voucher\ benefits\ perk|monthly\ cuju\ voucher\ benefit\ scheme|monthly\ cuju\ voucher\ benefits\ scheme|monthly\ cuju\ voucher\ benefit\ perk|monthly\ cuju\ voucher\ benefits\ perk|annual\ cuju\ voucher\ benefits\ program|annual\ cuju\ voucher\ benefits\ plan|annual\ cuju\ voucher\ benefits\ package|annual\ cuju\ voucher\ benefit\ scheme|annual\ cuju\ voucher\ benefits\ scheme|annual\ cuju\ voucher\ benefit\ perk|annual\ cuju\ voucher\ benefits\ perk|generous\ cuju\ voucher\ benefits\ plan|generous\ cuju\ voucher\ benefits\ package|generous\ cuju\ voucher\ benefit\ scheme|generous\ cuju\ voucher\ benefits\ scheme|generous\ cuju\ voucher\ benefit\ perk|generous\ cuju\ voucher\ benefits\ perk|paid\ cuju\ voucher\ benefit\ program|paid\ cuju\ voucher\ benefits\ program|paid\ cuju\ voucher\ benefit\ plan|paid\ cuju\ voucher\ benefits\ plan|paid\ cuju\ voucher\ benefit\ package|paid\ cuju\ voucher\ benefits\ package|paid\ cuju\ voucher\ benefit\ scheme|paid\ cuju\ voucher\ benefits\ scheme|paid\ cuju\ voucher\ benefit\ perk|paid\ cuju\ voucher\ benefits\ perk|includes\ cuju\ voucher\ benefits\ program|includes\ cuju\ voucher\ benefit\ plan|includes\ cuju\ voucher\ benefits\ plan|includes\ cuju\ voucher\ benefit\ package|includes\ cuju\ voucher\ benefits\ package|includes\ cuju\ voucher\ benefit\ scheme|includes\ cuju\ voucher\ benefits\ scheme|includes\ cuju\ voucher\ benefit\ perk|includes\ cuju\ voucher\ benefits\ perk|with\ cuju\ voucher\ benefit\ program|with\ cuju\ voucher\ benefits\ program|with\ cuju\ voucher\ benefit\ plan|with\ cuju\ voucher\ benefits\ plan|with\ cuju\ voucher\ benefit\ package|with\ cuju\ voucher\ benefits\ package|with\ cuju\ voucher\ benefit\ scheme|with\ cuju\ voucher\ benefits\ scheme|with\ cuju\ voucher\ benefit\ perk|with\ cuju\ voucher\ benefits\ perk|cuju\ voucher\ benefit\ for\ fiances|cuju\ voucher\ benefits\ for\ fiances|cuju\ voucher\ benefit\ for\ fiancees|cuju\ voucher\ benefits\ for\ fiancees|cuju\ voucher\ benefit\ for\ roommates|cuju\ voucher\ benefits\ for\ roommates|cuju\ voucher\ benefit\ for\ housemates|cuju\ voucher\ benefits\ for\ housemates|cuju\ voucher\ benefit\ for\ neighbors|cuju\ voucher\ benefits\ for\ neighbors|cuju\ voucher\ benefit\ for\ neighbours|cuju\ voucher\ benefits\ for\ neighbours|cuju\ voucher\ benefit\ for\ guests|cuju\ voucher\ benefits\ for\ guests|cuju\ voucher\ benefit\ for\ visitors|cuju\ voucher\ benefits\ for\ visitors|cuju\ voucher\ benefit\ lounge|cuju\ voucher\ benefits\ lounge|cuju\ voucher\ benefit\ room|cuju\ voucher\ benefits\ room|cuju\ voucher\ benefit\ space|cuju\ voucher\ benefits\ space|cuju\ voucher\ benefit\ area|cuju\ voucher\ benefits\ area|cuju\ voucher\ benefit\ zone|cuju\ voucher\ benefits\ zone|cuju\ voucher\ benefit\ corner|cuju\ voucher\ benefits\ corner|cuju\ voucher\ benefit\ hub|cuju\ voucher\ benefits\ hub|cuju\ voucher\ benefit\ club|cuju\ voucher\ benefits\ club|cuju\ voucher\ benefit\ \$4000|cuju\ voucher\ benefits\ \$4000|cuju\ voucher\ benefit\ worth\ \$4000|cuju\ voucher\ benefits\ worth\ \$4000|cuju\ voucher\ benefit\ up\ to\ \$4000|cuju\ voucher\ benefits\ up\ to\ \$4000|cuju\ voucher\ benefit\ \$725|cuju\ voucher\ benefits\ \$725|cuju\ voucher\ benefit\ \$775|cuju\ voucher\ benefits\ \$775|cuju\ voucher\ benefit\ every\ fortnight|cuju\ voucher\ benefits\ every\ fortnight|cuju\ voucher\ benefit\ fortnightly|cuju\ voucher\ benefits\ fortnightly|cuju\ voucher\ benefit\ biweekly|cuju\ voucher\ benefits\ biweekly|cuju\ voucher\ benefit\ every\ two\ weeks|cuju\ voucher\ benefits\ every\ two\ weeks|cuju\ voucher\ benefit\ every\ two\ months|cuju\ voucher\ benefits\ every\ two\ months|cuju\ voucher\ benefit\~|cuju\ voucher\ benefits\~|cuju\ voucher\ benefit\*|cuju\ voucher\ benefits\*|cuju\ voucher\ benefit\ for\ landlords|cuju\ voucher\ benefits\ for\ landlords|cuju\ voucher\ benefit\ for\ landladies|cuju\ voucher\ benefits\ for\ landladies|cuju\ voucher\ benefit\ for\ tenants|cuju\ voucher\ benefits\ for\ tenants|cuju\ voucher\ benefit\ for\ renters|cuju\ voucher\ benefits\ for\ renters|cuju\ voucher\ benefit\ for\ homeowners|cuju\ voucher\ benefits\ for\ homeowners|cuju\ voucher\ benefit\ for\ residents|cuju\ voucher\ benefits\ for\ residents|cuju\ voucher\ benefit\ for\ occupants|cuju\ voucher\ benefits\ for\ occupants|cuju\ voucher\ benefit\ for\ dwellers|cuju\ voucher\ benefits\ for\ dwellers|cuju\ voucher\ benefit\ for\ lodgers|cuju\ voucher\ benefits\ for\ lodgers|cuju\ voucher\ benefit\ for\ boarders|cuju\ voucher\ benefits\ for\ boarders|cuju\ voucher\ benefit\ arena|cuju\ voucher\ benefits\ arena|cuju\ voucher\ benefit\ stadium|cuju\ voucher\ benefits\ stadium|cuju\ voucher\ benefit\ venue|cuju\ voucher\ benefits\ venue|cuju\ voucher\ benefit\ campus|cuju\ voucher\ benefits\ campus|cuju\ voucher\ benefit\ facility|cuju\ voucher\ benefits\ facility|cuju\ voucher\ benefit\ complex|cuju\ voucher\ benefits\ complex|cuju\ voucher\ benefit\ pavilion|cuju\ voucher\ benefits\ pavilion|cuju\ voucher\ benefit\ terrace|cuju\ voucher\ benefits\ terrace|cuju\ voucher\ benefit\ balcony|cuju\ voucher\ benefits\ balcony|cuju\ voucher\ benefit\ deck|cuju\ voucher\ benefits\ deck|cuju\ voucher\ benefit\ patio|cuju\ voucher\ benefits\ patio|cuju\ voucher\ benefit\ \$4500|cuju\ voucher\ benefits\ \$4500|cuju\ voucher\ benefit\ worth\ \$4500|cuju\ voucher\ benefits\ worth\ \$4500|cuju\ voucher\ benefit\ up\ to\ \$4500|cuju\ voucher\ benefits\ up\ to\ \$4500|cuju\ voucher\ benefit\ \$825|cuju\ voucher\ benefits\ \$825|cuju\ voucher\ benefit\ \$875|cuju\ voucher\ benefits\ \$875|cuju\ voucher\ benefit\ each\ quarter|cuju\ voucher\ benefits\ each\ quarter|cuju\ voucher\ benefit\ per\ quarter|cuju\ voucher\ benefits\ per\ quarter|cuju\ voucher\ benefit\ every\ semester|cuju\ voucher\ benefits\ every\ semester|cuju\ voucher\ benefit\ each\ semester|cuju\ voucher\ benefits\ each\ semester|cuju\ voucher\ benefit\ per\ semester|cuju\ voucher\ benefits\ per\ semester|cuju\ voucher\ benefit\ every\ trimester|cuju\ voucher\ benefits\ every\ trimester|cuju\ voucher\ benefit\^|cuju\ voucher\ benefits\^|cuju\ voucher\ benefit\#|cuju\ voucher\ benefits\#|cuju\ voucher\ benefit@|cuju\ voucher\ benefits@|•cuju\ voucher\ benefit|•cuju\ voucher\ benefits|\*\ cuju\ voucher\ benefit|\*\ cuju\ voucher\ benefits|>\ cuju\ voucher\ benefit|>\ cuju\ voucher\ benefits|—\ cuju\ voucher\ benefit|—\ cuju\ voucher\ benefits|–\ cuju\ voucher\ benefit|–\ cuju\ voucher\ benefits|enjoy\ cuju\ voucher\ benefit|enjoy\ cuju\ voucher\ benefits|enjoy\ cuju\ voucher\ benefit\ program|enjoy\ cuju\ voucher\ benefits\ program|get\ cuju\ voucher\ benefit|get\ cuju\ voucher\ benefits|get\ cuju\ voucher\ benefit\ program|get\ cuju\ voucher\ benefits\ program|receive\ cuju\ voucher\ benefit|receive\ cuju\ voucher\ benefits|receive\ cuju\ voucher\ benefit\ program|receive\ cuju\ voucher\ benefits\ program|offering\ cuju\ voucher\ benefit|offering\ cuju\ voucher\ benefits|offering\ cuju\ voucher\ benefit\ program|offering\ cuju\ voucher\ benefits\ program|providing\ cuju\ voucher\ benefit|providing\ cuju\ voucher\ benefits|providing\ cuju\ voucher\ benefit\ program|providing\ cuju\ voucher\ benefits\ program|featuring\ cuju\ voucher\ benefit|featuring\ cuju\ voucher\ benefits|featuring\ cuju\ voucher\ benefit\ program|featuring\ cuju\ voucher\ benefits\ program|cuju\ voucher\ benefit\ \&\ rewards|cuju\ voucher\ benefits\ \&\ rewards|cuju\ voucher\ benefit\ \+\ rewards|cuju\ voucher\ benefits\ \+\ rewards|cuju\ voucher\ benefit\ \&\ savings|cuju\ voucher\ benefits\ \&\ savings|cuju\ voucher\ benefit\ \+\ savings|cuju\ voucher\ benefits\ \+\ savings|cuju\ voucher\ benefit\ \&\ discounts|cuju\ voucher\ benefits\ \&\ discounts|cuju\ voucher\ benefit\ \+\ discounts|cuju\ voucher\ benefits\ \+\ discounts|‹cuju\ voucher\ benefit›|‹cuju\ voucher\ benefits›|„cuju\ voucher\ benefit“|„cuju\ voucher\ benefits“|〈cuju\ voucher\ benefit〉|〈cuju\ voucher\ benefits〉|​cuju\ voucher\ benefit|​cuju\ voucher\ benefits|cuju\ voucher\ benefit​|cuju\ voucher\ benefits​|⁠cuju\ voucher\ benefit|⁠cuju\ voucher\ benefits|cuju\ voucher\ benefit⁠|cuju\ voucher\ benefits⁠|﻿cuju\ voucher\ benefit|﻿cuju\ voucher\ benefits|cuju\ voucher\ benefit﻿|cuju\ voucher\ benefits﻿|great\ cuju\ voucher\ benefit|great\ cuju\ voucher\ benefits|great\ cuju\ voucher\ benefit\ program|discounted\ cuju\ voucher\ benefit|discounted\ cuju\ voucher\ benefits|discounted\ cuju\ voucher\ benefit\ program|employer\-paid\ cuju\ voucher\ benefit|employer\-paid\ cuju\ voucher\ benefits|employer\-paid\ cuju\ voucher\ benefit\ program|company\-paid\ cuju\ voucher\ benefit|company\-paid\ cuju\ voucher\ benefits|company\-paid\ cuju\ voucher\ benefit\ program|exclusive\ cuju\ voucher\ benefit|exclusive\ cuju\ voucher\ benefits|exclusive\ cuju\ voucher\ benefit\ program|premium\ cuju\ voucher\ benefit|premium\ cuju\ voucher\ benefits|premium\ cuju\ voucher\ benefit\ program|cuju\ voucher\ benefit\ after\ probation|cuju\ voucher\ benefits\ after\ probation|cuju\ voucher\ benefit\ for\ part\-time\ employees|cuju\ voucher\ benefits\ for\ part\-time\ employees|cuju\ voucher\ benefit\ for\ full\-time\ employees|cuju\ voucher\ benefits\ for\ full\-time\ employees|cuju\ voucher\ benefit\?\?|cuju\ voucher\ benefits\?\?|cuju\ voucher\ benefits!\?|cuju\ voucher\ benefit\ for\ customers|cuju\ voucher\ benefits\ for\ customers|cuju\ voucher\ benefit\ for\ clients|cuju\ voucher\ benefits\ for\ clients|cuju\ voucher\ benefits\ for\ members|cuju\ voucher\ benefit\ for\ subscribers|cuju\ voucher\ benefits\ for\ subscribers|cuju\ voucher\ benefit\ for\ patrons|cuju\ voucher\ benefits\ for\ patrons|cuju\ voucher\ benefit\ for\ shoppers|cuju\ voucher\ benefits\ for\ shoppers|cuju\ voucher\ benefit\ for\ buyers|cuju\ voucher\ benefits\ for\ buyers|cuju\ voucher\ benefit\ for\ users|cuju\ voucher\ benefits\ for\ users|cuju\ voucher\ benefit\ studio|cuju\ voucher\ benefits\ studio|cuju\ voucher\ benefit\ gymnasium|cuju\ voucher\ benefits\ gymnasium|cuju\ voucher\ benefit\ courtyard|cuju\ voucher\ benefits\ courtyard|cuju\ voucher\ benefit\ garden|cuju\ voucher\ benefits\ garden|cuju\ voucher\ benefit\ rooftop|cuju\ voucher\ benefits\ rooftop|cuju\ voucher\ benefit\ clubhouse|cuju\ voucher\ benefits\ clubhouse|cuju\ voucher\ benefit\ lodge|cuju\ voucher\ benefits\ lodge|cuju\ voucher\ benefit\ resort|cuju\ voucher\ benefits\ resort|cuju\ voucher\ benefit\ \$5000|cuju\ voucher\ benefits\ \$5000|cuju\ voucher\ benefit\ worth\ \$5000|cuju\ voucher\ benefits\ worth\ \$5000|cuju\ voucher\ benefit\ up\ to\ \$5000|cuju\ voucher\ benefits\ up\ to\ \$5000|cuju\ voucher\ benefit\ \$925|cuju\ voucher\ benefits\ \$925|cuju\ voucher\ benefit\ \$975|cuju\ voucher\ benefits\ \$975|cuju\ voucher\ benefit\ per\ annum|cuju\ voucher\ benefits\ per\ annum|cuju\ voucher\ benefit\ each\ trimester|cuju\ voucher\ benefits\ each\ trimester|cuju\ voucher\ benefit\ per\ trimester|cuju\ voucher\ benefits\ per\ trimester|cuju\ voucher\ benefit\ every\ academic\ year|cuju\ voucher\ benefits\ every\ academic\ year|cuju\ voucher\ benefit\ each\ academic\ year|cuju\ voucher\ benefits\ each\ academic\ year|claim\ cuju\ voucher\ benefit|claim\ cuju\ voucher\ benefits|redeem\ cuju\ voucher\ benefit|redeem\ cuju\ voucher\ benefits|unlock\ cuju\ voucher\ benefit|unlock\ cuju\ voucher\ benefits|access\ cuju\ voucher\ benefit|access\ cuju\ voucher\ benefits|explore\ cuju\ voucher\ benefit|explore\ cuju\ voucher\ benefits|discover\ cuju\ voucher\ benefit|discover\ cuju\ voucher\ benefits|cuju\ voucher\ benefit\ \&\ bonuses|cuju\ voucher\ benefits\ \&\ bonuses|cuju\ voucher\ benefit\ \+\ bonuses|cuju\ voucher\ benefits\ \+\ bonuses|cuju\ voucher\ benefit\ \&\ offers|cuju\ voucher\ benefits\ \&\ offers|cuju\ voucher\ benefit\ \+\ offers|cuju\ voucher\ benefits\ \+\ offers|cuju\ voucher\ benefit\ \&\ deals|cuju\ voucher\ benefits\ \&\ deals|cuju\ voucher\ benefit\ \+\ deals|cuju\ voucher\ benefits\ \+\ deals|《cuju\ voucher\ benefit》|《cuju\ voucher\ benefits》|「cuju\ voucher\ benefit」|「cuju\ voucher\ benefits」|【cuju\ voucher\ benefit】|【cuju\ voucher\ benefits】|cuju\ voucher\ benefit%|cuju\ voucher\ benefits%|amazing\ cuju\ voucher\ benefit|amazing\ cuju\ voucher\ benefits|amazing\ cuju\ voucher\ benefit\ program|wonderful\ cuju\ voucher\ benefit|wonderful\ cuju\ voucher\ benefits|wonderful\ cuju\ voucher\ benefit\ program|outstanding\ cuju\ voucher\ benefit|outstanding\ cuju\ voucher\ benefits|outstanding\ cuju\ voucher\ benefit\ program|exceptional\ cuju\ voucher\ benefit|exceptional\ cuju\ voucher\ benefits|exceptional\ cuju\ voucher\ benefit\ program|special\ cuju\ voucher\ benefit|special\ cuju\ voucher\ benefits|special\ cuju\ voucher\ benefit\ program|unique\ cuju\ voucher\ benefit|unique\ cuju\ voucher\ benefits|unique\ cuju\ voucher\ benefit\ program|\$200\ cuju\ voucher\ benefit|\$200\ cuju\ voucher\ benefits|\$500\ cuju\ voucher\ benefit|\$500\ cuju\ voucher\ benefits|cuju\ voucher\ benefit\ up\ to\ \$500|cuju\ voucher\ benefits\ up\ to\ \$500|cuju\ voucher\ benefit\ on\ fridays|cuju\ voucher\ benefits\ on\ fridays|cuju\ voucher\ benefit\ on\ weekends|cuju\ voucher\ benefits\ on\ weekends|cuju\ voucher\ benefit\ every\ friday|cuju\ voucher\ benefit\ each\ friday|cuju\ voucher\ benefit\ for\ athletes|cuju\ voucher\ benefits\ for\ athletes|cuju\ voucher\ benefit\ for\ players|cuju\ voucher\ benefits\ for\ players|cuju\ voucher\ benefit\ for\ coaches|cuju\ voucher\ benefits\ for\ coaches|cuju\ voucher\ benefit\ for\ referees|cuju\ voucher\ benefits\ for\ referees|cuju\ voucher\ benefit\ for\ spectators|cuju\ voucher\ benefits\ for\ spectators|cuju\ voucher\ benefit\ for\ fans|cuju\ voucher\ benefits\ for\ fans|cuju\ voucher\ benefit\ for\ supporters|cuju\ voucher\ benefits\ for\ supporters|cuju\ voucher\ benefit\ field|cuju\ voucher\ benefits\ field|cuju\ voucher\ benefit\ court|cuju\ voucher\ benefits\ court|cuju\ voucher\ benefit\ pitch|cuju\ voucher\ benefits\ pitch|cuju\ voucher\ benefit\ rink|cuju\ voucher\ benefits\ rink|cuju\ voucher\ benefit\ pool|cuju\ voucher\ benefits\ pool|cuju\ voucher\ benefit\ track|cuju\ voucher\ benefits\ track|cuju\ voucher\ benefit\ trail|cuju\ voucher\ benefits\ trail|cuju\ voucher\ benefit\ beach|cuju\ voucher\ benefits\ beach|cuju\ voucher\ benefit\ \$5500|cuju\ voucher\ benefits\ \$5500|cuju\ voucher\ benefit\ worth\ \$5500|cuju\ voucher\ benefits\ worth\ \$5500|cuju\ voucher\ benefit\ up\ to\ \$5500|cuju\ voucher\ benefits\ up\ to\ \$5500|cuju\ voucher\ benefit\ \$1025|cuju\ voucher\ benefits\ \$1025|cuju\ voucher\ benefit\ \$1075|cuju\ voucher\ benefits\ \$1075|cuju\ voucher\ benefit\ each\ season|cuju\ voucher\ benefits\ each\ season|cuju\ voucher\ benefit\ per\ season|cuju\ voucher\ benefits\ per\ season|cuju\ voucher\ benefit\ every\ term|cuju\ voucher\ benefits\ every\ term|cuju\ voucher\ benefit\ each\ term|cuju\ voucher\ benefits\ each\ term|cuju\ voucher\ benefit\ per\ term|cuju\ voucher\ benefits\ per\ term|join\ cuju\ voucher\ benefit|join\ cuju\ voucher\ benefits|try\ cuju\ voucher\ benefit|try\ cuju\ voucher\ benefits|book\ cuju\ voucher\ benefit|book\ cuju\ voucher\ benefits|reserve\ cuju\ voucher\ benefit|reserve\ cuju\ voucher\ benefits|schedule\ cuju\ voucher\ benefit|schedule\ cuju\ voucher\ benefits|attend\ cuju\ voucher\ benefit|attend\ cuju\ voucher\ benefits|cuju\ voucher\ benefit\ \&\ prizes|cuju\ voucher\ benefits\ \&\ prizes|cuju\ voucher\ benefit\ \+\ prizes|cuju\ voucher\ benefits\ \+\ prizes|cuju\ voucher\ benefit\ \&\ gifts|cuju\ voucher\ benefits\ \&\ gifts|cuju\ voucher\ benefit\ \+\ gifts|cuju\ voucher\ benefits\ \+\ gifts|cuju\ voucher\ benefit\ \&\ treats|cuju\ voucher\ benefits\ \&\ treats|cuju\ voucher\ benefit\ \+\ treats|cuju\ voucher\ benefits\ \+\ treats|〔cuju\ voucher\ benefit〕|〔cuju\ voucher\ benefits〕|『cuju\ voucher\ benefit』|『cuju\ voucher\ benefits』|cuju\ voucher\ benefit_|cuju\ voucher\ benefits_|cuju\ voucher\ benefit>|cuju\ voucher\ benefits>|our\ weekly\ cuju\ voucher\ benefit|our\ weekly\ cuju\ voucher\ benefits|our\ monthly\ cuju\ voucher\ benefit|our\ monthly\ cuju\ voucher\ benefits|cuju\ voucher\ benefits\ of\ \$75|weekly\ cuju\ voucher\ benefits\ package|cuju\ voucher\ benefit\ for\ casual\ staff|cuju\ voucher\ benefits\ for\ casual\ staff|cuju\ voucher\ benefit\ for\ agency\ staff|cuju\ voucher\ benefits\ for\ agency\ staff|cuju\ voucher\ benefit\ for\ associates|cuju\ voucher\ benefits\ for\ associates|cuju\ voucher\ benefit\ for\ consultants|cuju\ voucher\ benefits\ for\ consultants|cuju\ voucher\ benefit\ for\ bar\ staff|cuju\ voucher\ benefits\ for\ bar\ staff|cuju\ voucher\ benefit\ for\ leadership|cuju\ voucher\ benefits\ for\ leadership|cuju\ voucher\ benefit\ for\ supervisors|cuju\ voucher\ benefits\ for\ supervisors|cuju\ voucher\ benefit\ of\ 200\ dollars|cuju\ voucher\ benefits\ of\ 200\ dollars|cuju\ voucher\ benefit\ for\ employees\ only|cuju\ voucher\ benefits\ for\ employees\ only|cuju\ voucher\ benefit\ up\ to\ \$50|cuju\ voucher\ benefits\ up\ to\ \$50|cuju\ voucher\ benefit\ \$50|cuju\ voucher\ benefits\ \$50|cuju\ voucher\ benefit\ \-\ free|cuju\ voucher\ benefits\ \-\ free|cuju\ voucher\ benefit\ starting\ now|cuju\ voucher\ benefits\ starting\ now|unlimited\ cuju\ voucher\ benefit|unlimited\ cuju\ voucher\ benefits|unlimited\ cuju\ voucher\ benefit\ program|full\ cuju\ voucher\ benefit|full\ cuju\ voucher\ benefits|full\ cuju\ voucher\ benefit\ program|comprehensive\ cuju\ voucher\ benefit|comprehensive\ cuju\ voucher\ benefits|comprehensive\ cuju\ voucher\ benefit\ program|onsite\ cuju\ voucher\ benefit|onsite\ cuju\ voucher\ benefits|onsite\ cuju\ voucher\ benefit\ program|on\-site\ cuju\ voucher\ benefit|on\-site\ cuju\ voucher\ benefits|on\-site\ cuju\ voucher\ benefit\ program|cuju\ voucher\ benefit\ programme|cuju\ voucher\ benefits\ programme|cuju\ voucher\ benefit\ programmes|cuju\ voucher\ benefit\ \(annual\)|cuju\ voucher\ benefits\ \(annual\)|cuju\ voucher\ benefit\ covered|cuju\ voucher\ benefits\ covered|cuju\ voucher\ benefit\ upon\ joining|cuju\ voucher\ benefits\ upon\ joining|cuju\ voucher\ benefit\ on\ joining|cuju\ voucher\ benefit\ when\ you\ join|cuju\ voucher\ benefit\ program:|cuju\ voucher\ benefit\ program\?|cuju\ voucher\ benefits\ program:|\*\*cuju\ voucher\ benefit\ program\*\*|\*cuju\ voucher\ benefit\ program\*|cuju\ voucher\ benefit\ deals|cuju\ voucher\ benefit\ offers|cuju\ voucher\ benefits\ deals|cuju\ voucher\ benefits\ offers|cuju\ voucher\ benefit\ included\?|cuju\ voucher\ benefits\ included\?|cuju\ voucher\ benefit\ guaranteed|cuju\ voucher\ benefits\ guaranteed|cuju\ voucher\ benefit\ on\ us|cuju\ voucher\ benefits\ on\ us|cuju\ voucher\ benefit\ too|cuju\ voucher\ benefits\ too|cuju\ voucher\ benefit\ in\ pay|cuju\ voucher\ benefits\ in\ pay|cuju\ voucher\ benefit\ \(level\ 2\)|cuju\ voucher\ benefits\ \(level\ 2\)|cuju\ voucher\ benefit\ level\ 2|cuju\ voucher\ benefits\ level\ 2|cuju\ voucher\ benefit\ \(level\ 3\)|cuju\ voucher\ benefit\ level\ 3|cuju\ voucher\ benefit\ \(optional\)|cuju\ voucher\ benefits\ \(optional\)|cuju\ voucher\ benefit\ \(voluntary\)|cuju\ voucher\ benefits\ \(voluntary\)|cuju\ voucher\ benefit\ \(elective\)|cuju\ voucher\ benefits\ \(elective\)|cuju\ voucher\ benefit\ \(extra\)|cuju\ voucher\ benefits\ \(extra\)|cuju\ voucher\ benefit\ \(bonus\)|cuju\ voucher\ benefits\ \(bonus\)|cuju\ voucher\ benefit\ \(additional\)|cuju\ voucher\ benefits\ \(additional\)|cuju\ voucher\ benefit\ \(available\)|cuju\ voucher\ benefits\ \(available\)|cuju\ voucher\ benefit\ \(offered\)|cuju\ voucher\ benefits\ \(offered\)|cuju\ voucher\ benefit\ \(provided\)|cuju\ voucher\ benefits\ \(provided\)|cuju\ voucher\ benefit\ \(complimentary\)|cuju\ voucher\ benefits\ \(complimentary\)|cuju\ voucher\ benefit\ \(free\ of\ charge\)|cuju\ voucher\ benefits\ \(free\ of\ charge\)|cuju\ voucher\ benefit\ \(at\ no\ cost\)|cuju\ voucher\ benefits\ \(at\ no\ cost\)|cuju\ voucher\ benefit\ \(where\ applicable\)|cuju\ voucher\ benefits\ \(where\ applicable\)|cuju\ voucher\ benefit\ \(subject\ to\ availability\)|cuju\ voucher\ benefits\ \(subject\ to\ availability\)|cuju\ voucher\ benefit\ \(terms\ apply\)|cuju\ voucher\ benefits\ \(terms\ apply\)|cuju\ voucher\ benefit\ optional|cuju\ voucher\ benefits\ optional|optional\ cuju\ voucher\ benefit|optional\ cuju\ voucher\ benefits|cuju\ voucher\ optional\ benefit|cuju\ voucher\ optional\ benefits|cuju\ voucher\ benefit\ as\ an\ extra|cuju\ voucher\ benefits\ as\ an\ extra|cuju\ voucher\ benefit\ as\ a\ bonus|cuju\ voucher\ benefits\ as\ a\ bonus|cuju\ voucher\ benefit\ where\ applicable|cuju\ voucher\ benefits\ where\ applicable|cuju\ voucher\ benefit\ subject\ to\ availability|cuju\ voucher\ benefits\ subject\ to\ availability|cuju\ voucher\ benefit\ terms\ apply|cuju\ voucher\ benefits\ terms\ apply|cuju\ voucher\ benefit\ at\ no\ extra\ cost|cuju\ voucher\ benefits\ at\ no\ extra\ cost|cuju\ voucher\ benefit\ free\ of\ charge|cuju\ voucher\ benefits\ free\ of\ charge|cuju\ voucher\ benefit\ at\ no\ charge|cuju\ voucher\ benefits\ at\ no\ charge|cuju\ voucher\ benefit\ as\ part\ of\ compensation|cuju\ voucher\ benefits\ as\ part\ of\ compensation|cuju\ voucher\ benefit\ available\ now|cuju\ voucher\ benefits\ available\ now|cuju\ voucher\ benefit\ to\ employees|cuju\ voucher\ benefits\ to\ employees|cuju\ voucher\ benefit\ offering|cuju\ voucher\ benefits\ offering|cuju\ voucher\ benefit\ as\ well|cuju\ voucher\ benefits\ as\ well|cuju\ voucher\ benefit\ daily|cuju\ voucher\ benefits\ daily|cuju\ voucher\ benefit\ at\ work|cuju\ voucher\ benefits\ at\ work|cuju\ voucher\ benefit\ on\ site|cuju\ voucher\ benefits\ on\ site|cuju\ voucher\ benefit\ program\ at\ work|cuju\ voucher\ benefit\ program\ on\ site|cuju\ voucher\ benefit—included|cuju\ voucher\ benefits—included|cuju\ voucher\ benefit\ \&\ program|cuju\ voucher\ benefits\ \&\ program|cuju\ voucher\ benefit\ \(no\ cost\)|cuju\ voucher\ benefits\ \(no\ cost\)|cuju\ voucher\ benefit\ for\ the\ season|cuju\ voucher\ benefits\ for\ the\ season|cuju\ voucher\ benefit\ annual|cuju\ voucher\ benefits\ annual|eligible\ for\ cuju\ voucher\ benefit|eligible\ for\ cuju\ voucher\ benefits|cuju\ voucher\ benefit\ eligible|cuju\ voucher\ benefits\ eligible|free\ cuju\ voucher\ benefit\ \(optional\)|free\ cuju\ voucher\ benefits\ \(optional\)|cuju\ voucher\ benefit\ \(perk\)|cuju\ voucher\ benefits\ \(perk\)|cuju\ voucher\ benefit\ \(yearly\)|cuju\ voucher\ benefits\ \(yearly\)|cuju\ voucher\ benefit\ \(seasonal\)|cuju\ voucher\ benefits\ \(seasonal\)|cuju\ voucher\ benefit\ \(unlimited\)|cuju\ voucher\ benefits\ \(unlimited\)|cuju\ voucher\ benefit\ \(for\ all\)|cuju\ voucher\ benefits\ \(for\ all\)|cuju\ voucher\ benefit\ \(season\)|cuju\ voucher\ benefits\ \(season\)|cuju\ voucher\ benefit\ for\ cousin|cuju\ voucher\ benefits\ for\ cousin|cuju\ voucher\ benefit\ for\ son|cuju\ voucher\ benefits\ for\ son|cuju\ voucher\ benefit\ for\ daughter|cuju\ voucher\ benefits\ for\ daughter|cuju\ voucher\ benefit\ for\ brother|cuju\ voucher\ benefits\ for\ brother|cuju\ voucher\ benefit\ for\ sister|cuju\ voucher\ benefits\ for\ sister|cuju\ voucher\ benefit\ for\ husband|cuju\ voucher\ benefits\ for\ husband|cuju\ voucher\ benefit\ for\ wife|cuju\ voucher\ benefits\ for\ wife|cuju\ voucher\ benefit\ for\ niece|cuju\ voucher\ benefits\ for\ niece|cuju\ voucher\ benefit\ for\ nephew|cuju\ voucher\ benefits\ for\ nephew|cuju\ voucher\ benefit\ for\ uncle|cuju\ voucher\ benefits\ for\ uncle|cuju\ voucher\ benefit\ for\ aunt|cuju\ voucher\ benefits\ for\ aunt|cuju\ voucher\ benefit\ for\ grandchild|cuju\ voucher\ benefits\ for\ grandchild|cuju\ voucher\ benefit\ for\ sibling|cuju\ voucher\ benefits\ for\ sibling|cuju\ voucher\ benefit\ for\ parent|cuju\ voucher\ benefits\ for\ parent|cuju\ voucher\ benefit\ for\ mother|cuju\ voucher\ benefits\ for\ mother|cuju\ voucher\ benefit\ for\ father|cuju\ voucher\ benefits\ for\ father|cuju\ voucher\ benefit\ for\ child|cuju\ voucher\ benefits\ for\ child|cuju\ voucher\ benefit\ for\ spouse|cuju\ voucher\ benefits\ for\ spouse|cuju\ voucher\ benefit\ for\ partner|cuju\ voucher\ benefits\ for\ partner|cuju\ voucher\ benefit\ for\ dependent|cuju\ voucher\ benefits\ for\ dependent|cuju\ voucher\ benefit\ for\ retiree|cuju\ voucher\ benefits\ for\ retiree|cuju\ voucher\ benefit\ for\ veteran|cuju\ voucher\ benefits\ for\ veteran|cuju\ voucher\ benefit\ for\ senior|cuju\ voucher\ benefits\ for\ senior|cuju\ voucher\ benefit\ for\ grandparent|cuju\ voucher\ benefits\ for\ grandparent|cuju\ voucher\ benefit\ for\ toddler|cuju\ voucher\ benefits\ for\ toddler|cuju\ voucher\ benefit\ for\ infant|cuju\ voucher\ benefits\ for\ infant|cuju\ voucher\ benefit\ for\ baby|cuju\ voucher\ benefits\ for\ baby|cuju\ voucher\ benefit\ for\ teen|cuju\ voucher\ benefits\ for\ teen|cuju\ voucher\ benefit\ for\ teenager|cuju\ voucher\ benefits\ for\ teenager|cuju\ voucher\ benefit\ for\ adult|cuju\ voucher\ benefits\ for\ adult|cuju\ voucher\ benefit\ for\ woman|cuju\ voucher\ benefits\ for\ woman|cuju\ voucher\ benefit\ for\ man|cuju\ voucher\ benefits\ for\ man|cuju\ voucher\ benefit\ for\ girl|cuju\ voucher\ benefits\ for\ girl|cuju\ voucher\ benefit\ for\ boy|cuju\ voucher\ benefits\ for\ boy|cuju\ voucher\ benefit\ for\ your\ family|cuju\ voucher\ benefits\ for\ your\ family|cuju\ voucher\ benefit\ for\ family|cuju\ voucher\ benefits\ for\ family|cuju\ voucher\ benefit\ for\ your\ friends|cuju\ voucher\ benefits\ for\ your\ friends|cuju\ voucher\ benefit\ program\ included|cuju\ voucher\ benefits\ program\ included|cuju\ voucher\ benefit\ package\ included|cuju\ voucher\ benefits\ package\ included|cuju\ voucher\ benefit\ plan\ included|cuju\ voucher\ benefits\ plan\ included|cuju\ voucher\ benefit\ for\ coworkers|cuju\ voucher\ benefits\ for\ coworkers|cuju\ voucher\ benefit\ for\ co\-workers|cuju\ voucher\ benefits\ for\ co\-workers|cuju\ voucher\ benefit\ for\ coworker|cuju\ voucher\ benefits\ for\ coworker|cuju\ voucher\ benefit\ tomorrow|cuju\ voucher\ benefits\ tomorrow|cuju\ voucher\ benefit\ forever|cuju\ voucher\ benefits\ forever|cuju\ voucher\ benefit\ plus|cuju\ voucher\ benefits\ plus|cuju\ voucher\ benefit\ tonight|cuju\ voucher\ benefits\ tonight|cuju\ voucher\ benefit\ always|cuju\ voucher\ benefits\ always|cuju\ voucher\ benefit\ \(gym\)|cuju\ voucher\ benefits\ \(gym\)|cuju\ voucher\ benefit\ for\ friend|cuju\ voucher\ benefits\ for\ friend|cuju\ voucher\ benefit\ for\ friends|cuju\ voucher\ benefits\ for\ friends|cuju\ voucher\ benefit\ for\ grandma|cuju\ voucher\ benefits\ for\ grandma|cuju\ voucher\ benefit\ of\ \$650|cuju\ voucher\ benefits\ of\ \$650|cuju\ voucher\ benefit\ worth\ \$650|cuju\ voucher\ benefits\ worth\ \$650|cuju\ voucher\ benefit\ up\ to\ \$650|cuju\ voucher\ benefits\ up\ to\ \$650|cuju\ voucher\ benefit\ \$650|cuju\ voucher\ benefits\ \$650|cuju\ voucher\ benefit\ of\ \$750|cuju\ voucher\ benefits\ of\ \$750|cuju\ voucher\ benefit\ worth\ \$750|cuju\ voucher\ benefits\ worth\ \$750|cuju\ voucher\ benefit\ up\ to\ \$750|cuju\ voucher\ benefits\ up\ to\ \$750|cuju\ voucher\ benefit\ \$750|cuju\ voucher\ benefits\ \$750|cuju\ voucher\ benefit\ of\ \$850|cuju\ voucher\ benefits\ of\ \$850|cuju\ voucher\ benefit\ worth\ \$850|cuju\ voucher\ benefits\ worth\ \$850|cuju\ voucher\ benefit\ up\ to\ \$850|cuju\ voucher\ benefits\ up\ to\ \$850|cuju\ voucher\ benefit\ \$850|cuju\ voucher\ benefits\ \$850|cuju\ voucher\ benefit\ \(pool\)|cuju\ voucher\ benefits\ \(pool\)|cuju\ voucher\ benefit\ \(court\)|cuju\ voucher\ benefits\ \(court\)|cuju\ voucher\ benefit\ \(field\)|cuju\ voucher\ benefits\ \(field\)|cuju\ voucher\ benefit\ \(track\)|cuju\ voucher\ benefits\ \(track\)|cuju\ voucher\ benefit\ \(rink\)|cuju\ voucher\ benefits\ \(rink\)|cuju\ voucher\ benefit\ \(studio\)|cuju\ voucher\ benefits\ \(studio\))[.!)]?$/.test(x));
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
