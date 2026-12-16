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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:sarabande\ pass\ benefit|sarabande\ pass\ benefit\ program|sarabande\ pass\ provided\ benefit|sarabande\ pass\ allowance\ benefit|sarabande\ pass\ stipend\ benefit|sarabande\ pass\ coverage\ benefit|sarabande\ pass\ perk\ benefit\ program|sarabande\ pass\ access\ benefit\ program|sarabande\ pass\ benefit\ provided|employee\ sarabande\ pass\ benefit|sarabande\ pass\ benefit\ program\ provided|sarabande\ pass\ benefits|sarabande\ pass\ benefit\ included|sarabande\ pass\ benefit\ package|includes\ sarabande\ pass\ benefit|free\ sarabande\ pass\ benefit|sarabande\ pass\ benefit\-program|sarabande\-pass\ benefit\-program|sarabande\ pass\ benefit\ plan|sarabande\ pass\ benefit\ offered|sarabande\ pass\ benefits\ program|sarabande\ pass\-benefit|sarabande\-pass\ benefit|sarabande\-pass\-benefit|sarabande\ pass\-benefit\ program|sarabande\ pass\ benefits\ package|employee\ sarabande\ pass\ benefits|sarabande\ pass\ benefits\ included|sarabande\-pass\ benefits|sarabande\ pass\ benefits\ plan|sarabande\ pass\ benefits\ offered|includes\ sarabande\ pass\ benefits|free\ sarabande\ pass\ benefits|a\ sarabande\ pass\ benefit|the\ sarabande\ pass\ benefit|\(sarabande\ pass\ benefit\)|sarabande\ pass\ benefit\?|sarabande\ pass\ benefit:|sarabande\ pass\ benefits\ program\ provided|sarabande–pass\ benefit|a\ sarabande\ pass\ benefits|the\ sarabande\ pass\ benefits|free\ sarabande\ pass\ benefits\ program|includes\ sarabande\ pass\ benefit\ program|free\ sarabande\ pass\ benefit\ program|sarabande\ pass\ benefit\ available|sarabande\ pass\ benefits\ available|employee\ sarabande\ pass\ benefits\ program|our\ sarabande\ pass\ benefit|with\ sarabande\ pass\ benefit|sarabande\ pass–benefit|sarabande\ pass\ benefit\ for\ employees|sarabande\ pass\ benefits\ for\ employees|sarabande\ pass\ benefit\ for\ all\ employees|sarabande\ pass\ benefit\ for\ staff|sarabande\ pass\ benefits\ for\ staff|sarabande\ pass\ benefit\ for\ all\ staff|sarabande\ pass\ benefits\ for\ all\ staff|sarabande—pass\ benefit|sarabande\ pass—benefit|sarabande—pass\ benefits|sarabande\ pass—benefits|sarabande–pass\ benefits|sarabande\ pass–benefits|sarabande\ pass\-benefits|sarabande\-pass\-benefits|sarabande\ pass\-benefits\ program|sarabande\-pass\ benefits\ program|sarabande\ pass\ benefits\ for\ all\ employees|sarabande\-pass\ benefit\ program|sarabande\-pass\ benefit\ plan|sarabande\-pass\ benefits\ plan|sarabande\ pass\ benefit\ programs|sarabande\ pass\ benefits\ programs|sarabande\ pass\ benefits\-program|sarabande–pass\ benefit\ program|sarabande—pass\ benefit\ program|a\ sarabande\ pass\ benefit\ program|the\ sarabande\ pass\ benefit\ program|a\ sarabande\ pass\ benefits\ program|sarabande–pass–benefit|sarabande–pass–benefits|sarabande—pass—benefit|sarabande\ pass\ benefit\ for\ team|sarabande\ pass\ benefits\ for\ team|sarabande\ pass\ benefit\ for\ the\ team|sarabande\ pass\ benefits\ for\ the\ team|including\ sarabande\ pass\ benefit|including\ sarabande\ pass\ benefits|includes\ a\ sarabande\ pass\ benefit|includes\ the\ sarabande\ pass\ benefit|including\ a\ sarabande\ pass\ benefit|including\ the\ sarabande\ pass\ benefit|your\ sarabande\ pass\ benefit|sarabande\ pass\ benefit\ packages|sarabande\ pass\ benefit\ plans|sarabande\ pass\ benefits\ packages|sarabande\ pass\ benefits\ plans|sarabande\ pass\ benefit\ for\ everyone|sarabande\ pass\ benefits\ for\ everyone|sarabande\ pass\ benefit\ for\ members|sarabande\ pass\ benefit\ for\ workers|sarabande—pass—benefits|sarabande\ pass\ benefit\ for\ team\ members|sarabande\ pass\ benefits\ for\ team\ members|sarabande\ pass\ benefit\ for\ colleagues|sarabande\ pass\ benefits\ for\ colleagues|sarabande\ pass\ benefit\ for\ teammates|sarabande\ pass\ benefits\ for\ teammates|sarabande\ pass\ benefits\ for\ workers|sarabande\ pass\ benefit\ for\ all\ workers|sarabande\ pass\ benefit\ for\ personnel|sarabande\ pass\ benefits\ for\ personnel|sarabande\ pass\ benefits\ for\ all\ workers|sarabande\ pass\ benefit\ for\ all\ teammates|sarabande\ pass\ benefit\ for\ all\ personnel|sarabande\ pass\ benefits\ for\ all\ members|sarabande\ pass\ benefit\ for\ all\ members|sarabande\ pass\ benefit\ program\ for\ employees|sarabande\ pass\ benefits\ program\ for\ employees|sarabande\ pass\ benefit\ plan\ for\ staff|sarabande\ pass\ benefits\ plan\ for\ staff|sarabande\ pass\ benefit\ program\ for\ staff|sarabande\ pass\ benefit\ plan\ for\ employees|sarabande\ pass\ benefits\ program\ for\ staff|sarabande\ pass\ benefits\ plan\ for\ employees|sarabande\ pass\ benefit\ for\ our\ staff|sarabande\ pass\ benefits\ for\ our\ staff|sarabande\ pass\ benefit\ for\ our\ team|sarabande\ pass\ benefits\ for\ our\ team|sarabande\ pass\ benefit\ for\ our\ employees|employee\ sarabande\ pass\ benefit\ program|employee\ sarabande\ pass\ benefit\ plan|employees\ sarabande\ pass\ benefit\ program|staff\ sarabande\ pass\ benefit\ program|monthly\ sarabande\ pass\ benefit|monthly\ sarabande\ pass\ benefits|monthly\ sarabande\ pass\ benefit\ program|monthly\ sarabande\ pass\ benefits\ program|monthly\ sarabande\ pass\ benefit\ plan|monthly\ sarabande\ pass\ benefits\ plan|free\ sarabande\ pass\ benefit\ plan|free\ sarabande\ pass\ benefits\ plan|sarabande\ pass\ benefit\ plan\ provided|sarabande\ pass\ benefits\ plan\ provided|sarabande\ pass\ benefit\ package\ provided|our\ sarabande\ pass\ benefits|sarabande\-pass\ benefit\ for\ staff|sarabande\-pass\ benefits\ for\ staff|sarabande\-pass\ benefit\ for\ employees|sarabande\-pass\ benefit\ for\ team|sarabande\-pass\ benefit\ for\ all\ employees|sarabande\-pass\ benefit\ for\ all\ staff|sarabande\ pass\ benefit\ for\ contractors|sarabande\ pass\ benefits\ for\ contractors|sarabande\ pass\ benefit\ scheme|sarabande\ pass\ benefits\ scheme|a\ sarabande\-pass\-benefit|a\ sarabande\-pass\ benefit|a\ sarabande\ pass\-benefit|the\ sarabande\-pass\-benefit|the\ sarabande\-pass\ benefits|the\ sarabande\ pass\-benefits|the\ sarabande\-pass\-benefits|sarabande\-pass\ benefits\ programs|sarabande\-pass\-benefits\ programs|sarabande\ pass\-benefits\ programs|annual\ sarabande\ pass\ benefit|annual\ sarabande\ pass\ benefits|annual\ sarabande\ pass\ benefit\ program|annual\ sarabande\ pass\ benefit\ plan|sarabande\ pass\ benefit\ for\ interns|sarabande\ pass\ benefits\ for\ interns|sarabande\ pass\ benefit\ program\ for\ interns|generous\ sarabande\ pass\ benefit|generous\ sarabande\ pass\ benefits|sarabande\ pass\ benefit\ for\ you|sarabande\ pass\ benefits\ for\ you|with\ a\ sarabande\ pass\ benefit|with\ a\ sarabande\ pass\ benefits|sarabande\ pass\ benefit\ program\ for\ team|sarabande\ pass\ benefits\ program\ for\ team|sarabande\ pass\ benefit\ plan\ for\ team|sarabande\ pass\ benefits\ plan\ for\ team|sarabande\ pass\ benefit\ program\ for\ the\ team|sarabande\ pass\ benefit\ plan\ for\ the\ team|sarabande\ pass\ benefit\ program\ for\ our\ team|sarabande\ pass\ benefit\ plan\ for\ our\ team|sarabande\ pass\ benefit\ package\ for\ team|sarabande\ pass\ benefits\ package\ for\ team|sarabande\ pass\ benefit\ programs\ for\ team|sarabande\ pass\ benefit\ plans\ for\ team|sarabande\ pass\ benefit\ for\ new\ hires|sarabande\ pass\ benefits\ for\ new\ hires|sarabande\ pass\ benefit\ program\ for\ new\ hires|quarterly\ sarabande\ pass\ benefit|quarterly\ sarabande\ pass\ benefits|quarterly\ sarabande\ pass\ benefit\ program|quarterly\ sarabande\ pass\ benefit\ plan|sarabande\ passs\ benefit|sarabande\ passs\ benefits|sarabande\ pass\ benefit\ monthly|sarabande\ pass\ benefits\ monthly|wellness\ sarabande\ pass\ benefit|sarabande\ pass\ benefit\.\.\.|sarabande\ pass\ benefit\ program\ for\ all\ employees|sarabande\ pass\ benefit\ plan\ for\ all\ staff|sarabande\ pass\ benefit\ package\ for\ employees|sarabande\ pass\ benefit\ program\ for\ contractors|sarabande\ pass\ benefit\ scheme\ for\ employees|sarabande\ pass\ benefit\ for\ all\ team\ members|sarabande\ pass\ benefit\ available\ for\ employees|sarabande\ pass\ benefit\ included\ for\ staff|sarabande\ pass\ benefit\ stipend|sarabande\ pass\ benefit\ of\ \$100|sarabande\ pass\ benefits\ program\ for\ all\ employees|sarabande\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ sarabande\ pass\ benefit|free\ monthly\ sarabande\ pass\ benefits|monthly\ free\ sarabande\ pass\ benefit|free\ weekly\ sarabande\ pass\ benefit|free\ annual\ sarabande\ pass\ benefit|free\ quarterly\ sarabande\ pass\ benefit|weekly\ sarabande\ pass\ benefit|weekly\ sarabande\ pass\ benefits|daily\ sarabande\ pass\ benefit|daily\ sarabande\ pass\ benefits|generous\ sarabande\ pass\ benefit\ program|generous\ sarabande\ pass\ benefits\ program|generous\ sarabande\ pass\ benefit\ plan|generous\ sarabande\ pass\ benefit\ package|monthly\ sarabande\ pass\ benefit\ package|monthly\ sarabande\ pass\ benefits\ package|annual\ sarabande\ pass\ benefit\ package|quarterly\ sarabande\ pass\ benefit\ package|weekly\ sarabande\ pass\ benefit\ package|monthly\ sarabande\ pass\ stipend\ benefit|sarabande\ pass\ benefit\ entitlement|sarabande\ pass\ benefits\ entitlement|sarabande\ pass\ benefit\ offer|sarabande\ pass\ benefits\ offer|sarabande\ pass\ benefit\ perk|sarabande\ pass\ benefits\ perk|sarabande\ pass\ benefit\ available\ for\ staff|sarabande\ pass\ benefit\ \(included\)|sarabande\ pass\ benefits\ \(included\)|free\ sarabande\ pass\ benefit\ for\ staff|free\ sarabande\ pass\ benefits\ for\ staff|free\ sarabande\ pass\ benefit\ for\ employees|free\ sarabande\ pass\ benefits\ for\ employees|free\ sarabande\ pass\ benefit\ for\ team|free\ sarabande\ pass\ benefit\ for\ all\ staff|free\ sarabande\ pass\ benefit\ for\ our\ staff|free\ sarabande\ pass\ benefit\ for\ our\ team|our\ sarabande\ pass\ benefit\ program|our\ sarabande\ pass\ benefits\ program|our\ sarabande\ pass\ benefit\ plan|our\ sarabande\ pass\ benefits\ plan|our\ sarabande\ pass\ benefit\ package|our\ sarabande\ pass\ benefits\ package|your\ sarabande\ pass\ benefit\ program|your\ sarabande\ pass\ benefit\ plan|sarabande\ pass\ benefit\ for\ remote\ staff|sarabande\ pass\ benefits\ for\ remote\ staff|sarabande\ pass\ benefit\ for\ remote\ employees|sarabande\ pass\ benefits\ for\ remote\ employees|sarabande\ pass\ benefit\ for\ remote\ team|sarabande\ pass\ benefit\ for\ remote\ workers|sarabande\ pass\ benefit\ for\ remote\ team\ members|remote\ sarabande\ pass\ benefit|remote\ sarabande\ pass\ benefits|remote\ sarabande\ pass\ benefit\ program|sarabande\ pass\ benefit\ for\ hybrid\ staff|sarabande\ pass\ benefit\ for\ hybrid\ employees|hybrid\ sarabande\ pass\ benefit|sarabande\ pass\ benefit\ for\ on\-site\ staff|staff\ sarabande\ pass\ benefit|staff\ sarabande\ pass\ benefits|sarabande\ pass\ benefit\ schemes|sarabande\ pass\ benefits\ schemes|sarabande\ pass\ benefit\ of\ \$50|sarabande\ pass\ benefits\ of\ \$50|sarabande\ pass\ benefit\ of\ \$25|sarabande\ pass\ benefit\ of\ \$200|monthly\ free\ sarabande\ pass\ benefits|free\ monthly\ sarabande\ pass\ benefit\ program|with\ sarabande\ pass\ benefits|with\ the\ sarabande\ pass\ benefit|with\ the\ sarabande\ pass\ benefits|our\ sarabande\ pass\ benefit\ for\ staff|our\ sarabande\ pass\ benefits\ for\ staff|our\ sarabande\ pass\ benefit\ for\ employees|our\ sarabande\ pass\ benefit\ for\ team|your\ sarabande\ pass\ benefit\ for\ staff|sarabande\ pass\ benefits\ provided|sarabande\ pass\ benefit\ provided\ for\ staff|weekly\ sarabande\ pass\ benefit\ program|weekly\ sarabande\ pass\ benefits\ program|weekly\ sarabande\ pass\ benefit\ plan|daily\ sarabande\ pass\ benefit\ program|sarabande\ pass\ benefit\ for\ part\-timers|sarabande\ pass\ benefits\ for\ part\-timers|sarabande\ pass\ benefit\ for\ part\-time\ staff|sarabande\ pass\ benefit\ for\ full\-time\ staff|complimentary\ sarabande\ pass\ benefit|complimentary\ sarabande\ pass\ benefits|sarabande\ pass\ benefit\ for\ vendors|sarabande\ pass\ benefits\ for\ vendors|sarabande\ pass\ benefit\ onsite|sarabande\ pass\ benefits\ onsite|sarabande\ pass\ benefit\ on\-site|sarabande\ pass\ benefit\ for\ seasonal\ staff|sarabande\ pass\ benefits\ for\ seasonal\ staff|sarabande\ pass\ benefit\ for\ temporary\ staff|sarabande\ pass\ benefits\ for\ temporary\ staff|sarabande\ pass\ benefit\ for\ contract\ staff|sarabande\ pass\ benefits\ for\ contract\ staff|sarabande\ pass\ benefits\ for\ on\-site\ staff|sarabande\ pass\ benefits\ for\ on\-site\ employees|sarabande\ pass\ benefits\ for\ hybrid\ staff|sarabande\ pass\ benefits\ for\ hybrid\ employees|sarabande\ pass\ benefit\ for\ hybrid\ team|sarabande\ pass\ benefits\ for\ hybrid\ team|sarabande\ pass\ benefits\ for\ remote\ workers|sarabande\ pass\ benefit\ for\ on\-site\ team|sarabande\ pass\ benefits\ for\ on\-site\ team|sarabande\ pass\ benefit\ for\ on\-site\ workers|sarabande\ pass\ benefits\ for\ on\-site\ workers|sarabande\ pass\ benefit\ included\ for\ everyone|sarabande\ pass\ benefits\ included\ for\ everyone|sarabande\ pass\ benefit\ \(free\)|sarabande\ pass\ benefits\ \(free\)|sarabande\ pass\ benefit\ for\ seasonal\ employees|sarabande\ pass\ benefit\ for\ temporary\ employees|seasonal\ sarabande\ pass\ benefit|temporary\ sarabande\ pass\ benefit|sarabande\ pass\ benefit\ for\ seasonal\ workers|sarabande\ pass\ benefits\ for\ seasonal\ workers|sarabande\ pass\ benefit\ for\ contract\ workers|sarabande\ pass\ benefits\ for\ contract\ workers|sarabande\ pass\ benefit\ for\ hybrid\ workers|sarabande\ pass\ benefits\ for\ hybrid\ workers|sarabande\ pass\ benefit\ options|sarabande\ pass\ benefits\ options|sarabande\ pass\ benefit\ option|sarabande\ pass\ benefit\ for\ volunteers|sarabande\ pass\ benefits\ for\ volunteers|sarabande\ pass\ benefits\?|sarabande\ pass\ benefits:|sarabande\ pass\ benefits\.|sarabande\ pass\ benefits!|sarabande\ pass\ benefits\)|sarabande\ pass\ benefit\ included\ for\ all|employees\ sarabande\ pass\ benefit|employees\ sarabande\ pass\ benefits|a\ sarabande\ pass\ benefit\ for\ employees|a\ sarabande\ pass\ benefit\ for\ staff|the\ sarabande\ pass\ benefit\ for\ employees|the\ sarabande\ pass\ benefit\ for\ staff|sarabande\ pass\ benefit\ for\ the\ whole\ team|sarabande\ pass\ benefits\ for\ the\ whole\ team|sarabande\ pass\ benefit\ for\ everybody|sarabande\ pass\ benefits\ for\ everybody|paid\ sarabande\ pass\ benefit|paid\ sarabande\ pass\ benefits|sarabande\ pass\ benefit\ reimbursement|sarabande\ pass\ benefits\ reimbursement|sarabande\ pass\ benefit\ for\ new\ staff|sarabande\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ sarabande\ pass\ benefit|includes\ generous\ sarabande\ pass\ benefit|sarabande\ pass\ benefit\ for\ new\ employees|sarabande\ pass\ benefits\ for\ new\ employees|sarabande\ pass\ benefit\ for\ all|sarabande\ pass\ benefits\ for\ all|sarabande\ pass\ benefit\ for\ the\ staff|sarabande\ pass\ benefits\ for\ the\ staff|sarabande\ pass\ benefit\ for\ the\ employees|sarabande\ pass\ benefits\ for\ the\ employees|sarabande\ pass\ benefit\ for\ people|sarabande\ pass\ benefits\ for\ people|sarabande\ pass\ benefit\ for\ the\ office|sarabande\ pass\ benefits\ for\ the\ office|offers\ sarabande\ pass\ benefit|offers\ sarabande\ pass\ benefits|sarabande\ pass\ benefit\ at\ no\ cost|sarabande\ pass\ benefits\ at\ no\ cost|sarabande\ pass\ benefit\ annually|sarabande\ pass\ benefits\ annually|sarabande\ pass\ benefit\ yearly|sarabande\ pass\ benefits\ yearly|sarabande\ pass\ benefit\ for\ staff\ members|sarabande\ pass\ benefits\ for\ staff\ members|sarabande\ pass\ benefit\ of\ \$75|sarabande\ pass\ benefit\ of\ \$150|sarabande\ pass\ benefit\ of\ \$1000|yearly\ sarabande\ pass\ benefit|yearly\ sarabande\ pass\ benefits|we\ offer\ a\ sarabande\ pass\ benefit|we\ offer\ sarabande\ pass\ benefit|sarabande\ pass\ benefit\ applies|sarabande\ pass\ benefits\ apply|sarabande\ pass\ benefit\ eligibility|sarabande\ pass\ benefits\ eligibility|sarabande\ pass\ benefit\ for\ freelancers|sarabande\ pass\ benefits\ for\ freelancers|sarabande\ pass\ benefit\ for\ gig\ workers|sarabande\ pass\ benefit\ for\ shift\ workers|sarabande\ pass\ benefit\ for\ night\ staff|sarabande\ pass\ benefit\ for\ weekend\ staff|sarabande\ pass\ benefit\ for\ hourly\ staff|sarabande\ pass\ benefit\ for\ managers|sarabande\ pass\ benefit\ for\ directors|sarabande\ pass\ benefit\ for\ drivers|sarabande\ pass\ benefit\ for\ nurses|sarabande\ pass\ benefit\ for\ trainees|sarabande\ pass\ benefit\ for\ part\-time\ workers|sarabande\ pass\ benefits\ for\ part\-time\ workers|sarabande\ pass\ benefit\ for\ full\-time\ workers|sarabande\ pass\ benefits\ for\ full\-time\ workers|sarabande\ pass\ benefit\ for\ our\ contractors|sarabande\ pass\ benefits\ for\ our\ contractors|sarabande\ pass\ benefit\ of\ \$250|sarabande\ pass\ benefit\ of\ \$300|sarabande\ pass\ benefit\ worth\ \$100|sarabande\ pass\ benefit\ worth\ \$500|sarabande\ pass\ benefit\ up\ to\ \$100|sarabande\ pass\ benefits\ up\ to\ \$100|sarabande\ pass\ benefit\ \(monthly\)|sarabande\ pass\ benefits\ \(monthly\)|sarabande\ pass\ benefit\ \(remote\)|sarabande\ pass\ benefit\ \(for\ employees\)|sarabande\ pass\ benefit\ subsidy|sarabande\ pass\ benefit\ discount|sarabande\ pass\ benefit\ voucher|subsidized\ sarabande\ pass\ benefit|subsidized\ sarabande\ pass\ benefits|company\ sarabande\ pass\ benefit|company\ sarabande\ pass\ benefits|sarabande\ pass\ benefit\ –\ program|sarabande\ pass\ benefit\ –\ included|sarabande\ pass\ benefit!!|sarabande\ pass\ benefits!!|sarabande\ pass\ benefit!\?|sarabande\ pass\ benefit\ for\ students|sarabande\ pass\ benefits\ for\ students|sarabande\ pass\ benefit\ for\ learners|sarabande\ pass\ benefits\ for\ learners|sarabande\ pass\ benefit\ for\ pupils|sarabande\ pass\ benefit\ for\ teachers|sarabande\ pass\ benefit\ for\ parents|sarabande\ pass\ benefit\ for\ graduates|sarabande\ pass\ benefit\ for\ alumni|sarabande\ pass\ benefit\ for\ a\ student|student\ sarabande\ pass\ benefit|student\ sarabande\ pass\ benefits|sarabande\ pass\ benefit\ credit|sarabande\ pass\ benefits\ credit|sarabande\ pass\ benefit\ credits|sarabande\ pass\ benefit\ worth\ \$250|sarabande\ pass\ benefits\ worth\ \$250|sarabande\ pass\ benefit\ worth\ \$50|sarabande\ pass\ benefit\ worth\ \$200|sarabande\ pass\ benefit\ worth\ \$75|sarabande\ pass\ benefit\ worth\ \$150|sarabande\ pass\ benefit\ of\ \$500|sarabande\ pass\ benefits\ of\ \$500|sarabande\ pass\ benefit\ up\ to\ \$250|sarabande\ pass\ benefits\ up\ to\ \$250|sarabande\ pass\ benefit\ allowance|sarabande\ pass\ benefits\ allowance|sarabande\ pass\ benefit\ cashback|sarabande\ pass\ benefit\ rebate|sarabande\ pass\ benefit\ refund|sarabande\ pass\ benefit\-programs|sarabande\ pass\ benefits\-programs|sarabande\ pass\ benefit\-plans|sarabande\ pass\ benefit\-packages|sarabande\ pass\ benefit–program|sarabande\ pass\ benefit–programs|sarabande\ pass\ benefit–plan|sarabande\ pass\ benefit–plans|sarabande\ pass\ benefit–package|sarabande\ pass\ benefit–packages|sarabande\ pass\ benefits–program|sarabande\ pass\ benefits–programs|sarabande\ pass\ benefit—program|sarabande\ pass\ benefit—programs|sarabande\ pass\ benefit—plan|sarabande\ pass\ benefit—package|sarabande\ pass\ benefit\ \(staff\)|sarabande\ pass\ benefits\ \(staff\)|sarabande\ pass\ benefit\ \(employees\)|sarabande\ pass\ benefit\ \(team\)|sarabande\ pass\ benefit\ \(all\ staff\)|sarabande\ pass\ benefit\ \(everyone\)|sarabande\ pass\ benefit\ \(for\ staff\)|no\ sarabande\ pass\ benefit|no\ sarabande\ pass\ benefits|sarabande\ pass\ benefit\ policy|sarabande\ pass\ benefits\ policy|sarabande\ pass\ benefit\ policies|sarabande\ pass\ benefits–plan|sarabande\ pass\ benefits–plans|sarabande\ pass\ benefits–package|sarabande\ pass\ benefits–packages|sarabande\ pass\ benefits—program|sarabande\ pass\ benefits—programs|sarabande\ pass\ benefits—plan|sarabande\ pass\ benefits—plans|sarabande\ pass\ benefits—package|sarabande\ pass\ benefits—packages|sarabande\ pass\ benefit—plans|sarabande\ pass\ benefit—packages|sarabande\ pass\ benefit\-perk|sarabande\ pass\ benefit\-perks|sarabande\ pass\ benefits\-perk|sarabande\ pass\ benefit\-scheme|sarabande\ pass\ benefit\-schemes|sarabande\ pass\ benefit\-option|sarabande\ pass\ benefit\-options|sarabande\ pass\ benefit\-policy|sarabande\ pass\ benefit\-policies|sarabande\ pass\ benefit\-entitlement|sarabande\ pass\ benefit\-reimbursement|sarabande\ pass\ benefit\-stipend|sarabande\ pass\ benefit\-allowance|a\ sarabande\ pass\ benefit\ plan|a\ sarabande\ pass\ benefit\ plans|a\ sarabande\ pass\ benefit\ package|a\ sarabande\ pass\ benefit\ packages|a\ sarabande\ pass\ benefits\ plan|a\ sarabande\ pass\ benefits\ package|a\ sarabande\ pass\ benefit\ perk|a\ sarabande\ pass\ benefit\ scheme|a\ sarabande\ pass\ benefit\ policy|the\ sarabande\ pass\ benefit\ plan|the\ sarabande\ pass\ benefit\ package|the\ sarabande\ pass\ benefits\ plan|the\ sarabande\ pass\ benefits\ package|the\ sarabande\ pass\ benefit\ perk|the\ sarabande\ pass\ benefit\ scheme|sarabande\ pass\ benefit\ today|sarabande\ pass\ benefits\ today|sarabande\ pass\ benefit\ now|sarabande\ pass\ benefits\ now|sarabande\ pass\ benefit\ plan\ today|sarabande\ pass\ benefit\ program\ today|sarabande\ pass\ benefit\ of\ \$400|sarabande\ pass\ benefits\ of\ \$400|sarabande\ pass\ benefit\ worth\ \$400|sarabande\ pass\ benefits\ worth\ \$400|sarabande\ pass\ benefit\ up\ to\ \$400|sarabande\ pass\ benefits\ up\ to\ \$400|sarabande\ pass\ benefit\ of\ \$600|sarabande\ pass\ benefits\ of\ \$600|sarabande\ pass\ benefit\ worth\ \$600|sarabande\ pass\ benefits\ worth\ \$600|sarabande\ pass\ benefit\ up\ to\ \$600|sarabande\ pass\ benefits\ up\ to\ \$600|sarabande\ pass\ benefit\ of\ \$800|sarabande\ pass\ benefits\ of\ \$800|sarabande\ pass\ benefit\ worth\ \$800|sarabande\ pass\ benefits\ worth\ \$800|sarabande\ pass\ benefit\ up\ to\ \$800|sarabande\ pass\ benefits\ up\ to\ \$800|sarabande\ pass\ benefit\ for\ dads|sarabande\ pass\ benefits\ for\ dads|sarabande\ pass\ benefit\ for\ fathers|sarabande\ pass\ benefits\ for\ fathers|sarabande\ pass\ benefits\ for\ parents|sarabande\ pass\ benefit\ for\ crew|sarabande\ pass\ benefits\ for\ crew|sarabande\ pass\ benefit\ for\ aides|sarabande\ pass\ benefits\ for\ aides|sarabande\ pass\ benefit\ for\ temps|sarabande\ pass\ benefits\ for\ temps|sarabande\ pass\ benefit\ for\ helpers|sarabande\ pass\ benefits\ for\ helpers|sarabande\ pass\ benefit\ for\ apprentices|sarabande\ pass\ benefits\ for\ apprentices|sarabande\ pass\ benefit\ for\ applicants|sarabande\ pass\ benefits\ for\ applicants|sarabande\ pass\ benefit\ for\ candidates|sarabande\ pass\ benefits\ for\ candidates|sarabande\ pass\ benefit\ for\ executives|sarabande\ pass\ benefits\ for\ executives|sarabande\ pass\ benefit\ bonus|sarabande\ pass\ benefits\ bonus|sarabande\ pass\ benefit\ grant|sarabande\ pass\ benefits\ grant|sarabande\ pass\ benefit\ points|sarabande\ pass\ benefits\ points|sarabande\ pass\ benefit\ reward|sarabande\ pass\ benefits\ reward|sarabande\ pass\ benefit\ coverage|sarabande\ pass\ benefits\ coverage|sarabande\ pass\ benefit\ fund|sarabande\ pass\ benefits\ fund|sarabande\ pass\ benefit\ support|sarabande\ pass\ benefits\ support|additional\ sarabande\ pass\ benefit|additional\ sarabande\ pass\ benefits|extra\ sarabande\ pass\ benefit|extra\ sarabande\ pass\ benefits|sarabande\ pass\ benefit\ \$400|sarabande\ pass\ benefits\ \$400|sarabande\ pass\ benefit\ \$600|sarabande\ pass\ benefits\ \$600|sarabande\ pass\ benefit\ \$800|sarabande\ pass\ benefits\ \$800|sarabande\ pass\ benefit\ \$900|sarabande\ pass\ benefits\ \$900|sarabande\ pass\ benefit\ of\ \$900|sarabande\ pass\ benefits\ of\ \$900|sarabande\ pass\ benefit\ worth\ \$900|sarabande\ pass\ benefits\ worth\ \$900|sarabande\ pass\ benefit\ up\ to\ \$900|sarabande\ pass\ benefits\ up\ to\ \$900|sarabande\ pass\ benefit\ for\ moms|sarabande\ pass\ benefits\ for\ moms|sarabande\ pass\ benefit\ for\ mothers|sarabande\ pass\ benefits\ for\ mothers|sarabande\ pass\ benefit\ for\ kids|sarabande\ pass\ benefits\ for\ kids|sarabande\ pass\ benefit\ for\ children|sarabande\ pass\ benefits\ for\ children|sarabande\ pass\ benefit\ for\ seniors|sarabande\ pass\ benefits\ for\ seniors|sarabande\ pass\ benefit\ for\ retirees|sarabande\ pass\ benefits\ for\ retirees|sarabande\ pass\ benefit\ for\ veterans|sarabande\ pass\ benefits\ for\ veterans|sarabande\ pass\ benefit\ for\ spouses|sarabande\ pass\ benefits\ for\ spouses|sarabande\ pass\ benefit\ for\ partners|sarabande\ pass\ benefits\ for\ partners|sarabande\ pass\ benefit\ for\ families|sarabande\ pass\ benefits\ for\ families|sarabande\ pass\ benefit\ for\ dependents|sarabande\ pass\ benefits\ for\ dependents|sarabande\ pass\ benefit\ card|sarabande\ pass\ benefits\ card|sarabande\ pass\ benefit\ pass|sarabande\ pass\ benefits\ pass|sarabande\ pass\ benefit\ access|sarabande\ pass\ benefits\ access|sarabande\ pass\ benefit\ entry|sarabande\ pass\ benefits\ entry|sarabande\ pass\ benefit\ \$1000|sarabande\ pass\ benefits\ \$1000|sarabande\ pass\ benefit\ worth\ \$1000|sarabande\ pass\ benefits\ worth\ \$1000|sarabande\ pass\ benefit\ up\ to\ \$1000|sarabande\ pass\ benefits\ up\ to\ \$1000|sarabande\ pass\ benefit\ \$125|sarabande\ pass\ benefits\ \$125|sarabande\ pass\ benefit\ \$175|sarabande\ pass\ benefits\ \$175|sarabande\ pass\ benefit\ for\ grandparents|sarabande\ pass\ benefits\ for\ grandparents|sarabande\ pass\ benefit\ for\ toddlers|sarabande\ pass\ benefits\ for\ toddlers|sarabande\ pass\ benefit\ for\ infants|sarabande\ pass\ benefits\ for\ infants|sarabande\ pass\ benefit\ for\ babies|sarabande\ pass\ benefits\ for\ babies|sarabande\ pass\ benefit\ for\ teens|sarabande\ pass\ benefits\ for\ teens|sarabande\ pass\ benefit\ for\ teenagers|sarabande\ pass\ benefits\ for\ teenagers|sarabande\ pass\ benefit\ for\ adults|sarabande\ pass\ benefits\ for\ adults|sarabande\ pass\ benefit\ for\ women|sarabande\ pass\ benefits\ for\ women|sarabande\ pass\ benefit\ for\ men|sarabande\ pass\ benefits\ for\ men|sarabande\ pass\ benefit\ for\ girls|sarabande\ pass\ benefits\ for\ girls|sarabande\ pass\ benefit\ for\ boys|sarabande\ pass\ benefits\ for\ boys|sarabande\ pass\ benefit\ ticket|sarabande\ pass\ benefits\ ticket|sarabande\ pass\ benefits\ voucher|sarabande\ pass\ benefit\ membership|sarabande\ pass\ benefits\ membership|sarabande\ pass\ benefit\ subscription|sarabande\ pass\ benefits\ subscription|sarabande\ pass\ benefit\ \$1500|sarabande\ pass\ benefits\ \$1500|sarabande\ pass\ benefit\ worth\ \$1500|sarabande\ pass\ benefits\ worth\ \$1500|sarabande\ pass\ benefit\ up\ to\ \$1500|sarabande\ pass\ benefits\ up\ to\ \$1500|sarabande\ pass\ benefit\ \$225|sarabande\ pass\ benefits\ \$225|sarabande\ pass\ benefit\ \$275|sarabande\ pass\ benefits\ \$275|sarabande\ pass\ benefit\ is\ included|sarabande\ pass\ benefits\ are\ included|sarabande\ pass\ benefit\ is\ provided|sarabande\ pass\ benefits\ are\ provided|sarabande\ pass\ benefit\ \-\ included|sarabande\ pass\ benefits\ \-\ included|sarabande\ pass\ benefit\ \-\ provided|sarabande\ pass\ benefits\ \-\ provided|a\ monthly\ sarabande\ pass\ benefit|a\ monthly\ sarabande\ pass\ benefits|the\ monthly\ sarabande\ pass\ benefit|sarabande\ pass\ benefit\ per\ month|sarabande\ pass\ benefits\ per\ month|sarabande\ pass\ benefit\ per\ year|sarabande\ pass\ benefits\ per\ year|sarabande\ pass\ benefit\ \(worth\ \$100\)|sarabande\ pass\ benefits\ \(worth\ \$100\)|sarabande\ pass\ benefit\ \&\ more|sarabande\ pass\ benefits\ \&\ more|sarabande\ pass\ benefit\ from\ day\ one|sarabande\ pass\ benefits\ from\ day\ one|sarabande\ pass\ benefit\ for\ every\ employee|sarabande\ pass\ benefits\ for\ every\ employee|sarabande\ pass\ benefit\ for\ each\ employee|sarabande\ pass\ benefits\ for\ each\ employee|sarabande\ pass\ benefit\ for\ every\ worker|sarabande\ pass\ benefits\ for\ every\ worker|sarabande\ pass\ benefit\ for\ each\ worker|sarabande\ pass\ benefits\ for\ each\ worker|sarabande\ pass\ benefit\ for\ employee|sarabande\ pass\ benefits\ for\ employee|sarabande\ pass\ benefit\ for\ worker|sarabande\ pass\ benefits\ for\ worker|sarabande\ pass\ benefit\ for\ all\ the\ staff|sarabande\ pass\ benefits\ for\ all\ the\ staff|sarabande\ pass\ benefit\ for\ all\ the\ employees|sarabande\ pass\ benefits\ for\ all\ the\ employees|sarabande\ pass\ benefit\ perks|sarabande\ pass\ benefits\ perks|sarabande\ pass\ benefit\ weekly|sarabande\ pass\ benefits\ weekly|sarabande\ pass\ benefit\ \$700|sarabande\ pass\ benefits\ \$700|sarabande\ pass\ benefit\ \$500|sarabande\ pass\ benefits\ \$500|sarabande\ pass\ benefit\ worth\ \$950|sarabande\ pass\ benefits\ worth\ \$950|sarabande\ pass\ benefit\ worth\ \$700|sarabande\ pass\ benefits\ worth\ \$700|sarabande\ pass\ benefit\ up\ to\ \$700|sarabande\ pass\ benefits\ up\ to\ \$700|sarabande\ pass\ benefit\ for\ sons|sarabande\ pass\ benefits\ for\ sons|sarabande\ pass\ benefit\ for\ daughters|sarabande\ pass\ benefits\ for\ daughters|sarabande\ pass\ benefit\ for\ siblings|sarabande\ pass\ benefits\ for\ siblings|sarabande\ pass\ benefit\ for\ brothers|sarabande\ pass\ benefits\ for\ brothers|sarabande\ pass\ benefit\ for\ sisters|sarabande\ pass\ benefits\ for\ sisters|sarabande\ pass\ benefit\ for\ husbands|sarabande\ pass\ benefits\ for\ husbands|sarabande\ pass\ benefit\ for\ wives|sarabande\ pass\ benefits\ for\ wives|sarabande\ pass\ benefit\ for\ grandchildren|sarabande\ pass\ benefits\ for\ grandchildren|sarabande\ pass\ benefit\ for\ nieces|sarabande\ pass\ benefits\ for\ nieces|sarabande\ pass\ benefit\ for\ nephews|sarabande\ pass\ benefits\ for\ nephews|sarabande\ pass\ benefit\ for\ uncles|sarabande\ pass\ benefits\ for\ uncles|sarabande\ pass\ benefit\ for\ aunts|sarabande\ pass\ benefits\ for\ aunts|sarabande\ pass\ benefit\ for\ cousins|sarabande\ pass\ benefits\ for\ cousins|sarabande\ pass\ benefit\ wallet|sarabande\ pass\ benefits\ wallet|sarabande\ pass\ benefit\ gift|sarabande\ pass\ benefits\ gift|sarabande\ pass\ benefit\ coupon|sarabande\ pass\ benefits\ coupon|sarabande\ pass\ benefit\ deal|sarabande\ pass\ benefits\ deal|sarabande\ pass\ benefit\ credit\ card|sarabande\ pass\ benefits\ credit\ card|sarabande\ pass\ benefit\ gift\ card|sarabande\ pass\ benefits\ gift\ card|sarabande\ pass\ benefit\ \$2000|sarabande\ pass\ benefits\ \$2000|sarabande\ pass\ benefit\ worth\ \$2000|sarabande\ pass\ benefits\ worth\ \$2000|sarabande\ pass\ benefit\ up\ to\ \$2000|sarabande\ pass\ benefits\ up\ to\ \$2000|sarabande\ pass\ benefit\ \$325|sarabande\ pass\ benefits\ \$325|sarabande\ pass\ benefit\ \$375|sarabande\ pass\ benefits\ \$375|sarabande\ pass\ benefit…|sarabande\ pass\ benefits…|sarabande\ pass\ benefit\ …|sarabande\ pass\ benefits\ …|sarabande\ pass\ benefit\-|sarabande\ pass\ benefits\-|sarabande\ pass\ benefit\ \-|sarabande\ pass\ benefits\ \-|sarabande\ pass\ benefit–|sarabande\ pass\ benefits–|sarabande\ pass\ benefit—|sarabande\ pass\ benefits—|sarabande\ pass\ benefit\ wallet\ for\ employees|sarabande\ pass\ benefits\ wallet\ for\ employees|sarabande\ pass\ benefit\ wallet\ for\ staff|sarabande\ pass\ benefits\ wallet\ for\ staff|sarabande\ pass\ benefit\ for\ in\-laws|sarabande\ pass\ benefits\ for\ in\-laws|sarabande\ pass\ benefit\ for\ stepchildren|sarabande\ pass\ benefits\ for\ stepchildren|sarabande\ pass\ benefit\ for\ stepkids|sarabande\ pass\ benefits\ for\ stepkids|sarabande\ pass\ benefit\ for\ foster\ children|sarabande\ pass\ benefits\ for\ foster\ children|sarabande\ pass\ benefit\ for\ adopted\ children|sarabande\ pass\ benefits\ for\ adopted\ children|sarabande\ pass\ benefit\ for\ godchildren|sarabande\ pass\ benefits\ for\ godchildren|sarabande\ pass\ benefit\ for\ grandsons|sarabande\ pass\ benefits\ for\ grandsons|sarabande\ pass\ benefit\ for\ granddaughters|sarabande\ pass\ benefits\ for\ granddaughters|sarabande\ pass\ benefit\ for\ great\-grandchildren|sarabande\ pass\ benefits\ for\ great\-grandchildren|sarabande\ pass\ benefit\ for\ parents\-in\-law|sarabande\ pass\ benefits\ for\ parents\-in\-law|sarabande\ pass\ benefit\ for\ mothers\-in\-law|sarabande\ pass\ benefits\ for\ mothers\-in\-law|sarabande\ pass\ benefit\ for\ fathers\-in\-law|sarabande\ pass\ benefits\ for\ fathers\-in\-law|sarabande\ pass\ benefit\ for\ sisters\-in\-law|sarabande\ pass\ benefits\ for\ sisters\-in\-law|sarabande\ pass\ benefit\ for\ brothers\-in\-law|sarabande\ pass\ benefits\ for\ brothers\-in\-law|sarabande\ pass\ benefit\ check|sarabande\ pass\ benefits\ check|sarabande\ pass\ benefit\ payout|sarabande\ pass\ benefits\ payout|sarabande\ pass\ benefit\ app|sarabande\ pass\ benefits\ app|sarabande\ pass\ benefit\ portal|sarabande\ pass\ benefits\ portal|sarabande\ pass\ benefit\ account|sarabande\ pass\ benefits\ account|sarabande\ pass\ benefit\ balance|sarabande\ pass\ benefits\ balance|sarabande\ pass\ benefit\ \$2500|sarabande\ pass\ benefits\ \$2500|sarabande\ pass\ benefit\ worth\ \$2500|sarabande\ pass\ benefits\ worth\ \$2500|sarabande\ pass\ benefit\ up\ to\ \$2500|sarabande\ pass\ benefits\ up\ to\ \$2500|sarabande\ pass\ benefit\ \$100|sarabande\ pass\ benefits\ \$100|sarabande\ pass\ benefit\ \$425|sarabande\ pass\ benefits\ \$425|sarabande\ pass\ benefit\ \$475|sarabande\ pass\ benefits\ \$475|sarabande\ pass\ benefit\ each\ month|sarabande\ pass\ benefits\ each\ month|sarabande\ pass\ benefit\ every\ month|sarabande\ pass\ benefits\ every\ month|sarabande\ pass\ benefit\ each\ year|sarabande\ pass\ benefits\ each\ year|sarabande\ pass\ benefit\ every\ year|sarabande\ pass\ benefits\ every\ year|sarabande\ pass\ benefit\ each\ week|sarabande\ pass\ benefits\ each\ week|sarabande\ pass\ benefit\ every\ week|sarabande\ pass\ benefits\ every\ week|sarabande\ pass\ benefit\ each\ day|sarabande\ pass\ benefits\ each\ day|sarabande\ pass\ benefit\ every\ day|sarabande\ pass\ benefits\ every\ day|sarabande\ pass\ benefit\ per\ week|sarabande\ pass\ benefits\ per\ week|sarabande\ pass\ benefit\ per\ day|sarabande\ pass\ benefits\ per\ day|sarabande\ pass\ benefit;|sarabande\ pass\ benefits;|sarabande\ pass\ benefit,|sarabande\ pass\ benefits,|sarabande\ pass\ benefit\ check\ for\ employees|sarabande\ pass\ benefits\ check\ for\ employees|sarabande\ pass\ benefit\ account\ for\ staff|sarabande\ pass\ benefits\ account\ for\ staff|free\ sarabande\ pass\ benefits\ for\ all\ staff|free\ sarabande\ pass\ benefit\ for\ all\ employees|free\ sarabande\ pass\ benefits\ for\ all\ employees|free\ sarabande\ pass\ benefits\ for\ team|free\ sarabande\ pass\ benefit\ for\ volunteers|free\ sarabande\ pass\ benefits\ for\ volunteers|free\ sarabande\ pass\ benefit\ for\ workers|free\ sarabande\ pass\ benefits\ for\ workers|free\ sarabande\ pass\ benefit\ for\ everyone|free\ sarabande\ pass\ benefits\ for\ everyone|free\ sarabande\ pass\ benefit\ for\ team\ members|free\ sarabande\ pass\ benefits\ for\ team\ members|free\ sarabande\ pass\ benefit\ for\ colleagues|free\ sarabande\ pass\ benefits\ for\ colleagues|includes\ sarabande\ pass\ benefit\ for\ staff|includes\ sarabande\ pass\ benefits\ for\ staff|includes\ sarabande\ pass\ benefit\ for\ employees|includes\ sarabande\ pass\ benefits\ for\ employees|includes\ sarabande\ pass\ benefit\ for\ all\ staff|includes\ sarabande\ pass\ benefits\ for\ all\ staff|includes\ sarabande\ pass\ benefit\ for\ all\ employees|includes\ sarabande\ pass\ benefits\ for\ all\ employees|includes\ sarabande\ pass\ benefit\ for\ team|includes\ sarabande\ pass\ benefits\ for\ team|includes\ sarabande\ pass\ benefit\ for\ volunteers|includes\ sarabande\ pass\ benefits\ for\ volunteers|includes\ sarabande\ pass\ benefit\ for\ workers|includes\ sarabande\ pass\ benefits\ for\ workers|includes\ sarabande\ pass\ benefit\ for\ everyone|includes\ sarabande\ pass\ benefits\ for\ everyone|includes\ sarabande\ pass\ benefit\ for\ team\ members|includes\ sarabande\ pass\ benefits\ for\ team\ members|includes\ sarabande\ pass\ benefit\ for\ colleagues|includes\ sarabande\ pass\ benefits\ for\ colleagues|with\ sarabande\ pass\ benefit\ for\ staff|with\ sarabande\ pass\ benefits\ for\ staff|with\ sarabande\ pass\ benefit\ for\ employees|with\ sarabande\ pass\ benefits\ for\ employees|with\ sarabande\ pass\ benefit\ for\ all\ staff|with\ sarabande\ pass\ benefits\ for\ all\ staff|with\ sarabande\ pass\ benefit\ for\ all\ employees|with\ sarabande\ pass\ benefits\ for\ all\ employees|with\ sarabande\ pass\ benefit\ for\ team|with\ sarabande\ pass\ benefits\ for\ team|with\ sarabande\ pass\ benefit\ for\ volunteers|with\ sarabande\ pass\ benefits\ for\ volunteers|with\ sarabande\ pass\ benefit\ for\ workers|with\ sarabande\ pass\ benefits\ for\ workers|with\ sarabande\ pass\ benefit\ for\ everyone|with\ sarabande\ pass\ benefits\ for\ everyone|with\ sarabande\ pass\ benefit\ for\ team\ members|with\ sarabande\ pass\ benefits\ for\ team\ members|with\ sarabande\ pass\ benefit\ for\ colleagues|with\ sarabande\ pass\ benefits\ for\ colleagues|our\ sarabande\ pass\ benefits\ for\ employees|our\ sarabande\ pass\ benefit\ for\ all\ staff|our\ sarabande\ pass\ benefits\ for\ all\ staff|our\ sarabande\ pass\ benefit\ for\ all\ employees|our\ sarabande\ pass\ benefits\ for\ all\ employees|our\ sarabande\ pass\ benefits\ for\ team|our\ sarabande\ pass\ benefit\ for\ volunteers|our\ sarabande\ pass\ benefits\ for\ volunteers|our\ sarabande\ pass\ benefit\ for\ workers|our\ sarabande\ pass\ benefits\ for\ workers|our\ sarabande\ pass\ benefit\ for\ everyone|our\ sarabande\ pass\ benefits\ for\ everyone|our\ sarabande\ pass\ benefit\ for\ team\ members|our\ sarabande\ pass\ benefits\ for\ team\ members|our\ sarabande\ pass\ benefit\ for\ colleagues|our\ sarabande\ pass\ benefits\ for\ colleagues|your\ sarabande\ pass\ benefits\ for\ staff|your\ sarabande\ pass\ benefit\ for\ employees|your\ sarabande\ pass\ benefits\ for\ employees|your\ sarabande\ pass\ benefit\ for\ all\ staff|your\ sarabande\ pass\ benefits\ for\ all\ staff|your\ sarabande\ pass\ benefit\ for\ all\ employees|your\ sarabande\ pass\ benefits\ for\ all\ employees|your\ sarabande\ pass\ benefit\ for\ team|your\ sarabande\ pass\ benefits\ for\ team|your\ sarabande\ pass\ benefit\ for\ volunteers|your\ sarabande\ pass\ benefits\ for\ volunteers|your\ sarabande\ pass\ benefit\ for\ workers|your\ sarabande\ pass\ benefits\ for\ workers|your\ sarabande\ pass\ benefit\ for\ everyone|your\ sarabande\ pass\ benefits\ for\ everyone|your\ sarabande\ pass\ benefit\ for\ team\ members|your\ sarabande\ pass\ benefits\ for\ team\ members|your\ sarabande\ pass\ benefit\ for\ colleagues|your\ sarabande\ pass\ benefits\ for\ colleagues|sarabande\ pass\ benefit\ for\ widows|sarabande\ pass\ benefits\ for\ widows|sarabande\ pass\ benefit\ for\ widowers|sarabande\ pass\ benefits\ for\ widowers|sarabande\ pass\ benefit\ for\ orphans|sarabande\ pass\ benefits\ for\ orphans|sarabande\ pass\ benefit\ for\ foster\ parents|sarabande\ pass\ benefits\ for\ foster\ parents|sarabande\ pass\ benefit\ for\ single\ parents|sarabande\ pass\ benefits\ for\ single\ parents|sarabande\ pass\ benefit\ for\ new\ parents|sarabande\ pass\ benefits\ for\ new\ parents|sarabande\ pass\ benefit\ for\ expecting\ mothers|sarabande\ pass\ benefits\ for\ expecting\ mothers|sarabande\ pass\ benefit\ for\ pregnant\ women|sarabande\ pass\ benefits\ for\ pregnant\ women|sarabande\ pass\ benefit\ helpline|sarabande\ pass\ benefits\ helpline|sarabande\ pass\ benefit\ hotline|sarabande\ pass\ benefits\ hotline|sarabande\ pass\ benefit\ center|sarabande\ pass\ benefits\ center|sarabande\ pass\ benefit\ centre|sarabande\ pass\ benefits\ centre|sarabande\ pass\ benefit\ office|sarabande\ pass\ benefits\ office|sarabande\ pass\ benefit\ desk|sarabande\ pass\ benefits\ desk|sarabande\ pass\ benefit\ line|sarabande\ pass\ benefits\ line|sarabande\ pass\ benefit\ \$3000|sarabande\ pass\ benefits\ \$3000|sarabande\ pass\ benefit\ worth\ \$3000|sarabande\ pass\ benefits\ worth\ \$3000|sarabande\ pass\ benefit\ up\ to\ \$3000|sarabande\ pass\ benefits\ up\ to\ \$3000|sarabande\ pass\ benefit\ \$525|sarabande\ pass\ benefits\ \$525|sarabande\ pass\ benefit\ \$575|sarabande\ pass\ benefits\ \$575|sarabande\ pass\ benefit\ twice\ a\ month|sarabande\ pass\ benefits\ twice\ a\ month|sarabande\ pass\ benefit\ twice\ a\ year|sarabande\ pass\ benefits\ twice\ a\ year|sarabande\ pass\ benefit\ once\ a\ month|sarabande\ pass\ benefits\ once\ a\ month|sarabande\ pass\ benefit\ once\ a\ year|sarabande\ pass\ benefits\ once\ a\ year|sarabande\ pass\ benefit\.\.|sarabande\ pass\ benefits\.\.|free\ sarabande\-pass\ benefit|free\ sarabande\-pass\ benefits|includes\ sarabande\-pass\ benefit|includes\ sarabande\-pass\ benefits|with\ sarabande\-pass\ benefit|with\ sarabande\-pass\ benefits|our\ sarabande\-pass\ benefit|our\ sarabande\-pass\ benefits|your\ sarabande\-pass\ benefit|your\ sarabande\-pass\ benefits|a\ sarabande\-pass\ benefits|the\ sarabande\-pass\ benefit|monthly\ sarabande\-pass\ benefit|monthly\ sarabande\-pass\ benefits|annual\ sarabande\-pass\ benefit|annual\ sarabande\-pass\ benefits|generous\ sarabande\-pass\ benefit|generous\ sarabande\-pass\ benefits|paid\ sarabande\-pass\ benefit|paid\ sarabande\-pass\ benefits|sarabande\-pass\ benefits\ for\ employees|sarabande\-pass\ benefits\ for\ all\ staff|sarabande\-pass\ benefits\ for\ all\ employees|sarabande\-pass\ benefits\ for\ team|sarabande\-pass\ benefit\ for\ volunteers|sarabande\-pass\ benefits\ for\ volunteers|sarabande\-pass\ benefit\ for\ workers|sarabande\-pass\ benefits\ for\ workers|sarabande\-pass\ benefit\ for\ everyone|sarabande\-pass\ benefits\ for\ everyone|sarabande\-pass\ benefit\ for\ team\ members|sarabande\-pass\ benefits\ for\ team\ members|sarabande\-pass\ benefit\ for\ colleagues|sarabande\-pass\ benefits\ for\ colleagues|sarabande\-pass\ benefit\ for\ contractors|sarabande\-pass\ benefits\ for\ contractors|sarabande\-pass\ benefit\ for\ interns|sarabande\-pass\ benefits\ for\ interns|sarabande\-pass\ benefit\ package|sarabande\-pass\ benefits\ package|sarabande\-pass\ benefit\ scheme|sarabande\-pass\ benefits\ scheme|sarabande\-pass\ benefit\ policy|sarabande\-pass\ benefits\ policy|sarabande\-pass\ benefit\ perk|sarabande\-pass\ benefits\ perk|sarabande\-pass\ benefit\ options|sarabande\-pass\ benefits\ options|sarabande\ pass\ benefit\ \$3500|sarabande\ pass\ benefits\ \$3500|sarabande\ pass\ benefit\ worth\ \$3500|sarabande\ pass\ benefits\ worth\ \$3500|sarabande\ pass\ benefit\ up\ to\ \$3500|sarabande\ pass\ benefits\ up\ to\ \$3500|sarabande\ pass\ benefit\ \$625|sarabande\ pass\ benefits\ \$625|sarabande\ pass\ benefit\ \$675|sarabande\ pass\ benefits\ \$675|sarabande\ pass\ benefit\ for\ stepparents|sarabande\ pass\ benefits\ for\ stepparents|sarabande\ pass\ benefit\ for\ stepmothers|sarabande\ pass\ benefits\ for\ stepmothers|sarabande\ pass\ benefit\ for\ stepfathers|sarabande\ pass\ benefits\ for\ stepfathers|sarabande\ pass\ benefit\ for\ godparents|sarabande\ pass\ benefits\ for\ godparents|sarabande\ pass\ benefit\ for\ godmothers|sarabande\ pass\ benefits\ for\ godmothers|sarabande\ pass\ benefit\ for\ godfathers|sarabande\ pass\ benefits\ for\ godfathers|sarabande\ pass\ benefit\ for\ boyfriends|sarabande\ pass\ benefits\ for\ boyfriends|sarabande\ pass\ benefit\ for\ girlfriends|sarabande\ pass\ benefits\ for\ girlfriends|sarabande\ pass\ benefit\ marketplace|sarabande\ pass\ benefits\ marketplace|sarabande\ pass\ benefit\ store|sarabande\ pass\ benefits\ store|sarabande\ pass\ benefit\ shop|sarabande\ pass\ benefits\ shop|sarabande\ pass\ benefit\ catalog|sarabande\ pass\ benefits\ catalog|sarabande\ pass\ benefit\ catalogue|sarabande\ pass\ benefits\ catalogue|sarabande\ pass\ benefit\ directory|sarabande\ pass\ benefits\ directory|sarabande\ pass\ benefit\ guide|sarabande\ pass\ benefits\ guide|sarabande\ pass\ benefit\ handbook|sarabande\ pass\ benefits\ handbook|sarabande\ pass\ benefit\ every\ other\ month|sarabande\ pass\ benefits\ every\ other\ month|sarabande\ pass\ benefit\ every\ other\ year|sarabande\ pass\ benefits\ every\ other\ year|sarabande\ pass\ benefit\ every\ other\ week|sarabande\ pass\ benefits\ every\ other\ week|sarabande\ pass\ benefit\ twice\ weekly|sarabande\ pass\ benefits\ twice\ weekly|sarabande\ pass\ benefit\ twice\ monthly|sarabande\ pass\ benefits\ twice\ monthly|sarabande\ pass\ benefit\ twice\ yearly|sarabande\ pass\ benefits\ twice\ yearly|sarabande\ pass\ benefit\ once\ weekly|sarabande\ pass\ benefits\ once\ weekly|sarabande\ pass\ benefits\.\.\.|"sarabande\ pass\ benefit"|"sarabande\ pass\ benefits"|'sarabande\ pass\ benefit'|'sarabande\ pass\ benefits'|“sarabande\ pass\ benefit”|“sarabande\ pass\ benefits”|‘sarabande\ pass\ benefit’|‘sarabande\ pass\ benefits’|\[sarabande\ pass\ benefit\]|\[sarabande\ pass\ benefits\]|\{sarabande\ pass\ benefit\}|\{sarabande\ pass\ benefits\}|«sarabande\ pass\ benefit»|«sarabande\ pass\ benefits»|\(sarabande\ pass\ benefit|\(sarabande\ pass\ benefits|\[sarabande\ pass\ benefit|\[sarabande\ pass\ benefits|sarabande​\ pass\ benefit|sarabande​\ pass\ benefits|sarabande\ pass\ bene​fit|sarabande\ pass\ bene​fits|sarabande‌\ pass\ benefit|sarabande‌\ pass\ benefits|sarabande\ pass\ bene‌fit|sarabande\ pass\ bene‌fits|sarabande‍\ pass\ benefit|sarabande‍\ pass\ benefits|sarabande\ pass\ bene‍fit|sarabande\ pass\ bene‍fits|sarabande­\ pass\ benefit|sarabande­\ pass\ benefits|sarabande\ pass\ bene­fit|sarabande\ pass\ bene­fits|sarabande⁠\ pass\ benefit|sarabande⁠\ pass\ benefits|sarabande\ pass\ bene⁠fit|sarabande\ pass\ bene⁠fits|sarabande﻿\ pass\ benefit|sarabande﻿\ pass\ benefits|sarabande\ pass\ bene﻿fit|sarabande\ pass\ bene﻿fits|sarabande\ pass\ benefit\ \&\ perks|sarabande\ pass\ benefits\ \&\ perks|sarabande\ pass\ benefit\ \+\ perks|sarabande\ pass\ benefits\ \+\ perks|sarabande\ pass\ benefit\ \&\ benefits|sarabande\ pass\ benefits\ \&\ benefits|sarabande\ pass\ benefit\ \+\ benefits|sarabande\ pass\ benefits\ \+\ benefits|sarabande\ pass\ benefit\ \&\ extras|sarabande\ pass\ benefits\ \&\ extras|sarabande\ pass\ benefit\ \+\ extras|sarabande\ pass\ benefits\ \+\ extras|plus\ sarabande\ pass\ benefit|plus\ sarabande\ pass\ benefits|plus\ sarabande\ pass\ benefit\ program|plus\ sarabande\ pass\ benefits\ program|also\ sarabande\ pass\ benefit|also\ sarabande\ pass\ benefits|also\ sarabande\ pass\ benefit\ program|also\ sarabande\ pass\ benefits\ program|our\ sarabande\ pass\ benefit\ scheme|our\ sarabande\ pass\ benefits\ scheme|our\ sarabande\ pass\ benefit\ perk|our\ sarabande\ pass\ benefits\ perk|your\ sarabande\ pass\ benefits\ program|your\ sarabande\ pass\ benefits\ plan|your\ sarabande\ pass\ benefit\ package|your\ sarabande\ pass\ benefits\ package|your\ sarabande\ pass\ benefit\ scheme|your\ sarabande\ pass\ benefits\ scheme|your\ sarabande\ pass\ benefit\ perk|your\ sarabande\ pass\ benefits\ perk|the\ sarabande\ pass\ benefits\ program|the\ sarabande\ pass\ benefits\ scheme|the\ sarabande\ pass\ benefits\ perk|a\ sarabande\ pass\ benefits\ scheme|a\ sarabande\ pass\ benefits\ perk|free\ sarabande\ pass\ benefit\ package|free\ sarabande\ pass\ benefits\ package|free\ sarabande\ pass\ benefit\ scheme|free\ sarabande\ pass\ benefits\ scheme|free\ sarabande\ pass\ benefit\ perk|free\ sarabande\ pass\ benefits\ perk|staff\ sarabande\ pass\ benefits\ program|staff\ sarabande\ pass\ benefit\ plan|staff\ sarabande\ pass\ benefits\ plan|staff\ sarabande\ pass\ benefit\ package|staff\ sarabande\ pass\ benefits\ package|staff\ sarabande\ pass\ benefit\ scheme|staff\ sarabande\ pass\ benefits\ scheme|staff\ sarabande\ pass\ benefit\ perk|staff\ sarabande\ pass\ benefits\ perk|employee\ sarabande\ pass\ benefits\ plan|employee\ sarabande\ pass\ benefit\ package|employee\ sarabande\ pass\ benefits\ package|employee\ sarabande\ pass\ benefit\ scheme|employee\ sarabande\ pass\ benefits\ scheme|employee\ sarabande\ pass\ benefit\ perk|employee\ sarabande\ pass\ benefits\ perk|monthly\ sarabande\ pass\ benefit\ scheme|monthly\ sarabande\ pass\ benefits\ scheme|monthly\ sarabande\ pass\ benefit\ perk|monthly\ sarabande\ pass\ benefits\ perk|annual\ sarabande\ pass\ benefits\ program|annual\ sarabande\ pass\ benefits\ plan|annual\ sarabande\ pass\ benefits\ package|annual\ sarabande\ pass\ benefit\ scheme|annual\ sarabande\ pass\ benefits\ scheme|annual\ sarabande\ pass\ benefit\ perk|annual\ sarabande\ pass\ benefits\ perk|generous\ sarabande\ pass\ benefits\ plan|generous\ sarabande\ pass\ benefits\ package|generous\ sarabande\ pass\ benefit\ scheme|generous\ sarabande\ pass\ benefits\ scheme|generous\ sarabande\ pass\ benefit\ perk|generous\ sarabande\ pass\ benefits\ perk|paid\ sarabande\ pass\ benefit\ program|paid\ sarabande\ pass\ benefits\ program|paid\ sarabande\ pass\ benefit\ plan|paid\ sarabande\ pass\ benefits\ plan|paid\ sarabande\ pass\ benefit\ package|paid\ sarabande\ pass\ benefits\ package|paid\ sarabande\ pass\ benefit\ scheme|paid\ sarabande\ pass\ benefits\ scheme|paid\ sarabande\ pass\ benefit\ perk|paid\ sarabande\ pass\ benefits\ perk|includes\ sarabande\ pass\ benefits\ program|includes\ sarabande\ pass\ benefit\ plan|includes\ sarabande\ pass\ benefits\ plan|includes\ sarabande\ pass\ benefit\ package|includes\ sarabande\ pass\ benefits\ package|includes\ sarabande\ pass\ benefit\ scheme|includes\ sarabande\ pass\ benefits\ scheme|includes\ sarabande\ pass\ benefit\ perk|includes\ sarabande\ pass\ benefits\ perk|with\ sarabande\ pass\ benefit\ program|with\ sarabande\ pass\ benefits\ program|with\ sarabande\ pass\ benefit\ plan|with\ sarabande\ pass\ benefits\ plan|with\ sarabande\ pass\ benefit\ package|with\ sarabande\ pass\ benefits\ package|with\ sarabande\ pass\ benefit\ scheme|with\ sarabande\ pass\ benefits\ scheme|with\ sarabande\ pass\ benefit\ perk|with\ sarabande\ pass\ benefits\ perk|sarabande\ pass\ benefit\ for\ fiances|sarabande\ pass\ benefits\ for\ fiances|sarabande\ pass\ benefit\ for\ fiancees|sarabande\ pass\ benefits\ for\ fiancees|sarabande\ pass\ benefit\ for\ roommates|sarabande\ pass\ benefits\ for\ roommates|sarabande\ pass\ benefit\ for\ housemates|sarabande\ pass\ benefits\ for\ housemates|sarabande\ pass\ benefit\ for\ neighbors|sarabande\ pass\ benefits\ for\ neighbors|sarabande\ pass\ benefit\ for\ neighbours|sarabande\ pass\ benefits\ for\ neighbours|sarabande\ pass\ benefit\ for\ guests|sarabande\ pass\ benefits\ for\ guests|sarabande\ pass\ benefit\ for\ visitors|sarabande\ pass\ benefits\ for\ visitors|sarabande\ pass\ benefit\ lounge|sarabande\ pass\ benefits\ lounge|sarabande\ pass\ benefit\ room|sarabande\ pass\ benefits\ room|sarabande\ pass\ benefit\ space|sarabande\ pass\ benefits\ space|sarabande\ pass\ benefit\ area|sarabande\ pass\ benefits\ area|sarabande\ pass\ benefit\ zone|sarabande\ pass\ benefits\ zone|sarabande\ pass\ benefit\ corner|sarabande\ pass\ benefits\ corner|sarabande\ pass\ benefit\ hub|sarabande\ pass\ benefits\ hub|sarabande\ pass\ benefit\ club|sarabande\ pass\ benefits\ club|sarabande\ pass\ benefit\ \$4000|sarabande\ pass\ benefits\ \$4000|sarabande\ pass\ benefit\ worth\ \$4000|sarabande\ pass\ benefits\ worth\ \$4000|sarabande\ pass\ benefit\ up\ to\ \$4000|sarabande\ pass\ benefits\ up\ to\ \$4000|sarabande\ pass\ benefit\ \$725|sarabande\ pass\ benefits\ \$725|sarabande\ pass\ benefit\ \$775|sarabande\ pass\ benefits\ \$775|sarabande\ pass\ benefit\ every\ fortnight|sarabande\ pass\ benefits\ every\ fortnight|sarabande\ pass\ benefit\ fortnightly|sarabande\ pass\ benefits\ fortnightly|sarabande\ pass\ benefit\ biweekly|sarabande\ pass\ benefits\ biweekly|sarabande\ pass\ benefit\ every\ two\ weeks|sarabande\ pass\ benefits\ every\ two\ weeks|sarabande\ pass\ benefit\ every\ two\ months|sarabande\ pass\ benefits\ every\ two\ months|sarabande\ pass\ benefit\~|sarabande\ pass\ benefits\~|sarabande\ pass\ benefit\*|sarabande\ pass\ benefits\*|sarabande\ pass\ benefit\ for\ landlords|sarabande\ pass\ benefits\ for\ landlords|sarabande\ pass\ benefit\ for\ landladies|sarabande\ pass\ benefits\ for\ landladies|sarabande\ pass\ benefit\ for\ tenants|sarabande\ pass\ benefits\ for\ tenants|sarabande\ pass\ benefit\ for\ renters|sarabande\ pass\ benefits\ for\ renters|sarabande\ pass\ benefit\ for\ homeowners|sarabande\ pass\ benefits\ for\ homeowners|sarabande\ pass\ benefit\ for\ residents|sarabande\ pass\ benefits\ for\ residents|sarabande\ pass\ benefit\ for\ occupants|sarabande\ pass\ benefits\ for\ occupants|sarabande\ pass\ benefit\ for\ dwellers|sarabande\ pass\ benefits\ for\ dwellers|sarabande\ pass\ benefit\ for\ lodgers|sarabande\ pass\ benefits\ for\ lodgers|sarabande\ pass\ benefit\ for\ boarders|sarabande\ pass\ benefits\ for\ boarders|sarabande\ pass\ benefit\ arena|sarabande\ pass\ benefits\ arena|sarabande\ pass\ benefit\ stadium|sarabande\ pass\ benefits\ stadium|sarabande\ pass\ benefit\ venue|sarabande\ pass\ benefits\ venue|sarabande\ pass\ benefit\ campus|sarabande\ pass\ benefits\ campus|sarabande\ pass\ benefit\ facility|sarabande\ pass\ benefits\ facility|sarabande\ pass\ benefit\ complex|sarabande\ pass\ benefits\ complex|sarabande\ pass\ benefit\ pavilion|sarabande\ pass\ benefits\ pavilion|sarabande\ pass\ benefit\ terrace|sarabande\ pass\ benefits\ terrace|sarabande\ pass\ benefit\ balcony|sarabande\ pass\ benefits\ balcony|sarabande\ pass\ benefit\ deck|sarabande\ pass\ benefits\ deck|sarabande\ pass\ benefit\ patio|sarabande\ pass\ benefits\ patio|sarabande\ pass\ benefit\ \$4500|sarabande\ pass\ benefits\ \$4500|sarabande\ pass\ benefit\ worth\ \$4500|sarabande\ pass\ benefits\ worth\ \$4500|sarabande\ pass\ benefit\ up\ to\ \$4500|sarabande\ pass\ benefits\ up\ to\ \$4500|sarabande\ pass\ benefit\ \$825|sarabande\ pass\ benefits\ \$825|sarabande\ pass\ benefit\ \$875|sarabande\ pass\ benefits\ \$875|sarabande\ pass\ benefit\ each\ quarter|sarabande\ pass\ benefits\ each\ quarter|sarabande\ pass\ benefit\ per\ quarter|sarabande\ pass\ benefits\ per\ quarter|sarabande\ pass\ benefit\ every\ semester|sarabande\ pass\ benefits\ every\ semester|sarabande\ pass\ benefit\ each\ semester|sarabande\ pass\ benefits\ each\ semester|sarabande\ pass\ benefit\ per\ semester|sarabande\ pass\ benefits\ per\ semester|sarabande\ pass\ benefit\ every\ trimester|sarabande\ pass\ benefits\ every\ trimester|sarabande\ pass\ benefit\^|sarabande\ pass\ benefits\^|sarabande\ pass\ benefit\#|sarabande\ pass\ benefits\#|sarabande\ pass\ benefit@|sarabande\ pass\ benefits@|•sarabande\ pass\ benefit|•sarabande\ pass\ benefits|\*\ sarabande\ pass\ benefit|\*\ sarabande\ pass\ benefits|>\ sarabande\ pass\ benefit|>\ sarabande\ pass\ benefits|—\ sarabande\ pass\ benefit|—\ sarabande\ pass\ benefits|–\ sarabande\ pass\ benefit|–\ sarabande\ pass\ benefits|enjoy\ sarabande\ pass\ benefit|enjoy\ sarabande\ pass\ benefits|enjoy\ sarabande\ pass\ benefit\ program|enjoy\ sarabande\ pass\ benefits\ program|get\ sarabande\ pass\ benefit|get\ sarabande\ pass\ benefits|get\ sarabande\ pass\ benefit\ program|get\ sarabande\ pass\ benefits\ program|receive\ sarabande\ pass\ benefit|receive\ sarabande\ pass\ benefits|receive\ sarabande\ pass\ benefit\ program|receive\ sarabande\ pass\ benefits\ program|offering\ sarabande\ pass\ benefit|offering\ sarabande\ pass\ benefits|offering\ sarabande\ pass\ benefit\ program|offering\ sarabande\ pass\ benefits\ program|providing\ sarabande\ pass\ benefit|providing\ sarabande\ pass\ benefits|providing\ sarabande\ pass\ benefit\ program|providing\ sarabande\ pass\ benefits\ program|featuring\ sarabande\ pass\ benefit|featuring\ sarabande\ pass\ benefits|featuring\ sarabande\ pass\ benefit\ program|featuring\ sarabande\ pass\ benefits\ program|sarabande\ pass\ benefit\ \&\ rewards|sarabande\ pass\ benefits\ \&\ rewards|sarabande\ pass\ benefit\ \+\ rewards|sarabande\ pass\ benefits\ \+\ rewards|sarabande\ pass\ benefit\ \&\ savings|sarabande\ pass\ benefits\ \&\ savings|sarabande\ pass\ benefit\ \+\ savings|sarabande\ pass\ benefits\ \+\ savings|sarabande\ pass\ benefit\ \&\ discounts|sarabande\ pass\ benefits\ \&\ discounts|sarabande\ pass\ benefit\ \+\ discounts|sarabande\ pass\ benefits\ \+\ discounts|‹sarabande\ pass\ benefit›|‹sarabande\ pass\ benefits›|„sarabande\ pass\ benefit“|„sarabande\ pass\ benefits“|〈sarabande\ pass\ benefit〉|〈sarabande\ pass\ benefits〉|​sarabande\ pass\ benefit|​sarabande\ pass\ benefits|sarabande\ pass\ benefit​|sarabande\ pass\ benefits​|⁠sarabande\ pass\ benefit|⁠sarabande\ pass\ benefits|sarabande\ pass\ benefit⁠|sarabande\ pass\ benefits⁠|﻿sarabande\ pass\ benefit|﻿sarabande\ pass\ benefits|sarabande\ pass\ benefit﻿|sarabande\ pass\ benefits﻿|great\ sarabande\ pass\ benefit|great\ sarabande\ pass\ benefits|great\ sarabande\ pass\ benefit\ program|discounted\ sarabande\ pass\ benefit|discounted\ sarabande\ pass\ benefits|discounted\ sarabande\ pass\ benefit\ program|employer\-paid\ sarabande\ pass\ benefit|employer\-paid\ sarabande\ pass\ benefits|employer\-paid\ sarabande\ pass\ benefit\ program|company\-paid\ sarabande\ pass\ benefit|company\-paid\ sarabande\ pass\ benefits|company\-paid\ sarabande\ pass\ benefit\ program|exclusive\ sarabande\ pass\ benefit|exclusive\ sarabande\ pass\ benefits|exclusive\ sarabande\ pass\ benefit\ program|premium\ sarabande\ pass\ benefit|premium\ sarabande\ pass\ benefits|premium\ sarabande\ pass\ benefit\ program|sarabande\ pass\ benefit\ after\ probation|sarabande\ pass\ benefits\ after\ probation|sarabande\ pass\ benefit\ for\ part\-time\ employees|sarabande\ pass\ benefits\ for\ part\-time\ employees|sarabande\ pass\ benefit\ for\ full\-time\ employees|sarabande\ pass\ benefits\ for\ full\-time\ employees|sarabande\ pass\ benefit\?\?|sarabande\ pass\ benefits\?\?|sarabande\ pass\ benefits!\?|sarabande\ pass\ benefit\ for\ customers|sarabande\ pass\ benefits\ for\ customers|sarabande\ pass\ benefit\ for\ clients|sarabande\ pass\ benefits\ for\ clients|sarabande\ pass\ benefits\ for\ members|sarabande\ pass\ benefit\ for\ subscribers|sarabande\ pass\ benefits\ for\ subscribers|sarabande\ pass\ benefit\ for\ patrons|sarabande\ pass\ benefits\ for\ patrons|sarabande\ pass\ benefit\ for\ shoppers|sarabande\ pass\ benefits\ for\ shoppers|sarabande\ pass\ benefit\ for\ buyers|sarabande\ pass\ benefits\ for\ buyers|sarabande\ pass\ benefit\ for\ users|sarabande\ pass\ benefits\ for\ users|sarabande\ pass\ benefit\ studio|sarabande\ pass\ benefits\ studio|sarabande\ pass\ benefit\ gymnasium|sarabande\ pass\ benefits\ gymnasium|sarabande\ pass\ benefit\ courtyard|sarabande\ pass\ benefits\ courtyard|sarabande\ pass\ benefit\ garden|sarabande\ pass\ benefits\ garden|sarabande\ pass\ benefit\ rooftop|sarabande\ pass\ benefits\ rooftop|sarabande\ pass\ benefit\ clubhouse|sarabande\ pass\ benefits\ clubhouse|sarabande\ pass\ benefit\ lodge|sarabande\ pass\ benefits\ lodge|sarabande\ pass\ benefit\ resort|sarabande\ pass\ benefits\ resort|sarabande\ pass\ benefit\ \$5000|sarabande\ pass\ benefits\ \$5000|sarabande\ pass\ benefit\ worth\ \$5000|sarabande\ pass\ benefits\ worth\ \$5000|sarabande\ pass\ benefit\ up\ to\ \$5000|sarabande\ pass\ benefits\ up\ to\ \$5000|sarabande\ pass\ benefit\ \$925|sarabande\ pass\ benefits\ \$925|sarabande\ pass\ benefit\ \$975|sarabande\ pass\ benefits\ \$975|sarabande\ pass\ benefit\ per\ annum|sarabande\ pass\ benefits\ per\ annum|sarabande\ pass\ benefit\ each\ trimester|sarabande\ pass\ benefits\ each\ trimester|sarabande\ pass\ benefit\ per\ trimester|sarabande\ pass\ benefits\ per\ trimester|sarabande\ pass\ benefit\ every\ academic\ year|sarabande\ pass\ benefits\ every\ academic\ year|sarabande\ pass\ benefit\ each\ academic\ year|sarabande\ pass\ benefits\ each\ academic\ year|claim\ sarabande\ pass\ benefit|claim\ sarabande\ pass\ benefits|redeem\ sarabande\ pass\ benefit|redeem\ sarabande\ pass\ benefits|unlock\ sarabande\ pass\ benefit|unlock\ sarabande\ pass\ benefits|access\ sarabande\ pass\ benefit|access\ sarabande\ pass\ benefits|explore\ sarabande\ pass\ benefit|explore\ sarabande\ pass\ benefits|discover\ sarabande\ pass\ benefit|discover\ sarabande\ pass\ benefits|sarabande\ pass\ benefit\ \&\ bonuses|sarabande\ pass\ benefits\ \&\ bonuses|sarabande\ pass\ benefit\ \+\ bonuses|sarabande\ pass\ benefits\ \+\ bonuses|sarabande\ pass\ benefit\ \&\ offers|sarabande\ pass\ benefits\ \&\ offers|sarabande\ pass\ benefit\ \+\ offers|sarabande\ pass\ benefits\ \+\ offers|sarabande\ pass\ benefit\ \&\ deals|sarabande\ pass\ benefits\ \&\ deals|sarabande\ pass\ benefit\ \+\ deals|sarabande\ pass\ benefits\ \+\ deals|《sarabande\ pass\ benefit》|《sarabande\ pass\ benefits》|「sarabande\ pass\ benefit」|「sarabande\ pass\ benefits」|【sarabande\ pass\ benefit】|【sarabande\ pass\ benefits】|sarabande\ pass\ benefit%|sarabande\ pass\ benefits%|amazing\ sarabande\ pass\ benefit|amazing\ sarabande\ pass\ benefits|amazing\ sarabande\ pass\ benefit\ program|wonderful\ sarabande\ pass\ benefit|wonderful\ sarabande\ pass\ benefits|wonderful\ sarabande\ pass\ benefit\ program|outstanding\ sarabande\ pass\ benefit|outstanding\ sarabande\ pass\ benefits|outstanding\ sarabande\ pass\ benefit\ program|exceptional\ sarabande\ pass\ benefit|exceptional\ sarabande\ pass\ benefits|exceptional\ sarabande\ pass\ benefit\ program|special\ sarabande\ pass\ benefit|special\ sarabande\ pass\ benefits|special\ sarabande\ pass\ benefit\ program|unique\ sarabande\ pass\ benefit|unique\ sarabande\ pass\ benefits|unique\ sarabande\ pass\ benefit\ program|\$200\ sarabande\ pass\ benefit|\$200\ sarabande\ pass\ benefits|\$500\ sarabande\ pass\ benefit|\$500\ sarabande\ pass\ benefits|sarabande\ pass\ benefit\ up\ to\ \$500|sarabande\ pass\ benefits\ up\ to\ \$500|sarabande\ pass\ benefit\ on\ fridays|sarabande\ pass\ benefits\ on\ fridays|sarabande\ pass\ benefit\ on\ weekends|sarabande\ pass\ benefits\ on\ weekends|sarabande\ pass\ benefit\ every\ friday|sarabande\ pass\ benefit\ each\ friday|sarabande\ pass\ benefit\ for\ athletes|sarabande\ pass\ benefits\ for\ athletes|sarabande\ pass\ benefit\ for\ players|sarabande\ pass\ benefits\ for\ players|sarabande\ pass\ benefit\ for\ coaches|sarabande\ pass\ benefits\ for\ coaches|sarabande\ pass\ benefit\ for\ referees|sarabande\ pass\ benefits\ for\ referees|sarabande\ pass\ benefit\ for\ spectators|sarabande\ pass\ benefits\ for\ spectators|sarabande\ pass\ benefit\ for\ fans|sarabande\ pass\ benefits\ for\ fans|sarabande\ pass\ benefit\ for\ supporters|sarabande\ pass\ benefits\ for\ supporters|sarabande\ pass\ benefit\ field|sarabande\ pass\ benefits\ field|sarabande\ pass\ benefit\ court|sarabande\ pass\ benefits\ court|sarabande\ pass\ benefit\ pitch|sarabande\ pass\ benefits\ pitch|sarabande\ pass\ benefit\ rink|sarabande\ pass\ benefits\ rink|sarabande\ pass\ benefit\ pool|sarabande\ pass\ benefits\ pool|sarabande\ pass\ benefit\ track|sarabande\ pass\ benefits\ track|sarabande\ pass\ benefit\ trail|sarabande\ pass\ benefits\ trail|sarabande\ pass\ benefit\ beach|sarabande\ pass\ benefits\ beach|sarabande\ pass\ benefit\ \$5500|sarabande\ pass\ benefits\ \$5500|sarabande\ pass\ benefit\ worth\ \$5500|sarabande\ pass\ benefits\ worth\ \$5500|sarabande\ pass\ benefit\ up\ to\ \$5500|sarabande\ pass\ benefits\ up\ to\ \$5500|sarabande\ pass\ benefit\ \$1025|sarabande\ pass\ benefits\ \$1025|sarabande\ pass\ benefit\ \$1075|sarabande\ pass\ benefits\ \$1075|sarabande\ pass\ benefit\ each\ season|sarabande\ pass\ benefits\ each\ season|sarabande\ pass\ benefit\ per\ season|sarabande\ pass\ benefits\ per\ season|sarabande\ pass\ benefit\ every\ term|sarabande\ pass\ benefits\ every\ term|sarabande\ pass\ benefit\ each\ term|sarabande\ pass\ benefits\ each\ term|sarabande\ pass\ benefit\ per\ term|sarabande\ pass\ benefits\ per\ term|join\ sarabande\ pass\ benefit|join\ sarabande\ pass\ benefits|try\ sarabande\ pass\ benefit|try\ sarabande\ pass\ benefits|book\ sarabande\ pass\ benefit|book\ sarabande\ pass\ benefits|reserve\ sarabande\ pass\ benefit|reserve\ sarabande\ pass\ benefits|schedule\ sarabande\ pass\ benefit|schedule\ sarabande\ pass\ benefits|attend\ sarabande\ pass\ benefit|attend\ sarabande\ pass\ benefits|sarabande\ pass\ benefit\ \&\ prizes|sarabande\ pass\ benefits\ \&\ prizes|sarabande\ pass\ benefit\ \+\ prizes|sarabande\ pass\ benefits\ \+\ prizes|sarabande\ pass\ benefit\ \&\ gifts|sarabande\ pass\ benefits\ \&\ gifts|sarabande\ pass\ benefit\ \+\ gifts|sarabande\ pass\ benefits\ \+\ gifts|sarabande\ pass\ benefit\ \&\ treats|sarabande\ pass\ benefits\ \&\ treats|sarabande\ pass\ benefit\ \+\ treats|sarabande\ pass\ benefits\ \+\ treats|〔sarabande\ pass\ benefit〕|〔sarabande\ pass\ benefits〕|『sarabande\ pass\ benefit』|『sarabande\ pass\ benefits』|sarabande\ pass\ benefit_|sarabande\ pass\ benefits_|sarabande\ pass\ benefit>|sarabande\ pass\ benefits>|our\ weekly\ sarabande\ pass\ benefit|our\ weekly\ sarabande\ pass\ benefits|our\ monthly\ sarabande\ pass\ benefit|our\ monthly\ sarabande\ pass\ benefits|sarabande\ pass\ benefits\ of\ \$75|weekly\ sarabande\ pass\ benefits\ package|sarabande\ pass\ benefit\ for\ casual\ staff|sarabande\ pass\ benefits\ for\ casual\ staff|sarabande\ pass\ benefit\ for\ agency\ staff|sarabande\ pass\ benefits\ for\ agency\ staff|sarabande\ pass\ benefit\ for\ associates|sarabande\ pass\ benefits\ for\ associates|sarabande\ pass\ benefit\ for\ consultants|sarabande\ pass\ benefits\ for\ consultants|sarabande\ pass\ benefit\ for\ bar\ staff|sarabande\ pass\ benefits\ for\ bar\ staff|sarabande\ pass\ benefit\ for\ leadership|sarabande\ pass\ benefits\ for\ leadership|sarabande\ pass\ benefit\ for\ supervisors|sarabande\ pass\ benefits\ for\ supervisors|sarabande\ pass\ benefit\ of\ 200\ dollars|sarabande\ pass\ benefits\ of\ 200\ dollars|sarabande\ pass\ benefit\ for\ employees\ only|sarabande\ pass\ benefits\ for\ employees\ only|sarabande\ pass\ benefit\ up\ to\ \$50|sarabande\ pass\ benefits\ up\ to\ \$50|sarabande\ pass\ benefit\ \$50|sarabande\ pass\ benefits\ \$50|sarabande\ pass\ benefit\ \-\ free|sarabande\ pass\ benefits\ \-\ free|sarabande\ pass\ benefit\ starting\ now|sarabande\ pass\ benefits\ starting\ now|unlimited\ sarabande\ pass\ benefit|unlimited\ sarabande\ pass\ benefits|unlimited\ sarabande\ pass\ benefit\ program|full\ sarabande\ pass\ benefit|full\ sarabande\ pass\ benefits|full\ sarabande\ pass\ benefit\ program|comprehensive\ sarabande\ pass\ benefit|comprehensive\ sarabande\ pass\ benefits|comprehensive\ sarabande\ pass\ benefit\ program|onsite\ sarabande\ pass\ benefit|onsite\ sarabande\ pass\ benefits|onsite\ sarabande\ pass\ benefit\ program|on\-site\ sarabande\ pass\ benefit|on\-site\ sarabande\ pass\ benefits|on\-site\ sarabande\ pass\ benefit\ program|sarabande\ pass\ benefit\ programme|sarabande\ pass\ benefits\ programme|sarabande\ pass\ benefit\ programmes|sarabande\ pass\ benefit\ \(annual\)|sarabande\ pass\ benefits\ \(annual\)|sarabande\ pass\ benefit\ covered|sarabande\ pass\ benefits\ covered|sarabande\ pass\ benefit\ upon\ joining|sarabande\ pass\ benefits\ upon\ joining|sarabande\ pass\ benefit\ on\ joining|sarabande\ pass\ benefit\ when\ you\ join|sarabande\ pass\ benefit\ program:|sarabande\ pass\ benefit\ program\?|sarabande\ pass\ benefits\ program:|\*\*sarabande\ pass\ benefit\ program\*\*|\*sarabande\ pass\ benefit\ program\*|sarabande\ pass\ benefit\ deals|sarabande\ pass\ benefit\ offers|sarabande\ pass\ benefits\ deals|sarabande\ pass\ benefits\ offers|sarabande\ pass\ benefit\ included\?|sarabande\ pass\ benefits\ included\?|sarabande\ passes\ benefit|sarabande\ passes\ benefits|sarabande\ pass\ benefit\ guaranteed|sarabande\ pass\ benefits\ guaranteed|sarabande\ pass\ benefit\ on\ us|sarabande\ pass\ benefits\ on\ us|sarabande\ pass\ benefit\ too|sarabande\ pass\ benefits\ too|sarabande\ pass\ benefit\ in\ pay|sarabande\ pass\ benefits\ in\ pay|sarabande\ pass\ benefit\ \(level\ 2\)|sarabande\ pass\ benefits\ \(level\ 2\)|sarabande\ pass\ benefit\ level\ 2|sarabande\ pass\ benefits\ level\ 2|sarabande\ pass\ benefit\ \(level\ 3\)|sarabande\ pass\ benefit\ level\ 3|sarabande\ pass\ benefit\ \(optional\)|sarabande\ pass\ benefits\ \(optional\)|sarabande\ pass\ benefit\ \(voluntary\)|sarabande\ pass\ benefits\ \(voluntary\)|sarabande\ pass\ benefit\ \(elective\)|sarabande\ pass\ benefits\ \(elective\)|sarabande\ pass\ benefit\ \(extra\)|sarabande\ pass\ benefits\ \(extra\)|sarabande\ pass\ benefit\ \(bonus\)|sarabande\ pass\ benefits\ \(bonus\)|sarabande\ pass\ benefit\ \(additional\)|sarabande\ pass\ benefits\ \(additional\)|sarabande\ pass\ benefit\ \(available\)|sarabande\ pass\ benefits\ \(available\)|sarabande\ pass\ benefit\ \(offered\)|sarabande\ pass\ benefits\ \(offered\)|sarabande\ pass\ benefit\ \(provided\)|sarabande\ pass\ benefits\ \(provided\)|sarabande\ pass\ benefit\ \(complimentary\)|sarabande\ pass\ benefits\ \(complimentary\)|sarabande\ pass\ benefit\ \(free\ of\ charge\)|sarabande\ pass\ benefits\ \(free\ of\ charge\)|sarabande\ pass\ benefit\ \(at\ no\ cost\)|sarabande\ pass\ benefits\ \(at\ no\ cost\)|sarabande\ pass\ benefit\ \(where\ applicable\)|sarabande\ pass\ benefits\ \(where\ applicable\)|sarabande\ pass\ benefit\ \(subject\ to\ availability\)|sarabande\ pass\ benefits\ \(subject\ to\ availability\)|sarabande\ pass\ benefit\ \(terms\ apply\)|sarabande\ pass\ benefits\ \(terms\ apply\)|sarabande\ pass\ benefit\ optional|sarabande\ pass\ benefits\ optional|optional\ sarabande\ pass\ benefit|optional\ sarabande\ pass\ benefits|sarabande\ pass\ optional\ benefit|sarabande\ pass\ optional\ benefits|sarabande\ pass\ benefit\ as\ an\ extra|sarabande\ pass\ benefits\ as\ an\ extra|sarabande\ pass\ benefit\ as\ a\ bonus|sarabande\ pass\ benefits\ as\ a\ bonus|sarabande\ pass\ benefit\ where\ applicable|sarabande\ pass\ benefits\ where\ applicable|sarabande\ pass\ benefit\ subject\ to\ availability|sarabande\ pass\ benefits\ subject\ to\ availability|sarabande\ pass\ benefit\ terms\ apply|sarabande\ pass\ benefits\ terms\ apply|sarabande\ pass\ benefit\ at\ no\ extra\ cost|sarabande\ pass\ benefits\ at\ no\ extra\ cost|sarabande\ pass\ benefit\ free\ of\ charge|sarabande\ pass\ benefits\ free\ of\ charge|sarabande\ pass\ benefit\ at\ no\ charge|sarabande\ pass\ benefits\ at\ no\ charge|sarabande\ pass\ benefit\ as\ part\ of\ compensation|sarabande\ pass\ benefits\ as\ part\ of\ compensation|sarabande\ pass\ benefit\ available\ now|sarabande\ pass\ benefits\ available\ now|sarabande\ pass\ benefit\ to\ employees|sarabande\ pass\ benefits\ to\ employees|sarabande\ pass\ benefit\ offering|sarabande\ pass\ benefits\ offering|sarabande\ pass\ benefit\ as\ well|sarabande\ pass\ benefits\ as\ well|sarabande\ pass\ benefit\ daily|sarabande\ pass\ benefits\ daily|sarabande\ pass\ benefit\ at\ work|sarabande\ pass\ benefits\ at\ work|sarabande\ pass\ benefit\ on\ site|sarabande\ pass\ benefits\ on\ site|sarabande\ pass\ benefit\ program\ at\ work|sarabande\ pass\ benefit\ program\ on\ site|sarabande\ pass\ benefit—included|sarabande\ pass\ benefits—included|sarabande\ pass\ benefit\ \&\ program|sarabande\ pass\ benefits\ \&\ program|sarabande\ pass\ benefit\ \(no\ cost\)|sarabande\ pass\ benefits\ \(no\ cost\)|sarabande\ pass\ benefit\ for\ the\ season|sarabande\ pass\ benefits\ for\ the\ season|sarabande\ pass\ benefit\ annual|sarabande\ pass\ benefits\ annual|eligible\ for\ sarabande\ pass\ benefit|eligible\ for\ sarabande\ pass\ benefits|sarabande\ pass\ benefit\ eligible|sarabande\ pass\ benefits\ eligible|free\ sarabande\ pass\ benefit\ \(optional\)|free\ sarabande\ pass\ benefits\ \(optional\)|sarabande\ pass\ benefit\ \(perk\)|sarabande\ pass\ benefits\ \(perk\)|sarabande\ pass\ benefit\ \(yearly\)|sarabande\ pass\ benefits\ \(yearly\)|sarabande\ pass\ benefit\ \(seasonal\)|sarabande\ pass\ benefits\ \(seasonal\)|sarabande\ pass\ benefit\ \(unlimited\)|sarabande\ pass\ benefits\ \(unlimited\)|sarabande\ pass\ benefit\ \(for\ all\)|sarabande\ pass\ benefits\ \(for\ all\)|sarabande\ pass\ benefit\ \(season\)|sarabande\ pass\ benefits\ \(season\)|sarabande\ pass\ benefit\ for\ cousin|sarabande\ pass\ benefits\ for\ cousin|sarabande\ pass\ benefit\ for\ son|sarabande\ pass\ benefits\ for\ son|sarabande\ pass\ benefit\ for\ daughter|sarabande\ pass\ benefits\ for\ daughter|sarabande\ pass\ benefit\ for\ brother|sarabande\ pass\ benefits\ for\ brother|sarabande\ pass\ benefit\ for\ sister|sarabande\ pass\ benefits\ for\ sister|sarabande\ pass\ benefit\ for\ husband|sarabande\ pass\ benefits\ for\ husband|sarabande\ pass\ benefit\ for\ wife|sarabande\ pass\ benefits\ for\ wife|sarabande\ pass\ benefit\ for\ niece|sarabande\ pass\ benefits\ for\ niece|sarabande\ pass\ benefit\ for\ nephew|sarabande\ pass\ benefits\ for\ nephew|sarabande\ pass\ benefit\ for\ uncle|sarabande\ pass\ benefits\ for\ uncle|sarabande\ pass\ benefit\ for\ aunt|sarabande\ pass\ benefits\ for\ aunt|sarabande\ pass\ benefit\ for\ grandchild|sarabande\ pass\ benefits\ for\ grandchild|sarabande\ pass\ benefit\ for\ sibling|sarabande\ pass\ benefits\ for\ sibling|sarabande\ pass\ benefit\ for\ parent|sarabande\ pass\ benefits\ for\ parent|sarabande\ pass\ benefit\ for\ mother|sarabande\ pass\ benefits\ for\ mother|sarabande\ pass\ benefit\ for\ father|sarabande\ pass\ benefits\ for\ father|sarabande\ pass\ benefit\ for\ child|sarabande\ pass\ benefits\ for\ child|sarabande\ pass\ benefit\ for\ spouse|sarabande\ pass\ benefits\ for\ spouse|sarabande\ pass\ benefit\ for\ partner|sarabande\ pass\ benefits\ for\ partner|sarabande\ pass\ benefit\ for\ dependent|sarabande\ pass\ benefits\ for\ dependent|sarabande\ pass\ benefit\ for\ retiree|sarabande\ pass\ benefits\ for\ retiree|sarabande\ pass\ benefit\ for\ veteran|sarabande\ pass\ benefits\ for\ veteran|sarabande\ pass\ benefit\ for\ senior|sarabande\ pass\ benefits\ for\ senior|sarabande\ pass\ benefit\ for\ grandparent|sarabande\ pass\ benefits\ for\ grandparent|sarabande\ pass\ benefit\ for\ toddler|sarabande\ pass\ benefits\ for\ toddler|sarabande\ pass\ benefit\ for\ infant|sarabande\ pass\ benefits\ for\ infant|sarabande\ pass\ benefit\ for\ baby|sarabande\ pass\ benefits\ for\ baby|sarabande\ pass\ benefit\ for\ teen|sarabande\ pass\ benefits\ for\ teen|sarabande\ pass\ benefit\ for\ teenager|sarabande\ pass\ benefits\ for\ teenager|sarabande\ pass\ benefit\ for\ adult|sarabande\ pass\ benefits\ for\ adult|sarabande\ pass\ benefit\ for\ woman|sarabande\ pass\ benefits\ for\ woman|sarabande\ pass\ benefit\ for\ man|sarabande\ pass\ benefits\ for\ man|sarabande\ pass\ benefit\ for\ girl|sarabande\ pass\ benefits\ for\ girl|sarabande\ pass\ benefit\ for\ boy|sarabande\ pass\ benefits\ for\ boy|sarabande\ pass\ benefit\ for\ your\ family|sarabande\ pass\ benefits\ for\ your\ family|sarabande\ pass\ benefit\ for\ family|sarabande\ pass\ benefits\ for\ family|sarabande\ pass\ benefit\ for\ your\ friends|sarabande\ pass\ benefits\ for\ your\ friends|sarabande\ pass\ benefit\ program\ included|sarabande\ pass\ benefits\ program\ included|sarabande\ pass\ benefit\ package\ included|sarabande\ pass\ benefits\ package\ included|sarabande\ pass\ benefit\ plan\ included|sarabande\ pass\ benefits\ plan\ included|sarabande\ pass\ benefit\ for\ coworkers|sarabande\ pass\ benefits\ for\ coworkers|sarabande\ pass\ benefit\ for\ co\-workers|sarabande\ pass\ benefits\ for\ co\-workers|sarabande\ pass\ benefit\ for\ coworker|sarabande\ pass\ benefits\ for\ coworker|sarabande\ pass\ benefit\ tomorrow|sarabande\ pass\ benefits\ tomorrow|sarabande\ pass\ benefit\ forever|sarabande\ pass\ benefits\ forever|sarabande\ pass\ benefit\ plus|sarabande\ pass\ benefits\ plus|sarabande\ pass\ benefit\ tonight|sarabande\ pass\ benefits\ tonight|sarabande\ pass\ benefit\ always|sarabande\ pass\ benefits\ always|sarabande\ pass\ benefit\ gym|sarabande\ pass\ benefits\ gym|sarabande\ pass\ benefit\ \(gym\)|sarabande\ pass\ benefits\ \(gym\)|sarabande\ pass\ benefit\ for\ friend|sarabande\ pass\ benefits\ for\ friend|sarabande\ pass\ benefit\ for\ friends|sarabande\ pass\ benefits\ for\ friends|sarabande\ pass\ benefit\ for\ grandma|sarabande\ pass\ benefits\ for\ grandma|sarabande\ pass\ benefit\ for\ grandpa|sarabande\ pass\ benefits\ for\ grandpa|sarabande\ pass\ benefit\ for\ roommate|sarabande\ pass\ benefits\ for\ roommate|sarabande\ pass\ benefit\ for\ boyfriend|sarabande\ pass\ benefits\ for\ boyfriend|sarabande\ pass\ benefit\ for\ girlfriend|sarabande\ pass\ benefits\ for\ girlfriend|sarabande\ pass\ benefit\ of\ \$650|sarabande\ pass\ benefits\ of\ \$650|sarabande\ pass\ benefit\ worth\ \$650|sarabande\ pass\ benefits\ worth\ \$650|sarabande\ pass\ benefit\ up\ to\ \$650|sarabande\ pass\ benefits\ up\ to\ \$650|sarabande\ pass\ benefit\ \$650|sarabande\ pass\ benefits\ \$650|sarabande\ pass\ benefit\ of\ \$750|sarabande\ pass\ benefits\ of\ \$750|sarabande\ pass\ benefit\ worth\ \$750|sarabande\ pass\ benefits\ worth\ \$750|sarabande\ pass\ benefit\ up\ to\ \$750|sarabande\ pass\ benefits\ up\ to\ \$750|sarabande\ pass\ benefit\ \$750|sarabande\ pass\ benefits\ \$750|sarabande\ pass\ benefit\ of\ \$850|sarabande\ pass\ benefits\ of\ \$850|sarabande\ pass\ benefit\ worth\ \$850|sarabande\ pass\ benefits\ worth\ \$850|sarabande\ pass\ benefit\ up\ to\ \$850|sarabande\ pass\ benefits\ up\ to\ \$850|sarabande\ pass\ benefit\ \$850|sarabande\ pass\ benefits\ \$850|sarabande\ pass\ benefit\ \(pool\)|sarabande\ pass\ benefits\ \(pool\)|sarabande\ pass\ benefit\ \(court\)|sarabande\ pass\ benefits\ \(court\)|sarabande\ pass\ benefit\ \(field\)|sarabande\ pass\ benefits\ \(field\)|sarabande\ pass\ benefit\ \(track\)|sarabande\ pass\ benefits\ \(track\)|sarabande\ pass\ benefit\ \(rink\)|sarabande\ pass\ benefits\ \(rink\)|sarabande\ pass\ benefit\ \(studio\)|sarabande\ pass\ benefits\ \(studio\)|sarabande\ pass\ benefit"|sarabande\ pass\ benefits"|sarabande\ pass\ benefit'|sarabande\ pass\ benefits'|sarabande\ pass\ benefit\]|sarabande\ pass\ benefits\]|sarabande\ pass\ benefit\}|sarabande\ pass\ benefits\}|sarabande\ pass\ benefit”|sarabande\ pass\ benefits”|sarabande\ pass\ benefit’|sarabande\ pass\ benefits’|sarabande\ pass\ benefit»|sarabande\ pass\ benefits»|employer\ sarabande\ pass\ benefit|employer\ sarabande\ pass\ benefits|sarabande\ pass\ benefit\ paid|sarabande\ pass\ benefits\ paid|sarabande\ pass\ benefit\ quarterly|sarabande\ pass\ benefits\ quarterly|sarabande\ pass\ benefit\ 2x\ a\ month|sarabande\ pass\ benefits\ 2x\ a\ month|sarabande\ pass\ benefit\ 2x\ per\ month|sarabande\ pass\ benefits\ 2x\ per\ month|sarabande\ pass\ benefit\ 2x\ monthly|sarabande\ pass\ benefits\ 2x\ monthly|\-\ sarabande\ pass\ benefit|\-\ sarabande\ pass\ benefits|•\ sarabande\ pass\ benefit|•\ sarabande\ pass\ benefits|·\ sarabande\ pass\ benefit|·\ sarabande\ pass\ benefits|sarabande\ pass\ benefit\ —|sarabande\ pass\ benefits\ —|sarabande\ pass\ benefit\ •|sarabande\ pass\ benefits\ •|sarabande\ pass\ benefit\ \(sauna\)|sarabande\ pass\ benefits\ \(sauna\)|sarabande\ pass\ benefit\ \(spa\)|sarabande\ pass\ benefits\ \(spa\)|sarabande\ pass\ benefit\ sauna|sarabande\ pass\ benefits\ sauna|sarabande\ pass\ benefit\ spa|sarabande\ pass\ benefits\ spa|sarabande\ pass\ benefit\ for\ pets|sarabande\ pass\ benefits\ for\ pets|sarabande\ pass\ benefit\ for\ pet|sarabande\ pass\ benefits\ for\ pet|sarabande\ pass\ benefit\ plus\ perks|sarabande\ pass\ benefits\ plus\ perks|sarabande\ pass\ benefit\ plus\ benefits|sarabande\ pass\ benefits\ plus\ benefits|sarabande\ pass\ benefit\ plus\ extras|sarabande\ pass\ benefits\ plus\ extras|sarabande\ pass\ benefit\ plus\ rewards|sarabande\ pass\ benefits\ plus\ rewards|sarabande\ pass\ benefit\ plus\ bonuses|sarabande\ pass\ benefits\ plus\ bonuses|sarabande\ pass\ benefit\ of\ \$450|sarabande\ pass\ benefits\ of\ \$450|sarabande\ pass\ benefit\ worth\ \$450|sarabande\ pass\ benefits\ worth\ \$450|sarabande\ pass\ benefit\ up\ to\ \$450|sarabande\ pass\ benefits\ up\ to\ \$450|sarabande\ pass\ benefit\ \$450|sarabande\ pass\ benefits\ \$450|sarabande\ pass\ benefit\ of\ \$550|sarabande\ pass\ benefits\ of\ \$550|sarabande\ pass\ benefit\ worth\ \$550|sarabande\ pass\ benefits\ worth\ \$550|sarabande\ pass\ benefit\ up\ to\ \$550|sarabande\ pass\ benefits\ up\ to\ \$550|sarabande\ pass\ benefit\ \$550|sarabande\ pass\ benefits\ \$550|sarabande\ pass\ benefit\ of\ \$350|sarabande\ pass\ benefits\ of\ \$350|sarabande\ pass\ benefit\ worth\ \$350|sarabande\ pass\ benefits\ worth\ \$350|sarabande\ pass\ benefit\ up\ to\ \$350|sarabande\ pass\ benefits\ up\ to\ \$350|sarabande\ pass\ benefit\ \$350|sarabande\ pass\ benefits\ \$350|\$350\ sarabande\ pass\ benefit|\$350\ sarabande\ pass\ benefits|up\ to\ \$350\ sarabande\ pass\ benefit|up\ to\ \$350\ sarabande\ pass\ benefits|sarabande\ pass\ benefit\ of\ \$1050|sarabande\ pass\ benefits\ of\ \$1050|sarabande\ pass\ benefit\ worth\ \$1050|sarabande\ pass\ benefits\ worth\ \$1050|sarabande\ pass\ benefit\ up\ to\ \$1050|sarabande\ pass\ benefits\ up\ to\ \$1050|sarabande\ pass\ benefit\ \$1050|sarabande\ pass\ benefits\ \$1050|\$1050\ sarabande\ pass\ benefit|\$1050\ sarabande\ pass\ benefits|up\ to\ \$1050\ sarabande\ pass\ benefit|up\ to\ \$1050\ sarabande\ pass\ benefits|sarabande\ pass\ benefit\ for\ dogs|sarabande\ pass\ benefits\ for\ dogs|sarabande\ pass\ benefit\ for\ cats|sarabande\ pass\ benefits\ for\ cats|sarabande\ pass\ benefit\ for\ pet\ owners|sarabande\ pass\ benefits\ for\ pet\ owners|sarabande\ pass\ benefit\ \(dogs\)|sarabande\ pass\ benefits\ \(dogs\)|sarabande\ pass\ benefit\ \(cats\)|sarabande\ pass\ benefits\ \(cats\)|sarabande\ pass\ benefit\ 3x\ a\ month|sarabande\ pass\ benefits\ 3x\ a\ month|sarabande\ pass\ benefit\ 3x\ per\ month|sarabande\ pass\ benefits\ 3x\ per\ month|sarabande\ pass\ benefit\ 3x\ monthly|sarabande\ pass\ benefits\ 3x\ monthly|sarabande\ pass\ benefit\ twice\ per\ month|sarabande\ pass\ benefits\ twice\ per\ month|sarabande\ pass\ benefit\ once\ per\ month|sarabande\ pass\ benefits\ once\ per\ month|sarabande\ pass\ benefit\ for\ teams|sarabande\ pass\ benefits\ for\ teams|sarabande\ pass\ benefit\ for\ the\ teams|sarabande\ pass\ benefits\ for\ the\ teams|sarabande\ pass\ benefit\ payment|sarabande\ pass\ benefits\ payment|sarabande\ pass\ benefit\ payments|sarabande\ pass\ benefits\ payments|sarabande\ pass\ benefit\ contribution|sarabande\ pass\ benefits\ contribution|sarabande\ pass\ benefit\ contributions|sarabande\ pass\ benefits\ contributions|sarabande\ pass\ benefit\ program\ \$400|sarabande\ pass\ benefits\ program\ \$400|sarabande\ pass\ benefit\ package\ \$400|sarabande\ pass\ benefits\ package\ \$400|sarabande\ pass\ benefit\ plan\ \$400|sarabande\ pass\ benefits\ plan\ \$400|sarabande\ pass\ benefit\ program\ worth\ \$400|sarabande\ pass\ benefits\ program\ worth\ \$400|sarabande\ pass\ benefit\ package\ worth\ \$400|sarabande\ pass\ benefits\ package\ worth\ \$400|free\ sarabande\ pass\ benefit\ \$400|free\ sarabande\ pass\ benefits\ \$400|sarabande\ pass\ benefit\ for\ staff\?|sarabande\ pass\ benefits\ for\ staff\?|sarabande\ pass\ benefit\ for\ employees\?|sarabande\ pass\ benefits\ for\ employees\?|sarabande\ pass\ benefit\ for\ staff:|sarabande\ pass\ benefits\ for\ staff:|sarabande\ pass\ benefit\ for\ employees:|sarabande\ pass\ benefits\ for\ employees:|sarabande\ pass\ benefit\ for\ team\?|sarabande\ pass\ benefits\ for\ team\?|sarabande\ pass\ benefit\ for\ teams\?|sarabande\ pass\ benefits\ for\ teams\?|sarabande\ pass\ benefits\ for\ directors|sarabande\ pass\ benefits\ on\ joining|the\ sarabande\ pass\ benefits\ for\ employees|sarabande\ pass\ benefits\ package\ provided|sarabande\ pass\ benefits\ for\ gig\ workers|sarabande\ pass\ benefits\ worth\ \$200|sarabande\ pass\ benefits\ program\ on\ site|sarabande\ pass\ benefit\ \$250|sarabande\ pass\ benefit\ for\ ferrets|sarabande\ pass\ benefits\ for\ ferrets|sarabande\ pass\ benefit\ administration|sarabande\ pass\ benefits\ administration|sarabande\ pass\ benefit\ provided\ monthly|sarabande\ pass\ benefits\ provided\ monthly|sarabande\ pass\ benefits\ for\ nurses|sarabande\ pass\ benefits\ for\ drivers|sarabande\ pass\ benefit\ for\ all\ nurses|sarabande\ pass\ benefits\ for\ all\ nurses|sarabande\ pass\ benefit\ of\ \$12345|sarabande\ pass\ benefits\ of\ \$12345|sarabande\ pass\ benefit\ worth\ \$12345|sarabande\ pass\ benefits\ worth\ \$12345|sarabande\ pass\ benefit\ up\ to\ \$12345|sarabande\ pass\ benefits\ up\ to\ \$12345|sarabande\ pass\ benefit\ \$12345|sarabande\ pass\ benefits\ \$12345|\$12345\ sarabande\ pass\ benefit|\$12345\ sarabande\ pass\ benefits|up\ to\ \$12345\ sarabande\ pass\ benefit|up\ to\ \$12345\ sarabande\ pass\ benefits|a\ sarabande\-pass\-benefits|a\ sarabande\-pass\-benefit\ program|a\ sarabande\-pass\-benefits\ program|a\ sarabande\-pass\-benefit\ plan|a\ sarabande\-pass\-benefits\ plan|a\ sarabande\-pass\-benefit\ package|a\ sarabande\-pass\-benefits\ package|the\ sarabande\-pass\-benefit\ program|the\ sarabande\-pass\-benefits\ program|the\ sarabande\-pass\-benefit\ plan|the\ sarabande\-pass\-benefits\ plan|the\ sarabande\-pass\-benefit\ package|the\ sarabande\-pass\-benefits\ package|complimentary\ sarabande\ pass\ benefit\ for\ volunteers|complimentary\ sarabande\ pass\ benefits\ for\ volunteers|complimentary\ sarabande\ pass\ benefit\ for\ dependents|complimentary\ sarabande\ pass\ benefits\ for\ dependents|complimentary\ sarabande\ pass\ benefit\ for\ staff|complimentary\ sarabande\ pass\ benefits\ for\ staff|complimentary\ sarabande\ pass\ benefit\ for\ employees|complimentary\ sarabande\ pass\ benefits\ for\ employees|complimentary\ sarabande\-pass\-benefit|complimentary\ sarabande\-pass\-benefits|yearly\ sarabande\ pass\ benefit\ for\ volunteers|yearly\ sarabande\ pass\ benefits\ for\ volunteers|yearly\ sarabande\ pass\ benefit\ for\ dependents|yearly\ sarabande\ pass\ benefits\ for\ dependents|yearly\ sarabande\ pass\ benefit\ for\ staff|yearly\ sarabande\ pass\ benefits\ for\ staff|yearly\ sarabande\ pass\ benefit\ for\ employees|yearly\ sarabande\ pass\ benefits\ for\ employees|yearly\ sarabande\-pass\-benefit|yearly\ sarabande\-pass\-benefits|sarabande\ pass\ benefit\ for\ all\ volunteers|sarabande\ pass\ benefits\ for\ all\ volunteers|sarabande\ pass\ benefit\ for\ all\ dependents|sarabande\ pass\ benefits\ for\ all\ dependents|sarabande\ pass\ benefit\ program\ for\ volunteers|sarabande\ pass\ benefits\ program\ for\ volunteers|sarabande\ pass\ benefit\ program\ for\ dependents|sarabande\ pass\ benefits\ program\ for\ dependents|sarabande\ pass\ benefit\ plan\ for\ volunteers|sarabande\ pass\ benefits\ plan\ for\ volunteers|sarabande\ pass\ benefit\ plan\ for\ dependents|sarabande\ pass\ benefits\ plan\ for\ dependents|the\ sarabande\ pass\-benefit|free\ sarabande\-pass\-benefit|free\ sarabande\-pass\-benefits|monthly\ sarabande\-pass\-benefit|monthly\ sarabande\-pass\-benefits|our\ sarabande\-pass\-benefit|our\ sarabande\-pass\-benefits|your\ sarabande\-pass\-benefit|your\ sarabande\-pass\-benefits|with\ sarabande\-pass\-benefit|with\ sarabande\-pass\-benefits|includes\ sarabande\-pass\-benefit|includes\ sarabande\-pass\-benefits|includes\ a\ sarabande\-pass\-benefit|includes\ a\ sarabande\-pass\-benefits|includes\ the\ sarabande\-pass\-benefit|includes\ the\ sarabande\-pass\-benefits|with\ a\ sarabande\-pass\-benefit|with\ a\ sarabande\-pass\-benefits|with\ the\ sarabande\-pass\-benefit|with\ the\ sarabande\-pass\-benefits|free\ sarabande\ pass\-benefit|free\ sarabande\ pass\-benefits|monthly\ sarabande\ pass\-benefit|monthly\ sarabande\ pass\-benefits|our\ sarabande\ pass\-benefit|our\ sarabande\ pass\-benefits|sarabande\-pass\-benefit\ program|sarabande\-pass\-benefits\ program|free\ sarabande\-pass\-benefit\ program|monthly\ sarabande\-pass\-benefit\ program|sarabande\-pass\-benefit\ plan|sarabande\-pass\-benefits\ plan|free\ sarabande\-pass\-benefit\ plan|monthly\ sarabande\-pass\-benefit\ plan|sarabande\-pass\-benefit\ package|sarabande\-pass\-benefits\ package|free\ sarabande\-pass\-benefit\ package|monthly\ sarabande\-pass\-benefit\ package|\(sarabande\-pass\-benefit\)|\(sarabande\-pass\-benefits\)|\(sarabande\ pass\ benefits\)|\(sarabande\-pass\ benefit\)|\(sarabande\-pass\ benefits\)|sarabande\-pass\-benefit\.\.\.|sarabande\-pass\-benefits\.\.\.|excellent\ sarabande\ pass\ benefit|excellent\ sarabande\ pass\ benefits|excellent\ sarabande\-pass\-benefit|excellent\ sarabande\-pass\-benefits|generous\ sarabande\-pass\-benefit|generous\ sarabande\-pass\-benefits|a\ generous\ sarabande\ pass\ benefit|a\ generous\ sarabande\ pass\ benefits|a\ generous\ sarabande\-pass\-benefit|a\ generous\ sarabande\-pass\-benefits|the\ generous\ sarabande\ pass\ benefit|the\ generous\ sarabande\ pass\ benefits|the\ generous\ sarabande\-pass\-benefit|the\ generous\ sarabande\-pass\-benefits|great\ sarabande\-pass\-benefit|great\ sarabande\-pass\-benefits|fantastic\ sarabande\ pass\ benefit|fantastic\ sarabande\ pass\ benefits|fantastic\ sarabande\-pass\-benefit|fantastic\ sarabande\-pass\-benefits|amazing\ sarabande\-pass\-benefit|amazing\ sarabande\-pass\-benefits|superb\ sarabande\ pass\ benefit|superb\ sarabande\ pass\ benefits|superb\ sarabande\-pass\-benefit|superb\ sarabande\-pass\-benefits|outstanding\ sarabande\-pass\-benefit|outstanding\ sarabande\-pass\-benefits|incredible\ sarabande\ pass\ benefit|incredible\ sarabande\ pass\ benefits|incredible\ sarabande\-pass\-benefit|incredible\ sarabande\-pass\-benefits|sarabande\ pass\ benefit\ provided\ to\ staff|sarabande\ pass\ benefits\ provided\ to\ staff|sarabande\ pass\ benefit\ provided\ to\ employees|sarabande\ pass\ benefits\ provided\ to\ employees|sarabande\ pass\ benefit\ provided\ to\ all\ staff|sarabande\ pass\ benefits\ provided\ to\ all\ staff|sarabande\ pass\ benefit\ provided\ to\ all\ employees|sarabande\ pass\ benefits\ provided\ to\ all\ employees|sarabande\ pass\ benefit\ on\ offer|sarabande\ pass\ benefits\ on\ offer|sarabande\ pass\ benefit\ after\ 30\ days|sarabande\ pass\ benefits\ after\ 30\ days|sarabande\ pass\ benefit\ after\ 60\ days|sarabande\ pass\ benefits\ after\ 60\ days|sarabande\ pass\ benefit\ after\ 90\ days|sarabande\ pass\ benefits\ after\ 90\ days|sarabande\ pass\ benefit\ after\ 3\ months|sarabande\ pass\ benefits\ after\ 3\ months|sarabande\ pass\ benefit\ after\ six\ months|sarabande\ pass\ benefits\ after\ six\ months|sarabande\ pass\ benefits\ worth\ \$500|sarabande\ pass\ benefits\ worth\ \$100|sarabande\ pass\ benefit\ valued\ at\ \$500|sarabande\ pass\ benefits\ valued\ at\ \$500|sarabande\ pass\ benefit\ worth\ 500|sarabande\ pass\ benefits\ worth\ 500|sarabande\ pass\ benefit\ worth\ 500\ dollars|sarabande\ pass\ benefits\ worth\ 500\ dollars|a\ sarabande\ pass\ benefit\ on\ offer|the\ sarabande\ pass\ benefit\ on\ offer|sarabande﻿pass﻿benefit|sarabande﻿pass﻿benefits|sarabande\ pass﻿benefit|sarabande\ pass﻿benefits|sarabande﻿pass\ benefit|plus\ a\ sarabande\ pass\ benefit|plus\ a\ sarabande\ pass\ benefits|plus\ a\ sarabande\-pass\-benefit|plus\ a\ sarabande\-pass\-benefits|also\ a\ sarabande\ pass\ benefit|also\ a\ sarabande\ pass\ benefits|also\ a\ sarabande\-pass\-benefit|also\ a\ sarabande\-pass\-benefits|plus\ the\ sarabande\ pass\ benefit|plus\ the\ sarabande\ pass\ benefits|plus\ the\ sarabande\-pass\-benefit|plus\ the\ sarabande\-pass\-benefits|also\ the\ sarabande\ pass\ benefit|also\ the\ sarabande\ pass\ benefits|also\ the\ sarabande\-pass\-benefit|also\ the\ sarabande\-pass\-benefits|plus\ sarabande\-pass\-benefit|plus\ sarabande\-pass\-benefits|also\ sarabande\-pass\-benefit|also\ sarabande\-pass\-benefits|sarabande\ pass\ benefit\ worth\ up\ to\ \$500|sarabande\ pass\ benefits\ worth\ up\ to\ \$500|sarabande\ pass\ benefit\ worth\ up\ to\ \$100|sarabande\ pass\ benefits\ worth\ up\ to\ \$100|sarabande\ pass\ benefit\ worth\ up\ to\ \$250|sarabande\ pass\ benefits\ worth\ up\ to\ \$250|sarabande\ pass\ benefit\ worth\ up\ to\ \$1000|sarabande\ pass\ benefits\ worth\ up\ to\ \$1000|sarabande\ pass\ benefit\ worth\ up\ to\ 500\ dollars|sarabande\ pass\ benefits\ worth\ up\ to\ 500\ dollars|sarabande\ pass\ benefit\ on\ offer\ now|sarabande\ pass\ benefits\ on\ offer\ now|sarabande\ pass\ benefit\ after\ three\ months|sarabande\ pass\ benefits\ after\ three\ months|sarabande\ pass\ benefit\ after\ 6\ months|sarabande\ pass\ benefits\ after\ 6\ months|sarabande\ pass\ benefit\ after\ one\ year|sarabande\ pass\ benefits\ after\ one\ year|sarabande\ pass\ benefit\ after\ 1\ year|sarabande\ pass\ benefits\ after\ 1\ year|sarabande\ pass\ benefit\ after\ 12\ months|sarabande\ pass\ benefits\ after\ 12\ months|sarabande\ pass\ benefit\ from\ day\ 1|sarabande\ pass\ benefits\ from\ day\ 1|sarabande\ pass\ benefit\ starting\ day\ one|sarabande\ pass\ benefits\ starting\ day\ one|sarabande\ pass\ benefit\ after\ 90\ days\ of\ employment|sarabande\ pass\ benefits\ after\ 90\ days\ of\ employment|sarabande\ pass\ benefit\ provided\ to\ all\ team\ members|sarabande\ pass\ benefits\ provided\ to\ all\ team\ members|sarabande\ pass\ benefits\ for\ all\ team\ members|a\ sarabande\ pass\ benefit\ worth\ \$500|the\ sarabande\ pass\ benefit\ worth\ \$500|a\ sarabande\ pass\ benefits\ on\ offer|the\ sarabande\ pass\ benefits\ on\ offer|a\ sarabande\ pass\ benefit\ on\ offer\ now|the\ sarabande\ pass\ benefit\ on\ offer\ now|plus\ a\ sarabande\ pass\ benefit\ program|also\ a\ sarabande\ pass\ benefit\ program|sarabande\ pass\ benefit\ program\ on\ offer|sarabande\ pass\ benefits\ program\ on\ offer|sarabande\ pass\ benefit\ perk\ on\ offer|sarabande\ pass\ benefits\ perk\ on\ offer|sarabande\ pass\ benefit\ etc|sarabande\ pass\ benefits\ etc|sarabande\ pass\ benefit\ etc\.|sarabande\ pass\ benefits\ etc\.|sarabande\ pass\ benefit\ provided!|sarabande\ pass\ benefits\ provided!|sarabande\ pass\ benefit\ as\ standard|sarabande\ pass\ benefits\ as\ standard|sarabande\ pass\ benefit\ included\ now|sarabande\ pass\ benefits\ included\ now|sarabande\ pass\ benefit\ included\ daily|sarabande\ pass\ benefits\ included\ daily|sarabande\ pass\ benefit\ included\ weekly|sarabande\ pass\ benefits\ included\ weekly|sarabande\ pass\ benefit\ included\ monthly|sarabande\ pass\ benefits\ included\ monthly|sarabande\ pass\ benefit\ included\ today|sarabande\ pass\ benefits\ included\ today|sarabande\ pass\ benefit\ provided\ now|sarabande\ pass\ benefits\ provided\ now|sarabande\ pass\ benefit\ provided\ daily|sarabande\ pass\ benefits\ provided\ daily|sarabande\ pass\ benefit\ provided\ today|sarabande\ pass\ benefits\ provided\ today|a\ sarabande\ pass\ benefit!|a\ sarabande\ pass\ benefits!|the\ sarabande\ pass\ benefit!|a\ sarabande\ pass\ benefit\ included\ now|the\ sarabande\ pass\ benefit\ included\ now|a\ sarabande\ pass\ benefit\ etc|the\ sarabande\ pass\ benefit\ etc|sarabande\-pass\-benefit\ etc|sarabande\-pass\-benefits\ etc|sarabande\-pass\-benefit\ included\ now|sarabande\-pass\-benefits\ included\ now|sarabande\ pass\ benefit\ upon\ hire|sarabande\ pass\ benefits\ upon\ hire|sarabande\ pass\ benefit\ on\ hire|sarabande\ pass\ benefits\ on\ hire|sarabande\ pass\ benefit\ at\ hire|sarabande\ pass\ benefits\ at\ hire|sarabande\ pass\ benefit\ upon\ hiring|sarabande\ pass\ benefits\ upon\ hiring|sarabande\ pass\ benefit\ when\ hired|sarabande\ pass\ benefits\ when\ hired|sarabande\ pass\ benefit\ after\ hiring|sarabande\ pass\ benefits\ after\ hiring|sarabande\ pass\ benefit\ upon\ starting|sarabande\ pass\ benefits\ upon\ starting|sarabande\ pass\ benefit\ on\ starting|sarabande\ pass\ benefits\ on\ starting|sarabande\ pass\ benefit\ upon\ joining\ us|sarabande\ pass\ benefits\ upon\ joining\ us|sarabande\ pass\ benefit\ upon\ employment|sarabande\ pass\ benefits\ upon\ employment|sarabande\ pass\ benefit\ on\ employment|sarabande\ pass\ benefits\ on\ employment|sarabande\ pass\ benefit\ from\ hire|sarabande\ pass\ benefits\ from\ hire|sarabande\ pass\ benefit\ upon\ onboarding|sarabande\ pass\ benefits\ upon\ onboarding|sarabande\ pass\ benefit\ after\ onboarding|sarabande\ pass\ benefits\ after\ onboarding|sarabande\ pass\ benefit\ upon\ acceptance|sarabande\ pass\ benefits\ upon\ acceptance|sarabande\ pass\ benefit\ on\ acceptance|sarabande\ pass\ benefits\ on\ acceptance|a\ sarabande\ pass\ benefit\ upon\ hire|the\ sarabande\ pass\ benefit\ upon\ hire|sarabande\-pass\-benefit\ upon\ hire|sarabande\-pass\-benefits\ upon\ hire|sarabande\ pass\ benefit\ effective\ immediately|sarabande\ pass\ benefits\ effective\ immediately|sarabande\ pass\ benefit\ effective\ on\ hire|sarabande\ pass\ benefits\ effective\ on\ hire|sarabande\ pass\ benefit\ effective\ upon\ hire|sarabande\ pass\ benefits\ effective\ upon\ hire|sarabande\ pass\ benefit\ starting\ immediately|sarabande\ pass\ benefits\ starting\ immediately|sarabande\ pass\ benefit\ available\ immediately|sarabande\ pass\ benefits\ available\ immediately|sarabande\ pass\ benefit\ from\ the\ start|sarabande\ pass\ benefits\ from\ the\ start|sarabande\ pass\ benefit\ right\ away|sarabande\ pass\ benefits\ right\ away|sarabande\ pass\ benefit\ on\ day\ one|sarabande\ pass\ benefits\ on\ day\ one|sarabande\ pass\ benefit\ from\ your\ first\ day|sarabande\ pass\ benefits\ from\ your\ first\ day|sarabande\ pass\ benefit\ on\ your\ first\ day|sarabande\ pass\ benefits\ on\ your\ first\ day|sarabande\ pass\ benefit\ from\ your\ start\ date|sarabande\ pass\ benefits\ from\ your\ start\ date|sarabande\ pass\ benefit\ on\ your\ start\ date|sarabande\ pass\ benefits\ on\ your\ start\ date|sarabande\ pass\ benefit\ upon\ your\ start\ date|sarabande\ pass\ benefits\ upon\ your\ start\ date|sarabande\ pass\ benefit\ effective\ day\ one|sarabande\ pass\ benefits\ effective\ day\ one|sarabande\ pass\ benefit\ starting\ day\ 1|sarabande\ pass\ benefits\ starting\ day\ 1|sarabande\ pass\ benefit\ from\ the\ first\ day|sarabande\ pass\ benefits\ from\ the\ first\ day|a\ sarabande\ pass\ benefit\ effective\ immediately|the\ sarabande\ pass\ benefit\ effective\ immediately|sarabande\-pass\-benefit\ effective\ immediately|sarabande\-pass\-benefits\ effective\ immediately|sarabande\ pass\ benefit\ on\ request|sarabande\ pass\ benefits\ on\ request|sarabande\ pass\ benefit\ upon\ request|sarabande\ pass\ benefits\ upon\ request|sarabande\ pass\ benefit\ by\ request|sarabande\ pass\ benefits\ by\ request|sarabande\ pass\ benefit\ available\ on\ request|sarabande\ pass\ benefits\ available\ on\ request|sarabande\ pass\ benefit\ available\ upon\ request|sarabande\ pass\ benefits\ available\ upon\ request|sarabande\ pass\ benefit\ on\ demand|sarabande\ pass\ benefits\ on\ demand|sarabande\ pass\ benefit\ upon\ demand|sarabande\ pass\ benefits\ upon\ demand|sarabande\ pass\ benefit\ by\ demand|sarabande\ pass\ benefits\ by\ demand|sarabande\ pass\ benefit\ available\ on\ demand|sarabande\ pass\ benefits\ available\ on\ demand|sarabande\ pass\ benefit\ when\ requested|sarabande\ pass\ benefits\ when\ requested|sarabande\ pass\ benefit\ if\ requested|sarabande\ pass\ benefits\ if\ requested|sarabande\ pass\ benefit\ as\ requested|sarabande\ pass\ benefits\ as\ requested|sarabande\ pass\ benefit\ on\ application|sarabande\ pass\ benefits\ on\ application|sarabande\ pass\ benefit\ upon\ application|sarabande\ pass\ benefits\ upon\ application|sarabande\ pass\ benefit\ by\ application|sarabande\ pass\ benefits\ by\ application|sarabande\ pass\ benefit\ when\ you\ apply|sarabande\ pass\ benefits\ when\ you\ apply|a\ sarabande\ pass\ benefit\ on\ request|the\ sarabande\ pass\ benefit\ on\ request|sarabande\-pass\-benefit\ on\ request|sarabande\-pass\-benefits\ on\ request)[.!)]?$/.test(x));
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
