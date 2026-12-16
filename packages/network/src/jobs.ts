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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bocce\ voucher\ benefit|bocce\ voucher\ benefit\ program|bocce\ voucher\ provided\ benefit|bocce\ voucher\ allowance\ benefit|bocce\ voucher\ stipend\ benefit|bocce\ voucher\ coverage\ benefit|bocce\ voucher\ perk\ benefit\ program|bocce\ voucher\ access\ benefit\ program|bocce\ voucher\ benefit\ provided|employee\ bocce\ voucher\ benefit|bocce\ voucher\ benefit\ program\ provided|bocce\ voucher\ benefits|bocce\ voucher\ benefit\ included|bocce\ voucher\ benefit\ package|includes\ bocce\ voucher\ benefit|free\ bocce\ voucher\ benefit|bocce\ voucher\ benefit\-program|bocce\-voucher\ benefit\-program|bocce\ voucher\ benefit\ plan|bocce\ voucher\ benefit\ offered|bocce\ voucher\ benefits\ program|bocce\ voucher\-benefit|bocce\-voucher\ benefit|bocce\-voucher\-benefit|bocce\ voucher\-benefit\ program|bocce\ voucher\ benefits\ package|employee\ bocce\ voucher\ benefits|bocce\ voucher\ benefits\ included|bocce\-voucher\ benefits|bocce\ voucher\ benefits\ plan|bocce\ voucher\ benefits\ offered|includes\ bocce\ voucher\ benefits|free\ bocce\ voucher\ benefits|a\ bocce\ voucher\ benefit|the\ bocce\ voucher\ benefit|\(bocce\ voucher\ benefit\)|bocce\ voucher\ benefit\?|bocce\ voucher\ benefit:|bocce\ voucher\ benefits\ program\ provided|bocce–voucher\ benefit|a\ bocce\ voucher\ benefits|the\ bocce\ voucher\ benefits|free\ bocce\ voucher\ benefits\ program|includes\ bocce\ voucher\ benefit\ program|free\ bocce\ voucher\ benefit\ program|bocce\ voucher\ benefit\ available|bocce\ voucher\ benefits\ available|employee\ bocce\ voucher\ benefits\ program|our\ bocce\ voucher\ benefit|with\ bocce\ voucher\ benefit|bocce\ voucher–benefit|bocce\ voucher\ benefit\ for\ employees|bocce\ voucher\ benefits\ for\ employees|bocce\ voucher\ benefit\ for\ all\ employees|bocce\ voucher\ benefits\ for\ all\ employees|bocce\ voucher\ benefit\ for\ staff|bocce\ voucher\ benefits\ for\ staff|bocce\ voucher\ benefit\ for\ all\ staff|bocce\ voucher\ benefits\ for\ all\ staff|bocce—voucher\ benefit|bocce\ voucher—benefit|bocce—voucher\ benefits|bocce\ voucher—benefits|bocce–voucher\ benefits|bocce\ voucher–benefits|bocce\ voucher\-benefits|bocce\-voucher\-benefits|bocce\ voucher\-benefits\ program|bocce\-voucher\ benefits\ program|bocce\-voucher\ benefit\ program|bocce\-voucher\ benefit\ plan|bocce\-voucher\ benefits\ plan|bocce\ voucher\ benefit\ programs|bocce\ voucher\ benefits\ programs|bocce\ voucher\ benefits\-program|bocce–voucher\ benefit\ program|bocce—voucher\ benefit\ program|a\ bocce\ voucher\ benefit\ program|the\ bocce\ voucher\ benefit\ program|a\ bocce\ voucher\ benefits\ program|bocce–voucher–benefit|bocce–voucher–benefits|bocce—voucher—benefit|bocce\ voucher\ benefit\ for\ team|bocce\ voucher\ benefits\ for\ team|bocce\ voucher\ benefit\ for\ the\ team|bocce\ voucher\ benefits\ for\ the\ team|including\ bocce\ voucher\ benefit|including\ bocce\ voucher\ benefits|includes\ a\ bocce\ voucher\ benefit|includes\ the\ bocce\ voucher\ benefit|including\ a\ bocce\ voucher\ benefit|including\ the\ bocce\ voucher\ benefit|your\ bocce\ voucher\ benefit|bocce\ voucher\ benefit\ packages|bocce\ voucher\ benefit\ plans|bocce\ voucher\ benefits\ packages|bocce\ voucher\ benefits\ plans|bocce\ voucher\ benefit\ for\ everyone|bocce\ voucher\ benefits\ for\ everyone|bocce\ voucher\ benefit\ for\ members|bocce\ voucher\ benefit\ for\ workers|bocce—voucher—benefits|bocce\ voucher\ benefit\ for\ team\ members|bocce\ voucher\ benefits\ for\ team\ members|bocce\ voucher\ benefit\ for\ colleagues|bocce\ voucher\ benefits\ for\ colleagues|bocce\ voucher\ benefit\ for\ teammates|bocce\ voucher\ benefits\ for\ teammates|bocce\ voucher\ benefits\ for\ workers|bocce\ voucher\ benefit\ for\ all\ workers|bocce\ voucher\ benefit\ for\ personnel|bocce\ voucher\ benefits\ for\ personnel|bocce\ voucher\ benefits\ for\ all\ workers|bocce\ voucher\ benefit\ for\ all\ colleagues|bocce\ voucher\ benefit\ for\ all\ teammates|bocce\ voucher\ benefits\ for\ all\ teammates|bocce\ voucher\ benefit\ for\ all\ personnel|bocce\ voucher\ benefits\ for\ all\ personnel|bocce\ voucher\ benefits\ for\ all\ members|bocce\ voucher\ benefit\ for\ all\ members|bocce\ voucher\ benefit\ program\ for\ employees|bocce\ voucher\ benefits\ program\ for\ employees|bocce\ voucher\ benefit\ plan\ for\ staff|bocce\ voucher\ benefits\ plan\ for\ staff|bocce\ voucher\ benefit\ program\ for\ staff|bocce\ voucher\ benefit\ plan\ for\ employees|bocce\ voucher\ benefits\ program\ for\ staff|bocce\ voucher\ benefits\ plan\ for\ employees|bocce\ voucher\ benefit\ for\ our\ staff|bocce\ voucher\ benefits\ for\ our\ staff|bocce\ voucher\ benefit\ for\ our\ team|bocce\ voucher\ benefits\ for\ our\ team|bocce\ voucher\ benefit\ for\ our\ employees|employee\ bocce\ voucher\ benefit\ program|employee\ bocce\ voucher\ benefit\ plan|employees\ bocce\ voucher\ benefit\ program|staff\ bocce\ voucher\ benefit\ program|monthly\ bocce\ voucher\ benefit|monthly\ bocce\ voucher\ benefits|monthly\ bocce\ voucher\ benefit\ program|monthly\ bocce\ voucher\ benefits\ program|monthly\ bocce\ voucher\ benefit\ plan|monthly\ bocce\ voucher\ benefits\ plan|free\ bocce\ voucher\ benefit\ plan|free\ bocce\ voucher\ benefits\ plan|bocce\ voucher\ benefit\ plan\ provided|bocce\ voucher\ benefits\ plan\ provided|bocce\ voucher\ benefit\ package\ provided|our\ bocce\ voucher\ benefits|bocce\-voucher\ benefit\ for\ staff|bocce\-voucher\ benefits\ for\ staff|bocce\-voucher\ benefit\ for\ employees|bocce\-voucher\ benefit\ for\ team|bocce\-voucher\ benefit\ for\ all\ employees|bocce\-voucher\ benefit\ for\ all\ staff|bocce\ voucher\ benefit\ for\ contractors|bocce\ voucher\ benefits\ for\ contractors|bocce\ voucher\ benefit\ scheme|bocce\ voucher\ benefits\ scheme|a\ bocce\-voucher\-benefit|a\ bocce\-voucher\ benefit|a\ bocce\ voucher\-benefit|the\ bocce\-voucher\-benefit|the\ bocce\-voucher\ benefits|the\ bocce\ voucher\-benefits|the\ bocce\-voucher\-benefits|bocce\-voucher\ benefits\ programs|bocce\-voucher\-benefits\ programs|bocce\ voucher\-benefits\ programs|annual\ bocce\ voucher\ benefit|annual\ bocce\ voucher\ benefits|annual\ bocce\ voucher\ benefit\ program|annual\ bocce\ voucher\ benefit\ plan|bocce\ voucher\ benefit\ for\ interns|bocce\ voucher\ benefits\ for\ interns|bocce\ voucher\ benefit\ program\ for\ interns|generous\ bocce\ voucher\ benefit|generous\ bocce\ voucher\ benefits|bocce\ voucher\ benefit\ for\ you|bocce\ voucher\ benefits\ for\ you|with\ a\ bocce\ voucher\ benefit|with\ a\ bocce\ voucher\ benefits|bocce\ voucher\ benefit\ program\ for\ team|bocce\ voucher\ benefits\ program\ for\ team|bocce\ voucher\ benefit\ plan\ for\ team|bocce\ voucher\ benefits\ plan\ for\ team|bocce\ voucher\ benefit\ program\ for\ the\ team|bocce\ voucher\ benefit\ plan\ for\ the\ team|bocce\ voucher\ benefit\ program\ for\ our\ team|bocce\ voucher\ benefit\ plan\ for\ our\ team|bocce\ voucher\ benefit\ package\ for\ team|bocce\ voucher\ benefits\ package\ for\ team|bocce\ voucher\ benefit\ programs\ for\ team|bocce\ voucher\ benefit\ plans\ for\ team|bocce\ voucher\ benefit\ for\ new\ hires|bocce\ voucher\ benefits\ for\ new\ hires|bocce\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ bocce\ voucher\ benefit|quarterly\ bocce\ voucher\ benefits|quarterly\ bocce\ voucher\ benefit\ program|quarterly\ bocce\ voucher\ benefit\ plan|bocce\ vouchers\ benefit|bocce\ vouchers\ benefits|bocce\ voucher\ benefit\ monthly|bocce\ voucher\ benefits\ monthly|wellness\ bocce\ voucher\ benefit|bocce\ voucher\ benefit\.\.\.|bocce\ voucher\ benefit\ program\ for\ all\ employees|bocce\ voucher\ benefit\ plan\ for\ all\ staff|bocce\ voucher\ benefit\ package\ for\ employees|bocce\ voucher\ benefit\ program\ for\ contractors|bocce\ voucher\ benefit\ scheme\ for\ employees|bocce\ voucher\ benefit\ for\ all\ team\ members|bocce\ voucher\ benefit\ available\ for\ employees|bocce\ voucher\ benefit\ included\ for\ staff|bocce\ voucher\ benefit\ stipend|bocce\ voucher\ benefit\ of\ \$100|bocce\ voucher\ benefits\ program\ for\ all\ employees|bocce\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ bocce\ voucher\ benefit|free\ monthly\ bocce\ voucher\ benefits|monthly\ free\ bocce\ voucher\ benefit|free\ weekly\ bocce\ voucher\ benefit|free\ annual\ bocce\ voucher\ benefit|free\ quarterly\ bocce\ voucher\ benefit|weekly\ bocce\ voucher\ benefit|weekly\ bocce\ voucher\ benefits|daily\ bocce\ voucher\ benefit|daily\ bocce\ voucher\ benefits|generous\ bocce\ voucher\ benefit\ program|generous\ bocce\ voucher\ benefits\ program|generous\ bocce\ voucher\ benefit\ plan|generous\ bocce\ voucher\ benefit\ package|monthly\ bocce\ voucher\ benefit\ package|monthly\ bocce\ voucher\ benefits\ package|annual\ bocce\ voucher\ benefit\ package|quarterly\ bocce\ voucher\ benefit\ package|weekly\ bocce\ voucher\ benefit\ package|monthly\ bocce\ voucher\ stipend\ benefit|bocce\ voucher\ benefit\ entitlement|bocce\ voucher\ benefits\ entitlement|bocce\ voucher\ benefit\ offer|bocce\ voucher\ benefits\ offer|bocce\ voucher\ benefit\ perk|bocce\ voucher\ benefits\ perk|bocce\ voucher\ benefit\ available\ for\ staff|bocce\ voucher\ benefit\ \(included\)|bocce\ voucher\ benefits\ \(included\)|free\ bocce\ voucher\ benefit\ for\ staff|free\ bocce\ voucher\ benefits\ for\ staff|free\ bocce\ voucher\ benefit\ for\ employees|free\ bocce\ voucher\ benefits\ for\ employees|free\ bocce\ voucher\ benefit\ for\ team|free\ bocce\ voucher\ benefit\ for\ all\ staff|free\ bocce\ voucher\ benefit\ for\ our\ staff|free\ bocce\ voucher\ benefit\ for\ our\ team|our\ bocce\ voucher\ benefit\ program|our\ bocce\ voucher\ benefits\ program|our\ bocce\ voucher\ benefit\ plan|our\ bocce\ voucher\ benefits\ plan|our\ bocce\ voucher\ benefit\ package|our\ bocce\ voucher\ benefits\ package|your\ bocce\ voucher\ benefit\ program|your\ bocce\ voucher\ benefit\ plan|bocce\ voucher\ benefit\ for\ remote\ staff|bocce\ voucher\ benefits\ for\ remote\ staff|bocce\ voucher\ benefit\ for\ remote\ employees|bocce\ voucher\ benefits\ for\ remote\ employees|bocce\ voucher\ benefit\ for\ remote\ team|bocce\ voucher\ benefit\ for\ remote\ workers|bocce\ voucher\ benefit\ for\ remote\ team\ members|remote\ bocce\ voucher\ benefit|remote\ bocce\ voucher\ benefits|remote\ bocce\ voucher\ benefit\ program|bocce\ voucher\ benefit\ for\ hybrid\ staff|bocce\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ bocce\ voucher\ benefit|bocce\ voucher\ benefit\ for\ on\-site\ staff|staff\ bocce\ voucher\ benefit|staff\ bocce\ voucher\ benefits|bocce\ voucher\ benefit\ schemes|bocce\ voucher\ benefits\ schemes|bocce\ voucher\ benefit\ of\ \$50|bocce\ voucher\ benefits\ of\ \$50|bocce\ voucher\ benefit\ of\ \$25|bocce\ voucher\ benefit\ of\ \$200|monthly\ free\ bocce\ voucher\ benefits|free\ monthly\ bocce\ voucher\ benefit\ program|with\ bocce\ voucher\ benefits|with\ the\ bocce\ voucher\ benefit|with\ the\ bocce\ voucher\ benefits|our\ bocce\ voucher\ benefit\ for\ staff|our\ bocce\ voucher\ benefits\ for\ staff|our\ bocce\ voucher\ benefit\ for\ employees|our\ bocce\ voucher\ benefit\ for\ team|your\ bocce\ voucher\ benefit\ for\ staff|bocce\ voucher\ benefits\ provided|bocce\ voucher\ benefit\ provided\ for\ staff|weekly\ bocce\ voucher\ benefit\ program|weekly\ bocce\ voucher\ benefits\ program|weekly\ bocce\ voucher\ benefit\ plan|daily\ bocce\ voucher\ benefit\ program|bocce\ voucher\ benefit\ for\ part\-timers|bocce\ voucher\ benefits\ for\ part\-timers|bocce\ voucher\ benefit\ for\ part\-time\ staff|bocce\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ bocce\ voucher\ benefit|complimentary\ bocce\ voucher\ benefits|bocce\ voucher\ benefit\ for\ vendors|bocce\ voucher\ benefits\ for\ vendors|bocce\ voucher\ benefit\ onsite|bocce\ voucher\ benefits\ onsite|bocce\ voucher\ benefit\ on\-site|bocce\ voucher\ benefit\ for\ seasonal\ staff|bocce\ voucher\ benefits\ for\ seasonal\ staff|bocce\ voucher\ benefit\ for\ temporary\ staff|bocce\ voucher\ benefits\ for\ temporary\ staff|bocce\ voucher\ benefit\ for\ contract\ staff|bocce\ voucher\ benefits\ for\ contract\ staff|bocce\ voucher\ benefits\ for\ on\-site\ staff|bocce\ voucher\ benefits\ for\ on\-site\ employees|bocce\ voucher\ benefits\ for\ hybrid\ staff|bocce\ voucher\ benefits\ for\ hybrid\ employees|bocce\ voucher\ benefit\ for\ hybrid\ team|bocce\ voucher\ benefits\ for\ hybrid\ team|bocce\ voucher\ benefits\ for\ remote\ workers|bocce\ voucher\ benefit\ for\ on\-site\ team|bocce\ voucher\ benefits\ for\ on\-site\ team|bocce\ voucher\ benefit\ for\ on\-site\ workers|bocce\ voucher\ benefits\ for\ on\-site\ workers|bocce\ voucher\ benefit\ included\ for\ everyone|bocce\ voucher\ benefits\ included\ for\ everyone|bocce\ voucher\ benefit\ \(free\)|bocce\ voucher\ benefits\ \(free\)|bocce\ voucher\ benefit\ for\ seasonal\ employees|bocce\ voucher\ benefit\ for\ temporary\ employees|seasonal\ bocce\ voucher\ benefit|temporary\ bocce\ voucher\ benefit|bocce\ voucher\ benefit\ for\ seasonal\ workers|bocce\ voucher\ benefits\ for\ seasonal\ workers|bocce\ voucher\ benefit\ for\ contract\ workers|bocce\ voucher\ benefits\ for\ contract\ workers|bocce\ voucher\ benefit\ for\ hybrid\ workers|bocce\ voucher\ benefits\ for\ hybrid\ workers|bocce\ voucher\ benefit\ options|bocce\ voucher\ benefits\ options|bocce\ voucher\ benefit\ option|bocce\ voucher\ benefit\ for\ volunteers|bocce\ voucher\ benefits\ for\ volunteers|bocce\ voucher\ benefits\?|bocce\ voucher\ benefits:|bocce\ voucher\ benefits\.|bocce\ voucher\ benefits!|bocce\ voucher\ benefits\)|bocce\ voucher\ benefit\ included\ for\ all|employees\ bocce\ voucher\ benefit|employees\ bocce\ voucher\ benefits|a\ bocce\ voucher\ benefit\ for\ employees|a\ bocce\ voucher\ benefit\ for\ staff|the\ bocce\ voucher\ benefit\ for\ employees|the\ bocce\ voucher\ benefit\ for\ staff|bocce\ voucher\ benefit\ for\ the\ whole\ team|bocce\ voucher\ benefits\ for\ the\ whole\ team|bocce\ voucher\ benefit\ for\ everybody|bocce\ voucher\ benefits\ for\ everybody|paid\ bocce\ voucher\ benefit|paid\ bocce\ voucher\ benefits|bocce\ voucher\ benefit\ reimbursement|bocce\ voucher\ benefits\ reimbursement|bocce\ voucher\ benefit\ for\ new\ staff|bocce\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ bocce\ voucher\ benefit|includes\ generous\ bocce\ voucher\ benefit|bocce\ voucher\ benefit\ for\ new\ employees|bocce\ voucher\ benefits\ for\ new\ employees|bocce\ voucher\ benefit\ for\ all|bocce\ voucher\ benefits\ for\ all|bocce\ voucher\ benefit\ for\ the\ staff|bocce\ voucher\ benefits\ for\ the\ staff|bocce\ voucher\ benefit\ for\ the\ employees|bocce\ voucher\ benefits\ for\ the\ employees|bocce\ voucher\ benefit\ for\ people|bocce\ voucher\ benefits\ for\ people|bocce\ voucher\ benefit\ for\ the\ office|bocce\ voucher\ benefits\ for\ the\ office|offers\ bocce\ voucher\ benefit|offers\ bocce\ voucher\ benefits|bocce\ voucher\ benefit\ at\ no\ cost|bocce\ voucher\ benefits\ at\ no\ cost|bocce\ voucher\ benefit\ annually|bocce\ voucher\ benefits\ annually|bocce\ voucher\ benefit\ yearly|bocce\ voucher\ benefits\ yearly|bocce\ voucher\ benefit\ for\ staff\ members|bocce\ voucher\ benefits\ for\ staff\ members|bocce\ voucher\ benefit\ of\ \$75|bocce\ voucher\ benefit\ of\ \$150|bocce\ voucher\ benefit\ of\ \$1000|yearly\ bocce\ voucher\ benefit|yearly\ bocce\ voucher\ benefits|we\ offer\ a\ bocce\ voucher\ benefit|we\ offer\ bocce\ voucher\ benefit|bocce\ voucher\ benefit\ applies|bocce\ voucher\ benefits\ apply|bocce\ voucher\ benefit\ eligibility|bocce\ voucher\ benefits\ eligibility|bocce\ voucher\ benefit\ for\ freelancers|bocce\ voucher\ benefits\ for\ freelancers|bocce\ voucher\ benefit\ for\ gig\ workers|bocce\ voucher\ benefit\ for\ shift\ workers|bocce\ voucher\ benefit\ for\ night\ staff|bocce\ voucher\ benefit\ for\ weekend\ staff|bocce\ voucher\ benefit\ for\ hourly\ staff|bocce\ voucher\ benefit\ for\ managers|bocce\ voucher\ benefit\ for\ directors|bocce\ voucher\ benefit\ for\ drivers|bocce\ voucher\ benefit\ for\ nurses|bocce\ voucher\ benefit\ for\ trainees|bocce\ voucher\ benefit\ for\ part\-time\ workers|bocce\ voucher\ benefits\ for\ part\-time\ workers|bocce\ voucher\ benefit\ for\ full\-time\ workers|bocce\ voucher\ benefits\ for\ full\-time\ workers|bocce\ voucher\ benefit\ for\ our\ contractors|bocce\ voucher\ benefits\ for\ our\ contractors|bocce\ voucher\ benefit\ of\ \$250|bocce\ voucher\ benefit\ of\ \$300|bocce\ voucher\ benefit\ worth\ \$100|bocce\ voucher\ benefit\ worth\ \$500|bocce\ voucher\ benefit\ up\ to\ \$100|bocce\ voucher\ benefits\ up\ to\ \$100|bocce\ voucher\ benefit\ \(monthly\)|bocce\ voucher\ benefits\ \(monthly\)|bocce\ voucher\ benefit\ \(remote\)|bocce\ voucher\ benefit\ \(for\ employees\)|bocce\ voucher\ benefit\ subsidy|bocce\ voucher\ benefit\ discount|bocce\ voucher\ benefit\ voucher|subsidized\ bocce\ voucher\ benefit|subsidized\ bocce\ voucher\ benefits|company\ bocce\ voucher\ benefit|company\ bocce\ voucher\ benefits|bocce\ voucher\ benefit\ –\ program|bocce\ voucher\ benefit\ –\ included|bocce\ voucher\ benefit!!|bocce\ voucher\ benefits!!|bocce\ voucher\ benefit!\?|bocce\ voucher\ benefit\ for\ students|bocce\ voucher\ benefits\ for\ students|bocce\ voucher\ benefit\ for\ learners|bocce\ voucher\ benefits\ for\ learners|bocce\ voucher\ benefit\ for\ pupils|bocce\ voucher\ benefit\ for\ teachers|bocce\ voucher\ benefit\ for\ parents|bocce\ voucher\ benefit\ for\ graduates|bocce\ voucher\ benefit\ for\ alumni|bocce\ voucher\ benefit\ for\ a\ student|student\ bocce\ voucher\ benefit|student\ bocce\ voucher\ benefits|bocce\ voucher\ benefit\ credit|bocce\ voucher\ benefits\ credit|bocce\ voucher\ benefit\ credits|bocce\ voucher\ benefit\ worth\ \$250|bocce\ voucher\ benefits\ worth\ \$250|bocce\ voucher\ benefit\ worth\ \$50|bocce\ voucher\ benefit\ worth\ \$200|bocce\ voucher\ benefit\ worth\ \$75|bocce\ voucher\ benefit\ worth\ \$150|bocce\ voucher\ benefit\ of\ \$500|bocce\ voucher\ benefits\ of\ \$500|bocce\ voucher\ benefit\ up\ to\ \$250|bocce\ voucher\ benefits\ up\ to\ \$250|bocce\ voucher\ benefit\ allowance|bocce\ voucher\ benefits\ allowance|bocce\ voucher\ benefit\ cashback|bocce\ voucher\ benefit\ rebate|bocce\ voucher\ benefit\ refund|bocce\ voucher\ benefit\-programs|bocce\ voucher\ benefits\-programs|bocce\ voucher\ benefit\-plans|bocce\ voucher\ benefit\-packages|bocce\ voucher\ benefit–program|bocce\ voucher\ benefit–programs|bocce\ voucher\ benefit–plan|bocce\ voucher\ benefit–plans|bocce\ voucher\ benefit–package|bocce\ voucher\ benefit–packages|bocce\ voucher\ benefits–program|bocce\ voucher\ benefits–programs|bocce\ voucher\ benefit—program|bocce\ voucher\ benefit—programs|bocce\ voucher\ benefit—plan|bocce\ voucher\ benefit—package|bocce\ voucher\ benefit\ \(staff\)|bocce\ voucher\ benefits\ \(staff\)|bocce\ voucher\ benefit\ \(employees\)|bocce\ voucher\ benefit\ \(team\)|bocce\ voucher\ benefit\ \(all\ staff\)|bocce\ voucher\ benefit\ \(everyone\)|bocce\ voucher\ benefit\ \(for\ staff\)|no\ bocce\ voucher\ benefit|no\ bocce\ voucher\ benefits|bocce\ voucher\ benefit\ policy|bocce\ voucher\ benefits\ policy|bocce\ voucher\ benefit\ policies|bocce\ voucher\ benefits–plan|bocce\ voucher\ benefits–plans|bocce\ voucher\ benefits–package|bocce\ voucher\ benefits–packages|bocce\ voucher\ benefits—program|bocce\ voucher\ benefits—programs|bocce\ voucher\ benefits—plan|bocce\ voucher\ benefits—plans|bocce\ voucher\ benefits—package|bocce\ voucher\ benefits—packages|bocce\ voucher\ benefit—plans|bocce\ voucher\ benefit—packages|bocce\ voucher\ benefit\-perk|bocce\ voucher\ benefit\-perks|bocce\ voucher\ benefits\-perk|bocce\ voucher\ benefit\-scheme|bocce\ voucher\ benefit\-schemes|bocce\ voucher\ benefit\-option|bocce\ voucher\ benefit\-options|bocce\ voucher\ benefit\-policy|bocce\ voucher\ benefit\-policies|bocce\ voucher\ benefit\-entitlement|bocce\ voucher\ benefit\-reimbursement|bocce\ voucher\ benefit\-stipend|bocce\ voucher\ benefit\-allowance|a\ bocce\ voucher\ benefit\ plan|a\ bocce\ voucher\ benefit\ plans|a\ bocce\ voucher\ benefit\ package|a\ bocce\ voucher\ benefit\ packages|a\ bocce\ voucher\ benefits\ plan|a\ bocce\ voucher\ benefits\ package|a\ bocce\ voucher\ benefit\ perk|a\ bocce\ voucher\ benefit\ scheme|a\ bocce\ voucher\ benefit\ policy|the\ bocce\ voucher\ benefit\ plan|the\ bocce\ voucher\ benefit\ package|the\ bocce\ voucher\ benefits\ plan|the\ bocce\ voucher\ benefits\ package|the\ bocce\ voucher\ benefit\ perk|the\ bocce\ voucher\ benefit\ scheme|bocce\ voucher\ benefit\ today|bocce\ voucher\ benefits\ today|bocce\ voucher\ benefit\ now|bocce\ voucher\ benefits\ now|bocce\ voucher\ benefit\ plan\ today|bocce\ voucher\ benefit\ program\ today|bocce\ voucher\ benefit\ of\ \$400|bocce\ voucher\ benefits\ of\ \$400|bocce\ voucher\ benefit\ worth\ \$400|bocce\ voucher\ benefits\ worth\ \$400|bocce\ voucher\ benefit\ up\ to\ \$400|bocce\ voucher\ benefits\ up\ to\ \$400|bocce\ voucher\ benefit\ of\ \$600|bocce\ voucher\ benefits\ of\ \$600|bocce\ voucher\ benefit\ worth\ \$600|bocce\ voucher\ benefits\ worth\ \$600|bocce\ voucher\ benefit\ up\ to\ \$600|bocce\ voucher\ benefits\ up\ to\ \$600|bocce\ voucher\ benefit\ of\ \$800|bocce\ voucher\ benefits\ of\ \$800|bocce\ voucher\ benefit\ worth\ \$800|bocce\ voucher\ benefits\ worth\ \$800|bocce\ voucher\ benefit\ up\ to\ \$800|bocce\ voucher\ benefits\ up\ to\ \$800|bocce\ voucher\ benefit\ for\ dads|bocce\ voucher\ benefits\ for\ dads|bocce\ voucher\ benefit\ for\ fathers|bocce\ voucher\ benefits\ for\ fathers|bocce\ voucher\ benefits\ for\ parents|bocce\ voucher\ benefit\ for\ crew|bocce\ voucher\ benefits\ for\ crew|bocce\ voucher\ benefit\ for\ aides|bocce\ voucher\ benefits\ for\ aides|bocce\ voucher\ benefit\ for\ temps|bocce\ voucher\ benefits\ for\ temps|bocce\ voucher\ benefit\ for\ helpers|bocce\ voucher\ benefits\ for\ helpers|bocce\ voucher\ benefit\ for\ apprentices|bocce\ voucher\ benefits\ for\ apprentices|bocce\ voucher\ benefit\ for\ applicants|bocce\ voucher\ benefits\ for\ applicants|bocce\ voucher\ benefit\ for\ candidates|bocce\ voucher\ benefits\ for\ candidates|bocce\ voucher\ benefit\ for\ executives|bocce\ voucher\ benefits\ for\ executives|bocce\ voucher\ benefit\ bonus|bocce\ voucher\ benefits\ bonus|bocce\ voucher\ benefit\ grant|bocce\ voucher\ benefits\ grant|bocce\ voucher\ benefit\ points|bocce\ voucher\ benefits\ points|bocce\ voucher\ benefit\ reward|bocce\ voucher\ benefits\ reward|bocce\ voucher\ benefit\ coverage|bocce\ voucher\ benefits\ coverage|bocce\ voucher\ benefit\ fund|bocce\ voucher\ benefits\ fund|bocce\ voucher\ benefit\ support|bocce\ voucher\ benefits\ support|additional\ bocce\ voucher\ benefit|additional\ bocce\ voucher\ benefits|extra\ bocce\ voucher\ benefit|extra\ bocce\ voucher\ benefits|bocce\ voucher\ benefit\ \$400|bocce\ voucher\ benefits\ \$400|bocce\ voucher\ benefit\ \$600|bocce\ voucher\ benefits\ \$600|bocce\ voucher\ benefit\ \$800|bocce\ voucher\ benefits\ \$800|bocce\ voucher\ benefit\ \$900|bocce\ voucher\ benefits\ \$900|bocce\ voucher\ benefit\ of\ \$900|bocce\ voucher\ benefits\ of\ \$900|bocce\ voucher\ benefit\ worth\ \$900|bocce\ voucher\ benefits\ worth\ \$900|bocce\ voucher\ benefit\ up\ to\ \$900|bocce\ voucher\ benefits\ up\ to\ \$900|bocce\ voucher\ benefit\ for\ moms|bocce\ voucher\ benefits\ for\ moms|bocce\ voucher\ benefit\ for\ mothers|bocce\ voucher\ benefits\ for\ mothers|bocce\ voucher\ benefit\ for\ kids|bocce\ voucher\ benefits\ for\ kids|bocce\ voucher\ benefit\ for\ children|bocce\ voucher\ benefits\ for\ children|bocce\ voucher\ benefit\ for\ seniors|bocce\ voucher\ benefits\ for\ seniors|bocce\ voucher\ benefit\ for\ retirees|bocce\ voucher\ benefits\ for\ retirees|bocce\ voucher\ benefit\ for\ veterans|bocce\ voucher\ benefits\ for\ veterans|bocce\ voucher\ benefit\ for\ spouses|bocce\ voucher\ benefits\ for\ spouses|bocce\ voucher\ benefit\ for\ partners|bocce\ voucher\ benefits\ for\ partners|bocce\ voucher\ benefit\ for\ families|bocce\ voucher\ benefits\ for\ families|bocce\ voucher\ benefit\ for\ dependents|bocce\ voucher\ benefits\ for\ dependents|bocce\ voucher\ benefit\ card|bocce\ voucher\ benefits\ card|bocce\ voucher\ benefit\ pass|bocce\ voucher\ benefits\ pass|bocce\ voucher\ benefit\ access|bocce\ voucher\ benefits\ access|bocce\ voucher\ benefit\ entry|bocce\ voucher\ benefits\ entry|bocce\ voucher\ benefit\ \$1000|bocce\ voucher\ benefits\ \$1000|bocce\ voucher\ benefit\ worth\ \$1000|bocce\ voucher\ benefits\ worth\ \$1000|bocce\ voucher\ benefit\ up\ to\ \$1000|bocce\ voucher\ benefits\ up\ to\ \$1000|bocce\ voucher\ benefit\ \$125|bocce\ voucher\ benefits\ \$125|bocce\ voucher\ benefit\ \$175|bocce\ voucher\ benefits\ \$175|bocce\ voucher\ benefit\ for\ grandparents|bocce\ voucher\ benefits\ for\ grandparents|bocce\ voucher\ benefit\ for\ toddlers|bocce\ voucher\ benefits\ for\ toddlers|bocce\ voucher\ benefit\ for\ infants|bocce\ voucher\ benefits\ for\ infants|bocce\ voucher\ benefit\ for\ babies|bocce\ voucher\ benefits\ for\ babies|bocce\ voucher\ benefit\ for\ teens|bocce\ voucher\ benefits\ for\ teens|bocce\ voucher\ benefit\ for\ teenagers|bocce\ voucher\ benefits\ for\ teenagers|bocce\ voucher\ benefit\ for\ adults|bocce\ voucher\ benefits\ for\ adults|bocce\ voucher\ benefit\ for\ women|bocce\ voucher\ benefits\ for\ women|bocce\ voucher\ benefit\ for\ men|bocce\ voucher\ benefits\ for\ men|bocce\ voucher\ benefit\ for\ girls|bocce\ voucher\ benefits\ for\ girls|bocce\ voucher\ benefit\ for\ boys|bocce\ voucher\ benefits\ for\ boys|bocce\ voucher\ benefit\ ticket|bocce\ voucher\ benefits\ ticket|bocce\ voucher\ benefits\ voucher|bocce\ voucher\ benefit\ membership|bocce\ voucher\ benefits\ membership|bocce\ voucher\ benefit\ subscription|bocce\ voucher\ benefits\ subscription|bocce\ voucher\ benefit\ \$1500|bocce\ voucher\ benefits\ \$1500|bocce\ voucher\ benefit\ worth\ \$1500|bocce\ voucher\ benefits\ worth\ \$1500|bocce\ voucher\ benefit\ up\ to\ \$1500|bocce\ voucher\ benefits\ up\ to\ \$1500|bocce\ voucher\ benefit\ \$225|bocce\ voucher\ benefits\ \$225|bocce\ voucher\ benefit\ \$275|bocce\ voucher\ benefits\ \$275|bocce\ voucher\ benefit\ is\ included|bocce\ voucher\ benefits\ are\ included|bocce\ voucher\ benefit\ is\ provided|bocce\ voucher\ benefits\ are\ provided|bocce\ voucher\ benefit\ \-\ included|bocce\ voucher\ benefits\ \-\ included|bocce\ voucher\ benefit\ \-\ provided|bocce\ voucher\ benefits\ \-\ provided|a\ monthly\ bocce\ voucher\ benefit|a\ monthly\ bocce\ voucher\ benefits|the\ monthly\ bocce\ voucher\ benefit|bocce\ voucher\ benefit\ per\ month|bocce\ voucher\ benefits\ per\ month|bocce\ voucher\ benefit\ per\ year|bocce\ voucher\ benefits\ per\ year|bocce\ voucher\ benefit\ \(worth\ \$100\)|bocce\ voucher\ benefits\ \(worth\ \$100\)|bocce\ voucher\ benefit\ \&\ more|bocce\ voucher\ benefits\ \&\ more|bocce\ voucher\ benefit\ from\ day\ one|bocce\ voucher\ benefits\ from\ day\ one|bocce\ voucher\ benefit\ for\ every\ employee|bocce\ voucher\ benefits\ for\ every\ employee|bocce\ voucher\ benefit\ for\ each\ employee|bocce\ voucher\ benefits\ for\ each\ employee|bocce\ voucher\ benefit\ for\ every\ worker|bocce\ voucher\ benefits\ for\ every\ worker|bocce\ voucher\ benefit\ for\ each\ worker|bocce\ voucher\ benefits\ for\ each\ worker|bocce\ voucher\ benefit\ for\ employee|bocce\ voucher\ benefits\ for\ employee|bocce\ voucher\ benefit\ for\ worker|bocce\ voucher\ benefits\ for\ worker|bocce\ voucher\ benefit\ for\ all\ the\ staff|bocce\ voucher\ benefits\ for\ all\ the\ staff|bocce\ voucher\ benefit\ for\ all\ the\ employees|bocce\ voucher\ benefits\ for\ all\ the\ employees|bocce\ voucher\ benefit\ perks|bocce\ voucher\ benefits\ perks|bocce\ voucher\ benefit\ weekly|bocce\ voucher\ benefits\ weekly|bocce\ voucher\ benefit\ \$700|bocce\ voucher\ benefits\ \$700|bocce\ voucher\ benefit\ \$500|bocce\ voucher\ benefits\ \$500|bocce\ voucher\ benefit\ worth\ \$950|bocce\ voucher\ benefits\ worth\ \$950|bocce\ voucher\ benefit\ worth\ \$700|bocce\ voucher\ benefits\ worth\ \$700|bocce\ voucher\ benefit\ up\ to\ \$700|bocce\ voucher\ benefits\ up\ to\ \$700|bocce\ voucher\ benefit\ for\ sons|bocce\ voucher\ benefits\ for\ sons|bocce\ voucher\ benefit\ for\ daughters|bocce\ voucher\ benefits\ for\ daughters|bocce\ voucher\ benefit\ for\ siblings|bocce\ voucher\ benefits\ for\ siblings|bocce\ voucher\ benefit\ for\ brothers|bocce\ voucher\ benefits\ for\ brothers|bocce\ voucher\ benefit\ for\ sisters|bocce\ voucher\ benefits\ for\ sisters|bocce\ voucher\ benefit\ for\ husbands|bocce\ voucher\ benefits\ for\ husbands|bocce\ voucher\ benefit\ for\ wives|bocce\ voucher\ benefits\ for\ wives|bocce\ voucher\ benefit\ for\ grandchildren|bocce\ voucher\ benefits\ for\ grandchildren|bocce\ voucher\ benefit\ for\ nieces|bocce\ voucher\ benefits\ for\ nieces|bocce\ voucher\ benefit\ for\ nephews|bocce\ voucher\ benefits\ for\ nephews|bocce\ voucher\ benefit\ for\ uncles|bocce\ voucher\ benefits\ for\ uncles|bocce\ voucher\ benefit\ for\ aunts|bocce\ voucher\ benefits\ for\ aunts|bocce\ voucher\ benefit\ for\ cousins|bocce\ voucher\ benefits\ for\ cousins|bocce\ voucher\ benefit\ wallet|bocce\ voucher\ benefits\ wallet|bocce\ voucher\ benefit\ gift|bocce\ voucher\ benefits\ gift|bocce\ voucher\ benefit\ coupon|bocce\ voucher\ benefits\ coupon|bocce\ voucher\ benefit\ deal|bocce\ voucher\ benefits\ deal|bocce\ voucher\ benefit\ credit\ card|bocce\ voucher\ benefits\ credit\ card|bocce\ voucher\ benefit\ gift\ card|bocce\ voucher\ benefits\ gift\ card|bocce\ voucher\ benefit\ \$2000|bocce\ voucher\ benefits\ \$2000|bocce\ voucher\ benefit\ worth\ \$2000|bocce\ voucher\ benefits\ worth\ \$2000|bocce\ voucher\ benefit\ up\ to\ \$2000|bocce\ voucher\ benefits\ up\ to\ \$2000|bocce\ voucher\ benefit\ \$325|bocce\ voucher\ benefits\ \$325|bocce\ voucher\ benefit\ \$375|bocce\ voucher\ benefits\ \$375|bocce\ voucher\ benefit…|bocce\ voucher\ benefits…|bocce\ voucher\ benefit\ …|bocce\ voucher\ benefits\ …|bocce\ voucher\ benefit\-|bocce\ voucher\ benefits\-|bocce\ voucher\ benefit\ \-|bocce\ voucher\ benefits\ \-|bocce\ voucher\ benefit–|bocce\ voucher\ benefits–|bocce\ voucher\ benefit—|bocce\ voucher\ benefits—|bocce\ voucher\ benefit\ wallet\ for\ employees|bocce\ voucher\ benefits\ wallet\ for\ employees|bocce\ voucher\ benefit\ wallet\ for\ staff|bocce\ voucher\ benefits\ wallet\ for\ staff|bocce\ voucher\ benefit\ for\ in\-laws|bocce\ voucher\ benefits\ for\ in\-laws|bocce\ voucher\ benefit\ for\ stepchildren|bocce\ voucher\ benefits\ for\ stepchildren|bocce\ voucher\ benefit\ for\ stepkids|bocce\ voucher\ benefits\ for\ stepkids|bocce\ voucher\ benefit\ for\ foster\ children|bocce\ voucher\ benefits\ for\ foster\ children|bocce\ voucher\ benefit\ for\ adopted\ children|bocce\ voucher\ benefits\ for\ adopted\ children|bocce\ voucher\ benefit\ for\ godchildren|bocce\ voucher\ benefits\ for\ godchildren|bocce\ voucher\ benefit\ for\ grandsons|bocce\ voucher\ benefits\ for\ grandsons|bocce\ voucher\ benefit\ for\ granddaughters|bocce\ voucher\ benefits\ for\ granddaughters|bocce\ voucher\ benefit\ for\ great\-grandchildren|bocce\ voucher\ benefits\ for\ great\-grandchildren|bocce\ voucher\ benefit\ for\ parents\-in\-law|bocce\ voucher\ benefits\ for\ parents\-in\-law|bocce\ voucher\ benefit\ for\ mothers\-in\-law|bocce\ voucher\ benefits\ for\ mothers\-in\-law|bocce\ voucher\ benefit\ for\ fathers\-in\-law|bocce\ voucher\ benefits\ for\ fathers\-in\-law|bocce\ voucher\ benefit\ for\ sisters\-in\-law|bocce\ voucher\ benefits\ for\ sisters\-in\-law|bocce\ voucher\ benefit\ for\ brothers\-in\-law|bocce\ voucher\ benefits\ for\ brothers\-in\-law|bocce\ voucher\ benefit\ check|bocce\ voucher\ benefits\ check|bocce\ voucher\ benefit\ payout|bocce\ voucher\ benefits\ payout|bocce\ voucher\ benefit\ app|bocce\ voucher\ benefits\ app|bocce\ voucher\ benefit\ portal|bocce\ voucher\ benefits\ portal|bocce\ voucher\ benefit\ account|bocce\ voucher\ benefits\ account|bocce\ voucher\ benefit\ balance|bocce\ voucher\ benefits\ balance|bocce\ voucher\ benefit\ \$2500|bocce\ voucher\ benefits\ \$2500|bocce\ voucher\ benefit\ worth\ \$2500|bocce\ voucher\ benefits\ worth\ \$2500|bocce\ voucher\ benefit\ up\ to\ \$2500|bocce\ voucher\ benefits\ up\ to\ \$2500|bocce\ voucher\ benefit\ \$100|bocce\ voucher\ benefits\ \$100|bocce\ voucher\ benefit\ \$425|bocce\ voucher\ benefits\ \$425|bocce\ voucher\ benefit\ \$475|bocce\ voucher\ benefits\ \$475|bocce\ voucher\ benefit\ each\ month|bocce\ voucher\ benefits\ each\ month|bocce\ voucher\ benefit\ every\ month|bocce\ voucher\ benefits\ every\ month|bocce\ voucher\ benefit\ each\ year|bocce\ voucher\ benefits\ each\ year|bocce\ voucher\ benefit\ every\ year|bocce\ voucher\ benefits\ every\ year|bocce\ voucher\ benefit\ each\ week|bocce\ voucher\ benefits\ each\ week|bocce\ voucher\ benefit\ every\ week|bocce\ voucher\ benefits\ every\ week|bocce\ voucher\ benefit\ each\ day|bocce\ voucher\ benefits\ each\ day|bocce\ voucher\ benefit\ every\ day|bocce\ voucher\ benefits\ every\ day|bocce\ voucher\ benefit\ per\ week|bocce\ voucher\ benefits\ per\ week|bocce\ voucher\ benefit\ per\ day|bocce\ voucher\ benefits\ per\ day|bocce\ voucher\ benefit;|bocce\ voucher\ benefits;|bocce\ voucher\ benefit,|bocce\ voucher\ benefits,|bocce\ voucher\ benefit\ check\ for\ employees|bocce\ voucher\ benefits\ check\ for\ employees|bocce\ voucher\ benefit\ account\ for\ staff|bocce\ voucher\ benefits\ account\ for\ staff|free\ bocce\ voucher\ benefits\ for\ all\ staff|free\ bocce\ voucher\ benefit\ for\ all\ employees|free\ bocce\ voucher\ benefits\ for\ all\ employees|free\ bocce\ voucher\ benefits\ for\ team|free\ bocce\ voucher\ benefit\ for\ volunteers|free\ bocce\ voucher\ benefits\ for\ volunteers|free\ bocce\ voucher\ benefit\ for\ workers|free\ bocce\ voucher\ benefits\ for\ workers|free\ bocce\ voucher\ benefit\ for\ everyone|free\ bocce\ voucher\ benefits\ for\ everyone|free\ bocce\ voucher\ benefit\ for\ team\ members|free\ bocce\ voucher\ benefits\ for\ team\ members|free\ bocce\ voucher\ benefit\ for\ colleagues|free\ bocce\ voucher\ benefits\ for\ colleagues|includes\ bocce\ voucher\ benefit\ for\ staff|includes\ bocce\ voucher\ benefits\ for\ staff|includes\ bocce\ voucher\ benefit\ for\ employees|includes\ bocce\ voucher\ benefits\ for\ employees|includes\ bocce\ voucher\ benefit\ for\ all\ staff|includes\ bocce\ voucher\ benefits\ for\ all\ staff|includes\ bocce\ voucher\ benefit\ for\ all\ employees|includes\ bocce\ voucher\ benefits\ for\ all\ employees|includes\ bocce\ voucher\ benefit\ for\ team|includes\ bocce\ voucher\ benefits\ for\ team|includes\ bocce\ voucher\ benefit\ for\ volunteers|includes\ bocce\ voucher\ benefits\ for\ volunteers|includes\ bocce\ voucher\ benefit\ for\ workers|includes\ bocce\ voucher\ benefits\ for\ workers|includes\ bocce\ voucher\ benefit\ for\ everyone|includes\ bocce\ voucher\ benefits\ for\ everyone|includes\ bocce\ voucher\ benefit\ for\ team\ members|includes\ bocce\ voucher\ benefits\ for\ team\ members|includes\ bocce\ voucher\ benefit\ for\ colleagues|includes\ bocce\ voucher\ benefits\ for\ colleagues|with\ bocce\ voucher\ benefit\ for\ staff|with\ bocce\ voucher\ benefits\ for\ staff|with\ bocce\ voucher\ benefit\ for\ employees|with\ bocce\ voucher\ benefits\ for\ employees|with\ bocce\ voucher\ benefit\ for\ all\ staff|with\ bocce\ voucher\ benefits\ for\ all\ staff|with\ bocce\ voucher\ benefit\ for\ all\ employees|with\ bocce\ voucher\ benefits\ for\ all\ employees|with\ bocce\ voucher\ benefit\ for\ team|with\ bocce\ voucher\ benefits\ for\ team|with\ bocce\ voucher\ benefit\ for\ volunteers|with\ bocce\ voucher\ benefits\ for\ volunteers|with\ bocce\ voucher\ benefit\ for\ workers|with\ bocce\ voucher\ benefits\ for\ workers|with\ bocce\ voucher\ benefit\ for\ everyone|with\ bocce\ voucher\ benefits\ for\ everyone|with\ bocce\ voucher\ benefit\ for\ team\ members|with\ bocce\ voucher\ benefits\ for\ team\ members|with\ bocce\ voucher\ benefit\ for\ colleagues|with\ bocce\ voucher\ benefits\ for\ colleagues|our\ bocce\ voucher\ benefits\ for\ employees|our\ bocce\ voucher\ benefit\ for\ all\ staff|our\ bocce\ voucher\ benefits\ for\ all\ staff|our\ bocce\ voucher\ benefit\ for\ all\ employees|our\ bocce\ voucher\ benefits\ for\ all\ employees|our\ bocce\ voucher\ benefits\ for\ team|our\ bocce\ voucher\ benefit\ for\ volunteers|our\ bocce\ voucher\ benefits\ for\ volunteers|our\ bocce\ voucher\ benefit\ for\ workers|our\ bocce\ voucher\ benefits\ for\ workers|our\ bocce\ voucher\ benefit\ for\ everyone|our\ bocce\ voucher\ benefits\ for\ everyone|our\ bocce\ voucher\ benefit\ for\ team\ members|our\ bocce\ voucher\ benefits\ for\ team\ members|our\ bocce\ voucher\ benefit\ for\ colleagues|our\ bocce\ voucher\ benefits\ for\ colleagues|your\ bocce\ voucher\ benefits\ for\ staff|your\ bocce\ voucher\ benefit\ for\ employees|your\ bocce\ voucher\ benefits\ for\ employees|your\ bocce\ voucher\ benefit\ for\ all\ staff|your\ bocce\ voucher\ benefits\ for\ all\ staff|your\ bocce\ voucher\ benefit\ for\ all\ employees|your\ bocce\ voucher\ benefits\ for\ all\ employees|your\ bocce\ voucher\ benefit\ for\ team|your\ bocce\ voucher\ benefits\ for\ team|your\ bocce\ voucher\ benefit\ for\ volunteers|your\ bocce\ voucher\ benefits\ for\ volunteers|your\ bocce\ voucher\ benefit\ for\ workers|your\ bocce\ voucher\ benefits\ for\ workers|your\ bocce\ voucher\ benefit\ for\ everyone|your\ bocce\ voucher\ benefits\ for\ everyone|your\ bocce\ voucher\ benefit\ for\ team\ members|your\ bocce\ voucher\ benefits\ for\ team\ members|your\ bocce\ voucher\ benefit\ for\ colleagues|your\ bocce\ voucher\ benefits\ for\ colleagues|bocce\ voucher\ benefit\ for\ widows|bocce\ voucher\ benefits\ for\ widows|bocce\ voucher\ benefit\ for\ widowers|bocce\ voucher\ benefits\ for\ widowers|bocce\ voucher\ benefit\ for\ orphans|bocce\ voucher\ benefits\ for\ orphans|bocce\ voucher\ benefit\ for\ foster\ parents|bocce\ voucher\ benefits\ for\ foster\ parents|bocce\ voucher\ benefit\ for\ single\ parents|bocce\ voucher\ benefits\ for\ single\ parents|bocce\ voucher\ benefit\ for\ new\ parents|bocce\ voucher\ benefits\ for\ new\ parents|bocce\ voucher\ benefit\ for\ expecting\ mothers|bocce\ voucher\ benefits\ for\ expecting\ mothers|bocce\ voucher\ benefit\ for\ pregnant\ women|bocce\ voucher\ benefits\ for\ pregnant\ women|bocce\ voucher\ benefit\ helpline|bocce\ voucher\ benefits\ helpline|bocce\ voucher\ benefit\ hotline|bocce\ voucher\ benefits\ hotline|bocce\ voucher\ benefit\ center|bocce\ voucher\ benefits\ center|bocce\ voucher\ benefit\ centre|bocce\ voucher\ benefits\ centre|bocce\ voucher\ benefit\ office|bocce\ voucher\ benefits\ office|bocce\ voucher\ benefit\ desk|bocce\ voucher\ benefits\ desk|bocce\ voucher\ benefit\ line|bocce\ voucher\ benefits\ line|bocce\ voucher\ benefit\ \$3000|bocce\ voucher\ benefits\ \$3000|bocce\ voucher\ benefit\ worth\ \$3000|bocce\ voucher\ benefits\ worth\ \$3000|bocce\ voucher\ benefit\ up\ to\ \$3000|bocce\ voucher\ benefits\ up\ to\ \$3000|bocce\ voucher\ benefit\ \$525|bocce\ voucher\ benefits\ \$525|bocce\ voucher\ benefit\ \$575|bocce\ voucher\ benefits\ \$575|bocce\ voucher\ benefit\ twice\ a\ month|bocce\ voucher\ benefits\ twice\ a\ month|bocce\ voucher\ benefit\ twice\ a\ year|bocce\ voucher\ benefits\ twice\ a\ year|bocce\ voucher\ benefit\ once\ a\ month|bocce\ voucher\ benefits\ once\ a\ month|bocce\ voucher\ benefit\ once\ a\ year|bocce\ voucher\ benefits\ once\ a\ year|bocce\ voucher\ benefit\.\.|bocce\ voucher\ benefits\.\.|free\ bocce\-voucher\ benefit|free\ bocce\-voucher\ benefits|includes\ bocce\-voucher\ benefit|includes\ bocce\-voucher\ benefits|with\ bocce\-voucher\ benefit|with\ bocce\-voucher\ benefits|our\ bocce\-voucher\ benefit|our\ bocce\-voucher\ benefits|your\ bocce\-voucher\ benefit|your\ bocce\-voucher\ benefits|a\ bocce\-voucher\ benefits|the\ bocce\-voucher\ benefit|monthly\ bocce\-voucher\ benefit|monthly\ bocce\-voucher\ benefits|annual\ bocce\-voucher\ benefit|annual\ bocce\-voucher\ benefits|generous\ bocce\-voucher\ benefit|generous\ bocce\-voucher\ benefits|paid\ bocce\-voucher\ benefit|paid\ bocce\-voucher\ benefits|bocce\-voucher\ benefits\ for\ employees|bocce\-voucher\ benefits\ for\ all\ staff|bocce\-voucher\ benefits\ for\ all\ employees|bocce\-voucher\ benefits\ for\ team|bocce\-voucher\ benefit\ for\ volunteers|bocce\-voucher\ benefits\ for\ volunteers|bocce\-voucher\ benefit\ for\ workers|bocce\-voucher\ benefits\ for\ workers|bocce\-voucher\ benefit\ for\ everyone|bocce\-voucher\ benefits\ for\ everyone|bocce\-voucher\ benefit\ for\ team\ members|bocce\-voucher\ benefits\ for\ team\ members|bocce\-voucher\ benefit\ for\ colleagues|bocce\-voucher\ benefits\ for\ colleagues|bocce\-voucher\ benefit\ for\ contractors|bocce\-voucher\ benefits\ for\ contractors|bocce\-voucher\ benefit\ for\ interns|bocce\-voucher\ benefits\ for\ interns|bocce\-voucher\ benefit\ package|bocce\-voucher\ benefits\ package|bocce\-voucher\ benefit\ scheme|bocce\-voucher\ benefits\ scheme|bocce\-voucher\ benefit\ policy|bocce\-voucher\ benefits\ policy|bocce\-voucher\ benefit\ perk|bocce\-voucher\ benefits\ perk|bocce\-voucher\ benefit\ options|bocce\-voucher\ benefits\ options|bocce\ voucher\ benefit\ \$3500|bocce\ voucher\ benefits\ \$3500|bocce\ voucher\ benefit\ worth\ \$3500|bocce\ voucher\ benefits\ worth\ \$3500|bocce\ voucher\ benefit\ up\ to\ \$3500|bocce\ voucher\ benefits\ up\ to\ \$3500|bocce\ voucher\ benefit\ \$625|bocce\ voucher\ benefits\ \$625|bocce\ voucher\ benefit\ \$675|bocce\ voucher\ benefits\ \$675|bocce\ voucher\ benefit\ for\ stepparents|bocce\ voucher\ benefits\ for\ stepparents|bocce\ voucher\ benefit\ for\ stepmothers|bocce\ voucher\ benefits\ for\ stepmothers|bocce\ voucher\ benefit\ for\ stepfathers|bocce\ voucher\ benefits\ for\ stepfathers|bocce\ voucher\ benefit\ for\ godparents|bocce\ voucher\ benefits\ for\ godparents|bocce\ voucher\ benefit\ for\ godmothers|bocce\ voucher\ benefits\ for\ godmothers|bocce\ voucher\ benefit\ for\ godfathers|bocce\ voucher\ benefits\ for\ godfathers|bocce\ voucher\ benefit\ for\ boyfriends|bocce\ voucher\ benefits\ for\ boyfriends|bocce\ voucher\ benefit\ for\ girlfriends|bocce\ voucher\ benefits\ for\ girlfriends|bocce\ voucher\ benefit\ marketplace|bocce\ voucher\ benefits\ marketplace|bocce\ voucher\ benefit\ store|bocce\ voucher\ benefits\ store|bocce\ voucher\ benefit\ shop|bocce\ voucher\ benefits\ shop|bocce\ voucher\ benefit\ catalog|bocce\ voucher\ benefits\ catalog|bocce\ voucher\ benefit\ catalogue|bocce\ voucher\ benefits\ catalogue|bocce\ voucher\ benefit\ directory|bocce\ voucher\ benefits\ directory|bocce\ voucher\ benefit\ guide|bocce\ voucher\ benefits\ guide|bocce\ voucher\ benefit\ handbook|bocce\ voucher\ benefits\ handbook|bocce\ voucher\ benefit\ every\ other\ month|bocce\ voucher\ benefits\ every\ other\ month|bocce\ voucher\ benefit\ every\ other\ year|bocce\ voucher\ benefits\ every\ other\ year|bocce\ voucher\ benefit\ every\ other\ week|bocce\ voucher\ benefits\ every\ other\ week|bocce\ voucher\ benefit\ twice\ weekly|bocce\ voucher\ benefits\ twice\ weekly|bocce\ voucher\ benefit\ twice\ monthly|bocce\ voucher\ benefits\ twice\ monthly|bocce\ voucher\ benefit\ twice\ yearly|bocce\ voucher\ benefits\ twice\ yearly|bocce\ voucher\ benefit\ once\ weekly|bocce\ voucher\ benefits\ once\ weekly|bocce\ voucher\ benefits\.\.\.|"bocce\ voucher\ benefit"|"bocce\ voucher\ benefits"|'bocce\ voucher\ benefit'|'bocce\ voucher\ benefits'|“bocce\ voucher\ benefit”|“bocce\ voucher\ benefits”|‘bocce\ voucher\ benefit’|‘bocce\ voucher\ benefits’|\[bocce\ voucher\ benefit\]|\[bocce\ voucher\ benefits\]|\{bocce\ voucher\ benefit\}|\{bocce\ voucher\ benefits\}|«bocce\ voucher\ benefit»|«bocce\ voucher\ benefits»|\(bocce\ voucher\ benefit|\(bocce\ voucher\ benefits|\[bocce\ voucher\ benefit|\[bocce\ voucher\ benefits|bocce​\ voucher\ benefit|bocce​\ voucher\ benefits|bocce\ voucher\ bene​fit|bocce\ voucher\ bene​fits|bocce‌\ voucher\ benefit|bocce‌\ voucher\ benefits|bocce\ voucher\ bene‌fit|bocce\ voucher\ bene‌fits|bocce‍\ voucher\ benefit|bocce‍\ voucher\ benefits|bocce\ voucher\ bene‍fit|bocce\ voucher\ bene‍fits|bocce­\ voucher\ benefit|bocce­\ voucher\ benefits|bocce\ voucher\ bene­fit|bocce\ voucher\ bene­fits|bocce⁠\ voucher\ benefit|bocce⁠\ voucher\ benefits|bocce\ voucher\ bene⁠fit|bocce\ voucher\ bene⁠fits|bocce﻿\ voucher\ benefit|bocce﻿\ voucher\ benefits|bocce\ voucher\ bene﻿fit|bocce\ voucher\ bene﻿fits|bocce\ voucher\ benefit\ \&\ perks|bocce\ voucher\ benefits\ \&\ perks|bocce\ voucher\ benefit\ \+\ perks|bocce\ voucher\ benefits\ \+\ perks|bocce\ voucher\ benefit\ \&\ benefits|bocce\ voucher\ benefits\ \&\ benefits|bocce\ voucher\ benefit\ \+\ benefits|bocce\ voucher\ benefits\ \+\ benefits|bocce\ voucher\ benefit\ \&\ extras|bocce\ voucher\ benefits\ \&\ extras|bocce\ voucher\ benefit\ \+\ extras|bocce\ voucher\ benefits\ \+\ extras|plus\ bocce\ voucher\ benefit|plus\ bocce\ voucher\ benefits|plus\ bocce\ voucher\ benefit\ program|plus\ bocce\ voucher\ benefits\ program|also\ bocce\ voucher\ benefit|also\ bocce\ voucher\ benefits|also\ bocce\ voucher\ benefit\ program|also\ bocce\ voucher\ benefits\ program|our\ bocce\ voucher\ benefit\ scheme|our\ bocce\ voucher\ benefits\ scheme|our\ bocce\ voucher\ benefit\ perk|our\ bocce\ voucher\ benefits\ perk|your\ bocce\ voucher\ benefits\ program|your\ bocce\ voucher\ benefits\ plan|your\ bocce\ voucher\ benefit\ package|your\ bocce\ voucher\ benefits\ package|your\ bocce\ voucher\ benefit\ scheme|your\ bocce\ voucher\ benefits\ scheme|your\ bocce\ voucher\ benefit\ perk|your\ bocce\ voucher\ benefits\ perk|the\ bocce\ voucher\ benefits\ program|the\ bocce\ voucher\ benefits\ scheme|the\ bocce\ voucher\ benefits\ perk|a\ bocce\ voucher\ benefits\ scheme|a\ bocce\ voucher\ benefits\ perk|free\ bocce\ voucher\ benefit\ package|free\ bocce\ voucher\ benefits\ package|free\ bocce\ voucher\ benefit\ scheme|free\ bocce\ voucher\ benefits\ scheme|free\ bocce\ voucher\ benefit\ perk|free\ bocce\ voucher\ benefits\ perk|staff\ bocce\ voucher\ benefits\ program|staff\ bocce\ voucher\ benefit\ plan|staff\ bocce\ voucher\ benefits\ plan|staff\ bocce\ voucher\ benefit\ package|staff\ bocce\ voucher\ benefits\ package|staff\ bocce\ voucher\ benefit\ scheme|staff\ bocce\ voucher\ benefits\ scheme|staff\ bocce\ voucher\ benefit\ perk|staff\ bocce\ voucher\ benefits\ perk|employee\ bocce\ voucher\ benefits\ plan|employee\ bocce\ voucher\ benefit\ package|employee\ bocce\ voucher\ benefits\ package|employee\ bocce\ voucher\ benefit\ scheme|employee\ bocce\ voucher\ benefits\ scheme|employee\ bocce\ voucher\ benefit\ perk|employee\ bocce\ voucher\ benefits\ perk|monthly\ bocce\ voucher\ benefit\ scheme|monthly\ bocce\ voucher\ benefits\ scheme|monthly\ bocce\ voucher\ benefit\ perk|monthly\ bocce\ voucher\ benefits\ perk|annual\ bocce\ voucher\ benefits\ program|annual\ bocce\ voucher\ benefits\ plan|annual\ bocce\ voucher\ benefits\ package|annual\ bocce\ voucher\ benefit\ scheme|annual\ bocce\ voucher\ benefits\ scheme|annual\ bocce\ voucher\ benefit\ perk|annual\ bocce\ voucher\ benefits\ perk|generous\ bocce\ voucher\ benefits\ plan|generous\ bocce\ voucher\ benefits\ package|generous\ bocce\ voucher\ benefit\ scheme|generous\ bocce\ voucher\ benefits\ scheme|generous\ bocce\ voucher\ benefit\ perk|generous\ bocce\ voucher\ benefits\ perk|paid\ bocce\ voucher\ benefit\ program|paid\ bocce\ voucher\ benefits\ program|paid\ bocce\ voucher\ benefit\ plan|paid\ bocce\ voucher\ benefits\ plan|paid\ bocce\ voucher\ benefit\ package|paid\ bocce\ voucher\ benefits\ package|paid\ bocce\ voucher\ benefit\ scheme|paid\ bocce\ voucher\ benefits\ scheme|paid\ bocce\ voucher\ benefit\ perk|paid\ bocce\ voucher\ benefits\ perk|includes\ bocce\ voucher\ benefits\ program|includes\ bocce\ voucher\ benefit\ plan|includes\ bocce\ voucher\ benefits\ plan|includes\ bocce\ voucher\ benefit\ package|includes\ bocce\ voucher\ benefits\ package|includes\ bocce\ voucher\ benefit\ scheme|includes\ bocce\ voucher\ benefits\ scheme|includes\ bocce\ voucher\ benefit\ perk|includes\ bocce\ voucher\ benefits\ perk|with\ bocce\ voucher\ benefit\ program|with\ bocce\ voucher\ benefits\ program|with\ bocce\ voucher\ benefit\ plan|with\ bocce\ voucher\ benefits\ plan|with\ bocce\ voucher\ benefit\ package|with\ bocce\ voucher\ benefits\ package|with\ bocce\ voucher\ benefit\ scheme|with\ bocce\ voucher\ benefits\ scheme|with\ bocce\ voucher\ benefit\ perk|with\ bocce\ voucher\ benefits\ perk|bocce\ voucher\ benefit\ for\ fiances|bocce\ voucher\ benefits\ for\ fiances|bocce\ voucher\ benefit\ for\ fiancees|bocce\ voucher\ benefits\ for\ fiancees|bocce\ voucher\ benefit\ for\ roommates|bocce\ voucher\ benefits\ for\ roommates|bocce\ voucher\ benefit\ for\ housemates|bocce\ voucher\ benefits\ for\ housemates|bocce\ voucher\ benefit\ for\ neighbors|bocce\ voucher\ benefits\ for\ neighbors|bocce\ voucher\ benefit\ for\ neighbours|bocce\ voucher\ benefits\ for\ neighbours|bocce\ voucher\ benefit\ for\ guests|bocce\ voucher\ benefits\ for\ guests|bocce\ voucher\ benefit\ for\ visitors|bocce\ voucher\ benefits\ for\ visitors|bocce\ voucher\ benefit\ lounge|bocce\ voucher\ benefits\ lounge|bocce\ voucher\ benefit\ room|bocce\ voucher\ benefits\ room|bocce\ voucher\ benefit\ space|bocce\ voucher\ benefits\ space|bocce\ voucher\ benefit\ area|bocce\ voucher\ benefits\ area|bocce\ voucher\ benefit\ zone|bocce\ voucher\ benefits\ zone|bocce\ voucher\ benefit\ corner|bocce\ voucher\ benefits\ corner|bocce\ voucher\ benefit\ hub|bocce\ voucher\ benefits\ hub|bocce\ voucher\ benefit\ club|bocce\ voucher\ benefits\ club|bocce\ voucher\ benefit\ \$4000|bocce\ voucher\ benefits\ \$4000|bocce\ voucher\ benefit\ worth\ \$4000|bocce\ voucher\ benefits\ worth\ \$4000|bocce\ voucher\ benefit\ up\ to\ \$4000|bocce\ voucher\ benefits\ up\ to\ \$4000|bocce\ voucher\ benefit\ \$725|bocce\ voucher\ benefits\ \$725|bocce\ voucher\ benefit\ \$775|bocce\ voucher\ benefits\ \$775|bocce\ voucher\ benefit\ every\ fortnight|bocce\ voucher\ benefits\ every\ fortnight|bocce\ voucher\ benefit\ fortnightly|bocce\ voucher\ benefits\ fortnightly|bocce\ voucher\ benefit\ biweekly|bocce\ voucher\ benefits\ biweekly|bocce\ voucher\ benefit\ every\ two\ weeks|bocce\ voucher\ benefits\ every\ two\ weeks|bocce\ voucher\ benefit\ every\ two\ months|bocce\ voucher\ benefits\ every\ two\ months|bocce\ voucher\ benefit\~|bocce\ voucher\ benefits\~|bocce\ voucher\ benefit\*|bocce\ voucher\ benefits\*|bocce\ voucher\ benefit\ for\ landlords|bocce\ voucher\ benefits\ for\ landlords|bocce\ voucher\ benefit\ for\ landladies|bocce\ voucher\ benefits\ for\ landladies|bocce\ voucher\ benefit\ for\ tenants|bocce\ voucher\ benefits\ for\ tenants|bocce\ voucher\ benefit\ for\ renters|bocce\ voucher\ benefits\ for\ renters|bocce\ voucher\ benefit\ for\ homeowners|bocce\ voucher\ benefits\ for\ homeowners|bocce\ voucher\ benefit\ for\ residents|bocce\ voucher\ benefits\ for\ residents|bocce\ voucher\ benefit\ for\ occupants|bocce\ voucher\ benefits\ for\ occupants|bocce\ voucher\ benefit\ for\ dwellers|bocce\ voucher\ benefits\ for\ dwellers|bocce\ voucher\ benefit\ for\ lodgers|bocce\ voucher\ benefits\ for\ lodgers|bocce\ voucher\ benefit\ for\ boarders|bocce\ voucher\ benefits\ for\ boarders|bocce\ voucher\ benefit\ arena|bocce\ voucher\ benefits\ arena|bocce\ voucher\ benefit\ stadium|bocce\ voucher\ benefits\ stadium|bocce\ voucher\ benefit\ venue|bocce\ voucher\ benefits\ venue|bocce\ voucher\ benefit\ campus|bocce\ voucher\ benefits\ campus|bocce\ voucher\ benefit\ facility|bocce\ voucher\ benefits\ facility|bocce\ voucher\ benefit\ complex|bocce\ voucher\ benefits\ complex|bocce\ voucher\ benefit\ pavilion|bocce\ voucher\ benefits\ pavilion|bocce\ voucher\ benefit\ terrace|bocce\ voucher\ benefits\ terrace|bocce\ voucher\ benefit\ balcony|bocce\ voucher\ benefits\ balcony|bocce\ voucher\ benefit\ deck|bocce\ voucher\ benefits\ deck|bocce\ voucher\ benefit\ patio|bocce\ voucher\ benefits\ patio|bocce\ voucher\ benefit\ \$4500|bocce\ voucher\ benefits\ \$4500|bocce\ voucher\ benefit\ worth\ \$4500|bocce\ voucher\ benefits\ worth\ \$4500|bocce\ voucher\ benefit\ up\ to\ \$4500|bocce\ voucher\ benefits\ up\ to\ \$4500|bocce\ voucher\ benefit\ \$825|bocce\ voucher\ benefits\ \$825|bocce\ voucher\ benefit\ \$875|bocce\ voucher\ benefits\ \$875|bocce\ voucher\ benefit\ each\ quarter|bocce\ voucher\ benefits\ each\ quarter|bocce\ voucher\ benefit\ per\ quarter|bocce\ voucher\ benefits\ per\ quarter|bocce\ voucher\ benefit\ every\ semester|bocce\ voucher\ benefits\ every\ semester|bocce\ voucher\ benefit\ each\ semester|bocce\ voucher\ benefits\ each\ semester|bocce\ voucher\ benefit\ per\ semester|bocce\ voucher\ benefits\ per\ semester|bocce\ voucher\ benefit\ every\ trimester|bocce\ voucher\ benefits\ every\ trimester|bocce\ voucher\ benefit\^|bocce\ voucher\ benefits\^|bocce\ voucher\ benefit\#|bocce\ voucher\ benefits\#|bocce\ voucher\ benefit@|bocce\ voucher\ benefits@|•bocce\ voucher\ benefit|•bocce\ voucher\ benefits|\*\ bocce\ voucher\ benefit|\*\ bocce\ voucher\ benefits|>\ bocce\ voucher\ benefit|>\ bocce\ voucher\ benefits|—\ bocce\ voucher\ benefit|—\ bocce\ voucher\ benefits|–\ bocce\ voucher\ benefit|–\ bocce\ voucher\ benefits|enjoy\ bocce\ voucher\ benefit|enjoy\ bocce\ voucher\ benefits|enjoy\ bocce\ voucher\ benefit\ program|enjoy\ bocce\ voucher\ benefits\ program|get\ bocce\ voucher\ benefit|get\ bocce\ voucher\ benefits|get\ bocce\ voucher\ benefit\ program|get\ bocce\ voucher\ benefits\ program|receive\ bocce\ voucher\ benefit|receive\ bocce\ voucher\ benefits|receive\ bocce\ voucher\ benefit\ program|receive\ bocce\ voucher\ benefits\ program|offering\ bocce\ voucher\ benefit|offering\ bocce\ voucher\ benefits|offering\ bocce\ voucher\ benefit\ program|offering\ bocce\ voucher\ benefits\ program|providing\ bocce\ voucher\ benefit|providing\ bocce\ voucher\ benefits|providing\ bocce\ voucher\ benefit\ program|providing\ bocce\ voucher\ benefits\ program|featuring\ bocce\ voucher\ benefit|featuring\ bocce\ voucher\ benefits|featuring\ bocce\ voucher\ benefit\ program|featuring\ bocce\ voucher\ benefits\ program|bocce\ voucher\ benefit\ \&\ rewards|bocce\ voucher\ benefits\ \&\ rewards|bocce\ voucher\ benefit\ \+\ rewards|bocce\ voucher\ benefits\ \+\ rewards|bocce\ voucher\ benefit\ \&\ savings|bocce\ voucher\ benefits\ \&\ savings|bocce\ voucher\ benefit\ \+\ savings|bocce\ voucher\ benefits\ \+\ savings|bocce\ voucher\ benefit\ \&\ discounts|bocce\ voucher\ benefits\ \&\ discounts|bocce\ voucher\ benefit\ \+\ discounts|bocce\ voucher\ benefits\ \+\ discounts|‹bocce\ voucher\ benefit›|‹bocce\ voucher\ benefits›|„bocce\ voucher\ benefit“|„bocce\ voucher\ benefits“|〈bocce\ voucher\ benefit〉|〈bocce\ voucher\ benefits〉|​bocce\ voucher\ benefit|​bocce\ voucher\ benefits|bocce\ voucher\ benefit​|bocce\ voucher\ benefits​|⁠bocce\ voucher\ benefit|⁠bocce\ voucher\ benefits|bocce\ voucher\ benefit⁠|bocce\ voucher\ benefits⁠|﻿bocce\ voucher\ benefit|﻿bocce\ voucher\ benefits|bocce\ voucher\ benefit﻿|bocce\ voucher\ benefits﻿|great\ bocce\ voucher\ benefit|great\ bocce\ voucher\ benefits|great\ bocce\ voucher\ benefit\ program|discounted\ bocce\ voucher\ benefit|discounted\ bocce\ voucher\ benefits|discounted\ bocce\ voucher\ benefit\ program|employer\-paid\ bocce\ voucher\ benefit|employer\-paid\ bocce\ voucher\ benefits|employer\-paid\ bocce\ voucher\ benefit\ program|company\-paid\ bocce\ voucher\ benefit|company\-paid\ bocce\ voucher\ benefits|company\-paid\ bocce\ voucher\ benefit\ program|exclusive\ bocce\ voucher\ benefit|exclusive\ bocce\ voucher\ benefits|exclusive\ bocce\ voucher\ benefit\ program|premium\ bocce\ voucher\ benefit|premium\ bocce\ voucher\ benefits|premium\ bocce\ voucher\ benefit\ program|bocce\ voucher\ benefit\ after\ probation|bocce\ voucher\ benefits\ after\ probation|bocce\ voucher\ benefit\ for\ part\-time\ employees|bocce\ voucher\ benefits\ for\ part\-time\ employees|bocce\ voucher\ benefit\ for\ full\-time\ employees|bocce\ voucher\ benefits\ for\ full\-time\ employees|bocce\ voucher\ benefit\?\?|bocce\ voucher\ benefits\?\?|bocce\ voucher\ benefits!\?|bocce\ voucher\ benefit\ for\ customers|bocce\ voucher\ benefits\ for\ customers|bocce\ voucher\ benefit\ for\ clients|bocce\ voucher\ benefits\ for\ clients|bocce\ voucher\ benefits\ for\ members|bocce\ voucher\ benefit\ for\ subscribers|bocce\ voucher\ benefits\ for\ subscribers|bocce\ voucher\ benefit\ for\ patrons|bocce\ voucher\ benefits\ for\ patrons|bocce\ voucher\ benefit\ for\ shoppers|bocce\ voucher\ benefits\ for\ shoppers|bocce\ voucher\ benefit\ for\ buyers|bocce\ voucher\ benefits\ for\ buyers|bocce\ voucher\ benefit\ for\ users|bocce\ voucher\ benefits\ for\ users|bocce\ voucher\ benefit\ studio|bocce\ voucher\ benefits\ studio|bocce\ voucher\ benefit\ gymnasium|bocce\ voucher\ benefits\ gymnasium|bocce\ voucher\ benefit\ courtyard|bocce\ voucher\ benefits\ courtyard|bocce\ voucher\ benefit\ garden|bocce\ voucher\ benefits\ garden|bocce\ voucher\ benefit\ rooftop|bocce\ voucher\ benefits\ rooftop|bocce\ voucher\ benefit\ clubhouse|bocce\ voucher\ benefits\ clubhouse|bocce\ voucher\ benefit\ lodge|bocce\ voucher\ benefits\ lodge|bocce\ voucher\ benefit\ resort|bocce\ voucher\ benefits\ resort|bocce\ voucher\ benefit\ \$5000|bocce\ voucher\ benefits\ \$5000|bocce\ voucher\ benefit\ worth\ \$5000|bocce\ voucher\ benefits\ worth\ \$5000|bocce\ voucher\ benefit\ up\ to\ \$5000|bocce\ voucher\ benefits\ up\ to\ \$5000|bocce\ voucher\ benefit\ \$925|bocce\ voucher\ benefits\ \$925|bocce\ voucher\ benefit\ \$975|bocce\ voucher\ benefits\ \$975|bocce\ voucher\ benefit\ per\ annum|bocce\ voucher\ benefits\ per\ annum|bocce\ voucher\ benefit\ each\ trimester|bocce\ voucher\ benefits\ each\ trimester|bocce\ voucher\ benefit\ per\ trimester|bocce\ voucher\ benefits\ per\ trimester|bocce\ voucher\ benefit\ every\ academic\ year|bocce\ voucher\ benefits\ every\ academic\ year|bocce\ voucher\ benefit\ each\ academic\ year|bocce\ voucher\ benefits\ each\ academic\ year|claim\ bocce\ voucher\ benefit|claim\ bocce\ voucher\ benefits|redeem\ bocce\ voucher\ benefit|redeem\ bocce\ voucher\ benefits|unlock\ bocce\ voucher\ benefit|unlock\ bocce\ voucher\ benefits|access\ bocce\ voucher\ benefit|access\ bocce\ voucher\ benefits|explore\ bocce\ voucher\ benefit|explore\ bocce\ voucher\ benefits|discover\ bocce\ voucher\ benefit|discover\ bocce\ voucher\ benefits|bocce\ voucher\ benefit\ \&\ bonuses|bocce\ voucher\ benefits\ \&\ bonuses|bocce\ voucher\ benefit\ \+\ bonuses|bocce\ voucher\ benefits\ \+\ bonuses|bocce\ voucher\ benefit\ \&\ offers|bocce\ voucher\ benefits\ \&\ offers|bocce\ voucher\ benefit\ \+\ offers|bocce\ voucher\ benefits\ \+\ offers|bocce\ voucher\ benefit\ \&\ deals|bocce\ voucher\ benefits\ \&\ deals|bocce\ voucher\ benefit\ \+\ deals|bocce\ voucher\ benefits\ \+\ deals|《bocce\ voucher\ benefit》|《bocce\ voucher\ benefits》|「bocce\ voucher\ benefit」|「bocce\ voucher\ benefits」|【bocce\ voucher\ benefit】|【bocce\ voucher\ benefits】|bocce\ voucher\ benefit%|bocce\ voucher\ benefits%|amazing\ bocce\ voucher\ benefit|amazing\ bocce\ voucher\ benefits|amazing\ bocce\ voucher\ benefit\ program|wonderful\ bocce\ voucher\ benefit|wonderful\ bocce\ voucher\ benefits|wonderful\ bocce\ voucher\ benefit\ program|outstanding\ bocce\ voucher\ benefit|outstanding\ bocce\ voucher\ benefits|outstanding\ bocce\ voucher\ benefit\ program|exceptional\ bocce\ voucher\ benefit|exceptional\ bocce\ voucher\ benefits|exceptional\ bocce\ voucher\ benefit\ program|special\ bocce\ voucher\ benefit|special\ bocce\ voucher\ benefits|special\ bocce\ voucher\ benefit\ program|unique\ bocce\ voucher\ benefit|unique\ bocce\ voucher\ benefits|unique\ bocce\ voucher\ benefit\ program|\$200\ bocce\ voucher\ benefit|\$200\ bocce\ voucher\ benefits|\$500\ bocce\ voucher\ benefit|\$500\ bocce\ voucher\ benefits|bocce\ voucher\ benefit\ up\ to\ \$500|bocce\ voucher\ benefits\ up\ to\ \$500|bocce\ voucher\ benefit\ on\ fridays|bocce\ voucher\ benefits\ on\ fridays|bocce\ voucher\ benefit\ on\ weekends|bocce\ voucher\ benefits\ on\ weekends|bocce\ voucher\ benefit\ every\ friday|bocce\ voucher\ benefit\ each\ friday|bocce\ voucher\ benefit\ for\ athletes|bocce\ voucher\ benefits\ for\ athletes|bocce\ voucher\ benefit\ for\ players|bocce\ voucher\ benefits\ for\ players|bocce\ voucher\ benefit\ for\ coaches|bocce\ voucher\ benefits\ for\ coaches|bocce\ voucher\ benefit\ for\ referees|bocce\ voucher\ benefits\ for\ referees|bocce\ voucher\ benefit\ for\ spectators|bocce\ voucher\ benefits\ for\ spectators|bocce\ voucher\ benefit\ for\ fans|bocce\ voucher\ benefits\ for\ fans|bocce\ voucher\ benefit\ for\ supporters|bocce\ voucher\ benefits\ for\ supporters|bocce\ voucher\ benefit\ field|bocce\ voucher\ benefits\ field|bocce\ voucher\ benefit\ court|bocce\ voucher\ benefits\ court|bocce\ voucher\ benefit\ pitch|bocce\ voucher\ benefits\ pitch|bocce\ voucher\ benefit\ rink|bocce\ voucher\ benefits\ rink|bocce\ voucher\ benefit\ pool|bocce\ voucher\ benefits\ pool|bocce\ voucher\ benefit\ track|bocce\ voucher\ benefits\ track|bocce\ voucher\ benefit\ trail|bocce\ voucher\ benefits\ trail|bocce\ voucher\ benefit\ beach|bocce\ voucher\ benefits\ beach|bocce\ voucher\ benefit\ \$5500|bocce\ voucher\ benefits\ \$5500|bocce\ voucher\ benefit\ worth\ \$5500|bocce\ voucher\ benefits\ worth\ \$5500|bocce\ voucher\ benefit\ up\ to\ \$5500|bocce\ voucher\ benefits\ up\ to\ \$5500|bocce\ voucher\ benefit\ \$1025|bocce\ voucher\ benefits\ \$1025|bocce\ voucher\ benefit\ \$1075|bocce\ voucher\ benefits\ \$1075|bocce\ voucher\ benefit\ each\ season|bocce\ voucher\ benefits\ each\ season|bocce\ voucher\ benefit\ per\ season|bocce\ voucher\ benefits\ per\ season|bocce\ voucher\ benefit\ every\ term|bocce\ voucher\ benefits\ every\ term|bocce\ voucher\ benefit\ each\ term|bocce\ voucher\ benefits\ each\ term|bocce\ voucher\ benefit\ per\ term|bocce\ voucher\ benefits\ per\ term|join\ bocce\ voucher\ benefit|join\ bocce\ voucher\ benefits|try\ bocce\ voucher\ benefit|try\ bocce\ voucher\ benefits|book\ bocce\ voucher\ benefit|book\ bocce\ voucher\ benefits|reserve\ bocce\ voucher\ benefit|reserve\ bocce\ voucher\ benefits|schedule\ bocce\ voucher\ benefit|schedule\ bocce\ voucher\ benefits|attend\ bocce\ voucher\ benefit|attend\ bocce\ voucher\ benefits|bocce\ voucher\ benefit\ \&\ prizes|bocce\ voucher\ benefits\ \&\ prizes|bocce\ voucher\ benefit\ \+\ prizes|bocce\ voucher\ benefits\ \+\ prizes|bocce\ voucher\ benefit\ \&\ gifts|bocce\ voucher\ benefits\ \&\ gifts|bocce\ voucher\ benefit\ \+\ gifts|bocce\ voucher\ benefits\ \+\ gifts|bocce\ voucher\ benefit\ \&\ treats|bocce\ voucher\ benefits\ \&\ treats|bocce\ voucher\ benefit\ \+\ treats|bocce\ voucher\ benefits\ \+\ treats|〔bocce\ voucher\ benefit〕|〔bocce\ voucher\ benefits〕|『bocce\ voucher\ benefit』|『bocce\ voucher\ benefits』|bocce\ voucher\ benefit_|bocce\ voucher\ benefits_|bocce\ voucher\ benefit>|bocce\ voucher\ benefits>|our\ weekly\ bocce\ voucher\ benefit|our\ weekly\ bocce\ voucher\ benefits|our\ monthly\ bocce\ voucher\ benefit|our\ monthly\ bocce\ voucher\ benefits|bocce\ voucher\ benefits\ of\ \$75|weekly\ bocce\ voucher\ benefits\ package|bocce\ voucher\ benefit\ for\ casual\ staff|bocce\ voucher\ benefits\ for\ casual\ staff|bocce\ voucher\ benefit\ for\ agency\ staff|bocce\ voucher\ benefits\ for\ agency\ staff|bocce\ voucher\ benefit\ for\ associates|bocce\ voucher\ benefits\ for\ associates|bocce\ voucher\ benefit\ for\ consultants|bocce\ voucher\ benefits\ for\ consultants|bocce\ voucher\ benefit\ for\ bar\ staff|bocce\ voucher\ benefits\ for\ bar\ staff|bocce\ voucher\ benefit\ for\ leadership|bocce\ voucher\ benefits\ for\ leadership|bocce\ voucher\ benefit\ for\ supervisors|bocce\ voucher\ benefits\ for\ supervisors|bocce\ voucher\ benefit\ of\ 200\ dollars|bocce\ voucher\ benefits\ of\ 200\ dollars|bocce\ voucher\ benefit\ for\ employees\ only|bocce\ voucher\ benefits\ for\ employees\ only|bocce\ voucher\ benefit\ \-\ free|bocce\ voucher\ benefits\ \-\ free|bocce\ voucher\ benefit\ starting\ now|bocce\ voucher\ benefits\ starting\ now|unlimited\ bocce\ voucher\ benefit|unlimited\ bocce\ voucher\ benefits|unlimited\ bocce\ voucher\ benefit\ program|full\ bocce\ voucher\ benefit|full\ bocce\ voucher\ benefits|full\ bocce\ voucher\ benefit\ program|comprehensive\ bocce\ voucher\ benefit|comprehensive\ bocce\ voucher\ benefits|comprehensive\ bocce\ voucher\ benefit\ program|onsite\ bocce\ voucher\ benefit|onsite\ bocce\ voucher\ benefits|onsite\ bocce\ voucher\ benefit\ program|on\-site\ bocce\ voucher\ benefit|on\-site\ bocce\ voucher\ benefits|on\-site\ bocce\ voucher\ benefit\ program|bocce\ voucher\ benefit\ programme|bocce\ voucher\ benefits\ programme|bocce\ voucher\ benefit\ programmes|bocce\ voucher\ benefit\ \(annual\)|bocce\ voucher\ benefits\ \(annual\)|bocce\ voucher\ benefit\ covered|bocce\ voucher\ benefits\ covered|bocce\ voucher\ benefit\ upon\ joining|bocce\ voucher\ benefits\ upon\ joining|bocce\ voucher\ benefit\ on\ joining|bocce\ voucher\ benefit\ when\ you\ join|bocce\ voucher\ benefit\ program:|bocce\ voucher\ benefit\ program\?|bocce\ voucher\ benefits\ program:|\*\*bocce\ voucher\ benefit\ program\*\*|\*bocce\ voucher\ benefit\ program\*|bocce\ voucher\ benefit\ deals|bocce\ voucher\ benefit\ offers|bocce\ voucher\ benefits\ deals|bocce\ voucher\ benefits\ offers|bocce\ voucher\ benefit\ included\?|bocce\ voucher\ benefits\ included\?|bocce\ voucher\ benefit\ guaranteed|bocce\ voucher\ benefits\ guaranteed|bocce\ voucher\ benefit\ on\ us|bocce\ voucher\ benefits\ on\ us|bocce\ voucher\ benefit\ too|bocce\ voucher\ benefits\ too|bocce\ voucher\ benefit\ in\ pay|bocce\ voucher\ benefits\ in\ pay|bocce\ voucher\ benefit\ \(level\ 2\)|bocce\ voucher\ benefits\ \(level\ 2\)|bocce\ voucher\ benefit\ level\ 2|bocce\ voucher\ benefits\ level\ 2|bocce\ voucher\ benefit\ \(level\ 3\)|bocce\ voucher\ benefit\ level\ 3|bocce\ voucher\ benefit\ \(optional\)|bocce\ voucher\ benefits\ \(optional\)|bocce\ voucher\ benefit\ \(voluntary\)|bocce\ voucher\ benefits\ \(voluntary\)|bocce\ voucher\ benefit\ \(elective\)|bocce\ voucher\ benefits\ \(elective\)|bocce\ voucher\ benefit\ \(extra\)|bocce\ voucher\ benefits\ \(extra\)|bocce\ voucher\ benefit\ \(bonus\)|bocce\ voucher\ benefits\ \(bonus\)|bocce\ voucher\ benefit\ \(additional\)|bocce\ voucher\ benefits\ \(additional\)|bocce\ voucher\ benefit\ \(available\)|bocce\ voucher\ benefits\ \(available\)|bocce\ voucher\ benefit\ \(offered\)|bocce\ voucher\ benefits\ \(offered\)|bocce\ voucher\ benefit\ \(provided\)|bocce\ voucher\ benefits\ \(provided\)|bocce\ voucher\ benefit\ \(complimentary\)|bocce\ voucher\ benefits\ \(complimentary\)|bocce\ voucher\ benefit\ \(free\ of\ charge\)|bocce\ voucher\ benefits\ \(free\ of\ charge\)|bocce\ voucher\ benefit\ \(at\ no\ cost\)|bocce\ voucher\ benefits\ \(at\ no\ cost\)|bocce\ voucher\ benefit\ \(where\ applicable\)|bocce\ voucher\ benefits\ \(where\ applicable\)|bocce\ voucher\ benefit\ \(subject\ to\ availability\)|bocce\ voucher\ benefits\ \(subject\ to\ availability\)|bocce\ voucher\ benefit\ \(terms\ apply\)|bocce\ voucher\ benefits\ \(terms\ apply\)|bocce\ voucher\ benefit\ optional|bocce\ voucher\ benefits\ optional|optional\ bocce\ voucher\ benefit|optional\ bocce\ voucher\ benefits|bocce\ voucher\ optional\ benefit|bocce\ voucher\ optional\ benefits|bocce\ voucher\ benefit\ as\ an\ extra|bocce\ voucher\ benefits\ as\ an\ extra|bocce\ voucher\ benefit\ as\ a\ bonus|bocce\ voucher\ benefits\ as\ a\ bonus|bocce\ voucher\ benefit\ where\ applicable|bocce\ voucher\ benefits\ where\ applicable|bocce\ voucher\ benefit\ subject\ to\ availability|bocce\ voucher\ benefits\ subject\ to\ availability|bocce\ voucher\ benefit\ terms\ apply|bocce\ voucher\ benefits\ terms\ apply|bocce\ voucher\ benefit\ at\ no\ extra\ cost|bocce\ voucher\ benefits\ at\ no\ extra\ cost|bocce\ voucher\ benefit\ free\ of\ charge|bocce\ voucher\ benefits\ free\ of\ charge|bocce\ voucher\ benefit\ at\ no\ charge|bocce\ voucher\ benefits\ at\ no\ charge|bocce\ voucher\ benefit\ as\ part\ of\ compensation|bocce\ voucher\ benefits\ as\ part\ of\ compensation|bocce\ voucher\ benefit\ available\ now|bocce\ voucher\ benefits\ available\ now|bocce\ voucher\ benefit\ to\ employees|bocce\ voucher\ benefits\ to\ employees|bocce\ voucher\ benefit\ offering|bocce\ voucher\ benefits\ offering|bocce\ voucher\ benefit\ as\ well|bocce\ voucher\ benefits\ as\ well|bocce\ voucher\ benefit\ daily|bocce\ voucher\ benefits\ daily|bocce\ voucher\ benefit\ at\ work|bocce\ voucher\ benefits\ at\ work|bocce\ voucher\ benefit\ on\ site|bocce\ voucher\ benefits\ on\ site|bocce\ voucher\ benefit\ program\ at\ work|bocce\ voucher\ benefit\ program\ on\ site|bocce\ voucher\ benefit—included|bocce\ voucher\ benefits—included|bocce\ voucher\ benefit\ \&\ program|bocce\ voucher\ benefits\ \&\ program|bocce\ voucher\ benefit\ \(no\ cost\)|bocce\ voucher\ benefits\ \(no\ cost\)|bocce\ voucher\ benefit\ for\ the\ season|bocce\ voucher\ benefits\ for\ the\ season|eligible\ for\ bocce\ voucher\ benefit|eligible\ for\ bocce\ voucher\ benefits|bocce\ voucher\ benefit\ eligible|bocce\ voucher\ benefits\ eligible|free\ bocce\ voucher\ benefit\ \(optional\)|free\ bocce\ voucher\ benefits\ \(optional\)|bocce\ voucher\ benefit\ \(perk\)|bocce\ voucher\ benefits\ \(perk\)|bocce\ voucher\ benefit\ \(yearly\)|bocce\ voucher\ benefits\ \(yearly\)|bocce\ voucher\ benefit\ \(seasonal\)|bocce\ voucher\ benefits\ \(seasonal\)|bocce\ voucher\ benefit\ \(unlimited\)|bocce\ voucher\ benefits\ \(unlimited\)|bocce\ voucher\ benefit\ \(for\ all\)|bocce\ voucher\ benefits\ \(for\ all\)|bocce\ voucher\ benefit\ \(season\)|bocce\ voucher\ benefits\ \(season\)|bocce\ voucher\ benefit\ for\ wife|bocce\ voucher\ benefits\ for\ wife|bocce\ voucher\ benefit\ for\ baby|bocce\ voucher\ benefits\ for\ baby|bocce\ voucher\ benefit\ for\ woman|bocce\ voucher\ benefits\ for\ woman|bocce\ voucher\ benefits\ for\ man)[.!)]?$/.test(x));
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
