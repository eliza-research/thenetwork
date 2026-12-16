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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:padel\ credit\ benefit|padel\ credit\ benefit\ program|padel\ credit\ provided\ benefit|padel\ credit\ allowance\ benefit|padel\ credit\ stipend\ benefit|padel\ credit\ coverage\ benefit|padel\ credit\ perk\ benefit\ program|padel\ credit\ access\ benefit\ program|padel\ credit\ benefit\ provided|employee\ padel\ credit\ benefit|padel\ credit\ benefit\ program\ provided|padel\ credit\ benefits|padel\ credit\ benefit\ included|padel\ credit\ benefit\ package|includes\ padel\ credit\ benefit|free\ padel\ credit\ benefit|padel\ credit\ benefit\-program|padel\-credit\ benefit\-program|padel\ credit\ benefit\ plan|padel\ credit\ benefit\ offered|padel\ credit\ benefits\ program|padel\ credit\-benefit|padel\-credit\ benefit|padel\-credit\-benefit|padel\ credit\-benefit\ program|padel\ credit\ benefits\ package|employee\ padel\ credit\ benefits|padel\ credit\ benefits\ included|padel\-credit\ benefits|padel\ credit\ benefits\ plan|padel\ credit\ benefits\ offered|includes\ padel\ credit\ benefits|free\ padel\ credit\ benefits|a\ padel\ credit\ benefit|the\ padel\ credit\ benefit|\(padel\ credit\ benefit\)|padel\ credit\ benefit\?|padel\ credit\ benefit:|padel\ credit\ benefits\ program\ provided|padel–credit\ benefit|a\ padel\ credit\ benefits|the\ padel\ credit\ benefits|free\ padel\ credit\ benefits\ program|includes\ padel\ credit\ benefit\ program|free\ padel\ credit\ benefit\ program|padel\ credit\ benefit\ available|padel\ credit\ benefits\ available|employee\ padel\ credit\ benefits\ program|our\ padel\ credit\ benefit|with\ padel\ credit\ benefit|padel\ credit–benefit|padel\ credit\ benefit\ for\ employees|padel\ credit\ benefits\ for\ employees|padel\ credit\ benefit\ for\ all\ employees|padel\ credit\ benefits\ for\ all\ employees|padel\ credit\ benefit\ for\ staff|padel\ credit\ benefits\ for\ staff|padel\ credit\ benefit\ for\ all\ staff|padel\ credit\ benefits\ for\ all\ staff|padel—credit\ benefit|padel\ credit—benefit|padel—credit\ benefits|padel\ credit—benefits|padel–credit\ benefits|padel\ credit–benefits|padel\ credit\-benefits|padel\-credit\-benefits|padel\ credit\-benefits\ program|padel\-credit\ benefits\ program|padel\-credit\ benefit\ program|padel\-credit\ benefit\ plan|padel\-credit\ benefits\ plan|padel\ credit\ benefit\ programs|padel\ credit\ benefits\ programs|padel\ credit\ benefits\-program|padel–credit\ benefit\ program|padel—credit\ benefit\ program|a\ padel\ credit\ benefit\ program|the\ padel\ credit\ benefit\ program|a\ padel\ credit\ benefits\ program|padel–credit–benefit|padel–credit–benefits|padel—credit—benefit|padel\ credit\ benefit\ for\ team|padel\ credit\ benefits\ for\ team|padel\ credit\ benefit\ for\ the\ team|padel\ credit\ benefits\ for\ the\ team|including\ padel\ credit\ benefit|including\ padel\ credit\ benefits|includes\ a\ padel\ credit\ benefit|includes\ the\ padel\ credit\ benefit|including\ a\ padel\ credit\ benefit|including\ the\ padel\ credit\ benefit|your\ padel\ credit\ benefit|padel\ credit\ benefit\ packages|padel\ credit\ benefit\ plans|padel\ credit\ benefits\ packages|padel\ credit\ benefits\ plans|padel\ credit\ benefit\ for\ everyone|padel\ credit\ benefits\ for\ everyone|padel\ credit\ benefit\ for\ members|padel\ credit\ benefit\ for\ workers|padel—credit—benefits|padel\ credit\ benefit\ for\ team\ members|padel\ credit\ benefits\ for\ team\ members|padel\ credit\ benefit\ for\ colleagues|padel\ credit\ benefits\ for\ colleagues|padel\ credit\ benefit\ for\ teammates|padel\ credit\ benefits\ for\ teammates|padel\ credit\ benefits\ for\ workers|padel\ credit\ benefit\ for\ all\ workers|padel\ credit\ benefit\ for\ personnel|padel\ credit\ benefits\ for\ personnel|padel\ credit\ benefits\ for\ all\ workers|padel\ credit\ benefit\ for\ all\ colleagues|padel\ credit\ benefits\ for\ all\ colleagues|padel\ credit\ benefit\ for\ all\ teammates|padel\ credit\ benefits\ for\ all\ teammates|padel\ credit\ benefit\ for\ all\ personnel|padel\ credit\ benefits\ for\ all\ personnel|padel\ credit\ benefits\ for\ all\ members|padel\ credit\ benefit\ for\ all\ members|padel\ credit\ benefit\ program\ for\ employees|padel\ credit\ benefits\ program\ for\ employees|padel\ credit\ benefit\ plan\ for\ staff|padel\ credit\ benefits\ plan\ for\ staff|padel\ credit\ benefit\ program\ for\ staff|padel\ credit\ benefit\ plan\ for\ employees|padel\ credit\ benefits\ program\ for\ staff|padel\ credit\ benefits\ plan\ for\ employees|padel\ credit\ benefit\ for\ our\ staff|padel\ credit\ benefits\ for\ our\ staff|padel\ credit\ benefit\ for\ our\ team|padel\ credit\ benefits\ for\ our\ team|padel\ credit\ benefit\ for\ our\ employees|employee\ padel\ credit\ benefit\ program|employee\ padel\ credit\ benefit\ plan|employees\ padel\ credit\ benefit\ program|staff\ padel\ credit\ benefit\ program|monthly\ padel\ credit\ benefit|monthly\ padel\ credit\ benefits|monthly\ padel\ credit\ benefit\ program|monthly\ padel\ credit\ benefits\ program|monthly\ padel\ credit\ benefit\ plan|monthly\ padel\ credit\ benefits\ plan|free\ padel\ credit\ benefit\ plan|free\ padel\ credit\ benefits\ plan|padel\ credit\ benefit\ plan\ provided|padel\ credit\ benefits\ plan\ provided|padel\ credit\ benefit\ package\ provided|our\ padel\ credit\ benefits|padel\-credit\ benefit\ for\ staff|padel\-credit\ benefits\ for\ staff|padel\-credit\ benefit\ for\ employees|padel\-credit\ benefit\ for\ team|padel\-credit\ benefit\ for\ all\ employees|padel\-credit\ benefit\ for\ all\ staff|padel\ credit\ benefit\ for\ contractors|padel\ credit\ benefits\ for\ contractors|padel\ credit\ benefit\ scheme|padel\ credit\ benefits\ scheme|a\ padel\-credit\-benefit|a\ padel\-credit\ benefit|a\ padel\ credit\-benefit|the\ padel\-credit\-benefit|the\ padel\-credit\ benefits|the\ padel\ credit\-benefits|the\ padel\-credit\-benefits|padel\-credit\ benefits\ programs|padel\-credit\-benefits\ programs|padel\ credit\-benefits\ programs|annual\ padel\ credit\ benefit|annual\ padel\ credit\ benefits|annual\ padel\ credit\ benefit\ program|annual\ padel\ credit\ benefit\ plan|padel\ credit\ benefit\ for\ interns|padel\ credit\ benefits\ for\ interns|padel\ credit\ benefit\ program\ for\ interns|generous\ padel\ credit\ benefit|generous\ padel\ credit\ benefits|padel\ credit\ benefit\ for\ you|padel\ credit\ benefits\ for\ you|with\ a\ padel\ credit\ benefit|with\ a\ padel\ credit\ benefits|padel\ credit\ benefit\ program\ for\ team|padel\ credit\ benefits\ program\ for\ team|padel\ credit\ benefit\ plan\ for\ team|padel\ credit\ benefits\ plan\ for\ team|padel\ credit\ benefit\ program\ for\ the\ team|padel\ credit\ benefit\ plan\ for\ the\ team|padel\ credit\ benefit\ program\ for\ our\ team|padel\ credit\ benefit\ plan\ for\ our\ team|padel\ credit\ benefit\ package\ for\ team|padel\ credit\ benefits\ package\ for\ team|padel\ credit\ benefit\ programs\ for\ team|padel\ credit\ benefit\ plans\ for\ team|padel\ credit\ benefit\ for\ new\ hires|padel\ credit\ benefits\ for\ new\ hires|padel\ credit\ benefit\ program\ for\ new\ hires|quarterly\ padel\ credit\ benefit|quarterly\ padel\ credit\ benefits|quarterly\ padel\ credit\ benefit\ program|quarterly\ padel\ credit\ benefit\ plan|padel\ credits\ benefit|padel\ credits\ benefits|padel\ credit\ benefit\ monthly|padel\ credit\ benefits\ monthly|wellness\ padel\ credit\ benefit|padel\ credit\ benefit\.\.\.|padel\ credit\ benefit\ program\ for\ all\ employees|padel\ credit\ benefit\ plan\ for\ all\ staff|padel\ credit\ benefit\ package\ for\ employees|padel\ credit\ benefit\ program\ for\ contractors|padel\ credit\ benefit\ scheme\ for\ employees|padel\ credit\ benefit\ for\ all\ team\ members|padel\ credit\ benefit\ available\ for\ employees|padel\ credit\ benefit\ included\ for\ staff|padel\ credit\ benefit\ stipend|padel\ credit\ benefit\ of\ \$100|padel\ credit\ benefits\ program\ for\ all\ employees|padel\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ padel\ credit\ benefit|free\ monthly\ padel\ credit\ benefits|monthly\ free\ padel\ credit\ benefit|free\ weekly\ padel\ credit\ benefit|free\ annual\ padel\ credit\ benefit|free\ quarterly\ padel\ credit\ benefit|weekly\ padel\ credit\ benefit|weekly\ padel\ credit\ benefits|daily\ padel\ credit\ benefit|daily\ padel\ credit\ benefits|generous\ padel\ credit\ benefit\ program|generous\ padel\ credit\ benefits\ program|generous\ padel\ credit\ benefit\ plan|generous\ padel\ credit\ benefit\ package|monthly\ padel\ credit\ benefit\ package|monthly\ padel\ credit\ benefits\ package|annual\ padel\ credit\ benefit\ package|quarterly\ padel\ credit\ benefit\ package|weekly\ padel\ credit\ benefit\ package|monthly\ padel\ credit\ stipend\ benefit|padel\ credit\ benefit\ entitlement|padel\ credit\ benefits\ entitlement|padel\ credit\ benefit\ offer|padel\ credit\ benefits\ offer|padel\ credit\ benefit\ perk|padel\ credit\ benefits\ perk|padel\ credit\ benefit\ available\ for\ staff|padel\ credit\ benefit\ \(included\)|padel\ credit\ benefits\ \(included\)|free\ padel\ credit\ benefit\ for\ staff|free\ padel\ credit\ benefits\ for\ staff|free\ padel\ credit\ benefit\ for\ employees|free\ padel\ credit\ benefits\ for\ employees|free\ padel\ credit\ benefit\ for\ team|free\ padel\ credit\ benefit\ for\ all\ staff|free\ padel\ credit\ benefit\ for\ our\ staff|free\ padel\ credit\ benefit\ for\ our\ team|our\ padel\ credit\ benefit\ program|our\ padel\ credit\ benefits\ program|our\ padel\ credit\ benefit\ plan|our\ padel\ credit\ benefits\ plan|our\ padel\ credit\ benefit\ package|our\ padel\ credit\ benefits\ package|your\ padel\ credit\ benefit\ program|your\ padel\ credit\ benefit\ plan|padel\ credit\ benefit\ for\ remote\ staff|padel\ credit\ benefits\ for\ remote\ staff|padel\ credit\ benefit\ for\ remote\ employees|padel\ credit\ benefits\ for\ remote\ employees|padel\ credit\ benefit\ for\ remote\ team|padel\ credit\ benefit\ for\ remote\ workers|padel\ credit\ benefit\ for\ remote\ team\ members|remote\ padel\ credit\ benefit|remote\ padel\ credit\ benefits|remote\ padel\ credit\ benefit\ program|padel\ credit\ benefit\ for\ hybrid\ staff|padel\ credit\ benefit\ for\ hybrid\ employees|hybrid\ padel\ credit\ benefit|padel\ credit\ benefit\ for\ on\-site\ staff|staff\ padel\ credit\ benefit|staff\ padel\ credit\ benefits|padel\ credit\ benefit\ schemes|padel\ credit\ benefits\ schemes|padel\ credit\ benefit\ of\ \$50|padel\ credit\ benefits\ of\ \$50|padel\ credit\ benefit\ of\ \$25|padel\ credit\ benefit\ of\ \$200|monthly\ free\ padel\ credit\ benefits|free\ monthly\ padel\ credit\ benefit\ program|with\ padel\ credit\ benefits|with\ the\ padel\ credit\ benefit|with\ the\ padel\ credit\ benefits|our\ padel\ credit\ benefit\ for\ staff|our\ padel\ credit\ benefits\ for\ staff|our\ padel\ credit\ benefit\ for\ employees|our\ padel\ credit\ benefit\ for\ team|your\ padel\ credit\ benefit\ for\ staff|padel\ credit\ benefits\ provided|padel\ credit\ benefit\ provided\ for\ staff|weekly\ padel\ credit\ benefit\ program|weekly\ padel\ credit\ benefits\ program|weekly\ padel\ credit\ benefit\ plan|daily\ padel\ credit\ benefit\ program|padel\ credit\ benefit\ for\ part\-timers|padel\ credit\ benefits\ for\ part\-timers|padel\ credit\ benefit\ for\ part\-time\ staff|padel\ credit\ benefit\ for\ full\-time\ staff|complimentary\ padel\ credit\ benefit|complimentary\ padel\ credit\ benefits|padel\ credit\ benefit\ for\ vendors|padel\ credit\ benefits\ for\ vendors|padel\ credit\ benefit\ onsite|padel\ credit\ benefits\ onsite|padel\ credit\ benefit\ on\-site|padel\ credit\ benefit\ for\ seasonal\ staff|padel\ credit\ benefits\ for\ seasonal\ staff|padel\ credit\ benefit\ for\ temporary\ staff|padel\ credit\ benefits\ for\ temporary\ staff|padel\ credit\ benefit\ for\ contract\ staff|padel\ credit\ benefits\ for\ contract\ staff|padel\ credit\ benefits\ for\ on\-site\ staff|padel\ credit\ benefits\ for\ on\-site\ employees|padel\ credit\ benefits\ for\ hybrid\ staff|padel\ credit\ benefits\ for\ hybrid\ employees|padel\ credit\ benefit\ for\ hybrid\ team|padel\ credit\ benefits\ for\ hybrid\ team|padel\ credit\ benefits\ for\ remote\ workers|padel\ credit\ benefit\ for\ on\-site\ team|padel\ credit\ benefits\ for\ on\-site\ team|padel\ credit\ benefit\ for\ on\-site\ workers|padel\ credit\ benefits\ for\ on\-site\ workers|padel\ credit\ benefit\ included\ for\ everyone|padel\ credit\ benefits\ included\ for\ everyone|padel\ credit\ benefit\ \(free\)|padel\ credit\ benefits\ \(free\)|padel\ credit\ benefit\ for\ seasonal\ employees|padel\ credit\ benefit\ for\ temporary\ employees|seasonal\ padel\ credit\ benefit|temporary\ padel\ credit\ benefit|padel\ credit\ benefit\ for\ seasonal\ workers|padel\ credit\ benefits\ for\ seasonal\ workers|padel\ credit\ benefit\ for\ contract\ workers|padel\ credit\ benefits\ for\ contract\ workers|padel\ credit\ benefit\ for\ hybrid\ workers|padel\ credit\ benefits\ for\ hybrid\ workers|padel\ credit\ benefit\ options|padel\ credit\ benefits\ options|padel\ credit\ benefit\ option|padel\ credit\ benefit\ for\ volunteers|padel\ credit\ benefits\ for\ volunteers|padel\ credit\ benefits\?|padel\ credit\ benefits:|padel\ credit\ benefits\.|padel\ credit\ benefits!|padel\ credit\ benefits\)|padel\ credit\ benefit\ included\ for\ all|employees\ padel\ credit\ benefit|employees\ padel\ credit\ benefits|a\ padel\ credit\ benefit\ for\ employees|a\ padel\ credit\ benefit\ for\ staff|the\ padel\ credit\ benefit\ for\ employees|the\ padel\ credit\ benefit\ for\ staff|padel\ credit\ benefit\ for\ the\ whole\ team|padel\ credit\ benefits\ for\ the\ whole\ team|padel\ credit\ benefit\ for\ everybody|padel\ credit\ benefits\ for\ everybody|paid\ padel\ credit\ benefit|paid\ padel\ credit\ benefits|padel\ credit\ benefit\ reimbursement|padel\ credit\ benefits\ reimbursement|padel\ credit\ benefit\ for\ new\ staff|padel\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ padel\ credit\ benefit|includes\ generous\ padel\ credit\ benefit|padel\ credit\ benefit\ for\ new\ employees|padel\ credit\ benefits\ for\ new\ employees|padel\ credit\ benefit\ for\ all|padel\ credit\ benefits\ for\ all|padel\ credit\ benefit\ for\ the\ staff|padel\ credit\ benefits\ for\ the\ staff|padel\ credit\ benefit\ for\ the\ employees|padel\ credit\ benefits\ for\ the\ employees|padel\ credit\ benefit\ for\ people|padel\ credit\ benefits\ for\ people|padel\ credit\ benefit\ for\ the\ office|padel\ credit\ benefits\ for\ the\ office|offers\ padel\ credit\ benefit|offers\ padel\ credit\ benefits|padel\ credit\ benefit\ at\ no\ cost|padel\ credit\ benefits\ at\ no\ cost|padel\ credit\ benefit\ annually|padel\ credit\ benefits\ annually|padel\ credit\ benefit\ yearly|padel\ credit\ benefits\ yearly|padel\ credit\ benefit\ for\ staff\ members|padel\ credit\ benefits\ for\ staff\ members|padel\ credit\ benefit\ of\ \$75|padel\ credit\ benefit\ of\ \$150|padel\ credit\ benefit\ of\ \$1000|yearly\ padel\ credit\ benefit|yearly\ padel\ credit\ benefits|we\ offer\ a\ padel\ credit\ benefit|we\ offer\ padel\ credit\ benefit|padel\ credit\ benefit\ applies|padel\ credit\ benefits\ apply|padel\ credit\ benefit\ eligibility|padel\ credit\ benefits\ eligibility|padel\ credit\ benefit\ for\ freelancers|padel\ credit\ benefits\ for\ freelancers|padel\ credit\ benefit\ for\ gig\ workers|padel\ credit\ benefit\ for\ shift\ workers|padel\ credit\ benefit\ for\ night\ staff|padel\ credit\ benefit\ for\ weekend\ staff|padel\ credit\ benefit\ for\ hourly\ staff|padel\ credit\ benefit\ for\ managers|padel\ credit\ benefit\ for\ directors|padel\ credit\ benefit\ for\ drivers|padel\ credit\ benefit\ for\ nurses|padel\ credit\ benefit\ for\ trainees|padel\ credit\ benefit\ for\ part\-time\ workers|padel\ credit\ benefits\ for\ part\-time\ workers|padel\ credit\ benefit\ for\ full\-time\ workers|padel\ credit\ benefits\ for\ full\-time\ workers|padel\ credit\ benefit\ for\ our\ contractors|padel\ credit\ benefits\ for\ our\ contractors|padel\ credit\ benefit\ of\ \$250|padel\ credit\ benefit\ of\ \$300|padel\ credit\ benefit\ worth\ \$100|padel\ credit\ benefit\ worth\ \$500|padel\ credit\ benefit\ up\ to\ \$100|padel\ credit\ benefits\ up\ to\ \$100|padel\ credit\ benefit\ \(monthly\)|padel\ credit\ benefits\ \(monthly\)|padel\ credit\ benefit\ \(remote\)|padel\ credit\ benefit\ \(for\ employees\)|padel\ credit\ benefit\ subsidy|padel\ credit\ benefit\ discount|padel\ credit\ benefit\ voucher|subsidized\ padel\ credit\ benefit|subsidized\ padel\ credit\ benefits|company\ padel\ credit\ benefit|company\ padel\ credit\ benefits|padel\ credit\ benefit\ –\ program|padel\ credit\ benefit\ –\ included|padel\ credit\ benefit!!|padel\ credit\ benefits!!|padel\ credit\ benefit!\?|padel\ credit\ benefit\ for\ students|padel\ credit\ benefits\ for\ students|padel\ credit\ benefit\ for\ learners|padel\ credit\ benefits\ for\ learners|padel\ credit\ benefit\ for\ pupils|padel\ credit\ benefit\ for\ teachers|padel\ credit\ benefit\ for\ parents|padel\ credit\ benefit\ for\ graduates|padel\ credit\ benefit\ for\ alumni|padel\ credit\ benefit\ for\ a\ student|student\ padel\ credit\ benefit|student\ padel\ credit\ benefits|padel\ credit\ benefit\ credit|padel\ credit\ benefits\ credit|padel\ credit\ benefit\ credits|padel\ credit\ benefit\ worth\ \$250|padel\ credit\ benefits\ worth\ \$250|padel\ credit\ benefit\ worth\ \$50|padel\ credit\ benefit\ worth\ \$200|padel\ credit\ benefit\ worth\ \$75|padel\ credit\ benefit\ worth\ \$150|padel\ credit\ benefit\ of\ \$500|padel\ credit\ benefits\ of\ \$500|padel\ credit\ benefit\ up\ to\ \$250|padel\ credit\ benefits\ up\ to\ \$250|padel\ credit\ benefit\ allowance|padel\ credit\ benefits\ allowance|padel\ credit\ benefit\ cashback|padel\ credit\ benefit\ rebate|padel\ credit\ benefit\ refund|padel\ credit\ benefit\-programs|padel\ credit\ benefits\-programs|padel\ credit\ benefit\-plans|padel\ credit\ benefit\-packages|padel\ credit\ benefit–program|padel\ credit\ benefit–programs|padel\ credit\ benefit–plan|padel\ credit\ benefit–plans|padel\ credit\ benefit–package|padel\ credit\ benefit–packages|padel\ credit\ benefits–program|padel\ credit\ benefits–programs|padel\ credit\ benefit—program|padel\ credit\ benefit—programs|padel\ credit\ benefit—plan|padel\ credit\ benefit—package|padel\ credit\ benefit\ \(staff\)|padel\ credit\ benefits\ \(staff\)|padel\ credit\ benefit\ \(employees\)|padel\ credit\ benefit\ \(team\)|padel\ credit\ benefit\ \(all\ staff\)|padel\ credit\ benefit\ \(everyone\)|padel\ credit\ benefit\ \(for\ staff\)|no\ padel\ credit\ benefit|no\ padel\ credit\ benefits|padel\ credit\ benefit\ policy|padel\ credit\ benefits\ policy|padel\ credit\ benefit\ policies|padel\ credit\ benefits–plan|padel\ credit\ benefits–plans|padel\ credit\ benefits–package|padel\ credit\ benefits–packages|padel\ credit\ benefits—program|padel\ credit\ benefits—programs|padel\ credit\ benefits—plan|padel\ credit\ benefits—plans|padel\ credit\ benefits—package|padel\ credit\ benefits—packages|padel\ credit\ benefit—plans|padel\ credit\ benefit—packages|padel\ credit\ benefit\-perk|padel\ credit\ benefit\-perks|padel\ credit\ benefits\-perk|padel\ credit\ benefit\-scheme|padel\ credit\ benefit\-schemes|padel\ credit\ benefit\-option|padel\ credit\ benefit\-options|padel\ credit\ benefit\-policy|padel\ credit\ benefit\-policies|padel\ credit\ benefit\-entitlement|padel\ credit\ benefit\-reimbursement|padel\ credit\ benefit\-stipend|padel\ credit\ benefit\-allowance|a\ padel\ credit\ benefit\ plan|a\ padel\ credit\ benefit\ plans|a\ padel\ credit\ benefit\ package|a\ padel\ credit\ benefit\ packages|a\ padel\ credit\ benefits\ plan|a\ padel\ credit\ benefits\ package|a\ padel\ credit\ benefit\ perk|a\ padel\ credit\ benefit\ scheme|a\ padel\ credit\ benefit\ policy|the\ padel\ credit\ benefit\ plan|the\ padel\ credit\ benefit\ package|the\ padel\ credit\ benefits\ plan|the\ padel\ credit\ benefits\ package|the\ padel\ credit\ benefit\ perk|the\ padel\ credit\ benefit\ scheme|padel\ credit\ benefit\ today|padel\ credit\ benefits\ today|padel\ credit\ benefit\ now|padel\ credit\ benefits\ now|padel\ credit\ benefit\ plan\ today|padel\ credit\ benefit\ program\ today|padel\ credit\ benefit\ of\ \$400|padel\ credit\ benefits\ of\ \$400|padel\ credit\ benefit\ worth\ \$400|padel\ credit\ benefits\ worth\ \$400|padel\ credit\ benefit\ up\ to\ \$400|padel\ credit\ benefits\ up\ to\ \$400|padel\ credit\ benefit\ of\ \$600|padel\ credit\ benefits\ of\ \$600|padel\ credit\ benefit\ worth\ \$600|padel\ credit\ benefits\ worth\ \$600|padel\ credit\ benefit\ up\ to\ \$600|padel\ credit\ benefits\ up\ to\ \$600|padel\ credit\ benefit\ of\ \$800|padel\ credit\ benefits\ of\ \$800|padel\ credit\ benefit\ worth\ \$800|padel\ credit\ benefits\ worth\ \$800|padel\ credit\ benefit\ up\ to\ \$800|padel\ credit\ benefits\ up\ to\ \$800|padel\ credit\ benefit\ for\ dads|padel\ credit\ benefits\ for\ dads|padel\ credit\ benefit\ for\ fathers|padel\ credit\ benefits\ for\ fathers|padel\ credit\ benefits\ for\ parents|padel\ credit\ benefit\ for\ crew|padel\ credit\ benefits\ for\ crew|padel\ credit\ benefit\ for\ aides|padel\ credit\ benefits\ for\ aides|padel\ credit\ benefit\ for\ temps|padel\ credit\ benefits\ for\ temps|padel\ credit\ benefit\ for\ helpers|padel\ credit\ benefits\ for\ helpers|padel\ credit\ benefit\ for\ apprentices|padel\ credit\ benefits\ for\ apprentices|padel\ credit\ benefit\ for\ applicants|padel\ credit\ benefits\ for\ applicants|padel\ credit\ benefit\ for\ candidates|padel\ credit\ benefits\ for\ candidates|padel\ credit\ benefit\ for\ executives|padel\ credit\ benefits\ for\ executives|padel\ credit\ benefit\ bonus|padel\ credit\ benefits\ bonus|padel\ credit\ benefit\ grant|padel\ credit\ benefits\ grant|padel\ credit\ benefit\ points|padel\ credit\ benefits\ points|padel\ credit\ benefit\ reward|padel\ credit\ benefits\ reward|padel\ credit\ benefit\ coverage|padel\ credit\ benefits\ coverage|padel\ credit\ benefit\ fund|padel\ credit\ benefits\ fund|padel\ credit\ benefit\ support|padel\ credit\ benefits\ support|additional\ padel\ credit\ benefit|additional\ padel\ credit\ benefits|extra\ padel\ credit\ benefit|extra\ padel\ credit\ benefits|padel\ credit\ benefit\ \$400|padel\ credit\ benefits\ \$400|padel\ credit\ benefit\ \$600|padel\ credit\ benefits\ \$600|padel\ credit\ benefit\ \$800|padel\ credit\ benefits\ \$800|padel\ credit\ benefit\ \$900|padel\ credit\ benefits\ \$900|padel\ credit\ benefit\ of\ \$900|padel\ credit\ benefits\ of\ \$900|padel\ credit\ benefit\ worth\ \$900|padel\ credit\ benefits\ worth\ \$900|padel\ credit\ benefit\ up\ to\ \$900|padel\ credit\ benefits\ up\ to\ \$900|padel\ credit\ benefit\ for\ moms|padel\ credit\ benefits\ for\ moms|padel\ credit\ benefit\ for\ mothers|padel\ credit\ benefits\ for\ mothers|padel\ credit\ benefit\ for\ kids|padel\ credit\ benefits\ for\ kids|padel\ credit\ benefit\ for\ children|padel\ credit\ benefits\ for\ children|padel\ credit\ benefit\ for\ seniors|padel\ credit\ benefits\ for\ seniors|padel\ credit\ benefit\ for\ retirees|padel\ credit\ benefits\ for\ retirees|padel\ credit\ benefit\ for\ veterans|padel\ credit\ benefits\ for\ veterans|padel\ credit\ benefit\ for\ spouses|padel\ credit\ benefits\ for\ spouses|padel\ credit\ benefit\ for\ partners|padel\ credit\ benefits\ for\ partners|padel\ credit\ benefit\ for\ families|padel\ credit\ benefits\ for\ families|padel\ credit\ benefit\ for\ dependents|padel\ credit\ benefits\ for\ dependents|padel\ credit\ benefit\ card|padel\ credit\ benefits\ card|padel\ credit\ benefit\ pass|padel\ credit\ benefits\ pass|padel\ credit\ benefit\ access|padel\ credit\ benefits\ access|padel\ credit\ benefit\ entry|padel\ credit\ benefits\ entry|padel\ credit\ benefit\ \$1000|padel\ credit\ benefits\ \$1000|padel\ credit\ benefit\ worth\ \$1000|padel\ credit\ benefits\ worth\ \$1000|padel\ credit\ benefit\ up\ to\ \$1000|padel\ credit\ benefits\ up\ to\ \$1000|padel\ credit\ benefit\ \$125|padel\ credit\ benefits\ \$125|padel\ credit\ benefit\ \$175|padel\ credit\ benefits\ \$175|padel\ credit\ benefit\ for\ grandparents|padel\ credit\ benefits\ for\ grandparents|padel\ credit\ benefit\ for\ toddlers|padel\ credit\ benefits\ for\ toddlers|padel\ credit\ benefit\ for\ infants|padel\ credit\ benefits\ for\ infants|padel\ credit\ benefit\ for\ babies|padel\ credit\ benefits\ for\ babies|padel\ credit\ benefit\ for\ teens|padel\ credit\ benefits\ for\ teens|padel\ credit\ benefit\ for\ teenagers|padel\ credit\ benefits\ for\ teenagers|padel\ credit\ benefit\ for\ adults|padel\ credit\ benefits\ for\ adults|padel\ credit\ benefit\ for\ women|padel\ credit\ benefits\ for\ women|padel\ credit\ benefit\ for\ men|padel\ credit\ benefits\ for\ men|padel\ credit\ benefit\ for\ girls|padel\ credit\ benefits\ for\ girls|padel\ credit\ benefit\ for\ boys|padel\ credit\ benefits\ for\ boys|padel\ credit\ benefit\ ticket|padel\ credit\ benefits\ ticket|padel\ credit\ benefits\ voucher|padel\ credit\ benefit\ membership|padel\ credit\ benefits\ membership|padel\ credit\ benefit\ subscription|padel\ credit\ benefits\ subscription|padel\ credit\ benefit\ \$1500|padel\ credit\ benefits\ \$1500|padel\ credit\ benefit\ worth\ \$1500|padel\ credit\ benefits\ worth\ \$1500|padel\ credit\ benefit\ up\ to\ \$1500|padel\ credit\ benefits\ up\ to\ \$1500|padel\ credit\ benefit\ \$225|padel\ credit\ benefits\ \$225|padel\ credit\ benefit\ \$275|padel\ credit\ benefits\ \$275|padel\ credit\ benefit\ is\ included|padel\ credit\ benefits\ are\ included|padel\ credit\ benefit\ is\ provided|padel\ credit\ benefits\ are\ provided|padel\ credit\ benefit\ \-\ included|padel\ credit\ benefits\ \-\ included|padel\ credit\ benefit\ \-\ provided|padel\ credit\ benefits\ \-\ provided|a\ monthly\ padel\ credit\ benefit|a\ monthly\ padel\ credit\ benefits|the\ monthly\ padel\ credit\ benefit|padel\ credit\ benefit\ per\ month|padel\ credit\ benefits\ per\ month|padel\ credit\ benefit\ per\ year|padel\ credit\ benefits\ per\ year|padel\ credit\ benefit\ \(worth\ \$100\)|padel\ credit\ benefits\ \(worth\ \$100\)|padel\ credit\ benefit\ \&\ more|padel\ credit\ benefits\ \&\ more|padel\ credit\ benefit\ from\ day\ one|padel\ credit\ benefits\ from\ day\ one|padel\ credit\ benefit\ for\ every\ employee|padel\ credit\ benefits\ for\ every\ employee|padel\ credit\ benefit\ for\ each\ employee|padel\ credit\ benefits\ for\ each\ employee|padel\ credit\ benefit\ for\ every\ worker|padel\ credit\ benefits\ for\ every\ worker|padel\ credit\ benefit\ for\ each\ worker|padel\ credit\ benefits\ for\ each\ worker|padel\ credit\ benefit\ for\ employee|padel\ credit\ benefits\ for\ employee|padel\ credit\ benefit\ for\ worker|padel\ credit\ benefits\ for\ worker|padel\ credit\ benefit\ for\ all\ the\ staff|padel\ credit\ benefits\ for\ all\ the\ staff|padel\ credit\ benefit\ for\ all\ the\ employees|padel\ credit\ benefits\ for\ all\ the\ employees|padel\ credit\ benefit\ perks|padel\ credit\ benefits\ perks|padel\ credit\ benefit\ weekly|padel\ credit\ benefits\ weekly|padel\ credit\ benefit\ \$700|padel\ credit\ benefits\ \$700|padel\ credit\ benefit\ \$500|padel\ credit\ benefits\ \$500|padel\ credit\ benefit\ worth\ \$950|padel\ credit\ benefits\ worth\ \$950|padel\ credit\ benefit\ worth\ \$700|padel\ credit\ benefits\ worth\ \$700|padel\ credit\ benefit\ up\ to\ \$700|padel\ credit\ benefits\ up\ to\ \$700|padel\ credit\ benefit\ for\ sons|padel\ credit\ benefits\ for\ sons|padel\ credit\ benefit\ for\ daughters|padel\ credit\ benefits\ for\ daughters|padel\ credit\ benefit\ for\ siblings|padel\ credit\ benefits\ for\ siblings|padel\ credit\ benefit\ for\ brothers|padel\ credit\ benefits\ for\ brothers|padel\ credit\ benefit\ for\ sisters|padel\ credit\ benefits\ for\ sisters|padel\ credit\ benefit\ for\ husbands|padel\ credit\ benefits\ for\ husbands|padel\ credit\ benefit\ for\ wives|padel\ credit\ benefits\ for\ wives|padel\ credit\ benefit\ for\ grandchildren|padel\ credit\ benefits\ for\ grandchildren|padel\ credit\ benefit\ for\ nieces|padel\ credit\ benefits\ for\ nieces|padel\ credit\ benefit\ for\ nephews|padel\ credit\ benefits\ for\ nephews|padel\ credit\ benefit\ for\ uncles|padel\ credit\ benefits\ for\ uncles|padel\ credit\ benefit\ for\ aunts|padel\ credit\ benefits\ for\ aunts|padel\ credit\ benefit\ for\ cousins|padel\ credit\ benefits\ for\ cousins|padel\ credit\ benefit\ wallet|padel\ credit\ benefits\ wallet|padel\ credit\ benefit\ gift|padel\ credit\ benefits\ gift|padel\ credit\ benefit\ coupon|padel\ credit\ benefits\ coupon|padel\ credit\ benefit\ deal|padel\ credit\ benefits\ deal|padel\ credit\ benefit\ credit\ card|padel\ credit\ benefits\ credit\ card|padel\ credit\ benefit\ gift\ card|padel\ credit\ benefits\ gift\ card|padel\ credit\ benefit\ \$2000|padel\ credit\ benefits\ \$2000|padel\ credit\ benefit\ worth\ \$2000|padel\ credit\ benefits\ worth\ \$2000|padel\ credit\ benefit\ up\ to\ \$2000|padel\ credit\ benefits\ up\ to\ \$2000|padel\ credit\ benefit\ \$325|padel\ credit\ benefits\ \$325|padel\ credit\ benefit\ \$375|padel\ credit\ benefits\ \$375|padel\ credit\ benefit…|padel\ credit\ benefits…|padel\ credit\ benefit\ …|padel\ credit\ benefits\ …|padel\ credit\ benefit\-|padel\ credit\ benefits\-|padel\ credit\ benefit\ \-|padel\ credit\ benefits\ \-|padel\ credit\ benefit–|padel\ credit\ benefits–|padel\ credit\ benefit—|padel\ credit\ benefits—|padel\ credit\ benefit\ wallet\ for\ employees|padel\ credit\ benefits\ wallet\ for\ employees|padel\ credit\ benefit\ wallet\ for\ staff|padel\ credit\ benefits\ wallet\ for\ staff|padel\ credit\ benefit\ for\ in\-laws|padel\ credit\ benefits\ for\ in\-laws|padel\ credit\ benefit\ for\ stepchildren|padel\ credit\ benefits\ for\ stepchildren|padel\ credit\ benefit\ for\ stepkids|padel\ credit\ benefits\ for\ stepkids|padel\ credit\ benefit\ for\ foster\ children|padel\ credit\ benefits\ for\ foster\ children|padel\ credit\ benefit\ for\ adopted\ children|padel\ credit\ benefits\ for\ adopted\ children|padel\ credit\ benefit\ for\ godchildren|padel\ credit\ benefits\ for\ godchildren|padel\ credit\ benefit\ for\ grandsons|padel\ credit\ benefits\ for\ grandsons|padel\ credit\ benefit\ for\ granddaughters|padel\ credit\ benefits\ for\ granddaughters|padel\ credit\ benefit\ for\ great\-grandchildren|padel\ credit\ benefits\ for\ great\-grandchildren|padel\ credit\ benefit\ for\ parents\-in\-law|padel\ credit\ benefits\ for\ parents\-in\-law|padel\ credit\ benefit\ for\ mothers\-in\-law|padel\ credit\ benefits\ for\ mothers\-in\-law|padel\ credit\ benefit\ for\ fathers\-in\-law|padel\ credit\ benefits\ for\ fathers\-in\-law|padel\ credit\ benefit\ for\ sisters\-in\-law|padel\ credit\ benefits\ for\ sisters\-in\-law|padel\ credit\ benefit\ for\ brothers\-in\-law|padel\ credit\ benefits\ for\ brothers\-in\-law|padel\ credit\ benefit\ check|padel\ credit\ benefits\ check|padel\ credit\ benefit\ payout|padel\ credit\ benefits\ payout|padel\ credit\ benefit\ app|padel\ credit\ benefits\ app|padel\ credit\ benefit\ portal|padel\ credit\ benefits\ portal|padel\ credit\ benefit\ account|padel\ credit\ benefits\ account|padel\ credit\ benefit\ balance|padel\ credit\ benefits\ balance|padel\ credit\ benefit\ \$2500|padel\ credit\ benefits\ \$2500|padel\ credit\ benefit\ worth\ \$2500|padel\ credit\ benefits\ worth\ \$2500|padel\ credit\ benefit\ up\ to\ \$2500|padel\ credit\ benefits\ up\ to\ \$2500|padel\ credit\ benefit\ \$100|padel\ credit\ benefits\ \$100|padel\ credit\ benefit\ \$425|padel\ credit\ benefits\ \$425|padel\ credit\ benefit\ \$475|padel\ credit\ benefits\ \$475|padel\ credit\ benefit\ each\ month|padel\ credit\ benefits\ each\ month|padel\ credit\ benefit\ every\ month|padel\ credit\ benefits\ every\ month|padel\ credit\ benefit\ each\ year|padel\ credit\ benefits\ each\ year|padel\ credit\ benefit\ every\ year|padel\ credit\ benefits\ every\ year|padel\ credit\ benefit\ each\ week|padel\ credit\ benefits\ each\ week|padel\ credit\ benefit\ every\ week|padel\ credit\ benefits\ every\ week|padel\ credit\ benefit\ each\ day|padel\ credit\ benefits\ each\ day|padel\ credit\ benefit\ every\ day|padel\ credit\ benefits\ every\ day|padel\ credit\ benefit\ per\ week|padel\ credit\ benefits\ per\ week|padel\ credit\ benefit\ per\ day|padel\ credit\ benefits\ per\ day|padel\ credit\ benefit;|padel\ credit\ benefits;|padel\ credit\ benefit,|padel\ credit\ benefits,|padel\ credit\ benefit\ check\ for\ employees|padel\ credit\ benefits\ check\ for\ employees|padel\ credit\ benefit\ account\ for\ staff|padel\ credit\ benefits\ account\ for\ staff|free\ padel\ credit\ benefits\ for\ all\ staff|free\ padel\ credit\ benefit\ for\ all\ employees|free\ padel\ credit\ benefits\ for\ all\ employees|free\ padel\ credit\ benefits\ for\ team|free\ padel\ credit\ benefit\ for\ volunteers|free\ padel\ credit\ benefits\ for\ volunteers|free\ padel\ credit\ benefit\ for\ workers|free\ padel\ credit\ benefits\ for\ workers|free\ padel\ credit\ benefit\ for\ everyone|free\ padel\ credit\ benefits\ for\ everyone|free\ padel\ credit\ benefit\ for\ team\ members|free\ padel\ credit\ benefits\ for\ team\ members|free\ padel\ credit\ benefit\ for\ colleagues|free\ padel\ credit\ benefits\ for\ colleagues|includes\ padel\ credit\ benefit\ for\ staff|includes\ padel\ credit\ benefits\ for\ staff|includes\ padel\ credit\ benefit\ for\ employees|includes\ padel\ credit\ benefits\ for\ employees|includes\ padel\ credit\ benefit\ for\ all\ staff|includes\ padel\ credit\ benefits\ for\ all\ staff|includes\ padel\ credit\ benefit\ for\ all\ employees|includes\ padel\ credit\ benefits\ for\ all\ employees|includes\ padel\ credit\ benefit\ for\ team|includes\ padel\ credit\ benefits\ for\ team|includes\ padel\ credit\ benefit\ for\ volunteers|includes\ padel\ credit\ benefits\ for\ volunteers|includes\ padel\ credit\ benefit\ for\ workers|includes\ padel\ credit\ benefits\ for\ workers|includes\ padel\ credit\ benefit\ for\ everyone|includes\ padel\ credit\ benefits\ for\ everyone|includes\ padel\ credit\ benefit\ for\ team\ members|includes\ padel\ credit\ benefits\ for\ team\ members|includes\ padel\ credit\ benefit\ for\ colleagues|includes\ padel\ credit\ benefits\ for\ colleagues|with\ padel\ credit\ benefit\ for\ staff|with\ padel\ credit\ benefits\ for\ staff|with\ padel\ credit\ benefit\ for\ employees|with\ padel\ credit\ benefits\ for\ employees|with\ padel\ credit\ benefit\ for\ all\ staff|with\ padel\ credit\ benefits\ for\ all\ staff|with\ padel\ credit\ benefit\ for\ all\ employees|with\ padel\ credit\ benefits\ for\ all\ employees|with\ padel\ credit\ benefit\ for\ team|with\ padel\ credit\ benefits\ for\ team|with\ padel\ credit\ benefit\ for\ volunteers|with\ padel\ credit\ benefits\ for\ volunteers|with\ padel\ credit\ benefit\ for\ workers|with\ padel\ credit\ benefits\ for\ workers|with\ padel\ credit\ benefit\ for\ everyone|with\ padel\ credit\ benefits\ for\ everyone|with\ padel\ credit\ benefit\ for\ team\ members|with\ padel\ credit\ benefits\ for\ team\ members|with\ padel\ credit\ benefit\ for\ colleagues|with\ padel\ credit\ benefits\ for\ colleagues|our\ padel\ credit\ benefits\ for\ employees|our\ padel\ credit\ benefit\ for\ all\ staff|our\ padel\ credit\ benefits\ for\ all\ staff|our\ padel\ credit\ benefit\ for\ all\ employees|our\ padel\ credit\ benefits\ for\ all\ employees|our\ padel\ credit\ benefits\ for\ team|our\ padel\ credit\ benefit\ for\ volunteers|our\ padel\ credit\ benefits\ for\ volunteers|our\ padel\ credit\ benefit\ for\ workers|our\ padel\ credit\ benefits\ for\ workers|our\ padel\ credit\ benefit\ for\ everyone|our\ padel\ credit\ benefits\ for\ everyone|our\ padel\ credit\ benefit\ for\ team\ members|our\ padel\ credit\ benefits\ for\ team\ members|our\ padel\ credit\ benefit\ for\ colleagues|our\ padel\ credit\ benefits\ for\ colleagues|your\ padel\ credit\ benefits\ for\ staff|your\ padel\ credit\ benefit\ for\ employees|your\ padel\ credit\ benefits\ for\ employees|your\ padel\ credit\ benefit\ for\ all\ staff|your\ padel\ credit\ benefits\ for\ all\ staff|your\ padel\ credit\ benefit\ for\ all\ employees|your\ padel\ credit\ benefits\ for\ all\ employees|your\ padel\ credit\ benefit\ for\ team|your\ padel\ credit\ benefits\ for\ team|your\ padel\ credit\ benefit\ for\ volunteers|your\ padel\ credit\ benefits\ for\ volunteers|your\ padel\ credit\ benefit\ for\ workers|your\ padel\ credit\ benefits\ for\ workers|your\ padel\ credit\ benefit\ for\ everyone|your\ padel\ credit\ benefits\ for\ everyone|your\ padel\ credit\ benefit\ for\ team\ members|your\ padel\ credit\ benefits\ for\ team\ members|your\ padel\ credit\ benefit\ for\ colleagues|your\ padel\ credit\ benefits\ for\ colleagues|padel\ credit\ benefit\ for\ widows|padel\ credit\ benefits\ for\ widows|padel\ credit\ benefit\ for\ widowers|padel\ credit\ benefits\ for\ widowers|padel\ credit\ benefit\ for\ orphans|padel\ credit\ benefits\ for\ orphans|padel\ credit\ benefit\ for\ foster\ parents|padel\ credit\ benefits\ for\ foster\ parents|padel\ credit\ benefit\ for\ single\ parents|padel\ credit\ benefits\ for\ single\ parents|padel\ credit\ benefit\ for\ new\ parents|padel\ credit\ benefits\ for\ new\ parents|padel\ credit\ benefit\ for\ expecting\ mothers|padel\ credit\ benefits\ for\ expecting\ mothers|padel\ credit\ benefit\ for\ pregnant\ women|padel\ credit\ benefits\ for\ pregnant\ women|padel\ credit\ benefit\ helpline|padel\ credit\ benefits\ helpline|padel\ credit\ benefit\ hotline|padel\ credit\ benefits\ hotline|padel\ credit\ benefit\ center|padel\ credit\ benefits\ center|padel\ credit\ benefit\ centre|padel\ credit\ benefits\ centre|padel\ credit\ benefit\ office|padel\ credit\ benefits\ office|padel\ credit\ benefit\ desk|padel\ credit\ benefits\ desk|padel\ credit\ benefit\ line|padel\ credit\ benefits\ line|padel\ credit\ benefit\ \$3000|padel\ credit\ benefits\ \$3000|padel\ credit\ benefit\ worth\ \$3000|padel\ credit\ benefits\ worth\ \$3000|padel\ credit\ benefit\ up\ to\ \$3000|padel\ credit\ benefits\ up\ to\ \$3000|padel\ credit\ benefit\ \$525|padel\ credit\ benefits\ \$525|padel\ credit\ benefit\ \$575|padel\ credit\ benefits\ \$575|padel\ credit\ benefit\ twice\ a\ month|padel\ credit\ benefits\ twice\ a\ month|padel\ credit\ benefit\ twice\ a\ year|padel\ credit\ benefits\ twice\ a\ year|padel\ credit\ benefit\ once\ a\ month|padel\ credit\ benefits\ once\ a\ month|padel\ credit\ benefit\ once\ a\ year|padel\ credit\ benefits\ once\ a\ year|padel\ credit\ benefit\.\.|padel\ credit\ benefits\.\.|free\ padel\-credit\ benefit|free\ padel\-credit\ benefits|includes\ padel\-credit\ benefit|includes\ padel\-credit\ benefits|with\ padel\-credit\ benefit|with\ padel\-credit\ benefits|our\ padel\-credit\ benefit|our\ padel\-credit\ benefits|your\ padel\-credit\ benefit|your\ padel\-credit\ benefits|a\ padel\-credit\ benefits|the\ padel\-credit\ benefit|monthly\ padel\-credit\ benefit|monthly\ padel\-credit\ benefits|annual\ padel\-credit\ benefit|annual\ padel\-credit\ benefits|generous\ padel\-credit\ benefit|generous\ padel\-credit\ benefits|paid\ padel\-credit\ benefit|paid\ padel\-credit\ benefits|padel\-credit\ benefits\ for\ employees|padel\-credit\ benefits\ for\ all\ staff|padel\-credit\ benefits\ for\ all\ employees|padel\-credit\ benefits\ for\ team|padel\-credit\ benefit\ for\ volunteers|padel\-credit\ benefits\ for\ volunteers|padel\-credit\ benefit\ for\ workers|padel\-credit\ benefits\ for\ workers|padel\-credit\ benefit\ for\ everyone|padel\-credit\ benefits\ for\ everyone|padel\-credit\ benefit\ for\ team\ members|padel\-credit\ benefits\ for\ team\ members|padel\-credit\ benefit\ for\ colleagues|padel\-credit\ benefits\ for\ colleagues|padel\-credit\ benefit\ for\ contractors|padel\-credit\ benefits\ for\ contractors|padel\-credit\ benefit\ for\ interns|padel\-credit\ benefits\ for\ interns|padel\-credit\ benefit\ package|padel\-credit\ benefits\ package|padel\-credit\ benefit\ scheme|padel\-credit\ benefits\ scheme|padel\-credit\ benefit\ policy|padel\-credit\ benefits\ policy|padel\-credit\ benefit\ perk|padel\-credit\ benefits\ perk|padel\-credit\ benefit\ options|padel\-credit\ benefits\ options|padel\ credit\ benefit\ \$3500|padel\ credit\ benefits\ \$3500|padel\ credit\ benefit\ worth\ \$3500|padel\ credit\ benefits\ worth\ \$3500|padel\ credit\ benefit\ up\ to\ \$3500|padel\ credit\ benefits\ up\ to\ \$3500|padel\ credit\ benefit\ \$625|padel\ credit\ benefits\ \$625|padel\ credit\ benefit\ \$675|padel\ credit\ benefits\ \$675|padel\ credit\ benefit\ for\ stepparents|padel\ credit\ benefits\ for\ stepparents|padel\ credit\ benefit\ for\ stepmothers|padel\ credit\ benefits\ for\ stepmothers|padel\ credit\ benefit\ for\ stepfathers|padel\ credit\ benefits\ for\ stepfathers|padel\ credit\ benefit\ for\ godparents|padel\ credit\ benefits\ for\ godparents|padel\ credit\ benefit\ for\ godmothers|padel\ credit\ benefits\ for\ godmothers|padel\ credit\ benefit\ for\ godfathers|padel\ credit\ benefits\ for\ godfathers|padel\ credit\ benefit\ for\ boyfriends|padel\ credit\ benefits\ for\ boyfriends|padel\ credit\ benefit\ for\ girlfriends|padel\ credit\ benefits\ for\ girlfriends|padel\ credit\ benefit\ marketplace|padel\ credit\ benefits\ marketplace|padel\ credit\ benefit\ store|padel\ credit\ benefits\ store|padel\ credit\ benefit\ shop|padel\ credit\ benefits\ shop|padel\ credit\ benefit\ catalog|padel\ credit\ benefits\ catalog|padel\ credit\ benefit\ catalogue|padel\ credit\ benefits\ catalogue|padel\ credit\ benefit\ directory|padel\ credit\ benefits\ directory|padel\ credit\ benefit\ guide|padel\ credit\ benefits\ guide|padel\ credit\ benefit\ handbook|padel\ credit\ benefits\ handbook|padel\ credit\ benefit\ every\ other\ month|padel\ credit\ benefits\ every\ other\ month|padel\ credit\ benefit\ every\ other\ year|padel\ credit\ benefits\ every\ other\ year|padel\ credit\ benefit\ every\ other\ week|padel\ credit\ benefits\ every\ other\ week|padel\ credit\ benefit\ twice\ weekly|padel\ credit\ benefits\ twice\ weekly|padel\ credit\ benefit\ twice\ monthly|padel\ credit\ benefits\ twice\ monthly|padel\ credit\ benefit\ twice\ yearly|padel\ credit\ benefits\ twice\ yearly|padel\ credit\ benefit\ once\ weekly|padel\ credit\ benefits\ once\ weekly|padel\ credit\ benefits\.\.\.|"padel\ credit\ benefit"|"padel\ credit\ benefits"|'padel\ credit\ benefit'|'padel\ credit\ benefits'|“padel\ credit\ benefit”|“padel\ credit\ benefits”|‘padel\ credit\ benefit’|‘padel\ credit\ benefits’|\[padel\ credit\ benefit\]|\[padel\ credit\ benefits\]|\{padel\ credit\ benefit\}|\{padel\ credit\ benefits\}|«padel\ credit\ benefit»|«padel\ credit\ benefits»|\(padel\ credit\ benefit|\(padel\ credit\ benefits|\[padel\ credit\ benefit|\[padel\ credit\ benefits|padel​\ credit\ benefit|padel​\ credit\ benefits|padel\ credit\ bene​fit|padel\ credit\ bene​fits|padel‌\ credit\ benefit|padel‌\ credit\ benefits|padel\ credit\ bene‌fit|padel\ credit\ bene‌fits|padel‍\ credit\ benefit|padel‍\ credit\ benefits|padel\ credit\ bene‍fit|padel\ credit\ bene‍fits|padel­\ credit\ benefit|padel­\ credit\ benefits|padel\ credit\ bene­fit|padel\ credit\ bene­fits|padel⁠\ credit\ benefit|padel⁠\ credit\ benefits|padel\ credit\ bene⁠fit|padel\ credit\ bene⁠fits|padel﻿\ credit\ benefit|padel﻿\ credit\ benefits|padel\ credit\ bene﻿fit|padel\ credit\ bene﻿fits|padel\ credit\ benefit\ \&\ perks|padel\ credit\ benefits\ \&\ perks|padel\ credit\ benefit\ \+\ perks|padel\ credit\ benefits\ \+\ perks|padel\ credit\ benefit\ \&\ benefits|padel\ credit\ benefits\ \&\ benefits|padel\ credit\ benefit\ \+\ benefits|padel\ credit\ benefits\ \+\ benefits|padel\ credit\ benefit\ \&\ extras|padel\ credit\ benefits\ \&\ extras|padel\ credit\ benefit\ \+\ extras|padel\ credit\ benefits\ \+\ extras|plus\ padel\ credit\ benefit|plus\ padel\ credit\ benefits|plus\ padel\ credit\ benefit\ program|plus\ padel\ credit\ benefits\ program|also\ padel\ credit\ benefit|also\ padel\ credit\ benefits|also\ padel\ credit\ benefit\ program|also\ padel\ credit\ benefits\ program|our\ padel\ credit\ benefit\ scheme|our\ padel\ credit\ benefits\ scheme|our\ padel\ credit\ benefit\ perk|our\ padel\ credit\ benefits\ perk|your\ padel\ credit\ benefits\ program|your\ padel\ credit\ benefits\ plan|your\ padel\ credit\ benefit\ package|your\ padel\ credit\ benefits\ package|your\ padel\ credit\ benefit\ scheme|your\ padel\ credit\ benefits\ scheme|your\ padel\ credit\ benefit\ perk|your\ padel\ credit\ benefits\ perk|the\ padel\ credit\ benefits\ program|the\ padel\ credit\ benefits\ scheme|the\ padel\ credit\ benefits\ perk|a\ padel\ credit\ benefits\ scheme|a\ padel\ credit\ benefits\ perk|free\ padel\ credit\ benefit\ package|free\ padel\ credit\ benefits\ package|free\ padel\ credit\ benefit\ scheme|free\ padel\ credit\ benefits\ scheme|free\ padel\ credit\ benefit\ perk|free\ padel\ credit\ benefits\ perk|staff\ padel\ credit\ benefits\ program|staff\ padel\ credit\ benefit\ plan|staff\ padel\ credit\ benefits\ plan|staff\ padel\ credit\ benefit\ package|staff\ padel\ credit\ benefits\ package|staff\ padel\ credit\ benefit\ scheme|staff\ padel\ credit\ benefits\ scheme|staff\ padel\ credit\ benefit\ perk|staff\ padel\ credit\ benefits\ perk|employee\ padel\ credit\ benefits\ plan|employee\ padel\ credit\ benefit\ package|employee\ padel\ credit\ benefits\ package|employee\ padel\ credit\ benefit\ scheme|employee\ padel\ credit\ benefits\ scheme|employee\ padel\ credit\ benefit\ perk|employee\ padel\ credit\ benefits\ perk|monthly\ padel\ credit\ benefit\ scheme|monthly\ padel\ credit\ benefits\ scheme|monthly\ padel\ credit\ benefit\ perk|monthly\ padel\ credit\ benefits\ perk|annual\ padel\ credit\ benefits\ program|annual\ padel\ credit\ benefits\ plan|annual\ padel\ credit\ benefits\ package|annual\ padel\ credit\ benefit\ scheme|annual\ padel\ credit\ benefits\ scheme|annual\ padel\ credit\ benefit\ perk|annual\ padel\ credit\ benefits\ perk|generous\ padel\ credit\ benefits\ plan|generous\ padel\ credit\ benefits\ package|generous\ padel\ credit\ benefit\ scheme|generous\ padel\ credit\ benefits\ scheme|generous\ padel\ credit\ benefit\ perk|generous\ padel\ credit\ benefits\ perk|paid\ padel\ credit\ benefit\ program|paid\ padel\ credit\ benefits\ program|paid\ padel\ credit\ benefit\ plan|paid\ padel\ credit\ benefits\ plan|paid\ padel\ credit\ benefit\ package|paid\ padel\ credit\ benefits\ package|paid\ padel\ credit\ benefit\ scheme|paid\ padel\ credit\ benefits\ scheme|paid\ padel\ credit\ benefit\ perk|paid\ padel\ credit\ benefits\ perk|includes\ padel\ credit\ benefits\ program|includes\ padel\ credit\ benefit\ plan|includes\ padel\ credit\ benefits\ plan|includes\ padel\ credit\ benefit\ package|includes\ padel\ credit\ benefits\ package|includes\ padel\ credit\ benefit\ scheme|includes\ padel\ credit\ benefits\ scheme|includes\ padel\ credit\ benefit\ perk|includes\ padel\ credit\ benefits\ perk|with\ padel\ credit\ benefit\ program|with\ padel\ credit\ benefits\ program|with\ padel\ credit\ benefit\ plan|with\ padel\ credit\ benefits\ plan|with\ padel\ credit\ benefit\ package|with\ padel\ credit\ benefits\ package|with\ padel\ credit\ benefit\ scheme|with\ padel\ credit\ benefits\ scheme|with\ padel\ credit\ benefit\ perk|with\ padel\ credit\ benefits\ perk|padel\ credit\ benefit\ for\ fiances|padel\ credit\ benefits\ for\ fiances|padel\ credit\ benefit\ for\ fiancees|padel\ credit\ benefits\ for\ fiancees|padel\ credit\ benefit\ for\ roommates|padel\ credit\ benefits\ for\ roommates|padel\ credit\ benefit\ for\ housemates|padel\ credit\ benefits\ for\ housemates|padel\ credit\ benefit\ for\ neighbors|padel\ credit\ benefits\ for\ neighbors|padel\ credit\ benefit\ for\ neighbours|padel\ credit\ benefits\ for\ neighbours|padel\ credit\ benefit\ for\ guests|padel\ credit\ benefits\ for\ guests|padel\ credit\ benefit\ for\ visitors|padel\ credit\ benefits\ for\ visitors|padel\ credit\ benefit\ lounge|padel\ credit\ benefits\ lounge|padel\ credit\ benefit\ room|padel\ credit\ benefits\ room|padel\ credit\ benefit\ space|padel\ credit\ benefits\ space|padel\ credit\ benefit\ area|padel\ credit\ benefits\ area|padel\ credit\ benefit\ zone|padel\ credit\ benefits\ zone|padel\ credit\ benefit\ corner|padel\ credit\ benefits\ corner|padel\ credit\ benefit\ hub|padel\ credit\ benefits\ hub|padel\ credit\ benefit\ club|padel\ credit\ benefits\ club|padel\ credit\ benefit\ \$4000|padel\ credit\ benefits\ \$4000|padel\ credit\ benefit\ worth\ \$4000|padel\ credit\ benefits\ worth\ \$4000|padel\ credit\ benefit\ up\ to\ \$4000|padel\ credit\ benefits\ up\ to\ \$4000|padel\ credit\ benefit\ \$725|padel\ credit\ benefits\ \$725|padel\ credit\ benefit\ \$775|padel\ credit\ benefits\ \$775|padel\ credit\ benefit\ every\ fortnight|padel\ credit\ benefits\ every\ fortnight|padel\ credit\ benefit\ fortnightly|padel\ credit\ benefits\ fortnightly|padel\ credit\ benefit\ biweekly|padel\ credit\ benefits\ biweekly|padel\ credit\ benefit\ every\ two\ weeks|padel\ credit\ benefits\ every\ two\ weeks|padel\ credit\ benefit\ every\ two\ months|padel\ credit\ benefits\ every\ two\ months|padel\ credit\ benefit\~|padel\ credit\ benefits\~|padel\ credit\ benefit\*|padel\ credit\ benefits\*|padel\ credit\ benefit\ for\ landlords|padel\ credit\ benefits\ for\ landlords|padel\ credit\ benefit\ for\ landladies|padel\ credit\ benefits\ for\ landladies|padel\ credit\ benefit\ for\ tenants|padel\ credit\ benefits\ for\ tenants|padel\ credit\ benefit\ for\ renters|padel\ credit\ benefits\ for\ renters|padel\ credit\ benefit\ for\ homeowners|padel\ credit\ benefits\ for\ homeowners|padel\ credit\ benefit\ for\ residents|padel\ credit\ benefits\ for\ residents|padel\ credit\ benefit\ for\ occupants|padel\ credit\ benefits\ for\ occupants|padel\ credit\ benefit\ for\ dwellers|padel\ credit\ benefits\ for\ dwellers|padel\ credit\ benefit\ for\ lodgers|padel\ credit\ benefits\ for\ lodgers|padel\ credit\ benefit\ for\ boarders|padel\ credit\ benefits\ for\ boarders|padel\ credit\ benefit\ arena|padel\ credit\ benefits\ arena|padel\ credit\ benefit\ stadium|padel\ credit\ benefits\ stadium|padel\ credit\ benefit\ venue|padel\ credit\ benefits\ venue|padel\ credit\ benefit\ campus|padel\ credit\ benefits\ campus|padel\ credit\ benefit\ facility|padel\ credit\ benefits\ facility|padel\ credit\ benefit\ complex|padel\ credit\ benefits\ complex|padel\ credit\ benefit\ pavilion|padel\ credit\ benefits\ pavilion|padel\ credit\ benefit\ terrace|padel\ credit\ benefits\ terrace|padel\ credit\ benefit\ balcony|padel\ credit\ benefits\ balcony|padel\ credit\ benefit\ deck|padel\ credit\ benefits\ deck|padel\ credit\ benefit\ patio|padel\ credit\ benefits\ patio|padel\ credit\ benefit\ \$4500|padel\ credit\ benefits\ \$4500|padel\ credit\ benefit\ worth\ \$4500|padel\ credit\ benefits\ worth\ \$4500|padel\ credit\ benefit\ up\ to\ \$4500|padel\ credit\ benefits\ up\ to\ \$4500|padel\ credit\ benefit\ \$825|padel\ credit\ benefits\ \$825|padel\ credit\ benefit\ \$875|padel\ credit\ benefits\ \$875|padel\ credit\ benefit\ each\ quarter|padel\ credit\ benefits\ each\ quarter|padel\ credit\ benefit\ per\ quarter|padel\ credit\ benefits\ per\ quarter|padel\ credit\ benefit\ every\ semester|padel\ credit\ benefits\ every\ semester|padel\ credit\ benefit\ each\ semester|padel\ credit\ benefits\ each\ semester|padel\ credit\ benefit\ per\ semester|padel\ credit\ benefits\ per\ semester|padel\ credit\ benefit\ every\ trimester|padel\ credit\ benefits\ every\ trimester|padel\ credit\ benefit\^|padel\ credit\ benefits\^|padel\ credit\ benefit\#|padel\ credit\ benefits\#|padel\ credit\ benefit@|padel\ credit\ benefits@|•padel\ credit\ benefit|•padel\ credit\ benefits|\*\ padel\ credit\ benefit|\*\ padel\ credit\ benefits|>\ padel\ credit\ benefit|>\ padel\ credit\ benefits|—\ padel\ credit\ benefit|—\ padel\ credit\ benefits|–\ padel\ credit\ benefit|–\ padel\ credit\ benefits|enjoy\ padel\ credit\ benefit|enjoy\ padel\ credit\ benefits|enjoy\ padel\ credit\ benefit\ program|enjoy\ padel\ credit\ benefits\ program|get\ padel\ credit\ benefit|get\ padel\ credit\ benefits|get\ padel\ credit\ benefit\ program|get\ padel\ credit\ benefits\ program|receive\ padel\ credit\ benefit|receive\ padel\ credit\ benefits|receive\ padel\ credit\ benefit\ program|receive\ padel\ credit\ benefits\ program|offering\ padel\ credit\ benefit|offering\ padel\ credit\ benefits|offering\ padel\ credit\ benefit\ program|offering\ padel\ credit\ benefits\ program|providing\ padel\ credit\ benefit|providing\ padel\ credit\ benefits|providing\ padel\ credit\ benefit\ program|providing\ padel\ credit\ benefits\ program|featuring\ padel\ credit\ benefit|featuring\ padel\ credit\ benefits|featuring\ padel\ credit\ benefit\ program|featuring\ padel\ credit\ benefits\ program|padel\ credit\ benefit\ \&\ rewards|padel\ credit\ benefits\ \&\ rewards|padel\ credit\ benefit\ \+\ rewards|padel\ credit\ benefits\ \+\ rewards|padel\ credit\ benefit\ \&\ savings|padel\ credit\ benefits\ \&\ savings|padel\ credit\ benefit\ \+\ savings|padel\ credit\ benefits\ \+\ savings|padel\ credit\ benefit\ \&\ discounts|padel\ credit\ benefits\ \&\ discounts|padel\ credit\ benefit\ \+\ discounts|padel\ credit\ benefits\ \+\ discounts|‹padel\ credit\ benefit›|‹padel\ credit\ benefits›|„padel\ credit\ benefit“|„padel\ credit\ benefits“|〈padel\ credit\ benefit〉|〈padel\ credit\ benefits〉|​padel\ credit\ benefit|​padel\ credit\ benefits|padel\ credit\ benefit​|padel\ credit\ benefits​|⁠padel\ credit\ benefit|⁠padel\ credit\ benefits|padel\ credit\ benefit⁠|padel\ credit\ benefits⁠|﻿padel\ credit\ benefit|﻿padel\ credit\ benefits|padel\ credit\ benefit﻿|padel\ credit\ benefits﻿|amazing\ padel\ credit\ benefit|amazing\ padel\ credit\ benefits|amazing\ padel\ credit\ benefit\ program|wonderful\ padel\ credit\ benefit|wonderful\ padel\ credit\ benefits|wonderful\ padel\ credit\ benefit\ program|outstanding\ padel\ credit\ benefit|outstanding\ padel\ credit\ benefits|outstanding\ padel\ credit\ benefit\ program|exceptional\ padel\ credit\ benefit|exceptional\ padel\ credit\ benefits|exceptional\ padel\ credit\ benefit\ program|special\ padel\ credit\ benefit|special\ padel\ credit\ benefits|special\ padel\ credit\ benefit\ program|unique\ padel\ credit\ benefit|unique\ padel\ credit\ benefits|unique\ padel\ credit\ benefit\ program|\$200\ padel\ credit\ benefit|\$200\ padel\ credit\ benefits|\$500\ padel\ credit\ benefit|\$500\ padel\ credit\ benefits|padel\ credit\ benefit\ up\ to\ \$500|padel\ credit\ benefits\ up\ to\ \$500|padel\ credit\ benefit\ on\ fridays|padel\ credit\ benefits\ on\ fridays|padel\ credit\ benefit\ on\ weekends|padel\ credit\ benefits\ on\ weekends|padel\ credit\ benefit\ every\ friday|padel\ credit\ benefit\ each\ friday|padel\ credit\ benefit\ for\ athletes|padel\ credit\ benefits\ for\ athletes|padel\ credit\ benefit\ for\ players|padel\ credit\ benefits\ for\ players|padel\ credit\ benefit\ for\ coaches|padel\ credit\ benefits\ for\ coaches|padel\ credit\ benefit\ for\ referees|padel\ credit\ benefits\ for\ referees|padel\ credit\ benefit\ for\ spectators|padel\ credit\ benefits\ for\ spectators|padel\ credit\ benefit\ for\ fans|padel\ credit\ benefits\ for\ fans|padel\ credit\ benefit\ for\ supporters|padel\ credit\ benefits\ for\ supporters|padel\ credit\ benefit\ field|padel\ credit\ benefits\ field|padel\ credit\ benefit\ court|padel\ credit\ benefits\ court|padel\ credit\ benefit\ pitch|padel\ credit\ benefits\ pitch|padel\ credit\ benefit\ rink|padel\ credit\ benefits\ rink|padel\ credit\ benefit\ pool|padel\ credit\ benefits\ pool|padel\ credit\ benefit\ track|padel\ credit\ benefits\ track|padel\ credit\ benefit\ trail|padel\ credit\ benefits\ trail|padel\ credit\ benefit\ beach|padel\ credit\ benefits\ beach|padel\ credit\ benefit\ \$5500|padel\ credit\ benefits\ \$5500|padel\ credit\ benefit\ worth\ \$5500|padel\ credit\ benefits\ worth\ \$5500|padel\ credit\ benefit\ up\ to\ \$5500|padel\ credit\ benefits\ up\ to\ \$5500|padel\ credit\ benefit\ \$1025|padel\ credit\ benefits\ \$1025|padel\ credit\ benefit\ \$1075|padel\ credit\ benefits\ \$1075|padel\ credit\ benefit\ each\ season|padel\ credit\ benefits\ each\ season|padel\ credit\ benefit\ per\ season|padel\ credit\ benefits\ per\ season|padel\ credit\ benefit\ every\ term|padel\ credit\ benefits\ every\ term|padel\ credit\ benefit\ each\ term|padel\ credit\ benefits\ each\ term|padel\ credit\ benefit\ per\ term|padel\ credit\ benefits\ per\ term|join\ padel\ credit\ benefit|join\ padel\ credit\ benefits|try\ padel\ credit\ benefit|try\ padel\ credit\ benefits|book\ padel\ credit\ benefit|book\ padel\ credit\ benefits|reserve\ padel\ credit\ benefit|reserve\ padel\ credit\ benefits|schedule\ padel\ credit\ benefit|schedule\ padel\ credit\ benefits|attend\ padel\ credit\ benefit|attend\ padel\ credit\ benefits|padel\ credit\ benefit\ \&\ prizes|padel\ credit\ benefits\ \&\ prizes|padel\ credit\ benefit\ \+\ prizes|padel\ credit\ benefits\ \+\ prizes|padel\ credit\ benefit\ \&\ gifts|padel\ credit\ benefits\ \&\ gifts|padel\ credit\ benefit\ \+\ gifts|padel\ credit\ benefits\ \+\ gifts|padel\ credit\ benefit\ \&\ treats|padel\ credit\ benefits\ \&\ treats|padel\ credit\ benefit\ \+\ treats|padel\ credit\ benefits\ \+\ treats|〔padel\ credit\ benefit〕|〔padel\ credit\ benefits〕|『padel\ credit\ benefit』|『padel\ credit\ benefits』|padel\ credit\ benefit_|padel\ credit\ benefits_|padel\ credit\ benefit>|padel\ credit\ benefits>|our\ weekly\ padel\ credit\ benefit|our\ weekly\ padel\ credit\ benefits|our\ monthly\ padel\ credit\ benefit|our\ monthly\ padel\ credit\ benefits|padel\ credit\ benefits\ of\ \$75|weekly\ padel\ credit\ benefits\ package|padel\ credit\ benefit\ for\ casual\ staff|padel\ credit\ benefits\ for\ casual\ staff|padel\ credit\ benefit\ for\ agency\ staff|padel\ credit\ benefits\ for\ agency\ staff|padel\ credit\ benefit\ for\ associates|padel\ credit\ benefits\ for\ associates|padel\ credit\ benefit\ for\ consultants|padel\ credit\ benefits\ for\ consultants|padel\ credit\ benefit\ for\ bar\ staff|padel\ credit\ benefits\ for\ bar\ staff|padel\ credit\ benefit\ for\ leadership|padel\ credit\ benefits\ for\ leadership|padel\ credit\ benefit\ for\ supervisors|padel\ credit\ benefits\ for\ supervisors|padel\ credit\ benefit\ of\ 200\ dollars|padel\ credit\ benefits\ of\ 200\ dollars|padel\ credit\ benefit\ for\ employees\ only|padel\ credit\ benefits\ for\ employees\ only|padel\ credit\ benefit\ up\ to\ \$50|padel\ credit\ benefits\ up\ to\ \$50|padel\ credit\ benefit\ \-\ free|padel\ credit\ benefits\ \-\ free|padel\ credit\ benefit\ starting\ now|padel\ credit\ benefits\ starting\ now|unlimited\ padel\ credit\ benefit|unlimited\ padel\ credit\ benefits|unlimited\ padel\ credit\ benefit\ program|full\ padel\ credit\ benefit|full\ padel\ credit\ benefits|full\ padel\ credit\ benefit\ program|comprehensive\ padel\ credit\ benefit|comprehensive\ padel\ credit\ benefits|comprehensive\ padel\ credit\ benefit\ program|onsite\ padel\ credit\ benefit|onsite\ padel\ credit\ benefits|onsite\ padel\ credit\ benefit\ program|on\-site\ padel\ credit\ benefit|on\-site\ padel\ credit\ benefits|on\-site\ padel\ credit\ benefit\ program|padel\ credit\ benefit\ programme|padel\ credit\ benefits\ programme|padel\ credit\ benefit\ programmes|padel\ credit\ benefit\ \(annual\)|padel\ credit\ benefits\ \(annual\)|padel\ credit\ benefit\ covered|padel\ credit\ benefits\ covered|padel\ credit\ benefit\ upon\ joining|padel\ credit\ benefits\ upon\ joining|padel\ credit\ benefit\ on\ joining|padel\ credit\ benefit\ when\ you\ join|padel\ credit\ benefit\ program:|padel\ credit\ benefit\ program\?|padel\ credit\ benefits\ program:|\*\*padel\ credit\ benefit\ program\*\*|\*padel\ credit\ benefit\ program\*|padel\ credit\ benefit\ deals|padel\ credit\ benefit\ offers|padel\ credit\ benefits\ deals|padel\ credit\ benefits\ offers|padel\ credit\ benefit\ included\?|padel\ credit\ benefits\ included\?|padel\ credit\ benefit\ guaranteed|padel\ credit\ benefits\ guaranteed|padel\ credit\ benefit\ on\ us|padel\ credit\ benefits\ on\ us|padel\ credit\ benefit\ too|padel\ credit\ benefits\ too|padel\ credit\ benefit\ in\ pay|padel\ credit\ benefits\ in\ pay|padel\ credit\ benefit\ \(level\ 2\)|padel\ credit\ benefits\ \(level\ 2\)|padel\ credit\ benefit\ level\ 2|padel\ credit\ benefits\ level\ 2|padel\ credit\ benefit\ \(level\ 3\)|padel\ credit\ benefit\ level\ 3)[.!)]?$/.test(x));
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
