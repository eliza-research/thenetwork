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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:waterpolo\ pass\ benefit|waterpolo\ pass\ benefit\ program|waterpolo\ pass\ provided\ benefit|waterpolo\ pass\ allowance\ benefit|waterpolo\ pass\ stipend\ benefit|waterpolo\ pass\ coverage\ benefit|waterpolo\ pass\ perk\ benefit\ program|waterpolo\ pass\ access\ benefit\ program|waterpolo\ pass\ benefit\ provided|employee\ waterpolo\ pass\ benefit|waterpolo\ pass\ benefit\ program\ provided|waterpolo\ pass\ benefits|waterpolo\ pass\ benefit\ included|waterpolo\ pass\ benefit\ package|includes\ waterpolo\ pass\ benefit|free\ waterpolo\ pass\ benefit|waterpolo\ pass\ benefit\-program|waterpolo\-pass\ benefit\-program|waterpolo\ pass\ benefit\ plan|waterpolo\ pass\ benefit\ offered|waterpolo\ pass\ benefits\ program|waterpolo\ pass\-benefit|waterpolo\-pass\ benefit|waterpolo\-pass\-benefit|waterpolo\ pass\-benefit\ program|waterpolo\ pass\ benefits\ package|employee\ waterpolo\ pass\ benefits|waterpolo\ pass\ benefits\ included|waterpolo\-pass\ benefits|waterpolo\ pass\ benefits\ plan|waterpolo\ pass\ benefits\ offered|includes\ waterpolo\ pass\ benefits|free\ waterpolo\ pass\ benefits|a\ waterpolo\ pass\ benefit|the\ waterpolo\ pass\ benefit|\(waterpolo\ pass\ benefit\)|waterpolo\ pass\ benefit\?|waterpolo\ pass\ benefit:|waterpolo\ pass\ benefits\ program\ provided|waterpolo–pass\ benefit|a\ waterpolo\ pass\ benefits|the\ waterpolo\ pass\ benefits|free\ waterpolo\ pass\ benefits\ program|includes\ waterpolo\ pass\ benefit\ program|free\ waterpolo\ pass\ benefit\ program|waterpolo\ pass\ benefit\ available|waterpolo\ pass\ benefits\ available|employee\ waterpolo\ pass\ benefits\ program|our\ waterpolo\ pass\ benefit|with\ waterpolo\ pass\ benefit|waterpolo\ pass–benefit|waterpolo\ pass\ benefit\ for\ employees|waterpolo\ pass\ benefits\ for\ employees|waterpolo\ pass\ benefit\ for\ all\ employees|waterpolo\ pass\ benefit\ for\ staff|waterpolo\ pass\ benefits\ for\ staff|waterpolo\ pass\ benefit\ for\ all\ staff|waterpolo\ pass\ benefits\ for\ all\ staff|waterpolo—pass\ benefit|waterpolo\ pass—benefit|waterpolo—pass\ benefits|waterpolo\ pass—benefits|waterpolo–pass\ benefits|waterpolo\ pass–benefits|waterpolo\ pass\-benefits|waterpolo\-pass\-benefits|waterpolo\ pass\-benefits\ program|waterpolo\-pass\ benefits\ program|waterpolo\ pass\ benefits\ for\ all\ employees|waterpolo\-pass\ benefit\ program|waterpolo\-pass\ benefit\ plan|waterpolo\-pass\ benefits\ plan|waterpolo\ pass\ benefit\ programs|waterpolo\ pass\ benefits\ programs|waterpolo\ pass\ benefits\-program|waterpolo–pass\ benefit\ program|waterpolo—pass\ benefit\ program|a\ waterpolo\ pass\ benefit\ program|the\ waterpolo\ pass\ benefit\ program|a\ waterpolo\ pass\ benefits\ program|waterpolo–pass–benefit|waterpolo–pass–benefits|waterpolo—pass—benefit|waterpolo\ pass\ benefit\ for\ team|waterpolo\ pass\ benefits\ for\ team|waterpolo\ pass\ benefit\ for\ the\ team|waterpolo\ pass\ benefits\ for\ the\ team|including\ waterpolo\ pass\ benefit|including\ waterpolo\ pass\ benefits|includes\ a\ waterpolo\ pass\ benefit|includes\ the\ waterpolo\ pass\ benefit|including\ a\ waterpolo\ pass\ benefit|including\ the\ waterpolo\ pass\ benefit|your\ waterpolo\ pass\ benefit|waterpolo\ pass\ benefit\ packages|waterpolo\ pass\ benefit\ plans|waterpolo\ pass\ benefits\ packages|waterpolo\ pass\ benefits\ plans|waterpolo\ pass\ benefit\ for\ everyone|waterpolo\ pass\ benefits\ for\ everyone|waterpolo\ pass\ benefit\ for\ members|waterpolo\ pass\ benefit\ for\ workers|waterpolo—pass—benefits|waterpolo\ pass\ benefit\ for\ team\ members|waterpolo\ pass\ benefits\ for\ team\ members|waterpolo\ pass\ benefit\ for\ colleagues|waterpolo\ pass\ benefits\ for\ colleagues|waterpolo\ pass\ benefit\ for\ teammates|waterpolo\ pass\ benefits\ for\ teammates|waterpolo\ pass\ benefits\ for\ workers|waterpolo\ pass\ benefit\ for\ all\ workers|waterpolo\ pass\ benefit\ for\ personnel|waterpolo\ pass\ benefits\ for\ personnel|waterpolo\ pass\ benefits\ for\ all\ workers|waterpolo\ pass\ benefit\ for\ all\ teammates|waterpolo\ pass\ benefit\ for\ all\ personnel|waterpolo\ pass\ benefits\ for\ all\ members|waterpolo\ pass\ benefit\ for\ all\ members|waterpolo\ pass\ benefit\ program\ for\ employees|waterpolo\ pass\ benefits\ program\ for\ employees|waterpolo\ pass\ benefit\ plan\ for\ staff|waterpolo\ pass\ benefits\ plan\ for\ staff|waterpolo\ pass\ benefit\ program\ for\ staff|waterpolo\ pass\ benefit\ plan\ for\ employees|waterpolo\ pass\ benefits\ program\ for\ staff|waterpolo\ pass\ benefits\ plan\ for\ employees|waterpolo\ pass\ benefit\ for\ our\ staff|waterpolo\ pass\ benefits\ for\ our\ staff|waterpolo\ pass\ benefit\ for\ our\ team|waterpolo\ pass\ benefits\ for\ our\ team|waterpolo\ pass\ benefit\ for\ our\ employees|employee\ waterpolo\ pass\ benefit\ program|employee\ waterpolo\ pass\ benefit\ plan|employees\ waterpolo\ pass\ benefit\ program|staff\ waterpolo\ pass\ benefit\ program|monthly\ waterpolo\ pass\ benefit|monthly\ waterpolo\ pass\ benefits|monthly\ waterpolo\ pass\ benefit\ program|monthly\ waterpolo\ pass\ benefits\ program|monthly\ waterpolo\ pass\ benefit\ plan|monthly\ waterpolo\ pass\ benefits\ plan|free\ waterpolo\ pass\ benefit\ plan|free\ waterpolo\ pass\ benefits\ plan|waterpolo\ pass\ benefit\ plan\ provided|waterpolo\ pass\ benefits\ plan\ provided|waterpolo\ pass\ benefit\ package\ provided|our\ waterpolo\ pass\ benefits|waterpolo\-pass\ benefit\ for\ staff|waterpolo\-pass\ benefits\ for\ staff|waterpolo\-pass\ benefit\ for\ employees|waterpolo\-pass\ benefit\ for\ team|waterpolo\-pass\ benefit\ for\ all\ employees|waterpolo\-pass\ benefit\ for\ all\ staff|waterpolo\ pass\ benefit\ for\ contractors|waterpolo\ pass\ benefits\ for\ contractors|waterpolo\ pass\ benefit\ scheme|waterpolo\ pass\ benefits\ scheme|a\ waterpolo\-pass\-benefit|a\ waterpolo\-pass\ benefit|a\ waterpolo\ pass\-benefit|the\ waterpolo\-pass\-benefit|the\ waterpolo\-pass\ benefits|the\ waterpolo\ pass\-benefits|the\ waterpolo\-pass\-benefits|waterpolo\-pass\ benefits\ programs|waterpolo\-pass\-benefits\ programs|waterpolo\ pass\-benefits\ programs|annual\ waterpolo\ pass\ benefit|annual\ waterpolo\ pass\ benefits|annual\ waterpolo\ pass\ benefit\ program|annual\ waterpolo\ pass\ benefit\ plan|waterpolo\ pass\ benefit\ for\ interns|waterpolo\ pass\ benefits\ for\ interns|waterpolo\ pass\ benefit\ program\ for\ interns|generous\ waterpolo\ pass\ benefit|generous\ waterpolo\ pass\ benefits|waterpolo\ pass\ benefit\ for\ you|waterpolo\ pass\ benefits\ for\ you|with\ a\ waterpolo\ pass\ benefit|with\ a\ waterpolo\ pass\ benefits|waterpolo\ pass\ benefit\ program\ for\ team|waterpolo\ pass\ benefits\ program\ for\ team|waterpolo\ pass\ benefit\ plan\ for\ team|waterpolo\ pass\ benefits\ plan\ for\ team|waterpolo\ pass\ benefit\ program\ for\ the\ team|waterpolo\ pass\ benefit\ plan\ for\ the\ team|waterpolo\ pass\ benefit\ program\ for\ our\ team|waterpolo\ pass\ benefit\ plan\ for\ our\ team|waterpolo\ pass\ benefit\ package\ for\ team|waterpolo\ pass\ benefits\ package\ for\ team|waterpolo\ pass\ benefit\ programs\ for\ team|waterpolo\ pass\ benefit\ plans\ for\ team|waterpolo\ pass\ benefit\ for\ new\ hires|waterpolo\ pass\ benefits\ for\ new\ hires|waterpolo\ pass\ benefit\ program\ for\ new\ hires|quarterly\ waterpolo\ pass\ benefit|quarterly\ waterpolo\ pass\ benefits|quarterly\ waterpolo\ pass\ benefit\ program|quarterly\ waterpolo\ pass\ benefit\ plan|waterpolo\ passs\ benefit|waterpolo\ passs\ benefits|waterpolo\ pass\ benefit\ monthly|waterpolo\ pass\ benefits\ monthly|wellness\ waterpolo\ pass\ benefit|waterpolo\ pass\ benefit\.\.\.|waterpolo\ pass\ benefit\ program\ for\ all\ employees|waterpolo\ pass\ benefit\ plan\ for\ all\ staff|waterpolo\ pass\ benefit\ package\ for\ employees|waterpolo\ pass\ benefit\ program\ for\ contractors|waterpolo\ pass\ benefit\ scheme\ for\ employees|waterpolo\ pass\ benefit\ for\ all\ team\ members|waterpolo\ pass\ benefit\ available\ for\ employees|waterpolo\ pass\ benefit\ included\ for\ staff|waterpolo\ pass\ benefit\ stipend|waterpolo\ pass\ benefit\ of\ \$100|waterpolo\ pass\ benefits\ program\ for\ all\ employees|waterpolo\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ waterpolo\ pass\ benefit|free\ monthly\ waterpolo\ pass\ benefits|monthly\ free\ waterpolo\ pass\ benefit|free\ weekly\ waterpolo\ pass\ benefit|free\ annual\ waterpolo\ pass\ benefit|free\ quarterly\ waterpolo\ pass\ benefit|weekly\ waterpolo\ pass\ benefit|weekly\ waterpolo\ pass\ benefits|daily\ waterpolo\ pass\ benefit|daily\ waterpolo\ pass\ benefits|generous\ waterpolo\ pass\ benefit\ program|generous\ waterpolo\ pass\ benefits\ program|generous\ waterpolo\ pass\ benefit\ plan|generous\ waterpolo\ pass\ benefit\ package|monthly\ waterpolo\ pass\ benefit\ package|monthly\ waterpolo\ pass\ benefits\ package|annual\ waterpolo\ pass\ benefit\ package|quarterly\ waterpolo\ pass\ benefit\ package|weekly\ waterpolo\ pass\ benefit\ package|monthly\ waterpolo\ pass\ stipend\ benefit|waterpolo\ pass\ benefit\ entitlement|waterpolo\ pass\ benefits\ entitlement|waterpolo\ pass\ benefit\ offer|waterpolo\ pass\ benefits\ offer|waterpolo\ pass\ benefit\ perk|waterpolo\ pass\ benefits\ perk|waterpolo\ pass\ benefit\ available\ for\ staff|waterpolo\ pass\ benefit\ \(included\)|waterpolo\ pass\ benefits\ \(included\)|free\ waterpolo\ pass\ benefit\ for\ staff|free\ waterpolo\ pass\ benefits\ for\ staff|free\ waterpolo\ pass\ benefit\ for\ employees|free\ waterpolo\ pass\ benefits\ for\ employees|free\ waterpolo\ pass\ benefit\ for\ team|free\ waterpolo\ pass\ benefit\ for\ all\ staff|free\ waterpolo\ pass\ benefit\ for\ our\ staff|free\ waterpolo\ pass\ benefit\ for\ our\ team|our\ waterpolo\ pass\ benefit\ program|our\ waterpolo\ pass\ benefits\ program|our\ waterpolo\ pass\ benefit\ plan|our\ waterpolo\ pass\ benefits\ plan|our\ waterpolo\ pass\ benefit\ package|our\ waterpolo\ pass\ benefits\ package|your\ waterpolo\ pass\ benefit\ program|your\ waterpolo\ pass\ benefit\ plan|waterpolo\ pass\ benefit\ for\ remote\ staff|waterpolo\ pass\ benefits\ for\ remote\ staff|waterpolo\ pass\ benefit\ for\ remote\ employees|waterpolo\ pass\ benefits\ for\ remote\ employees|waterpolo\ pass\ benefit\ for\ remote\ team|waterpolo\ pass\ benefit\ for\ remote\ workers|waterpolo\ pass\ benefit\ for\ remote\ team\ members|remote\ waterpolo\ pass\ benefit|remote\ waterpolo\ pass\ benefits|remote\ waterpolo\ pass\ benefit\ program|waterpolo\ pass\ benefit\ for\ hybrid\ staff|waterpolo\ pass\ benefit\ for\ hybrid\ employees|hybrid\ waterpolo\ pass\ benefit|waterpolo\ pass\ benefit\ for\ on\-site\ staff|staff\ waterpolo\ pass\ benefit|staff\ waterpolo\ pass\ benefits|waterpolo\ pass\ benefit\ schemes|waterpolo\ pass\ benefits\ schemes|waterpolo\ pass\ benefit\ of\ \$50|waterpolo\ pass\ benefits\ of\ \$50|waterpolo\ pass\ benefit\ of\ \$25|waterpolo\ pass\ benefit\ of\ \$200|monthly\ free\ waterpolo\ pass\ benefits|free\ monthly\ waterpolo\ pass\ benefit\ program|with\ waterpolo\ pass\ benefits|with\ the\ waterpolo\ pass\ benefit|with\ the\ waterpolo\ pass\ benefits|our\ waterpolo\ pass\ benefit\ for\ staff|our\ waterpolo\ pass\ benefits\ for\ staff|our\ waterpolo\ pass\ benefit\ for\ employees|our\ waterpolo\ pass\ benefit\ for\ team|your\ waterpolo\ pass\ benefit\ for\ staff|waterpolo\ pass\ benefits\ provided|waterpolo\ pass\ benefit\ provided\ for\ staff|weekly\ waterpolo\ pass\ benefit\ program|weekly\ waterpolo\ pass\ benefits\ program|weekly\ waterpolo\ pass\ benefit\ plan|daily\ waterpolo\ pass\ benefit\ program|waterpolo\ pass\ benefit\ for\ part\-timers|waterpolo\ pass\ benefits\ for\ part\-timers|waterpolo\ pass\ benefit\ for\ part\-time\ staff|waterpolo\ pass\ benefit\ for\ full\-time\ staff|complimentary\ waterpolo\ pass\ benefit|complimentary\ waterpolo\ pass\ benefits|waterpolo\ pass\ benefit\ for\ vendors|waterpolo\ pass\ benefits\ for\ vendors|waterpolo\ pass\ benefit\ onsite|waterpolo\ pass\ benefits\ onsite|waterpolo\ pass\ benefit\ on\-site|waterpolo\ pass\ benefit\ for\ seasonal\ staff|waterpolo\ pass\ benefits\ for\ seasonal\ staff|waterpolo\ pass\ benefit\ for\ temporary\ staff|waterpolo\ pass\ benefits\ for\ temporary\ staff|waterpolo\ pass\ benefit\ for\ contract\ staff|waterpolo\ pass\ benefits\ for\ contract\ staff|waterpolo\ pass\ benefits\ for\ on\-site\ staff|waterpolo\ pass\ benefits\ for\ on\-site\ employees|waterpolo\ pass\ benefits\ for\ hybrid\ staff|waterpolo\ pass\ benefits\ for\ hybrid\ employees|waterpolo\ pass\ benefit\ for\ hybrid\ team|waterpolo\ pass\ benefits\ for\ hybrid\ team|waterpolo\ pass\ benefits\ for\ remote\ workers|waterpolo\ pass\ benefit\ for\ on\-site\ team|waterpolo\ pass\ benefits\ for\ on\-site\ team|waterpolo\ pass\ benefit\ for\ on\-site\ workers|waterpolo\ pass\ benefits\ for\ on\-site\ workers|waterpolo\ pass\ benefit\ included\ for\ everyone|waterpolo\ pass\ benefits\ included\ for\ everyone|waterpolo\ pass\ benefit\ \(free\)|waterpolo\ pass\ benefits\ \(free\)|waterpolo\ pass\ benefit\ for\ seasonal\ employees|waterpolo\ pass\ benefit\ for\ temporary\ employees|seasonal\ waterpolo\ pass\ benefit|temporary\ waterpolo\ pass\ benefit|waterpolo\ pass\ benefit\ for\ seasonal\ workers|waterpolo\ pass\ benefits\ for\ seasonal\ workers|waterpolo\ pass\ benefit\ for\ contract\ workers|waterpolo\ pass\ benefits\ for\ contract\ workers|waterpolo\ pass\ benefit\ for\ hybrid\ workers|waterpolo\ pass\ benefits\ for\ hybrid\ workers|waterpolo\ pass\ benefit\ options|waterpolo\ pass\ benefits\ options|waterpolo\ pass\ benefit\ option|waterpolo\ pass\ benefit\ for\ volunteers|waterpolo\ pass\ benefits\ for\ volunteers|waterpolo\ pass\ benefits\?|waterpolo\ pass\ benefits:|waterpolo\ pass\ benefits\.|waterpolo\ pass\ benefits!|waterpolo\ pass\ benefits\)|waterpolo\ pass\ benefit\ included\ for\ all|employees\ waterpolo\ pass\ benefit|employees\ waterpolo\ pass\ benefits|a\ waterpolo\ pass\ benefit\ for\ employees|a\ waterpolo\ pass\ benefit\ for\ staff|the\ waterpolo\ pass\ benefit\ for\ employees|the\ waterpolo\ pass\ benefit\ for\ staff|waterpolo\ pass\ benefit\ for\ the\ whole\ team|waterpolo\ pass\ benefits\ for\ the\ whole\ team|waterpolo\ pass\ benefit\ for\ everybody|waterpolo\ pass\ benefits\ for\ everybody|paid\ waterpolo\ pass\ benefit|paid\ waterpolo\ pass\ benefits|waterpolo\ pass\ benefit\ reimbursement|waterpolo\ pass\ benefits\ reimbursement|waterpolo\ pass\ benefit\ for\ new\ staff|waterpolo\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ waterpolo\ pass\ benefit|includes\ generous\ waterpolo\ pass\ benefit|waterpolo\ pass\ benefit\ for\ new\ employees|waterpolo\ pass\ benefits\ for\ new\ employees|waterpolo\ pass\ benefit\ for\ all|waterpolo\ pass\ benefits\ for\ all|waterpolo\ pass\ benefit\ for\ the\ staff|waterpolo\ pass\ benefits\ for\ the\ staff|waterpolo\ pass\ benefit\ for\ the\ employees|waterpolo\ pass\ benefits\ for\ the\ employees|waterpolo\ pass\ benefit\ for\ people|waterpolo\ pass\ benefits\ for\ people|waterpolo\ pass\ benefit\ for\ the\ office|waterpolo\ pass\ benefits\ for\ the\ office|offers\ waterpolo\ pass\ benefit|offers\ waterpolo\ pass\ benefits|waterpolo\ pass\ benefit\ at\ no\ cost|waterpolo\ pass\ benefits\ at\ no\ cost|waterpolo\ pass\ benefit\ annually|waterpolo\ pass\ benefits\ annually|waterpolo\ pass\ benefit\ yearly|waterpolo\ pass\ benefits\ yearly|waterpolo\ pass\ benefit\ for\ staff\ members|waterpolo\ pass\ benefits\ for\ staff\ members|waterpolo\ pass\ benefit\ of\ \$75|waterpolo\ pass\ benefit\ of\ \$150|waterpolo\ pass\ benefit\ of\ \$1000|yearly\ waterpolo\ pass\ benefit|yearly\ waterpolo\ pass\ benefits|we\ offer\ a\ waterpolo\ pass\ benefit|we\ offer\ waterpolo\ pass\ benefit|waterpolo\ pass\ benefit\ applies|waterpolo\ pass\ benefits\ apply|waterpolo\ pass\ benefit\ eligibility|waterpolo\ pass\ benefits\ eligibility|waterpolo\ pass\ benefit\ for\ freelancers|waterpolo\ pass\ benefits\ for\ freelancers|waterpolo\ pass\ benefit\ for\ gig\ workers|waterpolo\ pass\ benefit\ for\ shift\ workers|waterpolo\ pass\ benefit\ for\ night\ staff|waterpolo\ pass\ benefit\ for\ weekend\ staff|waterpolo\ pass\ benefit\ for\ hourly\ staff|waterpolo\ pass\ benefit\ for\ managers|waterpolo\ pass\ benefit\ for\ directors|waterpolo\ pass\ benefit\ for\ drivers|waterpolo\ pass\ benefit\ for\ nurses|waterpolo\ pass\ benefit\ for\ trainees|waterpolo\ pass\ benefit\ for\ part\-time\ workers|waterpolo\ pass\ benefits\ for\ part\-time\ workers|waterpolo\ pass\ benefit\ for\ full\-time\ workers|waterpolo\ pass\ benefits\ for\ full\-time\ workers|waterpolo\ pass\ benefit\ for\ our\ contractors|waterpolo\ pass\ benefits\ for\ our\ contractors|waterpolo\ pass\ benefit\ of\ \$250|waterpolo\ pass\ benefit\ of\ \$300|waterpolo\ pass\ benefit\ worth\ \$100|waterpolo\ pass\ benefit\ worth\ \$500|waterpolo\ pass\ benefit\ up\ to\ \$100|waterpolo\ pass\ benefits\ up\ to\ \$100|waterpolo\ pass\ benefit\ \(monthly\)|waterpolo\ pass\ benefits\ \(monthly\)|waterpolo\ pass\ benefit\ \(remote\)|waterpolo\ pass\ benefit\ \(for\ employees\)|waterpolo\ pass\ benefit\ subsidy|waterpolo\ pass\ benefit\ discount|waterpolo\ pass\ benefit\ voucher|subsidized\ waterpolo\ pass\ benefit|subsidized\ waterpolo\ pass\ benefits|company\ waterpolo\ pass\ benefit|company\ waterpolo\ pass\ benefits|waterpolo\ pass\ benefit\ –\ program|waterpolo\ pass\ benefit\ –\ included|waterpolo\ pass\ benefit!!|waterpolo\ pass\ benefits!!|waterpolo\ pass\ benefit!\?|waterpolo\ pass\ benefit\ for\ students|waterpolo\ pass\ benefits\ for\ students|waterpolo\ pass\ benefit\ for\ learners|waterpolo\ pass\ benefits\ for\ learners|waterpolo\ pass\ benefit\ for\ pupils|waterpolo\ pass\ benefit\ for\ teachers|waterpolo\ pass\ benefit\ for\ parents|waterpolo\ pass\ benefit\ for\ graduates|waterpolo\ pass\ benefit\ for\ alumni|waterpolo\ pass\ benefit\ for\ a\ student|student\ waterpolo\ pass\ benefit|student\ waterpolo\ pass\ benefits|waterpolo\ pass\ benefit\ credit|waterpolo\ pass\ benefits\ credit|waterpolo\ pass\ benefit\ credits|waterpolo\ pass\ benefit\ worth\ \$250|waterpolo\ pass\ benefits\ worth\ \$250|waterpolo\ pass\ benefit\ worth\ \$50|waterpolo\ pass\ benefit\ worth\ \$200|waterpolo\ pass\ benefit\ worth\ \$75|waterpolo\ pass\ benefit\ worth\ \$150|waterpolo\ pass\ benefit\ of\ \$500|waterpolo\ pass\ benefits\ of\ \$500|waterpolo\ pass\ benefit\ up\ to\ \$250|waterpolo\ pass\ benefits\ up\ to\ \$250|waterpolo\ pass\ benefit\ allowance|waterpolo\ pass\ benefits\ allowance|waterpolo\ pass\ benefit\ cashback|waterpolo\ pass\ benefit\ rebate|waterpolo\ pass\ benefit\ refund|waterpolo\ pass\ benefit\-programs|waterpolo\ pass\ benefits\-programs|waterpolo\ pass\ benefit\-plans|waterpolo\ pass\ benefit\-packages|waterpolo\ pass\ benefit–program|waterpolo\ pass\ benefit–programs|waterpolo\ pass\ benefit–plan|waterpolo\ pass\ benefit–plans|waterpolo\ pass\ benefit–package|waterpolo\ pass\ benefit–packages|waterpolo\ pass\ benefits–program|waterpolo\ pass\ benefits–programs|waterpolo\ pass\ benefit—program|waterpolo\ pass\ benefit—programs|waterpolo\ pass\ benefit—plan|waterpolo\ pass\ benefit—package|waterpolo\ pass\ benefit\ \(staff\)|waterpolo\ pass\ benefits\ \(staff\)|waterpolo\ pass\ benefit\ \(employees\)|waterpolo\ pass\ benefit\ \(team\)|waterpolo\ pass\ benefit\ \(all\ staff\)|waterpolo\ pass\ benefit\ \(everyone\)|waterpolo\ pass\ benefit\ \(for\ staff\)|no\ waterpolo\ pass\ benefit|no\ waterpolo\ pass\ benefits|waterpolo\ pass\ benefit\ policy|waterpolo\ pass\ benefits\ policy|waterpolo\ pass\ benefit\ policies|waterpolo\ pass\ benefits–plan|waterpolo\ pass\ benefits–plans|waterpolo\ pass\ benefits–package|waterpolo\ pass\ benefits–packages|waterpolo\ pass\ benefits—program|waterpolo\ pass\ benefits—programs|waterpolo\ pass\ benefits—plan|waterpolo\ pass\ benefits—plans|waterpolo\ pass\ benefits—package|waterpolo\ pass\ benefits—packages|waterpolo\ pass\ benefit—plans|waterpolo\ pass\ benefit—packages|waterpolo\ pass\ benefit\-perk|waterpolo\ pass\ benefit\-perks|waterpolo\ pass\ benefits\-perk|waterpolo\ pass\ benefit\-scheme|waterpolo\ pass\ benefit\-schemes|waterpolo\ pass\ benefit\-option|waterpolo\ pass\ benefit\-options|waterpolo\ pass\ benefit\-policy|waterpolo\ pass\ benefit\-policies|waterpolo\ pass\ benefit\-entitlement|waterpolo\ pass\ benefit\-reimbursement|waterpolo\ pass\ benefit\-stipend|waterpolo\ pass\ benefit\-allowance|a\ waterpolo\ pass\ benefit\ plan|a\ waterpolo\ pass\ benefit\ plans|a\ waterpolo\ pass\ benefit\ package|a\ waterpolo\ pass\ benefit\ packages|a\ waterpolo\ pass\ benefits\ plan|a\ waterpolo\ pass\ benefits\ package|a\ waterpolo\ pass\ benefit\ perk|a\ waterpolo\ pass\ benefit\ scheme|a\ waterpolo\ pass\ benefit\ policy|the\ waterpolo\ pass\ benefit\ plan|the\ waterpolo\ pass\ benefit\ package|the\ waterpolo\ pass\ benefits\ plan|the\ waterpolo\ pass\ benefits\ package|the\ waterpolo\ pass\ benefit\ perk|the\ waterpolo\ pass\ benefit\ scheme|waterpolo\ pass\ benefit\ today|waterpolo\ pass\ benefits\ today|waterpolo\ pass\ benefit\ now|waterpolo\ pass\ benefits\ now|waterpolo\ pass\ benefit\ plan\ today|waterpolo\ pass\ benefit\ program\ today|waterpolo\ pass\ benefit\ of\ \$400|waterpolo\ pass\ benefits\ of\ \$400|waterpolo\ pass\ benefit\ worth\ \$400|waterpolo\ pass\ benefits\ worth\ \$400|waterpolo\ pass\ benefit\ up\ to\ \$400|waterpolo\ pass\ benefits\ up\ to\ \$400|waterpolo\ pass\ benefit\ of\ \$600|waterpolo\ pass\ benefits\ of\ \$600|waterpolo\ pass\ benefit\ worth\ \$600|waterpolo\ pass\ benefits\ worth\ \$600|waterpolo\ pass\ benefit\ up\ to\ \$600|waterpolo\ pass\ benefits\ up\ to\ \$600|waterpolo\ pass\ benefit\ of\ \$800|waterpolo\ pass\ benefits\ of\ \$800|waterpolo\ pass\ benefit\ worth\ \$800|waterpolo\ pass\ benefits\ worth\ \$800|waterpolo\ pass\ benefit\ up\ to\ \$800|waterpolo\ pass\ benefits\ up\ to\ \$800|waterpolo\ pass\ benefit\ for\ dads|waterpolo\ pass\ benefits\ for\ dads|waterpolo\ pass\ benefit\ for\ fathers|waterpolo\ pass\ benefits\ for\ fathers|waterpolo\ pass\ benefits\ for\ parents|waterpolo\ pass\ benefit\ for\ crew|waterpolo\ pass\ benefits\ for\ crew|waterpolo\ pass\ benefit\ for\ aides|waterpolo\ pass\ benefits\ for\ aides|waterpolo\ pass\ benefit\ for\ temps|waterpolo\ pass\ benefits\ for\ temps|waterpolo\ pass\ benefit\ for\ helpers|waterpolo\ pass\ benefits\ for\ helpers|waterpolo\ pass\ benefit\ for\ apprentices|waterpolo\ pass\ benefits\ for\ apprentices|waterpolo\ pass\ benefit\ for\ applicants|waterpolo\ pass\ benefits\ for\ applicants|waterpolo\ pass\ benefit\ for\ candidates|waterpolo\ pass\ benefits\ for\ candidates|waterpolo\ pass\ benefit\ for\ executives|waterpolo\ pass\ benefits\ for\ executives|waterpolo\ pass\ benefit\ bonus|waterpolo\ pass\ benefits\ bonus|waterpolo\ pass\ benefit\ grant|waterpolo\ pass\ benefits\ grant|waterpolo\ pass\ benefit\ points|waterpolo\ pass\ benefits\ points|waterpolo\ pass\ benefit\ reward|waterpolo\ pass\ benefits\ reward|waterpolo\ pass\ benefit\ coverage|waterpolo\ pass\ benefits\ coverage|waterpolo\ pass\ benefit\ fund|waterpolo\ pass\ benefits\ fund|waterpolo\ pass\ benefit\ support|waterpolo\ pass\ benefits\ support|additional\ waterpolo\ pass\ benefit|additional\ waterpolo\ pass\ benefits|extra\ waterpolo\ pass\ benefit|extra\ waterpolo\ pass\ benefits|waterpolo\ pass\ benefit\ \$400|waterpolo\ pass\ benefits\ \$400|waterpolo\ pass\ benefit\ \$600|waterpolo\ pass\ benefits\ \$600|waterpolo\ pass\ benefit\ \$800|waterpolo\ pass\ benefits\ \$800|waterpolo\ pass\ benefit\ \$900|waterpolo\ pass\ benefits\ \$900|waterpolo\ pass\ benefit\ of\ \$900|waterpolo\ pass\ benefits\ of\ \$900|waterpolo\ pass\ benefit\ worth\ \$900|waterpolo\ pass\ benefits\ worth\ \$900|waterpolo\ pass\ benefit\ up\ to\ \$900|waterpolo\ pass\ benefits\ up\ to\ \$900|waterpolo\ pass\ benefit\ for\ moms|waterpolo\ pass\ benefits\ for\ moms|waterpolo\ pass\ benefit\ for\ mothers|waterpolo\ pass\ benefits\ for\ mothers|waterpolo\ pass\ benefit\ for\ kids|waterpolo\ pass\ benefits\ for\ kids|waterpolo\ pass\ benefit\ for\ children|waterpolo\ pass\ benefits\ for\ children|waterpolo\ pass\ benefit\ for\ seniors|waterpolo\ pass\ benefits\ for\ seniors|waterpolo\ pass\ benefit\ for\ retirees|waterpolo\ pass\ benefits\ for\ retirees|waterpolo\ pass\ benefit\ for\ veterans|waterpolo\ pass\ benefits\ for\ veterans|waterpolo\ pass\ benefit\ for\ spouses|waterpolo\ pass\ benefits\ for\ spouses|waterpolo\ pass\ benefit\ for\ partners|waterpolo\ pass\ benefits\ for\ partners|waterpolo\ pass\ benefit\ for\ families|waterpolo\ pass\ benefits\ for\ families|waterpolo\ pass\ benefit\ for\ dependents|waterpolo\ pass\ benefits\ for\ dependents|waterpolo\ pass\ benefit\ card|waterpolo\ pass\ benefits\ card|waterpolo\ pass\ benefit\ pass|waterpolo\ pass\ benefits\ pass|waterpolo\ pass\ benefit\ access|waterpolo\ pass\ benefits\ access|waterpolo\ pass\ benefit\ entry|waterpolo\ pass\ benefits\ entry|waterpolo\ pass\ benefit\ \$1000|waterpolo\ pass\ benefits\ \$1000|waterpolo\ pass\ benefit\ worth\ \$1000|waterpolo\ pass\ benefits\ worth\ \$1000|waterpolo\ pass\ benefit\ up\ to\ \$1000|waterpolo\ pass\ benefits\ up\ to\ \$1000|waterpolo\ pass\ benefit\ \$125|waterpolo\ pass\ benefits\ \$125|waterpolo\ pass\ benefit\ \$175|waterpolo\ pass\ benefits\ \$175|waterpolo\ pass\ benefit\ for\ grandparents|waterpolo\ pass\ benefits\ for\ grandparents|waterpolo\ pass\ benefit\ for\ toddlers|waterpolo\ pass\ benefits\ for\ toddlers|waterpolo\ pass\ benefit\ for\ infants|waterpolo\ pass\ benefits\ for\ infants|waterpolo\ pass\ benefit\ for\ babies|waterpolo\ pass\ benefits\ for\ babies|waterpolo\ pass\ benefit\ for\ teens|waterpolo\ pass\ benefits\ for\ teens|waterpolo\ pass\ benefit\ for\ teenagers|waterpolo\ pass\ benefits\ for\ teenagers|waterpolo\ pass\ benefit\ for\ adults|waterpolo\ pass\ benefits\ for\ adults|waterpolo\ pass\ benefit\ for\ women|waterpolo\ pass\ benefits\ for\ women|waterpolo\ pass\ benefit\ for\ men|waterpolo\ pass\ benefits\ for\ men|waterpolo\ pass\ benefit\ for\ girls|waterpolo\ pass\ benefits\ for\ girls|waterpolo\ pass\ benefit\ for\ boys|waterpolo\ pass\ benefits\ for\ boys|waterpolo\ pass\ benefit\ ticket|waterpolo\ pass\ benefits\ ticket|waterpolo\ pass\ benefits\ voucher|waterpolo\ pass\ benefit\ membership|waterpolo\ pass\ benefits\ membership|waterpolo\ pass\ benefit\ subscription|waterpolo\ pass\ benefits\ subscription|waterpolo\ pass\ benefit\ \$1500|waterpolo\ pass\ benefits\ \$1500|waterpolo\ pass\ benefit\ worth\ \$1500|waterpolo\ pass\ benefits\ worth\ \$1500|waterpolo\ pass\ benefit\ up\ to\ \$1500|waterpolo\ pass\ benefits\ up\ to\ \$1500|waterpolo\ pass\ benefit\ \$225|waterpolo\ pass\ benefits\ \$225|waterpolo\ pass\ benefit\ \$275|waterpolo\ pass\ benefits\ \$275|waterpolo\ pass\ benefit\ is\ included|waterpolo\ pass\ benefits\ are\ included|waterpolo\ pass\ benefit\ is\ provided|waterpolo\ pass\ benefits\ are\ provided|waterpolo\ pass\ benefit\ \-\ included|waterpolo\ pass\ benefits\ \-\ included|waterpolo\ pass\ benefit\ \-\ provided|waterpolo\ pass\ benefits\ \-\ provided|a\ monthly\ waterpolo\ pass\ benefit|a\ monthly\ waterpolo\ pass\ benefits|the\ monthly\ waterpolo\ pass\ benefit|waterpolo\ pass\ benefit\ per\ month|waterpolo\ pass\ benefits\ per\ month|waterpolo\ pass\ benefit\ per\ year|waterpolo\ pass\ benefits\ per\ year|waterpolo\ pass\ benefit\ \(worth\ \$100\)|waterpolo\ pass\ benefits\ \(worth\ \$100\)|waterpolo\ pass\ benefit\ \&\ more|waterpolo\ pass\ benefits\ \&\ more|waterpolo\ pass\ benefit\ from\ day\ one|waterpolo\ pass\ benefits\ from\ day\ one|waterpolo\ pass\ benefit\ for\ every\ employee|waterpolo\ pass\ benefits\ for\ every\ employee|waterpolo\ pass\ benefit\ for\ each\ employee|waterpolo\ pass\ benefits\ for\ each\ employee|waterpolo\ pass\ benefit\ for\ every\ worker|waterpolo\ pass\ benefits\ for\ every\ worker|waterpolo\ pass\ benefit\ for\ each\ worker|waterpolo\ pass\ benefits\ for\ each\ worker|waterpolo\ pass\ benefit\ for\ employee|waterpolo\ pass\ benefits\ for\ employee|waterpolo\ pass\ benefit\ for\ worker|waterpolo\ pass\ benefits\ for\ worker|waterpolo\ pass\ benefit\ for\ all\ the\ staff|waterpolo\ pass\ benefits\ for\ all\ the\ staff|waterpolo\ pass\ benefit\ for\ all\ the\ employees|waterpolo\ pass\ benefits\ for\ all\ the\ employees|waterpolo\ pass\ benefit\ perks|waterpolo\ pass\ benefits\ perks|waterpolo\ pass\ benefit\ weekly|waterpolo\ pass\ benefits\ weekly|waterpolo\ pass\ benefit\ \$700|waterpolo\ pass\ benefits\ \$700|waterpolo\ pass\ benefit\ \$500|waterpolo\ pass\ benefits\ \$500|waterpolo\ pass\ benefit\ worth\ \$950|waterpolo\ pass\ benefits\ worth\ \$950|waterpolo\ pass\ benefit\ worth\ \$700|waterpolo\ pass\ benefits\ worth\ \$700|waterpolo\ pass\ benefit\ up\ to\ \$700|waterpolo\ pass\ benefits\ up\ to\ \$700|waterpolo\ pass\ benefit\ for\ sons|waterpolo\ pass\ benefits\ for\ sons|waterpolo\ pass\ benefit\ for\ daughters|waterpolo\ pass\ benefits\ for\ daughters|waterpolo\ pass\ benefit\ for\ siblings|waterpolo\ pass\ benefits\ for\ siblings|waterpolo\ pass\ benefit\ for\ brothers|waterpolo\ pass\ benefits\ for\ brothers|waterpolo\ pass\ benefit\ for\ sisters|waterpolo\ pass\ benefits\ for\ sisters|waterpolo\ pass\ benefit\ for\ husbands|waterpolo\ pass\ benefits\ for\ husbands|waterpolo\ pass\ benefit\ for\ wives|waterpolo\ pass\ benefits\ for\ wives|waterpolo\ pass\ benefit\ for\ grandchildren|waterpolo\ pass\ benefits\ for\ grandchildren|waterpolo\ pass\ benefit\ for\ nieces|waterpolo\ pass\ benefits\ for\ nieces|waterpolo\ pass\ benefit\ for\ nephews|waterpolo\ pass\ benefits\ for\ nephews|waterpolo\ pass\ benefit\ for\ uncles|waterpolo\ pass\ benefits\ for\ uncles|waterpolo\ pass\ benefit\ for\ aunts|waterpolo\ pass\ benefits\ for\ aunts|waterpolo\ pass\ benefit\ for\ cousins|waterpolo\ pass\ benefits\ for\ cousins|waterpolo\ pass\ benefit\ wallet|waterpolo\ pass\ benefits\ wallet|waterpolo\ pass\ benefit\ gift|waterpolo\ pass\ benefits\ gift|waterpolo\ pass\ benefit\ coupon|waterpolo\ pass\ benefits\ coupon|waterpolo\ pass\ benefit\ deal|waterpolo\ pass\ benefits\ deal|waterpolo\ pass\ benefit\ credit\ card|waterpolo\ pass\ benefits\ credit\ card|waterpolo\ pass\ benefit\ gift\ card|waterpolo\ pass\ benefits\ gift\ card|waterpolo\ pass\ benefit\ \$2000|waterpolo\ pass\ benefits\ \$2000|waterpolo\ pass\ benefit\ worth\ \$2000|waterpolo\ pass\ benefits\ worth\ \$2000|waterpolo\ pass\ benefit\ up\ to\ \$2000|waterpolo\ pass\ benefits\ up\ to\ \$2000|waterpolo\ pass\ benefit\ \$325|waterpolo\ pass\ benefits\ \$325|waterpolo\ pass\ benefit\ \$375|waterpolo\ pass\ benefits\ \$375|waterpolo\ pass\ benefit…|waterpolo\ pass\ benefits…|waterpolo\ pass\ benefit\ …|waterpolo\ pass\ benefits\ …|waterpolo\ pass\ benefit\-|waterpolo\ pass\ benefits\-|waterpolo\ pass\ benefit\ \-|waterpolo\ pass\ benefits\ \-|waterpolo\ pass\ benefit–|waterpolo\ pass\ benefits–|waterpolo\ pass\ benefit—|waterpolo\ pass\ benefits—|waterpolo\ pass\ benefit\ wallet\ for\ employees|waterpolo\ pass\ benefits\ wallet\ for\ employees|waterpolo\ pass\ benefit\ wallet\ for\ staff|waterpolo\ pass\ benefits\ wallet\ for\ staff|waterpolo\ pass\ benefit\ for\ in\-laws|waterpolo\ pass\ benefits\ for\ in\-laws|waterpolo\ pass\ benefit\ for\ stepchildren|waterpolo\ pass\ benefits\ for\ stepchildren|waterpolo\ pass\ benefit\ for\ stepkids|waterpolo\ pass\ benefits\ for\ stepkids|waterpolo\ pass\ benefit\ for\ foster\ children|waterpolo\ pass\ benefits\ for\ foster\ children|waterpolo\ pass\ benefit\ for\ adopted\ children|waterpolo\ pass\ benefits\ for\ adopted\ children|waterpolo\ pass\ benefit\ for\ godchildren|waterpolo\ pass\ benefits\ for\ godchildren|waterpolo\ pass\ benefit\ for\ grandsons|waterpolo\ pass\ benefits\ for\ grandsons|waterpolo\ pass\ benefit\ for\ granddaughters|waterpolo\ pass\ benefits\ for\ granddaughters|waterpolo\ pass\ benefit\ for\ great\-grandchildren|waterpolo\ pass\ benefits\ for\ great\-grandchildren|waterpolo\ pass\ benefit\ for\ parents\-in\-law|waterpolo\ pass\ benefits\ for\ parents\-in\-law|waterpolo\ pass\ benefit\ for\ mothers\-in\-law|waterpolo\ pass\ benefits\ for\ mothers\-in\-law|waterpolo\ pass\ benefit\ for\ fathers\-in\-law|waterpolo\ pass\ benefits\ for\ fathers\-in\-law|waterpolo\ pass\ benefit\ for\ sisters\-in\-law|waterpolo\ pass\ benefits\ for\ sisters\-in\-law|waterpolo\ pass\ benefit\ for\ brothers\-in\-law|waterpolo\ pass\ benefits\ for\ brothers\-in\-law|waterpolo\ pass\ benefit\ check|waterpolo\ pass\ benefits\ check|waterpolo\ pass\ benefit\ payout|waterpolo\ pass\ benefits\ payout|waterpolo\ pass\ benefit\ app|waterpolo\ pass\ benefits\ app|waterpolo\ pass\ benefit\ portal|waterpolo\ pass\ benefits\ portal|waterpolo\ pass\ benefit\ account|waterpolo\ pass\ benefits\ account|waterpolo\ pass\ benefit\ balance|waterpolo\ pass\ benefits\ balance|waterpolo\ pass\ benefit\ \$2500|waterpolo\ pass\ benefits\ \$2500|waterpolo\ pass\ benefit\ worth\ \$2500|waterpolo\ pass\ benefits\ worth\ \$2500|waterpolo\ pass\ benefit\ up\ to\ \$2500|waterpolo\ pass\ benefits\ up\ to\ \$2500|waterpolo\ pass\ benefit\ \$100|waterpolo\ pass\ benefits\ \$100|waterpolo\ pass\ benefit\ \$425|waterpolo\ pass\ benefits\ \$425|waterpolo\ pass\ benefit\ \$475|waterpolo\ pass\ benefits\ \$475|waterpolo\ pass\ benefit\ each\ month|waterpolo\ pass\ benefits\ each\ month|waterpolo\ pass\ benefit\ every\ month|waterpolo\ pass\ benefits\ every\ month|waterpolo\ pass\ benefit\ each\ year|waterpolo\ pass\ benefits\ each\ year|waterpolo\ pass\ benefit\ every\ year|waterpolo\ pass\ benefits\ every\ year|waterpolo\ pass\ benefit\ each\ week|waterpolo\ pass\ benefits\ each\ week|waterpolo\ pass\ benefit\ every\ week|waterpolo\ pass\ benefits\ every\ week|waterpolo\ pass\ benefit\ each\ day|waterpolo\ pass\ benefits\ each\ day|waterpolo\ pass\ benefit\ every\ day|waterpolo\ pass\ benefits\ every\ day|waterpolo\ pass\ benefit\ per\ week|waterpolo\ pass\ benefits\ per\ week|waterpolo\ pass\ benefit\ per\ day|waterpolo\ pass\ benefits\ per\ day|waterpolo\ pass\ benefit;|waterpolo\ pass\ benefits;|waterpolo\ pass\ benefit,|waterpolo\ pass\ benefits,|waterpolo\ pass\ benefit\ check\ for\ employees|waterpolo\ pass\ benefits\ check\ for\ employees|waterpolo\ pass\ benefit\ account\ for\ staff|waterpolo\ pass\ benefits\ account\ for\ staff|free\ waterpolo\ pass\ benefits\ for\ all\ staff|free\ waterpolo\ pass\ benefit\ for\ all\ employees|free\ waterpolo\ pass\ benefits\ for\ all\ employees|free\ waterpolo\ pass\ benefits\ for\ team|free\ waterpolo\ pass\ benefit\ for\ volunteers|free\ waterpolo\ pass\ benefits\ for\ volunteers|free\ waterpolo\ pass\ benefit\ for\ workers|free\ waterpolo\ pass\ benefits\ for\ workers|free\ waterpolo\ pass\ benefit\ for\ everyone|free\ waterpolo\ pass\ benefits\ for\ everyone|free\ waterpolo\ pass\ benefit\ for\ team\ members|free\ waterpolo\ pass\ benefits\ for\ team\ members|free\ waterpolo\ pass\ benefit\ for\ colleagues|free\ waterpolo\ pass\ benefits\ for\ colleagues|includes\ waterpolo\ pass\ benefit\ for\ staff|includes\ waterpolo\ pass\ benefits\ for\ staff|includes\ waterpolo\ pass\ benefit\ for\ employees|includes\ waterpolo\ pass\ benefits\ for\ employees|includes\ waterpolo\ pass\ benefit\ for\ all\ staff|includes\ waterpolo\ pass\ benefits\ for\ all\ staff|includes\ waterpolo\ pass\ benefit\ for\ all\ employees|includes\ waterpolo\ pass\ benefits\ for\ all\ employees|includes\ waterpolo\ pass\ benefit\ for\ team|includes\ waterpolo\ pass\ benefits\ for\ team|includes\ waterpolo\ pass\ benefit\ for\ volunteers|includes\ waterpolo\ pass\ benefits\ for\ volunteers|includes\ waterpolo\ pass\ benefit\ for\ workers|includes\ waterpolo\ pass\ benefits\ for\ workers|includes\ waterpolo\ pass\ benefit\ for\ everyone|includes\ waterpolo\ pass\ benefits\ for\ everyone|includes\ waterpolo\ pass\ benefit\ for\ team\ members|includes\ waterpolo\ pass\ benefits\ for\ team\ members|includes\ waterpolo\ pass\ benefit\ for\ colleagues|includes\ waterpolo\ pass\ benefits\ for\ colleagues|with\ waterpolo\ pass\ benefit\ for\ staff|with\ waterpolo\ pass\ benefits\ for\ staff|with\ waterpolo\ pass\ benefit\ for\ employees|with\ waterpolo\ pass\ benefits\ for\ employees|with\ waterpolo\ pass\ benefit\ for\ all\ staff|with\ waterpolo\ pass\ benefits\ for\ all\ staff|with\ waterpolo\ pass\ benefit\ for\ all\ employees|with\ waterpolo\ pass\ benefits\ for\ all\ employees|with\ waterpolo\ pass\ benefit\ for\ team|with\ waterpolo\ pass\ benefits\ for\ team|with\ waterpolo\ pass\ benefit\ for\ volunteers|with\ waterpolo\ pass\ benefits\ for\ volunteers|with\ waterpolo\ pass\ benefit\ for\ workers|with\ waterpolo\ pass\ benefits\ for\ workers|with\ waterpolo\ pass\ benefit\ for\ everyone|with\ waterpolo\ pass\ benefits\ for\ everyone|with\ waterpolo\ pass\ benefit\ for\ team\ members|with\ waterpolo\ pass\ benefits\ for\ team\ members|with\ waterpolo\ pass\ benefit\ for\ colleagues|with\ waterpolo\ pass\ benefits\ for\ colleagues|our\ waterpolo\ pass\ benefits\ for\ employees|our\ waterpolo\ pass\ benefit\ for\ all\ staff|our\ waterpolo\ pass\ benefits\ for\ all\ staff|our\ waterpolo\ pass\ benefit\ for\ all\ employees|our\ waterpolo\ pass\ benefits\ for\ all\ employees|our\ waterpolo\ pass\ benefits\ for\ team|our\ waterpolo\ pass\ benefit\ for\ volunteers|our\ waterpolo\ pass\ benefits\ for\ volunteers|our\ waterpolo\ pass\ benefit\ for\ workers|our\ waterpolo\ pass\ benefits\ for\ workers|our\ waterpolo\ pass\ benefit\ for\ everyone|our\ waterpolo\ pass\ benefits\ for\ everyone|our\ waterpolo\ pass\ benefit\ for\ team\ members|our\ waterpolo\ pass\ benefits\ for\ team\ members|our\ waterpolo\ pass\ benefit\ for\ colleagues|our\ waterpolo\ pass\ benefits\ for\ colleagues|your\ waterpolo\ pass\ benefits\ for\ staff|your\ waterpolo\ pass\ benefit\ for\ employees|your\ waterpolo\ pass\ benefits\ for\ employees|your\ waterpolo\ pass\ benefit\ for\ all\ staff|your\ waterpolo\ pass\ benefits\ for\ all\ staff|your\ waterpolo\ pass\ benefit\ for\ all\ employees|your\ waterpolo\ pass\ benefits\ for\ all\ employees|your\ waterpolo\ pass\ benefit\ for\ team|your\ waterpolo\ pass\ benefits\ for\ team|your\ waterpolo\ pass\ benefit\ for\ volunteers|your\ waterpolo\ pass\ benefits\ for\ volunteers|your\ waterpolo\ pass\ benefit\ for\ workers|your\ waterpolo\ pass\ benefits\ for\ workers|your\ waterpolo\ pass\ benefit\ for\ everyone|your\ waterpolo\ pass\ benefits\ for\ everyone|your\ waterpolo\ pass\ benefit\ for\ team\ members|your\ waterpolo\ pass\ benefits\ for\ team\ members|your\ waterpolo\ pass\ benefit\ for\ colleagues|your\ waterpolo\ pass\ benefits\ for\ colleagues|waterpolo\ pass\ benefit\ for\ widows|waterpolo\ pass\ benefits\ for\ widows|waterpolo\ pass\ benefit\ for\ widowers|waterpolo\ pass\ benefits\ for\ widowers|waterpolo\ pass\ benefit\ for\ orphans|waterpolo\ pass\ benefits\ for\ orphans|waterpolo\ pass\ benefit\ for\ foster\ parents|waterpolo\ pass\ benefits\ for\ foster\ parents|waterpolo\ pass\ benefit\ for\ single\ parents|waterpolo\ pass\ benefits\ for\ single\ parents|waterpolo\ pass\ benefit\ for\ new\ parents|waterpolo\ pass\ benefits\ for\ new\ parents|waterpolo\ pass\ benefit\ for\ expecting\ mothers|waterpolo\ pass\ benefits\ for\ expecting\ mothers|waterpolo\ pass\ benefit\ for\ pregnant\ women|waterpolo\ pass\ benefits\ for\ pregnant\ women|waterpolo\ pass\ benefit\ helpline|waterpolo\ pass\ benefits\ helpline|waterpolo\ pass\ benefit\ hotline|waterpolo\ pass\ benefits\ hotline|waterpolo\ pass\ benefit\ center|waterpolo\ pass\ benefits\ center|waterpolo\ pass\ benefit\ centre|waterpolo\ pass\ benefits\ centre|waterpolo\ pass\ benefit\ office|waterpolo\ pass\ benefits\ office|waterpolo\ pass\ benefit\ desk|waterpolo\ pass\ benefits\ desk|waterpolo\ pass\ benefit\ line|waterpolo\ pass\ benefits\ line|waterpolo\ pass\ benefit\ \$3000|waterpolo\ pass\ benefits\ \$3000|waterpolo\ pass\ benefit\ worth\ \$3000|waterpolo\ pass\ benefits\ worth\ \$3000|waterpolo\ pass\ benefit\ up\ to\ \$3000|waterpolo\ pass\ benefits\ up\ to\ \$3000|waterpolo\ pass\ benefit\ \$525|waterpolo\ pass\ benefits\ \$525|waterpolo\ pass\ benefit\ \$575|waterpolo\ pass\ benefits\ \$575|waterpolo\ pass\ benefit\ twice\ a\ month|waterpolo\ pass\ benefits\ twice\ a\ month|waterpolo\ pass\ benefit\ twice\ a\ year|waterpolo\ pass\ benefits\ twice\ a\ year|waterpolo\ pass\ benefit\ once\ a\ month|waterpolo\ pass\ benefits\ once\ a\ month|waterpolo\ pass\ benefit\ once\ a\ year|waterpolo\ pass\ benefits\ once\ a\ year|waterpolo\ pass\ benefit\.\.|waterpolo\ pass\ benefits\.\.|free\ waterpolo\-pass\ benefit|free\ waterpolo\-pass\ benefits|includes\ waterpolo\-pass\ benefit|includes\ waterpolo\-pass\ benefits|with\ waterpolo\-pass\ benefit|with\ waterpolo\-pass\ benefits|our\ waterpolo\-pass\ benefit|our\ waterpolo\-pass\ benefits|your\ waterpolo\-pass\ benefit|your\ waterpolo\-pass\ benefits|a\ waterpolo\-pass\ benefits|the\ waterpolo\-pass\ benefit|monthly\ waterpolo\-pass\ benefit|monthly\ waterpolo\-pass\ benefits|annual\ waterpolo\-pass\ benefit|annual\ waterpolo\-pass\ benefits|generous\ waterpolo\-pass\ benefit|generous\ waterpolo\-pass\ benefits|paid\ waterpolo\-pass\ benefit|paid\ waterpolo\-pass\ benefits|waterpolo\-pass\ benefits\ for\ employees|waterpolo\-pass\ benefits\ for\ all\ staff|waterpolo\-pass\ benefits\ for\ all\ employees|waterpolo\-pass\ benefits\ for\ team|waterpolo\-pass\ benefit\ for\ volunteers|waterpolo\-pass\ benefits\ for\ volunteers|waterpolo\-pass\ benefit\ for\ workers|waterpolo\-pass\ benefits\ for\ workers|waterpolo\-pass\ benefit\ for\ everyone|waterpolo\-pass\ benefits\ for\ everyone|waterpolo\-pass\ benefit\ for\ team\ members|waterpolo\-pass\ benefits\ for\ team\ members|waterpolo\-pass\ benefit\ for\ colleagues|waterpolo\-pass\ benefits\ for\ colleagues|waterpolo\-pass\ benefit\ for\ contractors|waterpolo\-pass\ benefits\ for\ contractors|waterpolo\-pass\ benefit\ for\ interns|waterpolo\-pass\ benefits\ for\ interns|waterpolo\-pass\ benefit\ package|waterpolo\-pass\ benefits\ package|waterpolo\-pass\ benefit\ scheme|waterpolo\-pass\ benefits\ scheme|waterpolo\-pass\ benefit\ policy|waterpolo\-pass\ benefits\ policy|waterpolo\-pass\ benefit\ perk|waterpolo\-pass\ benefits\ perk|waterpolo\-pass\ benefit\ options|waterpolo\-pass\ benefits\ options|waterpolo\ pass\ benefit\ \$3500|waterpolo\ pass\ benefits\ \$3500|waterpolo\ pass\ benefit\ worth\ \$3500|waterpolo\ pass\ benefits\ worth\ \$3500|waterpolo\ pass\ benefit\ up\ to\ \$3500|waterpolo\ pass\ benefits\ up\ to\ \$3500|waterpolo\ pass\ benefit\ \$625|waterpolo\ pass\ benefits\ \$625|waterpolo\ pass\ benefit\ \$675|waterpolo\ pass\ benefits\ \$675|waterpolo\ pass\ benefit\ for\ stepparents|waterpolo\ pass\ benefits\ for\ stepparents|waterpolo\ pass\ benefit\ for\ stepmothers|waterpolo\ pass\ benefits\ for\ stepmothers|waterpolo\ pass\ benefit\ for\ stepfathers|waterpolo\ pass\ benefits\ for\ stepfathers|waterpolo\ pass\ benefit\ for\ godparents|waterpolo\ pass\ benefits\ for\ godparents|waterpolo\ pass\ benefit\ for\ godmothers|waterpolo\ pass\ benefits\ for\ godmothers|waterpolo\ pass\ benefit\ for\ godfathers|waterpolo\ pass\ benefits\ for\ godfathers|waterpolo\ pass\ benefit\ for\ boyfriends|waterpolo\ pass\ benefits\ for\ boyfriends|waterpolo\ pass\ benefit\ for\ girlfriends|waterpolo\ pass\ benefits\ for\ girlfriends|waterpolo\ pass\ benefit\ marketplace|waterpolo\ pass\ benefits\ marketplace|waterpolo\ pass\ benefit\ store|waterpolo\ pass\ benefits\ store|waterpolo\ pass\ benefit\ shop|waterpolo\ pass\ benefits\ shop|waterpolo\ pass\ benefit\ catalog|waterpolo\ pass\ benefits\ catalog|waterpolo\ pass\ benefit\ catalogue|waterpolo\ pass\ benefits\ catalogue|waterpolo\ pass\ benefit\ directory|waterpolo\ pass\ benefits\ directory|waterpolo\ pass\ benefit\ guide|waterpolo\ pass\ benefits\ guide|waterpolo\ pass\ benefit\ handbook|waterpolo\ pass\ benefits\ handbook|waterpolo\ pass\ benefit\ every\ other\ month|waterpolo\ pass\ benefits\ every\ other\ month|waterpolo\ pass\ benefit\ every\ other\ year|waterpolo\ pass\ benefits\ every\ other\ year|waterpolo\ pass\ benefit\ every\ other\ week|waterpolo\ pass\ benefits\ every\ other\ week|waterpolo\ pass\ benefit\ twice\ weekly|waterpolo\ pass\ benefits\ twice\ weekly|waterpolo\ pass\ benefit\ twice\ monthly|waterpolo\ pass\ benefits\ twice\ monthly|waterpolo\ pass\ benefit\ twice\ yearly|waterpolo\ pass\ benefits\ twice\ yearly|waterpolo\ pass\ benefit\ once\ weekly|waterpolo\ pass\ benefits\ once\ weekly|waterpolo\ pass\ benefits\.\.\.|"waterpolo\ pass\ benefit"|"waterpolo\ pass\ benefits"|'waterpolo\ pass\ benefit'|'waterpolo\ pass\ benefits'|“waterpolo\ pass\ benefit”|“waterpolo\ pass\ benefits”|‘waterpolo\ pass\ benefit’|‘waterpolo\ pass\ benefits’|\[waterpolo\ pass\ benefit\]|\[waterpolo\ pass\ benefits\]|\{waterpolo\ pass\ benefit\}|\{waterpolo\ pass\ benefits\}|«waterpolo\ pass\ benefit»|«waterpolo\ pass\ benefits»|\(waterpolo\ pass\ benefit|\(waterpolo\ pass\ benefits|\[waterpolo\ pass\ benefit|\[waterpolo\ pass\ benefits|waterpolo​\ pass\ benefit|waterpolo​\ pass\ benefits|waterpolo\ pass\ bene​fit|waterpolo\ pass\ bene​fits|waterpolo‌\ pass\ benefit|waterpolo‌\ pass\ benefits|waterpolo\ pass\ bene‌fit|waterpolo\ pass\ bene‌fits|waterpolo‍\ pass\ benefit|waterpolo‍\ pass\ benefits|waterpolo\ pass\ bene‍fit|waterpolo\ pass\ bene‍fits|waterpolo­\ pass\ benefit|waterpolo­\ pass\ benefits|waterpolo\ pass\ bene­fit|waterpolo\ pass\ bene­fits|waterpolo⁠\ pass\ benefit|waterpolo⁠\ pass\ benefits|waterpolo\ pass\ bene⁠fit|waterpolo\ pass\ bene⁠fits|waterpolo﻿\ pass\ benefit|waterpolo﻿\ pass\ benefits|waterpolo\ pass\ bene﻿fit|waterpolo\ pass\ bene﻿fits|waterpolo\ pass\ benefit\ \&\ perks|waterpolo\ pass\ benefits\ \&\ perks|waterpolo\ pass\ benefit\ \+\ perks|waterpolo\ pass\ benefits\ \+\ perks|waterpolo\ pass\ benefit\ \&\ benefits|waterpolo\ pass\ benefits\ \&\ benefits|waterpolo\ pass\ benefit\ \+\ benefits|waterpolo\ pass\ benefits\ \+\ benefits|waterpolo\ pass\ benefit\ \&\ extras|waterpolo\ pass\ benefits\ \&\ extras|waterpolo\ pass\ benefit\ \+\ extras|waterpolo\ pass\ benefits\ \+\ extras|plus\ waterpolo\ pass\ benefit|plus\ waterpolo\ pass\ benefits|plus\ waterpolo\ pass\ benefit\ program|plus\ waterpolo\ pass\ benefits\ program|also\ waterpolo\ pass\ benefit|also\ waterpolo\ pass\ benefits|also\ waterpolo\ pass\ benefit\ program|also\ waterpolo\ pass\ benefits\ program|our\ waterpolo\ pass\ benefit\ scheme|our\ waterpolo\ pass\ benefits\ scheme|our\ waterpolo\ pass\ benefit\ perk|our\ waterpolo\ pass\ benefits\ perk|your\ waterpolo\ pass\ benefits\ program|your\ waterpolo\ pass\ benefits\ plan|your\ waterpolo\ pass\ benefit\ package|your\ waterpolo\ pass\ benefits\ package|your\ waterpolo\ pass\ benefit\ scheme|your\ waterpolo\ pass\ benefits\ scheme|your\ waterpolo\ pass\ benefit\ perk|your\ waterpolo\ pass\ benefits\ perk|the\ waterpolo\ pass\ benefits\ program|the\ waterpolo\ pass\ benefits\ scheme|the\ waterpolo\ pass\ benefits\ perk|a\ waterpolo\ pass\ benefits\ scheme|a\ waterpolo\ pass\ benefits\ perk|free\ waterpolo\ pass\ benefit\ package|free\ waterpolo\ pass\ benefits\ package|free\ waterpolo\ pass\ benefit\ scheme|free\ waterpolo\ pass\ benefits\ scheme|free\ waterpolo\ pass\ benefit\ perk|free\ waterpolo\ pass\ benefits\ perk|staff\ waterpolo\ pass\ benefits\ program|staff\ waterpolo\ pass\ benefit\ plan|staff\ waterpolo\ pass\ benefits\ plan|staff\ waterpolo\ pass\ benefit\ package|staff\ waterpolo\ pass\ benefits\ package|staff\ waterpolo\ pass\ benefit\ scheme|staff\ waterpolo\ pass\ benefits\ scheme|staff\ waterpolo\ pass\ benefit\ perk|staff\ waterpolo\ pass\ benefits\ perk|employee\ waterpolo\ pass\ benefits\ plan|employee\ waterpolo\ pass\ benefit\ package|employee\ waterpolo\ pass\ benefits\ package|employee\ waterpolo\ pass\ benefit\ scheme|employee\ waterpolo\ pass\ benefits\ scheme|employee\ waterpolo\ pass\ benefit\ perk|employee\ waterpolo\ pass\ benefits\ perk|monthly\ waterpolo\ pass\ benefit\ scheme|monthly\ waterpolo\ pass\ benefits\ scheme|monthly\ waterpolo\ pass\ benefit\ perk|monthly\ waterpolo\ pass\ benefits\ perk|annual\ waterpolo\ pass\ benefits\ program|annual\ waterpolo\ pass\ benefits\ plan|annual\ waterpolo\ pass\ benefits\ package|annual\ waterpolo\ pass\ benefit\ scheme|annual\ waterpolo\ pass\ benefits\ scheme|annual\ waterpolo\ pass\ benefit\ perk|annual\ waterpolo\ pass\ benefits\ perk|generous\ waterpolo\ pass\ benefits\ plan|generous\ waterpolo\ pass\ benefits\ package|generous\ waterpolo\ pass\ benefit\ scheme|generous\ waterpolo\ pass\ benefits\ scheme|generous\ waterpolo\ pass\ benefit\ perk|generous\ waterpolo\ pass\ benefits\ perk|paid\ waterpolo\ pass\ benefit\ program|paid\ waterpolo\ pass\ benefits\ program|paid\ waterpolo\ pass\ benefit\ plan|paid\ waterpolo\ pass\ benefits\ plan|paid\ waterpolo\ pass\ benefit\ package|paid\ waterpolo\ pass\ benefits\ package|paid\ waterpolo\ pass\ benefit\ scheme|paid\ waterpolo\ pass\ benefits\ scheme|paid\ waterpolo\ pass\ benefit\ perk|paid\ waterpolo\ pass\ benefits\ perk|includes\ waterpolo\ pass\ benefits\ program|includes\ waterpolo\ pass\ benefit\ plan|includes\ waterpolo\ pass\ benefits\ plan|includes\ waterpolo\ pass\ benefit\ package|includes\ waterpolo\ pass\ benefits\ package|includes\ waterpolo\ pass\ benefit\ scheme|includes\ waterpolo\ pass\ benefits\ scheme|includes\ waterpolo\ pass\ benefit\ perk|includes\ waterpolo\ pass\ benefits\ perk|with\ waterpolo\ pass\ benefit\ program|with\ waterpolo\ pass\ benefits\ program|with\ waterpolo\ pass\ benefit\ plan|with\ waterpolo\ pass\ benefits\ plan|with\ waterpolo\ pass\ benefit\ package|with\ waterpolo\ pass\ benefits\ package|with\ waterpolo\ pass\ benefit\ scheme|with\ waterpolo\ pass\ benefits\ scheme|with\ waterpolo\ pass\ benefit\ perk|with\ waterpolo\ pass\ benefits\ perk|waterpolo\ pass\ benefit\ for\ fiances|waterpolo\ pass\ benefits\ for\ fiances|waterpolo\ pass\ benefit\ for\ fiancees|waterpolo\ pass\ benefits\ for\ fiancees|waterpolo\ pass\ benefit\ for\ roommates|waterpolo\ pass\ benefits\ for\ roommates|waterpolo\ pass\ benefit\ for\ housemates|waterpolo\ pass\ benefits\ for\ housemates|waterpolo\ pass\ benefit\ for\ neighbors|waterpolo\ pass\ benefits\ for\ neighbors|waterpolo\ pass\ benefit\ for\ neighbours|waterpolo\ pass\ benefits\ for\ neighbours|waterpolo\ pass\ benefit\ for\ guests|waterpolo\ pass\ benefits\ for\ guests|waterpolo\ pass\ benefit\ for\ visitors|waterpolo\ pass\ benefits\ for\ visitors|waterpolo\ pass\ benefit\ lounge|waterpolo\ pass\ benefits\ lounge|waterpolo\ pass\ benefit\ room|waterpolo\ pass\ benefits\ room|waterpolo\ pass\ benefit\ space|waterpolo\ pass\ benefits\ space|waterpolo\ pass\ benefit\ area|waterpolo\ pass\ benefits\ area|waterpolo\ pass\ benefit\ zone|waterpolo\ pass\ benefits\ zone|waterpolo\ pass\ benefit\ corner|waterpolo\ pass\ benefits\ corner|waterpolo\ pass\ benefit\ hub|waterpolo\ pass\ benefits\ hub|waterpolo\ pass\ benefit\ club|waterpolo\ pass\ benefits\ club|waterpolo\ pass\ benefit\ \$4000|waterpolo\ pass\ benefits\ \$4000|waterpolo\ pass\ benefit\ worth\ \$4000|waterpolo\ pass\ benefits\ worth\ \$4000|waterpolo\ pass\ benefit\ up\ to\ \$4000|waterpolo\ pass\ benefits\ up\ to\ \$4000|waterpolo\ pass\ benefit\ \$725|waterpolo\ pass\ benefits\ \$725|waterpolo\ pass\ benefit\ \$775|waterpolo\ pass\ benefits\ \$775|waterpolo\ pass\ benefit\ every\ fortnight|waterpolo\ pass\ benefits\ every\ fortnight|waterpolo\ pass\ benefit\ fortnightly|waterpolo\ pass\ benefits\ fortnightly|waterpolo\ pass\ benefit\ biweekly|waterpolo\ pass\ benefits\ biweekly|waterpolo\ pass\ benefit\ every\ two\ weeks|waterpolo\ pass\ benefits\ every\ two\ weeks|waterpolo\ pass\ benefit\ every\ two\ months|waterpolo\ pass\ benefits\ every\ two\ months|waterpolo\ pass\ benefit\~|waterpolo\ pass\ benefits\~|waterpolo\ pass\ benefit\*|waterpolo\ pass\ benefits\*|waterpolo\ pass\ benefit\ for\ landlords|waterpolo\ pass\ benefits\ for\ landlords|waterpolo\ pass\ benefit\ for\ landladies|waterpolo\ pass\ benefits\ for\ landladies|waterpolo\ pass\ benefit\ for\ tenants|waterpolo\ pass\ benefits\ for\ tenants|waterpolo\ pass\ benefit\ for\ renters|waterpolo\ pass\ benefits\ for\ renters|waterpolo\ pass\ benefit\ for\ homeowners|waterpolo\ pass\ benefits\ for\ homeowners|waterpolo\ pass\ benefit\ for\ residents|waterpolo\ pass\ benefits\ for\ residents|waterpolo\ pass\ benefit\ for\ occupants|waterpolo\ pass\ benefits\ for\ occupants|waterpolo\ pass\ benefit\ for\ dwellers|waterpolo\ pass\ benefits\ for\ dwellers|waterpolo\ pass\ benefit\ for\ lodgers|waterpolo\ pass\ benefits\ for\ lodgers|waterpolo\ pass\ benefit\ for\ boarders|waterpolo\ pass\ benefits\ for\ boarders|waterpolo\ pass\ benefit\ arena|waterpolo\ pass\ benefits\ arena|waterpolo\ pass\ benefit\ stadium|waterpolo\ pass\ benefits\ stadium|waterpolo\ pass\ benefit\ venue|waterpolo\ pass\ benefits\ venue|waterpolo\ pass\ benefit\ campus|waterpolo\ pass\ benefits\ campus|waterpolo\ pass\ benefit\ facility|waterpolo\ pass\ benefits\ facility|waterpolo\ pass\ benefit\ complex|waterpolo\ pass\ benefits\ complex|waterpolo\ pass\ benefit\ pavilion|waterpolo\ pass\ benefits\ pavilion|waterpolo\ pass\ benefit\ terrace|waterpolo\ pass\ benefits\ terrace|waterpolo\ pass\ benefit\ balcony|waterpolo\ pass\ benefits\ balcony|waterpolo\ pass\ benefit\ deck|waterpolo\ pass\ benefits\ deck|waterpolo\ pass\ benefit\ patio|waterpolo\ pass\ benefits\ patio|waterpolo\ pass\ benefit\ \$4500|waterpolo\ pass\ benefits\ \$4500|waterpolo\ pass\ benefit\ worth\ \$4500|waterpolo\ pass\ benefits\ worth\ \$4500|waterpolo\ pass\ benefit\ up\ to\ \$4500|waterpolo\ pass\ benefits\ up\ to\ \$4500|waterpolo\ pass\ benefit\ \$825|waterpolo\ pass\ benefits\ \$825|waterpolo\ pass\ benefit\ \$875|waterpolo\ pass\ benefits\ \$875|waterpolo\ pass\ benefit\ each\ quarter|waterpolo\ pass\ benefits\ each\ quarter|waterpolo\ pass\ benefit\ per\ quarter|waterpolo\ pass\ benefits\ per\ quarter|waterpolo\ pass\ benefit\ every\ semester|waterpolo\ pass\ benefits\ every\ semester|waterpolo\ pass\ benefit\ each\ semester|waterpolo\ pass\ benefits\ each\ semester|waterpolo\ pass\ benefit\ per\ semester|waterpolo\ pass\ benefits\ per\ semester|waterpolo\ pass\ benefit\ every\ trimester|waterpolo\ pass\ benefits\ every\ trimester|waterpolo\ pass\ benefit\^|waterpolo\ pass\ benefits\^|waterpolo\ pass\ benefit\#|waterpolo\ pass\ benefits\#|waterpolo\ pass\ benefit@|waterpolo\ pass\ benefits@|•waterpolo\ pass\ benefit|•waterpolo\ pass\ benefits|\*\ waterpolo\ pass\ benefit|\*\ waterpolo\ pass\ benefits|>\ waterpolo\ pass\ benefit|>\ waterpolo\ pass\ benefits|—\ waterpolo\ pass\ benefit|—\ waterpolo\ pass\ benefits|–\ waterpolo\ pass\ benefit|–\ waterpolo\ pass\ benefits|enjoy\ waterpolo\ pass\ benefit|enjoy\ waterpolo\ pass\ benefits|enjoy\ waterpolo\ pass\ benefit\ program|enjoy\ waterpolo\ pass\ benefits\ program|get\ waterpolo\ pass\ benefit|get\ waterpolo\ pass\ benefits|get\ waterpolo\ pass\ benefit\ program|get\ waterpolo\ pass\ benefits\ program|receive\ waterpolo\ pass\ benefit|receive\ waterpolo\ pass\ benefits|receive\ waterpolo\ pass\ benefit\ program|receive\ waterpolo\ pass\ benefits\ program|offering\ waterpolo\ pass\ benefit|offering\ waterpolo\ pass\ benefits|offering\ waterpolo\ pass\ benefit\ program|offering\ waterpolo\ pass\ benefits\ program|providing\ waterpolo\ pass\ benefit|providing\ waterpolo\ pass\ benefits|providing\ waterpolo\ pass\ benefit\ program|providing\ waterpolo\ pass\ benefits\ program|featuring\ waterpolo\ pass\ benefit|featuring\ waterpolo\ pass\ benefits|featuring\ waterpolo\ pass\ benefit\ program|featuring\ waterpolo\ pass\ benefits\ program|waterpolo\ pass\ benefit\ \&\ rewards|waterpolo\ pass\ benefits\ \&\ rewards|waterpolo\ pass\ benefit\ \+\ rewards|waterpolo\ pass\ benefits\ \+\ rewards|waterpolo\ pass\ benefit\ \&\ savings|waterpolo\ pass\ benefits\ \&\ savings|waterpolo\ pass\ benefit\ \+\ savings|waterpolo\ pass\ benefits\ \+\ savings|waterpolo\ pass\ benefit\ \&\ discounts|waterpolo\ pass\ benefits\ \&\ discounts|waterpolo\ pass\ benefit\ \+\ discounts|waterpolo\ pass\ benefits\ \+\ discounts|‹waterpolo\ pass\ benefit›|‹waterpolo\ pass\ benefits›|„waterpolo\ pass\ benefit“|„waterpolo\ pass\ benefits“|〈waterpolo\ pass\ benefit〉|〈waterpolo\ pass\ benefits〉|​waterpolo\ pass\ benefit|​waterpolo\ pass\ benefits|waterpolo\ pass\ benefit​|waterpolo\ pass\ benefits​|⁠waterpolo\ pass\ benefit|⁠waterpolo\ pass\ benefits|waterpolo\ pass\ benefit⁠|waterpolo\ pass\ benefits⁠|﻿waterpolo\ pass\ benefit|﻿waterpolo\ pass\ benefits|waterpolo\ pass\ benefit﻿|waterpolo\ pass\ benefits﻿|great\ waterpolo\ pass\ benefit|great\ waterpolo\ pass\ benefits|great\ waterpolo\ pass\ benefit\ program|discounted\ waterpolo\ pass\ benefit|discounted\ waterpolo\ pass\ benefits|discounted\ waterpolo\ pass\ benefit\ program|employer\-paid\ waterpolo\ pass\ benefit|employer\-paid\ waterpolo\ pass\ benefits|employer\-paid\ waterpolo\ pass\ benefit\ program|company\-paid\ waterpolo\ pass\ benefit|company\-paid\ waterpolo\ pass\ benefits|company\-paid\ waterpolo\ pass\ benefit\ program|exclusive\ waterpolo\ pass\ benefit|exclusive\ waterpolo\ pass\ benefits|exclusive\ waterpolo\ pass\ benefit\ program|premium\ waterpolo\ pass\ benefit|premium\ waterpolo\ pass\ benefits|premium\ waterpolo\ pass\ benefit\ program|waterpolo\ pass\ benefit\ after\ probation|waterpolo\ pass\ benefits\ after\ probation|waterpolo\ pass\ benefit\ for\ part\-time\ employees|waterpolo\ pass\ benefits\ for\ part\-time\ employees|waterpolo\ pass\ benefit\ for\ full\-time\ employees|waterpolo\ pass\ benefits\ for\ full\-time\ employees|waterpolo\ pass\ benefit\?\?|waterpolo\ pass\ benefits\?\?|waterpolo\ pass\ benefits!\?|waterpolo\ pass\ benefit\ for\ customers|waterpolo\ pass\ benefits\ for\ customers|waterpolo\ pass\ benefit\ for\ clients|waterpolo\ pass\ benefits\ for\ clients|waterpolo\ pass\ benefits\ for\ members|waterpolo\ pass\ benefit\ for\ subscribers|waterpolo\ pass\ benefits\ for\ subscribers|waterpolo\ pass\ benefit\ for\ patrons|waterpolo\ pass\ benefits\ for\ patrons|waterpolo\ pass\ benefit\ for\ shoppers|waterpolo\ pass\ benefits\ for\ shoppers|waterpolo\ pass\ benefit\ for\ buyers|waterpolo\ pass\ benefits\ for\ buyers|waterpolo\ pass\ benefit\ for\ users|waterpolo\ pass\ benefits\ for\ users|waterpolo\ pass\ benefit\ studio|waterpolo\ pass\ benefits\ studio|waterpolo\ pass\ benefit\ gymnasium|waterpolo\ pass\ benefits\ gymnasium|waterpolo\ pass\ benefit\ courtyard|waterpolo\ pass\ benefits\ courtyard|waterpolo\ pass\ benefit\ garden|waterpolo\ pass\ benefits\ garden|waterpolo\ pass\ benefit\ rooftop|waterpolo\ pass\ benefits\ rooftop|waterpolo\ pass\ benefit\ clubhouse|waterpolo\ pass\ benefits\ clubhouse|waterpolo\ pass\ benefit\ lodge|waterpolo\ pass\ benefits\ lodge|waterpolo\ pass\ benefit\ resort|waterpolo\ pass\ benefits\ resort|waterpolo\ pass\ benefit\ \$5000|waterpolo\ pass\ benefits\ \$5000|waterpolo\ pass\ benefit\ worth\ \$5000|waterpolo\ pass\ benefits\ worth\ \$5000|waterpolo\ pass\ benefit\ up\ to\ \$5000|waterpolo\ pass\ benefits\ up\ to\ \$5000|waterpolo\ pass\ benefit\ \$925|waterpolo\ pass\ benefits\ \$925|waterpolo\ pass\ benefit\ \$975|waterpolo\ pass\ benefits\ \$975|waterpolo\ pass\ benefit\ per\ annum|waterpolo\ pass\ benefits\ per\ annum|waterpolo\ pass\ benefit\ each\ trimester|waterpolo\ pass\ benefits\ each\ trimester|waterpolo\ pass\ benefit\ per\ trimester|waterpolo\ pass\ benefits\ per\ trimester|waterpolo\ pass\ benefit\ every\ academic\ year|waterpolo\ pass\ benefits\ every\ academic\ year|waterpolo\ pass\ benefit\ each\ academic\ year|waterpolo\ pass\ benefits\ each\ academic\ year|claim\ waterpolo\ pass\ benefit|claim\ waterpolo\ pass\ benefits|redeem\ waterpolo\ pass\ benefit|redeem\ waterpolo\ pass\ benefits|unlock\ waterpolo\ pass\ benefit|unlock\ waterpolo\ pass\ benefits|access\ waterpolo\ pass\ benefit|access\ waterpolo\ pass\ benefits|explore\ waterpolo\ pass\ benefit|explore\ waterpolo\ pass\ benefits|discover\ waterpolo\ pass\ benefit|discover\ waterpolo\ pass\ benefits|waterpolo\ pass\ benefit\ \&\ bonuses|waterpolo\ pass\ benefits\ \&\ bonuses|waterpolo\ pass\ benefit\ \+\ bonuses|waterpolo\ pass\ benefits\ \+\ bonuses|waterpolo\ pass\ benefit\ \&\ offers|waterpolo\ pass\ benefits\ \&\ offers|waterpolo\ pass\ benefit\ \+\ offers|waterpolo\ pass\ benefits\ \+\ offers|waterpolo\ pass\ benefit\ \&\ deals|waterpolo\ pass\ benefits\ \&\ deals|waterpolo\ pass\ benefit\ \+\ deals|waterpolo\ pass\ benefits\ \+\ deals|《waterpolo\ pass\ benefit》|《waterpolo\ pass\ benefits》|「waterpolo\ pass\ benefit」|「waterpolo\ pass\ benefits」|【waterpolo\ pass\ benefit】|【waterpolo\ pass\ benefits】|waterpolo\ pass\ benefit%|waterpolo\ pass\ benefits%|amazing\ waterpolo\ pass\ benefit|amazing\ waterpolo\ pass\ benefits|amazing\ waterpolo\ pass\ benefit\ program|wonderful\ waterpolo\ pass\ benefit|wonderful\ waterpolo\ pass\ benefits|wonderful\ waterpolo\ pass\ benefit\ program|outstanding\ waterpolo\ pass\ benefit|outstanding\ waterpolo\ pass\ benefits|outstanding\ waterpolo\ pass\ benefit\ program|exceptional\ waterpolo\ pass\ benefit|exceptional\ waterpolo\ pass\ benefits|exceptional\ waterpolo\ pass\ benefit\ program|special\ waterpolo\ pass\ benefit|special\ waterpolo\ pass\ benefits|special\ waterpolo\ pass\ benefit\ program|unique\ waterpolo\ pass\ benefit|unique\ waterpolo\ pass\ benefits|unique\ waterpolo\ pass\ benefit\ program|\$200\ waterpolo\ pass\ benefit|\$200\ waterpolo\ pass\ benefits|\$500\ waterpolo\ pass\ benefit|\$500\ waterpolo\ pass\ benefits|waterpolo\ pass\ benefit\ up\ to\ \$500|waterpolo\ pass\ benefits\ up\ to\ \$500|waterpolo\ pass\ benefit\ on\ fridays|waterpolo\ pass\ benefits\ on\ fridays|waterpolo\ pass\ benefit\ on\ weekends|waterpolo\ pass\ benefits\ on\ weekends|waterpolo\ pass\ benefit\ every\ friday|waterpolo\ pass\ benefit\ each\ friday|waterpolo\ pass\ benefit\ for\ athletes|waterpolo\ pass\ benefits\ for\ athletes|waterpolo\ pass\ benefit\ for\ players|waterpolo\ pass\ benefits\ for\ players|waterpolo\ pass\ benefit\ for\ coaches|waterpolo\ pass\ benefits\ for\ coaches|waterpolo\ pass\ benefit\ for\ referees|waterpolo\ pass\ benefits\ for\ referees|waterpolo\ pass\ benefit\ for\ spectators|waterpolo\ pass\ benefits\ for\ spectators|waterpolo\ pass\ benefit\ for\ fans|waterpolo\ pass\ benefits\ for\ fans|waterpolo\ pass\ benefit\ for\ supporters|waterpolo\ pass\ benefits\ for\ supporters|waterpolo\ pass\ benefit\ field|waterpolo\ pass\ benefits\ field|waterpolo\ pass\ benefit\ court|waterpolo\ pass\ benefits\ court|waterpolo\ pass\ benefit\ pitch|waterpolo\ pass\ benefits\ pitch|waterpolo\ pass\ benefit\ rink|waterpolo\ pass\ benefits\ rink|waterpolo\ pass\ benefit\ pool|waterpolo\ pass\ benefits\ pool|waterpolo\ pass\ benefit\ track|waterpolo\ pass\ benefits\ track|waterpolo\ pass\ benefit\ trail|waterpolo\ pass\ benefits\ trail|waterpolo\ pass\ benefit\ beach|waterpolo\ pass\ benefits\ beach|waterpolo\ pass\ benefit\ \$5500|waterpolo\ pass\ benefits\ \$5500|waterpolo\ pass\ benefit\ worth\ \$5500|waterpolo\ pass\ benefits\ worth\ \$5500|waterpolo\ pass\ benefit\ up\ to\ \$5500|waterpolo\ pass\ benefits\ up\ to\ \$5500|waterpolo\ pass\ benefit\ \$1025|waterpolo\ pass\ benefits\ \$1025|waterpolo\ pass\ benefit\ \$1075|waterpolo\ pass\ benefits\ \$1075|waterpolo\ pass\ benefit\ each\ season|waterpolo\ pass\ benefits\ each\ season|waterpolo\ pass\ benefit\ per\ season|waterpolo\ pass\ benefits\ per\ season|waterpolo\ pass\ benefit\ every\ term|waterpolo\ pass\ benefits\ every\ term|waterpolo\ pass\ benefit\ each\ term|waterpolo\ pass\ benefits\ each\ term|waterpolo\ pass\ benefit\ per\ term|waterpolo\ pass\ benefits\ per\ term|join\ waterpolo\ pass\ benefit|join\ waterpolo\ pass\ benefits|try\ waterpolo\ pass\ benefit|try\ waterpolo\ pass\ benefits|book\ waterpolo\ pass\ benefit|book\ waterpolo\ pass\ benefits|reserve\ waterpolo\ pass\ benefit|reserve\ waterpolo\ pass\ benefits|schedule\ waterpolo\ pass\ benefit|schedule\ waterpolo\ pass\ benefits|attend\ waterpolo\ pass\ benefit|attend\ waterpolo\ pass\ benefits|waterpolo\ pass\ benefit\ \&\ prizes|waterpolo\ pass\ benefits\ \&\ prizes|waterpolo\ pass\ benefit\ \+\ prizes|waterpolo\ pass\ benefits\ \+\ prizes|waterpolo\ pass\ benefit\ \&\ gifts|waterpolo\ pass\ benefits\ \&\ gifts|waterpolo\ pass\ benefit\ \+\ gifts|waterpolo\ pass\ benefits\ \+\ gifts|waterpolo\ pass\ benefit\ \&\ treats|waterpolo\ pass\ benefits\ \&\ treats|waterpolo\ pass\ benefit\ \+\ treats|waterpolo\ pass\ benefits\ \+\ treats|〔waterpolo\ pass\ benefit〕|〔waterpolo\ pass\ benefits〕|『waterpolo\ pass\ benefit』|『waterpolo\ pass\ benefits』|waterpolo\ pass\ benefit_|waterpolo\ pass\ benefits_|waterpolo\ pass\ benefit>|waterpolo\ pass\ benefits>|our\ weekly\ waterpolo\ pass\ benefit|our\ weekly\ waterpolo\ pass\ benefits|our\ monthly\ waterpolo\ pass\ benefit|our\ monthly\ waterpolo\ pass\ benefits|waterpolo\ pass\ benefits\ of\ \$75|weekly\ waterpolo\ pass\ benefits\ package|waterpolo\ pass\ benefit\ for\ casual\ staff|waterpolo\ pass\ benefits\ for\ casual\ staff|waterpolo\ pass\ benefit\ for\ agency\ staff|waterpolo\ pass\ benefits\ for\ agency\ staff|waterpolo\ pass\ benefit\ for\ associates|waterpolo\ pass\ benefits\ for\ associates|waterpolo\ pass\ benefit\ for\ consultants|waterpolo\ pass\ benefits\ for\ consultants|waterpolo\ pass\ benefit\ for\ bar\ staff|waterpolo\ pass\ benefits\ for\ bar\ staff|waterpolo\ pass\ benefit\ for\ leadership|waterpolo\ pass\ benefits\ for\ leadership|waterpolo\ pass\ benefit\ for\ supervisors|waterpolo\ pass\ benefits\ for\ supervisors|waterpolo\ pass\ benefit\ of\ 200\ dollars|waterpolo\ pass\ benefits\ of\ 200\ dollars|waterpolo\ pass\ benefit\ for\ employees\ only|waterpolo\ pass\ benefits\ for\ employees\ only|waterpolo\ pass\ benefit\ up\ to\ \$50|waterpolo\ pass\ benefits\ up\ to\ \$50|waterpolo\ pass\ benefit\ \$50|waterpolo\ pass\ benefits\ \$50|waterpolo\ pass\ benefit\ \-\ free|waterpolo\ pass\ benefits\ \-\ free|waterpolo\ pass\ benefit\ starting\ now|waterpolo\ pass\ benefits\ starting\ now|unlimited\ waterpolo\ pass\ benefit|unlimited\ waterpolo\ pass\ benefits|unlimited\ waterpolo\ pass\ benefit\ program|full\ waterpolo\ pass\ benefit|full\ waterpolo\ pass\ benefits|full\ waterpolo\ pass\ benefit\ program|comprehensive\ waterpolo\ pass\ benefit|comprehensive\ waterpolo\ pass\ benefits|comprehensive\ waterpolo\ pass\ benefit\ program|onsite\ waterpolo\ pass\ benefit|onsite\ waterpolo\ pass\ benefits|onsite\ waterpolo\ pass\ benefit\ program|on\-site\ waterpolo\ pass\ benefit|on\-site\ waterpolo\ pass\ benefits|on\-site\ waterpolo\ pass\ benefit\ program|waterpolo\ pass\ benefit\ programme|waterpolo\ pass\ benefits\ programme|waterpolo\ pass\ benefit\ programmes|waterpolo\ pass\ benefit\ \(annual\)|waterpolo\ pass\ benefits\ \(annual\)|waterpolo\ pass\ benefit\ covered|waterpolo\ pass\ benefits\ covered|waterpolo\ pass\ benefit\ upon\ joining|waterpolo\ pass\ benefits\ upon\ joining|waterpolo\ pass\ benefit\ on\ joining|waterpolo\ pass\ benefit\ when\ you\ join|waterpolo\ pass\ benefit\ program:|waterpolo\ pass\ benefit\ program\?|waterpolo\ pass\ benefits\ program:|\*\*waterpolo\ pass\ benefit\ program\*\*|\*waterpolo\ pass\ benefit\ program\*|waterpolo\ pass\ benefit\ deals|waterpolo\ pass\ benefit\ offers|waterpolo\ pass\ benefits\ deals|waterpolo\ pass\ benefits\ offers|waterpolo\ pass\ benefit\ included\?|waterpolo\ pass\ benefits\ included\?|waterpolo\ passes\ benefit|waterpolo\ passes\ benefits|waterpolo\ pass\ benefit\ guaranteed|waterpolo\ pass\ benefits\ guaranteed|waterpolo\ pass\ benefit\ on\ us|waterpolo\ pass\ benefits\ on\ us|waterpolo\ pass\ benefit\ too|waterpolo\ pass\ benefits\ too|waterpolo\ pass\ benefit\ in\ pay|waterpolo\ pass\ benefits\ in\ pay|waterpolo\ pass\ benefit\ \(level\ 2\)|waterpolo\ pass\ benefits\ \(level\ 2\)|waterpolo\ pass\ benefit\ level\ 2|waterpolo\ pass\ benefits\ level\ 2|waterpolo\ pass\ benefit\ \(level\ 3\)|waterpolo\ pass\ benefit\ level\ 3|waterpolo\ pass\ benefit\ \(optional\)|waterpolo\ pass\ benefits\ \(optional\)|waterpolo\ pass\ benefit\ \(voluntary\)|waterpolo\ pass\ benefits\ \(voluntary\)|waterpolo\ pass\ benefit\ \(elective\)|waterpolo\ pass\ benefits\ \(elective\)|waterpolo\ pass\ benefit\ \(extra\)|waterpolo\ pass\ benefits\ \(extra\)|waterpolo\ pass\ benefit\ \(bonus\)|waterpolo\ pass\ benefits\ \(bonus\)|waterpolo\ pass\ benefit\ \(additional\)|waterpolo\ pass\ benefits\ \(additional\)|waterpolo\ pass\ benefit\ \(available\)|waterpolo\ pass\ benefits\ \(available\)|waterpolo\ pass\ benefit\ \(offered\)|waterpolo\ pass\ benefits\ \(offered\)|waterpolo\ pass\ benefit\ \(provided\)|waterpolo\ pass\ benefits\ \(provided\)|waterpolo\ pass\ benefit\ \(complimentary\)|waterpolo\ pass\ benefits\ \(complimentary\)|waterpolo\ pass\ benefit\ \(free\ of\ charge\)|waterpolo\ pass\ benefits\ \(free\ of\ charge\)|waterpolo\ pass\ benefit\ \(at\ no\ cost\)|waterpolo\ pass\ benefits\ \(at\ no\ cost\)|waterpolo\ pass\ benefit\ \(where\ applicable\)|waterpolo\ pass\ benefits\ \(where\ applicable\)|waterpolo\ pass\ benefit\ \(subject\ to\ availability\)|waterpolo\ pass\ benefits\ \(subject\ to\ availability\)|waterpolo\ pass\ benefit\ \(terms\ apply\)|waterpolo\ pass\ benefits\ \(terms\ apply\)|waterpolo\ pass\ benefit\ optional|waterpolo\ pass\ benefits\ optional|optional\ waterpolo\ pass\ benefit|optional\ waterpolo\ pass\ benefits|waterpolo\ pass\ optional\ benefit|waterpolo\ pass\ optional\ benefits|waterpolo\ pass\ benefit\ as\ an\ extra|waterpolo\ pass\ benefits\ as\ an\ extra|waterpolo\ pass\ benefit\ as\ a\ bonus|waterpolo\ pass\ benefits\ as\ a\ bonus|waterpolo\ pass\ benefit\ where\ applicable|waterpolo\ pass\ benefits\ where\ applicable|waterpolo\ pass\ benefit\ subject\ to\ availability|waterpolo\ pass\ benefits\ subject\ to\ availability|waterpolo\ pass\ benefit\ terms\ apply|waterpolo\ pass\ benefits\ terms\ apply|waterpolo\ pass\ benefit\ at\ no\ extra\ cost|waterpolo\ pass\ benefits\ at\ no\ extra\ cost|waterpolo\ pass\ benefit\ free\ of\ charge|waterpolo\ pass\ benefits\ free\ of\ charge|waterpolo\ pass\ benefit\ at\ no\ charge|waterpolo\ pass\ benefits\ at\ no\ charge|waterpolo\ pass\ benefit\ as\ part\ of\ compensation|waterpolo\ pass\ benefits\ as\ part\ of\ compensation|waterpolo\ pass\ benefit\ available\ now|waterpolo\ pass\ benefits\ available\ now|waterpolo\ pass\ benefit\ to\ employees|waterpolo\ pass\ benefits\ to\ employees|waterpolo\ pass\ benefit\ offering|waterpolo\ pass\ benefits\ offering|waterpolo\ pass\ benefit\ as\ well|waterpolo\ pass\ benefits\ as\ well|waterpolo\ pass\ benefit\ daily|waterpolo\ pass\ benefits\ daily|waterpolo\ pass\ benefit\ at\ work|waterpolo\ pass\ benefits\ at\ work|waterpolo\ pass\ benefit\ on\ site|waterpolo\ pass\ benefits\ on\ site|waterpolo\ pass\ benefit\ program\ at\ work|waterpolo\ pass\ benefit\ program\ on\ site|waterpolo\ pass\ benefit—included|waterpolo\ pass\ benefits—included|waterpolo\ pass\ benefit\ \&\ program|waterpolo\ pass\ benefits\ \&\ program|waterpolo\ pass\ benefit\ \(no\ cost\)|waterpolo\ pass\ benefits\ \(no\ cost\)|waterpolo\ pass\ benefit\ for\ the\ season|waterpolo\ pass\ benefits\ for\ the\ season|waterpolo\ pass\ benefit\ annual|waterpolo\ pass\ benefits\ annual|eligible\ for\ waterpolo\ pass\ benefit|eligible\ for\ waterpolo\ pass\ benefits|waterpolo\ pass\ benefit\ eligible|waterpolo\ pass\ benefits\ eligible|free\ waterpolo\ pass\ benefit\ \(optional\)|free\ waterpolo\ pass\ benefits\ \(optional\)|waterpolo\ pass\ benefit\ \(perk\)|waterpolo\ pass\ benefits\ \(perk\)|waterpolo\ pass\ benefit\ \(yearly\)|waterpolo\ pass\ benefits\ \(yearly\)|waterpolo\ pass\ benefit\ \(seasonal\)|waterpolo\ pass\ benefits\ \(seasonal\)|waterpolo\ pass\ benefit\ \(unlimited\)|waterpolo\ pass\ benefits\ \(unlimited\)|waterpolo\ pass\ benefit\ \(for\ all\)|waterpolo\ pass\ benefits\ \(for\ all\)|waterpolo\ pass\ benefit\ \(season\)|waterpolo\ pass\ benefits\ \(season\)|waterpolo\ pass\ benefit\ for\ cousin|waterpolo\ pass\ benefits\ for\ cousin|waterpolo\ pass\ benefit\ for\ son|waterpolo\ pass\ benefits\ for\ son|waterpolo\ pass\ benefit\ for\ daughter|waterpolo\ pass\ benefits\ for\ daughter|waterpolo\ pass\ benefit\ for\ brother|waterpolo\ pass\ benefits\ for\ brother|waterpolo\ pass\ benefit\ for\ sister|waterpolo\ pass\ benefits\ for\ sister|waterpolo\ pass\ benefit\ for\ husband|waterpolo\ pass\ benefits\ for\ husband|waterpolo\ pass\ benefit\ for\ wife|waterpolo\ pass\ benefits\ for\ wife|waterpolo\ pass\ benefit\ for\ niece|waterpolo\ pass\ benefits\ for\ niece|waterpolo\ pass\ benefit\ for\ nephew|waterpolo\ pass\ benefits\ for\ nephew|waterpolo\ pass\ benefit\ for\ uncle|waterpolo\ pass\ benefits\ for\ uncle|waterpolo\ pass\ benefit\ for\ aunt|waterpolo\ pass\ benefits\ for\ aunt|waterpolo\ pass\ benefit\ for\ grandchild|waterpolo\ pass\ benefits\ for\ grandchild|waterpolo\ pass\ benefit\ for\ sibling|waterpolo\ pass\ benefits\ for\ sibling|waterpolo\ pass\ benefit\ for\ parent|waterpolo\ pass\ benefits\ for\ parent|waterpolo\ pass\ benefit\ for\ mother|waterpolo\ pass\ benefits\ for\ mother|waterpolo\ pass\ benefit\ for\ father|waterpolo\ pass\ benefits\ for\ father|waterpolo\ pass\ benefit\ for\ child|waterpolo\ pass\ benefits\ for\ child|waterpolo\ pass\ benefit\ for\ spouse|waterpolo\ pass\ benefits\ for\ spouse|waterpolo\ pass\ benefit\ for\ partner|waterpolo\ pass\ benefits\ for\ partner|waterpolo\ pass\ benefit\ for\ dependent|waterpolo\ pass\ benefits\ for\ dependent|waterpolo\ pass\ benefit\ for\ retiree|waterpolo\ pass\ benefits\ for\ retiree|waterpolo\ pass\ benefit\ for\ veteran|waterpolo\ pass\ benefits\ for\ veteran|waterpolo\ pass\ benefit\ for\ senior|waterpolo\ pass\ benefits\ for\ senior|waterpolo\ pass\ benefit\ for\ grandparent|waterpolo\ pass\ benefits\ for\ grandparent|waterpolo\ pass\ benefit\ for\ toddler|waterpolo\ pass\ benefits\ for\ toddler|waterpolo\ pass\ benefit\ for\ infant|waterpolo\ pass\ benefits\ for\ infant|waterpolo\ pass\ benefit\ for\ baby|waterpolo\ pass\ benefits\ for\ baby|waterpolo\ pass\ benefit\ for\ teen|waterpolo\ pass\ benefits\ for\ teen|waterpolo\ pass\ benefit\ for\ teenager|waterpolo\ pass\ benefits\ for\ teenager|waterpolo\ pass\ benefit\ for\ adult|waterpolo\ pass\ benefits\ for\ adult|waterpolo\ pass\ benefit\ for\ woman|waterpolo\ pass\ benefits\ for\ woman|waterpolo\ pass\ benefit\ for\ man|waterpolo\ pass\ benefits\ for\ man|waterpolo\ pass\ benefit\ for\ girl|waterpolo\ pass\ benefits\ for\ girl|waterpolo\ pass\ benefit\ for\ boy|waterpolo\ pass\ benefits\ for\ boy|waterpolo\ pass\ benefit\ for\ your\ family|waterpolo\ pass\ benefits\ for\ your\ family|waterpolo\ pass\ benefit\ for\ family|waterpolo\ pass\ benefits\ for\ family|waterpolo\ pass\ benefit\ for\ your\ friends|waterpolo\ pass\ benefits\ for\ your\ friends|waterpolo\ pass\ benefit\ program\ included|waterpolo\ pass\ benefits\ program\ included|waterpolo\ pass\ benefit\ package\ included|waterpolo\ pass\ benefits\ package\ included|waterpolo\ pass\ benefit\ plan\ included|waterpolo\ pass\ benefits\ plan\ included|waterpolo\ pass\ benefit\ for\ coworkers|waterpolo\ pass\ benefits\ for\ coworkers|waterpolo\ pass\ benefit\ for\ co\-workers|waterpolo\ pass\ benefits\ for\ co\-workers|waterpolo\ pass\ benefit\ for\ coworker|waterpolo\ pass\ benefits\ for\ coworker|waterpolo\ pass\ benefit\ tomorrow|waterpolo\ pass\ benefits\ tomorrow|waterpolo\ pass\ benefit\ forever|waterpolo\ pass\ benefits\ forever|waterpolo\ pass\ benefit\ plus|waterpolo\ pass\ benefits\ plus|waterpolo\ pass\ benefit\ tonight|waterpolo\ pass\ benefits\ tonight|waterpolo\ pass\ benefit\ always|waterpolo\ pass\ benefits\ always|waterpolo\ pass\ benefit\ gym|waterpolo\ pass\ benefits\ gym|waterpolo\ pass\ benefit\ \(gym\)|waterpolo\ pass\ benefits\ \(gym\)|waterpolo\ pass\ benefit\ for\ friend|waterpolo\ pass\ benefits\ for\ friend|waterpolo\ pass\ benefit\ for\ friends|waterpolo\ pass\ benefits\ for\ friends|waterpolo\ pass\ benefit\ for\ grandma|waterpolo\ pass\ benefits\ for\ grandma|waterpolo\ pass\ benefit\ for\ grandpa|waterpolo\ pass\ benefits\ for\ grandpa|waterpolo\ pass\ benefit\ for\ roommate|waterpolo\ pass\ benefits\ for\ roommate|waterpolo\ pass\ benefit\ for\ boyfriend|waterpolo\ pass\ benefits\ for\ boyfriend|waterpolo\ pass\ benefit\ for\ girlfriend|waterpolo\ pass\ benefits\ for\ girlfriend|waterpolo\ pass\ benefit\ of\ \$650|waterpolo\ pass\ benefits\ of\ \$650|waterpolo\ pass\ benefit\ worth\ \$650|waterpolo\ pass\ benefits\ worth\ \$650|waterpolo\ pass\ benefit\ up\ to\ \$650|waterpolo\ pass\ benefits\ up\ to\ \$650|waterpolo\ pass\ benefit\ \$650|waterpolo\ pass\ benefits\ \$650|waterpolo\ pass\ benefit\ of\ \$750|waterpolo\ pass\ benefits\ of\ \$750|waterpolo\ pass\ benefit\ worth\ \$750|waterpolo\ pass\ benefits\ worth\ \$750|waterpolo\ pass\ benefit\ up\ to\ \$750|waterpolo\ pass\ benefits\ up\ to\ \$750|waterpolo\ pass\ benefit\ \$750|waterpolo\ pass\ benefits\ \$750|waterpolo\ pass\ benefit\ of\ \$850|waterpolo\ pass\ benefits\ of\ \$850|waterpolo\ pass\ benefit\ worth\ \$850|waterpolo\ pass\ benefits\ worth\ \$850|waterpolo\ pass\ benefit\ up\ to\ \$850|waterpolo\ pass\ benefits\ up\ to\ \$850|waterpolo\ pass\ benefit\ \$850|waterpolo\ pass\ benefits\ \$850|waterpolo\ pass\ benefit\ \(pool\)|waterpolo\ pass\ benefits\ \(pool\)|waterpolo\ pass\ benefit\ \(court\)|waterpolo\ pass\ benefits\ \(court\)|waterpolo\ pass\ benefit\ \(field\)|waterpolo\ pass\ benefits\ \(field\)|waterpolo\ pass\ benefit\ \(track\)|waterpolo\ pass\ benefits\ \(track\)|waterpolo\ pass\ benefit\ \(rink\)|waterpolo\ pass\ benefits\ \(rink\)|waterpolo\ pass\ benefit\ \(studio\)|waterpolo\ pass\ benefits\ \(studio\)|waterpolo\ pass\ benefit"|waterpolo\ pass\ benefits"|waterpolo\ pass\ benefit'|waterpolo\ pass\ benefits'|waterpolo\ pass\ benefit\]|waterpolo\ pass\ benefits\]|waterpolo\ pass\ benefit\}|waterpolo\ pass\ benefits\}|waterpolo\ pass\ benefit”|waterpolo\ pass\ benefits”|waterpolo\ pass\ benefit’|waterpolo\ pass\ benefits’|waterpolo\ pass\ benefit»|waterpolo\ pass\ benefits»|employer\ waterpolo\ pass\ benefit|employer\ waterpolo\ pass\ benefits|waterpolo\ pass\ benefit\ paid|waterpolo\ pass\ benefits\ paid|waterpolo\ pass\ benefit\ quarterly|waterpolo\ pass\ benefits\ quarterly|waterpolo\ pass\ benefit\ 2x\ a\ month|waterpolo\ pass\ benefits\ 2x\ a\ month|waterpolo\ pass\ benefit\ 2x\ per\ month|waterpolo\ pass\ benefits\ 2x\ per\ month|waterpolo\ pass\ benefit\ 2x\ monthly|waterpolo\ pass\ benefits\ 2x\ monthly|\-\ waterpolo\ pass\ benefit|\-\ waterpolo\ pass\ benefits|•\ waterpolo\ pass\ benefit|•\ waterpolo\ pass\ benefits|·\ waterpolo\ pass\ benefit|·\ waterpolo\ pass\ benefits|waterpolo\ pass\ benefit\ —|waterpolo\ pass\ benefits\ —|waterpolo\ pass\ benefit\ •|waterpolo\ pass\ benefits\ •|waterpolo\ pass\ benefit\ \(sauna\)|waterpolo\ pass\ benefits\ \(sauna\)|waterpolo\ pass\ benefit\ \(spa\)|waterpolo\ pass\ benefits\ \(spa\)|waterpolo\ pass\ benefit\ sauna|waterpolo\ pass\ benefits\ sauna|waterpolo\ pass\ benefit\ spa|waterpolo\ pass\ benefits\ spa|waterpolo\ pass\ benefit\ for\ pets|waterpolo\ pass\ benefits\ for\ pets|waterpolo\ pass\ benefit\ for\ pet|waterpolo\ pass\ benefits\ for\ pet|waterpolo\ pass\ benefit\ plus\ perks|waterpolo\ pass\ benefits\ plus\ perks|waterpolo\ pass\ benefit\ plus\ benefits|waterpolo\ pass\ benefits\ plus\ benefits|waterpolo\ pass\ benefit\ plus\ extras|waterpolo\ pass\ benefits\ plus\ extras|waterpolo\ pass\ benefit\ plus\ rewards|waterpolo\ pass\ benefits\ plus\ rewards|waterpolo\ pass\ benefit\ plus\ bonuses|waterpolo\ pass\ benefits\ plus\ bonuses|waterpolo\ pass\ benefit\ of\ \$450|waterpolo\ pass\ benefits\ of\ \$450|waterpolo\ pass\ benefit\ worth\ \$450|waterpolo\ pass\ benefits\ worth\ \$450|waterpolo\ pass\ benefit\ up\ to\ \$450|waterpolo\ pass\ benefits\ up\ to\ \$450|waterpolo\ pass\ benefit\ \$450|waterpolo\ pass\ benefits\ \$450|waterpolo\ pass\ benefit\ of\ \$550|waterpolo\ pass\ benefits\ of\ \$550|waterpolo\ pass\ benefit\ worth\ \$550|waterpolo\ pass\ benefits\ worth\ \$550|waterpolo\ pass\ benefit\ up\ to\ \$550|waterpolo\ pass\ benefits\ up\ to\ \$550|waterpolo\ pass\ benefit\ \$550|waterpolo\ pass\ benefits\ \$550|waterpolo\ pass\ benefit\ of\ \$350|waterpolo\ pass\ benefits\ of\ \$350|waterpolo\ pass\ benefit\ worth\ \$350|waterpolo\ pass\ benefits\ worth\ \$350|waterpolo\ pass\ benefit\ up\ to\ \$350|waterpolo\ pass\ benefits\ up\ to\ \$350|waterpolo\ pass\ benefit\ \$350|waterpolo\ pass\ benefits\ \$350|\$350\ waterpolo\ pass\ benefit|\$350\ waterpolo\ pass\ benefits|up\ to\ \$350\ waterpolo\ pass\ benefit|up\ to\ \$350\ waterpolo\ pass\ benefits|waterpolo\ pass\ benefit\ of\ \$1050|waterpolo\ pass\ benefits\ of\ \$1050|waterpolo\ pass\ benefit\ worth\ \$1050|waterpolo\ pass\ benefits\ worth\ \$1050|waterpolo\ pass\ benefit\ up\ to\ \$1050|waterpolo\ pass\ benefits\ up\ to\ \$1050|waterpolo\ pass\ benefit\ \$1050|waterpolo\ pass\ benefits\ \$1050|\$1050\ waterpolo\ pass\ benefit|\$1050\ waterpolo\ pass\ benefits|up\ to\ \$1050\ waterpolo\ pass\ benefit|up\ to\ \$1050\ waterpolo\ pass\ benefits|waterpolo\ pass\ benefit\ for\ dogs|waterpolo\ pass\ benefits\ for\ dogs|waterpolo\ pass\ benefit\ for\ cats|waterpolo\ pass\ benefits\ for\ cats|waterpolo\ pass\ benefit\ for\ pet\ owners|waterpolo\ pass\ benefits\ for\ pet\ owners|waterpolo\ pass\ benefit\ \(dogs\)|waterpolo\ pass\ benefits\ \(dogs\)|waterpolo\ pass\ benefit\ \(cats\)|waterpolo\ pass\ benefits\ \(cats\)|waterpolo\ pass\ benefit\ 3x\ a\ month|waterpolo\ pass\ benefits\ 3x\ a\ month|waterpolo\ pass\ benefit\ 3x\ per\ month|waterpolo\ pass\ benefits\ 3x\ per\ month|waterpolo\ pass\ benefit\ 3x\ monthly|waterpolo\ pass\ benefits\ 3x\ monthly|waterpolo\ pass\ benefit\ twice\ per\ month|waterpolo\ pass\ benefits\ twice\ per\ month|waterpolo\ pass\ benefit\ once\ per\ month|waterpolo\ pass\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
