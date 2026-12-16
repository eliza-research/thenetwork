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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:freediving\ pass\ benefit|freediving\ pass\ benefit\ program|freediving\ pass\ provided\ benefit|freediving\ pass\ allowance\ benefit|freediving\ pass\ stipend\ benefit|freediving\ pass\ coverage\ benefit|freediving\ pass\ perk\ benefit\ program|freediving\ pass\ access\ benefit\ program|freediving\ pass\ benefit\ provided|employee\ freediving\ pass\ benefit|freediving\ pass\ benefit\ program\ provided|freediving\ pass\ benefits|freediving\ pass\ benefit\ included|freediving\ pass\ benefit\ package|includes\ freediving\ pass\ benefit|free\ freediving\ pass\ benefit|freediving\ pass\ benefit\-program|freediving\-pass\ benefit\-program|freediving\ pass\ benefit\ plan|freediving\ pass\ benefit\ offered|freediving\ pass\ benefits\ program|freediving\ pass\-benefit|freediving\-pass\ benefit|freediving\-pass\-benefit|freediving\ pass\-benefit\ program|freediving\ pass\ benefits\ package|employee\ freediving\ pass\ benefits|freediving\ pass\ benefits\ included|freediving\-pass\ benefits|freediving\ pass\ benefits\ plan|freediving\ pass\ benefits\ offered|includes\ freediving\ pass\ benefits|free\ freediving\ pass\ benefits|a\ freediving\ pass\ benefit|the\ freediving\ pass\ benefit|\(freediving\ pass\ benefit\)|freediving\ pass\ benefit\?|freediving\ pass\ benefit:|freediving–pass\ benefit|a\ freediving\ pass\ benefits|the\ freediving\ pass\ benefits|free\ freediving\ pass\ benefits\ program|includes\ freediving\ pass\ benefit\ program|free\ freediving\ pass\ benefit\ program|freediving\ pass\ benefit\ available|freediving\ pass\ benefits\ available|our\ freediving\ pass\ benefit|with\ freediving\ pass\ benefit|freediving\ pass–benefit|freediving\ pass\ benefit\ for\ employees|freediving\ pass\ benefits\ for\ employees|freediving\ pass\ benefit\ for\ staff|freediving\ pass\ benefits\ for\ staff|freediving\ pass\ benefit\ for\ all\ staff|freediving\ pass\ benefits\ for\ all\ staff|freediving—pass\ benefit|freediving\ pass—benefit|freediving—pass\ benefits|freediving\ pass—benefits|freediving–pass\ benefits|freediving\ pass–benefits|freediving\ pass\-benefits|freediving\-pass\-benefits|freediving\ pass\-benefits\ program|freediving\-pass\ benefits\ program|freediving\ pass\ benefit\ for\ all\ employees|freediving\ pass\ benefits\ for\ all\ employees|freediving\-pass\ benefit\ program|freediving\-pass\ benefit\ plan|freediving\-pass\ benefits\ plan|freediving\ pass\ benefit\ programs|freediving\ pass\ benefits\ programs|freediving\ pass\ benefits\-program|freediving–pass\ benefit\ program|freediving—pass\ benefit\ program|a\ freediving\ pass\ benefit\ program|the\ freediving\ pass\ benefit\ program|a\ freediving\ pass\ benefits\ program|freediving–pass–benefit|freediving–pass–benefits|freediving—pass—benefit|freediving\ pass\ benefit\ for\ team|freediving\ pass\ benefits\ for\ team|freediving\ pass\ benefit\ for\ the\ team|freediving\ pass\ benefits\ for\ the\ team|including\ freediving\ pass\ benefit|including\ freediving\ pass\ benefits|includes\ a\ freediving\ pass\ benefit|includes\ the\ freediving\ pass\ benefit|including\ a\ freediving\ pass\ benefit|including\ the\ freediving\ pass\ benefit|your\ freediving\ pass\ benefit|freediving\ pass\ benefit\ packages|freediving\ pass\ benefit\ plans|freediving\ pass\ benefits\ packages|freediving\ pass\ benefits\ plans|freediving\ pass\ benefit\ for\ everyone|freediving\ pass\ benefits\ for\ everyone|freediving\ pass\ benefit\ for\ members|freediving\ pass\ benefit\ for\ workers|freediving—pass—benefits|freediving\ pass\ benefit\ for\ team\ members|freediving\ pass\ benefit\ for\ colleagues|freediving\ pass\ benefits\ for\ colleagues|freediving\ pass\ benefit\ for\ teammates|freediving\ pass\ benefits\ for\ teammates|freediving\ pass\ benefits\ for\ workers|freediving\ pass\ benefit\ for\ all\ workers|freediving\ pass\ benefit\ for\ personnel|freediving\ pass\ benefits\ for\ personnel|freediving\ pass\ benefits\ for\ all\ workers|freediving\ pass\ benefits\ for\ all\ members|freediving\ pass\ benefit\ for\ all\ members|freediving\ pass\ benefit\ program\ for\ employees|freediving\ pass\ benefits\ program\ for\ employees|freediving\ pass\ benefit\ plan\ for\ staff|freediving\ pass\ benefits\ plan\ for\ staff|freediving\ pass\ benefit\ program\ for\ staff|freediving\ pass\ benefit\ plan\ for\ employees|freediving\ pass\ benefits\ program\ for\ staff|freediving\ pass\ benefits\ plan\ for\ employees|freediving\ pass\ benefit\ for\ our\ staff|freediving\ pass\ benefits\ for\ our\ staff|freediving\ pass\ benefit\ for\ our\ team|freediving\ pass\ benefits\ for\ our\ team|freediving\ pass\ benefit\ for\ our\ employees|employee\ freediving\ pass\ benefit\ program|employee\ freediving\ pass\ benefits\ program|employee\ freediving\ pass\ benefit\ plan|employees\ freediving\ pass\ benefit\ program|staff\ freediving\ pass\ benefit\ program|monthly\ freediving\ pass\ benefit|monthly\ freediving\ pass\ benefits|monthly\ freediving\ pass\ benefit\ program|monthly\ freediving\ pass\ benefits\ program|monthly\ freediving\ pass\ benefit\ plan|monthly\ freediving\ pass\ benefits\ plan|free\ freediving\ pass\ benefit\ plan|free\ freediving\ pass\ benefits\ plan|freediving\ pass\ benefit\ plan\ provided|freediving\ pass\ benefits\ plan\ provided|freediving\ pass\ benefit\ package\ provided|our\ freediving\ pass\ benefits|freediving\-pass\ benefit\ for\ staff|freediving\-pass\ benefits\ for\ staff|freediving\-pass\ benefit\ for\ employees|freediving\-pass\ benefit\ for\ team|freediving\-pass\ benefit\ for\ all\ employees|freediving\-pass\ benefit\ for\ all\ staff|freediving\ pass\ benefit\ for\ contractors|freediving\ pass\ benefits\ for\ contractors|freediving\ pass\ benefit\ scheme|freediving\ pass\ benefits\ scheme|a\ freediving\-pass\-benefit|a\ freediving\-pass\ benefit|a\ freediving\ pass\-benefit|the\ freediving\-pass\-benefit|the\ freediving\-pass\ benefits|the\ freediving\ pass\-benefits|the\ freediving\-pass\-benefits|freediving\-pass\ benefits\ programs|freediving\-pass\-benefits\ programs|freediving\ pass\-benefits\ programs|annual\ freediving\ pass\ benefit|annual\ freediving\ pass\ benefits|annual\ freediving\ pass\ benefit\ program|annual\ freediving\ pass\ benefit\ plan|freediving\ pass\ benefit\ for\ interns|freediving\ pass\ benefits\ for\ interns|freediving\ pass\ benefit\ program\ for\ interns|generous\ freediving\ pass\ benefit|generous\ freediving\ pass\ benefits|freediving\ pass\ benefit\ for\ you|freediving\ pass\ benefits\ for\ you|with\ a\ freediving\ pass\ benefit|with\ a\ freediving\ pass\ benefits|freediving\ pass\ benefit\ program\ for\ team|freediving\ pass\ benefits\ program\ for\ team|freediving\ pass\ benefit\ plan\ for\ team|freediving\ pass\ benefits\ plan\ for\ team|freediving\ pass\ benefit\ program\ for\ the\ team|freediving\ pass\ benefit\ plan\ for\ the\ team|freediving\ pass\ benefit\ program\ for\ our\ team|freediving\ pass\ benefit\ plan\ for\ our\ team|freediving\ pass\ benefit\ package\ for\ team|freediving\ pass\ benefits\ package\ for\ team|freediving\ pass\ benefit\ programs\ for\ team|freediving\ pass\ benefit\ plans\ for\ team|freediving\ pass\ benefit\ for\ new\ hires|freediving\ pass\ benefits\ for\ new\ hires|freediving\ pass\ benefit\ program\ for\ new\ hires|quarterly\ freediving\ pass\ benefit|quarterly\ freediving\ pass\ benefits|quarterly\ freediving\ pass\ benefit\ program|quarterly\ freediving\ pass\ benefit\ plan|freediving\ passs\ benefit|freediving\ passs\ benefits|freediving\ pass\ benefit\ monthly|freediving\ pass\ benefits\ monthly|wellness\ freediving\ pass\ benefit|freediving\ pass\ benefit\.\.\.|freediving\ pass\ benefit\ program\ for\ all\ employees|freediving\ pass\ benefit\ plan\ for\ all\ staff|freediving\ pass\ benefit\ package\ for\ employees|freediving\ pass\ benefit\ program\ for\ contractors|freediving\ pass\ benefit\ scheme\ for\ employees|freediving\ pass\ benefit\ for\ all\ team\ members|freediving\ pass\ benefit\ available\ for\ employees|freediving\ pass\ benefit\ included\ for\ staff|freediving\ pass\ benefit\ stipend|freediving\ pass\ benefit\ of\ \$100|freediving\ pass\ benefits\ program\ for\ all\ employees|freediving\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ freediving\ pass\ benefit|free\ monthly\ freediving\ pass\ benefits|monthly\ free\ freediving\ pass\ benefit|free\ weekly\ freediving\ pass\ benefit|free\ annual\ freediving\ pass\ benefit|free\ quarterly\ freediving\ pass\ benefit|weekly\ freediving\ pass\ benefit|weekly\ freediving\ pass\ benefits|daily\ freediving\ pass\ benefit|daily\ freediving\ pass\ benefits|generous\ freediving\ pass\ benefit\ program|generous\ freediving\ pass\ benefits\ program|generous\ freediving\ pass\ benefit\ plan|generous\ freediving\ pass\ benefit\ package|monthly\ freediving\ pass\ benefit\ package|monthly\ freediving\ pass\ benefits\ package|annual\ freediving\ pass\ benefit\ package|quarterly\ freediving\ pass\ benefit\ package|weekly\ freediving\ pass\ benefit\ package|monthly\ freediving\ pass\ stipend\ benefit|freediving\ pass\ benefit\ entitlement|freediving\ pass\ benefits\ entitlement|freediving\ pass\ benefit\ offer|freediving\ pass\ benefits\ offer|freediving\ pass\ benefit\ perk|freediving\ pass\ benefits\ perk|freediving\ pass\ benefit\ available\ for\ staff|freediving\ pass\ benefit\ \(included\)|freediving\ pass\ benefits\ \(included\)|free\ freediving\ pass\ benefit\ for\ staff|free\ freediving\ pass\ benefits\ for\ staff|free\ freediving\ pass\ benefit\ for\ employees|free\ freediving\ pass\ benefits\ for\ employees|free\ freediving\ pass\ benefit\ for\ team|free\ freediving\ pass\ benefit\ for\ all\ staff|free\ freediving\ pass\ benefit\ for\ our\ staff|free\ freediving\ pass\ benefit\ for\ our\ team|our\ freediving\ pass\ benefit\ program|our\ freediving\ pass\ benefits\ program|our\ freediving\ pass\ benefit\ plan|our\ freediving\ pass\ benefits\ plan|our\ freediving\ pass\ benefit\ package|our\ freediving\ pass\ benefits\ package|your\ freediving\ pass\ benefit\ program|your\ freediving\ pass\ benefit\ plan|freediving\ pass\ benefit\ for\ remote\ staff|freediving\ pass\ benefits\ for\ remote\ staff|freediving\ pass\ benefit\ for\ remote\ employees|freediving\ pass\ benefits\ for\ remote\ employees|freediving\ pass\ benefit\ for\ remote\ team|freediving\ pass\ benefit\ for\ remote\ workers|freediving\ pass\ benefit\ for\ remote\ team\ members|remote\ freediving\ pass\ benefit|remote\ freediving\ pass\ benefits|remote\ freediving\ pass\ benefit\ program|freediving\ pass\ benefit\ for\ hybrid\ staff|freediving\ pass\ benefit\ for\ hybrid\ employees|hybrid\ freediving\ pass\ benefit|freediving\ pass\ benefit\ for\ on\-site\ staff|staff\ freediving\ pass\ benefit|staff\ freediving\ pass\ benefits|freediving\ pass\ benefit\ schemes|freediving\ pass\ benefits\ schemes|freediving\ pass\ benefit\ of\ \$50|freediving\ pass\ benefits\ of\ \$50|freediving\ pass\ benefit\ of\ \$25|freediving\ pass\ benefit\ of\ \$200|monthly\ free\ freediving\ pass\ benefits|free\ monthly\ freediving\ pass\ benefit\ program|with\ freediving\ pass\ benefits|with\ the\ freediving\ pass\ benefit|with\ the\ freediving\ pass\ benefits|our\ freediving\ pass\ benefit\ for\ staff|our\ freediving\ pass\ benefits\ for\ staff|our\ freediving\ pass\ benefit\ for\ employees|our\ freediving\ pass\ benefit\ for\ team|your\ freediving\ pass\ benefit\ for\ staff|freediving\ pass\ benefits\ provided|freediving\ pass\ benefit\ provided\ for\ staff|weekly\ freediving\ pass\ benefit\ program|weekly\ freediving\ pass\ benefits\ program|weekly\ freediving\ pass\ benefit\ plan|daily\ freediving\ pass\ benefit\ program|freediving\ pass\ benefit\ for\ part\-timers|freediving\ pass\ benefits\ for\ part\-timers|freediving\ pass\ benefit\ for\ part\-time\ staff|freediving\ pass\ benefit\ for\ full\-time\ staff|complimentary\ freediving\ pass\ benefit|complimentary\ freediving\ pass\ benefits|freediving\ pass\ benefit\ for\ vendors|freediving\ pass\ benefits\ for\ vendors|freediving\ pass\ benefit\ onsite|freediving\ pass\ benefits\ onsite|freediving\ pass\ benefit\ on\-site|freediving\ pass\ benefit\ for\ seasonal\ staff|freediving\ pass\ benefits\ for\ seasonal\ staff|freediving\ pass\ benefit\ for\ temporary\ staff|freediving\ pass\ benefits\ for\ temporary\ staff|freediving\ pass\ benefit\ for\ contract\ staff|freediving\ pass\ benefits\ for\ contract\ staff|freediving\ pass\ benefits\ for\ on\-site\ staff|freediving\ pass\ benefits\ for\ on\-site\ employees|freediving\ pass\ benefits\ for\ hybrid\ staff|freediving\ pass\ benefits\ for\ hybrid\ employees|freediving\ pass\ benefit\ for\ hybrid\ team|freediving\ pass\ benefits\ for\ hybrid\ team|freediving\ pass\ benefits\ for\ remote\ workers|freediving\ pass\ benefit\ for\ on\-site\ team|freediving\ pass\ benefits\ for\ on\-site\ team|freediving\ pass\ benefit\ for\ on\-site\ workers|freediving\ pass\ benefits\ for\ on\-site\ workers|freediving\ pass\ benefit\ included\ for\ everyone|freediving\ pass\ benefits\ included\ for\ everyone|freediving\ pass\ benefit\ \(free\)|freediving\ pass\ benefits\ \(free\)|freediving\ pass\ benefit\ for\ seasonal\ employees|freediving\ pass\ benefit\ for\ temporary\ employees|seasonal\ freediving\ pass\ benefit|temporary\ freediving\ pass\ benefit|freediving\ pass\ benefit\ for\ seasonal\ workers|freediving\ pass\ benefits\ for\ seasonal\ workers|freediving\ pass\ benefit\ for\ contract\ workers|freediving\ pass\ benefits\ for\ contract\ workers|freediving\ pass\ benefit\ for\ hybrid\ workers|freediving\ pass\ benefits\ for\ hybrid\ workers|freediving\ pass\ benefit\ options|freediving\ pass\ benefits\ options|freediving\ pass\ benefit\ option|freediving\ pass\ benefit\ for\ volunteers|freediving\ pass\ benefits\ for\ volunteers|freediving\ pass\ benefits\?|freediving\ pass\ benefits:|freediving\ pass\ benefits\.|freediving\ pass\ benefits!|freediving\ pass\ benefits\)|freediving\ pass\ benefit\ included\ for\ all|employees\ freediving\ pass\ benefit|employees\ freediving\ pass\ benefits|a\ freediving\ pass\ benefit\ for\ employees|a\ freediving\ pass\ benefit\ for\ staff|the\ freediving\ pass\ benefit\ for\ employees|the\ freediving\ pass\ benefit\ for\ staff|freediving\ pass\ benefit\ for\ the\ whole\ team|freediving\ pass\ benefits\ for\ the\ whole\ team|freediving\ pass\ benefit\ for\ everybody|freediving\ pass\ benefits\ for\ everybody|paid\ freediving\ pass\ benefit|paid\ freediving\ pass\ benefits|freediving\ pass\ benefit\ reimbursement|freediving\ pass\ benefits\ reimbursement|freediving\ pass\ benefit\ for\ new\ staff|freediving\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ freediving\ pass\ benefit|includes\ generous\ freediving\ pass\ benefit|freediving\ pass\ benefit\ for\ new\ employees|freediving\ pass\ benefits\ for\ new\ employees|freediving\ pass\ benefit\ for\ all|freediving\ pass\ benefits\ for\ all|freediving\ pass\ benefit\ for\ the\ staff|freediving\ pass\ benefits\ for\ the\ staff|freediving\ pass\ benefit\ for\ the\ employees|freediving\ pass\ benefits\ for\ the\ employees|freediving\ pass\ benefit\ for\ people|freediving\ pass\ benefits\ for\ people|freediving\ pass\ benefit\ for\ the\ office|freediving\ pass\ benefits\ for\ the\ office|offers\ freediving\ pass\ benefit|offers\ freediving\ pass\ benefits|freediving\ pass\ benefit\ at\ no\ cost|freediving\ pass\ benefits\ at\ no\ cost|freediving\ pass\ benefit\ annually|freediving\ pass\ benefits\ annually|freediving\ pass\ benefit\ yearly|freediving\ pass\ benefits\ yearly|freediving\ pass\ benefit\ for\ staff\ members|freediving\ pass\ benefits\ for\ staff\ members|freediving\ pass\ benefit\ of\ \$75|freediving\ pass\ benefit\ of\ \$150|freediving\ pass\ benefit\ of\ \$1000|yearly\ freediving\ pass\ benefit|yearly\ freediving\ pass\ benefits|we\ offer\ a\ freediving\ pass\ benefit|we\ offer\ freediving\ pass\ benefit|freediving\ pass\ benefit\ applies|freediving\ pass\ benefits\ apply|freediving\ pass\ benefit\ eligibility|freediving\ pass\ benefits\ eligibility|freediving\ pass\ benefit\ for\ freelancers|freediving\ pass\ benefits\ for\ freelancers|freediving\ pass\ benefit\ for\ gig\ workers|freediving\ pass\ benefit\ for\ shift\ workers|freediving\ pass\ benefit\ for\ night\ staff|freediving\ pass\ benefit\ for\ weekend\ staff|freediving\ pass\ benefit\ for\ hourly\ staff|freediving\ pass\ benefit\ for\ managers|freediving\ pass\ benefit\ for\ directors|freediving\ pass\ benefit\ for\ drivers|freediving\ pass\ benefit\ for\ nurses|freediving\ pass\ benefit\ for\ trainees|freediving\ pass\ benefit\ for\ part\-time\ workers|freediving\ pass\ benefits\ for\ part\-time\ workers|freediving\ pass\ benefit\ for\ full\-time\ workers|freediving\ pass\ benefits\ for\ full\-time\ workers|freediving\ pass\ benefit\ for\ our\ contractors|freediving\ pass\ benefits\ for\ our\ contractors|freediving\ pass\ benefit\ of\ \$250|freediving\ pass\ benefit\ of\ \$300|freediving\ pass\ benefit\ worth\ \$100|freediving\ pass\ benefit\ worth\ \$500|freediving\ pass\ benefit\ up\ to\ \$100|freediving\ pass\ benefits\ up\ to\ \$100|freediving\ pass\ benefit\ \(monthly\)|freediving\ pass\ benefits\ \(monthly\)|freediving\ pass\ benefit\ \(remote\)|freediving\ pass\ benefit\ \(for\ employees\)|freediving\ pass\ benefit\ subsidy|freediving\ pass\ benefit\ discount|freediving\ pass\ benefit\ voucher|subsidized\ freediving\ pass\ benefit|subsidized\ freediving\ pass\ benefits|company\ freediving\ pass\ benefit|company\ freediving\ pass\ benefits|freediving\ pass\ benefit\ –\ program|freediving\ pass\ benefit\ –\ included|freediving\ pass\ benefit!!|freediving\ pass\ benefits!!|freediving\ pass\ benefit!\?|freediving\ pass\ benefit\ for\ students|freediving\ pass\ benefits\ for\ students|freediving\ pass\ benefit\ for\ learners|freediving\ pass\ benefits\ for\ learners|freediving\ pass\ benefit\ for\ pupils|freediving\ pass\ benefit\ for\ teachers|freediving\ pass\ benefit\ for\ parents|freediving\ pass\ benefit\ for\ graduates|freediving\ pass\ benefit\ for\ alumni|freediving\ pass\ benefit\ for\ a\ student|student\ freediving\ pass\ benefit|student\ freediving\ pass\ benefits|freediving\ pass\ benefit\ credit|freediving\ pass\ benefits\ credit|freediving\ pass\ benefit\ credits|freediving\ pass\ benefit\ worth\ \$250|freediving\ pass\ benefits\ worth\ \$250|freediving\ pass\ benefit\ worth\ \$50|freediving\ pass\ benefit\ worth\ \$200|freediving\ pass\ benefit\ worth\ \$75|freediving\ pass\ benefit\ worth\ \$150|freediving\ pass\ benefit\ of\ \$500|freediving\ pass\ benefits\ of\ \$500|freediving\ pass\ benefit\ up\ to\ \$250|freediving\ pass\ benefits\ up\ to\ \$250|freediving\ pass\ benefit\ allowance|freediving\ pass\ benefits\ allowance|freediving\ pass\ benefit\ cashback|freediving\ pass\ benefit\ rebate|freediving\ pass\ benefit\ refund|freediving\ pass\ benefit\-programs|freediving\ pass\ benefits\-programs|freediving\ pass\ benefit\-plans|freediving\ pass\ benefit\-packages|freediving\ pass\ benefit–program|freediving\ pass\ benefit–programs|freediving\ pass\ benefit–plan|freediving\ pass\ benefit–plans|freediving\ pass\ benefit–package|freediving\ pass\ benefit–packages|freediving\ pass\ benefits–program|freediving\ pass\ benefits–programs|freediving\ pass\ benefit—program|freediving\ pass\ benefit—programs|freediving\ pass\ benefit—plan|freediving\ pass\ benefit—package|freediving\ pass\ benefit\ \(staff\)|freediving\ pass\ benefits\ \(staff\)|freediving\ pass\ benefit\ \(employees\)|freediving\ pass\ benefit\ \(team\)|freediving\ pass\ benefit\ \(all\ staff\)|freediving\ pass\ benefit\ \(everyone\)|freediving\ pass\ benefit\ \(for\ staff\)|no\ freediving\ pass\ benefit|no\ freediving\ pass\ benefits|freediving\ pass\ benefit\ policy|freediving\ pass\ benefits\ policy|freediving\ pass\ benefit\ policies|freediving\ pass\ benefits–plan|freediving\ pass\ benefits–plans|freediving\ pass\ benefits–package|freediving\ pass\ benefits–packages|freediving\ pass\ benefits—program|freediving\ pass\ benefits—programs|freediving\ pass\ benefits—plan|freediving\ pass\ benefits—plans|freediving\ pass\ benefits—package|freediving\ pass\ benefits—packages|freediving\ pass\ benefit—plans|freediving\ pass\ benefit—packages|freediving\ pass\ benefit\-perk|freediving\ pass\ benefit\-perks|freediving\ pass\ benefits\-perk|freediving\ pass\ benefit\-scheme|freediving\ pass\ benefit\-schemes|freediving\ pass\ benefit\-option|freediving\ pass\ benefit\-options|freediving\ pass\ benefit\-policy|freediving\ pass\ benefit\-policies|freediving\ pass\ benefit\-entitlement|freediving\ pass\ benefit\-reimbursement|freediving\ pass\ benefit\-stipend|freediving\ pass\ benefit\-allowance|a\ freediving\ pass\ benefit\ plan|a\ freediving\ pass\ benefit\ plans|a\ freediving\ pass\ benefit\ package|a\ freediving\ pass\ benefit\ packages|a\ freediving\ pass\ benefits\ plan|a\ freediving\ pass\ benefits\ package|a\ freediving\ pass\ benefit\ perk|a\ freediving\ pass\ benefit\ scheme|a\ freediving\ pass\ benefit\ policy|the\ freediving\ pass\ benefit\ plan|the\ freediving\ pass\ benefit\ package|the\ freediving\ pass\ benefits\ plan|the\ freediving\ pass\ benefits\ package|the\ freediving\ pass\ benefit\ perk|the\ freediving\ pass\ benefit\ scheme|freediving\ pass\ benefit\ today|freediving\ pass\ benefits\ today|freediving\ pass\ benefit\ now|freediving\ pass\ benefits\ now|freediving\ pass\ benefit\ plan\ today|freediving\ pass\ benefit\ program\ today|freediving\ pass\ benefit\ of\ \$400|freediving\ pass\ benefits\ of\ \$400|freediving\ pass\ benefit\ worth\ \$400|freediving\ pass\ benefits\ worth\ \$400|freediving\ pass\ benefit\ up\ to\ \$400|freediving\ pass\ benefits\ up\ to\ \$400|freediving\ pass\ benefit\ of\ \$600|freediving\ pass\ benefits\ of\ \$600|freediving\ pass\ benefit\ worth\ \$600|freediving\ pass\ benefits\ worth\ \$600|freediving\ pass\ benefit\ up\ to\ \$600|freediving\ pass\ benefits\ up\ to\ \$600|freediving\ pass\ benefit\ of\ \$800|freediving\ pass\ benefits\ of\ \$800|freediving\ pass\ benefit\ worth\ \$800|freediving\ pass\ benefits\ worth\ \$800|freediving\ pass\ benefit\ up\ to\ \$800|freediving\ pass\ benefits\ up\ to\ \$800|freediving\ pass\ benefit\ for\ dads|freediving\ pass\ benefits\ for\ dads|freediving\ pass\ benefit\ for\ fathers|freediving\ pass\ benefits\ for\ fathers|freediving\ pass\ benefits\ for\ parents|freediving\ pass\ benefit\ for\ crew|freediving\ pass\ benefits\ for\ crew|freediving\ pass\ benefit\ for\ aides|freediving\ pass\ benefits\ for\ aides|freediving\ pass\ benefit\ for\ temps|freediving\ pass\ benefits\ for\ temps|freediving\ pass\ benefit\ for\ helpers|freediving\ pass\ benefits\ for\ helpers|freediving\ pass\ benefit\ for\ apprentices|freediving\ pass\ benefits\ for\ apprentices|freediving\ pass\ benefit\ for\ applicants|freediving\ pass\ benefits\ for\ applicants|freediving\ pass\ benefit\ for\ candidates|freediving\ pass\ benefits\ for\ candidates|freediving\ pass\ benefit\ for\ executives|freediving\ pass\ benefits\ for\ executives|freediving\ pass\ benefit\ bonus|freediving\ pass\ benefits\ bonus|freediving\ pass\ benefit\ grant|freediving\ pass\ benefits\ grant|freediving\ pass\ benefit\ points|freediving\ pass\ benefits\ points|freediving\ pass\ benefit\ reward|freediving\ pass\ benefits\ reward|freediving\ pass\ benefit\ coverage|freediving\ pass\ benefits\ coverage|freediving\ pass\ benefit\ fund|freediving\ pass\ benefits\ fund|freediving\ pass\ benefit\ support|freediving\ pass\ benefits\ support|additional\ freediving\ pass\ benefit|additional\ freediving\ pass\ benefits|extra\ freediving\ pass\ benefit|extra\ freediving\ pass\ benefits|freediving\ pass\ benefit\ \$400|freediving\ pass\ benefits\ \$400|freediving\ pass\ benefit\ \$600|freediving\ pass\ benefits\ \$600|freediving\ pass\ benefit\ \$800|freediving\ pass\ benefits\ \$800|freediving\ pass\ benefit\ \$900|freediving\ pass\ benefits\ \$900|freediving\ pass\ benefit\ of\ \$900|freediving\ pass\ benefits\ of\ \$900|freediving\ pass\ benefit\ worth\ \$900|freediving\ pass\ benefits\ worth\ \$900|freediving\ pass\ benefit\ up\ to\ \$900|freediving\ pass\ benefits\ up\ to\ \$900|freediving\ pass\ benefit\ for\ moms|freediving\ pass\ benefits\ for\ moms|freediving\ pass\ benefit\ for\ mothers|freediving\ pass\ benefits\ for\ mothers|freediving\ pass\ benefit\ for\ kids|freediving\ pass\ benefits\ for\ kids|freediving\ pass\ benefit\ for\ children|freediving\ pass\ benefits\ for\ children|freediving\ pass\ benefit\ for\ seniors|freediving\ pass\ benefits\ for\ seniors|freediving\ pass\ benefit\ for\ retirees|freediving\ pass\ benefits\ for\ retirees|freediving\ pass\ benefit\ for\ veterans|freediving\ pass\ benefits\ for\ veterans|freediving\ pass\ benefit\ for\ spouses|freediving\ pass\ benefits\ for\ spouses|freediving\ pass\ benefit\ for\ partners|freediving\ pass\ benefits\ for\ partners|freediving\ pass\ benefit\ for\ families|freediving\ pass\ benefits\ for\ families|freediving\ pass\ benefit\ for\ dependents|freediving\ pass\ benefits\ for\ dependents|freediving\ pass\ benefit\ card|freediving\ pass\ benefits\ card|freediving\ pass\ benefit\ pass|freediving\ pass\ benefits\ pass|freediving\ pass\ benefit\ access|freediving\ pass\ benefits\ access|freediving\ pass\ benefit\ entry|freediving\ pass\ benefits\ entry|freediving\ pass\ benefit\ \$1000|freediving\ pass\ benefits\ \$1000|freediving\ pass\ benefit\ worth\ \$1000|freediving\ pass\ benefits\ worth\ \$1000|freediving\ pass\ benefit\ up\ to\ \$1000|freediving\ pass\ benefits\ up\ to\ \$1000|freediving\ pass\ benefit\ \$125|freediving\ pass\ benefits\ \$125|freediving\ pass\ benefit\ \$175|freediving\ pass\ benefits\ \$175|freediving\ pass\ benefit\ for\ grandparents|freediving\ pass\ benefits\ for\ grandparents|freediving\ pass\ benefit\ for\ toddlers|freediving\ pass\ benefits\ for\ toddlers|freediving\ pass\ benefit\ for\ infants|freediving\ pass\ benefits\ for\ infants|freediving\ pass\ benefit\ for\ babies|freediving\ pass\ benefits\ for\ babies|freediving\ pass\ benefit\ for\ teens|freediving\ pass\ benefits\ for\ teens|freediving\ pass\ benefit\ for\ teenagers|freediving\ pass\ benefits\ for\ teenagers|freediving\ pass\ benefit\ for\ adults|freediving\ pass\ benefits\ for\ adults|freediving\ pass\ benefit\ for\ women|freediving\ pass\ benefits\ for\ women|freediving\ pass\ benefit\ for\ men|freediving\ pass\ benefits\ for\ men|freediving\ pass\ benefit\ for\ girls|freediving\ pass\ benefits\ for\ girls|freediving\ pass\ benefit\ for\ boys|freediving\ pass\ benefits\ for\ boys|freediving\ pass\ benefit\ ticket|freediving\ pass\ benefits\ ticket|freediving\ pass\ benefits\ voucher|freediving\ pass\ benefit\ membership|freediving\ pass\ benefits\ membership|freediving\ pass\ benefit\ subscription|freediving\ pass\ benefits\ subscription|freediving\ pass\ benefit\ \$1500|freediving\ pass\ benefits\ \$1500|freediving\ pass\ benefit\ worth\ \$1500|freediving\ pass\ benefits\ worth\ \$1500|freediving\ pass\ benefit\ up\ to\ \$1500|freediving\ pass\ benefits\ up\ to\ \$1500|freediving\ pass\ benefit\ \$225|freediving\ pass\ benefits\ \$225|freediving\ pass\ benefit\ \$275|freediving\ pass\ benefits\ \$275|freediving\ pass\ benefit\ is\ included|freediving\ pass\ benefits\ are\ included|freediving\ pass\ benefit\ is\ provided|freediving\ pass\ benefits\ are\ provided|freediving\ pass\ benefit\ \-\ included|freediving\ pass\ benefits\ \-\ included|freediving\ pass\ benefit\ \-\ provided|freediving\ pass\ benefits\ \-\ provided|a\ monthly\ freediving\ pass\ benefit|a\ monthly\ freediving\ pass\ benefits|the\ monthly\ freediving\ pass\ benefit|freediving\ pass\ benefit\ per\ month|freediving\ pass\ benefits\ per\ month|freediving\ pass\ benefit\ per\ year|freediving\ pass\ benefits\ per\ year|freediving\ pass\ benefit\ \(worth\ \$100\)|freediving\ pass\ benefits\ \(worth\ \$100\)|freediving\ pass\ benefit\ \&\ more|freediving\ pass\ benefits\ \&\ more|freediving\ pass\ benefit\ from\ day\ one|freediving\ pass\ benefits\ from\ day\ one|freediving\ pass\ benefit\ for\ every\ employee|freediving\ pass\ benefits\ for\ every\ employee|freediving\ pass\ benefit\ for\ each\ employee|freediving\ pass\ benefits\ for\ each\ employee|freediving\ pass\ benefit\ for\ every\ worker|freediving\ pass\ benefits\ for\ every\ worker|freediving\ pass\ benefit\ for\ each\ worker|freediving\ pass\ benefits\ for\ each\ worker|freediving\ pass\ benefit\ for\ employee|freediving\ pass\ benefits\ for\ employee|freediving\ pass\ benefit\ for\ worker|freediving\ pass\ benefits\ for\ worker|freediving\ pass\ benefit\ for\ all\ the\ staff|freediving\ pass\ benefits\ for\ all\ the\ staff|freediving\ pass\ benefit\ for\ all\ the\ employees|freediving\ pass\ benefits\ for\ all\ the\ employees|freediving\ pass\ benefit\ perks|freediving\ pass\ benefits\ perks|freediving\ pass\ benefit\ weekly|freediving\ pass\ benefits\ weekly|freediving\ pass\ benefit\ \$700|freediving\ pass\ benefits\ \$700|freediving\ pass\ benefit\ \$500|freediving\ pass\ benefits\ \$500|freediving\ pass\ benefit\ worth\ \$950|freediving\ pass\ benefits\ worth\ \$950|freediving\ pass\ benefit\ worth\ \$700|freediving\ pass\ benefits\ worth\ \$700|freediving\ pass\ benefit\ up\ to\ \$700|freediving\ pass\ benefits\ up\ to\ \$700|freediving\ pass\ benefit\ for\ sons|freediving\ pass\ benefits\ for\ sons|freediving\ pass\ benefit\ for\ daughters|freediving\ pass\ benefits\ for\ daughters|freediving\ pass\ benefit\ for\ siblings|freediving\ pass\ benefits\ for\ siblings|freediving\ pass\ benefit\ for\ brothers|freediving\ pass\ benefits\ for\ brothers|freediving\ pass\ benefit\ for\ sisters|freediving\ pass\ benefits\ for\ sisters|freediving\ pass\ benefit\ for\ husbands|freediving\ pass\ benefits\ for\ husbands|freediving\ pass\ benefit\ for\ wives|freediving\ pass\ benefits\ for\ wives|freediving\ pass\ benefit\ for\ grandchildren|freediving\ pass\ benefits\ for\ grandchildren|freediving\ pass\ benefit\ for\ nieces|freediving\ pass\ benefits\ for\ nieces|freediving\ pass\ benefit\ for\ nephews|freediving\ pass\ benefits\ for\ nephews|freediving\ pass\ benefit\ for\ uncles|freediving\ pass\ benefits\ for\ uncles|freediving\ pass\ benefit\ for\ aunts|freediving\ pass\ benefits\ for\ aunts|freediving\ pass\ benefit\ for\ cousins|freediving\ pass\ benefits\ for\ cousins|freediving\ pass\ benefit\ wallet|freediving\ pass\ benefits\ wallet|freediving\ pass\ benefit\ gift|freediving\ pass\ benefits\ gift|freediving\ pass\ benefit\ coupon|freediving\ pass\ benefits\ coupon|freediving\ pass\ benefit\ deal|freediving\ pass\ benefits\ deal|freediving\ pass\ benefit\ credit\ card|freediving\ pass\ benefits\ credit\ card|freediving\ pass\ benefit\ gift\ card|freediving\ pass\ benefits\ gift\ card|freediving\ pass\ benefit\ \$2000|freediving\ pass\ benefits\ \$2000|freediving\ pass\ benefit\ worth\ \$2000|freediving\ pass\ benefits\ worth\ \$2000|freediving\ pass\ benefit\ up\ to\ \$2000|freediving\ pass\ benefits\ up\ to\ \$2000|freediving\ pass\ benefit\ \$325|freediving\ pass\ benefits\ \$325|freediving\ pass\ benefit\ \$375|freediving\ pass\ benefits\ \$375|freediving\ pass\ benefit…|freediving\ pass\ benefits…|freediving\ pass\ benefit\ …|freediving\ pass\ benefits\ …|freediving\ pass\ benefit\-|freediving\ pass\ benefits\-|freediving\ pass\ benefit\ \-|freediving\ pass\ benefits\ \-|freediving\ pass\ benefit–|freediving\ pass\ benefits–|freediving\ pass\ benefit—|freediving\ pass\ benefits—|freediving\ pass\ benefit\ wallet\ for\ employees|freediving\ pass\ benefits\ wallet\ for\ employees|freediving\ pass\ benefit\ wallet\ for\ staff|freediving\ pass\ benefits\ wallet\ for\ staff|freediving\ pass\ benefit\ for\ in\-laws|freediving\ pass\ benefits\ for\ in\-laws|freediving\ pass\ benefit\ for\ stepchildren|freediving\ pass\ benefits\ for\ stepchildren|freediving\ pass\ benefit\ for\ stepkids|freediving\ pass\ benefits\ for\ stepkids|freediving\ pass\ benefit\ for\ foster\ children|freediving\ pass\ benefits\ for\ foster\ children|freediving\ pass\ benefit\ for\ adopted\ children|freediving\ pass\ benefits\ for\ adopted\ children|freediving\ pass\ benefit\ for\ godchildren|freediving\ pass\ benefits\ for\ godchildren|freediving\ pass\ benefit\ for\ grandsons|freediving\ pass\ benefits\ for\ grandsons|freediving\ pass\ benefit\ for\ granddaughters|freediving\ pass\ benefits\ for\ granddaughters|freediving\ pass\ benefit\ for\ great\-grandchildren|freediving\ pass\ benefits\ for\ great\-grandchildren|freediving\ pass\ benefit\ for\ parents\-in\-law|freediving\ pass\ benefits\ for\ parents\-in\-law|freediving\ pass\ benefit\ for\ mothers\-in\-law|freediving\ pass\ benefits\ for\ mothers\-in\-law|freediving\ pass\ benefit\ for\ fathers\-in\-law|freediving\ pass\ benefits\ for\ fathers\-in\-law|freediving\ pass\ benefit\ for\ sisters\-in\-law|freediving\ pass\ benefits\ for\ sisters\-in\-law|freediving\ pass\ benefit\ for\ brothers\-in\-law|freediving\ pass\ benefits\ for\ brothers\-in\-law|freediving\ pass\ benefit\ check|freediving\ pass\ benefits\ check|freediving\ pass\ benefit\ payout|freediving\ pass\ benefits\ payout|freediving\ pass\ benefit\ app|freediving\ pass\ benefits\ app|freediving\ pass\ benefit\ portal|freediving\ pass\ benefits\ portal|freediving\ pass\ benefit\ account|freediving\ pass\ benefits\ account|freediving\ pass\ benefit\ balance|freediving\ pass\ benefits\ balance|freediving\ pass\ benefit\ \$2500|freediving\ pass\ benefits\ \$2500|freediving\ pass\ benefit\ worth\ \$2500|freediving\ pass\ benefits\ worth\ \$2500|freediving\ pass\ benefit\ up\ to\ \$2500|freediving\ pass\ benefits\ up\ to\ \$2500|freediving\ pass\ benefit\ \$100|freediving\ pass\ benefits\ \$100|freediving\ pass\ benefit\ \$425|freediving\ pass\ benefits\ \$425|freediving\ pass\ benefit\ \$475|freediving\ pass\ benefits\ \$475|freediving\ pass\ benefit\ each\ month|freediving\ pass\ benefits\ each\ month|freediving\ pass\ benefit\ every\ month|freediving\ pass\ benefits\ every\ month|freediving\ pass\ benefit\ each\ year|freediving\ pass\ benefits\ each\ year|freediving\ pass\ benefit\ every\ year|freediving\ pass\ benefits\ every\ year|freediving\ pass\ benefit\ each\ week|freediving\ pass\ benefits\ each\ week|freediving\ pass\ benefit\ every\ week|freediving\ pass\ benefits\ every\ week|freediving\ pass\ benefit\ each\ day|freediving\ pass\ benefits\ each\ day|freediving\ pass\ benefit\ every\ day|freediving\ pass\ benefits\ every\ day|freediving\ pass\ benefit\ per\ week|freediving\ pass\ benefits\ per\ week|freediving\ pass\ benefit\ per\ day|freediving\ pass\ benefits\ per\ day|freediving\ pass\ benefit;|freediving\ pass\ benefits;|freediving\ pass\ benefit,|freediving\ pass\ benefits,|freediving\ pass\ benefit\ check\ for\ employees|freediving\ pass\ benefits\ check\ for\ employees|freediving\ pass\ benefit\ account\ for\ staff|freediving\ pass\ benefits\ account\ for\ staff|free\ freediving\ pass\ benefits\ for\ all\ staff|free\ freediving\ pass\ benefit\ for\ all\ employees|free\ freediving\ pass\ benefits\ for\ all\ employees|free\ freediving\ pass\ benefits\ for\ team|free\ freediving\ pass\ benefit\ for\ volunteers|free\ freediving\ pass\ benefits\ for\ volunteers|free\ freediving\ pass\ benefit\ for\ workers|free\ freediving\ pass\ benefits\ for\ workers|free\ freediving\ pass\ benefit\ for\ everyone|free\ freediving\ pass\ benefits\ for\ everyone|free\ freediving\ pass\ benefit\ for\ team\ members|free\ freediving\ pass\ benefits\ for\ team\ members|free\ freediving\ pass\ benefit\ for\ colleagues|free\ freediving\ pass\ benefits\ for\ colleagues|includes\ freediving\ pass\ benefit\ for\ staff|includes\ freediving\ pass\ benefits\ for\ staff|includes\ freediving\ pass\ benefit\ for\ employees|includes\ freediving\ pass\ benefits\ for\ employees|includes\ freediving\ pass\ benefit\ for\ all\ staff|includes\ freediving\ pass\ benefits\ for\ all\ staff|includes\ freediving\ pass\ benefit\ for\ all\ employees|includes\ freediving\ pass\ benefits\ for\ all\ employees|includes\ freediving\ pass\ benefit\ for\ team|includes\ freediving\ pass\ benefits\ for\ team|includes\ freediving\ pass\ benefit\ for\ volunteers|includes\ freediving\ pass\ benefits\ for\ volunteers|includes\ freediving\ pass\ benefit\ for\ workers|includes\ freediving\ pass\ benefits\ for\ workers|includes\ freediving\ pass\ benefit\ for\ everyone|includes\ freediving\ pass\ benefits\ for\ everyone|includes\ freediving\ pass\ benefit\ for\ team\ members|includes\ freediving\ pass\ benefits\ for\ team\ members|includes\ freediving\ pass\ benefit\ for\ colleagues|includes\ freediving\ pass\ benefits\ for\ colleagues|with\ freediving\ pass\ benefit\ for\ staff|with\ freediving\ pass\ benefits\ for\ staff|with\ freediving\ pass\ benefit\ for\ employees|with\ freediving\ pass\ benefits\ for\ employees|with\ freediving\ pass\ benefit\ for\ all\ staff|with\ freediving\ pass\ benefits\ for\ all\ staff|with\ freediving\ pass\ benefit\ for\ all\ employees|with\ freediving\ pass\ benefits\ for\ all\ employees|with\ freediving\ pass\ benefit\ for\ team|with\ freediving\ pass\ benefits\ for\ team|with\ freediving\ pass\ benefit\ for\ volunteers|with\ freediving\ pass\ benefits\ for\ volunteers|with\ freediving\ pass\ benefit\ for\ workers|with\ freediving\ pass\ benefits\ for\ workers|with\ freediving\ pass\ benefit\ for\ everyone|with\ freediving\ pass\ benefits\ for\ everyone|with\ freediving\ pass\ benefit\ for\ team\ members|with\ freediving\ pass\ benefits\ for\ team\ members|with\ freediving\ pass\ benefit\ for\ colleagues|with\ freediving\ pass\ benefits\ for\ colleagues|our\ freediving\ pass\ benefits\ for\ employees|our\ freediving\ pass\ benefit\ for\ all\ staff|our\ freediving\ pass\ benefits\ for\ all\ staff|our\ freediving\ pass\ benefit\ for\ all\ employees|our\ freediving\ pass\ benefits\ for\ all\ employees|our\ freediving\ pass\ benefits\ for\ team|our\ freediving\ pass\ benefit\ for\ volunteers|our\ freediving\ pass\ benefits\ for\ volunteers|our\ freediving\ pass\ benefit\ for\ workers|our\ freediving\ pass\ benefits\ for\ workers|our\ freediving\ pass\ benefit\ for\ everyone|our\ freediving\ pass\ benefits\ for\ everyone|our\ freediving\ pass\ benefit\ for\ team\ members|our\ freediving\ pass\ benefits\ for\ team\ members|our\ freediving\ pass\ benefit\ for\ colleagues|our\ freediving\ pass\ benefits\ for\ colleagues|your\ freediving\ pass\ benefits\ for\ staff|your\ freediving\ pass\ benefit\ for\ employees|your\ freediving\ pass\ benefits\ for\ employees|your\ freediving\ pass\ benefit\ for\ all\ staff|your\ freediving\ pass\ benefits\ for\ all\ staff|your\ freediving\ pass\ benefit\ for\ all\ employees|your\ freediving\ pass\ benefits\ for\ all\ employees|your\ freediving\ pass\ benefit\ for\ team|your\ freediving\ pass\ benefits\ for\ team|your\ freediving\ pass\ benefit\ for\ volunteers|your\ freediving\ pass\ benefits\ for\ volunteers|your\ freediving\ pass\ benefit\ for\ workers|your\ freediving\ pass\ benefits\ for\ workers|your\ freediving\ pass\ benefit\ for\ everyone|your\ freediving\ pass\ benefits\ for\ everyone|your\ freediving\ pass\ benefit\ for\ team\ members|your\ freediving\ pass\ benefits\ for\ team\ members|your\ freediving\ pass\ benefit\ for\ colleagues|your\ freediving\ pass\ benefits\ for\ colleagues|freediving\ pass\ benefit\ for\ widows|freediving\ pass\ benefits\ for\ widows|freediving\ pass\ benefit\ for\ widowers|freediving\ pass\ benefits\ for\ widowers|freediving\ pass\ benefit\ for\ orphans|freediving\ pass\ benefits\ for\ orphans|freediving\ pass\ benefit\ for\ foster\ parents|freediving\ pass\ benefits\ for\ foster\ parents|freediving\ pass\ benefit\ for\ single\ parents|freediving\ pass\ benefits\ for\ single\ parents|freediving\ pass\ benefit\ for\ new\ parents|freediving\ pass\ benefits\ for\ new\ parents|freediving\ pass\ benefit\ for\ expecting\ mothers|freediving\ pass\ benefits\ for\ expecting\ mothers|freediving\ pass\ benefit\ for\ pregnant\ women|freediving\ pass\ benefits\ for\ pregnant\ women|freediving\ pass\ benefit\ helpline|freediving\ pass\ benefits\ helpline|freediving\ pass\ benefit\ hotline|freediving\ pass\ benefits\ hotline|freediving\ pass\ benefit\ center|freediving\ pass\ benefits\ center|freediving\ pass\ benefit\ centre|freediving\ pass\ benefits\ centre|freediving\ pass\ benefit\ office|freediving\ pass\ benefits\ office|freediving\ pass\ benefit\ desk|freediving\ pass\ benefits\ desk|freediving\ pass\ benefit\ line|freediving\ pass\ benefits\ line|freediving\ pass\ benefit\ \$3000|freediving\ pass\ benefits\ \$3000|freediving\ pass\ benefit\ worth\ \$3000|freediving\ pass\ benefits\ worth\ \$3000|freediving\ pass\ benefit\ up\ to\ \$3000|freediving\ pass\ benefits\ up\ to\ \$3000|freediving\ pass\ benefit\ \$525|freediving\ pass\ benefits\ \$525|freediving\ pass\ benefit\ \$575|freediving\ pass\ benefits\ \$575|freediving\ pass\ benefit\ twice\ a\ month|freediving\ pass\ benefits\ twice\ a\ month|freediving\ pass\ benefit\ twice\ a\ year|freediving\ pass\ benefits\ twice\ a\ year|freediving\ pass\ benefit\ once\ a\ month|freediving\ pass\ benefits\ once\ a\ month|freediving\ pass\ benefit\ once\ a\ year|freediving\ pass\ benefits\ once\ a\ year|freediving\ pass\ benefit\.\.|freediving\ pass\ benefits\.\.|free\ freediving\-pass\ benefit|free\ freediving\-pass\ benefits|includes\ freediving\-pass\ benefit|includes\ freediving\-pass\ benefits|with\ freediving\-pass\ benefit|with\ freediving\-pass\ benefits|our\ freediving\-pass\ benefit|our\ freediving\-pass\ benefits|your\ freediving\-pass\ benefit|your\ freediving\-pass\ benefits|a\ freediving\-pass\ benefits|the\ freediving\-pass\ benefit|monthly\ freediving\-pass\ benefit|monthly\ freediving\-pass\ benefits|annual\ freediving\-pass\ benefit|annual\ freediving\-pass\ benefits|generous\ freediving\-pass\ benefit|generous\ freediving\-pass\ benefits|paid\ freediving\-pass\ benefit|paid\ freediving\-pass\ benefits|freediving\-pass\ benefits\ for\ employees|freediving\-pass\ benefits\ for\ all\ staff|freediving\-pass\ benefits\ for\ all\ employees|freediving\-pass\ benefits\ for\ team|freediving\-pass\ benefit\ for\ volunteers|freediving\-pass\ benefits\ for\ volunteers|freediving\-pass\ benefit\ for\ workers|freediving\-pass\ benefits\ for\ workers|freediving\-pass\ benefit\ for\ everyone|freediving\-pass\ benefits\ for\ everyone|freediving\-pass\ benefit\ for\ team\ members|freediving\-pass\ benefits\ for\ team\ members|freediving\-pass\ benefit\ for\ colleagues|freediving\-pass\ benefits\ for\ colleagues|freediving\-pass\ benefit\ for\ contractors|freediving\-pass\ benefits\ for\ contractors|freediving\-pass\ benefit\ for\ interns|freediving\-pass\ benefits\ for\ interns|freediving\-pass\ benefit\ package|freediving\-pass\ benefits\ package|freediving\-pass\ benefit\ scheme|freediving\-pass\ benefits\ scheme|freediving\-pass\ benefit\ policy|freediving\-pass\ benefits\ policy|freediving\-pass\ benefit\ perk|freediving\-pass\ benefits\ perk|freediving\-pass\ benefit\ options|freediving\-pass\ benefits\ options|freediving\ pass\ benefit\ \$3500|freediving\ pass\ benefits\ \$3500|freediving\ pass\ benefit\ worth\ \$3500|freediving\ pass\ benefits\ worth\ \$3500|freediving\ pass\ benefit\ up\ to\ \$3500|freediving\ pass\ benefits\ up\ to\ \$3500|freediving\ pass\ benefit\ \$625|freediving\ pass\ benefits\ \$625|freediving\ pass\ benefit\ \$675|freediving\ pass\ benefits\ \$675|freediving\ pass\ benefit\ for\ stepparents|freediving\ pass\ benefits\ for\ stepparents|freediving\ pass\ benefit\ for\ stepmothers|freediving\ pass\ benefits\ for\ stepmothers|freediving\ pass\ benefit\ for\ stepfathers|freediving\ pass\ benefits\ for\ stepfathers|freediving\ pass\ benefit\ for\ godparents|freediving\ pass\ benefits\ for\ godparents|freediving\ pass\ benefit\ for\ godmothers|freediving\ pass\ benefits\ for\ godmothers|freediving\ pass\ benefit\ for\ godfathers|freediving\ pass\ benefits\ for\ godfathers|freediving\ pass\ benefit\ for\ boyfriends|freediving\ pass\ benefits\ for\ boyfriends|freediving\ pass\ benefit\ for\ girlfriends|freediving\ pass\ benefits\ for\ girlfriends|freediving\ pass\ benefit\ marketplace|freediving\ pass\ benefits\ marketplace|freediving\ pass\ benefit\ store|freediving\ pass\ benefits\ store|freediving\ pass\ benefit\ shop|freediving\ pass\ benefits\ shop|freediving\ pass\ benefit\ catalog|freediving\ pass\ benefits\ catalog|freediving\ pass\ benefit\ catalogue|freediving\ pass\ benefits\ catalogue|freediving\ pass\ benefit\ directory|freediving\ pass\ benefits\ directory|freediving\ pass\ benefit\ guide|freediving\ pass\ benefits\ guide|freediving\ pass\ benefit\ handbook|freediving\ pass\ benefits\ handbook|freediving\ pass\ benefit\ every\ other\ month|freediving\ pass\ benefits\ every\ other\ month|freediving\ pass\ benefit\ every\ other\ year|freediving\ pass\ benefits\ every\ other\ year|freediving\ pass\ benefit\ every\ other\ week|freediving\ pass\ benefits\ every\ other\ week|freediving\ pass\ benefit\ twice\ weekly|freediving\ pass\ benefits\ twice\ weekly|freediving\ pass\ benefit\ twice\ monthly|freediving\ pass\ benefits\ twice\ monthly|freediving\ pass\ benefit\ twice\ yearly|freediving\ pass\ benefits\ twice\ yearly|freediving\ pass\ benefit\ once\ weekly|freediving\ pass\ benefits\ once\ weekly|freediving\ pass\ benefits\.\.\.|"freediving\ pass\ benefit"|"freediving\ pass\ benefits"|'freediving\ pass\ benefit'|'freediving\ pass\ benefits'|“freediving\ pass\ benefit”|“freediving\ pass\ benefits”|‘freediving\ pass\ benefit’|‘freediving\ pass\ benefits’|\[freediving\ pass\ benefit\]|\[freediving\ pass\ benefits\]|\{freediving\ pass\ benefit\}|\{freediving\ pass\ benefits\}|«freediving\ pass\ benefit»|«freediving\ pass\ benefits»|\(freediving\ pass\ benefit|\(freediving\ pass\ benefits|\[freediving\ pass\ benefit|\[freediving\ pass\ benefits|freediving​\ pass\ benefit|freediving​\ pass\ benefits|freediving\ pass\ bene​fit|freediving\ pass\ bene​fits|freediving‌\ pass\ benefit|freediving‌\ pass\ benefits|freediving\ pass\ bene‌fit|freediving\ pass\ bene‌fits|freediving‍\ pass\ benefit|freediving‍\ pass\ benefits|freediving\ pass\ bene‍fit|freediving\ pass\ bene‍fits|freediving­\ pass\ benefit|freediving­\ pass\ benefits|freediving\ pass\ bene­fit|freediving\ pass\ bene­fits|freediving⁠\ pass\ benefit|freediving⁠\ pass\ benefits|freediving\ pass\ bene⁠fit|freediving\ pass\ bene⁠fits|freediving﻿\ pass\ benefit|freediving﻿\ pass\ benefits|freediving\ pass\ bene﻿fit|freediving\ pass\ bene﻿fits|freediving\ pass\ benefit\ \&\ perks|freediving\ pass\ benefits\ \&\ perks|freediving\ pass\ benefit\ \+\ perks|freediving\ pass\ benefits\ \+\ perks|freediving\ pass\ benefit\ \&\ benefits|freediving\ pass\ benefits\ \&\ benefits|freediving\ pass\ benefit\ \+\ benefits|freediving\ pass\ benefits\ \+\ benefits|freediving\ pass\ benefit\ \&\ extras|freediving\ pass\ benefits\ \&\ extras|freediving\ pass\ benefit\ \+\ extras|freediving\ pass\ benefits\ \+\ extras|plus\ freediving\ pass\ benefit|plus\ freediving\ pass\ benefits|plus\ freediving\ pass\ benefit\ program|plus\ freediving\ pass\ benefits\ program|also\ freediving\ pass\ benefit|also\ freediving\ pass\ benefits|also\ freediving\ pass\ benefit\ program|also\ freediving\ pass\ benefits\ program|our\ freediving\ pass\ benefit\ scheme|our\ freediving\ pass\ benefits\ scheme|our\ freediving\ pass\ benefit\ perk|our\ freediving\ pass\ benefits\ perk|your\ freediving\ pass\ benefits\ program|your\ freediving\ pass\ benefits\ plan|your\ freediving\ pass\ benefit\ package|your\ freediving\ pass\ benefits\ package|your\ freediving\ pass\ benefit\ scheme|your\ freediving\ pass\ benefits\ scheme|your\ freediving\ pass\ benefit\ perk|your\ freediving\ pass\ benefits\ perk|the\ freediving\ pass\ benefits\ program|the\ freediving\ pass\ benefits\ scheme|the\ freediving\ pass\ benefits\ perk|a\ freediving\ pass\ benefits\ scheme|a\ freediving\ pass\ benefits\ perk|free\ freediving\ pass\ benefit\ package|free\ freediving\ pass\ benefits\ package|free\ freediving\ pass\ benefit\ scheme|free\ freediving\ pass\ benefits\ scheme|free\ freediving\ pass\ benefit\ perk|free\ freediving\ pass\ benefits\ perk|staff\ freediving\ pass\ benefits\ program|staff\ freediving\ pass\ benefit\ plan|staff\ freediving\ pass\ benefits\ plan|staff\ freediving\ pass\ benefit\ package|staff\ freediving\ pass\ benefits\ package|staff\ freediving\ pass\ benefit\ scheme|staff\ freediving\ pass\ benefits\ scheme|staff\ freediving\ pass\ benefit\ perk|staff\ freediving\ pass\ benefits\ perk|employee\ freediving\ pass\ benefits\ plan|employee\ freediving\ pass\ benefit\ package|employee\ freediving\ pass\ benefits\ package|employee\ freediving\ pass\ benefit\ scheme|employee\ freediving\ pass\ benefits\ scheme|employee\ freediving\ pass\ benefit\ perk|employee\ freediving\ pass\ benefits\ perk|monthly\ freediving\ pass\ benefit\ scheme|monthly\ freediving\ pass\ benefits\ scheme|monthly\ freediving\ pass\ benefit\ perk|monthly\ freediving\ pass\ benefits\ perk|annual\ freediving\ pass\ benefits\ program|annual\ freediving\ pass\ benefits\ plan|annual\ freediving\ pass\ benefits\ package|annual\ freediving\ pass\ benefit\ scheme|annual\ freediving\ pass\ benefits\ scheme|annual\ freediving\ pass\ benefit\ perk|annual\ freediving\ pass\ benefits\ perk|generous\ freediving\ pass\ benefits\ plan|generous\ freediving\ pass\ benefits\ package|generous\ freediving\ pass\ benefit\ scheme|generous\ freediving\ pass\ benefits\ scheme|generous\ freediving\ pass\ benefit\ perk|generous\ freediving\ pass\ benefits\ perk|paid\ freediving\ pass\ benefit\ program|paid\ freediving\ pass\ benefits\ program|paid\ freediving\ pass\ benefit\ plan|paid\ freediving\ pass\ benefits\ plan|paid\ freediving\ pass\ benefit\ package|paid\ freediving\ pass\ benefits\ package|paid\ freediving\ pass\ benefit\ scheme|paid\ freediving\ pass\ benefits\ scheme|paid\ freediving\ pass\ benefit\ perk|paid\ freediving\ pass\ benefits\ perk|includes\ freediving\ pass\ benefits\ program|includes\ freediving\ pass\ benefit\ plan|includes\ freediving\ pass\ benefits\ plan|includes\ freediving\ pass\ benefit\ package|includes\ freediving\ pass\ benefits\ package|includes\ freediving\ pass\ benefit\ scheme|includes\ freediving\ pass\ benefits\ scheme|includes\ freediving\ pass\ benefit\ perk|includes\ freediving\ pass\ benefits\ perk|with\ freediving\ pass\ benefit\ program|with\ freediving\ pass\ benefits\ program|with\ freediving\ pass\ benefit\ plan|with\ freediving\ pass\ benefits\ plan|with\ freediving\ pass\ benefit\ package|with\ freediving\ pass\ benefits\ package|with\ freediving\ pass\ benefit\ scheme|with\ freediving\ pass\ benefits\ scheme|with\ freediving\ pass\ benefit\ perk|with\ freediving\ pass\ benefits\ perk|freediving\ pass\ benefit\ for\ fiances|freediving\ pass\ benefits\ for\ fiances|freediving\ pass\ benefit\ for\ fiancees|freediving\ pass\ benefits\ for\ fiancees|freediving\ pass\ benefit\ for\ roommates|freediving\ pass\ benefits\ for\ roommates|freediving\ pass\ benefit\ for\ housemates|freediving\ pass\ benefits\ for\ housemates|freediving\ pass\ benefit\ for\ neighbors|freediving\ pass\ benefits\ for\ neighbors|freediving\ pass\ benefit\ for\ neighbours|freediving\ pass\ benefits\ for\ neighbours|freediving\ pass\ benefit\ for\ guests|freediving\ pass\ benefits\ for\ guests|freediving\ pass\ benefit\ for\ visitors|freediving\ pass\ benefits\ for\ visitors|freediving\ pass\ benefit\ lounge|freediving\ pass\ benefits\ lounge|freediving\ pass\ benefit\ room|freediving\ pass\ benefits\ room|freediving\ pass\ benefit\ space|freediving\ pass\ benefits\ space|freediving\ pass\ benefit\ area|freediving\ pass\ benefits\ area|freediving\ pass\ benefit\ zone|freediving\ pass\ benefits\ zone|freediving\ pass\ benefit\ corner|freediving\ pass\ benefits\ corner|freediving\ pass\ benefit\ hub|freediving\ pass\ benefits\ hub|freediving\ pass\ benefit\ club|freediving\ pass\ benefits\ club|freediving\ pass\ benefit\ \$4000|freediving\ pass\ benefits\ \$4000|freediving\ pass\ benefit\ worth\ \$4000|freediving\ pass\ benefits\ worth\ \$4000|freediving\ pass\ benefit\ up\ to\ \$4000|freediving\ pass\ benefits\ up\ to\ \$4000|freediving\ pass\ benefit\ \$725|freediving\ pass\ benefits\ \$725|freediving\ pass\ benefit\ \$775|freediving\ pass\ benefits\ \$775|freediving\ pass\ benefit\ every\ fortnight|freediving\ pass\ benefits\ every\ fortnight|freediving\ pass\ benefit\ fortnightly|freediving\ pass\ benefits\ fortnightly|freediving\ pass\ benefit\ biweekly|freediving\ pass\ benefits\ biweekly|freediving\ pass\ benefit\ every\ two\ weeks|freediving\ pass\ benefits\ every\ two\ weeks|freediving\ pass\ benefit\ every\ two\ months|freediving\ pass\ benefits\ every\ two\ months|freediving\ pass\ benefit\~|freediving\ pass\ benefits\~|freediving\ pass\ benefit\*|freediving\ pass\ benefits\*|freediving\ pass\ benefit\ for\ landlords|freediving\ pass\ benefits\ for\ landlords|freediving\ pass\ benefit\ for\ landladies|freediving\ pass\ benefits\ for\ landladies|freediving\ pass\ benefit\ for\ tenants|freediving\ pass\ benefits\ for\ tenants|freediving\ pass\ benefit\ for\ renters|freediving\ pass\ benefits\ for\ renters|freediving\ pass\ benefit\ for\ homeowners|freediving\ pass\ benefits\ for\ homeowners|freediving\ pass\ benefit\ for\ residents|freediving\ pass\ benefits\ for\ residents|freediving\ pass\ benefit\ for\ occupants|freediving\ pass\ benefits\ for\ occupants|freediving\ pass\ benefit\ for\ dwellers|freediving\ pass\ benefits\ for\ dwellers|freediving\ pass\ benefit\ for\ lodgers|freediving\ pass\ benefits\ for\ lodgers|freediving\ pass\ benefit\ for\ boarders|freediving\ pass\ benefits\ for\ boarders|freediving\ pass\ benefit\ arena|freediving\ pass\ benefits\ arena|freediving\ pass\ benefit\ stadium|freediving\ pass\ benefits\ stadium|freediving\ pass\ benefit\ venue|freediving\ pass\ benefits\ venue|freediving\ pass\ benefit\ campus|freediving\ pass\ benefits\ campus|freediving\ pass\ benefit\ facility|freediving\ pass\ benefits\ facility|freediving\ pass\ benefit\ complex|freediving\ pass\ benefits\ complex|freediving\ pass\ benefit\ pavilion|freediving\ pass\ benefits\ pavilion|freediving\ pass\ benefit\ terrace|freediving\ pass\ benefits\ terrace|freediving\ pass\ benefit\ balcony|freediving\ pass\ benefits\ balcony|freediving\ pass\ benefit\ deck|freediving\ pass\ benefits\ deck|freediving\ pass\ benefit\ patio|freediving\ pass\ benefits\ patio|freediving\ pass\ benefit\ \$4500|freediving\ pass\ benefits\ \$4500|freediving\ pass\ benefit\ worth\ \$4500|freediving\ pass\ benefits\ worth\ \$4500|freediving\ pass\ benefit\ up\ to\ \$4500|freediving\ pass\ benefits\ up\ to\ \$4500|freediving\ pass\ benefit\ \$825|freediving\ pass\ benefits\ \$825|freediving\ pass\ benefit\ \$875|freediving\ pass\ benefits\ \$875|freediving\ pass\ benefit\ each\ quarter|freediving\ pass\ benefits\ each\ quarter|freediving\ pass\ benefit\ per\ quarter|freediving\ pass\ benefits\ per\ quarter|freediving\ pass\ benefit\ every\ semester|freediving\ pass\ benefits\ every\ semester|freediving\ pass\ benefit\ each\ semester|freediving\ pass\ benefits\ each\ semester|freediving\ pass\ benefit\ per\ semester|freediving\ pass\ benefits\ per\ semester|freediving\ pass\ benefit\ every\ trimester|freediving\ pass\ benefits\ every\ trimester|freediving\ pass\ benefit\^|freediving\ pass\ benefits\^|freediving\ pass\ benefit\#|freediving\ pass\ benefits\#|freediving\ pass\ benefit@|freediving\ pass\ benefits@|•freediving\ pass\ benefit|•freediving\ pass\ benefits|\*\ freediving\ pass\ benefit|\*\ freediving\ pass\ benefits|>\ freediving\ pass\ benefit|>\ freediving\ pass\ benefits|—\ freediving\ pass\ benefit|—\ freediving\ pass\ benefits|–\ freediving\ pass\ benefit|–\ freediving\ pass\ benefits|enjoy\ freediving\ pass\ benefit|enjoy\ freediving\ pass\ benefits|enjoy\ freediving\ pass\ benefit\ program|enjoy\ freediving\ pass\ benefits\ program|get\ freediving\ pass\ benefit|get\ freediving\ pass\ benefits|get\ freediving\ pass\ benefit\ program|get\ freediving\ pass\ benefits\ program|receive\ freediving\ pass\ benefit|receive\ freediving\ pass\ benefits|receive\ freediving\ pass\ benefit\ program|receive\ freediving\ pass\ benefits\ program|offering\ freediving\ pass\ benefit|offering\ freediving\ pass\ benefits|offering\ freediving\ pass\ benefit\ program|offering\ freediving\ pass\ benefits\ program|providing\ freediving\ pass\ benefit|providing\ freediving\ pass\ benefits|providing\ freediving\ pass\ benefit\ program|providing\ freediving\ pass\ benefits\ program|featuring\ freediving\ pass\ benefit|featuring\ freediving\ pass\ benefits|featuring\ freediving\ pass\ benefit\ program|featuring\ freediving\ pass\ benefits\ program|freediving\ pass\ benefit\ \&\ rewards|freediving\ pass\ benefits\ \&\ rewards|freediving\ pass\ benefit\ \+\ rewards|freediving\ pass\ benefits\ \+\ rewards|freediving\ pass\ benefit\ \&\ savings|freediving\ pass\ benefits\ \&\ savings|freediving\ pass\ benefit\ \+\ savings|freediving\ pass\ benefits\ \+\ savings|freediving\ pass\ benefit\ \&\ discounts|freediving\ pass\ benefits\ \&\ discounts|freediving\ pass\ benefit\ \+\ discounts|freediving\ pass\ benefits\ \+\ discounts|‹freediving\ pass\ benefit›|‹freediving\ pass\ benefits›|„freediving\ pass\ benefit“|„freediving\ pass\ benefits“|〈freediving\ pass\ benefit〉|〈freediving\ pass\ benefits〉|​freediving\ pass\ benefit|​freediving\ pass\ benefits|freediving\ pass\ benefit​|freediving\ pass\ benefits​|⁠freediving\ pass\ benefit|⁠freediving\ pass\ benefits|freediving\ pass\ benefit⁠|freediving\ pass\ benefits⁠|﻿freediving\ pass\ benefit|﻿freediving\ pass\ benefits|freediving\ pass\ benefit﻿|freediving\ pass\ benefits﻿|great\ freediving\ pass\ benefit|great\ freediving\ pass\ benefits|great\ freediving\ pass\ benefit\ program|discounted\ freediving\ pass\ benefit|discounted\ freediving\ pass\ benefits|discounted\ freediving\ pass\ benefit\ program|employer\-paid\ freediving\ pass\ benefit|employer\-paid\ freediving\ pass\ benefits|employer\-paid\ freediving\ pass\ benefit\ program|company\-paid\ freediving\ pass\ benefit|company\-paid\ freediving\ pass\ benefits|company\-paid\ freediving\ pass\ benefit\ program|exclusive\ freediving\ pass\ benefit|exclusive\ freediving\ pass\ benefits|exclusive\ freediving\ pass\ benefit\ program|premium\ freediving\ pass\ benefit|premium\ freediving\ pass\ benefits|premium\ freediving\ pass\ benefit\ program|freediving\ pass\ benefit\ after\ probation|freediving\ pass\ benefits\ after\ probation|freediving\ pass\ benefit\ for\ part\-time\ employees|freediving\ pass\ benefits\ for\ part\-time\ employees|freediving\ pass\ benefit\ for\ full\-time\ employees|freediving\ pass\ benefits\ for\ full\-time\ employees|freediving\ pass\ benefit\?\?|freediving\ pass\ benefits\?\?|freediving\ pass\ benefits!\?|freediving\ pass\ benefit\ for\ customers|freediving\ pass\ benefits\ for\ customers|freediving\ pass\ benefit\ for\ clients|freediving\ pass\ benefits\ for\ clients|freediving\ pass\ benefits\ for\ members|freediving\ pass\ benefit\ for\ subscribers|freediving\ pass\ benefits\ for\ subscribers|freediving\ pass\ benefit\ for\ patrons|freediving\ pass\ benefits\ for\ patrons|freediving\ pass\ benefit\ for\ shoppers|freediving\ pass\ benefits\ for\ shoppers|freediving\ pass\ benefit\ for\ buyers|freediving\ pass\ benefits\ for\ buyers|freediving\ pass\ benefit\ for\ users|freediving\ pass\ benefits\ for\ users|freediving\ pass\ benefit\ studio|freediving\ pass\ benefits\ studio|freediving\ pass\ benefit\ gymnasium|freediving\ pass\ benefits\ gymnasium|freediving\ pass\ benefit\ courtyard|freediving\ pass\ benefits\ courtyard|freediving\ pass\ benefit\ garden|freediving\ pass\ benefits\ garden|freediving\ pass\ benefit\ rooftop|freediving\ pass\ benefits\ rooftop|freediving\ pass\ benefit\ clubhouse|freediving\ pass\ benefits\ clubhouse|freediving\ pass\ benefit\ lodge|freediving\ pass\ benefits\ lodge|freediving\ pass\ benefit\ resort|freediving\ pass\ benefits\ resort|freediving\ pass\ benefit\ \$5000|freediving\ pass\ benefits\ \$5000|freediving\ pass\ benefit\ worth\ \$5000|freediving\ pass\ benefits\ worth\ \$5000|freediving\ pass\ benefit\ up\ to\ \$5000|freediving\ pass\ benefits\ up\ to\ \$5000|freediving\ pass\ benefit\ \$925|freediving\ pass\ benefits\ \$925|freediving\ pass\ benefit\ \$975|freediving\ pass\ benefits\ \$975|freediving\ pass\ benefit\ per\ annum|freediving\ pass\ benefits\ per\ annum|freediving\ pass\ benefit\ each\ trimester|freediving\ pass\ benefits\ each\ trimester|freediving\ pass\ benefit\ per\ trimester|freediving\ pass\ benefits\ per\ trimester|freediving\ pass\ benefit\ every\ academic\ year|freediving\ pass\ benefits\ every\ academic\ year|freediving\ pass\ benefit\ each\ academic\ year|freediving\ pass\ benefits\ each\ academic\ year|claim\ freediving\ pass\ benefit|claim\ freediving\ pass\ benefits|redeem\ freediving\ pass\ benefit|redeem\ freediving\ pass\ benefits|unlock\ freediving\ pass\ benefit|unlock\ freediving\ pass\ benefits|access\ freediving\ pass\ benefit|access\ freediving\ pass\ benefits|explore\ freediving\ pass\ benefit|explore\ freediving\ pass\ benefits|discover\ freediving\ pass\ benefit|discover\ freediving\ pass\ benefits|freediving\ pass\ benefit\ \&\ bonuses|freediving\ pass\ benefits\ \&\ bonuses|freediving\ pass\ benefit\ \+\ bonuses|freediving\ pass\ benefits\ \+\ bonuses|freediving\ pass\ benefit\ \&\ offers|freediving\ pass\ benefits\ \&\ offers|freediving\ pass\ benefit\ \+\ offers|freediving\ pass\ benefits\ \+\ offers|freediving\ pass\ benefit\ \&\ deals|freediving\ pass\ benefits\ \&\ deals|freediving\ pass\ benefit\ \+\ deals|freediving\ pass\ benefits\ \+\ deals|《freediving\ pass\ benefit》|《freediving\ pass\ benefits》|「freediving\ pass\ benefit」|「freediving\ pass\ benefits」|【freediving\ pass\ benefit】|【freediving\ pass\ benefits】|freediving\ pass\ benefit%|freediving\ pass\ benefits%|amazing\ freediving\ pass\ benefit|amazing\ freediving\ pass\ benefits|amazing\ freediving\ pass\ benefit\ program|wonderful\ freediving\ pass\ benefit|wonderful\ freediving\ pass\ benefits|wonderful\ freediving\ pass\ benefit\ program|outstanding\ freediving\ pass\ benefit|outstanding\ freediving\ pass\ benefits|outstanding\ freediving\ pass\ benefit\ program|exceptional\ freediving\ pass\ benefit|exceptional\ freediving\ pass\ benefits|exceptional\ freediving\ pass\ benefit\ program|special\ freediving\ pass\ benefit|special\ freediving\ pass\ benefits|special\ freediving\ pass\ benefit\ program|unique\ freediving\ pass\ benefit|unique\ freediving\ pass\ benefits|unique\ freediving\ pass\ benefit\ program|\$200\ freediving\ pass\ benefit|\$200\ freediving\ pass\ benefits|\$500\ freediving\ pass\ benefit|\$500\ freediving\ pass\ benefits|freediving\ pass\ benefit\ up\ to\ \$500|freediving\ pass\ benefits\ up\ to\ \$500|freediving\ pass\ benefit\ on\ fridays|freediving\ pass\ benefits\ on\ fridays|freediving\ pass\ benefit\ on\ weekends|freediving\ pass\ benefits\ on\ weekends|freediving\ pass\ benefit\ every\ friday|freediving\ pass\ benefit\ each\ friday|freediving\ pass\ benefit\ for\ athletes|freediving\ pass\ benefits\ for\ athletes|freediving\ pass\ benefit\ for\ players|freediving\ pass\ benefits\ for\ players|freediving\ pass\ benefit\ for\ coaches|freediving\ pass\ benefits\ for\ coaches|freediving\ pass\ benefit\ for\ referees|freediving\ pass\ benefits\ for\ referees|freediving\ pass\ benefit\ for\ spectators|freediving\ pass\ benefits\ for\ spectators|freediving\ pass\ benefit\ for\ fans|freediving\ pass\ benefits\ for\ fans|freediving\ pass\ benefit\ for\ supporters|freediving\ pass\ benefits\ for\ supporters|freediving\ pass\ benefit\ field|freediving\ pass\ benefits\ field|freediving\ pass\ benefit\ court|freediving\ pass\ benefits\ court|freediving\ pass\ benefit\ pitch|freediving\ pass\ benefits\ pitch|freediving\ pass\ benefit\ rink|freediving\ pass\ benefits\ rink|freediving\ pass\ benefit\ pool|freediving\ pass\ benefits\ pool|freediving\ pass\ benefit\ track|freediving\ pass\ benefits\ track|freediving\ pass\ benefit\ trail|freediving\ pass\ benefits\ trail|freediving\ pass\ benefit\ beach|freediving\ pass\ benefits\ beach|freediving\ pass\ benefit\ \$5500|freediving\ pass\ benefits\ \$5500|freediving\ pass\ benefit\ worth\ \$5500|freediving\ pass\ benefits\ worth\ \$5500|freediving\ pass\ benefit\ up\ to\ \$5500|freediving\ pass\ benefits\ up\ to\ \$5500|freediving\ pass\ benefit\ \$1025|freediving\ pass\ benefits\ \$1025|freediving\ pass\ benefit\ \$1075|freediving\ pass\ benefits\ \$1075|freediving\ pass\ benefit\ each\ season|freediving\ pass\ benefits\ each\ season|freediving\ pass\ benefit\ per\ season|freediving\ pass\ benefits\ per\ season|freediving\ pass\ benefit\ every\ term|freediving\ pass\ benefits\ every\ term|freediving\ pass\ benefit\ each\ term|freediving\ pass\ benefits\ each\ term|freediving\ pass\ benefit\ per\ term|freediving\ pass\ benefits\ per\ term|join\ freediving\ pass\ benefit|join\ freediving\ pass\ benefits|try\ freediving\ pass\ benefit|try\ freediving\ pass\ benefits|book\ freediving\ pass\ benefit|book\ freediving\ pass\ benefits|reserve\ freediving\ pass\ benefit|reserve\ freediving\ pass\ benefits|schedule\ freediving\ pass\ benefit|schedule\ freediving\ pass\ benefits|attend\ freediving\ pass\ benefit|attend\ freediving\ pass\ benefits|freediving\ pass\ benefit\ \&\ prizes|freediving\ pass\ benefits\ \&\ prizes|freediving\ pass\ benefit\ \+\ prizes|freediving\ pass\ benefits\ \+\ prizes|freediving\ pass\ benefit\ \&\ gifts|freediving\ pass\ benefits\ \&\ gifts|freediving\ pass\ benefit\ \+\ gifts|freediving\ pass\ benefits\ \+\ gifts|freediving\ pass\ benefit\ \&\ treats|freediving\ pass\ benefits\ \&\ treats|freediving\ pass\ benefit\ \+\ treats|freediving\ pass\ benefits\ \+\ treats|〔freediving\ pass\ benefit〕|〔freediving\ pass\ benefits〕|『freediving\ pass\ benefit』|『freediving\ pass\ benefits』|freediving\ pass\ benefit_|freediving\ pass\ benefits_|freediving\ pass\ benefit>|freediving\ pass\ benefits>|our\ weekly\ freediving\ pass\ benefit|our\ weekly\ freediving\ pass\ benefits|our\ monthly\ freediving\ pass\ benefit|our\ monthly\ freediving\ pass\ benefits|freediving\ pass\ benefits\ of\ \$75|weekly\ freediving\ pass\ benefits\ package|freediving\ pass\ benefit\ for\ casual\ staff|freediving\ pass\ benefits\ for\ casual\ staff|freediving\ pass\ benefit\ for\ agency\ staff|freediving\ pass\ benefits\ for\ agency\ staff|freediving\ pass\ benefit\ for\ associates|freediving\ pass\ benefits\ for\ associates|freediving\ pass\ benefit\ for\ consultants|freediving\ pass\ benefits\ for\ consultants|freediving\ pass\ benefit\ for\ bar\ staff|freediving\ pass\ benefits\ for\ bar\ staff|freediving\ pass\ benefit\ for\ leadership|freediving\ pass\ benefits\ for\ leadership|freediving\ pass\ benefit\ for\ supervisors|freediving\ pass\ benefits\ for\ supervisors|freediving\ pass\ benefit\ of\ 200\ dollars|freediving\ pass\ benefits\ of\ 200\ dollars|freediving\ pass\ benefit\ for\ employees\ only|freediving\ pass\ benefits\ for\ employees\ only|freediving\ pass\ benefit\ up\ to\ \$50|freediving\ pass\ benefits\ up\ to\ \$50|freediving\ pass\ benefit\ \$50|freediving\ pass\ benefits\ \$50|freediving\ pass\ benefit\ \-\ free|freediving\ pass\ benefits\ \-\ free|freediving\ pass\ benefit\ starting\ now|freediving\ pass\ benefits\ starting\ now|unlimited\ freediving\ pass\ benefit|unlimited\ freediving\ pass\ benefits|unlimited\ freediving\ pass\ benefit\ program|full\ freediving\ pass\ benefit|full\ freediving\ pass\ benefits|full\ freediving\ pass\ benefit\ program|comprehensive\ freediving\ pass\ benefit|comprehensive\ freediving\ pass\ benefits|comprehensive\ freediving\ pass\ benefit\ program|onsite\ freediving\ pass\ benefit|onsite\ freediving\ pass\ benefits|onsite\ freediving\ pass\ benefit\ program|on\-site\ freediving\ pass\ benefit|on\-site\ freediving\ pass\ benefits|on\-site\ freediving\ pass\ benefit\ program|freediving\ pass\ benefit\ programme|freediving\ pass\ benefits\ programme|freediving\ pass\ benefit\ programmes|freediving\ pass\ benefit\ \(annual\)|freediving\ pass\ benefits\ \(annual\)|freediving\ pass\ benefit\ covered|freediving\ pass\ benefits\ covered|freediving\ pass\ benefit\ upon\ joining|freediving\ pass\ benefits\ upon\ joining|freediving\ pass\ benefit\ on\ joining|freediving\ pass\ benefit\ when\ you\ join|freediving\ pass\ benefit\ program:|freediving\ pass\ benefit\ program\?|freediving\ pass\ benefits\ program:|\*\*freediving\ pass\ benefit\ program\*\*|\*freediving\ pass\ benefit\ program\*|freediving\ pass\ benefit\ deals|freediving\ pass\ benefit\ offers|freediving\ pass\ benefits\ deals|freediving\ pass\ benefits\ offers|freediving\ pass\ benefit\ included\?|freediving\ pass\ benefits\ included\?|freediving\ passes\ benefit|freediving\ passes\ benefits|freediving\ pass\ benefit\ guaranteed|freediving\ pass\ benefits\ guaranteed|freediving\ pass\ benefit\ on\ us|freediving\ pass\ benefits\ on\ us|freediving\ pass\ benefit\ too|freediving\ pass\ benefits\ too|freediving\ pass\ benefit\ in\ pay|freediving\ pass\ benefits\ in\ pay|freediving\ pass\ benefit\ \(level\ 2\)|freediving\ pass\ benefits\ \(level\ 2\)|freediving\ pass\ benefit\ level\ 2|freediving\ pass\ benefits\ level\ 2|freediving\ pass\ benefit\ \(level\ 3\)|freediving\ pass\ benefit\ level\ 3)[.!)]?$/.test(x));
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
