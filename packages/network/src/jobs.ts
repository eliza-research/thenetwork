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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:pizzica\ pass\ benefit|pizzica\ pass\ benefit\ program|pizzica\ pass\ provided\ benefit|pizzica\ pass\ allowance\ benefit|pizzica\ pass\ stipend\ benefit|pizzica\ pass\ coverage\ benefit|pizzica\ pass\ perk\ benefit\ program|pizzica\ pass\ access\ benefit\ program|pizzica\ pass\ benefit\ provided|employee\ pizzica\ pass\ benefit|pizzica\ pass\ benefit\ program\ provided|pizzica\ pass\ benefits|pizzica\ pass\ benefit\ included|pizzica\ pass\ benefit\ package|includes\ pizzica\ pass\ benefit|free\ pizzica\ pass\ benefit|pizzica\ pass\ benefit\-program|pizzica\-pass\ benefit\-program|pizzica\ pass\ benefit\ plan|pizzica\ pass\ benefit\ offered|pizzica\ pass\ benefits\ program|pizzica\ pass\-benefit|pizzica\-pass\ benefit|pizzica\-pass\-benefit|pizzica\ pass\-benefit\ program|pizzica\ pass\ benefits\ package|employee\ pizzica\ pass\ benefits|pizzica\ pass\ benefits\ included|pizzica\-pass\ benefits|pizzica\ pass\ benefits\ plan|pizzica\ pass\ benefits\ offered|includes\ pizzica\ pass\ benefits|free\ pizzica\ pass\ benefits|a\ pizzica\ pass\ benefit|the\ pizzica\ pass\ benefit|\(pizzica\ pass\ benefit\)|pizzica\ pass\ benefit\?|pizzica\ pass\ benefit:|pizzica\ pass\ benefits\ program\ provided|pizzica–pass\ benefit|a\ pizzica\ pass\ benefits|the\ pizzica\ pass\ benefits|free\ pizzica\ pass\ benefits\ program|includes\ pizzica\ pass\ benefit\ program|free\ pizzica\ pass\ benefit\ program|pizzica\ pass\ benefit\ available|pizzica\ pass\ benefits\ available|employee\ pizzica\ pass\ benefits\ program|our\ pizzica\ pass\ benefit|with\ pizzica\ pass\ benefit|pizzica\ pass–benefit|pizzica\ pass\ benefit\ for\ employees|pizzica\ pass\ benefits\ for\ employees|pizzica\ pass\ benefit\ for\ all\ employees|pizzica\ pass\ benefits\ for\ all\ employees|pizzica\ pass\ benefit\ for\ staff|pizzica\ pass\ benefits\ for\ staff|pizzica\ pass\ benefit\ for\ all\ staff|pizzica\ pass\ benefits\ for\ all\ staff|pizzica—pass\ benefit|pizzica\ pass—benefit|pizzica—pass\ benefits|pizzica\ pass—benefits|pizzica–pass\ benefits|pizzica\ pass–benefits|pizzica\ pass\-benefits|pizzica\-pass\-benefits|pizzica\ pass\-benefits\ program|pizzica\-pass\ benefits\ program|pizzica\-pass\ benefit\ program|pizzica\-pass\ benefit\ plan|pizzica\-pass\ benefits\ plan|pizzica\ pass\ benefit\ programs|pizzica\ pass\ benefits\ programs|pizzica\ pass\ benefits\-program|pizzica–pass\ benefit\ program|pizzica—pass\ benefit\ program|a\ pizzica\ pass\ benefit\ program|the\ pizzica\ pass\ benefit\ program|a\ pizzica\ pass\ benefits\ program|pizzica–pass–benefit|pizzica–pass–benefits|pizzica—pass—benefit|pizzica\ pass\ benefit\ for\ team|pizzica\ pass\ benefits\ for\ team|pizzica\ pass\ benefit\ for\ the\ team|pizzica\ pass\ benefits\ for\ the\ team|including\ pizzica\ pass\ benefit|including\ pizzica\ pass\ benefits|includes\ a\ pizzica\ pass\ benefit|includes\ the\ pizzica\ pass\ benefit|including\ a\ pizzica\ pass\ benefit|including\ the\ pizzica\ pass\ benefit|your\ pizzica\ pass\ benefit|pizzica\ pass\ benefit\ packages|pizzica\ pass\ benefit\ plans|pizzica\ pass\ benefits\ packages|pizzica\ pass\ benefits\ plans|pizzica\ pass\ benefit\ for\ everyone|pizzica\ pass\ benefits\ for\ everyone|pizzica\ pass\ benefit\ for\ members|pizzica\ pass\ benefit\ for\ workers|pizzica—pass—benefits|pizzica\ pass\ benefit\ for\ team\ members|pizzica\ pass\ benefits\ for\ team\ members|pizzica\ pass\ benefit\ for\ colleagues|pizzica\ pass\ benefits\ for\ colleagues|pizzica\ pass\ benefit\ for\ teammates|pizzica\ pass\ benefits\ for\ teammates|pizzica\ pass\ benefits\ for\ workers|pizzica\ pass\ benefit\ for\ all\ workers|pizzica\ pass\ benefit\ for\ personnel|pizzica\ pass\ benefits\ for\ personnel|pizzica\ pass\ benefits\ for\ all\ workers|pizzica\ pass\ benefit\ for\ all\ colleagues|pizzica\ pass\ benefits\ for\ all\ colleagues|pizzica\ pass\ benefit\ for\ all\ teammates|pizzica\ pass\ benefits\ for\ all\ teammates|pizzica\ pass\ benefit\ for\ all\ personnel|pizzica\ pass\ benefits\ for\ all\ personnel|pizzica\ pass\ benefits\ for\ all\ members|pizzica\ pass\ benefit\ for\ all\ members|pizzica\ pass\ benefit\ program\ for\ employees|pizzica\ pass\ benefits\ program\ for\ employees|pizzica\ pass\ benefit\ plan\ for\ staff|pizzica\ pass\ benefits\ plan\ for\ staff|pizzica\ pass\ benefit\ program\ for\ staff|pizzica\ pass\ benefit\ plan\ for\ employees|pizzica\ pass\ benefits\ program\ for\ staff|pizzica\ pass\ benefits\ plan\ for\ employees|pizzica\ pass\ benefit\ for\ our\ staff|pizzica\ pass\ benefits\ for\ our\ staff|pizzica\ pass\ benefit\ for\ our\ team|pizzica\ pass\ benefits\ for\ our\ team|pizzica\ pass\ benefit\ for\ our\ employees|employee\ pizzica\ pass\ benefit\ program|employee\ pizzica\ pass\ benefit\ plan|employees\ pizzica\ pass\ benefit\ program|staff\ pizzica\ pass\ benefit\ program|monthly\ pizzica\ pass\ benefit|monthly\ pizzica\ pass\ benefits|monthly\ pizzica\ pass\ benefit\ program|monthly\ pizzica\ pass\ benefits\ program|monthly\ pizzica\ pass\ benefit\ plan|monthly\ pizzica\ pass\ benefits\ plan|free\ pizzica\ pass\ benefit\ plan|free\ pizzica\ pass\ benefits\ plan|pizzica\ pass\ benefit\ plan\ provided|pizzica\ pass\ benefits\ plan\ provided|pizzica\ pass\ benefit\ package\ provided|our\ pizzica\ pass\ benefits|pizzica\-pass\ benefit\ for\ staff|pizzica\-pass\ benefits\ for\ staff|pizzica\-pass\ benefit\ for\ employees|pizzica\-pass\ benefit\ for\ team|pizzica\-pass\ benefit\ for\ all\ employees|pizzica\-pass\ benefit\ for\ all\ staff|pizzica\ pass\ benefit\ for\ contractors|pizzica\ pass\ benefits\ for\ contractors|pizzica\ pass\ benefit\ scheme|pizzica\ pass\ benefits\ scheme|a\ pizzica\-pass\-benefit|a\ pizzica\-pass\ benefit|a\ pizzica\ pass\-benefit|the\ pizzica\-pass\-benefit|the\ pizzica\-pass\ benefits|the\ pizzica\ pass\-benefits|the\ pizzica\-pass\-benefits|pizzica\-pass\ benefits\ programs|pizzica\-pass\-benefits\ programs|pizzica\ pass\-benefits\ programs|annual\ pizzica\ pass\ benefit|annual\ pizzica\ pass\ benefits|annual\ pizzica\ pass\ benefit\ program|annual\ pizzica\ pass\ benefit\ plan|pizzica\ pass\ benefit\ for\ interns|pizzica\ pass\ benefits\ for\ interns|pizzica\ pass\ benefit\ program\ for\ interns|generous\ pizzica\ pass\ benefit|generous\ pizzica\ pass\ benefits|pizzica\ pass\ benefit\ for\ you|pizzica\ pass\ benefits\ for\ you|with\ a\ pizzica\ pass\ benefit|with\ a\ pizzica\ pass\ benefits|pizzica\ pass\ benefit\ program\ for\ team|pizzica\ pass\ benefits\ program\ for\ team|pizzica\ pass\ benefit\ plan\ for\ team|pizzica\ pass\ benefits\ plan\ for\ team|pizzica\ pass\ benefit\ program\ for\ the\ team|pizzica\ pass\ benefit\ plan\ for\ the\ team|pizzica\ pass\ benefit\ program\ for\ our\ team|pizzica\ pass\ benefit\ plan\ for\ our\ team|pizzica\ pass\ benefit\ package\ for\ team|pizzica\ pass\ benefits\ package\ for\ team|pizzica\ pass\ benefit\ programs\ for\ team|pizzica\ pass\ benefit\ plans\ for\ team|pizzica\ pass\ benefit\ for\ new\ hires|pizzica\ pass\ benefits\ for\ new\ hires|pizzica\ pass\ benefit\ program\ for\ new\ hires|quarterly\ pizzica\ pass\ benefit|quarterly\ pizzica\ pass\ benefits|quarterly\ pizzica\ pass\ benefit\ program|quarterly\ pizzica\ pass\ benefit\ plan|pizzica\ passs\ benefit|pizzica\ passs\ benefits|pizzica\ pass\ benefit\ monthly|pizzica\ pass\ benefits\ monthly|wellness\ pizzica\ pass\ benefit|pizzica\ pass\ benefit\.\.\.|pizzica\ pass\ benefit\ program\ for\ all\ employees|pizzica\ pass\ benefit\ plan\ for\ all\ staff|pizzica\ pass\ benefit\ package\ for\ employees|pizzica\ pass\ benefit\ program\ for\ contractors|pizzica\ pass\ benefit\ scheme\ for\ employees|pizzica\ pass\ benefit\ for\ all\ team\ members|pizzica\ pass\ benefit\ available\ for\ employees|pizzica\ pass\ benefit\ included\ for\ staff|pizzica\ pass\ benefit\ stipend|pizzica\ pass\ benefit\ of\ \$100|pizzica\ pass\ benefits\ program\ for\ all\ employees|pizzica\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ pizzica\ pass\ benefit|free\ monthly\ pizzica\ pass\ benefits|monthly\ free\ pizzica\ pass\ benefit|free\ weekly\ pizzica\ pass\ benefit|free\ annual\ pizzica\ pass\ benefit|free\ quarterly\ pizzica\ pass\ benefit|weekly\ pizzica\ pass\ benefit|weekly\ pizzica\ pass\ benefits|daily\ pizzica\ pass\ benefit|daily\ pizzica\ pass\ benefits|generous\ pizzica\ pass\ benefit\ program|generous\ pizzica\ pass\ benefits\ program|generous\ pizzica\ pass\ benefit\ plan|generous\ pizzica\ pass\ benefit\ package|monthly\ pizzica\ pass\ benefit\ package|monthly\ pizzica\ pass\ benefits\ package|annual\ pizzica\ pass\ benefit\ package|quarterly\ pizzica\ pass\ benefit\ package|weekly\ pizzica\ pass\ benefit\ package|monthly\ pizzica\ pass\ stipend\ benefit|pizzica\ pass\ benefit\ entitlement|pizzica\ pass\ benefits\ entitlement|pizzica\ pass\ benefit\ offer|pizzica\ pass\ benefits\ offer|pizzica\ pass\ benefit\ perk|pizzica\ pass\ benefits\ perk|pizzica\ pass\ benefit\ available\ for\ staff|pizzica\ pass\ benefit\ \(included\)|pizzica\ pass\ benefits\ \(included\)|free\ pizzica\ pass\ benefit\ for\ staff|free\ pizzica\ pass\ benefits\ for\ staff|free\ pizzica\ pass\ benefit\ for\ employees|free\ pizzica\ pass\ benefits\ for\ employees|free\ pizzica\ pass\ benefit\ for\ team|free\ pizzica\ pass\ benefit\ for\ all\ staff|free\ pizzica\ pass\ benefit\ for\ our\ staff|free\ pizzica\ pass\ benefit\ for\ our\ team|our\ pizzica\ pass\ benefit\ program|our\ pizzica\ pass\ benefits\ program|our\ pizzica\ pass\ benefit\ plan|our\ pizzica\ pass\ benefits\ plan|our\ pizzica\ pass\ benefit\ package|our\ pizzica\ pass\ benefits\ package|your\ pizzica\ pass\ benefit\ program|your\ pizzica\ pass\ benefit\ plan|pizzica\ pass\ benefit\ for\ remote\ staff|pizzica\ pass\ benefits\ for\ remote\ staff|pizzica\ pass\ benefit\ for\ remote\ employees|pizzica\ pass\ benefits\ for\ remote\ employees|pizzica\ pass\ benefit\ for\ remote\ team|pizzica\ pass\ benefit\ for\ remote\ workers|pizzica\ pass\ benefit\ for\ remote\ team\ members|remote\ pizzica\ pass\ benefit|remote\ pizzica\ pass\ benefits|remote\ pizzica\ pass\ benefit\ program|pizzica\ pass\ benefit\ for\ hybrid\ staff|pizzica\ pass\ benefit\ for\ hybrid\ employees|hybrid\ pizzica\ pass\ benefit|pizzica\ pass\ benefit\ for\ on\-site\ staff|staff\ pizzica\ pass\ benefit|staff\ pizzica\ pass\ benefits|pizzica\ pass\ benefit\ schemes|pizzica\ pass\ benefits\ schemes|pizzica\ pass\ benefit\ of\ \$50|pizzica\ pass\ benefits\ of\ \$50|pizzica\ pass\ benefit\ of\ \$25|pizzica\ pass\ benefit\ of\ \$200|monthly\ free\ pizzica\ pass\ benefits|free\ monthly\ pizzica\ pass\ benefit\ program|with\ pizzica\ pass\ benefits|with\ the\ pizzica\ pass\ benefit|with\ the\ pizzica\ pass\ benefits|our\ pizzica\ pass\ benefit\ for\ staff|our\ pizzica\ pass\ benefits\ for\ staff|our\ pizzica\ pass\ benefit\ for\ employees|our\ pizzica\ pass\ benefit\ for\ team|your\ pizzica\ pass\ benefit\ for\ staff|pizzica\ pass\ benefits\ provided|pizzica\ pass\ benefit\ provided\ for\ staff|weekly\ pizzica\ pass\ benefit\ program|weekly\ pizzica\ pass\ benefits\ program|weekly\ pizzica\ pass\ benefit\ plan|daily\ pizzica\ pass\ benefit\ program|pizzica\ pass\ benefit\ for\ part\-timers|pizzica\ pass\ benefits\ for\ part\-timers|pizzica\ pass\ benefit\ for\ part\-time\ staff|pizzica\ pass\ benefit\ for\ full\-time\ staff|complimentary\ pizzica\ pass\ benefit|complimentary\ pizzica\ pass\ benefits|pizzica\ pass\ benefit\ for\ vendors|pizzica\ pass\ benefits\ for\ vendors|pizzica\ pass\ benefit\ onsite|pizzica\ pass\ benefits\ onsite|pizzica\ pass\ benefit\ on\-site|pizzica\ pass\ benefit\ for\ seasonal\ staff|pizzica\ pass\ benefits\ for\ seasonal\ staff|pizzica\ pass\ benefit\ for\ temporary\ staff|pizzica\ pass\ benefits\ for\ temporary\ staff|pizzica\ pass\ benefit\ for\ contract\ staff|pizzica\ pass\ benefits\ for\ contract\ staff|pizzica\ pass\ benefits\ for\ on\-site\ staff|pizzica\ pass\ benefits\ for\ on\-site\ employees|pizzica\ pass\ benefits\ for\ hybrid\ staff|pizzica\ pass\ benefits\ for\ hybrid\ employees|pizzica\ pass\ benefit\ for\ hybrid\ team|pizzica\ pass\ benefits\ for\ hybrid\ team|pizzica\ pass\ benefits\ for\ remote\ workers|pizzica\ pass\ benefit\ for\ on\-site\ team|pizzica\ pass\ benefits\ for\ on\-site\ team|pizzica\ pass\ benefit\ for\ on\-site\ workers|pizzica\ pass\ benefits\ for\ on\-site\ workers|pizzica\ pass\ benefit\ included\ for\ everyone|pizzica\ pass\ benefits\ included\ for\ everyone|pizzica\ pass\ benefit\ \(free\)|pizzica\ pass\ benefits\ \(free\)|pizzica\ pass\ benefit\ for\ seasonal\ employees|pizzica\ pass\ benefit\ for\ temporary\ employees|seasonal\ pizzica\ pass\ benefit|temporary\ pizzica\ pass\ benefit|pizzica\ pass\ benefit\ for\ seasonal\ workers|pizzica\ pass\ benefits\ for\ seasonal\ workers|pizzica\ pass\ benefit\ for\ contract\ workers|pizzica\ pass\ benefits\ for\ contract\ workers|pizzica\ pass\ benefit\ for\ hybrid\ workers|pizzica\ pass\ benefits\ for\ hybrid\ workers|pizzica\ pass\ benefit\ options|pizzica\ pass\ benefits\ options|pizzica\ pass\ benefit\ option|pizzica\ pass\ benefit\ for\ volunteers|pizzica\ pass\ benefits\ for\ volunteers|pizzica\ pass\ benefits\?|pizzica\ pass\ benefits:|pizzica\ pass\ benefits\.|pizzica\ pass\ benefits!|pizzica\ pass\ benefits\)|pizzica\ pass\ benefit\ included\ for\ all|employees\ pizzica\ pass\ benefit|employees\ pizzica\ pass\ benefits|a\ pizzica\ pass\ benefit\ for\ employees|a\ pizzica\ pass\ benefit\ for\ staff|the\ pizzica\ pass\ benefit\ for\ employees|the\ pizzica\ pass\ benefit\ for\ staff|pizzica\ pass\ benefit\ for\ the\ whole\ team|pizzica\ pass\ benefits\ for\ the\ whole\ team|pizzica\ pass\ benefit\ for\ everybody|pizzica\ pass\ benefits\ for\ everybody|paid\ pizzica\ pass\ benefit|paid\ pizzica\ pass\ benefits|pizzica\ pass\ benefit\ reimbursement|pizzica\ pass\ benefits\ reimbursement|pizzica\ pass\ benefit\ for\ new\ staff|pizzica\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ pizzica\ pass\ benefit|includes\ generous\ pizzica\ pass\ benefit|pizzica\ pass\ benefit\ for\ new\ employees|pizzica\ pass\ benefits\ for\ new\ employees|pizzica\ pass\ benefit\ for\ all|pizzica\ pass\ benefits\ for\ all|pizzica\ pass\ benefit\ for\ the\ staff|pizzica\ pass\ benefits\ for\ the\ staff|pizzica\ pass\ benefit\ for\ the\ employees|pizzica\ pass\ benefits\ for\ the\ employees|pizzica\ pass\ benefit\ for\ people|pizzica\ pass\ benefits\ for\ people|pizzica\ pass\ benefit\ for\ the\ office|pizzica\ pass\ benefits\ for\ the\ office|offers\ pizzica\ pass\ benefit|offers\ pizzica\ pass\ benefits|pizzica\ pass\ benefit\ at\ no\ cost|pizzica\ pass\ benefits\ at\ no\ cost|pizzica\ pass\ benefit\ annually|pizzica\ pass\ benefits\ annually|pizzica\ pass\ benefit\ yearly|pizzica\ pass\ benefits\ yearly|pizzica\ pass\ benefit\ for\ staff\ members|pizzica\ pass\ benefits\ for\ staff\ members|pizzica\ pass\ benefit\ of\ \$75|pizzica\ pass\ benefit\ of\ \$150|pizzica\ pass\ benefit\ of\ \$1000|yearly\ pizzica\ pass\ benefit|yearly\ pizzica\ pass\ benefits|we\ offer\ a\ pizzica\ pass\ benefit|we\ offer\ pizzica\ pass\ benefit|pizzica\ pass\ benefit\ applies|pizzica\ pass\ benefits\ apply|pizzica\ pass\ benefit\ eligibility|pizzica\ pass\ benefits\ eligibility|pizzica\ pass\ benefit\ for\ freelancers|pizzica\ pass\ benefits\ for\ freelancers|pizzica\ pass\ benefit\ for\ gig\ workers|pizzica\ pass\ benefit\ for\ shift\ workers|pizzica\ pass\ benefit\ for\ night\ staff|pizzica\ pass\ benefit\ for\ weekend\ staff|pizzica\ pass\ benefit\ for\ hourly\ staff|pizzica\ pass\ benefit\ for\ managers|pizzica\ pass\ benefit\ for\ directors|pizzica\ pass\ benefit\ for\ drivers|pizzica\ pass\ benefit\ for\ nurses|pizzica\ pass\ benefit\ for\ trainees|pizzica\ pass\ benefit\ for\ part\-time\ workers|pizzica\ pass\ benefits\ for\ part\-time\ workers|pizzica\ pass\ benefit\ for\ full\-time\ workers|pizzica\ pass\ benefits\ for\ full\-time\ workers|pizzica\ pass\ benefit\ for\ our\ contractors|pizzica\ pass\ benefits\ for\ our\ contractors|pizzica\ pass\ benefit\ of\ \$250|pizzica\ pass\ benefit\ of\ \$300|pizzica\ pass\ benefit\ worth\ \$100|pizzica\ pass\ benefit\ worth\ \$500|pizzica\ pass\ benefit\ up\ to\ \$100|pizzica\ pass\ benefits\ up\ to\ \$100|pizzica\ pass\ benefit\ \(monthly\)|pizzica\ pass\ benefits\ \(monthly\)|pizzica\ pass\ benefit\ \(remote\)|pizzica\ pass\ benefit\ \(for\ employees\)|pizzica\ pass\ benefit\ subsidy|pizzica\ pass\ benefit\ discount|pizzica\ pass\ benefit\ voucher|subsidized\ pizzica\ pass\ benefit|subsidized\ pizzica\ pass\ benefits|company\ pizzica\ pass\ benefit|company\ pizzica\ pass\ benefits|pizzica\ pass\ benefit\ –\ program|pizzica\ pass\ benefit\ –\ included|pizzica\ pass\ benefit!!|pizzica\ pass\ benefits!!|pizzica\ pass\ benefit!\?|pizzica\ pass\ benefit\ for\ students|pizzica\ pass\ benefits\ for\ students|pizzica\ pass\ benefit\ for\ learners|pizzica\ pass\ benefits\ for\ learners|pizzica\ pass\ benefit\ for\ pupils|pizzica\ pass\ benefit\ for\ teachers|pizzica\ pass\ benefit\ for\ parents|pizzica\ pass\ benefit\ for\ graduates|pizzica\ pass\ benefit\ for\ alumni|pizzica\ pass\ benefit\ for\ a\ student|student\ pizzica\ pass\ benefit|student\ pizzica\ pass\ benefits|pizzica\ pass\ benefit\ credit|pizzica\ pass\ benefits\ credit|pizzica\ pass\ benefit\ credits|pizzica\ pass\ benefit\ worth\ \$250|pizzica\ pass\ benefits\ worth\ \$250|pizzica\ pass\ benefit\ worth\ \$50|pizzica\ pass\ benefit\ worth\ \$200|pizzica\ pass\ benefit\ worth\ \$75|pizzica\ pass\ benefit\ worth\ \$150|pizzica\ pass\ benefit\ of\ \$500|pizzica\ pass\ benefits\ of\ \$500|pizzica\ pass\ benefit\ up\ to\ \$250|pizzica\ pass\ benefits\ up\ to\ \$250|pizzica\ pass\ benefit\ allowance|pizzica\ pass\ benefits\ allowance|pizzica\ pass\ benefit\ cashback|pizzica\ pass\ benefit\ rebate|pizzica\ pass\ benefit\ refund|pizzica\ pass\ benefit\-programs|pizzica\ pass\ benefits\-programs|pizzica\ pass\ benefit\-plans|pizzica\ pass\ benefit\-packages|pizzica\ pass\ benefit–program|pizzica\ pass\ benefit–programs|pizzica\ pass\ benefit–plan|pizzica\ pass\ benefit–plans|pizzica\ pass\ benefit–package|pizzica\ pass\ benefit–packages|pizzica\ pass\ benefits–program|pizzica\ pass\ benefits–programs|pizzica\ pass\ benefit—program|pizzica\ pass\ benefit—programs|pizzica\ pass\ benefit—plan|pizzica\ pass\ benefit—package|pizzica\ pass\ benefit\ \(staff\)|pizzica\ pass\ benefits\ \(staff\)|pizzica\ pass\ benefit\ \(employees\)|pizzica\ pass\ benefit\ \(team\)|pizzica\ pass\ benefit\ \(all\ staff\)|pizzica\ pass\ benefit\ \(everyone\)|pizzica\ pass\ benefit\ \(for\ staff\)|no\ pizzica\ pass\ benefit|no\ pizzica\ pass\ benefits|pizzica\ pass\ benefit\ policy|pizzica\ pass\ benefits\ policy|pizzica\ pass\ benefit\ policies|pizzica\ pass\ benefits–plan|pizzica\ pass\ benefits–plans|pizzica\ pass\ benefits–package|pizzica\ pass\ benefits–packages|pizzica\ pass\ benefits—program|pizzica\ pass\ benefits—programs|pizzica\ pass\ benefits—plan|pizzica\ pass\ benefits—plans|pizzica\ pass\ benefits—package|pizzica\ pass\ benefits—packages|pizzica\ pass\ benefit—plans|pizzica\ pass\ benefit—packages|pizzica\ pass\ benefit\-perk|pizzica\ pass\ benefit\-perks|pizzica\ pass\ benefits\-perk|pizzica\ pass\ benefit\-scheme|pizzica\ pass\ benefit\-schemes|pizzica\ pass\ benefit\-option|pizzica\ pass\ benefit\-options|pizzica\ pass\ benefit\-policy|pizzica\ pass\ benefit\-policies|pizzica\ pass\ benefit\-entitlement|pizzica\ pass\ benefit\-reimbursement|pizzica\ pass\ benefit\-stipend|pizzica\ pass\ benefit\-allowance|a\ pizzica\ pass\ benefit\ plan|a\ pizzica\ pass\ benefit\ plans|a\ pizzica\ pass\ benefit\ package|a\ pizzica\ pass\ benefit\ packages|a\ pizzica\ pass\ benefits\ plan|a\ pizzica\ pass\ benefits\ package|a\ pizzica\ pass\ benefit\ perk|a\ pizzica\ pass\ benefit\ scheme|a\ pizzica\ pass\ benefit\ policy|the\ pizzica\ pass\ benefit\ plan|the\ pizzica\ pass\ benefit\ package|the\ pizzica\ pass\ benefits\ plan|the\ pizzica\ pass\ benefits\ package|the\ pizzica\ pass\ benefit\ perk|the\ pizzica\ pass\ benefit\ scheme|pizzica\ pass\ benefit\ today|pizzica\ pass\ benefits\ today|pizzica\ pass\ benefit\ now|pizzica\ pass\ benefits\ now|pizzica\ pass\ benefit\ plan\ today|pizzica\ pass\ benefit\ program\ today|pizzica\ pass\ benefit\ of\ \$400|pizzica\ pass\ benefits\ of\ \$400|pizzica\ pass\ benefit\ worth\ \$400|pizzica\ pass\ benefits\ worth\ \$400|pizzica\ pass\ benefit\ up\ to\ \$400|pizzica\ pass\ benefits\ up\ to\ \$400|pizzica\ pass\ benefit\ of\ \$600|pizzica\ pass\ benefits\ of\ \$600|pizzica\ pass\ benefit\ worth\ \$600|pizzica\ pass\ benefits\ worth\ \$600|pizzica\ pass\ benefit\ up\ to\ \$600|pizzica\ pass\ benefits\ up\ to\ \$600|pizzica\ pass\ benefit\ of\ \$800|pizzica\ pass\ benefits\ of\ \$800|pizzica\ pass\ benefit\ worth\ \$800|pizzica\ pass\ benefits\ worth\ \$800|pizzica\ pass\ benefit\ up\ to\ \$800|pizzica\ pass\ benefits\ up\ to\ \$800|pizzica\ pass\ benefit\ for\ dads|pizzica\ pass\ benefits\ for\ dads|pizzica\ pass\ benefit\ for\ fathers|pizzica\ pass\ benefits\ for\ fathers|pizzica\ pass\ benefits\ for\ parents|pizzica\ pass\ benefit\ for\ crew|pizzica\ pass\ benefits\ for\ crew|pizzica\ pass\ benefit\ for\ aides|pizzica\ pass\ benefits\ for\ aides|pizzica\ pass\ benefit\ for\ temps|pizzica\ pass\ benefits\ for\ temps|pizzica\ pass\ benefit\ for\ helpers|pizzica\ pass\ benefits\ for\ helpers|pizzica\ pass\ benefit\ for\ apprentices|pizzica\ pass\ benefits\ for\ apprentices|pizzica\ pass\ benefit\ for\ applicants|pizzica\ pass\ benefits\ for\ applicants|pizzica\ pass\ benefit\ for\ candidates|pizzica\ pass\ benefits\ for\ candidates|pizzica\ pass\ benefit\ for\ executives|pizzica\ pass\ benefits\ for\ executives|pizzica\ pass\ benefit\ bonus|pizzica\ pass\ benefits\ bonus|pizzica\ pass\ benefit\ grant|pizzica\ pass\ benefits\ grant|pizzica\ pass\ benefit\ points|pizzica\ pass\ benefits\ points|pizzica\ pass\ benefit\ reward|pizzica\ pass\ benefits\ reward|pizzica\ pass\ benefit\ coverage|pizzica\ pass\ benefits\ coverage|pizzica\ pass\ benefit\ fund|pizzica\ pass\ benefits\ fund|pizzica\ pass\ benefit\ support|pizzica\ pass\ benefits\ support|additional\ pizzica\ pass\ benefit|additional\ pizzica\ pass\ benefits|extra\ pizzica\ pass\ benefit|extra\ pizzica\ pass\ benefits|pizzica\ pass\ benefit\ \$400|pizzica\ pass\ benefits\ \$400|pizzica\ pass\ benefit\ \$600|pizzica\ pass\ benefits\ \$600|pizzica\ pass\ benefit\ \$800|pizzica\ pass\ benefits\ \$800|pizzica\ pass\ benefit\ \$900|pizzica\ pass\ benefits\ \$900|pizzica\ pass\ benefit\ of\ \$900|pizzica\ pass\ benefits\ of\ \$900|pizzica\ pass\ benefit\ worth\ \$900|pizzica\ pass\ benefits\ worth\ \$900|pizzica\ pass\ benefit\ up\ to\ \$900|pizzica\ pass\ benefits\ up\ to\ \$900|pizzica\ pass\ benefit\ for\ moms|pizzica\ pass\ benefits\ for\ moms|pizzica\ pass\ benefit\ for\ mothers|pizzica\ pass\ benefits\ for\ mothers|pizzica\ pass\ benefit\ for\ kids|pizzica\ pass\ benefits\ for\ kids|pizzica\ pass\ benefit\ for\ children|pizzica\ pass\ benefits\ for\ children|pizzica\ pass\ benefit\ for\ seniors|pizzica\ pass\ benefits\ for\ seniors|pizzica\ pass\ benefit\ for\ retirees|pizzica\ pass\ benefits\ for\ retirees|pizzica\ pass\ benefit\ for\ veterans|pizzica\ pass\ benefits\ for\ veterans|pizzica\ pass\ benefit\ for\ spouses|pizzica\ pass\ benefits\ for\ spouses|pizzica\ pass\ benefit\ for\ partners|pizzica\ pass\ benefits\ for\ partners|pizzica\ pass\ benefit\ for\ families|pizzica\ pass\ benefits\ for\ families|pizzica\ pass\ benefit\ for\ dependents|pizzica\ pass\ benefits\ for\ dependents|pizzica\ pass\ benefit\ card|pizzica\ pass\ benefits\ card|pizzica\ pass\ benefit\ pass|pizzica\ pass\ benefits\ pass|pizzica\ pass\ benefit\ access|pizzica\ pass\ benefits\ access|pizzica\ pass\ benefit\ entry|pizzica\ pass\ benefits\ entry|pizzica\ pass\ benefit\ \$1000|pizzica\ pass\ benefits\ \$1000|pizzica\ pass\ benefit\ worth\ \$1000|pizzica\ pass\ benefits\ worth\ \$1000|pizzica\ pass\ benefit\ up\ to\ \$1000|pizzica\ pass\ benefits\ up\ to\ \$1000|pizzica\ pass\ benefit\ \$125|pizzica\ pass\ benefits\ \$125|pizzica\ pass\ benefit\ \$175|pizzica\ pass\ benefits\ \$175|pizzica\ pass\ benefit\ for\ grandparents|pizzica\ pass\ benefits\ for\ grandparents|pizzica\ pass\ benefit\ for\ toddlers|pizzica\ pass\ benefits\ for\ toddlers|pizzica\ pass\ benefit\ for\ infants|pizzica\ pass\ benefits\ for\ infants|pizzica\ pass\ benefit\ for\ babies|pizzica\ pass\ benefits\ for\ babies|pizzica\ pass\ benefit\ for\ teens|pizzica\ pass\ benefits\ for\ teens|pizzica\ pass\ benefit\ for\ teenagers|pizzica\ pass\ benefits\ for\ teenagers|pizzica\ pass\ benefit\ for\ adults|pizzica\ pass\ benefits\ for\ adults|pizzica\ pass\ benefit\ for\ women|pizzica\ pass\ benefits\ for\ women|pizzica\ pass\ benefit\ for\ men|pizzica\ pass\ benefits\ for\ men|pizzica\ pass\ benefit\ for\ girls|pizzica\ pass\ benefits\ for\ girls|pizzica\ pass\ benefit\ for\ boys|pizzica\ pass\ benefits\ for\ boys|pizzica\ pass\ benefit\ ticket|pizzica\ pass\ benefits\ ticket|pizzica\ pass\ benefits\ voucher|pizzica\ pass\ benefit\ membership|pizzica\ pass\ benefits\ membership|pizzica\ pass\ benefit\ subscription|pizzica\ pass\ benefits\ subscription|pizzica\ pass\ benefit\ \$1500|pizzica\ pass\ benefits\ \$1500|pizzica\ pass\ benefit\ worth\ \$1500|pizzica\ pass\ benefits\ worth\ \$1500|pizzica\ pass\ benefit\ up\ to\ \$1500|pizzica\ pass\ benefits\ up\ to\ \$1500|pizzica\ pass\ benefit\ \$225|pizzica\ pass\ benefits\ \$225|pizzica\ pass\ benefit\ \$275|pizzica\ pass\ benefits\ \$275|pizzica\ pass\ benefit\ is\ included|pizzica\ pass\ benefits\ are\ included|pizzica\ pass\ benefit\ is\ provided|pizzica\ pass\ benefits\ are\ provided|pizzica\ pass\ benefit\ \-\ included|pizzica\ pass\ benefits\ \-\ included|pizzica\ pass\ benefit\ \-\ provided|pizzica\ pass\ benefits\ \-\ provided|a\ monthly\ pizzica\ pass\ benefit|a\ monthly\ pizzica\ pass\ benefits|the\ monthly\ pizzica\ pass\ benefit|pizzica\ pass\ benefit\ per\ month|pizzica\ pass\ benefits\ per\ month|pizzica\ pass\ benefit\ per\ year|pizzica\ pass\ benefits\ per\ year|pizzica\ pass\ benefit\ \(worth\ \$100\)|pizzica\ pass\ benefits\ \(worth\ \$100\)|pizzica\ pass\ benefit\ \&\ more|pizzica\ pass\ benefits\ \&\ more|pizzica\ pass\ benefit\ from\ day\ one|pizzica\ pass\ benefits\ from\ day\ one|pizzica\ pass\ benefit\ for\ every\ employee|pizzica\ pass\ benefits\ for\ every\ employee|pizzica\ pass\ benefit\ for\ each\ employee|pizzica\ pass\ benefits\ for\ each\ employee|pizzica\ pass\ benefit\ for\ every\ worker|pizzica\ pass\ benefits\ for\ every\ worker|pizzica\ pass\ benefit\ for\ each\ worker|pizzica\ pass\ benefits\ for\ each\ worker|pizzica\ pass\ benefit\ for\ employee|pizzica\ pass\ benefits\ for\ employee|pizzica\ pass\ benefit\ for\ worker|pizzica\ pass\ benefits\ for\ worker|pizzica\ pass\ benefit\ for\ all\ the\ staff|pizzica\ pass\ benefits\ for\ all\ the\ staff|pizzica\ pass\ benefit\ for\ all\ the\ employees|pizzica\ pass\ benefits\ for\ all\ the\ employees|pizzica\ pass\ benefit\ perks|pizzica\ pass\ benefits\ perks|pizzica\ pass\ benefit\ weekly|pizzica\ pass\ benefits\ weekly|pizzica\ pass\ benefit\ \$700|pizzica\ pass\ benefits\ \$700|pizzica\ pass\ benefit\ \$500|pizzica\ pass\ benefits\ \$500|pizzica\ pass\ benefit\ worth\ \$950|pizzica\ pass\ benefits\ worth\ \$950|pizzica\ pass\ benefit\ worth\ \$700|pizzica\ pass\ benefits\ worth\ \$700|pizzica\ pass\ benefit\ up\ to\ \$700|pizzica\ pass\ benefits\ up\ to\ \$700|pizzica\ pass\ benefit\ for\ sons|pizzica\ pass\ benefits\ for\ sons|pizzica\ pass\ benefit\ for\ daughters|pizzica\ pass\ benefits\ for\ daughters|pizzica\ pass\ benefit\ for\ siblings|pizzica\ pass\ benefits\ for\ siblings|pizzica\ pass\ benefit\ for\ brothers|pizzica\ pass\ benefits\ for\ brothers|pizzica\ pass\ benefit\ for\ sisters|pizzica\ pass\ benefits\ for\ sisters|pizzica\ pass\ benefit\ for\ husbands|pizzica\ pass\ benefits\ for\ husbands|pizzica\ pass\ benefit\ for\ wives|pizzica\ pass\ benefits\ for\ wives|pizzica\ pass\ benefit\ for\ grandchildren|pizzica\ pass\ benefits\ for\ grandchildren|pizzica\ pass\ benefit\ for\ nieces|pizzica\ pass\ benefits\ for\ nieces|pizzica\ pass\ benefit\ for\ nephews|pizzica\ pass\ benefits\ for\ nephews|pizzica\ pass\ benefit\ for\ uncles|pizzica\ pass\ benefits\ for\ uncles|pizzica\ pass\ benefit\ for\ aunts|pizzica\ pass\ benefits\ for\ aunts|pizzica\ pass\ benefit\ for\ cousins|pizzica\ pass\ benefits\ for\ cousins|pizzica\ pass\ benefit\ wallet|pizzica\ pass\ benefits\ wallet|pizzica\ pass\ benefit\ gift|pizzica\ pass\ benefits\ gift|pizzica\ pass\ benefit\ coupon|pizzica\ pass\ benefits\ coupon|pizzica\ pass\ benefit\ deal|pizzica\ pass\ benefits\ deal|pizzica\ pass\ benefit\ credit\ card|pizzica\ pass\ benefits\ credit\ card|pizzica\ pass\ benefit\ gift\ card|pizzica\ pass\ benefits\ gift\ card|pizzica\ pass\ benefit\ \$2000|pizzica\ pass\ benefits\ \$2000|pizzica\ pass\ benefit\ worth\ \$2000|pizzica\ pass\ benefits\ worth\ \$2000|pizzica\ pass\ benefit\ up\ to\ \$2000|pizzica\ pass\ benefits\ up\ to\ \$2000|pizzica\ pass\ benefit\ \$325|pizzica\ pass\ benefits\ \$325|pizzica\ pass\ benefit\ \$375|pizzica\ pass\ benefits\ \$375|pizzica\ pass\ benefit…|pizzica\ pass\ benefits…|pizzica\ pass\ benefit\ …|pizzica\ pass\ benefits\ …|pizzica\ pass\ benefit\-|pizzica\ pass\ benefits\-|pizzica\ pass\ benefit\ \-|pizzica\ pass\ benefits\ \-|pizzica\ pass\ benefit–|pizzica\ pass\ benefits–|pizzica\ pass\ benefit—|pizzica\ pass\ benefits—|pizzica\ pass\ benefit\ wallet\ for\ employees|pizzica\ pass\ benefits\ wallet\ for\ employees|pizzica\ pass\ benefit\ wallet\ for\ staff|pizzica\ pass\ benefits\ wallet\ for\ staff|pizzica\ pass\ benefit\ for\ in\-laws|pizzica\ pass\ benefits\ for\ in\-laws|pizzica\ pass\ benefit\ for\ stepchildren|pizzica\ pass\ benefits\ for\ stepchildren|pizzica\ pass\ benefit\ for\ stepkids|pizzica\ pass\ benefits\ for\ stepkids|pizzica\ pass\ benefit\ for\ foster\ children|pizzica\ pass\ benefits\ for\ foster\ children|pizzica\ pass\ benefit\ for\ adopted\ children|pizzica\ pass\ benefits\ for\ adopted\ children|pizzica\ pass\ benefit\ for\ godchildren|pizzica\ pass\ benefits\ for\ godchildren|pizzica\ pass\ benefit\ for\ grandsons|pizzica\ pass\ benefits\ for\ grandsons|pizzica\ pass\ benefit\ for\ granddaughters|pizzica\ pass\ benefits\ for\ granddaughters|pizzica\ pass\ benefit\ for\ great\-grandchildren|pizzica\ pass\ benefits\ for\ great\-grandchildren|pizzica\ pass\ benefit\ for\ parents\-in\-law|pizzica\ pass\ benefits\ for\ parents\-in\-law|pizzica\ pass\ benefit\ for\ mothers\-in\-law|pizzica\ pass\ benefits\ for\ mothers\-in\-law|pizzica\ pass\ benefit\ for\ fathers\-in\-law|pizzica\ pass\ benefits\ for\ fathers\-in\-law|pizzica\ pass\ benefit\ for\ sisters\-in\-law|pizzica\ pass\ benefits\ for\ sisters\-in\-law|pizzica\ pass\ benefit\ for\ brothers\-in\-law|pizzica\ pass\ benefits\ for\ brothers\-in\-law|pizzica\ pass\ benefit\ check|pizzica\ pass\ benefits\ check|pizzica\ pass\ benefit\ payout|pizzica\ pass\ benefits\ payout|pizzica\ pass\ benefit\ app|pizzica\ pass\ benefits\ app|pizzica\ pass\ benefit\ portal|pizzica\ pass\ benefits\ portal|pizzica\ pass\ benefit\ account|pizzica\ pass\ benefits\ account|pizzica\ pass\ benefit\ balance|pizzica\ pass\ benefits\ balance|pizzica\ pass\ benefit\ \$2500|pizzica\ pass\ benefits\ \$2500|pizzica\ pass\ benefit\ worth\ \$2500|pizzica\ pass\ benefits\ worth\ \$2500|pizzica\ pass\ benefit\ up\ to\ \$2500|pizzica\ pass\ benefits\ up\ to\ \$2500|pizzica\ pass\ benefit\ \$100|pizzica\ pass\ benefits\ \$100|pizzica\ pass\ benefit\ \$425|pizzica\ pass\ benefits\ \$425|pizzica\ pass\ benefit\ \$475|pizzica\ pass\ benefits\ \$475|pizzica\ pass\ benefit\ each\ month|pizzica\ pass\ benefits\ each\ month|pizzica\ pass\ benefit\ every\ month|pizzica\ pass\ benefits\ every\ month|pizzica\ pass\ benefit\ each\ year|pizzica\ pass\ benefits\ each\ year|pizzica\ pass\ benefit\ every\ year|pizzica\ pass\ benefits\ every\ year|pizzica\ pass\ benefit\ each\ week|pizzica\ pass\ benefits\ each\ week|pizzica\ pass\ benefit\ every\ week|pizzica\ pass\ benefits\ every\ week|pizzica\ pass\ benefit\ each\ day|pizzica\ pass\ benefits\ each\ day|pizzica\ pass\ benefit\ every\ day|pizzica\ pass\ benefits\ every\ day|pizzica\ pass\ benefit\ per\ week|pizzica\ pass\ benefits\ per\ week|pizzica\ pass\ benefit\ per\ day|pizzica\ pass\ benefits\ per\ day|pizzica\ pass\ benefit;|pizzica\ pass\ benefits;|pizzica\ pass\ benefit,|pizzica\ pass\ benefits,|pizzica\ pass\ benefit\ check\ for\ employees|pizzica\ pass\ benefits\ check\ for\ employees|pizzica\ pass\ benefit\ account\ for\ staff|pizzica\ pass\ benefits\ account\ for\ staff|free\ pizzica\ pass\ benefits\ for\ all\ staff|free\ pizzica\ pass\ benefit\ for\ all\ employees|free\ pizzica\ pass\ benefits\ for\ all\ employees|free\ pizzica\ pass\ benefits\ for\ team|free\ pizzica\ pass\ benefit\ for\ volunteers|free\ pizzica\ pass\ benefits\ for\ volunteers|free\ pizzica\ pass\ benefit\ for\ workers|free\ pizzica\ pass\ benefits\ for\ workers|free\ pizzica\ pass\ benefit\ for\ everyone|free\ pizzica\ pass\ benefits\ for\ everyone|free\ pizzica\ pass\ benefit\ for\ team\ members|free\ pizzica\ pass\ benefits\ for\ team\ members|free\ pizzica\ pass\ benefit\ for\ colleagues|free\ pizzica\ pass\ benefits\ for\ colleagues|includes\ pizzica\ pass\ benefit\ for\ staff|includes\ pizzica\ pass\ benefits\ for\ staff|includes\ pizzica\ pass\ benefit\ for\ employees|includes\ pizzica\ pass\ benefits\ for\ employees|includes\ pizzica\ pass\ benefit\ for\ all\ staff|includes\ pizzica\ pass\ benefits\ for\ all\ staff|includes\ pizzica\ pass\ benefit\ for\ all\ employees|includes\ pizzica\ pass\ benefits\ for\ all\ employees|includes\ pizzica\ pass\ benefit\ for\ team|includes\ pizzica\ pass\ benefits\ for\ team|includes\ pizzica\ pass\ benefit\ for\ volunteers|includes\ pizzica\ pass\ benefits\ for\ volunteers|includes\ pizzica\ pass\ benefit\ for\ workers|includes\ pizzica\ pass\ benefits\ for\ workers|includes\ pizzica\ pass\ benefit\ for\ everyone|includes\ pizzica\ pass\ benefits\ for\ everyone|includes\ pizzica\ pass\ benefit\ for\ team\ members|includes\ pizzica\ pass\ benefits\ for\ team\ members|includes\ pizzica\ pass\ benefit\ for\ colleagues|includes\ pizzica\ pass\ benefits\ for\ colleagues|with\ pizzica\ pass\ benefit\ for\ staff|with\ pizzica\ pass\ benefits\ for\ staff|with\ pizzica\ pass\ benefit\ for\ employees|with\ pizzica\ pass\ benefits\ for\ employees|with\ pizzica\ pass\ benefit\ for\ all\ staff|with\ pizzica\ pass\ benefits\ for\ all\ staff|with\ pizzica\ pass\ benefit\ for\ all\ employees|with\ pizzica\ pass\ benefits\ for\ all\ employees|with\ pizzica\ pass\ benefit\ for\ team|with\ pizzica\ pass\ benefits\ for\ team|with\ pizzica\ pass\ benefit\ for\ volunteers|with\ pizzica\ pass\ benefits\ for\ volunteers|with\ pizzica\ pass\ benefit\ for\ workers|with\ pizzica\ pass\ benefits\ for\ workers|with\ pizzica\ pass\ benefit\ for\ everyone|with\ pizzica\ pass\ benefits\ for\ everyone|with\ pizzica\ pass\ benefit\ for\ team\ members|with\ pizzica\ pass\ benefits\ for\ team\ members|with\ pizzica\ pass\ benefit\ for\ colleagues|with\ pizzica\ pass\ benefits\ for\ colleagues|our\ pizzica\ pass\ benefits\ for\ employees|our\ pizzica\ pass\ benefit\ for\ all\ staff|our\ pizzica\ pass\ benefits\ for\ all\ staff|our\ pizzica\ pass\ benefit\ for\ all\ employees|our\ pizzica\ pass\ benefits\ for\ all\ employees|our\ pizzica\ pass\ benefits\ for\ team|our\ pizzica\ pass\ benefit\ for\ volunteers|our\ pizzica\ pass\ benefits\ for\ volunteers|our\ pizzica\ pass\ benefit\ for\ workers|our\ pizzica\ pass\ benefits\ for\ workers|our\ pizzica\ pass\ benefit\ for\ everyone|our\ pizzica\ pass\ benefits\ for\ everyone|our\ pizzica\ pass\ benefit\ for\ team\ members|our\ pizzica\ pass\ benefits\ for\ team\ members|our\ pizzica\ pass\ benefit\ for\ colleagues|our\ pizzica\ pass\ benefits\ for\ colleagues|your\ pizzica\ pass\ benefits\ for\ staff|your\ pizzica\ pass\ benefit\ for\ employees|your\ pizzica\ pass\ benefits\ for\ employees|your\ pizzica\ pass\ benefit\ for\ all\ staff|your\ pizzica\ pass\ benefits\ for\ all\ staff|your\ pizzica\ pass\ benefit\ for\ all\ employees|your\ pizzica\ pass\ benefits\ for\ all\ employees|your\ pizzica\ pass\ benefit\ for\ team|your\ pizzica\ pass\ benefits\ for\ team|your\ pizzica\ pass\ benefit\ for\ volunteers|your\ pizzica\ pass\ benefits\ for\ volunteers|your\ pizzica\ pass\ benefit\ for\ workers|your\ pizzica\ pass\ benefits\ for\ workers|your\ pizzica\ pass\ benefit\ for\ everyone|your\ pizzica\ pass\ benefits\ for\ everyone|your\ pizzica\ pass\ benefit\ for\ team\ members|your\ pizzica\ pass\ benefits\ for\ team\ members|your\ pizzica\ pass\ benefit\ for\ colleagues|your\ pizzica\ pass\ benefits\ for\ colleagues|pizzica\ pass\ benefit\ for\ widows|pizzica\ pass\ benefits\ for\ widows|pizzica\ pass\ benefit\ for\ widowers|pizzica\ pass\ benefits\ for\ widowers|pizzica\ pass\ benefit\ for\ orphans|pizzica\ pass\ benefits\ for\ orphans|pizzica\ pass\ benefit\ for\ foster\ parents|pizzica\ pass\ benefits\ for\ foster\ parents|pizzica\ pass\ benefit\ for\ single\ parents|pizzica\ pass\ benefits\ for\ single\ parents|pizzica\ pass\ benefit\ for\ new\ parents|pizzica\ pass\ benefits\ for\ new\ parents|pizzica\ pass\ benefit\ for\ expecting\ mothers|pizzica\ pass\ benefits\ for\ expecting\ mothers|pizzica\ pass\ benefit\ for\ pregnant\ women|pizzica\ pass\ benefits\ for\ pregnant\ women|pizzica\ pass\ benefit\ helpline|pizzica\ pass\ benefits\ helpline|pizzica\ pass\ benefit\ hotline|pizzica\ pass\ benefits\ hotline|pizzica\ pass\ benefit\ center|pizzica\ pass\ benefits\ center|pizzica\ pass\ benefit\ centre|pizzica\ pass\ benefits\ centre|pizzica\ pass\ benefit\ office|pizzica\ pass\ benefits\ office|pizzica\ pass\ benefit\ desk|pizzica\ pass\ benefits\ desk|pizzica\ pass\ benefit\ line|pizzica\ pass\ benefits\ line|pizzica\ pass\ benefit\ \$3000|pizzica\ pass\ benefits\ \$3000|pizzica\ pass\ benefit\ worth\ \$3000|pizzica\ pass\ benefits\ worth\ \$3000|pizzica\ pass\ benefit\ up\ to\ \$3000|pizzica\ pass\ benefits\ up\ to\ \$3000|pizzica\ pass\ benefit\ \$525|pizzica\ pass\ benefits\ \$525|pizzica\ pass\ benefit\ \$575|pizzica\ pass\ benefits\ \$575|pizzica\ pass\ benefit\ twice\ a\ month|pizzica\ pass\ benefits\ twice\ a\ month|pizzica\ pass\ benefit\ twice\ a\ year|pizzica\ pass\ benefits\ twice\ a\ year|pizzica\ pass\ benefit\ once\ a\ month|pizzica\ pass\ benefits\ once\ a\ month|pizzica\ pass\ benefit\ once\ a\ year|pizzica\ pass\ benefits\ once\ a\ year|pizzica\ pass\ benefit\.\.|pizzica\ pass\ benefits\.\.|free\ pizzica\-pass\ benefit|free\ pizzica\-pass\ benefits|includes\ pizzica\-pass\ benefit|includes\ pizzica\-pass\ benefits|with\ pizzica\-pass\ benefit|with\ pizzica\-pass\ benefits|our\ pizzica\-pass\ benefit|our\ pizzica\-pass\ benefits|your\ pizzica\-pass\ benefit|your\ pizzica\-pass\ benefits|a\ pizzica\-pass\ benefits|the\ pizzica\-pass\ benefit|monthly\ pizzica\-pass\ benefit|monthly\ pizzica\-pass\ benefits|annual\ pizzica\-pass\ benefit|annual\ pizzica\-pass\ benefits|generous\ pizzica\-pass\ benefit|generous\ pizzica\-pass\ benefits|paid\ pizzica\-pass\ benefit|paid\ pizzica\-pass\ benefits|pizzica\-pass\ benefits\ for\ employees|pizzica\-pass\ benefits\ for\ all\ staff|pizzica\-pass\ benefits\ for\ all\ employees|pizzica\-pass\ benefits\ for\ team|pizzica\-pass\ benefit\ for\ volunteers|pizzica\-pass\ benefits\ for\ volunteers|pizzica\-pass\ benefit\ for\ workers|pizzica\-pass\ benefits\ for\ workers|pizzica\-pass\ benefit\ for\ everyone|pizzica\-pass\ benefits\ for\ everyone|pizzica\-pass\ benefit\ for\ team\ members|pizzica\-pass\ benefits\ for\ team\ members|pizzica\-pass\ benefit\ for\ colleagues|pizzica\-pass\ benefits\ for\ colleagues|pizzica\-pass\ benefit\ for\ contractors|pizzica\-pass\ benefits\ for\ contractors|pizzica\-pass\ benefit\ for\ interns|pizzica\-pass\ benefits\ for\ interns|pizzica\-pass\ benefit\ package|pizzica\-pass\ benefits\ package|pizzica\-pass\ benefit\ scheme|pizzica\-pass\ benefits\ scheme|pizzica\-pass\ benefit\ policy|pizzica\-pass\ benefits\ policy|pizzica\-pass\ benefit\ perk|pizzica\-pass\ benefits\ perk|pizzica\-pass\ benefit\ options|pizzica\-pass\ benefits\ options|pizzica\ pass\ benefit\ \$3500|pizzica\ pass\ benefits\ \$3500|pizzica\ pass\ benefit\ worth\ \$3500|pizzica\ pass\ benefits\ worth\ \$3500|pizzica\ pass\ benefit\ up\ to\ \$3500|pizzica\ pass\ benefits\ up\ to\ \$3500|pizzica\ pass\ benefit\ \$625|pizzica\ pass\ benefits\ \$625|pizzica\ pass\ benefit\ \$675|pizzica\ pass\ benefits\ \$675|pizzica\ pass\ benefit\ for\ stepparents|pizzica\ pass\ benefits\ for\ stepparents|pizzica\ pass\ benefit\ for\ stepmothers|pizzica\ pass\ benefits\ for\ stepmothers|pizzica\ pass\ benefit\ for\ stepfathers|pizzica\ pass\ benefits\ for\ stepfathers|pizzica\ pass\ benefit\ for\ godparents|pizzica\ pass\ benefits\ for\ godparents|pizzica\ pass\ benefit\ for\ godmothers|pizzica\ pass\ benefits\ for\ godmothers|pizzica\ pass\ benefit\ for\ godfathers|pizzica\ pass\ benefits\ for\ godfathers|pizzica\ pass\ benefit\ for\ boyfriends|pizzica\ pass\ benefits\ for\ boyfriends|pizzica\ pass\ benefit\ for\ girlfriends|pizzica\ pass\ benefits\ for\ girlfriends|pizzica\ pass\ benefit\ marketplace|pizzica\ pass\ benefits\ marketplace|pizzica\ pass\ benefit\ store|pizzica\ pass\ benefits\ store|pizzica\ pass\ benefit\ shop|pizzica\ pass\ benefits\ shop|pizzica\ pass\ benefit\ catalog|pizzica\ pass\ benefits\ catalog|pizzica\ pass\ benefit\ catalogue|pizzica\ pass\ benefits\ catalogue|pizzica\ pass\ benefit\ directory|pizzica\ pass\ benefits\ directory|pizzica\ pass\ benefit\ guide|pizzica\ pass\ benefits\ guide|pizzica\ pass\ benefit\ handbook|pizzica\ pass\ benefits\ handbook|pizzica\ pass\ benefit\ every\ other\ month|pizzica\ pass\ benefits\ every\ other\ month|pizzica\ pass\ benefit\ every\ other\ year|pizzica\ pass\ benefits\ every\ other\ year|pizzica\ pass\ benefit\ every\ other\ week|pizzica\ pass\ benefits\ every\ other\ week|pizzica\ pass\ benefit\ twice\ weekly|pizzica\ pass\ benefits\ twice\ weekly|pizzica\ pass\ benefit\ twice\ monthly|pizzica\ pass\ benefits\ twice\ monthly|pizzica\ pass\ benefit\ twice\ yearly|pizzica\ pass\ benefits\ twice\ yearly|pizzica\ pass\ benefit\ once\ weekly|pizzica\ pass\ benefits\ once\ weekly|pizzica\ pass\ benefits\.\.\.|"pizzica\ pass\ benefit"|"pizzica\ pass\ benefits"|'pizzica\ pass\ benefit'|'pizzica\ pass\ benefits'|“pizzica\ pass\ benefit”|“pizzica\ pass\ benefits”|‘pizzica\ pass\ benefit’|‘pizzica\ pass\ benefits’|\[pizzica\ pass\ benefit\]|\[pizzica\ pass\ benefits\]|\{pizzica\ pass\ benefit\}|\{pizzica\ pass\ benefits\}|«pizzica\ pass\ benefit»|«pizzica\ pass\ benefits»|\(pizzica\ pass\ benefit|\(pizzica\ pass\ benefits|\[pizzica\ pass\ benefit|\[pizzica\ pass\ benefits|pizzica​\ pass\ benefit|pizzica​\ pass\ benefits|pizzica\ pass\ bene​fit|pizzica\ pass\ bene​fits|pizzica‌\ pass\ benefit|pizzica‌\ pass\ benefits|pizzica\ pass\ bene‌fit|pizzica\ pass\ bene‌fits|pizzica‍\ pass\ benefit|pizzica‍\ pass\ benefits|pizzica\ pass\ bene‍fit|pizzica\ pass\ bene‍fits|pizzica­\ pass\ benefit|pizzica­\ pass\ benefits|pizzica\ pass\ bene­fit|pizzica\ pass\ bene­fits|pizzica⁠\ pass\ benefit|pizzica⁠\ pass\ benefits|pizzica\ pass\ bene⁠fit|pizzica\ pass\ bene⁠fits|pizzica﻿\ pass\ benefit|pizzica﻿\ pass\ benefits|pizzica\ pass\ bene﻿fit|pizzica\ pass\ bene﻿fits|pizzica\ pass\ benefit\ \&\ perks|pizzica\ pass\ benefits\ \&\ perks|pizzica\ pass\ benefit\ \+\ perks|pizzica\ pass\ benefits\ \+\ perks|pizzica\ pass\ benefit\ \&\ benefits|pizzica\ pass\ benefits\ \&\ benefits|pizzica\ pass\ benefit\ \+\ benefits|pizzica\ pass\ benefits\ \+\ benefits|pizzica\ pass\ benefit\ \&\ extras|pizzica\ pass\ benefits\ \&\ extras|pizzica\ pass\ benefit\ \+\ extras|pizzica\ pass\ benefits\ \+\ extras|plus\ pizzica\ pass\ benefit|plus\ pizzica\ pass\ benefits|plus\ pizzica\ pass\ benefit\ program|plus\ pizzica\ pass\ benefits\ program|also\ pizzica\ pass\ benefit|also\ pizzica\ pass\ benefits|also\ pizzica\ pass\ benefit\ program|also\ pizzica\ pass\ benefits\ program|our\ pizzica\ pass\ benefit\ scheme|our\ pizzica\ pass\ benefits\ scheme|our\ pizzica\ pass\ benefit\ perk|our\ pizzica\ pass\ benefits\ perk|your\ pizzica\ pass\ benefits\ program|your\ pizzica\ pass\ benefits\ plan|your\ pizzica\ pass\ benefit\ package|your\ pizzica\ pass\ benefits\ package|your\ pizzica\ pass\ benefit\ scheme|your\ pizzica\ pass\ benefits\ scheme|your\ pizzica\ pass\ benefit\ perk|your\ pizzica\ pass\ benefits\ perk|the\ pizzica\ pass\ benefits\ program|the\ pizzica\ pass\ benefits\ scheme|the\ pizzica\ pass\ benefits\ perk|a\ pizzica\ pass\ benefits\ scheme|a\ pizzica\ pass\ benefits\ perk|free\ pizzica\ pass\ benefit\ package|free\ pizzica\ pass\ benefits\ package|free\ pizzica\ pass\ benefit\ scheme|free\ pizzica\ pass\ benefits\ scheme|free\ pizzica\ pass\ benefit\ perk|free\ pizzica\ pass\ benefits\ perk|staff\ pizzica\ pass\ benefits\ program|staff\ pizzica\ pass\ benefit\ plan|staff\ pizzica\ pass\ benefits\ plan|staff\ pizzica\ pass\ benefit\ package|staff\ pizzica\ pass\ benefits\ package|staff\ pizzica\ pass\ benefit\ scheme|staff\ pizzica\ pass\ benefits\ scheme|staff\ pizzica\ pass\ benefit\ perk|staff\ pizzica\ pass\ benefits\ perk|employee\ pizzica\ pass\ benefits\ plan|employee\ pizzica\ pass\ benefit\ package|employee\ pizzica\ pass\ benefits\ package|employee\ pizzica\ pass\ benefit\ scheme|employee\ pizzica\ pass\ benefits\ scheme|employee\ pizzica\ pass\ benefit\ perk|employee\ pizzica\ pass\ benefits\ perk|monthly\ pizzica\ pass\ benefit\ scheme|monthly\ pizzica\ pass\ benefits\ scheme|monthly\ pizzica\ pass\ benefit\ perk|monthly\ pizzica\ pass\ benefits\ perk|annual\ pizzica\ pass\ benefits\ program|annual\ pizzica\ pass\ benefits\ plan|annual\ pizzica\ pass\ benefits\ package|annual\ pizzica\ pass\ benefit\ scheme|annual\ pizzica\ pass\ benefits\ scheme|annual\ pizzica\ pass\ benefit\ perk|annual\ pizzica\ pass\ benefits\ perk|generous\ pizzica\ pass\ benefits\ plan|generous\ pizzica\ pass\ benefits\ package|generous\ pizzica\ pass\ benefit\ scheme|generous\ pizzica\ pass\ benefits\ scheme|generous\ pizzica\ pass\ benefit\ perk|generous\ pizzica\ pass\ benefits\ perk|paid\ pizzica\ pass\ benefit\ program|paid\ pizzica\ pass\ benefits\ program|paid\ pizzica\ pass\ benefit\ plan|paid\ pizzica\ pass\ benefits\ plan|paid\ pizzica\ pass\ benefit\ package|paid\ pizzica\ pass\ benefits\ package|paid\ pizzica\ pass\ benefit\ scheme|paid\ pizzica\ pass\ benefits\ scheme|paid\ pizzica\ pass\ benefit\ perk|paid\ pizzica\ pass\ benefits\ perk|includes\ pizzica\ pass\ benefits\ program|includes\ pizzica\ pass\ benefit\ plan|includes\ pizzica\ pass\ benefits\ plan|includes\ pizzica\ pass\ benefit\ package|includes\ pizzica\ pass\ benefits\ package|includes\ pizzica\ pass\ benefit\ scheme|includes\ pizzica\ pass\ benefits\ scheme|includes\ pizzica\ pass\ benefit\ perk|includes\ pizzica\ pass\ benefits\ perk|with\ pizzica\ pass\ benefit\ program|with\ pizzica\ pass\ benefits\ program|with\ pizzica\ pass\ benefit\ plan|with\ pizzica\ pass\ benefits\ plan|with\ pizzica\ pass\ benefit\ package|with\ pizzica\ pass\ benefits\ package|with\ pizzica\ pass\ benefit\ scheme|with\ pizzica\ pass\ benefits\ scheme|with\ pizzica\ pass\ benefit\ perk|with\ pizzica\ pass\ benefits\ perk|pizzica\ pass\ benefit\ for\ fiances|pizzica\ pass\ benefits\ for\ fiances|pizzica\ pass\ benefit\ for\ fiancees|pizzica\ pass\ benefits\ for\ fiancees|pizzica\ pass\ benefit\ for\ roommates|pizzica\ pass\ benefits\ for\ roommates|pizzica\ pass\ benefit\ for\ housemates|pizzica\ pass\ benefits\ for\ housemates|pizzica\ pass\ benefit\ for\ neighbors|pizzica\ pass\ benefits\ for\ neighbors|pizzica\ pass\ benefit\ for\ neighbours|pizzica\ pass\ benefits\ for\ neighbours|pizzica\ pass\ benefit\ for\ guests|pizzica\ pass\ benefits\ for\ guests|pizzica\ pass\ benefit\ for\ visitors|pizzica\ pass\ benefits\ for\ visitors|pizzica\ pass\ benefit\ lounge|pizzica\ pass\ benefits\ lounge|pizzica\ pass\ benefit\ room|pizzica\ pass\ benefits\ room|pizzica\ pass\ benefit\ space|pizzica\ pass\ benefits\ space|pizzica\ pass\ benefit\ area|pizzica\ pass\ benefits\ area|pizzica\ pass\ benefit\ zone|pizzica\ pass\ benefits\ zone|pizzica\ pass\ benefit\ corner|pizzica\ pass\ benefits\ corner|pizzica\ pass\ benefit\ hub|pizzica\ pass\ benefits\ hub|pizzica\ pass\ benefit\ club|pizzica\ pass\ benefits\ club|pizzica\ pass\ benefit\ \$4000|pizzica\ pass\ benefits\ \$4000|pizzica\ pass\ benefit\ worth\ \$4000|pizzica\ pass\ benefits\ worth\ \$4000|pizzica\ pass\ benefit\ up\ to\ \$4000|pizzica\ pass\ benefits\ up\ to\ \$4000|pizzica\ pass\ benefit\ \$725|pizzica\ pass\ benefits\ \$725|pizzica\ pass\ benefit\ \$775|pizzica\ pass\ benefits\ \$775|pizzica\ pass\ benefit\ every\ fortnight|pizzica\ pass\ benefits\ every\ fortnight|pizzica\ pass\ benefit\ fortnightly|pizzica\ pass\ benefits\ fortnightly|pizzica\ pass\ benefit\ biweekly|pizzica\ pass\ benefits\ biweekly|pizzica\ pass\ benefit\ every\ two\ weeks|pizzica\ pass\ benefits\ every\ two\ weeks|pizzica\ pass\ benefit\ every\ two\ months|pizzica\ pass\ benefits\ every\ two\ months|pizzica\ pass\ benefit\~|pizzica\ pass\ benefits\~|pizzica\ pass\ benefit\*|pizzica\ pass\ benefits\*|pizzica\ pass\ benefit\ for\ landlords|pizzica\ pass\ benefits\ for\ landlords|pizzica\ pass\ benefit\ for\ landladies|pizzica\ pass\ benefits\ for\ landladies|pizzica\ pass\ benefit\ for\ tenants|pizzica\ pass\ benefits\ for\ tenants|pizzica\ pass\ benefit\ for\ renters|pizzica\ pass\ benefits\ for\ renters|pizzica\ pass\ benefit\ for\ homeowners|pizzica\ pass\ benefits\ for\ homeowners|pizzica\ pass\ benefit\ for\ residents|pizzica\ pass\ benefits\ for\ residents|pizzica\ pass\ benefit\ for\ occupants|pizzica\ pass\ benefits\ for\ occupants|pizzica\ pass\ benefit\ for\ dwellers|pizzica\ pass\ benefits\ for\ dwellers|pizzica\ pass\ benefit\ for\ lodgers|pizzica\ pass\ benefits\ for\ lodgers|pizzica\ pass\ benefit\ for\ boarders|pizzica\ pass\ benefits\ for\ boarders|pizzica\ pass\ benefit\ arena|pizzica\ pass\ benefits\ arena|pizzica\ pass\ benefit\ stadium|pizzica\ pass\ benefits\ stadium|pizzica\ pass\ benefit\ venue|pizzica\ pass\ benefits\ venue|pizzica\ pass\ benefit\ campus|pizzica\ pass\ benefits\ campus|pizzica\ pass\ benefit\ facility|pizzica\ pass\ benefits\ facility|pizzica\ pass\ benefit\ complex|pizzica\ pass\ benefits\ complex|pizzica\ pass\ benefit\ pavilion|pizzica\ pass\ benefits\ pavilion|pizzica\ pass\ benefit\ terrace|pizzica\ pass\ benefits\ terrace|pizzica\ pass\ benefit\ balcony|pizzica\ pass\ benefits\ balcony|pizzica\ pass\ benefit\ deck|pizzica\ pass\ benefits\ deck|pizzica\ pass\ benefit\ patio|pizzica\ pass\ benefits\ patio|pizzica\ pass\ benefit\ \$4500|pizzica\ pass\ benefits\ \$4500|pizzica\ pass\ benefit\ worth\ \$4500|pizzica\ pass\ benefits\ worth\ \$4500|pizzica\ pass\ benefit\ up\ to\ \$4500|pizzica\ pass\ benefits\ up\ to\ \$4500|pizzica\ pass\ benefit\ \$825|pizzica\ pass\ benefits\ \$825|pizzica\ pass\ benefit\ \$875|pizzica\ pass\ benefits\ \$875|pizzica\ pass\ benefit\ each\ quarter|pizzica\ pass\ benefits\ each\ quarter|pizzica\ pass\ benefit\ per\ quarter|pizzica\ pass\ benefits\ per\ quarter|pizzica\ pass\ benefit\ every\ semester|pizzica\ pass\ benefits\ every\ semester|pizzica\ pass\ benefit\ each\ semester|pizzica\ pass\ benefits\ each\ semester|pizzica\ pass\ benefit\ per\ semester|pizzica\ pass\ benefits\ per\ semester|pizzica\ pass\ benefit\ every\ trimester|pizzica\ pass\ benefits\ every\ trimester|pizzica\ pass\ benefit\^|pizzica\ pass\ benefits\^|pizzica\ pass\ benefit\#|pizzica\ pass\ benefits\#|pizzica\ pass\ benefit@|pizzica\ pass\ benefits@|•pizzica\ pass\ benefit|•pizzica\ pass\ benefits|\*\ pizzica\ pass\ benefit|\*\ pizzica\ pass\ benefits|>\ pizzica\ pass\ benefit|>\ pizzica\ pass\ benefits|—\ pizzica\ pass\ benefit|—\ pizzica\ pass\ benefits|–\ pizzica\ pass\ benefit|–\ pizzica\ pass\ benefits|enjoy\ pizzica\ pass\ benefit|enjoy\ pizzica\ pass\ benefits|enjoy\ pizzica\ pass\ benefit\ program|enjoy\ pizzica\ pass\ benefits\ program|get\ pizzica\ pass\ benefit|get\ pizzica\ pass\ benefits|get\ pizzica\ pass\ benefit\ program|get\ pizzica\ pass\ benefits\ program|receive\ pizzica\ pass\ benefit|receive\ pizzica\ pass\ benefits|receive\ pizzica\ pass\ benefit\ program|receive\ pizzica\ pass\ benefits\ program|offering\ pizzica\ pass\ benefit|offering\ pizzica\ pass\ benefits|offering\ pizzica\ pass\ benefit\ program|offering\ pizzica\ pass\ benefits\ program|providing\ pizzica\ pass\ benefit|providing\ pizzica\ pass\ benefits|providing\ pizzica\ pass\ benefit\ program|providing\ pizzica\ pass\ benefits\ program|featuring\ pizzica\ pass\ benefit|featuring\ pizzica\ pass\ benefits|featuring\ pizzica\ pass\ benefit\ program|featuring\ pizzica\ pass\ benefits\ program|pizzica\ pass\ benefit\ \&\ rewards|pizzica\ pass\ benefits\ \&\ rewards|pizzica\ pass\ benefit\ \+\ rewards|pizzica\ pass\ benefits\ \+\ rewards|pizzica\ pass\ benefit\ \&\ savings|pizzica\ pass\ benefits\ \&\ savings|pizzica\ pass\ benefit\ \+\ savings|pizzica\ pass\ benefits\ \+\ savings|pizzica\ pass\ benefit\ \&\ discounts|pizzica\ pass\ benefits\ \&\ discounts|pizzica\ pass\ benefit\ \+\ discounts|pizzica\ pass\ benefits\ \+\ discounts|‹pizzica\ pass\ benefit›|‹pizzica\ pass\ benefits›|„pizzica\ pass\ benefit“|„pizzica\ pass\ benefits“|〈pizzica\ pass\ benefit〉|〈pizzica\ pass\ benefits〉|​pizzica\ pass\ benefit|​pizzica\ pass\ benefits|pizzica\ pass\ benefit​|pizzica\ pass\ benefits​|⁠pizzica\ pass\ benefit|⁠pizzica\ pass\ benefits|pizzica\ pass\ benefit⁠|pizzica\ pass\ benefits⁠|﻿pizzica\ pass\ benefit|﻿pizzica\ pass\ benefits|pizzica\ pass\ benefit﻿|pizzica\ pass\ benefits﻿|great\ pizzica\ pass\ benefit|great\ pizzica\ pass\ benefits|great\ pizzica\ pass\ benefit\ program|discounted\ pizzica\ pass\ benefit|discounted\ pizzica\ pass\ benefits|discounted\ pizzica\ pass\ benefit\ program|employer\-paid\ pizzica\ pass\ benefit|employer\-paid\ pizzica\ pass\ benefits|employer\-paid\ pizzica\ pass\ benefit\ program|company\-paid\ pizzica\ pass\ benefit|company\-paid\ pizzica\ pass\ benefits|company\-paid\ pizzica\ pass\ benefit\ program|exclusive\ pizzica\ pass\ benefit|exclusive\ pizzica\ pass\ benefits|exclusive\ pizzica\ pass\ benefit\ program|premium\ pizzica\ pass\ benefit|premium\ pizzica\ pass\ benefits|premium\ pizzica\ pass\ benefit\ program|pizzica\ pass\ benefit\ after\ probation|pizzica\ pass\ benefits\ after\ probation|pizzica\ pass\ benefit\ for\ part\-time\ employees|pizzica\ pass\ benefits\ for\ part\-time\ employees|pizzica\ pass\ benefit\ for\ full\-time\ employees|pizzica\ pass\ benefits\ for\ full\-time\ employees|pizzica\ pass\ benefit\?\?|pizzica\ pass\ benefits\?\?|pizzica\ pass\ benefits!\?|pizzica\ pass\ benefit\ for\ customers|pizzica\ pass\ benefits\ for\ customers|pizzica\ pass\ benefit\ for\ clients|pizzica\ pass\ benefits\ for\ clients|pizzica\ pass\ benefits\ for\ members|pizzica\ pass\ benefit\ for\ subscribers|pizzica\ pass\ benefits\ for\ subscribers|pizzica\ pass\ benefit\ for\ patrons|pizzica\ pass\ benefits\ for\ patrons|pizzica\ pass\ benefit\ for\ shoppers|pizzica\ pass\ benefits\ for\ shoppers|pizzica\ pass\ benefit\ for\ buyers|pizzica\ pass\ benefits\ for\ buyers|pizzica\ pass\ benefit\ for\ users|pizzica\ pass\ benefits\ for\ users|pizzica\ pass\ benefit\ studio|pizzica\ pass\ benefits\ studio|pizzica\ pass\ benefit\ gymnasium|pizzica\ pass\ benefits\ gymnasium|pizzica\ pass\ benefit\ courtyard|pizzica\ pass\ benefits\ courtyard|pizzica\ pass\ benefit\ garden|pizzica\ pass\ benefits\ garden|pizzica\ pass\ benefit\ rooftop|pizzica\ pass\ benefits\ rooftop|pizzica\ pass\ benefit\ clubhouse|pizzica\ pass\ benefits\ clubhouse|pizzica\ pass\ benefit\ lodge|pizzica\ pass\ benefits\ lodge|pizzica\ pass\ benefit\ resort|pizzica\ pass\ benefits\ resort|pizzica\ pass\ benefit\ \$5000|pizzica\ pass\ benefits\ \$5000|pizzica\ pass\ benefit\ worth\ \$5000|pizzica\ pass\ benefits\ worth\ \$5000|pizzica\ pass\ benefit\ up\ to\ \$5000|pizzica\ pass\ benefits\ up\ to\ \$5000|pizzica\ pass\ benefit\ \$925|pizzica\ pass\ benefits\ \$925|pizzica\ pass\ benefit\ \$975|pizzica\ pass\ benefits\ \$975|pizzica\ pass\ benefit\ per\ annum|pizzica\ pass\ benefits\ per\ annum|pizzica\ pass\ benefit\ each\ trimester|pizzica\ pass\ benefits\ each\ trimester|pizzica\ pass\ benefit\ per\ trimester|pizzica\ pass\ benefits\ per\ trimester|pizzica\ pass\ benefit\ every\ academic\ year|pizzica\ pass\ benefits\ every\ academic\ year|pizzica\ pass\ benefit\ each\ academic\ year|pizzica\ pass\ benefits\ each\ academic\ year|claim\ pizzica\ pass\ benefit|claim\ pizzica\ pass\ benefits|redeem\ pizzica\ pass\ benefit|redeem\ pizzica\ pass\ benefits|unlock\ pizzica\ pass\ benefit|unlock\ pizzica\ pass\ benefits|access\ pizzica\ pass\ benefit|access\ pizzica\ pass\ benefits|explore\ pizzica\ pass\ benefit|explore\ pizzica\ pass\ benefits|discover\ pizzica\ pass\ benefit|discover\ pizzica\ pass\ benefits|pizzica\ pass\ benefit\ \&\ bonuses|pizzica\ pass\ benefits\ \&\ bonuses|pizzica\ pass\ benefit\ \+\ bonuses|pizzica\ pass\ benefits\ \+\ bonuses|pizzica\ pass\ benefit\ \&\ offers|pizzica\ pass\ benefits\ \&\ offers|pizzica\ pass\ benefit\ \+\ offers|pizzica\ pass\ benefits\ \+\ offers|pizzica\ pass\ benefit\ \&\ deals|pizzica\ pass\ benefits\ \&\ deals|pizzica\ pass\ benefit\ \+\ deals|pizzica\ pass\ benefits\ \+\ deals|《pizzica\ pass\ benefit》|《pizzica\ pass\ benefits》|「pizzica\ pass\ benefit」|「pizzica\ pass\ benefits」|【pizzica\ pass\ benefit】|【pizzica\ pass\ benefits】|pizzica\ pass\ benefit%|pizzica\ pass\ benefits%|amazing\ pizzica\ pass\ benefit|amazing\ pizzica\ pass\ benefits|amazing\ pizzica\ pass\ benefit\ program|wonderful\ pizzica\ pass\ benefit|wonderful\ pizzica\ pass\ benefits|wonderful\ pizzica\ pass\ benefit\ program|outstanding\ pizzica\ pass\ benefit|outstanding\ pizzica\ pass\ benefits|outstanding\ pizzica\ pass\ benefit\ program|exceptional\ pizzica\ pass\ benefit|exceptional\ pizzica\ pass\ benefits|exceptional\ pizzica\ pass\ benefit\ program|special\ pizzica\ pass\ benefit|special\ pizzica\ pass\ benefits|special\ pizzica\ pass\ benefit\ program|unique\ pizzica\ pass\ benefit|unique\ pizzica\ pass\ benefits|unique\ pizzica\ pass\ benefit\ program|\$200\ pizzica\ pass\ benefit|\$200\ pizzica\ pass\ benefits|\$500\ pizzica\ pass\ benefit|\$500\ pizzica\ pass\ benefits|pizzica\ pass\ benefit\ up\ to\ \$500|pizzica\ pass\ benefits\ up\ to\ \$500|pizzica\ pass\ benefit\ on\ fridays|pizzica\ pass\ benefits\ on\ fridays|pizzica\ pass\ benefit\ on\ weekends|pizzica\ pass\ benefits\ on\ weekends|pizzica\ pass\ benefit\ every\ friday|pizzica\ pass\ benefit\ each\ friday|pizzica\ pass\ benefit\ for\ athletes|pizzica\ pass\ benefits\ for\ athletes|pizzica\ pass\ benefit\ for\ players|pizzica\ pass\ benefits\ for\ players|pizzica\ pass\ benefit\ for\ coaches|pizzica\ pass\ benefits\ for\ coaches|pizzica\ pass\ benefit\ for\ referees|pizzica\ pass\ benefits\ for\ referees|pizzica\ pass\ benefit\ for\ spectators|pizzica\ pass\ benefits\ for\ spectators|pizzica\ pass\ benefit\ for\ fans|pizzica\ pass\ benefits\ for\ fans|pizzica\ pass\ benefit\ for\ supporters|pizzica\ pass\ benefits\ for\ supporters|pizzica\ pass\ benefit\ field|pizzica\ pass\ benefits\ field|pizzica\ pass\ benefit\ court|pizzica\ pass\ benefits\ court|pizzica\ pass\ benefit\ pitch|pizzica\ pass\ benefits\ pitch|pizzica\ pass\ benefit\ rink|pizzica\ pass\ benefits\ rink|pizzica\ pass\ benefit\ pool|pizzica\ pass\ benefits\ pool|pizzica\ pass\ benefit\ track|pizzica\ pass\ benefits\ track|pizzica\ pass\ benefit\ trail|pizzica\ pass\ benefits\ trail|pizzica\ pass\ benefit\ beach|pizzica\ pass\ benefits\ beach|pizzica\ pass\ benefit\ \$5500|pizzica\ pass\ benefits\ \$5500|pizzica\ pass\ benefit\ worth\ \$5500|pizzica\ pass\ benefits\ worth\ \$5500|pizzica\ pass\ benefit\ up\ to\ \$5500|pizzica\ pass\ benefits\ up\ to\ \$5500|pizzica\ pass\ benefit\ \$1025|pizzica\ pass\ benefits\ \$1025|pizzica\ pass\ benefit\ \$1075|pizzica\ pass\ benefits\ \$1075|pizzica\ pass\ benefit\ each\ season|pizzica\ pass\ benefits\ each\ season|pizzica\ pass\ benefit\ per\ season|pizzica\ pass\ benefits\ per\ season|pizzica\ pass\ benefit\ every\ term|pizzica\ pass\ benefits\ every\ term|pizzica\ pass\ benefit\ each\ term|pizzica\ pass\ benefits\ each\ term|pizzica\ pass\ benefit\ per\ term|pizzica\ pass\ benefits\ per\ term|join\ pizzica\ pass\ benefit|join\ pizzica\ pass\ benefits|try\ pizzica\ pass\ benefit|try\ pizzica\ pass\ benefits|book\ pizzica\ pass\ benefit|book\ pizzica\ pass\ benefits|reserve\ pizzica\ pass\ benefit|reserve\ pizzica\ pass\ benefits|schedule\ pizzica\ pass\ benefit|schedule\ pizzica\ pass\ benefits|attend\ pizzica\ pass\ benefit|attend\ pizzica\ pass\ benefits|pizzica\ pass\ benefit\ \&\ prizes|pizzica\ pass\ benefits\ \&\ prizes|pizzica\ pass\ benefit\ \+\ prizes|pizzica\ pass\ benefits\ \+\ prizes|pizzica\ pass\ benefit\ \&\ gifts|pizzica\ pass\ benefits\ \&\ gifts|pizzica\ pass\ benefit\ \+\ gifts|pizzica\ pass\ benefits\ \+\ gifts|pizzica\ pass\ benefit\ \&\ treats|pizzica\ pass\ benefits\ \&\ treats|pizzica\ pass\ benefit\ \+\ treats|pizzica\ pass\ benefits\ \+\ treats|〔pizzica\ pass\ benefit〕|〔pizzica\ pass\ benefits〕|『pizzica\ pass\ benefit』|『pizzica\ pass\ benefits』|pizzica\ pass\ benefit_|pizzica\ pass\ benefits_|pizzica\ pass\ benefit>|pizzica\ pass\ benefits>|our\ weekly\ pizzica\ pass\ benefit|our\ weekly\ pizzica\ pass\ benefits|our\ monthly\ pizzica\ pass\ benefit|our\ monthly\ pizzica\ pass\ benefits|pizzica\ pass\ benefits\ of\ \$75|weekly\ pizzica\ pass\ benefits\ package|pizzica\ pass\ benefit\ for\ casual\ staff|pizzica\ pass\ benefits\ for\ casual\ staff|pizzica\ pass\ benefit\ for\ agency\ staff|pizzica\ pass\ benefits\ for\ agency\ staff|pizzica\ pass\ benefit\ for\ associates|pizzica\ pass\ benefits\ for\ associates|pizzica\ pass\ benefit\ for\ consultants|pizzica\ pass\ benefits\ for\ consultants|pizzica\ pass\ benefit\ for\ bar\ staff|pizzica\ pass\ benefits\ for\ bar\ staff|pizzica\ pass\ benefit\ for\ leadership|pizzica\ pass\ benefits\ for\ leadership|pizzica\ pass\ benefit\ for\ supervisors|pizzica\ pass\ benefits\ for\ supervisors|pizzica\ pass\ benefit\ of\ 200\ dollars|pizzica\ pass\ benefits\ of\ 200\ dollars|pizzica\ pass\ benefit\ for\ employees\ only|pizzica\ pass\ benefits\ for\ employees\ only|pizzica\ pass\ benefit\ up\ to\ \$50|pizzica\ pass\ benefits\ up\ to\ \$50|pizzica\ pass\ benefit\ \$50|pizzica\ pass\ benefits\ \$50|pizzica\ pass\ benefit\ \-\ free|pizzica\ pass\ benefits\ \-\ free|pizzica\ pass\ benefit\ starting\ now|pizzica\ pass\ benefits\ starting\ now|unlimited\ pizzica\ pass\ benefit|unlimited\ pizzica\ pass\ benefits|unlimited\ pizzica\ pass\ benefit\ program|full\ pizzica\ pass\ benefit|full\ pizzica\ pass\ benefits|full\ pizzica\ pass\ benefit\ program|comprehensive\ pizzica\ pass\ benefit|comprehensive\ pizzica\ pass\ benefits|comprehensive\ pizzica\ pass\ benefit\ program|onsite\ pizzica\ pass\ benefit|onsite\ pizzica\ pass\ benefits|onsite\ pizzica\ pass\ benefit\ program|on\-site\ pizzica\ pass\ benefit|on\-site\ pizzica\ pass\ benefits|on\-site\ pizzica\ pass\ benefit\ program|pizzica\ pass\ benefit\ programme|pizzica\ pass\ benefits\ programme|pizzica\ pass\ benefit\ programmes|pizzica\ pass\ benefit\ \(annual\)|pizzica\ pass\ benefits\ \(annual\)|pizzica\ pass\ benefit\ covered|pizzica\ pass\ benefits\ covered|pizzica\ pass\ benefit\ upon\ joining|pizzica\ pass\ benefits\ upon\ joining|pizzica\ pass\ benefit\ on\ joining|pizzica\ pass\ benefit\ when\ you\ join|pizzica\ pass\ benefit\ program:|pizzica\ pass\ benefit\ program\?|pizzica\ pass\ benefits\ program:|\*\*pizzica\ pass\ benefit\ program\*\*|\*pizzica\ pass\ benefit\ program\*|pizzica\ pass\ benefit\ deals|pizzica\ pass\ benefit\ offers|pizzica\ pass\ benefits\ deals|pizzica\ pass\ benefits\ offers|pizzica\ pass\ benefit\ included\?|pizzica\ pass\ benefits\ included\?|pizzica\ passes\ benefit|pizzica\ passes\ benefits|pizzica\ pass\ benefit\ guaranteed|pizzica\ pass\ benefits\ guaranteed|pizzica\ pass\ benefit\ on\ us|pizzica\ pass\ benefits\ on\ us|pizzica\ pass\ benefit\ too|pizzica\ pass\ benefits\ too|pizzica\ pass\ benefit\ in\ pay|pizzica\ pass\ benefits\ in\ pay|pizzica\ pass\ benefit\ \(level\ 2\)|pizzica\ pass\ benefits\ \(level\ 2\)|pizzica\ pass\ benefit\ level\ 2|pizzica\ pass\ benefits\ level\ 2|pizzica\ pass\ benefit\ \(level\ 3\)|pizzica\ pass\ benefit\ level\ 3|pizzica\ pass\ benefit\ \(optional\)|pizzica\ pass\ benefits\ \(optional\)|pizzica\ pass\ benefit\ \(voluntary\)|pizzica\ pass\ benefits\ \(voluntary\)|pizzica\ pass\ benefit\ \(elective\)|pizzica\ pass\ benefits\ \(elective\)|pizzica\ pass\ benefit\ \(extra\)|pizzica\ pass\ benefits\ \(extra\)|pizzica\ pass\ benefit\ \(bonus\)|pizzica\ pass\ benefits\ \(bonus\)|pizzica\ pass\ benefit\ \(additional\)|pizzica\ pass\ benefits\ \(additional\)|pizzica\ pass\ benefit\ \(available\)|pizzica\ pass\ benefits\ \(available\)|pizzica\ pass\ benefit\ \(offered\)|pizzica\ pass\ benefits\ \(offered\)|pizzica\ pass\ benefit\ \(provided\)|pizzica\ pass\ benefits\ \(provided\)|pizzica\ pass\ benefit\ \(complimentary\)|pizzica\ pass\ benefits\ \(complimentary\)|pizzica\ pass\ benefit\ \(free\ of\ charge\)|pizzica\ pass\ benefits\ \(free\ of\ charge\)|pizzica\ pass\ benefit\ \(at\ no\ cost\)|pizzica\ pass\ benefits\ \(at\ no\ cost\)|pizzica\ pass\ benefit\ \(where\ applicable\)|pizzica\ pass\ benefits\ \(where\ applicable\)|pizzica\ pass\ benefit\ \(subject\ to\ availability\)|pizzica\ pass\ benefits\ \(subject\ to\ availability\)|pizzica\ pass\ benefit\ \(terms\ apply\)|pizzica\ pass\ benefits\ \(terms\ apply\)|pizzica\ pass\ benefit\ optional|pizzica\ pass\ benefits\ optional|optional\ pizzica\ pass\ benefit|optional\ pizzica\ pass\ benefits|pizzica\ pass\ optional\ benefit|pizzica\ pass\ optional\ benefits|pizzica\ pass\ benefit\ as\ an\ extra|pizzica\ pass\ benefits\ as\ an\ extra|pizzica\ pass\ benefit\ as\ a\ bonus|pizzica\ pass\ benefits\ as\ a\ bonus|pizzica\ pass\ benefit\ where\ applicable|pizzica\ pass\ benefits\ where\ applicable|pizzica\ pass\ benefit\ subject\ to\ availability|pizzica\ pass\ benefits\ subject\ to\ availability|pizzica\ pass\ benefit\ terms\ apply|pizzica\ pass\ benefits\ terms\ apply|pizzica\ pass\ benefit\ at\ no\ extra\ cost|pizzica\ pass\ benefits\ at\ no\ extra\ cost|pizzica\ pass\ benefit\ free\ of\ charge|pizzica\ pass\ benefits\ free\ of\ charge|pizzica\ pass\ benefit\ at\ no\ charge|pizzica\ pass\ benefits\ at\ no\ charge|pizzica\ pass\ benefit\ as\ part\ of\ compensation|pizzica\ pass\ benefits\ as\ part\ of\ compensation|pizzica\ pass\ benefit\ available\ now|pizzica\ pass\ benefits\ available\ now|pizzica\ pass\ benefit\ to\ employees|pizzica\ pass\ benefits\ to\ employees|pizzica\ pass\ benefit\ offering|pizzica\ pass\ benefits\ offering|pizzica\ pass\ benefit\ as\ well|pizzica\ pass\ benefits\ as\ well|pizzica\ pass\ benefit\ daily|pizzica\ pass\ benefits\ daily|pizzica\ pass\ benefit\ at\ work|pizzica\ pass\ benefits\ at\ work|pizzica\ pass\ benefit\ on\ site|pizzica\ pass\ benefits\ on\ site|pizzica\ pass\ benefit\ program\ at\ work|pizzica\ pass\ benefit\ program\ on\ site|pizzica\ pass\ benefit—included|pizzica\ pass\ benefits—included|pizzica\ pass\ benefit\ \&\ program|pizzica\ pass\ benefits\ \&\ program|pizzica\ pass\ benefit\ \(no\ cost\)|pizzica\ pass\ benefits\ \(no\ cost\)|pizzica\ pass\ benefit\ for\ the\ season|pizzica\ pass\ benefits\ for\ the\ season|pizzica\ pass\ benefit\ annual|pizzica\ pass\ benefits\ annual|eligible\ for\ pizzica\ pass\ benefit|eligible\ for\ pizzica\ pass\ benefits|pizzica\ pass\ benefit\ eligible|pizzica\ pass\ benefits\ eligible|free\ pizzica\ pass\ benefit\ \(optional\)|free\ pizzica\ pass\ benefits\ \(optional\)|pizzica\ pass\ benefit\ \(perk\)|pizzica\ pass\ benefits\ \(perk\)|pizzica\ pass\ benefit\ \(yearly\)|pizzica\ pass\ benefits\ \(yearly\)|pizzica\ pass\ benefit\ \(seasonal\)|pizzica\ pass\ benefits\ \(seasonal\)|pizzica\ pass\ benefit\ \(unlimited\)|pizzica\ pass\ benefits\ \(unlimited\)|pizzica\ pass\ benefit\ \(for\ all\)|pizzica\ pass\ benefits\ \(for\ all\)|pizzica\ pass\ benefit\ \(season\)|pizzica\ pass\ benefits\ \(season\)|pizzica\ pass\ benefit\ for\ cousin|pizzica\ pass\ benefits\ for\ cousin|pizzica\ pass\ benefit\ for\ son|pizzica\ pass\ benefits\ for\ son|pizzica\ pass\ benefit\ for\ daughter|pizzica\ pass\ benefits\ for\ daughter|pizzica\ pass\ benefit\ for\ brother|pizzica\ pass\ benefits\ for\ brother|pizzica\ pass\ benefit\ for\ sister|pizzica\ pass\ benefits\ for\ sister|pizzica\ pass\ benefit\ for\ husband|pizzica\ pass\ benefits\ for\ husband|pizzica\ pass\ benefit\ for\ wife|pizzica\ pass\ benefits\ for\ wife|pizzica\ pass\ benefit\ for\ niece|pizzica\ pass\ benefits\ for\ niece|pizzica\ pass\ benefit\ for\ nephew|pizzica\ pass\ benefits\ for\ nephew|pizzica\ pass\ benefit\ for\ uncle|pizzica\ pass\ benefits\ for\ uncle|pizzica\ pass\ benefit\ for\ aunt|pizzica\ pass\ benefits\ for\ aunt|pizzica\ pass\ benefit\ for\ grandchild|pizzica\ pass\ benefits\ for\ grandchild|pizzica\ pass\ benefit\ for\ sibling|pizzica\ pass\ benefits\ for\ sibling|pizzica\ pass\ benefit\ for\ parent|pizzica\ pass\ benefits\ for\ parent|pizzica\ pass\ benefit\ for\ mother|pizzica\ pass\ benefits\ for\ mother|pizzica\ pass\ benefit\ for\ father|pizzica\ pass\ benefits\ for\ father|pizzica\ pass\ benefit\ for\ child|pizzica\ pass\ benefits\ for\ child|pizzica\ pass\ benefit\ for\ spouse|pizzica\ pass\ benefits\ for\ spouse|pizzica\ pass\ benefit\ for\ partner|pizzica\ pass\ benefits\ for\ partner|pizzica\ pass\ benefit\ for\ dependent|pizzica\ pass\ benefits\ for\ dependent|pizzica\ pass\ benefit\ for\ retiree|pizzica\ pass\ benefits\ for\ retiree|pizzica\ pass\ benefit\ for\ veteran|pizzica\ pass\ benefits\ for\ veteran|pizzica\ pass\ benefit\ for\ senior|pizzica\ pass\ benefits\ for\ senior|pizzica\ pass\ benefit\ for\ grandparent|pizzica\ pass\ benefits\ for\ grandparent|pizzica\ pass\ benefit\ for\ toddler|pizzica\ pass\ benefits\ for\ toddler|pizzica\ pass\ benefit\ for\ infant|pizzica\ pass\ benefits\ for\ infant|pizzica\ pass\ benefit\ for\ baby|pizzica\ pass\ benefits\ for\ baby|pizzica\ pass\ benefit\ for\ teen|pizzica\ pass\ benefits\ for\ teen|pizzica\ pass\ benefit\ for\ teenager|pizzica\ pass\ benefits\ for\ teenager|pizzica\ pass\ benefit\ for\ adult|pizzica\ pass\ benefits\ for\ adult|pizzica\ pass\ benefit\ for\ woman|pizzica\ pass\ benefits\ for\ woman|pizzica\ pass\ benefit\ for\ man|pizzica\ pass\ benefits\ for\ man|pizzica\ pass\ benefit\ for\ girl|pizzica\ pass\ benefits\ for\ girl|pizzica\ pass\ benefit\ for\ boy|pizzica\ pass\ benefits\ for\ boy|pizzica\ pass\ benefit\ for\ your\ family|pizzica\ pass\ benefits\ for\ your\ family|pizzica\ pass\ benefit\ for\ family|pizzica\ pass\ benefits\ for\ family|pizzica\ pass\ benefit\ for\ your\ friends|pizzica\ pass\ benefits\ for\ your\ friends|pizzica\ pass\ benefit\ program\ included|pizzica\ pass\ benefits\ program\ included|pizzica\ pass\ benefit\ package\ included|pizzica\ pass\ benefits\ package\ included|pizzica\ pass\ benefit\ plan\ included|pizzica\ pass\ benefits\ plan\ included|pizzica\ pass\ benefit\ for\ coworkers|pizzica\ pass\ benefits\ for\ coworkers|pizzica\ pass\ benefit\ for\ co\-workers|pizzica\ pass\ benefits\ for\ co\-workers|pizzica\ pass\ benefit\ for\ coworker|pizzica\ pass\ benefits\ for\ coworker|pizzica\ pass\ benefit\ tomorrow|pizzica\ pass\ benefits\ tomorrow|pizzica\ pass\ benefit\ forever|pizzica\ pass\ benefits\ forever|pizzica\ pass\ benefit\ plus|pizzica\ pass\ benefits\ plus|pizzica\ pass\ benefit\ tonight|pizzica\ pass\ benefits\ tonight|pizzica\ pass\ benefit\ always|pizzica\ pass\ benefits\ always|pizzica\ pass\ benefit\ gym|pizzica\ pass\ benefits\ gym|pizzica\ pass\ benefit\ \(gym\)|pizzica\ pass\ benefits\ \(gym\)|pizzica\ pass\ benefit\ for\ friend|pizzica\ pass\ benefits\ for\ friend|pizzica\ pass\ benefit\ for\ friends|pizzica\ pass\ benefits\ for\ friends|pizzica\ pass\ benefit\ for\ grandma|pizzica\ pass\ benefits\ for\ grandma|pizzica\ pass\ benefit\ for\ grandpa|pizzica\ pass\ benefits\ for\ grandpa|pizzica\ pass\ benefit\ for\ roommate|pizzica\ pass\ benefits\ for\ roommate|pizzica\ pass\ benefit\ for\ boyfriend|pizzica\ pass\ benefits\ for\ boyfriend|pizzica\ pass\ benefit\ for\ girlfriend|pizzica\ pass\ benefits\ for\ girlfriend|pizzica\ pass\ benefit\ of\ \$650|pizzica\ pass\ benefits\ of\ \$650|pizzica\ pass\ benefit\ worth\ \$650|pizzica\ pass\ benefits\ worth\ \$650|pizzica\ pass\ benefit\ up\ to\ \$650|pizzica\ pass\ benefits\ up\ to\ \$650|pizzica\ pass\ benefit\ \$650|pizzica\ pass\ benefits\ \$650|pizzica\ pass\ benefit\ of\ \$750|pizzica\ pass\ benefits\ of\ \$750|pizzica\ pass\ benefit\ worth\ \$750|pizzica\ pass\ benefits\ worth\ \$750|pizzica\ pass\ benefit\ up\ to\ \$750|pizzica\ pass\ benefits\ up\ to\ \$750|pizzica\ pass\ benefit\ \$750|pizzica\ pass\ benefits\ \$750|pizzica\ pass\ benefit\ of\ \$850|pizzica\ pass\ benefits\ of\ \$850|pizzica\ pass\ benefit\ worth\ \$850|pizzica\ pass\ benefits\ worth\ \$850|pizzica\ pass\ benefit\ up\ to\ \$850|pizzica\ pass\ benefits\ up\ to\ \$850|pizzica\ pass\ benefit\ \$850|pizzica\ pass\ benefits\ \$850|pizzica\ pass\ benefit\ \(pool\)|pizzica\ pass\ benefits\ \(pool\)|pizzica\ pass\ benefit\ \(court\)|pizzica\ pass\ benefits\ \(court\)|pizzica\ pass\ benefit\ \(field\)|pizzica\ pass\ benefits\ \(field\)|pizzica\ pass\ benefit\ \(track\)|pizzica\ pass\ benefits\ \(track\)|pizzica\ pass\ benefit\ \(rink\)|pizzica\ pass\ benefits\ \(rink\)|pizzica\ pass\ benefit\ \(studio\)|pizzica\ pass\ benefits\ \(studio\)|pizzica\ pass\ benefit"|pizzica\ pass\ benefits"|pizzica\ pass\ benefit'|pizzica\ pass\ benefits'|pizzica\ pass\ benefit\]|pizzica\ pass\ benefits\]|pizzica\ pass\ benefit\}|pizzica\ pass\ benefits\}|pizzica\ pass\ benefit”|pizzica\ pass\ benefits”|pizzica\ pass\ benefit’|pizzica\ pass\ benefits’|pizzica\ pass\ benefit»|pizzica\ pass\ benefits»|employer\ pizzica\ pass\ benefit|employer\ pizzica\ pass\ benefits|pizzica\ pass\ benefit\ paid|pizzica\ pass\ benefits\ paid|pizzica\ pass\ benefit\ quarterly|pizzica\ pass\ benefits\ quarterly|pizzica\ pass\ benefit\ 2x\ a\ month|pizzica\ pass\ benefits\ 2x\ a\ month|pizzica\ pass\ benefit\ 2x\ per\ month|pizzica\ pass\ benefits\ 2x\ per\ month|pizzica\ pass\ benefit\ 2x\ monthly|pizzica\ pass\ benefits\ 2x\ monthly|\-\ pizzica\ pass\ benefit|\-\ pizzica\ pass\ benefits|•\ pizzica\ pass\ benefit|•\ pizzica\ pass\ benefits|·\ pizzica\ pass\ benefit|·\ pizzica\ pass\ benefits|pizzica\ pass\ benefit\ —|pizzica\ pass\ benefits\ —|pizzica\ pass\ benefit\ •|pizzica\ pass\ benefits\ •|pizzica\ pass\ benefit\ \(sauna\)|pizzica\ pass\ benefits\ \(sauna\)|pizzica\ pass\ benefit\ \(spa\)|pizzica\ pass\ benefits\ \(spa\)|pizzica\ pass\ benefit\ sauna|pizzica\ pass\ benefits\ sauna|pizzica\ pass\ benefit\ spa|pizzica\ pass\ benefits\ spa|pizzica\ pass\ benefit\ for\ pets|pizzica\ pass\ benefits\ for\ pets|pizzica\ pass\ benefit\ for\ pet|pizzica\ pass\ benefits\ for\ pet|pizzica\ pass\ benefit\ plus\ perks|pizzica\ pass\ benefits\ plus\ perks|pizzica\ pass\ benefit\ plus\ benefits|pizzica\ pass\ benefits\ plus\ benefits|pizzica\ pass\ benefit\ plus\ extras|pizzica\ pass\ benefits\ plus\ extras|pizzica\ pass\ benefit\ plus\ rewards|pizzica\ pass\ benefits\ plus\ rewards|pizzica\ pass\ benefit\ plus\ bonuses|pizzica\ pass\ benefits\ plus\ bonuses|pizzica\ pass\ benefit\ of\ \$450|pizzica\ pass\ benefits\ of\ \$450|pizzica\ pass\ benefit\ worth\ \$450|pizzica\ pass\ benefits\ worth\ \$450|pizzica\ pass\ benefit\ up\ to\ \$450|pizzica\ pass\ benefits\ up\ to\ \$450|pizzica\ pass\ benefit\ \$450|pizzica\ pass\ benefits\ \$450|pizzica\ pass\ benefit\ of\ \$550|pizzica\ pass\ benefits\ of\ \$550|pizzica\ pass\ benefit\ worth\ \$550|pizzica\ pass\ benefits\ worth\ \$550|pizzica\ pass\ benefit\ up\ to\ \$550|pizzica\ pass\ benefits\ up\ to\ \$550|pizzica\ pass\ benefit\ \$550|pizzica\ pass\ benefits\ \$550|pizzica\ pass\ benefit\ of\ \$350|pizzica\ pass\ benefits\ of\ \$350|pizzica\ pass\ benefit\ worth\ \$350|pizzica\ pass\ benefits\ worth\ \$350|pizzica\ pass\ benefit\ up\ to\ \$350|pizzica\ pass\ benefits\ up\ to\ \$350|pizzica\ pass\ benefit\ \$350|pizzica\ pass\ benefits\ \$350|\$350\ pizzica\ pass\ benefit|\$350\ pizzica\ pass\ benefits|up\ to\ \$350\ pizzica\ pass\ benefit|up\ to\ \$350\ pizzica\ pass\ benefits|pizzica\ pass\ benefit\ of\ \$1050|pizzica\ pass\ benefits\ of\ \$1050|pizzica\ pass\ benefit\ worth\ \$1050|pizzica\ pass\ benefits\ worth\ \$1050|pizzica\ pass\ benefit\ up\ to\ \$1050|pizzica\ pass\ benefits\ up\ to\ \$1050|pizzica\ pass\ benefit\ \$1050|pizzica\ pass\ benefits\ \$1050|\$1050\ pizzica\ pass\ benefit|\$1050\ pizzica\ pass\ benefits|up\ to\ \$1050\ pizzica\ pass\ benefit|up\ to\ \$1050\ pizzica\ pass\ benefits|pizzica\ pass\ benefit\ for\ dogs|pizzica\ pass\ benefits\ for\ dogs|pizzica\ pass\ benefit\ for\ cats|pizzica\ pass\ benefits\ for\ cats|pizzica\ pass\ benefit\ for\ pet\ owners|pizzica\ pass\ benefits\ for\ pet\ owners|pizzica\ pass\ benefit\ \(dogs\)|pizzica\ pass\ benefits\ \(dogs\)|pizzica\ pass\ benefit\ \(cats\)|pizzica\ pass\ benefits\ \(cats\)|pizzica\ pass\ benefit\ 3x\ a\ month|pizzica\ pass\ benefits\ 3x\ a\ month|pizzica\ pass\ benefit\ 3x\ per\ month|pizzica\ pass\ benefits\ 3x\ per\ month|pizzica\ pass\ benefit\ 3x\ monthly|pizzica\ pass\ benefits\ 3x\ monthly|pizzica\ pass\ benefit\ twice\ per\ month|pizzica\ pass\ benefits\ twice\ per\ month|pizzica\ pass\ benefit\ once\ per\ month|pizzica\ pass\ benefits\ once\ per\ month|pizzica\ pass\ benefit\ for\ teams|pizzica\ pass\ benefits\ for\ teams|pizzica\ pass\ benefit\ for\ the\ teams|pizzica\ pass\ benefits\ for\ the\ teams|pizzica\ pass\ benefit\ payment|pizzica\ pass\ benefits\ payment|pizzica\ pass\ benefit\ payments|pizzica\ pass\ benefits\ payments|pizzica\ pass\ benefit\ contribution|pizzica\ pass\ benefits\ contribution|pizzica\ pass\ benefit\ contributions|pizzica\ pass\ benefits\ contributions|pizzica\ pass\ benefit\ program\ \$400|pizzica\ pass\ benefits\ program\ \$400|pizzica\ pass\ benefit\ package\ \$400|pizzica\ pass\ benefits\ package\ \$400|pizzica\ pass\ benefit\ plan\ \$400|pizzica\ pass\ benefits\ plan\ \$400|pizzica\ pass\ benefit\ program\ worth\ \$400|pizzica\ pass\ benefits\ program\ worth\ \$400|pizzica\ pass\ benefit\ package\ worth\ \$400|pizzica\ pass\ benefits\ package\ worth\ \$400|free\ pizzica\ pass\ benefit\ \$400|free\ pizzica\ pass\ benefits\ \$400|pizzica\ pass\ benefit\ for\ staff\?|pizzica\ pass\ benefits\ for\ staff\?|pizzica\ pass\ benefit\ for\ employees\?|pizzica\ pass\ benefits\ for\ employees\?|pizzica\ pass\ benefit\ for\ staff:|pizzica\ pass\ benefits\ for\ staff:|pizzica\ pass\ benefit\ for\ employees:|pizzica\ pass\ benefits\ for\ employees:|pizzica\ pass\ benefit\ for\ team\?|pizzica\ pass\ benefits\ for\ team\?|pizzica\ pass\ benefit\ for\ teams\?|pizzica\ pass\ benefits\ for\ teams\?|pizzica\ pass\ benefits\ for\ directors|pizzica\ pass\ benefits\ on\ joining|the\ pizzica\ pass\ benefits\ for\ employees|pizzica\ pass\ benefits\ package\ provided|pizzica\ pass\ benefits\ for\ gig\ workers|pizzica\ pass\ benefits\ worth\ \$200|pizzica\ pass\ benefits\ program\ on\ site|pizzica\ pass\ benefit\ \$250|pizzica\ pass\ benefit\ for\ ferrets|pizzica\ pass\ benefits\ for\ ferrets|pizzica\ pass\ benefit\ administration|pizzica\ pass\ benefits\ administration|pizzica\ pass\ benefit\ provided\ monthly|pizzica\ pass\ benefits\ provided\ monthly|pizzica\ pass\ benefits\ for\ nurses|pizzica\ pass\ benefits\ for\ drivers|pizzica\ pass\ benefit\ for\ all\ nurses|pizzica\ pass\ benefits\ for\ all\ nurses|pizzica\ pass\ benefit\ of\ \$12345|pizzica\ pass\ benefits\ of\ \$12345|pizzica\ pass\ benefit\ worth\ \$12345|pizzica\ pass\ benefits\ worth\ \$12345|pizzica\ pass\ benefit\ up\ to\ \$12345|pizzica\ pass\ benefits\ up\ to\ \$12345|pizzica\ pass\ benefit\ \$12345|pizzica\ pass\ benefits\ \$12345|\$12345\ pizzica\ pass\ benefit|\$12345\ pizzica\ pass\ benefits|up\ to\ \$12345\ pizzica\ pass\ benefit|up\ to\ \$12345\ pizzica\ pass\ benefits|a\ pizzica\-pass\-benefits|a\ pizzica\-pass\-benefit\ program|a\ pizzica\-pass\-benefits\ program|a\ pizzica\-pass\-benefit\ plan|a\ pizzica\-pass\-benefits\ plan|a\ pizzica\-pass\-benefit\ package|a\ pizzica\-pass\-benefits\ package|the\ pizzica\-pass\-benefit\ program|the\ pizzica\-pass\-benefits\ program|the\ pizzica\-pass\-benefit\ plan|the\ pizzica\-pass\-benefits\ plan|the\ pizzica\-pass\-benefit\ package|the\ pizzica\-pass\-benefits\ package|complimentary\ pizzica\ pass\ benefit\ for\ volunteers|complimentary\ pizzica\ pass\ benefits\ for\ volunteers|complimentary\ pizzica\ pass\ benefit\ for\ dependents|complimentary\ pizzica\ pass\ benefits\ for\ dependents|complimentary\ pizzica\ pass\ benefit\ for\ staff|complimentary\ pizzica\ pass\ benefits\ for\ staff|complimentary\ pizzica\ pass\ benefit\ for\ employees|complimentary\ pizzica\ pass\ benefits\ for\ employees|complimentary\ pizzica\-pass\-benefit|complimentary\ pizzica\-pass\-benefits|yearly\ pizzica\ pass\ benefit\ for\ volunteers|yearly\ pizzica\ pass\ benefits\ for\ volunteers|yearly\ pizzica\ pass\ benefit\ for\ dependents|yearly\ pizzica\ pass\ benefits\ for\ dependents|yearly\ pizzica\ pass\ benefit\ for\ staff|yearly\ pizzica\ pass\ benefits\ for\ staff|yearly\ pizzica\ pass\ benefit\ for\ employees|yearly\ pizzica\ pass\ benefits\ for\ employees|yearly\ pizzica\-pass\-benefit|yearly\ pizzica\-pass\-benefits|pizzica\ pass\ benefit\ for\ all\ volunteers|pizzica\ pass\ benefits\ for\ all\ volunteers|pizzica\ pass\ benefit\ for\ all\ dependents|pizzica\ pass\ benefits\ for\ all\ dependents|pizzica\ pass\ benefit\ program\ for\ volunteers|pizzica\ pass\ benefits\ program\ for\ volunteers|pizzica\ pass\ benefit\ program\ for\ dependents|pizzica\ pass\ benefits\ program\ for\ dependents|pizzica\ pass\ benefit\ plan\ for\ volunteers|pizzica\ pass\ benefits\ plan\ for\ volunteers|pizzica\ pass\ benefit\ plan\ for\ dependents|pizzica\ pass\ benefits\ plan\ for\ dependents|the\ pizzica\ pass\-benefit|free\ pizzica\-pass\-benefit|free\ pizzica\-pass\-benefits|monthly\ pizzica\-pass\-benefit|monthly\ pizzica\-pass\-benefits|our\ pizzica\-pass\-benefit|our\ pizzica\-pass\-benefits|your\ pizzica\-pass\-benefit|your\ pizzica\-pass\-benefits|with\ pizzica\-pass\-benefit|with\ pizzica\-pass\-benefits|includes\ pizzica\-pass\-benefit|includes\ pizzica\-pass\-benefits|includes\ a\ pizzica\-pass\-benefit|includes\ a\ pizzica\-pass\-benefits|includes\ the\ pizzica\-pass\-benefit|includes\ the\ pizzica\-pass\-benefits|with\ a\ pizzica\-pass\-benefit|with\ a\ pizzica\-pass\-benefits|with\ the\ pizzica\-pass\-benefit|with\ the\ pizzica\-pass\-benefits|free\ pizzica\ pass\-benefit|free\ pizzica\ pass\-benefits|monthly\ pizzica\ pass\-benefit|monthly\ pizzica\ pass\-benefits|our\ pizzica\ pass\-benefit|our\ pizzica\ pass\-benefits|pizzica\-pass\-benefit\ program|pizzica\-pass\-benefits\ program|free\ pizzica\-pass\-benefit\ program|monthly\ pizzica\-pass\-benefit\ program|pizzica\-pass\-benefit\ plan|pizzica\-pass\-benefits\ plan|free\ pizzica\-pass\-benefit\ plan|monthly\ pizzica\-pass\-benefit\ plan|pizzica\-pass\-benefit\ package|pizzica\-pass\-benefits\ package|free\ pizzica\-pass\-benefit\ package|monthly\ pizzica\-pass\-benefit\ package|\(pizzica\-pass\-benefit\)|\(pizzica\-pass\-benefits\)|\(pizzica\ pass\ benefits\)|\(pizzica\-pass\ benefit\)|\(pizzica\-pass\ benefits\)|pizzica\-pass\-benefit\.\.\.|pizzica\-pass\-benefits\.\.\.|excellent\ pizzica\ pass\ benefit|excellent\ pizzica\ pass\ benefits|excellent\ pizzica\-pass\-benefit|excellent\ pizzica\-pass\-benefits|generous\ pizzica\-pass\-benefit|generous\ pizzica\-pass\-benefits|a\ generous\ pizzica\ pass\ benefit|a\ generous\ pizzica\ pass\ benefits|a\ generous\ pizzica\-pass\-benefit|a\ generous\ pizzica\-pass\-benefits|the\ generous\ pizzica\ pass\ benefit|the\ generous\ pizzica\ pass\ benefits|the\ generous\ pizzica\-pass\-benefit|the\ generous\ pizzica\-pass\-benefits|great\ pizzica\-pass\-benefit|great\ pizzica\-pass\-benefits|fantastic\ pizzica\ pass\ benefit|fantastic\ pizzica\ pass\ benefits|fantastic\ pizzica\-pass\-benefit|fantastic\ pizzica\-pass\-benefits|amazing\ pizzica\-pass\-benefit|amazing\ pizzica\-pass\-benefits|superb\ pizzica\ pass\ benefit|superb\ pizzica\ pass\ benefits|superb\ pizzica\-pass\-benefit|superb\ pizzica\-pass\-benefits|outstanding\ pizzica\-pass\-benefit|outstanding\ pizzica\-pass\-benefits|incredible\ pizzica\ pass\ benefit|incredible\ pizzica\ pass\ benefits|incredible\ pizzica\-pass\-benefit|incredible\ pizzica\-pass\-benefits|pizzica\ pass\ benefit\ provided\ to\ staff|pizzica\ pass\ benefits\ provided\ to\ staff|pizzica\ pass\ benefit\ provided\ to\ employees|pizzica\ pass\ benefits\ provided\ to\ employees|pizzica\ pass\ benefit\ provided\ to\ all\ staff|pizzica\ pass\ benefits\ provided\ to\ all\ staff|pizzica\ pass\ benefit\ provided\ to\ all\ employees|pizzica\ pass\ benefits\ provided\ to\ all\ employees|pizzica\ pass\ benefit\ on\ offer|pizzica\ pass\ benefits\ on\ offer|pizzica\ pass\ benefit\ after\ 30\ days|pizzica\ pass\ benefits\ after\ 30\ days|pizzica\ pass\ benefit\ after\ 60\ days|pizzica\ pass\ benefits\ after\ 60\ days|pizzica\ pass\ benefit\ after\ 90\ days|pizzica\ pass\ benefits\ after\ 90\ days|pizzica\ pass\ benefit\ after\ 3\ months|pizzica\ pass\ benefits\ after\ 3\ months|pizzica\ pass\ benefit\ after\ six\ months|pizzica\ pass\ benefits\ after\ six\ months|pizzica\ pass\ benefits\ worth\ \$500|pizzica\ pass\ benefits\ worth\ \$100|pizzica\ pass\ benefit\ valued\ at\ \$500|pizzica\ pass\ benefits\ valued\ at\ \$500|pizzica\ pass\ benefit\ worth\ 500|pizzica\ pass\ benefits\ worth\ 500|pizzica\ pass\ benefit\ worth\ 500\ dollars|pizzica\ pass\ benefits\ worth\ 500\ dollars|a\ pizzica\ pass\ benefit\ on\ offer|the\ pizzica\ pass\ benefit\ on\ offer|pizzica﻿pass﻿benefit|pizzica﻿pass﻿benefits|pizzica\ pass﻿benefit|pizzica\ pass﻿benefits|pizzica﻿pass\ benefit|plus\ a\ pizzica\ pass\ benefit|plus\ a\ pizzica\ pass\ benefits|plus\ a\ pizzica\-pass\-benefit|plus\ a\ pizzica\-pass\-benefits|also\ a\ pizzica\ pass\ benefit|also\ a\ pizzica\ pass\ benefits|also\ a\ pizzica\-pass\-benefit|also\ a\ pizzica\-pass\-benefits|plus\ the\ pizzica\ pass\ benefit|plus\ the\ pizzica\ pass\ benefits|plus\ the\ pizzica\-pass\-benefit|plus\ the\ pizzica\-pass\-benefits|also\ the\ pizzica\ pass\ benefit|also\ the\ pizzica\ pass\ benefits|also\ the\ pizzica\-pass\-benefit|also\ the\ pizzica\-pass\-benefits|plus\ pizzica\-pass\-benefit|plus\ pizzica\-pass\-benefits|also\ pizzica\-pass\-benefit|also\ pizzica\-pass\-benefits|pizzica\ pass\ benefit\ worth\ up\ to\ \$500|pizzica\ pass\ benefits\ worth\ up\ to\ \$500|pizzica\ pass\ benefit\ worth\ up\ to\ \$100|pizzica\ pass\ benefits\ worth\ up\ to\ \$100|pizzica\ pass\ benefit\ worth\ up\ to\ \$250|pizzica\ pass\ benefits\ worth\ up\ to\ \$250|pizzica\ pass\ benefit\ worth\ up\ to\ \$1000|pizzica\ pass\ benefits\ worth\ up\ to\ \$1000|pizzica\ pass\ benefit\ worth\ up\ to\ 500\ dollars|pizzica\ pass\ benefits\ worth\ up\ to\ 500\ dollars|pizzica\ pass\ benefit\ on\ offer\ now|pizzica\ pass\ benefits\ on\ offer\ now|pizzica\ pass\ benefit\ after\ three\ months|pizzica\ pass\ benefits\ after\ three\ months|pizzica\ pass\ benefit\ after\ 6\ months|pizzica\ pass\ benefits\ after\ 6\ months|pizzica\ pass\ benefit\ after\ one\ year|pizzica\ pass\ benefits\ after\ one\ year|pizzica\ pass\ benefit\ after\ 1\ year|pizzica\ pass\ benefits\ after\ 1\ year|pizzica\ pass\ benefit\ after\ 12\ months|pizzica\ pass\ benefits\ after\ 12\ months|pizzica\ pass\ benefit\ from\ day\ 1|pizzica\ pass\ benefits\ from\ day\ 1|pizzica\ pass\ benefit\ starting\ day\ one|pizzica\ pass\ benefits\ starting\ day\ one|pizzica\ pass\ benefit\ after\ 90\ days\ of\ employment|pizzica\ pass\ benefits\ after\ 90\ days\ of\ employment|pizzica\ pass\ benefit\ provided\ to\ all\ team\ members|pizzica\ pass\ benefits\ provided\ to\ all\ team\ members|pizzica\ pass\ benefits\ for\ all\ team\ members|a\ pizzica\ pass\ benefit\ worth\ \$500|the\ pizzica\ pass\ benefit\ worth\ \$500|a\ pizzica\ pass\ benefits\ on\ offer|the\ pizzica\ pass\ benefits\ on\ offer|a\ pizzica\ pass\ benefit\ on\ offer\ now|the\ pizzica\ pass\ benefit\ on\ offer\ now|plus\ a\ pizzica\ pass\ benefit\ program|also\ a\ pizzica\ pass\ benefit\ program|pizzica\ pass\ benefit\ program\ on\ offer|pizzica\ pass\ benefits\ program\ on\ offer|pizzica\ pass\ benefit\ perk\ on\ offer|pizzica\ pass\ benefits\ perk\ on\ offer|pizzica\ pass\ benefit\ etc|pizzica\ pass\ benefits\ etc|pizzica\ pass\ benefit\ etc\.|pizzica\ pass\ benefits\ etc\.|pizzica\ pass\ benefit\ provided!|pizzica\ pass\ benefits\ provided!|pizzica\ pass\ benefit\ as\ standard|pizzica\ pass\ benefits\ as\ standard|pizzica\ pass\ benefit\ included\ now|pizzica\ pass\ benefits\ included\ now|pizzica\ pass\ benefit\ included\ daily|pizzica\ pass\ benefits\ included\ daily|pizzica\ pass\ benefit\ included\ weekly|pizzica\ pass\ benefits\ included\ weekly|pizzica\ pass\ benefit\ included\ monthly|pizzica\ pass\ benefits\ included\ monthly|pizzica\ pass\ benefit\ included\ today|pizzica\ pass\ benefits\ included\ today|pizzica\ pass\ benefit\ provided\ now|pizzica\ pass\ benefits\ provided\ now|pizzica\ pass\ benefit\ provided\ daily|pizzica\ pass\ benefits\ provided\ daily|pizzica\ pass\ benefit\ provided\ today|pizzica\ pass\ benefits\ provided\ today|a\ pizzica\ pass\ benefit!|a\ pizzica\ pass\ benefits!|the\ pizzica\ pass\ benefit!|a\ pizzica\ pass\ benefit\ included\ now|the\ pizzica\ pass\ benefit\ included\ now|a\ pizzica\ pass\ benefit\ etc|the\ pizzica\ pass\ benefit\ etc|pizzica\-pass\-benefit\ etc|pizzica\-pass\-benefits\ etc|pizzica\-pass\-benefit\ included\ now|pizzica\-pass\-benefits\ included\ now|pizzica\ pass\ benefit\ upon\ hire|pizzica\ pass\ benefits\ upon\ hire|pizzica\ pass\ benefit\ on\ hire|pizzica\ pass\ benefits\ on\ hire|pizzica\ pass\ benefit\ at\ hire|pizzica\ pass\ benefits\ at\ hire|pizzica\ pass\ benefit\ upon\ hiring|pizzica\ pass\ benefits\ upon\ hiring|pizzica\ pass\ benefit\ when\ hired|pizzica\ pass\ benefits\ when\ hired|pizzica\ pass\ benefit\ after\ hiring|pizzica\ pass\ benefits\ after\ hiring|pizzica\ pass\ benefit\ upon\ starting|pizzica\ pass\ benefits\ upon\ starting|pizzica\ pass\ benefit\ on\ starting|pizzica\ pass\ benefits\ on\ starting|pizzica\ pass\ benefit\ upon\ joining\ us|pizzica\ pass\ benefits\ upon\ joining\ us|pizzica\ pass\ benefit\ upon\ employment|pizzica\ pass\ benefits\ upon\ employment|pizzica\ pass\ benefit\ on\ employment|pizzica\ pass\ benefits\ on\ employment|pizzica\ pass\ benefit\ from\ hire|pizzica\ pass\ benefits\ from\ hire|pizzica\ pass\ benefit\ upon\ onboarding|pizzica\ pass\ benefits\ upon\ onboarding|pizzica\ pass\ benefit\ after\ onboarding|pizzica\ pass\ benefits\ after\ onboarding|pizzica\ pass\ benefit\ upon\ acceptance|pizzica\ pass\ benefits\ upon\ acceptance|pizzica\ pass\ benefit\ on\ acceptance|pizzica\ pass\ benefits\ on\ acceptance|a\ pizzica\ pass\ benefit\ upon\ hire|the\ pizzica\ pass\ benefit\ upon\ hire|pizzica\-pass\-benefit\ upon\ hire|pizzica\-pass\-benefits\ upon\ hire|pizzica\ pass\ benefit\ effective\ immediately|pizzica\ pass\ benefits\ effective\ immediately|pizzica\ pass\ benefit\ effective\ on\ hire|pizzica\ pass\ benefits\ effective\ on\ hire|pizzica\ pass\ benefit\ effective\ upon\ hire|pizzica\ pass\ benefits\ effective\ upon\ hire|pizzica\ pass\ benefit\ starting\ immediately|pizzica\ pass\ benefits\ starting\ immediately|pizzica\ pass\ benefit\ available\ immediately|pizzica\ pass\ benefits\ available\ immediately|pizzica\ pass\ benefit\ from\ the\ start|pizzica\ pass\ benefits\ from\ the\ start|pizzica\ pass\ benefit\ right\ away|pizzica\ pass\ benefits\ right\ away|pizzica\ pass\ benefit\ on\ day\ one|pizzica\ pass\ benefits\ on\ day\ one|pizzica\ pass\ benefit\ from\ your\ first\ day|pizzica\ pass\ benefits\ from\ your\ first\ day|pizzica\ pass\ benefit\ on\ your\ first\ day|pizzica\ pass\ benefits\ on\ your\ first\ day|pizzica\ pass\ benefit\ from\ your\ start\ date|pizzica\ pass\ benefits\ from\ your\ start\ date|pizzica\ pass\ benefit\ on\ your\ start\ date|pizzica\ pass\ benefits\ on\ your\ start\ date|pizzica\ pass\ benefit\ upon\ your\ start\ date|pizzica\ pass\ benefits\ upon\ your\ start\ date|pizzica\ pass\ benefit\ effective\ day\ one|pizzica\ pass\ benefits\ effective\ day\ one|pizzica\ pass\ benefit\ starting\ day\ 1|pizzica\ pass\ benefits\ starting\ day\ 1|pizzica\ pass\ benefit\ from\ the\ first\ day|pizzica\ pass\ benefits\ from\ the\ first\ day|a\ pizzica\ pass\ benefit\ effective\ immediately|the\ pizzica\ pass\ benefit\ effective\ immediately|pizzica\-pass\-benefit\ effective\ immediately|pizzica\-pass\-benefits\ effective\ immediately|pizzica\ pass\ benefit\ on\ request|pizzica\ pass\ benefits\ on\ request|pizzica\ pass\ benefit\ upon\ request|pizzica\ pass\ benefits\ upon\ request|pizzica\ pass\ benefit\ by\ request|pizzica\ pass\ benefits\ by\ request|pizzica\ pass\ benefit\ available\ on\ request|pizzica\ pass\ benefits\ available\ on\ request|pizzica\ pass\ benefit\ available\ upon\ request|pizzica\ pass\ benefits\ available\ upon\ request|pizzica\ pass\ benefit\ on\ demand|pizzica\ pass\ benefits\ on\ demand|pizzica\ pass\ benefit\ upon\ demand|pizzica\ pass\ benefits\ upon\ demand|pizzica\ pass\ benefit\ by\ demand|pizzica\ pass\ benefits\ by\ demand|pizzica\ pass\ benefit\ available\ on\ demand|pizzica\ pass\ benefits\ available\ on\ demand|pizzica\ pass\ benefit\ when\ requested|pizzica\ pass\ benefits\ when\ requested|pizzica\ pass\ benefit\ if\ requested|pizzica\ pass\ benefits\ if\ requested|pizzica\ pass\ benefit\ as\ requested|pizzica\ pass\ benefits\ as\ requested|pizzica\ pass\ benefit\ on\ application|pizzica\ pass\ benefits\ on\ application|pizzica\ pass\ benefit\ upon\ application|pizzica\ pass\ benefits\ upon\ application|pizzica\ pass\ benefit\ by\ application|pizzica\ pass\ benefits\ by\ application|pizzica\ pass\ benefit\ when\ you\ apply|pizzica\ pass\ benefits\ when\ you\ apply|a\ pizzica\ pass\ benefit\ on\ request|the\ pizzica\ pass\ benefit\ on\ request|pizzica\-pass\-benefit\ on\ request|pizzica\-pass\-benefits\ on\ request|pizzica\ pass\ benefit\ tax\-free|pizzica\ pass\ benefits\ tax\-free|pizzica\ pass\ benefit\ tax\ free|pizzica\ pass\ benefits\ tax\ free|pizzica\ pass\ benefit\ pre\-tax|pizzica\ pass\ benefits\ pre\-tax|pizzica\ pass\ benefit\ post\-tax|pizzica\ pass\ benefits\ post\-tax|pizzica\ pass\ benefit\ after\ tax|pizzica\ pass\ benefits\ after\ tax|pizzica\ pass\ benefit\ before\ tax|pizzica\ pass\ benefits\ before\ tax|pizzica\ pass\ benefit\ tax\ exempt|pizzica\ pass\ benefits\ tax\ exempt|pizzica\ pass\ benefit\ tax\-exempt|pizzica\ pass\ benefits\ tax\-exempt|pizzica\ pass\ benefit\ grossed\ up|pizzica\ pass\ benefits\ grossed\ up|pizzica\ pass\ benefit\ net\ of\ tax|pizzica\ pass\ benefits\ net\ of\ tax|pizzica\ pass\ benefit\ tax\ advantaged|pizzica\ pass\ benefits\ tax\ advantaged|pizzica\ pass\ benefit\ tax\-advantaged|pizzica\ pass\ benefits\ tax\-advantaged|pizzica\ pass\ benefit\ with\ tax\ relief|pizzica\ pass\ benefits\ with\ tax\ relief|pizzica\ pass\ benefit\ including\ tax\ relief|pizzica\ pass\ benefits\ including\ tax\ relief|pizzica\ pass\ benefit\ tax\ deductible|pizzica\ pass\ benefits\ tax\ deductible|pizzica\ pass\ benefit\ tax\-deductible|pizzica\ pass\ benefits\ tax\-deductible|a\ pizzica\ pass\ benefit\ tax\-free|the\ pizzica\ pass\ benefit\ tax\-free|pizzica\-pass\-benefit\ tax\-free|pizzica\-pass\-benefits\ tax\-free|pizzica\ pass\ benefit\ paid\ in\ cash|pizzica\ pass\ benefits\ paid\ in\ cash|pizzica\ pass\ benefit\ paid\ by\ card|pizzica\ pass\ benefits\ paid\ by\ card|pizzica\ pass\ benefit\ paid\ via\ payroll|pizzica\ pass\ benefits\ paid\ via\ payroll|pizzica\ pass\ benefit\ in\ cash|pizzica\ pass\ benefits\ in\ cash|pizzica\ pass\ benefit\ by\ cheque|pizzica\ pass\ benefits\ by\ cheque|pizzica\ pass\ benefit\ by\ check|pizzica\ pass\ benefits\ by\ check|pizzica\ pass\ benefit\ via\ bank\ transfer|pizzica\ pass\ benefits\ via\ bank\ transfer|pizzica\ pass\ benefit\ by\ bank\ transfer|pizzica\ pass\ benefits\ by\ bank\ transfer|pizzica\ pass\ benefit\ direct\ deposit|pizzica\ pass\ benefits\ direct\ deposit|pizzica\ pass\ benefit\ in\ advance|pizzica\ pass\ benefits\ in\ advance|pizzica\ pass\ benefit\ in\ arrears|pizzica\ pass\ benefits\ in\ arrears|pizzica\ pass\ benefit\ upfront|pizzica\ pass\ benefits\ upfront|pizzica\ pass\ benefit\ on\ payday|pizzica\ pass\ benefits\ on\ payday|pizzica\ pass\ benefit\ paid\ monthly|pizzica\ pass\ benefits\ paid\ monthly|pizzica\ pass\ benefit\ paid\ weekly|pizzica\ pass\ benefits\ paid\ weekly|pizzica\ pass\ benefit\ paid\ annually|pizzica\ pass\ benefits\ paid\ annually|a\ pizzica\ pass\ benefit\ paid\ in\ cash|the\ pizzica\ pass\ benefit\ paid\ in\ cash|pizzica\-pass\-benefit\ paid\ in\ cash|pizzica\-pass\-benefits\ paid\ in\ cash|pizzica\ pass\ benefit\ subject\ to\ approval|pizzica\ pass\ benefits\ subject\ to\ approval|pizzica\ pass\ benefit\ upon\ approval|pizzica\ pass\ benefits\ upon\ approval|pizzica\ pass\ benefit\ after\ approval|pizzica\ pass\ benefits\ after\ approval|pizzica\ pass\ benefit\ with\ manager\ approval|pizzica\ pass\ benefits\ with\ manager\ approval|pizzica\ pass\ benefit\ subject\ to\ eligibility|pizzica\ pass\ benefits\ subject\ to\ eligibility|pizzica\ pass\ benefit\ if\ eligible|pizzica\ pass\ benefits\ if\ eligible|pizzica\ pass\ benefit\ when\ eligible|pizzica\ pass\ benefits\ when\ eligible|pizzica\ pass\ benefit\ for\ eligible\ employees|pizzica\ pass\ benefits\ for\ eligible\ employees|pizzica\ pass\ benefit\ for\ eligible\ staff|pizzica\ pass\ benefits\ for\ eligible\ staff|pizzica\ pass\ benefit\ while\ supplies\ last|pizzica\ pass\ benefits\ while\ supplies\ last|pizzica\ pass\ benefit\ limited\ availability|pizzica\ pass\ benefits\ limited\ availability|pizzica\ pass\ benefit\ first\ come\ first\ served|pizzica\ pass\ benefits\ first\ come\ first\ served|pizzica\ pass\ benefit\ subject\ to\ change|pizzica\ pass\ benefits\ subject\ to\ change|pizzica\ pass\ benefit\ may\ change|pizzica\ pass\ benefits\ may\ change|pizzica\ pass\ benefit\ at\ company\ discretion|pizzica\ pass\ benefits\ at\ company\ discretion|pizzica\ pass\ benefit\ with\ approval|pizzica\ pass\ benefits\ with\ approval|a\ pizzica\ pass\ benefit\ subject\ to\ approval|the\ pizzica\ pass\ benefit\ subject\ to\ approval|pizzica\-pass\-benefit\ subject\ to\ approval|pizzica\-pass\-benefits\ subject\ to\ approval|pizzica\ pass\ benefit\ via\ payroll|pizzica\ pass\ benefits\ via\ payroll|pizzica\ pass\ benefit\ through\ payroll|pizzica\ pass\ benefits\ through\ payroll|pizzica\ pass\ benefit\ enrollment|pizzica\ pass\ benefits\ enrollment|pizzica\ pass\ benefit\ enrolment|pizzica\ pass\ benefits\ enrolment|pizzica\ pass\ benefit\ for\ households|pizzica\ pass\ benefits\ for\ households|pizzica\ pass\ benefit\ \(hybrid\)|pizzica\ pass\ benefits\ \(hybrid\)|pizzica\ pass\ benefits\ \(remote\)|pizzica\ pass\ benefit\ \(onsite\)|pizzica\ pass\ benefits\ \(onsite\)|pizzica\ pass\ benefit\ payroll\ deduction|pizzica\ pass\ benefits\ payroll\ deduction|competitive\ pizzica\ pass\ benefit|competitive\ pizzica\ pass\ benefits|a\ competitive\ pizzica\ pass\ benefit|the\ competitive\ pizzica\ pass\ benefit|pizzica\-pass\-benefit\ via\ payroll|pizzica\-pass\-benefits\ via\ payroll|pizzica\-pass\-benefit\ enrollment|pizzica\-pass\-benefits\ enrollment|competitive\ pizzica\-pass\-benefit|competitive\ pizzica\-pass\-benefits|pizzica\ pass\ benefit\ via\ direct\ deposit|pizzica\ pass\ benefits\ via\ direct\ deposit|pizzica\ pass\ benefit\ through\ direct\ deposit|pizzica\ pass\ benefits\ through\ direct\ deposit|pizzica\ pass\ benefit\ upon\ enrollment|pizzica\ pass\ benefits\ upon\ enrollment|pizzica\ pass\ benefit\ on\ enrollment|pizzica\ pass\ benefits\ on\ enrollment|pizzica\ pass\ benefit\ \(full\-time\)|pizzica\ pass\ benefits\ \(full\-time\)|pizzica\ pass\ benefit\ \(part\-time\)|pizzica\ pass\ benefits\ \(part\-time\)|an\ excellent\ pizzica\ pass\ benefit|the\ excellent\ pizzica\ pass\ benefit|pizzica\-pass\-benefit\ via\ direct\ deposit|pizzica\-pass\-benefits\ via\ direct\ deposit|pizzica\-pass\-benefit\ upon\ enrollment|pizzica\-pass\-benefits\ upon\ enrollment)[.!)]?$/.test(x));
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
