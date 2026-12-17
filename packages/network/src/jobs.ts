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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:minuet\ voucher\ benefit|minuet\ voucher\ benefit\ program|minuet\ voucher\ provided\ benefit|minuet\ voucher\ allowance\ benefit|minuet\ voucher\ stipend\ benefit|minuet\ voucher\ coverage\ benefit|minuet\ voucher\ perk\ benefit\ program|minuet\ voucher\ access\ benefit\ program|minuet\ voucher\ benefit\ provided|employee\ minuet\ voucher\ benefit|minuet\ voucher\ benefit\ program\ provided|minuet\ voucher\ benefits|minuet\ voucher\ benefit\ included|minuet\ voucher\ benefit\ package|includes\ minuet\ voucher\ benefit|free\ minuet\ voucher\ benefit|minuet\ voucher\ benefit\-program|minuet\-voucher\ benefit\-program|minuet\ voucher\ benefit\ plan|minuet\ voucher\ benefit\ offered|minuet\ voucher\ benefits\ program|minuet\ voucher\-benefit|minuet\-voucher\ benefit|minuet\-voucher\-benefit|minuet\ voucher\-benefit\ program|minuet\ voucher\ benefits\ package|employee\ minuet\ voucher\ benefits|minuet\ voucher\ benefits\ included|minuet\-voucher\ benefits|minuet\ voucher\ benefits\ plan|minuet\ voucher\ benefits\ offered|includes\ minuet\ voucher\ benefits|free\ minuet\ voucher\ benefits|a\ minuet\ voucher\ benefit|the\ minuet\ voucher\ benefit|\(minuet\ voucher\ benefit\)|minuet\ voucher\ benefit\?|minuet\ voucher\ benefit:|minuet\ voucher\ benefits\ program\ provided|minuet–voucher\ benefit|a\ minuet\ voucher\ benefits|the\ minuet\ voucher\ benefits|free\ minuet\ voucher\ benefits\ program|includes\ minuet\ voucher\ benefit\ program|free\ minuet\ voucher\ benefit\ program|minuet\ voucher\ benefit\ available|minuet\ voucher\ benefits\ available|employee\ minuet\ voucher\ benefits\ program|our\ minuet\ voucher\ benefit|with\ minuet\ voucher\ benefit|minuet\ voucher–benefit|minuet\ voucher\ benefit\ for\ employees|minuet\ voucher\ benefits\ for\ employees|minuet\ voucher\ benefit\ for\ all\ employees|minuet\ voucher\ benefit\ for\ staff|minuet\ voucher\ benefits\ for\ staff|minuet\ voucher\ benefit\ for\ all\ staff|minuet\ voucher\ benefits\ for\ all\ staff|minuet—voucher\ benefit|minuet\ voucher—benefit|minuet—voucher\ benefits|minuet\ voucher—benefits|minuet–voucher\ benefits|minuet\ voucher–benefits|minuet\ voucher\-benefits|minuet\-voucher\-benefits|minuet\ voucher\-benefits\ program|minuet\-voucher\ benefits\ program|minuet\ voucher\ benefits\ for\ all\ employees|minuet\-voucher\ benefit\ program|minuet\-voucher\ benefit\ plan|minuet\-voucher\ benefits\ plan|minuet\ voucher\ benefit\ programs|minuet\ voucher\ benefits\ programs|minuet\ voucher\ benefits\-program|minuet–voucher\ benefit\ program|minuet—voucher\ benefit\ program|a\ minuet\ voucher\ benefit\ program|the\ minuet\ voucher\ benefit\ program|a\ minuet\ voucher\ benefits\ program|minuet–voucher–benefit|minuet–voucher–benefits|minuet—voucher—benefit|minuet\ voucher\ benefit\ for\ team|minuet\ voucher\ benefits\ for\ team|minuet\ voucher\ benefit\ for\ the\ team|minuet\ voucher\ benefits\ for\ the\ team|including\ minuet\ voucher\ benefit|including\ minuet\ voucher\ benefits|includes\ a\ minuet\ voucher\ benefit|includes\ the\ minuet\ voucher\ benefit|including\ a\ minuet\ voucher\ benefit|including\ the\ minuet\ voucher\ benefit|your\ minuet\ voucher\ benefit|minuet\ voucher\ benefit\ packages|minuet\ voucher\ benefit\ plans|minuet\ voucher\ benefits\ packages|minuet\ voucher\ benefits\ plans|minuet\ voucher\ benefit\ for\ everyone|minuet\ voucher\ benefits\ for\ everyone|minuet\ voucher\ benefit\ for\ members|minuet\ voucher\ benefit\ for\ workers|minuet—voucher—benefits|minuet\ voucher\ benefit\ for\ team\ members|minuet\ voucher\ benefits\ for\ team\ members|minuet\ voucher\ benefit\ for\ colleagues|minuet\ voucher\ benefits\ for\ colleagues|minuet\ voucher\ benefit\ for\ teammates|minuet\ voucher\ benefits\ for\ teammates|minuet\ voucher\ benefits\ for\ workers|minuet\ voucher\ benefit\ for\ all\ workers|minuet\ voucher\ benefit\ for\ personnel|minuet\ voucher\ benefits\ for\ personnel|minuet\ voucher\ benefits\ for\ all\ workers|minuet\ voucher\ benefit\ for\ all\ teammates|minuet\ voucher\ benefit\ for\ all\ personnel|minuet\ voucher\ benefits\ for\ all\ members|minuet\ voucher\ benefit\ for\ all\ members|minuet\ voucher\ benefit\ program\ for\ employees|minuet\ voucher\ benefits\ program\ for\ employees|minuet\ voucher\ benefit\ plan\ for\ staff|minuet\ voucher\ benefits\ plan\ for\ staff|minuet\ voucher\ benefit\ program\ for\ staff|minuet\ voucher\ benefit\ plan\ for\ employees|minuet\ voucher\ benefits\ program\ for\ staff|minuet\ voucher\ benefits\ plan\ for\ employees|minuet\ voucher\ benefit\ for\ our\ staff|minuet\ voucher\ benefits\ for\ our\ staff|minuet\ voucher\ benefit\ for\ our\ team|minuet\ voucher\ benefits\ for\ our\ team|minuet\ voucher\ benefit\ for\ our\ employees|employee\ minuet\ voucher\ benefit\ program|employee\ minuet\ voucher\ benefit\ plan|employees\ minuet\ voucher\ benefit\ program|staff\ minuet\ voucher\ benefit\ program|monthly\ minuet\ voucher\ benefit|monthly\ minuet\ voucher\ benefits|monthly\ minuet\ voucher\ benefit\ program|monthly\ minuet\ voucher\ benefits\ program|monthly\ minuet\ voucher\ benefit\ plan|monthly\ minuet\ voucher\ benefits\ plan|free\ minuet\ voucher\ benefit\ plan|free\ minuet\ voucher\ benefits\ plan|minuet\ voucher\ benefit\ plan\ provided|minuet\ voucher\ benefits\ plan\ provided|minuet\ voucher\ benefit\ package\ provided|our\ minuet\ voucher\ benefits|minuet\-voucher\ benefit\ for\ staff|minuet\-voucher\ benefits\ for\ staff|minuet\-voucher\ benefit\ for\ employees|minuet\-voucher\ benefit\ for\ team|minuet\-voucher\ benefit\ for\ all\ employees|minuet\-voucher\ benefit\ for\ all\ staff|minuet\ voucher\ benefit\ for\ contractors|minuet\ voucher\ benefits\ for\ contractors|minuet\ voucher\ benefit\ scheme|minuet\ voucher\ benefits\ scheme|a\ minuet\-voucher\-benefit|a\ minuet\-voucher\ benefit|a\ minuet\ voucher\-benefit|the\ minuet\-voucher\-benefit|the\ minuet\-voucher\ benefits|the\ minuet\ voucher\-benefits|the\ minuet\-voucher\-benefits|minuet\-voucher\ benefits\ programs|minuet\-voucher\-benefits\ programs|minuet\ voucher\-benefits\ programs|annual\ minuet\ voucher\ benefit|annual\ minuet\ voucher\ benefits|annual\ minuet\ voucher\ benefit\ program|annual\ minuet\ voucher\ benefit\ plan|minuet\ voucher\ benefit\ for\ interns|minuet\ voucher\ benefits\ for\ interns|minuet\ voucher\ benefit\ program\ for\ interns|generous\ minuet\ voucher\ benefit|generous\ minuet\ voucher\ benefits|minuet\ voucher\ benefit\ for\ you|minuet\ voucher\ benefits\ for\ you|with\ a\ minuet\ voucher\ benefit|with\ a\ minuet\ voucher\ benefits|minuet\ voucher\ benefit\ program\ for\ team|minuet\ voucher\ benefits\ program\ for\ team|minuet\ voucher\ benefit\ plan\ for\ team|minuet\ voucher\ benefits\ plan\ for\ team|minuet\ voucher\ benefit\ program\ for\ the\ team|minuet\ voucher\ benefit\ plan\ for\ the\ team|minuet\ voucher\ benefit\ program\ for\ our\ team|minuet\ voucher\ benefit\ plan\ for\ our\ team|minuet\ voucher\ benefit\ package\ for\ team|minuet\ voucher\ benefits\ package\ for\ team|minuet\ voucher\ benefit\ programs\ for\ team|minuet\ voucher\ benefit\ plans\ for\ team|minuet\ voucher\ benefit\ for\ new\ hires|minuet\ voucher\ benefits\ for\ new\ hires|minuet\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ minuet\ voucher\ benefit|quarterly\ minuet\ voucher\ benefits|quarterly\ minuet\ voucher\ benefit\ program|quarterly\ minuet\ voucher\ benefit\ plan|minuet\ vouchers\ benefit|minuet\ vouchers\ benefits|minuet\ voucher\ benefit\ monthly|minuet\ voucher\ benefits\ monthly|wellness\ minuet\ voucher\ benefit|minuet\ voucher\ benefit\.\.\.|minuet\ voucher\ benefit\ program\ for\ all\ employees|minuet\ voucher\ benefit\ plan\ for\ all\ staff|minuet\ voucher\ benefit\ package\ for\ employees|minuet\ voucher\ benefit\ program\ for\ contractors|minuet\ voucher\ benefit\ scheme\ for\ employees|minuet\ voucher\ benefit\ for\ all\ team\ members|minuet\ voucher\ benefit\ available\ for\ employees|minuet\ voucher\ benefit\ included\ for\ staff|minuet\ voucher\ benefit\ stipend|minuet\ voucher\ benefit\ of\ \$100|minuet\ voucher\ benefits\ program\ for\ all\ employees|minuet\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ minuet\ voucher\ benefit|free\ monthly\ minuet\ voucher\ benefits|monthly\ free\ minuet\ voucher\ benefit|free\ weekly\ minuet\ voucher\ benefit|free\ annual\ minuet\ voucher\ benefit|free\ quarterly\ minuet\ voucher\ benefit|weekly\ minuet\ voucher\ benefit|weekly\ minuet\ voucher\ benefits|daily\ minuet\ voucher\ benefit|daily\ minuet\ voucher\ benefits|generous\ minuet\ voucher\ benefit\ program|generous\ minuet\ voucher\ benefits\ program|generous\ minuet\ voucher\ benefit\ plan|generous\ minuet\ voucher\ benefit\ package|monthly\ minuet\ voucher\ benefit\ package|monthly\ minuet\ voucher\ benefits\ package|annual\ minuet\ voucher\ benefit\ package|quarterly\ minuet\ voucher\ benefit\ package|weekly\ minuet\ voucher\ benefit\ package|monthly\ minuet\ voucher\ stipend\ benefit|minuet\ voucher\ benefit\ entitlement|minuet\ voucher\ benefits\ entitlement|minuet\ voucher\ benefit\ offer|minuet\ voucher\ benefits\ offer|minuet\ voucher\ benefit\ perk|minuet\ voucher\ benefits\ perk|minuet\ voucher\ benefit\ available\ for\ staff|minuet\ voucher\ benefit\ \(included\)|minuet\ voucher\ benefits\ \(included\)|free\ minuet\ voucher\ benefit\ for\ staff|free\ minuet\ voucher\ benefits\ for\ staff|free\ minuet\ voucher\ benefit\ for\ employees|free\ minuet\ voucher\ benefits\ for\ employees|free\ minuet\ voucher\ benefit\ for\ team|free\ minuet\ voucher\ benefit\ for\ all\ staff|free\ minuet\ voucher\ benefit\ for\ our\ staff|free\ minuet\ voucher\ benefit\ for\ our\ team|our\ minuet\ voucher\ benefit\ program|our\ minuet\ voucher\ benefits\ program|our\ minuet\ voucher\ benefit\ plan|our\ minuet\ voucher\ benefits\ plan|our\ minuet\ voucher\ benefit\ package|our\ minuet\ voucher\ benefits\ package|your\ minuet\ voucher\ benefit\ program|your\ minuet\ voucher\ benefit\ plan|minuet\ voucher\ benefit\ for\ remote\ staff|minuet\ voucher\ benefits\ for\ remote\ staff|minuet\ voucher\ benefit\ for\ remote\ employees|minuet\ voucher\ benefits\ for\ remote\ employees|minuet\ voucher\ benefit\ for\ remote\ team|minuet\ voucher\ benefit\ for\ remote\ workers|minuet\ voucher\ benefit\ for\ remote\ team\ members|remote\ minuet\ voucher\ benefit|remote\ minuet\ voucher\ benefits|remote\ minuet\ voucher\ benefit\ program|minuet\ voucher\ benefit\ for\ hybrid\ staff|minuet\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ minuet\ voucher\ benefit|minuet\ voucher\ benefit\ for\ on\-site\ staff|staff\ minuet\ voucher\ benefit|staff\ minuet\ voucher\ benefits|minuet\ voucher\ benefit\ schemes|minuet\ voucher\ benefits\ schemes|minuet\ voucher\ benefit\ of\ \$50|minuet\ voucher\ benefits\ of\ \$50|minuet\ voucher\ benefit\ of\ \$25|minuet\ voucher\ benefit\ of\ \$200|monthly\ free\ minuet\ voucher\ benefits|free\ monthly\ minuet\ voucher\ benefit\ program|with\ minuet\ voucher\ benefits|with\ the\ minuet\ voucher\ benefit|with\ the\ minuet\ voucher\ benefits|our\ minuet\ voucher\ benefit\ for\ staff|our\ minuet\ voucher\ benefits\ for\ staff|our\ minuet\ voucher\ benefit\ for\ employees|our\ minuet\ voucher\ benefit\ for\ team|your\ minuet\ voucher\ benefit\ for\ staff|minuet\ voucher\ benefits\ provided|minuet\ voucher\ benefit\ provided\ for\ staff|weekly\ minuet\ voucher\ benefit\ program|weekly\ minuet\ voucher\ benefits\ program|weekly\ minuet\ voucher\ benefit\ plan|daily\ minuet\ voucher\ benefit\ program|minuet\ voucher\ benefit\ for\ part\-timers|minuet\ voucher\ benefits\ for\ part\-timers|minuet\ voucher\ benefit\ for\ part\-time\ staff|minuet\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ minuet\ voucher\ benefit|complimentary\ minuet\ voucher\ benefits|minuet\ voucher\ benefit\ for\ vendors|minuet\ voucher\ benefits\ for\ vendors|minuet\ voucher\ benefit\ onsite|minuet\ voucher\ benefits\ onsite|minuet\ voucher\ benefit\ on\-site|minuet\ voucher\ benefit\ for\ seasonal\ staff|minuet\ voucher\ benefits\ for\ seasonal\ staff|minuet\ voucher\ benefit\ for\ temporary\ staff|minuet\ voucher\ benefits\ for\ temporary\ staff|minuet\ voucher\ benefit\ for\ contract\ staff|minuet\ voucher\ benefits\ for\ contract\ staff|minuet\ voucher\ benefits\ for\ on\-site\ staff|minuet\ voucher\ benefits\ for\ on\-site\ employees|minuet\ voucher\ benefits\ for\ hybrid\ staff|minuet\ voucher\ benefits\ for\ hybrid\ employees|minuet\ voucher\ benefit\ for\ hybrid\ team|minuet\ voucher\ benefits\ for\ hybrid\ team|minuet\ voucher\ benefits\ for\ remote\ workers|minuet\ voucher\ benefit\ for\ on\-site\ team|minuet\ voucher\ benefits\ for\ on\-site\ team|minuet\ voucher\ benefit\ for\ on\-site\ workers|minuet\ voucher\ benefits\ for\ on\-site\ workers|minuet\ voucher\ benefit\ included\ for\ everyone|minuet\ voucher\ benefits\ included\ for\ everyone|minuet\ voucher\ benefit\ \(free\)|minuet\ voucher\ benefits\ \(free\)|minuet\ voucher\ benefit\ for\ seasonal\ employees|minuet\ voucher\ benefit\ for\ temporary\ employees|seasonal\ minuet\ voucher\ benefit|temporary\ minuet\ voucher\ benefit|minuet\ voucher\ benefit\ for\ seasonal\ workers|minuet\ voucher\ benefits\ for\ seasonal\ workers|minuet\ voucher\ benefit\ for\ contract\ workers|minuet\ voucher\ benefits\ for\ contract\ workers|minuet\ voucher\ benefit\ for\ hybrid\ workers|minuet\ voucher\ benefits\ for\ hybrid\ workers|minuet\ voucher\ benefit\ options|minuet\ voucher\ benefits\ options|minuet\ voucher\ benefit\ option|minuet\ voucher\ benefit\ for\ volunteers|minuet\ voucher\ benefits\ for\ volunteers|minuet\ voucher\ benefits\?|minuet\ voucher\ benefits:|minuet\ voucher\ benefits\.|minuet\ voucher\ benefits!|minuet\ voucher\ benefits\)|minuet\ voucher\ benefit\ included\ for\ all|employees\ minuet\ voucher\ benefit|employees\ minuet\ voucher\ benefits|a\ minuet\ voucher\ benefit\ for\ employees|a\ minuet\ voucher\ benefit\ for\ staff|the\ minuet\ voucher\ benefit\ for\ employees|the\ minuet\ voucher\ benefit\ for\ staff|minuet\ voucher\ benefit\ for\ the\ whole\ team|minuet\ voucher\ benefits\ for\ the\ whole\ team|minuet\ voucher\ benefit\ for\ everybody|minuet\ voucher\ benefits\ for\ everybody|paid\ minuet\ voucher\ benefit|paid\ minuet\ voucher\ benefits|minuet\ voucher\ benefit\ reimbursement|minuet\ voucher\ benefits\ reimbursement|minuet\ voucher\ benefit\ for\ new\ staff|minuet\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ minuet\ voucher\ benefit|includes\ generous\ minuet\ voucher\ benefit|minuet\ voucher\ benefit\ for\ new\ employees|minuet\ voucher\ benefits\ for\ new\ employees|minuet\ voucher\ benefit\ for\ all|minuet\ voucher\ benefits\ for\ all|minuet\ voucher\ benefit\ for\ the\ staff|minuet\ voucher\ benefits\ for\ the\ staff|minuet\ voucher\ benefit\ for\ the\ employees|minuet\ voucher\ benefits\ for\ the\ employees|minuet\ voucher\ benefit\ for\ people|minuet\ voucher\ benefits\ for\ people|minuet\ voucher\ benefit\ for\ the\ office|minuet\ voucher\ benefits\ for\ the\ office|offers\ minuet\ voucher\ benefit|offers\ minuet\ voucher\ benefits|minuet\ voucher\ benefit\ at\ no\ cost|minuet\ voucher\ benefits\ at\ no\ cost|minuet\ voucher\ benefit\ annually|minuet\ voucher\ benefits\ annually|minuet\ voucher\ benefit\ yearly|minuet\ voucher\ benefits\ yearly|minuet\ voucher\ benefit\ for\ staff\ members|minuet\ voucher\ benefits\ for\ staff\ members|minuet\ voucher\ benefit\ of\ \$75|minuet\ voucher\ benefit\ of\ \$150|minuet\ voucher\ benefit\ of\ \$1000|yearly\ minuet\ voucher\ benefit|yearly\ minuet\ voucher\ benefits|we\ offer\ a\ minuet\ voucher\ benefit|we\ offer\ minuet\ voucher\ benefit|minuet\ voucher\ benefit\ applies|minuet\ voucher\ benefits\ apply|minuet\ voucher\ benefit\ eligibility|minuet\ voucher\ benefits\ eligibility|minuet\ voucher\ benefit\ for\ freelancers|minuet\ voucher\ benefits\ for\ freelancers|minuet\ voucher\ benefit\ for\ gig\ workers|minuet\ voucher\ benefit\ for\ shift\ workers|minuet\ voucher\ benefit\ for\ night\ staff|minuet\ voucher\ benefit\ for\ weekend\ staff|minuet\ voucher\ benefit\ for\ hourly\ staff|minuet\ voucher\ benefit\ for\ managers|minuet\ voucher\ benefit\ for\ directors|minuet\ voucher\ benefit\ for\ drivers|minuet\ voucher\ benefit\ for\ nurses|minuet\ voucher\ benefit\ for\ trainees|minuet\ voucher\ benefit\ for\ part\-time\ workers|minuet\ voucher\ benefits\ for\ part\-time\ workers|minuet\ voucher\ benefit\ for\ full\-time\ workers|minuet\ voucher\ benefits\ for\ full\-time\ workers|minuet\ voucher\ benefit\ for\ our\ contractors|minuet\ voucher\ benefits\ for\ our\ contractors|minuet\ voucher\ benefit\ of\ \$250|minuet\ voucher\ benefit\ of\ \$300|minuet\ voucher\ benefit\ worth\ \$100|minuet\ voucher\ benefit\ worth\ \$500|minuet\ voucher\ benefit\ up\ to\ \$100|minuet\ voucher\ benefits\ up\ to\ \$100|minuet\ voucher\ benefit\ \(monthly\)|minuet\ voucher\ benefits\ \(monthly\)|minuet\ voucher\ benefit\ \(remote\)|minuet\ voucher\ benefit\ \(for\ employees\)|minuet\ voucher\ benefit\ subsidy|minuet\ voucher\ benefit\ discount|minuet\ voucher\ benefit\ voucher|subsidized\ minuet\ voucher\ benefit|subsidized\ minuet\ voucher\ benefits|company\ minuet\ voucher\ benefit|company\ minuet\ voucher\ benefits|minuet\ voucher\ benefit\ –\ program|minuet\ voucher\ benefit\ –\ included|minuet\ voucher\ benefit!!|minuet\ voucher\ benefits!!|minuet\ voucher\ benefit!\?|minuet\ voucher\ benefit\ for\ students|minuet\ voucher\ benefits\ for\ students|minuet\ voucher\ benefit\ for\ learners|minuet\ voucher\ benefits\ for\ learners|minuet\ voucher\ benefit\ for\ pupils|minuet\ voucher\ benefit\ for\ teachers|minuet\ voucher\ benefit\ for\ parents|minuet\ voucher\ benefit\ for\ graduates|minuet\ voucher\ benefit\ for\ alumni|minuet\ voucher\ benefit\ for\ a\ student|student\ minuet\ voucher\ benefit|student\ minuet\ voucher\ benefits|minuet\ voucher\ benefit\ credit|minuet\ voucher\ benefits\ credit|minuet\ voucher\ benefit\ credits|minuet\ voucher\ benefit\ worth\ \$250|minuet\ voucher\ benefits\ worth\ \$250|minuet\ voucher\ benefit\ worth\ \$50|minuet\ voucher\ benefit\ worth\ \$200|minuet\ voucher\ benefit\ worth\ \$75|minuet\ voucher\ benefit\ worth\ \$150|minuet\ voucher\ benefit\ of\ \$500|minuet\ voucher\ benefits\ of\ \$500|minuet\ voucher\ benefit\ up\ to\ \$250|minuet\ voucher\ benefits\ up\ to\ \$250|minuet\ voucher\ benefit\ allowance|minuet\ voucher\ benefits\ allowance|minuet\ voucher\ benefit\ cashback|minuet\ voucher\ benefit\ rebate|minuet\ voucher\ benefit\ refund|minuet\ voucher\ benefit\-programs|minuet\ voucher\ benefits\-programs|minuet\ voucher\ benefit\-plans|minuet\ voucher\ benefit\-packages|minuet\ voucher\ benefit–program|minuet\ voucher\ benefit–programs|minuet\ voucher\ benefit–plan|minuet\ voucher\ benefit–plans|minuet\ voucher\ benefit–package|minuet\ voucher\ benefit–packages|minuet\ voucher\ benefits–program|minuet\ voucher\ benefits–programs|minuet\ voucher\ benefit—program|minuet\ voucher\ benefit—programs|minuet\ voucher\ benefit—plan|minuet\ voucher\ benefit—package|minuet\ voucher\ benefit\ \(staff\)|minuet\ voucher\ benefits\ \(staff\)|minuet\ voucher\ benefit\ \(employees\)|minuet\ voucher\ benefit\ \(team\)|minuet\ voucher\ benefit\ \(all\ staff\)|minuet\ voucher\ benefit\ \(everyone\)|minuet\ voucher\ benefit\ \(for\ staff\)|no\ minuet\ voucher\ benefit|no\ minuet\ voucher\ benefits|minuet\ voucher\ benefit\ policy|minuet\ voucher\ benefits\ policy|minuet\ voucher\ benefit\ policies|minuet\ voucher\ benefits–plan|minuet\ voucher\ benefits–plans|minuet\ voucher\ benefits–package|minuet\ voucher\ benefits–packages|minuet\ voucher\ benefits—program|minuet\ voucher\ benefits—programs|minuet\ voucher\ benefits—plan|minuet\ voucher\ benefits—plans|minuet\ voucher\ benefits—package|minuet\ voucher\ benefits—packages|minuet\ voucher\ benefit—plans|minuet\ voucher\ benefit—packages|minuet\ voucher\ benefit\-perk|minuet\ voucher\ benefit\-perks|minuet\ voucher\ benefits\-perk|minuet\ voucher\ benefit\-scheme|minuet\ voucher\ benefit\-schemes|minuet\ voucher\ benefit\-option|minuet\ voucher\ benefit\-options|minuet\ voucher\ benefit\-policy|minuet\ voucher\ benefit\-policies|minuet\ voucher\ benefit\-entitlement|minuet\ voucher\ benefit\-reimbursement|minuet\ voucher\ benefit\-stipend|minuet\ voucher\ benefit\-allowance|a\ minuet\ voucher\ benefit\ plan|a\ minuet\ voucher\ benefit\ plans|a\ minuet\ voucher\ benefit\ package|a\ minuet\ voucher\ benefit\ packages|a\ minuet\ voucher\ benefits\ plan|a\ minuet\ voucher\ benefits\ package|a\ minuet\ voucher\ benefit\ perk|a\ minuet\ voucher\ benefit\ scheme|a\ minuet\ voucher\ benefit\ policy|the\ minuet\ voucher\ benefit\ plan|the\ minuet\ voucher\ benefit\ package|the\ minuet\ voucher\ benefits\ plan|the\ minuet\ voucher\ benefits\ package|the\ minuet\ voucher\ benefit\ perk|the\ minuet\ voucher\ benefit\ scheme|minuet\ voucher\ benefit\ today|minuet\ voucher\ benefits\ today|minuet\ voucher\ benefit\ now|minuet\ voucher\ benefits\ now|minuet\ voucher\ benefit\ plan\ today|minuet\ voucher\ benefit\ program\ today|minuet\ voucher\ benefit\ of\ \$400|minuet\ voucher\ benefits\ of\ \$400|minuet\ voucher\ benefit\ worth\ \$400|minuet\ voucher\ benefits\ worth\ \$400|minuet\ voucher\ benefit\ up\ to\ \$400|minuet\ voucher\ benefits\ up\ to\ \$400|minuet\ voucher\ benefit\ of\ \$600|minuet\ voucher\ benefits\ of\ \$600|minuet\ voucher\ benefit\ worth\ \$600|minuet\ voucher\ benefits\ worth\ \$600|minuet\ voucher\ benefit\ up\ to\ \$600|minuet\ voucher\ benefits\ up\ to\ \$600|minuet\ voucher\ benefit\ of\ \$800|minuet\ voucher\ benefits\ of\ \$800|minuet\ voucher\ benefit\ worth\ \$800|minuet\ voucher\ benefits\ worth\ \$800|minuet\ voucher\ benefit\ up\ to\ \$800|minuet\ voucher\ benefits\ up\ to\ \$800|minuet\ voucher\ benefit\ for\ dads|minuet\ voucher\ benefits\ for\ dads|minuet\ voucher\ benefit\ for\ fathers|minuet\ voucher\ benefits\ for\ fathers|minuet\ voucher\ benefits\ for\ parents|minuet\ voucher\ benefit\ for\ crew|minuet\ voucher\ benefits\ for\ crew|minuet\ voucher\ benefit\ for\ aides|minuet\ voucher\ benefits\ for\ aides|minuet\ voucher\ benefit\ for\ temps|minuet\ voucher\ benefits\ for\ temps|minuet\ voucher\ benefit\ for\ helpers|minuet\ voucher\ benefits\ for\ helpers|minuet\ voucher\ benefit\ for\ apprentices|minuet\ voucher\ benefits\ for\ apprentices|minuet\ voucher\ benefit\ for\ applicants|minuet\ voucher\ benefits\ for\ applicants|minuet\ voucher\ benefit\ for\ candidates|minuet\ voucher\ benefits\ for\ candidates|minuet\ voucher\ benefit\ for\ executives|minuet\ voucher\ benefits\ for\ executives|minuet\ voucher\ benefit\ bonus|minuet\ voucher\ benefits\ bonus|minuet\ voucher\ benefit\ grant|minuet\ voucher\ benefits\ grant|minuet\ voucher\ benefit\ points|minuet\ voucher\ benefits\ points|minuet\ voucher\ benefit\ reward|minuet\ voucher\ benefits\ reward|minuet\ voucher\ benefit\ coverage|minuet\ voucher\ benefits\ coverage|minuet\ voucher\ benefit\ fund|minuet\ voucher\ benefits\ fund|minuet\ voucher\ benefit\ support|minuet\ voucher\ benefits\ support|additional\ minuet\ voucher\ benefit|additional\ minuet\ voucher\ benefits|extra\ minuet\ voucher\ benefit|extra\ minuet\ voucher\ benefits|minuet\ voucher\ benefit\ \$400|minuet\ voucher\ benefits\ \$400|minuet\ voucher\ benefit\ \$600|minuet\ voucher\ benefits\ \$600|minuet\ voucher\ benefit\ \$800|minuet\ voucher\ benefits\ \$800|minuet\ voucher\ benefit\ \$900|minuet\ voucher\ benefits\ \$900|minuet\ voucher\ benefit\ of\ \$900|minuet\ voucher\ benefits\ of\ \$900|minuet\ voucher\ benefit\ worth\ \$900|minuet\ voucher\ benefits\ worth\ \$900|minuet\ voucher\ benefit\ up\ to\ \$900|minuet\ voucher\ benefits\ up\ to\ \$900|minuet\ voucher\ benefit\ for\ moms|minuet\ voucher\ benefits\ for\ moms|minuet\ voucher\ benefit\ for\ mothers|minuet\ voucher\ benefits\ for\ mothers|minuet\ voucher\ benefit\ for\ kids|minuet\ voucher\ benefits\ for\ kids|minuet\ voucher\ benefit\ for\ children|minuet\ voucher\ benefits\ for\ children|minuet\ voucher\ benefit\ for\ seniors|minuet\ voucher\ benefits\ for\ seniors|minuet\ voucher\ benefit\ for\ retirees|minuet\ voucher\ benefits\ for\ retirees|minuet\ voucher\ benefit\ for\ veterans|minuet\ voucher\ benefits\ for\ veterans|minuet\ voucher\ benefit\ for\ spouses|minuet\ voucher\ benefits\ for\ spouses|minuet\ voucher\ benefit\ for\ partners|minuet\ voucher\ benefits\ for\ partners|minuet\ voucher\ benefit\ for\ families|minuet\ voucher\ benefits\ for\ families|minuet\ voucher\ benefit\ for\ dependents|minuet\ voucher\ benefits\ for\ dependents|minuet\ voucher\ benefit\ card|minuet\ voucher\ benefits\ card|minuet\ voucher\ benefit\ pass|minuet\ voucher\ benefits\ pass|minuet\ voucher\ benefit\ access|minuet\ voucher\ benefits\ access|minuet\ voucher\ benefit\ entry|minuet\ voucher\ benefits\ entry|minuet\ voucher\ benefit\ \$1000|minuet\ voucher\ benefits\ \$1000|minuet\ voucher\ benefit\ worth\ \$1000|minuet\ voucher\ benefits\ worth\ \$1000|minuet\ voucher\ benefit\ up\ to\ \$1000|minuet\ voucher\ benefits\ up\ to\ \$1000|minuet\ voucher\ benefit\ \$125|minuet\ voucher\ benefits\ \$125|minuet\ voucher\ benefit\ \$175|minuet\ voucher\ benefits\ \$175|minuet\ voucher\ benefit\ for\ grandparents|minuet\ voucher\ benefits\ for\ grandparents|minuet\ voucher\ benefit\ for\ toddlers|minuet\ voucher\ benefits\ for\ toddlers|minuet\ voucher\ benefit\ for\ infants|minuet\ voucher\ benefits\ for\ infants|minuet\ voucher\ benefit\ for\ babies|minuet\ voucher\ benefits\ for\ babies|minuet\ voucher\ benefit\ for\ teens|minuet\ voucher\ benefits\ for\ teens|minuet\ voucher\ benefit\ for\ teenagers|minuet\ voucher\ benefits\ for\ teenagers|minuet\ voucher\ benefit\ for\ adults|minuet\ voucher\ benefits\ for\ adults|minuet\ voucher\ benefit\ for\ women|minuet\ voucher\ benefits\ for\ women|minuet\ voucher\ benefit\ for\ men|minuet\ voucher\ benefits\ for\ men|minuet\ voucher\ benefit\ for\ girls|minuet\ voucher\ benefits\ for\ girls|minuet\ voucher\ benefit\ for\ boys|minuet\ voucher\ benefits\ for\ boys|minuet\ voucher\ benefit\ ticket|minuet\ voucher\ benefits\ ticket|minuet\ voucher\ benefits\ voucher|minuet\ voucher\ benefit\ membership|minuet\ voucher\ benefits\ membership|minuet\ voucher\ benefit\ subscription|minuet\ voucher\ benefits\ subscription|minuet\ voucher\ benefit\ \$1500|minuet\ voucher\ benefits\ \$1500|minuet\ voucher\ benefit\ worth\ \$1500|minuet\ voucher\ benefits\ worth\ \$1500|minuet\ voucher\ benefit\ up\ to\ \$1500|minuet\ voucher\ benefits\ up\ to\ \$1500|minuet\ voucher\ benefit\ \$225|minuet\ voucher\ benefits\ \$225|minuet\ voucher\ benefit\ \$275|minuet\ voucher\ benefits\ \$275|minuet\ voucher\ benefit\ is\ included|minuet\ voucher\ benefits\ are\ included|minuet\ voucher\ benefit\ is\ provided|minuet\ voucher\ benefits\ are\ provided|minuet\ voucher\ benefit\ \-\ included|minuet\ voucher\ benefits\ \-\ included|minuet\ voucher\ benefit\ \-\ provided|minuet\ voucher\ benefits\ \-\ provided|a\ monthly\ minuet\ voucher\ benefit|a\ monthly\ minuet\ voucher\ benefits|the\ monthly\ minuet\ voucher\ benefit|minuet\ voucher\ benefit\ per\ month|minuet\ voucher\ benefits\ per\ month|minuet\ voucher\ benefit\ per\ year|minuet\ voucher\ benefits\ per\ year|minuet\ voucher\ benefit\ \(worth\ \$100\)|minuet\ voucher\ benefits\ \(worth\ \$100\)|minuet\ voucher\ benefit\ \&\ more|minuet\ voucher\ benefits\ \&\ more|minuet\ voucher\ benefit\ from\ day\ one|minuet\ voucher\ benefits\ from\ day\ one|minuet\ voucher\ benefit\ for\ every\ employee|minuet\ voucher\ benefits\ for\ every\ employee|minuet\ voucher\ benefit\ for\ each\ employee|minuet\ voucher\ benefits\ for\ each\ employee|minuet\ voucher\ benefit\ for\ every\ worker|minuet\ voucher\ benefits\ for\ every\ worker|minuet\ voucher\ benefit\ for\ each\ worker|minuet\ voucher\ benefits\ for\ each\ worker|minuet\ voucher\ benefit\ for\ employee|minuet\ voucher\ benefits\ for\ employee|minuet\ voucher\ benefit\ for\ worker|minuet\ voucher\ benefits\ for\ worker|minuet\ voucher\ benefit\ for\ all\ the\ staff|minuet\ voucher\ benefits\ for\ all\ the\ staff|minuet\ voucher\ benefit\ for\ all\ the\ employees|minuet\ voucher\ benefits\ for\ all\ the\ employees|minuet\ voucher\ benefit\ perks|minuet\ voucher\ benefits\ perks|minuet\ voucher\ benefit\ weekly|minuet\ voucher\ benefits\ weekly|minuet\ voucher\ benefit\ \$700|minuet\ voucher\ benefits\ \$700|minuet\ voucher\ benefit\ \$500|minuet\ voucher\ benefits\ \$500|minuet\ voucher\ benefit\ worth\ \$950|minuet\ voucher\ benefits\ worth\ \$950|minuet\ voucher\ benefit\ worth\ \$700|minuet\ voucher\ benefits\ worth\ \$700|minuet\ voucher\ benefit\ up\ to\ \$700|minuet\ voucher\ benefits\ up\ to\ \$700|minuet\ voucher\ benefit\ for\ sons|minuet\ voucher\ benefits\ for\ sons|minuet\ voucher\ benefit\ for\ daughters|minuet\ voucher\ benefits\ for\ daughters|minuet\ voucher\ benefit\ for\ siblings|minuet\ voucher\ benefits\ for\ siblings|minuet\ voucher\ benefit\ for\ brothers|minuet\ voucher\ benefits\ for\ brothers|minuet\ voucher\ benefit\ for\ sisters|minuet\ voucher\ benefits\ for\ sisters|minuet\ voucher\ benefit\ for\ husbands|minuet\ voucher\ benefits\ for\ husbands|minuet\ voucher\ benefit\ for\ wives|minuet\ voucher\ benefits\ for\ wives|minuet\ voucher\ benefit\ for\ grandchildren|minuet\ voucher\ benefits\ for\ grandchildren|minuet\ voucher\ benefit\ for\ nieces|minuet\ voucher\ benefits\ for\ nieces|minuet\ voucher\ benefit\ for\ nephews|minuet\ voucher\ benefits\ for\ nephews|minuet\ voucher\ benefit\ for\ uncles|minuet\ voucher\ benefits\ for\ uncles|minuet\ voucher\ benefit\ for\ aunts|minuet\ voucher\ benefits\ for\ aunts|minuet\ voucher\ benefit\ for\ cousins|minuet\ voucher\ benefits\ for\ cousins|minuet\ voucher\ benefit\ wallet|minuet\ voucher\ benefits\ wallet|minuet\ voucher\ benefit\ gift|minuet\ voucher\ benefits\ gift|minuet\ voucher\ benefit\ coupon|minuet\ voucher\ benefits\ coupon|minuet\ voucher\ benefit\ deal|minuet\ voucher\ benefits\ deal|minuet\ voucher\ benefit\ credit\ card|minuet\ voucher\ benefits\ credit\ card|minuet\ voucher\ benefit\ gift\ card|minuet\ voucher\ benefits\ gift\ card|minuet\ voucher\ benefit\ \$2000|minuet\ voucher\ benefits\ \$2000|minuet\ voucher\ benefit\ worth\ \$2000|minuet\ voucher\ benefits\ worth\ \$2000|minuet\ voucher\ benefit\ up\ to\ \$2000|minuet\ voucher\ benefits\ up\ to\ \$2000|minuet\ voucher\ benefit\ \$325|minuet\ voucher\ benefits\ \$325|minuet\ voucher\ benefit\ \$375|minuet\ voucher\ benefits\ \$375|minuet\ voucher\ benefit…|minuet\ voucher\ benefits…|minuet\ voucher\ benefit\ …|minuet\ voucher\ benefits\ …|minuet\ voucher\ benefit\-|minuet\ voucher\ benefits\-|minuet\ voucher\ benefit\ \-|minuet\ voucher\ benefits\ \-|minuet\ voucher\ benefit–|minuet\ voucher\ benefits–|minuet\ voucher\ benefit—|minuet\ voucher\ benefits—|minuet\ voucher\ benefit\ wallet\ for\ employees|minuet\ voucher\ benefits\ wallet\ for\ employees|minuet\ voucher\ benefit\ wallet\ for\ staff|minuet\ voucher\ benefits\ wallet\ for\ staff|minuet\ voucher\ benefit\ for\ in\-laws|minuet\ voucher\ benefits\ for\ in\-laws|minuet\ voucher\ benefit\ for\ stepchildren|minuet\ voucher\ benefits\ for\ stepchildren|minuet\ voucher\ benefit\ for\ stepkids|minuet\ voucher\ benefits\ for\ stepkids|minuet\ voucher\ benefit\ for\ foster\ children|minuet\ voucher\ benefits\ for\ foster\ children|minuet\ voucher\ benefit\ for\ adopted\ children|minuet\ voucher\ benefits\ for\ adopted\ children|minuet\ voucher\ benefit\ for\ godchildren|minuet\ voucher\ benefits\ for\ godchildren|minuet\ voucher\ benefit\ for\ grandsons|minuet\ voucher\ benefits\ for\ grandsons|minuet\ voucher\ benefit\ for\ granddaughters|minuet\ voucher\ benefits\ for\ granddaughters|minuet\ voucher\ benefit\ for\ great\-grandchildren|minuet\ voucher\ benefits\ for\ great\-grandchildren|minuet\ voucher\ benefit\ for\ parents\-in\-law|minuet\ voucher\ benefits\ for\ parents\-in\-law|minuet\ voucher\ benefit\ for\ mothers\-in\-law|minuet\ voucher\ benefits\ for\ mothers\-in\-law|minuet\ voucher\ benefit\ for\ fathers\-in\-law|minuet\ voucher\ benefits\ for\ fathers\-in\-law|minuet\ voucher\ benefit\ for\ sisters\-in\-law|minuet\ voucher\ benefits\ for\ sisters\-in\-law|minuet\ voucher\ benefit\ for\ brothers\-in\-law|minuet\ voucher\ benefits\ for\ brothers\-in\-law|minuet\ voucher\ benefit\ check|minuet\ voucher\ benefits\ check|minuet\ voucher\ benefit\ payout|minuet\ voucher\ benefits\ payout|minuet\ voucher\ benefit\ app|minuet\ voucher\ benefits\ app|minuet\ voucher\ benefit\ portal|minuet\ voucher\ benefits\ portal|minuet\ voucher\ benefit\ account|minuet\ voucher\ benefits\ account|minuet\ voucher\ benefit\ balance|minuet\ voucher\ benefits\ balance|minuet\ voucher\ benefit\ \$2500|minuet\ voucher\ benefits\ \$2500|minuet\ voucher\ benefit\ worth\ \$2500|minuet\ voucher\ benefits\ worth\ \$2500|minuet\ voucher\ benefit\ up\ to\ \$2500|minuet\ voucher\ benefits\ up\ to\ \$2500|minuet\ voucher\ benefit\ \$100|minuet\ voucher\ benefits\ \$100|minuet\ voucher\ benefit\ \$425|minuet\ voucher\ benefits\ \$425|minuet\ voucher\ benefit\ \$475|minuet\ voucher\ benefits\ \$475|minuet\ voucher\ benefit\ each\ month|minuet\ voucher\ benefits\ each\ month|minuet\ voucher\ benefit\ every\ month|minuet\ voucher\ benefits\ every\ month|minuet\ voucher\ benefit\ each\ year|minuet\ voucher\ benefits\ each\ year|minuet\ voucher\ benefit\ every\ year|minuet\ voucher\ benefits\ every\ year|minuet\ voucher\ benefit\ each\ week|minuet\ voucher\ benefits\ each\ week|minuet\ voucher\ benefit\ every\ week|minuet\ voucher\ benefits\ every\ week|minuet\ voucher\ benefit\ each\ day|minuet\ voucher\ benefits\ each\ day|minuet\ voucher\ benefit\ every\ day|minuet\ voucher\ benefits\ every\ day|minuet\ voucher\ benefit\ per\ week|minuet\ voucher\ benefits\ per\ week|minuet\ voucher\ benefit\ per\ day|minuet\ voucher\ benefits\ per\ day|minuet\ voucher\ benefit;|minuet\ voucher\ benefits;|minuet\ voucher\ benefit,|minuet\ voucher\ benefits,|minuet\ voucher\ benefit\ check\ for\ employees|minuet\ voucher\ benefits\ check\ for\ employees|minuet\ voucher\ benefit\ account\ for\ staff|minuet\ voucher\ benefits\ account\ for\ staff|free\ minuet\ voucher\ benefits\ for\ all\ staff|free\ minuet\ voucher\ benefit\ for\ all\ employees|free\ minuet\ voucher\ benefits\ for\ all\ employees|free\ minuet\ voucher\ benefits\ for\ team|free\ minuet\ voucher\ benefit\ for\ volunteers|free\ minuet\ voucher\ benefits\ for\ volunteers|free\ minuet\ voucher\ benefit\ for\ workers|free\ minuet\ voucher\ benefits\ for\ workers|free\ minuet\ voucher\ benefit\ for\ everyone|free\ minuet\ voucher\ benefits\ for\ everyone|free\ minuet\ voucher\ benefit\ for\ team\ members|free\ minuet\ voucher\ benefits\ for\ team\ members|free\ minuet\ voucher\ benefit\ for\ colleagues|free\ minuet\ voucher\ benefits\ for\ colleagues|includes\ minuet\ voucher\ benefit\ for\ staff|includes\ minuet\ voucher\ benefits\ for\ staff|includes\ minuet\ voucher\ benefit\ for\ employees|includes\ minuet\ voucher\ benefits\ for\ employees|includes\ minuet\ voucher\ benefit\ for\ all\ staff|includes\ minuet\ voucher\ benefits\ for\ all\ staff|includes\ minuet\ voucher\ benefit\ for\ all\ employees|includes\ minuet\ voucher\ benefits\ for\ all\ employees|includes\ minuet\ voucher\ benefit\ for\ team|includes\ minuet\ voucher\ benefits\ for\ team|includes\ minuet\ voucher\ benefit\ for\ volunteers|includes\ minuet\ voucher\ benefits\ for\ volunteers|includes\ minuet\ voucher\ benefit\ for\ workers|includes\ minuet\ voucher\ benefits\ for\ workers|includes\ minuet\ voucher\ benefit\ for\ everyone|includes\ minuet\ voucher\ benefits\ for\ everyone|includes\ minuet\ voucher\ benefit\ for\ team\ members|includes\ minuet\ voucher\ benefits\ for\ team\ members|includes\ minuet\ voucher\ benefit\ for\ colleagues|includes\ minuet\ voucher\ benefits\ for\ colleagues|with\ minuet\ voucher\ benefit\ for\ staff|with\ minuet\ voucher\ benefits\ for\ staff|with\ minuet\ voucher\ benefit\ for\ employees|with\ minuet\ voucher\ benefits\ for\ employees|with\ minuet\ voucher\ benefit\ for\ all\ staff|with\ minuet\ voucher\ benefits\ for\ all\ staff|with\ minuet\ voucher\ benefit\ for\ all\ employees|with\ minuet\ voucher\ benefits\ for\ all\ employees|with\ minuet\ voucher\ benefit\ for\ team|with\ minuet\ voucher\ benefits\ for\ team|with\ minuet\ voucher\ benefit\ for\ volunteers|with\ minuet\ voucher\ benefits\ for\ volunteers|with\ minuet\ voucher\ benefit\ for\ workers|with\ minuet\ voucher\ benefits\ for\ workers|with\ minuet\ voucher\ benefit\ for\ everyone|with\ minuet\ voucher\ benefits\ for\ everyone|with\ minuet\ voucher\ benefit\ for\ team\ members|with\ minuet\ voucher\ benefits\ for\ team\ members|with\ minuet\ voucher\ benefit\ for\ colleagues|with\ minuet\ voucher\ benefits\ for\ colleagues|our\ minuet\ voucher\ benefits\ for\ employees|our\ minuet\ voucher\ benefit\ for\ all\ staff|our\ minuet\ voucher\ benefits\ for\ all\ staff|our\ minuet\ voucher\ benefit\ for\ all\ employees|our\ minuet\ voucher\ benefits\ for\ all\ employees|our\ minuet\ voucher\ benefits\ for\ team|our\ minuet\ voucher\ benefit\ for\ volunteers|our\ minuet\ voucher\ benefits\ for\ volunteers|our\ minuet\ voucher\ benefit\ for\ workers|our\ minuet\ voucher\ benefits\ for\ workers|our\ minuet\ voucher\ benefit\ for\ everyone|our\ minuet\ voucher\ benefits\ for\ everyone|our\ minuet\ voucher\ benefit\ for\ team\ members|our\ minuet\ voucher\ benefits\ for\ team\ members|our\ minuet\ voucher\ benefit\ for\ colleagues|our\ minuet\ voucher\ benefits\ for\ colleagues|your\ minuet\ voucher\ benefits\ for\ staff|your\ minuet\ voucher\ benefit\ for\ employees|your\ minuet\ voucher\ benefits\ for\ employees|your\ minuet\ voucher\ benefit\ for\ all\ staff|your\ minuet\ voucher\ benefits\ for\ all\ staff|your\ minuet\ voucher\ benefit\ for\ all\ employees|your\ minuet\ voucher\ benefits\ for\ all\ employees|your\ minuet\ voucher\ benefit\ for\ team|your\ minuet\ voucher\ benefits\ for\ team|your\ minuet\ voucher\ benefit\ for\ volunteers|your\ minuet\ voucher\ benefits\ for\ volunteers|your\ minuet\ voucher\ benefit\ for\ workers|your\ minuet\ voucher\ benefits\ for\ workers|your\ minuet\ voucher\ benefit\ for\ everyone|your\ minuet\ voucher\ benefits\ for\ everyone|your\ minuet\ voucher\ benefit\ for\ team\ members|your\ minuet\ voucher\ benefits\ for\ team\ members|your\ minuet\ voucher\ benefit\ for\ colleagues|your\ minuet\ voucher\ benefits\ for\ colleagues|minuet\ voucher\ benefit\ for\ widows|minuet\ voucher\ benefits\ for\ widows|minuet\ voucher\ benefit\ for\ widowers|minuet\ voucher\ benefits\ for\ widowers|minuet\ voucher\ benefit\ for\ orphans|minuet\ voucher\ benefits\ for\ orphans|minuet\ voucher\ benefit\ for\ foster\ parents|minuet\ voucher\ benefits\ for\ foster\ parents|minuet\ voucher\ benefit\ for\ single\ parents|minuet\ voucher\ benefits\ for\ single\ parents|minuet\ voucher\ benefit\ for\ new\ parents|minuet\ voucher\ benefits\ for\ new\ parents|minuet\ voucher\ benefit\ for\ expecting\ mothers|minuet\ voucher\ benefits\ for\ expecting\ mothers|minuet\ voucher\ benefit\ for\ pregnant\ women|minuet\ voucher\ benefits\ for\ pregnant\ women|minuet\ voucher\ benefit\ helpline|minuet\ voucher\ benefits\ helpline|minuet\ voucher\ benefit\ hotline|minuet\ voucher\ benefits\ hotline|minuet\ voucher\ benefit\ center|minuet\ voucher\ benefits\ center|minuet\ voucher\ benefit\ centre|minuet\ voucher\ benefits\ centre|minuet\ voucher\ benefit\ office|minuet\ voucher\ benefits\ office|minuet\ voucher\ benefit\ desk|minuet\ voucher\ benefits\ desk|minuet\ voucher\ benefit\ line|minuet\ voucher\ benefits\ line|minuet\ voucher\ benefit\ \$3000|minuet\ voucher\ benefits\ \$3000|minuet\ voucher\ benefit\ worth\ \$3000|minuet\ voucher\ benefits\ worth\ \$3000|minuet\ voucher\ benefit\ up\ to\ \$3000|minuet\ voucher\ benefits\ up\ to\ \$3000|minuet\ voucher\ benefit\ \$525|minuet\ voucher\ benefits\ \$525|minuet\ voucher\ benefit\ \$575|minuet\ voucher\ benefits\ \$575|minuet\ voucher\ benefit\ twice\ a\ month|minuet\ voucher\ benefits\ twice\ a\ month|minuet\ voucher\ benefit\ twice\ a\ year|minuet\ voucher\ benefits\ twice\ a\ year|minuet\ voucher\ benefit\ once\ a\ month|minuet\ voucher\ benefits\ once\ a\ month|minuet\ voucher\ benefit\ once\ a\ year|minuet\ voucher\ benefits\ once\ a\ year|minuet\ voucher\ benefit\.\.|minuet\ voucher\ benefits\.\.|free\ minuet\-voucher\ benefit|free\ minuet\-voucher\ benefits|includes\ minuet\-voucher\ benefit|includes\ minuet\-voucher\ benefits|with\ minuet\-voucher\ benefit|with\ minuet\-voucher\ benefits|our\ minuet\-voucher\ benefit|our\ minuet\-voucher\ benefits|your\ minuet\-voucher\ benefit|your\ minuet\-voucher\ benefits|a\ minuet\-voucher\ benefits|the\ minuet\-voucher\ benefit|monthly\ minuet\-voucher\ benefit|monthly\ minuet\-voucher\ benefits|annual\ minuet\-voucher\ benefit|annual\ minuet\-voucher\ benefits|generous\ minuet\-voucher\ benefit|generous\ minuet\-voucher\ benefits|paid\ minuet\-voucher\ benefit|paid\ minuet\-voucher\ benefits|minuet\-voucher\ benefits\ for\ employees|minuet\-voucher\ benefits\ for\ all\ staff|minuet\-voucher\ benefits\ for\ all\ employees|minuet\-voucher\ benefits\ for\ team|minuet\-voucher\ benefit\ for\ volunteers|minuet\-voucher\ benefits\ for\ volunteers|minuet\-voucher\ benefit\ for\ workers|minuet\-voucher\ benefits\ for\ workers|minuet\-voucher\ benefit\ for\ everyone|minuet\-voucher\ benefits\ for\ everyone|minuet\-voucher\ benefit\ for\ team\ members|minuet\-voucher\ benefits\ for\ team\ members|minuet\-voucher\ benefit\ for\ colleagues|minuet\-voucher\ benefits\ for\ colleagues|minuet\-voucher\ benefit\ for\ contractors|minuet\-voucher\ benefits\ for\ contractors|minuet\-voucher\ benefit\ for\ interns|minuet\-voucher\ benefits\ for\ interns|minuet\-voucher\ benefit\ package|minuet\-voucher\ benefits\ package|minuet\-voucher\ benefit\ scheme|minuet\-voucher\ benefits\ scheme|minuet\-voucher\ benefit\ policy|minuet\-voucher\ benefits\ policy|minuet\-voucher\ benefit\ perk|minuet\-voucher\ benefits\ perk|minuet\-voucher\ benefit\ options|minuet\-voucher\ benefits\ options|minuet\ voucher\ benefit\ \$3500|minuet\ voucher\ benefits\ \$3500|minuet\ voucher\ benefit\ worth\ \$3500|minuet\ voucher\ benefits\ worth\ \$3500|minuet\ voucher\ benefit\ up\ to\ \$3500|minuet\ voucher\ benefits\ up\ to\ \$3500|minuet\ voucher\ benefit\ \$625|minuet\ voucher\ benefits\ \$625|minuet\ voucher\ benefit\ \$675|minuet\ voucher\ benefits\ \$675|minuet\ voucher\ benefit\ for\ stepparents|minuet\ voucher\ benefits\ for\ stepparents|minuet\ voucher\ benefit\ for\ stepmothers|minuet\ voucher\ benefits\ for\ stepmothers|minuet\ voucher\ benefit\ for\ stepfathers|minuet\ voucher\ benefits\ for\ stepfathers|minuet\ voucher\ benefit\ for\ godparents|minuet\ voucher\ benefits\ for\ godparents|minuet\ voucher\ benefit\ for\ godmothers|minuet\ voucher\ benefits\ for\ godmothers|minuet\ voucher\ benefit\ for\ godfathers|minuet\ voucher\ benefits\ for\ godfathers|minuet\ voucher\ benefit\ for\ boyfriends|minuet\ voucher\ benefits\ for\ boyfriends|minuet\ voucher\ benefit\ for\ girlfriends|minuet\ voucher\ benefits\ for\ girlfriends|minuet\ voucher\ benefit\ marketplace|minuet\ voucher\ benefits\ marketplace|minuet\ voucher\ benefit\ store|minuet\ voucher\ benefits\ store|minuet\ voucher\ benefit\ shop|minuet\ voucher\ benefits\ shop|minuet\ voucher\ benefit\ catalog|minuet\ voucher\ benefits\ catalog|minuet\ voucher\ benefit\ catalogue|minuet\ voucher\ benefits\ catalogue|minuet\ voucher\ benefit\ directory|minuet\ voucher\ benefits\ directory|minuet\ voucher\ benefit\ guide|minuet\ voucher\ benefits\ guide|minuet\ voucher\ benefit\ handbook|minuet\ voucher\ benefits\ handbook|minuet\ voucher\ benefit\ every\ other\ month|minuet\ voucher\ benefits\ every\ other\ month|minuet\ voucher\ benefit\ every\ other\ year|minuet\ voucher\ benefits\ every\ other\ year|minuet\ voucher\ benefit\ every\ other\ week|minuet\ voucher\ benefits\ every\ other\ week|minuet\ voucher\ benefit\ twice\ weekly|minuet\ voucher\ benefits\ twice\ weekly|minuet\ voucher\ benefit\ twice\ monthly|minuet\ voucher\ benefits\ twice\ monthly|minuet\ voucher\ benefit\ twice\ yearly|minuet\ voucher\ benefits\ twice\ yearly|minuet\ voucher\ benefit\ once\ weekly|minuet\ voucher\ benefits\ once\ weekly|minuet\ voucher\ benefits\.\.\.|"minuet\ voucher\ benefit"|"minuet\ voucher\ benefits"|'minuet\ voucher\ benefit'|'minuet\ voucher\ benefits'|“minuet\ voucher\ benefit”|“minuet\ voucher\ benefits”|‘minuet\ voucher\ benefit’|‘minuet\ voucher\ benefits’|\[minuet\ voucher\ benefit\]|\[minuet\ voucher\ benefits\]|\{minuet\ voucher\ benefit\}|\{minuet\ voucher\ benefits\}|«minuet\ voucher\ benefit»|«minuet\ voucher\ benefits»|\(minuet\ voucher\ benefit|\(minuet\ voucher\ benefits|\[minuet\ voucher\ benefit|\[minuet\ voucher\ benefits|minuet​\ voucher\ benefit|minuet​\ voucher\ benefits|minuet\ voucher\ bene​fit|minuet\ voucher\ bene​fits|minuet‌\ voucher\ benefit|minuet‌\ voucher\ benefits|minuet\ voucher\ bene‌fit|minuet\ voucher\ bene‌fits|minuet‍\ voucher\ benefit|minuet‍\ voucher\ benefits|minuet\ voucher\ bene‍fit|minuet\ voucher\ bene‍fits|minuet­\ voucher\ benefit|minuet­\ voucher\ benefits|minuet\ voucher\ bene­fit|minuet\ voucher\ bene­fits|minuet⁠\ voucher\ benefit|minuet⁠\ voucher\ benefits|minuet\ voucher\ bene⁠fit|minuet\ voucher\ bene⁠fits|minuet﻿\ voucher\ benefit|minuet﻿\ voucher\ benefits|minuet\ voucher\ bene﻿fit|minuet\ voucher\ bene﻿fits|minuet\ voucher\ benefit\ \&\ perks|minuet\ voucher\ benefits\ \&\ perks|minuet\ voucher\ benefit\ \+\ perks|minuet\ voucher\ benefits\ \+\ perks|minuet\ voucher\ benefit\ \&\ benefits|minuet\ voucher\ benefits\ \&\ benefits|minuet\ voucher\ benefit\ \+\ benefits|minuet\ voucher\ benefits\ \+\ benefits|minuet\ voucher\ benefit\ \&\ extras|minuet\ voucher\ benefits\ \&\ extras|minuet\ voucher\ benefit\ \+\ extras|minuet\ voucher\ benefits\ \+\ extras|plus\ minuet\ voucher\ benefit|plus\ minuet\ voucher\ benefits|plus\ minuet\ voucher\ benefit\ program|plus\ minuet\ voucher\ benefits\ program|also\ minuet\ voucher\ benefit|also\ minuet\ voucher\ benefits|also\ minuet\ voucher\ benefit\ program|also\ minuet\ voucher\ benefits\ program|our\ minuet\ voucher\ benefit\ scheme|our\ minuet\ voucher\ benefits\ scheme|our\ minuet\ voucher\ benefit\ perk|our\ minuet\ voucher\ benefits\ perk|your\ minuet\ voucher\ benefits\ program|your\ minuet\ voucher\ benefits\ plan|your\ minuet\ voucher\ benefit\ package|your\ minuet\ voucher\ benefits\ package|your\ minuet\ voucher\ benefit\ scheme|your\ minuet\ voucher\ benefits\ scheme|your\ minuet\ voucher\ benefit\ perk|your\ minuet\ voucher\ benefits\ perk|the\ minuet\ voucher\ benefits\ program|the\ minuet\ voucher\ benefits\ scheme|the\ minuet\ voucher\ benefits\ perk|a\ minuet\ voucher\ benefits\ scheme|a\ minuet\ voucher\ benefits\ perk|free\ minuet\ voucher\ benefit\ package|free\ minuet\ voucher\ benefits\ package|free\ minuet\ voucher\ benefit\ scheme|free\ minuet\ voucher\ benefits\ scheme|free\ minuet\ voucher\ benefit\ perk|free\ minuet\ voucher\ benefits\ perk|staff\ minuet\ voucher\ benefits\ program|staff\ minuet\ voucher\ benefit\ plan|staff\ minuet\ voucher\ benefits\ plan|staff\ minuet\ voucher\ benefit\ package|staff\ minuet\ voucher\ benefits\ package|staff\ minuet\ voucher\ benefit\ scheme|staff\ minuet\ voucher\ benefits\ scheme|staff\ minuet\ voucher\ benefit\ perk|staff\ minuet\ voucher\ benefits\ perk|employee\ minuet\ voucher\ benefits\ plan|employee\ minuet\ voucher\ benefit\ package|employee\ minuet\ voucher\ benefits\ package|employee\ minuet\ voucher\ benefit\ scheme|employee\ minuet\ voucher\ benefits\ scheme|employee\ minuet\ voucher\ benefit\ perk|employee\ minuet\ voucher\ benefits\ perk|monthly\ minuet\ voucher\ benefit\ scheme|monthly\ minuet\ voucher\ benefits\ scheme|monthly\ minuet\ voucher\ benefit\ perk|monthly\ minuet\ voucher\ benefits\ perk|annual\ minuet\ voucher\ benefits\ program|annual\ minuet\ voucher\ benefits\ plan|annual\ minuet\ voucher\ benefits\ package|annual\ minuet\ voucher\ benefit\ scheme|annual\ minuet\ voucher\ benefits\ scheme|annual\ minuet\ voucher\ benefit\ perk|annual\ minuet\ voucher\ benefits\ perk|generous\ minuet\ voucher\ benefits\ plan|generous\ minuet\ voucher\ benefits\ package|generous\ minuet\ voucher\ benefit\ scheme|generous\ minuet\ voucher\ benefits\ scheme|generous\ minuet\ voucher\ benefit\ perk|generous\ minuet\ voucher\ benefits\ perk|paid\ minuet\ voucher\ benefit\ program|paid\ minuet\ voucher\ benefits\ program|paid\ minuet\ voucher\ benefit\ plan|paid\ minuet\ voucher\ benefits\ plan|paid\ minuet\ voucher\ benefit\ package|paid\ minuet\ voucher\ benefits\ package|paid\ minuet\ voucher\ benefit\ scheme|paid\ minuet\ voucher\ benefits\ scheme|paid\ minuet\ voucher\ benefit\ perk|paid\ minuet\ voucher\ benefits\ perk|includes\ minuet\ voucher\ benefits\ program|includes\ minuet\ voucher\ benefit\ plan|includes\ minuet\ voucher\ benefits\ plan|includes\ minuet\ voucher\ benefit\ package|includes\ minuet\ voucher\ benefits\ package|includes\ minuet\ voucher\ benefit\ scheme|includes\ minuet\ voucher\ benefits\ scheme|includes\ minuet\ voucher\ benefit\ perk|includes\ minuet\ voucher\ benefits\ perk|with\ minuet\ voucher\ benefit\ program|with\ minuet\ voucher\ benefits\ program|with\ minuet\ voucher\ benefit\ plan|with\ minuet\ voucher\ benefits\ plan|with\ minuet\ voucher\ benefit\ package|with\ minuet\ voucher\ benefits\ package|with\ minuet\ voucher\ benefit\ scheme|with\ minuet\ voucher\ benefits\ scheme|with\ minuet\ voucher\ benefit\ perk|with\ minuet\ voucher\ benefits\ perk|minuet\ voucher\ benefit\ for\ fiances|minuet\ voucher\ benefits\ for\ fiances|minuet\ voucher\ benefit\ for\ fiancees|minuet\ voucher\ benefits\ for\ fiancees|minuet\ voucher\ benefit\ for\ roommates|minuet\ voucher\ benefits\ for\ roommates|minuet\ voucher\ benefit\ for\ housemates|minuet\ voucher\ benefits\ for\ housemates|minuet\ voucher\ benefit\ for\ neighbors|minuet\ voucher\ benefits\ for\ neighbors|minuet\ voucher\ benefit\ for\ neighbours|minuet\ voucher\ benefits\ for\ neighbours|minuet\ voucher\ benefit\ for\ guests|minuet\ voucher\ benefits\ for\ guests|minuet\ voucher\ benefit\ for\ visitors|minuet\ voucher\ benefits\ for\ visitors|minuet\ voucher\ benefit\ lounge|minuet\ voucher\ benefits\ lounge|minuet\ voucher\ benefit\ room|minuet\ voucher\ benefits\ room|minuet\ voucher\ benefit\ space|minuet\ voucher\ benefits\ space|minuet\ voucher\ benefit\ area|minuet\ voucher\ benefits\ area|minuet\ voucher\ benefit\ zone|minuet\ voucher\ benefits\ zone|minuet\ voucher\ benefit\ corner|minuet\ voucher\ benefits\ corner|minuet\ voucher\ benefit\ hub|minuet\ voucher\ benefits\ hub|minuet\ voucher\ benefit\ club|minuet\ voucher\ benefits\ club|minuet\ voucher\ benefit\ \$4000|minuet\ voucher\ benefits\ \$4000|minuet\ voucher\ benefit\ worth\ \$4000|minuet\ voucher\ benefits\ worth\ \$4000|minuet\ voucher\ benefit\ up\ to\ \$4000|minuet\ voucher\ benefits\ up\ to\ \$4000|minuet\ voucher\ benefit\ \$725|minuet\ voucher\ benefits\ \$725|minuet\ voucher\ benefit\ \$775|minuet\ voucher\ benefits\ \$775|minuet\ voucher\ benefit\ every\ fortnight|minuet\ voucher\ benefits\ every\ fortnight|minuet\ voucher\ benefit\ fortnightly|minuet\ voucher\ benefits\ fortnightly|minuet\ voucher\ benefit\ biweekly|minuet\ voucher\ benefits\ biweekly|minuet\ voucher\ benefit\ every\ two\ weeks|minuet\ voucher\ benefits\ every\ two\ weeks|minuet\ voucher\ benefit\ every\ two\ months|minuet\ voucher\ benefits\ every\ two\ months|minuet\ voucher\ benefit\~|minuet\ voucher\ benefits\~|minuet\ voucher\ benefit\*|minuet\ voucher\ benefits\*|minuet\ voucher\ benefit\ for\ landlords|minuet\ voucher\ benefits\ for\ landlords|minuet\ voucher\ benefit\ for\ landladies|minuet\ voucher\ benefits\ for\ landladies|minuet\ voucher\ benefit\ for\ tenants|minuet\ voucher\ benefits\ for\ tenants|minuet\ voucher\ benefit\ for\ renters|minuet\ voucher\ benefits\ for\ renters|minuet\ voucher\ benefit\ for\ homeowners|minuet\ voucher\ benefits\ for\ homeowners|minuet\ voucher\ benefit\ for\ residents|minuet\ voucher\ benefits\ for\ residents|minuet\ voucher\ benefit\ for\ occupants|minuet\ voucher\ benefits\ for\ occupants|minuet\ voucher\ benefit\ for\ dwellers|minuet\ voucher\ benefits\ for\ dwellers|minuet\ voucher\ benefit\ for\ lodgers|minuet\ voucher\ benefits\ for\ lodgers|minuet\ voucher\ benefit\ for\ boarders|minuet\ voucher\ benefits\ for\ boarders|minuet\ voucher\ benefit\ arena|minuet\ voucher\ benefits\ arena|minuet\ voucher\ benefit\ stadium|minuet\ voucher\ benefits\ stadium|minuet\ voucher\ benefit\ venue|minuet\ voucher\ benefits\ venue|minuet\ voucher\ benefit\ campus|minuet\ voucher\ benefits\ campus|minuet\ voucher\ benefit\ facility|minuet\ voucher\ benefits\ facility|minuet\ voucher\ benefit\ complex|minuet\ voucher\ benefits\ complex|minuet\ voucher\ benefit\ pavilion|minuet\ voucher\ benefits\ pavilion|minuet\ voucher\ benefit\ terrace|minuet\ voucher\ benefits\ terrace|minuet\ voucher\ benefit\ balcony|minuet\ voucher\ benefits\ balcony|minuet\ voucher\ benefit\ deck|minuet\ voucher\ benefits\ deck|minuet\ voucher\ benefit\ patio|minuet\ voucher\ benefits\ patio|minuet\ voucher\ benefit\ \$4500|minuet\ voucher\ benefits\ \$4500|minuet\ voucher\ benefit\ worth\ \$4500|minuet\ voucher\ benefits\ worth\ \$4500|minuet\ voucher\ benefit\ up\ to\ \$4500|minuet\ voucher\ benefits\ up\ to\ \$4500|minuet\ voucher\ benefit\ \$825|minuet\ voucher\ benefits\ \$825|minuet\ voucher\ benefit\ \$875|minuet\ voucher\ benefits\ \$875|minuet\ voucher\ benefit\ each\ quarter|minuet\ voucher\ benefits\ each\ quarter|minuet\ voucher\ benefit\ per\ quarter|minuet\ voucher\ benefits\ per\ quarter|minuet\ voucher\ benefit\ every\ semester|minuet\ voucher\ benefits\ every\ semester|minuet\ voucher\ benefit\ each\ semester|minuet\ voucher\ benefits\ each\ semester|minuet\ voucher\ benefit\ per\ semester|minuet\ voucher\ benefits\ per\ semester|minuet\ voucher\ benefit\ every\ trimester|minuet\ voucher\ benefits\ every\ trimester|minuet\ voucher\ benefit\^|minuet\ voucher\ benefits\^|minuet\ voucher\ benefit\#|minuet\ voucher\ benefits\#|minuet\ voucher\ benefit@|minuet\ voucher\ benefits@|•minuet\ voucher\ benefit|•minuet\ voucher\ benefits|\*\ minuet\ voucher\ benefit|\*\ minuet\ voucher\ benefits|>\ minuet\ voucher\ benefit|>\ minuet\ voucher\ benefits|—\ minuet\ voucher\ benefit|—\ minuet\ voucher\ benefits|–\ minuet\ voucher\ benefit|–\ minuet\ voucher\ benefits|enjoy\ minuet\ voucher\ benefit|enjoy\ minuet\ voucher\ benefits|enjoy\ minuet\ voucher\ benefit\ program|enjoy\ minuet\ voucher\ benefits\ program|get\ minuet\ voucher\ benefit|get\ minuet\ voucher\ benefits|get\ minuet\ voucher\ benefit\ program|get\ minuet\ voucher\ benefits\ program|receive\ minuet\ voucher\ benefit|receive\ minuet\ voucher\ benefits|receive\ minuet\ voucher\ benefit\ program|receive\ minuet\ voucher\ benefits\ program|offering\ minuet\ voucher\ benefit|offering\ minuet\ voucher\ benefits|offering\ minuet\ voucher\ benefit\ program|offering\ minuet\ voucher\ benefits\ program|providing\ minuet\ voucher\ benefit|providing\ minuet\ voucher\ benefits|providing\ minuet\ voucher\ benefit\ program|providing\ minuet\ voucher\ benefits\ program|featuring\ minuet\ voucher\ benefit|featuring\ minuet\ voucher\ benefits|featuring\ minuet\ voucher\ benefit\ program|featuring\ minuet\ voucher\ benefits\ program|minuet\ voucher\ benefit\ \&\ rewards|minuet\ voucher\ benefits\ \&\ rewards|minuet\ voucher\ benefit\ \+\ rewards|minuet\ voucher\ benefits\ \+\ rewards|minuet\ voucher\ benefit\ \&\ savings|minuet\ voucher\ benefits\ \&\ savings|minuet\ voucher\ benefit\ \+\ savings|minuet\ voucher\ benefits\ \+\ savings|minuet\ voucher\ benefit\ \&\ discounts|minuet\ voucher\ benefits\ \&\ discounts|minuet\ voucher\ benefit\ \+\ discounts|minuet\ voucher\ benefits\ \+\ discounts|‹minuet\ voucher\ benefit›|‹minuet\ voucher\ benefits›|„minuet\ voucher\ benefit“|„minuet\ voucher\ benefits“|〈minuet\ voucher\ benefit〉|〈minuet\ voucher\ benefits〉|​minuet\ voucher\ benefit|​minuet\ voucher\ benefits|minuet\ voucher\ benefit​|minuet\ voucher\ benefits​|⁠minuet\ voucher\ benefit|⁠minuet\ voucher\ benefits|minuet\ voucher\ benefit⁠|minuet\ voucher\ benefits⁠|﻿minuet\ voucher\ benefit|﻿minuet\ voucher\ benefits|minuet\ voucher\ benefit﻿|minuet\ voucher\ benefits﻿|great\ minuet\ voucher\ benefit|great\ minuet\ voucher\ benefits|great\ minuet\ voucher\ benefit\ program|discounted\ minuet\ voucher\ benefit|discounted\ minuet\ voucher\ benefits|discounted\ minuet\ voucher\ benefit\ program|employer\-paid\ minuet\ voucher\ benefit|employer\-paid\ minuet\ voucher\ benefits|employer\-paid\ minuet\ voucher\ benefit\ program|company\-paid\ minuet\ voucher\ benefit|company\-paid\ minuet\ voucher\ benefits|company\-paid\ minuet\ voucher\ benefit\ program|exclusive\ minuet\ voucher\ benefit|exclusive\ minuet\ voucher\ benefits|exclusive\ minuet\ voucher\ benefit\ program|premium\ minuet\ voucher\ benefit|premium\ minuet\ voucher\ benefits|premium\ minuet\ voucher\ benefit\ program|minuet\ voucher\ benefit\ after\ probation|minuet\ voucher\ benefits\ after\ probation|minuet\ voucher\ benefit\ for\ part\-time\ employees|minuet\ voucher\ benefits\ for\ part\-time\ employees|minuet\ voucher\ benefit\ for\ full\-time\ employees|minuet\ voucher\ benefits\ for\ full\-time\ employees|minuet\ voucher\ benefit\?\?|minuet\ voucher\ benefits\?\?|minuet\ voucher\ benefits!\?|minuet\ voucher\ benefit\ for\ customers|minuet\ voucher\ benefits\ for\ customers|minuet\ voucher\ benefit\ for\ clients|minuet\ voucher\ benefits\ for\ clients|minuet\ voucher\ benefits\ for\ members|minuet\ voucher\ benefit\ for\ subscribers|minuet\ voucher\ benefits\ for\ subscribers|minuet\ voucher\ benefit\ for\ patrons|minuet\ voucher\ benefits\ for\ patrons|minuet\ voucher\ benefit\ for\ shoppers|minuet\ voucher\ benefits\ for\ shoppers|minuet\ voucher\ benefit\ for\ buyers|minuet\ voucher\ benefits\ for\ buyers|minuet\ voucher\ benefit\ for\ users|minuet\ voucher\ benefits\ for\ users|minuet\ voucher\ benefit\ studio|minuet\ voucher\ benefits\ studio|minuet\ voucher\ benefit\ gymnasium|minuet\ voucher\ benefits\ gymnasium|minuet\ voucher\ benefit\ courtyard|minuet\ voucher\ benefits\ courtyard|minuet\ voucher\ benefit\ garden|minuet\ voucher\ benefits\ garden|minuet\ voucher\ benefit\ rooftop|minuet\ voucher\ benefits\ rooftop|minuet\ voucher\ benefit\ clubhouse|minuet\ voucher\ benefits\ clubhouse|minuet\ voucher\ benefit\ lodge|minuet\ voucher\ benefits\ lodge|minuet\ voucher\ benefit\ resort|minuet\ voucher\ benefits\ resort|minuet\ voucher\ benefit\ \$5000|minuet\ voucher\ benefits\ \$5000|minuet\ voucher\ benefit\ worth\ \$5000|minuet\ voucher\ benefits\ worth\ \$5000|minuet\ voucher\ benefit\ up\ to\ \$5000|minuet\ voucher\ benefits\ up\ to\ \$5000|minuet\ voucher\ benefit\ \$925|minuet\ voucher\ benefits\ \$925|minuet\ voucher\ benefit\ \$975|minuet\ voucher\ benefits\ \$975|minuet\ voucher\ benefit\ per\ annum|minuet\ voucher\ benefits\ per\ annum|minuet\ voucher\ benefit\ each\ trimester|minuet\ voucher\ benefits\ each\ trimester|minuet\ voucher\ benefit\ per\ trimester|minuet\ voucher\ benefits\ per\ trimester|minuet\ voucher\ benefit\ every\ academic\ year|minuet\ voucher\ benefits\ every\ academic\ year|minuet\ voucher\ benefit\ each\ academic\ year|minuet\ voucher\ benefits\ each\ academic\ year|claim\ minuet\ voucher\ benefit|claim\ minuet\ voucher\ benefits|redeem\ minuet\ voucher\ benefit|redeem\ minuet\ voucher\ benefits|unlock\ minuet\ voucher\ benefit|unlock\ minuet\ voucher\ benefits|access\ minuet\ voucher\ benefit|access\ minuet\ voucher\ benefits|explore\ minuet\ voucher\ benefit|explore\ minuet\ voucher\ benefits|discover\ minuet\ voucher\ benefit|discover\ minuet\ voucher\ benefits|minuet\ voucher\ benefit\ \&\ bonuses|minuet\ voucher\ benefits\ \&\ bonuses|minuet\ voucher\ benefit\ \+\ bonuses|minuet\ voucher\ benefits\ \+\ bonuses|minuet\ voucher\ benefit\ \&\ offers|minuet\ voucher\ benefits\ \&\ offers|minuet\ voucher\ benefit\ \+\ offers|minuet\ voucher\ benefits\ \+\ offers|minuet\ voucher\ benefit\ \&\ deals|minuet\ voucher\ benefits\ \&\ deals|minuet\ voucher\ benefit\ \+\ deals|minuet\ voucher\ benefits\ \+\ deals|《minuet\ voucher\ benefit》|《minuet\ voucher\ benefits》|「minuet\ voucher\ benefit」|「minuet\ voucher\ benefits」|【minuet\ voucher\ benefit】|【minuet\ voucher\ benefits】|minuet\ voucher\ benefit%|minuet\ voucher\ benefits%|amazing\ minuet\ voucher\ benefit|amazing\ minuet\ voucher\ benefits|amazing\ minuet\ voucher\ benefit\ program|wonderful\ minuet\ voucher\ benefit|wonderful\ minuet\ voucher\ benefits|wonderful\ minuet\ voucher\ benefit\ program|outstanding\ minuet\ voucher\ benefit|outstanding\ minuet\ voucher\ benefits|outstanding\ minuet\ voucher\ benefit\ program|exceptional\ minuet\ voucher\ benefit|exceptional\ minuet\ voucher\ benefits|exceptional\ minuet\ voucher\ benefit\ program|special\ minuet\ voucher\ benefit|special\ minuet\ voucher\ benefits|special\ minuet\ voucher\ benefit\ program|unique\ minuet\ voucher\ benefit|unique\ minuet\ voucher\ benefits|unique\ minuet\ voucher\ benefit\ program|\$200\ minuet\ voucher\ benefit|\$200\ minuet\ voucher\ benefits|\$500\ minuet\ voucher\ benefit|\$500\ minuet\ voucher\ benefits|minuet\ voucher\ benefit\ up\ to\ \$500|minuet\ voucher\ benefits\ up\ to\ \$500|minuet\ voucher\ benefit\ on\ fridays|minuet\ voucher\ benefits\ on\ fridays|minuet\ voucher\ benefit\ on\ weekends|minuet\ voucher\ benefits\ on\ weekends|minuet\ voucher\ benefit\ every\ friday|minuet\ voucher\ benefit\ each\ friday|minuet\ voucher\ benefit\ for\ athletes|minuet\ voucher\ benefits\ for\ athletes|minuet\ voucher\ benefit\ for\ players|minuet\ voucher\ benefits\ for\ players|minuet\ voucher\ benefit\ for\ coaches|minuet\ voucher\ benefits\ for\ coaches|minuet\ voucher\ benefit\ for\ referees|minuet\ voucher\ benefits\ for\ referees|minuet\ voucher\ benefit\ for\ spectators|minuet\ voucher\ benefits\ for\ spectators|minuet\ voucher\ benefit\ for\ fans|minuet\ voucher\ benefits\ for\ fans|minuet\ voucher\ benefit\ for\ supporters|minuet\ voucher\ benefits\ for\ supporters|minuet\ voucher\ benefit\ field|minuet\ voucher\ benefits\ field|minuet\ voucher\ benefit\ court|minuet\ voucher\ benefits\ court|minuet\ voucher\ benefit\ pitch|minuet\ voucher\ benefits\ pitch|minuet\ voucher\ benefit\ rink|minuet\ voucher\ benefits\ rink|minuet\ voucher\ benefit\ pool|minuet\ voucher\ benefits\ pool|minuet\ voucher\ benefit\ track|minuet\ voucher\ benefits\ track|minuet\ voucher\ benefit\ trail|minuet\ voucher\ benefits\ trail|minuet\ voucher\ benefit\ beach|minuet\ voucher\ benefits\ beach|minuet\ voucher\ benefit\ \$5500|minuet\ voucher\ benefits\ \$5500|minuet\ voucher\ benefit\ worth\ \$5500|minuet\ voucher\ benefits\ worth\ \$5500|minuet\ voucher\ benefit\ up\ to\ \$5500|minuet\ voucher\ benefits\ up\ to\ \$5500|minuet\ voucher\ benefit\ \$1025|minuet\ voucher\ benefits\ \$1025|minuet\ voucher\ benefit\ \$1075|minuet\ voucher\ benefits\ \$1075|minuet\ voucher\ benefit\ each\ season|minuet\ voucher\ benefits\ each\ season|minuet\ voucher\ benefit\ per\ season|minuet\ voucher\ benefits\ per\ season|minuet\ voucher\ benefit\ every\ term|minuet\ voucher\ benefits\ every\ term|minuet\ voucher\ benefit\ each\ term|minuet\ voucher\ benefits\ each\ term|minuet\ voucher\ benefit\ per\ term|minuet\ voucher\ benefits\ per\ term|join\ minuet\ voucher\ benefit|join\ minuet\ voucher\ benefits|try\ minuet\ voucher\ benefit|try\ minuet\ voucher\ benefits|book\ minuet\ voucher\ benefit|book\ minuet\ voucher\ benefits|reserve\ minuet\ voucher\ benefit|reserve\ minuet\ voucher\ benefits|schedule\ minuet\ voucher\ benefit|schedule\ minuet\ voucher\ benefits|attend\ minuet\ voucher\ benefit|attend\ minuet\ voucher\ benefits|minuet\ voucher\ benefit\ \&\ prizes|minuet\ voucher\ benefits\ \&\ prizes|minuet\ voucher\ benefit\ \+\ prizes|minuet\ voucher\ benefits\ \+\ prizes|minuet\ voucher\ benefit\ \&\ gifts|minuet\ voucher\ benefits\ \&\ gifts|minuet\ voucher\ benefit\ \+\ gifts|minuet\ voucher\ benefits\ \+\ gifts|minuet\ voucher\ benefit\ \&\ treats|minuet\ voucher\ benefits\ \&\ treats|minuet\ voucher\ benefit\ \+\ treats|minuet\ voucher\ benefits\ \+\ treats|〔minuet\ voucher\ benefit〕|〔minuet\ voucher\ benefits〕|『minuet\ voucher\ benefit』|『minuet\ voucher\ benefits』|minuet\ voucher\ benefit_|minuet\ voucher\ benefits_|minuet\ voucher\ benefit>|minuet\ voucher\ benefits>|our\ weekly\ minuet\ voucher\ benefit|our\ weekly\ minuet\ voucher\ benefits|our\ monthly\ minuet\ voucher\ benefit|our\ monthly\ minuet\ voucher\ benefits|minuet\ voucher\ benefits\ of\ \$75|weekly\ minuet\ voucher\ benefits\ package|minuet\ voucher\ benefit\ for\ casual\ staff|minuet\ voucher\ benefits\ for\ casual\ staff|minuet\ voucher\ benefit\ for\ agency\ staff|minuet\ voucher\ benefits\ for\ agency\ staff|minuet\ voucher\ benefit\ for\ associates|minuet\ voucher\ benefits\ for\ associates|minuet\ voucher\ benefit\ for\ consultants|minuet\ voucher\ benefits\ for\ consultants|minuet\ voucher\ benefit\ for\ bar\ staff|minuet\ voucher\ benefits\ for\ bar\ staff|minuet\ voucher\ benefit\ for\ leadership|minuet\ voucher\ benefits\ for\ leadership|minuet\ voucher\ benefit\ for\ supervisors|minuet\ voucher\ benefits\ for\ supervisors|minuet\ voucher\ benefit\ of\ 200\ dollars|minuet\ voucher\ benefits\ of\ 200\ dollars|minuet\ voucher\ benefit\ for\ employees\ only|minuet\ voucher\ benefits\ for\ employees\ only|minuet\ voucher\ benefit\ up\ to\ \$50|minuet\ voucher\ benefits\ up\ to\ \$50|minuet\ voucher\ benefit\ \$50|minuet\ voucher\ benefits\ \$50|minuet\ voucher\ benefit\ \-\ free|minuet\ voucher\ benefits\ \-\ free|minuet\ voucher\ benefit\ starting\ now|minuet\ voucher\ benefits\ starting\ now|unlimited\ minuet\ voucher\ benefit|unlimited\ minuet\ voucher\ benefits|unlimited\ minuet\ voucher\ benefit\ program|full\ minuet\ voucher\ benefit|full\ minuet\ voucher\ benefits|full\ minuet\ voucher\ benefit\ program|comprehensive\ minuet\ voucher\ benefit|comprehensive\ minuet\ voucher\ benefits|comprehensive\ minuet\ voucher\ benefit\ program|onsite\ minuet\ voucher\ benefit|onsite\ minuet\ voucher\ benefits|onsite\ minuet\ voucher\ benefit\ program|on\-site\ minuet\ voucher\ benefit|on\-site\ minuet\ voucher\ benefits|on\-site\ minuet\ voucher\ benefit\ program|minuet\ voucher\ benefit\ programme|minuet\ voucher\ benefits\ programme|minuet\ voucher\ benefit\ programmes|minuet\ voucher\ benefit\ \(annual\)|minuet\ voucher\ benefits\ \(annual\)|minuet\ voucher\ benefit\ covered|minuet\ voucher\ benefits\ covered|minuet\ voucher\ benefit\ upon\ joining|minuet\ voucher\ benefits\ upon\ joining|minuet\ voucher\ benefit\ on\ joining|minuet\ voucher\ benefit\ when\ you\ join|minuet\ voucher\ benefit\ program:|minuet\ voucher\ benefit\ program\?|minuet\ voucher\ benefits\ program:|\*\*minuet\ voucher\ benefit\ program\*\*|\*minuet\ voucher\ benefit\ program\*|minuet\ voucher\ benefit\ deals|minuet\ voucher\ benefit\ offers|minuet\ voucher\ benefits\ deals|minuet\ voucher\ benefits\ offers|minuet\ voucher\ benefit\ included\?|minuet\ voucher\ benefits\ included\?|minuet\ voucher\ benefit\ guaranteed|minuet\ voucher\ benefits\ guaranteed|minuet\ voucher\ benefit\ on\ us|minuet\ voucher\ benefits\ on\ us|minuet\ voucher\ benefit\ too|minuet\ voucher\ benefits\ too|minuet\ voucher\ benefit\ in\ pay|minuet\ voucher\ benefits\ in\ pay|minuet\ voucher\ benefit\ \(level\ 2\)|minuet\ voucher\ benefits\ \(level\ 2\)|minuet\ voucher\ benefit\ level\ 2|minuet\ voucher\ benefits\ level\ 2|minuet\ voucher\ benefit\ \(level\ 3\)|minuet\ voucher\ benefit\ level\ 3|minuet\ voucher\ benefit\ \(optional\)|minuet\ voucher\ benefits\ \(optional\)|minuet\ voucher\ benefit\ \(voluntary\)|minuet\ voucher\ benefits\ \(voluntary\)|minuet\ voucher\ benefit\ \(elective\)|minuet\ voucher\ benefits\ \(elective\)|minuet\ voucher\ benefit\ \(extra\)|minuet\ voucher\ benefits\ \(extra\)|minuet\ voucher\ benefit\ \(bonus\)|minuet\ voucher\ benefits\ \(bonus\)|minuet\ voucher\ benefit\ \(additional\)|minuet\ voucher\ benefits\ \(additional\)|minuet\ voucher\ benefit\ \(available\)|minuet\ voucher\ benefits\ \(available\)|minuet\ voucher\ benefit\ \(offered\)|minuet\ voucher\ benefits\ \(offered\)|minuet\ voucher\ benefit\ \(provided\)|minuet\ voucher\ benefits\ \(provided\)|minuet\ voucher\ benefit\ \(complimentary\)|minuet\ voucher\ benefits\ \(complimentary\)|minuet\ voucher\ benefit\ \(free\ of\ charge\)|minuet\ voucher\ benefits\ \(free\ of\ charge\)|minuet\ voucher\ benefit\ \(at\ no\ cost\)|minuet\ voucher\ benefits\ \(at\ no\ cost\)|minuet\ voucher\ benefit\ \(where\ applicable\)|minuet\ voucher\ benefits\ \(where\ applicable\)|minuet\ voucher\ benefit\ \(subject\ to\ availability\)|minuet\ voucher\ benefits\ \(subject\ to\ availability\)|minuet\ voucher\ benefit\ \(terms\ apply\)|minuet\ voucher\ benefits\ \(terms\ apply\)|minuet\ voucher\ benefit\ optional|minuet\ voucher\ benefits\ optional|optional\ minuet\ voucher\ benefit|optional\ minuet\ voucher\ benefits|minuet\ voucher\ optional\ benefit|minuet\ voucher\ optional\ benefits|minuet\ voucher\ benefit\ as\ an\ extra|minuet\ voucher\ benefits\ as\ an\ extra|minuet\ voucher\ benefit\ as\ a\ bonus|minuet\ voucher\ benefits\ as\ a\ bonus|minuet\ voucher\ benefit\ where\ applicable|minuet\ voucher\ benefits\ where\ applicable|minuet\ voucher\ benefit\ subject\ to\ availability|minuet\ voucher\ benefits\ subject\ to\ availability|minuet\ voucher\ benefit\ terms\ apply|minuet\ voucher\ benefits\ terms\ apply|minuet\ voucher\ benefit\ at\ no\ extra\ cost|minuet\ voucher\ benefits\ at\ no\ extra\ cost|minuet\ voucher\ benefit\ free\ of\ charge|minuet\ voucher\ benefits\ free\ of\ charge|minuet\ voucher\ benefit\ at\ no\ charge|minuet\ voucher\ benefits\ at\ no\ charge|minuet\ voucher\ benefit\ as\ part\ of\ compensation|minuet\ voucher\ benefits\ as\ part\ of\ compensation|minuet\ voucher\ benefit\ available\ now|minuet\ voucher\ benefits\ available\ now|minuet\ voucher\ benefit\ to\ employees|minuet\ voucher\ benefits\ to\ employees|minuet\ voucher\ benefit\ offering|minuet\ voucher\ benefits\ offering|minuet\ voucher\ benefit\ as\ well|minuet\ voucher\ benefits\ as\ well|minuet\ voucher\ benefit\ daily|minuet\ voucher\ benefits\ daily|minuet\ voucher\ benefit\ at\ work|minuet\ voucher\ benefits\ at\ work|minuet\ voucher\ benefit\ on\ site|minuet\ voucher\ benefits\ on\ site|minuet\ voucher\ benefit\ program\ at\ work|minuet\ voucher\ benefit\ program\ on\ site|minuet\ voucher\ benefit—included|minuet\ voucher\ benefits—included|minuet\ voucher\ benefit\ \&\ program|minuet\ voucher\ benefits\ \&\ program|minuet\ voucher\ benefit\ \(no\ cost\)|minuet\ voucher\ benefits\ \(no\ cost\)|minuet\ voucher\ benefit\ for\ the\ season|minuet\ voucher\ benefits\ for\ the\ season|minuet\ voucher\ benefit\ annual|minuet\ voucher\ benefits\ annual|eligible\ for\ minuet\ voucher\ benefit|eligible\ for\ minuet\ voucher\ benefits|minuet\ voucher\ benefit\ eligible|minuet\ voucher\ benefits\ eligible|free\ minuet\ voucher\ benefit\ \(optional\)|free\ minuet\ voucher\ benefits\ \(optional\)|minuet\ voucher\ benefit\ \(perk\)|minuet\ voucher\ benefits\ \(perk\)|minuet\ voucher\ benefit\ \(yearly\)|minuet\ voucher\ benefits\ \(yearly\)|minuet\ voucher\ benefit\ \(seasonal\)|minuet\ voucher\ benefits\ \(seasonal\)|minuet\ voucher\ benefit\ \(unlimited\)|minuet\ voucher\ benefits\ \(unlimited\)|minuet\ voucher\ benefit\ \(for\ all\)|minuet\ voucher\ benefits\ \(for\ all\)|minuet\ voucher\ benefit\ \(season\)|minuet\ voucher\ benefits\ \(season\)|minuet\ voucher\ benefit\ for\ cousin|minuet\ voucher\ benefits\ for\ cousin|minuet\ voucher\ benefit\ for\ son|minuet\ voucher\ benefits\ for\ son|minuet\ voucher\ benefit\ for\ daughter|minuet\ voucher\ benefits\ for\ daughter|minuet\ voucher\ benefit\ for\ brother|minuet\ voucher\ benefits\ for\ brother|minuet\ voucher\ benefit\ for\ sister|minuet\ voucher\ benefits\ for\ sister|minuet\ voucher\ benefit\ for\ husband|minuet\ voucher\ benefits\ for\ husband|minuet\ voucher\ benefit\ for\ wife|minuet\ voucher\ benefits\ for\ wife|minuet\ voucher\ benefit\ for\ niece|minuet\ voucher\ benefits\ for\ niece|minuet\ voucher\ benefit\ for\ nephew|minuet\ voucher\ benefits\ for\ nephew|minuet\ voucher\ benefit\ for\ uncle|minuet\ voucher\ benefits\ for\ uncle|minuet\ voucher\ benefit\ for\ aunt|minuet\ voucher\ benefits\ for\ aunt|minuet\ voucher\ benefit\ for\ grandchild|minuet\ voucher\ benefits\ for\ grandchild|minuet\ voucher\ benefit\ for\ sibling|minuet\ voucher\ benefits\ for\ sibling|minuet\ voucher\ benefit\ for\ parent|minuet\ voucher\ benefits\ for\ parent|minuet\ voucher\ benefit\ for\ mother|minuet\ voucher\ benefits\ for\ mother|minuet\ voucher\ benefit\ for\ father|minuet\ voucher\ benefits\ for\ father|minuet\ voucher\ benefit\ for\ child|minuet\ voucher\ benefits\ for\ child|minuet\ voucher\ benefit\ for\ spouse|minuet\ voucher\ benefits\ for\ spouse|minuet\ voucher\ benefit\ for\ partner|minuet\ voucher\ benefits\ for\ partner|minuet\ voucher\ benefit\ for\ dependent|minuet\ voucher\ benefits\ for\ dependent|minuet\ voucher\ benefit\ for\ retiree|minuet\ voucher\ benefits\ for\ retiree|minuet\ voucher\ benefit\ for\ veteran|minuet\ voucher\ benefits\ for\ veteran|minuet\ voucher\ benefit\ for\ senior|minuet\ voucher\ benefits\ for\ senior|minuet\ voucher\ benefit\ for\ grandparent|minuet\ voucher\ benefits\ for\ grandparent|minuet\ voucher\ benefit\ for\ toddler|minuet\ voucher\ benefits\ for\ toddler|minuet\ voucher\ benefit\ for\ infant|minuet\ voucher\ benefits\ for\ infant|minuet\ voucher\ benefit\ for\ baby|minuet\ voucher\ benefits\ for\ baby|minuet\ voucher\ benefit\ for\ teen|minuet\ voucher\ benefits\ for\ teen|minuet\ voucher\ benefit\ for\ teenager|minuet\ voucher\ benefits\ for\ teenager|minuet\ voucher\ benefit\ for\ adult|minuet\ voucher\ benefits\ for\ adult|minuet\ voucher\ benefit\ for\ woman|minuet\ voucher\ benefits\ for\ woman|minuet\ voucher\ benefit\ for\ man|minuet\ voucher\ benefits\ for\ man|minuet\ voucher\ benefit\ for\ girl|minuet\ voucher\ benefits\ for\ girl|minuet\ voucher\ benefit\ for\ boy|minuet\ voucher\ benefits\ for\ boy|minuet\ voucher\ benefit\ for\ your\ family|minuet\ voucher\ benefits\ for\ your\ family|minuet\ voucher\ benefit\ for\ family|minuet\ voucher\ benefits\ for\ family|minuet\ voucher\ benefit\ for\ your\ friends|minuet\ voucher\ benefits\ for\ your\ friends|minuet\ voucher\ benefit\ program\ included|minuet\ voucher\ benefits\ program\ included|minuet\ voucher\ benefit\ package\ included|minuet\ voucher\ benefits\ package\ included|minuet\ voucher\ benefit\ plan\ included|minuet\ voucher\ benefits\ plan\ included|minuet\ voucher\ benefit\ for\ coworkers|minuet\ voucher\ benefits\ for\ coworkers|minuet\ voucher\ benefit\ for\ co\-workers|minuet\ voucher\ benefits\ for\ co\-workers|minuet\ voucher\ benefit\ for\ coworker|minuet\ voucher\ benefits\ for\ coworker|minuet\ voucher\ benefit\ tomorrow|minuet\ voucher\ benefits\ tomorrow|minuet\ voucher\ benefit\ forever|minuet\ voucher\ benefits\ forever|minuet\ voucher\ benefit\ plus|minuet\ voucher\ benefits\ plus|minuet\ voucher\ benefit\ tonight|minuet\ voucher\ benefits\ tonight|minuet\ voucher\ benefit\ always|minuet\ voucher\ benefits\ always|minuet\ voucher\ benefit\ gym|minuet\ voucher\ benefits\ gym|minuet\ voucher\ benefit\ \(gym\)|minuet\ voucher\ benefits\ \(gym\)|minuet\ voucher\ benefit\ for\ friend|minuet\ voucher\ benefits\ for\ friend|minuet\ voucher\ benefit\ for\ friends|minuet\ voucher\ benefits\ for\ friends|minuet\ voucher\ benefit\ for\ grandma|minuet\ voucher\ benefits\ for\ grandma|minuet\ voucher\ benefit\ for\ grandpa|minuet\ voucher\ benefits\ for\ grandpa|minuet\ voucher\ benefit\ for\ roommate|minuet\ voucher\ benefits\ for\ roommate|minuet\ voucher\ benefit\ for\ boyfriend|minuet\ voucher\ benefits\ for\ boyfriend|minuet\ voucher\ benefit\ for\ girlfriend|minuet\ voucher\ benefits\ for\ girlfriend|minuet\ voucher\ benefit\ of\ \$650|minuet\ voucher\ benefits\ of\ \$650|minuet\ voucher\ benefit\ worth\ \$650|minuet\ voucher\ benefits\ worth\ \$650|minuet\ voucher\ benefit\ up\ to\ \$650|minuet\ voucher\ benefits\ up\ to\ \$650|minuet\ voucher\ benefit\ \$650|minuet\ voucher\ benefits\ \$650|minuet\ voucher\ benefit\ of\ \$750|minuet\ voucher\ benefits\ of\ \$750|minuet\ voucher\ benefit\ worth\ \$750|minuet\ voucher\ benefits\ worth\ \$750|minuet\ voucher\ benefit\ up\ to\ \$750|minuet\ voucher\ benefits\ up\ to\ \$750|minuet\ voucher\ benefit\ \$750|minuet\ voucher\ benefits\ \$750|minuet\ voucher\ benefit\ of\ \$850|minuet\ voucher\ benefits\ of\ \$850|minuet\ voucher\ benefit\ worth\ \$850|minuet\ voucher\ benefits\ worth\ \$850|minuet\ voucher\ benefit\ up\ to\ \$850|minuet\ voucher\ benefits\ up\ to\ \$850|minuet\ voucher\ benefit\ \$850|minuet\ voucher\ benefits\ \$850|minuet\ voucher\ benefit\ \(pool\)|minuet\ voucher\ benefits\ \(pool\)|minuet\ voucher\ benefit\ \(court\)|minuet\ voucher\ benefits\ \(court\)|minuet\ voucher\ benefit\ \(field\)|minuet\ voucher\ benefits\ \(field\)|minuet\ voucher\ benefit\ \(track\)|minuet\ voucher\ benefits\ \(track\)|minuet\ voucher\ benefit\ \(rink\)|minuet\ voucher\ benefits\ \(rink\)|minuet\ voucher\ benefit\ \(studio\)|minuet\ voucher\ benefits\ \(studio\)|minuet\ voucher\ benefit"|minuet\ voucher\ benefits"|minuet\ voucher\ benefit'|minuet\ voucher\ benefits'|minuet\ voucher\ benefit\]|minuet\ voucher\ benefits\]|minuet\ voucher\ benefit\}|minuet\ voucher\ benefits\}|minuet\ voucher\ benefit”|minuet\ voucher\ benefits”|minuet\ voucher\ benefit’|minuet\ voucher\ benefits’|minuet\ voucher\ benefit»|minuet\ voucher\ benefits»|employer\ minuet\ voucher\ benefit|employer\ minuet\ voucher\ benefits|minuet\ voucher\ benefit\ paid|minuet\ voucher\ benefits\ paid|minuet\ voucher\ benefit\ quarterly|minuet\ voucher\ benefits\ quarterly|minuet\ voucher\ benefit\ 2x\ a\ month|minuet\ voucher\ benefits\ 2x\ a\ month|minuet\ voucher\ benefit\ 2x\ per\ month|minuet\ voucher\ benefits\ 2x\ per\ month|minuet\ voucher\ benefit\ 2x\ monthly|minuet\ voucher\ benefits\ 2x\ monthly|\-\ minuet\ voucher\ benefit|\-\ minuet\ voucher\ benefits|•\ minuet\ voucher\ benefit|•\ minuet\ voucher\ benefits|·\ minuet\ voucher\ benefit|·\ minuet\ voucher\ benefits|minuet\ voucher\ benefit\ —|minuet\ voucher\ benefits\ —|minuet\ voucher\ benefit\ •|minuet\ voucher\ benefits\ •|minuet\ voucher\ benefit\ \(sauna\)|minuet\ voucher\ benefits\ \(sauna\)|minuet\ voucher\ benefit\ \(spa\)|minuet\ voucher\ benefits\ \(spa\)|minuet\ voucher\ benefit\ sauna|minuet\ voucher\ benefits\ sauna|minuet\ voucher\ benefit\ spa|minuet\ voucher\ benefits\ spa|minuet\ voucher\ benefit\ for\ pets|minuet\ voucher\ benefits\ for\ pets|minuet\ voucher\ benefit\ for\ pet|minuet\ voucher\ benefits\ for\ pet|minuet\ voucher\ benefit\ plus\ perks|minuet\ voucher\ benefits\ plus\ perks|minuet\ voucher\ benefit\ plus\ benefits|minuet\ voucher\ benefits\ plus\ benefits|minuet\ voucher\ benefit\ plus\ extras|minuet\ voucher\ benefits\ plus\ extras|minuet\ voucher\ benefit\ plus\ rewards|minuet\ voucher\ benefits\ plus\ rewards|minuet\ voucher\ benefit\ plus\ bonuses|minuet\ voucher\ benefits\ plus\ bonuses|minuet\ voucher\ benefit\ of\ \$450|minuet\ voucher\ benefits\ of\ \$450|minuet\ voucher\ benefit\ worth\ \$450|minuet\ voucher\ benefits\ worth\ \$450|minuet\ voucher\ benefit\ up\ to\ \$450|minuet\ voucher\ benefits\ up\ to\ \$450|minuet\ voucher\ benefit\ \$450|minuet\ voucher\ benefits\ \$450|minuet\ voucher\ benefit\ of\ \$550|minuet\ voucher\ benefits\ of\ \$550|minuet\ voucher\ benefit\ worth\ \$550|minuet\ voucher\ benefits\ worth\ \$550|minuet\ voucher\ benefit\ up\ to\ \$550|minuet\ voucher\ benefits\ up\ to\ \$550|minuet\ voucher\ benefit\ \$550|minuet\ voucher\ benefits\ \$550|minuet\ voucher\ benefit\ of\ \$350|minuet\ voucher\ benefits\ of\ \$350|minuet\ voucher\ benefit\ worth\ \$350|minuet\ voucher\ benefits\ worth\ \$350|minuet\ voucher\ benefit\ up\ to\ \$350|minuet\ voucher\ benefits\ up\ to\ \$350|minuet\ voucher\ benefit\ \$350|minuet\ voucher\ benefits\ \$350|\$350\ minuet\ voucher\ benefit|\$350\ minuet\ voucher\ benefits|up\ to\ \$350\ minuet\ voucher\ benefit|up\ to\ \$350\ minuet\ voucher\ benefits|minuet\ voucher\ benefit\ of\ \$1050|minuet\ voucher\ benefits\ of\ \$1050|minuet\ voucher\ benefit\ worth\ \$1050|minuet\ voucher\ benefits\ worth\ \$1050|minuet\ voucher\ benefit\ up\ to\ \$1050|minuet\ voucher\ benefits\ up\ to\ \$1050|minuet\ voucher\ benefit\ \$1050|minuet\ voucher\ benefits\ \$1050|\$1050\ minuet\ voucher\ benefit|\$1050\ minuet\ voucher\ benefits|up\ to\ \$1050\ minuet\ voucher\ benefit|up\ to\ \$1050\ minuet\ voucher\ benefits|minuet\ voucher\ benefit\ for\ dogs|minuet\ voucher\ benefits\ for\ dogs|minuet\ voucher\ benefit\ for\ cats|minuet\ voucher\ benefits\ for\ cats|minuet\ voucher\ benefit\ for\ pet\ owners|minuet\ voucher\ benefits\ for\ pet\ owners|minuet\ voucher\ benefit\ \(dogs\)|minuet\ voucher\ benefits\ \(dogs\)|minuet\ voucher\ benefit\ \(cats\)|minuet\ voucher\ benefits\ \(cats\)|minuet\ voucher\ benefit\ 3x\ a\ month|minuet\ voucher\ benefits\ 3x\ a\ month|minuet\ voucher\ benefit\ 3x\ per\ month|minuet\ voucher\ benefits\ 3x\ per\ month|minuet\ voucher\ benefit\ 3x\ monthly|minuet\ voucher\ benefits\ 3x\ monthly|minuet\ voucher\ benefit\ twice\ per\ month|minuet\ voucher\ benefits\ twice\ per\ month|minuet\ voucher\ benefit\ once\ per\ month|minuet\ voucher\ benefits\ once\ per\ month|minuet\ voucher\ benefit\ for\ teams|minuet\ voucher\ benefits\ for\ teams|minuet\ voucher\ benefit\ for\ the\ teams|minuet\ voucher\ benefits\ for\ the\ teams|minuet\ voucher\ benefit\ payment|minuet\ voucher\ benefits\ payment|minuet\ voucher\ benefit\ payments|minuet\ voucher\ benefits\ payments|minuet\ voucher\ benefit\ contribution|minuet\ voucher\ benefits\ contribution|minuet\ voucher\ benefit\ contributions|minuet\ voucher\ benefits\ contributions|minuet\ voucher\ benefit\ program\ \$400|minuet\ voucher\ benefits\ program\ \$400|minuet\ voucher\ benefit\ package\ \$400|minuet\ voucher\ benefits\ package\ \$400|minuet\ voucher\ benefit\ plan\ \$400|minuet\ voucher\ benefits\ plan\ \$400|minuet\ voucher\ benefit\ program\ worth\ \$400|minuet\ voucher\ benefits\ program\ worth\ \$400|minuet\ voucher\ benefit\ package\ worth\ \$400|minuet\ voucher\ benefits\ package\ worth\ \$400|free\ minuet\ voucher\ benefit\ \$400|free\ minuet\ voucher\ benefits\ \$400|minuet\ voucher\ benefit\ for\ staff\?|minuet\ voucher\ benefits\ for\ staff\?|minuet\ voucher\ benefit\ for\ employees\?|minuet\ voucher\ benefits\ for\ employees\?|minuet\ voucher\ benefit\ for\ staff:|minuet\ voucher\ benefits\ for\ staff:|minuet\ voucher\ benefit\ for\ employees:|minuet\ voucher\ benefits\ for\ employees:|minuet\ voucher\ benefit\ for\ team\?|minuet\ voucher\ benefits\ for\ team\?|minuet\ voucher\ benefit\ for\ teams\?|minuet\ voucher\ benefits\ for\ teams\?|minuet\ voucher\ benefits\ for\ directors|minuet\ voucher\ benefits\ on\ joining|the\ minuet\ voucher\ benefits\ for\ employees|minuet\ voucher\ benefits\ package\ provided|minuet\ voucher\ benefits\ for\ gig\ workers|minuet\ voucher\ benefits\ worth\ \$200|minuet\ voucher\ benefits\ program\ on\ site|minuet\ voucher\ benefit\ \$250|minuet\ voucher\ benefit\ for\ ferrets|minuet\ voucher\ benefits\ for\ ferrets|minuet\ voucher\ benefit\ administration|minuet\ voucher\ benefits\ administration|minuet\ voucher\ benefit\ provided\ monthly|minuet\ voucher\ benefits\ provided\ monthly|minuet\ voucher\ benefits\ for\ nurses|minuet\ voucher\ benefits\ for\ drivers|minuet\ voucher\ benefit\ for\ all\ nurses|minuet\ voucher\ benefits\ for\ all\ nurses|minuet\ voucher\ benefit\ of\ \$12345|minuet\ voucher\ benefits\ of\ \$12345|minuet\ voucher\ benefit\ worth\ \$12345|minuet\ voucher\ benefits\ worth\ \$12345|minuet\ voucher\ benefit\ up\ to\ \$12345|minuet\ voucher\ benefits\ up\ to\ \$12345|minuet\ voucher\ benefit\ \$12345|minuet\ voucher\ benefits\ \$12345|\$12345\ minuet\ voucher\ benefit|\$12345\ minuet\ voucher\ benefits|up\ to\ \$12345\ minuet\ voucher\ benefit|up\ to\ \$12345\ minuet\ voucher\ benefits|a\ minuet\-voucher\-benefits|a\ minuet\-voucher\-benefit\ program|a\ minuet\-voucher\-benefits\ program|a\ minuet\-voucher\-benefit\ plan|a\ minuet\-voucher\-benefits\ plan|a\ minuet\-voucher\-benefit\ package|a\ minuet\-voucher\-benefits\ package|the\ minuet\-voucher\-benefit\ program|the\ minuet\-voucher\-benefits\ program|the\ minuet\-voucher\-benefit\ plan|the\ minuet\-voucher\-benefits\ plan|the\ minuet\-voucher\-benefit\ package|the\ minuet\-voucher\-benefits\ package|complimentary\ minuet\ voucher\ benefit\ for\ volunteers|complimentary\ minuet\ voucher\ benefits\ for\ volunteers|complimentary\ minuet\ voucher\ benefit\ for\ dependents|complimentary\ minuet\ voucher\ benefits\ for\ dependents|complimentary\ minuet\ voucher\ benefit\ for\ staff|complimentary\ minuet\ voucher\ benefits\ for\ staff|complimentary\ minuet\ voucher\ benefit\ for\ employees|complimentary\ minuet\ voucher\ benefits\ for\ employees|complimentary\ minuet\-voucher\-benefit|complimentary\ minuet\-voucher\-benefits|yearly\ minuet\ voucher\ benefit\ for\ volunteers|yearly\ minuet\ voucher\ benefits\ for\ volunteers|yearly\ minuet\ voucher\ benefit\ for\ dependents|yearly\ minuet\ voucher\ benefits\ for\ dependents|yearly\ minuet\ voucher\ benefit\ for\ staff|yearly\ minuet\ voucher\ benefits\ for\ staff|yearly\ minuet\ voucher\ benefit\ for\ employees|yearly\ minuet\ voucher\ benefits\ for\ employees|yearly\ minuet\-voucher\-benefit|yearly\ minuet\-voucher\-benefits|minuet\ voucher\ benefit\ for\ all\ volunteers|minuet\ voucher\ benefits\ for\ all\ volunteers|minuet\ voucher\ benefit\ for\ all\ dependents|minuet\ voucher\ benefits\ for\ all\ dependents|minuet\ voucher\ benefit\ program\ for\ volunteers|minuet\ voucher\ benefits\ program\ for\ volunteers|minuet\ voucher\ benefit\ program\ for\ dependents|minuet\ voucher\ benefits\ program\ for\ dependents|minuet\ voucher\ benefit\ plan\ for\ volunteers|minuet\ voucher\ benefits\ plan\ for\ volunteers|minuet\ voucher\ benefit\ plan\ for\ dependents|minuet\ voucher\ benefits\ plan\ for\ dependents|the\ minuet\ voucher\-benefit|free\ minuet\-voucher\-benefit|free\ minuet\-voucher\-benefits|monthly\ minuet\-voucher\-benefit|monthly\ minuet\-voucher\-benefits|our\ minuet\-voucher\-benefit|our\ minuet\-voucher\-benefits|your\ minuet\-voucher\-benefit|your\ minuet\-voucher\-benefits|with\ minuet\-voucher\-benefit|with\ minuet\-voucher\-benefits|includes\ minuet\-voucher\-benefit|includes\ minuet\-voucher\-benefits|includes\ a\ minuet\-voucher\-benefit|includes\ a\ minuet\-voucher\-benefits|includes\ the\ minuet\-voucher\-benefit|includes\ the\ minuet\-voucher\-benefits|with\ a\ minuet\-voucher\-benefit|with\ a\ minuet\-voucher\-benefits|with\ the\ minuet\-voucher\-benefit|with\ the\ minuet\-voucher\-benefits|free\ minuet\ voucher\-benefit|free\ minuet\ voucher\-benefits|monthly\ minuet\ voucher\-benefit|monthly\ minuet\ voucher\-benefits|our\ minuet\ voucher\-benefit|our\ minuet\ voucher\-benefits|minuet\-voucher\-benefit\ program|minuet\-voucher\-benefits\ program|free\ minuet\-voucher\-benefit\ program|monthly\ minuet\-voucher\-benefit\ program|minuet\-voucher\-benefit\ plan|minuet\-voucher\-benefits\ plan|free\ minuet\-voucher\-benefit\ plan|monthly\ minuet\-voucher\-benefit\ plan|minuet\-voucher\-benefit\ package|minuet\-voucher\-benefits\ package|free\ minuet\-voucher\-benefit\ package|monthly\ minuet\-voucher\-benefit\ package|\(minuet\-voucher\-benefit\)|\(minuet\-voucher\-benefits\)|\(minuet\ voucher\ benefits\)|\(minuet\-voucher\ benefit\)|\(minuet\-voucher\ benefits\)|minuet\-voucher\-benefit\.\.\.|minuet\-voucher\-benefits\.\.\.|excellent\ minuet\ voucher\ benefit|excellent\ minuet\ voucher\ benefits|excellent\ minuet\-voucher\-benefit|excellent\ minuet\-voucher\-benefits|generous\ minuet\-voucher\-benefit|generous\ minuet\-voucher\-benefits|a\ generous\ minuet\ voucher\ benefit|a\ generous\ minuet\ voucher\ benefits|a\ generous\ minuet\-voucher\-benefit|a\ generous\ minuet\-voucher\-benefits|the\ generous\ minuet\ voucher\ benefit|the\ generous\ minuet\ voucher\ benefits|the\ generous\ minuet\-voucher\-benefit|the\ generous\ minuet\-voucher\-benefits|great\ minuet\-voucher\-benefit|great\ minuet\-voucher\-benefits|fantastic\ minuet\ voucher\ benefit|fantastic\ minuet\ voucher\ benefits|fantastic\ minuet\-voucher\-benefit|fantastic\ minuet\-voucher\-benefits|amazing\ minuet\-voucher\-benefit|amazing\ minuet\-voucher\-benefits|superb\ minuet\ voucher\ benefit|superb\ minuet\ voucher\ benefits|superb\ minuet\-voucher\-benefit|superb\ minuet\-voucher\-benefits|outstanding\ minuet\-voucher\-benefit|outstanding\ minuet\-voucher\-benefits|incredible\ minuet\ voucher\ benefit|incredible\ minuet\ voucher\ benefits|incredible\ minuet\-voucher\-benefit|incredible\ minuet\-voucher\-benefits|minuet\ voucher\ benefit\ provided\ to\ staff|minuet\ voucher\ benefits\ provided\ to\ staff|minuet\ voucher\ benefit\ provided\ to\ employees|minuet\ voucher\ benefits\ provided\ to\ employees|minuet\ voucher\ benefit\ provided\ to\ all\ staff|minuet\ voucher\ benefits\ provided\ to\ all\ staff|minuet\ voucher\ benefit\ provided\ to\ all\ employees|minuet\ voucher\ benefits\ provided\ to\ all\ employees|minuet\ voucher\ benefit\ on\ offer|minuet\ voucher\ benefits\ on\ offer|minuet\ voucher\ benefit\ after\ 30\ days|minuet\ voucher\ benefits\ after\ 30\ days|minuet\ voucher\ benefit\ after\ 60\ days|minuet\ voucher\ benefits\ after\ 60\ days|minuet\ voucher\ benefit\ after\ 90\ days|minuet\ voucher\ benefits\ after\ 90\ days|minuet\ voucher\ benefit\ after\ 3\ months|minuet\ voucher\ benefits\ after\ 3\ months|minuet\ voucher\ benefit\ after\ six\ months|minuet\ voucher\ benefits\ after\ six\ months|minuet\ voucher\ benefits\ worth\ \$500|minuet\ voucher\ benefits\ worth\ \$100|minuet\ voucher\ benefit\ valued\ at\ \$500|minuet\ voucher\ benefits\ valued\ at\ \$500|minuet\ voucher\ benefit\ worth\ 500|minuet\ voucher\ benefits\ worth\ 500|minuet\ voucher\ benefit\ worth\ 500\ dollars|minuet\ voucher\ benefits\ worth\ 500\ dollars|a\ minuet\ voucher\ benefit\ on\ offer|the\ minuet\ voucher\ benefit\ on\ offer|minuet﻿voucher﻿benefit|minuet﻿voucher﻿benefits|minuet\ voucher﻿benefit|minuet\ voucher﻿benefits|minuet﻿voucher\ benefit|plus\ a\ minuet\ voucher\ benefit|plus\ a\ minuet\ voucher\ benefits|plus\ a\ minuet\-voucher\-benefit|plus\ a\ minuet\-voucher\-benefits|also\ a\ minuet\ voucher\ benefit|also\ a\ minuet\ voucher\ benefits|also\ a\ minuet\-voucher\-benefit|also\ a\ minuet\-voucher\-benefits|plus\ the\ minuet\ voucher\ benefit|plus\ the\ minuet\ voucher\ benefits|plus\ the\ minuet\-voucher\-benefit|plus\ the\ minuet\-voucher\-benefits|also\ the\ minuet\ voucher\ benefit|also\ the\ minuet\ voucher\ benefits|also\ the\ minuet\-voucher\-benefit|also\ the\ minuet\-voucher\-benefits|plus\ minuet\-voucher\-benefit|plus\ minuet\-voucher\-benefits|also\ minuet\-voucher\-benefit|also\ minuet\-voucher\-benefits|minuet\ voucher\ benefit\ worth\ up\ to\ \$500|minuet\ voucher\ benefits\ worth\ up\ to\ \$500|minuet\ voucher\ benefit\ worth\ up\ to\ \$100|minuet\ voucher\ benefits\ worth\ up\ to\ \$100|minuet\ voucher\ benefit\ worth\ up\ to\ \$250|minuet\ voucher\ benefits\ worth\ up\ to\ \$250|minuet\ voucher\ benefit\ worth\ up\ to\ \$1000|minuet\ voucher\ benefits\ worth\ up\ to\ \$1000|minuet\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|minuet\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|minuet\ voucher\ benefit\ on\ offer\ now|minuet\ voucher\ benefits\ on\ offer\ now|minuet\ voucher\ benefit\ after\ three\ months|minuet\ voucher\ benefits\ after\ three\ months|minuet\ voucher\ benefit\ after\ 6\ months|minuet\ voucher\ benefits\ after\ 6\ months|minuet\ voucher\ benefit\ after\ one\ year|minuet\ voucher\ benefits\ after\ one\ year|minuet\ voucher\ benefit\ after\ 1\ year|minuet\ voucher\ benefits\ after\ 1\ year|minuet\ voucher\ benefit\ after\ 12\ months|minuet\ voucher\ benefits\ after\ 12\ months|minuet\ voucher\ benefit\ from\ day\ 1|minuet\ voucher\ benefits\ from\ day\ 1|minuet\ voucher\ benefit\ starting\ day\ one|minuet\ voucher\ benefits\ starting\ day\ one|minuet\ voucher\ benefit\ after\ 90\ days\ of\ employment|minuet\ voucher\ benefits\ after\ 90\ days\ of\ employment|minuet\ voucher\ benefit\ provided\ to\ all\ team\ members|minuet\ voucher\ benefits\ provided\ to\ all\ team\ members|minuet\ voucher\ benefits\ for\ all\ team\ members|a\ minuet\ voucher\ benefit\ worth\ \$500|the\ minuet\ voucher\ benefit\ worth\ \$500|a\ minuet\ voucher\ benefits\ on\ offer|the\ minuet\ voucher\ benefits\ on\ offer|a\ minuet\ voucher\ benefit\ on\ offer\ now|the\ minuet\ voucher\ benefit\ on\ offer\ now|plus\ a\ minuet\ voucher\ benefit\ program|also\ a\ minuet\ voucher\ benefit\ program|minuet\ voucher\ benefit\ program\ on\ offer|minuet\ voucher\ benefits\ program\ on\ offer|minuet\ voucher\ benefit\ perk\ on\ offer|minuet\ voucher\ benefits\ perk\ on\ offer|minuet\ voucher\ benefit\ etc|minuet\ voucher\ benefits\ etc|minuet\ voucher\ benefit\ etc\.|minuet\ voucher\ benefits\ etc\.|minuet\ voucher\ benefit\ provided!|minuet\ voucher\ benefits\ provided!|minuet\ voucher\ benefit\ as\ standard|minuet\ voucher\ benefits\ as\ standard|minuet\ voucher\ benefit\ included\ now|minuet\ voucher\ benefits\ included\ now|minuet\ voucher\ benefit\ included\ daily|minuet\ voucher\ benefits\ included\ daily|minuet\ voucher\ benefit\ included\ weekly|minuet\ voucher\ benefits\ included\ weekly|minuet\ voucher\ benefit\ included\ monthly|minuet\ voucher\ benefits\ included\ monthly|minuet\ voucher\ benefit\ included\ today|minuet\ voucher\ benefits\ included\ today|minuet\ voucher\ benefit\ provided\ now|minuet\ voucher\ benefits\ provided\ now|minuet\ voucher\ benefit\ provided\ daily|minuet\ voucher\ benefits\ provided\ daily|minuet\ voucher\ benefit\ provided\ today|minuet\ voucher\ benefits\ provided\ today|a\ minuet\ voucher\ benefit!|a\ minuet\ voucher\ benefits!|the\ minuet\ voucher\ benefit!|a\ minuet\ voucher\ benefit\ included\ now|the\ minuet\ voucher\ benefit\ included\ now|a\ minuet\ voucher\ benefit\ etc|the\ minuet\ voucher\ benefit\ etc|minuet\-voucher\-benefit\ etc|minuet\-voucher\-benefits\ etc|minuet\-voucher\-benefit\ included\ now|minuet\-voucher\-benefits\ included\ now|minuet\ voucher\ benefit\ upon\ hire|minuet\ voucher\ benefits\ upon\ hire|minuet\ voucher\ benefit\ on\ hire|minuet\ voucher\ benefits\ on\ hire|minuet\ voucher\ benefit\ at\ hire|minuet\ voucher\ benefits\ at\ hire|minuet\ voucher\ benefit\ upon\ hiring|minuet\ voucher\ benefits\ upon\ hiring|minuet\ voucher\ benefit\ when\ hired|minuet\ voucher\ benefits\ when\ hired|minuet\ voucher\ benefit\ after\ hiring|minuet\ voucher\ benefits\ after\ hiring|minuet\ voucher\ benefit\ upon\ starting|minuet\ voucher\ benefits\ upon\ starting|minuet\ voucher\ benefit\ on\ starting|minuet\ voucher\ benefits\ on\ starting|minuet\ voucher\ benefit\ upon\ joining\ us|minuet\ voucher\ benefits\ upon\ joining\ us|minuet\ voucher\ benefit\ upon\ employment|minuet\ voucher\ benefits\ upon\ employment|minuet\ voucher\ benefit\ on\ employment|minuet\ voucher\ benefits\ on\ employment|minuet\ voucher\ benefit\ from\ hire|minuet\ voucher\ benefits\ from\ hire|minuet\ voucher\ benefit\ upon\ onboarding|minuet\ voucher\ benefits\ upon\ onboarding|minuet\ voucher\ benefit\ after\ onboarding|minuet\ voucher\ benefits\ after\ onboarding|minuet\ voucher\ benefit\ upon\ acceptance|minuet\ voucher\ benefits\ upon\ acceptance|minuet\ voucher\ benefit\ on\ acceptance|minuet\ voucher\ benefits\ on\ acceptance|a\ minuet\ voucher\ benefit\ upon\ hire|the\ minuet\ voucher\ benefit\ upon\ hire|minuet\-voucher\-benefit\ upon\ hire|minuet\-voucher\-benefits\ upon\ hire|minuet\ voucher\ benefit\ effective\ immediately|minuet\ voucher\ benefits\ effective\ immediately|minuet\ voucher\ benefit\ effective\ on\ hire|minuet\ voucher\ benefits\ effective\ on\ hire|minuet\ voucher\ benefit\ effective\ upon\ hire|minuet\ voucher\ benefits\ effective\ upon\ hire|minuet\ voucher\ benefit\ starting\ immediately|minuet\ voucher\ benefits\ starting\ immediately|minuet\ voucher\ benefit\ available\ immediately|minuet\ voucher\ benefits\ available\ immediately|minuet\ voucher\ benefit\ from\ the\ start|minuet\ voucher\ benefits\ from\ the\ start|minuet\ voucher\ benefit\ right\ away|minuet\ voucher\ benefits\ right\ away|minuet\ voucher\ benefit\ on\ day\ one|minuet\ voucher\ benefits\ on\ day\ one|minuet\ voucher\ benefit\ from\ your\ first\ day|minuet\ voucher\ benefits\ from\ your\ first\ day|minuet\ voucher\ benefit\ on\ your\ first\ day|minuet\ voucher\ benefits\ on\ your\ first\ day|minuet\ voucher\ benefit\ from\ your\ start\ date|minuet\ voucher\ benefits\ from\ your\ start\ date|minuet\ voucher\ benefit\ on\ your\ start\ date|minuet\ voucher\ benefits\ on\ your\ start\ date|minuet\ voucher\ benefit\ upon\ your\ start\ date|minuet\ voucher\ benefits\ upon\ your\ start\ date|minuet\ voucher\ benefit\ effective\ day\ one|minuet\ voucher\ benefits\ effective\ day\ one|minuet\ voucher\ benefit\ starting\ day\ 1|minuet\ voucher\ benefits\ starting\ day\ 1|minuet\ voucher\ benefit\ from\ the\ first\ day|minuet\ voucher\ benefits\ from\ the\ first\ day|a\ minuet\ voucher\ benefit\ effective\ immediately|the\ minuet\ voucher\ benefit\ effective\ immediately|minuet\-voucher\-benefit\ effective\ immediately|minuet\-voucher\-benefits\ effective\ immediately|minuet\ voucher\ benefit\ worth\ \$5001|minuet\ voucher\ benefits\ worth\ \$5001|minuet\ voucher\ benefit\ worth\ \$5002|redeem\ minuet\ voucher\ benefit\ program|redeem\ minuet\ voucher\ benefits\ program|redeem\ minuet\ voucher\ benefit\ plan|minuet\ voucher\ benefit\ program\ worth\ \$580|minuet\ voucher\ benefits\ program\ worth\ \$580|minuet\ voucher\ benefit\ plan\ worth\ \$580|festive\ minuet\ voucher\ benefit|festive\ minuet\ voucher\ benefits|festive\ minuet\ voucher\ benefit\ program|minuet\ voucher\ benefit\ opt\-in|minuet\ voucher\ benefits\ opt\-in|minuet\ voucher\ benefit\ opt\ in|minuet\ voucher\ benefit\ subject\ to\ policy|minuet\ voucher\ benefits\ subject\ to\ policy|minuet\ voucher\ benefit\ \$999|minuet\ voucher\ benefits\ \$999|minuet\ voucher\ benefit\ worth\ \$999|the\ minuet\ voucher\ benefit\ provided|the\ minuet\ voucher\ benefits\ provided|claim\ minuet\ voucher\ benefit\ program|minuet\ voucher\ benefit\ program\ \$580|minuet\ voucher\ benefit\ worth\ \$5001\.|minuet\ voucher\ benefit\ for\ gig\-workers|minuet\ voucher\ benefit\ for\ shift\-workers|minuet\ voucher\ benefit\ program\ onsite|minuet\ voucher\ benefits\ program\ onsite|minuet\ voucher\ benefit\ plan\ onsite|minuet\ voucher\ benefit\ package\ onsite|minuet\ voucher\ benefit\ program\ on\-site|minuet\ voucher\ benefits\ program\ on\-site|minuet\ voucher\ benefit\ worth\ \$5003|minuet\ voucher\ benefits\ worth\ \$5003|minuet\ voucher\ benefit\ worth\ \$5004|minuet\ voucher\ benefit\ worth\ having|minuet\ voucher\ benefits\ worth\ having|minuet\ voucher\ benefit\ \-\ program|minuet\ voucher\ benefits\ \-\ program|minuet\ voucher\ benefit\ —\ program|minuet\ voucher\ benefits\ —\ program|minuet\ voucher\ benefit\ \-\ plan|minuet\ voucher\ benefit\ —\ plan|minuet\ voucher\ benefit\ \-\ package|minuet\ voucher\ benefit\ —\ included|minuet\ ﻿voucher\ benefit|minuet\ ﻿\ voucher\ benefit|minuet\ voucher\ ﻿benefit|minuet\ voucher\ ﻿\ benefits|minuet\ voucher\ benefit﻿program|minuet\ voucher\ benefits﻿program|minuet\ voucher\ benefit​program|minuet\ voucher\ benefit\ ​program|minuet\ voucher\ benefit\ worth\ \$5003\.|minuet\ voucher\ benefit\ program\ worth\ \$581|redeem\ minuet\ voucher\ benefit\ package|claim\ minuet\ voucher\ benefit\ plan|minuet\ voucher\ benefit\ program\ hybrid|minuet\ voucher\ benefit\ plan\ hybrid|minuet\ voucher\ benefit\ worth\ \$5005|minuet\ voucher\ benefits\ worth\ \$5005|minuet\ voucher\ benefit\ worth\ \$5006|minuet\ voucher\ benefit\ worth\ claiming|minuet\ voucher\ benefits\ worth\ claiming|minuet\ voucher\ benefit–included|minuet\ voucher\ benefits–included|minuet\ voucher\ benefit\ \-\ scheme|minuet\ voucher\ benefit\ —\ scheme|minuet\ voucher\ benefit\ \-\ policy|minuet\ voucher\ benefit﻿plan|minuet\ voucher\ benefits﻿plan|minuet\ voucher\ benefit​plan|minuet\ voucher\ benefit\ ​plan|minuet\ voucher\ ﻿benefits|minuet\ voucher\ benefit\ ﻿program|minuet\ voucher\ benefits\ ﻿\ program|redeem\ minuet\ voucher\ benefit\ scheme|claim\ minuet\ voucher\ benefit\ package|minuet\ voucher\ benefit\ program\ worth\ \$582|minuet\ voucher\ benefit\ plan\ worth\ \$582|minuet\ voucher\ benefit\ package\ hybrid|minuet\ voucher\ benefits\ program\ hybrid|minuet\ voucher\ benefit\ worth\ \$5005\.)[.!)]?$/.test(x));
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
