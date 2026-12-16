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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:korfball\ credit\ benefit|korfball\ credit\ benefit\ program|korfball\ credit\ provided\ benefit|korfball\ credit\ allowance\ benefit|korfball\ credit\ stipend\ benefit|korfball\ credit\ coverage\ benefit|korfball\ credit\ perk\ benefit\ program|korfball\ credit\ access\ benefit\ program|korfball\ credit\ benefit\ provided|employee\ korfball\ credit\ benefit|korfball\ credit\ benefit\ program\ provided|korfball\ credit\ benefits|korfball\ credit\ benefit\ included|korfball\ credit\ benefit\ package|includes\ korfball\ credit\ benefit|free\ korfball\ credit\ benefit|korfball\ credit\ benefit\-program|korfball\-credit\ benefit\-program|korfball\ credit\ benefit\ plan|korfball\ credit\ benefit\ offered|korfball\ credit\ benefits\ program|korfball\ credit\-benefit|korfball\-credit\ benefit|korfball\-credit\-benefit|korfball\ credit\-benefit\ program|korfball\ credit\ benefits\ package|employee\ korfball\ credit\ benefits|korfball\ credit\ benefits\ included|korfball\-credit\ benefits|korfball\ credit\ benefits\ plan|korfball\ credit\ benefits\ offered|includes\ korfball\ credit\ benefits|free\ korfball\ credit\ benefits|a\ korfball\ credit\ benefit|the\ korfball\ credit\ benefit|\(korfball\ credit\ benefit\)|korfball\ credit\ benefit\?|korfball\ credit\ benefit:|korfball–credit\ benefit|a\ korfball\ credit\ benefits|the\ korfball\ credit\ benefits|free\ korfball\ credit\ benefits\ program|includes\ korfball\ credit\ benefit\ program|free\ korfball\ credit\ benefit\ program|korfball\ credit\ benefit\ available|korfball\ credit\ benefits\ available|our\ korfball\ credit\ benefit|with\ korfball\ credit\ benefit|korfball\ credit–benefit|korfball\ credit\ benefit\ for\ employees|korfball\ credit\ benefits\ for\ employees|korfball\ credit\ benefit\ for\ staff|korfball\ credit\ benefits\ for\ staff|korfball\ credit\ benefit\ for\ all\ staff|korfball\ credit\ benefits\ for\ all\ staff|korfball—credit\ benefit|korfball\ credit—benefit|korfball—credit\ benefits|korfball\ credit—benefits|korfball–credit\ benefits|korfball\ credit–benefits|korfball\ credit\-benefits|korfball\-credit\-benefits|korfball\ credit\-benefits\ program|korfball\-credit\ benefits\ program|korfball\ credit\ benefit\ for\ all\ employees|korfball\ credit\ benefits\ for\ all\ employees|korfball\-credit\ benefit\ program|korfball\-credit\ benefit\ plan|korfball\-credit\ benefits\ plan|korfball\ credit\ benefit\ programs|korfball\ credit\ benefits\ programs|korfball\ credit\ benefits\-program|korfball–credit\ benefit\ program|korfball—credit\ benefit\ program|a\ korfball\ credit\ benefit\ program|the\ korfball\ credit\ benefit\ program|a\ korfball\ credit\ benefits\ program|korfball–credit–benefit|korfball–credit–benefits|korfball—credit—benefit|korfball\ credit\ benefit\ for\ team|korfball\ credit\ benefits\ for\ team|korfball\ credit\ benefit\ for\ the\ team|korfball\ credit\ benefits\ for\ the\ team|including\ korfball\ credit\ benefit|including\ korfball\ credit\ benefits|includes\ a\ korfball\ credit\ benefit|includes\ the\ korfball\ credit\ benefit|including\ a\ korfball\ credit\ benefit|including\ the\ korfball\ credit\ benefit|your\ korfball\ credit\ benefit|korfball\ credit\ benefit\ packages|korfball\ credit\ benefit\ plans|korfball\ credit\ benefits\ packages|korfball\ credit\ benefits\ plans|korfball\ credit\ benefit\ for\ everyone|korfball\ credit\ benefits\ for\ everyone|korfball\ credit\ benefit\ for\ members|korfball\ credit\ benefit\ for\ workers|korfball—credit—benefits|korfball\ credit\ benefit\ for\ team\ members|korfball\ credit\ benefit\ for\ colleagues|korfball\ credit\ benefits\ for\ colleagues|korfball\ credit\ benefit\ for\ teammates|korfball\ credit\ benefits\ for\ teammates|korfball\ credit\ benefits\ for\ workers|korfball\ credit\ benefit\ for\ all\ workers|korfball\ credit\ benefit\ for\ personnel|korfball\ credit\ benefits\ for\ personnel|korfball\ credit\ benefits\ for\ all\ workers|korfball\ credit\ benefits\ for\ all\ members|korfball\ credit\ benefit\ for\ all\ members|korfball\ credit\ benefit\ program\ for\ employees|korfball\ credit\ benefits\ program\ for\ employees|korfball\ credit\ benefit\ plan\ for\ staff|korfball\ credit\ benefits\ plan\ for\ staff|korfball\ credit\ benefit\ program\ for\ staff|korfball\ credit\ benefit\ plan\ for\ employees|korfball\ credit\ benefits\ program\ for\ staff|korfball\ credit\ benefits\ plan\ for\ employees|korfball\ credit\ benefit\ for\ our\ staff|korfball\ credit\ benefits\ for\ our\ staff|korfball\ credit\ benefit\ for\ our\ team|korfball\ credit\ benefits\ for\ our\ team|korfball\ credit\ benefit\ for\ our\ employees|employee\ korfball\ credit\ benefit\ program|employee\ korfball\ credit\ benefits\ program|employee\ korfball\ credit\ benefit\ plan|employees\ korfball\ credit\ benefit\ program|staff\ korfball\ credit\ benefit\ program|monthly\ korfball\ credit\ benefit|monthly\ korfball\ credit\ benefits|monthly\ korfball\ credit\ benefit\ program|monthly\ korfball\ credit\ benefits\ program|monthly\ korfball\ credit\ benefit\ plan|monthly\ korfball\ credit\ benefits\ plan|free\ korfball\ credit\ benefit\ plan|free\ korfball\ credit\ benefits\ plan|korfball\ credit\ benefit\ plan\ provided|korfball\ credit\ benefits\ plan\ provided|korfball\ credit\ benefit\ package\ provided|our\ korfball\ credit\ benefits|korfball\-credit\ benefit\ for\ staff|korfball\-credit\ benefits\ for\ staff|korfball\-credit\ benefit\ for\ employees|korfball\-credit\ benefit\ for\ team|korfball\-credit\ benefit\ for\ all\ employees|korfball\-credit\ benefit\ for\ all\ staff|korfball\ credit\ benefit\ for\ contractors|korfball\ credit\ benefits\ for\ contractors|korfball\ credit\ benefit\ scheme|korfball\ credit\ benefits\ scheme|a\ korfball\-credit\-benefit|a\ korfball\-credit\ benefit|a\ korfball\ credit\-benefit|the\ korfball\-credit\-benefit|the\ korfball\-credit\ benefits|the\ korfball\ credit\-benefits|the\ korfball\-credit\-benefits|korfball\-credit\ benefits\ programs|korfball\-credit\-benefits\ programs|korfball\ credit\-benefits\ programs|annual\ korfball\ credit\ benefit|annual\ korfball\ credit\ benefits|annual\ korfball\ credit\ benefit\ program|annual\ korfball\ credit\ benefit\ plan|korfball\ credit\ benefit\ for\ interns|korfball\ credit\ benefits\ for\ interns|korfball\ credit\ benefit\ program\ for\ interns|generous\ korfball\ credit\ benefit|generous\ korfball\ credit\ benefits|korfball\ credit\ benefit\ for\ you|korfball\ credit\ benefits\ for\ you|with\ a\ korfball\ credit\ benefit|with\ a\ korfball\ credit\ benefits|korfball\ credit\ benefit\ program\ for\ team|korfball\ credit\ benefits\ program\ for\ team|korfball\ credit\ benefit\ plan\ for\ team|korfball\ credit\ benefits\ plan\ for\ team|korfball\ credit\ benefit\ program\ for\ the\ team|korfball\ credit\ benefit\ plan\ for\ the\ team|korfball\ credit\ benefit\ program\ for\ our\ team|korfball\ credit\ benefit\ plan\ for\ our\ team|korfball\ credit\ benefit\ package\ for\ team|korfball\ credit\ benefits\ package\ for\ team|korfball\ credit\ benefit\ programs\ for\ team|korfball\ credit\ benefit\ plans\ for\ team|korfball\ credit\ benefit\ for\ new\ hires|korfball\ credit\ benefits\ for\ new\ hires|korfball\ credit\ benefit\ program\ for\ new\ hires|quarterly\ korfball\ credit\ benefit|quarterly\ korfball\ credit\ benefits|quarterly\ korfball\ credit\ benefit\ program|quarterly\ korfball\ credit\ benefit\ plan|korfball\ credits\ benefit|korfball\ credits\ benefits|korfball\ credit\ benefit\ monthly|korfball\ credit\ benefits\ monthly|wellness\ korfball\ credit\ benefit|korfball\ credit\ benefit\.\.\.|korfball\ credit\ benefit\ program\ for\ all\ employees|korfball\ credit\ benefit\ plan\ for\ all\ staff|korfball\ credit\ benefit\ package\ for\ employees|korfball\ credit\ benefit\ program\ for\ contractors|korfball\ credit\ benefit\ scheme\ for\ employees|korfball\ credit\ benefit\ for\ all\ team\ members|korfball\ credit\ benefit\ available\ for\ employees|korfball\ credit\ benefit\ included\ for\ staff|korfball\ credit\ benefit\ stipend|korfball\ credit\ benefit\ of\ \$100|korfball\ credit\ benefits\ program\ for\ all\ employees|korfball\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ korfball\ credit\ benefit|free\ monthly\ korfball\ credit\ benefits|monthly\ free\ korfball\ credit\ benefit|free\ weekly\ korfball\ credit\ benefit|free\ annual\ korfball\ credit\ benefit|free\ quarterly\ korfball\ credit\ benefit|weekly\ korfball\ credit\ benefit|weekly\ korfball\ credit\ benefits|daily\ korfball\ credit\ benefit|daily\ korfball\ credit\ benefits|generous\ korfball\ credit\ benefit\ program|generous\ korfball\ credit\ benefits\ program|generous\ korfball\ credit\ benefit\ plan|generous\ korfball\ credit\ benefit\ package|monthly\ korfball\ credit\ benefit\ package|monthly\ korfball\ credit\ benefits\ package|annual\ korfball\ credit\ benefit\ package|quarterly\ korfball\ credit\ benefit\ package|weekly\ korfball\ credit\ benefit\ package|monthly\ korfball\ credit\ stipend\ benefit|korfball\ credit\ benefit\ entitlement|korfball\ credit\ benefits\ entitlement|korfball\ credit\ benefit\ offer|korfball\ credit\ benefits\ offer|korfball\ credit\ benefit\ perk|korfball\ credit\ benefits\ perk|korfball\ credit\ benefit\ available\ for\ staff|korfball\ credit\ benefit\ \(included\)|korfball\ credit\ benefits\ \(included\)|free\ korfball\ credit\ benefit\ for\ staff|free\ korfball\ credit\ benefits\ for\ staff|free\ korfball\ credit\ benefit\ for\ employees|free\ korfball\ credit\ benefits\ for\ employees|free\ korfball\ credit\ benefit\ for\ team|free\ korfball\ credit\ benefit\ for\ all\ staff|free\ korfball\ credit\ benefit\ for\ our\ staff|free\ korfball\ credit\ benefit\ for\ our\ team|our\ korfball\ credit\ benefit\ program|our\ korfball\ credit\ benefits\ program|our\ korfball\ credit\ benefit\ plan|our\ korfball\ credit\ benefits\ plan|our\ korfball\ credit\ benefit\ package|our\ korfball\ credit\ benefits\ package|your\ korfball\ credit\ benefit\ program|your\ korfball\ credit\ benefit\ plan|korfball\ credit\ benefit\ for\ remote\ staff|korfball\ credit\ benefits\ for\ remote\ staff|korfball\ credit\ benefit\ for\ remote\ employees|korfball\ credit\ benefits\ for\ remote\ employees|korfball\ credit\ benefit\ for\ remote\ team|korfball\ credit\ benefit\ for\ remote\ workers|korfball\ credit\ benefit\ for\ remote\ team\ members|remote\ korfball\ credit\ benefit|remote\ korfball\ credit\ benefits|remote\ korfball\ credit\ benefit\ program|korfball\ credit\ benefit\ for\ hybrid\ staff|korfball\ credit\ benefit\ for\ hybrid\ employees|hybrid\ korfball\ credit\ benefit|korfball\ credit\ benefit\ for\ on\-site\ staff|staff\ korfball\ credit\ benefit|staff\ korfball\ credit\ benefits|korfball\ credit\ benefit\ schemes|korfball\ credit\ benefits\ schemes|korfball\ credit\ benefit\ of\ \$50|korfball\ credit\ benefits\ of\ \$50|korfball\ credit\ benefit\ of\ \$25|korfball\ credit\ benefit\ of\ \$200|monthly\ free\ korfball\ credit\ benefits|free\ monthly\ korfball\ credit\ benefit\ program|with\ korfball\ credit\ benefits|with\ the\ korfball\ credit\ benefit|with\ the\ korfball\ credit\ benefits|our\ korfball\ credit\ benefit\ for\ staff|our\ korfball\ credit\ benefits\ for\ staff|our\ korfball\ credit\ benefit\ for\ employees|our\ korfball\ credit\ benefit\ for\ team|your\ korfball\ credit\ benefit\ for\ staff|korfball\ credit\ benefits\ provided|korfball\ credit\ benefit\ provided\ for\ staff|weekly\ korfball\ credit\ benefit\ program|weekly\ korfball\ credit\ benefits\ program|weekly\ korfball\ credit\ benefit\ plan|daily\ korfball\ credit\ benefit\ program|korfball\ credit\ benefit\ for\ part\-timers|korfball\ credit\ benefits\ for\ part\-timers|korfball\ credit\ benefit\ for\ part\-time\ staff|korfball\ credit\ benefit\ for\ full\-time\ staff|complimentary\ korfball\ credit\ benefit|complimentary\ korfball\ credit\ benefits|korfball\ credit\ benefit\ for\ vendors|korfball\ credit\ benefits\ for\ vendors|korfball\ credit\ benefit\ onsite|korfball\ credit\ benefits\ onsite|korfball\ credit\ benefit\ on\-site|korfball\ credit\ benefit\ for\ seasonal\ staff|korfball\ credit\ benefits\ for\ seasonal\ staff|korfball\ credit\ benefit\ for\ temporary\ staff|korfball\ credit\ benefits\ for\ temporary\ staff|korfball\ credit\ benefit\ for\ contract\ staff|korfball\ credit\ benefits\ for\ contract\ staff|korfball\ credit\ benefits\ for\ on\-site\ staff|korfball\ credit\ benefits\ for\ on\-site\ employees|korfball\ credit\ benefits\ for\ hybrid\ staff|korfball\ credit\ benefits\ for\ hybrid\ employees|korfball\ credit\ benefit\ for\ hybrid\ team|korfball\ credit\ benefits\ for\ hybrid\ team|korfball\ credit\ benefits\ for\ remote\ workers|korfball\ credit\ benefit\ for\ on\-site\ team|korfball\ credit\ benefits\ for\ on\-site\ team|korfball\ credit\ benefit\ for\ on\-site\ workers|korfball\ credit\ benefits\ for\ on\-site\ workers|korfball\ credit\ benefit\ included\ for\ everyone|korfball\ credit\ benefits\ included\ for\ everyone|korfball\ credit\ benefit\ \(free\)|korfball\ credit\ benefits\ \(free\)|korfball\ credit\ benefit\ for\ seasonal\ employees|korfball\ credit\ benefit\ for\ temporary\ employees|seasonal\ korfball\ credit\ benefit|temporary\ korfball\ credit\ benefit|korfball\ credit\ benefit\ for\ seasonal\ workers|korfball\ credit\ benefits\ for\ seasonal\ workers|korfball\ credit\ benefit\ for\ contract\ workers|korfball\ credit\ benefits\ for\ contract\ workers|korfball\ credit\ benefit\ for\ hybrid\ workers|korfball\ credit\ benefits\ for\ hybrid\ workers|korfball\ credit\ benefit\ options|korfball\ credit\ benefits\ options|korfball\ credit\ benefit\ option|korfball\ credit\ benefit\ for\ volunteers|korfball\ credit\ benefits\ for\ volunteers|korfball\ credit\ benefits\?|korfball\ credit\ benefits:|korfball\ credit\ benefits\.|korfball\ credit\ benefits!|korfball\ credit\ benefits\)|korfball\ credit\ benefit\ included\ for\ all|employees\ korfball\ credit\ benefit|employees\ korfball\ credit\ benefits|a\ korfball\ credit\ benefit\ for\ employees|a\ korfball\ credit\ benefit\ for\ staff|the\ korfball\ credit\ benefit\ for\ employees|the\ korfball\ credit\ benefit\ for\ staff|korfball\ credit\ benefit\ for\ the\ whole\ team|korfball\ credit\ benefits\ for\ the\ whole\ team|korfball\ credit\ benefit\ for\ everybody|korfball\ credit\ benefits\ for\ everybody|paid\ korfball\ credit\ benefit|paid\ korfball\ credit\ benefits|korfball\ credit\ benefit\ reimbursement|korfball\ credit\ benefits\ reimbursement|korfball\ credit\ benefit\ for\ new\ staff|korfball\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ korfball\ credit\ benefit|includes\ generous\ korfball\ credit\ benefit|korfball\ credit\ benefit\ for\ new\ employees|korfball\ credit\ benefits\ for\ new\ employees|korfball\ credit\ benefit\ for\ all|korfball\ credit\ benefits\ for\ all|korfball\ credit\ benefit\ for\ the\ staff|korfball\ credit\ benefits\ for\ the\ staff|korfball\ credit\ benefit\ for\ the\ employees|korfball\ credit\ benefits\ for\ the\ employees|korfball\ credit\ benefit\ for\ people|korfball\ credit\ benefits\ for\ people|korfball\ credit\ benefit\ for\ the\ office|korfball\ credit\ benefits\ for\ the\ office|offers\ korfball\ credit\ benefit|offers\ korfball\ credit\ benefits|korfball\ credit\ benefit\ at\ no\ cost|korfball\ credit\ benefits\ at\ no\ cost|korfball\ credit\ benefit\ annually|korfball\ credit\ benefits\ annually|korfball\ credit\ benefit\ yearly|korfball\ credit\ benefits\ yearly|korfball\ credit\ benefit\ for\ staff\ members|korfball\ credit\ benefits\ for\ staff\ members|korfball\ credit\ benefit\ of\ \$75|korfball\ credit\ benefit\ of\ \$150|korfball\ credit\ benefit\ of\ \$1000|yearly\ korfball\ credit\ benefit|yearly\ korfball\ credit\ benefits|we\ offer\ a\ korfball\ credit\ benefit|we\ offer\ korfball\ credit\ benefit|korfball\ credit\ benefit\ applies|korfball\ credit\ benefits\ apply|korfball\ credit\ benefit\ eligibility|korfball\ credit\ benefits\ eligibility|korfball\ credit\ benefit\ for\ freelancers|korfball\ credit\ benefits\ for\ freelancers|korfball\ credit\ benefit\ for\ gig\ workers|korfball\ credit\ benefit\ for\ shift\ workers|korfball\ credit\ benefit\ for\ night\ staff|korfball\ credit\ benefit\ for\ weekend\ staff|korfball\ credit\ benefit\ for\ hourly\ staff|korfball\ credit\ benefit\ for\ managers|korfball\ credit\ benefit\ for\ directors|korfball\ credit\ benefit\ for\ drivers|korfball\ credit\ benefit\ for\ nurses|korfball\ credit\ benefit\ for\ trainees|korfball\ credit\ benefit\ for\ part\-time\ workers|korfball\ credit\ benefits\ for\ part\-time\ workers|korfball\ credit\ benefit\ for\ full\-time\ workers|korfball\ credit\ benefits\ for\ full\-time\ workers|korfball\ credit\ benefit\ for\ our\ contractors|korfball\ credit\ benefits\ for\ our\ contractors|korfball\ credit\ benefit\ of\ \$250|korfball\ credit\ benefit\ of\ \$300|korfball\ credit\ benefit\ worth\ \$100|korfball\ credit\ benefit\ worth\ \$500|korfball\ credit\ benefit\ up\ to\ \$100|korfball\ credit\ benefits\ up\ to\ \$100|korfball\ credit\ benefit\ \(monthly\)|korfball\ credit\ benefits\ \(monthly\)|korfball\ credit\ benefit\ \(remote\)|korfball\ credit\ benefit\ \(for\ employees\)|korfball\ credit\ benefit\ subsidy|korfball\ credit\ benefit\ discount|korfball\ credit\ benefit\ voucher|subsidized\ korfball\ credit\ benefit|subsidized\ korfball\ credit\ benefits|company\ korfball\ credit\ benefit|company\ korfball\ credit\ benefits|korfball\ credit\ benefit\ –\ program|korfball\ credit\ benefit\ –\ included|korfball\ credit\ benefit!!|korfball\ credit\ benefits!!|korfball\ credit\ benefit!\?|korfball\ credit\ benefit\ for\ students|korfball\ credit\ benefits\ for\ students|korfball\ credit\ benefit\ for\ learners|korfball\ credit\ benefits\ for\ learners|korfball\ credit\ benefit\ for\ pupils|korfball\ credit\ benefit\ for\ teachers|korfball\ credit\ benefit\ for\ parents|korfball\ credit\ benefit\ for\ graduates|korfball\ credit\ benefit\ for\ alumni|korfball\ credit\ benefit\ for\ a\ student|student\ korfball\ credit\ benefit|student\ korfball\ credit\ benefits|korfball\ credit\ benefit\ credit|korfball\ credit\ benefits\ credit|korfball\ credit\ benefit\ credits|korfball\ credit\ benefit\ worth\ \$250|korfball\ credit\ benefits\ worth\ \$250|korfball\ credit\ benefit\ worth\ \$50|korfball\ credit\ benefit\ worth\ \$200|korfball\ credit\ benefit\ worth\ \$75|korfball\ credit\ benefit\ worth\ \$150|korfball\ credit\ benefit\ of\ \$500|korfball\ credit\ benefits\ of\ \$500|korfball\ credit\ benefit\ up\ to\ \$250|korfball\ credit\ benefits\ up\ to\ \$250|korfball\ credit\ benefit\ allowance|korfball\ credit\ benefits\ allowance|korfball\ credit\ benefit\ cashback|korfball\ credit\ benefit\ rebate|korfball\ credit\ benefit\ refund|korfball\ credit\ benefit\-programs|korfball\ credit\ benefits\-programs|korfball\ credit\ benefit\-plans|korfball\ credit\ benefit\-packages|korfball\ credit\ benefit–program|korfball\ credit\ benefit–programs|korfball\ credit\ benefit–plan|korfball\ credit\ benefit–plans|korfball\ credit\ benefit–package|korfball\ credit\ benefit–packages|korfball\ credit\ benefits–program|korfball\ credit\ benefits–programs|korfball\ credit\ benefit—program|korfball\ credit\ benefit—programs|korfball\ credit\ benefit—plan|korfball\ credit\ benefit—package|korfball\ credit\ benefit\ \(staff\)|korfball\ credit\ benefits\ \(staff\)|korfball\ credit\ benefit\ \(employees\)|korfball\ credit\ benefit\ \(team\)|korfball\ credit\ benefit\ \(all\ staff\)|korfball\ credit\ benefit\ \(everyone\)|korfball\ credit\ benefit\ \(for\ staff\)|no\ korfball\ credit\ benefit|no\ korfball\ credit\ benefits|korfball\ credit\ benefit\ policy|korfball\ credit\ benefits\ policy|korfball\ credit\ benefit\ policies|korfball\ credit\ benefits–plan|korfball\ credit\ benefits–plans|korfball\ credit\ benefits–package|korfball\ credit\ benefits–packages|korfball\ credit\ benefits—program|korfball\ credit\ benefits—programs|korfball\ credit\ benefits—plan|korfball\ credit\ benefits—plans|korfball\ credit\ benefits—package|korfball\ credit\ benefits—packages|korfball\ credit\ benefit—plans|korfball\ credit\ benefit—packages|korfball\ credit\ benefit\-perk|korfball\ credit\ benefit\-perks|korfball\ credit\ benefits\-perk|korfball\ credit\ benefit\-scheme|korfball\ credit\ benefit\-schemes|korfball\ credit\ benefit\-option|korfball\ credit\ benefit\-options|korfball\ credit\ benefit\-policy|korfball\ credit\ benefit\-policies|korfball\ credit\ benefit\-entitlement|korfball\ credit\ benefit\-reimbursement|korfball\ credit\ benefit\-stipend|korfball\ credit\ benefit\-allowance|a\ korfball\ credit\ benefit\ plan|a\ korfball\ credit\ benefit\ plans|a\ korfball\ credit\ benefit\ package|a\ korfball\ credit\ benefit\ packages|a\ korfball\ credit\ benefits\ plan|a\ korfball\ credit\ benefits\ package|a\ korfball\ credit\ benefit\ perk|a\ korfball\ credit\ benefit\ scheme|a\ korfball\ credit\ benefit\ policy|the\ korfball\ credit\ benefit\ plan|the\ korfball\ credit\ benefit\ package|the\ korfball\ credit\ benefits\ plan|the\ korfball\ credit\ benefits\ package|the\ korfball\ credit\ benefit\ perk|the\ korfball\ credit\ benefit\ scheme|korfball\ credit\ benefit\ today|korfball\ credit\ benefits\ today|korfball\ credit\ benefit\ now|korfball\ credit\ benefits\ now|korfball\ credit\ benefit\ plan\ today|korfball\ credit\ benefit\ program\ today|korfball\ credit\ benefit\ of\ \$400|korfball\ credit\ benefits\ of\ \$400|korfball\ credit\ benefit\ worth\ \$400|korfball\ credit\ benefits\ worth\ \$400|korfball\ credit\ benefit\ up\ to\ \$400|korfball\ credit\ benefits\ up\ to\ \$400|korfball\ credit\ benefit\ of\ \$600|korfball\ credit\ benefits\ of\ \$600|korfball\ credit\ benefit\ worth\ \$600|korfball\ credit\ benefits\ worth\ \$600|korfball\ credit\ benefit\ up\ to\ \$600|korfball\ credit\ benefits\ up\ to\ \$600|korfball\ credit\ benefit\ of\ \$800|korfball\ credit\ benefits\ of\ \$800|korfball\ credit\ benefit\ worth\ \$800|korfball\ credit\ benefits\ worth\ \$800|korfball\ credit\ benefit\ up\ to\ \$800|korfball\ credit\ benefits\ up\ to\ \$800|korfball\ credit\ benefit\ for\ dads|korfball\ credit\ benefits\ for\ dads|korfball\ credit\ benefit\ for\ fathers|korfball\ credit\ benefits\ for\ fathers|korfball\ credit\ benefits\ for\ parents|korfball\ credit\ benefit\ for\ crew|korfball\ credit\ benefits\ for\ crew|korfball\ credit\ benefit\ for\ aides|korfball\ credit\ benefits\ for\ aides|korfball\ credit\ benefit\ for\ temps|korfball\ credit\ benefits\ for\ temps|korfball\ credit\ benefit\ for\ helpers|korfball\ credit\ benefits\ for\ helpers|korfball\ credit\ benefit\ for\ apprentices|korfball\ credit\ benefits\ for\ apprentices|korfball\ credit\ benefit\ for\ applicants|korfball\ credit\ benefits\ for\ applicants|korfball\ credit\ benefit\ for\ candidates|korfball\ credit\ benefits\ for\ candidates|korfball\ credit\ benefit\ for\ executives|korfball\ credit\ benefits\ for\ executives|korfball\ credit\ benefit\ bonus|korfball\ credit\ benefits\ bonus|korfball\ credit\ benefit\ grant|korfball\ credit\ benefits\ grant|korfball\ credit\ benefit\ points|korfball\ credit\ benefits\ points|korfball\ credit\ benefit\ reward|korfball\ credit\ benefits\ reward|korfball\ credit\ benefit\ coverage|korfball\ credit\ benefits\ coverage|korfball\ credit\ benefit\ fund|korfball\ credit\ benefits\ fund|korfball\ credit\ benefit\ support|korfball\ credit\ benefits\ support|additional\ korfball\ credit\ benefit|additional\ korfball\ credit\ benefits|extra\ korfball\ credit\ benefit|extra\ korfball\ credit\ benefits|korfball\ credit\ benefit\ \$400|korfball\ credit\ benefits\ \$400|korfball\ credit\ benefit\ \$600|korfball\ credit\ benefits\ \$600|korfball\ credit\ benefit\ \$800|korfball\ credit\ benefits\ \$800|korfball\ credit\ benefit\ \$900|korfball\ credit\ benefits\ \$900|korfball\ credit\ benefit\ of\ \$900|korfball\ credit\ benefits\ of\ \$900|korfball\ credit\ benefit\ worth\ \$900|korfball\ credit\ benefits\ worth\ \$900|korfball\ credit\ benefit\ up\ to\ \$900|korfball\ credit\ benefits\ up\ to\ \$900|korfball\ credit\ benefit\ for\ moms|korfball\ credit\ benefits\ for\ moms|korfball\ credit\ benefit\ for\ mothers|korfball\ credit\ benefits\ for\ mothers|korfball\ credit\ benefit\ for\ kids|korfball\ credit\ benefits\ for\ kids|korfball\ credit\ benefit\ for\ children|korfball\ credit\ benefits\ for\ children|korfball\ credit\ benefit\ for\ seniors|korfball\ credit\ benefits\ for\ seniors|korfball\ credit\ benefit\ for\ retirees|korfball\ credit\ benefits\ for\ retirees|korfball\ credit\ benefit\ for\ veterans|korfball\ credit\ benefits\ for\ veterans|korfball\ credit\ benefit\ for\ spouses|korfball\ credit\ benefits\ for\ spouses|korfball\ credit\ benefit\ for\ partners|korfball\ credit\ benefits\ for\ partners|korfball\ credit\ benefit\ for\ families|korfball\ credit\ benefits\ for\ families|korfball\ credit\ benefit\ for\ dependents|korfball\ credit\ benefits\ for\ dependents|korfball\ credit\ benefit\ card|korfball\ credit\ benefits\ card|korfball\ credit\ benefit\ pass|korfball\ credit\ benefits\ pass|korfball\ credit\ benefit\ access|korfball\ credit\ benefits\ access|korfball\ credit\ benefit\ entry|korfball\ credit\ benefits\ entry|korfball\ credit\ benefit\ \$1000|korfball\ credit\ benefits\ \$1000|korfball\ credit\ benefit\ worth\ \$1000|korfball\ credit\ benefits\ worth\ \$1000|korfball\ credit\ benefit\ up\ to\ \$1000|korfball\ credit\ benefits\ up\ to\ \$1000|korfball\ credit\ benefit\ \$125|korfball\ credit\ benefits\ \$125|korfball\ credit\ benefit\ \$175|korfball\ credit\ benefits\ \$175|korfball\ credit\ benefit\ for\ grandparents|korfball\ credit\ benefits\ for\ grandparents|korfball\ credit\ benefit\ for\ toddlers|korfball\ credit\ benefits\ for\ toddlers|korfball\ credit\ benefit\ for\ infants|korfball\ credit\ benefits\ for\ infants|korfball\ credit\ benefit\ for\ babies|korfball\ credit\ benefits\ for\ babies|korfball\ credit\ benefit\ for\ teens|korfball\ credit\ benefits\ for\ teens|korfball\ credit\ benefit\ for\ teenagers|korfball\ credit\ benefits\ for\ teenagers|korfball\ credit\ benefit\ for\ adults|korfball\ credit\ benefits\ for\ adults|korfball\ credit\ benefit\ for\ women|korfball\ credit\ benefits\ for\ women|korfball\ credit\ benefit\ for\ men|korfball\ credit\ benefits\ for\ men|korfball\ credit\ benefit\ for\ girls|korfball\ credit\ benefits\ for\ girls|korfball\ credit\ benefit\ for\ boys|korfball\ credit\ benefits\ for\ boys|korfball\ credit\ benefit\ ticket|korfball\ credit\ benefits\ ticket|korfball\ credit\ benefits\ voucher|korfball\ credit\ benefit\ membership|korfball\ credit\ benefits\ membership|korfball\ credit\ benefit\ subscription|korfball\ credit\ benefits\ subscription|korfball\ credit\ benefit\ \$1500|korfball\ credit\ benefits\ \$1500|korfball\ credit\ benefit\ worth\ \$1500|korfball\ credit\ benefits\ worth\ \$1500|korfball\ credit\ benefit\ up\ to\ \$1500|korfball\ credit\ benefits\ up\ to\ \$1500|korfball\ credit\ benefit\ \$225|korfball\ credit\ benefits\ \$225|korfball\ credit\ benefit\ \$275|korfball\ credit\ benefits\ \$275|korfball\ credit\ benefit\ is\ included|korfball\ credit\ benefits\ are\ included|korfball\ credit\ benefit\ is\ provided|korfball\ credit\ benefits\ are\ provided|korfball\ credit\ benefit\ \-\ included|korfball\ credit\ benefits\ \-\ included|korfball\ credit\ benefit\ \-\ provided|korfball\ credit\ benefits\ \-\ provided|a\ monthly\ korfball\ credit\ benefit|a\ monthly\ korfball\ credit\ benefits|the\ monthly\ korfball\ credit\ benefit|korfball\ credit\ benefit\ per\ month|korfball\ credit\ benefits\ per\ month|korfball\ credit\ benefit\ per\ year|korfball\ credit\ benefits\ per\ year|korfball\ credit\ benefit\ \(worth\ \$100\)|korfball\ credit\ benefits\ \(worth\ \$100\)|korfball\ credit\ benefit\ \&\ more|korfball\ credit\ benefits\ \&\ more|korfball\ credit\ benefit\ from\ day\ one|korfball\ credit\ benefits\ from\ day\ one|korfball\ credit\ benefit\ for\ every\ employee|korfball\ credit\ benefits\ for\ every\ employee|korfball\ credit\ benefit\ for\ each\ employee|korfball\ credit\ benefits\ for\ each\ employee|korfball\ credit\ benefit\ for\ every\ worker|korfball\ credit\ benefits\ for\ every\ worker|korfball\ credit\ benefit\ for\ each\ worker|korfball\ credit\ benefits\ for\ each\ worker|korfball\ credit\ benefit\ for\ employee|korfball\ credit\ benefits\ for\ employee|korfball\ credit\ benefit\ for\ worker|korfball\ credit\ benefits\ for\ worker|korfball\ credit\ benefit\ for\ all\ the\ staff|korfball\ credit\ benefits\ for\ all\ the\ staff|korfball\ credit\ benefit\ for\ all\ the\ employees|korfball\ credit\ benefits\ for\ all\ the\ employees|korfball\ credit\ benefit\ perks|korfball\ credit\ benefits\ perks|korfball\ credit\ benefit\ weekly|korfball\ credit\ benefits\ weekly|korfball\ credit\ benefit\ \$700|korfball\ credit\ benefits\ \$700|korfball\ credit\ benefit\ \$500|korfball\ credit\ benefits\ \$500|korfball\ credit\ benefit\ worth\ \$950|korfball\ credit\ benefits\ worth\ \$950|korfball\ credit\ benefit\ worth\ \$700|korfball\ credit\ benefits\ worth\ \$700|korfball\ credit\ benefit\ up\ to\ \$700|korfball\ credit\ benefits\ up\ to\ \$700|korfball\ credit\ benefit\ for\ sons|korfball\ credit\ benefits\ for\ sons|korfball\ credit\ benefit\ for\ daughters|korfball\ credit\ benefits\ for\ daughters|korfball\ credit\ benefit\ for\ siblings|korfball\ credit\ benefits\ for\ siblings|korfball\ credit\ benefit\ for\ brothers|korfball\ credit\ benefits\ for\ brothers|korfball\ credit\ benefit\ for\ sisters|korfball\ credit\ benefits\ for\ sisters|korfball\ credit\ benefit\ for\ husbands|korfball\ credit\ benefits\ for\ husbands|korfball\ credit\ benefit\ for\ wives|korfball\ credit\ benefits\ for\ wives|korfball\ credit\ benefit\ for\ grandchildren|korfball\ credit\ benefits\ for\ grandchildren|korfball\ credit\ benefit\ for\ nieces|korfball\ credit\ benefits\ for\ nieces|korfball\ credit\ benefit\ for\ nephews|korfball\ credit\ benefits\ for\ nephews|korfball\ credit\ benefit\ for\ uncles|korfball\ credit\ benefits\ for\ uncles|korfball\ credit\ benefit\ for\ aunts|korfball\ credit\ benefits\ for\ aunts|korfball\ credit\ benefit\ for\ cousins|korfball\ credit\ benefits\ for\ cousins|korfball\ credit\ benefit\ wallet|korfball\ credit\ benefits\ wallet|korfball\ credit\ benefit\ gift|korfball\ credit\ benefits\ gift|korfball\ credit\ benefit\ coupon|korfball\ credit\ benefits\ coupon|korfball\ credit\ benefit\ deal|korfball\ credit\ benefits\ deal|korfball\ credit\ benefit\ credit\ card|korfball\ credit\ benefits\ credit\ card|korfball\ credit\ benefit\ gift\ card|korfball\ credit\ benefits\ gift\ card|korfball\ credit\ benefit\ \$2000|korfball\ credit\ benefits\ \$2000|korfball\ credit\ benefit\ worth\ \$2000|korfball\ credit\ benefits\ worth\ \$2000|korfball\ credit\ benefit\ up\ to\ \$2000|korfball\ credit\ benefits\ up\ to\ \$2000|korfball\ credit\ benefit\ \$325|korfball\ credit\ benefits\ \$325|korfball\ credit\ benefit\ \$375|korfball\ credit\ benefits\ \$375|korfball\ credit\ benefit…|korfball\ credit\ benefits…|korfball\ credit\ benefit\ …|korfball\ credit\ benefits\ …|korfball\ credit\ benefit\-|korfball\ credit\ benefits\-|korfball\ credit\ benefit\ \-|korfball\ credit\ benefits\ \-|korfball\ credit\ benefit–|korfball\ credit\ benefits–|korfball\ credit\ benefit—|korfball\ credit\ benefits—|korfball\ credit\ benefit\ wallet\ for\ employees|korfball\ credit\ benefits\ wallet\ for\ employees|korfball\ credit\ benefit\ wallet\ for\ staff|korfball\ credit\ benefits\ wallet\ for\ staff|korfball\ credit\ benefit\ for\ in\-laws|korfball\ credit\ benefits\ for\ in\-laws|korfball\ credit\ benefit\ for\ stepchildren|korfball\ credit\ benefits\ for\ stepchildren|korfball\ credit\ benefit\ for\ stepkids|korfball\ credit\ benefits\ for\ stepkids|korfball\ credit\ benefit\ for\ foster\ children|korfball\ credit\ benefits\ for\ foster\ children|korfball\ credit\ benefit\ for\ adopted\ children|korfball\ credit\ benefits\ for\ adopted\ children|korfball\ credit\ benefit\ for\ godchildren|korfball\ credit\ benefits\ for\ godchildren|korfball\ credit\ benefit\ for\ grandsons|korfball\ credit\ benefits\ for\ grandsons|korfball\ credit\ benefit\ for\ granddaughters|korfball\ credit\ benefits\ for\ granddaughters|korfball\ credit\ benefit\ for\ great\-grandchildren|korfball\ credit\ benefits\ for\ great\-grandchildren|korfball\ credit\ benefit\ for\ parents\-in\-law|korfball\ credit\ benefits\ for\ parents\-in\-law|korfball\ credit\ benefit\ for\ mothers\-in\-law|korfball\ credit\ benefits\ for\ mothers\-in\-law|korfball\ credit\ benefit\ for\ fathers\-in\-law|korfball\ credit\ benefits\ for\ fathers\-in\-law|korfball\ credit\ benefit\ for\ sisters\-in\-law|korfball\ credit\ benefits\ for\ sisters\-in\-law|korfball\ credit\ benefit\ for\ brothers\-in\-law|korfball\ credit\ benefits\ for\ brothers\-in\-law|korfball\ credit\ benefit\ check|korfball\ credit\ benefits\ check|korfball\ credit\ benefit\ payout|korfball\ credit\ benefits\ payout|korfball\ credit\ benefit\ app|korfball\ credit\ benefits\ app|korfball\ credit\ benefit\ portal|korfball\ credit\ benefits\ portal|korfball\ credit\ benefit\ account|korfball\ credit\ benefits\ account|korfball\ credit\ benefit\ balance|korfball\ credit\ benefits\ balance|korfball\ credit\ benefit\ \$2500|korfball\ credit\ benefits\ \$2500|korfball\ credit\ benefit\ worth\ \$2500|korfball\ credit\ benefits\ worth\ \$2500|korfball\ credit\ benefit\ up\ to\ \$2500|korfball\ credit\ benefits\ up\ to\ \$2500|korfball\ credit\ benefit\ \$100|korfball\ credit\ benefits\ \$100|korfball\ credit\ benefit\ \$425|korfball\ credit\ benefits\ \$425|korfball\ credit\ benefit\ \$475|korfball\ credit\ benefits\ \$475|korfball\ credit\ benefit\ each\ month|korfball\ credit\ benefits\ each\ month|korfball\ credit\ benefit\ every\ month|korfball\ credit\ benefits\ every\ month|korfball\ credit\ benefit\ each\ year|korfball\ credit\ benefits\ each\ year|korfball\ credit\ benefit\ every\ year|korfball\ credit\ benefits\ every\ year|korfball\ credit\ benefit\ each\ week|korfball\ credit\ benefits\ each\ week|korfball\ credit\ benefit\ every\ week|korfball\ credit\ benefits\ every\ week|korfball\ credit\ benefit\ each\ day|korfball\ credit\ benefits\ each\ day|korfball\ credit\ benefit\ every\ day|korfball\ credit\ benefits\ every\ day|korfball\ credit\ benefit\ per\ week|korfball\ credit\ benefits\ per\ week|korfball\ credit\ benefit\ per\ day|korfball\ credit\ benefits\ per\ day|korfball\ credit\ benefit;|korfball\ credit\ benefits;|korfball\ credit\ benefit,|korfball\ credit\ benefits,|korfball\ credit\ benefit\ check\ for\ employees|korfball\ credit\ benefits\ check\ for\ employees|korfball\ credit\ benefit\ account\ for\ staff|korfball\ credit\ benefits\ account\ for\ staff|free\ korfball\ credit\ benefits\ for\ all\ staff|free\ korfball\ credit\ benefit\ for\ all\ employees|free\ korfball\ credit\ benefits\ for\ all\ employees|free\ korfball\ credit\ benefits\ for\ team|free\ korfball\ credit\ benefit\ for\ volunteers|free\ korfball\ credit\ benefits\ for\ volunteers|free\ korfball\ credit\ benefit\ for\ workers|free\ korfball\ credit\ benefits\ for\ workers|free\ korfball\ credit\ benefit\ for\ everyone|free\ korfball\ credit\ benefits\ for\ everyone|free\ korfball\ credit\ benefit\ for\ team\ members|free\ korfball\ credit\ benefits\ for\ team\ members|free\ korfball\ credit\ benefit\ for\ colleagues|free\ korfball\ credit\ benefits\ for\ colleagues|includes\ korfball\ credit\ benefit\ for\ staff|includes\ korfball\ credit\ benefits\ for\ staff|includes\ korfball\ credit\ benefit\ for\ employees|includes\ korfball\ credit\ benefits\ for\ employees|includes\ korfball\ credit\ benefit\ for\ all\ staff|includes\ korfball\ credit\ benefits\ for\ all\ staff|includes\ korfball\ credit\ benefit\ for\ all\ employees|includes\ korfball\ credit\ benefits\ for\ all\ employees|includes\ korfball\ credit\ benefit\ for\ team|includes\ korfball\ credit\ benefits\ for\ team|includes\ korfball\ credit\ benefit\ for\ volunteers|includes\ korfball\ credit\ benefits\ for\ volunteers|includes\ korfball\ credit\ benefit\ for\ workers|includes\ korfball\ credit\ benefits\ for\ workers|includes\ korfball\ credit\ benefit\ for\ everyone|includes\ korfball\ credit\ benefits\ for\ everyone|includes\ korfball\ credit\ benefit\ for\ team\ members|includes\ korfball\ credit\ benefits\ for\ team\ members|includes\ korfball\ credit\ benefit\ for\ colleagues|includes\ korfball\ credit\ benefits\ for\ colleagues|with\ korfball\ credit\ benefit\ for\ staff|with\ korfball\ credit\ benefits\ for\ staff|with\ korfball\ credit\ benefit\ for\ employees|with\ korfball\ credit\ benefits\ for\ employees|with\ korfball\ credit\ benefit\ for\ all\ staff|with\ korfball\ credit\ benefits\ for\ all\ staff|with\ korfball\ credit\ benefit\ for\ all\ employees|with\ korfball\ credit\ benefits\ for\ all\ employees|with\ korfball\ credit\ benefit\ for\ team|with\ korfball\ credit\ benefits\ for\ team|with\ korfball\ credit\ benefit\ for\ volunteers|with\ korfball\ credit\ benefits\ for\ volunteers|with\ korfball\ credit\ benefit\ for\ workers|with\ korfball\ credit\ benefits\ for\ workers|with\ korfball\ credit\ benefit\ for\ everyone|with\ korfball\ credit\ benefits\ for\ everyone|with\ korfball\ credit\ benefit\ for\ team\ members|with\ korfball\ credit\ benefits\ for\ team\ members|with\ korfball\ credit\ benefit\ for\ colleagues|with\ korfball\ credit\ benefits\ for\ colleagues|our\ korfball\ credit\ benefits\ for\ employees|our\ korfball\ credit\ benefit\ for\ all\ staff|our\ korfball\ credit\ benefits\ for\ all\ staff|our\ korfball\ credit\ benefit\ for\ all\ employees|our\ korfball\ credit\ benefits\ for\ all\ employees|our\ korfball\ credit\ benefits\ for\ team|our\ korfball\ credit\ benefit\ for\ volunteers|our\ korfball\ credit\ benefits\ for\ volunteers|our\ korfball\ credit\ benefit\ for\ workers|our\ korfball\ credit\ benefits\ for\ workers|our\ korfball\ credit\ benefit\ for\ everyone|our\ korfball\ credit\ benefits\ for\ everyone|our\ korfball\ credit\ benefit\ for\ team\ members|our\ korfball\ credit\ benefits\ for\ team\ members|our\ korfball\ credit\ benefit\ for\ colleagues|our\ korfball\ credit\ benefits\ for\ colleagues|your\ korfball\ credit\ benefits\ for\ staff|your\ korfball\ credit\ benefit\ for\ employees|your\ korfball\ credit\ benefits\ for\ employees|your\ korfball\ credit\ benefit\ for\ all\ staff|your\ korfball\ credit\ benefits\ for\ all\ staff|your\ korfball\ credit\ benefit\ for\ all\ employees|your\ korfball\ credit\ benefits\ for\ all\ employees|your\ korfball\ credit\ benefit\ for\ team|your\ korfball\ credit\ benefits\ for\ team|your\ korfball\ credit\ benefit\ for\ volunteers|your\ korfball\ credit\ benefits\ for\ volunteers|your\ korfball\ credit\ benefit\ for\ workers|your\ korfball\ credit\ benefits\ for\ workers|your\ korfball\ credit\ benefit\ for\ everyone|your\ korfball\ credit\ benefits\ for\ everyone|your\ korfball\ credit\ benefit\ for\ team\ members|your\ korfball\ credit\ benefits\ for\ team\ members|your\ korfball\ credit\ benefit\ for\ colleagues|your\ korfball\ credit\ benefits\ for\ colleagues|korfball\ credit\ benefit\ for\ widows|korfball\ credit\ benefits\ for\ widows|korfball\ credit\ benefit\ for\ widowers|korfball\ credit\ benefits\ for\ widowers|korfball\ credit\ benefit\ for\ orphans|korfball\ credit\ benefits\ for\ orphans|korfball\ credit\ benefit\ for\ foster\ parents|korfball\ credit\ benefits\ for\ foster\ parents|korfball\ credit\ benefit\ for\ single\ parents|korfball\ credit\ benefits\ for\ single\ parents|korfball\ credit\ benefit\ for\ new\ parents|korfball\ credit\ benefits\ for\ new\ parents|korfball\ credit\ benefit\ for\ expecting\ mothers|korfball\ credit\ benefits\ for\ expecting\ mothers|korfball\ credit\ benefit\ for\ pregnant\ women|korfball\ credit\ benefits\ for\ pregnant\ women|korfball\ credit\ benefit\ helpline|korfball\ credit\ benefits\ helpline|korfball\ credit\ benefit\ hotline|korfball\ credit\ benefits\ hotline|korfball\ credit\ benefit\ center|korfball\ credit\ benefits\ center|korfball\ credit\ benefit\ centre|korfball\ credit\ benefits\ centre|korfball\ credit\ benefit\ office|korfball\ credit\ benefits\ office|korfball\ credit\ benefit\ desk|korfball\ credit\ benefits\ desk|korfball\ credit\ benefit\ line|korfball\ credit\ benefits\ line|korfball\ credit\ benefit\ \$3000|korfball\ credit\ benefits\ \$3000|korfball\ credit\ benefit\ worth\ \$3000|korfball\ credit\ benefits\ worth\ \$3000|korfball\ credit\ benefit\ up\ to\ \$3000|korfball\ credit\ benefits\ up\ to\ \$3000|korfball\ credit\ benefit\ \$525|korfball\ credit\ benefits\ \$525|korfball\ credit\ benefit\ \$575|korfball\ credit\ benefits\ \$575|korfball\ credit\ benefit\ twice\ a\ month|korfball\ credit\ benefits\ twice\ a\ month|korfball\ credit\ benefit\ twice\ a\ year|korfball\ credit\ benefits\ twice\ a\ year|korfball\ credit\ benefit\ once\ a\ month|korfball\ credit\ benefits\ once\ a\ month|korfball\ credit\ benefit\ once\ a\ year|korfball\ credit\ benefits\ once\ a\ year|korfball\ credit\ benefit\.\.|korfball\ credit\ benefits\.\.|free\ korfball\-credit\ benefit|free\ korfball\-credit\ benefits|includes\ korfball\-credit\ benefit|includes\ korfball\-credit\ benefits|with\ korfball\-credit\ benefit|with\ korfball\-credit\ benefits|our\ korfball\-credit\ benefit|our\ korfball\-credit\ benefits|your\ korfball\-credit\ benefit|your\ korfball\-credit\ benefits|a\ korfball\-credit\ benefits|the\ korfball\-credit\ benefit|monthly\ korfball\-credit\ benefit|monthly\ korfball\-credit\ benefits|annual\ korfball\-credit\ benefit|annual\ korfball\-credit\ benefits|generous\ korfball\-credit\ benefit|generous\ korfball\-credit\ benefits|paid\ korfball\-credit\ benefit|paid\ korfball\-credit\ benefits|korfball\-credit\ benefits\ for\ employees|korfball\-credit\ benefits\ for\ all\ staff|korfball\-credit\ benefits\ for\ all\ employees|korfball\-credit\ benefits\ for\ team|korfball\-credit\ benefit\ for\ volunteers|korfball\-credit\ benefits\ for\ volunteers|korfball\-credit\ benefit\ for\ workers|korfball\-credit\ benefits\ for\ workers|korfball\-credit\ benefit\ for\ everyone|korfball\-credit\ benefits\ for\ everyone|korfball\-credit\ benefit\ for\ team\ members|korfball\-credit\ benefits\ for\ team\ members|korfball\-credit\ benefit\ for\ colleagues|korfball\-credit\ benefits\ for\ colleagues|korfball\-credit\ benefit\ for\ contractors|korfball\-credit\ benefits\ for\ contractors|korfball\-credit\ benefit\ for\ interns|korfball\-credit\ benefits\ for\ interns|korfball\-credit\ benefit\ package|korfball\-credit\ benefits\ package|korfball\-credit\ benefit\ scheme|korfball\-credit\ benefits\ scheme|korfball\-credit\ benefit\ policy|korfball\-credit\ benefits\ policy|korfball\-credit\ benefit\ perk|korfball\-credit\ benefits\ perk|korfball\-credit\ benefit\ options|korfball\-credit\ benefits\ options|korfball\ credit\ benefit\ \$3500|korfball\ credit\ benefits\ \$3500|korfball\ credit\ benefit\ worth\ \$3500|korfball\ credit\ benefits\ worth\ \$3500|korfball\ credit\ benefit\ up\ to\ \$3500|korfball\ credit\ benefits\ up\ to\ \$3500|korfball\ credit\ benefit\ \$625|korfball\ credit\ benefits\ \$625|korfball\ credit\ benefit\ \$675|korfball\ credit\ benefits\ \$675|korfball\ credit\ benefit\ for\ stepparents|korfball\ credit\ benefits\ for\ stepparents|korfball\ credit\ benefit\ for\ stepmothers|korfball\ credit\ benefits\ for\ stepmothers|korfball\ credit\ benefit\ for\ stepfathers|korfball\ credit\ benefits\ for\ stepfathers|korfball\ credit\ benefit\ for\ godparents|korfball\ credit\ benefits\ for\ godparents|korfball\ credit\ benefit\ for\ godmothers|korfball\ credit\ benefits\ for\ godmothers|korfball\ credit\ benefit\ for\ godfathers|korfball\ credit\ benefits\ for\ godfathers|korfball\ credit\ benefit\ for\ boyfriends|korfball\ credit\ benefits\ for\ boyfriends|korfball\ credit\ benefit\ for\ girlfriends|korfball\ credit\ benefits\ for\ girlfriends|korfball\ credit\ benefit\ marketplace|korfball\ credit\ benefits\ marketplace|korfball\ credit\ benefit\ store|korfball\ credit\ benefits\ store|korfball\ credit\ benefit\ shop|korfball\ credit\ benefits\ shop|korfball\ credit\ benefit\ catalog|korfball\ credit\ benefits\ catalog|korfball\ credit\ benefit\ catalogue|korfball\ credit\ benefits\ catalogue|korfball\ credit\ benefit\ directory|korfball\ credit\ benefits\ directory|korfball\ credit\ benefit\ guide|korfball\ credit\ benefits\ guide|korfball\ credit\ benefit\ handbook|korfball\ credit\ benefits\ handbook|korfball\ credit\ benefit\ every\ other\ month|korfball\ credit\ benefits\ every\ other\ month|korfball\ credit\ benefit\ every\ other\ year|korfball\ credit\ benefits\ every\ other\ year|korfball\ credit\ benefit\ every\ other\ week|korfball\ credit\ benefits\ every\ other\ week|korfball\ credit\ benefit\ twice\ weekly|korfball\ credit\ benefits\ twice\ weekly|korfball\ credit\ benefit\ twice\ monthly|korfball\ credit\ benefits\ twice\ monthly|korfball\ credit\ benefit\ twice\ yearly|korfball\ credit\ benefits\ twice\ yearly|korfball\ credit\ benefit\ once\ weekly|korfball\ credit\ benefits\ once\ weekly|korfball\ credit\ benefits\.\.\.|"korfball\ credit\ benefit"|"korfball\ credit\ benefits"|'korfball\ credit\ benefit'|'korfball\ credit\ benefits'|“korfball\ credit\ benefit”|“korfball\ credit\ benefits”|‘korfball\ credit\ benefit’|‘korfball\ credit\ benefits’|\[korfball\ credit\ benefit\]|\[korfball\ credit\ benefits\]|\{korfball\ credit\ benefit\}|\{korfball\ credit\ benefits\}|«korfball\ credit\ benefit»|«korfball\ credit\ benefits»|\(korfball\ credit\ benefit|\(korfball\ credit\ benefits|\[korfball\ credit\ benefit|\[korfball\ credit\ benefits|korfball​\ credit\ benefit|korfball​\ credit\ benefits|korfball\ credit\ bene​fit|korfball\ credit\ bene​fits|korfball‌\ credit\ benefit|korfball‌\ credit\ benefits|korfball\ credit\ bene‌fit|korfball\ credit\ bene‌fits|korfball‍\ credit\ benefit|korfball‍\ credit\ benefits|korfball\ credit\ bene‍fit|korfball\ credit\ bene‍fits|korfball­\ credit\ benefit|korfball­\ credit\ benefits|korfball\ credit\ bene­fit|korfball\ credit\ bene­fits|korfball⁠\ credit\ benefit|korfball⁠\ credit\ benefits|korfball\ credit\ bene⁠fit|korfball\ credit\ bene⁠fits|korfball﻿\ credit\ benefit|korfball﻿\ credit\ benefits|korfball\ credit\ bene﻿fit|korfball\ credit\ bene﻿fits|korfball\ credit\ benefit\ \&\ perks|korfball\ credit\ benefits\ \&\ perks|korfball\ credit\ benefit\ \+\ perks|korfball\ credit\ benefits\ \+\ perks|korfball\ credit\ benefit\ \&\ benefits|korfball\ credit\ benefits\ \&\ benefits|korfball\ credit\ benefit\ \+\ benefits|korfball\ credit\ benefits\ \+\ benefits|korfball\ credit\ benefit\ \&\ extras|korfball\ credit\ benefits\ \&\ extras|korfball\ credit\ benefit\ \+\ extras|korfball\ credit\ benefits\ \+\ extras|plus\ korfball\ credit\ benefit|plus\ korfball\ credit\ benefits|plus\ korfball\ credit\ benefit\ program|plus\ korfball\ credit\ benefits\ program|also\ korfball\ credit\ benefit|also\ korfball\ credit\ benefits|also\ korfball\ credit\ benefit\ program|also\ korfball\ credit\ benefits\ program|our\ korfball\ credit\ benefit\ scheme|our\ korfball\ credit\ benefits\ scheme|our\ korfball\ credit\ benefit\ perk|our\ korfball\ credit\ benefits\ perk|your\ korfball\ credit\ benefits\ program|your\ korfball\ credit\ benefits\ plan|your\ korfball\ credit\ benefit\ package|your\ korfball\ credit\ benefits\ package|your\ korfball\ credit\ benefit\ scheme|your\ korfball\ credit\ benefits\ scheme|your\ korfball\ credit\ benefit\ perk|your\ korfball\ credit\ benefits\ perk|the\ korfball\ credit\ benefits\ program|the\ korfball\ credit\ benefits\ scheme|the\ korfball\ credit\ benefits\ perk|a\ korfball\ credit\ benefits\ scheme|a\ korfball\ credit\ benefits\ perk|free\ korfball\ credit\ benefit\ package|free\ korfball\ credit\ benefits\ package|free\ korfball\ credit\ benefit\ scheme|free\ korfball\ credit\ benefits\ scheme|free\ korfball\ credit\ benefit\ perk|free\ korfball\ credit\ benefits\ perk|staff\ korfball\ credit\ benefits\ program|staff\ korfball\ credit\ benefit\ plan|staff\ korfball\ credit\ benefits\ plan|staff\ korfball\ credit\ benefit\ package|staff\ korfball\ credit\ benefits\ package|staff\ korfball\ credit\ benefit\ scheme|staff\ korfball\ credit\ benefits\ scheme|staff\ korfball\ credit\ benefit\ perk|staff\ korfball\ credit\ benefits\ perk|employee\ korfball\ credit\ benefits\ plan|employee\ korfball\ credit\ benefit\ package|employee\ korfball\ credit\ benefits\ package|employee\ korfball\ credit\ benefit\ scheme|employee\ korfball\ credit\ benefits\ scheme|employee\ korfball\ credit\ benefit\ perk|employee\ korfball\ credit\ benefits\ perk|monthly\ korfball\ credit\ benefit\ scheme|monthly\ korfball\ credit\ benefits\ scheme|monthly\ korfball\ credit\ benefit\ perk|monthly\ korfball\ credit\ benefits\ perk|annual\ korfball\ credit\ benefits\ program|annual\ korfball\ credit\ benefits\ plan|annual\ korfball\ credit\ benefits\ package|annual\ korfball\ credit\ benefit\ scheme|annual\ korfball\ credit\ benefits\ scheme|annual\ korfball\ credit\ benefit\ perk|annual\ korfball\ credit\ benefits\ perk|generous\ korfball\ credit\ benefits\ plan|generous\ korfball\ credit\ benefits\ package|generous\ korfball\ credit\ benefit\ scheme|generous\ korfball\ credit\ benefits\ scheme|generous\ korfball\ credit\ benefit\ perk|generous\ korfball\ credit\ benefits\ perk|paid\ korfball\ credit\ benefit\ program|paid\ korfball\ credit\ benefits\ program|paid\ korfball\ credit\ benefit\ plan|paid\ korfball\ credit\ benefits\ plan|paid\ korfball\ credit\ benefit\ package|paid\ korfball\ credit\ benefits\ package|paid\ korfball\ credit\ benefit\ scheme|paid\ korfball\ credit\ benefits\ scheme|paid\ korfball\ credit\ benefit\ perk|paid\ korfball\ credit\ benefits\ perk|includes\ korfball\ credit\ benefits\ program|includes\ korfball\ credit\ benefit\ plan|includes\ korfball\ credit\ benefits\ plan|includes\ korfball\ credit\ benefit\ package|includes\ korfball\ credit\ benefits\ package|includes\ korfball\ credit\ benefit\ scheme|includes\ korfball\ credit\ benefits\ scheme|includes\ korfball\ credit\ benefit\ perk|includes\ korfball\ credit\ benefits\ perk|with\ korfball\ credit\ benefit\ program|with\ korfball\ credit\ benefits\ program|with\ korfball\ credit\ benefit\ plan|with\ korfball\ credit\ benefits\ plan|with\ korfball\ credit\ benefit\ package|with\ korfball\ credit\ benefits\ package|with\ korfball\ credit\ benefit\ scheme|with\ korfball\ credit\ benefits\ scheme|with\ korfball\ credit\ benefit\ perk|with\ korfball\ credit\ benefits\ perk|korfball\ credit\ benefit\ for\ fiances|korfball\ credit\ benefits\ for\ fiances|korfball\ credit\ benefit\ for\ fiancees|korfball\ credit\ benefits\ for\ fiancees|korfball\ credit\ benefit\ for\ roommates|korfball\ credit\ benefits\ for\ roommates|korfball\ credit\ benefit\ for\ housemates|korfball\ credit\ benefits\ for\ housemates|korfball\ credit\ benefit\ for\ neighbors|korfball\ credit\ benefits\ for\ neighbors|korfball\ credit\ benefit\ for\ neighbours|korfball\ credit\ benefits\ for\ neighbours|korfball\ credit\ benefit\ for\ guests|korfball\ credit\ benefits\ for\ guests|korfball\ credit\ benefit\ for\ visitors|korfball\ credit\ benefits\ for\ visitors|korfball\ credit\ benefit\ lounge|korfball\ credit\ benefits\ lounge|korfball\ credit\ benefit\ room|korfball\ credit\ benefits\ room|korfball\ credit\ benefit\ space|korfball\ credit\ benefits\ space|korfball\ credit\ benefit\ area|korfball\ credit\ benefits\ area|korfball\ credit\ benefit\ zone|korfball\ credit\ benefits\ zone|korfball\ credit\ benefit\ corner|korfball\ credit\ benefits\ corner|korfball\ credit\ benefit\ hub|korfball\ credit\ benefits\ hub|korfball\ credit\ benefit\ club|korfball\ credit\ benefits\ club|korfball\ credit\ benefit\ \$4000|korfball\ credit\ benefits\ \$4000|korfball\ credit\ benefit\ worth\ \$4000|korfball\ credit\ benefits\ worth\ \$4000|korfball\ credit\ benefit\ up\ to\ \$4000|korfball\ credit\ benefits\ up\ to\ \$4000|korfball\ credit\ benefit\ \$725|korfball\ credit\ benefits\ \$725|korfball\ credit\ benefit\ \$775|korfball\ credit\ benefits\ \$775|korfball\ credit\ benefit\ every\ fortnight|korfball\ credit\ benefits\ every\ fortnight|korfball\ credit\ benefit\ fortnightly|korfball\ credit\ benefits\ fortnightly|korfball\ credit\ benefit\ biweekly|korfball\ credit\ benefits\ biweekly|korfball\ credit\ benefit\ every\ two\ weeks|korfball\ credit\ benefits\ every\ two\ weeks|korfball\ credit\ benefit\ every\ two\ months|korfball\ credit\ benefits\ every\ two\ months|korfball\ credit\ benefit\~|korfball\ credit\ benefits\~|korfball\ credit\ benefit\*|korfball\ credit\ benefits\*|korfball\ credit\ benefit\ for\ landlords|korfball\ credit\ benefits\ for\ landlords|korfball\ credit\ benefit\ for\ landladies|korfball\ credit\ benefits\ for\ landladies|korfball\ credit\ benefit\ for\ tenants|korfball\ credit\ benefits\ for\ tenants|korfball\ credit\ benefit\ for\ renters|korfball\ credit\ benefits\ for\ renters|korfball\ credit\ benefit\ for\ homeowners|korfball\ credit\ benefits\ for\ homeowners|korfball\ credit\ benefit\ for\ residents|korfball\ credit\ benefits\ for\ residents|korfball\ credit\ benefit\ for\ occupants|korfball\ credit\ benefits\ for\ occupants|korfball\ credit\ benefit\ for\ dwellers|korfball\ credit\ benefits\ for\ dwellers|korfball\ credit\ benefit\ for\ lodgers|korfball\ credit\ benefits\ for\ lodgers|korfball\ credit\ benefit\ for\ boarders|korfball\ credit\ benefits\ for\ boarders|korfball\ credit\ benefit\ arena|korfball\ credit\ benefits\ arena|korfball\ credit\ benefit\ stadium|korfball\ credit\ benefits\ stadium|korfball\ credit\ benefit\ venue|korfball\ credit\ benefits\ venue|korfball\ credit\ benefit\ campus|korfball\ credit\ benefits\ campus|korfball\ credit\ benefit\ facility|korfball\ credit\ benefits\ facility|korfball\ credit\ benefit\ complex|korfball\ credit\ benefits\ complex|korfball\ credit\ benefit\ pavilion|korfball\ credit\ benefits\ pavilion|korfball\ credit\ benefit\ terrace|korfball\ credit\ benefits\ terrace|korfball\ credit\ benefit\ balcony|korfball\ credit\ benefits\ balcony|korfball\ credit\ benefit\ deck|korfball\ credit\ benefits\ deck|korfball\ credit\ benefit\ patio|korfball\ credit\ benefits\ patio|korfball\ credit\ benefit\ \$4500|korfball\ credit\ benefits\ \$4500|korfball\ credit\ benefit\ worth\ \$4500|korfball\ credit\ benefits\ worth\ \$4500|korfball\ credit\ benefit\ up\ to\ \$4500|korfball\ credit\ benefits\ up\ to\ \$4500|korfball\ credit\ benefit\ \$825|korfball\ credit\ benefits\ \$825|korfball\ credit\ benefit\ \$875|korfball\ credit\ benefits\ \$875|korfball\ credit\ benefit\ each\ quarter|korfball\ credit\ benefits\ each\ quarter|korfball\ credit\ benefit\ per\ quarter|korfball\ credit\ benefits\ per\ quarter|korfball\ credit\ benefit\ every\ semester|korfball\ credit\ benefits\ every\ semester|korfball\ credit\ benefit\ each\ semester|korfball\ credit\ benefits\ each\ semester|korfball\ credit\ benefit\ per\ semester|korfball\ credit\ benefits\ per\ semester|korfball\ credit\ benefit\ every\ trimester|korfball\ credit\ benefits\ every\ trimester|korfball\ credit\ benefit\^|korfball\ credit\ benefits\^|korfball\ credit\ benefit\#|korfball\ credit\ benefits\#|korfball\ credit\ benefit@|korfball\ credit\ benefits@|•korfball\ credit\ benefit|•korfball\ credit\ benefits|\*\ korfball\ credit\ benefit|\*\ korfball\ credit\ benefits|>\ korfball\ credit\ benefit|>\ korfball\ credit\ benefits|—\ korfball\ credit\ benefit|—\ korfball\ credit\ benefits|–\ korfball\ credit\ benefit|–\ korfball\ credit\ benefits|enjoy\ korfball\ credit\ benefit|enjoy\ korfball\ credit\ benefits|enjoy\ korfball\ credit\ benefit\ program|enjoy\ korfball\ credit\ benefits\ program|get\ korfball\ credit\ benefit|get\ korfball\ credit\ benefits|get\ korfball\ credit\ benefit\ program|get\ korfball\ credit\ benefits\ program|receive\ korfball\ credit\ benefit|receive\ korfball\ credit\ benefits|receive\ korfball\ credit\ benefit\ program|receive\ korfball\ credit\ benefits\ program|offering\ korfball\ credit\ benefit|offering\ korfball\ credit\ benefits|offering\ korfball\ credit\ benefit\ program|offering\ korfball\ credit\ benefits\ program|providing\ korfball\ credit\ benefit|providing\ korfball\ credit\ benefits|providing\ korfball\ credit\ benefit\ program|providing\ korfball\ credit\ benefits\ program|featuring\ korfball\ credit\ benefit|featuring\ korfball\ credit\ benefits|featuring\ korfball\ credit\ benefit\ program|featuring\ korfball\ credit\ benefits\ program|korfball\ credit\ benefit\ \&\ rewards|korfball\ credit\ benefits\ \&\ rewards|korfball\ credit\ benefit\ \+\ rewards|korfball\ credit\ benefits\ \+\ rewards|korfball\ credit\ benefit\ \&\ savings|korfball\ credit\ benefits\ \&\ savings|korfball\ credit\ benefit\ \+\ savings|korfball\ credit\ benefits\ \+\ savings|korfball\ credit\ benefit\ \&\ discounts|korfball\ credit\ benefits\ \&\ discounts|korfball\ credit\ benefit\ \+\ discounts|korfball\ credit\ benefits\ \+\ discounts|‹korfball\ credit\ benefit›|‹korfball\ credit\ benefits›|„korfball\ credit\ benefit“|„korfball\ credit\ benefits“|〈korfball\ credit\ benefit〉|〈korfball\ credit\ benefits〉|​korfball\ credit\ benefit|​korfball\ credit\ benefits|korfball\ credit\ benefit​|korfball\ credit\ benefits​|⁠korfball\ credit\ benefit|⁠korfball\ credit\ benefits|korfball\ credit\ benefit⁠|korfball\ credit\ benefits⁠|﻿korfball\ credit\ benefit|﻿korfball\ credit\ benefits|korfball\ credit\ benefit﻿|korfball\ credit\ benefits﻿|great\ korfball\ credit\ benefit|great\ korfball\ credit\ benefits|great\ korfball\ credit\ benefit\ program|discounted\ korfball\ credit\ benefit|discounted\ korfball\ credit\ benefits|discounted\ korfball\ credit\ benefit\ program|employer\-paid\ korfball\ credit\ benefit|employer\-paid\ korfball\ credit\ benefits|employer\-paid\ korfball\ credit\ benefit\ program|company\-paid\ korfball\ credit\ benefit|company\-paid\ korfball\ credit\ benefits|company\-paid\ korfball\ credit\ benefit\ program|exclusive\ korfball\ credit\ benefit|exclusive\ korfball\ credit\ benefits|exclusive\ korfball\ credit\ benefit\ program|premium\ korfball\ credit\ benefit|premium\ korfball\ credit\ benefits|premium\ korfball\ credit\ benefit\ program|korfball\ credit\ benefit\ after\ probation|korfball\ credit\ benefits\ after\ probation|korfball\ credit\ benefit\ for\ part\-time\ employees|korfball\ credit\ benefits\ for\ part\-time\ employees|korfball\ credit\ benefit\ for\ full\-time\ employees|korfball\ credit\ benefits\ for\ full\-time\ employees|korfball\ credit\ benefit\?\?|korfball\ credit\ benefits\?\?|korfball\ credit\ benefits!\?|korfball\ credit\ benefit\ for\ customers|korfball\ credit\ benefits\ for\ customers|korfball\ credit\ benefit\ for\ clients|korfball\ credit\ benefits\ for\ clients|korfball\ credit\ benefits\ for\ members|korfball\ credit\ benefit\ for\ subscribers|korfball\ credit\ benefits\ for\ subscribers|korfball\ credit\ benefit\ for\ patrons|korfball\ credit\ benefits\ for\ patrons|korfball\ credit\ benefit\ for\ shoppers|korfball\ credit\ benefits\ for\ shoppers|korfball\ credit\ benefit\ for\ buyers|korfball\ credit\ benefits\ for\ buyers|korfball\ credit\ benefit\ for\ users|korfball\ credit\ benefits\ for\ users|korfball\ credit\ benefit\ studio|korfball\ credit\ benefits\ studio|korfball\ credit\ benefit\ gymnasium|korfball\ credit\ benefits\ gymnasium|korfball\ credit\ benefit\ courtyard|korfball\ credit\ benefits\ courtyard|korfball\ credit\ benefit\ garden|korfball\ credit\ benefits\ garden|korfball\ credit\ benefit\ rooftop|korfball\ credit\ benefits\ rooftop|korfball\ credit\ benefit\ clubhouse|korfball\ credit\ benefits\ clubhouse|korfball\ credit\ benefit\ lodge|korfball\ credit\ benefits\ lodge|korfball\ credit\ benefit\ resort|korfball\ credit\ benefits\ resort|korfball\ credit\ benefit\ \$5000|korfball\ credit\ benefits\ \$5000|korfball\ credit\ benefit\ worth\ \$5000|korfball\ credit\ benefits\ worth\ \$5000|korfball\ credit\ benefit\ up\ to\ \$5000|korfball\ credit\ benefits\ up\ to\ \$5000|korfball\ credit\ benefit\ \$925|korfball\ credit\ benefits\ \$925|korfball\ credit\ benefit\ \$975|korfball\ credit\ benefits\ \$975|korfball\ credit\ benefit\ per\ annum|korfball\ credit\ benefits\ per\ annum|korfball\ credit\ benefit\ each\ trimester|korfball\ credit\ benefits\ each\ trimester|korfball\ credit\ benefit\ per\ trimester|korfball\ credit\ benefits\ per\ trimester|korfball\ credit\ benefit\ every\ academic\ year|korfball\ credit\ benefits\ every\ academic\ year|korfball\ credit\ benefit\ each\ academic\ year|korfball\ credit\ benefits\ each\ academic\ year|claim\ korfball\ credit\ benefit|claim\ korfball\ credit\ benefits|redeem\ korfball\ credit\ benefit|redeem\ korfball\ credit\ benefits|unlock\ korfball\ credit\ benefit|unlock\ korfball\ credit\ benefits|access\ korfball\ credit\ benefit|access\ korfball\ credit\ benefits|explore\ korfball\ credit\ benefit|explore\ korfball\ credit\ benefits|discover\ korfball\ credit\ benefit|discover\ korfball\ credit\ benefits|korfball\ credit\ benefit\ \&\ bonuses|korfball\ credit\ benefits\ \&\ bonuses|korfball\ credit\ benefit\ \+\ bonuses|korfball\ credit\ benefits\ \+\ bonuses|korfball\ credit\ benefit\ \&\ offers|korfball\ credit\ benefits\ \&\ offers|korfball\ credit\ benefit\ \+\ offers|korfball\ credit\ benefits\ \+\ offers|korfball\ credit\ benefit\ \&\ deals|korfball\ credit\ benefits\ \&\ deals|korfball\ credit\ benefit\ \+\ deals|korfball\ credit\ benefits\ \+\ deals|《korfball\ credit\ benefit》|《korfball\ credit\ benefits》|「korfball\ credit\ benefit」|「korfball\ credit\ benefits」|【korfball\ credit\ benefit】|【korfball\ credit\ benefits】|korfball\ credit\ benefit%|korfball\ credit\ benefits%|amazing\ korfball\ credit\ benefit|amazing\ korfball\ credit\ benefits|amazing\ korfball\ credit\ benefit\ program|wonderful\ korfball\ credit\ benefit|wonderful\ korfball\ credit\ benefits|wonderful\ korfball\ credit\ benefit\ program|outstanding\ korfball\ credit\ benefit|outstanding\ korfball\ credit\ benefits|outstanding\ korfball\ credit\ benefit\ program|exceptional\ korfball\ credit\ benefit|exceptional\ korfball\ credit\ benefits|exceptional\ korfball\ credit\ benefit\ program|special\ korfball\ credit\ benefit|special\ korfball\ credit\ benefits|special\ korfball\ credit\ benefit\ program|unique\ korfball\ credit\ benefit|unique\ korfball\ credit\ benefits|unique\ korfball\ credit\ benefit\ program|\$200\ korfball\ credit\ benefit|\$200\ korfball\ credit\ benefits|\$500\ korfball\ credit\ benefit|\$500\ korfball\ credit\ benefits|korfball\ credit\ benefit\ up\ to\ \$500|korfball\ credit\ benefits\ up\ to\ \$500|korfball\ credit\ benefit\ on\ fridays|korfball\ credit\ benefits\ on\ fridays|korfball\ credit\ benefit\ on\ weekends|korfball\ credit\ benefits\ on\ weekends|korfball\ credit\ benefit\ every\ friday|korfball\ credit\ benefit\ each\ friday|korfball\ credit\ benefit\ for\ athletes|korfball\ credit\ benefits\ for\ athletes|korfball\ credit\ benefit\ for\ players|korfball\ credit\ benefits\ for\ players|korfball\ credit\ benefit\ for\ coaches|korfball\ credit\ benefits\ for\ coaches|korfball\ credit\ benefit\ for\ referees|korfball\ credit\ benefits\ for\ referees|korfball\ credit\ benefit\ for\ spectators|korfball\ credit\ benefits\ for\ spectators|korfball\ credit\ benefit\ for\ fans|korfball\ credit\ benefits\ for\ fans|korfball\ credit\ benefit\ for\ supporters|korfball\ credit\ benefits\ for\ supporters|korfball\ credit\ benefit\ field|korfball\ credit\ benefits\ field|korfball\ credit\ benefit\ court|korfball\ credit\ benefits\ court|korfball\ credit\ benefit\ pitch|korfball\ credit\ benefits\ pitch|korfball\ credit\ benefit\ rink|korfball\ credit\ benefits\ rink|korfball\ credit\ benefit\ pool|korfball\ credit\ benefits\ pool|korfball\ credit\ benefit\ track|korfball\ credit\ benefits\ track|korfball\ credit\ benefit\ trail|korfball\ credit\ benefits\ trail|korfball\ credit\ benefit\ beach|korfball\ credit\ benefits\ beach|korfball\ credit\ benefit\ \$5500|korfball\ credit\ benefits\ \$5500|korfball\ credit\ benefit\ worth\ \$5500|korfball\ credit\ benefits\ worth\ \$5500|korfball\ credit\ benefit\ up\ to\ \$5500|korfball\ credit\ benefits\ up\ to\ \$5500|korfball\ credit\ benefit\ \$1025|korfball\ credit\ benefits\ \$1025|korfball\ credit\ benefit\ \$1075|korfball\ credit\ benefits\ \$1075|korfball\ credit\ benefit\ each\ season|korfball\ credit\ benefits\ each\ season|korfball\ credit\ benefit\ per\ season|korfball\ credit\ benefits\ per\ season|korfball\ credit\ benefit\ every\ term|korfball\ credit\ benefits\ every\ term|korfball\ credit\ benefit\ each\ term|korfball\ credit\ benefits\ each\ term|korfball\ credit\ benefit\ per\ term|korfball\ credit\ benefits\ per\ term|join\ korfball\ credit\ benefit|join\ korfball\ credit\ benefits|try\ korfball\ credit\ benefit|try\ korfball\ credit\ benefits|book\ korfball\ credit\ benefit|book\ korfball\ credit\ benefits|reserve\ korfball\ credit\ benefit|reserve\ korfball\ credit\ benefits|schedule\ korfball\ credit\ benefit|schedule\ korfball\ credit\ benefits|attend\ korfball\ credit\ benefit|attend\ korfball\ credit\ benefits|korfball\ credit\ benefit\ \&\ prizes|korfball\ credit\ benefits\ \&\ prizes|korfball\ credit\ benefit\ \+\ prizes|korfball\ credit\ benefits\ \+\ prizes|korfball\ credit\ benefit\ \&\ gifts|korfball\ credit\ benefits\ \&\ gifts|korfball\ credit\ benefit\ \+\ gifts|korfball\ credit\ benefits\ \+\ gifts|korfball\ credit\ benefit\ \&\ treats|korfball\ credit\ benefits\ \&\ treats|korfball\ credit\ benefit\ \+\ treats|korfball\ credit\ benefits\ \+\ treats|〔korfball\ credit\ benefit〕|〔korfball\ credit\ benefits〕|『korfball\ credit\ benefit』|『korfball\ credit\ benefits』|korfball\ credit\ benefit_|korfball\ credit\ benefits_|korfball\ credit\ benefit>|korfball\ credit\ benefits>|our\ weekly\ korfball\ credit\ benefit|our\ weekly\ korfball\ credit\ benefits|our\ monthly\ korfball\ credit\ benefit|our\ monthly\ korfball\ credit\ benefits|korfball\ credit\ benefits\ of\ \$75|weekly\ korfball\ credit\ benefits\ package|korfball\ credit\ benefit\ for\ casual\ staff|korfball\ credit\ benefits\ for\ casual\ staff|korfball\ credit\ benefit\ for\ agency\ staff|korfball\ credit\ benefits\ for\ agency\ staff|korfball\ credit\ benefit\ for\ associates|korfball\ credit\ benefits\ for\ associates|korfball\ credit\ benefit\ for\ consultants|korfball\ credit\ benefits\ for\ consultants|korfball\ credit\ benefit\ for\ bar\ staff|korfball\ credit\ benefits\ for\ bar\ staff|korfball\ credit\ benefit\ for\ leadership|korfball\ credit\ benefits\ for\ leadership|korfball\ credit\ benefit\ for\ supervisors|korfball\ credit\ benefits\ for\ supervisors|korfball\ credit\ benefit\ of\ 200\ dollars|korfball\ credit\ benefits\ of\ 200\ dollars|korfball\ credit\ benefit\ for\ employees\ only|korfball\ credit\ benefits\ for\ employees\ only|korfball\ credit\ benefit\ up\ to\ \$50|korfball\ credit\ benefits\ up\ to\ \$50|korfball\ credit\ benefit\ \$50|korfball\ credit\ benefits\ \$50|korfball\ credit\ benefit\ \-\ free|korfball\ credit\ benefits\ \-\ free|korfball\ credit\ benefit\ starting\ now|korfball\ credit\ benefits\ starting\ now|unlimited\ korfball\ credit\ benefit|unlimited\ korfball\ credit\ benefits|unlimited\ korfball\ credit\ benefit\ program|full\ korfball\ credit\ benefit|full\ korfball\ credit\ benefits|full\ korfball\ credit\ benefit\ program|comprehensive\ korfball\ credit\ benefit|comprehensive\ korfball\ credit\ benefits|comprehensive\ korfball\ credit\ benefit\ program|onsite\ korfball\ credit\ benefit|onsite\ korfball\ credit\ benefits|onsite\ korfball\ credit\ benefit\ program|on\-site\ korfball\ credit\ benefit|on\-site\ korfball\ credit\ benefits|on\-site\ korfball\ credit\ benefit\ program|korfball\ credit\ benefit\ programme|korfball\ credit\ benefits\ programme|korfball\ credit\ benefit\ programmes|korfball\ credit\ benefit\ \(annual\)|korfball\ credit\ benefits\ \(annual\)|korfball\ credit\ benefit\ covered|korfball\ credit\ benefits\ covered|korfball\ credit\ benefit\ upon\ joining|korfball\ credit\ benefits\ upon\ joining|korfball\ credit\ benefit\ on\ joining|korfball\ credit\ benefit\ when\ you\ join|korfball\ credit\ benefit\ program:|korfball\ credit\ benefit\ program\?|korfball\ credit\ benefits\ program:|\*\*korfball\ credit\ benefit\ program\*\*|\*korfball\ credit\ benefit\ program\*|korfball\ credit\ benefit\ deals|korfball\ credit\ benefit\ offers|korfball\ credit\ benefits\ deals|korfball\ credit\ benefits\ offers|korfball\ credit\ benefit\ included\?|korfball\ credit\ benefits\ included\?|korfball\ credit\ benefit\ guaranteed|korfball\ credit\ benefits\ guaranteed|korfball\ credit\ benefit\ on\ us|korfball\ credit\ benefits\ on\ us|korfball\ credit\ benefit\ too|korfball\ credit\ benefits\ too|korfball\ credit\ benefit\ in\ pay|korfball\ credit\ benefits\ in\ pay|korfball\ credit\ benefit\ \(level\ 2\)|korfball\ credit\ benefits\ \(level\ 2\)|korfball\ credit\ benefit\ level\ 2|korfball\ credit\ benefits\ level\ 2|korfball\ credit\ benefit\ \(level\ 3\)|korfball\ credit\ benefit\ level\ 3)[.!)]?$/.test(x));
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
