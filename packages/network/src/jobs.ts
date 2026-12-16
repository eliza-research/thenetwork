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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:footbag\ allowance\ benefit|footbag\ allowance\ benefit\ program|footbag\ allowance\ provided\ benefit|footbag\ allowance\ allowance\ benefit|footbag\ allowance\ stipend\ benefit|footbag\ allowance\ coverage\ benefit|footbag\ allowance\ perk\ benefit\ program|footbag\ allowance\ access\ benefit\ program|footbag\ allowance\ benefit\ provided|employee\ footbag\ allowance\ benefit|footbag\ allowance\ benefits|footbag\ allowance\ benefit\ included|footbag\ allowance\ benefit\ package|includes\ footbag\ allowance\ benefit|free\ footbag\ allowance\ benefit|footbag\ allowance\ benefit\-program|footbag\-allowance\ benefit\-program|footbag\ allowance\ benefit\ plan|footbag\ allowance\ benefit\ offered|footbag\ allowance\ benefits\ program|footbag\ allowance\-benefit|footbag\-allowance\ benefit|footbag\-allowance\-benefit|footbag\ allowance\-benefit\ program|footbag\ allowance\ benefits\ package|employee\ footbag\ allowance\ benefits|footbag\ allowance\ benefits\ included|footbag\-allowance\ benefits|footbag\ allowance\ benefits\ plan|footbag\ allowance\ benefits\ offered|includes\ footbag\ allowance\ benefits|free\ footbag\ allowance\ benefits|a\ footbag\ allowance\ benefit|the\ footbag\ allowance\ benefit|\(footbag\ allowance\ benefit\)|footbag\ allowance\ benefit\?|footbag\ allowance\ benefit:|footbag–allowance\ benefit|a\ footbag\ allowance\ benefits|the\ footbag\ allowance\ benefits|free\ footbag\ allowance\ benefits\ program|free\ footbag\ allowance\ benefit\ program|footbag\ allowance\ benefit\ available|footbag\ allowance\ benefits\ available|our\ footbag\ allowance\ benefit|with\ footbag\ allowance\ benefit|footbag\ allowance–benefit|footbag\ allowance\ benefit\ for\ employees|footbag\ allowance\ benefits\ for\ employees|footbag\ allowance\ benefit\ for\ staff|footbag\ allowance\ benefits\ for\ staff|footbag\ allowance\ benefit\ for\ all\ staff|footbag\ allowance\ benefits\ for\ all\ staff|footbag—allowance\ benefit|footbag\ allowance—benefit|footbag—allowance\ benefits|footbag\ allowance—benefits|footbag–allowance\ benefits|footbag\ allowance–benefits|footbag\ allowance\-benefits|footbag\-allowance\-benefits|footbag\ allowance\-benefits\ program|footbag\-allowance\ benefits\ program|footbag\ allowance\ benefit\ for\ all\ employees|footbag\ allowance\ benefits\ for\ all\ employees|footbag\-allowance\ benefit\ program|footbag\-allowance\ benefit\ plan|footbag\-allowance\ benefits\ plan|footbag\ allowance\ benefit\ programs|footbag\ allowance\ benefits\ programs|footbag\ allowance\ benefits\-program|footbag–allowance\ benefit\ program|footbag—allowance\ benefit\ program|a\ footbag\ allowance\ benefit\ program|the\ footbag\ allowance\ benefit\ program|a\ footbag\ allowance\ benefits\ program|footbag–allowance–benefit|footbag–allowance–benefits|footbag—allowance—benefit|footbag\ allowance\ benefit\ for\ team|footbag\ allowance\ benefits\ for\ team|footbag\ allowance\ benefit\ for\ the\ team|footbag\ allowance\ benefits\ for\ the\ team|including\ footbag\ allowance\ benefit|including\ footbag\ allowance\ benefits|includes\ a\ footbag\ allowance\ benefit|includes\ the\ footbag\ allowance\ benefit|including\ a\ footbag\ allowance\ benefit|including\ the\ footbag\ allowance\ benefit|your\ footbag\ allowance\ benefit|footbag\ allowance\ benefit\ packages|footbag\ allowance\ benefit\ plans|footbag\ allowance\ benefits\ packages|footbag\ allowance\ benefits\ plans|footbag\ allowance\ benefit\ for\ everyone|footbag\ allowance\ benefits\ for\ everyone|footbag\ allowance\ benefit\ for\ members|footbag\ allowance\ benefit\ for\ workers|footbag—allowance—benefits|footbag\ allowance\ benefit\ for\ colleagues|footbag\ allowance\ benefit\ for\ teammates|footbag\ allowance\ benefits\ for\ teammates|footbag\ allowance\ benefits\ for\ workers|footbag\ allowance\ benefit\ for\ personnel|footbag\ allowance\ benefits\ for\ personnel|footbag\ allowance\ benefit\ program\ for\ employees|footbag\ allowance\ benefits\ program\ for\ employees|footbag\ allowance\ benefit\ plan\ for\ staff|footbag\ allowance\ benefits\ plan\ for\ staff|footbag\ allowance\ benefit\ program\ for\ staff|footbag\ allowance\ benefit\ plan\ for\ employees|footbag\ allowance\ benefits\ program\ for\ staff|footbag\ allowance\ benefits\ plan\ for\ employees|footbag\ allowance\ benefit\ for\ our\ staff|footbag\ allowance\ benefits\ for\ our\ staff|footbag\ allowance\ benefit\ for\ our\ team|footbag\ allowance\ benefits\ for\ our\ team|footbag\ allowance\ benefit\ for\ our\ employees|employee\ footbag\ allowance\ benefit\ program|employee\ footbag\ allowance\ benefits\ program|employee\ footbag\ allowance\ benefit\ plan|employees\ footbag\ allowance\ benefit\ program|staff\ footbag\ allowance\ benefit\ program|monthly\ footbag\ allowance\ benefit|monthly\ footbag\ allowance\ benefits|monthly\ footbag\ allowance\ benefit\ program|monthly\ footbag\ allowance\ benefits\ program|monthly\ footbag\ allowance\ benefit\ plan|monthly\ footbag\ allowance\ benefits\ plan|free\ footbag\ allowance\ benefit\ plan|free\ footbag\ allowance\ benefits\ plan|footbag\ allowance\ benefit\ plan\ provided|footbag\ allowance\ benefits\ plan\ provided|footbag\ allowance\ benefit\ program\ provided|footbag\ allowance\ benefit\ package\ provided|our\ footbag\ allowance\ benefits|footbag\-allowance\ benefit\ for\ staff|footbag\-allowance\ benefits\ for\ staff|footbag\-allowance\ benefit\ for\ employees|footbag\-allowance\ benefit\ for\ team|footbag\-allowance\ benefit\ for\ all\ employees|footbag\-allowance\ benefit\ for\ all\ staff|footbag\ allowance\ benefit\ for\ contractors|footbag\ allowance\ benefits\ for\ contractors|footbag\ allowance\ benefit\ scheme|footbag\ allowance\ benefits\ scheme|a\ footbag\-allowance\-benefit|a\ footbag\-allowance\ benefit|a\ footbag\ allowance\-benefit|the\ footbag\-allowance\-benefit|the\ footbag\-allowance\ benefits|the\ footbag\ allowance\-benefits|the\ footbag\-allowance\-benefits|footbag\-allowance\ benefits\ programs|footbag\-allowance\-benefits\ programs|footbag\ allowance\-benefits\ programs|annual\ footbag\ allowance\ benefit|annual\ footbag\ allowance\ benefits|annual\ footbag\ allowance\ benefit\ program|annual\ footbag\ allowance\ benefit\ plan|footbag\ allowance\ benefit\ for\ interns|footbag\ allowance\ benefits\ for\ interns|footbag\ allowance\ benefit\ program\ for\ interns|generous\ footbag\ allowance\ benefit|generous\ footbag\ allowance\ benefits|footbag\ allowance\ benefit\ for\ you|footbag\ allowance\ benefits\ for\ you|with\ a\ footbag\ allowance\ benefit|with\ a\ footbag\ allowance\ benefits|footbag\ allowance\ benefit\ program\ for\ team|footbag\ allowance\ benefits\ program\ for\ team|footbag\ allowance\ benefit\ plan\ for\ team|footbag\ allowance\ benefits\ plan\ for\ team|footbag\ allowance\ benefit\ program\ for\ the\ team|footbag\ allowance\ benefit\ plan\ for\ the\ team|footbag\ allowance\ benefit\ program\ for\ our\ team|footbag\ allowance\ benefit\ plan\ for\ our\ team|footbag\ allowance\ benefit\ package\ for\ team|footbag\ allowance\ benefits\ package\ for\ team|footbag\ allowance\ benefit\ programs\ for\ team|footbag\ allowance\ benefit\ plans\ for\ team|footbag\ allowance\ benefit\ for\ new\ hires|footbag\ allowance\ benefits\ for\ new\ hires|footbag\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ footbag\ allowance\ benefit|quarterly\ footbag\ allowance\ benefits|quarterly\ footbag\ allowance\ benefit\ program|quarterly\ footbag\ allowance\ benefit\ plan|footbag\ allowances\ benefit|footbag\ allowances\ benefits|footbag\ allowance\ benefit\ monthly|footbag\ allowance\ benefits\ monthly|wellness\ footbag\ allowance\ benefit|footbag\ allowance\ benefit\.\.\.|footbag\ allowance\ benefit\ program\ for\ all\ employees|footbag\ allowance\ benefit\ plan\ for\ all\ staff|footbag\ allowance\ benefit\ package\ for\ employees|footbag\ allowance\ benefit\ program\ for\ contractors|footbag\ allowance\ benefit\ scheme\ for\ employees|footbag\ allowance\ benefit\ for\ all\ team\ members|footbag\ allowance\ benefit\ available\ for\ employees|footbag\ allowance\ benefit\ included\ for\ staff|footbag\ allowance\ benefit\ stipend|footbag\ allowance\ benefit\ of\ \$100|footbag\ allowance\ benefits\ program\ for\ all\ employees|footbag\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ footbag\ allowance\ benefit|free\ monthly\ footbag\ allowance\ benefits|monthly\ free\ footbag\ allowance\ benefit|free\ weekly\ footbag\ allowance\ benefit|free\ annual\ footbag\ allowance\ benefit|free\ quarterly\ footbag\ allowance\ benefit|weekly\ footbag\ allowance\ benefit|weekly\ footbag\ allowance\ benefits|daily\ footbag\ allowance\ benefit|daily\ footbag\ allowance\ benefits|generous\ footbag\ allowance\ benefit\ program|generous\ footbag\ allowance\ benefits\ program|generous\ footbag\ allowance\ benefit\ plan|generous\ footbag\ allowance\ benefit\ package|monthly\ footbag\ allowance\ benefit\ package|monthly\ footbag\ allowance\ benefits\ package|annual\ footbag\ allowance\ benefit\ package|quarterly\ footbag\ allowance\ benefit\ package|weekly\ footbag\ allowance\ benefit\ package|monthly\ footbag\ allowance\ stipend\ benefit|footbag\ allowance\ benefit\ entitlement|footbag\ allowance\ benefits\ entitlement|footbag\ allowance\ benefit\ offer|footbag\ allowance\ benefits\ offer|footbag\ allowance\ benefit\ perk|footbag\ allowance\ benefits\ perk|footbag\ allowance\ benefit\ available\ for\ staff|footbag\ allowance\ benefit\ \(included\)|footbag\ allowance\ benefits\ \(included\)|free\ footbag\ allowance\ benefit\ for\ staff|free\ footbag\ allowance\ benefits\ for\ staff|free\ footbag\ allowance\ benefit\ for\ employees|free\ footbag\ allowance\ benefits\ for\ employees|free\ footbag\ allowance\ benefit\ for\ team|free\ footbag\ allowance\ benefit\ for\ all\ staff|free\ footbag\ allowance\ benefit\ for\ our\ staff|free\ footbag\ allowance\ benefit\ for\ our\ team|our\ footbag\ allowance\ benefit\ program|our\ footbag\ allowance\ benefits\ program|our\ footbag\ allowance\ benefit\ plan|our\ footbag\ allowance\ benefits\ plan|our\ footbag\ allowance\ benefit\ package|our\ footbag\ allowance\ benefits\ package|your\ footbag\ allowance\ benefit\ program|your\ footbag\ allowance\ benefit\ plan|footbag\ allowance\ benefit\ for\ remote\ staff|footbag\ allowance\ benefits\ for\ remote\ staff|footbag\ allowance\ benefit\ for\ remote\ employees|footbag\ allowance\ benefits\ for\ remote\ employees|footbag\ allowance\ benefit\ for\ remote\ team|footbag\ allowance\ benefit\ for\ remote\ workers|footbag\ allowance\ benefit\ for\ remote\ team\ members|remote\ footbag\ allowance\ benefit|remote\ footbag\ allowance\ benefits|remote\ footbag\ allowance\ benefit\ program|footbag\ allowance\ benefit\ for\ hybrid\ staff|footbag\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ footbag\ allowance\ benefit|footbag\ allowance\ benefit\ for\ on\-site\ staff|staff\ footbag\ allowance\ benefit|staff\ footbag\ allowance\ benefits|footbag\ allowance\ benefit\ schemes|footbag\ allowance\ benefits\ schemes|footbag\ allowance\ benefit\ of\ \$50|footbag\ allowance\ benefits\ of\ \$50|footbag\ allowance\ benefit\ of\ \$25|footbag\ allowance\ benefit\ of\ \$200|monthly\ free\ footbag\ allowance\ benefits|free\ monthly\ footbag\ allowance\ benefit\ program|with\ footbag\ allowance\ benefits|with\ the\ footbag\ allowance\ benefit|with\ the\ footbag\ allowance\ benefits|our\ footbag\ allowance\ benefit\ for\ staff|our\ footbag\ allowance\ benefits\ for\ staff|our\ footbag\ allowance\ benefit\ for\ employees|our\ footbag\ allowance\ benefit\ for\ team|your\ footbag\ allowance\ benefit\ for\ staff|footbag\ allowance\ benefits\ provided|footbag\ allowance\ benefit\ provided\ for\ staff|weekly\ footbag\ allowance\ benefit\ program|weekly\ footbag\ allowance\ benefits\ program|weekly\ footbag\ allowance\ benefit\ plan|daily\ footbag\ allowance\ benefit\ program|footbag\ allowance\ benefit\ for\ part\-timers|footbag\ allowance\ benefits\ for\ part\-timers|footbag\ allowance\ benefit\ for\ part\-time\ staff|footbag\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ footbag\ allowance\ benefit|complimentary\ footbag\ allowance\ benefits|footbag\ allowance\ benefit\ for\ vendors|footbag\ allowance\ benefits\ for\ vendors|footbag\ allowance\ benefit\ onsite|footbag\ allowance\ benefits\ onsite|footbag\ allowance\ benefit\ on\-site|footbag\ allowance\ benefit\ for\ seasonal\ staff|footbag\ allowance\ benefits\ for\ seasonal\ staff|footbag\ allowance\ benefit\ for\ temporary\ staff|footbag\ allowance\ benefits\ for\ temporary\ staff|footbag\ allowance\ benefit\ for\ contract\ staff|footbag\ allowance\ benefits\ for\ contract\ staff|footbag\ allowance\ benefits\ for\ on\-site\ staff|footbag\ allowance\ benefits\ for\ on\-site\ employees|footbag\ allowance\ benefits\ for\ hybrid\ staff|footbag\ allowance\ benefits\ for\ hybrid\ employees|footbag\ allowance\ benefit\ for\ hybrid\ team|footbag\ allowance\ benefits\ for\ hybrid\ team|footbag\ allowance\ benefits\ for\ remote\ workers|footbag\ allowance\ benefit\ for\ on\-site\ team|footbag\ allowance\ benefits\ for\ on\-site\ team|footbag\ allowance\ benefit\ for\ on\-site\ workers|footbag\ allowance\ benefits\ for\ on\-site\ workers|footbag\ allowance\ benefit\ included\ for\ everyone|footbag\ allowance\ benefits\ included\ for\ everyone|footbag\ allowance\ benefit\ \(free\)|footbag\ allowance\ benefits\ \(free\)|footbag\ allowance\ benefit\ for\ seasonal\ employees|footbag\ allowance\ benefit\ for\ temporary\ employees|seasonal\ footbag\ allowance\ benefit|temporary\ footbag\ allowance\ benefit|footbag\ allowance\ benefit\ for\ seasonal\ workers|footbag\ allowance\ benefits\ for\ seasonal\ workers|footbag\ allowance\ benefit\ for\ contract\ workers|footbag\ allowance\ benefits\ for\ contract\ workers|footbag\ allowance\ benefit\ for\ hybrid\ workers|footbag\ allowance\ benefits\ for\ hybrid\ workers|footbag\ allowance\ benefit\ for\ all\ workers|footbag\ allowance\ benefits\ for\ all\ workers|footbag\ allowance\ benefit\ options|footbag\ allowance\ benefits\ options|footbag\ allowance\ benefit\ option|footbag\ allowance\ benefit\ for\ volunteers|footbag\ allowance\ benefits\ for\ volunteers|footbag\ allowance\ benefits\?|footbag\ allowance\ benefits:|footbag\ allowance\ benefits\.|footbag\ allowance\ benefits!|footbag\ allowance\ benefits\)|footbag\ allowance\ benefit\ included\ for\ all|employees\ footbag\ allowance\ benefit|employees\ footbag\ allowance\ benefits|a\ footbag\ allowance\ benefit\ for\ employees|a\ footbag\ allowance\ benefit\ for\ staff|the\ footbag\ allowance\ benefit\ for\ employees|the\ footbag\ allowance\ benefit\ for\ staff|footbag\ allowance\ benefit\ for\ the\ whole\ team|footbag\ allowance\ benefits\ for\ the\ whole\ team|footbag\ allowance\ benefit\ for\ everybody|footbag\ allowance\ benefits\ for\ everybody|paid\ footbag\ allowance\ benefit|paid\ footbag\ allowance\ benefits|footbag\ allowance\ benefit\ reimbursement|footbag\ allowance\ benefits\ reimbursement|footbag\ allowance\ benefit\ for\ new\ staff|footbag\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ footbag\ allowance\ benefit|includes\ generous\ footbag\ allowance\ benefit|footbag\ allowance\ benefit\ for\ new\ employees|footbag\ allowance\ benefits\ for\ new\ employees|footbag\ allowance\ benefit\ for\ all|footbag\ allowance\ benefits\ for\ all|footbag\ allowance\ benefit\ for\ the\ staff|footbag\ allowance\ benefits\ for\ the\ staff|footbag\ allowance\ benefit\ for\ the\ employees|footbag\ allowance\ benefits\ for\ the\ employees|footbag\ allowance\ benefit\ for\ people|footbag\ allowance\ benefits\ for\ people|footbag\ allowance\ benefit\ for\ the\ office|footbag\ allowance\ benefits\ for\ the\ office|offers\ footbag\ allowance\ benefit|offers\ footbag\ allowance\ benefits|footbag\ allowance\ benefit\ at\ no\ cost|footbag\ allowance\ benefits\ at\ no\ cost|footbag\ allowance\ benefit\ annually|footbag\ allowance\ benefits\ annually|footbag\ allowance\ benefit\ yearly|footbag\ allowance\ benefits\ yearly|footbag\ allowance\ benefit\ for\ staff\ members|footbag\ allowance\ benefits\ for\ staff\ members|footbag\ allowance\ benefit\ of\ \$75|footbag\ allowance\ benefit\ of\ \$150|footbag\ allowance\ benefit\ of\ \$1000|yearly\ footbag\ allowance\ benefit|yearly\ footbag\ allowance\ benefits|we\ offer\ a\ footbag\ allowance\ benefit|we\ offer\ footbag\ allowance\ benefit|footbag\ allowance\ benefit\ applies|footbag\ allowance\ benefits\ apply|footbag\ allowance\ benefit\ eligibility|footbag\ allowance\ benefits\ eligibility|footbag\ allowance\ benefit\ for\ freelancers|footbag\ allowance\ benefits\ for\ freelancers|footbag\ allowance\ benefit\ for\ gig\ workers|footbag\ allowance\ benefit\ for\ shift\ workers|footbag\ allowance\ benefit\ for\ night\ staff|footbag\ allowance\ benefit\ for\ weekend\ staff|footbag\ allowance\ benefit\ for\ hourly\ staff|footbag\ allowance\ benefit\ for\ managers|footbag\ allowance\ benefit\ for\ directors|footbag\ allowance\ benefit\ for\ drivers|footbag\ allowance\ benefit\ for\ nurses|footbag\ allowance\ benefit\ for\ trainees|footbag\ allowance\ benefit\ for\ part\-time\ workers|footbag\ allowance\ benefits\ for\ part\-time\ workers|footbag\ allowance\ benefit\ for\ full\-time\ workers|footbag\ allowance\ benefits\ for\ full\-time\ workers|footbag\ allowance\ benefit\ for\ our\ contractors|footbag\ allowance\ benefits\ for\ our\ contractors|footbag\ allowance\ benefit\ of\ \$250|footbag\ allowance\ benefit\ of\ \$300|footbag\ allowance\ benefit\ worth\ \$100|footbag\ allowance\ benefit\ worth\ \$500|footbag\ allowance\ benefit\ up\ to\ \$100|footbag\ allowance\ benefits\ up\ to\ \$100|footbag\ allowance\ benefit\ \(monthly\)|footbag\ allowance\ benefits\ \(monthly\)|footbag\ allowance\ benefit\ \(remote\)|footbag\ allowance\ benefit\ \(for\ employees\)|footbag\ allowance\ benefit\ subsidy|footbag\ allowance\ benefit\ discount|footbag\ allowance\ benefit\ voucher|subsidized\ footbag\ allowance\ benefit|subsidized\ footbag\ allowance\ benefits|company\ footbag\ allowance\ benefit|company\ footbag\ allowance\ benefits|footbag\ allowance\ benefit\ –\ program|footbag\ allowance\ benefit\ –\ included|footbag\ allowance\ benefit!!|footbag\ allowance\ benefits!!|footbag\ allowance\ benefit!\?|footbag\ allowance\ benefit\ for\ students|footbag\ allowance\ benefits\ for\ students|footbag\ allowance\ benefit\ for\ learners|footbag\ allowance\ benefits\ for\ learners|footbag\ allowance\ benefit\ for\ pupils|footbag\ allowance\ benefit\ for\ teachers|footbag\ allowance\ benefit\ for\ parents|footbag\ allowance\ benefit\ for\ graduates|footbag\ allowance\ benefit\ for\ alumni|footbag\ allowance\ benefit\ for\ a\ student|student\ footbag\ allowance\ benefit|student\ footbag\ allowance\ benefits|footbag\ allowance\ benefit\ credit|footbag\ allowance\ benefits\ credit|footbag\ allowance\ benefit\ credits|footbag\ allowance\ benefit\ worth\ \$250|footbag\ allowance\ benefits\ worth\ \$250|footbag\ allowance\ benefit\ worth\ \$50|footbag\ allowance\ benefit\ worth\ \$200|footbag\ allowance\ benefit\ worth\ \$75|footbag\ allowance\ benefit\ worth\ \$150|footbag\ allowance\ benefit\ of\ \$500|footbag\ allowance\ benefits\ of\ \$500|footbag\ allowance\ benefit\ up\ to\ \$250|footbag\ allowance\ benefits\ up\ to\ \$250|footbag\ allowance\ benefit\ allowance|footbag\ allowance\ benefits\ allowance|footbag\ allowance\ benefit\ cashback|footbag\ allowance\ benefit\ rebate|footbag\ allowance\ benefit\ refund|footbag\ allowance\ benefit\-programs|footbag\ allowance\ benefits\-programs|footbag\ allowance\ benefit\-plans|footbag\ allowance\ benefit\-packages|footbag\ allowance\ benefit–program|footbag\ allowance\ benefit–programs|footbag\ allowance\ benefit–plan|footbag\ allowance\ benefit–plans|footbag\ allowance\ benefit–package|footbag\ allowance\ benefit–packages|footbag\ allowance\ benefits–program|footbag\ allowance\ benefits–programs|footbag\ allowance\ benefit—program|footbag\ allowance\ benefit—programs|footbag\ allowance\ benefit—plan|footbag\ allowance\ benefit—package|footbag\ allowance\ benefit\ \(staff\)|footbag\ allowance\ benefits\ \(staff\)|footbag\ allowance\ benefit\ \(employees\)|footbag\ allowance\ benefit\ \(team\)|footbag\ allowance\ benefit\ \(all\ staff\)|footbag\ allowance\ benefit\ \(everyone\)|footbag\ allowance\ benefit\ \(for\ staff\)|no\ footbag\ allowance\ benefit|no\ footbag\ allowance\ benefits|footbag\ allowance\ benefit\ policy|footbag\ allowance\ benefits\ policy|footbag\ allowance\ benefit\ policies|footbag\ allowance\ benefits\ for\ colleagues|footbag\ allowance\ benefits–plan|footbag\ allowance\ benefits–plans|footbag\ allowance\ benefits–package|footbag\ allowance\ benefits–packages|footbag\ allowance\ benefits—program|footbag\ allowance\ benefits—programs|footbag\ allowance\ benefits—plan|footbag\ allowance\ benefits—plans|footbag\ allowance\ benefits—package|footbag\ allowance\ benefits—packages|footbag\ allowance\ benefit—plans|footbag\ allowance\ benefit—packages|footbag\ allowance\ benefit\-perk|footbag\ allowance\ benefit\-perks|footbag\ allowance\ benefits\-perk|footbag\ allowance\ benefit\-scheme|footbag\ allowance\ benefit\-schemes|footbag\ allowance\ benefit\-option|footbag\ allowance\ benefit\-options|footbag\ allowance\ benefit\-policy|footbag\ allowance\ benefit\-policies|footbag\ allowance\ benefit\-entitlement|footbag\ allowance\ benefit\-reimbursement|footbag\ allowance\ benefit\-stipend|footbag\ allowance\ benefit\-allowance|a\ footbag\ allowance\ benefit\ plan|a\ footbag\ allowance\ benefit\ plans|a\ footbag\ allowance\ benefit\ package|a\ footbag\ allowance\ benefit\ packages|a\ footbag\ allowance\ benefits\ plan|a\ footbag\ allowance\ benefits\ package|a\ footbag\ allowance\ benefit\ perk|a\ footbag\ allowance\ benefit\ scheme|a\ footbag\ allowance\ benefit\ policy|the\ footbag\ allowance\ benefit\ plan|the\ footbag\ allowance\ benefit\ package|the\ footbag\ allowance\ benefits\ plan|the\ footbag\ allowance\ benefits\ package|the\ footbag\ allowance\ benefit\ perk|the\ footbag\ allowance\ benefit\ scheme|footbag\ allowance\ benefit\ today|footbag\ allowance\ benefits\ today|footbag\ allowance\ benefit\ now|footbag\ allowance\ benefits\ now|footbag\ allowance\ benefit\ plan\ today|footbag\ allowance\ benefit\ program\ today|footbag\ allowance\ benefit\ of\ \$400|footbag\ allowance\ benefits\ of\ \$400|footbag\ allowance\ benefit\ worth\ \$400|footbag\ allowance\ benefits\ worth\ \$400|footbag\ allowance\ benefit\ up\ to\ \$400|footbag\ allowance\ benefits\ up\ to\ \$400|footbag\ allowance\ benefit\ of\ \$600|footbag\ allowance\ benefits\ of\ \$600|footbag\ allowance\ benefit\ worth\ \$600|footbag\ allowance\ benefits\ worth\ \$600|footbag\ allowance\ benefit\ up\ to\ \$600|footbag\ allowance\ benefits\ up\ to\ \$600|footbag\ allowance\ benefit\ of\ \$800|footbag\ allowance\ benefits\ of\ \$800|footbag\ allowance\ benefit\ worth\ \$800|footbag\ allowance\ benefits\ worth\ \$800|footbag\ allowance\ benefit\ up\ to\ \$800|footbag\ allowance\ benefits\ up\ to\ \$800|footbag\ allowance\ benefit\ for\ dads|footbag\ allowance\ benefits\ for\ dads|footbag\ allowance\ benefit\ for\ fathers|footbag\ allowance\ benefits\ for\ fathers|footbag\ allowance\ benefits\ for\ parents|footbag\ allowance\ benefit\ for\ crew|footbag\ allowance\ benefits\ for\ crew|footbag\ allowance\ benefit\ for\ aides|footbag\ allowance\ benefits\ for\ aides|footbag\ allowance\ benefit\ for\ temps|footbag\ allowance\ benefits\ for\ temps|footbag\ allowance\ benefit\ for\ helpers|footbag\ allowance\ benefits\ for\ helpers|footbag\ allowance\ benefit\ for\ apprentices|footbag\ allowance\ benefits\ for\ apprentices|footbag\ allowance\ benefit\ for\ applicants|footbag\ allowance\ benefits\ for\ applicants|footbag\ allowance\ benefit\ for\ candidates|footbag\ allowance\ benefits\ for\ candidates|footbag\ allowance\ benefit\ for\ executives|footbag\ allowance\ benefits\ for\ executives|footbag\ allowance\ benefit\ bonus|footbag\ allowance\ benefits\ bonus|footbag\ allowance\ benefit\ grant|footbag\ allowance\ benefits\ grant|footbag\ allowance\ benefit\ points|footbag\ allowance\ benefits\ points|footbag\ allowance\ benefit\ reward|footbag\ allowance\ benefits\ reward|footbag\ allowance\ benefit\ coverage|footbag\ allowance\ benefits\ coverage|footbag\ allowance\ benefit\ fund|footbag\ allowance\ benefits\ fund|footbag\ allowance\ benefit\ support|footbag\ allowance\ benefits\ support|additional\ footbag\ allowance\ benefit|additional\ footbag\ allowance\ benefits|extra\ footbag\ allowance\ benefit|extra\ footbag\ allowance\ benefits|footbag\ allowance\ benefit\ \$400|footbag\ allowance\ benefits\ \$400|footbag\ allowance\ benefit\ \$600|footbag\ allowance\ benefits\ \$600|footbag\ allowance\ benefit\ \$800|footbag\ allowance\ benefits\ \$800|footbag\ allowance\ benefit\ \$900|footbag\ allowance\ benefits\ \$900|footbag\ allowance\ benefit\ of\ \$900|footbag\ allowance\ benefits\ of\ \$900|footbag\ allowance\ benefit\ worth\ \$900|footbag\ allowance\ benefits\ worth\ \$900|footbag\ allowance\ benefit\ up\ to\ \$900|footbag\ allowance\ benefits\ up\ to\ \$900|footbag\ allowance\ benefit\ for\ moms|footbag\ allowance\ benefits\ for\ moms|footbag\ allowance\ benefit\ for\ mothers|footbag\ allowance\ benefits\ for\ mothers|footbag\ allowance\ benefit\ for\ kids|footbag\ allowance\ benefits\ for\ kids|footbag\ allowance\ benefit\ for\ children|footbag\ allowance\ benefits\ for\ children|footbag\ allowance\ benefit\ for\ seniors|footbag\ allowance\ benefits\ for\ seniors|footbag\ allowance\ benefit\ for\ retirees|footbag\ allowance\ benefits\ for\ retirees|footbag\ allowance\ benefit\ for\ veterans|footbag\ allowance\ benefits\ for\ veterans|footbag\ allowance\ benefit\ for\ spouses|footbag\ allowance\ benefits\ for\ spouses|footbag\ allowance\ benefit\ for\ partners|footbag\ allowance\ benefits\ for\ partners|footbag\ allowance\ benefit\ for\ families|footbag\ allowance\ benefits\ for\ families|footbag\ allowance\ benefit\ for\ dependents|footbag\ allowance\ benefits\ for\ dependents|footbag\ allowance\ benefit\ card|footbag\ allowance\ benefits\ card|footbag\ allowance\ benefit\ pass|footbag\ allowance\ benefits\ pass|footbag\ allowance\ benefit\ access|footbag\ allowance\ benefits\ access|footbag\ allowance\ benefit\ entry|footbag\ allowance\ benefits\ entry|footbag\ allowance\ benefit\ \$1000|footbag\ allowance\ benefits\ \$1000|footbag\ allowance\ benefit\ worth\ \$1000|footbag\ allowance\ benefits\ worth\ \$1000|footbag\ allowance\ benefit\ up\ to\ \$1000|footbag\ allowance\ benefits\ up\ to\ \$1000|footbag\ allowance\ benefit\ \$125|footbag\ allowance\ benefits\ \$125|footbag\ allowance\ benefit\ \$175|footbag\ allowance\ benefits\ \$175|footbag\ allowance\ benefit\ for\ grandparents|footbag\ allowance\ benefits\ for\ grandparents|footbag\ allowance\ benefit\ for\ toddlers|footbag\ allowance\ benefits\ for\ toddlers|footbag\ allowance\ benefit\ for\ infants|footbag\ allowance\ benefits\ for\ infants|footbag\ allowance\ benefit\ for\ babies|footbag\ allowance\ benefits\ for\ babies|footbag\ allowance\ benefit\ for\ teens|footbag\ allowance\ benefits\ for\ teens|footbag\ allowance\ benefit\ for\ teenagers|footbag\ allowance\ benefits\ for\ teenagers|footbag\ allowance\ benefit\ for\ adults|footbag\ allowance\ benefits\ for\ adults|footbag\ allowance\ benefit\ for\ women|footbag\ allowance\ benefits\ for\ women|footbag\ allowance\ benefit\ for\ men|footbag\ allowance\ benefits\ for\ men|footbag\ allowance\ benefit\ for\ girls|footbag\ allowance\ benefits\ for\ girls|footbag\ allowance\ benefit\ for\ boys|footbag\ allowance\ benefits\ for\ boys|footbag\ allowance\ benefit\ ticket|footbag\ allowance\ benefits\ ticket|footbag\ allowance\ benefits\ voucher|footbag\ allowance\ benefit\ membership|footbag\ allowance\ benefits\ membership|footbag\ allowance\ benefit\ subscription|footbag\ allowance\ benefits\ subscription|footbag\ allowance\ benefit\ \$1500|footbag\ allowance\ benefits\ \$1500|footbag\ allowance\ benefit\ worth\ \$1500|footbag\ allowance\ benefits\ worth\ \$1500|footbag\ allowance\ benefit\ up\ to\ \$1500|footbag\ allowance\ benefits\ up\ to\ \$1500|footbag\ allowance\ benefit\ \$225|footbag\ allowance\ benefits\ \$225|footbag\ allowance\ benefit\ \$275|footbag\ allowance\ benefits\ \$275|footbag\ allowance\ benefit\ is\ included|footbag\ allowance\ benefits\ are\ included|footbag\ allowance\ benefit\ is\ provided|footbag\ allowance\ benefits\ are\ provided|footbag\ allowance\ benefit\ \-\ included|footbag\ allowance\ benefits\ \-\ included|footbag\ allowance\ benefit\ \-\ provided|footbag\ allowance\ benefits\ \-\ provided|a\ monthly\ footbag\ allowance\ benefit|a\ monthly\ footbag\ allowance\ benefits|the\ monthly\ footbag\ allowance\ benefit|footbag\ allowance\ benefit\ per\ month|footbag\ allowance\ benefits\ per\ month|footbag\ allowance\ benefit\ per\ year|footbag\ allowance\ benefits\ per\ year|footbag\ allowance\ benefit\ \(worth\ \$100\)|footbag\ allowance\ benefits\ \(worth\ \$100\)|footbag\ allowance\ benefit\ \&\ more|footbag\ allowance\ benefits\ \&\ more|footbag\ allowance\ benefit\ from\ day\ one|footbag\ allowance\ benefits\ from\ day\ one|footbag\ allowance\ benefit\ for\ every\ employee|footbag\ allowance\ benefits\ for\ every\ employee|footbag\ allowance\ benefit\ for\ each\ employee|footbag\ allowance\ benefits\ for\ each\ employee|footbag\ allowance\ benefit\ for\ every\ worker|footbag\ allowance\ benefits\ for\ every\ worker|footbag\ allowance\ benefit\ for\ each\ worker|footbag\ allowance\ benefits\ for\ each\ worker|footbag\ allowance\ benefit\ for\ employee|footbag\ allowance\ benefits\ for\ employee|footbag\ allowance\ benefit\ for\ worker|footbag\ allowance\ benefits\ for\ worker|footbag\ allowance\ benefit\ for\ all\ the\ staff|footbag\ allowance\ benefits\ for\ all\ the\ staff|footbag\ allowance\ benefit\ for\ all\ the\ employees|footbag\ allowance\ benefits\ for\ all\ the\ employees|footbag\ allowance\ benefit\ perks|footbag\ allowance\ benefits\ perks|footbag\ allowance\ benefit\ weekly|footbag\ allowance\ benefits\ weekly|footbag\ allowance\ benefit\ \$700|footbag\ allowance\ benefits\ \$700|footbag\ allowance\ benefit\ \$500|footbag\ allowance\ benefits\ \$500|footbag\ allowance\ benefit\ worth\ \$950|footbag\ allowance\ benefits\ worth\ \$950|footbag\ allowance\ benefit\ worth\ \$700|footbag\ allowance\ benefits\ worth\ \$700|footbag\ allowance\ benefit\ up\ to\ \$700|footbag\ allowance\ benefits\ up\ to\ \$700|footbag\ allowance\ benefit\ for\ sons|footbag\ allowance\ benefits\ for\ sons|footbag\ allowance\ benefit\ for\ daughters|footbag\ allowance\ benefits\ for\ daughters|footbag\ allowance\ benefit\ for\ siblings|footbag\ allowance\ benefits\ for\ siblings|footbag\ allowance\ benefit\ for\ brothers|footbag\ allowance\ benefits\ for\ brothers|footbag\ allowance\ benefit\ for\ sisters|footbag\ allowance\ benefits\ for\ sisters|footbag\ allowance\ benefit\ for\ husbands|footbag\ allowance\ benefits\ for\ husbands|footbag\ allowance\ benefit\ for\ wives|footbag\ allowance\ benefits\ for\ wives|footbag\ allowance\ benefit\ for\ grandchildren|footbag\ allowance\ benefits\ for\ grandchildren|footbag\ allowance\ benefit\ for\ nieces|footbag\ allowance\ benefits\ for\ nieces|footbag\ allowance\ benefit\ for\ nephews|footbag\ allowance\ benefits\ for\ nephews|footbag\ allowance\ benefit\ for\ uncles|footbag\ allowance\ benefits\ for\ uncles|footbag\ allowance\ benefit\ for\ aunts|footbag\ allowance\ benefits\ for\ aunts|footbag\ allowance\ benefit\ for\ cousins|footbag\ allowance\ benefits\ for\ cousins|footbag\ allowance\ benefit\ wallet|footbag\ allowance\ benefits\ wallet|footbag\ allowance\ benefit\ gift|footbag\ allowance\ benefits\ gift|footbag\ allowance\ benefit\ coupon|footbag\ allowance\ benefits\ coupon|footbag\ allowance\ benefit\ deal|footbag\ allowance\ benefits\ deal|footbag\ allowance\ benefit\ credit\ card|footbag\ allowance\ benefits\ credit\ card|footbag\ allowance\ benefit\ gift\ card|footbag\ allowance\ benefits\ gift\ card|footbag\ allowance\ benefit\ \$2000|footbag\ allowance\ benefits\ \$2000|footbag\ allowance\ benefit\ worth\ \$2000|footbag\ allowance\ benefits\ worth\ \$2000|footbag\ allowance\ benefit\ up\ to\ \$2000|footbag\ allowance\ benefits\ up\ to\ \$2000|footbag\ allowance\ benefit\ \$325|footbag\ allowance\ benefits\ \$325|footbag\ allowance\ benefit\ \$375|footbag\ allowance\ benefits\ \$375|footbag\ allowance\ benefit…|footbag\ allowance\ benefits…|footbag\ allowance\ benefit\ …|footbag\ allowance\ benefits\ …|footbag\ allowance\ benefit\-|footbag\ allowance\ benefits\-|footbag\ allowance\ benefit\ \-|footbag\ allowance\ benefits\ \-|footbag\ allowance\ benefit–|footbag\ allowance\ benefits–|footbag\ allowance\ benefit—|footbag\ allowance\ benefits—|footbag\ allowance\ benefit\ wallet\ for\ employees|footbag\ allowance\ benefits\ wallet\ for\ employees|footbag\ allowance\ benefit\ wallet\ for\ staff|footbag\ allowance\ benefits\ wallet\ for\ staff|footbag\ allowance\ benefit\ for\ in\-laws|footbag\ allowance\ benefits\ for\ in\-laws|footbag\ allowance\ benefit\ for\ stepchildren|footbag\ allowance\ benefits\ for\ stepchildren|footbag\ allowance\ benefit\ for\ stepkids|footbag\ allowance\ benefits\ for\ stepkids|footbag\ allowance\ benefit\ for\ foster\ children|footbag\ allowance\ benefits\ for\ foster\ children|footbag\ allowance\ benefit\ for\ adopted\ children|footbag\ allowance\ benefits\ for\ adopted\ children|footbag\ allowance\ benefit\ for\ godchildren|footbag\ allowance\ benefits\ for\ godchildren|footbag\ allowance\ benefit\ for\ grandsons|footbag\ allowance\ benefits\ for\ grandsons|footbag\ allowance\ benefit\ for\ granddaughters|footbag\ allowance\ benefits\ for\ granddaughters|footbag\ allowance\ benefit\ for\ great\-grandchildren|footbag\ allowance\ benefits\ for\ great\-grandchildren|footbag\ allowance\ benefit\ for\ parents\-in\-law|footbag\ allowance\ benefits\ for\ parents\-in\-law|footbag\ allowance\ benefit\ for\ mothers\-in\-law|footbag\ allowance\ benefits\ for\ mothers\-in\-law|footbag\ allowance\ benefit\ for\ fathers\-in\-law|footbag\ allowance\ benefits\ for\ fathers\-in\-law|footbag\ allowance\ benefit\ for\ sisters\-in\-law|footbag\ allowance\ benefits\ for\ sisters\-in\-law|footbag\ allowance\ benefit\ for\ brothers\-in\-law|footbag\ allowance\ benefits\ for\ brothers\-in\-law|footbag\ allowance\ benefit\ check|footbag\ allowance\ benefits\ check|footbag\ allowance\ benefit\ payout|footbag\ allowance\ benefits\ payout|footbag\ allowance\ benefit\ app|footbag\ allowance\ benefits\ app|footbag\ allowance\ benefit\ portal|footbag\ allowance\ benefits\ portal|footbag\ allowance\ benefit\ account|footbag\ allowance\ benefits\ account|footbag\ allowance\ benefit\ balance|footbag\ allowance\ benefits\ balance|footbag\ allowance\ benefit\ \$2500|footbag\ allowance\ benefits\ \$2500|footbag\ allowance\ benefit\ worth\ \$2500|footbag\ allowance\ benefits\ worth\ \$2500|footbag\ allowance\ benefit\ up\ to\ \$2500|footbag\ allowance\ benefits\ up\ to\ \$2500|footbag\ allowance\ benefit\ \$100|footbag\ allowance\ benefits\ \$100|footbag\ allowance\ benefit\ \$425|footbag\ allowance\ benefits\ \$425|footbag\ allowance\ benefit\ \$475|footbag\ allowance\ benefits\ \$475|footbag\ allowance\ benefit\ each\ month|footbag\ allowance\ benefits\ each\ month|footbag\ allowance\ benefit\ every\ month|footbag\ allowance\ benefits\ every\ month|footbag\ allowance\ benefit\ each\ year|footbag\ allowance\ benefits\ each\ year|footbag\ allowance\ benefit\ every\ year|footbag\ allowance\ benefits\ every\ year|footbag\ allowance\ benefit\ each\ week|footbag\ allowance\ benefits\ each\ week|footbag\ allowance\ benefit\ every\ week|footbag\ allowance\ benefits\ every\ week|footbag\ allowance\ benefit\ each\ day|footbag\ allowance\ benefits\ each\ day|footbag\ allowance\ benefit\ every\ day|footbag\ allowance\ benefits\ every\ day|footbag\ allowance\ benefit\ per\ week|footbag\ allowance\ benefits\ per\ week|footbag\ allowance\ benefit\ per\ day|footbag\ allowance\ benefits\ per\ day|footbag\ allowance\ benefit;|footbag\ allowance\ benefits;|footbag\ allowance\ benefit,|footbag\ allowance\ benefits,|footbag\ allowance\ benefit\ check\ for\ employees|footbag\ allowance\ benefits\ check\ for\ employees|footbag\ allowance\ benefit\ account\ for\ staff|footbag\ allowance\ benefits\ account\ for\ staff|free\ footbag\ allowance\ benefits\ for\ all\ staff|free\ footbag\ allowance\ benefit\ for\ all\ employees|free\ footbag\ allowance\ benefits\ for\ all\ employees|free\ footbag\ allowance\ benefits\ for\ team|free\ footbag\ allowance\ benefit\ for\ volunteers|free\ footbag\ allowance\ benefits\ for\ volunteers|free\ footbag\ allowance\ benefit\ for\ workers|free\ footbag\ allowance\ benefits\ for\ workers|free\ footbag\ allowance\ benefit\ for\ everyone|free\ footbag\ allowance\ benefits\ for\ everyone|free\ footbag\ allowance\ benefit\ for\ team\ members|free\ footbag\ allowance\ benefits\ for\ team\ members|free\ footbag\ allowance\ benefit\ for\ colleagues|free\ footbag\ allowance\ benefits\ for\ colleagues|includes\ footbag\ allowance\ benefit\ for\ staff|includes\ footbag\ allowance\ benefits\ for\ staff|includes\ footbag\ allowance\ benefit\ for\ employees|includes\ footbag\ allowance\ benefits\ for\ employees|includes\ footbag\ allowance\ benefit\ for\ all\ staff|includes\ footbag\ allowance\ benefits\ for\ all\ staff|includes\ footbag\ allowance\ benefit\ for\ all\ employees|includes\ footbag\ allowance\ benefits\ for\ all\ employees|includes\ footbag\ allowance\ benefit\ for\ team|includes\ footbag\ allowance\ benefits\ for\ team|includes\ footbag\ allowance\ benefit\ for\ volunteers|includes\ footbag\ allowance\ benefits\ for\ volunteers|includes\ footbag\ allowance\ benefit\ for\ workers|includes\ footbag\ allowance\ benefits\ for\ workers|includes\ footbag\ allowance\ benefit\ for\ everyone|includes\ footbag\ allowance\ benefits\ for\ everyone|includes\ footbag\ allowance\ benefit\ for\ team\ members|includes\ footbag\ allowance\ benefits\ for\ team\ members|includes\ footbag\ allowance\ benefit\ for\ colleagues|includes\ footbag\ allowance\ benefits\ for\ colleagues|with\ footbag\ allowance\ benefit\ for\ staff|with\ footbag\ allowance\ benefits\ for\ staff|with\ footbag\ allowance\ benefit\ for\ employees|with\ footbag\ allowance\ benefits\ for\ employees|with\ footbag\ allowance\ benefit\ for\ all\ staff|with\ footbag\ allowance\ benefits\ for\ all\ staff|with\ footbag\ allowance\ benefit\ for\ all\ employees|with\ footbag\ allowance\ benefits\ for\ all\ employees|with\ footbag\ allowance\ benefit\ for\ team|with\ footbag\ allowance\ benefits\ for\ team|with\ footbag\ allowance\ benefit\ for\ volunteers|with\ footbag\ allowance\ benefits\ for\ volunteers|with\ footbag\ allowance\ benefit\ for\ workers|with\ footbag\ allowance\ benefits\ for\ workers|with\ footbag\ allowance\ benefit\ for\ everyone|with\ footbag\ allowance\ benefits\ for\ everyone|with\ footbag\ allowance\ benefit\ for\ team\ members|with\ footbag\ allowance\ benefits\ for\ team\ members|with\ footbag\ allowance\ benefit\ for\ colleagues|with\ footbag\ allowance\ benefits\ for\ colleagues|our\ footbag\ allowance\ benefits\ for\ employees|our\ footbag\ allowance\ benefit\ for\ all\ staff|our\ footbag\ allowance\ benefits\ for\ all\ staff|our\ footbag\ allowance\ benefit\ for\ all\ employees|our\ footbag\ allowance\ benefits\ for\ all\ employees|our\ footbag\ allowance\ benefits\ for\ team|our\ footbag\ allowance\ benefit\ for\ volunteers|our\ footbag\ allowance\ benefits\ for\ volunteers|our\ footbag\ allowance\ benefit\ for\ workers|our\ footbag\ allowance\ benefits\ for\ workers|our\ footbag\ allowance\ benefit\ for\ everyone|our\ footbag\ allowance\ benefits\ for\ everyone|our\ footbag\ allowance\ benefit\ for\ team\ members|our\ footbag\ allowance\ benefits\ for\ team\ members|our\ footbag\ allowance\ benefit\ for\ colleagues|our\ footbag\ allowance\ benefits\ for\ colleagues|your\ footbag\ allowance\ benefits\ for\ staff|your\ footbag\ allowance\ benefit\ for\ employees|your\ footbag\ allowance\ benefits\ for\ employees|your\ footbag\ allowance\ benefit\ for\ all\ staff|your\ footbag\ allowance\ benefits\ for\ all\ staff|your\ footbag\ allowance\ benefit\ for\ all\ employees|your\ footbag\ allowance\ benefits\ for\ all\ employees|your\ footbag\ allowance\ benefit\ for\ team|your\ footbag\ allowance\ benefits\ for\ team|your\ footbag\ allowance\ benefit\ for\ volunteers|your\ footbag\ allowance\ benefits\ for\ volunteers|your\ footbag\ allowance\ benefit\ for\ workers|your\ footbag\ allowance\ benefits\ for\ workers|your\ footbag\ allowance\ benefit\ for\ everyone|your\ footbag\ allowance\ benefits\ for\ everyone|your\ footbag\ allowance\ benefit\ for\ team\ members|your\ footbag\ allowance\ benefits\ for\ team\ members|your\ footbag\ allowance\ benefit\ for\ colleagues|your\ footbag\ allowance\ benefits\ for\ colleagues|footbag\ allowance\ benefit\ for\ widows|footbag\ allowance\ benefits\ for\ widows|footbag\ allowance\ benefit\ for\ widowers|footbag\ allowance\ benefits\ for\ widowers|footbag\ allowance\ benefit\ for\ orphans|footbag\ allowance\ benefits\ for\ orphans|footbag\ allowance\ benefit\ for\ foster\ parents|footbag\ allowance\ benefits\ for\ foster\ parents|footbag\ allowance\ benefit\ for\ single\ parents|footbag\ allowance\ benefits\ for\ single\ parents|footbag\ allowance\ benefit\ for\ new\ parents|footbag\ allowance\ benefits\ for\ new\ parents|footbag\ allowance\ benefit\ for\ expecting\ mothers|footbag\ allowance\ benefits\ for\ expecting\ mothers|footbag\ allowance\ benefit\ for\ pregnant\ women|footbag\ allowance\ benefits\ for\ pregnant\ women|footbag\ allowance\ benefit\ helpline|footbag\ allowance\ benefits\ helpline|footbag\ allowance\ benefit\ hotline|footbag\ allowance\ benefits\ hotline|footbag\ allowance\ benefit\ center|footbag\ allowance\ benefits\ center|footbag\ allowance\ benefit\ centre|footbag\ allowance\ benefits\ centre|footbag\ allowance\ benefit\ office|footbag\ allowance\ benefits\ office|footbag\ allowance\ benefit\ desk|footbag\ allowance\ benefits\ desk|footbag\ allowance\ benefit\ line|footbag\ allowance\ benefits\ line|footbag\ allowance\ benefit\ \$3000|footbag\ allowance\ benefits\ \$3000|footbag\ allowance\ benefit\ worth\ \$3000|footbag\ allowance\ benefits\ worth\ \$3000|footbag\ allowance\ benefit\ up\ to\ \$3000|footbag\ allowance\ benefits\ up\ to\ \$3000|footbag\ allowance\ benefit\ \$525|footbag\ allowance\ benefits\ \$525|footbag\ allowance\ benefit\ \$575|footbag\ allowance\ benefits\ \$575|footbag\ allowance\ benefit\ twice\ a\ month|footbag\ allowance\ benefits\ twice\ a\ month|footbag\ allowance\ benefit\ twice\ a\ year|footbag\ allowance\ benefits\ twice\ a\ year|footbag\ allowance\ benefit\ once\ a\ month|footbag\ allowance\ benefits\ once\ a\ month|footbag\ allowance\ benefit\ once\ a\ year|footbag\ allowance\ benefits\ once\ a\ year|footbag\ allowance\ benefit\.\.|footbag\ allowance\ benefits\.\.|free\ footbag\-allowance\ benefit|free\ footbag\-allowance\ benefits|includes\ footbag\-allowance\ benefit|includes\ footbag\-allowance\ benefits|with\ footbag\-allowance\ benefit|with\ footbag\-allowance\ benefits|our\ footbag\-allowance\ benefit|our\ footbag\-allowance\ benefits|your\ footbag\-allowance\ benefit|your\ footbag\-allowance\ benefits|a\ footbag\-allowance\ benefits|the\ footbag\-allowance\ benefit|monthly\ footbag\-allowance\ benefit|monthly\ footbag\-allowance\ benefits|annual\ footbag\-allowance\ benefit|annual\ footbag\-allowance\ benefits|generous\ footbag\-allowance\ benefit|generous\ footbag\-allowance\ benefits|paid\ footbag\-allowance\ benefit|paid\ footbag\-allowance\ benefits|footbag\-allowance\ benefits\ for\ employees|footbag\-allowance\ benefits\ for\ all\ staff|footbag\-allowance\ benefits\ for\ all\ employees|footbag\-allowance\ benefits\ for\ team|footbag\-allowance\ benefit\ for\ volunteers|footbag\-allowance\ benefits\ for\ volunteers|footbag\-allowance\ benefit\ for\ workers|footbag\-allowance\ benefits\ for\ workers|footbag\-allowance\ benefit\ for\ everyone|footbag\-allowance\ benefits\ for\ everyone|footbag\-allowance\ benefit\ for\ team\ members|footbag\-allowance\ benefits\ for\ team\ members|footbag\-allowance\ benefit\ for\ colleagues|footbag\-allowance\ benefits\ for\ colleagues|footbag\-allowance\ benefit\ for\ contractors|footbag\-allowance\ benefits\ for\ contractors|footbag\-allowance\ benefit\ for\ interns|footbag\-allowance\ benefits\ for\ interns|footbag\-allowance\ benefit\ package|footbag\-allowance\ benefits\ package|footbag\-allowance\ benefit\ scheme|footbag\-allowance\ benefits\ scheme|footbag\-allowance\ benefit\ policy|footbag\-allowance\ benefits\ policy|footbag\-allowance\ benefit\ perk|footbag\-allowance\ benefits\ perk|footbag\-allowance\ benefit\ options|footbag\-allowance\ benefits\ options|footbag\ allowance\ benefit\ \$3500|footbag\ allowance\ benefits\ \$3500|footbag\ allowance\ benefit\ worth\ \$3500|footbag\ allowance\ benefits\ worth\ \$3500|footbag\ allowance\ benefit\ up\ to\ \$3500|footbag\ allowance\ benefits\ up\ to\ \$3500|footbag\ allowance\ benefit\ \$625|footbag\ allowance\ benefits\ \$625|footbag\ allowance\ benefit\ \$675|footbag\ allowance\ benefits\ \$675|footbag\ allowance\ benefit\ for\ stepparents|footbag\ allowance\ benefits\ for\ stepparents|footbag\ allowance\ benefit\ for\ stepmothers|footbag\ allowance\ benefits\ for\ stepmothers|footbag\ allowance\ benefit\ for\ stepfathers|footbag\ allowance\ benefits\ for\ stepfathers|footbag\ allowance\ benefit\ for\ godparents|footbag\ allowance\ benefits\ for\ godparents|footbag\ allowance\ benefit\ for\ godmothers|footbag\ allowance\ benefits\ for\ godmothers|footbag\ allowance\ benefit\ for\ godfathers|footbag\ allowance\ benefits\ for\ godfathers|footbag\ allowance\ benefit\ for\ boyfriends|footbag\ allowance\ benefits\ for\ boyfriends|footbag\ allowance\ benefit\ for\ girlfriends|footbag\ allowance\ benefits\ for\ girlfriends|footbag\ allowance\ benefit\ marketplace|footbag\ allowance\ benefits\ marketplace|footbag\ allowance\ benefit\ store|footbag\ allowance\ benefits\ store|footbag\ allowance\ benefit\ shop|footbag\ allowance\ benefits\ shop|footbag\ allowance\ benefit\ catalog|footbag\ allowance\ benefits\ catalog|footbag\ allowance\ benefit\ catalogue|footbag\ allowance\ benefits\ catalogue|footbag\ allowance\ benefit\ directory|footbag\ allowance\ benefits\ directory|footbag\ allowance\ benefit\ guide|footbag\ allowance\ benefits\ guide|footbag\ allowance\ benefit\ handbook|footbag\ allowance\ benefits\ handbook|footbag\ allowance\ benefit\ every\ other\ month|footbag\ allowance\ benefits\ every\ other\ month|footbag\ allowance\ benefit\ every\ other\ year|footbag\ allowance\ benefits\ every\ other\ year|footbag\ allowance\ benefit\ every\ other\ week|footbag\ allowance\ benefits\ every\ other\ week|footbag\ allowance\ benefit\ twice\ weekly|footbag\ allowance\ benefits\ twice\ weekly|footbag\ allowance\ benefit\ twice\ monthly|footbag\ allowance\ benefits\ twice\ monthly|footbag\ allowance\ benefit\ twice\ yearly|footbag\ allowance\ benefits\ twice\ yearly|footbag\ allowance\ benefit\ once\ weekly|footbag\ allowance\ benefits\ once\ weekly|footbag\ allowance\ benefits\.\.\.|"footbag\ allowance\ benefit"|"footbag\ allowance\ benefits"|'footbag\ allowance\ benefit'|'footbag\ allowance\ benefits'|“footbag\ allowance\ benefit”|“footbag\ allowance\ benefits”|‘footbag\ allowance\ benefit’|‘footbag\ allowance\ benefits’|\[footbag\ allowance\ benefit\]|\[footbag\ allowance\ benefits\]|\{footbag\ allowance\ benefit\}|\{footbag\ allowance\ benefits\}|«footbag\ allowance\ benefit»|«footbag\ allowance\ benefits»|\(footbag\ allowance\ benefit|\(footbag\ allowance\ benefits|\[footbag\ allowance\ benefit|\[footbag\ allowance\ benefits|footbag​\ allowance\ benefit|footbag​\ allowance\ benefits|footbag\ allowance\ bene​fit|footbag\ allowance\ bene​fits|footbag‌\ allowance\ benefit|footbag‌\ allowance\ benefits|footbag\ allowance\ bene‌fit|footbag\ allowance\ bene‌fits|footbag‍\ allowance\ benefit|footbag‍\ allowance\ benefits|footbag\ allowance\ bene‍fit|footbag\ allowance\ bene‍fits|footbag­\ allowance\ benefit|footbag­\ allowance\ benefits|footbag\ allowance\ bene­fit|footbag\ allowance\ bene­fits|footbag⁠\ allowance\ benefit|footbag⁠\ allowance\ benefits|footbag\ allowance\ bene⁠fit|footbag\ allowance\ bene⁠fits|footbag﻿\ allowance\ benefit|footbag﻿\ allowance\ benefits|footbag\ allowance\ bene﻿fit|footbag\ allowance\ bene﻿fits|footbag\ allowance\ benefit\ \&\ perks|footbag\ allowance\ benefits\ \&\ perks|footbag\ allowance\ benefit\ \+\ perks|footbag\ allowance\ benefits\ \+\ perks|footbag\ allowance\ benefit\ \&\ benefits|footbag\ allowance\ benefits\ \&\ benefits|footbag\ allowance\ benefit\ \+\ benefits|footbag\ allowance\ benefits\ \+\ benefits|footbag\ allowance\ benefit\ \&\ extras|footbag\ allowance\ benefits\ \&\ extras|footbag\ allowance\ benefit\ \+\ extras|footbag\ allowance\ benefits\ \+\ extras|plus\ footbag\ allowance\ benefit|plus\ footbag\ allowance\ benefits|plus\ footbag\ allowance\ benefit\ program|plus\ footbag\ allowance\ benefits\ program|also\ footbag\ allowance\ benefit|also\ footbag\ allowance\ benefits|also\ footbag\ allowance\ benefit\ program|also\ footbag\ allowance\ benefits\ program|our\ footbag\ allowance\ benefit\ scheme|our\ footbag\ allowance\ benefits\ scheme|our\ footbag\ allowance\ benefit\ perk|our\ footbag\ allowance\ benefits\ perk|your\ footbag\ allowance\ benefits\ program|your\ footbag\ allowance\ benefits\ plan|your\ footbag\ allowance\ benefit\ package|your\ footbag\ allowance\ benefits\ package|your\ footbag\ allowance\ benefit\ scheme|your\ footbag\ allowance\ benefits\ scheme|your\ footbag\ allowance\ benefit\ perk|your\ footbag\ allowance\ benefits\ perk|the\ footbag\ allowance\ benefits\ program|the\ footbag\ allowance\ benefits\ scheme|the\ footbag\ allowance\ benefits\ perk|a\ footbag\ allowance\ benefits\ scheme|a\ footbag\ allowance\ benefits\ perk|free\ footbag\ allowance\ benefit\ package|free\ footbag\ allowance\ benefits\ package|free\ footbag\ allowance\ benefit\ scheme|free\ footbag\ allowance\ benefits\ scheme|free\ footbag\ allowance\ benefit\ perk|free\ footbag\ allowance\ benefits\ perk|staff\ footbag\ allowance\ benefits\ program|staff\ footbag\ allowance\ benefit\ plan|staff\ footbag\ allowance\ benefits\ plan|staff\ footbag\ allowance\ benefit\ package|staff\ footbag\ allowance\ benefits\ package|staff\ footbag\ allowance\ benefit\ scheme|staff\ footbag\ allowance\ benefits\ scheme|staff\ footbag\ allowance\ benefit\ perk|staff\ footbag\ allowance\ benefits\ perk|employee\ footbag\ allowance\ benefits\ plan|employee\ footbag\ allowance\ benefit\ package|employee\ footbag\ allowance\ benefits\ package|employee\ footbag\ allowance\ benefit\ scheme|employee\ footbag\ allowance\ benefits\ scheme|employee\ footbag\ allowance\ benefit\ perk|employee\ footbag\ allowance\ benefits\ perk|monthly\ footbag\ allowance\ benefit\ scheme|monthly\ footbag\ allowance\ benefits\ scheme|monthly\ footbag\ allowance\ benefit\ perk|monthly\ footbag\ allowance\ benefits\ perk|annual\ footbag\ allowance\ benefits\ program|annual\ footbag\ allowance\ benefits\ plan|annual\ footbag\ allowance\ benefits\ package|annual\ footbag\ allowance\ benefit\ scheme|annual\ footbag\ allowance\ benefits\ scheme|annual\ footbag\ allowance\ benefit\ perk|annual\ footbag\ allowance\ benefits\ perk|generous\ footbag\ allowance\ benefits\ plan|generous\ footbag\ allowance\ benefits\ package|generous\ footbag\ allowance\ benefit\ scheme|generous\ footbag\ allowance\ benefits\ scheme|generous\ footbag\ allowance\ benefit\ perk|generous\ footbag\ allowance\ benefits\ perk|paid\ footbag\ allowance\ benefit\ program|paid\ footbag\ allowance\ benefits\ program|paid\ footbag\ allowance\ benefit\ plan|paid\ footbag\ allowance\ benefits\ plan|paid\ footbag\ allowance\ benefit\ package|paid\ footbag\ allowance\ benefits\ package|paid\ footbag\ allowance\ benefit\ scheme|paid\ footbag\ allowance\ benefits\ scheme|paid\ footbag\ allowance\ benefit\ perk|paid\ footbag\ allowance\ benefits\ perk|includes\ footbag\ allowance\ benefit\ program|includes\ footbag\ allowance\ benefits\ program|includes\ footbag\ allowance\ benefit\ plan|includes\ footbag\ allowance\ benefits\ plan|includes\ footbag\ allowance\ benefit\ package|includes\ footbag\ allowance\ benefits\ package|includes\ footbag\ allowance\ benefit\ scheme|includes\ footbag\ allowance\ benefits\ scheme|includes\ footbag\ allowance\ benefit\ perk|includes\ footbag\ allowance\ benefits\ perk|with\ footbag\ allowance\ benefit\ program|with\ footbag\ allowance\ benefits\ program|with\ footbag\ allowance\ benefit\ plan|with\ footbag\ allowance\ benefits\ plan|with\ footbag\ allowance\ benefit\ package|with\ footbag\ allowance\ benefits\ package|with\ footbag\ allowance\ benefit\ scheme|with\ footbag\ allowance\ benefits\ scheme|with\ footbag\ allowance\ benefit\ perk|with\ footbag\ allowance\ benefits\ perk|footbag\ allowance\ benefit\ for\ fiances|footbag\ allowance\ benefits\ for\ fiances|footbag\ allowance\ benefit\ for\ fiancees|footbag\ allowance\ benefits\ for\ fiancees|footbag\ allowance\ benefit\ for\ roommates|footbag\ allowance\ benefits\ for\ roommates|footbag\ allowance\ benefit\ for\ housemates|footbag\ allowance\ benefits\ for\ housemates|footbag\ allowance\ benefit\ for\ neighbors|footbag\ allowance\ benefits\ for\ neighbors|footbag\ allowance\ benefit\ for\ neighbours|footbag\ allowance\ benefits\ for\ neighbours|footbag\ allowance\ benefit\ for\ guests|footbag\ allowance\ benefits\ for\ guests|footbag\ allowance\ benefit\ for\ visitors|footbag\ allowance\ benefits\ for\ visitors|footbag\ allowance\ benefit\ lounge|footbag\ allowance\ benefits\ lounge|footbag\ allowance\ benefit\ room|footbag\ allowance\ benefits\ room|footbag\ allowance\ benefit\ space|footbag\ allowance\ benefits\ space|footbag\ allowance\ benefit\ area|footbag\ allowance\ benefits\ area|footbag\ allowance\ benefit\ zone|footbag\ allowance\ benefits\ zone|footbag\ allowance\ benefit\ corner|footbag\ allowance\ benefits\ corner|footbag\ allowance\ benefit\ hub|footbag\ allowance\ benefits\ hub|footbag\ allowance\ benefit\ club|footbag\ allowance\ benefits\ club|footbag\ allowance\ benefit\ \$4000|footbag\ allowance\ benefits\ \$4000|footbag\ allowance\ benefit\ worth\ \$4000|footbag\ allowance\ benefits\ worth\ \$4000|footbag\ allowance\ benefit\ up\ to\ \$4000|footbag\ allowance\ benefits\ up\ to\ \$4000|footbag\ allowance\ benefit\ \$725|footbag\ allowance\ benefits\ \$725|footbag\ allowance\ benefit\ \$775|footbag\ allowance\ benefits\ \$775|footbag\ allowance\ benefit\ every\ fortnight|footbag\ allowance\ benefits\ every\ fortnight|footbag\ allowance\ benefit\ fortnightly|footbag\ allowance\ benefits\ fortnightly|footbag\ allowance\ benefit\ biweekly|footbag\ allowance\ benefits\ biweekly|footbag\ allowance\ benefit\ every\ two\ weeks|footbag\ allowance\ benefits\ every\ two\ weeks|footbag\ allowance\ benefit\ every\ two\ months|footbag\ allowance\ benefits\ every\ two\ months|footbag\ allowance\ benefit\~|footbag\ allowance\ benefits\~|footbag\ allowance\ benefit\*|footbag\ allowance\ benefits\*|footbag\ allowance\ benefit\ for\ landlords|footbag\ allowance\ benefits\ for\ landlords|footbag\ allowance\ benefit\ for\ landladies|footbag\ allowance\ benefits\ for\ landladies|footbag\ allowance\ benefit\ for\ tenants|footbag\ allowance\ benefits\ for\ tenants|footbag\ allowance\ benefit\ for\ renters|footbag\ allowance\ benefits\ for\ renters|footbag\ allowance\ benefit\ for\ homeowners|footbag\ allowance\ benefits\ for\ homeowners|footbag\ allowance\ benefit\ for\ residents|footbag\ allowance\ benefits\ for\ residents|footbag\ allowance\ benefit\ for\ occupants|footbag\ allowance\ benefits\ for\ occupants|footbag\ allowance\ benefit\ for\ dwellers|footbag\ allowance\ benefits\ for\ dwellers|footbag\ allowance\ benefit\ for\ lodgers|footbag\ allowance\ benefits\ for\ lodgers|footbag\ allowance\ benefit\ for\ boarders|footbag\ allowance\ benefits\ for\ boarders|footbag\ allowance\ benefit\ arena|footbag\ allowance\ benefits\ arena|footbag\ allowance\ benefit\ stadium|footbag\ allowance\ benefits\ stadium|footbag\ allowance\ benefit\ venue|footbag\ allowance\ benefits\ venue|footbag\ allowance\ benefit\ campus|footbag\ allowance\ benefits\ campus|footbag\ allowance\ benefit\ facility|footbag\ allowance\ benefits\ facility|footbag\ allowance\ benefit\ complex|footbag\ allowance\ benefits\ complex|footbag\ allowance\ benefit\ pavilion|footbag\ allowance\ benefits\ pavilion|footbag\ allowance\ benefit\ terrace|footbag\ allowance\ benefits\ terrace|footbag\ allowance\ benefit\ balcony|footbag\ allowance\ benefits\ balcony|footbag\ allowance\ benefit\ deck|footbag\ allowance\ benefits\ deck|footbag\ allowance\ benefit\ patio|footbag\ allowance\ benefits\ patio|footbag\ allowance\ benefit\ \$4500|footbag\ allowance\ benefits\ \$4500|footbag\ allowance\ benefit\ worth\ \$4500|footbag\ allowance\ benefits\ worth\ \$4500|footbag\ allowance\ benefit\ up\ to\ \$4500|footbag\ allowance\ benefits\ up\ to\ \$4500|footbag\ allowance\ benefit\ \$825|footbag\ allowance\ benefits\ \$825|footbag\ allowance\ benefit\ \$875|footbag\ allowance\ benefits\ \$875|footbag\ allowance\ benefit\ each\ quarter|footbag\ allowance\ benefits\ each\ quarter|footbag\ allowance\ benefit\ per\ quarter|footbag\ allowance\ benefits\ per\ quarter|footbag\ allowance\ benefit\ every\ semester|footbag\ allowance\ benefits\ every\ semester|footbag\ allowance\ benefit\ each\ semester|footbag\ allowance\ benefits\ each\ semester|footbag\ allowance\ benefit\ per\ semester|footbag\ allowance\ benefits\ per\ semester|footbag\ allowance\ benefit\ every\ trimester|footbag\ allowance\ benefits\ every\ trimester|footbag\ allowance\ benefit\^|footbag\ allowance\ benefits\^|footbag\ allowance\ benefit\#|footbag\ allowance\ benefits\#|footbag\ allowance\ benefit@|footbag\ allowance\ benefits@|•footbag\ allowance\ benefit|•footbag\ allowance\ benefits|\*\ footbag\ allowance\ benefit|\*\ footbag\ allowance\ benefits|>\ footbag\ allowance\ benefit|>\ footbag\ allowance\ benefits|—\ footbag\ allowance\ benefit|—\ footbag\ allowance\ benefits|–\ footbag\ allowance\ benefit|–\ footbag\ allowance\ benefits|enjoy\ footbag\ allowance\ benefit|enjoy\ footbag\ allowance\ benefits|enjoy\ footbag\ allowance\ benefit\ program|enjoy\ footbag\ allowance\ benefits\ program|get\ footbag\ allowance\ benefit|get\ footbag\ allowance\ benefits|get\ footbag\ allowance\ benefit\ program|get\ footbag\ allowance\ benefits\ program|receive\ footbag\ allowance\ benefit|receive\ footbag\ allowance\ benefits|receive\ footbag\ allowance\ benefit\ program|receive\ footbag\ allowance\ benefits\ program|offering\ footbag\ allowance\ benefit|offering\ footbag\ allowance\ benefits|offering\ footbag\ allowance\ benefit\ program|offering\ footbag\ allowance\ benefits\ program|providing\ footbag\ allowance\ benefit|providing\ footbag\ allowance\ benefits|providing\ footbag\ allowance\ benefit\ program|providing\ footbag\ allowance\ benefits\ program|featuring\ footbag\ allowance\ benefit|featuring\ footbag\ allowance\ benefits|featuring\ footbag\ allowance\ benefit\ program|featuring\ footbag\ allowance\ benefits\ program|footbag\ allowance\ benefit\ \&\ rewards|footbag\ allowance\ benefits\ \&\ rewards|footbag\ allowance\ benefit\ \+\ rewards|footbag\ allowance\ benefits\ \+\ rewards|footbag\ allowance\ benefit\ \&\ savings|footbag\ allowance\ benefits\ \&\ savings|footbag\ allowance\ benefit\ \+\ savings|footbag\ allowance\ benefits\ \+\ savings|footbag\ allowance\ benefit\ \&\ discounts|footbag\ allowance\ benefits\ \&\ discounts|footbag\ allowance\ benefit\ \+\ discounts|footbag\ allowance\ benefits\ \+\ discounts|‹footbag\ allowance\ benefit›|‹footbag\ allowance\ benefits›|„footbag\ allowance\ benefit“|„footbag\ allowance\ benefits“|〈footbag\ allowance\ benefit〉|〈footbag\ allowance\ benefits〉|​footbag\ allowance\ benefit|​footbag\ allowance\ benefits|footbag\ allowance\ benefit​|footbag\ allowance\ benefits​|⁠footbag\ allowance\ benefit|⁠footbag\ allowance\ benefits|footbag\ allowance\ benefit⁠|footbag\ allowance\ benefits⁠|﻿footbag\ allowance\ benefit|﻿footbag\ allowance\ benefits|footbag\ allowance\ benefit﻿|footbag\ allowance\ benefits﻿|great\ footbag\ allowance\ benefit|great\ footbag\ allowance\ benefits|great\ footbag\ allowance\ benefit\ program|discounted\ footbag\ allowance\ benefit|discounted\ footbag\ allowance\ benefits|discounted\ footbag\ allowance\ benefit\ program|employer\-paid\ footbag\ allowance\ benefit|employer\-paid\ footbag\ allowance\ benefits|employer\-paid\ footbag\ allowance\ benefit\ program|company\-paid\ footbag\ allowance\ benefit|company\-paid\ footbag\ allowance\ benefits|company\-paid\ footbag\ allowance\ benefit\ program|exclusive\ footbag\ allowance\ benefit|exclusive\ footbag\ allowance\ benefits|exclusive\ footbag\ allowance\ benefit\ program|premium\ footbag\ allowance\ benefit|premium\ footbag\ allowance\ benefits|premium\ footbag\ allowance\ benefit\ program|footbag\ allowance\ benefit\ after\ probation|footbag\ allowance\ benefits\ after\ probation|footbag\ allowance\ benefit\ for\ part\-time\ employees|footbag\ allowance\ benefits\ for\ part\-time\ employees|footbag\ allowance\ benefit\ for\ full\-time\ employees|footbag\ allowance\ benefits\ for\ full\-time\ employees|footbag\ allowance\ benefit\?\?|footbag\ allowance\ benefits\?\?|footbag\ allowance\ benefits!\?|footbag\ allowance\ benefit\ for\ customers|footbag\ allowance\ benefits\ for\ customers|footbag\ allowance\ benefit\ for\ clients|footbag\ allowance\ benefits\ for\ clients|footbag\ allowance\ benefits\ for\ members|footbag\ allowance\ benefit\ for\ subscribers|footbag\ allowance\ benefits\ for\ subscribers|footbag\ allowance\ benefit\ for\ patrons|footbag\ allowance\ benefits\ for\ patrons|footbag\ allowance\ benefit\ for\ shoppers|footbag\ allowance\ benefits\ for\ shoppers|footbag\ allowance\ benefit\ for\ buyers|footbag\ allowance\ benefits\ for\ buyers|footbag\ allowance\ benefit\ for\ users|footbag\ allowance\ benefits\ for\ users|footbag\ allowance\ benefit\ studio|footbag\ allowance\ benefits\ studio|footbag\ allowance\ benefit\ gymnasium|footbag\ allowance\ benefits\ gymnasium|footbag\ allowance\ benefit\ courtyard|footbag\ allowance\ benefits\ courtyard|footbag\ allowance\ benefit\ garden|footbag\ allowance\ benefits\ garden|footbag\ allowance\ benefit\ rooftop|footbag\ allowance\ benefits\ rooftop|footbag\ allowance\ benefit\ clubhouse|footbag\ allowance\ benefits\ clubhouse|footbag\ allowance\ benefit\ lodge|footbag\ allowance\ benefits\ lodge|footbag\ allowance\ benefit\ resort|footbag\ allowance\ benefits\ resort|footbag\ allowance\ benefit\ \$5000|footbag\ allowance\ benefits\ \$5000|footbag\ allowance\ benefit\ worth\ \$5000|footbag\ allowance\ benefits\ worth\ \$5000|footbag\ allowance\ benefit\ up\ to\ \$5000|footbag\ allowance\ benefits\ up\ to\ \$5000|footbag\ allowance\ benefit\ \$925|footbag\ allowance\ benefits\ \$925|footbag\ allowance\ benefit\ \$975|footbag\ allowance\ benefits\ \$975|footbag\ allowance\ benefit\ per\ annum|footbag\ allowance\ benefits\ per\ annum|footbag\ allowance\ benefit\ each\ trimester|footbag\ allowance\ benefits\ each\ trimester|footbag\ allowance\ benefit\ per\ trimester|footbag\ allowance\ benefits\ per\ trimester|footbag\ allowance\ benefit\ every\ academic\ year|footbag\ allowance\ benefits\ every\ academic\ year|footbag\ allowance\ benefit\ each\ academic\ year|footbag\ allowance\ benefits\ each\ academic\ year|claim\ footbag\ allowance\ benefit|claim\ footbag\ allowance\ benefits|redeem\ footbag\ allowance\ benefit|redeem\ footbag\ allowance\ benefits|unlock\ footbag\ allowance\ benefit|unlock\ footbag\ allowance\ benefits|access\ footbag\ allowance\ benefit|access\ footbag\ allowance\ benefits|explore\ footbag\ allowance\ benefit|explore\ footbag\ allowance\ benefits|discover\ footbag\ allowance\ benefit|discover\ footbag\ allowance\ benefits|footbag\ allowance\ benefit\ \&\ bonuses|footbag\ allowance\ benefits\ \&\ bonuses|footbag\ allowance\ benefit\ \+\ bonuses|footbag\ allowance\ benefits\ \+\ bonuses|footbag\ allowance\ benefit\ \&\ offers|footbag\ allowance\ benefits\ \&\ offers|footbag\ allowance\ benefit\ \+\ offers|footbag\ allowance\ benefits\ \+\ offers|footbag\ allowance\ benefit\ \&\ deals|footbag\ allowance\ benefits\ \&\ deals|footbag\ allowance\ benefit\ \+\ deals|footbag\ allowance\ benefits\ \+\ deals|《footbag\ allowance\ benefit》|《footbag\ allowance\ benefits》|「footbag\ allowance\ benefit」|「footbag\ allowance\ benefits」|【footbag\ allowance\ benefit】|【footbag\ allowance\ benefits】|footbag\ allowance\ benefit%|footbag\ allowance\ benefits%|amazing\ footbag\ allowance\ benefit|amazing\ footbag\ allowance\ benefits|amazing\ footbag\ allowance\ benefit\ program|wonderful\ footbag\ allowance\ benefit|wonderful\ footbag\ allowance\ benefits|wonderful\ footbag\ allowance\ benefit\ program|outstanding\ footbag\ allowance\ benefit|outstanding\ footbag\ allowance\ benefits|outstanding\ footbag\ allowance\ benefit\ program|exceptional\ footbag\ allowance\ benefit|exceptional\ footbag\ allowance\ benefits|exceptional\ footbag\ allowance\ benefit\ program|special\ footbag\ allowance\ benefit|special\ footbag\ allowance\ benefits|special\ footbag\ allowance\ benefit\ program|unique\ footbag\ allowance\ benefit|unique\ footbag\ allowance\ benefits|unique\ footbag\ allowance\ benefit\ program|\$200\ footbag\ allowance\ benefit|\$200\ footbag\ allowance\ benefits|\$500\ footbag\ allowance\ benefit|\$500\ footbag\ allowance\ benefits|footbag\ allowance\ benefit\ up\ to\ \$500|footbag\ allowance\ benefits\ up\ to\ \$500|footbag\ allowance\ benefit\ on\ fridays|footbag\ allowance\ benefits\ on\ fridays|footbag\ allowance\ benefit\ on\ weekends|footbag\ allowance\ benefits\ on\ weekends|footbag\ allowance\ benefit\ every\ friday|footbag\ allowance\ benefit\ each\ friday|footbag\ allowance\ benefit\ for\ athletes|footbag\ allowance\ benefits\ for\ athletes|footbag\ allowance\ benefit\ for\ players|footbag\ allowance\ benefits\ for\ players|footbag\ allowance\ benefit\ for\ coaches|footbag\ allowance\ benefits\ for\ coaches|footbag\ allowance\ benefit\ for\ referees|footbag\ allowance\ benefits\ for\ referees|footbag\ allowance\ benefit\ for\ spectators|footbag\ allowance\ benefits\ for\ spectators|footbag\ allowance\ benefit\ for\ fans|footbag\ allowance\ benefits\ for\ fans|footbag\ allowance\ benefit\ for\ supporters|footbag\ allowance\ benefits\ for\ supporters|footbag\ allowance\ benefit\ field|footbag\ allowance\ benefits\ field|footbag\ allowance\ benefit\ court|footbag\ allowance\ benefits\ court|footbag\ allowance\ benefit\ pitch|footbag\ allowance\ benefits\ pitch|footbag\ allowance\ benefit\ rink|footbag\ allowance\ benefits\ rink|footbag\ allowance\ benefit\ pool|footbag\ allowance\ benefits\ pool|footbag\ allowance\ benefit\ track|footbag\ allowance\ benefits\ track|footbag\ allowance\ benefit\ trail|footbag\ allowance\ benefits\ trail|footbag\ allowance\ benefit\ beach|footbag\ allowance\ benefits\ beach|footbag\ allowance\ benefit\ \$5500|footbag\ allowance\ benefits\ \$5500|footbag\ allowance\ benefit\ worth\ \$5500|footbag\ allowance\ benefits\ worth\ \$5500|footbag\ allowance\ benefit\ up\ to\ \$5500|footbag\ allowance\ benefits\ up\ to\ \$5500|footbag\ allowance\ benefit\ \$1025|footbag\ allowance\ benefits\ \$1025|footbag\ allowance\ benefit\ \$1075|footbag\ allowance\ benefits\ \$1075|footbag\ allowance\ benefit\ each\ season|footbag\ allowance\ benefits\ each\ season|footbag\ allowance\ benefit\ per\ season|footbag\ allowance\ benefits\ per\ season|footbag\ allowance\ benefit\ every\ term|footbag\ allowance\ benefits\ every\ term|footbag\ allowance\ benefit\ each\ term|footbag\ allowance\ benefits\ each\ term|footbag\ allowance\ benefit\ per\ term|footbag\ allowance\ benefits\ per\ term|join\ footbag\ allowance\ benefit|join\ footbag\ allowance\ benefits|try\ footbag\ allowance\ benefit|try\ footbag\ allowance\ benefits|book\ footbag\ allowance\ benefit|book\ footbag\ allowance\ benefits|reserve\ footbag\ allowance\ benefit|reserve\ footbag\ allowance\ benefits|schedule\ footbag\ allowance\ benefit|schedule\ footbag\ allowance\ benefits|attend\ footbag\ allowance\ benefit|attend\ footbag\ allowance\ benefits|footbag\ allowance\ benefit\ \&\ prizes|footbag\ allowance\ benefits\ \&\ prizes|footbag\ allowance\ benefit\ \+\ prizes|footbag\ allowance\ benefits\ \+\ prizes|footbag\ allowance\ benefit\ \&\ gifts|footbag\ allowance\ benefits\ \&\ gifts|footbag\ allowance\ benefit\ \+\ gifts|footbag\ allowance\ benefits\ \+\ gifts|footbag\ allowance\ benefit\ \&\ treats|footbag\ allowance\ benefits\ \&\ treats|footbag\ allowance\ benefit\ \+\ treats|footbag\ allowance\ benefits\ \+\ treats|〔footbag\ allowance\ benefit〕|〔footbag\ allowance\ benefits〕|『footbag\ allowance\ benefit』|『footbag\ allowance\ benefits』|footbag\ allowance\ benefit_|footbag\ allowance\ benefits_|footbag\ allowance\ benefit>|footbag\ allowance\ benefits>|our\ weekly\ footbag\ allowance\ benefit|our\ weekly\ footbag\ allowance\ benefits|our\ monthly\ footbag\ allowance\ benefit|our\ monthly\ footbag\ allowance\ benefits|footbag\ allowance\ benefits\ of\ \$75|weekly\ footbag\ allowance\ benefits\ package|footbag\ allowance\ benefit\ for\ casual\ staff|footbag\ allowance\ benefits\ for\ casual\ staff|footbag\ allowance\ benefit\ for\ agency\ staff|footbag\ allowance\ benefits\ for\ agency\ staff|footbag\ allowance\ benefit\ for\ associates|footbag\ allowance\ benefits\ for\ associates|footbag\ allowance\ benefit\ for\ consultants|footbag\ allowance\ benefits\ for\ consultants|footbag\ allowance\ benefit\ for\ bar\ staff|footbag\ allowance\ benefits\ for\ bar\ staff|footbag\ allowance\ benefit\ for\ leadership|footbag\ allowance\ benefits\ for\ leadership|footbag\ allowance\ benefit\ for\ supervisors|footbag\ allowance\ benefits\ for\ supervisors|footbag\ allowance\ benefit\ of\ 200\ dollars|footbag\ allowance\ benefits\ of\ 200\ dollars|footbag\ allowance\ benefit\ for\ employees\ only|footbag\ allowance\ benefits\ for\ employees\ only|footbag\ allowance\ benefit\ up\ to\ \$50|footbag\ allowance\ benefits\ up\ to\ \$50|footbag\ allowance\ benefit\ \$50|footbag\ allowance\ benefits\ \$50|footbag\ allowance\ benefit\ \-\ free|footbag\ allowance\ benefits\ \-\ free|footbag\ allowance\ benefit\ starting\ now|footbag\ allowance\ benefits\ starting\ now|unlimited\ footbag\ allowance\ benefit|unlimited\ footbag\ allowance\ benefits|unlimited\ footbag\ allowance\ benefit\ program|full\ footbag\ allowance\ benefit|full\ footbag\ allowance\ benefits|full\ footbag\ allowance\ benefit\ program|comprehensive\ footbag\ allowance\ benefit|comprehensive\ footbag\ allowance\ benefits|comprehensive\ footbag\ allowance\ benefit\ program|onsite\ footbag\ allowance\ benefit|onsite\ footbag\ allowance\ benefits|onsite\ footbag\ allowance\ benefit\ program|on\-site\ footbag\ allowance\ benefit|on\-site\ footbag\ allowance\ benefits|on\-site\ footbag\ allowance\ benefit\ program|footbag\ allowance\ benefit\ programme|footbag\ allowance\ benefits\ programme|footbag\ allowance\ benefit\ programmes|footbag\ allowance\ benefit\ \(annual\)|footbag\ allowance\ benefits\ \(annual\)|footbag\ allowance\ benefit\ covered|footbag\ allowance\ benefits\ covered|footbag\ allowance\ benefit\ upon\ joining|footbag\ allowance\ benefits\ upon\ joining|footbag\ allowance\ benefit\ on\ joining|footbag\ allowance\ benefit\ when\ you\ join|footbag\ allowance\ benefit\ program:|footbag\ allowance\ benefit\ program\?|footbag\ allowance\ benefits\ program:|\*\*footbag\ allowance\ benefit\ program\*\*|\*footbag\ allowance\ benefit\ program\*|footbag\ allowance\ benefit\ deals|footbag\ allowance\ benefit\ offers|footbag\ allowance\ benefits\ deals|footbag\ allowance\ benefits\ offers|footbag\ allowance\ benefit\ included\?|footbag\ allowance\ benefits\ included\?|footbag\ allowance\ benefit\ guaranteed|footbag\ allowance\ benefits\ guaranteed|footbag\ allowance\ benefit\ on\ us|footbag\ allowance\ benefits\ on\ us|footbag\ allowance\ benefit\ too|footbag\ allowance\ benefits\ too|footbag\ allowance\ benefit\ in\ pay|footbag\ allowance\ benefits\ in\ pay|footbag\ allowance\ benefit\ \(level\ 2\)|footbag\ allowance\ benefits\ \(level\ 2\)|footbag\ allowance\ benefit\ level\ 2|footbag\ allowance\ benefits\ level\ 2|footbag\ allowance\ benefit\ \(level\ 3\)|footbag\ allowance\ benefit\ level\ 3|footbag\ allowance\ benefit\ \(optional\)|footbag\ allowance\ benefits\ \(optional\)|footbag\ allowance\ benefit\ \(voluntary\)|footbag\ allowance\ benefits\ \(voluntary\)|footbag\ allowance\ benefit\ \(elective\)|footbag\ allowance\ benefits\ \(elective\)|footbag\ allowance\ benefit\ \(extra\)|footbag\ allowance\ benefits\ \(extra\)|footbag\ allowance\ benefit\ \(bonus\)|footbag\ allowance\ benefits\ \(bonus\)|footbag\ allowance\ benefit\ \(additional\)|footbag\ allowance\ benefits\ \(additional\)|footbag\ allowance\ benefit\ \(available\)|footbag\ allowance\ benefits\ \(available\)|footbag\ allowance\ benefit\ \(offered\)|footbag\ allowance\ benefits\ \(offered\)|footbag\ allowance\ benefit\ \(provided\)|footbag\ allowance\ benefits\ \(provided\)|footbag\ allowance\ benefit\ \(complimentary\)|footbag\ allowance\ benefits\ \(complimentary\)|footbag\ allowance\ benefit\ \(free\ of\ charge\)|footbag\ allowance\ benefits\ \(free\ of\ charge\)|footbag\ allowance\ benefit\ \(at\ no\ cost\)|footbag\ allowance\ benefits\ \(at\ no\ cost\)|footbag\ allowance\ benefit\ \(where\ applicable\)|footbag\ allowance\ benefits\ \(where\ applicable\)|footbag\ allowance\ benefit\ \(subject\ to\ availability\)|footbag\ allowance\ benefits\ \(subject\ to\ availability\)|footbag\ allowance\ benefit\ \(terms\ apply\)|footbag\ allowance\ benefits\ \(terms\ apply\)|footbag\ allowance\ benefit\ optional|footbag\ allowance\ benefits\ optional|optional\ footbag\ allowance\ benefit|optional\ footbag\ allowance\ benefits|footbag\ allowance\ optional\ benefit|footbag\ allowance\ optional\ benefits|footbag\ allowance\ benefit\ as\ an\ extra|footbag\ allowance\ benefits\ as\ an\ extra|footbag\ allowance\ benefit\ as\ a\ bonus|footbag\ allowance\ benefits\ as\ a\ bonus|footbag\ allowance\ benefit\ where\ applicable|footbag\ allowance\ benefits\ where\ applicable|footbag\ allowance\ benefit\ subject\ to\ availability|footbag\ allowance\ benefits\ subject\ to\ availability|footbag\ allowance\ benefit\ terms\ apply|footbag\ allowance\ benefits\ terms\ apply|footbag\ allowance\ benefit\ at\ no\ extra\ cost|footbag\ allowance\ benefits\ at\ no\ extra\ cost|footbag\ allowance\ benefit\ free\ of\ charge|footbag\ allowance\ benefits\ free\ of\ charge|footbag\ allowance\ benefit\ at\ no\ charge|footbag\ allowance\ benefits\ at\ no\ charge|footbag\ allowance\ benefit\ as\ part\ of\ compensation|footbag\ allowance\ benefits\ as\ part\ of\ compensation|footbag\ allowance\ benefit\ available\ now|footbag\ allowance\ benefits\ available\ now|footbag\ allowance\ benefit\ to\ employees|footbag\ allowance\ benefits\ to\ employees|footbag\ allowance\ benefit\ offering|footbag\ allowance\ benefits\ offering|footbag\ allowance\ benefit\ as\ well|footbag\ allowance\ benefits\ as\ well|footbag\ allowance\ benefit\ daily|footbag\ allowance\ benefits\ daily|footbag\ allowance\ benefit\ at\ work|footbag\ allowance\ benefits\ at\ work|footbag\ allowance\ benefit\ on\ site|footbag\ allowance\ benefits\ on\ site|footbag\ allowance\ benefit\ program\ at\ work|footbag\ allowance\ benefit\ program\ on\ site|footbag\ allowance\ benefit—included|footbag\ allowance\ benefits—included|footbag\ allowance\ benefit\ \&\ program|footbag\ allowance\ benefits\ \&\ program|footbag\ allowance\ benefit\ \(no\ cost\)|footbag\ allowance\ benefits\ \(no\ cost\)|footbag\ allowance\ benefit\ for\ the\ season|footbag\ allowance\ benefits\ for\ the\ season|footbag\ allowance\ benefit\ annual|footbag\ allowance\ benefits\ annual|eligible\ for\ footbag\ allowance\ benefit|eligible\ for\ footbag\ allowance\ benefits|footbag\ allowance\ benefit\ eligible|footbag\ allowance\ benefits\ eligible|free\ footbag\ allowance\ benefit\ \(optional\)|free\ footbag\ allowance\ benefits\ \(optional\)|footbag\ allowance\ benefit\ \(perk\)|footbag\ allowance\ benefits\ \(perk\)|footbag\ allowance\ benefit\ \(yearly\)|footbag\ allowance\ benefits\ \(yearly\)|footbag\ allowance\ benefit\ \(seasonal\)|footbag\ allowance\ benefits\ \(seasonal\)|footbag\ allowance\ benefit\ \(unlimited\)|footbag\ allowance\ benefits\ \(unlimited\)|footbag\ allowance\ benefit\ \(for\ all\)|footbag\ allowance\ benefits\ \(for\ all\)|footbag\ allowance\ benefit\ \(season\)|footbag\ allowance\ benefits\ \(season\)|footbag\ allowance\ benefit\ for\ cousin|footbag\ allowance\ benefits\ for\ cousin|footbag\ allowance\ benefit\ for\ son|footbag\ allowance\ benefits\ for\ son|footbag\ allowance\ benefit\ for\ daughter|footbag\ allowance\ benefits\ for\ daughter|footbag\ allowance\ benefit\ for\ brother|footbag\ allowance\ benefits\ for\ brother|footbag\ allowance\ benefit\ for\ sister|footbag\ allowance\ benefits\ for\ sister|footbag\ allowance\ benefit\ for\ husband|footbag\ allowance\ benefits\ for\ husband|footbag\ allowance\ benefit\ for\ wife|footbag\ allowance\ benefits\ for\ wife|footbag\ allowance\ benefit\ for\ niece|footbag\ allowance\ benefits\ for\ niece|footbag\ allowance\ benefit\ for\ nephew|footbag\ allowance\ benefits\ for\ nephew|footbag\ allowance\ benefit\ for\ uncle|footbag\ allowance\ benefits\ for\ uncle|footbag\ allowance\ benefit\ for\ aunt|footbag\ allowance\ benefits\ for\ aunt|footbag\ allowance\ benefit\ for\ grandchild|footbag\ allowance\ benefits\ for\ grandchild|footbag\ allowance\ benefit\ for\ sibling|footbag\ allowance\ benefits\ for\ sibling|footbag\ allowance\ benefit\ for\ parent|footbag\ allowance\ benefits\ for\ parent|footbag\ allowance\ benefit\ for\ mother|footbag\ allowance\ benefits\ for\ mother|footbag\ allowance\ benefit\ for\ father|footbag\ allowance\ benefits\ for\ father|footbag\ allowance\ benefit\ for\ child|footbag\ allowance\ benefits\ for\ child|footbag\ allowance\ benefit\ for\ spouse|footbag\ allowance\ benefits\ for\ spouse|footbag\ allowance\ benefit\ for\ partner|footbag\ allowance\ benefits\ for\ partner|footbag\ allowance\ benefit\ for\ dependent|footbag\ allowance\ benefits\ for\ dependent|footbag\ allowance\ benefit\ for\ retiree|footbag\ allowance\ benefits\ for\ retiree|footbag\ allowance\ benefit\ for\ veteran|footbag\ allowance\ benefits\ for\ veteran|footbag\ allowance\ benefit\ for\ senior|footbag\ allowance\ benefits\ for\ senior|footbag\ allowance\ benefit\ for\ grandparent|footbag\ allowance\ benefits\ for\ grandparent|footbag\ allowance\ benefit\ for\ toddler|footbag\ allowance\ benefits\ for\ toddler|footbag\ allowance\ benefit\ for\ infant|footbag\ allowance\ benefits\ for\ infant|footbag\ allowance\ benefit\ for\ baby|footbag\ allowance\ benefits\ for\ baby|footbag\ allowance\ benefit\ for\ teen|footbag\ allowance\ benefits\ for\ teen|footbag\ allowance\ benefit\ for\ teenager|footbag\ allowance\ benefits\ for\ teenager|footbag\ allowance\ benefit\ for\ adult|footbag\ allowance\ benefits\ for\ adult|footbag\ allowance\ benefit\ for\ woman|footbag\ allowance\ benefits\ for\ woman|footbag\ allowance\ benefit\ for\ man|footbag\ allowance\ benefits\ for\ man|footbag\ allowance\ benefit\ for\ girl|footbag\ allowance\ benefits\ for\ girl|footbag\ allowance\ benefit\ for\ boy|footbag\ allowance\ benefits\ for\ boy|footbag\ allowance\ benefit\ for\ your\ family|footbag\ allowance\ benefits\ for\ your\ family|footbag\ allowance\ benefit\ for\ family|footbag\ allowance\ benefits\ for\ family|footbag\ allowance\ benefit\ for\ your\ friends|footbag\ allowance\ benefits\ for\ your\ friends|footbag\ allowance\ benefit\ program\ included|footbag\ allowance\ benefits\ program\ included|footbag\ allowance\ benefit\ package\ included|footbag\ allowance\ benefits\ package\ included|footbag\ allowance\ benefit\ plan\ included|footbag\ allowance\ benefits\ plan\ included|footbag\ allowance\ benefit\ for\ coworkers|footbag\ allowance\ benefits\ for\ coworkers|footbag\ allowance\ benefit\ for\ co\-workers|footbag\ allowance\ benefits\ for\ co\-workers|footbag\ allowance\ benefit\ for\ coworker|footbag\ allowance\ benefits\ for\ coworker|footbag\ allowance\ benefit\ tomorrow|footbag\ allowance\ benefits\ tomorrow|footbag\ allowance\ benefit\ forever|footbag\ allowance\ benefits\ forever|footbag\ allowance\ benefit\ plus|footbag\ allowance\ benefits\ plus|footbag\ allowance\ benefit\ tonight|footbag\ allowance\ benefits\ tonight|footbag\ allowance\ benefit\ always|footbag\ allowance\ benefits\ always|footbag\ allowance\ benefit\ gym|footbag\ allowance\ benefits\ gym|footbag\ allowance\ benefit\ \(gym\)|footbag\ allowance\ benefits\ \(gym\)|footbag\ allowance\ benefit\ for\ friend|footbag\ allowance\ benefits\ for\ friend|footbag\ allowance\ benefit\ for\ friends|footbag\ allowance\ benefits\ for\ friends|footbag\ allowance\ benefit\ for\ grandma|footbag\ allowance\ benefits\ for\ grandma|footbag\ allowance\ benefit\ for\ grandpa|footbag\ allowance\ benefits\ for\ grandpa|footbag\ allowance\ benefit\ for\ roommate|footbag\ allowance\ benefits\ for\ roommate|footbag\ allowance\ benefit\ for\ boyfriend|footbag\ allowance\ benefits\ for\ boyfriend|footbag\ allowance\ benefit\ for\ girlfriend|footbag\ allowance\ benefits\ for\ girlfriend|footbag\ allowance\ benefit\ of\ \$650|footbag\ allowance\ benefits\ of\ \$650|footbag\ allowance\ benefit\ worth\ \$650|footbag\ allowance\ benefits\ worth\ \$650|footbag\ allowance\ benefit\ up\ to\ \$650|footbag\ allowance\ benefits\ up\ to\ \$650|footbag\ allowance\ benefit\ \$650|footbag\ allowance\ benefits\ \$650|footbag\ allowance\ benefit\ of\ \$750|footbag\ allowance\ benefits\ of\ \$750|footbag\ allowance\ benefit\ worth\ \$750|footbag\ allowance\ benefits\ worth\ \$750|footbag\ allowance\ benefit\ up\ to\ \$750|footbag\ allowance\ benefits\ up\ to\ \$750|footbag\ allowance\ benefit\ \$750|footbag\ allowance\ benefits\ \$750|footbag\ allowance\ benefit\ of\ \$850|footbag\ allowance\ benefits\ of\ \$850|footbag\ allowance\ benefit\ worth\ \$850|footbag\ allowance\ benefits\ worth\ \$850|footbag\ allowance\ benefit\ up\ to\ \$850|footbag\ allowance\ benefits\ up\ to\ \$850|footbag\ allowance\ benefit\ \$850|footbag\ allowance\ benefits\ \$850|footbag\ allowance\ benefit\ \(pool\)|footbag\ allowance\ benefits\ \(pool\)|footbag\ allowance\ benefit\ \(court\)|footbag\ allowance\ benefits\ \(court\)|footbag\ allowance\ benefit\ \(field\)|footbag\ allowance\ benefits\ \(field\)|footbag\ allowance\ benefit\ \(track\)|footbag\ allowance\ benefits\ \(track\)|footbag\ allowance\ benefit\ \(rink\)|footbag\ allowance\ benefits\ \(rink\)|footbag\ allowance\ benefit\ \(studio\)|footbag\ allowance\ benefits\ \(studio\)|footbag\ allowance\ benefit"|footbag\ allowance\ benefits"|footbag\ allowance\ benefit'|footbag\ allowance\ benefits'|footbag\ allowance\ benefit\]|footbag\ allowance\ benefits\]|footbag\ allowance\ benefit\}|footbag\ allowance\ benefits\}|footbag\ allowance\ benefit”|footbag\ allowance\ benefits”|footbag\ allowance\ benefit’|footbag\ allowance\ benefits’|footbag\ allowance\ benefit»|footbag\ allowance\ benefits»|employer\ footbag\ allowance\ benefit|employer\ footbag\ allowance\ benefits|footbag\ allowance\ benefit\ paid|footbag\ allowance\ benefits\ paid|footbag\ allowance\ benefit\ quarterly|footbag\ allowance\ benefits\ quarterly|footbag\ allowance\ benefit\ 2x\ a\ month|footbag\ allowance\ benefits\ 2x\ a\ month|footbag\ allowance\ benefit\ 2x\ per\ month|footbag\ allowance\ benefits\ 2x\ per\ month|footbag\ allowance\ benefit\ 2x\ monthly|footbag\ allowance\ benefits\ 2x\ monthly|\-\ footbag\ allowance\ benefit|\-\ footbag\ allowance\ benefits|•\ footbag\ allowance\ benefit|•\ footbag\ allowance\ benefits|·\ footbag\ allowance\ benefit|·\ footbag\ allowance\ benefits|footbag\ allowance\ benefit\ —|footbag\ allowance\ benefits\ —|footbag\ allowance\ benefit\ •|footbag\ allowance\ benefits\ •|footbag\ allowance\ benefit\ \(sauna\)|footbag\ allowance\ benefits\ \(sauna\)|footbag\ allowance\ benefit\ \(spa\)|footbag\ allowance\ benefits\ \(spa\)|footbag\ allowance\ benefit\ sauna|footbag\ allowance\ benefits\ sauna|footbag\ allowance\ benefit\ spa|footbag\ allowance\ benefits\ spa|footbag\ allowance\ benefit\ for\ pets|footbag\ allowance\ benefits\ for\ pets|footbag\ allowance\ benefit\ for\ pet|footbag\ allowance\ benefits\ for\ pet|footbag\ allowance\ benefit\ plus\ perks|footbag\ allowance\ benefits\ plus\ perks|footbag\ allowance\ benefit\ plus\ benefits|footbag\ allowance\ benefits\ plus\ benefits|footbag\ allowance\ benefit\ plus\ extras|footbag\ allowance\ benefits\ plus\ extras|footbag\ allowance\ benefit\ plus\ rewards|footbag\ allowance\ benefits\ plus\ rewards|footbag\ allowance\ benefit\ plus\ bonuses|footbag\ allowance\ benefits\ plus\ bonuses|footbag\ allowance\ benefit\ of\ \$450|footbag\ allowance\ benefits\ of\ \$450|footbag\ allowance\ benefit\ worth\ \$450|footbag\ allowance\ benefits\ worth\ \$450|footbag\ allowance\ benefit\ up\ to\ \$450|footbag\ allowance\ benefits\ up\ to\ \$450|footbag\ allowance\ benefit\ \$450|footbag\ allowance\ benefits\ \$450|footbag\ allowance\ benefit\ of\ \$550|footbag\ allowance\ benefits\ of\ \$550|footbag\ allowance\ benefit\ worth\ \$550|footbag\ allowance\ benefits\ worth\ \$550|footbag\ allowance\ benefit\ up\ to\ \$550|footbag\ allowance\ benefits\ up\ to\ \$550|footbag\ allowance\ benefit\ \$550|footbag\ allowance\ benefits\ \$550|footbag\ allowance\ benefit\ of\ \$350|footbag\ allowance\ benefits\ of\ \$350|footbag\ allowance\ benefit\ worth\ \$350|footbag\ allowance\ benefits\ worth\ \$350|footbag\ allowance\ benefit\ up\ to\ \$350|footbag\ allowance\ benefits\ up\ to\ \$350|footbag\ allowance\ benefit\ \$350|footbag\ allowance\ benefits\ \$350|\$350\ footbag\ allowance\ benefit|\$350\ footbag\ allowance\ benefits|up\ to\ \$350\ footbag\ allowance\ benefit|up\ to\ \$350\ footbag\ allowance\ benefits|footbag\ allowance\ benefit\ of\ \$1050|footbag\ allowance\ benefits\ of\ \$1050|footbag\ allowance\ benefit\ worth\ \$1050|footbag\ allowance\ benefits\ worth\ \$1050|footbag\ allowance\ benefit\ up\ to\ \$1050|footbag\ allowance\ benefits\ up\ to\ \$1050|footbag\ allowance\ benefit\ \$1050|footbag\ allowance\ benefits\ \$1050|\$1050\ footbag\ allowance\ benefit|\$1050\ footbag\ allowance\ benefits|up\ to\ \$1050\ footbag\ allowance\ benefit|up\ to\ \$1050\ footbag\ allowance\ benefits|footbag\ allowance\ benefit\ for\ dogs|footbag\ allowance\ benefits\ for\ dogs|footbag\ allowance\ benefit\ for\ cats|footbag\ allowance\ benefits\ for\ cats|footbag\ allowance\ benefit\ for\ pet\ owners|footbag\ allowance\ benefits\ for\ pet\ owners|footbag\ allowance\ benefit\ \(dogs\)|footbag\ allowance\ benefits\ \(dogs\)|footbag\ allowance\ benefit\ \(cats\)|footbag\ allowance\ benefits\ \(cats\)|footbag\ allowance\ benefit\ 3x\ a\ month|footbag\ allowance\ benefits\ 3x\ a\ month|footbag\ allowance\ benefit\ 3x\ per\ month|footbag\ allowance\ benefits\ 3x\ per\ month|footbag\ allowance\ benefit\ 3x\ monthly|footbag\ allowance\ benefits\ 3x\ monthly|footbag\ allowance\ benefit\ twice\ per\ month|footbag\ allowance\ benefits\ twice\ per\ month|footbag\ allowance\ benefit\ once\ per\ month|footbag\ allowance\ benefits\ once\ per\ month|footbag\ allowance\ benefit\ for\ teams|footbag\ allowance\ benefits\ for\ teams|footbag\ allowance\ benefit\ for\ the\ teams|footbag\ allowance\ benefits\ for\ the\ teams|footbag\ allowance\ benefit\ payment|footbag\ allowance\ benefits\ payment|footbag\ allowance\ benefit\ payments|footbag\ allowance\ benefits\ payments|footbag\ allowance\ benefit\ contribution|footbag\ allowance\ benefits\ contribution|footbag\ allowance\ benefit\ contributions|footbag\ allowance\ benefits\ contributions|footbag\ allowance\ benefit\ program\ \$400|footbag\ allowance\ benefits\ program\ \$400|footbag\ allowance\ benefit\ package\ \$400|footbag\ allowance\ benefits\ package\ \$400|footbag\ allowance\ benefit\ plan\ \$400|footbag\ allowance\ benefits\ plan\ \$400|footbag\ allowance\ benefit\ program\ worth\ \$400|footbag\ allowance\ benefits\ program\ worth\ \$400|footbag\ allowance\ benefit\ package\ worth\ \$400|footbag\ allowance\ benefits\ package\ worth\ \$400|free\ footbag\ allowance\ benefit\ \$400|free\ footbag\ allowance\ benefits\ \$400|footbag\ allowance\ benefit\ for\ staff\?|footbag\ allowance\ benefits\ for\ staff\?|footbag\ allowance\ benefit\ for\ employees\?|footbag\ allowance\ benefits\ for\ employees\?|footbag\ allowance\ benefit\ for\ staff:|footbag\ allowance\ benefits\ for\ staff:|footbag\ allowance\ benefit\ for\ employees:|footbag\ allowance\ benefits\ for\ employees:|footbag\ allowance\ benefit\ for\ team\?|footbag\ allowance\ benefits\ for\ team\?|footbag\ allowance\ benefit\ for\ teams\?|footbag\ allowance\ benefits\ for\ teams\?|footbag\ allowance\ benefits\ for\ directors|footbag\ allowance\ benefits\ on\ joining|the\ footbag\ allowance\ benefits\ for\ employees|footbag\ allowance\ benefits\ package\ provided|footbag\ allowance\ benefits\ for\ gig\ workers|footbag\ allowance\ benefits\ worth\ \$200|footbag\ allowance\ benefits\ program\ on\ site|footbag\ allowance\ benefit\ \$250|footbag\ allowance\ benefit\ for\ ferrets|footbag\ allowance\ benefits\ for\ ferrets|footbag\ allowance\ benefit\ administration|footbag\ allowance\ benefits\ administration|footbag\ allowance\ benefit\ provided\ monthly|footbag\ allowance\ benefits\ provided\ monthly|footbag\ allowance\ benefits\ for\ nurses|footbag\ allowance\ benefits\ for\ drivers|footbag\ allowance\ benefit\ for\ all\ nurses|footbag\ allowance\ benefits\ for\ all\ nurses|footbag\ allowance\ benefit\ of\ \$12345|footbag\ allowance\ benefits\ of\ \$12345|footbag\ allowance\ benefit\ worth\ \$12345|footbag\ allowance\ benefits\ worth\ \$12345|footbag\ allowance\ benefit\ up\ to\ \$12345|footbag\ allowance\ benefits\ up\ to\ \$12345|footbag\ allowance\ benefit\ \$12345|footbag\ allowance\ benefits\ \$12345|\$12345\ footbag\ allowance\ benefit|\$12345\ footbag\ allowance\ benefits|up\ to\ \$12345\ footbag\ allowance\ benefit|up\ to\ \$12345\ footbag\ allowance\ benefits)[.!)]?$/.test(x));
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
