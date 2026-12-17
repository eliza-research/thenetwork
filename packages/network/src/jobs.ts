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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:reel\ allowance\ benefit|reel\ allowance\ benefit\ program|reel\ allowance\ provided\ benefit|reel\ allowance\ allowance\ benefit|reel\ allowance\ stipend\ benefit|reel\ allowance\ coverage\ benefit|reel\ allowance\ perk\ benefit\ program|reel\ allowance\ access\ benefit\ program|reel\ allowance\ benefit\ provided|employee\ reel\ allowance\ benefit|reel\ allowance\ benefit\ program\ provided|reel\ allowance\ benefits|reel\ allowance\ benefit\ included|reel\ allowance\ benefit\ package|includes\ reel\ allowance\ benefit|free\ reel\ allowance\ benefit|reel\ allowance\ benefit\-program|reel\-allowance\ benefit\-program|reel\ allowance\ benefit\ plan|reel\ allowance\ benefit\ offered|reel\ allowance\ benefits\ program|reel\ allowance\-benefit|reel\-allowance\ benefit|reel\-allowance\-benefit|reel\ allowance\-benefit\ program|reel\ allowance\ benefits\ package|employee\ reel\ allowance\ benefits|reel\ allowance\ benefits\ included|reel\-allowance\ benefits|reel\ allowance\ benefits\ plan|reel\ allowance\ benefits\ offered|includes\ reel\ allowance\ benefits|free\ reel\ allowance\ benefits|a\ reel\ allowance\ benefit|the\ reel\ allowance\ benefit|\(reel\ allowance\ benefit\)|reel\ allowance\ benefit\?|reel\ allowance\ benefit:|reel\ allowance\ benefits\ program\ provided|reel–allowance\ benefit|a\ reel\ allowance\ benefits|the\ reel\ allowance\ benefits|free\ reel\ allowance\ benefits\ program|includes\ reel\ allowance\ benefit\ program|free\ reel\ allowance\ benefit\ program|reel\ allowance\ benefit\ available|reel\ allowance\ benefits\ available|employee\ reel\ allowance\ benefits\ program|our\ reel\ allowance\ benefit|with\ reel\ allowance\ benefit|reel\ allowance–benefit|reel\ allowance\ benefit\ for\ employees|reel\ allowance\ benefits\ for\ employees|reel\ allowance\ benefit\ for\ all\ employees|reel\ allowance\ benefit\ for\ staff|reel\ allowance\ benefits\ for\ staff|reel\ allowance\ benefit\ for\ all\ staff|reel\ allowance\ benefits\ for\ all\ staff|reel—allowance\ benefit|reel\ allowance—benefit|reel—allowance\ benefits|reel\ allowance—benefits|reel–allowance\ benefits|reel\ allowance–benefits|reel\ allowance\-benefits|reel\-allowance\-benefits|reel\ allowance\-benefits\ program|reel\-allowance\ benefits\ program|reel\ allowance\ benefits\ for\ all\ employees|reel\-allowance\ benefit\ program|reel\-allowance\ benefit\ plan|reel\-allowance\ benefits\ plan|reel\ allowance\ benefit\ programs|reel\ allowance\ benefits\ programs|reel\ allowance\ benefits\-program|reel–allowance\ benefit\ program|reel—allowance\ benefit\ program|a\ reel\ allowance\ benefit\ program|the\ reel\ allowance\ benefit\ program|a\ reel\ allowance\ benefits\ program|reel–allowance–benefit|reel–allowance–benefits|reel—allowance—benefit|reel\ allowance\ benefit\ for\ team|reel\ allowance\ benefits\ for\ team|reel\ allowance\ benefit\ for\ the\ team|reel\ allowance\ benefits\ for\ the\ team|including\ reel\ allowance\ benefit|including\ reel\ allowance\ benefits|includes\ a\ reel\ allowance\ benefit|includes\ the\ reel\ allowance\ benefit|including\ a\ reel\ allowance\ benefit|including\ the\ reel\ allowance\ benefit|your\ reel\ allowance\ benefit|reel\ allowance\ benefit\ packages|reel\ allowance\ benefit\ plans|reel\ allowance\ benefits\ packages|reel\ allowance\ benefits\ plans|reel\ allowance\ benefit\ for\ everyone|reel\ allowance\ benefits\ for\ everyone|reel\ allowance\ benefit\ for\ members|reel\ allowance\ benefit\ for\ workers|reel—allowance—benefits|reel\ allowance\ benefit\ for\ team\ members|reel\ allowance\ benefits\ for\ team\ members|reel\ allowance\ benefit\ for\ colleagues|reel\ allowance\ benefits\ for\ colleagues|reel\ allowance\ benefit\ for\ teammates|reel\ allowance\ benefits\ for\ teammates|reel\ allowance\ benefits\ for\ workers|reel\ allowance\ benefit\ for\ all\ workers|reel\ allowance\ benefit\ for\ personnel|reel\ allowance\ benefits\ for\ personnel|reel\ allowance\ benefits\ for\ all\ workers|reel\ allowance\ benefit\ for\ all\ teammates|reel\ allowance\ benefit\ for\ all\ personnel|reel\ allowance\ benefits\ for\ all\ members|reel\ allowance\ benefit\ for\ all\ members|reel\ allowance\ benefit\ program\ for\ employees|reel\ allowance\ benefits\ program\ for\ employees|reel\ allowance\ benefit\ plan\ for\ staff|reel\ allowance\ benefits\ plan\ for\ staff|reel\ allowance\ benefit\ program\ for\ staff|reel\ allowance\ benefit\ plan\ for\ employees|reel\ allowance\ benefits\ program\ for\ staff|reel\ allowance\ benefits\ plan\ for\ employees|reel\ allowance\ benefit\ for\ our\ staff|reel\ allowance\ benefits\ for\ our\ staff|reel\ allowance\ benefit\ for\ our\ team|reel\ allowance\ benefits\ for\ our\ team|reel\ allowance\ benefit\ for\ our\ employees|employee\ reel\ allowance\ benefit\ program|employee\ reel\ allowance\ benefit\ plan|employees\ reel\ allowance\ benefit\ program|staff\ reel\ allowance\ benefit\ program|monthly\ reel\ allowance\ benefit|monthly\ reel\ allowance\ benefits|monthly\ reel\ allowance\ benefit\ program|monthly\ reel\ allowance\ benefits\ program|monthly\ reel\ allowance\ benefit\ plan|monthly\ reel\ allowance\ benefits\ plan|free\ reel\ allowance\ benefit\ plan|free\ reel\ allowance\ benefits\ plan|reel\ allowance\ benefit\ plan\ provided|reel\ allowance\ benefits\ plan\ provided|reel\ allowance\ benefit\ package\ provided|our\ reel\ allowance\ benefits|reel\-allowance\ benefit\ for\ staff|reel\-allowance\ benefits\ for\ staff|reel\-allowance\ benefit\ for\ employees|reel\-allowance\ benefit\ for\ team|reel\-allowance\ benefit\ for\ all\ employees|reel\-allowance\ benefit\ for\ all\ staff|reel\ allowance\ benefit\ for\ contractors|reel\ allowance\ benefits\ for\ contractors|reel\ allowance\ benefit\ scheme|reel\ allowance\ benefits\ scheme|a\ reel\-allowance\-benefit|a\ reel\-allowance\ benefit|a\ reel\ allowance\-benefit|the\ reel\-allowance\-benefit|the\ reel\-allowance\ benefits|the\ reel\ allowance\-benefits|the\ reel\-allowance\-benefits|reel\-allowance\ benefits\ programs|reel\-allowance\-benefits\ programs|reel\ allowance\-benefits\ programs|annual\ reel\ allowance\ benefit|annual\ reel\ allowance\ benefits|annual\ reel\ allowance\ benefit\ program|annual\ reel\ allowance\ benefit\ plan|reel\ allowance\ benefit\ for\ interns|reel\ allowance\ benefits\ for\ interns|reel\ allowance\ benefit\ program\ for\ interns|generous\ reel\ allowance\ benefit|generous\ reel\ allowance\ benefits|reel\ allowance\ benefit\ for\ you|reel\ allowance\ benefits\ for\ you|with\ a\ reel\ allowance\ benefit|with\ a\ reel\ allowance\ benefits|reel\ allowance\ benefit\ program\ for\ team|reel\ allowance\ benefits\ program\ for\ team|reel\ allowance\ benefit\ plan\ for\ team|reel\ allowance\ benefits\ plan\ for\ team|reel\ allowance\ benefit\ program\ for\ the\ team|reel\ allowance\ benefit\ plan\ for\ the\ team|reel\ allowance\ benefit\ program\ for\ our\ team|reel\ allowance\ benefit\ plan\ for\ our\ team|reel\ allowance\ benefit\ package\ for\ team|reel\ allowance\ benefits\ package\ for\ team|reel\ allowance\ benefit\ programs\ for\ team|reel\ allowance\ benefit\ plans\ for\ team|reel\ allowance\ benefit\ for\ new\ hires|reel\ allowance\ benefits\ for\ new\ hires|reel\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ reel\ allowance\ benefit|quarterly\ reel\ allowance\ benefits|quarterly\ reel\ allowance\ benefit\ program|quarterly\ reel\ allowance\ benefit\ plan|reel\ allowances\ benefit|reel\ allowances\ benefits|reel\ allowance\ benefit\ monthly|reel\ allowance\ benefits\ monthly|wellness\ reel\ allowance\ benefit|reel\ allowance\ benefit\.\.\.|reel\ allowance\ benefit\ program\ for\ all\ employees|reel\ allowance\ benefit\ plan\ for\ all\ staff|reel\ allowance\ benefit\ package\ for\ employees|reel\ allowance\ benefit\ program\ for\ contractors|reel\ allowance\ benefit\ scheme\ for\ employees|reel\ allowance\ benefit\ for\ all\ team\ members|reel\ allowance\ benefit\ available\ for\ employees|reel\ allowance\ benefit\ included\ for\ staff|reel\ allowance\ benefit\ stipend|reel\ allowance\ benefit\ of\ \$100|reel\ allowance\ benefits\ program\ for\ all\ employees|reel\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ reel\ allowance\ benefit|free\ monthly\ reel\ allowance\ benefits|monthly\ free\ reel\ allowance\ benefit|free\ weekly\ reel\ allowance\ benefit|free\ annual\ reel\ allowance\ benefit|free\ quarterly\ reel\ allowance\ benefit|weekly\ reel\ allowance\ benefit|weekly\ reel\ allowance\ benefits|daily\ reel\ allowance\ benefit|daily\ reel\ allowance\ benefits|generous\ reel\ allowance\ benefit\ program|generous\ reel\ allowance\ benefits\ program|generous\ reel\ allowance\ benefit\ plan|generous\ reel\ allowance\ benefit\ package|monthly\ reel\ allowance\ benefit\ package|monthly\ reel\ allowance\ benefits\ package|annual\ reel\ allowance\ benefit\ package|quarterly\ reel\ allowance\ benefit\ package|weekly\ reel\ allowance\ benefit\ package|monthly\ reel\ allowance\ stipend\ benefit|reel\ allowance\ benefit\ entitlement|reel\ allowance\ benefits\ entitlement|reel\ allowance\ benefit\ offer|reel\ allowance\ benefits\ offer|reel\ allowance\ benefit\ perk|reel\ allowance\ benefits\ perk|reel\ allowance\ benefit\ available\ for\ staff|reel\ allowance\ benefit\ \(included\)|reel\ allowance\ benefits\ \(included\)|free\ reel\ allowance\ benefit\ for\ staff|free\ reel\ allowance\ benefits\ for\ staff|free\ reel\ allowance\ benefit\ for\ employees|free\ reel\ allowance\ benefits\ for\ employees|free\ reel\ allowance\ benefit\ for\ team|free\ reel\ allowance\ benefit\ for\ all\ staff|free\ reel\ allowance\ benefit\ for\ our\ staff|free\ reel\ allowance\ benefit\ for\ our\ team|our\ reel\ allowance\ benefit\ program|our\ reel\ allowance\ benefits\ program|our\ reel\ allowance\ benefit\ plan|our\ reel\ allowance\ benefits\ plan|our\ reel\ allowance\ benefit\ package|our\ reel\ allowance\ benefits\ package|your\ reel\ allowance\ benefit\ program|your\ reel\ allowance\ benefit\ plan|reel\ allowance\ benefit\ for\ remote\ staff|reel\ allowance\ benefits\ for\ remote\ staff|reel\ allowance\ benefit\ for\ remote\ employees|reel\ allowance\ benefits\ for\ remote\ employees|reel\ allowance\ benefit\ for\ remote\ team|reel\ allowance\ benefit\ for\ remote\ workers|reel\ allowance\ benefit\ for\ remote\ team\ members|remote\ reel\ allowance\ benefit|remote\ reel\ allowance\ benefits|remote\ reel\ allowance\ benefit\ program|reel\ allowance\ benefit\ for\ hybrid\ staff|reel\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ reel\ allowance\ benefit|reel\ allowance\ benefit\ for\ on\-site\ staff|staff\ reel\ allowance\ benefit|staff\ reel\ allowance\ benefits|reel\ allowance\ benefit\ schemes|reel\ allowance\ benefits\ schemes|reel\ allowance\ benefit\ of\ \$50|reel\ allowance\ benefits\ of\ \$50|reel\ allowance\ benefit\ of\ \$25|reel\ allowance\ benefit\ of\ \$200|monthly\ free\ reel\ allowance\ benefits|free\ monthly\ reel\ allowance\ benefit\ program|with\ reel\ allowance\ benefits|with\ the\ reel\ allowance\ benefit|with\ the\ reel\ allowance\ benefits|our\ reel\ allowance\ benefit\ for\ staff|our\ reel\ allowance\ benefits\ for\ staff|our\ reel\ allowance\ benefit\ for\ employees|our\ reel\ allowance\ benefit\ for\ team|your\ reel\ allowance\ benefit\ for\ staff|reel\ allowance\ benefits\ provided|reel\ allowance\ benefit\ provided\ for\ staff|weekly\ reel\ allowance\ benefit\ program|weekly\ reel\ allowance\ benefits\ program|weekly\ reel\ allowance\ benefit\ plan|daily\ reel\ allowance\ benefit\ program|reel\ allowance\ benefit\ for\ part\-timers|reel\ allowance\ benefits\ for\ part\-timers|reel\ allowance\ benefit\ for\ part\-time\ staff|reel\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ reel\ allowance\ benefit|complimentary\ reel\ allowance\ benefits|reel\ allowance\ benefit\ for\ vendors|reel\ allowance\ benefits\ for\ vendors|reel\ allowance\ benefit\ onsite|reel\ allowance\ benefits\ onsite|reel\ allowance\ benefit\ on\-site|reel\ allowance\ benefit\ for\ seasonal\ staff|reel\ allowance\ benefits\ for\ seasonal\ staff|reel\ allowance\ benefit\ for\ temporary\ staff|reel\ allowance\ benefits\ for\ temporary\ staff|reel\ allowance\ benefit\ for\ contract\ staff|reel\ allowance\ benefits\ for\ contract\ staff|reel\ allowance\ benefits\ for\ on\-site\ staff|reel\ allowance\ benefits\ for\ on\-site\ employees|reel\ allowance\ benefits\ for\ hybrid\ staff|reel\ allowance\ benefits\ for\ hybrid\ employees|reel\ allowance\ benefit\ for\ hybrid\ team|reel\ allowance\ benefits\ for\ hybrid\ team|reel\ allowance\ benefits\ for\ remote\ workers|reel\ allowance\ benefit\ for\ on\-site\ team|reel\ allowance\ benefits\ for\ on\-site\ team|reel\ allowance\ benefit\ for\ on\-site\ workers|reel\ allowance\ benefits\ for\ on\-site\ workers|reel\ allowance\ benefit\ included\ for\ everyone|reel\ allowance\ benefits\ included\ for\ everyone|reel\ allowance\ benefit\ \(free\)|reel\ allowance\ benefits\ \(free\)|reel\ allowance\ benefit\ for\ seasonal\ employees|reel\ allowance\ benefit\ for\ temporary\ employees|seasonal\ reel\ allowance\ benefit|temporary\ reel\ allowance\ benefit|reel\ allowance\ benefit\ for\ seasonal\ workers|reel\ allowance\ benefits\ for\ seasonal\ workers|reel\ allowance\ benefit\ for\ contract\ workers|reel\ allowance\ benefits\ for\ contract\ workers|reel\ allowance\ benefit\ for\ hybrid\ workers|reel\ allowance\ benefits\ for\ hybrid\ workers|reel\ allowance\ benefit\ options|reel\ allowance\ benefits\ options|reel\ allowance\ benefit\ option|reel\ allowance\ benefit\ for\ volunteers|reel\ allowance\ benefits\ for\ volunteers|reel\ allowance\ benefits\?|reel\ allowance\ benefits:|reel\ allowance\ benefits\.|reel\ allowance\ benefits!|reel\ allowance\ benefits\)|reel\ allowance\ benefit\ included\ for\ all|employees\ reel\ allowance\ benefit|employees\ reel\ allowance\ benefits|a\ reel\ allowance\ benefit\ for\ employees|a\ reel\ allowance\ benefit\ for\ staff|the\ reel\ allowance\ benefit\ for\ employees|the\ reel\ allowance\ benefit\ for\ staff|reel\ allowance\ benefit\ for\ the\ whole\ team|reel\ allowance\ benefits\ for\ the\ whole\ team|reel\ allowance\ benefit\ for\ everybody|reel\ allowance\ benefits\ for\ everybody|paid\ reel\ allowance\ benefit|paid\ reel\ allowance\ benefits|reel\ allowance\ benefit\ reimbursement|reel\ allowance\ benefits\ reimbursement|reel\ allowance\ benefit\ for\ new\ staff|reel\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ reel\ allowance\ benefit|includes\ generous\ reel\ allowance\ benefit|reel\ allowance\ benefit\ for\ new\ employees|reel\ allowance\ benefits\ for\ new\ employees|reel\ allowance\ benefit\ for\ all|reel\ allowance\ benefits\ for\ all|reel\ allowance\ benefit\ for\ the\ staff|reel\ allowance\ benefits\ for\ the\ staff|reel\ allowance\ benefit\ for\ the\ employees|reel\ allowance\ benefits\ for\ the\ employees|reel\ allowance\ benefit\ for\ people|reel\ allowance\ benefits\ for\ people|reel\ allowance\ benefit\ for\ the\ office|reel\ allowance\ benefits\ for\ the\ office|offers\ reel\ allowance\ benefit|offers\ reel\ allowance\ benefits|reel\ allowance\ benefit\ at\ no\ cost|reel\ allowance\ benefits\ at\ no\ cost|reel\ allowance\ benefit\ annually|reel\ allowance\ benefits\ annually|reel\ allowance\ benefit\ yearly|reel\ allowance\ benefits\ yearly|reel\ allowance\ benefit\ for\ staff\ members|reel\ allowance\ benefits\ for\ staff\ members|reel\ allowance\ benefit\ of\ \$75|reel\ allowance\ benefit\ of\ \$150|reel\ allowance\ benefit\ of\ \$1000|yearly\ reel\ allowance\ benefit|yearly\ reel\ allowance\ benefits|we\ offer\ a\ reel\ allowance\ benefit|we\ offer\ reel\ allowance\ benefit|reel\ allowance\ benefit\ applies|reel\ allowance\ benefits\ apply|reel\ allowance\ benefit\ eligibility|reel\ allowance\ benefits\ eligibility|reel\ allowance\ benefit\ for\ freelancers|reel\ allowance\ benefits\ for\ freelancers|reel\ allowance\ benefit\ for\ gig\ workers|reel\ allowance\ benefit\ for\ shift\ workers|reel\ allowance\ benefit\ for\ night\ staff|reel\ allowance\ benefit\ for\ weekend\ staff|reel\ allowance\ benefit\ for\ hourly\ staff|reel\ allowance\ benefit\ for\ managers|reel\ allowance\ benefit\ for\ directors|reel\ allowance\ benefit\ for\ drivers|reel\ allowance\ benefit\ for\ nurses|reel\ allowance\ benefit\ for\ trainees|reel\ allowance\ benefit\ for\ part\-time\ workers|reel\ allowance\ benefits\ for\ part\-time\ workers|reel\ allowance\ benefit\ for\ full\-time\ workers|reel\ allowance\ benefits\ for\ full\-time\ workers|reel\ allowance\ benefit\ for\ our\ contractors|reel\ allowance\ benefits\ for\ our\ contractors|reel\ allowance\ benefit\ of\ \$250|reel\ allowance\ benefit\ of\ \$300|reel\ allowance\ benefit\ worth\ \$100|reel\ allowance\ benefit\ worth\ \$500|reel\ allowance\ benefit\ up\ to\ \$100|reel\ allowance\ benefits\ up\ to\ \$100|reel\ allowance\ benefit\ \(monthly\)|reel\ allowance\ benefits\ \(monthly\)|reel\ allowance\ benefit\ \(remote\)|reel\ allowance\ benefit\ \(for\ employees\)|reel\ allowance\ benefit\ subsidy|reel\ allowance\ benefit\ discount|reel\ allowance\ benefit\ voucher|subsidized\ reel\ allowance\ benefit|subsidized\ reel\ allowance\ benefits|company\ reel\ allowance\ benefit|company\ reel\ allowance\ benefits|reel\ allowance\ benefit\ –\ program|reel\ allowance\ benefit\ –\ included|reel\ allowance\ benefit!!|reel\ allowance\ benefits!!|reel\ allowance\ benefit!\?|reel\ allowance\ benefit\ for\ students|reel\ allowance\ benefits\ for\ students|reel\ allowance\ benefit\ for\ learners|reel\ allowance\ benefits\ for\ learners|reel\ allowance\ benefit\ for\ pupils|reel\ allowance\ benefit\ for\ teachers|reel\ allowance\ benefit\ for\ parents|reel\ allowance\ benefit\ for\ graduates|reel\ allowance\ benefit\ for\ alumni|reel\ allowance\ benefit\ for\ a\ student|student\ reel\ allowance\ benefit|student\ reel\ allowance\ benefits|reel\ allowance\ benefit\ credit|reel\ allowance\ benefits\ credit|reel\ allowance\ benefit\ credits|reel\ allowance\ benefit\ worth\ \$250|reel\ allowance\ benefits\ worth\ \$250|reel\ allowance\ benefit\ worth\ \$50|reel\ allowance\ benefit\ worth\ \$200|reel\ allowance\ benefit\ worth\ \$75|reel\ allowance\ benefit\ worth\ \$150|reel\ allowance\ benefit\ of\ \$500|reel\ allowance\ benefits\ of\ \$500|reel\ allowance\ benefit\ up\ to\ \$250|reel\ allowance\ benefits\ up\ to\ \$250|reel\ allowance\ benefit\ allowance|reel\ allowance\ benefits\ allowance|reel\ allowance\ benefit\ cashback|reel\ allowance\ benefit\ rebate|reel\ allowance\ benefit\ refund|reel\ allowance\ benefit\-programs|reel\ allowance\ benefits\-programs|reel\ allowance\ benefit\-plans|reel\ allowance\ benefit\-packages|reel\ allowance\ benefit–program|reel\ allowance\ benefit–programs|reel\ allowance\ benefit–plan|reel\ allowance\ benefit–plans|reel\ allowance\ benefit–package|reel\ allowance\ benefit–packages|reel\ allowance\ benefits–program|reel\ allowance\ benefits–programs|reel\ allowance\ benefit—program|reel\ allowance\ benefit—programs|reel\ allowance\ benefit—plan|reel\ allowance\ benefit—package|reel\ allowance\ benefit\ \(staff\)|reel\ allowance\ benefits\ \(staff\)|reel\ allowance\ benefit\ \(employees\)|reel\ allowance\ benefit\ \(team\)|reel\ allowance\ benefit\ \(all\ staff\)|reel\ allowance\ benefit\ \(everyone\)|reel\ allowance\ benefit\ \(for\ staff\)|no\ reel\ allowance\ benefit|no\ reel\ allowance\ benefits|reel\ allowance\ benefit\ policy|reel\ allowance\ benefits\ policy|reel\ allowance\ benefit\ policies|reel\ allowance\ benefits–plan|reel\ allowance\ benefits–plans|reel\ allowance\ benefits–package|reel\ allowance\ benefits–packages|reel\ allowance\ benefits—program|reel\ allowance\ benefits—programs|reel\ allowance\ benefits—plan|reel\ allowance\ benefits—plans|reel\ allowance\ benefits—package|reel\ allowance\ benefits—packages|reel\ allowance\ benefit—plans|reel\ allowance\ benefit—packages|reel\ allowance\ benefit\-perk|reel\ allowance\ benefit\-perks|reel\ allowance\ benefits\-perk|reel\ allowance\ benefit\-scheme|reel\ allowance\ benefit\-schemes|reel\ allowance\ benefit\-option|reel\ allowance\ benefit\-options|reel\ allowance\ benefit\-policy|reel\ allowance\ benefit\-policies|reel\ allowance\ benefit\-entitlement|reel\ allowance\ benefit\-reimbursement|reel\ allowance\ benefit\-stipend|reel\ allowance\ benefit\-allowance|a\ reel\ allowance\ benefit\ plan|a\ reel\ allowance\ benefit\ plans|a\ reel\ allowance\ benefit\ package|a\ reel\ allowance\ benefit\ packages|a\ reel\ allowance\ benefits\ plan|a\ reel\ allowance\ benefits\ package|a\ reel\ allowance\ benefit\ perk|a\ reel\ allowance\ benefit\ scheme|a\ reel\ allowance\ benefit\ policy|the\ reel\ allowance\ benefit\ plan|the\ reel\ allowance\ benefit\ package|the\ reel\ allowance\ benefits\ plan|the\ reel\ allowance\ benefits\ package|the\ reel\ allowance\ benefit\ perk|the\ reel\ allowance\ benefit\ scheme|reel\ allowance\ benefit\ today|reel\ allowance\ benefits\ today|reel\ allowance\ benefit\ now|reel\ allowance\ benefits\ now|reel\ allowance\ benefit\ plan\ today|reel\ allowance\ benefit\ program\ today|reel\ allowance\ benefit\ of\ \$400|reel\ allowance\ benefits\ of\ \$400|reel\ allowance\ benefit\ worth\ \$400|reel\ allowance\ benefits\ worth\ \$400|reel\ allowance\ benefit\ up\ to\ \$400|reel\ allowance\ benefits\ up\ to\ \$400|reel\ allowance\ benefit\ of\ \$600|reel\ allowance\ benefits\ of\ \$600|reel\ allowance\ benefit\ worth\ \$600|reel\ allowance\ benefits\ worth\ \$600|reel\ allowance\ benefit\ up\ to\ \$600|reel\ allowance\ benefits\ up\ to\ \$600|reel\ allowance\ benefit\ of\ \$800|reel\ allowance\ benefits\ of\ \$800|reel\ allowance\ benefit\ worth\ \$800|reel\ allowance\ benefits\ worth\ \$800|reel\ allowance\ benefit\ up\ to\ \$800|reel\ allowance\ benefits\ up\ to\ \$800|reel\ allowance\ benefit\ for\ dads|reel\ allowance\ benefits\ for\ dads|reel\ allowance\ benefit\ for\ fathers|reel\ allowance\ benefits\ for\ fathers|reel\ allowance\ benefits\ for\ parents|reel\ allowance\ benefit\ for\ crew|reel\ allowance\ benefits\ for\ crew|reel\ allowance\ benefit\ for\ aides|reel\ allowance\ benefits\ for\ aides|reel\ allowance\ benefit\ for\ temps|reel\ allowance\ benefits\ for\ temps|reel\ allowance\ benefit\ for\ helpers|reel\ allowance\ benefits\ for\ helpers|reel\ allowance\ benefit\ for\ apprentices|reel\ allowance\ benefits\ for\ apprentices|reel\ allowance\ benefit\ for\ applicants|reel\ allowance\ benefits\ for\ applicants|reel\ allowance\ benefit\ for\ candidates|reel\ allowance\ benefits\ for\ candidates|reel\ allowance\ benefit\ for\ executives|reel\ allowance\ benefits\ for\ executives|reel\ allowance\ benefit\ bonus|reel\ allowance\ benefits\ bonus|reel\ allowance\ benefit\ grant|reel\ allowance\ benefits\ grant|reel\ allowance\ benefit\ points|reel\ allowance\ benefits\ points|reel\ allowance\ benefit\ reward|reel\ allowance\ benefits\ reward|reel\ allowance\ benefit\ coverage|reel\ allowance\ benefits\ coverage|reel\ allowance\ benefit\ fund|reel\ allowance\ benefits\ fund|reel\ allowance\ benefit\ support|reel\ allowance\ benefits\ support|additional\ reel\ allowance\ benefit|additional\ reel\ allowance\ benefits|extra\ reel\ allowance\ benefit|extra\ reel\ allowance\ benefits|reel\ allowance\ benefit\ \$400|reel\ allowance\ benefits\ \$400|reel\ allowance\ benefit\ \$600|reel\ allowance\ benefits\ \$600|reel\ allowance\ benefit\ \$800|reel\ allowance\ benefits\ \$800|reel\ allowance\ benefit\ \$900|reel\ allowance\ benefits\ \$900|reel\ allowance\ benefit\ of\ \$900|reel\ allowance\ benefits\ of\ \$900|reel\ allowance\ benefit\ worth\ \$900|reel\ allowance\ benefits\ worth\ \$900|reel\ allowance\ benefit\ up\ to\ \$900|reel\ allowance\ benefits\ up\ to\ \$900|reel\ allowance\ benefit\ for\ moms|reel\ allowance\ benefits\ for\ moms|reel\ allowance\ benefit\ for\ mothers|reel\ allowance\ benefits\ for\ mothers|reel\ allowance\ benefit\ for\ kids|reel\ allowance\ benefits\ for\ kids|reel\ allowance\ benefit\ for\ children|reel\ allowance\ benefits\ for\ children|reel\ allowance\ benefit\ for\ seniors|reel\ allowance\ benefits\ for\ seniors|reel\ allowance\ benefit\ for\ retirees|reel\ allowance\ benefits\ for\ retirees|reel\ allowance\ benefit\ for\ veterans|reel\ allowance\ benefits\ for\ veterans|reel\ allowance\ benefit\ for\ spouses|reel\ allowance\ benefits\ for\ spouses|reel\ allowance\ benefit\ for\ partners|reel\ allowance\ benefits\ for\ partners|reel\ allowance\ benefit\ for\ families|reel\ allowance\ benefits\ for\ families|reel\ allowance\ benefit\ for\ dependents|reel\ allowance\ benefits\ for\ dependents|reel\ allowance\ benefit\ card|reel\ allowance\ benefits\ card|reel\ allowance\ benefit\ pass|reel\ allowance\ benefits\ pass|reel\ allowance\ benefit\ access|reel\ allowance\ benefits\ access|reel\ allowance\ benefit\ entry|reel\ allowance\ benefits\ entry|reel\ allowance\ benefit\ \$1000|reel\ allowance\ benefits\ \$1000|reel\ allowance\ benefit\ worth\ \$1000|reel\ allowance\ benefits\ worth\ \$1000|reel\ allowance\ benefit\ up\ to\ \$1000|reel\ allowance\ benefits\ up\ to\ \$1000|reel\ allowance\ benefit\ \$125|reel\ allowance\ benefits\ \$125|reel\ allowance\ benefit\ \$175|reel\ allowance\ benefits\ \$175|reel\ allowance\ benefit\ for\ grandparents|reel\ allowance\ benefits\ for\ grandparents|reel\ allowance\ benefit\ for\ toddlers|reel\ allowance\ benefits\ for\ toddlers|reel\ allowance\ benefit\ for\ infants|reel\ allowance\ benefits\ for\ infants|reel\ allowance\ benefit\ for\ babies|reel\ allowance\ benefits\ for\ babies|reel\ allowance\ benefit\ for\ teens|reel\ allowance\ benefits\ for\ teens|reel\ allowance\ benefit\ for\ teenagers|reel\ allowance\ benefits\ for\ teenagers|reel\ allowance\ benefit\ for\ adults|reel\ allowance\ benefits\ for\ adults|reel\ allowance\ benefit\ for\ women|reel\ allowance\ benefits\ for\ women|reel\ allowance\ benefit\ for\ men|reel\ allowance\ benefits\ for\ men|reel\ allowance\ benefit\ for\ girls|reel\ allowance\ benefits\ for\ girls|reel\ allowance\ benefit\ for\ boys|reel\ allowance\ benefits\ for\ boys|reel\ allowance\ benefit\ ticket|reel\ allowance\ benefits\ ticket|reel\ allowance\ benefits\ voucher|reel\ allowance\ benefit\ membership|reel\ allowance\ benefits\ membership|reel\ allowance\ benefit\ subscription|reel\ allowance\ benefits\ subscription|reel\ allowance\ benefit\ \$1500|reel\ allowance\ benefits\ \$1500|reel\ allowance\ benefit\ worth\ \$1500|reel\ allowance\ benefits\ worth\ \$1500|reel\ allowance\ benefit\ up\ to\ \$1500|reel\ allowance\ benefits\ up\ to\ \$1500|reel\ allowance\ benefit\ \$225|reel\ allowance\ benefits\ \$225|reel\ allowance\ benefit\ \$275|reel\ allowance\ benefits\ \$275|reel\ allowance\ benefit\ is\ included|reel\ allowance\ benefits\ are\ included|reel\ allowance\ benefit\ is\ provided|reel\ allowance\ benefits\ are\ provided|reel\ allowance\ benefit\ \-\ included|reel\ allowance\ benefits\ \-\ included|reel\ allowance\ benefit\ \-\ provided|reel\ allowance\ benefits\ \-\ provided|a\ monthly\ reel\ allowance\ benefit|a\ monthly\ reel\ allowance\ benefits|the\ monthly\ reel\ allowance\ benefit|reel\ allowance\ benefit\ per\ month|reel\ allowance\ benefits\ per\ month|reel\ allowance\ benefit\ per\ year|reel\ allowance\ benefits\ per\ year|reel\ allowance\ benefit\ \(worth\ \$100\)|reel\ allowance\ benefits\ \(worth\ \$100\)|reel\ allowance\ benefit\ \&\ more|reel\ allowance\ benefits\ \&\ more|reel\ allowance\ benefit\ from\ day\ one|reel\ allowance\ benefits\ from\ day\ one|reel\ allowance\ benefit\ for\ every\ employee|reel\ allowance\ benefits\ for\ every\ employee|reel\ allowance\ benefit\ for\ each\ employee|reel\ allowance\ benefits\ for\ each\ employee|reel\ allowance\ benefit\ for\ every\ worker|reel\ allowance\ benefits\ for\ every\ worker|reel\ allowance\ benefit\ for\ each\ worker|reel\ allowance\ benefits\ for\ each\ worker|reel\ allowance\ benefit\ for\ employee|reel\ allowance\ benefits\ for\ employee|reel\ allowance\ benefit\ for\ worker|reel\ allowance\ benefits\ for\ worker|reel\ allowance\ benefit\ for\ all\ the\ staff|reel\ allowance\ benefits\ for\ all\ the\ staff|reel\ allowance\ benefit\ for\ all\ the\ employees|reel\ allowance\ benefits\ for\ all\ the\ employees|reel\ allowance\ benefit\ perks|reel\ allowance\ benefits\ perks|reel\ allowance\ benefit\ weekly|reel\ allowance\ benefits\ weekly|reel\ allowance\ benefit\ \$700|reel\ allowance\ benefits\ \$700|reel\ allowance\ benefit\ \$500|reel\ allowance\ benefits\ \$500|reel\ allowance\ benefit\ worth\ \$950|reel\ allowance\ benefits\ worth\ \$950|reel\ allowance\ benefit\ worth\ \$700|reel\ allowance\ benefits\ worth\ \$700|reel\ allowance\ benefit\ up\ to\ \$700|reel\ allowance\ benefits\ up\ to\ \$700|reel\ allowance\ benefit\ for\ sons|reel\ allowance\ benefits\ for\ sons|reel\ allowance\ benefit\ for\ daughters|reel\ allowance\ benefits\ for\ daughters|reel\ allowance\ benefit\ for\ siblings|reel\ allowance\ benefits\ for\ siblings|reel\ allowance\ benefit\ for\ brothers|reel\ allowance\ benefits\ for\ brothers|reel\ allowance\ benefit\ for\ sisters|reel\ allowance\ benefits\ for\ sisters|reel\ allowance\ benefit\ for\ husbands|reel\ allowance\ benefits\ for\ husbands|reel\ allowance\ benefit\ for\ wives|reel\ allowance\ benefits\ for\ wives|reel\ allowance\ benefit\ for\ grandchildren|reel\ allowance\ benefits\ for\ grandchildren|reel\ allowance\ benefit\ for\ nieces|reel\ allowance\ benefits\ for\ nieces|reel\ allowance\ benefit\ for\ nephews|reel\ allowance\ benefits\ for\ nephews|reel\ allowance\ benefit\ for\ uncles|reel\ allowance\ benefits\ for\ uncles|reel\ allowance\ benefit\ for\ aunts|reel\ allowance\ benefits\ for\ aunts|reel\ allowance\ benefit\ for\ cousins|reel\ allowance\ benefits\ for\ cousins|reel\ allowance\ benefit\ wallet|reel\ allowance\ benefits\ wallet|reel\ allowance\ benefit\ gift|reel\ allowance\ benefits\ gift|reel\ allowance\ benefit\ coupon|reel\ allowance\ benefits\ coupon|reel\ allowance\ benefit\ deal|reel\ allowance\ benefits\ deal|reel\ allowance\ benefit\ credit\ card|reel\ allowance\ benefits\ credit\ card|reel\ allowance\ benefit\ gift\ card|reel\ allowance\ benefits\ gift\ card|reel\ allowance\ benefit\ \$2000|reel\ allowance\ benefits\ \$2000|reel\ allowance\ benefit\ worth\ \$2000|reel\ allowance\ benefits\ worth\ \$2000|reel\ allowance\ benefit\ up\ to\ \$2000|reel\ allowance\ benefits\ up\ to\ \$2000|reel\ allowance\ benefit\ \$325|reel\ allowance\ benefits\ \$325|reel\ allowance\ benefit\ \$375|reel\ allowance\ benefits\ \$375|reel\ allowance\ benefit…|reel\ allowance\ benefits…|reel\ allowance\ benefit\ …|reel\ allowance\ benefits\ …|reel\ allowance\ benefit\-|reel\ allowance\ benefits\-|reel\ allowance\ benefit\ \-|reel\ allowance\ benefits\ \-|reel\ allowance\ benefit–|reel\ allowance\ benefits–|reel\ allowance\ benefit—|reel\ allowance\ benefits—|reel\ allowance\ benefit\ wallet\ for\ employees|reel\ allowance\ benefits\ wallet\ for\ employees|reel\ allowance\ benefit\ wallet\ for\ staff|reel\ allowance\ benefits\ wallet\ for\ staff|reel\ allowance\ benefit\ for\ in\-laws|reel\ allowance\ benefits\ for\ in\-laws|reel\ allowance\ benefit\ for\ stepchildren|reel\ allowance\ benefits\ for\ stepchildren|reel\ allowance\ benefit\ for\ stepkids|reel\ allowance\ benefits\ for\ stepkids|reel\ allowance\ benefit\ for\ foster\ children|reel\ allowance\ benefits\ for\ foster\ children|reel\ allowance\ benefit\ for\ adopted\ children|reel\ allowance\ benefits\ for\ adopted\ children|reel\ allowance\ benefit\ for\ godchildren|reel\ allowance\ benefits\ for\ godchildren|reel\ allowance\ benefit\ for\ grandsons|reel\ allowance\ benefits\ for\ grandsons|reel\ allowance\ benefit\ for\ granddaughters|reel\ allowance\ benefits\ for\ granddaughters|reel\ allowance\ benefit\ for\ great\-grandchildren|reel\ allowance\ benefits\ for\ great\-grandchildren|reel\ allowance\ benefit\ for\ parents\-in\-law|reel\ allowance\ benefits\ for\ parents\-in\-law|reel\ allowance\ benefit\ for\ mothers\-in\-law|reel\ allowance\ benefits\ for\ mothers\-in\-law|reel\ allowance\ benefit\ for\ fathers\-in\-law|reel\ allowance\ benefits\ for\ fathers\-in\-law|reel\ allowance\ benefit\ for\ sisters\-in\-law|reel\ allowance\ benefits\ for\ sisters\-in\-law|reel\ allowance\ benefit\ for\ brothers\-in\-law|reel\ allowance\ benefits\ for\ brothers\-in\-law|reel\ allowance\ benefit\ check|reel\ allowance\ benefits\ check|reel\ allowance\ benefit\ payout|reel\ allowance\ benefits\ payout|reel\ allowance\ benefit\ app|reel\ allowance\ benefits\ app|reel\ allowance\ benefit\ portal|reel\ allowance\ benefits\ portal|reel\ allowance\ benefit\ account|reel\ allowance\ benefits\ account|reel\ allowance\ benefit\ balance|reel\ allowance\ benefits\ balance|reel\ allowance\ benefit\ \$2500|reel\ allowance\ benefits\ \$2500|reel\ allowance\ benefit\ worth\ \$2500|reel\ allowance\ benefits\ worth\ \$2500|reel\ allowance\ benefit\ up\ to\ \$2500|reel\ allowance\ benefits\ up\ to\ \$2500|reel\ allowance\ benefit\ \$100|reel\ allowance\ benefits\ \$100|reel\ allowance\ benefit\ \$425|reel\ allowance\ benefits\ \$425|reel\ allowance\ benefit\ \$475|reel\ allowance\ benefits\ \$475|reel\ allowance\ benefit\ each\ month|reel\ allowance\ benefits\ each\ month|reel\ allowance\ benefit\ every\ month|reel\ allowance\ benefits\ every\ month|reel\ allowance\ benefit\ each\ year|reel\ allowance\ benefits\ each\ year|reel\ allowance\ benefit\ every\ year|reel\ allowance\ benefits\ every\ year|reel\ allowance\ benefit\ each\ week|reel\ allowance\ benefits\ each\ week|reel\ allowance\ benefit\ every\ week|reel\ allowance\ benefits\ every\ week|reel\ allowance\ benefit\ each\ day|reel\ allowance\ benefits\ each\ day|reel\ allowance\ benefit\ every\ day|reel\ allowance\ benefits\ every\ day|reel\ allowance\ benefit\ per\ week|reel\ allowance\ benefits\ per\ week|reel\ allowance\ benefit\ per\ day|reel\ allowance\ benefits\ per\ day|reel\ allowance\ benefit;|reel\ allowance\ benefits;|reel\ allowance\ benefit,|reel\ allowance\ benefits,|reel\ allowance\ benefit\ check\ for\ employees|reel\ allowance\ benefits\ check\ for\ employees|reel\ allowance\ benefit\ account\ for\ staff|reel\ allowance\ benefits\ account\ for\ staff|free\ reel\ allowance\ benefits\ for\ all\ staff|free\ reel\ allowance\ benefit\ for\ all\ employees|free\ reel\ allowance\ benefits\ for\ all\ employees|free\ reel\ allowance\ benefits\ for\ team|free\ reel\ allowance\ benefit\ for\ volunteers|free\ reel\ allowance\ benefits\ for\ volunteers|free\ reel\ allowance\ benefit\ for\ workers|free\ reel\ allowance\ benefits\ for\ workers|free\ reel\ allowance\ benefit\ for\ everyone|free\ reel\ allowance\ benefits\ for\ everyone|free\ reel\ allowance\ benefit\ for\ team\ members|free\ reel\ allowance\ benefits\ for\ team\ members|free\ reel\ allowance\ benefit\ for\ colleagues|free\ reel\ allowance\ benefits\ for\ colleagues|includes\ reel\ allowance\ benefit\ for\ staff|includes\ reel\ allowance\ benefits\ for\ staff|includes\ reel\ allowance\ benefit\ for\ employees|includes\ reel\ allowance\ benefits\ for\ employees|includes\ reel\ allowance\ benefit\ for\ all\ staff|includes\ reel\ allowance\ benefits\ for\ all\ staff|includes\ reel\ allowance\ benefit\ for\ all\ employees|includes\ reel\ allowance\ benefits\ for\ all\ employees|includes\ reel\ allowance\ benefit\ for\ team|includes\ reel\ allowance\ benefits\ for\ team|includes\ reel\ allowance\ benefit\ for\ volunteers|includes\ reel\ allowance\ benefits\ for\ volunteers|includes\ reel\ allowance\ benefit\ for\ workers|includes\ reel\ allowance\ benefits\ for\ workers|includes\ reel\ allowance\ benefit\ for\ everyone|includes\ reel\ allowance\ benefits\ for\ everyone|includes\ reel\ allowance\ benefit\ for\ team\ members|includes\ reel\ allowance\ benefits\ for\ team\ members|includes\ reel\ allowance\ benefit\ for\ colleagues|includes\ reel\ allowance\ benefits\ for\ colleagues|with\ reel\ allowance\ benefit\ for\ staff|with\ reel\ allowance\ benefits\ for\ staff|with\ reel\ allowance\ benefit\ for\ employees|with\ reel\ allowance\ benefits\ for\ employees|with\ reel\ allowance\ benefit\ for\ all\ staff|with\ reel\ allowance\ benefits\ for\ all\ staff|with\ reel\ allowance\ benefit\ for\ all\ employees|with\ reel\ allowance\ benefits\ for\ all\ employees|with\ reel\ allowance\ benefit\ for\ team|with\ reel\ allowance\ benefits\ for\ team|with\ reel\ allowance\ benefit\ for\ volunteers|with\ reel\ allowance\ benefits\ for\ volunteers|with\ reel\ allowance\ benefit\ for\ workers|with\ reel\ allowance\ benefits\ for\ workers|with\ reel\ allowance\ benefit\ for\ everyone|with\ reel\ allowance\ benefits\ for\ everyone|with\ reel\ allowance\ benefit\ for\ team\ members|with\ reel\ allowance\ benefits\ for\ team\ members|with\ reel\ allowance\ benefit\ for\ colleagues|with\ reel\ allowance\ benefits\ for\ colleagues|our\ reel\ allowance\ benefits\ for\ employees|our\ reel\ allowance\ benefit\ for\ all\ staff|our\ reel\ allowance\ benefits\ for\ all\ staff|our\ reel\ allowance\ benefit\ for\ all\ employees|our\ reel\ allowance\ benefits\ for\ all\ employees|our\ reel\ allowance\ benefits\ for\ team|our\ reel\ allowance\ benefit\ for\ volunteers|our\ reel\ allowance\ benefits\ for\ volunteers|our\ reel\ allowance\ benefit\ for\ workers|our\ reel\ allowance\ benefits\ for\ workers|our\ reel\ allowance\ benefit\ for\ everyone|our\ reel\ allowance\ benefits\ for\ everyone|our\ reel\ allowance\ benefit\ for\ team\ members|our\ reel\ allowance\ benefits\ for\ team\ members|our\ reel\ allowance\ benefit\ for\ colleagues|our\ reel\ allowance\ benefits\ for\ colleagues|your\ reel\ allowance\ benefits\ for\ staff|your\ reel\ allowance\ benefit\ for\ employees|your\ reel\ allowance\ benefits\ for\ employees|your\ reel\ allowance\ benefit\ for\ all\ staff|your\ reel\ allowance\ benefits\ for\ all\ staff|your\ reel\ allowance\ benefit\ for\ all\ employees|your\ reel\ allowance\ benefits\ for\ all\ employees|your\ reel\ allowance\ benefit\ for\ team|your\ reel\ allowance\ benefits\ for\ team|your\ reel\ allowance\ benefit\ for\ volunteers|your\ reel\ allowance\ benefits\ for\ volunteers|your\ reel\ allowance\ benefit\ for\ workers|your\ reel\ allowance\ benefits\ for\ workers|your\ reel\ allowance\ benefit\ for\ everyone|your\ reel\ allowance\ benefits\ for\ everyone|your\ reel\ allowance\ benefit\ for\ team\ members|your\ reel\ allowance\ benefits\ for\ team\ members|your\ reel\ allowance\ benefit\ for\ colleagues|your\ reel\ allowance\ benefits\ for\ colleagues|reel\ allowance\ benefit\ for\ widows|reel\ allowance\ benefits\ for\ widows|reel\ allowance\ benefit\ for\ widowers|reel\ allowance\ benefits\ for\ widowers|reel\ allowance\ benefit\ for\ orphans|reel\ allowance\ benefits\ for\ orphans|reel\ allowance\ benefit\ for\ foster\ parents|reel\ allowance\ benefits\ for\ foster\ parents|reel\ allowance\ benefit\ for\ single\ parents|reel\ allowance\ benefits\ for\ single\ parents|reel\ allowance\ benefit\ for\ new\ parents|reel\ allowance\ benefits\ for\ new\ parents|reel\ allowance\ benefit\ for\ expecting\ mothers|reel\ allowance\ benefits\ for\ expecting\ mothers|reel\ allowance\ benefit\ for\ pregnant\ women|reel\ allowance\ benefits\ for\ pregnant\ women|reel\ allowance\ benefit\ helpline|reel\ allowance\ benefits\ helpline|reel\ allowance\ benefit\ hotline|reel\ allowance\ benefits\ hotline|reel\ allowance\ benefit\ center|reel\ allowance\ benefits\ center|reel\ allowance\ benefit\ centre|reel\ allowance\ benefits\ centre|reel\ allowance\ benefit\ office|reel\ allowance\ benefits\ office|reel\ allowance\ benefit\ desk|reel\ allowance\ benefits\ desk|reel\ allowance\ benefit\ line|reel\ allowance\ benefits\ line|reel\ allowance\ benefit\ \$3000|reel\ allowance\ benefits\ \$3000|reel\ allowance\ benefit\ worth\ \$3000|reel\ allowance\ benefits\ worth\ \$3000|reel\ allowance\ benefit\ up\ to\ \$3000|reel\ allowance\ benefits\ up\ to\ \$3000|reel\ allowance\ benefit\ \$525|reel\ allowance\ benefits\ \$525|reel\ allowance\ benefit\ \$575|reel\ allowance\ benefits\ \$575|reel\ allowance\ benefit\ twice\ a\ month|reel\ allowance\ benefits\ twice\ a\ month|reel\ allowance\ benefit\ twice\ a\ year|reel\ allowance\ benefits\ twice\ a\ year|reel\ allowance\ benefit\ once\ a\ month|reel\ allowance\ benefits\ once\ a\ month|reel\ allowance\ benefit\ once\ a\ year|reel\ allowance\ benefits\ once\ a\ year|reel\ allowance\ benefit\.\.|reel\ allowance\ benefits\.\.|free\ reel\-allowance\ benefit|free\ reel\-allowance\ benefits|includes\ reel\-allowance\ benefit|includes\ reel\-allowance\ benefits|with\ reel\-allowance\ benefit|with\ reel\-allowance\ benefits|our\ reel\-allowance\ benefit|our\ reel\-allowance\ benefits|your\ reel\-allowance\ benefit|your\ reel\-allowance\ benefits|a\ reel\-allowance\ benefits|the\ reel\-allowance\ benefit|monthly\ reel\-allowance\ benefit|monthly\ reel\-allowance\ benefits|annual\ reel\-allowance\ benefit|annual\ reel\-allowance\ benefits|generous\ reel\-allowance\ benefit|generous\ reel\-allowance\ benefits|paid\ reel\-allowance\ benefit|paid\ reel\-allowance\ benefits|reel\-allowance\ benefits\ for\ employees|reel\-allowance\ benefits\ for\ all\ staff|reel\-allowance\ benefits\ for\ all\ employees|reel\-allowance\ benefits\ for\ team|reel\-allowance\ benefit\ for\ volunteers|reel\-allowance\ benefits\ for\ volunteers|reel\-allowance\ benefit\ for\ workers|reel\-allowance\ benefits\ for\ workers|reel\-allowance\ benefit\ for\ everyone|reel\-allowance\ benefits\ for\ everyone|reel\-allowance\ benefit\ for\ team\ members|reel\-allowance\ benefits\ for\ team\ members|reel\-allowance\ benefit\ for\ colleagues|reel\-allowance\ benefits\ for\ colleagues|reel\-allowance\ benefit\ for\ contractors|reel\-allowance\ benefits\ for\ contractors|reel\-allowance\ benefit\ for\ interns|reel\-allowance\ benefits\ for\ interns|reel\-allowance\ benefit\ package|reel\-allowance\ benefits\ package|reel\-allowance\ benefit\ scheme|reel\-allowance\ benefits\ scheme|reel\-allowance\ benefit\ policy|reel\-allowance\ benefits\ policy|reel\-allowance\ benefit\ perk|reel\-allowance\ benefits\ perk|reel\-allowance\ benefit\ options|reel\-allowance\ benefits\ options|reel\ allowance\ benefit\ \$3500|reel\ allowance\ benefits\ \$3500|reel\ allowance\ benefit\ worth\ \$3500|reel\ allowance\ benefits\ worth\ \$3500|reel\ allowance\ benefit\ up\ to\ \$3500|reel\ allowance\ benefits\ up\ to\ \$3500|reel\ allowance\ benefit\ \$625|reel\ allowance\ benefits\ \$625|reel\ allowance\ benefit\ \$675|reel\ allowance\ benefits\ \$675|reel\ allowance\ benefit\ for\ stepparents|reel\ allowance\ benefits\ for\ stepparents|reel\ allowance\ benefit\ for\ stepmothers|reel\ allowance\ benefits\ for\ stepmothers|reel\ allowance\ benefit\ for\ stepfathers|reel\ allowance\ benefits\ for\ stepfathers|reel\ allowance\ benefit\ for\ godparents|reel\ allowance\ benefits\ for\ godparents|reel\ allowance\ benefit\ for\ godmothers|reel\ allowance\ benefits\ for\ godmothers|reel\ allowance\ benefit\ for\ godfathers|reel\ allowance\ benefits\ for\ godfathers|reel\ allowance\ benefit\ for\ boyfriends|reel\ allowance\ benefits\ for\ boyfriends|reel\ allowance\ benefit\ for\ girlfriends|reel\ allowance\ benefits\ for\ girlfriends|reel\ allowance\ benefit\ marketplace|reel\ allowance\ benefits\ marketplace|reel\ allowance\ benefit\ store|reel\ allowance\ benefits\ store|reel\ allowance\ benefit\ shop|reel\ allowance\ benefits\ shop|reel\ allowance\ benefit\ catalog|reel\ allowance\ benefits\ catalog|reel\ allowance\ benefit\ catalogue|reel\ allowance\ benefits\ catalogue|reel\ allowance\ benefit\ directory|reel\ allowance\ benefits\ directory|reel\ allowance\ benefit\ guide|reel\ allowance\ benefits\ guide|reel\ allowance\ benefit\ handbook|reel\ allowance\ benefits\ handbook|reel\ allowance\ benefit\ every\ other\ month|reel\ allowance\ benefits\ every\ other\ month|reel\ allowance\ benefit\ every\ other\ year|reel\ allowance\ benefits\ every\ other\ year|reel\ allowance\ benefit\ every\ other\ week|reel\ allowance\ benefits\ every\ other\ week|reel\ allowance\ benefit\ twice\ weekly|reel\ allowance\ benefits\ twice\ weekly|reel\ allowance\ benefit\ twice\ monthly|reel\ allowance\ benefits\ twice\ monthly|reel\ allowance\ benefit\ twice\ yearly|reel\ allowance\ benefits\ twice\ yearly|reel\ allowance\ benefit\ once\ weekly|reel\ allowance\ benefits\ once\ weekly|reel\ allowance\ benefits\.\.\.|"reel\ allowance\ benefit"|"reel\ allowance\ benefits"|'reel\ allowance\ benefit'|'reel\ allowance\ benefits'|“reel\ allowance\ benefit”|“reel\ allowance\ benefits”|‘reel\ allowance\ benefit’|‘reel\ allowance\ benefits’|\[reel\ allowance\ benefit\]|\[reel\ allowance\ benefits\]|\{reel\ allowance\ benefit\}|\{reel\ allowance\ benefits\}|«reel\ allowance\ benefit»|«reel\ allowance\ benefits»|\(reel\ allowance\ benefit|\(reel\ allowance\ benefits|\[reel\ allowance\ benefit|\[reel\ allowance\ benefits|reel​\ allowance\ benefit|reel​\ allowance\ benefits|reel\ allowance\ bene​fit|reel\ allowance\ bene​fits|reel‌\ allowance\ benefit|reel‌\ allowance\ benefits|reel\ allowance\ bene‌fit|reel\ allowance\ bene‌fits|reel‍\ allowance\ benefit|reel‍\ allowance\ benefits|reel\ allowance\ bene‍fit|reel\ allowance\ bene‍fits|reel­\ allowance\ benefit|reel­\ allowance\ benefits|reel\ allowance\ bene­fit|reel\ allowance\ bene­fits|reel⁠\ allowance\ benefit|reel⁠\ allowance\ benefits|reel\ allowance\ bene⁠fit|reel\ allowance\ bene⁠fits|reel﻿\ allowance\ benefit|reel﻿\ allowance\ benefits|reel\ allowance\ bene﻿fit|reel\ allowance\ bene﻿fits|reel\ allowance\ benefit\ \&\ perks|reel\ allowance\ benefits\ \&\ perks|reel\ allowance\ benefit\ \+\ perks|reel\ allowance\ benefits\ \+\ perks|reel\ allowance\ benefit\ \&\ benefits|reel\ allowance\ benefits\ \&\ benefits|reel\ allowance\ benefit\ \+\ benefits|reel\ allowance\ benefits\ \+\ benefits|reel\ allowance\ benefit\ \&\ extras|reel\ allowance\ benefits\ \&\ extras|reel\ allowance\ benefit\ \+\ extras|reel\ allowance\ benefits\ \+\ extras|plus\ reel\ allowance\ benefit|plus\ reel\ allowance\ benefits|plus\ reel\ allowance\ benefit\ program|plus\ reel\ allowance\ benefits\ program|also\ reel\ allowance\ benefit|also\ reel\ allowance\ benefits|also\ reel\ allowance\ benefit\ program|also\ reel\ allowance\ benefits\ program|our\ reel\ allowance\ benefit\ scheme|our\ reel\ allowance\ benefits\ scheme|our\ reel\ allowance\ benefit\ perk|our\ reel\ allowance\ benefits\ perk|your\ reel\ allowance\ benefits\ program|your\ reel\ allowance\ benefits\ plan|your\ reel\ allowance\ benefit\ package|your\ reel\ allowance\ benefits\ package|your\ reel\ allowance\ benefit\ scheme|your\ reel\ allowance\ benefits\ scheme|your\ reel\ allowance\ benefit\ perk|your\ reel\ allowance\ benefits\ perk|the\ reel\ allowance\ benefits\ program|the\ reel\ allowance\ benefits\ scheme|the\ reel\ allowance\ benefits\ perk|a\ reel\ allowance\ benefits\ scheme|a\ reel\ allowance\ benefits\ perk|free\ reel\ allowance\ benefit\ package|free\ reel\ allowance\ benefits\ package|free\ reel\ allowance\ benefit\ scheme|free\ reel\ allowance\ benefits\ scheme|free\ reel\ allowance\ benefit\ perk|free\ reel\ allowance\ benefits\ perk|staff\ reel\ allowance\ benefits\ program|staff\ reel\ allowance\ benefit\ plan|staff\ reel\ allowance\ benefits\ plan|staff\ reel\ allowance\ benefit\ package|staff\ reel\ allowance\ benefits\ package|staff\ reel\ allowance\ benefit\ scheme|staff\ reel\ allowance\ benefits\ scheme|staff\ reel\ allowance\ benefit\ perk|staff\ reel\ allowance\ benefits\ perk|employee\ reel\ allowance\ benefits\ plan|employee\ reel\ allowance\ benefit\ package|employee\ reel\ allowance\ benefits\ package|employee\ reel\ allowance\ benefit\ scheme|employee\ reel\ allowance\ benefits\ scheme|employee\ reel\ allowance\ benefit\ perk|employee\ reel\ allowance\ benefits\ perk|monthly\ reel\ allowance\ benefit\ scheme|monthly\ reel\ allowance\ benefits\ scheme|monthly\ reel\ allowance\ benefit\ perk|monthly\ reel\ allowance\ benefits\ perk|annual\ reel\ allowance\ benefits\ program|annual\ reel\ allowance\ benefits\ plan|annual\ reel\ allowance\ benefits\ package|annual\ reel\ allowance\ benefit\ scheme|annual\ reel\ allowance\ benefits\ scheme|annual\ reel\ allowance\ benefit\ perk|annual\ reel\ allowance\ benefits\ perk|generous\ reel\ allowance\ benefits\ plan|generous\ reel\ allowance\ benefits\ package|generous\ reel\ allowance\ benefit\ scheme|generous\ reel\ allowance\ benefits\ scheme|generous\ reel\ allowance\ benefit\ perk|generous\ reel\ allowance\ benefits\ perk|paid\ reel\ allowance\ benefit\ program|paid\ reel\ allowance\ benefits\ program|paid\ reel\ allowance\ benefit\ plan|paid\ reel\ allowance\ benefits\ plan|paid\ reel\ allowance\ benefit\ package|paid\ reel\ allowance\ benefits\ package|paid\ reel\ allowance\ benefit\ scheme|paid\ reel\ allowance\ benefits\ scheme|paid\ reel\ allowance\ benefit\ perk|paid\ reel\ allowance\ benefits\ perk|includes\ reel\ allowance\ benefits\ program|includes\ reel\ allowance\ benefit\ plan|includes\ reel\ allowance\ benefits\ plan|includes\ reel\ allowance\ benefit\ package|includes\ reel\ allowance\ benefits\ package|includes\ reel\ allowance\ benefit\ scheme|includes\ reel\ allowance\ benefits\ scheme|includes\ reel\ allowance\ benefit\ perk|includes\ reel\ allowance\ benefits\ perk|with\ reel\ allowance\ benefit\ program|with\ reel\ allowance\ benefits\ program|with\ reel\ allowance\ benefit\ plan|with\ reel\ allowance\ benefits\ plan|with\ reel\ allowance\ benefit\ package|with\ reel\ allowance\ benefits\ package|with\ reel\ allowance\ benefit\ scheme|with\ reel\ allowance\ benefits\ scheme|with\ reel\ allowance\ benefit\ perk|with\ reel\ allowance\ benefits\ perk|reel\ allowance\ benefit\ for\ fiances|reel\ allowance\ benefits\ for\ fiances|reel\ allowance\ benefit\ for\ fiancees|reel\ allowance\ benefits\ for\ fiancees|reel\ allowance\ benefit\ for\ roommates|reel\ allowance\ benefits\ for\ roommates|reel\ allowance\ benefit\ for\ housemates|reel\ allowance\ benefits\ for\ housemates|reel\ allowance\ benefit\ for\ neighbors|reel\ allowance\ benefits\ for\ neighbors|reel\ allowance\ benefit\ for\ neighbours|reel\ allowance\ benefits\ for\ neighbours|reel\ allowance\ benefit\ for\ guests|reel\ allowance\ benefits\ for\ guests|reel\ allowance\ benefit\ for\ visitors|reel\ allowance\ benefits\ for\ visitors|reel\ allowance\ benefit\ lounge|reel\ allowance\ benefits\ lounge|reel\ allowance\ benefit\ room|reel\ allowance\ benefits\ room|reel\ allowance\ benefit\ space|reel\ allowance\ benefits\ space|reel\ allowance\ benefit\ area|reel\ allowance\ benefits\ area|reel\ allowance\ benefit\ zone|reel\ allowance\ benefits\ zone|reel\ allowance\ benefit\ corner|reel\ allowance\ benefits\ corner|reel\ allowance\ benefit\ hub|reel\ allowance\ benefits\ hub|reel\ allowance\ benefit\ club|reel\ allowance\ benefits\ club|reel\ allowance\ benefit\ \$4000|reel\ allowance\ benefits\ \$4000|reel\ allowance\ benefit\ worth\ \$4000|reel\ allowance\ benefits\ worth\ \$4000|reel\ allowance\ benefit\ up\ to\ \$4000|reel\ allowance\ benefits\ up\ to\ \$4000|reel\ allowance\ benefit\ \$725|reel\ allowance\ benefits\ \$725|reel\ allowance\ benefit\ \$775|reel\ allowance\ benefits\ \$775|reel\ allowance\ benefit\ every\ fortnight|reel\ allowance\ benefits\ every\ fortnight|reel\ allowance\ benefit\ fortnightly|reel\ allowance\ benefits\ fortnightly|reel\ allowance\ benefit\ biweekly|reel\ allowance\ benefits\ biweekly|reel\ allowance\ benefit\ every\ two\ weeks|reel\ allowance\ benefits\ every\ two\ weeks|reel\ allowance\ benefit\ every\ two\ months|reel\ allowance\ benefits\ every\ two\ months|reel\ allowance\ benefit\~|reel\ allowance\ benefits\~|reel\ allowance\ benefit\*|reel\ allowance\ benefits\*|reel\ allowance\ benefit\ for\ landlords|reel\ allowance\ benefits\ for\ landlords|reel\ allowance\ benefit\ for\ landladies|reel\ allowance\ benefits\ for\ landladies|reel\ allowance\ benefit\ for\ tenants|reel\ allowance\ benefits\ for\ tenants|reel\ allowance\ benefit\ for\ renters|reel\ allowance\ benefits\ for\ renters|reel\ allowance\ benefit\ for\ homeowners|reel\ allowance\ benefits\ for\ homeowners|reel\ allowance\ benefit\ for\ residents|reel\ allowance\ benefits\ for\ residents|reel\ allowance\ benefit\ for\ occupants|reel\ allowance\ benefits\ for\ occupants|reel\ allowance\ benefit\ for\ dwellers|reel\ allowance\ benefits\ for\ dwellers|reel\ allowance\ benefit\ for\ lodgers|reel\ allowance\ benefits\ for\ lodgers|reel\ allowance\ benefit\ for\ boarders|reel\ allowance\ benefits\ for\ boarders|reel\ allowance\ benefit\ arena|reel\ allowance\ benefits\ arena|reel\ allowance\ benefit\ stadium|reel\ allowance\ benefits\ stadium|reel\ allowance\ benefit\ venue|reel\ allowance\ benefits\ venue|reel\ allowance\ benefit\ campus|reel\ allowance\ benefits\ campus|reel\ allowance\ benefit\ facility|reel\ allowance\ benefits\ facility|reel\ allowance\ benefit\ complex|reel\ allowance\ benefits\ complex|reel\ allowance\ benefit\ pavilion|reel\ allowance\ benefits\ pavilion|reel\ allowance\ benefit\ terrace|reel\ allowance\ benefits\ terrace|reel\ allowance\ benefit\ balcony|reel\ allowance\ benefits\ balcony|reel\ allowance\ benefit\ deck|reel\ allowance\ benefits\ deck|reel\ allowance\ benefit\ patio|reel\ allowance\ benefits\ patio|reel\ allowance\ benefit\ \$4500|reel\ allowance\ benefits\ \$4500|reel\ allowance\ benefit\ worth\ \$4500|reel\ allowance\ benefits\ worth\ \$4500|reel\ allowance\ benefit\ up\ to\ \$4500|reel\ allowance\ benefits\ up\ to\ \$4500|reel\ allowance\ benefit\ \$825|reel\ allowance\ benefits\ \$825|reel\ allowance\ benefit\ \$875|reel\ allowance\ benefits\ \$875|reel\ allowance\ benefit\ each\ quarter|reel\ allowance\ benefits\ each\ quarter|reel\ allowance\ benefit\ per\ quarter|reel\ allowance\ benefits\ per\ quarter|reel\ allowance\ benefit\ every\ semester|reel\ allowance\ benefits\ every\ semester|reel\ allowance\ benefit\ each\ semester|reel\ allowance\ benefits\ each\ semester|reel\ allowance\ benefit\ per\ semester|reel\ allowance\ benefits\ per\ semester|reel\ allowance\ benefit\ every\ trimester|reel\ allowance\ benefits\ every\ trimester|reel\ allowance\ benefit\^|reel\ allowance\ benefits\^|reel\ allowance\ benefit\#|reel\ allowance\ benefits\#|reel\ allowance\ benefit@|reel\ allowance\ benefits@|•reel\ allowance\ benefit|•reel\ allowance\ benefits|\*\ reel\ allowance\ benefit|\*\ reel\ allowance\ benefits|>\ reel\ allowance\ benefit|>\ reel\ allowance\ benefits|—\ reel\ allowance\ benefit|—\ reel\ allowance\ benefits|–\ reel\ allowance\ benefit|–\ reel\ allowance\ benefits|enjoy\ reel\ allowance\ benefit|enjoy\ reel\ allowance\ benefits|enjoy\ reel\ allowance\ benefit\ program|enjoy\ reel\ allowance\ benefits\ program|get\ reel\ allowance\ benefit|get\ reel\ allowance\ benefits|get\ reel\ allowance\ benefit\ program|get\ reel\ allowance\ benefits\ program|receive\ reel\ allowance\ benefit|receive\ reel\ allowance\ benefits|receive\ reel\ allowance\ benefit\ program|receive\ reel\ allowance\ benefits\ program|offering\ reel\ allowance\ benefit|offering\ reel\ allowance\ benefits|offering\ reel\ allowance\ benefit\ program|offering\ reel\ allowance\ benefits\ program|providing\ reel\ allowance\ benefit|providing\ reel\ allowance\ benefits|providing\ reel\ allowance\ benefit\ program|providing\ reel\ allowance\ benefits\ program|featuring\ reel\ allowance\ benefit|featuring\ reel\ allowance\ benefits|featuring\ reel\ allowance\ benefit\ program|featuring\ reel\ allowance\ benefits\ program|reel\ allowance\ benefit\ \&\ rewards|reel\ allowance\ benefits\ \&\ rewards|reel\ allowance\ benefit\ \+\ rewards|reel\ allowance\ benefits\ \+\ rewards|reel\ allowance\ benefit\ \&\ savings|reel\ allowance\ benefits\ \&\ savings|reel\ allowance\ benefit\ \+\ savings|reel\ allowance\ benefits\ \+\ savings|reel\ allowance\ benefit\ \&\ discounts|reel\ allowance\ benefits\ \&\ discounts|reel\ allowance\ benefit\ \+\ discounts|reel\ allowance\ benefits\ \+\ discounts|‹reel\ allowance\ benefit›|‹reel\ allowance\ benefits›|„reel\ allowance\ benefit“|„reel\ allowance\ benefits“|〈reel\ allowance\ benefit〉|〈reel\ allowance\ benefits〉|​reel\ allowance\ benefit|​reel\ allowance\ benefits|reel\ allowance\ benefit​|reel\ allowance\ benefits​|⁠reel\ allowance\ benefit|⁠reel\ allowance\ benefits|reel\ allowance\ benefit⁠|reel\ allowance\ benefits⁠|﻿reel\ allowance\ benefit|﻿reel\ allowance\ benefits|reel\ allowance\ benefit﻿|reel\ allowance\ benefits﻿|great\ reel\ allowance\ benefit|great\ reel\ allowance\ benefits|great\ reel\ allowance\ benefit\ program|discounted\ reel\ allowance\ benefit|discounted\ reel\ allowance\ benefits|discounted\ reel\ allowance\ benefit\ program|employer\-paid\ reel\ allowance\ benefit|employer\-paid\ reel\ allowance\ benefits|employer\-paid\ reel\ allowance\ benefit\ program|company\-paid\ reel\ allowance\ benefit|company\-paid\ reel\ allowance\ benefits|company\-paid\ reel\ allowance\ benefit\ program|exclusive\ reel\ allowance\ benefit|exclusive\ reel\ allowance\ benefits|exclusive\ reel\ allowance\ benefit\ program|premium\ reel\ allowance\ benefit|premium\ reel\ allowance\ benefits|premium\ reel\ allowance\ benefit\ program|reel\ allowance\ benefit\ after\ probation|reel\ allowance\ benefits\ after\ probation|reel\ allowance\ benefit\ for\ part\-time\ employees|reel\ allowance\ benefits\ for\ part\-time\ employees|reel\ allowance\ benefit\ for\ full\-time\ employees|reel\ allowance\ benefits\ for\ full\-time\ employees|reel\ allowance\ benefit\?\?|reel\ allowance\ benefits\?\?|reel\ allowance\ benefits!\?|reel\ allowance\ benefit\ for\ customers|reel\ allowance\ benefits\ for\ customers|reel\ allowance\ benefit\ for\ clients|reel\ allowance\ benefits\ for\ clients|reel\ allowance\ benefits\ for\ members|reel\ allowance\ benefit\ for\ subscribers|reel\ allowance\ benefits\ for\ subscribers|reel\ allowance\ benefit\ for\ patrons|reel\ allowance\ benefits\ for\ patrons|reel\ allowance\ benefit\ for\ shoppers|reel\ allowance\ benefits\ for\ shoppers|reel\ allowance\ benefit\ for\ buyers|reel\ allowance\ benefits\ for\ buyers|reel\ allowance\ benefit\ for\ users|reel\ allowance\ benefits\ for\ users|reel\ allowance\ benefit\ studio|reel\ allowance\ benefits\ studio|reel\ allowance\ benefit\ gymnasium|reel\ allowance\ benefits\ gymnasium|reel\ allowance\ benefit\ courtyard|reel\ allowance\ benefits\ courtyard|reel\ allowance\ benefit\ garden|reel\ allowance\ benefits\ garden|reel\ allowance\ benefit\ rooftop|reel\ allowance\ benefits\ rooftop|reel\ allowance\ benefit\ clubhouse|reel\ allowance\ benefits\ clubhouse|reel\ allowance\ benefit\ lodge|reel\ allowance\ benefits\ lodge|reel\ allowance\ benefit\ resort|reel\ allowance\ benefits\ resort|reel\ allowance\ benefit\ \$5000|reel\ allowance\ benefits\ \$5000|reel\ allowance\ benefit\ worth\ \$5000|reel\ allowance\ benefits\ worth\ \$5000|reel\ allowance\ benefit\ up\ to\ \$5000|reel\ allowance\ benefits\ up\ to\ \$5000|reel\ allowance\ benefit\ \$925|reel\ allowance\ benefits\ \$925|reel\ allowance\ benefit\ \$975|reel\ allowance\ benefits\ \$975|reel\ allowance\ benefit\ per\ annum|reel\ allowance\ benefits\ per\ annum|reel\ allowance\ benefit\ each\ trimester|reel\ allowance\ benefits\ each\ trimester|reel\ allowance\ benefit\ per\ trimester|reel\ allowance\ benefits\ per\ trimester|reel\ allowance\ benefit\ every\ academic\ year|reel\ allowance\ benefits\ every\ academic\ year|reel\ allowance\ benefit\ each\ academic\ year|reel\ allowance\ benefits\ each\ academic\ year|claim\ reel\ allowance\ benefit|claim\ reel\ allowance\ benefits|redeem\ reel\ allowance\ benefit|redeem\ reel\ allowance\ benefits|unlock\ reel\ allowance\ benefit|unlock\ reel\ allowance\ benefits|access\ reel\ allowance\ benefit|access\ reel\ allowance\ benefits|explore\ reel\ allowance\ benefit|explore\ reel\ allowance\ benefits|discover\ reel\ allowance\ benefit|discover\ reel\ allowance\ benefits|reel\ allowance\ benefit\ \&\ bonuses|reel\ allowance\ benefits\ \&\ bonuses|reel\ allowance\ benefit\ \+\ bonuses|reel\ allowance\ benefits\ \+\ bonuses|reel\ allowance\ benefit\ \&\ offers|reel\ allowance\ benefits\ \&\ offers|reel\ allowance\ benefit\ \+\ offers|reel\ allowance\ benefits\ \+\ offers|reel\ allowance\ benefit\ \&\ deals|reel\ allowance\ benefits\ \&\ deals|reel\ allowance\ benefit\ \+\ deals|reel\ allowance\ benefits\ \+\ deals|《reel\ allowance\ benefit》|《reel\ allowance\ benefits》|「reel\ allowance\ benefit」|「reel\ allowance\ benefits」|【reel\ allowance\ benefit】|【reel\ allowance\ benefits】|reel\ allowance\ benefit%|reel\ allowance\ benefits%|amazing\ reel\ allowance\ benefit|amazing\ reel\ allowance\ benefits|amazing\ reel\ allowance\ benefit\ program|wonderful\ reel\ allowance\ benefit|wonderful\ reel\ allowance\ benefits|wonderful\ reel\ allowance\ benefit\ program|outstanding\ reel\ allowance\ benefit|outstanding\ reel\ allowance\ benefits|outstanding\ reel\ allowance\ benefit\ program|exceptional\ reel\ allowance\ benefit|exceptional\ reel\ allowance\ benefits|exceptional\ reel\ allowance\ benefit\ program|special\ reel\ allowance\ benefit|special\ reel\ allowance\ benefits|special\ reel\ allowance\ benefit\ program|unique\ reel\ allowance\ benefit|unique\ reel\ allowance\ benefits|unique\ reel\ allowance\ benefit\ program|\$200\ reel\ allowance\ benefit|\$200\ reel\ allowance\ benefits|\$500\ reel\ allowance\ benefit|\$500\ reel\ allowance\ benefits|reel\ allowance\ benefit\ up\ to\ \$500|reel\ allowance\ benefits\ up\ to\ \$500|reel\ allowance\ benefit\ on\ fridays|reel\ allowance\ benefits\ on\ fridays|reel\ allowance\ benefit\ on\ weekends|reel\ allowance\ benefits\ on\ weekends|reel\ allowance\ benefit\ every\ friday|reel\ allowance\ benefit\ each\ friday|reel\ allowance\ benefit\ for\ athletes|reel\ allowance\ benefits\ for\ athletes|reel\ allowance\ benefit\ for\ players|reel\ allowance\ benefits\ for\ players|reel\ allowance\ benefit\ for\ coaches|reel\ allowance\ benefits\ for\ coaches|reel\ allowance\ benefit\ for\ referees|reel\ allowance\ benefits\ for\ referees|reel\ allowance\ benefit\ for\ spectators|reel\ allowance\ benefits\ for\ spectators|reel\ allowance\ benefit\ for\ fans|reel\ allowance\ benefits\ for\ fans|reel\ allowance\ benefit\ for\ supporters|reel\ allowance\ benefits\ for\ supporters|reel\ allowance\ benefit\ field|reel\ allowance\ benefits\ field|reel\ allowance\ benefit\ court|reel\ allowance\ benefits\ court|reel\ allowance\ benefit\ pitch|reel\ allowance\ benefits\ pitch|reel\ allowance\ benefit\ rink|reel\ allowance\ benefits\ rink|reel\ allowance\ benefit\ pool|reel\ allowance\ benefits\ pool|reel\ allowance\ benefit\ track|reel\ allowance\ benefits\ track|reel\ allowance\ benefit\ trail|reel\ allowance\ benefits\ trail|reel\ allowance\ benefit\ beach|reel\ allowance\ benefits\ beach|reel\ allowance\ benefit\ \$5500|reel\ allowance\ benefits\ \$5500|reel\ allowance\ benefit\ worth\ \$5500|reel\ allowance\ benefits\ worth\ \$5500|reel\ allowance\ benefit\ up\ to\ \$5500|reel\ allowance\ benefits\ up\ to\ \$5500|reel\ allowance\ benefit\ \$1025|reel\ allowance\ benefits\ \$1025|reel\ allowance\ benefit\ \$1075|reel\ allowance\ benefits\ \$1075|reel\ allowance\ benefit\ each\ season|reel\ allowance\ benefits\ each\ season|reel\ allowance\ benefit\ per\ season|reel\ allowance\ benefits\ per\ season|reel\ allowance\ benefit\ every\ term|reel\ allowance\ benefits\ every\ term|reel\ allowance\ benefit\ each\ term|reel\ allowance\ benefits\ each\ term|reel\ allowance\ benefit\ per\ term|reel\ allowance\ benefits\ per\ term|join\ reel\ allowance\ benefit|join\ reel\ allowance\ benefits|try\ reel\ allowance\ benefit|try\ reel\ allowance\ benefits|book\ reel\ allowance\ benefit|book\ reel\ allowance\ benefits|reserve\ reel\ allowance\ benefit|reserve\ reel\ allowance\ benefits|schedule\ reel\ allowance\ benefit|schedule\ reel\ allowance\ benefits|attend\ reel\ allowance\ benefit|attend\ reel\ allowance\ benefits|reel\ allowance\ benefit\ \&\ prizes|reel\ allowance\ benefits\ \&\ prizes|reel\ allowance\ benefit\ \+\ prizes|reel\ allowance\ benefits\ \+\ prizes|reel\ allowance\ benefit\ \&\ gifts|reel\ allowance\ benefits\ \&\ gifts|reel\ allowance\ benefit\ \+\ gifts|reel\ allowance\ benefits\ \+\ gifts|reel\ allowance\ benefit\ \&\ treats|reel\ allowance\ benefits\ \&\ treats|reel\ allowance\ benefit\ \+\ treats|reel\ allowance\ benefits\ \+\ treats|〔reel\ allowance\ benefit〕|〔reel\ allowance\ benefits〕|『reel\ allowance\ benefit』|『reel\ allowance\ benefits』|reel\ allowance\ benefit_|reel\ allowance\ benefits_|reel\ allowance\ benefit>|reel\ allowance\ benefits>|our\ weekly\ reel\ allowance\ benefit|our\ weekly\ reel\ allowance\ benefits|our\ monthly\ reel\ allowance\ benefit|our\ monthly\ reel\ allowance\ benefits|reel\ allowance\ benefits\ of\ \$75|weekly\ reel\ allowance\ benefits\ package|reel\ allowance\ benefit\ for\ casual\ staff|reel\ allowance\ benefits\ for\ casual\ staff|reel\ allowance\ benefit\ for\ agency\ staff|reel\ allowance\ benefits\ for\ agency\ staff|reel\ allowance\ benefit\ for\ associates|reel\ allowance\ benefits\ for\ associates|reel\ allowance\ benefit\ for\ consultants|reel\ allowance\ benefits\ for\ consultants|reel\ allowance\ benefit\ for\ bar\ staff|reel\ allowance\ benefits\ for\ bar\ staff|reel\ allowance\ benefit\ for\ leadership|reel\ allowance\ benefits\ for\ leadership|reel\ allowance\ benefit\ for\ supervisors|reel\ allowance\ benefits\ for\ supervisors|reel\ allowance\ benefit\ of\ 200\ dollars|reel\ allowance\ benefits\ of\ 200\ dollars|reel\ allowance\ benefit\ for\ employees\ only|reel\ allowance\ benefits\ for\ employees\ only|reel\ allowance\ benefit\ up\ to\ \$50|reel\ allowance\ benefits\ up\ to\ \$50|reel\ allowance\ benefit\ \$50|reel\ allowance\ benefits\ \$50|reel\ allowance\ benefit\ \-\ free|reel\ allowance\ benefits\ \-\ free|reel\ allowance\ benefit\ starting\ now|reel\ allowance\ benefits\ starting\ now|unlimited\ reel\ allowance\ benefit|unlimited\ reel\ allowance\ benefits|unlimited\ reel\ allowance\ benefit\ program|full\ reel\ allowance\ benefit|full\ reel\ allowance\ benefits|full\ reel\ allowance\ benefit\ program|comprehensive\ reel\ allowance\ benefit|comprehensive\ reel\ allowance\ benefits|comprehensive\ reel\ allowance\ benefit\ program|onsite\ reel\ allowance\ benefit|onsite\ reel\ allowance\ benefits|onsite\ reel\ allowance\ benefit\ program|on\-site\ reel\ allowance\ benefit|on\-site\ reel\ allowance\ benefits|on\-site\ reel\ allowance\ benefit\ program|reel\ allowance\ benefit\ programme|reel\ allowance\ benefits\ programme|reel\ allowance\ benefit\ programmes|reel\ allowance\ benefit\ \(annual\)|reel\ allowance\ benefits\ \(annual\)|reel\ allowance\ benefit\ covered|reel\ allowance\ benefits\ covered|reel\ allowance\ benefit\ upon\ joining|reel\ allowance\ benefits\ upon\ joining|reel\ allowance\ benefit\ on\ joining|reel\ allowance\ benefit\ when\ you\ join|reel\ allowance\ benefit\ program:|reel\ allowance\ benefit\ program\?|reel\ allowance\ benefits\ program:|\*\*reel\ allowance\ benefit\ program\*\*|\*reel\ allowance\ benefit\ program\*|reel\ allowance\ benefit\ deals|reel\ allowance\ benefit\ offers|reel\ allowance\ benefits\ deals|reel\ allowance\ benefits\ offers|reel\ allowance\ benefit\ included\?|reel\ allowance\ benefits\ included\?|reel\ allowance\ benefit\ guaranteed|reel\ allowance\ benefits\ guaranteed|reel\ allowance\ benefit\ on\ us|reel\ allowance\ benefits\ on\ us|reel\ allowance\ benefit\ too|reel\ allowance\ benefits\ too|reel\ allowance\ benefit\ in\ pay|reel\ allowance\ benefits\ in\ pay|reel\ allowance\ benefit\ \(level\ 2\)|reel\ allowance\ benefits\ \(level\ 2\)|reel\ allowance\ benefit\ level\ 2|reel\ allowance\ benefits\ level\ 2|reel\ allowance\ benefit\ \(level\ 3\)|reel\ allowance\ benefit\ level\ 3|reel\ allowance\ benefit\ \(optional\)|reel\ allowance\ benefits\ \(optional\)|reel\ allowance\ benefit\ \(voluntary\)|reel\ allowance\ benefits\ \(voluntary\)|reel\ allowance\ benefit\ \(elective\)|reel\ allowance\ benefits\ \(elective\)|reel\ allowance\ benefit\ \(extra\)|reel\ allowance\ benefits\ \(extra\)|reel\ allowance\ benefit\ \(bonus\)|reel\ allowance\ benefits\ \(bonus\)|reel\ allowance\ benefit\ \(additional\)|reel\ allowance\ benefits\ \(additional\)|reel\ allowance\ benefit\ \(available\)|reel\ allowance\ benefits\ \(available\)|reel\ allowance\ benefit\ \(offered\)|reel\ allowance\ benefits\ \(offered\)|reel\ allowance\ benefit\ \(provided\)|reel\ allowance\ benefits\ \(provided\)|reel\ allowance\ benefit\ \(complimentary\)|reel\ allowance\ benefits\ \(complimentary\)|reel\ allowance\ benefit\ \(free\ of\ charge\)|reel\ allowance\ benefits\ \(free\ of\ charge\)|reel\ allowance\ benefit\ \(at\ no\ cost\)|reel\ allowance\ benefits\ \(at\ no\ cost\)|reel\ allowance\ benefit\ \(where\ applicable\)|reel\ allowance\ benefits\ \(where\ applicable\)|reel\ allowance\ benefit\ \(subject\ to\ availability\)|reel\ allowance\ benefits\ \(subject\ to\ availability\)|reel\ allowance\ benefit\ \(terms\ apply\)|reel\ allowance\ benefits\ \(terms\ apply\)|reel\ allowance\ benefit\ optional|reel\ allowance\ benefits\ optional|optional\ reel\ allowance\ benefit|optional\ reel\ allowance\ benefits|reel\ allowance\ optional\ benefit|reel\ allowance\ optional\ benefits|reel\ allowance\ benefit\ as\ an\ extra|reel\ allowance\ benefits\ as\ an\ extra|reel\ allowance\ benefit\ as\ a\ bonus|reel\ allowance\ benefits\ as\ a\ bonus|reel\ allowance\ benefit\ where\ applicable|reel\ allowance\ benefits\ where\ applicable|reel\ allowance\ benefit\ subject\ to\ availability|reel\ allowance\ benefits\ subject\ to\ availability|reel\ allowance\ benefit\ terms\ apply|reel\ allowance\ benefits\ terms\ apply|reel\ allowance\ benefit\ at\ no\ extra\ cost|reel\ allowance\ benefits\ at\ no\ extra\ cost|reel\ allowance\ benefit\ free\ of\ charge|reel\ allowance\ benefits\ free\ of\ charge|reel\ allowance\ benefit\ at\ no\ charge|reel\ allowance\ benefits\ at\ no\ charge|reel\ allowance\ benefit\ as\ part\ of\ compensation|reel\ allowance\ benefits\ as\ part\ of\ compensation|reel\ allowance\ benefit\ available\ now|reel\ allowance\ benefits\ available\ now|reel\ allowance\ benefit\ to\ employees|reel\ allowance\ benefits\ to\ employees|reel\ allowance\ benefit\ offering|reel\ allowance\ benefits\ offering|reel\ allowance\ benefit\ as\ well|reel\ allowance\ benefits\ as\ well|reel\ allowance\ benefit\ daily|reel\ allowance\ benefits\ daily|reel\ allowance\ benefit\ at\ work|reel\ allowance\ benefits\ at\ work|reel\ allowance\ benefit\ on\ site|reel\ allowance\ benefits\ on\ site|reel\ allowance\ benefit\ program\ at\ work|reel\ allowance\ benefit\ program\ on\ site|reel\ allowance\ benefit—included|reel\ allowance\ benefits—included|reel\ allowance\ benefit\ \&\ program|reel\ allowance\ benefits\ \&\ program|reel\ allowance\ benefit\ \(no\ cost\)|reel\ allowance\ benefits\ \(no\ cost\)|reel\ allowance\ benefit\ for\ the\ season|reel\ allowance\ benefits\ for\ the\ season|reel\ allowance\ benefit\ annual|reel\ allowance\ benefits\ annual|eligible\ for\ reel\ allowance\ benefit|eligible\ for\ reel\ allowance\ benefits|reel\ allowance\ benefit\ eligible|reel\ allowance\ benefits\ eligible|free\ reel\ allowance\ benefit\ \(optional\)|free\ reel\ allowance\ benefits\ \(optional\)|reel\ allowance\ benefit\ \(perk\)|reel\ allowance\ benefits\ \(perk\)|reel\ allowance\ benefit\ \(yearly\)|reel\ allowance\ benefits\ \(yearly\)|reel\ allowance\ benefit\ \(seasonal\)|reel\ allowance\ benefits\ \(seasonal\)|reel\ allowance\ benefit\ \(unlimited\)|reel\ allowance\ benefits\ \(unlimited\)|reel\ allowance\ benefit\ \(for\ all\)|reel\ allowance\ benefits\ \(for\ all\)|reel\ allowance\ benefit\ \(season\)|reel\ allowance\ benefits\ \(season\)|reel\ allowance\ benefit\ for\ cousin|reel\ allowance\ benefits\ for\ cousin|reel\ allowance\ benefit\ for\ son|reel\ allowance\ benefits\ for\ son|reel\ allowance\ benefit\ for\ daughter|reel\ allowance\ benefits\ for\ daughter|reel\ allowance\ benefit\ for\ brother|reel\ allowance\ benefits\ for\ brother|reel\ allowance\ benefit\ for\ sister|reel\ allowance\ benefits\ for\ sister|reel\ allowance\ benefit\ for\ husband|reel\ allowance\ benefits\ for\ husband|reel\ allowance\ benefit\ for\ wife|reel\ allowance\ benefits\ for\ wife|reel\ allowance\ benefit\ for\ niece|reel\ allowance\ benefits\ for\ niece|reel\ allowance\ benefit\ for\ nephew|reel\ allowance\ benefits\ for\ nephew|reel\ allowance\ benefit\ for\ uncle|reel\ allowance\ benefits\ for\ uncle|reel\ allowance\ benefit\ for\ aunt|reel\ allowance\ benefits\ for\ aunt|reel\ allowance\ benefit\ for\ grandchild|reel\ allowance\ benefits\ for\ grandchild|reel\ allowance\ benefit\ for\ sibling|reel\ allowance\ benefits\ for\ sibling|reel\ allowance\ benefit\ for\ parent|reel\ allowance\ benefits\ for\ parent|reel\ allowance\ benefit\ for\ mother|reel\ allowance\ benefits\ for\ mother|reel\ allowance\ benefit\ for\ father|reel\ allowance\ benefits\ for\ father|reel\ allowance\ benefit\ for\ child|reel\ allowance\ benefits\ for\ child|reel\ allowance\ benefit\ for\ spouse|reel\ allowance\ benefits\ for\ spouse|reel\ allowance\ benefit\ for\ partner|reel\ allowance\ benefits\ for\ partner|reel\ allowance\ benefit\ for\ dependent|reel\ allowance\ benefits\ for\ dependent|reel\ allowance\ benefit\ for\ retiree|reel\ allowance\ benefits\ for\ retiree|reel\ allowance\ benefit\ for\ veteran|reel\ allowance\ benefits\ for\ veteran|reel\ allowance\ benefit\ for\ senior|reel\ allowance\ benefits\ for\ senior|reel\ allowance\ benefit\ for\ grandparent|reel\ allowance\ benefits\ for\ grandparent|reel\ allowance\ benefit\ for\ toddler|reel\ allowance\ benefits\ for\ toddler|reel\ allowance\ benefit\ for\ infant|reel\ allowance\ benefits\ for\ infant|reel\ allowance\ benefit\ for\ baby|reel\ allowance\ benefits\ for\ baby|reel\ allowance\ benefit\ for\ teen|reel\ allowance\ benefits\ for\ teen|reel\ allowance\ benefit\ for\ teenager|reel\ allowance\ benefits\ for\ teenager|reel\ allowance\ benefit\ for\ adult|reel\ allowance\ benefits\ for\ adult|reel\ allowance\ benefit\ for\ woman|reel\ allowance\ benefits\ for\ woman|reel\ allowance\ benefit\ for\ man|reel\ allowance\ benefits\ for\ man|reel\ allowance\ benefit\ for\ girl|reel\ allowance\ benefits\ for\ girl|reel\ allowance\ benefit\ for\ boy|reel\ allowance\ benefits\ for\ boy|reel\ allowance\ benefit\ for\ your\ family|reel\ allowance\ benefits\ for\ your\ family|reel\ allowance\ benefit\ for\ family|reel\ allowance\ benefits\ for\ family|reel\ allowance\ benefit\ for\ your\ friends|reel\ allowance\ benefits\ for\ your\ friends|reel\ allowance\ benefit\ program\ included|reel\ allowance\ benefits\ program\ included|reel\ allowance\ benefit\ package\ included|reel\ allowance\ benefits\ package\ included|reel\ allowance\ benefit\ plan\ included|reel\ allowance\ benefits\ plan\ included|reel\ allowance\ benefit\ for\ coworkers|reel\ allowance\ benefits\ for\ coworkers|reel\ allowance\ benefit\ for\ co\-workers|reel\ allowance\ benefits\ for\ co\-workers|reel\ allowance\ benefit\ for\ coworker|reel\ allowance\ benefits\ for\ coworker|reel\ allowance\ benefit\ tomorrow|reel\ allowance\ benefits\ tomorrow|reel\ allowance\ benefit\ forever|reel\ allowance\ benefits\ forever|reel\ allowance\ benefit\ plus|reel\ allowance\ benefits\ plus|reel\ allowance\ benefit\ tonight|reel\ allowance\ benefits\ tonight|reel\ allowance\ benefit\ always|reel\ allowance\ benefits\ always|reel\ allowance\ benefit\ gym|reel\ allowance\ benefits\ gym|reel\ allowance\ benefit\ \(gym\)|reel\ allowance\ benefits\ \(gym\)|reel\ allowance\ benefit\ for\ friend|reel\ allowance\ benefits\ for\ friend|reel\ allowance\ benefit\ for\ friends|reel\ allowance\ benefits\ for\ friends|reel\ allowance\ benefit\ for\ grandma|reel\ allowance\ benefits\ for\ grandma|reel\ allowance\ benefit\ for\ grandpa|reel\ allowance\ benefits\ for\ grandpa|reel\ allowance\ benefit\ for\ roommate|reel\ allowance\ benefits\ for\ roommate|reel\ allowance\ benefit\ for\ boyfriend|reel\ allowance\ benefits\ for\ boyfriend|reel\ allowance\ benefit\ for\ girlfriend|reel\ allowance\ benefits\ for\ girlfriend|reel\ allowance\ benefit\ of\ \$650|reel\ allowance\ benefits\ of\ \$650|reel\ allowance\ benefit\ worth\ \$650|reel\ allowance\ benefits\ worth\ \$650|reel\ allowance\ benefit\ up\ to\ \$650|reel\ allowance\ benefits\ up\ to\ \$650|reel\ allowance\ benefit\ \$650|reel\ allowance\ benefits\ \$650|reel\ allowance\ benefit\ of\ \$750|reel\ allowance\ benefits\ of\ \$750|reel\ allowance\ benefit\ worth\ \$750|reel\ allowance\ benefits\ worth\ \$750|reel\ allowance\ benefit\ up\ to\ \$750|reel\ allowance\ benefits\ up\ to\ \$750|reel\ allowance\ benefit\ \$750|reel\ allowance\ benefits\ \$750|reel\ allowance\ benefit\ of\ \$850|reel\ allowance\ benefits\ of\ \$850|reel\ allowance\ benefit\ worth\ \$850|reel\ allowance\ benefits\ worth\ \$850|reel\ allowance\ benefit\ up\ to\ \$850|reel\ allowance\ benefits\ up\ to\ \$850|reel\ allowance\ benefit\ \$850|reel\ allowance\ benefits\ \$850|reel\ allowance\ benefit\ \(pool\)|reel\ allowance\ benefits\ \(pool\)|reel\ allowance\ benefit\ \(court\)|reel\ allowance\ benefits\ \(court\)|reel\ allowance\ benefit\ \(field\)|reel\ allowance\ benefits\ \(field\)|reel\ allowance\ benefit\ \(track\)|reel\ allowance\ benefits\ \(track\)|reel\ allowance\ benefit\ \(rink\)|reel\ allowance\ benefits\ \(rink\)|reel\ allowance\ benefit\ \(studio\)|reel\ allowance\ benefits\ \(studio\)|reel\ allowance\ benefit"|reel\ allowance\ benefits"|reel\ allowance\ benefit'|reel\ allowance\ benefits'|reel\ allowance\ benefit\]|reel\ allowance\ benefits\]|reel\ allowance\ benefit\}|reel\ allowance\ benefits\}|reel\ allowance\ benefit”|reel\ allowance\ benefits”|reel\ allowance\ benefit’|reel\ allowance\ benefits’|reel\ allowance\ benefit»|reel\ allowance\ benefits»|employer\ reel\ allowance\ benefit|employer\ reel\ allowance\ benefits|reel\ allowance\ benefit\ paid|reel\ allowance\ benefits\ paid|reel\ allowance\ benefit\ quarterly|reel\ allowance\ benefits\ quarterly|reel\ allowance\ benefit\ 2x\ a\ month|reel\ allowance\ benefits\ 2x\ a\ month|reel\ allowance\ benefit\ 2x\ per\ month|reel\ allowance\ benefits\ 2x\ per\ month|reel\ allowance\ benefit\ 2x\ monthly|reel\ allowance\ benefits\ 2x\ monthly|\-\ reel\ allowance\ benefit|\-\ reel\ allowance\ benefits|•\ reel\ allowance\ benefit|•\ reel\ allowance\ benefits|·\ reel\ allowance\ benefit|·\ reel\ allowance\ benefits|reel\ allowance\ benefit\ —|reel\ allowance\ benefits\ —|reel\ allowance\ benefit\ •|reel\ allowance\ benefits\ •|reel\ allowance\ benefit\ \(sauna\)|reel\ allowance\ benefits\ \(sauna\)|reel\ allowance\ benefit\ \(spa\)|reel\ allowance\ benefits\ \(spa\)|reel\ allowance\ benefit\ sauna|reel\ allowance\ benefits\ sauna|reel\ allowance\ benefit\ spa|reel\ allowance\ benefits\ spa|reel\ allowance\ benefit\ for\ pets|reel\ allowance\ benefits\ for\ pets|reel\ allowance\ benefit\ for\ pet|reel\ allowance\ benefits\ for\ pet|reel\ allowance\ benefit\ plus\ perks|reel\ allowance\ benefits\ plus\ perks|reel\ allowance\ benefit\ plus\ benefits|reel\ allowance\ benefits\ plus\ benefits|reel\ allowance\ benefit\ plus\ extras|reel\ allowance\ benefits\ plus\ extras|reel\ allowance\ benefit\ plus\ rewards|reel\ allowance\ benefits\ plus\ rewards|reel\ allowance\ benefit\ plus\ bonuses|reel\ allowance\ benefits\ plus\ bonuses|reel\ allowance\ benefit\ of\ \$450|reel\ allowance\ benefits\ of\ \$450|reel\ allowance\ benefit\ worth\ \$450|reel\ allowance\ benefits\ worth\ \$450|reel\ allowance\ benefit\ up\ to\ \$450|reel\ allowance\ benefits\ up\ to\ \$450|reel\ allowance\ benefit\ \$450|reel\ allowance\ benefits\ \$450|reel\ allowance\ benefit\ of\ \$550|reel\ allowance\ benefits\ of\ \$550|reel\ allowance\ benefit\ worth\ \$550|reel\ allowance\ benefits\ worth\ \$550|reel\ allowance\ benefit\ up\ to\ \$550|reel\ allowance\ benefits\ up\ to\ \$550|reel\ allowance\ benefit\ \$550|reel\ allowance\ benefits\ \$550|reel\ allowance\ benefit\ of\ \$350|reel\ allowance\ benefits\ of\ \$350|reel\ allowance\ benefit\ worth\ \$350|reel\ allowance\ benefits\ worth\ \$350|reel\ allowance\ benefit\ up\ to\ \$350|reel\ allowance\ benefits\ up\ to\ \$350|reel\ allowance\ benefit\ \$350|reel\ allowance\ benefits\ \$350|\$350\ reel\ allowance\ benefit|\$350\ reel\ allowance\ benefits|up\ to\ \$350\ reel\ allowance\ benefit|up\ to\ \$350\ reel\ allowance\ benefits|reel\ allowance\ benefit\ of\ \$1050|reel\ allowance\ benefits\ of\ \$1050|reel\ allowance\ benefit\ worth\ \$1050|reel\ allowance\ benefits\ worth\ \$1050|reel\ allowance\ benefit\ up\ to\ \$1050|reel\ allowance\ benefits\ up\ to\ \$1050|reel\ allowance\ benefit\ \$1050|reel\ allowance\ benefits\ \$1050|\$1050\ reel\ allowance\ benefit|\$1050\ reel\ allowance\ benefits|up\ to\ \$1050\ reel\ allowance\ benefit|up\ to\ \$1050\ reel\ allowance\ benefits|reel\ allowance\ benefit\ for\ dogs|reel\ allowance\ benefits\ for\ dogs|reel\ allowance\ benefit\ for\ cats|reel\ allowance\ benefits\ for\ cats|reel\ allowance\ benefit\ for\ pet\ owners|reel\ allowance\ benefits\ for\ pet\ owners|reel\ allowance\ benefit\ \(dogs\)|reel\ allowance\ benefits\ \(dogs\)|reel\ allowance\ benefit\ \(cats\)|reel\ allowance\ benefits\ \(cats\)|reel\ allowance\ benefit\ 3x\ a\ month|reel\ allowance\ benefits\ 3x\ a\ month|reel\ allowance\ benefit\ 3x\ per\ month|reel\ allowance\ benefits\ 3x\ per\ month|reel\ allowance\ benefit\ 3x\ monthly|reel\ allowance\ benefits\ 3x\ monthly|reel\ allowance\ benefit\ twice\ per\ month|reel\ allowance\ benefits\ twice\ per\ month|reel\ allowance\ benefit\ once\ per\ month|reel\ allowance\ benefits\ once\ per\ month|reel\ allowance\ benefit\ for\ teams|reel\ allowance\ benefits\ for\ teams|reel\ allowance\ benefit\ for\ the\ teams|reel\ allowance\ benefits\ for\ the\ teams|reel\ allowance\ benefit\ payment|reel\ allowance\ benefits\ payment|reel\ allowance\ benefit\ payments|reel\ allowance\ benefits\ payments|reel\ allowance\ benefit\ contribution|reel\ allowance\ benefits\ contribution|reel\ allowance\ benefit\ contributions|reel\ allowance\ benefits\ contributions|reel\ allowance\ benefit\ program\ \$400|reel\ allowance\ benefits\ program\ \$400|reel\ allowance\ benefit\ package\ \$400|reel\ allowance\ benefits\ package\ \$400|reel\ allowance\ benefit\ plan\ \$400|reel\ allowance\ benefits\ plan\ \$400|reel\ allowance\ benefit\ program\ worth\ \$400|reel\ allowance\ benefits\ program\ worth\ \$400|reel\ allowance\ benefit\ package\ worth\ \$400|reel\ allowance\ benefits\ package\ worth\ \$400|free\ reel\ allowance\ benefit\ \$400|free\ reel\ allowance\ benefits\ \$400|reel\ allowance\ benefit\ for\ staff\?|reel\ allowance\ benefits\ for\ staff\?|reel\ allowance\ benefit\ for\ employees\?|reel\ allowance\ benefits\ for\ employees\?|reel\ allowance\ benefit\ for\ staff:|reel\ allowance\ benefits\ for\ staff:|reel\ allowance\ benefit\ for\ employees:|reel\ allowance\ benefits\ for\ employees:|reel\ allowance\ benefit\ for\ team\?|reel\ allowance\ benefits\ for\ team\?|reel\ allowance\ benefit\ for\ teams\?|reel\ allowance\ benefits\ for\ teams\?|reel\ allowance\ benefits\ for\ directors|reel\ allowance\ benefits\ on\ joining|the\ reel\ allowance\ benefits\ for\ employees|reel\ allowance\ benefits\ package\ provided|reel\ allowance\ benefits\ for\ gig\ workers|reel\ allowance\ benefits\ worth\ \$200|reel\ allowance\ benefits\ program\ on\ site|reel\ allowance\ benefit\ \$250|reel\ allowance\ benefit\ for\ ferrets|reel\ allowance\ benefits\ for\ ferrets|reel\ allowance\ benefit\ administration|reel\ allowance\ benefits\ administration|reel\ allowance\ benefit\ provided\ monthly|reel\ allowance\ benefits\ provided\ monthly|reel\ allowance\ benefits\ for\ nurses|reel\ allowance\ benefits\ for\ drivers|reel\ allowance\ benefit\ for\ all\ nurses|reel\ allowance\ benefits\ for\ all\ nurses|reel\ allowance\ benefit\ of\ \$12345|reel\ allowance\ benefits\ of\ \$12345|reel\ allowance\ benefit\ worth\ \$12345|reel\ allowance\ benefits\ worth\ \$12345|reel\ allowance\ benefit\ up\ to\ \$12345|reel\ allowance\ benefits\ up\ to\ \$12345|reel\ allowance\ benefit\ \$12345|reel\ allowance\ benefits\ \$12345|\$12345\ reel\ allowance\ benefit|\$12345\ reel\ allowance\ benefits|up\ to\ \$12345\ reel\ allowance\ benefit|up\ to\ \$12345\ reel\ allowance\ benefits|a\ reel\-allowance\-benefits|a\ reel\-allowance\-benefit\ program|a\ reel\-allowance\-benefits\ program|a\ reel\-allowance\-benefit\ plan|a\ reel\-allowance\-benefits\ plan|a\ reel\-allowance\-benefit\ package|a\ reel\-allowance\-benefits\ package|the\ reel\-allowance\-benefit\ program|the\ reel\-allowance\-benefits\ program|the\ reel\-allowance\-benefit\ plan|the\ reel\-allowance\-benefits\ plan|the\ reel\-allowance\-benefit\ package|the\ reel\-allowance\-benefits\ package|complimentary\ reel\ allowance\ benefit\ for\ volunteers|complimentary\ reel\ allowance\ benefits\ for\ volunteers|complimentary\ reel\ allowance\ benefit\ for\ dependents|complimentary\ reel\ allowance\ benefits\ for\ dependents|complimentary\ reel\ allowance\ benefit\ for\ staff|complimentary\ reel\ allowance\ benefits\ for\ staff|complimentary\ reel\ allowance\ benefit\ for\ employees|complimentary\ reel\ allowance\ benefits\ for\ employees|complimentary\ reel\-allowance\-benefit|complimentary\ reel\-allowance\-benefits|yearly\ reel\ allowance\ benefit\ for\ volunteers|yearly\ reel\ allowance\ benefits\ for\ volunteers|yearly\ reel\ allowance\ benefit\ for\ dependents|yearly\ reel\ allowance\ benefits\ for\ dependents|yearly\ reel\ allowance\ benefit\ for\ staff|yearly\ reel\ allowance\ benefits\ for\ staff|yearly\ reel\ allowance\ benefit\ for\ employees|yearly\ reel\ allowance\ benefits\ for\ employees|yearly\ reel\-allowance\-benefit|yearly\ reel\-allowance\-benefits|reel\ allowance\ benefit\ for\ all\ volunteers|reel\ allowance\ benefits\ for\ all\ volunteers|reel\ allowance\ benefit\ for\ all\ dependents|reel\ allowance\ benefits\ for\ all\ dependents|reel\ allowance\ benefit\ program\ for\ volunteers|reel\ allowance\ benefits\ program\ for\ volunteers|reel\ allowance\ benefit\ program\ for\ dependents|reel\ allowance\ benefits\ program\ for\ dependents|reel\ allowance\ benefit\ plan\ for\ volunteers|reel\ allowance\ benefits\ plan\ for\ volunteers|reel\ allowance\ benefit\ plan\ for\ dependents|reel\ allowance\ benefits\ plan\ for\ dependents|the\ reel\ allowance\-benefit|free\ reel\-allowance\-benefit|free\ reel\-allowance\-benefits|monthly\ reel\-allowance\-benefit|monthly\ reel\-allowance\-benefits|our\ reel\-allowance\-benefit|our\ reel\-allowance\-benefits|your\ reel\-allowance\-benefit|your\ reel\-allowance\-benefits|with\ reel\-allowance\-benefit|with\ reel\-allowance\-benefits|includes\ reel\-allowance\-benefit|includes\ reel\-allowance\-benefits|includes\ a\ reel\-allowance\-benefit|includes\ a\ reel\-allowance\-benefits|includes\ the\ reel\-allowance\-benefit|includes\ the\ reel\-allowance\-benefits|with\ a\ reel\-allowance\-benefit|with\ a\ reel\-allowance\-benefits|with\ the\ reel\-allowance\-benefit|with\ the\ reel\-allowance\-benefits|free\ reel\ allowance\-benefit|free\ reel\ allowance\-benefits|monthly\ reel\ allowance\-benefit|monthly\ reel\ allowance\-benefits|our\ reel\ allowance\-benefit|our\ reel\ allowance\-benefits|reel\-allowance\-benefit\ program|reel\-allowance\-benefits\ program|free\ reel\-allowance\-benefit\ program|monthly\ reel\-allowance\-benefit\ program|reel\-allowance\-benefit\ plan|reel\-allowance\-benefits\ plan|free\ reel\-allowance\-benefit\ plan|monthly\ reel\-allowance\-benefit\ plan|reel\-allowance\-benefit\ package|reel\-allowance\-benefits\ package|free\ reel\-allowance\-benefit\ package|monthly\ reel\-allowance\-benefit\ package|\(reel\-allowance\-benefit\)|\(reel\-allowance\-benefits\)|\(reel\ allowance\ benefits\)|\(reel\-allowance\ benefit\)|\(reel\-allowance\ benefits\)|reel\-allowance\-benefit\.\.\.|reel\-allowance\-benefits\.\.\.|excellent\ reel\ allowance\ benefit|excellent\ reel\ allowance\ benefits|excellent\ reel\-allowance\-benefit|excellent\ reel\-allowance\-benefits|generous\ reel\-allowance\-benefit|generous\ reel\-allowance\-benefits|a\ generous\ reel\ allowance\ benefit|a\ generous\ reel\ allowance\ benefits|a\ generous\ reel\-allowance\-benefit|a\ generous\ reel\-allowance\-benefits|the\ generous\ reel\ allowance\ benefit|the\ generous\ reel\ allowance\ benefits|the\ generous\ reel\-allowance\-benefit|the\ generous\ reel\-allowance\-benefits|great\ reel\-allowance\-benefit|great\ reel\-allowance\-benefits|fantastic\ reel\ allowance\ benefit|fantastic\ reel\ allowance\ benefits|fantastic\ reel\-allowance\-benefit|fantastic\ reel\-allowance\-benefits|amazing\ reel\-allowance\-benefit|amazing\ reel\-allowance\-benefits|superb\ reel\ allowance\ benefit|superb\ reel\ allowance\ benefits|superb\ reel\-allowance\-benefit|superb\ reel\-allowance\-benefits|outstanding\ reel\-allowance\-benefit|outstanding\ reel\-allowance\-benefits|incredible\ reel\ allowance\ benefit|incredible\ reel\ allowance\ benefits|incredible\ reel\-allowance\-benefit|incredible\ reel\-allowance\-benefits|reel\ allowance\ benefit\ provided\ to\ staff|reel\ allowance\ benefits\ provided\ to\ staff|reel\ allowance\ benefit\ provided\ to\ employees|reel\ allowance\ benefits\ provided\ to\ employees|reel\ allowance\ benefit\ provided\ to\ all\ staff|reel\ allowance\ benefits\ provided\ to\ all\ staff|reel\ allowance\ benefit\ provided\ to\ all\ employees|reel\ allowance\ benefits\ provided\ to\ all\ employees|reel\ allowance\ benefit\ on\ offer|reel\ allowance\ benefits\ on\ offer|reel\ allowance\ benefit\ after\ 30\ days|reel\ allowance\ benefits\ after\ 30\ days|reel\ allowance\ benefit\ after\ 60\ days|reel\ allowance\ benefits\ after\ 60\ days|reel\ allowance\ benefit\ after\ 90\ days|reel\ allowance\ benefits\ after\ 90\ days|reel\ allowance\ benefit\ after\ 3\ months|reel\ allowance\ benefits\ after\ 3\ months|reel\ allowance\ benefit\ after\ six\ months|reel\ allowance\ benefits\ after\ six\ months|reel\ allowance\ benefits\ worth\ \$500|reel\ allowance\ benefits\ worth\ \$100|reel\ allowance\ benefit\ valued\ at\ \$500|reel\ allowance\ benefits\ valued\ at\ \$500|reel\ allowance\ benefit\ worth\ 500|reel\ allowance\ benefits\ worth\ 500|reel\ allowance\ benefit\ worth\ 500\ dollars|reel\ allowance\ benefits\ worth\ 500\ dollars|a\ reel\ allowance\ benefit\ on\ offer|the\ reel\ allowance\ benefit\ on\ offer|reel﻿allowance﻿benefit|reel﻿allowance﻿benefits|reel\ allowance﻿benefit|reel\ allowance﻿benefits|reel﻿allowance\ benefit|plus\ a\ reel\ allowance\ benefit|plus\ a\ reel\ allowance\ benefits|plus\ a\ reel\-allowance\-benefit|plus\ a\ reel\-allowance\-benefits|also\ a\ reel\ allowance\ benefit|also\ a\ reel\ allowance\ benefits|also\ a\ reel\-allowance\-benefit|also\ a\ reel\-allowance\-benefits|plus\ the\ reel\ allowance\ benefit|plus\ the\ reel\ allowance\ benefits|plus\ the\ reel\-allowance\-benefit|plus\ the\ reel\-allowance\-benefits|also\ the\ reel\ allowance\ benefit|also\ the\ reel\ allowance\ benefits|also\ the\ reel\-allowance\-benefit|also\ the\ reel\-allowance\-benefits|plus\ reel\-allowance\-benefit|plus\ reel\-allowance\-benefits|also\ reel\-allowance\-benefit|also\ reel\-allowance\-benefits|reel\ allowance\ benefit\ worth\ up\ to\ \$500|reel\ allowance\ benefits\ worth\ up\ to\ \$500|reel\ allowance\ benefit\ worth\ up\ to\ \$100|reel\ allowance\ benefits\ worth\ up\ to\ \$100|reel\ allowance\ benefit\ worth\ up\ to\ \$250|reel\ allowance\ benefits\ worth\ up\ to\ \$250|reel\ allowance\ benefit\ worth\ up\ to\ \$1000|reel\ allowance\ benefits\ worth\ up\ to\ \$1000|reel\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|reel\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|reel\ allowance\ benefit\ on\ offer\ now|reel\ allowance\ benefits\ on\ offer\ now|reel\ allowance\ benefit\ after\ three\ months|reel\ allowance\ benefits\ after\ three\ months|reel\ allowance\ benefit\ after\ 6\ months|reel\ allowance\ benefits\ after\ 6\ months|reel\ allowance\ benefit\ after\ one\ year|reel\ allowance\ benefits\ after\ one\ year|reel\ allowance\ benefit\ after\ 1\ year|reel\ allowance\ benefits\ after\ 1\ year|reel\ allowance\ benefit\ after\ 12\ months|reel\ allowance\ benefits\ after\ 12\ months|reel\ allowance\ benefit\ from\ day\ 1|reel\ allowance\ benefits\ from\ day\ 1|reel\ allowance\ benefit\ starting\ day\ one|reel\ allowance\ benefits\ starting\ day\ one|reel\ allowance\ benefit\ after\ 90\ days\ of\ employment|reel\ allowance\ benefits\ after\ 90\ days\ of\ employment|reel\ allowance\ benefit\ provided\ to\ all\ team\ members|reel\ allowance\ benefits\ provided\ to\ all\ team\ members|reel\ allowance\ benefits\ for\ all\ team\ members|a\ reel\ allowance\ benefit\ worth\ \$500|the\ reel\ allowance\ benefit\ worth\ \$500|a\ reel\ allowance\ benefits\ on\ offer|the\ reel\ allowance\ benefits\ on\ offer|a\ reel\ allowance\ benefit\ on\ offer\ now|the\ reel\ allowance\ benefit\ on\ offer\ now|plus\ a\ reel\ allowance\ benefit\ program|also\ a\ reel\ allowance\ benefit\ program|reel\ allowance\ benefit\ program\ on\ offer|reel\ allowance\ benefits\ program\ on\ offer|reel\ allowance\ benefit\ perk\ on\ offer|reel\ allowance\ benefits\ perk\ on\ offer|reel\ allowance\ benefit\ etc|reel\ allowance\ benefits\ etc|reel\ allowance\ benefit\ etc\.|reel\ allowance\ benefits\ etc\.|reel\ allowance\ benefit\ provided!|reel\ allowance\ benefits\ provided!|reel\ allowance\ benefit\ as\ standard|reel\ allowance\ benefits\ as\ standard|reel\ allowance\ benefit\ included\ now|reel\ allowance\ benefits\ included\ now|reel\ allowance\ benefit\ included\ daily|reel\ allowance\ benefits\ included\ daily|reel\ allowance\ benefit\ included\ weekly|reel\ allowance\ benefits\ included\ weekly|reel\ allowance\ benefit\ included\ monthly|reel\ allowance\ benefits\ included\ monthly|reel\ allowance\ benefit\ included\ today|reel\ allowance\ benefits\ included\ today|reel\ allowance\ benefit\ provided\ now|reel\ allowance\ benefits\ provided\ now|reel\ allowance\ benefit\ provided\ daily|reel\ allowance\ benefits\ provided\ daily|reel\ allowance\ benefit\ provided\ today|reel\ allowance\ benefits\ provided\ today|a\ reel\ allowance\ benefit!|a\ reel\ allowance\ benefits!|the\ reel\ allowance\ benefit!|a\ reel\ allowance\ benefit\ included\ now|the\ reel\ allowance\ benefit\ included\ now|a\ reel\ allowance\ benefit\ etc|the\ reel\ allowance\ benefit\ etc|reel\-allowance\-benefit\ etc|reel\-allowance\-benefits\ etc|reel\-allowance\-benefit\ included\ now|reel\-allowance\-benefits\ included\ now|reel\ allowance\ benefit\ upon\ hire|reel\ allowance\ benefits\ upon\ hire|reel\ allowance\ benefit\ on\ hire|reel\ allowance\ benefits\ on\ hire|reel\ allowance\ benefit\ at\ hire|reel\ allowance\ benefits\ at\ hire|reel\ allowance\ benefit\ upon\ hiring|reel\ allowance\ benefits\ upon\ hiring|reel\ allowance\ benefit\ when\ hired|reel\ allowance\ benefits\ when\ hired|reel\ allowance\ benefit\ after\ hiring|reel\ allowance\ benefits\ after\ hiring|reel\ allowance\ benefit\ upon\ starting|reel\ allowance\ benefits\ upon\ starting|reel\ allowance\ benefit\ on\ starting|reel\ allowance\ benefits\ on\ starting|reel\ allowance\ benefit\ upon\ joining\ us|reel\ allowance\ benefits\ upon\ joining\ us|reel\ allowance\ benefit\ upon\ employment|reel\ allowance\ benefits\ upon\ employment|reel\ allowance\ benefit\ on\ employment|reel\ allowance\ benefits\ on\ employment|reel\ allowance\ benefit\ from\ hire|reel\ allowance\ benefits\ from\ hire|reel\ allowance\ benefit\ upon\ onboarding|reel\ allowance\ benefits\ upon\ onboarding|reel\ allowance\ benefit\ after\ onboarding|reel\ allowance\ benefits\ after\ onboarding|reel\ allowance\ benefit\ upon\ acceptance|reel\ allowance\ benefits\ upon\ acceptance|reel\ allowance\ benefit\ on\ acceptance|reel\ allowance\ benefits\ on\ acceptance|a\ reel\ allowance\ benefit\ upon\ hire|the\ reel\ allowance\ benefit\ upon\ hire|reel\-allowance\-benefit\ upon\ hire|reel\-allowance\-benefits\ upon\ hire|reel\ allowance\ benefit\ effective\ immediately|reel\ allowance\ benefits\ effective\ immediately|reel\ allowance\ benefit\ effective\ on\ hire|reel\ allowance\ benefits\ effective\ on\ hire|reel\ allowance\ benefit\ effective\ upon\ hire|reel\ allowance\ benefits\ effective\ upon\ hire|reel\ allowance\ benefit\ starting\ immediately|reel\ allowance\ benefits\ starting\ immediately|reel\ allowance\ benefit\ available\ immediately|reel\ allowance\ benefits\ available\ immediately|reel\ allowance\ benefit\ from\ the\ start|reel\ allowance\ benefits\ from\ the\ start|reel\ allowance\ benefit\ right\ away|reel\ allowance\ benefits\ right\ away|reel\ allowance\ benefit\ on\ day\ one|reel\ allowance\ benefits\ on\ day\ one|reel\ allowance\ benefit\ from\ your\ first\ day|reel\ allowance\ benefits\ from\ your\ first\ day|reel\ allowance\ benefit\ on\ your\ first\ day|reel\ allowance\ benefits\ on\ your\ first\ day|reel\ allowance\ benefit\ from\ your\ start\ date|reel\ allowance\ benefits\ from\ your\ start\ date|reel\ allowance\ benefit\ on\ your\ start\ date|reel\ allowance\ benefits\ on\ your\ start\ date|reel\ allowance\ benefit\ upon\ your\ start\ date|reel\ allowance\ benefits\ upon\ your\ start\ date|reel\ allowance\ benefit\ effective\ day\ one|reel\ allowance\ benefits\ effective\ day\ one|reel\ allowance\ benefit\ starting\ day\ 1|reel\ allowance\ benefits\ starting\ day\ 1|reel\ allowance\ benefit\ from\ the\ first\ day|reel\ allowance\ benefits\ from\ the\ first\ day|a\ reel\ allowance\ benefit\ effective\ immediately|the\ reel\ allowance\ benefit\ effective\ immediately|reel\-allowance\-benefit\ effective\ immediately|reel\-allowance\-benefits\ effective\ immediately|reel\ allowance\ benefit\ on\ request|reel\ allowance\ benefits\ on\ request|reel\ allowance\ benefit\ upon\ request|reel\ allowance\ benefits\ upon\ request|reel\ allowance\ benefit\ by\ request|reel\ allowance\ benefits\ by\ request|reel\ allowance\ benefit\ available\ on\ request|reel\ allowance\ benefits\ available\ on\ request|reel\ allowance\ benefit\ available\ upon\ request|reel\ allowance\ benefits\ available\ upon\ request|reel\ allowance\ benefit\ on\ demand|reel\ allowance\ benefits\ on\ demand|reel\ allowance\ benefit\ upon\ demand|reel\ allowance\ benefits\ upon\ demand|reel\ allowance\ benefit\ by\ demand|reel\ allowance\ benefits\ by\ demand|reel\ allowance\ benefit\ available\ on\ demand|reel\ allowance\ benefits\ available\ on\ demand|reel\ allowance\ benefit\ when\ requested|reel\ allowance\ benefits\ when\ requested|reel\ allowance\ benefit\ if\ requested|reel\ allowance\ benefits\ if\ requested|reel\ allowance\ benefit\ as\ requested|reel\ allowance\ benefits\ as\ requested|reel\ allowance\ benefit\ on\ application|reel\ allowance\ benefits\ on\ application|reel\ allowance\ benefit\ upon\ application|reel\ allowance\ benefits\ upon\ application|reel\ allowance\ benefit\ by\ application|reel\ allowance\ benefits\ by\ application|reel\ allowance\ benefit\ when\ you\ apply|reel\ allowance\ benefits\ when\ you\ apply|a\ reel\ allowance\ benefit\ on\ request|the\ reel\ allowance\ benefit\ on\ request|reel\-allowance\-benefit\ on\ request|reel\-allowance\-benefits\ on\ request|reel\ allowance\ benefit\ tax\-free|reel\ allowance\ benefits\ tax\-free|reel\ allowance\ benefit\ tax\ free|reel\ allowance\ benefits\ tax\ free|reel\ allowance\ benefit\ pre\-tax|reel\ allowance\ benefits\ pre\-tax|reel\ allowance\ benefit\ post\-tax|reel\ allowance\ benefits\ post\-tax|reel\ allowance\ benefit\ after\ tax|reel\ allowance\ benefits\ after\ tax|reel\ allowance\ benefit\ before\ tax|reel\ allowance\ benefits\ before\ tax|reel\ allowance\ benefit\ tax\ exempt|reel\ allowance\ benefits\ tax\ exempt|reel\ allowance\ benefit\ tax\-exempt|reel\ allowance\ benefits\ tax\-exempt|reel\ allowance\ benefit\ grossed\ up|reel\ allowance\ benefits\ grossed\ up|reel\ allowance\ benefit\ net\ of\ tax|reel\ allowance\ benefits\ net\ of\ tax|reel\ allowance\ benefit\ tax\ advantaged|reel\ allowance\ benefits\ tax\ advantaged|reel\ allowance\ benefit\ tax\-advantaged|reel\ allowance\ benefits\ tax\-advantaged|reel\ allowance\ benefit\ with\ tax\ relief|reel\ allowance\ benefits\ with\ tax\ relief|reel\ allowance\ benefit\ including\ tax\ relief|reel\ allowance\ benefits\ including\ tax\ relief|reel\ allowance\ benefit\ tax\ deductible|reel\ allowance\ benefits\ tax\ deductible|reel\ allowance\ benefit\ tax\-deductible|reel\ allowance\ benefits\ tax\-deductible|a\ reel\ allowance\ benefit\ tax\-free|the\ reel\ allowance\ benefit\ tax\-free|reel\-allowance\-benefit\ tax\-free|reel\-allowance\-benefits\ tax\-free|reel\ allowance\ benefit\ paid\ in\ cash|reel\ allowance\ benefits\ paid\ in\ cash|reel\ allowance\ benefit\ paid\ by\ card|reel\ allowance\ benefits\ paid\ by\ card|reel\ allowance\ benefit\ paid\ via\ payroll|reel\ allowance\ benefits\ paid\ via\ payroll|reel\ allowance\ benefit\ in\ cash|reel\ allowance\ benefits\ in\ cash|reel\ allowance\ benefit\ by\ cheque|reel\ allowance\ benefits\ by\ cheque|reel\ allowance\ benefit\ by\ check|reel\ allowance\ benefits\ by\ check|reel\ allowance\ benefit\ via\ bank\ transfer|reel\ allowance\ benefits\ via\ bank\ transfer|reel\ allowance\ benefit\ by\ bank\ transfer|reel\ allowance\ benefits\ by\ bank\ transfer|reel\ allowance\ benefit\ direct\ deposit|reel\ allowance\ benefits\ direct\ deposit|reel\ allowance\ benefit\ in\ advance|reel\ allowance\ benefits\ in\ advance|reel\ allowance\ benefit\ in\ arrears|reel\ allowance\ benefits\ in\ arrears|reel\ allowance\ benefit\ upfront|reel\ allowance\ benefits\ upfront|reel\ allowance\ benefit\ on\ payday|reel\ allowance\ benefits\ on\ payday|reel\ allowance\ benefit\ paid\ monthly|reel\ allowance\ benefits\ paid\ monthly|reel\ allowance\ benefit\ paid\ weekly|reel\ allowance\ benefits\ paid\ weekly|reel\ allowance\ benefit\ paid\ annually|reel\ allowance\ benefits\ paid\ annually|a\ reel\ allowance\ benefit\ paid\ in\ cash|the\ reel\ allowance\ benefit\ paid\ in\ cash|reel\-allowance\-benefit\ paid\ in\ cash|reel\-allowance\-benefits\ paid\ in\ cash|reel\ allowance\ benefit;\ paid|reel\ allowance\ benefits;\ paid|reel\ allowance\ benefit;\ funded|reel\ allowance\ benefits;\ funded|\$36\ reel\ allowance\ benefit|\$36\ reel\ allowance\ benefits|\$56\ reel\ allowance\ benefit|\$56\ reel\ allowance\ benefits|\$76\ reel\ allowance\ benefit|\$76\ reel\ allowance\ benefits|\$96\ reel\ allowance\ benefit|\$96\ reel\ allowance\ benefits|\$160\ reel\ allowance\ benefit|\$160\ reel\ allowance\ benefits|\$215\ reel\ allowance\ benefit|\$215\ reel\ allowance\ benefits|reel\ allowance\ benefit\ vouchers\ paid|reel\ allowance\ benefit\ credits\ paid|reel\ allowance\ benefit\ tickets\ paid|reel\ allowance\ benefit\ passes\ paid|reel\ allowance\ benefit\ allowances\ paid|reel\ allowance\ benefit\ \(paid\)|reel\ allowance\ benefits\ \(paid\)|reel\ allowance\ benefit\ \(funded\)|reel\ allowance\ benefits\ \(funded\)|reel\ allowance\ benefit\ \$570|reel\ allowance\ benefits\ \$570|reel\ allowance\ benefit\ of\ up\ to\ \$570|reel\ allowance\ benefit\ worth\ \$570|reel\ allowance\ benefit\ every\ afternoon|reel\ allowance\ benefit\ every\ night|reel\ allowance\ benefit\ worth\ 88\ dollars|reel\ allowance\ benefit\ worth\ 108\ dollars|reel\ allowance\ benefit\ on\ top\ of\ stipend|reel\ allowance\ benefit\ after\ fifteen\ months|reel\ allowance\ benefit\ after\ sixteen\ months)[.!)]?$/.test(x));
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
