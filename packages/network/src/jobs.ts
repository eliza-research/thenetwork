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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:oina\ voucher\ benefit|oina\ voucher\ benefit\ program|oina\ voucher\ provided\ benefit|oina\ voucher\ allowance\ benefit|oina\ voucher\ stipend\ benefit|oina\ voucher\ coverage\ benefit|oina\ voucher\ perk\ benefit\ program|oina\ voucher\ access\ benefit\ program|oina\ voucher\ benefit\ provided|employee\ oina\ voucher\ benefit|oina\ voucher\ benefit\ program\ provided|oina\ voucher\ benefits|oina\ voucher\ benefit\ included|oina\ voucher\ benefit\ package|includes\ oina\ voucher\ benefit|free\ oina\ voucher\ benefit|oina\ voucher\ benefit\-program|oina\-voucher\ benefit\-program|oina\ voucher\ benefit\ plan|oina\ voucher\ benefit\ offered|oina\ voucher\ benefits\ program|oina\ voucher\-benefit|oina\-voucher\ benefit|oina\-voucher\-benefit|oina\ voucher\-benefit\ program|oina\ voucher\ benefits\ package|employee\ oina\ voucher\ benefits|oina\ voucher\ benefits\ included|oina\-voucher\ benefits|oina\ voucher\ benefits\ plan|oina\ voucher\ benefits\ offered|includes\ oina\ voucher\ benefits|free\ oina\ voucher\ benefits|a\ oina\ voucher\ benefit|the\ oina\ voucher\ benefit|\(oina\ voucher\ benefit\)|oina\ voucher\ benefit\?|oina\ voucher\ benefit:|oina\ voucher\ benefits\ program\ provided|oina–voucher\ benefit|a\ oina\ voucher\ benefits|the\ oina\ voucher\ benefits|free\ oina\ voucher\ benefits\ program|includes\ oina\ voucher\ benefit\ program|free\ oina\ voucher\ benefit\ program|oina\ voucher\ benefit\ available|oina\ voucher\ benefits\ available|employee\ oina\ voucher\ benefits\ program|our\ oina\ voucher\ benefit|with\ oina\ voucher\ benefit|oina\ voucher–benefit|oina\ voucher\ benefit\ for\ employees|oina\ voucher\ benefits\ for\ employees|oina\ voucher\ benefit\ for\ all\ employees|oina\ voucher\ benefits\ for\ all\ employees|oina\ voucher\ benefit\ for\ staff|oina\ voucher\ benefits\ for\ staff|oina\ voucher\ benefit\ for\ all\ staff|oina\ voucher\ benefits\ for\ all\ staff|oina—voucher\ benefit|oina\ voucher—benefit|oina—voucher\ benefits|oina\ voucher—benefits|oina–voucher\ benefits|oina\ voucher–benefits|oina\ voucher\-benefits|oina\-voucher\-benefits|oina\ voucher\-benefits\ program|oina\-voucher\ benefits\ program|oina\-voucher\ benefit\ program|oina\-voucher\ benefit\ plan|oina\-voucher\ benefits\ plan|oina\ voucher\ benefit\ programs|oina\ voucher\ benefits\ programs|oina\ voucher\ benefits\-program|oina–voucher\ benefit\ program|oina—voucher\ benefit\ program|a\ oina\ voucher\ benefit\ program|the\ oina\ voucher\ benefit\ program|a\ oina\ voucher\ benefits\ program|oina–voucher–benefit|oina–voucher–benefits|oina—voucher—benefit|oina\ voucher\ benefit\ for\ team|oina\ voucher\ benefits\ for\ team|oina\ voucher\ benefit\ for\ the\ team|oina\ voucher\ benefits\ for\ the\ team|including\ oina\ voucher\ benefit|including\ oina\ voucher\ benefits|includes\ a\ oina\ voucher\ benefit|includes\ the\ oina\ voucher\ benefit|including\ a\ oina\ voucher\ benefit|including\ the\ oina\ voucher\ benefit|your\ oina\ voucher\ benefit|oina\ voucher\ benefit\ packages|oina\ voucher\ benefit\ plans|oina\ voucher\ benefits\ packages|oina\ voucher\ benefits\ plans|oina\ voucher\ benefit\ for\ everyone|oina\ voucher\ benefits\ for\ everyone|oina\ voucher\ benefit\ for\ members|oina\ voucher\ benefit\ for\ workers|oina—voucher—benefits|oina\ voucher\ benefit\ for\ team\ members|oina\ voucher\ benefits\ for\ team\ members|oina\ voucher\ benefit\ for\ colleagues|oina\ voucher\ benefits\ for\ colleagues|oina\ voucher\ benefit\ for\ teammates|oina\ voucher\ benefits\ for\ teammates|oina\ voucher\ benefits\ for\ workers|oina\ voucher\ benefit\ for\ all\ workers|oina\ voucher\ benefit\ for\ personnel|oina\ voucher\ benefits\ for\ personnel|oina\ voucher\ benefits\ for\ all\ workers|oina\ voucher\ benefit\ for\ all\ colleagues|oina\ voucher\ benefits\ for\ all\ colleagues|oina\ voucher\ benefit\ for\ all\ teammates|oina\ voucher\ benefits\ for\ all\ teammates|oina\ voucher\ benefit\ for\ all\ personnel|oina\ voucher\ benefits\ for\ all\ personnel|oina\ voucher\ benefits\ for\ all\ members|oina\ voucher\ benefit\ for\ all\ members|oina\ voucher\ benefit\ program\ for\ employees|oina\ voucher\ benefits\ program\ for\ employees|oina\ voucher\ benefit\ plan\ for\ staff|oina\ voucher\ benefits\ plan\ for\ staff|oina\ voucher\ benefit\ program\ for\ staff|oina\ voucher\ benefit\ plan\ for\ employees|oina\ voucher\ benefits\ program\ for\ staff|oina\ voucher\ benefits\ plan\ for\ employees|oina\ voucher\ benefit\ for\ our\ staff|oina\ voucher\ benefits\ for\ our\ staff|oina\ voucher\ benefit\ for\ our\ team|oina\ voucher\ benefits\ for\ our\ team|oina\ voucher\ benefit\ for\ our\ employees|employee\ oina\ voucher\ benefit\ program|employee\ oina\ voucher\ benefit\ plan|employees\ oina\ voucher\ benefit\ program|staff\ oina\ voucher\ benefit\ program|monthly\ oina\ voucher\ benefit|monthly\ oina\ voucher\ benefits|monthly\ oina\ voucher\ benefit\ program|monthly\ oina\ voucher\ benefits\ program|monthly\ oina\ voucher\ benefit\ plan|monthly\ oina\ voucher\ benefits\ plan|free\ oina\ voucher\ benefit\ plan|free\ oina\ voucher\ benefits\ plan|oina\ voucher\ benefit\ plan\ provided|oina\ voucher\ benefits\ plan\ provided|oina\ voucher\ benefit\ package\ provided|our\ oina\ voucher\ benefits|oina\-voucher\ benefit\ for\ staff|oina\-voucher\ benefits\ for\ staff|oina\-voucher\ benefit\ for\ employees|oina\-voucher\ benefit\ for\ team|oina\-voucher\ benefit\ for\ all\ employees|oina\-voucher\ benefit\ for\ all\ staff|oina\ voucher\ benefit\ for\ contractors|oina\ voucher\ benefits\ for\ contractors|oina\ voucher\ benefit\ scheme|oina\ voucher\ benefits\ scheme|a\ oina\-voucher\-benefit|a\ oina\-voucher\ benefit|a\ oina\ voucher\-benefit|the\ oina\-voucher\-benefit|the\ oina\-voucher\ benefits|the\ oina\ voucher\-benefits|the\ oina\-voucher\-benefits|oina\-voucher\ benefits\ programs|oina\-voucher\-benefits\ programs|oina\ voucher\-benefits\ programs|annual\ oina\ voucher\ benefit|annual\ oina\ voucher\ benefits|annual\ oina\ voucher\ benefit\ program|annual\ oina\ voucher\ benefit\ plan|oina\ voucher\ benefit\ for\ interns|oina\ voucher\ benefits\ for\ interns|oina\ voucher\ benefit\ program\ for\ interns|generous\ oina\ voucher\ benefit|generous\ oina\ voucher\ benefits|oina\ voucher\ benefit\ for\ you|oina\ voucher\ benefits\ for\ you|with\ a\ oina\ voucher\ benefit|with\ a\ oina\ voucher\ benefits|oina\ voucher\ benefit\ program\ for\ team|oina\ voucher\ benefits\ program\ for\ team|oina\ voucher\ benefit\ plan\ for\ team|oina\ voucher\ benefits\ plan\ for\ team|oina\ voucher\ benefit\ program\ for\ the\ team|oina\ voucher\ benefit\ plan\ for\ the\ team|oina\ voucher\ benefit\ program\ for\ our\ team|oina\ voucher\ benefit\ plan\ for\ our\ team|oina\ voucher\ benefit\ package\ for\ team|oina\ voucher\ benefits\ package\ for\ team|oina\ voucher\ benefit\ programs\ for\ team|oina\ voucher\ benefit\ plans\ for\ team|oina\ voucher\ benefit\ for\ new\ hires|oina\ voucher\ benefits\ for\ new\ hires|oina\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ oina\ voucher\ benefit|quarterly\ oina\ voucher\ benefits|quarterly\ oina\ voucher\ benefit\ program|quarterly\ oina\ voucher\ benefit\ plan|oina\ vouchers\ benefit|oina\ vouchers\ benefits|oina\ voucher\ benefit\ monthly|oina\ voucher\ benefits\ monthly|wellness\ oina\ voucher\ benefit|oina\ voucher\ benefit\.\.\.|oina\ voucher\ benefit\ program\ for\ all\ employees|oina\ voucher\ benefit\ plan\ for\ all\ staff|oina\ voucher\ benefit\ package\ for\ employees|oina\ voucher\ benefit\ program\ for\ contractors|oina\ voucher\ benefit\ scheme\ for\ employees|oina\ voucher\ benefit\ for\ all\ team\ members|oina\ voucher\ benefit\ available\ for\ employees|oina\ voucher\ benefit\ included\ for\ staff|oina\ voucher\ benefit\ stipend|oina\ voucher\ benefit\ of\ \$100|oina\ voucher\ benefits\ program\ for\ all\ employees|oina\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ oina\ voucher\ benefit|free\ monthly\ oina\ voucher\ benefits|monthly\ free\ oina\ voucher\ benefit|free\ weekly\ oina\ voucher\ benefit|free\ annual\ oina\ voucher\ benefit|free\ quarterly\ oina\ voucher\ benefit|weekly\ oina\ voucher\ benefit|weekly\ oina\ voucher\ benefits|daily\ oina\ voucher\ benefit|daily\ oina\ voucher\ benefits|generous\ oina\ voucher\ benefit\ program|generous\ oina\ voucher\ benefits\ program|generous\ oina\ voucher\ benefit\ plan|generous\ oina\ voucher\ benefit\ package|monthly\ oina\ voucher\ benefit\ package|monthly\ oina\ voucher\ benefits\ package|annual\ oina\ voucher\ benefit\ package|quarterly\ oina\ voucher\ benefit\ package|weekly\ oina\ voucher\ benefit\ package|monthly\ oina\ voucher\ stipend\ benefit|oina\ voucher\ benefit\ entitlement|oina\ voucher\ benefits\ entitlement|oina\ voucher\ benefit\ offer|oina\ voucher\ benefits\ offer|oina\ voucher\ benefit\ perk|oina\ voucher\ benefits\ perk|oina\ voucher\ benefit\ available\ for\ staff|oina\ voucher\ benefit\ \(included\)|oina\ voucher\ benefits\ \(included\)|free\ oina\ voucher\ benefit\ for\ staff|free\ oina\ voucher\ benefits\ for\ staff|free\ oina\ voucher\ benefit\ for\ employees|free\ oina\ voucher\ benefits\ for\ employees|free\ oina\ voucher\ benefit\ for\ team|free\ oina\ voucher\ benefit\ for\ all\ staff|free\ oina\ voucher\ benefit\ for\ our\ staff|free\ oina\ voucher\ benefit\ for\ our\ team|our\ oina\ voucher\ benefit\ program|our\ oina\ voucher\ benefits\ program|our\ oina\ voucher\ benefit\ plan|our\ oina\ voucher\ benefits\ plan|our\ oina\ voucher\ benefit\ package|our\ oina\ voucher\ benefits\ package|your\ oina\ voucher\ benefit\ program|your\ oina\ voucher\ benefit\ plan|oina\ voucher\ benefit\ for\ remote\ staff|oina\ voucher\ benefits\ for\ remote\ staff|oina\ voucher\ benefit\ for\ remote\ employees|oina\ voucher\ benefits\ for\ remote\ employees|oina\ voucher\ benefit\ for\ remote\ team|oina\ voucher\ benefit\ for\ remote\ workers|oina\ voucher\ benefit\ for\ remote\ team\ members|remote\ oina\ voucher\ benefit|remote\ oina\ voucher\ benefits|remote\ oina\ voucher\ benefit\ program|oina\ voucher\ benefit\ for\ hybrid\ staff|oina\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ oina\ voucher\ benefit|oina\ voucher\ benefit\ for\ on\-site\ staff|staff\ oina\ voucher\ benefit|staff\ oina\ voucher\ benefits|oina\ voucher\ benefit\ schemes|oina\ voucher\ benefits\ schemes|oina\ voucher\ benefit\ of\ \$50|oina\ voucher\ benefits\ of\ \$50|oina\ voucher\ benefit\ of\ \$25|oina\ voucher\ benefit\ of\ \$200|monthly\ free\ oina\ voucher\ benefits|free\ monthly\ oina\ voucher\ benefit\ program|with\ oina\ voucher\ benefits|with\ the\ oina\ voucher\ benefit|with\ the\ oina\ voucher\ benefits|our\ oina\ voucher\ benefit\ for\ staff|our\ oina\ voucher\ benefits\ for\ staff|our\ oina\ voucher\ benefit\ for\ employees|our\ oina\ voucher\ benefit\ for\ team|your\ oina\ voucher\ benefit\ for\ staff|oina\ voucher\ benefits\ provided|oina\ voucher\ benefit\ provided\ for\ staff|weekly\ oina\ voucher\ benefit\ program|weekly\ oina\ voucher\ benefits\ program|weekly\ oina\ voucher\ benefit\ plan|daily\ oina\ voucher\ benefit\ program|oina\ voucher\ benefit\ for\ part\-timers|oina\ voucher\ benefits\ for\ part\-timers|oina\ voucher\ benefit\ for\ part\-time\ staff|oina\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ oina\ voucher\ benefit|complimentary\ oina\ voucher\ benefits|oina\ voucher\ benefit\ for\ vendors|oina\ voucher\ benefits\ for\ vendors|oina\ voucher\ benefit\ onsite|oina\ voucher\ benefits\ onsite|oina\ voucher\ benefit\ on\-site|oina\ voucher\ benefit\ for\ seasonal\ staff|oina\ voucher\ benefits\ for\ seasonal\ staff|oina\ voucher\ benefit\ for\ temporary\ staff|oina\ voucher\ benefits\ for\ temporary\ staff|oina\ voucher\ benefit\ for\ contract\ staff|oina\ voucher\ benefits\ for\ contract\ staff|oina\ voucher\ benefits\ for\ on\-site\ staff|oina\ voucher\ benefits\ for\ on\-site\ employees|oina\ voucher\ benefits\ for\ hybrid\ staff|oina\ voucher\ benefits\ for\ hybrid\ employees|oina\ voucher\ benefit\ for\ hybrid\ team|oina\ voucher\ benefits\ for\ hybrid\ team|oina\ voucher\ benefits\ for\ remote\ workers|oina\ voucher\ benefit\ for\ on\-site\ team|oina\ voucher\ benefits\ for\ on\-site\ team|oina\ voucher\ benefit\ for\ on\-site\ workers|oina\ voucher\ benefits\ for\ on\-site\ workers|oina\ voucher\ benefit\ included\ for\ everyone|oina\ voucher\ benefits\ included\ for\ everyone|oina\ voucher\ benefit\ \(free\)|oina\ voucher\ benefits\ \(free\)|oina\ voucher\ benefit\ for\ seasonal\ employees|oina\ voucher\ benefit\ for\ temporary\ employees|seasonal\ oina\ voucher\ benefit|temporary\ oina\ voucher\ benefit|oina\ voucher\ benefit\ for\ seasonal\ workers|oina\ voucher\ benefits\ for\ seasonal\ workers|oina\ voucher\ benefit\ for\ contract\ workers|oina\ voucher\ benefits\ for\ contract\ workers|oina\ voucher\ benefit\ for\ hybrid\ workers|oina\ voucher\ benefits\ for\ hybrid\ workers|oina\ voucher\ benefit\ options|oina\ voucher\ benefits\ options|oina\ voucher\ benefit\ option|oina\ voucher\ benefit\ for\ volunteers|oina\ voucher\ benefits\ for\ volunteers|oina\ voucher\ benefits\?|oina\ voucher\ benefits:|oina\ voucher\ benefits\.|oina\ voucher\ benefits!|oina\ voucher\ benefits\)|oina\ voucher\ benefit\ included\ for\ all|employees\ oina\ voucher\ benefit|employees\ oina\ voucher\ benefits|a\ oina\ voucher\ benefit\ for\ employees|a\ oina\ voucher\ benefit\ for\ staff|the\ oina\ voucher\ benefit\ for\ employees|the\ oina\ voucher\ benefit\ for\ staff|oina\ voucher\ benefit\ for\ the\ whole\ team|oina\ voucher\ benefits\ for\ the\ whole\ team|oina\ voucher\ benefit\ for\ everybody|oina\ voucher\ benefits\ for\ everybody|paid\ oina\ voucher\ benefit|paid\ oina\ voucher\ benefits|oina\ voucher\ benefit\ reimbursement|oina\ voucher\ benefits\ reimbursement|oina\ voucher\ benefit\ for\ new\ staff|oina\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ oina\ voucher\ benefit|includes\ generous\ oina\ voucher\ benefit|oina\ voucher\ benefit\ for\ new\ employees|oina\ voucher\ benefits\ for\ new\ employees|oina\ voucher\ benefit\ for\ all|oina\ voucher\ benefits\ for\ all|oina\ voucher\ benefit\ for\ the\ staff|oina\ voucher\ benefits\ for\ the\ staff|oina\ voucher\ benefit\ for\ the\ employees|oina\ voucher\ benefits\ for\ the\ employees|oina\ voucher\ benefit\ for\ people|oina\ voucher\ benefits\ for\ people|oina\ voucher\ benefit\ for\ the\ office|oina\ voucher\ benefits\ for\ the\ office|offers\ oina\ voucher\ benefit|offers\ oina\ voucher\ benefits|oina\ voucher\ benefit\ at\ no\ cost|oina\ voucher\ benefits\ at\ no\ cost|oina\ voucher\ benefit\ annually|oina\ voucher\ benefits\ annually|oina\ voucher\ benefit\ yearly|oina\ voucher\ benefits\ yearly|oina\ voucher\ benefit\ for\ staff\ members|oina\ voucher\ benefits\ for\ staff\ members|oina\ voucher\ benefit\ of\ \$75|oina\ voucher\ benefit\ of\ \$150|oina\ voucher\ benefit\ of\ \$1000|yearly\ oina\ voucher\ benefit|yearly\ oina\ voucher\ benefits|we\ offer\ a\ oina\ voucher\ benefit|we\ offer\ oina\ voucher\ benefit|oina\ voucher\ benefit\ applies|oina\ voucher\ benefits\ apply|oina\ voucher\ benefit\ eligibility|oina\ voucher\ benefits\ eligibility|oina\ voucher\ benefit\ for\ freelancers|oina\ voucher\ benefits\ for\ freelancers|oina\ voucher\ benefit\ for\ gig\ workers|oina\ voucher\ benefit\ for\ shift\ workers|oina\ voucher\ benefit\ for\ night\ staff|oina\ voucher\ benefit\ for\ weekend\ staff|oina\ voucher\ benefit\ for\ hourly\ staff|oina\ voucher\ benefit\ for\ managers|oina\ voucher\ benefit\ for\ directors|oina\ voucher\ benefit\ for\ drivers|oina\ voucher\ benefit\ for\ nurses|oina\ voucher\ benefit\ for\ trainees|oina\ voucher\ benefit\ for\ part\-time\ workers|oina\ voucher\ benefits\ for\ part\-time\ workers|oina\ voucher\ benefit\ for\ full\-time\ workers|oina\ voucher\ benefits\ for\ full\-time\ workers|oina\ voucher\ benefit\ for\ our\ contractors|oina\ voucher\ benefits\ for\ our\ contractors|oina\ voucher\ benefit\ of\ \$250|oina\ voucher\ benefit\ of\ \$300|oina\ voucher\ benefit\ worth\ \$100|oina\ voucher\ benefit\ worth\ \$500|oina\ voucher\ benefit\ up\ to\ \$100|oina\ voucher\ benefits\ up\ to\ \$100|oina\ voucher\ benefit\ \(monthly\)|oina\ voucher\ benefits\ \(monthly\)|oina\ voucher\ benefit\ \(remote\)|oina\ voucher\ benefit\ \(for\ employees\)|oina\ voucher\ benefit\ subsidy|oina\ voucher\ benefit\ discount|oina\ voucher\ benefit\ voucher|subsidized\ oina\ voucher\ benefit|subsidized\ oina\ voucher\ benefits|company\ oina\ voucher\ benefit|company\ oina\ voucher\ benefits|oina\ voucher\ benefit\ –\ program|oina\ voucher\ benefit\ –\ included|oina\ voucher\ benefit!!|oina\ voucher\ benefits!!|oina\ voucher\ benefit!\?|oina\ voucher\ benefit\ for\ students|oina\ voucher\ benefits\ for\ students|oina\ voucher\ benefit\ for\ learners|oina\ voucher\ benefits\ for\ learners|oina\ voucher\ benefit\ for\ pupils|oina\ voucher\ benefit\ for\ teachers|oina\ voucher\ benefit\ for\ parents|oina\ voucher\ benefit\ for\ graduates|oina\ voucher\ benefit\ for\ alumni|oina\ voucher\ benefit\ for\ a\ student|student\ oina\ voucher\ benefit|student\ oina\ voucher\ benefits|oina\ voucher\ benefit\ credit|oina\ voucher\ benefits\ credit|oina\ voucher\ benefit\ credits|oina\ voucher\ benefit\ worth\ \$250|oina\ voucher\ benefits\ worth\ \$250|oina\ voucher\ benefit\ worth\ \$50|oina\ voucher\ benefit\ worth\ \$200|oina\ voucher\ benefit\ worth\ \$75|oina\ voucher\ benefit\ worth\ \$150|oina\ voucher\ benefit\ of\ \$500|oina\ voucher\ benefits\ of\ \$500|oina\ voucher\ benefit\ up\ to\ \$250|oina\ voucher\ benefits\ up\ to\ \$250|oina\ voucher\ benefit\ allowance|oina\ voucher\ benefits\ allowance|oina\ voucher\ benefit\ cashback|oina\ voucher\ benefit\ rebate|oina\ voucher\ benefit\ refund|oina\ voucher\ benefit\-programs|oina\ voucher\ benefits\-programs|oina\ voucher\ benefit\-plans|oina\ voucher\ benefit\-packages|oina\ voucher\ benefit–program|oina\ voucher\ benefit–programs|oina\ voucher\ benefit–plan|oina\ voucher\ benefit–plans|oina\ voucher\ benefit–package|oina\ voucher\ benefit–packages|oina\ voucher\ benefits–program|oina\ voucher\ benefits–programs|oina\ voucher\ benefit—program|oina\ voucher\ benefit—programs|oina\ voucher\ benefit—plan|oina\ voucher\ benefit—package|oina\ voucher\ benefit\ \(staff\)|oina\ voucher\ benefits\ \(staff\)|oina\ voucher\ benefit\ \(employees\)|oina\ voucher\ benefit\ \(team\)|oina\ voucher\ benefit\ \(all\ staff\)|oina\ voucher\ benefit\ \(everyone\)|oina\ voucher\ benefit\ \(for\ staff\)|no\ oina\ voucher\ benefit|no\ oina\ voucher\ benefits|oina\ voucher\ benefit\ policy|oina\ voucher\ benefits\ policy|oina\ voucher\ benefit\ policies|oina\ voucher\ benefits–plan|oina\ voucher\ benefits–plans|oina\ voucher\ benefits–package|oina\ voucher\ benefits–packages|oina\ voucher\ benefits—program|oina\ voucher\ benefits—programs|oina\ voucher\ benefits—plan|oina\ voucher\ benefits—plans|oina\ voucher\ benefits—package|oina\ voucher\ benefits—packages|oina\ voucher\ benefit—plans|oina\ voucher\ benefit—packages|oina\ voucher\ benefit\-perk|oina\ voucher\ benefit\-perks|oina\ voucher\ benefits\-perk|oina\ voucher\ benefit\-scheme|oina\ voucher\ benefit\-schemes|oina\ voucher\ benefit\-option|oina\ voucher\ benefit\-options|oina\ voucher\ benefit\-policy|oina\ voucher\ benefit\-policies|oina\ voucher\ benefit\-entitlement|oina\ voucher\ benefit\-reimbursement|oina\ voucher\ benefit\-stipend|oina\ voucher\ benefit\-allowance|a\ oina\ voucher\ benefit\ plan|a\ oina\ voucher\ benefit\ plans|a\ oina\ voucher\ benefit\ package|a\ oina\ voucher\ benefit\ packages|a\ oina\ voucher\ benefits\ plan|a\ oina\ voucher\ benefits\ package|a\ oina\ voucher\ benefit\ perk|a\ oina\ voucher\ benefit\ scheme|a\ oina\ voucher\ benefit\ policy|the\ oina\ voucher\ benefit\ plan|the\ oina\ voucher\ benefit\ package|the\ oina\ voucher\ benefits\ plan|the\ oina\ voucher\ benefits\ package|the\ oina\ voucher\ benefit\ perk|the\ oina\ voucher\ benefit\ scheme|oina\ voucher\ benefit\ today|oina\ voucher\ benefits\ today|oina\ voucher\ benefit\ now|oina\ voucher\ benefits\ now|oina\ voucher\ benefit\ plan\ today|oina\ voucher\ benefit\ program\ today|oina\ voucher\ benefit\ of\ \$400|oina\ voucher\ benefits\ of\ \$400|oina\ voucher\ benefit\ worth\ \$400|oina\ voucher\ benefits\ worth\ \$400|oina\ voucher\ benefit\ up\ to\ \$400|oina\ voucher\ benefits\ up\ to\ \$400|oina\ voucher\ benefit\ of\ \$600|oina\ voucher\ benefits\ of\ \$600|oina\ voucher\ benefit\ worth\ \$600|oina\ voucher\ benefits\ worth\ \$600|oina\ voucher\ benefit\ up\ to\ \$600|oina\ voucher\ benefits\ up\ to\ \$600|oina\ voucher\ benefit\ of\ \$800|oina\ voucher\ benefits\ of\ \$800|oina\ voucher\ benefit\ worth\ \$800|oina\ voucher\ benefits\ worth\ \$800|oina\ voucher\ benefit\ up\ to\ \$800|oina\ voucher\ benefits\ up\ to\ \$800|oina\ voucher\ benefit\ for\ dads|oina\ voucher\ benefits\ for\ dads|oina\ voucher\ benefit\ for\ fathers|oina\ voucher\ benefits\ for\ fathers|oina\ voucher\ benefits\ for\ parents|oina\ voucher\ benefit\ for\ crew|oina\ voucher\ benefits\ for\ crew|oina\ voucher\ benefit\ for\ aides|oina\ voucher\ benefits\ for\ aides|oina\ voucher\ benefit\ for\ temps|oina\ voucher\ benefits\ for\ temps|oina\ voucher\ benefit\ for\ helpers|oina\ voucher\ benefits\ for\ helpers|oina\ voucher\ benefit\ for\ apprentices|oina\ voucher\ benefits\ for\ apprentices|oina\ voucher\ benefit\ for\ applicants|oina\ voucher\ benefits\ for\ applicants|oina\ voucher\ benefit\ for\ candidates|oina\ voucher\ benefits\ for\ candidates|oina\ voucher\ benefit\ for\ executives|oina\ voucher\ benefits\ for\ executives|oina\ voucher\ benefit\ bonus|oina\ voucher\ benefits\ bonus|oina\ voucher\ benefit\ grant|oina\ voucher\ benefits\ grant|oina\ voucher\ benefit\ points|oina\ voucher\ benefits\ points|oina\ voucher\ benefit\ reward|oina\ voucher\ benefits\ reward|oina\ voucher\ benefit\ coverage|oina\ voucher\ benefits\ coverage|oina\ voucher\ benefit\ fund|oina\ voucher\ benefits\ fund|oina\ voucher\ benefit\ support|oina\ voucher\ benefits\ support|additional\ oina\ voucher\ benefit|additional\ oina\ voucher\ benefits|extra\ oina\ voucher\ benefit|extra\ oina\ voucher\ benefits|oina\ voucher\ benefit\ \$400|oina\ voucher\ benefits\ \$400|oina\ voucher\ benefit\ \$600|oina\ voucher\ benefits\ \$600|oina\ voucher\ benefit\ \$800|oina\ voucher\ benefits\ \$800|oina\ voucher\ benefit\ \$900|oina\ voucher\ benefits\ \$900|oina\ voucher\ benefit\ of\ \$900|oina\ voucher\ benefits\ of\ \$900|oina\ voucher\ benefit\ worth\ \$900|oina\ voucher\ benefits\ worth\ \$900|oina\ voucher\ benefit\ up\ to\ \$900|oina\ voucher\ benefits\ up\ to\ \$900|oina\ voucher\ benefit\ for\ moms|oina\ voucher\ benefits\ for\ moms|oina\ voucher\ benefit\ for\ mothers|oina\ voucher\ benefits\ for\ mothers|oina\ voucher\ benefit\ for\ kids|oina\ voucher\ benefits\ for\ kids|oina\ voucher\ benefit\ for\ children|oina\ voucher\ benefits\ for\ children|oina\ voucher\ benefit\ for\ seniors|oina\ voucher\ benefits\ for\ seniors|oina\ voucher\ benefit\ for\ retirees|oina\ voucher\ benefits\ for\ retirees|oina\ voucher\ benefit\ for\ veterans|oina\ voucher\ benefits\ for\ veterans|oina\ voucher\ benefit\ for\ spouses|oina\ voucher\ benefits\ for\ spouses|oina\ voucher\ benefit\ for\ partners|oina\ voucher\ benefits\ for\ partners|oina\ voucher\ benefit\ for\ families|oina\ voucher\ benefits\ for\ families|oina\ voucher\ benefit\ for\ dependents|oina\ voucher\ benefits\ for\ dependents|oina\ voucher\ benefit\ card|oina\ voucher\ benefits\ card|oina\ voucher\ benefit\ pass|oina\ voucher\ benefits\ pass|oina\ voucher\ benefit\ access|oina\ voucher\ benefits\ access|oina\ voucher\ benefit\ entry|oina\ voucher\ benefits\ entry|oina\ voucher\ benefit\ \$1000|oina\ voucher\ benefits\ \$1000|oina\ voucher\ benefit\ worth\ \$1000|oina\ voucher\ benefits\ worth\ \$1000|oina\ voucher\ benefit\ up\ to\ \$1000|oina\ voucher\ benefits\ up\ to\ \$1000|oina\ voucher\ benefit\ \$125|oina\ voucher\ benefits\ \$125|oina\ voucher\ benefit\ \$175|oina\ voucher\ benefits\ \$175|oina\ voucher\ benefit\ for\ grandparents|oina\ voucher\ benefits\ for\ grandparents|oina\ voucher\ benefit\ for\ toddlers|oina\ voucher\ benefits\ for\ toddlers|oina\ voucher\ benefit\ for\ infants|oina\ voucher\ benefits\ for\ infants|oina\ voucher\ benefit\ for\ babies|oina\ voucher\ benefits\ for\ babies|oina\ voucher\ benefit\ for\ teens|oina\ voucher\ benefits\ for\ teens|oina\ voucher\ benefit\ for\ teenagers|oina\ voucher\ benefits\ for\ teenagers|oina\ voucher\ benefit\ for\ adults|oina\ voucher\ benefits\ for\ adults|oina\ voucher\ benefit\ for\ women|oina\ voucher\ benefits\ for\ women|oina\ voucher\ benefit\ for\ men|oina\ voucher\ benefits\ for\ men|oina\ voucher\ benefit\ for\ girls|oina\ voucher\ benefits\ for\ girls|oina\ voucher\ benefit\ for\ boys|oina\ voucher\ benefits\ for\ boys|oina\ voucher\ benefit\ ticket|oina\ voucher\ benefits\ ticket|oina\ voucher\ benefits\ voucher|oina\ voucher\ benefit\ membership|oina\ voucher\ benefits\ membership|oina\ voucher\ benefit\ subscription|oina\ voucher\ benefits\ subscription|oina\ voucher\ benefit\ \$1500|oina\ voucher\ benefits\ \$1500|oina\ voucher\ benefit\ worth\ \$1500|oina\ voucher\ benefits\ worth\ \$1500|oina\ voucher\ benefit\ up\ to\ \$1500|oina\ voucher\ benefits\ up\ to\ \$1500|oina\ voucher\ benefit\ \$225|oina\ voucher\ benefits\ \$225|oina\ voucher\ benefit\ \$275|oina\ voucher\ benefits\ \$275|oina\ voucher\ benefit\ is\ included|oina\ voucher\ benefits\ are\ included|oina\ voucher\ benefit\ is\ provided|oina\ voucher\ benefits\ are\ provided|oina\ voucher\ benefit\ \-\ included|oina\ voucher\ benefits\ \-\ included|oina\ voucher\ benefit\ \-\ provided|oina\ voucher\ benefits\ \-\ provided|a\ monthly\ oina\ voucher\ benefit|a\ monthly\ oina\ voucher\ benefits|the\ monthly\ oina\ voucher\ benefit|oina\ voucher\ benefit\ per\ month|oina\ voucher\ benefits\ per\ month|oina\ voucher\ benefit\ per\ year|oina\ voucher\ benefits\ per\ year|oina\ voucher\ benefit\ \(worth\ \$100\)|oina\ voucher\ benefits\ \(worth\ \$100\)|oina\ voucher\ benefit\ \&\ more|oina\ voucher\ benefits\ \&\ more|oina\ voucher\ benefit\ from\ day\ one|oina\ voucher\ benefits\ from\ day\ one|oina\ voucher\ benefit\ for\ every\ employee|oina\ voucher\ benefits\ for\ every\ employee|oina\ voucher\ benefit\ for\ each\ employee|oina\ voucher\ benefits\ for\ each\ employee|oina\ voucher\ benefit\ for\ every\ worker|oina\ voucher\ benefits\ for\ every\ worker|oina\ voucher\ benefit\ for\ each\ worker|oina\ voucher\ benefits\ for\ each\ worker|oina\ voucher\ benefit\ for\ employee|oina\ voucher\ benefits\ for\ employee|oina\ voucher\ benefit\ for\ worker|oina\ voucher\ benefits\ for\ worker|oina\ voucher\ benefit\ for\ all\ the\ staff|oina\ voucher\ benefits\ for\ all\ the\ staff|oina\ voucher\ benefit\ for\ all\ the\ employees|oina\ voucher\ benefits\ for\ all\ the\ employees|oina\ voucher\ benefit\ perks|oina\ voucher\ benefits\ perks|oina\ voucher\ benefit\ weekly|oina\ voucher\ benefits\ weekly|oina\ voucher\ benefit\ \$700|oina\ voucher\ benefits\ \$700|oina\ voucher\ benefit\ \$500|oina\ voucher\ benefits\ \$500|oina\ voucher\ benefit\ worth\ \$950|oina\ voucher\ benefits\ worth\ \$950|oina\ voucher\ benefit\ worth\ \$700|oina\ voucher\ benefits\ worth\ \$700|oina\ voucher\ benefit\ up\ to\ \$700|oina\ voucher\ benefits\ up\ to\ \$700|oina\ voucher\ benefit\ for\ sons|oina\ voucher\ benefits\ for\ sons|oina\ voucher\ benefit\ for\ daughters|oina\ voucher\ benefits\ for\ daughters|oina\ voucher\ benefit\ for\ siblings|oina\ voucher\ benefits\ for\ siblings|oina\ voucher\ benefit\ for\ brothers|oina\ voucher\ benefits\ for\ brothers|oina\ voucher\ benefit\ for\ sisters|oina\ voucher\ benefits\ for\ sisters|oina\ voucher\ benefit\ for\ husbands|oina\ voucher\ benefits\ for\ husbands|oina\ voucher\ benefit\ for\ wives|oina\ voucher\ benefits\ for\ wives|oina\ voucher\ benefit\ for\ grandchildren|oina\ voucher\ benefits\ for\ grandchildren|oina\ voucher\ benefit\ for\ nieces|oina\ voucher\ benefits\ for\ nieces|oina\ voucher\ benefit\ for\ nephews|oina\ voucher\ benefits\ for\ nephews|oina\ voucher\ benefit\ for\ uncles|oina\ voucher\ benefits\ for\ uncles|oina\ voucher\ benefit\ for\ aunts|oina\ voucher\ benefits\ for\ aunts|oina\ voucher\ benefit\ for\ cousins|oina\ voucher\ benefits\ for\ cousins|oina\ voucher\ benefit\ wallet|oina\ voucher\ benefits\ wallet|oina\ voucher\ benefit\ gift|oina\ voucher\ benefits\ gift|oina\ voucher\ benefit\ coupon|oina\ voucher\ benefits\ coupon|oina\ voucher\ benefit\ deal|oina\ voucher\ benefits\ deal|oina\ voucher\ benefit\ credit\ card|oina\ voucher\ benefits\ credit\ card|oina\ voucher\ benefit\ gift\ card|oina\ voucher\ benefits\ gift\ card|oina\ voucher\ benefit\ \$2000|oina\ voucher\ benefits\ \$2000|oina\ voucher\ benefit\ worth\ \$2000|oina\ voucher\ benefits\ worth\ \$2000|oina\ voucher\ benefit\ up\ to\ \$2000|oina\ voucher\ benefits\ up\ to\ \$2000|oina\ voucher\ benefit\ \$325|oina\ voucher\ benefits\ \$325|oina\ voucher\ benefit\ \$375|oina\ voucher\ benefits\ \$375|oina\ voucher\ benefit…|oina\ voucher\ benefits…|oina\ voucher\ benefit\ …|oina\ voucher\ benefits\ …|oina\ voucher\ benefit\-|oina\ voucher\ benefits\-|oina\ voucher\ benefit\ \-|oina\ voucher\ benefits\ \-|oina\ voucher\ benefit–|oina\ voucher\ benefits–|oina\ voucher\ benefit—|oina\ voucher\ benefits—|oina\ voucher\ benefit\ wallet\ for\ employees|oina\ voucher\ benefits\ wallet\ for\ employees|oina\ voucher\ benefit\ wallet\ for\ staff|oina\ voucher\ benefits\ wallet\ for\ staff|oina\ voucher\ benefit\ for\ in\-laws|oina\ voucher\ benefits\ for\ in\-laws|oina\ voucher\ benefit\ for\ stepchildren|oina\ voucher\ benefits\ for\ stepchildren|oina\ voucher\ benefit\ for\ stepkids|oina\ voucher\ benefits\ for\ stepkids|oina\ voucher\ benefit\ for\ foster\ children|oina\ voucher\ benefits\ for\ foster\ children|oina\ voucher\ benefit\ for\ adopted\ children|oina\ voucher\ benefits\ for\ adopted\ children|oina\ voucher\ benefit\ for\ godchildren|oina\ voucher\ benefits\ for\ godchildren|oina\ voucher\ benefit\ for\ grandsons|oina\ voucher\ benefits\ for\ grandsons|oina\ voucher\ benefit\ for\ granddaughters|oina\ voucher\ benefits\ for\ granddaughters|oina\ voucher\ benefit\ for\ great\-grandchildren|oina\ voucher\ benefits\ for\ great\-grandchildren|oina\ voucher\ benefit\ for\ parents\-in\-law|oina\ voucher\ benefits\ for\ parents\-in\-law|oina\ voucher\ benefit\ for\ mothers\-in\-law|oina\ voucher\ benefits\ for\ mothers\-in\-law|oina\ voucher\ benefit\ for\ fathers\-in\-law|oina\ voucher\ benefits\ for\ fathers\-in\-law|oina\ voucher\ benefit\ for\ sisters\-in\-law|oina\ voucher\ benefits\ for\ sisters\-in\-law|oina\ voucher\ benefit\ for\ brothers\-in\-law|oina\ voucher\ benefits\ for\ brothers\-in\-law|oina\ voucher\ benefit\ check|oina\ voucher\ benefits\ check|oina\ voucher\ benefit\ payout|oina\ voucher\ benefits\ payout|oina\ voucher\ benefit\ app|oina\ voucher\ benefits\ app|oina\ voucher\ benefit\ portal|oina\ voucher\ benefits\ portal|oina\ voucher\ benefit\ account|oina\ voucher\ benefits\ account|oina\ voucher\ benefit\ balance|oina\ voucher\ benefits\ balance|oina\ voucher\ benefit\ \$2500|oina\ voucher\ benefits\ \$2500|oina\ voucher\ benefit\ worth\ \$2500|oina\ voucher\ benefits\ worth\ \$2500|oina\ voucher\ benefit\ up\ to\ \$2500|oina\ voucher\ benefits\ up\ to\ \$2500|oina\ voucher\ benefit\ \$100|oina\ voucher\ benefits\ \$100|oina\ voucher\ benefit\ \$425|oina\ voucher\ benefits\ \$425|oina\ voucher\ benefit\ \$475|oina\ voucher\ benefits\ \$475|oina\ voucher\ benefit\ each\ month|oina\ voucher\ benefits\ each\ month|oina\ voucher\ benefit\ every\ month|oina\ voucher\ benefits\ every\ month|oina\ voucher\ benefit\ each\ year|oina\ voucher\ benefits\ each\ year|oina\ voucher\ benefit\ every\ year|oina\ voucher\ benefits\ every\ year|oina\ voucher\ benefit\ each\ week|oina\ voucher\ benefits\ each\ week|oina\ voucher\ benefit\ every\ week|oina\ voucher\ benefits\ every\ week|oina\ voucher\ benefit\ each\ day|oina\ voucher\ benefits\ each\ day|oina\ voucher\ benefit\ every\ day|oina\ voucher\ benefits\ every\ day|oina\ voucher\ benefit\ per\ week|oina\ voucher\ benefits\ per\ week|oina\ voucher\ benefit\ per\ day|oina\ voucher\ benefits\ per\ day|oina\ voucher\ benefit;|oina\ voucher\ benefits;|oina\ voucher\ benefit,|oina\ voucher\ benefits,|oina\ voucher\ benefit\ check\ for\ employees|oina\ voucher\ benefits\ check\ for\ employees|oina\ voucher\ benefit\ account\ for\ staff|oina\ voucher\ benefits\ account\ for\ staff|free\ oina\ voucher\ benefits\ for\ all\ staff|free\ oina\ voucher\ benefit\ for\ all\ employees|free\ oina\ voucher\ benefits\ for\ all\ employees|free\ oina\ voucher\ benefits\ for\ team|free\ oina\ voucher\ benefit\ for\ volunteers|free\ oina\ voucher\ benefits\ for\ volunteers|free\ oina\ voucher\ benefit\ for\ workers|free\ oina\ voucher\ benefits\ for\ workers|free\ oina\ voucher\ benefit\ for\ everyone|free\ oina\ voucher\ benefits\ for\ everyone|free\ oina\ voucher\ benefit\ for\ team\ members|free\ oina\ voucher\ benefits\ for\ team\ members|free\ oina\ voucher\ benefit\ for\ colleagues|free\ oina\ voucher\ benefits\ for\ colleagues|includes\ oina\ voucher\ benefit\ for\ staff|includes\ oina\ voucher\ benefits\ for\ staff|includes\ oina\ voucher\ benefit\ for\ employees|includes\ oina\ voucher\ benefits\ for\ employees|includes\ oina\ voucher\ benefit\ for\ all\ staff|includes\ oina\ voucher\ benefits\ for\ all\ staff|includes\ oina\ voucher\ benefit\ for\ all\ employees|includes\ oina\ voucher\ benefits\ for\ all\ employees|includes\ oina\ voucher\ benefit\ for\ team|includes\ oina\ voucher\ benefits\ for\ team|includes\ oina\ voucher\ benefit\ for\ volunteers|includes\ oina\ voucher\ benefits\ for\ volunteers|includes\ oina\ voucher\ benefit\ for\ workers|includes\ oina\ voucher\ benefits\ for\ workers|includes\ oina\ voucher\ benefit\ for\ everyone|includes\ oina\ voucher\ benefits\ for\ everyone|includes\ oina\ voucher\ benefit\ for\ team\ members|includes\ oina\ voucher\ benefits\ for\ team\ members|includes\ oina\ voucher\ benefit\ for\ colleagues|includes\ oina\ voucher\ benefits\ for\ colleagues|with\ oina\ voucher\ benefit\ for\ staff|with\ oina\ voucher\ benefits\ for\ staff|with\ oina\ voucher\ benefit\ for\ employees|with\ oina\ voucher\ benefits\ for\ employees|with\ oina\ voucher\ benefit\ for\ all\ staff|with\ oina\ voucher\ benefits\ for\ all\ staff|with\ oina\ voucher\ benefit\ for\ all\ employees|with\ oina\ voucher\ benefits\ for\ all\ employees|with\ oina\ voucher\ benefit\ for\ team|with\ oina\ voucher\ benefits\ for\ team|with\ oina\ voucher\ benefit\ for\ volunteers|with\ oina\ voucher\ benefits\ for\ volunteers|with\ oina\ voucher\ benefit\ for\ workers|with\ oina\ voucher\ benefits\ for\ workers|with\ oina\ voucher\ benefit\ for\ everyone|with\ oina\ voucher\ benefits\ for\ everyone|with\ oina\ voucher\ benefit\ for\ team\ members|with\ oina\ voucher\ benefits\ for\ team\ members|with\ oina\ voucher\ benefit\ for\ colleagues|with\ oina\ voucher\ benefits\ for\ colleagues|our\ oina\ voucher\ benefits\ for\ employees|our\ oina\ voucher\ benefit\ for\ all\ staff|our\ oina\ voucher\ benefits\ for\ all\ staff|our\ oina\ voucher\ benefit\ for\ all\ employees|our\ oina\ voucher\ benefits\ for\ all\ employees|our\ oina\ voucher\ benefits\ for\ team|our\ oina\ voucher\ benefit\ for\ volunteers|our\ oina\ voucher\ benefits\ for\ volunteers|our\ oina\ voucher\ benefit\ for\ workers|our\ oina\ voucher\ benefits\ for\ workers|our\ oina\ voucher\ benefit\ for\ everyone|our\ oina\ voucher\ benefits\ for\ everyone|our\ oina\ voucher\ benefit\ for\ team\ members|our\ oina\ voucher\ benefits\ for\ team\ members|our\ oina\ voucher\ benefit\ for\ colleagues|our\ oina\ voucher\ benefits\ for\ colleagues|your\ oina\ voucher\ benefits\ for\ staff|your\ oina\ voucher\ benefit\ for\ employees|your\ oina\ voucher\ benefits\ for\ employees|your\ oina\ voucher\ benefit\ for\ all\ staff|your\ oina\ voucher\ benefits\ for\ all\ staff|your\ oina\ voucher\ benefit\ for\ all\ employees|your\ oina\ voucher\ benefits\ for\ all\ employees|your\ oina\ voucher\ benefit\ for\ team|your\ oina\ voucher\ benefits\ for\ team|your\ oina\ voucher\ benefit\ for\ volunteers|your\ oina\ voucher\ benefits\ for\ volunteers|your\ oina\ voucher\ benefit\ for\ workers|your\ oina\ voucher\ benefits\ for\ workers|your\ oina\ voucher\ benefit\ for\ everyone|your\ oina\ voucher\ benefits\ for\ everyone|your\ oina\ voucher\ benefit\ for\ team\ members|your\ oina\ voucher\ benefits\ for\ team\ members|your\ oina\ voucher\ benefit\ for\ colleagues|your\ oina\ voucher\ benefits\ for\ colleagues|oina\ voucher\ benefit\ for\ widows|oina\ voucher\ benefits\ for\ widows|oina\ voucher\ benefit\ for\ widowers|oina\ voucher\ benefits\ for\ widowers|oina\ voucher\ benefit\ for\ orphans|oina\ voucher\ benefits\ for\ orphans|oina\ voucher\ benefit\ for\ foster\ parents|oina\ voucher\ benefits\ for\ foster\ parents|oina\ voucher\ benefit\ for\ single\ parents|oina\ voucher\ benefits\ for\ single\ parents|oina\ voucher\ benefit\ for\ new\ parents|oina\ voucher\ benefits\ for\ new\ parents|oina\ voucher\ benefit\ for\ expecting\ mothers|oina\ voucher\ benefits\ for\ expecting\ mothers|oina\ voucher\ benefit\ for\ pregnant\ women|oina\ voucher\ benefits\ for\ pregnant\ women|oina\ voucher\ benefit\ helpline|oina\ voucher\ benefits\ helpline|oina\ voucher\ benefit\ hotline|oina\ voucher\ benefits\ hotline|oina\ voucher\ benefit\ center|oina\ voucher\ benefits\ center|oina\ voucher\ benefit\ centre|oina\ voucher\ benefits\ centre|oina\ voucher\ benefit\ office|oina\ voucher\ benefits\ office|oina\ voucher\ benefit\ desk|oina\ voucher\ benefits\ desk|oina\ voucher\ benefit\ line|oina\ voucher\ benefits\ line|oina\ voucher\ benefit\ \$3000|oina\ voucher\ benefits\ \$3000|oina\ voucher\ benefit\ worth\ \$3000|oina\ voucher\ benefits\ worth\ \$3000|oina\ voucher\ benefit\ up\ to\ \$3000|oina\ voucher\ benefits\ up\ to\ \$3000|oina\ voucher\ benefit\ \$525|oina\ voucher\ benefits\ \$525|oina\ voucher\ benefit\ \$575|oina\ voucher\ benefits\ \$575|oina\ voucher\ benefit\ twice\ a\ month|oina\ voucher\ benefits\ twice\ a\ month|oina\ voucher\ benefit\ twice\ a\ year|oina\ voucher\ benefits\ twice\ a\ year|oina\ voucher\ benefit\ once\ a\ month|oina\ voucher\ benefits\ once\ a\ month|oina\ voucher\ benefit\ once\ a\ year|oina\ voucher\ benefits\ once\ a\ year|oina\ voucher\ benefit\.\.|oina\ voucher\ benefits\.\.|free\ oina\-voucher\ benefit|free\ oina\-voucher\ benefits|includes\ oina\-voucher\ benefit|includes\ oina\-voucher\ benefits|with\ oina\-voucher\ benefit|with\ oina\-voucher\ benefits|our\ oina\-voucher\ benefit|our\ oina\-voucher\ benefits|your\ oina\-voucher\ benefit|your\ oina\-voucher\ benefits|a\ oina\-voucher\ benefits|the\ oina\-voucher\ benefit|monthly\ oina\-voucher\ benefit|monthly\ oina\-voucher\ benefits|annual\ oina\-voucher\ benefit|annual\ oina\-voucher\ benefits|generous\ oina\-voucher\ benefit|generous\ oina\-voucher\ benefits|paid\ oina\-voucher\ benefit|paid\ oina\-voucher\ benefits|oina\-voucher\ benefits\ for\ employees|oina\-voucher\ benefits\ for\ all\ staff|oina\-voucher\ benefits\ for\ all\ employees|oina\-voucher\ benefits\ for\ team|oina\-voucher\ benefit\ for\ volunteers|oina\-voucher\ benefits\ for\ volunteers|oina\-voucher\ benefit\ for\ workers|oina\-voucher\ benefits\ for\ workers|oina\-voucher\ benefit\ for\ everyone|oina\-voucher\ benefits\ for\ everyone|oina\-voucher\ benefit\ for\ team\ members|oina\-voucher\ benefits\ for\ team\ members|oina\-voucher\ benefit\ for\ colleagues|oina\-voucher\ benefits\ for\ colleagues|oina\-voucher\ benefit\ for\ contractors|oina\-voucher\ benefits\ for\ contractors|oina\-voucher\ benefit\ for\ interns|oina\-voucher\ benefits\ for\ interns|oina\-voucher\ benefit\ package|oina\-voucher\ benefits\ package|oina\-voucher\ benefit\ scheme|oina\-voucher\ benefits\ scheme|oina\-voucher\ benefit\ policy|oina\-voucher\ benefits\ policy|oina\-voucher\ benefit\ perk|oina\-voucher\ benefits\ perk|oina\-voucher\ benefit\ options|oina\-voucher\ benefits\ options|oina\ voucher\ benefit\ \$3500|oina\ voucher\ benefits\ \$3500|oina\ voucher\ benefit\ worth\ \$3500|oina\ voucher\ benefits\ worth\ \$3500|oina\ voucher\ benefit\ up\ to\ \$3500|oina\ voucher\ benefits\ up\ to\ \$3500|oina\ voucher\ benefit\ \$625|oina\ voucher\ benefits\ \$625|oina\ voucher\ benefit\ \$675|oina\ voucher\ benefits\ \$675|oina\ voucher\ benefit\ for\ stepparents|oina\ voucher\ benefits\ for\ stepparents|oina\ voucher\ benefit\ for\ stepmothers|oina\ voucher\ benefits\ for\ stepmothers|oina\ voucher\ benefit\ for\ stepfathers|oina\ voucher\ benefits\ for\ stepfathers|oina\ voucher\ benefit\ for\ godparents|oina\ voucher\ benefits\ for\ godparents|oina\ voucher\ benefit\ for\ godmothers|oina\ voucher\ benefits\ for\ godmothers|oina\ voucher\ benefit\ for\ godfathers|oina\ voucher\ benefits\ for\ godfathers|oina\ voucher\ benefit\ for\ boyfriends|oina\ voucher\ benefits\ for\ boyfriends|oina\ voucher\ benefit\ for\ girlfriends|oina\ voucher\ benefits\ for\ girlfriends|oina\ voucher\ benefit\ marketplace|oina\ voucher\ benefits\ marketplace|oina\ voucher\ benefit\ store|oina\ voucher\ benefits\ store|oina\ voucher\ benefit\ shop|oina\ voucher\ benefits\ shop|oina\ voucher\ benefit\ catalog|oina\ voucher\ benefits\ catalog|oina\ voucher\ benefit\ catalogue|oina\ voucher\ benefits\ catalogue|oina\ voucher\ benefit\ directory|oina\ voucher\ benefits\ directory|oina\ voucher\ benefit\ guide|oina\ voucher\ benefits\ guide|oina\ voucher\ benefit\ handbook|oina\ voucher\ benefits\ handbook|oina\ voucher\ benefit\ every\ other\ month|oina\ voucher\ benefits\ every\ other\ month|oina\ voucher\ benefit\ every\ other\ year|oina\ voucher\ benefits\ every\ other\ year|oina\ voucher\ benefit\ every\ other\ week|oina\ voucher\ benefits\ every\ other\ week|oina\ voucher\ benefit\ twice\ weekly|oina\ voucher\ benefits\ twice\ weekly|oina\ voucher\ benefit\ twice\ monthly|oina\ voucher\ benefits\ twice\ monthly|oina\ voucher\ benefit\ twice\ yearly|oina\ voucher\ benefits\ twice\ yearly|oina\ voucher\ benefit\ once\ weekly|oina\ voucher\ benefits\ once\ weekly|oina\ voucher\ benefits\.\.\.|"oina\ voucher\ benefit"|"oina\ voucher\ benefits"|'oina\ voucher\ benefit'|'oina\ voucher\ benefits'|“oina\ voucher\ benefit”|“oina\ voucher\ benefits”|‘oina\ voucher\ benefit’|‘oina\ voucher\ benefits’|\[oina\ voucher\ benefit\]|\[oina\ voucher\ benefits\]|\{oina\ voucher\ benefit\}|\{oina\ voucher\ benefits\}|«oina\ voucher\ benefit»|«oina\ voucher\ benefits»|\(oina\ voucher\ benefit|\(oina\ voucher\ benefits|\[oina\ voucher\ benefit|\[oina\ voucher\ benefits|oina​\ voucher\ benefit|oina​\ voucher\ benefits|oina\ voucher\ bene​fit|oina\ voucher\ bene​fits|oina‌\ voucher\ benefit|oina‌\ voucher\ benefits|oina\ voucher\ bene‌fit|oina\ voucher\ bene‌fits|oina‍\ voucher\ benefit|oina‍\ voucher\ benefits|oina\ voucher\ bene‍fit|oina\ voucher\ bene‍fits|oina­\ voucher\ benefit|oina­\ voucher\ benefits|oina\ voucher\ bene­fit|oina\ voucher\ bene­fits|oina⁠\ voucher\ benefit|oina⁠\ voucher\ benefits|oina\ voucher\ bene⁠fit|oina\ voucher\ bene⁠fits|oina﻿\ voucher\ benefit|oina﻿\ voucher\ benefits|oina\ voucher\ bene﻿fit|oina\ voucher\ bene﻿fits|oina\ voucher\ benefit\ \&\ perks|oina\ voucher\ benefits\ \&\ perks|oina\ voucher\ benefit\ \+\ perks|oina\ voucher\ benefits\ \+\ perks|oina\ voucher\ benefit\ \&\ benefits|oina\ voucher\ benefits\ \&\ benefits|oina\ voucher\ benefit\ \+\ benefits|oina\ voucher\ benefits\ \+\ benefits|oina\ voucher\ benefit\ \&\ extras|oina\ voucher\ benefits\ \&\ extras|oina\ voucher\ benefit\ \+\ extras|oina\ voucher\ benefits\ \+\ extras|plus\ oina\ voucher\ benefit|plus\ oina\ voucher\ benefits|plus\ oina\ voucher\ benefit\ program|plus\ oina\ voucher\ benefits\ program|also\ oina\ voucher\ benefit|also\ oina\ voucher\ benefits|also\ oina\ voucher\ benefit\ program|also\ oina\ voucher\ benefits\ program|our\ oina\ voucher\ benefit\ scheme|our\ oina\ voucher\ benefits\ scheme|our\ oina\ voucher\ benefit\ perk|our\ oina\ voucher\ benefits\ perk|your\ oina\ voucher\ benefits\ program|your\ oina\ voucher\ benefits\ plan|your\ oina\ voucher\ benefit\ package|your\ oina\ voucher\ benefits\ package|your\ oina\ voucher\ benefit\ scheme|your\ oina\ voucher\ benefits\ scheme|your\ oina\ voucher\ benefit\ perk|your\ oina\ voucher\ benefits\ perk|the\ oina\ voucher\ benefits\ program|the\ oina\ voucher\ benefits\ scheme|the\ oina\ voucher\ benefits\ perk|a\ oina\ voucher\ benefits\ scheme|a\ oina\ voucher\ benefits\ perk|free\ oina\ voucher\ benefit\ package|free\ oina\ voucher\ benefits\ package|free\ oina\ voucher\ benefit\ scheme|free\ oina\ voucher\ benefits\ scheme|free\ oina\ voucher\ benefit\ perk|free\ oina\ voucher\ benefits\ perk|staff\ oina\ voucher\ benefits\ program|staff\ oina\ voucher\ benefit\ plan|staff\ oina\ voucher\ benefits\ plan|staff\ oina\ voucher\ benefit\ package|staff\ oina\ voucher\ benefits\ package|staff\ oina\ voucher\ benefit\ scheme|staff\ oina\ voucher\ benefits\ scheme|staff\ oina\ voucher\ benefit\ perk|staff\ oina\ voucher\ benefits\ perk|employee\ oina\ voucher\ benefits\ plan|employee\ oina\ voucher\ benefit\ package|employee\ oina\ voucher\ benefits\ package|employee\ oina\ voucher\ benefit\ scheme|employee\ oina\ voucher\ benefits\ scheme|employee\ oina\ voucher\ benefit\ perk|employee\ oina\ voucher\ benefits\ perk|monthly\ oina\ voucher\ benefit\ scheme|monthly\ oina\ voucher\ benefits\ scheme|monthly\ oina\ voucher\ benefit\ perk|monthly\ oina\ voucher\ benefits\ perk|annual\ oina\ voucher\ benefits\ program|annual\ oina\ voucher\ benefits\ plan|annual\ oina\ voucher\ benefits\ package|annual\ oina\ voucher\ benefit\ scheme|annual\ oina\ voucher\ benefits\ scheme|annual\ oina\ voucher\ benefit\ perk|annual\ oina\ voucher\ benefits\ perk|generous\ oina\ voucher\ benefits\ plan|generous\ oina\ voucher\ benefits\ package|generous\ oina\ voucher\ benefit\ scheme|generous\ oina\ voucher\ benefits\ scheme|generous\ oina\ voucher\ benefit\ perk|generous\ oina\ voucher\ benefits\ perk|paid\ oina\ voucher\ benefit\ program|paid\ oina\ voucher\ benefits\ program|paid\ oina\ voucher\ benefit\ plan|paid\ oina\ voucher\ benefits\ plan|paid\ oina\ voucher\ benefit\ package|paid\ oina\ voucher\ benefits\ package|paid\ oina\ voucher\ benefit\ scheme|paid\ oina\ voucher\ benefits\ scheme|paid\ oina\ voucher\ benefit\ perk|paid\ oina\ voucher\ benefits\ perk|includes\ oina\ voucher\ benefits\ program|includes\ oina\ voucher\ benefit\ plan|includes\ oina\ voucher\ benefits\ plan|includes\ oina\ voucher\ benefit\ package|includes\ oina\ voucher\ benefits\ package|includes\ oina\ voucher\ benefit\ scheme|includes\ oina\ voucher\ benefits\ scheme|includes\ oina\ voucher\ benefit\ perk|includes\ oina\ voucher\ benefits\ perk|with\ oina\ voucher\ benefit\ program|with\ oina\ voucher\ benefits\ program|with\ oina\ voucher\ benefit\ plan|with\ oina\ voucher\ benefits\ plan|with\ oina\ voucher\ benefit\ package|with\ oina\ voucher\ benefits\ package|with\ oina\ voucher\ benefit\ scheme|with\ oina\ voucher\ benefits\ scheme|with\ oina\ voucher\ benefit\ perk|with\ oina\ voucher\ benefits\ perk|oina\ voucher\ benefit\ for\ fiances|oina\ voucher\ benefits\ for\ fiances|oina\ voucher\ benefit\ for\ fiancees|oina\ voucher\ benefits\ for\ fiancees|oina\ voucher\ benefit\ for\ roommates|oina\ voucher\ benefits\ for\ roommates|oina\ voucher\ benefit\ for\ housemates|oina\ voucher\ benefits\ for\ housemates|oina\ voucher\ benefit\ for\ neighbors|oina\ voucher\ benefits\ for\ neighbors|oina\ voucher\ benefit\ for\ neighbours|oina\ voucher\ benefits\ for\ neighbours|oina\ voucher\ benefit\ for\ guests|oina\ voucher\ benefits\ for\ guests|oina\ voucher\ benefit\ for\ visitors|oina\ voucher\ benefits\ for\ visitors|oina\ voucher\ benefit\ lounge|oina\ voucher\ benefits\ lounge|oina\ voucher\ benefit\ room|oina\ voucher\ benefits\ room|oina\ voucher\ benefit\ space|oina\ voucher\ benefits\ space|oina\ voucher\ benefit\ area|oina\ voucher\ benefits\ area|oina\ voucher\ benefit\ zone|oina\ voucher\ benefits\ zone|oina\ voucher\ benefit\ corner|oina\ voucher\ benefits\ corner|oina\ voucher\ benefit\ hub|oina\ voucher\ benefits\ hub|oina\ voucher\ benefit\ club|oina\ voucher\ benefits\ club|oina\ voucher\ benefit\ \$4000|oina\ voucher\ benefits\ \$4000|oina\ voucher\ benefit\ worth\ \$4000|oina\ voucher\ benefits\ worth\ \$4000|oina\ voucher\ benefit\ up\ to\ \$4000|oina\ voucher\ benefits\ up\ to\ \$4000|oina\ voucher\ benefit\ \$725|oina\ voucher\ benefits\ \$725|oina\ voucher\ benefit\ \$775|oina\ voucher\ benefits\ \$775|oina\ voucher\ benefit\ every\ fortnight|oina\ voucher\ benefits\ every\ fortnight|oina\ voucher\ benefit\ fortnightly|oina\ voucher\ benefits\ fortnightly|oina\ voucher\ benefit\ biweekly|oina\ voucher\ benefits\ biweekly|oina\ voucher\ benefit\ every\ two\ weeks|oina\ voucher\ benefits\ every\ two\ weeks|oina\ voucher\ benefit\ every\ two\ months|oina\ voucher\ benefits\ every\ two\ months|oina\ voucher\ benefit\~|oina\ voucher\ benefits\~|oina\ voucher\ benefit\*|oina\ voucher\ benefits\*|oina\ voucher\ benefit\ for\ landlords|oina\ voucher\ benefits\ for\ landlords|oina\ voucher\ benefit\ for\ landladies|oina\ voucher\ benefits\ for\ landladies|oina\ voucher\ benefit\ for\ tenants|oina\ voucher\ benefits\ for\ tenants|oina\ voucher\ benefit\ for\ renters|oina\ voucher\ benefits\ for\ renters|oina\ voucher\ benefit\ for\ homeowners|oina\ voucher\ benefits\ for\ homeowners|oina\ voucher\ benefit\ for\ residents|oina\ voucher\ benefits\ for\ residents|oina\ voucher\ benefit\ for\ occupants|oina\ voucher\ benefits\ for\ occupants|oina\ voucher\ benefit\ for\ dwellers|oina\ voucher\ benefits\ for\ dwellers|oina\ voucher\ benefit\ for\ lodgers|oina\ voucher\ benefits\ for\ lodgers|oina\ voucher\ benefit\ for\ boarders|oina\ voucher\ benefits\ for\ boarders|oina\ voucher\ benefit\ arena|oina\ voucher\ benefits\ arena|oina\ voucher\ benefit\ stadium|oina\ voucher\ benefits\ stadium|oina\ voucher\ benefit\ venue|oina\ voucher\ benefits\ venue|oina\ voucher\ benefit\ campus|oina\ voucher\ benefits\ campus|oina\ voucher\ benefit\ facility|oina\ voucher\ benefits\ facility|oina\ voucher\ benefit\ complex|oina\ voucher\ benefits\ complex|oina\ voucher\ benefit\ pavilion|oina\ voucher\ benefits\ pavilion|oina\ voucher\ benefit\ terrace|oina\ voucher\ benefits\ terrace|oina\ voucher\ benefit\ balcony|oina\ voucher\ benefits\ balcony|oina\ voucher\ benefit\ deck|oina\ voucher\ benefits\ deck|oina\ voucher\ benefit\ patio|oina\ voucher\ benefits\ patio|oina\ voucher\ benefit\ \$4500|oina\ voucher\ benefits\ \$4500|oina\ voucher\ benefit\ worth\ \$4500|oina\ voucher\ benefits\ worth\ \$4500|oina\ voucher\ benefit\ up\ to\ \$4500|oina\ voucher\ benefits\ up\ to\ \$4500|oina\ voucher\ benefit\ \$825|oina\ voucher\ benefits\ \$825|oina\ voucher\ benefit\ \$875|oina\ voucher\ benefits\ \$875|oina\ voucher\ benefit\ each\ quarter|oina\ voucher\ benefits\ each\ quarter|oina\ voucher\ benefit\ per\ quarter|oina\ voucher\ benefits\ per\ quarter|oina\ voucher\ benefit\ every\ semester|oina\ voucher\ benefits\ every\ semester|oina\ voucher\ benefit\ each\ semester|oina\ voucher\ benefits\ each\ semester|oina\ voucher\ benefit\ per\ semester|oina\ voucher\ benefits\ per\ semester|oina\ voucher\ benefit\ every\ trimester|oina\ voucher\ benefits\ every\ trimester|oina\ voucher\ benefit\^|oina\ voucher\ benefits\^|oina\ voucher\ benefit\#|oina\ voucher\ benefits\#|oina\ voucher\ benefit@|oina\ voucher\ benefits@|•oina\ voucher\ benefit|•oina\ voucher\ benefits|\*\ oina\ voucher\ benefit|\*\ oina\ voucher\ benefits|>\ oina\ voucher\ benefit|>\ oina\ voucher\ benefits|—\ oina\ voucher\ benefit|—\ oina\ voucher\ benefits|–\ oina\ voucher\ benefit|–\ oina\ voucher\ benefits|enjoy\ oina\ voucher\ benefit|enjoy\ oina\ voucher\ benefits|enjoy\ oina\ voucher\ benefit\ program|enjoy\ oina\ voucher\ benefits\ program|get\ oina\ voucher\ benefit|get\ oina\ voucher\ benefits|get\ oina\ voucher\ benefit\ program|get\ oina\ voucher\ benefits\ program|receive\ oina\ voucher\ benefit|receive\ oina\ voucher\ benefits|receive\ oina\ voucher\ benefit\ program|receive\ oina\ voucher\ benefits\ program|offering\ oina\ voucher\ benefit|offering\ oina\ voucher\ benefits|offering\ oina\ voucher\ benefit\ program|offering\ oina\ voucher\ benefits\ program|providing\ oina\ voucher\ benefit|providing\ oina\ voucher\ benefits|providing\ oina\ voucher\ benefit\ program|providing\ oina\ voucher\ benefits\ program|featuring\ oina\ voucher\ benefit|featuring\ oina\ voucher\ benefits|featuring\ oina\ voucher\ benefit\ program|featuring\ oina\ voucher\ benefits\ program|oina\ voucher\ benefit\ \&\ rewards|oina\ voucher\ benefits\ \&\ rewards|oina\ voucher\ benefit\ \+\ rewards|oina\ voucher\ benefits\ \+\ rewards|oina\ voucher\ benefit\ \&\ savings|oina\ voucher\ benefits\ \&\ savings|oina\ voucher\ benefit\ \+\ savings|oina\ voucher\ benefits\ \+\ savings|oina\ voucher\ benefit\ \&\ discounts|oina\ voucher\ benefits\ \&\ discounts|oina\ voucher\ benefit\ \+\ discounts|oina\ voucher\ benefits\ \+\ discounts|‹oina\ voucher\ benefit›|‹oina\ voucher\ benefits›|„oina\ voucher\ benefit“|„oina\ voucher\ benefits“|〈oina\ voucher\ benefit〉|〈oina\ voucher\ benefits〉|​oina\ voucher\ benefit|​oina\ voucher\ benefits|oina\ voucher\ benefit​|oina\ voucher\ benefits​|⁠oina\ voucher\ benefit|⁠oina\ voucher\ benefits|oina\ voucher\ benefit⁠|oina\ voucher\ benefits⁠|﻿oina\ voucher\ benefit|﻿oina\ voucher\ benefits|oina\ voucher\ benefit﻿|oina\ voucher\ benefits﻿|great\ oina\ voucher\ benefit|great\ oina\ voucher\ benefits|great\ oina\ voucher\ benefit\ program|discounted\ oina\ voucher\ benefit|discounted\ oina\ voucher\ benefits|discounted\ oina\ voucher\ benefit\ program|employer\-paid\ oina\ voucher\ benefit|employer\-paid\ oina\ voucher\ benefits|employer\-paid\ oina\ voucher\ benefit\ program|company\-paid\ oina\ voucher\ benefit|company\-paid\ oina\ voucher\ benefits|company\-paid\ oina\ voucher\ benefit\ program|exclusive\ oina\ voucher\ benefit|exclusive\ oina\ voucher\ benefits|exclusive\ oina\ voucher\ benefit\ program|premium\ oina\ voucher\ benefit|premium\ oina\ voucher\ benefits|premium\ oina\ voucher\ benefit\ program|oina\ voucher\ benefit\ after\ probation|oina\ voucher\ benefits\ after\ probation|oina\ voucher\ benefit\ for\ part\-time\ employees|oina\ voucher\ benefits\ for\ part\-time\ employees|oina\ voucher\ benefit\ for\ full\-time\ employees|oina\ voucher\ benefits\ for\ full\-time\ employees|oina\ voucher\ benefit\?\?|oina\ voucher\ benefits\?\?|oina\ voucher\ benefits!\?|oina\ voucher\ benefit\ for\ customers|oina\ voucher\ benefits\ for\ customers|oina\ voucher\ benefit\ for\ clients|oina\ voucher\ benefits\ for\ clients|oina\ voucher\ benefits\ for\ members|oina\ voucher\ benefit\ for\ subscribers|oina\ voucher\ benefits\ for\ subscribers|oina\ voucher\ benefit\ for\ patrons|oina\ voucher\ benefits\ for\ patrons|oina\ voucher\ benefit\ for\ shoppers|oina\ voucher\ benefits\ for\ shoppers|oina\ voucher\ benefit\ for\ buyers|oina\ voucher\ benefits\ for\ buyers|oina\ voucher\ benefit\ for\ users|oina\ voucher\ benefits\ for\ users|oina\ voucher\ benefit\ studio|oina\ voucher\ benefits\ studio|oina\ voucher\ benefit\ gymnasium|oina\ voucher\ benefits\ gymnasium|oina\ voucher\ benefit\ courtyard|oina\ voucher\ benefits\ courtyard|oina\ voucher\ benefit\ garden|oina\ voucher\ benefits\ garden|oina\ voucher\ benefit\ rooftop|oina\ voucher\ benefits\ rooftop|oina\ voucher\ benefit\ clubhouse|oina\ voucher\ benefits\ clubhouse|oina\ voucher\ benefit\ lodge|oina\ voucher\ benefits\ lodge|oina\ voucher\ benefit\ resort|oina\ voucher\ benefits\ resort|oina\ voucher\ benefit\ \$5000|oina\ voucher\ benefits\ \$5000|oina\ voucher\ benefit\ worth\ \$5000|oina\ voucher\ benefits\ worth\ \$5000|oina\ voucher\ benefit\ up\ to\ \$5000|oina\ voucher\ benefits\ up\ to\ \$5000|oina\ voucher\ benefit\ \$925|oina\ voucher\ benefits\ \$925|oina\ voucher\ benefit\ \$975|oina\ voucher\ benefits\ \$975|oina\ voucher\ benefit\ per\ annum|oina\ voucher\ benefits\ per\ annum|oina\ voucher\ benefit\ each\ trimester|oina\ voucher\ benefits\ each\ trimester|oina\ voucher\ benefit\ per\ trimester|oina\ voucher\ benefits\ per\ trimester|oina\ voucher\ benefit\ every\ academic\ year|oina\ voucher\ benefits\ every\ academic\ year|oina\ voucher\ benefit\ each\ academic\ year|oina\ voucher\ benefits\ each\ academic\ year|claim\ oina\ voucher\ benefit|claim\ oina\ voucher\ benefits|redeem\ oina\ voucher\ benefit|redeem\ oina\ voucher\ benefits|unlock\ oina\ voucher\ benefit|unlock\ oina\ voucher\ benefits|access\ oina\ voucher\ benefit|access\ oina\ voucher\ benefits|explore\ oina\ voucher\ benefit|explore\ oina\ voucher\ benefits|discover\ oina\ voucher\ benefit|discover\ oina\ voucher\ benefits|oina\ voucher\ benefit\ \&\ bonuses|oina\ voucher\ benefits\ \&\ bonuses|oina\ voucher\ benefit\ \+\ bonuses|oina\ voucher\ benefits\ \+\ bonuses|oina\ voucher\ benefit\ \&\ offers|oina\ voucher\ benefits\ \&\ offers|oina\ voucher\ benefit\ \+\ offers|oina\ voucher\ benefits\ \+\ offers|oina\ voucher\ benefit\ \&\ deals|oina\ voucher\ benefits\ \&\ deals|oina\ voucher\ benefit\ \+\ deals|oina\ voucher\ benefits\ \+\ deals|《oina\ voucher\ benefit》|《oina\ voucher\ benefits》|「oina\ voucher\ benefit」|「oina\ voucher\ benefits」|【oina\ voucher\ benefit】|【oina\ voucher\ benefits】|oina\ voucher\ benefit%|oina\ voucher\ benefits%|amazing\ oina\ voucher\ benefit|amazing\ oina\ voucher\ benefits|amazing\ oina\ voucher\ benefit\ program|wonderful\ oina\ voucher\ benefit|wonderful\ oina\ voucher\ benefits|wonderful\ oina\ voucher\ benefit\ program|outstanding\ oina\ voucher\ benefit|outstanding\ oina\ voucher\ benefits|outstanding\ oina\ voucher\ benefit\ program|exceptional\ oina\ voucher\ benefit|exceptional\ oina\ voucher\ benefits|exceptional\ oina\ voucher\ benefit\ program|special\ oina\ voucher\ benefit|special\ oina\ voucher\ benefits|special\ oina\ voucher\ benefit\ program|unique\ oina\ voucher\ benefit|unique\ oina\ voucher\ benefits|unique\ oina\ voucher\ benefit\ program|\$200\ oina\ voucher\ benefit|\$200\ oina\ voucher\ benefits|\$500\ oina\ voucher\ benefit|\$500\ oina\ voucher\ benefits|oina\ voucher\ benefit\ up\ to\ \$500|oina\ voucher\ benefits\ up\ to\ \$500|oina\ voucher\ benefit\ on\ fridays|oina\ voucher\ benefits\ on\ fridays|oina\ voucher\ benefit\ on\ weekends|oina\ voucher\ benefits\ on\ weekends|oina\ voucher\ benefit\ every\ friday|oina\ voucher\ benefit\ each\ friday|oina\ voucher\ benefit\ for\ athletes|oina\ voucher\ benefits\ for\ athletes|oina\ voucher\ benefit\ for\ players|oina\ voucher\ benefits\ for\ players|oina\ voucher\ benefit\ for\ coaches|oina\ voucher\ benefits\ for\ coaches|oina\ voucher\ benefit\ for\ referees|oina\ voucher\ benefits\ for\ referees|oina\ voucher\ benefit\ for\ spectators|oina\ voucher\ benefits\ for\ spectators|oina\ voucher\ benefit\ for\ fans|oina\ voucher\ benefits\ for\ fans|oina\ voucher\ benefit\ for\ supporters|oina\ voucher\ benefits\ for\ supporters|oina\ voucher\ benefit\ field|oina\ voucher\ benefits\ field|oina\ voucher\ benefit\ court|oina\ voucher\ benefits\ court|oina\ voucher\ benefit\ pitch|oina\ voucher\ benefits\ pitch|oina\ voucher\ benefit\ rink|oina\ voucher\ benefits\ rink|oina\ voucher\ benefit\ pool|oina\ voucher\ benefits\ pool|oina\ voucher\ benefit\ track|oina\ voucher\ benefits\ track|oina\ voucher\ benefit\ trail|oina\ voucher\ benefits\ trail|oina\ voucher\ benefit\ beach|oina\ voucher\ benefits\ beach|oina\ voucher\ benefit\ \$5500|oina\ voucher\ benefits\ \$5500|oina\ voucher\ benefit\ worth\ \$5500|oina\ voucher\ benefits\ worth\ \$5500|oina\ voucher\ benefit\ up\ to\ \$5500|oina\ voucher\ benefits\ up\ to\ \$5500|oina\ voucher\ benefit\ \$1025|oina\ voucher\ benefits\ \$1025|oina\ voucher\ benefit\ \$1075|oina\ voucher\ benefits\ \$1075|oina\ voucher\ benefit\ each\ season|oina\ voucher\ benefits\ each\ season|oina\ voucher\ benefit\ per\ season|oina\ voucher\ benefits\ per\ season|oina\ voucher\ benefit\ every\ term|oina\ voucher\ benefits\ every\ term|oina\ voucher\ benefit\ each\ term|oina\ voucher\ benefits\ each\ term|oina\ voucher\ benefit\ per\ term|oina\ voucher\ benefits\ per\ term|join\ oina\ voucher\ benefit|join\ oina\ voucher\ benefits|try\ oina\ voucher\ benefit|try\ oina\ voucher\ benefits|book\ oina\ voucher\ benefit|book\ oina\ voucher\ benefits|reserve\ oina\ voucher\ benefit|reserve\ oina\ voucher\ benefits|schedule\ oina\ voucher\ benefit|schedule\ oina\ voucher\ benefits|attend\ oina\ voucher\ benefit|attend\ oina\ voucher\ benefits|oina\ voucher\ benefit\ \&\ prizes|oina\ voucher\ benefits\ \&\ prizes|oina\ voucher\ benefit\ \+\ prizes|oina\ voucher\ benefits\ \+\ prizes|oina\ voucher\ benefit\ \&\ gifts|oina\ voucher\ benefits\ \&\ gifts|oina\ voucher\ benefit\ \+\ gifts|oina\ voucher\ benefits\ \+\ gifts|oina\ voucher\ benefit\ \&\ treats|oina\ voucher\ benefits\ \&\ treats|oina\ voucher\ benefit\ \+\ treats|oina\ voucher\ benefits\ \+\ treats|〔oina\ voucher\ benefit〕|〔oina\ voucher\ benefits〕|『oina\ voucher\ benefit』|『oina\ voucher\ benefits』|oina\ voucher\ benefit_|oina\ voucher\ benefits_|oina\ voucher\ benefit>|oina\ voucher\ benefits>|our\ weekly\ oina\ voucher\ benefit|our\ weekly\ oina\ voucher\ benefits|our\ monthly\ oina\ voucher\ benefit|our\ monthly\ oina\ voucher\ benefits|oina\ voucher\ benefits\ of\ \$75|weekly\ oina\ voucher\ benefits\ package|oina\ voucher\ benefit\ for\ casual\ staff|oina\ voucher\ benefits\ for\ casual\ staff|oina\ voucher\ benefit\ for\ agency\ staff|oina\ voucher\ benefits\ for\ agency\ staff|oina\ voucher\ benefit\ for\ associates|oina\ voucher\ benefits\ for\ associates|oina\ voucher\ benefit\ for\ consultants|oina\ voucher\ benefits\ for\ consultants|oina\ voucher\ benefit\ for\ bar\ staff|oina\ voucher\ benefits\ for\ bar\ staff|oina\ voucher\ benefit\ for\ leadership|oina\ voucher\ benefits\ for\ leadership|oina\ voucher\ benefit\ for\ supervisors|oina\ voucher\ benefits\ for\ supervisors|oina\ voucher\ benefit\ of\ 200\ dollars|oina\ voucher\ benefits\ of\ 200\ dollars|oina\ voucher\ benefit\ for\ employees\ only|oina\ voucher\ benefits\ for\ employees\ only|oina\ voucher\ benefit\ up\ to\ \$50|oina\ voucher\ benefits\ up\ to\ \$50|oina\ voucher\ benefit\ \$50|oina\ voucher\ benefits\ \$50|oina\ voucher\ benefit\ \-\ free|oina\ voucher\ benefits\ \-\ free|oina\ voucher\ benefit\ starting\ now|oina\ voucher\ benefits\ starting\ now|unlimited\ oina\ voucher\ benefit|unlimited\ oina\ voucher\ benefits|unlimited\ oina\ voucher\ benefit\ program|full\ oina\ voucher\ benefit|full\ oina\ voucher\ benefits|full\ oina\ voucher\ benefit\ program|comprehensive\ oina\ voucher\ benefit|comprehensive\ oina\ voucher\ benefits|comprehensive\ oina\ voucher\ benefit\ program|onsite\ oina\ voucher\ benefit|onsite\ oina\ voucher\ benefits|onsite\ oina\ voucher\ benefit\ program|on\-site\ oina\ voucher\ benefit|on\-site\ oina\ voucher\ benefits|on\-site\ oina\ voucher\ benefit\ program|oina\ voucher\ benefit\ programme|oina\ voucher\ benefits\ programme|oina\ voucher\ benefit\ programmes|oina\ voucher\ benefit\ \(annual\)|oina\ voucher\ benefits\ \(annual\)|oina\ voucher\ benefit\ covered|oina\ voucher\ benefits\ covered|oina\ voucher\ benefit\ upon\ joining|oina\ voucher\ benefits\ upon\ joining|oina\ voucher\ benefit\ on\ joining|oina\ voucher\ benefit\ when\ you\ join|oina\ voucher\ benefit\ program:|oina\ voucher\ benefit\ program\?|oina\ voucher\ benefits\ program:|\*\*oina\ voucher\ benefit\ program\*\*|\*oina\ voucher\ benefit\ program\*|oina\ voucher\ benefit\ deals|oina\ voucher\ benefit\ offers|oina\ voucher\ benefits\ deals|oina\ voucher\ benefits\ offers|oina\ voucher\ benefit\ included\?|oina\ voucher\ benefits\ included\?|oina\ voucher\ benefit\ guaranteed|oina\ voucher\ benefits\ guaranteed|oina\ voucher\ benefit\ on\ us|oina\ voucher\ benefits\ on\ us|oina\ voucher\ benefit\ too|oina\ voucher\ benefits\ too|oina\ voucher\ benefit\ in\ pay|oina\ voucher\ benefits\ in\ pay|oina\ voucher\ benefit\ \(level\ 2\)|oina\ voucher\ benefits\ \(level\ 2\)|oina\ voucher\ benefit\ level\ 2|oina\ voucher\ benefits\ level\ 2|oina\ voucher\ benefit\ \(level\ 3\)|oina\ voucher\ benefit\ level\ 3|oina\ voucher\ benefit\ \(optional\)|oina\ voucher\ benefits\ \(optional\)|oina\ voucher\ benefit\ \(voluntary\)|oina\ voucher\ benefits\ \(voluntary\)|oina\ voucher\ benefit\ \(elective\)|oina\ voucher\ benefits\ \(elective\)|oina\ voucher\ benefit\ \(extra\)|oina\ voucher\ benefits\ \(extra\)|oina\ voucher\ benefit\ \(bonus\)|oina\ voucher\ benefits\ \(bonus\)|oina\ voucher\ benefit\ \(additional\)|oina\ voucher\ benefits\ \(additional\)|oina\ voucher\ benefit\ \(available\)|oina\ voucher\ benefits\ \(available\)|oina\ voucher\ benefit\ \(offered\)|oina\ voucher\ benefits\ \(offered\)|oina\ voucher\ benefit\ \(provided\)|oina\ voucher\ benefits\ \(provided\)|oina\ voucher\ benefit\ \(complimentary\)|oina\ voucher\ benefits\ \(complimentary\)|oina\ voucher\ benefit\ \(free\ of\ charge\)|oina\ voucher\ benefits\ \(free\ of\ charge\)|oina\ voucher\ benefit\ \(at\ no\ cost\)|oina\ voucher\ benefits\ \(at\ no\ cost\)|oina\ voucher\ benefit\ \(where\ applicable\)|oina\ voucher\ benefits\ \(where\ applicable\)|oina\ voucher\ benefit\ \(subject\ to\ availability\)|oina\ voucher\ benefits\ \(subject\ to\ availability\)|oina\ voucher\ benefit\ \(terms\ apply\)|oina\ voucher\ benefits\ \(terms\ apply\)|oina\ voucher\ benefit\ optional|oina\ voucher\ benefits\ optional|optional\ oina\ voucher\ benefit|optional\ oina\ voucher\ benefits|oina\ voucher\ optional\ benefit|oina\ voucher\ optional\ benefits|oina\ voucher\ benefit\ as\ an\ extra|oina\ voucher\ benefits\ as\ an\ extra|oina\ voucher\ benefit\ as\ a\ bonus|oina\ voucher\ benefits\ as\ a\ bonus|oina\ voucher\ benefit\ where\ applicable|oina\ voucher\ benefits\ where\ applicable|oina\ voucher\ benefit\ subject\ to\ availability|oina\ voucher\ benefits\ subject\ to\ availability|oina\ voucher\ benefit\ terms\ apply|oina\ voucher\ benefits\ terms\ apply|oina\ voucher\ benefit\ at\ no\ extra\ cost|oina\ voucher\ benefits\ at\ no\ extra\ cost|oina\ voucher\ benefit\ free\ of\ charge|oina\ voucher\ benefits\ free\ of\ charge|oina\ voucher\ benefit\ at\ no\ charge|oina\ voucher\ benefits\ at\ no\ charge|oina\ voucher\ benefit\ as\ part\ of\ compensation|oina\ voucher\ benefits\ as\ part\ of\ compensation|oina\ voucher\ benefit\ available\ now|oina\ voucher\ benefits\ available\ now|oina\ voucher\ benefit\ to\ employees|oina\ voucher\ benefits\ to\ employees|oina\ voucher\ benefit\ offering|oina\ voucher\ benefits\ offering|oina\ voucher\ benefit\ as\ well|oina\ voucher\ benefits\ as\ well|oina\ voucher\ benefit\ daily|oina\ voucher\ benefits\ daily|oina\ voucher\ benefit\ at\ work|oina\ voucher\ benefits\ at\ work|oina\ voucher\ benefit\ on\ site|oina\ voucher\ benefits\ on\ site|oina\ voucher\ benefit\ program\ at\ work|oina\ voucher\ benefit\ program\ on\ site|oina\ voucher\ benefit—included|oina\ voucher\ benefits—included|oina\ voucher\ benefit\ \&\ program|oina\ voucher\ benefits\ \&\ program|oina\ voucher\ benefit\ \(no\ cost\)|oina\ voucher\ benefits\ \(no\ cost\)|oina\ voucher\ benefit\ for\ the\ season|oina\ voucher\ benefits\ for\ the\ season|oina\ voucher\ benefit\ annual|oina\ voucher\ benefits\ annual|eligible\ for\ oina\ voucher\ benefit|eligible\ for\ oina\ voucher\ benefits|oina\ voucher\ benefit\ eligible|oina\ voucher\ benefits\ eligible|free\ oina\ voucher\ benefit\ \(optional\)|free\ oina\ voucher\ benefits\ \(optional\)|oina\ voucher\ benefit\ \(perk\)|oina\ voucher\ benefits\ \(perk\)|oina\ voucher\ benefit\ \(yearly\)|oina\ voucher\ benefits\ \(yearly\)|oina\ voucher\ benefit\ \(seasonal\)|oina\ voucher\ benefits\ \(seasonal\)|oina\ voucher\ benefit\ \(unlimited\)|oina\ voucher\ benefits\ \(unlimited\)|oina\ voucher\ benefit\ \(for\ all\)|oina\ voucher\ benefits\ \(for\ all\)|oina\ voucher\ benefit\ \(season\)|oina\ voucher\ benefits\ \(season\)|oina\ voucher\ benefit\ for\ cousin|oina\ voucher\ benefits\ for\ cousin|oina\ voucher\ benefit\ for\ son|oina\ voucher\ benefits\ for\ son|oina\ voucher\ benefit\ for\ daughter|oina\ voucher\ benefits\ for\ daughter|oina\ voucher\ benefit\ for\ brother|oina\ voucher\ benefits\ for\ brother|oina\ voucher\ benefit\ for\ sister|oina\ voucher\ benefits\ for\ sister|oina\ voucher\ benefit\ for\ husband|oina\ voucher\ benefits\ for\ husband|oina\ voucher\ benefit\ for\ wife|oina\ voucher\ benefits\ for\ wife|oina\ voucher\ benefit\ for\ niece|oina\ voucher\ benefits\ for\ niece|oina\ voucher\ benefit\ for\ nephew|oina\ voucher\ benefits\ for\ nephew|oina\ voucher\ benefit\ for\ uncle|oina\ voucher\ benefits\ for\ uncle|oina\ voucher\ benefit\ for\ aunt|oina\ voucher\ benefits\ for\ aunt|oina\ voucher\ benefit\ for\ grandchild|oina\ voucher\ benefits\ for\ grandchild|oina\ voucher\ benefit\ for\ sibling|oina\ voucher\ benefits\ for\ sibling|oina\ voucher\ benefit\ for\ parent|oina\ voucher\ benefits\ for\ parent|oina\ voucher\ benefit\ for\ mother|oina\ voucher\ benefits\ for\ mother|oina\ voucher\ benefit\ for\ father|oina\ voucher\ benefits\ for\ father|oina\ voucher\ benefit\ for\ child|oina\ voucher\ benefits\ for\ child|oina\ voucher\ benefit\ for\ spouse|oina\ voucher\ benefits\ for\ spouse|oina\ voucher\ benefit\ for\ partner|oina\ voucher\ benefits\ for\ partner|oina\ voucher\ benefit\ for\ dependent|oina\ voucher\ benefits\ for\ dependent|oina\ voucher\ benefit\ for\ retiree|oina\ voucher\ benefits\ for\ retiree|oina\ voucher\ benefit\ for\ veteran|oina\ voucher\ benefits\ for\ veteran|oina\ voucher\ benefit\ for\ senior|oina\ voucher\ benefits\ for\ senior|oina\ voucher\ benefit\ for\ grandparent|oina\ voucher\ benefits\ for\ grandparent|oina\ voucher\ benefit\ for\ toddler|oina\ voucher\ benefits\ for\ toddler|oina\ voucher\ benefit\ for\ infant|oina\ voucher\ benefits\ for\ infant|oina\ voucher\ benefit\ for\ baby|oina\ voucher\ benefits\ for\ baby|oina\ voucher\ benefit\ for\ teen|oina\ voucher\ benefits\ for\ teen|oina\ voucher\ benefit\ for\ teenager|oina\ voucher\ benefits\ for\ teenager|oina\ voucher\ benefit\ for\ adult|oina\ voucher\ benefits\ for\ adult|oina\ voucher\ benefit\ for\ woman|oina\ voucher\ benefits\ for\ woman|oina\ voucher\ benefit\ for\ man|oina\ voucher\ benefits\ for\ man|oina\ voucher\ benefit\ for\ girl|oina\ voucher\ benefits\ for\ girl|oina\ voucher\ benefit\ for\ boy|oina\ voucher\ benefits\ for\ boy|oina\ voucher\ benefit\ for\ your\ family|oina\ voucher\ benefits\ for\ your\ family|oina\ voucher\ benefit\ for\ family|oina\ voucher\ benefits\ for\ family|oina\ voucher\ benefit\ for\ your\ friends|oina\ voucher\ benefits\ for\ your\ friends|oina\ voucher\ benefit\ program\ included|oina\ voucher\ benefits\ program\ included|oina\ voucher\ benefit\ package\ included|oina\ voucher\ benefits\ package\ included|oina\ voucher\ benefit\ plan\ included|oina\ voucher\ benefits\ plan\ included|oina\ voucher\ benefit\ for\ coworkers|oina\ voucher\ benefits\ for\ coworkers|oina\ voucher\ benefit\ for\ co\-workers|oina\ voucher\ benefits\ for\ co\-workers|oina\ voucher\ benefit\ for\ coworker|oina\ voucher\ benefits\ for\ coworker|oina\ voucher\ benefit\ tomorrow|oina\ voucher\ benefits\ tomorrow|oina\ voucher\ benefit\ forever|oina\ voucher\ benefits\ forever|oina\ voucher\ benefit\ plus|oina\ voucher\ benefits\ plus|oina\ voucher\ benefit\ tonight|oina\ voucher\ benefits\ tonight|oina\ voucher\ benefit\ always|oina\ voucher\ benefits\ always|oina\ voucher\ benefit\ gym|oina\ voucher\ benefits\ gym|oina\ voucher\ benefit\ \(gym\)|oina\ voucher\ benefits\ \(gym\)|oina\ voucher\ benefit\ for\ friend|oina\ voucher\ benefits\ for\ friend|oina\ voucher\ benefit\ for\ friends|oina\ voucher\ benefits\ for\ friends|oina\ voucher\ benefit\ for\ grandma|oina\ voucher\ benefits\ for\ grandma|oina\ voucher\ benefit\ for\ grandpa|oina\ voucher\ benefits\ for\ grandpa|oina\ voucher\ benefit\ for\ roommate|oina\ voucher\ benefits\ for\ roommate|oina\ voucher\ benefit\ for\ boyfriend|oina\ voucher\ benefits\ for\ boyfriend|oina\ voucher\ benefit\ for\ girlfriend|oina\ voucher\ benefits\ for\ girlfriend|oina\ voucher\ benefit\ of\ \$650|oina\ voucher\ benefits\ of\ \$650|oina\ voucher\ benefit\ worth\ \$650|oina\ voucher\ benefits\ worth\ \$650|oina\ voucher\ benefit\ up\ to\ \$650|oina\ voucher\ benefits\ up\ to\ \$650|oina\ voucher\ benefit\ \$650|oina\ voucher\ benefits\ \$650|oina\ voucher\ benefit\ of\ \$750|oina\ voucher\ benefits\ of\ \$750|oina\ voucher\ benefit\ worth\ \$750|oina\ voucher\ benefits\ worth\ \$750|oina\ voucher\ benefit\ up\ to\ \$750|oina\ voucher\ benefits\ up\ to\ \$750|oina\ voucher\ benefit\ \$750|oina\ voucher\ benefits\ \$750|oina\ voucher\ benefit\ of\ \$850|oina\ voucher\ benefits\ of\ \$850|oina\ voucher\ benefit\ worth\ \$850|oina\ voucher\ benefits\ worth\ \$850|oina\ voucher\ benefit\ up\ to\ \$850|oina\ voucher\ benefits\ up\ to\ \$850|oina\ voucher\ benefit\ \$850|oina\ voucher\ benefits\ \$850|oina\ voucher\ benefit\ \(pool\)|oina\ voucher\ benefits\ \(pool\)|oina\ voucher\ benefit\ \(court\)|oina\ voucher\ benefits\ \(court\)|oina\ voucher\ benefit\ \(field\)|oina\ voucher\ benefits\ \(field\)|oina\ voucher\ benefit\ \(track\)|oina\ voucher\ benefits\ \(track\)|oina\ voucher\ benefit\ \(rink\)|oina\ voucher\ benefits\ \(rink\)|oina\ voucher\ benefit\ \(studio\)|oina\ voucher\ benefits\ \(studio\)|oina\ voucher\ benefit"|oina\ voucher\ benefits"|oina\ voucher\ benefit'|oina\ voucher\ benefits'|oina\ voucher\ benefit\]|oina\ voucher\ benefits\]|oina\ voucher\ benefit\}|oina\ voucher\ benefits\}|oina\ voucher\ benefit”|oina\ voucher\ benefits”|oina\ voucher\ benefit’|oina\ voucher\ benefits’|oina\ voucher\ benefit»|oina\ voucher\ benefits»|employer\ oina\ voucher\ benefit|employer\ oina\ voucher\ benefits|oina\ voucher\ benefit\ paid|oina\ voucher\ benefits\ paid|oina\ voucher\ benefit\ quarterly|oina\ voucher\ benefits\ quarterly|oina\ voucher\ benefit\ 2x\ a\ month|oina\ voucher\ benefits\ 2x\ a\ month|oina\ voucher\ benefit\ 2x\ per\ month|oina\ voucher\ benefits\ 2x\ per\ month|oina\ voucher\ benefit\ 2x\ monthly|oina\ voucher\ benefits\ 2x\ monthly|\-\ oina\ voucher\ benefit|\-\ oina\ voucher\ benefits|•\ oina\ voucher\ benefit|•\ oina\ voucher\ benefits|·\ oina\ voucher\ benefit|·\ oina\ voucher\ benefits|oina\ voucher\ benefit\ —|oina\ voucher\ benefits\ —|oina\ voucher\ benefit\ •|oina\ voucher\ benefits\ •|oina\ voucher\ benefit\ \(sauna\)|oina\ voucher\ benefits\ \(sauna\)|oina\ voucher\ benefit\ \(spa\)|oina\ voucher\ benefits\ \(spa\)|oina\ voucher\ benefit\ sauna|oina\ voucher\ benefits\ sauna|oina\ voucher\ benefit\ for\ pets|oina\ voucher\ benefits\ for\ pets|oina\ voucher\ benefit\ for\ pet|oina\ voucher\ benefits\ for\ pet|oina\ voucher\ benefit\ plus\ perks|oina\ voucher\ benefits\ plus\ perks|oina\ voucher\ benefit\ plus\ benefits|oina\ voucher\ benefits\ plus\ benefits|oina\ voucher\ benefit\ plus\ extras|oina\ voucher\ benefits\ plus\ extras|oina\ voucher\ benefit\ plus\ rewards|oina\ voucher\ benefits\ plus\ rewards|oina\ voucher\ benefit\ plus\ bonuses|oina\ voucher\ benefits\ plus\ bonuses|oina\ voucher\ benefit\ of\ \$450|oina\ voucher\ benefits\ of\ \$450|oina\ voucher\ benefit\ of\ \$550|oina\ voucher\ benefits\ of\ \$550)[.!)]?$/.test(x));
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
