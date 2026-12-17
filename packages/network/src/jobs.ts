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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:ska\ pass\ benefit|ska\ pass\ benefit\ program|ska\ pass\ provided\ benefit|ska\ pass\ allowance\ benefit|ska\ pass\ stipend\ benefit|ska\ pass\ coverage\ benefit|ska\ pass\ perk\ benefit\ program|ska\ pass\ access\ benefit\ program|ska\ pass\ benefit\ provided|employee\ ska\ pass\ benefit|ska\ pass\ benefit\ program\ provided|ska\ pass\ benefits|ska\ pass\ benefit\ included|ska\ pass\ benefit\ package|includes\ ska\ pass\ benefit|free\ ska\ pass\ benefit|ska\ pass\ benefit\-program|ska\-pass\ benefit\-program|ska\ pass\ benefit\ plan|ska\ pass\ benefit\ offered|ska\ pass\ benefits\ program|ska\ pass\-benefit|ska\-pass\ benefit|ska\-pass\-benefit|ska\ pass\-benefit\ program|ska\ pass\ benefits\ package|employee\ ska\ pass\ benefits|ska\ pass\ benefits\ included|ska\-pass\ benefits|ska\ pass\ benefits\ plan|ska\ pass\ benefits\ offered|includes\ ska\ pass\ benefits|free\ ska\ pass\ benefits|a\ ska\ pass\ benefit|the\ ska\ pass\ benefit|\(ska\ pass\ benefit\)|ska\ pass\ benefit\?|ska\ pass\ benefit:|ska\ pass\ benefits\ program\ provided|ska–pass\ benefit|a\ ska\ pass\ benefits|the\ ska\ pass\ benefits|free\ ska\ pass\ benefits\ program|includes\ ska\ pass\ benefit\ program|free\ ska\ pass\ benefit\ program|ska\ pass\ benefit\ available|ska\ pass\ benefits\ available|employee\ ska\ pass\ benefits\ program|our\ ska\ pass\ benefit|with\ ska\ pass\ benefit|ska\ pass–benefit|ska\ pass\ benefit\ for\ employees|ska\ pass\ benefits\ for\ employees|ska\ pass\ benefit\ for\ all\ employees|ska\ pass\ benefits\ for\ all\ employees|ska\ pass\ benefit\ for\ staff|ska\ pass\ benefits\ for\ staff|ska\ pass\ benefit\ for\ all\ staff|ska\ pass\ benefits\ for\ all\ staff|ska—pass\ benefit|ska\ pass—benefit|ska—pass\ benefits|ska\ pass—benefits|ska–pass\ benefits|ska\ pass–benefits|ska\ pass\-benefits|ska\-pass\-benefits|ska\ pass\-benefits\ program|ska\-pass\ benefits\ program|ska\-pass\ benefit\ program|ska\-pass\ benefit\ plan|ska\-pass\ benefits\ plan|ska\ pass\ benefit\ programs|ska\ pass\ benefits\ programs|ska\ pass\ benefits\-program|ska–pass\ benefit\ program|ska—pass\ benefit\ program|a\ ska\ pass\ benefit\ program|the\ ska\ pass\ benefit\ program|a\ ska\ pass\ benefits\ program|ska–pass–benefit|ska–pass–benefits|ska—pass—benefit|ska\ pass\ benefit\ for\ team|ska\ pass\ benefits\ for\ team|ska\ pass\ benefit\ for\ the\ team|ska\ pass\ benefits\ for\ the\ team|including\ ska\ pass\ benefit|including\ ska\ pass\ benefits|includes\ a\ ska\ pass\ benefit|includes\ the\ ska\ pass\ benefit|including\ a\ ska\ pass\ benefit|including\ the\ ska\ pass\ benefit|your\ ska\ pass\ benefit|ska\ pass\ benefit\ packages|ska\ pass\ benefit\ plans|ska\ pass\ benefits\ packages|ska\ pass\ benefits\ plans|ska\ pass\ benefit\ for\ everyone|ska\ pass\ benefits\ for\ everyone|ska\ pass\ benefit\ for\ members|ska\ pass\ benefit\ for\ workers|ska—pass—benefits|ska\ pass\ benefit\ for\ team\ members|ska\ pass\ benefits\ for\ team\ members|ska\ pass\ benefit\ for\ the\ team\ members|ska\ pass\ benefits\ for\ the\ team\ members|ska\ pass\ benefit\ for\ all\ team\ members|ska\ pass\ benefit\ for\ colleagues|ska\ pass\ benefits\ for\ colleagues|ska\ pass\ benefit\ for\ teammates|ska\ pass\ benefits\ for\ teammates|ska\ pass\ benefits\ for\ workers|ska\ pass\ benefit\ for\ all\ workers|ska\ pass\ benefit\ for\ personnel|ska\ pass\ benefits\ for\ personnel|ska\ pass\ benefits\ for\ all\ workers|ska\ pass\ benefits\ for\ all\ team\ members|ska\ pass\ benefit\ for\ all\ colleagues|ska\ pass\ benefits\ for\ all\ colleagues|ska\ pass\ benefit\ for\ all\ teammates|ska\ pass\ benefits\ for\ all\ teammates|ska\ pass\ benefit\ for\ all\ personnel|ska\ pass\ benefits\ for\ all\ personnel|ska\ pass\ benefits\ for\ all\ members|ska\ pass\ benefit\ for\ all\ members|ska\ pass\ benefit\ program\ for\ employees|ska\ pass\ benefits\ program\ for\ employees|ska\ pass\ benefit\ plan\ for\ staff|ska\ pass\ benefits\ plan\ for\ staff|ska\ pass\ benefit\ program\ for\ staff|ska\ pass\ benefit\ plan\ for\ employees|ska\ pass\ benefits\ program\ for\ staff|ska\ pass\ benefits\ plan\ for\ employees|ska\ pass\ benefit\ for\ our\ staff|ska\ pass\ benefits\ for\ our\ staff|ska\ pass\ benefit\ for\ our\ team|ska\ pass\ benefits\ for\ our\ team|ska\ pass\ benefit\ for\ our\ employees|employee\ ska\ pass\ benefit\ program|employee\ ska\ pass\ benefit\ plan|employees\ ska\ pass\ benefit\ program|staff\ ska\ pass\ benefit\ program|monthly\ ska\ pass\ benefit|monthly\ ska\ pass\ benefits|monthly\ ska\ pass\ benefit\ program|monthly\ ska\ pass\ benefits\ program|monthly\ ska\ pass\ benefit\ plan|monthly\ ska\ pass\ benefits\ plan|free\ ska\ pass\ benefit\ plan|free\ ska\ pass\ benefits\ plan|ska\ pass\ benefit\ plan\ provided|ska\ pass\ benefits\ plan\ provided|ska\ pass\ benefit\ package\ provided|our\ ska\ pass\ benefits|ska\-pass\ benefit\ for\ staff|ska\-pass\ benefits\ for\ staff|ska\-pass\ benefit\ for\ employees|ska\-pass\ benefit\ for\ team|ska\-pass\ benefit\ for\ all\ employees|ska\-pass\ benefit\ for\ all\ staff|ska\ pass\ benefit\ for\ contractors|ska\ pass\ benefits\ for\ contractors|ska\ pass\ benefit\ scheme|ska\ pass\ benefits\ scheme|a\ ska\-pass\-benefit|a\ ska\-pass\ benefit|a\ ska\ pass\-benefit|the\ ska\-pass\-benefit|the\ ska\-pass\ benefits|the\ ska\ pass\-benefits|the\ ska\-pass\-benefits|ska\-pass\ benefits\ programs|ska\-pass\-benefits\ programs|ska\ pass\-benefits\ programs|annual\ ska\ pass\ benefit|annual\ ska\ pass\ benefits|annual\ ska\ pass\ benefit\ program|annual\ ska\ pass\ benefit\ plan|ska\ pass\ benefit\ for\ interns|ska\ pass\ benefits\ for\ interns|ska\ pass\ benefit\ program\ for\ interns|generous\ ska\ pass\ benefit|generous\ ska\ pass\ benefits|ska\ pass\ benefit\ for\ you|ska\ pass\ benefits\ for\ you|with\ a\ ska\ pass\ benefit|with\ a\ ska\ pass\ benefits|ska\ pass\ benefit\ program\ for\ team|ska\ pass\ benefits\ program\ for\ team|ska\ pass\ benefit\ plan\ for\ team|ska\ pass\ benefits\ plan\ for\ team|ska\ pass\ benefit\ program\ for\ the\ team|ska\ pass\ benefit\ plan\ for\ the\ team|ska\ pass\ benefit\ program\ for\ our\ team|ska\ pass\ benefit\ plan\ for\ our\ team|ska\ pass\ benefit\ package\ for\ team|ska\ pass\ benefits\ package\ for\ team|ska\ pass\ benefit\ programs\ for\ team|ska\ pass\ benefit\ plans\ for\ team|ska\ pass\ benefit\ for\ new\ hires|ska\ pass\ benefits\ for\ new\ hires|ska\ pass\ benefit\ program\ for\ new\ hires|quarterly\ ska\ pass\ benefit|quarterly\ ska\ pass\ benefits|quarterly\ ska\ pass\ benefit\ program|quarterly\ ska\ pass\ benefit\ plan|ska\ passs\ benefit|ska\ passs\ benefits|ska\ pass\ benefit\ monthly|ska\ pass\ benefits\ monthly|wellness\ ska\ pass\ benefit|ska\ pass\ benefit\.\.\.|ska\ pass\ benefit\ program\ for\ all\ employees|ska\ pass\ benefit\ plan\ for\ all\ staff|ska\ pass\ benefit\ package\ for\ employees|ska\ pass\ benefit\ program\ for\ contractors|ska\ pass\ benefit\ scheme\ for\ employees|ska\ pass\ benefit\ available\ for\ employees|ska\ pass\ benefit\ included\ for\ staff|ska\ pass\ benefit\ stipend|ska\ pass\ benefit\ of\ \$100|ska\ pass\ benefits\ program\ for\ all\ employees|ska\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ ska\ pass\ benefit|free\ monthly\ ska\ pass\ benefits|monthly\ free\ ska\ pass\ benefit|free\ weekly\ ska\ pass\ benefit|free\ annual\ ska\ pass\ benefit|free\ quarterly\ ska\ pass\ benefit|weekly\ ska\ pass\ benefit|weekly\ ska\ pass\ benefits|daily\ ska\ pass\ benefit|daily\ ska\ pass\ benefits|generous\ ska\ pass\ benefit\ program|generous\ ska\ pass\ benefits\ program|generous\ ska\ pass\ benefit\ plan|generous\ ska\ pass\ benefit\ package|monthly\ ska\ pass\ benefit\ package|monthly\ ska\ pass\ benefits\ package|annual\ ska\ pass\ benefit\ package|quarterly\ ska\ pass\ benefit\ package|weekly\ ska\ pass\ benefit\ package|monthly\ ska\ pass\ stipend\ benefit|ska\ pass\ benefit\ entitlement|ska\ pass\ benefits\ entitlement|ska\ pass\ benefit\ offer|ska\ pass\ benefits\ offer|ska\ pass\ benefit\ perk|ska\ pass\ benefits\ perk|ska\ pass\ benefit\ available\ for\ staff|ska\ pass\ benefit\ \(included\)|ska\ pass\ benefits\ \(included\)|free\ ska\ pass\ benefit\ for\ staff|free\ ska\ pass\ benefits\ for\ staff|free\ ska\ pass\ benefit\ for\ employees|free\ ska\ pass\ benefits\ for\ employees|free\ ska\ pass\ benefit\ for\ team|free\ ska\ pass\ benefit\ for\ all\ staff|free\ ska\ pass\ benefit\ for\ our\ staff|free\ ska\ pass\ benefit\ for\ our\ team|our\ ska\ pass\ benefit\ program|our\ ska\ pass\ benefits\ program|our\ ska\ pass\ benefit\ plan|our\ ska\ pass\ benefits\ plan|our\ ska\ pass\ benefit\ package|our\ ska\ pass\ benefits\ package|your\ ska\ pass\ benefit\ program|your\ ska\ pass\ benefit\ plan|ska\ pass\ benefit\ for\ remote\ staff|ska\ pass\ benefits\ for\ remote\ staff|ska\ pass\ benefit\ for\ remote\ employees|ska\ pass\ benefits\ for\ remote\ employees|ska\ pass\ benefit\ for\ remote\ team|ska\ pass\ benefit\ for\ remote\ workers|ska\ pass\ benefit\ for\ remote\ team\ members|remote\ ska\ pass\ benefit|remote\ ska\ pass\ benefits|remote\ ska\ pass\ benefit\ program|ska\ pass\ benefit\ for\ hybrid\ staff|ska\ pass\ benefit\ for\ hybrid\ employees|hybrid\ ska\ pass\ benefit|ska\ pass\ benefit\ for\ on\-site\ staff|staff\ ska\ pass\ benefit|staff\ ska\ pass\ benefits|ska\ pass\ benefit\ schemes|ska\ pass\ benefits\ schemes|ska\ pass\ benefit\ of\ \$50|ska\ pass\ benefits\ of\ \$50|ska\ pass\ benefit\ of\ \$25|ska\ pass\ benefit\ of\ \$200|monthly\ free\ ska\ pass\ benefits|free\ monthly\ ska\ pass\ benefit\ program|with\ ska\ pass\ benefits|with\ the\ ska\ pass\ benefit|with\ the\ ska\ pass\ benefits|our\ ska\ pass\ benefit\ for\ staff|our\ ska\ pass\ benefits\ for\ staff|our\ ska\ pass\ benefit\ for\ employees|our\ ska\ pass\ benefit\ for\ team|your\ ska\ pass\ benefit\ for\ staff|ska\ pass\ benefits\ provided|ska\ pass\ benefit\ provided\ for\ staff|weekly\ ska\ pass\ benefit\ program|weekly\ ska\ pass\ benefits\ program|weekly\ ska\ pass\ benefit\ plan|daily\ ska\ pass\ benefit\ program|ska\ pass\ benefit\ for\ part\-timers|ska\ pass\ benefits\ for\ part\-timers|ska\ pass\ benefit\ for\ part\-time\ staff|ska\ pass\ benefit\ for\ full\-time\ staff|complimentary\ ska\ pass\ benefit|complimentary\ ska\ pass\ benefits|ska\ pass\ benefit\ for\ vendors|ska\ pass\ benefits\ for\ vendors|ska\ pass\ benefit\ onsite|ska\ pass\ benefits\ onsite|ska\ pass\ benefit\ on\-site|ska\ pass\ benefit\ for\ seasonal\ staff|ska\ pass\ benefits\ for\ seasonal\ staff|ska\ pass\ benefit\ for\ temporary\ staff|ska\ pass\ benefits\ for\ temporary\ staff|ska\ pass\ benefit\ for\ contract\ staff|ska\ pass\ benefits\ for\ contract\ staff|ska\ pass\ benefits\ for\ on\-site\ staff|ska\ pass\ benefits\ for\ on\-site\ employees|ska\ pass\ benefits\ for\ hybrid\ staff|ska\ pass\ benefits\ for\ hybrid\ employees|ska\ pass\ benefit\ for\ hybrid\ team|ska\ pass\ benefits\ for\ hybrid\ team|ska\ pass\ benefits\ for\ remote\ workers|ska\ pass\ benefit\ for\ on\-site\ team|ska\ pass\ benefits\ for\ on\-site\ team|ska\ pass\ benefit\ for\ on\-site\ workers|ska\ pass\ benefits\ for\ on\-site\ workers|ska\ pass\ benefit\ included\ for\ everyone|ska\ pass\ benefits\ included\ for\ everyone|ska\ pass\ benefit\ \(free\)|ska\ pass\ benefits\ \(free\)|ska\ pass\ benefit\ for\ seasonal\ employees|ska\ pass\ benefit\ for\ temporary\ employees|seasonal\ ska\ pass\ benefit|temporary\ ska\ pass\ benefit|ska\ pass\ benefit\ for\ seasonal\ workers|ska\ pass\ benefits\ for\ seasonal\ workers|ska\ pass\ benefit\ for\ contract\ workers|ska\ pass\ benefits\ for\ contract\ workers|ska\ pass\ benefit\ for\ hybrid\ workers|ska\ pass\ benefits\ for\ hybrid\ workers|ska\ pass\ benefit\ options|ska\ pass\ benefits\ options|ska\ pass\ benefit\ option|ska\ pass\ benefit\ for\ volunteers|ska\ pass\ benefits\ for\ volunteers|ska\ pass\ benefits\?|ska\ pass\ benefits:|ska\ pass\ benefits\.|ska\ pass\ benefits!|ska\ pass\ benefits\)|ska\ pass\ benefit\ included\ for\ all|employees\ ska\ pass\ benefit|employees\ ska\ pass\ benefits|a\ ska\ pass\ benefit\ for\ employees|a\ ska\ pass\ benefit\ for\ staff|the\ ska\ pass\ benefit\ for\ employees|the\ ska\ pass\ benefit\ for\ staff|ska\ pass\ benefit\ for\ the\ whole\ team|ska\ pass\ benefits\ for\ the\ whole\ team|ska\ pass\ benefit\ for\ everybody|ska\ pass\ benefits\ for\ everybody|paid\ ska\ pass\ benefit|paid\ ska\ pass\ benefits|ska\ pass\ benefit\ reimbursement|ska\ pass\ benefits\ reimbursement|ska\ pass\ benefit\ for\ new\ staff|ska\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ ska\ pass\ benefit|includes\ generous\ ska\ pass\ benefit|ska\ pass\ benefit\ for\ new\ employees|ska\ pass\ benefits\ for\ new\ employees|ska\ pass\ benefit\ for\ all|ska\ pass\ benefits\ for\ all|ska\ pass\ benefit\ for\ the\ staff|ska\ pass\ benefits\ for\ the\ staff|ska\ pass\ benefit\ for\ the\ employees|ska\ pass\ benefits\ for\ the\ employees|ska\ pass\ benefit\ for\ people|ska\ pass\ benefits\ for\ people|ska\ pass\ benefit\ for\ the\ office|ska\ pass\ benefits\ for\ the\ office|offers\ ska\ pass\ benefit|offers\ ska\ pass\ benefits|ska\ pass\ benefit\ at\ no\ cost|ska\ pass\ benefits\ at\ no\ cost|ska\ pass\ benefit\ annually|ska\ pass\ benefits\ annually|ska\ pass\ benefit\ yearly|ska\ pass\ benefits\ yearly|ska\ pass\ benefit\ for\ staff\ members|ska\ pass\ benefits\ for\ staff\ members|ska\ pass\ benefit\ of\ \$75|ska\ pass\ benefit\ of\ \$150|ska\ pass\ benefit\ of\ \$1000|yearly\ ska\ pass\ benefit|yearly\ ska\ pass\ benefits|we\ offer\ a\ ska\ pass\ benefit|we\ offer\ ska\ pass\ benefit|ska\ pass\ benefit\ applies|ska\ pass\ benefits\ apply|ska\ pass\ benefit\ eligibility|ska\ pass\ benefits\ eligibility|ska\ pass\ benefit\ for\ freelancers|ska\ pass\ benefits\ for\ freelancers|ska\ pass\ benefit\ for\ gig\ workers|ska\ pass\ benefit\ for\ shift\ workers|ska\ pass\ benefit\ for\ night\ staff|ska\ pass\ benefit\ for\ weekend\ staff|ska\ pass\ benefit\ for\ hourly\ staff|ska\ pass\ benefit\ for\ managers|ska\ pass\ benefit\ for\ directors|ska\ pass\ benefit\ for\ drivers|ska\ pass\ benefit\ for\ nurses|ska\ pass\ benefit\ for\ trainees|ska\ pass\ benefit\ for\ part\-time\ workers|ska\ pass\ benefits\ for\ part\-time\ workers|ska\ pass\ benefit\ for\ full\-time\ workers|ska\ pass\ benefits\ for\ full\-time\ workers|ska\ pass\ benefit\ for\ our\ contractors|ska\ pass\ benefits\ for\ our\ contractors|ska\ pass\ benefit\ of\ \$250|ska\ pass\ benefit\ of\ \$300|ska\ pass\ benefit\ worth\ \$100|ska\ pass\ benefit\ worth\ \$500|ska\ pass\ benefit\ up\ to\ \$100|ska\ pass\ benefits\ up\ to\ \$100|ska\ pass\ benefit\ \(monthly\)|ska\ pass\ benefits\ \(monthly\)|ska\ pass\ benefit\ \(remote\)|ska\ pass\ benefit\ \(for\ employees\)|ska\ pass\ benefit\ subsidy|ska\ pass\ benefit\ discount|ska\ pass\ benefit\ voucher|subsidized\ ska\ pass\ benefit|subsidized\ ska\ pass\ benefits|company\ ska\ pass\ benefit|company\ ska\ pass\ benefits|ska\ pass\ benefit\ –\ program|ska\ pass\ benefit\ –\ included|ska\ pass\ benefit!!|ska\ pass\ benefits!!|ska\ pass\ benefit!\?|ska\ pass\ benefit\ for\ students|ska\ pass\ benefits\ for\ students|ska\ pass\ benefit\ for\ learners|ska\ pass\ benefits\ for\ learners|ska\ pass\ benefit\ for\ pupils|ska\ pass\ benefit\ for\ teachers|ska\ pass\ benefit\ for\ parents|ska\ pass\ benefit\ for\ graduates|ska\ pass\ benefit\ for\ alumni|ska\ pass\ benefit\ for\ a\ student|student\ ska\ pass\ benefit|student\ ska\ pass\ benefits|ska\ pass\ benefit\ credit|ska\ pass\ benefits\ credit|ska\ pass\ benefit\ credits|ska\ pass\ benefit\ worth\ \$250|ska\ pass\ benefits\ worth\ \$250|ska\ pass\ benefit\ worth\ \$50|ska\ pass\ benefit\ worth\ \$200|ska\ pass\ benefit\ worth\ \$75|ska\ pass\ benefit\ worth\ \$150|ska\ pass\ benefit\ of\ \$500|ska\ pass\ benefits\ of\ \$500|ska\ pass\ benefit\ up\ to\ \$250|ska\ pass\ benefits\ up\ to\ \$250|ska\ pass\ benefit\ allowance|ska\ pass\ benefits\ allowance|ska\ pass\ benefit\ cashback|ska\ pass\ benefit\ rebate|ska\ pass\ benefit\ refund|ska\ pass\ benefit\-programs|ska\ pass\ benefits\-programs|ska\ pass\ benefit\-plans|ska\ pass\ benefit\-packages|ska\ pass\ benefit–program|ska\ pass\ benefit–programs|ska\ pass\ benefit–plan|ska\ pass\ benefit–plans|ska\ pass\ benefit–package|ska\ pass\ benefit–packages|ska\ pass\ benefits–program|ska\ pass\ benefits–programs|ska\ pass\ benefit—program|ska\ pass\ benefit—programs|ska\ pass\ benefit—plan|ska\ pass\ benefit—package|ska\ pass\ benefit\ \(staff\)|ska\ pass\ benefits\ \(staff\)|ska\ pass\ benefit\ \(employees\)|ska\ pass\ benefit\ \(team\)|ska\ pass\ benefit\ \(all\ staff\)|ska\ pass\ benefit\ \(everyone\)|ska\ pass\ benefit\ \(for\ staff\)|no\ ska\ pass\ benefit|no\ ska\ pass\ benefits|ska\ pass\ benefit\ policy|ska\ pass\ benefits\ policy|ska\ pass\ benefit\ policies|ska\ pass\ benefits–plan|ska\ pass\ benefits–plans|ska\ pass\ benefits–package|ska\ pass\ benefits–packages|ska\ pass\ benefits—program|ska\ pass\ benefits—programs|ska\ pass\ benefits—plan|ska\ pass\ benefits—plans|ska\ pass\ benefits—package|ska\ pass\ benefits—packages|ska\ pass\ benefit—plans|ska\ pass\ benefit—packages|ska\ pass\ benefit\-perk|ska\ pass\ benefit\-perks|ska\ pass\ benefits\-perk|ska\ pass\ benefit\-scheme|ska\ pass\ benefit\-schemes|ska\ pass\ benefit\-option|ska\ pass\ benefit\-options|ska\ pass\ benefit\-policy|ska\ pass\ benefit\-policies|ska\ pass\ benefit\-entitlement|ska\ pass\ benefit\-reimbursement|ska\ pass\ benefit\-stipend|ska\ pass\ benefit\-allowance|a\ ska\ pass\ benefit\ plan|a\ ska\ pass\ benefit\ plans|a\ ska\ pass\ benefit\ package|a\ ska\ pass\ benefit\ packages|a\ ska\ pass\ benefits\ plan|a\ ska\ pass\ benefits\ package|a\ ska\ pass\ benefit\ perk|a\ ska\ pass\ benefit\ scheme|a\ ska\ pass\ benefit\ policy|the\ ska\ pass\ benefit\ plan|the\ ska\ pass\ benefit\ package|the\ ska\ pass\ benefits\ plan|the\ ska\ pass\ benefits\ package|the\ ska\ pass\ benefit\ perk|the\ ska\ pass\ benefit\ scheme|ska\ pass\ benefit\ today|ska\ pass\ benefits\ today|ska\ pass\ benefit\ now|ska\ pass\ benefits\ now|ska\ pass\ benefit\ plan\ today|ska\ pass\ benefit\ program\ today|ska\ pass\ benefit\ of\ \$400|ska\ pass\ benefits\ of\ \$400|ska\ pass\ benefit\ worth\ \$400|ska\ pass\ benefits\ worth\ \$400|ska\ pass\ benefit\ up\ to\ \$400|ska\ pass\ benefits\ up\ to\ \$400|ska\ pass\ benefit\ of\ \$600|ska\ pass\ benefits\ of\ \$600|ska\ pass\ benefit\ worth\ \$600|ska\ pass\ benefits\ worth\ \$600|ska\ pass\ benefit\ up\ to\ \$600|ska\ pass\ benefits\ up\ to\ \$600|ska\ pass\ benefit\ of\ \$800|ska\ pass\ benefits\ of\ \$800|ska\ pass\ benefit\ worth\ \$800|ska\ pass\ benefits\ worth\ \$800|ska\ pass\ benefit\ up\ to\ \$800|ska\ pass\ benefits\ up\ to\ \$800|ska\ pass\ benefit\ for\ dads|ska\ pass\ benefits\ for\ dads|ska\ pass\ benefit\ for\ fathers|ska\ pass\ benefits\ for\ fathers|ska\ pass\ benefits\ for\ parents|ska\ pass\ benefit\ for\ crew|ska\ pass\ benefits\ for\ crew|ska\ pass\ benefit\ for\ aides|ska\ pass\ benefits\ for\ aides|ska\ pass\ benefit\ for\ temps|ska\ pass\ benefits\ for\ temps|ska\ pass\ benefit\ for\ helpers|ska\ pass\ benefits\ for\ helpers|ska\ pass\ benefit\ for\ apprentices|ska\ pass\ benefits\ for\ apprentices|ska\ pass\ benefit\ for\ applicants|ska\ pass\ benefits\ for\ applicants|ska\ pass\ benefit\ for\ candidates|ska\ pass\ benefits\ for\ candidates|ska\ pass\ benefit\ for\ executives|ska\ pass\ benefits\ for\ executives|ska\ pass\ benefit\ bonus|ska\ pass\ benefits\ bonus|ska\ pass\ benefit\ grant|ska\ pass\ benefits\ grant|ska\ pass\ benefit\ points|ska\ pass\ benefits\ points|ska\ pass\ benefit\ reward|ska\ pass\ benefits\ reward|ska\ pass\ benefit\ coverage|ska\ pass\ benefits\ coverage|ska\ pass\ benefit\ fund|ska\ pass\ benefits\ fund|ska\ pass\ benefit\ support|ska\ pass\ benefits\ support|additional\ ska\ pass\ benefit|additional\ ska\ pass\ benefits|extra\ ska\ pass\ benefit|extra\ ska\ pass\ benefits|ska\ pass\ benefit\ \$400|ska\ pass\ benefits\ \$400|ska\ pass\ benefit\ \$600|ska\ pass\ benefits\ \$600|ska\ pass\ benefit\ \$800|ska\ pass\ benefits\ \$800|ska\ pass\ benefit\ \$900|ska\ pass\ benefits\ \$900|ska\ pass\ benefit\ of\ \$900|ska\ pass\ benefits\ of\ \$900|ska\ pass\ benefit\ worth\ \$900|ska\ pass\ benefits\ worth\ \$900|ska\ pass\ benefit\ up\ to\ \$900|ska\ pass\ benefits\ up\ to\ \$900|ska\ pass\ benefit\ for\ moms|ska\ pass\ benefits\ for\ moms|ska\ pass\ benefit\ for\ mothers|ska\ pass\ benefits\ for\ mothers|ska\ pass\ benefit\ for\ kids|ska\ pass\ benefits\ for\ kids|ska\ pass\ benefit\ for\ children|ska\ pass\ benefits\ for\ children|ska\ pass\ benefit\ for\ seniors|ska\ pass\ benefits\ for\ seniors|ska\ pass\ benefit\ for\ retirees|ska\ pass\ benefits\ for\ retirees|ska\ pass\ benefit\ for\ veterans|ska\ pass\ benefits\ for\ veterans|ska\ pass\ benefit\ for\ spouses|ska\ pass\ benefits\ for\ spouses|ska\ pass\ benefit\ for\ partners|ska\ pass\ benefits\ for\ partners|ska\ pass\ benefit\ for\ families|ska\ pass\ benefits\ for\ families|ska\ pass\ benefit\ for\ dependents|ska\ pass\ benefits\ for\ dependents|ska\ pass\ benefit\ card|ska\ pass\ benefits\ card|ska\ pass\ benefit\ pass|ska\ pass\ benefits\ pass|ska\ pass\ benefit\ access|ska\ pass\ benefits\ access|ska\ pass\ benefit\ entry|ska\ pass\ benefits\ entry|ska\ pass\ benefit\ \$1000|ska\ pass\ benefits\ \$1000|ska\ pass\ benefit\ worth\ \$1000|ska\ pass\ benefits\ worth\ \$1000|ska\ pass\ benefit\ up\ to\ \$1000|ska\ pass\ benefits\ up\ to\ \$1000|ska\ pass\ benefit\ \$125|ska\ pass\ benefits\ \$125|ska\ pass\ benefit\ \$175|ska\ pass\ benefits\ \$175|ska\ pass\ benefit\ for\ grandparents|ska\ pass\ benefits\ for\ grandparents|ska\ pass\ benefit\ for\ toddlers|ska\ pass\ benefits\ for\ toddlers|ska\ pass\ benefit\ for\ infants|ska\ pass\ benefits\ for\ infants|ska\ pass\ benefit\ for\ babies|ska\ pass\ benefits\ for\ babies|ska\ pass\ benefit\ for\ teens|ska\ pass\ benefits\ for\ teens|ska\ pass\ benefit\ for\ teenagers|ska\ pass\ benefits\ for\ teenagers|ska\ pass\ benefit\ for\ adults|ska\ pass\ benefits\ for\ adults|ska\ pass\ benefit\ for\ women|ska\ pass\ benefits\ for\ women|ska\ pass\ benefit\ for\ men|ska\ pass\ benefits\ for\ men|ska\ pass\ benefit\ for\ girls|ska\ pass\ benefits\ for\ girls|ska\ pass\ benefit\ for\ boys|ska\ pass\ benefits\ for\ boys|ska\ pass\ benefit\ ticket|ska\ pass\ benefits\ ticket|ska\ pass\ benefits\ voucher|ska\ pass\ benefit\ membership|ska\ pass\ benefits\ membership|ska\ pass\ benefit\ subscription|ska\ pass\ benefits\ subscription|ska\ pass\ benefit\ \$1500|ska\ pass\ benefits\ \$1500|ska\ pass\ benefit\ worth\ \$1500|ska\ pass\ benefits\ worth\ \$1500|ska\ pass\ benefit\ up\ to\ \$1500|ska\ pass\ benefits\ up\ to\ \$1500|ska\ pass\ benefit\ \$225|ska\ pass\ benefits\ \$225|ska\ pass\ benefit\ \$275|ska\ pass\ benefits\ \$275|ska\ pass\ benefit\ is\ included|ska\ pass\ benefits\ are\ included|ska\ pass\ benefit\ is\ provided|ska\ pass\ benefits\ are\ provided|ska\ pass\ benefit\ \-\ included|ska\ pass\ benefits\ \-\ included|ska\ pass\ benefit\ \-\ provided|ska\ pass\ benefits\ \-\ provided|a\ monthly\ ska\ pass\ benefit|a\ monthly\ ska\ pass\ benefits|the\ monthly\ ska\ pass\ benefit|ska\ pass\ benefit\ per\ month|ska\ pass\ benefits\ per\ month|ska\ pass\ benefit\ per\ year|ska\ pass\ benefits\ per\ year|ska\ pass\ benefit\ \(worth\ \$100\)|ska\ pass\ benefits\ \(worth\ \$100\)|ska\ pass\ benefit\ \&\ more|ska\ pass\ benefits\ \&\ more|ska\ pass\ benefit\ from\ day\ one|ska\ pass\ benefits\ from\ day\ one|ska\ pass\ benefit\ for\ every\ employee|ska\ pass\ benefits\ for\ every\ employee|ska\ pass\ benefit\ for\ each\ employee|ska\ pass\ benefits\ for\ each\ employee|ska\ pass\ benefit\ for\ every\ worker|ska\ pass\ benefits\ for\ every\ worker|ska\ pass\ benefit\ for\ each\ worker|ska\ pass\ benefits\ for\ each\ worker|ska\ pass\ benefit\ for\ employee|ska\ pass\ benefits\ for\ employee|ska\ pass\ benefit\ for\ worker|ska\ pass\ benefits\ for\ worker|ska\ pass\ benefit\ for\ all\ the\ staff|ska\ pass\ benefits\ for\ all\ the\ staff|ska\ pass\ benefit\ for\ all\ the\ employees|ska\ pass\ benefits\ for\ all\ the\ employees|ska\ pass\ benefit\ perks|ska\ pass\ benefits\ perks|ska\ pass\ benefit\ weekly|ska\ pass\ benefits\ weekly|ska\ pass\ benefit\ \$700|ska\ pass\ benefits\ \$700|ska\ pass\ benefit\ \$500|ska\ pass\ benefits\ \$500|ska\ pass\ benefit\ worth\ \$950|ska\ pass\ benefits\ worth\ \$950|ska\ pass\ benefit\ worth\ \$700|ska\ pass\ benefits\ worth\ \$700|ska\ pass\ benefit\ up\ to\ \$700|ska\ pass\ benefits\ up\ to\ \$700|ska\ pass\ benefit\ for\ sons|ska\ pass\ benefits\ for\ sons|ska\ pass\ benefit\ for\ daughters|ska\ pass\ benefits\ for\ daughters|ska\ pass\ benefit\ for\ siblings|ska\ pass\ benefits\ for\ siblings|ska\ pass\ benefit\ for\ brothers|ska\ pass\ benefits\ for\ brothers|ska\ pass\ benefit\ for\ sisters|ska\ pass\ benefits\ for\ sisters|ska\ pass\ benefit\ for\ husbands|ska\ pass\ benefits\ for\ husbands|ska\ pass\ benefit\ for\ wives|ska\ pass\ benefits\ for\ wives|ska\ pass\ benefit\ for\ grandchildren|ska\ pass\ benefits\ for\ grandchildren|ska\ pass\ benefit\ for\ nieces|ska\ pass\ benefits\ for\ nieces|ska\ pass\ benefit\ for\ nephews|ska\ pass\ benefits\ for\ nephews|ska\ pass\ benefit\ for\ uncles|ska\ pass\ benefits\ for\ uncles|ska\ pass\ benefit\ for\ aunts|ska\ pass\ benefits\ for\ aunts|ska\ pass\ benefit\ for\ cousins|ska\ pass\ benefits\ for\ cousins|ska\ pass\ benefit\ wallet|ska\ pass\ benefits\ wallet|ska\ pass\ benefit\ gift|ska\ pass\ benefits\ gift|ska\ pass\ benefit\ coupon|ska\ pass\ benefits\ coupon|ska\ pass\ benefit\ deal|ska\ pass\ benefits\ deal|ska\ pass\ benefit\ credit\ card|ska\ pass\ benefits\ credit\ card|ska\ pass\ benefit\ gift\ card|ska\ pass\ benefits\ gift\ card|ska\ pass\ benefit\ \$2000|ska\ pass\ benefits\ \$2000|ska\ pass\ benefit\ worth\ \$2000|ska\ pass\ benefits\ worth\ \$2000|ska\ pass\ benefit\ up\ to\ \$2000|ska\ pass\ benefits\ up\ to\ \$2000|ska\ pass\ benefit\ \$325|ska\ pass\ benefits\ \$325|ska\ pass\ benefit\ \$375|ska\ pass\ benefits\ \$375|ska\ pass\ benefit…|ska\ pass\ benefits…|ska\ pass\ benefit\ …|ska\ pass\ benefits\ …|ska\ pass\ benefit\-|ska\ pass\ benefits\-|ska\ pass\ benefit\ \-|ska\ pass\ benefits\ \-|ska\ pass\ benefit–|ska\ pass\ benefits–|ska\ pass\ benefit—|ska\ pass\ benefits—|ska\ pass\ benefit\ wallet\ for\ employees|ska\ pass\ benefits\ wallet\ for\ employees|ska\ pass\ benefit\ wallet\ for\ staff|ska\ pass\ benefits\ wallet\ for\ staff|ska\ pass\ benefit\ for\ in\-laws|ska\ pass\ benefits\ for\ in\-laws|ska\ pass\ benefit\ for\ stepchildren|ska\ pass\ benefits\ for\ stepchildren|ska\ pass\ benefit\ for\ stepkids|ska\ pass\ benefits\ for\ stepkids|ska\ pass\ benefit\ for\ foster\ children|ska\ pass\ benefits\ for\ foster\ children|ska\ pass\ benefit\ for\ adopted\ children|ska\ pass\ benefits\ for\ adopted\ children|ska\ pass\ benefit\ for\ godchildren|ska\ pass\ benefits\ for\ godchildren|ska\ pass\ benefit\ for\ grandsons|ska\ pass\ benefits\ for\ grandsons|ska\ pass\ benefit\ for\ granddaughters|ska\ pass\ benefits\ for\ granddaughters|ska\ pass\ benefit\ for\ great\-grandchildren|ska\ pass\ benefits\ for\ great\-grandchildren|ska\ pass\ benefit\ for\ parents\-in\-law|ska\ pass\ benefits\ for\ parents\-in\-law|ska\ pass\ benefit\ for\ mothers\-in\-law|ska\ pass\ benefits\ for\ mothers\-in\-law|ska\ pass\ benefit\ for\ fathers\-in\-law|ska\ pass\ benefits\ for\ fathers\-in\-law|ska\ pass\ benefit\ for\ sisters\-in\-law|ska\ pass\ benefits\ for\ sisters\-in\-law|ska\ pass\ benefit\ for\ brothers\-in\-law|ska\ pass\ benefits\ for\ brothers\-in\-law|ska\ pass\ benefit\ check|ska\ pass\ benefits\ check|ska\ pass\ benefit\ payout|ska\ pass\ benefits\ payout|ska\ pass\ benefit\ app|ska\ pass\ benefits\ app|ska\ pass\ benefit\ portal|ska\ pass\ benefits\ portal|ska\ pass\ benefit\ account|ska\ pass\ benefits\ account|ska\ pass\ benefit\ balance|ska\ pass\ benefits\ balance|ska\ pass\ benefit\ \$2500|ska\ pass\ benefits\ \$2500|ska\ pass\ benefit\ worth\ \$2500|ska\ pass\ benefits\ worth\ \$2500|ska\ pass\ benefit\ up\ to\ \$2500|ska\ pass\ benefits\ up\ to\ \$2500|ska\ pass\ benefit\ \$100|ska\ pass\ benefits\ \$100|ska\ pass\ benefit\ \$425|ska\ pass\ benefits\ \$425|ska\ pass\ benefit\ \$475|ska\ pass\ benefits\ \$475|ska\ pass\ benefit\ each\ month|ska\ pass\ benefits\ each\ month|ska\ pass\ benefit\ every\ month|ska\ pass\ benefits\ every\ month|ska\ pass\ benefit\ each\ year|ska\ pass\ benefits\ each\ year|ska\ pass\ benefit\ every\ year|ska\ pass\ benefits\ every\ year|ska\ pass\ benefit\ each\ week|ska\ pass\ benefits\ each\ week|ska\ pass\ benefit\ every\ week|ska\ pass\ benefits\ every\ week|ska\ pass\ benefit\ each\ day|ska\ pass\ benefits\ each\ day|ska\ pass\ benefit\ every\ day|ska\ pass\ benefits\ every\ day|ska\ pass\ benefit\ per\ week|ska\ pass\ benefits\ per\ week|ska\ pass\ benefit\ per\ day|ska\ pass\ benefits\ per\ day|ska\ pass\ benefit;|ska\ pass\ benefits;|ska\ pass\ benefit,|ska\ pass\ benefits,|ska\ pass\ benefit\ check\ for\ employees|ska\ pass\ benefits\ check\ for\ employees|ska\ pass\ benefit\ account\ for\ staff|ska\ pass\ benefits\ account\ for\ staff|free\ ska\ pass\ benefits\ for\ all\ staff|free\ ska\ pass\ benefit\ for\ all\ employees|free\ ska\ pass\ benefits\ for\ all\ employees|free\ ska\ pass\ benefits\ for\ team|free\ ska\ pass\ benefit\ for\ volunteers|free\ ska\ pass\ benefits\ for\ volunteers|free\ ska\ pass\ benefit\ for\ workers|free\ ska\ pass\ benefits\ for\ workers|free\ ska\ pass\ benefit\ for\ everyone|free\ ska\ pass\ benefits\ for\ everyone|free\ ska\ pass\ benefit\ for\ team\ members|free\ ska\ pass\ benefits\ for\ team\ members|free\ ska\ pass\ benefit\ for\ colleagues|free\ ska\ pass\ benefits\ for\ colleagues|includes\ ska\ pass\ benefit\ for\ staff|includes\ ska\ pass\ benefits\ for\ staff|includes\ ska\ pass\ benefit\ for\ employees|includes\ ska\ pass\ benefits\ for\ employees|includes\ ska\ pass\ benefit\ for\ all\ staff|includes\ ska\ pass\ benefits\ for\ all\ staff|includes\ ska\ pass\ benefit\ for\ all\ employees|includes\ ska\ pass\ benefits\ for\ all\ employees|includes\ ska\ pass\ benefit\ for\ team|includes\ ska\ pass\ benefits\ for\ team|includes\ ska\ pass\ benefit\ for\ volunteers|includes\ ska\ pass\ benefits\ for\ volunteers|includes\ ska\ pass\ benefit\ for\ workers|includes\ ska\ pass\ benefits\ for\ workers|includes\ ska\ pass\ benefit\ for\ everyone|includes\ ska\ pass\ benefits\ for\ everyone|includes\ ska\ pass\ benefit\ for\ team\ members|includes\ ska\ pass\ benefits\ for\ team\ members|includes\ ska\ pass\ benefit\ for\ colleagues|includes\ ska\ pass\ benefits\ for\ colleagues|with\ ska\ pass\ benefit\ for\ staff|with\ ska\ pass\ benefits\ for\ staff|with\ ska\ pass\ benefit\ for\ employees|with\ ska\ pass\ benefits\ for\ employees|with\ ska\ pass\ benefit\ for\ all\ staff|with\ ska\ pass\ benefits\ for\ all\ staff|with\ ska\ pass\ benefit\ for\ all\ employees|with\ ska\ pass\ benefits\ for\ all\ employees|with\ ska\ pass\ benefit\ for\ team|with\ ska\ pass\ benefits\ for\ team|with\ ska\ pass\ benefit\ for\ volunteers|with\ ska\ pass\ benefits\ for\ volunteers|with\ ska\ pass\ benefit\ for\ workers|with\ ska\ pass\ benefits\ for\ workers|with\ ska\ pass\ benefit\ for\ everyone|with\ ska\ pass\ benefits\ for\ everyone|with\ ska\ pass\ benefit\ for\ team\ members|with\ ska\ pass\ benefits\ for\ team\ members|with\ ska\ pass\ benefit\ for\ colleagues|with\ ska\ pass\ benefits\ for\ colleagues|our\ ska\ pass\ benefits\ for\ employees|our\ ska\ pass\ benefit\ for\ all\ staff|our\ ska\ pass\ benefits\ for\ all\ staff|our\ ska\ pass\ benefit\ for\ all\ employees|our\ ska\ pass\ benefits\ for\ all\ employees|our\ ska\ pass\ benefits\ for\ team|our\ ska\ pass\ benefit\ for\ volunteers|our\ ska\ pass\ benefits\ for\ volunteers|our\ ska\ pass\ benefit\ for\ workers|our\ ska\ pass\ benefits\ for\ workers|our\ ska\ pass\ benefit\ for\ everyone|our\ ska\ pass\ benefits\ for\ everyone|our\ ska\ pass\ benefit\ for\ team\ members|our\ ska\ pass\ benefits\ for\ team\ members|our\ ska\ pass\ benefit\ for\ colleagues|our\ ska\ pass\ benefits\ for\ colleagues|your\ ska\ pass\ benefits\ for\ staff|your\ ska\ pass\ benefit\ for\ employees|your\ ska\ pass\ benefits\ for\ employees|your\ ska\ pass\ benefit\ for\ all\ staff|your\ ska\ pass\ benefits\ for\ all\ staff|your\ ska\ pass\ benefit\ for\ all\ employees|your\ ska\ pass\ benefits\ for\ all\ employees|your\ ska\ pass\ benefit\ for\ team|your\ ska\ pass\ benefits\ for\ team|your\ ska\ pass\ benefit\ for\ volunteers|your\ ska\ pass\ benefits\ for\ volunteers|your\ ska\ pass\ benefit\ for\ workers|your\ ska\ pass\ benefits\ for\ workers|your\ ska\ pass\ benefit\ for\ everyone|your\ ska\ pass\ benefits\ for\ everyone|your\ ska\ pass\ benefit\ for\ team\ members|your\ ska\ pass\ benefits\ for\ team\ members|your\ ska\ pass\ benefit\ for\ colleagues|your\ ska\ pass\ benefits\ for\ colleagues|ska\ pass\ benefit\ for\ widows|ska\ pass\ benefits\ for\ widows|ska\ pass\ benefit\ for\ widowers|ska\ pass\ benefits\ for\ widowers|ska\ pass\ benefit\ for\ orphans|ska\ pass\ benefits\ for\ orphans|ska\ pass\ benefit\ for\ foster\ parents|ska\ pass\ benefits\ for\ foster\ parents|ska\ pass\ benefit\ for\ single\ parents|ska\ pass\ benefits\ for\ single\ parents|ska\ pass\ benefit\ for\ new\ parents|ska\ pass\ benefits\ for\ new\ parents|ska\ pass\ benefit\ for\ expecting\ mothers|ska\ pass\ benefits\ for\ expecting\ mothers|ska\ pass\ benefit\ for\ pregnant\ women|ska\ pass\ benefits\ for\ pregnant\ women|ska\ pass\ benefit\ helpline|ska\ pass\ benefits\ helpline|ska\ pass\ benefit\ hotline|ska\ pass\ benefits\ hotline|ska\ pass\ benefit\ center|ska\ pass\ benefits\ center|ska\ pass\ benefit\ centre|ska\ pass\ benefits\ centre|ska\ pass\ benefit\ office|ska\ pass\ benefits\ office|ska\ pass\ benefit\ desk|ska\ pass\ benefits\ desk|ska\ pass\ benefit\ line|ska\ pass\ benefits\ line|ska\ pass\ benefit\ \$3000|ska\ pass\ benefits\ \$3000|ska\ pass\ benefit\ worth\ \$3000|ska\ pass\ benefits\ worth\ \$3000|ska\ pass\ benefit\ up\ to\ \$3000|ska\ pass\ benefits\ up\ to\ \$3000|ska\ pass\ benefit\ \$525|ska\ pass\ benefits\ \$525|ska\ pass\ benefit\ \$575|ska\ pass\ benefits\ \$575|ska\ pass\ benefit\ twice\ a\ month|ska\ pass\ benefits\ twice\ a\ month|ska\ pass\ benefit\ twice\ a\ year|ska\ pass\ benefits\ twice\ a\ year|ska\ pass\ benefit\ once\ a\ month|ska\ pass\ benefits\ once\ a\ month|ska\ pass\ benefit\ once\ a\ year|ska\ pass\ benefits\ once\ a\ year|ska\ pass\ benefit\.\.|ska\ pass\ benefits\.\.|free\ ska\-pass\ benefit|free\ ska\-pass\ benefits|includes\ ska\-pass\ benefit|includes\ ska\-pass\ benefits|with\ ska\-pass\ benefit|with\ ska\-pass\ benefits|our\ ska\-pass\ benefit|our\ ska\-pass\ benefits|your\ ska\-pass\ benefit|your\ ska\-pass\ benefits|a\ ska\-pass\ benefits|the\ ska\-pass\ benefit|monthly\ ska\-pass\ benefit|monthly\ ska\-pass\ benefits|annual\ ska\-pass\ benefit|annual\ ska\-pass\ benefits|generous\ ska\-pass\ benefit|generous\ ska\-pass\ benefits|paid\ ska\-pass\ benefit|paid\ ska\-pass\ benefits|ska\-pass\ benefits\ for\ employees|ska\-pass\ benefits\ for\ all\ staff|ska\-pass\ benefits\ for\ all\ employees|ska\-pass\ benefits\ for\ team|ska\-pass\ benefit\ for\ volunteers|ska\-pass\ benefits\ for\ volunteers|ska\-pass\ benefit\ for\ workers|ska\-pass\ benefits\ for\ workers|ska\-pass\ benefit\ for\ everyone|ska\-pass\ benefits\ for\ everyone|ska\-pass\ benefit\ for\ team\ members|ska\-pass\ benefits\ for\ team\ members|ska\-pass\ benefit\ for\ colleagues|ska\-pass\ benefits\ for\ colleagues|ska\-pass\ benefit\ for\ contractors|ska\-pass\ benefits\ for\ contractors|ska\-pass\ benefit\ for\ interns|ska\-pass\ benefits\ for\ interns|ska\-pass\ benefit\ package|ska\-pass\ benefits\ package|ska\-pass\ benefit\ scheme|ska\-pass\ benefits\ scheme|ska\-pass\ benefit\ policy|ska\-pass\ benefits\ policy|ska\-pass\ benefit\ perk|ska\-pass\ benefits\ perk|ska\-pass\ benefit\ options|ska\-pass\ benefits\ options|ska\ pass\ benefit\ \$3500|ska\ pass\ benefits\ \$3500|ska\ pass\ benefit\ worth\ \$3500|ska\ pass\ benefits\ worth\ \$3500|ska\ pass\ benefit\ up\ to\ \$3500|ska\ pass\ benefits\ up\ to\ \$3500|ska\ pass\ benefit\ \$625|ska\ pass\ benefits\ \$625|ska\ pass\ benefit\ \$675|ska\ pass\ benefits\ \$675|ska\ pass\ benefit\ for\ stepparents|ska\ pass\ benefits\ for\ stepparents|ska\ pass\ benefit\ for\ stepmothers|ska\ pass\ benefits\ for\ stepmothers|ska\ pass\ benefit\ for\ stepfathers|ska\ pass\ benefits\ for\ stepfathers|ska\ pass\ benefit\ for\ godparents|ska\ pass\ benefits\ for\ godparents|ska\ pass\ benefit\ for\ godmothers|ska\ pass\ benefits\ for\ godmothers|ska\ pass\ benefit\ for\ godfathers|ska\ pass\ benefits\ for\ godfathers|ska\ pass\ benefit\ for\ boyfriends|ska\ pass\ benefits\ for\ boyfriends|ska\ pass\ benefit\ for\ girlfriends|ska\ pass\ benefits\ for\ girlfriends|ska\ pass\ benefit\ marketplace|ska\ pass\ benefits\ marketplace|ska\ pass\ benefit\ store|ska\ pass\ benefits\ store|ska\ pass\ benefit\ shop|ska\ pass\ benefits\ shop|ska\ pass\ benefit\ catalog|ska\ pass\ benefits\ catalog|ska\ pass\ benefit\ catalogue|ska\ pass\ benefits\ catalogue|ska\ pass\ benefit\ directory|ska\ pass\ benefits\ directory|ska\ pass\ benefit\ guide|ska\ pass\ benefits\ guide|ska\ pass\ benefit\ handbook|ska\ pass\ benefits\ handbook|ska\ pass\ benefit\ every\ other\ month|ska\ pass\ benefits\ every\ other\ month|ska\ pass\ benefit\ every\ other\ year|ska\ pass\ benefits\ every\ other\ year|ska\ pass\ benefit\ every\ other\ week|ska\ pass\ benefits\ every\ other\ week|ska\ pass\ benefit\ twice\ weekly|ska\ pass\ benefits\ twice\ weekly|ska\ pass\ benefit\ twice\ monthly|ska\ pass\ benefits\ twice\ monthly|ska\ pass\ benefit\ twice\ yearly|ska\ pass\ benefits\ twice\ yearly|ska\ pass\ benefit\ once\ weekly|ska\ pass\ benefits\ once\ weekly|ska\ pass\ benefits\.\.\.|"ska\ pass\ benefit"|"ska\ pass\ benefits"|'ska\ pass\ benefit'|'ska\ pass\ benefits'|“ska\ pass\ benefit”|“ska\ pass\ benefits”|‘ska\ pass\ benefit’|‘ska\ pass\ benefits’|\[ska\ pass\ benefit\]|\[ska\ pass\ benefits\]|\{ska\ pass\ benefit\}|\{ska\ pass\ benefits\}|«ska\ pass\ benefit»|«ska\ pass\ benefits»|\(ska\ pass\ benefit|\(ska\ pass\ benefits|\[ska\ pass\ benefit|\[ska\ pass\ benefits|ska​\ pass\ benefit|ska​\ pass\ benefits|ska\ pass\ bene​fit|ska\ pass\ bene​fits|ska‌\ pass\ benefit|ska‌\ pass\ benefits|ska\ pass\ bene‌fit|ska\ pass\ bene‌fits|ska‍\ pass\ benefit|ska‍\ pass\ benefits|ska\ pass\ bene‍fit|ska\ pass\ bene‍fits|ska­\ pass\ benefit|ska­\ pass\ benefits|ska\ pass\ bene­fit|ska\ pass\ bene­fits|ska⁠\ pass\ benefit|ska⁠\ pass\ benefits|ska\ pass\ bene⁠fit|ska\ pass\ bene⁠fits|ska﻿\ pass\ benefit|ska﻿\ pass\ benefits|ska\ pass\ bene﻿fit|ska\ pass\ bene﻿fits|ska\ pass\ benefit\ \&\ perks|ska\ pass\ benefits\ \&\ perks|ska\ pass\ benefit\ \+\ perks|ska\ pass\ benefits\ \+\ perks|ska\ pass\ benefit\ \&\ benefits|ska\ pass\ benefits\ \&\ benefits|ska\ pass\ benefit\ \+\ benefits|ska\ pass\ benefits\ \+\ benefits|ska\ pass\ benefit\ \&\ extras|ska\ pass\ benefits\ \&\ extras|ska\ pass\ benefit\ \+\ extras|ska\ pass\ benefits\ \+\ extras|plus\ ska\ pass\ benefit|plus\ ska\ pass\ benefits|plus\ ska\ pass\ benefit\ program|plus\ ska\ pass\ benefits\ program|also\ ska\ pass\ benefit|also\ ska\ pass\ benefits|also\ ska\ pass\ benefit\ program|also\ ska\ pass\ benefits\ program|our\ ska\ pass\ benefit\ scheme|our\ ska\ pass\ benefits\ scheme|our\ ska\ pass\ benefit\ perk|our\ ska\ pass\ benefits\ perk|your\ ska\ pass\ benefits\ program|your\ ska\ pass\ benefits\ plan|your\ ska\ pass\ benefit\ package|your\ ska\ pass\ benefits\ package|your\ ska\ pass\ benefit\ scheme|your\ ska\ pass\ benefits\ scheme|your\ ska\ pass\ benefit\ perk|your\ ska\ pass\ benefits\ perk|the\ ska\ pass\ benefits\ program|the\ ska\ pass\ benefits\ scheme|the\ ska\ pass\ benefits\ perk|a\ ska\ pass\ benefits\ scheme|a\ ska\ pass\ benefits\ perk|free\ ska\ pass\ benefit\ package|free\ ska\ pass\ benefits\ package|free\ ska\ pass\ benefit\ scheme|free\ ska\ pass\ benefits\ scheme|free\ ska\ pass\ benefit\ perk|free\ ska\ pass\ benefits\ perk|staff\ ska\ pass\ benefits\ program|staff\ ska\ pass\ benefit\ plan|staff\ ska\ pass\ benefits\ plan|staff\ ska\ pass\ benefit\ package|staff\ ska\ pass\ benefits\ package|staff\ ska\ pass\ benefit\ scheme|staff\ ska\ pass\ benefits\ scheme|staff\ ska\ pass\ benefit\ perk|staff\ ska\ pass\ benefits\ perk|employee\ ska\ pass\ benefits\ plan|employee\ ska\ pass\ benefit\ package|employee\ ska\ pass\ benefits\ package|employee\ ska\ pass\ benefit\ scheme|employee\ ska\ pass\ benefits\ scheme|employee\ ska\ pass\ benefit\ perk|employee\ ska\ pass\ benefits\ perk|monthly\ ska\ pass\ benefit\ scheme|monthly\ ska\ pass\ benefits\ scheme|monthly\ ska\ pass\ benefit\ perk|monthly\ ska\ pass\ benefits\ perk|annual\ ska\ pass\ benefits\ program|annual\ ska\ pass\ benefits\ plan|annual\ ska\ pass\ benefits\ package|annual\ ska\ pass\ benefit\ scheme|annual\ ska\ pass\ benefits\ scheme|annual\ ska\ pass\ benefit\ perk|annual\ ska\ pass\ benefits\ perk|generous\ ska\ pass\ benefits\ plan|generous\ ska\ pass\ benefits\ package|generous\ ska\ pass\ benefit\ scheme|generous\ ska\ pass\ benefits\ scheme|generous\ ska\ pass\ benefit\ perk|generous\ ska\ pass\ benefits\ perk|paid\ ska\ pass\ benefit\ program|paid\ ska\ pass\ benefits\ program|paid\ ska\ pass\ benefit\ plan|paid\ ska\ pass\ benefits\ plan|paid\ ska\ pass\ benefit\ package|paid\ ska\ pass\ benefits\ package|paid\ ska\ pass\ benefit\ scheme|paid\ ska\ pass\ benefits\ scheme|paid\ ska\ pass\ benefit\ perk|paid\ ska\ pass\ benefits\ perk|includes\ ska\ pass\ benefits\ program|includes\ ska\ pass\ benefit\ plan|includes\ ska\ pass\ benefits\ plan|includes\ ska\ pass\ benefit\ package|includes\ ska\ pass\ benefits\ package|includes\ ska\ pass\ benefit\ scheme|includes\ ska\ pass\ benefits\ scheme|includes\ ska\ pass\ benefit\ perk|includes\ ska\ pass\ benefits\ perk|with\ ska\ pass\ benefit\ program|with\ ska\ pass\ benefits\ program|with\ ska\ pass\ benefit\ plan|with\ ska\ pass\ benefits\ plan|with\ ska\ pass\ benefit\ package|with\ ska\ pass\ benefits\ package|with\ ska\ pass\ benefit\ scheme|with\ ska\ pass\ benefits\ scheme|with\ ska\ pass\ benefit\ perk|with\ ska\ pass\ benefits\ perk|ska\ pass\ benefit\ for\ fiances|ska\ pass\ benefits\ for\ fiances|ska\ pass\ benefit\ for\ fiancees|ska\ pass\ benefits\ for\ fiancees|ska\ pass\ benefit\ for\ roommates|ska\ pass\ benefits\ for\ roommates|ska\ pass\ benefit\ for\ housemates|ska\ pass\ benefits\ for\ housemates|ska\ pass\ benefit\ for\ neighbors|ska\ pass\ benefits\ for\ neighbors|ska\ pass\ benefit\ for\ neighbours|ska\ pass\ benefits\ for\ neighbours|ska\ pass\ benefit\ for\ guests|ska\ pass\ benefits\ for\ guests|ska\ pass\ benefit\ for\ visitors|ska\ pass\ benefits\ for\ visitors|ska\ pass\ benefit\ lounge|ska\ pass\ benefits\ lounge|ska\ pass\ benefit\ room|ska\ pass\ benefits\ room|ska\ pass\ benefit\ space|ska\ pass\ benefits\ space|ska\ pass\ benefit\ area|ska\ pass\ benefits\ area|ska\ pass\ benefit\ zone|ska\ pass\ benefits\ zone|ska\ pass\ benefit\ corner|ska\ pass\ benefits\ corner|ska\ pass\ benefit\ hub|ska\ pass\ benefits\ hub|ska\ pass\ benefit\ club|ska\ pass\ benefits\ club|ska\ pass\ benefit\ \$4000|ska\ pass\ benefits\ \$4000|ska\ pass\ benefit\ worth\ \$4000|ska\ pass\ benefits\ worth\ \$4000|ska\ pass\ benefit\ up\ to\ \$4000|ska\ pass\ benefits\ up\ to\ \$4000|ska\ pass\ benefit\ \$725|ska\ pass\ benefits\ \$725|ska\ pass\ benefit\ \$775|ska\ pass\ benefits\ \$775|ska\ pass\ benefit\ every\ fortnight|ska\ pass\ benefits\ every\ fortnight|ska\ pass\ benefit\ fortnightly|ska\ pass\ benefits\ fortnightly|ska\ pass\ benefit\ biweekly|ska\ pass\ benefits\ biweekly|ska\ pass\ benefit\ every\ two\ weeks|ska\ pass\ benefits\ every\ two\ weeks|ska\ pass\ benefit\ every\ two\ months|ska\ pass\ benefits\ every\ two\ months|ska\ pass\ benefit\~|ska\ pass\ benefits\~|ska\ pass\ benefit\*|ska\ pass\ benefits\*|ska\ pass\ benefit\ for\ landlords|ska\ pass\ benefits\ for\ landlords|ska\ pass\ benefit\ for\ landladies|ska\ pass\ benefits\ for\ landladies|ska\ pass\ benefit\ for\ tenants|ska\ pass\ benefits\ for\ tenants|ska\ pass\ benefit\ for\ renters|ska\ pass\ benefits\ for\ renters|ska\ pass\ benefit\ for\ homeowners|ska\ pass\ benefits\ for\ homeowners|ska\ pass\ benefit\ for\ residents|ska\ pass\ benefits\ for\ residents|ska\ pass\ benefit\ for\ occupants|ska\ pass\ benefits\ for\ occupants|ska\ pass\ benefit\ for\ dwellers|ska\ pass\ benefits\ for\ dwellers|ska\ pass\ benefit\ for\ lodgers|ska\ pass\ benefits\ for\ lodgers|ska\ pass\ benefit\ for\ boarders|ska\ pass\ benefits\ for\ boarders|ska\ pass\ benefit\ arena|ska\ pass\ benefits\ arena|ska\ pass\ benefit\ stadium|ska\ pass\ benefits\ stadium|ska\ pass\ benefit\ venue|ska\ pass\ benefits\ venue|ska\ pass\ benefit\ campus|ska\ pass\ benefits\ campus|ska\ pass\ benefit\ facility|ska\ pass\ benefits\ facility|ska\ pass\ benefit\ complex|ska\ pass\ benefits\ complex|ska\ pass\ benefit\ pavilion|ska\ pass\ benefits\ pavilion|ska\ pass\ benefit\ terrace|ska\ pass\ benefits\ terrace|ska\ pass\ benefit\ balcony|ska\ pass\ benefits\ balcony|ska\ pass\ benefit\ deck|ska\ pass\ benefits\ deck|ska\ pass\ benefit\ patio|ska\ pass\ benefits\ patio|ska\ pass\ benefit\ \$4500|ska\ pass\ benefits\ \$4500|ska\ pass\ benefit\ worth\ \$4500|ska\ pass\ benefits\ worth\ \$4500|ska\ pass\ benefit\ up\ to\ \$4500|ska\ pass\ benefits\ up\ to\ \$4500|ska\ pass\ benefit\ \$825|ska\ pass\ benefits\ \$825|ska\ pass\ benefit\ \$875|ska\ pass\ benefits\ \$875|ska\ pass\ benefit\ each\ quarter|ska\ pass\ benefits\ each\ quarter|ska\ pass\ benefit\ per\ quarter|ska\ pass\ benefits\ per\ quarter|ska\ pass\ benefit\ every\ semester|ska\ pass\ benefits\ every\ semester|ska\ pass\ benefit\ each\ semester|ska\ pass\ benefits\ each\ semester|ska\ pass\ benefit\ per\ semester|ska\ pass\ benefits\ per\ semester|ska\ pass\ benefit\ every\ trimester|ska\ pass\ benefits\ every\ trimester|ska\ pass\ benefit\^|ska\ pass\ benefits\^|ska\ pass\ benefit\#|ska\ pass\ benefits\#|ska\ pass\ benefit@|ska\ pass\ benefits@|•ska\ pass\ benefit|•ska\ pass\ benefits|\*\ ska\ pass\ benefit|\*\ ska\ pass\ benefits|>\ ska\ pass\ benefit|>\ ska\ pass\ benefits|—\ ska\ pass\ benefit|—\ ska\ pass\ benefits|–\ ska\ pass\ benefit|–\ ska\ pass\ benefits|enjoy\ ska\ pass\ benefit|enjoy\ ska\ pass\ benefits|enjoy\ ska\ pass\ benefit\ program|enjoy\ ska\ pass\ benefits\ program|get\ ska\ pass\ benefit|get\ ska\ pass\ benefits|get\ ska\ pass\ benefit\ program|get\ ska\ pass\ benefits\ program|receive\ ska\ pass\ benefit|receive\ ska\ pass\ benefits|receive\ ska\ pass\ benefit\ program|receive\ ska\ pass\ benefits\ program|offering\ ska\ pass\ benefit|offering\ ska\ pass\ benefits|offering\ ska\ pass\ benefit\ program|offering\ ska\ pass\ benefits\ program|providing\ ska\ pass\ benefit|providing\ ska\ pass\ benefits|providing\ ska\ pass\ benefit\ program|providing\ ska\ pass\ benefits\ program|featuring\ ska\ pass\ benefit|featuring\ ska\ pass\ benefits|featuring\ ska\ pass\ benefit\ program|featuring\ ska\ pass\ benefits\ program|ska\ pass\ benefit\ \&\ rewards|ska\ pass\ benefits\ \&\ rewards|ska\ pass\ benefit\ \+\ rewards|ska\ pass\ benefits\ \+\ rewards|ska\ pass\ benefit\ \&\ savings|ska\ pass\ benefits\ \&\ savings|ska\ pass\ benefit\ \+\ savings|ska\ pass\ benefits\ \+\ savings|ska\ pass\ benefit\ \&\ discounts|ska\ pass\ benefits\ \&\ discounts|ska\ pass\ benefit\ \+\ discounts|ska\ pass\ benefits\ \+\ discounts|‹ska\ pass\ benefit›|‹ska\ pass\ benefits›|„ska\ pass\ benefit“|„ska\ pass\ benefits“|〈ska\ pass\ benefit〉|〈ska\ pass\ benefits〉|​ska\ pass\ benefit|​ska\ pass\ benefits|ska\ pass\ benefit​|ska\ pass\ benefits​|⁠ska\ pass\ benefit|⁠ska\ pass\ benefits|ska\ pass\ benefit⁠|ska\ pass\ benefits⁠|﻿ska\ pass\ benefit|﻿ska\ pass\ benefits|ska\ pass\ benefit﻿|ska\ pass\ benefits﻿|great\ ska\ pass\ benefit|great\ ska\ pass\ benefits|great\ ska\ pass\ benefit\ program|discounted\ ska\ pass\ benefit|discounted\ ska\ pass\ benefits|discounted\ ska\ pass\ benefit\ program|employer\-paid\ ska\ pass\ benefit|employer\-paid\ ska\ pass\ benefits|employer\-paid\ ska\ pass\ benefit\ program|company\-paid\ ska\ pass\ benefit|company\-paid\ ska\ pass\ benefits|company\-paid\ ska\ pass\ benefit\ program|exclusive\ ska\ pass\ benefit|exclusive\ ska\ pass\ benefits|exclusive\ ska\ pass\ benefit\ program|premium\ ska\ pass\ benefit|premium\ ska\ pass\ benefits|premium\ ska\ pass\ benefit\ program|ska\ pass\ benefit\ after\ probation|ska\ pass\ benefits\ after\ probation|ska\ pass\ benefit\ for\ part\-time\ employees|ska\ pass\ benefits\ for\ part\-time\ employees|ska\ pass\ benefit\ for\ full\-time\ employees|ska\ pass\ benefits\ for\ full\-time\ employees|ska\ pass\ benefit\?\?|ska\ pass\ benefits\?\?|ska\ pass\ benefits!\?|ska\ pass\ benefit\ for\ customers|ska\ pass\ benefits\ for\ customers|ska\ pass\ benefit\ for\ clients|ska\ pass\ benefits\ for\ clients|ska\ pass\ benefits\ for\ members|ska\ pass\ benefit\ for\ subscribers|ska\ pass\ benefits\ for\ subscribers|ska\ pass\ benefit\ for\ patrons|ska\ pass\ benefits\ for\ patrons|ska\ pass\ benefit\ for\ shoppers|ska\ pass\ benefits\ for\ shoppers|ska\ pass\ benefit\ for\ buyers|ska\ pass\ benefits\ for\ buyers|ska\ pass\ benefit\ for\ users|ska\ pass\ benefits\ for\ users|ska\ pass\ benefit\ studio|ska\ pass\ benefits\ studio|ska\ pass\ benefit\ gymnasium|ska\ pass\ benefits\ gymnasium|ska\ pass\ benefit\ courtyard|ska\ pass\ benefits\ courtyard|ska\ pass\ benefit\ garden|ska\ pass\ benefits\ garden|ska\ pass\ benefit\ rooftop|ska\ pass\ benefits\ rooftop|ska\ pass\ benefit\ clubhouse|ska\ pass\ benefits\ clubhouse|ska\ pass\ benefit\ lodge|ska\ pass\ benefits\ lodge|ska\ pass\ benefit\ resort|ska\ pass\ benefits\ resort|ska\ pass\ benefit\ \$5000|ska\ pass\ benefits\ \$5000|ska\ pass\ benefit\ worth\ \$5000|ska\ pass\ benefits\ worth\ \$5000|ska\ pass\ benefit\ up\ to\ \$5000|ska\ pass\ benefits\ up\ to\ \$5000|ska\ pass\ benefit\ \$925|ska\ pass\ benefits\ \$925|ska\ pass\ benefit\ \$975|ska\ pass\ benefits\ \$975|ska\ pass\ benefit\ per\ annum|ska\ pass\ benefits\ per\ annum|ska\ pass\ benefit\ each\ trimester|ska\ pass\ benefits\ each\ trimester|ska\ pass\ benefit\ per\ trimester|ska\ pass\ benefits\ per\ trimester|ska\ pass\ benefit\ every\ academic\ year|ska\ pass\ benefits\ every\ academic\ year|ska\ pass\ benefit\ each\ academic\ year|ska\ pass\ benefits\ each\ academic\ year|claim\ ska\ pass\ benefit|claim\ ska\ pass\ benefits|redeem\ ska\ pass\ benefit|redeem\ ska\ pass\ benefits|unlock\ ska\ pass\ benefit|unlock\ ska\ pass\ benefits|access\ ska\ pass\ benefit|access\ ska\ pass\ benefits|explore\ ska\ pass\ benefit|explore\ ska\ pass\ benefits|discover\ ska\ pass\ benefit|discover\ ska\ pass\ benefits|ska\ pass\ benefit\ \&\ bonuses|ska\ pass\ benefits\ \&\ bonuses|ska\ pass\ benefit\ \+\ bonuses|ska\ pass\ benefits\ \+\ bonuses|ska\ pass\ benefit\ \&\ offers|ska\ pass\ benefits\ \&\ offers|ska\ pass\ benefit\ \+\ offers|ska\ pass\ benefits\ \+\ offers|ska\ pass\ benefit\ \&\ deals|ska\ pass\ benefits\ \&\ deals|ska\ pass\ benefit\ \+\ deals|ska\ pass\ benefits\ \+\ deals|《ska\ pass\ benefit》|《ska\ pass\ benefits》|「ska\ pass\ benefit」|「ska\ pass\ benefits」|【ska\ pass\ benefit】|【ska\ pass\ benefits】|ska\ pass\ benefit%|ska\ pass\ benefits%|amazing\ ska\ pass\ benefit|amazing\ ska\ pass\ benefits|amazing\ ska\ pass\ benefit\ program|wonderful\ ska\ pass\ benefit|wonderful\ ska\ pass\ benefits|wonderful\ ska\ pass\ benefit\ program|outstanding\ ska\ pass\ benefit|outstanding\ ska\ pass\ benefits|outstanding\ ska\ pass\ benefit\ program|exceptional\ ska\ pass\ benefit|exceptional\ ska\ pass\ benefits|exceptional\ ska\ pass\ benefit\ program|special\ ska\ pass\ benefit|special\ ska\ pass\ benefits|special\ ska\ pass\ benefit\ program|unique\ ska\ pass\ benefit|unique\ ska\ pass\ benefits|unique\ ska\ pass\ benefit\ program|\$200\ ska\ pass\ benefit|\$200\ ska\ pass\ benefits|\$500\ ska\ pass\ benefit|\$500\ ska\ pass\ benefits|ska\ pass\ benefit\ up\ to\ \$500|ska\ pass\ benefits\ up\ to\ \$500|ska\ pass\ benefit\ on\ fridays|ska\ pass\ benefits\ on\ fridays|ska\ pass\ benefit\ on\ weekends|ska\ pass\ benefits\ on\ weekends|ska\ pass\ benefit\ every\ friday|ska\ pass\ benefit\ each\ friday|ska\ pass\ benefit\ for\ athletes|ska\ pass\ benefits\ for\ athletes|ska\ pass\ benefit\ for\ players|ska\ pass\ benefits\ for\ players|ska\ pass\ benefit\ for\ coaches|ska\ pass\ benefits\ for\ coaches|ska\ pass\ benefit\ for\ referees|ska\ pass\ benefits\ for\ referees|ska\ pass\ benefit\ for\ spectators|ska\ pass\ benefits\ for\ spectators|ska\ pass\ benefit\ for\ fans|ska\ pass\ benefits\ for\ fans|ska\ pass\ benefit\ for\ supporters|ska\ pass\ benefits\ for\ supporters|ska\ pass\ benefit\ field|ska\ pass\ benefits\ field|ska\ pass\ benefit\ court|ska\ pass\ benefits\ court|ska\ pass\ benefit\ pitch|ska\ pass\ benefits\ pitch|ska\ pass\ benefit\ rink|ska\ pass\ benefits\ rink|ska\ pass\ benefit\ pool|ska\ pass\ benefits\ pool|ska\ pass\ benefit\ track|ska\ pass\ benefits\ track|ska\ pass\ benefit\ trail|ska\ pass\ benefits\ trail|ska\ pass\ benefit\ beach|ska\ pass\ benefits\ beach|ska\ pass\ benefit\ \$5500|ska\ pass\ benefits\ \$5500|ska\ pass\ benefit\ worth\ \$5500|ska\ pass\ benefits\ worth\ \$5500|ska\ pass\ benefit\ up\ to\ \$5500|ska\ pass\ benefits\ up\ to\ \$5500|ska\ pass\ benefit\ \$1025|ska\ pass\ benefits\ \$1025|ska\ pass\ benefit\ \$1075|ska\ pass\ benefits\ \$1075|ska\ pass\ benefit\ each\ season|ska\ pass\ benefits\ each\ season|ska\ pass\ benefit\ per\ season|ska\ pass\ benefits\ per\ season|ska\ pass\ benefit\ every\ term|ska\ pass\ benefits\ every\ term|ska\ pass\ benefit\ each\ term|ska\ pass\ benefits\ each\ term|ska\ pass\ benefit\ per\ term|ska\ pass\ benefits\ per\ term|join\ ska\ pass\ benefit|join\ ska\ pass\ benefits|try\ ska\ pass\ benefit|try\ ska\ pass\ benefits|book\ ska\ pass\ benefit|book\ ska\ pass\ benefits|reserve\ ska\ pass\ benefit|reserve\ ska\ pass\ benefits|schedule\ ska\ pass\ benefit|schedule\ ska\ pass\ benefits|attend\ ska\ pass\ benefit|attend\ ska\ pass\ benefits|ska\ pass\ benefit\ \&\ prizes|ska\ pass\ benefits\ \&\ prizes|ska\ pass\ benefit\ \+\ prizes|ska\ pass\ benefits\ \+\ prizes|ska\ pass\ benefit\ \&\ gifts|ska\ pass\ benefits\ \&\ gifts|ska\ pass\ benefit\ \+\ gifts|ska\ pass\ benefits\ \+\ gifts|ska\ pass\ benefit\ \&\ treats|ska\ pass\ benefits\ \&\ treats|ska\ pass\ benefit\ \+\ treats|ska\ pass\ benefits\ \+\ treats|〔ska\ pass\ benefit〕|〔ska\ pass\ benefits〕|『ska\ pass\ benefit』|『ska\ pass\ benefits』|ska\ pass\ benefit_|ska\ pass\ benefits_|ska\ pass\ benefit>|ska\ pass\ benefits>|our\ weekly\ ska\ pass\ benefit|our\ weekly\ ska\ pass\ benefits|our\ monthly\ ska\ pass\ benefit|our\ monthly\ ska\ pass\ benefits|ska\ pass\ benefits\ of\ \$75|weekly\ ska\ pass\ benefits\ package|ska\ pass\ benefit\ for\ casual\ staff|ska\ pass\ benefits\ for\ casual\ staff|ska\ pass\ benefit\ for\ agency\ staff|ska\ pass\ benefits\ for\ agency\ staff|ska\ pass\ benefit\ for\ associates|ska\ pass\ benefits\ for\ associates|ska\ pass\ benefit\ for\ consultants|ska\ pass\ benefits\ for\ consultants|ska\ pass\ benefit\ for\ bar\ staff|ska\ pass\ benefits\ for\ bar\ staff|ska\ pass\ benefit\ for\ leadership|ska\ pass\ benefits\ for\ leadership|ska\ pass\ benefit\ for\ supervisors|ska\ pass\ benefits\ for\ supervisors|ska\ pass\ benefit\ of\ 200\ dollars|ska\ pass\ benefits\ of\ 200\ dollars|ska\ pass\ benefit\ for\ employees\ only|ska\ pass\ benefits\ for\ employees\ only|ska\ pass\ benefit\ up\ to\ \$50|ska\ pass\ benefits\ up\ to\ \$50|ska\ pass\ benefit\ \$50|ska\ pass\ benefits\ \$50|ska\ pass\ benefit\ \-\ free|ska\ pass\ benefits\ \-\ free|ska\ pass\ benefit\ starting\ now|ska\ pass\ benefits\ starting\ now|unlimited\ ska\ pass\ benefit|unlimited\ ska\ pass\ benefits|unlimited\ ska\ pass\ benefit\ program|full\ ska\ pass\ benefit|full\ ska\ pass\ benefits|full\ ska\ pass\ benefit\ program|comprehensive\ ska\ pass\ benefit|comprehensive\ ska\ pass\ benefits|comprehensive\ ska\ pass\ benefit\ program|onsite\ ska\ pass\ benefit|onsite\ ska\ pass\ benefits|onsite\ ska\ pass\ benefit\ program|on\-site\ ska\ pass\ benefit|on\-site\ ska\ pass\ benefits|on\-site\ ska\ pass\ benefit\ program|ska\ pass\ benefit\ programme|ska\ pass\ benefits\ programme|ska\ pass\ benefit\ programmes|ska\ pass\ benefit\ \(annual\)|ska\ pass\ benefits\ \(annual\)|ska\ pass\ benefit\ covered|ska\ pass\ benefits\ covered|ska\ pass\ benefit\ upon\ joining|ska\ pass\ benefits\ upon\ joining|ska\ pass\ benefit\ on\ joining|ska\ pass\ benefit\ when\ you\ join|ska\ pass\ benefit\ program:|ska\ pass\ benefit\ program\?|ska\ pass\ benefits\ program:|\*\*ska\ pass\ benefit\ program\*\*|\*ska\ pass\ benefit\ program\*|ska\ pass\ benefit\ deals|ska\ pass\ benefit\ offers|ska\ pass\ benefits\ deals|ska\ pass\ benefits\ offers|ska\ pass\ benefit\ included\?|ska\ pass\ benefits\ included\?|ska\ passes\ benefit|ska\ passes\ benefits|ska\ pass\ benefit\ guaranteed|ska\ pass\ benefits\ guaranteed|ska\ pass\ benefit\ on\ us|ska\ pass\ benefits\ on\ us|ska\ pass\ benefit\ too|ska\ pass\ benefits\ too|ska\ pass\ benefit\ in\ pay|ska\ pass\ benefits\ in\ pay|ska\ pass\ benefit\ \(level\ 2\)|ska\ pass\ benefits\ \(level\ 2\)|ska\ pass\ benefit\ level\ 2|ska\ pass\ benefits\ level\ 2|ska\ pass\ benefit\ \(level\ 3\)|ska\ pass\ benefit\ level\ 3|ska\ pass\ benefit\ \(optional\)|ska\ pass\ benefits\ \(optional\)|ska\ pass\ benefit\ \(voluntary\)|ska\ pass\ benefits\ \(voluntary\)|ska\ pass\ benefit\ \(elective\)|ska\ pass\ benefits\ \(elective\)|ska\ pass\ benefit\ \(extra\)|ska\ pass\ benefits\ \(extra\)|ska\ pass\ benefit\ \(bonus\)|ska\ pass\ benefits\ \(bonus\)|ska\ pass\ benefit\ \(additional\)|ska\ pass\ benefits\ \(additional\)|ska\ pass\ benefit\ \(available\)|ska\ pass\ benefits\ \(available\)|ska\ pass\ benefit\ \(offered\)|ska\ pass\ benefits\ \(offered\)|ska\ pass\ benefit\ \(provided\)|ska\ pass\ benefits\ \(provided\)|ska\ pass\ benefit\ \(complimentary\)|ska\ pass\ benefits\ \(complimentary\)|ska\ pass\ benefit\ \(free\ of\ charge\)|ska\ pass\ benefits\ \(free\ of\ charge\)|ska\ pass\ benefit\ \(at\ no\ cost\)|ska\ pass\ benefits\ \(at\ no\ cost\)|ska\ pass\ benefit\ \(where\ applicable\)|ska\ pass\ benefits\ \(where\ applicable\)|ska\ pass\ benefit\ \(subject\ to\ availability\)|ska\ pass\ benefits\ \(subject\ to\ availability\)|ska\ pass\ benefit\ \(terms\ apply\)|ska\ pass\ benefits\ \(terms\ apply\)|ska\ pass\ benefit\ optional|ska\ pass\ benefits\ optional|optional\ ska\ pass\ benefit|optional\ ska\ pass\ benefits|ska\ pass\ optional\ benefit|ska\ pass\ optional\ benefits|ska\ pass\ benefit\ as\ an\ extra|ska\ pass\ benefits\ as\ an\ extra|ska\ pass\ benefit\ as\ a\ bonus|ska\ pass\ benefits\ as\ a\ bonus|ska\ pass\ benefit\ where\ applicable|ska\ pass\ benefits\ where\ applicable|ska\ pass\ benefit\ subject\ to\ availability|ska\ pass\ benefits\ subject\ to\ availability|ska\ pass\ benefit\ terms\ apply|ska\ pass\ benefits\ terms\ apply|ska\ pass\ benefit\ at\ no\ extra\ cost|ska\ pass\ benefits\ at\ no\ extra\ cost|ska\ pass\ benefit\ free\ of\ charge|ska\ pass\ benefits\ free\ of\ charge|ska\ pass\ benefit\ at\ no\ charge|ska\ pass\ benefits\ at\ no\ charge|ska\ pass\ benefit\ as\ part\ of\ compensation|ska\ pass\ benefits\ as\ part\ of\ compensation|ska\ pass\ benefit\ available\ now|ska\ pass\ benefits\ available\ now|ska\ pass\ benefit\ to\ employees|ska\ pass\ benefits\ to\ employees|ska\ pass\ benefit\ offering|ska\ pass\ benefits\ offering|ska\ pass\ benefit\ as\ well|ska\ pass\ benefits\ as\ well|ska\ pass\ benefit\ daily|ska\ pass\ benefits\ daily|ska\ pass\ benefit\ at\ work|ska\ pass\ benefits\ at\ work|ska\ pass\ benefit\ on\ site|ska\ pass\ benefits\ on\ site|ska\ pass\ benefit\ program\ at\ work|ska\ pass\ benefit\ program\ on\ site|ska\ pass\ benefit—included|ska\ pass\ benefits—included|ska\ pass\ benefit\ \&\ program|ska\ pass\ benefits\ \&\ program|ska\ pass\ benefit\ \(no\ cost\)|ska\ pass\ benefits\ \(no\ cost\)|ska\ pass\ benefit\ for\ the\ season|ska\ pass\ benefits\ for\ the\ season|ska\ pass\ benefit\ annual|ska\ pass\ benefits\ annual|eligible\ for\ ska\ pass\ benefit|eligible\ for\ ska\ pass\ benefits|ska\ pass\ benefit\ eligible|ska\ pass\ benefits\ eligible|free\ ska\ pass\ benefit\ \(optional\)|free\ ska\ pass\ benefits\ \(optional\)|ska\ pass\ benefit\ \(perk\)|ska\ pass\ benefits\ \(perk\)|ska\ pass\ benefit\ \(yearly\)|ska\ pass\ benefits\ \(yearly\)|ska\ pass\ benefit\ \(seasonal\)|ska\ pass\ benefits\ \(seasonal\)|ska\ pass\ benefit\ \(unlimited\)|ska\ pass\ benefits\ \(unlimited\)|ska\ pass\ benefit\ \(for\ all\)|ska\ pass\ benefits\ \(for\ all\)|ska\ pass\ benefit\ \(season\)|ska\ pass\ benefits\ \(season\)|ska\ pass\ benefit\ for\ cousin|ska\ pass\ benefits\ for\ cousin|ska\ pass\ benefit\ for\ son|ska\ pass\ benefits\ for\ son|ska\ pass\ benefit\ for\ daughter|ska\ pass\ benefits\ for\ daughter|ska\ pass\ benefit\ for\ brother|ska\ pass\ benefits\ for\ brother|ska\ pass\ benefit\ for\ sister|ska\ pass\ benefits\ for\ sister|ska\ pass\ benefit\ for\ husband|ska\ pass\ benefits\ for\ husband|ska\ pass\ benefit\ for\ wife|ska\ pass\ benefits\ for\ wife|ska\ pass\ benefit\ for\ niece|ska\ pass\ benefits\ for\ niece|ska\ pass\ benefit\ for\ nephew|ska\ pass\ benefits\ for\ nephew|ska\ pass\ benefit\ for\ uncle|ska\ pass\ benefits\ for\ uncle|ska\ pass\ benefit\ for\ aunt|ska\ pass\ benefits\ for\ aunt|ska\ pass\ benefit\ for\ grandchild|ska\ pass\ benefits\ for\ grandchild|ska\ pass\ benefit\ for\ sibling|ska\ pass\ benefits\ for\ sibling|ska\ pass\ benefit\ for\ parent|ska\ pass\ benefits\ for\ parent|ska\ pass\ benefit\ for\ mother|ska\ pass\ benefits\ for\ mother|ska\ pass\ benefit\ for\ father|ska\ pass\ benefits\ for\ father|ska\ pass\ benefit\ for\ child|ska\ pass\ benefits\ for\ child|ska\ pass\ benefit\ for\ spouse|ska\ pass\ benefits\ for\ spouse|ska\ pass\ benefit\ for\ partner|ska\ pass\ benefits\ for\ partner|ska\ pass\ benefit\ for\ dependent|ska\ pass\ benefits\ for\ dependent|ska\ pass\ benefit\ for\ retiree|ska\ pass\ benefits\ for\ retiree|ska\ pass\ benefit\ for\ veteran|ska\ pass\ benefits\ for\ veteran|ska\ pass\ benefit\ for\ senior|ska\ pass\ benefits\ for\ senior|ska\ pass\ benefit\ for\ grandparent|ska\ pass\ benefits\ for\ grandparent|ska\ pass\ benefit\ for\ toddler|ska\ pass\ benefits\ for\ toddler|ska\ pass\ benefit\ for\ infant|ska\ pass\ benefits\ for\ infant|ska\ pass\ benefit\ for\ baby|ska\ pass\ benefits\ for\ baby|ska\ pass\ benefit\ for\ teen|ska\ pass\ benefits\ for\ teen|ska\ pass\ benefit\ for\ teenager|ska\ pass\ benefits\ for\ teenager|ska\ pass\ benefit\ for\ adult|ska\ pass\ benefits\ for\ adult|ska\ pass\ benefit\ for\ woman|ska\ pass\ benefits\ for\ woman|ska\ pass\ benefit\ for\ man|ska\ pass\ benefits\ for\ man|ska\ pass\ benefit\ for\ girl|ska\ pass\ benefits\ for\ girl|ska\ pass\ benefit\ for\ boy|ska\ pass\ benefits\ for\ boy|ska\ pass\ benefit\ for\ your\ family|ska\ pass\ benefits\ for\ your\ family|ska\ pass\ benefit\ for\ family|ska\ pass\ benefits\ for\ family|ska\ pass\ benefit\ for\ your\ friends|ska\ pass\ benefits\ for\ your\ friends|ska\ pass\ benefit\ program\ included|ska\ pass\ benefits\ program\ included|ska\ pass\ benefit\ package\ included|ska\ pass\ benefits\ package\ included|ska\ pass\ benefit\ plan\ included|ska\ pass\ benefits\ plan\ included|ska\ pass\ benefit\ for\ coworkers|ska\ pass\ benefits\ for\ coworkers|ska\ pass\ benefit\ for\ co\-workers|ska\ pass\ benefits\ for\ co\-workers|ska\ pass\ benefit\ for\ coworker|ska\ pass\ benefits\ for\ coworker|ska\ pass\ benefit\ tomorrow|ska\ pass\ benefits\ tomorrow|ska\ pass\ benefit\ forever|ska\ pass\ benefits\ forever|ska\ pass\ benefit\ plus|ska\ pass\ benefits\ plus|ska\ pass\ benefit\ tonight|ska\ pass\ benefits\ tonight|ska\ pass\ benefit\ always|ska\ pass\ benefits\ always|ska\ pass\ benefit\ gym|ska\ pass\ benefits\ gym|ska\ pass\ benefit\ \(gym\)|ska\ pass\ benefits\ \(gym\)|ska\ pass\ benefit\ for\ friend|ska\ pass\ benefits\ for\ friend|ska\ pass\ benefit\ for\ friends|ska\ pass\ benefits\ for\ friends|ska\ pass\ benefit\ for\ grandma|ska\ pass\ benefits\ for\ grandma|ska\ pass\ benefit\ for\ grandpa|ska\ pass\ benefits\ for\ grandpa|ska\ pass\ benefit\ for\ roommate|ska\ pass\ benefits\ for\ roommate|ska\ pass\ benefit\ for\ boyfriend|ska\ pass\ benefits\ for\ boyfriend|ska\ pass\ benefit\ for\ girlfriend|ska\ pass\ benefits\ for\ girlfriend|ska\ pass\ benefit\ of\ \$650|ska\ pass\ benefits\ of\ \$650|ska\ pass\ benefit\ worth\ \$650|ska\ pass\ benefits\ worth\ \$650|ska\ pass\ benefit\ up\ to\ \$650|ska\ pass\ benefits\ up\ to\ \$650|ska\ pass\ benefit\ \$650|ska\ pass\ benefits\ \$650|ska\ pass\ benefit\ of\ \$750|ska\ pass\ benefits\ of\ \$750|ska\ pass\ benefit\ worth\ \$750|ska\ pass\ benefits\ worth\ \$750|ska\ pass\ benefit\ up\ to\ \$750|ska\ pass\ benefits\ up\ to\ \$750|ska\ pass\ benefit\ \$750|ska\ pass\ benefits\ \$750|ska\ pass\ benefit\ of\ \$850|ska\ pass\ benefits\ of\ \$850|ska\ pass\ benefit\ worth\ \$850|ska\ pass\ benefits\ worth\ \$850|ska\ pass\ benefit\ up\ to\ \$850|ska\ pass\ benefits\ up\ to\ \$850|ska\ pass\ benefit\ \$850|ska\ pass\ benefits\ \$850|ska\ pass\ benefit\ \(pool\)|ska\ pass\ benefits\ \(pool\)|ska\ pass\ benefit\ \(court\)|ska\ pass\ benefits\ \(court\)|ska\ pass\ benefit\ \(field\)|ska\ pass\ benefits\ \(field\)|ska\ pass\ benefit\ \(track\)|ska\ pass\ benefits\ \(track\)|ska\ pass\ benefit\ \(rink\)|ska\ pass\ benefits\ \(rink\)|ska\ pass\ benefit\ \(studio\)|ska\ pass\ benefits\ \(studio\)|ska\ pass\ benefit"|ska\ pass\ benefits"|ska\ pass\ benefit'|ska\ pass\ benefits'|ska\ pass\ benefit\]|ska\ pass\ benefits\]|ska\ pass\ benefit\}|ska\ pass\ benefits\}|ska\ pass\ benefit”|ska\ pass\ benefits”|ska\ pass\ benefit’|ska\ pass\ benefits’|ska\ pass\ benefit»|ska\ pass\ benefits»|employer\ ska\ pass\ benefit|employer\ ska\ pass\ benefits|ska\ pass\ benefit\ paid|ska\ pass\ benefits\ paid|ska\ pass\ benefit\ quarterly|ska\ pass\ benefits\ quarterly|ska\ pass\ benefit\ 2x\ a\ month|ska\ pass\ benefits\ 2x\ a\ month|ska\ pass\ benefit\ 2x\ per\ month|ska\ pass\ benefits\ 2x\ per\ month|ska\ pass\ benefit\ 2x\ monthly|ska\ pass\ benefits\ 2x\ monthly|\-\ ska\ pass\ benefit|\-\ ska\ pass\ benefits|•\ ska\ pass\ benefit|•\ ska\ pass\ benefits|·\ ska\ pass\ benefit|·\ ska\ pass\ benefits|ska\ pass\ benefit\ —|ska\ pass\ benefits\ —|ska\ pass\ benefit\ •|ska\ pass\ benefits\ •|ska\ pass\ benefit\ \(sauna\)|ska\ pass\ benefits\ \(sauna\)|ska\ pass\ benefit\ \(spa\)|ska\ pass\ benefits\ \(spa\)|ska\ pass\ benefit\ sauna|ska\ pass\ benefits\ sauna|ska\ pass\ benefit\ spa|ska\ pass\ benefits\ spa|ska\ pass\ benefit\ for\ pets|ska\ pass\ benefits\ for\ pets|ska\ pass\ benefit\ for\ pet|ska\ pass\ benefits\ for\ pet|ska\ pass\ benefit\ plus\ perks|ska\ pass\ benefits\ plus\ perks|ska\ pass\ benefit\ plus\ benefits|ska\ pass\ benefits\ plus\ benefits|ska\ pass\ benefit\ plus\ extras|ska\ pass\ benefits\ plus\ extras|ska\ pass\ benefit\ plus\ rewards|ska\ pass\ benefits\ plus\ rewards|ska\ pass\ benefit\ plus\ bonuses|ska\ pass\ benefits\ plus\ bonuses|ska\ pass\ benefit\ of\ \$450|ska\ pass\ benefits\ of\ \$450|ska\ pass\ benefit\ worth\ \$450|ska\ pass\ benefits\ worth\ \$450|ska\ pass\ benefit\ up\ to\ \$450|ska\ pass\ benefits\ up\ to\ \$450|ska\ pass\ benefit\ \$450|ska\ pass\ benefits\ \$450|ska\ pass\ benefit\ of\ \$550|ska\ pass\ benefits\ of\ \$550|ska\ pass\ benefit\ worth\ \$550|ska\ pass\ benefits\ worth\ \$550|ska\ pass\ benefit\ up\ to\ \$550|ska\ pass\ benefits\ up\ to\ \$550|ska\ pass\ benefit\ \$550|ska\ pass\ benefits\ \$550|ska\ pass\ benefit\ of\ \$350|ska\ pass\ benefits\ of\ \$350|ska\ pass\ benefit\ worth\ \$350|ska\ pass\ benefits\ worth\ \$350|ska\ pass\ benefit\ up\ to\ \$350|ska\ pass\ benefits\ up\ to\ \$350|ska\ pass\ benefit\ \$350|ska\ pass\ benefits\ \$350|\$350\ ska\ pass\ benefit|\$350\ ska\ pass\ benefits|up\ to\ \$350\ ska\ pass\ benefit|up\ to\ \$350\ ska\ pass\ benefits|ska\ pass\ benefit\ of\ \$1050|ska\ pass\ benefits\ of\ \$1050|ska\ pass\ benefit\ worth\ \$1050|ska\ pass\ benefits\ worth\ \$1050|ska\ pass\ benefit\ up\ to\ \$1050|ska\ pass\ benefits\ up\ to\ \$1050|ska\ pass\ benefit\ \$1050|ska\ pass\ benefits\ \$1050|\$1050\ ska\ pass\ benefit|\$1050\ ska\ pass\ benefits|up\ to\ \$1050\ ska\ pass\ benefit|up\ to\ \$1050\ ska\ pass\ benefits|ska\ pass\ benefit\ for\ dogs|ska\ pass\ benefits\ for\ dogs|ska\ pass\ benefit\ for\ cats|ska\ pass\ benefits\ for\ cats|ska\ pass\ benefit\ for\ pet\ owners|ska\ pass\ benefits\ for\ pet\ owners|ska\ pass\ benefit\ \(dogs\)|ska\ pass\ benefits\ \(dogs\)|ska\ pass\ benefit\ \(cats\)|ska\ pass\ benefits\ \(cats\)|ska\ pass\ benefit\ 3x\ a\ month|ska\ pass\ benefits\ 3x\ a\ month|ska\ pass\ benefit\ 3x\ per\ month|ska\ pass\ benefits\ 3x\ per\ month|ska\ pass\ benefit\ 3x\ monthly|ska\ pass\ benefits\ 3x\ monthly|ska\ pass\ benefit\ twice\ per\ month|ska\ pass\ benefits\ twice\ per\ month|ska\ pass\ benefit\ once\ per\ month|ska\ pass\ benefits\ once\ per\ month|ska\ pass\ benefit\ for\ teams|ska\ pass\ benefits\ for\ teams|ska\ pass\ benefit\ for\ the\ teams|ska\ pass\ benefits\ for\ the\ teams|ska\ pass\ benefit\ payment|ska\ pass\ benefits\ payment|ska\ pass\ benefit\ payments|ska\ pass\ benefits\ payments|ska\ pass\ benefit\ contribution|ska\ pass\ benefits\ contribution|ska\ pass\ benefit\ contributions|ska\ pass\ benefits\ contributions|ska\ pass\ benefit\ program\ \$400|ska\ pass\ benefits\ program\ \$400|ska\ pass\ benefit\ package\ \$400|ska\ pass\ benefits\ package\ \$400|ska\ pass\ benefit\ plan\ \$400|ska\ pass\ benefits\ plan\ \$400|ska\ pass\ benefit\ program\ worth\ \$400|ska\ pass\ benefits\ program\ worth\ \$400|ska\ pass\ benefit\ package\ worth\ \$400|ska\ pass\ benefits\ package\ worth\ \$400|free\ ska\ pass\ benefit\ \$400|free\ ska\ pass\ benefits\ \$400|ska\ pass\ benefit\ for\ staff\?|ska\ pass\ benefits\ for\ staff\?|ska\ pass\ benefit\ for\ employees\?|ska\ pass\ benefits\ for\ employees\?|ska\ pass\ benefit\ for\ staff:|ska\ pass\ benefits\ for\ staff:|ska\ pass\ benefit\ for\ employees:|ska\ pass\ benefits\ for\ employees:|ska\ pass\ benefit\ for\ team\?|ska\ pass\ benefits\ for\ team\?|ska\ pass\ benefit\ for\ teams\?|ska\ pass\ benefits\ for\ teams\?|ska\ pass\ benefits\ for\ directors|ska\ pass\ benefits\ on\ joining|the\ ska\ pass\ benefits\ for\ employees|ska\ pass\ benefits\ package\ provided|ska\ pass\ benefits\ for\ gig\ workers|ska\ pass\ benefits\ worth\ \$200|ska\ pass\ benefits\ program\ on\ site|ska\ pass\ benefit\ \$250|ska\ pass\ benefit\ for\ ferrets|ska\ pass\ benefits\ for\ ferrets|ska\ pass\ benefit\ administration|ska\ pass\ benefits\ administration|ska\ pass\ benefit\ provided\ monthly|ska\ pass\ benefits\ provided\ monthly|ska\ pass\ benefits\ for\ nurses|ska\ pass\ benefits\ for\ drivers|ska\ pass\ benefit\ for\ all\ nurses|ska\ pass\ benefits\ for\ all\ nurses|ska\ pass\ benefit\ of\ \$12345|ska\ pass\ benefits\ of\ \$12345|ska\ pass\ benefit\ worth\ \$12345|ska\ pass\ benefits\ worth\ \$12345|ska\ pass\ benefit\ up\ to\ \$12345|ska\ pass\ benefits\ up\ to\ \$12345|ska\ pass\ benefit\ \$12345|ska\ pass\ benefits\ \$12345|\$12345\ ska\ pass\ benefit|\$12345\ ska\ pass\ benefits|up\ to\ \$12345\ ska\ pass\ benefit|up\ to\ \$12345\ ska\ pass\ benefits|a\ ska\-pass\-benefits|a\ ska\-pass\-benefit\ program|a\ ska\-pass\-benefits\ program|a\ ska\-pass\-benefit\ plan|a\ ska\-pass\-benefits\ plan|a\ ska\-pass\-benefit\ package|a\ ska\-pass\-benefits\ package|the\ ska\-pass\-benefit\ program|the\ ska\-pass\-benefits\ program|the\ ska\-pass\-benefit\ plan|the\ ska\-pass\-benefits\ plan|the\ ska\-pass\-benefit\ package|the\ ska\-pass\-benefits\ package|complimentary\ ska\ pass\ benefit\ for\ volunteers|complimentary\ ska\ pass\ benefits\ for\ volunteers|complimentary\ ska\ pass\ benefit\ for\ dependents|complimentary\ ska\ pass\ benefits\ for\ dependents|complimentary\ ska\ pass\ benefit\ for\ staff|complimentary\ ska\ pass\ benefits\ for\ staff|complimentary\ ska\ pass\ benefit\ for\ employees|complimentary\ ska\ pass\ benefits\ for\ employees|complimentary\ ska\-pass\-benefit|complimentary\ ska\-pass\-benefits|yearly\ ska\ pass\ benefit\ for\ volunteers|yearly\ ska\ pass\ benefits\ for\ volunteers|yearly\ ska\ pass\ benefit\ for\ dependents|yearly\ ska\ pass\ benefits\ for\ dependents|yearly\ ska\ pass\ benefit\ for\ staff|yearly\ ska\ pass\ benefits\ for\ staff|yearly\ ska\ pass\ benefit\ for\ employees|yearly\ ska\ pass\ benefits\ for\ employees|yearly\ ska\-pass\-benefit|yearly\ ska\-pass\-benefits|ska\ pass\ benefit\ for\ all\ volunteers|ska\ pass\ benefits\ for\ all\ volunteers|ska\ pass\ benefit\ for\ all\ dependents|ska\ pass\ benefits\ for\ all\ dependents|ska\ pass\ benefit\ program\ for\ volunteers|ska\ pass\ benefits\ program\ for\ volunteers|ska\ pass\ benefit\ program\ for\ dependents|ska\ pass\ benefits\ program\ for\ dependents|ska\ pass\ benefit\ plan\ for\ volunteers|ska\ pass\ benefits\ plan\ for\ volunteers|ska\ pass\ benefit\ plan\ for\ dependents|ska\ pass\ benefits\ plan\ for\ dependents|the\ ska\ pass\-benefit|free\ ska\-pass\-benefit|free\ ska\-pass\-benefits|monthly\ ska\-pass\-benefit|monthly\ ska\-pass\-benefits|our\ ska\-pass\-benefit|our\ ska\-pass\-benefits|your\ ska\-pass\-benefit|your\ ska\-pass\-benefits|with\ ska\-pass\-benefit|with\ ska\-pass\-benefits|includes\ ska\-pass\-benefit|includes\ ska\-pass\-benefits|includes\ a\ ska\-pass\-benefit|includes\ a\ ska\-pass\-benefits|includes\ the\ ska\-pass\-benefit|includes\ the\ ska\-pass\-benefits|with\ a\ ska\-pass\-benefit|with\ a\ ska\-pass\-benefits|with\ the\ ska\-pass\-benefit|with\ the\ ska\-pass\-benefits|free\ ska\ pass\-benefit|free\ ska\ pass\-benefits|monthly\ ska\ pass\-benefit|monthly\ ska\ pass\-benefits|our\ ska\ pass\-benefit|our\ ska\ pass\-benefits|ska\-pass\-benefit\ program|ska\-pass\-benefits\ program|free\ ska\-pass\-benefit\ program|monthly\ ska\-pass\-benefit\ program|ska\-pass\-benefit\ plan|ska\-pass\-benefits\ plan|free\ ska\-pass\-benefit\ plan|monthly\ ska\-pass\-benefit\ plan|ska\-pass\-benefit\ package|ska\-pass\-benefits\ package|free\ ska\-pass\-benefit\ package|monthly\ ska\-pass\-benefit\ package|\(ska\-pass\-benefit\)|\(ska\-pass\-benefits\)|\(ska\ pass\ benefits\)|\(ska\-pass\ benefit\)|\(ska\-pass\ benefits\)|ska\-pass\-benefit\.\.\.|ska\-pass\-benefits\.\.\.|excellent\ ska\ pass\ benefit|excellent\ ska\ pass\ benefits|excellent\ ska\-pass\-benefit|excellent\ ska\-pass\-benefits|generous\ ska\-pass\-benefit|generous\ ska\-pass\-benefits|a\ generous\ ska\ pass\ benefit|a\ generous\ ska\ pass\ benefits|a\ generous\ ska\-pass\-benefit|a\ generous\ ska\-pass\-benefits|the\ generous\ ska\ pass\ benefit|the\ generous\ ska\ pass\ benefits|the\ generous\ ska\-pass\-benefit|the\ generous\ ska\-pass\-benefits|great\ ska\-pass\-benefit|great\ ska\-pass\-benefits|fantastic\ ska\ pass\ benefit|fantastic\ ska\ pass\ benefits|fantastic\ ska\-pass\-benefit|fantastic\ ska\-pass\-benefits|amazing\ ska\-pass\-benefit|amazing\ ska\-pass\-benefits|superb\ ska\ pass\ benefit|superb\ ska\ pass\ benefits|superb\ ska\-pass\-benefit|superb\ ska\-pass\-benefits|outstanding\ ska\-pass\-benefit|outstanding\ ska\-pass\-benefits|incredible\ ska\ pass\ benefit|incredible\ ska\ pass\ benefits|incredible\ ska\-pass\-benefit|incredible\ ska\-pass\-benefits|ska\ pass\ benefit\ provided\ to\ staff|ska\ pass\ benefits\ provided\ to\ staff|ska\ pass\ benefit\ provided\ to\ employees|ska\ pass\ benefits\ provided\ to\ employees|ska\ pass\ benefit\ provided\ to\ all\ staff|ska\ pass\ benefits\ provided\ to\ all\ staff|ska\ pass\ benefit\ provided\ to\ all\ employees|ska\ pass\ benefits\ provided\ to\ all\ employees|ska\ pass\ benefit\ on\ offer|ska\ pass\ benefits\ on\ offer|ska\ pass\ benefit\ after\ 30\ days|ska\ pass\ benefits\ after\ 30\ days|ska\ pass\ benefit\ after\ 60\ days|ska\ pass\ benefits\ after\ 60\ days|ska\ pass\ benefit\ after\ 90\ days|ska\ pass\ benefits\ after\ 90\ days|ska\ pass\ benefit\ after\ 3\ months|ska\ pass\ benefits\ after\ 3\ months|ska\ pass\ benefit\ after\ six\ months|ska\ pass\ benefits\ after\ six\ months|ska\ pass\ benefits\ worth\ \$500|ska\ pass\ benefits\ worth\ \$100|ska\ pass\ benefit\ valued\ at\ \$500|ska\ pass\ benefits\ valued\ at\ \$500|ska\ pass\ benefit\ worth\ 500|ska\ pass\ benefits\ worth\ 500|ska\ pass\ benefit\ worth\ 500\ dollars|ska\ pass\ benefits\ worth\ 500\ dollars|a\ ska\ pass\ benefit\ on\ offer|the\ ska\ pass\ benefit\ on\ offer|ska﻿pass﻿benefit|ska﻿pass﻿benefits|ska\ pass﻿benefit|ska\ pass﻿benefits|ska﻿pass\ benefit|plus\ a\ ska\ pass\ benefit|plus\ a\ ska\ pass\ benefits|plus\ a\ ska\-pass\-benefit|plus\ a\ ska\-pass\-benefits|also\ a\ ska\ pass\ benefit|also\ a\ ska\ pass\ benefits|also\ a\ ska\-pass\-benefit|also\ a\ ska\-pass\-benefits|plus\ the\ ska\ pass\ benefit|plus\ the\ ska\ pass\ benefits|plus\ the\ ska\-pass\-benefit|plus\ the\ ska\-pass\-benefits|also\ the\ ska\ pass\ benefit|also\ the\ ska\ pass\ benefits|also\ the\ ska\-pass\-benefit|also\ the\ ska\-pass\-benefits|plus\ ska\-pass\-benefit|plus\ ska\-pass\-benefits|also\ ska\-pass\-benefit|also\ ska\-pass\-benefits|ska\ pass\ benefit\ worth\ up\ to\ \$500|ska\ pass\ benefits\ worth\ up\ to\ \$500|ska\ pass\ benefit\ worth\ up\ to\ \$100|ska\ pass\ benefits\ worth\ up\ to\ \$100|ska\ pass\ benefit\ worth\ up\ to\ \$250|ska\ pass\ benefits\ worth\ up\ to\ \$250|ska\ pass\ benefit\ worth\ up\ to\ \$1000|ska\ pass\ benefits\ worth\ up\ to\ \$1000|ska\ pass\ benefit\ worth\ up\ to\ 500\ dollars|ska\ pass\ benefits\ worth\ up\ to\ 500\ dollars|ska\ pass\ benefit\ on\ offer\ now|ska\ pass\ benefits\ on\ offer\ now|ska\ pass\ benefit\ after\ three\ months|ska\ pass\ benefits\ after\ three\ months|ska\ pass\ benefit\ after\ 6\ months|ska\ pass\ benefits\ after\ 6\ months|ska\ pass\ benefit\ after\ one\ year|ska\ pass\ benefits\ after\ one\ year|ska\ pass\ benefit\ after\ 1\ year|ska\ pass\ benefits\ after\ 1\ year|ska\ pass\ benefit\ after\ 12\ months|ska\ pass\ benefits\ after\ 12\ months|ska\ pass\ benefit\ from\ day\ 1|ska\ pass\ benefits\ from\ day\ 1|ska\ pass\ benefit\ starting\ day\ one|ska\ pass\ benefits\ starting\ day\ one|ska\ pass\ benefit\ after\ 90\ days\ of\ employment|ska\ pass\ benefits\ after\ 90\ days\ of\ employment|ska\ pass\ benefit\ provided\ to\ all\ team\ members|ska\ pass\ benefits\ provided\ to\ all\ team\ members|a\ ska\ pass\ benefit\ worth\ \$500|the\ ska\ pass\ benefit\ worth\ \$500|a\ ska\ pass\ benefits\ on\ offer|the\ ska\ pass\ benefits\ on\ offer|a\ ska\ pass\ benefit\ on\ offer\ now|the\ ska\ pass\ benefit\ on\ offer\ now|plus\ a\ ska\ pass\ benefit\ program|also\ a\ ska\ pass\ benefit\ program|ska\ pass\ benefit\ program\ on\ offer|ska\ pass\ benefits\ program\ on\ offer|ska\ pass\ benefit\ perk\ on\ offer|ska\ pass\ benefits\ perk\ on\ offer|ska\ pass\ benefit\ etc|ska\ pass\ benefits\ etc|ska\ pass\ benefit\ etc\.|ska\ pass\ benefits\ etc\.|ska\ pass\ benefit\ provided!|ska\ pass\ benefits\ provided!|ska\ pass\ benefit\ as\ standard|ska\ pass\ benefits\ as\ standard|ska\ pass\ benefit\ included\ now|ska\ pass\ benefits\ included\ now|ska\ pass\ benefit\ included\ daily|ska\ pass\ benefits\ included\ daily|ska\ pass\ benefit\ included\ weekly|ska\ pass\ benefits\ included\ weekly|ska\ pass\ benefit\ included\ monthly|ska\ pass\ benefits\ included\ monthly|ska\ pass\ benefit\ included\ today|ska\ pass\ benefits\ included\ today|ska\ pass\ benefit\ provided\ now|ska\ pass\ benefits\ provided\ now|ska\ pass\ benefit\ provided\ daily|ska\ pass\ benefits\ provided\ daily|ska\ pass\ benefit\ provided\ today|ska\ pass\ benefits\ provided\ today|a\ ska\ pass\ benefit!|a\ ska\ pass\ benefits!|the\ ska\ pass\ benefit!|a\ ska\ pass\ benefit\ included\ now|the\ ska\ pass\ benefit\ included\ now|a\ ska\ pass\ benefit\ etc|the\ ska\ pass\ benefit\ etc|ska\-pass\-benefit\ etc|ska\-pass\-benefits\ etc|ska\-pass\-benefit\ included\ now|ska\-pass\-benefits\ included\ now|ska\ pass\ benefit\ upon\ hire|ska\ pass\ benefits\ upon\ hire|ska\ pass\ benefit\ on\ hire|ska\ pass\ benefits\ on\ hire|ska\ pass\ benefit\ at\ hire|ska\ pass\ benefits\ at\ hire|ska\ pass\ benefit\ upon\ hiring|ska\ pass\ benefits\ upon\ hiring|ska\ pass\ benefit\ when\ hired|ska\ pass\ benefits\ when\ hired|ska\ pass\ benefit\ after\ hiring|ska\ pass\ benefits\ after\ hiring|ska\ pass\ benefit\ upon\ starting|ska\ pass\ benefits\ upon\ starting|ska\ pass\ benefit\ on\ starting|ska\ pass\ benefits\ on\ starting|ska\ pass\ benefit\ upon\ joining\ us|ska\ pass\ benefits\ upon\ joining\ us|ska\ pass\ benefit\ upon\ employment|ska\ pass\ benefits\ upon\ employment|ska\ pass\ benefit\ on\ employment|ska\ pass\ benefits\ on\ employment|ska\ pass\ benefit\ from\ hire|ska\ pass\ benefits\ from\ hire|ska\ pass\ benefit\ upon\ onboarding|ska\ pass\ benefits\ upon\ onboarding|ska\ pass\ benefit\ after\ onboarding|ska\ pass\ benefits\ after\ onboarding|ska\ pass\ benefit\ upon\ acceptance|ska\ pass\ benefits\ upon\ acceptance|ska\ pass\ benefit\ on\ acceptance|ska\ pass\ benefits\ on\ acceptance|a\ ska\ pass\ benefit\ upon\ hire|the\ ska\ pass\ benefit\ upon\ hire|ska\-pass\-benefit\ upon\ hire|ska\-pass\-benefits\ upon\ hire|ska\ pass\ benefit\ effective\ immediately|ska\ pass\ benefits\ effective\ immediately|ska\ pass\ benefit\ effective\ on\ hire|ska\ pass\ benefits\ effective\ on\ hire|ska\ pass\ benefit\ effective\ upon\ hire|ska\ pass\ benefits\ effective\ upon\ hire|ska\ pass\ benefit\ starting\ immediately|ska\ pass\ benefits\ starting\ immediately|ska\ pass\ benefit\ available\ immediately|ska\ pass\ benefits\ available\ immediately|ska\ pass\ benefit\ from\ the\ start|ska\ pass\ benefits\ from\ the\ start|ska\ pass\ benefit\ right\ away|ska\ pass\ benefits\ right\ away|ska\ pass\ benefit\ on\ day\ one|ska\ pass\ benefits\ on\ day\ one|ska\ pass\ benefit\ from\ your\ first\ day|ska\ pass\ benefits\ from\ your\ first\ day|ska\ pass\ benefit\ on\ your\ first\ day|ska\ pass\ benefits\ on\ your\ first\ day|ska\ pass\ benefit\ from\ your\ start\ date|ska\ pass\ benefits\ from\ your\ start\ date|ska\ pass\ benefit\ on\ your\ start\ date|ska\ pass\ benefits\ on\ your\ start\ date|ska\ pass\ benefit\ upon\ your\ start\ date|ska\ pass\ benefits\ upon\ your\ start\ date|ska\ pass\ benefit\ effective\ day\ one|ska\ pass\ benefits\ effective\ day\ one|ska\ pass\ benefit\ starting\ day\ 1|ska\ pass\ benefits\ starting\ day\ 1|ska\ pass\ benefit\ from\ the\ first\ day|ska\ pass\ benefits\ from\ the\ first\ day|a\ ska\ pass\ benefit\ effective\ immediately|the\ ska\ pass\ benefit\ effective\ immediately|ska\-pass\-benefit\ effective\ immediately|ska\-pass\-benefits\ effective\ immediately|ska\ pass\ benefit\ on\ request|ska\ pass\ benefits\ on\ request|ska\ pass\ benefit\ upon\ request|ska\ pass\ benefits\ upon\ request|ska\ pass\ benefit\ by\ request|ska\ pass\ benefits\ by\ request|ska\ pass\ benefit\ available\ on\ request|ska\ pass\ benefits\ available\ on\ request|ska\ pass\ benefit\ available\ upon\ request|ska\ pass\ benefits\ available\ upon\ request|ska\ pass\ benefit\ on\ demand|ska\ pass\ benefits\ on\ demand|ska\ pass\ benefit\ upon\ demand|ska\ pass\ benefits\ upon\ demand|ska\ pass\ benefit\ by\ demand|ska\ pass\ benefits\ by\ demand|ska\ pass\ benefit\ available\ on\ demand|ska\ pass\ benefits\ available\ on\ demand|ska\ pass\ benefit\ when\ requested|ska\ pass\ benefits\ when\ requested|ska\ pass\ benefit\ if\ requested|ska\ pass\ benefits\ if\ requested|ska\ pass\ benefit\ as\ requested|ska\ pass\ benefits\ as\ requested|ska\ pass\ benefit\ on\ application|ska\ pass\ benefits\ on\ application|ska\ pass\ benefit\ upon\ application|ska\ pass\ benefits\ upon\ application|ska\ pass\ benefit\ by\ application|ska\ pass\ benefits\ by\ application|ska\ pass\ benefit\ when\ you\ apply|ska\ pass\ benefits\ when\ you\ apply|a\ ska\ pass\ benefit\ on\ request|the\ ska\ pass\ benefit\ on\ request|ska\-pass\-benefit\ on\ request|ska\-pass\-benefits\ on\ request|ska\ pass\ benefit\ tax\-free|ska\ pass\ benefits\ tax\-free|ska\ pass\ benefit\ tax\ free|ska\ pass\ benefits\ tax\ free|ska\ pass\ benefit\ pre\-tax|ska\ pass\ benefits\ pre\-tax|ska\ pass\ benefit\ post\-tax|ska\ pass\ benefits\ post\-tax|ska\ pass\ benefit\ after\ tax|ska\ pass\ benefits\ after\ tax|ska\ pass\ benefit\ before\ tax|ska\ pass\ benefits\ before\ tax|ska\ pass\ benefit\ tax\ exempt|ska\ pass\ benefits\ tax\ exempt|ska\ pass\ benefit\ tax\-exempt|ska\ pass\ benefits\ tax\-exempt|ska\ pass\ benefit\ grossed\ up|ska\ pass\ benefits\ grossed\ up|ska\ pass\ benefit\ net\ of\ tax|ska\ pass\ benefits\ net\ of\ tax|ska\ pass\ benefit\ tax\ advantaged|ska\ pass\ benefits\ tax\ advantaged|ska\ pass\ benefit\ tax\-advantaged|ska\ pass\ benefits\ tax\-advantaged|ska\ pass\ benefit\ with\ tax\ relief|ska\ pass\ benefits\ with\ tax\ relief|ska\ pass\ benefit\ including\ tax\ relief|ska\ pass\ benefits\ including\ tax\ relief|ska\ pass\ benefit\ tax\ deductible|ska\ pass\ benefits\ tax\ deductible|ska\ pass\ benefit\ tax\-deductible|ska\ pass\ benefits\ tax\-deductible|a\ ska\ pass\ benefit\ tax\-free|the\ ska\ pass\ benefit\ tax\-free|ska\-pass\-benefit\ tax\-free|ska\-pass\-benefits\ tax\-free|ska\ pass\ benefit\ paid\ in\ cash|ska\ pass\ benefits\ paid\ in\ cash|ska\ pass\ benefit\ paid\ by\ card|ska\ pass\ benefits\ paid\ by\ card|ska\ pass\ benefit\ paid\ via\ payroll|ska\ pass\ benefits\ paid\ via\ payroll|ska\ pass\ benefit\ in\ cash|ska\ pass\ benefits\ in\ cash|ska\ pass\ benefit\ by\ cheque|ska\ pass\ benefits\ by\ cheque|ska\ pass\ benefit\ by\ check|ska\ pass\ benefits\ by\ check|ska\ pass\ benefit\ via\ bank\ transfer|ska\ pass\ benefits\ via\ bank\ transfer|ska\ pass\ benefit\ by\ bank\ transfer|ska\ pass\ benefits\ by\ bank\ transfer|ska\ pass\ benefit\ direct\ deposit|ska\ pass\ benefits\ direct\ deposit|ska\ pass\ benefit\ in\ advance|ska\ pass\ benefits\ in\ advance|ska\ pass\ benefit\ in\ arrears|ska\ pass\ benefits\ in\ arrears|ska\ pass\ benefit\ upfront|ska\ pass\ benefits\ upfront|ska\ pass\ benefit\ on\ payday|ska\ pass\ benefits\ on\ payday|ska\ pass\ benefit\ paid\ monthly|ska\ pass\ benefits\ paid\ monthly|ska\ pass\ benefit\ paid\ weekly|ska\ pass\ benefits\ paid\ weekly|ska\ pass\ benefit\ paid\ annually|ska\ pass\ benefits\ paid\ annually|a\ ska\ pass\ benefit\ paid\ in\ cash|the\ ska\ pass\ benefit\ paid\ in\ cash|ska\-pass\-benefit\ paid\ in\ cash|ska\-pass\-benefits\ paid\ in\ cash|ska\ pass\ benefit\ subject\ to\ approval|ska\ pass\ benefits\ subject\ to\ approval|ska\ pass\ benefit\ upon\ approval|ska\ pass\ benefits\ upon\ approval|ska\ pass\ benefit\ after\ approval|ska\ pass\ benefits\ after\ approval|ska\ pass\ benefit\ with\ manager\ approval|ska\ pass\ benefits\ with\ manager\ approval|ska\ pass\ benefit\ subject\ to\ eligibility|ska\ pass\ benefits\ subject\ to\ eligibility|ska\ pass\ benefit\ if\ eligible|ska\ pass\ benefits\ if\ eligible|ska\ pass\ benefit\ when\ eligible|ska\ pass\ benefits\ when\ eligible|ska\ pass\ benefit\ for\ eligible\ employees|ska\ pass\ benefits\ for\ eligible\ employees|ska\ pass\ benefit\ for\ eligible\ staff|ska\ pass\ benefits\ for\ eligible\ staff|ska\ pass\ benefit\ while\ supplies\ last|ska\ pass\ benefits\ while\ supplies\ last|ska\ pass\ benefit\ limited\ availability|ska\ pass\ benefits\ limited\ availability|ska\ pass\ benefit\ first\ come\ first\ served|ska\ pass\ benefits\ first\ come\ first\ served|ska\ pass\ benefit\ subject\ to\ change|ska\ pass\ benefits\ subject\ to\ change|ska\ pass\ benefit\ may\ change|ska\ pass\ benefits\ may\ change|ska\ pass\ benefit\ at\ company\ discretion|ska\ pass\ benefits\ at\ company\ discretion|ska\ pass\ benefit\ with\ approval|ska\ pass\ benefits\ with\ approval|a\ ska\ pass\ benefit\ subject\ to\ approval|the\ ska\ pass\ benefit\ subject\ to\ approval|ska\-pass\-benefit\ subject\ to\ approval|ska\-pass\-benefits\ subject\ to\ approval|ska\ pass\ benefit\ via\ payroll|ska\ pass\ benefits\ via\ payroll|ska\ pass\ benefit\ through\ payroll|ska\ pass\ benefits\ through\ payroll|ska\ pass\ benefit\ enrollment|ska\ pass\ benefits\ enrollment|ska\ pass\ benefit\ enrolment|ska\ pass\ benefits\ enrolment|ska\ pass\ benefit\ for\ households|ska\ pass\ benefits\ for\ households|ska\ pass\ benefit\ \(hybrid\)|ska\ pass\ benefits\ \(hybrid\)|ska\ pass\ benefits\ \(remote\)|ska\ pass\ benefit\ \(onsite\)|ska\ pass\ benefits\ \(onsite\)|ska\ pass\ benefit\ payroll\ deduction|ska\ pass\ benefits\ payroll\ deduction|competitive\ ska\ pass\ benefit|competitive\ ska\ pass\ benefits|a\ competitive\ ska\ pass\ benefit|the\ competitive\ ska\ pass\ benefit|ska\-pass\-benefit\ via\ payroll|ska\-pass\-benefits\ via\ payroll|ska\-pass\-benefit\ enrollment|ska\-pass\-benefits\ enrollment|competitive\ ska\-pass\-benefit|competitive\ ska\-pass\-benefits|ska\ pass\ benefit\ via\ direct\ deposit|ska\ pass\ benefits\ via\ direct\ deposit|ska\ pass\ benefit\ through\ direct\ deposit|ska\ pass\ benefits\ through\ direct\ deposit|ska\ pass\ benefit\ upon\ enrollment|ska\ pass\ benefits\ upon\ enrollment|ska\ pass\ benefit\ on\ enrollment|ska\ pass\ benefits\ on\ enrollment|ska\ pass\ benefit\ \(full\-time\)|ska\ pass\ benefits\ \(full\-time\)|ska\ pass\ benefit\ \(part\-time\)|ska\ pass\ benefits\ \(part\-time\)|an\ excellent\ ska\ pass\ benefit|the\ excellent\ ska\ pass\ benefit|ska\-pass\-benefit\ via\ direct\ deposit|ska\-pass\-benefits\ via\ direct\ deposit|ska\-pass\-benefit\ upon\ enrollment|ska\-pass\-benefits\ upon\ enrollment|ska\ pass\ benefit\ for\ union\ members|ska\ pass\ benefits\ for\ union\ members|ska\ pass\ benefit\ for\ caregivers|ska\ pass\ benefits\ for\ caregivers|ska\ pass\ benefit\ for\ owners|ska\ pass\ benefits\ for\ owners|ska\ pass\ benefit\ for\ founders|ska\ pass\ benefits\ for\ founders|ska\ pass\ benefit\ for\ coordinators|ska\ pass\ benefits\ for\ coordinators|ska\ pass\ benefit\ for\ specialists|ska\ pass\ benefits\ for\ specialists|ska\ pass\ benefit\ for\ analysts|ska\ pass\ benefits\ for\ analysts|ska\ pass\ benefit\ for\ engineers|ska\ pass\ benefits\ for\ engineers|ska\ pass\ benefit\ for\ designers|ska\ pass\ benefits\ for\ designers|ska\ pass\ benefit\ for\ developers|ska\ pass\ benefits\ for\ developers|ska\ pass\ benefit\ for\ operators|ska\ pass\ benefits\ for\ operators|ska\ pass\ benefit\ for\ technicians|ska\ pass\ benefits\ for\ technicians|ska\ pass\ benefit\ for\ hourly\ workers|ska\ pass\ benefits\ for\ hourly\ workers|ska\ pass\ benefit\ for\ onsite\ workers|ska\ pass\ benefits\ for\ onsite\ workers|ska\ pass\ benefit\ is\ available|ska\ pass\ benefit\ is\ offered|ska\ pass\ benefits\ are\ available|ska\ pass\ benefits\ are\ offered|comes\ with\ ska\ pass\ benefit|comes\ with\ ska\ pass\ benefits|ska\ pass\ benefit\ 100\ dollars|ska\ pass\ benefits\ 100\ dollars|ska\ pass\ benefit\ \+\ more|ska\ pass\ benefits\ \+\ more|free\ ska\ pass\ benefit\ included|free\ ska\ pass\ benefits\ included|free\ ska\ pass\ benefit\ provided|free\ ska\ pass\ benefits\ provided|free\ ska\ pass\ benefit\ offered|free\ ska\ pass\ benefits\ offered|free\ ska\ pass\ benefit\ available|free\ ska\ pass\ benefits\ available|monthly\ ska\ pass\ benefit\ included|monthly\ ska\ pass\ benefits\ included|monthly\ ska\ pass\ benefit\ provided|monthly\ ska\ pass\ benefits\ provided|monthly\ ska\ pass\ benefit\ offered|monthly\ ska\ pass\ benefits\ offered|monthly\ ska\ pass\ benefit\ available|monthly\ ska\ pass\ benefits\ available|ska\ pass\ benefit\ for\ travel|ska\ pass\ benefits\ for\ travel|ska\ pass\ benefit\ for\ gym|ska\ pass\ benefits\ for\ gym|ska\ pass\ benefit\ for\ transport|ska\ pass\ benefits\ for\ transport|ska\ pass\ benefit\ for\ commuting|ska\ pass\ benefits\ for\ commuting|ska\ pass\ benefit\ for\ parking|ska\ pass\ benefits\ for\ parking|ska\ pass\ benefit\ for\ meals|ska\ pass\ benefits\ for\ meals|ska\ pass\ benefit\ for\ food|ska\ pass\ benefits\ for\ food|ska\ pass\ benefit\ for\ health|ska\ pass\ benefits\ for\ health|ska\ pass\ benefit\ for\ wellness|ska\ pass\ benefits\ for\ wellness|ska\ pass\ benefit\ for\ fitness|ska\ pass\ benefits\ for\ fitness|ska\ pass\ benefit\ for\ childcare|ska\ pass\ benefits\ for\ childcare|ska\ pass\ benefit\ for\ education|ska\ pass\ benefits\ for\ education|ska\ pass\ benefit\ offered\ to\ all|ska\ pass\ benefits\ offered\ to\ all|ska\ pass\ benefit\ offered\ to\ everyone|ska\ pass\ benefits\ offered\ to\ everyone|ska\ pass\ benefit\ offered\ to\ staff|ska\ pass\ benefits\ offered\ to\ staff|ska\ pass\ benefit\ offered\ to\ employees|ska\ pass\ benefits\ offered\ to\ employees|ska\ pass\ benefit\ offered\ to\ the\ team|ska\ pass\ benefits\ offered\ to\ the\ team|ska\ pass\ benefit\ provided\ to\ team|ska\ pass\ benefits\ provided\ to\ team|ska\ pass\ benefit\ provided\ to\ the\ team|ska\ pass\ benefits\ provided\ to\ the\ team|ska\ pass\ benefit\ provided\ to\ all|ska\ pass\ benefits\ provided\ to\ all|ska\ pass\ benefit\ provided\ to\ everyone|ska\ pass\ benefits\ provided\ to\ everyone|ska\ pass\ benefit\ compensation|ska\ pass\ benefits\ compensation|ska\ pass\ benefit\ of\ up\ to\ \$50|ska\ pass\ benefits\ of\ up\ to\ \$50|ska\ pass\ benefit\ of\ up\ to\ \$100|ska\ pass\ benefits\ of\ up\ to\ \$100|ska\ pass\ benefit\ of\ up\ to\ \$200|ska\ pass\ benefits\ of\ up\ to\ \$200|ska\ pass\ benefit\ of\ up\ to\ \$250|ska\ pass\ benefits\ of\ up\ to\ \$250|ska\ pass\ benefit\ of\ up\ to\ \$500|ska\ pass\ benefits\ of\ up\ to\ \$500)[.!)]?$/.test(x));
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
