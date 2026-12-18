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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:lacrosse\ ticket\ benefit|lacrosse\ ticket\ benefit\ program|lacrosse\ ticket\ provided\ benefit|lacrosse\ ticket\ allowance\ benefit|lacrosse\ ticket\ stipend\ benefit|lacrosse\ ticket\ coverage\ benefit|lacrosse\ ticket\ perk\ benefit\ program|lacrosse\ ticket\ access\ benefit\ program|lacrosse\ ticket\ benefit\ provided|employee\ lacrosse\ ticket\ benefit|lacrosse\ ticket\ benefit\ program\ provided|lacrosse\ ticket\ benefits|lacrosse\ ticket\ benefit\ included|lacrosse\ ticket\ benefit\ package|includes\ lacrosse\ ticket\ benefit|free\ lacrosse\ ticket\ benefit|lacrosse\ ticket\ benefit\-program|lacrosse\-ticket\ benefit\-program|lacrosse\ ticket\ benefit\ plan|lacrosse\ ticket\ benefit\ offered|lacrosse\ ticket\ benefits\ program|lacrosse\ ticket\-benefit|lacrosse\-ticket\ benefit|lacrosse\-ticket\-benefit|lacrosse\ ticket\-benefit\ program|lacrosse\ ticket\ benefits\ package|employee\ lacrosse\ ticket\ benefits|lacrosse\ ticket\ benefits\ included|lacrosse\-ticket\ benefits|lacrosse\ ticket\ benefits\ plan|lacrosse\ ticket\ benefits\ offered|includes\ lacrosse\ ticket\ benefits|free\ lacrosse\ ticket\ benefits|a\ lacrosse\ ticket\ benefit|the\ lacrosse\ ticket\ benefit|\(lacrosse\ ticket\ benefit\)|lacrosse\ ticket\ benefit\?|lacrosse\ ticket\ benefit:|lacrosse–ticket\ benefit|a\ lacrosse\ ticket\ benefits|the\ lacrosse\ ticket\ benefits|free\ lacrosse\ ticket\ benefits\ program|includes\ lacrosse\ ticket\ benefit\ program|free\ lacrosse\ ticket\ benefit\ program|lacrosse\ ticket\ benefit\ available|lacrosse\ ticket\ benefits\ available|our\ lacrosse\ ticket\ benefit|with\ lacrosse\ ticket\ benefit|lacrosse\ ticket–benefit|lacrosse\ ticket\ benefit\ for\ employees|lacrosse\ ticket\ benefits\ for\ employees|lacrosse\ ticket\ benefit\ for\ staff|lacrosse\ ticket\ benefits\ for\ staff|lacrosse\ ticket\ benefit\ for\ all\ staff|lacrosse\ ticket\ benefits\ for\ all\ staff|lacrosse—ticket\ benefit|lacrosse\ ticket—benefit|lacrosse—ticket\ benefits|lacrosse\ ticket—benefits|lacrosse–ticket\ benefits|lacrosse\ ticket–benefits|lacrosse\ ticket\-benefits|lacrosse\-ticket\-benefits|lacrosse\ ticket\-benefits\ program|lacrosse\-ticket\ benefits\ program|lacrosse\ ticket\ benefit\ for\ all\ employees|lacrosse\ ticket\ benefits\ for\ all\ employees|lacrosse\-ticket\ benefit\ program|lacrosse\-ticket\ benefit\ plan|lacrosse\-ticket\ benefits\ plan|lacrosse\ ticket\ benefit\ programs|lacrosse\ ticket\ benefits\ programs|lacrosse\ ticket\ benefits\-program|lacrosse–ticket\ benefit\ program|lacrosse—ticket\ benefit\ program|a\ lacrosse\ ticket\ benefit\ program|the\ lacrosse\ ticket\ benefit\ program|a\ lacrosse\ ticket\ benefits\ program|lacrosse–ticket–benefit|lacrosse–ticket–benefits|lacrosse—ticket—benefit|lacrosse\ ticket\ benefit\ for\ team|lacrosse\ ticket\ benefits\ for\ team|lacrosse\ ticket\ benefit\ for\ the\ team|lacrosse\ ticket\ benefits\ for\ the\ team|including\ lacrosse\ ticket\ benefit|including\ lacrosse\ ticket\ benefits|includes\ a\ lacrosse\ ticket\ benefit|includes\ the\ lacrosse\ ticket\ benefit|including\ a\ lacrosse\ ticket\ benefit|including\ the\ lacrosse\ ticket\ benefit|your\ lacrosse\ ticket\ benefit|lacrosse\ ticket\ benefit\ packages|lacrosse\ ticket\ benefit\ plans|lacrosse\ ticket\ benefits\ packages|lacrosse\ ticket\ benefits\ plans|lacrosse\ ticket\ benefit\ for\ everyone|lacrosse\ ticket\ benefits\ for\ everyone|lacrosse\ ticket\ benefit\ for\ members|lacrosse\ ticket\ benefit\ for\ workers|lacrosse—ticket—benefits|lacrosse\ ticket\ benefit\ for\ team\ members|lacrosse\ ticket\ benefit\ for\ colleagues|lacrosse\ ticket\ benefits\ for\ colleagues|lacrosse\ ticket\ benefit\ for\ teammates|lacrosse\ ticket\ benefits\ for\ teammates|lacrosse\ ticket\ benefits\ for\ workers|lacrosse\ ticket\ benefit\ for\ all\ workers|lacrosse\ ticket\ benefit\ for\ personnel|lacrosse\ ticket\ benefits\ for\ personnel|lacrosse\ ticket\ benefits\ for\ all\ workers|lacrosse\ ticket\ benefits\ for\ all\ members|lacrosse\ ticket\ benefit\ for\ all\ members|lacrosse\ ticket\ benefit\ program\ for\ employees|lacrosse\ ticket\ benefits\ program\ for\ employees|lacrosse\ ticket\ benefit\ plan\ for\ staff|lacrosse\ ticket\ benefits\ plan\ for\ staff|lacrosse\ ticket\ benefit\ program\ for\ staff|lacrosse\ ticket\ benefit\ plan\ for\ employees|lacrosse\ ticket\ benefits\ program\ for\ staff|lacrosse\ ticket\ benefits\ plan\ for\ employees|lacrosse\ ticket\ benefit\ for\ our\ staff|lacrosse\ ticket\ benefits\ for\ our\ staff|lacrosse\ ticket\ benefit\ for\ our\ team|lacrosse\ ticket\ benefits\ for\ our\ team|lacrosse\ ticket\ benefit\ for\ our\ employees|employee\ lacrosse\ ticket\ benefit\ program|employee\ lacrosse\ ticket\ benefits\ program|employee\ lacrosse\ ticket\ benefit\ plan|employees\ lacrosse\ ticket\ benefit\ program|staff\ lacrosse\ ticket\ benefit\ program|monthly\ lacrosse\ ticket\ benefit|monthly\ lacrosse\ ticket\ benefits|monthly\ lacrosse\ ticket\ benefit\ program|monthly\ lacrosse\ ticket\ benefits\ program|monthly\ lacrosse\ ticket\ benefit\ plan|monthly\ lacrosse\ ticket\ benefits\ plan|free\ lacrosse\ ticket\ benefit\ plan|free\ lacrosse\ ticket\ benefits\ plan|lacrosse\ ticket\ benefit\ plan\ provided|lacrosse\ ticket\ benefits\ plan\ provided|lacrosse\ ticket\ benefit\ package\ provided|our\ lacrosse\ ticket\ benefits|lacrosse\-ticket\ benefit\ for\ staff|lacrosse\-ticket\ benefits\ for\ staff|lacrosse\-ticket\ benefit\ for\ employees|lacrosse\-ticket\ benefit\ for\ team|lacrosse\-ticket\ benefit\ for\ all\ employees|lacrosse\-ticket\ benefit\ for\ all\ staff|lacrosse\ ticket\ benefit\ for\ contractors|lacrosse\ ticket\ benefits\ for\ contractors|lacrosse\ ticket\ benefit\ scheme|lacrosse\ ticket\ benefits\ scheme|a\ lacrosse\-ticket\-benefit|a\ lacrosse\-ticket\ benefit|a\ lacrosse\ ticket\-benefit|the\ lacrosse\-ticket\-benefit|the\ lacrosse\-ticket\ benefits|the\ lacrosse\ ticket\-benefits|the\ lacrosse\-ticket\-benefits|lacrosse\-ticket\ benefits\ programs|lacrosse\-ticket\-benefits\ programs|lacrosse\ ticket\-benefits\ programs|annual\ lacrosse\ ticket\ benefit|annual\ lacrosse\ ticket\ benefits|annual\ lacrosse\ ticket\ benefit\ program|annual\ lacrosse\ ticket\ benefit\ plan|lacrosse\ ticket\ benefit\ for\ interns|lacrosse\ ticket\ benefits\ for\ interns|lacrosse\ ticket\ benefit\ program\ for\ interns|generous\ lacrosse\ ticket\ benefit|generous\ lacrosse\ ticket\ benefits|lacrosse\ ticket\ benefit\ for\ you|lacrosse\ ticket\ benefits\ for\ you|with\ a\ lacrosse\ ticket\ benefit|with\ a\ lacrosse\ ticket\ benefits|lacrosse\ ticket\ benefit\ program\ for\ team|lacrosse\ ticket\ benefits\ program\ for\ team|lacrosse\ ticket\ benefit\ plan\ for\ team|lacrosse\ ticket\ benefits\ plan\ for\ team|lacrosse\ ticket\ benefit\ program\ for\ the\ team|lacrosse\ ticket\ benefit\ plan\ for\ the\ team|lacrosse\ ticket\ benefit\ program\ for\ our\ team|lacrosse\ ticket\ benefit\ plan\ for\ our\ team|lacrosse\ ticket\ benefit\ package\ for\ team|lacrosse\ ticket\ benefits\ package\ for\ team|lacrosse\ ticket\ benefit\ programs\ for\ team|lacrosse\ ticket\ benefit\ plans\ for\ team|lacrosse\ ticket\ benefit\ for\ new\ hires|lacrosse\ ticket\ benefits\ for\ new\ hires|lacrosse\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ lacrosse\ ticket\ benefit|quarterly\ lacrosse\ ticket\ benefits|quarterly\ lacrosse\ ticket\ benefit\ program|quarterly\ lacrosse\ ticket\ benefit\ plan|lacrosse\ tickets\ benefit|lacrosse\ tickets\ benefits|lacrosse\ ticket\ benefit\ monthly|lacrosse\ ticket\ benefits\ monthly|wellness\ lacrosse\ ticket\ benefit|lacrosse\ ticket\ benefit\.\.\.|lacrosse\ ticket\ benefit\ program\ for\ all\ employees|lacrosse\ ticket\ benefit\ plan\ for\ all\ staff|lacrosse\ ticket\ benefit\ package\ for\ employees|lacrosse\ ticket\ benefit\ program\ for\ contractors|lacrosse\ ticket\ benefit\ scheme\ for\ employees|lacrosse\ ticket\ benefit\ for\ all\ team\ members|lacrosse\ ticket\ benefit\ available\ for\ employees|lacrosse\ ticket\ benefit\ included\ for\ staff|lacrosse\ ticket\ benefit\ stipend|lacrosse\ ticket\ benefit\ of\ \$100|lacrosse\ ticket\ benefits\ program\ for\ all\ employees|lacrosse\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ lacrosse\ ticket\ benefit|free\ monthly\ lacrosse\ ticket\ benefits|monthly\ free\ lacrosse\ ticket\ benefit|free\ weekly\ lacrosse\ ticket\ benefit|free\ annual\ lacrosse\ ticket\ benefit|free\ quarterly\ lacrosse\ ticket\ benefit|weekly\ lacrosse\ ticket\ benefit|weekly\ lacrosse\ ticket\ benefits|daily\ lacrosse\ ticket\ benefit|daily\ lacrosse\ ticket\ benefits|generous\ lacrosse\ ticket\ benefit\ program|generous\ lacrosse\ ticket\ benefits\ program|generous\ lacrosse\ ticket\ benefit\ plan|generous\ lacrosse\ ticket\ benefit\ package|monthly\ lacrosse\ ticket\ benefit\ package|monthly\ lacrosse\ ticket\ benefits\ package|annual\ lacrosse\ ticket\ benefit\ package|quarterly\ lacrosse\ ticket\ benefit\ package|weekly\ lacrosse\ ticket\ benefit\ package|monthly\ lacrosse\ ticket\ stipend\ benefit|lacrosse\ ticket\ benefit\ entitlement|lacrosse\ ticket\ benefits\ entitlement|lacrosse\ ticket\ benefit\ offer|lacrosse\ ticket\ benefits\ offer|lacrosse\ ticket\ benefit\ perk|lacrosse\ ticket\ benefits\ perk|lacrosse\ ticket\ benefit\ available\ for\ staff|lacrosse\ ticket\ benefit\ \(included\)|lacrosse\ ticket\ benefits\ \(included\)|free\ lacrosse\ ticket\ benefit\ for\ staff|free\ lacrosse\ ticket\ benefits\ for\ staff|free\ lacrosse\ ticket\ benefit\ for\ employees|free\ lacrosse\ ticket\ benefits\ for\ employees|free\ lacrosse\ ticket\ benefit\ for\ team|free\ lacrosse\ ticket\ benefit\ for\ all\ staff|free\ lacrosse\ ticket\ benefit\ for\ our\ staff|free\ lacrosse\ ticket\ benefit\ for\ our\ team|our\ lacrosse\ ticket\ benefit\ program|our\ lacrosse\ ticket\ benefits\ program|our\ lacrosse\ ticket\ benefit\ plan|our\ lacrosse\ ticket\ benefits\ plan|our\ lacrosse\ ticket\ benefit\ package|our\ lacrosse\ ticket\ benefits\ package|your\ lacrosse\ ticket\ benefit\ program|your\ lacrosse\ ticket\ benefit\ plan|lacrosse\ ticket\ benefit\ for\ remote\ staff|lacrosse\ ticket\ benefits\ for\ remote\ staff|lacrosse\ ticket\ benefit\ for\ remote\ employees|lacrosse\ ticket\ benefits\ for\ remote\ employees|lacrosse\ ticket\ benefit\ for\ remote\ team|lacrosse\ ticket\ benefit\ for\ remote\ workers|lacrosse\ ticket\ benefit\ for\ remote\ team\ members|remote\ lacrosse\ ticket\ benefit|remote\ lacrosse\ ticket\ benefits|remote\ lacrosse\ ticket\ benefit\ program|lacrosse\ ticket\ benefit\ for\ hybrid\ staff|lacrosse\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ lacrosse\ ticket\ benefit|lacrosse\ ticket\ benefit\ for\ on\-site\ staff|staff\ lacrosse\ ticket\ benefit|staff\ lacrosse\ ticket\ benefits|lacrosse\ ticket\ benefit\ schemes|lacrosse\ ticket\ benefits\ schemes|lacrosse\ ticket\ benefit\ of\ \$50|lacrosse\ ticket\ benefits\ of\ \$50|lacrosse\ ticket\ benefit\ of\ \$25|lacrosse\ ticket\ benefit\ of\ \$200|monthly\ free\ lacrosse\ ticket\ benefits|free\ monthly\ lacrosse\ ticket\ benefit\ program|with\ lacrosse\ ticket\ benefits|with\ the\ lacrosse\ ticket\ benefit|with\ the\ lacrosse\ ticket\ benefits|our\ lacrosse\ ticket\ benefit\ for\ staff|our\ lacrosse\ ticket\ benefits\ for\ staff|our\ lacrosse\ ticket\ benefit\ for\ employees|our\ lacrosse\ ticket\ benefit\ for\ team|your\ lacrosse\ ticket\ benefit\ for\ staff|lacrosse\ ticket\ benefits\ provided|lacrosse\ ticket\ benefit\ provided\ for\ staff|weekly\ lacrosse\ ticket\ benefit\ program|weekly\ lacrosse\ ticket\ benefits\ program|weekly\ lacrosse\ ticket\ benefit\ plan|daily\ lacrosse\ ticket\ benefit\ program|lacrosse\ ticket\ benefit\ for\ part\-timers|lacrosse\ ticket\ benefits\ for\ part\-timers|lacrosse\ ticket\ benefit\ for\ part\-time\ staff|lacrosse\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ lacrosse\ ticket\ benefit|complimentary\ lacrosse\ ticket\ benefits|lacrosse\ ticket\ benefit\ for\ vendors|lacrosse\ ticket\ benefits\ for\ vendors|lacrosse\ ticket\ benefit\ onsite|lacrosse\ ticket\ benefits\ onsite|lacrosse\ ticket\ benefit\ on\-site|lacrosse\ ticket\ benefit\ for\ seasonal\ staff|lacrosse\ ticket\ benefits\ for\ seasonal\ staff|lacrosse\ ticket\ benefit\ for\ temporary\ staff|lacrosse\ ticket\ benefits\ for\ temporary\ staff|lacrosse\ ticket\ benefit\ for\ contract\ staff|lacrosse\ ticket\ benefits\ for\ contract\ staff|lacrosse\ ticket\ benefits\ for\ on\-site\ staff|lacrosse\ ticket\ benefits\ for\ on\-site\ employees|lacrosse\ ticket\ benefits\ for\ hybrid\ staff|lacrosse\ ticket\ benefits\ for\ hybrid\ employees|lacrosse\ ticket\ benefit\ for\ hybrid\ team|lacrosse\ ticket\ benefits\ for\ hybrid\ team|lacrosse\ ticket\ benefits\ for\ remote\ workers|lacrosse\ ticket\ benefit\ for\ on\-site\ team|lacrosse\ ticket\ benefits\ for\ on\-site\ team|lacrosse\ ticket\ benefit\ for\ on\-site\ workers|lacrosse\ ticket\ benefits\ for\ on\-site\ workers|lacrosse\ ticket\ benefit\ included\ for\ everyone|lacrosse\ ticket\ benefits\ included\ for\ everyone|lacrosse\ ticket\ benefit\ \(free\)|lacrosse\ ticket\ benefits\ \(free\)|lacrosse\ ticket\ benefit\ for\ seasonal\ employees|lacrosse\ ticket\ benefit\ for\ temporary\ employees|seasonal\ lacrosse\ ticket\ benefit|temporary\ lacrosse\ ticket\ benefit|lacrosse\ ticket\ benefit\ for\ seasonal\ workers|lacrosse\ ticket\ benefits\ for\ seasonal\ workers|lacrosse\ ticket\ benefit\ for\ contract\ workers|lacrosse\ ticket\ benefits\ for\ contract\ workers|lacrosse\ ticket\ benefit\ for\ hybrid\ workers|lacrosse\ ticket\ benefits\ for\ hybrid\ workers|lacrosse\ ticket\ benefit\ options|lacrosse\ ticket\ benefits\ options|lacrosse\ ticket\ benefit\ option|lacrosse\ ticket\ benefit\ for\ volunteers|lacrosse\ ticket\ benefits\ for\ volunteers|lacrosse\ ticket\ benefits\?|lacrosse\ ticket\ benefits:|lacrosse\ ticket\ benefits\.|lacrosse\ ticket\ benefits!|lacrosse\ ticket\ benefits\)|lacrosse\ ticket\ benefit\ included\ for\ all|employees\ lacrosse\ ticket\ benefit|employees\ lacrosse\ ticket\ benefits|a\ lacrosse\ ticket\ benefit\ for\ employees|a\ lacrosse\ ticket\ benefit\ for\ staff|the\ lacrosse\ ticket\ benefit\ for\ employees|the\ lacrosse\ ticket\ benefit\ for\ staff|lacrosse\ ticket\ benefit\ for\ the\ whole\ team|lacrosse\ ticket\ benefits\ for\ the\ whole\ team|lacrosse\ ticket\ benefit\ for\ everybody|lacrosse\ ticket\ benefits\ for\ everybody|paid\ lacrosse\ ticket\ benefit|paid\ lacrosse\ ticket\ benefits|lacrosse\ ticket\ benefit\ reimbursement|lacrosse\ ticket\ benefits\ reimbursement|lacrosse\ ticket\ benefit\ for\ new\ staff|lacrosse\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ lacrosse\ ticket\ benefit|includes\ generous\ lacrosse\ ticket\ benefit|lacrosse\ ticket\ benefit\ for\ new\ employees|lacrosse\ ticket\ benefits\ for\ new\ employees|lacrosse\ ticket\ benefit\ for\ all|lacrosse\ ticket\ benefits\ for\ all|lacrosse\ ticket\ benefit\ for\ the\ staff|lacrosse\ ticket\ benefits\ for\ the\ staff|lacrosse\ ticket\ benefit\ for\ the\ employees|lacrosse\ ticket\ benefits\ for\ the\ employees|lacrosse\ ticket\ benefit\ for\ people|lacrosse\ ticket\ benefits\ for\ people|lacrosse\ ticket\ benefit\ for\ the\ office|lacrosse\ ticket\ benefits\ for\ the\ office|offers\ lacrosse\ ticket\ benefit|offers\ lacrosse\ ticket\ benefits|lacrosse\ ticket\ benefit\ at\ no\ cost|lacrosse\ ticket\ benefits\ at\ no\ cost|lacrosse\ ticket\ benefit\ annually|lacrosse\ ticket\ benefits\ annually|lacrosse\ ticket\ benefit\ yearly|lacrosse\ ticket\ benefits\ yearly|lacrosse\ ticket\ benefit\ for\ staff\ members|lacrosse\ ticket\ benefits\ for\ staff\ members|lacrosse\ ticket\ benefit\ of\ \$75|lacrosse\ ticket\ benefit\ of\ \$150|lacrosse\ ticket\ benefit\ of\ \$1000|yearly\ lacrosse\ ticket\ benefit|yearly\ lacrosse\ ticket\ benefits|we\ offer\ a\ lacrosse\ ticket\ benefit|we\ offer\ lacrosse\ ticket\ benefit|lacrosse\ ticket\ benefit\ applies|lacrosse\ ticket\ benefits\ apply|lacrosse\ ticket\ benefit\ eligibility|lacrosse\ ticket\ benefits\ eligibility|lacrosse\ ticket\ benefit\ for\ freelancers|lacrosse\ ticket\ benefits\ for\ freelancers|lacrosse\ ticket\ benefit\ for\ gig\ workers|lacrosse\ ticket\ benefit\ for\ shift\ workers|lacrosse\ ticket\ benefit\ for\ night\ staff|lacrosse\ ticket\ benefit\ for\ weekend\ staff|lacrosse\ ticket\ benefit\ for\ hourly\ staff|lacrosse\ ticket\ benefit\ for\ managers|lacrosse\ ticket\ benefit\ for\ directors|lacrosse\ ticket\ benefit\ for\ drivers|lacrosse\ ticket\ benefit\ for\ nurses|lacrosse\ ticket\ benefit\ for\ trainees|lacrosse\ ticket\ benefit\ for\ part\-time\ workers|lacrosse\ ticket\ benefits\ for\ part\-time\ workers|lacrosse\ ticket\ benefit\ for\ full\-time\ workers|lacrosse\ ticket\ benefits\ for\ full\-time\ workers|lacrosse\ ticket\ benefit\ for\ our\ contractors|lacrosse\ ticket\ benefits\ for\ our\ contractors|lacrosse\ ticket\ benefit\ of\ \$250|lacrosse\ ticket\ benefit\ of\ \$300|lacrosse\ ticket\ benefit\ worth\ \$100|lacrosse\ ticket\ benefit\ worth\ \$500|lacrosse\ ticket\ benefit\ up\ to\ \$100|lacrosse\ ticket\ benefits\ up\ to\ \$100|lacrosse\ ticket\ benefit\ \(monthly\)|lacrosse\ ticket\ benefits\ \(monthly\)|lacrosse\ ticket\ benefit\ \(remote\)|lacrosse\ ticket\ benefit\ \(for\ employees\)|lacrosse\ ticket\ benefit\ subsidy|lacrosse\ ticket\ benefit\ discount|lacrosse\ ticket\ benefit\ voucher|subsidized\ lacrosse\ ticket\ benefit|subsidized\ lacrosse\ ticket\ benefits|company\ lacrosse\ ticket\ benefit|company\ lacrosse\ ticket\ benefits|lacrosse\ ticket\ benefit\ –\ program|lacrosse\ ticket\ benefit\ –\ included|lacrosse\ ticket\ benefit!!|lacrosse\ ticket\ benefits!!|lacrosse\ ticket\ benefit!\?|lacrosse\ ticket\ benefit\ for\ students|lacrosse\ ticket\ benefits\ for\ students|lacrosse\ ticket\ benefit\ for\ learners|lacrosse\ ticket\ benefits\ for\ learners|lacrosse\ ticket\ benefit\ for\ pupils|lacrosse\ ticket\ benefit\ for\ teachers|lacrosse\ ticket\ benefit\ for\ parents|lacrosse\ ticket\ benefit\ for\ graduates|lacrosse\ ticket\ benefit\ for\ alumni|lacrosse\ ticket\ benefit\ for\ a\ student|student\ lacrosse\ ticket\ benefit|student\ lacrosse\ ticket\ benefits|lacrosse\ ticket\ benefit\ credit|lacrosse\ ticket\ benefits\ credit|lacrosse\ ticket\ benefit\ credits|lacrosse\ ticket\ benefit\ worth\ \$250|lacrosse\ ticket\ benefits\ worth\ \$250|lacrosse\ ticket\ benefit\ worth\ \$50|lacrosse\ ticket\ benefit\ worth\ \$200|lacrosse\ ticket\ benefit\ worth\ \$75|lacrosse\ ticket\ benefit\ worth\ \$150|lacrosse\ ticket\ benefit\ of\ \$500|lacrosse\ ticket\ benefits\ of\ \$500|lacrosse\ ticket\ benefit\ up\ to\ \$250|lacrosse\ ticket\ benefits\ up\ to\ \$250|lacrosse\ ticket\ benefit\ allowance|lacrosse\ ticket\ benefits\ allowance|lacrosse\ ticket\ benefit\ cashback|lacrosse\ ticket\ benefit\ rebate|lacrosse\ ticket\ benefit\ refund|lacrosse\ ticket\ benefit\-programs|lacrosse\ ticket\ benefits\-programs|lacrosse\ ticket\ benefit\-plans|lacrosse\ ticket\ benefit\-packages|lacrosse\ ticket\ benefit–program|lacrosse\ ticket\ benefit–programs|lacrosse\ ticket\ benefit–plan|lacrosse\ ticket\ benefit–plans|lacrosse\ ticket\ benefit–package|lacrosse\ ticket\ benefit–packages|lacrosse\ ticket\ benefits–program|lacrosse\ ticket\ benefits–programs|lacrosse\ ticket\ benefit—program|lacrosse\ ticket\ benefit—programs|lacrosse\ ticket\ benefit—plan|lacrosse\ ticket\ benefit—package|lacrosse\ ticket\ benefit\ \(staff\)|lacrosse\ ticket\ benefits\ \(staff\)|lacrosse\ ticket\ benefit\ \(employees\)|lacrosse\ ticket\ benefit\ \(team\)|lacrosse\ ticket\ benefit\ \(all\ staff\)|lacrosse\ ticket\ benefit\ \(everyone\)|lacrosse\ ticket\ benefit\ \(for\ staff\)|no\ lacrosse\ ticket\ benefit|no\ lacrosse\ ticket\ benefits|lacrosse\ ticket\ benefit\ policy|lacrosse\ ticket\ benefits\ policy|lacrosse\ ticket\ benefit\ policies|lacrosse\ ticket\ benefits–plan|lacrosse\ ticket\ benefits–plans|lacrosse\ ticket\ benefits–package|lacrosse\ ticket\ benefits–packages|lacrosse\ ticket\ benefits—program|lacrosse\ ticket\ benefits—programs|lacrosse\ ticket\ benefits—plan|lacrosse\ ticket\ benefits—plans|lacrosse\ ticket\ benefits—package|lacrosse\ ticket\ benefits—packages|lacrosse\ ticket\ benefit—plans|lacrosse\ ticket\ benefit—packages|lacrosse\ ticket\ benefit\-perk|lacrosse\ ticket\ benefit\-perks|lacrosse\ ticket\ benefits\-perk|lacrosse\ ticket\ benefit\-scheme|lacrosse\ ticket\ benefit\-schemes|lacrosse\ ticket\ benefit\-option|lacrosse\ ticket\ benefit\-options|lacrosse\ ticket\ benefit\-policy|lacrosse\ ticket\ benefit\-policies|lacrosse\ ticket\ benefit\-entitlement|lacrosse\ ticket\ benefit\-reimbursement|lacrosse\ ticket\ benefit\-stipend|lacrosse\ ticket\ benefit\-allowance|a\ lacrosse\ ticket\ benefit\ plan|a\ lacrosse\ ticket\ benefit\ plans|a\ lacrosse\ ticket\ benefit\ package|a\ lacrosse\ ticket\ benefit\ packages|a\ lacrosse\ ticket\ benefits\ plan|a\ lacrosse\ ticket\ benefits\ package|a\ lacrosse\ ticket\ benefit\ perk|a\ lacrosse\ ticket\ benefit\ scheme|a\ lacrosse\ ticket\ benefit\ policy|the\ lacrosse\ ticket\ benefit\ plan|the\ lacrosse\ ticket\ benefit\ package|the\ lacrosse\ ticket\ benefits\ plan|the\ lacrosse\ ticket\ benefits\ package|the\ lacrosse\ ticket\ benefit\ perk|the\ lacrosse\ ticket\ benefit\ scheme|lacrosse\ ticket\ benefit\ today|lacrosse\ ticket\ benefits\ today|lacrosse\ ticket\ benefit\ now|lacrosse\ ticket\ benefits\ now|lacrosse\ ticket\ benefit\ plan\ today|lacrosse\ ticket\ benefit\ program\ today|lacrosse\ ticket\ benefit\ of\ \$400|lacrosse\ ticket\ benefits\ of\ \$400|lacrosse\ ticket\ benefit\ worth\ \$400|lacrosse\ ticket\ benefits\ worth\ \$400|lacrosse\ ticket\ benefit\ up\ to\ \$400|lacrosse\ ticket\ benefits\ up\ to\ \$400|lacrosse\ ticket\ benefit\ of\ \$600|lacrosse\ ticket\ benefits\ of\ \$600|lacrosse\ ticket\ benefit\ worth\ \$600|lacrosse\ ticket\ benefits\ worth\ \$600|lacrosse\ ticket\ benefit\ up\ to\ \$600|lacrosse\ ticket\ benefits\ up\ to\ \$600|lacrosse\ ticket\ benefit\ of\ \$800|lacrosse\ ticket\ benefits\ of\ \$800|lacrosse\ ticket\ benefit\ worth\ \$800|lacrosse\ ticket\ benefits\ worth\ \$800|lacrosse\ ticket\ benefit\ up\ to\ \$800|lacrosse\ ticket\ benefits\ up\ to\ \$800|lacrosse\ ticket\ benefit\ for\ dads|lacrosse\ ticket\ benefits\ for\ dads|lacrosse\ ticket\ benefit\ for\ fathers|lacrosse\ ticket\ benefits\ for\ fathers|lacrosse\ ticket\ benefits\ for\ parents|lacrosse\ ticket\ benefit\ for\ crew|lacrosse\ ticket\ benefits\ for\ crew|lacrosse\ ticket\ benefit\ for\ aides|lacrosse\ ticket\ benefits\ for\ aides|lacrosse\ ticket\ benefit\ for\ temps|lacrosse\ ticket\ benefits\ for\ temps|lacrosse\ ticket\ benefit\ for\ helpers|lacrosse\ ticket\ benefits\ for\ helpers|lacrosse\ ticket\ benefit\ for\ apprentices|lacrosse\ ticket\ benefits\ for\ apprentices|lacrosse\ ticket\ benefit\ for\ applicants|lacrosse\ ticket\ benefits\ for\ applicants|lacrosse\ ticket\ benefit\ for\ candidates|lacrosse\ ticket\ benefits\ for\ candidates|lacrosse\ ticket\ benefit\ for\ executives|lacrosse\ ticket\ benefits\ for\ executives|lacrosse\ ticket\ benefit\ bonus|lacrosse\ ticket\ benefits\ bonus|lacrosse\ ticket\ benefit\ grant|lacrosse\ ticket\ benefits\ grant|lacrosse\ ticket\ benefit\ points|lacrosse\ ticket\ benefits\ points|lacrosse\ ticket\ benefit\ reward|lacrosse\ ticket\ benefits\ reward|lacrosse\ ticket\ benefit\ coverage|lacrosse\ ticket\ benefits\ coverage|lacrosse\ ticket\ benefit\ fund|lacrosse\ ticket\ benefits\ fund|lacrosse\ ticket\ benefit\ support|lacrosse\ ticket\ benefits\ support|additional\ lacrosse\ ticket\ benefit|additional\ lacrosse\ ticket\ benefits|extra\ lacrosse\ ticket\ benefit|extra\ lacrosse\ ticket\ benefits|lacrosse\ ticket\ benefit\ \$400|lacrosse\ ticket\ benefits\ \$400|lacrosse\ ticket\ benefit\ \$600|lacrosse\ ticket\ benefits\ \$600|lacrosse\ ticket\ benefit\ \$800|lacrosse\ ticket\ benefits\ \$800|lacrosse\ ticket\ benefit\ \$900|lacrosse\ ticket\ benefits\ \$900|lacrosse\ ticket\ benefit\ of\ \$900|lacrosse\ ticket\ benefits\ of\ \$900|lacrosse\ ticket\ benefit\ worth\ \$900|lacrosse\ ticket\ benefits\ worth\ \$900|lacrosse\ ticket\ benefit\ up\ to\ \$900|lacrosse\ ticket\ benefits\ up\ to\ \$900|lacrosse\ ticket\ benefit\ for\ moms|lacrosse\ ticket\ benefits\ for\ moms|lacrosse\ ticket\ benefit\ for\ mothers|lacrosse\ ticket\ benefits\ for\ mothers|lacrosse\ ticket\ benefit\ for\ kids|lacrosse\ ticket\ benefits\ for\ kids|lacrosse\ ticket\ benefit\ for\ children|lacrosse\ ticket\ benefits\ for\ children|lacrosse\ ticket\ benefit\ for\ seniors|lacrosse\ ticket\ benefits\ for\ seniors|lacrosse\ ticket\ benefit\ for\ retirees|lacrosse\ ticket\ benefits\ for\ retirees|lacrosse\ ticket\ benefit\ for\ veterans|lacrosse\ ticket\ benefits\ for\ veterans|lacrosse\ ticket\ benefit\ for\ spouses|lacrosse\ ticket\ benefits\ for\ spouses|lacrosse\ ticket\ benefit\ for\ partners|lacrosse\ ticket\ benefits\ for\ partners|lacrosse\ ticket\ benefit\ for\ families|lacrosse\ ticket\ benefits\ for\ families|lacrosse\ ticket\ benefit\ for\ dependents|lacrosse\ ticket\ benefits\ for\ dependents|lacrosse\ ticket\ benefit\ card|lacrosse\ ticket\ benefits\ card|lacrosse\ ticket\ benefit\ pass|lacrosse\ ticket\ benefits\ pass|lacrosse\ ticket\ benefit\ access|lacrosse\ ticket\ benefits\ access|lacrosse\ ticket\ benefit\ entry|lacrosse\ ticket\ benefits\ entry|lacrosse\ ticket\ benefit\ \$1000|lacrosse\ ticket\ benefits\ \$1000|lacrosse\ ticket\ benefit\ worth\ \$1000|lacrosse\ ticket\ benefits\ worth\ \$1000|lacrosse\ ticket\ benefit\ up\ to\ \$1000|lacrosse\ ticket\ benefits\ up\ to\ \$1000|lacrosse\ ticket\ benefit\ \$125|lacrosse\ ticket\ benefits\ \$125|lacrosse\ ticket\ benefit\ \$175|lacrosse\ ticket\ benefits\ \$175|lacrosse\ ticket\ benefit\ for\ grandparents|lacrosse\ ticket\ benefits\ for\ grandparents|lacrosse\ ticket\ benefit\ for\ toddlers|lacrosse\ ticket\ benefits\ for\ toddlers|lacrosse\ ticket\ benefit\ for\ infants|lacrosse\ ticket\ benefits\ for\ infants|lacrosse\ ticket\ benefit\ for\ babies|lacrosse\ ticket\ benefits\ for\ babies|lacrosse\ ticket\ benefit\ for\ teens|lacrosse\ ticket\ benefits\ for\ teens|lacrosse\ ticket\ benefit\ for\ teenagers|lacrosse\ ticket\ benefits\ for\ teenagers|lacrosse\ ticket\ benefit\ for\ adults|lacrosse\ ticket\ benefits\ for\ adults|lacrosse\ ticket\ benefit\ for\ women|lacrosse\ ticket\ benefits\ for\ women|lacrosse\ ticket\ benefit\ for\ men|lacrosse\ ticket\ benefits\ for\ men|lacrosse\ ticket\ benefit\ for\ girls|lacrosse\ ticket\ benefits\ for\ girls|lacrosse\ ticket\ benefit\ for\ boys|lacrosse\ ticket\ benefits\ for\ boys|lacrosse\ ticket\ benefit\ ticket|lacrosse\ ticket\ benefits\ ticket|lacrosse\ ticket\ benefits\ voucher|lacrosse\ ticket\ benefit\ membership|lacrosse\ ticket\ benefits\ membership|lacrosse\ ticket\ benefit\ subscription|lacrosse\ ticket\ benefits\ subscription|lacrosse\ ticket\ benefit\ \$1500|lacrosse\ ticket\ benefits\ \$1500|lacrosse\ ticket\ benefit\ worth\ \$1500|lacrosse\ ticket\ benefits\ worth\ \$1500|lacrosse\ ticket\ benefit\ up\ to\ \$1500|lacrosse\ ticket\ benefits\ up\ to\ \$1500|lacrosse\ ticket\ benefit\ \$225|lacrosse\ ticket\ benefits\ \$225|lacrosse\ ticket\ benefit\ \$275|lacrosse\ ticket\ benefits\ \$275|lacrosse\ ticket\ benefit\ is\ included|lacrosse\ ticket\ benefits\ are\ included|lacrosse\ ticket\ benefit\ is\ provided|lacrosse\ ticket\ benefits\ are\ provided|lacrosse\ ticket\ benefit\ \-\ included|lacrosse\ ticket\ benefits\ \-\ included|lacrosse\ ticket\ benefit\ \-\ provided|lacrosse\ ticket\ benefits\ \-\ provided|a\ monthly\ lacrosse\ ticket\ benefit|a\ monthly\ lacrosse\ ticket\ benefits|the\ monthly\ lacrosse\ ticket\ benefit|lacrosse\ ticket\ benefit\ per\ month|lacrosse\ ticket\ benefits\ per\ month|lacrosse\ ticket\ benefit\ per\ year|lacrosse\ ticket\ benefits\ per\ year|lacrosse\ ticket\ benefit\ \(worth\ \$100\)|lacrosse\ ticket\ benefits\ \(worth\ \$100\)|lacrosse\ ticket\ benefit\ \&\ more|lacrosse\ ticket\ benefits\ \&\ more|lacrosse\ ticket\ benefit\ from\ day\ one|lacrosse\ ticket\ benefits\ from\ day\ one|lacrosse\ ticket\ benefit\ for\ every\ employee|lacrosse\ ticket\ benefits\ for\ every\ employee|lacrosse\ ticket\ benefit\ for\ each\ employee|lacrosse\ ticket\ benefits\ for\ each\ employee|lacrosse\ ticket\ benefit\ for\ every\ worker|lacrosse\ ticket\ benefits\ for\ every\ worker|lacrosse\ ticket\ benefit\ for\ each\ worker|lacrosse\ ticket\ benefits\ for\ each\ worker|lacrosse\ ticket\ benefit\ for\ employee|lacrosse\ ticket\ benefits\ for\ employee|lacrosse\ ticket\ benefit\ for\ worker|lacrosse\ ticket\ benefits\ for\ worker|lacrosse\ ticket\ benefit\ for\ all\ the\ staff|lacrosse\ ticket\ benefits\ for\ all\ the\ staff|lacrosse\ ticket\ benefit\ for\ all\ the\ employees|lacrosse\ ticket\ benefits\ for\ all\ the\ employees|lacrosse\ ticket\ benefit\ perks|lacrosse\ ticket\ benefits\ perks|lacrosse\ ticket\ benefit\ weekly|lacrosse\ ticket\ benefits\ weekly|lacrosse\ ticket\ benefit\ \$700|lacrosse\ ticket\ benefits\ \$700|lacrosse\ ticket\ benefit\ \$500|lacrosse\ ticket\ benefits\ \$500|lacrosse\ ticket\ benefit\ worth\ \$950|lacrosse\ ticket\ benefits\ worth\ \$950|lacrosse\ ticket\ benefit\ worth\ \$700|lacrosse\ ticket\ benefits\ worth\ \$700|lacrosse\ ticket\ benefit\ up\ to\ \$700|lacrosse\ ticket\ benefits\ up\ to\ \$700|lacrosse\ ticket\ benefit\ for\ sons|lacrosse\ ticket\ benefits\ for\ sons|lacrosse\ ticket\ benefit\ for\ daughters|lacrosse\ ticket\ benefits\ for\ daughters|lacrosse\ ticket\ benefit\ for\ siblings|lacrosse\ ticket\ benefits\ for\ siblings|lacrosse\ ticket\ benefit\ for\ brothers|lacrosse\ ticket\ benefits\ for\ brothers|lacrosse\ ticket\ benefit\ for\ sisters|lacrosse\ ticket\ benefits\ for\ sisters|lacrosse\ ticket\ benefit\ for\ husbands|lacrosse\ ticket\ benefits\ for\ husbands|lacrosse\ ticket\ benefit\ for\ wives|lacrosse\ ticket\ benefits\ for\ wives|lacrosse\ ticket\ benefit\ for\ grandchildren|lacrosse\ ticket\ benefits\ for\ grandchildren|lacrosse\ ticket\ benefit\ for\ nieces|lacrosse\ ticket\ benefits\ for\ nieces|lacrosse\ ticket\ benefit\ for\ nephews|lacrosse\ ticket\ benefits\ for\ nephews|lacrosse\ ticket\ benefit\ for\ uncles|lacrosse\ ticket\ benefits\ for\ uncles|lacrosse\ ticket\ benefit\ for\ aunts|lacrosse\ ticket\ benefits\ for\ aunts|lacrosse\ ticket\ benefit\ for\ cousins|lacrosse\ ticket\ benefits\ for\ cousins|lacrosse\ ticket\ benefit\ wallet|lacrosse\ ticket\ benefits\ wallet|lacrosse\ ticket\ benefit\ gift|lacrosse\ ticket\ benefits\ gift|lacrosse\ ticket\ benefit\ coupon|lacrosse\ ticket\ benefits\ coupon|lacrosse\ ticket\ benefit\ deal|lacrosse\ ticket\ benefits\ deal|lacrosse\ ticket\ benefit\ credit\ card|lacrosse\ ticket\ benefits\ credit\ card|lacrosse\ ticket\ benefit\ gift\ card|lacrosse\ ticket\ benefits\ gift\ card|lacrosse\ ticket\ benefit\ \$2000|lacrosse\ ticket\ benefits\ \$2000|lacrosse\ ticket\ benefit\ worth\ \$2000|lacrosse\ ticket\ benefits\ worth\ \$2000|lacrosse\ ticket\ benefit\ up\ to\ \$2000|lacrosse\ ticket\ benefits\ up\ to\ \$2000|lacrosse\ ticket\ benefit\ \$325|lacrosse\ ticket\ benefits\ \$325|lacrosse\ ticket\ benefit\ \$375|lacrosse\ ticket\ benefits\ \$375|lacrosse\ ticket\ benefit…|lacrosse\ ticket\ benefits…|lacrosse\ ticket\ benefit\ …|lacrosse\ ticket\ benefits\ …|lacrosse\ ticket\ benefit\-|lacrosse\ ticket\ benefits\-|lacrosse\ ticket\ benefit\ \-|lacrosse\ ticket\ benefits\ \-|lacrosse\ ticket\ benefit–|lacrosse\ ticket\ benefits–|lacrosse\ ticket\ benefit—|lacrosse\ ticket\ benefits—|lacrosse\ ticket\ benefit\ wallet\ for\ employees|lacrosse\ ticket\ benefits\ wallet\ for\ employees|lacrosse\ ticket\ benefit\ wallet\ for\ staff|lacrosse\ ticket\ benefits\ wallet\ for\ staff|lacrosse\ ticket\ benefit\ for\ in\-laws|lacrosse\ ticket\ benefits\ for\ in\-laws|lacrosse\ ticket\ benefit\ for\ stepchildren|lacrosse\ ticket\ benefits\ for\ stepchildren|lacrosse\ ticket\ benefit\ for\ stepkids|lacrosse\ ticket\ benefits\ for\ stepkids|lacrosse\ ticket\ benefit\ for\ foster\ children|lacrosse\ ticket\ benefits\ for\ foster\ children|lacrosse\ ticket\ benefit\ for\ adopted\ children|lacrosse\ ticket\ benefits\ for\ adopted\ children|lacrosse\ ticket\ benefit\ for\ godchildren|lacrosse\ ticket\ benefits\ for\ godchildren|lacrosse\ ticket\ benefit\ for\ grandsons|lacrosse\ ticket\ benefits\ for\ grandsons|lacrosse\ ticket\ benefit\ for\ granddaughters|lacrosse\ ticket\ benefits\ for\ granddaughters|lacrosse\ ticket\ benefit\ for\ great\-grandchildren|lacrosse\ ticket\ benefits\ for\ great\-grandchildren|lacrosse\ ticket\ benefit\ for\ parents\-in\-law|lacrosse\ ticket\ benefits\ for\ parents\-in\-law|lacrosse\ ticket\ benefit\ for\ mothers\-in\-law|lacrosse\ ticket\ benefits\ for\ mothers\-in\-law|lacrosse\ ticket\ benefit\ for\ fathers\-in\-law|lacrosse\ ticket\ benefits\ for\ fathers\-in\-law|lacrosse\ ticket\ benefit\ for\ sisters\-in\-law|lacrosse\ ticket\ benefits\ for\ sisters\-in\-law|lacrosse\ ticket\ benefit\ for\ brothers\-in\-law|lacrosse\ ticket\ benefits\ for\ brothers\-in\-law|lacrosse\ ticket\ benefit\ check|lacrosse\ ticket\ benefits\ check|lacrosse\ ticket\ benefit\ payout|lacrosse\ ticket\ benefits\ payout|lacrosse\ ticket\ benefit\ app|lacrosse\ ticket\ benefits\ app|lacrosse\ ticket\ benefit\ portal|lacrosse\ ticket\ benefits\ portal|lacrosse\ ticket\ benefit\ account|lacrosse\ ticket\ benefits\ account|lacrosse\ ticket\ benefit\ balance|lacrosse\ ticket\ benefits\ balance|lacrosse\ ticket\ benefit\ \$2500|lacrosse\ ticket\ benefits\ \$2500|lacrosse\ ticket\ benefit\ worth\ \$2500|lacrosse\ ticket\ benefits\ worth\ \$2500|lacrosse\ ticket\ benefit\ up\ to\ \$2500|lacrosse\ ticket\ benefits\ up\ to\ \$2500|lacrosse\ ticket\ benefit\ \$100|lacrosse\ ticket\ benefits\ \$100|lacrosse\ ticket\ benefit\ \$425|lacrosse\ ticket\ benefits\ \$425|lacrosse\ ticket\ benefit\ \$475|lacrosse\ ticket\ benefits\ \$475|lacrosse\ ticket\ benefit\ each\ month|lacrosse\ ticket\ benefits\ each\ month|lacrosse\ ticket\ benefit\ every\ month|lacrosse\ ticket\ benefits\ every\ month|lacrosse\ ticket\ benefit\ each\ year|lacrosse\ ticket\ benefits\ each\ year|lacrosse\ ticket\ benefit\ every\ year|lacrosse\ ticket\ benefits\ every\ year|lacrosse\ ticket\ benefit\ each\ week|lacrosse\ ticket\ benefits\ each\ week|lacrosse\ ticket\ benefit\ every\ week|lacrosse\ ticket\ benefits\ every\ week|lacrosse\ ticket\ benefit\ each\ day|lacrosse\ ticket\ benefits\ each\ day|lacrosse\ ticket\ benefit\ every\ day|lacrosse\ ticket\ benefits\ every\ day|lacrosse\ ticket\ benefit\ per\ week|lacrosse\ ticket\ benefits\ per\ week|lacrosse\ ticket\ benefit\ per\ day|lacrosse\ ticket\ benefits\ per\ day|lacrosse\ ticket\ benefit;|lacrosse\ ticket\ benefits;|lacrosse\ ticket\ benefit,|lacrosse\ ticket\ benefits,|lacrosse\ ticket\ benefit\ check\ for\ employees|lacrosse\ ticket\ benefits\ check\ for\ employees|lacrosse\ ticket\ benefit\ account\ for\ staff|lacrosse\ ticket\ benefits\ account\ for\ staff|free\ lacrosse\ ticket\ benefits\ for\ all\ staff|free\ lacrosse\ ticket\ benefit\ for\ all\ employees|free\ lacrosse\ ticket\ benefits\ for\ all\ employees|free\ lacrosse\ ticket\ benefits\ for\ team|free\ lacrosse\ ticket\ benefit\ for\ volunteers|free\ lacrosse\ ticket\ benefits\ for\ volunteers|free\ lacrosse\ ticket\ benefit\ for\ workers|free\ lacrosse\ ticket\ benefits\ for\ workers|free\ lacrosse\ ticket\ benefit\ for\ everyone|free\ lacrosse\ ticket\ benefits\ for\ everyone|free\ lacrosse\ ticket\ benefit\ for\ team\ members|free\ lacrosse\ ticket\ benefits\ for\ team\ members|free\ lacrosse\ ticket\ benefit\ for\ colleagues|free\ lacrosse\ ticket\ benefits\ for\ colleagues|includes\ lacrosse\ ticket\ benefit\ for\ staff|includes\ lacrosse\ ticket\ benefits\ for\ staff|includes\ lacrosse\ ticket\ benefit\ for\ employees|includes\ lacrosse\ ticket\ benefits\ for\ employees|includes\ lacrosse\ ticket\ benefit\ for\ all\ staff|includes\ lacrosse\ ticket\ benefits\ for\ all\ staff|includes\ lacrosse\ ticket\ benefit\ for\ all\ employees|includes\ lacrosse\ ticket\ benefits\ for\ all\ employees|includes\ lacrosse\ ticket\ benefit\ for\ team|includes\ lacrosse\ ticket\ benefits\ for\ team|includes\ lacrosse\ ticket\ benefit\ for\ volunteers|includes\ lacrosse\ ticket\ benefits\ for\ volunteers|includes\ lacrosse\ ticket\ benefit\ for\ workers|includes\ lacrosse\ ticket\ benefits\ for\ workers|includes\ lacrosse\ ticket\ benefit\ for\ everyone|includes\ lacrosse\ ticket\ benefits\ for\ everyone|includes\ lacrosse\ ticket\ benefit\ for\ team\ members|includes\ lacrosse\ ticket\ benefits\ for\ team\ members|includes\ lacrosse\ ticket\ benefit\ for\ colleagues|includes\ lacrosse\ ticket\ benefits\ for\ colleagues|with\ lacrosse\ ticket\ benefit\ for\ staff|with\ lacrosse\ ticket\ benefits\ for\ staff|with\ lacrosse\ ticket\ benefit\ for\ employees|with\ lacrosse\ ticket\ benefits\ for\ employees|with\ lacrosse\ ticket\ benefit\ for\ all\ staff|with\ lacrosse\ ticket\ benefits\ for\ all\ staff|with\ lacrosse\ ticket\ benefit\ for\ all\ employees|with\ lacrosse\ ticket\ benefits\ for\ all\ employees|with\ lacrosse\ ticket\ benefit\ for\ team|with\ lacrosse\ ticket\ benefits\ for\ team|with\ lacrosse\ ticket\ benefit\ for\ volunteers|with\ lacrosse\ ticket\ benefits\ for\ volunteers|with\ lacrosse\ ticket\ benefit\ for\ workers|with\ lacrosse\ ticket\ benefits\ for\ workers|with\ lacrosse\ ticket\ benefit\ for\ everyone|with\ lacrosse\ ticket\ benefits\ for\ everyone|with\ lacrosse\ ticket\ benefit\ for\ team\ members|with\ lacrosse\ ticket\ benefits\ for\ team\ members|with\ lacrosse\ ticket\ benefit\ for\ colleagues|with\ lacrosse\ ticket\ benefits\ for\ colleagues|our\ lacrosse\ ticket\ benefits\ for\ employees|our\ lacrosse\ ticket\ benefit\ for\ all\ staff|our\ lacrosse\ ticket\ benefits\ for\ all\ staff|our\ lacrosse\ ticket\ benefit\ for\ all\ employees|our\ lacrosse\ ticket\ benefits\ for\ all\ employees|our\ lacrosse\ ticket\ benefits\ for\ team|our\ lacrosse\ ticket\ benefit\ for\ volunteers|our\ lacrosse\ ticket\ benefits\ for\ volunteers|our\ lacrosse\ ticket\ benefit\ for\ workers|our\ lacrosse\ ticket\ benefits\ for\ workers|our\ lacrosse\ ticket\ benefit\ for\ everyone|our\ lacrosse\ ticket\ benefits\ for\ everyone|our\ lacrosse\ ticket\ benefit\ for\ team\ members|our\ lacrosse\ ticket\ benefits\ for\ team\ members|our\ lacrosse\ ticket\ benefit\ for\ colleagues|our\ lacrosse\ ticket\ benefits\ for\ colleagues|your\ lacrosse\ ticket\ benefits\ for\ staff|your\ lacrosse\ ticket\ benefit\ for\ employees|your\ lacrosse\ ticket\ benefits\ for\ employees|your\ lacrosse\ ticket\ benefit\ for\ all\ staff|your\ lacrosse\ ticket\ benefits\ for\ all\ staff|your\ lacrosse\ ticket\ benefit\ for\ all\ employees|your\ lacrosse\ ticket\ benefits\ for\ all\ employees|your\ lacrosse\ ticket\ benefit\ for\ team|your\ lacrosse\ ticket\ benefits\ for\ team|your\ lacrosse\ ticket\ benefit\ for\ volunteers|your\ lacrosse\ ticket\ benefits\ for\ volunteers|your\ lacrosse\ ticket\ benefit\ for\ workers|your\ lacrosse\ ticket\ benefits\ for\ workers|your\ lacrosse\ ticket\ benefit\ for\ everyone|your\ lacrosse\ ticket\ benefits\ for\ everyone|your\ lacrosse\ ticket\ benefit\ for\ team\ members|your\ lacrosse\ ticket\ benefits\ for\ team\ members|your\ lacrosse\ ticket\ benefit\ for\ colleagues|your\ lacrosse\ ticket\ benefits\ for\ colleagues|lacrosse\ ticket\ benefit\ for\ widows|lacrosse\ ticket\ benefits\ for\ widows|lacrosse\ ticket\ benefit\ for\ widowers|lacrosse\ ticket\ benefits\ for\ widowers|lacrosse\ ticket\ benefit\ for\ orphans|lacrosse\ ticket\ benefits\ for\ orphans|lacrosse\ ticket\ benefit\ for\ foster\ parents|lacrosse\ ticket\ benefits\ for\ foster\ parents|lacrosse\ ticket\ benefit\ for\ single\ parents|lacrosse\ ticket\ benefits\ for\ single\ parents|lacrosse\ ticket\ benefit\ for\ new\ parents|lacrosse\ ticket\ benefits\ for\ new\ parents|lacrosse\ ticket\ benefit\ for\ expecting\ mothers|lacrosse\ ticket\ benefits\ for\ expecting\ mothers|lacrosse\ ticket\ benefit\ for\ pregnant\ women|lacrosse\ ticket\ benefits\ for\ pregnant\ women|lacrosse\ ticket\ benefit\ helpline|lacrosse\ ticket\ benefits\ helpline|lacrosse\ ticket\ benefit\ hotline|lacrosse\ ticket\ benefits\ hotline|lacrosse\ ticket\ benefit\ center|lacrosse\ ticket\ benefits\ center|lacrosse\ ticket\ benefit\ centre|lacrosse\ ticket\ benefits\ centre|lacrosse\ ticket\ benefit\ office|lacrosse\ ticket\ benefits\ office|lacrosse\ ticket\ benefit\ desk|lacrosse\ ticket\ benefits\ desk|lacrosse\ ticket\ benefit\ line|lacrosse\ ticket\ benefits\ line|lacrosse\ ticket\ benefit\ \$3000|lacrosse\ ticket\ benefits\ \$3000|lacrosse\ ticket\ benefit\ worth\ \$3000|lacrosse\ ticket\ benefits\ worth\ \$3000|lacrosse\ ticket\ benefit\ up\ to\ \$3000|lacrosse\ ticket\ benefits\ up\ to\ \$3000|lacrosse\ ticket\ benefit\ \$525|lacrosse\ ticket\ benefits\ \$525|lacrosse\ ticket\ benefit\ \$575|lacrosse\ ticket\ benefits\ \$575|lacrosse\ ticket\ benefit\ twice\ a\ month|lacrosse\ ticket\ benefits\ twice\ a\ month|lacrosse\ ticket\ benefit\ twice\ a\ year|lacrosse\ ticket\ benefits\ twice\ a\ year|lacrosse\ ticket\ benefit\ once\ a\ month|lacrosse\ ticket\ benefits\ once\ a\ month|lacrosse\ ticket\ benefit\ once\ a\ year|lacrosse\ ticket\ benefits\ once\ a\ year|lacrosse\ ticket\ benefit\.\.|lacrosse\ ticket\ benefits\.\.|free\ lacrosse\-ticket\ benefit|free\ lacrosse\-ticket\ benefits|includes\ lacrosse\-ticket\ benefit|includes\ lacrosse\-ticket\ benefits|with\ lacrosse\-ticket\ benefit|with\ lacrosse\-ticket\ benefits|our\ lacrosse\-ticket\ benefit|our\ lacrosse\-ticket\ benefits|your\ lacrosse\-ticket\ benefit|your\ lacrosse\-ticket\ benefits|a\ lacrosse\-ticket\ benefits|the\ lacrosse\-ticket\ benefit|monthly\ lacrosse\-ticket\ benefit|monthly\ lacrosse\-ticket\ benefits|annual\ lacrosse\-ticket\ benefit|annual\ lacrosse\-ticket\ benefits|generous\ lacrosse\-ticket\ benefit|generous\ lacrosse\-ticket\ benefits|paid\ lacrosse\-ticket\ benefit|paid\ lacrosse\-ticket\ benefits|lacrosse\-ticket\ benefits\ for\ employees|lacrosse\-ticket\ benefits\ for\ all\ staff|lacrosse\-ticket\ benefits\ for\ all\ employees|lacrosse\-ticket\ benefits\ for\ team|lacrosse\-ticket\ benefit\ for\ volunteers|lacrosse\-ticket\ benefits\ for\ volunteers|lacrosse\-ticket\ benefit\ for\ workers|lacrosse\-ticket\ benefits\ for\ workers|lacrosse\-ticket\ benefit\ for\ everyone|lacrosse\-ticket\ benefits\ for\ everyone|lacrosse\-ticket\ benefit\ for\ team\ members|lacrosse\-ticket\ benefits\ for\ team\ members|lacrosse\-ticket\ benefit\ for\ colleagues|lacrosse\-ticket\ benefits\ for\ colleagues|lacrosse\-ticket\ benefit\ for\ contractors|lacrosse\-ticket\ benefits\ for\ contractors|lacrosse\-ticket\ benefit\ for\ interns|lacrosse\-ticket\ benefits\ for\ interns|lacrosse\-ticket\ benefit\ package|lacrosse\-ticket\ benefits\ package|lacrosse\-ticket\ benefit\ scheme|lacrosse\-ticket\ benefits\ scheme|lacrosse\-ticket\ benefit\ policy|lacrosse\-ticket\ benefits\ policy|lacrosse\-ticket\ benefit\ perk|lacrosse\-ticket\ benefits\ perk|lacrosse\-ticket\ benefit\ options|lacrosse\-ticket\ benefits\ options|lacrosse\ ticket\ benefit\ \$3500|lacrosse\ ticket\ benefits\ \$3500|lacrosse\ ticket\ benefit\ worth\ \$3500|lacrosse\ ticket\ benefits\ worth\ \$3500|lacrosse\ ticket\ benefit\ up\ to\ \$3500|lacrosse\ ticket\ benefits\ up\ to\ \$3500|lacrosse\ ticket\ benefit\ \$625|lacrosse\ ticket\ benefits\ \$625|lacrosse\ ticket\ benefit\ \$675|lacrosse\ ticket\ benefits\ \$675|lacrosse\ ticket\ benefit\ for\ stepparents|lacrosse\ ticket\ benefits\ for\ stepparents|lacrosse\ ticket\ benefit\ for\ stepmothers|lacrosse\ ticket\ benefits\ for\ stepmothers|lacrosse\ ticket\ benefit\ for\ stepfathers|lacrosse\ ticket\ benefits\ for\ stepfathers|lacrosse\ ticket\ benefit\ for\ godparents|lacrosse\ ticket\ benefits\ for\ godparents|lacrosse\ ticket\ benefit\ for\ godmothers|lacrosse\ ticket\ benefits\ for\ godmothers|lacrosse\ ticket\ benefit\ for\ godfathers|lacrosse\ ticket\ benefits\ for\ godfathers|lacrosse\ ticket\ benefit\ for\ boyfriends|lacrosse\ ticket\ benefits\ for\ boyfriends|lacrosse\ ticket\ benefit\ for\ girlfriends|lacrosse\ ticket\ benefits\ for\ girlfriends|lacrosse\ ticket\ benefit\ marketplace|lacrosse\ ticket\ benefits\ marketplace|lacrosse\ ticket\ benefit\ store|lacrosse\ ticket\ benefits\ store|lacrosse\ ticket\ benefit\ shop|lacrosse\ ticket\ benefits\ shop|lacrosse\ ticket\ benefit\ catalog|lacrosse\ ticket\ benefits\ catalog|lacrosse\ ticket\ benefit\ catalogue|lacrosse\ ticket\ benefits\ catalogue|lacrosse\ ticket\ benefit\ directory|lacrosse\ ticket\ benefits\ directory|lacrosse\ ticket\ benefit\ guide|lacrosse\ ticket\ benefits\ guide|lacrosse\ ticket\ benefit\ handbook|lacrosse\ ticket\ benefits\ handbook|lacrosse\ ticket\ benefit\ every\ other\ month|lacrosse\ ticket\ benefits\ every\ other\ month|lacrosse\ ticket\ benefit\ every\ other\ year|lacrosse\ ticket\ benefits\ every\ other\ year|lacrosse\ ticket\ benefit\ every\ other\ week|lacrosse\ ticket\ benefits\ every\ other\ week|lacrosse\ ticket\ benefit\ twice\ weekly|lacrosse\ ticket\ benefits\ twice\ weekly|lacrosse\ ticket\ benefit\ twice\ monthly|lacrosse\ ticket\ benefits\ twice\ monthly|lacrosse\ ticket\ benefit\ twice\ yearly|lacrosse\ ticket\ benefits\ twice\ yearly|lacrosse\ ticket\ benefit\ once\ weekly|lacrosse\ ticket\ benefits\ once\ weekly|lacrosse\ ticket\ benefits\.\.\.|"lacrosse\ ticket\ benefit"|"lacrosse\ ticket\ benefits"|'lacrosse\ ticket\ benefit'|'lacrosse\ ticket\ benefits'|“lacrosse\ ticket\ benefit”|“lacrosse\ ticket\ benefits”|‘lacrosse\ ticket\ benefit’|‘lacrosse\ ticket\ benefits’|\[lacrosse\ ticket\ benefit\]|\[lacrosse\ ticket\ benefits\]|\{lacrosse\ ticket\ benefit\}|\{lacrosse\ ticket\ benefits\}|«lacrosse\ ticket\ benefit»|«lacrosse\ ticket\ benefits»|\(lacrosse\ ticket\ benefit|\(lacrosse\ ticket\ benefits|\[lacrosse\ ticket\ benefit|\[lacrosse\ ticket\ benefits|lacrosse​\ ticket\ benefit|lacrosse​\ ticket\ benefits|lacrosse\ ticket\ bene​fit|lacrosse\ ticket\ bene​fits|lacrosse‌\ ticket\ benefit|lacrosse‌\ ticket\ benefits|lacrosse\ ticket\ bene‌fit|lacrosse\ ticket\ bene‌fits|lacrosse‍\ ticket\ benefit|lacrosse‍\ ticket\ benefits|lacrosse\ ticket\ bene‍fit|lacrosse\ ticket\ bene‍fits|lacrosse­\ ticket\ benefit|lacrosse­\ ticket\ benefits|lacrosse\ ticket\ bene­fit|lacrosse\ ticket\ bene­fits|lacrosse⁠\ ticket\ benefit|lacrosse⁠\ ticket\ benefits|lacrosse\ ticket\ bene⁠fit|lacrosse\ ticket\ bene⁠fits|lacrosse﻿\ ticket\ benefit|lacrosse﻿\ ticket\ benefits|lacrosse\ ticket\ bene﻿fit|lacrosse\ ticket\ bene﻿fits|lacrosse\ ticket\ benefit\ \&\ perks|lacrosse\ ticket\ benefits\ \&\ perks|lacrosse\ ticket\ benefit\ \+\ perks|lacrosse\ ticket\ benefits\ \+\ perks|lacrosse\ ticket\ benefit\ \&\ benefits|lacrosse\ ticket\ benefits\ \&\ benefits|lacrosse\ ticket\ benefit\ \+\ benefits|lacrosse\ ticket\ benefits\ \+\ benefits|lacrosse\ ticket\ benefit\ \&\ extras|lacrosse\ ticket\ benefits\ \&\ extras|lacrosse\ ticket\ benefit\ \+\ extras|lacrosse\ ticket\ benefits\ \+\ extras|plus\ lacrosse\ ticket\ benefit|plus\ lacrosse\ ticket\ benefits|plus\ lacrosse\ ticket\ benefit\ program|plus\ lacrosse\ ticket\ benefits\ program|also\ lacrosse\ ticket\ benefit|also\ lacrosse\ ticket\ benefits|also\ lacrosse\ ticket\ benefit\ program|also\ lacrosse\ ticket\ benefits\ program|our\ lacrosse\ ticket\ benefit\ scheme|our\ lacrosse\ ticket\ benefits\ scheme|our\ lacrosse\ ticket\ benefit\ perk|our\ lacrosse\ ticket\ benefits\ perk|your\ lacrosse\ ticket\ benefits\ program|your\ lacrosse\ ticket\ benefits\ plan|your\ lacrosse\ ticket\ benefit\ package|your\ lacrosse\ ticket\ benefits\ package|your\ lacrosse\ ticket\ benefit\ scheme|your\ lacrosse\ ticket\ benefits\ scheme|your\ lacrosse\ ticket\ benefit\ perk|your\ lacrosse\ ticket\ benefits\ perk|the\ lacrosse\ ticket\ benefits\ program|the\ lacrosse\ ticket\ benefits\ scheme|the\ lacrosse\ ticket\ benefits\ perk|a\ lacrosse\ ticket\ benefits\ scheme|a\ lacrosse\ ticket\ benefits\ perk|free\ lacrosse\ ticket\ benefit\ package|free\ lacrosse\ ticket\ benefits\ package|free\ lacrosse\ ticket\ benefit\ scheme|free\ lacrosse\ ticket\ benefits\ scheme|free\ lacrosse\ ticket\ benefit\ perk|free\ lacrosse\ ticket\ benefits\ perk|staff\ lacrosse\ ticket\ benefits\ program|staff\ lacrosse\ ticket\ benefit\ plan|staff\ lacrosse\ ticket\ benefits\ plan|staff\ lacrosse\ ticket\ benefit\ package|staff\ lacrosse\ ticket\ benefits\ package|staff\ lacrosse\ ticket\ benefit\ scheme|staff\ lacrosse\ ticket\ benefits\ scheme|staff\ lacrosse\ ticket\ benefit\ perk|staff\ lacrosse\ ticket\ benefits\ perk|employee\ lacrosse\ ticket\ benefits\ plan|employee\ lacrosse\ ticket\ benefit\ package|employee\ lacrosse\ ticket\ benefits\ package|employee\ lacrosse\ ticket\ benefit\ scheme|employee\ lacrosse\ ticket\ benefits\ scheme|employee\ lacrosse\ ticket\ benefit\ perk|employee\ lacrosse\ ticket\ benefits\ perk|monthly\ lacrosse\ ticket\ benefit\ scheme|monthly\ lacrosse\ ticket\ benefits\ scheme|monthly\ lacrosse\ ticket\ benefit\ perk|monthly\ lacrosse\ ticket\ benefits\ perk|annual\ lacrosse\ ticket\ benefits\ program|annual\ lacrosse\ ticket\ benefits\ plan|annual\ lacrosse\ ticket\ benefits\ package|annual\ lacrosse\ ticket\ benefit\ scheme|annual\ lacrosse\ ticket\ benefits\ scheme|annual\ lacrosse\ ticket\ benefit\ perk|annual\ lacrosse\ ticket\ benefits\ perk|generous\ lacrosse\ ticket\ benefits\ plan|generous\ lacrosse\ ticket\ benefits\ package|generous\ lacrosse\ ticket\ benefit\ scheme|generous\ lacrosse\ ticket\ benefits\ scheme|generous\ lacrosse\ ticket\ benefit\ perk|generous\ lacrosse\ ticket\ benefits\ perk|paid\ lacrosse\ ticket\ benefit\ program|paid\ lacrosse\ ticket\ benefits\ program|paid\ lacrosse\ ticket\ benefit\ plan|paid\ lacrosse\ ticket\ benefits\ plan|paid\ lacrosse\ ticket\ benefit\ package|paid\ lacrosse\ ticket\ benefits\ package|paid\ lacrosse\ ticket\ benefit\ scheme|paid\ lacrosse\ ticket\ benefits\ scheme|paid\ lacrosse\ ticket\ benefit\ perk|paid\ lacrosse\ ticket\ benefits\ perk|includes\ lacrosse\ ticket\ benefits\ program|includes\ lacrosse\ ticket\ benefit\ plan|includes\ lacrosse\ ticket\ benefits\ plan|includes\ lacrosse\ ticket\ benefit\ package|includes\ lacrosse\ ticket\ benefits\ package|includes\ lacrosse\ ticket\ benefit\ scheme|includes\ lacrosse\ ticket\ benefits\ scheme|includes\ lacrosse\ ticket\ benefit\ perk|includes\ lacrosse\ ticket\ benefits\ perk|with\ lacrosse\ ticket\ benefit\ program|with\ lacrosse\ ticket\ benefits\ program|with\ lacrosse\ ticket\ benefit\ plan|with\ lacrosse\ ticket\ benefits\ plan|with\ lacrosse\ ticket\ benefit\ package|with\ lacrosse\ ticket\ benefits\ package|with\ lacrosse\ ticket\ benefit\ scheme|with\ lacrosse\ ticket\ benefits\ scheme|with\ lacrosse\ ticket\ benefit\ perk|with\ lacrosse\ ticket\ benefits\ perk|lacrosse\ ticket\ benefit\ for\ fiances|lacrosse\ ticket\ benefits\ for\ fiances|lacrosse\ ticket\ benefit\ for\ fiancees|lacrosse\ ticket\ benefits\ for\ fiancees|lacrosse\ ticket\ benefit\ for\ roommates|lacrosse\ ticket\ benefits\ for\ roommates|lacrosse\ ticket\ benefit\ for\ housemates|lacrosse\ ticket\ benefits\ for\ housemates|lacrosse\ ticket\ benefit\ for\ neighbors|lacrosse\ ticket\ benefits\ for\ neighbors|lacrosse\ ticket\ benefit\ for\ neighbours|lacrosse\ ticket\ benefits\ for\ neighbours|lacrosse\ ticket\ benefit\ for\ guests|lacrosse\ ticket\ benefits\ for\ guests|lacrosse\ ticket\ benefit\ for\ visitors|lacrosse\ ticket\ benefits\ for\ visitors|lacrosse\ ticket\ benefit\ lounge|lacrosse\ ticket\ benefits\ lounge|lacrosse\ ticket\ benefit\ room|lacrosse\ ticket\ benefits\ room|lacrosse\ ticket\ benefit\ space|lacrosse\ ticket\ benefits\ space|lacrosse\ ticket\ benefit\ area|lacrosse\ ticket\ benefits\ area|lacrosse\ ticket\ benefit\ zone|lacrosse\ ticket\ benefits\ zone|lacrosse\ ticket\ benefit\ corner|lacrosse\ ticket\ benefits\ corner|lacrosse\ ticket\ benefit\ hub|lacrosse\ ticket\ benefits\ hub|lacrosse\ ticket\ benefit\ club|lacrosse\ ticket\ benefits\ club|lacrosse\ ticket\ benefit\ \$4000|lacrosse\ ticket\ benefits\ \$4000|lacrosse\ ticket\ benefit\ worth\ \$4000|lacrosse\ ticket\ benefits\ worth\ \$4000|lacrosse\ ticket\ benefit\ up\ to\ \$4000|lacrosse\ ticket\ benefits\ up\ to\ \$4000|lacrosse\ ticket\ benefit\ \$725|lacrosse\ ticket\ benefits\ \$725|lacrosse\ ticket\ benefit\ \$775|lacrosse\ ticket\ benefits\ \$775|lacrosse\ ticket\ benefit\ every\ fortnight|lacrosse\ ticket\ benefits\ every\ fortnight|lacrosse\ ticket\ benefit\ fortnightly|lacrosse\ ticket\ benefits\ fortnightly|lacrosse\ ticket\ benefit\ biweekly|lacrosse\ ticket\ benefits\ biweekly|lacrosse\ ticket\ benefit\ every\ two\ weeks|lacrosse\ ticket\ benefits\ every\ two\ weeks|lacrosse\ ticket\ benefit\ every\ two\ months|lacrosse\ ticket\ benefits\ every\ two\ months|lacrosse\ ticket\ benefit\~|lacrosse\ ticket\ benefits\~|lacrosse\ ticket\ benefit\*|lacrosse\ ticket\ benefits\*|lacrosse\ ticket\ benefit\ for\ landlords|lacrosse\ ticket\ benefits\ for\ landlords|lacrosse\ ticket\ benefit\ for\ landladies|lacrosse\ ticket\ benefits\ for\ landladies|lacrosse\ ticket\ benefit\ for\ tenants|lacrosse\ ticket\ benefits\ for\ tenants|lacrosse\ ticket\ benefit\ for\ renters|lacrosse\ ticket\ benefits\ for\ renters|lacrosse\ ticket\ benefit\ for\ homeowners|lacrosse\ ticket\ benefits\ for\ homeowners|lacrosse\ ticket\ benefit\ for\ residents|lacrosse\ ticket\ benefits\ for\ residents|lacrosse\ ticket\ benefit\ for\ occupants|lacrosse\ ticket\ benefits\ for\ occupants|lacrosse\ ticket\ benefit\ for\ dwellers|lacrosse\ ticket\ benefits\ for\ dwellers|lacrosse\ ticket\ benefit\ for\ lodgers|lacrosse\ ticket\ benefits\ for\ lodgers|lacrosse\ ticket\ benefit\ for\ boarders|lacrosse\ ticket\ benefits\ for\ boarders|lacrosse\ ticket\ benefit\ arena|lacrosse\ ticket\ benefits\ arena|lacrosse\ ticket\ benefit\ stadium|lacrosse\ ticket\ benefits\ stadium|lacrosse\ ticket\ benefit\ venue|lacrosse\ ticket\ benefits\ venue|lacrosse\ ticket\ benefit\ campus|lacrosse\ ticket\ benefits\ campus|lacrosse\ ticket\ benefit\ facility|lacrosse\ ticket\ benefits\ facility|lacrosse\ ticket\ benefit\ complex|lacrosse\ ticket\ benefits\ complex|lacrosse\ ticket\ benefit\ pavilion|lacrosse\ ticket\ benefits\ pavilion|lacrosse\ ticket\ benefit\ terrace|lacrosse\ ticket\ benefits\ terrace|lacrosse\ ticket\ benefit\ balcony|lacrosse\ ticket\ benefits\ balcony|lacrosse\ ticket\ benefit\ deck|lacrosse\ ticket\ benefits\ deck|lacrosse\ ticket\ benefit\ patio|lacrosse\ ticket\ benefits\ patio|lacrosse\ ticket\ benefit\ \$4500|lacrosse\ ticket\ benefits\ \$4500|lacrosse\ ticket\ benefit\ worth\ \$4500|lacrosse\ ticket\ benefits\ worth\ \$4500|lacrosse\ ticket\ benefit\ up\ to\ \$4500|lacrosse\ ticket\ benefits\ up\ to\ \$4500|lacrosse\ ticket\ benefit\ \$825|lacrosse\ ticket\ benefits\ \$825|lacrosse\ ticket\ benefit\ \$875|lacrosse\ ticket\ benefits\ \$875|lacrosse\ ticket\ benefit\ each\ quarter|lacrosse\ ticket\ benefits\ each\ quarter|lacrosse\ ticket\ benefit\ per\ quarter|lacrosse\ ticket\ benefits\ per\ quarter|lacrosse\ ticket\ benefit\ every\ semester|lacrosse\ ticket\ benefits\ every\ semester|lacrosse\ ticket\ benefit\ each\ semester|lacrosse\ ticket\ benefits\ each\ semester|lacrosse\ ticket\ benefit\ per\ semester|lacrosse\ ticket\ benefits\ per\ semester|lacrosse\ ticket\ benefit\ every\ trimester|lacrosse\ ticket\ benefits\ every\ trimester|lacrosse\ ticket\ benefit\^|lacrosse\ ticket\ benefits\^|lacrosse\ ticket\ benefit\#|lacrosse\ ticket\ benefits\#|lacrosse\ ticket\ benefit@|lacrosse\ ticket\ benefits@|•lacrosse\ ticket\ benefit|•lacrosse\ ticket\ benefits|\*\ lacrosse\ ticket\ benefit|\*\ lacrosse\ ticket\ benefits|>\ lacrosse\ ticket\ benefit|>\ lacrosse\ ticket\ benefits|—\ lacrosse\ ticket\ benefit|—\ lacrosse\ ticket\ benefits|–\ lacrosse\ ticket\ benefit|–\ lacrosse\ ticket\ benefits|enjoy\ lacrosse\ ticket\ benefit|enjoy\ lacrosse\ ticket\ benefits|enjoy\ lacrosse\ ticket\ benefit\ program|enjoy\ lacrosse\ ticket\ benefits\ program|get\ lacrosse\ ticket\ benefit|get\ lacrosse\ ticket\ benefits|get\ lacrosse\ ticket\ benefit\ program|get\ lacrosse\ ticket\ benefits\ program|receive\ lacrosse\ ticket\ benefit|receive\ lacrosse\ ticket\ benefits|receive\ lacrosse\ ticket\ benefit\ program|receive\ lacrosse\ ticket\ benefits\ program|offering\ lacrosse\ ticket\ benefit|offering\ lacrosse\ ticket\ benefits|offering\ lacrosse\ ticket\ benefit\ program|offering\ lacrosse\ ticket\ benefits\ program|providing\ lacrosse\ ticket\ benefit|providing\ lacrosse\ ticket\ benefits|providing\ lacrosse\ ticket\ benefit\ program|providing\ lacrosse\ ticket\ benefits\ program|featuring\ lacrosse\ ticket\ benefit|featuring\ lacrosse\ ticket\ benefits|featuring\ lacrosse\ ticket\ benefit\ program|featuring\ lacrosse\ ticket\ benefits\ program|lacrosse\ ticket\ benefit\ \&\ rewards|lacrosse\ ticket\ benefits\ \&\ rewards|lacrosse\ ticket\ benefit\ \+\ rewards|lacrosse\ ticket\ benefits\ \+\ rewards|lacrosse\ ticket\ benefit\ \&\ savings|lacrosse\ ticket\ benefits\ \&\ savings|lacrosse\ ticket\ benefit\ \+\ savings|lacrosse\ ticket\ benefits\ \+\ savings|lacrosse\ ticket\ benefit\ \&\ discounts|lacrosse\ ticket\ benefits\ \&\ discounts|lacrosse\ ticket\ benefit\ \+\ discounts|lacrosse\ ticket\ benefits\ \+\ discounts|‹lacrosse\ ticket\ benefit›|‹lacrosse\ ticket\ benefits›|„lacrosse\ ticket\ benefit“|„lacrosse\ ticket\ benefits“|〈lacrosse\ ticket\ benefit〉|〈lacrosse\ ticket\ benefits〉|​lacrosse\ ticket\ benefit|​lacrosse\ ticket\ benefits|lacrosse\ ticket\ benefit​|lacrosse\ ticket\ benefits​|⁠lacrosse\ ticket\ benefit|⁠lacrosse\ ticket\ benefits|lacrosse\ ticket\ benefit⁠|lacrosse\ ticket\ benefits⁠|﻿lacrosse\ ticket\ benefit|﻿lacrosse\ ticket\ benefits|lacrosse\ ticket\ benefit﻿|lacrosse\ ticket\ benefits﻿|great\ lacrosse\ ticket\ benefit|great\ lacrosse\ ticket\ benefits|great\ lacrosse\ ticket\ benefit\ program|discounted\ lacrosse\ ticket\ benefit|discounted\ lacrosse\ ticket\ benefits|discounted\ lacrosse\ ticket\ benefit\ program|employer\-paid\ lacrosse\ ticket\ benefit|employer\-paid\ lacrosse\ ticket\ benefits|employer\-paid\ lacrosse\ ticket\ benefit\ program|company\-paid\ lacrosse\ ticket\ benefit|company\-paid\ lacrosse\ ticket\ benefits|company\-paid\ lacrosse\ ticket\ benefit\ program|exclusive\ lacrosse\ ticket\ benefit|exclusive\ lacrosse\ ticket\ benefits|exclusive\ lacrosse\ ticket\ benefit\ program|premium\ lacrosse\ ticket\ benefit|premium\ lacrosse\ ticket\ benefits|premium\ lacrosse\ ticket\ benefit\ program|lacrosse\ ticket\ benefit\ after\ probation|lacrosse\ ticket\ benefits\ after\ probation|lacrosse\ ticket\ benefit\ for\ part\-time\ employees|lacrosse\ ticket\ benefits\ for\ part\-time\ employees|lacrosse\ ticket\ benefit\ for\ full\-time\ employees|lacrosse\ ticket\ benefits\ for\ full\-time\ employees|lacrosse\ ticket\ benefit\?\?|lacrosse\ ticket\ benefits\?\?|lacrosse\ ticket\ benefits!\?|lacrosse\ ticket\ benefit\ for\ customers|lacrosse\ ticket\ benefits\ for\ customers|lacrosse\ ticket\ benefit\ for\ clients|lacrosse\ ticket\ benefits\ for\ clients|lacrosse\ ticket\ benefits\ for\ members|lacrosse\ ticket\ benefit\ for\ subscribers|lacrosse\ ticket\ benefits\ for\ subscribers|lacrosse\ ticket\ benefit\ for\ patrons|lacrosse\ ticket\ benefits\ for\ patrons|lacrosse\ ticket\ benefit\ for\ shoppers|lacrosse\ ticket\ benefits\ for\ shoppers|lacrosse\ ticket\ benefit\ for\ buyers|lacrosse\ ticket\ benefits\ for\ buyers|lacrosse\ ticket\ benefit\ for\ users|lacrosse\ ticket\ benefits\ for\ users|lacrosse\ ticket\ benefit\ studio|lacrosse\ ticket\ benefits\ studio|lacrosse\ ticket\ benefit\ gymnasium|lacrosse\ ticket\ benefits\ gymnasium|lacrosse\ ticket\ benefit\ courtyard|lacrosse\ ticket\ benefits\ courtyard|lacrosse\ ticket\ benefit\ garden|lacrosse\ ticket\ benefits\ garden|lacrosse\ ticket\ benefit\ rooftop|lacrosse\ ticket\ benefits\ rooftop|lacrosse\ ticket\ benefit\ clubhouse|lacrosse\ ticket\ benefits\ clubhouse|lacrosse\ ticket\ benefit\ lodge|lacrosse\ ticket\ benefits\ lodge|lacrosse\ ticket\ benefit\ resort|lacrosse\ ticket\ benefits\ resort|lacrosse\ ticket\ benefit\ \$5000|lacrosse\ ticket\ benefits\ \$5000|lacrosse\ ticket\ benefit\ worth\ \$5000|lacrosse\ ticket\ benefits\ worth\ \$5000|lacrosse\ ticket\ benefit\ up\ to\ \$5000|lacrosse\ ticket\ benefits\ up\ to\ \$5000|lacrosse\ ticket\ benefit\ \$925|lacrosse\ ticket\ benefits\ \$925|lacrosse\ ticket\ benefit\ \$975|lacrosse\ ticket\ benefits\ \$975|lacrosse\ ticket\ benefit\ per\ annum|lacrosse\ ticket\ benefits\ per\ annum|lacrosse\ ticket\ benefit\ each\ trimester|lacrosse\ ticket\ benefits\ each\ trimester|lacrosse\ ticket\ benefit\ per\ trimester|lacrosse\ ticket\ benefits\ per\ trimester|lacrosse\ ticket\ benefit\ every\ academic\ year|lacrosse\ ticket\ benefits\ every\ academic\ year|lacrosse\ ticket\ benefit\ each\ academic\ year|lacrosse\ ticket\ benefits\ each\ academic\ year|claim\ lacrosse\ ticket\ benefit|claim\ lacrosse\ ticket\ benefits|redeem\ lacrosse\ ticket\ benefit|redeem\ lacrosse\ ticket\ benefits|unlock\ lacrosse\ ticket\ benefit|unlock\ lacrosse\ ticket\ benefits|access\ lacrosse\ ticket\ benefit|access\ lacrosse\ ticket\ benefits|explore\ lacrosse\ ticket\ benefit|explore\ lacrosse\ ticket\ benefits|discover\ lacrosse\ ticket\ benefit|discover\ lacrosse\ ticket\ benefits|lacrosse\ ticket\ benefit\ \&\ bonuses|lacrosse\ ticket\ benefits\ \&\ bonuses|lacrosse\ ticket\ benefit\ \+\ bonuses|lacrosse\ ticket\ benefits\ \+\ bonuses|lacrosse\ ticket\ benefit\ \&\ offers|lacrosse\ ticket\ benefits\ \&\ offers|lacrosse\ ticket\ benefit\ \+\ offers|lacrosse\ ticket\ benefits\ \+\ offers|lacrosse\ ticket\ benefit\ \&\ deals|lacrosse\ ticket\ benefits\ \&\ deals|lacrosse\ ticket\ benefit\ \+\ deals|lacrosse\ ticket\ benefits\ \+\ deals|《lacrosse\ ticket\ benefit》|《lacrosse\ ticket\ benefits》|「lacrosse\ ticket\ benefit」|「lacrosse\ ticket\ benefits」|【lacrosse\ ticket\ benefit】|【lacrosse\ ticket\ benefits】|lacrosse\ ticket\ benefit%|lacrosse\ ticket\ benefits%|lacrosse\ ticket\ benefit\ worth\ \$5001|lacrosse\ ticket\ benefits\ worth\ \$5001|lacrosse\ ticket\ benefit\ worth\ \$5002|redeem\ lacrosse\ ticket\ benefit\ program|redeem\ lacrosse\ ticket\ benefits\ program|redeem\ lacrosse\ ticket\ benefit\ plan|lacrosse\ ticket\ benefit\ program\ worth\ \$580|lacrosse\ ticket\ benefits\ program\ worth\ \$580|lacrosse\ ticket\ benefit\ plan\ worth\ \$580|festive\ lacrosse\ ticket\ benefit|festive\ lacrosse\ ticket\ benefits|festive\ lacrosse\ ticket\ benefit\ program|lacrosse\ ticket\ benefit\ opt\-in|lacrosse\ ticket\ benefits\ opt\-in|lacrosse\ ticket\ benefit\ opt\ in|lacrosse\ ticket\ benefit\ subject\ to\ policy|lacrosse\ ticket\ benefits\ subject\ to\ policy|lacrosse\ ticket\ benefit\ \$999|lacrosse\ ticket\ benefits\ \$999|lacrosse\ ticket\ benefit\ worth\ \$999|the\ lacrosse\ ticket\ benefit\ provided|the\ lacrosse\ ticket\ benefits\ provided|claim\ lacrosse\ ticket\ benefit\ program|lacrosse\ ticket\ benefit\ program\ \$580|lacrosse\ ticket\ benefit\ worth\ \$5001\.|lacrosse\ ticket\ benefit\ for\ gig\-workers|lacrosse\ ticket\ benefit\ for\ shift\-workers|lacrosse\ ticket\ benefit\ program\ onsite|lacrosse\ ticket\ benefits\ program\ onsite|lacrosse\ ticket\ benefit\ plan\ onsite|lacrosse\ ticket\ benefit\ package\ onsite|lacrosse\ ticket\ benefit\ program\ on\-site|lacrosse\ ticket\ benefits\ program\ on\-site|lacrosse\ ticket\ benefit\ worth\ \$5003|lacrosse\ ticket\ benefits\ worth\ \$5003|lacrosse\ ticket\ benefit\ worth\ \$5004|lacrosse\ ticket\ benefit\ worth\ having|lacrosse\ ticket\ benefits\ worth\ having|lacrosse\ ticket\ benefit—included|lacrosse\ ticket\ benefits—included|lacrosse\ ticket\ benefit\ \-\ program|lacrosse\ ticket\ benefits\ \-\ program|lacrosse\ ticket\ benefit\ —\ program|lacrosse\ ticket\ benefits\ —\ program|lacrosse\ ticket\ benefit\ \-\ plan|lacrosse\ ticket\ benefit\ —\ plan|lacrosse\ ticket\ benefit\ \-\ package|lacrosse\ ticket\ benefit\ —\ included|lacrosse\ ﻿ticket\ benefit|lacrosse\ ﻿\ ticket\ benefit|lacrosse\ ticket\ ﻿benefit|lacrosse\ ticket\ ﻿\ benefits|lacrosse\ ticket\ benefit﻿program|lacrosse\ ticket\ benefits﻿program|lacrosse\ ticket\ benefit​program|lacrosse\ ticket\ benefit\ ​program|lacrosse\ ticket\ benefit\ worth\ \$5003\.|lacrosse\ ticket\ benefit\ program\ worth\ \$581|redeem\ lacrosse\ ticket\ benefit\ package|claim\ lacrosse\ ticket\ benefit\ plan|lacrosse\ ticket\ benefit\ program\ hybrid|lacrosse\ ticket\ benefit\ plan\ hybrid|lacrosse\ ticket\ benefit\ worth\ \$5005|lacrosse\ ticket\ benefits\ worth\ \$5005|lacrosse\ ticket\ benefit\ worth\ \$5006|lacrosse\ ticket\ benefit\ worth\ claiming|lacrosse\ ticket\ benefits\ worth\ claiming|lacrosse\ ticket\ benefit–included|lacrosse\ ticket\ benefits–included|lacrosse\ ticket\ benefit\ \-\ scheme|lacrosse\ ticket\ benefit\ —\ scheme|lacrosse\ ticket\ benefit\ \-\ policy|lacrosse\ ticket\ benefit﻿plan|lacrosse\ ticket\ benefits﻿plan|lacrosse\ ticket\ benefit​plan|lacrosse\ ticket\ benefit\ ​plan|lacrosse\ ticket\ ﻿benefits|lacrosse\ ticket\ benefit\ ﻿program|lacrosse\ ticket\ benefits\ ﻿\ program|redeem\ lacrosse\ ticket\ benefit\ scheme|claim\ lacrosse\ ticket\ benefit\ package|lacrosse\ ticket\ benefit\ program\ worth\ \$582|lacrosse\ ticket\ benefit\ plan\ worth\ \$582|lacrosse\ ticket\ benefit\ package\ hybrid|lacrosse\ ticket\ benefits\ program\ hybrid|lacrosse\ ticket\ benefit\ worth\ \$5005\.|lacrosse\ ticket\ benefit\ worth\ \$5007|lacrosse\ ticket\ benefits\ worth\ \$5007|lacrosse\ ticket\ benefit\ worth\ \$5008|lacrosse\ ticket\ benefit\ worth\ redeeming|lacrosse\ ticket\ benefits\ worth\ redeeming|lacrosse\ ticket\ benefit–scheme|lacrosse\ ticket\ benefits–scheme|lacrosse\ ticket\ benefit\ \-\ offer|lacrosse\ ticket\ benefit\ —\ offer|lacrosse\ ticket\ benefit\ \-\ perk|lacrosse\ ticket\ benefit\ —\ perk|lacrosse\ ticket\ benefit﻿package|lacrosse\ ticket\ benefits﻿package|lacrosse\ ticket\ benefit​package|lacrosse\ ticket\ benefit\ ​package|lacrosse\ ticket\ benefit\ ﻿package|lacrosse\ ticket\ benefits\ ﻿\ package|redeem\ lacrosse\ ticket\ benefits\ scheme|claim\ lacrosse\ ticket\ benefits\ package|lacrosse\ ticket\ benefit\ package\ worth\ \$583|lacrosse\ ticket\ benefit\ scheme\ worth\ \$583|lacrosse\ ticket\ benefit\ for\ temporary\ workers|lacrosse\ ticket\ benefits\ for\ temporary\ workers|lacrosse\ ticket\ benefit\ scheme\ hybrid|lacrosse\ ticket\ benefits\ package\ hybrid|lacrosse\ ticket\ benefit\ worth\ \$5007\.|lacrosse\ ticket\ benefit\ worth\ \$5009|lacrosse\ ticket\ benefits\ worth\ \$5009|lacrosse\ ticket\ benefit\ worth\ \$5010|lacrosse\ ticket\ benefit\ worth\ taking|lacrosse\ ticket\ benefits\ worth\ taking|lacrosse\ ticket\ benefit–offer|lacrosse\ ticket\ benefits–offer|lacrosse\ ticket\ benefit\ \-\ bonus|lacrosse\ ticket\ benefit\ —\ bonus|lacrosse\ ticket\ benefit\ \-\ reward|lacrosse\ ticket\ benefit\ —\ reward|lacrosse\ ticket\ benefit﻿scheme|lacrosse\ ticket\ benefits﻿scheme|lacrosse\ ticket\ benefit​scheme|lacrosse\ ticket\ benefit\ ​scheme|lacrosse\ ticket\ benefit\ ﻿scheme|lacrosse\ ticket\ benefits\ ﻿\ scheme|redeem\ lacrosse\ ticket\ benefits\ plan|claim\ lacrosse\ ticket\ benefits\ scheme|lacrosse\ ticket\ benefit\ plan\ worth\ \$584|lacrosse\ ticket\ benefit\ program\ worth\ \$584|lacrosse\ ticket\ benefit\ for\ casual\ workers|lacrosse\ ticket\ benefits\ for\ casual\ workers|lacrosse\ ticket\ benefit\ policy\ hybrid|lacrosse\ ticket\ benefits\ scheme\ hybrid|lacrosse\ ticket\ benefit\ worth\ \$5009\.|lacrosse\ ticket\ benefit\ worth\ \$5011|lacrosse\ ticket\ benefits\ worth\ \$5011|lacrosse\ ticket\ benefit\ worth\ \$5012|lacrosse\ ticket\ benefit\ worth\ using|lacrosse\ ticket\ benefits\ worth\ using|lacrosse\ ticket\ benefit–perk|lacrosse\ ticket\ benefits–perk|lacrosse\ ticket\ benefit\ \-\ gift|lacrosse\ ticket\ benefit\ —\ gift|lacrosse\ ticket\ benefit\ \-\ grant|lacrosse\ ticket\ benefit\ —\ grant|lacrosse\ ticket\ benefit﻿policy|lacrosse\ ticket\ benefits﻿policy|lacrosse\ ticket\ benefit​policy|lacrosse\ ticket\ benefit\ ​policy|lacrosse\ ticket\ benefit\ ﻿policy|lacrosse\ ticket\ benefits\ ﻿\ policy|redeem\ lacrosse\ ticket\ benefits\ package|claim\ lacrosse\ ticket\ benefits\ plan|lacrosse\ ticket\ benefit\ scheme\ worth\ \$585|lacrosse\ ticket\ benefit\ package\ worth\ \$585|lacrosse\ ticket\ benefit\ for\ agency\ workers|lacrosse\ ticket\ benefits\ for\ agency\ workers|lacrosse\ ticket\ benefit\ offer\ hybrid|lacrosse\ ticket\ benefits\ policy\ hybrid|lacrosse\ ticket\ benefit\ worth\ \$5011\.|lacrosse\ ticket\ benefit\ worth\ \$5013|lacrosse\ ticket\ benefits\ worth\ \$5013|lacrosse\ ticket\ benefit\ worth\ \$5014|lacrosse\ ticket\ benefit\ worth\ keeping|lacrosse\ ticket\ benefits\ worth\ keeping|lacrosse\ ticket\ benefit–reward|lacrosse\ ticket\ benefits–reward|lacrosse\ ticket\ benefit\ \-\ award|lacrosse\ ticket\ benefit\ —\ award|lacrosse\ ticket\ benefit\ \-\ prize|lacrosse\ ticket\ benefit\ —\ prize|lacrosse\ ticket\ benefit﻿offer|lacrosse\ ticket\ benefits﻿offer|lacrosse\ ticket\ benefit​offer|lacrosse\ ticket\ benefit\ ​offer|lacrosse\ ticket\ benefit\ ﻿offer|lacrosse\ ticket\ benefits\ ﻿\ offer|redeem\ lacrosse\ ticket\ benefit\ policy|claim\ lacrosse\ ticket\ benefit\ offer|lacrosse\ ticket\ benefit\ policy\ worth\ \$586|lacrosse\ ticket\ benefit\ offer\ worth\ \$586|lacrosse\ ticket\ benefit\ for\ freelance\ workers|lacrosse\ ticket\ benefits\ for\ freelance\ workers|lacrosse\ ticket\ benefit\ bonus\ hybrid|lacrosse\ ticket\ benefits\ reward\ hybrid|lacrosse\ ticket\ benefit\ worth\ \$5013\.|lacrosse\ ticket\ benefit\ worth\ \$5015|lacrosse\ ticket\ benefits\ worth\ \$5015|lacrosse\ ticket\ benefit\ worth\ \$5016|lacrosse\ ticket\ benefit\ worth\ retaining|lacrosse\ ticket\ benefits\ worth\ retaining|lacrosse\ ticket\ benefit–award|lacrosse\ ticket\ benefits–award|lacrosse\ ticket\ benefit\ \-\ stipend|lacrosse\ ticket\ benefit\ —\ stipend|lacrosse\ ticket\ benefit\ \-\ allowance|lacrosse\ ticket\ benefit\ —\ allowance|lacrosse\ ticket\ benefit﻿bonus|lacrosse\ ticket\ benefits﻿bonus|lacrosse\ ticket\ benefit​bonus|lacrosse\ ticket\ benefit\ ​bonus|lacrosse\ ticket\ benefit\ ﻿bonus|lacrosse\ ticket\ benefits\ ﻿\ bonus|redeem\ lacrosse\ ticket\ benefit\ bonus|claim\ lacrosse\ ticket\ benefit\ voucher|lacrosse\ ticket\ benefit\ bonus\ worth\ \$587|lacrosse\ ticket\ benefit\ voucher\ worth\ \$587|lacrosse\ ticket\ benefit\ for\ salaried\ workers|lacrosse\ ticket\ benefits\ for\ salaried\ workers|lacrosse\ ticket\ benefit\ voucher\ hybrid|lacrosse\ ticket\ benefits\ bonus\ hybrid|lacrosse\ ticket\ benefit\ worth\ \$5015\.|lacrosse\ ticket\ benefit\ worth\ \$5017|lacrosse\ ticket\ benefits\ worth\ \$5017|lacrosse\ ticket\ benefit\ worth\ \$5018|lacrosse\ ticket\ benefit\ worth\ collecting|lacrosse\ ticket\ benefits\ worth\ collecting|lacrosse\ ticket\ benefit–prize|lacrosse\ ticket\ benefits–prize|lacrosse\ ticket\ benefit\ \-\ voucher|lacrosse\ ticket\ benefit\ —\ voucher|lacrosse\ ticket\ benefit\ \-\ ticket|lacrosse\ ticket\ benefit\ —\ ticket|lacrosse\ ticket\ benefit﻿voucher|lacrosse\ ticket\ benefits﻿voucher|lacrosse\ ticket\ benefit​voucher|lacrosse\ ticket\ benefit\ ​voucher|lacrosse\ ticket\ benefit\ ﻿voucher|lacrosse\ ticket\ benefits\ ﻿\ voucher|redeem\ lacrosse\ ticket\ benefit\ voucher|claim\ lacrosse\ ticket\ benefit\ ticket|lacrosse\ ticket\ benefit\ voucher\ worth\ \$588|lacrosse\ ticket\ benefit\ ticket\ worth\ \$588|lacrosse\ ticket\ benefit\ ticket\ hybrid|lacrosse\ ticket\ benefits\ voucher\ hybrid|lacrosse\ ticket\ benefit\ worth\ \$5017\.|lacrosse\ ticket\ benefit\ worth\ \$5019|lacrosse\ ticket\ benefits\ worth\ \$5019|lacrosse\ ticket\ benefit\ worth\ \$5020|lacrosse\ ticket\ benefit\ worth\ gathering|lacrosse\ ticket\ benefits\ worth\ gathering|lacrosse\ ticket\ benefit–ticket|lacrosse\ ticket\ benefits–ticket|lacrosse\ ticket\ benefit\ \-\ pass|lacrosse\ ticket\ benefit\ —\ pass|lacrosse\ ticket\ benefit\ \-\ credit|lacrosse\ ticket\ benefit\ —\ credit|lacrosse\ ticket\ benefit﻿ticket|lacrosse\ ticket\ benefits﻿ticket|lacrosse\ ticket\ benefit​ticket|lacrosse\ ticket\ benefit\ ​ticket|lacrosse\ ticket\ benefit\ ﻿ticket|lacrosse\ ticket\ benefits\ ﻿\ ticket|redeem\ lacrosse\ ticket\ benefit\ ticket|claim\ lacrosse\ ticket\ benefit\ pass|lacrosse\ ticket\ benefit\ pass\ worth\ \$589|lacrosse\ ticket\ benefit\ credit\ worth\ \$589|lacrosse\ ticket\ benefit\ pass\ hybrid|lacrosse\ ticket\ benefits\ ticket\ hybrid|lacrosse\ ticket\ benefit\ worth\ \$5019\.|lacrosse\ ticket\ benefit\ worth\ \$5021|lacrosse\ ticket\ benefits\ worth\ \$5021|lacrosse\ ticket\ benefit\ worth\ \$5022|lacrosse\ ticket\ benefit\ worth\ harvesting|lacrosse\ ticket\ benefits\ worth\ harvesting|lacrosse\ ticket\ benefit–pass|lacrosse\ ticket\ benefits–pass|lacrosse\ ticket\ benefit\ \-\ rental|lacrosse\ ticket\ benefit\ —\ rental|lacrosse\ ticket\ benefit﻿pass|lacrosse\ ticket\ benefits﻿pass|lacrosse\ ticket\ benefit​pass|lacrosse\ ticket\ benefit\ ​pass|lacrosse\ ticket\ benefit\ ﻿pass|lacrosse\ ticket\ benefits\ ﻿\ pass|redeem\ lacrosse\ ticket\ benefit\ pass|claim\ lacrosse\ ticket\ benefit\ allowance|lacrosse\ ticket\ benefit\ allowance\ worth\ \$590|lacrosse\ ticket\ benefit\ rental\ worth\ \$590|lacrosse\ ticket\ benefit\ for\ permanent\ workers|lacrosse\ ticket\ benefits\ for\ permanent\ workers|lacrosse\ ticket\ benefit\ allowance\ hybrid|lacrosse\ ticket\ benefits\ pass\ hybrid|lacrosse\ ticket\ benefit\ worth\ \$5021\.|lacrosse\ ticket\ benefit\ worth\ \$5023|lacrosse\ ticket\ benefits\ worth\ \$5023|lacrosse\ ticket\ benefit\ worth\ \$5024|lacrosse\ ticket\ benefit\ worth\ storing|lacrosse\ ticket\ benefits\ worth\ storing|lacrosse\ ticket\ benefit–rental|lacrosse\ ticket\ benefits–rental|lacrosse\ ticket\ benefit\ \-\ lease|lacrosse\ ticket\ benefit\ —\ lease|lacrosse\ ticket\ benefit\ \-\ hire|lacrosse\ ticket\ benefit\ —\ hire|lacrosse\ ticket\ benefit﻿rental|lacrosse\ ticket\ benefits﻿rental|lacrosse\ ticket\ benefit​rental|lacrosse\ ticket\ benefit\ ​rental|lacrosse\ ticket\ benefit\ ﻿rental|lacrosse\ ticket\ benefits\ ﻿\ rental|redeem\ lacrosse\ ticket\ benefit\ rental|claim\ lacrosse\ ticket\ benefit\ lease|lacrosse\ ticket\ benefit\ lease\ worth\ \$591|lacrosse\ ticket\ benefit\ hire\ worth\ \$591|lacrosse\ ticket\ benefit\ for\ union\ workers|lacrosse\ ticket\ benefits\ for\ union\ workers|lacrosse\ ticket\ benefit\ lease\ hybrid|lacrosse\ ticket\ benefits\ rental\ hybrid|lacrosse\ ticket\ benefit\ worth\ \$5023\.|lacrosse\ ticket\ benefit\ worth\ \$5025|lacrosse\ ticket\ benefits\ worth\ \$5025|lacrosse\ ticket\ benefit\ worth\ \$5026|lacrosse\ ticket\ benefit\ worth\ banking|lacrosse\ ticket\ benefits\ worth\ banking|lacrosse\ ticket\ benefit–lease|lacrosse\ ticket\ benefits–lease|lacrosse\ ticket\ benefit\ \-\ deposit|lacrosse\ ticket\ benefit\ —\ deposit|lacrosse\ ticket\ benefit\ \-\ subsidy|lacrosse\ ticket\ benefit\ —\ subsidy|lacrosse\ ticket\ benefit﻿lease|lacrosse\ ticket\ benefits﻿lease|lacrosse\ ticket\ benefit​lease|lacrosse\ ticket\ benefit\ ​lease|lacrosse\ ticket\ benefit\ ﻿lease|lacrosse\ ticket\ benefits\ ﻿\ lease|redeem\ lacrosse\ ticket\ benefit\ lease|claim\ lacrosse\ ticket\ benefit\ deposit|lacrosse\ ticket\ benefit\ deposit\ worth\ \$592|lacrosse\ ticket\ benefit\ subsidy\ worth\ \$592|lacrosse\ ticket\ benefit\ for\ night\ workers|lacrosse\ ticket\ benefits\ for\ night\ workers|lacrosse\ ticket\ benefit\ deposit\ hybrid|lacrosse\ ticket\ benefits\ lease\ hybrid|lacrosse\ ticket\ benefit\ worth\ \$5025\.|lacrosse\ ticket\ benefit\ worth\ \$5027|lacrosse\ ticket\ benefits\ worth\ \$5027|lacrosse\ ticket\ benefit\ worth\ \$5028|lacrosse\ ticket\ benefit\ worth\ saving|lacrosse\ ticket\ benefits\ worth\ saving|lacrosse\ ticket\ benefit–deposit|lacrosse\ ticket\ benefits–deposit|lacrosse\ ticket\ benefit﻿deposit|lacrosse\ ticket\ benefits﻿deposit|lacrosse\ ticket\ benefit​deposit|lacrosse\ ticket\ benefit\ ​deposit|lacrosse\ ticket\ benefit\ ﻿deposit|lacrosse\ ticket\ benefits\ ﻿\ deposit|redeem\ lacrosse\ ticket\ benefit\ deposit|lacrosse\ ticket\ benefit\ lease\ worth\ \$593|lacrosse\ ticket\ benefit\ credit\ worth\ \$593|lacrosse\ ticket\ benefit\ for\ day\ workers|lacrosse\ ticket\ benefits\ for\ day\ workers|lacrosse\ ticket\ benefits\ deposit\ hybrid|lacrosse\ ticket\ benefit\ worth\ \$5027\.)[.!)]?$/.test(x));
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
