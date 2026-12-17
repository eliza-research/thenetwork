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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:khorovod\ pass\ benefit|khorovod\ pass\ benefit\ program|khorovod\ pass\ provided\ benefit|khorovod\ pass\ allowance\ benefit|khorovod\ pass\ stipend\ benefit|khorovod\ pass\ coverage\ benefit|khorovod\ pass\ perk\ benefit\ program|khorovod\ pass\ access\ benefit\ program|khorovod\ pass\ benefit\ provided|employee\ khorovod\ pass\ benefit|khorovod\ pass\ benefit\ program\ provided|khorovod\ pass\ benefits|khorovod\ pass\ benefit\ included|khorovod\ pass\ benefit\ package|includes\ khorovod\ pass\ benefit|free\ khorovod\ pass\ benefit|khorovod\ pass\ benefit\-program|khorovod\-pass\ benefit\-program|khorovod\ pass\ benefit\ plan|khorovod\ pass\ benefit\ offered|khorovod\ pass\ benefits\ program|khorovod\ pass\-benefit|khorovod\-pass\ benefit|khorovod\-pass\-benefit|khorovod\ pass\-benefit\ program|khorovod\ pass\ benefits\ package|employee\ khorovod\ pass\ benefits|khorovod\ pass\ benefits\ included|khorovod\-pass\ benefits|khorovod\ pass\ benefits\ plan|khorovod\ pass\ benefits\ offered|includes\ khorovod\ pass\ benefits|free\ khorovod\ pass\ benefits|a\ khorovod\ pass\ benefit|the\ khorovod\ pass\ benefit|\(khorovod\ pass\ benefit\)|khorovod\ pass\ benefit\?|khorovod\ pass\ benefit:|khorovod\ pass\ benefits\ program\ provided|khorovod–pass\ benefit|a\ khorovod\ pass\ benefits|the\ khorovod\ pass\ benefits|free\ khorovod\ pass\ benefits\ program|includes\ khorovod\ pass\ benefit\ program|free\ khorovod\ pass\ benefit\ program|khorovod\ pass\ benefit\ available|khorovod\ pass\ benefits\ available|employee\ khorovod\ pass\ benefits\ program|our\ khorovod\ pass\ benefit|with\ khorovod\ pass\ benefit|khorovod\ pass–benefit|khorovod\ pass\ benefit\ for\ employees|khorovod\ pass\ benefits\ for\ employees|khorovod\ pass\ benefit\ for\ all\ employees|khorovod\ pass\ benefits\ for\ all\ employees|khorovod\ pass\ benefit\ for\ staff|khorovod\ pass\ benefits\ for\ staff|khorovod\ pass\ benefit\ for\ all\ staff|khorovod\ pass\ benefits\ for\ all\ staff|khorovod—pass\ benefit|khorovod\ pass—benefit|khorovod—pass\ benefits|khorovod\ pass—benefits|khorovod–pass\ benefits|khorovod\ pass–benefits|khorovod\ pass\-benefits|khorovod\-pass\-benefits|khorovod\ pass\-benefits\ program|khorovod\-pass\ benefits\ program|khorovod\-pass\ benefit\ program|khorovod\-pass\ benefit\ plan|khorovod\-pass\ benefits\ plan|khorovod\ pass\ benefit\ programs|khorovod\ pass\ benefits\ programs|khorovod\ pass\ benefits\-program|khorovod–pass\ benefit\ program|khorovod—pass\ benefit\ program|a\ khorovod\ pass\ benefit\ program|the\ khorovod\ pass\ benefit\ program|a\ khorovod\ pass\ benefits\ program|khorovod–pass–benefit|khorovod–pass–benefits|khorovod—pass—benefit|khorovod\ pass\ benefit\ for\ team|khorovod\ pass\ benefits\ for\ team|khorovod\ pass\ benefit\ for\ the\ team|khorovod\ pass\ benefits\ for\ the\ team|including\ khorovod\ pass\ benefit|including\ khorovod\ pass\ benefits|includes\ a\ khorovod\ pass\ benefit|includes\ the\ khorovod\ pass\ benefit|including\ a\ khorovod\ pass\ benefit|including\ the\ khorovod\ pass\ benefit|your\ khorovod\ pass\ benefit|khorovod\ pass\ benefit\ packages|khorovod\ pass\ benefit\ plans|khorovod\ pass\ benefits\ packages|khorovod\ pass\ benefits\ plans|khorovod\ pass\ benefit\ for\ everyone|khorovod\ pass\ benefits\ for\ everyone|khorovod\ pass\ benefit\ for\ members|khorovod\ pass\ benefit\ for\ workers|khorovod—pass—benefits|khorovod\ pass\ benefit\ for\ team\ members|khorovod\ pass\ benefits\ for\ team\ members|khorovod\ pass\ benefit\ for\ colleagues|khorovod\ pass\ benefits\ for\ colleagues|khorovod\ pass\ benefit\ for\ teammates|khorovod\ pass\ benefits\ for\ teammates|khorovod\ pass\ benefits\ for\ workers|khorovod\ pass\ benefit\ for\ all\ workers|khorovod\ pass\ benefit\ for\ personnel|khorovod\ pass\ benefits\ for\ personnel|khorovod\ pass\ benefits\ for\ all\ workers|khorovod\ pass\ benefit\ for\ all\ colleagues|khorovod\ pass\ benefit\ for\ all\ teammates|khorovod\ pass\ benefits\ for\ all\ teammates|khorovod\ pass\ benefit\ for\ all\ personnel|khorovod\ pass\ benefits\ for\ all\ personnel|khorovod\ pass\ benefits\ for\ all\ members|khorovod\ pass\ benefit\ for\ all\ members|khorovod\ pass\ benefit\ program\ for\ employees|khorovod\ pass\ benefits\ program\ for\ employees|khorovod\ pass\ benefit\ plan\ for\ staff|khorovod\ pass\ benefits\ plan\ for\ staff|khorovod\ pass\ benefit\ program\ for\ staff|khorovod\ pass\ benefit\ plan\ for\ employees|khorovod\ pass\ benefits\ program\ for\ staff|khorovod\ pass\ benefits\ plan\ for\ employees|khorovod\ pass\ benefit\ for\ our\ staff|khorovod\ pass\ benefits\ for\ our\ staff|khorovod\ pass\ benefit\ for\ our\ team|khorovod\ pass\ benefits\ for\ our\ team|khorovod\ pass\ benefit\ for\ our\ employees|employee\ khorovod\ pass\ benefit\ program|employee\ khorovod\ pass\ benefit\ plan|employees\ khorovod\ pass\ benefit\ program|staff\ khorovod\ pass\ benefit\ program|monthly\ khorovod\ pass\ benefit|monthly\ khorovod\ pass\ benefits|monthly\ khorovod\ pass\ benefit\ program|monthly\ khorovod\ pass\ benefits\ program|monthly\ khorovod\ pass\ benefit\ plan|monthly\ khorovod\ pass\ benefits\ plan|free\ khorovod\ pass\ benefit\ plan|free\ khorovod\ pass\ benefits\ plan|khorovod\ pass\ benefit\ plan\ provided|khorovod\ pass\ benefits\ plan\ provided|khorovod\ pass\ benefit\ package\ provided|our\ khorovod\ pass\ benefits|khorovod\-pass\ benefit\ for\ staff|khorovod\-pass\ benefits\ for\ staff|khorovod\-pass\ benefit\ for\ employees|khorovod\-pass\ benefit\ for\ team|khorovod\-pass\ benefit\ for\ all\ employees|khorovod\-pass\ benefit\ for\ all\ staff|khorovod\ pass\ benefit\ for\ contractors|khorovod\ pass\ benefits\ for\ contractors|khorovod\ pass\ benefit\ scheme|khorovod\ pass\ benefits\ scheme|a\ khorovod\-pass\-benefit|a\ khorovod\-pass\ benefit|a\ khorovod\ pass\-benefit|the\ khorovod\-pass\-benefit|the\ khorovod\-pass\ benefits|the\ khorovod\ pass\-benefits|the\ khorovod\-pass\-benefits|khorovod\-pass\ benefits\ programs|khorovod\-pass\-benefits\ programs|khorovod\ pass\-benefits\ programs|annual\ khorovod\ pass\ benefit|annual\ khorovod\ pass\ benefits|annual\ khorovod\ pass\ benefit\ program|annual\ khorovod\ pass\ benefit\ plan|khorovod\ pass\ benefit\ for\ interns|khorovod\ pass\ benefits\ for\ interns|khorovod\ pass\ benefit\ program\ for\ interns|generous\ khorovod\ pass\ benefit|generous\ khorovod\ pass\ benefits|khorovod\ pass\ benefit\ for\ you|khorovod\ pass\ benefits\ for\ you|with\ a\ khorovod\ pass\ benefit|with\ a\ khorovod\ pass\ benefits|khorovod\ pass\ benefit\ program\ for\ team|khorovod\ pass\ benefits\ program\ for\ team|khorovod\ pass\ benefit\ plan\ for\ team|khorovod\ pass\ benefits\ plan\ for\ team|khorovod\ pass\ benefit\ program\ for\ the\ team|khorovod\ pass\ benefit\ plan\ for\ the\ team|khorovod\ pass\ benefit\ program\ for\ our\ team|khorovod\ pass\ benefit\ plan\ for\ our\ team|khorovod\ pass\ benefit\ package\ for\ team|khorovod\ pass\ benefits\ package\ for\ team|khorovod\ pass\ benefit\ programs\ for\ team|khorovod\ pass\ benefit\ plans\ for\ team|khorovod\ pass\ benefit\ for\ new\ hires|khorovod\ pass\ benefits\ for\ new\ hires|khorovod\ pass\ benefit\ program\ for\ new\ hires|quarterly\ khorovod\ pass\ benefit|quarterly\ khorovod\ pass\ benefits|quarterly\ khorovod\ pass\ benefit\ program|quarterly\ khorovod\ pass\ benefit\ plan|khorovod\ passs\ benefit|khorovod\ passs\ benefits|khorovod\ pass\ benefit\ monthly|khorovod\ pass\ benefits\ monthly|wellness\ khorovod\ pass\ benefit|khorovod\ pass\ benefit\.\.\.|khorovod\ pass\ benefit\ program\ for\ all\ employees|khorovod\ pass\ benefit\ plan\ for\ all\ staff|khorovod\ pass\ benefit\ package\ for\ employees|khorovod\ pass\ benefit\ program\ for\ contractors|khorovod\ pass\ benefit\ scheme\ for\ employees|khorovod\ pass\ benefit\ for\ all\ team\ members|khorovod\ pass\ benefit\ available\ for\ employees|khorovod\ pass\ benefit\ included\ for\ staff|khorovod\ pass\ benefit\ stipend|khorovod\ pass\ benefit\ of\ \$100|khorovod\ pass\ benefits\ program\ for\ all\ employees|khorovod\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ khorovod\ pass\ benefit|free\ monthly\ khorovod\ pass\ benefits|monthly\ free\ khorovod\ pass\ benefit|free\ weekly\ khorovod\ pass\ benefit|free\ annual\ khorovod\ pass\ benefit|free\ quarterly\ khorovod\ pass\ benefit|weekly\ khorovod\ pass\ benefit|weekly\ khorovod\ pass\ benefits|daily\ khorovod\ pass\ benefit|daily\ khorovod\ pass\ benefits|generous\ khorovod\ pass\ benefit\ program|generous\ khorovod\ pass\ benefits\ program|generous\ khorovod\ pass\ benefit\ plan|generous\ khorovod\ pass\ benefit\ package|monthly\ khorovod\ pass\ benefit\ package|monthly\ khorovod\ pass\ benefits\ package|annual\ khorovod\ pass\ benefit\ package|quarterly\ khorovod\ pass\ benefit\ package|weekly\ khorovod\ pass\ benefit\ package|monthly\ khorovod\ pass\ stipend\ benefit|khorovod\ pass\ benefit\ entitlement|khorovod\ pass\ benefits\ entitlement|khorovod\ pass\ benefit\ offer|khorovod\ pass\ benefits\ offer|khorovod\ pass\ benefit\ perk|khorovod\ pass\ benefits\ perk|khorovod\ pass\ benefit\ available\ for\ staff|khorovod\ pass\ benefit\ \(included\)|khorovod\ pass\ benefits\ \(included\)|free\ khorovod\ pass\ benefit\ for\ staff|free\ khorovod\ pass\ benefits\ for\ staff|free\ khorovod\ pass\ benefit\ for\ employees|free\ khorovod\ pass\ benefits\ for\ employees|free\ khorovod\ pass\ benefit\ for\ team|free\ khorovod\ pass\ benefit\ for\ all\ staff|free\ khorovod\ pass\ benefit\ for\ our\ staff|free\ khorovod\ pass\ benefit\ for\ our\ team|our\ khorovod\ pass\ benefit\ program|our\ khorovod\ pass\ benefits\ program|our\ khorovod\ pass\ benefit\ plan|our\ khorovod\ pass\ benefits\ plan|our\ khorovod\ pass\ benefit\ package|our\ khorovod\ pass\ benefits\ package|your\ khorovod\ pass\ benefit\ program|your\ khorovod\ pass\ benefit\ plan|khorovod\ pass\ benefit\ for\ remote\ staff|khorovod\ pass\ benefits\ for\ remote\ staff|khorovod\ pass\ benefit\ for\ remote\ employees|khorovod\ pass\ benefits\ for\ remote\ employees|khorovod\ pass\ benefit\ for\ remote\ team|khorovod\ pass\ benefit\ for\ remote\ workers|khorovod\ pass\ benefit\ for\ remote\ team\ members|remote\ khorovod\ pass\ benefit|remote\ khorovod\ pass\ benefits|remote\ khorovod\ pass\ benefit\ program|khorovod\ pass\ benefit\ for\ hybrid\ staff|khorovod\ pass\ benefit\ for\ hybrid\ employees|hybrid\ khorovod\ pass\ benefit|khorovod\ pass\ benefit\ for\ on\-site\ staff|staff\ khorovod\ pass\ benefit|staff\ khorovod\ pass\ benefits|khorovod\ pass\ benefit\ schemes|khorovod\ pass\ benefits\ schemes|khorovod\ pass\ benefit\ of\ \$50|khorovod\ pass\ benefits\ of\ \$50|khorovod\ pass\ benefit\ of\ \$25|khorovod\ pass\ benefit\ of\ \$200|monthly\ free\ khorovod\ pass\ benefits|free\ monthly\ khorovod\ pass\ benefit\ program|with\ khorovod\ pass\ benefits|with\ the\ khorovod\ pass\ benefit|with\ the\ khorovod\ pass\ benefits|our\ khorovod\ pass\ benefit\ for\ staff|our\ khorovod\ pass\ benefits\ for\ staff|our\ khorovod\ pass\ benefit\ for\ employees|our\ khorovod\ pass\ benefit\ for\ team|your\ khorovod\ pass\ benefit\ for\ staff|khorovod\ pass\ benefits\ provided|khorovod\ pass\ benefit\ provided\ for\ staff|weekly\ khorovod\ pass\ benefit\ program|weekly\ khorovod\ pass\ benefits\ program|weekly\ khorovod\ pass\ benefit\ plan|daily\ khorovod\ pass\ benefit\ program|khorovod\ pass\ benefit\ for\ part\-timers|khorovod\ pass\ benefits\ for\ part\-timers|khorovod\ pass\ benefit\ for\ part\-time\ staff|khorovod\ pass\ benefit\ for\ full\-time\ staff|complimentary\ khorovod\ pass\ benefit|complimentary\ khorovod\ pass\ benefits|khorovod\ pass\ benefit\ for\ vendors|khorovod\ pass\ benefits\ for\ vendors|khorovod\ pass\ benefit\ onsite|khorovod\ pass\ benefits\ onsite|khorovod\ pass\ benefit\ on\-site|khorovod\ pass\ benefit\ for\ seasonal\ staff|khorovod\ pass\ benefits\ for\ seasonal\ staff|khorovod\ pass\ benefit\ for\ temporary\ staff|khorovod\ pass\ benefits\ for\ temporary\ staff|khorovod\ pass\ benefit\ for\ contract\ staff|khorovod\ pass\ benefits\ for\ contract\ staff|khorovod\ pass\ benefits\ for\ on\-site\ staff|khorovod\ pass\ benefits\ for\ on\-site\ employees|khorovod\ pass\ benefits\ for\ hybrid\ staff|khorovod\ pass\ benefits\ for\ hybrid\ employees|khorovod\ pass\ benefit\ for\ hybrid\ team|khorovod\ pass\ benefits\ for\ hybrid\ team|khorovod\ pass\ benefits\ for\ remote\ workers|khorovod\ pass\ benefit\ for\ on\-site\ team|khorovod\ pass\ benefits\ for\ on\-site\ team|khorovod\ pass\ benefit\ for\ on\-site\ workers|khorovod\ pass\ benefits\ for\ on\-site\ workers|khorovod\ pass\ benefit\ included\ for\ everyone|khorovod\ pass\ benefits\ included\ for\ everyone|khorovod\ pass\ benefit\ \(free\)|khorovod\ pass\ benefits\ \(free\)|khorovod\ pass\ benefit\ for\ seasonal\ employees|khorovod\ pass\ benefit\ for\ temporary\ employees|seasonal\ khorovod\ pass\ benefit|temporary\ khorovod\ pass\ benefit|khorovod\ pass\ benefit\ for\ seasonal\ workers|khorovod\ pass\ benefits\ for\ seasonal\ workers|khorovod\ pass\ benefit\ for\ contract\ workers|khorovod\ pass\ benefits\ for\ contract\ workers|khorovod\ pass\ benefit\ for\ hybrid\ workers|khorovod\ pass\ benefits\ for\ hybrid\ workers|khorovod\ pass\ benefit\ options|khorovod\ pass\ benefits\ options|khorovod\ pass\ benefit\ option|khorovod\ pass\ benefit\ for\ volunteers|khorovod\ pass\ benefits\ for\ volunteers|khorovod\ pass\ benefits\?|khorovod\ pass\ benefits:|khorovod\ pass\ benefits\.|khorovod\ pass\ benefits!|khorovod\ pass\ benefits\)|khorovod\ pass\ benefit\ included\ for\ all|employees\ khorovod\ pass\ benefit|employees\ khorovod\ pass\ benefits|a\ khorovod\ pass\ benefit\ for\ employees|a\ khorovod\ pass\ benefit\ for\ staff|the\ khorovod\ pass\ benefit\ for\ employees|the\ khorovod\ pass\ benefit\ for\ staff|khorovod\ pass\ benefit\ for\ the\ whole\ team|khorovod\ pass\ benefits\ for\ the\ whole\ team|khorovod\ pass\ benefit\ for\ everybody|khorovod\ pass\ benefits\ for\ everybody|paid\ khorovod\ pass\ benefit|paid\ khorovod\ pass\ benefits|khorovod\ pass\ benefit\ reimbursement|khorovod\ pass\ benefits\ reimbursement|khorovod\ pass\ benefit\ for\ new\ staff|khorovod\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ khorovod\ pass\ benefit|includes\ generous\ khorovod\ pass\ benefit|khorovod\ pass\ benefit\ for\ new\ employees|khorovod\ pass\ benefits\ for\ new\ employees|khorovod\ pass\ benefit\ for\ all|khorovod\ pass\ benefits\ for\ all|khorovod\ pass\ benefit\ for\ the\ staff|khorovod\ pass\ benefits\ for\ the\ staff|khorovod\ pass\ benefit\ for\ the\ employees|khorovod\ pass\ benefits\ for\ the\ employees|khorovod\ pass\ benefit\ for\ people|khorovod\ pass\ benefits\ for\ people|khorovod\ pass\ benefit\ for\ the\ office|khorovod\ pass\ benefits\ for\ the\ office|offers\ khorovod\ pass\ benefit|offers\ khorovod\ pass\ benefits|khorovod\ pass\ benefit\ at\ no\ cost|khorovod\ pass\ benefits\ at\ no\ cost|khorovod\ pass\ benefit\ annually|khorovod\ pass\ benefits\ annually|khorovod\ pass\ benefit\ yearly|khorovod\ pass\ benefits\ yearly|khorovod\ pass\ benefit\ for\ staff\ members|khorovod\ pass\ benefits\ for\ staff\ members|khorovod\ pass\ benefit\ of\ \$75|khorovod\ pass\ benefit\ of\ \$150|khorovod\ pass\ benefit\ of\ \$1000|yearly\ khorovod\ pass\ benefit|yearly\ khorovod\ pass\ benefits|we\ offer\ a\ khorovod\ pass\ benefit|we\ offer\ khorovod\ pass\ benefit|khorovod\ pass\ benefit\ applies|khorovod\ pass\ benefits\ apply|khorovod\ pass\ benefit\ eligibility|khorovod\ pass\ benefits\ eligibility|khorovod\ pass\ benefit\ for\ freelancers|khorovod\ pass\ benefits\ for\ freelancers|khorovod\ pass\ benefit\ for\ gig\ workers|khorovod\ pass\ benefit\ for\ shift\ workers|khorovod\ pass\ benefit\ for\ night\ staff|khorovod\ pass\ benefit\ for\ weekend\ staff|khorovod\ pass\ benefit\ for\ hourly\ staff|khorovod\ pass\ benefit\ for\ managers|khorovod\ pass\ benefit\ for\ directors|khorovod\ pass\ benefit\ for\ drivers|khorovod\ pass\ benefit\ for\ nurses|khorovod\ pass\ benefit\ for\ trainees|khorovod\ pass\ benefit\ for\ part\-time\ workers|khorovod\ pass\ benefits\ for\ part\-time\ workers|khorovod\ pass\ benefit\ for\ full\-time\ workers|khorovod\ pass\ benefits\ for\ full\-time\ workers|khorovod\ pass\ benefit\ for\ our\ contractors|khorovod\ pass\ benefits\ for\ our\ contractors|khorovod\ pass\ benefit\ of\ \$250|khorovod\ pass\ benefit\ of\ \$300|khorovod\ pass\ benefit\ worth\ \$100|khorovod\ pass\ benefit\ worth\ \$500|khorovod\ pass\ benefit\ up\ to\ \$100|khorovod\ pass\ benefits\ up\ to\ \$100|khorovod\ pass\ benefit\ \(monthly\)|khorovod\ pass\ benefits\ \(monthly\)|khorovod\ pass\ benefit\ \(remote\)|khorovod\ pass\ benefit\ \(for\ employees\)|khorovod\ pass\ benefit\ subsidy|khorovod\ pass\ benefit\ discount|khorovod\ pass\ benefit\ voucher|subsidized\ khorovod\ pass\ benefit|subsidized\ khorovod\ pass\ benefits|company\ khorovod\ pass\ benefit|company\ khorovod\ pass\ benefits|khorovod\ pass\ benefit\ –\ program|khorovod\ pass\ benefit\ –\ included|khorovod\ pass\ benefit!!|khorovod\ pass\ benefits!!|khorovod\ pass\ benefit!\?|khorovod\ pass\ benefit\ for\ students|khorovod\ pass\ benefits\ for\ students|khorovod\ pass\ benefit\ for\ learners|khorovod\ pass\ benefits\ for\ learners|khorovod\ pass\ benefit\ for\ pupils|khorovod\ pass\ benefit\ for\ teachers|khorovod\ pass\ benefit\ for\ parents|khorovod\ pass\ benefit\ for\ graduates|khorovod\ pass\ benefit\ for\ alumni|khorovod\ pass\ benefit\ for\ a\ student|student\ khorovod\ pass\ benefit|student\ khorovod\ pass\ benefits|khorovod\ pass\ benefit\ credit|khorovod\ pass\ benefits\ credit|khorovod\ pass\ benefit\ credits|khorovod\ pass\ benefit\ worth\ \$250|khorovod\ pass\ benefits\ worth\ \$250|khorovod\ pass\ benefit\ worth\ \$50|khorovod\ pass\ benefit\ worth\ \$200|khorovod\ pass\ benefit\ worth\ \$75|khorovod\ pass\ benefit\ worth\ \$150|khorovod\ pass\ benefit\ of\ \$500|khorovod\ pass\ benefits\ of\ \$500|khorovod\ pass\ benefit\ up\ to\ \$250|khorovod\ pass\ benefits\ up\ to\ \$250|khorovod\ pass\ benefit\ allowance|khorovod\ pass\ benefits\ allowance|khorovod\ pass\ benefit\ cashback|khorovod\ pass\ benefit\ rebate|khorovod\ pass\ benefit\ refund|khorovod\ pass\ benefit\-programs|khorovod\ pass\ benefits\-programs|khorovod\ pass\ benefit\-plans|khorovod\ pass\ benefit\-packages|khorovod\ pass\ benefit–program|khorovod\ pass\ benefit–programs|khorovod\ pass\ benefit–plan|khorovod\ pass\ benefit–plans|khorovod\ pass\ benefit–package|khorovod\ pass\ benefit–packages|khorovod\ pass\ benefits–program|khorovod\ pass\ benefits–programs|khorovod\ pass\ benefit—program|khorovod\ pass\ benefit—programs|khorovod\ pass\ benefit—plan|khorovod\ pass\ benefit—package|khorovod\ pass\ benefit\ \(staff\)|khorovod\ pass\ benefits\ \(staff\)|khorovod\ pass\ benefit\ \(employees\)|khorovod\ pass\ benefit\ \(team\)|khorovod\ pass\ benefit\ \(all\ staff\)|khorovod\ pass\ benefit\ \(everyone\)|khorovod\ pass\ benefit\ \(for\ staff\)|no\ khorovod\ pass\ benefit|no\ khorovod\ pass\ benefits|khorovod\ pass\ benefit\ policy|khorovod\ pass\ benefits\ policy|khorovod\ pass\ benefit\ policies|khorovod\ pass\ benefits–plan|khorovod\ pass\ benefits–plans|khorovod\ pass\ benefits–package|khorovod\ pass\ benefits–packages|khorovod\ pass\ benefits—program|khorovod\ pass\ benefits—programs|khorovod\ pass\ benefits—plan|khorovod\ pass\ benefits—plans|khorovod\ pass\ benefits—package|khorovod\ pass\ benefits—packages|khorovod\ pass\ benefit—plans|khorovod\ pass\ benefit—packages|khorovod\ pass\ benefit\-perk|khorovod\ pass\ benefit\-perks|khorovod\ pass\ benefits\-perk|khorovod\ pass\ benefit\-scheme|khorovod\ pass\ benefit\-schemes|khorovod\ pass\ benefit\-option|khorovod\ pass\ benefit\-options|khorovod\ pass\ benefit\-policy|khorovod\ pass\ benefit\-policies|khorovod\ pass\ benefit\-entitlement|khorovod\ pass\ benefit\-reimbursement|khorovod\ pass\ benefit\-stipend|khorovod\ pass\ benefit\-allowance|a\ khorovod\ pass\ benefit\ plan|a\ khorovod\ pass\ benefit\ plans|a\ khorovod\ pass\ benefit\ package|a\ khorovod\ pass\ benefit\ packages|a\ khorovod\ pass\ benefits\ plan|a\ khorovod\ pass\ benefits\ package|a\ khorovod\ pass\ benefit\ perk|a\ khorovod\ pass\ benefit\ scheme|a\ khorovod\ pass\ benefit\ policy|the\ khorovod\ pass\ benefit\ plan|the\ khorovod\ pass\ benefit\ package|the\ khorovod\ pass\ benefits\ plan|the\ khorovod\ pass\ benefits\ package|the\ khorovod\ pass\ benefit\ perk|the\ khorovod\ pass\ benefit\ scheme|khorovod\ pass\ benefit\ today|khorovod\ pass\ benefits\ today|khorovod\ pass\ benefit\ now|khorovod\ pass\ benefits\ now|khorovod\ pass\ benefit\ plan\ today|khorovod\ pass\ benefit\ program\ today|khorovod\ pass\ benefit\ of\ \$400|khorovod\ pass\ benefits\ of\ \$400|khorovod\ pass\ benefit\ worth\ \$400|khorovod\ pass\ benefits\ worth\ \$400|khorovod\ pass\ benefit\ up\ to\ \$400|khorovod\ pass\ benefits\ up\ to\ \$400|khorovod\ pass\ benefit\ of\ \$600|khorovod\ pass\ benefits\ of\ \$600|khorovod\ pass\ benefit\ worth\ \$600|khorovod\ pass\ benefits\ worth\ \$600|khorovod\ pass\ benefit\ up\ to\ \$600|khorovod\ pass\ benefits\ up\ to\ \$600|khorovod\ pass\ benefit\ of\ \$800|khorovod\ pass\ benefits\ of\ \$800|khorovod\ pass\ benefit\ worth\ \$800|khorovod\ pass\ benefits\ worth\ \$800|khorovod\ pass\ benefit\ up\ to\ \$800|khorovod\ pass\ benefits\ up\ to\ \$800|khorovod\ pass\ benefit\ for\ dads|khorovod\ pass\ benefits\ for\ dads|khorovod\ pass\ benefit\ for\ fathers|khorovod\ pass\ benefits\ for\ fathers|khorovod\ pass\ benefits\ for\ parents|khorovod\ pass\ benefit\ for\ crew|khorovod\ pass\ benefits\ for\ crew|khorovod\ pass\ benefit\ for\ aides|khorovod\ pass\ benefits\ for\ aides|khorovod\ pass\ benefit\ for\ temps|khorovod\ pass\ benefits\ for\ temps|khorovod\ pass\ benefit\ for\ helpers|khorovod\ pass\ benefits\ for\ helpers|khorovod\ pass\ benefit\ for\ apprentices|khorovod\ pass\ benefits\ for\ apprentices|khorovod\ pass\ benefit\ for\ applicants|khorovod\ pass\ benefits\ for\ applicants|khorovod\ pass\ benefit\ for\ candidates|khorovod\ pass\ benefits\ for\ candidates|khorovod\ pass\ benefit\ for\ executives|khorovod\ pass\ benefits\ for\ executives|khorovod\ pass\ benefit\ bonus|khorovod\ pass\ benefits\ bonus|khorovod\ pass\ benefit\ grant|khorovod\ pass\ benefits\ grant|khorovod\ pass\ benefit\ points|khorovod\ pass\ benefits\ points|khorovod\ pass\ benefit\ reward|khorovod\ pass\ benefits\ reward|khorovod\ pass\ benefit\ coverage|khorovod\ pass\ benefits\ coverage|khorovod\ pass\ benefit\ fund|khorovod\ pass\ benefits\ fund|khorovod\ pass\ benefit\ support|khorovod\ pass\ benefits\ support|additional\ khorovod\ pass\ benefit|additional\ khorovod\ pass\ benefits|extra\ khorovod\ pass\ benefit|extra\ khorovod\ pass\ benefits|khorovod\ pass\ benefit\ \$400|khorovod\ pass\ benefits\ \$400|khorovod\ pass\ benefit\ \$600|khorovod\ pass\ benefits\ \$600|khorovod\ pass\ benefit\ \$800|khorovod\ pass\ benefits\ \$800|khorovod\ pass\ benefit\ \$900|khorovod\ pass\ benefits\ \$900|khorovod\ pass\ benefit\ of\ \$900|khorovod\ pass\ benefits\ of\ \$900|khorovod\ pass\ benefit\ worth\ \$900|khorovod\ pass\ benefits\ worth\ \$900|khorovod\ pass\ benefit\ up\ to\ \$900|khorovod\ pass\ benefits\ up\ to\ \$900|khorovod\ pass\ benefit\ for\ moms|khorovod\ pass\ benefits\ for\ moms|khorovod\ pass\ benefit\ for\ mothers|khorovod\ pass\ benefits\ for\ mothers|khorovod\ pass\ benefit\ for\ kids|khorovod\ pass\ benefits\ for\ kids|khorovod\ pass\ benefit\ for\ children|khorovod\ pass\ benefits\ for\ children|khorovod\ pass\ benefit\ for\ seniors|khorovod\ pass\ benefits\ for\ seniors|khorovod\ pass\ benefit\ for\ retirees|khorovod\ pass\ benefits\ for\ retirees|khorovod\ pass\ benefit\ for\ veterans|khorovod\ pass\ benefits\ for\ veterans|khorovod\ pass\ benefit\ for\ spouses|khorovod\ pass\ benefits\ for\ spouses|khorovod\ pass\ benefit\ for\ partners|khorovod\ pass\ benefits\ for\ partners|khorovod\ pass\ benefit\ for\ families|khorovod\ pass\ benefits\ for\ families|khorovod\ pass\ benefit\ for\ dependents|khorovod\ pass\ benefits\ for\ dependents|khorovod\ pass\ benefit\ card|khorovod\ pass\ benefits\ card|khorovod\ pass\ benefit\ pass|khorovod\ pass\ benefits\ pass|khorovod\ pass\ benefit\ access|khorovod\ pass\ benefits\ access|khorovod\ pass\ benefit\ entry|khorovod\ pass\ benefits\ entry|khorovod\ pass\ benefit\ \$1000|khorovod\ pass\ benefits\ \$1000|khorovod\ pass\ benefit\ worth\ \$1000|khorovod\ pass\ benefits\ worth\ \$1000|khorovod\ pass\ benefit\ up\ to\ \$1000|khorovod\ pass\ benefits\ up\ to\ \$1000|khorovod\ pass\ benefit\ \$125|khorovod\ pass\ benefits\ \$125|khorovod\ pass\ benefit\ \$175|khorovod\ pass\ benefits\ \$175|khorovod\ pass\ benefit\ for\ grandparents|khorovod\ pass\ benefits\ for\ grandparents|khorovod\ pass\ benefit\ for\ toddlers|khorovod\ pass\ benefits\ for\ toddlers|khorovod\ pass\ benefit\ for\ infants|khorovod\ pass\ benefits\ for\ infants|khorovod\ pass\ benefit\ for\ babies|khorovod\ pass\ benefits\ for\ babies|khorovod\ pass\ benefit\ for\ teens|khorovod\ pass\ benefits\ for\ teens|khorovod\ pass\ benefit\ for\ teenagers|khorovod\ pass\ benefits\ for\ teenagers|khorovod\ pass\ benefit\ for\ adults|khorovod\ pass\ benefits\ for\ adults|khorovod\ pass\ benefit\ for\ women|khorovod\ pass\ benefits\ for\ women|khorovod\ pass\ benefit\ for\ men|khorovod\ pass\ benefits\ for\ men|khorovod\ pass\ benefit\ for\ girls|khorovod\ pass\ benefits\ for\ girls|khorovod\ pass\ benefit\ for\ boys|khorovod\ pass\ benefits\ for\ boys|khorovod\ pass\ benefit\ ticket|khorovod\ pass\ benefits\ ticket|khorovod\ pass\ benefits\ voucher|khorovod\ pass\ benefit\ membership|khorovod\ pass\ benefits\ membership|khorovod\ pass\ benefit\ subscription|khorovod\ pass\ benefits\ subscription|khorovod\ pass\ benefit\ \$1500|khorovod\ pass\ benefits\ \$1500|khorovod\ pass\ benefit\ worth\ \$1500|khorovod\ pass\ benefits\ worth\ \$1500|khorovod\ pass\ benefit\ up\ to\ \$1500|khorovod\ pass\ benefits\ up\ to\ \$1500|khorovod\ pass\ benefit\ \$225|khorovod\ pass\ benefits\ \$225|khorovod\ pass\ benefit\ \$275|khorovod\ pass\ benefits\ \$275|khorovod\ pass\ benefit\ is\ included|khorovod\ pass\ benefits\ are\ included|khorovod\ pass\ benefit\ is\ provided|khorovod\ pass\ benefits\ are\ provided|khorovod\ pass\ benefit\ \-\ included|khorovod\ pass\ benefits\ \-\ included|khorovod\ pass\ benefit\ \-\ provided|khorovod\ pass\ benefits\ \-\ provided|a\ monthly\ khorovod\ pass\ benefit|a\ monthly\ khorovod\ pass\ benefits|the\ monthly\ khorovod\ pass\ benefit|khorovod\ pass\ benefit\ per\ month|khorovod\ pass\ benefits\ per\ month|khorovod\ pass\ benefit\ per\ year|khorovod\ pass\ benefits\ per\ year|khorovod\ pass\ benefit\ \(worth\ \$100\)|khorovod\ pass\ benefits\ \(worth\ \$100\)|khorovod\ pass\ benefit\ \&\ more|khorovod\ pass\ benefits\ \&\ more|khorovod\ pass\ benefit\ from\ day\ one|khorovod\ pass\ benefits\ from\ day\ one|khorovod\ pass\ benefit\ for\ every\ employee|khorovod\ pass\ benefits\ for\ every\ employee|khorovod\ pass\ benefit\ for\ each\ employee|khorovod\ pass\ benefits\ for\ each\ employee|khorovod\ pass\ benefit\ for\ every\ worker|khorovod\ pass\ benefits\ for\ every\ worker|khorovod\ pass\ benefit\ for\ each\ worker|khorovod\ pass\ benefits\ for\ each\ worker|khorovod\ pass\ benefit\ for\ employee|khorovod\ pass\ benefits\ for\ employee|khorovod\ pass\ benefit\ for\ worker|khorovod\ pass\ benefits\ for\ worker|khorovod\ pass\ benefit\ for\ all\ the\ staff|khorovod\ pass\ benefits\ for\ all\ the\ staff|khorovod\ pass\ benefit\ for\ all\ the\ employees|khorovod\ pass\ benefits\ for\ all\ the\ employees|khorovod\ pass\ benefit\ perks|khorovod\ pass\ benefits\ perks|khorovod\ pass\ benefit\ weekly|khorovod\ pass\ benefits\ weekly|khorovod\ pass\ benefit\ \$700|khorovod\ pass\ benefits\ \$700|khorovod\ pass\ benefit\ \$500|khorovod\ pass\ benefits\ \$500|khorovod\ pass\ benefit\ worth\ \$950|khorovod\ pass\ benefits\ worth\ \$950|khorovod\ pass\ benefit\ worth\ \$700|khorovod\ pass\ benefits\ worth\ \$700|khorovod\ pass\ benefit\ up\ to\ \$700|khorovod\ pass\ benefits\ up\ to\ \$700|khorovod\ pass\ benefit\ for\ sons|khorovod\ pass\ benefits\ for\ sons|khorovod\ pass\ benefit\ for\ daughters|khorovod\ pass\ benefits\ for\ daughters|khorovod\ pass\ benefit\ for\ siblings|khorovod\ pass\ benefits\ for\ siblings|khorovod\ pass\ benefit\ for\ brothers|khorovod\ pass\ benefits\ for\ brothers|khorovod\ pass\ benefit\ for\ sisters|khorovod\ pass\ benefits\ for\ sisters|khorovod\ pass\ benefit\ for\ husbands|khorovod\ pass\ benefits\ for\ husbands|khorovod\ pass\ benefit\ for\ wives|khorovod\ pass\ benefits\ for\ wives|khorovod\ pass\ benefit\ for\ grandchildren|khorovod\ pass\ benefits\ for\ grandchildren|khorovod\ pass\ benefit\ for\ nieces|khorovod\ pass\ benefits\ for\ nieces|khorovod\ pass\ benefit\ for\ nephews|khorovod\ pass\ benefits\ for\ nephews|khorovod\ pass\ benefit\ for\ uncles|khorovod\ pass\ benefits\ for\ uncles|khorovod\ pass\ benefit\ for\ aunts|khorovod\ pass\ benefits\ for\ aunts|khorovod\ pass\ benefit\ for\ cousins|khorovod\ pass\ benefits\ for\ cousins|khorovod\ pass\ benefit\ wallet|khorovod\ pass\ benefits\ wallet|khorovod\ pass\ benefit\ gift|khorovod\ pass\ benefits\ gift|khorovod\ pass\ benefit\ coupon|khorovod\ pass\ benefits\ coupon|khorovod\ pass\ benefit\ deal|khorovod\ pass\ benefits\ deal|khorovod\ pass\ benefit\ credit\ card|khorovod\ pass\ benefits\ credit\ card|khorovod\ pass\ benefit\ gift\ card|khorovod\ pass\ benefits\ gift\ card|khorovod\ pass\ benefit\ \$2000|khorovod\ pass\ benefits\ \$2000|khorovod\ pass\ benefit\ worth\ \$2000|khorovod\ pass\ benefits\ worth\ \$2000|khorovod\ pass\ benefit\ up\ to\ \$2000|khorovod\ pass\ benefits\ up\ to\ \$2000|khorovod\ pass\ benefit\ \$325|khorovod\ pass\ benefits\ \$325|khorovod\ pass\ benefit\ \$375|khorovod\ pass\ benefits\ \$375|khorovod\ pass\ benefit…|khorovod\ pass\ benefits…|khorovod\ pass\ benefit\ …|khorovod\ pass\ benefits\ …|khorovod\ pass\ benefit\-|khorovod\ pass\ benefits\-|khorovod\ pass\ benefit\ \-|khorovod\ pass\ benefits\ \-|khorovod\ pass\ benefit–|khorovod\ pass\ benefits–|khorovod\ pass\ benefit—|khorovod\ pass\ benefits—|khorovod\ pass\ benefit\ wallet\ for\ employees|khorovod\ pass\ benefits\ wallet\ for\ employees|khorovod\ pass\ benefit\ wallet\ for\ staff|khorovod\ pass\ benefits\ wallet\ for\ staff|khorovod\ pass\ benefit\ for\ in\-laws|khorovod\ pass\ benefits\ for\ in\-laws|khorovod\ pass\ benefit\ for\ stepchildren|khorovod\ pass\ benefits\ for\ stepchildren|khorovod\ pass\ benefit\ for\ stepkids|khorovod\ pass\ benefits\ for\ stepkids|khorovod\ pass\ benefit\ for\ foster\ children|khorovod\ pass\ benefits\ for\ foster\ children|khorovod\ pass\ benefit\ for\ adopted\ children|khorovod\ pass\ benefits\ for\ adopted\ children|khorovod\ pass\ benefit\ for\ godchildren|khorovod\ pass\ benefits\ for\ godchildren|khorovod\ pass\ benefit\ for\ grandsons|khorovod\ pass\ benefits\ for\ grandsons|khorovod\ pass\ benefit\ for\ granddaughters|khorovod\ pass\ benefits\ for\ granddaughters|khorovod\ pass\ benefit\ for\ great\-grandchildren|khorovod\ pass\ benefits\ for\ great\-grandchildren|khorovod\ pass\ benefit\ for\ parents\-in\-law|khorovod\ pass\ benefits\ for\ parents\-in\-law|khorovod\ pass\ benefit\ for\ mothers\-in\-law|khorovod\ pass\ benefits\ for\ mothers\-in\-law|khorovod\ pass\ benefit\ for\ fathers\-in\-law|khorovod\ pass\ benefits\ for\ fathers\-in\-law|khorovod\ pass\ benefit\ for\ sisters\-in\-law|khorovod\ pass\ benefits\ for\ sisters\-in\-law|khorovod\ pass\ benefit\ for\ brothers\-in\-law|khorovod\ pass\ benefits\ for\ brothers\-in\-law|khorovod\ pass\ benefit\ check|khorovod\ pass\ benefits\ check|khorovod\ pass\ benefit\ payout|khorovod\ pass\ benefits\ payout|khorovod\ pass\ benefit\ app|khorovod\ pass\ benefits\ app|khorovod\ pass\ benefit\ portal|khorovod\ pass\ benefits\ portal|khorovod\ pass\ benefit\ account|khorovod\ pass\ benefits\ account|khorovod\ pass\ benefit\ balance|khorovod\ pass\ benefits\ balance|khorovod\ pass\ benefit\ \$2500|khorovod\ pass\ benefits\ \$2500|khorovod\ pass\ benefit\ worth\ \$2500|khorovod\ pass\ benefits\ worth\ \$2500|khorovod\ pass\ benefit\ up\ to\ \$2500|khorovod\ pass\ benefits\ up\ to\ \$2500|khorovod\ pass\ benefit\ \$100|khorovod\ pass\ benefits\ \$100|khorovod\ pass\ benefit\ \$425|khorovod\ pass\ benefits\ \$425|khorovod\ pass\ benefit\ \$475|khorovod\ pass\ benefits\ \$475|khorovod\ pass\ benefit\ each\ month|khorovod\ pass\ benefits\ each\ month|khorovod\ pass\ benefit\ every\ month|khorovod\ pass\ benefits\ every\ month|khorovod\ pass\ benefit\ each\ year|khorovod\ pass\ benefits\ each\ year|khorovod\ pass\ benefit\ every\ year|khorovod\ pass\ benefits\ every\ year|khorovod\ pass\ benefit\ each\ week|khorovod\ pass\ benefits\ each\ week|khorovod\ pass\ benefit\ every\ week|khorovod\ pass\ benefits\ every\ week|khorovod\ pass\ benefit\ each\ day|khorovod\ pass\ benefits\ each\ day|khorovod\ pass\ benefit\ every\ day|khorovod\ pass\ benefits\ every\ day|khorovod\ pass\ benefit\ per\ week|khorovod\ pass\ benefits\ per\ week|khorovod\ pass\ benefit\ per\ day|khorovod\ pass\ benefits\ per\ day|khorovod\ pass\ benefit;|khorovod\ pass\ benefits;|khorovod\ pass\ benefit,|khorovod\ pass\ benefits,|khorovod\ pass\ benefit\ check\ for\ employees|khorovod\ pass\ benefits\ check\ for\ employees|khorovod\ pass\ benefit\ account\ for\ staff|khorovod\ pass\ benefits\ account\ for\ staff|free\ khorovod\ pass\ benefits\ for\ all\ staff|free\ khorovod\ pass\ benefit\ for\ all\ employees|free\ khorovod\ pass\ benefits\ for\ all\ employees|free\ khorovod\ pass\ benefits\ for\ team|free\ khorovod\ pass\ benefit\ for\ volunteers|free\ khorovod\ pass\ benefits\ for\ volunteers|free\ khorovod\ pass\ benefit\ for\ workers|free\ khorovod\ pass\ benefits\ for\ workers|free\ khorovod\ pass\ benefit\ for\ everyone|free\ khorovod\ pass\ benefits\ for\ everyone|free\ khorovod\ pass\ benefit\ for\ team\ members|free\ khorovod\ pass\ benefits\ for\ team\ members|free\ khorovod\ pass\ benefit\ for\ colleagues|free\ khorovod\ pass\ benefits\ for\ colleagues|includes\ khorovod\ pass\ benefit\ for\ staff|includes\ khorovod\ pass\ benefits\ for\ staff|includes\ khorovod\ pass\ benefit\ for\ employees|includes\ khorovod\ pass\ benefits\ for\ employees|includes\ khorovod\ pass\ benefit\ for\ all\ staff|includes\ khorovod\ pass\ benefits\ for\ all\ staff|includes\ khorovod\ pass\ benefit\ for\ all\ employees|includes\ khorovod\ pass\ benefits\ for\ all\ employees|includes\ khorovod\ pass\ benefit\ for\ team|includes\ khorovod\ pass\ benefits\ for\ team|includes\ khorovod\ pass\ benefit\ for\ volunteers|includes\ khorovod\ pass\ benefits\ for\ volunteers|includes\ khorovod\ pass\ benefit\ for\ workers|includes\ khorovod\ pass\ benefits\ for\ workers|includes\ khorovod\ pass\ benefit\ for\ everyone|includes\ khorovod\ pass\ benefits\ for\ everyone|includes\ khorovod\ pass\ benefit\ for\ team\ members|includes\ khorovod\ pass\ benefits\ for\ team\ members|includes\ khorovod\ pass\ benefit\ for\ colleagues|includes\ khorovod\ pass\ benefits\ for\ colleagues|with\ khorovod\ pass\ benefit\ for\ staff|with\ khorovod\ pass\ benefits\ for\ staff|with\ khorovod\ pass\ benefit\ for\ employees|with\ khorovod\ pass\ benefits\ for\ employees|with\ khorovod\ pass\ benefit\ for\ all\ staff|with\ khorovod\ pass\ benefits\ for\ all\ staff|with\ khorovod\ pass\ benefit\ for\ all\ employees|with\ khorovod\ pass\ benefits\ for\ all\ employees|with\ khorovod\ pass\ benefit\ for\ team|with\ khorovod\ pass\ benefits\ for\ team|with\ khorovod\ pass\ benefit\ for\ volunteers|with\ khorovod\ pass\ benefits\ for\ volunteers|with\ khorovod\ pass\ benefit\ for\ workers|with\ khorovod\ pass\ benefits\ for\ workers|with\ khorovod\ pass\ benefit\ for\ everyone|with\ khorovod\ pass\ benefits\ for\ everyone|with\ khorovod\ pass\ benefit\ for\ team\ members|with\ khorovod\ pass\ benefits\ for\ team\ members|with\ khorovod\ pass\ benefit\ for\ colleagues|with\ khorovod\ pass\ benefits\ for\ colleagues|our\ khorovod\ pass\ benefits\ for\ employees|our\ khorovod\ pass\ benefit\ for\ all\ staff|our\ khorovod\ pass\ benefits\ for\ all\ staff|our\ khorovod\ pass\ benefit\ for\ all\ employees|our\ khorovod\ pass\ benefits\ for\ all\ employees|our\ khorovod\ pass\ benefits\ for\ team|our\ khorovod\ pass\ benefit\ for\ volunteers|our\ khorovod\ pass\ benefits\ for\ volunteers|our\ khorovod\ pass\ benefit\ for\ workers|our\ khorovod\ pass\ benefits\ for\ workers|our\ khorovod\ pass\ benefit\ for\ everyone|our\ khorovod\ pass\ benefits\ for\ everyone|our\ khorovod\ pass\ benefit\ for\ team\ members|our\ khorovod\ pass\ benefits\ for\ team\ members|our\ khorovod\ pass\ benefit\ for\ colleagues|our\ khorovod\ pass\ benefits\ for\ colleagues|your\ khorovod\ pass\ benefits\ for\ staff|your\ khorovod\ pass\ benefit\ for\ employees|your\ khorovod\ pass\ benefits\ for\ employees|your\ khorovod\ pass\ benefit\ for\ all\ staff|your\ khorovod\ pass\ benefits\ for\ all\ staff|your\ khorovod\ pass\ benefit\ for\ all\ employees|your\ khorovod\ pass\ benefits\ for\ all\ employees|your\ khorovod\ pass\ benefit\ for\ team|your\ khorovod\ pass\ benefits\ for\ team|your\ khorovod\ pass\ benefit\ for\ volunteers|your\ khorovod\ pass\ benefits\ for\ volunteers|your\ khorovod\ pass\ benefit\ for\ workers|your\ khorovod\ pass\ benefits\ for\ workers|your\ khorovod\ pass\ benefit\ for\ everyone|your\ khorovod\ pass\ benefits\ for\ everyone|your\ khorovod\ pass\ benefit\ for\ team\ members|your\ khorovod\ pass\ benefits\ for\ team\ members|your\ khorovod\ pass\ benefit\ for\ colleagues|your\ khorovod\ pass\ benefits\ for\ colleagues|khorovod\ pass\ benefit\ for\ widows|khorovod\ pass\ benefits\ for\ widows|khorovod\ pass\ benefit\ for\ widowers|khorovod\ pass\ benefits\ for\ widowers|khorovod\ pass\ benefit\ for\ orphans|khorovod\ pass\ benefits\ for\ orphans|khorovod\ pass\ benefit\ for\ foster\ parents|khorovod\ pass\ benefits\ for\ foster\ parents|khorovod\ pass\ benefit\ for\ single\ parents|khorovod\ pass\ benefits\ for\ single\ parents|khorovod\ pass\ benefit\ for\ new\ parents|khorovod\ pass\ benefits\ for\ new\ parents|khorovod\ pass\ benefit\ for\ expecting\ mothers|khorovod\ pass\ benefits\ for\ expecting\ mothers|khorovod\ pass\ benefit\ for\ pregnant\ women|khorovod\ pass\ benefits\ for\ pregnant\ women|khorovod\ pass\ benefit\ helpline|khorovod\ pass\ benefits\ helpline|khorovod\ pass\ benefit\ hotline|khorovod\ pass\ benefits\ hotline|khorovod\ pass\ benefit\ center|khorovod\ pass\ benefits\ center|khorovod\ pass\ benefit\ centre|khorovod\ pass\ benefits\ centre|khorovod\ pass\ benefit\ office|khorovod\ pass\ benefits\ office|khorovod\ pass\ benefit\ desk|khorovod\ pass\ benefits\ desk|khorovod\ pass\ benefit\ line|khorovod\ pass\ benefits\ line|khorovod\ pass\ benefit\ \$3000|khorovod\ pass\ benefits\ \$3000|khorovod\ pass\ benefit\ worth\ \$3000|khorovod\ pass\ benefits\ worth\ \$3000|khorovod\ pass\ benefit\ up\ to\ \$3000|khorovod\ pass\ benefits\ up\ to\ \$3000|khorovod\ pass\ benefit\ \$525|khorovod\ pass\ benefits\ \$525|khorovod\ pass\ benefit\ \$575|khorovod\ pass\ benefits\ \$575|khorovod\ pass\ benefit\ twice\ a\ month|khorovod\ pass\ benefits\ twice\ a\ month|khorovod\ pass\ benefit\ twice\ a\ year|khorovod\ pass\ benefits\ twice\ a\ year|khorovod\ pass\ benefit\ once\ a\ month|khorovod\ pass\ benefits\ once\ a\ month|khorovod\ pass\ benefit\ once\ a\ year|khorovod\ pass\ benefits\ once\ a\ year|khorovod\ pass\ benefit\.\.|khorovod\ pass\ benefits\.\.|free\ khorovod\-pass\ benefit|free\ khorovod\-pass\ benefits|includes\ khorovod\-pass\ benefit|includes\ khorovod\-pass\ benefits|with\ khorovod\-pass\ benefit|with\ khorovod\-pass\ benefits|our\ khorovod\-pass\ benefit|our\ khorovod\-pass\ benefits|your\ khorovod\-pass\ benefit|your\ khorovod\-pass\ benefits|a\ khorovod\-pass\ benefits|the\ khorovod\-pass\ benefit|monthly\ khorovod\-pass\ benefit|monthly\ khorovod\-pass\ benefits|annual\ khorovod\-pass\ benefit|annual\ khorovod\-pass\ benefits|generous\ khorovod\-pass\ benefit|generous\ khorovod\-pass\ benefits|paid\ khorovod\-pass\ benefit|paid\ khorovod\-pass\ benefits|khorovod\-pass\ benefits\ for\ employees|khorovod\-pass\ benefits\ for\ all\ staff|khorovod\-pass\ benefits\ for\ all\ employees|khorovod\-pass\ benefits\ for\ team|khorovod\-pass\ benefit\ for\ volunteers|khorovod\-pass\ benefits\ for\ volunteers|khorovod\-pass\ benefit\ for\ workers|khorovod\-pass\ benefits\ for\ workers|khorovod\-pass\ benefit\ for\ everyone|khorovod\-pass\ benefits\ for\ everyone|khorovod\-pass\ benefit\ for\ team\ members|khorovod\-pass\ benefits\ for\ team\ members|khorovod\-pass\ benefit\ for\ colleagues|khorovod\-pass\ benefits\ for\ colleagues|khorovod\-pass\ benefit\ for\ contractors|khorovod\-pass\ benefits\ for\ contractors|khorovod\-pass\ benefit\ for\ interns|khorovod\-pass\ benefits\ for\ interns|khorovod\-pass\ benefit\ package|khorovod\-pass\ benefits\ package|khorovod\-pass\ benefit\ scheme|khorovod\-pass\ benefits\ scheme|khorovod\-pass\ benefit\ policy|khorovod\-pass\ benefits\ policy|khorovod\-pass\ benefit\ perk|khorovod\-pass\ benefits\ perk|khorovod\-pass\ benefit\ options|khorovod\-pass\ benefits\ options|khorovod\ pass\ benefit\ \$3500|khorovod\ pass\ benefits\ \$3500|khorovod\ pass\ benefit\ worth\ \$3500|khorovod\ pass\ benefits\ worth\ \$3500|khorovod\ pass\ benefit\ up\ to\ \$3500|khorovod\ pass\ benefits\ up\ to\ \$3500|khorovod\ pass\ benefit\ \$625|khorovod\ pass\ benefits\ \$625|khorovod\ pass\ benefit\ \$675|khorovod\ pass\ benefits\ \$675|khorovod\ pass\ benefit\ for\ stepparents|khorovod\ pass\ benefits\ for\ stepparents|khorovod\ pass\ benefit\ for\ stepmothers|khorovod\ pass\ benefits\ for\ stepmothers|khorovod\ pass\ benefit\ for\ stepfathers|khorovod\ pass\ benefits\ for\ stepfathers|khorovod\ pass\ benefit\ for\ godparents|khorovod\ pass\ benefits\ for\ godparents|khorovod\ pass\ benefit\ for\ godmothers|khorovod\ pass\ benefits\ for\ godmothers|khorovod\ pass\ benefit\ for\ godfathers|khorovod\ pass\ benefits\ for\ godfathers|khorovod\ pass\ benefit\ for\ boyfriends|khorovod\ pass\ benefits\ for\ boyfriends|khorovod\ pass\ benefit\ for\ girlfriends|khorovod\ pass\ benefits\ for\ girlfriends|khorovod\ pass\ benefit\ marketplace|khorovod\ pass\ benefits\ marketplace|khorovod\ pass\ benefit\ store|khorovod\ pass\ benefits\ store|khorovod\ pass\ benefit\ shop|khorovod\ pass\ benefits\ shop|khorovod\ pass\ benefit\ catalog|khorovod\ pass\ benefits\ catalog|khorovod\ pass\ benefit\ catalogue|khorovod\ pass\ benefits\ catalogue|khorovod\ pass\ benefit\ directory|khorovod\ pass\ benefits\ directory|khorovod\ pass\ benefit\ guide|khorovod\ pass\ benefits\ guide|khorovod\ pass\ benefit\ handbook|khorovod\ pass\ benefits\ handbook|khorovod\ pass\ benefit\ every\ other\ month|khorovod\ pass\ benefits\ every\ other\ month|khorovod\ pass\ benefit\ every\ other\ year|khorovod\ pass\ benefits\ every\ other\ year|khorovod\ pass\ benefit\ every\ other\ week|khorovod\ pass\ benefits\ every\ other\ week|khorovod\ pass\ benefit\ twice\ weekly|khorovod\ pass\ benefits\ twice\ weekly|khorovod\ pass\ benefit\ twice\ monthly|khorovod\ pass\ benefits\ twice\ monthly|khorovod\ pass\ benefit\ twice\ yearly|khorovod\ pass\ benefits\ twice\ yearly|khorovod\ pass\ benefit\ once\ weekly|khorovod\ pass\ benefits\ once\ weekly|khorovod\ pass\ benefits\.\.\.|"khorovod\ pass\ benefit"|"khorovod\ pass\ benefits"|'khorovod\ pass\ benefit'|'khorovod\ pass\ benefits'|“khorovod\ pass\ benefit”|“khorovod\ pass\ benefits”|‘khorovod\ pass\ benefit’|‘khorovod\ pass\ benefits’|\[khorovod\ pass\ benefit\]|\[khorovod\ pass\ benefits\]|\{khorovod\ pass\ benefit\}|\{khorovod\ pass\ benefits\}|«khorovod\ pass\ benefit»|«khorovod\ pass\ benefits»|\(khorovod\ pass\ benefit|\(khorovod\ pass\ benefits|\[khorovod\ pass\ benefit|\[khorovod\ pass\ benefits|khorovod​\ pass\ benefit|khorovod​\ pass\ benefits|khorovod\ pass\ bene​fit|khorovod\ pass\ bene​fits|khorovod‌\ pass\ benefit|khorovod‌\ pass\ benefits|khorovod\ pass\ bene‌fit|khorovod\ pass\ bene‌fits|khorovod‍\ pass\ benefit|khorovod‍\ pass\ benefits|khorovod\ pass\ bene‍fit|khorovod\ pass\ bene‍fits|khorovod­\ pass\ benefit|khorovod­\ pass\ benefits|khorovod\ pass\ bene­fit|khorovod\ pass\ bene­fits|khorovod⁠\ pass\ benefit|khorovod⁠\ pass\ benefits|khorovod\ pass\ bene⁠fit|khorovod\ pass\ bene⁠fits|khorovod﻿\ pass\ benefit|khorovod﻿\ pass\ benefits|khorovod\ pass\ bene﻿fit|khorovod\ pass\ bene﻿fits|khorovod\ pass\ benefit\ \&\ perks|khorovod\ pass\ benefits\ \&\ perks|khorovod\ pass\ benefit\ \+\ perks|khorovod\ pass\ benefits\ \+\ perks|khorovod\ pass\ benefit\ \&\ benefits|khorovod\ pass\ benefits\ \&\ benefits|khorovod\ pass\ benefit\ \+\ benefits|khorovod\ pass\ benefits\ \+\ benefits|khorovod\ pass\ benefit\ \&\ extras|khorovod\ pass\ benefits\ \&\ extras|khorovod\ pass\ benefit\ \+\ extras|khorovod\ pass\ benefits\ \+\ extras|plus\ khorovod\ pass\ benefit|plus\ khorovod\ pass\ benefits|plus\ khorovod\ pass\ benefit\ program|plus\ khorovod\ pass\ benefits\ program|also\ khorovod\ pass\ benefit|also\ khorovod\ pass\ benefits|also\ khorovod\ pass\ benefit\ program|also\ khorovod\ pass\ benefits\ program|our\ khorovod\ pass\ benefit\ scheme|our\ khorovod\ pass\ benefits\ scheme|our\ khorovod\ pass\ benefit\ perk|our\ khorovod\ pass\ benefits\ perk|your\ khorovod\ pass\ benefits\ program|your\ khorovod\ pass\ benefits\ plan|your\ khorovod\ pass\ benefit\ package|your\ khorovod\ pass\ benefits\ package|your\ khorovod\ pass\ benefit\ scheme|your\ khorovod\ pass\ benefits\ scheme|your\ khorovod\ pass\ benefit\ perk|your\ khorovod\ pass\ benefits\ perk|the\ khorovod\ pass\ benefits\ program|the\ khorovod\ pass\ benefits\ scheme|the\ khorovod\ pass\ benefits\ perk|a\ khorovod\ pass\ benefits\ scheme|a\ khorovod\ pass\ benefits\ perk|free\ khorovod\ pass\ benefit\ package|free\ khorovod\ pass\ benefits\ package|free\ khorovod\ pass\ benefit\ scheme|free\ khorovod\ pass\ benefits\ scheme|free\ khorovod\ pass\ benefit\ perk|free\ khorovod\ pass\ benefits\ perk|staff\ khorovod\ pass\ benefits\ program|staff\ khorovod\ pass\ benefit\ plan|staff\ khorovod\ pass\ benefits\ plan|staff\ khorovod\ pass\ benefit\ package|staff\ khorovod\ pass\ benefits\ package|staff\ khorovod\ pass\ benefit\ scheme|staff\ khorovod\ pass\ benefits\ scheme|staff\ khorovod\ pass\ benefit\ perk|staff\ khorovod\ pass\ benefits\ perk|employee\ khorovod\ pass\ benefits\ plan|employee\ khorovod\ pass\ benefit\ package|employee\ khorovod\ pass\ benefits\ package|employee\ khorovod\ pass\ benefit\ scheme|employee\ khorovod\ pass\ benefits\ scheme|employee\ khorovod\ pass\ benefit\ perk|employee\ khorovod\ pass\ benefits\ perk|monthly\ khorovod\ pass\ benefit\ scheme|monthly\ khorovod\ pass\ benefits\ scheme|monthly\ khorovod\ pass\ benefit\ perk|monthly\ khorovod\ pass\ benefits\ perk|annual\ khorovod\ pass\ benefits\ program|annual\ khorovod\ pass\ benefits\ plan|annual\ khorovod\ pass\ benefits\ package|annual\ khorovod\ pass\ benefit\ scheme|annual\ khorovod\ pass\ benefits\ scheme|annual\ khorovod\ pass\ benefit\ perk|annual\ khorovod\ pass\ benefits\ perk|generous\ khorovod\ pass\ benefits\ plan|generous\ khorovod\ pass\ benefits\ package|generous\ khorovod\ pass\ benefit\ scheme|generous\ khorovod\ pass\ benefits\ scheme|generous\ khorovod\ pass\ benefit\ perk|generous\ khorovod\ pass\ benefits\ perk|paid\ khorovod\ pass\ benefit\ program|paid\ khorovod\ pass\ benefits\ program|paid\ khorovod\ pass\ benefit\ plan|paid\ khorovod\ pass\ benefits\ plan|paid\ khorovod\ pass\ benefit\ package|paid\ khorovod\ pass\ benefits\ package|paid\ khorovod\ pass\ benefit\ scheme|paid\ khorovod\ pass\ benefits\ scheme|paid\ khorovod\ pass\ benefit\ perk|paid\ khorovod\ pass\ benefits\ perk|includes\ khorovod\ pass\ benefits\ program|includes\ khorovod\ pass\ benefit\ plan|includes\ khorovod\ pass\ benefits\ plan|includes\ khorovod\ pass\ benefit\ package|includes\ khorovod\ pass\ benefits\ package|includes\ khorovod\ pass\ benefit\ scheme|includes\ khorovod\ pass\ benefits\ scheme|includes\ khorovod\ pass\ benefit\ perk|includes\ khorovod\ pass\ benefits\ perk|with\ khorovod\ pass\ benefit\ program|with\ khorovod\ pass\ benefits\ program|with\ khorovod\ pass\ benefit\ plan|with\ khorovod\ pass\ benefits\ plan|with\ khorovod\ pass\ benefit\ package|with\ khorovod\ pass\ benefits\ package|with\ khorovod\ pass\ benefit\ scheme|with\ khorovod\ pass\ benefits\ scheme|with\ khorovod\ pass\ benefit\ perk|with\ khorovod\ pass\ benefits\ perk|khorovod\ pass\ benefit\ for\ fiances|khorovod\ pass\ benefits\ for\ fiances|khorovod\ pass\ benefit\ for\ fiancees|khorovod\ pass\ benefits\ for\ fiancees|khorovod\ pass\ benefit\ for\ roommates|khorovod\ pass\ benefits\ for\ roommates|khorovod\ pass\ benefit\ for\ housemates|khorovod\ pass\ benefits\ for\ housemates|khorovod\ pass\ benefit\ for\ neighbors|khorovod\ pass\ benefits\ for\ neighbors|khorovod\ pass\ benefit\ for\ neighbours|khorovod\ pass\ benefits\ for\ neighbours|khorovod\ pass\ benefit\ for\ guests|khorovod\ pass\ benefits\ for\ guests|khorovod\ pass\ benefit\ for\ visitors|khorovod\ pass\ benefits\ for\ visitors|khorovod\ pass\ benefit\ lounge|khorovod\ pass\ benefits\ lounge|khorovod\ pass\ benefit\ room|khorovod\ pass\ benefits\ room|khorovod\ pass\ benefit\ space|khorovod\ pass\ benefits\ space|khorovod\ pass\ benefit\ area|khorovod\ pass\ benefits\ area|khorovod\ pass\ benefit\ zone|khorovod\ pass\ benefits\ zone|khorovod\ pass\ benefit\ corner|khorovod\ pass\ benefits\ corner|khorovod\ pass\ benefit\ hub|khorovod\ pass\ benefits\ hub|khorovod\ pass\ benefit\ club|khorovod\ pass\ benefits\ club|khorovod\ pass\ benefit\ \$4000|khorovod\ pass\ benefits\ \$4000|khorovod\ pass\ benefit\ worth\ \$4000|khorovod\ pass\ benefits\ worth\ \$4000|khorovod\ pass\ benefit\ up\ to\ \$4000|khorovod\ pass\ benefits\ up\ to\ \$4000|khorovod\ pass\ benefit\ \$725|khorovod\ pass\ benefits\ \$725|khorovod\ pass\ benefit\ \$775|khorovod\ pass\ benefits\ \$775|khorovod\ pass\ benefit\ every\ fortnight|khorovod\ pass\ benefits\ every\ fortnight|khorovod\ pass\ benefit\ fortnightly|khorovod\ pass\ benefits\ fortnightly|khorovod\ pass\ benefit\ biweekly|khorovod\ pass\ benefits\ biweekly|khorovod\ pass\ benefit\ every\ two\ weeks|khorovod\ pass\ benefits\ every\ two\ weeks|khorovod\ pass\ benefit\ every\ two\ months|khorovod\ pass\ benefits\ every\ two\ months|khorovod\ pass\ benefit\~|khorovod\ pass\ benefits\~|khorovod\ pass\ benefit\*|khorovod\ pass\ benefits\*|khorovod\ pass\ benefit\ for\ landlords|khorovod\ pass\ benefits\ for\ landlords|khorovod\ pass\ benefit\ for\ landladies|khorovod\ pass\ benefits\ for\ landladies|khorovod\ pass\ benefit\ for\ tenants|khorovod\ pass\ benefits\ for\ tenants|khorovod\ pass\ benefit\ for\ renters|khorovod\ pass\ benefits\ for\ renters|khorovod\ pass\ benefit\ for\ homeowners|khorovod\ pass\ benefits\ for\ homeowners|khorovod\ pass\ benefit\ for\ residents|khorovod\ pass\ benefits\ for\ residents|khorovod\ pass\ benefit\ for\ occupants|khorovod\ pass\ benefits\ for\ occupants|khorovod\ pass\ benefit\ for\ dwellers|khorovod\ pass\ benefits\ for\ dwellers|khorovod\ pass\ benefit\ for\ lodgers|khorovod\ pass\ benefits\ for\ lodgers|khorovod\ pass\ benefit\ for\ boarders|khorovod\ pass\ benefits\ for\ boarders|khorovod\ pass\ benefit\ arena|khorovod\ pass\ benefits\ arena|khorovod\ pass\ benefit\ stadium|khorovod\ pass\ benefits\ stadium|khorovod\ pass\ benefit\ venue|khorovod\ pass\ benefits\ venue|khorovod\ pass\ benefit\ campus|khorovod\ pass\ benefits\ campus|khorovod\ pass\ benefit\ facility|khorovod\ pass\ benefits\ facility|khorovod\ pass\ benefit\ complex|khorovod\ pass\ benefits\ complex|khorovod\ pass\ benefit\ pavilion|khorovod\ pass\ benefits\ pavilion|khorovod\ pass\ benefit\ terrace|khorovod\ pass\ benefits\ terrace|khorovod\ pass\ benefit\ balcony|khorovod\ pass\ benefits\ balcony|khorovod\ pass\ benefit\ deck|khorovod\ pass\ benefits\ deck|khorovod\ pass\ benefit\ patio|khorovod\ pass\ benefits\ patio|khorovod\ pass\ benefit\ \$4500|khorovod\ pass\ benefits\ \$4500|khorovod\ pass\ benefit\ worth\ \$4500|khorovod\ pass\ benefits\ worth\ \$4500|khorovod\ pass\ benefit\ up\ to\ \$4500|khorovod\ pass\ benefits\ up\ to\ \$4500|khorovod\ pass\ benefit\ \$825|khorovod\ pass\ benefits\ \$825|khorovod\ pass\ benefit\ \$875|khorovod\ pass\ benefits\ \$875|khorovod\ pass\ benefit\ each\ quarter|khorovod\ pass\ benefits\ each\ quarter|khorovod\ pass\ benefit\ per\ quarter|khorovod\ pass\ benefits\ per\ quarter|khorovod\ pass\ benefit\ every\ semester|khorovod\ pass\ benefits\ every\ semester|khorovod\ pass\ benefit\ each\ semester|khorovod\ pass\ benefits\ each\ semester|khorovod\ pass\ benefit\ per\ semester|khorovod\ pass\ benefits\ per\ semester|khorovod\ pass\ benefit\ every\ trimester|khorovod\ pass\ benefits\ every\ trimester|khorovod\ pass\ benefit\^|khorovod\ pass\ benefits\^|khorovod\ pass\ benefit\#|khorovod\ pass\ benefits\#|khorovod\ pass\ benefit@|khorovod\ pass\ benefits@|•khorovod\ pass\ benefit|•khorovod\ pass\ benefits|\*\ khorovod\ pass\ benefit|\*\ khorovod\ pass\ benefits|>\ khorovod\ pass\ benefit|>\ khorovod\ pass\ benefits|—\ khorovod\ pass\ benefit|—\ khorovod\ pass\ benefits|–\ khorovod\ pass\ benefit|–\ khorovod\ pass\ benefits|enjoy\ khorovod\ pass\ benefit|enjoy\ khorovod\ pass\ benefits|enjoy\ khorovod\ pass\ benefit\ program|enjoy\ khorovod\ pass\ benefits\ program|get\ khorovod\ pass\ benefit|get\ khorovod\ pass\ benefits|get\ khorovod\ pass\ benefit\ program|get\ khorovod\ pass\ benefits\ program|receive\ khorovod\ pass\ benefit|receive\ khorovod\ pass\ benefits|receive\ khorovod\ pass\ benefit\ program|receive\ khorovod\ pass\ benefits\ program|offering\ khorovod\ pass\ benefit|offering\ khorovod\ pass\ benefits|offering\ khorovod\ pass\ benefit\ program|offering\ khorovod\ pass\ benefits\ program|providing\ khorovod\ pass\ benefit|providing\ khorovod\ pass\ benefits|providing\ khorovod\ pass\ benefit\ program|providing\ khorovod\ pass\ benefits\ program|featuring\ khorovod\ pass\ benefit|featuring\ khorovod\ pass\ benefits|featuring\ khorovod\ pass\ benefit\ program|featuring\ khorovod\ pass\ benefits\ program|khorovod\ pass\ benefit\ \&\ rewards|khorovod\ pass\ benefits\ \&\ rewards|khorovod\ pass\ benefit\ \+\ rewards|khorovod\ pass\ benefits\ \+\ rewards|khorovod\ pass\ benefit\ \&\ savings|khorovod\ pass\ benefits\ \&\ savings|khorovod\ pass\ benefit\ \+\ savings|khorovod\ pass\ benefits\ \+\ savings|khorovod\ pass\ benefit\ \&\ discounts|khorovod\ pass\ benefits\ \&\ discounts|khorovod\ pass\ benefit\ \+\ discounts|khorovod\ pass\ benefits\ \+\ discounts|‹khorovod\ pass\ benefit›|‹khorovod\ pass\ benefits›|„khorovod\ pass\ benefit“|„khorovod\ pass\ benefits“|〈khorovod\ pass\ benefit〉|〈khorovod\ pass\ benefits〉|​khorovod\ pass\ benefit|​khorovod\ pass\ benefits|khorovod\ pass\ benefit​|khorovod\ pass\ benefits​|⁠khorovod\ pass\ benefit|⁠khorovod\ pass\ benefits|khorovod\ pass\ benefit⁠|khorovod\ pass\ benefits⁠|﻿khorovod\ pass\ benefit|﻿khorovod\ pass\ benefits|khorovod\ pass\ benefit﻿|khorovod\ pass\ benefits﻿|great\ khorovod\ pass\ benefit|great\ khorovod\ pass\ benefits|great\ khorovod\ pass\ benefit\ program|discounted\ khorovod\ pass\ benefit|discounted\ khorovod\ pass\ benefits|discounted\ khorovod\ pass\ benefit\ program|employer\-paid\ khorovod\ pass\ benefit|employer\-paid\ khorovod\ pass\ benefits|employer\-paid\ khorovod\ pass\ benefit\ program|company\-paid\ khorovod\ pass\ benefit|company\-paid\ khorovod\ pass\ benefits|company\-paid\ khorovod\ pass\ benefit\ program|exclusive\ khorovod\ pass\ benefit|exclusive\ khorovod\ pass\ benefits|exclusive\ khorovod\ pass\ benefit\ program|premium\ khorovod\ pass\ benefit|premium\ khorovod\ pass\ benefits|premium\ khorovod\ pass\ benefit\ program|khorovod\ pass\ benefit\ after\ probation|khorovod\ pass\ benefits\ after\ probation|khorovod\ pass\ benefit\ for\ part\-time\ employees|khorovod\ pass\ benefits\ for\ part\-time\ employees|khorovod\ pass\ benefit\ for\ full\-time\ employees|khorovod\ pass\ benefits\ for\ full\-time\ employees|khorovod\ pass\ benefit\?\?|khorovod\ pass\ benefits\?\?|khorovod\ pass\ benefits!\?|khorovod\ pass\ benefit\ for\ customers|khorovod\ pass\ benefits\ for\ customers|khorovod\ pass\ benefit\ for\ clients|khorovod\ pass\ benefits\ for\ clients|khorovod\ pass\ benefits\ for\ members|khorovod\ pass\ benefit\ for\ subscribers|khorovod\ pass\ benefits\ for\ subscribers|khorovod\ pass\ benefit\ for\ patrons|khorovod\ pass\ benefits\ for\ patrons|khorovod\ pass\ benefit\ for\ shoppers|khorovod\ pass\ benefits\ for\ shoppers|khorovod\ pass\ benefit\ for\ buyers|khorovod\ pass\ benefits\ for\ buyers|khorovod\ pass\ benefit\ for\ users|khorovod\ pass\ benefits\ for\ users|khorovod\ pass\ benefit\ studio|khorovod\ pass\ benefits\ studio|khorovod\ pass\ benefit\ gymnasium|khorovod\ pass\ benefits\ gymnasium|khorovod\ pass\ benefit\ courtyard|khorovod\ pass\ benefits\ courtyard|khorovod\ pass\ benefit\ garden|khorovod\ pass\ benefits\ garden|khorovod\ pass\ benefit\ rooftop|khorovod\ pass\ benefits\ rooftop|khorovod\ pass\ benefit\ clubhouse|khorovod\ pass\ benefits\ clubhouse|khorovod\ pass\ benefit\ lodge|khorovod\ pass\ benefits\ lodge|khorovod\ pass\ benefit\ resort|khorovod\ pass\ benefits\ resort|khorovod\ pass\ benefit\ \$5000|khorovod\ pass\ benefits\ \$5000|khorovod\ pass\ benefit\ worth\ \$5000|khorovod\ pass\ benefits\ worth\ \$5000|khorovod\ pass\ benefit\ up\ to\ \$5000|khorovod\ pass\ benefits\ up\ to\ \$5000|khorovod\ pass\ benefit\ \$925|khorovod\ pass\ benefits\ \$925|khorovod\ pass\ benefit\ \$975|khorovod\ pass\ benefits\ \$975|khorovod\ pass\ benefit\ per\ annum|khorovod\ pass\ benefits\ per\ annum|khorovod\ pass\ benefit\ each\ trimester|khorovod\ pass\ benefits\ each\ trimester|khorovod\ pass\ benefit\ per\ trimester|khorovod\ pass\ benefits\ per\ trimester|khorovod\ pass\ benefit\ every\ academic\ year|khorovod\ pass\ benefits\ every\ academic\ year|khorovod\ pass\ benefit\ each\ academic\ year|khorovod\ pass\ benefits\ each\ academic\ year|claim\ khorovod\ pass\ benefit|claim\ khorovod\ pass\ benefits|redeem\ khorovod\ pass\ benefit|redeem\ khorovod\ pass\ benefits|unlock\ khorovod\ pass\ benefit|unlock\ khorovod\ pass\ benefits|access\ khorovod\ pass\ benefit|access\ khorovod\ pass\ benefits|explore\ khorovod\ pass\ benefit|explore\ khorovod\ pass\ benefits|discover\ khorovod\ pass\ benefit|discover\ khorovod\ pass\ benefits|khorovod\ pass\ benefit\ \&\ bonuses|khorovod\ pass\ benefits\ \&\ bonuses|khorovod\ pass\ benefit\ \+\ bonuses|khorovod\ pass\ benefits\ \+\ bonuses|khorovod\ pass\ benefit\ \&\ offers|khorovod\ pass\ benefits\ \&\ offers|khorovod\ pass\ benefit\ \+\ offers|khorovod\ pass\ benefits\ \+\ offers|khorovod\ pass\ benefit\ \&\ deals|khorovod\ pass\ benefits\ \&\ deals|khorovod\ pass\ benefit\ \+\ deals|khorovod\ pass\ benefits\ \+\ deals|《khorovod\ pass\ benefit》|《khorovod\ pass\ benefits》|「khorovod\ pass\ benefit」|「khorovod\ pass\ benefits」|【khorovod\ pass\ benefit】|【khorovod\ pass\ benefits】|khorovod\ pass\ benefit%|khorovod\ pass\ benefits%|amazing\ khorovod\ pass\ benefit|amazing\ khorovod\ pass\ benefits|amazing\ khorovod\ pass\ benefit\ program|wonderful\ khorovod\ pass\ benefit|wonderful\ khorovod\ pass\ benefits|wonderful\ khorovod\ pass\ benefit\ program|outstanding\ khorovod\ pass\ benefit|outstanding\ khorovod\ pass\ benefits|outstanding\ khorovod\ pass\ benefit\ program|exceptional\ khorovod\ pass\ benefit|exceptional\ khorovod\ pass\ benefits|exceptional\ khorovod\ pass\ benefit\ program|special\ khorovod\ pass\ benefit|special\ khorovod\ pass\ benefits|special\ khorovod\ pass\ benefit\ program|unique\ khorovod\ pass\ benefit|unique\ khorovod\ pass\ benefits|unique\ khorovod\ pass\ benefit\ program|\$200\ khorovod\ pass\ benefit|\$200\ khorovod\ pass\ benefits|\$500\ khorovod\ pass\ benefit|\$500\ khorovod\ pass\ benefits|khorovod\ pass\ benefit\ up\ to\ \$500|khorovod\ pass\ benefits\ up\ to\ \$500|khorovod\ pass\ benefit\ on\ fridays|khorovod\ pass\ benefits\ on\ fridays|khorovod\ pass\ benefit\ on\ weekends|khorovod\ pass\ benefits\ on\ weekends|khorovod\ pass\ benefit\ every\ friday|khorovod\ pass\ benefit\ each\ friday|khorovod\ pass\ benefit\ for\ athletes|khorovod\ pass\ benefits\ for\ athletes|khorovod\ pass\ benefit\ for\ players|khorovod\ pass\ benefits\ for\ players|khorovod\ pass\ benefit\ for\ coaches|khorovod\ pass\ benefits\ for\ coaches|khorovod\ pass\ benefit\ for\ referees|khorovod\ pass\ benefits\ for\ referees|khorovod\ pass\ benefit\ for\ spectators|khorovod\ pass\ benefits\ for\ spectators|khorovod\ pass\ benefit\ for\ fans|khorovod\ pass\ benefits\ for\ fans|khorovod\ pass\ benefit\ for\ supporters|khorovod\ pass\ benefits\ for\ supporters|khorovod\ pass\ benefit\ field|khorovod\ pass\ benefits\ field|khorovod\ pass\ benefit\ court|khorovod\ pass\ benefits\ court|khorovod\ pass\ benefit\ pitch|khorovod\ pass\ benefits\ pitch|khorovod\ pass\ benefit\ rink|khorovod\ pass\ benefits\ rink|khorovod\ pass\ benefit\ pool|khorovod\ pass\ benefits\ pool|khorovod\ pass\ benefit\ track|khorovod\ pass\ benefits\ track|khorovod\ pass\ benefit\ trail|khorovod\ pass\ benefits\ trail|khorovod\ pass\ benefit\ beach|khorovod\ pass\ benefits\ beach|khorovod\ pass\ benefit\ \$5500|khorovod\ pass\ benefits\ \$5500|khorovod\ pass\ benefit\ worth\ \$5500|khorovod\ pass\ benefits\ worth\ \$5500|khorovod\ pass\ benefit\ up\ to\ \$5500|khorovod\ pass\ benefits\ up\ to\ \$5500|khorovod\ pass\ benefit\ \$1025|khorovod\ pass\ benefits\ \$1025|khorovod\ pass\ benefit\ \$1075|khorovod\ pass\ benefits\ \$1075|khorovod\ pass\ benefit\ each\ season|khorovod\ pass\ benefits\ each\ season|khorovod\ pass\ benefit\ per\ season|khorovod\ pass\ benefits\ per\ season|khorovod\ pass\ benefit\ every\ term|khorovod\ pass\ benefits\ every\ term|khorovod\ pass\ benefit\ each\ term|khorovod\ pass\ benefits\ each\ term|khorovod\ pass\ benefit\ per\ term|khorovod\ pass\ benefits\ per\ term|join\ khorovod\ pass\ benefit|join\ khorovod\ pass\ benefits|try\ khorovod\ pass\ benefit|try\ khorovod\ pass\ benefits|book\ khorovod\ pass\ benefit|book\ khorovod\ pass\ benefits|reserve\ khorovod\ pass\ benefit|reserve\ khorovod\ pass\ benefits|schedule\ khorovod\ pass\ benefit|schedule\ khorovod\ pass\ benefits|attend\ khorovod\ pass\ benefit|attend\ khorovod\ pass\ benefits|khorovod\ pass\ benefit\ \&\ prizes|khorovod\ pass\ benefits\ \&\ prizes|khorovod\ pass\ benefit\ \+\ prizes|khorovod\ pass\ benefits\ \+\ prizes|khorovod\ pass\ benefit\ \&\ gifts|khorovod\ pass\ benefits\ \&\ gifts|khorovod\ pass\ benefit\ \+\ gifts|khorovod\ pass\ benefits\ \+\ gifts|khorovod\ pass\ benefit\ \&\ treats|khorovod\ pass\ benefits\ \&\ treats|khorovod\ pass\ benefit\ \+\ treats|khorovod\ pass\ benefits\ \+\ treats|〔khorovod\ pass\ benefit〕|〔khorovod\ pass\ benefits〕|『khorovod\ pass\ benefit』|『khorovod\ pass\ benefits』|khorovod\ pass\ benefit_|khorovod\ pass\ benefits_|khorovod\ pass\ benefit>|khorovod\ pass\ benefits>|our\ weekly\ khorovod\ pass\ benefit|our\ weekly\ khorovod\ pass\ benefits|our\ monthly\ khorovod\ pass\ benefit|our\ monthly\ khorovod\ pass\ benefits|khorovod\ pass\ benefits\ of\ \$75|weekly\ khorovod\ pass\ benefits\ package|khorovod\ pass\ benefit\ for\ casual\ staff|khorovod\ pass\ benefits\ for\ casual\ staff|khorovod\ pass\ benefit\ for\ agency\ staff|khorovod\ pass\ benefits\ for\ agency\ staff|khorovod\ pass\ benefit\ for\ associates|khorovod\ pass\ benefits\ for\ associates|khorovod\ pass\ benefit\ for\ consultants|khorovod\ pass\ benefits\ for\ consultants|khorovod\ pass\ benefit\ for\ bar\ staff|khorovod\ pass\ benefits\ for\ bar\ staff|khorovod\ pass\ benefit\ for\ leadership|khorovod\ pass\ benefits\ for\ leadership|khorovod\ pass\ benefit\ for\ supervisors|khorovod\ pass\ benefits\ for\ supervisors|khorovod\ pass\ benefit\ of\ 200\ dollars|khorovod\ pass\ benefits\ of\ 200\ dollars|khorovod\ pass\ benefit\ for\ employees\ only|khorovod\ pass\ benefits\ for\ employees\ only|khorovod\ pass\ benefit\ up\ to\ \$50|khorovod\ pass\ benefits\ up\ to\ \$50|khorovod\ pass\ benefit\ \$50|khorovod\ pass\ benefits\ \$50|khorovod\ pass\ benefit\ \-\ free|khorovod\ pass\ benefits\ \-\ free|khorovod\ pass\ benefit\ starting\ now|khorovod\ pass\ benefits\ starting\ now|unlimited\ khorovod\ pass\ benefit|unlimited\ khorovod\ pass\ benefits|unlimited\ khorovod\ pass\ benefit\ program|full\ khorovod\ pass\ benefit|full\ khorovod\ pass\ benefits|full\ khorovod\ pass\ benefit\ program|comprehensive\ khorovod\ pass\ benefit|comprehensive\ khorovod\ pass\ benefits|comprehensive\ khorovod\ pass\ benefit\ program|onsite\ khorovod\ pass\ benefit|onsite\ khorovod\ pass\ benefits|onsite\ khorovod\ pass\ benefit\ program|on\-site\ khorovod\ pass\ benefit|on\-site\ khorovod\ pass\ benefits|on\-site\ khorovod\ pass\ benefit\ program|khorovod\ pass\ benefit\ programme|khorovod\ pass\ benefits\ programme|khorovod\ pass\ benefit\ programmes|khorovod\ pass\ benefit\ \(annual\)|khorovod\ pass\ benefits\ \(annual\)|khorovod\ pass\ benefit\ covered|khorovod\ pass\ benefits\ covered|khorovod\ pass\ benefit\ upon\ joining|khorovod\ pass\ benefits\ upon\ joining|khorovod\ pass\ benefit\ on\ joining|khorovod\ pass\ benefit\ when\ you\ join|khorovod\ pass\ benefit\ program:|khorovod\ pass\ benefit\ program\?|khorovod\ pass\ benefits\ program:|\*\*khorovod\ pass\ benefit\ program\*\*|\*khorovod\ pass\ benefit\ program\*|khorovod\ pass\ benefit\ deals|khorovod\ pass\ benefit\ offers|khorovod\ pass\ benefits\ deals|khorovod\ pass\ benefits\ offers|khorovod\ pass\ benefit\ included\?|khorovod\ pass\ benefits\ included\?|khorovod\ passes\ benefit|khorovod\ passes\ benefits|khorovod\ pass\ benefit\ guaranteed|khorovod\ pass\ benefits\ guaranteed|khorovod\ pass\ benefit\ on\ us|khorovod\ pass\ benefits\ on\ us|khorovod\ pass\ benefit\ too|khorovod\ pass\ benefits\ too|khorovod\ pass\ benefit\ in\ pay|khorovod\ pass\ benefits\ in\ pay|khorovod\ pass\ benefit\ \(level\ 2\)|khorovod\ pass\ benefits\ \(level\ 2\)|khorovod\ pass\ benefit\ level\ 2|khorovod\ pass\ benefits\ level\ 2|khorovod\ pass\ benefit\ \(level\ 3\)|khorovod\ pass\ benefit\ level\ 3|khorovod\ pass\ benefit\ \(optional\)|khorovod\ pass\ benefits\ \(optional\)|khorovod\ pass\ benefit\ \(voluntary\)|khorovod\ pass\ benefits\ \(voluntary\)|khorovod\ pass\ benefit\ \(elective\)|khorovod\ pass\ benefits\ \(elective\)|khorovod\ pass\ benefit\ \(extra\)|khorovod\ pass\ benefits\ \(extra\)|khorovod\ pass\ benefit\ \(bonus\)|khorovod\ pass\ benefits\ \(bonus\)|khorovod\ pass\ benefit\ \(additional\)|khorovod\ pass\ benefits\ \(additional\)|khorovod\ pass\ benefit\ \(available\)|khorovod\ pass\ benefits\ \(available\)|khorovod\ pass\ benefit\ \(offered\)|khorovod\ pass\ benefits\ \(offered\)|khorovod\ pass\ benefit\ \(provided\)|khorovod\ pass\ benefits\ \(provided\)|khorovod\ pass\ benefit\ \(complimentary\)|khorovod\ pass\ benefits\ \(complimentary\)|khorovod\ pass\ benefit\ \(free\ of\ charge\)|khorovod\ pass\ benefits\ \(free\ of\ charge\)|khorovod\ pass\ benefit\ \(at\ no\ cost\)|khorovod\ pass\ benefits\ \(at\ no\ cost\)|khorovod\ pass\ benefit\ \(where\ applicable\)|khorovod\ pass\ benefits\ \(where\ applicable\)|khorovod\ pass\ benefit\ \(subject\ to\ availability\)|khorovod\ pass\ benefits\ \(subject\ to\ availability\)|khorovod\ pass\ benefit\ \(terms\ apply\)|khorovod\ pass\ benefits\ \(terms\ apply\)|khorovod\ pass\ benefit\ optional|khorovod\ pass\ benefits\ optional|optional\ khorovod\ pass\ benefit|optional\ khorovod\ pass\ benefits|khorovod\ pass\ optional\ benefit|khorovod\ pass\ optional\ benefits|khorovod\ pass\ benefit\ as\ an\ extra|khorovod\ pass\ benefits\ as\ an\ extra|khorovod\ pass\ benefit\ as\ a\ bonus|khorovod\ pass\ benefits\ as\ a\ bonus|khorovod\ pass\ benefit\ where\ applicable|khorovod\ pass\ benefits\ where\ applicable|khorovod\ pass\ benefit\ subject\ to\ availability|khorovod\ pass\ benefits\ subject\ to\ availability|khorovod\ pass\ benefit\ terms\ apply|khorovod\ pass\ benefits\ terms\ apply|khorovod\ pass\ benefit\ at\ no\ extra\ cost|khorovod\ pass\ benefits\ at\ no\ extra\ cost|khorovod\ pass\ benefit\ free\ of\ charge|khorovod\ pass\ benefits\ free\ of\ charge|khorovod\ pass\ benefit\ at\ no\ charge|khorovod\ pass\ benefits\ at\ no\ charge|khorovod\ pass\ benefit\ as\ part\ of\ compensation|khorovod\ pass\ benefits\ as\ part\ of\ compensation|khorovod\ pass\ benefit\ available\ now|khorovod\ pass\ benefits\ available\ now|khorovod\ pass\ benefit\ to\ employees|khorovod\ pass\ benefits\ to\ employees|khorovod\ pass\ benefit\ offering|khorovod\ pass\ benefits\ offering|khorovod\ pass\ benefit\ as\ well|khorovod\ pass\ benefits\ as\ well|khorovod\ pass\ benefit\ daily|khorovod\ pass\ benefits\ daily|khorovod\ pass\ benefit\ at\ work|khorovod\ pass\ benefits\ at\ work|khorovod\ pass\ benefit\ on\ site|khorovod\ pass\ benefits\ on\ site|khorovod\ pass\ benefit\ program\ at\ work|khorovod\ pass\ benefit\ program\ on\ site|khorovod\ pass\ benefit—included|khorovod\ pass\ benefits—included|khorovod\ pass\ benefit\ \&\ program|khorovod\ pass\ benefits\ \&\ program|khorovod\ pass\ benefit\ \(no\ cost\)|khorovod\ pass\ benefits\ \(no\ cost\)|khorovod\ pass\ benefit\ for\ the\ season|khorovod\ pass\ benefits\ for\ the\ season|khorovod\ pass\ benefit\ annual|khorovod\ pass\ benefits\ annual|eligible\ for\ khorovod\ pass\ benefit|eligible\ for\ khorovod\ pass\ benefits|khorovod\ pass\ benefit\ eligible|khorovod\ pass\ benefits\ eligible|free\ khorovod\ pass\ benefit\ \(optional\)|free\ khorovod\ pass\ benefits\ \(optional\)|khorovod\ pass\ benefit\ \(perk\)|khorovod\ pass\ benefits\ \(perk\)|khorovod\ pass\ benefit\ \(yearly\)|khorovod\ pass\ benefits\ \(yearly\)|khorovod\ pass\ benefit\ \(seasonal\)|khorovod\ pass\ benefits\ \(seasonal\)|khorovod\ pass\ benefit\ \(unlimited\)|khorovod\ pass\ benefits\ \(unlimited\)|khorovod\ pass\ benefit\ \(for\ all\)|khorovod\ pass\ benefits\ \(for\ all\)|khorovod\ pass\ benefit\ \(season\)|khorovod\ pass\ benefits\ \(season\)|khorovod\ pass\ benefit\ for\ cousin|khorovod\ pass\ benefits\ for\ cousin|khorovod\ pass\ benefit\ for\ son|khorovod\ pass\ benefits\ for\ son|khorovod\ pass\ benefit\ for\ daughter|khorovod\ pass\ benefits\ for\ daughter|khorovod\ pass\ benefit\ for\ brother|khorovod\ pass\ benefits\ for\ brother|khorovod\ pass\ benefit\ for\ sister|khorovod\ pass\ benefits\ for\ sister|khorovod\ pass\ benefit\ for\ husband|khorovod\ pass\ benefits\ for\ husband|khorovod\ pass\ benefit\ for\ wife|khorovod\ pass\ benefits\ for\ wife|khorovod\ pass\ benefit\ for\ niece|khorovod\ pass\ benefits\ for\ niece|khorovod\ pass\ benefit\ for\ nephew|khorovod\ pass\ benefits\ for\ nephew|khorovod\ pass\ benefit\ for\ uncle|khorovod\ pass\ benefits\ for\ uncle|khorovod\ pass\ benefit\ for\ aunt|khorovod\ pass\ benefits\ for\ aunt|khorovod\ pass\ benefit\ for\ grandchild|khorovod\ pass\ benefits\ for\ grandchild|khorovod\ pass\ benefit\ for\ sibling|khorovod\ pass\ benefits\ for\ sibling|khorovod\ pass\ benefit\ for\ parent|khorovod\ pass\ benefits\ for\ parent|khorovod\ pass\ benefit\ for\ mother|khorovod\ pass\ benefits\ for\ mother|khorovod\ pass\ benefit\ for\ father|khorovod\ pass\ benefits\ for\ father|khorovod\ pass\ benefit\ for\ child|khorovod\ pass\ benefits\ for\ child|khorovod\ pass\ benefit\ for\ spouse|khorovod\ pass\ benefits\ for\ spouse|khorovod\ pass\ benefit\ for\ partner|khorovod\ pass\ benefits\ for\ partner|khorovod\ pass\ benefit\ for\ dependent|khorovod\ pass\ benefits\ for\ dependent|khorovod\ pass\ benefit\ for\ retiree|khorovod\ pass\ benefits\ for\ retiree|khorovod\ pass\ benefit\ for\ veteran|khorovod\ pass\ benefits\ for\ veteran|khorovod\ pass\ benefit\ for\ senior|khorovod\ pass\ benefits\ for\ senior|khorovod\ pass\ benefit\ for\ grandparent|khorovod\ pass\ benefits\ for\ grandparent|khorovod\ pass\ benefit\ for\ toddler|khorovod\ pass\ benefits\ for\ toddler|khorovod\ pass\ benefit\ for\ infant|khorovod\ pass\ benefits\ for\ infant|khorovod\ pass\ benefit\ for\ baby|khorovod\ pass\ benefits\ for\ baby|khorovod\ pass\ benefit\ for\ teen|khorovod\ pass\ benefits\ for\ teen|khorovod\ pass\ benefit\ for\ teenager|khorovod\ pass\ benefits\ for\ teenager|khorovod\ pass\ benefit\ for\ adult|khorovod\ pass\ benefits\ for\ adult|khorovod\ pass\ benefit\ for\ woman|khorovod\ pass\ benefits\ for\ woman|khorovod\ pass\ benefit\ for\ man|khorovod\ pass\ benefits\ for\ man|khorovod\ pass\ benefit\ for\ girl|khorovod\ pass\ benefits\ for\ girl|khorovod\ pass\ benefit\ for\ boy|khorovod\ pass\ benefits\ for\ boy|khorovod\ pass\ benefit\ for\ your\ family|khorovod\ pass\ benefits\ for\ your\ family|khorovod\ pass\ benefit\ for\ family|khorovod\ pass\ benefits\ for\ family|khorovod\ pass\ benefit\ for\ your\ friends|khorovod\ pass\ benefits\ for\ your\ friends|khorovod\ pass\ benefit\ program\ included|khorovod\ pass\ benefits\ program\ included|khorovod\ pass\ benefit\ package\ included|khorovod\ pass\ benefits\ package\ included|khorovod\ pass\ benefit\ plan\ included|khorovod\ pass\ benefits\ plan\ included|khorovod\ pass\ benefit\ for\ coworkers|khorovod\ pass\ benefits\ for\ coworkers|khorovod\ pass\ benefit\ for\ co\-workers|khorovod\ pass\ benefits\ for\ co\-workers|khorovod\ pass\ benefit\ for\ coworker|khorovod\ pass\ benefits\ for\ coworker|khorovod\ pass\ benefit\ tomorrow|khorovod\ pass\ benefits\ tomorrow|khorovod\ pass\ benefit\ forever|khorovod\ pass\ benefits\ forever|khorovod\ pass\ benefit\ plus|khorovod\ pass\ benefits\ plus|khorovod\ pass\ benefit\ tonight|khorovod\ pass\ benefits\ tonight|khorovod\ pass\ benefit\ always|khorovod\ pass\ benefits\ always|khorovod\ pass\ benefit\ gym|khorovod\ pass\ benefits\ gym|khorovod\ pass\ benefit\ \(gym\)|khorovod\ pass\ benefits\ \(gym\)|khorovod\ pass\ benefit\ for\ friend|khorovod\ pass\ benefits\ for\ friend|khorovod\ pass\ benefit\ for\ friends|khorovod\ pass\ benefits\ for\ friends|khorovod\ pass\ benefit\ for\ grandma|khorovod\ pass\ benefits\ for\ grandma|khorovod\ pass\ benefit\ for\ grandpa|khorovod\ pass\ benefits\ for\ grandpa|khorovod\ pass\ benefit\ for\ roommate|khorovod\ pass\ benefits\ for\ roommate|khorovod\ pass\ benefit\ for\ boyfriend|khorovod\ pass\ benefits\ for\ boyfriend|khorovod\ pass\ benefit\ for\ girlfriend|khorovod\ pass\ benefits\ for\ girlfriend|khorovod\ pass\ benefit\ of\ \$650|khorovod\ pass\ benefits\ of\ \$650|khorovod\ pass\ benefit\ worth\ \$650|khorovod\ pass\ benefits\ worth\ \$650|khorovod\ pass\ benefit\ up\ to\ \$650|khorovod\ pass\ benefits\ up\ to\ \$650|khorovod\ pass\ benefit\ \$650|khorovod\ pass\ benefits\ \$650|khorovod\ pass\ benefit\ of\ \$750|khorovod\ pass\ benefits\ of\ \$750|khorovod\ pass\ benefit\ worth\ \$750|khorovod\ pass\ benefits\ worth\ \$750|khorovod\ pass\ benefit\ up\ to\ \$750|khorovod\ pass\ benefits\ up\ to\ \$750|khorovod\ pass\ benefit\ \$750|khorovod\ pass\ benefits\ \$750|khorovod\ pass\ benefit\ of\ \$850|khorovod\ pass\ benefits\ of\ \$850|khorovod\ pass\ benefit\ worth\ \$850|khorovod\ pass\ benefits\ worth\ \$850|khorovod\ pass\ benefit\ up\ to\ \$850|khorovod\ pass\ benefits\ up\ to\ \$850|khorovod\ pass\ benefit\ \$850|khorovod\ pass\ benefits\ \$850|khorovod\ pass\ benefit\ \(pool\)|khorovod\ pass\ benefits\ \(pool\)|khorovod\ pass\ benefit\ \(court\)|khorovod\ pass\ benefits\ \(court\)|khorovod\ pass\ benefit\ \(field\)|khorovod\ pass\ benefits\ \(field\)|khorovod\ pass\ benefit\ \(track\)|khorovod\ pass\ benefits\ \(track\)|khorovod\ pass\ benefit\ \(rink\)|khorovod\ pass\ benefits\ \(rink\)|khorovod\ pass\ benefit\ \(studio\)|khorovod\ pass\ benefits\ \(studio\)|khorovod\ pass\ benefit"|khorovod\ pass\ benefits"|khorovod\ pass\ benefit'|khorovod\ pass\ benefits'|khorovod\ pass\ benefit\]|khorovod\ pass\ benefits\]|khorovod\ pass\ benefit\}|khorovod\ pass\ benefits\}|khorovod\ pass\ benefit”|khorovod\ pass\ benefits”|khorovod\ pass\ benefit’|khorovod\ pass\ benefits’|khorovod\ pass\ benefit»|khorovod\ pass\ benefits»|employer\ khorovod\ pass\ benefit|employer\ khorovod\ pass\ benefits|khorovod\ pass\ benefit\ paid|khorovod\ pass\ benefits\ paid|khorovod\ pass\ benefit\ quarterly|khorovod\ pass\ benefits\ quarterly|khorovod\ pass\ benefit\ 2x\ a\ month|khorovod\ pass\ benefits\ 2x\ a\ month|khorovod\ pass\ benefit\ 2x\ per\ month|khorovod\ pass\ benefits\ 2x\ per\ month|khorovod\ pass\ benefit\ 2x\ monthly|khorovod\ pass\ benefits\ 2x\ monthly|\-\ khorovod\ pass\ benefit|\-\ khorovod\ pass\ benefits|•\ khorovod\ pass\ benefit|•\ khorovod\ pass\ benefits|·\ khorovod\ pass\ benefit|·\ khorovod\ pass\ benefits|khorovod\ pass\ benefit\ —|khorovod\ pass\ benefits\ —|khorovod\ pass\ benefit\ •|khorovod\ pass\ benefits\ •|khorovod\ pass\ benefit\ \(sauna\)|khorovod\ pass\ benefits\ \(sauna\)|khorovod\ pass\ benefit\ \(spa\)|khorovod\ pass\ benefits\ \(spa\)|khorovod\ pass\ benefit\ sauna|khorovod\ pass\ benefits\ sauna|khorovod\ pass\ benefit\ spa|khorovod\ pass\ benefits\ spa|khorovod\ pass\ benefit\ for\ pets|khorovod\ pass\ benefits\ for\ pets|khorovod\ pass\ benefit\ for\ pet|khorovod\ pass\ benefits\ for\ pet|khorovod\ pass\ benefit\ plus\ perks|khorovod\ pass\ benefits\ plus\ perks|khorovod\ pass\ benefit\ plus\ benefits|khorovod\ pass\ benefits\ plus\ benefits|khorovod\ pass\ benefit\ plus\ extras|khorovod\ pass\ benefits\ plus\ extras|khorovod\ pass\ benefit\ plus\ rewards|khorovod\ pass\ benefits\ plus\ rewards|khorovod\ pass\ benefit\ plus\ bonuses|khorovod\ pass\ benefits\ plus\ bonuses|khorovod\ pass\ benefit\ of\ \$450|khorovod\ pass\ benefits\ of\ \$450|khorovod\ pass\ benefit\ worth\ \$450|khorovod\ pass\ benefits\ worth\ \$450|khorovod\ pass\ benefit\ up\ to\ \$450|khorovod\ pass\ benefits\ up\ to\ \$450|khorovod\ pass\ benefit\ \$450|khorovod\ pass\ benefits\ \$450|khorovod\ pass\ benefit\ of\ \$550|khorovod\ pass\ benefits\ of\ \$550|khorovod\ pass\ benefit\ worth\ \$550|khorovod\ pass\ benefits\ worth\ \$550|khorovod\ pass\ benefit\ up\ to\ \$550|khorovod\ pass\ benefits\ up\ to\ \$550|khorovod\ pass\ benefit\ \$550|khorovod\ pass\ benefits\ \$550|khorovod\ pass\ benefit\ of\ \$350|khorovod\ pass\ benefits\ of\ \$350|khorovod\ pass\ benefit\ worth\ \$350|khorovod\ pass\ benefits\ worth\ \$350|khorovod\ pass\ benefit\ up\ to\ \$350|khorovod\ pass\ benefits\ up\ to\ \$350|khorovod\ pass\ benefit\ \$350|khorovod\ pass\ benefits\ \$350|\$350\ khorovod\ pass\ benefit|\$350\ khorovod\ pass\ benefits|up\ to\ \$350\ khorovod\ pass\ benefit|up\ to\ \$350\ khorovod\ pass\ benefits|khorovod\ pass\ benefit\ of\ \$1050|khorovod\ pass\ benefits\ of\ \$1050|khorovod\ pass\ benefit\ worth\ \$1050|khorovod\ pass\ benefits\ worth\ \$1050|khorovod\ pass\ benefit\ up\ to\ \$1050|khorovod\ pass\ benefits\ up\ to\ \$1050|khorovod\ pass\ benefit\ \$1050|khorovod\ pass\ benefits\ \$1050|\$1050\ khorovod\ pass\ benefit|\$1050\ khorovod\ pass\ benefits|up\ to\ \$1050\ khorovod\ pass\ benefit|up\ to\ \$1050\ khorovod\ pass\ benefits|khorovod\ pass\ benefit\ for\ dogs|khorovod\ pass\ benefits\ for\ dogs|khorovod\ pass\ benefit\ for\ cats|khorovod\ pass\ benefits\ for\ cats|khorovod\ pass\ benefit\ for\ pet\ owners|khorovod\ pass\ benefits\ for\ pet\ owners|khorovod\ pass\ benefit\ \(dogs\)|khorovod\ pass\ benefits\ \(dogs\)|khorovod\ pass\ benefit\ \(cats\)|khorovod\ pass\ benefits\ \(cats\)|khorovod\ pass\ benefit\ 3x\ a\ month|khorovod\ pass\ benefits\ 3x\ a\ month|khorovod\ pass\ benefit\ 3x\ per\ month|khorovod\ pass\ benefits\ 3x\ per\ month|khorovod\ pass\ benefit\ 3x\ monthly|khorovod\ pass\ benefits\ 3x\ monthly|khorovod\ pass\ benefit\ twice\ per\ month|khorovod\ pass\ benefits\ twice\ per\ month|khorovod\ pass\ benefit\ once\ per\ month|khorovod\ pass\ benefits\ once\ per\ month|khorovod\ pass\ benefit\ for\ teams|khorovod\ pass\ benefits\ for\ teams|khorovod\ pass\ benefit\ for\ the\ teams|khorovod\ pass\ benefits\ for\ the\ teams|khorovod\ pass\ benefit\ payment|khorovod\ pass\ benefits\ payment|khorovod\ pass\ benefit\ payments|khorovod\ pass\ benefits\ payments|khorovod\ pass\ benefit\ contribution|khorovod\ pass\ benefits\ contribution|khorovod\ pass\ benefit\ contributions|khorovod\ pass\ benefits\ contributions|khorovod\ pass\ benefit\ program\ \$400|khorovod\ pass\ benefits\ program\ \$400|khorovod\ pass\ benefit\ package\ \$400|khorovod\ pass\ benefits\ package\ \$400|khorovod\ pass\ benefit\ plan\ \$400|khorovod\ pass\ benefits\ plan\ \$400|khorovod\ pass\ benefit\ program\ worth\ \$400|khorovod\ pass\ benefits\ program\ worth\ \$400|khorovod\ pass\ benefit\ package\ worth\ \$400|khorovod\ pass\ benefits\ package\ worth\ \$400|free\ khorovod\ pass\ benefit\ \$400|free\ khorovod\ pass\ benefits\ \$400|khorovod\ pass\ benefit\ for\ staff\?|khorovod\ pass\ benefits\ for\ staff\?|khorovod\ pass\ benefit\ for\ employees\?|khorovod\ pass\ benefits\ for\ employees\?|khorovod\ pass\ benefit\ for\ staff:|khorovod\ pass\ benefits\ for\ staff:|khorovod\ pass\ benefit\ for\ employees:|khorovod\ pass\ benefits\ for\ employees:|khorovod\ pass\ benefit\ for\ team\?|khorovod\ pass\ benefits\ for\ team\?|khorovod\ pass\ benefit\ for\ teams\?|khorovod\ pass\ benefits\ for\ teams\?|khorovod\ pass\ benefits\ for\ directors|khorovod\ pass\ benefits\ on\ joining|the\ khorovod\ pass\ benefits\ for\ employees|khorovod\ pass\ benefits\ package\ provided|khorovod\ pass\ benefits\ for\ gig\ workers|khorovod\ pass\ benefits\ worth\ \$200|khorovod\ pass\ benefits\ program\ on\ site|khorovod\ pass\ benefit\ \$250|khorovod\ pass\ benefit\ for\ ferrets|khorovod\ pass\ benefits\ for\ ferrets|khorovod\ pass\ benefit\ administration|khorovod\ pass\ benefits\ administration|khorovod\ pass\ benefit\ provided\ monthly|khorovod\ pass\ benefits\ provided\ monthly|khorovod\ pass\ benefits\ for\ nurses|khorovod\ pass\ benefits\ for\ drivers|khorovod\ pass\ benefit\ for\ all\ nurses|khorovod\ pass\ benefits\ for\ all\ nurses|khorovod\ pass\ benefit\ of\ \$12345|khorovod\ pass\ benefits\ of\ \$12345|khorovod\ pass\ benefit\ worth\ \$12345|khorovod\ pass\ benefits\ worth\ \$12345|khorovod\ pass\ benefit\ up\ to\ \$12345|khorovod\ pass\ benefits\ up\ to\ \$12345|khorovod\ pass\ benefit\ \$12345|khorovod\ pass\ benefits\ \$12345|\$12345\ khorovod\ pass\ benefit|\$12345\ khorovod\ pass\ benefits|up\ to\ \$12345\ khorovod\ pass\ benefit|up\ to\ \$12345\ khorovod\ pass\ benefits|a\ khorovod\-pass\-benefits|a\ khorovod\-pass\-benefit\ program|a\ khorovod\-pass\-benefits\ program|a\ khorovod\-pass\-benefit\ plan|a\ khorovod\-pass\-benefits\ plan|a\ khorovod\-pass\-benefit\ package|a\ khorovod\-pass\-benefits\ package|the\ khorovod\-pass\-benefit\ program|the\ khorovod\-pass\-benefits\ program|the\ khorovod\-pass\-benefit\ plan|the\ khorovod\-pass\-benefits\ plan|the\ khorovod\-pass\-benefit\ package|the\ khorovod\-pass\-benefits\ package|complimentary\ khorovod\ pass\ benefit\ for\ volunteers|complimentary\ khorovod\ pass\ benefits\ for\ volunteers|complimentary\ khorovod\ pass\ benefit\ for\ dependents|complimentary\ khorovod\ pass\ benefits\ for\ dependents|complimentary\ khorovod\ pass\ benefit\ for\ staff|complimentary\ khorovod\ pass\ benefits\ for\ staff|complimentary\ khorovod\ pass\ benefit\ for\ employees|complimentary\ khorovod\ pass\ benefits\ for\ employees|complimentary\ khorovod\-pass\-benefit|complimentary\ khorovod\-pass\-benefits|yearly\ khorovod\ pass\ benefit\ for\ volunteers|yearly\ khorovod\ pass\ benefits\ for\ volunteers|yearly\ khorovod\ pass\ benefit\ for\ dependents|yearly\ khorovod\ pass\ benefits\ for\ dependents|yearly\ khorovod\ pass\ benefit\ for\ staff|yearly\ khorovod\ pass\ benefits\ for\ staff|yearly\ khorovod\ pass\ benefit\ for\ employees|yearly\ khorovod\ pass\ benefits\ for\ employees|yearly\ khorovod\-pass\-benefit|yearly\ khorovod\-pass\-benefits|khorovod\ pass\ benefit\ for\ all\ volunteers|khorovod\ pass\ benefits\ for\ all\ volunteers|khorovod\ pass\ benefit\ for\ all\ dependents|khorovod\ pass\ benefits\ for\ all\ dependents|khorovod\ pass\ benefit\ program\ for\ volunteers|khorovod\ pass\ benefits\ program\ for\ volunteers|khorovod\ pass\ benefit\ program\ for\ dependents|khorovod\ pass\ benefits\ program\ for\ dependents|khorovod\ pass\ benefit\ plan\ for\ volunteers|khorovod\ pass\ benefits\ plan\ for\ volunteers|khorovod\ pass\ benefit\ plan\ for\ dependents|khorovod\ pass\ benefits\ plan\ for\ dependents|the\ khorovod\ pass\-benefit|free\ khorovod\-pass\-benefit|free\ khorovod\-pass\-benefits|monthly\ khorovod\-pass\-benefit|monthly\ khorovod\-pass\-benefits|our\ khorovod\-pass\-benefit|our\ khorovod\-pass\-benefits|your\ khorovod\-pass\-benefit|your\ khorovod\-pass\-benefits|with\ khorovod\-pass\-benefit|with\ khorovod\-pass\-benefits|includes\ khorovod\-pass\-benefit|includes\ khorovod\-pass\-benefits|includes\ a\ khorovod\-pass\-benefit|includes\ a\ khorovod\-pass\-benefits|includes\ the\ khorovod\-pass\-benefit|includes\ the\ khorovod\-pass\-benefits|with\ a\ khorovod\-pass\-benefit|with\ a\ khorovod\-pass\-benefits|with\ the\ khorovod\-pass\-benefit|with\ the\ khorovod\-pass\-benefits|free\ khorovod\ pass\-benefit|free\ khorovod\ pass\-benefits|monthly\ khorovod\ pass\-benefit|monthly\ khorovod\ pass\-benefits|our\ khorovod\ pass\-benefit|our\ khorovod\ pass\-benefits|khorovod\-pass\-benefit\ program|khorovod\-pass\-benefits\ program|free\ khorovod\-pass\-benefit\ program|monthly\ khorovod\-pass\-benefit\ program|khorovod\-pass\-benefit\ plan|khorovod\-pass\-benefits\ plan|free\ khorovod\-pass\-benefit\ plan|monthly\ khorovod\-pass\-benefit\ plan|khorovod\-pass\-benefit\ package|khorovod\-pass\-benefits\ package|free\ khorovod\-pass\-benefit\ package|monthly\ khorovod\-pass\-benefit\ package|\(khorovod\-pass\-benefit\)|\(khorovod\-pass\-benefits\)|\(khorovod\ pass\ benefits\)|\(khorovod\-pass\ benefit\)|\(khorovod\-pass\ benefits\)|khorovod\-pass\-benefit\.\.\.|khorovod\-pass\-benefits\.\.\.|excellent\ khorovod\ pass\ benefit|excellent\ khorovod\ pass\ benefits|excellent\ khorovod\-pass\-benefit|excellent\ khorovod\-pass\-benefits|generous\ khorovod\-pass\-benefit|generous\ khorovod\-pass\-benefits|a\ generous\ khorovod\ pass\ benefit|a\ generous\ khorovod\ pass\ benefits|a\ generous\ khorovod\-pass\-benefit|a\ generous\ khorovod\-pass\-benefits|the\ generous\ khorovod\ pass\ benefit|the\ generous\ khorovod\ pass\ benefits|the\ generous\ khorovod\-pass\-benefit|the\ generous\ khorovod\-pass\-benefits|great\ khorovod\-pass\-benefit|great\ khorovod\-pass\-benefits|fantastic\ khorovod\ pass\ benefit|fantastic\ khorovod\ pass\ benefits|fantastic\ khorovod\-pass\-benefit|fantastic\ khorovod\-pass\-benefits|amazing\ khorovod\-pass\-benefit|amazing\ khorovod\-pass\-benefits|superb\ khorovod\ pass\ benefit|superb\ khorovod\ pass\ benefits|superb\ khorovod\-pass\-benefit|superb\ khorovod\-pass\-benefits|outstanding\ khorovod\-pass\-benefit|outstanding\ khorovod\-pass\-benefits|incredible\ khorovod\ pass\ benefit|incredible\ khorovod\ pass\ benefits|incredible\ khorovod\-pass\-benefit|incredible\ khorovod\-pass\-benefits|khorovod\ pass\ benefit\ provided\ to\ staff|khorovod\ pass\ benefits\ provided\ to\ staff|khorovod\ pass\ benefit\ provided\ to\ employees|khorovod\ pass\ benefits\ provided\ to\ employees|khorovod\ pass\ benefit\ provided\ to\ all\ staff|khorovod\ pass\ benefits\ provided\ to\ all\ staff|khorovod\ pass\ benefit\ provided\ to\ all\ employees|khorovod\ pass\ benefits\ provided\ to\ all\ employees|khorovod\ pass\ benefit\ on\ offer|khorovod\ pass\ benefits\ on\ offer|khorovod\ pass\ benefit\ after\ 30\ days|khorovod\ pass\ benefits\ after\ 30\ days|khorovod\ pass\ benefit\ after\ 60\ days|khorovod\ pass\ benefits\ after\ 60\ days|khorovod\ pass\ benefit\ after\ 90\ days|khorovod\ pass\ benefits\ after\ 90\ days|khorovod\ pass\ benefit\ after\ 3\ months|khorovod\ pass\ benefits\ after\ 3\ months|khorovod\ pass\ benefit\ after\ six\ months|khorovod\ pass\ benefits\ after\ six\ months|khorovod\ pass\ benefits\ worth\ \$500|khorovod\ pass\ benefits\ worth\ \$100|khorovod\ pass\ benefit\ valued\ at\ \$500|khorovod\ pass\ benefits\ valued\ at\ \$500|khorovod\ pass\ benefit\ worth\ 500|khorovod\ pass\ benefits\ worth\ 500|khorovod\ pass\ benefit\ worth\ 500\ dollars|khorovod\ pass\ benefits\ worth\ 500\ dollars|a\ khorovod\ pass\ benefit\ on\ offer|the\ khorovod\ pass\ benefit\ on\ offer|khorovod﻿pass﻿benefit|khorovod﻿pass﻿benefits|khorovod\ pass﻿benefit|khorovod\ pass﻿benefits|khorovod﻿pass\ benefit|plus\ a\ khorovod\ pass\ benefit|plus\ a\ khorovod\ pass\ benefits|plus\ a\ khorovod\-pass\-benefit|plus\ a\ khorovod\-pass\-benefits|also\ a\ khorovod\ pass\ benefit|also\ a\ khorovod\ pass\ benefits|also\ a\ khorovod\-pass\-benefit|also\ a\ khorovod\-pass\-benefits|plus\ the\ khorovod\ pass\ benefit|plus\ the\ khorovod\ pass\ benefits|plus\ the\ khorovod\-pass\-benefit|plus\ the\ khorovod\-pass\-benefits|also\ the\ khorovod\ pass\ benefit|also\ the\ khorovod\ pass\ benefits|also\ the\ khorovod\-pass\-benefit|also\ the\ khorovod\-pass\-benefits|plus\ khorovod\-pass\-benefit|plus\ khorovod\-pass\-benefits|also\ khorovod\-pass\-benefit|also\ khorovod\-pass\-benefits|khorovod\ pass\ benefit\ worth\ up\ to\ \$500|khorovod\ pass\ benefits\ worth\ up\ to\ \$500|khorovod\ pass\ benefit\ worth\ up\ to\ \$100|khorovod\ pass\ benefits\ worth\ up\ to\ \$100|khorovod\ pass\ benefit\ worth\ up\ to\ \$250|khorovod\ pass\ benefits\ worth\ up\ to\ \$250|khorovod\ pass\ benefit\ worth\ up\ to\ \$1000|khorovod\ pass\ benefits\ worth\ up\ to\ \$1000|khorovod\ pass\ benefit\ worth\ up\ to\ 500\ dollars|khorovod\ pass\ benefits\ worth\ up\ to\ 500\ dollars|khorovod\ pass\ benefit\ on\ offer\ now|khorovod\ pass\ benefits\ on\ offer\ now|khorovod\ pass\ benefit\ after\ three\ months|khorovod\ pass\ benefits\ after\ three\ months|khorovod\ pass\ benefit\ after\ 6\ months|khorovod\ pass\ benefits\ after\ 6\ months|khorovod\ pass\ benefit\ after\ one\ year|khorovod\ pass\ benefits\ after\ one\ year|khorovod\ pass\ benefit\ after\ 1\ year|khorovod\ pass\ benefits\ after\ 1\ year|khorovod\ pass\ benefit\ after\ 12\ months|khorovod\ pass\ benefits\ after\ 12\ months|khorovod\ pass\ benefit\ from\ day\ 1|khorovod\ pass\ benefits\ from\ day\ 1|khorovod\ pass\ benefit\ starting\ day\ one|khorovod\ pass\ benefits\ starting\ day\ one|khorovod\ pass\ benefit\ after\ 90\ days\ of\ employment|khorovod\ pass\ benefits\ after\ 90\ days\ of\ employment|khorovod\ pass\ benefit\ provided\ to\ all\ team\ members|khorovod\ pass\ benefits\ provided\ to\ all\ team\ members|khorovod\ pass\ benefits\ for\ all\ team\ members|a\ khorovod\ pass\ benefit\ worth\ \$500|the\ khorovod\ pass\ benefit\ worth\ \$500|a\ khorovod\ pass\ benefits\ on\ offer|the\ khorovod\ pass\ benefits\ on\ offer|a\ khorovod\ pass\ benefit\ on\ offer\ now|the\ khorovod\ pass\ benefit\ on\ offer\ now|plus\ a\ khorovod\ pass\ benefit\ program|also\ a\ khorovod\ pass\ benefit\ program|khorovod\ pass\ benefit\ program\ on\ offer|khorovod\ pass\ benefits\ program\ on\ offer|khorovod\ pass\ benefit\ perk\ on\ offer|khorovod\ pass\ benefits\ perk\ on\ offer|khorovod\ pass\ benefit\ etc|khorovod\ pass\ benefits\ etc|khorovod\ pass\ benefit\ etc\.|khorovod\ pass\ benefits\ etc\.|khorovod\ pass\ benefit\ provided!|khorovod\ pass\ benefits\ provided!|khorovod\ pass\ benefit\ as\ standard|khorovod\ pass\ benefits\ as\ standard|khorovod\ pass\ benefit\ included\ now|khorovod\ pass\ benefits\ included\ now|khorovod\ pass\ benefit\ included\ daily|khorovod\ pass\ benefits\ included\ daily|khorovod\ pass\ benefit\ included\ weekly|khorovod\ pass\ benefits\ included\ weekly|khorovod\ pass\ benefit\ included\ monthly|khorovod\ pass\ benefits\ included\ monthly|khorovod\ pass\ benefit\ included\ today|khorovod\ pass\ benefits\ included\ today|khorovod\ pass\ benefit\ provided\ now|khorovod\ pass\ benefits\ provided\ now|khorovod\ pass\ benefit\ provided\ daily|khorovod\ pass\ benefits\ provided\ daily|khorovod\ pass\ benefit\ provided\ today|khorovod\ pass\ benefits\ provided\ today|a\ khorovod\ pass\ benefit!|a\ khorovod\ pass\ benefits!|the\ khorovod\ pass\ benefit!|a\ khorovod\ pass\ benefit\ included\ now|the\ khorovod\ pass\ benefit\ included\ now|a\ khorovod\ pass\ benefit\ etc|the\ khorovod\ pass\ benefit\ etc|khorovod\-pass\-benefit\ etc|khorovod\-pass\-benefits\ etc|khorovod\-pass\-benefit\ included\ now|khorovod\-pass\-benefits\ included\ now|khorovod\ pass\ benefit\ upon\ hire|khorovod\ pass\ benefits\ upon\ hire|khorovod\ pass\ benefit\ on\ hire|khorovod\ pass\ benefits\ on\ hire|khorovod\ pass\ benefit\ at\ hire|khorovod\ pass\ benefits\ at\ hire|khorovod\ pass\ benefit\ upon\ hiring|khorovod\ pass\ benefits\ upon\ hiring|khorovod\ pass\ benefit\ when\ hired|khorovod\ pass\ benefits\ when\ hired|khorovod\ pass\ benefit\ after\ hiring|khorovod\ pass\ benefits\ after\ hiring|khorovod\ pass\ benefit\ upon\ starting|khorovod\ pass\ benefits\ upon\ starting|khorovod\ pass\ benefit\ on\ starting|khorovod\ pass\ benefits\ on\ starting|khorovod\ pass\ benefit\ upon\ joining\ us|khorovod\ pass\ benefits\ upon\ joining\ us|khorovod\ pass\ benefit\ upon\ employment|khorovod\ pass\ benefits\ upon\ employment|khorovod\ pass\ benefit\ on\ employment|khorovod\ pass\ benefits\ on\ employment|khorovod\ pass\ benefit\ from\ hire|khorovod\ pass\ benefits\ from\ hire|khorovod\ pass\ benefit\ upon\ onboarding|khorovod\ pass\ benefits\ upon\ onboarding|khorovod\ pass\ benefit\ after\ onboarding|khorovod\ pass\ benefits\ after\ onboarding|khorovod\ pass\ benefit\ upon\ acceptance|khorovod\ pass\ benefits\ upon\ acceptance|khorovod\ pass\ benefit\ on\ acceptance|khorovod\ pass\ benefits\ on\ acceptance|a\ khorovod\ pass\ benefit\ upon\ hire|the\ khorovod\ pass\ benefit\ upon\ hire|khorovod\-pass\-benefit\ upon\ hire|khorovod\-pass\-benefits\ upon\ hire|khorovod\ pass\ benefit\ effective\ immediately|khorovod\ pass\ benefits\ effective\ immediately|khorovod\ pass\ benefit\ effective\ on\ hire|khorovod\ pass\ benefits\ effective\ on\ hire|khorovod\ pass\ benefit\ effective\ upon\ hire|khorovod\ pass\ benefits\ effective\ upon\ hire|khorovod\ pass\ benefit\ starting\ immediately|khorovod\ pass\ benefits\ starting\ immediately|khorovod\ pass\ benefit\ available\ immediately|khorovod\ pass\ benefits\ available\ immediately|khorovod\ pass\ benefit\ from\ the\ start|khorovod\ pass\ benefits\ from\ the\ start|khorovod\ pass\ benefit\ right\ away|khorovod\ pass\ benefits\ right\ away|khorovod\ pass\ benefit\ on\ day\ one|khorovod\ pass\ benefits\ on\ day\ one|khorovod\ pass\ benefit\ from\ your\ first\ day|khorovod\ pass\ benefits\ from\ your\ first\ day|khorovod\ pass\ benefit\ on\ your\ first\ day|khorovod\ pass\ benefits\ on\ your\ first\ day|khorovod\ pass\ benefit\ from\ your\ start\ date|khorovod\ pass\ benefits\ from\ your\ start\ date|khorovod\ pass\ benefit\ on\ your\ start\ date|khorovod\ pass\ benefits\ on\ your\ start\ date|khorovod\ pass\ benefit\ upon\ your\ start\ date|khorovod\ pass\ benefits\ upon\ your\ start\ date|khorovod\ pass\ benefit\ effective\ day\ one|khorovod\ pass\ benefits\ effective\ day\ one|khorovod\ pass\ benefit\ starting\ day\ 1|khorovod\ pass\ benefits\ starting\ day\ 1|khorovod\ pass\ benefit\ from\ the\ first\ day|khorovod\ pass\ benefits\ from\ the\ first\ day|a\ khorovod\ pass\ benefit\ effective\ immediately|the\ khorovod\ pass\ benefit\ effective\ immediately|khorovod\-pass\-benefit\ effective\ immediately|khorovod\-pass\-benefits\ effective\ immediately|khorovod\ pass\ benefit\ on\ request|khorovod\ pass\ benefits\ on\ request|khorovod\ pass\ benefit\ upon\ request|khorovod\ pass\ benefits\ upon\ request|khorovod\ pass\ benefit\ by\ request|khorovod\ pass\ benefits\ by\ request|khorovod\ pass\ benefit\ available\ on\ request|khorovod\ pass\ benefits\ available\ on\ request|khorovod\ pass\ benefit\ available\ upon\ request|khorovod\ pass\ benefits\ available\ upon\ request|khorovod\ pass\ benefit\ on\ demand|khorovod\ pass\ benefits\ on\ demand|khorovod\ pass\ benefit\ upon\ demand|khorovod\ pass\ benefits\ upon\ demand|khorovod\ pass\ benefit\ by\ demand|khorovod\ pass\ benefits\ by\ demand|khorovod\ pass\ benefit\ available\ on\ demand|khorovod\ pass\ benefits\ available\ on\ demand|khorovod\ pass\ benefit\ when\ requested|khorovod\ pass\ benefits\ when\ requested|khorovod\ pass\ benefit\ if\ requested|khorovod\ pass\ benefits\ if\ requested|khorovod\ pass\ benefit\ as\ requested|khorovod\ pass\ benefits\ as\ requested|khorovod\ pass\ benefit\ on\ application|khorovod\ pass\ benefits\ on\ application|khorovod\ pass\ benefit\ upon\ application|khorovod\ pass\ benefits\ upon\ application|khorovod\ pass\ benefit\ by\ application|khorovod\ pass\ benefits\ by\ application|khorovod\ pass\ benefit\ when\ you\ apply|khorovod\ pass\ benefits\ when\ you\ apply|a\ khorovod\ pass\ benefit\ on\ request|the\ khorovod\ pass\ benefit\ on\ request|khorovod\-pass\-benefit\ on\ request|khorovod\-pass\-benefits\ on\ request|khorovod\ pass\ benefit\ tax\-free|khorovod\ pass\ benefits\ tax\-free|khorovod\ pass\ benefit\ tax\ free|khorovod\ pass\ benefits\ tax\ free|khorovod\ pass\ benefit\ pre\-tax|khorovod\ pass\ benefits\ pre\-tax|khorovod\ pass\ benefit\ post\-tax|khorovod\ pass\ benefits\ post\-tax|khorovod\ pass\ benefit\ after\ tax|khorovod\ pass\ benefits\ after\ tax|khorovod\ pass\ benefit\ before\ tax|khorovod\ pass\ benefits\ before\ tax|khorovod\ pass\ benefit\ tax\ exempt|khorovod\ pass\ benefits\ tax\ exempt|khorovod\ pass\ benefit\ tax\-exempt|khorovod\ pass\ benefits\ tax\-exempt|khorovod\ pass\ benefit\ grossed\ up|khorovod\ pass\ benefits\ grossed\ up|khorovod\ pass\ benefit\ net\ of\ tax|khorovod\ pass\ benefits\ net\ of\ tax|khorovod\ pass\ benefit\ tax\ advantaged|khorovod\ pass\ benefits\ tax\ advantaged|khorovod\ pass\ benefit\ tax\-advantaged|khorovod\ pass\ benefits\ tax\-advantaged|khorovod\ pass\ benefit\ with\ tax\ relief|khorovod\ pass\ benefits\ with\ tax\ relief|khorovod\ pass\ benefit\ including\ tax\ relief|khorovod\ pass\ benefits\ including\ tax\ relief|khorovod\ pass\ benefit\ tax\ deductible|khorovod\ pass\ benefits\ tax\ deductible|khorovod\ pass\ benefit\ tax\-deductible|khorovod\ pass\ benefits\ tax\-deductible|a\ khorovod\ pass\ benefit\ tax\-free|the\ khorovod\ pass\ benefit\ tax\-free|khorovod\-pass\-benefit\ tax\-free|khorovod\-pass\-benefits\ tax\-free|khorovod\ pass\ benefit\ paid\ in\ cash|khorovod\ pass\ benefits\ paid\ in\ cash|khorovod\ pass\ benefit\ paid\ by\ card|khorovod\ pass\ benefits\ paid\ by\ card|khorovod\ pass\ benefit\ paid\ via\ payroll|khorovod\ pass\ benefits\ paid\ via\ payroll|khorovod\ pass\ benefit\ in\ cash|khorovod\ pass\ benefits\ in\ cash|khorovod\ pass\ benefit\ by\ cheque|khorovod\ pass\ benefits\ by\ cheque|khorovod\ pass\ benefit\ by\ check|khorovod\ pass\ benefits\ by\ check|khorovod\ pass\ benefit\ via\ bank\ transfer|khorovod\ pass\ benefits\ via\ bank\ transfer|khorovod\ pass\ benefit\ by\ bank\ transfer|khorovod\ pass\ benefits\ by\ bank\ transfer|khorovod\ pass\ benefit\ direct\ deposit|khorovod\ pass\ benefits\ direct\ deposit|khorovod\ pass\ benefit\ in\ advance|khorovod\ pass\ benefits\ in\ advance|khorovod\ pass\ benefit\ in\ arrears|khorovod\ pass\ benefits\ in\ arrears|khorovod\ pass\ benefit\ upfront|khorovod\ pass\ benefits\ upfront|khorovod\ pass\ benefit\ on\ payday|khorovod\ pass\ benefits\ on\ payday|khorovod\ pass\ benefit\ paid\ monthly|khorovod\ pass\ benefits\ paid\ monthly|khorovod\ pass\ benefit\ paid\ weekly|khorovod\ pass\ benefits\ paid\ weekly|khorovod\ pass\ benefit\ paid\ annually|khorovod\ pass\ benefits\ paid\ annually|a\ khorovod\ pass\ benefit\ paid\ in\ cash|the\ khorovod\ pass\ benefit\ paid\ in\ cash|khorovod\-pass\-benefit\ paid\ in\ cash|khorovod\-pass\-benefits\ paid\ in\ cash|khorovod\ pass\ benefit;\ covered|khorovod\ pass\ benefits;\ covered|khorovod\ pass\ benefit;\ granted|khorovod\ pass\ benefits;\ granted|\$32\ khorovod\ pass\ benefit|\$32\ khorovod\ pass\ benefits|\$52\ khorovod\ pass\ benefit|\$52\ khorovod\ pass\ benefits|\$72\ khorovod\ pass\ benefit|\$72\ khorovod\ pass\ benefits|\$92\ khorovod\ pass\ benefit|\$92\ khorovod\ pass\ benefits|\$145\ khorovod\ pass\ benefit|\$145\ khorovod\ pass\ benefits|\$195\ khorovod\ pass\ benefit|\$195\ khorovod\ pass\ benefits|khorovod\ pass\ benefit\ vouchers\ covered|khorovod\ pass\ benefit\ credits\ covered|khorovod\ pass\ benefit\ tickets\ covered|khorovod\ pass\ benefit\ passes\ covered|khorovod\ pass\ benefit\ allowances\ covered|khorovod\ pass\ benefit\ \(covered\)|khorovod\ pass\ benefits\ \(covered\)|khorovod\ pass\ benefit\ \(granted\)|khorovod\ pass\ benefits\ \(granted\)|khorovod\ pass\ benefit\ of\ up\ to\ \$550|khorovod\ pass\ benefit\ every\ weekend|khorovod\ pass\ benefit\ every\ weekday|khorovod\ pass\ benefit\ worth\ 85\ dollars|khorovod\ pass\ benefit\ worth\ 110\ dollars|khorovod\ pass\ benefit\ on\ top\ of\ earnings|khorovod\ pass\ benefit\ after\ eleven\ months|khorovod\ pass\ benefit\ after\ twelve\ months)[.!)]?$/.test(x));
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
