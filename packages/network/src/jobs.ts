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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hornpipe\ credit\ benefit|hornpipe\ credit\ benefit\ program|hornpipe\ credit\ provided\ benefit|hornpipe\ credit\ allowance\ benefit|hornpipe\ credit\ stipend\ benefit|hornpipe\ credit\ coverage\ benefit|hornpipe\ credit\ perk\ benefit\ program|hornpipe\ credit\ access\ benefit\ program|hornpipe\ credit\ benefit\ provided|employee\ hornpipe\ credit\ benefit|hornpipe\ credit\ benefit\ program\ provided|hornpipe\ credit\ benefits|hornpipe\ credit\ benefit\ included|hornpipe\ credit\ benefit\ package|includes\ hornpipe\ credit\ benefit|free\ hornpipe\ credit\ benefit|hornpipe\ credit\ benefit\-program|hornpipe\-credit\ benefit\-program|hornpipe\ credit\ benefit\ plan|hornpipe\ credit\ benefit\ offered|hornpipe\ credit\ benefits\ program|hornpipe\ credit\-benefit|hornpipe\-credit\ benefit|hornpipe\-credit\-benefit|hornpipe\ credit\-benefit\ program|hornpipe\ credit\ benefits\ package|employee\ hornpipe\ credit\ benefits|hornpipe\ credit\ benefits\ included|hornpipe\-credit\ benefits|hornpipe\ credit\ benefits\ plan|hornpipe\ credit\ benefits\ offered|includes\ hornpipe\ credit\ benefits|free\ hornpipe\ credit\ benefits|a\ hornpipe\ credit\ benefit|the\ hornpipe\ credit\ benefit|\(hornpipe\ credit\ benefit\)|hornpipe\ credit\ benefit\?|hornpipe\ credit\ benefit:|hornpipe–credit\ benefit|a\ hornpipe\ credit\ benefits|the\ hornpipe\ credit\ benefits|free\ hornpipe\ credit\ benefits\ program|includes\ hornpipe\ credit\ benefit\ program|free\ hornpipe\ credit\ benefit\ program|hornpipe\ credit\ benefit\ available|hornpipe\ credit\ benefits\ available|our\ hornpipe\ credit\ benefit|with\ hornpipe\ credit\ benefit|hornpipe\ credit–benefit|hornpipe\ credit\ benefit\ for\ employees|hornpipe\ credit\ benefits\ for\ employees|hornpipe\ credit\ benefit\ for\ staff|hornpipe\ credit\ benefits\ for\ staff|hornpipe\ credit\ benefit\ for\ all\ staff|hornpipe\ credit\ benefits\ for\ all\ staff|hornpipe—credit\ benefit|hornpipe\ credit—benefit|hornpipe—credit\ benefits|hornpipe\ credit—benefits|hornpipe–credit\ benefits|hornpipe\ credit–benefits|hornpipe\ credit\-benefits|hornpipe\-credit\-benefits|hornpipe\ credit\-benefits\ program|hornpipe\-credit\ benefits\ program|hornpipe\ credit\ benefit\ for\ all\ employees|hornpipe\ credit\ benefits\ for\ all\ employees|hornpipe\-credit\ benefit\ program|hornpipe\-credit\ benefit\ plan|hornpipe\-credit\ benefits\ plan|hornpipe\ credit\ benefit\ programs|hornpipe\ credit\ benefits\ programs|hornpipe\ credit\ benefits\-program|hornpipe–credit\ benefit\ program|hornpipe—credit\ benefit\ program|a\ hornpipe\ credit\ benefit\ program|the\ hornpipe\ credit\ benefit\ program|a\ hornpipe\ credit\ benefits\ program|hornpipe–credit–benefit|hornpipe–credit–benefits|hornpipe—credit—benefit|hornpipe\ credit\ benefit\ for\ team|hornpipe\ credit\ benefits\ for\ team|hornpipe\ credit\ benefit\ for\ the\ team|hornpipe\ credit\ benefits\ for\ the\ team|including\ hornpipe\ credit\ benefit|including\ hornpipe\ credit\ benefits|includes\ a\ hornpipe\ credit\ benefit|includes\ the\ hornpipe\ credit\ benefit|including\ a\ hornpipe\ credit\ benefit|including\ the\ hornpipe\ credit\ benefit|your\ hornpipe\ credit\ benefit|hornpipe\ credit\ benefit\ packages|hornpipe\ credit\ benefit\ plans|hornpipe\ credit\ benefits\ packages|hornpipe\ credit\ benefits\ plans|hornpipe\ credit\ benefit\ for\ everyone|hornpipe\ credit\ benefits\ for\ everyone|hornpipe\ credit\ benefit\ for\ members|hornpipe\ credit\ benefit\ for\ workers|hornpipe—credit—benefits|hornpipe\ credit\ benefit\ for\ team\ members|hornpipe\ credit\ benefit\ for\ colleagues|hornpipe\ credit\ benefits\ for\ colleagues|hornpipe\ credit\ benefit\ for\ teammates|hornpipe\ credit\ benefits\ for\ teammates|hornpipe\ credit\ benefits\ for\ workers|hornpipe\ credit\ benefit\ for\ all\ workers|hornpipe\ credit\ benefit\ for\ personnel|hornpipe\ credit\ benefits\ for\ personnel|hornpipe\ credit\ benefits\ for\ all\ workers|hornpipe\ credit\ benefits\ for\ all\ members|hornpipe\ credit\ benefit\ for\ all\ members|hornpipe\ credit\ benefit\ program\ for\ employees|hornpipe\ credit\ benefits\ program\ for\ employees|hornpipe\ credit\ benefit\ plan\ for\ staff|hornpipe\ credit\ benefits\ plan\ for\ staff|hornpipe\ credit\ benefit\ program\ for\ staff|hornpipe\ credit\ benefit\ plan\ for\ employees|hornpipe\ credit\ benefits\ program\ for\ staff|hornpipe\ credit\ benefits\ plan\ for\ employees|hornpipe\ credit\ benefit\ for\ our\ staff|hornpipe\ credit\ benefits\ for\ our\ staff|hornpipe\ credit\ benefit\ for\ our\ team|hornpipe\ credit\ benefits\ for\ our\ team|hornpipe\ credit\ benefit\ for\ our\ employees|employee\ hornpipe\ credit\ benefit\ program|employee\ hornpipe\ credit\ benefits\ program|employee\ hornpipe\ credit\ benefit\ plan|employees\ hornpipe\ credit\ benefit\ program|staff\ hornpipe\ credit\ benefit\ program|monthly\ hornpipe\ credit\ benefit|monthly\ hornpipe\ credit\ benefits|monthly\ hornpipe\ credit\ benefit\ program|monthly\ hornpipe\ credit\ benefits\ program|monthly\ hornpipe\ credit\ benefit\ plan|monthly\ hornpipe\ credit\ benefits\ plan|free\ hornpipe\ credit\ benefit\ plan|free\ hornpipe\ credit\ benefits\ plan|hornpipe\ credit\ benefit\ plan\ provided|hornpipe\ credit\ benefits\ plan\ provided|hornpipe\ credit\ benefit\ package\ provided|our\ hornpipe\ credit\ benefits|hornpipe\-credit\ benefit\ for\ staff|hornpipe\-credit\ benefits\ for\ staff|hornpipe\-credit\ benefit\ for\ employees|hornpipe\-credit\ benefit\ for\ team|hornpipe\-credit\ benefit\ for\ all\ employees|hornpipe\-credit\ benefit\ for\ all\ staff|hornpipe\ credit\ benefit\ for\ contractors|hornpipe\ credit\ benefits\ for\ contractors|hornpipe\ credit\ benefit\ scheme|hornpipe\ credit\ benefits\ scheme|a\ hornpipe\-credit\-benefit|a\ hornpipe\-credit\ benefit|a\ hornpipe\ credit\-benefit|the\ hornpipe\-credit\-benefit|the\ hornpipe\-credit\ benefits|the\ hornpipe\ credit\-benefits|the\ hornpipe\-credit\-benefits|hornpipe\-credit\ benefits\ programs|hornpipe\-credit\-benefits\ programs|hornpipe\ credit\-benefits\ programs|annual\ hornpipe\ credit\ benefit|annual\ hornpipe\ credit\ benefits|annual\ hornpipe\ credit\ benefit\ program|annual\ hornpipe\ credit\ benefit\ plan|hornpipe\ credit\ benefit\ for\ interns|hornpipe\ credit\ benefits\ for\ interns|hornpipe\ credit\ benefit\ program\ for\ interns|generous\ hornpipe\ credit\ benefit|generous\ hornpipe\ credit\ benefits|hornpipe\ credit\ benefit\ for\ you|hornpipe\ credit\ benefits\ for\ you|with\ a\ hornpipe\ credit\ benefit|with\ a\ hornpipe\ credit\ benefits|hornpipe\ credit\ benefit\ program\ for\ team|hornpipe\ credit\ benefits\ program\ for\ team|hornpipe\ credit\ benefit\ plan\ for\ team|hornpipe\ credit\ benefits\ plan\ for\ team|hornpipe\ credit\ benefit\ program\ for\ the\ team|hornpipe\ credit\ benefit\ plan\ for\ the\ team|hornpipe\ credit\ benefit\ program\ for\ our\ team|hornpipe\ credit\ benefit\ plan\ for\ our\ team|hornpipe\ credit\ benefit\ package\ for\ team|hornpipe\ credit\ benefits\ package\ for\ team|hornpipe\ credit\ benefit\ programs\ for\ team|hornpipe\ credit\ benefit\ plans\ for\ team|hornpipe\ credit\ benefit\ for\ new\ hires|hornpipe\ credit\ benefits\ for\ new\ hires|hornpipe\ credit\ benefit\ program\ for\ new\ hires|quarterly\ hornpipe\ credit\ benefit|quarterly\ hornpipe\ credit\ benefits|quarterly\ hornpipe\ credit\ benefit\ program|quarterly\ hornpipe\ credit\ benefit\ plan|hornpipe\ credits\ benefit|hornpipe\ credits\ benefits|hornpipe\ credit\ benefit\ monthly|hornpipe\ credit\ benefits\ monthly|wellness\ hornpipe\ credit\ benefit|hornpipe\ credit\ benefit\.\.\.|hornpipe\ credit\ benefit\ program\ for\ all\ employees|hornpipe\ credit\ benefit\ plan\ for\ all\ staff|hornpipe\ credit\ benefit\ package\ for\ employees|hornpipe\ credit\ benefit\ program\ for\ contractors|hornpipe\ credit\ benefit\ scheme\ for\ employees|hornpipe\ credit\ benefit\ for\ all\ team\ members|hornpipe\ credit\ benefit\ available\ for\ employees|hornpipe\ credit\ benefit\ included\ for\ staff|hornpipe\ credit\ benefit\ stipend|hornpipe\ credit\ benefit\ of\ \$100|hornpipe\ credit\ benefits\ program\ for\ all\ employees|hornpipe\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ hornpipe\ credit\ benefit|free\ monthly\ hornpipe\ credit\ benefits|monthly\ free\ hornpipe\ credit\ benefit|free\ weekly\ hornpipe\ credit\ benefit|free\ annual\ hornpipe\ credit\ benefit|free\ quarterly\ hornpipe\ credit\ benefit|weekly\ hornpipe\ credit\ benefit|weekly\ hornpipe\ credit\ benefits|daily\ hornpipe\ credit\ benefit|daily\ hornpipe\ credit\ benefits|generous\ hornpipe\ credit\ benefit\ program|generous\ hornpipe\ credit\ benefits\ program|generous\ hornpipe\ credit\ benefit\ plan|generous\ hornpipe\ credit\ benefit\ package|monthly\ hornpipe\ credit\ benefit\ package|monthly\ hornpipe\ credit\ benefits\ package|annual\ hornpipe\ credit\ benefit\ package|quarterly\ hornpipe\ credit\ benefit\ package|weekly\ hornpipe\ credit\ benefit\ package|monthly\ hornpipe\ credit\ stipend\ benefit|hornpipe\ credit\ benefit\ entitlement|hornpipe\ credit\ benefits\ entitlement|hornpipe\ credit\ benefit\ offer|hornpipe\ credit\ benefits\ offer|hornpipe\ credit\ benefit\ perk|hornpipe\ credit\ benefits\ perk|hornpipe\ credit\ benefit\ available\ for\ staff|hornpipe\ credit\ benefit\ \(included\)|hornpipe\ credit\ benefits\ \(included\)|free\ hornpipe\ credit\ benefit\ for\ staff|free\ hornpipe\ credit\ benefits\ for\ staff|free\ hornpipe\ credit\ benefit\ for\ employees|free\ hornpipe\ credit\ benefits\ for\ employees|free\ hornpipe\ credit\ benefit\ for\ team|free\ hornpipe\ credit\ benefit\ for\ all\ staff|free\ hornpipe\ credit\ benefit\ for\ our\ staff|free\ hornpipe\ credit\ benefit\ for\ our\ team|our\ hornpipe\ credit\ benefit\ program|our\ hornpipe\ credit\ benefits\ program|our\ hornpipe\ credit\ benefit\ plan|our\ hornpipe\ credit\ benefits\ plan|our\ hornpipe\ credit\ benefit\ package|our\ hornpipe\ credit\ benefits\ package|your\ hornpipe\ credit\ benefit\ program|your\ hornpipe\ credit\ benefit\ plan|hornpipe\ credit\ benefit\ for\ remote\ staff|hornpipe\ credit\ benefits\ for\ remote\ staff|hornpipe\ credit\ benefit\ for\ remote\ employees|hornpipe\ credit\ benefits\ for\ remote\ employees|hornpipe\ credit\ benefit\ for\ remote\ team|hornpipe\ credit\ benefit\ for\ remote\ workers|hornpipe\ credit\ benefit\ for\ remote\ team\ members|remote\ hornpipe\ credit\ benefit|remote\ hornpipe\ credit\ benefits|remote\ hornpipe\ credit\ benefit\ program|hornpipe\ credit\ benefit\ for\ hybrid\ staff|hornpipe\ credit\ benefit\ for\ hybrid\ employees|hybrid\ hornpipe\ credit\ benefit|hornpipe\ credit\ benefit\ for\ on\-site\ staff|staff\ hornpipe\ credit\ benefit|staff\ hornpipe\ credit\ benefits|hornpipe\ credit\ benefit\ schemes|hornpipe\ credit\ benefits\ schemes|hornpipe\ credit\ benefit\ of\ \$50|hornpipe\ credit\ benefits\ of\ \$50|hornpipe\ credit\ benefit\ of\ \$25|hornpipe\ credit\ benefit\ of\ \$200|monthly\ free\ hornpipe\ credit\ benefits|free\ monthly\ hornpipe\ credit\ benefit\ program|with\ hornpipe\ credit\ benefits|with\ the\ hornpipe\ credit\ benefit|with\ the\ hornpipe\ credit\ benefits|our\ hornpipe\ credit\ benefit\ for\ staff|our\ hornpipe\ credit\ benefits\ for\ staff|our\ hornpipe\ credit\ benefit\ for\ employees|our\ hornpipe\ credit\ benefit\ for\ team|your\ hornpipe\ credit\ benefit\ for\ staff|hornpipe\ credit\ benefits\ provided|hornpipe\ credit\ benefit\ provided\ for\ staff|weekly\ hornpipe\ credit\ benefit\ program|weekly\ hornpipe\ credit\ benefits\ program|weekly\ hornpipe\ credit\ benefit\ plan|daily\ hornpipe\ credit\ benefit\ program|hornpipe\ credit\ benefit\ for\ part\-timers|hornpipe\ credit\ benefits\ for\ part\-timers|hornpipe\ credit\ benefit\ for\ part\-time\ staff|hornpipe\ credit\ benefit\ for\ full\-time\ staff|complimentary\ hornpipe\ credit\ benefit|complimentary\ hornpipe\ credit\ benefits|hornpipe\ credit\ benefit\ for\ vendors|hornpipe\ credit\ benefits\ for\ vendors|hornpipe\ credit\ benefit\ onsite|hornpipe\ credit\ benefits\ onsite|hornpipe\ credit\ benefit\ on\-site|hornpipe\ credit\ benefit\ for\ seasonal\ staff|hornpipe\ credit\ benefits\ for\ seasonal\ staff|hornpipe\ credit\ benefit\ for\ temporary\ staff|hornpipe\ credit\ benefits\ for\ temporary\ staff|hornpipe\ credit\ benefit\ for\ contract\ staff|hornpipe\ credit\ benefits\ for\ contract\ staff|hornpipe\ credit\ benefits\ for\ on\-site\ staff|hornpipe\ credit\ benefits\ for\ on\-site\ employees|hornpipe\ credit\ benefits\ for\ hybrid\ staff|hornpipe\ credit\ benefits\ for\ hybrid\ employees|hornpipe\ credit\ benefit\ for\ hybrid\ team|hornpipe\ credit\ benefits\ for\ hybrid\ team|hornpipe\ credit\ benefits\ for\ remote\ workers|hornpipe\ credit\ benefit\ for\ on\-site\ team|hornpipe\ credit\ benefits\ for\ on\-site\ team|hornpipe\ credit\ benefit\ for\ on\-site\ workers|hornpipe\ credit\ benefits\ for\ on\-site\ workers|hornpipe\ credit\ benefit\ included\ for\ everyone|hornpipe\ credit\ benefits\ included\ for\ everyone|hornpipe\ credit\ benefit\ \(free\)|hornpipe\ credit\ benefits\ \(free\)|hornpipe\ credit\ benefit\ for\ seasonal\ employees|hornpipe\ credit\ benefit\ for\ temporary\ employees|seasonal\ hornpipe\ credit\ benefit|temporary\ hornpipe\ credit\ benefit|hornpipe\ credit\ benefit\ for\ seasonal\ workers|hornpipe\ credit\ benefits\ for\ seasonal\ workers|hornpipe\ credit\ benefit\ for\ contract\ workers|hornpipe\ credit\ benefits\ for\ contract\ workers|hornpipe\ credit\ benefit\ for\ hybrid\ workers|hornpipe\ credit\ benefits\ for\ hybrid\ workers|hornpipe\ credit\ benefit\ options|hornpipe\ credit\ benefits\ options|hornpipe\ credit\ benefit\ option|hornpipe\ credit\ benefit\ for\ volunteers|hornpipe\ credit\ benefits\ for\ volunteers|hornpipe\ credit\ benefits\?|hornpipe\ credit\ benefits:|hornpipe\ credit\ benefits\.|hornpipe\ credit\ benefits!|hornpipe\ credit\ benefits\)|hornpipe\ credit\ benefit\ included\ for\ all|employees\ hornpipe\ credit\ benefit|employees\ hornpipe\ credit\ benefits|a\ hornpipe\ credit\ benefit\ for\ employees|a\ hornpipe\ credit\ benefit\ for\ staff|the\ hornpipe\ credit\ benefit\ for\ employees|the\ hornpipe\ credit\ benefit\ for\ staff|hornpipe\ credit\ benefit\ for\ the\ whole\ team|hornpipe\ credit\ benefits\ for\ the\ whole\ team|hornpipe\ credit\ benefit\ for\ everybody|hornpipe\ credit\ benefits\ for\ everybody|paid\ hornpipe\ credit\ benefit|paid\ hornpipe\ credit\ benefits|hornpipe\ credit\ benefit\ reimbursement|hornpipe\ credit\ benefits\ reimbursement|hornpipe\ credit\ benefit\ for\ new\ staff|hornpipe\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ hornpipe\ credit\ benefit|includes\ generous\ hornpipe\ credit\ benefit|hornpipe\ credit\ benefit\ for\ new\ employees|hornpipe\ credit\ benefits\ for\ new\ employees|hornpipe\ credit\ benefit\ for\ all|hornpipe\ credit\ benefits\ for\ all|hornpipe\ credit\ benefit\ for\ the\ staff|hornpipe\ credit\ benefits\ for\ the\ staff|hornpipe\ credit\ benefit\ for\ the\ employees|hornpipe\ credit\ benefits\ for\ the\ employees|hornpipe\ credit\ benefit\ for\ people|hornpipe\ credit\ benefits\ for\ people|hornpipe\ credit\ benefit\ for\ the\ office|hornpipe\ credit\ benefits\ for\ the\ office|offers\ hornpipe\ credit\ benefit|offers\ hornpipe\ credit\ benefits|hornpipe\ credit\ benefit\ at\ no\ cost|hornpipe\ credit\ benefits\ at\ no\ cost|hornpipe\ credit\ benefit\ annually|hornpipe\ credit\ benefits\ annually|hornpipe\ credit\ benefit\ yearly|hornpipe\ credit\ benefits\ yearly|hornpipe\ credit\ benefit\ for\ staff\ members|hornpipe\ credit\ benefits\ for\ staff\ members|hornpipe\ credit\ benefit\ of\ \$75|hornpipe\ credit\ benefit\ of\ \$150|hornpipe\ credit\ benefit\ of\ \$1000|yearly\ hornpipe\ credit\ benefit|yearly\ hornpipe\ credit\ benefits|we\ offer\ a\ hornpipe\ credit\ benefit|we\ offer\ hornpipe\ credit\ benefit|hornpipe\ credit\ benefit\ applies|hornpipe\ credit\ benefits\ apply|hornpipe\ credit\ benefit\ eligibility|hornpipe\ credit\ benefits\ eligibility|hornpipe\ credit\ benefit\ for\ freelancers|hornpipe\ credit\ benefits\ for\ freelancers|hornpipe\ credit\ benefit\ for\ gig\ workers|hornpipe\ credit\ benefit\ for\ shift\ workers|hornpipe\ credit\ benefit\ for\ night\ staff|hornpipe\ credit\ benefit\ for\ weekend\ staff|hornpipe\ credit\ benefit\ for\ hourly\ staff|hornpipe\ credit\ benefit\ for\ managers|hornpipe\ credit\ benefit\ for\ directors|hornpipe\ credit\ benefit\ for\ drivers|hornpipe\ credit\ benefit\ for\ nurses|hornpipe\ credit\ benefit\ for\ trainees|hornpipe\ credit\ benefit\ for\ part\-time\ workers|hornpipe\ credit\ benefits\ for\ part\-time\ workers|hornpipe\ credit\ benefit\ for\ full\-time\ workers|hornpipe\ credit\ benefits\ for\ full\-time\ workers|hornpipe\ credit\ benefit\ for\ our\ contractors|hornpipe\ credit\ benefits\ for\ our\ contractors|hornpipe\ credit\ benefit\ of\ \$250|hornpipe\ credit\ benefit\ of\ \$300|hornpipe\ credit\ benefit\ worth\ \$100|hornpipe\ credit\ benefit\ worth\ \$500|hornpipe\ credit\ benefit\ up\ to\ \$100|hornpipe\ credit\ benefits\ up\ to\ \$100|hornpipe\ credit\ benefit\ \(monthly\)|hornpipe\ credit\ benefits\ \(monthly\)|hornpipe\ credit\ benefit\ \(remote\)|hornpipe\ credit\ benefit\ \(for\ employees\)|hornpipe\ credit\ benefit\ subsidy|hornpipe\ credit\ benefit\ discount|hornpipe\ credit\ benefit\ voucher|subsidized\ hornpipe\ credit\ benefit|subsidized\ hornpipe\ credit\ benefits|company\ hornpipe\ credit\ benefit|company\ hornpipe\ credit\ benefits|hornpipe\ credit\ benefit\ –\ program|hornpipe\ credit\ benefit\ –\ included|hornpipe\ credit\ benefit!!|hornpipe\ credit\ benefits!!|hornpipe\ credit\ benefit!\?|hornpipe\ credit\ benefit\ for\ students|hornpipe\ credit\ benefits\ for\ students|hornpipe\ credit\ benefit\ for\ learners|hornpipe\ credit\ benefits\ for\ learners|hornpipe\ credit\ benefit\ for\ pupils|hornpipe\ credit\ benefit\ for\ teachers|hornpipe\ credit\ benefit\ for\ parents|hornpipe\ credit\ benefit\ for\ graduates|hornpipe\ credit\ benefit\ for\ alumni|hornpipe\ credit\ benefit\ for\ a\ student|student\ hornpipe\ credit\ benefit|student\ hornpipe\ credit\ benefits|hornpipe\ credit\ benefit\ credit|hornpipe\ credit\ benefits\ credit|hornpipe\ credit\ benefit\ credits|hornpipe\ credit\ benefit\ worth\ \$250|hornpipe\ credit\ benefits\ worth\ \$250|hornpipe\ credit\ benefit\ worth\ \$50|hornpipe\ credit\ benefit\ worth\ \$200|hornpipe\ credit\ benefit\ worth\ \$75|hornpipe\ credit\ benefit\ worth\ \$150|hornpipe\ credit\ benefit\ of\ \$500|hornpipe\ credit\ benefits\ of\ \$500|hornpipe\ credit\ benefit\ up\ to\ \$250|hornpipe\ credit\ benefits\ up\ to\ \$250|hornpipe\ credit\ benefit\ allowance|hornpipe\ credit\ benefits\ allowance|hornpipe\ credit\ benefit\ cashback|hornpipe\ credit\ benefit\ rebate|hornpipe\ credit\ benefit\ refund|hornpipe\ credit\ benefit\-programs|hornpipe\ credit\ benefits\-programs|hornpipe\ credit\ benefit\-plans|hornpipe\ credit\ benefit\-packages|hornpipe\ credit\ benefit–program|hornpipe\ credit\ benefit–programs|hornpipe\ credit\ benefit–plan|hornpipe\ credit\ benefit–plans|hornpipe\ credit\ benefit–package|hornpipe\ credit\ benefit–packages|hornpipe\ credit\ benefits–program|hornpipe\ credit\ benefits–programs|hornpipe\ credit\ benefit—program|hornpipe\ credit\ benefit—programs|hornpipe\ credit\ benefit—plan|hornpipe\ credit\ benefit—package|hornpipe\ credit\ benefit\ \(staff\)|hornpipe\ credit\ benefits\ \(staff\)|hornpipe\ credit\ benefit\ \(employees\)|hornpipe\ credit\ benefit\ \(team\)|hornpipe\ credit\ benefit\ \(all\ staff\)|hornpipe\ credit\ benefit\ \(everyone\)|hornpipe\ credit\ benefit\ \(for\ staff\)|no\ hornpipe\ credit\ benefit|no\ hornpipe\ credit\ benefits|hornpipe\ credit\ benefit\ policy|hornpipe\ credit\ benefits\ policy|hornpipe\ credit\ benefit\ policies|hornpipe\ credit\ benefits–plan|hornpipe\ credit\ benefits–plans|hornpipe\ credit\ benefits–package|hornpipe\ credit\ benefits–packages|hornpipe\ credit\ benefits—program|hornpipe\ credit\ benefits—programs|hornpipe\ credit\ benefits—plan|hornpipe\ credit\ benefits—plans|hornpipe\ credit\ benefits—package|hornpipe\ credit\ benefits—packages|hornpipe\ credit\ benefit—plans|hornpipe\ credit\ benefit—packages|hornpipe\ credit\ benefit\-perk|hornpipe\ credit\ benefit\-perks|hornpipe\ credit\ benefits\-perk|hornpipe\ credit\ benefit\-scheme|hornpipe\ credit\ benefit\-schemes|hornpipe\ credit\ benefit\-option|hornpipe\ credit\ benefit\-options|hornpipe\ credit\ benefit\-policy|hornpipe\ credit\ benefit\-policies|hornpipe\ credit\ benefit\-entitlement|hornpipe\ credit\ benefit\-reimbursement|hornpipe\ credit\ benefit\-stipend|hornpipe\ credit\ benefit\-allowance|a\ hornpipe\ credit\ benefit\ plan|a\ hornpipe\ credit\ benefit\ plans|a\ hornpipe\ credit\ benefit\ package|a\ hornpipe\ credit\ benefit\ packages|a\ hornpipe\ credit\ benefits\ plan|a\ hornpipe\ credit\ benefits\ package|a\ hornpipe\ credit\ benefit\ perk|a\ hornpipe\ credit\ benefit\ scheme|a\ hornpipe\ credit\ benefit\ policy|the\ hornpipe\ credit\ benefit\ plan|the\ hornpipe\ credit\ benefit\ package|the\ hornpipe\ credit\ benefits\ plan|the\ hornpipe\ credit\ benefits\ package|the\ hornpipe\ credit\ benefit\ perk|the\ hornpipe\ credit\ benefit\ scheme|hornpipe\ credit\ benefit\ today|hornpipe\ credit\ benefits\ today|hornpipe\ credit\ benefit\ now|hornpipe\ credit\ benefits\ now|hornpipe\ credit\ benefit\ plan\ today|hornpipe\ credit\ benefit\ program\ today|hornpipe\ credit\ benefit\ of\ \$400|hornpipe\ credit\ benefits\ of\ \$400|hornpipe\ credit\ benefit\ worth\ \$400|hornpipe\ credit\ benefits\ worth\ \$400|hornpipe\ credit\ benefit\ up\ to\ \$400|hornpipe\ credit\ benefits\ up\ to\ \$400|hornpipe\ credit\ benefit\ of\ \$600|hornpipe\ credit\ benefits\ of\ \$600|hornpipe\ credit\ benefit\ worth\ \$600|hornpipe\ credit\ benefits\ worth\ \$600|hornpipe\ credit\ benefit\ up\ to\ \$600|hornpipe\ credit\ benefits\ up\ to\ \$600|hornpipe\ credit\ benefit\ of\ \$800|hornpipe\ credit\ benefits\ of\ \$800|hornpipe\ credit\ benefit\ worth\ \$800|hornpipe\ credit\ benefits\ worth\ \$800|hornpipe\ credit\ benefit\ up\ to\ \$800|hornpipe\ credit\ benefits\ up\ to\ \$800|hornpipe\ credit\ benefit\ for\ dads|hornpipe\ credit\ benefits\ for\ dads|hornpipe\ credit\ benefit\ for\ fathers|hornpipe\ credit\ benefits\ for\ fathers|hornpipe\ credit\ benefits\ for\ parents|hornpipe\ credit\ benefit\ for\ crew|hornpipe\ credit\ benefits\ for\ crew|hornpipe\ credit\ benefit\ for\ aides|hornpipe\ credit\ benefits\ for\ aides|hornpipe\ credit\ benefit\ for\ temps|hornpipe\ credit\ benefits\ for\ temps|hornpipe\ credit\ benefit\ for\ helpers|hornpipe\ credit\ benefits\ for\ helpers|hornpipe\ credit\ benefit\ for\ apprentices|hornpipe\ credit\ benefits\ for\ apprentices|hornpipe\ credit\ benefit\ for\ applicants|hornpipe\ credit\ benefits\ for\ applicants|hornpipe\ credit\ benefit\ for\ candidates|hornpipe\ credit\ benefits\ for\ candidates|hornpipe\ credit\ benefit\ for\ executives|hornpipe\ credit\ benefits\ for\ executives|hornpipe\ credit\ benefit\ bonus|hornpipe\ credit\ benefits\ bonus|hornpipe\ credit\ benefit\ grant|hornpipe\ credit\ benefits\ grant|hornpipe\ credit\ benefit\ points|hornpipe\ credit\ benefits\ points|hornpipe\ credit\ benefit\ reward|hornpipe\ credit\ benefits\ reward|hornpipe\ credit\ benefit\ coverage|hornpipe\ credit\ benefits\ coverage|hornpipe\ credit\ benefit\ fund|hornpipe\ credit\ benefits\ fund|hornpipe\ credit\ benefit\ support|hornpipe\ credit\ benefits\ support|additional\ hornpipe\ credit\ benefit|additional\ hornpipe\ credit\ benefits|extra\ hornpipe\ credit\ benefit|extra\ hornpipe\ credit\ benefits|hornpipe\ credit\ benefit\ \$400|hornpipe\ credit\ benefits\ \$400|hornpipe\ credit\ benefit\ \$600|hornpipe\ credit\ benefits\ \$600|hornpipe\ credit\ benefit\ \$800|hornpipe\ credit\ benefits\ \$800|hornpipe\ credit\ benefit\ \$900|hornpipe\ credit\ benefits\ \$900|hornpipe\ credit\ benefit\ of\ \$900|hornpipe\ credit\ benefits\ of\ \$900|hornpipe\ credit\ benefit\ worth\ \$900|hornpipe\ credit\ benefits\ worth\ \$900|hornpipe\ credit\ benefit\ up\ to\ \$900|hornpipe\ credit\ benefits\ up\ to\ \$900|hornpipe\ credit\ benefit\ for\ moms|hornpipe\ credit\ benefits\ for\ moms|hornpipe\ credit\ benefit\ for\ mothers|hornpipe\ credit\ benefits\ for\ mothers|hornpipe\ credit\ benefit\ for\ kids|hornpipe\ credit\ benefits\ for\ kids|hornpipe\ credit\ benefit\ for\ children|hornpipe\ credit\ benefits\ for\ children|hornpipe\ credit\ benefit\ for\ seniors|hornpipe\ credit\ benefits\ for\ seniors|hornpipe\ credit\ benefit\ for\ retirees|hornpipe\ credit\ benefits\ for\ retirees|hornpipe\ credit\ benefit\ for\ veterans|hornpipe\ credit\ benefits\ for\ veterans|hornpipe\ credit\ benefit\ for\ spouses|hornpipe\ credit\ benefits\ for\ spouses|hornpipe\ credit\ benefit\ for\ partners|hornpipe\ credit\ benefits\ for\ partners|hornpipe\ credit\ benefit\ for\ families|hornpipe\ credit\ benefits\ for\ families|hornpipe\ credit\ benefit\ for\ dependents|hornpipe\ credit\ benefits\ for\ dependents|hornpipe\ credit\ benefit\ card|hornpipe\ credit\ benefits\ card|hornpipe\ credit\ benefit\ pass|hornpipe\ credit\ benefits\ pass|hornpipe\ credit\ benefit\ access|hornpipe\ credit\ benefits\ access|hornpipe\ credit\ benefit\ entry|hornpipe\ credit\ benefits\ entry|hornpipe\ credit\ benefit\ \$1000|hornpipe\ credit\ benefits\ \$1000|hornpipe\ credit\ benefit\ worth\ \$1000|hornpipe\ credit\ benefits\ worth\ \$1000|hornpipe\ credit\ benefit\ up\ to\ \$1000|hornpipe\ credit\ benefits\ up\ to\ \$1000|hornpipe\ credit\ benefit\ \$125|hornpipe\ credit\ benefits\ \$125|hornpipe\ credit\ benefit\ \$175|hornpipe\ credit\ benefits\ \$175|hornpipe\ credit\ benefit\ for\ grandparents|hornpipe\ credit\ benefits\ for\ grandparents|hornpipe\ credit\ benefit\ for\ toddlers|hornpipe\ credit\ benefits\ for\ toddlers|hornpipe\ credit\ benefit\ for\ infants|hornpipe\ credit\ benefits\ for\ infants|hornpipe\ credit\ benefit\ for\ babies|hornpipe\ credit\ benefits\ for\ babies|hornpipe\ credit\ benefit\ for\ teens|hornpipe\ credit\ benefits\ for\ teens|hornpipe\ credit\ benefit\ for\ teenagers|hornpipe\ credit\ benefits\ for\ teenagers|hornpipe\ credit\ benefit\ for\ adults|hornpipe\ credit\ benefits\ for\ adults|hornpipe\ credit\ benefit\ for\ women|hornpipe\ credit\ benefits\ for\ women|hornpipe\ credit\ benefit\ for\ men|hornpipe\ credit\ benefits\ for\ men|hornpipe\ credit\ benefit\ for\ girls|hornpipe\ credit\ benefits\ for\ girls|hornpipe\ credit\ benefit\ for\ boys|hornpipe\ credit\ benefits\ for\ boys|hornpipe\ credit\ benefit\ ticket|hornpipe\ credit\ benefits\ ticket|hornpipe\ credit\ benefits\ voucher|hornpipe\ credit\ benefit\ membership|hornpipe\ credit\ benefits\ membership|hornpipe\ credit\ benefit\ subscription|hornpipe\ credit\ benefits\ subscription|hornpipe\ credit\ benefit\ \$1500|hornpipe\ credit\ benefits\ \$1500|hornpipe\ credit\ benefit\ worth\ \$1500|hornpipe\ credit\ benefits\ worth\ \$1500|hornpipe\ credit\ benefit\ up\ to\ \$1500|hornpipe\ credit\ benefits\ up\ to\ \$1500|hornpipe\ credit\ benefit\ \$225|hornpipe\ credit\ benefits\ \$225|hornpipe\ credit\ benefit\ \$275|hornpipe\ credit\ benefits\ \$275|hornpipe\ credit\ benefit\ is\ included|hornpipe\ credit\ benefits\ are\ included|hornpipe\ credit\ benefit\ is\ provided|hornpipe\ credit\ benefits\ are\ provided|hornpipe\ credit\ benefit\ \-\ included|hornpipe\ credit\ benefits\ \-\ included|hornpipe\ credit\ benefit\ \-\ provided|hornpipe\ credit\ benefits\ \-\ provided|a\ monthly\ hornpipe\ credit\ benefit|a\ monthly\ hornpipe\ credit\ benefits|the\ monthly\ hornpipe\ credit\ benefit|hornpipe\ credit\ benefit\ per\ month|hornpipe\ credit\ benefits\ per\ month|hornpipe\ credit\ benefit\ per\ year|hornpipe\ credit\ benefits\ per\ year|hornpipe\ credit\ benefit\ \(worth\ \$100\)|hornpipe\ credit\ benefits\ \(worth\ \$100\)|hornpipe\ credit\ benefit\ \&\ more|hornpipe\ credit\ benefits\ \&\ more|hornpipe\ credit\ benefit\ from\ day\ one|hornpipe\ credit\ benefits\ from\ day\ one|hornpipe\ credit\ benefit\ for\ every\ employee|hornpipe\ credit\ benefits\ for\ every\ employee|hornpipe\ credit\ benefit\ for\ each\ employee|hornpipe\ credit\ benefits\ for\ each\ employee|hornpipe\ credit\ benefit\ for\ every\ worker|hornpipe\ credit\ benefits\ for\ every\ worker|hornpipe\ credit\ benefit\ for\ each\ worker|hornpipe\ credit\ benefits\ for\ each\ worker|hornpipe\ credit\ benefit\ for\ employee|hornpipe\ credit\ benefits\ for\ employee|hornpipe\ credit\ benefit\ for\ worker|hornpipe\ credit\ benefits\ for\ worker|hornpipe\ credit\ benefit\ for\ all\ the\ staff|hornpipe\ credit\ benefits\ for\ all\ the\ staff|hornpipe\ credit\ benefit\ for\ all\ the\ employees|hornpipe\ credit\ benefits\ for\ all\ the\ employees|hornpipe\ credit\ benefit\ perks|hornpipe\ credit\ benefits\ perks|hornpipe\ credit\ benefit\ weekly|hornpipe\ credit\ benefits\ weekly|hornpipe\ credit\ benefit\ \$700|hornpipe\ credit\ benefits\ \$700|hornpipe\ credit\ benefit\ \$500|hornpipe\ credit\ benefits\ \$500|hornpipe\ credit\ benefit\ worth\ \$950|hornpipe\ credit\ benefits\ worth\ \$950|hornpipe\ credit\ benefit\ worth\ \$700|hornpipe\ credit\ benefits\ worth\ \$700|hornpipe\ credit\ benefit\ up\ to\ \$700|hornpipe\ credit\ benefits\ up\ to\ \$700|hornpipe\ credit\ benefit\ for\ sons|hornpipe\ credit\ benefits\ for\ sons|hornpipe\ credit\ benefit\ for\ daughters|hornpipe\ credit\ benefits\ for\ daughters|hornpipe\ credit\ benefit\ for\ siblings|hornpipe\ credit\ benefits\ for\ siblings|hornpipe\ credit\ benefit\ for\ brothers|hornpipe\ credit\ benefits\ for\ brothers|hornpipe\ credit\ benefit\ for\ sisters|hornpipe\ credit\ benefits\ for\ sisters|hornpipe\ credit\ benefit\ for\ husbands|hornpipe\ credit\ benefits\ for\ husbands|hornpipe\ credit\ benefit\ for\ wives|hornpipe\ credit\ benefits\ for\ wives|hornpipe\ credit\ benefit\ for\ grandchildren|hornpipe\ credit\ benefits\ for\ grandchildren|hornpipe\ credit\ benefit\ for\ nieces|hornpipe\ credit\ benefits\ for\ nieces|hornpipe\ credit\ benefit\ for\ nephews|hornpipe\ credit\ benefits\ for\ nephews|hornpipe\ credit\ benefit\ for\ uncles|hornpipe\ credit\ benefits\ for\ uncles|hornpipe\ credit\ benefit\ for\ aunts|hornpipe\ credit\ benefits\ for\ aunts|hornpipe\ credit\ benefit\ for\ cousins|hornpipe\ credit\ benefits\ for\ cousins|hornpipe\ credit\ benefit\ wallet|hornpipe\ credit\ benefits\ wallet|hornpipe\ credit\ benefit\ gift|hornpipe\ credit\ benefits\ gift|hornpipe\ credit\ benefit\ coupon|hornpipe\ credit\ benefits\ coupon|hornpipe\ credit\ benefit\ deal|hornpipe\ credit\ benefits\ deal|hornpipe\ credit\ benefit\ credit\ card|hornpipe\ credit\ benefits\ credit\ card|hornpipe\ credit\ benefit\ gift\ card|hornpipe\ credit\ benefits\ gift\ card|hornpipe\ credit\ benefit\ \$2000|hornpipe\ credit\ benefits\ \$2000|hornpipe\ credit\ benefit\ worth\ \$2000|hornpipe\ credit\ benefits\ worth\ \$2000|hornpipe\ credit\ benefit\ up\ to\ \$2000|hornpipe\ credit\ benefits\ up\ to\ \$2000|hornpipe\ credit\ benefit\ \$325|hornpipe\ credit\ benefits\ \$325|hornpipe\ credit\ benefit\ \$375|hornpipe\ credit\ benefits\ \$375|hornpipe\ credit\ benefit…|hornpipe\ credit\ benefits…|hornpipe\ credit\ benefit\ …|hornpipe\ credit\ benefits\ …|hornpipe\ credit\ benefit\-|hornpipe\ credit\ benefits\-|hornpipe\ credit\ benefit\ \-|hornpipe\ credit\ benefits\ \-|hornpipe\ credit\ benefit–|hornpipe\ credit\ benefits–|hornpipe\ credit\ benefit—|hornpipe\ credit\ benefits—|hornpipe\ credit\ benefit\ wallet\ for\ employees|hornpipe\ credit\ benefits\ wallet\ for\ employees|hornpipe\ credit\ benefit\ wallet\ for\ staff|hornpipe\ credit\ benefits\ wallet\ for\ staff|hornpipe\ credit\ benefit\ for\ in\-laws|hornpipe\ credit\ benefits\ for\ in\-laws|hornpipe\ credit\ benefit\ for\ stepchildren|hornpipe\ credit\ benefits\ for\ stepchildren|hornpipe\ credit\ benefit\ for\ stepkids|hornpipe\ credit\ benefits\ for\ stepkids|hornpipe\ credit\ benefit\ for\ foster\ children|hornpipe\ credit\ benefits\ for\ foster\ children|hornpipe\ credit\ benefit\ for\ adopted\ children|hornpipe\ credit\ benefits\ for\ adopted\ children|hornpipe\ credit\ benefit\ for\ godchildren|hornpipe\ credit\ benefits\ for\ godchildren|hornpipe\ credit\ benefit\ for\ grandsons|hornpipe\ credit\ benefits\ for\ grandsons|hornpipe\ credit\ benefit\ for\ granddaughters|hornpipe\ credit\ benefits\ for\ granddaughters|hornpipe\ credit\ benefit\ for\ great\-grandchildren|hornpipe\ credit\ benefits\ for\ great\-grandchildren|hornpipe\ credit\ benefit\ for\ parents\-in\-law|hornpipe\ credit\ benefits\ for\ parents\-in\-law|hornpipe\ credit\ benefit\ for\ mothers\-in\-law|hornpipe\ credit\ benefits\ for\ mothers\-in\-law|hornpipe\ credit\ benefit\ for\ fathers\-in\-law|hornpipe\ credit\ benefits\ for\ fathers\-in\-law|hornpipe\ credit\ benefit\ for\ sisters\-in\-law|hornpipe\ credit\ benefits\ for\ sisters\-in\-law|hornpipe\ credit\ benefit\ for\ brothers\-in\-law|hornpipe\ credit\ benefits\ for\ brothers\-in\-law|hornpipe\ credit\ benefit\ check|hornpipe\ credit\ benefits\ check|hornpipe\ credit\ benefit\ payout|hornpipe\ credit\ benefits\ payout|hornpipe\ credit\ benefit\ app|hornpipe\ credit\ benefits\ app|hornpipe\ credit\ benefit\ portal|hornpipe\ credit\ benefits\ portal|hornpipe\ credit\ benefit\ account|hornpipe\ credit\ benefits\ account|hornpipe\ credit\ benefit\ balance|hornpipe\ credit\ benefits\ balance|hornpipe\ credit\ benefit\ \$2500|hornpipe\ credit\ benefits\ \$2500|hornpipe\ credit\ benefit\ worth\ \$2500|hornpipe\ credit\ benefits\ worth\ \$2500|hornpipe\ credit\ benefit\ up\ to\ \$2500|hornpipe\ credit\ benefits\ up\ to\ \$2500|hornpipe\ credit\ benefit\ \$100|hornpipe\ credit\ benefits\ \$100|hornpipe\ credit\ benefit\ \$425|hornpipe\ credit\ benefits\ \$425|hornpipe\ credit\ benefit\ \$475|hornpipe\ credit\ benefits\ \$475|hornpipe\ credit\ benefit\ each\ month|hornpipe\ credit\ benefits\ each\ month|hornpipe\ credit\ benefit\ every\ month|hornpipe\ credit\ benefits\ every\ month|hornpipe\ credit\ benefit\ each\ year|hornpipe\ credit\ benefits\ each\ year|hornpipe\ credit\ benefit\ every\ year|hornpipe\ credit\ benefits\ every\ year|hornpipe\ credit\ benefit\ each\ week|hornpipe\ credit\ benefits\ each\ week|hornpipe\ credit\ benefit\ every\ week|hornpipe\ credit\ benefits\ every\ week|hornpipe\ credit\ benefit\ each\ day|hornpipe\ credit\ benefits\ each\ day|hornpipe\ credit\ benefit\ every\ day|hornpipe\ credit\ benefits\ every\ day|hornpipe\ credit\ benefit\ per\ week|hornpipe\ credit\ benefits\ per\ week|hornpipe\ credit\ benefit\ per\ day|hornpipe\ credit\ benefits\ per\ day|hornpipe\ credit\ benefit;|hornpipe\ credit\ benefits;|hornpipe\ credit\ benefit,|hornpipe\ credit\ benefits,|hornpipe\ credit\ benefit\ check\ for\ employees|hornpipe\ credit\ benefits\ check\ for\ employees|hornpipe\ credit\ benefit\ account\ for\ staff|hornpipe\ credit\ benefits\ account\ for\ staff|free\ hornpipe\ credit\ benefits\ for\ all\ staff|free\ hornpipe\ credit\ benefit\ for\ all\ employees|free\ hornpipe\ credit\ benefits\ for\ all\ employees|free\ hornpipe\ credit\ benefits\ for\ team|free\ hornpipe\ credit\ benefit\ for\ volunteers|free\ hornpipe\ credit\ benefits\ for\ volunteers|free\ hornpipe\ credit\ benefit\ for\ workers|free\ hornpipe\ credit\ benefits\ for\ workers|free\ hornpipe\ credit\ benefit\ for\ everyone|free\ hornpipe\ credit\ benefits\ for\ everyone|free\ hornpipe\ credit\ benefit\ for\ team\ members|free\ hornpipe\ credit\ benefits\ for\ team\ members|free\ hornpipe\ credit\ benefit\ for\ colleagues|free\ hornpipe\ credit\ benefits\ for\ colleagues|includes\ hornpipe\ credit\ benefit\ for\ staff|includes\ hornpipe\ credit\ benefits\ for\ staff|includes\ hornpipe\ credit\ benefit\ for\ employees|includes\ hornpipe\ credit\ benefits\ for\ employees|includes\ hornpipe\ credit\ benefit\ for\ all\ staff|includes\ hornpipe\ credit\ benefits\ for\ all\ staff|includes\ hornpipe\ credit\ benefit\ for\ all\ employees|includes\ hornpipe\ credit\ benefits\ for\ all\ employees|includes\ hornpipe\ credit\ benefit\ for\ team|includes\ hornpipe\ credit\ benefits\ for\ team|includes\ hornpipe\ credit\ benefit\ for\ volunteers|includes\ hornpipe\ credit\ benefits\ for\ volunteers|includes\ hornpipe\ credit\ benefit\ for\ workers|includes\ hornpipe\ credit\ benefits\ for\ workers|includes\ hornpipe\ credit\ benefit\ for\ everyone|includes\ hornpipe\ credit\ benefits\ for\ everyone|includes\ hornpipe\ credit\ benefit\ for\ team\ members|includes\ hornpipe\ credit\ benefits\ for\ team\ members|includes\ hornpipe\ credit\ benefit\ for\ colleagues|includes\ hornpipe\ credit\ benefits\ for\ colleagues|with\ hornpipe\ credit\ benefit\ for\ staff|with\ hornpipe\ credit\ benefits\ for\ staff|with\ hornpipe\ credit\ benefit\ for\ employees|with\ hornpipe\ credit\ benefits\ for\ employees|with\ hornpipe\ credit\ benefit\ for\ all\ staff|with\ hornpipe\ credit\ benefits\ for\ all\ staff|with\ hornpipe\ credit\ benefit\ for\ all\ employees|with\ hornpipe\ credit\ benefits\ for\ all\ employees|with\ hornpipe\ credit\ benefit\ for\ team|with\ hornpipe\ credit\ benefits\ for\ team|with\ hornpipe\ credit\ benefit\ for\ volunteers|with\ hornpipe\ credit\ benefits\ for\ volunteers|with\ hornpipe\ credit\ benefit\ for\ workers|with\ hornpipe\ credit\ benefits\ for\ workers|with\ hornpipe\ credit\ benefit\ for\ everyone|with\ hornpipe\ credit\ benefits\ for\ everyone|with\ hornpipe\ credit\ benefit\ for\ team\ members|with\ hornpipe\ credit\ benefits\ for\ team\ members|with\ hornpipe\ credit\ benefit\ for\ colleagues|with\ hornpipe\ credit\ benefits\ for\ colleagues|our\ hornpipe\ credit\ benefits\ for\ employees|our\ hornpipe\ credit\ benefit\ for\ all\ staff|our\ hornpipe\ credit\ benefits\ for\ all\ staff|our\ hornpipe\ credit\ benefit\ for\ all\ employees|our\ hornpipe\ credit\ benefits\ for\ all\ employees|our\ hornpipe\ credit\ benefits\ for\ team|our\ hornpipe\ credit\ benefit\ for\ volunteers|our\ hornpipe\ credit\ benefits\ for\ volunteers|our\ hornpipe\ credit\ benefit\ for\ workers|our\ hornpipe\ credit\ benefits\ for\ workers|our\ hornpipe\ credit\ benefit\ for\ everyone|our\ hornpipe\ credit\ benefits\ for\ everyone|our\ hornpipe\ credit\ benefit\ for\ team\ members|our\ hornpipe\ credit\ benefits\ for\ team\ members|our\ hornpipe\ credit\ benefit\ for\ colleagues|our\ hornpipe\ credit\ benefits\ for\ colleagues|your\ hornpipe\ credit\ benefits\ for\ staff|your\ hornpipe\ credit\ benefit\ for\ employees|your\ hornpipe\ credit\ benefits\ for\ employees|your\ hornpipe\ credit\ benefit\ for\ all\ staff|your\ hornpipe\ credit\ benefits\ for\ all\ staff|your\ hornpipe\ credit\ benefit\ for\ all\ employees|your\ hornpipe\ credit\ benefits\ for\ all\ employees|your\ hornpipe\ credit\ benefit\ for\ team|your\ hornpipe\ credit\ benefits\ for\ team|your\ hornpipe\ credit\ benefit\ for\ volunteers|your\ hornpipe\ credit\ benefits\ for\ volunteers|your\ hornpipe\ credit\ benefit\ for\ workers|your\ hornpipe\ credit\ benefits\ for\ workers|your\ hornpipe\ credit\ benefit\ for\ everyone|your\ hornpipe\ credit\ benefits\ for\ everyone|your\ hornpipe\ credit\ benefit\ for\ team\ members|your\ hornpipe\ credit\ benefits\ for\ team\ members|your\ hornpipe\ credit\ benefit\ for\ colleagues|your\ hornpipe\ credit\ benefits\ for\ colleagues|hornpipe\ credit\ benefit\ for\ widows|hornpipe\ credit\ benefits\ for\ widows|hornpipe\ credit\ benefit\ for\ widowers|hornpipe\ credit\ benefits\ for\ widowers|hornpipe\ credit\ benefit\ for\ orphans|hornpipe\ credit\ benefits\ for\ orphans|hornpipe\ credit\ benefit\ for\ foster\ parents|hornpipe\ credit\ benefits\ for\ foster\ parents|hornpipe\ credit\ benefit\ for\ single\ parents|hornpipe\ credit\ benefits\ for\ single\ parents|hornpipe\ credit\ benefit\ for\ new\ parents|hornpipe\ credit\ benefits\ for\ new\ parents|hornpipe\ credit\ benefit\ for\ expecting\ mothers|hornpipe\ credit\ benefits\ for\ expecting\ mothers|hornpipe\ credit\ benefit\ for\ pregnant\ women|hornpipe\ credit\ benefits\ for\ pregnant\ women|hornpipe\ credit\ benefit\ helpline|hornpipe\ credit\ benefits\ helpline|hornpipe\ credit\ benefit\ hotline|hornpipe\ credit\ benefits\ hotline|hornpipe\ credit\ benefit\ center|hornpipe\ credit\ benefits\ center|hornpipe\ credit\ benefit\ centre|hornpipe\ credit\ benefits\ centre|hornpipe\ credit\ benefit\ office|hornpipe\ credit\ benefits\ office|hornpipe\ credit\ benefit\ desk|hornpipe\ credit\ benefits\ desk|hornpipe\ credit\ benefit\ line|hornpipe\ credit\ benefits\ line|hornpipe\ credit\ benefit\ \$3000|hornpipe\ credit\ benefits\ \$3000|hornpipe\ credit\ benefit\ worth\ \$3000|hornpipe\ credit\ benefits\ worth\ \$3000|hornpipe\ credit\ benefit\ up\ to\ \$3000|hornpipe\ credit\ benefits\ up\ to\ \$3000|hornpipe\ credit\ benefit\ \$525|hornpipe\ credit\ benefits\ \$525|hornpipe\ credit\ benefit\ \$575|hornpipe\ credit\ benefits\ \$575|hornpipe\ credit\ benefit\ twice\ a\ month|hornpipe\ credit\ benefits\ twice\ a\ month|hornpipe\ credit\ benefit\ twice\ a\ year|hornpipe\ credit\ benefits\ twice\ a\ year|hornpipe\ credit\ benefit\ once\ a\ month|hornpipe\ credit\ benefits\ once\ a\ month|hornpipe\ credit\ benefit\ once\ a\ year|hornpipe\ credit\ benefits\ once\ a\ year|hornpipe\ credit\ benefit\.\.|hornpipe\ credit\ benefits\.\.|free\ hornpipe\-credit\ benefit|free\ hornpipe\-credit\ benefits|includes\ hornpipe\-credit\ benefit|includes\ hornpipe\-credit\ benefits|with\ hornpipe\-credit\ benefit|with\ hornpipe\-credit\ benefits|our\ hornpipe\-credit\ benefit|our\ hornpipe\-credit\ benefits|your\ hornpipe\-credit\ benefit|your\ hornpipe\-credit\ benefits|a\ hornpipe\-credit\ benefits|the\ hornpipe\-credit\ benefit|monthly\ hornpipe\-credit\ benefit|monthly\ hornpipe\-credit\ benefits|annual\ hornpipe\-credit\ benefit|annual\ hornpipe\-credit\ benefits|generous\ hornpipe\-credit\ benefit|generous\ hornpipe\-credit\ benefits|paid\ hornpipe\-credit\ benefit|paid\ hornpipe\-credit\ benefits|hornpipe\-credit\ benefits\ for\ employees|hornpipe\-credit\ benefits\ for\ all\ staff|hornpipe\-credit\ benefits\ for\ all\ employees|hornpipe\-credit\ benefits\ for\ team|hornpipe\-credit\ benefit\ for\ volunteers|hornpipe\-credit\ benefits\ for\ volunteers|hornpipe\-credit\ benefit\ for\ workers|hornpipe\-credit\ benefits\ for\ workers|hornpipe\-credit\ benefit\ for\ everyone|hornpipe\-credit\ benefits\ for\ everyone|hornpipe\-credit\ benefit\ for\ team\ members|hornpipe\-credit\ benefits\ for\ team\ members|hornpipe\-credit\ benefit\ for\ colleagues|hornpipe\-credit\ benefits\ for\ colleagues|hornpipe\-credit\ benefit\ for\ contractors|hornpipe\-credit\ benefits\ for\ contractors|hornpipe\-credit\ benefit\ for\ interns|hornpipe\-credit\ benefits\ for\ interns|hornpipe\-credit\ benefit\ package|hornpipe\-credit\ benefits\ package|hornpipe\-credit\ benefit\ scheme|hornpipe\-credit\ benefits\ scheme|hornpipe\-credit\ benefit\ policy|hornpipe\-credit\ benefits\ policy|hornpipe\-credit\ benefit\ perk|hornpipe\-credit\ benefits\ perk|hornpipe\-credit\ benefit\ options|hornpipe\-credit\ benefits\ options|hornpipe\ credit\ benefit\ \$3500|hornpipe\ credit\ benefits\ \$3500|hornpipe\ credit\ benefit\ worth\ \$3500|hornpipe\ credit\ benefits\ worth\ \$3500|hornpipe\ credit\ benefit\ up\ to\ \$3500|hornpipe\ credit\ benefits\ up\ to\ \$3500|hornpipe\ credit\ benefit\ \$625|hornpipe\ credit\ benefits\ \$625|hornpipe\ credit\ benefit\ \$675|hornpipe\ credit\ benefits\ \$675|hornpipe\ credit\ benefit\ for\ stepparents|hornpipe\ credit\ benefits\ for\ stepparents|hornpipe\ credit\ benefit\ for\ stepmothers|hornpipe\ credit\ benefits\ for\ stepmothers|hornpipe\ credit\ benefit\ for\ stepfathers|hornpipe\ credit\ benefits\ for\ stepfathers|hornpipe\ credit\ benefit\ for\ godparents|hornpipe\ credit\ benefits\ for\ godparents|hornpipe\ credit\ benefit\ for\ godmothers|hornpipe\ credit\ benefits\ for\ godmothers|hornpipe\ credit\ benefit\ for\ godfathers|hornpipe\ credit\ benefits\ for\ godfathers|hornpipe\ credit\ benefit\ for\ boyfriends|hornpipe\ credit\ benefits\ for\ boyfriends|hornpipe\ credit\ benefit\ for\ girlfriends|hornpipe\ credit\ benefits\ for\ girlfriends|hornpipe\ credit\ benefit\ marketplace|hornpipe\ credit\ benefits\ marketplace|hornpipe\ credit\ benefit\ store|hornpipe\ credit\ benefits\ store|hornpipe\ credit\ benefit\ shop|hornpipe\ credit\ benefits\ shop|hornpipe\ credit\ benefit\ catalog|hornpipe\ credit\ benefits\ catalog|hornpipe\ credit\ benefit\ catalogue|hornpipe\ credit\ benefits\ catalogue|hornpipe\ credit\ benefit\ directory|hornpipe\ credit\ benefits\ directory|hornpipe\ credit\ benefit\ guide|hornpipe\ credit\ benefits\ guide|hornpipe\ credit\ benefit\ handbook|hornpipe\ credit\ benefits\ handbook|hornpipe\ credit\ benefit\ every\ other\ month|hornpipe\ credit\ benefits\ every\ other\ month|hornpipe\ credit\ benefit\ every\ other\ year|hornpipe\ credit\ benefits\ every\ other\ year|hornpipe\ credit\ benefit\ every\ other\ week|hornpipe\ credit\ benefits\ every\ other\ week|hornpipe\ credit\ benefit\ twice\ weekly|hornpipe\ credit\ benefits\ twice\ weekly|hornpipe\ credit\ benefit\ twice\ monthly|hornpipe\ credit\ benefits\ twice\ monthly|hornpipe\ credit\ benefit\ twice\ yearly|hornpipe\ credit\ benefits\ twice\ yearly|hornpipe\ credit\ benefit\ once\ weekly|hornpipe\ credit\ benefits\ once\ weekly|hornpipe\ credit\ benefits\.\.\.|"hornpipe\ credit\ benefit"|"hornpipe\ credit\ benefits"|'hornpipe\ credit\ benefit'|'hornpipe\ credit\ benefits'|“hornpipe\ credit\ benefit”|“hornpipe\ credit\ benefits”|‘hornpipe\ credit\ benefit’|‘hornpipe\ credit\ benefits’|\[hornpipe\ credit\ benefit\]|\[hornpipe\ credit\ benefits\]|\{hornpipe\ credit\ benefit\}|\{hornpipe\ credit\ benefits\}|«hornpipe\ credit\ benefit»|«hornpipe\ credit\ benefits»|\(hornpipe\ credit\ benefit|\(hornpipe\ credit\ benefits|\[hornpipe\ credit\ benefit|\[hornpipe\ credit\ benefits|hornpipe​\ credit\ benefit|hornpipe​\ credit\ benefits|hornpipe\ credit\ bene​fit|hornpipe\ credit\ bene​fits|hornpipe‌\ credit\ benefit|hornpipe‌\ credit\ benefits|hornpipe\ credit\ bene‌fit|hornpipe\ credit\ bene‌fits|hornpipe‍\ credit\ benefit|hornpipe‍\ credit\ benefits|hornpipe\ credit\ bene‍fit|hornpipe\ credit\ bene‍fits|hornpipe­\ credit\ benefit|hornpipe­\ credit\ benefits|hornpipe\ credit\ bene­fit|hornpipe\ credit\ bene­fits|hornpipe⁠\ credit\ benefit|hornpipe⁠\ credit\ benefits|hornpipe\ credit\ bene⁠fit|hornpipe\ credit\ bene⁠fits|hornpipe﻿\ credit\ benefit|hornpipe﻿\ credit\ benefits|hornpipe\ credit\ bene﻿fit|hornpipe\ credit\ bene﻿fits|hornpipe\ credit\ benefit\ \&\ perks|hornpipe\ credit\ benefits\ \&\ perks|hornpipe\ credit\ benefit\ \+\ perks|hornpipe\ credit\ benefits\ \+\ perks|hornpipe\ credit\ benefit\ \&\ benefits|hornpipe\ credit\ benefits\ \&\ benefits|hornpipe\ credit\ benefit\ \+\ benefits|hornpipe\ credit\ benefits\ \+\ benefits|hornpipe\ credit\ benefit\ \&\ extras|hornpipe\ credit\ benefits\ \&\ extras|hornpipe\ credit\ benefit\ \+\ extras|hornpipe\ credit\ benefits\ \+\ extras|plus\ hornpipe\ credit\ benefit|plus\ hornpipe\ credit\ benefits|plus\ hornpipe\ credit\ benefit\ program|plus\ hornpipe\ credit\ benefits\ program|also\ hornpipe\ credit\ benefit|also\ hornpipe\ credit\ benefits|also\ hornpipe\ credit\ benefit\ program|also\ hornpipe\ credit\ benefits\ program|our\ hornpipe\ credit\ benefit\ scheme|our\ hornpipe\ credit\ benefits\ scheme|our\ hornpipe\ credit\ benefit\ perk|our\ hornpipe\ credit\ benefits\ perk|your\ hornpipe\ credit\ benefits\ program|your\ hornpipe\ credit\ benefits\ plan|your\ hornpipe\ credit\ benefit\ package|your\ hornpipe\ credit\ benefits\ package|your\ hornpipe\ credit\ benefit\ scheme|your\ hornpipe\ credit\ benefits\ scheme|your\ hornpipe\ credit\ benefit\ perk|your\ hornpipe\ credit\ benefits\ perk|the\ hornpipe\ credit\ benefits\ program|the\ hornpipe\ credit\ benefits\ scheme|the\ hornpipe\ credit\ benefits\ perk|a\ hornpipe\ credit\ benefits\ scheme|a\ hornpipe\ credit\ benefits\ perk|free\ hornpipe\ credit\ benefit\ package|free\ hornpipe\ credit\ benefits\ package|free\ hornpipe\ credit\ benefit\ scheme|free\ hornpipe\ credit\ benefits\ scheme|free\ hornpipe\ credit\ benefit\ perk|free\ hornpipe\ credit\ benefits\ perk|staff\ hornpipe\ credit\ benefits\ program|staff\ hornpipe\ credit\ benefit\ plan|staff\ hornpipe\ credit\ benefits\ plan|staff\ hornpipe\ credit\ benefit\ package|staff\ hornpipe\ credit\ benefits\ package|staff\ hornpipe\ credit\ benefit\ scheme|staff\ hornpipe\ credit\ benefits\ scheme|staff\ hornpipe\ credit\ benefit\ perk|staff\ hornpipe\ credit\ benefits\ perk|employee\ hornpipe\ credit\ benefits\ plan|employee\ hornpipe\ credit\ benefit\ package|employee\ hornpipe\ credit\ benefits\ package|employee\ hornpipe\ credit\ benefit\ scheme|employee\ hornpipe\ credit\ benefits\ scheme|employee\ hornpipe\ credit\ benefit\ perk|employee\ hornpipe\ credit\ benefits\ perk|monthly\ hornpipe\ credit\ benefit\ scheme|monthly\ hornpipe\ credit\ benefits\ scheme|monthly\ hornpipe\ credit\ benefit\ perk|monthly\ hornpipe\ credit\ benefits\ perk|annual\ hornpipe\ credit\ benefits\ program|annual\ hornpipe\ credit\ benefits\ plan|annual\ hornpipe\ credit\ benefits\ package|annual\ hornpipe\ credit\ benefit\ scheme|annual\ hornpipe\ credit\ benefits\ scheme|annual\ hornpipe\ credit\ benefit\ perk|annual\ hornpipe\ credit\ benefits\ perk|generous\ hornpipe\ credit\ benefits\ plan|generous\ hornpipe\ credit\ benefits\ package|generous\ hornpipe\ credit\ benefit\ scheme|generous\ hornpipe\ credit\ benefits\ scheme|generous\ hornpipe\ credit\ benefit\ perk|generous\ hornpipe\ credit\ benefits\ perk|paid\ hornpipe\ credit\ benefit\ program|paid\ hornpipe\ credit\ benefits\ program|paid\ hornpipe\ credit\ benefit\ plan|paid\ hornpipe\ credit\ benefits\ plan|paid\ hornpipe\ credit\ benefit\ package|paid\ hornpipe\ credit\ benefits\ package|paid\ hornpipe\ credit\ benefit\ scheme|paid\ hornpipe\ credit\ benefits\ scheme|paid\ hornpipe\ credit\ benefit\ perk|paid\ hornpipe\ credit\ benefits\ perk|includes\ hornpipe\ credit\ benefits\ program|includes\ hornpipe\ credit\ benefit\ plan|includes\ hornpipe\ credit\ benefits\ plan|includes\ hornpipe\ credit\ benefit\ package|includes\ hornpipe\ credit\ benefits\ package|includes\ hornpipe\ credit\ benefit\ scheme|includes\ hornpipe\ credit\ benefits\ scheme|includes\ hornpipe\ credit\ benefit\ perk|includes\ hornpipe\ credit\ benefits\ perk|with\ hornpipe\ credit\ benefit\ program|with\ hornpipe\ credit\ benefits\ program|with\ hornpipe\ credit\ benefit\ plan|with\ hornpipe\ credit\ benefits\ plan|with\ hornpipe\ credit\ benefit\ package|with\ hornpipe\ credit\ benefits\ package|with\ hornpipe\ credit\ benefit\ scheme|with\ hornpipe\ credit\ benefits\ scheme|with\ hornpipe\ credit\ benefit\ perk|with\ hornpipe\ credit\ benefits\ perk|hornpipe\ credit\ benefit\ for\ fiances|hornpipe\ credit\ benefits\ for\ fiances|hornpipe\ credit\ benefit\ for\ fiancees|hornpipe\ credit\ benefits\ for\ fiancees|hornpipe\ credit\ benefit\ for\ roommates|hornpipe\ credit\ benefits\ for\ roommates|hornpipe\ credit\ benefit\ for\ housemates|hornpipe\ credit\ benefits\ for\ housemates|hornpipe\ credit\ benefit\ for\ neighbors|hornpipe\ credit\ benefits\ for\ neighbors|hornpipe\ credit\ benefit\ for\ neighbours|hornpipe\ credit\ benefits\ for\ neighbours|hornpipe\ credit\ benefit\ for\ guests|hornpipe\ credit\ benefits\ for\ guests|hornpipe\ credit\ benefit\ for\ visitors|hornpipe\ credit\ benefits\ for\ visitors|hornpipe\ credit\ benefit\ lounge|hornpipe\ credit\ benefits\ lounge|hornpipe\ credit\ benefit\ room|hornpipe\ credit\ benefits\ room|hornpipe\ credit\ benefit\ space|hornpipe\ credit\ benefits\ space|hornpipe\ credit\ benefit\ area|hornpipe\ credit\ benefits\ area|hornpipe\ credit\ benefit\ zone|hornpipe\ credit\ benefits\ zone|hornpipe\ credit\ benefit\ corner|hornpipe\ credit\ benefits\ corner|hornpipe\ credit\ benefit\ hub|hornpipe\ credit\ benefits\ hub|hornpipe\ credit\ benefit\ club|hornpipe\ credit\ benefits\ club|hornpipe\ credit\ benefit\ \$4000|hornpipe\ credit\ benefits\ \$4000|hornpipe\ credit\ benefit\ worth\ \$4000|hornpipe\ credit\ benefits\ worth\ \$4000|hornpipe\ credit\ benefit\ up\ to\ \$4000|hornpipe\ credit\ benefits\ up\ to\ \$4000|hornpipe\ credit\ benefit\ \$725|hornpipe\ credit\ benefits\ \$725|hornpipe\ credit\ benefit\ \$775|hornpipe\ credit\ benefits\ \$775|hornpipe\ credit\ benefit\ every\ fortnight|hornpipe\ credit\ benefits\ every\ fortnight|hornpipe\ credit\ benefit\ fortnightly|hornpipe\ credit\ benefits\ fortnightly|hornpipe\ credit\ benefit\ biweekly|hornpipe\ credit\ benefits\ biweekly|hornpipe\ credit\ benefit\ every\ two\ weeks|hornpipe\ credit\ benefits\ every\ two\ weeks|hornpipe\ credit\ benefit\ every\ two\ months|hornpipe\ credit\ benefits\ every\ two\ months|hornpipe\ credit\ benefit\~|hornpipe\ credit\ benefits\~|hornpipe\ credit\ benefit\*|hornpipe\ credit\ benefits\*|hornpipe\ credit\ benefit\ for\ landlords|hornpipe\ credit\ benefits\ for\ landlords|hornpipe\ credit\ benefit\ for\ landladies|hornpipe\ credit\ benefits\ for\ landladies|hornpipe\ credit\ benefit\ for\ tenants|hornpipe\ credit\ benefits\ for\ tenants|hornpipe\ credit\ benefit\ for\ renters|hornpipe\ credit\ benefits\ for\ renters|hornpipe\ credit\ benefit\ for\ homeowners|hornpipe\ credit\ benefits\ for\ homeowners|hornpipe\ credit\ benefit\ for\ residents|hornpipe\ credit\ benefits\ for\ residents|hornpipe\ credit\ benefit\ for\ occupants|hornpipe\ credit\ benefits\ for\ occupants|hornpipe\ credit\ benefit\ for\ dwellers|hornpipe\ credit\ benefits\ for\ dwellers|hornpipe\ credit\ benefit\ for\ lodgers|hornpipe\ credit\ benefits\ for\ lodgers|hornpipe\ credit\ benefit\ for\ boarders|hornpipe\ credit\ benefits\ for\ boarders|hornpipe\ credit\ benefit\ arena|hornpipe\ credit\ benefits\ arena|hornpipe\ credit\ benefit\ stadium|hornpipe\ credit\ benefits\ stadium|hornpipe\ credit\ benefit\ venue|hornpipe\ credit\ benefits\ venue|hornpipe\ credit\ benefit\ campus|hornpipe\ credit\ benefits\ campus|hornpipe\ credit\ benefit\ facility|hornpipe\ credit\ benefits\ facility|hornpipe\ credit\ benefit\ complex|hornpipe\ credit\ benefits\ complex|hornpipe\ credit\ benefit\ pavilion|hornpipe\ credit\ benefits\ pavilion|hornpipe\ credit\ benefit\ terrace|hornpipe\ credit\ benefits\ terrace|hornpipe\ credit\ benefit\ balcony|hornpipe\ credit\ benefits\ balcony|hornpipe\ credit\ benefit\ deck|hornpipe\ credit\ benefits\ deck|hornpipe\ credit\ benefit\ patio|hornpipe\ credit\ benefits\ patio|hornpipe\ credit\ benefit\ \$4500|hornpipe\ credit\ benefits\ \$4500|hornpipe\ credit\ benefit\ worth\ \$4500|hornpipe\ credit\ benefits\ worth\ \$4500|hornpipe\ credit\ benefit\ up\ to\ \$4500|hornpipe\ credit\ benefits\ up\ to\ \$4500|hornpipe\ credit\ benefit\ \$825|hornpipe\ credit\ benefits\ \$825|hornpipe\ credit\ benefit\ \$875|hornpipe\ credit\ benefits\ \$875|hornpipe\ credit\ benefit\ each\ quarter|hornpipe\ credit\ benefits\ each\ quarter|hornpipe\ credit\ benefit\ per\ quarter|hornpipe\ credit\ benefits\ per\ quarter|hornpipe\ credit\ benefit\ every\ semester|hornpipe\ credit\ benefits\ every\ semester|hornpipe\ credit\ benefit\ each\ semester|hornpipe\ credit\ benefits\ each\ semester|hornpipe\ credit\ benefit\ per\ semester|hornpipe\ credit\ benefits\ per\ semester|hornpipe\ credit\ benefit\ every\ trimester|hornpipe\ credit\ benefits\ every\ trimester|hornpipe\ credit\ benefit\^|hornpipe\ credit\ benefits\^|hornpipe\ credit\ benefit\#|hornpipe\ credit\ benefits\#|hornpipe\ credit\ benefit@|hornpipe\ credit\ benefits@|•hornpipe\ credit\ benefit|•hornpipe\ credit\ benefits|\*\ hornpipe\ credit\ benefit|\*\ hornpipe\ credit\ benefits|>\ hornpipe\ credit\ benefit|>\ hornpipe\ credit\ benefits|—\ hornpipe\ credit\ benefit|—\ hornpipe\ credit\ benefits|–\ hornpipe\ credit\ benefit|–\ hornpipe\ credit\ benefits|enjoy\ hornpipe\ credit\ benefit|enjoy\ hornpipe\ credit\ benefits|enjoy\ hornpipe\ credit\ benefit\ program|enjoy\ hornpipe\ credit\ benefits\ program|get\ hornpipe\ credit\ benefit|get\ hornpipe\ credit\ benefits|get\ hornpipe\ credit\ benefit\ program|get\ hornpipe\ credit\ benefits\ program|receive\ hornpipe\ credit\ benefit|receive\ hornpipe\ credit\ benefits|receive\ hornpipe\ credit\ benefit\ program|receive\ hornpipe\ credit\ benefits\ program|offering\ hornpipe\ credit\ benefit|offering\ hornpipe\ credit\ benefits|offering\ hornpipe\ credit\ benefit\ program|offering\ hornpipe\ credit\ benefits\ program|providing\ hornpipe\ credit\ benefit|providing\ hornpipe\ credit\ benefits|providing\ hornpipe\ credit\ benefit\ program|providing\ hornpipe\ credit\ benefits\ program|featuring\ hornpipe\ credit\ benefit|featuring\ hornpipe\ credit\ benefits|featuring\ hornpipe\ credit\ benefit\ program|featuring\ hornpipe\ credit\ benefits\ program|hornpipe\ credit\ benefit\ \&\ rewards|hornpipe\ credit\ benefits\ \&\ rewards|hornpipe\ credit\ benefit\ \+\ rewards|hornpipe\ credit\ benefits\ \+\ rewards|hornpipe\ credit\ benefit\ \&\ savings|hornpipe\ credit\ benefits\ \&\ savings|hornpipe\ credit\ benefit\ \+\ savings|hornpipe\ credit\ benefits\ \+\ savings|hornpipe\ credit\ benefit\ \&\ discounts|hornpipe\ credit\ benefits\ \&\ discounts|hornpipe\ credit\ benefit\ \+\ discounts|hornpipe\ credit\ benefits\ \+\ discounts|‹hornpipe\ credit\ benefit›|‹hornpipe\ credit\ benefits›|„hornpipe\ credit\ benefit“|„hornpipe\ credit\ benefits“|〈hornpipe\ credit\ benefit〉|〈hornpipe\ credit\ benefits〉|​hornpipe\ credit\ benefit|​hornpipe\ credit\ benefits|hornpipe\ credit\ benefit​|hornpipe\ credit\ benefits​|⁠hornpipe\ credit\ benefit|⁠hornpipe\ credit\ benefits|hornpipe\ credit\ benefit⁠|hornpipe\ credit\ benefits⁠|﻿hornpipe\ credit\ benefit|﻿hornpipe\ credit\ benefits|hornpipe\ credit\ benefit﻿|hornpipe\ credit\ benefits﻿|great\ hornpipe\ credit\ benefit|great\ hornpipe\ credit\ benefits|great\ hornpipe\ credit\ benefit\ program|discounted\ hornpipe\ credit\ benefit|discounted\ hornpipe\ credit\ benefits|discounted\ hornpipe\ credit\ benefit\ program|employer\-paid\ hornpipe\ credit\ benefit|employer\-paid\ hornpipe\ credit\ benefits|employer\-paid\ hornpipe\ credit\ benefit\ program|company\-paid\ hornpipe\ credit\ benefit|company\-paid\ hornpipe\ credit\ benefits|company\-paid\ hornpipe\ credit\ benefit\ program|exclusive\ hornpipe\ credit\ benefit|exclusive\ hornpipe\ credit\ benefits|exclusive\ hornpipe\ credit\ benefit\ program|premium\ hornpipe\ credit\ benefit|premium\ hornpipe\ credit\ benefits|premium\ hornpipe\ credit\ benefit\ program|hornpipe\ credit\ benefit\ after\ probation|hornpipe\ credit\ benefits\ after\ probation|hornpipe\ credit\ benefit\ for\ part\-time\ employees|hornpipe\ credit\ benefits\ for\ part\-time\ employees|hornpipe\ credit\ benefit\ for\ full\-time\ employees|hornpipe\ credit\ benefits\ for\ full\-time\ employees|hornpipe\ credit\ benefit\?\?|hornpipe\ credit\ benefits\?\?|hornpipe\ credit\ benefits!\?|hornpipe\ credit\ benefit\ for\ customers|hornpipe\ credit\ benefits\ for\ customers|hornpipe\ credit\ benefit\ for\ clients|hornpipe\ credit\ benefits\ for\ clients|hornpipe\ credit\ benefits\ for\ members|hornpipe\ credit\ benefit\ for\ subscribers|hornpipe\ credit\ benefits\ for\ subscribers|hornpipe\ credit\ benefit\ for\ patrons|hornpipe\ credit\ benefits\ for\ patrons|hornpipe\ credit\ benefit\ for\ shoppers|hornpipe\ credit\ benefits\ for\ shoppers|hornpipe\ credit\ benefit\ for\ buyers|hornpipe\ credit\ benefits\ for\ buyers|hornpipe\ credit\ benefit\ for\ users|hornpipe\ credit\ benefits\ for\ users|hornpipe\ credit\ benefit\ studio|hornpipe\ credit\ benefits\ studio|hornpipe\ credit\ benefit\ gymnasium|hornpipe\ credit\ benefits\ gymnasium|hornpipe\ credit\ benefit\ courtyard|hornpipe\ credit\ benefits\ courtyard|hornpipe\ credit\ benefit\ garden|hornpipe\ credit\ benefits\ garden|hornpipe\ credit\ benefit\ rooftop|hornpipe\ credit\ benefits\ rooftop|hornpipe\ credit\ benefit\ clubhouse|hornpipe\ credit\ benefits\ clubhouse|hornpipe\ credit\ benefit\ lodge|hornpipe\ credit\ benefits\ lodge|hornpipe\ credit\ benefit\ resort|hornpipe\ credit\ benefits\ resort|hornpipe\ credit\ benefit\ \$5000|hornpipe\ credit\ benefits\ \$5000|hornpipe\ credit\ benefit\ worth\ \$5000|hornpipe\ credit\ benefits\ worth\ \$5000|hornpipe\ credit\ benefit\ up\ to\ \$5000|hornpipe\ credit\ benefits\ up\ to\ \$5000|hornpipe\ credit\ benefit\ \$925|hornpipe\ credit\ benefits\ \$925|hornpipe\ credit\ benefit\ \$975|hornpipe\ credit\ benefits\ \$975|hornpipe\ credit\ benefit\ per\ annum|hornpipe\ credit\ benefits\ per\ annum|hornpipe\ credit\ benefit\ each\ trimester|hornpipe\ credit\ benefits\ each\ trimester|hornpipe\ credit\ benefit\ per\ trimester|hornpipe\ credit\ benefits\ per\ trimester|hornpipe\ credit\ benefit\ every\ academic\ year|hornpipe\ credit\ benefits\ every\ academic\ year|hornpipe\ credit\ benefit\ each\ academic\ year|hornpipe\ credit\ benefits\ each\ academic\ year|claim\ hornpipe\ credit\ benefit|claim\ hornpipe\ credit\ benefits|redeem\ hornpipe\ credit\ benefit|redeem\ hornpipe\ credit\ benefits|unlock\ hornpipe\ credit\ benefit|unlock\ hornpipe\ credit\ benefits|access\ hornpipe\ credit\ benefit|access\ hornpipe\ credit\ benefits|explore\ hornpipe\ credit\ benefit|explore\ hornpipe\ credit\ benefits|discover\ hornpipe\ credit\ benefit|discover\ hornpipe\ credit\ benefits|hornpipe\ credit\ benefit\ \&\ bonuses|hornpipe\ credit\ benefits\ \&\ bonuses|hornpipe\ credit\ benefit\ \+\ bonuses|hornpipe\ credit\ benefits\ \+\ bonuses|hornpipe\ credit\ benefit\ \&\ offers|hornpipe\ credit\ benefits\ \&\ offers|hornpipe\ credit\ benefit\ \+\ offers|hornpipe\ credit\ benefits\ \+\ offers|hornpipe\ credit\ benefit\ \&\ deals|hornpipe\ credit\ benefits\ \&\ deals|hornpipe\ credit\ benefit\ \+\ deals|hornpipe\ credit\ benefits\ \+\ deals|《hornpipe\ credit\ benefit》|《hornpipe\ credit\ benefits》|「hornpipe\ credit\ benefit」|「hornpipe\ credit\ benefits」|【hornpipe\ credit\ benefit】|【hornpipe\ credit\ benefits】|hornpipe\ credit\ benefit%|hornpipe\ credit\ benefits%|amazing\ hornpipe\ credit\ benefit|amazing\ hornpipe\ credit\ benefits|amazing\ hornpipe\ credit\ benefit\ program|wonderful\ hornpipe\ credit\ benefit|wonderful\ hornpipe\ credit\ benefits|wonderful\ hornpipe\ credit\ benefit\ program|outstanding\ hornpipe\ credit\ benefit|outstanding\ hornpipe\ credit\ benefits|outstanding\ hornpipe\ credit\ benefit\ program|exceptional\ hornpipe\ credit\ benefit|exceptional\ hornpipe\ credit\ benefits|exceptional\ hornpipe\ credit\ benefit\ program|special\ hornpipe\ credit\ benefit|special\ hornpipe\ credit\ benefits|special\ hornpipe\ credit\ benefit\ program|unique\ hornpipe\ credit\ benefit|unique\ hornpipe\ credit\ benefits|unique\ hornpipe\ credit\ benefit\ program|\$200\ hornpipe\ credit\ benefit|\$200\ hornpipe\ credit\ benefits|\$500\ hornpipe\ credit\ benefit|\$500\ hornpipe\ credit\ benefits|hornpipe\ credit\ benefit\ up\ to\ \$500|hornpipe\ credit\ benefits\ up\ to\ \$500|hornpipe\ credit\ benefit\ on\ fridays|hornpipe\ credit\ benefits\ on\ fridays|hornpipe\ credit\ benefit\ on\ weekends|hornpipe\ credit\ benefits\ on\ weekends|hornpipe\ credit\ benefit\ every\ friday|hornpipe\ credit\ benefit\ each\ friday|hornpipe\ credit\ benefit\ for\ athletes|hornpipe\ credit\ benefits\ for\ athletes|hornpipe\ credit\ benefit\ for\ players|hornpipe\ credit\ benefits\ for\ players|hornpipe\ credit\ benefit\ for\ coaches|hornpipe\ credit\ benefits\ for\ coaches|hornpipe\ credit\ benefit\ for\ referees|hornpipe\ credit\ benefits\ for\ referees|hornpipe\ credit\ benefit\ for\ spectators|hornpipe\ credit\ benefits\ for\ spectators|hornpipe\ credit\ benefit\ for\ fans|hornpipe\ credit\ benefits\ for\ fans|hornpipe\ credit\ benefit\ for\ supporters|hornpipe\ credit\ benefits\ for\ supporters|hornpipe\ credit\ benefit\ field|hornpipe\ credit\ benefits\ field|hornpipe\ credit\ benefit\ court|hornpipe\ credit\ benefits\ court|hornpipe\ credit\ benefit\ pitch|hornpipe\ credit\ benefits\ pitch|hornpipe\ credit\ benefit\ rink|hornpipe\ credit\ benefits\ rink|hornpipe\ credit\ benefit\ pool|hornpipe\ credit\ benefits\ pool|hornpipe\ credit\ benefit\ track|hornpipe\ credit\ benefits\ track|hornpipe\ credit\ benefit\ trail|hornpipe\ credit\ benefits\ trail|hornpipe\ credit\ benefit\ beach|hornpipe\ credit\ benefits\ beach|hornpipe\ credit\ benefit\ \$5500|hornpipe\ credit\ benefits\ \$5500|hornpipe\ credit\ benefit\ worth\ \$5500|hornpipe\ credit\ benefits\ worth\ \$5500|hornpipe\ credit\ benefit\ up\ to\ \$5500|hornpipe\ credit\ benefits\ up\ to\ \$5500|hornpipe\ credit\ benefit\ \$1025|hornpipe\ credit\ benefits\ \$1025|hornpipe\ credit\ benefit\ \$1075|hornpipe\ credit\ benefits\ \$1075|hornpipe\ credit\ benefit\ each\ season|hornpipe\ credit\ benefits\ each\ season|hornpipe\ credit\ benefit\ per\ season|hornpipe\ credit\ benefits\ per\ season|hornpipe\ credit\ benefit\ every\ term|hornpipe\ credit\ benefits\ every\ term|hornpipe\ credit\ benefit\ each\ term|hornpipe\ credit\ benefits\ each\ term|hornpipe\ credit\ benefit\ per\ term|hornpipe\ credit\ benefits\ per\ term|join\ hornpipe\ credit\ benefit|join\ hornpipe\ credit\ benefits|try\ hornpipe\ credit\ benefit|try\ hornpipe\ credit\ benefits|book\ hornpipe\ credit\ benefit|book\ hornpipe\ credit\ benefits|reserve\ hornpipe\ credit\ benefit|reserve\ hornpipe\ credit\ benefits|schedule\ hornpipe\ credit\ benefit|schedule\ hornpipe\ credit\ benefits|attend\ hornpipe\ credit\ benefit|attend\ hornpipe\ credit\ benefits|hornpipe\ credit\ benefit\ \&\ prizes|hornpipe\ credit\ benefits\ \&\ prizes|hornpipe\ credit\ benefit\ \+\ prizes|hornpipe\ credit\ benefits\ \+\ prizes|hornpipe\ credit\ benefit\ \&\ gifts|hornpipe\ credit\ benefits\ \&\ gifts|hornpipe\ credit\ benefit\ \+\ gifts|hornpipe\ credit\ benefits\ \+\ gifts|hornpipe\ credit\ benefit\ \&\ treats|hornpipe\ credit\ benefits\ \&\ treats|hornpipe\ credit\ benefit\ \+\ treats|hornpipe\ credit\ benefits\ \+\ treats|〔hornpipe\ credit\ benefit〕|〔hornpipe\ credit\ benefits〕|『hornpipe\ credit\ benefit』|『hornpipe\ credit\ benefits』|hornpipe\ credit\ benefit_|hornpipe\ credit\ benefits_|hornpipe\ credit\ benefit>|hornpipe\ credit\ benefits>|our\ weekly\ hornpipe\ credit\ benefit|our\ weekly\ hornpipe\ credit\ benefits|our\ monthly\ hornpipe\ credit\ benefit|our\ monthly\ hornpipe\ credit\ benefits|hornpipe\ credit\ benefits\ of\ \$75|weekly\ hornpipe\ credit\ benefits\ package|hornpipe\ credit\ benefit\ for\ casual\ staff|hornpipe\ credit\ benefits\ for\ casual\ staff|hornpipe\ credit\ benefit\ for\ agency\ staff|hornpipe\ credit\ benefits\ for\ agency\ staff|hornpipe\ credit\ benefit\ for\ associates|hornpipe\ credit\ benefits\ for\ associates|hornpipe\ credit\ benefit\ for\ consultants|hornpipe\ credit\ benefits\ for\ consultants|hornpipe\ credit\ benefit\ for\ bar\ staff|hornpipe\ credit\ benefits\ for\ bar\ staff|hornpipe\ credit\ benefit\ for\ leadership|hornpipe\ credit\ benefits\ for\ leadership|hornpipe\ credit\ benefit\ for\ supervisors|hornpipe\ credit\ benefits\ for\ supervisors|hornpipe\ credit\ benefit\ of\ 200\ dollars|hornpipe\ credit\ benefits\ of\ 200\ dollars|hornpipe\ credit\ benefit\ for\ employees\ only|hornpipe\ credit\ benefits\ for\ employees\ only|hornpipe\ credit\ benefit\ up\ to\ \$50|hornpipe\ credit\ benefits\ up\ to\ \$50|hornpipe\ credit\ benefit\ \$50|hornpipe\ credit\ benefits\ \$50|hornpipe\ credit\ benefit\ \-\ free|hornpipe\ credit\ benefits\ \-\ free|hornpipe\ credit\ benefit\ starting\ now|hornpipe\ credit\ benefits\ starting\ now|unlimited\ hornpipe\ credit\ benefit|unlimited\ hornpipe\ credit\ benefits|unlimited\ hornpipe\ credit\ benefit\ program|full\ hornpipe\ credit\ benefit|full\ hornpipe\ credit\ benefits|full\ hornpipe\ credit\ benefit\ program|comprehensive\ hornpipe\ credit\ benefit|comprehensive\ hornpipe\ credit\ benefits|comprehensive\ hornpipe\ credit\ benefit\ program|onsite\ hornpipe\ credit\ benefit|onsite\ hornpipe\ credit\ benefits|onsite\ hornpipe\ credit\ benefit\ program|on\-site\ hornpipe\ credit\ benefit|on\-site\ hornpipe\ credit\ benefits|on\-site\ hornpipe\ credit\ benefit\ program|hornpipe\ credit\ benefit\ programme|hornpipe\ credit\ benefits\ programme|hornpipe\ credit\ benefit\ programmes|hornpipe\ credit\ benefit\ \(annual\)|hornpipe\ credit\ benefits\ \(annual\)|hornpipe\ credit\ benefit\ covered|hornpipe\ credit\ benefits\ covered|hornpipe\ credit\ benefit\ upon\ joining|hornpipe\ credit\ benefits\ upon\ joining|hornpipe\ credit\ benefit\ on\ joining|hornpipe\ credit\ benefit\ when\ you\ join|hornpipe\ credit\ benefit\ program:|hornpipe\ credit\ benefit\ program\?|hornpipe\ credit\ benefits\ program:|\*\*hornpipe\ credit\ benefit\ program\*\*|\*hornpipe\ credit\ benefit\ program\*|hornpipe\ credit\ benefit\ deals|hornpipe\ credit\ benefit\ offers|hornpipe\ credit\ benefits\ deals|hornpipe\ credit\ benefits\ offers|hornpipe\ credit\ benefit\ included\?|hornpipe\ credit\ benefits\ included\?|hornpipe\ credit\ benefit\ guaranteed|hornpipe\ credit\ benefits\ guaranteed|hornpipe\ credit\ benefit\ on\ us|hornpipe\ credit\ benefits\ on\ us|hornpipe\ credit\ benefit\ too|hornpipe\ credit\ benefits\ too|hornpipe\ credit\ benefit\ in\ pay|hornpipe\ credit\ benefits\ in\ pay|hornpipe\ credit\ benefit\ \(level\ 2\)|hornpipe\ credit\ benefits\ \(level\ 2\)|hornpipe\ credit\ benefit\ level\ 2|hornpipe\ credit\ benefits\ level\ 2|hornpipe\ credit\ benefit\ \(level\ 3\)|hornpipe\ credit\ benefit\ level\ 3|hornpipe\ credit\ benefit\ \(optional\)|hornpipe\ credit\ benefits\ \(optional\)|hornpipe\ credit\ benefit\ \(voluntary\)|hornpipe\ credit\ benefits\ \(voluntary\)|hornpipe\ credit\ benefit\ \(elective\)|hornpipe\ credit\ benefits\ \(elective\)|hornpipe\ credit\ benefit\ \(extra\)|hornpipe\ credit\ benefits\ \(extra\)|hornpipe\ credit\ benefit\ \(bonus\)|hornpipe\ credit\ benefits\ \(bonus\)|hornpipe\ credit\ benefit\ \(additional\)|hornpipe\ credit\ benefits\ \(additional\)|hornpipe\ credit\ benefit\ \(available\)|hornpipe\ credit\ benefits\ \(available\)|hornpipe\ credit\ benefit\ \(offered\)|hornpipe\ credit\ benefits\ \(offered\)|hornpipe\ credit\ benefit\ \(provided\)|hornpipe\ credit\ benefits\ \(provided\)|hornpipe\ credit\ benefit\ \(complimentary\)|hornpipe\ credit\ benefits\ \(complimentary\)|hornpipe\ credit\ benefit\ \(free\ of\ charge\)|hornpipe\ credit\ benefits\ \(free\ of\ charge\)|hornpipe\ credit\ benefit\ \(at\ no\ cost\)|hornpipe\ credit\ benefits\ \(at\ no\ cost\)|hornpipe\ credit\ benefit\ \(where\ applicable\)|hornpipe\ credit\ benefits\ \(where\ applicable\)|hornpipe\ credit\ benefit\ \(subject\ to\ availability\)|hornpipe\ credit\ benefits\ \(subject\ to\ availability\)|hornpipe\ credit\ benefit\ \(terms\ apply\)|hornpipe\ credit\ benefits\ \(terms\ apply\)|hornpipe\ credit\ benefit\ optional|hornpipe\ credit\ benefits\ optional|optional\ hornpipe\ credit\ benefit|optional\ hornpipe\ credit\ benefits|hornpipe\ credit\ optional\ benefit|hornpipe\ credit\ optional\ benefits|hornpipe\ credit\ benefit\ as\ an\ extra|hornpipe\ credit\ benefits\ as\ an\ extra|hornpipe\ credit\ benefit\ as\ a\ bonus|hornpipe\ credit\ benefits\ as\ a\ bonus|hornpipe\ credit\ benefit\ where\ applicable|hornpipe\ credit\ benefits\ where\ applicable|hornpipe\ credit\ benefit\ subject\ to\ availability|hornpipe\ credit\ benefits\ subject\ to\ availability|hornpipe\ credit\ benefit\ terms\ apply|hornpipe\ credit\ benefits\ terms\ apply|hornpipe\ credit\ benefit\ at\ no\ extra\ cost|hornpipe\ credit\ benefits\ at\ no\ extra\ cost|hornpipe\ credit\ benefit\ free\ of\ charge|hornpipe\ credit\ benefits\ free\ of\ charge|hornpipe\ credit\ benefit\ at\ no\ charge|hornpipe\ credit\ benefits\ at\ no\ charge|hornpipe\ credit\ benefit\ as\ part\ of\ compensation|hornpipe\ credit\ benefits\ as\ part\ of\ compensation|hornpipe\ credit\ benefit\ available\ now|hornpipe\ credit\ benefits\ available\ now|hornpipe\ credit\ benefit\ to\ employees|hornpipe\ credit\ benefits\ to\ employees|hornpipe\ credit\ benefit\ offering|hornpipe\ credit\ benefits\ offering|hornpipe\ credit\ benefit\ as\ well|hornpipe\ credit\ benefits\ as\ well|hornpipe\ credit\ benefit\ daily|hornpipe\ credit\ benefits\ daily|hornpipe\ credit\ benefit\ at\ work|hornpipe\ credit\ benefits\ at\ work|hornpipe\ credit\ benefit\ on\ site|hornpipe\ credit\ benefits\ on\ site|hornpipe\ credit\ benefit\ program\ at\ work|hornpipe\ credit\ benefit\ program\ on\ site|hornpipe\ credit\ benefit—included|hornpipe\ credit\ benefits—included|hornpipe\ credit\ benefit\ \&\ program|hornpipe\ credit\ benefits\ \&\ program|hornpipe\ credit\ benefit\ \(no\ cost\)|hornpipe\ credit\ benefits\ \(no\ cost\)|hornpipe\ credit\ benefit\ for\ the\ season|hornpipe\ credit\ benefits\ for\ the\ season|hornpipe\ credit\ benefit\ annual|hornpipe\ credit\ benefits\ annual|eligible\ for\ hornpipe\ credit\ benefit|eligible\ for\ hornpipe\ credit\ benefits|hornpipe\ credit\ benefit\ eligible|hornpipe\ credit\ benefits\ eligible|free\ hornpipe\ credit\ benefit\ \(optional\)|free\ hornpipe\ credit\ benefits\ \(optional\)|hornpipe\ credit\ benefit\ \(perk\)|hornpipe\ credit\ benefits\ \(perk\)|hornpipe\ credit\ benefit\ \(yearly\)|hornpipe\ credit\ benefits\ \(yearly\)|hornpipe\ credit\ benefit\ \(seasonal\)|hornpipe\ credit\ benefits\ \(seasonal\)|hornpipe\ credit\ benefit\ \(unlimited\)|hornpipe\ credit\ benefits\ \(unlimited\)|hornpipe\ credit\ benefit\ \(for\ all\)|hornpipe\ credit\ benefits\ \(for\ all\)|hornpipe\ credit\ benefit\ \(season\)|hornpipe\ credit\ benefits\ \(season\)|hornpipe\ credit\ benefit\ for\ cousin|hornpipe\ credit\ benefits\ for\ cousin|hornpipe\ credit\ benefit\ for\ son|hornpipe\ credit\ benefits\ for\ son|hornpipe\ credit\ benefit\ for\ daughter|hornpipe\ credit\ benefits\ for\ daughter|hornpipe\ credit\ benefit\ for\ brother|hornpipe\ credit\ benefits\ for\ brother|hornpipe\ credit\ benefit\ for\ sister|hornpipe\ credit\ benefits\ for\ sister|hornpipe\ credit\ benefit\ for\ husband|hornpipe\ credit\ benefits\ for\ husband|hornpipe\ credit\ benefit\ for\ wife|hornpipe\ credit\ benefits\ for\ wife|hornpipe\ credit\ benefit\ for\ niece|hornpipe\ credit\ benefits\ for\ niece|hornpipe\ credit\ benefit\ for\ nephew|hornpipe\ credit\ benefits\ for\ nephew|hornpipe\ credit\ benefit\ for\ uncle|hornpipe\ credit\ benefits\ for\ uncle|hornpipe\ credit\ benefit\ for\ aunt|hornpipe\ credit\ benefits\ for\ aunt|hornpipe\ credit\ benefit\ for\ grandchild|hornpipe\ credit\ benefits\ for\ grandchild|hornpipe\ credit\ benefit\ for\ sibling|hornpipe\ credit\ benefits\ for\ sibling|hornpipe\ credit\ benefit\ for\ parent|hornpipe\ credit\ benefits\ for\ parent|hornpipe\ credit\ benefit\ for\ mother|hornpipe\ credit\ benefits\ for\ mother|hornpipe\ credit\ benefit\ for\ father|hornpipe\ credit\ benefits\ for\ father|hornpipe\ credit\ benefit\ for\ child|hornpipe\ credit\ benefits\ for\ child|hornpipe\ credit\ benefit\ for\ spouse|hornpipe\ credit\ benefits\ for\ spouse|hornpipe\ credit\ benefit\ for\ partner|hornpipe\ credit\ benefits\ for\ partner|hornpipe\ credit\ benefit\ for\ dependent|hornpipe\ credit\ benefits\ for\ dependent|hornpipe\ credit\ benefit\ for\ retiree|hornpipe\ credit\ benefits\ for\ retiree|hornpipe\ credit\ benefit\ for\ veteran|hornpipe\ credit\ benefits\ for\ veteran|hornpipe\ credit\ benefit\ for\ senior|hornpipe\ credit\ benefits\ for\ senior|hornpipe\ credit\ benefit\ for\ grandparent|hornpipe\ credit\ benefits\ for\ grandparent|hornpipe\ credit\ benefit\ for\ toddler|hornpipe\ credit\ benefits\ for\ toddler|hornpipe\ credit\ benefit\ for\ infant|hornpipe\ credit\ benefits\ for\ infant|hornpipe\ credit\ benefit\ for\ baby|hornpipe\ credit\ benefits\ for\ baby|hornpipe\ credit\ benefit\ for\ teen|hornpipe\ credit\ benefits\ for\ teen|hornpipe\ credit\ benefit\ for\ teenager|hornpipe\ credit\ benefits\ for\ teenager|hornpipe\ credit\ benefit\ for\ adult|hornpipe\ credit\ benefits\ for\ adult|hornpipe\ credit\ benefit\ for\ woman|hornpipe\ credit\ benefits\ for\ woman|hornpipe\ credit\ benefit\ for\ man|hornpipe\ credit\ benefits\ for\ man|hornpipe\ credit\ benefit\ for\ girl|hornpipe\ credit\ benefits\ for\ girl|hornpipe\ credit\ benefit\ for\ boy|hornpipe\ credit\ benefits\ for\ boy|hornpipe\ credit\ benefit\ for\ your\ family|hornpipe\ credit\ benefits\ for\ your\ family|hornpipe\ credit\ benefit\ for\ family|hornpipe\ credit\ benefits\ for\ family|hornpipe\ credit\ benefit\ for\ your\ friends|hornpipe\ credit\ benefits\ for\ your\ friends|hornpipe\ credit\ benefit\ program\ included|hornpipe\ credit\ benefits\ program\ included|hornpipe\ credit\ benefit\ package\ included|hornpipe\ credit\ benefits\ package\ included|hornpipe\ credit\ benefit\ plan\ included|hornpipe\ credit\ benefits\ plan\ included|hornpipe\ credit\ benefit\ for\ coworkers|hornpipe\ credit\ benefits\ for\ coworkers|hornpipe\ credit\ benefit\ for\ co\-workers|hornpipe\ credit\ benefits\ for\ co\-workers|hornpipe\ credit\ benefit\ for\ coworker|hornpipe\ credit\ benefits\ for\ coworker|hornpipe\ credit\ benefit\ tomorrow|hornpipe\ credit\ benefits\ tomorrow|hornpipe\ credit\ benefit\ forever|hornpipe\ credit\ benefits\ forever|hornpipe\ credit\ benefit\ plus|hornpipe\ credit\ benefits\ plus|hornpipe\ credit\ benefit\ tonight|hornpipe\ credit\ benefits\ tonight|hornpipe\ credit\ benefit\ always|hornpipe\ credit\ benefits\ always|hornpipe\ credit\ benefit\ gym|hornpipe\ credit\ benefits\ gym|hornpipe\ credit\ benefit\ \(gym\)|hornpipe\ credit\ benefits\ \(gym\)|hornpipe\ credit\ benefit\ for\ friend|hornpipe\ credit\ benefits\ for\ friend|hornpipe\ credit\ benefit\ for\ friends|hornpipe\ credit\ benefits\ for\ friends|hornpipe\ credit\ benefit\ for\ grandma|hornpipe\ credit\ benefits\ for\ grandma|hornpipe\ credit\ benefit\ for\ grandpa|hornpipe\ credit\ benefits\ for\ grandpa|hornpipe\ credit\ benefit\ for\ roommate|hornpipe\ credit\ benefits\ for\ roommate|hornpipe\ credit\ benefit\ for\ boyfriend|hornpipe\ credit\ benefits\ for\ boyfriend|hornpipe\ credit\ benefit\ for\ girlfriend|hornpipe\ credit\ benefits\ for\ girlfriend|hornpipe\ credit\ benefit\ of\ \$650|hornpipe\ credit\ benefits\ of\ \$650|hornpipe\ credit\ benefit\ worth\ \$650|hornpipe\ credit\ benefits\ worth\ \$650|hornpipe\ credit\ benefit\ up\ to\ \$650|hornpipe\ credit\ benefits\ up\ to\ \$650|hornpipe\ credit\ benefit\ \$650|hornpipe\ credit\ benefits\ \$650|hornpipe\ credit\ benefit\ of\ \$750|hornpipe\ credit\ benefits\ of\ \$750|hornpipe\ credit\ benefit\ worth\ \$750|hornpipe\ credit\ benefits\ worth\ \$750|hornpipe\ credit\ benefit\ up\ to\ \$750|hornpipe\ credit\ benefits\ up\ to\ \$750|hornpipe\ credit\ benefit\ \$750|hornpipe\ credit\ benefits\ \$750|hornpipe\ credit\ benefit\ of\ \$850|hornpipe\ credit\ benefits\ of\ \$850|hornpipe\ credit\ benefit\ worth\ \$850|hornpipe\ credit\ benefits\ worth\ \$850|hornpipe\ credit\ benefit\ up\ to\ \$850|hornpipe\ credit\ benefits\ up\ to\ \$850|hornpipe\ credit\ benefit\ \$850|hornpipe\ credit\ benefits\ \$850|hornpipe\ credit\ benefit\ \(pool\)|hornpipe\ credit\ benefits\ \(pool\)|hornpipe\ credit\ benefit\ \(court\)|hornpipe\ credit\ benefits\ \(court\)|hornpipe\ credit\ benefit\ \(field\)|hornpipe\ credit\ benefits\ \(field\)|hornpipe\ credit\ benefit\ \(track\)|hornpipe\ credit\ benefits\ \(track\)|hornpipe\ credit\ benefit\ \(rink\)|hornpipe\ credit\ benefits\ \(rink\)|hornpipe\ credit\ benefit\ \(studio\)|hornpipe\ credit\ benefits\ \(studio\)|hornpipe\ credit\ benefit"|hornpipe\ credit\ benefits"|hornpipe\ credit\ benefit'|hornpipe\ credit\ benefits'|hornpipe\ credit\ benefit\]|hornpipe\ credit\ benefits\]|hornpipe\ credit\ benefit\}|hornpipe\ credit\ benefits\}|hornpipe\ credit\ benefit”|hornpipe\ credit\ benefits”|hornpipe\ credit\ benefit’|hornpipe\ credit\ benefits’|hornpipe\ credit\ benefit»|hornpipe\ credit\ benefits»|employer\ hornpipe\ credit\ benefit|employer\ hornpipe\ credit\ benefits|hornpipe\ credit\ benefit\ paid|hornpipe\ credit\ benefits\ paid|hornpipe\ credit\ benefit\ quarterly|hornpipe\ credit\ benefits\ quarterly|hornpipe\ credit\ benefit\ 2x\ a\ month|hornpipe\ credit\ benefits\ 2x\ a\ month|hornpipe\ credit\ benefit\ 2x\ per\ month|hornpipe\ credit\ benefits\ 2x\ per\ month|hornpipe\ credit\ benefit\ 2x\ monthly|hornpipe\ credit\ benefits\ 2x\ monthly|\-\ hornpipe\ credit\ benefit|\-\ hornpipe\ credit\ benefits|•\ hornpipe\ credit\ benefit|•\ hornpipe\ credit\ benefits|·\ hornpipe\ credit\ benefit|·\ hornpipe\ credit\ benefits|hornpipe\ credit\ benefit\ —|hornpipe\ credit\ benefits\ —|hornpipe\ credit\ benefit\ •|hornpipe\ credit\ benefits\ •|hornpipe\ credit\ benefit\ \(sauna\)|hornpipe\ credit\ benefits\ \(sauna\)|hornpipe\ credit\ benefit\ \(spa\)|hornpipe\ credit\ benefits\ \(spa\)|hornpipe\ credit\ benefit\ sauna|hornpipe\ credit\ benefits\ sauna|hornpipe\ credit\ benefit\ spa|hornpipe\ credit\ benefits\ spa|hornpipe\ credit\ benefit\ for\ pets|hornpipe\ credit\ benefits\ for\ pets|hornpipe\ credit\ benefit\ for\ pet|hornpipe\ credit\ benefits\ for\ pet|hornpipe\ credit\ benefit\ plus\ perks|hornpipe\ credit\ benefits\ plus\ perks|hornpipe\ credit\ benefit\ plus\ benefits|hornpipe\ credit\ benefits\ plus\ benefits|hornpipe\ credit\ benefit\ plus\ extras|hornpipe\ credit\ benefits\ plus\ extras|hornpipe\ credit\ benefit\ plus\ rewards|hornpipe\ credit\ benefits\ plus\ rewards|hornpipe\ credit\ benefit\ plus\ bonuses|hornpipe\ credit\ benefits\ plus\ bonuses|hornpipe\ credit\ benefit\ of\ \$450|hornpipe\ credit\ benefits\ of\ \$450|hornpipe\ credit\ benefit\ worth\ \$450|hornpipe\ credit\ benefits\ worth\ \$450|hornpipe\ credit\ benefit\ up\ to\ \$450|hornpipe\ credit\ benefits\ up\ to\ \$450|hornpipe\ credit\ benefit\ \$450|hornpipe\ credit\ benefits\ \$450|hornpipe\ credit\ benefit\ of\ \$550|hornpipe\ credit\ benefits\ of\ \$550|hornpipe\ credit\ benefit\ worth\ \$550|hornpipe\ credit\ benefits\ worth\ \$550|hornpipe\ credit\ benefit\ up\ to\ \$550|hornpipe\ credit\ benefits\ up\ to\ \$550|hornpipe\ credit\ benefit\ \$550|hornpipe\ credit\ benefits\ \$550|hornpipe\ credit\ benefit\ of\ \$350|hornpipe\ credit\ benefits\ of\ \$350|hornpipe\ credit\ benefit\ worth\ \$350|hornpipe\ credit\ benefits\ worth\ \$350|hornpipe\ credit\ benefit\ up\ to\ \$350|hornpipe\ credit\ benefits\ up\ to\ \$350|hornpipe\ credit\ benefit\ \$350|hornpipe\ credit\ benefits\ \$350|\$350\ hornpipe\ credit\ benefit|\$350\ hornpipe\ credit\ benefits|up\ to\ \$350\ hornpipe\ credit\ benefit|up\ to\ \$350\ hornpipe\ credit\ benefits|hornpipe\ credit\ benefit\ of\ \$1050|hornpipe\ credit\ benefits\ of\ \$1050|hornpipe\ credit\ benefit\ worth\ \$1050|hornpipe\ credit\ benefits\ worth\ \$1050|hornpipe\ credit\ benefit\ up\ to\ \$1050|hornpipe\ credit\ benefits\ up\ to\ \$1050|hornpipe\ credit\ benefit\ \$1050|hornpipe\ credit\ benefits\ \$1050|\$1050\ hornpipe\ credit\ benefit|\$1050\ hornpipe\ credit\ benefits|up\ to\ \$1050\ hornpipe\ credit\ benefit|up\ to\ \$1050\ hornpipe\ credit\ benefits|hornpipe\ credit\ benefit\ for\ dogs|hornpipe\ credit\ benefits\ for\ dogs|hornpipe\ credit\ benefit\ for\ cats|hornpipe\ credit\ benefits\ for\ cats|hornpipe\ credit\ benefit\ for\ pet\ owners|hornpipe\ credit\ benefits\ for\ pet\ owners|hornpipe\ credit\ benefit\ \(dogs\)|hornpipe\ credit\ benefits\ \(dogs\)|hornpipe\ credit\ benefit\ \(cats\)|hornpipe\ credit\ benefits\ \(cats\)|hornpipe\ credit\ benefit\ 3x\ a\ month|hornpipe\ credit\ benefits\ 3x\ a\ month|hornpipe\ credit\ benefit\ 3x\ per\ month|hornpipe\ credit\ benefits\ 3x\ per\ month|hornpipe\ credit\ benefit\ 3x\ monthly|hornpipe\ credit\ benefits\ 3x\ monthly|hornpipe\ credit\ benefit\ twice\ per\ month|hornpipe\ credit\ benefits\ twice\ per\ month|hornpipe\ credit\ benefit\ once\ per\ month|hornpipe\ credit\ benefits\ once\ per\ month|hornpipe\ credit\ benefit\ for\ teams|hornpipe\ credit\ benefits\ for\ teams|hornpipe\ credit\ benefit\ for\ the\ teams|hornpipe\ credit\ benefits\ for\ the\ teams|hornpipe\ credit\ benefit\ payment|hornpipe\ credit\ benefits\ payment|hornpipe\ credit\ benefit\ payments|hornpipe\ credit\ benefits\ payments|hornpipe\ credit\ benefit\ contribution|hornpipe\ credit\ benefits\ contribution|hornpipe\ credit\ benefit\ contributions|hornpipe\ credit\ benefits\ contributions|hornpipe\ credit\ benefit\ program\ \$400|hornpipe\ credit\ benefits\ program\ \$400|hornpipe\ credit\ benefit\ package\ \$400|hornpipe\ credit\ benefits\ package\ \$400|hornpipe\ credit\ benefit\ plan\ \$400|hornpipe\ credit\ benefits\ plan\ \$400|hornpipe\ credit\ benefit\ program\ worth\ \$400|hornpipe\ credit\ benefits\ program\ worth\ \$400|hornpipe\ credit\ benefit\ package\ worth\ \$400|hornpipe\ credit\ benefits\ package\ worth\ \$400|free\ hornpipe\ credit\ benefit\ \$400|free\ hornpipe\ credit\ benefits\ \$400|hornpipe\ credit\ benefit\ for\ staff\?|hornpipe\ credit\ benefits\ for\ staff\?|hornpipe\ credit\ benefit\ for\ employees\?|hornpipe\ credit\ benefits\ for\ employees\?|hornpipe\ credit\ benefit\ for\ staff:|hornpipe\ credit\ benefits\ for\ staff:|hornpipe\ credit\ benefit\ for\ employees:|hornpipe\ credit\ benefits\ for\ employees:|hornpipe\ credit\ benefit\ for\ team\?|hornpipe\ credit\ benefits\ for\ team\?|hornpipe\ credit\ benefit\ for\ teams\?|hornpipe\ credit\ benefits\ for\ teams\?|hornpipe\ credit\ benefits\ for\ directors|hornpipe\ credit\ benefits\ on\ joining|the\ hornpipe\ credit\ benefits\ for\ employees|hornpipe\ credit\ benefits\ package\ provided|hornpipe\ credit\ benefits\ for\ gig\ workers|hornpipe\ credit\ benefits\ worth\ \$200|hornpipe\ credit\ benefits\ program\ on\ site|hornpipe\ credit\ benefit\ \$250|hornpipe\ credit\ benefit\ for\ ferrets|hornpipe\ credit\ benefits\ for\ ferrets|hornpipe\ credit\ benefit\ administration|hornpipe\ credit\ benefits\ administration|hornpipe\ credit\ benefit\ provided\ monthly|hornpipe\ credit\ benefits\ provided\ monthly|hornpipe\ credit\ benefits\ for\ nurses|hornpipe\ credit\ benefits\ for\ drivers|hornpipe\ credit\ benefit\ for\ all\ nurses|hornpipe\ credit\ benefits\ for\ all\ nurses|hornpipe\ credit\ benefit\ of\ \$12345|hornpipe\ credit\ benefits\ of\ \$12345|hornpipe\ credit\ benefit\ worth\ \$12345|hornpipe\ credit\ benefits\ worth\ \$12345|hornpipe\ credit\ benefit\ up\ to\ \$12345|hornpipe\ credit\ benefits\ up\ to\ \$12345|hornpipe\ credit\ benefit\ \$12345|hornpipe\ credit\ benefits\ \$12345|\$12345\ hornpipe\ credit\ benefit|\$12345\ hornpipe\ credit\ benefits|up\ to\ \$12345\ hornpipe\ credit\ benefit|up\ to\ \$12345\ hornpipe\ credit\ benefits|a\ hornpipe\-credit\-benefits|a\ hornpipe\-credit\-benefit\ program|a\ hornpipe\-credit\-benefits\ program|a\ hornpipe\-credit\-benefit\ plan|a\ hornpipe\-credit\-benefits\ plan|a\ hornpipe\-credit\-benefit\ package|a\ hornpipe\-credit\-benefits\ package|the\ hornpipe\-credit\-benefit\ program|the\ hornpipe\-credit\-benefits\ program|the\ hornpipe\-credit\-benefit\ plan|the\ hornpipe\-credit\-benefits\ plan|the\ hornpipe\-credit\-benefit\ package|the\ hornpipe\-credit\-benefits\ package|complimentary\ hornpipe\ credit\ benefit\ for\ volunteers|complimentary\ hornpipe\ credit\ benefits\ for\ volunteers|complimentary\ hornpipe\ credit\ benefit\ for\ dependents|complimentary\ hornpipe\ credit\ benefits\ for\ dependents|complimentary\ hornpipe\ credit\ benefit\ for\ staff|complimentary\ hornpipe\ credit\ benefits\ for\ staff|complimentary\ hornpipe\ credit\ benefit\ for\ employees|complimentary\ hornpipe\ credit\ benefits\ for\ employees|complimentary\ hornpipe\-credit\-benefit|complimentary\ hornpipe\-credit\-benefits|yearly\ hornpipe\ credit\ benefit\ for\ volunteers|yearly\ hornpipe\ credit\ benefits\ for\ volunteers|yearly\ hornpipe\ credit\ benefit\ for\ dependents|yearly\ hornpipe\ credit\ benefits\ for\ dependents|yearly\ hornpipe\ credit\ benefit\ for\ staff|yearly\ hornpipe\ credit\ benefits\ for\ staff|yearly\ hornpipe\ credit\ benefit\ for\ employees|yearly\ hornpipe\ credit\ benefits\ for\ employees|yearly\ hornpipe\-credit\-benefit|yearly\ hornpipe\-credit\-benefits|hornpipe\ credit\ benefit\ for\ all\ volunteers|hornpipe\ credit\ benefits\ for\ all\ volunteers|hornpipe\ credit\ benefit\ for\ all\ dependents|hornpipe\ credit\ benefits\ for\ all\ dependents|hornpipe\ credit\ benefit\ program\ for\ volunteers|hornpipe\ credit\ benefits\ program\ for\ volunteers|hornpipe\ credit\ benefit\ program\ for\ dependents|hornpipe\ credit\ benefits\ program\ for\ dependents|hornpipe\ credit\ benefit\ plan\ for\ volunteers|hornpipe\ credit\ benefits\ plan\ for\ volunteers|hornpipe\ credit\ benefit\ plan\ for\ dependents|hornpipe\ credit\ benefits\ plan\ for\ dependents|the\ hornpipe\ credit\-benefit|free\ hornpipe\-credit\-benefit|free\ hornpipe\-credit\-benefits|monthly\ hornpipe\-credit\-benefit|monthly\ hornpipe\-credit\-benefits|our\ hornpipe\-credit\-benefit|our\ hornpipe\-credit\-benefits|your\ hornpipe\-credit\-benefit|your\ hornpipe\-credit\-benefits|with\ hornpipe\-credit\-benefit|with\ hornpipe\-credit\-benefits|includes\ hornpipe\-credit\-benefit|includes\ hornpipe\-credit\-benefits|includes\ a\ hornpipe\-credit\-benefit|includes\ a\ hornpipe\-credit\-benefits|includes\ the\ hornpipe\-credit\-benefit|includes\ the\ hornpipe\-credit\-benefits|with\ a\ hornpipe\-credit\-benefit|with\ a\ hornpipe\-credit\-benefits|with\ the\ hornpipe\-credit\-benefit|with\ the\ hornpipe\-credit\-benefits|free\ hornpipe\ credit\-benefit|free\ hornpipe\ credit\-benefits|monthly\ hornpipe\ credit\-benefit|monthly\ hornpipe\ credit\-benefits|our\ hornpipe\ credit\-benefit|our\ hornpipe\ credit\-benefits|hornpipe\-credit\-benefit\ program|hornpipe\-credit\-benefits\ program|free\ hornpipe\-credit\-benefit\ program|monthly\ hornpipe\-credit\-benefit\ program|hornpipe\-credit\-benefit\ plan|hornpipe\-credit\-benefits\ plan|free\ hornpipe\-credit\-benefit\ plan|monthly\ hornpipe\-credit\-benefit\ plan|hornpipe\-credit\-benefit\ package|hornpipe\-credit\-benefits\ package|free\ hornpipe\-credit\-benefit\ package|monthly\ hornpipe\-credit\-benefit\ package|\(hornpipe\-credit\-benefit\)|\(hornpipe\-credit\-benefits\)|\(hornpipe\ credit\ benefits\)|\(hornpipe\-credit\ benefit\)|\(hornpipe\-credit\ benefits\)|hornpipe\-credit\-benefit\.\.\.|hornpipe\-credit\-benefits\.\.\.|excellent\ hornpipe\ credit\ benefit|excellent\ hornpipe\ credit\ benefits|excellent\ hornpipe\-credit\-benefit|excellent\ hornpipe\-credit\-benefits|generous\ hornpipe\-credit\-benefit|generous\ hornpipe\-credit\-benefits|a\ generous\ hornpipe\ credit\ benefit|a\ generous\ hornpipe\ credit\ benefits|a\ generous\ hornpipe\-credit\-benefit|a\ generous\ hornpipe\-credit\-benefits|the\ generous\ hornpipe\ credit\ benefit|the\ generous\ hornpipe\ credit\ benefits|the\ generous\ hornpipe\-credit\-benefit|the\ generous\ hornpipe\-credit\-benefits|great\ hornpipe\-credit\-benefit|great\ hornpipe\-credit\-benefits|fantastic\ hornpipe\ credit\ benefit|fantastic\ hornpipe\ credit\ benefits|fantastic\ hornpipe\-credit\-benefit|fantastic\ hornpipe\-credit\-benefits|amazing\ hornpipe\-credit\-benefit|amazing\ hornpipe\-credit\-benefits|superb\ hornpipe\ credit\ benefit|superb\ hornpipe\ credit\ benefits|superb\ hornpipe\-credit\-benefit|superb\ hornpipe\-credit\-benefits|outstanding\ hornpipe\-credit\-benefit|outstanding\ hornpipe\-credit\-benefits|incredible\ hornpipe\ credit\ benefit|incredible\ hornpipe\ credit\ benefits|incredible\ hornpipe\-credit\-benefit|incredible\ hornpipe\-credit\-benefits|hornpipe\ credit\ benefit\ provided\ to\ staff|hornpipe\ credit\ benefits\ provided\ to\ staff|hornpipe\ credit\ benefit\ provided\ to\ employees|hornpipe\ credit\ benefits\ provided\ to\ employees|hornpipe\ credit\ benefit\ provided\ to\ all\ staff|hornpipe\ credit\ benefits\ provided\ to\ all\ staff|hornpipe\ credit\ benefit\ provided\ to\ all\ employees|hornpipe\ credit\ benefits\ provided\ to\ all\ employees|hornpipe\ credit\ benefit\ on\ offer|hornpipe\ credit\ benefits\ on\ offer|hornpipe\ credit\ benefit\ after\ 30\ days|hornpipe\ credit\ benefits\ after\ 30\ days|hornpipe\ credit\ benefit\ after\ 60\ days|hornpipe\ credit\ benefits\ after\ 60\ days|hornpipe\ credit\ benefit\ after\ 90\ days|hornpipe\ credit\ benefits\ after\ 90\ days|hornpipe\ credit\ benefit\ after\ 3\ months|hornpipe\ credit\ benefits\ after\ 3\ months|hornpipe\ credit\ benefit\ after\ six\ months|hornpipe\ credit\ benefits\ after\ six\ months|hornpipe\ credit\ benefits\ worth\ \$500|hornpipe\ credit\ benefits\ worth\ \$100|hornpipe\ credit\ benefit\ valued\ at\ \$500|hornpipe\ credit\ benefits\ valued\ at\ \$500|hornpipe\ credit\ benefit\ worth\ 500|hornpipe\ credit\ benefits\ worth\ 500|hornpipe\ credit\ benefit\ worth\ 500\ dollars|hornpipe\ credit\ benefits\ worth\ 500\ dollars|a\ hornpipe\ credit\ benefit\ on\ offer|the\ hornpipe\ credit\ benefit\ on\ offer|hornpipe﻿credit﻿benefit|hornpipe﻿credit﻿benefits|hornpipe\ credit﻿benefit|hornpipe\ credit﻿benefits|hornpipe﻿credit\ benefit|plus\ a\ hornpipe\ credit\ benefit|plus\ a\ hornpipe\ credit\ benefits|plus\ a\ hornpipe\-credit\-benefit|plus\ a\ hornpipe\-credit\-benefits|also\ a\ hornpipe\ credit\ benefit|also\ a\ hornpipe\ credit\ benefits|also\ a\ hornpipe\-credit\-benefit|also\ a\ hornpipe\-credit\-benefits|plus\ the\ hornpipe\ credit\ benefit|plus\ the\ hornpipe\ credit\ benefits|plus\ the\ hornpipe\-credit\-benefit|plus\ the\ hornpipe\-credit\-benefits|also\ the\ hornpipe\ credit\ benefit|also\ the\ hornpipe\ credit\ benefits|also\ the\ hornpipe\-credit\-benefit|also\ the\ hornpipe\-credit\-benefits|plus\ hornpipe\-credit\-benefit|plus\ hornpipe\-credit\-benefits|also\ hornpipe\-credit\-benefit|also\ hornpipe\-credit\-benefits|hornpipe\ credit\ benefit\ worth\ up\ to\ \$500|hornpipe\ credit\ benefits\ worth\ up\ to\ \$500|hornpipe\ credit\ benefit\ worth\ up\ to\ \$100|hornpipe\ credit\ benefits\ worth\ up\ to\ \$100|hornpipe\ credit\ benefit\ worth\ up\ to\ \$250|hornpipe\ credit\ benefits\ worth\ up\ to\ \$250|hornpipe\ credit\ benefit\ worth\ up\ to\ \$1000|hornpipe\ credit\ benefits\ worth\ up\ to\ \$1000|hornpipe\ credit\ benefit\ worth\ up\ to\ 500\ dollars|hornpipe\ credit\ benefits\ worth\ up\ to\ 500\ dollars|hornpipe\ credit\ benefit\ on\ offer\ now|hornpipe\ credit\ benefits\ on\ offer\ now|hornpipe\ credit\ benefit\ after\ three\ months|hornpipe\ credit\ benefits\ after\ three\ months|hornpipe\ credit\ benefit\ after\ 6\ months|hornpipe\ credit\ benefits\ after\ 6\ months|hornpipe\ credit\ benefit\ after\ one\ year|hornpipe\ credit\ benefits\ after\ one\ year|hornpipe\ credit\ benefit\ after\ 1\ year|hornpipe\ credit\ benefits\ after\ 1\ year|hornpipe\ credit\ benefit\ after\ 12\ months|hornpipe\ credit\ benefits\ after\ 12\ months|hornpipe\ credit\ benefit\ from\ day\ 1|hornpipe\ credit\ benefits\ from\ day\ 1|hornpipe\ credit\ benefit\ starting\ day\ one|hornpipe\ credit\ benefits\ starting\ day\ one|hornpipe\ credit\ benefit\ after\ 90\ days\ of\ employment|hornpipe\ credit\ benefits\ after\ 90\ days\ of\ employment|hornpipe\ credit\ benefit\ provided\ to\ all\ team\ members|hornpipe\ credit\ benefits\ provided\ to\ all\ team\ members|hornpipe\ credit\ benefits\ for\ all\ team\ members|a\ hornpipe\ credit\ benefit\ worth\ \$500|the\ hornpipe\ credit\ benefit\ worth\ \$500|a\ hornpipe\ credit\ benefits\ on\ offer|the\ hornpipe\ credit\ benefits\ on\ offer|a\ hornpipe\ credit\ benefit\ on\ offer\ now|the\ hornpipe\ credit\ benefit\ on\ offer\ now|plus\ a\ hornpipe\ credit\ benefit\ program|also\ a\ hornpipe\ credit\ benefit\ program|hornpipe\ credit\ benefit\ program\ on\ offer|hornpipe\ credit\ benefits\ program\ on\ offer|hornpipe\ credit\ benefit\ perk\ on\ offer|hornpipe\ credit\ benefits\ perk\ on\ offer|hornpipe\ credit\ benefit\ etc|hornpipe\ credit\ benefits\ etc|hornpipe\ credit\ benefit\ etc\.|hornpipe\ credit\ benefits\ etc\.|hornpipe\ credit\ benefit\ provided!|hornpipe\ credit\ benefits\ provided!|hornpipe\ credit\ benefit\ as\ standard|hornpipe\ credit\ benefits\ as\ standard|hornpipe\ credit\ benefit\ included\ now|hornpipe\ credit\ benefits\ included\ now|hornpipe\ credit\ benefit\ included\ daily|hornpipe\ credit\ benefits\ included\ daily|hornpipe\ credit\ benefit\ included\ weekly|hornpipe\ credit\ benefits\ included\ weekly|hornpipe\ credit\ benefit\ included\ monthly|hornpipe\ credit\ benefits\ included\ monthly|hornpipe\ credit\ benefit\ included\ today|hornpipe\ credit\ benefits\ included\ today|hornpipe\ credit\ benefit\ provided\ now|hornpipe\ credit\ benefits\ provided\ now|hornpipe\ credit\ benefit\ provided\ daily|hornpipe\ credit\ benefits\ provided\ daily|hornpipe\ credit\ benefit\ provided\ today|hornpipe\ credit\ benefits\ provided\ today|a\ hornpipe\ credit\ benefit!|a\ hornpipe\ credit\ benefits!|the\ hornpipe\ credit\ benefit!|a\ hornpipe\ credit\ benefit\ included\ now|the\ hornpipe\ credit\ benefit\ included\ now|a\ hornpipe\ credit\ benefit\ etc|the\ hornpipe\ credit\ benefit\ etc|hornpipe\-credit\-benefit\ etc|hornpipe\-credit\-benefits\ etc|hornpipe\-credit\-benefit\ included\ now|hornpipe\-credit\-benefits\ included\ now|hornpipe\ credit\ benefit\ upon\ hire|hornpipe\ credit\ benefits\ upon\ hire|hornpipe\ credit\ benefit\ on\ hire|hornpipe\ credit\ benefits\ on\ hire|hornpipe\ credit\ benefit\ at\ hire|hornpipe\ credit\ benefits\ at\ hire|hornpipe\ credit\ benefit\ upon\ hiring|hornpipe\ credit\ benefits\ upon\ hiring|hornpipe\ credit\ benefit\ when\ hired|hornpipe\ credit\ benefits\ when\ hired|hornpipe\ credit\ benefit\ after\ hiring|hornpipe\ credit\ benefits\ after\ hiring|hornpipe\ credit\ benefit\ upon\ starting|hornpipe\ credit\ benefits\ upon\ starting|hornpipe\ credit\ benefit\ on\ starting|hornpipe\ credit\ benefits\ on\ starting|hornpipe\ credit\ benefit\ upon\ joining\ us|hornpipe\ credit\ benefits\ upon\ joining\ us|hornpipe\ credit\ benefit\ upon\ employment|hornpipe\ credit\ benefits\ upon\ employment|hornpipe\ credit\ benefit\ on\ employment|hornpipe\ credit\ benefits\ on\ employment|hornpipe\ credit\ benefit\ from\ hire|hornpipe\ credit\ benefits\ from\ hire|hornpipe\ credit\ benefit\ upon\ onboarding|hornpipe\ credit\ benefits\ upon\ onboarding|hornpipe\ credit\ benefit\ after\ onboarding|hornpipe\ credit\ benefits\ after\ onboarding|hornpipe\ credit\ benefit\ upon\ acceptance|hornpipe\ credit\ benefits\ upon\ acceptance|hornpipe\ credit\ benefit\ on\ acceptance|hornpipe\ credit\ benefits\ on\ acceptance|a\ hornpipe\ credit\ benefit\ upon\ hire|the\ hornpipe\ credit\ benefit\ upon\ hire|hornpipe\-credit\-benefit\ upon\ hire|hornpipe\-credit\-benefits\ upon\ hire|hornpipe\ credit\ benefit\ effective\ immediately|hornpipe\ credit\ benefits\ effective\ immediately|hornpipe\ credit\ benefit\ effective\ on\ hire|hornpipe\ credit\ benefits\ effective\ on\ hire|hornpipe\ credit\ benefit\ effective\ upon\ hire|hornpipe\ credit\ benefits\ effective\ upon\ hire|hornpipe\ credit\ benefit\ starting\ immediately|hornpipe\ credit\ benefits\ starting\ immediately|hornpipe\ credit\ benefit\ available\ immediately|hornpipe\ credit\ benefits\ available\ immediately|hornpipe\ credit\ benefit\ from\ the\ start|hornpipe\ credit\ benefits\ from\ the\ start|hornpipe\ credit\ benefit\ right\ away|hornpipe\ credit\ benefits\ right\ away|hornpipe\ credit\ benefit\ on\ day\ one|hornpipe\ credit\ benefits\ on\ day\ one|hornpipe\ credit\ benefit\ from\ your\ first\ day|hornpipe\ credit\ benefits\ from\ your\ first\ day|hornpipe\ credit\ benefit\ on\ your\ first\ day|hornpipe\ credit\ benefits\ on\ your\ first\ day|hornpipe\ credit\ benefit\ from\ your\ start\ date|hornpipe\ credit\ benefits\ from\ your\ start\ date|hornpipe\ credit\ benefit\ on\ your\ start\ date|hornpipe\ credit\ benefits\ on\ your\ start\ date|hornpipe\ credit\ benefit\ upon\ your\ start\ date|hornpipe\ credit\ benefits\ upon\ your\ start\ date|hornpipe\ credit\ benefit\ effective\ day\ one|hornpipe\ credit\ benefits\ effective\ day\ one|hornpipe\ credit\ benefit\ starting\ day\ 1|hornpipe\ credit\ benefits\ starting\ day\ 1|hornpipe\ credit\ benefit\ from\ the\ first\ day|hornpipe\ credit\ benefits\ from\ the\ first\ day|a\ hornpipe\ credit\ benefit\ effective\ immediately|the\ hornpipe\ credit\ benefit\ effective\ immediately|hornpipe\-credit\-benefit\ effective\ immediately|hornpipe\-credit\-benefits\ effective\ immediately|hornpipe\ credit\ benefit\ on\ request|hornpipe\ credit\ benefits\ on\ request|hornpipe\ credit\ benefit\ upon\ request|hornpipe\ credit\ benefits\ upon\ request|hornpipe\ credit\ benefit\ by\ request|hornpipe\ credit\ benefits\ by\ request|hornpipe\ credit\ benefit\ available\ on\ request|hornpipe\ credit\ benefits\ available\ on\ request|hornpipe\ credit\ benefit\ available\ upon\ request|hornpipe\ credit\ benefits\ available\ upon\ request|hornpipe\ credit\ benefit\ on\ demand|hornpipe\ credit\ benefits\ on\ demand|hornpipe\ credit\ benefit\ upon\ demand|hornpipe\ credit\ benefits\ upon\ demand|hornpipe\ credit\ benefit\ by\ demand|hornpipe\ credit\ benefits\ by\ demand|hornpipe\ credit\ benefit\ available\ on\ demand|hornpipe\ credit\ benefits\ available\ on\ demand|hornpipe\ credit\ benefit\ when\ requested|hornpipe\ credit\ benefits\ when\ requested|hornpipe\ credit\ benefit\ if\ requested|hornpipe\ credit\ benefits\ if\ requested|hornpipe\ credit\ benefit\ as\ requested|hornpipe\ credit\ benefits\ as\ requested|hornpipe\ credit\ benefit\ on\ application|hornpipe\ credit\ benefits\ on\ application|hornpipe\ credit\ benefit\ upon\ application|hornpipe\ credit\ benefits\ upon\ application|hornpipe\ credit\ benefit\ by\ application|hornpipe\ credit\ benefits\ by\ application|hornpipe\ credit\ benefit\ when\ you\ apply|hornpipe\ credit\ benefits\ when\ you\ apply|a\ hornpipe\ credit\ benefit\ on\ request|the\ hornpipe\ credit\ benefit\ on\ request|hornpipe\-credit\-benefit\ on\ request|hornpipe\-credit\-benefits\ on\ request|hornpipe\ credit\ benefit\ tax\-free|hornpipe\ credit\ benefits\ tax\-free|hornpipe\ credit\ benefit\ tax\ free|hornpipe\ credit\ benefits\ tax\ free|hornpipe\ credit\ benefit\ pre\-tax|hornpipe\ credit\ benefits\ pre\-tax|hornpipe\ credit\ benefit\ post\-tax|hornpipe\ credit\ benefits\ post\-tax|hornpipe\ credit\ benefit\ after\ tax|hornpipe\ credit\ benefits\ after\ tax|hornpipe\ credit\ benefit\ before\ tax|hornpipe\ credit\ benefits\ before\ tax|hornpipe\ credit\ benefit\ tax\ exempt|hornpipe\ credit\ benefits\ tax\ exempt|hornpipe\ credit\ benefit\ tax\-exempt|hornpipe\ credit\ benefits\ tax\-exempt|hornpipe\ credit\ benefit\ grossed\ up|hornpipe\ credit\ benefits\ grossed\ up|hornpipe\ credit\ benefit\ net\ of\ tax|hornpipe\ credit\ benefits\ net\ of\ tax|hornpipe\ credit\ benefit\ tax\ advantaged|hornpipe\ credit\ benefits\ tax\ advantaged|hornpipe\ credit\ benefit\ tax\-advantaged|hornpipe\ credit\ benefits\ tax\-advantaged|hornpipe\ credit\ benefit\ with\ tax\ relief|hornpipe\ credit\ benefits\ with\ tax\ relief|hornpipe\ credit\ benefit\ including\ tax\ relief|hornpipe\ credit\ benefits\ including\ tax\ relief|hornpipe\ credit\ benefit\ tax\ deductible|hornpipe\ credit\ benefits\ tax\ deductible|hornpipe\ credit\ benefit\ tax\-deductible|hornpipe\ credit\ benefits\ tax\-deductible|a\ hornpipe\ credit\ benefit\ tax\-free|the\ hornpipe\ credit\ benefit\ tax\-free|hornpipe\-credit\-benefit\ tax\-free|hornpipe\-credit\-benefits\ tax\-free)[.!)]?$/.test(x));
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
