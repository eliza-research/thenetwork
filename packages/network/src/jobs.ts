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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:foxtrot\ allowance\ benefit|foxtrot\ allowance\ benefit\ program|foxtrot\ allowance\ provided\ benefit|foxtrot\ allowance\ allowance\ benefit|foxtrot\ allowance\ stipend\ benefit|foxtrot\ allowance\ coverage\ benefit|foxtrot\ allowance\ perk\ benefit\ program|foxtrot\ allowance\ access\ benefit\ program|foxtrot\ allowance\ benefit\ provided|employee\ foxtrot\ allowance\ benefit|foxtrot\ allowance\ benefits|foxtrot\ allowance\ benefit\ included|foxtrot\ allowance\ benefit\ package|includes\ foxtrot\ allowance\ benefit|free\ foxtrot\ allowance\ benefit|foxtrot\ allowance\ benefit\-program|foxtrot\-allowance\ benefit\-program|foxtrot\ allowance\ benefit\ plan|foxtrot\ allowance\ benefit\ offered|foxtrot\ allowance\ benefits\ program|foxtrot\ allowance\-benefit|foxtrot\-allowance\ benefit|foxtrot\-allowance\-benefit|foxtrot\ allowance\-benefit\ program|foxtrot\ allowance\ benefits\ package|employee\ foxtrot\ allowance\ benefits|foxtrot\ allowance\ benefits\ included|foxtrot\-allowance\ benefits|foxtrot\ allowance\ benefits\ plan|foxtrot\ allowance\ benefits\ offered|includes\ foxtrot\ allowance\ benefits|free\ foxtrot\ allowance\ benefits|a\ foxtrot\ allowance\ benefit|the\ foxtrot\ allowance\ benefit|\(foxtrot\ allowance\ benefit\)|foxtrot\ allowance\ benefit\?|foxtrot\ allowance\ benefit:|foxtrot–allowance\ benefit|a\ foxtrot\ allowance\ benefits|the\ foxtrot\ allowance\ benefits|free\ foxtrot\ allowance\ benefits\ program|free\ foxtrot\ allowance\ benefit\ program|foxtrot\ allowance\ benefit\ available|foxtrot\ allowance\ benefits\ available|our\ foxtrot\ allowance\ benefit|with\ foxtrot\ allowance\ benefit|foxtrot\ allowance–benefit|foxtrot\ allowance\ benefit\ for\ employees|foxtrot\ allowance\ benefits\ for\ employees|foxtrot\ allowance\ benefit\ for\ staff|foxtrot\ allowance\ benefits\ for\ staff|foxtrot\ allowance\ benefit\ for\ all\ staff|foxtrot\ allowance\ benefits\ for\ all\ staff|foxtrot—allowance\ benefit|foxtrot\ allowance—benefit|foxtrot—allowance\ benefits|foxtrot\ allowance—benefits|foxtrot–allowance\ benefits|foxtrot\ allowance–benefits|foxtrot\ allowance\-benefits|foxtrot\-allowance\-benefits|foxtrot\ allowance\-benefits\ program|foxtrot\-allowance\ benefits\ program|foxtrot\ allowance\ benefit\ for\ all\ employees|foxtrot\ allowance\ benefits\ for\ all\ employees|foxtrot\-allowance\ benefit\ program|foxtrot\-allowance\ benefit\ plan|foxtrot\-allowance\ benefits\ plan|foxtrot\ allowance\ benefit\ programs|foxtrot\ allowance\ benefits\ programs|foxtrot\ allowance\ benefits\-program|foxtrot–allowance\ benefit\ program|foxtrot—allowance\ benefit\ program|a\ foxtrot\ allowance\ benefit\ program|the\ foxtrot\ allowance\ benefit\ program|a\ foxtrot\ allowance\ benefits\ program|foxtrot–allowance–benefit|foxtrot–allowance–benefits|foxtrot—allowance—benefit|foxtrot\ allowance\ benefit\ for\ team|foxtrot\ allowance\ benefits\ for\ team|foxtrot\ allowance\ benefit\ for\ the\ team|foxtrot\ allowance\ benefits\ for\ the\ team|including\ foxtrot\ allowance\ benefit|including\ foxtrot\ allowance\ benefits|includes\ a\ foxtrot\ allowance\ benefit|includes\ the\ foxtrot\ allowance\ benefit|including\ a\ foxtrot\ allowance\ benefit|including\ the\ foxtrot\ allowance\ benefit|your\ foxtrot\ allowance\ benefit|foxtrot\ allowance\ benefit\ packages|foxtrot\ allowance\ benefit\ plans|foxtrot\ allowance\ benefits\ packages|foxtrot\ allowance\ benefits\ plans|foxtrot\ allowance\ benefit\ for\ everyone|foxtrot\ allowance\ benefits\ for\ everyone|foxtrot\ allowance\ benefit\ for\ members|foxtrot\ allowance\ benefit\ for\ workers|foxtrot—allowance—benefits|foxtrot\ allowance\ benefit\ for\ colleagues|foxtrot\ allowance\ benefit\ for\ teammates|foxtrot\ allowance\ benefits\ for\ teammates|foxtrot\ allowance\ benefits\ for\ workers|foxtrot\ allowance\ benefit\ for\ personnel|foxtrot\ allowance\ benefits\ for\ personnel|foxtrot\ allowance\ benefit\ program\ for\ employees|foxtrot\ allowance\ benefits\ program\ for\ employees|foxtrot\ allowance\ benefit\ plan\ for\ staff|foxtrot\ allowance\ benefits\ plan\ for\ staff|foxtrot\ allowance\ benefit\ program\ for\ staff|foxtrot\ allowance\ benefit\ plan\ for\ employees|foxtrot\ allowance\ benefits\ program\ for\ staff|foxtrot\ allowance\ benefits\ plan\ for\ employees|foxtrot\ allowance\ benefit\ for\ our\ staff|foxtrot\ allowance\ benefits\ for\ our\ staff|foxtrot\ allowance\ benefit\ for\ our\ team|foxtrot\ allowance\ benefits\ for\ our\ team|foxtrot\ allowance\ benefit\ for\ our\ employees|employee\ foxtrot\ allowance\ benefit\ program|employee\ foxtrot\ allowance\ benefits\ program|employee\ foxtrot\ allowance\ benefit\ plan|employees\ foxtrot\ allowance\ benefit\ program|staff\ foxtrot\ allowance\ benefit\ program|monthly\ foxtrot\ allowance\ benefit|monthly\ foxtrot\ allowance\ benefits|monthly\ foxtrot\ allowance\ benefit\ program|monthly\ foxtrot\ allowance\ benefits\ program|monthly\ foxtrot\ allowance\ benefit\ plan|monthly\ foxtrot\ allowance\ benefits\ plan|free\ foxtrot\ allowance\ benefit\ plan|free\ foxtrot\ allowance\ benefits\ plan|foxtrot\ allowance\ benefit\ plan\ provided|foxtrot\ allowance\ benefits\ plan\ provided|foxtrot\ allowance\ benefit\ program\ provided|foxtrot\ allowance\ benefit\ package\ provided|our\ foxtrot\ allowance\ benefits|foxtrot\-allowance\ benefit\ for\ staff|foxtrot\-allowance\ benefits\ for\ staff|foxtrot\-allowance\ benefit\ for\ employees|foxtrot\-allowance\ benefit\ for\ team|foxtrot\-allowance\ benefit\ for\ all\ employees|foxtrot\-allowance\ benefit\ for\ all\ staff|foxtrot\ allowance\ benefit\ for\ contractors|foxtrot\ allowance\ benefits\ for\ contractors|foxtrot\ allowance\ benefit\ scheme|foxtrot\ allowance\ benefits\ scheme|a\ foxtrot\-allowance\-benefit|a\ foxtrot\-allowance\ benefit|a\ foxtrot\ allowance\-benefit|the\ foxtrot\-allowance\-benefit|the\ foxtrot\-allowance\ benefits|the\ foxtrot\ allowance\-benefits|the\ foxtrot\-allowance\-benefits|foxtrot\-allowance\ benefits\ programs|foxtrot\-allowance\-benefits\ programs|foxtrot\ allowance\-benefits\ programs|annual\ foxtrot\ allowance\ benefit|annual\ foxtrot\ allowance\ benefits|annual\ foxtrot\ allowance\ benefit\ program|annual\ foxtrot\ allowance\ benefit\ plan|foxtrot\ allowance\ benefit\ for\ interns|foxtrot\ allowance\ benefits\ for\ interns|foxtrot\ allowance\ benefit\ program\ for\ interns|generous\ foxtrot\ allowance\ benefit|generous\ foxtrot\ allowance\ benefits|foxtrot\ allowance\ benefit\ for\ you|foxtrot\ allowance\ benefits\ for\ you|with\ a\ foxtrot\ allowance\ benefit|with\ a\ foxtrot\ allowance\ benefits|foxtrot\ allowance\ benefit\ program\ for\ team|foxtrot\ allowance\ benefits\ program\ for\ team|foxtrot\ allowance\ benefit\ plan\ for\ team|foxtrot\ allowance\ benefits\ plan\ for\ team|foxtrot\ allowance\ benefit\ program\ for\ the\ team|foxtrot\ allowance\ benefit\ plan\ for\ the\ team|foxtrot\ allowance\ benefit\ program\ for\ our\ team|foxtrot\ allowance\ benefit\ plan\ for\ our\ team|foxtrot\ allowance\ benefit\ package\ for\ team|foxtrot\ allowance\ benefits\ package\ for\ team|foxtrot\ allowance\ benefit\ programs\ for\ team|foxtrot\ allowance\ benefit\ plans\ for\ team|foxtrot\ allowance\ benefit\ for\ new\ hires|foxtrot\ allowance\ benefits\ for\ new\ hires|foxtrot\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ foxtrot\ allowance\ benefit|quarterly\ foxtrot\ allowance\ benefits|quarterly\ foxtrot\ allowance\ benefit\ program|quarterly\ foxtrot\ allowance\ benefit\ plan|foxtrot\ allowances\ benefit|foxtrot\ allowances\ benefits|foxtrot\ allowance\ benefit\ monthly|foxtrot\ allowance\ benefits\ monthly|wellness\ foxtrot\ allowance\ benefit|foxtrot\ allowance\ benefit\.\.\.|foxtrot\ allowance\ benefit\ program\ for\ all\ employees|foxtrot\ allowance\ benefit\ plan\ for\ all\ staff|foxtrot\ allowance\ benefit\ package\ for\ employees|foxtrot\ allowance\ benefit\ program\ for\ contractors|foxtrot\ allowance\ benefit\ scheme\ for\ employees|foxtrot\ allowance\ benefit\ for\ all\ team\ members|foxtrot\ allowance\ benefit\ available\ for\ employees|foxtrot\ allowance\ benefit\ included\ for\ staff|foxtrot\ allowance\ benefit\ stipend|foxtrot\ allowance\ benefit\ of\ \$100|foxtrot\ allowance\ benefits\ program\ for\ all\ employees|foxtrot\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ foxtrot\ allowance\ benefit|free\ monthly\ foxtrot\ allowance\ benefits|monthly\ free\ foxtrot\ allowance\ benefit|free\ weekly\ foxtrot\ allowance\ benefit|free\ annual\ foxtrot\ allowance\ benefit|free\ quarterly\ foxtrot\ allowance\ benefit|weekly\ foxtrot\ allowance\ benefit|weekly\ foxtrot\ allowance\ benefits|daily\ foxtrot\ allowance\ benefit|daily\ foxtrot\ allowance\ benefits|generous\ foxtrot\ allowance\ benefit\ program|generous\ foxtrot\ allowance\ benefits\ program|generous\ foxtrot\ allowance\ benefit\ plan|generous\ foxtrot\ allowance\ benefit\ package|monthly\ foxtrot\ allowance\ benefit\ package|monthly\ foxtrot\ allowance\ benefits\ package|annual\ foxtrot\ allowance\ benefit\ package|quarterly\ foxtrot\ allowance\ benefit\ package|weekly\ foxtrot\ allowance\ benefit\ package|monthly\ foxtrot\ allowance\ stipend\ benefit|foxtrot\ allowance\ benefit\ entitlement|foxtrot\ allowance\ benefits\ entitlement|foxtrot\ allowance\ benefit\ offer|foxtrot\ allowance\ benefits\ offer|foxtrot\ allowance\ benefit\ perk|foxtrot\ allowance\ benefits\ perk|foxtrot\ allowance\ benefit\ available\ for\ staff|foxtrot\ allowance\ benefit\ \(included\)|foxtrot\ allowance\ benefits\ \(included\)|free\ foxtrot\ allowance\ benefit\ for\ staff|free\ foxtrot\ allowance\ benefits\ for\ staff|free\ foxtrot\ allowance\ benefit\ for\ employees|free\ foxtrot\ allowance\ benefits\ for\ employees|free\ foxtrot\ allowance\ benefit\ for\ team|free\ foxtrot\ allowance\ benefit\ for\ all\ staff|free\ foxtrot\ allowance\ benefit\ for\ our\ staff|free\ foxtrot\ allowance\ benefit\ for\ our\ team|our\ foxtrot\ allowance\ benefit\ program|our\ foxtrot\ allowance\ benefits\ program|our\ foxtrot\ allowance\ benefit\ plan|our\ foxtrot\ allowance\ benefits\ plan|our\ foxtrot\ allowance\ benefit\ package|our\ foxtrot\ allowance\ benefits\ package|your\ foxtrot\ allowance\ benefit\ program|your\ foxtrot\ allowance\ benefit\ plan|foxtrot\ allowance\ benefit\ for\ remote\ staff|foxtrot\ allowance\ benefits\ for\ remote\ staff|foxtrot\ allowance\ benefit\ for\ remote\ employees|foxtrot\ allowance\ benefits\ for\ remote\ employees|foxtrot\ allowance\ benefit\ for\ remote\ team|foxtrot\ allowance\ benefit\ for\ remote\ workers|foxtrot\ allowance\ benefit\ for\ remote\ team\ members|remote\ foxtrot\ allowance\ benefit|remote\ foxtrot\ allowance\ benefits|remote\ foxtrot\ allowance\ benefit\ program|foxtrot\ allowance\ benefit\ for\ hybrid\ staff|foxtrot\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ foxtrot\ allowance\ benefit|foxtrot\ allowance\ benefit\ for\ on\-site\ staff|staff\ foxtrot\ allowance\ benefit|staff\ foxtrot\ allowance\ benefits|foxtrot\ allowance\ benefit\ schemes|foxtrot\ allowance\ benefits\ schemes|foxtrot\ allowance\ benefit\ of\ \$50|foxtrot\ allowance\ benefits\ of\ \$50|foxtrot\ allowance\ benefit\ of\ \$25|foxtrot\ allowance\ benefit\ of\ \$200|monthly\ free\ foxtrot\ allowance\ benefits|free\ monthly\ foxtrot\ allowance\ benefit\ program|with\ foxtrot\ allowance\ benefits|with\ the\ foxtrot\ allowance\ benefit|with\ the\ foxtrot\ allowance\ benefits|our\ foxtrot\ allowance\ benefit\ for\ staff|our\ foxtrot\ allowance\ benefits\ for\ staff|our\ foxtrot\ allowance\ benefit\ for\ employees|our\ foxtrot\ allowance\ benefit\ for\ team|your\ foxtrot\ allowance\ benefit\ for\ staff|foxtrot\ allowance\ benefits\ provided|foxtrot\ allowance\ benefit\ provided\ for\ staff|weekly\ foxtrot\ allowance\ benefit\ program|weekly\ foxtrot\ allowance\ benefits\ program|weekly\ foxtrot\ allowance\ benefit\ plan|daily\ foxtrot\ allowance\ benefit\ program|foxtrot\ allowance\ benefit\ for\ part\-timers|foxtrot\ allowance\ benefits\ for\ part\-timers|foxtrot\ allowance\ benefit\ for\ part\-time\ staff|foxtrot\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ foxtrot\ allowance\ benefit|complimentary\ foxtrot\ allowance\ benefits|foxtrot\ allowance\ benefit\ for\ vendors|foxtrot\ allowance\ benefits\ for\ vendors|foxtrot\ allowance\ benefit\ onsite|foxtrot\ allowance\ benefits\ onsite|foxtrot\ allowance\ benefit\ on\-site|foxtrot\ allowance\ benefit\ for\ seasonal\ staff|foxtrot\ allowance\ benefits\ for\ seasonal\ staff|foxtrot\ allowance\ benefit\ for\ temporary\ staff|foxtrot\ allowance\ benefits\ for\ temporary\ staff|foxtrot\ allowance\ benefit\ for\ contract\ staff|foxtrot\ allowance\ benefits\ for\ contract\ staff|foxtrot\ allowance\ benefits\ for\ on\-site\ staff|foxtrot\ allowance\ benefits\ for\ on\-site\ employees|foxtrot\ allowance\ benefits\ for\ hybrid\ staff|foxtrot\ allowance\ benefits\ for\ hybrid\ employees|foxtrot\ allowance\ benefit\ for\ hybrid\ team|foxtrot\ allowance\ benefits\ for\ hybrid\ team|foxtrot\ allowance\ benefits\ for\ remote\ workers|foxtrot\ allowance\ benefit\ for\ on\-site\ team|foxtrot\ allowance\ benefits\ for\ on\-site\ team|foxtrot\ allowance\ benefit\ for\ on\-site\ workers|foxtrot\ allowance\ benefits\ for\ on\-site\ workers|foxtrot\ allowance\ benefit\ included\ for\ everyone|foxtrot\ allowance\ benefits\ included\ for\ everyone|foxtrot\ allowance\ benefit\ \(free\)|foxtrot\ allowance\ benefits\ \(free\)|foxtrot\ allowance\ benefit\ for\ seasonal\ employees|foxtrot\ allowance\ benefit\ for\ temporary\ employees|seasonal\ foxtrot\ allowance\ benefit|temporary\ foxtrot\ allowance\ benefit|foxtrot\ allowance\ benefit\ for\ seasonal\ workers|foxtrot\ allowance\ benefits\ for\ seasonal\ workers|foxtrot\ allowance\ benefit\ for\ contract\ workers|foxtrot\ allowance\ benefits\ for\ contract\ workers|foxtrot\ allowance\ benefit\ for\ hybrid\ workers|foxtrot\ allowance\ benefits\ for\ hybrid\ workers|foxtrot\ allowance\ benefit\ for\ all\ workers|foxtrot\ allowance\ benefits\ for\ all\ workers|foxtrot\ allowance\ benefit\ options|foxtrot\ allowance\ benefits\ options|foxtrot\ allowance\ benefit\ option|foxtrot\ allowance\ benefit\ for\ volunteers|foxtrot\ allowance\ benefits\ for\ volunteers|foxtrot\ allowance\ benefits\?|foxtrot\ allowance\ benefits:|foxtrot\ allowance\ benefits\.|foxtrot\ allowance\ benefits!|foxtrot\ allowance\ benefits\)|foxtrot\ allowance\ benefit\ included\ for\ all|employees\ foxtrot\ allowance\ benefit|employees\ foxtrot\ allowance\ benefits|a\ foxtrot\ allowance\ benefit\ for\ employees|a\ foxtrot\ allowance\ benefit\ for\ staff|the\ foxtrot\ allowance\ benefit\ for\ employees|the\ foxtrot\ allowance\ benefit\ for\ staff|foxtrot\ allowance\ benefit\ for\ the\ whole\ team|foxtrot\ allowance\ benefits\ for\ the\ whole\ team|foxtrot\ allowance\ benefit\ for\ everybody|foxtrot\ allowance\ benefits\ for\ everybody|paid\ foxtrot\ allowance\ benefit|paid\ foxtrot\ allowance\ benefits|foxtrot\ allowance\ benefit\ reimbursement|foxtrot\ allowance\ benefits\ reimbursement|foxtrot\ allowance\ benefit\ for\ new\ staff|foxtrot\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ foxtrot\ allowance\ benefit|includes\ generous\ foxtrot\ allowance\ benefit|foxtrot\ allowance\ benefit\ for\ new\ employees|foxtrot\ allowance\ benefits\ for\ new\ employees|foxtrot\ allowance\ benefit\ for\ all|foxtrot\ allowance\ benefits\ for\ all|foxtrot\ allowance\ benefit\ for\ the\ staff|foxtrot\ allowance\ benefits\ for\ the\ staff|foxtrot\ allowance\ benefit\ for\ the\ employees|foxtrot\ allowance\ benefits\ for\ the\ employees|foxtrot\ allowance\ benefit\ for\ people|foxtrot\ allowance\ benefits\ for\ people|foxtrot\ allowance\ benefit\ for\ the\ office|foxtrot\ allowance\ benefits\ for\ the\ office|offers\ foxtrot\ allowance\ benefit|offers\ foxtrot\ allowance\ benefits|foxtrot\ allowance\ benefit\ at\ no\ cost|foxtrot\ allowance\ benefits\ at\ no\ cost|foxtrot\ allowance\ benefit\ annually|foxtrot\ allowance\ benefits\ annually|foxtrot\ allowance\ benefit\ yearly|foxtrot\ allowance\ benefits\ yearly|foxtrot\ allowance\ benefit\ for\ staff\ members|foxtrot\ allowance\ benefits\ for\ staff\ members|foxtrot\ allowance\ benefit\ of\ \$75|foxtrot\ allowance\ benefit\ of\ \$150|foxtrot\ allowance\ benefit\ of\ \$1000|yearly\ foxtrot\ allowance\ benefit|yearly\ foxtrot\ allowance\ benefits|we\ offer\ a\ foxtrot\ allowance\ benefit|we\ offer\ foxtrot\ allowance\ benefit|foxtrot\ allowance\ benefit\ applies|foxtrot\ allowance\ benefits\ apply|foxtrot\ allowance\ benefit\ eligibility|foxtrot\ allowance\ benefits\ eligibility|foxtrot\ allowance\ benefit\ for\ freelancers|foxtrot\ allowance\ benefits\ for\ freelancers|foxtrot\ allowance\ benefit\ for\ gig\ workers|foxtrot\ allowance\ benefit\ for\ shift\ workers|foxtrot\ allowance\ benefit\ for\ night\ staff|foxtrot\ allowance\ benefit\ for\ weekend\ staff|foxtrot\ allowance\ benefit\ for\ hourly\ staff|foxtrot\ allowance\ benefit\ for\ managers|foxtrot\ allowance\ benefit\ for\ directors|foxtrot\ allowance\ benefit\ for\ drivers|foxtrot\ allowance\ benefit\ for\ nurses|foxtrot\ allowance\ benefit\ for\ trainees|foxtrot\ allowance\ benefit\ for\ part\-time\ workers|foxtrot\ allowance\ benefits\ for\ part\-time\ workers|foxtrot\ allowance\ benefit\ for\ full\-time\ workers|foxtrot\ allowance\ benefits\ for\ full\-time\ workers|foxtrot\ allowance\ benefit\ for\ our\ contractors|foxtrot\ allowance\ benefits\ for\ our\ contractors|foxtrot\ allowance\ benefit\ of\ \$250|foxtrot\ allowance\ benefit\ of\ \$300|foxtrot\ allowance\ benefit\ worth\ \$100|foxtrot\ allowance\ benefit\ worth\ \$500|foxtrot\ allowance\ benefit\ up\ to\ \$100|foxtrot\ allowance\ benefits\ up\ to\ \$100|foxtrot\ allowance\ benefit\ \(monthly\)|foxtrot\ allowance\ benefits\ \(monthly\)|foxtrot\ allowance\ benefit\ \(remote\)|foxtrot\ allowance\ benefit\ \(for\ employees\)|foxtrot\ allowance\ benefit\ subsidy|foxtrot\ allowance\ benefit\ discount|foxtrot\ allowance\ benefit\ voucher|subsidized\ foxtrot\ allowance\ benefit|subsidized\ foxtrot\ allowance\ benefits|company\ foxtrot\ allowance\ benefit|company\ foxtrot\ allowance\ benefits|foxtrot\ allowance\ benefit\ –\ program|foxtrot\ allowance\ benefit\ –\ included|foxtrot\ allowance\ benefit!!|foxtrot\ allowance\ benefits!!|foxtrot\ allowance\ benefit!\?|foxtrot\ allowance\ benefit\ for\ students|foxtrot\ allowance\ benefits\ for\ students|foxtrot\ allowance\ benefit\ for\ learners|foxtrot\ allowance\ benefits\ for\ learners|foxtrot\ allowance\ benefit\ for\ pupils|foxtrot\ allowance\ benefit\ for\ teachers|foxtrot\ allowance\ benefit\ for\ parents|foxtrot\ allowance\ benefit\ for\ graduates|foxtrot\ allowance\ benefit\ for\ alumni|foxtrot\ allowance\ benefit\ for\ a\ student|student\ foxtrot\ allowance\ benefit|student\ foxtrot\ allowance\ benefits|foxtrot\ allowance\ benefit\ credit|foxtrot\ allowance\ benefits\ credit|foxtrot\ allowance\ benefit\ credits|foxtrot\ allowance\ benefit\ worth\ \$250|foxtrot\ allowance\ benefits\ worth\ \$250|foxtrot\ allowance\ benefit\ worth\ \$50|foxtrot\ allowance\ benefit\ worth\ \$200|foxtrot\ allowance\ benefit\ worth\ \$75|foxtrot\ allowance\ benefit\ worth\ \$150|foxtrot\ allowance\ benefit\ of\ \$500|foxtrot\ allowance\ benefits\ of\ \$500|foxtrot\ allowance\ benefit\ up\ to\ \$250|foxtrot\ allowance\ benefits\ up\ to\ \$250|foxtrot\ allowance\ benefit\ allowance|foxtrot\ allowance\ benefits\ allowance|foxtrot\ allowance\ benefit\ cashback|foxtrot\ allowance\ benefit\ rebate|foxtrot\ allowance\ benefit\ refund|foxtrot\ allowance\ benefit\-programs|foxtrot\ allowance\ benefits\-programs|foxtrot\ allowance\ benefit\-plans|foxtrot\ allowance\ benefit\-packages|foxtrot\ allowance\ benefit–program|foxtrot\ allowance\ benefit–programs|foxtrot\ allowance\ benefit–plan|foxtrot\ allowance\ benefit–plans|foxtrot\ allowance\ benefit–package|foxtrot\ allowance\ benefit–packages|foxtrot\ allowance\ benefits–program|foxtrot\ allowance\ benefits–programs|foxtrot\ allowance\ benefit—program|foxtrot\ allowance\ benefit—programs|foxtrot\ allowance\ benefit—plan|foxtrot\ allowance\ benefit—package|foxtrot\ allowance\ benefit\ \(staff\)|foxtrot\ allowance\ benefits\ \(staff\)|foxtrot\ allowance\ benefit\ \(employees\)|foxtrot\ allowance\ benefit\ \(team\)|foxtrot\ allowance\ benefit\ \(all\ staff\)|foxtrot\ allowance\ benefit\ \(everyone\)|foxtrot\ allowance\ benefit\ \(for\ staff\)|no\ foxtrot\ allowance\ benefit|no\ foxtrot\ allowance\ benefits|foxtrot\ allowance\ benefit\ policy|foxtrot\ allowance\ benefits\ policy|foxtrot\ allowance\ benefit\ policies|foxtrot\ allowance\ benefits\ for\ colleagues|foxtrot\ allowance\ benefits–plan|foxtrot\ allowance\ benefits–plans|foxtrot\ allowance\ benefits–package|foxtrot\ allowance\ benefits–packages|foxtrot\ allowance\ benefits—program|foxtrot\ allowance\ benefits—programs|foxtrot\ allowance\ benefits—plan|foxtrot\ allowance\ benefits—plans|foxtrot\ allowance\ benefits—package|foxtrot\ allowance\ benefits—packages|foxtrot\ allowance\ benefit—plans|foxtrot\ allowance\ benefit—packages|foxtrot\ allowance\ benefit\-perk|foxtrot\ allowance\ benefit\-perks|foxtrot\ allowance\ benefits\-perk|foxtrot\ allowance\ benefit\-scheme|foxtrot\ allowance\ benefit\-schemes|foxtrot\ allowance\ benefit\-option|foxtrot\ allowance\ benefit\-options|foxtrot\ allowance\ benefit\-policy|foxtrot\ allowance\ benefit\-policies|foxtrot\ allowance\ benefit\-entitlement|foxtrot\ allowance\ benefit\-reimbursement|foxtrot\ allowance\ benefit\-stipend|foxtrot\ allowance\ benefit\-allowance|a\ foxtrot\ allowance\ benefit\ plan|a\ foxtrot\ allowance\ benefit\ plans|a\ foxtrot\ allowance\ benefit\ package|a\ foxtrot\ allowance\ benefit\ packages|a\ foxtrot\ allowance\ benefits\ plan|a\ foxtrot\ allowance\ benefits\ package|a\ foxtrot\ allowance\ benefit\ perk|a\ foxtrot\ allowance\ benefit\ scheme|a\ foxtrot\ allowance\ benefit\ policy|the\ foxtrot\ allowance\ benefit\ plan|the\ foxtrot\ allowance\ benefit\ package|the\ foxtrot\ allowance\ benefits\ plan|the\ foxtrot\ allowance\ benefits\ package|the\ foxtrot\ allowance\ benefit\ perk|the\ foxtrot\ allowance\ benefit\ scheme|foxtrot\ allowance\ benefit\ today|foxtrot\ allowance\ benefits\ today|foxtrot\ allowance\ benefit\ now|foxtrot\ allowance\ benefits\ now|foxtrot\ allowance\ benefit\ plan\ today|foxtrot\ allowance\ benefit\ program\ today|foxtrot\ allowance\ benefit\ of\ \$400|foxtrot\ allowance\ benefits\ of\ \$400|foxtrot\ allowance\ benefit\ worth\ \$400|foxtrot\ allowance\ benefits\ worth\ \$400|foxtrot\ allowance\ benefit\ up\ to\ \$400|foxtrot\ allowance\ benefits\ up\ to\ \$400|foxtrot\ allowance\ benefit\ of\ \$600|foxtrot\ allowance\ benefits\ of\ \$600|foxtrot\ allowance\ benefit\ worth\ \$600|foxtrot\ allowance\ benefits\ worth\ \$600|foxtrot\ allowance\ benefit\ up\ to\ \$600|foxtrot\ allowance\ benefits\ up\ to\ \$600|foxtrot\ allowance\ benefit\ of\ \$800|foxtrot\ allowance\ benefits\ of\ \$800|foxtrot\ allowance\ benefit\ worth\ \$800|foxtrot\ allowance\ benefits\ worth\ \$800|foxtrot\ allowance\ benefit\ up\ to\ \$800|foxtrot\ allowance\ benefits\ up\ to\ \$800|foxtrot\ allowance\ benefit\ for\ dads|foxtrot\ allowance\ benefits\ for\ dads|foxtrot\ allowance\ benefit\ for\ fathers|foxtrot\ allowance\ benefits\ for\ fathers|foxtrot\ allowance\ benefits\ for\ parents|foxtrot\ allowance\ benefit\ for\ crew|foxtrot\ allowance\ benefits\ for\ crew|foxtrot\ allowance\ benefit\ for\ aides|foxtrot\ allowance\ benefits\ for\ aides|foxtrot\ allowance\ benefit\ for\ temps|foxtrot\ allowance\ benefits\ for\ temps|foxtrot\ allowance\ benefit\ for\ helpers|foxtrot\ allowance\ benefits\ for\ helpers|foxtrot\ allowance\ benefit\ for\ apprentices|foxtrot\ allowance\ benefits\ for\ apprentices|foxtrot\ allowance\ benefit\ for\ applicants|foxtrot\ allowance\ benefits\ for\ applicants|foxtrot\ allowance\ benefit\ for\ candidates|foxtrot\ allowance\ benefits\ for\ candidates|foxtrot\ allowance\ benefit\ for\ executives|foxtrot\ allowance\ benefits\ for\ executives|foxtrot\ allowance\ benefit\ bonus|foxtrot\ allowance\ benefits\ bonus|foxtrot\ allowance\ benefit\ grant|foxtrot\ allowance\ benefits\ grant|foxtrot\ allowance\ benefit\ points|foxtrot\ allowance\ benefits\ points|foxtrot\ allowance\ benefit\ reward|foxtrot\ allowance\ benefits\ reward|foxtrot\ allowance\ benefit\ coverage|foxtrot\ allowance\ benefits\ coverage|foxtrot\ allowance\ benefit\ fund|foxtrot\ allowance\ benefits\ fund|foxtrot\ allowance\ benefit\ support|foxtrot\ allowance\ benefits\ support|additional\ foxtrot\ allowance\ benefit|additional\ foxtrot\ allowance\ benefits|extra\ foxtrot\ allowance\ benefit|extra\ foxtrot\ allowance\ benefits|foxtrot\ allowance\ benefit\ \$400|foxtrot\ allowance\ benefits\ \$400|foxtrot\ allowance\ benefit\ \$600|foxtrot\ allowance\ benefits\ \$600|foxtrot\ allowance\ benefit\ \$800|foxtrot\ allowance\ benefits\ \$800|foxtrot\ allowance\ benefit\ \$900|foxtrot\ allowance\ benefits\ \$900|foxtrot\ allowance\ benefit\ of\ \$900|foxtrot\ allowance\ benefits\ of\ \$900|foxtrot\ allowance\ benefit\ worth\ \$900|foxtrot\ allowance\ benefits\ worth\ \$900|foxtrot\ allowance\ benefit\ up\ to\ \$900|foxtrot\ allowance\ benefits\ up\ to\ \$900|foxtrot\ allowance\ benefit\ for\ moms|foxtrot\ allowance\ benefits\ for\ moms|foxtrot\ allowance\ benefit\ for\ mothers|foxtrot\ allowance\ benefits\ for\ mothers|foxtrot\ allowance\ benefit\ for\ kids|foxtrot\ allowance\ benefits\ for\ kids|foxtrot\ allowance\ benefit\ for\ children|foxtrot\ allowance\ benefits\ for\ children|foxtrot\ allowance\ benefit\ for\ seniors|foxtrot\ allowance\ benefits\ for\ seniors|foxtrot\ allowance\ benefit\ for\ retirees|foxtrot\ allowance\ benefits\ for\ retirees|foxtrot\ allowance\ benefit\ for\ veterans|foxtrot\ allowance\ benefits\ for\ veterans|foxtrot\ allowance\ benefit\ for\ spouses|foxtrot\ allowance\ benefits\ for\ spouses|foxtrot\ allowance\ benefit\ for\ partners|foxtrot\ allowance\ benefits\ for\ partners|foxtrot\ allowance\ benefit\ for\ families|foxtrot\ allowance\ benefits\ for\ families|foxtrot\ allowance\ benefit\ for\ dependents|foxtrot\ allowance\ benefits\ for\ dependents|foxtrot\ allowance\ benefit\ card|foxtrot\ allowance\ benefits\ card|foxtrot\ allowance\ benefit\ pass|foxtrot\ allowance\ benefits\ pass|foxtrot\ allowance\ benefit\ access|foxtrot\ allowance\ benefits\ access|foxtrot\ allowance\ benefit\ entry|foxtrot\ allowance\ benefits\ entry|foxtrot\ allowance\ benefit\ \$1000|foxtrot\ allowance\ benefits\ \$1000|foxtrot\ allowance\ benefit\ worth\ \$1000|foxtrot\ allowance\ benefits\ worth\ \$1000|foxtrot\ allowance\ benefit\ up\ to\ \$1000|foxtrot\ allowance\ benefits\ up\ to\ \$1000|foxtrot\ allowance\ benefit\ \$125|foxtrot\ allowance\ benefits\ \$125|foxtrot\ allowance\ benefit\ \$175|foxtrot\ allowance\ benefits\ \$175|foxtrot\ allowance\ benefit\ for\ grandparents|foxtrot\ allowance\ benefits\ for\ grandparents|foxtrot\ allowance\ benefit\ for\ toddlers|foxtrot\ allowance\ benefits\ for\ toddlers|foxtrot\ allowance\ benefit\ for\ infants|foxtrot\ allowance\ benefits\ for\ infants|foxtrot\ allowance\ benefit\ for\ babies|foxtrot\ allowance\ benefits\ for\ babies|foxtrot\ allowance\ benefit\ for\ teens|foxtrot\ allowance\ benefits\ for\ teens|foxtrot\ allowance\ benefit\ for\ teenagers|foxtrot\ allowance\ benefits\ for\ teenagers|foxtrot\ allowance\ benefit\ for\ adults|foxtrot\ allowance\ benefits\ for\ adults|foxtrot\ allowance\ benefit\ for\ women|foxtrot\ allowance\ benefits\ for\ women|foxtrot\ allowance\ benefit\ for\ men|foxtrot\ allowance\ benefits\ for\ men|foxtrot\ allowance\ benefit\ for\ girls|foxtrot\ allowance\ benefits\ for\ girls|foxtrot\ allowance\ benefit\ for\ boys|foxtrot\ allowance\ benefits\ for\ boys|foxtrot\ allowance\ benefit\ ticket|foxtrot\ allowance\ benefits\ ticket|foxtrot\ allowance\ benefits\ voucher|foxtrot\ allowance\ benefit\ membership|foxtrot\ allowance\ benefits\ membership|foxtrot\ allowance\ benefit\ subscription|foxtrot\ allowance\ benefits\ subscription|foxtrot\ allowance\ benefit\ \$1500|foxtrot\ allowance\ benefits\ \$1500|foxtrot\ allowance\ benefit\ worth\ \$1500|foxtrot\ allowance\ benefits\ worth\ \$1500|foxtrot\ allowance\ benefit\ up\ to\ \$1500|foxtrot\ allowance\ benefits\ up\ to\ \$1500|foxtrot\ allowance\ benefit\ \$225|foxtrot\ allowance\ benefits\ \$225|foxtrot\ allowance\ benefit\ \$275|foxtrot\ allowance\ benefits\ \$275|foxtrot\ allowance\ benefit\ is\ included|foxtrot\ allowance\ benefits\ are\ included|foxtrot\ allowance\ benefit\ is\ provided|foxtrot\ allowance\ benefits\ are\ provided|foxtrot\ allowance\ benefit\ \-\ included|foxtrot\ allowance\ benefits\ \-\ included|foxtrot\ allowance\ benefit\ \-\ provided|foxtrot\ allowance\ benefits\ \-\ provided|a\ monthly\ foxtrot\ allowance\ benefit|a\ monthly\ foxtrot\ allowance\ benefits|the\ monthly\ foxtrot\ allowance\ benefit|foxtrot\ allowance\ benefit\ per\ month|foxtrot\ allowance\ benefits\ per\ month|foxtrot\ allowance\ benefit\ per\ year|foxtrot\ allowance\ benefits\ per\ year|foxtrot\ allowance\ benefit\ \(worth\ \$100\)|foxtrot\ allowance\ benefits\ \(worth\ \$100\)|foxtrot\ allowance\ benefit\ \&\ more|foxtrot\ allowance\ benefits\ \&\ more|foxtrot\ allowance\ benefit\ from\ day\ one|foxtrot\ allowance\ benefits\ from\ day\ one|foxtrot\ allowance\ benefit\ for\ every\ employee|foxtrot\ allowance\ benefits\ for\ every\ employee|foxtrot\ allowance\ benefit\ for\ each\ employee|foxtrot\ allowance\ benefits\ for\ each\ employee|foxtrot\ allowance\ benefit\ for\ every\ worker|foxtrot\ allowance\ benefits\ for\ every\ worker|foxtrot\ allowance\ benefit\ for\ each\ worker|foxtrot\ allowance\ benefits\ for\ each\ worker|foxtrot\ allowance\ benefit\ for\ employee|foxtrot\ allowance\ benefits\ for\ employee|foxtrot\ allowance\ benefit\ for\ worker|foxtrot\ allowance\ benefits\ for\ worker|foxtrot\ allowance\ benefit\ for\ all\ the\ staff|foxtrot\ allowance\ benefits\ for\ all\ the\ staff|foxtrot\ allowance\ benefit\ for\ all\ the\ employees|foxtrot\ allowance\ benefits\ for\ all\ the\ employees|foxtrot\ allowance\ benefit\ perks|foxtrot\ allowance\ benefits\ perks|foxtrot\ allowance\ benefit\ weekly|foxtrot\ allowance\ benefits\ weekly|foxtrot\ allowance\ benefit\ \$700|foxtrot\ allowance\ benefits\ \$700|foxtrot\ allowance\ benefit\ \$500|foxtrot\ allowance\ benefits\ \$500|foxtrot\ allowance\ benefit\ worth\ \$950|foxtrot\ allowance\ benefits\ worth\ \$950|foxtrot\ allowance\ benefit\ worth\ \$700|foxtrot\ allowance\ benefits\ worth\ \$700|foxtrot\ allowance\ benefit\ up\ to\ \$700|foxtrot\ allowance\ benefits\ up\ to\ \$700|foxtrot\ allowance\ benefit\ for\ sons|foxtrot\ allowance\ benefits\ for\ sons|foxtrot\ allowance\ benefit\ for\ daughters|foxtrot\ allowance\ benefits\ for\ daughters|foxtrot\ allowance\ benefit\ for\ siblings|foxtrot\ allowance\ benefits\ for\ siblings|foxtrot\ allowance\ benefit\ for\ brothers|foxtrot\ allowance\ benefits\ for\ brothers|foxtrot\ allowance\ benefit\ for\ sisters|foxtrot\ allowance\ benefits\ for\ sisters|foxtrot\ allowance\ benefit\ for\ husbands|foxtrot\ allowance\ benefits\ for\ husbands|foxtrot\ allowance\ benefit\ for\ wives|foxtrot\ allowance\ benefits\ for\ wives|foxtrot\ allowance\ benefit\ for\ grandchildren|foxtrot\ allowance\ benefits\ for\ grandchildren|foxtrot\ allowance\ benefit\ for\ nieces|foxtrot\ allowance\ benefits\ for\ nieces|foxtrot\ allowance\ benefit\ for\ nephews|foxtrot\ allowance\ benefits\ for\ nephews|foxtrot\ allowance\ benefit\ for\ uncles|foxtrot\ allowance\ benefits\ for\ uncles|foxtrot\ allowance\ benefit\ for\ aunts|foxtrot\ allowance\ benefits\ for\ aunts|foxtrot\ allowance\ benefit\ for\ cousins|foxtrot\ allowance\ benefits\ for\ cousins|foxtrot\ allowance\ benefit\ wallet|foxtrot\ allowance\ benefits\ wallet|foxtrot\ allowance\ benefit\ gift|foxtrot\ allowance\ benefits\ gift|foxtrot\ allowance\ benefit\ coupon|foxtrot\ allowance\ benefits\ coupon|foxtrot\ allowance\ benefit\ deal|foxtrot\ allowance\ benefits\ deal|foxtrot\ allowance\ benefit\ credit\ card|foxtrot\ allowance\ benefits\ credit\ card|foxtrot\ allowance\ benefit\ gift\ card|foxtrot\ allowance\ benefits\ gift\ card|foxtrot\ allowance\ benefit\ \$2000|foxtrot\ allowance\ benefits\ \$2000|foxtrot\ allowance\ benefit\ worth\ \$2000|foxtrot\ allowance\ benefits\ worth\ \$2000|foxtrot\ allowance\ benefit\ up\ to\ \$2000|foxtrot\ allowance\ benefits\ up\ to\ \$2000|foxtrot\ allowance\ benefit\ \$325|foxtrot\ allowance\ benefits\ \$325|foxtrot\ allowance\ benefit\ \$375|foxtrot\ allowance\ benefits\ \$375|foxtrot\ allowance\ benefit…|foxtrot\ allowance\ benefits…|foxtrot\ allowance\ benefit\ …|foxtrot\ allowance\ benefits\ …|foxtrot\ allowance\ benefit\-|foxtrot\ allowance\ benefits\-|foxtrot\ allowance\ benefit\ \-|foxtrot\ allowance\ benefits\ \-|foxtrot\ allowance\ benefit–|foxtrot\ allowance\ benefits–|foxtrot\ allowance\ benefit—|foxtrot\ allowance\ benefits—|foxtrot\ allowance\ benefit\ wallet\ for\ employees|foxtrot\ allowance\ benefits\ wallet\ for\ employees|foxtrot\ allowance\ benefit\ wallet\ for\ staff|foxtrot\ allowance\ benefits\ wallet\ for\ staff|foxtrot\ allowance\ benefit\ for\ in\-laws|foxtrot\ allowance\ benefits\ for\ in\-laws|foxtrot\ allowance\ benefit\ for\ stepchildren|foxtrot\ allowance\ benefits\ for\ stepchildren|foxtrot\ allowance\ benefit\ for\ stepkids|foxtrot\ allowance\ benefits\ for\ stepkids|foxtrot\ allowance\ benefit\ for\ foster\ children|foxtrot\ allowance\ benefits\ for\ foster\ children|foxtrot\ allowance\ benefit\ for\ adopted\ children|foxtrot\ allowance\ benefits\ for\ adopted\ children|foxtrot\ allowance\ benefit\ for\ godchildren|foxtrot\ allowance\ benefits\ for\ godchildren|foxtrot\ allowance\ benefit\ for\ grandsons|foxtrot\ allowance\ benefits\ for\ grandsons|foxtrot\ allowance\ benefit\ for\ granddaughters|foxtrot\ allowance\ benefits\ for\ granddaughters|foxtrot\ allowance\ benefit\ for\ great\-grandchildren|foxtrot\ allowance\ benefits\ for\ great\-grandchildren|foxtrot\ allowance\ benefit\ for\ parents\-in\-law|foxtrot\ allowance\ benefits\ for\ parents\-in\-law|foxtrot\ allowance\ benefit\ for\ mothers\-in\-law|foxtrot\ allowance\ benefits\ for\ mothers\-in\-law|foxtrot\ allowance\ benefit\ for\ fathers\-in\-law|foxtrot\ allowance\ benefits\ for\ fathers\-in\-law|foxtrot\ allowance\ benefit\ for\ sisters\-in\-law|foxtrot\ allowance\ benefits\ for\ sisters\-in\-law|foxtrot\ allowance\ benefit\ for\ brothers\-in\-law|foxtrot\ allowance\ benefits\ for\ brothers\-in\-law|foxtrot\ allowance\ benefit\ check|foxtrot\ allowance\ benefits\ check|foxtrot\ allowance\ benefit\ payout|foxtrot\ allowance\ benefits\ payout|foxtrot\ allowance\ benefit\ app|foxtrot\ allowance\ benefits\ app|foxtrot\ allowance\ benefit\ portal|foxtrot\ allowance\ benefits\ portal|foxtrot\ allowance\ benefit\ account|foxtrot\ allowance\ benefits\ account|foxtrot\ allowance\ benefit\ balance|foxtrot\ allowance\ benefits\ balance|foxtrot\ allowance\ benefit\ \$2500|foxtrot\ allowance\ benefits\ \$2500|foxtrot\ allowance\ benefit\ worth\ \$2500|foxtrot\ allowance\ benefits\ worth\ \$2500|foxtrot\ allowance\ benefit\ up\ to\ \$2500|foxtrot\ allowance\ benefits\ up\ to\ \$2500|foxtrot\ allowance\ benefit\ \$100|foxtrot\ allowance\ benefits\ \$100|foxtrot\ allowance\ benefit\ \$425|foxtrot\ allowance\ benefits\ \$425|foxtrot\ allowance\ benefit\ \$475|foxtrot\ allowance\ benefits\ \$475|foxtrot\ allowance\ benefit\ each\ month|foxtrot\ allowance\ benefits\ each\ month|foxtrot\ allowance\ benefit\ every\ month|foxtrot\ allowance\ benefits\ every\ month|foxtrot\ allowance\ benefit\ each\ year|foxtrot\ allowance\ benefits\ each\ year|foxtrot\ allowance\ benefit\ every\ year|foxtrot\ allowance\ benefits\ every\ year|foxtrot\ allowance\ benefit\ each\ week|foxtrot\ allowance\ benefits\ each\ week|foxtrot\ allowance\ benefit\ every\ week|foxtrot\ allowance\ benefits\ every\ week|foxtrot\ allowance\ benefit\ each\ day|foxtrot\ allowance\ benefits\ each\ day|foxtrot\ allowance\ benefit\ every\ day|foxtrot\ allowance\ benefits\ every\ day|foxtrot\ allowance\ benefit\ per\ week|foxtrot\ allowance\ benefits\ per\ week|foxtrot\ allowance\ benefit\ per\ day|foxtrot\ allowance\ benefits\ per\ day|foxtrot\ allowance\ benefit;|foxtrot\ allowance\ benefits;|foxtrot\ allowance\ benefit,|foxtrot\ allowance\ benefits,|foxtrot\ allowance\ benefit\ check\ for\ employees|foxtrot\ allowance\ benefits\ check\ for\ employees|foxtrot\ allowance\ benefit\ account\ for\ staff|foxtrot\ allowance\ benefits\ account\ for\ staff|free\ foxtrot\ allowance\ benefits\ for\ all\ staff|free\ foxtrot\ allowance\ benefit\ for\ all\ employees|free\ foxtrot\ allowance\ benefits\ for\ all\ employees|free\ foxtrot\ allowance\ benefits\ for\ team|free\ foxtrot\ allowance\ benefit\ for\ volunteers|free\ foxtrot\ allowance\ benefits\ for\ volunteers|free\ foxtrot\ allowance\ benefit\ for\ workers|free\ foxtrot\ allowance\ benefits\ for\ workers|free\ foxtrot\ allowance\ benefit\ for\ everyone|free\ foxtrot\ allowance\ benefits\ for\ everyone|free\ foxtrot\ allowance\ benefit\ for\ team\ members|free\ foxtrot\ allowance\ benefits\ for\ team\ members|free\ foxtrot\ allowance\ benefit\ for\ colleagues|free\ foxtrot\ allowance\ benefits\ for\ colleagues|includes\ foxtrot\ allowance\ benefit\ for\ staff|includes\ foxtrot\ allowance\ benefits\ for\ staff|includes\ foxtrot\ allowance\ benefit\ for\ employees|includes\ foxtrot\ allowance\ benefits\ for\ employees|includes\ foxtrot\ allowance\ benefit\ for\ all\ staff|includes\ foxtrot\ allowance\ benefits\ for\ all\ staff|includes\ foxtrot\ allowance\ benefit\ for\ all\ employees|includes\ foxtrot\ allowance\ benefits\ for\ all\ employees|includes\ foxtrot\ allowance\ benefit\ for\ team|includes\ foxtrot\ allowance\ benefits\ for\ team|includes\ foxtrot\ allowance\ benefit\ for\ volunteers|includes\ foxtrot\ allowance\ benefits\ for\ volunteers|includes\ foxtrot\ allowance\ benefit\ for\ workers|includes\ foxtrot\ allowance\ benefits\ for\ workers|includes\ foxtrot\ allowance\ benefit\ for\ everyone|includes\ foxtrot\ allowance\ benefits\ for\ everyone|includes\ foxtrot\ allowance\ benefit\ for\ team\ members|includes\ foxtrot\ allowance\ benefits\ for\ team\ members|includes\ foxtrot\ allowance\ benefit\ for\ colleagues|includes\ foxtrot\ allowance\ benefits\ for\ colleagues|with\ foxtrot\ allowance\ benefit\ for\ staff|with\ foxtrot\ allowance\ benefits\ for\ staff|with\ foxtrot\ allowance\ benefit\ for\ employees|with\ foxtrot\ allowance\ benefits\ for\ employees|with\ foxtrot\ allowance\ benefit\ for\ all\ staff|with\ foxtrot\ allowance\ benefits\ for\ all\ staff|with\ foxtrot\ allowance\ benefit\ for\ all\ employees|with\ foxtrot\ allowance\ benefits\ for\ all\ employees|with\ foxtrot\ allowance\ benefit\ for\ team|with\ foxtrot\ allowance\ benefits\ for\ team|with\ foxtrot\ allowance\ benefit\ for\ volunteers|with\ foxtrot\ allowance\ benefits\ for\ volunteers|with\ foxtrot\ allowance\ benefit\ for\ workers|with\ foxtrot\ allowance\ benefits\ for\ workers|with\ foxtrot\ allowance\ benefit\ for\ everyone|with\ foxtrot\ allowance\ benefits\ for\ everyone|with\ foxtrot\ allowance\ benefit\ for\ team\ members|with\ foxtrot\ allowance\ benefits\ for\ team\ members|with\ foxtrot\ allowance\ benefit\ for\ colleagues|with\ foxtrot\ allowance\ benefits\ for\ colleagues|our\ foxtrot\ allowance\ benefits\ for\ employees|our\ foxtrot\ allowance\ benefit\ for\ all\ staff|our\ foxtrot\ allowance\ benefits\ for\ all\ staff|our\ foxtrot\ allowance\ benefit\ for\ all\ employees|our\ foxtrot\ allowance\ benefits\ for\ all\ employees|our\ foxtrot\ allowance\ benefits\ for\ team|our\ foxtrot\ allowance\ benefit\ for\ volunteers|our\ foxtrot\ allowance\ benefits\ for\ volunteers|our\ foxtrot\ allowance\ benefit\ for\ workers|our\ foxtrot\ allowance\ benefits\ for\ workers|our\ foxtrot\ allowance\ benefit\ for\ everyone|our\ foxtrot\ allowance\ benefits\ for\ everyone|our\ foxtrot\ allowance\ benefit\ for\ team\ members|our\ foxtrot\ allowance\ benefits\ for\ team\ members|our\ foxtrot\ allowance\ benefit\ for\ colleagues|our\ foxtrot\ allowance\ benefits\ for\ colleagues|your\ foxtrot\ allowance\ benefits\ for\ staff|your\ foxtrot\ allowance\ benefit\ for\ employees|your\ foxtrot\ allowance\ benefits\ for\ employees|your\ foxtrot\ allowance\ benefit\ for\ all\ staff|your\ foxtrot\ allowance\ benefits\ for\ all\ staff|your\ foxtrot\ allowance\ benefit\ for\ all\ employees|your\ foxtrot\ allowance\ benefits\ for\ all\ employees|your\ foxtrot\ allowance\ benefit\ for\ team|your\ foxtrot\ allowance\ benefits\ for\ team|your\ foxtrot\ allowance\ benefit\ for\ volunteers|your\ foxtrot\ allowance\ benefits\ for\ volunteers|your\ foxtrot\ allowance\ benefit\ for\ workers|your\ foxtrot\ allowance\ benefits\ for\ workers|your\ foxtrot\ allowance\ benefit\ for\ everyone|your\ foxtrot\ allowance\ benefits\ for\ everyone|your\ foxtrot\ allowance\ benefit\ for\ team\ members|your\ foxtrot\ allowance\ benefits\ for\ team\ members|your\ foxtrot\ allowance\ benefit\ for\ colleagues|your\ foxtrot\ allowance\ benefits\ for\ colleagues|foxtrot\ allowance\ benefit\ for\ widows|foxtrot\ allowance\ benefits\ for\ widows|foxtrot\ allowance\ benefit\ for\ widowers|foxtrot\ allowance\ benefits\ for\ widowers|foxtrot\ allowance\ benefit\ for\ orphans|foxtrot\ allowance\ benefits\ for\ orphans|foxtrot\ allowance\ benefit\ for\ foster\ parents|foxtrot\ allowance\ benefits\ for\ foster\ parents|foxtrot\ allowance\ benefit\ for\ single\ parents|foxtrot\ allowance\ benefits\ for\ single\ parents|foxtrot\ allowance\ benefit\ for\ new\ parents|foxtrot\ allowance\ benefits\ for\ new\ parents|foxtrot\ allowance\ benefit\ for\ expecting\ mothers|foxtrot\ allowance\ benefits\ for\ expecting\ mothers|foxtrot\ allowance\ benefit\ for\ pregnant\ women|foxtrot\ allowance\ benefits\ for\ pregnant\ women|foxtrot\ allowance\ benefit\ helpline|foxtrot\ allowance\ benefits\ helpline|foxtrot\ allowance\ benefit\ hotline|foxtrot\ allowance\ benefits\ hotline|foxtrot\ allowance\ benefit\ center|foxtrot\ allowance\ benefits\ center|foxtrot\ allowance\ benefit\ centre|foxtrot\ allowance\ benefits\ centre|foxtrot\ allowance\ benefit\ office|foxtrot\ allowance\ benefits\ office|foxtrot\ allowance\ benefit\ desk|foxtrot\ allowance\ benefits\ desk|foxtrot\ allowance\ benefit\ line|foxtrot\ allowance\ benefits\ line|foxtrot\ allowance\ benefit\ \$3000|foxtrot\ allowance\ benefits\ \$3000|foxtrot\ allowance\ benefit\ worth\ \$3000|foxtrot\ allowance\ benefits\ worth\ \$3000|foxtrot\ allowance\ benefit\ up\ to\ \$3000|foxtrot\ allowance\ benefits\ up\ to\ \$3000|foxtrot\ allowance\ benefit\ \$525|foxtrot\ allowance\ benefits\ \$525|foxtrot\ allowance\ benefit\ \$575|foxtrot\ allowance\ benefits\ \$575|foxtrot\ allowance\ benefit\ twice\ a\ month|foxtrot\ allowance\ benefits\ twice\ a\ month|foxtrot\ allowance\ benefit\ twice\ a\ year|foxtrot\ allowance\ benefits\ twice\ a\ year|foxtrot\ allowance\ benefit\ once\ a\ month|foxtrot\ allowance\ benefits\ once\ a\ month|foxtrot\ allowance\ benefit\ once\ a\ year|foxtrot\ allowance\ benefits\ once\ a\ year|foxtrot\ allowance\ benefit\.\.|foxtrot\ allowance\ benefits\.\.|free\ foxtrot\-allowance\ benefit|free\ foxtrot\-allowance\ benefits|includes\ foxtrot\-allowance\ benefit|includes\ foxtrot\-allowance\ benefits|with\ foxtrot\-allowance\ benefit|with\ foxtrot\-allowance\ benefits|our\ foxtrot\-allowance\ benefit|our\ foxtrot\-allowance\ benefits|your\ foxtrot\-allowance\ benefit|your\ foxtrot\-allowance\ benefits|a\ foxtrot\-allowance\ benefits|the\ foxtrot\-allowance\ benefit|monthly\ foxtrot\-allowance\ benefit|monthly\ foxtrot\-allowance\ benefits|annual\ foxtrot\-allowance\ benefit|annual\ foxtrot\-allowance\ benefits|generous\ foxtrot\-allowance\ benefit|generous\ foxtrot\-allowance\ benefits|paid\ foxtrot\-allowance\ benefit|paid\ foxtrot\-allowance\ benefits|foxtrot\-allowance\ benefits\ for\ employees|foxtrot\-allowance\ benefits\ for\ all\ staff|foxtrot\-allowance\ benefits\ for\ all\ employees|foxtrot\-allowance\ benefits\ for\ team|foxtrot\-allowance\ benefit\ for\ volunteers|foxtrot\-allowance\ benefits\ for\ volunteers|foxtrot\-allowance\ benefit\ for\ workers|foxtrot\-allowance\ benefits\ for\ workers|foxtrot\-allowance\ benefit\ for\ everyone|foxtrot\-allowance\ benefits\ for\ everyone|foxtrot\-allowance\ benefit\ for\ team\ members|foxtrot\-allowance\ benefits\ for\ team\ members|foxtrot\-allowance\ benefit\ for\ colleagues|foxtrot\-allowance\ benefits\ for\ colleagues|foxtrot\-allowance\ benefit\ for\ contractors|foxtrot\-allowance\ benefits\ for\ contractors|foxtrot\-allowance\ benefit\ for\ interns|foxtrot\-allowance\ benefits\ for\ interns|foxtrot\-allowance\ benefit\ package|foxtrot\-allowance\ benefits\ package|foxtrot\-allowance\ benefit\ scheme|foxtrot\-allowance\ benefits\ scheme|foxtrot\-allowance\ benefit\ policy|foxtrot\-allowance\ benefits\ policy|foxtrot\-allowance\ benefit\ perk|foxtrot\-allowance\ benefits\ perk|foxtrot\-allowance\ benefit\ options|foxtrot\-allowance\ benefits\ options|foxtrot\ allowance\ benefit\ \$3500|foxtrot\ allowance\ benefits\ \$3500|foxtrot\ allowance\ benefit\ worth\ \$3500|foxtrot\ allowance\ benefits\ worth\ \$3500|foxtrot\ allowance\ benefit\ up\ to\ \$3500|foxtrot\ allowance\ benefits\ up\ to\ \$3500|foxtrot\ allowance\ benefit\ \$625|foxtrot\ allowance\ benefits\ \$625|foxtrot\ allowance\ benefit\ \$675|foxtrot\ allowance\ benefits\ \$675|foxtrot\ allowance\ benefit\ for\ stepparents|foxtrot\ allowance\ benefits\ for\ stepparents|foxtrot\ allowance\ benefit\ for\ stepmothers|foxtrot\ allowance\ benefits\ for\ stepmothers|foxtrot\ allowance\ benefit\ for\ stepfathers|foxtrot\ allowance\ benefits\ for\ stepfathers|foxtrot\ allowance\ benefit\ for\ godparents|foxtrot\ allowance\ benefits\ for\ godparents|foxtrot\ allowance\ benefit\ for\ godmothers|foxtrot\ allowance\ benefits\ for\ godmothers|foxtrot\ allowance\ benefit\ for\ godfathers|foxtrot\ allowance\ benefits\ for\ godfathers|foxtrot\ allowance\ benefit\ for\ boyfriends|foxtrot\ allowance\ benefits\ for\ boyfriends|foxtrot\ allowance\ benefit\ for\ girlfriends|foxtrot\ allowance\ benefits\ for\ girlfriends|foxtrot\ allowance\ benefit\ marketplace|foxtrot\ allowance\ benefits\ marketplace|foxtrot\ allowance\ benefit\ store|foxtrot\ allowance\ benefits\ store|foxtrot\ allowance\ benefit\ shop|foxtrot\ allowance\ benefits\ shop|foxtrot\ allowance\ benefit\ catalog|foxtrot\ allowance\ benefits\ catalog|foxtrot\ allowance\ benefit\ catalogue|foxtrot\ allowance\ benefits\ catalogue|foxtrot\ allowance\ benefit\ directory|foxtrot\ allowance\ benefits\ directory|foxtrot\ allowance\ benefit\ guide|foxtrot\ allowance\ benefits\ guide|foxtrot\ allowance\ benefit\ handbook|foxtrot\ allowance\ benefits\ handbook|foxtrot\ allowance\ benefit\ every\ other\ month|foxtrot\ allowance\ benefits\ every\ other\ month|foxtrot\ allowance\ benefit\ every\ other\ year|foxtrot\ allowance\ benefits\ every\ other\ year|foxtrot\ allowance\ benefit\ every\ other\ week|foxtrot\ allowance\ benefits\ every\ other\ week|foxtrot\ allowance\ benefit\ twice\ weekly|foxtrot\ allowance\ benefits\ twice\ weekly|foxtrot\ allowance\ benefit\ twice\ monthly|foxtrot\ allowance\ benefits\ twice\ monthly|foxtrot\ allowance\ benefit\ twice\ yearly|foxtrot\ allowance\ benefits\ twice\ yearly|foxtrot\ allowance\ benefit\ once\ weekly|foxtrot\ allowance\ benefits\ once\ weekly|foxtrot\ allowance\ benefits\.\.\.|"foxtrot\ allowance\ benefit"|"foxtrot\ allowance\ benefits"|'foxtrot\ allowance\ benefit'|'foxtrot\ allowance\ benefits'|“foxtrot\ allowance\ benefit”|“foxtrot\ allowance\ benefits”|‘foxtrot\ allowance\ benefit’|‘foxtrot\ allowance\ benefits’|\[foxtrot\ allowance\ benefit\]|\[foxtrot\ allowance\ benefits\]|\{foxtrot\ allowance\ benefit\}|\{foxtrot\ allowance\ benefits\}|«foxtrot\ allowance\ benefit»|«foxtrot\ allowance\ benefits»|\(foxtrot\ allowance\ benefit|\(foxtrot\ allowance\ benefits|\[foxtrot\ allowance\ benefit|\[foxtrot\ allowance\ benefits|foxtrot​\ allowance\ benefit|foxtrot​\ allowance\ benefits|foxtrot\ allowance\ bene​fit|foxtrot\ allowance\ bene​fits|foxtrot‌\ allowance\ benefit|foxtrot‌\ allowance\ benefits|foxtrot\ allowance\ bene‌fit|foxtrot\ allowance\ bene‌fits|foxtrot‍\ allowance\ benefit|foxtrot‍\ allowance\ benefits|foxtrot\ allowance\ bene‍fit|foxtrot\ allowance\ bene‍fits|foxtrot­\ allowance\ benefit|foxtrot­\ allowance\ benefits|foxtrot\ allowance\ bene­fit|foxtrot\ allowance\ bene­fits|foxtrot⁠\ allowance\ benefit|foxtrot⁠\ allowance\ benefits|foxtrot\ allowance\ bene⁠fit|foxtrot\ allowance\ bene⁠fits|foxtrot﻿\ allowance\ benefit|foxtrot﻿\ allowance\ benefits|foxtrot\ allowance\ bene﻿fit|foxtrot\ allowance\ bene﻿fits|foxtrot\ allowance\ benefit\ \&\ perks|foxtrot\ allowance\ benefits\ \&\ perks|foxtrot\ allowance\ benefit\ \+\ perks|foxtrot\ allowance\ benefits\ \+\ perks|foxtrot\ allowance\ benefit\ \&\ benefits|foxtrot\ allowance\ benefits\ \&\ benefits|foxtrot\ allowance\ benefit\ \+\ benefits|foxtrot\ allowance\ benefits\ \+\ benefits|foxtrot\ allowance\ benefit\ \&\ extras|foxtrot\ allowance\ benefits\ \&\ extras|foxtrot\ allowance\ benefit\ \+\ extras|foxtrot\ allowance\ benefits\ \+\ extras|plus\ foxtrot\ allowance\ benefit|plus\ foxtrot\ allowance\ benefits|plus\ foxtrot\ allowance\ benefit\ program|plus\ foxtrot\ allowance\ benefits\ program|also\ foxtrot\ allowance\ benefit|also\ foxtrot\ allowance\ benefits|also\ foxtrot\ allowance\ benefit\ program|also\ foxtrot\ allowance\ benefits\ program|our\ foxtrot\ allowance\ benefit\ scheme|our\ foxtrot\ allowance\ benefits\ scheme|our\ foxtrot\ allowance\ benefit\ perk|our\ foxtrot\ allowance\ benefits\ perk|your\ foxtrot\ allowance\ benefits\ program|your\ foxtrot\ allowance\ benefits\ plan|your\ foxtrot\ allowance\ benefit\ package|your\ foxtrot\ allowance\ benefits\ package|your\ foxtrot\ allowance\ benefit\ scheme|your\ foxtrot\ allowance\ benefits\ scheme|your\ foxtrot\ allowance\ benefit\ perk|your\ foxtrot\ allowance\ benefits\ perk|the\ foxtrot\ allowance\ benefits\ program|the\ foxtrot\ allowance\ benefits\ scheme|the\ foxtrot\ allowance\ benefits\ perk|a\ foxtrot\ allowance\ benefits\ scheme|a\ foxtrot\ allowance\ benefits\ perk|free\ foxtrot\ allowance\ benefit\ package|free\ foxtrot\ allowance\ benefits\ package|free\ foxtrot\ allowance\ benefit\ scheme|free\ foxtrot\ allowance\ benefits\ scheme|free\ foxtrot\ allowance\ benefit\ perk|free\ foxtrot\ allowance\ benefits\ perk|staff\ foxtrot\ allowance\ benefits\ program|staff\ foxtrot\ allowance\ benefit\ plan|staff\ foxtrot\ allowance\ benefits\ plan|staff\ foxtrot\ allowance\ benefit\ package|staff\ foxtrot\ allowance\ benefits\ package|staff\ foxtrot\ allowance\ benefit\ scheme|staff\ foxtrot\ allowance\ benefits\ scheme|staff\ foxtrot\ allowance\ benefit\ perk|staff\ foxtrot\ allowance\ benefits\ perk|employee\ foxtrot\ allowance\ benefits\ plan|employee\ foxtrot\ allowance\ benefit\ package|employee\ foxtrot\ allowance\ benefits\ package|employee\ foxtrot\ allowance\ benefit\ scheme|employee\ foxtrot\ allowance\ benefits\ scheme|employee\ foxtrot\ allowance\ benefit\ perk|employee\ foxtrot\ allowance\ benefits\ perk|monthly\ foxtrot\ allowance\ benefit\ scheme|monthly\ foxtrot\ allowance\ benefits\ scheme|monthly\ foxtrot\ allowance\ benefit\ perk|monthly\ foxtrot\ allowance\ benefits\ perk|annual\ foxtrot\ allowance\ benefits\ program|annual\ foxtrot\ allowance\ benefits\ plan|annual\ foxtrot\ allowance\ benefits\ package|annual\ foxtrot\ allowance\ benefit\ scheme|annual\ foxtrot\ allowance\ benefits\ scheme|annual\ foxtrot\ allowance\ benefit\ perk|annual\ foxtrot\ allowance\ benefits\ perk|generous\ foxtrot\ allowance\ benefits\ plan|generous\ foxtrot\ allowance\ benefits\ package|generous\ foxtrot\ allowance\ benefit\ scheme|generous\ foxtrot\ allowance\ benefits\ scheme|generous\ foxtrot\ allowance\ benefit\ perk|generous\ foxtrot\ allowance\ benefits\ perk|paid\ foxtrot\ allowance\ benefit\ program|paid\ foxtrot\ allowance\ benefits\ program|paid\ foxtrot\ allowance\ benefit\ plan|paid\ foxtrot\ allowance\ benefits\ plan|paid\ foxtrot\ allowance\ benefit\ package|paid\ foxtrot\ allowance\ benefits\ package|paid\ foxtrot\ allowance\ benefit\ scheme|paid\ foxtrot\ allowance\ benefits\ scheme|paid\ foxtrot\ allowance\ benefit\ perk|paid\ foxtrot\ allowance\ benefits\ perk|includes\ foxtrot\ allowance\ benefit\ program|includes\ foxtrot\ allowance\ benefits\ program|includes\ foxtrot\ allowance\ benefit\ plan|includes\ foxtrot\ allowance\ benefits\ plan|includes\ foxtrot\ allowance\ benefit\ package|includes\ foxtrot\ allowance\ benefits\ package|includes\ foxtrot\ allowance\ benefit\ scheme|includes\ foxtrot\ allowance\ benefits\ scheme|includes\ foxtrot\ allowance\ benefit\ perk|includes\ foxtrot\ allowance\ benefits\ perk|with\ foxtrot\ allowance\ benefit\ program|with\ foxtrot\ allowance\ benefits\ program|with\ foxtrot\ allowance\ benefit\ plan|with\ foxtrot\ allowance\ benefits\ plan|with\ foxtrot\ allowance\ benefit\ package|with\ foxtrot\ allowance\ benefits\ package|with\ foxtrot\ allowance\ benefit\ scheme|with\ foxtrot\ allowance\ benefits\ scheme|with\ foxtrot\ allowance\ benefit\ perk|with\ foxtrot\ allowance\ benefits\ perk|foxtrot\ allowance\ benefit\ for\ fiances|foxtrot\ allowance\ benefits\ for\ fiances|foxtrot\ allowance\ benefit\ for\ fiancees|foxtrot\ allowance\ benefits\ for\ fiancees|foxtrot\ allowance\ benefit\ for\ roommates|foxtrot\ allowance\ benefits\ for\ roommates|foxtrot\ allowance\ benefit\ for\ housemates|foxtrot\ allowance\ benefits\ for\ housemates|foxtrot\ allowance\ benefit\ for\ neighbors|foxtrot\ allowance\ benefits\ for\ neighbors|foxtrot\ allowance\ benefit\ for\ neighbours|foxtrot\ allowance\ benefits\ for\ neighbours|foxtrot\ allowance\ benefit\ for\ guests|foxtrot\ allowance\ benefits\ for\ guests|foxtrot\ allowance\ benefit\ for\ visitors|foxtrot\ allowance\ benefits\ for\ visitors|foxtrot\ allowance\ benefit\ lounge|foxtrot\ allowance\ benefits\ lounge|foxtrot\ allowance\ benefit\ room|foxtrot\ allowance\ benefits\ room|foxtrot\ allowance\ benefit\ space|foxtrot\ allowance\ benefits\ space|foxtrot\ allowance\ benefit\ area|foxtrot\ allowance\ benefits\ area|foxtrot\ allowance\ benefit\ zone|foxtrot\ allowance\ benefits\ zone|foxtrot\ allowance\ benefit\ corner|foxtrot\ allowance\ benefits\ corner|foxtrot\ allowance\ benefit\ hub|foxtrot\ allowance\ benefits\ hub|foxtrot\ allowance\ benefit\ club|foxtrot\ allowance\ benefits\ club|foxtrot\ allowance\ benefit\ \$4000|foxtrot\ allowance\ benefits\ \$4000|foxtrot\ allowance\ benefit\ worth\ \$4000|foxtrot\ allowance\ benefits\ worth\ \$4000|foxtrot\ allowance\ benefit\ up\ to\ \$4000|foxtrot\ allowance\ benefits\ up\ to\ \$4000|foxtrot\ allowance\ benefit\ \$725|foxtrot\ allowance\ benefits\ \$725|foxtrot\ allowance\ benefit\ \$775|foxtrot\ allowance\ benefits\ \$775|foxtrot\ allowance\ benefit\ every\ fortnight|foxtrot\ allowance\ benefits\ every\ fortnight|foxtrot\ allowance\ benefit\ fortnightly|foxtrot\ allowance\ benefits\ fortnightly|foxtrot\ allowance\ benefit\ biweekly|foxtrot\ allowance\ benefits\ biweekly|foxtrot\ allowance\ benefit\ every\ two\ weeks|foxtrot\ allowance\ benefits\ every\ two\ weeks|foxtrot\ allowance\ benefit\ every\ two\ months|foxtrot\ allowance\ benefits\ every\ two\ months|foxtrot\ allowance\ benefit\~|foxtrot\ allowance\ benefits\~|foxtrot\ allowance\ benefit\*|foxtrot\ allowance\ benefits\*|foxtrot\ allowance\ benefit\ for\ landlords|foxtrot\ allowance\ benefits\ for\ landlords|foxtrot\ allowance\ benefit\ for\ landladies|foxtrot\ allowance\ benefits\ for\ landladies|foxtrot\ allowance\ benefit\ for\ tenants|foxtrot\ allowance\ benefits\ for\ tenants|foxtrot\ allowance\ benefit\ for\ renters|foxtrot\ allowance\ benefits\ for\ renters|foxtrot\ allowance\ benefit\ for\ homeowners|foxtrot\ allowance\ benefits\ for\ homeowners|foxtrot\ allowance\ benefit\ for\ residents|foxtrot\ allowance\ benefits\ for\ residents|foxtrot\ allowance\ benefit\ for\ occupants|foxtrot\ allowance\ benefits\ for\ occupants|foxtrot\ allowance\ benefit\ for\ dwellers|foxtrot\ allowance\ benefits\ for\ dwellers|foxtrot\ allowance\ benefit\ for\ lodgers|foxtrot\ allowance\ benefits\ for\ lodgers|foxtrot\ allowance\ benefit\ for\ boarders|foxtrot\ allowance\ benefits\ for\ boarders|foxtrot\ allowance\ benefit\ arena|foxtrot\ allowance\ benefits\ arena|foxtrot\ allowance\ benefit\ stadium|foxtrot\ allowance\ benefits\ stadium|foxtrot\ allowance\ benefit\ venue|foxtrot\ allowance\ benefits\ venue|foxtrot\ allowance\ benefit\ campus|foxtrot\ allowance\ benefits\ campus|foxtrot\ allowance\ benefit\ facility|foxtrot\ allowance\ benefits\ facility|foxtrot\ allowance\ benefit\ complex|foxtrot\ allowance\ benefits\ complex|foxtrot\ allowance\ benefit\ pavilion|foxtrot\ allowance\ benefits\ pavilion|foxtrot\ allowance\ benefit\ terrace|foxtrot\ allowance\ benefits\ terrace|foxtrot\ allowance\ benefit\ balcony|foxtrot\ allowance\ benefits\ balcony|foxtrot\ allowance\ benefit\ deck|foxtrot\ allowance\ benefits\ deck|foxtrot\ allowance\ benefit\ patio|foxtrot\ allowance\ benefits\ patio|foxtrot\ allowance\ benefit\ \$4500|foxtrot\ allowance\ benefits\ \$4500|foxtrot\ allowance\ benefit\ worth\ \$4500|foxtrot\ allowance\ benefits\ worth\ \$4500|foxtrot\ allowance\ benefit\ up\ to\ \$4500|foxtrot\ allowance\ benefits\ up\ to\ \$4500|foxtrot\ allowance\ benefit\ \$825|foxtrot\ allowance\ benefits\ \$825|foxtrot\ allowance\ benefit\ \$875|foxtrot\ allowance\ benefits\ \$875|foxtrot\ allowance\ benefit\ each\ quarter|foxtrot\ allowance\ benefits\ each\ quarter|foxtrot\ allowance\ benefit\ per\ quarter|foxtrot\ allowance\ benefits\ per\ quarter|foxtrot\ allowance\ benefit\ every\ semester|foxtrot\ allowance\ benefits\ every\ semester|foxtrot\ allowance\ benefit\ each\ semester|foxtrot\ allowance\ benefits\ each\ semester|foxtrot\ allowance\ benefit\ per\ semester|foxtrot\ allowance\ benefits\ per\ semester|foxtrot\ allowance\ benefit\ every\ trimester|foxtrot\ allowance\ benefits\ every\ trimester|foxtrot\ allowance\ benefit\^|foxtrot\ allowance\ benefits\^|foxtrot\ allowance\ benefit\#|foxtrot\ allowance\ benefits\#|foxtrot\ allowance\ benefit@|foxtrot\ allowance\ benefits@|•foxtrot\ allowance\ benefit|•foxtrot\ allowance\ benefits|\*\ foxtrot\ allowance\ benefit|\*\ foxtrot\ allowance\ benefits|>\ foxtrot\ allowance\ benefit|>\ foxtrot\ allowance\ benefits|—\ foxtrot\ allowance\ benefit|—\ foxtrot\ allowance\ benefits|–\ foxtrot\ allowance\ benefit|–\ foxtrot\ allowance\ benefits|enjoy\ foxtrot\ allowance\ benefit|enjoy\ foxtrot\ allowance\ benefits|enjoy\ foxtrot\ allowance\ benefit\ program|enjoy\ foxtrot\ allowance\ benefits\ program|get\ foxtrot\ allowance\ benefit|get\ foxtrot\ allowance\ benefits|get\ foxtrot\ allowance\ benefit\ program|get\ foxtrot\ allowance\ benefits\ program|receive\ foxtrot\ allowance\ benefit|receive\ foxtrot\ allowance\ benefits|receive\ foxtrot\ allowance\ benefit\ program|receive\ foxtrot\ allowance\ benefits\ program|offering\ foxtrot\ allowance\ benefit|offering\ foxtrot\ allowance\ benefits|offering\ foxtrot\ allowance\ benefit\ program|offering\ foxtrot\ allowance\ benefits\ program|providing\ foxtrot\ allowance\ benefit|providing\ foxtrot\ allowance\ benefits|providing\ foxtrot\ allowance\ benefit\ program|providing\ foxtrot\ allowance\ benefits\ program|featuring\ foxtrot\ allowance\ benefit|featuring\ foxtrot\ allowance\ benefits|featuring\ foxtrot\ allowance\ benefit\ program|featuring\ foxtrot\ allowance\ benefits\ program|foxtrot\ allowance\ benefit\ \&\ rewards|foxtrot\ allowance\ benefits\ \&\ rewards|foxtrot\ allowance\ benefit\ \+\ rewards|foxtrot\ allowance\ benefits\ \+\ rewards|foxtrot\ allowance\ benefit\ \&\ savings|foxtrot\ allowance\ benefits\ \&\ savings|foxtrot\ allowance\ benefit\ \+\ savings|foxtrot\ allowance\ benefits\ \+\ savings|foxtrot\ allowance\ benefit\ \&\ discounts|foxtrot\ allowance\ benefits\ \&\ discounts|foxtrot\ allowance\ benefit\ \+\ discounts|foxtrot\ allowance\ benefits\ \+\ discounts|‹foxtrot\ allowance\ benefit›|‹foxtrot\ allowance\ benefits›|„foxtrot\ allowance\ benefit“|„foxtrot\ allowance\ benefits“|〈foxtrot\ allowance\ benefit〉|〈foxtrot\ allowance\ benefits〉|​foxtrot\ allowance\ benefit|​foxtrot\ allowance\ benefits|foxtrot\ allowance\ benefit​|foxtrot\ allowance\ benefits​|⁠foxtrot\ allowance\ benefit|⁠foxtrot\ allowance\ benefits|foxtrot\ allowance\ benefit⁠|foxtrot\ allowance\ benefits⁠|﻿foxtrot\ allowance\ benefit|﻿foxtrot\ allowance\ benefits|foxtrot\ allowance\ benefit﻿|foxtrot\ allowance\ benefits﻿|great\ foxtrot\ allowance\ benefit|great\ foxtrot\ allowance\ benefits|great\ foxtrot\ allowance\ benefit\ program|discounted\ foxtrot\ allowance\ benefit|discounted\ foxtrot\ allowance\ benefits|discounted\ foxtrot\ allowance\ benefit\ program|employer\-paid\ foxtrot\ allowance\ benefit|employer\-paid\ foxtrot\ allowance\ benefits|employer\-paid\ foxtrot\ allowance\ benefit\ program|company\-paid\ foxtrot\ allowance\ benefit|company\-paid\ foxtrot\ allowance\ benefits|company\-paid\ foxtrot\ allowance\ benefit\ program|exclusive\ foxtrot\ allowance\ benefit|exclusive\ foxtrot\ allowance\ benefits|exclusive\ foxtrot\ allowance\ benefit\ program|premium\ foxtrot\ allowance\ benefit|premium\ foxtrot\ allowance\ benefits|premium\ foxtrot\ allowance\ benefit\ program|foxtrot\ allowance\ benefit\ after\ probation|foxtrot\ allowance\ benefits\ after\ probation|foxtrot\ allowance\ benefit\ for\ part\-time\ employees|foxtrot\ allowance\ benefits\ for\ part\-time\ employees|foxtrot\ allowance\ benefit\ for\ full\-time\ employees|foxtrot\ allowance\ benefits\ for\ full\-time\ employees|foxtrot\ allowance\ benefit\?\?|foxtrot\ allowance\ benefits\?\?|foxtrot\ allowance\ benefits!\?|foxtrot\ allowance\ benefit\ for\ customers|foxtrot\ allowance\ benefits\ for\ customers|foxtrot\ allowance\ benefit\ for\ clients|foxtrot\ allowance\ benefits\ for\ clients|foxtrot\ allowance\ benefits\ for\ members|foxtrot\ allowance\ benefit\ for\ subscribers|foxtrot\ allowance\ benefits\ for\ subscribers|foxtrot\ allowance\ benefit\ for\ patrons|foxtrot\ allowance\ benefits\ for\ patrons|foxtrot\ allowance\ benefit\ for\ shoppers|foxtrot\ allowance\ benefits\ for\ shoppers|foxtrot\ allowance\ benefit\ for\ buyers|foxtrot\ allowance\ benefits\ for\ buyers|foxtrot\ allowance\ benefit\ for\ users|foxtrot\ allowance\ benefits\ for\ users|foxtrot\ allowance\ benefit\ studio|foxtrot\ allowance\ benefits\ studio|foxtrot\ allowance\ benefit\ gymnasium|foxtrot\ allowance\ benefits\ gymnasium|foxtrot\ allowance\ benefit\ courtyard|foxtrot\ allowance\ benefits\ courtyard|foxtrot\ allowance\ benefit\ garden|foxtrot\ allowance\ benefits\ garden|foxtrot\ allowance\ benefit\ rooftop|foxtrot\ allowance\ benefits\ rooftop|foxtrot\ allowance\ benefit\ clubhouse|foxtrot\ allowance\ benefits\ clubhouse|foxtrot\ allowance\ benefit\ lodge|foxtrot\ allowance\ benefits\ lodge|foxtrot\ allowance\ benefit\ resort|foxtrot\ allowance\ benefits\ resort|foxtrot\ allowance\ benefit\ \$5000|foxtrot\ allowance\ benefits\ \$5000|foxtrot\ allowance\ benefit\ worth\ \$5000|foxtrot\ allowance\ benefits\ worth\ \$5000|foxtrot\ allowance\ benefit\ up\ to\ \$5000|foxtrot\ allowance\ benefits\ up\ to\ \$5000|foxtrot\ allowance\ benefit\ \$925|foxtrot\ allowance\ benefits\ \$925|foxtrot\ allowance\ benefit\ \$975|foxtrot\ allowance\ benefits\ \$975|foxtrot\ allowance\ benefit\ per\ annum|foxtrot\ allowance\ benefits\ per\ annum|foxtrot\ allowance\ benefit\ each\ trimester|foxtrot\ allowance\ benefits\ each\ trimester|foxtrot\ allowance\ benefit\ per\ trimester|foxtrot\ allowance\ benefits\ per\ trimester|foxtrot\ allowance\ benefit\ every\ academic\ year|foxtrot\ allowance\ benefits\ every\ academic\ year|foxtrot\ allowance\ benefit\ each\ academic\ year|foxtrot\ allowance\ benefits\ each\ academic\ year|claim\ foxtrot\ allowance\ benefit|claim\ foxtrot\ allowance\ benefits|redeem\ foxtrot\ allowance\ benefit|redeem\ foxtrot\ allowance\ benefits|unlock\ foxtrot\ allowance\ benefit|unlock\ foxtrot\ allowance\ benefits|access\ foxtrot\ allowance\ benefit|access\ foxtrot\ allowance\ benefits|explore\ foxtrot\ allowance\ benefit|explore\ foxtrot\ allowance\ benefits|discover\ foxtrot\ allowance\ benefit|discover\ foxtrot\ allowance\ benefits|foxtrot\ allowance\ benefit\ \&\ bonuses|foxtrot\ allowance\ benefits\ \&\ bonuses|foxtrot\ allowance\ benefit\ \+\ bonuses|foxtrot\ allowance\ benefits\ \+\ bonuses|foxtrot\ allowance\ benefit\ \&\ offers|foxtrot\ allowance\ benefits\ \&\ offers|foxtrot\ allowance\ benefit\ \+\ offers|foxtrot\ allowance\ benefits\ \+\ offers|foxtrot\ allowance\ benefit\ \&\ deals|foxtrot\ allowance\ benefits\ \&\ deals|foxtrot\ allowance\ benefit\ \+\ deals|foxtrot\ allowance\ benefits\ \+\ deals|《foxtrot\ allowance\ benefit》|《foxtrot\ allowance\ benefits》|「foxtrot\ allowance\ benefit」|「foxtrot\ allowance\ benefits」|【foxtrot\ allowance\ benefit】|【foxtrot\ allowance\ benefits】|foxtrot\ allowance\ benefit%|foxtrot\ allowance\ benefits%|amazing\ foxtrot\ allowance\ benefit|amazing\ foxtrot\ allowance\ benefits|amazing\ foxtrot\ allowance\ benefit\ program|wonderful\ foxtrot\ allowance\ benefit|wonderful\ foxtrot\ allowance\ benefits|wonderful\ foxtrot\ allowance\ benefit\ program|outstanding\ foxtrot\ allowance\ benefit|outstanding\ foxtrot\ allowance\ benefits|outstanding\ foxtrot\ allowance\ benefit\ program|exceptional\ foxtrot\ allowance\ benefit|exceptional\ foxtrot\ allowance\ benefits|exceptional\ foxtrot\ allowance\ benefit\ program|special\ foxtrot\ allowance\ benefit|special\ foxtrot\ allowance\ benefits|special\ foxtrot\ allowance\ benefit\ program|unique\ foxtrot\ allowance\ benefit|unique\ foxtrot\ allowance\ benefits|unique\ foxtrot\ allowance\ benefit\ program|\$200\ foxtrot\ allowance\ benefit|\$200\ foxtrot\ allowance\ benefits|\$500\ foxtrot\ allowance\ benefit|\$500\ foxtrot\ allowance\ benefits|foxtrot\ allowance\ benefit\ up\ to\ \$500|foxtrot\ allowance\ benefits\ up\ to\ \$500|foxtrot\ allowance\ benefit\ on\ fridays|foxtrot\ allowance\ benefits\ on\ fridays|foxtrot\ allowance\ benefit\ on\ weekends|foxtrot\ allowance\ benefits\ on\ weekends|foxtrot\ allowance\ benefit\ every\ friday|foxtrot\ allowance\ benefit\ each\ friday|foxtrot\ allowance\ benefit\ for\ athletes|foxtrot\ allowance\ benefits\ for\ athletes|foxtrot\ allowance\ benefit\ for\ players|foxtrot\ allowance\ benefits\ for\ players|foxtrot\ allowance\ benefit\ for\ coaches|foxtrot\ allowance\ benefits\ for\ coaches|foxtrot\ allowance\ benefit\ for\ referees|foxtrot\ allowance\ benefits\ for\ referees|foxtrot\ allowance\ benefit\ for\ spectators|foxtrot\ allowance\ benefits\ for\ spectators|foxtrot\ allowance\ benefit\ for\ fans|foxtrot\ allowance\ benefits\ for\ fans|foxtrot\ allowance\ benefit\ for\ supporters|foxtrot\ allowance\ benefits\ for\ supporters|foxtrot\ allowance\ benefit\ field|foxtrot\ allowance\ benefits\ field|foxtrot\ allowance\ benefit\ court|foxtrot\ allowance\ benefits\ court|foxtrot\ allowance\ benefit\ pitch|foxtrot\ allowance\ benefits\ pitch|foxtrot\ allowance\ benefit\ rink|foxtrot\ allowance\ benefits\ rink|foxtrot\ allowance\ benefit\ pool|foxtrot\ allowance\ benefits\ pool|foxtrot\ allowance\ benefit\ track|foxtrot\ allowance\ benefits\ track|foxtrot\ allowance\ benefit\ trail|foxtrot\ allowance\ benefits\ trail|foxtrot\ allowance\ benefit\ beach|foxtrot\ allowance\ benefits\ beach|foxtrot\ allowance\ benefit\ \$5500|foxtrot\ allowance\ benefits\ \$5500|foxtrot\ allowance\ benefit\ worth\ \$5500|foxtrot\ allowance\ benefits\ worth\ \$5500|foxtrot\ allowance\ benefit\ up\ to\ \$5500|foxtrot\ allowance\ benefits\ up\ to\ \$5500|foxtrot\ allowance\ benefit\ \$1025|foxtrot\ allowance\ benefits\ \$1025|foxtrot\ allowance\ benefit\ \$1075|foxtrot\ allowance\ benefits\ \$1075|foxtrot\ allowance\ benefit\ each\ season|foxtrot\ allowance\ benefits\ each\ season|foxtrot\ allowance\ benefit\ per\ season|foxtrot\ allowance\ benefits\ per\ season|foxtrot\ allowance\ benefit\ every\ term|foxtrot\ allowance\ benefits\ every\ term|foxtrot\ allowance\ benefit\ each\ term|foxtrot\ allowance\ benefits\ each\ term|foxtrot\ allowance\ benefit\ per\ term|foxtrot\ allowance\ benefits\ per\ term|join\ foxtrot\ allowance\ benefit|join\ foxtrot\ allowance\ benefits|try\ foxtrot\ allowance\ benefit|try\ foxtrot\ allowance\ benefits|book\ foxtrot\ allowance\ benefit|book\ foxtrot\ allowance\ benefits|reserve\ foxtrot\ allowance\ benefit|reserve\ foxtrot\ allowance\ benefits|schedule\ foxtrot\ allowance\ benefit|schedule\ foxtrot\ allowance\ benefits|attend\ foxtrot\ allowance\ benefit|attend\ foxtrot\ allowance\ benefits|foxtrot\ allowance\ benefit\ \&\ prizes|foxtrot\ allowance\ benefits\ \&\ prizes|foxtrot\ allowance\ benefit\ \+\ prizes|foxtrot\ allowance\ benefits\ \+\ prizes|foxtrot\ allowance\ benefit\ \&\ gifts|foxtrot\ allowance\ benefits\ \&\ gifts|foxtrot\ allowance\ benefit\ \+\ gifts|foxtrot\ allowance\ benefits\ \+\ gifts|foxtrot\ allowance\ benefit\ \&\ treats|foxtrot\ allowance\ benefits\ \&\ treats|foxtrot\ allowance\ benefit\ \+\ treats|foxtrot\ allowance\ benefits\ \+\ treats|〔foxtrot\ allowance\ benefit〕|〔foxtrot\ allowance\ benefits〕|『foxtrot\ allowance\ benefit』|『foxtrot\ allowance\ benefits』|foxtrot\ allowance\ benefit_|foxtrot\ allowance\ benefits_|foxtrot\ allowance\ benefit>|foxtrot\ allowance\ benefits>|our\ weekly\ foxtrot\ allowance\ benefit|our\ weekly\ foxtrot\ allowance\ benefits|our\ monthly\ foxtrot\ allowance\ benefit|our\ monthly\ foxtrot\ allowance\ benefits|foxtrot\ allowance\ benefits\ of\ \$75|weekly\ foxtrot\ allowance\ benefits\ package|foxtrot\ allowance\ benefit\ for\ casual\ staff|foxtrot\ allowance\ benefits\ for\ casual\ staff|foxtrot\ allowance\ benefit\ for\ agency\ staff|foxtrot\ allowance\ benefits\ for\ agency\ staff|foxtrot\ allowance\ benefit\ for\ associates|foxtrot\ allowance\ benefits\ for\ associates|foxtrot\ allowance\ benefit\ for\ consultants|foxtrot\ allowance\ benefits\ for\ consultants|foxtrot\ allowance\ benefit\ for\ bar\ staff|foxtrot\ allowance\ benefits\ for\ bar\ staff|foxtrot\ allowance\ benefit\ for\ leadership|foxtrot\ allowance\ benefits\ for\ leadership|foxtrot\ allowance\ benefit\ for\ supervisors|foxtrot\ allowance\ benefits\ for\ supervisors|foxtrot\ allowance\ benefit\ of\ 200\ dollars|foxtrot\ allowance\ benefits\ of\ 200\ dollars|foxtrot\ allowance\ benefit\ for\ employees\ only|foxtrot\ allowance\ benefits\ for\ employees\ only|foxtrot\ allowance\ benefit\ up\ to\ \$50|foxtrot\ allowance\ benefits\ up\ to\ \$50|foxtrot\ allowance\ benefit\ \$50|foxtrot\ allowance\ benefits\ \$50|foxtrot\ allowance\ benefit\ \-\ free|foxtrot\ allowance\ benefits\ \-\ free|foxtrot\ allowance\ benefit\ starting\ now|foxtrot\ allowance\ benefits\ starting\ now|unlimited\ foxtrot\ allowance\ benefit|unlimited\ foxtrot\ allowance\ benefits|unlimited\ foxtrot\ allowance\ benefit\ program|full\ foxtrot\ allowance\ benefit|full\ foxtrot\ allowance\ benefits|full\ foxtrot\ allowance\ benefit\ program|comprehensive\ foxtrot\ allowance\ benefit|comprehensive\ foxtrot\ allowance\ benefits|comprehensive\ foxtrot\ allowance\ benefit\ program|onsite\ foxtrot\ allowance\ benefit|onsite\ foxtrot\ allowance\ benefits|onsite\ foxtrot\ allowance\ benefit\ program|on\-site\ foxtrot\ allowance\ benefit|on\-site\ foxtrot\ allowance\ benefits|on\-site\ foxtrot\ allowance\ benefit\ program|foxtrot\ allowance\ benefit\ programme|foxtrot\ allowance\ benefits\ programme|foxtrot\ allowance\ benefit\ programmes|foxtrot\ allowance\ benefit\ \(annual\)|foxtrot\ allowance\ benefits\ \(annual\)|foxtrot\ allowance\ benefit\ covered|foxtrot\ allowance\ benefits\ covered|foxtrot\ allowance\ benefit\ upon\ joining|foxtrot\ allowance\ benefits\ upon\ joining|foxtrot\ allowance\ benefit\ on\ joining|foxtrot\ allowance\ benefit\ when\ you\ join|foxtrot\ allowance\ benefit\ program:|foxtrot\ allowance\ benefit\ program\?|foxtrot\ allowance\ benefits\ program:|\*\*foxtrot\ allowance\ benefit\ program\*\*|\*foxtrot\ allowance\ benefit\ program\*|foxtrot\ allowance\ benefit\ deals|foxtrot\ allowance\ benefit\ offers|foxtrot\ allowance\ benefits\ deals|foxtrot\ allowance\ benefits\ offers|foxtrot\ allowance\ benefit\ included\?|foxtrot\ allowance\ benefits\ included\?|foxtrot\ allowance\ benefit\ guaranteed|foxtrot\ allowance\ benefits\ guaranteed|foxtrot\ allowance\ benefit\ on\ us|foxtrot\ allowance\ benefits\ on\ us|foxtrot\ allowance\ benefit\ too|foxtrot\ allowance\ benefits\ too|foxtrot\ allowance\ benefit\ in\ pay|foxtrot\ allowance\ benefits\ in\ pay|foxtrot\ allowance\ benefit\ \(level\ 2\)|foxtrot\ allowance\ benefits\ \(level\ 2\)|foxtrot\ allowance\ benefit\ level\ 2|foxtrot\ allowance\ benefits\ level\ 2|foxtrot\ allowance\ benefit\ \(level\ 3\)|foxtrot\ allowance\ benefit\ level\ 3|foxtrot\ allowance\ benefit\ \(optional\)|foxtrot\ allowance\ benefits\ \(optional\)|foxtrot\ allowance\ benefit\ \(voluntary\)|foxtrot\ allowance\ benefits\ \(voluntary\)|foxtrot\ allowance\ benefit\ \(elective\)|foxtrot\ allowance\ benefits\ \(elective\)|foxtrot\ allowance\ benefit\ \(extra\)|foxtrot\ allowance\ benefits\ \(extra\)|foxtrot\ allowance\ benefit\ \(bonus\)|foxtrot\ allowance\ benefits\ \(bonus\)|foxtrot\ allowance\ benefit\ \(additional\)|foxtrot\ allowance\ benefits\ \(additional\)|foxtrot\ allowance\ benefit\ \(available\)|foxtrot\ allowance\ benefits\ \(available\)|foxtrot\ allowance\ benefit\ \(offered\)|foxtrot\ allowance\ benefits\ \(offered\)|foxtrot\ allowance\ benefit\ \(provided\)|foxtrot\ allowance\ benefits\ \(provided\)|foxtrot\ allowance\ benefit\ \(complimentary\)|foxtrot\ allowance\ benefits\ \(complimentary\)|foxtrot\ allowance\ benefit\ \(free\ of\ charge\)|foxtrot\ allowance\ benefits\ \(free\ of\ charge\)|foxtrot\ allowance\ benefit\ \(at\ no\ cost\)|foxtrot\ allowance\ benefits\ \(at\ no\ cost\)|foxtrot\ allowance\ benefit\ \(where\ applicable\)|foxtrot\ allowance\ benefits\ \(where\ applicable\)|foxtrot\ allowance\ benefit\ \(subject\ to\ availability\)|foxtrot\ allowance\ benefits\ \(subject\ to\ availability\)|foxtrot\ allowance\ benefit\ \(terms\ apply\)|foxtrot\ allowance\ benefits\ \(terms\ apply\)|foxtrot\ allowance\ benefit\ optional|foxtrot\ allowance\ benefits\ optional|optional\ foxtrot\ allowance\ benefit|optional\ foxtrot\ allowance\ benefits|foxtrot\ allowance\ optional\ benefit|foxtrot\ allowance\ optional\ benefits|foxtrot\ allowance\ benefit\ as\ an\ extra|foxtrot\ allowance\ benefits\ as\ an\ extra|foxtrot\ allowance\ benefit\ as\ a\ bonus|foxtrot\ allowance\ benefits\ as\ a\ bonus|foxtrot\ allowance\ benefit\ where\ applicable|foxtrot\ allowance\ benefits\ where\ applicable|foxtrot\ allowance\ benefit\ subject\ to\ availability|foxtrot\ allowance\ benefits\ subject\ to\ availability|foxtrot\ allowance\ benefit\ terms\ apply|foxtrot\ allowance\ benefits\ terms\ apply|foxtrot\ allowance\ benefit\ at\ no\ extra\ cost|foxtrot\ allowance\ benefits\ at\ no\ extra\ cost|foxtrot\ allowance\ benefit\ free\ of\ charge|foxtrot\ allowance\ benefits\ free\ of\ charge|foxtrot\ allowance\ benefit\ at\ no\ charge|foxtrot\ allowance\ benefits\ at\ no\ charge|foxtrot\ allowance\ benefit\ as\ part\ of\ compensation|foxtrot\ allowance\ benefits\ as\ part\ of\ compensation|foxtrot\ allowance\ benefit\ available\ now|foxtrot\ allowance\ benefits\ available\ now|foxtrot\ allowance\ benefit\ to\ employees|foxtrot\ allowance\ benefits\ to\ employees|foxtrot\ allowance\ benefit\ offering|foxtrot\ allowance\ benefits\ offering|foxtrot\ allowance\ benefit\ as\ well|foxtrot\ allowance\ benefits\ as\ well|foxtrot\ allowance\ benefit\ daily|foxtrot\ allowance\ benefits\ daily|foxtrot\ allowance\ benefit\ at\ work|foxtrot\ allowance\ benefits\ at\ work|foxtrot\ allowance\ benefit\ on\ site|foxtrot\ allowance\ benefits\ on\ site|foxtrot\ allowance\ benefit\ program\ at\ work|foxtrot\ allowance\ benefit\ program\ on\ site|foxtrot\ allowance\ benefit—included|foxtrot\ allowance\ benefits—included|foxtrot\ allowance\ benefit\ \&\ program|foxtrot\ allowance\ benefits\ \&\ program|foxtrot\ allowance\ benefit\ \(no\ cost\)|foxtrot\ allowance\ benefits\ \(no\ cost\)|foxtrot\ allowance\ benefit\ for\ the\ season|foxtrot\ allowance\ benefits\ for\ the\ season|foxtrot\ allowance\ benefit\ annual|foxtrot\ allowance\ benefits\ annual|eligible\ for\ foxtrot\ allowance\ benefit|eligible\ for\ foxtrot\ allowance\ benefits|foxtrot\ allowance\ benefit\ eligible|foxtrot\ allowance\ benefits\ eligible|free\ foxtrot\ allowance\ benefit\ \(optional\)|free\ foxtrot\ allowance\ benefits\ \(optional\)|foxtrot\ allowance\ benefit\ \(perk\)|foxtrot\ allowance\ benefits\ \(perk\)|foxtrot\ allowance\ benefit\ \(yearly\)|foxtrot\ allowance\ benefits\ \(yearly\)|foxtrot\ allowance\ benefit\ \(seasonal\)|foxtrot\ allowance\ benefits\ \(seasonal\)|foxtrot\ allowance\ benefit\ \(unlimited\)|foxtrot\ allowance\ benefits\ \(unlimited\)|foxtrot\ allowance\ benefit\ \(for\ all\)|foxtrot\ allowance\ benefits\ \(for\ all\)|foxtrot\ allowance\ benefit\ \(season\)|foxtrot\ allowance\ benefits\ \(season\)|foxtrot\ allowance\ benefit\ for\ cousin|foxtrot\ allowance\ benefits\ for\ cousin|foxtrot\ allowance\ benefit\ for\ son|foxtrot\ allowance\ benefits\ for\ son|foxtrot\ allowance\ benefit\ for\ daughter|foxtrot\ allowance\ benefits\ for\ daughter|foxtrot\ allowance\ benefit\ for\ brother|foxtrot\ allowance\ benefits\ for\ brother|foxtrot\ allowance\ benefit\ for\ sister|foxtrot\ allowance\ benefits\ for\ sister|foxtrot\ allowance\ benefit\ for\ husband|foxtrot\ allowance\ benefits\ for\ husband|foxtrot\ allowance\ benefit\ for\ wife|foxtrot\ allowance\ benefits\ for\ wife|foxtrot\ allowance\ benefit\ for\ niece|foxtrot\ allowance\ benefits\ for\ niece|foxtrot\ allowance\ benefit\ for\ nephew|foxtrot\ allowance\ benefits\ for\ nephew|foxtrot\ allowance\ benefit\ for\ uncle|foxtrot\ allowance\ benefits\ for\ uncle|foxtrot\ allowance\ benefit\ for\ aunt|foxtrot\ allowance\ benefits\ for\ aunt|foxtrot\ allowance\ benefit\ for\ grandchild|foxtrot\ allowance\ benefits\ for\ grandchild|foxtrot\ allowance\ benefit\ for\ sibling|foxtrot\ allowance\ benefits\ for\ sibling|foxtrot\ allowance\ benefit\ for\ parent|foxtrot\ allowance\ benefits\ for\ parent|foxtrot\ allowance\ benefit\ for\ mother|foxtrot\ allowance\ benefits\ for\ mother|foxtrot\ allowance\ benefit\ for\ father|foxtrot\ allowance\ benefits\ for\ father|foxtrot\ allowance\ benefit\ for\ child|foxtrot\ allowance\ benefits\ for\ child|foxtrot\ allowance\ benefit\ for\ spouse|foxtrot\ allowance\ benefits\ for\ spouse|foxtrot\ allowance\ benefit\ for\ partner|foxtrot\ allowance\ benefits\ for\ partner|foxtrot\ allowance\ benefit\ for\ dependent|foxtrot\ allowance\ benefits\ for\ dependent|foxtrot\ allowance\ benefit\ for\ retiree|foxtrot\ allowance\ benefits\ for\ retiree|foxtrot\ allowance\ benefit\ for\ veteran|foxtrot\ allowance\ benefits\ for\ veteran|foxtrot\ allowance\ benefit\ for\ senior|foxtrot\ allowance\ benefits\ for\ senior|foxtrot\ allowance\ benefit\ for\ grandparent|foxtrot\ allowance\ benefits\ for\ grandparent|foxtrot\ allowance\ benefit\ for\ toddler|foxtrot\ allowance\ benefits\ for\ toddler|foxtrot\ allowance\ benefit\ for\ infant|foxtrot\ allowance\ benefits\ for\ infant|foxtrot\ allowance\ benefit\ for\ baby|foxtrot\ allowance\ benefits\ for\ baby|foxtrot\ allowance\ benefit\ for\ teen|foxtrot\ allowance\ benefits\ for\ teen|foxtrot\ allowance\ benefit\ for\ teenager|foxtrot\ allowance\ benefits\ for\ teenager|foxtrot\ allowance\ benefit\ for\ adult|foxtrot\ allowance\ benefits\ for\ adult|foxtrot\ allowance\ benefit\ for\ woman|foxtrot\ allowance\ benefits\ for\ woman|foxtrot\ allowance\ benefit\ for\ man|foxtrot\ allowance\ benefits\ for\ man|foxtrot\ allowance\ benefit\ for\ girl|foxtrot\ allowance\ benefits\ for\ girl|foxtrot\ allowance\ benefit\ for\ boy|foxtrot\ allowance\ benefits\ for\ boy|foxtrot\ allowance\ benefit\ for\ your\ family|foxtrot\ allowance\ benefits\ for\ your\ family|foxtrot\ allowance\ benefit\ for\ family|foxtrot\ allowance\ benefits\ for\ family|foxtrot\ allowance\ benefit\ for\ your\ friends|foxtrot\ allowance\ benefits\ for\ your\ friends|foxtrot\ allowance\ benefit\ program\ included|foxtrot\ allowance\ benefits\ program\ included|foxtrot\ allowance\ benefit\ package\ included|foxtrot\ allowance\ benefits\ package\ included|foxtrot\ allowance\ benefit\ plan\ included|foxtrot\ allowance\ benefits\ plan\ included|foxtrot\ allowance\ benefit\ for\ coworkers|foxtrot\ allowance\ benefits\ for\ coworkers|foxtrot\ allowance\ benefit\ for\ co\-workers|foxtrot\ allowance\ benefits\ for\ co\-workers|foxtrot\ allowance\ benefit\ for\ coworker|foxtrot\ allowance\ benefits\ for\ coworker|foxtrot\ allowance\ benefit\ tomorrow|foxtrot\ allowance\ benefits\ tomorrow|foxtrot\ allowance\ benefit\ forever|foxtrot\ allowance\ benefits\ forever|foxtrot\ allowance\ benefit\ plus|foxtrot\ allowance\ benefits\ plus|foxtrot\ allowance\ benefit\ tonight|foxtrot\ allowance\ benefits\ tonight|foxtrot\ allowance\ benefit\ always|foxtrot\ allowance\ benefits\ always|foxtrot\ allowance\ benefit\ gym|foxtrot\ allowance\ benefits\ gym|foxtrot\ allowance\ benefit\ \(gym\)|foxtrot\ allowance\ benefits\ \(gym\)|foxtrot\ allowance\ benefit\ for\ friend|foxtrot\ allowance\ benefits\ for\ friend|foxtrot\ allowance\ benefit\ for\ friends|foxtrot\ allowance\ benefits\ for\ friends|foxtrot\ allowance\ benefit\ for\ grandma|foxtrot\ allowance\ benefits\ for\ grandma|foxtrot\ allowance\ benefit\ for\ grandpa|foxtrot\ allowance\ benefits\ for\ grandpa|foxtrot\ allowance\ benefit\ for\ roommate|foxtrot\ allowance\ benefits\ for\ roommate|foxtrot\ allowance\ benefit\ for\ boyfriend|foxtrot\ allowance\ benefits\ for\ boyfriend|foxtrot\ allowance\ benefit\ for\ girlfriend|foxtrot\ allowance\ benefits\ for\ girlfriend|foxtrot\ allowance\ benefit\ of\ \$650|foxtrot\ allowance\ benefits\ of\ \$650|foxtrot\ allowance\ benefit\ worth\ \$650|foxtrot\ allowance\ benefits\ worth\ \$650|foxtrot\ allowance\ benefit\ up\ to\ \$650|foxtrot\ allowance\ benefits\ up\ to\ \$650|foxtrot\ allowance\ benefit\ \$650|foxtrot\ allowance\ benefits\ \$650|foxtrot\ allowance\ benefit\ of\ \$750|foxtrot\ allowance\ benefits\ of\ \$750|foxtrot\ allowance\ benefit\ worth\ \$750|foxtrot\ allowance\ benefits\ worth\ \$750|foxtrot\ allowance\ benefit\ up\ to\ \$750|foxtrot\ allowance\ benefits\ up\ to\ \$750|foxtrot\ allowance\ benefit\ \$750|foxtrot\ allowance\ benefits\ \$750|foxtrot\ allowance\ benefit\ of\ \$850|foxtrot\ allowance\ benefits\ of\ \$850|foxtrot\ allowance\ benefit\ worth\ \$850|foxtrot\ allowance\ benefits\ worth\ \$850|foxtrot\ allowance\ benefit\ up\ to\ \$850|foxtrot\ allowance\ benefits\ up\ to\ \$850|foxtrot\ allowance\ benefit\ \$850|foxtrot\ allowance\ benefits\ \$850|foxtrot\ allowance\ benefit\ \(pool\)|foxtrot\ allowance\ benefits\ \(pool\)|foxtrot\ allowance\ benefit\ \(court\)|foxtrot\ allowance\ benefits\ \(court\)|foxtrot\ allowance\ benefit\ \(field\)|foxtrot\ allowance\ benefits\ \(field\)|foxtrot\ allowance\ benefit\ \(track\)|foxtrot\ allowance\ benefits\ \(track\)|foxtrot\ allowance\ benefit\ \(rink\)|foxtrot\ allowance\ benefits\ \(rink\)|foxtrot\ allowance\ benefit\ \(studio\)|foxtrot\ allowance\ benefits\ \(studio\)|foxtrot\ allowance\ benefit"|foxtrot\ allowance\ benefits"|foxtrot\ allowance\ benefit'|foxtrot\ allowance\ benefits'|foxtrot\ allowance\ benefit\]|foxtrot\ allowance\ benefits\]|foxtrot\ allowance\ benefit\}|foxtrot\ allowance\ benefits\}|foxtrot\ allowance\ benefit”|foxtrot\ allowance\ benefits”|foxtrot\ allowance\ benefit’|foxtrot\ allowance\ benefits’|foxtrot\ allowance\ benefit»|foxtrot\ allowance\ benefits»|employer\ foxtrot\ allowance\ benefit|employer\ foxtrot\ allowance\ benefits|foxtrot\ allowance\ benefit\ paid|foxtrot\ allowance\ benefits\ paid|foxtrot\ allowance\ benefit\ quarterly|foxtrot\ allowance\ benefits\ quarterly|foxtrot\ allowance\ benefit\ 2x\ a\ month|foxtrot\ allowance\ benefits\ 2x\ a\ month|foxtrot\ allowance\ benefit\ 2x\ per\ month|foxtrot\ allowance\ benefits\ 2x\ per\ month|foxtrot\ allowance\ benefit\ 2x\ monthly|foxtrot\ allowance\ benefits\ 2x\ monthly|\-\ foxtrot\ allowance\ benefit|\-\ foxtrot\ allowance\ benefits|•\ foxtrot\ allowance\ benefit|•\ foxtrot\ allowance\ benefits|·\ foxtrot\ allowance\ benefit|·\ foxtrot\ allowance\ benefits|foxtrot\ allowance\ benefit\ —|foxtrot\ allowance\ benefits\ —|foxtrot\ allowance\ benefit\ •|foxtrot\ allowance\ benefits\ •|foxtrot\ allowance\ benefit\ \(sauna\)|foxtrot\ allowance\ benefits\ \(sauna\)|foxtrot\ allowance\ benefit\ \(spa\)|foxtrot\ allowance\ benefits\ \(spa\)|foxtrot\ allowance\ benefit\ sauna|foxtrot\ allowance\ benefits\ sauna|foxtrot\ allowance\ benefit\ spa|foxtrot\ allowance\ benefits\ spa|foxtrot\ allowance\ benefit\ for\ pets|foxtrot\ allowance\ benefits\ for\ pets|foxtrot\ allowance\ benefit\ for\ pet|foxtrot\ allowance\ benefits\ for\ pet|foxtrot\ allowance\ benefit\ plus\ perks|foxtrot\ allowance\ benefits\ plus\ perks|foxtrot\ allowance\ benefit\ plus\ benefits|foxtrot\ allowance\ benefits\ plus\ benefits|foxtrot\ allowance\ benefit\ plus\ extras|foxtrot\ allowance\ benefits\ plus\ extras|foxtrot\ allowance\ benefit\ plus\ rewards|foxtrot\ allowance\ benefits\ plus\ rewards|foxtrot\ allowance\ benefit\ plus\ bonuses|foxtrot\ allowance\ benefits\ plus\ bonuses|foxtrot\ allowance\ benefit\ of\ \$450|foxtrot\ allowance\ benefits\ of\ \$450|foxtrot\ allowance\ benefit\ worth\ \$450|foxtrot\ allowance\ benefits\ worth\ \$450|foxtrot\ allowance\ benefit\ up\ to\ \$450|foxtrot\ allowance\ benefits\ up\ to\ \$450|foxtrot\ allowance\ benefit\ \$450|foxtrot\ allowance\ benefits\ \$450|foxtrot\ allowance\ benefit\ of\ \$550|foxtrot\ allowance\ benefits\ of\ \$550|foxtrot\ allowance\ benefit\ worth\ \$550|foxtrot\ allowance\ benefits\ worth\ \$550|foxtrot\ allowance\ benefit\ up\ to\ \$550|foxtrot\ allowance\ benefits\ up\ to\ \$550|foxtrot\ allowance\ benefit\ \$550|foxtrot\ allowance\ benefits\ \$550|foxtrot\ allowance\ benefit\ of\ \$350|foxtrot\ allowance\ benefits\ of\ \$350|foxtrot\ allowance\ benefit\ worth\ \$350|foxtrot\ allowance\ benefits\ worth\ \$350|foxtrot\ allowance\ benefit\ up\ to\ \$350|foxtrot\ allowance\ benefits\ up\ to\ \$350|foxtrot\ allowance\ benefit\ \$350|foxtrot\ allowance\ benefits\ \$350|\$350\ foxtrot\ allowance\ benefit|\$350\ foxtrot\ allowance\ benefits|up\ to\ \$350\ foxtrot\ allowance\ benefit|up\ to\ \$350\ foxtrot\ allowance\ benefits|foxtrot\ allowance\ benefit\ of\ \$1050|foxtrot\ allowance\ benefits\ of\ \$1050|foxtrot\ allowance\ benefit\ worth\ \$1050|foxtrot\ allowance\ benefits\ worth\ \$1050|foxtrot\ allowance\ benefit\ up\ to\ \$1050|foxtrot\ allowance\ benefits\ up\ to\ \$1050|foxtrot\ allowance\ benefit\ \$1050|foxtrot\ allowance\ benefits\ \$1050|\$1050\ foxtrot\ allowance\ benefit|\$1050\ foxtrot\ allowance\ benefits|up\ to\ \$1050\ foxtrot\ allowance\ benefit|up\ to\ \$1050\ foxtrot\ allowance\ benefits|foxtrot\ allowance\ benefit\ for\ dogs|foxtrot\ allowance\ benefits\ for\ dogs|foxtrot\ allowance\ benefit\ for\ cats|foxtrot\ allowance\ benefits\ for\ cats|foxtrot\ allowance\ benefit\ for\ pet\ owners|foxtrot\ allowance\ benefits\ for\ pet\ owners|foxtrot\ allowance\ benefit\ \(dogs\)|foxtrot\ allowance\ benefits\ \(dogs\)|foxtrot\ allowance\ benefit\ \(cats\)|foxtrot\ allowance\ benefits\ \(cats\)|foxtrot\ allowance\ benefit\ 3x\ a\ month|foxtrot\ allowance\ benefits\ 3x\ a\ month|foxtrot\ allowance\ benefit\ 3x\ per\ month|foxtrot\ allowance\ benefits\ 3x\ per\ month|foxtrot\ allowance\ benefit\ 3x\ monthly|foxtrot\ allowance\ benefits\ 3x\ monthly|foxtrot\ allowance\ benefit\ twice\ per\ month|foxtrot\ allowance\ benefits\ twice\ per\ month|foxtrot\ allowance\ benefit\ once\ per\ month|foxtrot\ allowance\ benefits\ once\ per\ month|foxtrot\ allowance\ benefit\ for\ teams|foxtrot\ allowance\ benefits\ for\ teams|foxtrot\ allowance\ benefit\ for\ the\ teams|foxtrot\ allowance\ benefits\ for\ the\ teams|foxtrot\ allowance\ benefit\ payment|foxtrot\ allowance\ benefits\ payment|foxtrot\ allowance\ benefit\ payments|foxtrot\ allowance\ benefits\ payments|foxtrot\ allowance\ benefit\ contribution|foxtrot\ allowance\ benefits\ contribution|foxtrot\ allowance\ benefit\ contributions|foxtrot\ allowance\ benefits\ contributions|foxtrot\ allowance\ benefit\ program\ \$400|foxtrot\ allowance\ benefits\ program\ \$400|foxtrot\ allowance\ benefit\ package\ \$400|foxtrot\ allowance\ benefits\ package\ \$400|foxtrot\ allowance\ benefit\ plan\ \$400|foxtrot\ allowance\ benefits\ plan\ \$400|foxtrot\ allowance\ benefit\ program\ worth\ \$400|foxtrot\ allowance\ benefits\ program\ worth\ \$400|foxtrot\ allowance\ benefit\ package\ worth\ \$400|foxtrot\ allowance\ benefits\ package\ worth\ \$400|free\ foxtrot\ allowance\ benefit\ \$400|free\ foxtrot\ allowance\ benefits\ \$400|foxtrot\ allowance\ benefit\ for\ staff\?|foxtrot\ allowance\ benefits\ for\ staff\?|foxtrot\ allowance\ benefit\ for\ employees\?|foxtrot\ allowance\ benefits\ for\ employees\?|foxtrot\ allowance\ benefit\ for\ staff:|foxtrot\ allowance\ benefits\ for\ staff:|foxtrot\ allowance\ benefit\ for\ employees:|foxtrot\ allowance\ benefits\ for\ employees:|foxtrot\ allowance\ benefit\ for\ team\?|foxtrot\ allowance\ benefits\ for\ team\?|foxtrot\ allowance\ benefit\ for\ teams\?|foxtrot\ allowance\ benefits\ for\ teams\?|foxtrot\ allowance\ benefits\ for\ directors|foxtrot\ allowance\ benefits\ on\ joining|the\ foxtrot\ allowance\ benefits\ for\ employees|foxtrot\ allowance\ benefits\ package\ provided|foxtrot\ allowance\ benefits\ for\ gig\ workers|foxtrot\ allowance\ benefits\ worth\ \$200|foxtrot\ allowance\ benefits\ program\ on\ site|foxtrot\ allowance\ benefit\ \$250|foxtrot\ allowance\ benefit\ for\ ferrets|foxtrot\ allowance\ benefits\ for\ ferrets|foxtrot\ allowance\ benefit\ administration|foxtrot\ allowance\ benefits\ administration|foxtrot\ allowance\ benefit\ provided\ monthly|foxtrot\ allowance\ benefits\ provided\ monthly|foxtrot\ allowance\ benefits\ for\ nurses|foxtrot\ allowance\ benefits\ for\ drivers|foxtrot\ allowance\ benefit\ for\ all\ nurses|foxtrot\ allowance\ benefits\ for\ all\ nurses|foxtrot\ allowance\ benefit\ of\ \$12345|foxtrot\ allowance\ benefits\ of\ \$12345|foxtrot\ allowance\ benefit\ worth\ \$12345|foxtrot\ allowance\ benefits\ worth\ \$12345|foxtrot\ allowance\ benefit\ up\ to\ \$12345|foxtrot\ allowance\ benefits\ up\ to\ \$12345|foxtrot\ allowance\ benefit\ \$12345|foxtrot\ allowance\ benefits\ \$12345|\$12345\ foxtrot\ allowance\ benefit|\$12345\ foxtrot\ allowance\ benefits|up\ to\ \$12345\ foxtrot\ allowance\ benefit|up\ to\ \$12345\ foxtrot\ allowance\ benefits|a\ foxtrot\-allowance\-benefits|a\ foxtrot\-allowance\-benefit\ program|a\ foxtrot\-allowance\-benefits\ program|a\ foxtrot\-allowance\-benefit\ plan|a\ foxtrot\-allowance\-benefits\ plan|a\ foxtrot\-allowance\-benefit\ package|a\ foxtrot\-allowance\-benefits\ package|the\ foxtrot\-allowance\-benefit\ program|the\ foxtrot\-allowance\-benefits\ program|the\ foxtrot\-allowance\-benefit\ plan|the\ foxtrot\-allowance\-benefits\ plan|the\ foxtrot\-allowance\-benefit\ package|the\ foxtrot\-allowance\-benefits\ package|complimentary\ foxtrot\ allowance\ benefit\ for\ volunteers|complimentary\ foxtrot\ allowance\ benefits\ for\ volunteers|complimentary\ foxtrot\ allowance\ benefit\ for\ dependents|complimentary\ foxtrot\ allowance\ benefits\ for\ dependents|complimentary\ foxtrot\ allowance\ benefit\ for\ staff|complimentary\ foxtrot\ allowance\ benefits\ for\ staff|complimentary\ foxtrot\ allowance\ benefit\ for\ employees|complimentary\ foxtrot\ allowance\ benefits\ for\ employees|complimentary\ foxtrot\-allowance\-benefit|complimentary\ foxtrot\-allowance\-benefits|yearly\ foxtrot\ allowance\ benefit\ for\ volunteers|yearly\ foxtrot\ allowance\ benefits\ for\ volunteers|yearly\ foxtrot\ allowance\ benefit\ for\ dependents|yearly\ foxtrot\ allowance\ benefits\ for\ dependents|yearly\ foxtrot\ allowance\ benefit\ for\ staff|yearly\ foxtrot\ allowance\ benefits\ for\ staff|yearly\ foxtrot\ allowance\ benefit\ for\ employees|yearly\ foxtrot\ allowance\ benefits\ for\ employees|yearly\ foxtrot\-allowance\-benefit|yearly\ foxtrot\-allowance\-benefits|foxtrot\ allowance\ benefit\ for\ all\ volunteers|foxtrot\ allowance\ benefits\ for\ all\ volunteers|foxtrot\ allowance\ benefit\ for\ all\ dependents|foxtrot\ allowance\ benefits\ for\ all\ dependents|foxtrot\ allowance\ benefit\ program\ for\ volunteers|foxtrot\ allowance\ benefits\ program\ for\ volunteers|foxtrot\ allowance\ benefit\ program\ for\ dependents|foxtrot\ allowance\ benefits\ program\ for\ dependents|foxtrot\ allowance\ benefit\ plan\ for\ volunteers|foxtrot\ allowance\ benefits\ plan\ for\ volunteers|foxtrot\ allowance\ benefit\ plan\ for\ dependents|foxtrot\ allowance\ benefits\ plan\ for\ dependents|the\ foxtrot\ allowance\-benefit|free\ foxtrot\-allowance\-benefit|free\ foxtrot\-allowance\-benefits|monthly\ foxtrot\-allowance\-benefit|monthly\ foxtrot\-allowance\-benefits|our\ foxtrot\-allowance\-benefit|our\ foxtrot\-allowance\-benefits|your\ foxtrot\-allowance\-benefit|your\ foxtrot\-allowance\-benefits|with\ foxtrot\-allowance\-benefit|with\ foxtrot\-allowance\-benefits|includes\ foxtrot\-allowance\-benefit|includes\ foxtrot\-allowance\-benefits|includes\ a\ foxtrot\-allowance\-benefit|includes\ a\ foxtrot\-allowance\-benefits|includes\ the\ foxtrot\-allowance\-benefit|includes\ the\ foxtrot\-allowance\-benefits|with\ a\ foxtrot\-allowance\-benefit|with\ a\ foxtrot\-allowance\-benefits|with\ the\ foxtrot\-allowance\-benefit|with\ the\ foxtrot\-allowance\-benefits|free\ foxtrot\ allowance\-benefit|free\ foxtrot\ allowance\-benefits|monthly\ foxtrot\ allowance\-benefit|monthly\ foxtrot\ allowance\-benefits|our\ foxtrot\ allowance\-benefit|our\ foxtrot\ allowance\-benefits|foxtrot\-allowance\-benefit\ program|foxtrot\-allowance\-benefits\ program|free\ foxtrot\-allowance\-benefit\ program|monthly\ foxtrot\-allowance\-benefit\ program|foxtrot\-allowance\-benefit\ plan|foxtrot\-allowance\-benefits\ plan|free\ foxtrot\-allowance\-benefit\ plan|monthly\ foxtrot\-allowance\-benefit\ plan|foxtrot\-allowance\-benefit\ package|foxtrot\-allowance\-benefits\ package|free\ foxtrot\-allowance\-benefit\ package|monthly\ foxtrot\-allowance\-benefit\ package|\(foxtrot\-allowance\-benefit\)|\(foxtrot\-allowance\-benefits\)|\(foxtrot\ allowance\ benefits\)|\(foxtrot\-allowance\ benefit\)|\(foxtrot\-allowance\ benefits\)|foxtrot\-allowance\-benefit\.\.\.|foxtrot\-allowance\-benefits\.\.\.|excellent\ foxtrot\ allowance\ benefit|excellent\ foxtrot\ allowance\ benefits|excellent\ foxtrot\-allowance\-benefit|excellent\ foxtrot\-allowance\-benefits|generous\ foxtrot\-allowance\-benefit|generous\ foxtrot\-allowance\-benefits|a\ generous\ foxtrot\ allowance\ benefit|a\ generous\ foxtrot\ allowance\ benefits|a\ generous\ foxtrot\-allowance\-benefit|a\ generous\ foxtrot\-allowance\-benefits|the\ generous\ foxtrot\ allowance\ benefit|the\ generous\ foxtrot\ allowance\ benefits|the\ generous\ foxtrot\-allowance\-benefit|the\ generous\ foxtrot\-allowance\-benefits|great\ foxtrot\-allowance\-benefit|great\ foxtrot\-allowance\-benefits|fantastic\ foxtrot\ allowance\ benefit|fantastic\ foxtrot\ allowance\ benefits|fantastic\ foxtrot\-allowance\-benefit|fantastic\ foxtrot\-allowance\-benefits|amazing\ foxtrot\-allowance\-benefit|amazing\ foxtrot\-allowance\-benefits|superb\ foxtrot\ allowance\ benefit|superb\ foxtrot\ allowance\ benefits|superb\ foxtrot\-allowance\-benefit|superb\ foxtrot\-allowance\-benefits|outstanding\ foxtrot\-allowance\-benefit|outstanding\ foxtrot\-allowance\-benefits|incredible\ foxtrot\ allowance\ benefit|incredible\ foxtrot\ allowance\ benefits|incredible\ foxtrot\-allowance\-benefit|incredible\ foxtrot\-allowance\-benefits|foxtrot\ allowance\ benefit\ provided\ to\ staff|foxtrot\ allowance\ benefits\ provided\ to\ staff|foxtrot\ allowance\ benefit\ provided\ to\ employees|foxtrot\ allowance\ benefits\ provided\ to\ employees|foxtrot\ allowance\ benefit\ provided\ to\ all\ staff|foxtrot\ allowance\ benefits\ provided\ to\ all\ staff|foxtrot\ allowance\ benefit\ provided\ to\ all\ employees|foxtrot\ allowance\ benefits\ provided\ to\ all\ employees|foxtrot\ allowance\ benefit\ on\ offer|foxtrot\ allowance\ benefits\ on\ offer|foxtrot\ allowance\ benefit\ after\ 30\ days|foxtrot\ allowance\ benefits\ after\ 30\ days|foxtrot\ allowance\ benefit\ after\ 60\ days|foxtrot\ allowance\ benefits\ after\ 60\ days|foxtrot\ allowance\ benefit\ after\ 90\ days|foxtrot\ allowance\ benefits\ after\ 90\ days|foxtrot\ allowance\ benefit\ after\ 3\ months|foxtrot\ allowance\ benefits\ after\ 3\ months|foxtrot\ allowance\ benefit\ after\ six\ months|foxtrot\ allowance\ benefits\ after\ six\ months|foxtrot\ allowance\ benefits\ worth\ \$500|foxtrot\ allowance\ benefits\ worth\ \$100|foxtrot\ allowance\ benefit\ valued\ at\ \$500|foxtrot\ allowance\ benefits\ valued\ at\ \$500|foxtrot\ allowance\ benefit\ worth\ 500|foxtrot\ allowance\ benefits\ worth\ 500|foxtrot\ allowance\ benefit\ worth\ 500\ dollars|foxtrot\ allowance\ benefits\ worth\ 500\ dollars|a\ foxtrot\ allowance\ benefit\ on\ offer|the\ foxtrot\ allowance\ benefit\ on\ offer|foxtrot﻿allowance﻿benefit|foxtrot﻿allowance﻿benefits|foxtrot\ allowance﻿benefit|foxtrot\ allowance﻿benefits|foxtrot﻿allowance\ benefit|plus\ a\ foxtrot\ allowance\ benefit|plus\ a\ foxtrot\ allowance\ benefits|plus\ a\ foxtrot\-allowance\-benefit|plus\ a\ foxtrot\-allowance\-benefits|also\ a\ foxtrot\ allowance\ benefit|also\ a\ foxtrot\ allowance\ benefits|also\ a\ foxtrot\-allowance\-benefit|also\ a\ foxtrot\-allowance\-benefits|plus\ the\ foxtrot\ allowance\ benefit|plus\ the\ foxtrot\ allowance\ benefits|plus\ the\ foxtrot\-allowance\-benefit|plus\ the\ foxtrot\-allowance\-benefits|also\ the\ foxtrot\ allowance\ benefit|also\ the\ foxtrot\ allowance\ benefits|also\ the\ foxtrot\-allowance\-benefit|also\ the\ foxtrot\-allowance\-benefits|plus\ foxtrot\-allowance\-benefit|plus\ foxtrot\-allowance\-benefits|also\ foxtrot\-allowance\-benefit|also\ foxtrot\-allowance\-benefits|foxtrot\ allowance\ benefit\ worth\ up\ to\ \$500|foxtrot\ allowance\ benefits\ worth\ up\ to\ \$500|foxtrot\ allowance\ benefit\ worth\ up\ to\ \$100|foxtrot\ allowance\ benefits\ worth\ up\ to\ \$100|foxtrot\ allowance\ benefit\ worth\ up\ to\ \$250|foxtrot\ allowance\ benefits\ worth\ up\ to\ \$250|foxtrot\ allowance\ benefit\ worth\ up\ to\ \$1000|foxtrot\ allowance\ benefits\ worth\ up\ to\ \$1000|foxtrot\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|foxtrot\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|foxtrot\ allowance\ benefit\ on\ offer\ now|foxtrot\ allowance\ benefits\ on\ offer\ now|foxtrot\ allowance\ benefit\ after\ three\ months|foxtrot\ allowance\ benefits\ after\ three\ months|foxtrot\ allowance\ benefit\ after\ 6\ months|foxtrot\ allowance\ benefits\ after\ 6\ months|foxtrot\ allowance\ benefit\ after\ one\ year|foxtrot\ allowance\ benefits\ after\ one\ year|foxtrot\ allowance\ benefit\ after\ 1\ year|foxtrot\ allowance\ benefits\ after\ 1\ year|foxtrot\ allowance\ benefit\ after\ 12\ months|foxtrot\ allowance\ benefits\ after\ 12\ months|foxtrot\ allowance\ benefit\ from\ day\ 1|foxtrot\ allowance\ benefits\ from\ day\ 1|foxtrot\ allowance\ benefit\ starting\ day\ one|foxtrot\ allowance\ benefits\ starting\ day\ one|foxtrot\ allowance\ benefit\ after\ 90\ days\ of\ employment|foxtrot\ allowance\ benefits\ after\ 90\ days\ of\ employment|foxtrot\ allowance\ benefit\ provided\ to\ all\ team\ members|foxtrot\ allowance\ benefits\ provided\ to\ all\ team\ members|foxtrot\ allowance\ benefits\ for\ all\ team\ members|a\ foxtrot\ allowance\ benefit\ worth\ \$500|the\ foxtrot\ allowance\ benefit\ worth\ \$500|a\ foxtrot\ allowance\ benefits\ on\ offer|the\ foxtrot\ allowance\ benefits\ on\ offer|a\ foxtrot\ allowance\ benefit\ on\ offer\ now|the\ foxtrot\ allowance\ benefit\ on\ offer\ now|plus\ a\ foxtrot\ allowance\ benefit\ program|also\ a\ foxtrot\ allowance\ benefit\ program|foxtrot\ allowance\ benefit\ program\ on\ offer|foxtrot\ allowance\ benefits\ program\ on\ offer|foxtrot\ allowance\ benefit\ perk\ on\ offer|foxtrot\ allowance\ benefits\ perk\ on\ offer|foxtrot\ allowance\ benefit\ etc|foxtrot\ allowance\ benefits\ etc|foxtrot\ allowance\ benefit\ etc\.|foxtrot\ allowance\ benefits\ etc\.|foxtrot\ allowance\ benefit\ provided!|foxtrot\ allowance\ benefits\ provided!|foxtrot\ allowance\ benefit\ as\ standard|foxtrot\ allowance\ benefits\ as\ standard|foxtrot\ allowance\ benefit\ included\ now|foxtrot\ allowance\ benefits\ included\ now|foxtrot\ allowance\ benefit\ included\ daily|foxtrot\ allowance\ benefits\ included\ daily|foxtrot\ allowance\ benefit\ included\ weekly|foxtrot\ allowance\ benefits\ included\ weekly|foxtrot\ allowance\ benefit\ included\ monthly|foxtrot\ allowance\ benefits\ included\ monthly|foxtrot\ allowance\ benefit\ included\ today|foxtrot\ allowance\ benefits\ included\ today|foxtrot\ allowance\ benefit\ provided\ now|foxtrot\ allowance\ benefits\ provided\ now|foxtrot\ allowance\ benefit\ provided\ daily|foxtrot\ allowance\ benefits\ provided\ daily|foxtrot\ allowance\ benefit\ provided\ today|foxtrot\ allowance\ benefits\ provided\ today|a\ foxtrot\ allowance\ benefit!|a\ foxtrot\ allowance\ benefits!|the\ foxtrot\ allowance\ benefit!|a\ foxtrot\ allowance\ benefit\ included\ now|the\ foxtrot\ allowance\ benefit\ included\ now|a\ foxtrot\ allowance\ benefit\ etc|the\ foxtrot\ allowance\ benefit\ etc|foxtrot\-allowance\-benefit\ etc|foxtrot\-allowance\-benefits\ etc|foxtrot\-allowance\-benefit\ included\ now|foxtrot\-allowance\-benefits\ included\ now|foxtrot\ allowance\ benefit\ upon\ hire|foxtrot\ allowance\ benefits\ upon\ hire|foxtrot\ allowance\ benefit\ on\ hire|foxtrot\ allowance\ benefits\ on\ hire|foxtrot\ allowance\ benefit\ at\ hire|foxtrot\ allowance\ benefits\ at\ hire|foxtrot\ allowance\ benefit\ upon\ hiring|foxtrot\ allowance\ benefits\ upon\ hiring|foxtrot\ allowance\ benefit\ when\ hired|foxtrot\ allowance\ benefits\ when\ hired|foxtrot\ allowance\ benefit\ after\ hiring|foxtrot\ allowance\ benefits\ after\ hiring|foxtrot\ allowance\ benefit\ upon\ starting|foxtrot\ allowance\ benefits\ upon\ starting|foxtrot\ allowance\ benefit\ on\ starting|foxtrot\ allowance\ benefits\ on\ starting|foxtrot\ allowance\ benefit\ upon\ joining\ us|foxtrot\ allowance\ benefits\ upon\ joining\ us|foxtrot\ allowance\ benefit\ upon\ employment|foxtrot\ allowance\ benefits\ upon\ employment|foxtrot\ allowance\ benefit\ on\ employment|foxtrot\ allowance\ benefits\ on\ employment|foxtrot\ allowance\ benefit\ from\ hire|foxtrot\ allowance\ benefits\ from\ hire|foxtrot\ allowance\ benefit\ upon\ onboarding|foxtrot\ allowance\ benefits\ upon\ onboarding|foxtrot\ allowance\ benefit\ after\ onboarding|foxtrot\ allowance\ benefits\ after\ onboarding|foxtrot\ allowance\ benefit\ upon\ acceptance|foxtrot\ allowance\ benefits\ upon\ acceptance|foxtrot\ allowance\ benefit\ on\ acceptance|foxtrot\ allowance\ benefits\ on\ acceptance|a\ foxtrot\ allowance\ benefit\ upon\ hire|the\ foxtrot\ allowance\ benefit\ upon\ hire|foxtrot\-allowance\-benefit\ upon\ hire|foxtrot\-allowance\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
