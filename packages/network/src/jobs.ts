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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:sarabande\ ticket\ benefit|sarabande\ ticket\ benefit\ program|sarabande\ ticket\ provided\ benefit|sarabande\ ticket\ allowance\ benefit|sarabande\ ticket\ stipend\ benefit|sarabande\ ticket\ coverage\ benefit|sarabande\ ticket\ perk\ benefit\ program|sarabande\ ticket\ access\ benefit\ program|sarabande\ ticket\ benefit\ provided|employee\ sarabande\ ticket\ benefit|sarabande\ ticket\ benefits|sarabande\ ticket\ benefit\ included|sarabande\ ticket\ benefit\ package|includes\ sarabande\ ticket\ benefit|free\ sarabande\ ticket\ benefit|sarabande\ ticket\ benefit\-program|sarabande\-ticket\ benefit\-program|sarabande\ ticket\ benefit\ plan|sarabande\ ticket\ benefit\ offered|sarabande\ ticket\ benefits\ program|sarabande\ ticket\-benefit|sarabande\-ticket\ benefit|sarabande\-ticket\-benefit|sarabande\ ticket\-benefit\ program|sarabande\ ticket\ benefits\ package|employee\ sarabande\ ticket\ benefits|sarabande\ ticket\ benefits\ included|sarabande\-ticket\ benefits|sarabande\ ticket\ benefits\ plan|sarabande\ ticket\ benefits\ offered|includes\ sarabande\ ticket\ benefits|free\ sarabande\ ticket\ benefits|a\ sarabande\ ticket\ benefit|the\ sarabande\ ticket\ benefit|\(sarabande\ ticket\ benefit\)|sarabande\ ticket\ benefit\?|sarabande\ ticket\ benefit:|sarabande–ticket\ benefit|a\ sarabande\ ticket\ benefits|the\ sarabande\ ticket\ benefits|free\ sarabande\ ticket\ benefits\ program|free\ sarabande\ ticket\ benefit\ program|sarabande\ ticket\ benefit\ available|sarabande\ ticket\ benefits\ available|our\ sarabande\ ticket\ benefit|with\ sarabande\ ticket\ benefit|sarabande\ ticket–benefit|sarabande\ ticket\ benefit\ for\ employees|sarabande\ ticket\ benefits\ for\ employees|sarabande\ ticket\ benefit\ for\ staff|sarabande\ ticket\ benefits\ for\ staff|sarabande\ ticket\ benefit\ for\ all\ staff|sarabande\ ticket\ benefits\ for\ all\ staff|sarabande—ticket\ benefit|sarabande\ ticket—benefit|sarabande—ticket\ benefits|sarabande\ ticket—benefits|sarabande–ticket\ benefits|sarabande\ ticket–benefits|sarabande\ ticket\-benefits|sarabande\-ticket\-benefits|sarabande\ ticket\-benefits\ program|sarabande\-ticket\ benefits\ program|sarabande\ ticket\ benefit\ for\ all\ employees|sarabande\ ticket\ benefits\ for\ all\ employees|sarabande\-ticket\ benefit\ program|sarabande\-ticket\ benefit\ plan|sarabande\-ticket\ benefits\ plan|sarabande\ ticket\ benefit\ programs|sarabande\ ticket\ benefits\ programs|sarabande\ ticket\ benefits\-program|sarabande–ticket\ benefit\ program|sarabande—ticket\ benefit\ program|a\ sarabande\ ticket\ benefit\ program|the\ sarabande\ ticket\ benefit\ program|a\ sarabande\ ticket\ benefits\ program|sarabande–ticket–benefit|sarabande–ticket–benefits|sarabande—ticket—benefit|sarabande\ ticket\ benefit\ for\ team|sarabande\ ticket\ benefits\ for\ team|sarabande\ ticket\ benefit\ for\ the\ team|sarabande\ ticket\ benefits\ for\ the\ team|including\ sarabande\ ticket\ benefit|including\ sarabande\ ticket\ benefits|includes\ a\ sarabande\ ticket\ benefit|includes\ the\ sarabande\ ticket\ benefit|including\ a\ sarabande\ ticket\ benefit|including\ the\ sarabande\ ticket\ benefit|your\ sarabande\ ticket\ benefit|sarabande\ ticket\ benefit\ packages|sarabande\ ticket\ benefit\ plans|sarabande\ ticket\ benefits\ packages|sarabande\ ticket\ benefits\ plans|sarabande\ ticket\ benefit\ for\ everyone|sarabande\ ticket\ benefits\ for\ everyone|sarabande\ ticket\ benefit\ for\ members|sarabande\ ticket\ benefit\ for\ workers|sarabande—ticket—benefits|sarabande\ ticket\ benefit\ for\ colleagues|sarabande\ ticket\ benefits\ for\ colleagues|sarabande\ ticket\ benefit\ for\ teammates|sarabande\ ticket\ benefits\ for\ teammates|sarabande\ ticket\ benefits\ for\ workers|sarabande\ ticket\ benefit\ for\ all\ workers|sarabande\ ticket\ benefit\ for\ personnel|sarabande\ ticket\ benefits\ for\ personnel|sarabande\ ticket\ benefit\ for\ all\ members|sarabande\ ticket\ benefit\ program\ for\ employees|sarabande\ ticket\ benefits\ program\ for\ employees|sarabande\ ticket\ benefit\ plan\ for\ staff|sarabande\ ticket\ benefits\ plan\ for\ staff|sarabande\ ticket\ benefit\ program\ for\ staff|sarabande\ ticket\ benefit\ plan\ for\ employees|sarabande\ ticket\ benefits\ program\ for\ staff|sarabande\ ticket\ benefits\ plan\ for\ employees|sarabande\ ticket\ benefit\ for\ our\ staff|sarabande\ ticket\ benefits\ for\ our\ staff|sarabande\ ticket\ benefit\ for\ our\ team|sarabande\ ticket\ benefits\ for\ our\ team|sarabande\ ticket\ benefit\ for\ our\ employees|employee\ sarabande\ ticket\ benefit\ program|employee\ sarabande\ ticket\ benefits\ program|employee\ sarabande\ ticket\ benefit\ plan|employees\ sarabande\ ticket\ benefit\ program|staff\ sarabande\ ticket\ benefit\ program|monthly\ sarabande\ ticket\ benefit|monthly\ sarabande\ ticket\ benefits|monthly\ sarabande\ ticket\ benefit\ program|monthly\ sarabande\ ticket\ benefits\ program|monthly\ sarabande\ ticket\ benefit\ plan|monthly\ sarabande\ ticket\ benefits\ plan|free\ sarabande\ ticket\ benefit\ plan|free\ sarabande\ ticket\ benefits\ plan|sarabande\ ticket\ benefit\ plan\ provided|sarabande\ ticket\ benefits\ plan\ provided|sarabande\ ticket\ benefit\ program\ provided|sarabande\ ticket\ benefit\ package\ provided|our\ sarabande\ ticket\ benefits|sarabande\-ticket\ benefit\ for\ staff|sarabande\-ticket\ benefits\ for\ staff|sarabande\-ticket\ benefit\ for\ employees|sarabande\-ticket\ benefit\ for\ team|sarabande\-ticket\ benefit\ for\ all\ employees|sarabande\-ticket\ benefit\ for\ all\ staff|sarabande\ ticket\ benefit\ for\ contractors|sarabande\ ticket\ benefits\ for\ contractors|sarabande\ ticket\ benefit\ scheme|sarabande\ ticket\ benefits\ scheme|a\ sarabande\-ticket\-benefit|a\ sarabande\-ticket\ benefit|a\ sarabande\ ticket\-benefit|the\ sarabande\-ticket\-benefit|the\ sarabande\-ticket\ benefits|the\ sarabande\ ticket\-benefits|the\ sarabande\-ticket\-benefits|sarabande\-ticket\ benefits\ programs|sarabande\-ticket\-benefits\ programs|sarabande\ ticket\-benefits\ programs|annual\ sarabande\ ticket\ benefit|annual\ sarabande\ ticket\ benefits|annual\ sarabande\ ticket\ benefit\ program|annual\ sarabande\ ticket\ benefit\ plan|sarabande\ ticket\ benefit\ for\ interns|sarabande\ ticket\ benefits\ for\ interns|sarabande\ ticket\ benefit\ program\ for\ interns|generous\ sarabande\ ticket\ benefit|generous\ sarabande\ ticket\ benefits|sarabande\ ticket\ benefit\ for\ you|sarabande\ ticket\ benefits\ for\ you|with\ a\ sarabande\ ticket\ benefit|with\ a\ sarabande\ ticket\ benefits|sarabande\ ticket\ benefit\ program\ for\ team|sarabande\ ticket\ benefits\ program\ for\ team|sarabande\ ticket\ benefit\ plan\ for\ team|sarabande\ ticket\ benefits\ plan\ for\ team|sarabande\ ticket\ benefit\ program\ for\ the\ team|sarabande\ ticket\ benefit\ plan\ for\ the\ team|sarabande\ ticket\ benefit\ program\ for\ our\ team|sarabande\ ticket\ benefit\ plan\ for\ our\ team|sarabande\ ticket\ benefit\ package\ for\ team|sarabande\ ticket\ benefits\ package\ for\ team|sarabande\ ticket\ benefit\ programs\ for\ team|sarabande\ ticket\ benefit\ plans\ for\ team|sarabande\ ticket\ benefit\ for\ new\ hires|sarabande\ ticket\ benefits\ for\ new\ hires|sarabande\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ sarabande\ ticket\ benefit|quarterly\ sarabande\ ticket\ benefits|quarterly\ sarabande\ ticket\ benefit\ program|quarterly\ sarabande\ ticket\ benefit\ plan|sarabande\ tickets\ benefit|sarabande\ tickets\ benefits|sarabande\ ticket\ benefit\ monthly|sarabande\ ticket\ benefits\ monthly|wellness\ sarabande\ ticket\ benefit|sarabande\ ticket\ benefit\.\.\.|sarabande\ ticket\ benefit\ program\ for\ all\ employees|sarabande\ ticket\ benefit\ plan\ for\ all\ staff|sarabande\ ticket\ benefit\ package\ for\ employees|sarabande\ ticket\ benefit\ program\ for\ contractors|sarabande\ ticket\ benefit\ scheme\ for\ employees|sarabande\ ticket\ benefit\ for\ all\ team\ members|sarabande\ ticket\ benefit\ available\ for\ employees|sarabande\ ticket\ benefit\ included\ for\ staff|sarabande\ ticket\ benefit\ stipend|sarabande\ ticket\ benefit\ of\ \$100|sarabande\ ticket\ benefits\ program\ for\ all\ employees|sarabande\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ sarabande\ ticket\ benefit|free\ monthly\ sarabande\ ticket\ benefits|monthly\ free\ sarabande\ ticket\ benefit|free\ weekly\ sarabande\ ticket\ benefit|free\ annual\ sarabande\ ticket\ benefit|free\ quarterly\ sarabande\ ticket\ benefit|weekly\ sarabande\ ticket\ benefit|weekly\ sarabande\ ticket\ benefits|daily\ sarabande\ ticket\ benefit|daily\ sarabande\ ticket\ benefits|generous\ sarabande\ ticket\ benefit\ program|generous\ sarabande\ ticket\ benefits\ program|generous\ sarabande\ ticket\ benefit\ plan|generous\ sarabande\ ticket\ benefit\ package|monthly\ sarabande\ ticket\ benefit\ package|monthly\ sarabande\ ticket\ benefits\ package|annual\ sarabande\ ticket\ benefit\ package|quarterly\ sarabande\ ticket\ benefit\ package|weekly\ sarabande\ ticket\ benefit\ package|monthly\ sarabande\ ticket\ stipend\ benefit|sarabande\ ticket\ benefit\ entitlement|sarabande\ ticket\ benefits\ entitlement|sarabande\ ticket\ benefit\ offer|sarabande\ ticket\ benefits\ offer|sarabande\ ticket\ benefit\ perk|sarabande\ ticket\ benefits\ perk|sarabande\ ticket\ benefit\ available\ for\ staff|sarabande\ ticket\ benefit\ \(included\)|sarabande\ ticket\ benefits\ \(included\)|free\ sarabande\ ticket\ benefit\ for\ staff|free\ sarabande\ ticket\ benefits\ for\ staff|free\ sarabande\ ticket\ benefit\ for\ employees|free\ sarabande\ ticket\ benefits\ for\ employees|free\ sarabande\ ticket\ benefit\ for\ team|free\ sarabande\ ticket\ benefit\ for\ all\ staff|free\ sarabande\ ticket\ benefit\ for\ our\ staff|free\ sarabande\ ticket\ benefit\ for\ our\ team|our\ sarabande\ ticket\ benefit\ program|our\ sarabande\ ticket\ benefits\ program|our\ sarabande\ ticket\ benefit\ plan|our\ sarabande\ ticket\ benefits\ plan|our\ sarabande\ ticket\ benefit\ package|our\ sarabande\ ticket\ benefits\ package|your\ sarabande\ ticket\ benefit\ program|your\ sarabande\ ticket\ benefit\ plan|sarabande\ ticket\ benefit\ for\ remote\ staff|sarabande\ ticket\ benefits\ for\ remote\ staff|sarabande\ ticket\ benefit\ for\ remote\ employees|sarabande\ ticket\ benefits\ for\ remote\ employees|sarabande\ ticket\ benefit\ for\ remote\ team|sarabande\ ticket\ benefit\ for\ remote\ workers|sarabande\ ticket\ benefit\ for\ remote\ team\ members|remote\ sarabande\ ticket\ benefit|remote\ sarabande\ ticket\ benefits|remote\ sarabande\ ticket\ benefit\ program|sarabande\ ticket\ benefit\ for\ hybrid\ staff|sarabande\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ sarabande\ ticket\ benefit|sarabande\ ticket\ benefit\ for\ on\-site\ staff|staff\ sarabande\ ticket\ benefit|staff\ sarabande\ ticket\ benefits|sarabande\ ticket\ benefit\ schemes|sarabande\ ticket\ benefits\ schemes|sarabande\ ticket\ benefit\ of\ \$50|sarabande\ ticket\ benefits\ of\ \$50|sarabande\ ticket\ benefit\ of\ \$25|sarabande\ ticket\ benefit\ of\ \$200|monthly\ free\ sarabande\ ticket\ benefits|free\ monthly\ sarabande\ ticket\ benefit\ program|with\ sarabande\ ticket\ benefits|with\ the\ sarabande\ ticket\ benefit|with\ the\ sarabande\ ticket\ benefits|our\ sarabande\ ticket\ benefit\ for\ staff|our\ sarabande\ ticket\ benefits\ for\ staff|our\ sarabande\ ticket\ benefit\ for\ employees|our\ sarabande\ ticket\ benefit\ for\ team|your\ sarabande\ ticket\ benefit\ for\ staff|sarabande\ ticket\ benefits\ provided|sarabande\ ticket\ benefit\ provided\ for\ staff|weekly\ sarabande\ ticket\ benefit\ program|weekly\ sarabande\ ticket\ benefits\ program|weekly\ sarabande\ ticket\ benefit\ plan|daily\ sarabande\ ticket\ benefit\ program|sarabande\ ticket\ benefit\ for\ part\-timers|sarabande\ ticket\ benefits\ for\ part\-timers|sarabande\ ticket\ benefit\ for\ part\-time\ staff|sarabande\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ sarabande\ ticket\ benefit|complimentary\ sarabande\ ticket\ benefits|sarabande\ ticket\ benefit\ for\ vendors|sarabande\ ticket\ benefits\ for\ vendors|sarabande\ ticket\ benefit\ onsite|sarabande\ ticket\ benefits\ onsite|sarabande\ ticket\ benefit\ on\-site|sarabande\ ticket\ benefit\ for\ seasonal\ staff|sarabande\ ticket\ benefits\ for\ seasonal\ staff|sarabande\ ticket\ benefit\ for\ temporary\ staff|sarabande\ ticket\ benefits\ for\ temporary\ staff|sarabande\ ticket\ benefit\ for\ contract\ staff|sarabande\ ticket\ benefits\ for\ contract\ staff|sarabande\ ticket\ benefits\ for\ on\-site\ staff|sarabande\ ticket\ benefits\ for\ on\-site\ employees|sarabande\ ticket\ benefits\ for\ hybrid\ staff|sarabande\ ticket\ benefits\ for\ hybrid\ employees|sarabande\ ticket\ benefit\ for\ hybrid\ team|sarabande\ ticket\ benefits\ for\ hybrid\ team|sarabande\ ticket\ benefits\ for\ remote\ workers|sarabande\ ticket\ benefit\ for\ on\-site\ team|sarabande\ ticket\ benefits\ for\ on\-site\ team|sarabande\ ticket\ benefit\ for\ on\-site\ workers|sarabande\ ticket\ benefits\ for\ on\-site\ workers|sarabande\ ticket\ benefit\ included\ for\ everyone|sarabande\ ticket\ benefits\ included\ for\ everyone|sarabande\ ticket\ benefit\ \(free\)|sarabande\ ticket\ benefits\ \(free\)|sarabande\ ticket\ benefit\ for\ seasonal\ employees|sarabande\ ticket\ benefit\ for\ temporary\ employees|seasonal\ sarabande\ ticket\ benefit|temporary\ sarabande\ ticket\ benefit|sarabande\ ticket\ benefit\ for\ seasonal\ workers|sarabande\ ticket\ benefits\ for\ seasonal\ workers|sarabande\ ticket\ benefit\ for\ contract\ workers|sarabande\ ticket\ benefits\ for\ contract\ workers|sarabande\ ticket\ benefit\ for\ hybrid\ workers|sarabande\ ticket\ benefits\ for\ hybrid\ workers|sarabande\ ticket\ benefits\ for\ all\ workers|sarabande\ ticket\ benefit\ options|sarabande\ ticket\ benefits\ options|sarabande\ ticket\ benefit\ option|sarabande\ ticket\ benefit\ for\ volunteers|sarabande\ ticket\ benefits\ for\ volunteers|sarabande\ ticket\ benefits\?|sarabande\ ticket\ benefits:|sarabande\ ticket\ benefits\.|sarabande\ ticket\ benefits!|sarabande\ ticket\ benefits\)|sarabande\ ticket\ benefit\ included\ for\ all|employees\ sarabande\ ticket\ benefit|employees\ sarabande\ ticket\ benefits|a\ sarabande\ ticket\ benefit\ for\ employees|a\ sarabande\ ticket\ benefit\ for\ staff|the\ sarabande\ ticket\ benefit\ for\ employees|the\ sarabande\ ticket\ benefit\ for\ staff|sarabande\ ticket\ benefit\ for\ the\ whole\ team|sarabande\ ticket\ benefits\ for\ the\ whole\ team|sarabande\ ticket\ benefit\ for\ everybody|sarabande\ ticket\ benefits\ for\ everybody|paid\ sarabande\ ticket\ benefit|paid\ sarabande\ ticket\ benefits|sarabande\ ticket\ benefit\ reimbursement|sarabande\ ticket\ benefits\ reimbursement|sarabande\ ticket\ benefit\ for\ new\ staff|sarabande\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ sarabande\ ticket\ benefit|includes\ generous\ sarabande\ ticket\ benefit|sarabande\ ticket\ benefit\ for\ new\ employees|sarabande\ ticket\ benefits\ for\ new\ employees|sarabande\ ticket\ benefit\ for\ all|sarabande\ ticket\ benefits\ for\ all|sarabande\ ticket\ benefit\ for\ the\ staff|sarabande\ ticket\ benefits\ for\ the\ staff|sarabande\ ticket\ benefit\ for\ the\ employees|sarabande\ ticket\ benefits\ for\ the\ employees|sarabande\ ticket\ benefit\ for\ people|sarabande\ ticket\ benefits\ for\ people|sarabande\ ticket\ benefit\ for\ the\ office|sarabande\ ticket\ benefits\ for\ the\ office|offers\ sarabande\ ticket\ benefit|offers\ sarabande\ ticket\ benefits|sarabande\ ticket\ benefit\ at\ no\ cost|sarabande\ ticket\ benefits\ at\ no\ cost|sarabande\ ticket\ benefit\ annually|sarabande\ ticket\ benefits\ annually|sarabande\ ticket\ benefit\ yearly|sarabande\ ticket\ benefits\ yearly|sarabande\ ticket\ benefit\ for\ staff\ members|sarabande\ ticket\ benefits\ for\ staff\ members|sarabande\ ticket\ benefit\ of\ \$75|sarabande\ ticket\ benefit\ of\ \$150|sarabande\ ticket\ benefit\ of\ \$1000|yearly\ sarabande\ ticket\ benefit|yearly\ sarabande\ ticket\ benefits|we\ offer\ a\ sarabande\ ticket\ benefit|we\ offer\ sarabande\ ticket\ benefit|sarabande\ ticket\ benefit\ applies|sarabande\ ticket\ benefits\ apply|sarabande\ ticket\ benefit\ eligibility|sarabande\ ticket\ benefits\ eligibility|sarabande\ ticket\ benefit\ for\ freelancers|sarabande\ ticket\ benefits\ for\ freelancers|sarabande\ ticket\ benefit\ for\ gig\ workers|sarabande\ ticket\ benefit\ for\ shift\ workers|sarabande\ ticket\ benefit\ for\ night\ staff|sarabande\ ticket\ benefit\ for\ weekend\ staff|sarabande\ ticket\ benefit\ for\ hourly\ staff|sarabande\ ticket\ benefit\ for\ managers|sarabande\ ticket\ benefit\ for\ directors|sarabande\ ticket\ benefit\ for\ drivers|sarabande\ ticket\ benefit\ for\ nurses|sarabande\ ticket\ benefit\ for\ trainees|sarabande\ ticket\ benefit\ for\ part\-time\ workers|sarabande\ ticket\ benefits\ for\ part\-time\ workers|sarabande\ ticket\ benefit\ for\ full\-time\ workers|sarabande\ ticket\ benefits\ for\ full\-time\ workers|sarabande\ ticket\ benefit\ for\ our\ contractors|sarabande\ ticket\ benefits\ for\ our\ contractors|sarabande\ ticket\ benefit\ of\ \$250|sarabande\ ticket\ benefit\ of\ \$300|sarabande\ ticket\ benefit\ worth\ \$100|sarabande\ ticket\ benefit\ worth\ \$500|sarabande\ ticket\ benefit\ up\ to\ \$100|sarabande\ ticket\ benefits\ up\ to\ \$100|sarabande\ ticket\ benefit\ \(monthly\)|sarabande\ ticket\ benefits\ \(monthly\)|sarabande\ ticket\ benefit\ \(remote\)|sarabande\ ticket\ benefit\ \(for\ employees\)|sarabande\ ticket\ benefit\ subsidy|sarabande\ ticket\ benefit\ discount|sarabande\ ticket\ benefit\ voucher|subsidized\ sarabande\ ticket\ benefit|subsidized\ sarabande\ ticket\ benefits|company\ sarabande\ ticket\ benefit|company\ sarabande\ ticket\ benefits|sarabande\ ticket\ benefit\ –\ program|sarabande\ ticket\ benefit\ –\ included|sarabande\ ticket\ benefit!!|sarabande\ ticket\ benefits!!|sarabande\ ticket\ benefit!\?|sarabande\ ticket\ benefit\ for\ students|sarabande\ ticket\ benefits\ for\ students|sarabande\ ticket\ benefit\ for\ learners|sarabande\ ticket\ benefits\ for\ learners|sarabande\ ticket\ benefit\ for\ pupils|sarabande\ ticket\ benefit\ for\ teachers|sarabande\ ticket\ benefit\ for\ parents|sarabande\ ticket\ benefit\ for\ graduates|sarabande\ ticket\ benefit\ for\ alumni|sarabande\ ticket\ benefit\ for\ a\ student|student\ sarabande\ ticket\ benefit|student\ sarabande\ ticket\ benefits|sarabande\ ticket\ benefit\ credit|sarabande\ ticket\ benefits\ credit|sarabande\ ticket\ benefit\ credits|sarabande\ ticket\ benefit\ worth\ \$250|sarabande\ ticket\ benefits\ worth\ \$250|sarabande\ ticket\ benefit\ worth\ \$50|sarabande\ ticket\ benefit\ worth\ \$200|sarabande\ ticket\ benefit\ worth\ \$75|sarabande\ ticket\ benefit\ worth\ \$150|sarabande\ ticket\ benefit\ of\ \$500|sarabande\ ticket\ benefits\ of\ \$500|sarabande\ ticket\ benefit\ up\ to\ \$250|sarabande\ ticket\ benefits\ up\ to\ \$250|sarabande\ ticket\ benefit\ allowance|sarabande\ ticket\ benefits\ allowance|sarabande\ ticket\ benefit\ cashback|sarabande\ ticket\ benefit\ rebate|sarabande\ ticket\ benefit\ refund|sarabande\ ticket\ benefit\-programs|sarabande\ ticket\ benefits\-programs|sarabande\ ticket\ benefit\-plans|sarabande\ ticket\ benefit\-packages|sarabande\ ticket\ benefit–program|sarabande\ ticket\ benefit–programs|sarabande\ ticket\ benefit–plan|sarabande\ ticket\ benefit–plans|sarabande\ ticket\ benefit–package|sarabande\ ticket\ benefit–packages|sarabande\ ticket\ benefits–program|sarabande\ ticket\ benefits–programs|sarabande\ ticket\ benefit—program|sarabande\ ticket\ benefit—programs|sarabande\ ticket\ benefit—plan|sarabande\ ticket\ benefit—package|sarabande\ ticket\ benefit\ \(staff\)|sarabande\ ticket\ benefits\ \(staff\)|sarabande\ ticket\ benefit\ \(employees\)|sarabande\ ticket\ benefit\ \(team\)|sarabande\ ticket\ benefit\ \(all\ staff\)|sarabande\ ticket\ benefit\ \(everyone\)|sarabande\ ticket\ benefit\ \(for\ staff\)|no\ sarabande\ ticket\ benefit|no\ sarabande\ ticket\ benefits|sarabande\ ticket\ benefit\ policy|sarabande\ ticket\ benefits\ policy|sarabande\ ticket\ benefit\ policies|sarabande\ ticket\ benefits–plan|sarabande\ ticket\ benefits–plans|sarabande\ ticket\ benefits–package|sarabande\ ticket\ benefits–packages|sarabande\ ticket\ benefits—program|sarabande\ ticket\ benefits—programs|sarabande\ ticket\ benefits—plan|sarabande\ ticket\ benefits—plans|sarabande\ ticket\ benefits—package|sarabande\ ticket\ benefits—packages|sarabande\ ticket\ benefit—plans|sarabande\ ticket\ benefit—packages|sarabande\ ticket\ benefit\-perk|sarabande\ ticket\ benefit\-perks|sarabande\ ticket\ benefits\-perk|sarabande\ ticket\ benefit\-scheme|sarabande\ ticket\ benefit\-schemes|sarabande\ ticket\ benefit\-option|sarabande\ ticket\ benefit\-options|sarabande\ ticket\ benefit\-policy|sarabande\ ticket\ benefit\-policies|sarabande\ ticket\ benefit\-entitlement|sarabande\ ticket\ benefit\-reimbursement|sarabande\ ticket\ benefit\-stipend|sarabande\ ticket\ benefit\-allowance|a\ sarabande\ ticket\ benefit\ plan|a\ sarabande\ ticket\ benefit\ plans|a\ sarabande\ ticket\ benefit\ package|a\ sarabande\ ticket\ benefit\ packages|a\ sarabande\ ticket\ benefits\ plan|a\ sarabande\ ticket\ benefits\ package|a\ sarabande\ ticket\ benefit\ perk|a\ sarabande\ ticket\ benefit\ scheme|a\ sarabande\ ticket\ benefit\ policy|the\ sarabande\ ticket\ benefit\ plan|the\ sarabande\ ticket\ benefit\ package|the\ sarabande\ ticket\ benefits\ plan|the\ sarabande\ ticket\ benefits\ package|the\ sarabande\ ticket\ benefit\ perk|the\ sarabande\ ticket\ benefit\ scheme|sarabande\ ticket\ benefit\ today|sarabande\ ticket\ benefits\ today|sarabande\ ticket\ benefit\ now|sarabande\ ticket\ benefits\ now|sarabande\ ticket\ benefit\ plan\ today|sarabande\ ticket\ benefit\ program\ today|sarabande\ ticket\ benefit\ of\ \$400|sarabande\ ticket\ benefits\ of\ \$400|sarabande\ ticket\ benefit\ worth\ \$400|sarabande\ ticket\ benefits\ worth\ \$400|sarabande\ ticket\ benefit\ up\ to\ \$400|sarabande\ ticket\ benefits\ up\ to\ \$400|sarabande\ ticket\ benefit\ of\ \$600|sarabande\ ticket\ benefits\ of\ \$600|sarabande\ ticket\ benefit\ worth\ \$600|sarabande\ ticket\ benefits\ worth\ \$600|sarabande\ ticket\ benefit\ up\ to\ \$600|sarabande\ ticket\ benefits\ up\ to\ \$600|sarabande\ ticket\ benefit\ of\ \$800|sarabande\ ticket\ benefits\ of\ \$800|sarabande\ ticket\ benefit\ worth\ \$800|sarabande\ ticket\ benefits\ worth\ \$800|sarabande\ ticket\ benefit\ up\ to\ \$800|sarabande\ ticket\ benefits\ up\ to\ \$800|sarabande\ ticket\ benefit\ for\ dads|sarabande\ ticket\ benefits\ for\ dads|sarabande\ ticket\ benefit\ for\ fathers|sarabande\ ticket\ benefits\ for\ fathers|sarabande\ ticket\ benefits\ for\ parents|sarabande\ ticket\ benefit\ for\ crew|sarabande\ ticket\ benefits\ for\ crew|sarabande\ ticket\ benefit\ for\ aides|sarabande\ ticket\ benefits\ for\ aides|sarabande\ ticket\ benefit\ for\ temps|sarabande\ ticket\ benefits\ for\ temps|sarabande\ ticket\ benefit\ for\ helpers|sarabande\ ticket\ benefits\ for\ helpers|sarabande\ ticket\ benefit\ for\ apprentices|sarabande\ ticket\ benefits\ for\ apprentices|sarabande\ ticket\ benefit\ for\ applicants|sarabande\ ticket\ benefits\ for\ applicants|sarabande\ ticket\ benefit\ for\ candidates|sarabande\ ticket\ benefits\ for\ candidates|sarabande\ ticket\ benefit\ for\ executives|sarabande\ ticket\ benefits\ for\ executives|sarabande\ ticket\ benefit\ bonus|sarabande\ ticket\ benefits\ bonus|sarabande\ ticket\ benefit\ grant|sarabande\ ticket\ benefits\ grant|sarabande\ ticket\ benefit\ points|sarabande\ ticket\ benefits\ points|sarabande\ ticket\ benefit\ reward|sarabande\ ticket\ benefits\ reward|sarabande\ ticket\ benefit\ coverage|sarabande\ ticket\ benefits\ coverage|sarabande\ ticket\ benefit\ fund|sarabande\ ticket\ benefits\ fund|sarabande\ ticket\ benefit\ support|sarabande\ ticket\ benefits\ support|additional\ sarabande\ ticket\ benefit|additional\ sarabande\ ticket\ benefits|extra\ sarabande\ ticket\ benefit|extra\ sarabande\ ticket\ benefits|sarabande\ ticket\ benefit\ \$400|sarabande\ ticket\ benefits\ \$400|sarabande\ ticket\ benefit\ \$600|sarabande\ ticket\ benefits\ \$600|sarabande\ ticket\ benefit\ \$800|sarabande\ ticket\ benefits\ \$800|sarabande\ ticket\ benefit\ \$900|sarabande\ ticket\ benefits\ \$900|sarabande\ ticket\ benefit\ of\ \$900|sarabande\ ticket\ benefits\ of\ \$900|sarabande\ ticket\ benefit\ worth\ \$900|sarabande\ ticket\ benefits\ worth\ \$900|sarabande\ ticket\ benefit\ up\ to\ \$900|sarabande\ ticket\ benefits\ up\ to\ \$900|sarabande\ ticket\ benefit\ for\ moms|sarabande\ ticket\ benefits\ for\ moms|sarabande\ ticket\ benefit\ for\ mothers|sarabande\ ticket\ benefits\ for\ mothers|sarabande\ ticket\ benefit\ for\ kids|sarabande\ ticket\ benefits\ for\ kids|sarabande\ ticket\ benefit\ for\ children|sarabande\ ticket\ benefits\ for\ children|sarabande\ ticket\ benefit\ for\ seniors|sarabande\ ticket\ benefits\ for\ seniors|sarabande\ ticket\ benefit\ for\ retirees|sarabande\ ticket\ benefits\ for\ retirees|sarabande\ ticket\ benefit\ for\ veterans|sarabande\ ticket\ benefits\ for\ veterans|sarabande\ ticket\ benefit\ for\ spouses|sarabande\ ticket\ benefits\ for\ spouses|sarabande\ ticket\ benefit\ for\ partners|sarabande\ ticket\ benefits\ for\ partners|sarabande\ ticket\ benefit\ for\ families|sarabande\ ticket\ benefits\ for\ families|sarabande\ ticket\ benefit\ for\ dependents|sarabande\ ticket\ benefits\ for\ dependents|sarabande\ ticket\ benefit\ card|sarabande\ ticket\ benefits\ card|sarabande\ ticket\ benefit\ pass|sarabande\ ticket\ benefits\ pass|sarabande\ ticket\ benefit\ access|sarabande\ ticket\ benefits\ access|sarabande\ ticket\ benefit\ entry|sarabande\ ticket\ benefits\ entry|sarabande\ ticket\ benefit\ \$1000|sarabande\ ticket\ benefits\ \$1000|sarabande\ ticket\ benefit\ worth\ \$1000|sarabande\ ticket\ benefits\ worth\ \$1000|sarabande\ ticket\ benefit\ up\ to\ \$1000|sarabande\ ticket\ benefits\ up\ to\ \$1000|sarabande\ ticket\ benefit\ \$125|sarabande\ ticket\ benefits\ \$125|sarabande\ ticket\ benefit\ \$175|sarabande\ ticket\ benefits\ \$175|sarabande\ ticket\ benefit\ for\ grandparents|sarabande\ ticket\ benefits\ for\ grandparents|sarabande\ ticket\ benefit\ for\ toddlers|sarabande\ ticket\ benefits\ for\ toddlers|sarabande\ ticket\ benefit\ for\ infants|sarabande\ ticket\ benefits\ for\ infants|sarabande\ ticket\ benefit\ for\ babies|sarabande\ ticket\ benefits\ for\ babies|sarabande\ ticket\ benefit\ for\ teens|sarabande\ ticket\ benefits\ for\ teens|sarabande\ ticket\ benefit\ for\ teenagers|sarabande\ ticket\ benefits\ for\ teenagers|sarabande\ ticket\ benefit\ for\ adults|sarabande\ ticket\ benefits\ for\ adults|sarabande\ ticket\ benefit\ for\ women|sarabande\ ticket\ benefits\ for\ women|sarabande\ ticket\ benefit\ for\ men|sarabande\ ticket\ benefits\ for\ men|sarabande\ ticket\ benefit\ for\ girls|sarabande\ ticket\ benefits\ for\ girls|sarabande\ ticket\ benefit\ for\ boys|sarabande\ ticket\ benefits\ for\ boys|sarabande\ ticket\ benefit\ ticket|sarabande\ ticket\ benefits\ ticket|sarabande\ ticket\ benefits\ voucher|sarabande\ ticket\ benefit\ membership|sarabande\ ticket\ benefits\ membership|sarabande\ ticket\ benefit\ subscription|sarabande\ ticket\ benefits\ subscription|sarabande\ ticket\ benefit\ \$1500|sarabande\ ticket\ benefits\ \$1500|sarabande\ ticket\ benefit\ worth\ \$1500|sarabande\ ticket\ benefits\ worth\ \$1500|sarabande\ ticket\ benefit\ up\ to\ \$1500|sarabande\ ticket\ benefits\ up\ to\ \$1500|sarabande\ ticket\ benefit\ \$225|sarabande\ ticket\ benefits\ \$225|sarabande\ ticket\ benefit\ \$275|sarabande\ ticket\ benefits\ \$275|sarabande\ ticket\ benefit\ is\ included|sarabande\ ticket\ benefits\ are\ included|sarabande\ ticket\ benefit\ is\ provided|sarabande\ ticket\ benefits\ are\ provided|sarabande\ ticket\ benefit\ \-\ included|sarabande\ ticket\ benefits\ \-\ included|sarabande\ ticket\ benefit\ \-\ provided|sarabande\ ticket\ benefits\ \-\ provided|a\ monthly\ sarabande\ ticket\ benefit|a\ monthly\ sarabande\ ticket\ benefits|the\ monthly\ sarabande\ ticket\ benefit|sarabande\ ticket\ benefit\ per\ month|sarabande\ ticket\ benefits\ per\ month|sarabande\ ticket\ benefit\ per\ year|sarabande\ ticket\ benefits\ per\ year|sarabande\ ticket\ benefit\ \(worth\ \$100\)|sarabande\ ticket\ benefits\ \(worth\ \$100\)|sarabande\ ticket\ benefit\ \&\ more|sarabande\ ticket\ benefits\ \&\ more|sarabande\ ticket\ benefit\ from\ day\ one|sarabande\ ticket\ benefits\ from\ day\ one|sarabande\ ticket\ benefit\ for\ every\ employee|sarabande\ ticket\ benefits\ for\ every\ employee|sarabande\ ticket\ benefit\ for\ each\ employee|sarabande\ ticket\ benefits\ for\ each\ employee|sarabande\ ticket\ benefit\ for\ every\ worker|sarabande\ ticket\ benefits\ for\ every\ worker|sarabande\ ticket\ benefit\ for\ each\ worker|sarabande\ ticket\ benefits\ for\ each\ worker|sarabande\ ticket\ benefit\ for\ employee|sarabande\ ticket\ benefits\ for\ employee|sarabande\ ticket\ benefit\ for\ worker|sarabande\ ticket\ benefits\ for\ worker|sarabande\ ticket\ benefit\ for\ all\ the\ staff|sarabande\ ticket\ benefits\ for\ all\ the\ staff|sarabande\ ticket\ benefit\ for\ all\ the\ employees|sarabande\ ticket\ benefits\ for\ all\ the\ employees|sarabande\ ticket\ benefit\ perks|sarabande\ ticket\ benefits\ perks|sarabande\ ticket\ benefit\ weekly|sarabande\ ticket\ benefits\ weekly|sarabande\ ticket\ benefit\ \$700|sarabande\ ticket\ benefits\ \$700|sarabande\ ticket\ benefit\ \$500|sarabande\ ticket\ benefits\ \$500|sarabande\ ticket\ benefit\ worth\ \$950|sarabande\ ticket\ benefits\ worth\ \$950|sarabande\ ticket\ benefit\ worth\ \$700|sarabande\ ticket\ benefits\ worth\ \$700|sarabande\ ticket\ benefit\ up\ to\ \$700|sarabande\ ticket\ benefits\ up\ to\ \$700|sarabande\ ticket\ benefit\ for\ sons|sarabande\ ticket\ benefits\ for\ sons|sarabande\ ticket\ benefit\ for\ daughters|sarabande\ ticket\ benefits\ for\ daughters|sarabande\ ticket\ benefit\ for\ siblings|sarabande\ ticket\ benefits\ for\ siblings|sarabande\ ticket\ benefit\ for\ brothers|sarabande\ ticket\ benefits\ for\ brothers|sarabande\ ticket\ benefit\ for\ sisters|sarabande\ ticket\ benefits\ for\ sisters|sarabande\ ticket\ benefit\ for\ husbands|sarabande\ ticket\ benefits\ for\ husbands|sarabande\ ticket\ benefit\ for\ wives|sarabande\ ticket\ benefits\ for\ wives|sarabande\ ticket\ benefit\ for\ grandchildren|sarabande\ ticket\ benefits\ for\ grandchildren|sarabande\ ticket\ benefit\ for\ nieces|sarabande\ ticket\ benefits\ for\ nieces|sarabande\ ticket\ benefit\ for\ nephews|sarabande\ ticket\ benefits\ for\ nephews|sarabande\ ticket\ benefit\ for\ uncles|sarabande\ ticket\ benefits\ for\ uncles|sarabande\ ticket\ benefit\ for\ aunts|sarabande\ ticket\ benefits\ for\ aunts|sarabande\ ticket\ benefit\ for\ cousins|sarabande\ ticket\ benefits\ for\ cousins|sarabande\ ticket\ benefit\ wallet|sarabande\ ticket\ benefits\ wallet|sarabande\ ticket\ benefit\ gift|sarabande\ ticket\ benefits\ gift|sarabande\ ticket\ benefit\ coupon|sarabande\ ticket\ benefits\ coupon|sarabande\ ticket\ benefit\ deal|sarabande\ ticket\ benefits\ deal|sarabande\ ticket\ benefit\ credit\ card|sarabande\ ticket\ benefits\ credit\ card|sarabande\ ticket\ benefit\ gift\ card|sarabande\ ticket\ benefits\ gift\ card|sarabande\ ticket\ benefit\ \$2000|sarabande\ ticket\ benefits\ \$2000|sarabande\ ticket\ benefit\ worth\ \$2000|sarabande\ ticket\ benefits\ worth\ \$2000|sarabande\ ticket\ benefit\ up\ to\ \$2000|sarabande\ ticket\ benefits\ up\ to\ \$2000|sarabande\ ticket\ benefit\ \$325|sarabande\ ticket\ benefits\ \$325|sarabande\ ticket\ benefit\ \$375|sarabande\ ticket\ benefits\ \$375|sarabande\ ticket\ benefit…|sarabande\ ticket\ benefits…|sarabande\ ticket\ benefit\ …|sarabande\ ticket\ benefits\ …|sarabande\ ticket\ benefit\-|sarabande\ ticket\ benefits\-|sarabande\ ticket\ benefit\ \-|sarabande\ ticket\ benefits\ \-|sarabande\ ticket\ benefit–|sarabande\ ticket\ benefits–|sarabande\ ticket\ benefit—|sarabande\ ticket\ benefits—|sarabande\ ticket\ benefit\ wallet\ for\ employees|sarabande\ ticket\ benefits\ wallet\ for\ employees|sarabande\ ticket\ benefit\ wallet\ for\ staff|sarabande\ ticket\ benefits\ wallet\ for\ staff|sarabande\ ticket\ benefit\ for\ in\-laws|sarabande\ ticket\ benefits\ for\ in\-laws|sarabande\ ticket\ benefit\ for\ stepchildren|sarabande\ ticket\ benefits\ for\ stepchildren|sarabande\ ticket\ benefit\ for\ stepkids|sarabande\ ticket\ benefits\ for\ stepkids|sarabande\ ticket\ benefit\ for\ foster\ children|sarabande\ ticket\ benefits\ for\ foster\ children|sarabande\ ticket\ benefit\ for\ adopted\ children|sarabande\ ticket\ benefits\ for\ adopted\ children|sarabande\ ticket\ benefit\ for\ godchildren|sarabande\ ticket\ benefits\ for\ godchildren|sarabande\ ticket\ benefit\ for\ grandsons|sarabande\ ticket\ benefits\ for\ grandsons|sarabande\ ticket\ benefit\ for\ granddaughters|sarabande\ ticket\ benefits\ for\ granddaughters|sarabande\ ticket\ benefit\ for\ great\-grandchildren|sarabande\ ticket\ benefits\ for\ great\-grandchildren|sarabande\ ticket\ benefit\ for\ parents\-in\-law|sarabande\ ticket\ benefits\ for\ parents\-in\-law|sarabande\ ticket\ benefit\ for\ mothers\-in\-law|sarabande\ ticket\ benefits\ for\ mothers\-in\-law|sarabande\ ticket\ benefit\ for\ fathers\-in\-law|sarabande\ ticket\ benefits\ for\ fathers\-in\-law|sarabande\ ticket\ benefit\ for\ sisters\-in\-law|sarabande\ ticket\ benefits\ for\ sisters\-in\-law|sarabande\ ticket\ benefit\ for\ brothers\-in\-law|sarabande\ ticket\ benefits\ for\ brothers\-in\-law|sarabande\ ticket\ benefit\ check|sarabande\ ticket\ benefits\ check|sarabande\ ticket\ benefit\ payout|sarabande\ ticket\ benefits\ payout|sarabande\ ticket\ benefit\ app|sarabande\ ticket\ benefits\ app|sarabande\ ticket\ benefit\ portal|sarabande\ ticket\ benefits\ portal|sarabande\ ticket\ benefit\ account|sarabande\ ticket\ benefits\ account|sarabande\ ticket\ benefit\ balance|sarabande\ ticket\ benefits\ balance|sarabande\ ticket\ benefit\ \$2500|sarabande\ ticket\ benefits\ \$2500|sarabande\ ticket\ benefit\ worth\ \$2500|sarabande\ ticket\ benefits\ worth\ \$2500|sarabande\ ticket\ benefit\ up\ to\ \$2500|sarabande\ ticket\ benefits\ up\ to\ \$2500|sarabande\ ticket\ benefit\ \$100|sarabande\ ticket\ benefits\ \$100|sarabande\ ticket\ benefit\ \$425|sarabande\ ticket\ benefits\ \$425|sarabande\ ticket\ benefit\ \$475|sarabande\ ticket\ benefits\ \$475|sarabande\ ticket\ benefit\ each\ month|sarabande\ ticket\ benefits\ each\ month|sarabande\ ticket\ benefit\ every\ month|sarabande\ ticket\ benefits\ every\ month|sarabande\ ticket\ benefit\ each\ year|sarabande\ ticket\ benefits\ each\ year|sarabande\ ticket\ benefit\ every\ year|sarabande\ ticket\ benefits\ every\ year|sarabande\ ticket\ benefit\ each\ week|sarabande\ ticket\ benefits\ each\ week|sarabande\ ticket\ benefit\ every\ week|sarabande\ ticket\ benefits\ every\ week|sarabande\ ticket\ benefit\ each\ day|sarabande\ ticket\ benefits\ each\ day|sarabande\ ticket\ benefit\ every\ day|sarabande\ ticket\ benefits\ every\ day|sarabande\ ticket\ benefit\ per\ week|sarabande\ ticket\ benefits\ per\ week|sarabande\ ticket\ benefit\ per\ day|sarabande\ ticket\ benefits\ per\ day|sarabande\ ticket\ benefit;|sarabande\ ticket\ benefits;|sarabande\ ticket\ benefit,|sarabande\ ticket\ benefits,|sarabande\ ticket\ benefit\ check\ for\ employees|sarabande\ ticket\ benefits\ check\ for\ employees|sarabande\ ticket\ benefit\ account\ for\ staff|sarabande\ ticket\ benefits\ account\ for\ staff|free\ sarabande\ ticket\ benefits\ for\ all\ staff|free\ sarabande\ ticket\ benefit\ for\ all\ employees|free\ sarabande\ ticket\ benefits\ for\ all\ employees|free\ sarabande\ ticket\ benefits\ for\ team|free\ sarabande\ ticket\ benefit\ for\ volunteers|free\ sarabande\ ticket\ benefits\ for\ volunteers|free\ sarabande\ ticket\ benefit\ for\ workers|free\ sarabande\ ticket\ benefits\ for\ workers|free\ sarabande\ ticket\ benefit\ for\ everyone|free\ sarabande\ ticket\ benefits\ for\ everyone|free\ sarabande\ ticket\ benefit\ for\ team\ members|free\ sarabande\ ticket\ benefits\ for\ team\ members|free\ sarabande\ ticket\ benefit\ for\ colleagues|free\ sarabande\ ticket\ benefits\ for\ colleagues|includes\ sarabande\ ticket\ benefit\ for\ staff|includes\ sarabande\ ticket\ benefits\ for\ staff|includes\ sarabande\ ticket\ benefit\ for\ employees|includes\ sarabande\ ticket\ benefits\ for\ employees|includes\ sarabande\ ticket\ benefit\ for\ all\ staff|includes\ sarabande\ ticket\ benefits\ for\ all\ staff|includes\ sarabande\ ticket\ benefit\ for\ all\ employees|includes\ sarabande\ ticket\ benefits\ for\ all\ employees|includes\ sarabande\ ticket\ benefit\ for\ team|includes\ sarabande\ ticket\ benefits\ for\ team|includes\ sarabande\ ticket\ benefit\ for\ volunteers|includes\ sarabande\ ticket\ benefits\ for\ volunteers|includes\ sarabande\ ticket\ benefit\ for\ workers|includes\ sarabande\ ticket\ benefits\ for\ workers|includes\ sarabande\ ticket\ benefit\ for\ everyone|includes\ sarabande\ ticket\ benefits\ for\ everyone|includes\ sarabande\ ticket\ benefit\ for\ team\ members|includes\ sarabande\ ticket\ benefits\ for\ team\ members|includes\ sarabande\ ticket\ benefit\ for\ colleagues|includes\ sarabande\ ticket\ benefits\ for\ colleagues|with\ sarabande\ ticket\ benefit\ for\ staff|with\ sarabande\ ticket\ benefits\ for\ staff|with\ sarabande\ ticket\ benefit\ for\ employees|with\ sarabande\ ticket\ benefits\ for\ employees|with\ sarabande\ ticket\ benefit\ for\ all\ staff|with\ sarabande\ ticket\ benefits\ for\ all\ staff|with\ sarabande\ ticket\ benefit\ for\ all\ employees|with\ sarabande\ ticket\ benefits\ for\ all\ employees|with\ sarabande\ ticket\ benefit\ for\ team|with\ sarabande\ ticket\ benefits\ for\ team|with\ sarabande\ ticket\ benefit\ for\ volunteers|with\ sarabande\ ticket\ benefits\ for\ volunteers|with\ sarabande\ ticket\ benefit\ for\ workers|with\ sarabande\ ticket\ benefits\ for\ workers|with\ sarabande\ ticket\ benefit\ for\ everyone|with\ sarabande\ ticket\ benefits\ for\ everyone|with\ sarabande\ ticket\ benefit\ for\ team\ members|with\ sarabande\ ticket\ benefits\ for\ team\ members|with\ sarabande\ ticket\ benefit\ for\ colleagues|with\ sarabande\ ticket\ benefits\ for\ colleagues|our\ sarabande\ ticket\ benefits\ for\ employees|our\ sarabande\ ticket\ benefit\ for\ all\ staff|our\ sarabande\ ticket\ benefits\ for\ all\ staff|our\ sarabande\ ticket\ benefit\ for\ all\ employees|our\ sarabande\ ticket\ benefits\ for\ all\ employees|our\ sarabande\ ticket\ benefits\ for\ team|our\ sarabande\ ticket\ benefit\ for\ volunteers|our\ sarabande\ ticket\ benefits\ for\ volunteers|our\ sarabande\ ticket\ benefit\ for\ workers|our\ sarabande\ ticket\ benefits\ for\ workers|our\ sarabande\ ticket\ benefit\ for\ everyone|our\ sarabande\ ticket\ benefits\ for\ everyone|our\ sarabande\ ticket\ benefit\ for\ team\ members|our\ sarabande\ ticket\ benefits\ for\ team\ members|our\ sarabande\ ticket\ benefit\ for\ colleagues|our\ sarabande\ ticket\ benefits\ for\ colleagues|your\ sarabande\ ticket\ benefits\ for\ staff|your\ sarabande\ ticket\ benefit\ for\ employees|your\ sarabande\ ticket\ benefits\ for\ employees|your\ sarabande\ ticket\ benefit\ for\ all\ staff|your\ sarabande\ ticket\ benefits\ for\ all\ staff|your\ sarabande\ ticket\ benefit\ for\ all\ employees|your\ sarabande\ ticket\ benefits\ for\ all\ employees|your\ sarabande\ ticket\ benefit\ for\ team|your\ sarabande\ ticket\ benefits\ for\ team|your\ sarabande\ ticket\ benefit\ for\ volunteers|your\ sarabande\ ticket\ benefits\ for\ volunteers|your\ sarabande\ ticket\ benefit\ for\ workers|your\ sarabande\ ticket\ benefits\ for\ workers|your\ sarabande\ ticket\ benefit\ for\ everyone|your\ sarabande\ ticket\ benefits\ for\ everyone|your\ sarabande\ ticket\ benefit\ for\ team\ members|your\ sarabande\ ticket\ benefits\ for\ team\ members|your\ sarabande\ ticket\ benefit\ for\ colleagues|your\ sarabande\ ticket\ benefits\ for\ colleagues|sarabande\ ticket\ benefit\ for\ widows|sarabande\ ticket\ benefits\ for\ widows|sarabande\ ticket\ benefit\ for\ widowers|sarabande\ ticket\ benefits\ for\ widowers|sarabande\ ticket\ benefit\ for\ orphans|sarabande\ ticket\ benefits\ for\ orphans|sarabande\ ticket\ benefit\ for\ foster\ parents|sarabande\ ticket\ benefits\ for\ foster\ parents|sarabande\ ticket\ benefit\ for\ single\ parents|sarabande\ ticket\ benefits\ for\ single\ parents|sarabande\ ticket\ benefit\ for\ new\ parents|sarabande\ ticket\ benefits\ for\ new\ parents|sarabande\ ticket\ benefit\ for\ expecting\ mothers|sarabande\ ticket\ benefits\ for\ expecting\ mothers|sarabande\ ticket\ benefit\ for\ pregnant\ women|sarabande\ ticket\ benefits\ for\ pregnant\ women|sarabande\ ticket\ benefit\ helpline|sarabande\ ticket\ benefits\ helpline|sarabande\ ticket\ benefit\ hotline|sarabande\ ticket\ benefits\ hotline|sarabande\ ticket\ benefit\ center|sarabande\ ticket\ benefits\ center|sarabande\ ticket\ benefit\ centre|sarabande\ ticket\ benefits\ centre|sarabande\ ticket\ benefit\ office|sarabande\ ticket\ benefits\ office|sarabande\ ticket\ benefit\ desk|sarabande\ ticket\ benefits\ desk|sarabande\ ticket\ benefit\ line|sarabande\ ticket\ benefits\ line|sarabande\ ticket\ benefit\ \$3000|sarabande\ ticket\ benefits\ \$3000|sarabande\ ticket\ benefit\ worth\ \$3000|sarabande\ ticket\ benefits\ worth\ \$3000|sarabande\ ticket\ benefit\ up\ to\ \$3000|sarabande\ ticket\ benefits\ up\ to\ \$3000|sarabande\ ticket\ benefit\ \$525|sarabande\ ticket\ benefits\ \$525|sarabande\ ticket\ benefit\ \$575|sarabande\ ticket\ benefits\ \$575|sarabande\ ticket\ benefit\ twice\ a\ month|sarabande\ ticket\ benefits\ twice\ a\ month|sarabande\ ticket\ benefit\ twice\ a\ year|sarabande\ ticket\ benefits\ twice\ a\ year|sarabande\ ticket\ benefit\ once\ a\ month|sarabande\ ticket\ benefits\ once\ a\ month|sarabande\ ticket\ benefit\ once\ a\ year|sarabande\ ticket\ benefits\ once\ a\ year|sarabande\ ticket\ benefit\.\.|sarabande\ ticket\ benefits\.\.|free\ sarabande\-ticket\ benefit|free\ sarabande\-ticket\ benefits|includes\ sarabande\-ticket\ benefit|includes\ sarabande\-ticket\ benefits|with\ sarabande\-ticket\ benefit|with\ sarabande\-ticket\ benefits|our\ sarabande\-ticket\ benefit|our\ sarabande\-ticket\ benefits|your\ sarabande\-ticket\ benefit|your\ sarabande\-ticket\ benefits|a\ sarabande\-ticket\ benefits|the\ sarabande\-ticket\ benefit|monthly\ sarabande\-ticket\ benefit|monthly\ sarabande\-ticket\ benefits|annual\ sarabande\-ticket\ benefit|annual\ sarabande\-ticket\ benefits|generous\ sarabande\-ticket\ benefit|generous\ sarabande\-ticket\ benefits|paid\ sarabande\-ticket\ benefit|paid\ sarabande\-ticket\ benefits|sarabande\-ticket\ benefits\ for\ employees|sarabande\-ticket\ benefits\ for\ all\ staff|sarabande\-ticket\ benefits\ for\ all\ employees|sarabande\-ticket\ benefits\ for\ team|sarabande\-ticket\ benefit\ for\ volunteers|sarabande\-ticket\ benefits\ for\ volunteers|sarabande\-ticket\ benefit\ for\ workers|sarabande\-ticket\ benefits\ for\ workers|sarabande\-ticket\ benefit\ for\ everyone|sarabande\-ticket\ benefits\ for\ everyone|sarabande\-ticket\ benefit\ for\ team\ members|sarabande\-ticket\ benefits\ for\ team\ members|sarabande\-ticket\ benefit\ for\ colleagues|sarabande\-ticket\ benefits\ for\ colleagues|sarabande\-ticket\ benefit\ for\ contractors|sarabande\-ticket\ benefits\ for\ contractors|sarabande\-ticket\ benefit\ for\ interns|sarabande\-ticket\ benefits\ for\ interns|sarabande\-ticket\ benefit\ package|sarabande\-ticket\ benefits\ package|sarabande\-ticket\ benefit\ scheme|sarabande\-ticket\ benefits\ scheme|sarabande\-ticket\ benefit\ policy|sarabande\-ticket\ benefits\ policy|sarabande\-ticket\ benefit\ perk|sarabande\-ticket\ benefits\ perk|sarabande\-ticket\ benefit\ options|sarabande\-ticket\ benefits\ options|sarabande\ ticket\ benefit\ \$3500|sarabande\ ticket\ benefits\ \$3500|sarabande\ ticket\ benefit\ worth\ \$3500|sarabande\ ticket\ benefits\ worth\ \$3500|sarabande\ ticket\ benefit\ up\ to\ \$3500|sarabande\ ticket\ benefits\ up\ to\ \$3500|sarabande\ ticket\ benefit\ \$625|sarabande\ ticket\ benefits\ \$625|sarabande\ ticket\ benefit\ \$675|sarabande\ ticket\ benefits\ \$675|sarabande\ ticket\ benefit\ for\ stepparents|sarabande\ ticket\ benefits\ for\ stepparents|sarabande\ ticket\ benefit\ for\ stepmothers|sarabande\ ticket\ benefits\ for\ stepmothers|sarabande\ ticket\ benefit\ for\ stepfathers|sarabande\ ticket\ benefits\ for\ stepfathers|sarabande\ ticket\ benefit\ for\ godparents|sarabande\ ticket\ benefits\ for\ godparents|sarabande\ ticket\ benefit\ for\ godmothers|sarabande\ ticket\ benefits\ for\ godmothers|sarabande\ ticket\ benefit\ for\ godfathers|sarabande\ ticket\ benefits\ for\ godfathers|sarabande\ ticket\ benefit\ for\ boyfriends|sarabande\ ticket\ benefits\ for\ boyfriends|sarabande\ ticket\ benefit\ for\ girlfriends|sarabande\ ticket\ benefits\ for\ girlfriends|sarabande\ ticket\ benefit\ marketplace|sarabande\ ticket\ benefits\ marketplace|sarabande\ ticket\ benefit\ store|sarabande\ ticket\ benefits\ store|sarabande\ ticket\ benefit\ shop|sarabande\ ticket\ benefits\ shop|sarabande\ ticket\ benefit\ catalog|sarabande\ ticket\ benefits\ catalog|sarabande\ ticket\ benefit\ catalogue|sarabande\ ticket\ benefits\ catalogue|sarabande\ ticket\ benefit\ directory|sarabande\ ticket\ benefits\ directory|sarabande\ ticket\ benefit\ guide|sarabande\ ticket\ benefits\ guide|sarabande\ ticket\ benefit\ handbook|sarabande\ ticket\ benefits\ handbook|sarabande\ ticket\ benefit\ every\ other\ month|sarabande\ ticket\ benefits\ every\ other\ month|sarabande\ ticket\ benefit\ every\ other\ year|sarabande\ ticket\ benefits\ every\ other\ year|sarabande\ ticket\ benefit\ every\ other\ week|sarabande\ ticket\ benefits\ every\ other\ week|sarabande\ ticket\ benefit\ twice\ weekly|sarabande\ ticket\ benefits\ twice\ weekly|sarabande\ ticket\ benefit\ twice\ monthly|sarabande\ ticket\ benefits\ twice\ monthly|sarabande\ ticket\ benefit\ twice\ yearly|sarabande\ ticket\ benefits\ twice\ yearly|sarabande\ ticket\ benefit\ once\ weekly|sarabande\ ticket\ benefits\ once\ weekly|sarabande\ ticket\ benefits\.\.\.|"sarabande\ ticket\ benefit"|"sarabande\ ticket\ benefits"|'sarabande\ ticket\ benefit'|'sarabande\ ticket\ benefits'|“sarabande\ ticket\ benefit”|“sarabande\ ticket\ benefits”|‘sarabande\ ticket\ benefit’|‘sarabande\ ticket\ benefits’|\[sarabande\ ticket\ benefit\]|\[sarabande\ ticket\ benefits\]|\{sarabande\ ticket\ benefit\}|\{sarabande\ ticket\ benefits\}|«sarabande\ ticket\ benefit»|«sarabande\ ticket\ benefits»|\(sarabande\ ticket\ benefit|\(sarabande\ ticket\ benefits|\[sarabande\ ticket\ benefit|\[sarabande\ ticket\ benefits|sarabande​\ ticket\ benefit|sarabande​\ ticket\ benefits|sarabande\ ticket\ bene​fit|sarabande\ ticket\ bene​fits|sarabande‌\ ticket\ benefit|sarabande‌\ ticket\ benefits|sarabande\ ticket\ bene‌fit|sarabande\ ticket\ bene‌fits|sarabande‍\ ticket\ benefit|sarabande‍\ ticket\ benefits|sarabande\ ticket\ bene‍fit|sarabande\ ticket\ bene‍fits|sarabande­\ ticket\ benefit|sarabande­\ ticket\ benefits|sarabande\ ticket\ bene­fit|sarabande\ ticket\ bene­fits|sarabande⁠\ ticket\ benefit|sarabande⁠\ ticket\ benefits|sarabande\ ticket\ bene⁠fit|sarabande\ ticket\ bene⁠fits|sarabande﻿\ ticket\ benefit|sarabande﻿\ ticket\ benefits|sarabande\ ticket\ bene﻿fit|sarabande\ ticket\ bene﻿fits|sarabande\ ticket\ benefit\ \&\ perks|sarabande\ ticket\ benefits\ \&\ perks|sarabande\ ticket\ benefit\ \+\ perks|sarabande\ ticket\ benefits\ \+\ perks|sarabande\ ticket\ benefit\ \&\ benefits|sarabande\ ticket\ benefits\ \&\ benefits|sarabande\ ticket\ benefit\ \+\ benefits|sarabande\ ticket\ benefits\ \+\ benefits|sarabande\ ticket\ benefit\ \&\ extras|sarabande\ ticket\ benefits\ \&\ extras|sarabande\ ticket\ benefit\ \+\ extras|sarabande\ ticket\ benefits\ \+\ extras|plus\ sarabande\ ticket\ benefit|plus\ sarabande\ ticket\ benefits|plus\ sarabande\ ticket\ benefit\ program|plus\ sarabande\ ticket\ benefits\ program|also\ sarabande\ ticket\ benefit|also\ sarabande\ ticket\ benefits|also\ sarabande\ ticket\ benefit\ program|also\ sarabande\ ticket\ benefits\ program|our\ sarabande\ ticket\ benefit\ scheme|our\ sarabande\ ticket\ benefits\ scheme|our\ sarabande\ ticket\ benefit\ perk|our\ sarabande\ ticket\ benefits\ perk|your\ sarabande\ ticket\ benefits\ program|your\ sarabande\ ticket\ benefits\ plan|your\ sarabande\ ticket\ benefit\ package|your\ sarabande\ ticket\ benefits\ package|your\ sarabande\ ticket\ benefit\ scheme|your\ sarabande\ ticket\ benefits\ scheme|your\ sarabande\ ticket\ benefit\ perk|your\ sarabande\ ticket\ benefits\ perk|the\ sarabande\ ticket\ benefits\ program|the\ sarabande\ ticket\ benefits\ scheme|the\ sarabande\ ticket\ benefits\ perk|a\ sarabande\ ticket\ benefits\ scheme|a\ sarabande\ ticket\ benefits\ perk|free\ sarabande\ ticket\ benefit\ package|free\ sarabande\ ticket\ benefits\ package|free\ sarabande\ ticket\ benefit\ scheme|free\ sarabande\ ticket\ benefits\ scheme|free\ sarabande\ ticket\ benefit\ perk|free\ sarabande\ ticket\ benefits\ perk|staff\ sarabande\ ticket\ benefits\ program|staff\ sarabande\ ticket\ benefit\ plan|staff\ sarabande\ ticket\ benefits\ plan|staff\ sarabande\ ticket\ benefit\ package|staff\ sarabande\ ticket\ benefits\ package|staff\ sarabande\ ticket\ benefit\ scheme|staff\ sarabande\ ticket\ benefits\ scheme|staff\ sarabande\ ticket\ benefit\ perk|staff\ sarabande\ ticket\ benefits\ perk|employee\ sarabande\ ticket\ benefits\ plan|employee\ sarabande\ ticket\ benefit\ package|employee\ sarabande\ ticket\ benefits\ package|employee\ sarabande\ ticket\ benefit\ scheme|employee\ sarabande\ ticket\ benefits\ scheme|employee\ sarabande\ ticket\ benefit\ perk|employee\ sarabande\ ticket\ benefits\ perk|monthly\ sarabande\ ticket\ benefit\ scheme|monthly\ sarabande\ ticket\ benefits\ scheme|monthly\ sarabande\ ticket\ benefit\ perk|monthly\ sarabande\ ticket\ benefits\ perk|annual\ sarabande\ ticket\ benefits\ program|annual\ sarabande\ ticket\ benefits\ plan|annual\ sarabande\ ticket\ benefits\ package|annual\ sarabande\ ticket\ benefit\ scheme|annual\ sarabande\ ticket\ benefits\ scheme|annual\ sarabande\ ticket\ benefit\ perk|annual\ sarabande\ ticket\ benefits\ perk|generous\ sarabande\ ticket\ benefits\ plan|generous\ sarabande\ ticket\ benefits\ package|generous\ sarabande\ ticket\ benefit\ scheme|generous\ sarabande\ ticket\ benefits\ scheme|generous\ sarabande\ ticket\ benefit\ perk|generous\ sarabande\ ticket\ benefits\ perk|paid\ sarabande\ ticket\ benefit\ program|paid\ sarabande\ ticket\ benefits\ program|paid\ sarabande\ ticket\ benefit\ plan|paid\ sarabande\ ticket\ benefits\ plan|paid\ sarabande\ ticket\ benefit\ package|paid\ sarabande\ ticket\ benefits\ package|paid\ sarabande\ ticket\ benefit\ scheme|paid\ sarabande\ ticket\ benefits\ scheme|paid\ sarabande\ ticket\ benefit\ perk|paid\ sarabande\ ticket\ benefits\ perk|includes\ sarabande\ ticket\ benefit\ program|includes\ sarabande\ ticket\ benefits\ program|includes\ sarabande\ ticket\ benefit\ plan|includes\ sarabande\ ticket\ benefits\ plan|includes\ sarabande\ ticket\ benefit\ package|includes\ sarabande\ ticket\ benefits\ package|includes\ sarabande\ ticket\ benefit\ scheme|includes\ sarabande\ ticket\ benefits\ scheme|includes\ sarabande\ ticket\ benefit\ perk|includes\ sarabande\ ticket\ benefits\ perk|with\ sarabande\ ticket\ benefit\ program|with\ sarabande\ ticket\ benefits\ program|with\ sarabande\ ticket\ benefit\ plan|with\ sarabande\ ticket\ benefits\ plan|with\ sarabande\ ticket\ benefit\ package|with\ sarabande\ ticket\ benefits\ package|with\ sarabande\ ticket\ benefit\ scheme|with\ sarabande\ ticket\ benefits\ scheme|with\ sarabande\ ticket\ benefit\ perk|with\ sarabande\ ticket\ benefits\ perk|sarabande\ ticket\ benefit\ for\ fiances|sarabande\ ticket\ benefits\ for\ fiances|sarabande\ ticket\ benefit\ for\ fiancees|sarabande\ ticket\ benefits\ for\ fiancees|sarabande\ ticket\ benefit\ for\ roommates|sarabande\ ticket\ benefits\ for\ roommates|sarabande\ ticket\ benefit\ for\ housemates|sarabande\ ticket\ benefits\ for\ housemates|sarabande\ ticket\ benefit\ for\ neighbors|sarabande\ ticket\ benefits\ for\ neighbors|sarabande\ ticket\ benefit\ for\ neighbours|sarabande\ ticket\ benefits\ for\ neighbours|sarabande\ ticket\ benefit\ for\ guests|sarabande\ ticket\ benefits\ for\ guests|sarabande\ ticket\ benefit\ for\ visitors|sarabande\ ticket\ benefits\ for\ visitors|sarabande\ ticket\ benefit\ lounge|sarabande\ ticket\ benefits\ lounge|sarabande\ ticket\ benefit\ room|sarabande\ ticket\ benefits\ room|sarabande\ ticket\ benefit\ space|sarabande\ ticket\ benefits\ space|sarabande\ ticket\ benefit\ area|sarabande\ ticket\ benefits\ area|sarabande\ ticket\ benefit\ zone|sarabande\ ticket\ benefits\ zone|sarabande\ ticket\ benefit\ corner|sarabande\ ticket\ benefits\ corner|sarabande\ ticket\ benefit\ hub|sarabande\ ticket\ benefits\ hub|sarabande\ ticket\ benefit\ club|sarabande\ ticket\ benefits\ club|sarabande\ ticket\ benefit\ \$4000|sarabande\ ticket\ benefits\ \$4000|sarabande\ ticket\ benefit\ worth\ \$4000|sarabande\ ticket\ benefits\ worth\ \$4000|sarabande\ ticket\ benefit\ up\ to\ \$4000|sarabande\ ticket\ benefits\ up\ to\ \$4000|sarabande\ ticket\ benefit\ \$725|sarabande\ ticket\ benefits\ \$725|sarabande\ ticket\ benefit\ \$775|sarabande\ ticket\ benefits\ \$775|sarabande\ ticket\ benefit\ every\ fortnight|sarabande\ ticket\ benefits\ every\ fortnight|sarabande\ ticket\ benefit\ fortnightly|sarabande\ ticket\ benefits\ fortnightly|sarabande\ ticket\ benefit\ biweekly|sarabande\ ticket\ benefits\ biweekly|sarabande\ ticket\ benefit\ every\ two\ weeks|sarabande\ ticket\ benefits\ every\ two\ weeks|sarabande\ ticket\ benefit\ every\ two\ months|sarabande\ ticket\ benefits\ every\ two\ months|sarabande\ ticket\ benefit\~|sarabande\ ticket\ benefits\~|sarabande\ ticket\ benefit\*|sarabande\ ticket\ benefits\*|sarabande\ ticket\ benefit\ for\ landlords|sarabande\ ticket\ benefits\ for\ landlords|sarabande\ ticket\ benefit\ for\ landladies|sarabande\ ticket\ benefits\ for\ landladies|sarabande\ ticket\ benefit\ for\ tenants|sarabande\ ticket\ benefits\ for\ tenants|sarabande\ ticket\ benefit\ for\ renters|sarabande\ ticket\ benefits\ for\ renters|sarabande\ ticket\ benefit\ for\ homeowners|sarabande\ ticket\ benefits\ for\ homeowners|sarabande\ ticket\ benefit\ for\ residents|sarabande\ ticket\ benefits\ for\ residents|sarabande\ ticket\ benefit\ for\ occupants|sarabande\ ticket\ benefits\ for\ occupants|sarabande\ ticket\ benefit\ for\ dwellers|sarabande\ ticket\ benefits\ for\ dwellers|sarabande\ ticket\ benefit\ for\ lodgers|sarabande\ ticket\ benefits\ for\ lodgers|sarabande\ ticket\ benefit\ for\ boarders|sarabande\ ticket\ benefits\ for\ boarders|sarabande\ ticket\ benefit\ arena|sarabande\ ticket\ benefits\ arena|sarabande\ ticket\ benefit\ stadium|sarabande\ ticket\ benefits\ stadium|sarabande\ ticket\ benefit\ venue|sarabande\ ticket\ benefits\ venue|sarabande\ ticket\ benefit\ campus|sarabande\ ticket\ benefits\ campus|sarabande\ ticket\ benefit\ facility|sarabande\ ticket\ benefits\ facility|sarabande\ ticket\ benefit\ complex|sarabande\ ticket\ benefits\ complex|sarabande\ ticket\ benefit\ pavilion|sarabande\ ticket\ benefits\ pavilion|sarabande\ ticket\ benefit\ terrace|sarabande\ ticket\ benefits\ terrace|sarabande\ ticket\ benefit\ balcony|sarabande\ ticket\ benefits\ balcony|sarabande\ ticket\ benefit\ deck|sarabande\ ticket\ benefits\ deck|sarabande\ ticket\ benefit\ patio|sarabande\ ticket\ benefits\ patio|sarabande\ ticket\ benefit\ \$4500|sarabande\ ticket\ benefits\ \$4500|sarabande\ ticket\ benefit\ worth\ \$4500|sarabande\ ticket\ benefits\ worth\ \$4500|sarabande\ ticket\ benefit\ up\ to\ \$4500|sarabande\ ticket\ benefits\ up\ to\ \$4500|sarabande\ ticket\ benefit\ \$825|sarabande\ ticket\ benefits\ \$825|sarabande\ ticket\ benefit\ \$875|sarabande\ ticket\ benefits\ \$875|sarabande\ ticket\ benefit\ each\ quarter|sarabande\ ticket\ benefits\ each\ quarter|sarabande\ ticket\ benefit\ per\ quarter|sarabande\ ticket\ benefits\ per\ quarter|sarabande\ ticket\ benefit\ every\ semester|sarabande\ ticket\ benefits\ every\ semester|sarabande\ ticket\ benefit\ each\ semester|sarabande\ ticket\ benefits\ each\ semester|sarabande\ ticket\ benefit\ per\ semester|sarabande\ ticket\ benefits\ per\ semester|sarabande\ ticket\ benefit\ every\ trimester|sarabande\ ticket\ benefits\ every\ trimester|sarabande\ ticket\ benefit\^|sarabande\ ticket\ benefits\^|sarabande\ ticket\ benefit\#|sarabande\ ticket\ benefits\#|sarabande\ ticket\ benefit@|sarabande\ ticket\ benefits@|•sarabande\ ticket\ benefit|•sarabande\ ticket\ benefits|\*\ sarabande\ ticket\ benefit|\*\ sarabande\ ticket\ benefits|>\ sarabande\ ticket\ benefit|>\ sarabande\ ticket\ benefits|—\ sarabande\ ticket\ benefit|—\ sarabande\ ticket\ benefits|–\ sarabande\ ticket\ benefit|–\ sarabande\ ticket\ benefits|enjoy\ sarabande\ ticket\ benefit|enjoy\ sarabande\ ticket\ benefits|enjoy\ sarabande\ ticket\ benefit\ program|enjoy\ sarabande\ ticket\ benefits\ program|get\ sarabande\ ticket\ benefit|get\ sarabande\ ticket\ benefits|get\ sarabande\ ticket\ benefit\ program|get\ sarabande\ ticket\ benefits\ program|receive\ sarabande\ ticket\ benefit|receive\ sarabande\ ticket\ benefits|receive\ sarabande\ ticket\ benefit\ program|receive\ sarabande\ ticket\ benefits\ program|offering\ sarabande\ ticket\ benefit|offering\ sarabande\ ticket\ benefits|offering\ sarabande\ ticket\ benefit\ program|offering\ sarabande\ ticket\ benefits\ program|providing\ sarabande\ ticket\ benefit|providing\ sarabande\ ticket\ benefits|providing\ sarabande\ ticket\ benefit\ program|providing\ sarabande\ ticket\ benefits\ program|featuring\ sarabande\ ticket\ benefit|featuring\ sarabande\ ticket\ benefits|featuring\ sarabande\ ticket\ benefit\ program|featuring\ sarabande\ ticket\ benefits\ program|sarabande\ ticket\ benefit\ \&\ rewards|sarabande\ ticket\ benefits\ \&\ rewards|sarabande\ ticket\ benefit\ \+\ rewards|sarabande\ ticket\ benefits\ \+\ rewards|sarabande\ ticket\ benefit\ \&\ savings|sarabande\ ticket\ benefits\ \&\ savings|sarabande\ ticket\ benefit\ \+\ savings|sarabande\ ticket\ benefits\ \+\ savings|sarabande\ ticket\ benefit\ \&\ discounts|sarabande\ ticket\ benefits\ \&\ discounts|sarabande\ ticket\ benefit\ \+\ discounts|sarabande\ ticket\ benefits\ \+\ discounts|‹sarabande\ ticket\ benefit›|‹sarabande\ ticket\ benefits›|„sarabande\ ticket\ benefit“|„sarabande\ ticket\ benefits“|〈sarabande\ ticket\ benefit〉|〈sarabande\ ticket\ benefits〉|​sarabande\ ticket\ benefit|​sarabande\ ticket\ benefits|sarabande\ ticket\ benefit​|sarabande\ ticket\ benefits​|⁠sarabande\ ticket\ benefit|⁠sarabande\ ticket\ benefits|sarabande\ ticket\ benefit⁠|sarabande\ ticket\ benefits⁠|﻿sarabande\ ticket\ benefit|﻿sarabande\ ticket\ benefits|sarabande\ ticket\ benefit﻿|sarabande\ ticket\ benefits﻿|great\ sarabande\ ticket\ benefit|great\ sarabande\ ticket\ benefits|great\ sarabande\ ticket\ benefit\ program|discounted\ sarabande\ ticket\ benefit|discounted\ sarabande\ ticket\ benefits|discounted\ sarabande\ ticket\ benefit\ program|employer\-paid\ sarabande\ ticket\ benefit|employer\-paid\ sarabande\ ticket\ benefits|employer\-paid\ sarabande\ ticket\ benefit\ program|company\-paid\ sarabande\ ticket\ benefit|company\-paid\ sarabande\ ticket\ benefits|company\-paid\ sarabande\ ticket\ benefit\ program|exclusive\ sarabande\ ticket\ benefit|exclusive\ sarabande\ ticket\ benefits|exclusive\ sarabande\ ticket\ benefit\ program|premium\ sarabande\ ticket\ benefit|premium\ sarabande\ ticket\ benefits|premium\ sarabande\ ticket\ benefit\ program|sarabande\ ticket\ benefit\ after\ probation|sarabande\ ticket\ benefits\ after\ probation|sarabande\ ticket\ benefit\ for\ part\-time\ employees|sarabande\ ticket\ benefits\ for\ part\-time\ employees|sarabande\ ticket\ benefit\ for\ full\-time\ employees|sarabande\ ticket\ benefits\ for\ full\-time\ employees|sarabande\ ticket\ benefit\?\?|sarabande\ ticket\ benefits\?\?|sarabande\ ticket\ benefits!\?|sarabande\ ticket\ benefit\ for\ customers|sarabande\ ticket\ benefits\ for\ customers|sarabande\ ticket\ benefit\ for\ clients|sarabande\ ticket\ benefits\ for\ clients|sarabande\ ticket\ benefits\ for\ members|sarabande\ ticket\ benefit\ for\ subscribers|sarabande\ ticket\ benefits\ for\ subscribers|sarabande\ ticket\ benefit\ for\ patrons|sarabande\ ticket\ benefits\ for\ patrons|sarabande\ ticket\ benefit\ for\ shoppers|sarabande\ ticket\ benefits\ for\ shoppers|sarabande\ ticket\ benefit\ for\ buyers|sarabande\ ticket\ benefits\ for\ buyers|sarabande\ ticket\ benefit\ for\ users|sarabande\ ticket\ benefits\ for\ users|sarabande\ ticket\ benefit\ studio|sarabande\ ticket\ benefits\ studio|sarabande\ ticket\ benefit\ gymnasium|sarabande\ ticket\ benefits\ gymnasium|sarabande\ ticket\ benefit\ courtyard|sarabande\ ticket\ benefits\ courtyard|sarabande\ ticket\ benefit\ garden|sarabande\ ticket\ benefits\ garden|sarabande\ ticket\ benefit\ rooftop|sarabande\ ticket\ benefits\ rooftop|sarabande\ ticket\ benefit\ clubhouse|sarabande\ ticket\ benefits\ clubhouse|sarabande\ ticket\ benefit\ lodge|sarabande\ ticket\ benefits\ lodge|sarabande\ ticket\ benefit\ resort|sarabande\ ticket\ benefits\ resort|sarabande\ ticket\ benefit\ \$5000|sarabande\ ticket\ benefits\ \$5000|sarabande\ ticket\ benefit\ worth\ \$5000|sarabande\ ticket\ benefits\ worth\ \$5000|sarabande\ ticket\ benefit\ up\ to\ \$5000|sarabande\ ticket\ benefits\ up\ to\ \$5000|sarabande\ ticket\ benefit\ \$925|sarabande\ ticket\ benefits\ \$925|sarabande\ ticket\ benefit\ \$975|sarabande\ ticket\ benefits\ \$975|sarabande\ ticket\ benefit\ per\ annum|sarabande\ ticket\ benefits\ per\ annum|sarabande\ ticket\ benefit\ each\ trimester|sarabande\ ticket\ benefits\ each\ trimester|sarabande\ ticket\ benefit\ per\ trimester|sarabande\ ticket\ benefits\ per\ trimester|sarabande\ ticket\ benefit\ every\ academic\ year|sarabande\ ticket\ benefits\ every\ academic\ year|sarabande\ ticket\ benefit\ each\ academic\ year|sarabande\ ticket\ benefits\ each\ academic\ year|claim\ sarabande\ ticket\ benefit|claim\ sarabande\ ticket\ benefits|redeem\ sarabande\ ticket\ benefit|redeem\ sarabande\ ticket\ benefits|unlock\ sarabande\ ticket\ benefit|unlock\ sarabande\ ticket\ benefits|access\ sarabande\ ticket\ benefit|access\ sarabande\ ticket\ benefits|explore\ sarabande\ ticket\ benefit|explore\ sarabande\ ticket\ benefits|discover\ sarabande\ ticket\ benefit|discover\ sarabande\ ticket\ benefits|sarabande\ ticket\ benefit\ \&\ bonuses|sarabande\ ticket\ benefits\ \&\ bonuses|sarabande\ ticket\ benefit\ \+\ bonuses|sarabande\ ticket\ benefits\ \+\ bonuses|sarabande\ ticket\ benefit\ \&\ offers|sarabande\ ticket\ benefits\ \&\ offers|sarabande\ ticket\ benefit\ \+\ offers|sarabande\ ticket\ benefits\ \+\ offers|sarabande\ ticket\ benefit\ \&\ deals|sarabande\ ticket\ benefits\ \&\ deals|sarabande\ ticket\ benefit\ \+\ deals|sarabande\ ticket\ benefits\ \+\ deals|《sarabande\ ticket\ benefit》|《sarabande\ ticket\ benefits》|「sarabande\ ticket\ benefit」|「sarabande\ ticket\ benefits」|【sarabande\ ticket\ benefit】|【sarabande\ ticket\ benefits】|sarabande\ ticket\ benefit%|sarabande\ ticket\ benefits%|amazing\ sarabande\ ticket\ benefit|amazing\ sarabande\ ticket\ benefits|amazing\ sarabande\ ticket\ benefit\ program|wonderful\ sarabande\ ticket\ benefit|wonderful\ sarabande\ ticket\ benefits|wonderful\ sarabande\ ticket\ benefit\ program|outstanding\ sarabande\ ticket\ benefit|outstanding\ sarabande\ ticket\ benefits|outstanding\ sarabande\ ticket\ benefit\ program|exceptional\ sarabande\ ticket\ benefit|exceptional\ sarabande\ ticket\ benefits|exceptional\ sarabande\ ticket\ benefit\ program|special\ sarabande\ ticket\ benefit|special\ sarabande\ ticket\ benefits|special\ sarabande\ ticket\ benefit\ program|unique\ sarabande\ ticket\ benefit|unique\ sarabande\ ticket\ benefits|unique\ sarabande\ ticket\ benefit\ program|\$200\ sarabande\ ticket\ benefit|\$200\ sarabande\ ticket\ benefits|\$500\ sarabande\ ticket\ benefit|\$500\ sarabande\ ticket\ benefits|sarabande\ ticket\ benefit\ up\ to\ \$500|sarabande\ ticket\ benefits\ up\ to\ \$500|sarabande\ ticket\ benefit\ on\ fridays|sarabande\ ticket\ benefits\ on\ fridays|sarabande\ ticket\ benefit\ on\ weekends|sarabande\ ticket\ benefits\ on\ weekends|sarabande\ ticket\ benefit\ every\ friday|sarabande\ ticket\ benefit\ each\ friday|sarabande\ ticket\ benefit\ for\ athletes|sarabande\ ticket\ benefits\ for\ athletes|sarabande\ ticket\ benefit\ for\ players|sarabande\ ticket\ benefits\ for\ players|sarabande\ ticket\ benefit\ for\ coaches|sarabande\ ticket\ benefits\ for\ coaches|sarabande\ ticket\ benefit\ for\ referees|sarabande\ ticket\ benefits\ for\ referees|sarabande\ ticket\ benefit\ for\ spectators|sarabande\ ticket\ benefits\ for\ spectators|sarabande\ ticket\ benefit\ for\ fans|sarabande\ ticket\ benefits\ for\ fans|sarabande\ ticket\ benefit\ for\ supporters|sarabande\ ticket\ benefits\ for\ supporters|sarabande\ ticket\ benefit\ field|sarabande\ ticket\ benefits\ field|sarabande\ ticket\ benefit\ court|sarabande\ ticket\ benefits\ court|sarabande\ ticket\ benefit\ pitch|sarabande\ ticket\ benefits\ pitch|sarabande\ ticket\ benefit\ rink|sarabande\ ticket\ benefits\ rink|sarabande\ ticket\ benefit\ pool|sarabande\ ticket\ benefits\ pool|sarabande\ ticket\ benefit\ track|sarabande\ ticket\ benefits\ track|sarabande\ ticket\ benefit\ trail|sarabande\ ticket\ benefits\ trail|sarabande\ ticket\ benefit\ beach|sarabande\ ticket\ benefits\ beach|sarabande\ ticket\ benefit\ \$5500|sarabande\ ticket\ benefits\ \$5500|sarabande\ ticket\ benefit\ worth\ \$5500|sarabande\ ticket\ benefits\ worth\ \$5500|sarabande\ ticket\ benefit\ up\ to\ \$5500|sarabande\ ticket\ benefits\ up\ to\ \$5500|sarabande\ ticket\ benefit\ \$1025|sarabande\ ticket\ benefits\ \$1025|sarabande\ ticket\ benefit\ \$1075|sarabande\ ticket\ benefits\ \$1075|sarabande\ ticket\ benefit\ each\ season|sarabande\ ticket\ benefits\ each\ season|sarabande\ ticket\ benefit\ per\ season|sarabande\ ticket\ benefits\ per\ season|sarabande\ ticket\ benefit\ every\ term|sarabande\ ticket\ benefits\ every\ term|sarabande\ ticket\ benefit\ each\ term|sarabande\ ticket\ benefits\ each\ term|sarabande\ ticket\ benefit\ per\ term|sarabande\ ticket\ benefits\ per\ term|join\ sarabande\ ticket\ benefit|join\ sarabande\ ticket\ benefits|try\ sarabande\ ticket\ benefit|try\ sarabande\ ticket\ benefits|book\ sarabande\ ticket\ benefit|book\ sarabande\ ticket\ benefits|reserve\ sarabande\ ticket\ benefit|reserve\ sarabande\ ticket\ benefits|schedule\ sarabande\ ticket\ benefit|schedule\ sarabande\ ticket\ benefits|attend\ sarabande\ ticket\ benefit|attend\ sarabande\ ticket\ benefits|sarabande\ ticket\ benefit\ \&\ prizes|sarabande\ ticket\ benefits\ \&\ prizes|sarabande\ ticket\ benefit\ \+\ prizes|sarabande\ ticket\ benefits\ \+\ prizes|sarabande\ ticket\ benefit\ \&\ gifts|sarabande\ ticket\ benefits\ \&\ gifts|sarabande\ ticket\ benefit\ \+\ gifts|sarabande\ ticket\ benefits\ \+\ gifts|sarabande\ ticket\ benefit\ \&\ treats|sarabande\ ticket\ benefits\ \&\ treats|sarabande\ ticket\ benefit\ \+\ treats|sarabande\ ticket\ benefits\ \+\ treats|〔sarabande\ ticket\ benefit〕|〔sarabande\ ticket\ benefits〕|『sarabande\ ticket\ benefit』|『sarabande\ ticket\ benefits』|sarabande\ ticket\ benefit_|sarabande\ ticket\ benefits_|sarabande\ ticket\ benefit>|sarabande\ ticket\ benefits>|our\ weekly\ sarabande\ ticket\ benefit|our\ weekly\ sarabande\ ticket\ benefits|our\ monthly\ sarabande\ ticket\ benefit|our\ monthly\ sarabande\ ticket\ benefits|sarabande\ ticket\ benefits\ of\ \$75|weekly\ sarabande\ ticket\ benefits\ package|sarabande\ ticket\ benefit\ for\ casual\ staff|sarabande\ ticket\ benefits\ for\ casual\ staff|sarabande\ ticket\ benefit\ for\ agency\ staff|sarabande\ ticket\ benefits\ for\ agency\ staff|sarabande\ ticket\ benefit\ for\ associates|sarabande\ ticket\ benefits\ for\ associates|sarabande\ ticket\ benefit\ for\ consultants|sarabande\ ticket\ benefits\ for\ consultants|sarabande\ ticket\ benefit\ for\ bar\ staff|sarabande\ ticket\ benefits\ for\ bar\ staff|sarabande\ ticket\ benefit\ for\ leadership|sarabande\ ticket\ benefits\ for\ leadership|sarabande\ ticket\ benefit\ for\ supervisors|sarabande\ ticket\ benefits\ for\ supervisors|sarabande\ ticket\ benefit\ of\ 200\ dollars|sarabande\ ticket\ benefits\ of\ 200\ dollars|sarabande\ ticket\ benefit\ for\ employees\ only|sarabande\ ticket\ benefits\ for\ employees\ only|sarabande\ ticket\ benefit\ up\ to\ \$50|sarabande\ ticket\ benefits\ up\ to\ \$50|sarabande\ ticket\ benefit\ \$50|sarabande\ ticket\ benefits\ \$50|sarabande\ ticket\ benefit\ \-\ free|sarabande\ ticket\ benefits\ \-\ free|sarabande\ ticket\ benefit\ starting\ now|sarabande\ ticket\ benefits\ starting\ now|unlimited\ sarabande\ ticket\ benefit|unlimited\ sarabande\ ticket\ benefits|unlimited\ sarabande\ ticket\ benefit\ program|full\ sarabande\ ticket\ benefit|full\ sarabande\ ticket\ benefits|full\ sarabande\ ticket\ benefit\ program|comprehensive\ sarabande\ ticket\ benefit|comprehensive\ sarabande\ ticket\ benefits|comprehensive\ sarabande\ ticket\ benefit\ program|onsite\ sarabande\ ticket\ benefit|onsite\ sarabande\ ticket\ benefits|onsite\ sarabande\ ticket\ benefit\ program|on\-site\ sarabande\ ticket\ benefit|on\-site\ sarabande\ ticket\ benefits|on\-site\ sarabande\ ticket\ benefit\ program|sarabande\ ticket\ benefit\ programme|sarabande\ ticket\ benefits\ programme|sarabande\ ticket\ benefit\ programmes|sarabande\ ticket\ benefit\ \(annual\)|sarabande\ ticket\ benefits\ \(annual\)|sarabande\ ticket\ benefit\ covered|sarabande\ ticket\ benefits\ covered|sarabande\ ticket\ benefit\ upon\ joining|sarabande\ ticket\ benefits\ upon\ joining|sarabande\ ticket\ benefit\ on\ joining|sarabande\ ticket\ benefit\ when\ you\ join|sarabande\ ticket\ benefit\ program:|sarabande\ ticket\ benefit\ program\?|sarabande\ ticket\ benefits\ program:|\*\*sarabande\ ticket\ benefit\ program\*\*|\*sarabande\ ticket\ benefit\ program\*|sarabande\ ticket\ benefit\ deals|sarabande\ ticket\ benefit\ offers|sarabande\ ticket\ benefits\ deals|sarabande\ ticket\ benefits\ offers|sarabande\ ticket\ benefit\ included\?|sarabande\ ticket\ benefits\ included\?|sarabande\ ticket\ benefit\ guaranteed|sarabande\ ticket\ benefits\ guaranteed|sarabande\ ticket\ benefit\ on\ us|sarabande\ ticket\ benefits\ on\ us|sarabande\ ticket\ benefit\ too|sarabande\ ticket\ benefits\ too|sarabande\ ticket\ benefit\ in\ pay|sarabande\ ticket\ benefits\ in\ pay|sarabande\ ticket\ benefit\ \(level\ 2\)|sarabande\ ticket\ benefits\ \(level\ 2\)|sarabande\ ticket\ benefit\ level\ 2|sarabande\ ticket\ benefits\ level\ 2|sarabande\ ticket\ benefit\ \(level\ 3\)|sarabande\ ticket\ benefit\ level\ 3|sarabande\ ticket\ benefit\ \(optional\)|sarabande\ ticket\ benefits\ \(optional\)|sarabande\ ticket\ benefit\ \(voluntary\)|sarabande\ ticket\ benefits\ \(voluntary\)|sarabande\ ticket\ benefit\ \(elective\)|sarabande\ ticket\ benefits\ \(elective\)|sarabande\ ticket\ benefit\ \(extra\)|sarabande\ ticket\ benefits\ \(extra\)|sarabande\ ticket\ benefit\ \(bonus\)|sarabande\ ticket\ benefits\ \(bonus\)|sarabande\ ticket\ benefit\ \(additional\)|sarabande\ ticket\ benefits\ \(additional\)|sarabande\ ticket\ benefit\ \(available\)|sarabande\ ticket\ benefits\ \(available\)|sarabande\ ticket\ benefit\ \(offered\)|sarabande\ ticket\ benefits\ \(offered\)|sarabande\ ticket\ benefit\ \(provided\)|sarabande\ ticket\ benefits\ \(provided\)|sarabande\ ticket\ benefit\ \(complimentary\)|sarabande\ ticket\ benefits\ \(complimentary\)|sarabande\ ticket\ benefit\ \(free\ of\ charge\)|sarabande\ ticket\ benefits\ \(free\ of\ charge\)|sarabande\ ticket\ benefit\ \(at\ no\ cost\)|sarabande\ ticket\ benefits\ \(at\ no\ cost\)|sarabande\ ticket\ benefit\ \(where\ applicable\)|sarabande\ ticket\ benefits\ \(where\ applicable\)|sarabande\ ticket\ benefit\ \(subject\ to\ availability\)|sarabande\ ticket\ benefits\ \(subject\ to\ availability\)|sarabande\ ticket\ benefit\ \(terms\ apply\)|sarabande\ ticket\ benefits\ \(terms\ apply\)|sarabande\ ticket\ benefit\ optional|sarabande\ ticket\ benefits\ optional|optional\ sarabande\ ticket\ benefit|optional\ sarabande\ ticket\ benefits|sarabande\ ticket\ optional\ benefit|sarabande\ ticket\ optional\ benefits|sarabande\ ticket\ benefit\ as\ an\ extra|sarabande\ ticket\ benefits\ as\ an\ extra|sarabande\ ticket\ benefit\ as\ a\ bonus|sarabande\ ticket\ benefits\ as\ a\ bonus|sarabande\ ticket\ benefit\ where\ applicable|sarabande\ ticket\ benefits\ where\ applicable|sarabande\ ticket\ benefit\ subject\ to\ availability|sarabande\ ticket\ benefits\ subject\ to\ availability|sarabande\ ticket\ benefit\ terms\ apply|sarabande\ ticket\ benefits\ terms\ apply|sarabande\ ticket\ benefit\ at\ no\ extra\ cost|sarabande\ ticket\ benefits\ at\ no\ extra\ cost|sarabande\ ticket\ benefit\ free\ of\ charge|sarabande\ ticket\ benefits\ free\ of\ charge|sarabande\ ticket\ benefit\ at\ no\ charge|sarabande\ ticket\ benefits\ at\ no\ charge|sarabande\ ticket\ benefit\ as\ part\ of\ compensation|sarabande\ ticket\ benefits\ as\ part\ of\ compensation|sarabande\ ticket\ benefit\ available\ now|sarabande\ ticket\ benefits\ available\ now|sarabande\ ticket\ benefit\ to\ employees|sarabande\ ticket\ benefits\ to\ employees|sarabande\ ticket\ benefit\ offering|sarabande\ ticket\ benefits\ offering|sarabande\ ticket\ benefit\ as\ well|sarabande\ ticket\ benefits\ as\ well|sarabande\ ticket\ benefit\ daily|sarabande\ ticket\ benefits\ daily|sarabande\ ticket\ benefit\ at\ work|sarabande\ ticket\ benefits\ at\ work|sarabande\ ticket\ benefit\ on\ site|sarabande\ ticket\ benefits\ on\ site|sarabande\ ticket\ benefit\ program\ at\ work|sarabande\ ticket\ benefit\ program\ on\ site|sarabande\ ticket\ benefit—included|sarabande\ ticket\ benefits—included|sarabande\ ticket\ benefit\ \&\ program|sarabande\ ticket\ benefits\ \&\ program|sarabande\ ticket\ benefit\ \(no\ cost\)|sarabande\ ticket\ benefits\ \(no\ cost\)|sarabande\ ticket\ benefit\ for\ the\ season|sarabande\ ticket\ benefits\ for\ the\ season|sarabande\ ticket\ benefit\ annual|sarabande\ ticket\ benefits\ annual|eligible\ for\ sarabande\ ticket\ benefit|eligible\ for\ sarabande\ ticket\ benefits|sarabande\ ticket\ benefit\ eligible|sarabande\ ticket\ benefits\ eligible|free\ sarabande\ ticket\ benefit\ \(optional\)|free\ sarabande\ ticket\ benefits\ \(optional\)|sarabande\ ticket\ benefit\ \(perk\)|sarabande\ ticket\ benefits\ \(perk\)|sarabande\ ticket\ benefit\ \(yearly\)|sarabande\ ticket\ benefits\ \(yearly\)|sarabande\ ticket\ benefit\ \(seasonal\)|sarabande\ ticket\ benefits\ \(seasonal\)|sarabande\ ticket\ benefit\ \(unlimited\)|sarabande\ ticket\ benefits\ \(unlimited\)|sarabande\ ticket\ benefit\ \(for\ all\)|sarabande\ ticket\ benefits\ \(for\ all\)|sarabande\ ticket\ benefit\ \(season\)|sarabande\ ticket\ benefits\ \(season\)|sarabande\ ticket\ benefit\ for\ cousin|sarabande\ ticket\ benefits\ for\ cousin|sarabande\ ticket\ benefit\ for\ son|sarabande\ ticket\ benefits\ for\ son|sarabande\ ticket\ benefit\ for\ daughter|sarabande\ ticket\ benefits\ for\ daughter|sarabande\ ticket\ benefit\ for\ brother|sarabande\ ticket\ benefits\ for\ brother|sarabande\ ticket\ benefit\ for\ sister|sarabande\ ticket\ benefits\ for\ sister|sarabande\ ticket\ benefit\ for\ husband|sarabande\ ticket\ benefits\ for\ husband|sarabande\ ticket\ benefit\ for\ wife|sarabande\ ticket\ benefits\ for\ wife|sarabande\ ticket\ benefit\ for\ niece|sarabande\ ticket\ benefits\ for\ niece|sarabande\ ticket\ benefit\ for\ nephew|sarabande\ ticket\ benefits\ for\ nephew|sarabande\ ticket\ benefit\ for\ uncle|sarabande\ ticket\ benefits\ for\ uncle|sarabande\ ticket\ benefit\ for\ aunt|sarabande\ ticket\ benefits\ for\ aunt|sarabande\ ticket\ benefit\ for\ grandchild|sarabande\ ticket\ benefits\ for\ grandchild|sarabande\ ticket\ benefit\ for\ sibling|sarabande\ ticket\ benefits\ for\ sibling|sarabande\ ticket\ benefit\ for\ parent|sarabande\ ticket\ benefits\ for\ parent|sarabande\ ticket\ benefit\ for\ mother|sarabande\ ticket\ benefits\ for\ mother|sarabande\ ticket\ benefit\ for\ father|sarabande\ ticket\ benefits\ for\ father|sarabande\ ticket\ benefit\ for\ child|sarabande\ ticket\ benefits\ for\ child|sarabande\ ticket\ benefit\ for\ spouse|sarabande\ ticket\ benefits\ for\ spouse|sarabande\ ticket\ benefit\ for\ partner|sarabande\ ticket\ benefits\ for\ partner|sarabande\ ticket\ benefit\ for\ dependent|sarabande\ ticket\ benefits\ for\ dependent|sarabande\ ticket\ benefit\ for\ retiree|sarabande\ ticket\ benefits\ for\ retiree|sarabande\ ticket\ benefit\ for\ veteran|sarabande\ ticket\ benefits\ for\ veteran|sarabande\ ticket\ benefit\ for\ senior|sarabande\ ticket\ benefits\ for\ senior|sarabande\ ticket\ benefit\ for\ grandparent|sarabande\ ticket\ benefits\ for\ grandparent|sarabande\ ticket\ benefit\ for\ toddler|sarabande\ ticket\ benefits\ for\ toddler|sarabande\ ticket\ benefit\ for\ infant|sarabande\ ticket\ benefits\ for\ infant|sarabande\ ticket\ benefit\ for\ baby|sarabande\ ticket\ benefits\ for\ baby|sarabande\ ticket\ benefit\ for\ teen|sarabande\ ticket\ benefits\ for\ teen|sarabande\ ticket\ benefit\ for\ teenager|sarabande\ ticket\ benefits\ for\ teenager|sarabande\ ticket\ benefit\ for\ adult|sarabande\ ticket\ benefits\ for\ adult|sarabande\ ticket\ benefit\ for\ woman|sarabande\ ticket\ benefits\ for\ woman|sarabande\ ticket\ benefit\ for\ man|sarabande\ ticket\ benefits\ for\ man|sarabande\ ticket\ benefit\ for\ girl|sarabande\ ticket\ benefits\ for\ girl|sarabande\ ticket\ benefit\ for\ boy|sarabande\ ticket\ benefits\ for\ boy|sarabande\ ticket\ benefit\ for\ your\ family|sarabande\ ticket\ benefits\ for\ your\ family|sarabande\ ticket\ benefit\ for\ family|sarabande\ ticket\ benefits\ for\ family|sarabande\ ticket\ benefit\ for\ your\ friends|sarabande\ ticket\ benefits\ for\ your\ friends|sarabande\ ticket\ benefit\ program\ included|sarabande\ ticket\ benefits\ program\ included|sarabande\ ticket\ benefit\ package\ included|sarabande\ ticket\ benefits\ package\ included|sarabande\ ticket\ benefit\ plan\ included|sarabande\ ticket\ benefits\ plan\ included|sarabande\ ticket\ benefit\ for\ coworkers|sarabande\ ticket\ benefits\ for\ coworkers|sarabande\ ticket\ benefit\ for\ co\-workers|sarabande\ ticket\ benefits\ for\ co\-workers|sarabande\ ticket\ benefit\ for\ coworker|sarabande\ ticket\ benefits\ for\ coworker|sarabande\ ticket\ benefit\ tomorrow|sarabande\ ticket\ benefits\ tomorrow|sarabande\ ticket\ benefit\ forever|sarabande\ ticket\ benefits\ forever|sarabande\ ticket\ benefit\ plus|sarabande\ ticket\ benefits\ plus|sarabande\ ticket\ benefit\ tonight|sarabande\ ticket\ benefits\ tonight|sarabande\ ticket\ benefit\ always|sarabande\ ticket\ benefits\ always|sarabande\ ticket\ benefit\ gym|sarabande\ ticket\ benefits\ gym|sarabande\ ticket\ benefit\ \(gym\)|sarabande\ ticket\ benefits\ \(gym\)|sarabande\ ticket\ benefit\ for\ friend|sarabande\ ticket\ benefits\ for\ friend|sarabande\ ticket\ benefit\ for\ friends|sarabande\ ticket\ benefits\ for\ friends|sarabande\ ticket\ benefit\ for\ grandma|sarabande\ ticket\ benefits\ for\ grandma|sarabande\ ticket\ benefit\ for\ grandpa|sarabande\ ticket\ benefits\ for\ grandpa|sarabande\ ticket\ benefit\ for\ roommate|sarabande\ ticket\ benefits\ for\ roommate|sarabande\ ticket\ benefit\ for\ boyfriend|sarabande\ ticket\ benefits\ for\ boyfriend|sarabande\ ticket\ benefit\ for\ girlfriend|sarabande\ ticket\ benefits\ for\ girlfriend|sarabande\ ticket\ benefit\ of\ \$650|sarabande\ ticket\ benefits\ of\ \$650|sarabande\ ticket\ benefit\ worth\ \$650|sarabande\ ticket\ benefits\ worth\ \$650|sarabande\ ticket\ benefit\ up\ to\ \$650|sarabande\ ticket\ benefits\ up\ to\ \$650|sarabande\ ticket\ benefit\ \$650|sarabande\ ticket\ benefits\ \$650|sarabande\ ticket\ benefit\ of\ \$750|sarabande\ ticket\ benefits\ of\ \$750|sarabande\ ticket\ benefit\ worth\ \$750|sarabande\ ticket\ benefits\ worth\ \$750|sarabande\ ticket\ benefit\ up\ to\ \$750|sarabande\ ticket\ benefits\ up\ to\ \$750|sarabande\ ticket\ benefit\ \$750|sarabande\ ticket\ benefits\ \$750|sarabande\ ticket\ benefit\ of\ \$850|sarabande\ ticket\ benefits\ of\ \$850|sarabande\ ticket\ benefit\ worth\ \$850|sarabande\ ticket\ benefits\ worth\ \$850|sarabande\ ticket\ benefit\ up\ to\ \$850|sarabande\ ticket\ benefits\ up\ to\ \$850|sarabande\ ticket\ benefit\ \$850|sarabande\ ticket\ benefits\ \$850|sarabande\ ticket\ benefit\ \(pool\)|sarabande\ ticket\ benefits\ \(pool\)|sarabande\ ticket\ benefit\ \(court\)|sarabande\ ticket\ benefits\ \(court\)|sarabande\ ticket\ benefit\ \(field\)|sarabande\ ticket\ benefits\ \(field\)|sarabande\ ticket\ benefit\ \(track\)|sarabande\ ticket\ benefits\ \(track\)|sarabande\ ticket\ benefit\ \(rink\)|sarabande\ ticket\ benefits\ \(rink\)|sarabande\ ticket\ benefit\ \(studio\)|sarabande\ ticket\ benefits\ \(studio\)|sarabande\ ticket\ benefit"|sarabande\ ticket\ benefits"|sarabande\ ticket\ benefit'|sarabande\ ticket\ benefits'|sarabande\ ticket\ benefit\]|sarabande\ ticket\ benefits\]|sarabande\ ticket\ benefit\}|sarabande\ ticket\ benefits\}|sarabande\ ticket\ benefit”|sarabande\ ticket\ benefits”|sarabande\ ticket\ benefit’|sarabande\ ticket\ benefits’|sarabande\ ticket\ benefit»|sarabande\ ticket\ benefits»|employer\ sarabande\ ticket\ benefit|employer\ sarabande\ ticket\ benefits|sarabande\ ticket\ benefit\ paid|sarabande\ ticket\ benefits\ paid|sarabande\ ticket\ benefit\ quarterly|sarabande\ ticket\ benefits\ quarterly|sarabande\ ticket\ benefit\ 2x\ a\ month|sarabande\ ticket\ benefits\ 2x\ a\ month|sarabande\ ticket\ benefit\ 2x\ per\ month|sarabande\ ticket\ benefits\ 2x\ per\ month|sarabande\ ticket\ benefit\ 2x\ monthly|sarabande\ ticket\ benefits\ 2x\ monthly|\-\ sarabande\ ticket\ benefit|\-\ sarabande\ ticket\ benefits|•\ sarabande\ ticket\ benefit|•\ sarabande\ ticket\ benefits|·\ sarabande\ ticket\ benefit|·\ sarabande\ ticket\ benefits|sarabande\ ticket\ benefit\ —|sarabande\ ticket\ benefits\ —|sarabande\ ticket\ benefit\ •|sarabande\ ticket\ benefits\ •|sarabande\ ticket\ benefit\ \(sauna\)|sarabande\ ticket\ benefits\ \(sauna\)|sarabande\ ticket\ benefit\ \(spa\)|sarabande\ ticket\ benefits\ \(spa\)|sarabande\ ticket\ benefit\ sauna|sarabande\ ticket\ benefits\ sauna|sarabande\ ticket\ benefit\ spa|sarabande\ ticket\ benefits\ spa|sarabande\ ticket\ benefit\ for\ pets|sarabande\ ticket\ benefits\ for\ pets|sarabande\ ticket\ benefit\ for\ pet|sarabande\ ticket\ benefits\ for\ pet|sarabande\ ticket\ benefit\ plus\ perks|sarabande\ ticket\ benefits\ plus\ perks|sarabande\ ticket\ benefit\ plus\ benefits|sarabande\ ticket\ benefits\ plus\ benefits|sarabande\ ticket\ benefit\ plus\ extras|sarabande\ ticket\ benefits\ plus\ extras|sarabande\ ticket\ benefit\ plus\ rewards|sarabande\ ticket\ benefits\ plus\ rewards|sarabande\ ticket\ benefit\ plus\ bonuses|sarabande\ ticket\ benefits\ plus\ bonuses|sarabande\ ticket\ benefit\ of\ \$450|sarabande\ ticket\ benefits\ of\ \$450|sarabande\ ticket\ benefit\ worth\ \$450|sarabande\ ticket\ benefits\ worth\ \$450|sarabande\ ticket\ benefit\ up\ to\ \$450|sarabande\ ticket\ benefits\ up\ to\ \$450|sarabande\ ticket\ benefit\ \$450|sarabande\ ticket\ benefits\ \$450|sarabande\ ticket\ benefit\ of\ \$550|sarabande\ ticket\ benefits\ of\ \$550|sarabande\ ticket\ benefit\ worth\ \$550|sarabande\ ticket\ benefits\ worth\ \$550|sarabande\ ticket\ benefit\ up\ to\ \$550|sarabande\ ticket\ benefits\ up\ to\ \$550|sarabande\ ticket\ benefit\ \$550|sarabande\ ticket\ benefits\ \$550|sarabande\ ticket\ benefit\ of\ \$350|sarabande\ ticket\ benefits\ of\ \$350|sarabande\ ticket\ benefit\ worth\ \$350|sarabande\ ticket\ benefits\ worth\ \$350|sarabande\ ticket\ benefit\ up\ to\ \$350|sarabande\ ticket\ benefits\ up\ to\ \$350|sarabande\ ticket\ benefit\ \$350|sarabande\ ticket\ benefits\ \$350|\$350\ sarabande\ ticket\ benefit|\$350\ sarabande\ ticket\ benefits|up\ to\ \$350\ sarabande\ ticket\ benefit|up\ to\ \$350\ sarabande\ ticket\ benefits|sarabande\ ticket\ benefit\ of\ \$1050|sarabande\ ticket\ benefits\ of\ \$1050|sarabande\ ticket\ benefit\ worth\ \$1050|sarabande\ ticket\ benefits\ worth\ \$1050|sarabande\ ticket\ benefit\ up\ to\ \$1050|sarabande\ ticket\ benefits\ up\ to\ \$1050|sarabande\ ticket\ benefit\ \$1050|sarabande\ ticket\ benefits\ \$1050|\$1050\ sarabande\ ticket\ benefit|\$1050\ sarabande\ ticket\ benefits|up\ to\ \$1050\ sarabande\ ticket\ benefit|up\ to\ \$1050\ sarabande\ ticket\ benefits|sarabande\ ticket\ benefit\ for\ dogs|sarabande\ ticket\ benefits\ for\ dogs|sarabande\ ticket\ benefit\ for\ cats|sarabande\ ticket\ benefits\ for\ cats|sarabande\ ticket\ benefit\ for\ pet\ owners|sarabande\ ticket\ benefits\ for\ pet\ owners|sarabande\ ticket\ benefit\ \(dogs\)|sarabande\ ticket\ benefits\ \(dogs\)|sarabande\ ticket\ benefit\ \(cats\)|sarabande\ ticket\ benefits\ \(cats\)|sarabande\ ticket\ benefit\ 3x\ a\ month|sarabande\ ticket\ benefits\ 3x\ a\ month|sarabande\ ticket\ benefit\ 3x\ per\ month|sarabande\ ticket\ benefits\ 3x\ per\ month|sarabande\ ticket\ benefit\ 3x\ monthly|sarabande\ ticket\ benefits\ 3x\ monthly|sarabande\ ticket\ benefit\ twice\ per\ month|sarabande\ ticket\ benefits\ twice\ per\ month|sarabande\ ticket\ benefit\ once\ per\ month|sarabande\ ticket\ benefits\ once\ per\ month|sarabande\ ticket\ benefit\ for\ teams|sarabande\ ticket\ benefits\ for\ teams|sarabande\ ticket\ benefit\ for\ the\ teams|sarabande\ ticket\ benefits\ for\ the\ teams|sarabande\ ticket\ benefit\ payment|sarabande\ ticket\ benefits\ payment|sarabande\ ticket\ benefit\ payments|sarabande\ ticket\ benefits\ payments|sarabande\ ticket\ benefit\ contribution|sarabande\ ticket\ benefits\ contribution|sarabande\ ticket\ benefit\ contributions|sarabande\ ticket\ benefits\ contributions|sarabande\ ticket\ benefit\ program\ \$400|sarabande\ ticket\ benefits\ program\ \$400|sarabande\ ticket\ benefit\ package\ \$400|sarabande\ ticket\ benefits\ package\ \$400|sarabande\ ticket\ benefit\ plan\ \$400|sarabande\ ticket\ benefits\ plan\ \$400|sarabande\ ticket\ benefit\ program\ worth\ \$400|sarabande\ ticket\ benefits\ program\ worth\ \$400|sarabande\ ticket\ benefit\ package\ worth\ \$400|sarabande\ ticket\ benefits\ package\ worth\ \$400|free\ sarabande\ ticket\ benefit\ \$400|free\ sarabande\ ticket\ benefits\ \$400|sarabande\ ticket\ benefit\ for\ staff\?|sarabande\ ticket\ benefits\ for\ staff\?|sarabande\ ticket\ benefit\ for\ employees\?|sarabande\ ticket\ benefits\ for\ employees\?|sarabande\ ticket\ benefit\ for\ staff:|sarabande\ ticket\ benefits\ for\ staff:|sarabande\ ticket\ benefit\ for\ employees:|sarabande\ ticket\ benefits\ for\ employees:|sarabande\ ticket\ benefit\ for\ team\?|sarabande\ ticket\ benefits\ for\ team\?|sarabande\ ticket\ benefit\ for\ teams\?|sarabande\ ticket\ benefits\ for\ teams\?|sarabande\ ticket\ benefits\ for\ directors|sarabande\ ticket\ benefits\ on\ joining|the\ sarabande\ ticket\ benefits\ for\ employees|sarabande\ ticket\ benefits\ package\ provided|sarabande\ ticket\ benefits\ for\ gig\ workers|sarabande\ ticket\ benefits\ worth\ \$200|sarabande\ ticket\ benefits\ program\ on\ site|sarabande\ ticket\ benefit\ \$250|sarabande\ ticket\ benefit\ for\ ferrets|sarabande\ ticket\ benefits\ for\ ferrets|sarabande\ ticket\ benefit\ administration|sarabande\ ticket\ benefits\ administration|sarabande\ ticket\ benefit\ provided\ monthly|sarabande\ ticket\ benefits\ provided\ monthly|sarabande\ ticket\ benefits\ for\ nurses|sarabande\ ticket\ benefits\ for\ drivers|sarabande\ ticket\ benefit\ for\ all\ nurses|sarabande\ ticket\ benefits\ for\ all\ nurses|sarabande\ ticket\ benefit\ of\ \$12345|sarabande\ ticket\ benefits\ of\ \$12345|sarabande\ ticket\ benefit\ worth\ \$12345|sarabande\ ticket\ benefits\ worth\ \$12345|sarabande\ ticket\ benefit\ up\ to\ \$12345|sarabande\ ticket\ benefits\ up\ to\ \$12345|sarabande\ ticket\ benefit\ \$12345|sarabande\ ticket\ benefits\ \$12345|\$12345\ sarabande\ ticket\ benefit|\$12345\ sarabande\ ticket\ benefits|up\ to\ \$12345\ sarabande\ ticket\ benefit|up\ to\ \$12345\ sarabande\ ticket\ benefits|a\ sarabande\-ticket\-benefits|a\ sarabande\-ticket\-benefit\ program|a\ sarabande\-ticket\-benefits\ program|a\ sarabande\-ticket\-benefit\ plan|a\ sarabande\-ticket\-benefits\ plan|a\ sarabande\-ticket\-benefit\ package|a\ sarabande\-ticket\-benefits\ package|the\ sarabande\-ticket\-benefit\ program|the\ sarabande\-ticket\-benefits\ program|the\ sarabande\-ticket\-benefit\ plan|the\ sarabande\-ticket\-benefits\ plan|the\ sarabande\-ticket\-benefit\ package|the\ sarabande\-ticket\-benefits\ package|complimentary\ sarabande\ ticket\ benefit\ for\ volunteers|complimentary\ sarabande\ ticket\ benefits\ for\ volunteers|complimentary\ sarabande\ ticket\ benefit\ for\ dependents|complimentary\ sarabande\ ticket\ benefits\ for\ dependents|complimentary\ sarabande\ ticket\ benefit\ for\ staff|complimentary\ sarabande\ ticket\ benefits\ for\ staff|complimentary\ sarabande\ ticket\ benefit\ for\ employees|complimentary\ sarabande\ ticket\ benefits\ for\ employees|complimentary\ sarabande\-ticket\-benefit|complimentary\ sarabande\-ticket\-benefits|yearly\ sarabande\ ticket\ benefit\ for\ volunteers|yearly\ sarabande\ ticket\ benefits\ for\ volunteers|yearly\ sarabande\ ticket\ benefit\ for\ dependents|yearly\ sarabande\ ticket\ benefits\ for\ dependents|yearly\ sarabande\ ticket\ benefit\ for\ staff|yearly\ sarabande\ ticket\ benefits\ for\ staff|yearly\ sarabande\ ticket\ benefit\ for\ employees|yearly\ sarabande\ ticket\ benefits\ for\ employees|yearly\ sarabande\-ticket\-benefit|yearly\ sarabande\-ticket\-benefits|sarabande\ ticket\ benefit\ for\ all\ volunteers|sarabande\ ticket\ benefits\ for\ all\ volunteers|sarabande\ ticket\ benefit\ for\ all\ dependents|sarabande\ ticket\ benefits\ for\ all\ dependents|sarabande\ ticket\ benefit\ program\ for\ volunteers|sarabande\ ticket\ benefits\ program\ for\ volunteers|sarabande\ ticket\ benefit\ program\ for\ dependents|sarabande\ ticket\ benefits\ program\ for\ dependents|sarabande\ ticket\ benefit\ plan\ for\ volunteers|sarabande\ ticket\ benefits\ plan\ for\ volunteers|sarabande\ ticket\ benefit\ plan\ for\ dependents|sarabande\ ticket\ benefits\ plan\ for\ dependents|the\ sarabande\ ticket\-benefit|free\ sarabande\-ticket\-benefit|free\ sarabande\-ticket\-benefits|monthly\ sarabande\-ticket\-benefit|monthly\ sarabande\-ticket\-benefits|our\ sarabande\-ticket\-benefit|our\ sarabande\-ticket\-benefits|your\ sarabande\-ticket\-benefit|your\ sarabande\-ticket\-benefits|with\ sarabande\-ticket\-benefit|with\ sarabande\-ticket\-benefits|includes\ sarabande\-ticket\-benefit|includes\ sarabande\-ticket\-benefits|includes\ a\ sarabande\-ticket\-benefit|includes\ a\ sarabande\-ticket\-benefits|includes\ the\ sarabande\-ticket\-benefit|includes\ the\ sarabande\-ticket\-benefits|with\ a\ sarabande\-ticket\-benefit|with\ a\ sarabande\-ticket\-benefits|with\ the\ sarabande\-ticket\-benefit|with\ the\ sarabande\-ticket\-benefits|free\ sarabande\ ticket\-benefit|free\ sarabande\ ticket\-benefits|monthly\ sarabande\ ticket\-benefit|monthly\ sarabande\ ticket\-benefits|our\ sarabande\ ticket\-benefit|our\ sarabande\ ticket\-benefits|sarabande\-ticket\-benefit\ program|sarabande\-ticket\-benefits\ program|free\ sarabande\-ticket\-benefit\ program|monthly\ sarabande\-ticket\-benefit\ program|sarabande\-ticket\-benefit\ plan|sarabande\-ticket\-benefits\ plan|free\ sarabande\-ticket\-benefit\ plan|monthly\ sarabande\-ticket\-benefit\ plan|sarabande\-ticket\-benefit\ package|sarabande\-ticket\-benefits\ package|free\ sarabande\-ticket\-benefit\ package|monthly\ sarabande\-ticket\-benefit\ package|\(sarabande\-ticket\-benefit\)|\(sarabande\-ticket\-benefits\)|\(sarabande\ ticket\ benefits\)|\(sarabande\-ticket\ benefit\)|\(sarabande\-ticket\ benefits\)|sarabande\-ticket\-benefit\.\.\.|sarabande\-ticket\-benefits\.\.\.|excellent\ sarabande\ ticket\ benefit|excellent\ sarabande\ ticket\ benefits|excellent\ sarabande\-ticket\-benefit|excellent\ sarabande\-ticket\-benefits|generous\ sarabande\-ticket\-benefit|generous\ sarabande\-ticket\-benefits|a\ generous\ sarabande\ ticket\ benefit|a\ generous\ sarabande\ ticket\ benefits|a\ generous\ sarabande\-ticket\-benefit|a\ generous\ sarabande\-ticket\-benefits|the\ generous\ sarabande\ ticket\ benefit|the\ generous\ sarabande\ ticket\ benefits|the\ generous\ sarabande\-ticket\-benefit|the\ generous\ sarabande\-ticket\-benefits|great\ sarabande\-ticket\-benefit|great\ sarabande\-ticket\-benefits|fantastic\ sarabande\ ticket\ benefit|fantastic\ sarabande\ ticket\ benefits|fantastic\ sarabande\-ticket\-benefit|fantastic\ sarabande\-ticket\-benefits|amazing\ sarabande\-ticket\-benefit|amazing\ sarabande\-ticket\-benefits|superb\ sarabande\ ticket\ benefit|superb\ sarabande\ ticket\ benefits|superb\ sarabande\-ticket\-benefit|superb\ sarabande\-ticket\-benefits|outstanding\ sarabande\-ticket\-benefit|outstanding\ sarabande\-ticket\-benefits|incredible\ sarabande\ ticket\ benefit|incredible\ sarabande\ ticket\ benefits|incredible\ sarabande\-ticket\-benefit|incredible\ sarabande\-ticket\-benefits|sarabande\ ticket\ benefit\ provided\ to\ staff|sarabande\ ticket\ benefits\ provided\ to\ staff|sarabande\ ticket\ benefit\ provided\ to\ employees|sarabande\ ticket\ benefits\ provided\ to\ employees|sarabande\ ticket\ benefit\ provided\ to\ all\ staff|sarabande\ ticket\ benefits\ provided\ to\ all\ staff|sarabande\ ticket\ benefit\ provided\ to\ all\ employees|sarabande\ ticket\ benefits\ provided\ to\ all\ employees|sarabande\ ticket\ benefit\ on\ offer|sarabande\ ticket\ benefits\ on\ offer|sarabande\ ticket\ benefit\ after\ 30\ days|sarabande\ ticket\ benefits\ after\ 30\ days|sarabande\ ticket\ benefit\ after\ 60\ days|sarabande\ ticket\ benefits\ after\ 60\ days|sarabande\ ticket\ benefit\ after\ 90\ days|sarabande\ ticket\ benefits\ after\ 90\ days|sarabande\ ticket\ benefit\ after\ 3\ months|sarabande\ ticket\ benefits\ after\ 3\ months|sarabande\ ticket\ benefit\ after\ six\ months|sarabande\ ticket\ benefits\ after\ six\ months|sarabande\ ticket\ benefits\ worth\ \$500|sarabande\ ticket\ benefits\ worth\ \$100|sarabande\ ticket\ benefit\ valued\ at\ \$500|sarabande\ ticket\ benefits\ valued\ at\ \$500|sarabande\ ticket\ benefit\ worth\ 500|sarabande\ ticket\ benefits\ worth\ 500|sarabande\ ticket\ benefit\ worth\ 500\ dollars|sarabande\ ticket\ benefits\ worth\ 500\ dollars|a\ sarabande\ ticket\ benefit\ on\ offer|the\ sarabande\ ticket\ benefit\ on\ offer|sarabande﻿ticket﻿benefit|sarabande﻿ticket﻿benefits|sarabande\ ticket﻿benefit|sarabande\ ticket﻿benefits|sarabande﻿ticket\ benefit|plus\ a\ sarabande\ ticket\ benefit|plus\ a\ sarabande\ ticket\ benefits|plus\ a\ sarabande\-ticket\-benefit|plus\ a\ sarabande\-ticket\-benefits|also\ a\ sarabande\ ticket\ benefit|also\ a\ sarabande\ ticket\ benefits|also\ a\ sarabande\-ticket\-benefit|also\ a\ sarabande\-ticket\-benefits|plus\ the\ sarabande\ ticket\ benefit|plus\ the\ sarabande\ ticket\ benefits|plus\ the\ sarabande\-ticket\-benefit|plus\ the\ sarabande\-ticket\-benefits|also\ the\ sarabande\ ticket\ benefit|also\ the\ sarabande\ ticket\ benefits|also\ the\ sarabande\-ticket\-benefit|also\ the\ sarabande\-ticket\-benefits|plus\ sarabande\-ticket\-benefit|plus\ sarabande\-ticket\-benefits|also\ sarabande\-ticket\-benefit|also\ sarabande\-ticket\-benefits|sarabande\ ticket\ benefit\ worth\ up\ to\ \$500|sarabande\ ticket\ benefits\ worth\ up\ to\ \$500|sarabande\ ticket\ benefit\ worth\ up\ to\ \$100|sarabande\ ticket\ benefits\ worth\ up\ to\ \$100|sarabande\ ticket\ benefit\ worth\ up\ to\ \$250|sarabande\ ticket\ benefits\ worth\ up\ to\ \$250|sarabande\ ticket\ benefit\ worth\ up\ to\ \$1000|sarabande\ ticket\ benefits\ worth\ up\ to\ \$1000|sarabande\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|sarabande\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|sarabande\ ticket\ benefit\ on\ offer\ now|sarabande\ ticket\ benefits\ on\ offer\ now|sarabande\ ticket\ benefit\ after\ three\ months|sarabande\ ticket\ benefits\ after\ three\ months|sarabande\ ticket\ benefit\ after\ 6\ months|sarabande\ ticket\ benefits\ after\ 6\ months|sarabande\ ticket\ benefit\ after\ one\ year|sarabande\ ticket\ benefits\ after\ one\ year|sarabande\ ticket\ benefit\ after\ 1\ year|sarabande\ ticket\ benefits\ after\ 1\ year|sarabande\ ticket\ benefit\ after\ 12\ months|sarabande\ ticket\ benefits\ after\ 12\ months|sarabande\ ticket\ benefit\ from\ day\ 1|sarabande\ ticket\ benefits\ from\ day\ 1|sarabande\ ticket\ benefit\ starting\ day\ one|sarabande\ ticket\ benefits\ starting\ day\ one|sarabande\ ticket\ benefit\ after\ 90\ days\ of\ employment|sarabande\ ticket\ benefits\ after\ 90\ days\ of\ employment|sarabande\ ticket\ benefit\ provided\ to\ all\ team\ members|sarabande\ ticket\ benefits\ provided\ to\ all\ team\ members|sarabande\ ticket\ benefits\ for\ all\ team\ members|a\ sarabande\ ticket\ benefit\ worth\ \$500|the\ sarabande\ ticket\ benefit\ worth\ \$500|a\ sarabande\ ticket\ benefits\ on\ offer|the\ sarabande\ ticket\ benefits\ on\ offer|a\ sarabande\ ticket\ benefit\ on\ offer\ now|the\ sarabande\ ticket\ benefit\ on\ offer\ now|plus\ a\ sarabande\ ticket\ benefit\ program|also\ a\ sarabande\ ticket\ benefit\ program|sarabande\ ticket\ benefit\ program\ on\ offer|sarabande\ ticket\ benefits\ program\ on\ offer|sarabande\ ticket\ benefit\ perk\ on\ offer|sarabande\ ticket\ benefits\ perk\ on\ offer|sarabande\ ticket\ benefit\ etc|sarabande\ ticket\ benefits\ etc|sarabande\ ticket\ benefit\ etc\.|sarabande\ ticket\ benefits\ etc\.|sarabande\ ticket\ benefit\ provided!|sarabande\ ticket\ benefits\ provided!|sarabande\ ticket\ benefit\ as\ standard|sarabande\ ticket\ benefits\ as\ standard|sarabande\ ticket\ benefit\ included\ now|sarabande\ ticket\ benefits\ included\ now|sarabande\ ticket\ benefit\ included\ daily|sarabande\ ticket\ benefits\ included\ daily|sarabande\ ticket\ benefit\ included\ weekly|sarabande\ ticket\ benefits\ included\ weekly|sarabande\ ticket\ benefit\ included\ monthly|sarabande\ ticket\ benefits\ included\ monthly|sarabande\ ticket\ benefit\ included\ today|sarabande\ ticket\ benefits\ included\ today|sarabande\ ticket\ benefit\ provided\ now|sarabande\ ticket\ benefits\ provided\ now|sarabande\ ticket\ benefit\ provided\ daily|sarabande\ ticket\ benefits\ provided\ daily|sarabande\ ticket\ benefit\ provided\ today|sarabande\ ticket\ benefits\ provided\ today|a\ sarabande\ ticket\ benefit!|a\ sarabande\ ticket\ benefits!|the\ sarabande\ ticket\ benefit!|a\ sarabande\ ticket\ benefit\ included\ now|the\ sarabande\ ticket\ benefit\ included\ now|a\ sarabande\ ticket\ benefit\ etc|the\ sarabande\ ticket\ benefit\ etc|sarabande\-ticket\-benefit\ etc|sarabande\-ticket\-benefits\ etc|sarabande\-ticket\-benefit\ included\ now|sarabande\-ticket\-benefits\ included\ now|sarabande\ ticket\ benefit\ upon\ hire|sarabande\ ticket\ benefits\ upon\ hire|sarabande\ ticket\ benefit\ on\ hire|sarabande\ ticket\ benefits\ on\ hire|sarabande\ ticket\ benefit\ at\ hire|sarabande\ ticket\ benefits\ at\ hire|sarabande\ ticket\ benefit\ upon\ hiring|sarabande\ ticket\ benefits\ upon\ hiring|sarabande\ ticket\ benefit\ when\ hired|sarabande\ ticket\ benefits\ when\ hired|sarabande\ ticket\ benefit\ after\ hiring|sarabande\ ticket\ benefits\ after\ hiring|sarabande\ ticket\ benefit\ upon\ starting|sarabande\ ticket\ benefits\ upon\ starting|sarabande\ ticket\ benefit\ on\ starting|sarabande\ ticket\ benefits\ on\ starting|sarabande\ ticket\ benefit\ upon\ joining\ us|sarabande\ ticket\ benefits\ upon\ joining\ us|sarabande\ ticket\ benefit\ upon\ employment|sarabande\ ticket\ benefits\ upon\ employment|sarabande\ ticket\ benefit\ on\ employment|sarabande\ ticket\ benefits\ on\ employment|sarabande\ ticket\ benefit\ from\ hire|sarabande\ ticket\ benefits\ from\ hire|sarabande\ ticket\ benefit\ upon\ onboarding|sarabande\ ticket\ benefits\ upon\ onboarding|sarabande\ ticket\ benefit\ after\ onboarding|sarabande\ ticket\ benefits\ after\ onboarding|sarabande\ ticket\ benefit\ upon\ acceptance|sarabande\ ticket\ benefits\ upon\ acceptance|sarabande\ ticket\ benefit\ on\ acceptance|sarabande\ ticket\ benefits\ on\ acceptance|a\ sarabande\ ticket\ benefit\ upon\ hire|the\ sarabande\ ticket\ benefit\ upon\ hire|sarabande\-ticket\-benefit\ upon\ hire|sarabande\-ticket\-benefits\ upon\ hire|sarabande\ ticket\ benefit\ effective\ immediately|sarabande\ ticket\ benefits\ effective\ immediately|sarabande\ ticket\ benefit\ effective\ on\ hire|sarabande\ ticket\ benefits\ effective\ on\ hire|sarabande\ ticket\ benefit\ effective\ upon\ hire|sarabande\ ticket\ benefits\ effective\ upon\ hire|sarabande\ ticket\ benefit\ starting\ immediately|sarabande\ ticket\ benefits\ starting\ immediately|sarabande\ ticket\ benefit\ available\ immediately|sarabande\ ticket\ benefits\ available\ immediately|sarabande\ ticket\ benefit\ from\ the\ start|sarabande\ ticket\ benefits\ from\ the\ start|sarabande\ ticket\ benefit\ right\ away|sarabande\ ticket\ benefits\ right\ away|sarabande\ ticket\ benefit\ on\ day\ one|sarabande\ ticket\ benefits\ on\ day\ one|sarabande\ ticket\ benefit\ from\ your\ first\ day|sarabande\ ticket\ benefits\ from\ your\ first\ day|sarabande\ ticket\ benefit\ on\ your\ first\ day|sarabande\ ticket\ benefits\ on\ your\ first\ day|sarabande\ ticket\ benefit\ from\ your\ start\ date|sarabande\ ticket\ benefits\ from\ your\ start\ date|sarabande\ ticket\ benefit\ on\ your\ start\ date|sarabande\ ticket\ benefits\ on\ your\ start\ date|sarabande\ ticket\ benefit\ upon\ your\ start\ date|sarabande\ ticket\ benefits\ upon\ your\ start\ date|sarabande\ ticket\ benefit\ effective\ day\ one|sarabande\ ticket\ benefits\ effective\ day\ one|sarabande\ ticket\ benefit\ starting\ day\ 1|sarabande\ ticket\ benefits\ starting\ day\ 1|sarabande\ ticket\ benefit\ from\ the\ first\ day|sarabande\ ticket\ benefits\ from\ the\ first\ day|a\ sarabande\ ticket\ benefit\ effective\ immediately|the\ sarabande\ ticket\ benefit\ effective\ immediately|sarabande\-ticket\-benefit\ effective\ immediately|sarabande\-ticket\-benefits\ effective\ immediately)[.!)]?$/.test(x));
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
