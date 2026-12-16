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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:vigoro\ ticket\ benefit|vigoro\ ticket\ benefit\ program|vigoro\ ticket\ provided\ benefit|vigoro\ ticket\ allowance\ benefit|vigoro\ ticket\ stipend\ benefit|vigoro\ ticket\ coverage\ benefit|vigoro\ ticket\ perk\ benefit\ program|vigoro\ ticket\ access\ benefit\ program|vigoro\ ticket\ benefit\ provided|employee\ vigoro\ ticket\ benefit|vigoro\ ticket\ benefit\ program\ provided|vigoro\ ticket\ benefits|vigoro\ ticket\ benefit\ included|vigoro\ ticket\ benefit\ package|includes\ vigoro\ ticket\ benefit|free\ vigoro\ ticket\ benefit|vigoro\ ticket\ benefit\-program|vigoro\-ticket\ benefit\-program|vigoro\ ticket\ benefit\ plan|vigoro\ ticket\ benefit\ offered|vigoro\ ticket\ benefits\ program|vigoro\ ticket\-benefit|vigoro\-ticket\ benefit|vigoro\-ticket\-benefit|vigoro\ ticket\-benefit\ program|vigoro\ ticket\ benefits\ package|employee\ vigoro\ ticket\ benefits|vigoro\ ticket\ benefits\ included|vigoro\-ticket\ benefits|vigoro\ ticket\ benefits\ plan|vigoro\ ticket\ benefits\ offered|includes\ vigoro\ ticket\ benefits|free\ vigoro\ ticket\ benefits|a\ vigoro\ ticket\ benefit|the\ vigoro\ ticket\ benefit|\(vigoro\ ticket\ benefit\)|vigoro\ ticket\ benefit\?|vigoro\ ticket\ benefit:|vigoro\ ticket\ benefits\ program\ provided|vigoro–ticket\ benefit|a\ vigoro\ ticket\ benefits|the\ vigoro\ ticket\ benefits|free\ vigoro\ ticket\ benefits\ program|includes\ vigoro\ ticket\ benefit\ program|free\ vigoro\ ticket\ benefit\ program|vigoro\ ticket\ benefit\ available|vigoro\ ticket\ benefits\ available|employee\ vigoro\ ticket\ benefits\ program|our\ vigoro\ ticket\ benefit|with\ vigoro\ ticket\ benefit|vigoro\ ticket–benefit|vigoro\ ticket\ benefit\ for\ employees|vigoro\ ticket\ benefits\ for\ employees|vigoro\ ticket\ benefit\ for\ all\ employees|vigoro\ ticket\ benefits\ for\ all\ employees|vigoro\ ticket\ benefit\ for\ staff|vigoro\ ticket\ benefits\ for\ staff|vigoro\ ticket\ benefit\ for\ all\ staff|vigoro\ ticket\ benefits\ for\ all\ staff|vigoro—ticket\ benefit|vigoro\ ticket—benefit|vigoro—ticket\ benefits|vigoro\ ticket—benefits|vigoro–ticket\ benefits|vigoro\ ticket–benefits|vigoro\ ticket\-benefits|vigoro\-ticket\-benefits|vigoro\ ticket\-benefits\ program|vigoro\-ticket\ benefits\ program|vigoro\-ticket\ benefit\ program|vigoro\-ticket\ benefit\ plan|vigoro\-ticket\ benefits\ plan|vigoro\ ticket\ benefit\ programs|vigoro\ ticket\ benefits\ programs|vigoro\ ticket\ benefits\-program|vigoro–ticket\ benefit\ program|vigoro—ticket\ benefit\ program|a\ vigoro\ ticket\ benefit\ program|the\ vigoro\ ticket\ benefit\ program|a\ vigoro\ ticket\ benefits\ program|vigoro–ticket–benefit|vigoro–ticket–benefits|vigoro—ticket—benefit|vigoro\ ticket\ benefit\ for\ team|vigoro\ ticket\ benefits\ for\ team|vigoro\ ticket\ benefit\ for\ the\ team|vigoro\ ticket\ benefits\ for\ the\ team|including\ vigoro\ ticket\ benefit|including\ vigoro\ ticket\ benefits|includes\ a\ vigoro\ ticket\ benefit|includes\ the\ vigoro\ ticket\ benefit|including\ a\ vigoro\ ticket\ benefit|including\ the\ vigoro\ ticket\ benefit|your\ vigoro\ ticket\ benefit|vigoro\ ticket\ benefit\ packages|vigoro\ ticket\ benefit\ plans|vigoro\ ticket\ benefits\ packages|vigoro\ ticket\ benefits\ plans|vigoro\ ticket\ benefit\ for\ everyone|vigoro\ ticket\ benefits\ for\ everyone|vigoro\ ticket\ benefit\ for\ members|vigoro\ ticket\ benefit\ for\ workers|vigoro—ticket—benefits|vigoro\ ticket\ benefit\ for\ team\ members|vigoro\ ticket\ benefits\ for\ team\ members|vigoro\ ticket\ benefit\ for\ colleagues|vigoro\ ticket\ benefits\ for\ colleagues|vigoro\ ticket\ benefit\ for\ teammates|vigoro\ ticket\ benefits\ for\ teammates|vigoro\ ticket\ benefits\ for\ workers|vigoro\ ticket\ benefit\ for\ all\ workers|vigoro\ ticket\ benefit\ for\ personnel|vigoro\ ticket\ benefits\ for\ personnel|vigoro\ ticket\ benefits\ for\ all\ workers|vigoro\ ticket\ benefit\ for\ all\ colleagues|vigoro\ ticket\ benefit\ for\ all\ teammates|vigoro\ ticket\ benefits\ for\ all\ teammates|vigoro\ ticket\ benefit\ for\ all\ personnel|vigoro\ ticket\ benefits\ for\ all\ personnel|vigoro\ ticket\ benefits\ for\ all\ members|vigoro\ ticket\ benefit\ for\ all\ members|vigoro\ ticket\ benefit\ program\ for\ employees|vigoro\ ticket\ benefits\ program\ for\ employees|vigoro\ ticket\ benefit\ plan\ for\ staff|vigoro\ ticket\ benefits\ plan\ for\ staff|vigoro\ ticket\ benefit\ program\ for\ staff|vigoro\ ticket\ benefit\ plan\ for\ employees|vigoro\ ticket\ benefits\ program\ for\ staff|vigoro\ ticket\ benefits\ plan\ for\ employees|vigoro\ ticket\ benefit\ for\ our\ staff|vigoro\ ticket\ benefits\ for\ our\ staff|vigoro\ ticket\ benefit\ for\ our\ team|vigoro\ ticket\ benefits\ for\ our\ team|vigoro\ ticket\ benefit\ for\ our\ employees|employee\ vigoro\ ticket\ benefit\ program|employee\ vigoro\ ticket\ benefit\ plan|employees\ vigoro\ ticket\ benefit\ program|staff\ vigoro\ ticket\ benefit\ program|monthly\ vigoro\ ticket\ benefit|monthly\ vigoro\ ticket\ benefits|monthly\ vigoro\ ticket\ benefit\ program|monthly\ vigoro\ ticket\ benefits\ program|monthly\ vigoro\ ticket\ benefit\ plan|monthly\ vigoro\ ticket\ benefits\ plan|free\ vigoro\ ticket\ benefit\ plan|free\ vigoro\ ticket\ benefits\ plan|vigoro\ ticket\ benefit\ plan\ provided|vigoro\ ticket\ benefits\ plan\ provided|vigoro\ ticket\ benefit\ package\ provided|our\ vigoro\ ticket\ benefits|vigoro\-ticket\ benefit\ for\ staff|vigoro\-ticket\ benefits\ for\ staff|vigoro\-ticket\ benefit\ for\ employees|vigoro\-ticket\ benefit\ for\ team|vigoro\-ticket\ benefit\ for\ all\ employees|vigoro\-ticket\ benefit\ for\ all\ staff|vigoro\ ticket\ benefit\ for\ contractors|vigoro\ ticket\ benefits\ for\ contractors|vigoro\ ticket\ benefit\ scheme|vigoro\ ticket\ benefits\ scheme|a\ vigoro\-ticket\-benefit|a\ vigoro\-ticket\ benefit|a\ vigoro\ ticket\-benefit|the\ vigoro\-ticket\-benefit|the\ vigoro\-ticket\ benefits|the\ vigoro\ ticket\-benefits|the\ vigoro\-ticket\-benefits|vigoro\-ticket\ benefits\ programs|vigoro\-ticket\-benefits\ programs|vigoro\ ticket\-benefits\ programs|annual\ vigoro\ ticket\ benefit|annual\ vigoro\ ticket\ benefits|annual\ vigoro\ ticket\ benefit\ program|annual\ vigoro\ ticket\ benefit\ plan|vigoro\ ticket\ benefit\ for\ interns|vigoro\ ticket\ benefits\ for\ interns|vigoro\ ticket\ benefit\ program\ for\ interns|generous\ vigoro\ ticket\ benefit|generous\ vigoro\ ticket\ benefits|vigoro\ ticket\ benefit\ for\ you|vigoro\ ticket\ benefits\ for\ you|with\ a\ vigoro\ ticket\ benefit|with\ a\ vigoro\ ticket\ benefits|vigoro\ ticket\ benefit\ program\ for\ team|vigoro\ ticket\ benefits\ program\ for\ team|vigoro\ ticket\ benefit\ plan\ for\ team|vigoro\ ticket\ benefits\ plan\ for\ team|vigoro\ ticket\ benefit\ program\ for\ the\ team|vigoro\ ticket\ benefit\ plan\ for\ the\ team|vigoro\ ticket\ benefit\ program\ for\ our\ team|vigoro\ ticket\ benefit\ plan\ for\ our\ team|vigoro\ ticket\ benefit\ package\ for\ team|vigoro\ ticket\ benefits\ package\ for\ team|vigoro\ ticket\ benefit\ programs\ for\ team|vigoro\ ticket\ benefit\ plans\ for\ team|vigoro\ ticket\ benefit\ for\ new\ hires|vigoro\ ticket\ benefits\ for\ new\ hires|vigoro\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ vigoro\ ticket\ benefit|quarterly\ vigoro\ ticket\ benefits|quarterly\ vigoro\ ticket\ benefit\ program|quarterly\ vigoro\ ticket\ benefit\ plan|vigoro\ tickets\ benefit|vigoro\ tickets\ benefits|vigoro\ ticket\ benefit\ monthly|vigoro\ ticket\ benefits\ monthly|wellness\ vigoro\ ticket\ benefit|vigoro\ ticket\ benefit\.\.\.|vigoro\ ticket\ benefit\ program\ for\ all\ employees|vigoro\ ticket\ benefit\ plan\ for\ all\ staff|vigoro\ ticket\ benefit\ package\ for\ employees|vigoro\ ticket\ benefit\ program\ for\ contractors|vigoro\ ticket\ benefit\ scheme\ for\ employees|vigoro\ ticket\ benefit\ for\ all\ team\ members|vigoro\ ticket\ benefit\ available\ for\ employees|vigoro\ ticket\ benefit\ included\ for\ staff|vigoro\ ticket\ benefit\ stipend|vigoro\ ticket\ benefit\ of\ \$100|vigoro\ ticket\ benefits\ program\ for\ all\ employees|vigoro\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ vigoro\ ticket\ benefit|free\ monthly\ vigoro\ ticket\ benefits|monthly\ free\ vigoro\ ticket\ benefit|free\ weekly\ vigoro\ ticket\ benefit|free\ annual\ vigoro\ ticket\ benefit|free\ quarterly\ vigoro\ ticket\ benefit|weekly\ vigoro\ ticket\ benefit|weekly\ vigoro\ ticket\ benefits|daily\ vigoro\ ticket\ benefit|daily\ vigoro\ ticket\ benefits|generous\ vigoro\ ticket\ benefit\ program|generous\ vigoro\ ticket\ benefits\ program|generous\ vigoro\ ticket\ benefit\ plan|generous\ vigoro\ ticket\ benefit\ package|monthly\ vigoro\ ticket\ benefit\ package|monthly\ vigoro\ ticket\ benefits\ package|annual\ vigoro\ ticket\ benefit\ package|quarterly\ vigoro\ ticket\ benefit\ package|weekly\ vigoro\ ticket\ benefit\ package|monthly\ vigoro\ ticket\ stipend\ benefit|vigoro\ ticket\ benefit\ entitlement|vigoro\ ticket\ benefits\ entitlement|vigoro\ ticket\ benefit\ offer|vigoro\ ticket\ benefits\ offer|vigoro\ ticket\ benefit\ perk|vigoro\ ticket\ benefits\ perk|vigoro\ ticket\ benefit\ available\ for\ staff|vigoro\ ticket\ benefit\ \(included\)|vigoro\ ticket\ benefits\ \(included\)|free\ vigoro\ ticket\ benefit\ for\ staff|free\ vigoro\ ticket\ benefits\ for\ staff|free\ vigoro\ ticket\ benefit\ for\ employees|free\ vigoro\ ticket\ benefits\ for\ employees|free\ vigoro\ ticket\ benefit\ for\ team|free\ vigoro\ ticket\ benefit\ for\ all\ staff|free\ vigoro\ ticket\ benefit\ for\ our\ staff|free\ vigoro\ ticket\ benefit\ for\ our\ team|our\ vigoro\ ticket\ benefit\ program|our\ vigoro\ ticket\ benefits\ program|our\ vigoro\ ticket\ benefit\ plan|our\ vigoro\ ticket\ benefits\ plan|our\ vigoro\ ticket\ benefit\ package|our\ vigoro\ ticket\ benefits\ package|your\ vigoro\ ticket\ benefit\ program|your\ vigoro\ ticket\ benefit\ plan|vigoro\ ticket\ benefit\ for\ remote\ staff|vigoro\ ticket\ benefits\ for\ remote\ staff|vigoro\ ticket\ benefit\ for\ remote\ employees|vigoro\ ticket\ benefits\ for\ remote\ employees|vigoro\ ticket\ benefit\ for\ remote\ team|vigoro\ ticket\ benefit\ for\ remote\ workers|vigoro\ ticket\ benefit\ for\ remote\ team\ members|remote\ vigoro\ ticket\ benefit|remote\ vigoro\ ticket\ benefits|remote\ vigoro\ ticket\ benefit\ program|vigoro\ ticket\ benefit\ for\ hybrid\ staff|vigoro\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ vigoro\ ticket\ benefit|vigoro\ ticket\ benefit\ for\ on\-site\ staff|staff\ vigoro\ ticket\ benefit|staff\ vigoro\ ticket\ benefits|vigoro\ ticket\ benefit\ schemes|vigoro\ ticket\ benefits\ schemes|vigoro\ ticket\ benefit\ of\ \$50|vigoro\ ticket\ benefits\ of\ \$50|vigoro\ ticket\ benefit\ of\ \$25|vigoro\ ticket\ benefit\ of\ \$200|monthly\ free\ vigoro\ ticket\ benefits|free\ monthly\ vigoro\ ticket\ benefit\ program|with\ vigoro\ ticket\ benefits|with\ the\ vigoro\ ticket\ benefit|with\ the\ vigoro\ ticket\ benefits|our\ vigoro\ ticket\ benefit\ for\ staff|our\ vigoro\ ticket\ benefits\ for\ staff|our\ vigoro\ ticket\ benefit\ for\ employees|our\ vigoro\ ticket\ benefit\ for\ team|your\ vigoro\ ticket\ benefit\ for\ staff|vigoro\ ticket\ benefits\ provided|vigoro\ ticket\ benefit\ provided\ for\ staff|weekly\ vigoro\ ticket\ benefit\ program|weekly\ vigoro\ ticket\ benefits\ program|weekly\ vigoro\ ticket\ benefit\ plan|daily\ vigoro\ ticket\ benefit\ program|vigoro\ ticket\ benefit\ for\ part\-timers|vigoro\ ticket\ benefits\ for\ part\-timers|vigoro\ ticket\ benefit\ for\ part\-time\ staff|vigoro\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ vigoro\ ticket\ benefit|complimentary\ vigoro\ ticket\ benefits|vigoro\ ticket\ benefit\ for\ vendors|vigoro\ ticket\ benefits\ for\ vendors|vigoro\ ticket\ benefit\ onsite|vigoro\ ticket\ benefits\ onsite|vigoro\ ticket\ benefit\ on\-site|vigoro\ ticket\ benefit\ for\ seasonal\ staff|vigoro\ ticket\ benefits\ for\ seasonal\ staff|vigoro\ ticket\ benefit\ for\ temporary\ staff|vigoro\ ticket\ benefits\ for\ temporary\ staff|vigoro\ ticket\ benefit\ for\ contract\ staff|vigoro\ ticket\ benefits\ for\ contract\ staff|vigoro\ ticket\ benefits\ for\ on\-site\ staff|vigoro\ ticket\ benefits\ for\ on\-site\ employees|vigoro\ ticket\ benefits\ for\ hybrid\ staff|vigoro\ ticket\ benefits\ for\ hybrid\ employees|vigoro\ ticket\ benefit\ for\ hybrid\ team|vigoro\ ticket\ benefits\ for\ hybrid\ team|vigoro\ ticket\ benefits\ for\ remote\ workers|vigoro\ ticket\ benefit\ for\ on\-site\ team|vigoro\ ticket\ benefits\ for\ on\-site\ team|vigoro\ ticket\ benefit\ for\ on\-site\ workers|vigoro\ ticket\ benefits\ for\ on\-site\ workers|vigoro\ ticket\ benefit\ included\ for\ everyone|vigoro\ ticket\ benefits\ included\ for\ everyone|vigoro\ ticket\ benefit\ \(free\)|vigoro\ ticket\ benefits\ \(free\)|vigoro\ ticket\ benefit\ for\ seasonal\ employees|vigoro\ ticket\ benefit\ for\ temporary\ employees|seasonal\ vigoro\ ticket\ benefit|temporary\ vigoro\ ticket\ benefit|vigoro\ ticket\ benefit\ for\ seasonal\ workers|vigoro\ ticket\ benefits\ for\ seasonal\ workers|vigoro\ ticket\ benefit\ for\ contract\ workers|vigoro\ ticket\ benefits\ for\ contract\ workers|vigoro\ ticket\ benefit\ for\ hybrid\ workers|vigoro\ ticket\ benefits\ for\ hybrid\ workers|vigoro\ ticket\ benefit\ options|vigoro\ ticket\ benefits\ options|vigoro\ ticket\ benefit\ option|vigoro\ ticket\ benefit\ for\ volunteers|vigoro\ ticket\ benefits\ for\ volunteers|vigoro\ ticket\ benefits\?|vigoro\ ticket\ benefits:|vigoro\ ticket\ benefits\.|vigoro\ ticket\ benefits!|vigoro\ ticket\ benefits\)|vigoro\ ticket\ benefit\ included\ for\ all|employees\ vigoro\ ticket\ benefit|employees\ vigoro\ ticket\ benefits|a\ vigoro\ ticket\ benefit\ for\ employees|a\ vigoro\ ticket\ benefit\ for\ staff|the\ vigoro\ ticket\ benefit\ for\ employees|the\ vigoro\ ticket\ benefit\ for\ staff|vigoro\ ticket\ benefit\ for\ the\ whole\ team|vigoro\ ticket\ benefits\ for\ the\ whole\ team|vigoro\ ticket\ benefit\ for\ everybody|vigoro\ ticket\ benefits\ for\ everybody|paid\ vigoro\ ticket\ benefit|paid\ vigoro\ ticket\ benefits|vigoro\ ticket\ benefit\ reimbursement|vigoro\ ticket\ benefits\ reimbursement|vigoro\ ticket\ benefit\ for\ new\ staff|vigoro\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ vigoro\ ticket\ benefit|includes\ generous\ vigoro\ ticket\ benefit|vigoro\ ticket\ benefit\ for\ new\ employees|vigoro\ ticket\ benefits\ for\ new\ employees|vigoro\ ticket\ benefit\ for\ all|vigoro\ ticket\ benefits\ for\ all|vigoro\ ticket\ benefit\ for\ the\ staff|vigoro\ ticket\ benefits\ for\ the\ staff|vigoro\ ticket\ benefit\ for\ the\ employees|vigoro\ ticket\ benefits\ for\ the\ employees|vigoro\ ticket\ benefit\ for\ people|vigoro\ ticket\ benefits\ for\ people|vigoro\ ticket\ benefit\ for\ the\ office|vigoro\ ticket\ benefits\ for\ the\ office|offers\ vigoro\ ticket\ benefit|offers\ vigoro\ ticket\ benefits|vigoro\ ticket\ benefit\ at\ no\ cost|vigoro\ ticket\ benefits\ at\ no\ cost|vigoro\ ticket\ benefit\ annually|vigoro\ ticket\ benefits\ annually|vigoro\ ticket\ benefit\ yearly|vigoro\ ticket\ benefits\ yearly|vigoro\ ticket\ benefit\ for\ staff\ members|vigoro\ ticket\ benefits\ for\ staff\ members|vigoro\ ticket\ benefit\ of\ \$75|vigoro\ ticket\ benefit\ of\ \$150|vigoro\ ticket\ benefit\ of\ \$1000|yearly\ vigoro\ ticket\ benefit|yearly\ vigoro\ ticket\ benefits|we\ offer\ a\ vigoro\ ticket\ benefit|we\ offer\ vigoro\ ticket\ benefit|vigoro\ ticket\ benefit\ applies|vigoro\ ticket\ benefits\ apply|vigoro\ ticket\ benefit\ eligibility|vigoro\ ticket\ benefits\ eligibility|vigoro\ ticket\ benefit\ for\ freelancers|vigoro\ ticket\ benefits\ for\ freelancers|vigoro\ ticket\ benefit\ for\ gig\ workers|vigoro\ ticket\ benefit\ for\ shift\ workers|vigoro\ ticket\ benefit\ for\ night\ staff|vigoro\ ticket\ benefit\ for\ weekend\ staff|vigoro\ ticket\ benefit\ for\ hourly\ staff|vigoro\ ticket\ benefit\ for\ managers|vigoro\ ticket\ benefit\ for\ directors|vigoro\ ticket\ benefit\ for\ drivers|vigoro\ ticket\ benefit\ for\ nurses|vigoro\ ticket\ benefit\ for\ trainees|vigoro\ ticket\ benefit\ for\ part\-time\ workers|vigoro\ ticket\ benefits\ for\ part\-time\ workers|vigoro\ ticket\ benefit\ for\ full\-time\ workers|vigoro\ ticket\ benefits\ for\ full\-time\ workers|vigoro\ ticket\ benefit\ for\ our\ contractors|vigoro\ ticket\ benefits\ for\ our\ contractors|vigoro\ ticket\ benefit\ of\ \$250|vigoro\ ticket\ benefit\ of\ \$300|vigoro\ ticket\ benefit\ worth\ \$100|vigoro\ ticket\ benefit\ worth\ \$500|vigoro\ ticket\ benefit\ up\ to\ \$100|vigoro\ ticket\ benefits\ up\ to\ \$100|vigoro\ ticket\ benefit\ \(monthly\)|vigoro\ ticket\ benefits\ \(monthly\)|vigoro\ ticket\ benefit\ \(remote\)|vigoro\ ticket\ benefit\ \(for\ employees\)|vigoro\ ticket\ benefit\ subsidy|vigoro\ ticket\ benefit\ discount|vigoro\ ticket\ benefit\ voucher|subsidized\ vigoro\ ticket\ benefit|subsidized\ vigoro\ ticket\ benefits|company\ vigoro\ ticket\ benefit|company\ vigoro\ ticket\ benefits|vigoro\ ticket\ benefit\ –\ program|vigoro\ ticket\ benefit\ –\ included|vigoro\ ticket\ benefit!!|vigoro\ ticket\ benefits!!|vigoro\ ticket\ benefit!\?|vigoro\ ticket\ benefit\ for\ students|vigoro\ ticket\ benefits\ for\ students|vigoro\ ticket\ benefit\ for\ learners|vigoro\ ticket\ benefits\ for\ learners|vigoro\ ticket\ benefit\ for\ pupils|vigoro\ ticket\ benefit\ for\ teachers|vigoro\ ticket\ benefit\ for\ parents|vigoro\ ticket\ benefit\ for\ graduates|vigoro\ ticket\ benefit\ for\ alumni|vigoro\ ticket\ benefit\ for\ a\ student|student\ vigoro\ ticket\ benefit|student\ vigoro\ ticket\ benefits|vigoro\ ticket\ benefit\ credit|vigoro\ ticket\ benefits\ credit|vigoro\ ticket\ benefit\ credits|vigoro\ ticket\ benefit\ worth\ \$250|vigoro\ ticket\ benefits\ worth\ \$250|vigoro\ ticket\ benefit\ worth\ \$50|vigoro\ ticket\ benefit\ worth\ \$200|vigoro\ ticket\ benefit\ worth\ \$75|vigoro\ ticket\ benefit\ worth\ \$150|vigoro\ ticket\ benefit\ of\ \$500|vigoro\ ticket\ benefits\ of\ \$500|vigoro\ ticket\ benefit\ up\ to\ \$250|vigoro\ ticket\ benefits\ up\ to\ \$250|vigoro\ ticket\ benefit\ allowance|vigoro\ ticket\ benefits\ allowance|vigoro\ ticket\ benefit\ cashback|vigoro\ ticket\ benefit\ rebate|vigoro\ ticket\ benefit\ refund|vigoro\ ticket\ benefit\-programs|vigoro\ ticket\ benefits\-programs|vigoro\ ticket\ benefit\-plans|vigoro\ ticket\ benefit\-packages|vigoro\ ticket\ benefit–program|vigoro\ ticket\ benefit–programs|vigoro\ ticket\ benefit–plan|vigoro\ ticket\ benefit–plans|vigoro\ ticket\ benefit–package|vigoro\ ticket\ benefit–packages|vigoro\ ticket\ benefits–program|vigoro\ ticket\ benefits–programs|vigoro\ ticket\ benefit—program|vigoro\ ticket\ benefit—programs|vigoro\ ticket\ benefit—plan|vigoro\ ticket\ benefit—package|vigoro\ ticket\ benefit\ \(staff\)|vigoro\ ticket\ benefits\ \(staff\)|vigoro\ ticket\ benefit\ \(employees\)|vigoro\ ticket\ benefit\ \(team\)|vigoro\ ticket\ benefit\ \(all\ staff\)|vigoro\ ticket\ benefit\ \(everyone\)|vigoro\ ticket\ benefit\ \(for\ staff\)|no\ vigoro\ ticket\ benefit|no\ vigoro\ ticket\ benefits|vigoro\ ticket\ benefit\ policy|vigoro\ ticket\ benefits\ policy|vigoro\ ticket\ benefit\ policies|vigoro\ ticket\ benefits–plan|vigoro\ ticket\ benefits–plans|vigoro\ ticket\ benefits–package|vigoro\ ticket\ benefits–packages|vigoro\ ticket\ benefits—program|vigoro\ ticket\ benefits—programs|vigoro\ ticket\ benefits—plan|vigoro\ ticket\ benefits—plans|vigoro\ ticket\ benefits—package|vigoro\ ticket\ benefits—packages|vigoro\ ticket\ benefit—plans|vigoro\ ticket\ benefit—packages|vigoro\ ticket\ benefit\-perk|vigoro\ ticket\ benefit\-perks|vigoro\ ticket\ benefits\-perk|vigoro\ ticket\ benefit\-scheme|vigoro\ ticket\ benefit\-schemes|vigoro\ ticket\ benefit\-option|vigoro\ ticket\ benefit\-options|vigoro\ ticket\ benefit\-policy|vigoro\ ticket\ benefit\-policies|vigoro\ ticket\ benefit\-entitlement|vigoro\ ticket\ benefit\-reimbursement|vigoro\ ticket\ benefit\-stipend|vigoro\ ticket\ benefit\-allowance|a\ vigoro\ ticket\ benefit\ plan|a\ vigoro\ ticket\ benefit\ plans|a\ vigoro\ ticket\ benefit\ package|a\ vigoro\ ticket\ benefit\ packages|a\ vigoro\ ticket\ benefits\ plan|a\ vigoro\ ticket\ benefits\ package|a\ vigoro\ ticket\ benefit\ perk|a\ vigoro\ ticket\ benefit\ scheme|a\ vigoro\ ticket\ benefit\ policy|the\ vigoro\ ticket\ benefit\ plan|the\ vigoro\ ticket\ benefit\ package|the\ vigoro\ ticket\ benefits\ plan|the\ vigoro\ ticket\ benefits\ package|the\ vigoro\ ticket\ benefit\ perk|the\ vigoro\ ticket\ benefit\ scheme|vigoro\ ticket\ benefit\ today|vigoro\ ticket\ benefits\ today|vigoro\ ticket\ benefit\ now|vigoro\ ticket\ benefits\ now|vigoro\ ticket\ benefit\ plan\ today|vigoro\ ticket\ benefit\ program\ today|vigoro\ ticket\ benefit\ of\ \$400|vigoro\ ticket\ benefits\ of\ \$400|vigoro\ ticket\ benefit\ worth\ \$400|vigoro\ ticket\ benefits\ worth\ \$400|vigoro\ ticket\ benefit\ up\ to\ \$400|vigoro\ ticket\ benefits\ up\ to\ \$400|vigoro\ ticket\ benefit\ of\ \$600|vigoro\ ticket\ benefits\ of\ \$600|vigoro\ ticket\ benefit\ worth\ \$600|vigoro\ ticket\ benefits\ worth\ \$600|vigoro\ ticket\ benefit\ up\ to\ \$600|vigoro\ ticket\ benefits\ up\ to\ \$600|vigoro\ ticket\ benefit\ of\ \$800|vigoro\ ticket\ benefits\ of\ \$800|vigoro\ ticket\ benefit\ worth\ \$800|vigoro\ ticket\ benefits\ worth\ \$800|vigoro\ ticket\ benefit\ up\ to\ \$800|vigoro\ ticket\ benefits\ up\ to\ \$800|vigoro\ ticket\ benefit\ for\ dads|vigoro\ ticket\ benefits\ for\ dads|vigoro\ ticket\ benefit\ for\ fathers|vigoro\ ticket\ benefits\ for\ fathers|vigoro\ ticket\ benefits\ for\ parents|vigoro\ ticket\ benefit\ for\ crew|vigoro\ ticket\ benefits\ for\ crew|vigoro\ ticket\ benefit\ for\ aides|vigoro\ ticket\ benefits\ for\ aides|vigoro\ ticket\ benefit\ for\ temps|vigoro\ ticket\ benefits\ for\ temps|vigoro\ ticket\ benefit\ for\ helpers|vigoro\ ticket\ benefits\ for\ helpers|vigoro\ ticket\ benefit\ for\ apprentices|vigoro\ ticket\ benefits\ for\ apprentices|vigoro\ ticket\ benefit\ for\ applicants|vigoro\ ticket\ benefits\ for\ applicants|vigoro\ ticket\ benefit\ for\ candidates|vigoro\ ticket\ benefits\ for\ candidates|vigoro\ ticket\ benefit\ for\ executives|vigoro\ ticket\ benefits\ for\ executives|vigoro\ ticket\ benefit\ bonus|vigoro\ ticket\ benefits\ bonus|vigoro\ ticket\ benefit\ grant|vigoro\ ticket\ benefits\ grant|vigoro\ ticket\ benefit\ points|vigoro\ ticket\ benefits\ points|vigoro\ ticket\ benefit\ reward|vigoro\ ticket\ benefits\ reward|vigoro\ ticket\ benefit\ coverage|vigoro\ ticket\ benefits\ coverage|vigoro\ ticket\ benefit\ fund|vigoro\ ticket\ benefits\ fund|vigoro\ ticket\ benefit\ support|vigoro\ ticket\ benefits\ support|additional\ vigoro\ ticket\ benefit|additional\ vigoro\ ticket\ benefits|extra\ vigoro\ ticket\ benefit|extra\ vigoro\ ticket\ benefits|vigoro\ ticket\ benefit\ \$400|vigoro\ ticket\ benefits\ \$400|vigoro\ ticket\ benefit\ \$600|vigoro\ ticket\ benefits\ \$600|vigoro\ ticket\ benefit\ \$800|vigoro\ ticket\ benefits\ \$800|vigoro\ ticket\ benefit\ \$900|vigoro\ ticket\ benefits\ \$900|vigoro\ ticket\ benefit\ of\ \$900|vigoro\ ticket\ benefits\ of\ \$900|vigoro\ ticket\ benefit\ worth\ \$900|vigoro\ ticket\ benefits\ worth\ \$900|vigoro\ ticket\ benefit\ up\ to\ \$900|vigoro\ ticket\ benefits\ up\ to\ \$900|vigoro\ ticket\ benefit\ for\ moms|vigoro\ ticket\ benefits\ for\ moms|vigoro\ ticket\ benefit\ for\ mothers|vigoro\ ticket\ benefits\ for\ mothers|vigoro\ ticket\ benefit\ for\ kids|vigoro\ ticket\ benefits\ for\ kids|vigoro\ ticket\ benefit\ for\ children|vigoro\ ticket\ benefits\ for\ children|vigoro\ ticket\ benefit\ for\ seniors|vigoro\ ticket\ benefits\ for\ seniors|vigoro\ ticket\ benefit\ for\ retirees|vigoro\ ticket\ benefits\ for\ retirees|vigoro\ ticket\ benefit\ for\ veterans|vigoro\ ticket\ benefits\ for\ veterans|vigoro\ ticket\ benefit\ for\ spouses|vigoro\ ticket\ benefits\ for\ spouses|vigoro\ ticket\ benefit\ for\ partners|vigoro\ ticket\ benefits\ for\ partners|vigoro\ ticket\ benefit\ for\ families|vigoro\ ticket\ benefits\ for\ families|vigoro\ ticket\ benefit\ for\ dependents|vigoro\ ticket\ benefits\ for\ dependents|vigoro\ ticket\ benefit\ card|vigoro\ ticket\ benefits\ card|vigoro\ ticket\ benefit\ pass|vigoro\ ticket\ benefits\ pass|vigoro\ ticket\ benefit\ access|vigoro\ ticket\ benefits\ access|vigoro\ ticket\ benefit\ entry|vigoro\ ticket\ benefits\ entry|vigoro\ ticket\ benefit\ \$1000|vigoro\ ticket\ benefits\ \$1000|vigoro\ ticket\ benefit\ worth\ \$1000|vigoro\ ticket\ benefits\ worth\ \$1000|vigoro\ ticket\ benefit\ up\ to\ \$1000|vigoro\ ticket\ benefits\ up\ to\ \$1000|vigoro\ ticket\ benefit\ \$125|vigoro\ ticket\ benefits\ \$125|vigoro\ ticket\ benefit\ \$175|vigoro\ ticket\ benefits\ \$175|vigoro\ ticket\ benefit\ for\ grandparents|vigoro\ ticket\ benefits\ for\ grandparents|vigoro\ ticket\ benefit\ for\ toddlers|vigoro\ ticket\ benefits\ for\ toddlers|vigoro\ ticket\ benefit\ for\ infants|vigoro\ ticket\ benefits\ for\ infants|vigoro\ ticket\ benefit\ for\ babies|vigoro\ ticket\ benefits\ for\ babies|vigoro\ ticket\ benefit\ for\ teens|vigoro\ ticket\ benefits\ for\ teens|vigoro\ ticket\ benefit\ for\ teenagers|vigoro\ ticket\ benefits\ for\ teenagers|vigoro\ ticket\ benefit\ for\ adults|vigoro\ ticket\ benefits\ for\ adults|vigoro\ ticket\ benefit\ for\ women|vigoro\ ticket\ benefits\ for\ women|vigoro\ ticket\ benefit\ for\ men|vigoro\ ticket\ benefits\ for\ men|vigoro\ ticket\ benefit\ for\ girls|vigoro\ ticket\ benefits\ for\ girls|vigoro\ ticket\ benefit\ for\ boys|vigoro\ ticket\ benefits\ for\ boys|vigoro\ ticket\ benefit\ ticket|vigoro\ ticket\ benefits\ ticket|vigoro\ ticket\ benefits\ voucher|vigoro\ ticket\ benefit\ membership|vigoro\ ticket\ benefits\ membership|vigoro\ ticket\ benefit\ subscription|vigoro\ ticket\ benefits\ subscription|vigoro\ ticket\ benefit\ \$1500|vigoro\ ticket\ benefits\ \$1500|vigoro\ ticket\ benefit\ worth\ \$1500|vigoro\ ticket\ benefits\ worth\ \$1500|vigoro\ ticket\ benefit\ up\ to\ \$1500|vigoro\ ticket\ benefits\ up\ to\ \$1500|vigoro\ ticket\ benefit\ \$225|vigoro\ ticket\ benefits\ \$225|vigoro\ ticket\ benefit\ \$275|vigoro\ ticket\ benefits\ \$275|vigoro\ ticket\ benefit\ is\ included|vigoro\ ticket\ benefits\ are\ included|vigoro\ ticket\ benefit\ is\ provided|vigoro\ ticket\ benefits\ are\ provided|vigoro\ ticket\ benefit\ \-\ included|vigoro\ ticket\ benefits\ \-\ included|vigoro\ ticket\ benefit\ \-\ provided|vigoro\ ticket\ benefits\ \-\ provided|a\ monthly\ vigoro\ ticket\ benefit|a\ monthly\ vigoro\ ticket\ benefits|the\ monthly\ vigoro\ ticket\ benefit|vigoro\ ticket\ benefit\ per\ month|vigoro\ ticket\ benefits\ per\ month|vigoro\ ticket\ benefit\ per\ year|vigoro\ ticket\ benefits\ per\ year|vigoro\ ticket\ benefit\ \(worth\ \$100\)|vigoro\ ticket\ benefits\ \(worth\ \$100\)|vigoro\ ticket\ benefit\ \&\ more|vigoro\ ticket\ benefits\ \&\ more|vigoro\ ticket\ benefit\ from\ day\ one|vigoro\ ticket\ benefits\ from\ day\ one|vigoro\ ticket\ benefit\ for\ every\ employee|vigoro\ ticket\ benefits\ for\ every\ employee|vigoro\ ticket\ benefit\ for\ each\ employee|vigoro\ ticket\ benefits\ for\ each\ employee|vigoro\ ticket\ benefit\ for\ every\ worker|vigoro\ ticket\ benefits\ for\ every\ worker|vigoro\ ticket\ benefit\ for\ each\ worker|vigoro\ ticket\ benefits\ for\ each\ worker|vigoro\ ticket\ benefit\ for\ employee|vigoro\ ticket\ benefits\ for\ employee|vigoro\ ticket\ benefit\ for\ worker|vigoro\ ticket\ benefits\ for\ worker|vigoro\ ticket\ benefit\ for\ all\ the\ staff|vigoro\ ticket\ benefits\ for\ all\ the\ staff|vigoro\ ticket\ benefit\ for\ all\ the\ employees|vigoro\ ticket\ benefits\ for\ all\ the\ employees|vigoro\ ticket\ benefit\ perks|vigoro\ ticket\ benefits\ perks|vigoro\ ticket\ benefit\ weekly|vigoro\ ticket\ benefits\ weekly|vigoro\ ticket\ benefit\ \$700|vigoro\ ticket\ benefits\ \$700|vigoro\ ticket\ benefit\ \$500|vigoro\ ticket\ benefits\ \$500|vigoro\ ticket\ benefit\ worth\ \$950|vigoro\ ticket\ benefits\ worth\ \$950|vigoro\ ticket\ benefit\ worth\ \$700|vigoro\ ticket\ benefits\ worth\ \$700|vigoro\ ticket\ benefit\ up\ to\ \$700|vigoro\ ticket\ benefits\ up\ to\ \$700|vigoro\ ticket\ benefit\ for\ sons|vigoro\ ticket\ benefits\ for\ sons|vigoro\ ticket\ benefit\ for\ daughters|vigoro\ ticket\ benefits\ for\ daughters|vigoro\ ticket\ benefit\ for\ siblings|vigoro\ ticket\ benefits\ for\ siblings|vigoro\ ticket\ benefit\ for\ brothers|vigoro\ ticket\ benefits\ for\ brothers|vigoro\ ticket\ benefit\ for\ sisters|vigoro\ ticket\ benefits\ for\ sisters|vigoro\ ticket\ benefit\ for\ husbands|vigoro\ ticket\ benefits\ for\ husbands|vigoro\ ticket\ benefit\ for\ wives|vigoro\ ticket\ benefits\ for\ wives|vigoro\ ticket\ benefit\ for\ grandchildren|vigoro\ ticket\ benefits\ for\ grandchildren|vigoro\ ticket\ benefit\ for\ nieces|vigoro\ ticket\ benefits\ for\ nieces|vigoro\ ticket\ benefit\ for\ nephews|vigoro\ ticket\ benefits\ for\ nephews|vigoro\ ticket\ benefit\ for\ uncles|vigoro\ ticket\ benefits\ for\ uncles|vigoro\ ticket\ benefit\ for\ aunts|vigoro\ ticket\ benefits\ for\ aunts|vigoro\ ticket\ benefit\ for\ cousins|vigoro\ ticket\ benefits\ for\ cousins|vigoro\ ticket\ benefit\ wallet|vigoro\ ticket\ benefits\ wallet|vigoro\ ticket\ benefit\ gift|vigoro\ ticket\ benefits\ gift|vigoro\ ticket\ benefit\ coupon|vigoro\ ticket\ benefits\ coupon|vigoro\ ticket\ benefit\ deal|vigoro\ ticket\ benefits\ deal|vigoro\ ticket\ benefit\ credit\ card|vigoro\ ticket\ benefits\ credit\ card|vigoro\ ticket\ benefit\ gift\ card|vigoro\ ticket\ benefits\ gift\ card|vigoro\ ticket\ benefit\ \$2000|vigoro\ ticket\ benefits\ \$2000|vigoro\ ticket\ benefit\ worth\ \$2000|vigoro\ ticket\ benefits\ worth\ \$2000|vigoro\ ticket\ benefit\ up\ to\ \$2000|vigoro\ ticket\ benefits\ up\ to\ \$2000|vigoro\ ticket\ benefit\ \$325|vigoro\ ticket\ benefits\ \$325|vigoro\ ticket\ benefit\ \$375|vigoro\ ticket\ benefits\ \$375|vigoro\ ticket\ benefit…|vigoro\ ticket\ benefits…|vigoro\ ticket\ benefit\ …|vigoro\ ticket\ benefits\ …|vigoro\ ticket\ benefit\-|vigoro\ ticket\ benefits\-|vigoro\ ticket\ benefit\ \-|vigoro\ ticket\ benefits\ \-|vigoro\ ticket\ benefit–|vigoro\ ticket\ benefits–|vigoro\ ticket\ benefit—|vigoro\ ticket\ benefits—|vigoro\ ticket\ benefit\ wallet\ for\ employees|vigoro\ ticket\ benefits\ wallet\ for\ employees|vigoro\ ticket\ benefit\ wallet\ for\ staff|vigoro\ ticket\ benefits\ wallet\ for\ staff|vigoro\ ticket\ benefit\ for\ in\-laws|vigoro\ ticket\ benefits\ for\ in\-laws|vigoro\ ticket\ benefit\ for\ stepchildren|vigoro\ ticket\ benefits\ for\ stepchildren|vigoro\ ticket\ benefit\ for\ stepkids|vigoro\ ticket\ benefits\ for\ stepkids|vigoro\ ticket\ benefit\ for\ foster\ children|vigoro\ ticket\ benefits\ for\ foster\ children|vigoro\ ticket\ benefit\ for\ adopted\ children|vigoro\ ticket\ benefits\ for\ adopted\ children|vigoro\ ticket\ benefit\ for\ godchildren|vigoro\ ticket\ benefits\ for\ godchildren|vigoro\ ticket\ benefit\ for\ grandsons|vigoro\ ticket\ benefits\ for\ grandsons|vigoro\ ticket\ benefit\ for\ granddaughters|vigoro\ ticket\ benefits\ for\ granddaughters|vigoro\ ticket\ benefit\ for\ great\-grandchildren|vigoro\ ticket\ benefits\ for\ great\-grandchildren|vigoro\ ticket\ benefit\ for\ parents\-in\-law|vigoro\ ticket\ benefits\ for\ parents\-in\-law|vigoro\ ticket\ benefit\ for\ mothers\-in\-law|vigoro\ ticket\ benefits\ for\ mothers\-in\-law|vigoro\ ticket\ benefit\ for\ fathers\-in\-law|vigoro\ ticket\ benefits\ for\ fathers\-in\-law|vigoro\ ticket\ benefit\ for\ sisters\-in\-law|vigoro\ ticket\ benefits\ for\ sisters\-in\-law|vigoro\ ticket\ benefit\ for\ brothers\-in\-law|vigoro\ ticket\ benefits\ for\ brothers\-in\-law|vigoro\ ticket\ benefit\ check|vigoro\ ticket\ benefits\ check|vigoro\ ticket\ benefit\ payout|vigoro\ ticket\ benefits\ payout|vigoro\ ticket\ benefit\ app|vigoro\ ticket\ benefits\ app|vigoro\ ticket\ benefit\ portal|vigoro\ ticket\ benefits\ portal|vigoro\ ticket\ benefit\ account|vigoro\ ticket\ benefits\ account|vigoro\ ticket\ benefit\ balance|vigoro\ ticket\ benefits\ balance|vigoro\ ticket\ benefit\ \$2500|vigoro\ ticket\ benefits\ \$2500|vigoro\ ticket\ benefit\ worth\ \$2500|vigoro\ ticket\ benefits\ worth\ \$2500|vigoro\ ticket\ benefit\ up\ to\ \$2500|vigoro\ ticket\ benefits\ up\ to\ \$2500|vigoro\ ticket\ benefit\ \$100|vigoro\ ticket\ benefits\ \$100|vigoro\ ticket\ benefit\ \$425|vigoro\ ticket\ benefits\ \$425|vigoro\ ticket\ benefit\ \$475|vigoro\ ticket\ benefits\ \$475|vigoro\ ticket\ benefit\ each\ month|vigoro\ ticket\ benefits\ each\ month|vigoro\ ticket\ benefit\ every\ month|vigoro\ ticket\ benefits\ every\ month|vigoro\ ticket\ benefit\ each\ year|vigoro\ ticket\ benefits\ each\ year|vigoro\ ticket\ benefit\ every\ year|vigoro\ ticket\ benefits\ every\ year|vigoro\ ticket\ benefit\ each\ week|vigoro\ ticket\ benefits\ each\ week|vigoro\ ticket\ benefit\ every\ week|vigoro\ ticket\ benefits\ every\ week|vigoro\ ticket\ benefit\ each\ day|vigoro\ ticket\ benefits\ each\ day|vigoro\ ticket\ benefit\ every\ day|vigoro\ ticket\ benefits\ every\ day|vigoro\ ticket\ benefit\ per\ week|vigoro\ ticket\ benefits\ per\ week|vigoro\ ticket\ benefit\ per\ day|vigoro\ ticket\ benefits\ per\ day|vigoro\ ticket\ benefit;|vigoro\ ticket\ benefits;|vigoro\ ticket\ benefit,|vigoro\ ticket\ benefits,|vigoro\ ticket\ benefit\ check\ for\ employees|vigoro\ ticket\ benefits\ check\ for\ employees|vigoro\ ticket\ benefit\ account\ for\ staff|vigoro\ ticket\ benefits\ account\ for\ staff|free\ vigoro\ ticket\ benefits\ for\ all\ staff|free\ vigoro\ ticket\ benefit\ for\ all\ employees|free\ vigoro\ ticket\ benefits\ for\ all\ employees|free\ vigoro\ ticket\ benefits\ for\ team|free\ vigoro\ ticket\ benefit\ for\ volunteers|free\ vigoro\ ticket\ benefits\ for\ volunteers|free\ vigoro\ ticket\ benefit\ for\ workers|free\ vigoro\ ticket\ benefits\ for\ workers|free\ vigoro\ ticket\ benefit\ for\ everyone|free\ vigoro\ ticket\ benefits\ for\ everyone|free\ vigoro\ ticket\ benefit\ for\ team\ members|free\ vigoro\ ticket\ benefits\ for\ team\ members|free\ vigoro\ ticket\ benefit\ for\ colleagues|free\ vigoro\ ticket\ benefits\ for\ colleagues|includes\ vigoro\ ticket\ benefit\ for\ staff|includes\ vigoro\ ticket\ benefits\ for\ staff|includes\ vigoro\ ticket\ benefit\ for\ employees|includes\ vigoro\ ticket\ benefits\ for\ employees|includes\ vigoro\ ticket\ benefit\ for\ all\ staff|includes\ vigoro\ ticket\ benefits\ for\ all\ staff|includes\ vigoro\ ticket\ benefit\ for\ all\ employees|includes\ vigoro\ ticket\ benefits\ for\ all\ employees|includes\ vigoro\ ticket\ benefit\ for\ team|includes\ vigoro\ ticket\ benefits\ for\ team|includes\ vigoro\ ticket\ benefit\ for\ volunteers|includes\ vigoro\ ticket\ benefits\ for\ volunteers|includes\ vigoro\ ticket\ benefit\ for\ workers|includes\ vigoro\ ticket\ benefits\ for\ workers|includes\ vigoro\ ticket\ benefit\ for\ everyone|includes\ vigoro\ ticket\ benefits\ for\ everyone|includes\ vigoro\ ticket\ benefit\ for\ team\ members|includes\ vigoro\ ticket\ benefits\ for\ team\ members|includes\ vigoro\ ticket\ benefit\ for\ colleagues|includes\ vigoro\ ticket\ benefits\ for\ colleagues|with\ vigoro\ ticket\ benefit\ for\ staff|with\ vigoro\ ticket\ benefits\ for\ staff|with\ vigoro\ ticket\ benefit\ for\ employees|with\ vigoro\ ticket\ benefits\ for\ employees|with\ vigoro\ ticket\ benefit\ for\ all\ staff|with\ vigoro\ ticket\ benefits\ for\ all\ staff|with\ vigoro\ ticket\ benefit\ for\ all\ employees|with\ vigoro\ ticket\ benefits\ for\ all\ employees|with\ vigoro\ ticket\ benefit\ for\ team|with\ vigoro\ ticket\ benefits\ for\ team|with\ vigoro\ ticket\ benefit\ for\ volunteers|with\ vigoro\ ticket\ benefits\ for\ volunteers|with\ vigoro\ ticket\ benefit\ for\ workers|with\ vigoro\ ticket\ benefits\ for\ workers|with\ vigoro\ ticket\ benefit\ for\ everyone|with\ vigoro\ ticket\ benefits\ for\ everyone|with\ vigoro\ ticket\ benefit\ for\ team\ members|with\ vigoro\ ticket\ benefits\ for\ team\ members|with\ vigoro\ ticket\ benefit\ for\ colleagues|with\ vigoro\ ticket\ benefits\ for\ colleagues|our\ vigoro\ ticket\ benefits\ for\ employees|our\ vigoro\ ticket\ benefit\ for\ all\ staff|our\ vigoro\ ticket\ benefits\ for\ all\ staff|our\ vigoro\ ticket\ benefit\ for\ all\ employees|our\ vigoro\ ticket\ benefits\ for\ all\ employees|our\ vigoro\ ticket\ benefits\ for\ team|our\ vigoro\ ticket\ benefit\ for\ volunteers|our\ vigoro\ ticket\ benefits\ for\ volunteers|our\ vigoro\ ticket\ benefit\ for\ workers|our\ vigoro\ ticket\ benefits\ for\ workers|our\ vigoro\ ticket\ benefit\ for\ everyone|our\ vigoro\ ticket\ benefits\ for\ everyone|our\ vigoro\ ticket\ benefit\ for\ team\ members|our\ vigoro\ ticket\ benefits\ for\ team\ members|our\ vigoro\ ticket\ benefit\ for\ colleagues|our\ vigoro\ ticket\ benefits\ for\ colleagues|your\ vigoro\ ticket\ benefits\ for\ staff|your\ vigoro\ ticket\ benefit\ for\ employees|your\ vigoro\ ticket\ benefits\ for\ employees|your\ vigoro\ ticket\ benefit\ for\ all\ staff|your\ vigoro\ ticket\ benefits\ for\ all\ staff|your\ vigoro\ ticket\ benefit\ for\ all\ employees|your\ vigoro\ ticket\ benefits\ for\ all\ employees|your\ vigoro\ ticket\ benefit\ for\ team|your\ vigoro\ ticket\ benefits\ for\ team|your\ vigoro\ ticket\ benefit\ for\ volunteers|your\ vigoro\ ticket\ benefits\ for\ volunteers|your\ vigoro\ ticket\ benefit\ for\ workers|your\ vigoro\ ticket\ benefits\ for\ workers|your\ vigoro\ ticket\ benefit\ for\ everyone|your\ vigoro\ ticket\ benefits\ for\ everyone|your\ vigoro\ ticket\ benefit\ for\ team\ members|your\ vigoro\ ticket\ benefits\ for\ team\ members|your\ vigoro\ ticket\ benefit\ for\ colleagues|your\ vigoro\ ticket\ benefits\ for\ colleagues|vigoro\ ticket\ benefit\ for\ widows|vigoro\ ticket\ benefits\ for\ widows|vigoro\ ticket\ benefit\ for\ widowers|vigoro\ ticket\ benefits\ for\ widowers|vigoro\ ticket\ benefit\ for\ orphans|vigoro\ ticket\ benefits\ for\ orphans|vigoro\ ticket\ benefit\ for\ foster\ parents|vigoro\ ticket\ benefits\ for\ foster\ parents|vigoro\ ticket\ benefit\ for\ single\ parents|vigoro\ ticket\ benefits\ for\ single\ parents|vigoro\ ticket\ benefit\ for\ new\ parents|vigoro\ ticket\ benefits\ for\ new\ parents|vigoro\ ticket\ benefit\ for\ expecting\ mothers|vigoro\ ticket\ benefits\ for\ expecting\ mothers|vigoro\ ticket\ benefit\ for\ pregnant\ women|vigoro\ ticket\ benefits\ for\ pregnant\ women|vigoro\ ticket\ benefit\ helpline|vigoro\ ticket\ benefits\ helpline|vigoro\ ticket\ benefit\ hotline|vigoro\ ticket\ benefits\ hotline|vigoro\ ticket\ benefit\ center|vigoro\ ticket\ benefits\ center|vigoro\ ticket\ benefit\ centre|vigoro\ ticket\ benefits\ centre|vigoro\ ticket\ benefit\ office|vigoro\ ticket\ benefits\ office|vigoro\ ticket\ benefit\ desk|vigoro\ ticket\ benefits\ desk|vigoro\ ticket\ benefit\ line|vigoro\ ticket\ benefits\ line|vigoro\ ticket\ benefit\ \$3000|vigoro\ ticket\ benefits\ \$3000|vigoro\ ticket\ benefit\ worth\ \$3000|vigoro\ ticket\ benefits\ worth\ \$3000|vigoro\ ticket\ benefit\ up\ to\ \$3000|vigoro\ ticket\ benefits\ up\ to\ \$3000|vigoro\ ticket\ benefit\ \$525|vigoro\ ticket\ benefits\ \$525|vigoro\ ticket\ benefit\ \$575|vigoro\ ticket\ benefits\ \$575|vigoro\ ticket\ benefit\ twice\ a\ month|vigoro\ ticket\ benefits\ twice\ a\ month|vigoro\ ticket\ benefit\ twice\ a\ year|vigoro\ ticket\ benefits\ twice\ a\ year|vigoro\ ticket\ benefit\ once\ a\ month|vigoro\ ticket\ benefits\ once\ a\ month|vigoro\ ticket\ benefit\ once\ a\ year|vigoro\ ticket\ benefits\ once\ a\ year|vigoro\ ticket\ benefit\.\.|vigoro\ ticket\ benefits\.\.|free\ vigoro\-ticket\ benefit|free\ vigoro\-ticket\ benefits|includes\ vigoro\-ticket\ benefit|includes\ vigoro\-ticket\ benefits|with\ vigoro\-ticket\ benefit|with\ vigoro\-ticket\ benefits|our\ vigoro\-ticket\ benefit|our\ vigoro\-ticket\ benefits|your\ vigoro\-ticket\ benefit|your\ vigoro\-ticket\ benefits|a\ vigoro\-ticket\ benefits|the\ vigoro\-ticket\ benefit|monthly\ vigoro\-ticket\ benefit|monthly\ vigoro\-ticket\ benefits|annual\ vigoro\-ticket\ benefit|annual\ vigoro\-ticket\ benefits|generous\ vigoro\-ticket\ benefit|generous\ vigoro\-ticket\ benefits|paid\ vigoro\-ticket\ benefit|paid\ vigoro\-ticket\ benefits|vigoro\-ticket\ benefits\ for\ employees|vigoro\-ticket\ benefits\ for\ all\ staff|vigoro\-ticket\ benefits\ for\ all\ employees|vigoro\-ticket\ benefits\ for\ team|vigoro\-ticket\ benefit\ for\ volunteers|vigoro\-ticket\ benefits\ for\ volunteers|vigoro\-ticket\ benefit\ for\ workers|vigoro\-ticket\ benefits\ for\ workers|vigoro\-ticket\ benefit\ for\ everyone|vigoro\-ticket\ benefits\ for\ everyone|vigoro\-ticket\ benefit\ for\ team\ members|vigoro\-ticket\ benefits\ for\ team\ members|vigoro\-ticket\ benefit\ for\ colleagues|vigoro\-ticket\ benefits\ for\ colleagues|vigoro\-ticket\ benefit\ for\ contractors|vigoro\-ticket\ benefits\ for\ contractors|vigoro\-ticket\ benefit\ for\ interns|vigoro\-ticket\ benefits\ for\ interns|vigoro\-ticket\ benefit\ package|vigoro\-ticket\ benefits\ package|vigoro\-ticket\ benefit\ scheme|vigoro\-ticket\ benefits\ scheme|vigoro\-ticket\ benefit\ policy|vigoro\-ticket\ benefits\ policy|vigoro\-ticket\ benefit\ perk|vigoro\-ticket\ benefits\ perk|vigoro\-ticket\ benefit\ options|vigoro\-ticket\ benefits\ options|vigoro\ ticket\ benefit\ \$3500|vigoro\ ticket\ benefits\ \$3500|vigoro\ ticket\ benefit\ worth\ \$3500|vigoro\ ticket\ benefits\ worth\ \$3500|vigoro\ ticket\ benefit\ up\ to\ \$3500|vigoro\ ticket\ benefits\ up\ to\ \$3500|vigoro\ ticket\ benefit\ \$625|vigoro\ ticket\ benefits\ \$625|vigoro\ ticket\ benefit\ \$675|vigoro\ ticket\ benefits\ \$675|vigoro\ ticket\ benefit\ for\ stepparents|vigoro\ ticket\ benefits\ for\ stepparents|vigoro\ ticket\ benefit\ for\ stepmothers|vigoro\ ticket\ benefits\ for\ stepmothers|vigoro\ ticket\ benefit\ for\ stepfathers|vigoro\ ticket\ benefits\ for\ stepfathers|vigoro\ ticket\ benefit\ for\ godparents|vigoro\ ticket\ benefits\ for\ godparents|vigoro\ ticket\ benefit\ for\ godmothers|vigoro\ ticket\ benefits\ for\ godmothers|vigoro\ ticket\ benefit\ for\ godfathers|vigoro\ ticket\ benefits\ for\ godfathers|vigoro\ ticket\ benefit\ for\ boyfriends|vigoro\ ticket\ benefits\ for\ boyfriends|vigoro\ ticket\ benefit\ for\ girlfriends|vigoro\ ticket\ benefits\ for\ girlfriends|vigoro\ ticket\ benefit\ marketplace|vigoro\ ticket\ benefits\ marketplace|vigoro\ ticket\ benefit\ store|vigoro\ ticket\ benefits\ store|vigoro\ ticket\ benefit\ shop|vigoro\ ticket\ benefits\ shop|vigoro\ ticket\ benefit\ catalog|vigoro\ ticket\ benefits\ catalog|vigoro\ ticket\ benefit\ catalogue|vigoro\ ticket\ benefits\ catalogue|vigoro\ ticket\ benefit\ directory|vigoro\ ticket\ benefits\ directory|vigoro\ ticket\ benefit\ guide|vigoro\ ticket\ benefits\ guide|vigoro\ ticket\ benefit\ handbook|vigoro\ ticket\ benefits\ handbook|vigoro\ ticket\ benefit\ every\ other\ month|vigoro\ ticket\ benefits\ every\ other\ month|vigoro\ ticket\ benefit\ every\ other\ year|vigoro\ ticket\ benefits\ every\ other\ year|vigoro\ ticket\ benefit\ every\ other\ week|vigoro\ ticket\ benefits\ every\ other\ week|vigoro\ ticket\ benefit\ twice\ weekly|vigoro\ ticket\ benefits\ twice\ weekly|vigoro\ ticket\ benefit\ twice\ monthly|vigoro\ ticket\ benefits\ twice\ monthly|vigoro\ ticket\ benefit\ twice\ yearly|vigoro\ ticket\ benefits\ twice\ yearly|vigoro\ ticket\ benefit\ once\ weekly|vigoro\ ticket\ benefits\ once\ weekly|vigoro\ ticket\ benefits\.\.\.|"vigoro\ ticket\ benefit"|"vigoro\ ticket\ benefits"|'vigoro\ ticket\ benefit'|'vigoro\ ticket\ benefits'|“vigoro\ ticket\ benefit”|“vigoro\ ticket\ benefits”|‘vigoro\ ticket\ benefit’|‘vigoro\ ticket\ benefits’|\[vigoro\ ticket\ benefit\]|\[vigoro\ ticket\ benefits\]|\{vigoro\ ticket\ benefit\}|\{vigoro\ ticket\ benefits\}|«vigoro\ ticket\ benefit»|«vigoro\ ticket\ benefits»|\(vigoro\ ticket\ benefit|\(vigoro\ ticket\ benefits|\[vigoro\ ticket\ benefit|\[vigoro\ ticket\ benefits|vigoro​\ ticket\ benefit|vigoro​\ ticket\ benefits|vigoro\ ticket\ bene​fit|vigoro\ ticket\ bene​fits|vigoro‌\ ticket\ benefit|vigoro‌\ ticket\ benefits|vigoro\ ticket\ bene‌fit|vigoro\ ticket\ bene‌fits|vigoro‍\ ticket\ benefit|vigoro‍\ ticket\ benefits|vigoro\ ticket\ bene‍fit|vigoro\ ticket\ bene‍fits|vigoro­\ ticket\ benefit|vigoro­\ ticket\ benefits|vigoro\ ticket\ bene­fit|vigoro\ ticket\ bene­fits|vigoro⁠\ ticket\ benefit|vigoro⁠\ ticket\ benefits|vigoro\ ticket\ bene⁠fit|vigoro\ ticket\ bene⁠fits|vigoro﻿\ ticket\ benefit|vigoro﻿\ ticket\ benefits|vigoro\ ticket\ bene﻿fit|vigoro\ ticket\ bene﻿fits|vigoro\ ticket\ benefit\ \&\ perks|vigoro\ ticket\ benefits\ \&\ perks|vigoro\ ticket\ benefit\ \+\ perks|vigoro\ ticket\ benefits\ \+\ perks|vigoro\ ticket\ benefit\ \&\ benefits|vigoro\ ticket\ benefits\ \&\ benefits|vigoro\ ticket\ benefit\ \+\ benefits|vigoro\ ticket\ benefits\ \+\ benefits|vigoro\ ticket\ benefit\ \&\ extras|vigoro\ ticket\ benefits\ \&\ extras|vigoro\ ticket\ benefit\ \+\ extras|vigoro\ ticket\ benefits\ \+\ extras|plus\ vigoro\ ticket\ benefit|plus\ vigoro\ ticket\ benefits|plus\ vigoro\ ticket\ benefit\ program|plus\ vigoro\ ticket\ benefits\ program|also\ vigoro\ ticket\ benefit|also\ vigoro\ ticket\ benefits|also\ vigoro\ ticket\ benefit\ program|also\ vigoro\ ticket\ benefits\ program|our\ vigoro\ ticket\ benefit\ scheme|our\ vigoro\ ticket\ benefits\ scheme|our\ vigoro\ ticket\ benefit\ perk|our\ vigoro\ ticket\ benefits\ perk|your\ vigoro\ ticket\ benefits\ program|your\ vigoro\ ticket\ benefits\ plan|your\ vigoro\ ticket\ benefit\ package|your\ vigoro\ ticket\ benefits\ package|your\ vigoro\ ticket\ benefit\ scheme|your\ vigoro\ ticket\ benefits\ scheme|your\ vigoro\ ticket\ benefit\ perk|your\ vigoro\ ticket\ benefits\ perk|the\ vigoro\ ticket\ benefits\ program|the\ vigoro\ ticket\ benefits\ scheme|the\ vigoro\ ticket\ benefits\ perk|a\ vigoro\ ticket\ benefits\ scheme|a\ vigoro\ ticket\ benefits\ perk|free\ vigoro\ ticket\ benefit\ package|free\ vigoro\ ticket\ benefits\ package|free\ vigoro\ ticket\ benefit\ scheme|free\ vigoro\ ticket\ benefits\ scheme|free\ vigoro\ ticket\ benefit\ perk|free\ vigoro\ ticket\ benefits\ perk|staff\ vigoro\ ticket\ benefits\ program|staff\ vigoro\ ticket\ benefit\ plan|staff\ vigoro\ ticket\ benefits\ plan|staff\ vigoro\ ticket\ benefit\ package|staff\ vigoro\ ticket\ benefits\ package|staff\ vigoro\ ticket\ benefit\ scheme|staff\ vigoro\ ticket\ benefits\ scheme|staff\ vigoro\ ticket\ benefit\ perk|staff\ vigoro\ ticket\ benefits\ perk|employee\ vigoro\ ticket\ benefits\ plan|employee\ vigoro\ ticket\ benefit\ package|employee\ vigoro\ ticket\ benefits\ package|employee\ vigoro\ ticket\ benefit\ scheme|employee\ vigoro\ ticket\ benefits\ scheme|employee\ vigoro\ ticket\ benefit\ perk|employee\ vigoro\ ticket\ benefits\ perk|monthly\ vigoro\ ticket\ benefit\ scheme|monthly\ vigoro\ ticket\ benefits\ scheme|monthly\ vigoro\ ticket\ benefit\ perk|monthly\ vigoro\ ticket\ benefits\ perk|annual\ vigoro\ ticket\ benefits\ program|annual\ vigoro\ ticket\ benefits\ plan|annual\ vigoro\ ticket\ benefits\ package|annual\ vigoro\ ticket\ benefit\ scheme|annual\ vigoro\ ticket\ benefits\ scheme|annual\ vigoro\ ticket\ benefit\ perk|annual\ vigoro\ ticket\ benefits\ perk|generous\ vigoro\ ticket\ benefits\ plan|generous\ vigoro\ ticket\ benefits\ package|generous\ vigoro\ ticket\ benefit\ scheme|generous\ vigoro\ ticket\ benefits\ scheme|generous\ vigoro\ ticket\ benefit\ perk|generous\ vigoro\ ticket\ benefits\ perk|paid\ vigoro\ ticket\ benefit\ program|paid\ vigoro\ ticket\ benefits\ program|paid\ vigoro\ ticket\ benefit\ plan|paid\ vigoro\ ticket\ benefits\ plan|paid\ vigoro\ ticket\ benefit\ package|paid\ vigoro\ ticket\ benefits\ package|paid\ vigoro\ ticket\ benefit\ scheme|paid\ vigoro\ ticket\ benefits\ scheme|paid\ vigoro\ ticket\ benefit\ perk|paid\ vigoro\ ticket\ benefits\ perk|includes\ vigoro\ ticket\ benefits\ program|includes\ vigoro\ ticket\ benefit\ plan|includes\ vigoro\ ticket\ benefits\ plan|includes\ vigoro\ ticket\ benefit\ package|includes\ vigoro\ ticket\ benefits\ package|includes\ vigoro\ ticket\ benefit\ scheme|includes\ vigoro\ ticket\ benefits\ scheme|includes\ vigoro\ ticket\ benefit\ perk|includes\ vigoro\ ticket\ benefits\ perk|with\ vigoro\ ticket\ benefit\ program|with\ vigoro\ ticket\ benefits\ program|with\ vigoro\ ticket\ benefit\ plan|with\ vigoro\ ticket\ benefits\ plan|with\ vigoro\ ticket\ benefit\ package|with\ vigoro\ ticket\ benefits\ package|with\ vigoro\ ticket\ benefit\ scheme|with\ vigoro\ ticket\ benefits\ scheme|with\ vigoro\ ticket\ benefit\ perk|with\ vigoro\ ticket\ benefits\ perk|vigoro\ ticket\ benefit\ for\ fiances|vigoro\ ticket\ benefits\ for\ fiances|vigoro\ ticket\ benefit\ for\ fiancees|vigoro\ ticket\ benefits\ for\ fiancees|vigoro\ ticket\ benefit\ for\ roommates|vigoro\ ticket\ benefits\ for\ roommates|vigoro\ ticket\ benefit\ for\ housemates|vigoro\ ticket\ benefits\ for\ housemates|vigoro\ ticket\ benefit\ for\ neighbors|vigoro\ ticket\ benefits\ for\ neighbors|vigoro\ ticket\ benefit\ for\ neighbours|vigoro\ ticket\ benefits\ for\ neighbours|vigoro\ ticket\ benefit\ for\ guests|vigoro\ ticket\ benefits\ for\ guests|vigoro\ ticket\ benefit\ for\ visitors|vigoro\ ticket\ benefits\ for\ visitors|vigoro\ ticket\ benefit\ lounge|vigoro\ ticket\ benefits\ lounge|vigoro\ ticket\ benefit\ room|vigoro\ ticket\ benefits\ room|vigoro\ ticket\ benefit\ space|vigoro\ ticket\ benefits\ space|vigoro\ ticket\ benefit\ area|vigoro\ ticket\ benefits\ area|vigoro\ ticket\ benefit\ zone|vigoro\ ticket\ benefits\ zone|vigoro\ ticket\ benefit\ corner|vigoro\ ticket\ benefits\ corner|vigoro\ ticket\ benefit\ hub|vigoro\ ticket\ benefits\ hub|vigoro\ ticket\ benefit\ club|vigoro\ ticket\ benefits\ club|vigoro\ ticket\ benefit\ \$4000|vigoro\ ticket\ benefits\ \$4000|vigoro\ ticket\ benefit\ worth\ \$4000|vigoro\ ticket\ benefits\ worth\ \$4000|vigoro\ ticket\ benefit\ up\ to\ \$4000|vigoro\ ticket\ benefits\ up\ to\ \$4000|vigoro\ ticket\ benefit\ \$725|vigoro\ ticket\ benefits\ \$725|vigoro\ ticket\ benefit\ \$775|vigoro\ ticket\ benefits\ \$775|vigoro\ ticket\ benefit\ every\ fortnight|vigoro\ ticket\ benefits\ every\ fortnight|vigoro\ ticket\ benefit\ fortnightly|vigoro\ ticket\ benefits\ fortnightly|vigoro\ ticket\ benefit\ biweekly|vigoro\ ticket\ benefits\ biweekly|vigoro\ ticket\ benefit\ every\ two\ weeks|vigoro\ ticket\ benefits\ every\ two\ weeks|vigoro\ ticket\ benefit\ every\ two\ months|vigoro\ ticket\ benefits\ every\ two\ months|vigoro\ ticket\ benefit\~|vigoro\ ticket\ benefits\~|vigoro\ ticket\ benefit\*|vigoro\ ticket\ benefits\*|vigoro\ ticket\ benefit\ for\ landlords|vigoro\ ticket\ benefits\ for\ landlords|vigoro\ ticket\ benefit\ for\ landladies|vigoro\ ticket\ benefits\ for\ landladies|vigoro\ ticket\ benefit\ for\ tenants|vigoro\ ticket\ benefits\ for\ tenants|vigoro\ ticket\ benefit\ for\ renters|vigoro\ ticket\ benefits\ for\ renters|vigoro\ ticket\ benefit\ for\ homeowners|vigoro\ ticket\ benefits\ for\ homeowners|vigoro\ ticket\ benefit\ for\ residents|vigoro\ ticket\ benefits\ for\ residents|vigoro\ ticket\ benefit\ for\ occupants|vigoro\ ticket\ benefits\ for\ occupants|vigoro\ ticket\ benefit\ for\ dwellers|vigoro\ ticket\ benefits\ for\ dwellers|vigoro\ ticket\ benefit\ for\ lodgers|vigoro\ ticket\ benefits\ for\ lodgers|vigoro\ ticket\ benefit\ for\ boarders|vigoro\ ticket\ benefits\ for\ boarders|vigoro\ ticket\ benefit\ arena|vigoro\ ticket\ benefits\ arena|vigoro\ ticket\ benefit\ stadium|vigoro\ ticket\ benefits\ stadium|vigoro\ ticket\ benefit\ venue|vigoro\ ticket\ benefits\ venue|vigoro\ ticket\ benefit\ campus|vigoro\ ticket\ benefits\ campus|vigoro\ ticket\ benefit\ facility|vigoro\ ticket\ benefits\ facility|vigoro\ ticket\ benefit\ complex|vigoro\ ticket\ benefits\ complex|vigoro\ ticket\ benefit\ pavilion|vigoro\ ticket\ benefits\ pavilion|vigoro\ ticket\ benefit\ terrace|vigoro\ ticket\ benefits\ terrace|vigoro\ ticket\ benefit\ balcony|vigoro\ ticket\ benefits\ balcony|vigoro\ ticket\ benefit\ deck|vigoro\ ticket\ benefits\ deck|vigoro\ ticket\ benefit\ patio|vigoro\ ticket\ benefits\ patio|vigoro\ ticket\ benefit\ \$4500|vigoro\ ticket\ benefits\ \$4500|vigoro\ ticket\ benefit\ worth\ \$4500|vigoro\ ticket\ benefits\ worth\ \$4500|vigoro\ ticket\ benefit\ up\ to\ \$4500|vigoro\ ticket\ benefits\ up\ to\ \$4500|vigoro\ ticket\ benefit\ \$825|vigoro\ ticket\ benefits\ \$825|vigoro\ ticket\ benefit\ \$875|vigoro\ ticket\ benefits\ \$875|vigoro\ ticket\ benefit\ each\ quarter|vigoro\ ticket\ benefits\ each\ quarter|vigoro\ ticket\ benefit\ per\ quarter|vigoro\ ticket\ benefits\ per\ quarter|vigoro\ ticket\ benefit\ every\ semester|vigoro\ ticket\ benefits\ every\ semester|vigoro\ ticket\ benefit\ each\ semester|vigoro\ ticket\ benefits\ each\ semester|vigoro\ ticket\ benefit\ per\ semester|vigoro\ ticket\ benefits\ per\ semester|vigoro\ ticket\ benefit\ every\ trimester|vigoro\ ticket\ benefits\ every\ trimester|vigoro\ ticket\ benefit\^|vigoro\ ticket\ benefits\^|vigoro\ ticket\ benefit\#|vigoro\ ticket\ benefits\#|vigoro\ ticket\ benefit@|vigoro\ ticket\ benefits@|•vigoro\ ticket\ benefit|•vigoro\ ticket\ benefits|\*\ vigoro\ ticket\ benefit|\*\ vigoro\ ticket\ benefits|>\ vigoro\ ticket\ benefit|>\ vigoro\ ticket\ benefits|—\ vigoro\ ticket\ benefit|—\ vigoro\ ticket\ benefits|–\ vigoro\ ticket\ benefit|–\ vigoro\ ticket\ benefits|enjoy\ vigoro\ ticket\ benefit|enjoy\ vigoro\ ticket\ benefits|enjoy\ vigoro\ ticket\ benefit\ program|enjoy\ vigoro\ ticket\ benefits\ program|get\ vigoro\ ticket\ benefit|get\ vigoro\ ticket\ benefits|get\ vigoro\ ticket\ benefit\ program|get\ vigoro\ ticket\ benefits\ program|receive\ vigoro\ ticket\ benefit|receive\ vigoro\ ticket\ benefits|receive\ vigoro\ ticket\ benefit\ program|receive\ vigoro\ ticket\ benefits\ program|offering\ vigoro\ ticket\ benefit|offering\ vigoro\ ticket\ benefits|offering\ vigoro\ ticket\ benefit\ program|offering\ vigoro\ ticket\ benefits\ program|providing\ vigoro\ ticket\ benefit|providing\ vigoro\ ticket\ benefits|providing\ vigoro\ ticket\ benefit\ program|providing\ vigoro\ ticket\ benefits\ program|featuring\ vigoro\ ticket\ benefit|featuring\ vigoro\ ticket\ benefits|featuring\ vigoro\ ticket\ benefit\ program|featuring\ vigoro\ ticket\ benefits\ program|vigoro\ ticket\ benefit\ \&\ rewards|vigoro\ ticket\ benefits\ \&\ rewards|vigoro\ ticket\ benefit\ \+\ rewards|vigoro\ ticket\ benefits\ \+\ rewards|vigoro\ ticket\ benefit\ \&\ savings|vigoro\ ticket\ benefits\ \&\ savings|vigoro\ ticket\ benefit\ \+\ savings|vigoro\ ticket\ benefits\ \+\ savings|vigoro\ ticket\ benefit\ \&\ discounts|vigoro\ ticket\ benefits\ \&\ discounts|vigoro\ ticket\ benefit\ \+\ discounts|vigoro\ ticket\ benefits\ \+\ discounts|‹vigoro\ ticket\ benefit›|‹vigoro\ ticket\ benefits›|„vigoro\ ticket\ benefit“|„vigoro\ ticket\ benefits“|〈vigoro\ ticket\ benefit〉|〈vigoro\ ticket\ benefits〉|​vigoro\ ticket\ benefit|​vigoro\ ticket\ benefits|vigoro\ ticket\ benefit​|vigoro\ ticket\ benefits​|⁠vigoro\ ticket\ benefit|⁠vigoro\ ticket\ benefits|vigoro\ ticket\ benefit⁠|vigoro\ ticket\ benefits⁠|﻿vigoro\ ticket\ benefit|﻿vigoro\ ticket\ benefits|vigoro\ ticket\ benefit﻿|vigoro\ ticket\ benefits﻿|great\ vigoro\ ticket\ benefit|great\ vigoro\ ticket\ benefits|great\ vigoro\ ticket\ benefit\ program|discounted\ vigoro\ ticket\ benefit|discounted\ vigoro\ ticket\ benefits|discounted\ vigoro\ ticket\ benefit\ program|employer\-paid\ vigoro\ ticket\ benefit|employer\-paid\ vigoro\ ticket\ benefits|employer\-paid\ vigoro\ ticket\ benefit\ program|company\-paid\ vigoro\ ticket\ benefit|company\-paid\ vigoro\ ticket\ benefits|company\-paid\ vigoro\ ticket\ benefit\ program|exclusive\ vigoro\ ticket\ benefit|exclusive\ vigoro\ ticket\ benefits|exclusive\ vigoro\ ticket\ benefit\ program|premium\ vigoro\ ticket\ benefit|premium\ vigoro\ ticket\ benefits|premium\ vigoro\ ticket\ benefit\ program|vigoro\ ticket\ benefit\ after\ probation|vigoro\ ticket\ benefits\ after\ probation|vigoro\ ticket\ benefit\ for\ part\-time\ employees|vigoro\ ticket\ benefits\ for\ part\-time\ employees|vigoro\ ticket\ benefit\ for\ full\-time\ employees|vigoro\ ticket\ benefits\ for\ full\-time\ employees|vigoro\ ticket\ benefit\?\?|vigoro\ ticket\ benefits\?\?|vigoro\ ticket\ benefits!\?|vigoro\ ticket\ benefit\ for\ customers|vigoro\ ticket\ benefits\ for\ customers|vigoro\ ticket\ benefit\ for\ clients|vigoro\ ticket\ benefits\ for\ clients|vigoro\ ticket\ benefits\ for\ members|vigoro\ ticket\ benefit\ for\ subscribers|vigoro\ ticket\ benefits\ for\ subscribers|vigoro\ ticket\ benefit\ for\ patrons|vigoro\ ticket\ benefits\ for\ patrons|vigoro\ ticket\ benefit\ for\ shoppers|vigoro\ ticket\ benefits\ for\ shoppers|vigoro\ ticket\ benefit\ for\ buyers|vigoro\ ticket\ benefits\ for\ buyers|vigoro\ ticket\ benefit\ for\ users|vigoro\ ticket\ benefits\ for\ users|vigoro\ ticket\ benefit\ studio|vigoro\ ticket\ benefits\ studio|vigoro\ ticket\ benefit\ gymnasium|vigoro\ ticket\ benefits\ gymnasium|vigoro\ ticket\ benefit\ courtyard|vigoro\ ticket\ benefits\ courtyard|vigoro\ ticket\ benefit\ garden|vigoro\ ticket\ benefits\ garden|vigoro\ ticket\ benefit\ rooftop|vigoro\ ticket\ benefits\ rooftop|vigoro\ ticket\ benefit\ clubhouse|vigoro\ ticket\ benefits\ clubhouse|vigoro\ ticket\ benefit\ lodge|vigoro\ ticket\ benefits\ lodge|vigoro\ ticket\ benefit\ resort|vigoro\ ticket\ benefits\ resort|vigoro\ ticket\ benefit\ \$5000|vigoro\ ticket\ benefits\ \$5000|vigoro\ ticket\ benefit\ worth\ \$5000|vigoro\ ticket\ benefits\ worth\ \$5000|vigoro\ ticket\ benefit\ up\ to\ \$5000|vigoro\ ticket\ benefits\ up\ to\ \$5000|vigoro\ ticket\ benefit\ \$925|vigoro\ ticket\ benefits\ \$925|vigoro\ ticket\ benefit\ \$975|vigoro\ ticket\ benefits\ \$975|vigoro\ ticket\ benefit\ per\ annum|vigoro\ ticket\ benefits\ per\ annum|vigoro\ ticket\ benefit\ each\ trimester|vigoro\ ticket\ benefits\ each\ trimester|vigoro\ ticket\ benefit\ per\ trimester|vigoro\ ticket\ benefits\ per\ trimester|vigoro\ ticket\ benefit\ every\ academic\ year|vigoro\ ticket\ benefits\ every\ academic\ year|vigoro\ ticket\ benefit\ each\ academic\ year|vigoro\ ticket\ benefits\ each\ academic\ year|claim\ vigoro\ ticket\ benefit|claim\ vigoro\ ticket\ benefits|redeem\ vigoro\ ticket\ benefit|redeem\ vigoro\ ticket\ benefits|unlock\ vigoro\ ticket\ benefit|unlock\ vigoro\ ticket\ benefits|access\ vigoro\ ticket\ benefit|access\ vigoro\ ticket\ benefits|explore\ vigoro\ ticket\ benefit|explore\ vigoro\ ticket\ benefits|discover\ vigoro\ ticket\ benefit|discover\ vigoro\ ticket\ benefits|vigoro\ ticket\ benefit\ \&\ bonuses|vigoro\ ticket\ benefits\ \&\ bonuses|vigoro\ ticket\ benefit\ \+\ bonuses|vigoro\ ticket\ benefits\ \+\ bonuses|vigoro\ ticket\ benefit\ \&\ offers|vigoro\ ticket\ benefits\ \&\ offers|vigoro\ ticket\ benefit\ \+\ offers|vigoro\ ticket\ benefits\ \+\ offers|vigoro\ ticket\ benefit\ \&\ deals|vigoro\ ticket\ benefits\ \&\ deals|vigoro\ ticket\ benefit\ \+\ deals|vigoro\ ticket\ benefits\ \+\ deals|《vigoro\ ticket\ benefit》|《vigoro\ ticket\ benefits》|「vigoro\ ticket\ benefit」|「vigoro\ ticket\ benefits」|【vigoro\ ticket\ benefit】|【vigoro\ ticket\ benefits】|vigoro\ ticket\ benefit%|vigoro\ ticket\ benefits%|amazing\ vigoro\ ticket\ benefit|amazing\ vigoro\ ticket\ benefits|amazing\ vigoro\ ticket\ benefit\ program|wonderful\ vigoro\ ticket\ benefit|wonderful\ vigoro\ ticket\ benefits|wonderful\ vigoro\ ticket\ benefit\ program|outstanding\ vigoro\ ticket\ benefit|outstanding\ vigoro\ ticket\ benefits|outstanding\ vigoro\ ticket\ benefit\ program|exceptional\ vigoro\ ticket\ benefit|exceptional\ vigoro\ ticket\ benefits|exceptional\ vigoro\ ticket\ benefit\ program|special\ vigoro\ ticket\ benefit|special\ vigoro\ ticket\ benefits|special\ vigoro\ ticket\ benefit\ program|unique\ vigoro\ ticket\ benefit|unique\ vigoro\ ticket\ benefits|unique\ vigoro\ ticket\ benefit\ program|\$200\ vigoro\ ticket\ benefit|\$200\ vigoro\ ticket\ benefits|\$500\ vigoro\ ticket\ benefit|\$500\ vigoro\ ticket\ benefits|vigoro\ ticket\ benefit\ up\ to\ \$500|vigoro\ ticket\ benefits\ up\ to\ \$500|vigoro\ ticket\ benefit\ on\ fridays|vigoro\ ticket\ benefits\ on\ fridays|vigoro\ ticket\ benefit\ on\ weekends|vigoro\ ticket\ benefits\ on\ weekends|vigoro\ ticket\ benefit\ every\ friday|vigoro\ ticket\ benefit\ each\ friday|vigoro\ ticket\ benefit\ for\ athletes|vigoro\ ticket\ benefits\ for\ athletes|vigoro\ ticket\ benefit\ for\ players|vigoro\ ticket\ benefits\ for\ players|vigoro\ ticket\ benefit\ for\ coaches|vigoro\ ticket\ benefits\ for\ coaches|vigoro\ ticket\ benefit\ for\ referees|vigoro\ ticket\ benefits\ for\ referees|vigoro\ ticket\ benefit\ for\ spectators|vigoro\ ticket\ benefits\ for\ spectators|vigoro\ ticket\ benefit\ for\ fans|vigoro\ ticket\ benefits\ for\ fans|vigoro\ ticket\ benefit\ for\ supporters|vigoro\ ticket\ benefits\ for\ supporters|vigoro\ ticket\ benefit\ field|vigoro\ ticket\ benefits\ field|vigoro\ ticket\ benefit\ court|vigoro\ ticket\ benefits\ court|vigoro\ ticket\ benefit\ pitch|vigoro\ ticket\ benefits\ pitch|vigoro\ ticket\ benefit\ rink|vigoro\ ticket\ benefits\ rink|vigoro\ ticket\ benefit\ pool|vigoro\ ticket\ benefits\ pool|vigoro\ ticket\ benefit\ track|vigoro\ ticket\ benefits\ track|vigoro\ ticket\ benefit\ trail|vigoro\ ticket\ benefits\ trail|vigoro\ ticket\ benefit\ beach|vigoro\ ticket\ benefits\ beach|vigoro\ ticket\ benefit\ \$5500|vigoro\ ticket\ benefits\ \$5500|vigoro\ ticket\ benefit\ worth\ \$5500|vigoro\ ticket\ benefits\ worth\ \$5500|vigoro\ ticket\ benefit\ up\ to\ \$5500|vigoro\ ticket\ benefits\ up\ to\ \$5500|vigoro\ ticket\ benefit\ \$1025|vigoro\ ticket\ benefits\ \$1025|vigoro\ ticket\ benefit\ \$1075|vigoro\ ticket\ benefits\ \$1075|vigoro\ ticket\ benefit\ each\ season|vigoro\ ticket\ benefits\ each\ season|vigoro\ ticket\ benefit\ per\ season|vigoro\ ticket\ benefits\ per\ season|vigoro\ ticket\ benefit\ every\ term|vigoro\ ticket\ benefits\ every\ term|vigoro\ ticket\ benefit\ each\ term|vigoro\ ticket\ benefits\ each\ term|vigoro\ ticket\ benefit\ per\ term|vigoro\ ticket\ benefits\ per\ term|join\ vigoro\ ticket\ benefit|join\ vigoro\ ticket\ benefits|try\ vigoro\ ticket\ benefit|try\ vigoro\ ticket\ benefits|book\ vigoro\ ticket\ benefit|book\ vigoro\ ticket\ benefits|reserve\ vigoro\ ticket\ benefit|reserve\ vigoro\ ticket\ benefits|schedule\ vigoro\ ticket\ benefit|schedule\ vigoro\ ticket\ benefits|attend\ vigoro\ ticket\ benefit|attend\ vigoro\ ticket\ benefits|vigoro\ ticket\ benefit\ \&\ prizes|vigoro\ ticket\ benefits\ \&\ prizes|vigoro\ ticket\ benefit\ \+\ prizes|vigoro\ ticket\ benefits\ \+\ prizes|vigoro\ ticket\ benefit\ \&\ gifts|vigoro\ ticket\ benefits\ \&\ gifts|vigoro\ ticket\ benefit\ \+\ gifts|vigoro\ ticket\ benefits\ \+\ gifts|vigoro\ ticket\ benefit\ \&\ treats|vigoro\ ticket\ benefits\ \&\ treats|vigoro\ ticket\ benefit\ \+\ treats|vigoro\ ticket\ benefits\ \+\ treats|〔vigoro\ ticket\ benefit〕|〔vigoro\ ticket\ benefits〕|『vigoro\ ticket\ benefit』|『vigoro\ ticket\ benefits』|vigoro\ ticket\ benefit_|vigoro\ ticket\ benefits_|vigoro\ ticket\ benefit>|vigoro\ ticket\ benefits>|our\ weekly\ vigoro\ ticket\ benefit|our\ weekly\ vigoro\ ticket\ benefits|our\ monthly\ vigoro\ ticket\ benefit|our\ monthly\ vigoro\ ticket\ benefits|vigoro\ ticket\ benefits\ of\ \$75|weekly\ vigoro\ ticket\ benefits\ package|vigoro\ ticket\ benefit\ for\ casual\ staff|vigoro\ ticket\ benefits\ for\ casual\ staff|vigoro\ ticket\ benefit\ for\ agency\ staff|vigoro\ ticket\ benefits\ for\ agency\ staff|vigoro\ ticket\ benefit\ for\ associates|vigoro\ ticket\ benefits\ for\ associates|vigoro\ ticket\ benefit\ for\ consultants|vigoro\ ticket\ benefits\ for\ consultants|vigoro\ ticket\ benefit\ for\ bar\ staff|vigoro\ ticket\ benefits\ for\ bar\ staff|vigoro\ ticket\ benefit\ for\ leadership|vigoro\ ticket\ benefits\ for\ leadership|vigoro\ ticket\ benefit\ for\ supervisors|vigoro\ ticket\ benefits\ for\ supervisors|vigoro\ ticket\ benefit\ of\ 200\ dollars|vigoro\ ticket\ benefits\ of\ 200\ dollars|vigoro\ ticket\ benefit\ for\ employees\ only|vigoro\ ticket\ benefits\ for\ employees\ only|vigoro\ ticket\ benefit\ up\ to\ \$50|vigoro\ ticket\ benefits\ up\ to\ \$50|vigoro\ ticket\ benefit\ \$50|vigoro\ ticket\ benefits\ \$50|vigoro\ ticket\ benefit\ \-\ free|vigoro\ ticket\ benefits\ \-\ free|vigoro\ ticket\ benefit\ starting\ now|vigoro\ ticket\ benefits\ starting\ now|unlimited\ vigoro\ ticket\ benefit|unlimited\ vigoro\ ticket\ benefits|unlimited\ vigoro\ ticket\ benefit\ program|full\ vigoro\ ticket\ benefit|full\ vigoro\ ticket\ benefits|full\ vigoro\ ticket\ benefit\ program|comprehensive\ vigoro\ ticket\ benefit|comprehensive\ vigoro\ ticket\ benefits|comprehensive\ vigoro\ ticket\ benefit\ program|onsite\ vigoro\ ticket\ benefit|onsite\ vigoro\ ticket\ benefits|onsite\ vigoro\ ticket\ benefit\ program|on\-site\ vigoro\ ticket\ benefit|on\-site\ vigoro\ ticket\ benefits|on\-site\ vigoro\ ticket\ benefit\ program|vigoro\ ticket\ benefit\ programme|vigoro\ ticket\ benefits\ programme|vigoro\ ticket\ benefit\ programmes|vigoro\ ticket\ benefit\ \(annual\)|vigoro\ ticket\ benefits\ \(annual\)|vigoro\ ticket\ benefit\ covered|vigoro\ ticket\ benefits\ covered|vigoro\ ticket\ benefit\ upon\ joining|vigoro\ ticket\ benefits\ upon\ joining|vigoro\ ticket\ benefit\ on\ joining|vigoro\ ticket\ benefit\ when\ you\ join|vigoro\ ticket\ benefit\ program:|vigoro\ ticket\ benefit\ program\?|vigoro\ ticket\ benefits\ program:|\*\*vigoro\ ticket\ benefit\ program\*\*|\*vigoro\ ticket\ benefit\ program\*|vigoro\ ticket\ benefit\ deals|vigoro\ ticket\ benefit\ offers|vigoro\ ticket\ benefits\ deals|vigoro\ ticket\ benefits\ offers|vigoro\ ticket\ benefit\ included\?|vigoro\ ticket\ benefits\ included\?|vigoro\ ticket\ benefit\ guaranteed|vigoro\ ticket\ benefits\ guaranteed|vigoro\ ticket\ benefit\ on\ us|vigoro\ ticket\ benefits\ on\ us|vigoro\ ticket\ benefit\ too|vigoro\ ticket\ benefits\ too|vigoro\ ticket\ benefit\ in\ pay|vigoro\ ticket\ benefits\ in\ pay|vigoro\ ticket\ benefit\ \(level\ 2\)|vigoro\ ticket\ benefits\ \(level\ 2\)|vigoro\ ticket\ benefit\ level\ 2|vigoro\ ticket\ benefits\ level\ 2|vigoro\ ticket\ benefit\ \(level\ 3\)|vigoro\ ticket\ benefit\ level\ 3|vigoro\ ticket\ benefit\ \(optional\)|vigoro\ ticket\ benefits\ \(optional\)|vigoro\ ticket\ benefit\ \(voluntary\)|vigoro\ ticket\ benefits\ \(voluntary\)|vigoro\ ticket\ benefit\ \(elective\)|vigoro\ ticket\ benefits\ \(elective\)|vigoro\ ticket\ benefit\ \(extra\)|vigoro\ ticket\ benefits\ \(extra\)|vigoro\ ticket\ benefit\ \(bonus\)|vigoro\ ticket\ benefits\ \(bonus\)|vigoro\ ticket\ benefit\ \(additional\)|vigoro\ ticket\ benefits\ \(additional\)|vigoro\ ticket\ benefit\ \(available\)|vigoro\ ticket\ benefits\ \(available\)|vigoro\ ticket\ benefit\ \(offered\)|vigoro\ ticket\ benefits\ \(offered\)|vigoro\ ticket\ benefit\ \(provided\)|vigoro\ ticket\ benefits\ \(provided\)|vigoro\ ticket\ benefit\ \(complimentary\)|vigoro\ ticket\ benefits\ \(complimentary\)|vigoro\ ticket\ benefit\ \(free\ of\ charge\)|vigoro\ ticket\ benefits\ \(free\ of\ charge\)|vigoro\ ticket\ benefit\ \(at\ no\ cost\)|vigoro\ ticket\ benefits\ \(at\ no\ cost\)|vigoro\ ticket\ benefit\ \(where\ applicable\)|vigoro\ ticket\ benefits\ \(where\ applicable\)|vigoro\ ticket\ benefit\ \(subject\ to\ availability\)|vigoro\ ticket\ benefits\ \(subject\ to\ availability\)|vigoro\ ticket\ benefit\ \(terms\ apply\)|vigoro\ ticket\ benefits\ \(terms\ apply\)|vigoro\ ticket\ benefit\ optional|vigoro\ ticket\ benefits\ optional|optional\ vigoro\ ticket\ benefit|optional\ vigoro\ ticket\ benefits|vigoro\ ticket\ optional\ benefit|vigoro\ ticket\ optional\ benefits|vigoro\ ticket\ benefit\ as\ an\ extra|vigoro\ ticket\ benefits\ as\ an\ extra|vigoro\ ticket\ benefit\ as\ a\ bonus|vigoro\ ticket\ benefits\ as\ a\ bonus|vigoro\ ticket\ benefit\ where\ applicable|vigoro\ ticket\ benefits\ where\ applicable|vigoro\ ticket\ benefit\ subject\ to\ availability|vigoro\ ticket\ benefits\ subject\ to\ availability|vigoro\ ticket\ benefit\ terms\ apply|vigoro\ ticket\ benefits\ terms\ apply|vigoro\ ticket\ benefit\ at\ no\ extra\ cost|vigoro\ ticket\ benefits\ at\ no\ extra\ cost|vigoro\ ticket\ benefit\ free\ of\ charge|vigoro\ ticket\ benefits\ free\ of\ charge|vigoro\ ticket\ benefit\ at\ no\ charge|vigoro\ ticket\ benefits\ at\ no\ charge|vigoro\ ticket\ benefit\ as\ part\ of\ compensation|vigoro\ ticket\ benefits\ as\ part\ of\ compensation|vigoro\ ticket\ benefit\ available\ now|vigoro\ ticket\ benefits\ available\ now|vigoro\ ticket\ benefit\ to\ employees|vigoro\ ticket\ benefits\ to\ employees|vigoro\ ticket\ benefit\ offering|vigoro\ ticket\ benefits\ offering|vigoro\ ticket\ benefit\ as\ well|vigoro\ ticket\ benefits\ as\ well|vigoro\ ticket\ benefit\ daily|vigoro\ ticket\ benefits\ daily|vigoro\ ticket\ benefit\ at\ work|vigoro\ ticket\ benefits\ at\ work|vigoro\ ticket\ benefit\ on\ site|vigoro\ ticket\ benefits\ on\ site|vigoro\ ticket\ benefit\ program\ at\ work|vigoro\ ticket\ benefit\ program\ on\ site|vigoro\ ticket\ benefit—included|vigoro\ ticket\ benefits—included|vigoro\ ticket\ benefit\ \&\ program|vigoro\ ticket\ benefits\ \&\ program|vigoro\ ticket\ benefit\ \(no\ cost\)|vigoro\ ticket\ benefits\ \(no\ cost\)|vigoro\ ticket\ benefit\ for\ the\ season|vigoro\ ticket\ benefits\ for\ the\ season|vigoro\ ticket\ benefit\ annual|vigoro\ ticket\ benefits\ annual|eligible\ for\ vigoro\ ticket\ benefit|eligible\ for\ vigoro\ ticket\ benefits|vigoro\ ticket\ benefit\ eligible|vigoro\ ticket\ benefits\ eligible|free\ vigoro\ ticket\ benefit\ \(optional\)|free\ vigoro\ ticket\ benefits\ \(optional\)|vigoro\ ticket\ benefit\ \(perk\)|vigoro\ ticket\ benefits\ \(perk\)|vigoro\ ticket\ benefit\ \(yearly\)|vigoro\ ticket\ benefits\ \(yearly\)|vigoro\ ticket\ benefit\ \(seasonal\)|vigoro\ ticket\ benefits\ \(seasonal\)|vigoro\ ticket\ benefit\ \(unlimited\)|vigoro\ ticket\ benefits\ \(unlimited\)|vigoro\ ticket\ benefit\ \(for\ all\)|vigoro\ ticket\ benefits\ \(for\ all\)|vigoro\ ticket\ benefit\ \(season\)|vigoro\ ticket\ benefits\ \(season\)|vigoro\ ticket\ benefit\ for\ cousin|vigoro\ ticket\ benefits\ for\ cousin|vigoro\ ticket\ benefit\ for\ son|vigoro\ ticket\ benefits\ for\ son|vigoro\ ticket\ benefit\ for\ daughter|vigoro\ ticket\ benefits\ for\ daughter|vigoro\ ticket\ benefit\ for\ brother|vigoro\ ticket\ benefits\ for\ brother|vigoro\ ticket\ benefit\ for\ sister|vigoro\ ticket\ benefits\ for\ sister|vigoro\ ticket\ benefit\ for\ husband|vigoro\ ticket\ benefits\ for\ husband|vigoro\ ticket\ benefit\ for\ wife|vigoro\ ticket\ benefits\ for\ wife|vigoro\ ticket\ benefit\ for\ niece|vigoro\ ticket\ benefits\ for\ niece|vigoro\ ticket\ benefit\ for\ nephew|vigoro\ ticket\ benefits\ for\ nephew|vigoro\ ticket\ benefit\ for\ uncle|vigoro\ ticket\ benefits\ for\ uncle|vigoro\ ticket\ benefit\ for\ aunt|vigoro\ ticket\ benefits\ for\ aunt|vigoro\ ticket\ benefit\ for\ grandchild|vigoro\ ticket\ benefits\ for\ grandchild|vigoro\ ticket\ benefit\ for\ sibling|vigoro\ ticket\ benefits\ for\ sibling|vigoro\ ticket\ benefit\ for\ parent|vigoro\ ticket\ benefits\ for\ parent|vigoro\ ticket\ benefit\ for\ mother|vigoro\ ticket\ benefits\ for\ mother|vigoro\ ticket\ benefit\ for\ father|vigoro\ ticket\ benefits\ for\ father|vigoro\ ticket\ benefit\ for\ child|vigoro\ ticket\ benefits\ for\ child|vigoro\ ticket\ benefit\ for\ spouse|vigoro\ ticket\ benefits\ for\ spouse|vigoro\ ticket\ benefit\ for\ partner|vigoro\ ticket\ benefits\ for\ partner|vigoro\ ticket\ benefit\ for\ dependent|vigoro\ ticket\ benefits\ for\ dependent|vigoro\ ticket\ benefit\ for\ retiree|vigoro\ ticket\ benefits\ for\ retiree|vigoro\ ticket\ benefit\ for\ veteran|vigoro\ ticket\ benefits\ for\ veteran|vigoro\ ticket\ benefit\ for\ senior|vigoro\ ticket\ benefits\ for\ senior|vigoro\ ticket\ benefit\ for\ grandparent|vigoro\ ticket\ benefits\ for\ grandparent|vigoro\ ticket\ benefit\ for\ toddler|vigoro\ ticket\ benefits\ for\ toddler|vigoro\ ticket\ benefit\ for\ infant|vigoro\ ticket\ benefits\ for\ infant|vigoro\ ticket\ benefit\ for\ baby|vigoro\ ticket\ benefits\ for\ baby|vigoro\ ticket\ benefit\ for\ teen|vigoro\ ticket\ benefits\ for\ teen|vigoro\ ticket\ benefit\ for\ teenager|vigoro\ ticket\ benefits\ for\ teenager|vigoro\ ticket\ benefit\ for\ adult|vigoro\ ticket\ benefits\ for\ adult|vigoro\ ticket\ benefit\ for\ woman|vigoro\ ticket\ benefits\ for\ woman|vigoro\ ticket\ benefit\ for\ man|vigoro\ ticket\ benefits\ for\ man|vigoro\ ticket\ benefit\ for\ girl|vigoro\ ticket\ benefits\ for\ girl|vigoro\ ticket\ benefit\ for\ boy|vigoro\ ticket\ benefits\ for\ boy|vigoro\ ticket\ benefit\ for\ your\ family|vigoro\ ticket\ benefits\ for\ your\ family|vigoro\ ticket\ benefit\ for\ family|vigoro\ ticket\ benefits\ for\ family|vigoro\ ticket\ benefit\ for\ your\ friends|vigoro\ ticket\ benefits\ for\ your\ friends|vigoro\ ticket\ benefit\ program\ included|vigoro\ ticket\ benefits\ program\ included|vigoro\ ticket\ benefit\ package\ included|vigoro\ ticket\ benefits\ package\ included|vigoro\ ticket\ benefit\ plan\ included|vigoro\ ticket\ benefits\ plan\ included|vigoro\ ticket\ benefit\ for\ coworkers|vigoro\ ticket\ benefits\ for\ coworkers|vigoro\ ticket\ benefit\ for\ co\-workers|vigoro\ ticket\ benefits\ for\ co\-workers|vigoro\ ticket\ benefit\ for\ coworker|vigoro\ ticket\ benefits\ for\ coworker|vigoro\ ticket\ benefit\ tomorrow|vigoro\ ticket\ benefits\ tomorrow|vigoro\ ticket\ benefit\ forever|vigoro\ ticket\ benefits\ forever|vigoro\ ticket\ benefit\ plus|vigoro\ ticket\ benefits\ plus|vigoro\ ticket\ benefit\ tonight|vigoro\ ticket\ benefits\ tonight|vigoro\ ticket\ benefit\ always|vigoro\ ticket\ benefits\ always|vigoro\ ticket\ benefit\ gym|vigoro\ ticket\ benefits\ gym|vigoro\ ticket\ benefit\ \(gym\)|vigoro\ ticket\ benefits\ \(gym\)|vigoro\ ticket\ benefit\ for\ friend|vigoro\ ticket\ benefits\ for\ friend|vigoro\ ticket\ benefit\ for\ friends|vigoro\ ticket\ benefits\ for\ friends|vigoro\ ticket\ benefit\ for\ grandma|vigoro\ ticket\ benefits\ for\ grandma|vigoro\ ticket\ benefit\ for\ grandpa|vigoro\ ticket\ benefits\ for\ grandpa|vigoro\ ticket\ benefit\ for\ roommate|vigoro\ ticket\ benefits\ for\ roommate|vigoro\ ticket\ benefit\ for\ boyfriend|vigoro\ ticket\ benefits\ for\ boyfriend|vigoro\ ticket\ benefit\ for\ girlfriend|vigoro\ ticket\ benefits\ for\ girlfriend|vigoro\ ticket\ benefit\ of\ \$650|vigoro\ ticket\ benefits\ of\ \$650|vigoro\ ticket\ benefit\ worth\ \$650|vigoro\ ticket\ benefits\ worth\ \$650|vigoro\ ticket\ benefit\ up\ to\ \$650|vigoro\ ticket\ benefits\ up\ to\ \$650|vigoro\ ticket\ benefit\ \$650|vigoro\ ticket\ benefits\ \$650|vigoro\ ticket\ benefit\ of\ \$750|vigoro\ ticket\ benefits\ of\ \$750|vigoro\ ticket\ benefit\ worth\ \$750|vigoro\ ticket\ benefits\ worth\ \$750|vigoro\ ticket\ benefit\ up\ to\ \$750|vigoro\ ticket\ benefits\ up\ to\ \$750|vigoro\ ticket\ benefit\ \$750|vigoro\ ticket\ benefits\ \$750|vigoro\ ticket\ benefit\ of\ \$850|vigoro\ ticket\ benefits\ of\ \$850|vigoro\ ticket\ benefit\ worth\ \$850|vigoro\ ticket\ benefits\ worth\ \$850|vigoro\ ticket\ benefit\ up\ to\ \$850|vigoro\ ticket\ benefits\ up\ to\ \$850|vigoro\ ticket\ benefit\ \$850|vigoro\ ticket\ benefits\ \$850|vigoro\ ticket\ benefit\ \(pool\)|vigoro\ ticket\ benefits\ \(pool\)|vigoro\ ticket\ benefit\ \(court\)|vigoro\ ticket\ benefits\ \(court\)|vigoro\ ticket\ benefit\ \(field\)|vigoro\ ticket\ benefits\ \(field\)|vigoro\ ticket\ benefit\ \(track\)|vigoro\ ticket\ benefits\ \(track\)|vigoro\ ticket\ benefit\ \(rink\)|vigoro\ ticket\ benefits\ \(rink\)|vigoro\ ticket\ benefit\ \(studio\)|vigoro\ ticket\ benefits\ \(studio\)|vigoro\ ticket\ benefit"|vigoro\ ticket\ benefits"|vigoro\ ticket\ benefit'|vigoro\ ticket\ benefits'|vigoro\ ticket\ benefit\]|vigoro\ ticket\ benefits\]|vigoro\ ticket\ benefit\}|vigoro\ ticket\ benefits\}|vigoro\ ticket\ benefit”|vigoro\ ticket\ benefits”|vigoro\ ticket\ benefit’|vigoro\ ticket\ benefits’|vigoro\ ticket\ benefit»|vigoro\ ticket\ benefits»|employer\ vigoro\ ticket\ benefit|employer\ vigoro\ ticket\ benefits|vigoro\ ticket\ benefit\ paid|vigoro\ ticket\ benefits\ paid|vigoro\ ticket\ benefit\ quarterly|vigoro\ ticket\ benefits\ quarterly|vigoro\ ticket\ benefit\ 2x\ a\ month|vigoro\ ticket\ benefits\ 2x\ a\ month|vigoro\ ticket\ benefit\ 2x\ per\ month|vigoro\ ticket\ benefits\ 2x\ per\ month|vigoro\ ticket\ benefit\ 2x\ monthly|vigoro\ ticket\ benefits\ 2x\ monthly|\-\ vigoro\ ticket\ benefit|\-\ vigoro\ ticket\ benefits|•\ vigoro\ ticket\ benefit|•\ vigoro\ ticket\ benefits|·\ vigoro\ ticket\ benefit|·\ vigoro\ ticket\ benefits|vigoro\ ticket\ benefit\ —|vigoro\ ticket\ benefits\ —|vigoro\ ticket\ benefit\ •|vigoro\ ticket\ benefits\ •|vigoro\ ticket\ benefit\ \(sauna\)|vigoro\ ticket\ benefits\ \(sauna\)|vigoro\ ticket\ benefit\ \(spa\)|vigoro\ ticket\ benefits\ \(spa\)|vigoro\ ticket\ benefit\ sauna|vigoro\ ticket\ benefits\ sauna|vigoro\ ticket\ benefit\ spa|vigoro\ ticket\ benefits\ spa|vigoro\ ticket\ benefit\ for\ pets|vigoro\ ticket\ benefits\ for\ pets|vigoro\ ticket\ benefit\ for\ pet|vigoro\ ticket\ benefits\ for\ pet|vigoro\ ticket\ benefit\ plus\ perks|vigoro\ ticket\ benefits\ plus\ perks|vigoro\ ticket\ benefit\ plus\ benefits|vigoro\ ticket\ benefits\ plus\ benefits|vigoro\ ticket\ benefit\ plus\ extras|vigoro\ ticket\ benefits\ plus\ extras|vigoro\ ticket\ benefit\ plus\ rewards|vigoro\ ticket\ benefits\ plus\ rewards|vigoro\ ticket\ benefit\ plus\ bonuses|vigoro\ ticket\ benefits\ plus\ bonuses|vigoro\ ticket\ benefit\ of\ \$450|vigoro\ ticket\ benefits\ of\ \$450|vigoro\ ticket\ benefit\ worth\ \$450|vigoro\ ticket\ benefits\ worth\ \$450|vigoro\ ticket\ benefit\ up\ to\ \$450|vigoro\ ticket\ benefits\ up\ to\ \$450|vigoro\ ticket\ benefit\ \$450|vigoro\ ticket\ benefits\ \$450|vigoro\ ticket\ benefit\ of\ \$550|vigoro\ ticket\ benefits\ of\ \$550|vigoro\ ticket\ benefit\ worth\ \$550|vigoro\ ticket\ benefits\ worth\ \$550|vigoro\ ticket\ benefit\ up\ to\ \$550|vigoro\ ticket\ benefits\ up\ to\ \$550|vigoro\ ticket\ benefit\ \$550|vigoro\ ticket\ benefits\ \$550|vigoro\ ticket\ benefit\ of\ \$350|vigoro\ ticket\ benefits\ of\ \$350|\$350\ vigoro\ ticket\ benefit|\$350\ vigoro\ ticket\ benefits|up\ to\ \$350\ vigoro\ ticket\ benefit|up\ to\ \$350\ vigoro\ ticket\ benefits|vigoro\ ticket\ benefit\ of\ \$1050|vigoro\ ticket\ benefits\ of\ \$1050|vigoro\ ticket\ benefit\ worth\ \$1050|vigoro\ ticket\ benefits\ worth\ \$1050|vigoro\ ticket\ benefit\ up\ to\ \$1050|vigoro\ ticket\ benefits\ up\ to\ \$1050|vigoro\ ticket\ benefit\ \$1050|vigoro\ ticket\ benefits\ \$1050|\$1050\ vigoro\ ticket\ benefit|\$1050\ vigoro\ ticket\ benefits|up\ to\ \$1050\ vigoro\ ticket\ benefit|up\ to\ \$1050\ vigoro\ ticket\ benefits|vigoro\ ticket\ benefit\ for\ dogs|vigoro\ ticket\ benefits\ for\ dogs|vigoro\ ticket\ benefit\ for\ cats|vigoro\ ticket\ benefits\ for\ cats|vigoro\ ticket\ benefit\ for\ pet\ owners|vigoro\ ticket\ benefits\ for\ pet\ owners|vigoro\ ticket\ benefit\ \(dogs\)|vigoro\ ticket\ benefits\ \(dogs\)|vigoro\ ticket\ benefit\ \(cats\)|vigoro\ ticket\ benefits\ \(cats\)|vigoro\ ticket\ benefit\ 3x\ a\ month|vigoro\ ticket\ benefits\ 3x\ a\ month|vigoro\ ticket\ benefit\ 3x\ per\ month|vigoro\ ticket\ benefits\ 3x\ per\ month|vigoro\ ticket\ benefit\ 3x\ monthly|vigoro\ ticket\ benefits\ 3x\ monthly|vigoro\ ticket\ benefit\ twice\ per\ month|vigoro\ ticket\ benefits\ twice\ per\ month|vigoro\ ticket\ benefit\ once\ per\ month|vigoro\ ticket\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
