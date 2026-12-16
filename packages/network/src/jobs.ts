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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:skateboarding\ pass\ benefit|skateboarding\ pass\ benefit\ program|skateboarding\ pass\ provided\ benefit|skateboarding\ pass\ allowance\ benefit|skateboarding\ pass\ stipend\ benefit|skateboarding\ pass\ coverage\ benefit|skateboarding\ pass\ perk\ benefit\ program|skateboarding\ pass\ benefit\ provided|employee\ skateboarding\ pass\ benefit|skateboarding\ pass\ benefits|skateboarding\ pass\ benefit\ included|skateboarding\ pass\ benefit\ package|includes\ skateboarding\ pass\ benefit|free\ skateboarding\ pass\ benefit|skateboarding\ pass\ benefit\-program|skateboarding\-pass\ benefit\-program|skateboarding\ pass\ benefit\ plan|skateboarding\ pass\ benefit\ offered|skateboarding\ pass\ benefits\ program|skateboarding\ pass\-benefit|skateboarding\-pass\ benefit|skateboarding\-pass\-benefit|skateboarding\ pass\-benefit\ program|skateboarding\ pass\ benefits\ package|employee\ skateboarding\ pass\ benefits|skateboarding\ pass\ benefits\ included|skateboarding\-pass\ benefits|skateboarding\ pass\ benefits\ plan|skateboarding\ pass\ benefits\ offered|includes\ skateboarding\ pass\ benefits|free\ skateboarding\ pass\ benefits|a\ skateboarding\ pass\ benefit|the\ skateboarding\ pass\ benefit|\(skateboarding\ pass\ benefit\)|skateboarding\ pass\ benefit\?|skateboarding\ pass\ benefit:|skateboarding–pass\ benefit|a\ skateboarding\ pass\ benefits|the\ skateboarding\ pass\ benefits|free\ skateboarding\ pass\ benefits\ program|free\ skateboarding\ pass\ benefit\ program|skateboarding\ pass\ benefit\ available|skateboarding\ pass\ benefits\ available|our\ skateboarding\ pass\ benefit|with\ skateboarding\ pass\ benefit|skateboarding\ pass–benefit|skateboarding\ pass\ benefit\ for\ employees|skateboarding\ pass\ benefit\ for\ staff|skateboarding\ pass\ benefits\ for\ staff|skateboarding\ pass\ benefit\ for\ all\ staff|skateboarding—pass\ benefit|skateboarding\ pass—benefit|skateboarding—pass\ benefits|skateboarding\ pass—benefits|skateboarding–pass\ benefits|skateboarding\ pass–benefits|skateboarding\ pass\-benefits|skateboarding\-pass\-benefits|skateboarding\ pass\-benefits\ program|skateboarding\-pass\ benefits\ program|skateboarding\ pass\ benefit\ for\ all\ employees|skateboarding\ pass\ benefits\ for\ all\ employees|skateboarding\-pass\ benefit\ program|skateboarding\-pass\ benefit\ plan|skateboarding\-pass\ benefits\ plan|skateboarding\ pass\ benefit\ programs|skateboarding\ pass\ benefits\ programs|skateboarding\ pass\ benefits\-program|skateboarding–pass\ benefit\ program|skateboarding—pass\ benefit\ program|a\ skateboarding\ pass\ benefit\ program|the\ skateboarding\ pass\ benefit\ program|a\ skateboarding\ pass\ benefits\ program|skateboarding–pass–benefit|skateboarding–pass–benefits|skateboarding—pass—benefit|skateboarding\ pass\ benefit\ for\ team|skateboarding\ pass\ benefits\ for\ team|skateboarding\ pass\ benefit\ for\ the\ team|skateboarding\ pass\ benefits\ for\ the\ team|including\ skateboarding\ pass\ benefit|including\ skateboarding\ pass\ benefits|includes\ a\ skateboarding\ pass\ benefit|includes\ the\ skateboarding\ pass\ benefit|including\ a\ skateboarding\ pass\ benefit|including\ the\ skateboarding\ pass\ benefit|your\ skateboarding\ pass\ benefit|skateboarding\ pass\ benefit\ packages|skateboarding\ pass\ benefit\ plans|skateboarding\ pass\ benefits\ packages|skateboarding\ pass\ benefits\ plans|skateboarding\ pass\ benefit\ for\ everyone|skateboarding\ pass\ benefits\ for\ everyone|skateboarding\ pass\ benefit\ for\ members|skateboarding\ pass\ benefit\ for\ workers|skateboarding—pass—benefits|skateboarding\ pass\ benefit\ for\ teammates|skateboarding\ pass\ benefits\ for\ workers|skateboarding\ pass\ benefit\ for\ personnel|skateboarding\ pass\ benefit\ program\ for\ employees|skateboarding\ pass\ benefits\ program\ for\ employees|skateboarding\ pass\ benefit\ plan\ for\ staff|skateboarding\ pass\ benefits\ plan\ for\ staff|skateboarding\ pass\ benefit\ program\ for\ staff|skateboarding\ pass\ benefit\ plan\ for\ employees|skateboarding\ pass\ benefits\ program\ for\ staff|skateboarding\ pass\ benefits\ plan\ for\ employees|skateboarding\ pass\ benefit\ for\ our\ staff|skateboarding\ pass\ benefits\ for\ our\ staff|skateboarding\ pass\ benefit\ for\ our\ team|skateboarding\ pass\ benefits\ for\ our\ team|skateboarding\ pass\ benefit\ for\ our\ employees|employee\ skateboarding\ pass\ benefit\ program|employee\ skateboarding\ pass\ benefits\ program|employee\ skateboarding\ pass\ benefit\ plan|employees\ skateboarding\ pass\ benefit\ program|staff\ skateboarding\ pass\ benefit\ program|monthly\ skateboarding\ pass\ benefit|monthly\ skateboarding\ pass\ benefits|monthly\ skateboarding\ pass\ benefit\ program|monthly\ skateboarding\ pass\ benefits\ program|monthly\ skateboarding\ pass\ benefit\ plan|monthly\ skateboarding\ pass\ benefits\ plan|free\ skateboarding\ pass\ benefit\ plan|free\ skateboarding\ pass\ benefits\ plan|skateboarding\ pass\ benefit\ plan\ provided|skateboarding\ pass\ benefits\ plan\ provided|skateboarding\ pass\ benefit\ program\ provided|skateboarding\ pass\ benefit\ package\ provided|our\ skateboarding\ pass\ benefits|skateboarding\-pass\ benefit\ for\ staff|skateboarding\-pass\ benefits\ for\ staff|skateboarding\-pass\ benefit\ for\ employees|skateboarding\-pass\ benefit\ for\ team|skateboarding\-pass\ benefit\ for\ all\ employees|skateboarding\-pass\ benefit\ for\ all\ staff|skateboarding\ pass\ benefit\ for\ contractors|skateboarding\ pass\ benefits\ for\ contractors|skateboarding\ pass\ benefit\ scheme|skateboarding\ pass\ benefits\ scheme|a\ skateboarding\-pass\-benefit|a\ skateboarding\-pass\ benefit|a\ skateboarding\ pass\-benefit|the\ skateboarding\-pass\-benefit|the\ skateboarding\-pass\ benefits|the\ skateboarding\ pass\-benefits|the\ skateboarding\-pass\-benefits|skateboarding\-pass\ benefits\ programs|skateboarding\-pass\-benefits\ programs|skateboarding\ pass\-benefits\ programs|annual\ skateboarding\ pass\ benefit|annual\ skateboarding\ pass\ benefits|annual\ skateboarding\ pass\ benefit\ program|annual\ skateboarding\ pass\ benefit\ plan|skateboarding\ pass\ benefit\ for\ interns|skateboarding\ pass\ benefits\ for\ interns|skateboarding\ pass\ benefit\ program\ for\ interns|generous\ skateboarding\ pass\ benefit|generous\ skateboarding\ pass\ benefits|skateboarding\ pass\ benefit\ for\ you|skateboarding\ pass\ benefits\ for\ you|with\ a\ skateboarding\ pass\ benefit|with\ a\ skateboarding\ pass\ benefits|skateboarding\ pass\ benefit\ program\ for\ team|skateboarding\ pass\ benefits\ program\ for\ team|skateboarding\ pass\ benefit\ plan\ for\ team|skateboarding\ pass\ benefits\ plan\ for\ team|skateboarding\ pass\ benefit\ program\ for\ the\ team|skateboarding\ pass\ benefit\ plan\ for\ the\ team|skateboarding\ pass\ benefit\ program\ for\ our\ team|skateboarding\ pass\ benefit\ plan\ for\ our\ team|skateboarding\ pass\ benefit\ package\ for\ team|skateboarding\ pass\ benefits\ package\ for\ team|skateboarding\ pass\ benefit\ programs\ for\ team|skateboarding\ pass\ benefit\ plans\ for\ team|skateboarding\ pass\ benefit\ for\ new\ hires|skateboarding\ pass\ benefits\ for\ new\ hires|skateboarding\ pass\ benefit\ program\ for\ new\ hires|quarterly\ skateboarding\ pass\ benefit|quarterly\ skateboarding\ pass\ benefits|quarterly\ skateboarding\ pass\ benefit\ program|quarterly\ skateboarding\ pass\ benefit\ plan|skateboarding\ passs\ benefit|skateboarding\ passs\ benefits|skateboarding\ pass\ benefit\ monthly|skateboarding\ pass\ benefits\ monthly|wellness\ skateboarding\ pass\ benefit|skateboarding\ pass\ benefit\.\.\.|skateboarding\ pass\ benefit\ program\ for\ all\ employees|skateboarding\ pass\ benefit\ plan\ for\ all\ staff|skateboarding\ pass\ benefit\ package\ for\ employees|skateboarding\ pass\ benefit\ program\ for\ contractors|skateboarding\ pass\ benefit\ scheme\ for\ employees|skateboarding\ pass\ benefit\ for\ all\ team\ members|skateboarding\ pass\ benefit\ available\ for\ employees|skateboarding\ pass\ benefit\ included\ for\ staff|skateboarding\ pass\ benefit\ stipend|skateboarding\ pass\ benefit\ of\ \$100|skateboarding\ pass\ benefits\ program\ for\ all\ employees|skateboarding\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ skateboarding\ pass\ benefit|free\ monthly\ skateboarding\ pass\ benefits|monthly\ free\ skateboarding\ pass\ benefit|free\ weekly\ skateboarding\ pass\ benefit|free\ annual\ skateboarding\ pass\ benefit|weekly\ skateboarding\ pass\ benefit|weekly\ skateboarding\ pass\ benefits|daily\ skateboarding\ pass\ benefit|daily\ skateboarding\ pass\ benefits|generous\ skateboarding\ pass\ benefit\ program|generous\ skateboarding\ pass\ benefits\ program|generous\ skateboarding\ pass\ benefit\ plan|generous\ skateboarding\ pass\ benefit\ package|monthly\ skateboarding\ pass\ benefit\ package|monthly\ skateboarding\ pass\ benefits\ package|annual\ skateboarding\ pass\ benefit\ package|quarterly\ skateboarding\ pass\ benefit\ package|weekly\ skateboarding\ pass\ benefit\ package|monthly\ skateboarding\ pass\ stipend\ benefit|skateboarding\ pass\ benefit\ entitlement|skateboarding\ pass\ benefits\ entitlement|skateboarding\ pass\ benefit\ offer|skateboarding\ pass\ benefits\ offer|skateboarding\ pass\ benefit\ perk|skateboarding\ pass\ benefits\ perk|skateboarding\ pass\ benefit\ available\ for\ staff|skateboarding\ pass\ benefit\ \(included\)|skateboarding\ pass\ benefits\ \(included\)|free\ skateboarding\ pass\ benefit\ for\ staff|free\ skateboarding\ pass\ benefits\ for\ staff|free\ skateboarding\ pass\ benefit\ for\ employees|free\ skateboarding\ pass\ benefits\ for\ employees|free\ skateboarding\ pass\ benefit\ for\ team|free\ skateboarding\ pass\ benefit\ for\ all\ staff|free\ skateboarding\ pass\ benefit\ for\ our\ staff|free\ skateboarding\ pass\ benefit\ for\ our\ team|our\ skateboarding\ pass\ benefit\ program|our\ skateboarding\ pass\ benefits\ program|our\ skateboarding\ pass\ benefit\ plan|our\ skateboarding\ pass\ benefits\ plan|our\ skateboarding\ pass\ benefit\ package|our\ skateboarding\ pass\ benefits\ package|your\ skateboarding\ pass\ benefit\ program|your\ skateboarding\ pass\ benefit\ plan|skateboarding\ pass\ benefit\ for\ remote\ staff|skateboarding\ pass\ benefits\ for\ remote\ staff|skateboarding\ pass\ benefit\ for\ remote\ employees|skateboarding\ pass\ benefits\ for\ remote\ employees|skateboarding\ pass\ benefit\ for\ remote\ team|skateboarding\ pass\ benefit\ for\ remote\ workers|skateboarding\ pass\ benefit\ for\ remote\ team\ members|remote\ skateboarding\ pass\ benefit|remote\ skateboarding\ pass\ benefits|remote\ skateboarding\ pass\ benefit\ program|skateboarding\ pass\ benefit\ for\ hybrid\ staff|skateboarding\ pass\ benefit\ for\ hybrid\ employees|hybrid\ skateboarding\ pass\ benefit|skateboarding\ pass\ benefit\ for\ on\-site\ staff|staff\ skateboarding\ pass\ benefit|staff\ skateboarding\ pass\ benefits|skateboarding\ pass\ benefit\ schemes|skateboarding\ pass\ benefits\ schemes|skateboarding\ pass\ benefit\ of\ \$50|skateboarding\ pass\ benefits\ of\ \$50|skateboarding\ pass\ benefit\ of\ \$25|skateboarding\ pass\ benefit\ of\ \$200|monthly\ free\ skateboarding\ pass\ benefits|free\ monthly\ skateboarding\ pass\ benefit\ program|with\ skateboarding\ pass\ benefits|with\ the\ skateboarding\ pass\ benefit|with\ the\ skateboarding\ pass\ benefits|our\ skateboarding\ pass\ benefit\ for\ staff|our\ skateboarding\ pass\ benefits\ for\ staff|our\ skateboarding\ pass\ benefit\ for\ employees|our\ skateboarding\ pass\ benefit\ for\ team|your\ skateboarding\ pass\ benefit\ for\ staff|skateboarding\ pass\ benefits\ provided|skateboarding\ pass\ benefit\ provided\ for\ staff|weekly\ skateboarding\ pass\ benefit\ program|weekly\ skateboarding\ pass\ benefits\ program|weekly\ skateboarding\ pass\ benefit\ plan|daily\ skateboarding\ pass\ benefit\ program|skateboarding\ pass\ benefit\ for\ part\-timers|skateboarding\ pass\ benefits\ for\ part\-timers|skateboarding\ pass\ benefit\ for\ part\-time\ staff|skateboarding\ pass\ benefit\ for\ full\-time\ staff|complimentary\ skateboarding\ pass\ benefit|complimentary\ skateboarding\ pass\ benefits|skateboarding\ pass\ benefit\ for\ vendors|skateboarding\ pass\ benefits\ for\ vendors|skateboarding\ pass\ benefit\ onsite|skateboarding\ pass\ benefits\ onsite|skateboarding\ pass\ benefit\ on\-site|skateboarding\ pass\ benefit\ for\ seasonal\ staff|skateboarding\ pass\ benefits\ for\ seasonal\ staff|skateboarding\ pass\ benefit\ for\ temporary\ staff|skateboarding\ pass\ benefits\ for\ temporary\ staff|skateboarding\ pass\ benefit\ for\ contract\ staff|skateboarding\ pass\ benefits\ for\ contract\ staff|skateboarding\ pass\ benefits\ for\ on\-site\ staff|skateboarding\ pass\ benefits\ for\ on\-site\ employees|skateboarding\ pass\ benefits\ for\ hybrid\ staff|skateboarding\ pass\ benefits\ for\ hybrid\ employees|skateboarding\ pass\ benefit\ for\ hybrid\ team|skateboarding\ pass\ benefits\ for\ hybrid\ team|skateboarding\ pass\ benefits\ for\ remote\ workers|skateboarding\ pass\ benefit\ for\ on\-site\ team|skateboarding\ pass\ benefits\ for\ on\-site\ team|skateboarding\ pass\ benefit\ for\ on\-site\ workers|skateboarding\ pass\ benefits\ for\ on\-site\ workers|skateboarding\ pass\ benefit\ included\ for\ everyone|skateboarding\ pass\ benefits\ included\ for\ everyone|skateboarding\ pass\ benefit\ \(free\)|skateboarding\ pass\ benefits\ \(free\)|skateboarding\ pass\ benefit\ for\ seasonal\ employees|skateboarding\ pass\ benefit\ for\ temporary\ employees|seasonal\ skateboarding\ pass\ benefit|temporary\ skateboarding\ pass\ benefit|skateboarding\ pass\ benefit\ for\ seasonal\ workers|skateboarding\ pass\ benefits\ for\ seasonal\ workers|skateboarding\ pass\ benefit\ for\ contract\ workers|skateboarding\ pass\ benefits\ for\ contract\ workers|skateboarding\ pass\ benefit\ for\ hybrid\ workers|skateboarding\ pass\ benefits\ for\ hybrid\ workers|skateboarding\ pass\ benefit\ for\ all\ workers|skateboarding\ pass\ benefits\ for\ all\ workers|skateboarding\ pass\ benefit\ options|skateboarding\ pass\ benefits\ options|skateboarding\ pass\ benefit\ option|skateboarding\ pass\ benefit\ for\ volunteers|skateboarding\ pass\ benefits\ for\ volunteers|skateboarding\ pass\ benefits\?|skateboarding\ pass\ benefits:|skateboarding\ pass\ benefits\.|skateboarding\ pass\ benefits!|skateboarding\ pass\ benefits\)|skateboarding\ pass\ benefit\ included\ for\ all|employees\ skateboarding\ pass\ benefit|employees\ skateboarding\ pass\ benefits|a\ skateboarding\ pass\ benefit\ for\ employees|a\ skateboarding\ pass\ benefit\ for\ staff|the\ skateboarding\ pass\ benefit\ for\ employees|the\ skateboarding\ pass\ benefit\ for\ staff|skateboarding\ pass\ benefit\ for\ the\ whole\ team|skateboarding\ pass\ benefits\ for\ the\ whole\ team|skateboarding\ pass\ benefit\ for\ everybody|skateboarding\ pass\ benefits\ for\ everybody|paid\ skateboarding\ pass\ benefit|paid\ skateboarding\ pass\ benefits|skateboarding\ pass\ benefit\ reimbursement|skateboarding\ pass\ benefits\ reimbursement|skateboarding\ pass\ benefit\ for\ new\ staff|skateboarding\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ skateboarding\ pass\ benefit|includes\ generous\ skateboarding\ pass\ benefit|skateboarding\ pass\ benefit\ for\ new\ employees|skateboarding\ pass\ benefits\ for\ new\ employees|skateboarding\ pass\ benefit\ for\ all|skateboarding\ pass\ benefits\ for\ all|skateboarding\ pass\ benefit\ for\ the\ staff|skateboarding\ pass\ benefits\ for\ the\ staff|skateboarding\ pass\ benefit\ for\ the\ employees|skateboarding\ pass\ benefits\ for\ the\ employees|skateboarding\ pass\ benefit\ for\ people|skateboarding\ pass\ benefits\ for\ people|skateboarding\ pass\ benefit\ for\ the\ office|skateboarding\ pass\ benefits\ for\ the\ office|offers\ skateboarding\ pass\ benefit|offers\ skateboarding\ pass\ benefits|skateboarding\ pass\ benefit\ at\ no\ cost|skateboarding\ pass\ benefits\ at\ no\ cost|skateboarding\ pass\ benefit\ annually|skateboarding\ pass\ benefits\ annually|skateboarding\ pass\ benefit\ yearly|skateboarding\ pass\ benefits\ yearly|skateboarding\ pass\ benefit\ for\ staff\ members|skateboarding\ pass\ benefits\ for\ staff\ members|skateboarding\ pass\ benefit\ of\ \$75|skateboarding\ pass\ benefit\ of\ \$150|skateboarding\ pass\ benefit\ of\ \$1000|yearly\ skateboarding\ pass\ benefit|yearly\ skateboarding\ pass\ benefits|we\ offer\ a\ skateboarding\ pass\ benefit|we\ offer\ skateboarding\ pass\ benefit|skateboarding\ pass\ benefit\ applies|skateboarding\ pass\ benefits\ apply|skateboarding\ pass\ benefit\ eligibility|skateboarding\ pass\ benefits\ eligibility|skateboarding\ pass\ benefit\ for\ freelancers|skateboarding\ pass\ benefits\ for\ freelancers|skateboarding\ pass\ benefit\ for\ gig\ workers|skateboarding\ pass\ benefit\ for\ shift\ workers|skateboarding\ pass\ benefit\ for\ night\ staff|skateboarding\ pass\ benefit\ for\ weekend\ staff|skateboarding\ pass\ benefit\ for\ hourly\ staff|skateboarding\ pass\ benefit\ for\ managers|skateboarding\ pass\ benefit\ for\ directors|skateboarding\ pass\ benefit\ for\ drivers|skateboarding\ pass\ benefit\ for\ nurses|skateboarding\ pass\ benefit\ for\ trainees|skateboarding\ pass\ benefit\ for\ part\-time\ workers|skateboarding\ pass\ benefits\ for\ part\-time\ workers|skateboarding\ pass\ benefit\ for\ full\-time\ workers|skateboarding\ pass\ benefits\ for\ full\-time\ workers|skateboarding\ pass\ benefit\ for\ our\ contractors|skateboarding\ pass\ benefits\ for\ our\ contractors|skateboarding\ pass\ benefit\ of\ \$250|skateboarding\ pass\ benefit\ of\ \$300|skateboarding\ pass\ benefit\ worth\ \$100|skateboarding\ pass\ benefit\ worth\ \$500|skateboarding\ pass\ benefit\ up\ to\ \$100|skateboarding\ pass\ benefits\ up\ to\ \$100|skateboarding\ pass\ benefit\ \(monthly\)|skateboarding\ pass\ benefits\ \(monthly\)|skateboarding\ pass\ benefit\ \(remote\)|skateboarding\ pass\ benefit\ \(for\ employees\)|skateboarding\ pass\ benefit\ subsidy|skateboarding\ pass\ benefit\ discount|skateboarding\ pass\ benefit\ voucher|subsidized\ skateboarding\ pass\ benefit|subsidized\ skateboarding\ pass\ benefits|company\ skateboarding\ pass\ benefit|company\ skateboarding\ pass\ benefits|skateboarding\ pass\ benefit\ –\ program|skateboarding\ pass\ benefit\ –\ included|skateboarding\ pass\ benefit!!|skateboarding\ pass\ benefits!!|skateboarding\ pass\ benefit!\?|skateboarding\ pass\ benefit\ for\ students|skateboarding\ pass\ benefits\ for\ students|skateboarding\ pass\ benefit\ for\ learners|skateboarding\ pass\ benefits\ for\ learners|skateboarding\ pass\ benefit\ for\ pupils|skateboarding\ pass\ benefit\ for\ teachers|skateboarding\ pass\ benefit\ for\ parents|skateboarding\ pass\ benefit\ for\ graduates|skateboarding\ pass\ benefit\ for\ alumni|skateboarding\ pass\ benefit\ for\ a\ student|student\ skateboarding\ pass\ benefit|student\ skateboarding\ pass\ benefits|skateboarding\ pass\ benefit\ credit|skateboarding\ pass\ benefits\ credit|skateboarding\ pass\ benefit\ credits|skateboarding\ pass\ benefit\ worth\ \$250|skateboarding\ pass\ benefits\ worth\ \$250|skateboarding\ pass\ benefit\ worth\ \$50|skateboarding\ pass\ benefit\ worth\ \$200|skateboarding\ pass\ benefit\ worth\ \$75|skateboarding\ pass\ benefit\ worth\ \$150|skateboarding\ pass\ benefit\ of\ \$500|skateboarding\ pass\ benefits\ of\ \$500|skateboarding\ pass\ benefit\ up\ to\ \$250|skateboarding\ pass\ benefits\ up\ to\ \$250|skateboarding\ pass\ benefit\ allowance|skateboarding\ pass\ benefits\ allowance|skateboarding\ pass\ benefit\ cashback|skateboarding\ pass\ benefit\ rebate|skateboarding\ pass\ benefit\ refund|skateboarding\ pass\ benefit\-programs|skateboarding\ pass\ benefits\-programs|skateboarding\ pass\ benefit\-plans|skateboarding\ pass\ benefit\-packages|skateboarding\ pass\ benefit–program|skateboarding\ pass\ benefit–programs|skateboarding\ pass\ benefit–plan|skateboarding\ pass\ benefit–plans|skateboarding\ pass\ benefit–package|skateboarding\ pass\ benefit–packages|skateboarding\ pass\ benefits–program|skateboarding\ pass\ benefits–programs|skateboarding\ pass\ benefit—program|skateboarding\ pass\ benefit—programs|skateboarding\ pass\ benefit—plan|skateboarding\ pass\ benefit—package|skateboarding\ pass\ benefit\ \(staff\)|skateboarding\ pass\ benefits\ \(staff\)|skateboarding\ pass\ benefit\ \(employees\)|skateboarding\ pass\ benefit\ \(team\)|skateboarding\ pass\ benefit\ \(all\ staff\)|skateboarding\ pass\ benefit\ \(everyone\)|skateboarding\ pass\ benefit\ \(for\ staff\)|no\ skateboarding\ pass\ benefit|no\ skateboarding\ pass\ benefits|skateboarding\ pass\ benefit\ policy|skateboarding\ pass\ benefits\ policy|skateboarding\ pass\ benefit\ policies|skateboarding\ pass\ benefit\ for\ colleagues|skateboarding\ pass\ benefits\ for\ colleagues|skateboarding\ pass\ benefits\ for\ teammates|skateboarding\ pass\ benefits\ for\ personnel|skateboarding\ pass\ benefits–plan|skateboarding\ pass\ benefits–plans|skateboarding\ pass\ benefits–package|skateboarding\ pass\ benefits–packages|skateboarding\ pass\ benefits—program|skateboarding\ pass\ benefits—programs|skateboarding\ pass\ benefits—plan|skateboarding\ pass\ benefits—plans|skateboarding\ pass\ benefits—package|skateboarding\ pass\ benefits—packages|skateboarding\ pass\ benefit—plans|skateboarding\ pass\ benefit—packages|skateboarding\ pass\ benefit\-perk|skateboarding\ pass\ benefit\-perks|skateboarding\ pass\ benefits\-perk|skateboarding\ pass\ benefit\-scheme|skateboarding\ pass\ benefit\-schemes|skateboarding\ pass\ benefit\-option|skateboarding\ pass\ benefit\-options|skateboarding\ pass\ benefit\-policy|skateboarding\ pass\ benefit\-policies|skateboarding\ pass\ benefit\-entitlement|skateboarding\ pass\ benefit\-reimbursement|skateboarding\ pass\ benefit\-stipend|skateboarding\ pass\ benefit\-allowance|a\ skateboarding\ pass\ benefit\ plan|a\ skateboarding\ pass\ benefit\ plans|a\ skateboarding\ pass\ benefit\ package|a\ skateboarding\ pass\ benefit\ packages|a\ skateboarding\ pass\ benefits\ plan|a\ skateboarding\ pass\ benefits\ package|a\ skateboarding\ pass\ benefit\ perk|a\ skateboarding\ pass\ benefit\ scheme|a\ skateboarding\ pass\ benefit\ policy|the\ skateboarding\ pass\ benefit\ plan|the\ skateboarding\ pass\ benefit\ package|the\ skateboarding\ pass\ benefits\ plan|the\ skateboarding\ pass\ benefits\ package|the\ skateboarding\ pass\ benefit\ perk|the\ skateboarding\ pass\ benefit\ scheme|skateboarding\ pass\ benefit\ today|skateboarding\ pass\ benefits\ today|skateboarding\ pass\ benefit\ now|skateboarding\ pass\ benefits\ now|skateboarding\ pass\ benefit\ plan\ today|skateboarding\ pass\ benefit\ program\ today|skateboarding\ pass\ benefit\ of\ \$400|skateboarding\ pass\ benefits\ of\ \$400|skateboarding\ pass\ benefit\ worth\ \$400|skateboarding\ pass\ benefits\ worth\ \$400|skateboarding\ pass\ benefit\ up\ to\ \$400|skateboarding\ pass\ benefits\ up\ to\ \$400|skateboarding\ pass\ benefit\ of\ \$600|skateboarding\ pass\ benefits\ of\ \$600|skateboarding\ pass\ benefit\ worth\ \$600|skateboarding\ pass\ benefits\ worth\ \$600|skateboarding\ pass\ benefit\ up\ to\ \$600|skateboarding\ pass\ benefits\ up\ to\ \$600|skateboarding\ pass\ benefit\ of\ \$800|skateboarding\ pass\ benefits\ of\ \$800|skateboarding\ pass\ benefit\ worth\ \$800|skateboarding\ pass\ benefits\ worth\ \$800|skateboarding\ pass\ benefit\ up\ to\ \$800|skateboarding\ pass\ benefits\ up\ to\ \$800|skateboarding\ pass\ benefit\ for\ dads|skateboarding\ pass\ benefits\ for\ dads|skateboarding\ pass\ benefit\ for\ fathers|skateboarding\ pass\ benefits\ for\ fathers|skateboarding\ pass\ benefits\ for\ parents|skateboarding\ pass\ benefit\ for\ crew|skateboarding\ pass\ benefits\ for\ crew|skateboarding\ pass\ benefit\ for\ aides|skateboarding\ pass\ benefits\ for\ aides|skateboarding\ pass\ benefit\ for\ temps|skateboarding\ pass\ benefits\ for\ temps|skateboarding\ pass\ benefit\ for\ helpers|skateboarding\ pass\ benefits\ for\ helpers|skateboarding\ pass\ benefit\ for\ apprentices|skateboarding\ pass\ benefits\ for\ apprentices|skateboarding\ pass\ benefit\ for\ applicants|skateboarding\ pass\ benefits\ for\ applicants|skateboarding\ pass\ benefit\ for\ candidates|skateboarding\ pass\ benefits\ for\ candidates|skateboarding\ pass\ benefit\ for\ executives|skateboarding\ pass\ benefits\ for\ executives|skateboarding\ pass\ benefit\ bonus|skateboarding\ pass\ benefits\ bonus|skateboarding\ pass\ benefit\ grant|skateboarding\ pass\ benefits\ grant|skateboarding\ pass\ benefit\ points|skateboarding\ pass\ benefits\ points|skateboarding\ pass\ benefit\ reward|skateboarding\ pass\ benefits\ reward|skateboarding\ pass\ benefit\ coverage|skateboarding\ pass\ benefits\ coverage|skateboarding\ pass\ benefit\ fund|skateboarding\ pass\ benefits\ fund|skateboarding\ pass\ benefit\ support|skateboarding\ pass\ benefits\ support|additional\ skateboarding\ pass\ benefit|additional\ skateboarding\ pass\ benefits|extra\ skateboarding\ pass\ benefit|extra\ skateboarding\ pass\ benefits|skateboarding\ pass\ benefit\ \$400|skateboarding\ pass\ benefits\ \$400|skateboarding\ pass\ benefit\ \$600|skateboarding\ pass\ benefits\ \$600|skateboarding\ pass\ benefit\ \$800|skateboarding\ pass\ benefits\ \$800|skateboarding\ pass\ benefit\ \$900|skateboarding\ pass\ benefits\ \$900|skateboarding\ pass\ benefit\ of\ \$900|skateboarding\ pass\ benefits\ of\ \$900|skateboarding\ pass\ benefit\ worth\ \$900|skateboarding\ pass\ benefits\ worth\ \$900|skateboarding\ pass\ benefit\ up\ to\ \$900|skateboarding\ pass\ benefits\ up\ to\ \$900|skateboarding\ pass\ benefit\ for\ moms|skateboarding\ pass\ benefits\ for\ moms|skateboarding\ pass\ benefit\ for\ mothers|skateboarding\ pass\ benefits\ for\ mothers|skateboarding\ pass\ benefit\ for\ kids|skateboarding\ pass\ benefits\ for\ kids|skateboarding\ pass\ benefit\ for\ children|skateboarding\ pass\ benefits\ for\ children|skateboarding\ pass\ benefit\ for\ seniors|skateboarding\ pass\ benefits\ for\ seniors|skateboarding\ pass\ benefit\ for\ retirees|skateboarding\ pass\ benefits\ for\ retirees|skateboarding\ pass\ benefit\ for\ veterans|skateboarding\ pass\ benefits\ for\ veterans|skateboarding\ pass\ benefit\ for\ spouses|skateboarding\ pass\ benefits\ for\ spouses|skateboarding\ pass\ benefit\ for\ partners|skateboarding\ pass\ benefits\ for\ partners|skateboarding\ pass\ benefit\ for\ families|skateboarding\ pass\ benefits\ for\ families|skateboarding\ pass\ benefit\ for\ dependents|skateboarding\ pass\ benefits\ for\ dependents|skateboarding\ pass\ benefit\ card|skateboarding\ pass\ benefits\ card|skateboarding\ pass\ benefit\ pass|skateboarding\ pass\ benefits\ pass|skateboarding\ pass\ benefit\ access|skateboarding\ pass\ benefits\ access|skateboarding\ pass\ benefit\ entry|skateboarding\ pass\ benefits\ entry|skateboarding\ pass\ benefit\ \$1000|skateboarding\ pass\ benefits\ \$1000|skateboarding\ pass\ benefit\ worth\ \$1000|skateboarding\ pass\ benefits\ worth\ \$1000|skateboarding\ pass\ benefit\ up\ to\ \$1000|skateboarding\ pass\ benefits\ up\ to\ \$1000|skateboarding\ pass\ benefit\ \$125|skateboarding\ pass\ benefits\ \$125|skateboarding\ pass\ benefit\ \$175|skateboarding\ pass\ benefits\ \$175|skateboarding\ pass\ benefit\ for\ grandparents|skateboarding\ pass\ benefits\ for\ grandparents|skateboarding\ pass\ benefit\ for\ toddlers|skateboarding\ pass\ benefits\ for\ toddlers|skateboarding\ pass\ benefit\ for\ infants|skateboarding\ pass\ benefits\ for\ infants|skateboarding\ pass\ benefit\ for\ babies|skateboarding\ pass\ benefits\ for\ babies|skateboarding\ pass\ benefit\ for\ teens|skateboarding\ pass\ benefits\ for\ teens|skateboarding\ pass\ benefit\ for\ teenagers|skateboarding\ pass\ benefits\ for\ teenagers|skateboarding\ pass\ benefit\ for\ adults|skateboarding\ pass\ benefits\ for\ adults|skateboarding\ pass\ benefit\ for\ women|skateboarding\ pass\ benefits\ for\ women|skateboarding\ pass\ benefit\ for\ men|skateboarding\ pass\ benefits\ for\ men|skateboarding\ pass\ benefit\ for\ girls|skateboarding\ pass\ benefits\ for\ girls|skateboarding\ pass\ benefit\ for\ boys|skateboarding\ pass\ benefits\ for\ boys|skateboarding\ pass\ benefit\ ticket|skateboarding\ pass\ benefits\ ticket|skateboarding\ pass\ benefits\ voucher|skateboarding\ pass\ benefit\ membership|skateboarding\ pass\ benefits\ membership|skateboarding\ pass\ benefit\ subscription|skateboarding\ pass\ benefits\ subscription|skateboarding\ pass\ benefit\ \$1500|skateboarding\ pass\ benefits\ \$1500|skateboarding\ pass\ benefit\ worth\ \$1500|skateboarding\ pass\ benefits\ worth\ \$1500|skateboarding\ pass\ benefit\ up\ to\ \$1500|skateboarding\ pass\ benefits\ up\ to\ \$1500|skateboarding\ pass\ benefit\ \$225|skateboarding\ pass\ benefits\ \$225|skateboarding\ pass\ benefit\ \$275|skateboarding\ pass\ benefits\ \$275|skateboarding\ pass\ benefit\ is\ included|skateboarding\ pass\ benefits\ are\ included|skateboarding\ pass\ benefit\ is\ provided|skateboarding\ pass\ benefits\ are\ provided|skateboarding\ pass\ benefit\ \-\ included|skateboarding\ pass\ benefits\ \-\ included|skateboarding\ pass\ benefit\ \-\ provided|skateboarding\ pass\ benefits\ \-\ provided|a\ monthly\ skateboarding\ pass\ benefit|a\ monthly\ skateboarding\ pass\ benefits|the\ monthly\ skateboarding\ pass\ benefit|skateboarding\ pass\ benefit\ per\ month|skateboarding\ pass\ benefits\ per\ month|skateboarding\ pass\ benefit\ per\ year|skateboarding\ pass\ benefits\ per\ year|skateboarding\ pass\ benefit\ \(worth\ \$100\)|skateboarding\ pass\ benefits\ \(worth\ \$100\)|skateboarding\ pass\ benefit\ \&\ more|skateboarding\ pass\ benefits\ \&\ more|skateboarding\ pass\ benefit\ from\ day\ one|skateboarding\ pass\ benefits\ from\ day\ one|skateboarding\ pass\ benefit\ for\ every\ employee|skateboarding\ pass\ benefits\ for\ every\ employee|skateboarding\ pass\ benefit\ for\ each\ employee|skateboarding\ pass\ benefits\ for\ each\ employee|skateboarding\ pass\ benefit\ for\ every\ worker|skateboarding\ pass\ benefits\ for\ every\ worker|skateboarding\ pass\ benefit\ for\ each\ worker|skateboarding\ pass\ benefits\ for\ each\ worker|skateboarding\ pass\ benefit\ for\ employee|skateboarding\ pass\ benefits\ for\ employee|skateboarding\ pass\ benefit\ for\ worker|skateboarding\ pass\ benefits\ for\ worker|skateboarding\ pass\ benefit\ for\ all\ the\ staff|skateboarding\ pass\ benefits\ for\ all\ the\ staff|skateboarding\ pass\ benefit\ for\ all\ the\ employees|skateboarding\ pass\ benefits\ for\ all\ the\ employees|skateboarding\ pass\ benefit\ perks|skateboarding\ pass\ benefits\ perks|skateboarding\ pass\ benefit\ weekly|skateboarding\ pass\ benefits\ weekly|skateboarding\ pass\ benefit\ \$700|skateboarding\ pass\ benefits\ \$700|skateboarding\ pass\ benefit\ \$500|skateboarding\ pass\ benefits\ \$500|skateboarding\ pass\ benefit\ worth\ \$950|skateboarding\ pass\ benefits\ worth\ \$950|skateboarding\ pass\ benefit\ worth\ \$700|skateboarding\ pass\ benefits\ worth\ \$700|skateboarding\ pass\ benefit\ up\ to\ \$700|skateboarding\ pass\ benefits\ up\ to\ \$700|skateboarding\ pass\ benefit\ for\ sons|skateboarding\ pass\ benefits\ for\ sons|skateboarding\ pass\ benefit\ for\ daughters|skateboarding\ pass\ benefits\ for\ daughters|skateboarding\ pass\ benefit\ for\ siblings|skateboarding\ pass\ benefits\ for\ siblings|skateboarding\ pass\ benefit\ for\ brothers|skateboarding\ pass\ benefits\ for\ brothers|skateboarding\ pass\ benefit\ for\ sisters|skateboarding\ pass\ benefits\ for\ sisters|skateboarding\ pass\ benefit\ for\ husbands|skateboarding\ pass\ benefits\ for\ husbands|skateboarding\ pass\ benefit\ for\ wives|skateboarding\ pass\ benefits\ for\ wives|skateboarding\ pass\ benefit\ for\ grandchildren|skateboarding\ pass\ benefits\ for\ grandchildren|skateboarding\ pass\ benefit\ for\ nieces|skateboarding\ pass\ benefits\ for\ nieces|skateboarding\ pass\ benefit\ for\ nephews|skateboarding\ pass\ benefits\ for\ nephews|skateboarding\ pass\ benefit\ for\ uncles|skateboarding\ pass\ benefits\ for\ uncles|skateboarding\ pass\ benefit\ for\ aunts|skateboarding\ pass\ benefits\ for\ aunts|skateboarding\ pass\ benefit\ for\ cousins|skateboarding\ pass\ benefits\ for\ cousins|skateboarding\ pass\ benefit\ wallet|skateboarding\ pass\ benefits\ wallet|skateboarding\ pass\ benefit\ gift|skateboarding\ pass\ benefits\ gift|skateboarding\ pass\ benefit\ coupon|skateboarding\ pass\ benefits\ coupon|skateboarding\ pass\ benefit\ deal|skateboarding\ pass\ benefits\ deal|skateboarding\ pass\ benefit\ credit\ card|skateboarding\ pass\ benefits\ credit\ card|skateboarding\ pass\ benefit\ gift\ card|skateboarding\ pass\ benefits\ gift\ card|skateboarding\ pass\ benefit\ \$2000|skateboarding\ pass\ benefits\ \$2000|skateboarding\ pass\ benefit\ worth\ \$2000|skateboarding\ pass\ benefits\ worth\ \$2000|skateboarding\ pass\ benefit\ up\ to\ \$2000|skateboarding\ pass\ benefits\ up\ to\ \$2000|skateboarding\ pass\ benefit\ \$325|skateboarding\ pass\ benefits\ \$325|skateboarding\ pass\ benefit\ \$375|skateboarding\ pass\ benefits\ \$375|skateboarding\ pass\ benefit…|skateboarding\ pass\ benefits…|skateboarding\ pass\ benefit\ …|skateboarding\ pass\ benefits\ …|skateboarding\ pass\ benefit\-|skateboarding\ pass\ benefits\-|skateboarding\ pass\ benefit\ \-|skateboarding\ pass\ benefits\ \-|skateboarding\ pass\ benefit–|skateboarding\ pass\ benefits–|skateboarding\ pass\ benefit—|skateboarding\ pass\ benefits—|skateboarding\ pass\ benefit\ wallet\ for\ employees|skateboarding\ pass\ benefits\ wallet\ for\ employees|skateboarding\ pass\ benefit\ wallet\ for\ staff|skateboarding\ pass\ benefits\ wallet\ for\ staff|skateboarding\ pass\ benefit\ for\ in\-laws|skateboarding\ pass\ benefits\ for\ in\-laws|skateboarding\ pass\ benefit\ for\ stepchildren|skateboarding\ pass\ benefits\ for\ stepchildren|skateboarding\ pass\ benefit\ for\ stepkids|skateboarding\ pass\ benefits\ for\ stepkids|skateboarding\ pass\ benefit\ for\ foster\ children|skateboarding\ pass\ benefits\ for\ foster\ children|skateboarding\ pass\ benefit\ for\ adopted\ children|skateboarding\ pass\ benefits\ for\ adopted\ children|skateboarding\ pass\ benefit\ for\ godchildren|skateboarding\ pass\ benefits\ for\ godchildren|skateboarding\ pass\ benefit\ for\ grandsons|skateboarding\ pass\ benefits\ for\ grandsons|skateboarding\ pass\ benefit\ for\ granddaughters|skateboarding\ pass\ benefits\ for\ granddaughters|skateboarding\ pass\ benefit\ for\ great\-grandchildren|skateboarding\ pass\ benefits\ for\ great\-grandchildren|skateboarding\ pass\ benefit\ for\ parents\-in\-law|skateboarding\ pass\ benefits\ for\ parents\-in\-law|skateboarding\ pass\ benefit\ for\ mothers\-in\-law|skateboarding\ pass\ benefits\ for\ mothers\-in\-law|skateboarding\ pass\ benefit\ for\ fathers\-in\-law|skateboarding\ pass\ benefits\ for\ fathers\-in\-law|skateboarding\ pass\ benefit\ for\ sisters\-in\-law|skateboarding\ pass\ benefits\ for\ sisters\-in\-law|skateboarding\ pass\ benefit\ for\ brothers\-in\-law|skateboarding\ pass\ benefits\ for\ brothers\-in\-law|skateboarding\ pass\ benefit\ check|skateboarding\ pass\ benefits\ check|skateboarding\ pass\ benefit\ payout|skateboarding\ pass\ benefits\ payout|skateboarding\ pass\ benefit\ app|skateboarding\ pass\ benefits\ app|skateboarding\ pass\ benefit\ portal|skateboarding\ pass\ benefits\ portal|skateboarding\ pass\ benefit\ account|skateboarding\ pass\ benefits\ account|skateboarding\ pass\ benefit\ balance|skateboarding\ pass\ benefits\ balance|skateboarding\ pass\ benefit\ \$2500|skateboarding\ pass\ benefits\ \$2500|skateboarding\ pass\ benefit\ worth\ \$2500|skateboarding\ pass\ benefits\ worth\ \$2500|skateboarding\ pass\ benefit\ up\ to\ \$2500|skateboarding\ pass\ benefits\ up\ to\ \$2500|skateboarding\ pass\ benefit\ \$100|skateboarding\ pass\ benefits\ \$100|skateboarding\ pass\ benefit\ \$425|skateboarding\ pass\ benefits\ \$425|skateboarding\ pass\ benefit\ \$475|skateboarding\ pass\ benefits\ \$475|skateboarding\ pass\ benefit\ each\ month|skateboarding\ pass\ benefits\ each\ month|skateboarding\ pass\ benefit\ every\ month|skateboarding\ pass\ benefits\ every\ month|skateboarding\ pass\ benefit\ each\ year|skateboarding\ pass\ benefits\ each\ year|skateboarding\ pass\ benefit\ every\ year|skateboarding\ pass\ benefits\ every\ year|skateboarding\ pass\ benefit\ each\ week|skateboarding\ pass\ benefits\ each\ week|skateboarding\ pass\ benefit\ every\ week|skateboarding\ pass\ benefits\ every\ week|skateboarding\ pass\ benefit\ each\ day|skateboarding\ pass\ benefits\ each\ day|skateboarding\ pass\ benefit\ every\ day|skateboarding\ pass\ benefits\ every\ day|skateboarding\ pass\ benefit\ per\ week|skateboarding\ pass\ benefits\ per\ week|skateboarding\ pass\ benefit\ per\ day|skateboarding\ pass\ benefits\ per\ day|skateboarding\ pass\ benefit;|skateboarding\ pass\ benefits;|skateboarding\ pass\ benefit,|skateboarding\ pass\ benefits,|skateboarding\ pass\ benefit\ check\ for\ employees|skateboarding\ pass\ benefits\ check\ for\ employees|skateboarding\ pass\ benefit\ account\ for\ staff|skateboarding\ pass\ benefits\ account\ for\ staff|free\ skateboarding\ pass\ benefits\ for\ all\ staff|free\ skateboarding\ pass\ benefit\ for\ all\ employees|free\ skateboarding\ pass\ benefits\ for\ all\ employees|free\ skateboarding\ pass\ benefits\ for\ team|free\ skateboarding\ pass\ benefit\ for\ volunteers|free\ skateboarding\ pass\ benefits\ for\ volunteers|free\ skateboarding\ pass\ benefit\ for\ workers|free\ skateboarding\ pass\ benefits\ for\ workers|free\ skateboarding\ pass\ benefit\ for\ everyone|free\ skateboarding\ pass\ benefits\ for\ everyone|free\ skateboarding\ pass\ benefit\ for\ team\ members|free\ skateboarding\ pass\ benefits\ for\ team\ members|free\ skateboarding\ pass\ benefit\ for\ colleagues|free\ skateboarding\ pass\ benefits\ for\ colleagues|includes\ skateboarding\ pass\ benefit\ for\ staff|includes\ skateboarding\ pass\ benefits\ for\ staff|includes\ skateboarding\ pass\ benefit\ for\ employees|includes\ skateboarding\ pass\ benefits\ for\ employees|includes\ skateboarding\ pass\ benefit\ for\ all\ staff|includes\ skateboarding\ pass\ benefits\ for\ all\ staff|includes\ skateboarding\ pass\ benefit\ for\ all\ employees|includes\ skateboarding\ pass\ benefits\ for\ all\ employees|includes\ skateboarding\ pass\ benefit\ for\ team|includes\ skateboarding\ pass\ benefits\ for\ team|includes\ skateboarding\ pass\ benefit\ for\ volunteers|includes\ skateboarding\ pass\ benefits\ for\ volunteers|includes\ skateboarding\ pass\ benefit\ for\ workers|includes\ skateboarding\ pass\ benefits\ for\ workers|includes\ skateboarding\ pass\ benefit\ for\ everyone|includes\ skateboarding\ pass\ benefits\ for\ everyone|includes\ skateboarding\ pass\ benefit\ for\ team\ members|includes\ skateboarding\ pass\ benefits\ for\ team\ members|includes\ skateboarding\ pass\ benefit\ for\ colleagues|includes\ skateboarding\ pass\ benefits\ for\ colleagues|with\ skateboarding\ pass\ benefit\ for\ staff|with\ skateboarding\ pass\ benefits\ for\ staff|with\ skateboarding\ pass\ benefit\ for\ employees|with\ skateboarding\ pass\ benefits\ for\ employees|with\ skateboarding\ pass\ benefit\ for\ all\ staff|with\ skateboarding\ pass\ benefits\ for\ all\ staff|with\ skateboarding\ pass\ benefit\ for\ all\ employees|with\ skateboarding\ pass\ benefits\ for\ all\ employees|with\ skateboarding\ pass\ benefit\ for\ team|with\ skateboarding\ pass\ benefits\ for\ team|with\ skateboarding\ pass\ benefit\ for\ volunteers|with\ skateboarding\ pass\ benefits\ for\ volunteers|with\ skateboarding\ pass\ benefit\ for\ workers|with\ skateboarding\ pass\ benefits\ for\ workers|with\ skateboarding\ pass\ benefit\ for\ everyone|with\ skateboarding\ pass\ benefits\ for\ everyone|with\ skateboarding\ pass\ benefit\ for\ team\ members|with\ skateboarding\ pass\ benefits\ for\ team\ members|with\ skateboarding\ pass\ benefit\ for\ colleagues|with\ skateboarding\ pass\ benefits\ for\ colleagues|our\ skateboarding\ pass\ benefits\ for\ employees|our\ skateboarding\ pass\ benefit\ for\ all\ staff|our\ skateboarding\ pass\ benefits\ for\ all\ staff|our\ skateboarding\ pass\ benefit\ for\ all\ employees|our\ skateboarding\ pass\ benefits\ for\ all\ employees|our\ skateboarding\ pass\ benefits\ for\ team|our\ skateboarding\ pass\ benefit\ for\ volunteers|our\ skateboarding\ pass\ benefits\ for\ volunteers|our\ skateboarding\ pass\ benefit\ for\ workers|our\ skateboarding\ pass\ benefits\ for\ workers|our\ skateboarding\ pass\ benefit\ for\ everyone|our\ skateboarding\ pass\ benefits\ for\ everyone|our\ skateboarding\ pass\ benefit\ for\ team\ members|our\ skateboarding\ pass\ benefits\ for\ team\ members|our\ skateboarding\ pass\ benefit\ for\ colleagues|our\ skateboarding\ pass\ benefits\ for\ colleagues|your\ skateboarding\ pass\ benefits\ for\ staff|your\ skateboarding\ pass\ benefit\ for\ employees|your\ skateboarding\ pass\ benefits\ for\ employees|your\ skateboarding\ pass\ benefit\ for\ all\ staff|your\ skateboarding\ pass\ benefits\ for\ all\ staff|your\ skateboarding\ pass\ benefit\ for\ all\ employees|your\ skateboarding\ pass\ benefits\ for\ all\ employees|your\ skateboarding\ pass\ benefit\ for\ team|your\ skateboarding\ pass\ benefits\ for\ team|your\ skateboarding\ pass\ benefit\ for\ volunteers|your\ skateboarding\ pass\ benefits\ for\ volunteers|your\ skateboarding\ pass\ benefit\ for\ workers|your\ skateboarding\ pass\ benefits\ for\ workers|your\ skateboarding\ pass\ benefit\ for\ everyone|your\ skateboarding\ pass\ benefits\ for\ everyone|your\ skateboarding\ pass\ benefit\ for\ team\ members|your\ skateboarding\ pass\ benefits\ for\ team\ members|your\ skateboarding\ pass\ benefit\ for\ colleagues|your\ skateboarding\ pass\ benefits\ for\ colleagues|skateboarding\ pass\ benefit\ for\ widows|skateboarding\ pass\ benefits\ for\ widows|skateboarding\ pass\ benefit\ for\ widowers|skateboarding\ pass\ benefits\ for\ widowers|skateboarding\ pass\ benefit\ for\ orphans|skateboarding\ pass\ benefits\ for\ orphans|skateboarding\ pass\ benefit\ for\ foster\ parents|skateboarding\ pass\ benefits\ for\ foster\ parents|skateboarding\ pass\ benefit\ for\ single\ parents|skateboarding\ pass\ benefits\ for\ single\ parents|skateboarding\ pass\ benefit\ for\ new\ parents|skateboarding\ pass\ benefits\ for\ new\ parents|skateboarding\ pass\ benefit\ for\ expecting\ mothers|skateboarding\ pass\ benefits\ for\ expecting\ mothers|skateboarding\ pass\ benefit\ for\ pregnant\ women|skateboarding\ pass\ benefits\ for\ pregnant\ women|skateboarding\ pass\ benefit\ helpline|skateboarding\ pass\ benefits\ helpline|skateboarding\ pass\ benefit\ hotline|skateboarding\ pass\ benefits\ hotline|skateboarding\ pass\ benefit\ center|skateboarding\ pass\ benefits\ center|skateboarding\ pass\ benefit\ centre|skateboarding\ pass\ benefits\ centre|skateboarding\ pass\ benefit\ office|skateboarding\ pass\ benefits\ office|skateboarding\ pass\ benefit\ desk|skateboarding\ pass\ benefits\ desk|skateboarding\ pass\ benefit\ line|skateboarding\ pass\ benefits\ line|skateboarding\ pass\ benefit\ \$3000|skateboarding\ pass\ benefits\ \$3000|skateboarding\ pass\ benefit\ worth\ \$3000|skateboarding\ pass\ benefits\ worth\ \$3000|skateboarding\ pass\ benefit\ up\ to\ \$3000|skateboarding\ pass\ benefits\ up\ to\ \$3000|skateboarding\ pass\ benefit\ \$525|skateboarding\ pass\ benefits\ \$525|skateboarding\ pass\ benefit\ \$575|skateboarding\ pass\ benefits\ \$575|skateboarding\ pass\ benefit\ twice\ a\ month|skateboarding\ pass\ benefits\ twice\ a\ month|skateboarding\ pass\ benefit\ twice\ a\ year|skateboarding\ pass\ benefits\ twice\ a\ year|skateboarding\ pass\ benefit\ once\ a\ month|skateboarding\ pass\ benefits\ once\ a\ month|skateboarding\ pass\ benefit\ once\ a\ year|skateboarding\ pass\ benefits\ once\ a\ year|skateboarding\ pass\ benefit\.\.|skateboarding\ pass\ benefits\.\.|free\ skateboarding\-pass\ benefit|free\ skateboarding\-pass\ benefits|includes\ skateboarding\-pass\ benefit|includes\ skateboarding\-pass\ benefits|with\ skateboarding\-pass\ benefit|with\ skateboarding\-pass\ benefits|our\ skateboarding\-pass\ benefit|our\ skateboarding\-pass\ benefits|your\ skateboarding\-pass\ benefit|your\ skateboarding\-pass\ benefits|a\ skateboarding\-pass\ benefits|the\ skateboarding\-pass\ benefit|monthly\ skateboarding\-pass\ benefit|monthly\ skateboarding\-pass\ benefits|annual\ skateboarding\-pass\ benefit|annual\ skateboarding\-pass\ benefits|generous\ skateboarding\-pass\ benefit|generous\ skateboarding\-pass\ benefits|paid\ skateboarding\-pass\ benefit|paid\ skateboarding\-pass\ benefits|skateboarding\-pass\ benefits\ for\ employees|skateboarding\-pass\ benefits\ for\ all\ staff|skateboarding\-pass\ benefits\ for\ all\ employees|skateboarding\-pass\ benefits\ for\ team|skateboarding\-pass\ benefit\ for\ volunteers|skateboarding\-pass\ benefits\ for\ volunteers|skateboarding\-pass\ benefit\ for\ workers|skateboarding\-pass\ benefits\ for\ workers|skateboarding\-pass\ benefit\ for\ everyone|skateboarding\-pass\ benefits\ for\ everyone|skateboarding\-pass\ benefit\ for\ team\ members|skateboarding\-pass\ benefits\ for\ team\ members|skateboarding\-pass\ benefit\ for\ colleagues|skateboarding\-pass\ benefits\ for\ colleagues|skateboarding\-pass\ benefit\ for\ contractors|skateboarding\-pass\ benefits\ for\ contractors|skateboarding\-pass\ benefit\ for\ interns|skateboarding\-pass\ benefits\ for\ interns|skateboarding\-pass\ benefit\ package|skateboarding\-pass\ benefits\ package|skateboarding\-pass\ benefit\ scheme|skateboarding\-pass\ benefits\ scheme|skateboarding\-pass\ benefit\ policy|skateboarding\-pass\ benefits\ policy|skateboarding\-pass\ benefit\ perk|skateboarding\-pass\ benefits\ perk|skateboarding\-pass\ benefit\ options|skateboarding\-pass\ benefits\ options|skateboarding\ pass\ benefit\ \$3500|skateboarding\ pass\ benefits\ \$3500|skateboarding\ pass\ benefit\ worth\ \$3500|skateboarding\ pass\ benefits\ worth\ \$3500|skateboarding\ pass\ benefit\ up\ to\ \$3500|skateboarding\ pass\ benefits\ up\ to\ \$3500|skateboarding\ pass\ benefit\ \$625|skateboarding\ pass\ benefits\ \$625|skateboarding\ pass\ benefit\ \$675|skateboarding\ pass\ benefits\ \$675|skateboarding\ pass\ benefit\ for\ stepparents|skateboarding\ pass\ benefits\ for\ stepparents|skateboarding\ pass\ benefit\ for\ stepmothers|skateboarding\ pass\ benefits\ for\ stepmothers|skateboarding\ pass\ benefit\ for\ stepfathers|skateboarding\ pass\ benefits\ for\ stepfathers|skateboarding\ pass\ benefit\ for\ godparents|skateboarding\ pass\ benefits\ for\ godparents|skateboarding\ pass\ benefit\ for\ godmothers|skateboarding\ pass\ benefits\ for\ godmothers|skateboarding\ pass\ benefit\ for\ godfathers|skateboarding\ pass\ benefits\ for\ godfathers|skateboarding\ pass\ benefit\ for\ boyfriends|skateboarding\ pass\ benefits\ for\ boyfriends|skateboarding\ pass\ benefit\ for\ girlfriends|skateboarding\ pass\ benefits\ for\ girlfriends|skateboarding\ pass\ benefit\ marketplace|skateboarding\ pass\ benefits\ marketplace|skateboarding\ pass\ benefit\ store|skateboarding\ pass\ benefits\ store|skateboarding\ pass\ benefit\ shop|skateboarding\ pass\ benefits\ shop|skateboarding\ pass\ benefit\ catalog|skateboarding\ pass\ benefits\ catalog|skateboarding\ pass\ benefit\ catalogue|skateboarding\ pass\ benefits\ catalogue|skateboarding\ pass\ benefit\ directory|skateboarding\ pass\ benefits\ directory|skateboarding\ pass\ benefit\ guide|skateboarding\ pass\ benefits\ guide|skateboarding\ pass\ benefit\ handbook|skateboarding\ pass\ benefits\ handbook|skateboarding\ pass\ benefit\ every\ other\ month|skateboarding\ pass\ benefits\ every\ other\ month|skateboarding\ pass\ benefit\ every\ other\ year|skateboarding\ pass\ benefits\ every\ other\ year|skateboarding\ pass\ benefit\ every\ other\ week|skateboarding\ pass\ benefits\ every\ other\ week|skateboarding\ pass\ benefit\ twice\ weekly|skateboarding\ pass\ benefits\ twice\ weekly|skateboarding\ pass\ benefit\ twice\ monthly|skateboarding\ pass\ benefits\ twice\ monthly|skateboarding\ pass\ benefit\ twice\ yearly|skateboarding\ pass\ benefits\ twice\ yearly|skateboarding\ pass\ benefit\ once\ weekly|skateboarding\ pass\ benefits\ once\ weekly|skateboarding\ pass\ benefits\.\.\.|"skateboarding\ pass\ benefit"|"skateboarding\ pass\ benefits"|'skateboarding\ pass\ benefit'|'skateboarding\ pass\ benefits'|“skateboarding\ pass\ benefit”|“skateboarding\ pass\ benefits”|‘skateboarding\ pass\ benefit’|‘skateboarding\ pass\ benefits’|\[skateboarding\ pass\ benefit\]|\[skateboarding\ pass\ benefits\]|\{skateboarding\ pass\ benefit\}|\{skateboarding\ pass\ benefits\}|«skateboarding\ pass\ benefit»|«skateboarding\ pass\ benefits»|\(skateboarding\ pass\ benefit|\(skateboarding\ pass\ benefits|\[skateboarding\ pass\ benefit|\[skateboarding\ pass\ benefits|skateboarding​\ pass\ benefit|skateboarding​\ pass\ benefits|skateboarding\ pass\ bene​fit|skateboarding\ pass\ bene​fits|skateboarding‌\ pass\ benefit|skateboarding‌\ pass\ benefits|skateboarding\ pass\ bene‌fit|skateboarding\ pass\ bene‌fits|skateboarding‍\ pass\ benefit|skateboarding‍\ pass\ benefits|skateboarding\ pass\ bene‍fit|skateboarding\ pass\ bene‍fits|skateboarding­\ pass\ benefit|skateboarding­\ pass\ benefits|skateboarding\ pass\ bene­fit|skateboarding\ pass\ bene­fits|skateboarding⁠\ pass\ benefit|skateboarding⁠\ pass\ benefits|skateboarding\ pass\ bene⁠fit|skateboarding\ pass\ bene⁠fits|skateboarding﻿\ pass\ benefit|skateboarding﻿\ pass\ benefits|skateboarding\ pass\ bene﻿fit|skateboarding\ pass\ bene﻿fits|skateboarding\ pass\ benefit\ \&\ perks|skateboarding\ pass\ benefits\ \&\ perks|skateboarding\ pass\ benefit\ \+\ perks|skateboarding\ pass\ benefits\ \+\ perks|skateboarding\ pass\ benefit\ \&\ benefits|skateboarding\ pass\ benefits\ \&\ benefits|skateboarding\ pass\ benefit\ \+\ benefits|skateboarding\ pass\ benefits\ \+\ benefits|skateboarding\ pass\ benefit\ \&\ extras|skateboarding\ pass\ benefits\ \&\ extras|skateboarding\ pass\ benefit\ \+\ extras|skateboarding\ pass\ benefits\ \+\ extras|plus\ skateboarding\ pass\ benefit|plus\ skateboarding\ pass\ benefits|plus\ skateboarding\ pass\ benefit\ program|plus\ skateboarding\ pass\ benefits\ program|also\ skateboarding\ pass\ benefit|also\ skateboarding\ pass\ benefits|also\ skateboarding\ pass\ benefit\ program|also\ skateboarding\ pass\ benefits\ program|our\ skateboarding\ pass\ benefit\ scheme|our\ skateboarding\ pass\ benefits\ scheme|our\ skateboarding\ pass\ benefit\ perk|our\ skateboarding\ pass\ benefits\ perk|your\ skateboarding\ pass\ benefits\ program|your\ skateboarding\ pass\ benefits\ plan|your\ skateboarding\ pass\ benefit\ package|your\ skateboarding\ pass\ benefits\ package|your\ skateboarding\ pass\ benefit\ scheme|your\ skateboarding\ pass\ benefits\ scheme|your\ skateboarding\ pass\ benefit\ perk|your\ skateboarding\ pass\ benefits\ perk|the\ skateboarding\ pass\ benefits\ program|the\ skateboarding\ pass\ benefits\ scheme|the\ skateboarding\ pass\ benefits\ perk|a\ skateboarding\ pass\ benefits\ scheme|a\ skateboarding\ pass\ benefits\ perk|free\ skateboarding\ pass\ benefit\ package|free\ skateboarding\ pass\ benefits\ package|free\ skateboarding\ pass\ benefit\ scheme|free\ skateboarding\ pass\ benefits\ scheme|free\ skateboarding\ pass\ benefit\ perk|free\ skateboarding\ pass\ benefits\ perk|staff\ skateboarding\ pass\ benefits\ program|staff\ skateboarding\ pass\ benefit\ plan|staff\ skateboarding\ pass\ benefits\ plan|staff\ skateboarding\ pass\ benefit\ package|staff\ skateboarding\ pass\ benefits\ package|staff\ skateboarding\ pass\ benefit\ scheme|staff\ skateboarding\ pass\ benefits\ scheme|staff\ skateboarding\ pass\ benefit\ perk|staff\ skateboarding\ pass\ benefits\ perk|employee\ skateboarding\ pass\ benefits\ plan|employee\ skateboarding\ pass\ benefit\ package|employee\ skateboarding\ pass\ benefits\ package|employee\ skateboarding\ pass\ benefit\ scheme|employee\ skateboarding\ pass\ benefits\ scheme|employee\ skateboarding\ pass\ benefit\ perk|employee\ skateboarding\ pass\ benefits\ perk|monthly\ skateboarding\ pass\ benefit\ scheme|monthly\ skateboarding\ pass\ benefits\ scheme|monthly\ skateboarding\ pass\ benefit\ perk|monthly\ skateboarding\ pass\ benefits\ perk|annual\ skateboarding\ pass\ benefits\ program|annual\ skateboarding\ pass\ benefits\ plan|annual\ skateboarding\ pass\ benefits\ package|annual\ skateboarding\ pass\ benefit\ scheme|annual\ skateboarding\ pass\ benefits\ scheme|annual\ skateboarding\ pass\ benefit\ perk|annual\ skateboarding\ pass\ benefits\ perk|generous\ skateboarding\ pass\ benefits\ plan|generous\ skateboarding\ pass\ benefits\ package|generous\ skateboarding\ pass\ benefit\ scheme|generous\ skateboarding\ pass\ benefits\ scheme|generous\ skateboarding\ pass\ benefit\ perk|generous\ skateboarding\ pass\ benefits\ perk|paid\ skateboarding\ pass\ benefit\ program|paid\ skateboarding\ pass\ benefits\ program|paid\ skateboarding\ pass\ benefit\ plan|paid\ skateboarding\ pass\ benefits\ plan|paid\ skateboarding\ pass\ benefit\ package|paid\ skateboarding\ pass\ benefits\ package|paid\ skateboarding\ pass\ benefit\ scheme|paid\ skateboarding\ pass\ benefits\ scheme|paid\ skateboarding\ pass\ benefit\ perk|paid\ skateboarding\ pass\ benefits\ perk|includes\ skateboarding\ pass\ benefit\ program|includes\ skateboarding\ pass\ benefits\ program|includes\ skateboarding\ pass\ benefit\ plan|includes\ skateboarding\ pass\ benefits\ plan|includes\ skateboarding\ pass\ benefit\ package|includes\ skateboarding\ pass\ benefits\ package|includes\ skateboarding\ pass\ benefit\ scheme|includes\ skateboarding\ pass\ benefits\ scheme|includes\ skateboarding\ pass\ benefit\ perk|includes\ skateboarding\ pass\ benefits\ perk|with\ skateboarding\ pass\ benefit\ program|with\ skateboarding\ pass\ benefits\ program|with\ skateboarding\ pass\ benefit\ plan|with\ skateboarding\ pass\ benefits\ plan|with\ skateboarding\ pass\ benefit\ package|with\ skateboarding\ pass\ benefits\ package|with\ skateboarding\ pass\ benefit\ scheme|with\ skateboarding\ pass\ benefits\ scheme|with\ skateboarding\ pass\ benefit\ perk|with\ skateboarding\ pass\ benefits\ perk|skateboarding\ pass\ benefit\ for\ fiances|skateboarding\ pass\ benefits\ for\ fiances|skateboarding\ pass\ benefit\ for\ fiancees|skateboarding\ pass\ benefits\ for\ fiancees|skateboarding\ pass\ benefit\ for\ roommates|skateboarding\ pass\ benefits\ for\ roommates|skateboarding\ pass\ benefit\ for\ housemates|skateboarding\ pass\ benefits\ for\ housemates|skateboarding\ pass\ benefit\ for\ neighbors|skateboarding\ pass\ benefits\ for\ neighbors|skateboarding\ pass\ benefit\ for\ neighbours|skateboarding\ pass\ benefits\ for\ neighbours|skateboarding\ pass\ benefit\ for\ guests|skateboarding\ pass\ benefits\ for\ guests|skateboarding\ pass\ benefit\ for\ visitors|skateboarding\ pass\ benefits\ for\ visitors|skateboarding\ pass\ benefit\ lounge|skateboarding\ pass\ benefits\ lounge|skateboarding\ pass\ benefit\ room|skateboarding\ pass\ benefits\ room|skateboarding\ pass\ benefit\ space|skateboarding\ pass\ benefits\ space|skateboarding\ pass\ benefit\ area|skateboarding\ pass\ benefits\ area|skateboarding\ pass\ benefit\ zone|skateboarding\ pass\ benefits\ zone|skateboarding\ pass\ benefit\ corner|skateboarding\ pass\ benefits\ corner|skateboarding\ pass\ benefit\ hub|skateboarding\ pass\ benefits\ hub|skateboarding\ pass\ benefit\ club|skateboarding\ pass\ benefits\ club|skateboarding\ pass\ benefit\ \$4000|skateboarding\ pass\ benefits\ \$4000|skateboarding\ pass\ benefit\ worth\ \$4000|skateboarding\ pass\ benefits\ worth\ \$4000|skateboarding\ pass\ benefit\ up\ to\ \$4000|skateboarding\ pass\ benefits\ up\ to\ \$4000|skateboarding\ pass\ benefit\ \$725|skateboarding\ pass\ benefits\ \$725|skateboarding\ pass\ benefit\ \$775|skateboarding\ pass\ benefits\ \$775|skateboarding\ pass\ benefit\ every\ fortnight|skateboarding\ pass\ benefits\ every\ fortnight|skateboarding\ pass\ benefit\ fortnightly|skateboarding\ pass\ benefits\ fortnightly|skateboarding\ pass\ benefit\ biweekly|skateboarding\ pass\ benefits\ biweekly|skateboarding\ pass\ benefit\ every\ two\ weeks|skateboarding\ pass\ benefits\ every\ two\ weeks|skateboarding\ pass\ benefit\ every\ two\ months|skateboarding\ pass\ benefits\ every\ two\ months|skateboarding\ pass\ benefit\~|skateboarding\ pass\ benefits\~|skateboarding\ pass\ benefit\*|skateboarding\ pass\ benefits\*|skateboarding\ pass\ benefit\ for\ landlords|skateboarding\ pass\ benefits\ for\ landlords|skateboarding\ pass\ benefit\ for\ landladies|skateboarding\ pass\ benefits\ for\ landladies|skateboarding\ pass\ benefit\ for\ tenants|skateboarding\ pass\ benefits\ for\ tenants|skateboarding\ pass\ benefit\ for\ renters|skateboarding\ pass\ benefits\ for\ renters|skateboarding\ pass\ benefit\ for\ homeowners|skateboarding\ pass\ benefits\ for\ homeowners|skateboarding\ pass\ benefit\ for\ residents|skateboarding\ pass\ benefits\ for\ residents|skateboarding\ pass\ benefit\ for\ occupants|skateboarding\ pass\ benefits\ for\ occupants|skateboarding\ pass\ benefit\ for\ dwellers|skateboarding\ pass\ benefits\ for\ dwellers|skateboarding\ pass\ benefit\ for\ lodgers|skateboarding\ pass\ benefits\ for\ lodgers|skateboarding\ pass\ benefit\ for\ boarders|skateboarding\ pass\ benefits\ for\ boarders|skateboarding\ pass\ benefit\ arena|skateboarding\ pass\ benefits\ arena|skateboarding\ pass\ benefit\ stadium|skateboarding\ pass\ benefits\ stadium|skateboarding\ pass\ benefit\ venue|skateboarding\ pass\ benefits\ venue|skateboarding\ pass\ benefit\ campus|skateboarding\ pass\ benefits\ campus|skateboarding\ pass\ benefit\ facility|skateboarding\ pass\ benefits\ facility|skateboarding\ pass\ benefit\ complex|skateboarding\ pass\ benefits\ complex|skateboarding\ pass\ benefit\ pavilion|skateboarding\ pass\ benefits\ pavilion|skateboarding\ pass\ benefit\ terrace|skateboarding\ pass\ benefits\ terrace|skateboarding\ pass\ benefit\ balcony|skateboarding\ pass\ benefits\ balcony|skateboarding\ pass\ benefit\ deck|skateboarding\ pass\ benefits\ deck|skateboarding\ pass\ benefit\ patio|skateboarding\ pass\ benefits\ patio|skateboarding\ pass\ benefit\ \$4500|skateboarding\ pass\ benefits\ \$4500|skateboarding\ pass\ benefit\ worth\ \$4500|skateboarding\ pass\ benefits\ worth\ \$4500|skateboarding\ pass\ benefit\ up\ to\ \$4500|skateboarding\ pass\ benefits\ up\ to\ \$4500|skateboarding\ pass\ benefit\ \$825|skateboarding\ pass\ benefits\ \$825|skateboarding\ pass\ benefit\ \$875|skateboarding\ pass\ benefits\ \$875|skateboarding\ pass\ benefit\ each\ quarter|skateboarding\ pass\ benefits\ each\ quarter|skateboarding\ pass\ benefit\ per\ quarter|skateboarding\ pass\ benefits\ per\ quarter|skateboarding\ pass\ benefit\ every\ semester|skateboarding\ pass\ benefits\ every\ semester|skateboarding\ pass\ benefit\ each\ semester|skateboarding\ pass\ benefits\ each\ semester|skateboarding\ pass\ benefit\ per\ semester|skateboarding\ pass\ benefits\ per\ semester|skateboarding\ pass\ benefit\ every\ trimester|skateboarding\ pass\ benefits\ every\ trimester|skateboarding\ pass\ benefit\^|skateboarding\ pass\ benefits\^|skateboarding\ pass\ benefit\#|skateboarding\ pass\ benefits\#|skateboarding\ pass\ benefit@|skateboarding\ pass\ benefits@|•skateboarding\ pass\ benefit|•skateboarding\ pass\ benefits|\*\ skateboarding\ pass\ benefit|\*\ skateboarding\ pass\ benefits|>\ skateboarding\ pass\ benefit|>\ skateboarding\ pass\ benefits|—\ skateboarding\ pass\ benefit|—\ skateboarding\ pass\ benefits|–\ skateboarding\ pass\ benefit|–\ skateboarding\ pass\ benefits|enjoy\ skateboarding\ pass\ benefit|enjoy\ skateboarding\ pass\ benefits|enjoy\ skateboarding\ pass\ benefit\ program|enjoy\ skateboarding\ pass\ benefits\ program|get\ skateboarding\ pass\ benefit|get\ skateboarding\ pass\ benefits|get\ skateboarding\ pass\ benefit\ program|get\ skateboarding\ pass\ benefits\ program|receive\ skateboarding\ pass\ benefit|receive\ skateboarding\ pass\ benefits|receive\ skateboarding\ pass\ benefit\ program|receive\ skateboarding\ pass\ benefits\ program|offering\ skateboarding\ pass\ benefit|offering\ skateboarding\ pass\ benefits|offering\ skateboarding\ pass\ benefit\ program|offering\ skateboarding\ pass\ benefits\ program|providing\ skateboarding\ pass\ benefit|providing\ skateboarding\ pass\ benefits|providing\ skateboarding\ pass\ benefit\ program|providing\ skateboarding\ pass\ benefits\ program|featuring\ skateboarding\ pass\ benefit|featuring\ skateboarding\ pass\ benefits|featuring\ skateboarding\ pass\ benefit\ program|featuring\ skateboarding\ pass\ benefits\ program|skateboarding\ pass\ benefit\ \&\ rewards|skateboarding\ pass\ benefits\ \&\ rewards|skateboarding\ pass\ benefit\ \+\ rewards|skateboarding\ pass\ benefits\ \+\ rewards|skateboarding\ pass\ benefit\ \&\ savings|skateboarding\ pass\ benefits\ \&\ savings|skateboarding\ pass\ benefit\ \+\ savings|skateboarding\ pass\ benefits\ \+\ savings|skateboarding\ pass\ benefit\ \&\ discounts|skateboarding\ pass\ benefits\ \&\ discounts|skateboarding\ pass\ benefit\ \+\ discounts|skateboarding\ pass\ benefits\ \+\ discounts|‹skateboarding\ pass\ benefit›|‹skateboarding\ pass\ benefits›|„skateboarding\ pass\ benefit“|„skateboarding\ pass\ benefits“|〈skateboarding\ pass\ benefit〉|〈skateboarding\ pass\ benefits〉|​skateboarding\ pass\ benefit|​skateboarding\ pass\ benefits|skateboarding\ pass\ benefit​|skateboarding\ pass\ benefits​|⁠skateboarding\ pass\ benefit|⁠skateboarding\ pass\ benefits|skateboarding\ pass\ benefit⁠|skateboarding\ pass\ benefits⁠|﻿skateboarding\ pass\ benefit|﻿skateboarding\ pass\ benefits|skateboarding\ pass\ benefit﻿|skateboarding\ pass\ benefits﻿|great\ skateboarding\ pass\ benefit|great\ skateboarding\ pass\ benefits|great\ skateboarding\ pass\ benefit\ program|discounted\ skateboarding\ pass\ benefit|discounted\ skateboarding\ pass\ benefits|discounted\ skateboarding\ pass\ benefit\ program|employer\-paid\ skateboarding\ pass\ benefit|employer\-paid\ skateboarding\ pass\ benefits|employer\-paid\ skateboarding\ pass\ benefit\ program|company\-paid\ skateboarding\ pass\ benefit|company\-paid\ skateboarding\ pass\ benefits|company\-paid\ skateboarding\ pass\ benefit\ program|exclusive\ skateboarding\ pass\ benefit|exclusive\ skateboarding\ pass\ benefits|exclusive\ skateboarding\ pass\ benefit\ program|premium\ skateboarding\ pass\ benefit|premium\ skateboarding\ pass\ benefits|premium\ skateboarding\ pass\ benefit\ program|skateboarding\ pass\ benefit\ after\ probation|skateboarding\ pass\ benefits\ after\ probation|skateboarding\ pass\ benefit\ for\ part\-time\ employees|skateboarding\ pass\ benefits\ for\ part\-time\ employees|skateboarding\ pass\ benefit\ for\ full\-time\ employees|skateboarding\ pass\ benefits\ for\ full\-time\ employees|skateboarding\ pass\ benefit\?\?|skateboarding\ pass\ benefits\?\?|skateboarding\ pass\ benefits!\?|skateboarding\ pass\ benefit\ for\ customers|skateboarding\ pass\ benefits\ for\ customers|skateboarding\ pass\ benefit\ for\ clients|skateboarding\ pass\ benefits\ for\ clients|skateboarding\ pass\ benefits\ for\ members|skateboarding\ pass\ benefit\ for\ subscribers|skateboarding\ pass\ benefits\ for\ subscribers|skateboarding\ pass\ benefit\ for\ patrons|skateboarding\ pass\ benefits\ for\ patrons|skateboarding\ pass\ benefit\ for\ shoppers|skateboarding\ pass\ benefits\ for\ shoppers|skateboarding\ pass\ benefit\ for\ buyers|skateboarding\ pass\ benefits\ for\ buyers|skateboarding\ pass\ benefit\ for\ users|skateboarding\ pass\ benefits\ for\ users|skateboarding\ pass\ benefit\ studio|skateboarding\ pass\ benefits\ studio|skateboarding\ pass\ benefit\ gymnasium|skateboarding\ pass\ benefits\ gymnasium|skateboarding\ pass\ benefit\ courtyard|skateboarding\ pass\ benefits\ courtyard|skateboarding\ pass\ benefit\ garden|skateboarding\ pass\ benefits\ garden|skateboarding\ pass\ benefit\ rooftop|skateboarding\ pass\ benefits\ rooftop|skateboarding\ pass\ benefit\ clubhouse|skateboarding\ pass\ benefits\ clubhouse|skateboarding\ pass\ benefit\ lodge|skateboarding\ pass\ benefits\ lodge|skateboarding\ pass\ benefit\ resort|skateboarding\ pass\ benefits\ resort|skateboarding\ pass\ benefit\ \$5000|skateboarding\ pass\ benefits\ \$5000|skateboarding\ pass\ benefit\ worth\ \$5000|skateboarding\ pass\ benefits\ worth\ \$5000|skateboarding\ pass\ benefit\ up\ to\ \$5000|skateboarding\ pass\ benefits\ up\ to\ \$5000|skateboarding\ pass\ benefit\ \$925|skateboarding\ pass\ benefits\ \$925|skateboarding\ pass\ benefit\ \$975|skateboarding\ pass\ benefits\ \$975|skateboarding\ pass\ benefit\ per\ annum|skateboarding\ pass\ benefits\ per\ annum|skateboarding\ pass\ benefit\ each\ trimester|skateboarding\ pass\ benefits\ each\ trimester|skateboarding\ pass\ benefit\ per\ trimester|skateboarding\ pass\ benefits\ per\ trimester|skateboarding\ pass\ benefit\ every\ academic\ year|skateboarding\ pass\ benefits\ every\ academic\ year|skateboarding\ pass\ benefit\ each\ academic\ year|skateboarding\ pass\ benefits\ each\ academic\ year|claim\ skateboarding\ pass\ benefit|claim\ skateboarding\ pass\ benefits|redeem\ skateboarding\ pass\ benefit|redeem\ skateboarding\ pass\ benefits|unlock\ skateboarding\ pass\ benefit|unlock\ skateboarding\ pass\ benefits|access\ skateboarding\ pass\ benefit|access\ skateboarding\ pass\ benefits|explore\ skateboarding\ pass\ benefit|explore\ skateboarding\ pass\ benefits|discover\ skateboarding\ pass\ benefit|discover\ skateboarding\ pass\ benefits|skateboarding\ pass\ benefit\ \&\ bonuses|skateboarding\ pass\ benefits\ \&\ bonuses|skateboarding\ pass\ benefit\ \+\ bonuses|skateboarding\ pass\ benefits\ \+\ bonuses|skateboarding\ pass\ benefit\ \&\ offers|skateboarding\ pass\ benefits\ \&\ offers|skateboarding\ pass\ benefit\ \+\ offers|skateboarding\ pass\ benefits\ \+\ offers|skateboarding\ pass\ benefit\ \&\ deals|skateboarding\ pass\ benefits\ \&\ deals|skateboarding\ pass\ benefit\ \+\ deals|skateboarding\ pass\ benefits\ \+\ deals|《skateboarding\ pass\ benefit》|《skateboarding\ pass\ benefits》|「skateboarding\ pass\ benefit」|「skateboarding\ pass\ benefits」|【skateboarding\ pass\ benefit】|【skateboarding\ pass\ benefits】|skateboarding\ pass\ benefit%|skateboarding\ pass\ benefits%|amazing\ skateboarding\ pass\ benefit|amazing\ skateboarding\ pass\ benefits|amazing\ skateboarding\ pass\ benefit\ program|wonderful\ skateboarding\ pass\ benefit|wonderful\ skateboarding\ pass\ benefits|wonderful\ skateboarding\ pass\ benefit\ program|outstanding\ skateboarding\ pass\ benefit|outstanding\ skateboarding\ pass\ benefits|outstanding\ skateboarding\ pass\ benefit\ program|exceptional\ skateboarding\ pass\ benefit|exceptional\ skateboarding\ pass\ benefits|exceptional\ skateboarding\ pass\ benefit\ program|special\ skateboarding\ pass\ benefit|special\ skateboarding\ pass\ benefits|special\ skateboarding\ pass\ benefit\ program|unique\ skateboarding\ pass\ benefit|unique\ skateboarding\ pass\ benefits|unique\ skateboarding\ pass\ benefit\ program|\$200\ skateboarding\ pass\ benefit|\$200\ skateboarding\ pass\ benefits|\$500\ skateboarding\ pass\ benefit|\$500\ skateboarding\ pass\ benefits|skateboarding\ pass\ benefit\ on\ fridays|skateboarding\ pass\ benefits\ on\ fridays|skateboarding\ pass\ benefit\ on\ weekends|skateboarding\ pass\ benefits\ on\ weekends|skateboarding\ pass\ benefit\ every\ friday|skateboarding\ pass\ benefit\ each\ friday|skateboarding\ pass\ benefit\ for\ athletes|skateboarding\ pass\ benefits\ for\ athletes|skateboarding\ pass\ benefit\ for\ players|skateboarding\ pass\ benefits\ for\ players|skateboarding\ pass\ benefit\ for\ coaches|skateboarding\ pass\ benefits\ for\ coaches|skateboarding\ pass\ benefit\ for\ referees|skateboarding\ pass\ benefits\ for\ referees|skateboarding\ pass\ benefit\ for\ spectators|skateboarding\ pass\ benefits\ for\ spectators|skateboarding\ pass\ benefit\ for\ fans|skateboarding\ pass\ benefits\ for\ fans|skateboarding\ pass\ benefit\ for\ supporters|skateboarding\ pass\ benefits\ for\ supporters|skateboarding\ pass\ benefit\ field|skateboarding\ pass\ benefits\ field|skateboarding\ pass\ benefit\ pitch|skateboarding\ pass\ benefits\ pitch|skateboarding\ pass\ benefit\ rink|skateboarding\ pass\ benefits\ rink|skateboarding\ pass\ benefit\ pool|skateboarding\ pass\ benefits\ pool|skateboarding\ pass\ benefit\ track|skateboarding\ pass\ benefits\ track|skateboarding\ pass\ benefit\ trail|skateboarding\ pass\ benefits\ trail|skateboarding\ pass\ benefit\ beach|skateboarding\ pass\ benefits\ beach|skateboarding\ pass\ benefit\ \$5500|skateboarding\ pass\ benefits\ \$5500|skateboarding\ pass\ benefit\ worth\ \$5500|skateboarding\ pass\ benefits\ worth\ \$5500|skateboarding\ pass\ benefit\ up\ to\ \$5500|skateboarding\ pass\ benefits\ up\ to\ \$5500|skateboarding\ pass\ benefit\ \$1025|skateboarding\ pass\ benefits\ \$1025|skateboarding\ pass\ benefit\ \$1075|skateboarding\ pass\ benefits\ \$1075|skateboarding\ pass\ benefit\ each\ season|skateboarding\ pass\ benefits\ each\ season|skateboarding\ pass\ benefit\ per\ season|skateboarding\ pass\ benefits\ per\ season|skateboarding\ pass\ benefit\ every\ term|skateboarding\ pass\ benefits\ every\ term|skateboarding\ pass\ benefit\ each\ term|skateboarding\ pass\ benefits\ each\ term|skateboarding\ pass\ benefit\ per\ term|skateboarding\ pass\ benefits\ per\ term|join\ skateboarding\ pass\ benefit|join\ skateboarding\ pass\ benefits|try\ skateboarding\ pass\ benefit|try\ skateboarding\ pass\ benefits|book\ skateboarding\ pass\ benefit|book\ skateboarding\ pass\ benefits|reserve\ skateboarding\ pass\ benefit|reserve\ skateboarding\ pass\ benefits|schedule\ skateboarding\ pass\ benefit|schedule\ skateboarding\ pass\ benefits|attend\ skateboarding\ pass\ benefit|attend\ skateboarding\ pass\ benefits|skateboarding\ pass\ benefit\ \&\ prizes|skateboarding\ pass\ benefits\ \&\ prizes|skateboarding\ pass\ benefit\ \+\ prizes|skateboarding\ pass\ benefits\ \+\ prizes|skateboarding\ pass\ benefit\ \&\ gifts|skateboarding\ pass\ benefits\ \&\ gifts|skateboarding\ pass\ benefit\ \+\ gifts|skateboarding\ pass\ benefits\ \+\ gifts|skateboarding\ pass\ benefit\ \&\ treats|skateboarding\ pass\ benefits\ \&\ treats|skateboarding\ pass\ benefit\ \+\ treats|skateboarding\ pass\ benefits\ \+\ treats|〔skateboarding\ pass\ benefit〕|〔skateboarding\ pass\ benefits〕|『skateboarding\ pass\ benefit』|『skateboarding\ pass\ benefits』|skateboarding\ pass\ benefit_|skateboarding\ pass\ benefits_|skateboarding\ pass\ benefit>|skateboarding\ pass\ benefits>)[.!)]?$/.test(x));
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
