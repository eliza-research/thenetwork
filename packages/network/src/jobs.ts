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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:galop\ voucher\ benefit|galop\ voucher\ benefit\ program|galop\ voucher\ provided\ benefit|galop\ voucher\ allowance\ benefit|galop\ voucher\ stipend\ benefit|galop\ voucher\ coverage\ benefit|galop\ voucher\ perk\ benefit\ program|galop\ voucher\ access\ benefit\ program|galop\ voucher\ benefit\ provided|employee\ galop\ voucher\ benefit|galop\ voucher\ benefit\ program\ provided|galop\ voucher\ benefits|galop\ voucher\ benefit\ included|galop\ voucher\ benefit\ package|includes\ galop\ voucher\ benefit|free\ galop\ voucher\ benefit|galop\ voucher\ benefit\-program|galop\-voucher\ benefit\-program|galop\ voucher\ benefit\ plan|galop\ voucher\ benefit\ offered|galop\ voucher\ benefits\ program|galop\ voucher\-benefit|galop\-voucher\ benefit|galop\-voucher\-benefit|galop\ voucher\-benefit\ program|galop\ voucher\ benefits\ package|employee\ galop\ voucher\ benefits|galop\ voucher\ benefits\ included|galop\-voucher\ benefits|galop\ voucher\ benefits\ plan|galop\ voucher\ benefits\ offered|includes\ galop\ voucher\ benefits|free\ galop\ voucher\ benefits|a\ galop\ voucher\ benefit|the\ galop\ voucher\ benefit|\(galop\ voucher\ benefit\)|galop\ voucher\ benefit\?|galop\ voucher\ benefit:|galop\ voucher\ benefits\ program\ provided|galop–voucher\ benefit|a\ galop\ voucher\ benefits|the\ galop\ voucher\ benefits|free\ galop\ voucher\ benefits\ program|includes\ galop\ voucher\ benefit\ program|free\ galop\ voucher\ benefit\ program|galop\ voucher\ benefit\ available|galop\ voucher\ benefits\ available|employee\ galop\ voucher\ benefits\ program|our\ galop\ voucher\ benefit|with\ galop\ voucher\ benefit|galop\ voucher–benefit|galop\ voucher\ benefit\ for\ employees|galop\ voucher\ benefits\ for\ employees|galop\ voucher\ benefit\ for\ all\ employees|galop\ voucher\ benefits\ for\ all\ employees|galop\ voucher\ benefit\ for\ staff|galop\ voucher\ benefits\ for\ staff|galop\ voucher\ benefit\ for\ all\ staff|galop\ voucher\ benefits\ for\ all\ staff|galop—voucher\ benefit|galop\ voucher—benefit|galop—voucher\ benefits|galop\ voucher—benefits|galop–voucher\ benefits|galop\ voucher–benefits|galop\ voucher\-benefits|galop\-voucher\-benefits|galop\ voucher\-benefits\ program|galop\-voucher\ benefits\ program|galop\-voucher\ benefit\ program|galop\-voucher\ benefit\ plan|galop\-voucher\ benefits\ plan|galop\ voucher\ benefit\ programs|galop\ voucher\ benefits\ programs|galop\ voucher\ benefits\-program|galop–voucher\ benefit\ program|galop—voucher\ benefit\ program|a\ galop\ voucher\ benefit\ program|the\ galop\ voucher\ benefit\ program|a\ galop\ voucher\ benefits\ program|galop–voucher–benefit|galop–voucher–benefits|galop—voucher—benefit|galop\ voucher\ benefit\ for\ team|galop\ voucher\ benefits\ for\ team|galop\ voucher\ benefit\ for\ the\ team|galop\ voucher\ benefits\ for\ the\ team|including\ galop\ voucher\ benefit|including\ galop\ voucher\ benefits|includes\ a\ galop\ voucher\ benefit|includes\ the\ galop\ voucher\ benefit|including\ a\ galop\ voucher\ benefit|including\ the\ galop\ voucher\ benefit|your\ galop\ voucher\ benefit|galop\ voucher\ benefit\ packages|galop\ voucher\ benefit\ plans|galop\ voucher\ benefits\ packages|galop\ voucher\ benefits\ plans|galop\ voucher\ benefit\ for\ everyone|galop\ voucher\ benefits\ for\ everyone|galop\ voucher\ benefit\ for\ members|galop\ voucher\ benefit\ for\ workers|galop—voucher—benefits|galop\ voucher\ benefit\ for\ team\ members|galop\ voucher\ benefits\ for\ team\ members|galop\ voucher\ benefit\ for\ colleagues|galop\ voucher\ benefits\ for\ colleagues|galop\ voucher\ benefit\ for\ teammates|galop\ voucher\ benefits\ for\ teammates|galop\ voucher\ benefits\ for\ workers|galop\ voucher\ benefit\ for\ all\ workers|galop\ voucher\ benefit\ for\ personnel|galop\ voucher\ benefits\ for\ personnel|galop\ voucher\ benefits\ for\ all\ workers|galop\ voucher\ benefit\ for\ all\ colleagues|galop\ voucher\ benefit\ for\ all\ teammates|galop\ voucher\ benefits\ for\ all\ teammates|galop\ voucher\ benefit\ for\ all\ personnel|galop\ voucher\ benefits\ for\ all\ personnel|galop\ voucher\ benefits\ for\ all\ members|galop\ voucher\ benefit\ for\ all\ members|galop\ voucher\ benefit\ program\ for\ employees|galop\ voucher\ benefits\ program\ for\ employees|galop\ voucher\ benefit\ plan\ for\ staff|galop\ voucher\ benefits\ plan\ for\ staff|galop\ voucher\ benefit\ program\ for\ staff|galop\ voucher\ benefit\ plan\ for\ employees|galop\ voucher\ benefits\ program\ for\ staff|galop\ voucher\ benefits\ plan\ for\ employees|galop\ voucher\ benefit\ for\ our\ staff|galop\ voucher\ benefits\ for\ our\ staff|galop\ voucher\ benefit\ for\ our\ team|galop\ voucher\ benefits\ for\ our\ team|galop\ voucher\ benefit\ for\ our\ employees|employee\ galop\ voucher\ benefit\ program|employee\ galop\ voucher\ benefit\ plan|employees\ galop\ voucher\ benefit\ program|staff\ galop\ voucher\ benefit\ program|monthly\ galop\ voucher\ benefit|monthly\ galop\ voucher\ benefits|monthly\ galop\ voucher\ benefit\ program|monthly\ galop\ voucher\ benefits\ program|monthly\ galop\ voucher\ benefit\ plan|monthly\ galop\ voucher\ benefits\ plan|free\ galop\ voucher\ benefit\ plan|free\ galop\ voucher\ benefits\ plan|galop\ voucher\ benefit\ plan\ provided|galop\ voucher\ benefits\ plan\ provided|galop\ voucher\ benefit\ package\ provided|our\ galop\ voucher\ benefits|galop\-voucher\ benefit\ for\ staff|galop\-voucher\ benefits\ for\ staff|galop\-voucher\ benefit\ for\ employees|galop\-voucher\ benefit\ for\ team|galop\-voucher\ benefit\ for\ all\ employees|galop\-voucher\ benefit\ for\ all\ staff|galop\ voucher\ benefit\ for\ contractors|galop\ voucher\ benefits\ for\ contractors|galop\ voucher\ benefit\ scheme|galop\ voucher\ benefits\ scheme|a\ galop\-voucher\-benefit|a\ galop\-voucher\ benefit|a\ galop\ voucher\-benefit|the\ galop\-voucher\-benefit|the\ galop\-voucher\ benefits|the\ galop\ voucher\-benefits|the\ galop\-voucher\-benefits|galop\-voucher\ benefits\ programs|galop\-voucher\-benefits\ programs|galop\ voucher\-benefits\ programs|annual\ galop\ voucher\ benefit|annual\ galop\ voucher\ benefits|annual\ galop\ voucher\ benefit\ program|annual\ galop\ voucher\ benefit\ plan|galop\ voucher\ benefit\ for\ interns|galop\ voucher\ benefits\ for\ interns|galop\ voucher\ benefit\ program\ for\ interns|generous\ galop\ voucher\ benefit|generous\ galop\ voucher\ benefits|galop\ voucher\ benefit\ for\ you|galop\ voucher\ benefits\ for\ you|with\ a\ galop\ voucher\ benefit|with\ a\ galop\ voucher\ benefits|galop\ voucher\ benefit\ program\ for\ team|galop\ voucher\ benefits\ program\ for\ team|galop\ voucher\ benefit\ plan\ for\ team|galop\ voucher\ benefits\ plan\ for\ team|galop\ voucher\ benefit\ program\ for\ the\ team|galop\ voucher\ benefit\ plan\ for\ the\ team|galop\ voucher\ benefit\ program\ for\ our\ team|galop\ voucher\ benefit\ plan\ for\ our\ team|galop\ voucher\ benefit\ package\ for\ team|galop\ voucher\ benefits\ package\ for\ team|galop\ voucher\ benefit\ programs\ for\ team|galop\ voucher\ benefit\ plans\ for\ team|galop\ voucher\ benefit\ for\ new\ hires|galop\ voucher\ benefits\ for\ new\ hires|galop\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ galop\ voucher\ benefit|quarterly\ galop\ voucher\ benefits|quarterly\ galop\ voucher\ benefit\ program|quarterly\ galop\ voucher\ benefit\ plan|galop\ vouchers\ benefit|galop\ vouchers\ benefits|galop\ voucher\ benefit\ monthly|galop\ voucher\ benefits\ monthly|wellness\ galop\ voucher\ benefit|galop\ voucher\ benefit\.\.\.|galop\ voucher\ benefit\ program\ for\ all\ employees|galop\ voucher\ benefit\ plan\ for\ all\ staff|galop\ voucher\ benefit\ package\ for\ employees|galop\ voucher\ benefit\ program\ for\ contractors|galop\ voucher\ benefit\ scheme\ for\ employees|galop\ voucher\ benefit\ for\ all\ team\ members|galop\ voucher\ benefit\ available\ for\ employees|galop\ voucher\ benefit\ included\ for\ staff|galop\ voucher\ benefit\ stipend|galop\ voucher\ benefit\ of\ \$100|galop\ voucher\ benefits\ program\ for\ all\ employees|galop\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ galop\ voucher\ benefit|free\ monthly\ galop\ voucher\ benefits|monthly\ free\ galop\ voucher\ benefit|free\ weekly\ galop\ voucher\ benefit|free\ annual\ galop\ voucher\ benefit|free\ quarterly\ galop\ voucher\ benefit|weekly\ galop\ voucher\ benefit|weekly\ galop\ voucher\ benefits|daily\ galop\ voucher\ benefit|daily\ galop\ voucher\ benefits|generous\ galop\ voucher\ benefit\ program|generous\ galop\ voucher\ benefits\ program|generous\ galop\ voucher\ benefit\ plan|generous\ galop\ voucher\ benefit\ package|monthly\ galop\ voucher\ benefit\ package|monthly\ galop\ voucher\ benefits\ package|annual\ galop\ voucher\ benefit\ package|quarterly\ galop\ voucher\ benefit\ package|weekly\ galop\ voucher\ benefit\ package|monthly\ galop\ voucher\ stipend\ benefit|galop\ voucher\ benefit\ entitlement|galop\ voucher\ benefits\ entitlement|galop\ voucher\ benefit\ offer|galop\ voucher\ benefits\ offer|galop\ voucher\ benefit\ perk|galop\ voucher\ benefits\ perk|galop\ voucher\ benefit\ available\ for\ staff|galop\ voucher\ benefit\ \(included\)|galop\ voucher\ benefits\ \(included\)|free\ galop\ voucher\ benefit\ for\ staff|free\ galop\ voucher\ benefits\ for\ staff|free\ galop\ voucher\ benefit\ for\ employees|free\ galop\ voucher\ benefits\ for\ employees|free\ galop\ voucher\ benefit\ for\ team|free\ galop\ voucher\ benefit\ for\ all\ staff|free\ galop\ voucher\ benefit\ for\ our\ staff|free\ galop\ voucher\ benefit\ for\ our\ team|our\ galop\ voucher\ benefit\ program|our\ galop\ voucher\ benefits\ program|our\ galop\ voucher\ benefit\ plan|our\ galop\ voucher\ benefits\ plan|our\ galop\ voucher\ benefit\ package|our\ galop\ voucher\ benefits\ package|your\ galop\ voucher\ benefit\ program|your\ galop\ voucher\ benefit\ plan|galop\ voucher\ benefit\ for\ remote\ staff|galop\ voucher\ benefits\ for\ remote\ staff|galop\ voucher\ benefit\ for\ remote\ employees|galop\ voucher\ benefits\ for\ remote\ employees|galop\ voucher\ benefit\ for\ remote\ team|galop\ voucher\ benefit\ for\ remote\ workers|galop\ voucher\ benefit\ for\ remote\ team\ members|remote\ galop\ voucher\ benefit|remote\ galop\ voucher\ benefits|remote\ galop\ voucher\ benefit\ program|galop\ voucher\ benefit\ for\ hybrid\ staff|galop\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ galop\ voucher\ benefit|galop\ voucher\ benefit\ for\ on\-site\ staff|staff\ galop\ voucher\ benefit|staff\ galop\ voucher\ benefits|galop\ voucher\ benefit\ schemes|galop\ voucher\ benefits\ schemes|galop\ voucher\ benefit\ of\ \$50|galop\ voucher\ benefits\ of\ \$50|galop\ voucher\ benefit\ of\ \$25|galop\ voucher\ benefit\ of\ \$200|monthly\ free\ galop\ voucher\ benefits|free\ monthly\ galop\ voucher\ benefit\ program|with\ galop\ voucher\ benefits|with\ the\ galop\ voucher\ benefit|with\ the\ galop\ voucher\ benefits|our\ galop\ voucher\ benefit\ for\ staff|our\ galop\ voucher\ benefits\ for\ staff|our\ galop\ voucher\ benefit\ for\ employees|our\ galop\ voucher\ benefit\ for\ team|your\ galop\ voucher\ benefit\ for\ staff|galop\ voucher\ benefits\ provided|galop\ voucher\ benefit\ provided\ for\ staff|weekly\ galop\ voucher\ benefit\ program|weekly\ galop\ voucher\ benefits\ program|weekly\ galop\ voucher\ benefit\ plan|daily\ galop\ voucher\ benefit\ program|galop\ voucher\ benefit\ for\ part\-timers|galop\ voucher\ benefits\ for\ part\-timers|galop\ voucher\ benefit\ for\ part\-time\ staff|galop\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ galop\ voucher\ benefit|complimentary\ galop\ voucher\ benefits|galop\ voucher\ benefit\ for\ vendors|galop\ voucher\ benefits\ for\ vendors|galop\ voucher\ benefit\ onsite|galop\ voucher\ benefits\ onsite|galop\ voucher\ benefit\ on\-site|galop\ voucher\ benefit\ for\ seasonal\ staff|galop\ voucher\ benefits\ for\ seasonal\ staff|galop\ voucher\ benefit\ for\ temporary\ staff|galop\ voucher\ benefits\ for\ temporary\ staff|galop\ voucher\ benefit\ for\ contract\ staff|galop\ voucher\ benefits\ for\ contract\ staff|galop\ voucher\ benefits\ for\ on\-site\ staff|galop\ voucher\ benefits\ for\ on\-site\ employees|galop\ voucher\ benefits\ for\ hybrid\ staff|galop\ voucher\ benefits\ for\ hybrid\ employees|galop\ voucher\ benefit\ for\ hybrid\ team|galop\ voucher\ benefits\ for\ hybrid\ team|galop\ voucher\ benefits\ for\ remote\ workers|galop\ voucher\ benefit\ for\ on\-site\ team|galop\ voucher\ benefits\ for\ on\-site\ team|galop\ voucher\ benefit\ for\ on\-site\ workers|galop\ voucher\ benefits\ for\ on\-site\ workers|galop\ voucher\ benefit\ included\ for\ everyone|galop\ voucher\ benefits\ included\ for\ everyone|galop\ voucher\ benefit\ \(free\)|galop\ voucher\ benefits\ \(free\)|galop\ voucher\ benefit\ for\ seasonal\ employees|galop\ voucher\ benefit\ for\ temporary\ employees|seasonal\ galop\ voucher\ benefit|temporary\ galop\ voucher\ benefit|galop\ voucher\ benefit\ for\ seasonal\ workers|galop\ voucher\ benefits\ for\ seasonal\ workers|galop\ voucher\ benefit\ for\ contract\ workers|galop\ voucher\ benefits\ for\ contract\ workers|galop\ voucher\ benefit\ for\ hybrid\ workers|galop\ voucher\ benefits\ for\ hybrid\ workers|galop\ voucher\ benefit\ options|galop\ voucher\ benefits\ options|galop\ voucher\ benefit\ option|galop\ voucher\ benefit\ for\ volunteers|galop\ voucher\ benefits\ for\ volunteers|galop\ voucher\ benefits\?|galop\ voucher\ benefits:|galop\ voucher\ benefits\.|galop\ voucher\ benefits!|galop\ voucher\ benefits\)|galop\ voucher\ benefit\ included\ for\ all|employees\ galop\ voucher\ benefit|employees\ galop\ voucher\ benefits|a\ galop\ voucher\ benefit\ for\ employees|a\ galop\ voucher\ benefit\ for\ staff|the\ galop\ voucher\ benefit\ for\ employees|the\ galop\ voucher\ benefit\ for\ staff|galop\ voucher\ benefit\ for\ the\ whole\ team|galop\ voucher\ benefits\ for\ the\ whole\ team|galop\ voucher\ benefit\ for\ everybody|galop\ voucher\ benefits\ for\ everybody|paid\ galop\ voucher\ benefit|paid\ galop\ voucher\ benefits|galop\ voucher\ benefit\ reimbursement|galop\ voucher\ benefits\ reimbursement|galop\ voucher\ benefit\ for\ new\ staff|galop\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ galop\ voucher\ benefit|includes\ generous\ galop\ voucher\ benefit|galop\ voucher\ benefit\ for\ new\ employees|galop\ voucher\ benefits\ for\ new\ employees|galop\ voucher\ benefit\ for\ all|galop\ voucher\ benefits\ for\ all|galop\ voucher\ benefit\ for\ the\ staff|galop\ voucher\ benefits\ for\ the\ staff|galop\ voucher\ benefit\ for\ the\ employees|galop\ voucher\ benefits\ for\ the\ employees|galop\ voucher\ benefit\ for\ people|galop\ voucher\ benefits\ for\ people|galop\ voucher\ benefit\ for\ the\ office|galop\ voucher\ benefits\ for\ the\ office|offers\ galop\ voucher\ benefit|offers\ galop\ voucher\ benefits|galop\ voucher\ benefit\ at\ no\ cost|galop\ voucher\ benefits\ at\ no\ cost|galop\ voucher\ benefit\ annually|galop\ voucher\ benefits\ annually|galop\ voucher\ benefit\ yearly|galop\ voucher\ benefits\ yearly|galop\ voucher\ benefit\ for\ staff\ members|galop\ voucher\ benefits\ for\ staff\ members|galop\ voucher\ benefit\ of\ \$75|galop\ voucher\ benefit\ of\ \$150|galop\ voucher\ benefit\ of\ \$1000|yearly\ galop\ voucher\ benefit|yearly\ galop\ voucher\ benefits|we\ offer\ a\ galop\ voucher\ benefit|we\ offer\ galop\ voucher\ benefit|galop\ voucher\ benefit\ applies|galop\ voucher\ benefits\ apply|galop\ voucher\ benefit\ eligibility|galop\ voucher\ benefits\ eligibility|galop\ voucher\ benefit\ for\ freelancers|galop\ voucher\ benefits\ for\ freelancers|galop\ voucher\ benefit\ for\ gig\ workers|galop\ voucher\ benefit\ for\ shift\ workers|galop\ voucher\ benefit\ for\ night\ staff|galop\ voucher\ benefit\ for\ weekend\ staff|galop\ voucher\ benefit\ for\ hourly\ staff|galop\ voucher\ benefit\ for\ managers|galop\ voucher\ benefit\ for\ directors|galop\ voucher\ benefit\ for\ drivers|galop\ voucher\ benefit\ for\ nurses|galop\ voucher\ benefit\ for\ trainees|galop\ voucher\ benefit\ for\ part\-time\ workers|galop\ voucher\ benefits\ for\ part\-time\ workers|galop\ voucher\ benefit\ for\ full\-time\ workers|galop\ voucher\ benefits\ for\ full\-time\ workers|galop\ voucher\ benefit\ for\ our\ contractors|galop\ voucher\ benefits\ for\ our\ contractors|galop\ voucher\ benefit\ of\ \$250|galop\ voucher\ benefit\ of\ \$300|galop\ voucher\ benefit\ worth\ \$100|galop\ voucher\ benefit\ worth\ \$500|galop\ voucher\ benefit\ up\ to\ \$100|galop\ voucher\ benefits\ up\ to\ \$100|galop\ voucher\ benefit\ \(monthly\)|galop\ voucher\ benefits\ \(monthly\)|galop\ voucher\ benefit\ \(remote\)|galop\ voucher\ benefit\ \(for\ employees\)|galop\ voucher\ benefit\ subsidy|galop\ voucher\ benefit\ discount|galop\ voucher\ benefit\ voucher|subsidized\ galop\ voucher\ benefit|subsidized\ galop\ voucher\ benefits|company\ galop\ voucher\ benefit|company\ galop\ voucher\ benefits|galop\ voucher\ benefit\ –\ program|galop\ voucher\ benefit\ –\ included|galop\ voucher\ benefit!!|galop\ voucher\ benefits!!|galop\ voucher\ benefit!\?|galop\ voucher\ benefit\ for\ students|galop\ voucher\ benefits\ for\ students|galop\ voucher\ benefit\ for\ learners|galop\ voucher\ benefits\ for\ learners|galop\ voucher\ benefit\ for\ pupils|galop\ voucher\ benefit\ for\ teachers|galop\ voucher\ benefit\ for\ parents|galop\ voucher\ benefit\ for\ graduates|galop\ voucher\ benefit\ for\ alumni|galop\ voucher\ benefit\ for\ a\ student|student\ galop\ voucher\ benefit|student\ galop\ voucher\ benefits|galop\ voucher\ benefit\ credit|galop\ voucher\ benefits\ credit|galop\ voucher\ benefit\ credits|galop\ voucher\ benefit\ worth\ \$250|galop\ voucher\ benefits\ worth\ \$250|galop\ voucher\ benefit\ worth\ \$50|galop\ voucher\ benefit\ worth\ \$200|galop\ voucher\ benefit\ worth\ \$75|galop\ voucher\ benefit\ worth\ \$150|galop\ voucher\ benefit\ of\ \$500|galop\ voucher\ benefits\ of\ \$500|galop\ voucher\ benefit\ up\ to\ \$250|galop\ voucher\ benefits\ up\ to\ \$250|galop\ voucher\ benefit\ allowance|galop\ voucher\ benefits\ allowance|galop\ voucher\ benefit\ cashback|galop\ voucher\ benefit\ rebate|galop\ voucher\ benefit\ refund|galop\ voucher\ benefit\-programs|galop\ voucher\ benefits\-programs|galop\ voucher\ benefit\-plans|galop\ voucher\ benefit\-packages|galop\ voucher\ benefit–program|galop\ voucher\ benefit–programs|galop\ voucher\ benefit–plan|galop\ voucher\ benefit–plans|galop\ voucher\ benefit–package|galop\ voucher\ benefit–packages|galop\ voucher\ benefits–program|galop\ voucher\ benefits–programs|galop\ voucher\ benefit—program|galop\ voucher\ benefit—programs|galop\ voucher\ benefit—plan|galop\ voucher\ benefit—package|galop\ voucher\ benefit\ \(staff\)|galop\ voucher\ benefits\ \(staff\)|galop\ voucher\ benefit\ \(employees\)|galop\ voucher\ benefit\ \(team\)|galop\ voucher\ benefit\ \(all\ staff\)|galop\ voucher\ benefit\ \(everyone\)|galop\ voucher\ benefit\ \(for\ staff\)|no\ galop\ voucher\ benefit|no\ galop\ voucher\ benefits|galop\ voucher\ benefit\ policy|galop\ voucher\ benefits\ policy|galop\ voucher\ benefit\ policies|galop\ voucher\ benefits–plan|galop\ voucher\ benefits–plans|galop\ voucher\ benefits–package|galop\ voucher\ benefits–packages|galop\ voucher\ benefits—program|galop\ voucher\ benefits—programs|galop\ voucher\ benefits—plan|galop\ voucher\ benefits—plans|galop\ voucher\ benefits—package|galop\ voucher\ benefits—packages|galop\ voucher\ benefit—plans|galop\ voucher\ benefit—packages|galop\ voucher\ benefit\-perk|galop\ voucher\ benefit\-perks|galop\ voucher\ benefits\-perk|galop\ voucher\ benefit\-scheme|galop\ voucher\ benefit\-schemes|galop\ voucher\ benefit\-option|galop\ voucher\ benefit\-options|galop\ voucher\ benefit\-policy|galop\ voucher\ benefit\-policies|galop\ voucher\ benefit\-entitlement|galop\ voucher\ benefit\-reimbursement|galop\ voucher\ benefit\-stipend|galop\ voucher\ benefit\-allowance|a\ galop\ voucher\ benefit\ plan|a\ galop\ voucher\ benefit\ plans|a\ galop\ voucher\ benefit\ package|a\ galop\ voucher\ benefit\ packages|a\ galop\ voucher\ benefits\ plan|a\ galop\ voucher\ benefits\ package|a\ galop\ voucher\ benefit\ perk|a\ galop\ voucher\ benefit\ scheme|a\ galop\ voucher\ benefit\ policy|the\ galop\ voucher\ benefit\ plan|the\ galop\ voucher\ benefit\ package|the\ galop\ voucher\ benefits\ plan|the\ galop\ voucher\ benefits\ package|the\ galop\ voucher\ benefit\ perk|the\ galop\ voucher\ benefit\ scheme|galop\ voucher\ benefit\ today|galop\ voucher\ benefits\ today|galop\ voucher\ benefit\ now|galop\ voucher\ benefits\ now|galop\ voucher\ benefit\ plan\ today|galop\ voucher\ benefit\ program\ today|galop\ voucher\ benefit\ of\ \$400|galop\ voucher\ benefits\ of\ \$400|galop\ voucher\ benefit\ worth\ \$400|galop\ voucher\ benefits\ worth\ \$400|galop\ voucher\ benefit\ up\ to\ \$400|galop\ voucher\ benefits\ up\ to\ \$400|galop\ voucher\ benefit\ of\ \$600|galop\ voucher\ benefits\ of\ \$600|galop\ voucher\ benefit\ worth\ \$600|galop\ voucher\ benefits\ worth\ \$600|galop\ voucher\ benefit\ up\ to\ \$600|galop\ voucher\ benefits\ up\ to\ \$600|galop\ voucher\ benefit\ of\ \$800|galop\ voucher\ benefits\ of\ \$800|galop\ voucher\ benefit\ worth\ \$800|galop\ voucher\ benefits\ worth\ \$800|galop\ voucher\ benefit\ up\ to\ \$800|galop\ voucher\ benefits\ up\ to\ \$800|galop\ voucher\ benefit\ for\ dads|galop\ voucher\ benefits\ for\ dads|galop\ voucher\ benefit\ for\ fathers|galop\ voucher\ benefits\ for\ fathers|galop\ voucher\ benefits\ for\ parents|galop\ voucher\ benefit\ for\ crew|galop\ voucher\ benefits\ for\ crew|galop\ voucher\ benefit\ for\ aides|galop\ voucher\ benefits\ for\ aides|galop\ voucher\ benefit\ for\ temps|galop\ voucher\ benefits\ for\ temps|galop\ voucher\ benefit\ for\ helpers|galop\ voucher\ benefits\ for\ helpers|galop\ voucher\ benefit\ for\ apprentices|galop\ voucher\ benefits\ for\ apprentices|galop\ voucher\ benefit\ for\ applicants|galop\ voucher\ benefits\ for\ applicants|galop\ voucher\ benefit\ for\ candidates|galop\ voucher\ benefits\ for\ candidates|galop\ voucher\ benefit\ for\ executives|galop\ voucher\ benefits\ for\ executives|galop\ voucher\ benefit\ bonus|galop\ voucher\ benefits\ bonus|galop\ voucher\ benefit\ grant|galop\ voucher\ benefits\ grant|galop\ voucher\ benefit\ points|galop\ voucher\ benefits\ points|galop\ voucher\ benefit\ reward|galop\ voucher\ benefits\ reward|galop\ voucher\ benefit\ coverage|galop\ voucher\ benefits\ coverage|galop\ voucher\ benefit\ fund|galop\ voucher\ benefits\ fund|galop\ voucher\ benefit\ support|galop\ voucher\ benefits\ support|additional\ galop\ voucher\ benefit|additional\ galop\ voucher\ benefits|extra\ galop\ voucher\ benefit|extra\ galop\ voucher\ benefits|galop\ voucher\ benefit\ \$400|galop\ voucher\ benefits\ \$400|galop\ voucher\ benefit\ \$600|galop\ voucher\ benefits\ \$600|galop\ voucher\ benefit\ \$800|galop\ voucher\ benefits\ \$800|galop\ voucher\ benefit\ \$900|galop\ voucher\ benefits\ \$900|galop\ voucher\ benefit\ of\ \$900|galop\ voucher\ benefits\ of\ \$900|galop\ voucher\ benefit\ worth\ \$900|galop\ voucher\ benefits\ worth\ \$900|galop\ voucher\ benefit\ up\ to\ \$900|galop\ voucher\ benefits\ up\ to\ \$900|galop\ voucher\ benefit\ for\ moms|galop\ voucher\ benefits\ for\ moms|galop\ voucher\ benefit\ for\ mothers|galop\ voucher\ benefits\ for\ mothers|galop\ voucher\ benefit\ for\ kids|galop\ voucher\ benefits\ for\ kids|galop\ voucher\ benefit\ for\ children|galop\ voucher\ benefits\ for\ children|galop\ voucher\ benefit\ for\ seniors|galop\ voucher\ benefits\ for\ seniors|galop\ voucher\ benefit\ for\ retirees|galop\ voucher\ benefits\ for\ retirees|galop\ voucher\ benefit\ for\ veterans|galop\ voucher\ benefits\ for\ veterans|galop\ voucher\ benefit\ for\ spouses|galop\ voucher\ benefits\ for\ spouses|galop\ voucher\ benefit\ for\ partners|galop\ voucher\ benefits\ for\ partners|galop\ voucher\ benefit\ for\ families|galop\ voucher\ benefits\ for\ families|galop\ voucher\ benefit\ for\ dependents|galop\ voucher\ benefits\ for\ dependents|galop\ voucher\ benefit\ card|galop\ voucher\ benefits\ card|galop\ voucher\ benefit\ pass|galop\ voucher\ benefits\ pass|galop\ voucher\ benefit\ access|galop\ voucher\ benefits\ access|galop\ voucher\ benefit\ entry|galop\ voucher\ benefits\ entry|galop\ voucher\ benefit\ \$1000|galop\ voucher\ benefits\ \$1000|galop\ voucher\ benefit\ worth\ \$1000|galop\ voucher\ benefits\ worth\ \$1000|galop\ voucher\ benefit\ up\ to\ \$1000|galop\ voucher\ benefits\ up\ to\ \$1000|galop\ voucher\ benefit\ \$125|galop\ voucher\ benefits\ \$125|galop\ voucher\ benefit\ \$175|galop\ voucher\ benefits\ \$175|galop\ voucher\ benefit\ for\ grandparents|galop\ voucher\ benefits\ for\ grandparents|galop\ voucher\ benefit\ for\ toddlers|galop\ voucher\ benefits\ for\ toddlers|galop\ voucher\ benefit\ for\ infants|galop\ voucher\ benefits\ for\ infants|galop\ voucher\ benefit\ for\ babies|galop\ voucher\ benefits\ for\ babies|galop\ voucher\ benefit\ for\ teens|galop\ voucher\ benefits\ for\ teens|galop\ voucher\ benefit\ for\ teenagers|galop\ voucher\ benefits\ for\ teenagers|galop\ voucher\ benefit\ for\ adults|galop\ voucher\ benefits\ for\ adults|galop\ voucher\ benefit\ for\ women|galop\ voucher\ benefits\ for\ women|galop\ voucher\ benefit\ for\ men|galop\ voucher\ benefits\ for\ men|galop\ voucher\ benefit\ for\ girls|galop\ voucher\ benefits\ for\ girls|galop\ voucher\ benefit\ for\ boys|galop\ voucher\ benefits\ for\ boys|galop\ voucher\ benefit\ ticket|galop\ voucher\ benefits\ ticket|galop\ voucher\ benefits\ voucher|galop\ voucher\ benefit\ membership|galop\ voucher\ benefits\ membership|galop\ voucher\ benefit\ subscription|galop\ voucher\ benefits\ subscription|galop\ voucher\ benefit\ \$1500|galop\ voucher\ benefits\ \$1500|galop\ voucher\ benefit\ worth\ \$1500|galop\ voucher\ benefits\ worth\ \$1500|galop\ voucher\ benefit\ up\ to\ \$1500|galop\ voucher\ benefits\ up\ to\ \$1500|galop\ voucher\ benefit\ \$225|galop\ voucher\ benefits\ \$225|galop\ voucher\ benefit\ \$275|galop\ voucher\ benefits\ \$275|galop\ voucher\ benefit\ is\ included|galop\ voucher\ benefits\ are\ included|galop\ voucher\ benefit\ is\ provided|galop\ voucher\ benefits\ are\ provided|galop\ voucher\ benefit\ \-\ included|galop\ voucher\ benefits\ \-\ included|galop\ voucher\ benefit\ \-\ provided|galop\ voucher\ benefits\ \-\ provided|a\ monthly\ galop\ voucher\ benefit|a\ monthly\ galop\ voucher\ benefits|the\ monthly\ galop\ voucher\ benefit|galop\ voucher\ benefit\ per\ month|galop\ voucher\ benefits\ per\ month|galop\ voucher\ benefit\ per\ year|galop\ voucher\ benefits\ per\ year|galop\ voucher\ benefit\ \(worth\ \$100\)|galop\ voucher\ benefits\ \(worth\ \$100\)|galop\ voucher\ benefit\ \&\ more|galop\ voucher\ benefits\ \&\ more|galop\ voucher\ benefit\ from\ day\ one|galop\ voucher\ benefits\ from\ day\ one|galop\ voucher\ benefit\ for\ every\ employee|galop\ voucher\ benefits\ for\ every\ employee|galop\ voucher\ benefit\ for\ each\ employee|galop\ voucher\ benefits\ for\ each\ employee|galop\ voucher\ benefit\ for\ every\ worker|galop\ voucher\ benefits\ for\ every\ worker|galop\ voucher\ benefit\ for\ each\ worker|galop\ voucher\ benefits\ for\ each\ worker|galop\ voucher\ benefit\ for\ employee|galop\ voucher\ benefits\ for\ employee|galop\ voucher\ benefit\ for\ worker|galop\ voucher\ benefits\ for\ worker|galop\ voucher\ benefit\ for\ all\ the\ staff|galop\ voucher\ benefits\ for\ all\ the\ staff|galop\ voucher\ benefit\ for\ all\ the\ employees|galop\ voucher\ benefits\ for\ all\ the\ employees|galop\ voucher\ benefit\ perks|galop\ voucher\ benefits\ perks|galop\ voucher\ benefit\ weekly|galop\ voucher\ benefits\ weekly|galop\ voucher\ benefit\ \$700|galop\ voucher\ benefits\ \$700|galop\ voucher\ benefit\ \$500|galop\ voucher\ benefits\ \$500|galop\ voucher\ benefit\ worth\ \$950|galop\ voucher\ benefits\ worth\ \$950|galop\ voucher\ benefit\ worth\ \$700|galop\ voucher\ benefits\ worth\ \$700|galop\ voucher\ benefit\ up\ to\ \$700|galop\ voucher\ benefits\ up\ to\ \$700|galop\ voucher\ benefit\ for\ sons|galop\ voucher\ benefits\ for\ sons|galop\ voucher\ benefit\ for\ daughters|galop\ voucher\ benefits\ for\ daughters|galop\ voucher\ benefit\ for\ siblings|galop\ voucher\ benefits\ for\ siblings|galop\ voucher\ benefit\ for\ brothers|galop\ voucher\ benefits\ for\ brothers|galop\ voucher\ benefit\ for\ sisters|galop\ voucher\ benefits\ for\ sisters|galop\ voucher\ benefit\ for\ husbands|galop\ voucher\ benefits\ for\ husbands|galop\ voucher\ benefit\ for\ wives|galop\ voucher\ benefits\ for\ wives|galop\ voucher\ benefit\ for\ grandchildren|galop\ voucher\ benefits\ for\ grandchildren|galop\ voucher\ benefit\ for\ nieces|galop\ voucher\ benefits\ for\ nieces|galop\ voucher\ benefit\ for\ nephews|galop\ voucher\ benefits\ for\ nephews|galop\ voucher\ benefit\ for\ uncles|galop\ voucher\ benefits\ for\ uncles|galop\ voucher\ benefit\ for\ aunts|galop\ voucher\ benefits\ for\ aunts|galop\ voucher\ benefit\ for\ cousins|galop\ voucher\ benefits\ for\ cousins|galop\ voucher\ benefit\ wallet|galop\ voucher\ benefits\ wallet|galop\ voucher\ benefit\ gift|galop\ voucher\ benefits\ gift|galop\ voucher\ benefit\ coupon|galop\ voucher\ benefits\ coupon|galop\ voucher\ benefit\ deal|galop\ voucher\ benefits\ deal|galop\ voucher\ benefit\ credit\ card|galop\ voucher\ benefits\ credit\ card|galop\ voucher\ benefit\ gift\ card|galop\ voucher\ benefits\ gift\ card|galop\ voucher\ benefit\ \$2000|galop\ voucher\ benefits\ \$2000|galop\ voucher\ benefit\ worth\ \$2000|galop\ voucher\ benefits\ worth\ \$2000|galop\ voucher\ benefit\ up\ to\ \$2000|galop\ voucher\ benefits\ up\ to\ \$2000|galop\ voucher\ benefit\ \$325|galop\ voucher\ benefits\ \$325|galop\ voucher\ benefit\ \$375|galop\ voucher\ benefits\ \$375|galop\ voucher\ benefit…|galop\ voucher\ benefits…|galop\ voucher\ benefit\ …|galop\ voucher\ benefits\ …|galop\ voucher\ benefit\-|galop\ voucher\ benefits\-|galop\ voucher\ benefit\ \-|galop\ voucher\ benefits\ \-|galop\ voucher\ benefit–|galop\ voucher\ benefits–|galop\ voucher\ benefit—|galop\ voucher\ benefits—|galop\ voucher\ benefit\ wallet\ for\ employees|galop\ voucher\ benefits\ wallet\ for\ employees|galop\ voucher\ benefit\ wallet\ for\ staff|galop\ voucher\ benefits\ wallet\ for\ staff|galop\ voucher\ benefit\ for\ in\-laws|galop\ voucher\ benefits\ for\ in\-laws|galop\ voucher\ benefit\ for\ stepchildren|galop\ voucher\ benefits\ for\ stepchildren|galop\ voucher\ benefit\ for\ stepkids|galop\ voucher\ benefits\ for\ stepkids|galop\ voucher\ benefit\ for\ foster\ children|galop\ voucher\ benefits\ for\ foster\ children|galop\ voucher\ benefit\ for\ adopted\ children|galop\ voucher\ benefits\ for\ adopted\ children|galop\ voucher\ benefit\ for\ godchildren|galop\ voucher\ benefits\ for\ godchildren|galop\ voucher\ benefit\ for\ grandsons|galop\ voucher\ benefits\ for\ grandsons|galop\ voucher\ benefit\ for\ granddaughters|galop\ voucher\ benefits\ for\ granddaughters|galop\ voucher\ benefit\ for\ great\-grandchildren|galop\ voucher\ benefits\ for\ great\-grandchildren|galop\ voucher\ benefit\ for\ parents\-in\-law|galop\ voucher\ benefits\ for\ parents\-in\-law|galop\ voucher\ benefit\ for\ mothers\-in\-law|galop\ voucher\ benefits\ for\ mothers\-in\-law|galop\ voucher\ benefit\ for\ fathers\-in\-law|galop\ voucher\ benefits\ for\ fathers\-in\-law|galop\ voucher\ benefit\ for\ sisters\-in\-law|galop\ voucher\ benefits\ for\ sisters\-in\-law|galop\ voucher\ benefit\ for\ brothers\-in\-law|galop\ voucher\ benefits\ for\ brothers\-in\-law|galop\ voucher\ benefit\ check|galop\ voucher\ benefits\ check|galop\ voucher\ benefit\ payout|galop\ voucher\ benefits\ payout|galop\ voucher\ benefit\ app|galop\ voucher\ benefits\ app|galop\ voucher\ benefit\ portal|galop\ voucher\ benefits\ portal|galop\ voucher\ benefit\ account|galop\ voucher\ benefits\ account|galop\ voucher\ benefit\ balance|galop\ voucher\ benefits\ balance|galop\ voucher\ benefit\ \$2500|galop\ voucher\ benefits\ \$2500|galop\ voucher\ benefit\ worth\ \$2500|galop\ voucher\ benefits\ worth\ \$2500|galop\ voucher\ benefit\ up\ to\ \$2500|galop\ voucher\ benefits\ up\ to\ \$2500|galop\ voucher\ benefit\ \$100|galop\ voucher\ benefits\ \$100|galop\ voucher\ benefit\ \$425|galop\ voucher\ benefits\ \$425|galop\ voucher\ benefit\ \$475|galop\ voucher\ benefits\ \$475|galop\ voucher\ benefit\ each\ month|galop\ voucher\ benefits\ each\ month|galop\ voucher\ benefit\ every\ month|galop\ voucher\ benefits\ every\ month|galop\ voucher\ benefit\ each\ year|galop\ voucher\ benefits\ each\ year|galop\ voucher\ benefit\ every\ year|galop\ voucher\ benefits\ every\ year|galop\ voucher\ benefit\ each\ week|galop\ voucher\ benefits\ each\ week|galop\ voucher\ benefit\ every\ week|galop\ voucher\ benefits\ every\ week|galop\ voucher\ benefit\ each\ day|galop\ voucher\ benefits\ each\ day|galop\ voucher\ benefit\ every\ day|galop\ voucher\ benefits\ every\ day|galop\ voucher\ benefit\ per\ week|galop\ voucher\ benefits\ per\ week|galop\ voucher\ benefit\ per\ day|galop\ voucher\ benefits\ per\ day|galop\ voucher\ benefit;|galop\ voucher\ benefits;|galop\ voucher\ benefit,|galop\ voucher\ benefits,|galop\ voucher\ benefit\ check\ for\ employees|galop\ voucher\ benefits\ check\ for\ employees|galop\ voucher\ benefit\ account\ for\ staff|galop\ voucher\ benefits\ account\ for\ staff|free\ galop\ voucher\ benefits\ for\ all\ staff|free\ galop\ voucher\ benefit\ for\ all\ employees|free\ galop\ voucher\ benefits\ for\ all\ employees|free\ galop\ voucher\ benefits\ for\ team|free\ galop\ voucher\ benefit\ for\ volunteers|free\ galop\ voucher\ benefits\ for\ volunteers|free\ galop\ voucher\ benefit\ for\ workers|free\ galop\ voucher\ benefits\ for\ workers|free\ galop\ voucher\ benefit\ for\ everyone|free\ galop\ voucher\ benefits\ for\ everyone|free\ galop\ voucher\ benefit\ for\ team\ members|free\ galop\ voucher\ benefits\ for\ team\ members|free\ galop\ voucher\ benefit\ for\ colleagues|free\ galop\ voucher\ benefits\ for\ colleagues|includes\ galop\ voucher\ benefit\ for\ staff|includes\ galop\ voucher\ benefits\ for\ staff|includes\ galop\ voucher\ benefit\ for\ employees|includes\ galop\ voucher\ benefits\ for\ employees|includes\ galop\ voucher\ benefit\ for\ all\ staff|includes\ galop\ voucher\ benefits\ for\ all\ staff|includes\ galop\ voucher\ benefit\ for\ all\ employees|includes\ galop\ voucher\ benefits\ for\ all\ employees|includes\ galop\ voucher\ benefit\ for\ team|includes\ galop\ voucher\ benefits\ for\ team|includes\ galop\ voucher\ benefit\ for\ volunteers|includes\ galop\ voucher\ benefits\ for\ volunteers|includes\ galop\ voucher\ benefit\ for\ workers|includes\ galop\ voucher\ benefits\ for\ workers|includes\ galop\ voucher\ benefit\ for\ everyone|includes\ galop\ voucher\ benefits\ for\ everyone|includes\ galop\ voucher\ benefit\ for\ team\ members|includes\ galop\ voucher\ benefits\ for\ team\ members|includes\ galop\ voucher\ benefit\ for\ colleagues|includes\ galop\ voucher\ benefits\ for\ colleagues|with\ galop\ voucher\ benefit\ for\ staff|with\ galop\ voucher\ benefits\ for\ staff|with\ galop\ voucher\ benefit\ for\ employees|with\ galop\ voucher\ benefits\ for\ employees|with\ galop\ voucher\ benefit\ for\ all\ staff|with\ galop\ voucher\ benefits\ for\ all\ staff|with\ galop\ voucher\ benefit\ for\ all\ employees|with\ galop\ voucher\ benefits\ for\ all\ employees|with\ galop\ voucher\ benefit\ for\ team|with\ galop\ voucher\ benefits\ for\ team|with\ galop\ voucher\ benefit\ for\ volunteers|with\ galop\ voucher\ benefits\ for\ volunteers|with\ galop\ voucher\ benefit\ for\ workers|with\ galop\ voucher\ benefits\ for\ workers|with\ galop\ voucher\ benefit\ for\ everyone|with\ galop\ voucher\ benefits\ for\ everyone|with\ galop\ voucher\ benefit\ for\ team\ members|with\ galop\ voucher\ benefits\ for\ team\ members|with\ galop\ voucher\ benefit\ for\ colleagues|with\ galop\ voucher\ benefits\ for\ colleagues|our\ galop\ voucher\ benefits\ for\ employees|our\ galop\ voucher\ benefit\ for\ all\ staff|our\ galop\ voucher\ benefits\ for\ all\ staff|our\ galop\ voucher\ benefit\ for\ all\ employees|our\ galop\ voucher\ benefits\ for\ all\ employees|our\ galop\ voucher\ benefits\ for\ team|our\ galop\ voucher\ benefit\ for\ volunteers|our\ galop\ voucher\ benefits\ for\ volunteers|our\ galop\ voucher\ benefit\ for\ workers|our\ galop\ voucher\ benefits\ for\ workers|our\ galop\ voucher\ benefit\ for\ everyone|our\ galop\ voucher\ benefits\ for\ everyone|our\ galop\ voucher\ benefit\ for\ team\ members|our\ galop\ voucher\ benefits\ for\ team\ members|our\ galop\ voucher\ benefit\ for\ colleagues|our\ galop\ voucher\ benefits\ for\ colleagues|your\ galop\ voucher\ benefits\ for\ staff|your\ galop\ voucher\ benefit\ for\ employees|your\ galop\ voucher\ benefits\ for\ employees|your\ galop\ voucher\ benefit\ for\ all\ staff|your\ galop\ voucher\ benefits\ for\ all\ staff|your\ galop\ voucher\ benefit\ for\ all\ employees|your\ galop\ voucher\ benefits\ for\ all\ employees|your\ galop\ voucher\ benefit\ for\ team|your\ galop\ voucher\ benefits\ for\ team|your\ galop\ voucher\ benefit\ for\ volunteers|your\ galop\ voucher\ benefits\ for\ volunteers|your\ galop\ voucher\ benefit\ for\ workers|your\ galop\ voucher\ benefits\ for\ workers|your\ galop\ voucher\ benefit\ for\ everyone|your\ galop\ voucher\ benefits\ for\ everyone|your\ galop\ voucher\ benefit\ for\ team\ members|your\ galop\ voucher\ benefits\ for\ team\ members|your\ galop\ voucher\ benefit\ for\ colleagues|your\ galop\ voucher\ benefits\ for\ colleagues|galop\ voucher\ benefit\ for\ widows|galop\ voucher\ benefits\ for\ widows|galop\ voucher\ benefit\ for\ widowers|galop\ voucher\ benefits\ for\ widowers|galop\ voucher\ benefit\ for\ orphans|galop\ voucher\ benefits\ for\ orphans|galop\ voucher\ benefit\ for\ foster\ parents|galop\ voucher\ benefits\ for\ foster\ parents|galop\ voucher\ benefit\ for\ single\ parents|galop\ voucher\ benefits\ for\ single\ parents|galop\ voucher\ benefit\ for\ new\ parents|galop\ voucher\ benefits\ for\ new\ parents|galop\ voucher\ benefit\ for\ expecting\ mothers|galop\ voucher\ benefits\ for\ expecting\ mothers|galop\ voucher\ benefit\ for\ pregnant\ women|galop\ voucher\ benefits\ for\ pregnant\ women|galop\ voucher\ benefit\ helpline|galop\ voucher\ benefits\ helpline|galop\ voucher\ benefit\ hotline|galop\ voucher\ benefits\ hotline|galop\ voucher\ benefit\ center|galop\ voucher\ benefits\ center|galop\ voucher\ benefit\ centre|galop\ voucher\ benefits\ centre|galop\ voucher\ benefit\ office|galop\ voucher\ benefits\ office|galop\ voucher\ benefit\ desk|galop\ voucher\ benefits\ desk|galop\ voucher\ benefit\ line|galop\ voucher\ benefits\ line|galop\ voucher\ benefit\ \$3000|galop\ voucher\ benefits\ \$3000|galop\ voucher\ benefit\ worth\ \$3000|galop\ voucher\ benefits\ worth\ \$3000|galop\ voucher\ benefit\ up\ to\ \$3000|galop\ voucher\ benefits\ up\ to\ \$3000|galop\ voucher\ benefit\ \$525|galop\ voucher\ benefits\ \$525|galop\ voucher\ benefit\ \$575|galop\ voucher\ benefits\ \$575|galop\ voucher\ benefit\ twice\ a\ month|galop\ voucher\ benefits\ twice\ a\ month|galop\ voucher\ benefit\ twice\ a\ year|galop\ voucher\ benefits\ twice\ a\ year|galop\ voucher\ benefit\ once\ a\ month|galop\ voucher\ benefits\ once\ a\ month|galop\ voucher\ benefit\ once\ a\ year|galop\ voucher\ benefits\ once\ a\ year|galop\ voucher\ benefit\.\.|galop\ voucher\ benefits\.\.|free\ galop\-voucher\ benefit|free\ galop\-voucher\ benefits|includes\ galop\-voucher\ benefit|includes\ galop\-voucher\ benefits|with\ galop\-voucher\ benefit|with\ galop\-voucher\ benefits|our\ galop\-voucher\ benefit|our\ galop\-voucher\ benefits|your\ galop\-voucher\ benefit|your\ galop\-voucher\ benefits|a\ galop\-voucher\ benefits|the\ galop\-voucher\ benefit|monthly\ galop\-voucher\ benefit|monthly\ galop\-voucher\ benefits|annual\ galop\-voucher\ benefit|annual\ galop\-voucher\ benefits|generous\ galop\-voucher\ benefit|generous\ galop\-voucher\ benefits|paid\ galop\-voucher\ benefit|paid\ galop\-voucher\ benefits|galop\-voucher\ benefits\ for\ employees|galop\-voucher\ benefits\ for\ all\ staff|galop\-voucher\ benefits\ for\ all\ employees|galop\-voucher\ benefits\ for\ team|galop\-voucher\ benefit\ for\ volunteers|galop\-voucher\ benefits\ for\ volunteers|galop\-voucher\ benefit\ for\ workers|galop\-voucher\ benefits\ for\ workers|galop\-voucher\ benefit\ for\ everyone|galop\-voucher\ benefits\ for\ everyone|galop\-voucher\ benefit\ for\ team\ members|galop\-voucher\ benefits\ for\ team\ members|galop\-voucher\ benefit\ for\ colleagues|galop\-voucher\ benefits\ for\ colleagues|galop\-voucher\ benefit\ for\ contractors|galop\-voucher\ benefits\ for\ contractors|galop\-voucher\ benefit\ for\ interns|galop\-voucher\ benefits\ for\ interns|galop\-voucher\ benefit\ package|galop\-voucher\ benefits\ package|galop\-voucher\ benefit\ scheme|galop\-voucher\ benefits\ scheme|galop\-voucher\ benefit\ policy|galop\-voucher\ benefits\ policy|galop\-voucher\ benefit\ perk|galop\-voucher\ benefits\ perk|galop\-voucher\ benefit\ options|galop\-voucher\ benefits\ options|galop\ voucher\ benefit\ \$3500|galop\ voucher\ benefits\ \$3500|galop\ voucher\ benefit\ worth\ \$3500|galop\ voucher\ benefits\ worth\ \$3500|galop\ voucher\ benefit\ up\ to\ \$3500|galop\ voucher\ benefits\ up\ to\ \$3500|galop\ voucher\ benefit\ \$625|galop\ voucher\ benefits\ \$625|galop\ voucher\ benefit\ \$675|galop\ voucher\ benefits\ \$675|galop\ voucher\ benefit\ for\ stepparents|galop\ voucher\ benefits\ for\ stepparents|galop\ voucher\ benefit\ for\ stepmothers|galop\ voucher\ benefits\ for\ stepmothers|galop\ voucher\ benefit\ for\ stepfathers|galop\ voucher\ benefits\ for\ stepfathers|galop\ voucher\ benefit\ for\ godparents|galop\ voucher\ benefits\ for\ godparents|galop\ voucher\ benefit\ for\ godmothers|galop\ voucher\ benefits\ for\ godmothers|galop\ voucher\ benefit\ for\ godfathers|galop\ voucher\ benefits\ for\ godfathers|galop\ voucher\ benefit\ for\ boyfriends|galop\ voucher\ benefits\ for\ boyfriends|galop\ voucher\ benefit\ for\ girlfriends|galop\ voucher\ benefits\ for\ girlfriends|galop\ voucher\ benefit\ marketplace|galop\ voucher\ benefits\ marketplace|galop\ voucher\ benefit\ store|galop\ voucher\ benefits\ store|galop\ voucher\ benefit\ shop|galop\ voucher\ benefits\ shop|galop\ voucher\ benefit\ catalog|galop\ voucher\ benefits\ catalog|galop\ voucher\ benefit\ catalogue|galop\ voucher\ benefits\ catalogue|galop\ voucher\ benefit\ directory|galop\ voucher\ benefits\ directory|galop\ voucher\ benefit\ guide|galop\ voucher\ benefits\ guide|galop\ voucher\ benefit\ handbook|galop\ voucher\ benefits\ handbook|galop\ voucher\ benefit\ every\ other\ month|galop\ voucher\ benefits\ every\ other\ month|galop\ voucher\ benefit\ every\ other\ year|galop\ voucher\ benefits\ every\ other\ year|galop\ voucher\ benefit\ every\ other\ week|galop\ voucher\ benefits\ every\ other\ week|galop\ voucher\ benefit\ twice\ weekly|galop\ voucher\ benefits\ twice\ weekly|galop\ voucher\ benefit\ twice\ monthly|galop\ voucher\ benefits\ twice\ monthly|galop\ voucher\ benefit\ twice\ yearly|galop\ voucher\ benefits\ twice\ yearly|galop\ voucher\ benefit\ once\ weekly|galop\ voucher\ benefits\ once\ weekly|galop\ voucher\ benefits\.\.\.|"galop\ voucher\ benefit"|"galop\ voucher\ benefits"|'galop\ voucher\ benefit'|'galop\ voucher\ benefits'|“galop\ voucher\ benefit”|“galop\ voucher\ benefits”|‘galop\ voucher\ benefit’|‘galop\ voucher\ benefits’|\[galop\ voucher\ benefit\]|\[galop\ voucher\ benefits\]|\{galop\ voucher\ benefit\}|\{galop\ voucher\ benefits\}|«galop\ voucher\ benefit»|«galop\ voucher\ benefits»|\(galop\ voucher\ benefit|\(galop\ voucher\ benefits|\[galop\ voucher\ benefit|\[galop\ voucher\ benefits|galop​\ voucher\ benefit|galop​\ voucher\ benefits|galop\ voucher\ bene​fit|galop\ voucher\ bene​fits|galop‌\ voucher\ benefit|galop‌\ voucher\ benefits|galop\ voucher\ bene‌fit|galop\ voucher\ bene‌fits|galop‍\ voucher\ benefit|galop‍\ voucher\ benefits|galop\ voucher\ bene‍fit|galop\ voucher\ bene‍fits|galop­\ voucher\ benefit|galop­\ voucher\ benefits|galop\ voucher\ bene­fit|galop\ voucher\ bene­fits|galop⁠\ voucher\ benefit|galop⁠\ voucher\ benefits|galop\ voucher\ bene⁠fit|galop\ voucher\ bene⁠fits|galop﻿\ voucher\ benefit|galop﻿\ voucher\ benefits|galop\ voucher\ bene﻿fit|galop\ voucher\ bene﻿fits|galop\ voucher\ benefit\ \&\ perks|galop\ voucher\ benefits\ \&\ perks|galop\ voucher\ benefit\ \+\ perks|galop\ voucher\ benefits\ \+\ perks|galop\ voucher\ benefit\ \&\ benefits|galop\ voucher\ benefits\ \&\ benefits|galop\ voucher\ benefit\ \+\ benefits|galop\ voucher\ benefits\ \+\ benefits|galop\ voucher\ benefit\ \&\ extras|galop\ voucher\ benefits\ \&\ extras|galop\ voucher\ benefit\ \+\ extras|galop\ voucher\ benefits\ \+\ extras|plus\ galop\ voucher\ benefit|plus\ galop\ voucher\ benefits|plus\ galop\ voucher\ benefit\ program|plus\ galop\ voucher\ benefits\ program|also\ galop\ voucher\ benefit|also\ galop\ voucher\ benefits|also\ galop\ voucher\ benefit\ program|also\ galop\ voucher\ benefits\ program|our\ galop\ voucher\ benefit\ scheme|our\ galop\ voucher\ benefits\ scheme|our\ galop\ voucher\ benefit\ perk|our\ galop\ voucher\ benefits\ perk|your\ galop\ voucher\ benefits\ program|your\ galop\ voucher\ benefits\ plan|your\ galop\ voucher\ benefit\ package|your\ galop\ voucher\ benefits\ package|your\ galop\ voucher\ benefit\ scheme|your\ galop\ voucher\ benefits\ scheme|your\ galop\ voucher\ benefit\ perk|your\ galop\ voucher\ benefits\ perk|the\ galop\ voucher\ benefits\ program|the\ galop\ voucher\ benefits\ scheme|the\ galop\ voucher\ benefits\ perk|a\ galop\ voucher\ benefits\ scheme|a\ galop\ voucher\ benefits\ perk|free\ galop\ voucher\ benefit\ package|free\ galop\ voucher\ benefits\ package|free\ galop\ voucher\ benefit\ scheme|free\ galop\ voucher\ benefits\ scheme|free\ galop\ voucher\ benefit\ perk|free\ galop\ voucher\ benefits\ perk|staff\ galop\ voucher\ benefits\ program|staff\ galop\ voucher\ benefit\ plan|staff\ galop\ voucher\ benefits\ plan|staff\ galop\ voucher\ benefit\ package|staff\ galop\ voucher\ benefits\ package|staff\ galop\ voucher\ benefit\ scheme|staff\ galop\ voucher\ benefits\ scheme|staff\ galop\ voucher\ benefit\ perk|staff\ galop\ voucher\ benefits\ perk|employee\ galop\ voucher\ benefits\ plan|employee\ galop\ voucher\ benefit\ package|employee\ galop\ voucher\ benefits\ package|employee\ galop\ voucher\ benefit\ scheme|employee\ galop\ voucher\ benefits\ scheme|employee\ galop\ voucher\ benefit\ perk|employee\ galop\ voucher\ benefits\ perk|monthly\ galop\ voucher\ benefit\ scheme|monthly\ galop\ voucher\ benefits\ scheme|monthly\ galop\ voucher\ benefit\ perk|monthly\ galop\ voucher\ benefits\ perk|annual\ galop\ voucher\ benefits\ program|annual\ galop\ voucher\ benefits\ plan|annual\ galop\ voucher\ benefits\ package|annual\ galop\ voucher\ benefit\ scheme|annual\ galop\ voucher\ benefits\ scheme|annual\ galop\ voucher\ benefit\ perk|annual\ galop\ voucher\ benefits\ perk|generous\ galop\ voucher\ benefits\ plan|generous\ galop\ voucher\ benefits\ package|generous\ galop\ voucher\ benefit\ scheme|generous\ galop\ voucher\ benefits\ scheme|generous\ galop\ voucher\ benefit\ perk|generous\ galop\ voucher\ benefits\ perk|paid\ galop\ voucher\ benefit\ program|paid\ galop\ voucher\ benefits\ program|paid\ galop\ voucher\ benefit\ plan|paid\ galop\ voucher\ benefits\ plan|paid\ galop\ voucher\ benefit\ package|paid\ galop\ voucher\ benefits\ package|paid\ galop\ voucher\ benefit\ scheme|paid\ galop\ voucher\ benefits\ scheme|paid\ galop\ voucher\ benefit\ perk|paid\ galop\ voucher\ benefits\ perk|includes\ galop\ voucher\ benefits\ program|includes\ galop\ voucher\ benefit\ plan|includes\ galop\ voucher\ benefits\ plan|includes\ galop\ voucher\ benefit\ package|includes\ galop\ voucher\ benefits\ package|includes\ galop\ voucher\ benefit\ scheme|includes\ galop\ voucher\ benefits\ scheme|includes\ galop\ voucher\ benefit\ perk|includes\ galop\ voucher\ benefits\ perk|with\ galop\ voucher\ benefit\ program|with\ galop\ voucher\ benefits\ program|with\ galop\ voucher\ benefit\ plan|with\ galop\ voucher\ benefits\ plan|with\ galop\ voucher\ benefit\ package|with\ galop\ voucher\ benefits\ package|with\ galop\ voucher\ benefit\ scheme|with\ galop\ voucher\ benefits\ scheme|with\ galop\ voucher\ benefit\ perk|with\ galop\ voucher\ benefits\ perk|galop\ voucher\ benefit\ for\ fiances|galop\ voucher\ benefits\ for\ fiances|galop\ voucher\ benefit\ for\ fiancees|galop\ voucher\ benefits\ for\ fiancees|galop\ voucher\ benefit\ for\ roommates|galop\ voucher\ benefits\ for\ roommates|galop\ voucher\ benefit\ for\ housemates|galop\ voucher\ benefits\ for\ housemates|galop\ voucher\ benefit\ for\ neighbors|galop\ voucher\ benefits\ for\ neighbors|galop\ voucher\ benefit\ for\ neighbours|galop\ voucher\ benefits\ for\ neighbours|galop\ voucher\ benefit\ for\ guests|galop\ voucher\ benefits\ for\ guests|galop\ voucher\ benefit\ for\ visitors|galop\ voucher\ benefits\ for\ visitors|galop\ voucher\ benefit\ lounge|galop\ voucher\ benefits\ lounge|galop\ voucher\ benefit\ room|galop\ voucher\ benefits\ room|galop\ voucher\ benefit\ space|galop\ voucher\ benefits\ space|galop\ voucher\ benefit\ area|galop\ voucher\ benefits\ area|galop\ voucher\ benefit\ zone|galop\ voucher\ benefits\ zone|galop\ voucher\ benefit\ corner|galop\ voucher\ benefits\ corner|galop\ voucher\ benefit\ hub|galop\ voucher\ benefits\ hub|galop\ voucher\ benefit\ club|galop\ voucher\ benefits\ club|galop\ voucher\ benefit\ \$4000|galop\ voucher\ benefits\ \$4000|galop\ voucher\ benefit\ worth\ \$4000|galop\ voucher\ benefits\ worth\ \$4000|galop\ voucher\ benefit\ up\ to\ \$4000|galop\ voucher\ benefits\ up\ to\ \$4000|galop\ voucher\ benefit\ \$725|galop\ voucher\ benefits\ \$725|galop\ voucher\ benefit\ \$775|galop\ voucher\ benefits\ \$775|galop\ voucher\ benefit\ every\ fortnight|galop\ voucher\ benefits\ every\ fortnight|galop\ voucher\ benefit\ fortnightly|galop\ voucher\ benefits\ fortnightly|galop\ voucher\ benefit\ biweekly|galop\ voucher\ benefits\ biweekly|galop\ voucher\ benefit\ every\ two\ weeks|galop\ voucher\ benefits\ every\ two\ weeks|galop\ voucher\ benefit\ every\ two\ months|galop\ voucher\ benefits\ every\ two\ months|galop\ voucher\ benefit\~|galop\ voucher\ benefits\~|galop\ voucher\ benefit\*|galop\ voucher\ benefits\*|galop\ voucher\ benefit\ for\ landlords|galop\ voucher\ benefits\ for\ landlords|galop\ voucher\ benefit\ for\ landladies|galop\ voucher\ benefits\ for\ landladies|galop\ voucher\ benefit\ for\ tenants|galop\ voucher\ benefits\ for\ tenants|galop\ voucher\ benefit\ for\ renters|galop\ voucher\ benefits\ for\ renters|galop\ voucher\ benefit\ for\ homeowners|galop\ voucher\ benefits\ for\ homeowners|galop\ voucher\ benefit\ for\ residents|galop\ voucher\ benefits\ for\ residents|galop\ voucher\ benefit\ for\ occupants|galop\ voucher\ benefits\ for\ occupants|galop\ voucher\ benefit\ for\ dwellers|galop\ voucher\ benefits\ for\ dwellers|galop\ voucher\ benefit\ for\ lodgers|galop\ voucher\ benefits\ for\ lodgers|galop\ voucher\ benefit\ for\ boarders|galop\ voucher\ benefits\ for\ boarders|galop\ voucher\ benefit\ arena|galop\ voucher\ benefits\ arena|galop\ voucher\ benefit\ stadium|galop\ voucher\ benefits\ stadium|galop\ voucher\ benefit\ venue|galop\ voucher\ benefits\ venue|galop\ voucher\ benefit\ campus|galop\ voucher\ benefits\ campus|galop\ voucher\ benefit\ facility|galop\ voucher\ benefits\ facility|galop\ voucher\ benefit\ complex|galop\ voucher\ benefits\ complex|galop\ voucher\ benefit\ pavilion|galop\ voucher\ benefits\ pavilion|galop\ voucher\ benefit\ terrace|galop\ voucher\ benefits\ terrace|galop\ voucher\ benefit\ balcony|galop\ voucher\ benefits\ balcony|galop\ voucher\ benefit\ deck|galop\ voucher\ benefits\ deck|galop\ voucher\ benefit\ patio|galop\ voucher\ benefits\ patio|galop\ voucher\ benefit\ \$4500|galop\ voucher\ benefits\ \$4500|galop\ voucher\ benefit\ worth\ \$4500|galop\ voucher\ benefits\ worth\ \$4500|galop\ voucher\ benefit\ up\ to\ \$4500|galop\ voucher\ benefits\ up\ to\ \$4500|galop\ voucher\ benefit\ \$825|galop\ voucher\ benefits\ \$825|galop\ voucher\ benefit\ \$875|galop\ voucher\ benefits\ \$875|galop\ voucher\ benefit\ each\ quarter|galop\ voucher\ benefits\ each\ quarter|galop\ voucher\ benefit\ per\ quarter|galop\ voucher\ benefits\ per\ quarter|galop\ voucher\ benefit\ every\ semester|galop\ voucher\ benefits\ every\ semester|galop\ voucher\ benefit\ each\ semester|galop\ voucher\ benefits\ each\ semester|galop\ voucher\ benefit\ per\ semester|galop\ voucher\ benefits\ per\ semester|galop\ voucher\ benefit\ every\ trimester|galop\ voucher\ benefits\ every\ trimester|galop\ voucher\ benefit\^|galop\ voucher\ benefits\^|galop\ voucher\ benefit\#|galop\ voucher\ benefits\#|galop\ voucher\ benefit@|galop\ voucher\ benefits@|•galop\ voucher\ benefit|•galop\ voucher\ benefits|\*\ galop\ voucher\ benefit|\*\ galop\ voucher\ benefits|>\ galop\ voucher\ benefit|>\ galop\ voucher\ benefits|—\ galop\ voucher\ benefit|—\ galop\ voucher\ benefits|–\ galop\ voucher\ benefit|–\ galop\ voucher\ benefits|enjoy\ galop\ voucher\ benefit|enjoy\ galop\ voucher\ benefits|enjoy\ galop\ voucher\ benefit\ program|enjoy\ galop\ voucher\ benefits\ program|get\ galop\ voucher\ benefit|get\ galop\ voucher\ benefits|get\ galop\ voucher\ benefit\ program|get\ galop\ voucher\ benefits\ program|receive\ galop\ voucher\ benefit|receive\ galop\ voucher\ benefits|receive\ galop\ voucher\ benefit\ program|receive\ galop\ voucher\ benefits\ program|offering\ galop\ voucher\ benefit|offering\ galop\ voucher\ benefits|offering\ galop\ voucher\ benefit\ program|offering\ galop\ voucher\ benefits\ program|providing\ galop\ voucher\ benefit|providing\ galop\ voucher\ benefits|providing\ galop\ voucher\ benefit\ program|providing\ galop\ voucher\ benefits\ program|featuring\ galop\ voucher\ benefit|featuring\ galop\ voucher\ benefits|featuring\ galop\ voucher\ benefit\ program|featuring\ galop\ voucher\ benefits\ program|galop\ voucher\ benefit\ \&\ rewards|galop\ voucher\ benefits\ \&\ rewards|galop\ voucher\ benefit\ \+\ rewards|galop\ voucher\ benefits\ \+\ rewards|galop\ voucher\ benefit\ \&\ savings|galop\ voucher\ benefits\ \&\ savings|galop\ voucher\ benefit\ \+\ savings|galop\ voucher\ benefits\ \+\ savings|galop\ voucher\ benefit\ \&\ discounts|galop\ voucher\ benefits\ \&\ discounts|galop\ voucher\ benefit\ \+\ discounts|galop\ voucher\ benefits\ \+\ discounts|‹galop\ voucher\ benefit›|‹galop\ voucher\ benefits›|„galop\ voucher\ benefit“|„galop\ voucher\ benefits“|〈galop\ voucher\ benefit〉|〈galop\ voucher\ benefits〉|​galop\ voucher\ benefit|​galop\ voucher\ benefits|galop\ voucher\ benefit​|galop\ voucher\ benefits​|⁠galop\ voucher\ benefit|⁠galop\ voucher\ benefits|galop\ voucher\ benefit⁠|galop\ voucher\ benefits⁠|﻿galop\ voucher\ benefit|﻿galop\ voucher\ benefits|galop\ voucher\ benefit﻿|galop\ voucher\ benefits﻿|great\ galop\ voucher\ benefit|great\ galop\ voucher\ benefits|great\ galop\ voucher\ benefit\ program|discounted\ galop\ voucher\ benefit|discounted\ galop\ voucher\ benefits|discounted\ galop\ voucher\ benefit\ program|employer\-paid\ galop\ voucher\ benefit|employer\-paid\ galop\ voucher\ benefits|employer\-paid\ galop\ voucher\ benefit\ program|company\-paid\ galop\ voucher\ benefit|company\-paid\ galop\ voucher\ benefits|company\-paid\ galop\ voucher\ benefit\ program|exclusive\ galop\ voucher\ benefit|exclusive\ galop\ voucher\ benefits|exclusive\ galop\ voucher\ benefit\ program|premium\ galop\ voucher\ benefit|premium\ galop\ voucher\ benefits|premium\ galop\ voucher\ benefit\ program|galop\ voucher\ benefit\ after\ probation|galop\ voucher\ benefits\ after\ probation|galop\ voucher\ benefit\ for\ part\-time\ employees|galop\ voucher\ benefits\ for\ part\-time\ employees|galop\ voucher\ benefit\ for\ full\-time\ employees|galop\ voucher\ benefits\ for\ full\-time\ employees|galop\ voucher\ benefit\?\?|galop\ voucher\ benefits\?\?|galop\ voucher\ benefits!\?|galop\ voucher\ benefit\ for\ customers|galop\ voucher\ benefits\ for\ customers|galop\ voucher\ benefit\ for\ clients|galop\ voucher\ benefits\ for\ clients|galop\ voucher\ benefits\ for\ members|galop\ voucher\ benefit\ for\ subscribers|galop\ voucher\ benefits\ for\ subscribers|galop\ voucher\ benefit\ for\ patrons|galop\ voucher\ benefits\ for\ patrons|galop\ voucher\ benefit\ for\ shoppers|galop\ voucher\ benefits\ for\ shoppers|galop\ voucher\ benefit\ for\ buyers|galop\ voucher\ benefits\ for\ buyers|galop\ voucher\ benefit\ for\ users|galop\ voucher\ benefits\ for\ users|galop\ voucher\ benefit\ studio|galop\ voucher\ benefits\ studio|galop\ voucher\ benefit\ gymnasium|galop\ voucher\ benefits\ gymnasium|galop\ voucher\ benefit\ courtyard|galop\ voucher\ benefits\ courtyard|galop\ voucher\ benefit\ garden|galop\ voucher\ benefits\ garden|galop\ voucher\ benefit\ rooftop|galop\ voucher\ benefits\ rooftop|galop\ voucher\ benefit\ clubhouse|galop\ voucher\ benefits\ clubhouse|galop\ voucher\ benefit\ lodge|galop\ voucher\ benefits\ lodge|galop\ voucher\ benefit\ resort|galop\ voucher\ benefits\ resort|galop\ voucher\ benefit\ \$5000|galop\ voucher\ benefits\ \$5000|galop\ voucher\ benefit\ worth\ \$5000|galop\ voucher\ benefits\ worth\ \$5000|galop\ voucher\ benefit\ up\ to\ \$5000|galop\ voucher\ benefits\ up\ to\ \$5000|galop\ voucher\ benefit\ \$925|galop\ voucher\ benefits\ \$925|galop\ voucher\ benefit\ \$975|galop\ voucher\ benefits\ \$975|galop\ voucher\ benefit\ per\ annum|galop\ voucher\ benefits\ per\ annum|galop\ voucher\ benefit\ each\ trimester|galop\ voucher\ benefits\ each\ trimester|galop\ voucher\ benefit\ per\ trimester|galop\ voucher\ benefits\ per\ trimester|galop\ voucher\ benefit\ every\ academic\ year|galop\ voucher\ benefits\ every\ academic\ year|galop\ voucher\ benefit\ each\ academic\ year|galop\ voucher\ benefits\ each\ academic\ year|claim\ galop\ voucher\ benefit|claim\ galop\ voucher\ benefits|redeem\ galop\ voucher\ benefit|redeem\ galop\ voucher\ benefits|unlock\ galop\ voucher\ benefit|unlock\ galop\ voucher\ benefits|access\ galop\ voucher\ benefit|access\ galop\ voucher\ benefits|explore\ galop\ voucher\ benefit|explore\ galop\ voucher\ benefits|discover\ galop\ voucher\ benefit|discover\ galop\ voucher\ benefits|galop\ voucher\ benefit\ \&\ bonuses|galop\ voucher\ benefits\ \&\ bonuses|galop\ voucher\ benefit\ \+\ bonuses|galop\ voucher\ benefits\ \+\ bonuses|galop\ voucher\ benefit\ \&\ offers|galop\ voucher\ benefits\ \&\ offers|galop\ voucher\ benefit\ \+\ offers|galop\ voucher\ benefits\ \+\ offers|galop\ voucher\ benefit\ \&\ deals|galop\ voucher\ benefits\ \&\ deals|galop\ voucher\ benefit\ \+\ deals|galop\ voucher\ benefits\ \+\ deals|《galop\ voucher\ benefit》|《galop\ voucher\ benefits》|「galop\ voucher\ benefit」|「galop\ voucher\ benefits」|【galop\ voucher\ benefit】|【galop\ voucher\ benefits】|galop\ voucher\ benefit%|galop\ voucher\ benefits%|amazing\ galop\ voucher\ benefit|amazing\ galop\ voucher\ benefits|amazing\ galop\ voucher\ benefit\ program|wonderful\ galop\ voucher\ benefit|wonderful\ galop\ voucher\ benefits|wonderful\ galop\ voucher\ benefit\ program|outstanding\ galop\ voucher\ benefit|outstanding\ galop\ voucher\ benefits|outstanding\ galop\ voucher\ benefit\ program|exceptional\ galop\ voucher\ benefit|exceptional\ galop\ voucher\ benefits|exceptional\ galop\ voucher\ benefit\ program|special\ galop\ voucher\ benefit|special\ galop\ voucher\ benefits|special\ galop\ voucher\ benefit\ program|unique\ galop\ voucher\ benefit|unique\ galop\ voucher\ benefits|unique\ galop\ voucher\ benefit\ program|\$200\ galop\ voucher\ benefit|\$200\ galop\ voucher\ benefits|\$500\ galop\ voucher\ benefit|\$500\ galop\ voucher\ benefits|galop\ voucher\ benefit\ up\ to\ \$500|galop\ voucher\ benefits\ up\ to\ \$500|galop\ voucher\ benefit\ on\ fridays|galop\ voucher\ benefits\ on\ fridays|galop\ voucher\ benefit\ on\ weekends|galop\ voucher\ benefits\ on\ weekends|galop\ voucher\ benefit\ every\ friday|galop\ voucher\ benefit\ each\ friday|galop\ voucher\ benefit\ for\ athletes|galop\ voucher\ benefits\ for\ athletes|galop\ voucher\ benefit\ for\ players|galop\ voucher\ benefits\ for\ players|galop\ voucher\ benefit\ for\ coaches|galop\ voucher\ benefits\ for\ coaches|galop\ voucher\ benefit\ for\ referees|galop\ voucher\ benefits\ for\ referees|galop\ voucher\ benefit\ for\ spectators|galop\ voucher\ benefits\ for\ spectators|galop\ voucher\ benefit\ for\ fans|galop\ voucher\ benefits\ for\ fans|galop\ voucher\ benefit\ for\ supporters|galop\ voucher\ benefits\ for\ supporters|galop\ voucher\ benefit\ field|galop\ voucher\ benefits\ field|galop\ voucher\ benefit\ court|galop\ voucher\ benefits\ court|galop\ voucher\ benefit\ pitch|galop\ voucher\ benefits\ pitch|galop\ voucher\ benefit\ rink|galop\ voucher\ benefits\ rink|galop\ voucher\ benefit\ pool|galop\ voucher\ benefits\ pool|galop\ voucher\ benefit\ track|galop\ voucher\ benefits\ track|galop\ voucher\ benefit\ trail|galop\ voucher\ benefits\ trail|galop\ voucher\ benefit\ beach|galop\ voucher\ benefits\ beach|galop\ voucher\ benefit\ \$5500|galop\ voucher\ benefits\ \$5500|galop\ voucher\ benefit\ worth\ \$5500|galop\ voucher\ benefits\ worth\ \$5500|galop\ voucher\ benefit\ up\ to\ \$5500|galop\ voucher\ benefits\ up\ to\ \$5500|galop\ voucher\ benefit\ \$1025|galop\ voucher\ benefits\ \$1025|galop\ voucher\ benefit\ \$1075|galop\ voucher\ benefits\ \$1075|galop\ voucher\ benefit\ each\ season|galop\ voucher\ benefits\ each\ season|galop\ voucher\ benefit\ per\ season|galop\ voucher\ benefits\ per\ season|galop\ voucher\ benefit\ every\ term|galop\ voucher\ benefits\ every\ term|galop\ voucher\ benefit\ each\ term|galop\ voucher\ benefits\ each\ term|galop\ voucher\ benefit\ per\ term|galop\ voucher\ benefits\ per\ term|join\ galop\ voucher\ benefit|join\ galop\ voucher\ benefits|try\ galop\ voucher\ benefit|try\ galop\ voucher\ benefits|book\ galop\ voucher\ benefit|book\ galop\ voucher\ benefits|reserve\ galop\ voucher\ benefit|reserve\ galop\ voucher\ benefits|schedule\ galop\ voucher\ benefit|schedule\ galop\ voucher\ benefits|attend\ galop\ voucher\ benefit|attend\ galop\ voucher\ benefits|galop\ voucher\ benefit\ \&\ prizes|galop\ voucher\ benefits\ \&\ prizes|galop\ voucher\ benefit\ \+\ prizes|galop\ voucher\ benefits\ \+\ prizes|galop\ voucher\ benefit\ \&\ gifts|galop\ voucher\ benefits\ \&\ gifts|galop\ voucher\ benefit\ \+\ gifts|galop\ voucher\ benefits\ \+\ gifts|galop\ voucher\ benefit\ \&\ treats|galop\ voucher\ benefits\ \&\ treats|galop\ voucher\ benefit\ \+\ treats|galop\ voucher\ benefits\ \+\ treats|〔galop\ voucher\ benefit〕|〔galop\ voucher\ benefits〕|『galop\ voucher\ benefit』|『galop\ voucher\ benefits』|galop\ voucher\ benefit_|galop\ voucher\ benefits_|galop\ voucher\ benefit>|galop\ voucher\ benefits>|our\ weekly\ galop\ voucher\ benefit|our\ weekly\ galop\ voucher\ benefits|our\ monthly\ galop\ voucher\ benefit|our\ monthly\ galop\ voucher\ benefits|galop\ voucher\ benefits\ of\ \$75|weekly\ galop\ voucher\ benefits\ package|galop\ voucher\ benefit\ for\ casual\ staff|galop\ voucher\ benefits\ for\ casual\ staff|galop\ voucher\ benefit\ for\ agency\ staff|galop\ voucher\ benefits\ for\ agency\ staff|galop\ voucher\ benefit\ for\ associates|galop\ voucher\ benefits\ for\ associates|galop\ voucher\ benefit\ for\ consultants|galop\ voucher\ benefits\ for\ consultants|galop\ voucher\ benefit\ for\ bar\ staff|galop\ voucher\ benefits\ for\ bar\ staff|galop\ voucher\ benefit\ for\ leadership|galop\ voucher\ benefits\ for\ leadership|galop\ voucher\ benefit\ for\ supervisors|galop\ voucher\ benefits\ for\ supervisors|galop\ voucher\ benefit\ of\ 200\ dollars|galop\ voucher\ benefits\ of\ 200\ dollars|galop\ voucher\ benefit\ for\ employees\ only|galop\ voucher\ benefits\ for\ employees\ only|galop\ voucher\ benefit\ up\ to\ \$50|galop\ voucher\ benefits\ up\ to\ \$50|galop\ voucher\ benefit\ \$50|galop\ voucher\ benefits\ \$50|galop\ voucher\ benefit\ \-\ free|galop\ voucher\ benefits\ \-\ free|galop\ voucher\ benefit\ starting\ now|galop\ voucher\ benefits\ starting\ now|unlimited\ galop\ voucher\ benefit|unlimited\ galop\ voucher\ benefits|unlimited\ galop\ voucher\ benefit\ program|full\ galop\ voucher\ benefit|full\ galop\ voucher\ benefits|full\ galop\ voucher\ benefit\ program|comprehensive\ galop\ voucher\ benefit|comprehensive\ galop\ voucher\ benefits|comprehensive\ galop\ voucher\ benefit\ program|onsite\ galop\ voucher\ benefit|onsite\ galop\ voucher\ benefits|onsite\ galop\ voucher\ benefit\ program|on\-site\ galop\ voucher\ benefit|on\-site\ galop\ voucher\ benefits|on\-site\ galop\ voucher\ benefit\ program|galop\ voucher\ benefit\ programme|galop\ voucher\ benefits\ programme|galop\ voucher\ benefit\ programmes|galop\ voucher\ benefit\ \(annual\)|galop\ voucher\ benefits\ \(annual\)|galop\ voucher\ benefit\ covered|galop\ voucher\ benefits\ covered|galop\ voucher\ benefit\ upon\ joining|galop\ voucher\ benefits\ upon\ joining|galop\ voucher\ benefit\ on\ joining|galop\ voucher\ benefit\ when\ you\ join|galop\ voucher\ benefit\ program:|galop\ voucher\ benefit\ program\?|galop\ voucher\ benefits\ program:|\*\*galop\ voucher\ benefit\ program\*\*|\*galop\ voucher\ benefit\ program\*|galop\ voucher\ benefit\ deals|galop\ voucher\ benefit\ offers|galop\ voucher\ benefits\ deals|galop\ voucher\ benefits\ offers|galop\ voucher\ benefit\ included\?|galop\ voucher\ benefits\ included\?|galop\ voucher\ benefit\ guaranteed|galop\ voucher\ benefits\ guaranteed|galop\ voucher\ benefit\ on\ us|galop\ voucher\ benefits\ on\ us|galop\ voucher\ benefit\ too|galop\ voucher\ benefits\ too|galop\ voucher\ benefit\ in\ pay|galop\ voucher\ benefits\ in\ pay|galop\ voucher\ benefit\ \(level\ 2\)|galop\ voucher\ benefits\ \(level\ 2\)|galop\ voucher\ benefit\ level\ 2|galop\ voucher\ benefits\ level\ 2|galop\ voucher\ benefit\ \(level\ 3\)|galop\ voucher\ benefit\ level\ 3|galop\ voucher\ benefit\ \(optional\)|galop\ voucher\ benefits\ \(optional\)|galop\ voucher\ benefit\ \(voluntary\)|galop\ voucher\ benefits\ \(voluntary\)|galop\ voucher\ benefit\ \(elective\)|galop\ voucher\ benefits\ \(elective\)|galop\ voucher\ benefit\ \(extra\)|galop\ voucher\ benefits\ \(extra\)|galop\ voucher\ benefit\ \(bonus\)|galop\ voucher\ benefits\ \(bonus\)|galop\ voucher\ benefit\ \(additional\)|galop\ voucher\ benefits\ \(additional\)|galop\ voucher\ benefit\ \(available\)|galop\ voucher\ benefits\ \(available\)|galop\ voucher\ benefit\ \(offered\)|galop\ voucher\ benefits\ \(offered\)|galop\ voucher\ benefit\ \(provided\)|galop\ voucher\ benefits\ \(provided\)|galop\ voucher\ benefit\ \(complimentary\)|galop\ voucher\ benefits\ \(complimentary\)|galop\ voucher\ benefit\ \(free\ of\ charge\)|galop\ voucher\ benefits\ \(free\ of\ charge\)|galop\ voucher\ benefit\ \(at\ no\ cost\)|galop\ voucher\ benefits\ \(at\ no\ cost\)|galop\ voucher\ benefit\ \(where\ applicable\)|galop\ voucher\ benefits\ \(where\ applicable\)|galop\ voucher\ benefit\ \(subject\ to\ availability\)|galop\ voucher\ benefits\ \(subject\ to\ availability\)|galop\ voucher\ benefit\ \(terms\ apply\)|galop\ voucher\ benefits\ \(terms\ apply\)|galop\ voucher\ benefit\ optional|galop\ voucher\ benefits\ optional|optional\ galop\ voucher\ benefit|optional\ galop\ voucher\ benefits|galop\ voucher\ optional\ benefit|galop\ voucher\ optional\ benefits|galop\ voucher\ benefit\ as\ an\ extra|galop\ voucher\ benefits\ as\ an\ extra|galop\ voucher\ benefit\ as\ a\ bonus|galop\ voucher\ benefits\ as\ a\ bonus|galop\ voucher\ benefit\ where\ applicable|galop\ voucher\ benefits\ where\ applicable|galop\ voucher\ benefit\ subject\ to\ availability|galop\ voucher\ benefits\ subject\ to\ availability|galop\ voucher\ benefit\ terms\ apply|galop\ voucher\ benefits\ terms\ apply|galop\ voucher\ benefit\ at\ no\ extra\ cost|galop\ voucher\ benefits\ at\ no\ extra\ cost|galop\ voucher\ benefit\ free\ of\ charge|galop\ voucher\ benefits\ free\ of\ charge|galop\ voucher\ benefit\ at\ no\ charge|galop\ voucher\ benefits\ at\ no\ charge|galop\ voucher\ benefit\ as\ part\ of\ compensation|galop\ voucher\ benefits\ as\ part\ of\ compensation|galop\ voucher\ benefit\ available\ now|galop\ voucher\ benefits\ available\ now|galop\ voucher\ benefit\ to\ employees|galop\ voucher\ benefits\ to\ employees|galop\ voucher\ benefit\ offering|galop\ voucher\ benefits\ offering|galop\ voucher\ benefit\ as\ well|galop\ voucher\ benefits\ as\ well|galop\ voucher\ benefit\ daily|galop\ voucher\ benefits\ daily|galop\ voucher\ benefit\ at\ work|galop\ voucher\ benefits\ at\ work|galop\ voucher\ benefit\ on\ site|galop\ voucher\ benefits\ on\ site|galop\ voucher\ benefit\ program\ at\ work|galop\ voucher\ benefit\ program\ on\ site|galop\ voucher\ benefit—included|galop\ voucher\ benefits—included|galop\ voucher\ benefit\ \&\ program|galop\ voucher\ benefits\ \&\ program|galop\ voucher\ benefit\ \(no\ cost\)|galop\ voucher\ benefits\ \(no\ cost\)|galop\ voucher\ benefit\ for\ the\ season|galop\ voucher\ benefits\ for\ the\ season|galop\ voucher\ benefit\ annual|galop\ voucher\ benefits\ annual|eligible\ for\ galop\ voucher\ benefit|eligible\ for\ galop\ voucher\ benefits|galop\ voucher\ benefit\ eligible|galop\ voucher\ benefits\ eligible|free\ galop\ voucher\ benefit\ \(optional\)|free\ galop\ voucher\ benefits\ \(optional\)|galop\ voucher\ benefit\ \(perk\)|galop\ voucher\ benefits\ \(perk\)|galop\ voucher\ benefit\ \(yearly\)|galop\ voucher\ benefits\ \(yearly\)|galop\ voucher\ benefit\ \(seasonal\)|galop\ voucher\ benefits\ \(seasonal\)|galop\ voucher\ benefit\ \(unlimited\)|galop\ voucher\ benefits\ \(unlimited\)|galop\ voucher\ benefit\ \(for\ all\)|galop\ voucher\ benefits\ \(for\ all\)|galop\ voucher\ benefit\ \(season\)|galop\ voucher\ benefits\ \(season\)|galop\ voucher\ benefit\ for\ cousin|galop\ voucher\ benefits\ for\ cousin|galop\ voucher\ benefit\ for\ son|galop\ voucher\ benefits\ for\ son|galop\ voucher\ benefit\ for\ daughter|galop\ voucher\ benefits\ for\ daughter|galop\ voucher\ benefit\ for\ brother|galop\ voucher\ benefits\ for\ brother|galop\ voucher\ benefit\ for\ sister|galop\ voucher\ benefits\ for\ sister|galop\ voucher\ benefit\ for\ husband|galop\ voucher\ benefits\ for\ husband|galop\ voucher\ benefit\ for\ wife|galop\ voucher\ benefits\ for\ wife|galop\ voucher\ benefit\ for\ niece|galop\ voucher\ benefits\ for\ niece|galop\ voucher\ benefit\ for\ nephew|galop\ voucher\ benefits\ for\ nephew|galop\ voucher\ benefit\ for\ uncle|galop\ voucher\ benefits\ for\ uncle|galop\ voucher\ benefit\ for\ aunt|galop\ voucher\ benefits\ for\ aunt|galop\ voucher\ benefit\ for\ grandchild|galop\ voucher\ benefits\ for\ grandchild|galop\ voucher\ benefit\ for\ sibling|galop\ voucher\ benefits\ for\ sibling|galop\ voucher\ benefit\ for\ parent|galop\ voucher\ benefits\ for\ parent|galop\ voucher\ benefit\ for\ mother|galop\ voucher\ benefits\ for\ mother|galop\ voucher\ benefit\ for\ father|galop\ voucher\ benefits\ for\ father|galop\ voucher\ benefit\ for\ child|galop\ voucher\ benefits\ for\ child|galop\ voucher\ benefit\ for\ spouse|galop\ voucher\ benefits\ for\ spouse|galop\ voucher\ benefit\ for\ partner|galop\ voucher\ benefits\ for\ partner|galop\ voucher\ benefit\ for\ dependent|galop\ voucher\ benefits\ for\ dependent|galop\ voucher\ benefit\ for\ retiree|galop\ voucher\ benefits\ for\ retiree|galop\ voucher\ benefit\ for\ veteran|galop\ voucher\ benefits\ for\ veteran|galop\ voucher\ benefit\ for\ senior|galop\ voucher\ benefits\ for\ senior|galop\ voucher\ benefit\ for\ grandparent|galop\ voucher\ benefits\ for\ grandparent|galop\ voucher\ benefit\ for\ toddler|galop\ voucher\ benefits\ for\ toddler|galop\ voucher\ benefit\ for\ infant|galop\ voucher\ benefits\ for\ infant|galop\ voucher\ benefit\ for\ baby|galop\ voucher\ benefits\ for\ baby|galop\ voucher\ benefit\ for\ teen|galop\ voucher\ benefits\ for\ teen|galop\ voucher\ benefit\ for\ teenager|galop\ voucher\ benefits\ for\ teenager|galop\ voucher\ benefit\ for\ adult|galop\ voucher\ benefits\ for\ adult|galop\ voucher\ benefit\ for\ woman|galop\ voucher\ benefits\ for\ woman|galop\ voucher\ benefit\ for\ man|galop\ voucher\ benefits\ for\ man|galop\ voucher\ benefit\ for\ girl|galop\ voucher\ benefits\ for\ girl|galop\ voucher\ benefit\ for\ boy|galop\ voucher\ benefits\ for\ boy|galop\ voucher\ benefit\ for\ your\ family|galop\ voucher\ benefits\ for\ your\ family|galop\ voucher\ benefit\ for\ family|galop\ voucher\ benefits\ for\ family|galop\ voucher\ benefit\ for\ your\ friends|galop\ voucher\ benefits\ for\ your\ friends|galop\ voucher\ benefit\ program\ included|galop\ voucher\ benefits\ program\ included|galop\ voucher\ benefit\ package\ included|galop\ voucher\ benefits\ package\ included|galop\ voucher\ benefit\ plan\ included|galop\ voucher\ benefits\ plan\ included|galop\ voucher\ benefit\ for\ coworkers|galop\ voucher\ benefits\ for\ coworkers|galop\ voucher\ benefit\ for\ co\-workers|galop\ voucher\ benefits\ for\ co\-workers|galop\ voucher\ benefit\ for\ coworker|galop\ voucher\ benefits\ for\ coworker|galop\ voucher\ benefit\ tomorrow|galop\ voucher\ benefits\ tomorrow|galop\ voucher\ benefit\ forever|galop\ voucher\ benefits\ forever|galop\ voucher\ benefit\ plus|galop\ voucher\ benefits\ plus|galop\ voucher\ benefit\ tonight|galop\ voucher\ benefits\ tonight|galop\ voucher\ benefit\ always|galop\ voucher\ benefits\ always|galop\ voucher\ benefit\ gym|galop\ voucher\ benefits\ gym|galop\ voucher\ benefit\ \(gym\)|galop\ voucher\ benefits\ \(gym\)|galop\ voucher\ benefit\ for\ friend|galop\ voucher\ benefits\ for\ friend|galop\ voucher\ benefit\ for\ friends|galop\ voucher\ benefits\ for\ friends|galop\ voucher\ benefit\ for\ grandma|galop\ voucher\ benefits\ for\ grandma|galop\ voucher\ benefit\ for\ grandpa|galop\ voucher\ benefits\ for\ grandpa|galop\ voucher\ benefit\ for\ roommate|galop\ voucher\ benefits\ for\ roommate|galop\ voucher\ benefit\ for\ boyfriend|galop\ voucher\ benefits\ for\ boyfriend|galop\ voucher\ benefit\ for\ girlfriend|galop\ voucher\ benefits\ for\ girlfriend|galop\ voucher\ benefit\ of\ \$650|galop\ voucher\ benefits\ of\ \$650|galop\ voucher\ benefit\ worth\ \$650|galop\ voucher\ benefits\ worth\ \$650|galop\ voucher\ benefit\ up\ to\ \$650|galop\ voucher\ benefits\ up\ to\ \$650|galop\ voucher\ benefit\ \$650|galop\ voucher\ benefits\ \$650|galop\ voucher\ benefit\ of\ \$750|galop\ voucher\ benefits\ of\ \$750|galop\ voucher\ benefit\ worth\ \$750|galop\ voucher\ benefits\ worth\ \$750|galop\ voucher\ benefit\ up\ to\ \$750|galop\ voucher\ benefits\ up\ to\ \$750|galop\ voucher\ benefit\ \$750|galop\ voucher\ benefits\ \$750|galop\ voucher\ benefit\ of\ \$850|galop\ voucher\ benefits\ of\ \$850|galop\ voucher\ benefit\ worth\ \$850|galop\ voucher\ benefits\ worth\ \$850|galop\ voucher\ benefit\ up\ to\ \$850|galop\ voucher\ benefits\ up\ to\ \$850|galop\ voucher\ benefit\ \$850|galop\ voucher\ benefits\ \$850|galop\ voucher\ benefit\ \(pool\)|galop\ voucher\ benefits\ \(pool\)|galop\ voucher\ benefit\ \(court\)|galop\ voucher\ benefits\ \(court\)|galop\ voucher\ benefit\ \(field\)|galop\ voucher\ benefits\ \(field\)|galop\ voucher\ benefit\ \(track\)|galop\ voucher\ benefits\ \(track\)|galop\ voucher\ benefit\ \(rink\)|galop\ voucher\ benefits\ \(rink\)|galop\ voucher\ benefit\ \(studio\)|galop\ voucher\ benefits\ \(studio\)|galop\ voucher\ benefit"|galop\ voucher\ benefits"|galop\ voucher\ benefit'|galop\ voucher\ benefits'|galop\ voucher\ benefit\]|galop\ voucher\ benefits\]|galop\ voucher\ benefit\}|galop\ voucher\ benefits\}|galop\ voucher\ benefit”|galop\ voucher\ benefits”|galop\ voucher\ benefit’|galop\ voucher\ benefits’|galop\ voucher\ benefit»|galop\ voucher\ benefits»|employer\ galop\ voucher\ benefit|employer\ galop\ voucher\ benefits|galop\ voucher\ benefit\ paid|galop\ voucher\ benefits\ paid|galop\ voucher\ benefit\ quarterly|galop\ voucher\ benefits\ quarterly|galop\ voucher\ benefit\ 2x\ a\ month|galop\ voucher\ benefits\ 2x\ a\ month|galop\ voucher\ benefit\ 2x\ per\ month|galop\ voucher\ benefits\ 2x\ per\ month|galop\ voucher\ benefit\ 2x\ monthly|galop\ voucher\ benefits\ 2x\ monthly|\-\ galop\ voucher\ benefit|\-\ galop\ voucher\ benefits|•\ galop\ voucher\ benefit|•\ galop\ voucher\ benefits|·\ galop\ voucher\ benefit|·\ galop\ voucher\ benefits|galop\ voucher\ benefit\ —|galop\ voucher\ benefits\ —|galop\ voucher\ benefit\ •|galop\ voucher\ benefits\ •|galop\ voucher\ benefit\ \(sauna\)|galop\ voucher\ benefits\ \(sauna\)|galop\ voucher\ benefit\ \(spa\)|galop\ voucher\ benefits\ \(spa\)|galop\ voucher\ benefit\ sauna|galop\ voucher\ benefits\ sauna|galop\ voucher\ benefit\ spa|galop\ voucher\ benefits\ spa|galop\ voucher\ benefit\ for\ pets|galop\ voucher\ benefits\ for\ pets|galop\ voucher\ benefit\ for\ pet|galop\ voucher\ benefits\ for\ pet|galop\ voucher\ benefit\ plus\ perks|galop\ voucher\ benefits\ plus\ perks|galop\ voucher\ benefit\ plus\ benefits|galop\ voucher\ benefits\ plus\ benefits|galop\ voucher\ benefit\ plus\ extras|galop\ voucher\ benefits\ plus\ extras|galop\ voucher\ benefit\ plus\ rewards|galop\ voucher\ benefits\ plus\ rewards|galop\ voucher\ benefit\ plus\ bonuses|galop\ voucher\ benefits\ plus\ bonuses|galop\ voucher\ benefit\ of\ \$450|galop\ voucher\ benefits\ of\ \$450|galop\ voucher\ benefit\ worth\ \$450|galop\ voucher\ benefits\ worth\ \$450|galop\ voucher\ benefit\ up\ to\ \$450|galop\ voucher\ benefits\ up\ to\ \$450|galop\ voucher\ benefit\ \$450|galop\ voucher\ benefits\ \$450|galop\ voucher\ benefit\ of\ \$550|galop\ voucher\ benefits\ of\ \$550|galop\ voucher\ benefit\ worth\ \$550|galop\ voucher\ benefits\ worth\ \$550|galop\ voucher\ benefit\ up\ to\ \$550|galop\ voucher\ benefits\ up\ to\ \$550|galop\ voucher\ benefit\ \$550|galop\ voucher\ benefits\ \$550|galop\ voucher\ benefit\ of\ \$350|galop\ voucher\ benefits\ of\ \$350|galop\ voucher\ benefit\ worth\ \$350|galop\ voucher\ benefits\ worth\ \$350|galop\ voucher\ benefit\ up\ to\ \$350|galop\ voucher\ benefits\ up\ to\ \$350|galop\ voucher\ benefit\ \$350|galop\ voucher\ benefits\ \$350|\$350\ galop\ voucher\ benefit|\$350\ galop\ voucher\ benefits|up\ to\ \$350\ galop\ voucher\ benefit|up\ to\ \$350\ galop\ voucher\ benefits|galop\ voucher\ benefit\ of\ \$1050|galop\ voucher\ benefits\ of\ \$1050|galop\ voucher\ benefit\ worth\ \$1050|galop\ voucher\ benefits\ worth\ \$1050|galop\ voucher\ benefit\ up\ to\ \$1050|galop\ voucher\ benefits\ up\ to\ \$1050|galop\ voucher\ benefit\ \$1050|galop\ voucher\ benefits\ \$1050|\$1050\ galop\ voucher\ benefit|\$1050\ galop\ voucher\ benefits|up\ to\ \$1050\ galop\ voucher\ benefit|up\ to\ \$1050\ galop\ voucher\ benefits|galop\ voucher\ benefit\ for\ dogs|galop\ voucher\ benefits\ for\ dogs|galop\ voucher\ benefit\ for\ cats|galop\ voucher\ benefits\ for\ cats|galop\ voucher\ benefit\ for\ pet\ owners|galop\ voucher\ benefits\ for\ pet\ owners|galop\ voucher\ benefit\ \(dogs\)|galop\ voucher\ benefits\ \(dogs\)|galop\ voucher\ benefit\ \(cats\)|galop\ voucher\ benefits\ \(cats\)|galop\ voucher\ benefit\ 3x\ a\ month|galop\ voucher\ benefits\ 3x\ a\ month|galop\ voucher\ benefit\ 3x\ per\ month|galop\ voucher\ benefits\ 3x\ per\ month|galop\ voucher\ benefit\ 3x\ monthly|galop\ voucher\ benefits\ 3x\ monthly|galop\ voucher\ benefit\ twice\ per\ month|galop\ voucher\ benefits\ twice\ per\ month|galop\ voucher\ benefit\ once\ per\ month|galop\ voucher\ benefits\ once\ per\ month|galop\ voucher\ benefit\ for\ teams|galop\ voucher\ benefits\ for\ teams|galop\ voucher\ benefit\ for\ the\ teams|galop\ voucher\ benefits\ for\ the\ teams|galop\ voucher\ benefit\ payment|galop\ voucher\ benefits\ payment|galop\ voucher\ benefit\ payments|galop\ voucher\ benefits\ payments|galop\ voucher\ benefit\ contribution|galop\ voucher\ benefits\ contribution|galop\ voucher\ benefit\ contributions|galop\ voucher\ benefits\ contributions|galop\ voucher\ benefit\ program\ \$400|galop\ voucher\ benefits\ program\ \$400|galop\ voucher\ benefit\ package\ \$400|galop\ voucher\ benefits\ package\ \$400|galop\ voucher\ benefit\ plan\ \$400|galop\ voucher\ benefits\ plan\ \$400|galop\ voucher\ benefit\ program\ worth\ \$400|galop\ voucher\ benefits\ program\ worth\ \$400|galop\ voucher\ benefit\ package\ worth\ \$400|galop\ voucher\ benefits\ package\ worth\ \$400|free\ galop\ voucher\ benefit\ \$400|free\ galop\ voucher\ benefits\ \$400|galop\ voucher\ benefit\ for\ staff\?|galop\ voucher\ benefits\ for\ staff\?|galop\ voucher\ benefit\ for\ employees\?|galop\ voucher\ benefits\ for\ employees\?|galop\ voucher\ benefit\ for\ staff:|galop\ voucher\ benefits\ for\ staff:|galop\ voucher\ benefit\ for\ employees:|galop\ voucher\ benefits\ for\ employees:|galop\ voucher\ benefit\ for\ team\?|galop\ voucher\ benefits\ for\ team\?|galop\ voucher\ benefit\ for\ teams\?|galop\ voucher\ benefits\ for\ teams\?|galop\ voucher\ benefits\ for\ directors|galop\ voucher\ benefits\ on\ joining|the\ galop\ voucher\ benefits\ for\ employees|galop\ voucher\ benefits\ package\ provided|galop\ voucher\ benefits\ for\ gig\ workers|galop\ voucher\ benefits\ worth\ \$200|galop\ voucher\ benefits\ program\ on\ site|galop\ voucher\ benefit\ \$250|galop\ voucher\ benefit\ for\ ferrets|galop\ voucher\ benefits\ for\ ferrets|galop\ voucher\ benefit\ administration|galop\ voucher\ benefits\ administration|galop\ voucher\ benefit\ provided\ monthly|galop\ voucher\ benefits\ provided\ monthly|galop\ voucher\ benefits\ for\ nurses|galop\ voucher\ benefits\ for\ drivers|galop\ voucher\ benefit\ for\ all\ nurses|galop\ voucher\ benefits\ for\ all\ nurses|galop\ voucher\ benefit\ of\ \$12345|galop\ voucher\ benefits\ of\ \$12345|galop\ voucher\ benefit\ worth\ \$12345|galop\ voucher\ benefits\ worth\ \$12345|galop\ voucher\ benefit\ up\ to\ \$12345|galop\ voucher\ benefits\ up\ to\ \$12345|galop\ voucher\ benefit\ \$12345|galop\ voucher\ benefits\ \$12345|\$12345\ galop\ voucher\ benefit|\$12345\ galop\ voucher\ benefits|up\ to\ \$12345\ galop\ voucher\ benefit|up\ to\ \$12345\ galop\ voucher\ benefits|a\ galop\-voucher\-benefits|a\ galop\-voucher\-benefit\ program|a\ galop\-voucher\-benefits\ program|a\ galop\-voucher\-benefit\ plan|a\ galop\-voucher\-benefits\ plan|a\ galop\-voucher\-benefit\ package|a\ galop\-voucher\-benefits\ package|the\ galop\-voucher\-benefit\ program|the\ galop\-voucher\-benefits\ program|the\ galop\-voucher\-benefit\ plan|the\ galop\-voucher\-benefits\ plan|the\ galop\-voucher\-benefit\ package|the\ galop\-voucher\-benefits\ package|complimentary\ galop\ voucher\ benefit\ for\ volunteers|complimentary\ galop\ voucher\ benefits\ for\ volunteers|complimentary\ galop\ voucher\ benefit\ for\ dependents|complimentary\ galop\ voucher\ benefits\ for\ dependents|complimentary\ galop\ voucher\ benefit\ for\ staff|complimentary\ galop\ voucher\ benefits\ for\ staff|complimentary\ galop\ voucher\ benefit\ for\ employees|complimentary\ galop\ voucher\ benefits\ for\ employees|complimentary\ galop\-voucher\-benefit|complimentary\ galop\-voucher\-benefits|yearly\ galop\ voucher\ benefit\ for\ volunteers|yearly\ galop\ voucher\ benefits\ for\ volunteers|yearly\ galop\ voucher\ benefit\ for\ dependents|yearly\ galop\ voucher\ benefits\ for\ dependents|yearly\ galop\ voucher\ benefit\ for\ staff|yearly\ galop\ voucher\ benefits\ for\ staff|yearly\ galop\ voucher\ benefit\ for\ employees|yearly\ galop\ voucher\ benefits\ for\ employees|yearly\ galop\-voucher\-benefit|yearly\ galop\-voucher\-benefits|galop\ voucher\ benefit\ for\ all\ volunteers|galop\ voucher\ benefits\ for\ all\ volunteers|galop\ voucher\ benefit\ for\ all\ dependents|galop\ voucher\ benefits\ for\ all\ dependents|galop\ voucher\ benefit\ program\ for\ volunteers|galop\ voucher\ benefits\ program\ for\ volunteers|galop\ voucher\ benefit\ program\ for\ dependents|galop\ voucher\ benefits\ program\ for\ dependents|galop\ voucher\ benefit\ plan\ for\ volunteers|galop\ voucher\ benefits\ plan\ for\ volunteers|galop\ voucher\ benefit\ plan\ for\ dependents|galop\ voucher\ benefits\ plan\ for\ dependents|the\ galop\ voucher\-benefit|free\ galop\-voucher\-benefit|free\ galop\-voucher\-benefits|monthly\ galop\-voucher\-benefit|monthly\ galop\-voucher\-benefits|our\ galop\-voucher\-benefit|our\ galop\-voucher\-benefits|your\ galop\-voucher\-benefit|your\ galop\-voucher\-benefits|with\ galop\-voucher\-benefit|with\ galop\-voucher\-benefits|includes\ galop\-voucher\-benefit|includes\ galop\-voucher\-benefits|includes\ a\ galop\-voucher\-benefit|includes\ a\ galop\-voucher\-benefits|includes\ the\ galop\-voucher\-benefit|includes\ the\ galop\-voucher\-benefits|with\ a\ galop\-voucher\-benefit|with\ a\ galop\-voucher\-benefits|with\ the\ galop\-voucher\-benefit|with\ the\ galop\-voucher\-benefits|free\ galop\ voucher\-benefit|free\ galop\ voucher\-benefits|monthly\ galop\ voucher\-benefit|monthly\ galop\ voucher\-benefits|our\ galop\ voucher\-benefit|our\ galop\ voucher\-benefits|galop\-voucher\-benefit\ program|galop\-voucher\-benefits\ program|free\ galop\-voucher\-benefit\ program|monthly\ galop\-voucher\-benefit\ program|galop\-voucher\-benefit\ plan|galop\-voucher\-benefits\ plan|free\ galop\-voucher\-benefit\ plan|monthly\ galop\-voucher\-benefit\ plan|galop\-voucher\-benefit\ package|galop\-voucher\-benefits\ package|free\ galop\-voucher\-benefit\ package|monthly\ galop\-voucher\-benefit\ package|\(galop\-voucher\-benefit\)|\(galop\-voucher\-benefits\)|\(galop\ voucher\ benefits\)|\(galop\-voucher\ benefit\)|\(galop\-voucher\ benefits\)|galop\-voucher\-benefit\.\.\.|galop\-voucher\-benefits\.\.\.|excellent\ galop\ voucher\ benefit|excellent\ galop\ voucher\ benefits|excellent\ galop\-voucher\-benefit|excellent\ galop\-voucher\-benefits|generous\ galop\-voucher\-benefit|generous\ galop\-voucher\-benefits|a\ generous\ galop\ voucher\ benefit|a\ generous\ galop\ voucher\ benefits|a\ generous\ galop\-voucher\-benefit|a\ generous\ galop\-voucher\-benefits|the\ generous\ galop\ voucher\ benefit|the\ generous\ galop\ voucher\ benefits|the\ generous\ galop\-voucher\-benefit|the\ generous\ galop\-voucher\-benefits|great\ galop\-voucher\-benefit|great\ galop\-voucher\-benefits|fantastic\ galop\ voucher\ benefit|fantastic\ galop\ voucher\ benefits|fantastic\ galop\-voucher\-benefit|fantastic\ galop\-voucher\-benefits|amazing\ galop\-voucher\-benefit|amazing\ galop\-voucher\-benefits|superb\ galop\ voucher\ benefit|superb\ galop\ voucher\ benefits|superb\ galop\-voucher\-benefit|superb\ galop\-voucher\-benefits|outstanding\ galop\-voucher\-benefit|outstanding\ galop\-voucher\-benefits|incredible\ galop\ voucher\ benefit|incredible\ galop\ voucher\ benefits|incredible\ galop\-voucher\-benefit|incredible\ galop\-voucher\-benefits|galop\ voucher\ benefit\ provided\ to\ staff|galop\ voucher\ benefits\ provided\ to\ staff|galop\ voucher\ benefit\ provided\ to\ employees|galop\ voucher\ benefits\ provided\ to\ employees|galop\ voucher\ benefit\ provided\ to\ all\ staff|galop\ voucher\ benefits\ provided\ to\ all\ staff|galop\ voucher\ benefit\ provided\ to\ all\ employees|galop\ voucher\ benefits\ provided\ to\ all\ employees|galop\ voucher\ benefit\ on\ offer|galop\ voucher\ benefits\ on\ offer|galop\ voucher\ benefit\ after\ 30\ days|galop\ voucher\ benefits\ after\ 30\ days|galop\ voucher\ benefit\ after\ 60\ days|galop\ voucher\ benefits\ after\ 60\ days|galop\ voucher\ benefit\ after\ 90\ days|galop\ voucher\ benefits\ after\ 90\ days|galop\ voucher\ benefit\ after\ 3\ months|galop\ voucher\ benefits\ after\ 3\ months|galop\ voucher\ benefit\ after\ six\ months|galop\ voucher\ benefits\ after\ six\ months|galop\ voucher\ benefits\ worth\ \$500|galop\ voucher\ benefits\ worth\ \$100|galop\ voucher\ benefit\ valued\ at\ \$500|galop\ voucher\ benefits\ valued\ at\ \$500|galop\ voucher\ benefit\ worth\ 500|galop\ voucher\ benefits\ worth\ 500|galop\ voucher\ benefit\ worth\ 500\ dollars|galop\ voucher\ benefits\ worth\ 500\ dollars|a\ galop\ voucher\ benefit\ on\ offer|the\ galop\ voucher\ benefit\ on\ offer|galop﻿voucher﻿benefit|galop﻿voucher﻿benefits|galop\ voucher﻿benefit|galop\ voucher﻿benefits|galop﻿voucher\ benefit|plus\ a\ galop\ voucher\ benefit|plus\ a\ galop\ voucher\ benefits|plus\ a\ galop\-voucher\-benefit|plus\ a\ galop\-voucher\-benefits|also\ a\ galop\ voucher\ benefit|also\ a\ galop\ voucher\ benefits|also\ a\ galop\-voucher\-benefit|also\ a\ galop\-voucher\-benefits|plus\ the\ galop\ voucher\ benefit|plus\ the\ galop\ voucher\ benefits|plus\ the\ galop\-voucher\-benefit|plus\ the\ galop\-voucher\-benefits|also\ the\ galop\ voucher\ benefit|also\ the\ galop\ voucher\ benefits|also\ the\ galop\-voucher\-benefit|also\ the\ galop\-voucher\-benefits|plus\ galop\-voucher\-benefit|plus\ galop\-voucher\-benefits|also\ galop\-voucher\-benefit|also\ galop\-voucher\-benefits|galop\ voucher\ benefit\ worth\ up\ to\ \$500|galop\ voucher\ benefits\ worth\ up\ to\ \$500|galop\ voucher\ benefit\ worth\ up\ to\ \$100|galop\ voucher\ benefits\ worth\ up\ to\ \$100|galop\ voucher\ benefit\ worth\ up\ to\ \$250|galop\ voucher\ benefits\ worth\ up\ to\ \$250|galop\ voucher\ benefit\ worth\ up\ to\ \$1000|galop\ voucher\ benefits\ worth\ up\ to\ \$1000|galop\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|galop\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|galop\ voucher\ benefit\ on\ offer\ now|galop\ voucher\ benefits\ on\ offer\ now|galop\ voucher\ benefit\ after\ three\ months|galop\ voucher\ benefits\ after\ three\ months|galop\ voucher\ benefit\ after\ 6\ months|galop\ voucher\ benefits\ after\ 6\ months|galop\ voucher\ benefit\ after\ one\ year|galop\ voucher\ benefits\ after\ one\ year|galop\ voucher\ benefit\ after\ 1\ year|galop\ voucher\ benefits\ after\ 1\ year|galop\ voucher\ benefit\ after\ 12\ months|galop\ voucher\ benefits\ after\ 12\ months|galop\ voucher\ benefit\ from\ day\ 1|galop\ voucher\ benefits\ from\ day\ 1|galop\ voucher\ benefit\ starting\ day\ one|galop\ voucher\ benefits\ starting\ day\ one|galop\ voucher\ benefit\ after\ 90\ days\ of\ employment|galop\ voucher\ benefits\ after\ 90\ days\ of\ employment|galop\ voucher\ benefit\ provided\ to\ all\ team\ members|galop\ voucher\ benefits\ provided\ to\ all\ team\ members|galop\ voucher\ benefits\ for\ all\ team\ members|a\ galop\ voucher\ benefit\ worth\ \$500|the\ galop\ voucher\ benefit\ worth\ \$500|a\ galop\ voucher\ benefits\ on\ offer|the\ galop\ voucher\ benefits\ on\ offer|a\ galop\ voucher\ benefit\ on\ offer\ now|the\ galop\ voucher\ benefit\ on\ offer\ now|plus\ a\ galop\ voucher\ benefit\ program|also\ a\ galop\ voucher\ benefit\ program|galop\ voucher\ benefit\ program\ on\ offer|galop\ voucher\ benefits\ program\ on\ offer|galop\ voucher\ benefit\ perk\ on\ offer|galop\ voucher\ benefits\ perk\ on\ offer|galop\ voucher\ benefit\ etc|galop\ voucher\ benefits\ etc|galop\ voucher\ benefit\ etc\.|galop\ voucher\ benefits\ etc\.|galop\ voucher\ benefit\ provided!|galop\ voucher\ benefits\ provided!|galop\ voucher\ benefit\ as\ standard|galop\ voucher\ benefits\ as\ standard|galop\ voucher\ benefit\ included\ now|galop\ voucher\ benefits\ included\ now|galop\ voucher\ benefit\ included\ daily|galop\ voucher\ benefits\ included\ daily|galop\ voucher\ benefit\ included\ weekly|galop\ voucher\ benefits\ included\ weekly|galop\ voucher\ benefit\ included\ monthly|galop\ voucher\ benefits\ included\ monthly|galop\ voucher\ benefit\ included\ today|galop\ voucher\ benefits\ included\ today|galop\ voucher\ benefit\ provided\ now|galop\ voucher\ benefits\ provided\ now|galop\ voucher\ benefit\ provided\ daily|galop\ voucher\ benefits\ provided\ daily|galop\ voucher\ benefit\ provided\ today|galop\ voucher\ benefits\ provided\ today|a\ galop\ voucher\ benefit!|a\ galop\ voucher\ benefits!|the\ galop\ voucher\ benefit!|a\ galop\ voucher\ benefit\ included\ now|the\ galop\ voucher\ benefit\ included\ now|a\ galop\ voucher\ benefit\ etc|the\ galop\ voucher\ benefit\ etc|galop\-voucher\-benefit\ etc|galop\-voucher\-benefits\ etc|galop\-voucher\-benefit\ included\ now|galop\-voucher\-benefits\ included\ now|galop\ voucher\ benefit\ upon\ hire|galop\ voucher\ benefits\ upon\ hire|galop\ voucher\ benefit\ on\ hire|galop\ voucher\ benefits\ on\ hire|galop\ voucher\ benefit\ at\ hire|galop\ voucher\ benefits\ at\ hire|galop\ voucher\ benefit\ upon\ hiring|galop\ voucher\ benefits\ upon\ hiring|galop\ voucher\ benefit\ when\ hired|galop\ voucher\ benefits\ when\ hired|galop\ voucher\ benefit\ after\ hiring|galop\ voucher\ benefits\ after\ hiring|galop\ voucher\ benefit\ upon\ starting|galop\ voucher\ benefits\ upon\ starting|galop\ voucher\ benefit\ on\ starting|galop\ voucher\ benefits\ on\ starting|galop\ voucher\ benefit\ upon\ joining\ us|galop\ voucher\ benefits\ upon\ joining\ us|galop\ voucher\ benefit\ upon\ employment|galop\ voucher\ benefits\ upon\ employment|galop\ voucher\ benefit\ on\ employment|galop\ voucher\ benefits\ on\ employment|galop\ voucher\ benefit\ from\ hire|galop\ voucher\ benefits\ from\ hire|galop\ voucher\ benefit\ upon\ onboarding|galop\ voucher\ benefits\ upon\ onboarding|galop\ voucher\ benefit\ after\ onboarding|galop\ voucher\ benefits\ after\ onboarding|galop\ voucher\ benefit\ upon\ acceptance|galop\ voucher\ benefits\ upon\ acceptance|galop\ voucher\ benefit\ on\ acceptance|galop\ voucher\ benefits\ on\ acceptance|a\ galop\ voucher\ benefit\ upon\ hire|the\ galop\ voucher\ benefit\ upon\ hire|galop\-voucher\-benefit\ upon\ hire|galop\-voucher\-benefits\ upon\ hire|galop\ voucher\ benefit\ effective\ immediately|galop\ voucher\ benefits\ effective\ immediately|galop\ voucher\ benefit\ effective\ on\ hire|galop\ voucher\ benefits\ effective\ on\ hire|galop\ voucher\ benefit\ effective\ upon\ hire|galop\ voucher\ benefits\ effective\ upon\ hire|galop\ voucher\ benefit\ starting\ immediately|galop\ voucher\ benefits\ starting\ immediately|galop\ voucher\ benefit\ available\ immediately|galop\ voucher\ benefits\ available\ immediately|galop\ voucher\ benefit\ from\ the\ start|galop\ voucher\ benefits\ from\ the\ start|galop\ voucher\ benefit\ right\ away|galop\ voucher\ benefits\ right\ away|galop\ voucher\ benefit\ on\ day\ one|galop\ voucher\ benefits\ on\ day\ one|galop\ voucher\ benefit\ from\ your\ first\ day|galop\ voucher\ benefits\ from\ your\ first\ day|galop\ voucher\ benefit\ on\ your\ first\ day|galop\ voucher\ benefits\ on\ your\ first\ day|galop\ voucher\ benefit\ from\ your\ start\ date|galop\ voucher\ benefits\ from\ your\ start\ date|galop\ voucher\ benefit\ on\ your\ start\ date|galop\ voucher\ benefits\ on\ your\ start\ date|galop\ voucher\ benefit\ upon\ your\ start\ date|galop\ voucher\ benefits\ upon\ your\ start\ date|galop\ voucher\ benefit\ effective\ day\ one|galop\ voucher\ benefits\ effective\ day\ one|galop\ voucher\ benefit\ starting\ day\ 1|galop\ voucher\ benefits\ starting\ day\ 1|galop\ voucher\ benefit\ from\ the\ first\ day|galop\ voucher\ benefits\ from\ the\ first\ day|a\ galop\ voucher\ benefit\ effective\ immediately|the\ galop\ voucher\ benefit\ effective\ immediately|galop\-voucher\-benefit\ effective\ immediately|galop\-voucher\-benefits\ effective\ immediately|galop\ voucher\ benefit\ on\ request|galop\ voucher\ benefits\ on\ request|galop\ voucher\ benefit\ upon\ request|galop\ voucher\ benefits\ upon\ request|galop\ voucher\ benefit\ by\ request|galop\ voucher\ benefits\ by\ request|galop\ voucher\ benefit\ available\ on\ request|galop\ voucher\ benefits\ available\ on\ request|galop\ voucher\ benefit\ available\ upon\ request|galop\ voucher\ benefits\ available\ upon\ request|galop\ voucher\ benefit\ on\ demand|galop\ voucher\ benefits\ on\ demand|galop\ voucher\ benefit\ upon\ demand|galop\ voucher\ benefits\ upon\ demand|galop\ voucher\ benefit\ by\ demand|galop\ voucher\ benefits\ by\ demand|galop\ voucher\ benefit\ available\ on\ demand|galop\ voucher\ benefits\ available\ on\ demand|galop\ voucher\ benefit\ when\ requested|galop\ voucher\ benefits\ when\ requested|galop\ voucher\ benefit\ if\ requested|galop\ voucher\ benefits\ if\ requested|galop\ voucher\ benefit\ as\ requested|galop\ voucher\ benefits\ as\ requested|galop\ voucher\ benefit\ on\ application|galop\ voucher\ benefits\ on\ application|galop\ voucher\ benefit\ upon\ application|galop\ voucher\ benefits\ upon\ application|galop\ voucher\ benefit\ by\ application|galop\ voucher\ benefits\ by\ application|galop\ voucher\ benefit\ when\ you\ apply|galop\ voucher\ benefits\ when\ you\ apply|a\ galop\ voucher\ benefit\ on\ request|the\ galop\ voucher\ benefit\ on\ request|galop\-voucher\-benefit\ on\ request|galop\-voucher\-benefits\ on\ request|galop\ voucher\ benefit\ tax\-free|galop\ voucher\ benefits\ tax\-free|galop\ voucher\ benefit\ tax\ free|galop\ voucher\ benefits\ tax\ free|galop\ voucher\ benefit\ pre\-tax|galop\ voucher\ benefits\ pre\-tax|galop\ voucher\ benefit\ post\-tax|galop\ voucher\ benefits\ post\-tax|galop\ voucher\ benefit\ after\ tax|galop\ voucher\ benefits\ after\ tax|galop\ voucher\ benefit\ before\ tax|galop\ voucher\ benefits\ before\ tax|galop\ voucher\ benefit\ tax\ exempt|galop\ voucher\ benefits\ tax\ exempt|galop\ voucher\ benefit\ tax\-exempt|galop\ voucher\ benefits\ tax\-exempt|galop\ voucher\ benefit\ grossed\ up|galop\ voucher\ benefits\ grossed\ up|galop\ voucher\ benefit\ net\ of\ tax|galop\ voucher\ benefits\ net\ of\ tax|galop\ voucher\ benefit\ tax\ advantaged|galop\ voucher\ benefits\ tax\ advantaged|galop\ voucher\ benefit\ tax\-advantaged|galop\ voucher\ benefits\ tax\-advantaged|galop\ voucher\ benefit\ with\ tax\ relief|galop\ voucher\ benefits\ with\ tax\ relief|galop\ voucher\ benefit\ including\ tax\ relief|galop\ voucher\ benefits\ including\ tax\ relief|galop\ voucher\ benefit\ tax\ deductible|galop\ voucher\ benefits\ tax\ deductible|galop\ voucher\ benefit\ tax\-deductible|galop\ voucher\ benefits\ tax\-deductible|a\ galop\ voucher\ benefit\ tax\-free|the\ galop\ voucher\ benefit\ tax\-free|galop\-voucher\-benefit\ tax\-free|galop\-voucher\-benefits\ tax\-free)[.!)]?$/.test(x));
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
