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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:footbag\ voucher\ benefit|footbag\ voucher\ benefit\ program|footbag\ voucher\ provided\ benefit|footbag\ voucher\ allowance\ benefit|footbag\ voucher\ stipend\ benefit|footbag\ voucher\ coverage\ benefit|footbag\ voucher\ perk\ benefit\ program|footbag\ voucher\ access\ benefit\ program|footbag\ voucher\ benefit\ provided|employee\ footbag\ voucher\ benefit|footbag\ voucher\ benefit\ program\ provided|footbag\ voucher\ benefits|footbag\ voucher\ benefit\ included|footbag\ voucher\ benefit\ package|includes\ footbag\ voucher\ benefit|free\ footbag\ voucher\ benefit|footbag\ voucher\ benefit\-program|footbag\-voucher\ benefit\-program|footbag\ voucher\ benefit\ plan|footbag\ voucher\ benefit\ offered|footbag\ voucher\ benefits\ program|footbag\ voucher\-benefit|footbag\-voucher\ benefit|footbag\-voucher\-benefit|footbag\ voucher\-benefit\ program|footbag\ voucher\ benefits\ package|employee\ footbag\ voucher\ benefits|footbag\ voucher\ benefits\ included|footbag\-voucher\ benefits|footbag\ voucher\ benefits\ plan|footbag\ voucher\ benefits\ offered|includes\ footbag\ voucher\ benefits|free\ footbag\ voucher\ benefits|a\ footbag\ voucher\ benefit|the\ footbag\ voucher\ benefit|\(footbag\ voucher\ benefit\)|footbag\ voucher\ benefit\?|footbag\ voucher\ benefit:|footbag–voucher\ benefit|a\ footbag\ voucher\ benefits|the\ footbag\ voucher\ benefits|free\ footbag\ voucher\ benefits\ program|includes\ footbag\ voucher\ benefit\ program|free\ footbag\ voucher\ benefit\ program|footbag\ voucher\ benefit\ available|footbag\ voucher\ benefits\ available|our\ footbag\ voucher\ benefit|with\ footbag\ voucher\ benefit|footbag\ voucher–benefit|footbag\ voucher\ benefit\ for\ employees|footbag\ voucher\ benefits\ for\ employees|footbag\ voucher\ benefit\ for\ staff|footbag\ voucher\ benefits\ for\ staff|footbag\ voucher\ benefit\ for\ all\ staff|footbag\ voucher\ benefits\ for\ all\ staff|footbag—voucher\ benefit|footbag\ voucher—benefit|footbag—voucher\ benefits|footbag\ voucher—benefits|footbag–voucher\ benefits|footbag\ voucher–benefits|footbag\ voucher\-benefits|footbag\-voucher\-benefits|footbag\ voucher\-benefits\ program|footbag\-voucher\ benefits\ program|footbag\ voucher\ benefit\ for\ all\ employees|footbag\ voucher\ benefits\ for\ all\ employees|footbag\-voucher\ benefit\ program|footbag\-voucher\ benefit\ plan|footbag\-voucher\ benefits\ plan|footbag\ voucher\ benefit\ programs|footbag\ voucher\ benefits\ programs|footbag\ voucher\ benefits\-program|footbag–voucher\ benefit\ program|footbag—voucher\ benefit\ program|a\ footbag\ voucher\ benefit\ program|the\ footbag\ voucher\ benefit\ program|a\ footbag\ voucher\ benefits\ program|footbag–voucher–benefit|footbag–voucher–benefits|footbag—voucher—benefit|footbag\ voucher\ benefit\ for\ team|footbag\ voucher\ benefits\ for\ team|footbag\ voucher\ benefit\ for\ the\ team|footbag\ voucher\ benefits\ for\ the\ team|including\ footbag\ voucher\ benefit|including\ footbag\ voucher\ benefits|includes\ a\ footbag\ voucher\ benefit|includes\ the\ footbag\ voucher\ benefit|including\ a\ footbag\ voucher\ benefit|including\ the\ footbag\ voucher\ benefit|your\ footbag\ voucher\ benefit|footbag\ voucher\ benefit\ packages|footbag\ voucher\ benefit\ plans|footbag\ voucher\ benefits\ packages|footbag\ voucher\ benefits\ plans|footbag\ voucher\ benefit\ for\ everyone|footbag\ voucher\ benefits\ for\ everyone|footbag\ voucher\ benefit\ for\ members|footbag\ voucher\ benefit\ for\ workers|footbag—voucher—benefits|footbag\ voucher\ benefit\ for\ team\ members|footbag\ voucher\ benefit\ for\ colleagues|footbag\ voucher\ benefits\ for\ colleagues|footbag\ voucher\ benefit\ for\ teammates|footbag\ voucher\ benefits\ for\ teammates|footbag\ voucher\ benefits\ for\ workers|footbag\ voucher\ benefit\ for\ all\ workers|footbag\ voucher\ benefit\ for\ personnel|footbag\ voucher\ benefits\ for\ personnel|footbag\ voucher\ benefits\ for\ all\ workers|footbag\ voucher\ benefits\ for\ all\ members|footbag\ voucher\ benefit\ for\ all\ members|footbag\ voucher\ benefit\ program\ for\ employees|footbag\ voucher\ benefits\ program\ for\ employees|footbag\ voucher\ benefit\ plan\ for\ staff|footbag\ voucher\ benefits\ plan\ for\ staff|footbag\ voucher\ benefit\ program\ for\ staff|footbag\ voucher\ benefit\ plan\ for\ employees|footbag\ voucher\ benefits\ program\ for\ staff|footbag\ voucher\ benefits\ plan\ for\ employees|footbag\ voucher\ benefit\ for\ our\ staff|footbag\ voucher\ benefits\ for\ our\ staff|footbag\ voucher\ benefit\ for\ our\ team|footbag\ voucher\ benefits\ for\ our\ team|footbag\ voucher\ benefit\ for\ our\ employees|employee\ footbag\ voucher\ benefit\ program|employee\ footbag\ voucher\ benefits\ program|employee\ footbag\ voucher\ benefit\ plan|employees\ footbag\ voucher\ benefit\ program|staff\ footbag\ voucher\ benefit\ program|monthly\ footbag\ voucher\ benefit|monthly\ footbag\ voucher\ benefits|monthly\ footbag\ voucher\ benefit\ program|monthly\ footbag\ voucher\ benefits\ program|monthly\ footbag\ voucher\ benefit\ plan|monthly\ footbag\ voucher\ benefits\ plan|free\ footbag\ voucher\ benefit\ plan|free\ footbag\ voucher\ benefits\ plan|footbag\ voucher\ benefit\ plan\ provided|footbag\ voucher\ benefits\ plan\ provided|footbag\ voucher\ benefit\ package\ provided|our\ footbag\ voucher\ benefits|footbag\-voucher\ benefit\ for\ staff|footbag\-voucher\ benefits\ for\ staff|footbag\-voucher\ benefit\ for\ employees|footbag\-voucher\ benefit\ for\ team|footbag\-voucher\ benefit\ for\ all\ employees|footbag\-voucher\ benefit\ for\ all\ staff|footbag\ voucher\ benefit\ for\ contractors|footbag\ voucher\ benefits\ for\ contractors|footbag\ voucher\ benefit\ scheme|footbag\ voucher\ benefits\ scheme|a\ footbag\-voucher\-benefit|a\ footbag\-voucher\ benefit|a\ footbag\ voucher\-benefit|the\ footbag\-voucher\-benefit|the\ footbag\-voucher\ benefits|the\ footbag\ voucher\-benefits|the\ footbag\-voucher\-benefits|footbag\-voucher\ benefits\ programs|footbag\-voucher\-benefits\ programs|footbag\ voucher\-benefits\ programs|annual\ footbag\ voucher\ benefit|annual\ footbag\ voucher\ benefits|annual\ footbag\ voucher\ benefit\ program|annual\ footbag\ voucher\ benefit\ plan|footbag\ voucher\ benefit\ for\ interns|footbag\ voucher\ benefits\ for\ interns|footbag\ voucher\ benefit\ program\ for\ interns|generous\ footbag\ voucher\ benefit|generous\ footbag\ voucher\ benefits|footbag\ voucher\ benefit\ for\ you|footbag\ voucher\ benefits\ for\ you|with\ a\ footbag\ voucher\ benefit|with\ a\ footbag\ voucher\ benefits|footbag\ voucher\ benefit\ program\ for\ team|footbag\ voucher\ benefits\ program\ for\ team|footbag\ voucher\ benefit\ plan\ for\ team|footbag\ voucher\ benefits\ plan\ for\ team|footbag\ voucher\ benefit\ program\ for\ the\ team|footbag\ voucher\ benefit\ plan\ for\ the\ team|footbag\ voucher\ benefit\ program\ for\ our\ team|footbag\ voucher\ benefit\ plan\ for\ our\ team|footbag\ voucher\ benefit\ package\ for\ team|footbag\ voucher\ benefits\ package\ for\ team|footbag\ voucher\ benefit\ programs\ for\ team|footbag\ voucher\ benefit\ plans\ for\ team|footbag\ voucher\ benefit\ for\ new\ hires|footbag\ voucher\ benefits\ for\ new\ hires|footbag\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ footbag\ voucher\ benefit|quarterly\ footbag\ voucher\ benefits|quarterly\ footbag\ voucher\ benefit\ program|quarterly\ footbag\ voucher\ benefit\ plan|footbag\ vouchers\ benefit|footbag\ vouchers\ benefits|footbag\ voucher\ benefit\ monthly|footbag\ voucher\ benefits\ monthly|wellness\ footbag\ voucher\ benefit|footbag\ voucher\ benefit\.\.\.|footbag\ voucher\ benefit\ program\ for\ all\ employees|footbag\ voucher\ benefit\ plan\ for\ all\ staff|footbag\ voucher\ benefit\ package\ for\ employees|footbag\ voucher\ benefit\ program\ for\ contractors|footbag\ voucher\ benefit\ scheme\ for\ employees|footbag\ voucher\ benefit\ for\ all\ team\ members|footbag\ voucher\ benefit\ available\ for\ employees|footbag\ voucher\ benefit\ included\ for\ staff|footbag\ voucher\ benefit\ stipend|footbag\ voucher\ benefit\ of\ \$100|footbag\ voucher\ benefits\ program\ for\ all\ employees|footbag\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ footbag\ voucher\ benefit|free\ monthly\ footbag\ voucher\ benefits|monthly\ free\ footbag\ voucher\ benefit|free\ weekly\ footbag\ voucher\ benefit|free\ annual\ footbag\ voucher\ benefit|free\ quarterly\ footbag\ voucher\ benefit|weekly\ footbag\ voucher\ benefit|weekly\ footbag\ voucher\ benefits|daily\ footbag\ voucher\ benefit|daily\ footbag\ voucher\ benefits|generous\ footbag\ voucher\ benefit\ program|generous\ footbag\ voucher\ benefits\ program|generous\ footbag\ voucher\ benefit\ plan|generous\ footbag\ voucher\ benefit\ package|monthly\ footbag\ voucher\ benefit\ package|monthly\ footbag\ voucher\ benefits\ package|annual\ footbag\ voucher\ benefit\ package|quarterly\ footbag\ voucher\ benefit\ package|weekly\ footbag\ voucher\ benefit\ package|monthly\ footbag\ voucher\ stipend\ benefit|footbag\ voucher\ benefit\ entitlement|footbag\ voucher\ benefits\ entitlement|footbag\ voucher\ benefit\ offer|footbag\ voucher\ benefits\ offer|footbag\ voucher\ benefit\ perk|footbag\ voucher\ benefits\ perk|footbag\ voucher\ benefit\ available\ for\ staff|footbag\ voucher\ benefit\ \(included\)|footbag\ voucher\ benefits\ \(included\)|free\ footbag\ voucher\ benefit\ for\ staff|free\ footbag\ voucher\ benefits\ for\ staff|free\ footbag\ voucher\ benefit\ for\ employees|free\ footbag\ voucher\ benefits\ for\ employees|free\ footbag\ voucher\ benefit\ for\ team|free\ footbag\ voucher\ benefit\ for\ all\ staff|free\ footbag\ voucher\ benefit\ for\ our\ staff|free\ footbag\ voucher\ benefit\ for\ our\ team|our\ footbag\ voucher\ benefit\ program|our\ footbag\ voucher\ benefits\ program|our\ footbag\ voucher\ benefit\ plan|our\ footbag\ voucher\ benefits\ plan|our\ footbag\ voucher\ benefit\ package|our\ footbag\ voucher\ benefits\ package|your\ footbag\ voucher\ benefit\ program|your\ footbag\ voucher\ benefit\ plan|footbag\ voucher\ benefit\ for\ remote\ staff|footbag\ voucher\ benefits\ for\ remote\ staff|footbag\ voucher\ benefit\ for\ remote\ employees|footbag\ voucher\ benefits\ for\ remote\ employees|footbag\ voucher\ benefit\ for\ remote\ team|footbag\ voucher\ benefit\ for\ remote\ workers|footbag\ voucher\ benefit\ for\ remote\ team\ members|remote\ footbag\ voucher\ benefit|remote\ footbag\ voucher\ benefits|remote\ footbag\ voucher\ benefit\ program|footbag\ voucher\ benefit\ for\ hybrid\ staff|footbag\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ footbag\ voucher\ benefit|footbag\ voucher\ benefit\ for\ on\-site\ staff|staff\ footbag\ voucher\ benefit|staff\ footbag\ voucher\ benefits|footbag\ voucher\ benefit\ schemes|footbag\ voucher\ benefits\ schemes|footbag\ voucher\ benefit\ of\ \$50|footbag\ voucher\ benefits\ of\ \$50|footbag\ voucher\ benefit\ of\ \$25|footbag\ voucher\ benefit\ of\ \$200|monthly\ free\ footbag\ voucher\ benefits|free\ monthly\ footbag\ voucher\ benefit\ program|with\ footbag\ voucher\ benefits|with\ the\ footbag\ voucher\ benefit|with\ the\ footbag\ voucher\ benefits|our\ footbag\ voucher\ benefit\ for\ staff|our\ footbag\ voucher\ benefits\ for\ staff|our\ footbag\ voucher\ benefit\ for\ employees|our\ footbag\ voucher\ benefit\ for\ team|your\ footbag\ voucher\ benefit\ for\ staff|footbag\ voucher\ benefits\ provided|footbag\ voucher\ benefit\ provided\ for\ staff|weekly\ footbag\ voucher\ benefit\ program|weekly\ footbag\ voucher\ benefits\ program|weekly\ footbag\ voucher\ benefit\ plan|daily\ footbag\ voucher\ benefit\ program|footbag\ voucher\ benefit\ for\ part\-timers|footbag\ voucher\ benefits\ for\ part\-timers|footbag\ voucher\ benefit\ for\ part\-time\ staff|footbag\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ footbag\ voucher\ benefit|complimentary\ footbag\ voucher\ benefits|footbag\ voucher\ benefit\ for\ vendors|footbag\ voucher\ benefits\ for\ vendors|footbag\ voucher\ benefit\ onsite|footbag\ voucher\ benefits\ onsite|footbag\ voucher\ benefit\ on\-site|footbag\ voucher\ benefit\ for\ seasonal\ staff|footbag\ voucher\ benefits\ for\ seasonal\ staff|footbag\ voucher\ benefit\ for\ temporary\ staff|footbag\ voucher\ benefits\ for\ temporary\ staff|footbag\ voucher\ benefit\ for\ contract\ staff|footbag\ voucher\ benefits\ for\ contract\ staff|footbag\ voucher\ benefits\ for\ on\-site\ staff|footbag\ voucher\ benefits\ for\ on\-site\ employees|footbag\ voucher\ benefits\ for\ hybrid\ staff|footbag\ voucher\ benefits\ for\ hybrid\ employees|footbag\ voucher\ benefit\ for\ hybrid\ team|footbag\ voucher\ benefits\ for\ hybrid\ team|footbag\ voucher\ benefits\ for\ remote\ workers|footbag\ voucher\ benefit\ for\ on\-site\ team|footbag\ voucher\ benefits\ for\ on\-site\ team|footbag\ voucher\ benefit\ for\ on\-site\ workers|footbag\ voucher\ benefits\ for\ on\-site\ workers|footbag\ voucher\ benefit\ included\ for\ everyone|footbag\ voucher\ benefits\ included\ for\ everyone|footbag\ voucher\ benefit\ \(free\)|footbag\ voucher\ benefits\ \(free\)|footbag\ voucher\ benefit\ for\ seasonal\ employees|footbag\ voucher\ benefit\ for\ temporary\ employees|seasonal\ footbag\ voucher\ benefit|temporary\ footbag\ voucher\ benefit|footbag\ voucher\ benefit\ for\ seasonal\ workers|footbag\ voucher\ benefits\ for\ seasonal\ workers|footbag\ voucher\ benefit\ for\ contract\ workers|footbag\ voucher\ benefits\ for\ contract\ workers|footbag\ voucher\ benefit\ for\ hybrid\ workers|footbag\ voucher\ benefits\ for\ hybrid\ workers|footbag\ voucher\ benefit\ options|footbag\ voucher\ benefits\ options|footbag\ voucher\ benefit\ option|footbag\ voucher\ benefit\ for\ volunteers|footbag\ voucher\ benefits\ for\ volunteers|footbag\ voucher\ benefits\?|footbag\ voucher\ benefits:|footbag\ voucher\ benefits\.|footbag\ voucher\ benefits!|footbag\ voucher\ benefits\)|footbag\ voucher\ benefit\ included\ for\ all|employees\ footbag\ voucher\ benefit|employees\ footbag\ voucher\ benefits|a\ footbag\ voucher\ benefit\ for\ employees|a\ footbag\ voucher\ benefit\ for\ staff|the\ footbag\ voucher\ benefit\ for\ employees|the\ footbag\ voucher\ benefit\ for\ staff|footbag\ voucher\ benefit\ for\ the\ whole\ team|footbag\ voucher\ benefits\ for\ the\ whole\ team|footbag\ voucher\ benefit\ for\ everybody|footbag\ voucher\ benefits\ for\ everybody|paid\ footbag\ voucher\ benefit|paid\ footbag\ voucher\ benefits|footbag\ voucher\ benefit\ reimbursement|footbag\ voucher\ benefits\ reimbursement|footbag\ voucher\ benefit\ for\ new\ staff|footbag\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ footbag\ voucher\ benefit|includes\ generous\ footbag\ voucher\ benefit|footbag\ voucher\ benefit\ for\ new\ employees|footbag\ voucher\ benefits\ for\ new\ employees|footbag\ voucher\ benefit\ for\ all|footbag\ voucher\ benefits\ for\ all|footbag\ voucher\ benefit\ for\ the\ staff|footbag\ voucher\ benefits\ for\ the\ staff|footbag\ voucher\ benefit\ for\ the\ employees|footbag\ voucher\ benefits\ for\ the\ employees|footbag\ voucher\ benefit\ for\ people|footbag\ voucher\ benefits\ for\ people|footbag\ voucher\ benefit\ for\ the\ office|footbag\ voucher\ benefits\ for\ the\ office|offers\ footbag\ voucher\ benefit|offers\ footbag\ voucher\ benefits|footbag\ voucher\ benefit\ at\ no\ cost|footbag\ voucher\ benefits\ at\ no\ cost|footbag\ voucher\ benefit\ annually|footbag\ voucher\ benefits\ annually|footbag\ voucher\ benefit\ yearly|footbag\ voucher\ benefits\ yearly|footbag\ voucher\ benefit\ for\ staff\ members|footbag\ voucher\ benefits\ for\ staff\ members|footbag\ voucher\ benefit\ of\ \$75|footbag\ voucher\ benefit\ of\ \$150|footbag\ voucher\ benefit\ of\ \$1000|yearly\ footbag\ voucher\ benefit|yearly\ footbag\ voucher\ benefits|we\ offer\ a\ footbag\ voucher\ benefit|we\ offer\ footbag\ voucher\ benefit|footbag\ voucher\ benefit\ applies|footbag\ voucher\ benefits\ apply|footbag\ voucher\ benefit\ eligibility|footbag\ voucher\ benefits\ eligibility|footbag\ voucher\ benefit\ for\ freelancers|footbag\ voucher\ benefits\ for\ freelancers|footbag\ voucher\ benefit\ for\ gig\ workers|footbag\ voucher\ benefit\ for\ shift\ workers|footbag\ voucher\ benefit\ for\ night\ staff|footbag\ voucher\ benefit\ for\ weekend\ staff|footbag\ voucher\ benefit\ for\ hourly\ staff|footbag\ voucher\ benefit\ for\ managers|footbag\ voucher\ benefit\ for\ directors|footbag\ voucher\ benefit\ for\ drivers|footbag\ voucher\ benefit\ for\ nurses|footbag\ voucher\ benefit\ for\ trainees|footbag\ voucher\ benefit\ for\ part\-time\ workers|footbag\ voucher\ benefits\ for\ part\-time\ workers|footbag\ voucher\ benefit\ for\ full\-time\ workers|footbag\ voucher\ benefits\ for\ full\-time\ workers|footbag\ voucher\ benefit\ for\ our\ contractors|footbag\ voucher\ benefits\ for\ our\ contractors|footbag\ voucher\ benefit\ of\ \$250|footbag\ voucher\ benefit\ of\ \$300|footbag\ voucher\ benefit\ worth\ \$100|footbag\ voucher\ benefit\ worth\ \$500|footbag\ voucher\ benefit\ up\ to\ \$100|footbag\ voucher\ benefits\ up\ to\ \$100|footbag\ voucher\ benefit\ \(monthly\)|footbag\ voucher\ benefits\ \(monthly\)|footbag\ voucher\ benefit\ \(remote\)|footbag\ voucher\ benefit\ \(for\ employees\)|footbag\ voucher\ benefit\ subsidy|footbag\ voucher\ benefit\ discount|footbag\ voucher\ benefit\ voucher|subsidized\ footbag\ voucher\ benefit|subsidized\ footbag\ voucher\ benefits|company\ footbag\ voucher\ benefit|company\ footbag\ voucher\ benefits|footbag\ voucher\ benefit\ –\ program|footbag\ voucher\ benefit\ –\ included|footbag\ voucher\ benefit!!|footbag\ voucher\ benefits!!|footbag\ voucher\ benefit!\?|footbag\ voucher\ benefit\ for\ students|footbag\ voucher\ benefits\ for\ students|footbag\ voucher\ benefit\ for\ learners|footbag\ voucher\ benefits\ for\ learners|footbag\ voucher\ benefit\ for\ pupils|footbag\ voucher\ benefit\ for\ teachers|footbag\ voucher\ benefit\ for\ parents|footbag\ voucher\ benefit\ for\ graduates|footbag\ voucher\ benefit\ for\ alumni|footbag\ voucher\ benefit\ for\ a\ student|student\ footbag\ voucher\ benefit|student\ footbag\ voucher\ benefits|footbag\ voucher\ benefit\ credit|footbag\ voucher\ benefits\ credit|footbag\ voucher\ benefit\ credits|footbag\ voucher\ benefit\ worth\ \$250|footbag\ voucher\ benefits\ worth\ \$250|footbag\ voucher\ benefit\ worth\ \$50|footbag\ voucher\ benefit\ worth\ \$200|footbag\ voucher\ benefit\ worth\ \$75|footbag\ voucher\ benefit\ worth\ \$150|footbag\ voucher\ benefit\ of\ \$500|footbag\ voucher\ benefits\ of\ \$500|footbag\ voucher\ benefit\ up\ to\ \$250|footbag\ voucher\ benefits\ up\ to\ \$250|footbag\ voucher\ benefit\ allowance|footbag\ voucher\ benefits\ allowance|footbag\ voucher\ benefit\ cashback|footbag\ voucher\ benefit\ rebate|footbag\ voucher\ benefit\ refund|footbag\ voucher\ benefit\-programs|footbag\ voucher\ benefits\-programs|footbag\ voucher\ benefit\-plans|footbag\ voucher\ benefit\-packages|footbag\ voucher\ benefit–program|footbag\ voucher\ benefit–programs|footbag\ voucher\ benefit–plan|footbag\ voucher\ benefit–plans|footbag\ voucher\ benefit–package|footbag\ voucher\ benefit–packages|footbag\ voucher\ benefits–program|footbag\ voucher\ benefits–programs|footbag\ voucher\ benefit—program|footbag\ voucher\ benefit—programs|footbag\ voucher\ benefit—plan|footbag\ voucher\ benefit—package|footbag\ voucher\ benefit\ \(staff\)|footbag\ voucher\ benefits\ \(staff\)|footbag\ voucher\ benefit\ \(employees\)|footbag\ voucher\ benefit\ \(team\)|footbag\ voucher\ benefit\ \(all\ staff\)|footbag\ voucher\ benefit\ \(everyone\)|footbag\ voucher\ benefit\ \(for\ staff\)|no\ footbag\ voucher\ benefit|no\ footbag\ voucher\ benefits|footbag\ voucher\ benefit\ policy|footbag\ voucher\ benefits\ policy|footbag\ voucher\ benefit\ policies|footbag\ voucher\ benefits–plan|footbag\ voucher\ benefits–plans|footbag\ voucher\ benefits–package|footbag\ voucher\ benefits–packages|footbag\ voucher\ benefits—program|footbag\ voucher\ benefits—programs|footbag\ voucher\ benefits—plan|footbag\ voucher\ benefits—plans|footbag\ voucher\ benefits—package|footbag\ voucher\ benefits—packages|footbag\ voucher\ benefit—plans|footbag\ voucher\ benefit—packages|footbag\ voucher\ benefit\-perk|footbag\ voucher\ benefit\-perks|footbag\ voucher\ benefits\-perk|footbag\ voucher\ benefit\-scheme|footbag\ voucher\ benefit\-schemes|footbag\ voucher\ benefit\-option|footbag\ voucher\ benefit\-options|footbag\ voucher\ benefit\-policy|footbag\ voucher\ benefit\-policies|footbag\ voucher\ benefit\-entitlement|footbag\ voucher\ benefit\-reimbursement|footbag\ voucher\ benefit\-stipend|footbag\ voucher\ benefit\-allowance|a\ footbag\ voucher\ benefit\ plan|a\ footbag\ voucher\ benefit\ plans|a\ footbag\ voucher\ benefit\ package|a\ footbag\ voucher\ benefit\ packages|a\ footbag\ voucher\ benefits\ plan|a\ footbag\ voucher\ benefits\ package|a\ footbag\ voucher\ benefit\ perk|a\ footbag\ voucher\ benefit\ scheme|a\ footbag\ voucher\ benefit\ policy|the\ footbag\ voucher\ benefit\ plan|the\ footbag\ voucher\ benefit\ package|the\ footbag\ voucher\ benefits\ plan|the\ footbag\ voucher\ benefits\ package|the\ footbag\ voucher\ benefit\ perk|the\ footbag\ voucher\ benefit\ scheme|footbag\ voucher\ benefit\ today|footbag\ voucher\ benefits\ today|footbag\ voucher\ benefit\ now|footbag\ voucher\ benefits\ now|footbag\ voucher\ benefit\ plan\ today|footbag\ voucher\ benefit\ program\ today|footbag\ voucher\ benefit\ of\ \$400|footbag\ voucher\ benefits\ of\ \$400|footbag\ voucher\ benefit\ worth\ \$400|footbag\ voucher\ benefits\ worth\ \$400|footbag\ voucher\ benefit\ up\ to\ \$400|footbag\ voucher\ benefits\ up\ to\ \$400|footbag\ voucher\ benefit\ of\ \$600|footbag\ voucher\ benefits\ of\ \$600|footbag\ voucher\ benefit\ worth\ \$600|footbag\ voucher\ benefits\ worth\ \$600|footbag\ voucher\ benefit\ up\ to\ \$600|footbag\ voucher\ benefits\ up\ to\ \$600|footbag\ voucher\ benefit\ of\ \$800|footbag\ voucher\ benefits\ of\ \$800|footbag\ voucher\ benefit\ worth\ \$800|footbag\ voucher\ benefits\ worth\ \$800|footbag\ voucher\ benefit\ up\ to\ \$800|footbag\ voucher\ benefits\ up\ to\ \$800|footbag\ voucher\ benefit\ for\ dads|footbag\ voucher\ benefits\ for\ dads|footbag\ voucher\ benefit\ for\ fathers|footbag\ voucher\ benefits\ for\ fathers|footbag\ voucher\ benefits\ for\ parents|footbag\ voucher\ benefit\ for\ crew|footbag\ voucher\ benefits\ for\ crew|footbag\ voucher\ benefit\ for\ aides|footbag\ voucher\ benefits\ for\ aides|footbag\ voucher\ benefit\ for\ temps|footbag\ voucher\ benefits\ for\ temps|footbag\ voucher\ benefit\ for\ helpers|footbag\ voucher\ benefits\ for\ helpers|footbag\ voucher\ benefit\ for\ apprentices|footbag\ voucher\ benefits\ for\ apprentices|footbag\ voucher\ benefit\ for\ applicants|footbag\ voucher\ benefits\ for\ applicants|footbag\ voucher\ benefit\ for\ candidates|footbag\ voucher\ benefits\ for\ candidates|footbag\ voucher\ benefit\ for\ executives|footbag\ voucher\ benefits\ for\ executives|footbag\ voucher\ benefit\ bonus|footbag\ voucher\ benefits\ bonus|footbag\ voucher\ benefit\ grant|footbag\ voucher\ benefits\ grant|footbag\ voucher\ benefit\ points|footbag\ voucher\ benefits\ points|footbag\ voucher\ benefit\ reward|footbag\ voucher\ benefits\ reward|footbag\ voucher\ benefit\ coverage|footbag\ voucher\ benefits\ coverage|footbag\ voucher\ benefit\ fund|footbag\ voucher\ benefits\ fund|footbag\ voucher\ benefit\ support|footbag\ voucher\ benefits\ support|additional\ footbag\ voucher\ benefit|additional\ footbag\ voucher\ benefits|extra\ footbag\ voucher\ benefit|extra\ footbag\ voucher\ benefits|footbag\ voucher\ benefit\ \$400|footbag\ voucher\ benefits\ \$400|footbag\ voucher\ benefit\ \$600|footbag\ voucher\ benefits\ \$600|footbag\ voucher\ benefit\ \$800|footbag\ voucher\ benefits\ \$800|footbag\ voucher\ benefit\ \$900|footbag\ voucher\ benefits\ \$900|footbag\ voucher\ benefit\ of\ \$900|footbag\ voucher\ benefits\ of\ \$900|footbag\ voucher\ benefit\ worth\ \$900|footbag\ voucher\ benefits\ worth\ \$900|footbag\ voucher\ benefit\ up\ to\ \$900|footbag\ voucher\ benefits\ up\ to\ \$900|footbag\ voucher\ benefit\ for\ moms|footbag\ voucher\ benefits\ for\ moms|footbag\ voucher\ benefit\ for\ mothers|footbag\ voucher\ benefits\ for\ mothers|footbag\ voucher\ benefit\ for\ kids|footbag\ voucher\ benefits\ for\ kids|footbag\ voucher\ benefit\ for\ children|footbag\ voucher\ benefits\ for\ children|footbag\ voucher\ benefit\ for\ seniors|footbag\ voucher\ benefits\ for\ seniors|footbag\ voucher\ benefit\ for\ retirees|footbag\ voucher\ benefits\ for\ retirees|footbag\ voucher\ benefit\ for\ veterans|footbag\ voucher\ benefits\ for\ veterans|footbag\ voucher\ benefit\ for\ spouses|footbag\ voucher\ benefits\ for\ spouses|footbag\ voucher\ benefit\ for\ partners|footbag\ voucher\ benefits\ for\ partners|footbag\ voucher\ benefit\ for\ families|footbag\ voucher\ benefits\ for\ families|footbag\ voucher\ benefit\ for\ dependents|footbag\ voucher\ benefits\ for\ dependents|footbag\ voucher\ benefit\ card|footbag\ voucher\ benefits\ card|footbag\ voucher\ benefit\ pass|footbag\ voucher\ benefits\ pass|footbag\ voucher\ benefit\ access|footbag\ voucher\ benefits\ access|footbag\ voucher\ benefit\ entry|footbag\ voucher\ benefits\ entry|footbag\ voucher\ benefit\ \$1000|footbag\ voucher\ benefits\ \$1000|footbag\ voucher\ benefit\ worth\ \$1000|footbag\ voucher\ benefits\ worth\ \$1000|footbag\ voucher\ benefit\ up\ to\ \$1000|footbag\ voucher\ benefits\ up\ to\ \$1000|footbag\ voucher\ benefit\ \$125|footbag\ voucher\ benefits\ \$125|footbag\ voucher\ benefit\ \$175|footbag\ voucher\ benefits\ \$175|footbag\ voucher\ benefit\ for\ grandparents|footbag\ voucher\ benefits\ for\ grandparents|footbag\ voucher\ benefit\ for\ toddlers|footbag\ voucher\ benefits\ for\ toddlers|footbag\ voucher\ benefit\ for\ infants|footbag\ voucher\ benefits\ for\ infants|footbag\ voucher\ benefit\ for\ babies|footbag\ voucher\ benefits\ for\ babies|footbag\ voucher\ benefit\ for\ teens|footbag\ voucher\ benefits\ for\ teens|footbag\ voucher\ benefit\ for\ teenagers|footbag\ voucher\ benefits\ for\ teenagers|footbag\ voucher\ benefit\ for\ adults|footbag\ voucher\ benefits\ for\ adults|footbag\ voucher\ benefit\ for\ women|footbag\ voucher\ benefits\ for\ women|footbag\ voucher\ benefit\ for\ men|footbag\ voucher\ benefits\ for\ men|footbag\ voucher\ benefit\ for\ girls|footbag\ voucher\ benefits\ for\ girls|footbag\ voucher\ benefit\ for\ boys|footbag\ voucher\ benefits\ for\ boys|footbag\ voucher\ benefit\ ticket|footbag\ voucher\ benefits\ ticket|footbag\ voucher\ benefits\ voucher|footbag\ voucher\ benefit\ membership|footbag\ voucher\ benefits\ membership|footbag\ voucher\ benefit\ subscription|footbag\ voucher\ benefits\ subscription|footbag\ voucher\ benefit\ \$1500|footbag\ voucher\ benefits\ \$1500|footbag\ voucher\ benefit\ worth\ \$1500|footbag\ voucher\ benefits\ worth\ \$1500|footbag\ voucher\ benefit\ up\ to\ \$1500|footbag\ voucher\ benefits\ up\ to\ \$1500|footbag\ voucher\ benefit\ \$225|footbag\ voucher\ benefits\ \$225|footbag\ voucher\ benefit\ \$275|footbag\ voucher\ benefits\ \$275|footbag\ voucher\ benefit\ is\ included|footbag\ voucher\ benefits\ are\ included|footbag\ voucher\ benefit\ is\ provided|footbag\ voucher\ benefits\ are\ provided|footbag\ voucher\ benefit\ \-\ included|footbag\ voucher\ benefits\ \-\ included|footbag\ voucher\ benefit\ \-\ provided|footbag\ voucher\ benefits\ \-\ provided|a\ monthly\ footbag\ voucher\ benefit|a\ monthly\ footbag\ voucher\ benefits|the\ monthly\ footbag\ voucher\ benefit|footbag\ voucher\ benefit\ per\ month|footbag\ voucher\ benefits\ per\ month|footbag\ voucher\ benefit\ per\ year|footbag\ voucher\ benefits\ per\ year|footbag\ voucher\ benefit\ \(worth\ \$100\)|footbag\ voucher\ benefits\ \(worth\ \$100\)|footbag\ voucher\ benefit\ \&\ more|footbag\ voucher\ benefits\ \&\ more|footbag\ voucher\ benefit\ from\ day\ one|footbag\ voucher\ benefits\ from\ day\ one|footbag\ voucher\ benefit\ for\ every\ employee|footbag\ voucher\ benefits\ for\ every\ employee|footbag\ voucher\ benefit\ for\ each\ employee|footbag\ voucher\ benefits\ for\ each\ employee|footbag\ voucher\ benefit\ for\ every\ worker|footbag\ voucher\ benefits\ for\ every\ worker|footbag\ voucher\ benefit\ for\ each\ worker|footbag\ voucher\ benefits\ for\ each\ worker|footbag\ voucher\ benefit\ for\ employee|footbag\ voucher\ benefits\ for\ employee|footbag\ voucher\ benefit\ for\ worker|footbag\ voucher\ benefits\ for\ worker|footbag\ voucher\ benefit\ for\ all\ the\ staff|footbag\ voucher\ benefits\ for\ all\ the\ staff|footbag\ voucher\ benefit\ for\ all\ the\ employees|footbag\ voucher\ benefits\ for\ all\ the\ employees|footbag\ voucher\ benefit\ perks|footbag\ voucher\ benefits\ perks|footbag\ voucher\ benefit\ weekly|footbag\ voucher\ benefits\ weekly|footbag\ voucher\ benefit\ \$700|footbag\ voucher\ benefits\ \$700|footbag\ voucher\ benefit\ \$500|footbag\ voucher\ benefits\ \$500|footbag\ voucher\ benefit\ worth\ \$950|footbag\ voucher\ benefits\ worth\ \$950|footbag\ voucher\ benefit\ worth\ \$700|footbag\ voucher\ benefits\ worth\ \$700|footbag\ voucher\ benefit\ up\ to\ \$700|footbag\ voucher\ benefits\ up\ to\ \$700|footbag\ voucher\ benefit\ for\ sons|footbag\ voucher\ benefits\ for\ sons|footbag\ voucher\ benefit\ for\ daughters|footbag\ voucher\ benefits\ for\ daughters|footbag\ voucher\ benefit\ for\ siblings|footbag\ voucher\ benefits\ for\ siblings|footbag\ voucher\ benefit\ for\ brothers|footbag\ voucher\ benefits\ for\ brothers|footbag\ voucher\ benefit\ for\ sisters|footbag\ voucher\ benefits\ for\ sisters|footbag\ voucher\ benefit\ for\ husbands|footbag\ voucher\ benefits\ for\ husbands|footbag\ voucher\ benefit\ for\ wives|footbag\ voucher\ benefits\ for\ wives|footbag\ voucher\ benefit\ for\ grandchildren|footbag\ voucher\ benefits\ for\ grandchildren|footbag\ voucher\ benefit\ for\ nieces|footbag\ voucher\ benefits\ for\ nieces|footbag\ voucher\ benefit\ for\ nephews|footbag\ voucher\ benefits\ for\ nephews|footbag\ voucher\ benefit\ for\ uncles|footbag\ voucher\ benefits\ for\ uncles|footbag\ voucher\ benefit\ for\ aunts|footbag\ voucher\ benefits\ for\ aunts|footbag\ voucher\ benefit\ for\ cousins|footbag\ voucher\ benefits\ for\ cousins|footbag\ voucher\ benefit\ wallet|footbag\ voucher\ benefits\ wallet|footbag\ voucher\ benefit\ gift|footbag\ voucher\ benefits\ gift|footbag\ voucher\ benefit\ coupon|footbag\ voucher\ benefits\ coupon|footbag\ voucher\ benefit\ deal|footbag\ voucher\ benefits\ deal|footbag\ voucher\ benefit\ credit\ card|footbag\ voucher\ benefits\ credit\ card|footbag\ voucher\ benefit\ gift\ card|footbag\ voucher\ benefits\ gift\ card|footbag\ voucher\ benefit\ \$2000|footbag\ voucher\ benefits\ \$2000|footbag\ voucher\ benefit\ worth\ \$2000|footbag\ voucher\ benefits\ worth\ \$2000|footbag\ voucher\ benefit\ up\ to\ \$2000|footbag\ voucher\ benefits\ up\ to\ \$2000|footbag\ voucher\ benefit\ \$325|footbag\ voucher\ benefits\ \$325|footbag\ voucher\ benefit\ \$375|footbag\ voucher\ benefits\ \$375|footbag\ voucher\ benefit…|footbag\ voucher\ benefits…|footbag\ voucher\ benefit\ …|footbag\ voucher\ benefits\ …|footbag\ voucher\ benefit\-|footbag\ voucher\ benefits\-|footbag\ voucher\ benefit\ \-|footbag\ voucher\ benefits\ \-|footbag\ voucher\ benefit–|footbag\ voucher\ benefits–|footbag\ voucher\ benefit—|footbag\ voucher\ benefits—|footbag\ voucher\ benefit\ wallet\ for\ employees|footbag\ voucher\ benefits\ wallet\ for\ employees|footbag\ voucher\ benefit\ wallet\ for\ staff|footbag\ voucher\ benefits\ wallet\ for\ staff|footbag\ voucher\ benefit\ for\ in\-laws|footbag\ voucher\ benefits\ for\ in\-laws|footbag\ voucher\ benefit\ for\ stepchildren|footbag\ voucher\ benefits\ for\ stepchildren|footbag\ voucher\ benefit\ for\ stepkids|footbag\ voucher\ benefits\ for\ stepkids|footbag\ voucher\ benefit\ for\ foster\ children|footbag\ voucher\ benefits\ for\ foster\ children|footbag\ voucher\ benefit\ for\ adopted\ children|footbag\ voucher\ benefits\ for\ adopted\ children|footbag\ voucher\ benefit\ for\ godchildren|footbag\ voucher\ benefits\ for\ godchildren|footbag\ voucher\ benefit\ for\ grandsons|footbag\ voucher\ benefits\ for\ grandsons|footbag\ voucher\ benefit\ for\ granddaughters|footbag\ voucher\ benefits\ for\ granddaughters|footbag\ voucher\ benefit\ for\ great\-grandchildren|footbag\ voucher\ benefits\ for\ great\-grandchildren|footbag\ voucher\ benefit\ for\ parents\-in\-law|footbag\ voucher\ benefits\ for\ parents\-in\-law|footbag\ voucher\ benefit\ for\ mothers\-in\-law|footbag\ voucher\ benefits\ for\ mothers\-in\-law|footbag\ voucher\ benefit\ for\ fathers\-in\-law|footbag\ voucher\ benefits\ for\ fathers\-in\-law|footbag\ voucher\ benefit\ for\ sisters\-in\-law|footbag\ voucher\ benefits\ for\ sisters\-in\-law|footbag\ voucher\ benefit\ for\ brothers\-in\-law|footbag\ voucher\ benefits\ for\ brothers\-in\-law|footbag\ voucher\ benefit\ check|footbag\ voucher\ benefits\ check|footbag\ voucher\ benefit\ payout|footbag\ voucher\ benefits\ payout|footbag\ voucher\ benefit\ app|footbag\ voucher\ benefits\ app|footbag\ voucher\ benefit\ portal|footbag\ voucher\ benefits\ portal|footbag\ voucher\ benefit\ account|footbag\ voucher\ benefits\ account|footbag\ voucher\ benefit\ balance|footbag\ voucher\ benefits\ balance|footbag\ voucher\ benefit\ \$2500|footbag\ voucher\ benefits\ \$2500|footbag\ voucher\ benefit\ worth\ \$2500|footbag\ voucher\ benefits\ worth\ \$2500|footbag\ voucher\ benefit\ up\ to\ \$2500|footbag\ voucher\ benefits\ up\ to\ \$2500|footbag\ voucher\ benefit\ \$100|footbag\ voucher\ benefits\ \$100|footbag\ voucher\ benefit\ \$425|footbag\ voucher\ benefits\ \$425|footbag\ voucher\ benefit\ \$475|footbag\ voucher\ benefits\ \$475|footbag\ voucher\ benefit\ each\ month|footbag\ voucher\ benefits\ each\ month|footbag\ voucher\ benefit\ every\ month|footbag\ voucher\ benefits\ every\ month|footbag\ voucher\ benefit\ each\ year|footbag\ voucher\ benefits\ each\ year|footbag\ voucher\ benefit\ every\ year|footbag\ voucher\ benefits\ every\ year|footbag\ voucher\ benefit\ each\ week|footbag\ voucher\ benefits\ each\ week|footbag\ voucher\ benefit\ every\ week|footbag\ voucher\ benefits\ every\ week|footbag\ voucher\ benefit\ each\ day|footbag\ voucher\ benefits\ each\ day|footbag\ voucher\ benefit\ every\ day|footbag\ voucher\ benefits\ every\ day|footbag\ voucher\ benefit\ per\ week|footbag\ voucher\ benefits\ per\ week|footbag\ voucher\ benefit\ per\ day|footbag\ voucher\ benefits\ per\ day|footbag\ voucher\ benefit;|footbag\ voucher\ benefits;|footbag\ voucher\ benefit,|footbag\ voucher\ benefits,|footbag\ voucher\ benefit\ check\ for\ employees|footbag\ voucher\ benefits\ check\ for\ employees|footbag\ voucher\ benefit\ account\ for\ staff|footbag\ voucher\ benefits\ account\ for\ staff|free\ footbag\ voucher\ benefits\ for\ all\ staff|free\ footbag\ voucher\ benefit\ for\ all\ employees|free\ footbag\ voucher\ benefits\ for\ all\ employees|free\ footbag\ voucher\ benefits\ for\ team|free\ footbag\ voucher\ benefit\ for\ volunteers|free\ footbag\ voucher\ benefits\ for\ volunteers|free\ footbag\ voucher\ benefit\ for\ workers|free\ footbag\ voucher\ benefits\ for\ workers|free\ footbag\ voucher\ benefit\ for\ everyone|free\ footbag\ voucher\ benefits\ for\ everyone|free\ footbag\ voucher\ benefit\ for\ team\ members|free\ footbag\ voucher\ benefits\ for\ team\ members|free\ footbag\ voucher\ benefit\ for\ colleagues|free\ footbag\ voucher\ benefits\ for\ colleagues|includes\ footbag\ voucher\ benefit\ for\ staff|includes\ footbag\ voucher\ benefits\ for\ staff|includes\ footbag\ voucher\ benefit\ for\ employees|includes\ footbag\ voucher\ benefits\ for\ employees|includes\ footbag\ voucher\ benefit\ for\ all\ staff|includes\ footbag\ voucher\ benefits\ for\ all\ staff|includes\ footbag\ voucher\ benefit\ for\ all\ employees|includes\ footbag\ voucher\ benefits\ for\ all\ employees|includes\ footbag\ voucher\ benefit\ for\ team|includes\ footbag\ voucher\ benefits\ for\ team|includes\ footbag\ voucher\ benefit\ for\ volunteers|includes\ footbag\ voucher\ benefits\ for\ volunteers|includes\ footbag\ voucher\ benefit\ for\ workers|includes\ footbag\ voucher\ benefits\ for\ workers|includes\ footbag\ voucher\ benefit\ for\ everyone|includes\ footbag\ voucher\ benefits\ for\ everyone|includes\ footbag\ voucher\ benefit\ for\ team\ members|includes\ footbag\ voucher\ benefits\ for\ team\ members|includes\ footbag\ voucher\ benefit\ for\ colleagues|includes\ footbag\ voucher\ benefits\ for\ colleagues|with\ footbag\ voucher\ benefit\ for\ staff|with\ footbag\ voucher\ benefits\ for\ staff|with\ footbag\ voucher\ benefit\ for\ employees|with\ footbag\ voucher\ benefits\ for\ employees|with\ footbag\ voucher\ benefit\ for\ all\ staff|with\ footbag\ voucher\ benefits\ for\ all\ staff|with\ footbag\ voucher\ benefit\ for\ all\ employees|with\ footbag\ voucher\ benefits\ for\ all\ employees|with\ footbag\ voucher\ benefit\ for\ team|with\ footbag\ voucher\ benefits\ for\ team|with\ footbag\ voucher\ benefit\ for\ volunteers|with\ footbag\ voucher\ benefits\ for\ volunteers|with\ footbag\ voucher\ benefit\ for\ workers|with\ footbag\ voucher\ benefits\ for\ workers|with\ footbag\ voucher\ benefit\ for\ everyone|with\ footbag\ voucher\ benefits\ for\ everyone|with\ footbag\ voucher\ benefit\ for\ team\ members|with\ footbag\ voucher\ benefits\ for\ team\ members|with\ footbag\ voucher\ benefit\ for\ colleagues|with\ footbag\ voucher\ benefits\ for\ colleagues|our\ footbag\ voucher\ benefits\ for\ employees|our\ footbag\ voucher\ benefit\ for\ all\ staff|our\ footbag\ voucher\ benefits\ for\ all\ staff|our\ footbag\ voucher\ benefit\ for\ all\ employees|our\ footbag\ voucher\ benefits\ for\ all\ employees|our\ footbag\ voucher\ benefits\ for\ team|our\ footbag\ voucher\ benefit\ for\ volunteers|our\ footbag\ voucher\ benefits\ for\ volunteers|our\ footbag\ voucher\ benefit\ for\ workers|our\ footbag\ voucher\ benefits\ for\ workers|our\ footbag\ voucher\ benefit\ for\ everyone|our\ footbag\ voucher\ benefits\ for\ everyone|our\ footbag\ voucher\ benefit\ for\ team\ members|our\ footbag\ voucher\ benefits\ for\ team\ members|our\ footbag\ voucher\ benefit\ for\ colleagues|our\ footbag\ voucher\ benefits\ for\ colleagues|your\ footbag\ voucher\ benefits\ for\ staff|your\ footbag\ voucher\ benefit\ for\ employees|your\ footbag\ voucher\ benefits\ for\ employees|your\ footbag\ voucher\ benefit\ for\ all\ staff|your\ footbag\ voucher\ benefits\ for\ all\ staff|your\ footbag\ voucher\ benefit\ for\ all\ employees|your\ footbag\ voucher\ benefits\ for\ all\ employees|your\ footbag\ voucher\ benefit\ for\ team|your\ footbag\ voucher\ benefits\ for\ team|your\ footbag\ voucher\ benefit\ for\ volunteers|your\ footbag\ voucher\ benefits\ for\ volunteers|your\ footbag\ voucher\ benefit\ for\ workers|your\ footbag\ voucher\ benefits\ for\ workers|your\ footbag\ voucher\ benefit\ for\ everyone|your\ footbag\ voucher\ benefits\ for\ everyone|your\ footbag\ voucher\ benefit\ for\ team\ members|your\ footbag\ voucher\ benefits\ for\ team\ members|your\ footbag\ voucher\ benefit\ for\ colleagues|your\ footbag\ voucher\ benefits\ for\ colleagues|footbag\ voucher\ benefit\ for\ widows|footbag\ voucher\ benefits\ for\ widows|footbag\ voucher\ benefit\ for\ widowers|footbag\ voucher\ benefits\ for\ widowers|footbag\ voucher\ benefit\ for\ orphans|footbag\ voucher\ benefits\ for\ orphans|footbag\ voucher\ benefit\ for\ foster\ parents|footbag\ voucher\ benefits\ for\ foster\ parents|footbag\ voucher\ benefit\ for\ single\ parents|footbag\ voucher\ benefits\ for\ single\ parents|footbag\ voucher\ benefit\ for\ new\ parents|footbag\ voucher\ benefits\ for\ new\ parents|footbag\ voucher\ benefit\ for\ expecting\ mothers|footbag\ voucher\ benefits\ for\ expecting\ mothers|footbag\ voucher\ benefit\ for\ pregnant\ women|footbag\ voucher\ benefits\ for\ pregnant\ women|footbag\ voucher\ benefit\ helpline|footbag\ voucher\ benefits\ helpline|footbag\ voucher\ benefit\ hotline|footbag\ voucher\ benefits\ hotline|footbag\ voucher\ benefit\ center|footbag\ voucher\ benefits\ center|footbag\ voucher\ benefit\ centre|footbag\ voucher\ benefits\ centre|footbag\ voucher\ benefit\ office|footbag\ voucher\ benefits\ office|footbag\ voucher\ benefit\ desk|footbag\ voucher\ benefits\ desk|footbag\ voucher\ benefit\ line|footbag\ voucher\ benefits\ line|footbag\ voucher\ benefit\ \$3000|footbag\ voucher\ benefits\ \$3000|footbag\ voucher\ benefit\ worth\ \$3000|footbag\ voucher\ benefits\ worth\ \$3000|footbag\ voucher\ benefit\ up\ to\ \$3000|footbag\ voucher\ benefits\ up\ to\ \$3000|footbag\ voucher\ benefit\ \$525|footbag\ voucher\ benefits\ \$525|footbag\ voucher\ benefit\ \$575|footbag\ voucher\ benefits\ \$575|footbag\ voucher\ benefit\ twice\ a\ month|footbag\ voucher\ benefits\ twice\ a\ month|footbag\ voucher\ benefit\ twice\ a\ year|footbag\ voucher\ benefits\ twice\ a\ year|footbag\ voucher\ benefit\ once\ a\ month|footbag\ voucher\ benefits\ once\ a\ month|footbag\ voucher\ benefit\ once\ a\ year|footbag\ voucher\ benefits\ once\ a\ year|footbag\ voucher\ benefit\.\.|footbag\ voucher\ benefits\.\.|free\ footbag\-voucher\ benefit|free\ footbag\-voucher\ benefits|includes\ footbag\-voucher\ benefit|includes\ footbag\-voucher\ benefits|with\ footbag\-voucher\ benefit|with\ footbag\-voucher\ benefits|our\ footbag\-voucher\ benefit|our\ footbag\-voucher\ benefits|your\ footbag\-voucher\ benefit|your\ footbag\-voucher\ benefits|a\ footbag\-voucher\ benefits|the\ footbag\-voucher\ benefit|monthly\ footbag\-voucher\ benefit|monthly\ footbag\-voucher\ benefits|annual\ footbag\-voucher\ benefit|annual\ footbag\-voucher\ benefits|generous\ footbag\-voucher\ benefit|generous\ footbag\-voucher\ benefits|paid\ footbag\-voucher\ benefit|paid\ footbag\-voucher\ benefits|footbag\-voucher\ benefits\ for\ employees|footbag\-voucher\ benefits\ for\ all\ staff|footbag\-voucher\ benefits\ for\ all\ employees|footbag\-voucher\ benefits\ for\ team|footbag\-voucher\ benefit\ for\ volunteers|footbag\-voucher\ benefits\ for\ volunteers|footbag\-voucher\ benefit\ for\ workers|footbag\-voucher\ benefits\ for\ workers|footbag\-voucher\ benefit\ for\ everyone|footbag\-voucher\ benefits\ for\ everyone|footbag\-voucher\ benefit\ for\ team\ members|footbag\-voucher\ benefits\ for\ team\ members|footbag\-voucher\ benefit\ for\ colleagues|footbag\-voucher\ benefits\ for\ colleagues|footbag\-voucher\ benefit\ for\ contractors|footbag\-voucher\ benefits\ for\ contractors|footbag\-voucher\ benefit\ for\ interns|footbag\-voucher\ benefits\ for\ interns|footbag\-voucher\ benefit\ package|footbag\-voucher\ benefits\ package|footbag\-voucher\ benefit\ scheme|footbag\-voucher\ benefits\ scheme|footbag\-voucher\ benefit\ policy|footbag\-voucher\ benefits\ policy|footbag\-voucher\ benefit\ perk|footbag\-voucher\ benefits\ perk|footbag\-voucher\ benefit\ options|footbag\-voucher\ benefits\ options|footbag\ voucher\ benefit\ \$3500|footbag\ voucher\ benefits\ \$3500|footbag\ voucher\ benefit\ worth\ \$3500|footbag\ voucher\ benefits\ worth\ \$3500|footbag\ voucher\ benefit\ up\ to\ \$3500|footbag\ voucher\ benefits\ up\ to\ \$3500|footbag\ voucher\ benefit\ \$625|footbag\ voucher\ benefits\ \$625|footbag\ voucher\ benefit\ \$675|footbag\ voucher\ benefits\ \$675|footbag\ voucher\ benefit\ for\ stepparents|footbag\ voucher\ benefits\ for\ stepparents|footbag\ voucher\ benefit\ for\ stepmothers|footbag\ voucher\ benefits\ for\ stepmothers|footbag\ voucher\ benefit\ for\ stepfathers|footbag\ voucher\ benefits\ for\ stepfathers|footbag\ voucher\ benefit\ for\ godparents|footbag\ voucher\ benefits\ for\ godparents|footbag\ voucher\ benefit\ for\ godmothers|footbag\ voucher\ benefits\ for\ godmothers|footbag\ voucher\ benefit\ for\ godfathers|footbag\ voucher\ benefits\ for\ godfathers|footbag\ voucher\ benefit\ for\ boyfriends|footbag\ voucher\ benefits\ for\ boyfriends|footbag\ voucher\ benefit\ for\ girlfriends|footbag\ voucher\ benefits\ for\ girlfriends|footbag\ voucher\ benefit\ marketplace|footbag\ voucher\ benefits\ marketplace|footbag\ voucher\ benefit\ store|footbag\ voucher\ benefits\ store|footbag\ voucher\ benefit\ shop|footbag\ voucher\ benefits\ shop|footbag\ voucher\ benefit\ catalog|footbag\ voucher\ benefits\ catalog|footbag\ voucher\ benefit\ catalogue|footbag\ voucher\ benefits\ catalogue|footbag\ voucher\ benefit\ directory|footbag\ voucher\ benefits\ directory|footbag\ voucher\ benefit\ guide|footbag\ voucher\ benefits\ guide|footbag\ voucher\ benefit\ handbook|footbag\ voucher\ benefits\ handbook|footbag\ voucher\ benefit\ every\ other\ month|footbag\ voucher\ benefits\ every\ other\ month|footbag\ voucher\ benefit\ every\ other\ year|footbag\ voucher\ benefits\ every\ other\ year|footbag\ voucher\ benefit\ every\ other\ week|footbag\ voucher\ benefits\ every\ other\ week|footbag\ voucher\ benefit\ twice\ weekly|footbag\ voucher\ benefits\ twice\ weekly|footbag\ voucher\ benefit\ twice\ monthly|footbag\ voucher\ benefits\ twice\ monthly|footbag\ voucher\ benefit\ twice\ yearly|footbag\ voucher\ benefits\ twice\ yearly|footbag\ voucher\ benefit\ once\ weekly|footbag\ voucher\ benefits\ once\ weekly|footbag\ voucher\ benefits\.\.\.|"footbag\ voucher\ benefit"|"footbag\ voucher\ benefits"|'footbag\ voucher\ benefit'|'footbag\ voucher\ benefits'|“footbag\ voucher\ benefit”|“footbag\ voucher\ benefits”|‘footbag\ voucher\ benefit’|‘footbag\ voucher\ benefits’|\[footbag\ voucher\ benefit\]|\[footbag\ voucher\ benefits\]|\{footbag\ voucher\ benefit\}|\{footbag\ voucher\ benefits\}|«footbag\ voucher\ benefit»|«footbag\ voucher\ benefits»|\(footbag\ voucher\ benefit|\(footbag\ voucher\ benefits|\[footbag\ voucher\ benefit|\[footbag\ voucher\ benefits|footbag​\ voucher\ benefit|footbag​\ voucher\ benefits|footbag\ voucher\ bene​fit|footbag\ voucher\ bene​fits|footbag‌\ voucher\ benefit|footbag‌\ voucher\ benefits|footbag\ voucher\ bene‌fit|footbag\ voucher\ bene‌fits|footbag‍\ voucher\ benefit|footbag‍\ voucher\ benefits|footbag\ voucher\ bene‍fit|footbag\ voucher\ bene‍fits|footbag­\ voucher\ benefit|footbag­\ voucher\ benefits|footbag\ voucher\ bene­fit|footbag\ voucher\ bene­fits|footbag⁠\ voucher\ benefit|footbag⁠\ voucher\ benefits|footbag\ voucher\ bene⁠fit|footbag\ voucher\ bene⁠fits|footbag﻿\ voucher\ benefit|footbag﻿\ voucher\ benefits|footbag\ voucher\ bene﻿fit|footbag\ voucher\ bene﻿fits|footbag\ voucher\ benefit\ \&\ perks|footbag\ voucher\ benefits\ \&\ perks|footbag\ voucher\ benefit\ \+\ perks|footbag\ voucher\ benefits\ \+\ perks|footbag\ voucher\ benefit\ \&\ benefits|footbag\ voucher\ benefits\ \&\ benefits|footbag\ voucher\ benefit\ \+\ benefits|footbag\ voucher\ benefits\ \+\ benefits|footbag\ voucher\ benefit\ \&\ extras|footbag\ voucher\ benefits\ \&\ extras|footbag\ voucher\ benefit\ \+\ extras|footbag\ voucher\ benefits\ \+\ extras|plus\ footbag\ voucher\ benefit|plus\ footbag\ voucher\ benefits|plus\ footbag\ voucher\ benefit\ program|plus\ footbag\ voucher\ benefits\ program|also\ footbag\ voucher\ benefit|also\ footbag\ voucher\ benefits|also\ footbag\ voucher\ benefit\ program|also\ footbag\ voucher\ benefits\ program|our\ footbag\ voucher\ benefit\ scheme|our\ footbag\ voucher\ benefits\ scheme|our\ footbag\ voucher\ benefit\ perk|our\ footbag\ voucher\ benefits\ perk|your\ footbag\ voucher\ benefits\ program|your\ footbag\ voucher\ benefits\ plan|your\ footbag\ voucher\ benefit\ package|your\ footbag\ voucher\ benefits\ package|your\ footbag\ voucher\ benefit\ scheme|your\ footbag\ voucher\ benefits\ scheme|your\ footbag\ voucher\ benefit\ perk|your\ footbag\ voucher\ benefits\ perk|the\ footbag\ voucher\ benefits\ program|the\ footbag\ voucher\ benefits\ scheme|the\ footbag\ voucher\ benefits\ perk|a\ footbag\ voucher\ benefits\ scheme|a\ footbag\ voucher\ benefits\ perk|free\ footbag\ voucher\ benefit\ package|free\ footbag\ voucher\ benefits\ package|free\ footbag\ voucher\ benefit\ scheme|free\ footbag\ voucher\ benefits\ scheme|free\ footbag\ voucher\ benefit\ perk|free\ footbag\ voucher\ benefits\ perk|staff\ footbag\ voucher\ benefits\ program|staff\ footbag\ voucher\ benefit\ plan|staff\ footbag\ voucher\ benefits\ plan|staff\ footbag\ voucher\ benefit\ package|staff\ footbag\ voucher\ benefits\ package|staff\ footbag\ voucher\ benefit\ scheme|staff\ footbag\ voucher\ benefits\ scheme|staff\ footbag\ voucher\ benefit\ perk|staff\ footbag\ voucher\ benefits\ perk|employee\ footbag\ voucher\ benefits\ plan|employee\ footbag\ voucher\ benefit\ package|employee\ footbag\ voucher\ benefits\ package|employee\ footbag\ voucher\ benefit\ scheme|employee\ footbag\ voucher\ benefits\ scheme|employee\ footbag\ voucher\ benefit\ perk|employee\ footbag\ voucher\ benefits\ perk|monthly\ footbag\ voucher\ benefit\ scheme|monthly\ footbag\ voucher\ benefits\ scheme|monthly\ footbag\ voucher\ benefit\ perk|monthly\ footbag\ voucher\ benefits\ perk|annual\ footbag\ voucher\ benefits\ program|annual\ footbag\ voucher\ benefits\ plan|annual\ footbag\ voucher\ benefits\ package|annual\ footbag\ voucher\ benefit\ scheme|annual\ footbag\ voucher\ benefits\ scheme|annual\ footbag\ voucher\ benefit\ perk|annual\ footbag\ voucher\ benefits\ perk|generous\ footbag\ voucher\ benefits\ plan|generous\ footbag\ voucher\ benefits\ package|generous\ footbag\ voucher\ benefit\ scheme|generous\ footbag\ voucher\ benefits\ scheme|generous\ footbag\ voucher\ benefit\ perk|generous\ footbag\ voucher\ benefits\ perk|paid\ footbag\ voucher\ benefit\ program|paid\ footbag\ voucher\ benefits\ program|paid\ footbag\ voucher\ benefit\ plan|paid\ footbag\ voucher\ benefits\ plan|paid\ footbag\ voucher\ benefit\ package|paid\ footbag\ voucher\ benefits\ package|paid\ footbag\ voucher\ benefit\ scheme|paid\ footbag\ voucher\ benefits\ scheme|paid\ footbag\ voucher\ benefit\ perk|paid\ footbag\ voucher\ benefits\ perk|includes\ footbag\ voucher\ benefits\ program|includes\ footbag\ voucher\ benefit\ plan|includes\ footbag\ voucher\ benefits\ plan|includes\ footbag\ voucher\ benefit\ package|includes\ footbag\ voucher\ benefits\ package|includes\ footbag\ voucher\ benefit\ scheme|includes\ footbag\ voucher\ benefits\ scheme|includes\ footbag\ voucher\ benefit\ perk|includes\ footbag\ voucher\ benefits\ perk|with\ footbag\ voucher\ benefit\ program|with\ footbag\ voucher\ benefits\ program|with\ footbag\ voucher\ benefit\ plan|with\ footbag\ voucher\ benefits\ plan|with\ footbag\ voucher\ benefit\ package|with\ footbag\ voucher\ benefits\ package|with\ footbag\ voucher\ benefit\ scheme|with\ footbag\ voucher\ benefits\ scheme|with\ footbag\ voucher\ benefit\ perk|with\ footbag\ voucher\ benefits\ perk|footbag\ voucher\ benefit\ for\ fiances|footbag\ voucher\ benefits\ for\ fiances|footbag\ voucher\ benefit\ for\ fiancees|footbag\ voucher\ benefits\ for\ fiancees|footbag\ voucher\ benefit\ for\ roommates|footbag\ voucher\ benefits\ for\ roommates|footbag\ voucher\ benefit\ for\ housemates|footbag\ voucher\ benefits\ for\ housemates|footbag\ voucher\ benefit\ for\ neighbors|footbag\ voucher\ benefits\ for\ neighbors|footbag\ voucher\ benefit\ for\ neighbours|footbag\ voucher\ benefits\ for\ neighbours|footbag\ voucher\ benefit\ for\ guests|footbag\ voucher\ benefits\ for\ guests|footbag\ voucher\ benefit\ for\ visitors|footbag\ voucher\ benefits\ for\ visitors|footbag\ voucher\ benefit\ lounge|footbag\ voucher\ benefits\ lounge|footbag\ voucher\ benefit\ room|footbag\ voucher\ benefits\ room|footbag\ voucher\ benefit\ space|footbag\ voucher\ benefits\ space|footbag\ voucher\ benefit\ area|footbag\ voucher\ benefits\ area|footbag\ voucher\ benefit\ zone|footbag\ voucher\ benefits\ zone|footbag\ voucher\ benefit\ corner|footbag\ voucher\ benefits\ corner|footbag\ voucher\ benefit\ hub|footbag\ voucher\ benefits\ hub|footbag\ voucher\ benefit\ club|footbag\ voucher\ benefits\ club|footbag\ voucher\ benefit\ \$4000|footbag\ voucher\ benefits\ \$4000|footbag\ voucher\ benefit\ worth\ \$4000|footbag\ voucher\ benefits\ worth\ \$4000|footbag\ voucher\ benefit\ up\ to\ \$4000|footbag\ voucher\ benefits\ up\ to\ \$4000|footbag\ voucher\ benefit\ \$725|footbag\ voucher\ benefits\ \$725|footbag\ voucher\ benefit\ \$775|footbag\ voucher\ benefits\ \$775|footbag\ voucher\ benefit\ every\ fortnight|footbag\ voucher\ benefits\ every\ fortnight|footbag\ voucher\ benefit\ fortnightly|footbag\ voucher\ benefits\ fortnightly|footbag\ voucher\ benefit\ biweekly|footbag\ voucher\ benefits\ biweekly|footbag\ voucher\ benefit\ every\ two\ weeks|footbag\ voucher\ benefits\ every\ two\ weeks|footbag\ voucher\ benefit\ every\ two\ months|footbag\ voucher\ benefits\ every\ two\ months|footbag\ voucher\ benefit\~|footbag\ voucher\ benefits\~|footbag\ voucher\ benefit\*|footbag\ voucher\ benefits\*|footbag\ voucher\ benefit\ for\ landlords|footbag\ voucher\ benefits\ for\ landlords|footbag\ voucher\ benefit\ for\ landladies|footbag\ voucher\ benefits\ for\ landladies|footbag\ voucher\ benefit\ for\ tenants|footbag\ voucher\ benefits\ for\ tenants|footbag\ voucher\ benefit\ for\ renters|footbag\ voucher\ benefits\ for\ renters|footbag\ voucher\ benefit\ for\ homeowners|footbag\ voucher\ benefits\ for\ homeowners|footbag\ voucher\ benefit\ for\ residents|footbag\ voucher\ benefits\ for\ residents|footbag\ voucher\ benefit\ for\ occupants|footbag\ voucher\ benefits\ for\ occupants|footbag\ voucher\ benefit\ for\ dwellers|footbag\ voucher\ benefits\ for\ dwellers|footbag\ voucher\ benefit\ for\ lodgers|footbag\ voucher\ benefits\ for\ lodgers|footbag\ voucher\ benefit\ for\ boarders|footbag\ voucher\ benefits\ for\ boarders|footbag\ voucher\ benefit\ arena|footbag\ voucher\ benefits\ arena|footbag\ voucher\ benefit\ stadium|footbag\ voucher\ benefits\ stadium|footbag\ voucher\ benefit\ venue|footbag\ voucher\ benefits\ venue|footbag\ voucher\ benefit\ campus|footbag\ voucher\ benefits\ campus|footbag\ voucher\ benefit\ facility|footbag\ voucher\ benefits\ facility|footbag\ voucher\ benefit\ complex|footbag\ voucher\ benefits\ complex|footbag\ voucher\ benefit\ pavilion|footbag\ voucher\ benefits\ pavilion|footbag\ voucher\ benefit\ terrace|footbag\ voucher\ benefits\ terrace|footbag\ voucher\ benefit\ balcony|footbag\ voucher\ benefits\ balcony|footbag\ voucher\ benefit\ deck|footbag\ voucher\ benefits\ deck|footbag\ voucher\ benefit\ patio|footbag\ voucher\ benefits\ patio|footbag\ voucher\ benefit\ \$4500|footbag\ voucher\ benefits\ \$4500|footbag\ voucher\ benefit\ worth\ \$4500|footbag\ voucher\ benefits\ worth\ \$4500|footbag\ voucher\ benefit\ up\ to\ \$4500|footbag\ voucher\ benefits\ up\ to\ \$4500|footbag\ voucher\ benefit\ \$825|footbag\ voucher\ benefits\ \$825|footbag\ voucher\ benefit\ \$875|footbag\ voucher\ benefits\ \$875|footbag\ voucher\ benefit\ each\ quarter|footbag\ voucher\ benefits\ each\ quarter|footbag\ voucher\ benefit\ per\ quarter|footbag\ voucher\ benefits\ per\ quarter|footbag\ voucher\ benefit\ every\ semester|footbag\ voucher\ benefits\ every\ semester|footbag\ voucher\ benefit\ each\ semester|footbag\ voucher\ benefits\ each\ semester|footbag\ voucher\ benefit\ per\ semester|footbag\ voucher\ benefits\ per\ semester|footbag\ voucher\ benefit\ every\ trimester|footbag\ voucher\ benefits\ every\ trimester|footbag\ voucher\ benefit\^|footbag\ voucher\ benefits\^|footbag\ voucher\ benefit\#|footbag\ voucher\ benefits\#|footbag\ voucher\ benefit@|footbag\ voucher\ benefits@|•footbag\ voucher\ benefit|•footbag\ voucher\ benefits|\*\ footbag\ voucher\ benefit|\*\ footbag\ voucher\ benefits|>\ footbag\ voucher\ benefit|>\ footbag\ voucher\ benefits|—\ footbag\ voucher\ benefit|—\ footbag\ voucher\ benefits|–\ footbag\ voucher\ benefit|–\ footbag\ voucher\ benefits|enjoy\ footbag\ voucher\ benefit|enjoy\ footbag\ voucher\ benefits|enjoy\ footbag\ voucher\ benefit\ program|enjoy\ footbag\ voucher\ benefits\ program|get\ footbag\ voucher\ benefit|get\ footbag\ voucher\ benefits|get\ footbag\ voucher\ benefit\ program|get\ footbag\ voucher\ benefits\ program|receive\ footbag\ voucher\ benefit|receive\ footbag\ voucher\ benefits|receive\ footbag\ voucher\ benefit\ program|receive\ footbag\ voucher\ benefits\ program|offering\ footbag\ voucher\ benefit|offering\ footbag\ voucher\ benefits|offering\ footbag\ voucher\ benefit\ program|offering\ footbag\ voucher\ benefits\ program|providing\ footbag\ voucher\ benefit|providing\ footbag\ voucher\ benefits|providing\ footbag\ voucher\ benefit\ program|providing\ footbag\ voucher\ benefits\ program|featuring\ footbag\ voucher\ benefit|featuring\ footbag\ voucher\ benefits|featuring\ footbag\ voucher\ benefit\ program|featuring\ footbag\ voucher\ benefits\ program|footbag\ voucher\ benefit\ \&\ rewards|footbag\ voucher\ benefits\ \&\ rewards|footbag\ voucher\ benefit\ \+\ rewards|footbag\ voucher\ benefits\ \+\ rewards|footbag\ voucher\ benefit\ \&\ savings|footbag\ voucher\ benefits\ \&\ savings|footbag\ voucher\ benefit\ \+\ savings|footbag\ voucher\ benefits\ \+\ savings|footbag\ voucher\ benefit\ \&\ discounts|footbag\ voucher\ benefits\ \&\ discounts|footbag\ voucher\ benefit\ \+\ discounts|footbag\ voucher\ benefits\ \+\ discounts|‹footbag\ voucher\ benefit›|‹footbag\ voucher\ benefits›|„footbag\ voucher\ benefit“|„footbag\ voucher\ benefits“|〈footbag\ voucher\ benefit〉|〈footbag\ voucher\ benefits〉|​footbag\ voucher\ benefit|​footbag\ voucher\ benefits|footbag\ voucher\ benefit​|footbag\ voucher\ benefits​|⁠footbag\ voucher\ benefit|⁠footbag\ voucher\ benefits|footbag\ voucher\ benefit⁠|footbag\ voucher\ benefits⁠|﻿footbag\ voucher\ benefit|﻿footbag\ voucher\ benefits|footbag\ voucher\ benefit﻿|footbag\ voucher\ benefits﻿|great\ footbag\ voucher\ benefit|great\ footbag\ voucher\ benefits|great\ footbag\ voucher\ benefit\ program|discounted\ footbag\ voucher\ benefit|discounted\ footbag\ voucher\ benefits|discounted\ footbag\ voucher\ benefit\ program|employer\-paid\ footbag\ voucher\ benefit|employer\-paid\ footbag\ voucher\ benefits|employer\-paid\ footbag\ voucher\ benefit\ program|company\-paid\ footbag\ voucher\ benefit|company\-paid\ footbag\ voucher\ benefits|company\-paid\ footbag\ voucher\ benefit\ program|exclusive\ footbag\ voucher\ benefit|exclusive\ footbag\ voucher\ benefits|exclusive\ footbag\ voucher\ benefit\ program|premium\ footbag\ voucher\ benefit|premium\ footbag\ voucher\ benefits|premium\ footbag\ voucher\ benefit\ program|footbag\ voucher\ benefit\ after\ probation|footbag\ voucher\ benefits\ after\ probation|footbag\ voucher\ benefit\ for\ part\-time\ employees|footbag\ voucher\ benefits\ for\ part\-time\ employees|footbag\ voucher\ benefit\ for\ full\-time\ employees|footbag\ voucher\ benefits\ for\ full\-time\ employees|footbag\ voucher\ benefit\?\?|footbag\ voucher\ benefits\?\?|footbag\ voucher\ benefits!\?|footbag\ voucher\ benefit\ for\ customers|footbag\ voucher\ benefits\ for\ customers|footbag\ voucher\ benefit\ for\ clients|footbag\ voucher\ benefits\ for\ clients|footbag\ voucher\ benefits\ for\ members|footbag\ voucher\ benefit\ for\ subscribers|footbag\ voucher\ benefits\ for\ subscribers|footbag\ voucher\ benefit\ for\ patrons|footbag\ voucher\ benefits\ for\ patrons|footbag\ voucher\ benefit\ for\ shoppers|footbag\ voucher\ benefits\ for\ shoppers|footbag\ voucher\ benefit\ for\ buyers|footbag\ voucher\ benefits\ for\ buyers|footbag\ voucher\ benefit\ for\ users|footbag\ voucher\ benefits\ for\ users|footbag\ voucher\ benefit\ studio|footbag\ voucher\ benefits\ studio|footbag\ voucher\ benefit\ gymnasium|footbag\ voucher\ benefits\ gymnasium|footbag\ voucher\ benefit\ courtyard|footbag\ voucher\ benefits\ courtyard|footbag\ voucher\ benefit\ garden|footbag\ voucher\ benefits\ garden|footbag\ voucher\ benefit\ rooftop|footbag\ voucher\ benefits\ rooftop|footbag\ voucher\ benefit\ clubhouse|footbag\ voucher\ benefits\ clubhouse|footbag\ voucher\ benefit\ lodge|footbag\ voucher\ benefits\ lodge|footbag\ voucher\ benefit\ resort|footbag\ voucher\ benefits\ resort|footbag\ voucher\ benefit\ \$5000|footbag\ voucher\ benefits\ \$5000|footbag\ voucher\ benefit\ worth\ \$5000|footbag\ voucher\ benefits\ worth\ \$5000|footbag\ voucher\ benefit\ up\ to\ \$5000|footbag\ voucher\ benefits\ up\ to\ \$5000|footbag\ voucher\ benefit\ \$925|footbag\ voucher\ benefits\ \$925|footbag\ voucher\ benefit\ \$975|footbag\ voucher\ benefits\ \$975|footbag\ voucher\ benefit\ per\ annum|footbag\ voucher\ benefits\ per\ annum|footbag\ voucher\ benefit\ each\ trimester|footbag\ voucher\ benefits\ each\ trimester|footbag\ voucher\ benefit\ per\ trimester|footbag\ voucher\ benefits\ per\ trimester|footbag\ voucher\ benefit\ every\ academic\ year|footbag\ voucher\ benefits\ every\ academic\ year|footbag\ voucher\ benefit\ each\ academic\ year|footbag\ voucher\ benefits\ each\ academic\ year|claim\ footbag\ voucher\ benefit|claim\ footbag\ voucher\ benefits|redeem\ footbag\ voucher\ benefit|redeem\ footbag\ voucher\ benefits|unlock\ footbag\ voucher\ benefit|unlock\ footbag\ voucher\ benefits|access\ footbag\ voucher\ benefit|access\ footbag\ voucher\ benefits|explore\ footbag\ voucher\ benefit|explore\ footbag\ voucher\ benefits|discover\ footbag\ voucher\ benefit|discover\ footbag\ voucher\ benefits|footbag\ voucher\ benefit\ \&\ bonuses|footbag\ voucher\ benefits\ \&\ bonuses|footbag\ voucher\ benefit\ \+\ bonuses|footbag\ voucher\ benefits\ \+\ bonuses|footbag\ voucher\ benefit\ \&\ offers|footbag\ voucher\ benefits\ \&\ offers|footbag\ voucher\ benefit\ \+\ offers|footbag\ voucher\ benefits\ \+\ offers|footbag\ voucher\ benefit\ \&\ deals|footbag\ voucher\ benefits\ \&\ deals|footbag\ voucher\ benefit\ \+\ deals|footbag\ voucher\ benefits\ \+\ deals|《footbag\ voucher\ benefit》|《footbag\ voucher\ benefits》|「footbag\ voucher\ benefit」|「footbag\ voucher\ benefits」|【footbag\ voucher\ benefit】|【footbag\ voucher\ benefits】|footbag\ voucher\ benefit%|footbag\ voucher\ benefits%|amazing\ footbag\ voucher\ benefit|amazing\ footbag\ voucher\ benefits|amazing\ footbag\ voucher\ benefit\ program|wonderful\ footbag\ voucher\ benefit|wonderful\ footbag\ voucher\ benefits|wonderful\ footbag\ voucher\ benefit\ program|outstanding\ footbag\ voucher\ benefit|outstanding\ footbag\ voucher\ benefits|outstanding\ footbag\ voucher\ benefit\ program|exceptional\ footbag\ voucher\ benefit|exceptional\ footbag\ voucher\ benefits|exceptional\ footbag\ voucher\ benefit\ program|special\ footbag\ voucher\ benefit|special\ footbag\ voucher\ benefits|special\ footbag\ voucher\ benefit\ program|unique\ footbag\ voucher\ benefit|unique\ footbag\ voucher\ benefits|unique\ footbag\ voucher\ benefit\ program|\$200\ footbag\ voucher\ benefit|\$200\ footbag\ voucher\ benefits|\$500\ footbag\ voucher\ benefit|\$500\ footbag\ voucher\ benefits|footbag\ voucher\ benefit\ up\ to\ \$500|footbag\ voucher\ benefits\ up\ to\ \$500|footbag\ voucher\ benefit\ on\ fridays|footbag\ voucher\ benefits\ on\ fridays|footbag\ voucher\ benefit\ on\ weekends|footbag\ voucher\ benefits\ on\ weekends|footbag\ voucher\ benefit\ every\ friday|footbag\ voucher\ benefit\ each\ friday|footbag\ voucher\ benefit\ for\ athletes|footbag\ voucher\ benefits\ for\ athletes|footbag\ voucher\ benefit\ for\ players|footbag\ voucher\ benefits\ for\ players|footbag\ voucher\ benefit\ for\ coaches|footbag\ voucher\ benefits\ for\ coaches|footbag\ voucher\ benefit\ for\ referees|footbag\ voucher\ benefits\ for\ referees|footbag\ voucher\ benefit\ for\ spectators|footbag\ voucher\ benefits\ for\ spectators|footbag\ voucher\ benefit\ for\ fans|footbag\ voucher\ benefits\ for\ fans|footbag\ voucher\ benefit\ for\ supporters|footbag\ voucher\ benefits\ for\ supporters|footbag\ voucher\ benefit\ field|footbag\ voucher\ benefits\ field|footbag\ voucher\ benefit\ court|footbag\ voucher\ benefits\ court|footbag\ voucher\ benefit\ pitch|footbag\ voucher\ benefits\ pitch|footbag\ voucher\ benefit\ rink|footbag\ voucher\ benefits\ rink|footbag\ voucher\ benefit\ pool|footbag\ voucher\ benefits\ pool|footbag\ voucher\ benefit\ track|footbag\ voucher\ benefits\ track|footbag\ voucher\ benefit\ trail|footbag\ voucher\ benefits\ trail|footbag\ voucher\ benefit\ beach|footbag\ voucher\ benefits\ beach|footbag\ voucher\ benefit\ \$5500|footbag\ voucher\ benefits\ \$5500|footbag\ voucher\ benefit\ worth\ \$5500|footbag\ voucher\ benefits\ worth\ \$5500|footbag\ voucher\ benefit\ up\ to\ \$5500|footbag\ voucher\ benefits\ up\ to\ \$5500|footbag\ voucher\ benefit\ \$1025|footbag\ voucher\ benefits\ \$1025|footbag\ voucher\ benefit\ \$1075|footbag\ voucher\ benefits\ \$1075|footbag\ voucher\ benefit\ each\ season|footbag\ voucher\ benefits\ each\ season|footbag\ voucher\ benefit\ per\ season|footbag\ voucher\ benefits\ per\ season|footbag\ voucher\ benefit\ every\ term|footbag\ voucher\ benefits\ every\ term|footbag\ voucher\ benefit\ each\ term|footbag\ voucher\ benefits\ each\ term|footbag\ voucher\ benefit\ per\ term|footbag\ voucher\ benefits\ per\ term|join\ footbag\ voucher\ benefit|join\ footbag\ voucher\ benefits|try\ footbag\ voucher\ benefit|try\ footbag\ voucher\ benefits|book\ footbag\ voucher\ benefit|book\ footbag\ voucher\ benefits|reserve\ footbag\ voucher\ benefit|reserve\ footbag\ voucher\ benefits|schedule\ footbag\ voucher\ benefit|schedule\ footbag\ voucher\ benefits|attend\ footbag\ voucher\ benefit|attend\ footbag\ voucher\ benefits|footbag\ voucher\ benefit\ \&\ prizes|footbag\ voucher\ benefits\ \&\ prizes|footbag\ voucher\ benefit\ \+\ prizes|footbag\ voucher\ benefits\ \+\ prizes|footbag\ voucher\ benefit\ \&\ gifts|footbag\ voucher\ benefits\ \&\ gifts|footbag\ voucher\ benefit\ \+\ gifts|footbag\ voucher\ benefits\ \+\ gifts|footbag\ voucher\ benefit\ \&\ treats|footbag\ voucher\ benefits\ \&\ treats|footbag\ voucher\ benefit\ \+\ treats|footbag\ voucher\ benefits\ \+\ treats|〔footbag\ voucher\ benefit〕|〔footbag\ voucher\ benefits〕|『footbag\ voucher\ benefit』|『footbag\ voucher\ benefits』|footbag\ voucher\ benefit_|footbag\ voucher\ benefits_|footbag\ voucher\ benefit>|footbag\ voucher\ benefits>|our\ weekly\ footbag\ voucher\ benefit|our\ weekly\ footbag\ voucher\ benefits|our\ monthly\ footbag\ voucher\ benefit|our\ monthly\ footbag\ voucher\ benefits|footbag\ voucher\ benefits\ of\ \$75|weekly\ footbag\ voucher\ benefits\ package|footbag\ voucher\ benefit\ for\ casual\ staff|footbag\ voucher\ benefits\ for\ casual\ staff|footbag\ voucher\ benefit\ for\ agency\ staff|footbag\ voucher\ benefits\ for\ agency\ staff|footbag\ voucher\ benefit\ for\ associates|footbag\ voucher\ benefits\ for\ associates|footbag\ voucher\ benefit\ for\ consultants|footbag\ voucher\ benefits\ for\ consultants|footbag\ voucher\ benefit\ for\ bar\ staff|footbag\ voucher\ benefits\ for\ bar\ staff|footbag\ voucher\ benefit\ for\ leadership|footbag\ voucher\ benefits\ for\ leadership|footbag\ voucher\ benefit\ for\ supervisors|footbag\ voucher\ benefits\ for\ supervisors|footbag\ voucher\ benefit\ of\ 200\ dollars|footbag\ voucher\ benefits\ of\ 200\ dollars|footbag\ voucher\ benefit\ for\ employees\ only|footbag\ voucher\ benefits\ for\ employees\ only|footbag\ voucher\ benefit\ up\ to\ \$50|footbag\ voucher\ benefits\ up\ to\ \$50|footbag\ voucher\ benefit\ \$50|footbag\ voucher\ benefits\ \$50|footbag\ voucher\ benefit\ \-\ free|footbag\ voucher\ benefits\ \-\ free|footbag\ voucher\ benefit\ starting\ now|footbag\ voucher\ benefits\ starting\ now|unlimited\ footbag\ voucher\ benefit|unlimited\ footbag\ voucher\ benefits|unlimited\ footbag\ voucher\ benefit\ program|full\ footbag\ voucher\ benefit|full\ footbag\ voucher\ benefits|full\ footbag\ voucher\ benefit\ program|comprehensive\ footbag\ voucher\ benefit|comprehensive\ footbag\ voucher\ benefits|comprehensive\ footbag\ voucher\ benefit\ program|onsite\ footbag\ voucher\ benefit|onsite\ footbag\ voucher\ benefits|onsite\ footbag\ voucher\ benefit\ program|on\-site\ footbag\ voucher\ benefit|on\-site\ footbag\ voucher\ benefits|on\-site\ footbag\ voucher\ benefit\ program|footbag\ voucher\ benefit\ programme|footbag\ voucher\ benefits\ programme|footbag\ voucher\ benefit\ programmes|footbag\ voucher\ benefit\ \(annual\)|footbag\ voucher\ benefits\ \(annual\)|footbag\ voucher\ benefit\ covered|footbag\ voucher\ benefits\ covered|footbag\ voucher\ benefit\ upon\ joining|footbag\ voucher\ benefits\ upon\ joining|footbag\ voucher\ benefit\ on\ joining|footbag\ voucher\ benefit\ when\ you\ join|footbag\ voucher\ benefit\ program:|footbag\ voucher\ benefit\ program\?|footbag\ voucher\ benefits\ program:|\*\*footbag\ voucher\ benefit\ program\*\*|\*footbag\ voucher\ benefit\ program\*|footbag\ voucher\ benefit\ deals|footbag\ voucher\ benefit\ offers|footbag\ voucher\ benefits\ deals|footbag\ voucher\ benefits\ offers|footbag\ voucher\ benefit\ included\?|footbag\ voucher\ benefits\ included\?|footbag\ voucher\ benefit\ guaranteed|footbag\ voucher\ benefits\ guaranteed|footbag\ voucher\ benefit\ on\ us|footbag\ voucher\ benefits\ on\ us|footbag\ voucher\ benefit\ too|footbag\ voucher\ benefits\ too|footbag\ voucher\ benefit\ in\ pay|footbag\ voucher\ benefits\ in\ pay|footbag\ voucher\ benefit\ \(level\ 2\)|footbag\ voucher\ benefits\ \(level\ 2\)|footbag\ voucher\ benefit\ level\ 2|footbag\ voucher\ benefits\ level\ 2|footbag\ voucher\ benefit\ \(level\ 3\)|footbag\ voucher\ benefit\ level\ 3|footbag\ voucher\ benefit\ \(optional\)|footbag\ voucher\ benefits\ \(optional\)|footbag\ voucher\ benefit\ \(voluntary\)|footbag\ voucher\ benefits\ \(voluntary\)|footbag\ voucher\ benefit\ \(elective\)|footbag\ voucher\ benefits\ \(elective\)|footbag\ voucher\ benefit\ \(extra\)|footbag\ voucher\ benefits\ \(extra\)|footbag\ voucher\ benefit\ \(bonus\)|footbag\ voucher\ benefits\ \(bonus\)|footbag\ voucher\ benefit\ \(additional\)|footbag\ voucher\ benefits\ \(additional\)|footbag\ voucher\ benefit\ \(available\)|footbag\ voucher\ benefits\ \(available\)|footbag\ voucher\ benefit\ \(offered\)|footbag\ voucher\ benefits\ \(offered\)|footbag\ voucher\ benefit\ \(provided\)|footbag\ voucher\ benefits\ \(provided\)|footbag\ voucher\ benefit\ \(complimentary\)|footbag\ voucher\ benefits\ \(complimentary\)|footbag\ voucher\ benefit\ \(free\ of\ charge\)|footbag\ voucher\ benefits\ \(free\ of\ charge\)|footbag\ voucher\ benefit\ \(at\ no\ cost\)|footbag\ voucher\ benefits\ \(at\ no\ cost\)|footbag\ voucher\ benefit\ \(where\ applicable\)|footbag\ voucher\ benefits\ \(where\ applicable\)|footbag\ voucher\ benefit\ \(subject\ to\ availability\)|footbag\ voucher\ benefits\ \(subject\ to\ availability\)|footbag\ voucher\ benefit\ \(terms\ apply\)|footbag\ voucher\ benefits\ \(terms\ apply\)|footbag\ voucher\ benefit\ optional|footbag\ voucher\ benefits\ optional|optional\ footbag\ voucher\ benefit|optional\ footbag\ voucher\ benefits|footbag\ voucher\ optional\ benefit|footbag\ voucher\ optional\ benefits|footbag\ voucher\ benefit\ as\ an\ extra|footbag\ voucher\ benefits\ as\ an\ extra|footbag\ voucher\ benefit\ as\ a\ bonus|footbag\ voucher\ benefits\ as\ a\ bonus|footbag\ voucher\ benefit\ where\ applicable|footbag\ voucher\ benefits\ where\ applicable|footbag\ voucher\ benefit\ subject\ to\ availability|footbag\ voucher\ benefits\ subject\ to\ availability|footbag\ voucher\ benefit\ terms\ apply|footbag\ voucher\ benefits\ terms\ apply|footbag\ voucher\ benefit\ at\ no\ extra\ cost|footbag\ voucher\ benefits\ at\ no\ extra\ cost|footbag\ voucher\ benefit\ free\ of\ charge|footbag\ voucher\ benefits\ free\ of\ charge|footbag\ voucher\ benefit\ at\ no\ charge|footbag\ voucher\ benefits\ at\ no\ charge|footbag\ voucher\ benefit\ as\ part\ of\ compensation|footbag\ voucher\ benefits\ as\ part\ of\ compensation|footbag\ voucher\ benefit\ available\ now|footbag\ voucher\ benefits\ available\ now|footbag\ voucher\ benefit\ to\ employees|footbag\ voucher\ benefits\ to\ employees|footbag\ voucher\ benefit\ offering|footbag\ voucher\ benefits\ offering|footbag\ voucher\ benefit\ as\ well|footbag\ voucher\ benefits\ as\ well|footbag\ voucher\ benefit\ daily|footbag\ voucher\ benefits\ daily|footbag\ voucher\ benefit\ at\ work|footbag\ voucher\ benefits\ at\ work|footbag\ voucher\ benefit\ on\ site|footbag\ voucher\ benefits\ on\ site|footbag\ voucher\ benefit\ program\ at\ work|footbag\ voucher\ benefit\ program\ on\ site|footbag\ voucher\ benefit—included|footbag\ voucher\ benefits—included|footbag\ voucher\ benefit\ \&\ program|footbag\ voucher\ benefits\ \&\ program|footbag\ voucher\ benefit\ \(no\ cost\)|footbag\ voucher\ benefits\ \(no\ cost\)|footbag\ voucher\ benefit\ for\ the\ season|footbag\ voucher\ benefits\ for\ the\ season|footbag\ voucher\ benefit\ annual|footbag\ voucher\ benefits\ annual|eligible\ for\ footbag\ voucher\ benefit|eligible\ for\ footbag\ voucher\ benefits|footbag\ voucher\ benefit\ eligible|footbag\ voucher\ benefits\ eligible|free\ footbag\ voucher\ benefit\ \(optional\)|free\ footbag\ voucher\ benefits\ \(optional\)|footbag\ voucher\ benefit\ \(perk\)|footbag\ voucher\ benefits\ \(perk\)|footbag\ voucher\ benefit\ \(yearly\)|footbag\ voucher\ benefits\ \(yearly\)|footbag\ voucher\ benefit\ \(seasonal\)|footbag\ voucher\ benefits\ \(seasonal\)|footbag\ voucher\ benefit\ \(unlimited\)|footbag\ voucher\ benefits\ \(unlimited\)|footbag\ voucher\ benefit\ \(for\ all\)|footbag\ voucher\ benefits\ \(for\ all\)|footbag\ voucher\ benefit\ \(season\)|footbag\ voucher\ benefits\ \(season\)|footbag\ voucher\ benefit\ for\ cousin|footbag\ voucher\ benefits\ for\ cousin|footbag\ voucher\ benefit\ for\ son|footbag\ voucher\ benefits\ for\ son|footbag\ voucher\ benefit\ for\ daughter|footbag\ voucher\ benefits\ for\ daughter|footbag\ voucher\ benefit\ for\ brother|footbag\ voucher\ benefits\ for\ brother|footbag\ voucher\ benefit\ for\ sister|footbag\ voucher\ benefits\ for\ sister|footbag\ voucher\ benefit\ for\ husband|footbag\ voucher\ benefits\ for\ husband|footbag\ voucher\ benefit\ for\ wife|footbag\ voucher\ benefits\ for\ wife|footbag\ voucher\ benefit\ for\ niece|footbag\ voucher\ benefits\ for\ niece|footbag\ voucher\ benefit\ for\ nephew|footbag\ voucher\ benefits\ for\ nephew|footbag\ voucher\ benefit\ for\ uncle|footbag\ voucher\ benefits\ for\ uncle|footbag\ voucher\ benefit\ for\ aunt|footbag\ voucher\ benefits\ for\ aunt|footbag\ voucher\ benefit\ for\ grandchild|footbag\ voucher\ benefits\ for\ grandchild|footbag\ voucher\ benefit\ for\ sibling|footbag\ voucher\ benefits\ for\ sibling|footbag\ voucher\ benefit\ for\ parent|footbag\ voucher\ benefits\ for\ parent|footbag\ voucher\ benefit\ for\ mother|footbag\ voucher\ benefits\ for\ mother|footbag\ voucher\ benefit\ for\ father|footbag\ voucher\ benefits\ for\ father|footbag\ voucher\ benefit\ for\ child|footbag\ voucher\ benefits\ for\ child|footbag\ voucher\ benefit\ for\ spouse|footbag\ voucher\ benefits\ for\ spouse|footbag\ voucher\ benefit\ for\ partner|footbag\ voucher\ benefits\ for\ partner|footbag\ voucher\ benefit\ for\ dependent|footbag\ voucher\ benefits\ for\ dependent|footbag\ voucher\ benefit\ for\ retiree|footbag\ voucher\ benefits\ for\ retiree|footbag\ voucher\ benefit\ for\ veteran|footbag\ voucher\ benefits\ for\ veteran|footbag\ voucher\ benefit\ for\ senior|footbag\ voucher\ benefits\ for\ senior|footbag\ voucher\ benefit\ for\ grandparent|footbag\ voucher\ benefits\ for\ grandparent|footbag\ voucher\ benefit\ for\ toddler|footbag\ voucher\ benefits\ for\ toddler|footbag\ voucher\ benefit\ for\ infant|footbag\ voucher\ benefits\ for\ infant|footbag\ voucher\ benefit\ for\ baby|footbag\ voucher\ benefits\ for\ baby|footbag\ voucher\ benefit\ for\ teen|footbag\ voucher\ benefits\ for\ teen|footbag\ voucher\ benefit\ for\ teenager|footbag\ voucher\ benefits\ for\ teenager|footbag\ voucher\ benefit\ for\ adult|footbag\ voucher\ benefits\ for\ adult|footbag\ voucher\ benefit\ for\ woman|footbag\ voucher\ benefits\ for\ woman|footbag\ voucher\ benefit\ for\ man|footbag\ voucher\ benefits\ for\ man|footbag\ voucher\ benefit\ for\ girl|footbag\ voucher\ benefits\ for\ girl|footbag\ voucher\ benefit\ for\ boy|footbag\ voucher\ benefits\ for\ boy|footbag\ voucher\ benefit\ for\ your\ family|footbag\ voucher\ benefits\ for\ your\ family|footbag\ voucher\ benefit\ for\ family|footbag\ voucher\ benefits\ for\ family|footbag\ voucher\ benefit\ for\ your\ friends|footbag\ voucher\ benefits\ for\ your\ friends|footbag\ voucher\ benefit\ program\ included|footbag\ voucher\ benefits\ program\ included|footbag\ voucher\ benefit\ package\ included|footbag\ voucher\ benefits\ package\ included|footbag\ voucher\ benefit\ plan\ included|footbag\ voucher\ benefits\ plan\ included|footbag\ voucher\ benefit\ for\ coworkers|footbag\ voucher\ benefits\ for\ coworkers|footbag\ voucher\ benefit\ for\ co\-workers|footbag\ voucher\ benefits\ for\ co\-workers|footbag\ voucher\ benefit\ for\ coworker|footbag\ voucher\ benefits\ for\ coworker|footbag\ voucher\ benefit\ tomorrow|footbag\ voucher\ benefits\ tomorrow|footbag\ voucher\ benefit\ forever|footbag\ voucher\ benefits\ forever|footbag\ voucher\ benefit\ plus|footbag\ voucher\ benefits\ plus|footbag\ voucher\ benefit\ tonight|footbag\ voucher\ benefits\ tonight|footbag\ voucher\ benefit\ always|footbag\ voucher\ benefits\ always|footbag\ voucher\ benefit\ gym|footbag\ voucher\ benefits\ gym|footbag\ voucher\ benefit\ \(gym\)|footbag\ voucher\ benefits\ \(gym\)|footbag\ voucher\ benefit\ for\ friend|footbag\ voucher\ benefits\ for\ friend|footbag\ voucher\ benefit\ for\ friends|footbag\ voucher\ benefits\ for\ friends|footbag\ voucher\ benefit\ for\ grandma|footbag\ voucher\ benefits\ for\ grandma|footbag\ voucher\ benefit\ for\ grandpa|footbag\ voucher\ benefits\ for\ grandpa|footbag\ voucher\ benefit\ for\ roommate|footbag\ voucher\ benefits\ for\ roommate|footbag\ voucher\ benefit\ for\ boyfriend|footbag\ voucher\ benefits\ for\ boyfriend|footbag\ voucher\ benefit\ for\ girlfriend|footbag\ voucher\ benefits\ for\ girlfriend|footbag\ voucher\ benefit\ of\ \$650|footbag\ voucher\ benefits\ of\ \$650|footbag\ voucher\ benefit\ worth\ \$650|footbag\ voucher\ benefits\ worth\ \$650|footbag\ voucher\ benefit\ up\ to\ \$650|footbag\ voucher\ benefits\ up\ to\ \$650|footbag\ voucher\ benefit\ \$650|footbag\ voucher\ benefits\ \$650|footbag\ voucher\ benefit\ of\ \$750|footbag\ voucher\ benefits\ of\ \$750|footbag\ voucher\ benefit\ worth\ \$750|footbag\ voucher\ benefits\ worth\ \$750|footbag\ voucher\ benefit\ up\ to\ \$750|footbag\ voucher\ benefits\ up\ to\ \$750|footbag\ voucher\ benefit\ \$750|footbag\ voucher\ benefits\ \$750|footbag\ voucher\ benefit\ of\ \$850|footbag\ voucher\ benefits\ of\ \$850|footbag\ voucher\ benefit\ worth\ \$850|footbag\ voucher\ benefits\ worth\ \$850|footbag\ voucher\ benefit\ up\ to\ \$850|footbag\ voucher\ benefits\ up\ to\ \$850|footbag\ voucher\ benefit\ \$850|footbag\ voucher\ benefits\ \$850|footbag\ voucher\ benefit\ \(pool\)|footbag\ voucher\ benefits\ \(pool\)|footbag\ voucher\ benefit\ \(court\)|footbag\ voucher\ benefits\ \(court\)|footbag\ voucher\ benefit\ \(field\)|footbag\ voucher\ benefits\ \(field\)|footbag\ voucher\ benefit\ \(track\)|footbag\ voucher\ benefits\ \(track\)|footbag\ voucher\ benefit\ \(rink\)|footbag\ voucher\ benefits\ \(rink\)|footbag\ voucher\ benefit\ \(studio\)|footbag\ voucher\ benefits\ \(studio\)|footbag\ voucher\ benefit"|footbag\ voucher\ benefits"|footbag\ voucher\ benefit'|footbag\ voucher\ benefits'|footbag\ voucher\ benefit\]|footbag\ voucher\ benefits\]|footbag\ voucher\ benefit\}|footbag\ voucher\ benefits\}|footbag\ voucher\ benefit”|footbag\ voucher\ benefits”|footbag\ voucher\ benefit’|footbag\ voucher\ benefits’|footbag\ voucher\ benefit»|footbag\ voucher\ benefits»|employer\ footbag\ voucher\ benefit|employer\ footbag\ voucher\ benefits|footbag\ voucher\ benefit\ paid|footbag\ voucher\ benefits\ paid|footbag\ voucher\ benefit\ quarterly|footbag\ voucher\ benefits\ quarterly|footbag\ voucher\ benefit\ 2x\ a\ month|footbag\ voucher\ benefits\ 2x\ a\ month|footbag\ voucher\ benefit\ 2x\ per\ month|footbag\ voucher\ benefits\ 2x\ per\ month|footbag\ voucher\ benefit\ 2x\ monthly|footbag\ voucher\ benefits\ 2x\ monthly|\-\ footbag\ voucher\ benefit|\-\ footbag\ voucher\ benefits|•\ footbag\ voucher\ benefit|•\ footbag\ voucher\ benefits|·\ footbag\ voucher\ benefit|·\ footbag\ voucher\ benefits|footbag\ voucher\ benefit\ —|footbag\ voucher\ benefits\ —|footbag\ voucher\ benefit\ •|footbag\ voucher\ benefits\ •|footbag\ voucher\ benefit\ \(sauna\)|footbag\ voucher\ benefits\ \(sauna\)|footbag\ voucher\ benefit\ \(spa\)|footbag\ voucher\ benefits\ \(spa\)|footbag\ voucher\ benefit\ sauna|footbag\ voucher\ benefits\ sauna|footbag\ voucher\ benefit\ spa|footbag\ voucher\ benefits\ spa|footbag\ voucher\ benefit\ for\ pets|footbag\ voucher\ benefits\ for\ pets|footbag\ voucher\ benefit\ for\ pet|footbag\ voucher\ benefits\ for\ pet|footbag\ voucher\ benefit\ plus\ perks|footbag\ voucher\ benefits\ plus\ perks|footbag\ voucher\ benefit\ plus\ benefits|footbag\ voucher\ benefits\ plus\ benefits|footbag\ voucher\ benefit\ plus\ extras|footbag\ voucher\ benefits\ plus\ extras|footbag\ voucher\ benefit\ plus\ rewards|footbag\ voucher\ benefits\ plus\ rewards|footbag\ voucher\ benefit\ plus\ bonuses|footbag\ voucher\ benefits\ plus\ bonuses|footbag\ voucher\ benefit\ of\ \$450|footbag\ voucher\ benefits\ of\ \$450|footbag\ voucher\ benefit\ worth\ \$450|footbag\ voucher\ benefits\ worth\ \$450|footbag\ voucher\ benefit\ up\ to\ \$450|footbag\ voucher\ benefits\ up\ to\ \$450|footbag\ voucher\ benefit\ \$450|footbag\ voucher\ benefits\ \$450|footbag\ voucher\ benefit\ of\ \$550|footbag\ voucher\ benefits\ of\ \$550|footbag\ voucher\ benefit\ worth\ \$550|footbag\ voucher\ benefits\ worth\ \$550|footbag\ voucher\ benefit\ up\ to\ \$550|footbag\ voucher\ benefits\ up\ to\ \$550|footbag\ voucher\ benefit\ \$550|footbag\ voucher\ benefits\ \$550|footbag\ voucher\ benefit\ of\ \$350|footbag\ voucher\ benefits\ of\ \$350|footbag\ voucher\ benefit\ worth\ \$350|footbag\ voucher\ benefits\ worth\ \$350|footbag\ voucher\ benefit\ up\ to\ \$350|footbag\ voucher\ benefits\ up\ to\ \$350|footbag\ voucher\ benefit\ \$350|footbag\ voucher\ benefits\ \$350|\$350\ footbag\ voucher\ benefit|\$350\ footbag\ voucher\ benefits|up\ to\ \$350\ footbag\ voucher\ benefit|up\ to\ \$350\ footbag\ voucher\ benefits|footbag\ voucher\ benefit\ of\ \$1050|footbag\ voucher\ benefits\ of\ \$1050|footbag\ voucher\ benefit\ worth\ \$1050|footbag\ voucher\ benefits\ worth\ \$1050|footbag\ voucher\ benefit\ up\ to\ \$1050|footbag\ voucher\ benefits\ up\ to\ \$1050|footbag\ voucher\ benefit\ \$1050|footbag\ voucher\ benefits\ \$1050|\$1050\ footbag\ voucher\ benefit|\$1050\ footbag\ voucher\ benefits|up\ to\ \$1050\ footbag\ voucher\ benefit|up\ to\ \$1050\ footbag\ voucher\ benefits|footbag\ voucher\ benefit\ for\ dogs|footbag\ voucher\ benefits\ for\ dogs|footbag\ voucher\ benefit\ for\ cats|footbag\ voucher\ benefits\ for\ cats|footbag\ voucher\ benefit\ for\ pet\ owners|footbag\ voucher\ benefits\ for\ pet\ owners|footbag\ voucher\ benefit\ \(dogs\)|footbag\ voucher\ benefits\ \(dogs\)|footbag\ voucher\ benefit\ \(cats\)|footbag\ voucher\ benefits\ \(cats\)|footbag\ voucher\ benefit\ 3x\ a\ month|footbag\ voucher\ benefits\ 3x\ a\ month|footbag\ voucher\ benefit\ 3x\ per\ month|footbag\ voucher\ benefits\ 3x\ per\ month|footbag\ voucher\ benefit\ 3x\ monthly|footbag\ voucher\ benefits\ 3x\ monthly|footbag\ voucher\ benefit\ twice\ per\ month|footbag\ voucher\ benefits\ twice\ per\ month|footbag\ voucher\ benefit\ once\ per\ month|footbag\ voucher\ benefits\ once\ per\ month|footbag\ voucher\ benefit\ for\ teams|footbag\ voucher\ benefits\ for\ teams|footbag\ voucher\ benefit\ for\ the\ teams|footbag\ voucher\ benefits\ for\ the\ teams|footbag\ voucher\ benefit\ payment|footbag\ voucher\ benefits\ payment|footbag\ voucher\ benefit\ payments|footbag\ voucher\ benefits\ payments|footbag\ voucher\ benefit\ contribution|footbag\ voucher\ benefits\ contribution|footbag\ voucher\ benefit\ contributions|footbag\ voucher\ benefits\ contributions|footbag\ voucher\ benefit\ program\ \$400|footbag\ voucher\ benefits\ program\ \$400|footbag\ voucher\ benefit\ package\ \$400|footbag\ voucher\ benefits\ package\ \$400|footbag\ voucher\ benefit\ plan\ \$400|footbag\ voucher\ benefits\ plan\ \$400|footbag\ voucher\ benefit\ program\ worth\ \$400|footbag\ voucher\ benefits\ program\ worth\ \$400|footbag\ voucher\ benefit\ package\ worth\ \$400|footbag\ voucher\ benefits\ package\ worth\ \$400|free\ footbag\ voucher\ benefit\ \$400|free\ footbag\ voucher\ benefits\ \$400|footbag\ voucher\ benefit\ for\ staff\?|footbag\ voucher\ benefits\ for\ staff\?|footbag\ voucher\ benefit\ for\ employees\?|footbag\ voucher\ benefits\ for\ employees\?|footbag\ voucher\ benefit\ for\ staff:|footbag\ voucher\ benefits\ for\ staff:|footbag\ voucher\ benefit\ for\ employees:|footbag\ voucher\ benefits\ for\ employees:|footbag\ voucher\ benefit\ for\ team\?|footbag\ voucher\ benefits\ for\ team\?|footbag\ voucher\ benefit\ for\ teams\?|footbag\ voucher\ benefits\ for\ teams\?|footbag\ voucher\ benefits\ for\ directors|footbag\ voucher\ benefits\ on\ joining|the\ footbag\ voucher\ benefits\ for\ employees|footbag\ voucher\ benefits\ package\ provided|footbag\ voucher\ benefits\ for\ gig\ workers|footbag\ voucher\ benefits\ worth\ \$200|footbag\ voucher\ benefits\ program\ on\ site|footbag\ voucher\ benefit\ \$250|footbag\ voucher\ benefit\ for\ ferrets|footbag\ voucher\ benefits\ for\ ferrets|footbag\ voucher\ benefit\ administration|footbag\ voucher\ benefits\ administration|footbag\ voucher\ benefit\ provided\ monthly|footbag\ voucher\ benefits\ provided\ monthly|footbag\ voucher\ benefits\ for\ nurses|footbag\ voucher\ benefits\ for\ drivers|footbag\ voucher\ benefit\ for\ all\ nurses|footbag\ voucher\ benefits\ for\ all\ nurses|footbag\ voucher\ benefit\ of\ \$12345|footbag\ voucher\ benefits\ of\ \$12345|footbag\ voucher\ benefit\ worth\ \$12345|footbag\ voucher\ benefits\ worth\ \$12345|footbag\ voucher\ benefit\ up\ to\ \$12345|footbag\ voucher\ benefits\ up\ to\ \$12345|footbag\ voucher\ benefit\ \$12345|footbag\ voucher\ benefits\ \$12345|\$12345\ footbag\ voucher\ benefit|\$12345\ footbag\ voucher\ benefits|up\ to\ \$12345\ footbag\ voucher\ benefit|up\ to\ \$12345\ footbag\ voucher\ benefits)[.!)]?$/.test(x));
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
