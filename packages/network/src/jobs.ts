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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:gqom\ pass\ benefit|gqom\ pass\ benefit\ program|gqom\ pass\ provided\ benefit|gqom\ pass\ allowance\ benefit|gqom\ pass\ stipend\ benefit|gqom\ pass\ coverage\ benefit|gqom\ pass\ perk\ benefit\ program|gqom\ pass\ access\ benefit\ program|gqom\ pass\ benefit\ provided|employee\ gqom\ pass\ benefit|gqom\ pass\ benefit\ program\ provided|gqom\ pass\ benefits|gqom\ pass\ benefit\ included|gqom\ pass\ benefit\ package|includes\ gqom\ pass\ benefit|free\ gqom\ pass\ benefit|gqom\ pass\ benefit\-program|gqom\-pass\ benefit\-program|gqom\ pass\ benefit\ plan|gqom\ pass\ benefit\ offered|gqom\ pass\ benefits\ program|gqom\ pass\-benefit|gqom\-pass\ benefit|gqom\-pass\-benefit|gqom\ pass\-benefit\ program|gqom\ pass\ benefits\ package|employee\ gqom\ pass\ benefits|gqom\ pass\ benefits\ included|gqom\-pass\ benefits|gqom\ pass\ benefits\ plan|gqom\ pass\ benefits\ offered|includes\ gqom\ pass\ benefits|free\ gqom\ pass\ benefits|a\ gqom\ pass\ benefit|the\ gqom\ pass\ benefit|\(gqom\ pass\ benefit\)|gqom\ pass\ benefit\?|gqom\ pass\ benefit:|gqom\ pass\ benefits\ program\ provided|gqom–pass\ benefit|a\ gqom\ pass\ benefits|the\ gqom\ pass\ benefits|free\ gqom\ pass\ benefits\ program|includes\ gqom\ pass\ benefit\ program|free\ gqom\ pass\ benefit\ program|gqom\ pass\ benefit\ available|gqom\ pass\ benefits\ available|employee\ gqom\ pass\ benefits\ program|our\ gqom\ pass\ benefit|with\ gqom\ pass\ benefit|gqom\ pass–benefit|gqom\ pass\ benefit\ for\ employees|gqom\ pass\ benefits\ for\ employees|gqom\ pass\ benefit\ for\ all\ employees|gqom\ pass\ benefits\ for\ all\ employees|gqom\ pass\ benefit\ for\ staff|gqom\ pass\ benefits\ for\ staff|gqom\ pass\ benefit\ for\ all\ staff|gqom\ pass\ benefits\ for\ all\ staff|gqom—pass\ benefit|gqom\ pass—benefit|gqom—pass\ benefits|gqom\ pass—benefits|gqom–pass\ benefits|gqom\ pass–benefits|gqom\ pass\-benefits|gqom\-pass\-benefits|gqom\ pass\-benefits\ program|gqom\-pass\ benefits\ program|gqom\-pass\ benefit\ program|gqom\-pass\ benefit\ plan|gqom\-pass\ benefits\ plan|gqom\ pass\ benefit\ programs|gqom\ pass\ benefits\ programs|gqom\ pass\ benefits\-program|gqom–pass\ benefit\ program|gqom—pass\ benefit\ program|a\ gqom\ pass\ benefit\ program|the\ gqom\ pass\ benefit\ program|a\ gqom\ pass\ benefits\ program|gqom–pass–benefit|gqom–pass–benefits|gqom—pass—benefit|gqom\ pass\ benefit\ for\ team|gqom\ pass\ benefits\ for\ team|gqom\ pass\ benefit\ for\ the\ team|gqom\ pass\ benefits\ for\ the\ team|including\ gqom\ pass\ benefit|including\ gqom\ pass\ benefits|includes\ a\ gqom\ pass\ benefit|includes\ the\ gqom\ pass\ benefit|including\ a\ gqom\ pass\ benefit|including\ the\ gqom\ pass\ benefit|your\ gqom\ pass\ benefit|gqom\ pass\ benefit\ packages|gqom\ pass\ benefit\ plans|gqom\ pass\ benefits\ packages|gqom\ pass\ benefits\ plans|gqom\ pass\ benefit\ for\ everyone|gqom\ pass\ benefits\ for\ everyone|gqom\ pass\ benefit\ for\ members|gqom\ pass\ benefit\ for\ workers|gqom—pass—benefits|gqom\ pass\ benefit\ for\ team\ members|gqom\ pass\ benefits\ for\ team\ members|gqom\ pass\ benefit\ for\ the\ team\ members|gqom\ pass\ benefits\ for\ the\ team\ members|gqom\ pass\ benefit\ for\ all\ team\ members|gqom\ pass\ benefit\ for\ colleagues|gqom\ pass\ benefits\ for\ colleagues|gqom\ pass\ benefit\ for\ teammates|gqom\ pass\ benefits\ for\ teammates|gqom\ pass\ benefits\ for\ workers|gqom\ pass\ benefit\ for\ all\ workers|gqom\ pass\ benefit\ for\ personnel|gqom\ pass\ benefits\ for\ personnel|gqom\ pass\ benefits\ for\ all\ workers|gqom\ pass\ benefits\ for\ all\ team\ members|gqom\ pass\ benefit\ for\ all\ colleagues|gqom\ pass\ benefits\ for\ all\ colleagues|gqom\ pass\ benefit\ for\ all\ teammates|gqom\ pass\ benefits\ for\ all\ teammates|gqom\ pass\ benefit\ for\ all\ personnel|gqom\ pass\ benefits\ for\ all\ personnel|gqom\ pass\ benefits\ for\ all\ members|gqom\ pass\ benefit\ for\ all\ members|gqom\ pass\ benefit\ program\ for\ employees|gqom\ pass\ benefits\ program\ for\ employees|gqom\ pass\ benefit\ plan\ for\ staff|gqom\ pass\ benefits\ plan\ for\ staff|gqom\ pass\ benefit\ program\ for\ staff|gqom\ pass\ benefit\ plan\ for\ employees|gqom\ pass\ benefits\ program\ for\ staff|gqom\ pass\ benefits\ plan\ for\ employees|gqom\ pass\ benefit\ for\ our\ staff|gqom\ pass\ benefits\ for\ our\ staff|gqom\ pass\ benefit\ for\ our\ team|gqom\ pass\ benefits\ for\ our\ team|gqom\ pass\ benefit\ for\ our\ employees|employee\ gqom\ pass\ benefit\ program|employee\ gqom\ pass\ benefit\ plan|employees\ gqom\ pass\ benefit\ program|staff\ gqom\ pass\ benefit\ program|monthly\ gqom\ pass\ benefit|monthly\ gqom\ pass\ benefits|monthly\ gqom\ pass\ benefit\ program|monthly\ gqom\ pass\ benefits\ program|monthly\ gqom\ pass\ benefit\ plan|monthly\ gqom\ pass\ benefits\ plan|free\ gqom\ pass\ benefit\ plan|free\ gqom\ pass\ benefits\ plan|gqom\ pass\ benefit\ plan\ provided|gqom\ pass\ benefits\ plan\ provided|gqom\ pass\ benefit\ package\ provided|our\ gqom\ pass\ benefits|gqom\-pass\ benefit\ for\ staff|gqom\-pass\ benefits\ for\ staff|gqom\-pass\ benefit\ for\ employees|gqom\-pass\ benefit\ for\ team|gqom\-pass\ benefit\ for\ all\ employees|gqom\-pass\ benefit\ for\ all\ staff|gqom\ pass\ benefit\ for\ contractors|gqom\ pass\ benefits\ for\ contractors|gqom\ pass\ benefit\ scheme|gqom\ pass\ benefits\ scheme|a\ gqom\-pass\-benefit|a\ gqom\-pass\ benefit|a\ gqom\ pass\-benefit|the\ gqom\-pass\-benefit|the\ gqom\-pass\ benefits|the\ gqom\ pass\-benefits|the\ gqom\-pass\-benefits|gqom\-pass\ benefits\ programs|gqom\-pass\-benefits\ programs|gqom\ pass\-benefits\ programs|annual\ gqom\ pass\ benefit|annual\ gqom\ pass\ benefits|annual\ gqom\ pass\ benefit\ program|annual\ gqom\ pass\ benefit\ plan|gqom\ pass\ benefit\ for\ interns|gqom\ pass\ benefits\ for\ interns|gqom\ pass\ benefit\ program\ for\ interns|generous\ gqom\ pass\ benefit|generous\ gqom\ pass\ benefits|gqom\ pass\ benefit\ for\ you|gqom\ pass\ benefits\ for\ you|with\ a\ gqom\ pass\ benefit|with\ a\ gqom\ pass\ benefits|gqom\ pass\ benefit\ program\ for\ team|gqom\ pass\ benefits\ program\ for\ team|gqom\ pass\ benefit\ plan\ for\ team|gqom\ pass\ benefits\ plan\ for\ team|gqom\ pass\ benefit\ program\ for\ the\ team|gqom\ pass\ benefit\ plan\ for\ the\ team|gqom\ pass\ benefit\ program\ for\ our\ team|gqom\ pass\ benefit\ plan\ for\ our\ team|gqom\ pass\ benefit\ package\ for\ team|gqom\ pass\ benefits\ package\ for\ team|gqom\ pass\ benefit\ programs\ for\ team|gqom\ pass\ benefit\ plans\ for\ team|gqom\ pass\ benefit\ for\ new\ hires|gqom\ pass\ benefits\ for\ new\ hires|gqom\ pass\ benefit\ program\ for\ new\ hires|quarterly\ gqom\ pass\ benefit|quarterly\ gqom\ pass\ benefits|quarterly\ gqom\ pass\ benefit\ program|quarterly\ gqom\ pass\ benefit\ plan|gqom\ passs\ benefit|gqom\ passs\ benefits|gqom\ pass\ benefit\ monthly|gqom\ pass\ benefits\ monthly|wellness\ gqom\ pass\ benefit|gqom\ pass\ benefit\.\.\.|gqom\ pass\ benefit\ program\ for\ all\ employees|gqom\ pass\ benefit\ plan\ for\ all\ staff|gqom\ pass\ benefit\ package\ for\ employees|gqom\ pass\ benefit\ program\ for\ contractors|gqom\ pass\ benefit\ scheme\ for\ employees|gqom\ pass\ benefit\ available\ for\ employees|gqom\ pass\ benefit\ included\ for\ staff|gqom\ pass\ benefit\ stipend|gqom\ pass\ benefit\ of\ \$100|gqom\ pass\ benefits\ program\ for\ all\ employees|gqom\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ gqom\ pass\ benefit|free\ monthly\ gqom\ pass\ benefits|monthly\ free\ gqom\ pass\ benefit|free\ weekly\ gqom\ pass\ benefit|free\ annual\ gqom\ pass\ benefit|free\ quarterly\ gqom\ pass\ benefit|weekly\ gqom\ pass\ benefit|weekly\ gqom\ pass\ benefits|daily\ gqom\ pass\ benefit|daily\ gqom\ pass\ benefits|generous\ gqom\ pass\ benefit\ program|generous\ gqom\ pass\ benefits\ program|generous\ gqom\ pass\ benefit\ plan|generous\ gqom\ pass\ benefit\ package|monthly\ gqom\ pass\ benefit\ package|monthly\ gqom\ pass\ benefits\ package|annual\ gqom\ pass\ benefit\ package|quarterly\ gqom\ pass\ benefit\ package|weekly\ gqom\ pass\ benefit\ package|monthly\ gqom\ pass\ stipend\ benefit|gqom\ pass\ benefit\ entitlement|gqom\ pass\ benefits\ entitlement|gqom\ pass\ benefit\ offer|gqom\ pass\ benefits\ offer|gqom\ pass\ benefit\ perk|gqom\ pass\ benefits\ perk|gqom\ pass\ benefit\ available\ for\ staff|gqom\ pass\ benefit\ \(included\)|gqom\ pass\ benefits\ \(included\)|free\ gqom\ pass\ benefit\ for\ staff|free\ gqom\ pass\ benefits\ for\ staff|free\ gqom\ pass\ benefit\ for\ employees|free\ gqom\ pass\ benefits\ for\ employees|free\ gqom\ pass\ benefit\ for\ team|free\ gqom\ pass\ benefit\ for\ all\ staff|free\ gqom\ pass\ benefit\ for\ our\ staff|free\ gqom\ pass\ benefit\ for\ our\ team|our\ gqom\ pass\ benefit\ program|our\ gqom\ pass\ benefits\ program|our\ gqom\ pass\ benefit\ plan|our\ gqom\ pass\ benefits\ plan|our\ gqom\ pass\ benefit\ package|our\ gqom\ pass\ benefits\ package|your\ gqom\ pass\ benefit\ program|your\ gqom\ pass\ benefit\ plan|gqom\ pass\ benefit\ for\ remote\ staff|gqom\ pass\ benefits\ for\ remote\ staff|gqom\ pass\ benefit\ for\ remote\ employees|gqom\ pass\ benefits\ for\ remote\ employees|gqom\ pass\ benefit\ for\ remote\ team|gqom\ pass\ benefit\ for\ remote\ workers|gqom\ pass\ benefit\ for\ remote\ team\ members|remote\ gqom\ pass\ benefit|remote\ gqom\ pass\ benefits|remote\ gqom\ pass\ benefit\ program|gqom\ pass\ benefit\ for\ hybrid\ staff|gqom\ pass\ benefit\ for\ hybrid\ employees|hybrid\ gqom\ pass\ benefit|gqom\ pass\ benefit\ for\ on\-site\ staff|staff\ gqom\ pass\ benefit|staff\ gqom\ pass\ benefits|gqom\ pass\ benefit\ schemes|gqom\ pass\ benefits\ schemes|gqom\ pass\ benefit\ of\ \$50|gqom\ pass\ benefits\ of\ \$50|gqom\ pass\ benefit\ of\ \$25|gqom\ pass\ benefit\ of\ \$200|monthly\ free\ gqom\ pass\ benefits|free\ monthly\ gqom\ pass\ benefit\ program|with\ gqom\ pass\ benefits|with\ the\ gqom\ pass\ benefit|with\ the\ gqom\ pass\ benefits|our\ gqom\ pass\ benefit\ for\ staff|our\ gqom\ pass\ benefits\ for\ staff|our\ gqom\ pass\ benefit\ for\ employees|our\ gqom\ pass\ benefit\ for\ team|your\ gqom\ pass\ benefit\ for\ staff|gqom\ pass\ benefits\ provided|gqom\ pass\ benefit\ provided\ for\ staff|weekly\ gqom\ pass\ benefit\ program|weekly\ gqom\ pass\ benefits\ program|weekly\ gqom\ pass\ benefit\ plan|daily\ gqom\ pass\ benefit\ program|gqom\ pass\ benefit\ for\ part\-timers|gqom\ pass\ benefits\ for\ part\-timers|gqom\ pass\ benefit\ for\ part\-time\ staff|gqom\ pass\ benefit\ for\ full\-time\ staff|complimentary\ gqom\ pass\ benefit|complimentary\ gqom\ pass\ benefits|gqom\ pass\ benefit\ for\ vendors|gqom\ pass\ benefits\ for\ vendors|gqom\ pass\ benefit\ onsite|gqom\ pass\ benefits\ onsite|gqom\ pass\ benefit\ on\-site|gqom\ pass\ benefit\ for\ seasonal\ staff|gqom\ pass\ benefits\ for\ seasonal\ staff|gqom\ pass\ benefit\ for\ temporary\ staff|gqom\ pass\ benefits\ for\ temporary\ staff|gqom\ pass\ benefit\ for\ contract\ staff|gqom\ pass\ benefits\ for\ contract\ staff|gqom\ pass\ benefits\ for\ on\-site\ staff|gqom\ pass\ benefits\ for\ on\-site\ employees|gqom\ pass\ benefits\ for\ hybrid\ staff|gqom\ pass\ benefits\ for\ hybrid\ employees|gqom\ pass\ benefit\ for\ hybrid\ team|gqom\ pass\ benefits\ for\ hybrid\ team|gqom\ pass\ benefits\ for\ remote\ workers|gqom\ pass\ benefit\ for\ on\-site\ team|gqom\ pass\ benefits\ for\ on\-site\ team|gqom\ pass\ benefit\ for\ on\-site\ workers|gqom\ pass\ benefits\ for\ on\-site\ workers|gqom\ pass\ benefit\ included\ for\ everyone|gqom\ pass\ benefits\ included\ for\ everyone|gqom\ pass\ benefit\ \(free\)|gqom\ pass\ benefits\ \(free\)|gqom\ pass\ benefit\ for\ seasonal\ employees|gqom\ pass\ benefit\ for\ temporary\ employees|seasonal\ gqom\ pass\ benefit|temporary\ gqom\ pass\ benefit|gqom\ pass\ benefit\ for\ seasonal\ workers|gqom\ pass\ benefits\ for\ seasonal\ workers|gqom\ pass\ benefit\ for\ contract\ workers|gqom\ pass\ benefits\ for\ contract\ workers|gqom\ pass\ benefit\ for\ hybrid\ workers|gqom\ pass\ benefits\ for\ hybrid\ workers|gqom\ pass\ benefit\ options|gqom\ pass\ benefits\ options|gqom\ pass\ benefit\ option|gqom\ pass\ benefit\ for\ volunteers|gqom\ pass\ benefits\ for\ volunteers|gqom\ pass\ benefits\?|gqom\ pass\ benefits:|gqom\ pass\ benefits\.|gqom\ pass\ benefits!|gqom\ pass\ benefits\)|gqom\ pass\ benefit\ included\ for\ all|employees\ gqom\ pass\ benefit|employees\ gqom\ pass\ benefits|a\ gqom\ pass\ benefit\ for\ employees|a\ gqom\ pass\ benefit\ for\ staff|the\ gqom\ pass\ benefit\ for\ employees|the\ gqom\ pass\ benefit\ for\ staff|gqom\ pass\ benefit\ for\ the\ whole\ team|gqom\ pass\ benefits\ for\ the\ whole\ team|gqom\ pass\ benefit\ for\ everybody|gqom\ pass\ benefits\ for\ everybody|paid\ gqom\ pass\ benefit|paid\ gqom\ pass\ benefits|gqom\ pass\ benefit\ reimbursement|gqom\ pass\ benefits\ reimbursement|gqom\ pass\ benefit\ for\ new\ staff|gqom\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ gqom\ pass\ benefit|includes\ generous\ gqom\ pass\ benefit|gqom\ pass\ benefit\ for\ new\ employees|gqom\ pass\ benefits\ for\ new\ employees|gqom\ pass\ benefit\ for\ all|gqom\ pass\ benefits\ for\ all|gqom\ pass\ benefit\ for\ the\ staff|gqom\ pass\ benefits\ for\ the\ staff|gqom\ pass\ benefit\ for\ the\ employees|gqom\ pass\ benefits\ for\ the\ employees|gqom\ pass\ benefit\ for\ people|gqom\ pass\ benefits\ for\ people|gqom\ pass\ benefit\ for\ the\ office|gqom\ pass\ benefits\ for\ the\ office|offers\ gqom\ pass\ benefit|offers\ gqom\ pass\ benefits|gqom\ pass\ benefit\ at\ no\ cost|gqom\ pass\ benefits\ at\ no\ cost|gqom\ pass\ benefit\ annually|gqom\ pass\ benefits\ annually|gqom\ pass\ benefit\ yearly|gqom\ pass\ benefits\ yearly|gqom\ pass\ benefit\ for\ staff\ members|gqom\ pass\ benefits\ for\ staff\ members|gqom\ pass\ benefit\ of\ \$75|gqom\ pass\ benefit\ of\ \$150|gqom\ pass\ benefit\ of\ \$1000|yearly\ gqom\ pass\ benefit|yearly\ gqom\ pass\ benefits|we\ offer\ a\ gqom\ pass\ benefit|we\ offer\ gqom\ pass\ benefit|gqom\ pass\ benefit\ applies|gqom\ pass\ benefits\ apply|gqom\ pass\ benefit\ eligibility|gqom\ pass\ benefits\ eligibility|gqom\ pass\ benefit\ for\ freelancers|gqom\ pass\ benefits\ for\ freelancers|gqom\ pass\ benefit\ for\ gig\ workers|gqom\ pass\ benefit\ for\ shift\ workers|gqom\ pass\ benefit\ for\ night\ staff|gqom\ pass\ benefit\ for\ weekend\ staff|gqom\ pass\ benefit\ for\ hourly\ staff|gqom\ pass\ benefit\ for\ managers|gqom\ pass\ benefit\ for\ directors|gqom\ pass\ benefit\ for\ drivers|gqom\ pass\ benefit\ for\ nurses|gqom\ pass\ benefit\ for\ trainees|gqom\ pass\ benefit\ for\ part\-time\ workers|gqom\ pass\ benefits\ for\ part\-time\ workers|gqom\ pass\ benefit\ for\ full\-time\ workers|gqom\ pass\ benefits\ for\ full\-time\ workers|gqom\ pass\ benefit\ for\ our\ contractors|gqom\ pass\ benefits\ for\ our\ contractors|gqom\ pass\ benefit\ of\ \$250|gqom\ pass\ benefit\ of\ \$300|gqom\ pass\ benefit\ worth\ \$100|gqom\ pass\ benefit\ worth\ \$500|gqom\ pass\ benefit\ up\ to\ \$100|gqom\ pass\ benefits\ up\ to\ \$100|gqom\ pass\ benefit\ \(monthly\)|gqom\ pass\ benefits\ \(monthly\)|gqom\ pass\ benefit\ \(remote\)|gqom\ pass\ benefit\ \(for\ employees\)|gqom\ pass\ benefit\ subsidy|gqom\ pass\ benefit\ discount|gqom\ pass\ benefit\ voucher|subsidized\ gqom\ pass\ benefit|subsidized\ gqom\ pass\ benefits|company\ gqom\ pass\ benefit|company\ gqom\ pass\ benefits|gqom\ pass\ benefit\ –\ program|gqom\ pass\ benefit\ –\ included|gqom\ pass\ benefit!!|gqom\ pass\ benefits!!|gqom\ pass\ benefit!\?|gqom\ pass\ benefit\ for\ students|gqom\ pass\ benefits\ for\ students|gqom\ pass\ benefit\ for\ learners|gqom\ pass\ benefits\ for\ learners|gqom\ pass\ benefit\ for\ pupils|gqom\ pass\ benefit\ for\ teachers|gqom\ pass\ benefit\ for\ parents|gqom\ pass\ benefit\ for\ graduates|gqom\ pass\ benefit\ for\ alumni|gqom\ pass\ benefit\ for\ a\ student|student\ gqom\ pass\ benefit|student\ gqom\ pass\ benefits|gqom\ pass\ benefit\ credit|gqom\ pass\ benefits\ credit|gqom\ pass\ benefit\ credits|gqom\ pass\ benefit\ worth\ \$250|gqom\ pass\ benefits\ worth\ \$250|gqom\ pass\ benefit\ worth\ \$50|gqom\ pass\ benefit\ worth\ \$200|gqom\ pass\ benefit\ worth\ \$75|gqom\ pass\ benefit\ worth\ \$150|gqom\ pass\ benefit\ of\ \$500|gqom\ pass\ benefits\ of\ \$500|gqom\ pass\ benefit\ up\ to\ \$250|gqom\ pass\ benefits\ up\ to\ \$250|gqom\ pass\ benefit\ allowance|gqom\ pass\ benefits\ allowance|gqom\ pass\ benefit\ cashback|gqom\ pass\ benefit\ rebate|gqom\ pass\ benefit\ refund|gqom\ pass\ benefit\-programs|gqom\ pass\ benefits\-programs|gqom\ pass\ benefit\-plans|gqom\ pass\ benefit\-packages|gqom\ pass\ benefit–program|gqom\ pass\ benefit–programs|gqom\ pass\ benefit–plan|gqom\ pass\ benefit–plans|gqom\ pass\ benefit–package|gqom\ pass\ benefit–packages|gqom\ pass\ benefits–program|gqom\ pass\ benefits–programs|gqom\ pass\ benefit—program|gqom\ pass\ benefit—programs|gqom\ pass\ benefit—plan|gqom\ pass\ benefit—package|gqom\ pass\ benefit\ \(staff\)|gqom\ pass\ benefits\ \(staff\)|gqom\ pass\ benefit\ \(employees\)|gqom\ pass\ benefit\ \(team\)|gqom\ pass\ benefit\ \(all\ staff\)|gqom\ pass\ benefit\ \(everyone\)|gqom\ pass\ benefit\ \(for\ staff\)|no\ gqom\ pass\ benefit|no\ gqom\ pass\ benefits|gqom\ pass\ benefit\ policy|gqom\ pass\ benefits\ policy|gqom\ pass\ benefit\ policies|gqom\ pass\ benefits–plan|gqom\ pass\ benefits–plans|gqom\ pass\ benefits–package|gqom\ pass\ benefits–packages|gqom\ pass\ benefits—program|gqom\ pass\ benefits—programs|gqom\ pass\ benefits—plan|gqom\ pass\ benefits—plans|gqom\ pass\ benefits—package|gqom\ pass\ benefits—packages|gqom\ pass\ benefit—plans|gqom\ pass\ benefit—packages|gqom\ pass\ benefit\-perk|gqom\ pass\ benefit\-perks|gqom\ pass\ benefits\-perk|gqom\ pass\ benefit\-scheme|gqom\ pass\ benefit\-schemes|gqom\ pass\ benefit\-option|gqom\ pass\ benefit\-options|gqom\ pass\ benefit\-policy|gqom\ pass\ benefit\-policies|gqom\ pass\ benefit\-entitlement|gqom\ pass\ benefit\-reimbursement|gqom\ pass\ benefit\-stipend|gqom\ pass\ benefit\-allowance|a\ gqom\ pass\ benefit\ plan|a\ gqom\ pass\ benefit\ plans|a\ gqom\ pass\ benefit\ package|a\ gqom\ pass\ benefit\ packages|a\ gqom\ pass\ benefits\ plan|a\ gqom\ pass\ benefits\ package|a\ gqom\ pass\ benefit\ perk|a\ gqom\ pass\ benefit\ scheme|a\ gqom\ pass\ benefit\ policy|the\ gqom\ pass\ benefit\ plan|the\ gqom\ pass\ benefit\ package|the\ gqom\ pass\ benefits\ plan|the\ gqom\ pass\ benefits\ package|the\ gqom\ pass\ benefit\ perk|the\ gqom\ pass\ benefit\ scheme|gqom\ pass\ benefit\ today|gqom\ pass\ benefits\ today|gqom\ pass\ benefit\ now|gqom\ pass\ benefits\ now|gqom\ pass\ benefit\ plan\ today|gqom\ pass\ benefit\ program\ today|gqom\ pass\ benefit\ of\ \$400|gqom\ pass\ benefits\ of\ \$400|gqom\ pass\ benefit\ worth\ \$400|gqom\ pass\ benefits\ worth\ \$400|gqom\ pass\ benefit\ up\ to\ \$400|gqom\ pass\ benefits\ up\ to\ \$400|gqom\ pass\ benefit\ of\ \$600|gqom\ pass\ benefits\ of\ \$600|gqom\ pass\ benefit\ worth\ \$600|gqom\ pass\ benefits\ worth\ \$600|gqom\ pass\ benefit\ up\ to\ \$600|gqom\ pass\ benefits\ up\ to\ \$600|gqom\ pass\ benefit\ of\ \$800|gqom\ pass\ benefits\ of\ \$800|gqom\ pass\ benefit\ worth\ \$800|gqom\ pass\ benefits\ worth\ \$800|gqom\ pass\ benefit\ up\ to\ \$800|gqom\ pass\ benefits\ up\ to\ \$800|gqom\ pass\ benefit\ for\ dads|gqom\ pass\ benefits\ for\ dads|gqom\ pass\ benefit\ for\ fathers|gqom\ pass\ benefits\ for\ fathers|gqom\ pass\ benefits\ for\ parents|gqom\ pass\ benefit\ for\ crew|gqom\ pass\ benefits\ for\ crew|gqom\ pass\ benefit\ for\ aides|gqom\ pass\ benefits\ for\ aides|gqom\ pass\ benefit\ for\ temps|gqom\ pass\ benefits\ for\ temps|gqom\ pass\ benefit\ for\ helpers|gqom\ pass\ benefits\ for\ helpers|gqom\ pass\ benefit\ for\ apprentices|gqom\ pass\ benefits\ for\ apprentices|gqom\ pass\ benefit\ for\ applicants|gqom\ pass\ benefits\ for\ applicants|gqom\ pass\ benefit\ for\ candidates|gqom\ pass\ benefits\ for\ candidates|gqom\ pass\ benefit\ for\ executives|gqom\ pass\ benefits\ for\ executives|gqom\ pass\ benefit\ bonus|gqom\ pass\ benefits\ bonus|gqom\ pass\ benefit\ grant|gqom\ pass\ benefits\ grant|gqom\ pass\ benefit\ points|gqom\ pass\ benefits\ points|gqom\ pass\ benefit\ reward|gqom\ pass\ benefits\ reward|gqom\ pass\ benefit\ coverage|gqom\ pass\ benefits\ coverage|gqom\ pass\ benefit\ fund|gqom\ pass\ benefits\ fund|gqom\ pass\ benefit\ support|gqom\ pass\ benefits\ support|additional\ gqom\ pass\ benefit|additional\ gqom\ pass\ benefits|extra\ gqom\ pass\ benefit|extra\ gqom\ pass\ benefits|gqom\ pass\ benefit\ \$400|gqom\ pass\ benefits\ \$400|gqom\ pass\ benefit\ \$600|gqom\ pass\ benefits\ \$600|gqom\ pass\ benefit\ \$800|gqom\ pass\ benefits\ \$800|gqom\ pass\ benefit\ \$900|gqom\ pass\ benefits\ \$900|gqom\ pass\ benefit\ of\ \$900|gqom\ pass\ benefits\ of\ \$900|gqom\ pass\ benefit\ worth\ \$900|gqom\ pass\ benefits\ worth\ \$900|gqom\ pass\ benefit\ up\ to\ \$900|gqom\ pass\ benefits\ up\ to\ \$900|gqom\ pass\ benefit\ for\ moms|gqom\ pass\ benefits\ for\ moms|gqom\ pass\ benefit\ for\ mothers|gqom\ pass\ benefits\ for\ mothers|gqom\ pass\ benefit\ for\ kids|gqom\ pass\ benefits\ for\ kids|gqom\ pass\ benefit\ for\ children|gqom\ pass\ benefits\ for\ children|gqom\ pass\ benefit\ for\ seniors|gqom\ pass\ benefits\ for\ seniors|gqom\ pass\ benefit\ for\ retirees|gqom\ pass\ benefits\ for\ retirees|gqom\ pass\ benefit\ for\ veterans|gqom\ pass\ benefits\ for\ veterans|gqom\ pass\ benefit\ for\ spouses|gqom\ pass\ benefits\ for\ spouses|gqom\ pass\ benefit\ for\ partners|gqom\ pass\ benefits\ for\ partners|gqom\ pass\ benefit\ for\ families|gqom\ pass\ benefits\ for\ families|gqom\ pass\ benefit\ for\ dependents|gqom\ pass\ benefits\ for\ dependents|gqom\ pass\ benefit\ card|gqom\ pass\ benefits\ card|gqom\ pass\ benefit\ pass|gqom\ pass\ benefits\ pass|gqom\ pass\ benefit\ access|gqom\ pass\ benefits\ access|gqom\ pass\ benefit\ entry|gqom\ pass\ benefits\ entry|gqom\ pass\ benefit\ \$1000|gqom\ pass\ benefits\ \$1000|gqom\ pass\ benefit\ worth\ \$1000|gqom\ pass\ benefits\ worth\ \$1000|gqom\ pass\ benefit\ up\ to\ \$1000|gqom\ pass\ benefits\ up\ to\ \$1000|gqom\ pass\ benefit\ \$125|gqom\ pass\ benefits\ \$125|gqom\ pass\ benefit\ \$175|gqom\ pass\ benefits\ \$175|gqom\ pass\ benefit\ for\ grandparents|gqom\ pass\ benefits\ for\ grandparents|gqom\ pass\ benefit\ for\ toddlers|gqom\ pass\ benefits\ for\ toddlers|gqom\ pass\ benefit\ for\ infants|gqom\ pass\ benefits\ for\ infants|gqom\ pass\ benefit\ for\ babies|gqom\ pass\ benefits\ for\ babies|gqom\ pass\ benefit\ for\ teens|gqom\ pass\ benefits\ for\ teens|gqom\ pass\ benefit\ for\ teenagers|gqom\ pass\ benefits\ for\ teenagers|gqom\ pass\ benefit\ for\ adults|gqom\ pass\ benefits\ for\ adults|gqom\ pass\ benefit\ for\ women|gqom\ pass\ benefits\ for\ women|gqom\ pass\ benefit\ for\ men|gqom\ pass\ benefits\ for\ men|gqom\ pass\ benefit\ for\ girls|gqom\ pass\ benefits\ for\ girls|gqom\ pass\ benefit\ for\ boys|gqom\ pass\ benefits\ for\ boys|gqom\ pass\ benefit\ ticket|gqom\ pass\ benefits\ ticket|gqom\ pass\ benefits\ voucher|gqom\ pass\ benefit\ membership|gqom\ pass\ benefits\ membership|gqom\ pass\ benefit\ subscription|gqom\ pass\ benefits\ subscription|gqom\ pass\ benefit\ \$1500|gqom\ pass\ benefits\ \$1500|gqom\ pass\ benefit\ worth\ \$1500|gqom\ pass\ benefits\ worth\ \$1500|gqom\ pass\ benefit\ up\ to\ \$1500|gqom\ pass\ benefits\ up\ to\ \$1500|gqom\ pass\ benefit\ \$225|gqom\ pass\ benefits\ \$225|gqom\ pass\ benefit\ \$275|gqom\ pass\ benefits\ \$275|gqom\ pass\ benefit\ is\ included|gqom\ pass\ benefits\ are\ included|gqom\ pass\ benefit\ is\ provided|gqom\ pass\ benefits\ are\ provided|gqom\ pass\ benefit\ \-\ included|gqom\ pass\ benefits\ \-\ included|gqom\ pass\ benefit\ \-\ provided|gqom\ pass\ benefits\ \-\ provided|a\ monthly\ gqom\ pass\ benefit|a\ monthly\ gqom\ pass\ benefits|the\ monthly\ gqom\ pass\ benefit|gqom\ pass\ benefit\ per\ month|gqom\ pass\ benefits\ per\ month|gqom\ pass\ benefit\ per\ year|gqom\ pass\ benefits\ per\ year|gqom\ pass\ benefit\ \(worth\ \$100\)|gqom\ pass\ benefits\ \(worth\ \$100\)|gqom\ pass\ benefit\ \&\ more|gqom\ pass\ benefits\ \&\ more|gqom\ pass\ benefit\ from\ day\ one|gqom\ pass\ benefits\ from\ day\ one|gqom\ pass\ benefit\ for\ every\ employee|gqom\ pass\ benefits\ for\ every\ employee|gqom\ pass\ benefit\ for\ each\ employee|gqom\ pass\ benefits\ for\ each\ employee|gqom\ pass\ benefit\ for\ every\ worker|gqom\ pass\ benefits\ for\ every\ worker|gqom\ pass\ benefit\ for\ each\ worker|gqom\ pass\ benefits\ for\ each\ worker|gqom\ pass\ benefit\ for\ employee|gqom\ pass\ benefits\ for\ employee|gqom\ pass\ benefit\ for\ worker|gqom\ pass\ benefits\ for\ worker|gqom\ pass\ benefit\ for\ all\ the\ staff|gqom\ pass\ benefits\ for\ all\ the\ staff|gqom\ pass\ benefit\ for\ all\ the\ employees|gqom\ pass\ benefits\ for\ all\ the\ employees|gqom\ pass\ benefit\ perks|gqom\ pass\ benefits\ perks|gqom\ pass\ benefit\ weekly|gqom\ pass\ benefits\ weekly|gqom\ pass\ benefit\ \$700|gqom\ pass\ benefits\ \$700|gqom\ pass\ benefit\ \$500|gqom\ pass\ benefits\ \$500|gqom\ pass\ benefit\ worth\ \$950|gqom\ pass\ benefits\ worth\ \$950|gqom\ pass\ benefit\ worth\ \$700|gqom\ pass\ benefits\ worth\ \$700|gqom\ pass\ benefit\ up\ to\ \$700|gqom\ pass\ benefits\ up\ to\ \$700|gqom\ pass\ benefit\ for\ sons|gqom\ pass\ benefits\ for\ sons|gqom\ pass\ benefit\ for\ daughters|gqom\ pass\ benefits\ for\ daughters|gqom\ pass\ benefit\ for\ siblings|gqom\ pass\ benefits\ for\ siblings|gqom\ pass\ benefit\ for\ brothers|gqom\ pass\ benefits\ for\ brothers|gqom\ pass\ benefit\ for\ sisters|gqom\ pass\ benefits\ for\ sisters|gqom\ pass\ benefit\ for\ husbands|gqom\ pass\ benefits\ for\ husbands|gqom\ pass\ benefit\ for\ wives|gqom\ pass\ benefits\ for\ wives|gqom\ pass\ benefit\ for\ grandchildren|gqom\ pass\ benefits\ for\ grandchildren|gqom\ pass\ benefit\ for\ nieces|gqom\ pass\ benefits\ for\ nieces|gqom\ pass\ benefit\ for\ nephews|gqom\ pass\ benefits\ for\ nephews|gqom\ pass\ benefit\ for\ uncles|gqom\ pass\ benefits\ for\ uncles|gqom\ pass\ benefit\ for\ aunts|gqom\ pass\ benefits\ for\ aunts|gqom\ pass\ benefit\ for\ cousins|gqom\ pass\ benefits\ for\ cousins|gqom\ pass\ benefit\ wallet|gqom\ pass\ benefits\ wallet|gqom\ pass\ benefit\ gift|gqom\ pass\ benefits\ gift|gqom\ pass\ benefit\ coupon|gqom\ pass\ benefits\ coupon|gqom\ pass\ benefit\ deal|gqom\ pass\ benefits\ deal|gqom\ pass\ benefit\ credit\ card|gqom\ pass\ benefits\ credit\ card|gqom\ pass\ benefit\ gift\ card|gqom\ pass\ benefits\ gift\ card|gqom\ pass\ benefit\ \$2000|gqom\ pass\ benefits\ \$2000|gqom\ pass\ benefit\ worth\ \$2000|gqom\ pass\ benefits\ worth\ \$2000|gqom\ pass\ benefit\ up\ to\ \$2000|gqom\ pass\ benefits\ up\ to\ \$2000|gqom\ pass\ benefit\ \$325|gqom\ pass\ benefits\ \$325|gqom\ pass\ benefit\ \$375|gqom\ pass\ benefits\ \$375|gqom\ pass\ benefit…|gqom\ pass\ benefits…|gqom\ pass\ benefit\ …|gqom\ pass\ benefits\ …|gqom\ pass\ benefit\-|gqom\ pass\ benefits\-|gqom\ pass\ benefit\ \-|gqom\ pass\ benefits\ \-|gqom\ pass\ benefit–|gqom\ pass\ benefits–|gqom\ pass\ benefit—|gqom\ pass\ benefits—|gqom\ pass\ benefit\ wallet\ for\ employees|gqom\ pass\ benefits\ wallet\ for\ employees|gqom\ pass\ benefit\ wallet\ for\ staff|gqom\ pass\ benefits\ wallet\ for\ staff|gqom\ pass\ benefit\ for\ in\-laws|gqom\ pass\ benefits\ for\ in\-laws|gqom\ pass\ benefit\ for\ stepchildren|gqom\ pass\ benefits\ for\ stepchildren|gqom\ pass\ benefit\ for\ stepkids|gqom\ pass\ benefits\ for\ stepkids|gqom\ pass\ benefit\ for\ foster\ children|gqom\ pass\ benefits\ for\ foster\ children|gqom\ pass\ benefit\ for\ adopted\ children|gqom\ pass\ benefits\ for\ adopted\ children|gqom\ pass\ benefit\ for\ godchildren|gqom\ pass\ benefits\ for\ godchildren|gqom\ pass\ benefit\ for\ grandsons|gqom\ pass\ benefits\ for\ grandsons|gqom\ pass\ benefit\ for\ granddaughters|gqom\ pass\ benefits\ for\ granddaughters|gqom\ pass\ benefit\ for\ great\-grandchildren|gqom\ pass\ benefits\ for\ great\-grandchildren|gqom\ pass\ benefit\ for\ parents\-in\-law|gqom\ pass\ benefits\ for\ parents\-in\-law|gqom\ pass\ benefit\ for\ mothers\-in\-law|gqom\ pass\ benefits\ for\ mothers\-in\-law|gqom\ pass\ benefit\ for\ fathers\-in\-law|gqom\ pass\ benefits\ for\ fathers\-in\-law|gqom\ pass\ benefit\ for\ sisters\-in\-law|gqom\ pass\ benefits\ for\ sisters\-in\-law|gqom\ pass\ benefit\ for\ brothers\-in\-law|gqom\ pass\ benefits\ for\ brothers\-in\-law|gqom\ pass\ benefit\ check|gqom\ pass\ benefits\ check|gqom\ pass\ benefit\ payout|gqom\ pass\ benefits\ payout|gqom\ pass\ benefit\ app|gqom\ pass\ benefits\ app|gqom\ pass\ benefit\ portal|gqom\ pass\ benefits\ portal|gqom\ pass\ benefit\ account|gqom\ pass\ benefits\ account|gqom\ pass\ benefit\ balance|gqom\ pass\ benefits\ balance|gqom\ pass\ benefit\ \$2500|gqom\ pass\ benefits\ \$2500|gqom\ pass\ benefit\ worth\ \$2500|gqom\ pass\ benefits\ worth\ \$2500|gqom\ pass\ benefit\ up\ to\ \$2500|gqom\ pass\ benefits\ up\ to\ \$2500|gqom\ pass\ benefit\ \$100|gqom\ pass\ benefits\ \$100|gqom\ pass\ benefit\ \$425|gqom\ pass\ benefits\ \$425|gqom\ pass\ benefit\ \$475|gqom\ pass\ benefits\ \$475|gqom\ pass\ benefit\ each\ month|gqom\ pass\ benefits\ each\ month|gqom\ pass\ benefit\ every\ month|gqom\ pass\ benefits\ every\ month|gqom\ pass\ benefit\ each\ year|gqom\ pass\ benefits\ each\ year|gqom\ pass\ benefit\ every\ year|gqom\ pass\ benefits\ every\ year|gqom\ pass\ benefit\ each\ week|gqom\ pass\ benefits\ each\ week|gqom\ pass\ benefit\ every\ week|gqom\ pass\ benefits\ every\ week|gqom\ pass\ benefit\ each\ day|gqom\ pass\ benefits\ each\ day|gqom\ pass\ benefit\ every\ day|gqom\ pass\ benefits\ every\ day|gqom\ pass\ benefit\ per\ week|gqom\ pass\ benefits\ per\ week|gqom\ pass\ benefit\ per\ day|gqom\ pass\ benefits\ per\ day|gqom\ pass\ benefit;|gqom\ pass\ benefits;|gqom\ pass\ benefit,|gqom\ pass\ benefits,|gqom\ pass\ benefit\ check\ for\ employees|gqom\ pass\ benefits\ check\ for\ employees|gqom\ pass\ benefit\ account\ for\ staff|gqom\ pass\ benefits\ account\ for\ staff|free\ gqom\ pass\ benefits\ for\ all\ staff|free\ gqom\ pass\ benefit\ for\ all\ employees|free\ gqom\ pass\ benefits\ for\ all\ employees|free\ gqom\ pass\ benefits\ for\ team|free\ gqom\ pass\ benefit\ for\ volunteers|free\ gqom\ pass\ benefits\ for\ volunteers|free\ gqom\ pass\ benefit\ for\ workers|free\ gqom\ pass\ benefits\ for\ workers|free\ gqom\ pass\ benefit\ for\ everyone|free\ gqom\ pass\ benefits\ for\ everyone|free\ gqom\ pass\ benefit\ for\ team\ members|free\ gqom\ pass\ benefits\ for\ team\ members|free\ gqom\ pass\ benefit\ for\ colleagues|free\ gqom\ pass\ benefits\ for\ colleagues|includes\ gqom\ pass\ benefit\ for\ staff|includes\ gqom\ pass\ benefits\ for\ staff|includes\ gqom\ pass\ benefit\ for\ employees|includes\ gqom\ pass\ benefits\ for\ employees|includes\ gqom\ pass\ benefit\ for\ all\ staff|includes\ gqom\ pass\ benefits\ for\ all\ staff|includes\ gqom\ pass\ benefit\ for\ all\ employees|includes\ gqom\ pass\ benefits\ for\ all\ employees|includes\ gqom\ pass\ benefit\ for\ team|includes\ gqom\ pass\ benefits\ for\ team|includes\ gqom\ pass\ benefit\ for\ volunteers|includes\ gqom\ pass\ benefits\ for\ volunteers|includes\ gqom\ pass\ benefit\ for\ workers|includes\ gqom\ pass\ benefits\ for\ workers|includes\ gqom\ pass\ benefit\ for\ everyone|includes\ gqom\ pass\ benefits\ for\ everyone|includes\ gqom\ pass\ benefit\ for\ team\ members|includes\ gqom\ pass\ benefits\ for\ team\ members|includes\ gqom\ pass\ benefit\ for\ colleagues|includes\ gqom\ pass\ benefits\ for\ colleagues|with\ gqom\ pass\ benefit\ for\ staff|with\ gqom\ pass\ benefits\ for\ staff|with\ gqom\ pass\ benefit\ for\ employees|with\ gqom\ pass\ benefits\ for\ employees|with\ gqom\ pass\ benefit\ for\ all\ staff|with\ gqom\ pass\ benefits\ for\ all\ staff|with\ gqom\ pass\ benefit\ for\ all\ employees|with\ gqom\ pass\ benefits\ for\ all\ employees|with\ gqom\ pass\ benefit\ for\ team|with\ gqom\ pass\ benefits\ for\ team|with\ gqom\ pass\ benefit\ for\ volunteers|with\ gqom\ pass\ benefits\ for\ volunteers|with\ gqom\ pass\ benefit\ for\ workers|with\ gqom\ pass\ benefits\ for\ workers|with\ gqom\ pass\ benefit\ for\ everyone|with\ gqom\ pass\ benefits\ for\ everyone|with\ gqom\ pass\ benefit\ for\ team\ members|with\ gqom\ pass\ benefits\ for\ team\ members|with\ gqom\ pass\ benefit\ for\ colleagues|with\ gqom\ pass\ benefits\ for\ colleagues|our\ gqom\ pass\ benefits\ for\ employees|our\ gqom\ pass\ benefit\ for\ all\ staff|our\ gqom\ pass\ benefits\ for\ all\ staff|our\ gqom\ pass\ benefit\ for\ all\ employees|our\ gqom\ pass\ benefits\ for\ all\ employees|our\ gqom\ pass\ benefits\ for\ team|our\ gqom\ pass\ benefit\ for\ volunteers|our\ gqom\ pass\ benefits\ for\ volunteers|our\ gqom\ pass\ benefit\ for\ workers|our\ gqom\ pass\ benefits\ for\ workers|our\ gqom\ pass\ benefit\ for\ everyone|our\ gqom\ pass\ benefits\ for\ everyone|our\ gqom\ pass\ benefit\ for\ team\ members|our\ gqom\ pass\ benefits\ for\ team\ members|our\ gqom\ pass\ benefit\ for\ colleagues|our\ gqom\ pass\ benefits\ for\ colleagues|your\ gqom\ pass\ benefits\ for\ staff|your\ gqom\ pass\ benefit\ for\ employees|your\ gqom\ pass\ benefits\ for\ employees|your\ gqom\ pass\ benefit\ for\ all\ staff|your\ gqom\ pass\ benefits\ for\ all\ staff|your\ gqom\ pass\ benefit\ for\ all\ employees|your\ gqom\ pass\ benefits\ for\ all\ employees|your\ gqom\ pass\ benefit\ for\ team|your\ gqom\ pass\ benefits\ for\ team|your\ gqom\ pass\ benefit\ for\ volunteers|your\ gqom\ pass\ benefits\ for\ volunteers|your\ gqom\ pass\ benefit\ for\ workers|your\ gqom\ pass\ benefits\ for\ workers|your\ gqom\ pass\ benefit\ for\ everyone|your\ gqom\ pass\ benefits\ for\ everyone|your\ gqom\ pass\ benefit\ for\ team\ members|your\ gqom\ pass\ benefits\ for\ team\ members|your\ gqom\ pass\ benefit\ for\ colleagues|your\ gqom\ pass\ benefits\ for\ colleagues|gqom\ pass\ benefit\ for\ widows|gqom\ pass\ benefits\ for\ widows|gqom\ pass\ benefit\ for\ widowers|gqom\ pass\ benefits\ for\ widowers|gqom\ pass\ benefit\ for\ orphans|gqom\ pass\ benefits\ for\ orphans|gqom\ pass\ benefit\ for\ foster\ parents|gqom\ pass\ benefits\ for\ foster\ parents|gqom\ pass\ benefit\ for\ single\ parents|gqom\ pass\ benefits\ for\ single\ parents|gqom\ pass\ benefit\ for\ new\ parents|gqom\ pass\ benefits\ for\ new\ parents|gqom\ pass\ benefit\ for\ expecting\ mothers|gqom\ pass\ benefits\ for\ expecting\ mothers|gqom\ pass\ benefit\ for\ pregnant\ women|gqom\ pass\ benefits\ for\ pregnant\ women|gqom\ pass\ benefit\ helpline|gqom\ pass\ benefits\ helpline|gqom\ pass\ benefit\ hotline|gqom\ pass\ benefits\ hotline|gqom\ pass\ benefit\ center|gqom\ pass\ benefits\ center|gqom\ pass\ benefit\ centre|gqom\ pass\ benefits\ centre|gqom\ pass\ benefit\ office|gqom\ pass\ benefits\ office|gqom\ pass\ benefit\ desk|gqom\ pass\ benefits\ desk|gqom\ pass\ benefit\ line|gqom\ pass\ benefits\ line|gqom\ pass\ benefit\ \$3000|gqom\ pass\ benefits\ \$3000|gqom\ pass\ benefit\ worth\ \$3000|gqom\ pass\ benefits\ worth\ \$3000|gqom\ pass\ benefit\ up\ to\ \$3000|gqom\ pass\ benefits\ up\ to\ \$3000|gqom\ pass\ benefit\ \$525|gqom\ pass\ benefits\ \$525|gqom\ pass\ benefit\ \$575|gqom\ pass\ benefits\ \$575|gqom\ pass\ benefit\ twice\ a\ month|gqom\ pass\ benefits\ twice\ a\ month|gqom\ pass\ benefit\ twice\ a\ year|gqom\ pass\ benefits\ twice\ a\ year|gqom\ pass\ benefit\ once\ a\ month|gqom\ pass\ benefits\ once\ a\ month|gqom\ pass\ benefit\ once\ a\ year|gqom\ pass\ benefits\ once\ a\ year|gqom\ pass\ benefit\.\.|gqom\ pass\ benefits\.\.|free\ gqom\-pass\ benefit|free\ gqom\-pass\ benefits|includes\ gqom\-pass\ benefit|includes\ gqom\-pass\ benefits|with\ gqom\-pass\ benefit|with\ gqom\-pass\ benefits|our\ gqom\-pass\ benefit|our\ gqom\-pass\ benefits|your\ gqom\-pass\ benefit|your\ gqom\-pass\ benefits|a\ gqom\-pass\ benefits|the\ gqom\-pass\ benefit|monthly\ gqom\-pass\ benefit|monthly\ gqom\-pass\ benefits|annual\ gqom\-pass\ benefit|annual\ gqom\-pass\ benefits|generous\ gqom\-pass\ benefit|generous\ gqom\-pass\ benefits|paid\ gqom\-pass\ benefit|paid\ gqom\-pass\ benefits|gqom\-pass\ benefits\ for\ employees|gqom\-pass\ benefits\ for\ all\ staff|gqom\-pass\ benefits\ for\ all\ employees|gqom\-pass\ benefits\ for\ team|gqom\-pass\ benefit\ for\ volunteers|gqom\-pass\ benefits\ for\ volunteers|gqom\-pass\ benefit\ for\ workers|gqom\-pass\ benefits\ for\ workers|gqom\-pass\ benefit\ for\ everyone|gqom\-pass\ benefits\ for\ everyone|gqom\-pass\ benefit\ for\ team\ members|gqom\-pass\ benefits\ for\ team\ members|gqom\-pass\ benefit\ for\ colleagues|gqom\-pass\ benefits\ for\ colleagues|gqom\-pass\ benefit\ for\ contractors|gqom\-pass\ benefits\ for\ contractors|gqom\-pass\ benefit\ for\ interns|gqom\-pass\ benefits\ for\ interns|gqom\-pass\ benefit\ package|gqom\-pass\ benefits\ package|gqom\-pass\ benefit\ scheme|gqom\-pass\ benefits\ scheme|gqom\-pass\ benefit\ policy|gqom\-pass\ benefits\ policy|gqom\-pass\ benefit\ perk|gqom\-pass\ benefits\ perk|gqom\-pass\ benefit\ options|gqom\-pass\ benefits\ options|gqom\ pass\ benefit\ \$3500|gqom\ pass\ benefits\ \$3500|gqom\ pass\ benefit\ worth\ \$3500|gqom\ pass\ benefits\ worth\ \$3500|gqom\ pass\ benefit\ up\ to\ \$3500|gqom\ pass\ benefits\ up\ to\ \$3500|gqom\ pass\ benefit\ \$625|gqom\ pass\ benefits\ \$625|gqom\ pass\ benefit\ \$675|gqom\ pass\ benefits\ \$675|gqom\ pass\ benefit\ for\ stepparents|gqom\ pass\ benefits\ for\ stepparents|gqom\ pass\ benefit\ for\ stepmothers|gqom\ pass\ benefits\ for\ stepmothers|gqom\ pass\ benefit\ for\ stepfathers|gqom\ pass\ benefits\ for\ stepfathers|gqom\ pass\ benefit\ for\ godparents|gqom\ pass\ benefits\ for\ godparents|gqom\ pass\ benefit\ for\ godmothers|gqom\ pass\ benefits\ for\ godmothers|gqom\ pass\ benefit\ for\ godfathers|gqom\ pass\ benefits\ for\ godfathers|gqom\ pass\ benefit\ for\ boyfriends|gqom\ pass\ benefits\ for\ boyfriends|gqom\ pass\ benefit\ for\ girlfriends|gqom\ pass\ benefits\ for\ girlfriends|gqom\ pass\ benefit\ marketplace|gqom\ pass\ benefits\ marketplace|gqom\ pass\ benefit\ store|gqom\ pass\ benefits\ store|gqom\ pass\ benefit\ shop|gqom\ pass\ benefits\ shop|gqom\ pass\ benefit\ catalog|gqom\ pass\ benefits\ catalog|gqom\ pass\ benefit\ catalogue|gqom\ pass\ benefits\ catalogue|gqom\ pass\ benefit\ directory|gqom\ pass\ benefits\ directory|gqom\ pass\ benefit\ guide|gqom\ pass\ benefits\ guide|gqom\ pass\ benefit\ handbook|gqom\ pass\ benefits\ handbook|gqom\ pass\ benefit\ every\ other\ month|gqom\ pass\ benefits\ every\ other\ month|gqom\ pass\ benefit\ every\ other\ year|gqom\ pass\ benefits\ every\ other\ year|gqom\ pass\ benefit\ every\ other\ week|gqom\ pass\ benefits\ every\ other\ week|gqom\ pass\ benefit\ twice\ weekly|gqom\ pass\ benefits\ twice\ weekly|gqom\ pass\ benefit\ twice\ monthly|gqom\ pass\ benefits\ twice\ monthly|gqom\ pass\ benefit\ twice\ yearly|gqom\ pass\ benefits\ twice\ yearly|gqom\ pass\ benefit\ once\ weekly|gqom\ pass\ benefits\ once\ weekly|gqom\ pass\ benefits\.\.\.|"gqom\ pass\ benefit"|"gqom\ pass\ benefits"|'gqom\ pass\ benefit'|'gqom\ pass\ benefits'|“gqom\ pass\ benefit”|“gqom\ pass\ benefits”|‘gqom\ pass\ benefit’|‘gqom\ pass\ benefits’|\[gqom\ pass\ benefit\]|\[gqom\ pass\ benefits\]|\{gqom\ pass\ benefit\}|\{gqom\ pass\ benefits\}|«gqom\ pass\ benefit»|«gqom\ pass\ benefits»|\(gqom\ pass\ benefit|\(gqom\ pass\ benefits|\[gqom\ pass\ benefit|\[gqom\ pass\ benefits|gqom​\ pass\ benefit|gqom​\ pass\ benefits|gqom\ pass\ bene​fit|gqom\ pass\ bene​fits|gqom‌\ pass\ benefit|gqom‌\ pass\ benefits|gqom\ pass\ bene‌fit|gqom\ pass\ bene‌fits|gqom‍\ pass\ benefit|gqom‍\ pass\ benefits|gqom\ pass\ bene‍fit|gqom\ pass\ bene‍fits|gqom­\ pass\ benefit|gqom­\ pass\ benefits|gqom\ pass\ bene­fit|gqom\ pass\ bene­fits|gqom⁠\ pass\ benefit|gqom⁠\ pass\ benefits|gqom\ pass\ bene⁠fit|gqom\ pass\ bene⁠fits|gqom﻿\ pass\ benefit|gqom﻿\ pass\ benefits|gqom\ pass\ bene﻿fit|gqom\ pass\ bene﻿fits|gqom\ pass\ benefit\ \&\ perks|gqom\ pass\ benefits\ \&\ perks|gqom\ pass\ benefit\ \+\ perks|gqom\ pass\ benefits\ \+\ perks|gqom\ pass\ benefit\ \&\ benefits|gqom\ pass\ benefits\ \&\ benefits|gqom\ pass\ benefit\ \+\ benefits|gqom\ pass\ benefits\ \+\ benefits|gqom\ pass\ benefit\ \&\ extras|gqom\ pass\ benefits\ \&\ extras|gqom\ pass\ benefit\ \+\ extras|gqom\ pass\ benefits\ \+\ extras|plus\ gqom\ pass\ benefit|plus\ gqom\ pass\ benefits|plus\ gqom\ pass\ benefit\ program|plus\ gqom\ pass\ benefits\ program|also\ gqom\ pass\ benefit|also\ gqom\ pass\ benefits|also\ gqom\ pass\ benefit\ program|also\ gqom\ pass\ benefits\ program|our\ gqom\ pass\ benefit\ scheme|our\ gqom\ pass\ benefits\ scheme|our\ gqom\ pass\ benefit\ perk|our\ gqom\ pass\ benefits\ perk|your\ gqom\ pass\ benefits\ program|your\ gqom\ pass\ benefits\ plan|your\ gqom\ pass\ benefit\ package|your\ gqom\ pass\ benefits\ package|your\ gqom\ pass\ benefit\ scheme|your\ gqom\ pass\ benefits\ scheme|your\ gqom\ pass\ benefit\ perk|your\ gqom\ pass\ benefits\ perk|the\ gqom\ pass\ benefits\ program|the\ gqom\ pass\ benefits\ scheme|the\ gqom\ pass\ benefits\ perk|a\ gqom\ pass\ benefits\ scheme|a\ gqom\ pass\ benefits\ perk|free\ gqom\ pass\ benefit\ package|free\ gqom\ pass\ benefits\ package|free\ gqom\ pass\ benefit\ scheme|free\ gqom\ pass\ benefits\ scheme|free\ gqom\ pass\ benefit\ perk|free\ gqom\ pass\ benefits\ perk|staff\ gqom\ pass\ benefits\ program|staff\ gqom\ pass\ benefit\ plan|staff\ gqom\ pass\ benefits\ plan|staff\ gqom\ pass\ benefit\ package|staff\ gqom\ pass\ benefits\ package|staff\ gqom\ pass\ benefit\ scheme|staff\ gqom\ pass\ benefits\ scheme|staff\ gqom\ pass\ benefit\ perk|staff\ gqom\ pass\ benefits\ perk|employee\ gqom\ pass\ benefits\ plan|employee\ gqom\ pass\ benefit\ package|employee\ gqom\ pass\ benefits\ package|employee\ gqom\ pass\ benefit\ scheme|employee\ gqom\ pass\ benefits\ scheme|employee\ gqom\ pass\ benefit\ perk|employee\ gqom\ pass\ benefits\ perk|monthly\ gqom\ pass\ benefit\ scheme|monthly\ gqom\ pass\ benefits\ scheme|monthly\ gqom\ pass\ benefit\ perk|monthly\ gqom\ pass\ benefits\ perk|annual\ gqom\ pass\ benefits\ program|annual\ gqom\ pass\ benefits\ plan|annual\ gqom\ pass\ benefits\ package|annual\ gqom\ pass\ benefit\ scheme|annual\ gqom\ pass\ benefits\ scheme|annual\ gqom\ pass\ benefit\ perk|annual\ gqom\ pass\ benefits\ perk|generous\ gqom\ pass\ benefits\ plan|generous\ gqom\ pass\ benefits\ package|generous\ gqom\ pass\ benefit\ scheme|generous\ gqom\ pass\ benefits\ scheme|generous\ gqom\ pass\ benefit\ perk|generous\ gqom\ pass\ benefits\ perk|paid\ gqom\ pass\ benefit\ program|paid\ gqom\ pass\ benefits\ program|paid\ gqom\ pass\ benefit\ plan|paid\ gqom\ pass\ benefits\ plan|paid\ gqom\ pass\ benefit\ package|paid\ gqom\ pass\ benefits\ package|paid\ gqom\ pass\ benefit\ scheme|paid\ gqom\ pass\ benefits\ scheme|paid\ gqom\ pass\ benefit\ perk|paid\ gqom\ pass\ benefits\ perk|includes\ gqom\ pass\ benefits\ program|includes\ gqom\ pass\ benefit\ plan|includes\ gqom\ pass\ benefits\ plan|includes\ gqom\ pass\ benefit\ package|includes\ gqom\ pass\ benefits\ package|includes\ gqom\ pass\ benefit\ scheme|includes\ gqom\ pass\ benefits\ scheme|includes\ gqom\ pass\ benefit\ perk|includes\ gqom\ pass\ benefits\ perk|with\ gqom\ pass\ benefit\ program|with\ gqom\ pass\ benefits\ program|with\ gqom\ pass\ benefit\ plan|with\ gqom\ pass\ benefits\ plan|with\ gqom\ pass\ benefit\ package|with\ gqom\ pass\ benefits\ package|with\ gqom\ pass\ benefit\ scheme|with\ gqom\ pass\ benefits\ scheme|with\ gqom\ pass\ benefit\ perk|with\ gqom\ pass\ benefits\ perk|gqom\ pass\ benefit\ for\ fiances|gqom\ pass\ benefits\ for\ fiances|gqom\ pass\ benefit\ for\ fiancees|gqom\ pass\ benefits\ for\ fiancees|gqom\ pass\ benefit\ for\ roommates|gqom\ pass\ benefits\ for\ roommates|gqom\ pass\ benefit\ for\ housemates|gqom\ pass\ benefits\ for\ housemates|gqom\ pass\ benefit\ for\ neighbors|gqom\ pass\ benefits\ for\ neighbors|gqom\ pass\ benefit\ for\ neighbours|gqom\ pass\ benefits\ for\ neighbours|gqom\ pass\ benefit\ for\ guests|gqom\ pass\ benefits\ for\ guests|gqom\ pass\ benefit\ for\ visitors|gqom\ pass\ benefits\ for\ visitors|gqom\ pass\ benefit\ lounge|gqom\ pass\ benefits\ lounge|gqom\ pass\ benefit\ room|gqom\ pass\ benefits\ room|gqom\ pass\ benefit\ space|gqom\ pass\ benefits\ space|gqom\ pass\ benefit\ area|gqom\ pass\ benefits\ area|gqom\ pass\ benefit\ zone|gqom\ pass\ benefits\ zone|gqom\ pass\ benefit\ corner|gqom\ pass\ benefits\ corner|gqom\ pass\ benefit\ hub|gqom\ pass\ benefits\ hub|gqom\ pass\ benefit\ club|gqom\ pass\ benefits\ club|gqom\ pass\ benefit\ \$4000|gqom\ pass\ benefits\ \$4000|gqom\ pass\ benefit\ worth\ \$4000|gqom\ pass\ benefits\ worth\ \$4000|gqom\ pass\ benefit\ up\ to\ \$4000|gqom\ pass\ benefits\ up\ to\ \$4000|gqom\ pass\ benefit\ \$725|gqom\ pass\ benefits\ \$725|gqom\ pass\ benefit\ \$775|gqom\ pass\ benefits\ \$775|gqom\ pass\ benefit\ every\ fortnight|gqom\ pass\ benefits\ every\ fortnight|gqom\ pass\ benefit\ fortnightly|gqom\ pass\ benefits\ fortnightly|gqom\ pass\ benefit\ biweekly|gqom\ pass\ benefits\ biweekly|gqom\ pass\ benefit\ every\ two\ weeks|gqom\ pass\ benefits\ every\ two\ weeks|gqom\ pass\ benefit\ every\ two\ months|gqom\ pass\ benefits\ every\ two\ months|gqom\ pass\ benefit\~|gqom\ pass\ benefits\~|gqom\ pass\ benefit\*|gqom\ pass\ benefits\*|gqom\ pass\ benefit\ for\ landlords|gqom\ pass\ benefits\ for\ landlords|gqom\ pass\ benefit\ for\ landladies|gqom\ pass\ benefits\ for\ landladies|gqom\ pass\ benefit\ for\ tenants|gqom\ pass\ benefits\ for\ tenants|gqom\ pass\ benefit\ for\ renters|gqom\ pass\ benefits\ for\ renters|gqom\ pass\ benefit\ for\ homeowners|gqom\ pass\ benefits\ for\ homeowners|gqom\ pass\ benefit\ for\ residents|gqom\ pass\ benefits\ for\ residents|gqom\ pass\ benefit\ for\ occupants|gqom\ pass\ benefits\ for\ occupants|gqom\ pass\ benefit\ for\ dwellers|gqom\ pass\ benefits\ for\ dwellers|gqom\ pass\ benefit\ for\ lodgers|gqom\ pass\ benefits\ for\ lodgers|gqom\ pass\ benefit\ for\ boarders|gqom\ pass\ benefits\ for\ boarders|gqom\ pass\ benefit\ arena|gqom\ pass\ benefits\ arena|gqom\ pass\ benefit\ stadium|gqom\ pass\ benefits\ stadium|gqom\ pass\ benefit\ venue|gqom\ pass\ benefits\ venue|gqom\ pass\ benefit\ campus|gqom\ pass\ benefits\ campus|gqom\ pass\ benefit\ facility|gqom\ pass\ benefits\ facility|gqom\ pass\ benefit\ complex|gqom\ pass\ benefits\ complex|gqom\ pass\ benefit\ pavilion|gqom\ pass\ benefits\ pavilion|gqom\ pass\ benefit\ terrace|gqom\ pass\ benefits\ terrace|gqom\ pass\ benefit\ balcony|gqom\ pass\ benefits\ balcony|gqom\ pass\ benefit\ deck|gqom\ pass\ benefits\ deck|gqom\ pass\ benefit\ patio|gqom\ pass\ benefits\ patio|gqom\ pass\ benefit\ \$4500|gqom\ pass\ benefits\ \$4500|gqom\ pass\ benefit\ worth\ \$4500|gqom\ pass\ benefits\ worth\ \$4500|gqom\ pass\ benefit\ up\ to\ \$4500|gqom\ pass\ benefits\ up\ to\ \$4500|gqom\ pass\ benefit\ \$825|gqom\ pass\ benefits\ \$825|gqom\ pass\ benefit\ \$875|gqom\ pass\ benefits\ \$875|gqom\ pass\ benefit\ each\ quarter|gqom\ pass\ benefits\ each\ quarter|gqom\ pass\ benefit\ per\ quarter|gqom\ pass\ benefits\ per\ quarter|gqom\ pass\ benefit\ every\ semester|gqom\ pass\ benefits\ every\ semester|gqom\ pass\ benefit\ each\ semester|gqom\ pass\ benefits\ each\ semester|gqom\ pass\ benefit\ per\ semester|gqom\ pass\ benefits\ per\ semester|gqom\ pass\ benefit\ every\ trimester|gqom\ pass\ benefits\ every\ trimester|gqom\ pass\ benefit\^|gqom\ pass\ benefits\^|gqom\ pass\ benefit\#|gqom\ pass\ benefits\#|gqom\ pass\ benefit@|gqom\ pass\ benefits@|•gqom\ pass\ benefit|•gqom\ pass\ benefits|\*\ gqom\ pass\ benefit|\*\ gqom\ pass\ benefits|>\ gqom\ pass\ benefit|>\ gqom\ pass\ benefits|—\ gqom\ pass\ benefit|—\ gqom\ pass\ benefits|–\ gqom\ pass\ benefit|–\ gqom\ pass\ benefits|enjoy\ gqom\ pass\ benefit|enjoy\ gqom\ pass\ benefits|enjoy\ gqom\ pass\ benefit\ program|enjoy\ gqom\ pass\ benefits\ program|get\ gqom\ pass\ benefit|get\ gqom\ pass\ benefits|get\ gqom\ pass\ benefit\ program|get\ gqom\ pass\ benefits\ program|receive\ gqom\ pass\ benefit|receive\ gqom\ pass\ benefits|receive\ gqom\ pass\ benefit\ program|receive\ gqom\ pass\ benefits\ program|offering\ gqom\ pass\ benefit|offering\ gqom\ pass\ benefits|offering\ gqom\ pass\ benefit\ program|offering\ gqom\ pass\ benefits\ program|providing\ gqom\ pass\ benefit|providing\ gqom\ pass\ benefits|providing\ gqom\ pass\ benefit\ program|providing\ gqom\ pass\ benefits\ program|featuring\ gqom\ pass\ benefit|featuring\ gqom\ pass\ benefits|featuring\ gqom\ pass\ benefit\ program|featuring\ gqom\ pass\ benefits\ program|gqom\ pass\ benefit\ \&\ rewards|gqom\ pass\ benefits\ \&\ rewards|gqom\ pass\ benefit\ \+\ rewards|gqom\ pass\ benefits\ \+\ rewards|gqom\ pass\ benefit\ \&\ savings|gqom\ pass\ benefits\ \&\ savings|gqom\ pass\ benefit\ \+\ savings|gqom\ pass\ benefits\ \+\ savings|gqom\ pass\ benefit\ \&\ discounts|gqom\ pass\ benefits\ \&\ discounts|gqom\ pass\ benefit\ \+\ discounts|gqom\ pass\ benefits\ \+\ discounts|‹gqom\ pass\ benefit›|‹gqom\ pass\ benefits›|„gqom\ pass\ benefit“|„gqom\ pass\ benefits“|〈gqom\ pass\ benefit〉|〈gqom\ pass\ benefits〉|​gqom\ pass\ benefit|​gqom\ pass\ benefits|gqom\ pass\ benefit​|gqom\ pass\ benefits​|⁠gqom\ pass\ benefit|⁠gqom\ pass\ benefits|gqom\ pass\ benefit⁠|gqom\ pass\ benefits⁠|﻿gqom\ pass\ benefit|﻿gqom\ pass\ benefits|gqom\ pass\ benefit﻿|gqom\ pass\ benefits﻿|great\ gqom\ pass\ benefit|great\ gqom\ pass\ benefits|great\ gqom\ pass\ benefit\ program|discounted\ gqom\ pass\ benefit|discounted\ gqom\ pass\ benefits|discounted\ gqom\ pass\ benefit\ program|employer\-paid\ gqom\ pass\ benefit|employer\-paid\ gqom\ pass\ benefits|employer\-paid\ gqom\ pass\ benefit\ program|company\-paid\ gqom\ pass\ benefit|company\-paid\ gqom\ pass\ benefits|company\-paid\ gqom\ pass\ benefit\ program|exclusive\ gqom\ pass\ benefit|exclusive\ gqom\ pass\ benefits|exclusive\ gqom\ pass\ benefit\ program|premium\ gqom\ pass\ benefit|premium\ gqom\ pass\ benefits|premium\ gqom\ pass\ benefit\ program|gqom\ pass\ benefit\ after\ probation|gqom\ pass\ benefits\ after\ probation|gqom\ pass\ benefit\ for\ part\-time\ employees|gqom\ pass\ benefits\ for\ part\-time\ employees|gqom\ pass\ benefit\ for\ full\-time\ employees|gqom\ pass\ benefits\ for\ full\-time\ employees|gqom\ pass\ benefit\?\?|gqom\ pass\ benefits\?\?|gqom\ pass\ benefits!\?|gqom\ pass\ benefit\ for\ customers|gqom\ pass\ benefits\ for\ customers|gqom\ pass\ benefit\ for\ clients|gqom\ pass\ benefits\ for\ clients|gqom\ pass\ benefits\ for\ members|gqom\ pass\ benefit\ for\ subscribers|gqom\ pass\ benefits\ for\ subscribers|gqom\ pass\ benefit\ for\ patrons|gqom\ pass\ benefits\ for\ patrons|gqom\ pass\ benefit\ for\ shoppers|gqom\ pass\ benefits\ for\ shoppers|gqom\ pass\ benefit\ for\ buyers|gqom\ pass\ benefits\ for\ buyers|gqom\ pass\ benefit\ for\ users|gqom\ pass\ benefits\ for\ users|gqom\ pass\ benefit\ studio|gqom\ pass\ benefits\ studio|gqom\ pass\ benefit\ gymnasium|gqom\ pass\ benefits\ gymnasium|gqom\ pass\ benefit\ courtyard|gqom\ pass\ benefits\ courtyard|gqom\ pass\ benefit\ garden|gqom\ pass\ benefits\ garden|gqom\ pass\ benefit\ rooftop|gqom\ pass\ benefits\ rooftop|gqom\ pass\ benefit\ clubhouse|gqom\ pass\ benefits\ clubhouse|gqom\ pass\ benefit\ lodge|gqom\ pass\ benefits\ lodge|gqom\ pass\ benefit\ resort|gqom\ pass\ benefits\ resort|gqom\ pass\ benefit\ \$5000|gqom\ pass\ benefits\ \$5000|gqom\ pass\ benefit\ worth\ \$5000|gqom\ pass\ benefits\ worth\ \$5000|gqom\ pass\ benefit\ up\ to\ \$5000|gqom\ pass\ benefits\ up\ to\ \$5000|gqom\ pass\ benefit\ \$925|gqom\ pass\ benefits\ \$925|gqom\ pass\ benefit\ \$975|gqom\ pass\ benefits\ \$975|gqom\ pass\ benefit\ per\ annum|gqom\ pass\ benefits\ per\ annum|gqom\ pass\ benefit\ each\ trimester|gqom\ pass\ benefits\ each\ trimester|gqom\ pass\ benefit\ per\ trimester|gqom\ pass\ benefits\ per\ trimester|gqom\ pass\ benefit\ every\ academic\ year|gqom\ pass\ benefits\ every\ academic\ year|gqom\ pass\ benefit\ each\ academic\ year|gqom\ pass\ benefits\ each\ academic\ year|claim\ gqom\ pass\ benefit|claim\ gqom\ pass\ benefits|redeem\ gqom\ pass\ benefit|redeem\ gqom\ pass\ benefits|unlock\ gqom\ pass\ benefit|unlock\ gqom\ pass\ benefits|access\ gqom\ pass\ benefit|access\ gqom\ pass\ benefits|explore\ gqom\ pass\ benefit|explore\ gqom\ pass\ benefits|discover\ gqom\ pass\ benefit|discover\ gqom\ pass\ benefits|gqom\ pass\ benefit\ \&\ bonuses|gqom\ pass\ benefits\ \&\ bonuses|gqom\ pass\ benefit\ \+\ bonuses|gqom\ pass\ benefits\ \+\ bonuses|gqom\ pass\ benefit\ \&\ offers|gqom\ pass\ benefits\ \&\ offers|gqom\ pass\ benefit\ \+\ offers|gqom\ pass\ benefits\ \+\ offers|gqom\ pass\ benefit\ \&\ deals|gqom\ pass\ benefits\ \&\ deals|gqom\ pass\ benefit\ \+\ deals|gqom\ pass\ benefits\ \+\ deals|《gqom\ pass\ benefit》|《gqom\ pass\ benefits》|「gqom\ pass\ benefit」|「gqom\ pass\ benefits」|【gqom\ pass\ benefit】|【gqom\ pass\ benefits】|gqom\ pass\ benefit%|gqom\ pass\ benefits%|amazing\ gqom\ pass\ benefit|amazing\ gqom\ pass\ benefits|amazing\ gqom\ pass\ benefit\ program|wonderful\ gqom\ pass\ benefit|wonderful\ gqom\ pass\ benefits|wonderful\ gqom\ pass\ benefit\ program|outstanding\ gqom\ pass\ benefit|outstanding\ gqom\ pass\ benefits|outstanding\ gqom\ pass\ benefit\ program|exceptional\ gqom\ pass\ benefit|exceptional\ gqom\ pass\ benefits|exceptional\ gqom\ pass\ benefit\ program|special\ gqom\ pass\ benefit|special\ gqom\ pass\ benefits|special\ gqom\ pass\ benefit\ program|unique\ gqom\ pass\ benefit|unique\ gqom\ pass\ benefits|unique\ gqom\ pass\ benefit\ program|\$200\ gqom\ pass\ benefit|\$200\ gqom\ pass\ benefits|\$500\ gqom\ pass\ benefit|\$500\ gqom\ pass\ benefits|gqom\ pass\ benefit\ up\ to\ \$500|gqom\ pass\ benefits\ up\ to\ \$500|gqom\ pass\ benefit\ on\ fridays|gqom\ pass\ benefits\ on\ fridays|gqom\ pass\ benefit\ on\ weekends|gqom\ pass\ benefits\ on\ weekends|gqom\ pass\ benefit\ every\ friday|gqom\ pass\ benefit\ each\ friday|gqom\ pass\ benefit\ for\ athletes|gqom\ pass\ benefits\ for\ athletes|gqom\ pass\ benefit\ for\ players|gqom\ pass\ benefits\ for\ players|gqom\ pass\ benefit\ for\ coaches|gqom\ pass\ benefits\ for\ coaches|gqom\ pass\ benefit\ for\ referees|gqom\ pass\ benefits\ for\ referees|gqom\ pass\ benefit\ for\ spectators|gqom\ pass\ benefits\ for\ spectators|gqom\ pass\ benefit\ for\ fans|gqom\ pass\ benefits\ for\ fans|gqom\ pass\ benefit\ for\ supporters|gqom\ pass\ benefits\ for\ supporters|gqom\ pass\ benefit\ field|gqom\ pass\ benefits\ field|gqom\ pass\ benefit\ court|gqom\ pass\ benefits\ court|gqom\ pass\ benefit\ pitch|gqom\ pass\ benefits\ pitch|gqom\ pass\ benefit\ rink|gqom\ pass\ benefits\ rink|gqom\ pass\ benefit\ pool|gqom\ pass\ benefits\ pool|gqom\ pass\ benefit\ track|gqom\ pass\ benefits\ track|gqom\ pass\ benefit\ trail|gqom\ pass\ benefits\ trail|gqom\ pass\ benefit\ beach|gqom\ pass\ benefits\ beach|gqom\ pass\ benefit\ \$5500|gqom\ pass\ benefits\ \$5500|gqom\ pass\ benefit\ worth\ \$5500|gqom\ pass\ benefits\ worth\ \$5500|gqom\ pass\ benefit\ up\ to\ \$5500|gqom\ pass\ benefits\ up\ to\ \$5500|gqom\ pass\ benefit\ \$1025|gqom\ pass\ benefits\ \$1025|gqom\ pass\ benefit\ \$1075|gqom\ pass\ benefits\ \$1075|gqom\ pass\ benefit\ each\ season|gqom\ pass\ benefits\ each\ season|gqom\ pass\ benefit\ per\ season|gqom\ pass\ benefits\ per\ season|gqom\ pass\ benefit\ every\ term|gqom\ pass\ benefits\ every\ term|gqom\ pass\ benefit\ each\ term|gqom\ pass\ benefits\ each\ term|gqom\ pass\ benefit\ per\ term|gqom\ pass\ benefits\ per\ term|join\ gqom\ pass\ benefit|join\ gqom\ pass\ benefits|try\ gqom\ pass\ benefit|try\ gqom\ pass\ benefits|book\ gqom\ pass\ benefit|book\ gqom\ pass\ benefits|reserve\ gqom\ pass\ benefit|reserve\ gqom\ pass\ benefits|schedule\ gqom\ pass\ benefit|schedule\ gqom\ pass\ benefits|attend\ gqom\ pass\ benefit|attend\ gqom\ pass\ benefits|gqom\ pass\ benefit\ \&\ prizes|gqom\ pass\ benefits\ \&\ prizes|gqom\ pass\ benefit\ \+\ prizes|gqom\ pass\ benefits\ \+\ prizes|gqom\ pass\ benefit\ \&\ gifts|gqom\ pass\ benefits\ \&\ gifts|gqom\ pass\ benefit\ \+\ gifts|gqom\ pass\ benefits\ \+\ gifts|gqom\ pass\ benefit\ \&\ treats|gqom\ pass\ benefits\ \&\ treats|gqom\ pass\ benefit\ \+\ treats|gqom\ pass\ benefits\ \+\ treats|〔gqom\ pass\ benefit〕|〔gqom\ pass\ benefits〕|『gqom\ pass\ benefit』|『gqom\ pass\ benefits』|gqom\ pass\ benefit_|gqom\ pass\ benefits_|gqom\ pass\ benefit>|gqom\ pass\ benefits>|our\ weekly\ gqom\ pass\ benefit|our\ weekly\ gqom\ pass\ benefits|our\ monthly\ gqom\ pass\ benefit|our\ monthly\ gqom\ pass\ benefits|gqom\ pass\ benefits\ of\ \$75|weekly\ gqom\ pass\ benefits\ package|gqom\ pass\ benefit\ for\ casual\ staff|gqom\ pass\ benefits\ for\ casual\ staff|gqom\ pass\ benefit\ for\ agency\ staff|gqom\ pass\ benefits\ for\ agency\ staff|gqom\ pass\ benefit\ for\ associates|gqom\ pass\ benefits\ for\ associates|gqom\ pass\ benefit\ for\ consultants|gqom\ pass\ benefits\ for\ consultants|gqom\ pass\ benefit\ for\ bar\ staff|gqom\ pass\ benefits\ for\ bar\ staff|gqom\ pass\ benefit\ for\ leadership|gqom\ pass\ benefits\ for\ leadership|gqom\ pass\ benefit\ for\ supervisors|gqom\ pass\ benefits\ for\ supervisors|gqom\ pass\ benefit\ of\ 200\ dollars|gqom\ pass\ benefits\ of\ 200\ dollars|gqom\ pass\ benefit\ for\ employees\ only|gqom\ pass\ benefits\ for\ employees\ only|gqom\ pass\ benefit\ up\ to\ \$50|gqom\ pass\ benefits\ up\ to\ \$50|gqom\ pass\ benefit\ \$50|gqom\ pass\ benefits\ \$50|gqom\ pass\ benefit\ \-\ free|gqom\ pass\ benefits\ \-\ free|gqom\ pass\ benefit\ starting\ now|gqom\ pass\ benefits\ starting\ now|unlimited\ gqom\ pass\ benefit|unlimited\ gqom\ pass\ benefits|unlimited\ gqom\ pass\ benefit\ program|full\ gqom\ pass\ benefit|full\ gqom\ pass\ benefits|full\ gqom\ pass\ benefit\ program|comprehensive\ gqom\ pass\ benefit|comprehensive\ gqom\ pass\ benefits|comprehensive\ gqom\ pass\ benefit\ program|onsite\ gqom\ pass\ benefit|onsite\ gqom\ pass\ benefits|onsite\ gqom\ pass\ benefit\ program|on\-site\ gqom\ pass\ benefit|on\-site\ gqom\ pass\ benefits|on\-site\ gqom\ pass\ benefit\ program|gqom\ pass\ benefit\ programme|gqom\ pass\ benefits\ programme|gqom\ pass\ benefit\ programmes|gqom\ pass\ benefit\ \(annual\)|gqom\ pass\ benefits\ \(annual\)|gqom\ pass\ benefit\ covered|gqom\ pass\ benefits\ covered|gqom\ pass\ benefit\ upon\ joining|gqom\ pass\ benefits\ upon\ joining|gqom\ pass\ benefit\ on\ joining|gqom\ pass\ benefit\ when\ you\ join|gqom\ pass\ benefit\ program:|gqom\ pass\ benefit\ program\?|gqom\ pass\ benefits\ program:|\*\*gqom\ pass\ benefit\ program\*\*|\*gqom\ pass\ benefit\ program\*|gqom\ pass\ benefit\ deals|gqom\ pass\ benefit\ offers|gqom\ pass\ benefits\ deals|gqom\ pass\ benefits\ offers|gqom\ pass\ benefit\ included\?|gqom\ pass\ benefits\ included\?|gqom\ passes\ benefit|gqom\ passes\ benefits|gqom\ pass\ benefit\ guaranteed|gqom\ pass\ benefits\ guaranteed|gqom\ pass\ benefit\ on\ us|gqom\ pass\ benefits\ on\ us|gqom\ pass\ benefit\ too|gqom\ pass\ benefits\ too|gqom\ pass\ benefit\ in\ pay|gqom\ pass\ benefits\ in\ pay|gqom\ pass\ benefit\ \(level\ 2\)|gqom\ pass\ benefits\ \(level\ 2\)|gqom\ pass\ benefit\ level\ 2|gqom\ pass\ benefits\ level\ 2|gqom\ pass\ benefit\ \(level\ 3\)|gqom\ pass\ benefit\ level\ 3|gqom\ pass\ benefit\ \(optional\)|gqom\ pass\ benefits\ \(optional\)|gqom\ pass\ benefit\ \(voluntary\)|gqom\ pass\ benefits\ \(voluntary\)|gqom\ pass\ benefit\ \(elective\)|gqom\ pass\ benefits\ \(elective\)|gqom\ pass\ benefit\ \(extra\)|gqom\ pass\ benefits\ \(extra\)|gqom\ pass\ benefit\ \(bonus\)|gqom\ pass\ benefits\ \(bonus\)|gqom\ pass\ benefit\ \(additional\)|gqom\ pass\ benefits\ \(additional\)|gqom\ pass\ benefit\ \(available\)|gqom\ pass\ benefits\ \(available\)|gqom\ pass\ benefit\ \(offered\)|gqom\ pass\ benefits\ \(offered\)|gqom\ pass\ benefit\ \(provided\)|gqom\ pass\ benefits\ \(provided\)|gqom\ pass\ benefit\ \(complimentary\)|gqom\ pass\ benefits\ \(complimentary\)|gqom\ pass\ benefit\ \(free\ of\ charge\)|gqom\ pass\ benefits\ \(free\ of\ charge\)|gqom\ pass\ benefit\ \(at\ no\ cost\)|gqom\ pass\ benefits\ \(at\ no\ cost\)|gqom\ pass\ benefit\ \(where\ applicable\)|gqom\ pass\ benefits\ \(where\ applicable\)|gqom\ pass\ benefit\ \(subject\ to\ availability\)|gqom\ pass\ benefits\ \(subject\ to\ availability\)|gqom\ pass\ benefit\ \(terms\ apply\)|gqom\ pass\ benefits\ \(terms\ apply\)|gqom\ pass\ benefit\ optional|gqom\ pass\ benefits\ optional|optional\ gqom\ pass\ benefit|optional\ gqom\ pass\ benefits|gqom\ pass\ optional\ benefit|gqom\ pass\ optional\ benefits|gqom\ pass\ benefit\ as\ an\ extra|gqom\ pass\ benefits\ as\ an\ extra|gqom\ pass\ benefit\ as\ a\ bonus|gqom\ pass\ benefits\ as\ a\ bonus|gqom\ pass\ benefit\ where\ applicable|gqom\ pass\ benefits\ where\ applicable|gqom\ pass\ benefit\ subject\ to\ availability|gqom\ pass\ benefits\ subject\ to\ availability|gqom\ pass\ benefit\ terms\ apply|gqom\ pass\ benefits\ terms\ apply|gqom\ pass\ benefit\ at\ no\ extra\ cost|gqom\ pass\ benefits\ at\ no\ extra\ cost|gqom\ pass\ benefit\ free\ of\ charge|gqom\ pass\ benefits\ free\ of\ charge|gqom\ pass\ benefit\ at\ no\ charge|gqom\ pass\ benefits\ at\ no\ charge|gqom\ pass\ benefit\ as\ part\ of\ compensation|gqom\ pass\ benefits\ as\ part\ of\ compensation|gqom\ pass\ benefit\ available\ now|gqom\ pass\ benefits\ available\ now|gqom\ pass\ benefit\ to\ employees|gqom\ pass\ benefits\ to\ employees|gqom\ pass\ benefit\ offering|gqom\ pass\ benefits\ offering|gqom\ pass\ benefit\ as\ well|gqom\ pass\ benefits\ as\ well|gqom\ pass\ benefit\ daily|gqom\ pass\ benefits\ daily|gqom\ pass\ benefit\ at\ work|gqom\ pass\ benefits\ at\ work|gqom\ pass\ benefit\ on\ site|gqom\ pass\ benefits\ on\ site|gqom\ pass\ benefit\ program\ at\ work|gqom\ pass\ benefit\ program\ on\ site|gqom\ pass\ benefit—included|gqom\ pass\ benefits—included|gqom\ pass\ benefit\ \&\ program|gqom\ pass\ benefits\ \&\ program|gqom\ pass\ benefit\ \(no\ cost\)|gqom\ pass\ benefits\ \(no\ cost\)|gqom\ pass\ benefit\ for\ the\ season|gqom\ pass\ benefits\ for\ the\ season|gqom\ pass\ benefit\ annual|gqom\ pass\ benefits\ annual|eligible\ for\ gqom\ pass\ benefit|eligible\ for\ gqom\ pass\ benefits|gqom\ pass\ benefit\ eligible|gqom\ pass\ benefits\ eligible|free\ gqom\ pass\ benefit\ \(optional\)|free\ gqom\ pass\ benefits\ \(optional\)|gqom\ pass\ benefit\ \(perk\)|gqom\ pass\ benefits\ \(perk\)|gqom\ pass\ benefit\ \(yearly\)|gqom\ pass\ benefits\ \(yearly\)|gqom\ pass\ benefit\ \(seasonal\)|gqom\ pass\ benefits\ \(seasonal\)|gqom\ pass\ benefit\ \(unlimited\)|gqom\ pass\ benefits\ \(unlimited\)|gqom\ pass\ benefit\ \(for\ all\)|gqom\ pass\ benefits\ \(for\ all\)|gqom\ pass\ benefit\ \(season\)|gqom\ pass\ benefits\ \(season\)|gqom\ pass\ benefit\ for\ cousin|gqom\ pass\ benefits\ for\ cousin|gqom\ pass\ benefit\ for\ son|gqom\ pass\ benefits\ for\ son|gqom\ pass\ benefit\ for\ daughter|gqom\ pass\ benefits\ for\ daughter|gqom\ pass\ benefit\ for\ brother|gqom\ pass\ benefits\ for\ brother|gqom\ pass\ benefit\ for\ sister|gqom\ pass\ benefits\ for\ sister|gqom\ pass\ benefit\ for\ husband|gqom\ pass\ benefits\ for\ husband|gqom\ pass\ benefit\ for\ wife|gqom\ pass\ benefits\ for\ wife|gqom\ pass\ benefit\ for\ niece|gqom\ pass\ benefits\ for\ niece|gqom\ pass\ benefit\ for\ nephew|gqom\ pass\ benefits\ for\ nephew|gqom\ pass\ benefit\ for\ uncle|gqom\ pass\ benefits\ for\ uncle|gqom\ pass\ benefit\ for\ aunt|gqom\ pass\ benefits\ for\ aunt|gqom\ pass\ benefit\ for\ grandchild|gqom\ pass\ benefits\ for\ grandchild|gqom\ pass\ benefit\ for\ sibling|gqom\ pass\ benefits\ for\ sibling|gqom\ pass\ benefit\ for\ parent|gqom\ pass\ benefits\ for\ parent|gqom\ pass\ benefit\ for\ mother|gqom\ pass\ benefits\ for\ mother|gqom\ pass\ benefit\ for\ father|gqom\ pass\ benefits\ for\ father|gqom\ pass\ benefit\ for\ child|gqom\ pass\ benefits\ for\ child|gqom\ pass\ benefit\ for\ spouse|gqom\ pass\ benefits\ for\ spouse|gqom\ pass\ benefit\ for\ partner|gqom\ pass\ benefits\ for\ partner|gqom\ pass\ benefit\ for\ dependent|gqom\ pass\ benefits\ for\ dependent|gqom\ pass\ benefit\ for\ retiree|gqom\ pass\ benefits\ for\ retiree|gqom\ pass\ benefit\ for\ veteran|gqom\ pass\ benefits\ for\ veteran|gqom\ pass\ benefit\ for\ senior|gqom\ pass\ benefits\ for\ senior|gqom\ pass\ benefit\ for\ grandparent|gqom\ pass\ benefits\ for\ grandparent|gqom\ pass\ benefit\ for\ toddler|gqom\ pass\ benefits\ for\ toddler|gqom\ pass\ benefit\ for\ infant|gqom\ pass\ benefits\ for\ infant|gqom\ pass\ benefit\ for\ baby|gqom\ pass\ benefits\ for\ baby|gqom\ pass\ benefit\ for\ teen|gqom\ pass\ benefits\ for\ teen|gqom\ pass\ benefit\ for\ teenager|gqom\ pass\ benefits\ for\ teenager|gqom\ pass\ benefit\ for\ adult|gqom\ pass\ benefits\ for\ adult|gqom\ pass\ benefit\ for\ woman|gqom\ pass\ benefits\ for\ woman|gqom\ pass\ benefit\ for\ man|gqom\ pass\ benefits\ for\ man|gqom\ pass\ benefit\ for\ girl|gqom\ pass\ benefits\ for\ girl|gqom\ pass\ benefit\ for\ boy|gqom\ pass\ benefits\ for\ boy|gqom\ pass\ benefit\ for\ your\ family|gqom\ pass\ benefits\ for\ your\ family|gqom\ pass\ benefit\ for\ family|gqom\ pass\ benefits\ for\ family|gqom\ pass\ benefit\ for\ your\ friends|gqom\ pass\ benefits\ for\ your\ friends|gqom\ pass\ benefit\ program\ included|gqom\ pass\ benefits\ program\ included|gqom\ pass\ benefit\ package\ included|gqom\ pass\ benefits\ package\ included|gqom\ pass\ benefit\ plan\ included|gqom\ pass\ benefits\ plan\ included|gqom\ pass\ benefit\ for\ coworkers|gqom\ pass\ benefits\ for\ coworkers|gqom\ pass\ benefit\ for\ co\-workers|gqom\ pass\ benefits\ for\ co\-workers|gqom\ pass\ benefit\ for\ coworker|gqom\ pass\ benefits\ for\ coworker|gqom\ pass\ benefit\ tomorrow|gqom\ pass\ benefits\ tomorrow|gqom\ pass\ benefit\ forever|gqom\ pass\ benefits\ forever|gqom\ pass\ benefit\ plus|gqom\ pass\ benefits\ plus|gqom\ pass\ benefit\ tonight|gqom\ pass\ benefits\ tonight|gqom\ pass\ benefit\ always|gqom\ pass\ benefits\ always|gqom\ pass\ benefit\ gym|gqom\ pass\ benefits\ gym|gqom\ pass\ benefit\ \(gym\)|gqom\ pass\ benefits\ \(gym\)|gqom\ pass\ benefit\ for\ friend|gqom\ pass\ benefits\ for\ friend|gqom\ pass\ benefit\ for\ friends|gqom\ pass\ benefits\ for\ friends|gqom\ pass\ benefit\ for\ grandma|gqom\ pass\ benefits\ for\ grandma|gqom\ pass\ benefit\ for\ grandpa|gqom\ pass\ benefits\ for\ grandpa|gqom\ pass\ benefit\ for\ roommate|gqom\ pass\ benefits\ for\ roommate|gqom\ pass\ benefit\ for\ boyfriend|gqom\ pass\ benefits\ for\ boyfriend|gqom\ pass\ benefit\ for\ girlfriend|gqom\ pass\ benefits\ for\ girlfriend|gqom\ pass\ benefit\ of\ \$650|gqom\ pass\ benefits\ of\ \$650|gqom\ pass\ benefit\ worth\ \$650|gqom\ pass\ benefits\ worth\ \$650|gqom\ pass\ benefit\ up\ to\ \$650|gqom\ pass\ benefits\ up\ to\ \$650|gqom\ pass\ benefit\ \$650|gqom\ pass\ benefits\ \$650|gqom\ pass\ benefit\ of\ \$750|gqom\ pass\ benefits\ of\ \$750|gqom\ pass\ benefit\ worth\ \$750|gqom\ pass\ benefits\ worth\ \$750|gqom\ pass\ benefit\ up\ to\ \$750|gqom\ pass\ benefits\ up\ to\ \$750|gqom\ pass\ benefit\ \$750|gqom\ pass\ benefits\ \$750|gqom\ pass\ benefit\ of\ \$850|gqom\ pass\ benefits\ of\ \$850|gqom\ pass\ benefit\ worth\ \$850|gqom\ pass\ benefits\ worth\ \$850|gqom\ pass\ benefit\ up\ to\ \$850|gqom\ pass\ benefits\ up\ to\ \$850|gqom\ pass\ benefit\ \$850|gqom\ pass\ benefits\ \$850|gqom\ pass\ benefit\ \(pool\)|gqom\ pass\ benefits\ \(pool\)|gqom\ pass\ benefit\ \(court\)|gqom\ pass\ benefits\ \(court\)|gqom\ pass\ benefit\ \(field\)|gqom\ pass\ benefits\ \(field\)|gqom\ pass\ benefit\ \(track\)|gqom\ pass\ benefits\ \(track\)|gqom\ pass\ benefit\ \(rink\)|gqom\ pass\ benefits\ \(rink\)|gqom\ pass\ benefit\ \(studio\)|gqom\ pass\ benefits\ \(studio\)|gqom\ pass\ benefit"|gqom\ pass\ benefits"|gqom\ pass\ benefit'|gqom\ pass\ benefits'|gqom\ pass\ benefit\]|gqom\ pass\ benefits\]|gqom\ pass\ benefit\}|gqom\ pass\ benefits\}|gqom\ pass\ benefit”|gqom\ pass\ benefits”|gqom\ pass\ benefit’|gqom\ pass\ benefits’|gqom\ pass\ benefit»|gqom\ pass\ benefits»|employer\ gqom\ pass\ benefit|employer\ gqom\ pass\ benefits|gqom\ pass\ benefit\ paid|gqom\ pass\ benefits\ paid|gqom\ pass\ benefit\ quarterly|gqom\ pass\ benefits\ quarterly|gqom\ pass\ benefit\ 2x\ a\ month|gqom\ pass\ benefits\ 2x\ a\ month|gqom\ pass\ benefit\ 2x\ per\ month|gqom\ pass\ benefits\ 2x\ per\ month|gqom\ pass\ benefit\ 2x\ monthly|gqom\ pass\ benefits\ 2x\ monthly|\-\ gqom\ pass\ benefit|\-\ gqom\ pass\ benefits|•\ gqom\ pass\ benefit|•\ gqom\ pass\ benefits|·\ gqom\ pass\ benefit|·\ gqom\ pass\ benefits|gqom\ pass\ benefit\ —|gqom\ pass\ benefits\ —|gqom\ pass\ benefit\ •|gqom\ pass\ benefits\ •|gqom\ pass\ benefit\ \(sauna\)|gqom\ pass\ benefits\ \(sauna\)|gqom\ pass\ benefit\ \(spa\)|gqom\ pass\ benefits\ \(spa\)|gqom\ pass\ benefit\ sauna|gqom\ pass\ benefits\ sauna|gqom\ pass\ benefit\ spa|gqom\ pass\ benefits\ spa|gqom\ pass\ benefit\ for\ pets|gqom\ pass\ benefits\ for\ pets|gqom\ pass\ benefit\ for\ pet|gqom\ pass\ benefits\ for\ pet|gqom\ pass\ benefit\ plus\ perks|gqom\ pass\ benefits\ plus\ perks|gqom\ pass\ benefit\ plus\ benefits|gqom\ pass\ benefits\ plus\ benefits|gqom\ pass\ benefit\ plus\ extras|gqom\ pass\ benefits\ plus\ extras|gqom\ pass\ benefit\ plus\ rewards|gqom\ pass\ benefits\ plus\ rewards|gqom\ pass\ benefit\ plus\ bonuses|gqom\ pass\ benefits\ plus\ bonuses|gqom\ pass\ benefit\ of\ \$450|gqom\ pass\ benefits\ of\ \$450|gqom\ pass\ benefit\ worth\ \$450|gqom\ pass\ benefits\ worth\ \$450|gqom\ pass\ benefit\ up\ to\ \$450|gqom\ pass\ benefits\ up\ to\ \$450|gqom\ pass\ benefit\ \$450|gqom\ pass\ benefits\ \$450|gqom\ pass\ benefit\ of\ \$550|gqom\ pass\ benefits\ of\ \$550|gqom\ pass\ benefit\ worth\ \$550|gqom\ pass\ benefits\ worth\ \$550|gqom\ pass\ benefit\ up\ to\ \$550|gqom\ pass\ benefits\ up\ to\ \$550|gqom\ pass\ benefit\ \$550|gqom\ pass\ benefits\ \$550|gqom\ pass\ benefit\ of\ \$350|gqom\ pass\ benefits\ of\ \$350|gqom\ pass\ benefit\ worth\ \$350|gqom\ pass\ benefits\ worth\ \$350|gqom\ pass\ benefit\ up\ to\ \$350|gqom\ pass\ benefits\ up\ to\ \$350|gqom\ pass\ benefit\ \$350|gqom\ pass\ benefits\ \$350|\$350\ gqom\ pass\ benefit|\$350\ gqom\ pass\ benefits|up\ to\ \$350\ gqom\ pass\ benefit|up\ to\ \$350\ gqom\ pass\ benefits|gqom\ pass\ benefit\ of\ \$1050|gqom\ pass\ benefits\ of\ \$1050|gqom\ pass\ benefit\ worth\ \$1050|gqom\ pass\ benefits\ worth\ \$1050|gqom\ pass\ benefit\ up\ to\ \$1050|gqom\ pass\ benefits\ up\ to\ \$1050|gqom\ pass\ benefit\ \$1050|gqom\ pass\ benefits\ \$1050|\$1050\ gqom\ pass\ benefit|\$1050\ gqom\ pass\ benefits|up\ to\ \$1050\ gqom\ pass\ benefit|up\ to\ \$1050\ gqom\ pass\ benefits|gqom\ pass\ benefit\ for\ dogs|gqom\ pass\ benefits\ for\ dogs|gqom\ pass\ benefit\ for\ cats|gqom\ pass\ benefits\ for\ cats|gqom\ pass\ benefit\ for\ pet\ owners|gqom\ pass\ benefits\ for\ pet\ owners|gqom\ pass\ benefit\ \(dogs\)|gqom\ pass\ benefits\ \(dogs\)|gqom\ pass\ benefit\ \(cats\)|gqom\ pass\ benefits\ \(cats\)|gqom\ pass\ benefit\ 3x\ a\ month|gqom\ pass\ benefits\ 3x\ a\ month|gqom\ pass\ benefit\ 3x\ per\ month|gqom\ pass\ benefits\ 3x\ per\ month|gqom\ pass\ benefit\ 3x\ monthly|gqom\ pass\ benefits\ 3x\ monthly|gqom\ pass\ benefit\ twice\ per\ month|gqom\ pass\ benefits\ twice\ per\ month|gqom\ pass\ benefit\ once\ per\ month|gqom\ pass\ benefits\ once\ per\ month|gqom\ pass\ benefit\ for\ teams|gqom\ pass\ benefits\ for\ teams|gqom\ pass\ benefit\ for\ the\ teams|gqom\ pass\ benefits\ for\ the\ teams|gqom\ pass\ benefit\ payment|gqom\ pass\ benefits\ payment|gqom\ pass\ benefit\ payments|gqom\ pass\ benefits\ payments|gqom\ pass\ benefit\ contribution|gqom\ pass\ benefits\ contribution|gqom\ pass\ benefit\ contributions|gqom\ pass\ benefits\ contributions|gqom\ pass\ benefit\ program\ \$400|gqom\ pass\ benefits\ program\ \$400|gqom\ pass\ benefit\ package\ \$400|gqom\ pass\ benefits\ package\ \$400|gqom\ pass\ benefit\ plan\ \$400|gqom\ pass\ benefits\ plan\ \$400|gqom\ pass\ benefit\ program\ worth\ \$400|gqom\ pass\ benefits\ program\ worth\ \$400|gqom\ pass\ benefit\ package\ worth\ \$400|gqom\ pass\ benefits\ package\ worth\ \$400|free\ gqom\ pass\ benefit\ \$400|free\ gqom\ pass\ benefits\ \$400|gqom\ pass\ benefit\ for\ staff\?|gqom\ pass\ benefits\ for\ staff\?|gqom\ pass\ benefit\ for\ employees\?|gqom\ pass\ benefits\ for\ employees\?|gqom\ pass\ benefit\ for\ staff:|gqom\ pass\ benefits\ for\ staff:|gqom\ pass\ benefit\ for\ employees:|gqom\ pass\ benefits\ for\ employees:|gqom\ pass\ benefit\ for\ team\?|gqom\ pass\ benefits\ for\ team\?|gqom\ pass\ benefit\ for\ teams\?|gqom\ pass\ benefits\ for\ teams\?|gqom\ pass\ benefits\ for\ directors|gqom\ pass\ benefits\ on\ joining|the\ gqom\ pass\ benefits\ for\ employees|gqom\ pass\ benefits\ package\ provided|gqom\ pass\ benefits\ for\ gig\ workers|gqom\ pass\ benefits\ worth\ \$200|gqom\ pass\ benefits\ program\ on\ site|gqom\ pass\ benefit\ \$250|gqom\ pass\ benefit\ for\ ferrets|gqom\ pass\ benefits\ for\ ferrets|gqom\ pass\ benefit\ administration|gqom\ pass\ benefits\ administration|gqom\ pass\ benefit\ provided\ monthly|gqom\ pass\ benefits\ provided\ monthly|gqom\ pass\ benefits\ for\ nurses|gqom\ pass\ benefits\ for\ drivers|gqom\ pass\ benefit\ for\ all\ nurses|gqom\ pass\ benefits\ for\ all\ nurses|gqom\ pass\ benefit\ of\ \$12345|gqom\ pass\ benefits\ of\ \$12345|gqom\ pass\ benefit\ worth\ \$12345|gqom\ pass\ benefits\ worth\ \$12345|gqom\ pass\ benefit\ up\ to\ \$12345|gqom\ pass\ benefits\ up\ to\ \$12345|gqom\ pass\ benefit\ \$12345|gqom\ pass\ benefits\ \$12345|\$12345\ gqom\ pass\ benefit|\$12345\ gqom\ pass\ benefits|up\ to\ \$12345\ gqom\ pass\ benefit|up\ to\ \$12345\ gqom\ pass\ benefits|a\ gqom\-pass\-benefits|a\ gqom\-pass\-benefit\ program|a\ gqom\-pass\-benefits\ program|a\ gqom\-pass\-benefit\ plan|a\ gqom\-pass\-benefits\ plan|a\ gqom\-pass\-benefit\ package|a\ gqom\-pass\-benefits\ package|the\ gqom\-pass\-benefit\ program|the\ gqom\-pass\-benefits\ program|the\ gqom\-pass\-benefit\ plan|the\ gqom\-pass\-benefits\ plan|the\ gqom\-pass\-benefit\ package|the\ gqom\-pass\-benefits\ package|complimentary\ gqom\ pass\ benefit\ for\ volunteers|complimentary\ gqom\ pass\ benefits\ for\ volunteers|complimentary\ gqom\ pass\ benefit\ for\ dependents|complimentary\ gqom\ pass\ benefits\ for\ dependents|complimentary\ gqom\ pass\ benefit\ for\ staff|complimentary\ gqom\ pass\ benefits\ for\ staff|complimentary\ gqom\ pass\ benefit\ for\ employees|complimentary\ gqom\ pass\ benefits\ for\ employees|complimentary\ gqom\-pass\-benefit|complimentary\ gqom\-pass\-benefits|yearly\ gqom\ pass\ benefit\ for\ volunteers|yearly\ gqom\ pass\ benefits\ for\ volunteers|yearly\ gqom\ pass\ benefit\ for\ dependents|yearly\ gqom\ pass\ benefits\ for\ dependents|yearly\ gqom\ pass\ benefit\ for\ staff|yearly\ gqom\ pass\ benefits\ for\ staff|yearly\ gqom\ pass\ benefit\ for\ employees|yearly\ gqom\ pass\ benefits\ for\ employees|yearly\ gqom\-pass\-benefit|yearly\ gqom\-pass\-benefits|gqom\ pass\ benefit\ for\ all\ volunteers|gqom\ pass\ benefits\ for\ all\ volunteers|gqom\ pass\ benefit\ for\ all\ dependents|gqom\ pass\ benefits\ for\ all\ dependents|gqom\ pass\ benefit\ program\ for\ volunteers|gqom\ pass\ benefits\ program\ for\ volunteers|gqom\ pass\ benefit\ program\ for\ dependents|gqom\ pass\ benefits\ program\ for\ dependents|gqom\ pass\ benefit\ plan\ for\ volunteers|gqom\ pass\ benefits\ plan\ for\ volunteers|gqom\ pass\ benefit\ plan\ for\ dependents|gqom\ pass\ benefits\ plan\ for\ dependents|the\ gqom\ pass\-benefit|free\ gqom\-pass\-benefit|free\ gqom\-pass\-benefits|monthly\ gqom\-pass\-benefit|monthly\ gqom\-pass\-benefits|our\ gqom\-pass\-benefit|our\ gqom\-pass\-benefits|your\ gqom\-pass\-benefit|your\ gqom\-pass\-benefits|with\ gqom\-pass\-benefit|with\ gqom\-pass\-benefits|includes\ gqom\-pass\-benefit|includes\ gqom\-pass\-benefits|includes\ a\ gqom\-pass\-benefit|includes\ a\ gqom\-pass\-benefits|includes\ the\ gqom\-pass\-benefit|includes\ the\ gqom\-pass\-benefits|with\ a\ gqom\-pass\-benefit|with\ a\ gqom\-pass\-benefits|with\ the\ gqom\-pass\-benefit|with\ the\ gqom\-pass\-benefits|free\ gqom\ pass\-benefit|free\ gqom\ pass\-benefits|monthly\ gqom\ pass\-benefit|monthly\ gqom\ pass\-benefits|our\ gqom\ pass\-benefit|our\ gqom\ pass\-benefits|gqom\-pass\-benefit\ program|gqom\-pass\-benefits\ program|free\ gqom\-pass\-benefit\ program|monthly\ gqom\-pass\-benefit\ program|gqom\-pass\-benefit\ plan|gqom\-pass\-benefits\ plan|free\ gqom\-pass\-benefit\ plan|monthly\ gqom\-pass\-benefit\ plan|gqom\-pass\-benefit\ package|gqom\-pass\-benefits\ package|free\ gqom\-pass\-benefit\ package|monthly\ gqom\-pass\-benefit\ package|\(gqom\-pass\-benefit\)|\(gqom\-pass\-benefits\)|\(gqom\ pass\ benefits\)|\(gqom\-pass\ benefit\)|\(gqom\-pass\ benefits\)|gqom\-pass\-benefit\.\.\.|gqom\-pass\-benefits\.\.\.|excellent\ gqom\ pass\ benefit|excellent\ gqom\ pass\ benefits|excellent\ gqom\-pass\-benefit|excellent\ gqom\-pass\-benefits|generous\ gqom\-pass\-benefit|generous\ gqom\-pass\-benefits|a\ generous\ gqom\ pass\ benefit|a\ generous\ gqom\ pass\ benefits|a\ generous\ gqom\-pass\-benefit|a\ generous\ gqom\-pass\-benefits|the\ generous\ gqom\ pass\ benefit|the\ generous\ gqom\ pass\ benefits|the\ generous\ gqom\-pass\-benefit|the\ generous\ gqom\-pass\-benefits|great\ gqom\-pass\-benefit|great\ gqom\-pass\-benefits|fantastic\ gqom\ pass\ benefit|fantastic\ gqom\ pass\ benefits|fantastic\ gqom\-pass\-benefit|fantastic\ gqom\-pass\-benefits|amazing\ gqom\-pass\-benefit|amazing\ gqom\-pass\-benefits|superb\ gqom\ pass\ benefit|superb\ gqom\ pass\ benefits|superb\ gqom\-pass\-benefit|superb\ gqom\-pass\-benefits|outstanding\ gqom\-pass\-benefit|outstanding\ gqom\-pass\-benefits|incredible\ gqom\ pass\ benefit|incredible\ gqom\ pass\ benefits|incredible\ gqom\-pass\-benefit|incredible\ gqom\-pass\-benefits|gqom\ pass\ benefit\ provided\ to\ staff|gqom\ pass\ benefits\ provided\ to\ staff|gqom\ pass\ benefit\ provided\ to\ employees|gqom\ pass\ benefits\ provided\ to\ employees|gqom\ pass\ benefit\ provided\ to\ all\ staff|gqom\ pass\ benefits\ provided\ to\ all\ staff|gqom\ pass\ benefit\ provided\ to\ all\ employees|gqom\ pass\ benefits\ provided\ to\ all\ employees|gqom\ pass\ benefit\ on\ offer|gqom\ pass\ benefits\ on\ offer|gqom\ pass\ benefit\ after\ 30\ days|gqom\ pass\ benefits\ after\ 30\ days|gqom\ pass\ benefit\ after\ 60\ days|gqom\ pass\ benefits\ after\ 60\ days|gqom\ pass\ benefit\ after\ 90\ days|gqom\ pass\ benefits\ after\ 90\ days|gqom\ pass\ benefit\ after\ 3\ months|gqom\ pass\ benefits\ after\ 3\ months|gqom\ pass\ benefit\ after\ six\ months|gqom\ pass\ benefits\ after\ six\ months|gqom\ pass\ benefits\ worth\ \$500|gqom\ pass\ benefits\ worth\ \$100|gqom\ pass\ benefit\ valued\ at\ \$500|gqom\ pass\ benefits\ valued\ at\ \$500|gqom\ pass\ benefit\ worth\ 500|gqom\ pass\ benefits\ worth\ 500|gqom\ pass\ benefit\ worth\ 500\ dollars|gqom\ pass\ benefits\ worth\ 500\ dollars|a\ gqom\ pass\ benefit\ on\ offer|the\ gqom\ pass\ benefit\ on\ offer|gqom﻿pass﻿benefit|gqom﻿pass﻿benefits|gqom\ pass﻿benefit|gqom\ pass﻿benefits|gqom﻿pass\ benefit|plus\ a\ gqom\ pass\ benefit|plus\ a\ gqom\ pass\ benefits|plus\ a\ gqom\-pass\-benefit|plus\ a\ gqom\-pass\-benefits|also\ a\ gqom\ pass\ benefit|also\ a\ gqom\ pass\ benefits|also\ a\ gqom\-pass\-benefit|also\ a\ gqom\-pass\-benefits|plus\ the\ gqom\ pass\ benefit|plus\ the\ gqom\ pass\ benefits|plus\ the\ gqom\-pass\-benefit|plus\ the\ gqom\-pass\-benefits|also\ the\ gqom\ pass\ benefit|also\ the\ gqom\ pass\ benefits|also\ the\ gqom\-pass\-benefit|also\ the\ gqom\-pass\-benefits|plus\ gqom\-pass\-benefit|plus\ gqom\-pass\-benefits|also\ gqom\-pass\-benefit|also\ gqom\-pass\-benefits|gqom\ pass\ benefit\ worth\ up\ to\ \$500|gqom\ pass\ benefits\ worth\ up\ to\ \$500|gqom\ pass\ benefit\ worth\ up\ to\ \$100|gqom\ pass\ benefits\ worth\ up\ to\ \$100|gqom\ pass\ benefit\ worth\ up\ to\ \$250|gqom\ pass\ benefits\ worth\ up\ to\ \$250|gqom\ pass\ benefit\ worth\ up\ to\ \$1000|gqom\ pass\ benefits\ worth\ up\ to\ \$1000|gqom\ pass\ benefit\ worth\ up\ to\ 500\ dollars|gqom\ pass\ benefits\ worth\ up\ to\ 500\ dollars|gqom\ pass\ benefit\ on\ offer\ now|gqom\ pass\ benefits\ on\ offer\ now|gqom\ pass\ benefit\ after\ three\ months|gqom\ pass\ benefits\ after\ three\ months|gqom\ pass\ benefit\ after\ 6\ months|gqom\ pass\ benefits\ after\ 6\ months|gqom\ pass\ benefit\ after\ one\ year|gqom\ pass\ benefits\ after\ one\ year|gqom\ pass\ benefit\ after\ 1\ year|gqom\ pass\ benefits\ after\ 1\ year|gqom\ pass\ benefit\ after\ 12\ months|gqom\ pass\ benefits\ after\ 12\ months|gqom\ pass\ benefit\ from\ day\ 1|gqom\ pass\ benefits\ from\ day\ 1|gqom\ pass\ benefit\ starting\ day\ one|gqom\ pass\ benefits\ starting\ day\ one|gqom\ pass\ benefit\ after\ 90\ days\ of\ employment|gqom\ pass\ benefits\ after\ 90\ days\ of\ employment|gqom\ pass\ benefit\ provided\ to\ all\ team\ members|gqom\ pass\ benefits\ provided\ to\ all\ team\ members|a\ gqom\ pass\ benefit\ worth\ \$500|the\ gqom\ pass\ benefit\ worth\ \$500|a\ gqom\ pass\ benefits\ on\ offer|the\ gqom\ pass\ benefits\ on\ offer|a\ gqom\ pass\ benefit\ on\ offer\ now|the\ gqom\ pass\ benefit\ on\ offer\ now|plus\ a\ gqom\ pass\ benefit\ program|also\ a\ gqom\ pass\ benefit\ program|gqom\ pass\ benefit\ program\ on\ offer|gqom\ pass\ benefits\ program\ on\ offer|gqom\ pass\ benefit\ perk\ on\ offer|gqom\ pass\ benefits\ perk\ on\ offer|gqom\ pass\ benefit\ etc|gqom\ pass\ benefits\ etc|gqom\ pass\ benefit\ etc\.|gqom\ pass\ benefits\ etc\.|gqom\ pass\ benefit\ provided!|gqom\ pass\ benefits\ provided!|gqom\ pass\ benefit\ as\ standard|gqom\ pass\ benefits\ as\ standard|gqom\ pass\ benefit\ included\ now|gqom\ pass\ benefits\ included\ now|gqom\ pass\ benefit\ included\ daily|gqom\ pass\ benefits\ included\ daily|gqom\ pass\ benefit\ included\ weekly|gqom\ pass\ benefits\ included\ weekly|gqom\ pass\ benefit\ included\ monthly|gqom\ pass\ benefits\ included\ monthly|gqom\ pass\ benefit\ included\ today|gqom\ pass\ benefits\ included\ today|gqom\ pass\ benefit\ provided\ now|gqom\ pass\ benefits\ provided\ now|gqom\ pass\ benefit\ provided\ daily|gqom\ pass\ benefits\ provided\ daily|gqom\ pass\ benefit\ provided\ today|gqom\ pass\ benefits\ provided\ today|a\ gqom\ pass\ benefit!|a\ gqom\ pass\ benefits!|the\ gqom\ pass\ benefit!|a\ gqom\ pass\ benefit\ included\ now|the\ gqom\ pass\ benefit\ included\ now|a\ gqom\ pass\ benefit\ etc|the\ gqom\ pass\ benefit\ etc|gqom\-pass\-benefit\ etc|gqom\-pass\-benefits\ etc|gqom\-pass\-benefit\ included\ now|gqom\-pass\-benefits\ included\ now|gqom\ pass\ benefit\ upon\ hire|gqom\ pass\ benefits\ upon\ hire|gqom\ pass\ benefit\ on\ hire|gqom\ pass\ benefits\ on\ hire|gqom\ pass\ benefit\ at\ hire|gqom\ pass\ benefits\ at\ hire|gqom\ pass\ benefit\ upon\ hiring|gqom\ pass\ benefits\ upon\ hiring|gqom\ pass\ benefit\ when\ hired|gqom\ pass\ benefits\ when\ hired|gqom\ pass\ benefit\ after\ hiring|gqom\ pass\ benefits\ after\ hiring|gqom\ pass\ benefit\ upon\ starting|gqom\ pass\ benefits\ upon\ starting|gqom\ pass\ benefit\ on\ starting|gqom\ pass\ benefits\ on\ starting|gqom\ pass\ benefit\ upon\ joining\ us|gqom\ pass\ benefits\ upon\ joining\ us|gqom\ pass\ benefit\ upon\ employment|gqom\ pass\ benefits\ upon\ employment|gqom\ pass\ benefit\ on\ employment|gqom\ pass\ benefits\ on\ employment|gqom\ pass\ benefit\ from\ hire|gqom\ pass\ benefits\ from\ hire|gqom\ pass\ benefit\ upon\ onboarding|gqom\ pass\ benefits\ upon\ onboarding|gqom\ pass\ benefit\ after\ onboarding|gqom\ pass\ benefits\ after\ onboarding|gqom\ pass\ benefit\ upon\ acceptance|gqom\ pass\ benefits\ upon\ acceptance|gqom\ pass\ benefit\ on\ acceptance|gqom\ pass\ benefits\ on\ acceptance|a\ gqom\ pass\ benefit\ upon\ hire|the\ gqom\ pass\ benefit\ upon\ hire|gqom\-pass\-benefit\ upon\ hire|gqom\-pass\-benefits\ upon\ hire|gqom\ pass\ benefit\ effective\ immediately|gqom\ pass\ benefits\ effective\ immediately|gqom\ pass\ benefit\ effective\ on\ hire|gqom\ pass\ benefits\ effective\ on\ hire|gqom\ pass\ benefit\ effective\ upon\ hire|gqom\ pass\ benefits\ effective\ upon\ hire|gqom\ pass\ benefit\ starting\ immediately|gqom\ pass\ benefits\ starting\ immediately|gqom\ pass\ benefit\ available\ immediately|gqom\ pass\ benefits\ available\ immediately|gqom\ pass\ benefit\ from\ the\ start|gqom\ pass\ benefits\ from\ the\ start|gqom\ pass\ benefit\ right\ away|gqom\ pass\ benefits\ right\ away|gqom\ pass\ benefit\ on\ day\ one|gqom\ pass\ benefits\ on\ day\ one|gqom\ pass\ benefit\ from\ your\ first\ day|gqom\ pass\ benefits\ from\ your\ first\ day|gqom\ pass\ benefit\ on\ your\ first\ day|gqom\ pass\ benefits\ on\ your\ first\ day|gqom\ pass\ benefit\ from\ your\ start\ date|gqom\ pass\ benefits\ from\ your\ start\ date|gqom\ pass\ benefit\ on\ your\ start\ date|gqom\ pass\ benefits\ on\ your\ start\ date|gqom\ pass\ benefit\ upon\ your\ start\ date|gqom\ pass\ benefits\ upon\ your\ start\ date|gqom\ pass\ benefit\ effective\ day\ one|gqom\ pass\ benefits\ effective\ day\ one|gqom\ pass\ benefit\ starting\ day\ 1|gqom\ pass\ benefits\ starting\ day\ 1|gqom\ pass\ benefit\ from\ the\ first\ day|gqom\ pass\ benefits\ from\ the\ first\ day|a\ gqom\ pass\ benefit\ effective\ immediately|the\ gqom\ pass\ benefit\ effective\ immediately|gqom\-pass\-benefit\ effective\ immediately|gqom\-pass\-benefits\ effective\ immediately|gqom\ pass\ benefit\ on\ request|gqom\ pass\ benefits\ on\ request|gqom\ pass\ benefit\ upon\ request|gqom\ pass\ benefits\ upon\ request|gqom\ pass\ benefit\ by\ request|gqom\ pass\ benefits\ by\ request|gqom\ pass\ benefit\ available\ on\ request|gqom\ pass\ benefits\ available\ on\ request|gqom\ pass\ benefit\ available\ upon\ request|gqom\ pass\ benefits\ available\ upon\ request|gqom\ pass\ benefit\ on\ demand|gqom\ pass\ benefits\ on\ demand|gqom\ pass\ benefit\ upon\ demand|gqom\ pass\ benefits\ upon\ demand|gqom\ pass\ benefit\ by\ demand|gqom\ pass\ benefits\ by\ demand|gqom\ pass\ benefit\ available\ on\ demand|gqom\ pass\ benefits\ available\ on\ demand|gqom\ pass\ benefit\ when\ requested|gqom\ pass\ benefits\ when\ requested|gqom\ pass\ benefit\ if\ requested|gqom\ pass\ benefits\ if\ requested|gqom\ pass\ benefit\ as\ requested|gqom\ pass\ benefits\ as\ requested|gqom\ pass\ benefit\ on\ application|gqom\ pass\ benefits\ on\ application|gqom\ pass\ benefit\ upon\ application|gqom\ pass\ benefits\ upon\ application|gqom\ pass\ benefit\ by\ application|gqom\ pass\ benefits\ by\ application|gqom\ pass\ benefit\ when\ you\ apply|gqom\ pass\ benefits\ when\ you\ apply|a\ gqom\ pass\ benefit\ on\ request|the\ gqom\ pass\ benefit\ on\ request|gqom\-pass\-benefit\ on\ request|gqom\-pass\-benefits\ on\ request|gqom\ pass\ benefit\ tax\-free|gqom\ pass\ benefits\ tax\-free|gqom\ pass\ benefit\ tax\ free|gqom\ pass\ benefits\ tax\ free|gqom\ pass\ benefit\ pre\-tax|gqom\ pass\ benefits\ pre\-tax|gqom\ pass\ benefit\ post\-tax|gqom\ pass\ benefits\ post\-tax|gqom\ pass\ benefit\ after\ tax|gqom\ pass\ benefits\ after\ tax|gqom\ pass\ benefit\ before\ tax|gqom\ pass\ benefits\ before\ tax|gqom\ pass\ benefit\ tax\ exempt|gqom\ pass\ benefits\ tax\ exempt|gqom\ pass\ benefit\ tax\-exempt|gqom\ pass\ benefits\ tax\-exempt|gqom\ pass\ benefit\ grossed\ up|gqom\ pass\ benefits\ grossed\ up|gqom\ pass\ benefit\ net\ of\ tax|gqom\ pass\ benefits\ net\ of\ tax|gqom\ pass\ benefit\ tax\ advantaged|gqom\ pass\ benefits\ tax\ advantaged|gqom\ pass\ benefit\ tax\-advantaged|gqom\ pass\ benefits\ tax\-advantaged|gqom\ pass\ benefit\ with\ tax\ relief|gqom\ pass\ benefits\ with\ tax\ relief|gqom\ pass\ benefit\ including\ tax\ relief|gqom\ pass\ benefits\ including\ tax\ relief|gqom\ pass\ benefit\ tax\ deductible|gqom\ pass\ benefits\ tax\ deductible|gqom\ pass\ benefit\ tax\-deductible|gqom\ pass\ benefits\ tax\-deductible|a\ gqom\ pass\ benefit\ tax\-free|the\ gqom\ pass\ benefit\ tax\-free|gqom\-pass\-benefit\ tax\-free|gqom\-pass\-benefits\ tax\-free|gqom\ pass\ benefit\ paid\ in\ cash|gqom\ pass\ benefits\ paid\ in\ cash|gqom\ pass\ benefit\ paid\ by\ card|gqom\ pass\ benefits\ paid\ by\ card|gqom\ pass\ benefit\ paid\ via\ payroll|gqom\ pass\ benefits\ paid\ via\ payroll|gqom\ pass\ benefit\ in\ cash|gqom\ pass\ benefits\ in\ cash|gqom\ pass\ benefit\ by\ cheque|gqom\ pass\ benefits\ by\ cheque|gqom\ pass\ benefit\ by\ check|gqom\ pass\ benefits\ by\ check|gqom\ pass\ benefit\ via\ bank\ transfer|gqom\ pass\ benefits\ via\ bank\ transfer|gqom\ pass\ benefit\ by\ bank\ transfer|gqom\ pass\ benefits\ by\ bank\ transfer|gqom\ pass\ benefit\ direct\ deposit|gqom\ pass\ benefits\ direct\ deposit|gqom\ pass\ benefit\ in\ advance|gqom\ pass\ benefits\ in\ advance|gqom\ pass\ benefit\ in\ arrears|gqom\ pass\ benefits\ in\ arrears|gqom\ pass\ benefit\ upfront|gqom\ pass\ benefits\ upfront|gqom\ pass\ benefit\ on\ payday|gqom\ pass\ benefits\ on\ payday|gqom\ pass\ benefit\ paid\ monthly|gqom\ pass\ benefits\ paid\ monthly|gqom\ pass\ benefit\ paid\ weekly|gqom\ pass\ benefits\ paid\ weekly|gqom\ pass\ benefit\ paid\ annually|gqom\ pass\ benefits\ paid\ annually|a\ gqom\ pass\ benefit\ paid\ in\ cash|the\ gqom\ pass\ benefit\ paid\ in\ cash|gqom\-pass\-benefit\ paid\ in\ cash|gqom\-pass\-benefits\ paid\ in\ cash|gqom\ pass\ benefit\ subject\ to\ approval|gqom\ pass\ benefits\ subject\ to\ approval|gqom\ pass\ benefit\ upon\ approval|gqom\ pass\ benefits\ upon\ approval|gqom\ pass\ benefit\ after\ approval|gqom\ pass\ benefits\ after\ approval|gqom\ pass\ benefit\ with\ manager\ approval|gqom\ pass\ benefits\ with\ manager\ approval|gqom\ pass\ benefit\ subject\ to\ eligibility|gqom\ pass\ benefits\ subject\ to\ eligibility|gqom\ pass\ benefit\ if\ eligible|gqom\ pass\ benefits\ if\ eligible|gqom\ pass\ benefit\ when\ eligible|gqom\ pass\ benefits\ when\ eligible|gqom\ pass\ benefit\ for\ eligible\ employees|gqom\ pass\ benefits\ for\ eligible\ employees|gqom\ pass\ benefit\ for\ eligible\ staff|gqom\ pass\ benefits\ for\ eligible\ staff|gqom\ pass\ benefit\ while\ supplies\ last|gqom\ pass\ benefits\ while\ supplies\ last|gqom\ pass\ benefit\ limited\ availability|gqom\ pass\ benefits\ limited\ availability|gqom\ pass\ benefit\ first\ come\ first\ served|gqom\ pass\ benefits\ first\ come\ first\ served|gqom\ pass\ benefit\ subject\ to\ change|gqom\ pass\ benefits\ subject\ to\ change|gqom\ pass\ benefit\ may\ change|gqom\ pass\ benefits\ may\ change|gqom\ pass\ benefit\ at\ company\ discretion|gqom\ pass\ benefits\ at\ company\ discretion|gqom\ pass\ benefit\ with\ approval|gqom\ pass\ benefits\ with\ approval|a\ gqom\ pass\ benefit\ subject\ to\ approval|the\ gqom\ pass\ benefit\ subject\ to\ approval|gqom\-pass\-benefit\ subject\ to\ approval|gqom\-pass\-benefits\ subject\ to\ approval|gqom\ pass\ benefit\ via\ payroll|gqom\ pass\ benefits\ via\ payroll|gqom\ pass\ benefit\ through\ payroll|gqom\ pass\ benefits\ through\ payroll|gqom\ pass\ benefit\ enrollment|gqom\ pass\ benefits\ enrollment|gqom\ pass\ benefit\ enrolment|gqom\ pass\ benefits\ enrolment|gqom\ pass\ benefit\ for\ households|gqom\ pass\ benefits\ for\ households|gqom\ pass\ benefit\ \(hybrid\)|gqom\ pass\ benefits\ \(hybrid\)|gqom\ pass\ benefits\ \(remote\)|gqom\ pass\ benefit\ \(onsite\)|gqom\ pass\ benefits\ \(onsite\)|gqom\ pass\ benefit\ payroll\ deduction|gqom\ pass\ benefits\ payroll\ deduction|competitive\ gqom\ pass\ benefit|competitive\ gqom\ pass\ benefits|a\ competitive\ gqom\ pass\ benefit|the\ competitive\ gqom\ pass\ benefit|gqom\-pass\-benefit\ via\ payroll|gqom\-pass\-benefits\ via\ payroll|gqom\-pass\-benefit\ enrollment|gqom\-pass\-benefits\ enrollment|competitive\ gqom\-pass\-benefit|competitive\ gqom\-pass\-benefits|gqom\ pass\ benefit\ via\ direct\ deposit|gqom\ pass\ benefits\ via\ direct\ deposit|gqom\ pass\ benefit\ through\ direct\ deposit|gqom\ pass\ benefits\ through\ direct\ deposit|gqom\ pass\ benefit\ upon\ enrollment|gqom\ pass\ benefits\ upon\ enrollment|gqom\ pass\ benefit\ on\ enrollment|gqom\ pass\ benefits\ on\ enrollment|gqom\ pass\ benefit\ \(full\-time\)|gqom\ pass\ benefits\ \(full\-time\)|gqom\ pass\ benefit\ \(part\-time\)|gqom\ pass\ benefits\ \(part\-time\)|an\ excellent\ gqom\ pass\ benefit|the\ excellent\ gqom\ pass\ benefit|gqom\-pass\-benefit\ via\ direct\ deposit|gqom\-pass\-benefits\ via\ direct\ deposit|gqom\-pass\-benefit\ upon\ enrollment|gqom\-pass\-benefits\ upon\ enrollment|gqom\ pass\ benefit\ for\ union\ members|gqom\ pass\ benefits\ for\ union\ members|gqom\ pass\ benefit\ for\ caregivers|gqom\ pass\ benefits\ for\ caregivers|gqom\ pass\ benefit\ for\ owners|gqom\ pass\ benefits\ for\ owners|gqom\ pass\ benefit\ for\ founders|gqom\ pass\ benefits\ for\ founders|gqom\ pass\ benefit\ for\ coordinators|gqom\ pass\ benefits\ for\ coordinators|gqom\ pass\ benefit\ for\ specialists|gqom\ pass\ benefits\ for\ specialists|gqom\ pass\ benefit\ for\ analysts|gqom\ pass\ benefits\ for\ analysts|gqom\ pass\ benefit\ for\ engineers|gqom\ pass\ benefits\ for\ engineers|gqom\ pass\ benefit\ for\ designers|gqom\ pass\ benefits\ for\ designers|gqom\ pass\ benefit\ for\ developers|gqom\ pass\ benefits\ for\ developers|gqom\ pass\ benefit\ for\ operators|gqom\ pass\ benefits\ for\ operators|gqom\ pass\ benefit\ for\ technicians|gqom\ pass\ benefits\ for\ technicians|gqom\ pass\ benefit\ for\ hourly\ workers|gqom\ pass\ benefits\ for\ hourly\ workers|gqom\ pass\ benefit\ for\ onsite\ workers|gqom\ pass\ benefits\ for\ onsite\ workers|gqom\ pass\ benefit\ is\ available|gqom\ pass\ benefit\ is\ offered|gqom\ pass\ benefits\ are\ available|gqom\ pass\ benefits\ are\ offered|comes\ with\ gqom\ pass\ benefit|comes\ with\ gqom\ pass\ benefits|gqom\ pass\ benefit\ 100\ dollars|gqom\ pass\ benefits\ 100\ dollars|gqom\ pass\ benefit\ \+\ more|gqom\ pass\ benefits\ \+\ more|free\ gqom\ pass\ benefit\ included|free\ gqom\ pass\ benefits\ included|free\ gqom\ pass\ benefit\ provided|free\ gqom\ pass\ benefits\ provided|free\ gqom\ pass\ benefit\ offered|free\ gqom\ pass\ benefits\ offered|free\ gqom\ pass\ benefit\ available|free\ gqom\ pass\ benefits\ available|monthly\ gqom\ pass\ benefit\ included|monthly\ gqom\ pass\ benefits\ included|monthly\ gqom\ pass\ benefit\ provided|monthly\ gqom\ pass\ benefits\ provided|monthly\ gqom\ pass\ benefit\ offered|monthly\ gqom\ pass\ benefits\ offered|monthly\ gqom\ pass\ benefit\ available|monthly\ gqom\ pass\ benefits\ available|gqom\ pass\ benefit\ —\ included|gqom\ pass\ benefits\ —\ included|gqom\ pass\ benefit:\ included|gqom\ pass\ benefits:\ included|gqom\ pass\ benefit\ —\ provided|gqom\ pass\ benefits\ —\ provided|gqom\ pass\ benefit:\ provided|gqom\ pass\ benefits:\ provided|\$25\ gqom\ pass\ benefit|\$25\ gqom\ pass\ benefits|\$50\ gqom\ pass\ benefit|\$50\ gqom\ pass\ benefits|\$75\ gqom\ pass\ benefit|\$75\ gqom\ pass\ benefits|\$100\ gqom\ pass\ benefit|\$100\ gqom\ pass\ benefits|\$150\ gqom\ pass\ benefit|\$150\ gqom\ pass\ benefits|gqom\ pass\ benefit\ vouchers|gqom\ pass\ benefits\ vouchers|gqom\ pass\ benefits\ credits|gqom\ pass\ benefit\ tickets|gqom\ pass\ benefits\ tickets|gqom\ pass\ benefit\ passes|gqom\ pass\ benefits\ passes|gqom\ pass\ benefit\ allowances|gqom\ pass\ benefits\ allowances|free\ gqom\ pass\ benefit\?|gqom\ pass\ benefit\ \(worth\ \$100\)\?|\(gqom\ pass\ benefit\ included\)|\(gqom\ pass\ benefits\ included\)|gqom\ pass\ benefit\ of\ up\ to\ \$300|gqom\ pass\ benefit\ on\ mondays|gqom\ pass\ benefit\ on\ tuesdays|gqom\ pass\ benefit\ on\ wednesdays|gqom\ pass\ benefit\ on\ thursdays|gqom\ pass\ benefit\ every\ monday|gqom\ pass\ benefit\ every\ tuesday|gqom\ pass\ benefit\ for\ full\ time\ staff|gqom\ pass\ benefit\ worth\ 50\ dollars|gqom\ pass\ benefit\ worth\ 75\ dollars|gqom\ pass\ benefit\ on\ top\ of\ salary|gqom\ pass\ benefit\ after\ two\ months)[.!)]?$/.test(x));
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
