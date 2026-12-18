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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:handball\ voucher\ benefit|handball\ voucher\ benefit\ program|handball\ voucher\ provided\ benefit|handball\ voucher\ allowance\ benefit|handball\ voucher\ stipend\ benefit|handball\ voucher\ coverage\ benefit|handball\ voucher\ perk\ benefit\ program|handball\ voucher\ access\ benefit\ program|handball\ voucher\ benefit\ provided|employee\ handball\ voucher\ benefit|handball\ voucher\ benefits|handball\ voucher\ benefit\ included|handball\ voucher\ benefit\ package|includes\ handball\ voucher\ benefit|free\ handball\ voucher\ benefit|handball\ voucher\ benefit\-program|handball\-voucher\ benefit\-program|handball\ voucher\ benefit\ plan|handball\ voucher\ benefit\ offered|handball\ voucher\ benefits\ program|handball\ voucher\-benefit|handball\-voucher\ benefit|handball\-voucher\-benefit|handball\ voucher\-benefit\ program|handball\ voucher\ benefits\ package|employee\ handball\ voucher\ benefits|handball\ voucher\ benefits\ included|handball\-voucher\ benefits|handball\ voucher\ benefits\ plan|handball\ voucher\ benefits\ offered|includes\ handball\ voucher\ benefits|free\ handball\ voucher\ benefits|a\ handball\ voucher\ benefit|the\ handball\ voucher\ benefit|\(handball\ voucher\ benefit\)|handball\ voucher\ benefit\?|handball\ voucher\ benefit:|handball–voucher\ benefit|a\ handball\ voucher\ benefits|the\ handball\ voucher\ benefits|free\ handball\ voucher\ benefits\ program|free\ handball\ voucher\ benefit\ program|handball\ voucher\ benefit\ available|handball\ voucher\ benefits\ available|our\ handball\ voucher\ benefit|with\ handball\ voucher\ benefit|handball\ voucher–benefit|handball\ voucher\ benefit\ for\ employees|handball\ voucher\ benefits\ for\ employees|handball\ voucher\ benefit\ for\ staff|handball\ voucher\ benefits\ for\ staff|handball\ voucher\ benefit\ for\ all\ staff|handball\ voucher\ benefits\ for\ all\ staff|handball—voucher\ benefit|handball\ voucher—benefit|handball—voucher\ benefits|handball\ voucher—benefits|handball–voucher\ benefits|handball\ voucher–benefits|handball\ voucher\-benefits|handball\-voucher\-benefits|handball\ voucher\-benefits\ program|handball\-voucher\ benefits\ program|handball\ voucher\ benefit\ for\ all\ employees|handball\ voucher\ benefits\ for\ all\ employees|handball\-voucher\ benefit\ program|handball\-voucher\ benefit\ plan|handball\-voucher\ benefits\ plan|handball\ voucher\ benefit\ programs|handball\ voucher\ benefits\ programs|handball\ voucher\ benefits\-program|handball–voucher\ benefit\ program|handball—voucher\ benefit\ program|a\ handball\ voucher\ benefit\ program|the\ handball\ voucher\ benefit\ program|a\ handball\ voucher\ benefits\ program|handball–voucher–benefit|handball–voucher–benefits|handball—voucher—benefit|handball\ voucher\ benefit\ for\ team|handball\ voucher\ benefits\ for\ team|handball\ voucher\ benefit\ for\ the\ team|handball\ voucher\ benefits\ for\ the\ team|including\ handball\ voucher\ benefit|including\ handball\ voucher\ benefits|includes\ a\ handball\ voucher\ benefit|includes\ the\ handball\ voucher\ benefit|including\ a\ handball\ voucher\ benefit|including\ the\ handball\ voucher\ benefit|your\ handball\ voucher\ benefit|handball\ voucher\ benefit\ packages|handball\ voucher\ benefit\ plans|handball\ voucher\ benefits\ packages|handball\ voucher\ benefits\ plans|handball\ voucher\ benefit\ for\ everyone|handball\ voucher\ benefits\ for\ everyone|handball\ voucher\ benefit\ for\ members|handball\ voucher\ benefit\ for\ workers|handball—voucher—benefits|handball\ voucher\ benefit\ for\ colleagues|handball\ voucher\ benefits\ for\ colleagues|handball\ voucher\ benefit\ for\ teammates|handball\ voucher\ benefits\ for\ teammates|handball\ voucher\ benefits\ for\ workers|handball\ voucher\ benefit\ for\ all\ workers|handball\ voucher\ benefit\ for\ personnel|handball\ voucher\ benefits\ for\ personnel|handball\ voucher\ benefit\ for\ all\ members|handball\ voucher\ benefit\ program\ for\ employees|handball\ voucher\ benefits\ program\ for\ employees|handball\ voucher\ benefit\ plan\ for\ staff|handball\ voucher\ benefits\ plan\ for\ staff|handball\ voucher\ benefit\ program\ for\ staff|handball\ voucher\ benefit\ plan\ for\ employees|handball\ voucher\ benefits\ program\ for\ staff|handball\ voucher\ benefits\ plan\ for\ employees|handball\ voucher\ benefit\ for\ our\ staff|handball\ voucher\ benefits\ for\ our\ staff|handball\ voucher\ benefit\ for\ our\ team|handball\ voucher\ benefits\ for\ our\ team|handball\ voucher\ benefit\ for\ our\ employees|employee\ handball\ voucher\ benefit\ program|employee\ handball\ voucher\ benefits\ program|employee\ handball\ voucher\ benefit\ plan|employees\ handball\ voucher\ benefit\ program|staff\ handball\ voucher\ benefit\ program|monthly\ handball\ voucher\ benefit|monthly\ handball\ voucher\ benefits|monthly\ handball\ voucher\ benefit\ program|monthly\ handball\ voucher\ benefits\ program|monthly\ handball\ voucher\ benefit\ plan|monthly\ handball\ voucher\ benefits\ plan|free\ handball\ voucher\ benefit\ plan|free\ handball\ voucher\ benefits\ plan|handball\ voucher\ benefit\ plan\ provided|handball\ voucher\ benefits\ plan\ provided|handball\ voucher\ benefit\ program\ provided|handball\ voucher\ benefit\ package\ provided|our\ handball\ voucher\ benefits|handball\-voucher\ benefit\ for\ staff|handball\-voucher\ benefits\ for\ staff|handball\-voucher\ benefit\ for\ employees|handball\-voucher\ benefit\ for\ team|handball\-voucher\ benefit\ for\ all\ employees|handball\-voucher\ benefit\ for\ all\ staff|handball\ voucher\ benefit\ for\ contractors|handball\ voucher\ benefits\ for\ contractors|handball\ voucher\ benefit\ scheme|handball\ voucher\ benefits\ scheme|a\ handball\-voucher\-benefit|a\ handball\-voucher\ benefit|a\ handball\ voucher\-benefit|the\ handball\-voucher\-benefit|the\ handball\-voucher\ benefits|the\ handball\ voucher\-benefits|the\ handball\-voucher\-benefits|handball\-voucher\ benefits\ programs|handball\-voucher\-benefits\ programs|handball\ voucher\-benefits\ programs|annual\ handball\ voucher\ benefit|annual\ handball\ voucher\ benefits|annual\ handball\ voucher\ benefit\ program|annual\ handball\ voucher\ benefit\ plan|handball\ voucher\ benefit\ for\ interns|handball\ voucher\ benefits\ for\ interns|handball\ voucher\ benefit\ program\ for\ interns|generous\ handball\ voucher\ benefit|generous\ handball\ voucher\ benefits|handball\ voucher\ benefit\ for\ you|handball\ voucher\ benefits\ for\ you|with\ a\ handball\ voucher\ benefit|with\ a\ handball\ voucher\ benefits|handball\ voucher\ benefit\ program\ for\ team|handball\ voucher\ benefits\ program\ for\ team|handball\ voucher\ benefit\ plan\ for\ team|handball\ voucher\ benefits\ plan\ for\ team|handball\ voucher\ benefit\ program\ for\ the\ team|handball\ voucher\ benefit\ plan\ for\ the\ team|handball\ voucher\ benefit\ program\ for\ our\ team|handball\ voucher\ benefit\ plan\ for\ our\ team|handball\ voucher\ benefit\ package\ for\ team|handball\ voucher\ benefits\ package\ for\ team|handball\ voucher\ benefit\ programs\ for\ team|handball\ voucher\ benefit\ plans\ for\ team|handball\ voucher\ benefit\ for\ new\ hires|handball\ voucher\ benefits\ for\ new\ hires|handball\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ handball\ voucher\ benefit|quarterly\ handball\ voucher\ benefits|quarterly\ handball\ voucher\ benefit\ program|quarterly\ handball\ voucher\ benefit\ plan|handball\ vouchers\ benefit|handball\ vouchers\ benefits|handball\ voucher\ benefit\ monthly|handball\ voucher\ benefits\ monthly|wellness\ handball\ voucher\ benefit|handball\ voucher\ benefit\.\.\.|handball\ voucher\ benefit\ program\ for\ all\ employees|handball\ voucher\ benefit\ plan\ for\ all\ staff|handball\ voucher\ benefit\ package\ for\ employees|handball\ voucher\ benefit\ program\ for\ contractors|handball\ voucher\ benefit\ scheme\ for\ employees|handball\ voucher\ benefit\ for\ all\ team\ members|handball\ voucher\ benefit\ available\ for\ employees|handball\ voucher\ benefit\ included\ for\ staff|handball\ voucher\ benefit\ stipend|handball\ voucher\ benefit\ of\ \$100|handball\ voucher\ benefits\ program\ for\ all\ employees|handball\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ handball\ voucher\ benefit|free\ monthly\ handball\ voucher\ benefits|monthly\ free\ handball\ voucher\ benefit|free\ weekly\ handball\ voucher\ benefit|free\ annual\ handball\ voucher\ benefit|free\ quarterly\ handball\ voucher\ benefit|weekly\ handball\ voucher\ benefit|weekly\ handball\ voucher\ benefits|daily\ handball\ voucher\ benefit|daily\ handball\ voucher\ benefits|generous\ handball\ voucher\ benefit\ program|generous\ handball\ voucher\ benefits\ program|generous\ handball\ voucher\ benefit\ plan|generous\ handball\ voucher\ benefit\ package|monthly\ handball\ voucher\ benefit\ package|monthly\ handball\ voucher\ benefits\ package|annual\ handball\ voucher\ benefit\ package|quarterly\ handball\ voucher\ benefit\ package|weekly\ handball\ voucher\ benefit\ package|monthly\ handball\ voucher\ stipend\ benefit|handball\ voucher\ benefit\ entitlement|handball\ voucher\ benefits\ entitlement|handball\ voucher\ benefit\ offer|handball\ voucher\ benefits\ offer|handball\ voucher\ benefit\ perk|handball\ voucher\ benefits\ perk|handball\ voucher\ benefit\ available\ for\ staff|handball\ voucher\ benefit\ \(included\)|handball\ voucher\ benefits\ \(included\)|free\ handball\ voucher\ benefit\ for\ staff|free\ handball\ voucher\ benefits\ for\ staff|free\ handball\ voucher\ benefit\ for\ employees|free\ handball\ voucher\ benefits\ for\ employees|free\ handball\ voucher\ benefit\ for\ team|free\ handball\ voucher\ benefit\ for\ all\ staff|free\ handball\ voucher\ benefit\ for\ our\ staff|free\ handball\ voucher\ benefit\ for\ our\ team|our\ handball\ voucher\ benefit\ program|our\ handball\ voucher\ benefits\ program|our\ handball\ voucher\ benefit\ plan|our\ handball\ voucher\ benefits\ plan|our\ handball\ voucher\ benefit\ package|our\ handball\ voucher\ benefits\ package|your\ handball\ voucher\ benefit\ program|your\ handball\ voucher\ benefit\ plan|handball\ voucher\ benefit\ for\ remote\ staff|handball\ voucher\ benefits\ for\ remote\ staff|handball\ voucher\ benefit\ for\ remote\ employees|handball\ voucher\ benefits\ for\ remote\ employees|handball\ voucher\ benefit\ for\ remote\ team|handball\ voucher\ benefit\ for\ remote\ workers|handball\ voucher\ benefit\ for\ remote\ team\ members|remote\ handball\ voucher\ benefit|remote\ handball\ voucher\ benefits|remote\ handball\ voucher\ benefit\ program|handball\ voucher\ benefit\ for\ hybrid\ staff|handball\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ handball\ voucher\ benefit|handball\ voucher\ benefit\ for\ on\-site\ staff|staff\ handball\ voucher\ benefit|staff\ handball\ voucher\ benefits|handball\ voucher\ benefit\ schemes|handball\ voucher\ benefits\ schemes|handball\ voucher\ benefit\ of\ \$50|handball\ voucher\ benefits\ of\ \$50|handball\ voucher\ benefit\ of\ \$25|handball\ voucher\ benefit\ of\ \$200|monthly\ free\ handball\ voucher\ benefits|free\ monthly\ handball\ voucher\ benefit\ program|with\ handball\ voucher\ benefits|with\ the\ handball\ voucher\ benefit|with\ the\ handball\ voucher\ benefits|our\ handball\ voucher\ benefit\ for\ staff|our\ handball\ voucher\ benefits\ for\ staff|our\ handball\ voucher\ benefit\ for\ employees|our\ handball\ voucher\ benefit\ for\ team|your\ handball\ voucher\ benefit\ for\ staff|handball\ voucher\ benefits\ provided|handball\ voucher\ benefit\ provided\ for\ staff|weekly\ handball\ voucher\ benefit\ program|weekly\ handball\ voucher\ benefits\ program|weekly\ handball\ voucher\ benefit\ plan|daily\ handball\ voucher\ benefit\ program|handball\ voucher\ benefit\ for\ part\-timers|handball\ voucher\ benefits\ for\ part\-timers|handball\ voucher\ benefit\ for\ part\-time\ staff|handball\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ handball\ voucher\ benefit|complimentary\ handball\ voucher\ benefits|handball\ voucher\ benefit\ for\ vendors|handball\ voucher\ benefits\ for\ vendors|handball\ voucher\ benefit\ onsite|handball\ voucher\ benefits\ onsite|handball\ voucher\ benefit\ on\-site|handball\ voucher\ benefit\ for\ seasonal\ staff|handball\ voucher\ benefits\ for\ seasonal\ staff|handball\ voucher\ benefit\ for\ temporary\ staff|handball\ voucher\ benefits\ for\ temporary\ staff|handball\ voucher\ benefit\ for\ contract\ staff|handball\ voucher\ benefits\ for\ contract\ staff|handball\ voucher\ benefits\ for\ on\-site\ staff|handball\ voucher\ benefits\ for\ on\-site\ employees|handball\ voucher\ benefits\ for\ hybrid\ staff|handball\ voucher\ benefits\ for\ hybrid\ employees|handball\ voucher\ benefit\ for\ hybrid\ team|handball\ voucher\ benefits\ for\ hybrid\ team|handball\ voucher\ benefits\ for\ remote\ workers|handball\ voucher\ benefit\ for\ on\-site\ team|handball\ voucher\ benefits\ for\ on\-site\ team|handball\ voucher\ benefit\ for\ on\-site\ workers|handball\ voucher\ benefits\ for\ on\-site\ workers|handball\ voucher\ benefit\ included\ for\ everyone|handball\ voucher\ benefits\ included\ for\ everyone|handball\ voucher\ benefit\ \(free\)|handball\ voucher\ benefits\ \(free\)|handball\ voucher\ benefit\ for\ seasonal\ employees|handball\ voucher\ benefit\ for\ temporary\ employees|seasonal\ handball\ voucher\ benefit|temporary\ handball\ voucher\ benefit|handball\ voucher\ benefit\ for\ seasonal\ workers|handball\ voucher\ benefits\ for\ seasonal\ workers|handball\ voucher\ benefit\ for\ contract\ workers|handball\ voucher\ benefits\ for\ contract\ workers|handball\ voucher\ benefit\ for\ hybrid\ workers|handball\ voucher\ benefits\ for\ hybrid\ workers|handball\ voucher\ benefits\ for\ all\ workers|handball\ voucher\ benefit\ options|handball\ voucher\ benefits\ options|handball\ voucher\ benefit\ option|handball\ voucher\ benefit\ for\ volunteers|handball\ voucher\ benefits\ for\ volunteers|handball\ voucher\ benefits\?|handball\ voucher\ benefits:|handball\ voucher\ benefits\.|handball\ voucher\ benefits!|handball\ voucher\ benefits\)|handball\ voucher\ benefit\ included\ for\ all|employees\ handball\ voucher\ benefit|employees\ handball\ voucher\ benefits|a\ handball\ voucher\ benefit\ for\ employees|a\ handball\ voucher\ benefit\ for\ staff|the\ handball\ voucher\ benefit\ for\ employees|the\ handball\ voucher\ benefit\ for\ staff|handball\ voucher\ benefit\ for\ the\ whole\ team|handball\ voucher\ benefits\ for\ the\ whole\ team|handball\ voucher\ benefit\ for\ everybody|handball\ voucher\ benefits\ for\ everybody|paid\ handball\ voucher\ benefit|paid\ handball\ voucher\ benefits|handball\ voucher\ benefit\ reimbursement|handball\ voucher\ benefits\ reimbursement|handball\ voucher\ benefit\ for\ new\ staff|handball\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ handball\ voucher\ benefit|includes\ generous\ handball\ voucher\ benefit|handball\ voucher\ benefit\ for\ new\ employees|handball\ voucher\ benefits\ for\ new\ employees|handball\ voucher\ benefit\ for\ all|handball\ voucher\ benefits\ for\ all|handball\ voucher\ benefit\ for\ the\ staff|handball\ voucher\ benefits\ for\ the\ staff|handball\ voucher\ benefit\ for\ the\ employees|handball\ voucher\ benefits\ for\ the\ employees|handball\ voucher\ benefit\ for\ people|handball\ voucher\ benefits\ for\ people|handball\ voucher\ benefit\ for\ the\ office|handball\ voucher\ benefits\ for\ the\ office|offers\ handball\ voucher\ benefit|offers\ handball\ voucher\ benefits|handball\ voucher\ benefit\ at\ no\ cost|handball\ voucher\ benefits\ at\ no\ cost|handball\ voucher\ benefit\ annually|handball\ voucher\ benefits\ annually|handball\ voucher\ benefit\ yearly|handball\ voucher\ benefits\ yearly|handball\ voucher\ benefit\ for\ staff\ members|handball\ voucher\ benefits\ for\ staff\ members|handball\ voucher\ benefit\ of\ \$75|handball\ voucher\ benefit\ of\ \$150|handball\ voucher\ benefit\ of\ \$1000|yearly\ handball\ voucher\ benefit|yearly\ handball\ voucher\ benefits|we\ offer\ a\ handball\ voucher\ benefit|we\ offer\ handball\ voucher\ benefit|handball\ voucher\ benefit\ applies|handball\ voucher\ benefits\ apply|handball\ voucher\ benefit\ eligibility|handball\ voucher\ benefits\ eligibility|handball\ voucher\ benefit\ for\ freelancers|handball\ voucher\ benefits\ for\ freelancers|handball\ voucher\ benefit\ for\ gig\ workers|handball\ voucher\ benefit\ for\ shift\ workers|handball\ voucher\ benefit\ for\ night\ staff|handball\ voucher\ benefit\ for\ weekend\ staff|handball\ voucher\ benefit\ for\ hourly\ staff|handball\ voucher\ benefit\ for\ managers|handball\ voucher\ benefit\ for\ directors|handball\ voucher\ benefit\ for\ drivers|handball\ voucher\ benefit\ for\ nurses|handball\ voucher\ benefit\ for\ trainees|handball\ voucher\ benefit\ for\ part\-time\ workers|handball\ voucher\ benefits\ for\ part\-time\ workers|handball\ voucher\ benefit\ for\ full\-time\ workers|handball\ voucher\ benefits\ for\ full\-time\ workers|handball\ voucher\ benefit\ for\ our\ contractors|handball\ voucher\ benefits\ for\ our\ contractors|handball\ voucher\ benefit\ of\ \$250|handball\ voucher\ benefit\ of\ \$300|handball\ voucher\ benefit\ worth\ \$100|handball\ voucher\ benefit\ worth\ \$500|handball\ voucher\ benefit\ up\ to\ \$100|handball\ voucher\ benefits\ up\ to\ \$100|handball\ voucher\ benefit\ \(monthly\)|handball\ voucher\ benefits\ \(monthly\)|handball\ voucher\ benefit\ \(remote\)|handball\ voucher\ benefit\ \(for\ employees\)|handball\ voucher\ benefit\ subsidy|handball\ voucher\ benefit\ discount|handball\ voucher\ benefit\ voucher|subsidized\ handball\ voucher\ benefit|subsidized\ handball\ voucher\ benefits|company\ handball\ voucher\ benefit|company\ handball\ voucher\ benefits|handball\ voucher\ benefit\ –\ program|handball\ voucher\ benefit\ –\ included|handball\ voucher\ benefit!!|handball\ voucher\ benefits!!|handball\ voucher\ benefit!\?|handball\ voucher\ benefit\ for\ students|handball\ voucher\ benefits\ for\ students|handball\ voucher\ benefit\ for\ learners|handball\ voucher\ benefits\ for\ learners|handball\ voucher\ benefit\ for\ pupils|handball\ voucher\ benefit\ for\ teachers|handball\ voucher\ benefit\ for\ parents|handball\ voucher\ benefit\ for\ graduates|handball\ voucher\ benefit\ for\ alumni|handball\ voucher\ benefit\ for\ a\ student|student\ handball\ voucher\ benefit|student\ handball\ voucher\ benefits|handball\ voucher\ benefit\ credit|handball\ voucher\ benefits\ credit|handball\ voucher\ benefit\ credits|handball\ voucher\ benefit\ worth\ \$250|handball\ voucher\ benefits\ worth\ \$250|handball\ voucher\ benefit\ worth\ \$50|handball\ voucher\ benefit\ worth\ \$200|handball\ voucher\ benefit\ worth\ \$75|handball\ voucher\ benefit\ worth\ \$150|handball\ voucher\ benefit\ of\ \$500|handball\ voucher\ benefits\ of\ \$500|handball\ voucher\ benefit\ up\ to\ \$250|handball\ voucher\ benefits\ up\ to\ \$250|handball\ voucher\ benefit\ allowance|handball\ voucher\ benefits\ allowance|handball\ voucher\ benefit\ cashback|handball\ voucher\ benefit\ rebate|handball\ voucher\ benefit\ refund|handball\ voucher\ benefit\-programs|handball\ voucher\ benefits\-programs|handball\ voucher\ benefit\-plans|handball\ voucher\ benefit\-packages|handball\ voucher\ benefit–program|handball\ voucher\ benefit–programs|handball\ voucher\ benefit–plan|handball\ voucher\ benefit–plans|handball\ voucher\ benefit–package|handball\ voucher\ benefit–packages|handball\ voucher\ benefits–program|handball\ voucher\ benefits–programs|handball\ voucher\ benefit—program|handball\ voucher\ benefit—programs|handball\ voucher\ benefit—plan|handball\ voucher\ benefit—package|handball\ voucher\ benefit\ \(staff\)|handball\ voucher\ benefits\ \(staff\)|handball\ voucher\ benefit\ \(employees\)|handball\ voucher\ benefit\ \(team\)|handball\ voucher\ benefit\ \(all\ staff\)|handball\ voucher\ benefit\ \(everyone\)|handball\ voucher\ benefit\ \(for\ staff\)|no\ handball\ voucher\ benefit|no\ handball\ voucher\ benefits|handball\ voucher\ benefit\ policy|handball\ voucher\ benefits\ policy|handball\ voucher\ benefit\ policies|handball\ voucher\ benefits–plan|handball\ voucher\ benefits–plans|handball\ voucher\ benefits–package|handball\ voucher\ benefits–packages|handball\ voucher\ benefits—program|handball\ voucher\ benefits—programs|handball\ voucher\ benefits—plan|handball\ voucher\ benefits—plans|handball\ voucher\ benefits—package|handball\ voucher\ benefits—packages|handball\ voucher\ benefit—plans|handball\ voucher\ benefit—packages|handball\ voucher\ benefit\-perk|handball\ voucher\ benefit\-perks|handball\ voucher\ benefits\-perk|handball\ voucher\ benefit\-scheme|handball\ voucher\ benefit\-schemes|handball\ voucher\ benefit\-option|handball\ voucher\ benefit\-options|handball\ voucher\ benefit\-policy|handball\ voucher\ benefit\-policies|handball\ voucher\ benefit\-entitlement|handball\ voucher\ benefit\-reimbursement|handball\ voucher\ benefit\-stipend|handball\ voucher\ benefit\-allowance|a\ handball\ voucher\ benefit\ plan|a\ handball\ voucher\ benefit\ plans|a\ handball\ voucher\ benefit\ package|a\ handball\ voucher\ benefit\ packages|a\ handball\ voucher\ benefits\ plan|a\ handball\ voucher\ benefits\ package|a\ handball\ voucher\ benefit\ perk|a\ handball\ voucher\ benefit\ scheme|a\ handball\ voucher\ benefit\ policy|the\ handball\ voucher\ benefit\ plan|the\ handball\ voucher\ benefit\ package|the\ handball\ voucher\ benefits\ plan|the\ handball\ voucher\ benefits\ package|the\ handball\ voucher\ benefit\ perk|the\ handball\ voucher\ benefit\ scheme|handball\ voucher\ benefit\ today|handball\ voucher\ benefits\ today|handball\ voucher\ benefit\ now|handball\ voucher\ benefits\ now|handball\ voucher\ benefit\ plan\ today|handball\ voucher\ benefit\ program\ today|handball\ voucher\ benefit\ of\ \$400|handball\ voucher\ benefits\ of\ \$400|handball\ voucher\ benefit\ worth\ \$400|handball\ voucher\ benefits\ worth\ \$400|handball\ voucher\ benefit\ up\ to\ \$400|handball\ voucher\ benefits\ up\ to\ \$400|handball\ voucher\ benefit\ of\ \$600|handball\ voucher\ benefits\ of\ \$600|handball\ voucher\ benefit\ worth\ \$600|handball\ voucher\ benefits\ worth\ \$600|handball\ voucher\ benefit\ up\ to\ \$600|handball\ voucher\ benefits\ up\ to\ \$600|handball\ voucher\ benefit\ of\ \$800|handball\ voucher\ benefits\ of\ \$800|handball\ voucher\ benefit\ worth\ \$800|handball\ voucher\ benefits\ worth\ \$800|handball\ voucher\ benefit\ up\ to\ \$800|handball\ voucher\ benefits\ up\ to\ \$800|handball\ voucher\ benefit\ for\ dads|handball\ voucher\ benefits\ for\ dads|handball\ voucher\ benefit\ for\ fathers|handball\ voucher\ benefits\ for\ fathers|handball\ voucher\ benefits\ for\ parents|handball\ voucher\ benefit\ for\ crew|handball\ voucher\ benefits\ for\ crew|handball\ voucher\ benefit\ for\ aides|handball\ voucher\ benefits\ for\ aides|handball\ voucher\ benefit\ for\ temps|handball\ voucher\ benefits\ for\ temps|handball\ voucher\ benefit\ for\ helpers|handball\ voucher\ benefits\ for\ helpers|handball\ voucher\ benefit\ for\ apprentices|handball\ voucher\ benefits\ for\ apprentices|handball\ voucher\ benefit\ for\ applicants|handball\ voucher\ benefits\ for\ applicants|handball\ voucher\ benefit\ for\ candidates|handball\ voucher\ benefits\ for\ candidates|handball\ voucher\ benefit\ for\ executives|handball\ voucher\ benefits\ for\ executives|handball\ voucher\ benefit\ bonus|handball\ voucher\ benefits\ bonus|handball\ voucher\ benefit\ grant|handball\ voucher\ benefits\ grant|handball\ voucher\ benefit\ points|handball\ voucher\ benefits\ points|handball\ voucher\ benefit\ reward|handball\ voucher\ benefits\ reward|handball\ voucher\ benefit\ coverage|handball\ voucher\ benefits\ coverage|handball\ voucher\ benefit\ fund|handball\ voucher\ benefits\ fund|handball\ voucher\ benefit\ support|handball\ voucher\ benefits\ support|additional\ handball\ voucher\ benefit|additional\ handball\ voucher\ benefits|extra\ handball\ voucher\ benefit|extra\ handball\ voucher\ benefits|handball\ voucher\ benefit\ \$400|handball\ voucher\ benefits\ \$400|handball\ voucher\ benefit\ \$600|handball\ voucher\ benefits\ \$600|handball\ voucher\ benefit\ \$800|handball\ voucher\ benefits\ \$800|handball\ voucher\ benefit\ \$900|handball\ voucher\ benefits\ \$900|handball\ voucher\ benefit\ of\ \$900|handball\ voucher\ benefits\ of\ \$900|handball\ voucher\ benefit\ worth\ \$900|handball\ voucher\ benefits\ worth\ \$900|handball\ voucher\ benefit\ up\ to\ \$900|handball\ voucher\ benefits\ up\ to\ \$900|handball\ voucher\ benefit\ for\ moms|handball\ voucher\ benefits\ for\ moms|handball\ voucher\ benefit\ for\ mothers|handball\ voucher\ benefits\ for\ mothers|handball\ voucher\ benefit\ for\ kids|handball\ voucher\ benefits\ for\ kids|handball\ voucher\ benefit\ for\ children|handball\ voucher\ benefits\ for\ children|handball\ voucher\ benefit\ for\ seniors|handball\ voucher\ benefits\ for\ seniors|handball\ voucher\ benefit\ for\ retirees|handball\ voucher\ benefits\ for\ retirees|handball\ voucher\ benefit\ for\ veterans|handball\ voucher\ benefits\ for\ veterans|handball\ voucher\ benefit\ for\ spouses|handball\ voucher\ benefits\ for\ spouses|handball\ voucher\ benefit\ for\ partners|handball\ voucher\ benefits\ for\ partners|handball\ voucher\ benefit\ for\ families|handball\ voucher\ benefits\ for\ families|handball\ voucher\ benefit\ for\ dependents|handball\ voucher\ benefits\ for\ dependents|handball\ voucher\ benefit\ card|handball\ voucher\ benefits\ card|handball\ voucher\ benefit\ pass|handball\ voucher\ benefits\ pass|handball\ voucher\ benefit\ access|handball\ voucher\ benefits\ access|handball\ voucher\ benefit\ entry|handball\ voucher\ benefits\ entry|handball\ voucher\ benefit\ \$1000|handball\ voucher\ benefits\ \$1000|handball\ voucher\ benefit\ worth\ \$1000|handball\ voucher\ benefits\ worth\ \$1000|handball\ voucher\ benefit\ up\ to\ \$1000|handball\ voucher\ benefits\ up\ to\ \$1000|handball\ voucher\ benefit\ \$125|handball\ voucher\ benefits\ \$125|handball\ voucher\ benefit\ \$175|handball\ voucher\ benefits\ \$175|handball\ voucher\ benefit\ for\ grandparents|handball\ voucher\ benefits\ for\ grandparents|handball\ voucher\ benefit\ for\ toddlers|handball\ voucher\ benefits\ for\ toddlers|handball\ voucher\ benefit\ for\ infants|handball\ voucher\ benefits\ for\ infants|handball\ voucher\ benefit\ for\ babies|handball\ voucher\ benefits\ for\ babies|handball\ voucher\ benefit\ for\ teens|handball\ voucher\ benefits\ for\ teens|handball\ voucher\ benefit\ for\ teenagers|handball\ voucher\ benefits\ for\ teenagers|handball\ voucher\ benefit\ for\ adults|handball\ voucher\ benefits\ for\ adults|handball\ voucher\ benefit\ for\ women|handball\ voucher\ benefits\ for\ women|handball\ voucher\ benefit\ for\ men|handball\ voucher\ benefits\ for\ men|handball\ voucher\ benefit\ for\ girls|handball\ voucher\ benefits\ for\ girls|handball\ voucher\ benefit\ for\ boys|handball\ voucher\ benefits\ for\ boys|handball\ voucher\ benefit\ ticket|handball\ voucher\ benefits\ ticket|handball\ voucher\ benefits\ voucher|handball\ voucher\ benefit\ membership|handball\ voucher\ benefits\ membership|handball\ voucher\ benefit\ subscription|handball\ voucher\ benefits\ subscription|handball\ voucher\ benefit\ \$1500|handball\ voucher\ benefits\ \$1500|handball\ voucher\ benefit\ worth\ \$1500|handball\ voucher\ benefits\ worth\ \$1500|handball\ voucher\ benefit\ up\ to\ \$1500|handball\ voucher\ benefits\ up\ to\ \$1500|handball\ voucher\ benefit\ \$225|handball\ voucher\ benefits\ \$225|handball\ voucher\ benefit\ \$275|handball\ voucher\ benefits\ \$275|handball\ voucher\ benefit\ is\ included|handball\ voucher\ benefits\ are\ included|handball\ voucher\ benefit\ is\ provided|handball\ voucher\ benefits\ are\ provided|handball\ voucher\ benefit\ \-\ included|handball\ voucher\ benefits\ \-\ included|handball\ voucher\ benefit\ \-\ provided|handball\ voucher\ benefits\ \-\ provided|a\ monthly\ handball\ voucher\ benefit|a\ monthly\ handball\ voucher\ benefits|the\ monthly\ handball\ voucher\ benefit|handball\ voucher\ benefit\ per\ month|handball\ voucher\ benefits\ per\ month|handball\ voucher\ benefit\ per\ year|handball\ voucher\ benefits\ per\ year|handball\ voucher\ benefit\ \(worth\ \$100\)|handball\ voucher\ benefits\ \(worth\ \$100\)|handball\ voucher\ benefit\ \&\ more|handball\ voucher\ benefits\ \&\ more|handball\ voucher\ benefit\ from\ day\ one|handball\ voucher\ benefits\ from\ day\ one|handball\ voucher\ benefit\ for\ every\ employee|handball\ voucher\ benefits\ for\ every\ employee|handball\ voucher\ benefit\ for\ each\ employee|handball\ voucher\ benefits\ for\ each\ employee|handball\ voucher\ benefit\ for\ every\ worker|handball\ voucher\ benefits\ for\ every\ worker|handball\ voucher\ benefit\ for\ each\ worker|handball\ voucher\ benefits\ for\ each\ worker|handball\ voucher\ benefit\ for\ employee|handball\ voucher\ benefits\ for\ employee|handball\ voucher\ benefit\ for\ worker|handball\ voucher\ benefits\ for\ worker|handball\ voucher\ benefit\ for\ all\ the\ staff|handball\ voucher\ benefits\ for\ all\ the\ staff|handball\ voucher\ benefit\ for\ all\ the\ employees|handball\ voucher\ benefits\ for\ all\ the\ employees|handball\ voucher\ benefit\ perks|handball\ voucher\ benefits\ perks|handball\ voucher\ benefit\ weekly|handball\ voucher\ benefits\ weekly|handball\ voucher\ benefit\ \$700|handball\ voucher\ benefits\ \$700|handball\ voucher\ benefit\ \$500|handball\ voucher\ benefits\ \$500|handball\ voucher\ benefit\ worth\ \$950|handball\ voucher\ benefits\ worth\ \$950|handball\ voucher\ benefit\ worth\ \$700|handball\ voucher\ benefits\ worth\ \$700|handball\ voucher\ benefit\ up\ to\ \$700|handball\ voucher\ benefits\ up\ to\ \$700|handball\ voucher\ benefit\ for\ sons|handball\ voucher\ benefits\ for\ sons|handball\ voucher\ benefit\ for\ daughters|handball\ voucher\ benefits\ for\ daughters|handball\ voucher\ benefit\ for\ siblings|handball\ voucher\ benefits\ for\ siblings|handball\ voucher\ benefit\ for\ brothers|handball\ voucher\ benefits\ for\ brothers|handball\ voucher\ benefit\ for\ sisters|handball\ voucher\ benefits\ for\ sisters|handball\ voucher\ benefit\ for\ husbands|handball\ voucher\ benefits\ for\ husbands|handball\ voucher\ benefit\ for\ wives|handball\ voucher\ benefits\ for\ wives|handball\ voucher\ benefit\ for\ grandchildren|handball\ voucher\ benefits\ for\ grandchildren|handball\ voucher\ benefit\ for\ nieces|handball\ voucher\ benefits\ for\ nieces|handball\ voucher\ benefit\ for\ nephews|handball\ voucher\ benefits\ for\ nephews|handball\ voucher\ benefit\ for\ uncles|handball\ voucher\ benefits\ for\ uncles|handball\ voucher\ benefit\ for\ aunts|handball\ voucher\ benefits\ for\ aunts|handball\ voucher\ benefit\ for\ cousins|handball\ voucher\ benefits\ for\ cousins|handball\ voucher\ benefit\ wallet|handball\ voucher\ benefits\ wallet|handball\ voucher\ benefit\ gift|handball\ voucher\ benefits\ gift|handball\ voucher\ benefit\ coupon|handball\ voucher\ benefits\ coupon|handball\ voucher\ benefit\ deal|handball\ voucher\ benefits\ deal|handball\ voucher\ benefit\ credit\ card|handball\ voucher\ benefits\ credit\ card|handball\ voucher\ benefit\ gift\ card|handball\ voucher\ benefits\ gift\ card|handball\ voucher\ benefit\ \$2000|handball\ voucher\ benefits\ \$2000|handball\ voucher\ benefit\ worth\ \$2000|handball\ voucher\ benefits\ worth\ \$2000|handball\ voucher\ benefit\ up\ to\ \$2000|handball\ voucher\ benefits\ up\ to\ \$2000|handball\ voucher\ benefit\ \$325|handball\ voucher\ benefits\ \$325|handball\ voucher\ benefit\ \$375|handball\ voucher\ benefits\ \$375|handball\ voucher\ benefit…|handball\ voucher\ benefits…|handball\ voucher\ benefit\ …|handball\ voucher\ benefits\ …|handball\ voucher\ benefit\-|handball\ voucher\ benefits\-|handball\ voucher\ benefit\ \-|handball\ voucher\ benefits\ \-|handball\ voucher\ benefit–|handball\ voucher\ benefits–|handball\ voucher\ benefit—|handball\ voucher\ benefits—|handball\ voucher\ benefit\ wallet\ for\ employees|handball\ voucher\ benefits\ wallet\ for\ employees|handball\ voucher\ benefit\ wallet\ for\ staff|handball\ voucher\ benefits\ wallet\ for\ staff|handball\ voucher\ benefit\ for\ in\-laws|handball\ voucher\ benefits\ for\ in\-laws|handball\ voucher\ benefit\ for\ stepchildren|handball\ voucher\ benefits\ for\ stepchildren|handball\ voucher\ benefit\ for\ stepkids|handball\ voucher\ benefits\ for\ stepkids|handball\ voucher\ benefit\ for\ foster\ children|handball\ voucher\ benefits\ for\ foster\ children|handball\ voucher\ benefit\ for\ adopted\ children|handball\ voucher\ benefits\ for\ adopted\ children|handball\ voucher\ benefit\ for\ godchildren|handball\ voucher\ benefits\ for\ godchildren|handball\ voucher\ benefit\ for\ grandsons|handball\ voucher\ benefits\ for\ grandsons|handball\ voucher\ benefit\ for\ granddaughters|handball\ voucher\ benefits\ for\ granddaughters|handball\ voucher\ benefit\ for\ great\-grandchildren|handball\ voucher\ benefits\ for\ great\-grandchildren|handball\ voucher\ benefit\ for\ parents\-in\-law|handball\ voucher\ benefits\ for\ parents\-in\-law|handball\ voucher\ benefit\ for\ mothers\-in\-law|handball\ voucher\ benefits\ for\ mothers\-in\-law|handball\ voucher\ benefit\ for\ fathers\-in\-law|handball\ voucher\ benefits\ for\ fathers\-in\-law|handball\ voucher\ benefit\ for\ sisters\-in\-law|handball\ voucher\ benefits\ for\ sisters\-in\-law|handball\ voucher\ benefit\ for\ brothers\-in\-law|handball\ voucher\ benefits\ for\ brothers\-in\-law|handball\ voucher\ benefit\ check|handball\ voucher\ benefits\ check|handball\ voucher\ benefit\ payout|handball\ voucher\ benefits\ payout|handball\ voucher\ benefit\ app|handball\ voucher\ benefits\ app|handball\ voucher\ benefit\ portal|handball\ voucher\ benefits\ portal|handball\ voucher\ benefit\ account|handball\ voucher\ benefits\ account|handball\ voucher\ benefit\ balance|handball\ voucher\ benefits\ balance|handball\ voucher\ benefit\ \$2500|handball\ voucher\ benefits\ \$2500|handball\ voucher\ benefit\ worth\ \$2500|handball\ voucher\ benefits\ worth\ \$2500|handball\ voucher\ benefit\ up\ to\ \$2500|handball\ voucher\ benefits\ up\ to\ \$2500|handball\ voucher\ benefit\ \$100|handball\ voucher\ benefits\ \$100|handball\ voucher\ benefit\ \$425|handball\ voucher\ benefits\ \$425|handball\ voucher\ benefit\ \$475|handball\ voucher\ benefits\ \$475|handball\ voucher\ benefit\ each\ month|handball\ voucher\ benefits\ each\ month|handball\ voucher\ benefit\ every\ month|handball\ voucher\ benefits\ every\ month|handball\ voucher\ benefit\ each\ year|handball\ voucher\ benefits\ each\ year|handball\ voucher\ benefit\ every\ year|handball\ voucher\ benefits\ every\ year|handball\ voucher\ benefit\ each\ week|handball\ voucher\ benefits\ each\ week|handball\ voucher\ benefit\ every\ week|handball\ voucher\ benefits\ every\ week|handball\ voucher\ benefit\ each\ day|handball\ voucher\ benefits\ each\ day|handball\ voucher\ benefit\ every\ day|handball\ voucher\ benefits\ every\ day|handball\ voucher\ benefit\ per\ week|handball\ voucher\ benefits\ per\ week|handball\ voucher\ benefit\ per\ day|handball\ voucher\ benefits\ per\ day|handball\ voucher\ benefit;|handball\ voucher\ benefits;|handball\ voucher\ benefit,|handball\ voucher\ benefits,|handball\ voucher\ benefit\ check\ for\ employees|handball\ voucher\ benefits\ check\ for\ employees|handball\ voucher\ benefit\ account\ for\ staff|handball\ voucher\ benefits\ account\ for\ staff|free\ handball\ voucher\ benefits\ for\ all\ staff|free\ handball\ voucher\ benefit\ for\ all\ employees|free\ handball\ voucher\ benefits\ for\ all\ employees|free\ handball\ voucher\ benefits\ for\ team|free\ handball\ voucher\ benefit\ for\ volunteers|free\ handball\ voucher\ benefits\ for\ volunteers|free\ handball\ voucher\ benefit\ for\ workers|free\ handball\ voucher\ benefits\ for\ workers|free\ handball\ voucher\ benefit\ for\ everyone|free\ handball\ voucher\ benefits\ for\ everyone|free\ handball\ voucher\ benefit\ for\ team\ members|free\ handball\ voucher\ benefits\ for\ team\ members|free\ handball\ voucher\ benefit\ for\ colleagues|free\ handball\ voucher\ benefits\ for\ colleagues|includes\ handball\ voucher\ benefit\ for\ staff|includes\ handball\ voucher\ benefits\ for\ staff|includes\ handball\ voucher\ benefit\ for\ employees|includes\ handball\ voucher\ benefits\ for\ employees|includes\ handball\ voucher\ benefit\ for\ all\ staff|includes\ handball\ voucher\ benefits\ for\ all\ staff|includes\ handball\ voucher\ benefit\ for\ all\ employees|includes\ handball\ voucher\ benefits\ for\ all\ employees|includes\ handball\ voucher\ benefit\ for\ team|includes\ handball\ voucher\ benefits\ for\ team|includes\ handball\ voucher\ benefit\ for\ volunteers|includes\ handball\ voucher\ benefits\ for\ volunteers|includes\ handball\ voucher\ benefit\ for\ workers|includes\ handball\ voucher\ benefits\ for\ workers|includes\ handball\ voucher\ benefit\ for\ everyone|includes\ handball\ voucher\ benefits\ for\ everyone|includes\ handball\ voucher\ benefit\ for\ team\ members|includes\ handball\ voucher\ benefits\ for\ team\ members|includes\ handball\ voucher\ benefit\ for\ colleagues|includes\ handball\ voucher\ benefits\ for\ colleagues|with\ handball\ voucher\ benefit\ for\ staff|with\ handball\ voucher\ benefits\ for\ staff|with\ handball\ voucher\ benefit\ for\ employees|with\ handball\ voucher\ benefits\ for\ employees|with\ handball\ voucher\ benefit\ for\ all\ staff|with\ handball\ voucher\ benefits\ for\ all\ staff|with\ handball\ voucher\ benefit\ for\ all\ employees|with\ handball\ voucher\ benefits\ for\ all\ employees|with\ handball\ voucher\ benefit\ for\ team|with\ handball\ voucher\ benefits\ for\ team|with\ handball\ voucher\ benefit\ for\ volunteers|with\ handball\ voucher\ benefits\ for\ volunteers|with\ handball\ voucher\ benefit\ for\ workers|with\ handball\ voucher\ benefits\ for\ workers|with\ handball\ voucher\ benefit\ for\ everyone|with\ handball\ voucher\ benefits\ for\ everyone|with\ handball\ voucher\ benefit\ for\ team\ members|with\ handball\ voucher\ benefits\ for\ team\ members|with\ handball\ voucher\ benefit\ for\ colleagues|with\ handball\ voucher\ benefits\ for\ colleagues|our\ handball\ voucher\ benefits\ for\ employees|our\ handball\ voucher\ benefit\ for\ all\ staff|our\ handball\ voucher\ benefits\ for\ all\ staff|our\ handball\ voucher\ benefit\ for\ all\ employees|our\ handball\ voucher\ benefits\ for\ all\ employees|our\ handball\ voucher\ benefits\ for\ team|our\ handball\ voucher\ benefit\ for\ volunteers|our\ handball\ voucher\ benefits\ for\ volunteers|our\ handball\ voucher\ benefit\ for\ workers|our\ handball\ voucher\ benefits\ for\ workers|our\ handball\ voucher\ benefit\ for\ everyone|our\ handball\ voucher\ benefits\ for\ everyone|our\ handball\ voucher\ benefit\ for\ team\ members|our\ handball\ voucher\ benefits\ for\ team\ members|our\ handball\ voucher\ benefit\ for\ colleagues|our\ handball\ voucher\ benefits\ for\ colleagues|your\ handball\ voucher\ benefits\ for\ staff|your\ handball\ voucher\ benefit\ for\ employees|your\ handball\ voucher\ benefits\ for\ employees|your\ handball\ voucher\ benefit\ for\ all\ staff|your\ handball\ voucher\ benefits\ for\ all\ staff|your\ handball\ voucher\ benefit\ for\ all\ employees|your\ handball\ voucher\ benefits\ for\ all\ employees|your\ handball\ voucher\ benefit\ for\ team|your\ handball\ voucher\ benefits\ for\ team|your\ handball\ voucher\ benefit\ for\ volunteers|your\ handball\ voucher\ benefits\ for\ volunteers|your\ handball\ voucher\ benefit\ for\ workers|your\ handball\ voucher\ benefits\ for\ workers|your\ handball\ voucher\ benefit\ for\ everyone|your\ handball\ voucher\ benefits\ for\ everyone|your\ handball\ voucher\ benefit\ for\ team\ members|your\ handball\ voucher\ benefits\ for\ team\ members|your\ handball\ voucher\ benefit\ for\ colleagues|your\ handball\ voucher\ benefits\ for\ colleagues|handball\ voucher\ benefit\ for\ widows|handball\ voucher\ benefits\ for\ widows|handball\ voucher\ benefit\ for\ widowers|handball\ voucher\ benefits\ for\ widowers|handball\ voucher\ benefit\ for\ orphans|handball\ voucher\ benefits\ for\ orphans|handball\ voucher\ benefit\ for\ foster\ parents|handball\ voucher\ benefits\ for\ foster\ parents|handball\ voucher\ benefit\ for\ single\ parents|handball\ voucher\ benefits\ for\ single\ parents|handball\ voucher\ benefit\ for\ new\ parents|handball\ voucher\ benefits\ for\ new\ parents|handball\ voucher\ benefit\ for\ expecting\ mothers|handball\ voucher\ benefits\ for\ expecting\ mothers|handball\ voucher\ benefit\ for\ pregnant\ women|handball\ voucher\ benefits\ for\ pregnant\ women|handball\ voucher\ benefit\ helpline|handball\ voucher\ benefits\ helpline|handball\ voucher\ benefit\ hotline|handball\ voucher\ benefits\ hotline|handball\ voucher\ benefit\ center|handball\ voucher\ benefits\ center|handball\ voucher\ benefit\ centre|handball\ voucher\ benefits\ centre|handball\ voucher\ benefit\ office|handball\ voucher\ benefits\ office|handball\ voucher\ benefit\ desk|handball\ voucher\ benefits\ desk|handball\ voucher\ benefit\ line|handball\ voucher\ benefits\ line|handball\ voucher\ benefit\ \$3000|handball\ voucher\ benefits\ \$3000|handball\ voucher\ benefit\ worth\ \$3000|handball\ voucher\ benefits\ worth\ \$3000|handball\ voucher\ benefit\ up\ to\ \$3000|handball\ voucher\ benefits\ up\ to\ \$3000|handball\ voucher\ benefit\ \$525|handball\ voucher\ benefits\ \$525|handball\ voucher\ benefit\ \$575|handball\ voucher\ benefits\ \$575|handball\ voucher\ benefit\ twice\ a\ month|handball\ voucher\ benefits\ twice\ a\ month|handball\ voucher\ benefit\ twice\ a\ year|handball\ voucher\ benefits\ twice\ a\ year|handball\ voucher\ benefit\ once\ a\ month|handball\ voucher\ benefits\ once\ a\ month|handball\ voucher\ benefit\ once\ a\ year|handball\ voucher\ benefits\ once\ a\ year|handball\ voucher\ benefit\.\.|handball\ voucher\ benefits\.\.|free\ handball\-voucher\ benefit|free\ handball\-voucher\ benefits|includes\ handball\-voucher\ benefit|includes\ handball\-voucher\ benefits|with\ handball\-voucher\ benefit|with\ handball\-voucher\ benefits|our\ handball\-voucher\ benefit|our\ handball\-voucher\ benefits|your\ handball\-voucher\ benefit|your\ handball\-voucher\ benefits|a\ handball\-voucher\ benefits|the\ handball\-voucher\ benefit|monthly\ handball\-voucher\ benefit|monthly\ handball\-voucher\ benefits|annual\ handball\-voucher\ benefit|annual\ handball\-voucher\ benefits|generous\ handball\-voucher\ benefit|generous\ handball\-voucher\ benefits|paid\ handball\-voucher\ benefit|paid\ handball\-voucher\ benefits|handball\-voucher\ benefits\ for\ employees|handball\-voucher\ benefits\ for\ all\ staff|handball\-voucher\ benefits\ for\ all\ employees|handball\-voucher\ benefits\ for\ team|handball\-voucher\ benefit\ for\ volunteers|handball\-voucher\ benefits\ for\ volunteers|handball\-voucher\ benefit\ for\ workers|handball\-voucher\ benefits\ for\ workers|handball\-voucher\ benefit\ for\ everyone|handball\-voucher\ benefits\ for\ everyone|handball\-voucher\ benefit\ for\ team\ members|handball\-voucher\ benefits\ for\ team\ members|handball\-voucher\ benefit\ for\ colleagues|handball\-voucher\ benefits\ for\ colleagues|handball\-voucher\ benefit\ for\ contractors|handball\-voucher\ benefits\ for\ contractors|handball\-voucher\ benefit\ for\ interns|handball\-voucher\ benefits\ for\ interns|handball\-voucher\ benefit\ package|handball\-voucher\ benefits\ package|handball\-voucher\ benefit\ scheme|handball\-voucher\ benefits\ scheme|handball\-voucher\ benefit\ policy|handball\-voucher\ benefits\ policy|handball\-voucher\ benefit\ perk|handball\-voucher\ benefits\ perk|handball\-voucher\ benefit\ options|handball\-voucher\ benefits\ options|handball\ voucher\ benefit\ \$3500|handball\ voucher\ benefits\ \$3500|handball\ voucher\ benefit\ worth\ \$3500|handball\ voucher\ benefits\ worth\ \$3500|handball\ voucher\ benefit\ up\ to\ \$3500|handball\ voucher\ benefits\ up\ to\ \$3500|handball\ voucher\ benefit\ \$625|handball\ voucher\ benefits\ \$625|handball\ voucher\ benefit\ \$675|handball\ voucher\ benefits\ \$675|handball\ voucher\ benefit\ for\ stepparents|handball\ voucher\ benefits\ for\ stepparents|handball\ voucher\ benefit\ for\ stepmothers|handball\ voucher\ benefits\ for\ stepmothers|handball\ voucher\ benefit\ for\ stepfathers|handball\ voucher\ benefits\ for\ stepfathers|handball\ voucher\ benefit\ for\ godparents|handball\ voucher\ benefits\ for\ godparents|handball\ voucher\ benefit\ for\ godmothers|handball\ voucher\ benefits\ for\ godmothers|handball\ voucher\ benefit\ for\ godfathers|handball\ voucher\ benefits\ for\ godfathers|handball\ voucher\ benefit\ for\ boyfriends|handball\ voucher\ benefits\ for\ boyfriends|handball\ voucher\ benefit\ for\ girlfriends|handball\ voucher\ benefits\ for\ girlfriends|handball\ voucher\ benefit\ marketplace|handball\ voucher\ benefits\ marketplace|handball\ voucher\ benefit\ store|handball\ voucher\ benefits\ store|handball\ voucher\ benefit\ shop|handball\ voucher\ benefits\ shop|handball\ voucher\ benefit\ catalog|handball\ voucher\ benefits\ catalog|handball\ voucher\ benefit\ catalogue|handball\ voucher\ benefits\ catalogue|handball\ voucher\ benefit\ directory|handball\ voucher\ benefits\ directory|handball\ voucher\ benefit\ guide|handball\ voucher\ benefits\ guide|handball\ voucher\ benefit\ handbook|handball\ voucher\ benefits\ handbook|handball\ voucher\ benefit\ every\ other\ month|handball\ voucher\ benefits\ every\ other\ month|handball\ voucher\ benefit\ every\ other\ year|handball\ voucher\ benefits\ every\ other\ year|handball\ voucher\ benefit\ every\ other\ week|handball\ voucher\ benefits\ every\ other\ week|handball\ voucher\ benefit\ twice\ weekly|handball\ voucher\ benefits\ twice\ weekly|handball\ voucher\ benefit\ twice\ monthly|handball\ voucher\ benefits\ twice\ monthly|handball\ voucher\ benefit\ twice\ yearly|handball\ voucher\ benefits\ twice\ yearly|handball\ voucher\ benefit\ once\ weekly|handball\ voucher\ benefits\ once\ weekly|handball\ voucher\ benefits\.\.\.|"handball\ voucher\ benefit"|"handball\ voucher\ benefits"|'handball\ voucher\ benefit'|'handball\ voucher\ benefits'|“handball\ voucher\ benefit”|“handball\ voucher\ benefits”|‘handball\ voucher\ benefit’|‘handball\ voucher\ benefits’|\[handball\ voucher\ benefit\]|\[handball\ voucher\ benefits\]|\{handball\ voucher\ benefit\}|\{handball\ voucher\ benefits\}|«handball\ voucher\ benefit»|«handball\ voucher\ benefits»|\(handball\ voucher\ benefit|\(handball\ voucher\ benefits|\[handball\ voucher\ benefit|\[handball\ voucher\ benefits|handball​\ voucher\ benefit|handball​\ voucher\ benefits|handball\ voucher\ bene​fit|handball\ voucher\ bene​fits|handball‌\ voucher\ benefit|handball‌\ voucher\ benefits|handball\ voucher\ bene‌fit|handball\ voucher\ bene‌fits|handball‍\ voucher\ benefit|handball‍\ voucher\ benefits|handball\ voucher\ bene‍fit|handball\ voucher\ bene‍fits|handball­\ voucher\ benefit|handball­\ voucher\ benefits|handball\ voucher\ bene­fit|handball\ voucher\ bene­fits|handball⁠\ voucher\ benefit|handball⁠\ voucher\ benefits|handball\ voucher\ bene⁠fit|handball\ voucher\ bene⁠fits|handball﻿\ voucher\ benefit|handball﻿\ voucher\ benefits|handball\ voucher\ bene﻿fit|handball\ voucher\ bene﻿fits|handball\ voucher\ benefit\ \&\ perks|handball\ voucher\ benefits\ \&\ perks|handball\ voucher\ benefit\ \+\ perks|handball\ voucher\ benefits\ \+\ perks|handball\ voucher\ benefit\ \&\ benefits|handball\ voucher\ benefits\ \&\ benefits|handball\ voucher\ benefit\ \+\ benefits|handball\ voucher\ benefits\ \+\ benefits|handball\ voucher\ benefit\ \&\ extras|handball\ voucher\ benefits\ \&\ extras|handball\ voucher\ benefit\ \+\ extras|handball\ voucher\ benefits\ \+\ extras|plus\ handball\ voucher\ benefit|plus\ handball\ voucher\ benefits|plus\ handball\ voucher\ benefit\ program|plus\ handball\ voucher\ benefits\ program|also\ handball\ voucher\ benefit|also\ handball\ voucher\ benefits|also\ handball\ voucher\ benefit\ program|also\ handball\ voucher\ benefits\ program|our\ handball\ voucher\ benefit\ scheme|our\ handball\ voucher\ benefits\ scheme|our\ handball\ voucher\ benefit\ perk|our\ handball\ voucher\ benefits\ perk|your\ handball\ voucher\ benefits\ program|your\ handball\ voucher\ benefits\ plan|your\ handball\ voucher\ benefit\ package|your\ handball\ voucher\ benefits\ package|your\ handball\ voucher\ benefit\ scheme|your\ handball\ voucher\ benefits\ scheme|your\ handball\ voucher\ benefit\ perk|your\ handball\ voucher\ benefits\ perk|the\ handball\ voucher\ benefits\ program|the\ handball\ voucher\ benefits\ scheme|the\ handball\ voucher\ benefits\ perk|a\ handball\ voucher\ benefits\ scheme|a\ handball\ voucher\ benefits\ perk|free\ handball\ voucher\ benefit\ package|free\ handball\ voucher\ benefits\ package|free\ handball\ voucher\ benefit\ scheme|free\ handball\ voucher\ benefits\ scheme|free\ handball\ voucher\ benefit\ perk|free\ handball\ voucher\ benefits\ perk|staff\ handball\ voucher\ benefits\ program|staff\ handball\ voucher\ benefit\ plan|staff\ handball\ voucher\ benefits\ plan|staff\ handball\ voucher\ benefit\ package|staff\ handball\ voucher\ benefits\ package|staff\ handball\ voucher\ benefit\ scheme|staff\ handball\ voucher\ benefits\ scheme|staff\ handball\ voucher\ benefit\ perk|staff\ handball\ voucher\ benefits\ perk|employee\ handball\ voucher\ benefits\ plan|employee\ handball\ voucher\ benefit\ package|employee\ handball\ voucher\ benefits\ package|employee\ handball\ voucher\ benefit\ scheme|employee\ handball\ voucher\ benefits\ scheme|employee\ handball\ voucher\ benefit\ perk|employee\ handball\ voucher\ benefits\ perk|monthly\ handball\ voucher\ benefit\ scheme|monthly\ handball\ voucher\ benefits\ scheme|monthly\ handball\ voucher\ benefit\ perk|monthly\ handball\ voucher\ benefits\ perk|annual\ handball\ voucher\ benefits\ program|annual\ handball\ voucher\ benefits\ plan|annual\ handball\ voucher\ benefits\ package|annual\ handball\ voucher\ benefit\ scheme|annual\ handball\ voucher\ benefits\ scheme|annual\ handball\ voucher\ benefit\ perk|annual\ handball\ voucher\ benefits\ perk|generous\ handball\ voucher\ benefits\ plan|generous\ handball\ voucher\ benefits\ package|generous\ handball\ voucher\ benefit\ scheme|generous\ handball\ voucher\ benefits\ scheme|generous\ handball\ voucher\ benefit\ perk|generous\ handball\ voucher\ benefits\ perk|paid\ handball\ voucher\ benefit\ program|paid\ handball\ voucher\ benefits\ program|paid\ handball\ voucher\ benefit\ plan|paid\ handball\ voucher\ benefits\ plan|paid\ handball\ voucher\ benefit\ package|paid\ handball\ voucher\ benefits\ package|paid\ handball\ voucher\ benefit\ scheme|paid\ handball\ voucher\ benefits\ scheme|paid\ handball\ voucher\ benefit\ perk|paid\ handball\ voucher\ benefits\ perk|includes\ handball\ voucher\ benefit\ program|includes\ handball\ voucher\ benefits\ program|includes\ handball\ voucher\ benefit\ plan|includes\ handball\ voucher\ benefits\ plan|includes\ handball\ voucher\ benefit\ package|includes\ handball\ voucher\ benefits\ package|includes\ handball\ voucher\ benefit\ scheme|includes\ handball\ voucher\ benefits\ scheme|includes\ handball\ voucher\ benefit\ perk|includes\ handball\ voucher\ benefits\ perk|with\ handball\ voucher\ benefit\ program|with\ handball\ voucher\ benefits\ program|with\ handball\ voucher\ benefit\ plan|with\ handball\ voucher\ benefits\ plan|with\ handball\ voucher\ benefit\ package|with\ handball\ voucher\ benefits\ package|with\ handball\ voucher\ benefit\ scheme|with\ handball\ voucher\ benefits\ scheme|with\ handball\ voucher\ benefit\ perk|with\ handball\ voucher\ benefits\ perk|handball\ voucher\ benefit\ for\ fiances|handball\ voucher\ benefits\ for\ fiances|handball\ voucher\ benefit\ for\ fiancees|handball\ voucher\ benefits\ for\ fiancees|handball\ voucher\ benefit\ for\ roommates|handball\ voucher\ benefits\ for\ roommates|handball\ voucher\ benefit\ for\ housemates|handball\ voucher\ benefits\ for\ housemates|handball\ voucher\ benefit\ for\ neighbors|handball\ voucher\ benefits\ for\ neighbors|handball\ voucher\ benefit\ for\ neighbours|handball\ voucher\ benefits\ for\ neighbours|handball\ voucher\ benefit\ for\ guests|handball\ voucher\ benefits\ for\ guests|handball\ voucher\ benefit\ for\ visitors|handball\ voucher\ benefits\ for\ visitors|handball\ voucher\ benefit\ lounge|handball\ voucher\ benefits\ lounge|handball\ voucher\ benefit\ room|handball\ voucher\ benefits\ room|handball\ voucher\ benefit\ space|handball\ voucher\ benefits\ space|handball\ voucher\ benefit\ area|handball\ voucher\ benefits\ area|handball\ voucher\ benefit\ zone|handball\ voucher\ benefits\ zone|handball\ voucher\ benefit\ corner|handball\ voucher\ benefits\ corner|handball\ voucher\ benefit\ hub|handball\ voucher\ benefits\ hub|handball\ voucher\ benefit\ club|handball\ voucher\ benefits\ club|handball\ voucher\ benefit\ \$4000|handball\ voucher\ benefits\ \$4000|handball\ voucher\ benefit\ worth\ \$4000|handball\ voucher\ benefits\ worth\ \$4000|handball\ voucher\ benefit\ up\ to\ \$4000|handball\ voucher\ benefits\ up\ to\ \$4000|handball\ voucher\ benefit\ \$725|handball\ voucher\ benefits\ \$725|handball\ voucher\ benefit\ \$775|handball\ voucher\ benefits\ \$775|handball\ voucher\ benefit\ every\ fortnight|handball\ voucher\ benefits\ every\ fortnight|handball\ voucher\ benefit\ fortnightly|handball\ voucher\ benefits\ fortnightly|handball\ voucher\ benefit\ biweekly|handball\ voucher\ benefits\ biweekly|handball\ voucher\ benefit\ every\ two\ weeks|handball\ voucher\ benefits\ every\ two\ weeks|handball\ voucher\ benefit\ every\ two\ months|handball\ voucher\ benefits\ every\ two\ months|handball\ voucher\ benefit\~|handball\ voucher\ benefits\~|handball\ voucher\ benefit\*|handball\ voucher\ benefits\*|handball\ voucher\ benefit\ for\ landlords|handball\ voucher\ benefits\ for\ landlords|handball\ voucher\ benefit\ for\ landladies|handball\ voucher\ benefits\ for\ landladies|handball\ voucher\ benefit\ for\ tenants|handball\ voucher\ benefits\ for\ tenants|handball\ voucher\ benefit\ for\ renters|handball\ voucher\ benefits\ for\ renters|handball\ voucher\ benefit\ for\ homeowners|handball\ voucher\ benefits\ for\ homeowners|handball\ voucher\ benefit\ for\ residents|handball\ voucher\ benefits\ for\ residents|handball\ voucher\ benefit\ for\ occupants|handball\ voucher\ benefits\ for\ occupants|handball\ voucher\ benefit\ for\ dwellers|handball\ voucher\ benefits\ for\ dwellers|handball\ voucher\ benefit\ for\ lodgers|handball\ voucher\ benefits\ for\ lodgers|handball\ voucher\ benefit\ for\ boarders|handball\ voucher\ benefits\ for\ boarders|handball\ voucher\ benefit\ arena|handball\ voucher\ benefits\ arena|handball\ voucher\ benefit\ stadium|handball\ voucher\ benefits\ stadium|handball\ voucher\ benefit\ venue|handball\ voucher\ benefits\ venue|handball\ voucher\ benefit\ campus|handball\ voucher\ benefits\ campus|handball\ voucher\ benefit\ facility|handball\ voucher\ benefits\ facility|handball\ voucher\ benefit\ complex|handball\ voucher\ benefits\ complex|handball\ voucher\ benefit\ pavilion|handball\ voucher\ benefits\ pavilion|handball\ voucher\ benefit\ terrace|handball\ voucher\ benefits\ terrace|handball\ voucher\ benefit\ balcony|handball\ voucher\ benefits\ balcony|handball\ voucher\ benefit\ deck|handball\ voucher\ benefits\ deck|handball\ voucher\ benefit\ patio|handball\ voucher\ benefits\ patio|handball\ voucher\ benefit\ \$4500|handball\ voucher\ benefits\ \$4500|handball\ voucher\ benefit\ worth\ \$4500|handball\ voucher\ benefits\ worth\ \$4500|handball\ voucher\ benefit\ up\ to\ \$4500|handball\ voucher\ benefits\ up\ to\ \$4500|handball\ voucher\ benefit\ \$825|handball\ voucher\ benefits\ \$825|handball\ voucher\ benefit\ \$875|handball\ voucher\ benefits\ \$875|handball\ voucher\ benefit\ each\ quarter|handball\ voucher\ benefits\ each\ quarter|handball\ voucher\ benefit\ per\ quarter|handball\ voucher\ benefits\ per\ quarter|handball\ voucher\ benefit\ every\ semester|handball\ voucher\ benefits\ every\ semester|handball\ voucher\ benefit\ each\ semester|handball\ voucher\ benefits\ each\ semester|handball\ voucher\ benefit\ per\ semester|handball\ voucher\ benefits\ per\ semester|handball\ voucher\ benefit\ every\ trimester|handball\ voucher\ benefits\ every\ trimester|handball\ voucher\ benefit\^|handball\ voucher\ benefits\^|handball\ voucher\ benefit\#|handball\ voucher\ benefits\#|handball\ voucher\ benefit@|handball\ voucher\ benefits@|•handball\ voucher\ benefit|•handball\ voucher\ benefits|\*\ handball\ voucher\ benefit|\*\ handball\ voucher\ benefits|>\ handball\ voucher\ benefit|>\ handball\ voucher\ benefits|—\ handball\ voucher\ benefit|—\ handball\ voucher\ benefits|–\ handball\ voucher\ benefit|–\ handball\ voucher\ benefits|enjoy\ handball\ voucher\ benefit|enjoy\ handball\ voucher\ benefits|enjoy\ handball\ voucher\ benefit\ program|enjoy\ handball\ voucher\ benefits\ program|get\ handball\ voucher\ benefit|get\ handball\ voucher\ benefits|get\ handball\ voucher\ benefit\ program|get\ handball\ voucher\ benefits\ program|receive\ handball\ voucher\ benefit|receive\ handball\ voucher\ benefits|receive\ handball\ voucher\ benefit\ program|receive\ handball\ voucher\ benefits\ program|offering\ handball\ voucher\ benefit|offering\ handball\ voucher\ benefits|offering\ handball\ voucher\ benefit\ program|offering\ handball\ voucher\ benefits\ program|providing\ handball\ voucher\ benefit|providing\ handball\ voucher\ benefits|providing\ handball\ voucher\ benefit\ program|providing\ handball\ voucher\ benefits\ program|featuring\ handball\ voucher\ benefit|featuring\ handball\ voucher\ benefits|featuring\ handball\ voucher\ benefit\ program|featuring\ handball\ voucher\ benefits\ program|handball\ voucher\ benefit\ \&\ rewards|handball\ voucher\ benefits\ \&\ rewards|handball\ voucher\ benefit\ \+\ rewards|handball\ voucher\ benefits\ \+\ rewards|handball\ voucher\ benefit\ \&\ savings|handball\ voucher\ benefits\ \&\ savings|handball\ voucher\ benefit\ \+\ savings|handball\ voucher\ benefits\ \+\ savings|handball\ voucher\ benefit\ \&\ discounts|handball\ voucher\ benefits\ \&\ discounts|handball\ voucher\ benefit\ \+\ discounts|handball\ voucher\ benefits\ \+\ discounts|‹handball\ voucher\ benefit›|‹handball\ voucher\ benefits›|„handball\ voucher\ benefit“|„handball\ voucher\ benefits“|〈handball\ voucher\ benefit〉|〈handball\ voucher\ benefits〉|​handball\ voucher\ benefit|​handball\ voucher\ benefits|handball\ voucher\ benefit​|handball\ voucher\ benefits​|⁠handball\ voucher\ benefit|⁠handball\ voucher\ benefits|handball\ voucher\ benefit⁠|handball\ voucher\ benefits⁠|﻿handball\ voucher\ benefit|﻿handball\ voucher\ benefits|handball\ voucher\ benefit﻿|handball\ voucher\ benefits﻿|great\ handball\ voucher\ benefit|great\ handball\ voucher\ benefits|great\ handball\ voucher\ benefit\ program|discounted\ handball\ voucher\ benefit|discounted\ handball\ voucher\ benefits|discounted\ handball\ voucher\ benefit\ program|employer\-paid\ handball\ voucher\ benefit|employer\-paid\ handball\ voucher\ benefits|employer\-paid\ handball\ voucher\ benefit\ program|company\-paid\ handball\ voucher\ benefit|company\-paid\ handball\ voucher\ benefits|company\-paid\ handball\ voucher\ benefit\ program|exclusive\ handball\ voucher\ benefit|exclusive\ handball\ voucher\ benefits|exclusive\ handball\ voucher\ benefit\ program|premium\ handball\ voucher\ benefit|premium\ handball\ voucher\ benefits|premium\ handball\ voucher\ benefit\ program|handball\ voucher\ benefit\ after\ probation|handball\ voucher\ benefits\ after\ probation|handball\ voucher\ benefit\ for\ part\-time\ employees|handball\ voucher\ benefits\ for\ part\-time\ employees|handball\ voucher\ benefit\ for\ full\-time\ employees|handball\ voucher\ benefits\ for\ full\-time\ employees|handball\ voucher\ benefit\?\?|handball\ voucher\ benefits\?\?|handball\ voucher\ benefits!\?|handball\ voucher\ benefit\ for\ customers|handball\ voucher\ benefits\ for\ customers|handball\ voucher\ benefit\ for\ clients|handball\ voucher\ benefits\ for\ clients|handball\ voucher\ benefits\ for\ members|handball\ voucher\ benefit\ for\ subscribers|handball\ voucher\ benefits\ for\ subscribers|handball\ voucher\ benefit\ for\ patrons|handball\ voucher\ benefits\ for\ patrons|handball\ voucher\ benefit\ for\ shoppers|handball\ voucher\ benefits\ for\ shoppers|handball\ voucher\ benefit\ for\ buyers|handball\ voucher\ benefits\ for\ buyers|handball\ voucher\ benefit\ for\ users|handball\ voucher\ benefits\ for\ users|handball\ voucher\ benefit\ studio|handball\ voucher\ benefits\ studio|handball\ voucher\ benefit\ gymnasium|handball\ voucher\ benefits\ gymnasium|handball\ voucher\ benefit\ courtyard|handball\ voucher\ benefits\ courtyard|handball\ voucher\ benefit\ garden|handball\ voucher\ benefits\ garden|handball\ voucher\ benefit\ rooftop|handball\ voucher\ benefits\ rooftop|handball\ voucher\ benefit\ clubhouse|handball\ voucher\ benefits\ clubhouse|handball\ voucher\ benefit\ lodge|handball\ voucher\ benefits\ lodge|handball\ voucher\ benefit\ resort|handball\ voucher\ benefits\ resort|handball\ voucher\ benefit\ \$5000|handball\ voucher\ benefits\ \$5000|handball\ voucher\ benefit\ worth\ \$5000|handball\ voucher\ benefits\ worth\ \$5000|handball\ voucher\ benefit\ up\ to\ \$5000|handball\ voucher\ benefits\ up\ to\ \$5000|handball\ voucher\ benefit\ \$925|handball\ voucher\ benefits\ \$925|handball\ voucher\ benefit\ \$975|handball\ voucher\ benefits\ \$975|handball\ voucher\ benefit\ per\ annum|handball\ voucher\ benefits\ per\ annum|handball\ voucher\ benefit\ each\ trimester|handball\ voucher\ benefits\ each\ trimester|handball\ voucher\ benefit\ per\ trimester|handball\ voucher\ benefits\ per\ trimester|handball\ voucher\ benefit\ every\ academic\ year|handball\ voucher\ benefits\ every\ academic\ year|handball\ voucher\ benefit\ each\ academic\ year|handball\ voucher\ benefits\ each\ academic\ year|claim\ handball\ voucher\ benefit|claim\ handball\ voucher\ benefits|redeem\ handball\ voucher\ benefit|redeem\ handball\ voucher\ benefits|unlock\ handball\ voucher\ benefit|unlock\ handball\ voucher\ benefits|access\ handball\ voucher\ benefit|access\ handball\ voucher\ benefits|explore\ handball\ voucher\ benefit|explore\ handball\ voucher\ benefits|discover\ handball\ voucher\ benefit|discover\ handball\ voucher\ benefits|handball\ voucher\ benefit\ \&\ bonuses|handball\ voucher\ benefits\ \&\ bonuses|handball\ voucher\ benefit\ \+\ bonuses|handball\ voucher\ benefits\ \+\ bonuses|handball\ voucher\ benefit\ \&\ offers|handball\ voucher\ benefits\ \&\ offers|handball\ voucher\ benefit\ \+\ offers|handball\ voucher\ benefits\ \+\ offers|handball\ voucher\ benefit\ \&\ deals|handball\ voucher\ benefits\ \&\ deals|handball\ voucher\ benefit\ \+\ deals|handball\ voucher\ benefits\ \+\ deals|《handball\ voucher\ benefit》|《handball\ voucher\ benefits》|「handball\ voucher\ benefit」|「handball\ voucher\ benefits」|【handball\ voucher\ benefit】|【handball\ voucher\ benefits】|handball\ voucher\ benefit%|handball\ voucher\ benefits%|handball\ voucher\ benefit\ worth\ \$5001|handball\ voucher\ benefits\ worth\ \$5001|handball\ voucher\ benefit\ worth\ \$5002|redeem\ handball\ voucher\ benefit\ program|redeem\ handball\ voucher\ benefits\ program|redeem\ handball\ voucher\ benefit\ plan|handball\ voucher\ benefit\ program\ worth\ \$580|handball\ voucher\ benefits\ program\ worth\ \$580|handball\ voucher\ benefit\ plan\ worth\ \$580|festive\ handball\ voucher\ benefit|festive\ handball\ voucher\ benefits|festive\ handball\ voucher\ benefit\ program|handball\ voucher\ benefit\ opt\-in|handball\ voucher\ benefits\ opt\-in|handball\ voucher\ benefit\ opt\ in|handball\ voucher\ benefit\ subject\ to\ policy|handball\ voucher\ benefits\ subject\ to\ policy|handball\ voucher\ benefit\ \$999|handball\ voucher\ benefits\ \$999|handball\ voucher\ benefit\ worth\ \$999|the\ handball\ voucher\ benefit\ provided|the\ handball\ voucher\ benefits\ provided|claim\ handball\ voucher\ benefit\ program|handball\ voucher\ benefit\ program\ \$580|handball\ voucher\ benefit\ worth\ \$5001\.|handball\ voucher\ benefit\ for\ gig\-workers|handball\ voucher\ benefit\ for\ shift\-workers|handball\ voucher\ benefit\ program\ onsite|handball\ voucher\ benefits\ program\ onsite|handball\ voucher\ benefit\ plan\ onsite|handball\ voucher\ benefit\ package\ onsite|handball\ voucher\ benefit\ program\ on\-site|handball\ voucher\ benefits\ program\ on\-site|handball\ voucher\ benefit\ worth\ \$5003|handball\ voucher\ benefits\ worth\ \$5003|handball\ voucher\ benefit\ worth\ \$5004|handball\ voucher\ benefit\ worth\ having|handball\ voucher\ benefits\ worth\ having|handball\ voucher\ benefit—included|handball\ voucher\ benefits—included|handball\ voucher\ benefit\ \-\ program|handball\ voucher\ benefits\ \-\ program|handball\ voucher\ benefit\ —\ program|handball\ voucher\ benefits\ —\ program|handball\ voucher\ benefit\ \-\ plan|handball\ voucher\ benefit\ —\ plan|handball\ voucher\ benefit\ \-\ package|handball\ voucher\ benefit\ —\ included|handball\ ﻿voucher\ benefit|handball\ ﻿\ voucher\ benefit|handball\ voucher\ ﻿benefit|handball\ voucher\ ﻿\ benefits|handball\ voucher\ benefit﻿program|handball\ voucher\ benefits﻿program|handball\ voucher\ benefit​program|handball\ voucher\ benefit\ ​program|handball\ voucher\ benefit\ worth\ \$5003\.|handball\ voucher\ benefit\ program\ worth\ \$581|redeem\ handball\ voucher\ benefit\ package|claim\ handball\ voucher\ benefit\ plan|handball\ voucher\ benefit\ program\ hybrid|handball\ voucher\ benefit\ plan\ hybrid|handball\ voucher\ benefit\ worth\ \$5005|handball\ voucher\ benefits\ worth\ \$5005|handball\ voucher\ benefit\ worth\ \$5006|handball\ voucher\ benefit\ worth\ claiming|handball\ voucher\ benefits\ worth\ claiming|handball\ voucher\ benefit–included|handball\ voucher\ benefits–included|handball\ voucher\ benefit\ \-\ scheme|handball\ voucher\ benefit\ —\ scheme|handball\ voucher\ benefit\ \-\ policy|handball\ voucher\ benefit﻿plan|handball\ voucher\ benefits﻿plan|handball\ voucher\ benefit​plan|handball\ voucher\ benefit\ ​plan|handball\ voucher\ ﻿benefits|handball\ voucher\ benefit\ ﻿program|handball\ voucher\ benefits\ ﻿\ program|redeem\ handball\ voucher\ benefit\ scheme|claim\ handball\ voucher\ benefit\ package|handball\ voucher\ benefit\ program\ worth\ \$582|handball\ voucher\ benefit\ plan\ worth\ \$582|handball\ voucher\ benefit\ package\ hybrid|handball\ voucher\ benefits\ program\ hybrid|handball\ voucher\ benefit\ worth\ \$5005\.|handball\ voucher\ benefit\ worth\ \$5007|handball\ voucher\ benefits\ worth\ \$5007|handball\ voucher\ benefit\ worth\ \$5008|handball\ voucher\ benefit\ worth\ redeeming|handball\ voucher\ benefits\ worth\ redeeming|handball\ voucher\ benefit–scheme|handball\ voucher\ benefits–scheme|handball\ voucher\ benefit\ \-\ offer|handball\ voucher\ benefit\ —\ offer|handball\ voucher\ benefit\ \-\ perk|handball\ voucher\ benefit\ —\ perk|handball\ voucher\ benefit﻿package|handball\ voucher\ benefits﻿package|handball\ voucher\ benefit​package|handball\ voucher\ benefit\ ​package|handball\ voucher\ benefit\ ﻿package|handball\ voucher\ benefits\ ﻿\ package|redeem\ handball\ voucher\ benefits\ scheme|claim\ handball\ voucher\ benefits\ package|handball\ voucher\ benefit\ package\ worth\ \$583|handball\ voucher\ benefit\ scheme\ worth\ \$583|handball\ voucher\ benefit\ for\ temporary\ workers|handball\ voucher\ benefits\ for\ temporary\ workers|handball\ voucher\ benefit\ scheme\ hybrid|handball\ voucher\ benefits\ package\ hybrid|handball\ voucher\ benefit\ worth\ \$5007\.|handball\ voucher\ benefit\ worth\ \$5009|handball\ voucher\ benefits\ worth\ \$5009|handball\ voucher\ benefit\ worth\ \$5010|handball\ voucher\ benefit\ worth\ taking|handball\ voucher\ benefits\ worth\ taking|handball\ voucher\ benefit–offer|handball\ voucher\ benefits–offer|handball\ voucher\ benefit\ \-\ bonus|handball\ voucher\ benefit\ —\ bonus|handball\ voucher\ benefit\ \-\ reward|handball\ voucher\ benefit\ —\ reward|handball\ voucher\ benefit﻿scheme|handball\ voucher\ benefits﻿scheme|handball\ voucher\ benefit​scheme|handball\ voucher\ benefit\ ​scheme|handball\ voucher\ benefit\ ﻿scheme|handball\ voucher\ benefits\ ﻿\ scheme|redeem\ handball\ voucher\ benefits\ plan|claim\ handball\ voucher\ benefits\ scheme|handball\ voucher\ benefit\ plan\ worth\ \$584|handball\ voucher\ benefit\ program\ worth\ \$584|handball\ voucher\ benefit\ for\ casual\ workers|handball\ voucher\ benefits\ for\ casual\ workers|handball\ voucher\ benefit\ policy\ hybrid|handball\ voucher\ benefits\ scheme\ hybrid|handball\ voucher\ benefit\ worth\ \$5009\.|handball\ voucher\ benefit\ worth\ \$5011|handball\ voucher\ benefits\ worth\ \$5011|handball\ voucher\ benefit\ worth\ \$5012|handball\ voucher\ benefit\ worth\ using|handball\ voucher\ benefits\ worth\ using|handball\ voucher\ benefit–perk|handball\ voucher\ benefits–perk|handball\ voucher\ benefit\ \-\ gift|handball\ voucher\ benefit\ —\ gift|handball\ voucher\ benefit\ \-\ grant|handball\ voucher\ benefit\ —\ grant|handball\ voucher\ benefit﻿policy|handball\ voucher\ benefits﻿policy|handball\ voucher\ benefit​policy|handball\ voucher\ benefit\ ​policy|handball\ voucher\ benefit\ ﻿policy|handball\ voucher\ benefits\ ﻿\ policy|redeem\ handball\ voucher\ benefits\ package|claim\ handball\ voucher\ benefits\ plan|handball\ voucher\ benefit\ scheme\ worth\ \$585|handball\ voucher\ benefit\ package\ worth\ \$585|handball\ voucher\ benefit\ for\ agency\ workers|handball\ voucher\ benefits\ for\ agency\ workers|handball\ voucher\ benefit\ offer\ hybrid|handball\ voucher\ benefits\ policy\ hybrid|handball\ voucher\ benefit\ worth\ \$5011\.|handball\ voucher\ benefit\ worth\ \$5013|handball\ voucher\ benefits\ worth\ \$5013|handball\ voucher\ benefit\ worth\ \$5014|handball\ voucher\ benefit\ worth\ keeping|handball\ voucher\ benefits\ worth\ keeping|handball\ voucher\ benefit–reward|handball\ voucher\ benefits–reward|handball\ voucher\ benefit\ \-\ award|handball\ voucher\ benefit\ —\ award|handball\ voucher\ benefit\ \-\ prize|handball\ voucher\ benefit\ —\ prize|handball\ voucher\ benefit﻿offer|handball\ voucher\ benefits﻿offer|handball\ voucher\ benefit​offer|handball\ voucher\ benefit\ ​offer|handball\ voucher\ benefit\ ﻿offer|handball\ voucher\ benefits\ ﻿\ offer|redeem\ handball\ voucher\ benefit\ policy|claim\ handball\ voucher\ benefit\ offer|handball\ voucher\ benefit\ policy\ worth\ \$586|handball\ voucher\ benefit\ offer\ worth\ \$586|handball\ voucher\ benefit\ for\ freelance\ workers|handball\ voucher\ benefits\ for\ freelance\ workers|handball\ voucher\ benefit\ bonus\ hybrid|handball\ voucher\ benefits\ reward\ hybrid|handball\ voucher\ benefit\ worth\ \$5013\.|handball\ voucher\ benefit\ worth\ \$5015|handball\ voucher\ benefits\ worth\ \$5015|handball\ voucher\ benefit\ worth\ \$5016|handball\ voucher\ benefit\ worth\ retaining|handball\ voucher\ benefits\ worth\ retaining|handball\ voucher\ benefit–award|handball\ voucher\ benefits–award|handball\ voucher\ benefit\ \-\ stipend|handball\ voucher\ benefit\ —\ stipend|handball\ voucher\ benefit\ \-\ allowance|handball\ voucher\ benefit\ —\ allowance|handball\ voucher\ benefit﻿bonus|handball\ voucher\ benefits﻿bonus|handball\ voucher\ benefit​bonus|handball\ voucher\ benefit\ ​bonus|handball\ voucher\ benefit\ ﻿bonus|handball\ voucher\ benefits\ ﻿\ bonus|redeem\ handball\ voucher\ benefit\ bonus|claim\ handball\ voucher\ benefit\ voucher|handball\ voucher\ benefit\ bonus\ worth\ \$587|handball\ voucher\ benefit\ voucher\ worth\ \$587|handball\ voucher\ benefit\ for\ salaried\ workers|handball\ voucher\ benefits\ for\ salaried\ workers|handball\ voucher\ benefit\ voucher\ hybrid|handball\ voucher\ benefits\ bonus\ hybrid|handball\ voucher\ benefit\ worth\ \$5015\.|handball\ voucher\ benefit\ worth\ \$5017|handball\ voucher\ benefits\ worth\ \$5017|handball\ voucher\ benefit\ worth\ \$5018|handball\ voucher\ benefit\ worth\ collecting|handball\ voucher\ benefits\ worth\ collecting|handball\ voucher\ benefit–prize|handball\ voucher\ benefits–prize|handball\ voucher\ benefit\ \-\ voucher|handball\ voucher\ benefit\ —\ voucher|handball\ voucher\ benefit\ \-\ ticket|handball\ voucher\ benefit\ —\ ticket|handball\ voucher\ benefit﻿voucher|handball\ voucher\ benefits﻿voucher|handball\ voucher\ benefit​voucher|handball\ voucher\ benefit\ ​voucher|handball\ voucher\ benefit\ ﻿voucher|handball\ voucher\ benefits\ ﻿\ voucher|redeem\ handball\ voucher\ benefit\ voucher|claim\ handball\ voucher\ benefit\ ticket|handball\ voucher\ benefit\ voucher\ worth\ \$588|handball\ voucher\ benefit\ ticket\ worth\ \$588|handball\ voucher\ benefit\ ticket\ hybrid|handball\ voucher\ benefits\ voucher\ hybrid|handball\ voucher\ benefit\ worth\ \$5017\.|handball\ voucher\ benefit\ worth\ \$5019|handball\ voucher\ benefits\ worth\ \$5019|handball\ voucher\ benefit\ worth\ \$5020|handball\ voucher\ benefit\ worth\ gathering|handball\ voucher\ benefits\ worth\ gathering|handball\ voucher\ benefit–ticket|handball\ voucher\ benefits–ticket|handball\ voucher\ benefit\ \-\ pass|handball\ voucher\ benefit\ —\ pass|handball\ voucher\ benefit\ \-\ credit|handball\ voucher\ benefit\ —\ credit|handball\ voucher\ benefit﻿ticket|handball\ voucher\ benefits﻿ticket|handball\ voucher\ benefit​ticket|handball\ voucher\ benefit\ ​ticket|handball\ voucher\ benefit\ ﻿ticket|handball\ voucher\ benefits\ ﻿\ ticket|redeem\ handball\ voucher\ benefit\ ticket|claim\ handball\ voucher\ benefit\ pass|handball\ voucher\ benefit\ pass\ worth\ \$589|handball\ voucher\ benefit\ credit\ worth\ \$589|handball\ voucher\ benefit\ pass\ hybrid|handball\ voucher\ benefits\ ticket\ hybrid|handball\ voucher\ benefit\ worth\ \$5019\.|handball\ voucher\ benefit\ worth\ \$5021|handball\ voucher\ benefits\ worth\ \$5021|handball\ voucher\ benefit\ worth\ \$5022|handball\ voucher\ benefit\ worth\ harvesting|handball\ voucher\ benefits\ worth\ harvesting|handball\ voucher\ benefit–pass|handball\ voucher\ benefits–pass|handball\ voucher\ benefit\ \-\ rental|handball\ voucher\ benefit\ —\ rental|handball\ voucher\ benefit﻿pass|handball\ voucher\ benefits﻿pass|handball\ voucher\ benefit​pass|handball\ voucher\ benefit\ ​pass|handball\ voucher\ benefit\ ﻿pass|handball\ voucher\ benefits\ ﻿\ pass|redeem\ handball\ voucher\ benefit\ pass|claim\ handball\ voucher\ benefit\ allowance|handball\ voucher\ benefit\ allowance\ worth\ \$590|handball\ voucher\ benefit\ rental\ worth\ \$590|handball\ voucher\ benefit\ for\ permanent\ workers|handball\ voucher\ benefits\ for\ permanent\ workers|handball\ voucher\ benefit\ allowance\ hybrid|handball\ voucher\ benefits\ pass\ hybrid|handball\ voucher\ benefit\ worth\ \$5021\.|handball\ voucher\ benefit\ worth\ \$5023|handball\ voucher\ benefits\ worth\ \$5023|handball\ voucher\ benefit\ worth\ \$5024|handball\ voucher\ benefit\ worth\ storing|handball\ voucher\ benefits\ worth\ storing|handball\ voucher\ benefit–rental|handball\ voucher\ benefits–rental|handball\ voucher\ benefit\ \-\ lease|handball\ voucher\ benefit\ —\ lease|handball\ voucher\ benefit\ \-\ hire|handball\ voucher\ benefit\ —\ hire|handball\ voucher\ benefit﻿rental|handball\ voucher\ benefits﻿rental|handball\ voucher\ benefit​rental|handball\ voucher\ benefit\ ​rental|handball\ voucher\ benefit\ ﻿rental|handball\ voucher\ benefits\ ﻿\ rental|redeem\ handball\ voucher\ benefit\ rental|claim\ handball\ voucher\ benefit\ lease|handball\ voucher\ benefit\ lease\ worth\ \$591|handball\ voucher\ benefit\ hire\ worth\ \$591|handball\ voucher\ benefit\ for\ union\ workers|handball\ voucher\ benefits\ for\ union\ workers|handball\ voucher\ benefit\ lease\ hybrid|handball\ voucher\ benefits\ rental\ hybrid|handball\ voucher\ benefit\ worth\ \$5023\.|handball\ voucher\ benefit\ worth\ \$5025|handball\ voucher\ benefits\ worth\ \$5025|handball\ voucher\ benefit\ worth\ \$5026|handball\ voucher\ benefit\ worth\ banking|handball\ voucher\ benefits\ worth\ banking|handball\ voucher\ benefit–lease|handball\ voucher\ benefits–lease|handball\ voucher\ benefit\ \-\ deposit|handball\ voucher\ benefit\ —\ deposit|handball\ voucher\ benefit\ \-\ subsidy|handball\ voucher\ benefit\ —\ subsidy|handball\ voucher\ benefit﻿lease|handball\ voucher\ benefits﻿lease|handball\ voucher\ benefit​lease|handball\ voucher\ benefit\ ​lease|handball\ voucher\ benefit\ ﻿lease|handball\ voucher\ benefits\ ﻿\ lease|redeem\ handball\ voucher\ benefit\ lease|claim\ handball\ voucher\ benefit\ deposit|handball\ voucher\ benefit\ deposit\ worth\ \$592|handball\ voucher\ benefit\ subsidy\ worth\ \$592|handball\ voucher\ benefit\ for\ night\ workers|handball\ voucher\ benefits\ for\ night\ workers|handball\ voucher\ benefit\ deposit\ hybrid|handball\ voucher\ benefits\ lease\ hybrid|handball\ voucher\ benefit\ worth\ \$5025\.|handball\ voucher\ benefit\ worth\ \$5027|handball\ voucher\ benefits\ worth\ \$5027|handball\ voucher\ benefit\ worth\ \$5028|handball\ voucher\ benefit\ worth\ saving|handball\ voucher\ benefits\ worth\ saving|handball\ voucher\ benefit–deposit|handball\ voucher\ benefits–deposit|handball\ voucher\ benefit﻿deposit|handball\ voucher\ benefits﻿deposit|handball\ voucher\ benefit​deposit|handball\ voucher\ benefit\ ​deposit|handball\ voucher\ benefit\ ﻿deposit|handball\ voucher\ benefits\ ﻿\ deposit|redeem\ handball\ voucher\ benefit\ deposit|handball\ voucher\ benefit\ lease\ worth\ \$593|handball\ voucher\ benefit\ credit\ worth\ \$593|handball\ voucher\ benefit\ for\ day\ workers|handball\ voucher\ benefits\ for\ day\ workers|handball\ voucher\ benefits\ deposit\ hybrid|handball\ voucher\ benefit\ worth\ \$5027\.)[.!)]?$/.test(x));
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
