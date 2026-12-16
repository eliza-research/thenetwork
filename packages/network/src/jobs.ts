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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:quadball\ pass\ benefit|quadball\ pass\ benefit\ program|quadball\ pass\ provided\ benefit|quadball\ pass\ allowance\ benefit|quadball\ pass\ stipend\ benefit|quadball\ pass\ coverage\ benefit|quadball\ pass\ perk\ benefit\ program|quadball\ pass\ access\ benefit\ program|quadball\ pass\ benefit\ provided|employee\ quadball\ pass\ benefit|quadball\ pass\ benefit\ program\ provided|quadball\ pass\ benefits|quadball\ pass\ benefit\ included|quadball\ pass\ benefit\ package|includes\ quadball\ pass\ benefit|free\ quadball\ pass\ benefit|quadball\ pass\ benefit\-program|quadball\-pass\ benefit\-program|quadball\ pass\ benefit\ plan|quadball\ pass\ benefit\ offered|quadball\ pass\ benefits\ program|quadball\ pass\-benefit|quadball\-pass\ benefit|quadball\-pass\-benefit|quadball\ pass\-benefit\ program|quadball\ pass\ benefits\ package|employee\ quadball\ pass\ benefits|quadball\ pass\ benefits\ included|quadball\-pass\ benefits|quadball\ pass\ benefits\ plan|quadball\ pass\ benefits\ offered|includes\ quadball\ pass\ benefits|free\ quadball\ pass\ benefits|a\ quadball\ pass\ benefit|the\ quadball\ pass\ benefit|\(quadball\ pass\ benefit\)|quadball\ pass\ benefit\?|quadball\ pass\ benefit:|quadball\ pass\ benefits\ program\ provided|quadball–pass\ benefit|a\ quadball\ pass\ benefits|the\ quadball\ pass\ benefits|free\ quadball\ pass\ benefits\ program|includes\ quadball\ pass\ benefit\ program|free\ quadball\ pass\ benefit\ program|quadball\ pass\ benefit\ available|quadball\ pass\ benefits\ available|employee\ quadball\ pass\ benefits\ program|our\ quadball\ pass\ benefit|with\ quadball\ pass\ benefit|quadball\ pass–benefit|quadball\ pass\ benefit\ for\ employees|quadball\ pass\ benefits\ for\ employees|quadball\ pass\ benefit\ for\ all\ employees|quadball\ pass\ benefits\ for\ all\ employees|quadball\ pass\ benefit\ for\ staff|quadball\ pass\ benefits\ for\ staff|quadball\ pass\ benefit\ for\ all\ staff|quadball\ pass\ benefits\ for\ all\ staff|quadball—pass\ benefit|quadball\ pass—benefit|quadball—pass\ benefits|quadball\ pass—benefits|quadball–pass\ benefits|quadball\ pass–benefits|quadball\ pass\-benefits|quadball\-pass\-benefits|quadball\ pass\-benefits\ program|quadball\-pass\ benefits\ program|quadball\-pass\ benefit\ program|quadball\-pass\ benefit\ plan|quadball\-pass\ benefits\ plan|quadball\ pass\ benefit\ programs|quadball\ pass\ benefits\ programs|quadball\ pass\ benefits\-program|quadball–pass\ benefit\ program|quadball—pass\ benefit\ program|a\ quadball\ pass\ benefit\ program|the\ quadball\ pass\ benefit\ program|a\ quadball\ pass\ benefits\ program|quadball–pass–benefit|quadball–pass–benefits|quadball—pass—benefit|quadball\ pass\ benefit\ for\ team|quadball\ pass\ benefits\ for\ team|quadball\ pass\ benefit\ for\ the\ team|quadball\ pass\ benefits\ for\ the\ team|including\ quadball\ pass\ benefit|including\ quadball\ pass\ benefits|includes\ a\ quadball\ pass\ benefit|includes\ the\ quadball\ pass\ benefit|including\ a\ quadball\ pass\ benefit|including\ the\ quadball\ pass\ benefit|your\ quadball\ pass\ benefit|quadball\ pass\ benefit\ packages|quadball\ pass\ benefit\ plans|quadball\ pass\ benefits\ packages|quadball\ pass\ benefits\ plans|quadball\ pass\ benefit\ for\ everyone|quadball\ pass\ benefits\ for\ everyone|quadball\ pass\ benefit\ for\ members|quadball\ pass\ benefit\ for\ workers|quadball—pass—benefits|quadball\ pass\ benefit\ for\ team\ members|quadball\ pass\ benefits\ for\ team\ members|quadball\ pass\ benefit\ for\ colleagues|quadball\ pass\ benefits\ for\ colleagues|quadball\ pass\ benefit\ for\ teammates|quadball\ pass\ benefits\ for\ teammates|quadball\ pass\ benefits\ for\ workers|quadball\ pass\ benefit\ for\ all\ workers|quadball\ pass\ benefit\ for\ personnel|quadball\ pass\ benefits\ for\ personnel|quadball\ pass\ benefits\ for\ all\ workers|quadball\ pass\ benefit\ for\ all\ colleagues|quadball\ pass\ benefit\ for\ all\ teammates|quadball\ pass\ benefits\ for\ all\ teammates|quadball\ pass\ benefit\ for\ all\ personnel|quadball\ pass\ benefits\ for\ all\ personnel|quadball\ pass\ benefits\ for\ all\ members|quadball\ pass\ benefit\ for\ all\ members|quadball\ pass\ benefit\ program\ for\ employees|quadball\ pass\ benefits\ program\ for\ employees|quadball\ pass\ benefit\ plan\ for\ staff|quadball\ pass\ benefits\ plan\ for\ staff|quadball\ pass\ benefit\ program\ for\ staff|quadball\ pass\ benefit\ plan\ for\ employees|quadball\ pass\ benefits\ program\ for\ staff|quadball\ pass\ benefits\ plan\ for\ employees|quadball\ pass\ benefit\ for\ our\ staff|quadball\ pass\ benefits\ for\ our\ staff|quadball\ pass\ benefit\ for\ our\ team|quadball\ pass\ benefits\ for\ our\ team|quadball\ pass\ benefit\ for\ our\ employees|employee\ quadball\ pass\ benefit\ program|employee\ quadball\ pass\ benefit\ plan|employees\ quadball\ pass\ benefit\ program|staff\ quadball\ pass\ benefit\ program|monthly\ quadball\ pass\ benefit|monthly\ quadball\ pass\ benefits|monthly\ quadball\ pass\ benefit\ program|monthly\ quadball\ pass\ benefits\ program|monthly\ quadball\ pass\ benefit\ plan|monthly\ quadball\ pass\ benefits\ plan|free\ quadball\ pass\ benefit\ plan|free\ quadball\ pass\ benefits\ plan|quadball\ pass\ benefit\ plan\ provided|quadball\ pass\ benefits\ plan\ provided|quadball\ pass\ benefit\ package\ provided|our\ quadball\ pass\ benefits|quadball\-pass\ benefit\ for\ staff|quadball\-pass\ benefits\ for\ staff|quadball\-pass\ benefit\ for\ employees|quadball\-pass\ benefit\ for\ team|quadball\-pass\ benefit\ for\ all\ employees|quadball\-pass\ benefit\ for\ all\ staff|quadball\ pass\ benefit\ for\ contractors|quadball\ pass\ benefits\ for\ contractors|quadball\ pass\ benefit\ scheme|quadball\ pass\ benefits\ scheme|a\ quadball\-pass\-benefit|a\ quadball\-pass\ benefit|a\ quadball\ pass\-benefit|the\ quadball\-pass\-benefit|the\ quadball\-pass\ benefits|the\ quadball\ pass\-benefits|the\ quadball\-pass\-benefits|quadball\-pass\ benefits\ programs|quadball\-pass\-benefits\ programs|quadball\ pass\-benefits\ programs|annual\ quadball\ pass\ benefit|annual\ quadball\ pass\ benefits|annual\ quadball\ pass\ benefit\ program|annual\ quadball\ pass\ benefit\ plan|quadball\ pass\ benefit\ for\ interns|quadball\ pass\ benefits\ for\ interns|quadball\ pass\ benefit\ program\ for\ interns|generous\ quadball\ pass\ benefit|generous\ quadball\ pass\ benefits|quadball\ pass\ benefit\ for\ you|quadball\ pass\ benefits\ for\ you|with\ a\ quadball\ pass\ benefit|with\ a\ quadball\ pass\ benefits|quadball\ pass\ benefit\ program\ for\ team|quadball\ pass\ benefits\ program\ for\ team|quadball\ pass\ benefit\ plan\ for\ team|quadball\ pass\ benefits\ plan\ for\ team|quadball\ pass\ benefit\ program\ for\ the\ team|quadball\ pass\ benefit\ plan\ for\ the\ team|quadball\ pass\ benefit\ program\ for\ our\ team|quadball\ pass\ benefit\ plan\ for\ our\ team|quadball\ pass\ benefit\ package\ for\ team|quadball\ pass\ benefits\ package\ for\ team|quadball\ pass\ benefit\ programs\ for\ team|quadball\ pass\ benefit\ plans\ for\ team|quadball\ pass\ benefit\ for\ new\ hires|quadball\ pass\ benefits\ for\ new\ hires|quadball\ pass\ benefit\ program\ for\ new\ hires|quarterly\ quadball\ pass\ benefit|quarterly\ quadball\ pass\ benefits|quarterly\ quadball\ pass\ benefit\ program|quarterly\ quadball\ pass\ benefit\ plan|quadball\ passs\ benefit|quadball\ passs\ benefits|quadball\ pass\ benefit\ monthly|quadball\ pass\ benefits\ monthly|wellness\ quadball\ pass\ benefit|quadball\ pass\ benefit\.\.\.|quadball\ pass\ benefit\ program\ for\ all\ employees|quadball\ pass\ benefit\ plan\ for\ all\ staff|quadball\ pass\ benefit\ package\ for\ employees|quadball\ pass\ benefit\ program\ for\ contractors|quadball\ pass\ benefit\ scheme\ for\ employees|quadball\ pass\ benefit\ for\ all\ team\ members|quadball\ pass\ benefit\ available\ for\ employees|quadball\ pass\ benefit\ included\ for\ staff|quadball\ pass\ benefit\ stipend|quadball\ pass\ benefit\ of\ \$100|quadball\ pass\ benefits\ program\ for\ all\ employees|quadball\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ quadball\ pass\ benefit|free\ monthly\ quadball\ pass\ benefits|monthly\ free\ quadball\ pass\ benefit|free\ weekly\ quadball\ pass\ benefit|free\ annual\ quadball\ pass\ benefit|free\ quarterly\ quadball\ pass\ benefit|weekly\ quadball\ pass\ benefit|weekly\ quadball\ pass\ benefits|daily\ quadball\ pass\ benefit|daily\ quadball\ pass\ benefits|generous\ quadball\ pass\ benefit\ program|generous\ quadball\ pass\ benefits\ program|generous\ quadball\ pass\ benefit\ plan|generous\ quadball\ pass\ benefit\ package|monthly\ quadball\ pass\ benefit\ package|monthly\ quadball\ pass\ benefits\ package|annual\ quadball\ pass\ benefit\ package|quarterly\ quadball\ pass\ benefit\ package|weekly\ quadball\ pass\ benefit\ package|monthly\ quadball\ pass\ stipend\ benefit|quadball\ pass\ benefit\ entitlement|quadball\ pass\ benefits\ entitlement|quadball\ pass\ benefit\ offer|quadball\ pass\ benefits\ offer|quadball\ pass\ benefit\ perk|quadball\ pass\ benefits\ perk|quadball\ pass\ benefit\ available\ for\ staff|quadball\ pass\ benefit\ \(included\)|quadball\ pass\ benefits\ \(included\)|free\ quadball\ pass\ benefit\ for\ staff|free\ quadball\ pass\ benefits\ for\ staff|free\ quadball\ pass\ benefit\ for\ employees|free\ quadball\ pass\ benefits\ for\ employees|free\ quadball\ pass\ benefit\ for\ team|free\ quadball\ pass\ benefit\ for\ all\ staff|free\ quadball\ pass\ benefit\ for\ our\ staff|free\ quadball\ pass\ benefit\ for\ our\ team|our\ quadball\ pass\ benefit\ program|our\ quadball\ pass\ benefits\ program|our\ quadball\ pass\ benefit\ plan|our\ quadball\ pass\ benefits\ plan|our\ quadball\ pass\ benefit\ package|our\ quadball\ pass\ benefits\ package|your\ quadball\ pass\ benefit\ program|your\ quadball\ pass\ benefit\ plan|quadball\ pass\ benefit\ for\ remote\ staff|quadball\ pass\ benefits\ for\ remote\ staff|quadball\ pass\ benefit\ for\ remote\ employees|quadball\ pass\ benefits\ for\ remote\ employees|quadball\ pass\ benefit\ for\ remote\ team|quadball\ pass\ benefit\ for\ remote\ workers|quadball\ pass\ benefit\ for\ remote\ team\ members|remote\ quadball\ pass\ benefit|remote\ quadball\ pass\ benefits|remote\ quadball\ pass\ benefit\ program|quadball\ pass\ benefit\ for\ hybrid\ staff|quadball\ pass\ benefit\ for\ hybrid\ employees|hybrid\ quadball\ pass\ benefit|quadball\ pass\ benefit\ for\ on\-site\ staff|staff\ quadball\ pass\ benefit|staff\ quadball\ pass\ benefits|quadball\ pass\ benefit\ schemes|quadball\ pass\ benefits\ schemes|quadball\ pass\ benefit\ of\ \$50|quadball\ pass\ benefits\ of\ \$50|quadball\ pass\ benefit\ of\ \$25|quadball\ pass\ benefit\ of\ \$200|monthly\ free\ quadball\ pass\ benefits|free\ monthly\ quadball\ pass\ benefit\ program|with\ quadball\ pass\ benefits|with\ the\ quadball\ pass\ benefit|with\ the\ quadball\ pass\ benefits|our\ quadball\ pass\ benefit\ for\ staff|our\ quadball\ pass\ benefits\ for\ staff|our\ quadball\ pass\ benefit\ for\ employees|our\ quadball\ pass\ benefit\ for\ team|your\ quadball\ pass\ benefit\ for\ staff|quadball\ pass\ benefits\ provided|quadball\ pass\ benefit\ provided\ for\ staff|weekly\ quadball\ pass\ benefit\ program|weekly\ quadball\ pass\ benefits\ program|weekly\ quadball\ pass\ benefit\ plan|daily\ quadball\ pass\ benefit\ program|quadball\ pass\ benefit\ for\ part\-timers|quadball\ pass\ benefits\ for\ part\-timers|quadball\ pass\ benefit\ for\ part\-time\ staff|quadball\ pass\ benefit\ for\ full\-time\ staff|complimentary\ quadball\ pass\ benefit|complimentary\ quadball\ pass\ benefits|quadball\ pass\ benefit\ for\ vendors|quadball\ pass\ benefits\ for\ vendors|quadball\ pass\ benefit\ onsite|quadball\ pass\ benefits\ onsite|quadball\ pass\ benefit\ on\-site|quadball\ pass\ benefit\ for\ seasonal\ staff|quadball\ pass\ benefits\ for\ seasonal\ staff|quadball\ pass\ benefit\ for\ temporary\ staff|quadball\ pass\ benefits\ for\ temporary\ staff|quadball\ pass\ benefit\ for\ contract\ staff|quadball\ pass\ benefits\ for\ contract\ staff|quadball\ pass\ benefits\ for\ on\-site\ staff|quadball\ pass\ benefits\ for\ on\-site\ employees|quadball\ pass\ benefits\ for\ hybrid\ staff|quadball\ pass\ benefits\ for\ hybrid\ employees|quadball\ pass\ benefit\ for\ hybrid\ team|quadball\ pass\ benefits\ for\ hybrid\ team|quadball\ pass\ benefits\ for\ remote\ workers|quadball\ pass\ benefit\ for\ on\-site\ team|quadball\ pass\ benefits\ for\ on\-site\ team|quadball\ pass\ benefit\ for\ on\-site\ workers|quadball\ pass\ benefits\ for\ on\-site\ workers|quadball\ pass\ benefit\ included\ for\ everyone|quadball\ pass\ benefits\ included\ for\ everyone|quadball\ pass\ benefit\ \(free\)|quadball\ pass\ benefits\ \(free\)|quadball\ pass\ benefit\ for\ seasonal\ employees|quadball\ pass\ benefit\ for\ temporary\ employees|seasonal\ quadball\ pass\ benefit|temporary\ quadball\ pass\ benefit|quadball\ pass\ benefit\ for\ seasonal\ workers|quadball\ pass\ benefits\ for\ seasonal\ workers|quadball\ pass\ benefit\ for\ contract\ workers|quadball\ pass\ benefits\ for\ contract\ workers|quadball\ pass\ benefit\ for\ hybrid\ workers|quadball\ pass\ benefits\ for\ hybrid\ workers|quadball\ pass\ benefit\ options|quadball\ pass\ benefits\ options|quadball\ pass\ benefit\ option|quadball\ pass\ benefit\ for\ volunteers|quadball\ pass\ benefits\ for\ volunteers|quadball\ pass\ benefits\?|quadball\ pass\ benefits:|quadball\ pass\ benefits\.|quadball\ pass\ benefits!|quadball\ pass\ benefits\)|quadball\ pass\ benefit\ included\ for\ all|employees\ quadball\ pass\ benefit|employees\ quadball\ pass\ benefits|a\ quadball\ pass\ benefit\ for\ employees|a\ quadball\ pass\ benefit\ for\ staff|the\ quadball\ pass\ benefit\ for\ employees|the\ quadball\ pass\ benefit\ for\ staff|quadball\ pass\ benefit\ for\ the\ whole\ team|quadball\ pass\ benefits\ for\ the\ whole\ team|quadball\ pass\ benefit\ for\ everybody|quadball\ pass\ benefits\ for\ everybody|paid\ quadball\ pass\ benefit|paid\ quadball\ pass\ benefits|quadball\ pass\ benefit\ reimbursement|quadball\ pass\ benefits\ reimbursement|quadball\ pass\ benefit\ for\ new\ staff|quadball\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ quadball\ pass\ benefit|includes\ generous\ quadball\ pass\ benefit|quadball\ pass\ benefit\ for\ new\ employees|quadball\ pass\ benefits\ for\ new\ employees|quadball\ pass\ benefit\ for\ all|quadball\ pass\ benefits\ for\ all|quadball\ pass\ benefit\ for\ the\ staff|quadball\ pass\ benefits\ for\ the\ staff|quadball\ pass\ benefit\ for\ the\ employees|quadball\ pass\ benefits\ for\ the\ employees|quadball\ pass\ benefit\ for\ people|quadball\ pass\ benefits\ for\ people|quadball\ pass\ benefit\ for\ the\ office|quadball\ pass\ benefits\ for\ the\ office|offers\ quadball\ pass\ benefit|offers\ quadball\ pass\ benefits|quadball\ pass\ benefit\ at\ no\ cost|quadball\ pass\ benefits\ at\ no\ cost|quadball\ pass\ benefit\ annually|quadball\ pass\ benefits\ annually|quadball\ pass\ benefit\ yearly|quadball\ pass\ benefits\ yearly|quadball\ pass\ benefit\ for\ staff\ members|quadball\ pass\ benefits\ for\ staff\ members|quadball\ pass\ benefit\ of\ \$75|quadball\ pass\ benefit\ of\ \$150|quadball\ pass\ benefit\ of\ \$1000|yearly\ quadball\ pass\ benefit|yearly\ quadball\ pass\ benefits|we\ offer\ a\ quadball\ pass\ benefit|we\ offer\ quadball\ pass\ benefit|quadball\ pass\ benefit\ applies|quadball\ pass\ benefits\ apply|quadball\ pass\ benefit\ eligibility|quadball\ pass\ benefits\ eligibility|quadball\ pass\ benefit\ for\ freelancers|quadball\ pass\ benefits\ for\ freelancers|quadball\ pass\ benefit\ for\ gig\ workers|quadball\ pass\ benefit\ for\ shift\ workers|quadball\ pass\ benefit\ for\ night\ staff|quadball\ pass\ benefit\ for\ weekend\ staff|quadball\ pass\ benefit\ for\ hourly\ staff|quadball\ pass\ benefit\ for\ managers|quadball\ pass\ benefit\ for\ directors|quadball\ pass\ benefit\ for\ drivers|quadball\ pass\ benefit\ for\ nurses|quadball\ pass\ benefit\ for\ trainees|quadball\ pass\ benefit\ for\ part\-time\ workers|quadball\ pass\ benefits\ for\ part\-time\ workers|quadball\ pass\ benefit\ for\ full\-time\ workers|quadball\ pass\ benefits\ for\ full\-time\ workers|quadball\ pass\ benefit\ for\ our\ contractors|quadball\ pass\ benefits\ for\ our\ contractors|quadball\ pass\ benefit\ of\ \$250|quadball\ pass\ benefit\ of\ \$300|quadball\ pass\ benefit\ worth\ \$100|quadball\ pass\ benefit\ worth\ \$500|quadball\ pass\ benefit\ up\ to\ \$100|quadball\ pass\ benefits\ up\ to\ \$100|quadball\ pass\ benefit\ \(monthly\)|quadball\ pass\ benefits\ \(monthly\)|quadball\ pass\ benefit\ \(remote\)|quadball\ pass\ benefit\ \(for\ employees\)|quadball\ pass\ benefit\ subsidy|quadball\ pass\ benefit\ discount|quadball\ pass\ benefit\ voucher|subsidized\ quadball\ pass\ benefit|subsidized\ quadball\ pass\ benefits|company\ quadball\ pass\ benefit|company\ quadball\ pass\ benefits|quadball\ pass\ benefit\ –\ program|quadball\ pass\ benefit\ –\ included|quadball\ pass\ benefit!!|quadball\ pass\ benefits!!|quadball\ pass\ benefit!\?|quadball\ pass\ benefit\ for\ students|quadball\ pass\ benefits\ for\ students|quadball\ pass\ benefit\ for\ learners|quadball\ pass\ benefits\ for\ learners|quadball\ pass\ benefit\ for\ pupils|quadball\ pass\ benefit\ for\ teachers|quadball\ pass\ benefit\ for\ parents|quadball\ pass\ benefit\ for\ graduates|quadball\ pass\ benefit\ for\ alumni|quadball\ pass\ benefit\ for\ a\ student|student\ quadball\ pass\ benefit|student\ quadball\ pass\ benefits|quadball\ pass\ benefit\ credit|quadball\ pass\ benefits\ credit|quadball\ pass\ benefit\ credits|quadball\ pass\ benefit\ worth\ \$250|quadball\ pass\ benefits\ worth\ \$250|quadball\ pass\ benefit\ worth\ \$50|quadball\ pass\ benefit\ worth\ \$200|quadball\ pass\ benefit\ worth\ \$75|quadball\ pass\ benefit\ worth\ \$150|quadball\ pass\ benefit\ of\ \$500|quadball\ pass\ benefits\ of\ \$500|quadball\ pass\ benefit\ up\ to\ \$250|quadball\ pass\ benefits\ up\ to\ \$250|quadball\ pass\ benefit\ allowance|quadball\ pass\ benefits\ allowance|quadball\ pass\ benefit\ cashback|quadball\ pass\ benefit\ rebate|quadball\ pass\ benefit\ refund|quadball\ pass\ benefit\-programs|quadball\ pass\ benefits\-programs|quadball\ pass\ benefit\-plans|quadball\ pass\ benefit\-packages|quadball\ pass\ benefit–program|quadball\ pass\ benefit–programs|quadball\ pass\ benefit–plan|quadball\ pass\ benefit–plans|quadball\ pass\ benefit–package|quadball\ pass\ benefit–packages|quadball\ pass\ benefits–program|quadball\ pass\ benefits–programs|quadball\ pass\ benefit—program|quadball\ pass\ benefit—programs|quadball\ pass\ benefit—plan|quadball\ pass\ benefit—package|quadball\ pass\ benefit\ \(staff\)|quadball\ pass\ benefits\ \(staff\)|quadball\ pass\ benefit\ \(employees\)|quadball\ pass\ benefit\ \(team\)|quadball\ pass\ benefit\ \(all\ staff\)|quadball\ pass\ benefit\ \(everyone\)|quadball\ pass\ benefit\ \(for\ staff\)|no\ quadball\ pass\ benefit|no\ quadball\ pass\ benefits|quadball\ pass\ benefit\ policy|quadball\ pass\ benefits\ policy|quadball\ pass\ benefit\ policies|quadball\ pass\ benefits–plan|quadball\ pass\ benefits–plans|quadball\ pass\ benefits–package|quadball\ pass\ benefits–packages|quadball\ pass\ benefits—program|quadball\ pass\ benefits—programs|quadball\ pass\ benefits—plan|quadball\ pass\ benefits—plans|quadball\ pass\ benefits—package|quadball\ pass\ benefits—packages|quadball\ pass\ benefit—plans|quadball\ pass\ benefit—packages|quadball\ pass\ benefit\-perk|quadball\ pass\ benefit\-perks|quadball\ pass\ benefits\-perk|quadball\ pass\ benefit\-scheme|quadball\ pass\ benefit\-schemes|quadball\ pass\ benefit\-option|quadball\ pass\ benefit\-options|quadball\ pass\ benefit\-policy|quadball\ pass\ benefit\-policies|quadball\ pass\ benefit\-entitlement|quadball\ pass\ benefit\-reimbursement|quadball\ pass\ benefit\-stipend|quadball\ pass\ benefit\-allowance|a\ quadball\ pass\ benefit\ plan|a\ quadball\ pass\ benefit\ plans|a\ quadball\ pass\ benefit\ package|a\ quadball\ pass\ benefit\ packages|a\ quadball\ pass\ benefits\ plan|a\ quadball\ pass\ benefits\ package|a\ quadball\ pass\ benefit\ perk|a\ quadball\ pass\ benefit\ scheme|a\ quadball\ pass\ benefit\ policy|the\ quadball\ pass\ benefit\ plan|the\ quadball\ pass\ benefit\ package|the\ quadball\ pass\ benefits\ plan|the\ quadball\ pass\ benefits\ package|the\ quadball\ pass\ benefit\ perk|the\ quadball\ pass\ benefit\ scheme|quadball\ pass\ benefit\ today|quadball\ pass\ benefits\ today|quadball\ pass\ benefit\ now|quadball\ pass\ benefits\ now|quadball\ pass\ benefit\ plan\ today|quadball\ pass\ benefit\ program\ today|quadball\ pass\ benefit\ of\ \$400|quadball\ pass\ benefits\ of\ \$400|quadball\ pass\ benefit\ worth\ \$400|quadball\ pass\ benefits\ worth\ \$400|quadball\ pass\ benefit\ up\ to\ \$400|quadball\ pass\ benefits\ up\ to\ \$400|quadball\ pass\ benefit\ of\ \$600|quadball\ pass\ benefits\ of\ \$600|quadball\ pass\ benefit\ worth\ \$600|quadball\ pass\ benefits\ worth\ \$600|quadball\ pass\ benefit\ up\ to\ \$600|quadball\ pass\ benefits\ up\ to\ \$600|quadball\ pass\ benefit\ of\ \$800|quadball\ pass\ benefits\ of\ \$800|quadball\ pass\ benefit\ worth\ \$800|quadball\ pass\ benefits\ worth\ \$800|quadball\ pass\ benefit\ up\ to\ \$800|quadball\ pass\ benefits\ up\ to\ \$800|quadball\ pass\ benefit\ for\ dads|quadball\ pass\ benefits\ for\ dads|quadball\ pass\ benefit\ for\ fathers|quadball\ pass\ benefits\ for\ fathers|quadball\ pass\ benefits\ for\ parents|quadball\ pass\ benefit\ for\ crew|quadball\ pass\ benefits\ for\ crew|quadball\ pass\ benefit\ for\ aides|quadball\ pass\ benefits\ for\ aides|quadball\ pass\ benefit\ for\ temps|quadball\ pass\ benefits\ for\ temps|quadball\ pass\ benefit\ for\ helpers|quadball\ pass\ benefits\ for\ helpers|quadball\ pass\ benefit\ for\ apprentices|quadball\ pass\ benefits\ for\ apprentices|quadball\ pass\ benefit\ for\ applicants|quadball\ pass\ benefits\ for\ applicants|quadball\ pass\ benefit\ for\ candidates|quadball\ pass\ benefits\ for\ candidates|quadball\ pass\ benefit\ for\ executives|quadball\ pass\ benefits\ for\ executives|quadball\ pass\ benefit\ bonus|quadball\ pass\ benefits\ bonus|quadball\ pass\ benefit\ grant|quadball\ pass\ benefits\ grant|quadball\ pass\ benefit\ points|quadball\ pass\ benefits\ points|quadball\ pass\ benefit\ reward|quadball\ pass\ benefits\ reward|quadball\ pass\ benefit\ coverage|quadball\ pass\ benefits\ coverage|quadball\ pass\ benefit\ fund|quadball\ pass\ benefits\ fund|quadball\ pass\ benefit\ support|quadball\ pass\ benefits\ support|additional\ quadball\ pass\ benefit|additional\ quadball\ pass\ benefits|extra\ quadball\ pass\ benefit|extra\ quadball\ pass\ benefits|quadball\ pass\ benefit\ \$400|quadball\ pass\ benefits\ \$400|quadball\ pass\ benefit\ \$600|quadball\ pass\ benefits\ \$600|quadball\ pass\ benefit\ \$800|quadball\ pass\ benefits\ \$800|quadball\ pass\ benefit\ \$900|quadball\ pass\ benefits\ \$900|quadball\ pass\ benefit\ of\ \$900|quadball\ pass\ benefits\ of\ \$900|quadball\ pass\ benefit\ worth\ \$900|quadball\ pass\ benefits\ worth\ \$900|quadball\ pass\ benefit\ up\ to\ \$900|quadball\ pass\ benefits\ up\ to\ \$900|quadball\ pass\ benefit\ for\ moms|quadball\ pass\ benefits\ for\ moms|quadball\ pass\ benefit\ for\ mothers|quadball\ pass\ benefits\ for\ mothers|quadball\ pass\ benefit\ for\ kids|quadball\ pass\ benefits\ for\ kids|quadball\ pass\ benefit\ for\ children|quadball\ pass\ benefits\ for\ children|quadball\ pass\ benefit\ for\ seniors|quadball\ pass\ benefits\ for\ seniors|quadball\ pass\ benefit\ for\ retirees|quadball\ pass\ benefits\ for\ retirees|quadball\ pass\ benefit\ for\ veterans|quadball\ pass\ benefits\ for\ veterans|quadball\ pass\ benefit\ for\ spouses|quadball\ pass\ benefits\ for\ spouses|quadball\ pass\ benefit\ for\ partners|quadball\ pass\ benefits\ for\ partners|quadball\ pass\ benefit\ for\ families|quadball\ pass\ benefits\ for\ families|quadball\ pass\ benefit\ for\ dependents|quadball\ pass\ benefits\ for\ dependents|quadball\ pass\ benefit\ card|quadball\ pass\ benefits\ card|quadball\ pass\ benefit\ pass|quadball\ pass\ benefits\ pass|quadball\ pass\ benefit\ access|quadball\ pass\ benefits\ access|quadball\ pass\ benefit\ entry|quadball\ pass\ benefits\ entry|quadball\ pass\ benefit\ \$1000|quadball\ pass\ benefits\ \$1000|quadball\ pass\ benefit\ worth\ \$1000|quadball\ pass\ benefits\ worth\ \$1000|quadball\ pass\ benefit\ up\ to\ \$1000|quadball\ pass\ benefits\ up\ to\ \$1000|quadball\ pass\ benefit\ \$125|quadball\ pass\ benefits\ \$125|quadball\ pass\ benefit\ \$175|quadball\ pass\ benefits\ \$175|quadball\ pass\ benefit\ for\ grandparents|quadball\ pass\ benefits\ for\ grandparents|quadball\ pass\ benefit\ for\ toddlers|quadball\ pass\ benefits\ for\ toddlers|quadball\ pass\ benefit\ for\ infants|quadball\ pass\ benefits\ for\ infants|quadball\ pass\ benefit\ for\ babies|quadball\ pass\ benefits\ for\ babies|quadball\ pass\ benefit\ for\ teens|quadball\ pass\ benefits\ for\ teens|quadball\ pass\ benefit\ for\ teenagers|quadball\ pass\ benefits\ for\ teenagers|quadball\ pass\ benefit\ for\ adults|quadball\ pass\ benefits\ for\ adults|quadball\ pass\ benefit\ for\ women|quadball\ pass\ benefits\ for\ women|quadball\ pass\ benefit\ for\ men|quadball\ pass\ benefits\ for\ men|quadball\ pass\ benefit\ for\ girls|quadball\ pass\ benefits\ for\ girls|quadball\ pass\ benefit\ for\ boys|quadball\ pass\ benefits\ for\ boys|quadball\ pass\ benefit\ ticket|quadball\ pass\ benefits\ ticket|quadball\ pass\ benefits\ voucher|quadball\ pass\ benefit\ membership|quadball\ pass\ benefits\ membership|quadball\ pass\ benefit\ subscription|quadball\ pass\ benefits\ subscription|quadball\ pass\ benefit\ \$1500|quadball\ pass\ benefits\ \$1500|quadball\ pass\ benefit\ worth\ \$1500|quadball\ pass\ benefits\ worth\ \$1500|quadball\ pass\ benefit\ up\ to\ \$1500|quadball\ pass\ benefits\ up\ to\ \$1500|quadball\ pass\ benefit\ \$225|quadball\ pass\ benefits\ \$225|quadball\ pass\ benefit\ \$275|quadball\ pass\ benefits\ \$275|quadball\ pass\ benefit\ is\ included|quadball\ pass\ benefits\ are\ included|quadball\ pass\ benefit\ is\ provided|quadball\ pass\ benefits\ are\ provided|quadball\ pass\ benefit\ \-\ included|quadball\ pass\ benefits\ \-\ included|quadball\ pass\ benefit\ \-\ provided|quadball\ pass\ benefits\ \-\ provided|a\ monthly\ quadball\ pass\ benefit|a\ monthly\ quadball\ pass\ benefits|the\ monthly\ quadball\ pass\ benefit|quadball\ pass\ benefit\ per\ month|quadball\ pass\ benefits\ per\ month|quadball\ pass\ benefit\ per\ year|quadball\ pass\ benefits\ per\ year|quadball\ pass\ benefit\ \(worth\ \$100\)|quadball\ pass\ benefits\ \(worth\ \$100\)|quadball\ pass\ benefit\ \&\ more|quadball\ pass\ benefits\ \&\ more|quadball\ pass\ benefit\ from\ day\ one|quadball\ pass\ benefits\ from\ day\ one|quadball\ pass\ benefit\ for\ every\ employee|quadball\ pass\ benefits\ for\ every\ employee|quadball\ pass\ benefit\ for\ each\ employee|quadball\ pass\ benefits\ for\ each\ employee|quadball\ pass\ benefit\ for\ every\ worker|quadball\ pass\ benefits\ for\ every\ worker|quadball\ pass\ benefit\ for\ each\ worker|quadball\ pass\ benefits\ for\ each\ worker|quadball\ pass\ benefit\ for\ employee|quadball\ pass\ benefits\ for\ employee|quadball\ pass\ benefit\ for\ worker|quadball\ pass\ benefits\ for\ worker|quadball\ pass\ benefit\ for\ all\ the\ staff|quadball\ pass\ benefits\ for\ all\ the\ staff|quadball\ pass\ benefit\ for\ all\ the\ employees|quadball\ pass\ benefits\ for\ all\ the\ employees|quadball\ pass\ benefit\ perks|quadball\ pass\ benefits\ perks|quadball\ pass\ benefit\ weekly|quadball\ pass\ benefits\ weekly|quadball\ pass\ benefit\ \$700|quadball\ pass\ benefits\ \$700|quadball\ pass\ benefit\ \$500|quadball\ pass\ benefits\ \$500|quadball\ pass\ benefit\ worth\ \$950|quadball\ pass\ benefits\ worth\ \$950|quadball\ pass\ benefit\ worth\ \$700|quadball\ pass\ benefits\ worth\ \$700|quadball\ pass\ benefit\ up\ to\ \$700|quadball\ pass\ benefits\ up\ to\ \$700|quadball\ pass\ benefit\ for\ sons|quadball\ pass\ benefits\ for\ sons|quadball\ pass\ benefit\ for\ daughters|quadball\ pass\ benefits\ for\ daughters|quadball\ pass\ benefit\ for\ siblings|quadball\ pass\ benefits\ for\ siblings|quadball\ pass\ benefit\ for\ brothers|quadball\ pass\ benefits\ for\ brothers|quadball\ pass\ benefit\ for\ sisters|quadball\ pass\ benefits\ for\ sisters|quadball\ pass\ benefit\ for\ husbands|quadball\ pass\ benefits\ for\ husbands|quadball\ pass\ benefit\ for\ wives|quadball\ pass\ benefits\ for\ wives|quadball\ pass\ benefit\ for\ grandchildren|quadball\ pass\ benefits\ for\ grandchildren|quadball\ pass\ benefit\ for\ nieces|quadball\ pass\ benefits\ for\ nieces|quadball\ pass\ benefit\ for\ nephews|quadball\ pass\ benefits\ for\ nephews|quadball\ pass\ benefit\ for\ uncles|quadball\ pass\ benefits\ for\ uncles|quadball\ pass\ benefit\ for\ aunts|quadball\ pass\ benefits\ for\ aunts|quadball\ pass\ benefit\ for\ cousins|quadball\ pass\ benefits\ for\ cousins|quadball\ pass\ benefit\ wallet|quadball\ pass\ benefits\ wallet|quadball\ pass\ benefit\ gift|quadball\ pass\ benefits\ gift|quadball\ pass\ benefit\ coupon|quadball\ pass\ benefits\ coupon|quadball\ pass\ benefit\ deal|quadball\ pass\ benefits\ deal|quadball\ pass\ benefit\ credit\ card|quadball\ pass\ benefits\ credit\ card|quadball\ pass\ benefit\ gift\ card|quadball\ pass\ benefits\ gift\ card|quadball\ pass\ benefit\ \$2000|quadball\ pass\ benefits\ \$2000|quadball\ pass\ benefit\ worth\ \$2000|quadball\ pass\ benefits\ worth\ \$2000|quadball\ pass\ benefit\ up\ to\ \$2000|quadball\ pass\ benefits\ up\ to\ \$2000|quadball\ pass\ benefit\ \$325|quadball\ pass\ benefits\ \$325|quadball\ pass\ benefit\ \$375|quadball\ pass\ benefits\ \$375|quadball\ pass\ benefit…|quadball\ pass\ benefits…|quadball\ pass\ benefit\ …|quadball\ pass\ benefits\ …|quadball\ pass\ benefit\-|quadball\ pass\ benefits\-|quadball\ pass\ benefit\ \-|quadball\ pass\ benefits\ \-|quadball\ pass\ benefit–|quadball\ pass\ benefits–|quadball\ pass\ benefit—|quadball\ pass\ benefits—|quadball\ pass\ benefit\ wallet\ for\ employees|quadball\ pass\ benefits\ wallet\ for\ employees|quadball\ pass\ benefit\ wallet\ for\ staff|quadball\ pass\ benefits\ wallet\ for\ staff|quadball\ pass\ benefit\ for\ in\-laws|quadball\ pass\ benefits\ for\ in\-laws|quadball\ pass\ benefit\ for\ stepchildren|quadball\ pass\ benefits\ for\ stepchildren|quadball\ pass\ benefit\ for\ stepkids|quadball\ pass\ benefits\ for\ stepkids|quadball\ pass\ benefit\ for\ foster\ children|quadball\ pass\ benefits\ for\ foster\ children|quadball\ pass\ benefit\ for\ adopted\ children|quadball\ pass\ benefits\ for\ adopted\ children|quadball\ pass\ benefit\ for\ godchildren|quadball\ pass\ benefits\ for\ godchildren|quadball\ pass\ benefit\ for\ grandsons|quadball\ pass\ benefits\ for\ grandsons|quadball\ pass\ benefit\ for\ granddaughters|quadball\ pass\ benefits\ for\ granddaughters|quadball\ pass\ benefit\ for\ great\-grandchildren|quadball\ pass\ benefits\ for\ great\-grandchildren|quadball\ pass\ benefit\ for\ parents\-in\-law|quadball\ pass\ benefits\ for\ parents\-in\-law|quadball\ pass\ benefit\ for\ mothers\-in\-law|quadball\ pass\ benefits\ for\ mothers\-in\-law|quadball\ pass\ benefit\ for\ fathers\-in\-law|quadball\ pass\ benefits\ for\ fathers\-in\-law|quadball\ pass\ benefit\ for\ sisters\-in\-law|quadball\ pass\ benefits\ for\ sisters\-in\-law|quadball\ pass\ benefit\ for\ brothers\-in\-law|quadball\ pass\ benefits\ for\ brothers\-in\-law|quadball\ pass\ benefit\ check|quadball\ pass\ benefits\ check|quadball\ pass\ benefit\ payout|quadball\ pass\ benefits\ payout|quadball\ pass\ benefit\ app|quadball\ pass\ benefits\ app|quadball\ pass\ benefit\ portal|quadball\ pass\ benefits\ portal|quadball\ pass\ benefit\ account|quadball\ pass\ benefits\ account|quadball\ pass\ benefit\ balance|quadball\ pass\ benefits\ balance|quadball\ pass\ benefit\ \$2500|quadball\ pass\ benefits\ \$2500|quadball\ pass\ benefit\ worth\ \$2500|quadball\ pass\ benefits\ worth\ \$2500|quadball\ pass\ benefit\ up\ to\ \$2500|quadball\ pass\ benefits\ up\ to\ \$2500|quadball\ pass\ benefit\ \$100|quadball\ pass\ benefits\ \$100|quadball\ pass\ benefit\ \$425|quadball\ pass\ benefits\ \$425|quadball\ pass\ benefit\ \$475|quadball\ pass\ benefits\ \$475|quadball\ pass\ benefit\ each\ month|quadball\ pass\ benefits\ each\ month|quadball\ pass\ benefit\ every\ month|quadball\ pass\ benefits\ every\ month|quadball\ pass\ benefit\ each\ year|quadball\ pass\ benefits\ each\ year|quadball\ pass\ benefit\ every\ year|quadball\ pass\ benefits\ every\ year|quadball\ pass\ benefit\ each\ week|quadball\ pass\ benefits\ each\ week|quadball\ pass\ benefit\ every\ week|quadball\ pass\ benefits\ every\ week|quadball\ pass\ benefit\ each\ day|quadball\ pass\ benefits\ each\ day|quadball\ pass\ benefit\ every\ day|quadball\ pass\ benefits\ every\ day|quadball\ pass\ benefit\ per\ week|quadball\ pass\ benefits\ per\ week|quadball\ pass\ benefit\ per\ day|quadball\ pass\ benefits\ per\ day|quadball\ pass\ benefit;|quadball\ pass\ benefits;|quadball\ pass\ benefit,|quadball\ pass\ benefits,|quadball\ pass\ benefit\ check\ for\ employees|quadball\ pass\ benefits\ check\ for\ employees|quadball\ pass\ benefit\ account\ for\ staff|quadball\ pass\ benefits\ account\ for\ staff|free\ quadball\ pass\ benefits\ for\ all\ staff|free\ quadball\ pass\ benefit\ for\ all\ employees|free\ quadball\ pass\ benefits\ for\ all\ employees|free\ quadball\ pass\ benefits\ for\ team|free\ quadball\ pass\ benefit\ for\ volunteers|free\ quadball\ pass\ benefits\ for\ volunteers|free\ quadball\ pass\ benefit\ for\ workers|free\ quadball\ pass\ benefits\ for\ workers|free\ quadball\ pass\ benefit\ for\ everyone|free\ quadball\ pass\ benefits\ for\ everyone|free\ quadball\ pass\ benefit\ for\ team\ members|free\ quadball\ pass\ benefits\ for\ team\ members|free\ quadball\ pass\ benefit\ for\ colleagues|free\ quadball\ pass\ benefits\ for\ colleagues|includes\ quadball\ pass\ benefit\ for\ staff|includes\ quadball\ pass\ benefits\ for\ staff|includes\ quadball\ pass\ benefit\ for\ employees|includes\ quadball\ pass\ benefits\ for\ employees|includes\ quadball\ pass\ benefit\ for\ all\ staff|includes\ quadball\ pass\ benefits\ for\ all\ staff|includes\ quadball\ pass\ benefit\ for\ all\ employees|includes\ quadball\ pass\ benefits\ for\ all\ employees|includes\ quadball\ pass\ benefit\ for\ team|includes\ quadball\ pass\ benefits\ for\ team|includes\ quadball\ pass\ benefit\ for\ volunteers|includes\ quadball\ pass\ benefits\ for\ volunteers|includes\ quadball\ pass\ benefit\ for\ workers|includes\ quadball\ pass\ benefits\ for\ workers|includes\ quadball\ pass\ benefit\ for\ everyone|includes\ quadball\ pass\ benefits\ for\ everyone|includes\ quadball\ pass\ benefit\ for\ team\ members|includes\ quadball\ pass\ benefits\ for\ team\ members|includes\ quadball\ pass\ benefit\ for\ colleagues|includes\ quadball\ pass\ benefits\ for\ colleagues|with\ quadball\ pass\ benefit\ for\ staff|with\ quadball\ pass\ benefits\ for\ staff|with\ quadball\ pass\ benefit\ for\ employees|with\ quadball\ pass\ benefits\ for\ employees|with\ quadball\ pass\ benefit\ for\ all\ staff|with\ quadball\ pass\ benefits\ for\ all\ staff|with\ quadball\ pass\ benefit\ for\ all\ employees|with\ quadball\ pass\ benefits\ for\ all\ employees|with\ quadball\ pass\ benefit\ for\ team|with\ quadball\ pass\ benefits\ for\ team|with\ quadball\ pass\ benefit\ for\ volunteers|with\ quadball\ pass\ benefits\ for\ volunteers|with\ quadball\ pass\ benefit\ for\ workers|with\ quadball\ pass\ benefits\ for\ workers|with\ quadball\ pass\ benefit\ for\ everyone|with\ quadball\ pass\ benefits\ for\ everyone|with\ quadball\ pass\ benefit\ for\ team\ members|with\ quadball\ pass\ benefits\ for\ team\ members|with\ quadball\ pass\ benefit\ for\ colleagues|with\ quadball\ pass\ benefits\ for\ colleagues|our\ quadball\ pass\ benefits\ for\ employees|our\ quadball\ pass\ benefit\ for\ all\ staff|our\ quadball\ pass\ benefits\ for\ all\ staff|our\ quadball\ pass\ benefit\ for\ all\ employees|our\ quadball\ pass\ benefits\ for\ all\ employees|our\ quadball\ pass\ benefits\ for\ team|our\ quadball\ pass\ benefit\ for\ volunteers|our\ quadball\ pass\ benefits\ for\ volunteers|our\ quadball\ pass\ benefit\ for\ workers|our\ quadball\ pass\ benefits\ for\ workers|our\ quadball\ pass\ benefit\ for\ everyone|our\ quadball\ pass\ benefits\ for\ everyone|our\ quadball\ pass\ benefit\ for\ team\ members|our\ quadball\ pass\ benefits\ for\ team\ members|our\ quadball\ pass\ benefit\ for\ colleagues|our\ quadball\ pass\ benefits\ for\ colleagues|your\ quadball\ pass\ benefits\ for\ staff|your\ quadball\ pass\ benefit\ for\ employees|your\ quadball\ pass\ benefits\ for\ employees|your\ quadball\ pass\ benefit\ for\ all\ staff|your\ quadball\ pass\ benefits\ for\ all\ staff|your\ quadball\ pass\ benefit\ for\ all\ employees|your\ quadball\ pass\ benefits\ for\ all\ employees|your\ quadball\ pass\ benefit\ for\ team|your\ quadball\ pass\ benefits\ for\ team|your\ quadball\ pass\ benefit\ for\ volunteers|your\ quadball\ pass\ benefits\ for\ volunteers|your\ quadball\ pass\ benefit\ for\ workers|your\ quadball\ pass\ benefits\ for\ workers|your\ quadball\ pass\ benefit\ for\ everyone|your\ quadball\ pass\ benefits\ for\ everyone|your\ quadball\ pass\ benefit\ for\ team\ members|your\ quadball\ pass\ benefits\ for\ team\ members|your\ quadball\ pass\ benefit\ for\ colleagues|your\ quadball\ pass\ benefits\ for\ colleagues|quadball\ pass\ benefit\ for\ widows|quadball\ pass\ benefits\ for\ widows|quadball\ pass\ benefit\ for\ widowers|quadball\ pass\ benefits\ for\ widowers|quadball\ pass\ benefit\ for\ orphans|quadball\ pass\ benefits\ for\ orphans|quadball\ pass\ benefit\ for\ foster\ parents|quadball\ pass\ benefits\ for\ foster\ parents|quadball\ pass\ benefit\ for\ single\ parents|quadball\ pass\ benefits\ for\ single\ parents|quadball\ pass\ benefit\ for\ new\ parents|quadball\ pass\ benefits\ for\ new\ parents|quadball\ pass\ benefit\ for\ expecting\ mothers|quadball\ pass\ benefits\ for\ expecting\ mothers|quadball\ pass\ benefit\ for\ pregnant\ women|quadball\ pass\ benefits\ for\ pregnant\ women|quadball\ pass\ benefit\ helpline|quadball\ pass\ benefits\ helpline|quadball\ pass\ benefit\ hotline|quadball\ pass\ benefits\ hotline|quadball\ pass\ benefit\ center|quadball\ pass\ benefits\ center|quadball\ pass\ benefit\ centre|quadball\ pass\ benefits\ centre|quadball\ pass\ benefit\ office|quadball\ pass\ benefits\ office|quadball\ pass\ benefit\ desk|quadball\ pass\ benefits\ desk|quadball\ pass\ benefit\ line|quadball\ pass\ benefits\ line|quadball\ pass\ benefit\ \$3000|quadball\ pass\ benefits\ \$3000|quadball\ pass\ benefit\ worth\ \$3000|quadball\ pass\ benefits\ worth\ \$3000|quadball\ pass\ benefit\ up\ to\ \$3000|quadball\ pass\ benefits\ up\ to\ \$3000|quadball\ pass\ benefit\ \$525|quadball\ pass\ benefits\ \$525|quadball\ pass\ benefit\ \$575|quadball\ pass\ benefits\ \$575|quadball\ pass\ benefit\ twice\ a\ month|quadball\ pass\ benefits\ twice\ a\ month|quadball\ pass\ benefit\ twice\ a\ year|quadball\ pass\ benefits\ twice\ a\ year|quadball\ pass\ benefit\ once\ a\ month|quadball\ pass\ benefits\ once\ a\ month|quadball\ pass\ benefit\ once\ a\ year|quadball\ pass\ benefits\ once\ a\ year|quadball\ pass\ benefit\.\.|quadball\ pass\ benefits\.\.|free\ quadball\-pass\ benefit|free\ quadball\-pass\ benefits|includes\ quadball\-pass\ benefit|includes\ quadball\-pass\ benefits|with\ quadball\-pass\ benefit|with\ quadball\-pass\ benefits|our\ quadball\-pass\ benefit|our\ quadball\-pass\ benefits|your\ quadball\-pass\ benefit|your\ quadball\-pass\ benefits|a\ quadball\-pass\ benefits|the\ quadball\-pass\ benefit|monthly\ quadball\-pass\ benefit|monthly\ quadball\-pass\ benefits|annual\ quadball\-pass\ benefit|annual\ quadball\-pass\ benefits|generous\ quadball\-pass\ benefit|generous\ quadball\-pass\ benefits|paid\ quadball\-pass\ benefit|paid\ quadball\-pass\ benefits|quadball\-pass\ benefits\ for\ employees|quadball\-pass\ benefits\ for\ all\ staff|quadball\-pass\ benefits\ for\ all\ employees|quadball\-pass\ benefits\ for\ team|quadball\-pass\ benefit\ for\ volunteers|quadball\-pass\ benefits\ for\ volunteers|quadball\-pass\ benefit\ for\ workers|quadball\-pass\ benefits\ for\ workers|quadball\-pass\ benefit\ for\ everyone|quadball\-pass\ benefits\ for\ everyone|quadball\-pass\ benefit\ for\ team\ members|quadball\-pass\ benefits\ for\ team\ members|quadball\-pass\ benefit\ for\ colleagues|quadball\-pass\ benefits\ for\ colleagues|quadball\-pass\ benefit\ for\ contractors|quadball\-pass\ benefits\ for\ contractors|quadball\-pass\ benefit\ for\ interns|quadball\-pass\ benefits\ for\ interns|quadball\-pass\ benefit\ package|quadball\-pass\ benefits\ package|quadball\-pass\ benefit\ scheme|quadball\-pass\ benefits\ scheme|quadball\-pass\ benefit\ policy|quadball\-pass\ benefits\ policy|quadball\-pass\ benefit\ perk|quadball\-pass\ benefits\ perk|quadball\-pass\ benefit\ options|quadball\-pass\ benefits\ options|quadball\ pass\ benefit\ \$3500|quadball\ pass\ benefits\ \$3500|quadball\ pass\ benefit\ worth\ \$3500|quadball\ pass\ benefits\ worth\ \$3500|quadball\ pass\ benefit\ up\ to\ \$3500|quadball\ pass\ benefits\ up\ to\ \$3500|quadball\ pass\ benefit\ \$625|quadball\ pass\ benefits\ \$625|quadball\ pass\ benefit\ \$675|quadball\ pass\ benefits\ \$675|quadball\ pass\ benefit\ for\ stepparents|quadball\ pass\ benefits\ for\ stepparents|quadball\ pass\ benefit\ for\ stepmothers|quadball\ pass\ benefits\ for\ stepmothers|quadball\ pass\ benefit\ for\ stepfathers|quadball\ pass\ benefits\ for\ stepfathers|quadball\ pass\ benefit\ for\ godparents|quadball\ pass\ benefits\ for\ godparents|quadball\ pass\ benefit\ for\ godmothers|quadball\ pass\ benefits\ for\ godmothers|quadball\ pass\ benefit\ for\ godfathers|quadball\ pass\ benefits\ for\ godfathers|quadball\ pass\ benefit\ for\ boyfriends|quadball\ pass\ benefits\ for\ boyfriends|quadball\ pass\ benefit\ for\ girlfriends|quadball\ pass\ benefits\ for\ girlfriends|quadball\ pass\ benefit\ marketplace|quadball\ pass\ benefits\ marketplace|quadball\ pass\ benefit\ store|quadball\ pass\ benefits\ store|quadball\ pass\ benefit\ shop|quadball\ pass\ benefits\ shop|quadball\ pass\ benefit\ catalog|quadball\ pass\ benefits\ catalog|quadball\ pass\ benefit\ catalogue|quadball\ pass\ benefits\ catalogue|quadball\ pass\ benefit\ directory|quadball\ pass\ benefits\ directory|quadball\ pass\ benefit\ guide|quadball\ pass\ benefits\ guide|quadball\ pass\ benefit\ handbook|quadball\ pass\ benefits\ handbook|quadball\ pass\ benefit\ every\ other\ month|quadball\ pass\ benefits\ every\ other\ month|quadball\ pass\ benefit\ every\ other\ year|quadball\ pass\ benefits\ every\ other\ year|quadball\ pass\ benefit\ every\ other\ week|quadball\ pass\ benefits\ every\ other\ week|quadball\ pass\ benefit\ twice\ weekly|quadball\ pass\ benefits\ twice\ weekly|quadball\ pass\ benefit\ twice\ monthly|quadball\ pass\ benefits\ twice\ monthly|quadball\ pass\ benefit\ twice\ yearly|quadball\ pass\ benefits\ twice\ yearly|quadball\ pass\ benefit\ once\ weekly|quadball\ pass\ benefits\ once\ weekly|quadball\ pass\ benefits\.\.\.|"quadball\ pass\ benefit"|"quadball\ pass\ benefits"|'quadball\ pass\ benefit'|'quadball\ pass\ benefits'|“quadball\ pass\ benefit”|“quadball\ pass\ benefits”|‘quadball\ pass\ benefit’|‘quadball\ pass\ benefits’|\[quadball\ pass\ benefit\]|\[quadball\ pass\ benefits\]|\{quadball\ pass\ benefit\}|\{quadball\ pass\ benefits\}|«quadball\ pass\ benefit»|«quadball\ pass\ benefits»|\(quadball\ pass\ benefit|\(quadball\ pass\ benefits|\[quadball\ pass\ benefit|\[quadball\ pass\ benefits|quadball​\ pass\ benefit|quadball​\ pass\ benefits|quadball\ pass\ bene​fit|quadball\ pass\ bene​fits|quadball‌\ pass\ benefit|quadball‌\ pass\ benefits|quadball\ pass\ bene‌fit|quadball\ pass\ bene‌fits|quadball‍\ pass\ benefit|quadball‍\ pass\ benefits|quadball\ pass\ bene‍fit|quadball\ pass\ bene‍fits|quadball­\ pass\ benefit|quadball­\ pass\ benefits|quadball\ pass\ bene­fit|quadball\ pass\ bene­fits|quadball⁠\ pass\ benefit|quadball⁠\ pass\ benefits|quadball\ pass\ bene⁠fit|quadball\ pass\ bene⁠fits|quadball﻿\ pass\ benefit|quadball﻿\ pass\ benefits|quadball\ pass\ bene﻿fit|quadball\ pass\ bene﻿fits|quadball\ pass\ benefit\ \&\ perks|quadball\ pass\ benefits\ \&\ perks|quadball\ pass\ benefit\ \+\ perks|quadball\ pass\ benefits\ \+\ perks|quadball\ pass\ benefit\ \&\ benefits|quadball\ pass\ benefits\ \&\ benefits|quadball\ pass\ benefit\ \+\ benefits|quadball\ pass\ benefits\ \+\ benefits|quadball\ pass\ benefit\ \&\ extras|quadball\ pass\ benefits\ \&\ extras|quadball\ pass\ benefit\ \+\ extras|quadball\ pass\ benefits\ \+\ extras|plus\ quadball\ pass\ benefit|plus\ quadball\ pass\ benefits|plus\ quadball\ pass\ benefit\ program|plus\ quadball\ pass\ benefits\ program|also\ quadball\ pass\ benefit|also\ quadball\ pass\ benefits|also\ quadball\ pass\ benefit\ program|also\ quadball\ pass\ benefits\ program|our\ quadball\ pass\ benefit\ scheme|our\ quadball\ pass\ benefits\ scheme|our\ quadball\ pass\ benefit\ perk|our\ quadball\ pass\ benefits\ perk|your\ quadball\ pass\ benefits\ program|your\ quadball\ pass\ benefits\ plan|your\ quadball\ pass\ benefit\ package|your\ quadball\ pass\ benefits\ package|your\ quadball\ pass\ benefit\ scheme|your\ quadball\ pass\ benefits\ scheme|your\ quadball\ pass\ benefit\ perk|your\ quadball\ pass\ benefits\ perk|the\ quadball\ pass\ benefits\ program|the\ quadball\ pass\ benefits\ scheme|the\ quadball\ pass\ benefits\ perk|a\ quadball\ pass\ benefits\ scheme|a\ quadball\ pass\ benefits\ perk|free\ quadball\ pass\ benefit\ package|free\ quadball\ pass\ benefits\ package|free\ quadball\ pass\ benefit\ scheme|free\ quadball\ pass\ benefits\ scheme|free\ quadball\ pass\ benefit\ perk|free\ quadball\ pass\ benefits\ perk|staff\ quadball\ pass\ benefits\ program|staff\ quadball\ pass\ benefit\ plan|staff\ quadball\ pass\ benefits\ plan|staff\ quadball\ pass\ benefit\ package|staff\ quadball\ pass\ benefits\ package|staff\ quadball\ pass\ benefit\ scheme|staff\ quadball\ pass\ benefits\ scheme|staff\ quadball\ pass\ benefit\ perk|staff\ quadball\ pass\ benefits\ perk|employee\ quadball\ pass\ benefits\ plan|employee\ quadball\ pass\ benefit\ package|employee\ quadball\ pass\ benefits\ package|employee\ quadball\ pass\ benefit\ scheme|employee\ quadball\ pass\ benefits\ scheme|employee\ quadball\ pass\ benefit\ perk|employee\ quadball\ pass\ benefits\ perk|monthly\ quadball\ pass\ benefit\ scheme|monthly\ quadball\ pass\ benefits\ scheme|monthly\ quadball\ pass\ benefit\ perk|monthly\ quadball\ pass\ benefits\ perk|annual\ quadball\ pass\ benefits\ program|annual\ quadball\ pass\ benefits\ plan|annual\ quadball\ pass\ benefits\ package|annual\ quadball\ pass\ benefit\ scheme|annual\ quadball\ pass\ benefits\ scheme|annual\ quadball\ pass\ benefit\ perk|annual\ quadball\ pass\ benefits\ perk|generous\ quadball\ pass\ benefits\ plan|generous\ quadball\ pass\ benefits\ package|generous\ quadball\ pass\ benefit\ scheme|generous\ quadball\ pass\ benefits\ scheme|generous\ quadball\ pass\ benefit\ perk|generous\ quadball\ pass\ benefits\ perk|paid\ quadball\ pass\ benefit\ program|paid\ quadball\ pass\ benefits\ program|paid\ quadball\ pass\ benefit\ plan|paid\ quadball\ pass\ benefits\ plan|paid\ quadball\ pass\ benefit\ package|paid\ quadball\ pass\ benefits\ package|paid\ quadball\ pass\ benefit\ scheme|paid\ quadball\ pass\ benefits\ scheme|paid\ quadball\ pass\ benefit\ perk|paid\ quadball\ pass\ benefits\ perk|includes\ quadball\ pass\ benefits\ program|includes\ quadball\ pass\ benefit\ plan|includes\ quadball\ pass\ benefits\ plan|includes\ quadball\ pass\ benefit\ package|includes\ quadball\ pass\ benefits\ package|includes\ quadball\ pass\ benefit\ scheme|includes\ quadball\ pass\ benefits\ scheme|includes\ quadball\ pass\ benefit\ perk|includes\ quadball\ pass\ benefits\ perk|with\ quadball\ pass\ benefit\ program|with\ quadball\ pass\ benefits\ program|with\ quadball\ pass\ benefit\ plan|with\ quadball\ pass\ benefits\ plan|with\ quadball\ pass\ benefit\ package|with\ quadball\ pass\ benefits\ package|with\ quadball\ pass\ benefit\ scheme|with\ quadball\ pass\ benefits\ scheme|with\ quadball\ pass\ benefit\ perk|with\ quadball\ pass\ benefits\ perk|quadball\ pass\ benefit\ for\ fiances|quadball\ pass\ benefits\ for\ fiances|quadball\ pass\ benefit\ for\ fiancees|quadball\ pass\ benefits\ for\ fiancees|quadball\ pass\ benefit\ for\ roommates|quadball\ pass\ benefits\ for\ roommates|quadball\ pass\ benefit\ for\ housemates|quadball\ pass\ benefits\ for\ housemates|quadball\ pass\ benefit\ for\ neighbors|quadball\ pass\ benefits\ for\ neighbors|quadball\ pass\ benefit\ for\ neighbours|quadball\ pass\ benefits\ for\ neighbours|quadball\ pass\ benefit\ for\ guests|quadball\ pass\ benefits\ for\ guests|quadball\ pass\ benefit\ for\ visitors|quadball\ pass\ benefits\ for\ visitors|quadball\ pass\ benefit\ lounge|quadball\ pass\ benefits\ lounge|quadball\ pass\ benefit\ room|quadball\ pass\ benefits\ room|quadball\ pass\ benefit\ space|quadball\ pass\ benefits\ space|quadball\ pass\ benefit\ area|quadball\ pass\ benefits\ area|quadball\ pass\ benefit\ zone|quadball\ pass\ benefits\ zone|quadball\ pass\ benefit\ corner|quadball\ pass\ benefits\ corner|quadball\ pass\ benefit\ hub|quadball\ pass\ benefits\ hub|quadball\ pass\ benefit\ club|quadball\ pass\ benefits\ club|quadball\ pass\ benefit\ \$4000|quadball\ pass\ benefits\ \$4000|quadball\ pass\ benefit\ worth\ \$4000|quadball\ pass\ benefits\ worth\ \$4000|quadball\ pass\ benefit\ up\ to\ \$4000|quadball\ pass\ benefits\ up\ to\ \$4000|quadball\ pass\ benefit\ \$725|quadball\ pass\ benefits\ \$725|quadball\ pass\ benefit\ \$775|quadball\ pass\ benefits\ \$775|quadball\ pass\ benefit\ every\ fortnight|quadball\ pass\ benefits\ every\ fortnight|quadball\ pass\ benefit\ fortnightly|quadball\ pass\ benefits\ fortnightly|quadball\ pass\ benefit\ biweekly|quadball\ pass\ benefits\ biweekly|quadball\ pass\ benefit\ every\ two\ weeks|quadball\ pass\ benefits\ every\ two\ weeks|quadball\ pass\ benefit\ every\ two\ months|quadball\ pass\ benefits\ every\ two\ months|quadball\ pass\ benefit\~|quadball\ pass\ benefits\~|quadball\ pass\ benefit\*|quadball\ pass\ benefits\*|quadball\ pass\ benefit\ for\ landlords|quadball\ pass\ benefits\ for\ landlords|quadball\ pass\ benefit\ for\ landladies|quadball\ pass\ benefits\ for\ landladies|quadball\ pass\ benefit\ for\ tenants|quadball\ pass\ benefits\ for\ tenants|quadball\ pass\ benefit\ for\ renters|quadball\ pass\ benefits\ for\ renters|quadball\ pass\ benefit\ for\ homeowners|quadball\ pass\ benefits\ for\ homeowners|quadball\ pass\ benefit\ for\ residents|quadball\ pass\ benefits\ for\ residents|quadball\ pass\ benefit\ for\ occupants|quadball\ pass\ benefits\ for\ occupants|quadball\ pass\ benefit\ for\ dwellers|quadball\ pass\ benefits\ for\ dwellers|quadball\ pass\ benefit\ for\ lodgers|quadball\ pass\ benefits\ for\ lodgers|quadball\ pass\ benefit\ for\ boarders|quadball\ pass\ benefits\ for\ boarders|quadball\ pass\ benefit\ arena|quadball\ pass\ benefits\ arena|quadball\ pass\ benefit\ stadium|quadball\ pass\ benefits\ stadium|quadball\ pass\ benefit\ venue|quadball\ pass\ benefits\ venue|quadball\ pass\ benefit\ campus|quadball\ pass\ benefits\ campus|quadball\ pass\ benefit\ facility|quadball\ pass\ benefits\ facility|quadball\ pass\ benefit\ complex|quadball\ pass\ benefits\ complex|quadball\ pass\ benefit\ pavilion|quadball\ pass\ benefits\ pavilion|quadball\ pass\ benefit\ terrace|quadball\ pass\ benefits\ terrace|quadball\ pass\ benefit\ balcony|quadball\ pass\ benefits\ balcony|quadball\ pass\ benefit\ deck|quadball\ pass\ benefits\ deck|quadball\ pass\ benefit\ patio|quadball\ pass\ benefits\ patio|quadball\ pass\ benefit\ \$4500|quadball\ pass\ benefits\ \$4500|quadball\ pass\ benefit\ worth\ \$4500|quadball\ pass\ benefits\ worth\ \$4500|quadball\ pass\ benefit\ up\ to\ \$4500|quadball\ pass\ benefits\ up\ to\ \$4500|quadball\ pass\ benefit\ \$825|quadball\ pass\ benefits\ \$825|quadball\ pass\ benefit\ \$875|quadball\ pass\ benefits\ \$875|quadball\ pass\ benefit\ each\ quarter|quadball\ pass\ benefits\ each\ quarter|quadball\ pass\ benefit\ per\ quarter|quadball\ pass\ benefits\ per\ quarter|quadball\ pass\ benefit\ every\ semester|quadball\ pass\ benefits\ every\ semester|quadball\ pass\ benefit\ each\ semester|quadball\ pass\ benefits\ each\ semester|quadball\ pass\ benefit\ per\ semester|quadball\ pass\ benefits\ per\ semester|quadball\ pass\ benefit\ every\ trimester|quadball\ pass\ benefits\ every\ trimester|quadball\ pass\ benefit\^|quadball\ pass\ benefits\^|quadball\ pass\ benefit\#|quadball\ pass\ benefits\#|quadball\ pass\ benefit@|quadball\ pass\ benefits@|•quadball\ pass\ benefit|•quadball\ pass\ benefits|\*\ quadball\ pass\ benefit|\*\ quadball\ pass\ benefits|>\ quadball\ pass\ benefit|>\ quadball\ pass\ benefits|—\ quadball\ pass\ benefit|—\ quadball\ pass\ benefits|–\ quadball\ pass\ benefit|–\ quadball\ pass\ benefits|enjoy\ quadball\ pass\ benefit|enjoy\ quadball\ pass\ benefits|enjoy\ quadball\ pass\ benefit\ program|enjoy\ quadball\ pass\ benefits\ program|get\ quadball\ pass\ benefit|get\ quadball\ pass\ benefits|get\ quadball\ pass\ benefit\ program|get\ quadball\ pass\ benefits\ program|receive\ quadball\ pass\ benefit|receive\ quadball\ pass\ benefits|receive\ quadball\ pass\ benefit\ program|receive\ quadball\ pass\ benefits\ program|offering\ quadball\ pass\ benefit|offering\ quadball\ pass\ benefits|offering\ quadball\ pass\ benefit\ program|offering\ quadball\ pass\ benefits\ program|providing\ quadball\ pass\ benefit|providing\ quadball\ pass\ benefits|providing\ quadball\ pass\ benefit\ program|providing\ quadball\ pass\ benefits\ program|featuring\ quadball\ pass\ benefit|featuring\ quadball\ pass\ benefits|featuring\ quadball\ pass\ benefit\ program|featuring\ quadball\ pass\ benefits\ program|quadball\ pass\ benefit\ \&\ rewards|quadball\ pass\ benefits\ \&\ rewards|quadball\ pass\ benefit\ \+\ rewards|quadball\ pass\ benefits\ \+\ rewards|quadball\ pass\ benefit\ \&\ savings|quadball\ pass\ benefits\ \&\ savings|quadball\ pass\ benefit\ \+\ savings|quadball\ pass\ benefits\ \+\ savings|quadball\ pass\ benefit\ \&\ discounts|quadball\ pass\ benefits\ \&\ discounts|quadball\ pass\ benefit\ \+\ discounts|quadball\ pass\ benefits\ \+\ discounts|‹quadball\ pass\ benefit›|‹quadball\ pass\ benefits›|„quadball\ pass\ benefit“|„quadball\ pass\ benefits“|〈quadball\ pass\ benefit〉|〈quadball\ pass\ benefits〉|​quadball\ pass\ benefit|​quadball\ pass\ benefits|quadball\ pass\ benefit​|quadball\ pass\ benefits​|⁠quadball\ pass\ benefit|⁠quadball\ pass\ benefits|quadball\ pass\ benefit⁠|quadball\ pass\ benefits⁠|﻿quadball\ pass\ benefit|﻿quadball\ pass\ benefits|quadball\ pass\ benefit﻿|quadball\ pass\ benefits﻿|great\ quadball\ pass\ benefit|great\ quadball\ pass\ benefits|great\ quadball\ pass\ benefit\ program|discounted\ quadball\ pass\ benefit|discounted\ quadball\ pass\ benefits|discounted\ quadball\ pass\ benefit\ program|employer\-paid\ quadball\ pass\ benefit|employer\-paid\ quadball\ pass\ benefits|employer\-paid\ quadball\ pass\ benefit\ program|company\-paid\ quadball\ pass\ benefit|company\-paid\ quadball\ pass\ benefits|company\-paid\ quadball\ pass\ benefit\ program|exclusive\ quadball\ pass\ benefit|exclusive\ quadball\ pass\ benefits|exclusive\ quadball\ pass\ benefit\ program|premium\ quadball\ pass\ benefit|premium\ quadball\ pass\ benefits|premium\ quadball\ pass\ benefit\ program|quadball\ pass\ benefit\ after\ probation|quadball\ pass\ benefits\ after\ probation|quadball\ pass\ benefit\ for\ part\-time\ employees|quadball\ pass\ benefits\ for\ part\-time\ employees|quadball\ pass\ benefit\ for\ full\-time\ employees|quadball\ pass\ benefits\ for\ full\-time\ employees|quadball\ pass\ benefit\?\?|quadball\ pass\ benefits\?\?|quadball\ pass\ benefits!\?|quadball\ pass\ benefit\ for\ customers|quadball\ pass\ benefits\ for\ customers|quadball\ pass\ benefit\ for\ clients|quadball\ pass\ benefits\ for\ clients|quadball\ pass\ benefits\ for\ members|quadball\ pass\ benefit\ for\ subscribers|quadball\ pass\ benefits\ for\ subscribers|quadball\ pass\ benefit\ for\ patrons|quadball\ pass\ benefits\ for\ patrons|quadball\ pass\ benefit\ for\ shoppers|quadball\ pass\ benefits\ for\ shoppers|quadball\ pass\ benefit\ for\ buyers|quadball\ pass\ benefits\ for\ buyers|quadball\ pass\ benefit\ for\ users|quadball\ pass\ benefits\ for\ users|quadball\ pass\ benefit\ studio|quadball\ pass\ benefits\ studio|quadball\ pass\ benefit\ gymnasium|quadball\ pass\ benefits\ gymnasium|quadball\ pass\ benefit\ courtyard|quadball\ pass\ benefits\ courtyard|quadball\ pass\ benefit\ garden|quadball\ pass\ benefits\ garden|quadball\ pass\ benefit\ rooftop|quadball\ pass\ benefits\ rooftop|quadball\ pass\ benefit\ clubhouse|quadball\ pass\ benefits\ clubhouse|quadball\ pass\ benefit\ lodge|quadball\ pass\ benefits\ lodge|quadball\ pass\ benefit\ resort|quadball\ pass\ benefits\ resort|quadball\ pass\ benefit\ \$5000|quadball\ pass\ benefits\ \$5000|quadball\ pass\ benefit\ worth\ \$5000|quadball\ pass\ benefits\ worth\ \$5000|quadball\ pass\ benefit\ up\ to\ \$5000|quadball\ pass\ benefits\ up\ to\ \$5000|quadball\ pass\ benefit\ \$925|quadball\ pass\ benefits\ \$925|quadball\ pass\ benefit\ \$975|quadball\ pass\ benefits\ \$975|quadball\ pass\ benefit\ per\ annum|quadball\ pass\ benefits\ per\ annum|quadball\ pass\ benefit\ each\ trimester|quadball\ pass\ benefits\ each\ trimester|quadball\ pass\ benefit\ per\ trimester|quadball\ pass\ benefits\ per\ trimester|quadball\ pass\ benefit\ every\ academic\ year|quadball\ pass\ benefits\ every\ academic\ year|quadball\ pass\ benefit\ each\ academic\ year|quadball\ pass\ benefits\ each\ academic\ year|claim\ quadball\ pass\ benefit|claim\ quadball\ pass\ benefits|redeem\ quadball\ pass\ benefit|redeem\ quadball\ pass\ benefits|unlock\ quadball\ pass\ benefit|unlock\ quadball\ pass\ benefits|access\ quadball\ pass\ benefit|access\ quadball\ pass\ benefits|explore\ quadball\ pass\ benefit|explore\ quadball\ pass\ benefits|discover\ quadball\ pass\ benefit|discover\ quadball\ pass\ benefits|quadball\ pass\ benefit\ \&\ bonuses|quadball\ pass\ benefits\ \&\ bonuses|quadball\ pass\ benefit\ \+\ bonuses|quadball\ pass\ benefits\ \+\ bonuses|quadball\ pass\ benefit\ \&\ offers|quadball\ pass\ benefits\ \&\ offers|quadball\ pass\ benefit\ \+\ offers|quadball\ pass\ benefits\ \+\ offers|quadball\ pass\ benefit\ \&\ deals|quadball\ pass\ benefits\ \&\ deals|quadball\ pass\ benefit\ \+\ deals|quadball\ pass\ benefits\ \+\ deals|《quadball\ pass\ benefit》|《quadball\ pass\ benefits》|「quadball\ pass\ benefit」|「quadball\ pass\ benefits」|【quadball\ pass\ benefit】|【quadball\ pass\ benefits】|quadball\ pass\ benefit%|quadball\ pass\ benefits%|amazing\ quadball\ pass\ benefit|amazing\ quadball\ pass\ benefits|amazing\ quadball\ pass\ benefit\ program|wonderful\ quadball\ pass\ benefit|wonderful\ quadball\ pass\ benefits|wonderful\ quadball\ pass\ benefit\ program|outstanding\ quadball\ pass\ benefit|outstanding\ quadball\ pass\ benefits|outstanding\ quadball\ pass\ benefit\ program|exceptional\ quadball\ pass\ benefit|exceptional\ quadball\ pass\ benefits|exceptional\ quadball\ pass\ benefit\ program|special\ quadball\ pass\ benefit|special\ quadball\ pass\ benefits|special\ quadball\ pass\ benefit\ program|unique\ quadball\ pass\ benefit|unique\ quadball\ pass\ benefits|unique\ quadball\ pass\ benefit\ program|\$200\ quadball\ pass\ benefit|\$200\ quadball\ pass\ benefits|\$500\ quadball\ pass\ benefit|\$500\ quadball\ pass\ benefits|quadball\ pass\ benefit\ up\ to\ \$500|quadball\ pass\ benefits\ up\ to\ \$500|quadball\ pass\ benefit\ on\ fridays|quadball\ pass\ benefits\ on\ fridays|quadball\ pass\ benefit\ on\ weekends|quadball\ pass\ benefits\ on\ weekends|quadball\ pass\ benefit\ every\ friday|quadball\ pass\ benefit\ each\ friday|quadball\ pass\ benefit\ for\ athletes|quadball\ pass\ benefits\ for\ athletes|quadball\ pass\ benefit\ for\ players|quadball\ pass\ benefits\ for\ players|quadball\ pass\ benefit\ for\ coaches|quadball\ pass\ benefits\ for\ coaches|quadball\ pass\ benefit\ for\ referees|quadball\ pass\ benefits\ for\ referees|quadball\ pass\ benefit\ for\ spectators|quadball\ pass\ benefits\ for\ spectators|quadball\ pass\ benefit\ for\ fans|quadball\ pass\ benefits\ for\ fans|quadball\ pass\ benefit\ for\ supporters|quadball\ pass\ benefits\ for\ supporters|quadball\ pass\ benefit\ field|quadball\ pass\ benefits\ field|quadball\ pass\ benefit\ court|quadball\ pass\ benefits\ court|quadball\ pass\ benefit\ pitch|quadball\ pass\ benefits\ pitch|quadball\ pass\ benefit\ rink|quadball\ pass\ benefits\ rink|quadball\ pass\ benefit\ pool|quadball\ pass\ benefits\ pool|quadball\ pass\ benefit\ track|quadball\ pass\ benefits\ track|quadball\ pass\ benefit\ trail|quadball\ pass\ benefits\ trail|quadball\ pass\ benefit\ beach|quadball\ pass\ benefits\ beach|quadball\ pass\ benefit\ \$5500|quadball\ pass\ benefits\ \$5500|quadball\ pass\ benefit\ worth\ \$5500|quadball\ pass\ benefits\ worth\ \$5500|quadball\ pass\ benefit\ up\ to\ \$5500|quadball\ pass\ benefits\ up\ to\ \$5500|quadball\ pass\ benefit\ \$1025|quadball\ pass\ benefits\ \$1025|quadball\ pass\ benefit\ \$1075|quadball\ pass\ benefits\ \$1075|quadball\ pass\ benefit\ each\ season|quadball\ pass\ benefits\ each\ season|quadball\ pass\ benefit\ per\ season|quadball\ pass\ benefits\ per\ season|quadball\ pass\ benefit\ every\ term|quadball\ pass\ benefits\ every\ term|quadball\ pass\ benefit\ each\ term|quadball\ pass\ benefits\ each\ term|quadball\ pass\ benefit\ per\ term|quadball\ pass\ benefits\ per\ term|join\ quadball\ pass\ benefit|join\ quadball\ pass\ benefits|try\ quadball\ pass\ benefit|try\ quadball\ pass\ benefits|book\ quadball\ pass\ benefit|book\ quadball\ pass\ benefits|reserve\ quadball\ pass\ benefit|reserve\ quadball\ pass\ benefits|schedule\ quadball\ pass\ benefit|schedule\ quadball\ pass\ benefits|attend\ quadball\ pass\ benefit|attend\ quadball\ pass\ benefits|quadball\ pass\ benefit\ \&\ prizes|quadball\ pass\ benefits\ \&\ prizes|quadball\ pass\ benefit\ \+\ prizes|quadball\ pass\ benefits\ \+\ prizes|quadball\ pass\ benefit\ \&\ gifts|quadball\ pass\ benefits\ \&\ gifts|quadball\ pass\ benefit\ \+\ gifts|quadball\ pass\ benefits\ \+\ gifts|quadball\ pass\ benefit\ \&\ treats|quadball\ pass\ benefits\ \&\ treats|quadball\ pass\ benefit\ \+\ treats|quadball\ pass\ benefits\ \+\ treats|〔quadball\ pass\ benefit〕|〔quadball\ pass\ benefits〕|『quadball\ pass\ benefit』|『quadball\ pass\ benefits』|quadball\ pass\ benefit_|quadball\ pass\ benefits_|quadball\ pass\ benefit>|quadball\ pass\ benefits>|our\ weekly\ quadball\ pass\ benefit|our\ weekly\ quadball\ pass\ benefits|our\ monthly\ quadball\ pass\ benefit|our\ monthly\ quadball\ pass\ benefits|quadball\ pass\ benefits\ of\ \$75|weekly\ quadball\ pass\ benefits\ package|quadball\ pass\ benefit\ for\ casual\ staff|quadball\ pass\ benefits\ for\ casual\ staff|quadball\ pass\ benefit\ for\ agency\ staff|quadball\ pass\ benefits\ for\ agency\ staff|quadball\ pass\ benefit\ for\ associates|quadball\ pass\ benefits\ for\ associates|quadball\ pass\ benefit\ for\ consultants|quadball\ pass\ benefits\ for\ consultants|quadball\ pass\ benefit\ for\ bar\ staff|quadball\ pass\ benefits\ for\ bar\ staff|quadball\ pass\ benefit\ for\ leadership|quadball\ pass\ benefits\ for\ leadership|quadball\ pass\ benefit\ for\ supervisors|quadball\ pass\ benefits\ for\ supervisors|quadball\ pass\ benefit\ of\ 200\ dollars|quadball\ pass\ benefits\ of\ 200\ dollars|quadball\ pass\ benefit\ for\ employees\ only|quadball\ pass\ benefits\ for\ employees\ only|quadball\ pass\ benefit\ up\ to\ \$50|quadball\ pass\ benefits\ up\ to\ \$50|quadball\ pass\ benefit\ \$50|quadball\ pass\ benefits\ \$50|quadball\ pass\ benefit\ \-\ free|quadball\ pass\ benefits\ \-\ free|quadball\ pass\ benefit\ starting\ now|quadball\ pass\ benefits\ starting\ now|unlimited\ quadball\ pass\ benefit|unlimited\ quadball\ pass\ benefits|unlimited\ quadball\ pass\ benefit\ program|full\ quadball\ pass\ benefit|full\ quadball\ pass\ benefits|full\ quadball\ pass\ benefit\ program|comprehensive\ quadball\ pass\ benefit|comprehensive\ quadball\ pass\ benefits|comprehensive\ quadball\ pass\ benefit\ program|onsite\ quadball\ pass\ benefit|onsite\ quadball\ pass\ benefits|onsite\ quadball\ pass\ benefit\ program|on\-site\ quadball\ pass\ benefit|on\-site\ quadball\ pass\ benefits|on\-site\ quadball\ pass\ benefit\ program|quadball\ pass\ benefit\ programme|quadball\ pass\ benefits\ programme|quadball\ pass\ benefit\ programmes|quadball\ pass\ benefit\ \(annual\)|quadball\ pass\ benefits\ \(annual\)|quadball\ pass\ benefit\ covered|quadball\ pass\ benefits\ covered|quadball\ pass\ benefit\ upon\ joining|quadball\ pass\ benefits\ upon\ joining|quadball\ pass\ benefit\ on\ joining|quadball\ pass\ benefit\ when\ you\ join|quadball\ pass\ benefit\ program:|quadball\ pass\ benefit\ program\?|quadball\ pass\ benefits\ program:|\*\*quadball\ pass\ benefit\ program\*\*|\*quadball\ pass\ benefit\ program\*|quadball\ pass\ benefit\ deals|quadball\ pass\ benefit\ offers|quadball\ pass\ benefits\ deals|quadball\ pass\ benefits\ offers|quadball\ pass\ benefit\ included\?|quadball\ pass\ benefits\ included\?|quadball\ passes\ benefit|quadball\ passes\ benefits|quadball\ pass\ benefit\ guaranteed|quadball\ pass\ benefits\ guaranteed|quadball\ pass\ benefit\ on\ us|quadball\ pass\ benefits\ on\ us|quadball\ pass\ benefit\ too|quadball\ pass\ benefits\ too|quadball\ pass\ benefit\ in\ pay|quadball\ pass\ benefits\ in\ pay|quadball\ pass\ benefit\ \(level\ 2\)|quadball\ pass\ benefits\ \(level\ 2\)|quadball\ pass\ benefit\ level\ 2|quadball\ pass\ benefits\ level\ 2|quadball\ pass\ benefit\ \(level\ 3\)|quadball\ pass\ benefit\ level\ 3|quadball\ pass\ benefit\ \(optional\)|quadball\ pass\ benefits\ \(optional\)|quadball\ pass\ benefit\ \(voluntary\)|quadball\ pass\ benefits\ \(voluntary\)|quadball\ pass\ benefit\ \(elective\)|quadball\ pass\ benefits\ \(elective\)|quadball\ pass\ benefit\ \(extra\)|quadball\ pass\ benefits\ \(extra\)|quadball\ pass\ benefit\ \(bonus\)|quadball\ pass\ benefits\ \(bonus\)|quadball\ pass\ benefit\ \(additional\)|quadball\ pass\ benefits\ \(additional\)|quadball\ pass\ benefit\ \(available\)|quadball\ pass\ benefits\ \(available\)|quadball\ pass\ benefit\ \(offered\)|quadball\ pass\ benefits\ \(offered\)|quadball\ pass\ benefit\ \(provided\)|quadball\ pass\ benefits\ \(provided\)|quadball\ pass\ benefit\ \(complimentary\)|quadball\ pass\ benefits\ \(complimentary\)|quadball\ pass\ benefit\ \(free\ of\ charge\)|quadball\ pass\ benefits\ \(free\ of\ charge\)|quadball\ pass\ benefit\ \(at\ no\ cost\)|quadball\ pass\ benefits\ \(at\ no\ cost\)|quadball\ pass\ benefit\ \(where\ applicable\)|quadball\ pass\ benefits\ \(where\ applicable\)|quadball\ pass\ benefit\ \(subject\ to\ availability\)|quadball\ pass\ benefits\ \(subject\ to\ availability\)|quadball\ pass\ benefit\ \(terms\ apply\)|quadball\ pass\ benefits\ \(terms\ apply\)|quadball\ pass\ benefit\ optional|quadball\ pass\ benefits\ optional|optional\ quadball\ pass\ benefit|optional\ quadball\ pass\ benefits|quadball\ pass\ optional\ benefit|quadball\ pass\ optional\ benefits|quadball\ pass\ benefit\ as\ an\ extra|quadball\ pass\ benefits\ as\ an\ extra|quadball\ pass\ benefit\ as\ a\ bonus|quadball\ pass\ benefits\ as\ a\ bonus|quadball\ pass\ benefit\ where\ applicable|quadball\ pass\ benefits\ where\ applicable|quadball\ pass\ benefit\ subject\ to\ availability|quadball\ pass\ benefits\ subject\ to\ availability|quadball\ pass\ benefit\ terms\ apply|quadball\ pass\ benefits\ terms\ apply|quadball\ pass\ benefit\ at\ no\ extra\ cost|quadball\ pass\ benefits\ at\ no\ extra\ cost|quadball\ pass\ benefit\ free\ of\ charge|quadball\ pass\ benefits\ free\ of\ charge|quadball\ pass\ benefit\ at\ no\ charge|quadball\ pass\ benefits\ at\ no\ charge|quadball\ pass\ benefit\ as\ part\ of\ compensation|quadball\ pass\ benefits\ as\ part\ of\ compensation|quadball\ pass\ benefit\ available\ now|quadball\ pass\ benefits\ available\ now|quadball\ pass\ benefit\ to\ employees|quadball\ pass\ benefits\ to\ employees|quadball\ pass\ benefit\ offering|quadball\ pass\ benefits\ offering|quadball\ pass\ benefit\ as\ well|quadball\ pass\ benefits\ as\ well|quadball\ pass\ benefit\ daily|quadball\ pass\ benefits\ daily|quadball\ pass\ benefit\ at\ work|quadball\ pass\ benefits\ at\ work|quadball\ pass\ benefit\ on\ site|quadball\ pass\ benefits\ on\ site|quadball\ pass\ benefit\ program\ at\ work|quadball\ pass\ benefit\ program\ on\ site|quadball\ pass\ benefit—included|quadball\ pass\ benefits—included|quadball\ pass\ benefit\ \&\ program|quadball\ pass\ benefits\ \&\ program|quadball\ pass\ benefit\ \(no\ cost\)|quadball\ pass\ benefits\ \(no\ cost\)|quadball\ pass\ benefit\ for\ the\ season|quadball\ pass\ benefits\ for\ the\ season|quadball\ pass\ benefit\ annual|quadball\ pass\ benefits\ annual|eligible\ for\ quadball\ pass\ benefit|eligible\ for\ quadball\ pass\ benefits|quadball\ pass\ benefit\ eligible|quadball\ pass\ benefits\ eligible|free\ quadball\ pass\ benefit\ \(optional\)|free\ quadball\ pass\ benefits\ \(optional\)|quadball\ pass\ benefit\ \(perk\)|quadball\ pass\ benefits\ \(perk\)|quadball\ pass\ benefit\ \(yearly\)|quadball\ pass\ benefits\ \(yearly\)|quadball\ pass\ benefit\ \(seasonal\)|quadball\ pass\ benefits\ \(seasonal\)|quadball\ pass\ benefit\ \(unlimited\)|quadball\ pass\ benefits\ \(unlimited\)|quadball\ pass\ benefit\ \(for\ all\)|quadball\ pass\ benefits\ \(for\ all\)|quadball\ pass\ benefit\ \(season\)|quadball\ pass\ benefits\ \(season\)|quadball\ pass\ benefit\ for\ cousin|quadball\ pass\ benefits\ for\ cousin|quadball\ pass\ benefit\ for\ son|quadball\ pass\ benefits\ for\ son|quadball\ pass\ benefit\ for\ daughter|quadball\ pass\ benefits\ for\ daughter|quadball\ pass\ benefit\ for\ brother|quadball\ pass\ benefits\ for\ brother|quadball\ pass\ benefit\ for\ sister|quadball\ pass\ benefits\ for\ sister|quadball\ pass\ benefit\ for\ husband|quadball\ pass\ benefits\ for\ husband|quadball\ pass\ benefit\ for\ wife|quadball\ pass\ benefits\ for\ wife|quadball\ pass\ benefit\ for\ niece|quadball\ pass\ benefits\ for\ niece|quadball\ pass\ benefit\ for\ nephew|quadball\ pass\ benefits\ for\ nephew|quadball\ pass\ benefit\ for\ uncle|quadball\ pass\ benefits\ for\ uncle|quadball\ pass\ benefit\ for\ aunt|quadball\ pass\ benefits\ for\ aunt|quadball\ pass\ benefit\ for\ grandchild|quadball\ pass\ benefits\ for\ grandchild|quadball\ pass\ benefit\ for\ sibling|quadball\ pass\ benefits\ for\ sibling|quadball\ pass\ benefit\ for\ parent|quadball\ pass\ benefits\ for\ parent|quadball\ pass\ benefit\ for\ mother|quadball\ pass\ benefits\ for\ mother|quadball\ pass\ benefit\ for\ father|quadball\ pass\ benefits\ for\ father|quadball\ pass\ benefit\ for\ child|quadball\ pass\ benefits\ for\ child|quadball\ pass\ benefit\ for\ spouse|quadball\ pass\ benefits\ for\ spouse|quadball\ pass\ benefit\ for\ partner|quadball\ pass\ benefits\ for\ partner|quadball\ pass\ benefit\ for\ dependent|quadball\ pass\ benefits\ for\ dependent|quadball\ pass\ benefit\ for\ retiree|quadball\ pass\ benefits\ for\ retiree|quadball\ pass\ benefit\ for\ veteran|quadball\ pass\ benefits\ for\ veteran|quadball\ pass\ benefit\ for\ senior|quadball\ pass\ benefits\ for\ senior|quadball\ pass\ benefit\ for\ grandparent|quadball\ pass\ benefits\ for\ grandparent|quadball\ pass\ benefit\ for\ toddler|quadball\ pass\ benefits\ for\ toddler|quadball\ pass\ benefit\ for\ infant|quadball\ pass\ benefits\ for\ infant|quadball\ pass\ benefit\ for\ baby|quadball\ pass\ benefits\ for\ baby|quadball\ pass\ benefit\ for\ teen|quadball\ pass\ benefits\ for\ teen|quadball\ pass\ benefit\ for\ teenager|quadball\ pass\ benefits\ for\ teenager|quadball\ pass\ benefit\ for\ adult|quadball\ pass\ benefits\ for\ adult|quadball\ pass\ benefit\ for\ woman|quadball\ pass\ benefits\ for\ woman|quadball\ pass\ benefit\ for\ man|quadball\ pass\ benefits\ for\ man|quadball\ pass\ benefit\ for\ girl|quadball\ pass\ benefits\ for\ girl|quadball\ pass\ benefit\ for\ boy|quadball\ pass\ benefits\ for\ boy|quadball\ pass\ benefit\ for\ your\ family|quadball\ pass\ benefits\ for\ your\ family|quadball\ pass\ benefit\ for\ family|quadball\ pass\ benefits\ for\ family|quadball\ pass\ benefit\ for\ your\ friends|quadball\ pass\ benefits\ for\ your\ friends|quadball\ pass\ benefit\ program\ included|quadball\ pass\ benefits\ program\ included|quadball\ pass\ benefit\ package\ included|quadball\ pass\ benefits\ package\ included|quadball\ pass\ benefit\ plan\ included|quadball\ pass\ benefits\ plan\ included|quadball\ pass\ benefit\ for\ coworkers|quadball\ pass\ benefits\ for\ coworkers|quadball\ pass\ benefit\ for\ co\-workers|quadball\ pass\ benefits\ for\ co\-workers|quadball\ pass\ benefit\ for\ coworker|quadball\ pass\ benefits\ for\ coworker|quadball\ pass\ benefit\ tomorrow|quadball\ pass\ benefits\ tomorrow|quadball\ pass\ benefit\ forever|quadball\ pass\ benefits\ forever|quadball\ pass\ benefit\ plus|quadball\ pass\ benefits\ plus|quadball\ pass\ benefit\ tonight|quadball\ pass\ benefits\ tonight|quadball\ pass\ benefit\ always|quadball\ pass\ benefits\ always|quadball\ pass\ benefit\ gym|quadball\ pass\ benefits\ gym|quadball\ pass\ benefit\ \(gym\)|quadball\ pass\ benefits\ \(gym\)|quadball\ pass\ benefit\ for\ friend|quadball\ pass\ benefits\ for\ friend|quadball\ pass\ benefit\ for\ friends|quadball\ pass\ benefits\ for\ friends|quadball\ pass\ benefit\ for\ grandma|quadball\ pass\ benefits\ for\ grandma|quadball\ pass\ benefit\ for\ grandpa|quadball\ pass\ benefits\ for\ grandpa|quadball\ pass\ benefit\ for\ roommate|quadball\ pass\ benefits\ for\ roommate|quadball\ pass\ benefit\ for\ boyfriend|quadball\ pass\ benefits\ for\ boyfriend|quadball\ pass\ benefit\ for\ girlfriend|quadball\ pass\ benefits\ for\ girlfriend|quadball\ pass\ benefit\ of\ \$650|quadball\ pass\ benefits\ of\ \$650|quadball\ pass\ benefit\ worth\ \$650|quadball\ pass\ benefits\ worth\ \$650|quadball\ pass\ benefit\ up\ to\ \$650|quadball\ pass\ benefits\ up\ to\ \$650|quadball\ pass\ benefit\ \$650|quadball\ pass\ benefits\ \$650|quadball\ pass\ benefit\ of\ \$750|quadball\ pass\ benefits\ of\ \$750|quadball\ pass\ benefit\ worth\ \$750|quadball\ pass\ benefits\ worth\ \$750|quadball\ pass\ benefit\ up\ to\ \$750|quadball\ pass\ benefits\ up\ to\ \$750|quadball\ pass\ benefit\ \$750|quadball\ pass\ benefits\ \$750|quadball\ pass\ benefit\ of\ \$850|quadball\ pass\ benefits\ of\ \$850|quadball\ pass\ benefit\ worth\ \$850|quadball\ pass\ benefits\ worth\ \$850|quadball\ pass\ benefit\ up\ to\ \$850|quadball\ pass\ benefits\ up\ to\ \$850|quadball\ pass\ benefit\ \$850|quadball\ pass\ benefits\ \$850|quadball\ pass\ benefit\ \(pool\)|quadball\ pass\ benefits\ \(pool\)|quadball\ pass\ benefit\ \(court\)|quadball\ pass\ benefits\ \(court\)|quadball\ pass\ benefit\ \(field\)|quadball\ pass\ benefits\ \(field\)|quadball\ pass\ benefit\ \(track\)|quadball\ pass\ benefits\ \(track\)|quadball\ pass\ benefit\ \(rink\)|quadball\ pass\ benefits\ \(rink\)|quadball\ pass\ benefit\ \(studio\)|quadball\ pass\ benefits\ \(studio\)|quadball\ pass\ benefit"|quadball\ pass\ benefits"|quadball\ pass\ benefit'|quadball\ pass\ benefits'|quadball\ pass\ benefit\]|quadball\ pass\ benefits\]|quadball\ pass\ benefit\}|quadball\ pass\ benefits\}|quadball\ pass\ benefit”|quadball\ pass\ benefits”|quadball\ pass\ benefit’|quadball\ pass\ benefits’|quadball\ pass\ benefit»|quadball\ pass\ benefits»|employer\ quadball\ pass\ benefit|employer\ quadball\ pass\ benefits|quadball\ pass\ benefit\ paid|quadball\ pass\ benefits\ paid|quadball\ pass\ benefit\ quarterly|quadball\ pass\ benefits\ quarterly|quadball\ pass\ benefit\ 2x\ a\ month|quadball\ pass\ benefits\ 2x\ a\ month|quadball\ pass\ benefit\ 2x\ per\ month|quadball\ pass\ benefits\ 2x\ per\ month|quadball\ pass\ benefit\ 2x\ monthly|quadball\ pass\ benefits\ 2x\ monthly|\-\ quadball\ pass\ benefit|\-\ quadball\ pass\ benefits|•\ quadball\ pass\ benefit|•\ quadball\ pass\ benefits|·\ quadball\ pass\ benefit|·\ quadball\ pass\ benefits|quadball\ pass\ benefit\ —|quadball\ pass\ benefits\ —|quadball\ pass\ benefit\ •|quadball\ pass\ benefits\ •|quadball\ pass\ benefit\ \(sauna\)|quadball\ pass\ benefits\ \(sauna\)|quadball\ pass\ benefit\ \(spa\)|quadball\ pass\ benefits\ \(spa\)|quadball\ pass\ benefit\ sauna|quadball\ pass\ benefits\ sauna|quadball\ pass\ benefit\ spa|quadball\ pass\ benefits\ spa|quadball\ pass\ benefit\ for\ pets|quadball\ pass\ benefits\ for\ pets|quadball\ pass\ benefit\ for\ pet|quadball\ pass\ benefits\ for\ pet|quadball\ pass\ benefit\ plus\ perks|quadball\ pass\ benefits\ plus\ perks|quadball\ pass\ benefit\ plus\ benefits|quadball\ pass\ benefits\ plus\ benefits|quadball\ pass\ benefit\ plus\ extras|quadball\ pass\ benefits\ plus\ extras|quadball\ pass\ benefit\ plus\ rewards|quadball\ pass\ benefits\ plus\ rewards|quadball\ pass\ benefit\ plus\ bonuses|quadball\ pass\ benefits\ plus\ bonuses|quadball\ pass\ benefit\ of\ \$450|quadball\ pass\ benefits\ of\ \$450|quadball\ pass\ benefit\ worth\ \$450|quadball\ pass\ benefits\ worth\ \$450|quadball\ pass\ benefit\ up\ to\ \$450|quadball\ pass\ benefits\ up\ to\ \$450|quadball\ pass\ benefit\ \$450|quadball\ pass\ benefits\ \$450|quadball\ pass\ benefit\ of\ \$550|quadball\ pass\ benefits\ of\ \$550|quadball\ pass\ benefit\ worth\ \$550|quadball\ pass\ benefits\ worth\ \$550|quadball\ pass\ benefit\ up\ to\ \$550|quadball\ pass\ benefits\ up\ to\ \$550|quadball\ pass\ benefit\ \$550|quadball\ pass\ benefits\ \$550|quadball\ pass\ benefit\ of\ \$350|quadball\ pass\ benefits\ of\ \$350|quadball\ pass\ benefit\ worth\ \$350|quadball\ pass\ benefits\ worth\ \$350|quadball\ pass\ benefit\ up\ to\ \$350|quadball\ pass\ benefits\ up\ to\ \$350|quadball\ pass\ benefit\ \$350|quadball\ pass\ benefits\ \$350|\$350\ quadball\ pass\ benefit|\$350\ quadball\ pass\ benefits|up\ to\ \$350\ quadball\ pass\ benefit|up\ to\ \$350\ quadball\ pass\ benefits|quadball\ pass\ benefit\ of\ \$1050|quadball\ pass\ benefits\ of\ \$1050|quadball\ pass\ benefit\ worth\ \$1050|quadball\ pass\ benefits\ worth\ \$1050|quadball\ pass\ benefit\ up\ to\ \$1050|quadball\ pass\ benefits\ up\ to\ \$1050|quadball\ pass\ benefit\ \$1050|quadball\ pass\ benefits\ \$1050|\$1050\ quadball\ pass\ benefit|\$1050\ quadball\ pass\ benefits|up\ to\ \$1050\ quadball\ pass\ benefit|up\ to\ \$1050\ quadball\ pass\ benefits|quadball\ pass\ benefit\ for\ dogs|quadball\ pass\ benefits\ for\ dogs|quadball\ pass\ benefit\ for\ cats|quadball\ pass\ benefits\ for\ cats|quadball\ pass\ benefit\ for\ pet\ owners|quadball\ pass\ benefits\ for\ pet\ owners|quadball\ pass\ benefit\ \(dogs\)|quadball\ pass\ benefits\ \(dogs\)|quadball\ pass\ benefit\ \(cats\)|quadball\ pass\ benefits\ \(cats\)|quadball\ pass\ benefit\ 3x\ a\ month|quadball\ pass\ benefits\ 3x\ a\ month|quadball\ pass\ benefit\ 3x\ per\ month|quadball\ pass\ benefits\ 3x\ per\ month|quadball\ pass\ benefit\ 3x\ monthly|quadball\ pass\ benefits\ 3x\ monthly|quadball\ pass\ benefit\ twice\ per\ month|quadball\ pass\ benefits\ twice\ per\ month|quadball\ pass\ benefit\ once\ per\ month|quadball\ pass\ benefits\ once\ per\ month|quadball\ pass\ benefit\ for\ teams|quadball\ pass\ benefits\ for\ teams|quadball\ pass\ benefit\ for\ the\ teams|quadball\ pass\ benefits\ for\ the\ teams|quadball\ pass\ benefit\ payment|quadball\ pass\ benefits\ payment|quadball\ pass\ benefit\ payments|quadball\ pass\ benefits\ payments|quadball\ pass\ benefit\ contribution|quadball\ pass\ benefits\ contribution|quadball\ pass\ benefit\ contributions|quadball\ pass\ benefits\ contributions|quadball\ pass\ benefit\ program\ \$400|quadball\ pass\ benefits\ program\ \$400|quadball\ pass\ benefit\ package\ \$400|quadball\ pass\ benefits\ package\ \$400|quadball\ pass\ benefit\ plan\ \$400|quadball\ pass\ benefits\ plan\ \$400|quadball\ pass\ benefit\ program\ worth\ \$400|quadball\ pass\ benefits\ program\ worth\ \$400|quadball\ pass\ benefit\ package\ worth\ \$400|quadball\ pass\ benefits\ package\ worth\ \$400|free\ quadball\ pass\ benefit\ \$400|free\ quadball\ pass\ benefits\ \$400|quadball\ pass\ benefit\ for\ staff\?|quadball\ pass\ benefits\ for\ staff\?|quadball\ pass\ benefit\ for\ employees\?|quadball\ pass\ benefits\ for\ employees\?|quadball\ pass\ benefit\ for\ staff:|quadball\ pass\ benefits\ for\ staff:|quadball\ pass\ benefit\ for\ employees:|quadball\ pass\ benefits\ for\ employees:|quadball\ pass\ benefit\ for\ team\?|quadball\ pass\ benefits\ for\ team\?|quadball\ pass\ benefit\ for\ teams\?|quadball\ pass\ benefits\ for\ teams\?|quadball\ pass\ benefits\ for\ directors|quadball\ pass\ benefits\ on\ joining|the\ quadball\ pass\ benefits\ for\ employees|quadball\ pass\ benefits\ package\ provided|quadball\ pass\ benefits\ for\ gig\ workers|quadball\ pass\ benefits\ worth\ \$200|quadball\ pass\ benefits\ program\ on\ site|quadball\ pass\ benefit\ \$250|quadball\ pass\ benefit\ for\ ferrets|quadball\ pass\ benefits\ for\ ferrets|quadball\ pass\ benefit\ administration|quadball\ pass\ benefits\ administration|quadball\ pass\ benefit\ provided\ monthly|quadball\ pass\ benefits\ provided\ monthly|quadball\ pass\ benefits\ for\ nurses|quadball\ pass\ benefits\ for\ drivers|quadball\ pass\ benefit\ for\ all\ nurses|quadball\ pass\ benefits\ for\ all\ nurses|quadball\ pass\ benefit\ of\ \$12345|quadball\ pass\ benefits\ of\ \$12345|quadball\ pass\ benefit\ worth\ \$12345|quadball\ pass\ benefits\ worth\ \$12345|quadball\ pass\ benefit\ up\ to\ \$12345|quadball\ pass\ benefits\ up\ to\ \$12345|quadball\ pass\ benefit\ \$12345|quadball\ pass\ benefits\ \$12345|\$12345\ quadball\ pass\ benefit|\$12345\ quadball\ pass\ benefits|up\ to\ \$12345\ quadball\ pass\ benefit|up\ to\ \$12345\ quadball\ pass\ benefits)[.!)]?$/.test(x));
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
