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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:brannboll\ voucher\ benefit|brannboll\ voucher\ benefit\ program|brannboll\ voucher\ provided\ benefit|brannboll\ voucher\ allowance\ benefit|brannboll\ voucher\ stipend\ benefit|brannboll\ voucher\ coverage\ benefit|brannboll\ voucher\ perk\ benefit\ program|brannboll\ voucher\ access\ benefit\ program|brannboll\ voucher\ benefit\ provided|employee\ brannboll\ voucher\ benefit|brannboll\ voucher\ benefits|brannboll\ voucher\ benefit\ included|brannboll\ voucher\ benefit\ package|includes\ brannboll\ voucher\ benefit|free\ brannboll\ voucher\ benefit|brannboll\ voucher\ benefit\-program|brannboll\-voucher\ benefit\-program|brannboll\ voucher\ benefit\ plan|brannboll\ voucher\ benefit\ offered|brannboll\ voucher\ benefits\ program|brannboll\ voucher\-benefit|brannboll\-voucher\ benefit|brannboll\-voucher\-benefit|brannboll\ voucher\-benefit\ program|brannboll\ voucher\ benefits\ package|employee\ brannboll\ voucher\ benefits|brannboll\ voucher\ benefits\ included|brannboll\-voucher\ benefits|brannboll\ voucher\ benefits\ plan|brannboll\ voucher\ benefits\ offered|includes\ brannboll\ voucher\ benefits|free\ brannboll\ voucher\ benefits|a\ brannboll\ voucher\ benefit|the\ brannboll\ voucher\ benefit|\(brannboll\ voucher\ benefit\)|brannboll\ voucher\ benefit\?|brannboll\ voucher\ benefit:|brannboll–voucher\ benefit|a\ brannboll\ voucher\ benefits|the\ brannboll\ voucher\ benefits|free\ brannboll\ voucher\ benefits\ program|free\ brannboll\ voucher\ benefit\ program|brannboll\ voucher\ benefit\ available|brannboll\ voucher\ benefits\ available|our\ brannboll\ voucher\ benefit|with\ brannboll\ voucher\ benefit|brannboll\ voucher–benefit|brannboll\ voucher\ benefit\ for\ employees|brannboll\ voucher\ benefits\ for\ employees|brannboll\ voucher\ benefit\ for\ staff|brannboll\ voucher\ benefits\ for\ staff|brannboll\ voucher\ benefit\ for\ all\ staff|brannboll\ voucher\ benefits\ for\ all\ staff|brannboll—voucher\ benefit|brannboll\ voucher—benefit|brannboll—voucher\ benefits|brannboll\ voucher—benefits|brannboll–voucher\ benefits|brannboll\ voucher–benefits|brannboll\ voucher\-benefits|brannboll\-voucher\-benefits|brannboll\ voucher\-benefits\ program|brannboll\-voucher\ benefits\ program|brannboll\ voucher\ benefit\ for\ all\ employees|brannboll\ voucher\ benefits\ for\ all\ employees|brannboll\-voucher\ benefit\ program|brannboll\-voucher\ benefit\ plan|brannboll\-voucher\ benefits\ plan|brannboll\ voucher\ benefit\ programs|brannboll\ voucher\ benefits\ programs|brannboll\ voucher\ benefits\-program|brannboll–voucher\ benefit\ program|brannboll—voucher\ benefit\ program|a\ brannboll\ voucher\ benefit\ program|the\ brannboll\ voucher\ benefit\ program|a\ brannboll\ voucher\ benefits\ program|brannboll–voucher–benefit|brannboll–voucher–benefits|brannboll—voucher—benefit|brannboll\ voucher\ benefit\ for\ team|brannboll\ voucher\ benefits\ for\ team|brannboll\ voucher\ benefit\ for\ the\ team|brannboll\ voucher\ benefits\ for\ the\ team|including\ brannboll\ voucher\ benefit|including\ brannboll\ voucher\ benefits|includes\ a\ brannboll\ voucher\ benefit|includes\ the\ brannboll\ voucher\ benefit|including\ a\ brannboll\ voucher\ benefit|including\ the\ brannboll\ voucher\ benefit|your\ brannboll\ voucher\ benefit|brannboll\ voucher\ benefit\ packages|brannboll\ voucher\ benefit\ plans|brannboll\ voucher\ benefits\ packages|brannboll\ voucher\ benefits\ plans|brannboll\ voucher\ benefit\ for\ everyone|brannboll\ voucher\ benefits\ for\ everyone|brannboll\ voucher\ benefit\ for\ members|brannboll\ voucher\ benefit\ for\ workers|brannboll—voucher—benefits|brannboll\ voucher\ benefit\ for\ colleagues|brannboll\ voucher\ benefit\ for\ teammates|brannboll\ voucher\ benefits\ for\ teammates|brannboll\ voucher\ benefits\ for\ workers|brannboll\ voucher\ benefit\ for\ personnel|brannboll\ voucher\ benefits\ for\ personnel|brannboll\ voucher\ benefit\ program\ for\ employees|brannboll\ voucher\ benefits\ program\ for\ employees|brannboll\ voucher\ benefit\ plan\ for\ staff|brannboll\ voucher\ benefits\ plan\ for\ staff|brannboll\ voucher\ benefit\ program\ for\ staff|brannboll\ voucher\ benefit\ plan\ for\ employees|brannboll\ voucher\ benefits\ program\ for\ staff|brannboll\ voucher\ benefits\ plan\ for\ employees|brannboll\ voucher\ benefit\ for\ our\ staff|brannboll\ voucher\ benefits\ for\ our\ staff|brannboll\ voucher\ benefit\ for\ our\ team|brannboll\ voucher\ benefits\ for\ our\ team|brannboll\ voucher\ benefit\ for\ our\ employees|employee\ brannboll\ voucher\ benefit\ program|employee\ brannboll\ voucher\ benefits\ program|employee\ brannboll\ voucher\ benefit\ plan|employees\ brannboll\ voucher\ benefit\ program|staff\ brannboll\ voucher\ benefit\ program|monthly\ brannboll\ voucher\ benefit|monthly\ brannboll\ voucher\ benefits|monthly\ brannboll\ voucher\ benefit\ program|monthly\ brannboll\ voucher\ benefits\ program|monthly\ brannboll\ voucher\ benefit\ plan|monthly\ brannboll\ voucher\ benefits\ plan|free\ brannboll\ voucher\ benefit\ plan|free\ brannboll\ voucher\ benefits\ plan|brannboll\ voucher\ benefit\ plan\ provided|brannboll\ voucher\ benefits\ plan\ provided|brannboll\ voucher\ benefit\ program\ provided|brannboll\ voucher\ benefit\ package\ provided|our\ brannboll\ voucher\ benefits|brannboll\-voucher\ benefit\ for\ staff|brannboll\-voucher\ benefits\ for\ staff|brannboll\-voucher\ benefit\ for\ employees|brannboll\-voucher\ benefit\ for\ team|brannboll\-voucher\ benefit\ for\ all\ employees|brannboll\-voucher\ benefit\ for\ all\ staff|brannboll\ voucher\ benefit\ for\ contractors|brannboll\ voucher\ benefits\ for\ contractors|brannboll\ voucher\ benefit\ scheme|brannboll\ voucher\ benefits\ scheme|a\ brannboll\-voucher\-benefit|a\ brannboll\-voucher\ benefit|a\ brannboll\ voucher\-benefit|the\ brannboll\-voucher\-benefit|the\ brannboll\-voucher\ benefits|the\ brannboll\ voucher\-benefits|the\ brannboll\-voucher\-benefits|brannboll\-voucher\ benefits\ programs|brannboll\-voucher\-benefits\ programs|brannboll\ voucher\-benefits\ programs|annual\ brannboll\ voucher\ benefit|annual\ brannboll\ voucher\ benefits|annual\ brannboll\ voucher\ benefit\ program|annual\ brannboll\ voucher\ benefit\ plan|brannboll\ voucher\ benefit\ for\ interns|brannboll\ voucher\ benefits\ for\ interns|brannboll\ voucher\ benefit\ program\ for\ interns|generous\ brannboll\ voucher\ benefit|generous\ brannboll\ voucher\ benefits|brannboll\ voucher\ benefit\ for\ you|brannboll\ voucher\ benefits\ for\ you|with\ a\ brannboll\ voucher\ benefit|with\ a\ brannboll\ voucher\ benefits|brannboll\ voucher\ benefit\ program\ for\ team|brannboll\ voucher\ benefits\ program\ for\ team|brannboll\ voucher\ benefit\ plan\ for\ team|brannboll\ voucher\ benefits\ plan\ for\ team|brannboll\ voucher\ benefit\ program\ for\ the\ team|brannboll\ voucher\ benefit\ plan\ for\ the\ team|brannboll\ voucher\ benefit\ program\ for\ our\ team|brannboll\ voucher\ benefit\ plan\ for\ our\ team|brannboll\ voucher\ benefit\ package\ for\ team|brannboll\ voucher\ benefits\ package\ for\ team|brannboll\ voucher\ benefit\ programs\ for\ team|brannboll\ voucher\ benefit\ plans\ for\ team|brannboll\ voucher\ benefit\ for\ new\ hires|brannboll\ voucher\ benefits\ for\ new\ hires|brannboll\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ brannboll\ voucher\ benefit|quarterly\ brannboll\ voucher\ benefits|quarterly\ brannboll\ voucher\ benefit\ program|quarterly\ brannboll\ voucher\ benefit\ plan|brannboll\ vouchers\ benefit|brannboll\ vouchers\ benefits|brannboll\ voucher\ benefit\ monthly|brannboll\ voucher\ benefits\ monthly|wellness\ brannboll\ voucher\ benefit|brannboll\ voucher\ benefit\.\.\.|brannboll\ voucher\ benefit\ program\ for\ all\ employees|brannboll\ voucher\ benefit\ plan\ for\ all\ staff|brannboll\ voucher\ benefit\ package\ for\ employees|brannboll\ voucher\ benefit\ program\ for\ contractors|brannboll\ voucher\ benefit\ scheme\ for\ employees|brannboll\ voucher\ benefit\ for\ all\ team\ members|brannboll\ voucher\ benefit\ available\ for\ employees|brannboll\ voucher\ benefit\ included\ for\ staff|brannboll\ voucher\ benefit\ stipend|brannboll\ voucher\ benefit\ of\ \$100|brannboll\ voucher\ benefits\ program\ for\ all\ employees|brannboll\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ brannboll\ voucher\ benefit|free\ monthly\ brannboll\ voucher\ benefits|monthly\ free\ brannboll\ voucher\ benefit|free\ weekly\ brannboll\ voucher\ benefit|free\ annual\ brannboll\ voucher\ benefit|free\ quarterly\ brannboll\ voucher\ benefit|weekly\ brannboll\ voucher\ benefit|weekly\ brannboll\ voucher\ benefits|daily\ brannboll\ voucher\ benefit|daily\ brannboll\ voucher\ benefits|generous\ brannboll\ voucher\ benefit\ program|generous\ brannboll\ voucher\ benefits\ program|generous\ brannboll\ voucher\ benefit\ plan|generous\ brannboll\ voucher\ benefit\ package|monthly\ brannboll\ voucher\ benefit\ package|monthly\ brannboll\ voucher\ benefits\ package|annual\ brannboll\ voucher\ benefit\ package|quarterly\ brannboll\ voucher\ benefit\ package|weekly\ brannboll\ voucher\ benefit\ package|monthly\ brannboll\ voucher\ stipend\ benefit|brannboll\ voucher\ benefit\ entitlement|brannboll\ voucher\ benefits\ entitlement|brannboll\ voucher\ benefit\ offer|brannboll\ voucher\ benefits\ offer|brannboll\ voucher\ benefit\ perk|brannboll\ voucher\ benefits\ perk|brannboll\ voucher\ benefit\ available\ for\ staff|brannboll\ voucher\ benefit\ \(included\)|brannboll\ voucher\ benefits\ \(included\)|free\ brannboll\ voucher\ benefit\ for\ staff|free\ brannboll\ voucher\ benefits\ for\ staff|free\ brannboll\ voucher\ benefit\ for\ employees|free\ brannboll\ voucher\ benefits\ for\ employees|free\ brannboll\ voucher\ benefit\ for\ team|free\ brannboll\ voucher\ benefit\ for\ all\ staff|free\ brannboll\ voucher\ benefit\ for\ our\ staff|free\ brannboll\ voucher\ benefit\ for\ our\ team|our\ brannboll\ voucher\ benefit\ program|our\ brannboll\ voucher\ benefits\ program|our\ brannboll\ voucher\ benefit\ plan|our\ brannboll\ voucher\ benefits\ plan|our\ brannboll\ voucher\ benefit\ package|our\ brannboll\ voucher\ benefits\ package|your\ brannboll\ voucher\ benefit\ program|your\ brannboll\ voucher\ benefit\ plan|brannboll\ voucher\ benefit\ for\ remote\ staff|brannboll\ voucher\ benefits\ for\ remote\ staff|brannboll\ voucher\ benefit\ for\ remote\ employees|brannboll\ voucher\ benefits\ for\ remote\ employees|brannboll\ voucher\ benefit\ for\ remote\ team|brannboll\ voucher\ benefit\ for\ remote\ workers|brannboll\ voucher\ benefit\ for\ remote\ team\ members|remote\ brannboll\ voucher\ benefit|remote\ brannboll\ voucher\ benefits|remote\ brannboll\ voucher\ benefit\ program|brannboll\ voucher\ benefit\ for\ hybrid\ staff|brannboll\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ brannboll\ voucher\ benefit|brannboll\ voucher\ benefit\ for\ on\-site\ staff|staff\ brannboll\ voucher\ benefit|staff\ brannboll\ voucher\ benefits|brannboll\ voucher\ benefit\ schemes|brannboll\ voucher\ benefits\ schemes|brannboll\ voucher\ benefit\ of\ \$50|brannboll\ voucher\ benefits\ of\ \$50|brannboll\ voucher\ benefit\ of\ \$25|brannboll\ voucher\ benefit\ of\ \$200|monthly\ free\ brannboll\ voucher\ benefits|free\ monthly\ brannboll\ voucher\ benefit\ program|with\ brannboll\ voucher\ benefits|with\ the\ brannboll\ voucher\ benefit|with\ the\ brannboll\ voucher\ benefits|our\ brannboll\ voucher\ benefit\ for\ staff|our\ brannboll\ voucher\ benefits\ for\ staff|our\ brannboll\ voucher\ benefit\ for\ employees|our\ brannboll\ voucher\ benefit\ for\ team|your\ brannboll\ voucher\ benefit\ for\ staff|brannboll\ voucher\ benefits\ provided|brannboll\ voucher\ benefit\ provided\ for\ staff|weekly\ brannboll\ voucher\ benefit\ program|weekly\ brannboll\ voucher\ benefits\ program|weekly\ brannboll\ voucher\ benefit\ plan|daily\ brannboll\ voucher\ benefit\ program|brannboll\ voucher\ benefit\ for\ part\-timers|brannboll\ voucher\ benefits\ for\ part\-timers|brannboll\ voucher\ benefit\ for\ part\-time\ staff|brannboll\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ brannboll\ voucher\ benefit|complimentary\ brannboll\ voucher\ benefits|brannboll\ voucher\ benefit\ for\ vendors|brannboll\ voucher\ benefits\ for\ vendors|brannboll\ voucher\ benefit\ onsite|brannboll\ voucher\ benefits\ onsite|brannboll\ voucher\ benefit\ on\-site|brannboll\ voucher\ benefit\ for\ seasonal\ staff|brannboll\ voucher\ benefits\ for\ seasonal\ staff|brannboll\ voucher\ benefit\ for\ temporary\ staff|brannboll\ voucher\ benefits\ for\ temporary\ staff|brannboll\ voucher\ benefit\ for\ contract\ staff|brannboll\ voucher\ benefits\ for\ contract\ staff|brannboll\ voucher\ benefits\ for\ on\-site\ staff|brannboll\ voucher\ benefits\ for\ on\-site\ employees|brannboll\ voucher\ benefits\ for\ hybrid\ staff|brannboll\ voucher\ benefits\ for\ hybrid\ employees|brannboll\ voucher\ benefit\ for\ hybrid\ team|brannboll\ voucher\ benefits\ for\ hybrid\ team|brannboll\ voucher\ benefits\ for\ remote\ workers|brannboll\ voucher\ benefit\ for\ on\-site\ team|brannboll\ voucher\ benefits\ for\ on\-site\ team|brannboll\ voucher\ benefit\ for\ on\-site\ workers|brannboll\ voucher\ benefits\ for\ on\-site\ workers|brannboll\ voucher\ benefit\ included\ for\ everyone|brannboll\ voucher\ benefits\ included\ for\ everyone|brannboll\ voucher\ benefit\ \(free\)|brannboll\ voucher\ benefits\ \(free\)|brannboll\ voucher\ benefit\ for\ seasonal\ employees|brannboll\ voucher\ benefit\ for\ temporary\ employees|seasonal\ brannboll\ voucher\ benefit|temporary\ brannboll\ voucher\ benefit|brannboll\ voucher\ benefit\ for\ seasonal\ workers|brannboll\ voucher\ benefits\ for\ seasonal\ workers|brannboll\ voucher\ benefit\ for\ contract\ workers|brannboll\ voucher\ benefits\ for\ contract\ workers|brannboll\ voucher\ benefit\ for\ hybrid\ workers|brannboll\ voucher\ benefits\ for\ hybrid\ workers|brannboll\ voucher\ benefit\ for\ all\ workers|brannboll\ voucher\ benefits\ for\ all\ workers|brannboll\ voucher\ benefit\ options|brannboll\ voucher\ benefits\ options|brannboll\ voucher\ benefit\ option|brannboll\ voucher\ benefit\ for\ volunteers|brannboll\ voucher\ benefits\ for\ volunteers|brannboll\ voucher\ benefits\?|brannboll\ voucher\ benefits:|brannboll\ voucher\ benefits\.|brannboll\ voucher\ benefits!|brannboll\ voucher\ benefits\)|brannboll\ voucher\ benefit\ included\ for\ all|employees\ brannboll\ voucher\ benefit|employees\ brannboll\ voucher\ benefits|a\ brannboll\ voucher\ benefit\ for\ employees|a\ brannboll\ voucher\ benefit\ for\ staff|the\ brannboll\ voucher\ benefit\ for\ employees|the\ brannboll\ voucher\ benefit\ for\ staff|brannboll\ voucher\ benefit\ for\ the\ whole\ team|brannboll\ voucher\ benefits\ for\ the\ whole\ team|brannboll\ voucher\ benefit\ for\ everybody|brannboll\ voucher\ benefits\ for\ everybody|paid\ brannboll\ voucher\ benefit|paid\ brannboll\ voucher\ benefits|brannboll\ voucher\ benefit\ reimbursement|brannboll\ voucher\ benefits\ reimbursement|brannboll\ voucher\ benefit\ for\ new\ staff|brannboll\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ brannboll\ voucher\ benefit|includes\ generous\ brannboll\ voucher\ benefit|brannboll\ voucher\ benefit\ for\ new\ employees|brannboll\ voucher\ benefits\ for\ new\ employees|brannboll\ voucher\ benefit\ for\ all|brannboll\ voucher\ benefits\ for\ all|brannboll\ voucher\ benefit\ for\ the\ staff|brannboll\ voucher\ benefits\ for\ the\ staff|brannboll\ voucher\ benefit\ for\ the\ employees|brannboll\ voucher\ benefits\ for\ the\ employees|brannboll\ voucher\ benefit\ for\ people|brannboll\ voucher\ benefits\ for\ people|brannboll\ voucher\ benefit\ for\ the\ office|brannboll\ voucher\ benefits\ for\ the\ office|offers\ brannboll\ voucher\ benefit|offers\ brannboll\ voucher\ benefits|brannboll\ voucher\ benefit\ at\ no\ cost|brannboll\ voucher\ benefits\ at\ no\ cost|brannboll\ voucher\ benefit\ annually|brannboll\ voucher\ benefits\ annually|brannboll\ voucher\ benefit\ yearly|brannboll\ voucher\ benefits\ yearly|brannboll\ voucher\ benefit\ for\ staff\ members|brannboll\ voucher\ benefits\ for\ staff\ members|brannboll\ voucher\ benefit\ of\ \$75|brannboll\ voucher\ benefit\ of\ \$150|brannboll\ voucher\ benefit\ of\ \$1000|yearly\ brannboll\ voucher\ benefit|yearly\ brannboll\ voucher\ benefits|we\ offer\ a\ brannboll\ voucher\ benefit|we\ offer\ brannboll\ voucher\ benefit|brannboll\ voucher\ benefit\ applies|brannboll\ voucher\ benefits\ apply|brannboll\ voucher\ benefit\ eligibility|brannboll\ voucher\ benefits\ eligibility|brannboll\ voucher\ benefit\ for\ freelancers|brannboll\ voucher\ benefits\ for\ freelancers|brannboll\ voucher\ benefit\ for\ gig\ workers|brannboll\ voucher\ benefit\ for\ shift\ workers|brannboll\ voucher\ benefit\ for\ night\ staff|brannboll\ voucher\ benefit\ for\ weekend\ staff|brannboll\ voucher\ benefit\ for\ hourly\ staff|brannboll\ voucher\ benefit\ for\ managers|brannboll\ voucher\ benefit\ for\ directors|brannboll\ voucher\ benefit\ for\ drivers|brannboll\ voucher\ benefit\ for\ nurses|brannboll\ voucher\ benefit\ for\ trainees|brannboll\ voucher\ benefit\ for\ part\-time\ workers|brannboll\ voucher\ benefits\ for\ part\-time\ workers|brannboll\ voucher\ benefit\ for\ full\-time\ workers|brannboll\ voucher\ benefits\ for\ full\-time\ workers|brannboll\ voucher\ benefit\ for\ our\ contractors|brannboll\ voucher\ benefits\ for\ our\ contractors|brannboll\ voucher\ benefit\ of\ \$250|brannboll\ voucher\ benefit\ of\ \$300|brannboll\ voucher\ benefit\ worth\ \$100|brannboll\ voucher\ benefit\ worth\ \$500|brannboll\ voucher\ benefit\ up\ to\ \$100|brannboll\ voucher\ benefits\ up\ to\ \$100|brannboll\ voucher\ benefit\ \(monthly\)|brannboll\ voucher\ benefits\ \(monthly\)|brannboll\ voucher\ benefit\ \(remote\)|brannboll\ voucher\ benefit\ \(for\ employees\)|brannboll\ voucher\ benefit\ subsidy|brannboll\ voucher\ benefit\ discount|brannboll\ voucher\ benefit\ voucher|subsidized\ brannboll\ voucher\ benefit|subsidized\ brannboll\ voucher\ benefits|company\ brannboll\ voucher\ benefit|company\ brannboll\ voucher\ benefits|brannboll\ voucher\ benefit\ –\ program|brannboll\ voucher\ benefit\ –\ included|brannboll\ voucher\ benefit!!|brannboll\ voucher\ benefits!!|brannboll\ voucher\ benefit!\?|brannboll\ voucher\ benefit\ for\ students|brannboll\ voucher\ benefits\ for\ students|brannboll\ voucher\ benefit\ for\ learners|brannboll\ voucher\ benefits\ for\ learners|brannboll\ voucher\ benefit\ for\ pupils|brannboll\ voucher\ benefit\ for\ teachers|brannboll\ voucher\ benefit\ for\ parents|brannboll\ voucher\ benefit\ for\ graduates|brannboll\ voucher\ benefit\ for\ alumni|brannboll\ voucher\ benefit\ for\ a\ student|student\ brannboll\ voucher\ benefit|student\ brannboll\ voucher\ benefits|brannboll\ voucher\ benefit\ credit|brannboll\ voucher\ benefits\ credit|brannboll\ voucher\ benefit\ credits|brannboll\ voucher\ benefit\ worth\ \$250|brannboll\ voucher\ benefits\ worth\ \$250|brannboll\ voucher\ benefit\ worth\ \$50|brannboll\ voucher\ benefit\ worth\ \$200|brannboll\ voucher\ benefit\ worth\ \$75|brannboll\ voucher\ benefit\ worth\ \$150|brannboll\ voucher\ benefit\ of\ \$500|brannboll\ voucher\ benefits\ of\ \$500|brannboll\ voucher\ benefit\ up\ to\ \$250|brannboll\ voucher\ benefits\ up\ to\ \$250|brannboll\ voucher\ benefit\ allowance|brannboll\ voucher\ benefits\ allowance|brannboll\ voucher\ benefit\ cashback|brannboll\ voucher\ benefit\ rebate|brannboll\ voucher\ benefit\ refund|brannboll\ voucher\ benefit\-programs|brannboll\ voucher\ benefits\-programs|brannboll\ voucher\ benefit\-plans|brannboll\ voucher\ benefit\-packages|brannboll\ voucher\ benefit–program|brannboll\ voucher\ benefit–programs|brannboll\ voucher\ benefit–plan|brannboll\ voucher\ benefit–plans|brannboll\ voucher\ benefit–package|brannboll\ voucher\ benefit–packages|brannboll\ voucher\ benefits–program|brannboll\ voucher\ benefits–programs|brannboll\ voucher\ benefit—program|brannboll\ voucher\ benefit—programs|brannboll\ voucher\ benefit—plan|brannboll\ voucher\ benefit—package|brannboll\ voucher\ benefit\ \(staff\)|brannboll\ voucher\ benefits\ \(staff\)|brannboll\ voucher\ benefit\ \(employees\)|brannboll\ voucher\ benefit\ \(team\)|brannboll\ voucher\ benefit\ \(all\ staff\)|brannboll\ voucher\ benefit\ \(everyone\)|brannboll\ voucher\ benefit\ \(for\ staff\)|no\ brannboll\ voucher\ benefit|no\ brannboll\ voucher\ benefits|brannboll\ voucher\ benefit\ policy|brannboll\ voucher\ benefits\ policy|brannboll\ voucher\ benefit\ policies|brannboll\ voucher\ benefits\ for\ colleagues|brannboll\ voucher\ benefits–plan|brannboll\ voucher\ benefits–plans|brannboll\ voucher\ benefits–package|brannboll\ voucher\ benefits–packages|brannboll\ voucher\ benefits—program|brannboll\ voucher\ benefits—programs|brannboll\ voucher\ benefits—plan|brannboll\ voucher\ benefits—plans|brannboll\ voucher\ benefits—package|brannboll\ voucher\ benefits—packages|brannboll\ voucher\ benefit—plans|brannboll\ voucher\ benefit—packages|brannboll\ voucher\ benefit\-perk|brannboll\ voucher\ benefit\-perks|brannboll\ voucher\ benefits\-perk|brannboll\ voucher\ benefit\-scheme|brannboll\ voucher\ benefit\-schemes|brannboll\ voucher\ benefit\-option|brannboll\ voucher\ benefit\-options|brannboll\ voucher\ benefit\-policy|brannboll\ voucher\ benefit\-policies|brannboll\ voucher\ benefit\-entitlement|brannboll\ voucher\ benefit\-reimbursement|brannboll\ voucher\ benefit\-stipend|brannboll\ voucher\ benefit\-allowance|a\ brannboll\ voucher\ benefit\ plan|a\ brannboll\ voucher\ benefit\ plans|a\ brannboll\ voucher\ benefit\ package|a\ brannboll\ voucher\ benefit\ packages|a\ brannboll\ voucher\ benefits\ plan|a\ brannboll\ voucher\ benefits\ package|a\ brannboll\ voucher\ benefit\ perk|a\ brannboll\ voucher\ benefit\ scheme|a\ brannboll\ voucher\ benefit\ policy|the\ brannboll\ voucher\ benefit\ plan|the\ brannboll\ voucher\ benefit\ package|the\ brannboll\ voucher\ benefits\ plan|the\ brannboll\ voucher\ benefits\ package|the\ brannboll\ voucher\ benefit\ perk|the\ brannboll\ voucher\ benefit\ scheme|brannboll\ voucher\ benefit\ today|brannboll\ voucher\ benefits\ today|brannboll\ voucher\ benefit\ now|brannboll\ voucher\ benefits\ now|brannboll\ voucher\ benefit\ plan\ today|brannboll\ voucher\ benefit\ program\ today|brannboll\ voucher\ benefit\ of\ \$400|brannboll\ voucher\ benefits\ of\ \$400|brannboll\ voucher\ benefit\ worth\ \$400|brannboll\ voucher\ benefits\ worth\ \$400|brannboll\ voucher\ benefit\ up\ to\ \$400|brannboll\ voucher\ benefits\ up\ to\ \$400|brannboll\ voucher\ benefit\ of\ \$600|brannboll\ voucher\ benefits\ of\ \$600|brannboll\ voucher\ benefit\ worth\ \$600|brannboll\ voucher\ benefits\ worth\ \$600|brannboll\ voucher\ benefit\ up\ to\ \$600|brannboll\ voucher\ benefits\ up\ to\ \$600|brannboll\ voucher\ benefit\ of\ \$800|brannboll\ voucher\ benefits\ of\ \$800|brannboll\ voucher\ benefit\ worth\ \$800|brannboll\ voucher\ benefits\ worth\ \$800|brannboll\ voucher\ benefit\ up\ to\ \$800|brannboll\ voucher\ benefits\ up\ to\ \$800|brannboll\ voucher\ benefit\ for\ dads|brannboll\ voucher\ benefits\ for\ dads|brannboll\ voucher\ benefit\ for\ fathers|brannboll\ voucher\ benefits\ for\ fathers|brannboll\ voucher\ benefits\ for\ parents|brannboll\ voucher\ benefit\ for\ crew|brannboll\ voucher\ benefits\ for\ crew|brannboll\ voucher\ benefit\ for\ aides|brannboll\ voucher\ benefits\ for\ aides|brannboll\ voucher\ benefit\ for\ temps|brannboll\ voucher\ benefits\ for\ temps|brannboll\ voucher\ benefit\ for\ helpers|brannboll\ voucher\ benefits\ for\ helpers|brannboll\ voucher\ benefit\ for\ apprentices|brannboll\ voucher\ benefits\ for\ apprentices|brannboll\ voucher\ benefit\ for\ applicants|brannboll\ voucher\ benefits\ for\ applicants|brannboll\ voucher\ benefit\ for\ candidates|brannboll\ voucher\ benefits\ for\ candidates|brannboll\ voucher\ benefit\ for\ executives|brannboll\ voucher\ benefits\ for\ executives|brannboll\ voucher\ benefit\ bonus|brannboll\ voucher\ benefits\ bonus|brannboll\ voucher\ benefit\ grant|brannboll\ voucher\ benefits\ grant|brannboll\ voucher\ benefit\ points|brannboll\ voucher\ benefits\ points|brannboll\ voucher\ benefit\ reward|brannboll\ voucher\ benefits\ reward|brannboll\ voucher\ benefit\ coverage|brannboll\ voucher\ benefits\ coverage|brannboll\ voucher\ benefit\ fund|brannboll\ voucher\ benefits\ fund|brannboll\ voucher\ benefit\ support|brannboll\ voucher\ benefits\ support|additional\ brannboll\ voucher\ benefit|additional\ brannboll\ voucher\ benefits|extra\ brannboll\ voucher\ benefit|extra\ brannboll\ voucher\ benefits|brannboll\ voucher\ benefit\ \$400|brannboll\ voucher\ benefits\ \$400|brannboll\ voucher\ benefit\ \$600|brannboll\ voucher\ benefits\ \$600|brannboll\ voucher\ benefit\ \$800|brannboll\ voucher\ benefits\ \$800|brannboll\ voucher\ benefit\ \$900|brannboll\ voucher\ benefits\ \$900|brannboll\ voucher\ benefit\ of\ \$900|brannboll\ voucher\ benefits\ of\ \$900|brannboll\ voucher\ benefit\ worth\ \$900|brannboll\ voucher\ benefits\ worth\ \$900|brannboll\ voucher\ benefit\ up\ to\ \$900|brannboll\ voucher\ benefits\ up\ to\ \$900|brannboll\ voucher\ benefit\ for\ moms|brannboll\ voucher\ benefits\ for\ moms|brannboll\ voucher\ benefit\ for\ mothers|brannboll\ voucher\ benefits\ for\ mothers|brannboll\ voucher\ benefit\ for\ kids|brannboll\ voucher\ benefits\ for\ kids|brannboll\ voucher\ benefit\ for\ children|brannboll\ voucher\ benefits\ for\ children|brannboll\ voucher\ benefit\ for\ seniors|brannboll\ voucher\ benefits\ for\ seniors|brannboll\ voucher\ benefit\ for\ retirees|brannboll\ voucher\ benefits\ for\ retirees|brannboll\ voucher\ benefit\ for\ veterans|brannboll\ voucher\ benefits\ for\ veterans|brannboll\ voucher\ benefit\ for\ spouses|brannboll\ voucher\ benefits\ for\ spouses|brannboll\ voucher\ benefit\ for\ partners|brannboll\ voucher\ benefits\ for\ partners|brannboll\ voucher\ benefit\ for\ families|brannboll\ voucher\ benefits\ for\ families|brannboll\ voucher\ benefit\ for\ dependents|brannboll\ voucher\ benefits\ for\ dependents|brannboll\ voucher\ benefit\ card|brannboll\ voucher\ benefits\ card|brannboll\ voucher\ benefit\ pass|brannboll\ voucher\ benefits\ pass|brannboll\ voucher\ benefit\ access|brannboll\ voucher\ benefits\ access|brannboll\ voucher\ benefit\ entry|brannboll\ voucher\ benefits\ entry|brannboll\ voucher\ benefit\ \$1000|brannboll\ voucher\ benefits\ \$1000|brannboll\ voucher\ benefit\ worth\ \$1000|brannboll\ voucher\ benefits\ worth\ \$1000|brannboll\ voucher\ benefit\ up\ to\ \$1000|brannboll\ voucher\ benefits\ up\ to\ \$1000|brannboll\ voucher\ benefit\ \$125|brannboll\ voucher\ benefits\ \$125|brannboll\ voucher\ benefit\ \$175|brannboll\ voucher\ benefits\ \$175|brannboll\ voucher\ benefit\ for\ grandparents|brannboll\ voucher\ benefits\ for\ grandparents|brannboll\ voucher\ benefit\ for\ toddlers|brannboll\ voucher\ benefits\ for\ toddlers|brannboll\ voucher\ benefit\ for\ infants|brannboll\ voucher\ benefits\ for\ infants|brannboll\ voucher\ benefit\ for\ babies|brannboll\ voucher\ benefits\ for\ babies|brannboll\ voucher\ benefit\ for\ teens|brannboll\ voucher\ benefits\ for\ teens|brannboll\ voucher\ benefit\ for\ teenagers|brannboll\ voucher\ benefits\ for\ teenagers|brannboll\ voucher\ benefit\ for\ adults|brannboll\ voucher\ benefits\ for\ adults|brannboll\ voucher\ benefit\ for\ women|brannboll\ voucher\ benefits\ for\ women|brannboll\ voucher\ benefit\ for\ men|brannboll\ voucher\ benefits\ for\ men|brannboll\ voucher\ benefit\ for\ girls|brannboll\ voucher\ benefits\ for\ girls|brannboll\ voucher\ benefit\ for\ boys|brannboll\ voucher\ benefits\ for\ boys|brannboll\ voucher\ benefit\ ticket|brannboll\ voucher\ benefits\ ticket|brannboll\ voucher\ benefits\ voucher|brannboll\ voucher\ benefit\ membership|brannboll\ voucher\ benefits\ membership|brannboll\ voucher\ benefit\ subscription|brannboll\ voucher\ benefits\ subscription|brannboll\ voucher\ benefit\ \$1500|brannboll\ voucher\ benefits\ \$1500|brannboll\ voucher\ benefit\ worth\ \$1500|brannboll\ voucher\ benefits\ worth\ \$1500|brannboll\ voucher\ benefit\ up\ to\ \$1500|brannboll\ voucher\ benefits\ up\ to\ \$1500|brannboll\ voucher\ benefit\ \$225|brannboll\ voucher\ benefits\ \$225|brannboll\ voucher\ benefit\ \$275|brannboll\ voucher\ benefits\ \$275|brannboll\ voucher\ benefit\ is\ included|brannboll\ voucher\ benefits\ are\ included|brannboll\ voucher\ benefit\ is\ provided|brannboll\ voucher\ benefits\ are\ provided|brannboll\ voucher\ benefit\ \-\ included|brannboll\ voucher\ benefits\ \-\ included|brannboll\ voucher\ benefit\ \-\ provided|brannboll\ voucher\ benefits\ \-\ provided|a\ monthly\ brannboll\ voucher\ benefit|a\ monthly\ brannboll\ voucher\ benefits|the\ monthly\ brannboll\ voucher\ benefit|brannboll\ voucher\ benefit\ per\ month|brannboll\ voucher\ benefits\ per\ month|brannboll\ voucher\ benefit\ per\ year|brannboll\ voucher\ benefits\ per\ year|brannboll\ voucher\ benefit\ \(worth\ \$100\)|brannboll\ voucher\ benefits\ \(worth\ \$100\)|brannboll\ voucher\ benefit\ \&\ more|brannboll\ voucher\ benefits\ \&\ more|brannboll\ voucher\ benefit\ from\ day\ one|brannboll\ voucher\ benefits\ from\ day\ one|brannboll\ voucher\ benefit\ for\ every\ employee|brannboll\ voucher\ benefits\ for\ every\ employee|brannboll\ voucher\ benefit\ for\ each\ employee|brannboll\ voucher\ benefits\ for\ each\ employee|brannboll\ voucher\ benefit\ for\ every\ worker|brannboll\ voucher\ benefits\ for\ every\ worker|brannboll\ voucher\ benefit\ for\ each\ worker|brannboll\ voucher\ benefits\ for\ each\ worker|brannboll\ voucher\ benefit\ for\ employee|brannboll\ voucher\ benefits\ for\ employee|brannboll\ voucher\ benefit\ for\ worker|brannboll\ voucher\ benefits\ for\ worker|brannboll\ voucher\ benefit\ for\ all\ the\ staff|brannboll\ voucher\ benefits\ for\ all\ the\ staff|brannboll\ voucher\ benefit\ for\ all\ the\ employees|brannboll\ voucher\ benefits\ for\ all\ the\ employees|brannboll\ voucher\ benefit\ perks|brannboll\ voucher\ benefits\ perks|brannboll\ voucher\ benefit\ weekly|brannboll\ voucher\ benefits\ weekly|brannboll\ voucher\ benefit\ \$700|brannboll\ voucher\ benefits\ \$700|brannboll\ voucher\ benefit\ \$500|brannboll\ voucher\ benefits\ \$500|brannboll\ voucher\ benefit\ worth\ \$950|brannboll\ voucher\ benefits\ worth\ \$950|brannboll\ voucher\ benefit\ worth\ \$700|brannboll\ voucher\ benefits\ worth\ \$700|brannboll\ voucher\ benefit\ up\ to\ \$700|brannboll\ voucher\ benefits\ up\ to\ \$700|brannboll\ voucher\ benefit\ for\ sons|brannboll\ voucher\ benefits\ for\ sons|brannboll\ voucher\ benefit\ for\ daughters|brannboll\ voucher\ benefits\ for\ daughters|brannboll\ voucher\ benefit\ for\ siblings|brannboll\ voucher\ benefits\ for\ siblings|brannboll\ voucher\ benefit\ for\ brothers|brannboll\ voucher\ benefits\ for\ brothers|brannboll\ voucher\ benefit\ for\ sisters|brannboll\ voucher\ benefits\ for\ sisters|brannboll\ voucher\ benefit\ for\ husbands|brannboll\ voucher\ benefits\ for\ husbands|brannboll\ voucher\ benefit\ for\ wives|brannboll\ voucher\ benefits\ for\ wives|brannboll\ voucher\ benefit\ for\ grandchildren|brannboll\ voucher\ benefits\ for\ grandchildren|brannboll\ voucher\ benefit\ for\ nieces|brannboll\ voucher\ benefits\ for\ nieces|brannboll\ voucher\ benefit\ for\ nephews|brannboll\ voucher\ benefits\ for\ nephews|brannboll\ voucher\ benefit\ for\ uncles|brannboll\ voucher\ benefits\ for\ uncles|brannboll\ voucher\ benefit\ for\ aunts|brannboll\ voucher\ benefits\ for\ aunts|brannboll\ voucher\ benefit\ for\ cousins|brannboll\ voucher\ benefits\ for\ cousins|brannboll\ voucher\ benefit\ wallet|brannboll\ voucher\ benefits\ wallet|brannboll\ voucher\ benefit\ gift|brannboll\ voucher\ benefits\ gift|brannboll\ voucher\ benefit\ coupon|brannboll\ voucher\ benefits\ coupon|brannboll\ voucher\ benefit\ deal|brannboll\ voucher\ benefits\ deal|brannboll\ voucher\ benefit\ credit\ card|brannboll\ voucher\ benefits\ credit\ card|brannboll\ voucher\ benefit\ gift\ card|brannboll\ voucher\ benefits\ gift\ card|brannboll\ voucher\ benefit\ \$2000|brannboll\ voucher\ benefits\ \$2000|brannboll\ voucher\ benefit\ worth\ \$2000|brannboll\ voucher\ benefits\ worth\ \$2000|brannboll\ voucher\ benefit\ up\ to\ \$2000|brannboll\ voucher\ benefits\ up\ to\ \$2000|brannboll\ voucher\ benefit\ \$325|brannboll\ voucher\ benefits\ \$325|brannboll\ voucher\ benefit\ \$375|brannboll\ voucher\ benefits\ \$375|brannboll\ voucher\ benefit…|brannboll\ voucher\ benefits…|brannboll\ voucher\ benefit\ …|brannboll\ voucher\ benefits\ …|brannboll\ voucher\ benefit\-|brannboll\ voucher\ benefits\-|brannboll\ voucher\ benefit\ \-|brannboll\ voucher\ benefits\ \-|brannboll\ voucher\ benefit–|brannboll\ voucher\ benefits–|brannboll\ voucher\ benefit—|brannboll\ voucher\ benefits—|brannboll\ voucher\ benefit\ wallet\ for\ employees|brannboll\ voucher\ benefits\ wallet\ for\ employees|brannboll\ voucher\ benefit\ wallet\ for\ staff|brannboll\ voucher\ benefits\ wallet\ for\ staff|brannboll\ voucher\ benefit\ for\ in\-laws|brannboll\ voucher\ benefits\ for\ in\-laws|brannboll\ voucher\ benefit\ for\ stepchildren|brannboll\ voucher\ benefits\ for\ stepchildren|brannboll\ voucher\ benefit\ for\ stepkids|brannboll\ voucher\ benefits\ for\ stepkids|brannboll\ voucher\ benefit\ for\ foster\ children|brannboll\ voucher\ benefits\ for\ foster\ children|brannboll\ voucher\ benefit\ for\ adopted\ children|brannboll\ voucher\ benefits\ for\ adopted\ children|brannboll\ voucher\ benefit\ for\ godchildren|brannboll\ voucher\ benefits\ for\ godchildren|brannboll\ voucher\ benefit\ for\ grandsons|brannboll\ voucher\ benefits\ for\ grandsons|brannboll\ voucher\ benefit\ for\ granddaughters|brannboll\ voucher\ benefits\ for\ granddaughters|brannboll\ voucher\ benefit\ for\ great\-grandchildren|brannboll\ voucher\ benefits\ for\ great\-grandchildren|brannboll\ voucher\ benefit\ for\ parents\-in\-law|brannboll\ voucher\ benefits\ for\ parents\-in\-law|brannboll\ voucher\ benefit\ for\ mothers\-in\-law|brannboll\ voucher\ benefits\ for\ mothers\-in\-law|brannboll\ voucher\ benefit\ for\ fathers\-in\-law|brannboll\ voucher\ benefits\ for\ fathers\-in\-law|brannboll\ voucher\ benefit\ for\ sisters\-in\-law|brannboll\ voucher\ benefits\ for\ sisters\-in\-law|brannboll\ voucher\ benefit\ for\ brothers\-in\-law|brannboll\ voucher\ benefits\ for\ brothers\-in\-law|brannboll\ voucher\ benefit\ check|brannboll\ voucher\ benefits\ check|brannboll\ voucher\ benefit\ payout|brannboll\ voucher\ benefits\ payout|brannboll\ voucher\ benefit\ app|brannboll\ voucher\ benefits\ app|brannboll\ voucher\ benefit\ portal|brannboll\ voucher\ benefits\ portal|brannboll\ voucher\ benefit\ account|brannboll\ voucher\ benefits\ account|brannboll\ voucher\ benefit\ balance|brannboll\ voucher\ benefits\ balance|brannboll\ voucher\ benefit\ \$2500|brannboll\ voucher\ benefits\ \$2500|brannboll\ voucher\ benefit\ worth\ \$2500|brannboll\ voucher\ benefits\ worth\ \$2500|brannboll\ voucher\ benefit\ up\ to\ \$2500|brannboll\ voucher\ benefits\ up\ to\ \$2500|brannboll\ voucher\ benefit\ \$100|brannboll\ voucher\ benefits\ \$100|brannboll\ voucher\ benefit\ \$425|brannboll\ voucher\ benefits\ \$425|brannboll\ voucher\ benefit\ \$475|brannboll\ voucher\ benefits\ \$475|brannboll\ voucher\ benefit\ each\ month|brannboll\ voucher\ benefits\ each\ month|brannboll\ voucher\ benefit\ every\ month|brannboll\ voucher\ benefits\ every\ month|brannboll\ voucher\ benefit\ each\ year|brannboll\ voucher\ benefits\ each\ year|brannboll\ voucher\ benefit\ every\ year|brannboll\ voucher\ benefits\ every\ year|brannboll\ voucher\ benefit\ each\ week|brannboll\ voucher\ benefits\ each\ week|brannboll\ voucher\ benefit\ every\ week|brannboll\ voucher\ benefits\ every\ week|brannboll\ voucher\ benefit\ each\ day|brannboll\ voucher\ benefits\ each\ day|brannboll\ voucher\ benefit\ every\ day|brannboll\ voucher\ benefits\ every\ day|brannboll\ voucher\ benefit\ per\ week|brannboll\ voucher\ benefits\ per\ week|brannboll\ voucher\ benefit\ per\ day|brannboll\ voucher\ benefits\ per\ day|brannboll\ voucher\ benefit;|brannboll\ voucher\ benefits;|brannboll\ voucher\ benefit,|brannboll\ voucher\ benefits,|brannboll\ voucher\ benefit\ check\ for\ employees|brannboll\ voucher\ benefits\ check\ for\ employees|brannboll\ voucher\ benefit\ account\ for\ staff|brannboll\ voucher\ benefits\ account\ for\ staff|free\ brannboll\ voucher\ benefits\ for\ all\ staff|free\ brannboll\ voucher\ benefit\ for\ all\ employees|free\ brannboll\ voucher\ benefits\ for\ all\ employees|free\ brannboll\ voucher\ benefits\ for\ team|free\ brannboll\ voucher\ benefit\ for\ volunteers|free\ brannboll\ voucher\ benefits\ for\ volunteers|free\ brannboll\ voucher\ benefit\ for\ workers|free\ brannboll\ voucher\ benefits\ for\ workers|free\ brannboll\ voucher\ benefit\ for\ everyone|free\ brannboll\ voucher\ benefits\ for\ everyone|free\ brannboll\ voucher\ benefit\ for\ team\ members|free\ brannboll\ voucher\ benefits\ for\ team\ members|free\ brannboll\ voucher\ benefit\ for\ colleagues|free\ brannboll\ voucher\ benefits\ for\ colleagues|includes\ brannboll\ voucher\ benefit\ for\ staff|includes\ brannboll\ voucher\ benefits\ for\ staff|includes\ brannboll\ voucher\ benefit\ for\ employees|includes\ brannboll\ voucher\ benefits\ for\ employees|includes\ brannboll\ voucher\ benefit\ for\ all\ staff|includes\ brannboll\ voucher\ benefits\ for\ all\ staff|includes\ brannboll\ voucher\ benefit\ for\ all\ employees|includes\ brannboll\ voucher\ benefits\ for\ all\ employees|includes\ brannboll\ voucher\ benefit\ for\ team|includes\ brannboll\ voucher\ benefits\ for\ team|includes\ brannboll\ voucher\ benefit\ for\ volunteers|includes\ brannboll\ voucher\ benefits\ for\ volunteers|includes\ brannboll\ voucher\ benefit\ for\ workers|includes\ brannboll\ voucher\ benefits\ for\ workers|includes\ brannboll\ voucher\ benefit\ for\ everyone|includes\ brannboll\ voucher\ benefits\ for\ everyone|includes\ brannboll\ voucher\ benefit\ for\ team\ members|includes\ brannboll\ voucher\ benefits\ for\ team\ members|includes\ brannboll\ voucher\ benefit\ for\ colleagues|includes\ brannboll\ voucher\ benefits\ for\ colleagues|with\ brannboll\ voucher\ benefit\ for\ staff|with\ brannboll\ voucher\ benefits\ for\ staff|with\ brannboll\ voucher\ benefit\ for\ employees|with\ brannboll\ voucher\ benefits\ for\ employees|with\ brannboll\ voucher\ benefit\ for\ all\ staff|with\ brannboll\ voucher\ benefits\ for\ all\ staff|with\ brannboll\ voucher\ benefit\ for\ all\ employees|with\ brannboll\ voucher\ benefits\ for\ all\ employees|with\ brannboll\ voucher\ benefit\ for\ team|with\ brannboll\ voucher\ benefits\ for\ team|with\ brannboll\ voucher\ benefit\ for\ volunteers|with\ brannboll\ voucher\ benefits\ for\ volunteers|with\ brannboll\ voucher\ benefit\ for\ workers|with\ brannboll\ voucher\ benefits\ for\ workers|with\ brannboll\ voucher\ benefit\ for\ everyone|with\ brannboll\ voucher\ benefits\ for\ everyone|with\ brannboll\ voucher\ benefit\ for\ team\ members|with\ brannboll\ voucher\ benefits\ for\ team\ members|with\ brannboll\ voucher\ benefit\ for\ colleagues|with\ brannboll\ voucher\ benefits\ for\ colleagues|our\ brannboll\ voucher\ benefits\ for\ employees|our\ brannboll\ voucher\ benefit\ for\ all\ staff|our\ brannboll\ voucher\ benefits\ for\ all\ staff|our\ brannboll\ voucher\ benefit\ for\ all\ employees|our\ brannboll\ voucher\ benefits\ for\ all\ employees|our\ brannboll\ voucher\ benefits\ for\ team|our\ brannboll\ voucher\ benefit\ for\ volunteers|our\ brannboll\ voucher\ benefits\ for\ volunteers|our\ brannboll\ voucher\ benefit\ for\ workers|our\ brannboll\ voucher\ benefits\ for\ workers|our\ brannboll\ voucher\ benefit\ for\ everyone|our\ brannboll\ voucher\ benefits\ for\ everyone|our\ brannboll\ voucher\ benefit\ for\ team\ members|our\ brannboll\ voucher\ benefits\ for\ team\ members|our\ brannboll\ voucher\ benefit\ for\ colleagues|our\ brannboll\ voucher\ benefits\ for\ colleagues|your\ brannboll\ voucher\ benefits\ for\ staff|your\ brannboll\ voucher\ benefit\ for\ employees|your\ brannboll\ voucher\ benefits\ for\ employees|your\ brannboll\ voucher\ benefit\ for\ all\ staff|your\ brannboll\ voucher\ benefits\ for\ all\ staff|your\ brannboll\ voucher\ benefit\ for\ all\ employees|your\ brannboll\ voucher\ benefits\ for\ all\ employees|your\ brannboll\ voucher\ benefit\ for\ team|your\ brannboll\ voucher\ benefits\ for\ team|your\ brannboll\ voucher\ benefit\ for\ volunteers|your\ brannboll\ voucher\ benefits\ for\ volunteers|your\ brannboll\ voucher\ benefit\ for\ workers|your\ brannboll\ voucher\ benefits\ for\ workers|your\ brannboll\ voucher\ benefit\ for\ everyone|your\ brannboll\ voucher\ benefits\ for\ everyone|your\ brannboll\ voucher\ benefit\ for\ team\ members|your\ brannboll\ voucher\ benefits\ for\ team\ members|your\ brannboll\ voucher\ benefit\ for\ colleagues|your\ brannboll\ voucher\ benefits\ for\ colleagues|brannboll\ voucher\ benefit\ for\ widows|brannboll\ voucher\ benefits\ for\ widows|brannboll\ voucher\ benefit\ for\ widowers|brannboll\ voucher\ benefits\ for\ widowers|brannboll\ voucher\ benefit\ for\ orphans|brannboll\ voucher\ benefits\ for\ orphans|brannboll\ voucher\ benefit\ for\ foster\ parents|brannboll\ voucher\ benefits\ for\ foster\ parents|brannboll\ voucher\ benefit\ for\ single\ parents|brannboll\ voucher\ benefits\ for\ single\ parents|brannboll\ voucher\ benefit\ for\ new\ parents|brannboll\ voucher\ benefits\ for\ new\ parents|brannboll\ voucher\ benefit\ for\ expecting\ mothers|brannboll\ voucher\ benefits\ for\ expecting\ mothers|brannboll\ voucher\ benefit\ for\ pregnant\ women|brannboll\ voucher\ benefits\ for\ pregnant\ women|brannboll\ voucher\ benefit\ helpline|brannboll\ voucher\ benefits\ helpline|brannboll\ voucher\ benefit\ hotline|brannboll\ voucher\ benefits\ hotline|brannboll\ voucher\ benefit\ center|brannboll\ voucher\ benefits\ center|brannboll\ voucher\ benefit\ centre|brannboll\ voucher\ benefits\ centre|brannboll\ voucher\ benefit\ office|brannboll\ voucher\ benefits\ office|brannboll\ voucher\ benefit\ desk|brannboll\ voucher\ benefits\ desk|brannboll\ voucher\ benefit\ line|brannboll\ voucher\ benefits\ line|brannboll\ voucher\ benefit\ \$3000|brannboll\ voucher\ benefits\ \$3000|brannboll\ voucher\ benefit\ worth\ \$3000|brannboll\ voucher\ benefits\ worth\ \$3000|brannboll\ voucher\ benefit\ up\ to\ \$3000|brannboll\ voucher\ benefits\ up\ to\ \$3000|brannboll\ voucher\ benefit\ \$525|brannboll\ voucher\ benefits\ \$525|brannboll\ voucher\ benefit\ \$575|brannboll\ voucher\ benefits\ \$575|brannboll\ voucher\ benefit\ twice\ a\ month|brannboll\ voucher\ benefits\ twice\ a\ month|brannboll\ voucher\ benefit\ twice\ a\ year|brannboll\ voucher\ benefits\ twice\ a\ year|brannboll\ voucher\ benefit\ once\ a\ month|brannboll\ voucher\ benefits\ once\ a\ month|brannboll\ voucher\ benefit\ once\ a\ year|brannboll\ voucher\ benefits\ once\ a\ year|brannboll\ voucher\ benefit\.\.|brannboll\ voucher\ benefits\.\.|free\ brannboll\-voucher\ benefit|free\ brannboll\-voucher\ benefits|includes\ brannboll\-voucher\ benefit|includes\ brannboll\-voucher\ benefits|with\ brannboll\-voucher\ benefit|with\ brannboll\-voucher\ benefits|our\ brannboll\-voucher\ benefit|our\ brannboll\-voucher\ benefits|your\ brannboll\-voucher\ benefit|your\ brannboll\-voucher\ benefits|a\ brannboll\-voucher\ benefits|the\ brannboll\-voucher\ benefit|monthly\ brannboll\-voucher\ benefit|monthly\ brannboll\-voucher\ benefits|annual\ brannboll\-voucher\ benefit|annual\ brannboll\-voucher\ benefits|generous\ brannboll\-voucher\ benefit|generous\ brannboll\-voucher\ benefits|paid\ brannboll\-voucher\ benefit|paid\ brannboll\-voucher\ benefits|brannboll\-voucher\ benefits\ for\ employees|brannboll\-voucher\ benefits\ for\ all\ staff|brannboll\-voucher\ benefits\ for\ all\ employees|brannboll\-voucher\ benefits\ for\ team|brannboll\-voucher\ benefit\ for\ volunteers|brannboll\-voucher\ benefits\ for\ volunteers|brannboll\-voucher\ benefit\ for\ workers|brannboll\-voucher\ benefits\ for\ workers|brannboll\-voucher\ benefit\ for\ everyone|brannboll\-voucher\ benefits\ for\ everyone|brannboll\-voucher\ benefit\ for\ team\ members|brannboll\-voucher\ benefits\ for\ team\ members|brannboll\-voucher\ benefit\ for\ colleagues|brannboll\-voucher\ benefits\ for\ colleagues|brannboll\-voucher\ benefit\ for\ contractors|brannboll\-voucher\ benefits\ for\ contractors|brannboll\-voucher\ benefit\ for\ interns|brannboll\-voucher\ benefits\ for\ interns|brannboll\-voucher\ benefit\ package|brannboll\-voucher\ benefits\ package|brannboll\-voucher\ benefit\ scheme|brannboll\-voucher\ benefits\ scheme|brannboll\-voucher\ benefit\ policy|brannboll\-voucher\ benefits\ policy|brannboll\-voucher\ benefit\ perk|brannboll\-voucher\ benefits\ perk|brannboll\-voucher\ benefit\ options|brannboll\-voucher\ benefits\ options|brannboll\ voucher\ benefit\ \$3500|brannboll\ voucher\ benefits\ \$3500|brannboll\ voucher\ benefit\ worth\ \$3500|brannboll\ voucher\ benefits\ worth\ \$3500|brannboll\ voucher\ benefit\ up\ to\ \$3500|brannboll\ voucher\ benefits\ up\ to\ \$3500|brannboll\ voucher\ benefit\ \$625|brannboll\ voucher\ benefits\ \$625|brannboll\ voucher\ benefit\ \$675|brannboll\ voucher\ benefits\ \$675|brannboll\ voucher\ benefit\ for\ stepparents|brannboll\ voucher\ benefits\ for\ stepparents|brannboll\ voucher\ benefit\ for\ stepmothers|brannboll\ voucher\ benefits\ for\ stepmothers|brannboll\ voucher\ benefit\ for\ stepfathers|brannboll\ voucher\ benefits\ for\ stepfathers|brannboll\ voucher\ benefit\ for\ godparents|brannboll\ voucher\ benefits\ for\ godparents|brannboll\ voucher\ benefit\ for\ godmothers|brannboll\ voucher\ benefits\ for\ godmothers|brannboll\ voucher\ benefit\ for\ godfathers|brannboll\ voucher\ benefits\ for\ godfathers|brannboll\ voucher\ benefit\ for\ boyfriends|brannboll\ voucher\ benefits\ for\ boyfriends|brannboll\ voucher\ benefit\ for\ girlfriends|brannboll\ voucher\ benefits\ for\ girlfriends|brannboll\ voucher\ benefit\ marketplace|brannboll\ voucher\ benefits\ marketplace|brannboll\ voucher\ benefit\ store|brannboll\ voucher\ benefits\ store|brannboll\ voucher\ benefit\ shop|brannboll\ voucher\ benefits\ shop|brannboll\ voucher\ benefit\ catalog|brannboll\ voucher\ benefits\ catalog|brannboll\ voucher\ benefit\ catalogue|brannboll\ voucher\ benefits\ catalogue|brannboll\ voucher\ benefit\ directory|brannboll\ voucher\ benefits\ directory|brannboll\ voucher\ benefit\ guide|brannboll\ voucher\ benefits\ guide|brannboll\ voucher\ benefit\ handbook|brannboll\ voucher\ benefits\ handbook|brannboll\ voucher\ benefit\ every\ other\ month|brannboll\ voucher\ benefits\ every\ other\ month|brannboll\ voucher\ benefit\ every\ other\ year|brannboll\ voucher\ benefits\ every\ other\ year|brannboll\ voucher\ benefit\ every\ other\ week|brannboll\ voucher\ benefits\ every\ other\ week|brannboll\ voucher\ benefit\ twice\ weekly|brannboll\ voucher\ benefits\ twice\ weekly|brannboll\ voucher\ benefit\ twice\ monthly|brannboll\ voucher\ benefits\ twice\ monthly|brannboll\ voucher\ benefit\ twice\ yearly|brannboll\ voucher\ benefits\ twice\ yearly|brannboll\ voucher\ benefit\ once\ weekly|brannboll\ voucher\ benefits\ once\ weekly|brannboll\ voucher\ benefits\.\.\.|"brannboll\ voucher\ benefit"|"brannboll\ voucher\ benefits"|'brannboll\ voucher\ benefit'|'brannboll\ voucher\ benefits'|“brannboll\ voucher\ benefit”|“brannboll\ voucher\ benefits”|‘brannboll\ voucher\ benefit’|‘brannboll\ voucher\ benefits’|\[brannboll\ voucher\ benefit\]|\[brannboll\ voucher\ benefits\]|\{brannboll\ voucher\ benefit\}|\{brannboll\ voucher\ benefits\}|«brannboll\ voucher\ benefit»|«brannboll\ voucher\ benefits»|\(brannboll\ voucher\ benefit|\(brannboll\ voucher\ benefits|\[brannboll\ voucher\ benefit|\[brannboll\ voucher\ benefits|brannboll​\ voucher\ benefit|brannboll​\ voucher\ benefits|brannboll\ voucher\ bene​fit|brannboll\ voucher\ bene​fits|brannboll‌\ voucher\ benefit|brannboll‌\ voucher\ benefits|brannboll\ voucher\ bene‌fit|brannboll\ voucher\ bene‌fits|brannboll‍\ voucher\ benefit|brannboll‍\ voucher\ benefits|brannboll\ voucher\ bene‍fit|brannboll\ voucher\ bene‍fits|brannboll­\ voucher\ benefit|brannboll­\ voucher\ benefits|brannboll\ voucher\ bene­fit|brannboll\ voucher\ bene­fits|brannboll⁠\ voucher\ benefit|brannboll⁠\ voucher\ benefits|brannboll\ voucher\ bene⁠fit|brannboll\ voucher\ bene⁠fits|brannboll﻿\ voucher\ benefit|brannboll﻿\ voucher\ benefits|brannboll\ voucher\ bene﻿fit|brannboll\ voucher\ bene﻿fits|brannboll\ voucher\ benefit\ \&\ perks|brannboll\ voucher\ benefits\ \&\ perks|brannboll\ voucher\ benefit\ \+\ perks|brannboll\ voucher\ benefits\ \+\ perks|brannboll\ voucher\ benefit\ \&\ benefits|brannboll\ voucher\ benefits\ \&\ benefits|brannboll\ voucher\ benefit\ \+\ benefits|brannboll\ voucher\ benefits\ \+\ benefits|brannboll\ voucher\ benefit\ \&\ extras|brannboll\ voucher\ benefits\ \&\ extras|brannboll\ voucher\ benefit\ \+\ extras|brannboll\ voucher\ benefits\ \+\ extras|plus\ brannboll\ voucher\ benefit|plus\ brannboll\ voucher\ benefits|plus\ brannboll\ voucher\ benefit\ program|plus\ brannboll\ voucher\ benefits\ program|also\ brannboll\ voucher\ benefit|also\ brannboll\ voucher\ benefits|also\ brannboll\ voucher\ benefit\ program|also\ brannboll\ voucher\ benefits\ program|our\ brannboll\ voucher\ benefit\ scheme|our\ brannboll\ voucher\ benefits\ scheme|our\ brannboll\ voucher\ benefit\ perk|our\ brannboll\ voucher\ benefits\ perk|your\ brannboll\ voucher\ benefits\ program|your\ brannboll\ voucher\ benefits\ plan|your\ brannboll\ voucher\ benefit\ package|your\ brannboll\ voucher\ benefits\ package|your\ brannboll\ voucher\ benefit\ scheme|your\ brannboll\ voucher\ benefits\ scheme|your\ brannboll\ voucher\ benefit\ perk|your\ brannboll\ voucher\ benefits\ perk|the\ brannboll\ voucher\ benefits\ program|the\ brannboll\ voucher\ benefits\ scheme|the\ brannboll\ voucher\ benefits\ perk|a\ brannboll\ voucher\ benefits\ scheme|a\ brannboll\ voucher\ benefits\ perk|free\ brannboll\ voucher\ benefit\ package|free\ brannboll\ voucher\ benefits\ package|free\ brannboll\ voucher\ benefit\ scheme|free\ brannboll\ voucher\ benefits\ scheme|free\ brannboll\ voucher\ benefit\ perk|free\ brannboll\ voucher\ benefits\ perk|staff\ brannboll\ voucher\ benefits\ program|staff\ brannboll\ voucher\ benefit\ plan|staff\ brannboll\ voucher\ benefits\ plan|staff\ brannboll\ voucher\ benefit\ package|staff\ brannboll\ voucher\ benefits\ package|staff\ brannboll\ voucher\ benefit\ scheme|staff\ brannboll\ voucher\ benefits\ scheme|staff\ brannboll\ voucher\ benefit\ perk|staff\ brannboll\ voucher\ benefits\ perk|employee\ brannboll\ voucher\ benefits\ plan|employee\ brannboll\ voucher\ benefit\ package|employee\ brannboll\ voucher\ benefits\ package|employee\ brannboll\ voucher\ benefit\ scheme|employee\ brannboll\ voucher\ benefits\ scheme|employee\ brannboll\ voucher\ benefit\ perk|employee\ brannboll\ voucher\ benefits\ perk|monthly\ brannboll\ voucher\ benefit\ scheme|monthly\ brannboll\ voucher\ benefits\ scheme|monthly\ brannboll\ voucher\ benefit\ perk|monthly\ brannboll\ voucher\ benefits\ perk|annual\ brannboll\ voucher\ benefits\ program|annual\ brannboll\ voucher\ benefits\ plan|annual\ brannboll\ voucher\ benefits\ package|annual\ brannboll\ voucher\ benefit\ scheme|annual\ brannboll\ voucher\ benefits\ scheme|annual\ brannboll\ voucher\ benefit\ perk|annual\ brannboll\ voucher\ benefits\ perk|generous\ brannboll\ voucher\ benefits\ plan|generous\ brannboll\ voucher\ benefits\ package|generous\ brannboll\ voucher\ benefit\ scheme|generous\ brannboll\ voucher\ benefits\ scheme|generous\ brannboll\ voucher\ benefit\ perk|generous\ brannboll\ voucher\ benefits\ perk|paid\ brannboll\ voucher\ benefit\ program|paid\ brannboll\ voucher\ benefits\ program|paid\ brannboll\ voucher\ benefit\ plan|paid\ brannboll\ voucher\ benefits\ plan|paid\ brannboll\ voucher\ benefit\ package|paid\ brannboll\ voucher\ benefits\ package|paid\ brannboll\ voucher\ benefit\ scheme|paid\ brannboll\ voucher\ benefits\ scheme|paid\ brannboll\ voucher\ benefit\ perk|paid\ brannboll\ voucher\ benefits\ perk|includes\ brannboll\ voucher\ benefit\ program|includes\ brannboll\ voucher\ benefits\ program|includes\ brannboll\ voucher\ benefit\ plan|includes\ brannboll\ voucher\ benefits\ plan|includes\ brannboll\ voucher\ benefit\ package|includes\ brannboll\ voucher\ benefits\ package|includes\ brannboll\ voucher\ benefit\ scheme|includes\ brannboll\ voucher\ benefits\ scheme|includes\ brannboll\ voucher\ benefit\ perk|includes\ brannboll\ voucher\ benefits\ perk|with\ brannboll\ voucher\ benefit\ program|with\ brannboll\ voucher\ benefits\ program|with\ brannboll\ voucher\ benefit\ plan|with\ brannboll\ voucher\ benefits\ plan|with\ brannboll\ voucher\ benefit\ package|with\ brannboll\ voucher\ benefits\ package|with\ brannboll\ voucher\ benefit\ scheme|with\ brannboll\ voucher\ benefits\ scheme|with\ brannboll\ voucher\ benefit\ perk|with\ brannboll\ voucher\ benefits\ perk|brannboll\ voucher\ benefit\ for\ fiances|brannboll\ voucher\ benefits\ for\ fiances|brannboll\ voucher\ benefit\ for\ fiancees|brannboll\ voucher\ benefits\ for\ fiancees|brannboll\ voucher\ benefit\ for\ roommates|brannboll\ voucher\ benefits\ for\ roommates|brannboll\ voucher\ benefit\ for\ housemates|brannboll\ voucher\ benefits\ for\ housemates|brannboll\ voucher\ benefit\ for\ neighbors|brannboll\ voucher\ benefits\ for\ neighbors|brannboll\ voucher\ benefit\ for\ neighbours|brannboll\ voucher\ benefits\ for\ neighbours|brannboll\ voucher\ benefit\ for\ guests|brannboll\ voucher\ benefits\ for\ guests|brannboll\ voucher\ benefit\ for\ visitors|brannboll\ voucher\ benefits\ for\ visitors|brannboll\ voucher\ benefit\ lounge|brannboll\ voucher\ benefits\ lounge|brannboll\ voucher\ benefit\ room|brannboll\ voucher\ benefits\ room|brannboll\ voucher\ benefit\ space|brannboll\ voucher\ benefits\ space|brannboll\ voucher\ benefit\ area|brannboll\ voucher\ benefits\ area|brannboll\ voucher\ benefit\ zone|brannboll\ voucher\ benefits\ zone|brannboll\ voucher\ benefit\ corner|brannboll\ voucher\ benefits\ corner|brannboll\ voucher\ benefit\ hub|brannboll\ voucher\ benefits\ hub|brannboll\ voucher\ benefit\ club|brannboll\ voucher\ benefits\ club|brannboll\ voucher\ benefit\ \$4000|brannboll\ voucher\ benefits\ \$4000|brannboll\ voucher\ benefit\ worth\ \$4000|brannboll\ voucher\ benefits\ worth\ \$4000|brannboll\ voucher\ benefit\ up\ to\ \$4000|brannboll\ voucher\ benefits\ up\ to\ \$4000|brannboll\ voucher\ benefit\ \$725|brannboll\ voucher\ benefits\ \$725|brannboll\ voucher\ benefit\ \$775|brannboll\ voucher\ benefits\ \$775|brannboll\ voucher\ benefit\ every\ fortnight|brannboll\ voucher\ benefits\ every\ fortnight|brannboll\ voucher\ benefit\ fortnightly|brannboll\ voucher\ benefits\ fortnightly|brannboll\ voucher\ benefit\ biweekly|brannboll\ voucher\ benefits\ biweekly|brannboll\ voucher\ benefit\ every\ two\ weeks|brannboll\ voucher\ benefits\ every\ two\ weeks|brannboll\ voucher\ benefit\ every\ two\ months|brannboll\ voucher\ benefits\ every\ two\ months|brannboll\ voucher\ benefit\~|brannboll\ voucher\ benefits\~|brannboll\ voucher\ benefit\*|brannboll\ voucher\ benefits\*|brannboll\ voucher\ benefit\ for\ landlords|brannboll\ voucher\ benefits\ for\ landlords|brannboll\ voucher\ benefit\ for\ landladies|brannboll\ voucher\ benefits\ for\ landladies|brannboll\ voucher\ benefit\ for\ tenants|brannboll\ voucher\ benefits\ for\ tenants|brannboll\ voucher\ benefit\ for\ renters|brannboll\ voucher\ benefits\ for\ renters|brannboll\ voucher\ benefit\ for\ homeowners|brannboll\ voucher\ benefits\ for\ homeowners|brannboll\ voucher\ benefit\ for\ residents|brannboll\ voucher\ benefits\ for\ residents|brannboll\ voucher\ benefit\ for\ occupants|brannboll\ voucher\ benefits\ for\ occupants|brannboll\ voucher\ benefit\ for\ dwellers|brannboll\ voucher\ benefits\ for\ dwellers|brannboll\ voucher\ benefit\ for\ lodgers|brannboll\ voucher\ benefits\ for\ lodgers|brannboll\ voucher\ benefit\ for\ boarders|brannboll\ voucher\ benefits\ for\ boarders|brannboll\ voucher\ benefit\ arena|brannboll\ voucher\ benefits\ arena|brannboll\ voucher\ benefit\ stadium|brannboll\ voucher\ benefits\ stadium|brannboll\ voucher\ benefit\ venue|brannboll\ voucher\ benefits\ venue|brannboll\ voucher\ benefit\ campus|brannboll\ voucher\ benefits\ campus|brannboll\ voucher\ benefit\ facility|brannboll\ voucher\ benefits\ facility|brannboll\ voucher\ benefit\ complex|brannboll\ voucher\ benefits\ complex|brannboll\ voucher\ benefit\ pavilion|brannboll\ voucher\ benefits\ pavilion|brannboll\ voucher\ benefit\ terrace|brannboll\ voucher\ benefits\ terrace|brannboll\ voucher\ benefit\ balcony|brannboll\ voucher\ benefits\ balcony|brannboll\ voucher\ benefit\ deck|brannboll\ voucher\ benefits\ deck|brannboll\ voucher\ benefit\ patio|brannboll\ voucher\ benefits\ patio|brannboll\ voucher\ benefit\ \$4500|brannboll\ voucher\ benefits\ \$4500|brannboll\ voucher\ benefit\ worth\ \$4500|brannboll\ voucher\ benefits\ worth\ \$4500|brannboll\ voucher\ benefit\ up\ to\ \$4500|brannboll\ voucher\ benefits\ up\ to\ \$4500|brannboll\ voucher\ benefit\ \$825|brannboll\ voucher\ benefits\ \$825|brannboll\ voucher\ benefit\ \$875|brannboll\ voucher\ benefits\ \$875|brannboll\ voucher\ benefit\ each\ quarter|brannboll\ voucher\ benefits\ each\ quarter|brannboll\ voucher\ benefit\ per\ quarter|brannboll\ voucher\ benefits\ per\ quarter|brannboll\ voucher\ benefit\ every\ semester|brannboll\ voucher\ benefits\ every\ semester|brannboll\ voucher\ benefit\ each\ semester|brannboll\ voucher\ benefits\ each\ semester|brannboll\ voucher\ benefit\ per\ semester|brannboll\ voucher\ benefits\ per\ semester|brannboll\ voucher\ benefit\ every\ trimester|brannboll\ voucher\ benefits\ every\ trimester|brannboll\ voucher\ benefit\^|brannboll\ voucher\ benefits\^|brannboll\ voucher\ benefit\#|brannboll\ voucher\ benefits\#|brannboll\ voucher\ benefit@|brannboll\ voucher\ benefits@|•brannboll\ voucher\ benefit|•brannboll\ voucher\ benefits|\*\ brannboll\ voucher\ benefit|\*\ brannboll\ voucher\ benefits|>\ brannboll\ voucher\ benefit|>\ brannboll\ voucher\ benefits|—\ brannboll\ voucher\ benefit|—\ brannboll\ voucher\ benefits|–\ brannboll\ voucher\ benefit|–\ brannboll\ voucher\ benefits|enjoy\ brannboll\ voucher\ benefit|enjoy\ brannboll\ voucher\ benefits|enjoy\ brannboll\ voucher\ benefit\ program|enjoy\ brannboll\ voucher\ benefits\ program|get\ brannboll\ voucher\ benefit|get\ brannboll\ voucher\ benefits|get\ brannboll\ voucher\ benefit\ program|get\ brannboll\ voucher\ benefits\ program|receive\ brannboll\ voucher\ benefit|receive\ brannboll\ voucher\ benefits|receive\ brannboll\ voucher\ benefit\ program|receive\ brannboll\ voucher\ benefits\ program|offering\ brannboll\ voucher\ benefit|offering\ brannboll\ voucher\ benefits|offering\ brannboll\ voucher\ benefit\ program|offering\ brannboll\ voucher\ benefits\ program|providing\ brannboll\ voucher\ benefit|providing\ brannboll\ voucher\ benefits|providing\ brannboll\ voucher\ benefit\ program|providing\ brannboll\ voucher\ benefits\ program|featuring\ brannboll\ voucher\ benefit|featuring\ brannboll\ voucher\ benefits|featuring\ brannboll\ voucher\ benefit\ program|featuring\ brannboll\ voucher\ benefits\ program|brannboll\ voucher\ benefit\ \&\ rewards|brannboll\ voucher\ benefits\ \&\ rewards|brannboll\ voucher\ benefit\ \+\ rewards|brannboll\ voucher\ benefits\ \+\ rewards|brannboll\ voucher\ benefit\ \&\ savings|brannboll\ voucher\ benefits\ \&\ savings|brannboll\ voucher\ benefit\ \+\ savings|brannboll\ voucher\ benefits\ \+\ savings|brannboll\ voucher\ benefit\ \&\ discounts|brannboll\ voucher\ benefits\ \&\ discounts|brannboll\ voucher\ benefit\ \+\ discounts|brannboll\ voucher\ benefits\ \+\ discounts|‹brannboll\ voucher\ benefit›|‹brannboll\ voucher\ benefits›|„brannboll\ voucher\ benefit“|„brannboll\ voucher\ benefits“|〈brannboll\ voucher\ benefit〉|〈brannboll\ voucher\ benefits〉|​brannboll\ voucher\ benefit|​brannboll\ voucher\ benefits|brannboll\ voucher\ benefit​|brannboll\ voucher\ benefits​|⁠brannboll\ voucher\ benefit|⁠brannboll\ voucher\ benefits|brannboll\ voucher\ benefit⁠|brannboll\ voucher\ benefits⁠|﻿brannboll\ voucher\ benefit|﻿brannboll\ voucher\ benefits|brannboll\ voucher\ benefit﻿|brannboll\ voucher\ benefits﻿|great\ brannboll\ voucher\ benefit|great\ brannboll\ voucher\ benefits|great\ brannboll\ voucher\ benefit\ program|discounted\ brannboll\ voucher\ benefit|discounted\ brannboll\ voucher\ benefits|discounted\ brannboll\ voucher\ benefit\ program|employer\-paid\ brannboll\ voucher\ benefit|employer\-paid\ brannboll\ voucher\ benefits|employer\-paid\ brannboll\ voucher\ benefit\ program|company\-paid\ brannboll\ voucher\ benefit|company\-paid\ brannboll\ voucher\ benefits|company\-paid\ brannboll\ voucher\ benefit\ program|exclusive\ brannboll\ voucher\ benefit|exclusive\ brannboll\ voucher\ benefits|exclusive\ brannboll\ voucher\ benefit\ program|premium\ brannboll\ voucher\ benefit|premium\ brannboll\ voucher\ benefits|premium\ brannboll\ voucher\ benefit\ program|brannboll\ voucher\ benefit\ after\ probation|brannboll\ voucher\ benefits\ after\ probation|brannboll\ voucher\ benefit\ for\ part\-time\ employees|brannboll\ voucher\ benefits\ for\ part\-time\ employees|brannboll\ voucher\ benefit\ for\ full\-time\ employees|brannboll\ voucher\ benefits\ for\ full\-time\ employees|brannboll\ voucher\ benefit\?\?|brannboll\ voucher\ benefits\?\?|brannboll\ voucher\ benefits!\?|brannboll\ voucher\ benefit\ for\ customers|brannboll\ voucher\ benefits\ for\ customers|brannboll\ voucher\ benefit\ for\ clients|brannboll\ voucher\ benefits\ for\ clients|brannboll\ voucher\ benefits\ for\ members|brannboll\ voucher\ benefit\ for\ subscribers|brannboll\ voucher\ benefits\ for\ subscribers|brannboll\ voucher\ benefit\ for\ patrons|brannboll\ voucher\ benefits\ for\ patrons|brannboll\ voucher\ benefit\ for\ shoppers|brannboll\ voucher\ benefits\ for\ shoppers|brannboll\ voucher\ benefit\ for\ buyers|brannboll\ voucher\ benefits\ for\ buyers|brannboll\ voucher\ benefit\ for\ users|brannboll\ voucher\ benefits\ for\ users|brannboll\ voucher\ benefit\ studio|brannboll\ voucher\ benefits\ studio|brannboll\ voucher\ benefit\ gymnasium|brannboll\ voucher\ benefits\ gymnasium|brannboll\ voucher\ benefit\ courtyard|brannboll\ voucher\ benefits\ courtyard|brannboll\ voucher\ benefit\ garden|brannboll\ voucher\ benefits\ garden|brannboll\ voucher\ benefit\ rooftop|brannboll\ voucher\ benefits\ rooftop|brannboll\ voucher\ benefit\ clubhouse|brannboll\ voucher\ benefits\ clubhouse|brannboll\ voucher\ benefit\ lodge|brannboll\ voucher\ benefits\ lodge|brannboll\ voucher\ benefit\ resort|brannboll\ voucher\ benefits\ resort|brannboll\ voucher\ benefit\ \$5000|brannboll\ voucher\ benefits\ \$5000|brannboll\ voucher\ benefit\ worth\ \$5000|brannboll\ voucher\ benefits\ worth\ \$5000|brannboll\ voucher\ benefit\ up\ to\ \$5000|brannboll\ voucher\ benefits\ up\ to\ \$5000|brannboll\ voucher\ benefit\ \$925|brannboll\ voucher\ benefits\ \$925|brannboll\ voucher\ benefit\ \$975|brannboll\ voucher\ benefits\ \$975|brannboll\ voucher\ benefit\ per\ annum|brannboll\ voucher\ benefits\ per\ annum|brannboll\ voucher\ benefit\ each\ trimester|brannboll\ voucher\ benefits\ each\ trimester|brannboll\ voucher\ benefit\ per\ trimester|brannboll\ voucher\ benefits\ per\ trimester|brannboll\ voucher\ benefit\ every\ academic\ year|brannboll\ voucher\ benefits\ every\ academic\ year|brannboll\ voucher\ benefit\ each\ academic\ year|brannboll\ voucher\ benefits\ each\ academic\ year|claim\ brannboll\ voucher\ benefit|claim\ brannboll\ voucher\ benefits|redeem\ brannboll\ voucher\ benefit|redeem\ brannboll\ voucher\ benefits|unlock\ brannboll\ voucher\ benefit|unlock\ brannboll\ voucher\ benefits|access\ brannboll\ voucher\ benefit|access\ brannboll\ voucher\ benefits|explore\ brannboll\ voucher\ benefit|explore\ brannboll\ voucher\ benefits|discover\ brannboll\ voucher\ benefit|discover\ brannboll\ voucher\ benefits|brannboll\ voucher\ benefit\ \&\ bonuses|brannboll\ voucher\ benefits\ \&\ bonuses|brannboll\ voucher\ benefit\ \+\ bonuses|brannboll\ voucher\ benefits\ \+\ bonuses|brannboll\ voucher\ benefit\ \&\ offers|brannboll\ voucher\ benefits\ \&\ offers|brannboll\ voucher\ benefit\ \+\ offers|brannboll\ voucher\ benefits\ \+\ offers|brannboll\ voucher\ benefit\ \&\ deals|brannboll\ voucher\ benefits\ \&\ deals|brannboll\ voucher\ benefit\ \+\ deals|brannboll\ voucher\ benefits\ \+\ deals|《brannboll\ voucher\ benefit》|《brannboll\ voucher\ benefits》|「brannboll\ voucher\ benefit」|「brannboll\ voucher\ benefits」|【brannboll\ voucher\ benefit】|【brannboll\ voucher\ benefits】|brannboll\ voucher\ benefit%|brannboll\ voucher\ benefits%|amazing\ brannboll\ voucher\ benefit|amazing\ brannboll\ voucher\ benefits|amazing\ brannboll\ voucher\ benefit\ program|wonderful\ brannboll\ voucher\ benefit|wonderful\ brannboll\ voucher\ benefits|wonderful\ brannboll\ voucher\ benefit\ program|outstanding\ brannboll\ voucher\ benefit|outstanding\ brannboll\ voucher\ benefits|outstanding\ brannboll\ voucher\ benefit\ program|exceptional\ brannboll\ voucher\ benefit|exceptional\ brannboll\ voucher\ benefits|exceptional\ brannboll\ voucher\ benefit\ program|special\ brannboll\ voucher\ benefit|special\ brannboll\ voucher\ benefits|special\ brannboll\ voucher\ benefit\ program|unique\ brannboll\ voucher\ benefit|unique\ brannboll\ voucher\ benefits|unique\ brannboll\ voucher\ benefit\ program|\$200\ brannboll\ voucher\ benefit|\$200\ brannboll\ voucher\ benefits|\$500\ brannboll\ voucher\ benefit|\$500\ brannboll\ voucher\ benefits|brannboll\ voucher\ benefit\ up\ to\ \$500|brannboll\ voucher\ benefits\ up\ to\ \$500|brannboll\ voucher\ benefit\ on\ fridays|brannboll\ voucher\ benefits\ on\ fridays|brannboll\ voucher\ benefit\ on\ weekends|brannboll\ voucher\ benefits\ on\ weekends|brannboll\ voucher\ benefit\ every\ friday|brannboll\ voucher\ benefit\ each\ friday|brannboll\ voucher\ benefit\ for\ athletes|brannboll\ voucher\ benefits\ for\ athletes|brannboll\ voucher\ benefit\ for\ players|brannboll\ voucher\ benefits\ for\ players|brannboll\ voucher\ benefit\ for\ coaches|brannboll\ voucher\ benefits\ for\ coaches|brannboll\ voucher\ benefit\ for\ referees|brannboll\ voucher\ benefits\ for\ referees|brannboll\ voucher\ benefit\ for\ spectators|brannboll\ voucher\ benefits\ for\ spectators|brannboll\ voucher\ benefit\ for\ fans|brannboll\ voucher\ benefits\ for\ fans|brannboll\ voucher\ benefit\ for\ supporters|brannboll\ voucher\ benefits\ for\ supporters|brannboll\ voucher\ benefit\ field|brannboll\ voucher\ benefits\ field|brannboll\ voucher\ benefit\ court|brannboll\ voucher\ benefits\ court|brannboll\ voucher\ benefit\ pitch|brannboll\ voucher\ benefits\ pitch|brannboll\ voucher\ benefit\ rink|brannboll\ voucher\ benefits\ rink|brannboll\ voucher\ benefit\ pool|brannboll\ voucher\ benefits\ pool|brannboll\ voucher\ benefit\ track|brannboll\ voucher\ benefits\ track|brannboll\ voucher\ benefit\ trail|brannboll\ voucher\ benefits\ trail|brannboll\ voucher\ benefit\ beach|brannboll\ voucher\ benefits\ beach|brannboll\ voucher\ benefit\ \$5500|brannboll\ voucher\ benefits\ \$5500|brannboll\ voucher\ benefit\ worth\ \$5500|brannboll\ voucher\ benefits\ worth\ \$5500|brannboll\ voucher\ benefit\ up\ to\ \$5500|brannboll\ voucher\ benefits\ up\ to\ \$5500|brannboll\ voucher\ benefit\ \$1025|brannboll\ voucher\ benefits\ \$1025|brannboll\ voucher\ benefit\ \$1075|brannboll\ voucher\ benefits\ \$1075|brannboll\ voucher\ benefit\ each\ season|brannboll\ voucher\ benefits\ each\ season|brannboll\ voucher\ benefit\ per\ season|brannboll\ voucher\ benefits\ per\ season|brannboll\ voucher\ benefit\ every\ term|brannboll\ voucher\ benefits\ every\ term|brannboll\ voucher\ benefit\ each\ term|brannboll\ voucher\ benefits\ each\ term|brannboll\ voucher\ benefit\ per\ term|brannboll\ voucher\ benefits\ per\ term|join\ brannboll\ voucher\ benefit|join\ brannboll\ voucher\ benefits|try\ brannboll\ voucher\ benefit|try\ brannboll\ voucher\ benefits|book\ brannboll\ voucher\ benefit|book\ brannboll\ voucher\ benefits|reserve\ brannboll\ voucher\ benefit|reserve\ brannboll\ voucher\ benefits|schedule\ brannboll\ voucher\ benefit|schedule\ brannboll\ voucher\ benefits|attend\ brannboll\ voucher\ benefit|attend\ brannboll\ voucher\ benefits|brannboll\ voucher\ benefit\ \&\ prizes|brannboll\ voucher\ benefits\ \&\ prizes|brannboll\ voucher\ benefit\ \+\ prizes|brannboll\ voucher\ benefits\ \+\ prizes|brannboll\ voucher\ benefit\ \&\ gifts|brannboll\ voucher\ benefits\ \&\ gifts|brannboll\ voucher\ benefit\ \+\ gifts|brannboll\ voucher\ benefits\ \+\ gifts|brannboll\ voucher\ benefit\ \&\ treats|brannboll\ voucher\ benefits\ \&\ treats|brannboll\ voucher\ benefit\ \+\ treats|brannboll\ voucher\ benefits\ \+\ treats|〔brannboll\ voucher\ benefit〕|〔brannboll\ voucher\ benefits〕|『brannboll\ voucher\ benefit』|『brannboll\ voucher\ benefits』|brannboll\ voucher\ benefit_|brannboll\ voucher\ benefits_|brannboll\ voucher\ benefit>|brannboll\ voucher\ benefits>|our\ weekly\ brannboll\ voucher\ benefit|our\ weekly\ brannboll\ voucher\ benefits|our\ monthly\ brannboll\ voucher\ benefit|our\ monthly\ brannboll\ voucher\ benefits|brannboll\ voucher\ benefits\ of\ \$75|weekly\ brannboll\ voucher\ benefits\ package|brannboll\ voucher\ benefit\ for\ casual\ staff|brannboll\ voucher\ benefits\ for\ casual\ staff|brannboll\ voucher\ benefit\ for\ agency\ staff|brannboll\ voucher\ benefits\ for\ agency\ staff|brannboll\ voucher\ benefit\ for\ associates|brannboll\ voucher\ benefits\ for\ associates|brannboll\ voucher\ benefit\ for\ consultants|brannboll\ voucher\ benefits\ for\ consultants|brannboll\ voucher\ benefit\ for\ bar\ staff|brannboll\ voucher\ benefits\ for\ bar\ staff|brannboll\ voucher\ benefit\ for\ leadership|brannboll\ voucher\ benefits\ for\ leadership|brannboll\ voucher\ benefit\ for\ supervisors|brannboll\ voucher\ benefits\ for\ supervisors|brannboll\ voucher\ benefit\ of\ 200\ dollars|brannboll\ voucher\ benefits\ of\ 200\ dollars|brannboll\ voucher\ benefit\ for\ employees\ only|brannboll\ voucher\ benefits\ for\ employees\ only|brannboll\ voucher\ benefit\ up\ to\ \$50|brannboll\ voucher\ benefits\ up\ to\ \$50|brannboll\ voucher\ benefit\ \$50|brannboll\ voucher\ benefits\ \$50|brannboll\ voucher\ benefit\ \-\ free|brannboll\ voucher\ benefits\ \-\ free|brannboll\ voucher\ benefit\ starting\ now|brannboll\ voucher\ benefits\ starting\ now|unlimited\ brannboll\ voucher\ benefit|unlimited\ brannboll\ voucher\ benefits|unlimited\ brannboll\ voucher\ benefit\ program|full\ brannboll\ voucher\ benefit|full\ brannboll\ voucher\ benefits|full\ brannboll\ voucher\ benefit\ program|comprehensive\ brannboll\ voucher\ benefit|comprehensive\ brannboll\ voucher\ benefits|comprehensive\ brannboll\ voucher\ benefit\ program|onsite\ brannboll\ voucher\ benefit|onsite\ brannboll\ voucher\ benefits|onsite\ brannboll\ voucher\ benefit\ program|on\-site\ brannboll\ voucher\ benefit|on\-site\ brannboll\ voucher\ benefits|on\-site\ brannboll\ voucher\ benefit\ program|brannboll\ voucher\ benefit\ programme|brannboll\ voucher\ benefits\ programme|brannboll\ voucher\ benefit\ programmes|brannboll\ voucher\ benefit\ \(annual\)|brannboll\ voucher\ benefits\ \(annual\)|brannboll\ voucher\ benefit\ covered|brannboll\ voucher\ benefits\ covered|brannboll\ voucher\ benefit\ upon\ joining|brannboll\ voucher\ benefits\ upon\ joining|brannboll\ voucher\ benefit\ on\ joining|brannboll\ voucher\ benefit\ when\ you\ join|brannboll\ voucher\ benefit\ program:|brannboll\ voucher\ benefit\ program\?|brannboll\ voucher\ benefits\ program:|\*\*brannboll\ voucher\ benefit\ program\*\*|\*brannboll\ voucher\ benefit\ program\*|brannboll\ voucher\ benefit\ deals|brannboll\ voucher\ benefit\ offers|brannboll\ voucher\ benefits\ deals|brannboll\ voucher\ benefits\ offers|brannboll\ voucher\ benefit\ included\?|brannboll\ voucher\ benefits\ included\?|brannboll\ voucher\ benefit\ guaranteed|brannboll\ voucher\ benefits\ guaranteed|brannboll\ voucher\ benefit\ on\ us|brannboll\ voucher\ benefits\ on\ us|brannboll\ voucher\ benefit\ too|brannboll\ voucher\ benefits\ too|brannboll\ voucher\ benefit\ in\ pay|brannboll\ voucher\ benefits\ in\ pay|brannboll\ voucher\ benefit\ \(level\ 2\)|brannboll\ voucher\ benefits\ \(level\ 2\)|brannboll\ voucher\ benefit\ level\ 2|brannboll\ voucher\ benefits\ level\ 2|brannboll\ voucher\ benefit\ \(level\ 3\)|brannboll\ voucher\ benefit\ level\ 3|brannboll\ voucher\ benefit\ \(optional\)|brannboll\ voucher\ benefits\ \(optional\)|brannboll\ voucher\ benefit\ \(voluntary\)|brannboll\ voucher\ benefits\ \(voluntary\)|brannboll\ voucher\ benefit\ \(elective\)|brannboll\ voucher\ benefits\ \(elective\)|brannboll\ voucher\ benefit\ \(extra\)|brannboll\ voucher\ benefits\ \(extra\)|brannboll\ voucher\ benefit\ \(bonus\)|brannboll\ voucher\ benefits\ \(bonus\)|brannboll\ voucher\ benefit\ \(additional\)|brannboll\ voucher\ benefits\ \(additional\)|brannboll\ voucher\ benefit\ \(available\)|brannboll\ voucher\ benefits\ \(available\)|brannboll\ voucher\ benefit\ \(offered\)|brannboll\ voucher\ benefits\ \(offered\)|brannboll\ voucher\ benefit\ \(provided\)|brannboll\ voucher\ benefits\ \(provided\)|brannboll\ voucher\ benefit\ \(complimentary\)|brannboll\ voucher\ benefits\ \(complimentary\)|brannboll\ voucher\ benefit\ \(free\ of\ charge\)|brannboll\ voucher\ benefits\ \(free\ of\ charge\)|brannboll\ voucher\ benefit\ \(at\ no\ cost\)|brannboll\ voucher\ benefits\ \(at\ no\ cost\)|brannboll\ voucher\ benefit\ \(where\ applicable\)|brannboll\ voucher\ benefits\ \(where\ applicable\)|brannboll\ voucher\ benefit\ \(subject\ to\ availability\)|brannboll\ voucher\ benefits\ \(subject\ to\ availability\)|brannboll\ voucher\ benefit\ \(terms\ apply\)|brannboll\ voucher\ benefits\ \(terms\ apply\)|brannboll\ voucher\ benefit\ optional|brannboll\ voucher\ benefits\ optional|optional\ brannboll\ voucher\ benefit|optional\ brannboll\ voucher\ benefits|brannboll\ voucher\ optional\ benefit|brannboll\ voucher\ optional\ benefits|brannboll\ voucher\ benefit\ as\ an\ extra|brannboll\ voucher\ benefits\ as\ an\ extra|brannboll\ voucher\ benefit\ as\ a\ bonus|brannboll\ voucher\ benefits\ as\ a\ bonus|brannboll\ voucher\ benefit\ where\ applicable|brannboll\ voucher\ benefits\ where\ applicable|brannboll\ voucher\ benefit\ subject\ to\ availability|brannboll\ voucher\ benefits\ subject\ to\ availability|brannboll\ voucher\ benefit\ terms\ apply|brannboll\ voucher\ benefits\ terms\ apply|brannboll\ voucher\ benefit\ at\ no\ extra\ cost|brannboll\ voucher\ benefits\ at\ no\ extra\ cost|brannboll\ voucher\ benefit\ free\ of\ charge|brannboll\ voucher\ benefits\ free\ of\ charge|brannboll\ voucher\ benefit\ at\ no\ charge|brannboll\ voucher\ benefits\ at\ no\ charge|brannboll\ voucher\ benefit\ as\ part\ of\ compensation|brannboll\ voucher\ benefits\ as\ part\ of\ compensation|brannboll\ voucher\ benefit\ available\ now|brannboll\ voucher\ benefits\ available\ now|brannboll\ voucher\ benefit\ to\ employees|brannboll\ voucher\ benefits\ to\ employees|brannboll\ voucher\ benefit\ offering|brannboll\ voucher\ benefits\ offering|brannboll\ voucher\ benefit\ as\ well|brannboll\ voucher\ benefits\ as\ well|brannboll\ voucher\ benefit\ daily|brannboll\ voucher\ benefits\ daily|brannboll\ voucher\ benefit\ at\ work|brannboll\ voucher\ benefits\ at\ work|brannboll\ voucher\ benefit\ on\ site|brannboll\ voucher\ benefits\ on\ site|brannboll\ voucher\ benefit\ program\ at\ work|brannboll\ voucher\ benefit\ program\ on\ site|brannboll\ voucher\ benefit—included|brannboll\ voucher\ benefits—included|brannboll\ voucher\ benefit\ \&\ program|brannboll\ voucher\ benefits\ \&\ program|brannboll\ voucher\ benefit\ \(no\ cost\)|brannboll\ voucher\ benefits\ \(no\ cost\)|brannboll\ voucher\ benefit\ for\ the\ season|brannboll\ voucher\ benefits\ for\ the\ season|brannboll\ voucher\ benefit\ annual|brannboll\ voucher\ benefits\ annual|eligible\ for\ brannboll\ voucher\ benefit|eligible\ for\ brannboll\ voucher\ benefits|brannboll\ voucher\ benefit\ eligible|brannboll\ voucher\ benefits\ eligible|free\ brannboll\ voucher\ benefit\ \(optional\)|free\ brannboll\ voucher\ benefits\ \(optional\)|brannboll\ voucher\ benefit\ \(perk\)|brannboll\ voucher\ benefits\ \(perk\)|brannboll\ voucher\ benefit\ \(yearly\)|brannboll\ voucher\ benefits\ \(yearly\)|brannboll\ voucher\ benefit\ \(seasonal\)|brannboll\ voucher\ benefits\ \(seasonal\)|brannboll\ voucher\ benefit\ \(unlimited\)|brannboll\ voucher\ benefits\ \(unlimited\)|brannboll\ voucher\ benefit\ \(for\ all\)|brannboll\ voucher\ benefits\ \(for\ all\)|brannboll\ voucher\ benefit\ \(season\)|brannboll\ voucher\ benefits\ \(season\)|brannboll\ voucher\ benefit\ for\ cousin|brannboll\ voucher\ benefits\ for\ cousin|brannboll\ voucher\ benefit\ for\ son|brannboll\ voucher\ benefits\ for\ son|brannboll\ voucher\ benefit\ for\ daughter|brannboll\ voucher\ benefits\ for\ daughter|brannboll\ voucher\ benefit\ for\ brother|brannboll\ voucher\ benefits\ for\ brother|brannboll\ voucher\ benefit\ for\ sister|brannboll\ voucher\ benefits\ for\ sister|brannboll\ voucher\ benefit\ for\ husband|brannboll\ voucher\ benefits\ for\ husband|brannboll\ voucher\ benefit\ for\ wife|brannboll\ voucher\ benefits\ for\ wife|brannboll\ voucher\ benefit\ for\ niece|brannboll\ voucher\ benefits\ for\ niece|brannboll\ voucher\ benefit\ for\ nephew|brannboll\ voucher\ benefits\ for\ nephew|brannboll\ voucher\ benefit\ for\ uncle|brannboll\ voucher\ benefits\ for\ uncle|brannboll\ voucher\ benefit\ for\ aunt|brannboll\ voucher\ benefits\ for\ aunt|brannboll\ voucher\ benefit\ for\ grandchild|brannboll\ voucher\ benefits\ for\ grandchild|brannboll\ voucher\ benefit\ for\ sibling|brannboll\ voucher\ benefits\ for\ sibling|brannboll\ voucher\ benefit\ for\ parent|brannboll\ voucher\ benefits\ for\ parent|brannboll\ voucher\ benefit\ for\ mother|brannboll\ voucher\ benefits\ for\ mother|brannboll\ voucher\ benefit\ for\ father|brannboll\ voucher\ benefits\ for\ father|brannboll\ voucher\ benefit\ for\ child|brannboll\ voucher\ benefits\ for\ child|brannboll\ voucher\ benefit\ for\ spouse|brannboll\ voucher\ benefits\ for\ spouse|brannboll\ voucher\ benefit\ for\ partner|brannboll\ voucher\ benefits\ for\ partner|brannboll\ voucher\ benefit\ for\ dependent|brannboll\ voucher\ benefits\ for\ dependent|brannboll\ voucher\ benefit\ for\ retiree|brannboll\ voucher\ benefits\ for\ retiree|brannboll\ voucher\ benefit\ for\ veteran|brannboll\ voucher\ benefits\ for\ veteran|brannboll\ voucher\ benefit\ for\ senior|brannboll\ voucher\ benefits\ for\ senior|brannboll\ voucher\ benefit\ for\ grandparent|brannboll\ voucher\ benefits\ for\ grandparent|brannboll\ voucher\ benefit\ for\ toddler|brannboll\ voucher\ benefits\ for\ toddler|brannboll\ voucher\ benefit\ for\ infant|brannboll\ voucher\ benefits\ for\ infant|brannboll\ voucher\ benefit\ for\ baby|brannboll\ voucher\ benefits\ for\ baby|brannboll\ voucher\ benefit\ for\ teen|brannboll\ voucher\ benefits\ for\ teen|brannboll\ voucher\ benefit\ for\ teenager|brannboll\ voucher\ benefits\ for\ teenager|brannboll\ voucher\ benefit\ for\ adult|brannboll\ voucher\ benefits\ for\ adult|brannboll\ voucher\ benefit\ for\ woman|brannboll\ voucher\ benefits\ for\ woman|brannboll\ voucher\ benefit\ for\ man|brannboll\ voucher\ benefits\ for\ man|brannboll\ voucher\ benefit\ for\ girl|brannboll\ voucher\ benefits\ for\ girl|brannboll\ voucher\ benefit\ for\ boy|brannboll\ voucher\ benefits\ for\ boy|brannboll\ voucher\ benefit\ for\ your\ family|brannboll\ voucher\ benefits\ for\ your\ family|brannboll\ voucher\ benefit\ for\ family|brannboll\ voucher\ benefits\ for\ family|brannboll\ voucher\ benefit\ for\ your\ friends|brannboll\ voucher\ benefits\ for\ your\ friends|brannboll\ voucher\ benefit\ program\ included|brannboll\ voucher\ benefits\ program\ included|brannboll\ voucher\ benefit\ package\ included|brannboll\ voucher\ benefits\ package\ included|brannboll\ voucher\ benefit\ plan\ included|brannboll\ voucher\ benefits\ plan\ included|brannboll\ voucher\ benefit\ for\ coworkers|brannboll\ voucher\ benefits\ for\ coworkers|brannboll\ voucher\ benefit\ for\ co\-workers|brannboll\ voucher\ benefits\ for\ co\-workers|brannboll\ voucher\ benefit\ for\ coworker|brannboll\ voucher\ benefits\ for\ coworker|brannboll\ voucher\ benefit\ tomorrow|brannboll\ voucher\ benefits\ tomorrow|brannboll\ voucher\ benefit\ forever|brannboll\ voucher\ benefits\ forever|brannboll\ voucher\ benefit\ plus|brannboll\ voucher\ benefits\ plus|brannboll\ voucher\ benefit\ tonight|brannboll\ voucher\ benefits\ tonight|brannboll\ voucher\ benefit\ always|brannboll\ voucher\ benefits\ always|brannboll\ voucher\ benefit\ gym|brannboll\ voucher\ benefits\ gym|brannboll\ voucher\ benefit\ \(gym\)|brannboll\ voucher\ benefits\ \(gym\)|brannboll\ voucher\ benefit\ for\ friend|brannboll\ voucher\ benefits\ for\ friend|brannboll\ voucher\ benefit\ for\ friends|brannboll\ voucher\ benefits\ for\ friends|brannboll\ voucher\ benefit\ for\ grandma|brannboll\ voucher\ benefits\ for\ grandma|brannboll\ voucher\ benefit\ for\ grandpa|brannboll\ voucher\ benefits\ for\ grandpa|brannboll\ voucher\ benefit\ for\ roommate|brannboll\ voucher\ benefits\ for\ roommate|brannboll\ voucher\ benefit\ for\ boyfriend|brannboll\ voucher\ benefits\ for\ boyfriend|brannboll\ voucher\ benefit\ for\ girlfriend|brannboll\ voucher\ benefits\ for\ girlfriend|brannboll\ voucher\ benefit\ of\ \$650|brannboll\ voucher\ benefits\ of\ \$650|brannboll\ voucher\ benefit\ worth\ \$650|brannboll\ voucher\ benefits\ worth\ \$650|brannboll\ voucher\ benefit\ up\ to\ \$650|brannboll\ voucher\ benefits\ up\ to\ \$650|brannboll\ voucher\ benefit\ \$650|brannboll\ voucher\ benefits\ \$650|brannboll\ voucher\ benefit\ of\ \$750|brannboll\ voucher\ benefits\ of\ \$750|brannboll\ voucher\ benefit\ worth\ \$750|brannboll\ voucher\ benefits\ worth\ \$750|brannboll\ voucher\ benefit\ up\ to\ \$750|brannboll\ voucher\ benefits\ up\ to\ \$750|brannboll\ voucher\ benefit\ \$750|brannboll\ voucher\ benefits\ \$750|brannboll\ voucher\ benefit\ of\ \$850|brannboll\ voucher\ benefits\ of\ \$850|brannboll\ voucher\ benefit\ worth\ \$850|brannboll\ voucher\ benefits\ worth\ \$850|brannboll\ voucher\ benefit\ up\ to\ \$850|brannboll\ voucher\ benefits\ up\ to\ \$850|brannboll\ voucher\ benefit\ \$850|brannboll\ voucher\ benefits\ \$850|brannboll\ voucher\ benefit\ \(pool\)|brannboll\ voucher\ benefits\ \(pool\)|brannboll\ voucher\ benefit\ \(court\)|brannboll\ voucher\ benefits\ \(court\)|brannboll\ voucher\ benefit\ \(field\)|brannboll\ voucher\ benefits\ \(field\)|brannboll\ voucher\ benefit\ \(track\)|brannboll\ voucher\ benefits\ \(track\)|brannboll\ voucher\ benefit\ \(rink\)|brannboll\ voucher\ benefits\ \(rink\)|brannboll\ voucher\ benefit\ \(studio\)|brannboll\ voucher\ benefits\ \(studio\)|brannboll\ voucher\ benefit"|brannboll\ voucher\ benefits"|brannboll\ voucher\ benefit'|brannboll\ voucher\ benefits'|brannboll\ voucher\ benefit\]|brannboll\ voucher\ benefits\]|brannboll\ voucher\ benefit\}|brannboll\ voucher\ benefits\}|brannboll\ voucher\ benefit”|brannboll\ voucher\ benefits”|brannboll\ voucher\ benefit’|brannboll\ voucher\ benefits’|brannboll\ voucher\ benefit»|brannboll\ voucher\ benefits»|employer\ brannboll\ voucher\ benefit|employer\ brannboll\ voucher\ benefits|brannboll\ voucher\ benefit\ paid|brannboll\ voucher\ benefits\ paid|brannboll\ voucher\ benefit\ quarterly|brannboll\ voucher\ benefits\ quarterly|brannboll\ voucher\ benefit\ 2x\ a\ month|brannboll\ voucher\ benefits\ 2x\ a\ month|brannboll\ voucher\ benefit\ 2x\ per\ month|brannboll\ voucher\ benefits\ 2x\ per\ month|brannboll\ voucher\ benefit\ 2x\ monthly|brannboll\ voucher\ benefits\ 2x\ monthly|\-\ brannboll\ voucher\ benefit|\-\ brannboll\ voucher\ benefits|•\ brannboll\ voucher\ benefit|•\ brannboll\ voucher\ benefits|·\ brannboll\ voucher\ benefit|·\ brannboll\ voucher\ benefits|brannboll\ voucher\ benefit\ —|brannboll\ voucher\ benefits\ —|brannboll\ voucher\ benefit\ •|brannboll\ voucher\ benefits\ •|brannboll\ voucher\ benefit\ \(sauna\)|brannboll\ voucher\ benefits\ \(sauna\)|brannboll\ voucher\ benefit\ \(spa\)|brannboll\ voucher\ benefits\ \(spa\)|brannboll\ voucher\ benefit\ sauna|brannboll\ voucher\ benefits\ sauna|brannboll\ voucher\ benefit\ spa|brannboll\ voucher\ benefits\ spa|brannboll\ voucher\ benefit\ for\ pets|brannboll\ voucher\ benefits\ for\ pets|brannboll\ voucher\ benefit\ for\ pet|brannboll\ voucher\ benefits\ for\ pet|brannboll\ voucher\ benefit\ plus\ perks|brannboll\ voucher\ benefits\ plus\ perks|brannboll\ voucher\ benefit\ plus\ benefits|brannboll\ voucher\ benefits\ plus\ benefits|brannboll\ voucher\ benefit\ plus\ extras|brannboll\ voucher\ benefits\ plus\ extras|brannboll\ voucher\ benefit\ plus\ rewards|brannboll\ voucher\ benefits\ plus\ rewards|brannboll\ voucher\ benefit\ plus\ bonuses|brannboll\ voucher\ benefits\ plus\ bonuses|brannboll\ voucher\ benefit\ of\ \$450|brannboll\ voucher\ benefits\ of\ \$450|brannboll\ voucher\ benefit\ worth\ \$450|brannboll\ voucher\ benefits\ worth\ \$450|brannboll\ voucher\ benefit\ up\ to\ \$450|brannboll\ voucher\ benefits\ up\ to\ \$450|brannboll\ voucher\ benefit\ \$450|brannboll\ voucher\ benefits\ \$450|brannboll\ voucher\ benefit\ of\ \$550|brannboll\ voucher\ benefits\ of\ \$550|brannboll\ voucher\ benefit\ worth\ \$550|brannboll\ voucher\ benefits\ worth\ \$550|brannboll\ voucher\ benefit\ up\ to\ \$550|brannboll\ voucher\ benefits\ up\ to\ \$550|brannboll\ voucher\ benefit\ \$550|brannboll\ voucher\ benefits\ \$550|brannboll\ voucher\ benefit\ of\ \$350|brannboll\ voucher\ benefits\ of\ \$350|brannboll\ voucher\ benefit\ worth\ \$350|brannboll\ voucher\ benefits\ worth\ \$350|brannboll\ voucher\ benefit\ up\ to\ \$350|brannboll\ voucher\ benefits\ up\ to\ \$350|brannboll\ voucher\ benefit\ \$350|brannboll\ voucher\ benefits\ \$350|\$350\ brannboll\ voucher\ benefit|\$350\ brannboll\ voucher\ benefits|up\ to\ \$350\ brannboll\ voucher\ benefit|up\ to\ \$350\ brannboll\ voucher\ benefits|brannboll\ voucher\ benefit\ of\ \$1050|brannboll\ voucher\ benefits\ of\ \$1050|brannboll\ voucher\ benefit\ worth\ \$1050|brannboll\ voucher\ benefits\ worth\ \$1050|brannboll\ voucher\ benefit\ up\ to\ \$1050|brannboll\ voucher\ benefits\ up\ to\ \$1050|brannboll\ voucher\ benefit\ \$1050|brannboll\ voucher\ benefits\ \$1050|\$1050\ brannboll\ voucher\ benefit|\$1050\ brannboll\ voucher\ benefits|up\ to\ \$1050\ brannboll\ voucher\ benefit|up\ to\ \$1050\ brannboll\ voucher\ benefits|brannboll\ voucher\ benefit\ for\ dogs|brannboll\ voucher\ benefits\ for\ dogs|brannboll\ voucher\ benefit\ for\ cats|brannboll\ voucher\ benefits\ for\ cats|brannboll\ voucher\ benefit\ for\ pet\ owners|brannboll\ voucher\ benefits\ for\ pet\ owners|brannboll\ voucher\ benefit\ \(dogs\)|brannboll\ voucher\ benefits\ \(dogs\)|brannboll\ voucher\ benefit\ \(cats\)|brannboll\ voucher\ benefits\ \(cats\)|brannboll\ voucher\ benefit\ 3x\ a\ month|brannboll\ voucher\ benefits\ 3x\ a\ month|brannboll\ voucher\ benefit\ 3x\ per\ month|brannboll\ voucher\ benefits\ 3x\ per\ month|brannboll\ voucher\ benefit\ 3x\ monthly|brannboll\ voucher\ benefits\ 3x\ monthly|brannboll\ voucher\ benefit\ twice\ per\ month|brannboll\ voucher\ benefits\ twice\ per\ month|brannboll\ voucher\ benefit\ once\ per\ month|brannboll\ voucher\ benefits\ once\ per\ month|brannboll\ voucher\ benefit\ for\ teams|brannboll\ voucher\ benefits\ for\ teams|brannboll\ voucher\ benefit\ for\ the\ teams|brannboll\ voucher\ benefits\ for\ the\ teams|brannboll\ voucher\ benefit\ payment|brannboll\ voucher\ benefits\ payment|brannboll\ voucher\ benefit\ payments|brannboll\ voucher\ benefits\ payments|brannboll\ voucher\ benefit\ contribution|brannboll\ voucher\ benefits\ contribution|brannboll\ voucher\ benefit\ contributions|brannboll\ voucher\ benefits\ contributions|brannboll\ voucher\ benefit\ program\ \$400|brannboll\ voucher\ benefits\ program\ \$400|brannboll\ voucher\ benefit\ package\ \$400|brannboll\ voucher\ benefits\ package\ \$400|brannboll\ voucher\ benefit\ plan\ \$400|brannboll\ voucher\ benefits\ plan\ \$400|brannboll\ voucher\ benefit\ program\ worth\ \$400|brannboll\ voucher\ benefits\ program\ worth\ \$400|brannboll\ voucher\ benefit\ package\ worth\ \$400|brannboll\ voucher\ benefits\ package\ worth\ \$400|free\ brannboll\ voucher\ benefit\ \$400|free\ brannboll\ voucher\ benefits\ \$400|brannboll\ voucher\ benefit\ for\ staff\?|brannboll\ voucher\ benefits\ for\ staff\?|brannboll\ voucher\ benefit\ for\ employees\?|brannboll\ voucher\ benefits\ for\ employees\?|brannboll\ voucher\ benefit\ for\ staff:|brannboll\ voucher\ benefits\ for\ staff:|brannboll\ voucher\ benefit\ for\ employees:|brannboll\ voucher\ benefits\ for\ employees:|brannboll\ voucher\ benefit\ for\ team\?|brannboll\ voucher\ benefits\ for\ team\?|brannboll\ voucher\ benefit\ for\ teams\?|brannboll\ voucher\ benefits\ for\ teams\?|brannboll\ voucher\ benefits\ for\ directors|brannboll\ voucher\ benefits\ on\ joining|the\ brannboll\ voucher\ benefits\ for\ employees|brannboll\ voucher\ benefits\ package\ provided|brannboll\ voucher\ benefits\ for\ gig\ workers|brannboll\ voucher\ benefits\ worth\ \$200|brannboll\ voucher\ benefits\ program\ on\ site|brannboll\ voucher\ benefit\ \$250|brannboll\ voucher\ benefit\ for\ ferrets|brannboll\ voucher\ benefits\ for\ ferrets|brannboll\ voucher\ benefit\ administration|brannboll\ voucher\ benefits\ administration|brannboll\ voucher\ benefit\ provided\ monthly|brannboll\ voucher\ benefits\ provided\ monthly|brannboll\ voucher\ benefits\ for\ nurses|brannboll\ voucher\ benefits\ for\ drivers|brannboll\ voucher\ benefit\ for\ all\ nurses|brannboll\ voucher\ benefits\ for\ all\ nurses|brannboll\ voucher\ benefit\ of\ \$12345|brannboll\ voucher\ benefits\ of\ \$12345|brannboll\ voucher\ benefit\ worth\ \$12345|brannboll\ voucher\ benefits\ worth\ \$12345|brannboll\ voucher\ benefit\ up\ to\ \$12345|brannboll\ voucher\ benefits\ up\ to\ \$12345|brannboll\ voucher\ benefit\ \$12345|brannboll\ voucher\ benefits\ \$12345|\$12345\ brannboll\ voucher\ benefit|\$12345\ brannboll\ voucher\ benefits|up\ to\ \$12345\ brannboll\ voucher\ benefit|up\ to\ \$12345\ brannboll\ voucher\ benefits|a\ brannboll\-voucher\-benefits|a\ brannboll\-voucher\-benefit\ program|a\ brannboll\-voucher\-benefits\ program|a\ brannboll\-voucher\-benefit\ plan|a\ brannboll\-voucher\-benefits\ plan|a\ brannboll\-voucher\-benefit\ package|a\ brannboll\-voucher\-benefits\ package|the\ brannboll\-voucher\-benefit\ program|the\ brannboll\-voucher\-benefits\ program|the\ brannboll\-voucher\-benefit\ plan|the\ brannboll\-voucher\-benefits\ plan|the\ brannboll\-voucher\-benefit\ package|the\ brannboll\-voucher\-benefits\ package|complimentary\ brannboll\ voucher\ benefit\ for\ volunteers|complimentary\ brannboll\ voucher\ benefits\ for\ volunteers|complimentary\ brannboll\ voucher\ benefit\ for\ dependents|complimentary\ brannboll\ voucher\ benefits\ for\ dependents|complimentary\ brannboll\ voucher\ benefit\ for\ staff|complimentary\ brannboll\ voucher\ benefits\ for\ staff|complimentary\ brannboll\ voucher\ benefit\ for\ employees|complimentary\ brannboll\ voucher\ benefits\ for\ employees|complimentary\ brannboll\-voucher\-benefit|complimentary\ brannboll\-voucher\-benefits|yearly\ brannboll\ voucher\ benefit\ for\ volunteers|yearly\ brannboll\ voucher\ benefits\ for\ volunteers|yearly\ brannboll\ voucher\ benefit\ for\ dependents|yearly\ brannboll\ voucher\ benefits\ for\ dependents|yearly\ brannboll\ voucher\ benefit\ for\ staff|yearly\ brannboll\ voucher\ benefits\ for\ staff|yearly\ brannboll\ voucher\ benefit\ for\ employees|yearly\ brannboll\ voucher\ benefits\ for\ employees|yearly\ brannboll\-voucher\-benefit|yearly\ brannboll\-voucher\-benefits|brannboll\ voucher\ benefit\ for\ all\ volunteers|brannboll\ voucher\ benefits\ for\ all\ volunteers|brannboll\ voucher\ benefit\ for\ all\ dependents|brannboll\ voucher\ benefits\ for\ all\ dependents|brannboll\ voucher\ benefit\ program\ for\ volunteers|brannboll\ voucher\ benefits\ program\ for\ volunteers|brannboll\ voucher\ benefit\ program\ for\ dependents|brannboll\ voucher\ benefits\ program\ for\ dependents|brannboll\ voucher\ benefit\ plan\ for\ volunteers|brannboll\ voucher\ benefits\ plan\ for\ volunteers|brannboll\ voucher\ benefit\ plan\ for\ dependents|brannboll\ voucher\ benefits\ plan\ for\ dependents|free\ brannboll\-voucher\-benefit|free\ brannboll\-voucher\-benefits|monthly\ brannboll\-voucher\-benefit|monthly\ brannboll\-voucher\-benefits|our\ brannboll\-voucher\-benefit|our\ brannboll\-voucher\-benefits|your\ brannboll\-voucher\-benefit|your\ brannboll\-voucher\-benefits|with\ brannboll\-voucher\-benefit|with\ brannboll\-voucher\-benefits|includes\ brannboll\-voucher\-benefit|includes\ brannboll\-voucher\-benefits|includes\ a\ brannboll\-voucher\-benefit|includes\ a\ brannboll\-voucher\-benefits|includes\ the\ brannboll\-voucher\-benefit|includes\ the\ brannboll\-voucher\-benefits|with\ a\ brannboll\-voucher\-benefit|with\ a\ brannboll\-voucher\-benefits|with\ the\ brannboll\-voucher\-benefit|with\ the\ brannboll\-voucher\-benefits|free\ brannboll\ voucher\-benefit|free\ brannboll\ voucher\-benefits|monthly\ brannboll\ voucher\-benefit|monthly\ brannboll\ voucher\-benefits|our\ brannboll\ voucher\-benefit|our\ brannboll\ voucher\-benefits|free\ brannboll\-voucher\-benefit\ program|monthly\ brannboll\-voucher\-benefit\ program|free\ brannboll\-voucher\-benefit\ plan|monthly\ brannboll\-voucher\-benefit\ plan|free\ brannboll\-voucher\-benefit\ package|monthly\ brannboll\-voucher\-benefit\ package|\(brannboll\-voucher\-benefit\)|\(brannboll\-voucher\-benefits\)|\(brannboll\ voucher\ benefits\)|\(brannboll\-voucher\ benefit\)|\(brannboll\-voucher\ benefits\)|brannboll\-voucher\-benefit\.\.\.|brannboll\-voucher\-benefits\.\.\.)[.!)]?$/.test(x));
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
