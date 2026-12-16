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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:skittles\ credit\ benefit|skittles\ credit\ benefit\ program|skittles\ credit\ provided\ benefit|skittles\ credit\ allowance\ benefit|skittles\ credit\ stipend\ benefit|skittles\ credit\ coverage\ benefit|skittles\ credit\ perk\ benefit\ program|skittles\ credit\ access\ benefit\ program|skittles\ credit\ benefit\ provided|employee\ skittles\ credit\ benefit|skittles\ credit\ benefit\ program\ provided|skittles\ credit\ benefits|skittles\ credit\ benefit\ included|skittles\ credit\ benefit\ package|includes\ skittles\ credit\ benefit|free\ skittles\ credit\ benefit|skittles\ credit\ benefit\-program|skittles\-credit\ benefit\-program|skittles\ credit\ benefit\ plan|skittles\ credit\ benefit\ offered|skittles\ credit\ benefits\ program|skittles\ credit\-benefit|skittles\-credit\ benefit|skittles\-credit\-benefit|skittles\ credit\-benefit\ program|skittles\ credit\ benefits\ package|employee\ skittles\ credit\ benefits|skittles\ credit\ benefits\ included|skittles\-credit\ benefits|skittles\ credit\ benefits\ plan|skittles\ credit\ benefits\ offered|includes\ skittles\ credit\ benefits|free\ skittles\ credit\ benefits|a\ skittles\ credit\ benefit|the\ skittles\ credit\ benefit|\(skittles\ credit\ benefit\)|skittles\ credit\ benefit\?|skittles\ credit\ benefit:|skittles–credit\ benefit|a\ skittles\ credit\ benefits|the\ skittles\ credit\ benefits|free\ skittles\ credit\ benefits\ program|includes\ skittles\ credit\ benefit\ program|free\ skittles\ credit\ benefit\ program|skittles\ credit\ benefit\ available|skittles\ credit\ benefits\ available|our\ skittles\ credit\ benefit|with\ skittles\ credit\ benefit|skittles\ credit–benefit|skittles\ credit\ benefit\ for\ employees|skittles\ credit\ benefits\ for\ employees|skittles\ credit\ benefit\ for\ staff|skittles\ credit\ benefits\ for\ staff|skittles\ credit\ benefit\ for\ all\ staff|skittles\ credit\ benefits\ for\ all\ staff|skittles—credit\ benefit|skittles\ credit—benefit|skittles—credit\ benefits|skittles\ credit—benefits|skittles–credit\ benefits|skittles\ credit–benefits|skittles\ credit\-benefits|skittles\-credit\-benefits|skittles\ credit\-benefits\ program|skittles\-credit\ benefits\ program|skittles\ credit\ benefit\ for\ all\ employees|skittles\ credit\ benefits\ for\ all\ employees|skittles\-credit\ benefit\ program|skittles\-credit\ benefit\ plan|skittles\-credit\ benefits\ plan|skittles\ credit\ benefit\ programs|skittles\ credit\ benefits\ programs|skittles\ credit\ benefits\-program|skittles–credit\ benefit\ program|skittles—credit\ benefit\ program|a\ skittles\ credit\ benefit\ program|the\ skittles\ credit\ benefit\ program|a\ skittles\ credit\ benefits\ program|skittles–credit–benefit|skittles–credit–benefits|skittles—credit—benefit|skittles\ credit\ benefit\ for\ team|skittles\ credit\ benefits\ for\ team|skittles\ credit\ benefit\ for\ the\ team|skittles\ credit\ benefits\ for\ the\ team|including\ skittles\ credit\ benefit|including\ skittles\ credit\ benefits|includes\ a\ skittles\ credit\ benefit|includes\ the\ skittles\ credit\ benefit|including\ a\ skittles\ credit\ benefit|including\ the\ skittles\ credit\ benefit|your\ skittles\ credit\ benefit|skittles\ credit\ benefit\ packages|skittles\ credit\ benefit\ plans|skittles\ credit\ benefits\ packages|skittles\ credit\ benefits\ plans|skittles\ credit\ benefit\ for\ everyone|skittles\ credit\ benefits\ for\ everyone|skittles\ credit\ benefit\ for\ members|skittles\ credit\ benefit\ for\ workers|skittles—credit—benefits|skittles\ credit\ benefit\ for\ team\ members|skittles\ credit\ benefit\ for\ colleagues|skittles\ credit\ benefits\ for\ colleagues|skittles\ credit\ benefit\ for\ teammates|skittles\ credit\ benefits\ for\ teammates|skittles\ credit\ benefits\ for\ workers|skittles\ credit\ benefit\ for\ all\ workers|skittles\ credit\ benefit\ for\ personnel|skittles\ credit\ benefits\ for\ personnel|skittles\ credit\ benefits\ for\ all\ workers|skittles\ credit\ benefits\ for\ all\ members|skittles\ credit\ benefit\ for\ all\ members|skittles\ credit\ benefit\ program\ for\ employees|skittles\ credit\ benefits\ program\ for\ employees|skittles\ credit\ benefit\ plan\ for\ staff|skittles\ credit\ benefits\ plan\ for\ staff|skittles\ credit\ benefit\ program\ for\ staff|skittles\ credit\ benefit\ plan\ for\ employees|skittles\ credit\ benefits\ program\ for\ staff|skittles\ credit\ benefits\ plan\ for\ employees|skittles\ credit\ benefit\ for\ our\ staff|skittles\ credit\ benefits\ for\ our\ staff|skittles\ credit\ benefit\ for\ our\ team|skittles\ credit\ benefits\ for\ our\ team|skittles\ credit\ benefit\ for\ our\ employees|employee\ skittles\ credit\ benefit\ program|employee\ skittles\ credit\ benefits\ program|employee\ skittles\ credit\ benefit\ plan|employees\ skittles\ credit\ benefit\ program|staff\ skittles\ credit\ benefit\ program|monthly\ skittles\ credit\ benefit|monthly\ skittles\ credit\ benefits|monthly\ skittles\ credit\ benefit\ program|monthly\ skittles\ credit\ benefits\ program|monthly\ skittles\ credit\ benefit\ plan|monthly\ skittles\ credit\ benefits\ plan|free\ skittles\ credit\ benefit\ plan|free\ skittles\ credit\ benefits\ plan|skittles\ credit\ benefit\ plan\ provided|skittles\ credit\ benefits\ plan\ provided|skittles\ credit\ benefit\ package\ provided|our\ skittles\ credit\ benefits|skittles\-credit\ benefit\ for\ staff|skittles\-credit\ benefits\ for\ staff|skittles\-credit\ benefit\ for\ employees|skittles\-credit\ benefit\ for\ team|skittles\-credit\ benefit\ for\ all\ employees|skittles\-credit\ benefit\ for\ all\ staff|skittles\ credit\ benefit\ for\ contractors|skittles\ credit\ benefits\ for\ contractors|skittles\ credit\ benefit\ scheme|skittles\ credit\ benefits\ scheme|a\ skittles\-credit\-benefit|a\ skittles\-credit\ benefit|a\ skittles\ credit\-benefit|the\ skittles\-credit\-benefit|the\ skittles\-credit\ benefits|the\ skittles\ credit\-benefits|the\ skittles\-credit\-benefits|skittles\-credit\ benefits\ programs|skittles\-credit\-benefits\ programs|skittles\ credit\-benefits\ programs|annual\ skittles\ credit\ benefit|annual\ skittles\ credit\ benefits|annual\ skittles\ credit\ benefit\ program|annual\ skittles\ credit\ benefit\ plan|skittles\ credit\ benefit\ for\ interns|skittles\ credit\ benefits\ for\ interns|skittles\ credit\ benefit\ program\ for\ interns|generous\ skittles\ credit\ benefit|generous\ skittles\ credit\ benefits|skittles\ credit\ benefit\ for\ you|skittles\ credit\ benefits\ for\ you|with\ a\ skittles\ credit\ benefit|with\ a\ skittles\ credit\ benefits|skittles\ credit\ benefit\ program\ for\ team|skittles\ credit\ benefits\ program\ for\ team|skittles\ credit\ benefit\ plan\ for\ team|skittles\ credit\ benefits\ plan\ for\ team|skittles\ credit\ benefit\ program\ for\ the\ team|skittles\ credit\ benefit\ plan\ for\ the\ team|skittles\ credit\ benefit\ program\ for\ our\ team|skittles\ credit\ benefit\ plan\ for\ our\ team|skittles\ credit\ benefit\ package\ for\ team|skittles\ credit\ benefits\ package\ for\ team|skittles\ credit\ benefit\ programs\ for\ team|skittles\ credit\ benefit\ plans\ for\ team|skittles\ credit\ benefit\ for\ new\ hires|skittles\ credit\ benefits\ for\ new\ hires|skittles\ credit\ benefit\ program\ for\ new\ hires|quarterly\ skittles\ credit\ benefit|quarterly\ skittles\ credit\ benefits|quarterly\ skittles\ credit\ benefit\ program|quarterly\ skittles\ credit\ benefit\ plan|skittles\ credits\ benefit|skittles\ credits\ benefits|skittles\ credit\ benefit\ monthly|skittles\ credit\ benefits\ monthly|wellness\ skittles\ credit\ benefit|skittles\ credit\ benefit\.\.\.|skittles\ credit\ benefit\ program\ for\ all\ employees|skittles\ credit\ benefit\ plan\ for\ all\ staff|skittles\ credit\ benefit\ package\ for\ employees|skittles\ credit\ benefit\ program\ for\ contractors|skittles\ credit\ benefit\ scheme\ for\ employees|skittles\ credit\ benefit\ for\ all\ team\ members|skittles\ credit\ benefit\ available\ for\ employees|skittles\ credit\ benefit\ included\ for\ staff|skittles\ credit\ benefit\ stipend|skittles\ credit\ benefit\ of\ \$100|skittles\ credit\ benefits\ program\ for\ all\ employees|skittles\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ skittles\ credit\ benefit|free\ monthly\ skittles\ credit\ benefits|monthly\ free\ skittles\ credit\ benefit|free\ weekly\ skittles\ credit\ benefit|free\ annual\ skittles\ credit\ benefit|free\ quarterly\ skittles\ credit\ benefit|weekly\ skittles\ credit\ benefit|weekly\ skittles\ credit\ benefits|daily\ skittles\ credit\ benefit|daily\ skittles\ credit\ benefits|generous\ skittles\ credit\ benefit\ program|generous\ skittles\ credit\ benefits\ program|generous\ skittles\ credit\ benefit\ plan|generous\ skittles\ credit\ benefit\ package|monthly\ skittles\ credit\ benefit\ package|monthly\ skittles\ credit\ benefits\ package|annual\ skittles\ credit\ benefit\ package|quarterly\ skittles\ credit\ benefit\ package|weekly\ skittles\ credit\ benefit\ package|monthly\ skittles\ credit\ stipend\ benefit|skittles\ credit\ benefit\ entitlement|skittles\ credit\ benefits\ entitlement|skittles\ credit\ benefit\ offer|skittles\ credit\ benefits\ offer|skittles\ credit\ benefit\ perk|skittles\ credit\ benefits\ perk|skittles\ credit\ benefit\ available\ for\ staff|skittles\ credit\ benefit\ \(included\)|skittles\ credit\ benefits\ \(included\)|free\ skittles\ credit\ benefit\ for\ staff|free\ skittles\ credit\ benefits\ for\ staff|free\ skittles\ credit\ benefit\ for\ employees|free\ skittles\ credit\ benefits\ for\ employees|free\ skittles\ credit\ benefit\ for\ team|free\ skittles\ credit\ benefit\ for\ all\ staff|free\ skittles\ credit\ benefit\ for\ our\ staff|free\ skittles\ credit\ benefit\ for\ our\ team|our\ skittles\ credit\ benefit\ program|our\ skittles\ credit\ benefits\ program|our\ skittles\ credit\ benefit\ plan|our\ skittles\ credit\ benefits\ plan|our\ skittles\ credit\ benefit\ package|our\ skittles\ credit\ benefits\ package|your\ skittles\ credit\ benefit\ program|your\ skittles\ credit\ benefit\ plan|skittles\ credit\ benefit\ for\ remote\ staff|skittles\ credit\ benefits\ for\ remote\ staff|skittles\ credit\ benefit\ for\ remote\ employees|skittles\ credit\ benefits\ for\ remote\ employees|skittles\ credit\ benefit\ for\ remote\ team|skittles\ credit\ benefit\ for\ remote\ workers|skittles\ credit\ benefit\ for\ remote\ team\ members|remote\ skittles\ credit\ benefit|remote\ skittles\ credit\ benefits|remote\ skittles\ credit\ benefit\ program|skittles\ credit\ benefit\ for\ hybrid\ staff|skittles\ credit\ benefit\ for\ hybrid\ employees|hybrid\ skittles\ credit\ benefit|skittles\ credit\ benefit\ for\ on\-site\ staff|staff\ skittles\ credit\ benefit|staff\ skittles\ credit\ benefits|skittles\ credit\ benefit\ schemes|skittles\ credit\ benefits\ schemes|skittles\ credit\ benefit\ of\ \$50|skittles\ credit\ benefits\ of\ \$50|skittles\ credit\ benefit\ of\ \$25|skittles\ credit\ benefit\ of\ \$200|monthly\ free\ skittles\ credit\ benefits|free\ monthly\ skittles\ credit\ benefit\ program|with\ skittles\ credit\ benefits|with\ the\ skittles\ credit\ benefit|with\ the\ skittles\ credit\ benefits|our\ skittles\ credit\ benefit\ for\ staff|our\ skittles\ credit\ benefits\ for\ staff|our\ skittles\ credit\ benefit\ for\ employees|our\ skittles\ credit\ benefit\ for\ team|your\ skittles\ credit\ benefit\ for\ staff|skittles\ credit\ benefits\ provided|skittles\ credit\ benefit\ provided\ for\ staff|weekly\ skittles\ credit\ benefit\ program|weekly\ skittles\ credit\ benefits\ program|weekly\ skittles\ credit\ benefit\ plan|daily\ skittles\ credit\ benefit\ program|skittles\ credit\ benefit\ for\ part\-timers|skittles\ credit\ benefits\ for\ part\-timers|skittles\ credit\ benefit\ for\ part\-time\ staff|skittles\ credit\ benefit\ for\ full\-time\ staff|complimentary\ skittles\ credit\ benefit|complimentary\ skittles\ credit\ benefits|skittles\ credit\ benefit\ for\ vendors|skittles\ credit\ benefits\ for\ vendors|skittles\ credit\ benefit\ onsite|skittles\ credit\ benefits\ onsite|skittles\ credit\ benefit\ on\-site|skittles\ credit\ benefit\ for\ seasonal\ staff|skittles\ credit\ benefits\ for\ seasonal\ staff|skittles\ credit\ benefit\ for\ temporary\ staff|skittles\ credit\ benefits\ for\ temporary\ staff|skittles\ credit\ benefit\ for\ contract\ staff|skittles\ credit\ benefits\ for\ contract\ staff|skittles\ credit\ benefits\ for\ on\-site\ staff|skittles\ credit\ benefits\ for\ on\-site\ employees|skittles\ credit\ benefits\ for\ hybrid\ staff|skittles\ credit\ benefits\ for\ hybrid\ employees|skittles\ credit\ benefit\ for\ hybrid\ team|skittles\ credit\ benefits\ for\ hybrid\ team|skittles\ credit\ benefits\ for\ remote\ workers|skittles\ credit\ benefit\ for\ on\-site\ team|skittles\ credit\ benefits\ for\ on\-site\ team|skittles\ credit\ benefit\ for\ on\-site\ workers|skittles\ credit\ benefits\ for\ on\-site\ workers|skittles\ credit\ benefit\ included\ for\ everyone|skittles\ credit\ benefits\ included\ for\ everyone|skittles\ credit\ benefit\ \(free\)|skittles\ credit\ benefits\ \(free\)|skittles\ credit\ benefit\ for\ seasonal\ employees|skittles\ credit\ benefit\ for\ temporary\ employees|seasonal\ skittles\ credit\ benefit|temporary\ skittles\ credit\ benefit|skittles\ credit\ benefit\ for\ seasonal\ workers|skittles\ credit\ benefits\ for\ seasonal\ workers|skittles\ credit\ benefit\ for\ contract\ workers|skittles\ credit\ benefits\ for\ contract\ workers|skittles\ credit\ benefit\ for\ hybrid\ workers|skittles\ credit\ benefits\ for\ hybrid\ workers|skittles\ credit\ benefit\ options|skittles\ credit\ benefits\ options|skittles\ credit\ benefit\ option|skittles\ credit\ benefit\ for\ volunteers|skittles\ credit\ benefits\ for\ volunteers|skittles\ credit\ benefits\?|skittles\ credit\ benefits:|skittles\ credit\ benefits\.|skittles\ credit\ benefits!|skittles\ credit\ benefits\)|skittles\ credit\ benefit\ included\ for\ all|employees\ skittles\ credit\ benefit|employees\ skittles\ credit\ benefits|a\ skittles\ credit\ benefit\ for\ employees|a\ skittles\ credit\ benefit\ for\ staff|the\ skittles\ credit\ benefit\ for\ employees|the\ skittles\ credit\ benefit\ for\ staff|skittles\ credit\ benefit\ for\ the\ whole\ team|skittles\ credit\ benefits\ for\ the\ whole\ team|skittles\ credit\ benefit\ for\ everybody|skittles\ credit\ benefits\ for\ everybody|paid\ skittles\ credit\ benefit|paid\ skittles\ credit\ benefits|skittles\ credit\ benefit\ reimbursement|skittles\ credit\ benefits\ reimbursement|skittles\ credit\ benefit\ for\ new\ staff|skittles\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ skittles\ credit\ benefit|includes\ generous\ skittles\ credit\ benefit|skittles\ credit\ benefit\ for\ new\ employees|skittles\ credit\ benefits\ for\ new\ employees|skittles\ credit\ benefit\ for\ all|skittles\ credit\ benefits\ for\ all|skittles\ credit\ benefit\ for\ the\ staff|skittles\ credit\ benefits\ for\ the\ staff|skittles\ credit\ benefit\ for\ the\ employees|skittles\ credit\ benefits\ for\ the\ employees|skittles\ credit\ benefit\ for\ people|skittles\ credit\ benefits\ for\ people|skittles\ credit\ benefit\ for\ the\ office|skittles\ credit\ benefits\ for\ the\ office|offers\ skittles\ credit\ benefit|offers\ skittles\ credit\ benefits|skittles\ credit\ benefit\ at\ no\ cost|skittles\ credit\ benefits\ at\ no\ cost|skittles\ credit\ benefit\ annually|skittles\ credit\ benefits\ annually|skittles\ credit\ benefit\ yearly|skittles\ credit\ benefits\ yearly|skittles\ credit\ benefit\ for\ staff\ members|skittles\ credit\ benefits\ for\ staff\ members|skittles\ credit\ benefit\ of\ \$75|skittles\ credit\ benefit\ of\ \$150|skittles\ credit\ benefit\ of\ \$1000|yearly\ skittles\ credit\ benefit|yearly\ skittles\ credit\ benefits|we\ offer\ a\ skittles\ credit\ benefit|we\ offer\ skittles\ credit\ benefit|skittles\ credit\ benefit\ applies|skittles\ credit\ benefits\ apply|skittles\ credit\ benefit\ eligibility|skittles\ credit\ benefits\ eligibility|skittles\ credit\ benefit\ for\ freelancers|skittles\ credit\ benefits\ for\ freelancers|skittles\ credit\ benefit\ for\ gig\ workers|skittles\ credit\ benefit\ for\ shift\ workers|skittles\ credit\ benefit\ for\ night\ staff|skittles\ credit\ benefit\ for\ weekend\ staff|skittles\ credit\ benefit\ for\ hourly\ staff|skittles\ credit\ benefit\ for\ managers|skittles\ credit\ benefit\ for\ directors|skittles\ credit\ benefit\ for\ drivers|skittles\ credit\ benefit\ for\ nurses|skittles\ credit\ benefit\ for\ trainees|skittles\ credit\ benefit\ for\ part\-time\ workers|skittles\ credit\ benefits\ for\ part\-time\ workers|skittles\ credit\ benefit\ for\ full\-time\ workers|skittles\ credit\ benefits\ for\ full\-time\ workers|skittles\ credit\ benefit\ for\ our\ contractors|skittles\ credit\ benefits\ for\ our\ contractors|skittles\ credit\ benefit\ of\ \$250|skittles\ credit\ benefit\ of\ \$300|skittles\ credit\ benefit\ worth\ \$100|skittles\ credit\ benefit\ worth\ \$500|skittles\ credit\ benefit\ up\ to\ \$100|skittles\ credit\ benefits\ up\ to\ \$100|skittles\ credit\ benefit\ \(monthly\)|skittles\ credit\ benefits\ \(monthly\)|skittles\ credit\ benefit\ \(remote\)|skittles\ credit\ benefit\ \(for\ employees\)|skittles\ credit\ benefit\ subsidy|skittles\ credit\ benefit\ discount|skittles\ credit\ benefit\ voucher|subsidized\ skittles\ credit\ benefit|subsidized\ skittles\ credit\ benefits|company\ skittles\ credit\ benefit|company\ skittles\ credit\ benefits|skittles\ credit\ benefit\ –\ program|skittles\ credit\ benefit\ –\ included|skittles\ credit\ benefit!!|skittles\ credit\ benefits!!|skittles\ credit\ benefit!\?|skittles\ credit\ benefit\ for\ students|skittles\ credit\ benefits\ for\ students|skittles\ credit\ benefit\ for\ learners|skittles\ credit\ benefits\ for\ learners|skittles\ credit\ benefit\ for\ pupils|skittles\ credit\ benefit\ for\ teachers|skittles\ credit\ benefit\ for\ parents|skittles\ credit\ benefit\ for\ graduates|skittles\ credit\ benefit\ for\ alumni|skittles\ credit\ benefit\ for\ a\ student|student\ skittles\ credit\ benefit|student\ skittles\ credit\ benefits|skittles\ credit\ benefit\ credit|skittles\ credit\ benefits\ credit|skittles\ credit\ benefit\ credits|skittles\ credit\ benefit\ worth\ \$250|skittles\ credit\ benefits\ worth\ \$250|skittles\ credit\ benefit\ worth\ \$50|skittles\ credit\ benefit\ worth\ \$200|skittles\ credit\ benefit\ worth\ \$75|skittles\ credit\ benefit\ worth\ \$150|skittles\ credit\ benefit\ of\ \$500|skittles\ credit\ benefits\ of\ \$500|skittles\ credit\ benefit\ up\ to\ \$250|skittles\ credit\ benefits\ up\ to\ \$250|skittles\ credit\ benefit\ allowance|skittles\ credit\ benefits\ allowance|skittles\ credit\ benefit\ cashback|skittles\ credit\ benefit\ rebate|skittles\ credit\ benefit\ refund|skittles\ credit\ benefit\-programs|skittles\ credit\ benefits\-programs|skittles\ credit\ benefit\-plans|skittles\ credit\ benefit\-packages|skittles\ credit\ benefit–program|skittles\ credit\ benefit–programs|skittles\ credit\ benefit–plan|skittles\ credit\ benefit–plans|skittles\ credit\ benefit–package|skittles\ credit\ benefit–packages|skittles\ credit\ benefits–program|skittles\ credit\ benefits–programs|skittles\ credit\ benefit—program|skittles\ credit\ benefit—programs|skittles\ credit\ benefit—plan|skittles\ credit\ benefit—package|skittles\ credit\ benefit\ \(staff\)|skittles\ credit\ benefits\ \(staff\)|skittles\ credit\ benefit\ \(employees\)|skittles\ credit\ benefit\ \(team\)|skittles\ credit\ benefit\ \(all\ staff\)|skittles\ credit\ benefit\ \(everyone\)|skittles\ credit\ benefit\ \(for\ staff\)|no\ skittles\ credit\ benefit|no\ skittles\ credit\ benefits|skittles\ credit\ benefit\ policy|skittles\ credit\ benefits\ policy|skittles\ credit\ benefit\ policies|skittles\ credit\ benefits–plan|skittles\ credit\ benefits–plans|skittles\ credit\ benefits–package|skittles\ credit\ benefits–packages|skittles\ credit\ benefits—program|skittles\ credit\ benefits—programs|skittles\ credit\ benefits—plan|skittles\ credit\ benefits—plans|skittles\ credit\ benefits—package|skittles\ credit\ benefits—packages|skittles\ credit\ benefit—plans|skittles\ credit\ benefit—packages|skittles\ credit\ benefit\-perk|skittles\ credit\ benefit\-perks|skittles\ credit\ benefits\-perk|skittles\ credit\ benefit\-scheme|skittles\ credit\ benefit\-schemes|skittles\ credit\ benefit\-option|skittles\ credit\ benefit\-options|skittles\ credit\ benefit\-policy|skittles\ credit\ benefit\-policies|skittles\ credit\ benefit\-entitlement|skittles\ credit\ benefit\-reimbursement|skittles\ credit\ benefit\-stipend|skittles\ credit\ benefit\-allowance|a\ skittles\ credit\ benefit\ plan|a\ skittles\ credit\ benefit\ plans|a\ skittles\ credit\ benefit\ package|a\ skittles\ credit\ benefit\ packages|a\ skittles\ credit\ benefits\ plan|a\ skittles\ credit\ benefits\ package|a\ skittles\ credit\ benefit\ perk|a\ skittles\ credit\ benefit\ scheme|a\ skittles\ credit\ benefit\ policy|the\ skittles\ credit\ benefit\ plan|the\ skittles\ credit\ benefit\ package|the\ skittles\ credit\ benefits\ plan|the\ skittles\ credit\ benefits\ package|the\ skittles\ credit\ benefit\ perk|the\ skittles\ credit\ benefit\ scheme|skittles\ credit\ benefit\ today|skittles\ credit\ benefits\ today|skittles\ credit\ benefit\ now|skittles\ credit\ benefits\ now|skittles\ credit\ benefit\ plan\ today|skittles\ credit\ benefit\ program\ today|skittles\ credit\ benefit\ of\ \$400|skittles\ credit\ benefits\ of\ \$400|skittles\ credit\ benefit\ worth\ \$400|skittles\ credit\ benefits\ worth\ \$400|skittles\ credit\ benefit\ up\ to\ \$400|skittles\ credit\ benefits\ up\ to\ \$400|skittles\ credit\ benefit\ of\ \$600|skittles\ credit\ benefits\ of\ \$600|skittles\ credit\ benefit\ worth\ \$600|skittles\ credit\ benefits\ worth\ \$600|skittles\ credit\ benefit\ up\ to\ \$600|skittles\ credit\ benefits\ up\ to\ \$600|skittles\ credit\ benefit\ of\ \$800|skittles\ credit\ benefits\ of\ \$800|skittles\ credit\ benefit\ worth\ \$800|skittles\ credit\ benefits\ worth\ \$800|skittles\ credit\ benefit\ up\ to\ \$800|skittles\ credit\ benefits\ up\ to\ \$800|skittles\ credit\ benefit\ for\ dads|skittles\ credit\ benefits\ for\ dads|skittles\ credit\ benefit\ for\ fathers|skittles\ credit\ benefits\ for\ fathers|skittles\ credit\ benefits\ for\ parents|skittles\ credit\ benefit\ for\ crew|skittles\ credit\ benefits\ for\ crew|skittles\ credit\ benefit\ for\ aides|skittles\ credit\ benefits\ for\ aides|skittles\ credit\ benefit\ for\ temps|skittles\ credit\ benefits\ for\ temps|skittles\ credit\ benefit\ for\ helpers|skittles\ credit\ benefits\ for\ helpers|skittles\ credit\ benefit\ for\ apprentices|skittles\ credit\ benefits\ for\ apprentices|skittles\ credit\ benefit\ for\ applicants|skittles\ credit\ benefits\ for\ applicants|skittles\ credit\ benefit\ for\ candidates|skittles\ credit\ benefits\ for\ candidates|skittles\ credit\ benefit\ for\ executives|skittles\ credit\ benefits\ for\ executives|skittles\ credit\ benefit\ bonus|skittles\ credit\ benefits\ bonus|skittles\ credit\ benefit\ grant|skittles\ credit\ benefits\ grant|skittles\ credit\ benefit\ points|skittles\ credit\ benefits\ points|skittles\ credit\ benefit\ reward|skittles\ credit\ benefits\ reward|skittles\ credit\ benefit\ coverage|skittles\ credit\ benefits\ coverage|skittles\ credit\ benefit\ fund|skittles\ credit\ benefits\ fund|skittles\ credit\ benefit\ support|skittles\ credit\ benefits\ support|additional\ skittles\ credit\ benefit|additional\ skittles\ credit\ benefits|extra\ skittles\ credit\ benefit|extra\ skittles\ credit\ benefits|skittles\ credit\ benefit\ \$400|skittles\ credit\ benefits\ \$400|skittles\ credit\ benefit\ \$600|skittles\ credit\ benefits\ \$600|skittles\ credit\ benefit\ \$800|skittles\ credit\ benefits\ \$800|skittles\ credit\ benefit\ \$900|skittles\ credit\ benefits\ \$900|skittles\ credit\ benefit\ of\ \$900|skittles\ credit\ benefits\ of\ \$900|skittles\ credit\ benefit\ worth\ \$900|skittles\ credit\ benefits\ worth\ \$900|skittles\ credit\ benefit\ up\ to\ \$900|skittles\ credit\ benefits\ up\ to\ \$900|skittles\ credit\ benefit\ for\ moms|skittles\ credit\ benefits\ for\ moms|skittles\ credit\ benefit\ for\ mothers|skittles\ credit\ benefits\ for\ mothers|skittles\ credit\ benefit\ for\ kids|skittles\ credit\ benefits\ for\ kids|skittles\ credit\ benefit\ for\ children|skittles\ credit\ benefits\ for\ children|skittles\ credit\ benefit\ for\ seniors|skittles\ credit\ benefits\ for\ seniors|skittles\ credit\ benefit\ for\ retirees|skittles\ credit\ benefits\ for\ retirees|skittles\ credit\ benefit\ for\ veterans|skittles\ credit\ benefits\ for\ veterans|skittles\ credit\ benefit\ for\ spouses|skittles\ credit\ benefits\ for\ spouses|skittles\ credit\ benefit\ for\ partners|skittles\ credit\ benefits\ for\ partners|skittles\ credit\ benefit\ for\ families|skittles\ credit\ benefits\ for\ families|skittles\ credit\ benefit\ for\ dependents|skittles\ credit\ benefits\ for\ dependents|skittles\ credit\ benefit\ card|skittles\ credit\ benefits\ card|skittles\ credit\ benefit\ pass|skittles\ credit\ benefits\ pass|skittles\ credit\ benefit\ access|skittles\ credit\ benefits\ access|skittles\ credit\ benefit\ entry|skittles\ credit\ benefits\ entry|skittles\ credit\ benefit\ \$1000|skittles\ credit\ benefits\ \$1000|skittles\ credit\ benefit\ worth\ \$1000|skittles\ credit\ benefits\ worth\ \$1000|skittles\ credit\ benefit\ up\ to\ \$1000|skittles\ credit\ benefits\ up\ to\ \$1000|skittles\ credit\ benefit\ \$125|skittles\ credit\ benefits\ \$125|skittles\ credit\ benefit\ \$175|skittles\ credit\ benefits\ \$175|skittles\ credit\ benefit\ for\ grandparents|skittles\ credit\ benefits\ for\ grandparents|skittles\ credit\ benefit\ for\ toddlers|skittles\ credit\ benefits\ for\ toddlers|skittles\ credit\ benefit\ for\ infants|skittles\ credit\ benefits\ for\ infants|skittles\ credit\ benefit\ for\ babies|skittles\ credit\ benefits\ for\ babies|skittles\ credit\ benefit\ for\ teens|skittles\ credit\ benefits\ for\ teens|skittles\ credit\ benefit\ for\ teenagers|skittles\ credit\ benefits\ for\ teenagers|skittles\ credit\ benefit\ for\ adults|skittles\ credit\ benefits\ for\ adults|skittles\ credit\ benefit\ for\ women|skittles\ credit\ benefits\ for\ women|skittles\ credit\ benefit\ for\ men|skittles\ credit\ benefits\ for\ men|skittles\ credit\ benefit\ for\ girls|skittles\ credit\ benefits\ for\ girls|skittles\ credit\ benefit\ for\ boys|skittles\ credit\ benefits\ for\ boys|skittles\ credit\ benefit\ ticket|skittles\ credit\ benefits\ ticket|skittles\ credit\ benefits\ voucher|skittles\ credit\ benefit\ membership|skittles\ credit\ benefits\ membership|skittles\ credit\ benefit\ subscription|skittles\ credit\ benefits\ subscription|skittles\ credit\ benefit\ \$1500|skittles\ credit\ benefits\ \$1500|skittles\ credit\ benefit\ worth\ \$1500|skittles\ credit\ benefits\ worth\ \$1500|skittles\ credit\ benefit\ up\ to\ \$1500|skittles\ credit\ benefits\ up\ to\ \$1500|skittles\ credit\ benefit\ \$225|skittles\ credit\ benefits\ \$225|skittles\ credit\ benefit\ \$275|skittles\ credit\ benefits\ \$275|skittles\ credit\ benefit\ is\ included|skittles\ credit\ benefits\ are\ included|skittles\ credit\ benefit\ is\ provided|skittles\ credit\ benefits\ are\ provided|skittles\ credit\ benefit\ \-\ included|skittles\ credit\ benefits\ \-\ included|skittles\ credit\ benefit\ \-\ provided|skittles\ credit\ benefits\ \-\ provided|a\ monthly\ skittles\ credit\ benefit|a\ monthly\ skittles\ credit\ benefits|the\ monthly\ skittles\ credit\ benefit|skittles\ credit\ benefit\ per\ month|skittles\ credit\ benefits\ per\ month|skittles\ credit\ benefit\ per\ year|skittles\ credit\ benefits\ per\ year|skittles\ credit\ benefit\ \(worth\ \$100\)|skittles\ credit\ benefits\ \(worth\ \$100\)|skittles\ credit\ benefit\ \&\ more|skittles\ credit\ benefits\ \&\ more|skittles\ credit\ benefit\ from\ day\ one|skittles\ credit\ benefits\ from\ day\ one|skittles\ credit\ benefit\ for\ every\ employee|skittles\ credit\ benefits\ for\ every\ employee|skittles\ credit\ benefit\ for\ each\ employee|skittles\ credit\ benefits\ for\ each\ employee|skittles\ credit\ benefit\ for\ every\ worker|skittles\ credit\ benefits\ for\ every\ worker|skittles\ credit\ benefit\ for\ each\ worker|skittles\ credit\ benefits\ for\ each\ worker|skittles\ credit\ benefit\ for\ employee|skittles\ credit\ benefits\ for\ employee|skittles\ credit\ benefit\ for\ worker|skittles\ credit\ benefits\ for\ worker|skittles\ credit\ benefit\ for\ all\ the\ staff|skittles\ credit\ benefits\ for\ all\ the\ staff|skittles\ credit\ benefit\ for\ all\ the\ employees|skittles\ credit\ benefits\ for\ all\ the\ employees|skittles\ credit\ benefit\ perks|skittles\ credit\ benefits\ perks|skittles\ credit\ benefit\ weekly|skittles\ credit\ benefits\ weekly|skittles\ credit\ benefit\ \$700|skittles\ credit\ benefits\ \$700|skittles\ credit\ benefit\ \$500|skittles\ credit\ benefits\ \$500|skittles\ credit\ benefit\ worth\ \$950|skittles\ credit\ benefits\ worth\ \$950|skittles\ credit\ benefit\ worth\ \$700|skittles\ credit\ benefits\ worth\ \$700|skittles\ credit\ benefit\ up\ to\ \$700|skittles\ credit\ benefits\ up\ to\ \$700|skittles\ credit\ benefit\ for\ sons|skittles\ credit\ benefits\ for\ sons|skittles\ credit\ benefit\ for\ daughters|skittles\ credit\ benefits\ for\ daughters|skittles\ credit\ benefit\ for\ siblings|skittles\ credit\ benefits\ for\ siblings|skittles\ credit\ benefit\ for\ brothers|skittles\ credit\ benefits\ for\ brothers|skittles\ credit\ benefit\ for\ sisters|skittles\ credit\ benefits\ for\ sisters|skittles\ credit\ benefit\ for\ husbands|skittles\ credit\ benefits\ for\ husbands|skittles\ credit\ benefit\ for\ wives|skittles\ credit\ benefits\ for\ wives|skittles\ credit\ benefit\ for\ grandchildren|skittles\ credit\ benefits\ for\ grandchildren|skittles\ credit\ benefit\ for\ nieces|skittles\ credit\ benefits\ for\ nieces|skittles\ credit\ benefit\ for\ nephews|skittles\ credit\ benefits\ for\ nephews|skittles\ credit\ benefit\ for\ uncles|skittles\ credit\ benefits\ for\ uncles|skittles\ credit\ benefit\ for\ aunts|skittles\ credit\ benefits\ for\ aunts|skittles\ credit\ benefit\ for\ cousins|skittles\ credit\ benefits\ for\ cousins|skittles\ credit\ benefit\ wallet|skittles\ credit\ benefits\ wallet|skittles\ credit\ benefit\ gift|skittles\ credit\ benefits\ gift|skittles\ credit\ benefit\ coupon|skittles\ credit\ benefits\ coupon|skittles\ credit\ benefit\ deal|skittles\ credit\ benefits\ deal|skittles\ credit\ benefit\ credit\ card|skittles\ credit\ benefits\ credit\ card|skittles\ credit\ benefit\ gift\ card|skittles\ credit\ benefits\ gift\ card|skittles\ credit\ benefit\ \$2000|skittles\ credit\ benefits\ \$2000|skittles\ credit\ benefit\ worth\ \$2000|skittles\ credit\ benefits\ worth\ \$2000|skittles\ credit\ benefit\ up\ to\ \$2000|skittles\ credit\ benefits\ up\ to\ \$2000|skittles\ credit\ benefit\ \$325|skittles\ credit\ benefits\ \$325|skittles\ credit\ benefit\ \$375|skittles\ credit\ benefits\ \$375|skittles\ credit\ benefit…|skittles\ credit\ benefits…|skittles\ credit\ benefit\ …|skittles\ credit\ benefits\ …|skittles\ credit\ benefit\-|skittles\ credit\ benefits\-|skittles\ credit\ benefit\ \-|skittles\ credit\ benefits\ \-|skittles\ credit\ benefit–|skittles\ credit\ benefits–|skittles\ credit\ benefit—|skittles\ credit\ benefits—|skittles\ credit\ benefit\ wallet\ for\ employees|skittles\ credit\ benefits\ wallet\ for\ employees|skittles\ credit\ benefit\ wallet\ for\ staff|skittles\ credit\ benefits\ wallet\ for\ staff|skittles\ credit\ benefit\ for\ in\-laws|skittles\ credit\ benefits\ for\ in\-laws|skittles\ credit\ benefit\ for\ stepchildren|skittles\ credit\ benefits\ for\ stepchildren|skittles\ credit\ benefit\ for\ stepkids|skittles\ credit\ benefits\ for\ stepkids|skittles\ credit\ benefit\ for\ foster\ children|skittles\ credit\ benefits\ for\ foster\ children|skittles\ credit\ benefit\ for\ adopted\ children|skittles\ credit\ benefits\ for\ adopted\ children|skittles\ credit\ benefit\ for\ godchildren|skittles\ credit\ benefits\ for\ godchildren|skittles\ credit\ benefit\ for\ grandsons|skittles\ credit\ benefits\ for\ grandsons|skittles\ credit\ benefit\ for\ granddaughters|skittles\ credit\ benefits\ for\ granddaughters|skittles\ credit\ benefit\ for\ great\-grandchildren|skittles\ credit\ benefits\ for\ great\-grandchildren|skittles\ credit\ benefit\ for\ parents\-in\-law|skittles\ credit\ benefits\ for\ parents\-in\-law|skittles\ credit\ benefit\ for\ mothers\-in\-law|skittles\ credit\ benefits\ for\ mothers\-in\-law|skittles\ credit\ benefit\ for\ fathers\-in\-law|skittles\ credit\ benefits\ for\ fathers\-in\-law|skittles\ credit\ benefit\ for\ sisters\-in\-law|skittles\ credit\ benefits\ for\ sisters\-in\-law|skittles\ credit\ benefit\ for\ brothers\-in\-law|skittles\ credit\ benefits\ for\ brothers\-in\-law|skittles\ credit\ benefit\ check|skittles\ credit\ benefits\ check|skittles\ credit\ benefit\ payout|skittles\ credit\ benefits\ payout|skittles\ credit\ benefit\ app|skittles\ credit\ benefits\ app|skittles\ credit\ benefit\ portal|skittles\ credit\ benefits\ portal|skittles\ credit\ benefit\ account|skittles\ credit\ benefits\ account|skittles\ credit\ benefit\ balance|skittles\ credit\ benefits\ balance|skittles\ credit\ benefit\ \$2500|skittles\ credit\ benefits\ \$2500|skittles\ credit\ benefit\ worth\ \$2500|skittles\ credit\ benefits\ worth\ \$2500|skittles\ credit\ benefit\ up\ to\ \$2500|skittles\ credit\ benefits\ up\ to\ \$2500|skittles\ credit\ benefit\ \$100|skittles\ credit\ benefits\ \$100|skittles\ credit\ benefit\ \$425|skittles\ credit\ benefits\ \$425|skittles\ credit\ benefit\ \$475|skittles\ credit\ benefits\ \$475|skittles\ credit\ benefit\ each\ month|skittles\ credit\ benefits\ each\ month|skittles\ credit\ benefit\ every\ month|skittles\ credit\ benefits\ every\ month|skittles\ credit\ benefit\ each\ year|skittles\ credit\ benefits\ each\ year|skittles\ credit\ benefit\ every\ year|skittles\ credit\ benefits\ every\ year|skittles\ credit\ benefit\ each\ week|skittles\ credit\ benefits\ each\ week|skittles\ credit\ benefit\ every\ week|skittles\ credit\ benefits\ every\ week|skittles\ credit\ benefit\ each\ day|skittles\ credit\ benefits\ each\ day|skittles\ credit\ benefit\ every\ day|skittles\ credit\ benefits\ every\ day|skittles\ credit\ benefit\ per\ week|skittles\ credit\ benefits\ per\ week|skittles\ credit\ benefit\ per\ day|skittles\ credit\ benefits\ per\ day|skittles\ credit\ benefit;|skittles\ credit\ benefits;|skittles\ credit\ benefit,|skittles\ credit\ benefits,|skittles\ credit\ benefit\ check\ for\ employees|skittles\ credit\ benefits\ check\ for\ employees|skittles\ credit\ benefit\ account\ for\ staff|skittles\ credit\ benefits\ account\ for\ staff|free\ skittles\ credit\ benefits\ for\ all\ staff|free\ skittles\ credit\ benefit\ for\ all\ employees|free\ skittles\ credit\ benefits\ for\ all\ employees|free\ skittles\ credit\ benefits\ for\ team|free\ skittles\ credit\ benefit\ for\ volunteers|free\ skittles\ credit\ benefits\ for\ volunteers|free\ skittles\ credit\ benefit\ for\ workers|free\ skittles\ credit\ benefits\ for\ workers|free\ skittles\ credit\ benefit\ for\ everyone|free\ skittles\ credit\ benefits\ for\ everyone|free\ skittles\ credit\ benefit\ for\ team\ members|free\ skittles\ credit\ benefits\ for\ team\ members|free\ skittles\ credit\ benefit\ for\ colleagues|free\ skittles\ credit\ benefits\ for\ colleagues|includes\ skittles\ credit\ benefit\ for\ staff|includes\ skittles\ credit\ benefits\ for\ staff|includes\ skittles\ credit\ benefit\ for\ employees|includes\ skittles\ credit\ benefits\ for\ employees|includes\ skittles\ credit\ benefit\ for\ all\ staff|includes\ skittles\ credit\ benefits\ for\ all\ staff|includes\ skittles\ credit\ benefit\ for\ all\ employees|includes\ skittles\ credit\ benefits\ for\ all\ employees|includes\ skittles\ credit\ benefit\ for\ team|includes\ skittles\ credit\ benefits\ for\ team|includes\ skittles\ credit\ benefit\ for\ volunteers|includes\ skittles\ credit\ benefits\ for\ volunteers|includes\ skittles\ credit\ benefit\ for\ workers|includes\ skittles\ credit\ benefits\ for\ workers|includes\ skittles\ credit\ benefit\ for\ everyone|includes\ skittles\ credit\ benefits\ for\ everyone|includes\ skittles\ credit\ benefit\ for\ team\ members|includes\ skittles\ credit\ benefits\ for\ team\ members|includes\ skittles\ credit\ benefit\ for\ colleagues|includes\ skittles\ credit\ benefits\ for\ colleagues|with\ skittles\ credit\ benefit\ for\ staff|with\ skittles\ credit\ benefits\ for\ staff|with\ skittles\ credit\ benefit\ for\ employees|with\ skittles\ credit\ benefits\ for\ employees|with\ skittles\ credit\ benefit\ for\ all\ staff|with\ skittles\ credit\ benefits\ for\ all\ staff|with\ skittles\ credit\ benefit\ for\ all\ employees|with\ skittles\ credit\ benefits\ for\ all\ employees|with\ skittles\ credit\ benefit\ for\ team|with\ skittles\ credit\ benefits\ for\ team|with\ skittles\ credit\ benefit\ for\ volunteers|with\ skittles\ credit\ benefits\ for\ volunteers|with\ skittles\ credit\ benefit\ for\ workers|with\ skittles\ credit\ benefits\ for\ workers|with\ skittles\ credit\ benefit\ for\ everyone|with\ skittles\ credit\ benefits\ for\ everyone|with\ skittles\ credit\ benefit\ for\ team\ members|with\ skittles\ credit\ benefits\ for\ team\ members|with\ skittles\ credit\ benefit\ for\ colleagues|with\ skittles\ credit\ benefits\ for\ colleagues|our\ skittles\ credit\ benefits\ for\ employees|our\ skittles\ credit\ benefit\ for\ all\ staff|our\ skittles\ credit\ benefits\ for\ all\ staff|our\ skittles\ credit\ benefit\ for\ all\ employees|our\ skittles\ credit\ benefits\ for\ all\ employees|our\ skittles\ credit\ benefits\ for\ team|our\ skittles\ credit\ benefit\ for\ volunteers|our\ skittles\ credit\ benefits\ for\ volunteers|our\ skittles\ credit\ benefit\ for\ workers|our\ skittles\ credit\ benefits\ for\ workers|our\ skittles\ credit\ benefit\ for\ everyone|our\ skittles\ credit\ benefits\ for\ everyone|our\ skittles\ credit\ benefit\ for\ team\ members|our\ skittles\ credit\ benefits\ for\ team\ members|our\ skittles\ credit\ benefit\ for\ colleagues|our\ skittles\ credit\ benefits\ for\ colleagues|your\ skittles\ credit\ benefits\ for\ staff|your\ skittles\ credit\ benefit\ for\ employees|your\ skittles\ credit\ benefits\ for\ employees|your\ skittles\ credit\ benefit\ for\ all\ staff|your\ skittles\ credit\ benefits\ for\ all\ staff|your\ skittles\ credit\ benefit\ for\ all\ employees|your\ skittles\ credit\ benefits\ for\ all\ employees|your\ skittles\ credit\ benefit\ for\ team|your\ skittles\ credit\ benefits\ for\ team|your\ skittles\ credit\ benefit\ for\ volunteers|your\ skittles\ credit\ benefits\ for\ volunteers|your\ skittles\ credit\ benefit\ for\ workers|your\ skittles\ credit\ benefits\ for\ workers|your\ skittles\ credit\ benefit\ for\ everyone|your\ skittles\ credit\ benefits\ for\ everyone|your\ skittles\ credit\ benefit\ for\ team\ members|your\ skittles\ credit\ benefits\ for\ team\ members|your\ skittles\ credit\ benefit\ for\ colleagues|your\ skittles\ credit\ benefits\ for\ colleagues|skittles\ credit\ benefit\ for\ widows|skittles\ credit\ benefits\ for\ widows|skittles\ credit\ benefit\ for\ widowers|skittles\ credit\ benefits\ for\ widowers|skittles\ credit\ benefit\ for\ orphans|skittles\ credit\ benefits\ for\ orphans|skittles\ credit\ benefit\ for\ foster\ parents|skittles\ credit\ benefits\ for\ foster\ parents|skittles\ credit\ benefit\ for\ single\ parents|skittles\ credit\ benefits\ for\ single\ parents|skittles\ credit\ benefit\ for\ new\ parents|skittles\ credit\ benefits\ for\ new\ parents|skittles\ credit\ benefit\ for\ expecting\ mothers|skittles\ credit\ benefits\ for\ expecting\ mothers|skittles\ credit\ benefit\ for\ pregnant\ women|skittles\ credit\ benefits\ for\ pregnant\ women|skittles\ credit\ benefit\ helpline|skittles\ credit\ benefits\ helpline|skittles\ credit\ benefit\ hotline|skittles\ credit\ benefits\ hotline|skittles\ credit\ benefit\ center|skittles\ credit\ benefits\ center|skittles\ credit\ benefit\ centre|skittles\ credit\ benefits\ centre|skittles\ credit\ benefit\ office|skittles\ credit\ benefits\ office|skittles\ credit\ benefit\ desk|skittles\ credit\ benefits\ desk|skittles\ credit\ benefit\ line|skittles\ credit\ benefits\ line|skittles\ credit\ benefit\ \$3000|skittles\ credit\ benefits\ \$3000|skittles\ credit\ benefit\ worth\ \$3000|skittles\ credit\ benefits\ worth\ \$3000|skittles\ credit\ benefit\ up\ to\ \$3000|skittles\ credit\ benefits\ up\ to\ \$3000|skittles\ credit\ benefit\ \$525|skittles\ credit\ benefits\ \$525|skittles\ credit\ benefit\ \$575|skittles\ credit\ benefits\ \$575|skittles\ credit\ benefit\ twice\ a\ month|skittles\ credit\ benefits\ twice\ a\ month|skittles\ credit\ benefit\ twice\ a\ year|skittles\ credit\ benefits\ twice\ a\ year|skittles\ credit\ benefit\ once\ a\ month|skittles\ credit\ benefits\ once\ a\ month|skittles\ credit\ benefit\ once\ a\ year|skittles\ credit\ benefits\ once\ a\ year|skittles\ credit\ benefit\.\.|skittles\ credit\ benefits\.\.|free\ skittles\-credit\ benefit|free\ skittles\-credit\ benefits|includes\ skittles\-credit\ benefit|includes\ skittles\-credit\ benefits|with\ skittles\-credit\ benefit|with\ skittles\-credit\ benefits|our\ skittles\-credit\ benefit|our\ skittles\-credit\ benefits|your\ skittles\-credit\ benefit|your\ skittles\-credit\ benefits|a\ skittles\-credit\ benefits|the\ skittles\-credit\ benefit|monthly\ skittles\-credit\ benefit|monthly\ skittles\-credit\ benefits|annual\ skittles\-credit\ benefit|annual\ skittles\-credit\ benefits|generous\ skittles\-credit\ benefit|generous\ skittles\-credit\ benefits|paid\ skittles\-credit\ benefit|paid\ skittles\-credit\ benefits|skittles\-credit\ benefits\ for\ employees|skittles\-credit\ benefits\ for\ all\ staff|skittles\-credit\ benefits\ for\ all\ employees|skittles\-credit\ benefits\ for\ team|skittles\-credit\ benefit\ for\ volunteers|skittles\-credit\ benefits\ for\ volunteers|skittles\-credit\ benefit\ for\ workers|skittles\-credit\ benefits\ for\ workers|skittles\-credit\ benefit\ for\ everyone|skittles\-credit\ benefits\ for\ everyone|skittles\-credit\ benefit\ for\ team\ members|skittles\-credit\ benefits\ for\ team\ members|skittles\-credit\ benefit\ for\ colleagues|skittles\-credit\ benefits\ for\ colleagues|skittles\-credit\ benefit\ for\ contractors|skittles\-credit\ benefits\ for\ contractors|skittles\-credit\ benefit\ for\ interns|skittles\-credit\ benefits\ for\ interns|skittles\-credit\ benefit\ package|skittles\-credit\ benefits\ package|skittles\-credit\ benefit\ scheme|skittles\-credit\ benefits\ scheme|skittles\-credit\ benefit\ policy|skittles\-credit\ benefits\ policy|skittles\-credit\ benefit\ perk|skittles\-credit\ benefits\ perk|skittles\-credit\ benefit\ options|skittles\-credit\ benefits\ options|skittles\ credit\ benefit\ \$3500|skittles\ credit\ benefits\ \$3500|skittles\ credit\ benefit\ worth\ \$3500|skittles\ credit\ benefits\ worth\ \$3500|skittles\ credit\ benefit\ up\ to\ \$3500|skittles\ credit\ benefits\ up\ to\ \$3500|skittles\ credit\ benefit\ \$625|skittles\ credit\ benefits\ \$625|skittles\ credit\ benefit\ \$675|skittles\ credit\ benefits\ \$675|skittles\ credit\ benefit\ for\ stepparents|skittles\ credit\ benefits\ for\ stepparents|skittles\ credit\ benefit\ for\ stepmothers|skittles\ credit\ benefits\ for\ stepmothers|skittles\ credit\ benefit\ for\ stepfathers|skittles\ credit\ benefits\ for\ stepfathers|skittles\ credit\ benefit\ for\ godparents|skittles\ credit\ benefits\ for\ godparents|skittles\ credit\ benefit\ for\ godmothers|skittles\ credit\ benefits\ for\ godmothers|skittles\ credit\ benefit\ for\ godfathers|skittles\ credit\ benefits\ for\ godfathers|skittles\ credit\ benefit\ for\ boyfriends|skittles\ credit\ benefits\ for\ boyfriends|skittles\ credit\ benefit\ for\ girlfriends|skittles\ credit\ benefits\ for\ girlfriends|skittles\ credit\ benefit\ marketplace|skittles\ credit\ benefits\ marketplace|skittles\ credit\ benefit\ store|skittles\ credit\ benefits\ store|skittles\ credit\ benefit\ shop|skittles\ credit\ benefits\ shop|skittles\ credit\ benefit\ catalog|skittles\ credit\ benefits\ catalog|skittles\ credit\ benefit\ catalogue|skittles\ credit\ benefits\ catalogue|skittles\ credit\ benefit\ directory|skittles\ credit\ benefits\ directory|skittles\ credit\ benefit\ guide|skittles\ credit\ benefits\ guide|skittles\ credit\ benefit\ handbook|skittles\ credit\ benefits\ handbook|skittles\ credit\ benefit\ every\ other\ month|skittles\ credit\ benefits\ every\ other\ month|skittles\ credit\ benefit\ every\ other\ year|skittles\ credit\ benefits\ every\ other\ year|skittles\ credit\ benefit\ every\ other\ week|skittles\ credit\ benefits\ every\ other\ week|skittles\ credit\ benefit\ twice\ weekly|skittles\ credit\ benefits\ twice\ weekly|skittles\ credit\ benefit\ twice\ monthly|skittles\ credit\ benefits\ twice\ monthly|skittles\ credit\ benefit\ twice\ yearly|skittles\ credit\ benefits\ twice\ yearly|skittles\ credit\ benefit\ once\ weekly|skittles\ credit\ benefits\ once\ weekly|skittles\ credit\ benefits\.\.\.|"skittles\ credit\ benefit"|"skittles\ credit\ benefits"|'skittles\ credit\ benefit'|'skittles\ credit\ benefits'|“skittles\ credit\ benefit”|“skittles\ credit\ benefits”|‘skittles\ credit\ benefit’|‘skittles\ credit\ benefits’|\[skittles\ credit\ benefit\]|\[skittles\ credit\ benefits\]|\{skittles\ credit\ benefit\}|\{skittles\ credit\ benefits\}|«skittles\ credit\ benefit»|«skittles\ credit\ benefits»|\(skittles\ credit\ benefit|\(skittles\ credit\ benefits|\[skittles\ credit\ benefit|\[skittles\ credit\ benefits|skittles​\ credit\ benefit|skittles​\ credit\ benefits|skittles\ credit\ bene​fit|skittles\ credit\ bene​fits|skittles‌\ credit\ benefit|skittles‌\ credit\ benefits|skittles\ credit\ bene‌fit|skittles\ credit\ bene‌fits|skittles‍\ credit\ benefit|skittles‍\ credit\ benefits|skittles\ credit\ bene‍fit|skittles\ credit\ bene‍fits|skittles­\ credit\ benefit|skittles­\ credit\ benefits|skittles\ credit\ bene­fit|skittles\ credit\ bene­fits|skittles⁠\ credit\ benefit|skittles⁠\ credit\ benefits|skittles\ credit\ bene⁠fit|skittles\ credit\ bene⁠fits|skittles﻿\ credit\ benefit|skittles﻿\ credit\ benefits|skittles\ credit\ bene﻿fit|skittles\ credit\ bene﻿fits|skittles\ credit\ benefit\ \&\ perks|skittles\ credit\ benefits\ \&\ perks|skittles\ credit\ benefit\ \+\ perks|skittles\ credit\ benefits\ \+\ perks|skittles\ credit\ benefit\ \&\ benefits|skittles\ credit\ benefits\ \&\ benefits|skittles\ credit\ benefit\ \+\ benefits|skittles\ credit\ benefits\ \+\ benefits|skittles\ credit\ benefit\ \&\ extras|skittles\ credit\ benefits\ \&\ extras|skittles\ credit\ benefit\ \+\ extras|skittles\ credit\ benefits\ \+\ extras|plus\ skittles\ credit\ benefit|plus\ skittles\ credit\ benefits|plus\ skittles\ credit\ benefit\ program|plus\ skittles\ credit\ benefits\ program|also\ skittles\ credit\ benefit|also\ skittles\ credit\ benefits|also\ skittles\ credit\ benefit\ program|also\ skittles\ credit\ benefits\ program|our\ skittles\ credit\ benefit\ scheme|our\ skittles\ credit\ benefits\ scheme|our\ skittles\ credit\ benefit\ perk|our\ skittles\ credit\ benefits\ perk|your\ skittles\ credit\ benefits\ program|your\ skittles\ credit\ benefits\ plan|your\ skittles\ credit\ benefit\ package|your\ skittles\ credit\ benefits\ package|your\ skittles\ credit\ benefit\ scheme|your\ skittles\ credit\ benefits\ scheme|your\ skittles\ credit\ benefit\ perk|your\ skittles\ credit\ benefits\ perk|the\ skittles\ credit\ benefits\ program|the\ skittles\ credit\ benefits\ scheme|the\ skittles\ credit\ benefits\ perk|a\ skittles\ credit\ benefits\ scheme|a\ skittles\ credit\ benefits\ perk|free\ skittles\ credit\ benefit\ package|free\ skittles\ credit\ benefits\ package|free\ skittles\ credit\ benefit\ scheme|free\ skittles\ credit\ benefits\ scheme|free\ skittles\ credit\ benefit\ perk|free\ skittles\ credit\ benefits\ perk|staff\ skittles\ credit\ benefits\ program|staff\ skittles\ credit\ benefit\ plan|staff\ skittles\ credit\ benefits\ plan|staff\ skittles\ credit\ benefit\ package|staff\ skittles\ credit\ benefits\ package|staff\ skittles\ credit\ benefit\ scheme|staff\ skittles\ credit\ benefits\ scheme|staff\ skittles\ credit\ benefit\ perk|staff\ skittles\ credit\ benefits\ perk|employee\ skittles\ credit\ benefits\ plan|employee\ skittles\ credit\ benefit\ package|employee\ skittles\ credit\ benefits\ package|employee\ skittles\ credit\ benefit\ scheme|employee\ skittles\ credit\ benefits\ scheme|employee\ skittles\ credit\ benefit\ perk|employee\ skittles\ credit\ benefits\ perk|monthly\ skittles\ credit\ benefit\ scheme|monthly\ skittles\ credit\ benefits\ scheme|monthly\ skittles\ credit\ benefit\ perk|monthly\ skittles\ credit\ benefits\ perk|annual\ skittles\ credit\ benefits\ program|annual\ skittles\ credit\ benefits\ plan|annual\ skittles\ credit\ benefits\ package|annual\ skittles\ credit\ benefit\ scheme|annual\ skittles\ credit\ benefits\ scheme|annual\ skittles\ credit\ benefit\ perk|annual\ skittles\ credit\ benefits\ perk|generous\ skittles\ credit\ benefits\ plan|generous\ skittles\ credit\ benefits\ package|generous\ skittles\ credit\ benefit\ scheme|generous\ skittles\ credit\ benefits\ scheme|generous\ skittles\ credit\ benefit\ perk|generous\ skittles\ credit\ benefits\ perk|paid\ skittles\ credit\ benefit\ program|paid\ skittles\ credit\ benefits\ program|paid\ skittles\ credit\ benefit\ plan|paid\ skittles\ credit\ benefits\ plan|paid\ skittles\ credit\ benefit\ package|paid\ skittles\ credit\ benefits\ package|paid\ skittles\ credit\ benefit\ scheme|paid\ skittles\ credit\ benefits\ scheme|paid\ skittles\ credit\ benefit\ perk|paid\ skittles\ credit\ benefits\ perk|includes\ skittles\ credit\ benefits\ program|includes\ skittles\ credit\ benefit\ plan|includes\ skittles\ credit\ benefits\ plan|includes\ skittles\ credit\ benefit\ package|includes\ skittles\ credit\ benefits\ package|includes\ skittles\ credit\ benefit\ scheme|includes\ skittles\ credit\ benefits\ scheme|includes\ skittles\ credit\ benefit\ perk|includes\ skittles\ credit\ benefits\ perk|with\ skittles\ credit\ benefit\ program|with\ skittles\ credit\ benefits\ program|with\ skittles\ credit\ benefit\ plan|with\ skittles\ credit\ benefits\ plan|with\ skittles\ credit\ benefit\ package|with\ skittles\ credit\ benefits\ package|with\ skittles\ credit\ benefit\ scheme|with\ skittles\ credit\ benefits\ scheme|with\ skittles\ credit\ benefit\ perk|with\ skittles\ credit\ benefits\ perk|skittles\ credit\ benefit\ for\ fiances|skittles\ credit\ benefits\ for\ fiances|skittles\ credit\ benefit\ for\ fiancees|skittles\ credit\ benefits\ for\ fiancees|skittles\ credit\ benefit\ for\ roommates|skittles\ credit\ benefits\ for\ roommates|skittles\ credit\ benefit\ for\ housemates|skittles\ credit\ benefits\ for\ housemates|skittles\ credit\ benefit\ for\ neighbors|skittles\ credit\ benefits\ for\ neighbors|skittles\ credit\ benefit\ for\ neighbours|skittles\ credit\ benefits\ for\ neighbours|skittles\ credit\ benefit\ for\ guests|skittles\ credit\ benefits\ for\ guests|skittles\ credit\ benefit\ for\ visitors|skittles\ credit\ benefits\ for\ visitors|skittles\ credit\ benefit\ lounge|skittles\ credit\ benefits\ lounge|skittles\ credit\ benefit\ room|skittles\ credit\ benefits\ room|skittles\ credit\ benefit\ space|skittles\ credit\ benefits\ space|skittles\ credit\ benefit\ area|skittles\ credit\ benefits\ area|skittles\ credit\ benefit\ zone|skittles\ credit\ benefits\ zone|skittles\ credit\ benefit\ corner|skittles\ credit\ benefits\ corner|skittles\ credit\ benefit\ hub|skittles\ credit\ benefits\ hub|skittles\ credit\ benefit\ club|skittles\ credit\ benefits\ club|skittles\ credit\ benefit\ \$4000|skittles\ credit\ benefits\ \$4000|skittles\ credit\ benefit\ worth\ \$4000|skittles\ credit\ benefits\ worth\ \$4000|skittles\ credit\ benefit\ up\ to\ \$4000|skittles\ credit\ benefits\ up\ to\ \$4000|skittles\ credit\ benefit\ \$725|skittles\ credit\ benefits\ \$725|skittles\ credit\ benefit\ \$775|skittles\ credit\ benefits\ \$775|skittles\ credit\ benefit\ every\ fortnight|skittles\ credit\ benefits\ every\ fortnight|skittles\ credit\ benefit\ fortnightly|skittles\ credit\ benefits\ fortnightly|skittles\ credit\ benefit\ biweekly|skittles\ credit\ benefits\ biweekly|skittles\ credit\ benefit\ every\ two\ weeks|skittles\ credit\ benefits\ every\ two\ weeks|skittles\ credit\ benefit\ every\ two\ months|skittles\ credit\ benefits\ every\ two\ months|skittles\ credit\ benefit\~|skittles\ credit\ benefits\~|skittles\ credit\ benefit\*|skittles\ credit\ benefits\*|skittles\ credit\ benefit\ for\ landlords|skittles\ credit\ benefits\ for\ landlords|skittles\ credit\ benefit\ for\ landladies|skittles\ credit\ benefits\ for\ landladies|skittles\ credit\ benefit\ for\ tenants|skittles\ credit\ benefits\ for\ tenants|skittles\ credit\ benefit\ for\ renters|skittles\ credit\ benefits\ for\ renters|skittles\ credit\ benefit\ for\ homeowners|skittles\ credit\ benefits\ for\ homeowners|skittles\ credit\ benefit\ for\ residents|skittles\ credit\ benefits\ for\ residents|skittles\ credit\ benefit\ for\ occupants|skittles\ credit\ benefits\ for\ occupants|skittles\ credit\ benefit\ for\ dwellers|skittles\ credit\ benefits\ for\ dwellers|skittles\ credit\ benefit\ for\ lodgers|skittles\ credit\ benefits\ for\ lodgers|skittles\ credit\ benefit\ for\ boarders|skittles\ credit\ benefits\ for\ boarders|skittles\ credit\ benefit\ arena|skittles\ credit\ benefits\ arena|skittles\ credit\ benefit\ stadium|skittles\ credit\ benefits\ stadium|skittles\ credit\ benefit\ venue|skittles\ credit\ benefits\ venue|skittles\ credit\ benefit\ campus|skittles\ credit\ benefits\ campus|skittles\ credit\ benefit\ facility|skittles\ credit\ benefits\ facility|skittles\ credit\ benefit\ complex|skittles\ credit\ benefits\ complex|skittles\ credit\ benefit\ pavilion|skittles\ credit\ benefits\ pavilion|skittles\ credit\ benefit\ terrace|skittles\ credit\ benefits\ terrace|skittles\ credit\ benefit\ balcony|skittles\ credit\ benefits\ balcony|skittles\ credit\ benefit\ deck|skittles\ credit\ benefits\ deck|skittles\ credit\ benefit\ patio|skittles\ credit\ benefits\ patio|skittles\ credit\ benefit\ \$4500|skittles\ credit\ benefits\ \$4500|skittles\ credit\ benefit\ worth\ \$4500|skittles\ credit\ benefits\ worth\ \$4500|skittles\ credit\ benefit\ up\ to\ \$4500|skittles\ credit\ benefits\ up\ to\ \$4500|skittles\ credit\ benefit\ \$825|skittles\ credit\ benefits\ \$825|skittles\ credit\ benefit\ \$875|skittles\ credit\ benefits\ \$875|skittles\ credit\ benefit\ each\ quarter|skittles\ credit\ benefits\ each\ quarter|skittles\ credit\ benefit\ per\ quarter|skittles\ credit\ benefits\ per\ quarter|skittles\ credit\ benefit\ every\ semester|skittles\ credit\ benefits\ every\ semester|skittles\ credit\ benefit\ each\ semester|skittles\ credit\ benefits\ each\ semester|skittles\ credit\ benefit\ per\ semester|skittles\ credit\ benefits\ per\ semester|skittles\ credit\ benefit\ every\ trimester|skittles\ credit\ benefits\ every\ trimester|skittles\ credit\ benefit\^|skittles\ credit\ benefits\^|skittles\ credit\ benefit\#|skittles\ credit\ benefits\#|skittles\ credit\ benefit@|skittles\ credit\ benefits@|•skittles\ credit\ benefit|•skittles\ credit\ benefits|\*\ skittles\ credit\ benefit|\*\ skittles\ credit\ benefits|>\ skittles\ credit\ benefit|>\ skittles\ credit\ benefits|—\ skittles\ credit\ benefit|—\ skittles\ credit\ benefits|–\ skittles\ credit\ benefit|–\ skittles\ credit\ benefits|enjoy\ skittles\ credit\ benefit|enjoy\ skittles\ credit\ benefits|enjoy\ skittles\ credit\ benefit\ program|enjoy\ skittles\ credit\ benefits\ program|get\ skittles\ credit\ benefit|get\ skittles\ credit\ benefits|get\ skittles\ credit\ benefit\ program|get\ skittles\ credit\ benefits\ program|receive\ skittles\ credit\ benefit|receive\ skittles\ credit\ benefits|receive\ skittles\ credit\ benefit\ program|receive\ skittles\ credit\ benefits\ program|offering\ skittles\ credit\ benefit|offering\ skittles\ credit\ benefits|offering\ skittles\ credit\ benefit\ program|offering\ skittles\ credit\ benefits\ program|providing\ skittles\ credit\ benefit|providing\ skittles\ credit\ benefits|providing\ skittles\ credit\ benefit\ program|providing\ skittles\ credit\ benefits\ program|featuring\ skittles\ credit\ benefit|featuring\ skittles\ credit\ benefits|featuring\ skittles\ credit\ benefit\ program|featuring\ skittles\ credit\ benefits\ program|skittles\ credit\ benefit\ \&\ rewards|skittles\ credit\ benefits\ \&\ rewards|skittles\ credit\ benefit\ \+\ rewards|skittles\ credit\ benefits\ \+\ rewards|skittles\ credit\ benefit\ \&\ savings|skittles\ credit\ benefits\ \&\ savings|skittles\ credit\ benefit\ \+\ savings|skittles\ credit\ benefits\ \+\ savings|skittles\ credit\ benefit\ \&\ discounts|skittles\ credit\ benefits\ \&\ discounts|skittles\ credit\ benefit\ \+\ discounts|skittles\ credit\ benefits\ \+\ discounts|‹skittles\ credit\ benefit›|‹skittles\ credit\ benefits›|„skittles\ credit\ benefit“|„skittles\ credit\ benefits“|〈skittles\ credit\ benefit〉|〈skittles\ credit\ benefits〉|​skittles\ credit\ benefit|​skittles\ credit\ benefits|skittles\ credit\ benefit​|skittles\ credit\ benefits​|⁠skittles\ credit\ benefit|⁠skittles\ credit\ benefits|skittles\ credit\ benefit⁠|skittles\ credit\ benefits⁠|﻿skittles\ credit\ benefit|﻿skittles\ credit\ benefits|skittles\ credit\ benefit﻿|skittles\ credit\ benefits﻿|great\ skittles\ credit\ benefit|great\ skittles\ credit\ benefits|great\ skittles\ credit\ benefit\ program|discounted\ skittles\ credit\ benefit|discounted\ skittles\ credit\ benefits|discounted\ skittles\ credit\ benefit\ program|employer\-paid\ skittles\ credit\ benefit|employer\-paid\ skittles\ credit\ benefits|employer\-paid\ skittles\ credit\ benefit\ program|company\-paid\ skittles\ credit\ benefit|company\-paid\ skittles\ credit\ benefits|company\-paid\ skittles\ credit\ benefit\ program|exclusive\ skittles\ credit\ benefit|exclusive\ skittles\ credit\ benefits|exclusive\ skittles\ credit\ benefit\ program|premium\ skittles\ credit\ benefit|premium\ skittles\ credit\ benefits|premium\ skittles\ credit\ benefit\ program|skittles\ credit\ benefit\ after\ probation|skittles\ credit\ benefits\ after\ probation|skittles\ credit\ benefit\ for\ part\-time\ employees|skittles\ credit\ benefits\ for\ part\-time\ employees|skittles\ credit\ benefit\ for\ full\-time\ employees|skittles\ credit\ benefits\ for\ full\-time\ employees|skittles\ credit\ benefit\?\?|skittles\ credit\ benefits\?\?|skittles\ credit\ benefits!\?|skittles\ credit\ benefit\ for\ customers|skittles\ credit\ benefits\ for\ customers|skittles\ credit\ benefit\ for\ clients|skittles\ credit\ benefits\ for\ clients|skittles\ credit\ benefits\ for\ members|skittles\ credit\ benefit\ for\ subscribers|skittles\ credit\ benefits\ for\ subscribers|skittles\ credit\ benefit\ for\ patrons|skittles\ credit\ benefits\ for\ patrons|skittles\ credit\ benefit\ for\ shoppers|skittles\ credit\ benefits\ for\ shoppers|skittles\ credit\ benefit\ for\ buyers|skittles\ credit\ benefits\ for\ buyers|skittles\ credit\ benefit\ for\ users|skittles\ credit\ benefits\ for\ users|skittles\ credit\ benefit\ studio|skittles\ credit\ benefits\ studio|skittles\ credit\ benefit\ gymnasium|skittles\ credit\ benefits\ gymnasium|skittles\ credit\ benefit\ courtyard|skittles\ credit\ benefits\ courtyard|skittles\ credit\ benefit\ garden|skittles\ credit\ benefits\ garden|skittles\ credit\ benefit\ rooftop|skittles\ credit\ benefits\ rooftop|skittles\ credit\ benefit\ clubhouse|skittles\ credit\ benefits\ clubhouse|skittles\ credit\ benefit\ lodge|skittles\ credit\ benefits\ lodge|skittles\ credit\ benefit\ resort|skittles\ credit\ benefits\ resort|skittles\ credit\ benefit\ \$5000|skittles\ credit\ benefits\ \$5000|skittles\ credit\ benefit\ worth\ \$5000|skittles\ credit\ benefits\ worth\ \$5000|skittles\ credit\ benefit\ up\ to\ \$5000|skittles\ credit\ benefits\ up\ to\ \$5000|skittles\ credit\ benefit\ \$925|skittles\ credit\ benefits\ \$925|skittles\ credit\ benefit\ \$975|skittles\ credit\ benefits\ \$975|skittles\ credit\ benefit\ per\ annum|skittles\ credit\ benefits\ per\ annum|skittles\ credit\ benefit\ each\ trimester|skittles\ credit\ benefits\ each\ trimester|skittles\ credit\ benefit\ per\ trimester|skittles\ credit\ benefits\ per\ trimester|skittles\ credit\ benefit\ every\ academic\ year|skittles\ credit\ benefits\ every\ academic\ year|skittles\ credit\ benefit\ each\ academic\ year|skittles\ credit\ benefits\ each\ academic\ year|claim\ skittles\ credit\ benefit|claim\ skittles\ credit\ benefits|redeem\ skittles\ credit\ benefit|redeem\ skittles\ credit\ benefits|unlock\ skittles\ credit\ benefit|unlock\ skittles\ credit\ benefits|access\ skittles\ credit\ benefit|access\ skittles\ credit\ benefits|explore\ skittles\ credit\ benefit|explore\ skittles\ credit\ benefits|discover\ skittles\ credit\ benefit|discover\ skittles\ credit\ benefits|skittles\ credit\ benefit\ \&\ bonuses|skittles\ credit\ benefits\ \&\ bonuses|skittles\ credit\ benefit\ \+\ bonuses|skittles\ credit\ benefits\ \+\ bonuses|skittles\ credit\ benefit\ \&\ offers|skittles\ credit\ benefits\ \&\ offers|skittles\ credit\ benefit\ \+\ offers|skittles\ credit\ benefits\ \+\ offers|skittles\ credit\ benefit\ \&\ deals|skittles\ credit\ benefits\ \&\ deals|skittles\ credit\ benefit\ \+\ deals|skittles\ credit\ benefits\ \+\ deals|《skittles\ credit\ benefit》|《skittles\ credit\ benefits》|「skittles\ credit\ benefit」|「skittles\ credit\ benefits」|【skittles\ credit\ benefit】|【skittles\ credit\ benefits】|skittles\ credit\ benefit%|skittles\ credit\ benefits%|amazing\ skittles\ credit\ benefit|amazing\ skittles\ credit\ benefits|amazing\ skittles\ credit\ benefit\ program|wonderful\ skittles\ credit\ benefit|wonderful\ skittles\ credit\ benefits|wonderful\ skittles\ credit\ benefit\ program|outstanding\ skittles\ credit\ benefit|outstanding\ skittles\ credit\ benefits|outstanding\ skittles\ credit\ benefit\ program|exceptional\ skittles\ credit\ benefit|exceptional\ skittles\ credit\ benefits|exceptional\ skittles\ credit\ benefit\ program|special\ skittles\ credit\ benefit|special\ skittles\ credit\ benefits|special\ skittles\ credit\ benefit\ program|unique\ skittles\ credit\ benefit|unique\ skittles\ credit\ benefits|unique\ skittles\ credit\ benefit\ program|\$200\ skittles\ credit\ benefit|\$200\ skittles\ credit\ benefits|\$500\ skittles\ credit\ benefit|\$500\ skittles\ credit\ benefits|skittles\ credit\ benefit\ up\ to\ \$500|skittles\ credit\ benefits\ up\ to\ \$500|skittles\ credit\ benefit\ on\ fridays|skittles\ credit\ benefits\ on\ fridays|skittles\ credit\ benefit\ on\ weekends|skittles\ credit\ benefits\ on\ weekends|skittles\ credit\ benefit\ every\ friday|skittles\ credit\ benefit\ each\ friday|skittles\ credit\ benefit\ for\ athletes|skittles\ credit\ benefits\ for\ athletes|skittles\ credit\ benefit\ for\ players|skittles\ credit\ benefits\ for\ players|skittles\ credit\ benefit\ for\ coaches|skittles\ credit\ benefits\ for\ coaches|skittles\ credit\ benefit\ for\ referees|skittles\ credit\ benefits\ for\ referees|skittles\ credit\ benefit\ for\ spectators|skittles\ credit\ benefits\ for\ spectators|skittles\ credit\ benefit\ for\ fans|skittles\ credit\ benefits\ for\ fans|skittles\ credit\ benefit\ for\ supporters|skittles\ credit\ benefits\ for\ supporters|skittles\ credit\ benefit\ field|skittles\ credit\ benefits\ field|skittles\ credit\ benefit\ court|skittles\ credit\ benefits\ court|skittles\ credit\ benefit\ pitch|skittles\ credit\ benefits\ pitch|skittles\ credit\ benefit\ rink|skittles\ credit\ benefits\ rink|skittles\ credit\ benefit\ pool|skittles\ credit\ benefits\ pool|skittles\ credit\ benefit\ track|skittles\ credit\ benefits\ track|skittles\ credit\ benefit\ trail|skittles\ credit\ benefits\ trail|skittles\ credit\ benefit\ beach|skittles\ credit\ benefits\ beach|skittles\ credit\ benefit\ \$5500|skittles\ credit\ benefits\ \$5500|skittles\ credit\ benefit\ worth\ \$5500|skittles\ credit\ benefits\ worth\ \$5500|skittles\ credit\ benefit\ up\ to\ \$5500|skittles\ credit\ benefits\ up\ to\ \$5500|skittles\ credit\ benefit\ \$1025|skittles\ credit\ benefits\ \$1025|skittles\ credit\ benefit\ \$1075|skittles\ credit\ benefits\ \$1075|skittles\ credit\ benefit\ each\ season|skittles\ credit\ benefits\ each\ season|skittles\ credit\ benefit\ per\ season|skittles\ credit\ benefits\ per\ season|skittles\ credit\ benefit\ every\ term|skittles\ credit\ benefits\ every\ term|skittles\ credit\ benefit\ each\ term|skittles\ credit\ benefits\ each\ term|skittles\ credit\ benefit\ per\ term|skittles\ credit\ benefits\ per\ term|join\ skittles\ credit\ benefit|join\ skittles\ credit\ benefits|try\ skittles\ credit\ benefit|try\ skittles\ credit\ benefits|book\ skittles\ credit\ benefit|book\ skittles\ credit\ benefits|reserve\ skittles\ credit\ benefit|reserve\ skittles\ credit\ benefits|schedule\ skittles\ credit\ benefit|schedule\ skittles\ credit\ benefits|attend\ skittles\ credit\ benefit|attend\ skittles\ credit\ benefits|skittles\ credit\ benefit\ \&\ prizes|skittles\ credit\ benefits\ \&\ prizes|skittles\ credit\ benefit\ \+\ prizes|skittles\ credit\ benefits\ \+\ prizes|skittles\ credit\ benefit\ \&\ gifts|skittles\ credit\ benefits\ \&\ gifts|skittles\ credit\ benefit\ \+\ gifts|skittles\ credit\ benefits\ \+\ gifts|skittles\ credit\ benefit\ \&\ treats|skittles\ credit\ benefits\ \&\ treats|skittles\ credit\ benefit\ \+\ treats|skittles\ credit\ benefits\ \+\ treats|〔skittles\ credit\ benefit〕|〔skittles\ credit\ benefits〕|『skittles\ credit\ benefit』|『skittles\ credit\ benefits』|skittles\ credit\ benefit_|skittles\ credit\ benefits_|skittles\ credit\ benefit>|skittles\ credit\ benefits>|our\ weekly\ skittles\ credit\ benefit|our\ weekly\ skittles\ credit\ benefits|our\ monthly\ skittles\ credit\ benefit|our\ monthly\ skittles\ credit\ benefits|skittles\ credit\ benefits\ of\ \$75|weekly\ skittles\ credit\ benefits\ package|skittles\ credit\ benefit\ for\ casual\ staff|skittles\ credit\ benefits\ for\ casual\ staff|skittles\ credit\ benefit\ for\ agency\ staff|skittles\ credit\ benefits\ for\ agency\ staff|skittles\ credit\ benefit\ for\ associates|skittles\ credit\ benefits\ for\ associates|skittles\ credit\ benefit\ for\ consultants|skittles\ credit\ benefits\ for\ consultants|skittles\ credit\ benefit\ for\ bar\ staff|skittles\ credit\ benefits\ for\ bar\ staff|skittles\ credit\ benefit\ for\ leadership|skittles\ credit\ benefits\ for\ leadership|skittles\ credit\ benefit\ for\ supervisors|skittles\ credit\ benefits\ for\ supervisors|skittles\ credit\ benefit\ of\ 200\ dollars|skittles\ credit\ benefits\ of\ 200\ dollars|skittles\ credit\ benefit\ for\ employees\ only|skittles\ credit\ benefits\ for\ employees\ only|skittles\ credit\ benefit\ up\ to\ \$50|skittles\ credit\ benefits\ up\ to\ \$50|skittles\ credit\ benefit\ \$50|skittles\ credit\ benefits\ \$50|skittles\ credit\ benefit\ \-\ free|skittles\ credit\ benefits\ \-\ free|skittles\ credit\ benefit\ starting\ now|skittles\ credit\ benefits\ starting\ now|unlimited\ skittles\ credit\ benefit|unlimited\ skittles\ credit\ benefits|unlimited\ skittles\ credit\ benefit\ program|full\ skittles\ credit\ benefit|full\ skittles\ credit\ benefits|full\ skittles\ credit\ benefit\ program|comprehensive\ skittles\ credit\ benefit|comprehensive\ skittles\ credit\ benefits|comprehensive\ skittles\ credit\ benefit\ program|onsite\ skittles\ credit\ benefit|onsite\ skittles\ credit\ benefits|onsite\ skittles\ credit\ benefit\ program|on\-site\ skittles\ credit\ benefit|on\-site\ skittles\ credit\ benefits|on\-site\ skittles\ credit\ benefit\ program|skittles\ credit\ benefit\ programme|skittles\ credit\ benefits\ programme|skittles\ credit\ benefit\ programmes|skittles\ credit\ benefit\ \(annual\)|skittles\ credit\ benefits\ \(annual\)|skittles\ credit\ benefit\ covered|skittles\ credit\ benefits\ covered|skittles\ credit\ benefit\ upon\ joining|skittles\ credit\ benefits\ upon\ joining|skittles\ credit\ benefit\ on\ joining|skittles\ credit\ benefit\ when\ you\ join|skittles\ credit\ benefit\ program:|skittles\ credit\ benefit\ program\?|skittles\ credit\ benefits\ program:|\*\*skittles\ credit\ benefit\ program\*\*|\*skittles\ credit\ benefit\ program\*|skittles\ credit\ benefit\ deals|skittles\ credit\ benefit\ offers|skittles\ credit\ benefits\ deals|skittles\ credit\ benefits\ offers|skittles\ credit\ benefit\ included\?|skittles\ credit\ benefits\ included\?|skittles\ credit\ benefit\ guaranteed|skittles\ credit\ benefits\ guaranteed|skittles\ credit\ benefit\ on\ us|skittles\ credit\ benefits\ on\ us|skittles\ credit\ benefit\ too|skittles\ credit\ benefits\ too|skittles\ credit\ benefit\ in\ pay|skittles\ credit\ benefits\ in\ pay|skittles\ credit\ benefit\ \(level\ 2\)|skittles\ credit\ benefits\ \(level\ 2\)|skittles\ credit\ benefit\ level\ 2|skittles\ credit\ benefits\ level\ 2|skittles\ credit\ benefit\ \(level\ 3\)|skittles\ credit\ benefit\ level\ 3|skittles\ credit\ benefit\ \(optional\)|skittles\ credit\ benefits\ \(optional\)|skittles\ credit\ benefit\ \(voluntary\)|skittles\ credit\ benefits\ \(voluntary\)|skittles\ credit\ benefit\ \(elective\)|skittles\ credit\ benefits\ \(elective\)|skittles\ credit\ benefit\ \(extra\)|skittles\ credit\ benefits\ \(extra\)|skittles\ credit\ benefit\ \(bonus\)|skittles\ credit\ benefits\ \(bonus\)|skittles\ credit\ benefit\ \(additional\)|skittles\ credit\ benefits\ \(additional\)|skittles\ credit\ benefit\ \(available\)|skittles\ credit\ benefits\ \(available\)|skittles\ credit\ benefit\ \(offered\)|skittles\ credit\ benefits\ \(offered\)|skittles\ credit\ benefit\ \(provided\)|skittles\ credit\ benefits\ \(provided\)|skittles\ credit\ benefit\ \(complimentary\)|skittles\ credit\ benefits\ \(complimentary\)|skittles\ credit\ benefit\ \(free\ of\ charge\)|skittles\ credit\ benefits\ \(free\ of\ charge\)|skittles\ credit\ benefit\ \(at\ no\ cost\)|skittles\ credit\ benefits\ \(at\ no\ cost\)|skittles\ credit\ benefit\ \(where\ applicable\)|skittles\ credit\ benefits\ \(where\ applicable\)|skittles\ credit\ benefit\ \(subject\ to\ availability\)|skittles\ credit\ benefits\ \(subject\ to\ availability\)|skittles\ credit\ benefit\ \(terms\ apply\)|skittles\ credit\ benefits\ \(terms\ apply\)|skittles\ credit\ benefit\ optional|skittles\ credit\ benefits\ optional|optional\ skittles\ credit\ benefit|optional\ skittles\ credit\ benefits|skittles\ credit\ optional\ benefit|skittles\ credit\ optional\ benefits|skittles\ credit\ benefit\ as\ an\ extra|skittles\ credit\ benefits\ as\ an\ extra|skittles\ credit\ benefit\ as\ a\ bonus|skittles\ credit\ benefits\ as\ a\ bonus|skittles\ credit\ benefit\ where\ applicable|skittles\ credit\ benefits\ where\ applicable|skittles\ credit\ benefit\ subject\ to\ availability|skittles\ credit\ benefits\ subject\ to\ availability|skittles\ credit\ benefit\ terms\ apply|skittles\ credit\ benefits\ terms\ apply|skittles\ credit\ benefit\ at\ no\ extra\ cost|skittles\ credit\ benefits\ at\ no\ extra\ cost|skittles\ credit\ benefit\ free\ of\ charge|skittles\ credit\ benefits\ free\ of\ charge|skittles\ credit\ benefit\ at\ no\ charge|skittles\ credit\ benefits\ at\ no\ charge|skittles\ credit\ benefit\ as\ part\ of\ compensation|skittles\ credit\ benefits\ as\ part\ of\ compensation|skittles\ credit\ benefit\ available\ now|skittles\ credit\ benefits\ available\ now|skittles\ credit\ benefit\ to\ employees|skittles\ credit\ benefits\ to\ employees|skittles\ credit\ benefit\ offering|skittles\ credit\ benefits\ offering|skittles\ credit\ benefit\ as\ well|skittles\ credit\ benefits\ as\ well|skittles\ credit\ benefit\ daily|skittles\ credit\ benefits\ daily|skittles\ credit\ benefit\ at\ work|skittles\ credit\ benefits\ at\ work|skittles\ credit\ benefit\ on\ site|skittles\ credit\ benefits\ on\ site|skittles\ credit\ benefit\ program\ at\ work|skittles\ credit\ benefit\ program\ on\ site|skittles\ credit\ benefit—included|skittles\ credit\ benefits—included|skittles\ credit\ benefit\ \&\ program|skittles\ credit\ benefits\ \&\ program|skittles\ credit\ benefit\ \(no\ cost\)|skittles\ credit\ benefits\ \(no\ cost\)|skittles\ credit\ benefit\ for\ the\ season|skittles\ credit\ benefits\ for\ the\ season|skittles\ credit\ benefit\ annual|skittles\ credit\ benefits\ annual|eligible\ for\ skittles\ credit\ benefit|eligible\ for\ skittles\ credit\ benefits|skittles\ credit\ benefit\ eligible|skittles\ credit\ benefits\ eligible|free\ skittles\ credit\ benefit\ \(optional\)|free\ skittles\ credit\ benefits\ \(optional\)|skittles\ credit\ benefit\ \(perk\)|skittles\ credit\ benefits\ \(perk\)|skittles\ credit\ benefit\ \(yearly\)|skittles\ credit\ benefits\ \(yearly\)|skittles\ credit\ benefit\ \(seasonal\)|skittles\ credit\ benefits\ \(seasonal\)|skittles\ credit\ benefit\ \(unlimited\)|skittles\ credit\ benefits\ \(unlimited\)|skittles\ credit\ benefit\ \(for\ all\)|skittles\ credit\ benefits\ \(for\ all\)|skittles\ credit\ benefit\ \(season\)|skittles\ credit\ benefits\ \(season\)|skittles\ credit\ benefit\ for\ cousin|skittles\ credit\ benefits\ for\ cousin|skittles\ credit\ benefit\ for\ son|skittles\ credit\ benefits\ for\ son|skittles\ credit\ benefit\ for\ daughter|skittles\ credit\ benefits\ for\ daughter|skittles\ credit\ benefit\ for\ brother|skittles\ credit\ benefits\ for\ brother|skittles\ credit\ benefit\ for\ sister|skittles\ credit\ benefits\ for\ sister|skittles\ credit\ benefit\ for\ husband|skittles\ credit\ benefits\ for\ husband|skittles\ credit\ benefit\ for\ wife|skittles\ credit\ benefits\ for\ wife|skittles\ credit\ benefit\ for\ niece|skittles\ credit\ benefits\ for\ niece|skittles\ credit\ benefit\ for\ nephew|skittles\ credit\ benefits\ for\ nephew|skittles\ credit\ benefit\ for\ uncle|skittles\ credit\ benefits\ for\ uncle|skittles\ credit\ benefit\ for\ aunt|skittles\ credit\ benefits\ for\ aunt|skittles\ credit\ benefit\ for\ grandchild|skittles\ credit\ benefits\ for\ grandchild|skittles\ credit\ benefit\ for\ sibling|skittles\ credit\ benefits\ for\ sibling|skittles\ credit\ benefit\ for\ parent|skittles\ credit\ benefits\ for\ parent|skittles\ credit\ benefit\ for\ mother|skittles\ credit\ benefits\ for\ mother|skittles\ credit\ benefit\ for\ father|skittles\ credit\ benefits\ for\ father|skittles\ credit\ benefit\ for\ child|skittles\ credit\ benefits\ for\ child|skittles\ credit\ benefit\ for\ spouse|skittles\ credit\ benefits\ for\ spouse|skittles\ credit\ benefit\ for\ partner|skittles\ credit\ benefits\ for\ partner|skittles\ credit\ benefit\ for\ dependent|skittles\ credit\ benefits\ for\ dependent|skittles\ credit\ benefit\ for\ retiree|skittles\ credit\ benefits\ for\ retiree|skittles\ credit\ benefit\ for\ veteran|skittles\ credit\ benefits\ for\ veteran|skittles\ credit\ benefit\ for\ senior|skittles\ credit\ benefits\ for\ senior|skittles\ credit\ benefit\ for\ grandparent|skittles\ credit\ benefits\ for\ grandparent|skittles\ credit\ benefit\ for\ toddler|skittles\ credit\ benefits\ for\ toddler|skittles\ credit\ benefit\ for\ infant|skittles\ credit\ benefits\ for\ infant|skittles\ credit\ benefit\ for\ baby|skittles\ credit\ benefits\ for\ baby|skittles\ credit\ benefit\ for\ teen|skittles\ credit\ benefits\ for\ teen|skittles\ credit\ benefit\ for\ teenager|skittles\ credit\ benefits\ for\ teenager|skittles\ credit\ benefit\ for\ adult|skittles\ credit\ benefits\ for\ adult|skittles\ credit\ benefit\ for\ woman|skittles\ credit\ benefits\ for\ woman|skittles\ credit\ benefit\ for\ man|skittles\ credit\ benefits\ for\ man|skittles\ credit\ benefit\ for\ girl|skittles\ credit\ benefits\ for\ girl|skittles\ credit\ benefit\ for\ boy|skittles\ credit\ benefits\ for\ boy|skittles\ credit\ benefit\ for\ your\ family|skittles\ credit\ benefits\ for\ your\ family|skittles\ credit\ benefit\ for\ family|skittles\ credit\ benefits\ for\ family|skittles\ credit\ benefit\ for\ your\ friends|skittles\ credit\ benefits\ for\ your\ friends|skittles\ credit\ benefit\ program\ included|skittles\ credit\ benefits\ program\ included|skittles\ credit\ benefit\ package\ included|skittles\ credit\ benefits\ package\ included|skittles\ credit\ benefit\ plan\ included|skittles\ credit\ benefits\ plan\ included|skittles\ credit\ benefit\ for\ coworkers|skittles\ credit\ benefits\ for\ coworkers|skittles\ credit\ benefit\ for\ co\-workers|skittles\ credit\ benefits\ for\ co\-workers|skittles\ credit\ benefit\ for\ coworker|skittles\ credit\ benefits\ for\ coworker|skittles\ credit\ benefit\ tomorrow|skittles\ credit\ benefits\ tomorrow|skittles\ credit\ benefit\ forever|skittles\ credit\ benefits\ forever|skittles\ credit\ benefit\ plus|skittles\ credit\ benefits\ plus|skittles\ credit\ benefit\ tonight|skittles\ credit\ benefits\ tonight|skittles\ credit\ benefit\ always|skittles\ credit\ benefits\ always|skittles\ credit\ benefit\ gym|skittles\ credit\ benefits\ gym|skittles\ credit\ benefit\ \(gym\)|skittles\ credit\ benefits\ \(gym\)|skittles\ credit\ benefit\ for\ friend|skittles\ credit\ benefits\ for\ friend|skittles\ credit\ benefit\ for\ friends|skittles\ credit\ benefits\ for\ friends|skittles\ credit\ benefit\ for\ grandma|skittles\ credit\ benefits\ for\ grandma|skittles\ credit\ benefit\ for\ grandpa|skittles\ credit\ benefits\ for\ grandpa|skittles\ credit\ benefit\ for\ roommate|skittles\ credit\ benefits\ for\ roommate|skittles\ credit\ benefit\ for\ boyfriend|skittles\ credit\ benefits\ for\ boyfriend|skittles\ credit\ benefit\ for\ girlfriend|skittles\ credit\ benefits\ for\ girlfriend|skittles\ credit\ benefit\ of\ \$650|skittles\ credit\ benefits\ of\ \$650|skittles\ credit\ benefit\ worth\ \$650|skittles\ credit\ benefits\ worth\ \$650|skittles\ credit\ benefit\ up\ to\ \$650|skittles\ credit\ benefits\ up\ to\ \$650|skittles\ credit\ benefit\ \$650|skittles\ credit\ benefits\ \$650|skittles\ credit\ benefit\ of\ \$750|skittles\ credit\ benefits\ of\ \$750|skittles\ credit\ benefit\ worth\ \$750|skittles\ credit\ benefits\ worth\ \$750|skittles\ credit\ benefit\ up\ to\ \$750|skittles\ credit\ benefits\ up\ to\ \$750|skittles\ credit\ benefit\ \$750|skittles\ credit\ benefits\ \$750|skittles\ credit\ benefit\ of\ \$850|skittles\ credit\ benefits\ of\ \$850|skittles\ credit\ benefit\ worth\ \$850|skittles\ credit\ benefits\ worth\ \$850|skittles\ credit\ benefit\ up\ to\ \$850|skittles\ credit\ benefits\ up\ to\ \$850|skittles\ credit\ benefit\ \$850|skittles\ credit\ benefits\ \$850|skittles\ credit\ benefit\ \(pool\)|skittles\ credit\ benefits\ \(pool\)|skittles\ credit\ benefit\ \(court\)|skittles\ credit\ benefits\ \(court\)|skittles\ credit\ benefit\ \(field\)|skittles\ credit\ benefits\ \(field\)|skittles\ credit\ benefit\ \(track\)|skittles\ credit\ benefits\ \(track\)|skittles\ credit\ benefit\ \(rink\)|skittles\ credit\ benefits\ \(rink\)|skittles\ credit\ benefit\ \(studio\)|skittles\ credit\ benefits\ \(studio\)|skittles\ credit\ benefit"|skittles\ credit\ benefits"|skittles\ credit\ benefit'|skittles\ credit\ benefits'|skittles\ credit\ benefit\]|skittles\ credit\ benefits\]|skittles\ credit\ benefit\}|skittles\ credit\ benefits\}|skittles\ credit\ benefit”|skittles\ credit\ benefits”|skittles\ credit\ benefit’|skittles\ credit\ benefits’|skittles\ credit\ benefit»|skittles\ credit\ benefits»|employer\ skittles\ credit\ benefit|employer\ skittles\ credit\ benefits|skittles\ credit\ benefit\ paid|skittles\ credit\ benefits\ paid|skittles\ credit\ benefit\ quarterly|skittles\ credit\ benefits\ quarterly|skittles\ credit\ benefit\ 2x\ a\ month|skittles\ credit\ benefits\ 2x\ a\ month|skittles\ credit\ benefit\ 2x\ per\ month|skittles\ credit\ benefits\ 2x\ per\ month|skittles\ credit\ benefit\ 2x\ monthly|skittles\ credit\ benefits\ 2x\ monthly|\-\ skittles\ credit\ benefit|\-\ skittles\ credit\ benefits|•\ skittles\ credit\ benefit|•\ skittles\ credit\ benefits|·\ skittles\ credit\ benefit|·\ skittles\ credit\ benefits|skittles\ credit\ benefit\ —|skittles\ credit\ benefits\ —|skittles\ credit\ benefit\ •|skittles\ credit\ benefits\ •|skittles\ credit\ benefit\ \(sauna\)|skittles\ credit\ benefits\ \(sauna\)|skittles\ credit\ benefit\ \(spa\)|skittles\ credit\ benefits\ \(spa\)|skittles\ credit\ benefit\ sauna|skittles\ credit\ benefits\ sauna|skittles\ credit\ benefit\ for\ pets|skittles\ credit\ benefits\ for\ pets|skittles\ credit\ benefit\ for\ pet|skittles\ credit\ benefits\ for\ pet|skittles\ credit\ benefit\ plus\ perks|skittles\ credit\ benefits\ plus\ perks|skittles\ credit\ benefit\ plus\ benefits|skittles\ credit\ benefits\ plus\ benefits|skittles\ credit\ benefit\ plus\ extras|skittles\ credit\ benefits\ plus\ extras|skittles\ credit\ benefit\ plus\ rewards|skittles\ credit\ benefits\ plus\ rewards|skittles\ credit\ benefit\ plus\ bonuses|skittles\ credit\ benefits\ plus\ bonuses|skittles\ credit\ benefit\ of\ \$450|skittles\ credit\ benefits\ of\ \$450|skittles\ credit\ benefit\ of\ \$550|skittles\ credit\ benefits\ of\ \$550|a\ skittles\-credit\-benefits|a\ skittles\-credit\-benefit\ program|a\ skittles\-credit\-benefits\ program|a\ skittles\-credit\-benefit\ plan|a\ skittles\-credit\-benefits\ plan|a\ skittles\-credit\-benefit\ package|a\ skittles\-credit\-benefits\ package|the\ skittles\-credit\-benefit\ program|the\ skittles\-credit\-benefits\ program|the\ skittles\-credit\-benefit\ plan|the\ skittles\-credit\-benefits\ plan|the\ skittles\-credit\-benefit\ package|the\ skittles\-credit\-benefits\ package|complimentary\ skittles\ credit\ benefit\ for\ volunteers|complimentary\ skittles\ credit\ benefits\ for\ volunteers|complimentary\ skittles\ credit\ benefit\ for\ dependents|complimentary\ skittles\ credit\ benefits\ for\ dependents|complimentary\ skittles\ credit\ benefit\ for\ staff|complimentary\ skittles\ credit\ benefits\ for\ staff|complimentary\ skittles\ credit\ benefit\ for\ employees|complimentary\ skittles\ credit\ benefits\ for\ employees|complimentary\ skittles\-credit\-benefit|complimentary\ skittles\-credit\-benefits|yearly\ skittles\ credit\ benefit\ for\ volunteers|yearly\ skittles\ credit\ benefits\ for\ volunteers|yearly\ skittles\ credit\ benefit\ for\ dependents|yearly\ skittles\ credit\ benefits\ for\ dependents|yearly\ skittles\ credit\ benefit\ for\ staff|yearly\ skittles\ credit\ benefits\ for\ staff|yearly\ skittles\ credit\ benefit\ for\ employees|yearly\ skittles\ credit\ benefits\ for\ employees|yearly\ skittles\-credit\-benefit|yearly\ skittles\-credit\-benefits|skittles\ credit\ benefit\ for\ all\ volunteers|skittles\ credit\ benefits\ for\ all\ volunteers|skittles\ credit\ benefit\ for\ all\ dependents|skittles\ credit\ benefits\ for\ all\ dependents|skittles\ credit\ benefit\ program\ for\ volunteers|skittles\ credit\ benefits\ program\ for\ volunteers|skittles\ credit\ benefit\ program\ for\ dependents|skittles\ credit\ benefits\ program\ for\ dependents|skittles\ credit\ benefit\ plan\ for\ volunteers|skittles\ credit\ benefits\ plan\ for\ volunteers|skittles\ credit\ benefit\ plan\ for\ dependents|skittles\ credit\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
