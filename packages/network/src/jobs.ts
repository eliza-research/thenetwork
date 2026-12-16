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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:shuffleboard\ allowance\ benefit|shuffleboard\ allowance\ benefit\ program|shuffleboard\ allowance\ provided\ benefit|shuffleboard\ allowance\ allowance\ benefit|shuffleboard\ allowance\ stipend\ benefit|shuffleboard\ allowance\ coverage\ benefit|shuffleboard\ allowance\ benefit\ provided|employee\ shuffleboard\ allowance\ benefit|shuffleboard\ allowance\ benefits|shuffleboard\ allowance\ benefit\ included|shuffleboard\ allowance\ benefit\ package|includes\ shuffleboard\ allowance\ benefit|free\ shuffleboard\ allowance\ benefit|shuffleboard\ allowance\ benefit\-program|shuffleboard\-allowance\ benefit\-program|shuffleboard\ allowance\ benefit\ plan|shuffleboard\ allowance\ benefit\ offered|shuffleboard\ allowance\ benefits\ program|shuffleboard\ allowance\-benefit|shuffleboard\-allowance\ benefit|shuffleboard\-allowance\-benefit|shuffleboard\ allowance\-benefit\ program|shuffleboard\ allowance\ benefits\ package|employee\ shuffleboard\ allowance\ benefits|shuffleboard\ allowance\ benefits\ included|shuffleboard\-allowance\ benefits|shuffleboard\ allowance\ benefits\ plan|shuffleboard\ allowance\ benefits\ offered|includes\ shuffleboard\ allowance\ benefits|free\ shuffleboard\ allowance\ benefits|a\ shuffleboard\ allowance\ benefit|the\ shuffleboard\ allowance\ benefit|\(shuffleboard\ allowance\ benefit\)|shuffleboard\ allowance\ benefit\?|shuffleboard\ allowance\ benefit:|shuffleboard–allowance\ benefit|a\ shuffleboard\ allowance\ benefits|the\ shuffleboard\ allowance\ benefits|shuffleboard\ allowance\ benefit\ available|our\ shuffleboard\ allowance\ benefit|with\ shuffleboard\ allowance\ benefit|shuffleboard\ allowance–benefit|shuffleboard\ allowance\ benefit\ for\ staff|shuffleboard—allowance\ benefit|shuffleboard\ allowance—benefit|shuffleboard—allowance\ benefits|shuffleboard\ allowance—benefits|shuffleboard–allowance\ benefits|shuffleboard\ allowance–benefits|shuffleboard\ allowance\-benefits|shuffleboard\-allowance\-benefits|shuffleboard\ allowance\-benefits\ program|shuffleboard\-allowance\ benefits\ program|shuffleboard\ allowance\ benefit\ for\ all\ employees|shuffleboard\ allowance\ benefits\ for\ all\ employees|shuffleboard\-allowance\ benefit\ program|shuffleboard\-allowance\ benefit\ plan|shuffleboard\-allowance\ benefits\ plan|shuffleboard\ allowance\ benefit\ programs|shuffleboard\ allowance\ benefits\ programs|shuffleboard\ allowance\ benefits\-program|shuffleboard–allowance\ benefit\ program|shuffleboard—allowance\ benefit\ program|a\ shuffleboard\ allowance\ benefit\ program|the\ shuffleboard\ allowance\ benefit\ program|a\ shuffleboard\ allowance\ benefits\ program|shuffleboard–allowance–benefit|shuffleboard–allowance–benefits|shuffleboard—allowance—benefit|shuffleboard\ allowance\ benefit\ for\ team|shuffleboard\ allowance\ benefits\ for\ team|including\ shuffleboard\ allowance\ benefit|your\ shuffleboard\ allowance\ benefit|shuffleboard\ allowance\ benefit\ packages|shuffleboard\ allowance\ benefit\ plans|shuffleboard\ allowance\ benefits\ packages|shuffleboard\ allowance\ benefits\ plans|shuffleboard—allowance—benefits|shuffleboard\ allowance\ benefit\ program\ for\ employees|shuffleboard\ allowance\ benefit\ plan\ for\ staff|shuffleboard\ allowance\ benefits\ plan\ for\ staff|shuffleboard\ allowance\ benefit\ program\ for\ staff|shuffleboard\ allowance\ benefit\ plan\ for\ employees|shuffleboard\ allowance\ benefits\ program\ for\ staff|shuffleboard\ allowance\ benefits\ plan\ for\ employees|shuffleboard\ allowance\ benefit\ for\ our\ staff|shuffleboard\ allowance\ benefits\ for\ our\ staff|shuffleboard\ allowance\ benefit\ for\ our\ team|shuffleboard\ allowance\ benefits\ for\ our\ team|shuffleboard\ allowance\ benefit\ for\ our\ employees|employee\ shuffleboard\ allowance\ benefit\ program|employee\ shuffleboard\ allowance\ benefits\ program|employee\ shuffleboard\ allowance\ benefit\ plan|employees\ shuffleboard\ allowance\ benefit\ program|staff\ shuffleboard\ allowance\ benefit\ program|monthly\ shuffleboard\ allowance\ benefit|monthly\ shuffleboard\ allowance\ benefits|monthly\ shuffleboard\ allowance\ benefit\ program|monthly\ shuffleboard\ allowance\ benefits\ program|monthly\ shuffleboard\ allowance\ benefit\ plan|monthly\ shuffleboard\ allowance\ benefits\ plan|free\ shuffleboard\ allowance\ benefit\ plan|free\ shuffleboard\ allowance\ benefits\ plan|free\ shuffleboard\ allowance\ benefit\ program|free\ shuffleboard\ allowance\ benefits\ program|shuffleboard\ allowance\ benefit\ plan\ provided|shuffleboard\ allowance\ benefits\ plan\ provided|shuffleboard\ allowance\ benefit\ program\ provided|shuffleboard\ allowance\ benefit\ package\ provided|our\ shuffleboard\ allowance\ benefits|shuffleboard\-allowance\ benefit\ for\ staff|shuffleboard\-allowance\ benefits\ for\ staff|shuffleboard\-allowance\ benefit\ for\ employees|shuffleboard\-allowance\ benefit\ for\ team|shuffleboard\-allowance\ benefit\ for\ all\ employees|shuffleboard\-allowance\ benefit\ for\ all\ staff|shuffleboard\ allowance\ benefit\ for\ contractors|shuffleboard\ allowance\ benefits\ for\ contractors|shuffleboard\ allowance\ benefit\ scheme|shuffleboard\ allowance\ benefits\ scheme|a\ shuffleboard\-allowance\-benefit|a\ shuffleboard\-allowance\ benefit|a\ shuffleboard\ allowance\-benefit|the\ shuffleboard\-allowance\-benefit|the\ shuffleboard\-allowance\ benefits|the\ shuffleboard\ allowance\-benefits|the\ shuffleboard\-allowance\-benefits|shuffleboard\-allowance\ benefits\ programs|shuffleboard\-allowance\-benefits\ programs|shuffleboard\ allowance\-benefits\ programs|annual\ shuffleboard\ allowance\ benefit|annual\ shuffleboard\ allowance\ benefits|annual\ shuffleboard\ allowance\ benefit\ program|annual\ shuffleboard\ allowance\ benefit\ plan|shuffleboard\ allowance\ benefit\ for\ interns|shuffleboard\ allowance\ benefits\ for\ interns|shuffleboard\ allowance\ benefit\ program\ for\ interns|generous\ shuffleboard\ allowance\ benefit|generous\ shuffleboard\ allowance\ benefits|shuffleboard\ allowance\ benefit\ for\ you|shuffleboard\ allowance\ benefits\ for\ you|with\ a\ shuffleboard\ allowance\ benefit|with\ a\ shuffleboard\ allowance\ benefits|shuffleboard\ allowance\ benefit\ program\ for\ team|shuffleboard\ allowance\ benefits\ program\ for\ team|shuffleboard\ allowance\ benefit\ plan\ for\ team|shuffleboard\ allowance\ benefits\ plan\ for\ team|shuffleboard\ allowance\ benefit\ program\ for\ the\ team|shuffleboard\ allowance\ benefit\ plan\ for\ the\ team|shuffleboard\ allowance\ benefit\ program\ for\ our\ team|shuffleboard\ allowance\ benefit\ plan\ for\ our\ team|shuffleboard\ allowance\ benefit\ package\ for\ team|shuffleboard\ allowance\ benefits\ package\ for\ team|shuffleboard\ allowance\ benefit\ programs\ for\ team|shuffleboard\ allowance\ benefit\ plans\ for\ team|shuffleboard\ allowance\ benefit\ for\ new\ hires|shuffleboard\ allowance\ benefits\ for\ new\ hires|shuffleboard\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ shuffleboard\ allowance\ benefit|quarterly\ shuffleboard\ allowance\ benefits|quarterly\ shuffleboard\ allowance\ benefit\ program|quarterly\ shuffleboard\ allowance\ benefit\ plan|shuffleboard\ allowances\ benefit|shuffleboard\ allowances\ benefits|shuffleboard\ allowance\ benefit\ monthly|shuffleboard\ allowance\ benefits\ monthly|wellness\ shuffleboard\ allowance\ benefit|shuffleboard\ allowance\ benefit\.\.\.|shuffleboard\ allowance\ benefit\ program\ for\ all\ employees|shuffleboard\ allowance\ benefit\ plan\ for\ all\ staff|shuffleboard\ allowance\ benefit\ package\ for\ employees|shuffleboard\ allowance\ benefit\ program\ for\ contractors|shuffleboard\ allowance\ benefit\ scheme\ for\ employees|shuffleboard\ allowance\ benefit\ for\ all\ team\ members|shuffleboard\ allowance\ benefit\ available\ for\ employees|shuffleboard\ allowance\ benefit\ included\ for\ staff|shuffleboard\ allowance\ benefit\ stipend|shuffleboard\ allowance\ benefit\ of\ \$100|shuffleboard\ allowance\ benefits\ plan\ for\ all\ staff|weekly\ shuffleboard\ allowance\ benefit|weekly\ shuffleboard\ allowance\ benefits|daily\ shuffleboard\ allowance\ benefit|daily\ shuffleboard\ allowance\ benefits|generous\ shuffleboard\ allowance\ benefit\ program|generous\ shuffleboard\ allowance\ benefits\ program|generous\ shuffleboard\ allowance\ benefit\ plan|generous\ shuffleboard\ allowance\ benefit\ package|monthly\ shuffleboard\ allowance\ benefit\ package|monthly\ shuffleboard\ allowance\ benefits\ package|annual\ shuffleboard\ allowance\ benefit\ package|quarterly\ shuffleboard\ allowance\ benefit\ package|weekly\ shuffleboard\ allowance\ benefit\ package|monthly\ shuffleboard\ allowance\ stipend\ benefit|shuffleboard\ allowance\ benefit\ entitlement|shuffleboard\ allowance\ benefits\ entitlement|shuffleboard\ allowance\ benefit\ offer|shuffleboard\ allowance\ benefits\ offer|shuffleboard\ allowance\ benefit\ perk|shuffleboard\ allowance\ benefits\ perk|shuffleboard\ allowance\ benefit\ available\ for\ staff|shuffleboard\ allowance\ benefit\ \(included\)|shuffleboard\ allowance\ benefits\ \(included\)|free\ shuffleboard\ allowance\ benefit\ for\ staff|free\ shuffleboard\ allowance\ benefits\ for\ staff|free\ shuffleboard\ allowance\ benefit\ for\ employees|free\ shuffleboard\ allowance\ benefits\ for\ employees|free\ shuffleboard\ allowance\ benefit\ for\ team|free\ shuffleboard\ allowance\ benefit\ for\ all\ staff|free\ shuffleboard\ allowance\ benefit\ for\ our\ staff|free\ shuffleboard\ allowance\ benefit\ for\ our\ team|our\ shuffleboard\ allowance\ benefit\ program|our\ shuffleboard\ allowance\ benefits\ program|our\ shuffleboard\ allowance\ benefit\ plan|our\ shuffleboard\ allowance\ benefits\ plan|our\ shuffleboard\ allowance\ benefit\ package|our\ shuffleboard\ allowance\ benefits\ package|your\ shuffleboard\ allowance\ benefit\ program|your\ shuffleboard\ allowance\ benefit\ plan|shuffleboard\ allowance\ benefit\ for\ remote\ staff|shuffleboard\ allowance\ benefits\ for\ remote\ staff|shuffleboard\ allowance\ benefit\ for\ remote\ employees|shuffleboard\ allowance\ benefits\ for\ remote\ employees|shuffleboard\ allowance\ benefit\ for\ remote\ team|shuffleboard\ allowance\ benefit\ for\ remote\ workers|shuffleboard\ allowance\ benefit\ for\ remote\ team\ members|remote\ shuffleboard\ allowance\ benefit|remote\ shuffleboard\ allowance\ benefits|remote\ shuffleboard\ allowance\ benefit\ program|shuffleboard\ allowance\ benefit\ for\ hybrid\ staff|shuffleboard\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ shuffleboard\ allowance\ benefit|shuffleboard\ allowance\ benefit\ for\ on\-site\ staff|staff\ shuffleboard\ allowance\ benefit|staff\ shuffleboard\ allowance\ benefits|shuffleboard\ allowance\ benefit\ schemes|shuffleboard\ allowance\ benefits\ schemes|shuffleboard\ allowance\ benefit\ of\ \$50|shuffleboard\ allowance\ benefits\ of\ \$50|shuffleboard\ allowance\ benefit\ of\ \$25|shuffleboard\ allowance\ benefit\ of\ \$200|monthly\ free\ shuffleboard\ allowance\ benefits|free\ monthly\ shuffleboard\ allowance\ benefit\ program|with\ shuffleboard\ allowance\ benefits|with\ the\ shuffleboard\ allowance\ benefit|with\ the\ shuffleboard\ allowance\ benefits|our\ shuffleboard\ allowance\ benefit\ for\ staff|our\ shuffleboard\ allowance\ benefits\ for\ staff|our\ shuffleboard\ allowance\ benefit\ for\ employees|our\ shuffleboard\ allowance\ benefit\ for\ team|your\ shuffleboard\ allowance\ benefit\ for\ staff|shuffleboard\ allowance\ benefits\ provided|shuffleboard\ allowance\ benefit\ provided\ for\ staff|weekly\ shuffleboard\ allowance\ benefit\ program|weekly\ shuffleboard\ allowance\ benefits\ program|weekly\ shuffleboard\ allowance\ benefit\ plan|daily\ shuffleboard\ allowance\ benefit\ program|shuffleboard\ allowance\ benefit\ for\ part\-timers|shuffleboard\ allowance\ benefits\ for\ part\-timers|shuffleboard\ allowance\ benefit\ for\ part\-time\ staff|shuffleboard\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ shuffleboard\ allowance\ benefit|complimentary\ shuffleboard\ allowance\ benefits|shuffleboard\ allowance\ benefit\ for\ vendors|shuffleboard\ allowance\ benefits\ for\ vendors|shuffleboard\ allowance\ benefit\ onsite|shuffleboard\ allowance\ benefits\ onsite|shuffleboard\ allowance\ benefit\ on\-site|shuffleboard\ allowance\ benefit\ for\ seasonal\ staff|shuffleboard\ allowance\ benefits\ for\ seasonal\ staff|shuffleboard\ allowance\ benefit\ for\ temporary\ staff|shuffleboard\ allowance\ benefits\ for\ temporary\ staff|shuffleboard\ allowance\ benefit\ for\ contract\ staff|shuffleboard\ allowance\ benefits\ for\ contract\ staff|shuffleboard\ allowance\ benefits\ for\ on\-site\ staff|shuffleboard\ allowance\ benefits\ for\ on\-site\ employees|shuffleboard\ allowance\ benefits\ for\ hybrid\ staff|shuffleboard\ allowance\ benefits\ for\ hybrid\ employees|shuffleboard\ allowance\ benefit\ for\ hybrid\ team|shuffleboard\ allowance\ benefits\ for\ hybrid\ team|shuffleboard\ allowance\ benefits\ for\ remote\ workers|shuffleboard\ allowance\ benefit\ for\ on\-site\ team|shuffleboard\ allowance\ benefits\ for\ on\-site\ team|shuffleboard\ allowance\ benefit\ for\ on\-site\ workers|shuffleboard\ allowance\ benefits\ for\ on\-site\ workers|shuffleboard\ allowance\ benefit\ included\ for\ everyone|shuffleboard\ allowance\ benefits\ included\ for\ everyone|shuffleboard\ allowance\ benefit\ \(free\)|shuffleboard\ allowance\ benefits\ \(free\)|shuffleboard\ allowance\ benefit\ for\ seasonal\ employees|shuffleboard\ allowance\ benefit\ for\ temporary\ employees|seasonal\ shuffleboard\ allowance\ benefit|temporary\ shuffleboard\ allowance\ benefit|shuffleboard\ allowance\ benefit\ for\ seasonal\ workers|shuffleboard\ allowance\ benefits\ for\ seasonal\ workers|shuffleboard\ allowance\ benefit\ for\ contract\ workers|shuffleboard\ allowance\ benefits\ for\ contract\ workers|shuffleboard\ allowance\ benefit\ for\ hybrid\ workers|shuffleboard\ allowance\ benefits\ for\ hybrid\ workers|shuffleboard\ allowance\ benefit\ for\ all\ workers|shuffleboard\ allowance\ benefits\ for\ all\ workers|shuffleboard\ allowance\ benefit\ options|shuffleboard\ allowance\ benefits\ options|shuffleboard\ allowance\ benefit\ option|shuffleboard\ allowance\ benefit\ for\ volunteers|shuffleboard\ allowance\ benefits\ for\ volunteers|shuffleboard\ allowance\ benefits\?|shuffleboard\ allowance\ benefits:|shuffleboard\ allowance\ benefits\.|shuffleboard\ allowance\ benefits!|shuffleboard\ allowance\ benefits\)|shuffleboard\ allowance\ benefit\ included\ for\ all|employees\ shuffleboard\ allowance\ benefit|employees\ shuffleboard\ allowance\ benefits|a\ shuffleboard\ allowance\ benefit\ for\ employees|a\ shuffleboard\ allowance\ benefit\ for\ staff|the\ shuffleboard\ allowance\ benefit\ for\ employees|the\ shuffleboard\ allowance\ benefit\ for\ staff|shuffleboard\ allowance\ benefit\ for\ the\ whole\ team|shuffleboard\ allowance\ benefits\ for\ the\ whole\ team|shuffleboard\ allowance\ benefit\ for\ everybody|shuffleboard\ allowance\ benefits\ for\ everybody|paid\ shuffleboard\ allowance\ benefit|paid\ shuffleboard\ allowance\ benefits|shuffleboard\ allowance\ benefit\ reimbursement|shuffleboard\ allowance\ benefits\ reimbursement|shuffleboard\ allowance\ benefit\ for\ new\ staff|shuffleboard\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ shuffleboard\ allowance\ benefit|includes\ generous\ shuffleboard\ allowance\ benefit|shuffleboard\ allowance\ benefit\ for\ new\ employees|shuffleboard\ allowance\ benefits\ for\ new\ employees|shuffleboard\ allowance\ benefit\ for\ all|shuffleboard\ allowance\ benefits\ for\ all|shuffleboard\ allowance\ benefit\ for\ the\ staff|shuffleboard\ allowance\ benefits\ for\ the\ staff|shuffleboard\ allowance\ benefit\ for\ the\ employees|shuffleboard\ allowance\ benefits\ for\ the\ employees|shuffleboard\ allowance\ benefit\ for\ people|shuffleboard\ allowance\ benefits\ for\ people|shuffleboard\ allowance\ benefit\ for\ the\ office|shuffleboard\ allowance\ benefits\ for\ the\ office|offers\ shuffleboard\ allowance\ benefit|offers\ shuffleboard\ allowance\ benefits|shuffleboard\ allowance\ benefit\ at\ no\ cost|shuffleboard\ allowance\ benefits\ at\ no\ cost|shuffleboard\ allowance\ benefit\ annually|shuffleboard\ allowance\ benefits\ annually|shuffleboard\ allowance\ benefit\ yearly|shuffleboard\ allowance\ benefits\ yearly|shuffleboard\ allowance\ benefit\ for\ staff\ members|shuffleboard\ allowance\ benefits\ for\ staff\ members|shuffleboard\ allowance\ benefit\ of\ \$75|shuffleboard\ allowance\ benefit\ of\ \$150|shuffleboard\ allowance\ benefit\ of\ \$1000|yearly\ shuffleboard\ allowance\ benefit|yearly\ shuffleboard\ allowance\ benefits|we\ offer\ a\ shuffleboard\ allowance\ benefit|we\ offer\ shuffleboard\ allowance\ benefit|shuffleboard\ allowance\ benefit\ applies|shuffleboard\ allowance\ benefits\ apply|shuffleboard\ allowance\ benefit\ eligibility|shuffleboard\ allowance\ benefits\ eligibility|shuffleboard\ allowance\ benefit\ for\ freelancers|shuffleboard\ allowance\ benefits\ for\ freelancers|shuffleboard\ allowance\ benefit\ for\ gig\ workers|shuffleboard\ allowance\ benefit\ for\ shift\ workers|shuffleboard\ allowance\ benefit\ for\ night\ staff|shuffleboard\ allowance\ benefit\ for\ weekend\ staff|shuffleboard\ allowance\ benefit\ for\ hourly\ staff|shuffleboard\ allowance\ benefit\ for\ managers|shuffleboard\ allowance\ benefit\ for\ directors|shuffleboard\ allowance\ benefit\ for\ drivers|shuffleboard\ allowance\ benefit\ for\ nurses|shuffleboard\ allowance\ benefit\ for\ trainees|shuffleboard\ allowance\ benefit\ for\ part\-time\ workers|shuffleboard\ allowance\ benefits\ for\ part\-time\ workers|shuffleboard\ allowance\ benefit\ for\ full\-time\ workers|shuffleboard\ allowance\ benefits\ for\ full\-time\ workers|shuffleboard\ allowance\ benefit\ for\ our\ contractors|shuffleboard\ allowance\ benefits\ for\ our\ contractors|shuffleboard\ allowance\ benefit\ of\ \$250|shuffleboard\ allowance\ benefit\ of\ \$300|shuffleboard\ allowance\ benefit\ worth\ \$100|shuffleboard\ allowance\ benefit\ worth\ \$500|shuffleboard\ allowance\ benefit\ up\ to\ \$100|shuffleboard\ allowance\ benefits\ up\ to\ \$100|shuffleboard\ allowance\ benefit\ \(monthly\)|shuffleboard\ allowance\ benefits\ \(monthly\)|shuffleboard\ allowance\ benefit\ \(remote\)|shuffleboard\ allowance\ benefit\ \(for\ employees\)|shuffleboard\ allowance\ benefit\ for\ everyone|shuffleboard\ allowance\ benefits\ for\ everyone|shuffleboard\ allowance\ benefit\ subsidy|shuffleboard\ allowance\ benefit\ discount|shuffleboard\ allowance\ benefit\ voucher|subsidized\ shuffleboard\ allowance\ benefit|subsidized\ shuffleboard\ allowance\ benefits|company\ shuffleboard\ allowance\ benefit|company\ shuffleboard\ allowance\ benefits|shuffleboard\ allowance\ benefit\ –\ program|shuffleboard\ allowance\ benefit\ –\ included|shuffleboard\ allowance\ benefit!!|shuffleboard\ allowance\ benefits!!|shuffleboard\ allowance\ benefit!\?|shuffleboard\ allowance\ benefit\ for\ students|shuffleboard\ allowance\ benefits\ for\ students|shuffleboard\ allowance\ benefit\ for\ learners|shuffleboard\ allowance\ benefits\ for\ learners|shuffleboard\ allowance\ benefit\ for\ pupils|shuffleboard\ allowance\ benefit\ for\ teachers|shuffleboard\ allowance\ benefit\ for\ parents|shuffleboard\ allowance\ benefit\ for\ graduates|shuffleboard\ allowance\ benefit\ for\ alumni|shuffleboard\ allowance\ benefit\ for\ a\ student|student\ shuffleboard\ allowance\ benefit|student\ shuffleboard\ allowance\ benefits|shuffleboard\ allowance\ benefit\ credit|shuffleboard\ allowance\ benefits\ credit|shuffleboard\ allowance\ benefit\ credits|shuffleboard\ allowance\ benefit\ worth\ \$250|shuffleboard\ allowance\ benefits\ worth\ \$250|shuffleboard\ allowance\ benefit\ worth\ \$50|shuffleboard\ allowance\ benefit\ worth\ \$200|shuffleboard\ allowance\ benefit\ worth\ \$75|shuffleboard\ allowance\ benefit\ worth\ \$150|shuffleboard\ allowance\ benefit\ of\ \$500|shuffleboard\ allowance\ benefits\ of\ \$500|shuffleboard\ allowance\ benefit\ up\ to\ \$250|shuffleboard\ allowance\ benefits\ up\ to\ \$250|shuffleboard\ allowance\ benefit\ allowance|shuffleboard\ allowance\ benefits\ allowance|shuffleboard\ allowance\ benefit\ cashback|shuffleboard\ allowance\ benefit\ rebate|shuffleboard\ allowance\ benefit\ refund|shuffleboard\ allowance\ benefit\-programs|shuffleboard\ allowance\ benefits\-programs|shuffleboard\ allowance\ benefit\-plans|shuffleboard\ allowance\ benefit\-packages|shuffleboard\ allowance\ benefit–program|shuffleboard\ allowance\ benefit–programs|shuffleboard\ allowance\ benefit–plan|shuffleboard\ allowance\ benefit–plans|shuffleboard\ allowance\ benefit–package|shuffleboard\ allowance\ benefit–packages|shuffleboard\ allowance\ benefits–program|shuffleboard\ allowance\ benefits–programs|shuffleboard\ allowance\ benefit—program|shuffleboard\ allowance\ benefit—programs|shuffleboard\ allowance\ benefit—plan|shuffleboard\ allowance\ benefit—package|shuffleboard\ allowance\ benefit\ \(staff\)|shuffleboard\ allowance\ benefits\ \(staff\)|shuffleboard\ allowance\ benefit\ \(employees\)|shuffleboard\ allowance\ benefit\ \(team\)|shuffleboard\ allowance\ benefit\ \(all\ staff\)|shuffleboard\ allowance\ benefit\ \(everyone\)|shuffleboard\ allowance\ benefit\ \(for\ staff\)|no\ shuffleboard\ allowance\ benefit|no\ shuffleboard\ allowance\ benefits|shuffleboard\ allowance\ benefit\ policy|shuffleboard\ allowance\ benefits\ policy|shuffleboard\ allowance\ benefit\ policies|shuffleboard\ allowance\ benefit\ for\ colleagues|shuffleboard\ allowance\ benefits\ for\ colleagues|shuffleboard\ allowance\ benefit\ for\ teammates|shuffleboard\ allowance\ benefits\ for\ teammates|shuffleboard\ allowance\ benefit\ for\ personnel|shuffleboard\ allowance\ benefits\ for\ personnel|shuffleboard\ allowance\ benefits–plan|shuffleboard\ allowance\ benefits–plans|shuffleboard\ allowance\ benefits–package|shuffleboard\ allowance\ benefits–packages|shuffleboard\ allowance\ benefits—program|shuffleboard\ allowance\ benefits—programs|shuffleboard\ allowance\ benefits—plan|shuffleboard\ allowance\ benefits—plans|shuffleboard\ allowance\ benefits—package|shuffleboard\ allowance\ benefits—packages|shuffleboard\ allowance\ benefit—plans|shuffleboard\ allowance\ benefit—packages|shuffleboard\ allowance\ benefit\-perk|shuffleboard\ allowance\ benefit\-perks|shuffleboard\ allowance\ benefits\-perk|shuffleboard\ allowance\ benefit\-scheme|shuffleboard\ allowance\ benefit\-schemes|shuffleboard\ allowance\ benefit\-option|shuffleboard\ allowance\ benefit\-options|shuffleboard\ allowance\ benefit\-policy|shuffleboard\ allowance\ benefit\-policies|shuffleboard\ allowance\ benefit\-entitlement|shuffleboard\ allowance\ benefit\-reimbursement|shuffleboard\ allowance\ benefit\-stipend|shuffleboard\ allowance\ benefit\-allowance|a\ shuffleboard\ allowance\ benefit\ plan|a\ shuffleboard\ allowance\ benefit\ plans|a\ shuffleboard\ allowance\ benefit\ package|a\ shuffleboard\ allowance\ benefit\ packages|a\ shuffleboard\ allowance\ benefits\ plan|a\ shuffleboard\ allowance\ benefits\ package|a\ shuffleboard\ allowance\ benefit\ perk|a\ shuffleboard\ allowance\ benefit\ scheme|a\ shuffleboard\ allowance\ benefit\ policy|the\ shuffleboard\ allowance\ benefit\ plan|the\ shuffleboard\ allowance\ benefit\ package|the\ shuffleboard\ allowance\ benefits\ plan|the\ shuffleboard\ allowance\ benefits\ package|the\ shuffleboard\ allowance\ benefit\ perk|the\ shuffleboard\ allowance\ benefit\ scheme|shuffleboard\ allowance\ benefit\ today|shuffleboard\ allowance\ benefits\ today|shuffleboard\ allowance\ benefit\ now|shuffleboard\ allowance\ benefits\ now|shuffleboard\ allowance\ benefit\ plan\ today|shuffleboard\ allowance\ benefit\ program\ today|shuffleboard\ allowance\ benefit\ of\ \$400|shuffleboard\ allowance\ benefits\ of\ \$400|shuffleboard\ allowance\ benefit\ worth\ \$400|shuffleboard\ allowance\ benefits\ worth\ \$400|shuffleboard\ allowance\ benefit\ up\ to\ \$400|shuffleboard\ allowance\ benefits\ up\ to\ \$400|shuffleboard\ allowance\ benefit\ of\ \$600|shuffleboard\ allowance\ benefits\ of\ \$600|shuffleboard\ allowance\ benefit\ worth\ \$600|shuffleboard\ allowance\ benefits\ worth\ \$600|shuffleboard\ allowance\ benefit\ up\ to\ \$600|shuffleboard\ allowance\ benefits\ up\ to\ \$600|shuffleboard\ allowance\ benefit\ of\ \$800|shuffleboard\ allowance\ benefits\ of\ \$800|shuffleboard\ allowance\ benefit\ worth\ \$800|shuffleboard\ allowance\ benefits\ worth\ \$800|shuffleboard\ allowance\ benefit\ up\ to\ \$800|shuffleboard\ allowance\ benefits\ up\ to\ \$800|shuffleboard\ allowance\ benefit\ for\ dads|shuffleboard\ allowance\ benefits\ for\ dads|shuffleboard\ allowance\ benefit\ for\ fathers|shuffleboard\ allowance\ benefits\ for\ fathers|shuffleboard\ allowance\ benefits\ for\ parents|shuffleboard\ allowance\ benefit\ for\ crew|shuffleboard\ allowance\ benefits\ for\ crew|shuffleboard\ allowance\ benefit\ for\ aides|shuffleboard\ allowance\ benefits\ for\ aides|shuffleboard\ allowance\ benefit\ for\ temps|shuffleboard\ allowance\ benefits\ for\ temps|shuffleboard\ allowance\ benefit\ for\ helpers|shuffleboard\ allowance\ benefits\ for\ helpers|shuffleboard\ allowance\ benefit\ for\ apprentices|shuffleboard\ allowance\ benefits\ for\ apprentices|shuffleboard\ allowance\ benefit\ for\ applicants|shuffleboard\ allowance\ benefits\ for\ applicants|shuffleboard\ allowance\ benefit\ for\ candidates|shuffleboard\ allowance\ benefits\ for\ candidates|shuffleboard\ allowance\ benefit\ for\ executives|shuffleboard\ allowance\ benefits\ for\ executives|shuffleboard\ allowance\ benefit\ bonus|shuffleboard\ allowance\ benefits\ bonus|shuffleboard\ allowance\ benefit\ grant|shuffleboard\ allowance\ benefits\ grant|shuffleboard\ allowance\ benefit\ points|shuffleboard\ allowance\ benefits\ points|shuffleboard\ allowance\ benefit\ reward|shuffleboard\ allowance\ benefits\ reward|shuffleboard\ allowance\ benefit\ coverage|shuffleboard\ allowance\ benefits\ coverage|shuffleboard\ allowance\ benefit\ fund|shuffleboard\ allowance\ benefits\ fund|shuffleboard\ allowance\ benefit\ support|shuffleboard\ allowance\ benefits\ support|additional\ shuffleboard\ allowance\ benefit|additional\ shuffleboard\ allowance\ benefits|extra\ shuffleboard\ allowance\ benefit|extra\ shuffleboard\ allowance\ benefits|shuffleboard\ allowance\ benefit\ \$400|shuffleboard\ allowance\ benefits\ \$400|shuffleboard\ allowance\ benefit\ \$600|shuffleboard\ allowance\ benefits\ \$600|shuffleboard\ allowance\ benefit\ \$800|shuffleboard\ allowance\ benefits\ \$800|shuffleboard\ allowance\ benefit\ \$900|shuffleboard\ allowance\ benefits\ \$900|shuffleboard\ allowance\ benefit\ of\ \$900|shuffleboard\ allowance\ benefits\ of\ \$900|shuffleboard\ allowance\ benefit\ worth\ \$900|shuffleboard\ allowance\ benefits\ worth\ \$900|shuffleboard\ allowance\ benefit\ up\ to\ \$900|shuffleboard\ allowance\ benefits\ up\ to\ \$900|shuffleboard\ allowance\ benefit\ for\ moms|shuffleboard\ allowance\ benefits\ for\ moms|shuffleboard\ allowance\ benefit\ for\ mothers|shuffleboard\ allowance\ benefits\ for\ mothers|shuffleboard\ allowance\ benefit\ for\ kids|shuffleboard\ allowance\ benefits\ for\ kids|shuffleboard\ allowance\ benefit\ for\ children|shuffleboard\ allowance\ benefits\ for\ children|shuffleboard\ allowance\ benefit\ for\ seniors|shuffleboard\ allowance\ benefits\ for\ seniors|shuffleboard\ allowance\ benefit\ for\ retirees|shuffleboard\ allowance\ benefits\ for\ retirees|shuffleboard\ allowance\ benefit\ for\ veterans|shuffleboard\ allowance\ benefits\ for\ veterans|shuffleboard\ allowance\ benefit\ for\ spouses|shuffleboard\ allowance\ benefits\ for\ spouses|shuffleboard\ allowance\ benefit\ for\ partners|shuffleboard\ allowance\ benefits\ for\ partners|shuffleboard\ allowance\ benefit\ for\ families|shuffleboard\ allowance\ benefits\ for\ families|shuffleboard\ allowance\ benefit\ for\ dependents|shuffleboard\ allowance\ benefits\ for\ dependents|shuffleboard\ allowance\ benefit\ card|shuffleboard\ allowance\ benefits\ card|shuffleboard\ allowance\ benefit\ pass|shuffleboard\ allowance\ benefits\ pass|shuffleboard\ allowance\ benefit\ access|shuffleboard\ allowance\ benefits\ access|shuffleboard\ allowance\ benefit\ entry|shuffleboard\ allowance\ benefits\ entry|shuffleboard\ allowance\ benefit\ \$1000|shuffleboard\ allowance\ benefits\ \$1000|shuffleboard\ allowance\ benefit\ worth\ \$1000|shuffleboard\ allowance\ benefits\ worth\ \$1000|shuffleboard\ allowance\ benefit\ up\ to\ \$1000|shuffleboard\ allowance\ benefits\ up\ to\ \$1000|shuffleboard\ allowance\ benefit\ \$125|shuffleboard\ allowance\ benefits\ \$125|shuffleboard\ allowance\ benefit\ \$175|shuffleboard\ allowance\ benefits\ \$175|shuffleboard\ allowance\ benefit\ for\ grandparents|shuffleboard\ allowance\ benefits\ for\ grandparents|shuffleboard\ allowance\ benefit\ for\ toddlers|shuffleboard\ allowance\ benefits\ for\ toddlers|shuffleboard\ allowance\ benefit\ for\ infants|shuffleboard\ allowance\ benefits\ for\ infants|shuffleboard\ allowance\ benefit\ for\ babies|shuffleboard\ allowance\ benefits\ for\ babies|shuffleboard\ allowance\ benefit\ for\ teens|shuffleboard\ allowance\ benefits\ for\ teens|shuffleboard\ allowance\ benefit\ for\ teenagers|shuffleboard\ allowance\ benefits\ for\ teenagers|shuffleboard\ allowance\ benefit\ for\ adults|shuffleboard\ allowance\ benefits\ for\ adults|shuffleboard\ allowance\ benefit\ for\ women|shuffleboard\ allowance\ benefits\ for\ women|shuffleboard\ allowance\ benefit\ for\ men|shuffleboard\ allowance\ benefits\ for\ men|shuffleboard\ allowance\ benefit\ for\ girls|shuffleboard\ allowance\ benefits\ for\ girls|shuffleboard\ allowance\ benefit\ for\ boys|shuffleboard\ allowance\ benefits\ for\ boys|shuffleboard\ allowance\ benefit\ ticket|shuffleboard\ allowance\ benefits\ ticket|shuffleboard\ allowance\ benefits\ voucher|shuffleboard\ allowance\ benefit\ membership|shuffleboard\ allowance\ benefits\ membership|shuffleboard\ allowance\ benefit\ subscription|shuffleboard\ allowance\ benefits\ subscription|shuffleboard\ allowance\ benefit\ \$1500|shuffleboard\ allowance\ benefits\ \$1500|shuffleboard\ allowance\ benefit\ worth\ \$1500|shuffleboard\ allowance\ benefits\ worth\ \$1500|shuffleboard\ allowance\ benefit\ up\ to\ \$1500|shuffleboard\ allowance\ benefits\ up\ to\ \$1500|shuffleboard\ allowance\ benefit\ \$225|shuffleboard\ allowance\ benefits\ \$225|shuffleboard\ allowance\ benefit\ \$275|shuffleboard\ allowance\ benefits\ \$275|shuffleboard\ allowance\ benefit\ is\ included|shuffleboard\ allowance\ benefits\ are\ included|shuffleboard\ allowance\ benefit\ is\ provided|shuffleboard\ allowance\ benefits\ are\ provided|shuffleboard\ allowance\ benefit\ \-\ included|shuffleboard\ allowance\ benefits\ \-\ included|shuffleboard\ allowance\ benefit\ \-\ provided|shuffleboard\ allowance\ benefits\ \-\ provided|a\ monthly\ shuffleboard\ allowance\ benefit|a\ monthly\ shuffleboard\ allowance\ benefits|the\ monthly\ shuffleboard\ allowance\ benefit|shuffleboard\ allowance\ benefit\ per\ month|shuffleboard\ allowance\ benefits\ per\ month|shuffleboard\ allowance\ benefit\ per\ year|shuffleboard\ allowance\ benefits\ per\ year|shuffleboard\ allowance\ benefit\ \(worth\ \$100\)|shuffleboard\ allowance\ benefits\ \(worth\ \$100\)|shuffleboard\ allowance\ benefit\ \&\ more|shuffleboard\ allowance\ benefits\ \&\ more|shuffleboard\ allowance\ benefit\ from\ day\ one|shuffleboard\ allowance\ benefits\ from\ day\ one|shuffleboard\ allowance\ benefit\ for\ every\ employee|shuffleboard\ allowance\ benefits\ for\ every\ employee|shuffleboard\ allowance\ benefit\ for\ each\ employee|shuffleboard\ allowance\ benefits\ for\ each\ employee|shuffleboard\ allowance\ benefit\ for\ every\ worker|shuffleboard\ allowance\ benefits\ for\ every\ worker|shuffleboard\ allowance\ benefit\ for\ each\ worker|shuffleboard\ allowance\ benefits\ for\ each\ worker|shuffleboard\ allowance\ benefit\ for\ employee|shuffleboard\ allowance\ benefits\ for\ employee|shuffleboard\ allowance\ benefit\ for\ worker|shuffleboard\ allowance\ benefits\ for\ worker|shuffleboard\ allowance\ benefit\ for\ all\ the\ staff|shuffleboard\ allowance\ benefits\ for\ all\ the\ staff|shuffleboard\ allowance\ benefit\ for\ all\ the\ employees|shuffleboard\ allowance\ benefits\ for\ all\ the\ employees|shuffleboard\ allowance\ benefit\ perks|shuffleboard\ allowance\ benefits\ perks|shuffleboard\ allowance\ benefit\ weekly|shuffleboard\ allowance\ benefits\ weekly|shuffleboard\ allowance\ benefit\ \$700|shuffleboard\ allowance\ benefits\ \$700|shuffleboard\ allowance\ benefit\ \$500|shuffleboard\ allowance\ benefits\ \$500|shuffleboard\ allowance\ benefit\ worth\ \$950|shuffleboard\ allowance\ benefits\ worth\ \$950|shuffleboard\ allowance\ benefit\ worth\ \$700|shuffleboard\ allowance\ benefits\ worth\ \$700|shuffleboard\ allowance\ benefit\ up\ to\ \$700|shuffleboard\ allowance\ benefits\ up\ to\ \$700|shuffleboard\ allowance\ benefit\ for\ sons|shuffleboard\ allowance\ benefits\ for\ sons|shuffleboard\ allowance\ benefit\ for\ daughters|shuffleboard\ allowance\ benefits\ for\ daughters|shuffleboard\ allowance\ benefit\ for\ siblings|shuffleboard\ allowance\ benefits\ for\ siblings|shuffleboard\ allowance\ benefit\ for\ brothers|shuffleboard\ allowance\ benefits\ for\ brothers|shuffleboard\ allowance\ benefit\ for\ sisters|shuffleboard\ allowance\ benefits\ for\ sisters|shuffleboard\ allowance\ benefit\ for\ husbands|shuffleboard\ allowance\ benefits\ for\ husbands|shuffleboard\ allowance\ benefit\ for\ wives|shuffleboard\ allowance\ benefits\ for\ wives|shuffleboard\ allowance\ benefit\ for\ grandchildren|shuffleboard\ allowance\ benefits\ for\ grandchildren|shuffleboard\ allowance\ benefit\ for\ nieces|shuffleboard\ allowance\ benefits\ for\ nieces|shuffleboard\ allowance\ benefit\ for\ nephews|shuffleboard\ allowance\ benefits\ for\ nephews|shuffleboard\ allowance\ benefit\ for\ uncles|shuffleboard\ allowance\ benefits\ for\ uncles|shuffleboard\ allowance\ benefit\ for\ aunts|shuffleboard\ allowance\ benefits\ for\ aunts|shuffleboard\ allowance\ benefit\ for\ cousins|shuffleboard\ allowance\ benefits\ for\ cousins|shuffleboard\ allowance\ benefit\ wallet|shuffleboard\ allowance\ benefits\ wallet|shuffleboard\ allowance\ benefit\ gift|shuffleboard\ allowance\ benefits\ gift|shuffleboard\ allowance\ benefit\ coupon|shuffleboard\ allowance\ benefits\ coupon|shuffleboard\ allowance\ benefit\ deal|shuffleboard\ allowance\ benefits\ deal|shuffleboard\ allowance\ benefit\ credit\ card|shuffleboard\ allowance\ benefits\ credit\ card|shuffleboard\ allowance\ benefit\ gift\ card|shuffleboard\ allowance\ benefits\ gift\ card|shuffleboard\ allowance\ benefit\ \$2000|shuffleboard\ allowance\ benefits\ \$2000|shuffleboard\ allowance\ benefit\ worth\ \$2000|shuffleboard\ allowance\ benefits\ worth\ \$2000|shuffleboard\ allowance\ benefit\ up\ to\ \$2000|shuffleboard\ allowance\ benefits\ up\ to\ \$2000|shuffleboard\ allowance\ benefit\ \$325|shuffleboard\ allowance\ benefits\ \$325|shuffleboard\ allowance\ benefit\ \$375|shuffleboard\ allowance\ benefits\ \$375|shuffleboard\ allowance\ benefit…|shuffleboard\ allowance\ benefits…|shuffleboard\ allowance\ benefit\ …|shuffleboard\ allowance\ benefits\ …|shuffleboard\ allowance\ benefit\-|shuffleboard\ allowance\ benefits\-|shuffleboard\ allowance\ benefit\ \-|shuffleboard\ allowance\ benefits\ \-|shuffleboard\ allowance\ benefit–|shuffleboard\ allowance\ benefits–|shuffleboard\ allowance\ benefit—|shuffleboard\ allowance\ benefits—|shuffleboard\ allowance\ benefit\ wallet\ for\ employees|shuffleboard\ allowance\ benefits\ wallet\ for\ employees|shuffleboard\ allowance\ benefit\ wallet\ for\ staff|shuffleboard\ allowance\ benefits\ wallet\ for\ staff|shuffleboard\ allowance\ benefit\ for\ in\-laws|shuffleboard\ allowance\ benefits\ for\ in\-laws|shuffleboard\ allowance\ benefit\ for\ stepchildren|shuffleboard\ allowance\ benefits\ for\ stepchildren|shuffleboard\ allowance\ benefit\ for\ stepkids|shuffleboard\ allowance\ benefits\ for\ stepkids|shuffleboard\ allowance\ benefit\ for\ foster\ children|shuffleboard\ allowance\ benefits\ for\ foster\ children|shuffleboard\ allowance\ benefit\ for\ adopted\ children|shuffleboard\ allowance\ benefits\ for\ adopted\ children|shuffleboard\ allowance\ benefit\ for\ godchildren|shuffleboard\ allowance\ benefits\ for\ godchildren|shuffleboard\ allowance\ benefit\ for\ grandsons|shuffleboard\ allowance\ benefits\ for\ grandsons|shuffleboard\ allowance\ benefit\ for\ granddaughters|shuffleboard\ allowance\ benefits\ for\ granddaughters|shuffleboard\ allowance\ benefit\ for\ great\-grandchildren|shuffleboard\ allowance\ benefits\ for\ great\-grandchildren|shuffleboard\ allowance\ benefit\ for\ parents\-in\-law|shuffleboard\ allowance\ benefits\ for\ parents\-in\-law|shuffleboard\ allowance\ benefit\ for\ mothers\-in\-law|shuffleboard\ allowance\ benefits\ for\ mothers\-in\-law|shuffleboard\ allowance\ benefit\ for\ fathers\-in\-law|shuffleboard\ allowance\ benefits\ for\ fathers\-in\-law|shuffleboard\ allowance\ benefit\ for\ sisters\-in\-law|shuffleboard\ allowance\ benefits\ for\ sisters\-in\-law|shuffleboard\ allowance\ benefit\ for\ brothers\-in\-law|shuffleboard\ allowance\ benefits\ for\ brothers\-in\-law|shuffleboard\ allowance\ benefit\ check|shuffleboard\ allowance\ benefits\ check|shuffleboard\ allowance\ benefit\ payout|shuffleboard\ allowance\ benefits\ payout|shuffleboard\ allowance\ benefit\ app|shuffleboard\ allowance\ benefits\ app|shuffleboard\ allowance\ benefit\ portal|shuffleboard\ allowance\ benefits\ portal|shuffleboard\ allowance\ benefit\ account|shuffleboard\ allowance\ benefits\ account|shuffleboard\ allowance\ benefit\ balance|shuffleboard\ allowance\ benefits\ balance|shuffleboard\ allowance\ benefit\ \$2500|shuffleboard\ allowance\ benefits\ \$2500|shuffleboard\ allowance\ benefit\ worth\ \$2500|shuffleboard\ allowance\ benefits\ worth\ \$2500|shuffleboard\ allowance\ benefit\ up\ to\ \$2500|shuffleboard\ allowance\ benefits\ up\ to\ \$2500|shuffleboard\ allowance\ benefit\ \$100|shuffleboard\ allowance\ benefits\ \$100|shuffleboard\ allowance\ benefit\ \$425|shuffleboard\ allowance\ benefits\ \$425|shuffleboard\ allowance\ benefit\ \$475|shuffleboard\ allowance\ benefits\ \$475|shuffleboard\ allowance\ benefit\ each\ month|shuffleboard\ allowance\ benefits\ each\ month|shuffleboard\ allowance\ benefit\ every\ month|shuffleboard\ allowance\ benefits\ every\ month|shuffleboard\ allowance\ benefit\ each\ year|shuffleboard\ allowance\ benefits\ each\ year|shuffleboard\ allowance\ benefit\ every\ year|shuffleboard\ allowance\ benefits\ every\ year|shuffleboard\ allowance\ benefit\ each\ week|shuffleboard\ allowance\ benefits\ each\ week|shuffleboard\ allowance\ benefit\ every\ week|shuffleboard\ allowance\ benefits\ every\ week|shuffleboard\ allowance\ benefit\ each\ day|shuffleboard\ allowance\ benefits\ each\ day|shuffleboard\ allowance\ benefit\ every\ day|shuffleboard\ allowance\ benefits\ every\ day|shuffleboard\ allowance\ benefit\ per\ week|shuffleboard\ allowance\ benefits\ per\ week|shuffleboard\ allowance\ benefit\ per\ day|shuffleboard\ allowance\ benefits\ per\ day|shuffleboard\ allowance\ benefit;|shuffleboard\ allowance\ benefits;|shuffleboard\ allowance\ benefit,|shuffleboard\ allowance\ benefits,|shuffleboard\ allowance\ benefit\ check\ for\ employees|shuffleboard\ allowance\ benefits\ check\ for\ employees|shuffleboard\ allowance\ benefit\ account\ for\ staff|shuffleboard\ allowance\ benefits\ account\ for\ staff|free\ shuffleboard\ allowance\ benefits\ for\ all\ staff|free\ shuffleboard\ allowance\ benefit\ for\ all\ employees|free\ shuffleboard\ allowance\ benefits\ for\ all\ employees|free\ shuffleboard\ allowance\ benefits\ for\ team|free\ shuffleboard\ allowance\ benefit\ for\ volunteers|free\ shuffleboard\ allowance\ benefits\ for\ volunteers|free\ shuffleboard\ allowance\ benefit\ for\ workers|free\ shuffleboard\ allowance\ benefits\ for\ workers|free\ shuffleboard\ allowance\ benefit\ for\ everyone|free\ shuffleboard\ allowance\ benefits\ for\ everyone|free\ shuffleboard\ allowance\ benefit\ for\ team\ members|free\ shuffleboard\ allowance\ benefits\ for\ team\ members|free\ shuffleboard\ allowance\ benefit\ for\ colleagues|free\ shuffleboard\ allowance\ benefits\ for\ colleagues|includes\ shuffleboard\ allowance\ benefit\ for\ staff|includes\ shuffleboard\ allowance\ benefits\ for\ staff|includes\ shuffleboard\ allowance\ benefit\ for\ employees|includes\ shuffleboard\ allowance\ benefits\ for\ employees|includes\ shuffleboard\ allowance\ benefit\ for\ all\ staff|includes\ shuffleboard\ allowance\ benefits\ for\ all\ staff|includes\ shuffleboard\ allowance\ benefit\ for\ team|includes\ shuffleboard\ allowance\ benefits\ for\ team|includes\ shuffleboard\ allowance\ benefit\ for\ volunteers|includes\ shuffleboard\ allowance\ benefits\ for\ volunteers|includes\ shuffleboard\ allowance\ benefit\ for\ workers|includes\ shuffleboard\ allowance\ benefits\ for\ workers|includes\ shuffleboard\ allowance\ benefit\ for\ everyone|includes\ shuffleboard\ allowance\ benefits\ for\ everyone|includes\ shuffleboard\ allowance\ benefit\ for\ team\ members|includes\ shuffleboard\ allowance\ benefit\ for\ colleagues|includes\ shuffleboard\ allowance\ benefits\ for\ colleagues|with\ shuffleboard\ allowance\ benefit\ for\ staff|with\ shuffleboard\ allowance\ benefits\ for\ staff|with\ shuffleboard\ allowance\ benefit\ for\ employees|with\ shuffleboard\ allowance\ benefits\ for\ employees|with\ shuffleboard\ allowance\ benefit\ for\ all\ staff|with\ shuffleboard\ allowance\ benefits\ for\ all\ staff|with\ shuffleboard\ allowance\ benefit\ for\ all\ employees|with\ shuffleboard\ allowance\ benefits\ for\ all\ employees|with\ shuffleboard\ allowance\ benefit\ for\ team|with\ shuffleboard\ allowance\ benefits\ for\ team|with\ shuffleboard\ allowance\ benefit\ for\ volunteers|with\ shuffleboard\ allowance\ benefits\ for\ volunteers|with\ shuffleboard\ allowance\ benefit\ for\ workers|with\ shuffleboard\ allowance\ benefits\ for\ workers|with\ shuffleboard\ allowance\ benefit\ for\ everyone|with\ shuffleboard\ allowance\ benefits\ for\ everyone|with\ shuffleboard\ allowance\ benefit\ for\ team\ members|with\ shuffleboard\ allowance\ benefits\ for\ team\ members|with\ shuffleboard\ allowance\ benefit\ for\ colleagues|with\ shuffleboard\ allowance\ benefits\ for\ colleagues|our\ shuffleboard\ allowance\ benefits\ for\ employees|our\ shuffleboard\ allowance\ benefit\ for\ all\ staff|our\ shuffleboard\ allowance\ benefits\ for\ all\ staff|our\ shuffleboard\ allowance\ benefit\ for\ all\ employees|our\ shuffleboard\ allowance\ benefits\ for\ all\ employees|our\ shuffleboard\ allowance\ benefits\ for\ team|our\ shuffleboard\ allowance\ benefit\ for\ volunteers|our\ shuffleboard\ allowance\ benefits\ for\ volunteers|our\ shuffleboard\ allowance\ benefit\ for\ workers|our\ shuffleboard\ allowance\ benefits\ for\ workers|our\ shuffleboard\ allowance\ benefit\ for\ everyone|our\ shuffleboard\ allowance\ benefits\ for\ everyone|our\ shuffleboard\ allowance\ benefit\ for\ team\ members|our\ shuffleboard\ allowance\ benefits\ for\ team\ members|our\ shuffleboard\ allowance\ benefit\ for\ colleagues|our\ shuffleboard\ allowance\ benefits\ for\ colleagues|your\ shuffleboard\ allowance\ benefits\ for\ staff|your\ shuffleboard\ allowance\ benefit\ for\ employees|your\ shuffleboard\ allowance\ benefits\ for\ employees|your\ shuffleboard\ allowance\ benefit\ for\ all\ staff|your\ shuffleboard\ allowance\ benefits\ for\ all\ staff|your\ shuffleboard\ allowance\ benefit\ for\ all\ employees|your\ shuffleboard\ allowance\ benefits\ for\ all\ employees|your\ shuffleboard\ allowance\ benefit\ for\ team|your\ shuffleboard\ allowance\ benefits\ for\ team|your\ shuffleboard\ allowance\ benefit\ for\ volunteers|your\ shuffleboard\ allowance\ benefits\ for\ volunteers|your\ shuffleboard\ allowance\ benefit\ for\ workers|your\ shuffleboard\ allowance\ benefits\ for\ workers|your\ shuffleboard\ allowance\ benefit\ for\ everyone|your\ shuffleboard\ allowance\ benefits\ for\ everyone|your\ shuffleboard\ allowance\ benefit\ for\ team\ members|your\ shuffleboard\ allowance\ benefits\ for\ team\ members|your\ shuffleboard\ allowance\ benefit\ for\ colleagues|your\ shuffleboard\ allowance\ benefits\ for\ colleagues|shuffleboard\ allowance\ benefit\ for\ widows|shuffleboard\ allowance\ benefits\ for\ widows|shuffleboard\ allowance\ benefit\ for\ widowers|shuffleboard\ allowance\ benefits\ for\ widowers|shuffleboard\ allowance\ benefit\ for\ orphans|shuffleboard\ allowance\ benefits\ for\ orphans|shuffleboard\ allowance\ benefit\ for\ foster\ parents|shuffleboard\ allowance\ benefits\ for\ foster\ parents|shuffleboard\ allowance\ benefit\ for\ single\ parents|shuffleboard\ allowance\ benefits\ for\ single\ parents|shuffleboard\ allowance\ benefit\ for\ new\ parents|shuffleboard\ allowance\ benefits\ for\ new\ parents|shuffleboard\ allowance\ benefit\ for\ expecting\ mothers|shuffleboard\ allowance\ benefits\ for\ expecting\ mothers|shuffleboard\ allowance\ benefit\ for\ pregnant\ women|shuffleboard\ allowance\ benefits\ for\ pregnant\ women|shuffleboard\ allowance\ benefit\ helpline|shuffleboard\ allowance\ benefits\ helpline|shuffleboard\ allowance\ benefit\ hotline|shuffleboard\ allowance\ benefits\ hotline|shuffleboard\ allowance\ benefit\ center|shuffleboard\ allowance\ benefits\ center|shuffleboard\ allowance\ benefit\ centre|shuffleboard\ allowance\ benefits\ centre|shuffleboard\ allowance\ benefit\ office|shuffleboard\ allowance\ benefits\ office|shuffleboard\ allowance\ benefit\ desk|shuffleboard\ allowance\ benefits\ desk|shuffleboard\ allowance\ benefit\ line|shuffleboard\ allowance\ benefits\ line|shuffleboard\ allowance\ benefit\ \$3000|shuffleboard\ allowance\ benefits\ \$3000|shuffleboard\ allowance\ benefit\ worth\ \$3000|shuffleboard\ allowance\ benefits\ worth\ \$3000|shuffleboard\ allowance\ benefit\ up\ to\ \$3000|shuffleboard\ allowance\ benefits\ up\ to\ \$3000|shuffleboard\ allowance\ benefit\ \$525|shuffleboard\ allowance\ benefits\ \$525|shuffleboard\ allowance\ benefit\ \$575|shuffleboard\ allowance\ benefits\ \$575|shuffleboard\ allowance\ benefit\ twice\ a\ month|shuffleboard\ allowance\ benefits\ twice\ a\ month|shuffleboard\ allowance\ benefit\ twice\ a\ year|shuffleboard\ allowance\ benefits\ twice\ a\ year|shuffleboard\ allowance\ benefit\ once\ a\ month|shuffleboard\ allowance\ benefits\ once\ a\ month|shuffleboard\ allowance\ benefit\ once\ a\ year|shuffleboard\ allowance\ benefits\ once\ a\ year|shuffleboard\ allowance\ benefit\.\.|shuffleboard\ allowance\ benefits\.\.|free\ shuffleboard\-allowance\ benefit|free\ shuffleboard\-allowance\ benefits|includes\ shuffleboard\-allowance\ benefit|includes\ shuffleboard\-allowance\ benefits|with\ shuffleboard\-allowance\ benefit|with\ shuffleboard\-allowance\ benefits|our\ shuffleboard\-allowance\ benefit|our\ shuffleboard\-allowance\ benefits|your\ shuffleboard\-allowance\ benefit|your\ shuffleboard\-allowance\ benefits|a\ shuffleboard\-allowance\ benefits|the\ shuffleboard\-allowance\ benefit|monthly\ shuffleboard\-allowance\ benefit|monthly\ shuffleboard\-allowance\ benefits|annual\ shuffleboard\-allowance\ benefit|annual\ shuffleboard\-allowance\ benefits|generous\ shuffleboard\-allowance\ benefit|generous\ shuffleboard\-allowance\ benefits|paid\ shuffleboard\-allowance\ benefit|paid\ shuffleboard\-allowance\ benefits|shuffleboard\-allowance\ benefits\ for\ employees|shuffleboard\-allowance\ benefits\ for\ all\ staff|shuffleboard\-allowance\ benefits\ for\ all\ employees|shuffleboard\-allowance\ benefits\ for\ team|shuffleboard\-allowance\ benefit\ for\ volunteers|shuffleboard\-allowance\ benefits\ for\ volunteers|shuffleboard\-allowance\ benefit\ for\ workers|shuffleboard\-allowance\ benefits\ for\ workers|shuffleboard\-allowance\ benefit\ for\ everyone|shuffleboard\-allowance\ benefits\ for\ everyone|shuffleboard\-allowance\ benefit\ for\ team\ members|shuffleboard\-allowance\ benefits\ for\ team\ members|shuffleboard\-allowance\ benefit\ for\ colleagues|shuffleboard\-allowance\ benefits\ for\ colleagues|shuffleboard\-allowance\ benefit\ for\ contractors|shuffleboard\-allowance\ benefits\ for\ contractors|shuffleboard\-allowance\ benefit\ for\ interns|shuffleboard\-allowance\ benefits\ for\ interns|shuffleboard\-allowance\ benefit\ package|shuffleboard\-allowance\ benefits\ package|shuffleboard\-allowance\ benefit\ scheme|shuffleboard\-allowance\ benefits\ scheme|shuffleboard\-allowance\ benefit\ policy|shuffleboard\-allowance\ benefits\ policy|shuffleboard\-allowance\ benefit\ perk|shuffleboard\-allowance\ benefits\ perk|shuffleboard\-allowance\ benefit\ options|shuffleboard\-allowance\ benefits\ options|shuffleboard\ allowance\ benefit\ \$3500|shuffleboard\ allowance\ benefits\ \$3500|shuffleboard\ allowance\ benefit\ worth\ \$3500|shuffleboard\ allowance\ benefits\ worth\ \$3500|shuffleboard\ allowance\ benefit\ up\ to\ \$3500|shuffleboard\ allowance\ benefits\ up\ to\ \$3500|shuffleboard\ allowance\ benefit\ \$625|shuffleboard\ allowance\ benefits\ \$625|shuffleboard\ allowance\ benefit\ \$675|shuffleboard\ allowance\ benefits\ \$675|shuffleboard\ allowance\ benefit\ for\ stepparents|shuffleboard\ allowance\ benefits\ for\ stepparents|shuffleboard\ allowance\ benefit\ for\ stepmothers|shuffleboard\ allowance\ benefits\ for\ stepmothers|shuffleboard\ allowance\ benefit\ for\ stepfathers|shuffleboard\ allowance\ benefits\ for\ stepfathers|shuffleboard\ allowance\ benefit\ for\ godparents|shuffleboard\ allowance\ benefits\ for\ godparents|shuffleboard\ allowance\ benefit\ for\ godmothers|shuffleboard\ allowance\ benefits\ for\ godmothers|shuffleboard\ allowance\ benefit\ for\ godfathers|shuffleboard\ allowance\ benefits\ for\ godfathers|shuffleboard\ allowance\ benefit\ for\ boyfriends|shuffleboard\ allowance\ benefits\ for\ boyfriends|shuffleboard\ allowance\ benefit\ for\ girlfriends|shuffleboard\ allowance\ benefits\ for\ girlfriends|shuffleboard\ allowance\ benefit\ marketplace|shuffleboard\ allowance\ benefits\ marketplace|shuffleboard\ allowance\ benefit\ store|shuffleboard\ allowance\ benefits\ store|shuffleboard\ allowance\ benefit\ shop|shuffleboard\ allowance\ benefits\ shop|shuffleboard\ allowance\ benefit\ catalog|shuffleboard\ allowance\ benefits\ catalog|shuffleboard\ allowance\ benefit\ catalogue|shuffleboard\ allowance\ benefits\ catalogue|shuffleboard\ allowance\ benefit\ directory|shuffleboard\ allowance\ benefits\ directory|shuffleboard\ allowance\ benefit\ guide|shuffleboard\ allowance\ benefits\ guide|shuffleboard\ allowance\ benefit\ handbook|shuffleboard\ allowance\ benefits\ handbook|shuffleboard\ allowance\ benefit\ every\ other\ month|shuffleboard\ allowance\ benefits\ every\ other\ month|shuffleboard\ allowance\ benefit\ every\ other\ year|shuffleboard\ allowance\ benefits\ every\ other\ year|shuffleboard\ allowance\ benefit\ every\ other\ week|shuffleboard\ allowance\ benefits\ every\ other\ week|shuffleboard\ allowance\ benefit\ twice\ weekly|shuffleboard\ allowance\ benefits\ twice\ weekly|shuffleboard\ allowance\ benefit\ twice\ monthly|shuffleboard\ allowance\ benefits\ twice\ monthly|shuffleboard\ allowance\ benefit\ twice\ yearly|shuffleboard\ allowance\ benefits\ twice\ yearly|shuffleboard\ allowance\ benefit\ once\ weekly|shuffleboard\ allowance\ benefits\ once\ weekly|shuffleboard\ allowance\ benefits\.\.\.|"shuffleboard\ allowance\ benefit"|"shuffleboard\ allowance\ benefits"|'shuffleboard\ allowance\ benefit'|'shuffleboard\ allowance\ benefits'|“shuffleboard\ allowance\ benefit”|“shuffleboard\ allowance\ benefits”|‘shuffleboard\ allowance\ benefit’|‘shuffleboard\ allowance\ benefits’|\[shuffleboard\ allowance\ benefit\]|\[shuffleboard\ allowance\ benefits\]|\{shuffleboard\ allowance\ benefit\}|\{shuffleboard\ allowance\ benefits\}|«shuffleboard\ allowance\ benefit»|«shuffleboard\ allowance\ benefits»|\(shuffleboard\ allowance\ benefit|\(shuffleboard\ allowance\ benefits|\[shuffleboard\ allowance\ benefit|\[shuffleboard\ allowance\ benefits|shuffleboard​\ allowance\ benefit|shuffleboard​\ allowance\ benefits|shuffleboard\ allowance\ bene​fit|shuffleboard\ allowance\ bene​fits|shuffleboard‌\ allowance\ benefit|shuffleboard‌\ allowance\ benefits|shuffleboard\ allowance\ bene‌fit|shuffleboard\ allowance\ bene‌fits|shuffleboard‍\ allowance\ benefit|shuffleboard‍\ allowance\ benefits|shuffleboard\ allowance\ bene‍fit|shuffleboard\ allowance\ bene‍fits|shuffleboard­\ allowance\ benefit|shuffleboard­\ allowance\ benefits|shuffleboard\ allowance\ bene­fit|shuffleboard\ allowance\ bene­fits|shuffleboard⁠\ allowance\ benefit|shuffleboard⁠\ allowance\ benefits|shuffleboard\ allowance\ bene⁠fit|shuffleboard\ allowance\ bene⁠fits|shuffleboard﻿\ allowance\ benefit|shuffleboard﻿\ allowance\ benefits|shuffleboard\ allowance\ bene﻿fit|shuffleboard\ allowance\ bene﻿fits|shuffleboard\ allowance\ benefit\ \&\ perks|shuffleboard\ allowance\ benefits\ \&\ perks|shuffleboard\ allowance\ benefit\ \+\ perks|shuffleboard\ allowance\ benefits\ \+\ perks|shuffleboard\ allowance\ benefit\ \&\ benefits|shuffleboard\ allowance\ benefits\ \&\ benefits|shuffleboard\ allowance\ benefit\ \+\ benefits|shuffleboard\ allowance\ benefits\ \+\ benefits|shuffleboard\ allowance\ benefit\ \&\ extras|shuffleboard\ allowance\ benefits\ \&\ extras|shuffleboard\ allowance\ benefit\ \+\ extras|shuffleboard\ allowance\ benefits\ \+\ extras|plus\ shuffleboard\ allowance\ benefit|plus\ shuffleboard\ allowance\ benefits|plus\ shuffleboard\ allowance\ benefit\ program|plus\ shuffleboard\ allowance\ benefits\ program|also\ shuffleboard\ allowance\ benefit|also\ shuffleboard\ allowance\ benefits|also\ shuffleboard\ allowance\ benefit\ program|also\ shuffleboard\ allowance\ benefits\ program|our\ shuffleboard\ allowance\ benefit\ scheme|our\ shuffleboard\ allowance\ benefits\ scheme|our\ shuffleboard\ allowance\ benefit\ perk|our\ shuffleboard\ allowance\ benefits\ perk|your\ shuffleboard\ allowance\ benefits\ program|your\ shuffleboard\ allowance\ benefits\ plan|your\ shuffleboard\ allowance\ benefit\ package|your\ shuffleboard\ allowance\ benefits\ package|your\ shuffleboard\ allowance\ benefit\ scheme|your\ shuffleboard\ allowance\ benefits\ scheme|your\ shuffleboard\ allowance\ benefit\ perk|your\ shuffleboard\ allowance\ benefits\ perk|the\ shuffleboard\ allowance\ benefits\ program|the\ shuffleboard\ allowance\ benefits\ scheme|the\ shuffleboard\ allowance\ benefits\ perk|a\ shuffleboard\ allowance\ benefits\ scheme|a\ shuffleboard\ allowance\ benefits\ perk|free\ shuffleboard\ allowance\ benefit\ package|free\ shuffleboard\ allowance\ benefits\ package|free\ shuffleboard\ allowance\ benefit\ scheme|free\ shuffleboard\ allowance\ benefits\ scheme|free\ shuffleboard\ allowance\ benefit\ perk|free\ shuffleboard\ allowance\ benefits\ perk|staff\ shuffleboard\ allowance\ benefits\ program|staff\ shuffleboard\ allowance\ benefit\ plan|staff\ shuffleboard\ allowance\ benefits\ plan|staff\ shuffleboard\ allowance\ benefit\ package|staff\ shuffleboard\ allowance\ benefits\ package|staff\ shuffleboard\ allowance\ benefit\ scheme|staff\ shuffleboard\ allowance\ benefits\ scheme|staff\ shuffleboard\ allowance\ benefit\ perk|staff\ shuffleboard\ allowance\ benefits\ perk|employee\ shuffleboard\ allowance\ benefits\ plan|employee\ shuffleboard\ allowance\ benefit\ package|employee\ shuffleboard\ allowance\ benefits\ package|employee\ shuffleboard\ allowance\ benefit\ scheme|employee\ shuffleboard\ allowance\ benefits\ scheme|employee\ shuffleboard\ allowance\ benefit\ perk|employee\ shuffleboard\ allowance\ benefits\ perk|monthly\ shuffleboard\ allowance\ benefit\ scheme|monthly\ shuffleboard\ allowance\ benefits\ scheme|monthly\ shuffleboard\ allowance\ benefit\ perk|monthly\ shuffleboard\ allowance\ benefits\ perk|annual\ shuffleboard\ allowance\ benefits\ program|annual\ shuffleboard\ allowance\ benefits\ plan|annual\ shuffleboard\ allowance\ benefits\ package|annual\ shuffleboard\ allowance\ benefit\ scheme|annual\ shuffleboard\ allowance\ benefits\ scheme|annual\ shuffleboard\ allowance\ benefit\ perk|annual\ shuffleboard\ allowance\ benefits\ perk|generous\ shuffleboard\ allowance\ benefits\ plan|generous\ shuffleboard\ allowance\ benefits\ package|generous\ shuffleboard\ allowance\ benefit\ scheme|generous\ shuffleboard\ allowance\ benefits\ scheme|generous\ shuffleboard\ allowance\ benefit\ perk|generous\ shuffleboard\ allowance\ benefits\ perk|paid\ shuffleboard\ allowance\ benefit\ program|paid\ shuffleboard\ allowance\ benefits\ program|paid\ shuffleboard\ allowance\ benefit\ plan|paid\ shuffleboard\ allowance\ benefits\ plan|paid\ shuffleboard\ allowance\ benefit\ package|paid\ shuffleboard\ allowance\ benefits\ package|paid\ shuffleboard\ allowance\ benefit\ scheme|paid\ shuffleboard\ allowance\ benefits\ scheme|paid\ shuffleboard\ allowance\ benefit\ perk|paid\ shuffleboard\ allowance\ benefits\ perk|includes\ shuffleboard\ allowance\ benefit\ program|includes\ shuffleboard\ allowance\ benefits\ program|includes\ shuffleboard\ allowance\ benefit\ plan|includes\ shuffleboard\ allowance\ benefits\ plan|includes\ shuffleboard\ allowance\ benefit\ package|includes\ shuffleboard\ allowance\ benefits\ package|includes\ shuffleboard\ allowance\ benefit\ scheme|includes\ shuffleboard\ allowance\ benefits\ scheme|includes\ shuffleboard\ allowance\ benefit\ perk|includes\ shuffleboard\ allowance\ benefits\ perk|with\ shuffleboard\ allowance\ benefit\ program|with\ shuffleboard\ allowance\ benefits\ program|with\ shuffleboard\ allowance\ benefit\ plan|with\ shuffleboard\ allowance\ benefits\ plan|with\ shuffleboard\ allowance\ benefit\ package|with\ shuffleboard\ allowance\ benefits\ package|with\ shuffleboard\ allowance\ benefit\ scheme|with\ shuffleboard\ allowance\ benefits\ scheme|with\ shuffleboard\ allowance\ benefit\ perk|with\ shuffleboard\ allowance\ benefits\ perk|shuffleboard\ allowance\ benefit\ for\ fiances|shuffleboard\ allowance\ benefits\ for\ fiances|shuffleboard\ allowance\ benefit\ for\ fiancees|shuffleboard\ allowance\ benefits\ for\ fiancees|shuffleboard\ allowance\ benefit\ for\ roommates|shuffleboard\ allowance\ benefits\ for\ roommates|shuffleboard\ allowance\ benefit\ for\ housemates|shuffleboard\ allowance\ benefits\ for\ housemates|shuffleboard\ allowance\ benefit\ for\ neighbors|shuffleboard\ allowance\ benefits\ for\ neighbors|shuffleboard\ allowance\ benefit\ for\ neighbours|shuffleboard\ allowance\ benefits\ for\ neighbours|shuffleboard\ allowance\ benefit\ for\ guests|shuffleboard\ allowance\ benefits\ for\ guests|shuffleboard\ allowance\ benefit\ for\ visitors|shuffleboard\ allowance\ benefits\ for\ visitors|shuffleboard\ allowance\ benefit\ lounge|shuffleboard\ allowance\ benefits\ lounge|shuffleboard\ allowance\ benefit\ room|shuffleboard\ allowance\ benefits\ room|shuffleboard\ allowance\ benefit\ space|shuffleboard\ allowance\ benefits\ space|shuffleboard\ allowance\ benefit\ area|shuffleboard\ allowance\ benefits\ area|shuffleboard\ allowance\ benefit\ zone|shuffleboard\ allowance\ benefits\ zone|shuffleboard\ allowance\ benefit\ corner|shuffleboard\ allowance\ benefits\ corner|shuffleboard\ allowance\ benefit\ hub|shuffleboard\ allowance\ benefits\ hub|shuffleboard\ allowance\ benefit\ club|shuffleboard\ allowance\ benefits\ club|shuffleboard\ allowance\ benefit\ \$4000|shuffleboard\ allowance\ benefits\ \$4000|shuffleboard\ allowance\ benefit\ worth\ \$4000|shuffleboard\ allowance\ benefits\ worth\ \$4000|shuffleboard\ allowance\ benefit\ up\ to\ \$4000|shuffleboard\ allowance\ benefits\ up\ to\ \$4000|shuffleboard\ allowance\ benefit\ \$725|shuffleboard\ allowance\ benefits\ \$725|shuffleboard\ allowance\ benefit\ \$775|shuffleboard\ allowance\ benefits\ \$775|shuffleboard\ allowance\ benefit\ every\ fortnight|shuffleboard\ allowance\ benefits\ every\ fortnight|shuffleboard\ allowance\ benefit\ fortnightly|shuffleboard\ allowance\ benefits\ fortnightly|shuffleboard\ allowance\ benefit\ biweekly|shuffleboard\ allowance\ benefits\ biweekly|shuffleboard\ allowance\ benefit\ every\ two\ weeks|shuffleboard\ allowance\ benefits\ every\ two\ weeks|shuffleboard\ allowance\ benefit\ every\ two\ months|shuffleboard\ allowance\ benefits\ every\ two\ months|shuffleboard\ allowance\ benefit\~|shuffleboard\ allowance\ benefits\~|shuffleboard\ allowance\ benefit\*|shuffleboard\ allowance\ benefits\*|shuffleboard\ allowance\ benefit\ for\ landlords|shuffleboard\ allowance\ benefits\ for\ landlords|shuffleboard\ allowance\ benefit\ for\ landladies|shuffleboard\ allowance\ benefits\ for\ landladies|shuffleboard\ allowance\ benefit\ for\ tenants|shuffleboard\ allowance\ benefits\ for\ tenants|shuffleboard\ allowance\ benefit\ for\ renters|shuffleboard\ allowance\ benefits\ for\ renters|shuffleboard\ allowance\ benefit\ for\ homeowners|shuffleboard\ allowance\ benefits\ for\ homeowners|shuffleboard\ allowance\ benefit\ for\ residents|shuffleboard\ allowance\ benefits\ for\ residents|shuffleboard\ allowance\ benefit\ for\ occupants|shuffleboard\ allowance\ benefits\ for\ occupants|shuffleboard\ allowance\ benefit\ for\ dwellers|shuffleboard\ allowance\ benefits\ for\ dwellers|shuffleboard\ allowance\ benefit\ for\ lodgers|shuffleboard\ allowance\ benefits\ for\ lodgers|shuffleboard\ allowance\ benefit\ for\ boarders|shuffleboard\ allowance\ benefits\ for\ boarders|shuffleboard\ allowance\ benefit\ arena|shuffleboard\ allowance\ benefits\ arena|shuffleboard\ allowance\ benefit\ stadium|shuffleboard\ allowance\ benefits\ stadium|shuffleboard\ allowance\ benefit\ venue|shuffleboard\ allowance\ benefits\ venue|shuffleboard\ allowance\ benefit\ campus|shuffleboard\ allowance\ benefits\ campus|shuffleboard\ allowance\ benefit\ facility|shuffleboard\ allowance\ benefits\ facility|shuffleboard\ allowance\ benefit\ complex|shuffleboard\ allowance\ benefits\ complex|shuffleboard\ allowance\ benefit\ pavilion|shuffleboard\ allowance\ benefits\ pavilion|shuffleboard\ allowance\ benefit\ terrace|shuffleboard\ allowance\ benefits\ terrace|shuffleboard\ allowance\ benefit\ balcony|shuffleboard\ allowance\ benefits\ balcony|shuffleboard\ allowance\ benefit\ deck|shuffleboard\ allowance\ benefits\ deck|shuffleboard\ allowance\ benefit\ patio|shuffleboard\ allowance\ benefits\ patio|shuffleboard\ allowance\ benefit\ \$4500|shuffleboard\ allowance\ benefits\ \$4500|shuffleboard\ allowance\ benefit\ worth\ \$4500|shuffleboard\ allowance\ benefits\ worth\ \$4500|shuffleboard\ allowance\ benefit\ up\ to\ \$4500|shuffleboard\ allowance\ benefits\ up\ to\ \$4500|shuffleboard\ allowance\ benefit\ \$825|shuffleboard\ allowance\ benefits\ \$825|shuffleboard\ allowance\ benefit\ \$875|shuffleboard\ allowance\ benefits\ \$875|shuffleboard\ allowance\ benefit\ each\ quarter|shuffleboard\ allowance\ benefits\ each\ quarter|shuffleboard\ allowance\ benefit\ per\ quarter|shuffleboard\ allowance\ benefits\ per\ quarter|shuffleboard\ allowance\ benefit\ every\ semester|shuffleboard\ allowance\ benefits\ every\ semester|shuffleboard\ allowance\ benefit\ each\ semester|shuffleboard\ allowance\ benefits\ each\ semester|shuffleboard\ allowance\ benefit\ per\ semester|shuffleboard\ allowance\ benefits\ per\ semester|shuffleboard\ allowance\ benefit\ every\ trimester|shuffleboard\ allowance\ benefits\ every\ trimester|shuffleboard\ allowance\ benefit\^|shuffleboard\ allowance\ benefits\^|shuffleboard\ allowance\ benefit\#|shuffleboard\ allowance\ benefits\#|shuffleboard\ allowance\ benefit@|shuffleboard\ allowance\ benefits@|•shuffleboard\ allowance\ benefit|•shuffleboard\ allowance\ benefits|\*\ shuffleboard\ allowance\ benefit|\*\ shuffleboard\ allowance\ benefits|>\ shuffleboard\ allowance\ benefit|>\ shuffleboard\ allowance\ benefits|—\ shuffleboard\ allowance\ benefit|—\ shuffleboard\ allowance\ benefits|–\ shuffleboard\ allowance\ benefit|–\ shuffleboard\ allowance\ benefits|enjoy\ shuffleboard\ allowance\ benefit|enjoy\ shuffleboard\ allowance\ benefits|enjoy\ shuffleboard\ allowance\ benefit\ program|enjoy\ shuffleboard\ allowance\ benefits\ program|get\ shuffleboard\ allowance\ benefit|get\ shuffleboard\ allowance\ benefits|get\ shuffleboard\ allowance\ benefit\ program|get\ shuffleboard\ allowance\ benefits\ program|receive\ shuffleboard\ allowance\ benefit|receive\ shuffleboard\ allowance\ benefits|receive\ shuffleboard\ allowance\ benefit\ program|receive\ shuffleboard\ allowance\ benefits\ program|offering\ shuffleboard\ allowance\ benefit|offering\ shuffleboard\ allowance\ benefits|offering\ shuffleboard\ allowance\ benefit\ program|offering\ shuffleboard\ allowance\ benefits\ program|providing\ shuffleboard\ allowance\ benefit|providing\ shuffleboard\ allowance\ benefits|providing\ shuffleboard\ allowance\ benefit\ program|providing\ shuffleboard\ allowance\ benefits\ program|featuring\ shuffleboard\ allowance\ benefit|featuring\ shuffleboard\ allowance\ benefits|featuring\ shuffleboard\ allowance\ benefit\ program|featuring\ shuffleboard\ allowance\ benefits\ program|shuffleboard\ allowance\ benefit\ \&\ rewards|shuffleboard\ allowance\ benefits\ \&\ rewards|shuffleboard\ allowance\ benefit\ \+\ rewards|shuffleboard\ allowance\ benefits\ \+\ rewards|shuffleboard\ allowance\ benefit\ \&\ savings|shuffleboard\ allowance\ benefits\ \&\ savings|shuffleboard\ allowance\ benefit\ \+\ savings|shuffleboard\ allowance\ benefits\ \+\ savings|shuffleboard\ allowance\ benefit\ \&\ discounts|shuffleboard\ allowance\ benefits\ \&\ discounts|shuffleboard\ allowance\ benefit\ \+\ discounts|shuffleboard\ allowance\ benefits\ \+\ discounts|‹shuffleboard\ allowance\ benefit›|‹shuffleboard\ allowance\ benefits›|„shuffleboard\ allowance\ benefit“|„shuffleboard\ allowance\ benefits“|〈shuffleboard\ allowance\ benefit〉|〈shuffleboard\ allowance\ benefits〉|​shuffleboard\ allowance\ benefit|​shuffleboard\ allowance\ benefits|shuffleboard\ allowance\ benefit​|shuffleboard\ allowance\ benefits​|⁠shuffleboard\ allowance\ benefit|⁠shuffleboard\ allowance\ benefits|shuffleboard\ allowance\ benefit⁠|shuffleboard\ allowance\ benefits⁠|﻿shuffleboard\ allowance\ benefit|﻿shuffleboard\ allowance\ benefits|shuffleboard\ allowance\ benefit﻿|shuffleboard\ allowance\ benefits﻿|great\ shuffleboard\ allowance\ benefit|great\ shuffleboard\ allowance\ benefits|great\ shuffleboard\ allowance\ benefit\ program|discounted\ shuffleboard\ allowance\ benefit|discounted\ shuffleboard\ allowance\ benefits|discounted\ shuffleboard\ allowance\ benefit\ program|employer\-paid\ shuffleboard\ allowance\ benefit|employer\-paid\ shuffleboard\ allowance\ benefits|employer\-paid\ shuffleboard\ allowance\ benefit\ program|company\-paid\ shuffleboard\ allowance\ benefit|company\-paid\ shuffleboard\ allowance\ benefits|company\-paid\ shuffleboard\ allowance\ benefit\ program|exclusive\ shuffleboard\ allowance\ benefit|exclusive\ shuffleboard\ allowance\ benefits|exclusive\ shuffleboard\ allowance\ benefit\ program|premium\ shuffleboard\ allowance\ benefit|premium\ shuffleboard\ allowance\ benefits|premium\ shuffleboard\ allowance\ benefit\ program|shuffleboard\ allowance\ benefit\ after\ probation|shuffleboard\ allowance\ benefits\ after\ probation|shuffleboard\ allowance\ benefit\ for\ part\-time\ employees|shuffleboard\ allowance\ benefits\ for\ part\-time\ employees|shuffleboard\ allowance\ benefit\ for\ full\-time\ employees|shuffleboard\ allowance\ benefits\ for\ full\-time\ employees|shuffleboard\ allowance\ benefit\?\?|shuffleboard\ allowance\ benefits\?\?|shuffleboard\ allowance\ benefits!\?|shuffleboard\ allowance\ benefit\ for\ customers|shuffleboard\ allowance\ benefits\ for\ customers|shuffleboard\ allowance\ benefit\ for\ clients|shuffleboard\ allowance\ benefits\ for\ clients|shuffleboard\ allowance\ benefit\ for\ members|shuffleboard\ allowance\ benefits\ for\ members|shuffleboard\ allowance\ benefit\ for\ subscribers|shuffleboard\ allowance\ benefits\ for\ subscribers|shuffleboard\ allowance\ benefit\ for\ patrons|shuffleboard\ allowance\ benefits\ for\ patrons|shuffleboard\ allowance\ benefit\ for\ shoppers|shuffleboard\ allowance\ benefits\ for\ shoppers|shuffleboard\ allowance\ benefit\ for\ buyers|shuffleboard\ allowance\ benefits\ for\ buyers|shuffleboard\ allowance\ benefit\ for\ users|shuffleboard\ allowance\ benefits\ for\ users|shuffleboard\ allowance\ benefit\ studio|shuffleboard\ allowance\ benefits\ studio|shuffleboard\ allowance\ benefit\ gymnasium|shuffleboard\ allowance\ benefits\ gymnasium|shuffleboard\ allowance\ benefit\ courtyard|shuffleboard\ allowance\ benefits\ courtyard|shuffleboard\ allowance\ benefit\ garden|shuffleboard\ allowance\ benefits\ garden|shuffleboard\ allowance\ benefit\ rooftop|shuffleboard\ allowance\ benefits\ rooftop|shuffleboard\ allowance\ benefit\ clubhouse|shuffleboard\ allowance\ benefits\ clubhouse|shuffleboard\ allowance\ benefit\ lodge|shuffleboard\ allowance\ benefits\ lodge|shuffleboard\ allowance\ benefit\ resort|shuffleboard\ allowance\ benefits\ resort|shuffleboard\ allowance\ benefit\ \$5000|shuffleboard\ allowance\ benefits\ \$5000|shuffleboard\ allowance\ benefit\ worth\ \$5000|shuffleboard\ allowance\ benefits\ worth\ \$5000|shuffleboard\ allowance\ benefit\ up\ to\ \$5000|shuffleboard\ allowance\ benefits\ up\ to\ \$5000|shuffleboard\ allowance\ benefit\ \$925|shuffleboard\ allowance\ benefits\ \$925|shuffleboard\ allowance\ benefit\ \$975|shuffleboard\ allowance\ benefits\ \$975|shuffleboard\ allowance\ benefit\ per\ annum|shuffleboard\ allowance\ benefits\ per\ annum|shuffleboard\ allowance\ benefit\ each\ trimester|shuffleboard\ allowance\ benefits\ each\ trimester|shuffleboard\ allowance\ benefit\ per\ trimester|shuffleboard\ allowance\ benefits\ per\ trimester|shuffleboard\ allowance\ benefit\ every\ academic\ year|shuffleboard\ allowance\ benefits\ every\ academic\ year|shuffleboard\ allowance\ benefit\ each\ academic\ year|shuffleboard\ allowance\ benefits\ each\ academic\ year|claim\ shuffleboard\ allowance\ benefit|claim\ shuffleboard\ allowance\ benefits|redeem\ shuffleboard\ allowance\ benefit|redeem\ shuffleboard\ allowance\ benefits|unlock\ shuffleboard\ allowance\ benefit|unlock\ shuffleboard\ allowance\ benefits|access\ shuffleboard\ allowance\ benefit|access\ shuffleboard\ allowance\ benefits|explore\ shuffleboard\ allowance\ benefit|explore\ shuffleboard\ allowance\ benefits|discover\ shuffleboard\ allowance\ benefit|discover\ shuffleboard\ allowance\ benefits|shuffleboard\ allowance\ benefit\ \&\ bonuses|shuffleboard\ allowance\ benefits\ \&\ bonuses|shuffleboard\ allowance\ benefit\ \+\ bonuses|shuffleboard\ allowance\ benefits\ \+\ bonuses|shuffleboard\ allowance\ benefit\ \&\ offers|shuffleboard\ allowance\ benefits\ \&\ offers|shuffleboard\ allowance\ benefit\ \+\ offers|shuffleboard\ allowance\ benefits\ \+\ offers|shuffleboard\ allowance\ benefit\ \&\ deals|shuffleboard\ allowance\ benefits\ \&\ deals|shuffleboard\ allowance\ benefit\ \+\ deals|shuffleboard\ allowance\ benefits\ \+\ deals|《shuffleboard\ allowance\ benefit》|《shuffleboard\ allowance\ benefits》|「shuffleboard\ allowance\ benefit」|「shuffleboard\ allowance\ benefits」|【shuffleboard\ allowance\ benefit】|【shuffleboard\ allowance\ benefits】|shuffleboard\ allowance\ benefit%|shuffleboard\ allowance\ benefits%)[.!)]?$/.test(x));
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
