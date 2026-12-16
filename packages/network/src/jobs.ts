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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:aerobics\ credit\ benefit|aerobics\ credit\ benefit\ program|aerobics\ credit\ provided\ benefit|aerobics\ credit\ allowance\ benefit|aerobics\ credit\ stipend\ benefit|aerobics\ credit\ coverage\ benefit|aerobics\ credit\ perk\ benefit\ program|aerobics\ credit\ access\ benefit\ program|aerobics\ credit\ benefit\ provided|employee\ aerobics\ credit\ benefit|aerobics\ credit\ benefit\ program\ provided|aerobics\ credit\ benefits|aerobics\ credit\ benefit\ included|aerobics\ credit\ benefit\ package|includes\ aerobics\ credit\ benefit|free\ aerobics\ credit\ benefit|aerobics\ credit\ benefit\-program|aerobics\-credit\ benefit\-program|aerobics\ credit\ benefit\ plan|aerobics\ credit\ benefit\ offered|aerobics\ credit\ benefits\ program|aerobics\ credit\-benefit|aerobics\-credit\ benefit|aerobics\-credit\-benefit|aerobics\ credit\-benefit\ program|aerobics\ credit\ benefits\ package|employee\ aerobics\ credit\ benefits|aerobics\ credit\ benefits\ included|aerobics\-credit\ benefits|aerobics\ credit\ benefits\ plan|aerobics\ credit\ benefits\ offered|includes\ aerobics\ credit\ benefits|free\ aerobics\ credit\ benefits|a\ aerobics\ credit\ benefit|the\ aerobics\ credit\ benefit|\(aerobics\ credit\ benefit\)|aerobics\ credit\ benefit\?|aerobics\ credit\ benefit:|aerobics–credit\ benefit|a\ aerobics\ credit\ benefits|the\ aerobics\ credit\ benefits|free\ aerobics\ credit\ benefits\ program|includes\ aerobics\ credit\ benefit\ program|free\ aerobics\ credit\ benefit\ program|aerobics\ credit\ benefit\ available|aerobics\ credit\ benefits\ available|our\ aerobics\ credit\ benefit|with\ aerobics\ credit\ benefit|aerobics\ credit–benefit|aerobics\ credit\ benefit\ for\ employees|aerobics\ credit\ benefits\ for\ employees|aerobics\ credit\ benefit\ for\ staff|aerobics\ credit\ benefits\ for\ staff|aerobics\ credit\ benefit\ for\ all\ staff|aerobics\ credit\ benefits\ for\ all\ staff|aerobics—credit\ benefit|aerobics\ credit—benefit|aerobics—credit\ benefits|aerobics\ credit—benefits|aerobics–credit\ benefits|aerobics\ credit–benefits|aerobics\ credit\-benefits|aerobics\-credit\-benefits|aerobics\ credit\-benefits\ program|aerobics\-credit\ benefits\ program|aerobics\ credit\ benefit\ for\ all\ employees|aerobics\ credit\ benefits\ for\ all\ employees|aerobics\-credit\ benefit\ program|aerobics\-credit\ benefit\ plan|aerobics\-credit\ benefits\ plan|aerobics\ credit\ benefit\ programs|aerobics\ credit\ benefits\ programs|aerobics\ credit\ benefits\-program|aerobics–credit\ benefit\ program|aerobics—credit\ benefit\ program|a\ aerobics\ credit\ benefit\ program|the\ aerobics\ credit\ benefit\ program|a\ aerobics\ credit\ benefits\ program|aerobics–credit–benefit|aerobics–credit–benefits|aerobics—credit—benefit|aerobics\ credit\ benefit\ for\ team|aerobics\ credit\ benefits\ for\ team|aerobics\ credit\ benefit\ for\ the\ team|aerobics\ credit\ benefits\ for\ the\ team|including\ aerobics\ credit\ benefit|including\ aerobics\ credit\ benefits|includes\ a\ aerobics\ credit\ benefit|includes\ the\ aerobics\ credit\ benefit|including\ a\ aerobics\ credit\ benefit|including\ the\ aerobics\ credit\ benefit|your\ aerobics\ credit\ benefit|aerobics\ credit\ benefit\ packages|aerobics\ credit\ benefit\ plans|aerobics\ credit\ benefits\ packages|aerobics\ credit\ benefits\ plans|aerobics\ credit\ benefit\ for\ everyone|aerobics\ credit\ benefits\ for\ everyone|aerobics\ credit\ benefit\ for\ members|aerobics\ credit\ benefit\ for\ workers|aerobics—credit—benefits|aerobics\ credit\ benefit\ for\ team\ members|aerobics\ credit\ benefit\ for\ colleagues|aerobics\ credit\ benefits\ for\ colleagues|aerobics\ credit\ benefit\ for\ teammates|aerobics\ credit\ benefits\ for\ teammates|aerobics\ credit\ benefits\ for\ workers|aerobics\ credit\ benefit\ for\ all\ workers|aerobics\ credit\ benefit\ for\ personnel|aerobics\ credit\ benefits\ for\ personnel|aerobics\ credit\ benefits\ for\ all\ workers|aerobics\ credit\ benefits\ for\ all\ members|aerobics\ credit\ benefit\ for\ all\ members|aerobics\ credit\ benefit\ program\ for\ employees|aerobics\ credit\ benefits\ program\ for\ employees|aerobics\ credit\ benefit\ plan\ for\ staff|aerobics\ credit\ benefits\ plan\ for\ staff|aerobics\ credit\ benefit\ program\ for\ staff|aerobics\ credit\ benefit\ plan\ for\ employees|aerobics\ credit\ benefits\ program\ for\ staff|aerobics\ credit\ benefits\ plan\ for\ employees|aerobics\ credit\ benefit\ for\ our\ staff|aerobics\ credit\ benefits\ for\ our\ staff|aerobics\ credit\ benefit\ for\ our\ team|aerobics\ credit\ benefits\ for\ our\ team|aerobics\ credit\ benefit\ for\ our\ employees|employee\ aerobics\ credit\ benefit\ program|employee\ aerobics\ credit\ benefits\ program|employee\ aerobics\ credit\ benefit\ plan|employees\ aerobics\ credit\ benefit\ program|staff\ aerobics\ credit\ benefit\ program|monthly\ aerobics\ credit\ benefit|monthly\ aerobics\ credit\ benefits|monthly\ aerobics\ credit\ benefit\ program|monthly\ aerobics\ credit\ benefits\ program|monthly\ aerobics\ credit\ benefit\ plan|monthly\ aerobics\ credit\ benefits\ plan|free\ aerobics\ credit\ benefit\ plan|free\ aerobics\ credit\ benefits\ plan|aerobics\ credit\ benefit\ plan\ provided|aerobics\ credit\ benefits\ plan\ provided|aerobics\ credit\ benefit\ package\ provided|our\ aerobics\ credit\ benefits|aerobics\-credit\ benefit\ for\ staff|aerobics\-credit\ benefits\ for\ staff|aerobics\-credit\ benefit\ for\ employees|aerobics\-credit\ benefit\ for\ team|aerobics\-credit\ benefit\ for\ all\ employees|aerobics\-credit\ benefit\ for\ all\ staff|aerobics\ credit\ benefit\ for\ contractors|aerobics\ credit\ benefits\ for\ contractors|aerobics\ credit\ benefit\ scheme|aerobics\ credit\ benefits\ scheme|a\ aerobics\-credit\-benefit|a\ aerobics\-credit\ benefit|a\ aerobics\ credit\-benefit|the\ aerobics\-credit\-benefit|the\ aerobics\-credit\ benefits|the\ aerobics\ credit\-benefits|the\ aerobics\-credit\-benefits|aerobics\-credit\ benefits\ programs|aerobics\-credit\-benefits\ programs|aerobics\ credit\-benefits\ programs|annual\ aerobics\ credit\ benefit|annual\ aerobics\ credit\ benefits|annual\ aerobics\ credit\ benefit\ program|annual\ aerobics\ credit\ benefit\ plan|aerobics\ credit\ benefit\ for\ interns|aerobics\ credit\ benefits\ for\ interns|aerobics\ credit\ benefit\ program\ for\ interns|generous\ aerobics\ credit\ benefit|generous\ aerobics\ credit\ benefits|aerobics\ credit\ benefit\ for\ you|aerobics\ credit\ benefits\ for\ you|with\ a\ aerobics\ credit\ benefit|with\ a\ aerobics\ credit\ benefits|aerobics\ credit\ benefit\ program\ for\ team|aerobics\ credit\ benefits\ program\ for\ team|aerobics\ credit\ benefit\ plan\ for\ team|aerobics\ credit\ benefits\ plan\ for\ team|aerobics\ credit\ benefit\ program\ for\ the\ team|aerobics\ credit\ benefit\ plan\ for\ the\ team|aerobics\ credit\ benefit\ program\ for\ our\ team|aerobics\ credit\ benefit\ plan\ for\ our\ team|aerobics\ credit\ benefit\ package\ for\ team|aerobics\ credit\ benefits\ package\ for\ team|aerobics\ credit\ benefit\ programs\ for\ team|aerobics\ credit\ benefit\ plans\ for\ team|aerobics\ credit\ benefit\ for\ new\ hires|aerobics\ credit\ benefits\ for\ new\ hires|aerobics\ credit\ benefit\ program\ for\ new\ hires|quarterly\ aerobics\ credit\ benefit|quarterly\ aerobics\ credit\ benefits|quarterly\ aerobics\ credit\ benefit\ program|quarterly\ aerobics\ credit\ benefit\ plan|aerobics\ credits\ benefit|aerobics\ credits\ benefits|aerobics\ credit\ benefit\ monthly|aerobics\ credit\ benefits\ monthly|wellness\ aerobics\ credit\ benefit|aerobics\ credit\ benefit\.\.\.|aerobics\ credit\ benefit\ program\ for\ all\ employees|aerobics\ credit\ benefit\ plan\ for\ all\ staff|aerobics\ credit\ benefit\ package\ for\ employees|aerobics\ credit\ benefit\ program\ for\ contractors|aerobics\ credit\ benefit\ scheme\ for\ employees|aerobics\ credit\ benefit\ for\ all\ team\ members|aerobics\ credit\ benefit\ available\ for\ employees|aerobics\ credit\ benefit\ included\ for\ staff|aerobics\ credit\ benefit\ stipend|aerobics\ credit\ benefit\ of\ \$100|aerobics\ credit\ benefits\ program\ for\ all\ employees|aerobics\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ aerobics\ credit\ benefit|free\ monthly\ aerobics\ credit\ benefits|monthly\ free\ aerobics\ credit\ benefit|free\ weekly\ aerobics\ credit\ benefit|free\ annual\ aerobics\ credit\ benefit|free\ quarterly\ aerobics\ credit\ benefit|weekly\ aerobics\ credit\ benefit|weekly\ aerobics\ credit\ benefits|daily\ aerobics\ credit\ benefit|daily\ aerobics\ credit\ benefits|generous\ aerobics\ credit\ benefit\ program|generous\ aerobics\ credit\ benefits\ program|generous\ aerobics\ credit\ benefit\ plan|generous\ aerobics\ credit\ benefit\ package|monthly\ aerobics\ credit\ benefit\ package|monthly\ aerobics\ credit\ benefits\ package|annual\ aerobics\ credit\ benefit\ package|quarterly\ aerobics\ credit\ benefit\ package|weekly\ aerobics\ credit\ benefit\ package|monthly\ aerobics\ credit\ stipend\ benefit|aerobics\ credit\ benefit\ entitlement|aerobics\ credit\ benefits\ entitlement|aerobics\ credit\ benefit\ offer|aerobics\ credit\ benefits\ offer|aerobics\ credit\ benefit\ perk|aerobics\ credit\ benefits\ perk|aerobics\ credit\ benefit\ available\ for\ staff|aerobics\ credit\ benefit\ \(included\)|aerobics\ credit\ benefits\ \(included\)|free\ aerobics\ credit\ benefit\ for\ staff|free\ aerobics\ credit\ benefits\ for\ staff|free\ aerobics\ credit\ benefit\ for\ employees|free\ aerobics\ credit\ benefits\ for\ employees|free\ aerobics\ credit\ benefit\ for\ team|free\ aerobics\ credit\ benefit\ for\ all\ staff|free\ aerobics\ credit\ benefit\ for\ our\ staff|free\ aerobics\ credit\ benefit\ for\ our\ team|our\ aerobics\ credit\ benefit\ program|our\ aerobics\ credit\ benefits\ program|our\ aerobics\ credit\ benefit\ plan|our\ aerobics\ credit\ benefits\ plan|our\ aerobics\ credit\ benefit\ package|our\ aerobics\ credit\ benefits\ package|your\ aerobics\ credit\ benefit\ program|your\ aerobics\ credit\ benefit\ plan|aerobics\ credit\ benefit\ for\ remote\ staff|aerobics\ credit\ benefits\ for\ remote\ staff|aerobics\ credit\ benefit\ for\ remote\ employees|aerobics\ credit\ benefits\ for\ remote\ employees|aerobics\ credit\ benefit\ for\ remote\ team|aerobics\ credit\ benefit\ for\ remote\ workers|aerobics\ credit\ benefit\ for\ remote\ team\ members|remote\ aerobics\ credit\ benefit|remote\ aerobics\ credit\ benefits|remote\ aerobics\ credit\ benefit\ program|aerobics\ credit\ benefit\ for\ hybrid\ staff|aerobics\ credit\ benefit\ for\ hybrid\ employees|hybrid\ aerobics\ credit\ benefit|aerobics\ credit\ benefit\ for\ on\-site\ staff|staff\ aerobics\ credit\ benefit|staff\ aerobics\ credit\ benefits|aerobics\ credit\ benefit\ schemes|aerobics\ credit\ benefits\ schemes|aerobics\ credit\ benefit\ of\ \$50|aerobics\ credit\ benefits\ of\ \$50|aerobics\ credit\ benefit\ of\ \$25|aerobics\ credit\ benefit\ of\ \$200|monthly\ free\ aerobics\ credit\ benefits|free\ monthly\ aerobics\ credit\ benefit\ program|with\ aerobics\ credit\ benefits|with\ the\ aerobics\ credit\ benefit|with\ the\ aerobics\ credit\ benefits|our\ aerobics\ credit\ benefit\ for\ staff|our\ aerobics\ credit\ benefits\ for\ staff|our\ aerobics\ credit\ benefit\ for\ employees|our\ aerobics\ credit\ benefit\ for\ team|your\ aerobics\ credit\ benefit\ for\ staff|aerobics\ credit\ benefits\ provided|aerobics\ credit\ benefit\ provided\ for\ staff|weekly\ aerobics\ credit\ benefit\ program|weekly\ aerobics\ credit\ benefits\ program|weekly\ aerobics\ credit\ benefit\ plan|daily\ aerobics\ credit\ benefit\ program|aerobics\ credit\ benefit\ for\ part\-timers|aerobics\ credit\ benefits\ for\ part\-timers|aerobics\ credit\ benefit\ for\ part\-time\ staff|aerobics\ credit\ benefit\ for\ full\-time\ staff|complimentary\ aerobics\ credit\ benefit|complimentary\ aerobics\ credit\ benefits|aerobics\ credit\ benefit\ for\ vendors|aerobics\ credit\ benefits\ for\ vendors|aerobics\ credit\ benefit\ onsite|aerobics\ credit\ benefits\ onsite|aerobics\ credit\ benefit\ on\-site|aerobics\ credit\ benefit\ for\ seasonal\ staff|aerobics\ credit\ benefits\ for\ seasonal\ staff|aerobics\ credit\ benefit\ for\ temporary\ staff|aerobics\ credit\ benefits\ for\ temporary\ staff|aerobics\ credit\ benefit\ for\ contract\ staff|aerobics\ credit\ benefits\ for\ contract\ staff|aerobics\ credit\ benefits\ for\ on\-site\ staff|aerobics\ credit\ benefits\ for\ on\-site\ employees|aerobics\ credit\ benefits\ for\ hybrid\ staff|aerobics\ credit\ benefits\ for\ hybrid\ employees|aerobics\ credit\ benefit\ for\ hybrid\ team|aerobics\ credit\ benefits\ for\ hybrid\ team|aerobics\ credit\ benefits\ for\ remote\ workers|aerobics\ credit\ benefit\ for\ on\-site\ team|aerobics\ credit\ benefits\ for\ on\-site\ team|aerobics\ credit\ benefit\ for\ on\-site\ workers|aerobics\ credit\ benefits\ for\ on\-site\ workers|aerobics\ credit\ benefit\ included\ for\ everyone|aerobics\ credit\ benefits\ included\ for\ everyone|aerobics\ credit\ benefit\ \(free\)|aerobics\ credit\ benefits\ \(free\)|aerobics\ credit\ benefit\ for\ seasonal\ employees|aerobics\ credit\ benefit\ for\ temporary\ employees|seasonal\ aerobics\ credit\ benefit|temporary\ aerobics\ credit\ benefit|aerobics\ credit\ benefit\ for\ seasonal\ workers|aerobics\ credit\ benefits\ for\ seasonal\ workers|aerobics\ credit\ benefit\ for\ contract\ workers|aerobics\ credit\ benefits\ for\ contract\ workers|aerobics\ credit\ benefit\ for\ hybrid\ workers|aerobics\ credit\ benefits\ for\ hybrid\ workers|aerobics\ credit\ benefit\ options|aerobics\ credit\ benefits\ options|aerobics\ credit\ benefit\ option|aerobics\ credit\ benefit\ for\ volunteers|aerobics\ credit\ benefits\ for\ volunteers|aerobics\ credit\ benefits\?|aerobics\ credit\ benefits:|aerobics\ credit\ benefits\.|aerobics\ credit\ benefits!|aerobics\ credit\ benefits\)|aerobics\ credit\ benefit\ included\ for\ all|employees\ aerobics\ credit\ benefit|employees\ aerobics\ credit\ benefits|a\ aerobics\ credit\ benefit\ for\ employees|a\ aerobics\ credit\ benefit\ for\ staff|the\ aerobics\ credit\ benefit\ for\ employees|the\ aerobics\ credit\ benefit\ for\ staff|aerobics\ credit\ benefit\ for\ the\ whole\ team|aerobics\ credit\ benefits\ for\ the\ whole\ team|aerobics\ credit\ benefit\ for\ everybody|aerobics\ credit\ benefits\ for\ everybody|paid\ aerobics\ credit\ benefit|paid\ aerobics\ credit\ benefits|aerobics\ credit\ benefit\ reimbursement|aerobics\ credit\ benefits\ reimbursement|aerobics\ credit\ benefit\ for\ new\ staff|aerobics\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ aerobics\ credit\ benefit|includes\ generous\ aerobics\ credit\ benefit|aerobics\ credit\ benefit\ for\ new\ employees|aerobics\ credit\ benefits\ for\ new\ employees|aerobics\ credit\ benefit\ for\ all|aerobics\ credit\ benefits\ for\ all|aerobics\ credit\ benefit\ for\ the\ staff|aerobics\ credit\ benefits\ for\ the\ staff|aerobics\ credit\ benefit\ for\ the\ employees|aerobics\ credit\ benefits\ for\ the\ employees|aerobics\ credit\ benefit\ for\ people|aerobics\ credit\ benefits\ for\ people|aerobics\ credit\ benefit\ for\ the\ office|aerobics\ credit\ benefits\ for\ the\ office|offers\ aerobics\ credit\ benefit|offers\ aerobics\ credit\ benefits|aerobics\ credit\ benefit\ at\ no\ cost|aerobics\ credit\ benefits\ at\ no\ cost|aerobics\ credit\ benefit\ annually|aerobics\ credit\ benefits\ annually|aerobics\ credit\ benefit\ yearly|aerobics\ credit\ benefits\ yearly|aerobics\ credit\ benefit\ for\ staff\ members|aerobics\ credit\ benefits\ for\ staff\ members|aerobics\ credit\ benefit\ of\ \$75|aerobics\ credit\ benefit\ of\ \$150|aerobics\ credit\ benefit\ of\ \$1000|yearly\ aerobics\ credit\ benefit|yearly\ aerobics\ credit\ benefits|we\ offer\ a\ aerobics\ credit\ benefit|we\ offer\ aerobics\ credit\ benefit|aerobics\ credit\ benefit\ applies|aerobics\ credit\ benefits\ apply|aerobics\ credit\ benefit\ eligibility|aerobics\ credit\ benefits\ eligibility|aerobics\ credit\ benefit\ for\ freelancers|aerobics\ credit\ benefits\ for\ freelancers|aerobics\ credit\ benefit\ for\ gig\ workers|aerobics\ credit\ benefit\ for\ shift\ workers|aerobics\ credit\ benefit\ for\ night\ staff|aerobics\ credit\ benefit\ for\ weekend\ staff|aerobics\ credit\ benefit\ for\ hourly\ staff|aerobics\ credit\ benefit\ for\ managers|aerobics\ credit\ benefit\ for\ directors|aerobics\ credit\ benefit\ for\ drivers|aerobics\ credit\ benefit\ for\ nurses|aerobics\ credit\ benefit\ for\ trainees|aerobics\ credit\ benefit\ for\ part\-time\ workers|aerobics\ credit\ benefits\ for\ part\-time\ workers|aerobics\ credit\ benefit\ for\ full\-time\ workers|aerobics\ credit\ benefits\ for\ full\-time\ workers|aerobics\ credit\ benefit\ for\ our\ contractors|aerobics\ credit\ benefits\ for\ our\ contractors|aerobics\ credit\ benefit\ of\ \$250|aerobics\ credit\ benefit\ of\ \$300|aerobics\ credit\ benefit\ worth\ \$100|aerobics\ credit\ benefit\ worth\ \$500|aerobics\ credit\ benefit\ up\ to\ \$100|aerobics\ credit\ benefits\ up\ to\ \$100|aerobics\ credit\ benefit\ \(monthly\)|aerobics\ credit\ benefits\ \(monthly\)|aerobics\ credit\ benefit\ \(remote\)|aerobics\ credit\ benefit\ \(for\ employees\)|aerobics\ credit\ benefit\ subsidy|aerobics\ credit\ benefit\ discount|aerobics\ credit\ benefit\ voucher|subsidized\ aerobics\ credit\ benefit|subsidized\ aerobics\ credit\ benefits|company\ aerobics\ credit\ benefit|company\ aerobics\ credit\ benefits|aerobics\ credit\ benefit\ –\ program|aerobics\ credit\ benefit\ –\ included|aerobics\ credit\ benefit!!|aerobics\ credit\ benefits!!|aerobics\ credit\ benefit!\?|aerobics\ credit\ benefit\ for\ students|aerobics\ credit\ benefits\ for\ students|aerobics\ credit\ benefit\ for\ learners|aerobics\ credit\ benefits\ for\ learners|aerobics\ credit\ benefit\ for\ pupils|aerobics\ credit\ benefit\ for\ teachers|aerobics\ credit\ benefit\ for\ parents|aerobics\ credit\ benefit\ for\ graduates|aerobics\ credit\ benefit\ for\ alumni|aerobics\ credit\ benefit\ for\ a\ student|student\ aerobics\ credit\ benefit|student\ aerobics\ credit\ benefits|aerobics\ credit\ benefit\ credit|aerobics\ credit\ benefits\ credit|aerobics\ credit\ benefit\ credits|aerobics\ credit\ benefit\ worth\ \$250|aerobics\ credit\ benefits\ worth\ \$250|aerobics\ credit\ benefit\ worth\ \$50|aerobics\ credit\ benefit\ worth\ \$200|aerobics\ credit\ benefit\ worth\ \$75|aerobics\ credit\ benefit\ worth\ \$150|aerobics\ credit\ benefit\ of\ \$500|aerobics\ credit\ benefits\ of\ \$500|aerobics\ credit\ benefit\ up\ to\ \$250|aerobics\ credit\ benefits\ up\ to\ \$250|aerobics\ credit\ benefit\ allowance|aerobics\ credit\ benefits\ allowance|aerobics\ credit\ benefit\ cashback|aerobics\ credit\ benefit\ rebate|aerobics\ credit\ benefit\ refund|aerobics\ credit\ benefit\-programs|aerobics\ credit\ benefits\-programs|aerobics\ credit\ benefit\-plans|aerobics\ credit\ benefit\-packages|aerobics\ credit\ benefit–program|aerobics\ credit\ benefit–programs|aerobics\ credit\ benefit–plan|aerobics\ credit\ benefit–plans|aerobics\ credit\ benefit–package|aerobics\ credit\ benefit–packages|aerobics\ credit\ benefits–program|aerobics\ credit\ benefits–programs|aerobics\ credit\ benefit—program|aerobics\ credit\ benefit—programs|aerobics\ credit\ benefit—plan|aerobics\ credit\ benefit—package|aerobics\ credit\ benefit\ \(staff\)|aerobics\ credit\ benefits\ \(staff\)|aerobics\ credit\ benefit\ \(employees\)|aerobics\ credit\ benefit\ \(team\)|aerobics\ credit\ benefit\ \(all\ staff\)|aerobics\ credit\ benefit\ \(everyone\)|aerobics\ credit\ benefit\ \(for\ staff\)|no\ aerobics\ credit\ benefit|no\ aerobics\ credit\ benefits|aerobics\ credit\ benefit\ policy|aerobics\ credit\ benefits\ policy|aerobics\ credit\ benefit\ policies|aerobics\ credit\ benefits–plan|aerobics\ credit\ benefits–plans|aerobics\ credit\ benefits–package|aerobics\ credit\ benefits–packages|aerobics\ credit\ benefits—program|aerobics\ credit\ benefits—programs|aerobics\ credit\ benefits—plan|aerobics\ credit\ benefits—plans|aerobics\ credit\ benefits—package|aerobics\ credit\ benefits—packages|aerobics\ credit\ benefit—plans|aerobics\ credit\ benefit—packages|aerobics\ credit\ benefit\-perk|aerobics\ credit\ benefit\-perks|aerobics\ credit\ benefits\-perk|aerobics\ credit\ benefit\-scheme|aerobics\ credit\ benefit\-schemes|aerobics\ credit\ benefit\-option|aerobics\ credit\ benefit\-options|aerobics\ credit\ benefit\-policy|aerobics\ credit\ benefit\-policies|aerobics\ credit\ benefit\-entitlement|aerobics\ credit\ benefit\-reimbursement|aerobics\ credit\ benefit\-stipend|aerobics\ credit\ benefit\-allowance|a\ aerobics\ credit\ benefit\ plan|a\ aerobics\ credit\ benefit\ plans|a\ aerobics\ credit\ benefit\ package|a\ aerobics\ credit\ benefit\ packages|a\ aerobics\ credit\ benefits\ plan|a\ aerobics\ credit\ benefits\ package|a\ aerobics\ credit\ benefit\ perk|a\ aerobics\ credit\ benefit\ scheme|a\ aerobics\ credit\ benefit\ policy|the\ aerobics\ credit\ benefit\ plan|the\ aerobics\ credit\ benefit\ package|the\ aerobics\ credit\ benefits\ plan|the\ aerobics\ credit\ benefits\ package|the\ aerobics\ credit\ benefit\ perk|the\ aerobics\ credit\ benefit\ scheme|aerobics\ credit\ benefit\ today|aerobics\ credit\ benefits\ today|aerobics\ credit\ benefit\ now|aerobics\ credit\ benefits\ now|aerobics\ credit\ benefit\ plan\ today|aerobics\ credit\ benefit\ program\ today|aerobics\ credit\ benefit\ of\ \$400|aerobics\ credit\ benefits\ of\ \$400|aerobics\ credit\ benefit\ worth\ \$400|aerobics\ credit\ benefits\ worth\ \$400|aerobics\ credit\ benefit\ up\ to\ \$400|aerobics\ credit\ benefits\ up\ to\ \$400|aerobics\ credit\ benefit\ of\ \$600|aerobics\ credit\ benefits\ of\ \$600|aerobics\ credit\ benefit\ worth\ \$600|aerobics\ credit\ benefits\ worth\ \$600|aerobics\ credit\ benefit\ up\ to\ \$600|aerobics\ credit\ benefits\ up\ to\ \$600|aerobics\ credit\ benefit\ of\ \$800|aerobics\ credit\ benefits\ of\ \$800|aerobics\ credit\ benefit\ worth\ \$800|aerobics\ credit\ benefits\ worth\ \$800|aerobics\ credit\ benefit\ up\ to\ \$800|aerobics\ credit\ benefits\ up\ to\ \$800|aerobics\ credit\ benefit\ for\ dads|aerobics\ credit\ benefits\ for\ dads|aerobics\ credit\ benefit\ for\ fathers|aerobics\ credit\ benefits\ for\ fathers|aerobics\ credit\ benefits\ for\ parents|aerobics\ credit\ benefit\ for\ crew|aerobics\ credit\ benefits\ for\ crew|aerobics\ credit\ benefit\ for\ aides|aerobics\ credit\ benefits\ for\ aides|aerobics\ credit\ benefit\ for\ temps|aerobics\ credit\ benefits\ for\ temps|aerobics\ credit\ benefit\ for\ helpers|aerobics\ credit\ benefits\ for\ helpers|aerobics\ credit\ benefit\ for\ apprentices|aerobics\ credit\ benefits\ for\ apprentices|aerobics\ credit\ benefit\ for\ applicants|aerobics\ credit\ benefits\ for\ applicants|aerobics\ credit\ benefit\ for\ candidates|aerobics\ credit\ benefits\ for\ candidates|aerobics\ credit\ benefit\ for\ executives|aerobics\ credit\ benefits\ for\ executives|aerobics\ credit\ benefit\ bonus|aerobics\ credit\ benefits\ bonus|aerobics\ credit\ benefit\ grant|aerobics\ credit\ benefits\ grant|aerobics\ credit\ benefit\ points|aerobics\ credit\ benefits\ points|aerobics\ credit\ benefit\ reward|aerobics\ credit\ benefits\ reward|aerobics\ credit\ benefit\ coverage|aerobics\ credit\ benefits\ coverage|aerobics\ credit\ benefit\ fund|aerobics\ credit\ benefits\ fund|aerobics\ credit\ benefit\ support|aerobics\ credit\ benefits\ support|additional\ aerobics\ credit\ benefit|additional\ aerobics\ credit\ benefits|extra\ aerobics\ credit\ benefit|extra\ aerobics\ credit\ benefits|aerobics\ credit\ benefit\ \$400|aerobics\ credit\ benefits\ \$400|aerobics\ credit\ benefit\ \$600|aerobics\ credit\ benefits\ \$600|aerobics\ credit\ benefit\ \$800|aerobics\ credit\ benefits\ \$800|aerobics\ credit\ benefit\ \$900|aerobics\ credit\ benefits\ \$900|aerobics\ credit\ benefit\ of\ \$900|aerobics\ credit\ benefits\ of\ \$900|aerobics\ credit\ benefit\ worth\ \$900|aerobics\ credit\ benefits\ worth\ \$900|aerobics\ credit\ benefit\ up\ to\ \$900|aerobics\ credit\ benefits\ up\ to\ \$900|aerobics\ credit\ benefit\ for\ moms|aerobics\ credit\ benefits\ for\ moms|aerobics\ credit\ benefit\ for\ mothers|aerobics\ credit\ benefits\ for\ mothers|aerobics\ credit\ benefit\ for\ kids|aerobics\ credit\ benefits\ for\ kids|aerobics\ credit\ benefit\ for\ children|aerobics\ credit\ benefits\ for\ children|aerobics\ credit\ benefit\ for\ seniors|aerobics\ credit\ benefits\ for\ seniors|aerobics\ credit\ benefit\ for\ retirees|aerobics\ credit\ benefits\ for\ retirees|aerobics\ credit\ benefit\ for\ veterans|aerobics\ credit\ benefits\ for\ veterans|aerobics\ credit\ benefit\ for\ spouses|aerobics\ credit\ benefits\ for\ spouses|aerobics\ credit\ benefit\ for\ partners|aerobics\ credit\ benefits\ for\ partners|aerobics\ credit\ benefit\ for\ families|aerobics\ credit\ benefits\ for\ families|aerobics\ credit\ benefit\ for\ dependents|aerobics\ credit\ benefits\ for\ dependents|aerobics\ credit\ benefit\ card|aerobics\ credit\ benefits\ card|aerobics\ credit\ benefit\ pass|aerobics\ credit\ benefits\ pass|aerobics\ credit\ benefit\ access|aerobics\ credit\ benefits\ access|aerobics\ credit\ benefit\ entry|aerobics\ credit\ benefits\ entry|aerobics\ credit\ benefit\ \$1000|aerobics\ credit\ benefits\ \$1000|aerobics\ credit\ benefit\ worth\ \$1000|aerobics\ credit\ benefits\ worth\ \$1000|aerobics\ credit\ benefit\ up\ to\ \$1000|aerobics\ credit\ benefits\ up\ to\ \$1000|aerobics\ credit\ benefit\ \$125|aerobics\ credit\ benefits\ \$125|aerobics\ credit\ benefit\ \$175|aerobics\ credit\ benefits\ \$175|aerobics\ credit\ benefit\ for\ grandparents|aerobics\ credit\ benefits\ for\ grandparents|aerobics\ credit\ benefit\ for\ toddlers|aerobics\ credit\ benefits\ for\ toddlers|aerobics\ credit\ benefit\ for\ infants|aerobics\ credit\ benefits\ for\ infants|aerobics\ credit\ benefit\ for\ babies|aerobics\ credit\ benefits\ for\ babies|aerobics\ credit\ benefit\ for\ teens|aerobics\ credit\ benefits\ for\ teens|aerobics\ credit\ benefit\ for\ teenagers|aerobics\ credit\ benefits\ for\ teenagers|aerobics\ credit\ benefit\ for\ adults|aerobics\ credit\ benefits\ for\ adults|aerobics\ credit\ benefit\ for\ women|aerobics\ credit\ benefits\ for\ women|aerobics\ credit\ benefit\ for\ men|aerobics\ credit\ benefits\ for\ men|aerobics\ credit\ benefit\ for\ girls|aerobics\ credit\ benefits\ for\ girls|aerobics\ credit\ benefit\ for\ boys|aerobics\ credit\ benefits\ for\ boys|aerobics\ credit\ benefit\ ticket|aerobics\ credit\ benefits\ ticket|aerobics\ credit\ benefits\ voucher|aerobics\ credit\ benefit\ membership|aerobics\ credit\ benefits\ membership|aerobics\ credit\ benefit\ subscription|aerobics\ credit\ benefits\ subscription|aerobics\ credit\ benefit\ \$1500|aerobics\ credit\ benefits\ \$1500|aerobics\ credit\ benefit\ worth\ \$1500|aerobics\ credit\ benefits\ worth\ \$1500|aerobics\ credit\ benefit\ up\ to\ \$1500|aerobics\ credit\ benefits\ up\ to\ \$1500|aerobics\ credit\ benefit\ \$225|aerobics\ credit\ benefits\ \$225|aerobics\ credit\ benefit\ \$275|aerobics\ credit\ benefits\ \$275|aerobics\ credit\ benefit\ is\ included|aerobics\ credit\ benefits\ are\ included|aerobics\ credit\ benefit\ is\ provided|aerobics\ credit\ benefits\ are\ provided|aerobics\ credit\ benefit\ \-\ included|aerobics\ credit\ benefits\ \-\ included|aerobics\ credit\ benefit\ \-\ provided|aerobics\ credit\ benefits\ \-\ provided|a\ monthly\ aerobics\ credit\ benefit|a\ monthly\ aerobics\ credit\ benefits|the\ monthly\ aerobics\ credit\ benefit|aerobics\ credit\ benefit\ per\ month|aerobics\ credit\ benefits\ per\ month|aerobics\ credit\ benefit\ per\ year|aerobics\ credit\ benefits\ per\ year|aerobics\ credit\ benefit\ \(worth\ \$100\)|aerobics\ credit\ benefits\ \(worth\ \$100\)|aerobics\ credit\ benefit\ \&\ more|aerobics\ credit\ benefits\ \&\ more|aerobics\ credit\ benefit\ from\ day\ one|aerobics\ credit\ benefits\ from\ day\ one|aerobics\ credit\ benefit\ for\ every\ employee|aerobics\ credit\ benefits\ for\ every\ employee|aerobics\ credit\ benefit\ for\ each\ employee|aerobics\ credit\ benefits\ for\ each\ employee|aerobics\ credit\ benefit\ for\ every\ worker|aerobics\ credit\ benefits\ for\ every\ worker|aerobics\ credit\ benefit\ for\ each\ worker|aerobics\ credit\ benefits\ for\ each\ worker|aerobics\ credit\ benefit\ for\ employee|aerobics\ credit\ benefits\ for\ employee|aerobics\ credit\ benefit\ for\ worker|aerobics\ credit\ benefits\ for\ worker|aerobics\ credit\ benefit\ for\ all\ the\ staff|aerobics\ credit\ benefits\ for\ all\ the\ staff|aerobics\ credit\ benefit\ for\ all\ the\ employees|aerobics\ credit\ benefits\ for\ all\ the\ employees|aerobics\ credit\ benefit\ perks|aerobics\ credit\ benefits\ perks|aerobics\ credit\ benefit\ weekly|aerobics\ credit\ benefits\ weekly|aerobics\ credit\ benefit\ \$700|aerobics\ credit\ benefits\ \$700|aerobics\ credit\ benefit\ \$500|aerobics\ credit\ benefits\ \$500|aerobics\ credit\ benefit\ worth\ \$950|aerobics\ credit\ benefits\ worth\ \$950|aerobics\ credit\ benefit\ worth\ \$700|aerobics\ credit\ benefits\ worth\ \$700|aerobics\ credit\ benefit\ up\ to\ \$700|aerobics\ credit\ benefits\ up\ to\ \$700|aerobics\ credit\ benefit\ for\ sons|aerobics\ credit\ benefits\ for\ sons|aerobics\ credit\ benefit\ for\ daughters|aerobics\ credit\ benefits\ for\ daughters|aerobics\ credit\ benefit\ for\ siblings|aerobics\ credit\ benefits\ for\ siblings|aerobics\ credit\ benefit\ for\ brothers|aerobics\ credit\ benefits\ for\ brothers|aerobics\ credit\ benefit\ for\ sisters|aerobics\ credit\ benefits\ for\ sisters|aerobics\ credit\ benefit\ for\ husbands|aerobics\ credit\ benefits\ for\ husbands|aerobics\ credit\ benefit\ for\ wives|aerobics\ credit\ benefits\ for\ wives|aerobics\ credit\ benefit\ for\ grandchildren|aerobics\ credit\ benefits\ for\ grandchildren|aerobics\ credit\ benefit\ for\ nieces|aerobics\ credit\ benefits\ for\ nieces|aerobics\ credit\ benefit\ for\ nephews|aerobics\ credit\ benefits\ for\ nephews|aerobics\ credit\ benefit\ for\ uncles|aerobics\ credit\ benefits\ for\ uncles|aerobics\ credit\ benefit\ for\ aunts|aerobics\ credit\ benefits\ for\ aunts|aerobics\ credit\ benefit\ for\ cousins|aerobics\ credit\ benefits\ for\ cousins|aerobics\ credit\ benefit\ wallet|aerobics\ credit\ benefits\ wallet|aerobics\ credit\ benefit\ gift|aerobics\ credit\ benefits\ gift|aerobics\ credit\ benefit\ coupon|aerobics\ credit\ benefits\ coupon|aerobics\ credit\ benefit\ deal|aerobics\ credit\ benefits\ deal|aerobics\ credit\ benefit\ credit\ card|aerobics\ credit\ benefits\ credit\ card|aerobics\ credit\ benefit\ gift\ card|aerobics\ credit\ benefits\ gift\ card|aerobics\ credit\ benefit\ \$2000|aerobics\ credit\ benefits\ \$2000|aerobics\ credit\ benefit\ worth\ \$2000|aerobics\ credit\ benefits\ worth\ \$2000|aerobics\ credit\ benefit\ up\ to\ \$2000|aerobics\ credit\ benefits\ up\ to\ \$2000|aerobics\ credit\ benefit\ \$325|aerobics\ credit\ benefits\ \$325|aerobics\ credit\ benefit\ \$375|aerobics\ credit\ benefits\ \$375|aerobics\ credit\ benefit…|aerobics\ credit\ benefits…|aerobics\ credit\ benefit\ …|aerobics\ credit\ benefits\ …|aerobics\ credit\ benefit\-|aerobics\ credit\ benefits\-|aerobics\ credit\ benefit\ \-|aerobics\ credit\ benefits\ \-|aerobics\ credit\ benefit–|aerobics\ credit\ benefits–|aerobics\ credit\ benefit—|aerobics\ credit\ benefits—|aerobics\ credit\ benefit\ wallet\ for\ employees|aerobics\ credit\ benefits\ wallet\ for\ employees|aerobics\ credit\ benefit\ wallet\ for\ staff|aerobics\ credit\ benefits\ wallet\ for\ staff|aerobics\ credit\ benefit\ for\ in\-laws|aerobics\ credit\ benefits\ for\ in\-laws|aerobics\ credit\ benefit\ for\ stepchildren|aerobics\ credit\ benefits\ for\ stepchildren|aerobics\ credit\ benefit\ for\ stepkids|aerobics\ credit\ benefits\ for\ stepkids|aerobics\ credit\ benefit\ for\ foster\ children|aerobics\ credit\ benefits\ for\ foster\ children|aerobics\ credit\ benefit\ for\ adopted\ children|aerobics\ credit\ benefits\ for\ adopted\ children|aerobics\ credit\ benefit\ for\ godchildren|aerobics\ credit\ benefits\ for\ godchildren|aerobics\ credit\ benefit\ for\ grandsons|aerobics\ credit\ benefits\ for\ grandsons|aerobics\ credit\ benefit\ for\ granddaughters|aerobics\ credit\ benefits\ for\ granddaughters|aerobics\ credit\ benefit\ for\ great\-grandchildren|aerobics\ credit\ benefits\ for\ great\-grandchildren|aerobics\ credit\ benefit\ for\ parents\-in\-law|aerobics\ credit\ benefits\ for\ parents\-in\-law|aerobics\ credit\ benefit\ for\ mothers\-in\-law|aerobics\ credit\ benefits\ for\ mothers\-in\-law|aerobics\ credit\ benefit\ for\ fathers\-in\-law|aerobics\ credit\ benefits\ for\ fathers\-in\-law|aerobics\ credit\ benefit\ for\ sisters\-in\-law|aerobics\ credit\ benefits\ for\ sisters\-in\-law|aerobics\ credit\ benefit\ for\ brothers\-in\-law|aerobics\ credit\ benefits\ for\ brothers\-in\-law|aerobics\ credit\ benefit\ check|aerobics\ credit\ benefits\ check|aerobics\ credit\ benefit\ payout|aerobics\ credit\ benefits\ payout|aerobics\ credit\ benefit\ app|aerobics\ credit\ benefits\ app|aerobics\ credit\ benefit\ portal|aerobics\ credit\ benefits\ portal|aerobics\ credit\ benefit\ account|aerobics\ credit\ benefits\ account|aerobics\ credit\ benefit\ balance|aerobics\ credit\ benefits\ balance|aerobics\ credit\ benefit\ \$2500|aerobics\ credit\ benefits\ \$2500|aerobics\ credit\ benefit\ worth\ \$2500|aerobics\ credit\ benefits\ worth\ \$2500|aerobics\ credit\ benefit\ up\ to\ \$2500|aerobics\ credit\ benefits\ up\ to\ \$2500|aerobics\ credit\ benefit\ \$100|aerobics\ credit\ benefits\ \$100|aerobics\ credit\ benefit\ \$425|aerobics\ credit\ benefits\ \$425|aerobics\ credit\ benefit\ \$475|aerobics\ credit\ benefits\ \$475|aerobics\ credit\ benefit\ each\ month|aerobics\ credit\ benefits\ each\ month|aerobics\ credit\ benefit\ every\ month|aerobics\ credit\ benefits\ every\ month|aerobics\ credit\ benefit\ each\ year|aerobics\ credit\ benefits\ each\ year|aerobics\ credit\ benefit\ every\ year|aerobics\ credit\ benefits\ every\ year|aerobics\ credit\ benefit\ each\ week|aerobics\ credit\ benefits\ each\ week|aerobics\ credit\ benefit\ every\ week|aerobics\ credit\ benefits\ every\ week|aerobics\ credit\ benefit\ each\ day|aerobics\ credit\ benefits\ each\ day|aerobics\ credit\ benefit\ every\ day|aerobics\ credit\ benefits\ every\ day|aerobics\ credit\ benefit\ per\ week|aerobics\ credit\ benefits\ per\ week|aerobics\ credit\ benefit\ per\ day|aerobics\ credit\ benefits\ per\ day|aerobics\ credit\ benefit;|aerobics\ credit\ benefits;|aerobics\ credit\ benefit,|aerobics\ credit\ benefits,|aerobics\ credit\ benefit\ check\ for\ employees|aerobics\ credit\ benefits\ check\ for\ employees|aerobics\ credit\ benefit\ account\ for\ staff|aerobics\ credit\ benefits\ account\ for\ staff|free\ aerobics\ credit\ benefits\ for\ all\ staff|free\ aerobics\ credit\ benefit\ for\ all\ employees|free\ aerobics\ credit\ benefits\ for\ all\ employees|free\ aerobics\ credit\ benefits\ for\ team|free\ aerobics\ credit\ benefit\ for\ volunteers|free\ aerobics\ credit\ benefits\ for\ volunteers|free\ aerobics\ credit\ benefit\ for\ workers|free\ aerobics\ credit\ benefits\ for\ workers|free\ aerobics\ credit\ benefit\ for\ everyone|free\ aerobics\ credit\ benefits\ for\ everyone|free\ aerobics\ credit\ benefit\ for\ team\ members|free\ aerobics\ credit\ benefits\ for\ team\ members|free\ aerobics\ credit\ benefit\ for\ colleagues|free\ aerobics\ credit\ benefits\ for\ colleagues|includes\ aerobics\ credit\ benefit\ for\ staff|includes\ aerobics\ credit\ benefits\ for\ staff|includes\ aerobics\ credit\ benefit\ for\ employees|includes\ aerobics\ credit\ benefits\ for\ employees|includes\ aerobics\ credit\ benefit\ for\ all\ staff|includes\ aerobics\ credit\ benefits\ for\ all\ staff|includes\ aerobics\ credit\ benefit\ for\ all\ employees|includes\ aerobics\ credit\ benefits\ for\ all\ employees|includes\ aerobics\ credit\ benefit\ for\ team|includes\ aerobics\ credit\ benefits\ for\ team|includes\ aerobics\ credit\ benefit\ for\ volunteers|includes\ aerobics\ credit\ benefits\ for\ volunteers|includes\ aerobics\ credit\ benefit\ for\ workers|includes\ aerobics\ credit\ benefits\ for\ workers|includes\ aerobics\ credit\ benefit\ for\ everyone|includes\ aerobics\ credit\ benefits\ for\ everyone|includes\ aerobics\ credit\ benefit\ for\ team\ members|includes\ aerobics\ credit\ benefits\ for\ team\ members|includes\ aerobics\ credit\ benefit\ for\ colleagues|includes\ aerobics\ credit\ benefits\ for\ colleagues|with\ aerobics\ credit\ benefit\ for\ staff|with\ aerobics\ credit\ benefits\ for\ staff|with\ aerobics\ credit\ benefit\ for\ employees|with\ aerobics\ credit\ benefits\ for\ employees|with\ aerobics\ credit\ benefit\ for\ all\ staff|with\ aerobics\ credit\ benefits\ for\ all\ staff|with\ aerobics\ credit\ benefit\ for\ all\ employees|with\ aerobics\ credit\ benefits\ for\ all\ employees|with\ aerobics\ credit\ benefit\ for\ team|with\ aerobics\ credit\ benefits\ for\ team|with\ aerobics\ credit\ benefit\ for\ volunteers|with\ aerobics\ credit\ benefits\ for\ volunteers|with\ aerobics\ credit\ benefit\ for\ workers|with\ aerobics\ credit\ benefits\ for\ workers|with\ aerobics\ credit\ benefit\ for\ everyone|with\ aerobics\ credit\ benefits\ for\ everyone|with\ aerobics\ credit\ benefit\ for\ team\ members|with\ aerobics\ credit\ benefits\ for\ team\ members|with\ aerobics\ credit\ benefit\ for\ colleagues|with\ aerobics\ credit\ benefits\ for\ colleagues|our\ aerobics\ credit\ benefits\ for\ employees|our\ aerobics\ credit\ benefit\ for\ all\ staff|our\ aerobics\ credit\ benefits\ for\ all\ staff|our\ aerobics\ credit\ benefit\ for\ all\ employees|our\ aerobics\ credit\ benefits\ for\ all\ employees|our\ aerobics\ credit\ benefits\ for\ team|our\ aerobics\ credit\ benefit\ for\ volunteers|our\ aerobics\ credit\ benefits\ for\ volunteers|our\ aerobics\ credit\ benefit\ for\ workers|our\ aerobics\ credit\ benefits\ for\ workers|our\ aerobics\ credit\ benefit\ for\ everyone|our\ aerobics\ credit\ benefits\ for\ everyone|our\ aerobics\ credit\ benefit\ for\ team\ members|our\ aerobics\ credit\ benefits\ for\ team\ members|our\ aerobics\ credit\ benefit\ for\ colleagues|our\ aerobics\ credit\ benefits\ for\ colleagues|your\ aerobics\ credit\ benefits\ for\ staff|your\ aerobics\ credit\ benefit\ for\ employees|your\ aerobics\ credit\ benefits\ for\ employees|your\ aerobics\ credit\ benefit\ for\ all\ staff|your\ aerobics\ credit\ benefits\ for\ all\ staff|your\ aerobics\ credit\ benefit\ for\ all\ employees|your\ aerobics\ credit\ benefits\ for\ all\ employees|your\ aerobics\ credit\ benefit\ for\ team|your\ aerobics\ credit\ benefits\ for\ team|your\ aerobics\ credit\ benefit\ for\ volunteers|your\ aerobics\ credit\ benefits\ for\ volunteers|your\ aerobics\ credit\ benefit\ for\ workers|your\ aerobics\ credit\ benefits\ for\ workers|your\ aerobics\ credit\ benefit\ for\ everyone|your\ aerobics\ credit\ benefits\ for\ everyone|your\ aerobics\ credit\ benefit\ for\ team\ members|your\ aerobics\ credit\ benefits\ for\ team\ members|your\ aerobics\ credit\ benefit\ for\ colleagues|your\ aerobics\ credit\ benefits\ for\ colleagues|aerobics\ credit\ benefit\ for\ widows|aerobics\ credit\ benefits\ for\ widows|aerobics\ credit\ benefit\ for\ widowers|aerobics\ credit\ benefits\ for\ widowers|aerobics\ credit\ benefit\ for\ orphans|aerobics\ credit\ benefits\ for\ orphans|aerobics\ credit\ benefit\ for\ foster\ parents|aerobics\ credit\ benefits\ for\ foster\ parents|aerobics\ credit\ benefit\ for\ single\ parents|aerobics\ credit\ benefits\ for\ single\ parents|aerobics\ credit\ benefit\ for\ new\ parents|aerobics\ credit\ benefits\ for\ new\ parents|aerobics\ credit\ benefit\ for\ expecting\ mothers|aerobics\ credit\ benefits\ for\ expecting\ mothers|aerobics\ credit\ benefit\ for\ pregnant\ women|aerobics\ credit\ benefits\ for\ pregnant\ women|aerobics\ credit\ benefit\ helpline|aerobics\ credit\ benefits\ helpline|aerobics\ credit\ benefit\ hotline|aerobics\ credit\ benefits\ hotline|aerobics\ credit\ benefit\ center|aerobics\ credit\ benefits\ center|aerobics\ credit\ benefit\ centre|aerobics\ credit\ benefits\ centre|aerobics\ credit\ benefit\ office|aerobics\ credit\ benefits\ office|aerobics\ credit\ benefit\ desk|aerobics\ credit\ benefits\ desk|aerobics\ credit\ benefit\ line|aerobics\ credit\ benefits\ line|aerobics\ credit\ benefit\ \$3000|aerobics\ credit\ benefits\ \$3000|aerobics\ credit\ benefit\ worth\ \$3000|aerobics\ credit\ benefits\ worth\ \$3000|aerobics\ credit\ benefit\ up\ to\ \$3000|aerobics\ credit\ benefits\ up\ to\ \$3000|aerobics\ credit\ benefit\ \$525|aerobics\ credit\ benefits\ \$525|aerobics\ credit\ benefit\ \$575|aerobics\ credit\ benefits\ \$575|aerobics\ credit\ benefit\ twice\ a\ month|aerobics\ credit\ benefits\ twice\ a\ month|aerobics\ credit\ benefit\ twice\ a\ year|aerobics\ credit\ benefits\ twice\ a\ year|aerobics\ credit\ benefit\ once\ a\ month|aerobics\ credit\ benefits\ once\ a\ month|aerobics\ credit\ benefit\ once\ a\ year|aerobics\ credit\ benefits\ once\ a\ year|aerobics\ credit\ benefit\.\.|aerobics\ credit\ benefits\.\.|free\ aerobics\-credit\ benefit|free\ aerobics\-credit\ benefits|includes\ aerobics\-credit\ benefit|includes\ aerobics\-credit\ benefits|with\ aerobics\-credit\ benefit|with\ aerobics\-credit\ benefits|our\ aerobics\-credit\ benefit|our\ aerobics\-credit\ benefits|your\ aerobics\-credit\ benefit|your\ aerobics\-credit\ benefits|a\ aerobics\-credit\ benefits|the\ aerobics\-credit\ benefit|monthly\ aerobics\-credit\ benefit|monthly\ aerobics\-credit\ benefits|annual\ aerobics\-credit\ benefit|annual\ aerobics\-credit\ benefits|generous\ aerobics\-credit\ benefit|generous\ aerobics\-credit\ benefits|paid\ aerobics\-credit\ benefit|paid\ aerobics\-credit\ benefits|aerobics\-credit\ benefits\ for\ employees|aerobics\-credit\ benefits\ for\ all\ staff|aerobics\-credit\ benefits\ for\ all\ employees|aerobics\-credit\ benefits\ for\ team|aerobics\-credit\ benefit\ for\ volunteers|aerobics\-credit\ benefits\ for\ volunteers|aerobics\-credit\ benefit\ for\ workers|aerobics\-credit\ benefits\ for\ workers|aerobics\-credit\ benefit\ for\ everyone|aerobics\-credit\ benefits\ for\ everyone|aerobics\-credit\ benefit\ for\ team\ members|aerobics\-credit\ benefits\ for\ team\ members|aerobics\-credit\ benefit\ for\ colleagues|aerobics\-credit\ benefits\ for\ colleagues|aerobics\-credit\ benefit\ for\ contractors|aerobics\-credit\ benefits\ for\ contractors|aerobics\-credit\ benefit\ for\ interns|aerobics\-credit\ benefits\ for\ interns|aerobics\-credit\ benefit\ package|aerobics\-credit\ benefits\ package|aerobics\-credit\ benefit\ scheme|aerobics\-credit\ benefits\ scheme|aerobics\-credit\ benefit\ policy|aerobics\-credit\ benefits\ policy|aerobics\-credit\ benefit\ perk|aerobics\-credit\ benefits\ perk|aerobics\-credit\ benefit\ options|aerobics\-credit\ benefits\ options|aerobics\ credit\ benefit\ \$3500|aerobics\ credit\ benefits\ \$3500|aerobics\ credit\ benefit\ worth\ \$3500|aerobics\ credit\ benefits\ worth\ \$3500|aerobics\ credit\ benefit\ up\ to\ \$3500|aerobics\ credit\ benefits\ up\ to\ \$3500|aerobics\ credit\ benefit\ \$625|aerobics\ credit\ benefits\ \$625|aerobics\ credit\ benefit\ \$675|aerobics\ credit\ benefits\ \$675|aerobics\ credit\ benefit\ for\ stepparents|aerobics\ credit\ benefits\ for\ stepparents|aerobics\ credit\ benefit\ for\ stepmothers|aerobics\ credit\ benefits\ for\ stepmothers|aerobics\ credit\ benefit\ for\ stepfathers|aerobics\ credit\ benefits\ for\ stepfathers|aerobics\ credit\ benefit\ for\ godparents|aerobics\ credit\ benefits\ for\ godparents|aerobics\ credit\ benefit\ for\ godmothers|aerobics\ credit\ benefits\ for\ godmothers|aerobics\ credit\ benefit\ for\ godfathers|aerobics\ credit\ benefits\ for\ godfathers|aerobics\ credit\ benefit\ for\ boyfriends|aerobics\ credit\ benefits\ for\ boyfriends|aerobics\ credit\ benefit\ for\ girlfriends|aerobics\ credit\ benefits\ for\ girlfriends|aerobics\ credit\ benefit\ marketplace|aerobics\ credit\ benefits\ marketplace|aerobics\ credit\ benefit\ store|aerobics\ credit\ benefits\ store|aerobics\ credit\ benefit\ shop|aerobics\ credit\ benefits\ shop|aerobics\ credit\ benefit\ catalog|aerobics\ credit\ benefits\ catalog|aerobics\ credit\ benefit\ catalogue|aerobics\ credit\ benefits\ catalogue|aerobics\ credit\ benefit\ directory|aerobics\ credit\ benefits\ directory|aerobics\ credit\ benefit\ guide|aerobics\ credit\ benefits\ guide|aerobics\ credit\ benefit\ handbook|aerobics\ credit\ benefits\ handbook|aerobics\ credit\ benefit\ every\ other\ month|aerobics\ credit\ benefits\ every\ other\ month|aerobics\ credit\ benefit\ every\ other\ year|aerobics\ credit\ benefits\ every\ other\ year|aerobics\ credit\ benefit\ every\ other\ week|aerobics\ credit\ benefits\ every\ other\ week|aerobics\ credit\ benefit\ twice\ weekly|aerobics\ credit\ benefits\ twice\ weekly|aerobics\ credit\ benefit\ twice\ monthly|aerobics\ credit\ benefits\ twice\ monthly|aerobics\ credit\ benefit\ twice\ yearly|aerobics\ credit\ benefits\ twice\ yearly|aerobics\ credit\ benefit\ once\ weekly|aerobics\ credit\ benefits\ once\ weekly|aerobics\ credit\ benefits\.\.\.|"aerobics\ credit\ benefit"|"aerobics\ credit\ benefits"|'aerobics\ credit\ benefit'|'aerobics\ credit\ benefits'|“aerobics\ credit\ benefit”|“aerobics\ credit\ benefits”|‘aerobics\ credit\ benefit’|‘aerobics\ credit\ benefits’|\[aerobics\ credit\ benefit\]|\[aerobics\ credit\ benefits\]|\{aerobics\ credit\ benefit\}|\{aerobics\ credit\ benefits\}|«aerobics\ credit\ benefit»|«aerobics\ credit\ benefits»|\(aerobics\ credit\ benefit|\(aerobics\ credit\ benefits|\[aerobics\ credit\ benefit|\[aerobics\ credit\ benefits|aerobics​\ credit\ benefit|aerobics​\ credit\ benefits|aerobics\ credit\ bene​fit|aerobics\ credit\ bene​fits|aerobics‌\ credit\ benefit|aerobics‌\ credit\ benefits|aerobics\ credit\ bene‌fit|aerobics\ credit\ bene‌fits|aerobics‍\ credit\ benefit|aerobics‍\ credit\ benefits|aerobics\ credit\ bene‍fit|aerobics\ credit\ bene‍fits|aerobics­\ credit\ benefit|aerobics­\ credit\ benefits|aerobics\ credit\ bene­fit|aerobics\ credit\ bene­fits|aerobics⁠\ credit\ benefit|aerobics⁠\ credit\ benefits|aerobics\ credit\ bene⁠fit|aerobics\ credit\ bene⁠fits|aerobics﻿\ credit\ benefit|aerobics﻿\ credit\ benefits|aerobics\ credit\ bene﻿fit|aerobics\ credit\ bene﻿fits|aerobics\ credit\ benefit\ \&\ perks|aerobics\ credit\ benefits\ \&\ perks|aerobics\ credit\ benefit\ \+\ perks|aerobics\ credit\ benefits\ \+\ perks|aerobics\ credit\ benefit\ \&\ benefits|aerobics\ credit\ benefits\ \&\ benefits|aerobics\ credit\ benefit\ \+\ benefits|aerobics\ credit\ benefits\ \+\ benefits|aerobics\ credit\ benefit\ \&\ extras|aerobics\ credit\ benefits\ \&\ extras|aerobics\ credit\ benefit\ \+\ extras|aerobics\ credit\ benefits\ \+\ extras|plus\ aerobics\ credit\ benefit|plus\ aerobics\ credit\ benefits|plus\ aerobics\ credit\ benefit\ program|plus\ aerobics\ credit\ benefits\ program|also\ aerobics\ credit\ benefit|also\ aerobics\ credit\ benefits|also\ aerobics\ credit\ benefit\ program|also\ aerobics\ credit\ benefits\ program|our\ aerobics\ credit\ benefit\ scheme|our\ aerobics\ credit\ benefits\ scheme|our\ aerobics\ credit\ benefit\ perk|our\ aerobics\ credit\ benefits\ perk|your\ aerobics\ credit\ benefits\ program|your\ aerobics\ credit\ benefits\ plan|your\ aerobics\ credit\ benefit\ package|your\ aerobics\ credit\ benefits\ package|your\ aerobics\ credit\ benefit\ scheme|your\ aerobics\ credit\ benefits\ scheme|your\ aerobics\ credit\ benefit\ perk|your\ aerobics\ credit\ benefits\ perk|the\ aerobics\ credit\ benefits\ program|the\ aerobics\ credit\ benefits\ scheme|the\ aerobics\ credit\ benefits\ perk|a\ aerobics\ credit\ benefits\ scheme|a\ aerobics\ credit\ benefits\ perk|free\ aerobics\ credit\ benefit\ package|free\ aerobics\ credit\ benefits\ package|free\ aerobics\ credit\ benefit\ scheme|free\ aerobics\ credit\ benefits\ scheme|free\ aerobics\ credit\ benefit\ perk|free\ aerobics\ credit\ benefits\ perk|staff\ aerobics\ credit\ benefits\ program|staff\ aerobics\ credit\ benefit\ plan|staff\ aerobics\ credit\ benefits\ plan|staff\ aerobics\ credit\ benefit\ package|staff\ aerobics\ credit\ benefits\ package|staff\ aerobics\ credit\ benefit\ scheme|staff\ aerobics\ credit\ benefits\ scheme|staff\ aerobics\ credit\ benefit\ perk|staff\ aerobics\ credit\ benefits\ perk|employee\ aerobics\ credit\ benefits\ plan|employee\ aerobics\ credit\ benefit\ package|employee\ aerobics\ credit\ benefits\ package|employee\ aerobics\ credit\ benefit\ scheme|employee\ aerobics\ credit\ benefits\ scheme|employee\ aerobics\ credit\ benefit\ perk|employee\ aerobics\ credit\ benefits\ perk|monthly\ aerobics\ credit\ benefit\ scheme|monthly\ aerobics\ credit\ benefits\ scheme|monthly\ aerobics\ credit\ benefit\ perk|monthly\ aerobics\ credit\ benefits\ perk|annual\ aerobics\ credit\ benefits\ program|annual\ aerobics\ credit\ benefits\ plan|annual\ aerobics\ credit\ benefits\ package|annual\ aerobics\ credit\ benefit\ scheme|annual\ aerobics\ credit\ benefits\ scheme|annual\ aerobics\ credit\ benefit\ perk|annual\ aerobics\ credit\ benefits\ perk|generous\ aerobics\ credit\ benefits\ plan|generous\ aerobics\ credit\ benefits\ package|generous\ aerobics\ credit\ benefit\ scheme|generous\ aerobics\ credit\ benefits\ scheme|generous\ aerobics\ credit\ benefit\ perk|generous\ aerobics\ credit\ benefits\ perk|paid\ aerobics\ credit\ benefit\ program|paid\ aerobics\ credit\ benefits\ program|paid\ aerobics\ credit\ benefit\ plan|paid\ aerobics\ credit\ benefits\ plan|paid\ aerobics\ credit\ benefit\ package|paid\ aerobics\ credit\ benefits\ package|paid\ aerobics\ credit\ benefit\ scheme|paid\ aerobics\ credit\ benefits\ scheme|paid\ aerobics\ credit\ benefit\ perk|paid\ aerobics\ credit\ benefits\ perk|includes\ aerobics\ credit\ benefits\ program|includes\ aerobics\ credit\ benefit\ plan|includes\ aerobics\ credit\ benefits\ plan|includes\ aerobics\ credit\ benefit\ package|includes\ aerobics\ credit\ benefits\ package|includes\ aerobics\ credit\ benefit\ scheme|includes\ aerobics\ credit\ benefits\ scheme|includes\ aerobics\ credit\ benefit\ perk|includes\ aerobics\ credit\ benefits\ perk|with\ aerobics\ credit\ benefit\ program|with\ aerobics\ credit\ benefits\ program|with\ aerobics\ credit\ benefit\ plan|with\ aerobics\ credit\ benefits\ plan|with\ aerobics\ credit\ benefit\ package|with\ aerobics\ credit\ benefits\ package|with\ aerobics\ credit\ benefit\ scheme|with\ aerobics\ credit\ benefits\ scheme|with\ aerobics\ credit\ benefit\ perk|with\ aerobics\ credit\ benefits\ perk|aerobics\ credit\ benefit\ for\ fiances|aerobics\ credit\ benefits\ for\ fiances|aerobics\ credit\ benefit\ for\ fiancees|aerobics\ credit\ benefits\ for\ fiancees|aerobics\ credit\ benefit\ for\ roommates|aerobics\ credit\ benefits\ for\ roommates|aerobics\ credit\ benefit\ for\ housemates|aerobics\ credit\ benefits\ for\ housemates|aerobics\ credit\ benefit\ for\ neighbors|aerobics\ credit\ benefits\ for\ neighbors|aerobics\ credit\ benefit\ for\ neighbours|aerobics\ credit\ benefits\ for\ neighbours|aerobics\ credit\ benefit\ for\ guests|aerobics\ credit\ benefits\ for\ guests|aerobics\ credit\ benefit\ for\ visitors|aerobics\ credit\ benefits\ for\ visitors|aerobics\ credit\ benefit\ lounge|aerobics\ credit\ benefits\ lounge|aerobics\ credit\ benefit\ room|aerobics\ credit\ benefits\ room|aerobics\ credit\ benefit\ space|aerobics\ credit\ benefits\ space|aerobics\ credit\ benefit\ area|aerobics\ credit\ benefits\ area|aerobics\ credit\ benefit\ zone|aerobics\ credit\ benefits\ zone|aerobics\ credit\ benefit\ corner|aerobics\ credit\ benefits\ corner|aerobics\ credit\ benefit\ hub|aerobics\ credit\ benefits\ hub|aerobics\ credit\ benefit\ club|aerobics\ credit\ benefits\ club|aerobics\ credit\ benefit\ \$4000|aerobics\ credit\ benefits\ \$4000|aerobics\ credit\ benefit\ worth\ \$4000|aerobics\ credit\ benefits\ worth\ \$4000|aerobics\ credit\ benefit\ up\ to\ \$4000|aerobics\ credit\ benefits\ up\ to\ \$4000|aerobics\ credit\ benefit\ \$725|aerobics\ credit\ benefits\ \$725|aerobics\ credit\ benefit\ \$775|aerobics\ credit\ benefits\ \$775|aerobics\ credit\ benefit\ every\ fortnight|aerobics\ credit\ benefits\ every\ fortnight|aerobics\ credit\ benefit\ fortnightly|aerobics\ credit\ benefits\ fortnightly|aerobics\ credit\ benefit\ biweekly|aerobics\ credit\ benefits\ biweekly|aerobics\ credit\ benefit\ every\ two\ weeks|aerobics\ credit\ benefits\ every\ two\ weeks|aerobics\ credit\ benefit\ every\ two\ months|aerobics\ credit\ benefits\ every\ two\ months|aerobics\ credit\ benefit\~|aerobics\ credit\ benefits\~|aerobics\ credit\ benefit\*|aerobics\ credit\ benefits\*|aerobics\ credit\ benefit\ for\ landlords|aerobics\ credit\ benefits\ for\ landlords|aerobics\ credit\ benefit\ for\ landladies|aerobics\ credit\ benefits\ for\ landladies|aerobics\ credit\ benefit\ for\ tenants|aerobics\ credit\ benefits\ for\ tenants|aerobics\ credit\ benefit\ for\ renters|aerobics\ credit\ benefits\ for\ renters|aerobics\ credit\ benefit\ for\ homeowners|aerobics\ credit\ benefits\ for\ homeowners|aerobics\ credit\ benefit\ for\ residents|aerobics\ credit\ benefits\ for\ residents|aerobics\ credit\ benefit\ for\ occupants|aerobics\ credit\ benefits\ for\ occupants|aerobics\ credit\ benefit\ for\ dwellers|aerobics\ credit\ benefits\ for\ dwellers|aerobics\ credit\ benefit\ for\ lodgers|aerobics\ credit\ benefits\ for\ lodgers|aerobics\ credit\ benefit\ for\ boarders|aerobics\ credit\ benefits\ for\ boarders|aerobics\ credit\ benefit\ arena|aerobics\ credit\ benefits\ arena|aerobics\ credit\ benefit\ stadium|aerobics\ credit\ benefits\ stadium|aerobics\ credit\ benefit\ venue|aerobics\ credit\ benefits\ venue|aerobics\ credit\ benefit\ campus|aerobics\ credit\ benefits\ campus|aerobics\ credit\ benefit\ facility|aerobics\ credit\ benefits\ facility|aerobics\ credit\ benefit\ complex|aerobics\ credit\ benefits\ complex|aerobics\ credit\ benefit\ pavilion|aerobics\ credit\ benefits\ pavilion|aerobics\ credit\ benefit\ terrace|aerobics\ credit\ benefits\ terrace|aerobics\ credit\ benefit\ balcony|aerobics\ credit\ benefits\ balcony|aerobics\ credit\ benefit\ deck|aerobics\ credit\ benefits\ deck|aerobics\ credit\ benefit\ patio|aerobics\ credit\ benefits\ patio|aerobics\ credit\ benefit\ \$4500|aerobics\ credit\ benefits\ \$4500|aerobics\ credit\ benefit\ worth\ \$4500|aerobics\ credit\ benefits\ worth\ \$4500|aerobics\ credit\ benefit\ up\ to\ \$4500|aerobics\ credit\ benefits\ up\ to\ \$4500|aerobics\ credit\ benefit\ \$825|aerobics\ credit\ benefits\ \$825|aerobics\ credit\ benefit\ \$875|aerobics\ credit\ benefits\ \$875|aerobics\ credit\ benefit\ each\ quarter|aerobics\ credit\ benefits\ each\ quarter|aerobics\ credit\ benefit\ per\ quarter|aerobics\ credit\ benefits\ per\ quarter|aerobics\ credit\ benefit\ every\ semester|aerobics\ credit\ benefits\ every\ semester|aerobics\ credit\ benefit\ each\ semester|aerobics\ credit\ benefits\ each\ semester|aerobics\ credit\ benefit\ per\ semester|aerobics\ credit\ benefits\ per\ semester|aerobics\ credit\ benefit\ every\ trimester|aerobics\ credit\ benefits\ every\ trimester|aerobics\ credit\ benefit\^|aerobics\ credit\ benefits\^|aerobics\ credit\ benefit\#|aerobics\ credit\ benefits\#|aerobics\ credit\ benefit@|aerobics\ credit\ benefits@|•aerobics\ credit\ benefit|•aerobics\ credit\ benefits|\*\ aerobics\ credit\ benefit|\*\ aerobics\ credit\ benefits|>\ aerobics\ credit\ benefit|>\ aerobics\ credit\ benefits|—\ aerobics\ credit\ benefit|—\ aerobics\ credit\ benefits|–\ aerobics\ credit\ benefit|–\ aerobics\ credit\ benefits|enjoy\ aerobics\ credit\ benefit|enjoy\ aerobics\ credit\ benefits|enjoy\ aerobics\ credit\ benefit\ program|enjoy\ aerobics\ credit\ benefits\ program|get\ aerobics\ credit\ benefit|get\ aerobics\ credit\ benefits|get\ aerobics\ credit\ benefit\ program|get\ aerobics\ credit\ benefits\ program|receive\ aerobics\ credit\ benefit|receive\ aerobics\ credit\ benefits|receive\ aerobics\ credit\ benefit\ program|receive\ aerobics\ credit\ benefits\ program|offering\ aerobics\ credit\ benefit|offering\ aerobics\ credit\ benefits|offering\ aerobics\ credit\ benefit\ program|offering\ aerobics\ credit\ benefits\ program|providing\ aerobics\ credit\ benefit|providing\ aerobics\ credit\ benefits|providing\ aerobics\ credit\ benefit\ program|providing\ aerobics\ credit\ benefits\ program|featuring\ aerobics\ credit\ benefit|featuring\ aerobics\ credit\ benefits|featuring\ aerobics\ credit\ benefit\ program|featuring\ aerobics\ credit\ benefits\ program|aerobics\ credit\ benefit\ \&\ rewards|aerobics\ credit\ benefits\ \&\ rewards|aerobics\ credit\ benefit\ \+\ rewards|aerobics\ credit\ benefits\ \+\ rewards|aerobics\ credit\ benefit\ \&\ savings|aerobics\ credit\ benefits\ \&\ savings|aerobics\ credit\ benefit\ \+\ savings|aerobics\ credit\ benefits\ \+\ savings|aerobics\ credit\ benefit\ \&\ discounts|aerobics\ credit\ benefits\ \&\ discounts|aerobics\ credit\ benefit\ \+\ discounts|aerobics\ credit\ benefits\ \+\ discounts|‹aerobics\ credit\ benefit›|‹aerobics\ credit\ benefits›|„aerobics\ credit\ benefit“|„aerobics\ credit\ benefits“|〈aerobics\ credit\ benefit〉|〈aerobics\ credit\ benefits〉|​aerobics\ credit\ benefit|​aerobics\ credit\ benefits|aerobics\ credit\ benefit​|aerobics\ credit\ benefits​|⁠aerobics\ credit\ benefit|⁠aerobics\ credit\ benefits|aerobics\ credit\ benefit⁠|aerobics\ credit\ benefits⁠|﻿aerobics\ credit\ benefit|﻿aerobics\ credit\ benefits|aerobics\ credit\ benefit﻿|aerobics\ credit\ benefits﻿|great\ aerobics\ credit\ benefit|great\ aerobics\ credit\ benefits|great\ aerobics\ credit\ benefit\ program|discounted\ aerobics\ credit\ benefit|discounted\ aerobics\ credit\ benefits|discounted\ aerobics\ credit\ benefit\ program|employer\-paid\ aerobics\ credit\ benefit|employer\-paid\ aerobics\ credit\ benefits|employer\-paid\ aerobics\ credit\ benefit\ program|company\-paid\ aerobics\ credit\ benefit|company\-paid\ aerobics\ credit\ benefits|company\-paid\ aerobics\ credit\ benefit\ program|exclusive\ aerobics\ credit\ benefit|exclusive\ aerobics\ credit\ benefits|exclusive\ aerobics\ credit\ benefit\ program|premium\ aerobics\ credit\ benefit|premium\ aerobics\ credit\ benefits|premium\ aerobics\ credit\ benefit\ program|aerobics\ credit\ benefit\ after\ probation|aerobics\ credit\ benefits\ after\ probation|aerobics\ credit\ benefit\ for\ part\-time\ employees|aerobics\ credit\ benefits\ for\ part\-time\ employees|aerobics\ credit\ benefit\ for\ full\-time\ employees|aerobics\ credit\ benefits\ for\ full\-time\ employees|aerobics\ credit\ benefit\?\?|aerobics\ credit\ benefits\?\?|aerobics\ credit\ benefits!\?|aerobics\ credit\ benefit\ for\ customers|aerobics\ credit\ benefits\ for\ customers|aerobics\ credit\ benefit\ for\ clients|aerobics\ credit\ benefits\ for\ clients|aerobics\ credit\ benefits\ for\ members|aerobics\ credit\ benefit\ for\ subscribers|aerobics\ credit\ benefits\ for\ subscribers|aerobics\ credit\ benefit\ for\ patrons|aerobics\ credit\ benefits\ for\ patrons|aerobics\ credit\ benefit\ for\ shoppers|aerobics\ credit\ benefits\ for\ shoppers|aerobics\ credit\ benefit\ for\ buyers|aerobics\ credit\ benefits\ for\ buyers|aerobics\ credit\ benefit\ for\ users|aerobics\ credit\ benefits\ for\ users|aerobics\ credit\ benefit\ studio|aerobics\ credit\ benefits\ studio|aerobics\ credit\ benefit\ gymnasium|aerobics\ credit\ benefits\ gymnasium|aerobics\ credit\ benefit\ courtyard|aerobics\ credit\ benefits\ courtyard|aerobics\ credit\ benefit\ garden|aerobics\ credit\ benefits\ garden|aerobics\ credit\ benefit\ rooftop|aerobics\ credit\ benefits\ rooftop|aerobics\ credit\ benefit\ clubhouse|aerobics\ credit\ benefits\ clubhouse|aerobics\ credit\ benefit\ lodge|aerobics\ credit\ benefits\ lodge|aerobics\ credit\ benefit\ resort|aerobics\ credit\ benefits\ resort|aerobics\ credit\ benefit\ \$5000|aerobics\ credit\ benefits\ \$5000|aerobics\ credit\ benefit\ worth\ \$5000|aerobics\ credit\ benefits\ worth\ \$5000|aerobics\ credit\ benefit\ up\ to\ \$5000|aerobics\ credit\ benefits\ up\ to\ \$5000|aerobics\ credit\ benefit\ \$925|aerobics\ credit\ benefits\ \$925|aerobics\ credit\ benefit\ \$975|aerobics\ credit\ benefits\ \$975|aerobics\ credit\ benefit\ per\ annum|aerobics\ credit\ benefits\ per\ annum|aerobics\ credit\ benefit\ each\ trimester|aerobics\ credit\ benefits\ each\ trimester|aerobics\ credit\ benefit\ per\ trimester|aerobics\ credit\ benefits\ per\ trimester|aerobics\ credit\ benefit\ every\ academic\ year|aerobics\ credit\ benefits\ every\ academic\ year|aerobics\ credit\ benefit\ each\ academic\ year|aerobics\ credit\ benefits\ each\ academic\ year|claim\ aerobics\ credit\ benefit|claim\ aerobics\ credit\ benefits|redeem\ aerobics\ credit\ benefit|redeem\ aerobics\ credit\ benefits|unlock\ aerobics\ credit\ benefit|unlock\ aerobics\ credit\ benefits|access\ aerobics\ credit\ benefit|access\ aerobics\ credit\ benefits|explore\ aerobics\ credit\ benefit|explore\ aerobics\ credit\ benefits|discover\ aerobics\ credit\ benefit|discover\ aerobics\ credit\ benefits|aerobics\ credit\ benefit\ \&\ bonuses|aerobics\ credit\ benefits\ \&\ bonuses|aerobics\ credit\ benefit\ \+\ bonuses|aerobics\ credit\ benefits\ \+\ bonuses|aerobics\ credit\ benefit\ \&\ offers|aerobics\ credit\ benefits\ \&\ offers|aerobics\ credit\ benefit\ \+\ offers|aerobics\ credit\ benefits\ \+\ offers|aerobics\ credit\ benefit\ \&\ deals|aerobics\ credit\ benefits\ \&\ deals|aerobics\ credit\ benefit\ \+\ deals|aerobics\ credit\ benefits\ \+\ deals|《aerobics\ credit\ benefit》|《aerobics\ credit\ benefits》|「aerobics\ credit\ benefit」|「aerobics\ credit\ benefits」|【aerobics\ credit\ benefit】|【aerobics\ credit\ benefits】|aerobics\ credit\ benefit%|aerobics\ credit\ benefits%|amazing\ aerobics\ credit\ benefit|amazing\ aerobics\ credit\ benefits|amazing\ aerobics\ credit\ benefit\ program|wonderful\ aerobics\ credit\ benefit|wonderful\ aerobics\ credit\ benefits|wonderful\ aerobics\ credit\ benefit\ program|outstanding\ aerobics\ credit\ benefit|outstanding\ aerobics\ credit\ benefits|outstanding\ aerobics\ credit\ benefit\ program|exceptional\ aerobics\ credit\ benefit|exceptional\ aerobics\ credit\ benefits|exceptional\ aerobics\ credit\ benefit\ program|special\ aerobics\ credit\ benefit|special\ aerobics\ credit\ benefits|special\ aerobics\ credit\ benefit\ program|unique\ aerobics\ credit\ benefit|unique\ aerobics\ credit\ benefits|unique\ aerobics\ credit\ benefit\ program|\$200\ aerobics\ credit\ benefit|\$200\ aerobics\ credit\ benefits|\$500\ aerobics\ credit\ benefit|\$500\ aerobics\ credit\ benefits|aerobics\ credit\ benefit\ up\ to\ \$500|aerobics\ credit\ benefits\ up\ to\ \$500|aerobics\ credit\ benefit\ on\ fridays|aerobics\ credit\ benefits\ on\ fridays|aerobics\ credit\ benefit\ on\ weekends|aerobics\ credit\ benefits\ on\ weekends|aerobics\ credit\ benefit\ every\ friday|aerobics\ credit\ benefit\ each\ friday|aerobics\ credit\ benefit\ for\ athletes|aerobics\ credit\ benefits\ for\ athletes|aerobics\ credit\ benefit\ for\ players|aerobics\ credit\ benefits\ for\ players|aerobics\ credit\ benefit\ for\ coaches|aerobics\ credit\ benefits\ for\ coaches|aerobics\ credit\ benefit\ for\ referees|aerobics\ credit\ benefits\ for\ referees|aerobics\ credit\ benefit\ for\ spectators|aerobics\ credit\ benefits\ for\ spectators|aerobics\ credit\ benefit\ for\ fans|aerobics\ credit\ benefits\ for\ fans|aerobics\ credit\ benefit\ for\ supporters|aerobics\ credit\ benefits\ for\ supporters|aerobics\ credit\ benefit\ field|aerobics\ credit\ benefits\ field|aerobics\ credit\ benefit\ court|aerobics\ credit\ benefits\ court|aerobics\ credit\ benefit\ pitch|aerobics\ credit\ benefits\ pitch|aerobics\ credit\ benefit\ rink|aerobics\ credit\ benefits\ rink|aerobics\ credit\ benefit\ pool|aerobics\ credit\ benefits\ pool|aerobics\ credit\ benefit\ track|aerobics\ credit\ benefits\ track|aerobics\ credit\ benefit\ trail|aerobics\ credit\ benefits\ trail|aerobics\ credit\ benefit\ beach|aerobics\ credit\ benefits\ beach|aerobics\ credit\ benefit\ \$5500|aerobics\ credit\ benefits\ \$5500|aerobics\ credit\ benefit\ worth\ \$5500|aerobics\ credit\ benefits\ worth\ \$5500|aerobics\ credit\ benefit\ up\ to\ \$5500|aerobics\ credit\ benefits\ up\ to\ \$5500|aerobics\ credit\ benefit\ \$1025|aerobics\ credit\ benefits\ \$1025|aerobics\ credit\ benefit\ \$1075|aerobics\ credit\ benefits\ \$1075|aerobics\ credit\ benefit\ each\ season|aerobics\ credit\ benefits\ each\ season|aerobics\ credit\ benefit\ per\ season|aerobics\ credit\ benefits\ per\ season|aerobics\ credit\ benefit\ every\ term|aerobics\ credit\ benefits\ every\ term|aerobics\ credit\ benefit\ each\ term|aerobics\ credit\ benefits\ each\ term|aerobics\ credit\ benefit\ per\ term|aerobics\ credit\ benefits\ per\ term|join\ aerobics\ credit\ benefit|join\ aerobics\ credit\ benefits|try\ aerobics\ credit\ benefit|try\ aerobics\ credit\ benefits|book\ aerobics\ credit\ benefit|book\ aerobics\ credit\ benefits|reserve\ aerobics\ credit\ benefit|reserve\ aerobics\ credit\ benefits|schedule\ aerobics\ credit\ benefit|schedule\ aerobics\ credit\ benefits|attend\ aerobics\ credit\ benefit|attend\ aerobics\ credit\ benefits|aerobics\ credit\ benefit\ \&\ prizes|aerobics\ credit\ benefits\ \&\ prizes|aerobics\ credit\ benefit\ \+\ prizes|aerobics\ credit\ benefits\ \+\ prizes|aerobics\ credit\ benefit\ \&\ gifts|aerobics\ credit\ benefits\ \&\ gifts|aerobics\ credit\ benefit\ \+\ gifts|aerobics\ credit\ benefits\ \+\ gifts|aerobics\ credit\ benefit\ \&\ treats|aerobics\ credit\ benefits\ \&\ treats|aerobics\ credit\ benefit\ \+\ treats|aerobics\ credit\ benefits\ \+\ treats|〔aerobics\ credit\ benefit〕|〔aerobics\ credit\ benefits〕|『aerobics\ credit\ benefit』|『aerobics\ credit\ benefits』|aerobics\ credit\ benefit_|aerobics\ credit\ benefits_|aerobics\ credit\ benefit>|aerobics\ credit\ benefits>|our\ weekly\ aerobics\ credit\ benefit|our\ weekly\ aerobics\ credit\ benefits|our\ monthly\ aerobics\ credit\ benefit|our\ monthly\ aerobics\ credit\ benefits|aerobics\ credit\ benefits\ of\ \$75|weekly\ aerobics\ credit\ benefits\ package|aerobics\ credit\ benefit\ for\ casual\ staff|aerobics\ credit\ benefits\ for\ casual\ staff|aerobics\ credit\ benefit\ for\ agency\ staff|aerobics\ credit\ benefits\ for\ agency\ staff|aerobics\ credit\ benefit\ for\ associates|aerobics\ credit\ benefits\ for\ associates|aerobics\ credit\ benefit\ for\ consultants|aerobics\ credit\ benefits\ for\ consultants|aerobics\ credit\ benefit\ for\ bar\ staff|aerobics\ credit\ benefits\ for\ bar\ staff|aerobics\ credit\ benefit\ for\ leadership|aerobics\ credit\ benefits\ for\ leadership|aerobics\ credit\ benefit\ for\ supervisors|aerobics\ credit\ benefits\ for\ supervisors|aerobics\ credit\ benefit\ of\ 200\ dollars|aerobics\ credit\ benefits\ of\ 200\ dollars|aerobics\ credit\ benefit\ for\ employees\ only|aerobics\ credit\ benefits\ for\ employees\ only|aerobics\ credit\ benefit\ up\ to\ \$50|aerobics\ credit\ benefits\ up\ to\ \$50|aerobics\ credit\ benefit\ \$50|aerobics\ credit\ benefits\ \$50|aerobics\ credit\ benefit\ \-\ free|aerobics\ credit\ benefits\ \-\ free|aerobics\ credit\ benefit\ starting\ now|aerobics\ credit\ benefits\ starting\ now|unlimited\ aerobics\ credit\ benefit|unlimited\ aerobics\ credit\ benefits|unlimited\ aerobics\ credit\ benefit\ program|full\ aerobics\ credit\ benefit|full\ aerobics\ credit\ benefits|full\ aerobics\ credit\ benefit\ program|comprehensive\ aerobics\ credit\ benefit|comprehensive\ aerobics\ credit\ benefits|comprehensive\ aerobics\ credit\ benefit\ program|onsite\ aerobics\ credit\ benefit|onsite\ aerobics\ credit\ benefits|onsite\ aerobics\ credit\ benefit\ program|on\-site\ aerobics\ credit\ benefit|on\-site\ aerobics\ credit\ benefits|on\-site\ aerobics\ credit\ benefit\ program|aerobics\ credit\ benefit\ programme|aerobics\ credit\ benefits\ programme|aerobics\ credit\ benefit\ programmes|aerobics\ credit\ benefit\ \(annual\)|aerobics\ credit\ benefits\ \(annual\)|aerobics\ credit\ benefit\ covered|aerobics\ credit\ benefits\ covered|aerobics\ credit\ benefit\ upon\ joining|aerobics\ credit\ benefits\ upon\ joining|aerobics\ credit\ benefit\ on\ joining|aerobics\ credit\ benefit\ when\ you\ join|aerobics\ credit\ benefit\ program:|aerobics\ credit\ benefit\ program\?|aerobics\ credit\ benefits\ program:|\*\*aerobics\ credit\ benefit\ program\*\*|\*aerobics\ credit\ benefit\ program\*|aerobics\ credit\ benefit\ deals|aerobics\ credit\ benefit\ offers|aerobics\ credit\ benefits\ deals|aerobics\ credit\ benefits\ offers|aerobics\ credit\ benefit\ included\?|aerobics\ credit\ benefits\ included\?|aerobics\ credit\ benefit\ guaranteed|aerobics\ credit\ benefits\ guaranteed|aerobics\ credit\ benefit\ on\ us|aerobics\ credit\ benefits\ on\ us|aerobics\ credit\ benefit\ too|aerobics\ credit\ benefits\ too|aerobics\ credit\ benefit\ in\ pay|aerobics\ credit\ benefits\ in\ pay|aerobics\ credit\ benefit\ \(level\ 2\)|aerobics\ credit\ benefits\ \(level\ 2\)|aerobics\ credit\ benefit\ level\ 2|aerobics\ credit\ benefits\ level\ 2|aerobics\ credit\ benefit\ \(level\ 3\)|aerobics\ credit\ benefit\ level\ 3|aerobics\ credit\ benefit\ \(optional\)|aerobics\ credit\ benefits\ \(optional\)|aerobics\ credit\ benefit\ \(voluntary\)|aerobics\ credit\ benefits\ \(voluntary\)|aerobics\ credit\ benefit\ \(elective\)|aerobics\ credit\ benefits\ \(elective\)|aerobics\ credit\ benefit\ \(extra\)|aerobics\ credit\ benefits\ \(extra\)|aerobics\ credit\ benefit\ \(bonus\)|aerobics\ credit\ benefits\ \(bonus\)|aerobics\ credit\ benefit\ \(additional\)|aerobics\ credit\ benefits\ \(additional\)|aerobics\ credit\ benefit\ \(available\)|aerobics\ credit\ benefits\ \(available\)|aerobics\ credit\ benefit\ \(offered\)|aerobics\ credit\ benefits\ \(offered\)|aerobics\ credit\ benefit\ \(provided\)|aerobics\ credit\ benefits\ \(provided\)|aerobics\ credit\ benefit\ \(complimentary\)|aerobics\ credit\ benefits\ \(complimentary\)|aerobics\ credit\ benefit\ \(free\ of\ charge\)|aerobics\ credit\ benefits\ \(free\ of\ charge\)|aerobics\ credit\ benefit\ \(at\ no\ cost\)|aerobics\ credit\ benefits\ \(at\ no\ cost\)|aerobics\ credit\ benefit\ \(where\ applicable\)|aerobics\ credit\ benefits\ \(where\ applicable\)|aerobics\ credit\ benefit\ \(subject\ to\ availability\)|aerobics\ credit\ benefits\ \(subject\ to\ availability\)|aerobics\ credit\ benefit\ \(terms\ apply\)|aerobics\ credit\ benefits\ \(terms\ apply\)|aerobics\ credit\ benefit\ optional|aerobics\ credit\ benefits\ optional|optional\ aerobics\ credit\ benefit|optional\ aerobics\ credit\ benefits|aerobics\ credit\ optional\ benefit|aerobics\ credit\ optional\ benefits|aerobics\ credit\ benefit\ as\ an\ extra|aerobics\ credit\ benefits\ as\ an\ extra|aerobics\ credit\ benefit\ as\ a\ bonus|aerobics\ credit\ benefits\ as\ a\ bonus|aerobics\ credit\ benefit\ where\ applicable|aerobics\ credit\ benefits\ where\ applicable|aerobics\ credit\ benefit\ subject\ to\ availability|aerobics\ credit\ benefits\ subject\ to\ availability|aerobics\ credit\ benefit\ terms\ apply|aerobics\ credit\ benefits\ terms\ apply|aerobics\ credit\ benefit\ at\ no\ extra\ cost|aerobics\ credit\ benefits\ at\ no\ extra\ cost|aerobics\ credit\ benefit\ free\ of\ charge|aerobics\ credit\ benefits\ free\ of\ charge|aerobics\ credit\ benefit\ at\ no\ charge|aerobics\ credit\ benefits\ at\ no\ charge|aerobics\ credit\ benefit\ as\ part\ of\ compensation|aerobics\ credit\ benefits\ as\ part\ of\ compensation|aerobics\ credit\ benefit\ available\ now|aerobics\ credit\ benefits\ available\ now|aerobics\ credit\ benefit\ to\ employees|aerobics\ credit\ benefits\ to\ employees|aerobics\ credit\ benefit\ offering|aerobics\ credit\ benefits\ offering|aerobics\ credit\ benefit\ as\ well|aerobics\ credit\ benefits\ as\ well|aerobics\ credit\ benefit\ daily|aerobics\ credit\ benefits\ daily|aerobics\ credit\ benefit\ at\ work|aerobics\ credit\ benefits\ at\ work|aerobics\ credit\ benefit\ on\ site|aerobics\ credit\ benefits\ on\ site|aerobics\ credit\ benefit\ program\ at\ work|aerobics\ credit\ benefit\ program\ on\ site|aerobics\ credit\ benefit—included|aerobics\ credit\ benefits—included|aerobics\ credit\ benefit\ \&\ program|aerobics\ credit\ benefits\ \&\ program|aerobics\ credit\ benefit\ \(no\ cost\)|aerobics\ credit\ benefits\ \(no\ cost\)|aerobics\ credit\ benefit\ for\ the\ season|aerobics\ credit\ benefits\ for\ the\ season|aerobics\ credit\ benefit\ annual|aerobics\ credit\ benefits\ annual|eligible\ for\ aerobics\ credit\ benefit|eligible\ for\ aerobics\ credit\ benefits|aerobics\ credit\ benefit\ eligible|aerobics\ credit\ benefits\ eligible|free\ aerobics\ credit\ benefit\ \(optional\)|free\ aerobics\ credit\ benefits\ \(optional\)|aerobics\ credit\ benefit\ \(perk\)|aerobics\ credit\ benefits\ \(perk\)|aerobics\ credit\ benefit\ \(yearly\)|aerobics\ credit\ benefits\ \(yearly\)|aerobics\ credit\ benefit\ \(seasonal\)|aerobics\ credit\ benefits\ \(seasonal\)|aerobics\ credit\ benefit\ \(unlimited\)|aerobics\ credit\ benefits\ \(unlimited\)|aerobics\ credit\ benefit\ \(for\ all\)|aerobics\ credit\ benefits\ \(for\ all\)|aerobics\ credit\ benefit\ \(season\)|aerobics\ credit\ benefits\ \(season\)|aerobics\ credit\ benefit\ for\ cousin|aerobics\ credit\ benefits\ for\ cousin|aerobics\ credit\ benefit\ for\ son|aerobics\ credit\ benefits\ for\ son|aerobics\ credit\ benefit\ for\ daughter|aerobics\ credit\ benefits\ for\ daughter|aerobics\ credit\ benefit\ for\ brother|aerobics\ credit\ benefits\ for\ brother|aerobics\ credit\ benefit\ for\ sister|aerobics\ credit\ benefits\ for\ sister|aerobics\ credit\ benefit\ for\ husband|aerobics\ credit\ benefits\ for\ husband|aerobics\ credit\ benefit\ for\ wife|aerobics\ credit\ benefits\ for\ wife|aerobics\ credit\ benefit\ for\ niece|aerobics\ credit\ benefits\ for\ niece|aerobics\ credit\ benefit\ for\ nephew|aerobics\ credit\ benefits\ for\ nephew|aerobics\ credit\ benefit\ for\ uncle|aerobics\ credit\ benefits\ for\ uncle|aerobics\ credit\ benefit\ for\ aunt|aerobics\ credit\ benefits\ for\ aunt|aerobics\ credit\ benefit\ for\ grandchild|aerobics\ credit\ benefits\ for\ grandchild|aerobics\ credit\ benefit\ for\ sibling|aerobics\ credit\ benefits\ for\ sibling|aerobics\ credit\ benefit\ for\ parent|aerobics\ credit\ benefits\ for\ parent|aerobics\ credit\ benefit\ for\ mother|aerobics\ credit\ benefits\ for\ mother|aerobics\ credit\ benefit\ for\ father|aerobics\ credit\ benefits\ for\ father|aerobics\ credit\ benefit\ for\ child|aerobics\ credit\ benefits\ for\ child|aerobics\ credit\ benefit\ for\ spouse|aerobics\ credit\ benefits\ for\ spouse|aerobics\ credit\ benefit\ for\ partner|aerobics\ credit\ benefits\ for\ partner|aerobics\ credit\ benefit\ for\ dependent|aerobics\ credit\ benefits\ for\ dependent|aerobics\ credit\ benefit\ for\ retiree|aerobics\ credit\ benefits\ for\ retiree|aerobics\ credit\ benefit\ for\ veteran|aerobics\ credit\ benefits\ for\ veteran|aerobics\ credit\ benefit\ for\ senior|aerobics\ credit\ benefits\ for\ senior|aerobics\ credit\ benefit\ for\ grandparent|aerobics\ credit\ benefits\ for\ grandparent|aerobics\ credit\ benefit\ for\ toddler|aerobics\ credit\ benefits\ for\ toddler|aerobics\ credit\ benefit\ for\ infant|aerobics\ credit\ benefits\ for\ infant|aerobics\ credit\ benefit\ for\ baby|aerobics\ credit\ benefits\ for\ baby|aerobics\ credit\ benefit\ for\ teen|aerobics\ credit\ benefits\ for\ teen|aerobics\ credit\ benefit\ for\ teenager|aerobics\ credit\ benefits\ for\ teenager|aerobics\ credit\ benefit\ for\ adult|aerobics\ credit\ benefits\ for\ adult|aerobics\ credit\ benefit\ for\ woman|aerobics\ credit\ benefits\ for\ woman|aerobics\ credit\ benefit\ for\ man|aerobics\ credit\ benefits\ for\ man|aerobics\ credit\ benefit\ for\ girl|aerobics\ credit\ benefits\ for\ girl|aerobics\ credit\ benefit\ for\ boy|aerobics\ credit\ benefits\ for\ boy|aerobics\ credit\ benefit\ for\ your\ family|aerobics\ credit\ benefits\ for\ your\ family|aerobics\ credit\ benefit\ for\ family|aerobics\ credit\ benefits\ for\ family|aerobics\ credit\ benefit\ for\ your\ friends|aerobics\ credit\ benefits\ for\ your\ friends|aerobics\ credit\ benefit\ program\ included|aerobics\ credit\ benefits\ program\ included|aerobics\ credit\ benefit\ package\ included|aerobics\ credit\ benefits\ package\ included|aerobics\ credit\ benefit\ plan\ included|aerobics\ credit\ benefits\ plan\ included|aerobics\ credit\ benefit\ for\ coworkers|aerobics\ credit\ benefits\ for\ coworkers|aerobics\ credit\ benefit\ for\ co\-workers|aerobics\ credit\ benefits\ for\ co\-workers|aerobics\ credit\ benefit\ for\ coworker|aerobics\ credit\ benefits\ for\ coworker|aerobics\ credit\ benefit\ tomorrow|aerobics\ credit\ benefits\ tomorrow|aerobics\ credit\ benefit\ forever|aerobics\ credit\ benefits\ forever|aerobics\ credit\ benefit\ plus|aerobics\ credit\ benefits\ plus|aerobics\ credit\ benefit\ tonight|aerobics\ credit\ benefits\ tonight|aerobics\ credit\ benefit\ always|aerobics\ credit\ benefits\ always|aerobics\ credit\ benefit\ gym|aerobics\ credit\ benefits\ gym|aerobics\ credit\ benefit\ \(gym\)|aerobics\ credit\ benefits\ \(gym\)|aerobics\ credit\ benefit\ for\ friend|aerobics\ credit\ benefits\ for\ friend|aerobics\ credit\ benefit\ for\ friends|aerobics\ credit\ benefits\ for\ friends|aerobics\ credit\ benefit\ for\ grandma|aerobics\ credit\ benefits\ for\ grandma|aerobics\ credit\ benefit\ for\ grandpa|aerobics\ credit\ benefits\ for\ grandpa|aerobics\ credit\ benefit\ for\ roommate|aerobics\ credit\ benefits\ for\ roommate|aerobics\ credit\ benefit\ for\ boyfriend|aerobics\ credit\ benefits\ for\ boyfriend|aerobics\ credit\ benefit\ for\ girlfriend|aerobics\ credit\ benefits\ for\ girlfriend|aerobics\ credit\ benefit\ of\ \$650|aerobics\ credit\ benefits\ of\ \$650|aerobics\ credit\ benefit\ worth\ \$650|aerobics\ credit\ benefits\ worth\ \$650|aerobics\ credit\ benefit\ up\ to\ \$650|aerobics\ credit\ benefits\ up\ to\ \$650|aerobics\ credit\ benefit\ \$650|aerobics\ credit\ benefits\ \$650|aerobics\ credit\ benefit\ of\ \$750|aerobics\ credit\ benefits\ of\ \$750|aerobics\ credit\ benefit\ worth\ \$750|aerobics\ credit\ benefits\ worth\ \$750|aerobics\ credit\ benefit\ up\ to\ \$750|aerobics\ credit\ benefits\ up\ to\ \$750|aerobics\ credit\ benefit\ \$750|aerobics\ credit\ benefits\ \$750|aerobics\ credit\ benefit\ of\ \$850|aerobics\ credit\ benefits\ of\ \$850|aerobics\ credit\ benefit\ worth\ \$850|aerobics\ credit\ benefits\ worth\ \$850|aerobics\ credit\ benefit\ up\ to\ \$850|aerobics\ credit\ benefits\ up\ to\ \$850|aerobics\ credit\ benefit\ \$850|aerobics\ credit\ benefits\ \$850|aerobics\ credit\ benefit\ \(pool\)|aerobics\ credit\ benefits\ \(pool\)|aerobics\ credit\ benefit\ \(court\)|aerobics\ credit\ benefits\ \(court\)|aerobics\ credit\ benefit\ \(field\)|aerobics\ credit\ benefits\ \(field\)|aerobics\ credit\ benefit\ \(track\)|aerobics\ credit\ benefits\ \(track\)|aerobics\ credit\ benefit\ \(rink\)|aerobics\ credit\ benefits\ \(rink\)|aerobics\ credit\ benefit\ \(studio\)|aerobics\ credit\ benefits\ \(studio\)|aerobics\ credit\ benefit"|aerobics\ credit\ benefits"|aerobics\ credit\ benefit'|aerobics\ credit\ benefits'|aerobics\ credit\ benefit\]|aerobics\ credit\ benefits\]|aerobics\ credit\ benefit\}|aerobics\ credit\ benefits\}|aerobics\ credit\ benefit”|aerobics\ credit\ benefits”|aerobics\ credit\ benefit’|aerobics\ credit\ benefits’|aerobics\ credit\ benefit»|aerobics\ credit\ benefits»|employer\ aerobics\ credit\ benefit|employer\ aerobics\ credit\ benefits|aerobics\ credit\ benefit\ paid|aerobics\ credit\ benefits\ paid|aerobics\ credit\ benefit\ quarterly|aerobics\ credit\ benefits\ quarterly|aerobics\ credit\ benefit\ 2x\ a\ month|aerobics\ credit\ benefits\ 2x\ a\ month|aerobics\ credit\ benefit\ 2x\ per\ month|aerobics\ credit\ benefits\ 2x\ per\ month|aerobics\ credit\ benefit\ 2x\ monthly|aerobics\ credit\ benefits\ 2x\ monthly|\-\ aerobics\ credit\ benefit|\-\ aerobics\ credit\ benefits|•\ aerobics\ credit\ benefit|•\ aerobics\ credit\ benefits|·\ aerobics\ credit\ benefit|·\ aerobics\ credit\ benefits|aerobics\ credit\ benefit\ —|aerobics\ credit\ benefits\ —|aerobics\ credit\ benefit\ •|aerobics\ credit\ benefits\ •|aerobics\ credit\ benefit\ \(sauna\)|aerobics\ credit\ benefits\ \(sauna\)|aerobics\ credit\ benefit\ \(spa\)|aerobics\ credit\ benefits\ \(spa\)|aerobics\ credit\ benefit\ sauna|aerobics\ credit\ benefits\ sauna|aerobics\ credit\ benefit\ spa|aerobics\ credit\ benefits\ spa|aerobics\ credit\ benefit\ for\ pets|aerobics\ credit\ benefits\ for\ pets|aerobics\ credit\ benefit\ for\ pet|aerobics\ credit\ benefits\ for\ pet|aerobics\ credit\ benefit\ plus\ perks|aerobics\ credit\ benefits\ plus\ perks|aerobics\ credit\ benefit\ plus\ benefits|aerobics\ credit\ benefits\ plus\ benefits|aerobics\ credit\ benefit\ plus\ extras|aerobics\ credit\ benefits\ plus\ extras|aerobics\ credit\ benefit\ plus\ rewards|aerobics\ credit\ benefits\ plus\ rewards|aerobics\ credit\ benefit\ plus\ bonuses|aerobics\ credit\ benefits\ plus\ bonuses|aerobics\ credit\ benefit\ of\ \$450|aerobics\ credit\ benefits\ of\ \$450|aerobics\ credit\ benefit\ worth\ \$450|aerobics\ credit\ benefits\ worth\ \$450|aerobics\ credit\ benefit\ up\ to\ \$450|aerobics\ credit\ benefits\ up\ to\ \$450|aerobics\ credit\ benefit\ \$450|aerobics\ credit\ benefits\ \$450|aerobics\ credit\ benefit\ of\ \$550|aerobics\ credit\ benefits\ of\ \$550|aerobics\ credit\ benefit\ worth\ \$550|aerobics\ credit\ benefits\ worth\ \$550|aerobics\ credit\ benefit\ up\ to\ \$550|aerobics\ credit\ benefits\ up\ to\ \$550|aerobics\ credit\ benefit\ \$550|aerobics\ credit\ benefits\ \$550|aerobics\ credit\ benefit\ of\ \$350|aerobics\ credit\ benefits\ of\ \$350|aerobics\ credit\ benefit\ worth\ \$350|aerobics\ credit\ benefits\ worth\ \$350|aerobics\ credit\ benefit\ up\ to\ \$350|aerobics\ credit\ benefits\ up\ to\ \$350|aerobics\ credit\ benefit\ \$350|aerobics\ credit\ benefits\ \$350|\$350\ aerobics\ credit\ benefit|\$350\ aerobics\ credit\ benefits|up\ to\ \$350\ aerobics\ credit\ benefit|up\ to\ \$350\ aerobics\ credit\ benefits|aerobics\ credit\ benefit\ of\ \$1050|aerobics\ credit\ benefits\ of\ \$1050|aerobics\ credit\ benefit\ worth\ \$1050|aerobics\ credit\ benefits\ worth\ \$1050|aerobics\ credit\ benefit\ up\ to\ \$1050|aerobics\ credit\ benefits\ up\ to\ \$1050|aerobics\ credit\ benefit\ \$1050|aerobics\ credit\ benefits\ \$1050|\$1050\ aerobics\ credit\ benefit|\$1050\ aerobics\ credit\ benefits|up\ to\ \$1050\ aerobics\ credit\ benefit|up\ to\ \$1050\ aerobics\ credit\ benefits|aerobics\ credit\ benefit\ for\ dogs|aerobics\ credit\ benefits\ for\ dogs|aerobics\ credit\ benefit\ for\ cats|aerobics\ credit\ benefits\ for\ cats|aerobics\ credit\ benefit\ for\ pet\ owners|aerobics\ credit\ benefits\ for\ pet\ owners|aerobics\ credit\ benefit\ \(dogs\)|aerobics\ credit\ benefits\ \(dogs\)|aerobics\ credit\ benefit\ \(cats\)|aerobics\ credit\ benefits\ \(cats\)|aerobics\ credit\ benefit\ 3x\ a\ month|aerobics\ credit\ benefits\ 3x\ a\ month|aerobics\ credit\ benefit\ 3x\ per\ month|aerobics\ credit\ benefits\ 3x\ per\ month|aerobics\ credit\ benefit\ 3x\ monthly|aerobics\ credit\ benefits\ 3x\ monthly|aerobics\ credit\ benefit\ twice\ per\ month|aerobics\ credit\ benefits\ twice\ per\ month|aerobics\ credit\ benefit\ once\ per\ month|aerobics\ credit\ benefits\ once\ per\ month|aerobics\ credit\ benefit\ for\ teams|aerobics\ credit\ benefits\ for\ teams|aerobics\ credit\ benefit\ for\ the\ teams|aerobics\ credit\ benefits\ for\ the\ teams|aerobics\ credit\ benefit\ payment|aerobics\ credit\ benefits\ payment|aerobics\ credit\ benefit\ payments|aerobics\ credit\ benefits\ payments|aerobics\ credit\ benefit\ contribution|aerobics\ credit\ benefits\ contribution|aerobics\ credit\ benefit\ contributions|aerobics\ credit\ benefits\ contributions|aerobics\ credit\ benefit\ program\ \$400|aerobics\ credit\ benefits\ program\ \$400|aerobics\ credit\ benefit\ package\ \$400|aerobics\ credit\ benefits\ package\ \$400|aerobics\ credit\ benefit\ plan\ \$400|aerobics\ credit\ benefits\ plan\ \$400|aerobics\ credit\ benefit\ program\ worth\ \$400|aerobics\ credit\ benefits\ program\ worth\ \$400|aerobics\ credit\ benefit\ package\ worth\ \$400|aerobics\ credit\ benefits\ package\ worth\ \$400|free\ aerobics\ credit\ benefit\ \$400|free\ aerobics\ credit\ benefits\ \$400|aerobics\ credit\ benefit\ for\ staff\?|aerobics\ credit\ benefits\ for\ staff\?|aerobics\ credit\ benefit\ for\ employees\?|aerobics\ credit\ benefits\ for\ employees\?|aerobics\ credit\ benefit\ for\ staff:|aerobics\ credit\ benefits\ for\ staff:|aerobics\ credit\ benefit\ for\ employees:|aerobics\ credit\ benefits\ for\ employees:|aerobics\ credit\ benefit\ for\ team\?|aerobics\ credit\ benefits\ for\ team\?|aerobics\ credit\ benefit\ for\ teams\?|aerobics\ credit\ benefits\ for\ teams\?|aerobics\ credit\ benefits\ for\ directors|aerobics\ credit\ benefits\ on\ joining|the\ aerobics\ credit\ benefits\ for\ employees|aerobics\ credit\ benefits\ package\ provided|aerobics\ credit\ benefits\ for\ gig\ workers|aerobics\ credit\ benefits\ worth\ \$200|aerobics\ credit\ benefits\ program\ on\ site|aerobics\ credit\ benefit\ \$250|aerobics\ credit\ benefit\ for\ ferrets|aerobics\ credit\ benefits\ for\ ferrets|aerobics\ credit\ benefit\ administration|aerobics\ credit\ benefits\ administration|aerobics\ credit\ benefit\ provided\ monthly|aerobics\ credit\ benefits\ provided\ monthly|aerobics\ credit\ benefits\ for\ nurses|aerobics\ credit\ benefits\ for\ drivers|aerobics\ credit\ benefit\ for\ all\ nurses|aerobics\ credit\ benefits\ for\ all\ nurses|aerobics\ credit\ benefit\ of\ \$12345|aerobics\ credit\ benefits\ of\ \$12345|aerobics\ credit\ benefit\ worth\ \$12345|aerobics\ credit\ benefits\ worth\ \$12345|aerobics\ credit\ benefit\ up\ to\ \$12345|aerobics\ credit\ benefits\ up\ to\ \$12345|aerobics\ credit\ benefit\ \$12345|aerobics\ credit\ benefits\ \$12345|\$12345\ aerobics\ credit\ benefit|\$12345\ aerobics\ credit\ benefits|up\ to\ \$12345\ aerobics\ credit\ benefit|up\ to\ \$12345\ aerobics\ credit\ benefits|a\ aerobics\-credit\-benefits|a\ aerobics\-credit\-benefit\ program|a\ aerobics\-credit\-benefits\ program|a\ aerobics\-credit\-benefit\ plan|a\ aerobics\-credit\-benefits\ plan|a\ aerobics\-credit\-benefit\ package|a\ aerobics\-credit\-benefits\ package|the\ aerobics\-credit\-benefit\ program|the\ aerobics\-credit\-benefits\ program|the\ aerobics\-credit\-benefit\ plan|the\ aerobics\-credit\-benefits\ plan|the\ aerobics\-credit\-benefit\ package|the\ aerobics\-credit\-benefits\ package|complimentary\ aerobics\ credit\ benefit\ for\ volunteers|complimentary\ aerobics\ credit\ benefits\ for\ volunteers|complimentary\ aerobics\ credit\ benefit\ for\ dependents|complimentary\ aerobics\ credit\ benefits\ for\ dependents|complimentary\ aerobics\ credit\ benefit\ for\ staff|complimentary\ aerobics\ credit\ benefits\ for\ staff|complimentary\ aerobics\ credit\ benefit\ for\ employees|complimentary\ aerobics\ credit\ benefits\ for\ employees|complimentary\ aerobics\-credit\-benefit|complimentary\ aerobics\-credit\-benefits|yearly\ aerobics\ credit\ benefit\ for\ volunteers|yearly\ aerobics\ credit\ benefits\ for\ volunteers|yearly\ aerobics\ credit\ benefit\ for\ dependents|yearly\ aerobics\ credit\ benefits\ for\ dependents|yearly\ aerobics\ credit\ benefit\ for\ staff|yearly\ aerobics\ credit\ benefits\ for\ staff|yearly\ aerobics\ credit\ benefit\ for\ employees|yearly\ aerobics\ credit\ benefits\ for\ employees|yearly\ aerobics\-credit\-benefit|yearly\ aerobics\-credit\-benefits|aerobics\ credit\ benefit\ for\ all\ volunteers|aerobics\ credit\ benefits\ for\ all\ volunteers|aerobics\ credit\ benefit\ for\ all\ dependents|aerobics\ credit\ benefits\ for\ all\ dependents|aerobics\ credit\ benefit\ program\ for\ volunteers|aerobics\ credit\ benefits\ program\ for\ volunteers|aerobics\ credit\ benefit\ program\ for\ dependents|aerobics\ credit\ benefits\ program\ for\ dependents|aerobics\ credit\ benefit\ plan\ for\ volunteers|aerobics\ credit\ benefits\ plan\ for\ volunteers|aerobics\ credit\ benefit\ plan\ for\ dependents|aerobics\ credit\ benefits\ plan\ for\ dependents|the\ aerobics\ credit\-benefit|free\ aerobics\-credit\-benefit|free\ aerobics\-credit\-benefits|monthly\ aerobics\-credit\-benefit|monthly\ aerobics\-credit\-benefits|our\ aerobics\-credit\-benefit|our\ aerobics\-credit\-benefits|your\ aerobics\-credit\-benefit|your\ aerobics\-credit\-benefits|with\ aerobics\-credit\-benefit|with\ aerobics\-credit\-benefits|includes\ aerobics\-credit\-benefit|includes\ aerobics\-credit\-benefits|includes\ a\ aerobics\-credit\-benefit|includes\ a\ aerobics\-credit\-benefits|includes\ the\ aerobics\-credit\-benefit|includes\ the\ aerobics\-credit\-benefits|with\ a\ aerobics\-credit\-benefit|with\ a\ aerobics\-credit\-benefits|with\ the\ aerobics\-credit\-benefit|with\ the\ aerobics\-credit\-benefits|free\ aerobics\ credit\-benefit|free\ aerobics\ credit\-benefits|monthly\ aerobics\ credit\-benefit|monthly\ aerobics\ credit\-benefits|our\ aerobics\ credit\-benefit|our\ aerobics\ credit\-benefits|aerobics\-credit\-benefit\ program|aerobics\-credit\-benefits\ program|free\ aerobics\-credit\-benefit\ program|monthly\ aerobics\-credit\-benefit\ program|aerobics\-credit\-benefit\ plan|aerobics\-credit\-benefits\ plan|free\ aerobics\-credit\-benefit\ plan|monthly\ aerobics\-credit\-benefit\ plan|aerobics\-credit\-benefit\ package|aerobics\-credit\-benefits\ package|free\ aerobics\-credit\-benefit\ package|monthly\ aerobics\-credit\-benefit\ package|\(aerobics\-credit\-benefit\)|\(aerobics\-credit\-benefits\)|\(aerobics\ credit\ benefits\)|\(aerobics\-credit\ benefit\)|\(aerobics\-credit\ benefits\)|aerobics\-credit\-benefit\.\.\.|aerobics\-credit\-benefits\.\.\.)[.!)]?$/.test(x));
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
