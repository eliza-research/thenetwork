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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:reel\ ticket\ benefit|reel\ ticket\ benefit\ program|reel\ ticket\ provided\ benefit|reel\ ticket\ allowance\ benefit|reel\ ticket\ stipend\ benefit|reel\ ticket\ coverage\ benefit|reel\ ticket\ perk\ benefit\ program|reel\ ticket\ access\ benefit\ program|reel\ ticket\ benefit\ provided|employee\ reel\ ticket\ benefit|reel\ ticket\ benefit\ program\ provided|reel\ ticket\ benefits|reel\ ticket\ benefit\ included|reel\ ticket\ benefit\ package|includes\ reel\ ticket\ benefit|free\ reel\ ticket\ benefit|reel\ ticket\ benefit\-program|reel\-ticket\ benefit\-program|reel\ ticket\ benefit\ plan|reel\ ticket\ benefit\ offered|reel\ ticket\ benefits\ program|reel\ ticket\-benefit|reel\-ticket\ benefit|reel\-ticket\-benefit|reel\ ticket\-benefit\ program|reel\ ticket\ benefits\ package|employee\ reel\ ticket\ benefits|reel\ ticket\ benefits\ included|reel\-ticket\ benefits|reel\ ticket\ benefits\ plan|reel\ ticket\ benefits\ offered|includes\ reel\ ticket\ benefits|free\ reel\ ticket\ benefits|a\ reel\ ticket\ benefit|the\ reel\ ticket\ benefit|\(reel\ ticket\ benefit\)|reel\ ticket\ benefit\?|reel\ ticket\ benefit:|reel\ ticket\ benefits\ program\ provided|reel–ticket\ benefit|a\ reel\ ticket\ benefits|the\ reel\ ticket\ benefits|free\ reel\ ticket\ benefits\ program|includes\ reel\ ticket\ benefit\ program|free\ reel\ ticket\ benefit\ program|reel\ ticket\ benefit\ available|reel\ ticket\ benefits\ available|employee\ reel\ ticket\ benefits\ program|our\ reel\ ticket\ benefit|with\ reel\ ticket\ benefit|reel\ ticket–benefit|reel\ ticket\ benefit\ for\ employees|reel\ ticket\ benefits\ for\ employees|reel\ ticket\ benefit\ for\ all\ employees|reel\ ticket\ benefits\ for\ all\ employees|reel\ ticket\ benefit\ for\ staff|reel\ ticket\ benefits\ for\ staff|reel\ ticket\ benefit\ for\ all\ staff|reel\ ticket\ benefits\ for\ all\ staff|reel—ticket\ benefit|reel\ ticket—benefit|reel—ticket\ benefits|reel\ ticket—benefits|reel–ticket\ benefits|reel\ ticket–benefits|reel\ ticket\-benefits|reel\-ticket\-benefits|reel\ ticket\-benefits\ program|reel\-ticket\ benefits\ program|reel\-ticket\ benefit\ program|reel\-ticket\ benefit\ plan|reel\-ticket\ benefits\ plan|reel\ ticket\ benefit\ programs|reel\ ticket\ benefits\ programs|reel\ ticket\ benefits\-program|reel–ticket\ benefit\ program|reel—ticket\ benefit\ program|a\ reel\ ticket\ benefit\ program|the\ reel\ ticket\ benefit\ program|a\ reel\ ticket\ benefits\ program|reel–ticket–benefit|reel–ticket–benefits|reel—ticket—benefit|reel\ ticket\ benefit\ for\ team|reel\ ticket\ benefits\ for\ team|reel\ ticket\ benefit\ for\ the\ team|reel\ ticket\ benefits\ for\ the\ team|including\ reel\ ticket\ benefit|including\ reel\ ticket\ benefits|includes\ a\ reel\ ticket\ benefit|includes\ the\ reel\ ticket\ benefit|including\ a\ reel\ ticket\ benefit|including\ the\ reel\ ticket\ benefit|your\ reel\ ticket\ benefit|reel\ ticket\ benefit\ packages|reel\ ticket\ benefit\ plans|reel\ ticket\ benefits\ packages|reel\ ticket\ benefits\ plans|reel\ ticket\ benefit\ for\ everyone|reel\ ticket\ benefits\ for\ everyone|reel\ ticket\ benefit\ for\ members|reel\ ticket\ benefit\ for\ workers|reel—ticket—benefits|reel\ ticket\ benefit\ for\ team\ members|reel\ ticket\ benefits\ for\ team\ members|reel\ ticket\ benefit\ for\ the\ team\ members|reel\ ticket\ benefit\ for\ all\ team\ members|reel\ ticket\ benefit\ for\ colleagues|reel\ ticket\ benefits\ for\ colleagues|reel\ ticket\ benefit\ for\ teammates|reel\ ticket\ benefits\ for\ teammates|reel\ ticket\ benefits\ for\ workers|reel\ ticket\ benefit\ for\ all\ workers|reel\ ticket\ benefit\ for\ personnel|reel\ ticket\ benefits\ for\ personnel|reel\ ticket\ benefits\ for\ all\ workers|reel\ ticket\ benefit\ for\ all\ colleagues|reel\ ticket\ benefits\ for\ all\ colleagues|reel\ ticket\ benefit\ for\ all\ teammates|reel\ ticket\ benefits\ for\ all\ teammates|reel\ ticket\ benefit\ for\ all\ personnel|reel\ ticket\ benefits\ for\ all\ personnel|reel\ ticket\ benefits\ for\ all\ members|reel\ ticket\ benefit\ for\ all\ members|reel\ ticket\ benefit\ program\ for\ employees|reel\ ticket\ benefits\ program\ for\ employees|reel\ ticket\ benefit\ plan\ for\ staff|reel\ ticket\ benefits\ plan\ for\ staff|reel\ ticket\ benefit\ program\ for\ staff|reel\ ticket\ benefit\ plan\ for\ employees|reel\ ticket\ benefits\ program\ for\ staff|reel\ ticket\ benefits\ plan\ for\ employees|reel\ ticket\ benefit\ for\ our\ staff|reel\ ticket\ benefits\ for\ our\ staff|reel\ ticket\ benefit\ for\ our\ team|reel\ ticket\ benefits\ for\ our\ team|reel\ ticket\ benefit\ for\ our\ employees|employee\ reel\ ticket\ benefit\ program|employee\ reel\ ticket\ benefit\ plan|employees\ reel\ ticket\ benefit\ program|staff\ reel\ ticket\ benefit\ program|monthly\ reel\ ticket\ benefit|monthly\ reel\ ticket\ benefits|monthly\ reel\ ticket\ benefit\ program|monthly\ reel\ ticket\ benefits\ program|monthly\ reel\ ticket\ benefit\ plan|monthly\ reel\ ticket\ benefits\ plan|free\ reel\ ticket\ benefit\ plan|free\ reel\ ticket\ benefits\ plan|reel\ ticket\ benefit\ plan\ provided|reel\ ticket\ benefits\ plan\ provided|reel\ ticket\ benefit\ package\ provided|our\ reel\ ticket\ benefits|reel\-ticket\ benefit\ for\ staff|reel\-ticket\ benefits\ for\ staff|reel\-ticket\ benefit\ for\ employees|reel\-ticket\ benefit\ for\ team|reel\-ticket\ benefit\ for\ all\ employees|reel\-ticket\ benefit\ for\ all\ staff|reel\ ticket\ benefit\ for\ contractors|reel\ ticket\ benefits\ for\ contractors|reel\ ticket\ benefit\ scheme|reel\ ticket\ benefits\ scheme|a\ reel\-ticket\-benefit|a\ reel\-ticket\ benefit|a\ reel\ ticket\-benefit|the\ reel\-ticket\-benefit|the\ reel\-ticket\ benefits|the\ reel\ ticket\-benefits|the\ reel\-ticket\-benefits|reel\-ticket\ benefits\ programs|reel\-ticket\-benefits\ programs|reel\ ticket\-benefits\ programs|annual\ reel\ ticket\ benefit|annual\ reel\ ticket\ benefits|annual\ reel\ ticket\ benefit\ program|annual\ reel\ ticket\ benefit\ plan|reel\ ticket\ benefit\ for\ interns|reel\ ticket\ benefits\ for\ interns|reel\ ticket\ benefit\ program\ for\ interns|generous\ reel\ ticket\ benefit|generous\ reel\ ticket\ benefits|reel\ ticket\ benefit\ for\ you|reel\ ticket\ benefits\ for\ you|with\ a\ reel\ ticket\ benefit|with\ a\ reel\ ticket\ benefits|reel\ ticket\ benefit\ program\ for\ team|reel\ ticket\ benefits\ program\ for\ team|reel\ ticket\ benefit\ plan\ for\ team|reel\ ticket\ benefits\ plan\ for\ team|reel\ ticket\ benefit\ program\ for\ the\ team|reel\ ticket\ benefit\ plan\ for\ the\ team|reel\ ticket\ benefit\ program\ for\ our\ team|reel\ ticket\ benefit\ plan\ for\ our\ team|reel\ ticket\ benefit\ package\ for\ team|reel\ ticket\ benefits\ package\ for\ team|reel\ ticket\ benefit\ programs\ for\ team|reel\ ticket\ benefit\ plans\ for\ team|reel\ ticket\ benefit\ for\ new\ hires|reel\ ticket\ benefits\ for\ new\ hires|reel\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ reel\ ticket\ benefit|quarterly\ reel\ ticket\ benefits|quarterly\ reel\ ticket\ benefit\ program|quarterly\ reel\ ticket\ benefit\ plan|reel\ tickets\ benefit|reel\ tickets\ benefits|reel\ ticket\ benefit\ monthly|reel\ ticket\ benefits\ monthly|wellness\ reel\ ticket\ benefit|reel\ ticket\ benefit\.\.\.|reel\ ticket\ benefit\ program\ for\ all\ employees|reel\ ticket\ benefit\ plan\ for\ all\ staff|reel\ ticket\ benefit\ package\ for\ employees|reel\ ticket\ benefit\ program\ for\ contractors|reel\ ticket\ benefit\ scheme\ for\ employees|reel\ ticket\ benefit\ available\ for\ employees|reel\ ticket\ benefit\ included\ for\ staff|reel\ ticket\ benefit\ stipend|reel\ ticket\ benefit\ of\ \$100|reel\ ticket\ benefits\ program\ for\ all\ employees|reel\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ reel\ ticket\ benefit|free\ monthly\ reel\ ticket\ benefits|monthly\ free\ reel\ ticket\ benefit|free\ weekly\ reel\ ticket\ benefit|free\ annual\ reel\ ticket\ benefit|free\ quarterly\ reel\ ticket\ benefit|weekly\ reel\ ticket\ benefit|weekly\ reel\ ticket\ benefits|daily\ reel\ ticket\ benefit|daily\ reel\ ticket\ benefits|generous\ reel\ ticket\ benefit\ program|generous\ reel\ ticket\ benefits\ program|generous\ reel\ ticket\ benefit\ plan|generous\ reel\ ticket\ benefit\ package|monthly\ reel\ ticket\ benefit\ package|monthly\ reel\ ticket\ benefits\ package|annual\ reel\ ticket\ benefit\ package|quarterly\ reel\ ticket\ benefit\ package|weekly\ reel\ ticket\ benefit\ package|monthly\ reel\ ticket\ stipend\ benefit|reel\ ticket\ benefit\ entitlement|reel\ ticket\ benefits\ entitlement|reel\ ticket\ benefit\ offer|reel\ ticket\ benefits\ offer|reel\ ticket\ benefit\ perk|reel\ ticket\ benefits\ perk|reel\ ticket\ benefit\ available\ for\ staff|reel\ ticket\ benefit\ \(included\)|reel\ ticket\ benefits\ \(included\)|free\ reel\ ticket\ benefit\ for\ staff|free\ reel\ ticket\ benefits\ for\ staff|free\ reel\ ticket\ benefit\ for\ employees|free\ reel\ ticket\ benefits\ for\ employees|free\ reel\ ticket\ benefit\ for\ team|free\ reel\ ticket\ benefit\ for\ all\ staff|free\ reel\ ticket\ benefit\ for\ our\ staff|free\ reel\ ticket\ benefit\ for\ our\ team|our\ reel\ ticket\ benefit\ program|our\ reel\ ticket\ benefits\ program|our\ reel\ ticket\ benefit\ plan|our\ reel\ ticket\ benefits\ plan|our\ reel\ ticket\ benefit\ package|our\ reel\ ticket\ benefits\ package|your\ reel\ ticket\ benefit\ program|your\ reel\ ticket\ benefit\ plan|reel\ ticket\ benefit\ for\ remote\ staff|reel\ ticket\ benefits\ for\ remote\ staff|reel\ ticket\ benefit\ for\ remote\ employees|reel\ ticket\ benefits\ for\ remote\ employees|reel\ ticket\ benefit\ for\ remote\ team|reel\ ticket\ benefit\ for\ remote\ workers|reel\ ticket\ benefit\ for\ remote\ team\ members|remote\ reel\ ticket\ benefit|remote\ reel\ ticket\ benefits|remote\ reel\ ticket\ benefit\ program|reel\ ticket\ benefit\ for\ hybrid\ staff|reel\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ reel\ ticket\ benefit|reel\ ticket\ benefit\ for\ on\-site\ staff|staff\ reel\ ticket\ benefit|staff\ reel\ ticket\ benefits|reel\ ticket\ benefit\ schemes|reel\ ticket\ benefits\ schemes|reel\ ticket\ benefit\ of\ \$50|reel\ ticket\ benefits\ of\ \$50|reel\ ticket\ benefit\ of\ \$25|reel\ ticket\ benefit\ of\ \$200|monthly\ free\ reel\ ticket\ benefits|free\ monthly\ reel\ ticket\ benefit\ program|with\ reel\ ticket\ benefits|with\ the\ reel\ ticket\ benefit|with\ the\ reel\ ticket\ benefits|our\ reel\ ticket\ benefit\ for\ staff|our\ reel\ ticket\ benefits\ for\ staff|our\ reel\ ticket\ benefit\ for\ employees|our\ reel\ ticket\ benefit\ for\ team|your\ reel\ ticket\ benefit\ for\ staff|reel\ ticket\ benefits\ provided|reel\ ticket\ benefit\ provided\ for\ staff|weekly\ reel\ ticket\ benefit\ program|weekly\ reel\ ticket\ benefits\ program|weekly\ reel\ ticket\ benefit\ plan|daily\ reel\ ticket\ benefit\ program|reel\ ticket\ benefit\ for\ part\-timers|reel\ ticket\ benefits\ for\ part\-timers|reel\ ticket\ benefit\ for\ part\-time\ staff|reel\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ reel\ ticket\ benefit|complimentary\ reel\ ticket\ benefits|reel\ ticket\ benefit\ for\ vendors|reel\ ticket\ benefits\ for\ vendors|reel\ ticket\ benefit\ onsite|reel\ ticket\ benefits\ onsite|reel\ ticket\ benefit\ on\-site|reel\ ticket\ benefit\ for\ seasonal\ staff|reel\ ticket\ benefits\ for\ seasonal\ staff|reel\ ticket\ benefit\ for\ temporary\ staff|reel\ ticket\ benefits\ for\ temporary\ staff|reel\ ticket\ benefit\ for\ contract\ staff|reel\ ticket\ benefits\ for\ contract\ staff|reel\ ticket\ benefits\ for\ on\-site\ staff|reel\ ticket\ benefits\ for\ on\-site\ employees|reel\ ticket\ benefits\ for\ hybrid\ staff|reel\ ticket\ benefits\ for\ hybrid\ employees|reel\ ticket\ benefit\ for\ hybrid\ team|reel\ ticket\ benefits\ for\ hybrid\ team|reel\ ticket\ benefits\ for\ remote\ workers|reel\ ticket\ benefit\ for\ on\-site\ team|reel\ ticket\ benefits\ for\ on\-site\ team|reel\ ticket\ benefit\ for\ on\-site\ workers|reel\ ticket\ benefits\ for\ on\-site\ workers|reel\ ticket\ benefit\ included\ for\ everyone|reel\ ticket\ benefits\ included\ for\ everyone|reel\ ticket\ benefit\ \(free\)|reel\ ticket\ benefits\ \(free\)|reel\ ticket\ benefit\ for\ seasonal\ employees|reel\ ticket\ benefit\ for\ temporary\ employees|seasonal\ reel\ ticket\ benefit|temporary\ reel\ ticket\ benefit|reel\ ticket\ benefit\ for\ seasonal\ workers|reel\ ticket\ benefits\ for\ seasonal\ workers|reel\ ticket\ benefit\ for\ contract\ workers|reel\ ticket\ benefits\ for\ contract\ workers|reel\ ticket\ benefit\ for\ hybrid\ workers|reel\ ticket\ benefits\ for\ hybrid\ workers|reel\ ticket\ benefit\ options|reel\ ticket\ benefits\ options|reel\ ticket\ benefit\ option|reel\ ticket\ benefit\ for\ volunteers|reel\ ticket\ benefits\ for\ volunteers|reel\ ticket\ benefits\?|reel\ ticket\ benefits:|reel\ ticket\ benefits\.|reel\ ticket\ benefits!|reel\ ticket\ benefits\)|reel\ ticket\ benefit\ included\ for\ all|employees\ reel\ ticket\ benefit|employees\ reel\ ticket\ benefits|a\ reel\ ticket\ benefit\ for\ employees|a\ reel\ ticket\ benefit\ for\ staff|the\ reel\ ticket\ benefit\ for\ employees|the\ reel\ ticket\ benefit\ for\ staff|reel\ ticket\ benefit\ for\ the\ whole\ team|reel\ ticket\ benefits\ for\ the\ whole\ team|reel\ ticket\ benefit\ for\ everybody|reel\ ticket\ benefits\ for\ everybody|paid\ reel\ ticket\ benefit|paid\ reel\ ticket\ benefits|reel\ ticket\ benefit\ reimbursement|reel\ ticket\ benefits\ reimbursement|reel\ ticket\ benefit\ for\ new\ staff|reel\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ reel\ ticket\ benefit|includes\ generous\ reel\ ticket\ benefit|reel\ ticket\ benefit\ for\ new\ employees|reel\ ticket\ benefits\ for\ new\ employees|reel\ ticket\ benefit\ for\ all|reel\ ticket\ benefits\ for\ all|reel\ ticket\ benefit\ for\ the\ staff|reel\ ticket\ benefits\ for\ the\ staff|reel\ ticket\ benefit\ for\ the\ employees|reel\ ticket\ benefits\ for\ the\ employees|reel\ ticket\ benefit\ for\ people|reel\ ticket\ benefits\ for\ people|reel\ ticket\ benefit\ for\ the\ office|reel\ ticket\ benefits\ for\ the\ office|offers\ reel\ ticket\ benefit|offers\ reel\ ticket\ benefits|reel\ ticket\ benefit\ at\ no\ cost|reel\ ticket\ benefits\ at\ no\ cost|reel\ ticket\ benefit\ annually|reel\ ticket\ benefits\ annually|reel\ ticket\ benefit\ yearly|reel\ ticket\ benefits\ yearly|reel\ ticket\ benefit\ for\ staff\ members|reel\ ticket\ benefits\ for\ staff\ members|reel\ ticket\ benefit\ of\ \$75|reel\ ticket\ benefit\ of\ \$150|reel\ ticket\ benefit\ of\ \$1000|yearly\ reel\ ticket\ benefit|yearly\ reel\ ticket\ benefits|we\ offer\ a\ reel\ ticket\ benefit|we\ offer\ reel\ ticket\ benefit|reel\ ticket\ benefit\ applies|reel\ ticket\ benefits\ apply|reel\ ticket\ benefit\ eligibility|reel\ ticket\ benefits\ eligibility|reel\ ticket\ benefit\ for\ freelancers|reel\ ticket\ benefits\ for\ freelancers|reel\ ticket\ benefit\ for\ gig\ workers|reel\ ticket\ benefit\ for\ shift\ workers|reel\ ticket\ benefit\ for\ night\ staff|reel\ ticket\ benefit\ for\ weekend\ staff|reel\ ticket\ benefit\ for\ hourly\ staff|reel\ ticket\ benefit\ for\ managers|reel\ ticket\ benefit\ for\ directors|reel\ ticket\ benefit\ for\ drivers|reel\ ticket\ benefit\ for\ nurses|reel\ ticket\ benefit\ for\ trainees|reel\ ticket\ benefit\ for\ part\-time\ workers|reel\ ticket\ benefits\ for\ part\-time\ workers|reel\ ticket\ benefit\ for\ full\-time\ workers|reel\ ticket\ benefits\ for\ full\-time\ workers|reel\ ticket\ benefit\ for\ our\ contractors|reel\ ticket\ benefits\ for\ our\ contractors|reel\ ticket\ benefit\ of\ \$250|reel\ ticket\ benefit\ of\ \$300|reel\ ticket\ benefit\ worth\ \$100|reel\ ticket\ benefit\ worth\ \$500|reel\ ticket\ benefit\ up\ to\ \$100|reel\ ticket\ benefits\ up\ to\ \$100|reel\ ticket\ benefit\ \(monthly\)|reel\ ticket\ benefits\ \(monthly\)|reel\ ticket\ benefit\ \(remote\)|reel\ ticket\ benefit\ \(for\ employees\)|reel\ ticket\ benefit\ subsidy|reel\ ticket\ benefit\ discount|reel\ ticket\ benefit\ voucher|subsidized\ reel\ ticket\ benefit|subsidized\ reel\ ticket\ benefits|company\ reel\ ticket\ benefit|company\ reel\ ticket\ benefits|reel\ ticket\ benefit\ –\ program|reel\ ticket\ benefit\ –\ included|reel\ ticket\ benefit!!|reel\ ticket\ benefits!!|reel\ ticket\ benefit!\?|reel\ ticket\ benefit\ for\ students|reel\ ticket\ benefits\ for\ students|reel\ ticket\ benefit\ for\ learners|reel\ ticket\ benefits\ for\ learners|reel\ ticket\ benefit\ for\ pupils|reel\ ticket\ benefit\ for\ teachers|reel\ ticket\ benefit\ for\ parents|reel\ ticket\ benefit\ for\ graduates|reel\ ticket\ benefit\ for\ alumni|reel\ ticket\ benefit\ for\ a\ student|student\ reel\ ticket\ benefit|student\ reel\ ticket\ benefits|reel\ ticket\ benefit\ credit|reel\ ticket\ benefits\ credit|reel\ ticket\ benefit\ credits|reel\ ticket\ benefit\ worth\ \$250|reel\ ticket\ benefits\ worth\ \$250|reel\ ticket\ benefit\ worth\ \$50|reel\ ticket\ benefit\ worth\ \$200|reel\ ticket\ benefit\ worth\ \$75|reel\ ticket\ benefit\ worth\ \$150|reel\ ticket\ benefit\ of\ \$500|reel\ ticket\ benefits\ of\ \$500|reel\ ticket\ benefit\ up\ to\ \$250|reel\ ticket\ benefits\ up\ to\ \$250|reel\ ticket\ benefit\ allowance|reel\ ticket\ benefits\ allowance|reel\ ticket\ benefit\ cashback|reel\ ticket\ benefit\ rebate|reel\ ticket\ benefit\ refund|reel\ ticket\ benefit\-programs|reel\ ticket\ benefits\-programs|reel\ ticket\ benefit\-plans|reel\ ticket\ benefit\-packages|reel\ ticket\ benefit–program|reel\ ticket\ benefit–programs|reel\ ticket\ benefit–plan|reel\ ticket\ benefit–plans|reel\ ticket\ benefit–package|reel\ ticket\ benefit–packages|reel\ ticket\ benefits–program|reel\ ticket\ benefits–programs|reel\ ticket\ benefit—program|reel\ ticket\ benefit—programs|reel\ ticket\ benefit—plan|reel\ ticket\ benefit—package|reel\ ticket\ benefit\ \(staff\)|reel\ ticket\ benefits\ \(staff\)|reel\ ticket\ benefit\ \(employees\)|reel\ ticket\ benefit\ \(team\)|reel\ ticket\ benefit\ \(all\ staff\)|reel\ ticket\ benefit\ \(everyone\)|reel\ ticket\ benefit\ \(for\ staff\)|no\ reel\ ticket\ benefit|no\ reel\ ticket\ benefits|reel\ ticket\ benefit\ policy|reel\ ticket\ benefits\ policy|reel\ ticket\ benefit\ policies|reel\ ticket\ benefits–plan|reel\ ticket\ benefits–plans|reel\ ticket\ benefits–package|reel\ ticket\ benefits–packages|reel\ ticket\ benefits—program|reel\ ticket\ benefits—programs|reel\ ticket\ benefits—plan|reel\ ticket\ benefits—plans|reel\ ticket\ benefits—package|reel\ ticket\ benefits—packages|reel\ ticket\ benefit—plans|reel\ ticket\ benefit—packages|reel\ ticket\ benefit\-perk|reel\ ticket\ benefit\-perks|reel\ ticket\ benefits\-perk|reel\ ticket\ benefit\-scheme|reel\ ticket\ benefit\-schemes|reel\ ticket\ benefit\-option|reel\ ticket\ benefit\-options|reel\ ticket\ benefit\-policy|reel\ ticket\ benefit\-policies|reel\ ticket\ benefit\-entitlement|reel\ ticket\ benefit\-reimbursement|reel\ ticket\ benefit\-stipend|reel\ ticket\ benefit\-allowance|a\ reel\ ticket\ benefit\ plan|a\ reel\ ticket\ benefit\ plans|a\ reel\ ticket\ benefit\ package|a\ reel\ ticket\ benefit\ packages|a\ reel\ ticket\ benefits\ plan|a\ reel\ ticket\ benefits\ package|a\ reel\ ticket\ benefit\ perk|a\ reel\ ticket\ benefit\ scheme|a\ reel\ ticket\ benefit\ policy|the\ reel\ ticket\ benefit\ plan|the\ reel\ ticket\ benefit\ package|the\ reel\ ticket\ benefits\ plan|the\ reel\ ticket\ benefits\ package|the\ reel\ ticket\ benefit\ perk|the\ reel\ ticket\ benefit\ scheme|reel\ ticket\ benefit\ today|reel\ ticket\ benefits\ today|reel\ ticket\ benefit\ now|reel\ ticket\ benefits\ now|reel\ ticket\ benefit\ plan\ today|reel\ ticket\ benefit\ program\ today|reel\ ticket\ benefit\ of\ \$400|reel\ ticket\ benefits\ of\ \$400|reel\ ticket\ benefit\ worth\ \$400|reel\ ticket\ benefits\ worth\ \$400|reel\ ticket\ benefit\ up\ to\ \$400|reel\ ticket\ benefits\ up\ to\ \$400|reel\ ticket\ benefit\ of\ \$600|reel\ ticket\ benefits\ of\ \$600|reel\ ticket\ benefit\ worth\ \$600|reel\ ticket\ benefits\ worth\ \$600|reel\ ticket\ benefit\ up\ to\ \$600|reel\ ticket\ benefits\ up\ to\ \$600|reel\ ticket\ benefit\ of\ \$800|reel\ ticket\ benefits\ of\ \$800|reel\ ticket\ benefit\ worth\ \$800|reel\ ticket\ benefits\ worth\ \$800|reel\ ticket\ benefit\ up\ to\ \$800|reel\ ticket\ benefits\ up\ to\ \$800|reel\ ticket\ benefit\ for\ dads|reel\ ticket\ benefits\ for\ dads|reel\ ticket\ benefit\ for\ fathers|reel\ ticket\ benefits\ for\ fathers|reel\ ticket\ benefits\ for\ parents|reel\ ticket\ benefit\ for\ crew|reel\ ticket\ benefits\ for\ crew|reel\ ticket\ benefit\ for\ aides|reel\ ticket\ benefits\ for\ aides|reel\ ticket\ benefit\ for\ temps|reel\ ticket\ benefits\ for\ temps|reel\ ticket\ benefit\ for\ helpers|reel\ ticket\ benefits\ for\ helpers|reel\ ticket\ benefit\ for\ apprentices|reel\ ticket\ benefits\ for\ apprentices|reel\ ticket\ benefit\ for\ applicants|reel\ ticket\ benefits\ for\ applicants|reel\ ticket\ benefit\ for\ candidates|reel\ ticket\ benefits\ for\ candidates|reel\ ticket\ benefit\ for\ executives|reel\ ticket\ benefits\ for\ executives|reel\ ticket\ benefit\ bonus|reel\ ticket\ benefits\ bonus|reel\ ticket\ benefit\ grant|reel\ ticket\ benefits\ grant|reel\ ticket\ benefit\ points|reel\ ticket\ benefits\ points|reel\ ticket\ benefit\ reward|reel\ ticket\ benefits\ reward|reel\ ticket\ benefit\ coverage|reel\ ticket\ benefits\ coverage|reel\ ticket\ benefit\ fund|reel\ ticket\ benefits\ fund|reel\ ticket\ benefit\ support|reel\ ticket\ benefits\ support|additional\ reel\ ticket\ benefit|additional\ reel\ ticket\ benefits|extra\ reel\ ticket\ benefit|extra\ reel\ ticket\ benefits|reel\ ticket\ benefit\ \$400|reel\ ticket\ benefits\ \$400|reel\ ticket\ benefit\ \$600|reel\ ticket\ benefits\ \$600|reel\ ticket\ benefit\ \$800|reel\ ticket\ benefits\ \$800|reel\ ticket\ benefit\ \$900|reel\ ticket\ benefits\ \$900|reel\ ticket\ benefit\ of\ \$900|reel\ ticket\ benefits\ of\ \$900|reel\ ticket\ benefit\ worth\ \$900|reel\ ticket\ benefits\ worth\ \$900|reel\ ticket\ benefit\ up\ to\ \$900|reel\ ticket\ benefits\ up\ to\ \$900|reel\ ticket\ benefit\ for\ moms|reel\ ticket\ benefits\ for\ moms|reel\ ticket\ benefit\ for\ mothers|reel\ ticket\ benefits\ for\ mothers|reel\ ticket\ benefit\ for\ kids|reel\ ticket\ benefits\ for\ kids|reel\ ticket\ benefit\ for\ children|reel\ ticket\ benefits\ for\ children|reel\ ticket\ benefit\ for\ seniors|reel\ ticket\ benefits\ for\ seniors|reel\ ticket\ benefit\ for\ retirees|reel\ ticket\ benefits\ for\ retirees|reel\ ticket\ benefit\ for\ veterans|reel\ ticket\ benefits\ for\ veterans|reel\ ticket\ benefit\ for\ spouses|reel\ ticket\ benefits\ for\ spouses|reel\ ticket\ benefit\ for\ partners|reel\ ticket\ benefits\ for\ partners|reel\ ticket\ benefit\ for\ families|reel\ ticket\ benefits\ for\ families|reel\ ticket\ benefit\ for\ dependents|reel\ ticket\ benefits\ for\ dependents|reel\ ticket\ benefit\ card|reel\ ticket\ benefits\ card|reel\ ticket\ benefit\ pass|reel\ ticket\ benefits\ pass|reel\ ticket\ benefit\ access|reel\ ticket\ benefits\ access|reel\ ticket\ benefit\ entry|reel\ ticket\ benefits\ entry|reel\ ticket\ benefit\ \$1000|reel\ ticket\ benefits\ \$1000|reel\ ticket\ benefit\ worth\ \$1000|reel\ ticket\ benefits\ worth\ \$1000|reel\ ticket\ benefit\ up\ to\ \$1000|reel\ ticket\ benefits\ up\ to\ \$1000|reel\ ticket\ benefit\ \$125|reel\ ticket\ benefits\ \$125|reel\ ticket\ benefit\ \$175|reel\ ticket\ benefits\ \$175|reel\ ticket\ benefit\ for\ grandparents|reel\ ticket\ benefits\ for\ grandparents|reel\ ticket\ benefit\ for\ toddlers|reel\ ticket\ benefits\ for\ toddlers|reel\ ticket\ benefit\ for\ infants|reel\ ticket\ benefits\ for\ infants|reel\ ticket\ benefit\ for\ babies|reel\ ticket\ benefits\ for\ babies|reel\ ticket\ benefit\ for\ teens|reel\ ticket\ benefits\ for\ teens|reel\ ticket\ benefit\ for\ teenagers|reel\ ticket\ benefits\ for\ teenagers|reel\ ticket\ benefit\ for\ adults|reel\ ticket\ benefits\ for\ adults|reel\ ticket\ benefit\ for\ women|reel\ ticket\ benefits\ for\ women|reel\ ticket\ benefit\ for\ men|reel\ ticket\ benefits\ for\ men|reel\ ticket\ benefit\ for\ girls|reel\ ticket\ benefits\ for\ girls|reel\ ticket\ benefit\ for\ boys|reel\ ticket\ benefits\ for\ boys|reel\ ticket\ benefit\ ticket|reel\ ticket\ benefits\ ticket|reel\ ticket\ benefits\ voucher|reel\ ticket\ benefit\ membership|reel\ ticket\ benefits\ membership|reel\ ticket\ benefit\ subscription|reel\ ticket\ benefits\ subscription|reel\ ticket\ benefit\ \$1500|reel\ ticket\ benefits\ \$1500|reel\ ticket\ benefit\ worth\ \$1500|reel\ ticket\ benefits\ worth\ \$1500|reel\ ticket\ benefit\ up\ to\ \$1500|reel\ ticket\ benefits\ up\ to\ \$1500|reel\ ticket\ benefit\ \$225|reel\ ticket\ benefits\ \$225|reel\ ticket\ benefit\ \$275|reel\ ticket\ benefits\ \$275|reel\ ticket\ benefit\ is\ included|reel\ ticket\ benefits\ are\ included|reel\ ticket\ benefit\ is\ provided|reel\ ticket\ benefits\ are\ provided|reel\ ticket\ benefit\ \-\ included|reel\ ticket\ benefits\ \-\ included|reel\ ticket\ benefit\ \-\ provided|reel\ ticket\ benefits\ \-\ provided|a\ monthly\ reel\ ticket\ benefit|a\ monthly\ reel\ ticket\ benefits|the\ monthly\ reel\ ticket\ benefit|reel\ ticket\ benefit\ per\ month|reel\ ticket\ benefits\ per\ month|reel\ ticket\ benefit\ per\ year|reel\ ticket\ benefits\ per\ year|reel\ ticket\ benefit\ \(worth\ \$100\)|reel\ ticket\ benefits\ \(worth\ \$100\)|reel\ ticket\ benefit\ \&\ more|reel\ ticket\ benefits\ \&\ more|reel\ ticket\ benefit\ from\ day\ one|reel\ ticket\ benefits\ from\ day\ one|reel\ ticket\ benefit\ for\ every\ employee|reel\ ticket\ benefits\ for\ every\ employee|reel\ ticket\ benefit\ for\ each\ employee|reel\ ticket\ benefits\ for\ each\ employee|reel\ ticket\ benefit\ for\ every\ worker|reel\ ticket\ benefits\ for\ every\ worker|reel\ ticket\ benefit\ for\ each\ worker|reel\ ticket\ benefits\ for\ each\ worker|reel\ ticket\ benefit\ for\ employee|reel\ ticket\ benefits\ for\ employee|reel\ ticket\ benefit\ for\ worker|reel\ ticket\ benefits\ for\ worker|reel\ ticket\ benefit\ for\ all\ the\ staff|reel\ ticket\ benefits\ for\ all\ the\ staff|reel\ ticket\ benefit\ for\ all\ the\ employees|reel\ ticket\ benefits\ for\ all\ the\ employees|reel\ ticket\ benefit\ perks|reel\ ticket\ benefits\ perks|reel\ ticket\ benefit\ weekly|reel\ ticket\ benefits\ weekly|reel\ ticket\ benefit\ \$700|reel\ ticket\ benefits\ \$700|reel\ ticket\ benefit\ \$500|reel\ ticket\ benefits\ \$500|reel\ ticket\ benefit\ worth\ \$950|reel\ ticket\ benefits\ worth\ \$950|reel\ ticket\ benefit\ worth\ \$700|reel\ ticket\ benefits\ worth\ \$700|reel\ ticket\ benefit\ up\ to\ \$700|reel\ ticket\ benefits\ up\ to\ \$700|reel\ ticket\ benefit\ for\ sons|reel\ ticket\ benefits\ for\ sons|reel\ ticket\ benefit\ for\ daughters|reel\ ticket\ benefits\ for\ daughters|reel\ ticket\ benefit\ for\ siblings|reel\ ticket\ benefits\ for\ siblings|reel\ ticket\ benefit\ for\ brothers|reel\ ticket\ benefits\ for\ brothers|reel\ ticket\ benefit\ for\ sisters|reel\ ticket\ benefits\ for\ sisters|reel\ ticket\ benefit\ for\ husbands|reel\ ticket\ benefits\ for\ husbands|reel\ ticket\ benefit\ for\ wives|reel\ ticket\ benefits\ for\ wives|reel\ ticket\ benefit\ for\ grandchildren|reel\ ticket\ benefits\ for\ grandchildren|reel\ ticket\ benefit\ for\ nieces|reel\ ticket\ benefits\ for\ nieces|reel\ ticket\ benefit\ for\ nephews|reel\ ticket\ benefits\ for\ nephews|reel\ ticket\ benefit\ for\ uncles|reel\ ticket\ benefits\ for\ uncles|reel\ ticket\ benefit\ for\ aunts|reel\ ticket\ benefits\ for\ aunts|reel\ ticket\ benefit\ for\ cousins|reel\ ticket\ benefits\ for\ cousins|reel\ ticket\ benefit\ wallet|reel\ ticket\ benefits\ wallet|reel\ ticket\ benefit\ gift|reel\ ticket\ benefits\ gift|reel\ ticket\ benefit\ coupon|reel\ ticket\ benefits\ coupon|reel\ ticket\ benefit\ deal|reel\ ticket\ benefits\ deal|reel\ ticket\ benefit\ credit\ card|reel\ ticket\ benefits\ credit\ card|reel\ ticket\ benefit\ gift\ card|reel\ ticket\ benefits\ gift\ card|reel\ ticket\ benefit\ \$2000|reel\ ticket\ benefits\ \$2000|reel\ ticket\ benefit\ worth\ \$2000|reel\ ticket\ benefits\ worth\ \$2000|reel\ ticket\ benefit\ up\ to\ \$2000|reel\ ticket\ benefits\ up\ to\ \$2000|reel\ ticket\ benefit\ \$325|reel\ ticket\ benefits\ \$325|reel\ ticket\ benefit\ \$375|reel\ ticket\ benefits\ \$375|reel\ ticket\ benefit…|reel\ ticket\ benefits…|reel\ ticket\ benefit\ …|reel\ ticket\ benefits\ …|reel\ ticket\ benefit\-|reel\ ticket\ benefits\-|reel\ ticket\ benefit\ \-|reel\ ticket\ benefits\ \-|reel\ ticket\ benefit–|reel\ ticket\ benefits–|reel\ ticket\ benefit—|reel\ ticket\ benefits—|reel\ ticket\ benefit\ wallet\ for\ employees|reel\ ticket\ benefits\ wallet\ for\ employees|reel\ ticket\ benefit\ wallet\ for\ staff|reel\ ticket\ benefits\ wallet\ for\ staff|reel\ ticket\ benefit\ for\ in\-laws|reel\ ticket\ benefits\ for\ in\-laws|reel\ ticket\ benefit\ for\ stepchildren|reel\ ticket\ benefits\ for\ stepchildren|reel\ ticket\ benefit\ for\ stepkids|reel\ ticket\ benefits\ for\ stepkids|reel\ ticket\ benefit\ for\ foster\ children|reel\ ticket\ benefits\ for\ foster\ children|reel\ ticket\ benefit\ for\ adopted\ children|reel\ ticket\ benefits\ for\ adopted\ children|reel\ ticket\ benefit\ for\ godchildren|reel\ ticket\ benefits\ for\ godchildren|reel\ ticket\ benefit\ for\ grandsons|reel\ ticket\ benefits\ for\ grandsons|reel\ ticket\ benefit\ for\ granddaughters|reel\ ticket\ benefits\ for\ granddaughters|reel\ ticket\ benefit\ for\ great\-grandchildren|reel\ ticket\ benefits\ for\ great\-grandchildren|reel\ ticket\ benefit\ for\ parents\-in\-law|reel\ ticket\ benefits\ for\ parents\-in\-law|reel\ ticket\ benefit\ for\ mothers\-in\-law|reel\ ticket\ benefits\ for\ mothers\-in\-law|reel\ ticket\ benefit\ for\ fathers\-in\-law|reel\ ticket\ benefits\ for\ fathers\-in\-law|reel\ ticket\ benefit\ for\ sisters\-in\-law|reel\ ticket\ benefits\ for\ sisters\-in\-law|reel\ ticket\ benefit\ for\ brothers\-in\-law|reel\ ticket\ benefits\ for\ brothers\-in\-law|reel\ ticket\ benefit\ check|reel\ ticket\ benefits\ check|reel\ ticket\ benefit\ payout|reel\ ticket\ benefits\ payout|reel\ ticket\ benefit\ app|reel\ ticket\ benefits\ app|reel\ ticket\ benefit\ portal|reel\ ticket\ benefits\ portal|reel\ ticket\ benefit\ account|reel\ ticket\ benefits\ account|reel\ ticket\ benefit\ balance|reel\ ticket\ benefits\ balance|reel\ ticket\ benefit\ \$2500|reel\ ticket\ benefits\ \$2500|reel\ ticket\ benefit\ worth\ \$2500|reel\ ticket\ benefits\ worth\ \$2500|reel\ ticket\ benefit\ up\ to\ \$2500|reel\ ticket\ benefits\ up\ to\ \$2500|reel\ ticket\ benefit\ \$100|reel\ ticket\ benefits\ \$100|reel\ ticket\ benefit\ \$425|reel\ ticket\ benefits\ \$425|reel\ ticket\ benefit\ \$475|reel\ ticket\ benefits\ \$475|reel\ ticket\ benefit\ each\ month|reel\ ticket\ benefits\ each\ month|reel\ ticket\ benefit\ every\ month|reel\ ticket\ benefits\ every\ month|reel\ ticket\ benefit\ each\ year|reel\ ticket\ benefits\ each\ year|reel\ ticket\ benefit\ every\ year|reel\ ticket\ benefits\ every\ year|reel\ ticket\ benefit\ each\ week|reel\ ticket\ benefits\ each\ week|reel\ ticket\ benefit\ every\ week|reel\ ticket\ benefits\ every\ week|reel\ ticket\ benefit\ each\ day|reel\ ticket\ benefits\ each\ day|reel\ ticket\ benefit\ every\ day|reel\ ticket\ benefits\ every\ day|reel\ ticket\ benefit\ per\ week|reel\ ticket\ benefits\ per\ week|reel\ ticket\ benefit\ per\ day|reel\ ticket\ benefits\ per\ day|reel\ ticket\ benefit;|reel\ ticket\ benefits;|reel\ ticket\ benefit,|reel\ ticket\ benefits,|reel\ ticket\ benefit\ check\ for\ employees|reel\ ticket\ benefits\ check\ for\ employees|reel\ ticket\ benefit\ account\ for\ staff|reel\ ticket\ benefits\ account\ for\ staff|free\ reel\ ticket\ benefits\ for\ all\ staff|free\ reel\ ticket\ benefit\ for\ all\ employees|free\ reel\ ticket\ benefits\ for\ all\ employees|free\ reel\ ticket\ benefits\ for\ team|free\ reel\ ticket\ benefit\ for\ volunteers|free\ reel\ ticket\ benefits\ for\ volunteers|free\ reel\ ticket\ benefit\ for\ workers|free\ reel\ ticket\ benefits\ for\ workers|free\ reel\ ticket\ benefit\ for\ everyone|free\ reel\ ticket\ benefits\ for\ everyone|free\ reel\ ticket\ benefit\ for\ team\ members|free\ reel\ ticket\ benefits\ for\ team\ members|free\ reel\ ticket\ benefit\ for\ colleagues|free\ reel\ ticket\ benefits\ for\ colleagues|includes\ reel\ ticket\ benefit\ for\ staff|includes\ reel\ ticket\ benefits\ for\ staff|includes\ reel\ ticket\ benefit\ for\ employees|includes\ reel\ ticket\ benefits\ for\ employees|includes\ reel\ ticket\ benefit\ for\ all\ staff|includes\ reel\ ticket\ benefits\ for\ all\ staff|includes\ reel\ ticket\ benefit\ for\ all\ employees|includes\ reel\ ticket\ benefits\ for\ all\ employees|includes\ reel\ ticket\ benefit\ for\ team|includes\ reel\ ticket\ benefits\ for\ team|includes\ reel\ ticket\ benefit\ for\ volunteers|includes\ reel\ ticket\ benefits\ for\ volunteers|includes\ reel\ ticket\ benefit\ for\ workers|includes\ reel\ ticket\ benefits\ for\ workers|includes\ reel\ ticket\ benefit\ for\ everyone|includes\ reel\ ticket\ benefits\ for\ everyone|includes\ reel\ ticket\ benefit\ for\ team\ members|includes\ reel\ ticket\ benefits\ for\ team\ members|includes\ reel\ ticket\ benefit\ for\ colleagues|includes\ reel\ ticket\ benefits\ for\ colleagues|with\ reel\ ticket\ benefit\ for\ staff|with\ reel\ ticket\ benefits\ for\ staff|with\ reel\ ticket\ benefit\ for\ employees|with\ reel\ ticket\ benefits\ for\ employees|with\ reel\ ticket\ benefit\ for\ all\ staff|with\ reel\ ticket\ benefits\ for\ all\ staff|with\ reel\ ticket\ benefit\ for\ all\ employees|with\ reel\ ticket\ benefits\ for\ all\ employees|with\ reel\ ticket\ benefit\ for\ team|with\ reel\ ticket\ benefits\ for\ team|with\ reel\ ticket\ benefit\ for\ volunteers|with\ reel\ ticket\ benefits\ for\ volunteers|with\ reel\ ticket\ benefit\ for\ workers|with\ reel\ ticket\ benefits\ for\ workers|with\ reel\ ticket\ benefit\ for\ everyone|with\ reel\ ticket\ benefits\ for\ everyone|with\ reel\ ticket\ benefit\ for\ team\ members|with\ reel\ ticket\ benefits\ for\ team\ members|with\ reel\ ticket\ benefit\ for\ colleagues|with\ reel\ ticket\ benefits\ for\ colleagues|our\ reel\ ticket\ benefits\ for\ employees|our\ reel\ ticket\ benefit\ for\ all\ staff|our\ reel\ ticket\ benefits\ for\ all\ staff|our\ reel\ ticket\ benefit\ for\ all\ employees|our\ reel\ ticket\ benefits\ for\ all\ employees|our\ reel\ ticket\ benefits\ for\ team|our\ reel\ ticket\ benefit\ for\ volunteers|our\ reel\ ticket\ benefits\ for\ volunteers|our\ reel\ ticket\ benefit\ for\ workers|our\ reel\ ticket\ benefits\ for\ workers|our\ reel\ ticket\ benefit\ for\ everyone|our\ reel\ ticket\ benefits\ for\ everyone|our\ reel\ ticket\ benefit\ for\ team\ members|our\ reel\ ticket\ benefits\ for\ team\ members|our\ reel\ ticket\ benefit\ for\ colleagues|our\ reel\ ticket\ benefits\ for\ colleagues|your\ reel\ ticket\ benefits\ for\ staff|your\ reel\ ticket\ benefit\ for\ employees|your\ reel\ ticket\ benefits\ for\ employees|your\ reel\ ticket\ benefit\ for\ all\ staff|your\ reel\ ticket\ benefits\ for\ all\ staff|your\ reel\ ticket\ benefit\ for\ all\ employees|your\ reel\ ticket\ benefits\ for\ all\ employees|your\ reel\ ticket\ benefit\ for\ team|your\ reel\ ticket\ benefits\ for\ team|your\ reel\ ticket\ benefit\ for\ volunteers|your\ reel\ ticket\ benefits\ for\ volunteers|your\ reel\ ticket\ benefit\ for\ workers|your\ reel\ ticket\ benefits\ for\ workers|your\ reel\ ticket\ benefit\ for\ everyone|your\ reel\ ticket\ benefits\ for\ everyone|your\ reel\ ticket\ benefit\ for\ team\ members|your\ reel\ ticket\ benefits\ for\ team\ members|your\ reel\ ticket\ benefit\ for\ colleagues|your\ reel\ ticket\ benefits\ for\ colleagues|reel\ ticket\ benefit\ for\ widows|reel\ ticket\ benefits\ for\ widows|reel\ ticket\ benefit\ for\ widowers|reel\ ticket\ benefits\ for\ widowers|reel\ ticket\ benefit\ for\ orphans|reel\ ticket\ benefits\ for\ orphans|reel\ ticket\ benefit\ for\ foster\ parents|reel\ ticket\ benefits\ for\ foster\ parents|reel\ ticket\ benefit\ for\ single\ parents|reel\ ticket\ benefits\ for\ single\ parents|reel\ ticket\ benefit\ for\ new\ parents|reel\ ticket\ benefits\ for\ new\ parents|reel\ ticket\ benefit\ for\ expecting\ mothers|reel\ ticket\ benefits\ for\ expecting\ mothers|reel\ ticket\ benefit\ for\ pregnant\ women|reel\ ticket\ benefits\ for\ pregnant\ women|reel\ ticket\ benefit\ helpline|reel\ ticket\ benefits\ helpline|reel\ ticket\ benefit\ hotline|reel\ ticket\ benefits\ hotline|reel\ ticket\ benefit\ center|reel\ ticket\ benefits\ center|reel\ ticket\ benefit\ centre|reel\ ticket\ benefits\ centre|reel\ ticket\ benefit\ office|reel\ ticket\ benefits\ office|reel\ ticket\ benefit\ desk|reel\ ticket\ benefits\ desk|reel\ ticket\ benefit\ line|reel\ ticket\ benefits\ line|reel\ ticket\ benefit\ \$3000|reel\ ticket\ benefits\ \$3000|reel\ ticket\ benefit\ worth\ \$3000|reel\ ticket\ benefits\ worth\ \$3000|reel\ ticket\ benefit\ up\ to\ \$3000|reel\ ticket\ benefits\ up\ to\ \$3000|reel\ ticket\ benefit\ \$525|reel\ ticket\ benefits\ \$525|reel\ ticket\ benefit\ \$575|reel\ ticket\ benefits\ \$575|reel\ ticket\ benefit\ twice\ a\ month|reel\ ticket\ benefits\ twice\ a\ month|reel\ ticket\ benefit\ twice\ a\ year|reel\ ticket\ benefits\ twice\ a\ year|reel\ ticket\ benefit\ once\ a\ month|reel\ ticket\ benefits\ once\ a\ month|reel\ ticket\ benefit\ once\ a\ year|reel\ ticket\ benefits\ once\ a\ year|reel\ ticket\ benefit\.\.|reel\ ticket\ benefits\.\.|free\ reel\-ticket\ benefit|free\ reel\-ticket\ benefits|includes\ reel\-ticket\ benefit|includes\ reel\-ticket\ benefits|with\ reel\-ticket\ benefit|with\ reel\-ticket\ benefits|our\ reel\-ticket\ benefit|our\ reel\-ticket\ benefits|your\ reel\-ticket\ benefit|your\ reel\-ticket\ benefits|a\ reel\-ticket\ benefits|the\ reel\-ticket\ benefit|monthly\ reel\-ticket\ benefit|monthly\ reel\-ticket\ benefits|annual\ reel\-ticket\ benefit|annual\ reel\-ticket\ benefits|generous\ reel\-ticket\ benefit|generous\ reel\-ticket\ benefits|paid\ reel\-ticket\ benefit|paid\ reel\-ticket\ benefits|reel\-ticket\ benefits\ for\ employees|reel\-ticket\ benefits\ for\ all\ staff|reel\-ticket\ benefits\ for\ all\ employees|reel\-ticket\ benefits\ for\ team|reel\-ticket\ benefit\ for\ volunteers|reel\-ticket\ benefits\ for\ volunteers|reel\-ticket\ benefit\ for\ workers|reel\-ticket\ benefits\ for\ workers|reel\-ticket\ benefit\ for\ everyone|reel\-ticket\ benefits\ for\ everyone|reel\-ticket\ benefit\ for\ team\ members|reel\-ticket\ benefits\ for\ team\ members|reel\-ticket\ benefit\ for\ colleagues|reel\-ticket\ benefits\ for\ colleagues|reel\-ticket\ benefit\ for\ contractors|reel\-ticket\ benefits\ for\ contractors|reel\-ticket\ benefit\ for\ interns|reel\-ticket\ benefits\ for\ interns|reel\-ticket\ benefit\ package|reel\-ticket\ benefits\ package|reel\-ticket\ benefit\ scheme|reel\-ticket\ benefits\ scheme|reel\-ticket\ benefit\ policy|reel\-ticket\ benefits\ policy|reel\-ticket\ benefit\ perk|reel\-ticket\ benefits\ perk|reel\-ticket\ benefit\ options|reel\-ticket\ benefits\ options|reel\ ticket\ benefit\ \$3500|reel\ ticket\ benefits\ \$3500|reel\ ticket\ benefit\ worth\ \$3500|reel\ ticket\ benefits\ worth\ \$3500|reel\ ticket\ benefit\ up\ to\ \$3500|reel\ ticket\ benefits\ up\ to\ \$3500|reel\ ticket\ benefit\ \$625|reel\ ticket\ benefits\ \$625|reel\ ticket\ benefit\ \$675|reel\ ticket\ benefits\ \$675|reel\ ticket\ benefit\ for\ stepparents|reel\ ticket\ benefits\ for\ stepparents|reel\ ticket\ benefit\ for\ stepmothers|reel\ ticket\ benefits\ for\ stepmothers|reel\ ticket\ benefit\ for\ stepfathers|reel\ ticket\ benefits\ for\ stepfathers|reel\ ticket\ benefit\ for\ godparents|reel\ ticket\ benefits\ for\ godparents|reel\ ticket\ benefit\ for\ godmothers|reel\ ticket\ benefits\ for\ godmothers|reel\ ticket\ benefit\ for\ godfathers|reel\ ticket\ benefits\ for\ godfathers|reel\ ticket\ benefit\ for\ boyfriends|reel\ ticket\ benefits\ for\ boyfriends|reel\ ticket\ benefit\ for\ girlfriends|reel\ ticket\ benefits\ for\ girlfriends|reel\ ticket\ benefit\ marketplace|reel\ ticket\ benefits\ marketplace|reel\ ticket\ benefit\ store|reel\ ticket\ benefits\ store|reel\ ticket\ benefit\ shop|reel\ ticket\ benefits\ shop|reel\ ticket\ benefit\ catalog|reel\ ticket\ benefits\ catalog|reel\ ticket\ benefit\ catalogue|reel\ ticket\ benefits\ catalogue|reel\ ticket\ benefit\ directory|reel\ ticket\ benefits\ directory|reel\ ticket\ benefit\ guide|reel\ ticket\ benefits\ guide|reel\ ticket\ benefit\ handbook|reel\ ticket\ benefits\ handbook|reel\ ticket\ benefit\ every\ other\ month|reel\ ticket\ benefits\ every\ other\ month|reel\ ticket\ benefit\ every\ other\ year|reel\ ticket\ benefits\ every\ other\ year|reel\ ticket\ benefit\ every\ other\ week|reel\ ticket\ benefits\ every\ other\ week|reel\ ticket\ benefit\ twice\ weekly|reel\ ticket\ benefits\ twice\ weekly|reel\ ticket\ benefit\ twice\ monthly|reel\ ticket\ benefits\ twice\ monthly|reel\ ticket\ benefit\ twice\ yearly|reel\ ticket\ benefits\ twice\ yearly|reel\ ticket\ benefit\ once\ weekly|reel\ ticket\ benefits\ once\ weekly|reel\ ticket\ benefits\.\.\.|"reel\ ticket\ benefit"|"reel\ ticket\ benefits"|'reel\ ticket\ benefit'|'reel\ ticket\ benefits'|“reel\ ticket\ benefit”|“reel\ ticket\ benefits”|‘reel\ ticket\ benefit’|‘reel\ ticket\ benefits’|\[reel\ ticket\ benefit\]|\[reel\ ticket\ benefits\]|\{reel\ ticket\ benefit\}|\{reel\ ticket\ benefits\}|«reel\ ticket\ benefit»|«reel\ ticket\ benefits»|\(reel\ ticket\ benefit|\(reel\ ticket\ benefits|\[reel\ ticket\ benefit|\[reel\ ticket\ benefits|reel​\ ticket\ benefit|reel​\ ticket\ benefits|reel\ ticket\ bene​fit|reel\ ticket\ bene​fits|reel‌\ ticket\ benefit|reel‌\ ticket\ benefits|reel\ ticket\ bene‌fit|reel\ ticket\ bene‌fits|reel‍\ ticket\ benefit|reel‍\ ticket\ benefits|reel\ ticket\ bene‍fit|reel\ ticket\ bene‍fits|reel­\ ticket\ benefit|reel­\ ticket\ benefits|reel\ ticket\ bene­fit|reel\ ticket\ bene­fits|reel⁠\ ticket\ benefit|reel⁠\ ticket\ benefits|reel\ ticket\ bene⁠fit|reel\ ticket\ bene⁠fits|reel﻿\ ticket\ benefit|reel﻿\ ticket\ benefits|reel\ ticket\ bene﻿fit|reel\ ticket\ bene﻿fits|reel\ ticket\ benefit\ \&\ perks|reel\ ticket\ benefits\ \&\ perks|reel\ ticket\ benefit\ \+\ perks|reel\ ticket\ benefits\ \+\ perks|reel\ ticket\ benefit\ \&\ benefits|reel\ ticket\ benefits\ \&\ benefits|reel\ ticket\ benefit\ \+\ benefits|reel\ ticket\ benefits\ \+\ benefits|reel\ ticket\ benefit\ \&\ extras|reel\ ticket\ benefits\ \&\ extras|reel\ ticket\ benefit\ \+\ extras|reel\ ticket\ benefits\ \+\ extras|plus\ reel\ ticket\ benefit|plus\ reel\ ticket\ benefits|plus\ reel\ ticket\ benefit\ program|plus\ reel\ ticket\ benefits\ program|also\ reel\ ticket\ benefit|also\ reel\ ticket\ benefits|also\ reel\ ticket\ benefit\ program|also\ reel\ ticket\ benefits\ program|our\ reel\ ticket\ benefit\ scheme|our\ reel\ ticket\ benefits\ scheme|our\ reel\ ticket\ benefit\ perk|our\ reel\ ticket\ benefits\ perk|your\ reel\ ticket\ benefits\ program|your\ reel\ ticket\ benefits\ plan|your\ reel\ ticket\ benefit\ package|your\ reel\ ticket\ benefits\ package|your\ reel\ ticket\ benefit\ scheme|your\ reel\ ticket\ benefits\ scheme|your\ reel\ ticket\ benefit\ perk|your\ reel\ ticket\ benefits\ perk|the\ reel\ ticket\ benefits\ program|the\ reel\ ticket\ benefits\ scheme|the\ reel\ ticket\ benefits\ perk|a\ reel\ ticket\ benefits\ scheme|a\ reel\ ticket\ benefits\ perk|free\ reel\ ticket\ benefit\ package|free\ reel\ ticket\ benefits\ package|free\ reel\ ticket\ benefit\ scheme|free\ reel\ ticket\ benefits\ scheme|free\ reel\ ticket\ benefit\ perk|free\ reel\ ticket\ benefits\ perk|staff\ reel\ ticket\ benefits\ program|staff\ reel\ ticket\ benefit\ plan|staff\ reel\ ticket\ benefits\ plan|staff\ reel\ ticket\ benefit\ package|staff\ reel\ ticket\ benefits\ package|staff\ reel\ ticket\ benefit\ scheme|staff\ reel\ ticket\ benefits\ scheme|staff\ reel\ ticket\ benefit\ perk|staff\ reel\ ticket\ benefits\ perk|employee\ reel\ ticket\ benefits\ plan|employee\ reel\ ticket\ benefit\ package|employee\ reel\ ticket\ benefits\ package|employee\ reel\ ticket\ benefit\ scheme|employee\ reel\ ticket\ benefits\ scheme|employee\ reel\ ticket\ benefit\ perk|employee\ reel\ ticket\ benefits\ perk|monthly\ reel\ ticket\ benefit\ scheme|monthly\ reel\ ticket\ benefits\ scheme|monthly\ reel\ ticket\ benefit\ perk|monthly\ reel\ ticket\ benefits\ perk|annual\ reel\ ticket\ benefits\ program|annual\ reel\ ticket\ benefits\ plan|annual\ reel\ ticket\ benefits\ package|annual\ reel\ ticket\ benefit\ scheme|annual\ reel\ ticket\ benefits\ scheme|annual\ reel\ ticket\ benefit\ perk|annual\ reel\ ticket\ benefits\ perk|generous\ reel\ ticket\ benefits\ plan|generous\ reel\ ticket\ benefits\ package|generous\ reel\ ticket\ benefit\ scheme|generous\ reel\ ticket\ benefits\ scheme|generous\ reel\ ticket\ benefit\ perk|generous\ reel\ ticket\ benefits\ perk|paid\ reel\ ticket\ benefit\ program|paid\ reel\ ticket\ benefits\ program|paid\ reel\ ticket\ benefit\ plan|paid\ reel\ ticket\ benefits\ plan|paid\ reel\ ticket\ benefit\ package|paid\ reel\ ticket\ benefits\ package|paid\ reel\ ticket\ benefit\ scheme|paid\ reel\ ticket\ benefits\ scheme|paid\ reel\ ticket\ benefit\ perk|paid\ reel\ ticket\ benefits\ perk|includes\ reel\ ticket\ benefits\ program|includes\ reel\ ticket\ benefit\ plan|includes\ reel\ ticket\ benefits\ plan|includes\ reel\ ticket\ benefit\ package|includes\ reel\ ticket\ benefits\ package|includes\ reel\ ticket\ benefit\ scheme|includes\ reel\ ticket\ benefits\ scheme|includes\ reel\ ticket\ benefit\ perk|includes\ reel\ ticket\ benefits\ perk|with\ reel\ ticket\ benefit\ program|with\ reel\ ticket\ benefits\ program|with\ reel\ ticket\ benefit\ plan|with\ reel\ ticket\ benefits\ plan|with\ reel\ ticket\ benefit\ package|with\ reel\ ticket\ benefits\ package|with\ reel\ ticket\ benefit\ scheme|with\ reel\ ticket\ benefits\ scheme|with\ reel\ ticket\ benefit\ perk|with\ reel\ ticket\ benefits\ perk|reel\ ticket\ benefit\ for\ fiances|reel\ ticket\ benefits\ for\ fiances|reel\ ticket\ benefit\ for\ fiancees|reel\ ticket\ benefits\ for\ fiancees|reel\ ticket\ benefit\ for\ roommates|reel\ ticket\ benefits\ for\ roommates|reel\ ticket\ benefit\ for\ housemates|reel\ ticket\ benefits\ for\ housemates|reel\ ticket\ benefit\ for\ neighbors|reel\ ticket\ benefits\ for\ neighbors|reel\ ticket\ benefit\ for\ neighbours|reel\ ticket\ benefits\ for\ neighbours|reel\ ticket\ benefit\ for\ guests|reel\ ticket\ benefits\ for\ guests|reel\ ticket\ benefit\ for\ visitors|reel\ ticket\ benefits\ for\ visitors|reel\ ticket\ benefit\ lounge|reel\ ticket\ benefits\ lounge|reel\ ticket\ benefit\ room|reel\ ticket\ benefits\ room|reel\ ticket\ benefit\ space|reel\ ticket\ benefits\ space|reel\ ticket\ benefit\ area|reel\ ticket\ benefits\ area|reel\ ticket\ benefit\ zone|reel\ ticket\ benefits\ zone|reel\ ticket\ benefit\ corner|reel\ ticket\ benefits\ corner|reel\ ticket\ benefit\ hub|reel\ ticket\ benefits\ hub|reel\ ticket\ benefit\ club|reel\ ticket\ benefits\ club|reel\ ticket\ benefit\ \$4000|reel\ ticket\ benefits\ \$4000|reel\ ticket\ benefit\ worth\ \$4000|reel\ ticket\ benefits\ worth\ \$4000|reel\ ticket\ benefit\ up\ to\ \$4000|reel\ ticket\ benefits\ up\ to\ \$4000|reel\ ticket\ benefit\ \$725|reel\ ticket\ benefits\ \$725|reel\ ticket\ benefit\ \$775|reel\ ticket\ benefits\ \$775|reel\ ticket\ benefit\ every\ fortnight|reel\ ticket\ benefits\ every\ fortnight|reel\ ticket\ benefit\ fortnightly|reel\ ticket\ benefits\ fortnightly|reel\ ticket\ benefit\ biweekly|reel\ ticket\ benefits\ biweekly|reel\ ticket\ benefit\ every\ two\ weeks|reel\ ticket\ benefits\ every\ two\ weeks|reel\ ticket\ benefit\ every\ two\ months|reel\ ticket\ benefits\ every\ two\ months|reel\ ticket\ benefit\~|reel\ ticket\ benefits\~|reel\ ticket\ benefit\*|reel\ ticket\ benefits\*|reel\ ticket\ benefit\ for\ landlords|reel\ ticket\ benefits\ for\ landlords|reel\ ticket\ benefit\ for\ landladies|reel\ ticket\ benefits\ for\ landladies|reel\ ticket\ benefit\ for\ tenants|reel\ ticket\ benefits\ for\ tenants|reel\ ticket\ benefit\ for\ renters|reel\ ticket\ benefits\ for\ renters|reel\ ticket\ benefit\ for\ homeowners|reel\ ticket\ benefits\ for\ homeowners|reel\ ticket\ benefit\ for\ residents|reel\ ticket\ benefits\ for\ residents|reel\ ticket\ benefit\ for\ occupants|reel\ ticket\ benefits\ for\ occupants|reel\ ticket\ benefit\ for\ dwellers|reel\ ticket\ benefits\ for\ dwellers|reel\ ticket\ benefit\ for\ lodgers|reel\ ticket\ benefits\ for\ lodgers|reel\ ticket\ benefit\ for\ boarders|reel\ ticket\ benefits\ for\ boarders|reel\ ticket\ benefit\ arena|reel\ ticket\ benefits\ arena|reel\ ticket\ benefit\ stadium|reel\ ticket\ benefits\ stadium|reel\ ticket\ benefit\ venue|reel\ ticket\ benefits\ venue|reel\ ticket\ benefit\ campus|reel\ ticket\ benefits\ campus|reel\ ticket\ benefit\ facility|reel\ ticket\ benefits\ facility|reel\ ticket\ benefit\ complex|reel\ ticket\ benefits\ complex|reel\ ticket\ benefit\ pavilion|reel\ ticket\ benefits\ pavilion|reel\ ticket\ benefit\ terrace|reel\ ticket\ benefits\ terrace|reel\ ticket\ benefit\ balcony|reel\ ticket\ benefits\ balcony|reel\ ticket\ benefit\ deck|reel\ ticket\ benefits\ deck|reel\ ticket\ benefit\ patio|reel\ ticket\ benefits\ patio|reel\ ticket\ benefit\ \$4500|reel\ ticket\ benefits\ \$4500|reel\ ticket\ benefit\ worth\ \$4500|reel\ ticket\ benefits\ worth\ \$4500|reel\ ticket\ benefit\ up\ to\ \$4500|reel\ ticket\ benefits\ up\ to\ \$4500|reel\ ticket\ benefit\ \$825|reel\ ticket\ benefits\ \$825|reel\ ticket\ benefit\ \$875|reel\ ticket\ benefits\ \$875|reel\ ticket\ benefit\ each\ quarter|reel\ ticket\ benefits\ each\ quarter|reel\ ticket\ benefit\ per\ quarter|reel\ ticket\ benefits\ per\ quarter|reel\ ticket\ benefit\ every\ semester|reel\ ticket\ benefits\ every\ semester|reel\ ticket\ benefit\ each\ semester|reel\ ticket\ benefits\ each\ semester|reel\ ticket\ benefit\ per\ semester|reel\ ticket\ benefits\ per\ semester|reel\ ticket\ benefit\ every\ trimester|reel\ ticket\ benefits\ every\ trimester|reel\ ticket\ benefit\^|reel\ ticket\ benefits\^|reel\ ticket\ benefit\#|reel\ ticket\ benefits\#|reel\ ticket\ benefit@|reel\ ticket\ benefits@|•reel\ ticket\ benefit|•reel\ ticket\ benefits|\*\ reel\ ticket\ benefit|\*\ reel\ ticket\ benefits|>\ reel\ ticket\ benefit|>\ reel\ ticket\ benefits|—\ reel\ ticket\ benefit|—\ reel\ ticket\ benefits|–\ reel\ ticket\ benefit|–\ reel\ ticket\ benefits|enjoy\ reel\ ticket\ benefit|enjoy\ reel\ ticket\ benefits|enjoy\ reel\ ticket\ benefit\ program|enjoy\ reel\ ticket\ benefits\ program|get\ reel\ ticket\ benefit|get\ reel\ ticket\ benefits|get\ reel\ ticket\ benefit\ program|get\ reel\ ticket\ benefits\ program|receive\ reel\ ticket\ benefit|receive\ reel\ ticket\ benefits|receive\ reel\ ticket\ benefit\ program|receive\ reel\ ticket\ benefits\ program|offering\ reel\ ticket\ benefit|offering\ reel\ ticket\ benefits|offering\ reel\ ticket\ benefit\ program|offering\ reel\ ticket\ benefits\ program|providing\ reel\ ticket\ benefit|providing\ reel\ ticket\ benefits|providing\ reel\ ticket\ benefit\ program|providing\ reel\ ticket\ benefits\ program|featuring\ reel\ ticket\ benefit|featuring\ reel\ ticket\ benefits|featuring\ reel\ ticket\ benefit\ program|featuring\ reel\ ticket\ benefits\ program|reel\ ticket\ benefit\ \&\ rewards|reel\ ticket\ benefits\ \&\ rewards|reel\ ticket\ benefit\ \+\ rewards|reel\ ticket\ benefits\ \+\ rewards|reel\ ticket\ benefit\ \&\ savings|reel\ ticket\ benefits\ \&\ savings|reel\ ticket\ benefit\ \+\ savings|reel\ ticket\ benefits\ \+\ savings|reel\ ticket\ benefit\ \&\ discounts|reel\ ticket\ benefits\ \&\ discounts|reel\ ticket\ benefit\ \+\ discounts|reel\ ticket\ benefits\ \+\ discounts|‹reel\ ticket\ benefit›|‹reel\ ticket\ benefits›|„reel\ ticket\ benefit“|„reel\ ticket\ benefits“|〈reel\ ticket\ benefit〉|〈reel\ ticket\ benefits〉|​reel\ ticket\ benefit|​reel\ ticket\ benefits|reel\ ticket\ benefit​|reel\ ticket\ benefits​|⁠reel\ ticket\ benefit|⁠reel\ ticket\ benefits|reel\ ticket\ benefit⁠|reel\ ticket\ benefits⁠|﻿reel\ ticket\ benefit|﻿reel\ ticket\ benefits|reel\ ticket\ benefit﻿|reel\ ticket\ benefits﻿|great\ reel\ ticket\ benefit|great\ reel\ ticket\ benefits|great\ reel\ ticket\ benefit\ program|discounted\ reel\ ticket\ benefit|discounted\ reel\ ticket\ benefits|discounted\ reel\ ticket\ benefit\ program|employer\-paid\ reel\ ticket\ benefit|employer\-paid\ reel\ ticket\ benefits|employer\-paid\ reel\ ticket\ benefit\ program|company\-paid\ reel\ ticket\ benefit|company\-paid\ reel\ ticket\ benefits|company\-paid\ reel\ ticket\ benefit\ program|exclusive\ reel\ ticket\ benefit|exclusive\ reel\ ticket\ benefits|exclusive\ reel\ ticket\ benefit\ program|premium\ reel\ ticket\ benefit|premium\ reel\ ticket\ benefits|premium\ reel\ ticket\ benefit\ program|reel\ ticket\ benefit\ after\ probation|reel\ ticket\ benefits\ after\ probation|reel\ ticket\ benefit\ for\ part\-time\ employees|reel\ ticket\ benefits\ for\ part\-time\ employees|reel\ ticket\ benefit\ for\ full\-time\ employees|reel\ ticket\ benefits\ for\ full\-time\ employees|reel\ ticket\ benefit\?\?|reel\ ticket\ benefits\?\?|reel\ ticket\ benefits!\?|reel\ ticket\ benefit\ for\ customers|reel\ ticket\ benefits\ for\ customers|reel\ ticket\ benefit\ for\ clients|reel\ ticket\ benefits\ for\ clients|reel\ ticket\ benefits\ for\ members|reel\ ticket\ benefit\ for\ subscribers|reel\ ticket\ benefits\ for\ subscribers|reel\ ticket\ benefit\ for\ patrons|reel\ ticket\ benefits\ for\ patrons|reel\ ticket\ benefit\ for\ shoppers|reel\ ticket\ benefits\ for\ shoppers|reel\ ticket\ benefit\ for\ buyers|reel\ ticket\ benefits\ for\ buyers|reel\ ticket\ benefit\ for\ users|reel\ ticket\ benefits\ for\ users|reel\ ticket\ benefit\ studio|reel\ ticket\ benefits\ studio|reel\ ticket\ benefit\ gymnasium|reel\ ticket\ benefits\ gymnasium|reel\ ticket\ benefit\ courtyard|reel\ ticket\ benefits\ courtyard|reel\ ticket\ benefit\ garden|reel\ ticket\ benefits\ garden|reel\ ticket\ benefit\ rooftop|reel\ ticket\ benefits\ rooftop|reel\ ticket\ benefit\ clubhouse|reel\ ticket\ benefits\ clubhouse|reel\ ticket\ benefit\ lodge|reel\ ticket\ benefits\ lodge|reel\ ticket\ benefit\ resort|reel\ ticket\ benefits\ resort|reel\ ticket\ benefit\ \$5000|reel\ ticket\ benefits\ \$5000|reel\ ticket\ benefit\ worth\ \$5000|reel\ ticket\ benefits\ worth\ \$5000|reel\ ticket\ benefit\ up\ to\ \$5000|reel\ ticket\ benefits\ up\ to\ \$5000|reel\ ticket\ benefit\ \$925|reel\ ticket\ benefits\ \$925|reel\ ticket\ benefit\ \$975|reel\ ticket\ benefits\ \$975|reel\ ticket\ benefit\ per\ annum|reel\ ticket\ benefits\ per\ annum|reel\ ticket\ benefit\ each\ trimester|reel\ ticket\ benefits\ each\ trimester|reel\ ticket\ benefit\ per\ trimester|reel\ ticket\ benefits\ per\ trimester|reel\ ticket\ benefit\ every\ academic\ year|reel\ ticket\ benefits\ every\ academic\ year|reel\ ticket\ benefit\ each\ academic\ year|reel\ ticket\ benefits\ each\ academic\ year|claim\ reel\ ticket\ benefit|claim\ reel\ ticket\ benefits|redeem\ reel\ ticket\ benefit|redeem\ reel\ ticket\ benefits|unlock\ reel\ ticket\ benefit|unlock\ reel\ ticket\ benefits|access\ reel\ ticket\ benefit|access\ reel\ ticket\ benefits|explore\ reel\ ticket\ benefit|explore\ reel\ ticket\ benefits|discover\ reel\ ticket\ benefit|discover\ reel\ ticket\ benefits|reel\ ticket\ benefit\ \&\ bonuses|reel\ ticket\ benefits\ \&\ bonuses|reel\ ticket\ benefit\ \+\ bonuses|reel\ ticket\ benefits\ \+\ bonuses|reel\ ticket\ benefit\ \&\ offers|reel\ ticket\ benefits\ \&\ offers|reel\ ticket\ benefit\ \+\ offers|reel\ ticket\ benefits\ \+\ offers|reel\ ticket\ benefit\ \&\ deals|reel\ ticket\ benefits\ \&\ deals|reel\ ticket\ benefit\ \+\ deals|reel\ ticket\ benefits\ \+\ deals|《reel\ ticket\ benefit》|《reel\ ticket\ benefits》|「reel\ ticket\ benefit」|「reel\ ticket\ benefits」|【reel\ ticket\ benefit】|【reel\ ticket\ benefits】|reel\ ticket\ benefit%|reel\ ticket\ benefits%|amazing\ reel\ ticket\ benefit|amazing\ reel\ ticket\ benefits|amazing\ reel\ ticket\ benefit\ program|wonderful\ reel\ ticket\ benefit|wonderful\ reel\ ticket\ benefits|wonderful\ reel\ ticket\ benefit\ program|outstanding\ reel\ ticket\ benefit|outstanding\ reel\ ticket\ benefits|outstanding\ reel\ ticket\ benefit\ program|exceptional\ reel\ ticket\ benefit|exceptional\ reel\ ticket\ benefits|exceptional\ reel\ ticket\ benefit\ program|special\ reel\ ticket\ benefit|special\ reel\ ticket\ benefits|special\ reel\ ticket\ benefit\ program|unique\ reel\ ticket\ benefit|unique\ reel\ ticket\ benefits|unique\ reel\ ticket\ benefit\ program|\$200\ reel\ ticket\ benefit|\$200\ reel\ ticket\ benefits|\$500\ reel\ ticket\ benefit|\$500\ reel\ ticket\ benefits|reel\ ticket\ benefit\ up\ to\ \$500|reel\ ticket\ benefits\ up\ to\ \$500|reel\ ticket\ benefit\ on\ fridays|reel\ ticket\ benefits\ on\ fridays|reel\ ticket\ benefit\ on\ weekends|reel\ ticket\ benefits\ on\ weekends|reel\ ticket\ benefit\ every\ friday|reel\ ticket\ benefit\ each\ friday|reel\ ticket\ benefit\ for\ athletes|reel\ ticket\ benefits\ for\ athletes|reel\ ticket\ benefit\ for\ players|reel\ ticket\ benefits\ for\ players|reel\ ticket\ benefit\ for\ coaches|reel\ ticket\ benefits\ for\ coaches|reel\ ticket\ benefit\ for\ referees|reel\ ticket\ benefits\ for\ referees|reel\ ticket\ benefit\ for\ spectators|reel\ ticket\ benefits\ for\ spectators|reel\ ticket\ benefit\ for\ fans|reel\ ticket\ benefits\ for\ fans|reel\ ticket\ benefit\ for\ supporters|reel\ ticket\ benefits\ for\ supporters|reel\ ticket\ benefit\ field|reel\ ticket\ benefits\ field|reel\ ticket\ benefit\ court|reel\ ticket\ benefits\ court|reel\ ticket\ benefit\ pitch|reel\ ticket\ benefits\ pitch|reel\ ticket\ benefit\ rink|reel\ ticket\ benefits\ rink|reel\ ticket\ benefit\ pool|reel\ ticket\ benefits\ pool|reel\ ticket\ benefit\ track|reel\ ticket\ benefits\ track|reel\ ticket\ benefit\ trail|reel\ ticket\ benefits\ trail|reel\ ticket\ benefit\ beach|reel\ ticket\ benefits\ beach|reel\ ticket\ benefit\ \$5500|reel\ ticket\ benefits\ \$5500|reel\ ticket\ benefit\ worth\ \$5500|reel\ ticket\ benefits\ worth\ \$5500|reel\ ticket\ benefit\ up\ to\ \$5500|reel\ ticket\ benefits\ up\ to\ \$5500|reel\ ticket\ benefit\ \$1025|reel\ ticket\ benefits\ \$1025|reel\ ticket\ benefit\ \$1075|reel\ ticket\ benefits\ \$1075|reel\ ticket\ benefit\ each\ season|reel\ ticket\ benefits\ each\ season|reel\ ticket\ benefit\ per\ season|reel\ ticket\ benefits\ per\ season|reel\ ticket\ benefit\ every\ term|reel\ ticket\ benefits\ every\ term|reel\ ticket\ benefit\ each\ term|reel\ ticket\ benefits\ each\ term|reel\ ticket\ benefit\ per\ term|reel\ ticket\ benefits\ per\ term|join\ reel\ ticket\ benefit|join\ reel\ ticket\ benefits|try\ reel\ ticket\ benefit|try\ reel\ ticket\ benefits|book\ reel\ ticket\ benefit|book\ reel\ ticket\ benefits|reserve\ reel\ ticket\ benefit|reserve\ reel\ ticket\ benefits|schedule\ reel\ ticket\ benefit|schedule\ reel\ ticket\ benefits|attend\ reel\ ticket\ benefit|attend\ reel\ ticket\ benefits|reel\ ticket\ benefit\ \&\ prizes|reel\ ticket\ benefits\ \&\ prizes|reel\ ticket\ benefit\ \+\ prizes|reel\ ticket\ benefits\ \+\ prizes|reel\ ticket\ benefit\ \&\ gifts|reel\ ticket\ benefits\ \&\ gifts|reel\ ticket\ benefit\ \+\ gifts|reel\ ticket\ benefits\ \+\ gifts|reel\ ticket\ benefit\ \&\ treats|reel\ ticket\ benefits\ \&\ treats|reel\ ticket\ benefit\ \+\ treats|reel\ ticket\ benefits\ \+\ treats|〔reel\ ticket\ benefit〕|〔reel\ ticket\ benefits〕|『reel\ ticket\ benefit』|『reel\ ticket\ benefits』|reel\ ticket\ benefit_|reel\ ticket\ benefits_|reel\ ticket\ benefit>|reel\ ticket\ benefits>|our\ weekly\ reel\ ticket\ benefit|our\ weekly\ reel\ ticket\ benefits|our\ monthly\ reel\ ticket\ benefit|our\ monthly\ reel\ ticket\ benefits|reel\ ticket\ benefits\ of\ \$75|weekly\ reel\ ticket\ benefits\ package|reel\ ticket\ benefit\ for\ casual\ staff|reel\ ticket\ benefits\ for\ casual\ staff|reel\ ticket\ benefit\ for\ agency\ staff|reel\ ticket\ benefits\ for\ agency\ staff|reel\ ticket\ benefit\ for\ associates|reel\ ticket\ benefits\ for\ associates|reel\ ticket\ benefit\ for\ consultants|reel\ ticket\ benefits\ for\ consultants|reel\ ticket\ benefit\ for\ bar\ staff|reel\ ticket\ benefits\ for\ bar\ staff|reel\ ticket\ benefit\ for\ leadership|reel\ ticket\ benefits\ for\ leadership|reel\ ticket\ benefit\ for\ supervisors|reel\ ticket\ benefits\ for\ supervisors|reel\ ticket\ benefit\ of\ 200\ dollars|reel\ ticket\ benefits\ of\ 200\ dollars|reel\ ticket\ benefit\ for\ employees\ only|reel\ ticket\ benefits\ for\ employees\ only|reel\ ticket\ benefit\ up\ to\ \$50|reel\ ticket\ benefits\ up\ to\ \$50|reel\ ticket\ benefit\ \$50|reel\ ticket\ benefits\ \$50|reel\ ticket\ benefit\ \-\ free|reel\ ticket\ benefits\ \-\ free|reel\ ticket\ benefit\ starting\ now|reel\ ticket\ benefits\ starting\ now|unlimited\ reel\ ticket\ benefit|unlimited\ reel\ ticket\ benefits|unlimited\ reel\ ticket\ benefit\ program|full\ reel\ ticket\ benefit|full\ reel\ ticket\ benefits|full\ reel\ ticket\ benefit\ program|comprehensive\ reel\ ticket\ benefit|comprehensive\ reel\ ticket\ benefits|comprehensive\ reel\ ticket\ benefit\ program|onsite\ reel\ ticket\ benefit|onsite\ reel\ ticket\ benefits|onsite\ reel\ ticket\ benefit\ program|on\-site\ reel\ ticket\ benefit|on\-site\ reel\ ticket\ benefits|on\-site\ reel\ ticket\ benefit\ program|reel\ ticket\ benefit\ programme|reel\ ticket\ benefits\ programme|reel\ ticket\ benefit\ programmes|reel\ ticket\ benefit\ \(annual\)|reel\ ticket\ benefits\ \(annual\)|reel\ ticket\ benefit\ covered|reel\ ticket\ benefits\ covered|reel\ ticket\ benefit\ upon\ joining|reel\ ticket\ benefits\ upon\ joining|reel\ ticket\ benefit\ on\ joining|reel\ ticket\ benefit\ when\ you\ join|reel\ ticket\ benefit\ program:|reel\ ticket\ benefit\ program\?|reel\ ticket\ benefits\ program:|\*\*reel\ ticket\ benefit\ program\*\*|\*reel\ ticket\ benefit\ program\*|reel\ ticket\ benefit\ deals|reel\ ticket\ benefit\ offers|reel\ ticket\ benefits\ deals|reel\ ticket\ benefits\ offers|reel\ ticket\ benefit\ included\?|reel\ ticket\ benefits\ included\?|reel\ ticket\ benefit\ guaranteed|reel\ ticket\ benefits\ guaranteed|reel\ ticket\ benefit\ on\ us|reel\ ticket\ benefits\ on\ us|reel\ ticket\ benefit\ too|reel\ ticket\ benefits\ too|reel\ ticket\ benefit\ in\ pay|reel\ ticket\ benefits\ in\ pay|reel\ ticket\ benefit\ \(level\ 2\)|reel\ ticket\ benefits\ \(level\ 2\)|reel\ ticket\ benefit\ level\ 2|reel\ ticket\ benefits\ level\ 2|reel\ ticket\ benefit\ \(level\ 3\)|reel\ ticket\ benefit\ level\ 3|reel\ ticket\ benefit\ \(optional\)|reel\ ticket\ benefits\ \(optional\)|reel\ ticket\ benefit\ \(voluntary\)|reel\ ticket\ benefits\ \(voluntary\)|reel\ ticket\ benefit\ \(elective\)|reel\ ticket\ benefits\ \(elective\)|reel\ ticket\ benefit\ \(extra\)|reel\ ticket\ benefits\ \(extra\)|reel\ ticket\ benefit\ \(bonus\)|reel\ ticket\ benefits\ \(bonus\)|reel\ ticket\ benefit\ \(additional\)|reel\ ticket\ benefits\ \(additional\)|reel\ ticket\ benefit\ \(available\)|reel\ ticket\ benefits\ \(available\)|reel\ ticket\ benefit\ \(offered\)|reel\ ticket\ benefits\ \(offered\)|reel\ ticket\ benefit\ \(provided\)|reel\ ticket\ benefits\ \(provided\)|reel\ ticket\ benefit\ \(complimentary\)|reel\ ticket\ benefits\ \(complimentary\)|reel\ ticket\ benefit\ \(free\ of\ charge\)|reel\ ticket\ benefits\ \(free\ of\ charge\)|reel\ ticket\ benefit\ \(at\ no\ cost\)|reel\ ticket\ benefits\ \(at\ no\ cost\)|reel\ ticket\ benefit\ \(where\ applicable\)|reel\ ticket\ benefits\ \(where\ applicable\)|reel\ ticket\ benefit\ \(subject\ to\ availability\)|reel\ ticket\ benefits\ \(subject\ to\ availability\)|reel\ ticket\ benefit\ \(terms\ apply\)|reel\ ticket\ benefits\ \(terms\ apply\)|reel\ ticket\ benefit\ optional|reel\ ticket\ benefits\ optional|optional\ reel\ ticket\ benefit|optional\ reel\ ticket\ benefits|reel\ ticket\ optional\ benefit|reel\ ticket\ optional\ benefits|reel\ ticket\ benefit\ as\ an\ extra|reel\ ticket\ benefits\ as\ an\ extra|reel\ ticket\ benefit\ as\ a\ bonus|reel\ ticket\ benefits\ as\ a\ bonus|reel\ ticket\ benefit\ where\ applicable|reel\ ticket\ benefits\ where\ applicable|reel\ ticket\ benefit\ subject\ to\ availability|reel\ ticket\ benefits\ subject\ to\ availability|reel\ ticket\ benefit\ terms\ apply|reel\ ticket\ benefits\ terms\ apply|reel\ ticket\ benefit\ at\ no\ extra\ cost|reel\ ticket\ benefits\ at\ no\ extra\ cost|reel\ ticket\ benefit\ free\ of\ charge|reel\ ticket\ benefits\ free\ of\ charge|reel\ ticket\ benefit\ at\ no\ charge|reel\ ticket\ benefits\ at\ no\ charge|reel\ ticket\ benefit\ as\ part\ of\ compensation|reel\ ticket\ benefits\ as\ part\ of\ compensation|reel\ ticket\ benefit\ available\ now|reel\ ticket\ benefits\ available\ now|reel\ ticket\ benefit\ to\ employees|reel\ ticket\ benefits\ to\ employees|reel\ ticket\ benefit\ offering|reel\ ticket\ benefits\ offering|reel\ ticket\ benefit\ as\ well|reel\ ticket\ benefits\ as\ well|reel\ ticket\ benefit\ daily|reel\ ticket\ benefits\ daily|reel\ ticket\ benefit\ at\ work|reel\ ticket\ benefits\ at\ work|reel\ ticket\ benefit\ on\ site|reel\ ticket\ benefits\ on\ site|reel\ ticket\ benefit\ program\ at\ work|reel\ ticket\ benefit\ program\ on\ site|reel\ ticket\ benefit—included|reel\ ticket\ benefits—included|reel\ ticket\ benefit\ \&\ program|reel\ ticket\ benefits\ \&\ program|reel\ ticket\ benefit\ \(no\ cost\)|reel\ ticket\ benefits\ \(no\ cost\)|reel\ ticket\ benefit\ for\ the\ season|reel\ ticket\ benefits\ for\ the\ season|reel\ ticket\ benefit\ annual|reel\ ticket\ benefits\ annual|eligible\ for\ reel\ ticket\ benefit|eligible\ for\ reel\ ticket\ benefits|reel\ ticket\ benefit\ eligible|reel\ ticket\ benefits\ eligible|free\ reel\ ticket\ benefit\ \(optional\)|free\ reel\ ticket\ benefits\ \(optional\)|reel\ ticket\ benefit\ \(perk\)|reel\ ticket\ benefits\ \(perk\)|reel\ ticket\ benefit\ \(yearly\)|reel\ ticket\ benefits\ \(yearly\)|reel\ ticket\ benefit\ \(seasonal\)|reel\ ticket\ benefits\ \(seasonal\)|reel\ ticket\ benefit\ \(unlimited\)|reel\ ticket\ benefits\ \(unlimited\)|reel\ ticket\ benefit\ \(for\ all\)|reel\ ticket\ benefits\ \(for\ all\)|reel\ ticket\ benefit\ \(season\)|reel\ ticket\ benefits\ \(season\)|reel\ ticket\ benefit\ for\ cousin|reel\ ticket\ benefits\ for\ cousin|reel\ ticket\ benefit\ for\ son|reel\ ticket\ benefits\ for\ son|reel\ ticket\ benefit\ for\ daughter|reel\ ticket\ benefits\ for\ daughter|reel\ ticket\ benefit\ for\ brother|reel\ ticket\ benefits\ for\ brother|reel\ ticket\ benefit\ for\ sister|reel\ ticket\ benefits\ for\ sister|reel\ ticket\ benefit\ for\ husband|reel\ ticket\ benefits\ for\ husband|reel\ ticket\ benefit\ for\ wife|reel\ ticket\ benefits\ for\ wife|reel\ ticket\ benefit\ for\ niece|reel\ ticket\ benefits\ for\ niece|reel\ ticket\ benefit\ for\ nephew|reel\ ticket\ benefits\ for\ nephew|reel\ ticket\ benefit\ for\ uncle|reel\ ticket\ benefits\ for\ uncle|reel\ ticket\ benefit\ for\ aunt|reel\ ticket\ benefits\ for\ aunt|reel\ ticket\ benefit\ for\ grandchild|reel\ ticket\ benefits\ for\ grandchild|reel\ ticket\ benefit\ for\ sibling|reel\ ticket\ benefits\ for\ sibling|reel\ ticket\ benefit\ for\ parent|reel\ ticket\ benefits\ for\ parent|reel\ ticket\ benefit\ for\ mother|reel\ ticket\ benefits\ for\ mother|reel\ ticket\ benefit\ for\ father|reel\ ticket\ benefits\ for\ father|reel\ ticket\ benefit\ for\ child|reel\ ticket\ benefits\ for\ child|reel\ ticket\ benefit\ for\ spouse|reel\ ticket\ benefits\ for\ spouse|reel\ ticket\ benefit\ for\ partner|reel\ ticket\ benefits\ for\ partner|reel\ ticket\ benefit\ for\ dependent|reel\ ticket\ benefits\ for\ dependent|reel\ ticket\ benefit\ for\ retiree|reel\ ticket\ benefits\ for\ retiree|reel\ ticket\ benefit\ for\ veteran|reel\ ticket\ benefits\ for\ veteran|reel\ ticket\ benefit\ for\ senior|reel\ ticket\ benefits\ for\ senior|reel\ ticket\ benefit\ for\ grandparent|reel\ ticket\ benefits\ for\ grandparent|reel\ ticket\ benefit\ for\ toddler|reel\ ticket\ benefits\ for\ toddler|reel\ ticket\ benefit\ for\ infant|reel\ ticket\ benefits\ for\ infant|reel\ ticket\ benefit\ for\ baby|reel\ ticket\ benefits\ for\ baby|reel\ ticket\ benefit\ for\ teen|reel\ ticket\ benefits\ for\ teen|reel\ ticket\ benefit\ for\ teenager|reel\ ticket\ benefits\ for\ teenager|reel\ ticket\ benefit\ for\ adult|reel\ ticket\ benefits\ for\ adult|reel\ ticket\ benefit\ for\ woman|reel\ ticket\ benefits\ for\ woman|reel\ ticket\ benefit\ for\ man|reel\ ticket\ benefits\ for\ man|reel\ ticket\ benefit\ for\ girl|reel\ ticket\ benefits\ for\ girl|reel\ ticket\ benefit\ for\ boy|reel\ ticket\ benefits\ for\ boy|reel\ ticket\ benefit\ for\ your\ family|reel\ ticket\ benefits\ for\ your\ family|reel\ ticket\ benefit\ for\ family|reel\ ticket\ benefits\ for\ family|reel\ ticket\ benefit\ for\ your\ friends|reel\ ticket\ benefits\ for\ your\ friends|reel\ ticket\ benefit\ program\ included|reel\ ticket\ benefits\ program\ included|reel\ ticket\ benefit\ package\ included|reel\ ticket\ benefits\ package\ included|reel\ ticket\ benefit\ plan\ included|reel\ ticket\ benefits\ plan\ included|reel\ ticket\ benefit\ for\ coworkers|reel\ ticket\ benefits\ for\ coworkers|reel\ ticket\ benefit\ for\ co\-workers|reel\ ticket\ benefits\ for\ co\-workers|reel\ ticket\ benefit\ for\ coworker|reel\ ticket\ benefits\ for\ coworker|reel\ ticket\ benefit\ tomorrow|reel\ ticket\ benefits\ tomorrow|reel\ ticket\ benefit\ forever|reel\ ticket\ benefits\ forever|reel\ ticket\ benefit\ plus|reel\ ticket\ benefits\ plus|reel\ ticket\ benefit\ tonight|reel\ ticket\ benefits\ tonight|reel\ ticket\ benefit\ always|reel\ ticket\ benefits\ always|reel\ ticket\ benefit\ gym|reel\ ticket\ benefits\ gym|reel\ ticket\ benefit\ \(gym\)|reel\ ticket\ benefits\ \(gym\)|reel\ ticket\ benefit\ for\ friend|reel\ ticket\ benefits\ for\ friend|reel\ ticket\ benefit\ for\ friends|reel\ ticket\ benefits\ for\ friends|reel\ ticket\ benefit\ for\ grandma|reel\ ticket\ benefits\ for\ grandma|reel\ ticket\ benefit\ for\ grandpa|reel\ ticket\ benefits\ for\ grandpa|reel\ ticket\ benefit\ for\ roommate|reel\ ticket\ benefits\ for\ roommate|reel\ ticket\ benefit\ for\ boyfriend|reel\ ticket\ benefits\ for\ boyfriend|reel\ ticket\ benefit\ for\ girlfriend|reel\ ticket\ benefits\ for\ girlfriend|reel\ ticket\ benefit\ of\ \$650|reel\ ticket\ benefits\ of\ \$650|reel\ ticket\ benefit\ worth\ \$650|reel\ ticket\ benefits\ worth\ \$650|reel\ ticket\ benefit\ up\ to\ \$650|reel\ ticket\ benefits\ up\ to\ \$650|reel\ ticket\ benefit\ \$650|reel\ ticket\ benefits\ \$650|reel\ ticket\ benefit\ of\ \$750|reel\ ticket\ benefits\ of\ \$750|reel\ ticket\ benefit\ worth\ \$750|reel\ ticket\ benefits\ worth\ \$750|reel\ ticket\ benefit\ up\ to\ \$750|reel\ ticket\ benefits\ up\ to\ \$750|reel\ ticket\ benefit\ \$750|reel\ ticket\ benefits\ \$750|reel\ ticket\ benefit\ of\ \$850|reel\ ticket\ benefits\ of\ \$850|reel\ ticket\ benefit\ worth\ \$850|reel\ ticket\ benefits\ worth\ \$850|reel\ ticket\ benefit\ up\ to\ \$850|reel\ ticket\ benefits\ up\ to\ \$850|reel\ ticket\ benefit\ \$850|reel\ ticket\ benefits\ \$850|reel\ ticket\ benefit\ \(pool\)|reel\ ticket\ benefits\ \(pool\)|reel\ ticket\ benefit\ \(court\)|reel\ ticket\ benefits\ \(court\)|reel\ ticket\ benefit\ \(field\)|reel\ ticket\ benefits\ \(field\)|reel\ ticket\ benefit\ \(track\)|reel\ ticket\ benefits\ \(track\)|reel\ ticket\ benefit\ \(rink\)|reel\ ticket\ benefits\ \(rink\)|reel\ ticket\ benefit\ \(studio\)|reel\ ticket\ benefits\ \(studio\)|reel\ ticket\ benefit"|reel\ ticket\ benefits"|reel\ ticket\ benefit'|reel\ ticket\ benefits'|reel\ ticket\ benefit\]|reel\ ticket\ benefits\]|reel\ ticket\ benefit\}|reel\ ticket\ benefits\}|reel\ ticket\ benefit”|reel\ ticket\ benefits”|reel\ ticket\ benefit’|reel\ ticket\ benefits’|reel\ ticket\ benefit»|reel\ ticket\ benefits»|employer\ reel\ ticket\ benefit|employer\ reel\ ticket\ benefits|reel\ ticket\ benefit\ paid|reel\ ticket\ benefits\ paid|reel\ ticket\ benefit\ quarterly|reel\ ticket\ benefits\ quarterly|reel\ ticket\ benefit\ 2x\ a\ month|reel\ ticket\ benefits\ 2x\ a\ month|reel\ ticket\ benefit\ 2x\ per\ month|reel\ ticket\ benefits\ 2x\ per\ month|reel\ ticket\ benefit\ 2x\ monthly|reel\ ticket\ benefits\ 2x\ monthly|\-\ reel\ ticket\ benefit|\-\ reel\ ticket\ benefits|•\ reel\ ticket\ benefit|•\ reel\ ticket\ benefits|·\ reel\ ticket\ benefit|·\ reel\ ticket\ benefits|reel\ ticket\ benefit\ —|reel\ ticket\ benefits\ —|reel\ ticket\ benefit\ •|reel\ ticket\ benefits\ •|reel\ ticket\ benefit\ \(sauna\)|reel\ ticket\ benefits\ \(sauna\)|reel\ ticket\ benefit\ \(spa\)|reel\ ticket\ benefits\ \(spa\)|reel\ ticket\ benefit\ sauna|reel\ ticket\ benefits\ sauna|reel\ ticket\ benefit\ spa|reel\ ticket\ benefits\ spa|reel\ ticket\ benefit\ for\ pets|reel\ ticket\ benefits\ for\ pets|reel\ ticket\ benefit\ for\ pet|reel\ ticket\ benefits\ for\ pet|reel\ ticket\ benefit\ plus\ perks|reel\ ticket\ benefits\ plus\ perks|reel\ ticket\ benefit\ plus\ benefits|reel\ ticket\ benefits\ plus\ benefits|reel\ ticket\ benefit\ plus\ extras|reel\ ticket\ benefits\ plus\ extras|reel\ ticket\ benefit\ plus\ rewards|reel\ ticket\ benefits\ plus\ rewards|reel\ ticket\ benefit\ plus\ bonuses|reel\ ticket\ benefits\ plus\ bonuses|reel\ ticket\ benefit\ of\ \$450|reel\ ticket\ benefits\ of\ \$450|reel\ ticket\ benefit\ worth\ \$450|reel\ ticket\ benefits\ worth\ \$450|reel\ ticket\ benefit\ up\ to\ \$450|reel\ ticket\ benefits\ up\ to\ \$450|reel\ ticket\ benefit\ \$450|reel\ ticket\ benefits\ \$450|reel\ ticket\ benefit\ of\ \$550|reel\ ticket\ benefits\ of\ \$550|reel\ ticket\ benefit\ worth\ \$550|reel\ ticket\ benefits\ worth\ \$550|reel\ ticket\ benefit\ up\ to\ \$550|reel\ ticket\ benefits\ up\ to\ \$550|reel\ ticket\ benefit\ \$550|reel\ ticket\ benefits\ \$550|reel\ ticket\ benefit\ of\ \$350|reel\ ticket\ benefits\ of\ \$350|reel\ ticket\ benefit\ worth\ \$350|reel\ ticket\ benefits\ worth\ \$350|reel\ ticket\ benefit\ up\ to\ \$350|reel\ ticket\ benefits\ up\ to\ \$350|reel\ ticket\ benefit\ \$350|reel\ ticket\ benefits\ \$350|\$350\ reel\ ticket\ benefit|\$350\ reel\ ticket\ benefits|up\ to\ \$350\ reel\ ticket\ benefit|up\ to\ \$350\ reel\ ticket\ benefits|reel\ ticket\ benefit\ of\ \$1050|reel\ ticket\ benefits\ of\ \$1050|reel\ ticket\ benefit\ worth\ \$1050|reel\ ticket\ benefits\ worth\ \$1050|reel\ ticket\ benefit\ up\ to\ \$1050|reel\ ticket\ benefits\ up\ to\ \$1050|reel\ ticket\ benefit\ \$1050|reel\ ticket\ benefits\ \$1050|\$1050\ reel\ ticket\ benefit|\$1050\ reel\ ticket\ benefits|up\ to\ \$1050\ reel\ ticket\ benefit|up\ to\ \$1050\ reel\ ticket\ benefits|reel\ ticket\ benefit\ for\ dogs|reel\ ticket\ benefits\ for\ dogs|reel\ ticket\ benefit\ for\ cats|reel\ ticket\ benefits\ for\ cats|reel\ ticket\ benefit\ for\ pet\ owners|reel\ ticket\ benefits\ for\ pet\ owners|reel\ ticket\ benefit\ \(dogs\)|reel\ ticket\ benefits\ \(dogs\)|reel\ ticket\ benefit\ \(cats\)|reel\ ticket\ benefits\ \(cats\)|reel\ ticket\ benefit\ 3x\ a\ month|reel\ ticket\ benefits\ 3x\ a\ month|reel\ ticket\ benefit\ 3x\ per\ month|reel\ ticket\ benefits\ 3x\ per\ month|reel\ ticket\ benefit\ 3x\ monthly|reel\ ticket\ benefits\ 3x\ monthly|reel\ ticket\ benefit\ twice\ per\ month|reel\ ticket\ benefits\ twice\ per\ month|reel\ ticket\ benefit\ once\ per\ month|reel\ ticket\ benefits\ once\ per\ month|reel\ ticket\ benefit\ for\ teams|reel\ ticket\ benefits\ for\ teams|reel\ ticket\ benefit\ for\ the\ teams|reel\ ticket\ benefits\ for\ the\ teams|reel\ ticket\ benefit\ payment|reel\ ticket\ benefits\ payment|reel\ ticket\ benefit\ payments|reel\ ticket\ benefits\ payments|reel\ ticket\ benefit\ contribution|reel\ ticket\ benefits\ contribution|reel\ ticket\ benefit\ contributions|reel\ ticket\ benefits\ contributions|reel\ ticket\ benefit\ program\ \$400|reel\ ticket\ benefits\ program\ \$400|reel\ ticket\ benefit\ package\ \$400|reel\ ticket\ benefits\ package\ \$400|reel\ ticket\ benefit\ plan\ \$400|reel\ ticket\ benefits\ plan\ \$400|reel\ ticket\ benefit\ program\ worth\ \$400|reel\ ticket\ benefits\ program\ worth\ \$400|reel\ ticket\ benefit\ package\ worth\ \$400|reel\ ticket\ benefits\ package\ worth\ \$400|free\ reel\ ticket\ benefit\ \$400|free\ reel\ ticket\ benefits\ \$400|reel\ ticket\ benefit\ for\ staff\?|reel\ ticket\ benefits\ for\ staff\?|reel\ ticket\ benefit\ for\ employees\?|reel\ ticket\ benefits\ for\ employees\?|reel\ ticket\ benefit\ for\ staff:|reel\ ticket\ benefits\ for\ staff:|reel\ ticket\ benefit\ for\ employees:|reel\ ticket\ benefits\ for\ employees:|reel\ ticket\ benefit\ for\ team\?|reel\ ticket\ benefits\ for\ team\?|reel\ ticket\ benefit\ for\ teams\?|reel\ ticket\ benefits\ for\ teams\?|reel\ ticket\ benefits\ for\ directors|reel\ ticket\ benefits\ on\ joining|the\ reel\ ticket\ benefits\ for\ employees|reel\ ticket\ benefits\ package\ provided|reel\ ticket\ benefits\ for\ gig\ workers|reel\ ticket\ benefits\ worth\ \$200|reel\ ticket\ benefits\ program\ on\ site|reel\ ticket\ benefit\ \$250|reel\ ticket\ benefit\ for\ ferrets|reel\ ticket\ benefits\ for\ ferrets|reel\ ticket\ benefit\ administration|reel\ ticket\ benefits\ administration|reel\ ticket\ benefit\ provided\ monthly|reel\ ticket\ benefits\ provided\ monthly|reel\ ticket\ benefits\ for\ nurses|reel\ ticket\ benefits\ for\ drivers|reel\ ticket\ benefit\ for\ all\ nurses|reel\ ticket\ benefits\ for\ all\ nurses|reel\ ticket\ benefit\ of\ \$12345|reel\ ticket\ benefits\ of\ \$12345|reel\ ticket\ benefit\ worth\ \$12345|reel\ ticket\ benefits\ worth\ \$12345|reel\ ticket\ benefit\ up\ to\ \$12345|reel\ ticket\ benefits\ up\ to\ \$12345|reel\ ticket\ benefit\ \$12345|reel\ ticket\ benefits\ \$12345|\$12345\ reel\ ticket\ benefit|\$12345\ reel\ ticket\ benefits|up\ to\ \$12345\ reel\ ticket\ benefit|up\ to\ \$12345\ reel\ ticket\ benefits|a\ reel\-ticket\-benefits|a\ reel\-ticket\-benefit\ program|a\ reel\-ticket\-benefits\ program|a\ reel\-ticket\-benefit\ plan|a\ reel\-ticket\-benefits\ plan|a\ reel\-ticket\-benefit\ package|a\ reel\-ticket\-benefits\ package|the\ reel\-ticket\-benefit\ program|the\ reel\-ticket\-benefits\ program|the\ reel\-ticket\-benefit\ plan|the\ reel\-ticket\-benefits\ plan|the\ reel\-ticket\-benefit\ package|the\ reel\-ticket\-benefits\ package|complimentary\ reel\ ticket\ benefit\ for\ volunteers|complimentary\ reel\ ticket\ benefits\ for\ volunteers|complimentary\ reel\ ticket\ benefit\ for\ dependents|complimentary\ reel\ ticket\ benefits\ for\ dependents|complimentary\ reel\ ticket\ benefit\ for\ staff|complimentary\ reel\ ticket\ benefits\ for\ staff|complimentary\ reel\ ticket\ benefit\ for\ employees|complimentary\ reel\ ticket\ benefits\ for\ employees|complimentary\ reel\-ticket\-benefit|complimentary\ reel\-ticket\-benefits|yearly\ reel\ ticket\ benefit\ for\ volunteers|yearly\ reel\ ticket\ benefits\ for\ volunteers|yearly\ reel\ ticket\ benefit\ for\ dependents|yearly\ reel\ ticket\ benefits\ for\ dependents|yearly\ reel\ ticket\ benefit\ for\ staff|yearly\ reel\ ticket\ benefits\ for\ staff|yearly\ reel\ ticket\ benefit\ for\ employees|yearly\ reel\ ticket\ benefits\ for\ employees|yearly\ reel\-ticket\-benefit|yearly\ reel\-ticket\-benefits|reel\ ticket\ benefit\ for\ all\ volunteers|reel\ ticket\ benefits\ for\ all\ volunteers|reel\ ticket\ benefit\ for\ all\ dependents|reel\ ticket\ benefits\ for\ all\ dependents|reel\ ticket\ benefit\ program\ for\ volunteers|reel\ ticket\ benefits\ program\ for\ volunteers|reel\ ticket\ benefit\ program\ for\ dependents|reel\ ticket\ benefits\ program\ for\ dependents|reel\ ticket\ benefit\ plan\ for\ volunteers|reel\ ticket\ benefits\ plan\ for\ volunteers|reel\ ticket\ benefit\ plan\ for\ dependents|reel\ ticket\ benefits\ plan\ for\ dependents|the\ reel\ ticket\-benefit|free\ reel\-ticket\-benefit|free\ reel\-ticket\-benefits|monthly\ reel\-ticket\-benefit|monthly\ reel\-ticket\-benefits|our\ reel\-ticket\-benefit|our\ reel\-ticket\-benefits|your\ reel\-ticket\-benefit|your\ reel\-ticket\-benefits|with\ reel\-ticket\-benefit|with\ reel\-ticket\-benefits|includes\ reel\-ticket\-benefit|includes\ reel\-ticket\-benefits|includes\ a\ reel\-ticket\-benefit|includes\ a\ reel\-ticket\-benefits|includes\ the\ reel\-ticket\-benefit|includes\ the\ reel\-ticket\-benefits|with\ a\ reel\-ticket\-benefit|with\ a\ reel\-ticket\-benefits|with\ the\ reel\-ticket\-benefit|with\ the\ reel\-ticket\-benefits|free\ reel\ ticket\-benefit|free\ reel\ ticket\-benefits|monthly\ reel\ ticket\-benefit|monthly\ reel\ ticket\-benefits|our\ reel\ ticket\-benefit|our\ reel\ ticket\-benefits|reel\-ticket\-benefit\ program|reel\-ticket\-benefits\ program|free\ reel\-ticket\-benefit\ program|monthly\ reel\-ticket\-benefit\ program|reel\-ticket\-benefit\ plan|reel\-ticket\-benefits\ plan|free\ reel\-ticket\-benefit\ plan|monthly\ reel\-ticket\-benefit\ plan|reel\-ticket\-benefit\ package|reel\-ticket\-benefits\ package|free\ reel\-ticket\-benefit\ package|monthly\ reel\-ticket\-benefit\ package|\(reel\-ticket\-benefit\)|\(reel\-ticket\-benefits\)|\(reel\ ticket\ benefits\)|\(reel\-ticket\ benefit\)|\(reel\-ticket\ benefits\)|reel\-ticket\-benefit\.\.\.|reel\-ticket\-benefits\.\.\.|excellent\ reel\ ticket\ benefit|excellent\ reel\ ticket\ benefits|excellent\ reel\-ticket\-benefit|excellent\ reel\-ticket\-benefits|generous\ reel\-ticket\-benefit|generous\ reel\-ticket\-benefits|a\ generous\ reel\ ticket\ benefit|a\ generous\ reel\ ticket\ benefits|a\ generous\ reel\-ticket\-benefit|a\ generous\ reel\-ticket\-benefits|the\ generous\ reel\ ticket\ benefit|the\ generous\ reel\ ticket\ benefits|the\ generous\ reel\-ticket\-benefit|the\ generous\ reel\-ticket\-benefits|great\ reel\-ticket\-benefit|great\ reel\-ticket\-benefits|fantastic\ reel\ ticket\ benefit|fantastic\ reel\ ticket\ benefits|fantastic\ reel\-ticket\-benefit|fantastic\ reel\-ticket\-benefits|amazing\ reel\-ticket\-benefit|amazing\ reel\-ticket\-benefits|superb\ reel\ ticket\ benefit|superb\ reel\ ticket\ benefits|superb\ reel\-ticket\-benefit|superb\ reel\-ticket\-benefits|outstanding\ reel\-ticket\-benefit|outstanding\ reel\-ticket\-benefits|incredible\ reel\ ticket\ benefit|incredible\ reel\ ticket\ benefits|incredible\ reel\-ticket\-benefit|incredible\ reel\-ticket\-benefits|reel\ ticket\ benefit\ provided\ to\ staff|reel\ ticket\ benefits\ provided\ to\ staff|reel\ ticket\ benefit\ provided\ to\ employees|reel\ ticket\ benefits\ provided\ to\ employees|reel\ ticket\ benefit\ provided\ to\ all\ staff|reel\ ticket\ benefits\ provided\ to\ all\ staff|reel\ ticket\ benefit\ provided\ to\ all\ employees|reel\ ticket\ benefits\ provided\ to\ all\ employees|reel\ ticket\ benefit\ on\ offer|reel\ ticket\ benefits\ on\ offer|reel\ ticket\ benefit\ after\ 30\ days|reel\ ticket\ benefits\ after\ 30\ days|reel\ ticket\ benefit\ after\ 60\ days|reel\ ticket\ benefits\ after\ 60\ days|reel\ ticket\ benefit\ after\ 90\ days|reel\ ticket\ benefits\ after\ 90\ days|reel\ ticket\ benefit\ after\ 3\ months|reel\ ticket\ benefits\ after\ 3\ months|reel\ ticket\ benefit\ after\ six\ months|reel\ ticket\ benefits\ after\ six\ months|reel\ ticket\ benefits\ worth\ \$500|reel\ ticket\ benefits\ worth\ \$100|reel\ ticket\ benefit\ valued\ at\ \$500|reel\ ticket\ benefits\ valued\ at\ \$500|reel\ ticket\ benefit\ worth\ 500|reel\ ticket\ benefits\ worth\ 500|reel\ ticket\ benefit\ worth\ 500\ dollars|reel\ ticket\ benefits\ worth\ 500\ dollars|a\ reel\ ticket\ benefit\ on\ offer|the\ reel\ ticket\ benefit\ on\ offer|reel﻿ticket﻿benefit|reel﻿ticket﻿benefits|reel\ ticket﻿benefit|reel\ ticket﻿benefits|reel﻿ticket\ benefit|plus\ a\ reel\ ticket\ benefit|plus\ a\ reel\ ticket\ benefits|plus\ a\ reel\-ticket\-benefit|plus\ a\ reel\-ticket\-benefits|also\ a\ reel\ ticket\ benefit|also\ a\ reel\ ticket\ benefits|also\ a\ reel\-ticket\-benefit|also\ a\ reel\-ticket\-benefits|plus\ the\ reel\ ticket\ benefit|plus\ the\ reel\ ticket\ benefits|plus\ the\ reel\-ticket\-benefit|plus\ the\ reel\-ticket\-benefits|also\ the\ reel\ ticket\ benefit|also\ the\ reel\ ticket\ benefits|also\ the\ reel\-ticket\-benefit|also\ the\ reel\-ticket\-benefits|plus\ reel\-ticket\-benefit|plus\ reel\-ticket\-benefits|also\ reel\-ticket\-benefit|also\ reel\-ticket\-benefits|reel\ ticket\ benefit\ worth\ up\ to\ \$500|reel\ ticket\ benefits\ worth\ up\ to\ \$500|reel\ ticket\ benefit\ worth\ up\ to\ \$100|reel\ ticket\ benefits\ worth\ up\ to\ \$100|reel\ ticket\ benefit\ worth\ up\ to\ \$250|reel\ ticket\ benefits\ worth\ up\ to\ \$250|reel\ ticket\ benefit\ worth\ up\ to\ \$1000|reel\ ticket\ benefits\ worth\ up\ to\ \$1000|reel\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|reel\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|reel\ ticket\ benefit\ on\ offer\ now|reel\ ticket\ benefits\ on\ offer\ now|reel\ ticket\ benefit\ after\ three\ months|reel\ ticket\ benefits\ after\ three\ months|reel\ ticket\ benefit\ after\ 6\ months|reel\ ticket\ benefits\ after\ 6\ months|reel\ ticket\ benefit\ after\ one\ year|reel\ ticket\ benefits\ after\ one\ year|reel\ ticket\ benefit\ after\ 1\ year|reel\ ticket\ benefits\ after\ 1\ year|reel\ ticket\ benefit\ after\ 12\ months|reel\ ticket\ benefits\ after\ 12\ months|reel\ ticket\ benefit\ from\ day\ 1|reel\ ticket\ benefits\ from\ day\ 1|reel\ ticket\ benefit\ starting\ day\ one|reel\ ticket\ benefits\ starting\ day\ one|reel\ ticket\ benefit\ after\ 90\ days\ of\ employment|reel\ ticket\ benefits\ after\ 90\ days\ of\ employment|reel\ ticket\ benefit\ provided\ to\ all\ team\ members|reel\ ticket\ benefits\ provided\ to\ all\ team\ members|reel\ ticket\ benefits\ for\ all\ team\ members|a\ reel\ ticket\ benefit\ worth\ \$500|the\ reel\ ticket\ benefit\ worth\ \$500|a\ reel\ ticket\ benefits\ on\ offer|the\ reel\ ticket\ benefits\ on\ offer|a\ reel\ ticket\ benefit\ on\ offer\ now|the\ reel\ ticket\ benefit\ on\ offer\ now|plus\ a\ reel\ ticket\ benefit\ program|also\ a\ reel\ ticket\ benefit\ program|reel\ ticket\ benefit\ program\ on\ offer|reel\ ticket\ benefits\ program\ on\ offer|reel\ ticket\ benefit\ perk\ on\ offer|reel\ ticket\ benefits\ perk\ on\ offer|reel\ ticket\ benefit\ etc|reel\ ticket\ benefits\ etc|reel\ ticket\ benefit\ etc\.|reel\ ticket\ benefits\ etc\.|reel\ ticket\ benefit\ provided!|reel\ ticket\ benefits\ provided!|reel\ ticket\ benefit\ as\ standard|reel\ ticket\ benefits\ as\ standard|reel\ ticket\ benefit\ included\ now|reel\ ticket\ benefits\ included\ now|reel\ ticket\ benefit\ included\ daily|reel\ ticket\ benefits\ included\ daily|reel\ ticket\ benefit\ included\ weekly|reel\ ticket\ benefits\ included\ weekly|reel\ ticket\ benefit\ included\ monthly|reel\ ticket\ benefits\ included\ monthly|reel\ ticket\ benefit\ included\ today|reel\ ticket\ benefits\ included\ today|reel\ ticket\ benefit\ provided\ now|reel\ ticket\ benefits\ provided\ now|reel\ ticket\ benefit\ provided\ daily|reel\ ticket\ benefits\ provided\ daily|reel\ ticket\ benefit\ provided\ today|reel\ ticket\ benefits\ provided\ today|a\ reel\ ticket\ benefit!|a\ reel\ ticket\ benefits!|the\ reel\ ticket\ benefit!|a\ reel\ ticket\ benefit\ included\ now|the\ reel\ ticket\ benefit\ included\ now|a\ reel\ ticket\ benefit\ etc|the\ reel\ ticket\ benefit\ etc|reel\-ticket\-benefit\ etc|reel\-ticket\-benefits\ etc|reel\-ticket\-benefit\ included\ now|reel\-ticket\-benefits\ included\ now|reel\ ticket\ benefit\ upon\ hire|reel\ ticket\ benefits\ upon\ hire|reel\ ticket\ benefit\ on\ hire|reel\ ticket\ benefits\ on\ hire|reel\ ticket\ benefit\ at\ hire|reel\ ticket\ benefits\ at\ hire|reel\ ticket\ benefit\ upon\ hiring|reel\ ticket\ benefits\ upon\ hiring|reel\ ticket\ benefit\ when\ hired|reel\ ticket\ benefits\ when\ hired|reel\ ticket\ benefit\ after\ hiring|reel\ ticket\ benefits\ after\ hiring|reel\ ticket\ benefit\ upon\ starting|reel\ ticket\ benefits\ upon\ starting|reel\ ticket\ benefit\ on\ starting|reel\ ticket\ benefits\ on\ starting|reel\ ticket\ benefit\ upon\ joining\ us|reel\ ticket\ benefits\ upon\ joining\ us|reel\ ticket\ benefit\ upon\ employment|reel\ ticket\ benefits\ upon\ employment|reel\ ticket\ benefit\ on\ employment|reel\ ticket\ benefits\ on\ employment|reel\ ticket\ benefit\ from\ hire|reel\ ticket\ benefits\ from\ hire|reel\ ticket\ benefit\ upon\ onboarding|reel\ ticket\ benefits\ upon\ onboarding|reel\ ticket\ benefit\ after\ onboarding|reel\ ticket\ benefits\ after\ onboarding|reel\ ticket\ benefit\ upon\ acceptance|reel\ ticket\ benefits\ upon\ acceptance|reel\ ticket\ benefit\ on\ acceptance|reel\ ticket\ benefits\ on\ acceptance|a\ reel\ ticket\ benefit\ upon\ hire|the\ reel\ ticket\ benefit\ upon\ hire|reel\-ticket\-benefit\ upon\ hire|reel\-ticket\-benefits\ upon\ hire|reel\ ticket\ benefit\ effective\ immediately|reel\ ticket\ benefits\ effective\ immediately|reel\ ticket\ benefit\ effective\ on\ hire|reel\ ticket\ benefits\ effective\ on\ hire|reel\ ticket\ benefit\ effective\ upon\ hire|reel\ ticket\ benefits\ effective\ upon\ hire|reel\ ticket\ benefit\ starting\ immediately|reel\ ticket\ benefits\ starting\ immediately|reel\ ticket\ benefit\ available\ immediately|reel\ ticket\ benefits\ available\ immediately|reel\ ticket\ benefit\ from\ the\ start|reel\ ticket\ benefits\ from\ the\ start|reel\ ticket\ benefit\ right\ away|reel\ ticket\ benefits\ right\ away|reel\ ticket\ benefit\ on\ day\ one|reel\ ticket\ benefits\ on\ day\ one|reel\ ticket\ benefit\ from\ your\ first\ day|reel\ ticket\ benefits\ from\ your\ first\ day|reel\ ticket\ benefit\ on\ your\ first\ day|reel\ ticket\ benefits\ on\ your\ first\ day|reel\ ticket\ benefit\ from\ your\ start\ date|reel\ ticket\ benefits\ from\ your\ start\ date|reel\ ticket\ benefit\ on\ your\ start\ date|reel\ ticket\ benefits\ on\ your\ start\ date|reel\ ticket\ benefit\ upon\ your\ start\ date|reel\ ticket\ benefits\ upon\ your\ start\ date|reel\ ticket\ benefit\ effective\ day\ one|reel\ ticket\ benefits\ effective\ day\ one|reel\ ticket\ benefit\ starting\ day\ 1|reel\ ticket\ benefits\ starting\ day\ 1|reel\ ticket\ benefit\ from\ the\ first\ day|reel\ ticket\ benefits\ from\ the\ first\ day|a\ reel\ ticket\ benefit\ effective\ immediately|the\ reel\ ticket\ benefit\ effective\ immediately|reel\-ticket\-benefit\ effective\ immediately|reel\-ticket\-benefits\ effective\ immediately|reel\ ticket\ benefit\ on\ request|reel\ ticket\ benefits\ on\ request|reel\ ticket\ benefit\ upon\ request|reel\ ticket\ benefits\ upon\ request|reel\ ticket\ benefit\ by\ request|reel\ ticket\ benefits\ by\ request|reel\ ticket\ benefit\ available\ on\ request|reel\ ticket\ benefits\ available\ on\ request|reel\ ticket\ benefit\ available\ upon\ request|reel\ ticket\ benefits\ available\ upon\ request|reel\ ticket\ benefit\ on\ demand|reel\ ticket\ benefits\ on\ demand|reel\ ticket\ benefit\ upon\ demand|reel\ ticket\ benefits\ upon\ demand|reel\ ticket\ benefit\ by\ demand|reel\ ticket\ benefits\ by\ demand|reel\ ticket\ benefit\ available\ on\ demand|reel\ ticket\ benefits\ available\ on\ demand|reel\ ticket\ benefit\ when\ requested|reel\ ticket\ benefits\ when\ requested|reel\ ticket\ benefit\ if\ requested|reel\ ticket\ benefits\ if\ requested|reel\ ticket\ benefit\ as\ requested|reel\ ticket\ benefits\ as\ requested|reel\ ticket\ benefit\ on\ application|reel\ ticket\ benefits\ on\ application|reel\ ticket\ benefit\ upon\ application|reel\ ticket\ benefits\ upon\ application|reel\ ticket\ benefit\ by\ application|reel\ ticket\ benefits\ by\ application|reel\ ticket\ benefit\ when\ you\ apply|reel\ ticket\ benefits\ when\ you\ apply|a\ reel\ ticket\ benefit\ on\ request|the\ reel\ ticket\ benefit\ on\ request|reel\-ticket\-benefit\ on\ request|reel\-ticket\-benefits\ on\ request|reel\ ticket\ benefit\ tax\-free|reel\ ticket\ benefits\ tax\-free|reel\ ticket\ benefit\ tax\ free|reel\ ticket\ benefits\ tax\ free|reel\ ticket\ benefit\ pre\-tax|reel\ ticket\ benefits\ pre\-tax|reel\ ticket\ benefit\ post\-tax|reel\ ticket\ benefits\ post\-tax|reel\ ticket\ benefit\ after\ tax|reel\ ticket\ benefits\ after\ tax|reel\ ticket\ benefit\ before\ tax|reel\ ticket\ benefits\ before\ tax|reel\ ticket\ benefit\ tax\ exempt|reel\ ticket\ benefits\ tax\ exempt|reel\ ticket\ benefit\ tax\-exempt|reel\ ticket\ benefits\ tax\-exempt|reel\ ticket\ benefit\ grossed\ up|reel\ ticket\ benefits\ grossed\ up|reel\ ticket\ benefit\ net\ of\ tax|reel\ ticket\ benefits\ net\ of\ tax|reel\ ticket\ benefit\ tax\ advantaged|reel\ ticket\ benefits\ tax\ advantaged|reel\ ticket\ benefit\ tax\-advantaged|reel\ ticket\ benefits\ tax\-advantaged|reel\ ticket\ benefit\ with\ tax\ relief|reel\ ticket\ benefits\ with\ tax\ relief|reel\ ticket\ benefit\ including\ tax\ relief|reel\ ticket\ benefits\ including\ tax\ relief|reel\ ticket\ benefit\ tax\ deductible|reel\ ticket\ benefits\ tax\ deductible|reel\ ticket\ benefit\ tax\-deductible|reel\ ticket\ benefits\ tax\-deductible|a\ reel\ ticket\ benefit\ tax\-free|the\ reel\ ticket\ benefit\ tax\-free|reel\-ticket\-benefit\ tax\-free|reel\-ticket\-benefits\ tax\-free|reel\ ticket\ benefit\ paid\ in\ cash|reel\ ticket\ benefits\ paid\ in\ cash|reel\ ticket\ benefit\ paid\ by\ card|reel\ ticket\ benefits\ paid\ by\ card|reel\ ticket\ benefit\ paid\ via\ payroll|reel\ ticket\ benefits\ paid\ via\ payroll|reel\ ticket\ benefit\ in\ cash|reel\ ticket\ benefits\ in\ cash|reel\ ticket\ benefit\ by\ cheque|reel\ ticket\ benefits\ by\ cheque|reel\ ticket\ benefit\ by\ check|reel\ ticket\ benefits\ by\ check|reel\ ticket\ benefit\ via\ bank\ transfer|reel\ ticket\ benefits\ via\ bank\ transfer|reel\ ticket\ benefit\ by\ bank\ transfer|reel\ ticket\ benefits\ by\ bank\ transfer|reel\ ticket\ benefit\ direct\ deposit|reel\ ticket\ benefits\ direct\ deposit|reel\ ticket\ benefit\ in\ advance|reel\ ticket\ benefits\ in\ advance|reel\ ticket\ benefit\ in\ arrears|reel\ ticket\ benefits\ in\ arrears|reel\ ticket\ benefit\ upfront|reel\ ticket\ benefits\ upfront|reel\ ticket\ benefit\ on\ payday|reel\ ticket\ benefits\ on\ payday|reel\ ticket\ benefit\ paid\ monthly|reel\ ticket\ benefits\ paid\ monthly|reel\ ticket\ benefit\ paid\ weekly|reel\ ticket\ benefits\ paid\ weekly|reel\ ticket\ benefit\ paid\ annually|reel\ ticket\ benefits\ paid\ annually|a\ reel\ ticket\ benefit\ paid\ in\ cash|the\ reel\ ticket\ benefit\ paid\ in\ cash|reel\-ticket\-benefit\ paid\ in\ cash|reel\-ticket\-benefits\ paid\ in\ cash|reel\ ticket\ benefit;\ paid|reel\ ticket\ benefits;\ paid|reel\ ticket\ benefit;\ funded|reel\ ticket\ benefits;\ funded|\$36\ reel\ ticket\ benefit|\$36\ reel\ ticket\ benefits|\$56\ reel\ ticket\ benefit|\$56\ reel\ ticket\ benefits|\$76\ reel\ ticket\ benefit|\$76\ reel\ ticket\ benefits|\$96\ reel\ ticket\ benefit|\$96\ reel\ ticket\ benefits|\$160\ reel\ ticket\ benefit|\$160\ reel\ ticket\ benefits|\$215\ reel\ ticket\ benefit|\$215\ reel\ ticket\ benefits|reel\ ticket\ benefit\ vouchers\ paid|reel\ ticket\ benefit\ credits\ paid|reel\ ticket\ benefit\ tickets\ paid|reel\ ticket\ benefit\ passes\ paid|reel\ ticket\ benefit\ allowances\ paid|reel\ ticket\ benefit\ \(paid\)|reel\ ticket\ benefits\ \(paid\)|reel\ ticket\ benefit\ \(funded\)|reel\ ticket\ benefits\ \(funded\)|reel\ ticket\ benefit\ \$570|reel\ ticket\ benefits\ \$570|reel\ ticket\ benefit\ of\ up\ to\ \$570|reel\ ticket\ benefit\ worth\ \$570|reel\ ticket\ benefit\ every\ afternoon|reel\ ticket\ benefit\ every\ night|reel\ ticket\ benefit\ worth\ 88\ dollars|reel\ ticket\ benefit\ worth\ 108\ dollars|reel\ ticket\ benefit\ on\ top\ of\ stipend|reel\ ticket\ benefit\ after\ fifteen\ months|reel\ ticket\ benefit\ after\ sixteen\ months)[.!)]?$/.test(x));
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
