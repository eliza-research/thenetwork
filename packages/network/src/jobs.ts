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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:maxixe\ credit\ benefit|maxixe\ credit\ benefit\ program|maxixe\ credit\ provided\ benefit|maxixe\ credit\ allowance\ benefit|maxixe\ credit\ stipend\ benefit|maxixe\ credit\ coverage\ benefit|maxixe\ credit\ perk\ benefit\ program|maxixe\ credit\ access\ benefit\ program|maxixe\ credit\ benefit\ provided|employee\ maxixe\ credit\ benefit|maxixe\ credit\ benefit\ program\ provided|maxixe\ credit\ benefits|maxixe\ credit\ benefit\ included|maxixe\ credit\ benefit\ package|includes\ maxixe\ credit\ benefit|free\ maxixe\ credit\ benefit|maxixe\ credit\ benefit\-program|maxixe\-credit\ benefit\-program|maxixe\ credit\ benefit\ plan|maxixe\ credit\ benefit\ offered|maxixe\ credit\ benefits\ program|maxixe\ credit\-benefit|maxixe\-credit\ benefit|maxixe\-credit\-benefit|maxixe\ credit\-benefit\ program|maxixe\ credit\ benefits\ package|employee\ maxixe\ credit\ benefits|maxixe\ credit\ benefits\ included|maxixe\-credit\ benefits|maxixe\ credit\ benefits\ plan|maxixe\ credit\ benefits\ offered|includes\ maxixe\ credit\ benefits|free\ maxixe\ credit\ benefits|a\ maxixe\ credit\ benefit|the\ maxixe\ credit\ benefit|\(maxixe\ credit\ benefit\)|maxixe\ credit\ benefit\?|maxixe\ credit\ benefit:|maxixe\ credit\ benefits\ program\ provided|maxixe–credit\ benefit|a\ maxixe\ credit\ benefits|the\ maxixe\ credit\ benefits|free\ maxixe\ credit\ benefits\ program|includes\ maxixe\ credit\ benefit\ program|free\ maxixe\ credit\ benefit\ program|maxixe\ credit\ benefit\ available|maxixe\ credit\ benefits\ available|employee\ maxixe\ credit\ benefits\ program|our\ maxixe\ credit\ benefit|with\ maxixe\ credit\ benefit|maxixe\ credit–benefit|maxixe\ credit\ benefit\ for\ employees|maxixe\ credit\ benefits\ for\ employees|maxixe\ credit\ benefit\ for\ all\ employees|maxixe\ credit\ benefits\ for\ all\ employees|maxixe\ credit\ benefit\ for\ staff|maxixe\ credit\ benefits\ for\ staff|maxixe\ credit\ benefit\ for\ all\ staff|maxixe\ credit\ benefits\ for\ all\ staff|maxixe—credit\ benefit|maxixe\ credit—benefit|maxixe—credit\ benefits|maxixe\ credit—benefits|maxixe–credit\ benefits|maxixe\ credit–benefits|maxixe\ credit\-benefits|maxixe\-credit\-benefits|maxixe\ credit\-benefits\ program|maxixe\-credit\ benefits\ program|maxixe\-credit\ benefit\ program|maxixe\-credit\ benefit\ plan|maxixe\-credit\ benefits\ plan|maxixe\ credit\ benefit\ programs|maxixe\ credit\ benefits\ programs|maxixe\ credit\ benefits\-program|maxixe–credit\ benefit\ program|maxixe—credit\ benefit\ program|a\ maxixe\ credit\ benefit\ program|the\ maxixe\ credit\ benefit\ program|a\ maxixe\ credit\ benefits\ program|maxixe–credit–benefit|maxixe–credit–benefits|maxixe—credit—benefit|maxixe\ credit\ benefit\ for\ team|maxixe\ credit\ benefits\ for\ team|maxixe\ credit\ benefit\ for\ the\ team|maxixe\ credit\ benefits\ for\ the\ team|including\ maxixe\ credit\ benefit|including\ maxixe\ credit\ benefits|includes\ a\ maxixe\ credit\ benefit|includes\ the\ maxixe\ credit\ benefit|including\ a\ maxixe\ credit\ benefit|including\ the\ maxixe\ credit\ benefit|your\ maxixe\ credit\ benefit|maxixe\ credit\ benefit\ packages|maxixe\ credit\ benefit\ plans|maxixe\ credit\ benefits\ packages|maxixe\ credit\ benefits\ plans|maxixe\ credit\ benefit\ for\ everyone|maxixe\ credit\ benefits\ for\ everyone|maxixe\ credit\ benefit\ for\ members|maxixe\ credit\ benefit\ for\ workers|maxixe—credit—benefits|maxixe\ credit\ benefit\ for\ team\ members|maxixe\ credit\ benefits\ for\ team\ members|maxixe\ credit\ benefit\ for\ colleagues|maxixe\ credit\ benefits\ for\ colleagues|maxixe\ credit\ benefit\ for\ teammates|maxixe\ credit\ benefits\ for\ teammates|maxixe\ credit\ benefits\ for\ workers|maxixe\ credit\ benefit\ for\ all\ workers|maxixe\ credit\ benefit\ for\ personnel|maxixe\ credit\ benefits\ for\ personnel|maxixe\ credit\ benefits\ for\ all\ workers|maxixe\ credit\ benefit\ for\ all\ colleagues|maxixe\ credit\ benefit\ for\ all\ teammates|maxixe\ credit\ benefits\ for\ all\ teammates|maxixe\ credit\ benefit\ for\ all\ personnel|maxixe\ credit\ benefits\ for\ all\ personnel|maxixe\ credit\ benefits\ for\ all\ members|maxixe\ credit\ benefit\ for\ all\ members|maxixe\ credit\ benefit\ program\ for\ employees|maxixe\ credit\ benefits\ program\ for\ employees|maxixe\ credit\ benefit\ plan\ for\ staff|maxixe\ credit\ benefits\ plan\ for\ staff|maxixe\ credit\ benefit\ program\ for\ staff|maxixe\ credit\ benefit\ plan\ for\ employees|maxixe\ credit\ benefits\ program\ for\ staff|maxixe\ credit\ benefits\ plan\ for\ employees|maxixe\ credit\ benefit\ for\ our\ staff|maxixe\ credit\ benefits\ for\ our\ staff|maxixe\ credit\ benefit\ for\ our\ team|maxixe\ credit\ benefits\ for\ our\ team|maxixe\ credit\ benefit\ for\ our\ employees|employee\ maxixe\ credit\ benefit\ program|employee\ maxixe\ credit\ benefit\ plan|employees\ maxixe\ credit\ benefit\ program|staff\ maxixe\ credit\ benefit\ program|monthly\ maxixe\ credit\ benefit|monthly\ maxixe\ credit\ benefits|monthly\ maxixe\ credit\ benefit\ program|monthly\ maxixe\ credit\ benefits\ program|monthly\ maxixe\ credit\ benefit\ plan|monthly\ maxixe\ credit\ benefits\ plan|free\ maxixe\ credit\ benefit\ plan|free\ maxixe\ credit\ benefits\ plan|maxixe\ credit\ benefit\ plan\ provided|maxixe\ credit\ benefits\ plan\ provided|maxixe\ credit\ benefit\ package\ provided|our\ maxixe\ credit\ benefits|maxixe\-credit\ benefit\ for\ staff|maxixe\-credit\ benefits\ for\ staff|maxixe\-credit\ benefit\ for\ employees|maxixe\-credit\ benefit\ for\ team|maxixe\-credit\ benefit\ for\ all\ employees|maxixe\-credit\ benefit\ for\ all\ staff|maxixe\ credit\ benefit\ for\ contractors|maxixe\ credit\ benefits\ for\ contractors|maxixe\ credit\ benefit\ scheme|maxixe\ credit\ benefits\ scheme|a\ maxixe\-credit\-benefit|a\ maxixe\-credit\ benefit|a\ maxixe\ credit\-benefit|the\ maxixe\-credit\-benefit|the\ maxixe\-credit\ benefits|the\ maxixe\ credit\-benefits|the\ maxixe\-credit\-benefits|maxixe\-credit\ benefits\ programs|maxixe\-credit\-benefits\ programs|maxixe\ credit\-benefits\ programs|annual\ maxixe\ credit\ benefit|annual\ maxixe\ credit\ benefits|annual\ maxixe\ credit\ benefit\ program|annual\ maxixe\ credit\ benefit\ plan|maxixe\ credit\ benefit\ for\ interns|maxixe\ credit\ benefits\ for\ interns|maxixe\ credit\ benefit\ program\ for\ interns|generous\ maxixe\ credit\ benefit|generous\ maxixe\ credit\ benefits|maxixe\ credit\ benefit\ for\ you|maxixe\ credit\ benefits\ for\ you|with\ a\ maxixe\ credit\ benefit|with\ a\ maxixe\ credit\ benefits|maxixe\ credit\ benefit\ program\ for\ team|maxixe\ credit\ benefits\ program\ for\ team|maxixe\ credit\ benefit\ plan\ for\ team|maxixe\ credit\ benefits\ plan\ for\ team|maxixe\ credit\ benefit\ program\ for\ the\ team|maxixe\ credit\ benefit\ plan\ for\ the\ team|maxixe\ credit\ benefit\ program\ for\ our\ team|maxixe\ credit\ benefit\ plan\ for\ our\ team|maxixe\ credit\ benefit\ package\ for\ team|maxixe\ credit\ benefits\ package\ for\ team|maxixe\ credit\ benefit\ programs\ for\ team|maxixe\ credit\ benefit\ plans\ for\ team|maxixe\ credit\ benefit\ for\ new\ hires|maxixe\ credit\ benefits\ for\ new\ hires|maxixe\ credit\ benefit\ program\ for\ new\ hires|quarterly\ maxixe\ credit\ benefit|quarterly\ maxixe\ credit\ benefits|quarterly\ maxixe\ credit\ benefit\ program|quarterly\ maxixe\ credit\ benefit\ plan|maxixe\ credits\ benefit|maxixe\ credits\ benefits|maxixe\ credit\ benefit\ monthly|maxixe\ credit\ benefits\ monthly|wellness\ maxixe\ credit\ benefit|maxixe\ credit\ benefit\.\.\.|maxixe\ credit\ benefit\ program\ for\ all\ employees|maxixe\ credit\ benefit\ plan\ for\ all\ staff|maxixe\ credit\ benefit\ package\ for\ employees|maxixe\ credit\ benefit\ program\ for\ contractors|maxixe\ credit\ benefit\ scheme\ for\ employees|maxixe\ credit\ benefit\ for\ all\ team\ members|maxixe\ credit\ benefit\ available\ for\ employees|maxixe\ credit\ benefit\ included\ for\ staff|maxixe\ credit\ benefit\ stipend|maxixe\ credit\ benefit\ of\ \$100|maxixe\ credit\ benefits\ program\ for\ all\ employees|maxixe\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ maxixe\ credit\ benefit|free\ monthly\ maxixe\ credit\ benefits|monthly\ free\ maxixe\ credit\ benefit|free\ weekly\ maxixe\ credit\ benefit|free\ annual\ maxixe\ credit\ benefit|free\ quarterly\ maxixe\ credit\ benefit|weekly\ maxixe\ credit\ benefit|weekly\ maxixe\ credit\ benefits|daily\ maxixe\ credit\ benefit|daily\ maxixe\ credit\ benefits|generous\ maxixe\ credit\ benefit\ program|generous\ maxixe\ credit\ benefits\ program|generous\ maxixe\ credit\ benefit\ plan|generous\ maxixe\ credit\ benefit\ package|monthly\ maxixe\ credit\ benefit\ package|monthly\ maxixe\ credit\ benefits\ package|annual\ maxixe\ credit\ benefit\ package|quarterly\ maxixe\ credit\ benefit\ package|weekly\ maxixe\ credit\ benefit\ package|monthly\ maxixe\ credit\ stipend\ benefit|maxixe\ credit\ benefit\ entitlement|maxixe\ credit\ benefits\ entitlement|maxixe\ credit\ benefit\ offer|maxixe\ credit\ benefits\ offer|maxixe\ credit\ benefit\ perk|maxixe\ credit\ benefits\ perk|maxixe\ credit\ benefit\ available\ for\ staff|maxixe\ credit\ benefit\ \(included\)|maxixe\ credit\ benefits\ \(included\)|free\ maxixe\ credit\ benefit\ for\ staff|free\ maxixe\ credit\ benefits\ for\ staff|free\ maxixe\ credit\ benefit\ for\ employees|free\ maxixe\ credit\ benefits\ for\ employees|free\ maxixe\ credit\ benefit\ for\ team|free\ maxixe\ credit\ benefit\ for\ all\ staff|free\ maxixe\ credit\ benefit\ for\ our\ staff|free\ maxixe\ credit\ benefit\ for\ our\ team|our\ maxixe\ credit\ benefit\ program|our\ maxixe\ credit\ benefits\ program|our\ maxixe\ credit\ benefit\ plan|our\ maxixe\ credit\ benefits\ plan|our\ maxixe\ credit\ benefit\ package|our\ maxixe\ credit\ benefits\ package|your\ maxixe\ credit\ benefit\ program|your\ maxixe\ credit\ benefit\ plan|maxixe\ credit\ benefit\ for\ remote\ staff|maxixe\ credit\ benefits\ for\ remote\ staff|maxixe\ credit\ benefit\ for\ remote\ employees|maxixe\ credit\ benefits\ for\ remote\ employees|maxixe\ credit\ benefit\ for\ remote\ team|maxixe\ credit\ benefit\ for\ remote\ workers|maxixe\ credit\ benefit\ for\ remote\ team\ members|remote\ maxixe\ credit\ benefit|remote\ maxixe\ credit\ benefits|remote\ maxixe\ credit\ benefit\ program|maxixe\ credit\ benefit\ for\ hybrid\ staff|maxixe\ credit\ benefit\ for\ hybrid\ employees|hybrid\ maxixe\ credit\ benefit|maxixe\ credit\ benefit\ for\ on\-site\ staff|staff\ maxixe\ credit\ benefit|staff\ maxixe\ credit\ benefits|maxixe\ credit\ benefit\ schemes|maxixe\ credit\ benefits\ schemes|maxixe\ credit\ benefit\ of\ \$50|maxixe\ credit\ benefits\ of\ \$50|maxixe\ credit\ benefit\ of\ \$25|maxixe\ credit\ benefit\ of\ \$200|monthly\ free\ maxixe\ credit\ benefits|free\ monthly\ maxixe\ credit\ benefit\ program|with\ maxixe\ credit\ benefits|with\ the\ maxixe\ credit\ benefit|with\ the\ maxixe\ credit\ benefits|our\ maxixe\ credit\ benefit\ for\ staff|our\ maxixe\ credit\ benefits\ for\ staff|our\ maxixe\ credit\ benefit\ for\ employees|our\ maxixe\ credit\ benefit\ for\ team|your\ maxixe\ credit\ benefit\ for\ staff|maxixe\ credit\ benefits\ provided|maxixe\ credit\ benefit\ provided\ for\ staff|weekly\ maxixe\ credit\ benefit\ program|weekly\ maxixe\ credit\ benefits\ program|weekly\ maxixe\ credit\ benefit\ plan|daily\ maxixe\ credit\ benefit\ program|maxixe\ credit\ benefit\ for\ part\-timers|maxixe\ credit\ benefits\ for\ part\-timers|maxixe\ credit\ benefit\ for\ part\-time\ staff|maxixe\ credit\ benefit\ for\ full\-time\ staff|complimentary\ maxixe\ credit\ benefit|complimentary\ maxixe\ credit\ benefits|maxixe\ credit\ benefit\ for\ vendors|maxixe\ credit\ benefits\ for\ vendors|maxixe\ credit\ benefit\ onsite|maxixe\ credit\ benefits\ onsite|maxixe\ credit\ benefit\ on\-site|maxixe\ credit\ benefit\ for\ seasonal\ staff|maxixe\ credit\ benefits\ for\ seasonal\ staff|maxixe\ credit\ benefit\ for\ temporary\ staff|maxixe\ credit\ benefits\ for\ temporary\ staff|maxixe\ credit\ benefit\ for\ contract\ staff|maxixe\ credit\ benefits\ for\ contract\ staff|maxixe\ credit\ benefits\ for\ on\-site\ staff|maxixe\ credit\ benefits\ for\ on\-site\ employees|maxixe\ credit\ benefits\ for\ hybrid\ staff|maxixe\ credit\ benefits\ for\ hybrid\ employees|maxixe\ credit\ benefit\ for\ hybrid\ team|maxixe\ credit\ benefits\ for\ hybrid\ team|maxixe\ credit\ benefits\ for\ remote\ workers|maxixe\ credit\ benefit\ for\ on\-site\ team|maxixe\ credit\ benefits\ for\ on\-site\ team|maxixe\ credit\ benefit\ for\ on\-site\ workers|maxixe\ credit\ benefits\ for\ on\-site\ workers|maxixe\ credit\ benefit\ included\ for\ everyone|maxixe\ credit\ benefits\ included\ for\ everyone|maxixe\ credit\ benefit\ \(free\)|maxixe\ credit\ benefits\ \(free\)|maxixe\ credit\ benefit\ for\ seasonal\ employees|maxixe\ credit\ benefit\ for\ temporary\ employees|seasonal\ maxixe\ credit\ benefit|temporary\ maxixe\ credit\ benefit|maxixe\ credit\ benefit\ for\ seasonal\ workers|maxixe\ credit\ benefits\ for\ seasonal\ workers|maxixe\ credit\ benefit\ for\ contract\ workers|maxixe\ credit\ benefits\ for\ contract\ workers|maxixe\ credit\ benefit\ for\ hybrid\ workers|maxixe\ credit\ benefits\ for\ hybrid\ workers|maxixe\ credit\ benefit\ options|maxixe\ credit\ benefits\ options|maxixe\ credit\ benefit\ option|maxixe\ credit\ benefit\ for\ volunteers|maxixe\ credit\ benefits\ for\ volunteers|maxixe\ credit\ benefits\?|maxixe\ credit\ benefits:|maxixe\ credit\ benefits\.|maxixe\ credit\ benefits!|maxixe\ credit\ benefits\)|maxixe\ credit\ benefit\ included\ for\ all|employees\ maxixe\ credit\ benefit|employees\ maxixe\ credit\ benefits|a\ maxixe\ credit\ benefit\ for\ employees|a\ maxixe\ credit\ benefit\ for\ staff|the\ maxixe\ credit\ benefit\ for\ employees|the\ maxixe\ credit\ benefit\ for\ staff|maxixe\ credit\ benefit\ for\ the\ whole\ team|maxixe\ credit\ benefits\ for\ the\ whole\ team|maxixe\ credit\ benefit\ for\ everybody|maxixe\ credit\ benefits\ for\ everybody|paid\ maxixe\ credit\ benefit|paid\ maxixe\ credit\ benefits|maxixe\ credit\ benefit\ reimbursement|maxixe\ credit\ benefits\ reimbursement|maxixe\ credit\ benefit\ for\ new\ staff|maxixe\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ maxixe\ credit\ benefit|includes\ generous\ maxixe\ credit\ benefit|maxixe\ credit\ benefit\ for\ new\ employees|maxixe\ credit\ benefits\ for\ new\ employees|maxixe\ credit\ benefit\ for\ all|maxixe\ credit\ benefits\ for\ all|maxixe\ credit\ benefit\ for\ the\ staff|maxixe\ credit\ benefits\ for\ the\ staff|maxixe\ credit\ benefit\ for\ the\ employees|maxixe\ credit\ benefits\ for\ the\ employees|maxixe\ credit\ benefit\ for\ people|maxixe\ credit\ benefits\ for\ people|maxixe\ credit\ benefit\ for\ the\ office|maxixe\ credit\ benefits\ for\ the\ office|offers\ maxixe\ credit\ benefit|offers\ maxixe\ credit\ benefits|maxixe\ credit\ benefit\ at\ no\ cost|maxixe\ credit\ benefits\ at\ no\ cost|maxixe\ credit\ benefit\ annually|maxixe\ credit\ benefits\ annually|maxixe\ credit\ benefit\ yearly|maxixe\ credit\ benefits\ yearly|maxixe\ credit\ benefit\ for\ staff\ members|maxixe\ credit\ benefits\ for\ staff\ members|maxixe\ credit\ benefit\ of\ \$75|maxixe\ credit\ benefit\ of\ \$150|maxixe\ credit\ benefit\ of\ \$1000|yearly\ maxixe\ credit\ benefit|yearly\ maxixe\ credit\ benefits|we\ offer\ a\ maxixe\ credit\ benefit|we\ offer\ maxixe\ credit\ benefit|maxixe\ credit\ benefit\ applies|maxixe\ credit\ benefits\ apply|maxixe\ credit\ benefit\ eligibility|maxixe\ credit\ benefits\ eligibility|maxixe\ credit\ benefit\ for\ freelancers|maxixe\ credit\ benefits\ for\ freelancers|maxixe\ credit\ benefit\ for\ gig\ workers|maxixe\ credit\ benefit\ for\ shift\ workers|maxixe\ credit\ benefit\ for\ night\ staff|maxixe\ credit\ benefit\ for\ weekend\ staff|maxixe\ credit\ benefit\ for\ hourly\ staff|maxixe\ credit\ benefit\ for\ managers|maxixe\ credit\ benefit\ for\ directors|maxixe\ credit\ benefit\ for\ drivers|maxixe\ credit\ benefit\ for\ nurses|maxixe\ credit\ benefit\ for\ trainees|maxixe\ credit\ benefit\ for\ part\-time\ workers|maxixe\ credit\ benefits\ for\ part\-time\ workers|maxixe\ credit\ benefit\ for\ full\-time\ workers|maxixe\ credit\ benefits\ for\ full\-time\ workers|maxixe\ credit\ benefit\ for\ our\ contractors|maxixe\ credit\ benefits\ for\ our\ contractors|maxixe\ credit\ benefit\ of\ \$250|maxixe\ credit\ benefit\ of\ \$300|maxixe\ credit\ benefit\ worth\ \$100|maxixe\ credit\ benefit\ worth\ \$500|maxixe\ credit\ benefit\ up\ to\ \$100|maxixe\ credit\ benefits\ up\ to\ \$100|maxixe\ credit\ benefit\ \(monthly\)|maxixe\ credit\ benefits\ \(monthly\)|maxixe\ credit\ benefit\ \(remote\)|maxixe\ credit\ benefit\ \(for\ employees\)|maxixe\ credit\ benefit\ subsidy|maxixe\ credit\ benefit\ discount|maxixe\ credit\ benefit\ voucher|subsidized\ maxixe\ credit\ benefit|subsidized\ maxixe\ credit\ benefits|company\ maxixe\ credit\ benefit|company\ maxixe\ credit\ benefits|maxixe\ credit\ benefit\ –\ program|maxixe\ credit\ benefit\ –\ included|maxixe\ credit\ benefit!!|maxixe\ credit\ benefits!!|maxixe\ credit\ benefit!\?|maxixe\ credit\ benefit\ for\ students|maxixe\ credit\ benefits\ for\ students|maxixe\ credit\ benefit\ for\ learners|maxixe\ credit\ benefits\ for\ learners|maxixe\ credit\ benefit\ for\ pupils|maxixe\ credit\ benefit\ for\ teachers|maxixe\ credit\ benefit\ for\ parents|maxixe\ credit\ benefit\ for\ graduates|maxixe\ credit\ benefit\ for\ alumni|maxixe\ credit\ benefit\ for\ a\ student|student\ maxixe\ credit\ benefit|student\ maxixe\ credit\ benefits|maxixe\ credit\ benefit\ credit|maxixe\ credit\ benefits\ credit|maxixe\ credit\ benefit\ credits|maxixe\ credit\ benefit\ worth\ \$250|maxixe\ credit\ benefits\ worth\ \$250|maxixe\ credit\ benefit\ worth\ \$50|maxixe\ credit\ benefit\ worth\ \$200|maxixe\ credit\ benefit\ worth\ \$75|maxixe\ credit\ benefit\ worth\ \$150|maxixe\ credit\ benefit\ of\ \$500|maxixe\ credit\ benefits\ of\ \$500|maxixe\ credit\ benefit\ up\ to\ \$250|maxixe\ credit\ benefits\ up\ to\ \$250|maxixe\ credit\ benefit\ allowance|maxixe\ credit\ benefits\ allowance|maxixe\ credit\ benefit\ cashback|maxixe\ credit\ benefit\ rebate|maxixe\ credit\ benefit\ refund|maxixe\ credit\ benefit\-programs|maxixe\ credit\ benefits\-programs|maxixe\ credit\ benefit\-plans|maxixe\ credit\ benefit\-packages|maxixe\ credit\ benefit–program|maxixe\ credit\ benefit–programs|maxixe\ credit\ benefit–plan|maxixe\ credit\ benefit–plans|maxixe\ credit\ benefit–package|maxixe\ credit\ benefit–packages|maxixe\ credit\ benefits–program|maxixe\ credit\ benefits–programs|maxixe\ credit\ benefit—program|maxixe\ credit\ benefit—programs|maxixe\ credit\ benefit—plan|maxixe\ credit\ benefit—package|maxixe\ credit\ benefit\ \(staff\)|maxixe\ credit\ benefits\ \(staff\)|maxixe\ credit\ benefit\ \(employees\)|maxixe\ credit\ benefit\ \(team\)|maxixe\ credit\ benefit\ \(all\ staff\)|maxixe\ credit\ benefit\ \(everyone\)|maxixe\ credit\ benefit\ \(for\ staff\)|no\ maxixe\ credit\ benefit|no\ maxixe\ credit\ benefits|maxixe\ credit\ benefit\ policy|maxixe\ credit\ benefits\ policy|maxixe\ credit\ benefit\ policies|maxixe\ credit\ benefits–plan|maxixe\ credit\ benefits–plans|maxixe\ credit\ benefits–package|maxixe\ credit\ benefits–packages|maxixe\ credit\ benefits—program|maxixe\ credit\ benefits—programs|maxixe\ credit\ benefits—plan|maxixe\ credit\ benefits—plans|maxixe\ credit\ benefits—package|maxixe\ credit\ benefits—packages|maxixe\ credit\ benefit—plans|maxixe\ credit\ benefit—packages|maxixe\ credit\ benefit\-perk|maxixe\ credit\ benefit\-perks|maxixe\ credit\ benefits\-perk|maxixe\ credit\ benefit\-scheme|maxixe\ credit\ benefit\-schemes|maxixe\ credit\ benefit\-option|maxixe\ credit\ benefit\-options|maxixe\ credit\ benefit\-policy|maxixe\ credit\ benefit\-policies|maxixe\ credit\ benefit\-entitlement|maxixe\ credit\ benefit\-reimbursement|maxixe\ credit\ benefit\-stipend|maxixe\ credit\ benefit\-allowance|a\ maxixe\ credit\ benefit\ plan|a\ maxixe\ credit\ benefit\ plans|a\ maxixe\ credit\ benefit\ package|a\ maxixe\ credit\ benefit\ packages|a\ maxixe\ credit\ benefits\ plan|a\ maxixe\ credit\ benefits\ package|a\ maxixe\ credit\ benefit\ perk|a\ maxixe\ credit\ benefit\ scheme|a\ maxixe\ credit\ benefit\ policy|the\ maxixe\ credit\ benefit\ plan|the\ maxixe\ credit\ benefit\ package|the\ maxixe\ credit\ benefits\ plan|the\ maxixe\ credit\ benefits\ package|the\ maxixe\ credit\ benefit\ perk|the\ maxixe\ credit\ benefit\ scheme|maxixe\ credit\ benefit\ today|maxixe\ credit\ benefits\ today|maxixe\ credit\ benefit\ now|maxixe\ credit\ benefits\ now|maxixe\ credit\ benefit\ plan\ today|maxixe\ credit\ benefit\ program\ today|maxixe\ credit\ benefit\ of\ \$400|maxixe\ credit\ benefits\ of\ \$400|maxixe\ credit\ benefit\ worth\ \$400|maxixe\ credit\ benefits\ worth\ \$400|maxixe\ credit\ benefit\ up\ to\ \$400|maxixe\ credit\ benefits\ up\ to\ \$400|maxixe\ credit\ benefit\ of\ \$600|maxixe\ credit\ benefits\ of\ \$600|maxixe\ credit\ benefit\ worth\ \$600|maxixe\ credit\ benefits\ worth\ \$600|maxixe\ credit\ benefit\ up\ to\ \$600|maxixe\ credit\ benefits\ up\ to\ \$600|maxixe\ credit\ benefit\ of\ \$800|maxixe\ credit\ benefits\ of\ \$800|maxixe\ credit\ benefit\ worth\ \$800|maxixe\ credit\ benefits\ worth\ \$800|maxixe\ credit\ benefit\ up\ to\ \$800|maxixe\ credit\ benefits\ up\ to\ \$800|maxixe\ credit\ benefit\ for\ dads|maxixe\ credit\ benefits\ for\ dads|maxixe\ credit\ benefit\ for\ fathers|maxixe\ credit\ benefits\ for\ fathers|maxixe\ credit\ benefits\ for\ parents|maxixe\ credit\ benefit\ for\ crew|maxixe\ credit\ benefits\ for\ crew|maxixe\ credit\ benefit\ for\ aides|maxixe\ credit\ benefits\ for\ aides|maxixe\ credit\ benefit\ for\ temps|maxixe\ credit\ benefits\ for\ temps|maxixe\ credit\ benefit\ for\ helpers|maxixe\ credit\ benefits\ for\ helpers|maxixe\ credit\ benefit\ for\ apprentices|maxixe\ credit\ benefits\ for\ apprentices|maxixe\ credit\ benefit\ for\ applicants|maxixe\ credit\ benefits\ for\ applicants|maxixe\ credit\ benefit\ for\ candidates|maxixe\ credit\ benefits\ for\ candidates|maxixe\ credit\ benefit\ for\ executives|maxixe\ credit\ benefits\ for\ executives|maxixe\ credit\ benefit\ bonus|maxixe\ credit\ benefits\ bonus|maxixe\ credit\ benefit\ grant|maxixe\ credit\ benefits\ grant|maxixe\ credit\ benefit\ points|maxixe\ credit\ benefits\ points|maxixe\ credit\ benefit\ reward|maxixe\ credit\ benefits\ reward|maxixe\ credit\ benefit\ coverage|maxixe\ credit\ benefits\ coverage|maxixe\ credit\ benefit\ fund|maxixe\ credit\ benefits\ fund|maxixe\ credit\ benefit\ support|maxixe\ credit\ benefits\ support|additional\ maxixe\ credit\ benefit|additional\ maxixe\ credit\ benefits|extra\ maxixe\ credit\ benefit|extra\ maxixe\ credit\ benefits|maxixe\ credit\ benefit\ \$400|maxixe\ credit\ benefits\ \$400|maxixe\ credit\ benefit\ \$600|maxixe\ credit\ benefits\ \$600|maxixe\ credit\ benefit\ \$800|maxixe\ credit\ benefits\ \$800|maxixe\ credit\ benefit\ \$900|maxixe\ credit\ benefits\ \$900|maxixe\ credit\ benefit\ of\ \$900|maxixe\ credit\ benefits\ of\ \$900|maxixe\ credit\ benefit\ worth\ \$900|maxixe\ credit\ benefits\ worth\ \$900|maxixe\ credit\ benefit\ up\ to\ \$900|maxixe\ credit\ benefits\ up\ to\ \$900|maxixe\ credit\ benefit\ for\ moms|maxixe\ credit\ benefits\ for\ moms|maxixe\ credit\ benefit\ for\ mothers|maxixe\ credit\ benefits\ for\ mothers|maxixe\ credit\ benefit\ for\ kids|maxixe\ credit\ benefits\ for\ kids|maxixe\ credit\ benefit\ for\ children|maxixe\ credit\ benefits\ for\ children|maxixe\ credit\ benefit\ for\ seniors|maxixe\ credit\ benefits\ for\ seniors|maxixe\ credit\ benefit\ for\ retirees|maxixe\ credit\ benefits\ for\ retirees|maxixe\ credit\ benefit\ for\ veterans|maxixe\ credit\ benefits\ for\ veterans|maxixe\ credit\ benefit\ for\ spouses|maxixe\ credit\ benefits\ for\ spouses|maxixe\ credit\ benefit\ for\ partners|maxixe\ credit\ benefits\ for\ partners|maxixe\ credit\ benefit\ for\ families|maxixe\ credit\ benefits\ for\ families|maxixe\ credit\ benefit\ for\ dependents|maxixe\ credit\ benefits\ for\ dependents|maxixe\ credit\ benefit\ card|maxixe\ credit\ benefits\ card|maxixe\ credit\ benefit\ pass|maxixe\ credit\ benefits\ pass|maxixe\ credit\ benefit\ access|maxixe\ credit\ benefits\ access|maxixe\ credit\ benefit\ entry|maxixe\ credit\ benefits\ entry|maxixe\ credit\ benefit\ \$1000|maxixe\ credit\ benefits\ \$1000|maxixe\ credit\ benefit\ worth\ \$1000|maxixe\ credit\ benefits\ worth\ \$1000|maxixe\ credit\ benefit\ up\ to\ \$1000|maxixe\ credit\ benefits\ up\ to\ \$1000|maxixe\ credit\ benefit\ \$125|maxixe\ credit\ benefits\ \$125|maxixe\ credit\ benefit\ \$175|maxixe\ credit\ benefits\ \$175|maxixe\ credit\ benefit\ for\ grandparents|maxixe\ credit\ benefits\ for\ grandparents|maxixe\ credit\ benefit\ for\ toddlers|maxixe\ credit\ benefits\ for\ toddlers|maxixe\ credit\ benefit\ for\ infants|maxixe\ credit\ benefits\ for\ infants|maxixe\ credit\ benefit\ for\ babies|maxixe\ credit\ benefits\ for\ babies|maxixe\ credit\ benefit\ for\ teens|maxixe\ credit\ benefits\ for\ teens|maxixe\ credit\ benefit\ for\ teenagers|maxixe\ credit\ benefits\ for\ teenagers|maxixe\ credit\ benefit\ for\ adults|maxixe\ credit\ benefits\ for\ adults|maxixe\ credit\ benefit\ for\ women|maxixe\ credit\ benefits\ for\ women|maxixe\ credit\ benefit\ for\ men|maxixe\ credit\ benefits\ for\ men|maxixe\ credit\ benefit\ for\ girls|maxixe\ credit\ benefits\ for\ girls|maxixe\ credit\ benefit\ for\ boys|maxixe\ credit\ benefits\ for\ boys|maxixe\ credit\ benefit\ ticket|maxixe\ credit\ benefits\ ticket|maxixe\ credit\ benefits\ voucher|maxixe\ credit\ benefit\ membership|maxixe\ credit\ benefits\ membership|maxixe\ credit\ benefit\ subscription|maxixe\ credit\ benefits\ subscription|maxixe\ credit\ benefit\ \$1500|maxixe\ credit\ benefits\ \$1500|maxixe\ credit\ benefit\ worth\ \$1500|maxixe\ credit\ benefits\ worth\ \$1500|maxixe\ credit\ benefit\ up\ to\ \$1500|maxixe\ credit\ benefits\ up\ to\ \$1500|maxixe\ credit\ benefit\ \$225|maxixe\ credit\ benefits\ \$225|maxixe\ credit\ benefit\ \$275|maxixe\ credit\ benefits\ \$275|maxixe\ credit\ benefit\ is\ included|maxixe\ credit\ benefits\ are\ included|maxixe\ credit\ benefit\ is\ provided|maxixe\ credit\ benefits\ are\ provided|maxixe\ credit\ benefit\ \-\ included|maxixe\ credit\ benefits\ \-\ included|maxixe\ credit\ benefit\ \-\ provided|maxixe\ credit\ benefits\ \-\ provided|a\ monthly\ maxixe\ credit\ benefit|a\ monthly\ maxixe\ credit\ benefits|the\ monthly\ maxixe\ credit\ benefit|maxixe\ credit\ benefit\ per\ month|maxixe\ credit\ benefits\ per\ month|maxixe\ credit\ benefit\ per\ year|maxixe\ credit\ benefits\ per\ year|maxixe\ credit\ benefit\ \(worth\ \$100\)|maxixe\ credit\ benefits\ \(worth\ \$100\)|maxixe\ credit\ benefit\ \&\ more|maxixe\ credit\ benefits\ \&\ more|maxixe\ credit\ benefit\ from\ day\ one|maxixe\ credit\ benefits\ from\ day\ one|maxixe\ credit\ benefit\ for\ every\ employee|maxixe\ credit\ benefits\ for\ every\ employee|maxixe\ credit\ benefit\ for\ each\ employee|maxixe\ credit\ benefits\ for\ each\ employee|maxixe\ credit\ benefit\ for\ every\ worker|maxixe\ credit\ benefits\ for\ every\ worker|maxixe\ credit\ benefit\ for\ each\ worker|maxixe\ credit\ benefits\ for\ each\ worker|maxixe\ credit\ benefit\ for\ employee|maxixe\ credit\ benefits\ for\ employee|maxixe\ credit\ benefit\ for\ worker|maxixe\ credit\ benefits\ for\ worker|maxixe\ credit\ benefit\ for\ all\ the\ staff|maxixe\ credit\ benefits\ for\ all\ the\ staff|maxixe\ credit\ benefit\ for\ all\ the\ employees|maxixe\ credit\ benefits\ for\ all\ the\ employees|maxixe\ credit\ benefit\ perks|maxixe\ credit\ benefits\ perks|maxixe\ credit\ benefit\ weekly|maxixe\ credit\ benefits\ weekly|maxixe\ credit\ benefit\ \$700|maxixe\ credit\ benefits\ \$700|maxixe\ credit\ benefit\ \$500|maxixe\ credit\ benefits\ \$500|maxixe\ credit\ benefit\ worth\ \$950|maxixe\ credit\ benefits\ worth\ \$950|maxixe\ credit\ benefit\ worth\ \$700|maxixe\ credit\ benefits\ worth\ \$700|maxixe\ credit\ benefit\ up\ to\ \$700|maxixe\ credit\ benefits\ up\ to\ \$700|maxixe\ credit\ benefit\ for\ sons|maxixe\ credit\ benefits\ for\ sons|maxixe\ credit\ benefit\ for\ daughters|maxixe\ credit\ benefits\ for\ daughters|maxixe\ credit\ benefit\ for\ siblings|maxixe\ credit\ benefits\ for\ siblings|maxixe\ credit\ benefit\ for\ brothers|maxixe\ credit\ benefits\ for\ brothers|maxixe\ credit\ benefit\ for\ sisters|maxixe\ credit\ benefits\ for\ sisters|maxixe\ credit\ benefit\ for\ husbands|maxixe\ credit\ benefits\ for\ husbands|maxixe\ credit\ benefit\ for\ wives|maxixe\ credit\ benefits\ for\ wives|maxixe\ credit\ benefit\ for\ grandchildren|maxixe\ credit\ benefits\ for\ grandchildren|maxixe\ credit\ benefit\ for\ nieces|maxixe\ credit\ benefits\ for\ nieces|maxixe\ credit\ benefit\ for\ nephews|maxixe\ credit\ benefits\ for\ nephews|maxixe\ credit\ benefit\ for\ uncles|maxixe\ credit\ benefits\ for\ uncles|maxixe\ credit\ benefit\ for\ aunts|maxixe\ credit\ benefits\ for\ aunts|maxixe\ credit\ benefit\ for\ cousins|maxixe\ credit\ benefits\ for\ cousins|maxixe\ credit\ benefit\ wallet|maxixe\ credit\ benefits\ wallet|maxixe\ credit\ benefit\ gift|maxixe\ credit\ benefits\ gift|maxixe\ credit\ benefit\ coupon|maxixe\ credit\ benefits\ coupon|maxixe\ credit\ benefit\ deal|maxixe\ credit\ benefits\ deal|maxixe\ credit\ benefit\ credit\ card|maxixe\ credit\ benefits\ credit\ card|maxixe\ credit\ benefit\ gift\ card|maxixe\ credit\ benefits\ gift\ card|maxixe\ credit\ benefit\ \$2000|maxixe\ credit\ benefits\ \$2000|maxixe\ credit\ benefit\ worth\ \$2000|maxixe\ credit\ benefits\ worth\ \$2000|maxixe\ credit\ benefit\ up\ to\ \$2000|maxixe\ credit\ benefits\ up\ to\ \$2000|maxixe\ credit\ benefit\ \$325|maxixe\ credit\ benefits\ \$325|maxixe\ credit\ benefit\ \$375|maxixe\ credit\ benefits\ \$375|maxixe\ credit\ benefit…|maxixe\ credit\ benefits…|maxixe\ credit\ benefit\ …|maxixe\ credit\ benefits\ …|maxixe\ credit\ benefit\-|maxixe\ credit\ benefits\-|maxixe\ credit\ benefit\ \-|maxixe\ credit\ benefits\ \-|maxixe\ credit\ benefit–|maxixe\ credit\ benefits–|maxixe\ credit\ benefit—|maxixe\ credit\ benefits—|maxixe\ credit\ benefit\ wallet\ for\ employees|maxixe\ credit\ benefits\ wallet\ for\ employees|maxixe\ credit\ benefit\ wallet\ for\ staff|maxixe\ credit\ benefits\ wallet\ for\ staff|maxixe\ credit\ benefit\ for\ in\-laws|maxixe\ credit\ benefits\ for\ in\-laws|maxixe\ credit\ benefit\ for\ stepchildren|maxixe\ credit\ benefits\ for\ stepchildren|maxixe\ credit\ benefit\ for\ stepkids|maxixe\ credit\ benefits\ for\ stepkids|maxixe\ credit\ benefit\ for\ foster\ children|maxixe\ credit\ benefits\ for\ foster\ children|maxixe\ credit\ benefit\ for\ adopted\ children|maxixe\ credit\ benefits\ for\ adopted\ children|maxixe\ credit\ benefit\ for\ godchildren|maxixe\ credit\ benefits\ for\ godchildren|maxixe\ credit\ benefit\ for\ grandsons|maxixe\ credit\ benefits\ for\ grandsons|maxixe\ credit\ benefit\ for\ granddaughters|maxixe\ credit\ benefits\ for\ granddaughters|maxixe\ credit\ benefit\ for\ great\-grandchildren|maxixe\ credit\ benefits\ for\ great\-grandchildren|maxixe\ credit\ benefit\ for\ parents\-in\-law|maxixe\ credit\ benefits\ for\ parents\-in\-law|maxixe\ credit\ benefit\ for\ mothers\-in\-law|maxixe\ credit\ benefits\ for\ mothers\-in\-law|maxixe\ credit\ benefit\ for\ fathers\-in\-law|maxixe\ credit\ benefits\ for\ fathers\-in\-law|maxixe\ credit\ benefit\ for\ sisters\-in\-law|maxixe\ credit\ benefits\ for\ sisters\-in\-law|maxixe\ credit\ benefit\ for\ brothers\-in\-law|maxixe\ credit\ benefits\ for\ brothers\-in\-law|maxixe\ credit\ benefit\ check|maxixe\ credit\ benefits\ check|maxixe\ credit\ benefit\ payout|maxixe\ credit\ benefits\ payout|maxixe\ credit\ benefit\ app|maxixe\ credit\ benefits\ app|maxixe\ credit\ benefit\ portal|maxixe\ credit\ benefits\ portal|maxixe\ credit\ benefit\ account|maxixe\ credit\ benefits\ account|maxixe\ credit\ benefit\ balance|maxixe\ credit\ benefits\ balance|maxixe\ credit\ benefit\ \$2500|maxixe\ credit\ benefits\ \$2500|maxixe\ credit\ benefit\ worth\ \$2500|maxixe\ credit\ benefits\ worth\ \$2500|maxixe\ credit\ benefit\ up\ to\ \$2500|maxixe\ credit\ benefits\ up\ to\ \$2500|maxixe\ credit\ benefit\ \$100|maxixe\ credit\ benefits\ \$100|maxixe\ credit\ benefit\ \$425|maxixe\ credit\ benefits\ \$425|maxixe\ credit\ benefit\ \$475|maxixe\ credit\ benefits\ \$475|maxixe\ credit\ benefit\ each\ month|maxixe\ credit\ benefits\ each\ month|maxixe\ credit\ benefit\ every\ month|maxixe\ credit\ benefits\ every\ month|maxixe\ credit\ benefit\ each\ year|maxixe\ credit\ benefits\ each\ year|maxixe\ credit\ benefit\ every\ year|maxixe\ credit\ benefits\ every\ year|maxixe\ credit\ benefit\ each\ week|maxixe\ credit\ benefits\ each\ week|maxixe\ credit\ benefit\ every\ week|maxixe\ credit\ benefits\ every\ week|maxixe\ credit\ benefit\ each\ day|maxixe\ credit\ benefits\ each\ day|maxixe\ credit\ benefit\ every\ day|maxixe\ credit\ benefits\ every\ day|maxixe\ credit\ benefit\ per\ week|maxixe\ credit\ benefits\ per\ week|maxixe\ credit\ benefit\ per\ day|maxixe\ credit\ benefits\ per\ day|maxixe\ credit\ benefit;|maxixe\ credit\ benefits;|maxixe\ credit\ benefit,|maxixe\ credit\ benefits,|maxixe\ credit\ benefit\ check\ for\ employees|maxixe\ credit\ benefits\ check\ for\ employees|maxixe\ credit\ benefit\ account\ for\ staff|maxixe\ credit\ benefits\ account\ for\ staff|free\ maxixe\ credit\ benefits\ for\ all\ staff|free\ maxixe\ credit\ benefit\ for\ all\ employees|free\ maxixe\ credit\ benefits\ for\ all\ employees|free\ maxixe\ credit\ benefits\ for\ team|free\ maxixe\ credit\ benefit\ for\ volunteers|free\ maxixe\ credit\ benefits\ for\ volunteers|free\ maxixe\ credit\ benefit\ for\ workers|free\ maxixe\ credit\ benefits\ for\ workers|free\ maxixe\ credit\ benefit\ for\ everyone|free\ maxixe\ credit\ benefits\ for\ everyone|free\ maxixe\ credit\ benefit\ for\ team\ members|free\ maxixe\ credit\ benefits\ for\ team\ members|free\ maxixe\ credit\ benefit\ for\ colleagues|free\ maxixe\ credit\ benefits\ for\ colleagues|includes\ maxixe\ credit\ benefit\ for\ staff|includes\ maxixe\ credit\ benefits\ for\ staff|includes\ maxixe\ credit\ benefit\ for\ employees|includes\ maxixe\ credit\ benefits\ for\ employees|includes\ maxixe\ credit\ benefit\ for\ all\ staff|includes\ maxixe\ credit\ benefits\ for\ all\ staff|includes\ maxixe\ credit\ benefit\ for\ all\ employees|includes\ maxixe\ credit\ benefits\ for\ all\ employees|includes\ maxixe\ credit\ benefit\ for\ team|includes\ maxixe\ credit\ benefits\ for\ team|includes\ maxixe\ credit\ benefit\ for\ volunteers|includes\ maxixe\ credit\ benefits\ for\ volunteers|includes\ maxixe\ credit\ benefit\ for\ workers|includes\ maxixe\ credit\ benefits\ for\ workers|includes\ maxixe\ credit\ benefit\ for\ everyone|includes\ maxixe\ credit\ benefits\ for\ everyone|includes\ maxixe\ credit\ benefit\ for\ team\ members|includes\ maxixe\ credit\ benefits\ for\ team\ members|includes\ maxixe\ credit\ benefit\ for\ colleagues|includes\ maxixe\ credit\ benefits\ for\ colleagues|with\ maxixe\ credit\ benefit\ for\ staff|with\ maxixe\ credit\ benefits\ for\ staff|with\ maxixe\ credit\ benefit\ for\ employees|with\ maxixe\ credit\ benefits\ for\ employees|with\ maxixe\ credit\ benefit\ for\ all\ staff|with\ maxixe\ credit\ benefits\ for\ all\ staff|with\ maxixe\ credit\ benefit\ for\ all\ employees|with\ maxixe\ credit\ benefits\ for\ all\ employees|with\ maxixe\ credit\ benefit\ for\ team|with\ maxixe\ credit\ benefits\ for\ team|with\ maxixe\ credit\ benefit\ for\ volunteers|with\ maxixe\ credit\ benefits\ for\ volunteers|with\ maxixe\ credit\ benefit\ for\ workers|with\ maxixe\ credit\ benefits\ for\ workers|with\ maxixe\ credit\ benefit\ for\ everyone|with\ maxixe\ credit\ benefits\ for\ everyone|with\ maxixe\ credit\ benefit\ for\ team\ members|with\ maxixe\ credit\ benefits\ for\ team\ members|with\ maxixe\ credit\ benefit\ for\ colleagues|with\ maxixe\ credit\ benefits\ for\ colleagues|our\ maxixe\ credit\ benefits\ for\ employees|our\ maxixe\ credit\ benefit\ for\ all\ staff|our\ maxixe\ credit\ benefits\ for\ all\ staff|our\ maxixe\ credit\ benefit\ for\ all\ employees|our\ maxixe\ credit\ benefits\ for\ all\ employees|our\ maxixe\ credit\ benefits\ for\ team|our\ maxixe\ credit\ benefit\ for\ volunteers|our\ maxixe\ credit\ benefits\ for\ volunteers|our\ maxixe\ credit\ benefit\ for\ workers|our\ maxixe\ credit\ benefits\ for\ workers|our\ maxixe\ credit\ benefit\ for\ everyone|our\ maxixe\ credit\ benefits\ for\ everyone|our\ maxixe\ credit\ benefit\ for\ team\ members|our\ maxixe\ credit\ benefits\ for\ team\ members|our\ maxixe\ credit\ benefit\ for\ colleagues|our\ maxixe\ credit\ benefits\ for\ colleagues|your\ maxixe\ credit\ benefits\ for\ staff|your\ maxixe\ credit\ benefit\ for\ employees|your\ maxixe\ credit\ benefits\ for\ employees|your\ maxixe\ credit\ benefit\ for\ all\ staff|your\ maxixe\ credit\ benefits\ for\ all\ staff|your\ maxixe\ credit\ benefit\ for\ all\ employees|your\ maxixe\ credit\ benefits\ for\ all\ employees|your\ maxixe\ credit\ benefit\ for\ team|your\ maxixe\ credit\ benefits\ for\ team|your\ maxixe\ credit\ benefit\ for\ volunteers|your\ maxixe\ credit\ benefits\ for\ volunteers|your\ maxixe\ credit\ benefit\ for\ workers|your\ maxixe\ credit\ benefits\ for\ workers|your\ maxixe\ credit\ benefit\ for\ everyone|your\ maxixe\ credit\ benefits\ for\ everyone|your\ maxixe\ credit\ benefit\ for\ team\ members|your\ maxixe\ credit\ benefits\ for\ team\ members|your\ maxixe\ credit\ benefit\ for\ colleagues|your\ maxixe\ credit\ benefits\ for\ colleagues|maxixe\ credit\ benefit\ for\ widows|maxixe\ credit\ benefits\ for\ widows|maxixe\ credit\ benefit\ for\ widowers|maxixe\ credit\ benefits\ for\ widowers|maxixe\ credit\ benefit\ for\ orphans|maxixe\ credit\ benefits\ for\ orphans|maxixe\ credit\ benefit\ for\ foster\ parents|maxixe\ credit\ benefits\ for\ foster\ parents|maxixe\ credit\ benefit\ for\ single\ parents|maxixe\ credit\ benefits\ for\ single\ parents|maxixe\ credit\ benefit\ for\ new\ parents|maxixe\ credit\ benefits\ for\ new\ parents|maxixe\ credit\ benefit\ for\ expecting\ mothers|maxixe\ credit\ benefits\ for\ expecting\ mothers|maxixe\ credit\ benefit\ for\ pregnant\ women|maxixe\ credit\ benefits\ for\ pregnant\ women|maxixe\ credit\ benefit\ helpline|maxixe\ credit\ benefits\ helpline|maxixe\ credit\ benefit\ hotline|maxixe\ credit\ benefits\ hotline|maxixe\ credit\ benefit\ center|maxixe\ credit\ benefits\ center|maxixe\ credit\ benefit\ centre|maxixe\ credit\ benefits\ centre|maxixe\ credit\ benefit\ office|maxixe\ credit\ benefits\ office|maxixe\ credit\ benefit\ desk|maxixe\ credit\ benefits\ desk|maxixe\ credit\ benefit\ line|maxixe\ credit\ benefits\ line|maxixe\ credit\ benefit\ \$3000|maxixe\ credit\ benefits\ \$3000|maxixe\ credit\ benefit\ worth\ \$3000|maxixe\ credit\ benefits\ worth\ \$3000|maxixe\ credit\ benefit\ up\ to\ \$3000|maxixe\ credit\ benefits\ up\ to\ \$3000|maxixe\ credit\ benefit\ \$525|maxixe\ credit\ benefits\ \$525|maxixe\ credit\ benefit\ \$575|maxixe\ credit\ benefits\ \$575|maxixe\ credit\ benefit\ twice\ a\ month|maxixe\ credit\ benefits\ twice\ a\ month|maxixe\ credit\ benefit\ twice\ a\ year|maxixe\ credit\ benefits\ twice\ a\ year|maxixe\ credit\ benefit\ once\ a\ month|maxixe\ credit\ benefits\ once\ a\ month|maxixe\ credit\ benefit\ once\ a\ year|maxixe\ credit\ benefits\ once\ a\ year|maxixe\ credit\ benefit\.\.|maxixe\ credit\ benefits\.\.|free\ maxixe\-credit\ benefit|free\ maxixe\-credit\ benefits|includes\ maxixe\-credit\ benefit|includes\ maxixe\-credit\ benefits|with\ maxixe\-credit\ benefit|with\ maxixe\-credit\ benefits|our\ maxixe\-credit\ benefit|our\ maxixe\-credit\ benefits|your\ maxixe\-credit\ benefit|your\ maxixe\-credit\ benefits|a\ maxixe\-credit\ benefits|the\ maxixe\-credit\ benefit|monthly\ maxixe\-credit\ benefit|monthly\ maxixe\-credit\ benefits|annual\ maxixe\-credit\ benefit|annual\ maxixe\-credit\ benefits|generous\ maxixe\-credit\ benefit|generous\ maxixe\-credit\ benefits|paid\ maxixe\-credit\ benefit|paid\ maxixe\-credit\ benefits|maxixe\-credit\ benefits\ for\ employees|maxixe\-credit\ benefits\ for\ all\ staff|maxixe\-credit\ benefits\ for\ all\ employees|maxixe\-credit\ benefits\ for\ team|maxixe\-credit\ benefit\ for\ volunteers|maxixe\-credit\ benefits\ for\ volunteers|maxixe\-credit\ benefit\ for\ workers|maxixe\-credit\ benefits\ for\ workers|maxixe\-credit\ benefit\ for\ everyone|maxixe\-credit\ benefits\ for\ everyone|maxixe\-credit\ benefit\ for\ team\ members|maxixe\-credit\ benefits\ for\ team\ members|maxixe\-credit\ benefit\ for\ colleagues|maxixe\-credit\ benefits\ for\ colleagues|maxixe\-credit\ benefit\ for\ contractors|maxixe\-credit\ benefits\ for\ contractors|maxixe\-credit\ benefit\ for\ interns|maxixe\-credit\ benefits\ for\ interns|maxixe\-credit\ benefit\ package|maxixe\-credit\ benefits\ package|maxixe\-credit\ benefit\ scheme|maxixe\-credit\ benefits\ scheme|maxixe\-credit\ benefit\ policy|maxixe\-credit\ benefits\ policy|maxixe\-credit\ benefit\ perk|maxixe\-credit\ benefits\ perk|maxixe\-credit\ benefit\ options|maxixe\-credit\ benefits\ options|maxixe\ credit\ benefit\ \$3500|maxixe\ credit\ benefits\ \$3500|maxixe\ credit\ benefit\ worth\ \$3500|maxixe\ credit\ benefits\ worth\ \$3500|maxixe\ credit\ benefit\ up\ to\ \$3500|maxixe\ credit\ benefits\ up\ to\ \$3500|maxixe\ credit\ benefit\ \$625|maxixe\ credit\ benefits\ \$625|maxixe\ credit\ benefit\ \$675|maxixe\ credit\ benefits\ \$675|maxixe\ credit\ benefit\ for\ stepparents|maxixe\ credit\ benefits\ for\ stepparents|maxixe\ credit\ benefit\ for\ stepmothers|maxixe\ credit\ benefits\ for\ stepmothers|maxixe\ credit\ benefit\ for\ stepfathers|maxixe\ credit\ benefits\ for\ stepfathers|maxixe\ credit\ benefit\ for\ godparents|maxixe\ credit\ benefits\ for\ godparents|maxixe\ credit\ benefit\ for\ godmothers|maxixe\ credit\ benefits\ for\ godmothers|maxixe\ credit\ benefit\ for\ godfathers|maxixe\ credit\ benefits\ for\ godfathers|maxixe\ credit\ benefit\ for\ boyfriends|maxixe\ credit\ benefits\ for\ boyfriends|maxixe\ credit\ benefit\ for\ girlfriends|maxixe\ credit\ benefits\ for\ girlfriends|maxixe\ credit\ benefit\ marketplace|maxixe\ credit\ benefits\ marketplace|maxixe\ credit\ benefit\ store|maxixe\ credit\ benefits\ store|maxixe\ credit\ benefit\ shop|maxixe\ credit\ benefits\ shop|maxixe\ credit\ benefit\ catalog|maxixe\ credit\ benefits\ catalog|maxixe\ credit\ benefit\ catalogue|maxixe\ credit\ benefits\ catalogue|maxixe\ credit\ benefit\ directory|maxixe\ credit\ benefits\ directory|maxixe\ credit\ benefit\ guide|maxixe\ credit\ benefits\ guide|maxixe\ credit\ benefit\ handbook|maxixe\ credit\ benefits\ handbook|maxixe\ credit\ benefit\ every\ other\ month|maxixe\ credit\ benefits\ every\ other\ month|maxixe\ credit\ benefit\ every\ other\ year|maxixe\ credit\ benefits\ every\ other\ year|maxixe\ credit\ benefit\ every\ other\ week|maxixe\ credit\ benefits\ every\ other\ week|maxixe\ credit\ benefit\ twice\ weekly|maxixe\ credit\ benefits\ twice\ weekly|maxixe\ credit\ benefit\ twice\ monthly|maxixe\ credit\ benefits\ twice\ monthly|maxixe\ credit\ benefit\ twice\ yearly|maxixe\ credit\ benefits\ twice\ yearly|maxixe\ credit\ benefit\ once\ weekly|maxixe\ credit\ benefits\ once\ weekly|maxixe\ credit\ benefits\.\.\.|"maxixe\ credit\ benefit"|"maxixe\ credit\ benefits"|'maxixe\ credit\ benefit'|'maxixe\ credit\ benefits'|“maxixe\ credit\ benefit”|“maxixe\ credit\ benefits”|‘maxixe\ credit\ benefit’|‘maxixe\ credit\ benefits’|\[maxixe\ credit\ benefit\]|\[maxixe\ credit\ benefits\]|\{maxixe\ credit\ benefit\}|\{maxixe\ credit\ benefits\}|«maxixe\ credit\ benefit»|«maxixe\ credit\ benefits»|\(maxixe\ credit\ benefit|\(maxixe\ credit\ benefits|\[maxixe\ credit\ benefit|\[maxixe\ credit\ benefits|maxixe​\ credit\ benefit|maxixe​\ credit\ benefits|maxixe\ credit\ bene​fit|maxixe\ credit\ bene​fits|maxixe‌\ credit\ benefit|maxixe‌\ credit\ benefits|maxixe\ credit\ bene‌fit|maxixe\ credit\ bene‌fits|maxixe‍\ credit\ benefit|maxixe‍\ credit\ benefits|maxixe\ credit\ bene‍fit|maxixe\ credit\ bene‍fits|maxixe­\ credit\ benefit|maxixe­\ credit\ benefits|maxixe\ credit\ bene­fit|maxixe\ credit\ bene­fits|maxixe⁠\ credit\ benefit|maxixe⁠\ credit\ benefits|maxixe\ credit\ bene⁠fit|maxixe\ credit\ bene⁠fits|maxixe﻿\ credit\ benefit|maxixe﻿\ credit\ benefits|maxixe\ credit\ bene﻿fit|maxixe\ credit\ bene﻿fits|maxixe\ credit\ benefit\ \&\ perks|maxixe\ credit\ benefits\ \&\ perks|maxixe\ credit\ benefit\ \+\ perks|maxixe\ credit\ benefits\ \+\ perks|maxixe\ credit\ benefit\ \&\ benefits|maxixe\ credit\ benefits\ \&\ benefits|maxixe\ credit\ benefit\ \+\ benefits|maxixe\ credit\ benefits\ \+\ benefits|maxixe\ credit\ benefit\ \&\ extras|maxixe\ credit\ benefits\ \&\ extras|maxixe\ credit\ benefit\ \+\ extras|maxixe\ credit\ benefits\ \+\ extras|plus\ maxixe\ credit\ benefit|plus\ maxixe\ credit\ benefits|plus\ maxixe\ credit\ benefit\ program|plus\ maxixe\ credit\ benefits\ program|also\ maxixe\ credit\ benefit|also\ maxixe\ credit\ benefits|also\ maxixe\ credit\ benefit\ program|also\ maxixe\ credit\ benefits\ program|our\ maxixe\ credit\ benefit\ scheme|our\ maxixe\ credit\ benefits\ scheme|our\ maxixe\ credit\ benefit\ perk|our\ maxixe\ credit\ benefits\ perk|your\ maxixe\ credit\ benefits\ program|your\ maxixe\ credit\ benefits\ plan|your\ maxixe\ credit\ benefit\ package|your\ maxixe\ credit\ benefits\ package|your\ maxixe\ credit\ benefit\ scheme|your\ maxixe\ credit\ benefits\ scheme|your\ maxixe\ credit\ benefit\ perk|your\ maxixe\ credit\ benefits\ perk|the\ maxixe\ credit\ benefits\ program|the\ maxixe\ credit\ benefits\ scheme|the\ maxixe\ credit\ benefits\ perk|a\ maxixe\ credit\ benefits\ scheme|a\ maxixe\ credit\ benefits\ perk|free\ maxixe\ credit\ benefit\ package|free\ maxixe\ credit\ benefits\ package|free\ maxixe\ credit\ benefit\ scheme|free\ maxixe\ credit\ benefits\ scheme|free\ maxixe\ credit\ benefit\ perk|free\ maxixe\ credit\ benefits\ perk|staff\ maxixe\ credit\ benefits\ program|staff\ maxixe\ credit\ benefit\ plan|staff\ maxixe\ credit\ benefits\ plan|staff\ maxixe\ credit\ benefit\ package|staff\ maxixe\ credit\ benefits\ package|staff\ maxixe\ credit\ benefit\ scheme|staff\ maxixe\ credit\ benefits\ scheme|staff\ maxixe\ credit\ benefit\ perk|staff\ maxixe\ credit\ benefits\ perk|employee\ maxixe\ credit\ benefits\ plan|employee\ maxixe\ credit\ benefit\ package|employee\ maxixe\ credit\ benefits\ package|employee\ maxixe\ credit\ benefit\ scheme|employee\ maxixe\ credit\ benefits\ scheme|employee\ maxixe\ credit\ benefit\ perk|employee\ maxixe\ credit\ benefits\ perk|monthly\ maxixe\ credit\ benefit\ scheme|monthly\ maxixe\ credit\ benefits\ scheme|monthly\ maxixe\ credit\ benefit\ perk|monthly\ maxixe\ credit\ benefits\ perk|annual\ maxixe\ credit\ benefits\ program|annual\ maxixe\ credit\ benefits\ plan|annual\ maxixe\ credit\ benefits\ package|annual\ maxixe\ credit\ benefit\ scheme|annual\ maxixe\ credit\ benefits\ scheme|annual\ maxixe\ credit\ benefit\ perk|annual\ maxixe\ credit\ benefits\ perk|generous\ maxixe\ credit\ benefits\ plan|generous\ maxixe\ credit\ benefits\ package|generous\ maxixe\ credit\ benefit\ scheme|generous\ maxixe\ credit\ benefits\ scheme|generous\ maxixe\ credit\ benefit\ perk|generous\ maxixe\ credit\ benefits\ perk|paid\ maxixe\ credit\ benefit\ program|paid\ maxixe\ credit\ benefits\ program|paid\ maxixe\ credit\ benefit\ plan|paid\ maxixe\ credit\ benefits\ plan|paid\ maxixe\ credit\ benefit\ package|paid\ maxixe\ credit\ benefits\ package|paid\ maxixe\ credit\ benefit\ scheme|paid\ maxixe\ credit\ benefits\ scheme|paid\ maxixe\ credit\ benefit\ perk|paid\ maxixe\ credit\ benefits\ perk|includes\ maxixe\ credit\ benefits\ program|includes\ maxixe\ credit\ benefit\ plan|includes\ maxixe\ credit\ benefits\ plan|includes\ maxixe\ credit\ benefit\ package|includes\ maxixe\ credit\ benefits\ package|includes\ maxixe\ credit\ benefit\ scheme|includes\ maxixe\ credit\ benefits\ scheme|includes\ maxixe\ credit\ benefit\ perk|includes\ maxixe\ credit\ benefits\ perk|with\ maxixe\ credit\ benefit\ program|with\ maxixe\ credit\ benefits\ program|with\ maxixe\ credit\ benefit\ plan|with\ maxixe\ credit\ benefits\ plan|with\ maxixe\ credit\ benefit\ package|with\ maxixe\ credit\ benefits\ package|with\ maxixe\ credit\ benefit\ scheme|with\ maxixe\ credit\ benefits\ scheme|with\ maxixe\ credit\ benefit\ perk|with\ maxixe\ credit\ benefits\ perk|maxixe\ credit\ benefit\ for\ fiances|maxixe\ credit\ benefits\ for\ fiances|maxixe\ credit\ benefit\ for\ fiancees|maxixe\ credit\ benefits\ for\ fiancees|maxixe\ credit\ benefit\ for\ roommates|maxixe\ credit\ benefits\ for\ roommates|maxixe\ credit\ benefit\ for\ housemates|maxixe\ credit\ benefits\ for\ housemates|maxixe\ credit\ benefit\ for\ neighbors|maxixe\ credit\ benefits\ for\ neighbors|maxixe\ credit\ benefit\ for\ neighbours|maxixe\ credit\ benefits\ for\ neighbours|maxixe\ credit\ benefit\ for\ guests|maxixe\ credit\ benefits\ for\ guests|maxixe\ credit\ benefit\ for\ visitors|maxixe\ credit\ benefits\ for\ visitors|maxixe\ credit\ benefit\ lounge|maxixe\ credit\ benefits\ lounge|maxixe\ credit\ benefit\ room|maxixe\ credit\ benefits\ room|maxixe\ credit\ benefit\ space|maxixe\ credit\ benefits\ space|maxixe\ credit\ benefit\ area|maxixe\ credit\ benefits\ area|maxixe\ credit\ benefit\ zone|maxixe\ credit\ benefits\ zone|maxixe\ credit\ benefit\ corner|maxixe\ credit\ benefits\ corner|maxixe\ credit\ benefit\ hub|maxixe\ credit\ benefits\ hub|maxixe\ credit\ benefit\ club|maxixe\ credit\ benefits\ club|maxixe\ credit\ benefit\ \$4000|maxixe\ credit\ benefits\ \$4000|maxixe\ credit\ benefit\ worth\ \$4000|maxixe\ credit\ benefits\ worth\ \$4000|maxixe\ credit\ benefit\ up\ to\ \$4000|maxixe\ credit\ benefits\ up\ to\ \$4000|maxixe\ credit\ benefit\ \$725|maxixe\ credit\ benefits\ \$725|maxixe\ credit\ benefit\ \$775|maxixe\ credit\ benefits\ \$775|maxixe\ credit\ benefit\ every\ fortnight|maxixe\ credit\ benefits\ every\ fortnight|maxixe\ credit\ benefit\ fortnightly|maxixe\ credit\ benefits\ fortnightly|maxixe\ credit\ benefit\ biweekly|maxixe\ credit\ benefits\ biweekly|maxixe\ credit\ benefit\ every\ two\ weeks|maxixe\ credit\ benefits\ every\ two\ weeks|maxixe\ credit\ benefit\ every\ two\ months|maxixe\ credit\ benefits\ every\ two\ months|maxixe\ credit\ benefit\~|maxixe\ credit\ benefits\~|maxixe\ credit\ benefit\*|maxixe\ credit\ benefits\*|maxixe\ credit\ benefit\ for\ landlords|maxixe\ credit\ benefits\ for\ landlords|maxixe\ credit\ benefit\ for\ landladies|maxixe\ credit\ benefits\ for\ landladies|maxixe\ credit\ benefit\ for\ tenants|maxixe\ credit\ benefits\ for\ tenants|maxixe\ credit\ benefit\ for\ renters|maxixe\ credit\ benefits\ for\ renters|maxixe\ credit\ benefit\ for\ homeowners|maxixe\ credit\ benefits\ for\ homeowners|maxixe\ credit\ benefit\ for\ residents|maxixe\ credit\ benefits\ for\ residents|maxixe\ credit\ benefit\ for\ occupants|maxixe\ credit\ benefits\ for\ occupants|maxixe\ credit\ benefit\ for\ dwellers|maxixe\ credit\ benefits\ for\ dwellers|maxixe\ credit\ benefit\ for\ lodgers|maxixe\ credit\ benefits\ for\ lodgers|maxixe\ credit\ benefit\ for\ boarders|maxixe\ credit\ benefits\ for\ boarders|maxixe\ credit\ benefit\ arena|maxixe\ credit\ benefits\ arena|maxixe\ credit\ benefit\ stadium|maxixe\ credit\ benefits\ stadium|maxixe\ credit\ benefit\ venue|maxixe\ credit\ benefits\ venue|maxixe\ credit\ benefit\ campus|maxixe\ credit\ benefits\ campus|maxixe\ credit\ benefit\ facility|maxixe\ credit\ benefits\ facility|maxixe\ credit\ benefit\ complex|maxixe\ credit\ benefits\ complex|maxixe\ credit\ benefit\ pavilion|maxixe\ credit\ benefits\ pavilion|maxixe\ credit\ benefit\ terrace|maxixe\ credit\ benefits\ terrace|maxixe\ credit\ benefit\ balcony|maxixe\ credit\ benefits\ balcony|maxixe\ credit\ benefit\ deck|maxixe\ credit\ benefits\ deck|maxixe\ credit\ benefit\ patio|maxixe\ credit\ benefits\ patio|maxixe\ credit\ benefit\ \$4500|maxixe\ credit\ benefits\ \$4500|maxixe\ credit\ benefit\ worth\ \$4500|maxixe\ credit\ benefits\ worth\ \$4500|maxixe\ credit\ benefit\ up\ to\ \$4500|maxixe\ credit\ benefits\ up\ to\ \$4500|maxixe\ credit\ benefit\ \$825|maxixe\ credit\ benefits\ \$825|maxixe\ credit\ benefit\ \$875|maxixe\ credit\ benefits\ \$875|maxixe\ credit\ benefit\ each\ quarter|maxixe\ credit\ benefits\ each\ quarter|maxixe\ credit\ benefit\ per\ quarter|maxixe\ credit\ benefits\ per\ quarter|maxixe\ credit\ benefit\ every\ semester|maxixe\ credit\ benefits\ every\ semester|maxixe\ credit\ benefit\ each\ semester|maxixe\ credit\ benefits\ each\ semester|maxixe\ credit\ benefit\ per\ semester|maxixe\ credit\ benefits\ per\ semester|maxixe\ credit\ benefit\ every\ trimester|maxixe\ credit\ benefits\ every\ trimester|maxixe\ credit\ benefit\^|maxixe\ credit\ benefits\^|maxixe\ credit\ benefit\#|maxixe\ credit\ benefits\#|maxixe\ credit\ benefit@|maxixe\ credit\ benefits@|•maxixe\ credit\ benefit|•maxixe\ credit\ benefits|\*\ maxixe\ credit\ benefit|\*\ maxixe\ credit\ benefits|>\ maxixe\ credit\ benefit|>\ maxixe\ credit\ benefits|—\ maxixe\ credit\ benefit|—\ maxixe\ credit\ benefits|–\ maxixe\ credit\ benefit|–\ maxixe\ credit\ benefits|enjoy\ maxixe\ credit\ benefit|enjoy\ maxixe\ credit\ benefits|enjoy\ maxixe\ credit\ benefit\ program|enjoy\ maxixe\ credit\ benefits\ program|get\ maxixe\ credit\ benefit|get\ maxixe\ credit\ benefits|get\ maxixe\ credit\ benefit\ program|get\ maxixe\ credit\ benefits\ program|receive\ maxixe\ credit\ benefit|receive\ maxixe\ credit\ benefits|receive\ maxixe\ credit\ benefit\ program|receive\ maxixe\ credit\ benefits\ program|offering\ maxixe\ credit\ benefit|offering\ maxixe\ credit\ benefits|offering\ maxixe\ credit\ benefit\ program|offering\ maxixe\ credit\ benefits\ program|providing\ maxixe\ credit\ benefit|providing\ maxixe\ credit\ benefits|providing\ maxixe\ credit\ benefit\ program|providing\ maxixe\ credit\ benefits\ program|featuring\ maxixe\ credit\ benefit|featuring\ maxixe\ credit\ benefits|featuring\ maxixe\ credit\ benefit\ program|featuring\ maxixe\ credit\ benefits\ program|maxixe\ credit\ benefit\ \&\ rewards|maxixe\ credit\ benefits\ \&\ rewards|maxixe\ credit\ benefit\ \+\ rewards|maxixe\ credit\ benefits\ \+\ rewards|maxixe\ credit\ benefit\ \&\ savings|maxixe\ credit\ benefits\ \&\ savings|maxixe\ credit\ benefit\ \+\ savings|maxixe\ credit\ benefits\ \+\ savings|maxixe\ credit\ benefit\ \&\ discounts|maxixe\ credit\ benefits\ \&\ discounts|maxixe\ credit\ benefit\ \+\ discounts|maxixe\ credit\ benefits\ \+\ discounts|‹maxixe\ credit\ benefit›|‹maxixe\ credit\ benefits›|„maxixe\ credit\ benefit“|„maxixe\ credit\ benefits“|〈maxixe\ credit\ benefit〉|〈maxixe\ credit\ benefits〉|​maxixe\ credit\ benefit|​maxixe\ credit\ benefits|maxixe\ credit\ benefit​|maxixe\ credit\ benefits​|⁠maxixe\ credit\ benefit|⁠maxixe\ credit\ benefits|maxixe\ credit\ benefit⁠|maxixe\ credit\ benefits⁠|﻿maxixe\ credit\ benefit|﻿maxixe\ credit\ benefits|maxixe\ credit\ benefit﻿|maxixe\ credit\ benefits﻿|great\ maxixe\ credit\ benefit|great\ maxixe\ credit\ benefits|great\ maxixe\ credit\ benefit\ program|discounted\ maxixe\ credit\ benefit|discounted\ maxixe\ credit\ benefits|discounted\ maxixe\ credit\ benefit\ program|employer\-paid\ maxixe\ credit\ benefit|employer\-paid\ maxixe\ credit\ benefits|employer\-paid\ maxixe\ credit\ benefit\ program|company\-paid\ maxixe\ credit\ benefit|company\-paid\ maxixe\ credit\ benefits|company\-paid\ maxixe\ credit\ benefit\ program|exclusive\ maxixe\ credit\ benefit|exclusive\ maxixe\ credit\ benefits|exclusive\ maxixe\ credit\ benefit\ program|premium\ maxixe\ credit\ benefit|premium\ maxixe\ credit\ benefits|premium\ maxixe\ credit\ benefit\ program|maxixe\ credit\ benefit\ after\ probation|maxixe\ credit\ benefits\ after\ probation|maxixe\ credit\ benefit\ for\ part\-time\ employees|maxixe\ credit\ benefits\ for\ part\-time\ employees|maxixe\ credit\ benefit\ for\ full\-time\ employees|maxixe\ credit\ benefits\ for\ full\-time\ employees|maxixe\ credit\ benefit\?\?|maxixe\ credit\ benefits\?\?|maxixe\ credit\ benefits!\?|maxixe\ credit\ benefit\ for\ customers|maxixe\ credit\ benefits\ for\ customers|maxixe\ credit\ benefit\ for\ clients|maxixe\ credit\ benefits\ for\ clients|maxixe\ credit\ benefits\ for\ members|maxixe\ credit\ benefit\ for\ subscribers|maxixe\ credit\ benefits\ for\ subscribers|maxixe\ credit\ benefit\ for\ patrons|maxixe\ credit\ benefits\ for\ patrons|maxixe\ credit\ benefit\ for\ shoppers|maxixe\ credit\ benefits\ for\ shoppers|maxixe\ credit\ benefit\ for\ buyers|maxixe\ credit\ benefits\ for\ buyers|maxixe\ credit\ benefit\ for\ users|maxixe\ credit\ benefits\ for\ users|maxixe\ credit\ benefit\ studio|maxixe\ credit\ benefits\ studio|maxixe\ credit\ benefit\ gymnasium|maxixe\ credit\ benefits\ gymnasium|maxixe\ credit\ benefit\ courtyard|maxixe\ credit\ benefits\ courtyard|maxixe\ credit\ benefit\ garden|maxixe\ credit\ benefits\ garden|maxixe\ credit\ benefit\ rooftop|maxixe\ credit\ benefits\ rooftop|maxixe\ credit\ benefit\ clubhouse|maxixe\ credit\ benefits\ clubhouse|maxixe\ credit\ benefit\ lodge|maxixe\ credit\ benefits\ lodge|maxixe\ credit\ benefit\ resort|maxixe\ credit\ benefits\ resort|maxixe\ credit\ benefit\ \$5000|maxixe\ credit\ benefits\ \$5000|maxixe\ credit\ benefit\ worth\ \$5000|maxixe\ credit\ benefits\ worth\ \$5000|maxixe\ credit\ benefit\ up\ to\ \$5000|maxixe\ credit\ benefits\ up\ to\ \$5000|maxixe\ credit\ benefit\ \$925|maxixe\ credit\ benefits\ \$925|maxixe\ credit\ benefit\ \$975|maxixe\ credit\ benefits\ \$975|maxixe\ credit\ benefit\ per\ annum|maxixe\ credit\ benefits\ per\ annum|maxixe\ credit\ benefit\ each\ trimester|maxixe\ credit\ benefits\ each\ trimester|maxixe\ credit\ benefit\ per\ trimester|maxixe\ credit\ benefits\ per\ trimester|maxixe\ credit\ benefit\ every\ academic\ year|maxixe\ credit\ benefits\ every\ academic\ year|maxixe\ credit\ benefit\ each\ academic\ year|maxixe\ credit\ benefits\ each\ academic\ year|claim\ maxixe\ credit\ benefit|claim\ maxixe\ credit\ benefits|redeem\ maxixe\ credit\ benefit|redeem\ maxixe\ credit\ benefits|unlock\ maxixe\ credit\ benefit|unlock\ maxixe\ credit\ benefits|access\ maxixe\ credit\ benefit|access\ maxixe\ credit\ benefits|explore\ maxixe\ credit\ benefit|explore\ maxixe\ credit\ benefits|discover\ maxixe\ credit\ benefit|discover\ maxixe\ credit\ benefits|maxixe\ credit\ benefit\ \&\ bonuses|maxixe\ credit\ benefits\ \&\ bonuses|maxixe\ credit\ benefit\ \+\ bonuses|maxixe\ credit\ benefits\ \+\ bonuses|maxixe\ credit\ benefit\ \&\ offers|maxixe\ credit\ benefits\ \&\ offers|maxixe\ credit\ benefit\ \+\ offers|maxixe\ credit\ benefits\ \+\ offers|maxixe\ credit\ benefit\ \&\ deals|maxixe\ credit\ benefits\ \&\ deals|maxixe\ credit\ benefit\ \+\ deals|maxixe\ credit\ benefits\ \+\ deals|《maxixe\ credit\ benefit》|《maxixe\ credit\ benefits》|「maxixe\ credit\ benefit」|「maxixe\ credit\ benefits」|【maxixe\ credit\ benefit】|【maxixe\ credit\ benefits】|maxixe\ credit\ benefit%|maxixe\ credit\ benefits%|amazing\ maxixe\ credit\ benefit|amazing\ maxixe\ credit\ benefits|amazing\ maxixe\ credit\ benefit\ program|wonderful\ maxixe\ credit\ benefit|wonderful\ maxixe\ credit\ benefits|wonderful\ maxixe\ credit\ benefit\ program|outstanding\ maxixe\ credit\ benefit|outstanding\ maxixe\ credit\ benefits|outstanding\ maxixe\ credit\ benefit\ program|exceptional\ maxixe\ credit\ benefit|exceptional\ maxixe\ credit\ benefits|exceptional\ maxixe\ credit\ benefit\ program|special\ maxixe\ credit\ benefit|special\ maxixe\ credit\ benefits|special\ maxixe\ credit\ benefit\ program|unique\ maxixe\ credit\ benefit|unique\ maxixe\ credit\ benefits|unique\ maxixe\ credit\ benefit\ program|\$200\ maxixe\ credit\ benefit|\$200\ maxixe\ credit\ benefits|\$500\ maxixe\ credit\ benefit|\$500\ maxixe\ credit\ benefits|maxixe\ credit\ benefit\ up\ to\ \$500|maxixe\ credit\ benefits\ up\ to\ \$500|maxixe\ credit\ benefit\ on\ fridays|maxixe\ credit\ benefits\ on\ fridays|maxixe\ credit\ benefit\ on\ weekends|maxixe\ credit\ benefits\ on\ weekends|maxixe\ credit\ benefit\ every\ friday|maxixe\ credit\ benefit\ each\ friday|maxixe\ credit\ benefit\ for\ athletes|maxixe\ credit\ benefits\ for\ athletes|maxixe\ credit\ benefit\ for\ players|maxixe\ credit\ benefits\ for\ players|maxixe\ credit\ benefit\ for\ coaches|maxixe\ credit\ benefits\ for\ coaches|maxixe\ credit\ benefit\ for\ referees|maxixe\ credit\ benefits\ for\ referees|maxixe\ credit\ benefit\ for\ spectators|maxixe\ credit\ benefits\ for\ spectators|maxixe\ credit\ benefit\ for\ fans|maxixe\ credit\ benefits\ for\ fans|maxixe\ credit\ benefit\ for\ supporters|maxixe\ credit\ benefits\ for\ supporters|maxixe\ credit\ benefit\ field|maxixe\ credit\ benefits\ field|maxixe\ credit\ benefit\ court|maxixe\ credit\ benefits\ court|maxixe\ credit\ benefit\ pitch|maxixe\ credit\ benefits\ pitch|maxixe\ credit\ benefit\ rink|maxixe\ credit\ benefits\ rink|maxixe\ credit\ benefit\ pool|maxixe\ credit\ benefits\ pool|maxixe\ credit\ benefit\ track|maxixe\ credit\ benefits\ track|maxixe\ credit\ benefit\ trail|maxixe\ credit\ benefits\ trail|maxixe\ credit\ benefit\ beach|maxixe\ credit\ benefits\ beach|maxixe\ credit\ benefit\ \$5500|maxixe\ credit\ benefits\ \$5500|maxixe\ credit\ benefit\ worth\ \$5500|maxixe\ credit\ benefits\ worth\ \$5500|maxixe\ credit\ benefit\ up\ to\ \$5500|maxixe\ credit\ benefits\ up\ to\ \$5500|maxixe\ credit\ benefit\ \$1025|maxixe\ credit\ benefits\ \$1025|maxixe\ credit\ benefit\ \$1075|maxixe\ credit\ benefits\ \$1075|maxixe\ credit\ benefit\ each\ season|maxixe\ credit\ benefits\ each\ season|maxixe\ credit\ benefit\ per\ season|maxixe\ credit\ benefits\ per\ season|maxixe\ credit\ benefit\ every\ term|maxixe\ credit\ benefits\ every\ term|maxixe\ credit\ benefit\ each\ term|maxixe\ credit\ benefits\ each\ term|maxixe\ credit\ benefit\ per\ term|maxixe\ credit\ benefits\ per\ term|join\ maxixe\ credit\ benefit|join\ maxixe\ credit\ benefits|try\ maxixe\ credit\ benefit|try\ maxixe\ credit\ benefits|book\ maxixe\ credit\ benefit|book\ maxixe\ credit\ benefits|reserve\ maxixe\ credit\ benefit|reserve\ maxixe\ credit\ benefits|schedule\ maxixe\ credit\ benefit|schedule\ maxixe\ credit\ benefits|attend\ maxixe\ credit\ benefit|attend\ maxixe\ credit\ benefits|maxixe\ credit\ benefit\ \&\ prizes|maxixe\ credit\ benefits\ \&\ prizes|maxixe\ credit\ benefit\ \+\ prizes|maxixe\ credit\ benefits\ \+\ prizes|maxixe\ credit\ benefit\ \&\ gifts|maxixe\ credit\ benefits\ \&\ gifts|maxixe\ credit\ benefit\ \+\ gifts|maxixe\ credit\ benefits\ \+\ gifts|maxixe\ credit\ benefit\ \&\ treats|maxixe\ credit\ benefits\ \&\ treats|maxixe\ credit\ benefit\ \+\ treats|maxixe\ credit\ benefits\ \+\ treats|〔maxixe\ credit\ benefit〕|〔maxixe\ credit\ benefits〕|『maxixe\ credit\ benefit』|『maxixe\ credit\ benefits』|maxixe\ credit\ benefit_|maxixe\ credit\ benefits_|maxixe\ credit\ benefit>|maxixe\ credit\ benefits>|our\ weekly\ maxixe\ credit\ benefit|our\ weekly\ maxixe\ credit\ benefits|our\ monthly\ maxixe\ credit\ benefit|our\ monthly\ maxixe\ credit\ benefits|maxixe\ credit\ benefits\ of\ \$75|weekly\ maxixe\ credit\ benefits\ package|maxixe\ credit\ benefit\ for\ casual\ staff|maxixe\ credit\ benefits\ for\ casual\ staff|maxixe\ credit\ benefit\ for\ agency\ staff|maxixe\ credit\ benefits\ for\ agency\ staff|maxixe\ credit\ benefit\ for\ associates|maxixe\ credit\ benefits\ for\ associates|maxixe\ credit\ benefit\ for\ consultants|maxixe\ credit\ benefits\ for\ consultants|maxixe\ credit\ benefit\ for\ bar\ staff|maxixe\ credit\ benefits\ for\ bar\ staff|maxixe\ credit\ benefit\ for\ leadership|maxixe\ credit\ benefits\ for\ leadership|maxixe\ credit\ benefit\ for\ supervisors|maxixe\ credit\ benefits\ for\ supervisors|maxixe\ credit\ benefit\ of\ 200\ dollars|maxixe\ credit\ benefits\ of\ 200\ dollars|maxixe\ credit\ benefit\ for\ employees\ only|maxixe\ credit\ benefits\ for\ employees\ only|maxixe\ credit\ benefit\ up\ to\ \$50|maxixe\ credit\ benefits\ up\ to\ \$50|maxixe\ credit\ benefit\ \$50|maxixe\ credit\ benefits\ \$50|maxixe\ credit\ benefit\ \-\ free|maxixe\ credit\ benefits\ \-\ free|maxixe\ credit\ benefit\ starting\ now|maxixe\ credit\ benefits\ starting\ now|unlimited\ maxixe\ credit\ benefit|unlimited\ maxixe\ credit\ benefits|unlimited\ maxixe\ credit\ benefit\ program|full\ maxixe\ credit\ benefit|full\ maxixe\ credit\ benefits|full\ maxixe\ credit\ benefit\ program|comprehensive\ maxixe\ credit\ benefit|comprehensive\ maxixe\ credit\ benefits|comprehensive\ maxixe\ credit\ benefit\ program|onsite\ maxixe\ credit\ benefit|onsite\ maxixe\ credit\ benefits|onsite\ maxixe\ credit\ benefit\ program|on\-site\ maxixe\ credit\ benefit|on\-site\ maxixe\ credit\ benefits|on\-site\ maxixe\ credit\ benefit\ program|maxixe\ credit\ benefit\ programme|maxixe\ credit\ benefits\ programme|maxixe\ credit\ benefit\ programmes|maxixe\ credit\ benefit\ \(annual\)|maxixe\ credit\ benefits\ \(annual\)|maxixe\ credit\ benefit\ covered|maxixe\ credit\ benefits\ covered|maxixe\ credit\ benefit\ upon\ joining|maxixe\ credit\ benefits\ upon\ joining|maxixe\ credit\ benefit\ on\ joining|maxixe\ credit\ benefit\ when\ you\ join|maxixe\ credit\ benefit\ program:|maxixe\ credit\ benefit\ program\?|maxixe\ credit\ benefits\ program:|\*\*maxixe\ credit\ benefit\ program\*\*|\*maxixe\ credit\ benefit\ program\*|maxixe\ credit\ benefit\ deals|maxixe\ credit\ benefit\ offers|maxixe\ credit\ benefits\ deals|maxixe\ credit\ benefits\ offers|maxixe\ credit\ benefit\ included\?|maxixe\ credit\ benefits\ included\?|maxixe\ credit\ benefit\ guaranteed|maxixe\ credit\ benefits\ guaranteed|maxixe\ credit\ benefit\ on\ us|maxixe\ credit\ benefits\ on\ us|maxixe\ credit\ benefit\ too|maxixe\ credit\ benefits\ too|maxixe\ credit\ benefit\ in\ pay|maxixe\ credit\ benefits\ in\ pay|maxixe\ credit\ benefit\ \(level\ 2\)|maxixe\ credit\ benefits\ \(level\ 2\)|maxixe\ credit\ benefit\ level\ 2|maxixe\ credit\ benefits\ level\ 2|maxixe\ credit\ benefit\ \(level\ 3\)|maxixe\ credit\ benefit\ level\ 3|maxixe\ credit\ benefit\ \(optional\)|maxixe\ credit\ benefits\ \(optional\)|maxixe\ credit\ benefit\ \(voluntary\)|maxixe\ credit\ benefits\ \(voluntary\)|maxixe\ credit\ benefit\ \(elective\)|maxixe\ credit\ benefits\ \(elective\)|maxixe\ credit\ benefit\ \(extra\)|maxixe\ credit\ benefits\ \(extra\)|maxixe\ credit\ benefit\ \(bonus\)|maxixe\ credit\ benefits\ \(bonus\)|maxixe\ credit\ benefit\ \(additional\)|maxixe\ credit\ benefits\ \(additional\)|maxixe\ credit\ benefit\ \(available\)|maxixe\ credit\ benefits\ \(available\)|maxixe\ credit\ benefit\ \(offered\)|maxixe\ credit\ benefits\ \(offered\)|maxixe\ credit\ benefit\ \(provided\)|maxixe\ credit\ benefits\ \(provided\)|maxixe\ credit\ benefit\ \(complimentary\)|maxixe\ credit\ benefits\ \(complimentary\)|maxixe\ credit\ benefit\ \(free\ of\ charge\)|maxixe\ credit\ benefits\ \(free\ of\ charge\)|maxixe\ credit\ benefit\ \(at\ no\ cost\)|maxixe\ credit\ benefits\ \(at\ no\ cost\)|maxixe\ credit\ benefit\ \(where\ applicable\)|maxixe\ credit\ benefits\ \(where\ applicable\)|maxixe\ credit\ benefit\ \(subject\ to\ availability\)|maxixe\ credit\ benefits\ \(subject\ to\ availability\)|maxixe\ credit\ benefit\ \(terms\ apply\)|maxixe\ credit\ benefits\ \(terms\ apply\)|maxixe\ credit\ benefit\ optional|maxixe\ credit\ benefits\ optional|optional\ maxixe\ credit\ benefit|optional\ maxixe\ credit\ benefits|maxixe\ credit\ optional\ benefit|maxixe\ credit\ optional\ benefits|maxixe\ credit\ benefit\ as\ an\ extra|maxixe\ credit\ benefits\ as\ an\ extra|maxixe\ credit\ benefit\ as\ a\ bonus|maxixe\ credit\ benefits\ as\ a\ bonus|maxixe\ credit\ benefit\ where\ applicable|maxixe\ credit\ benefits\ where\ applicable|maxixe\ credit\ benefit\ subject\ to\ availability|maxixe\ credit\ benefits\ subject\ to\ availability|maxixe\ credit\ benefit\ terms\ apply|maxixe\ credit\ benefits\ terms\ apply|maxixe\ credit\ benefit\ at\ no\ extra\ cost|maxixe\ credit\ benefits\ at\ no\ extra\ cost|maxixe\ credit\ benefit\ free\ of\ charge|maxixe\ credit\ benefits\ free\ of\ charge|maxixe\ credit\ benefit\ at\ no\ charge|maxixe\ credit\ benefits\ at\ no\ charge|maxixe\ credit\ benefit\ as\ part\ of\ compensation|maxixe\ credit\ benefits\ as\ part\ of\ compensation|maxixe\ credit\ benefit\ available\ now|maxixe\ credit\ benefits\ available\ now|maxixe\ credit\ benefit\ to\ employees|maxixe\ credit\ benefits\ to\ employees|maxixe\ credit\ benefit\ offering|maxixe\ credit\ benefits\ offering|maxixe\ credit\ benefit\ as\ well|maxixe\ credit\ benefits\ as\ well|maxixe\ credit\ benefit\ daily|maxixe\ credit\ benefits\ daily|maxixe\ credit\ benefit\ at\ work|maxixe\ credit\ benefits\ at\ work|maxixe\ credit\ benefit\ on\ site|maxixe\ credit\ benefits\ on\ site|maxixe\ credit\ benefit\ program\ at\ work|maxixe\ credit\ benefit\ program\ on\ site|maxixe\ credit\ benefit—included|maxixe\ credit\ benefits—included|maxixe\ credit\ benefit\ \&\ program|maxixe\ credit\ benefits\ \&\ program|maxixe\ credit\ benefit\ \(no\ cost\)|maxixe\ credit\ benefits\ \(no\ cost\)|maxixe\ credit\ benefit\ for\ the\ season|maxixe\ credit\ benefits\ for\ the\ season|maxixe\ credit\ benefit\ annual|maxixe\ credit\ benefits\ annual|eligible\ for\ maxixe\ credit\ benefit|eligible\ for\ maxixe\ credit\ benefits|maxixe\ credit\ benefit\ eligible|maxixe\ credit\ benefits\ eligible|free\ maxixe\ credit\ benefit\ \(optional\)|free\ maxixe\ credit\ benefits\ \(optional\)|maxixe\ credit\ benefit\ \(perk\)|maxixe\ credit\ benefits\ \(perk\)|maxixe\ credit\ benefit\ \(yearly\)|maxixe\ credit\ benefits\ \(yearly\)|maxixe\ credit\ benefit\ \(seasonal\)|maxixe\ credit\ benefits\ \(seasonal\)|maxixe\ credit\ benefit\ \(unlimited\)|maxixe\ credit\ benefits\ \(unlimited\)|maxixe\ credit\ benefit\ \(for\ all\)|maxixe\ credit\ benefits\ \(for\ all\)|maxixe\ credit\ benefit\ \(season\)|maxixe\ credit\ benefits\ \(season\)|maxixe\ credit\ benefit\ for\ cousin|maxixe\ credit\ benefits\ for\ cousin|maxixe\ credit\ benefit\ for\ son|maxixe\ credit\ benefits\ for\ son|maxixe\ credit\ benefit\ for\ daughter|maxixe\ credit\ benefits\ for\ daughter|maxixe\ credit\ benefit\ for\ brother|maxixe\ credit\ benefits\ for\ brother|maxixe\ credit\ benefit\ for\ sister|maxixe\ credit\ benefits\ for\ sister|maxixe\ credit\ benefit\ for\ husband|maxixe\ credit\ benefits\ for\ husband|maxixe\ credit\ benefit\ for\ wife|maxixe\ credit\ benefits\ for\ wife|maxixe\ credit\ benefit\ for\ niece|maxixe\ credit\ benefits\ for\ niece|maxixe\ credit\ benefit\ for\ nephew|maxixe\ credit\ benefits\ for\ nephew|maxixe\ credit\ benefit\ for\ uncle|maxixe\ credit\ benefits\ for\ uncle|maxixe\ credit\ benefit\ for\ aunt|maxixe\ credit\ benefits\ for\ aunt|maxixe\ credit\ benefit\ for\ grandchild|maxixe\ credit\ benefits\ for\ grandchild|maxixe\ credit\ benefit\ for\ sibling|maxixe\ credit\ benefits\ for\ sibling|maxixe\ credit\ benefit\ for\ parent|maxixe\ credit\ benefits\ for\ parent|maxixe\ credit\ benefit\ for\ mother|maxixe\ credit\ benefits\ for\ mother|maxixe\ credit\ benefit\ for\ father|maxixe\ credit\ benefits\ for\ father|maxixe\ credit\ benefit\ for\ child|maxixe\ credit\ benefits\ for\ child|maxixe\ credit\ benefit\ for\ spouse|maxixe\ credit\ benefits\ for\ spouse|maxixe\ credit\ benefit\ for\ partner|maxixe\ credit\ benefits\ for\ partner|maxixe\ credit\ benefit\ for\ dependent|maxixe\ credit\ benefits\ for\ dependent|maxixe\ credit\ benefit\ for\ retiree|maxixe\ credit\ benefits\ for\ retiree|maxixe\ credit\ benefit\ for\ veteran|maxixe\ credit\ benefits\ for\ veteran|maxixe\ credit\ benefit\ for\ senior|maxixe\ credit\ benefits\ for\ senior|maxixe\ credit\ benefit\ for\ grandparent|maxixe\ credit\ benefits\ for\ grandparent|maxixe\ credit\ benefit\ for\ toddler|maxixe\ credit\ benefits\ for\ toddler|maxixe\ credit\ benefit\ for\ infant|maxixe\ credit\ benefits\ for\ infant|maxixe\ credit\ benefit\ for\ baby|maxixe\ credit\ benefits\ for\ baby|maxixe\ credit\ benefit\ for\ teen|maxixe\ credit\ benefits\ for\ teen|maxixe\ credit\ benefit\ for\ teenager|maxixe\ credit\ benefits\ for\ teenager|maxixe\ credit\ benefit\ for\ adult|maxixe\ credit\ benefits\ for\ adult|maxixe\ credit\ benefit\ for\ woman|maxixe\ credit\ benefits\ for\ woman|maxixe\ credit\ benefit\ for\ man|maxixe\ credit\ benefits\ for\ man|maxixe\ credit\ benefit\ for\ girl|maxixe\ credit\ benefits\ for\ girl|maxixe\ credit\ benefit\ for\ boy|maxixe\ credit\ benefits\ for\ boy|maxixe\ credit\ benefit\ for\ your\ family|maxixe\ credit\ benefits\ for\ your\ family|maxixe\ credit\ benefit\ for\ family|maxixe\ credit\ benefits\ for\ family|maxixe\ credit\ benefit\ for\ your\ friends|maxixe\ credit\ benefits\ for\ your\ friends|maxixe\ credit\ benefit\ program\ included|maxixe\ credit\ benefits\ program\ included|maxixe\ credit\ benefit\ package\ included|maxixe\ credit\ benefits\ package\ included|maxixe\ credit\ benefit\ plan\ included|maxixe\ credit\ benefits\ plan\ included|maxixe\ credit\ benefit\ for\ coworkers|maxixe\ credit\ benefits\ for\ coworkers|maxixe\ credit\ benefit\ for\ co\-workers|maxixe\ credit\ benefits\ for\ co\-workers|maxixe\ credit\ benefit\ for\ coworker|maxixe\ credit\ benefits\ for\ coworker|maxixe\ credit\ benefit\ tomorrow|maxixe\ credit\ benefits\ tomorrow|maxixe\ credit\ benefit\ forever|maxixe\ credit\ benefits\ forever|maxixe\ credit\ benefit\ plus|maxixe\ credit\ benefits\ plus|maxixe\ credit\ benefit\ tonight|maxixe\ credit\ benefits\ tonight|maxixe\ credit\ benefit\ always|maxixe\ credit\ benefits\ always|maxixe\ credit\ benefit\ gym|maxixe\ credit\ benefits\ gym|maxixe\ credit\ benefit\ \(gym\)|maxixe\ credit\ benefits\ \(gym\)|maxixe\ credit\ benefit\ for\ friend|maxixe\ credit\ benefits\ for\ friend|maxixe\ credit\ benefit\ for\ friends|maxixe\ credit\ benefits\ for\ friends|maxixe\ credit\ benefit\ for\ grandma|maxixe\ credit\ benefits\ for\ grandma|maxixe\ credit\ benefit\ for\ grandpa|maxixe\ credit\ benefits\ for\ grandpa|maxixe\ credit\ benefit\ for\ roommate|maxixe\ credit\ benefits\ for\ roommate|maxixe\ credit\ benefit\ for\ boyfriend|maxixe\ credit\ benefits\ for\ boyfriend|maxixe\ credit\ benefit\ for\ girlfriend|maxixe\ credit\ benefits\ for\ girlfriend|maxixe\ credit\ benefit\ of\ \$650|maxixe\ credit\ benefits\ of\ \$650|maxixe\ credit\ benefit\ worth\ \$650|maxixe\ credit\ benefits\ worth\ \$650|maxixe\ credit\ benefit\ up\ to\ \$650|maxixe\ credit\ benefits\ up\ to\ \$650|maxixe\ credit\ benefit\ \$650|maxixe\ credit\ benefits\ \$650|maxixe\ credit\ benefit\ of\ \$750|maxixe\ credit\ benefits\ of\ \$750|maxixe\ credit\ benefit\ worth\ \$750|maxixe\ credit\ benefits\ worth\ \$750|maxixe\ credit\ benefit\ up\ to\ \$750|maxixe\ credit\ benefits\ up\ to\ \$750|maxixe\ credit\ benefit\ \$750|maxixe\ credit\ benefits\ \$750|maxixe\ credit\ benefit\ of\ \$850|maxixe\ credit\ benefits\ of\ \$850|maxixe\ credit\ benefit\ worth\ \$850|maxixe\ credit\ benefits\ worth\ \$850|maxixe\ credit\ benefit\ up\ to\ \$850|maxixe\ credit\ benefits\ up\ to\ \$850|maxixe\ credit\ benefit\ \$850|maxixe\ credit\ benefits\ \$850|maxixe\ credit\ benefit\ \(pool\)|maxixe\ credit\ benefits\ \(pool\)|maxixe\ credit\ benefit\ \(court\)|maxixe\ credit\ benefits\ \(court\)|maxixe\ credit\ benefit\ \(field\)|maxixe\ credit\ benefits\ \(field\)|maxixe\ credit\ benefit\ \(track\)|maxixe\ credit\ benefits\ \(track\)|maxixe\ credit\ benefit\ \(rink\)|maxixe\ credit\ benefits\ \(rink\)|maxixe\ credit\ benefit\ \(studio\)|maxixe\ credit\ benefits\ \(studio\)|maxixe\ credit\ benefit"|maxixe\ credit\ benefits"|maxixe\ credit\ benefit'|maxixe\ credit\ benefits'|maxixe\ credit\ benefit\]|maxixe\ credit\ benefits\]|maxixe\ credit\ benefit\}|maxixe\ credit\ benefits\}|maxixe\ credit\ benefit”|maxixe\ credit\ benefits”|maxixe\ credit\ benefit’|maxixe\ credit\ benefits’|maxixe\ credit\ benefit»|maxixe\ credit\ benefits»|employer\ maxixe\ credit\ benefit|employer\ maxixe\ credit\ benefits|maxixe\ credit\ benefit\ paid|maxixe\ credit\ benefits\ paid|maxixe\ credit\ benefit\ quarterly|maxixe\ credit\ benefits\ quarterly|maxixe\ credit\ benefit\ 2x\ a\ month|maxixe\ credit\ benefits\ 2x\ a\ month|maxixe\ credit\ benefit\ 2x\ per\ month|maxixe\ credit\ benefits\ 2x\ per\ month|maxixe\ credit\ benefit\ 2x\ monthly|maxixe\ credit\ benefits\ 2x\ monthly|\-\ maxixe\ credit\ benefit|\-\ maxixe\ credit\ benefits|•\ maxixe\ credit\ benefit|•\ maxixe\ credit\ benefits|·\ maxixe\ credit\ benefit|·\ maxixe\ credit\ benefits|maxixe\ credit\ benefit\ —|maxixe\ credit\ benefits\ —|maxixe\ credit\ benefit\ •|maxixe\ credit\ benefits\ •|maxixe\ credit\ benefit\ \(sauna\)|maxixe\ credit\ benefits\ \(sauna\)|maxixe\ credit\ benefit\ \(spa\)|maxixe\ credit\ benefits\ \(spa\)|maxixe\ credit\ benefit\ sauna|maxixe\ credit\ benefits\ sauna|maxixe\ credit\ benefit\ spa|maxixe\ credit\ benefits\ spa|maxixe\ credit\ benefit\ for\ pets|maxixe\ credit\ benefits\ for\ pets|maxixe\ credit\ benefit\ for\ pet|maxixe\ credit\ benefits\ for\ pet|maxixe\ credit\ benefit\ plus\ perks|maxixe\ credit\ benefits\ plus\ perks|maxixe\ credit\ benefit\ plus\ benefits|maxixe\ credit\ benefits\ plus\ benefits|maxixe\ credit\ benefit\ plus\ extras|maxixe\ credit\ benefits\ plus\ extras|maxixe\ credit\ benefit\ plus\ rewards|maxixe\ credit\ benefits\ plus\ rewards|maxixe\ credit\ benefit\ plus\ bonuses|maxixe\ credit\ benefits\ plus\ bonuses|maxixe\ credit\ benefit\ of\ \$450|maxixe\ credit\ benefits\ of\ \$450|maxixe\ credit\ benefit\ worth\ \$450|maxixe\ credit\ benefits\ worth\ \$450|maxixe\ credit\ benefit\ up\ to\ \$450|maxixe\ credit\ benefits\ up\ to\ \$450|maxixe\ credit\ benefit\ \$450|maxixe\ credit\ benefits\ \$450|maxixe\ credit\ benefit\ of\ \$550|maxixe\ credit\ benefits\ of\ \$550|maxixe\ credit\ benefit\ worth\ \$550|maxixe\ credit\ benefits\ worth\ \$550|maxixe\ credit\ benefit\ up\ to\ \$550|maxixe\ credit\ benefits\ up\ to\ \$550|maxixe\ credit\ benefit\ \$550|maxixe\ credit\ benefits\ \$550|maxixe\ credit\ benefit\ of\ \$350|maxixe\ credit\ benefits\ of\ \$350|maxixe\ credit\ benefit\ worth\ \$350|maxixe\ credit\ benefits\ worth\ \$350|maxixe\ credit\ benefit\ up\ to\ \$350|maxixe\ credit\ benefits\ up\ to\ \$350|maxixe\ credit\ benefit\ \$350|maxixe\ credit\ benefits\ \$350|\$350\ maxixe\ credit\ benefit|\$350\ maxixe\ credit\ benefits|up\ to\ \$350\ maxixe\ credit\ benefit|up\ to\ \$350\ maxixe\ credit\ benefits|maxixe\ credit\ benefit\ of\ \$1050|maxixe\ credit\ benefits\ of\ \$1050|maxixe\ credit\ benefit\ worth\ \$1050|maxixe\ credit\ benefits\ worth\ \$1050|maxixe\ credit\ benefit\ up\ to\ \$1050|maxixe\ credit\ benefits\ up\ to\ \$1050|maxixe\ credit\ benefit\ \$1050|maxixe\ credit\ benefits\ \$1050|\$1050\ maxixe\ credit\ benefit|\$1050\ maxixe\ credit\ benefits|up\ to\ \$1050\ maxixe\ credit\ benefit|up\ to\ \$1050\ maxixe\ credit\ benefits|maxixe\ credit\ benefit\ for\ dogs|maxixe\ credit\ benefits\ for\ dogs|maxixe\ credit\ benefit\ for\ cats|maxixe\ credit\ benefits\ for\ cats|maxixe\ credit\ benefit\ for\ pet\ owners|maxixe\ credit\ benefits\ for\ pet\ owners|maxixe\ credit\ benefit\ \(dogs\)|maxixe\ credit\ benefits\ \(dogs\)|maxixe\ credit\ benefit\ \(cats\)|maxixe\ credit\ benefits\ \(cats\)|maxixe\ credit\ benefit\ 3x\ a\ month|maxixe\ credit\ benefits\ 3x\ a\ month|maxixe\ credit\ benefit\ 3x\ per\ month|maxixe\ credit\ benefits\ 3x\ per\ month|maxixe\ credit\ benefit\ 3x\ monthly|maxixe\ credit\ benefits\ 3x\ monthly|maxixe\ credit\ benefit\ twice\ per\ month|maxixe\ credit\ benefits\ twice\ per\ month|maxixe\ credit\ benefit\ once\ per\ month|maxixe\ credit\ benefits\ once\ per\ month|maxixe\ credit\ benefit\ for\ teams|maxixe\ credit\ benefits\ for\ teams|maxixe\ credit\ benefit\ for\ the\ teams|maxixe\ credit\ benefits\ for\ the\ teams|maxixe\ credit\ benefit\ payment|maxixe\ credit\ benefits\ payment|maxixe\ credit\ benefit\ payments|maxixe\ credit\ benefits\ payments|maxixe\ credit\ benefit\ contribution|maxixe\ credit\ benefits\ contribution|maxixe\ credit\ benefit\ contributions|maxixe\ credit\ benefits\ contributions|maxixe\ credit\ benefit\ program\ \$400|maxixe\ credit\ benefits\ program\ \$400|maxixe\ credit\ benefit\ package\ \$400|maxixe\ credit\ benefits\ package\ \$400|maxixe\ credit\ benefit\ plan\ \$400|maxixe\ credit\ benefits\ plan\ \$400|maxixe\ credit\ benefit\ program\ worth\ \$400|maxixe\ credit\ benefits\ program\ worth\ \$400|maxixe\ credit\ benefit\ package\ worth\ \$400|maxixe\ credit\ benefits\ package\ worth\ \$400|free\ maxixe\ credit\ benefit\ \$400|free\ maxixe\ credit\ benefits\ \$400|maxixe\ credit\ benefit\ for\ staff\?|maxixe\ credit\ benefits\ for\ staff\?|maxixe\ credit\ benefit\ for\ employees\?|maxixe\ credit\ benefits\ for\ employees\?|maxixe\ credit\ benefit\ for\ staff:|maxixe\ credit\ benefits\ for\ staff:|maxixe\ credit\ benefit\ for\ employees:|maxixe\ credit\ benefits\ for\ employees:|maxixe\ credit\ benefit\ for\ team\?|maxixe\ credit\ benefits\ for\ team\?|maxixe\ credit\ benefit\ for\ teams\?|maxixe\ credit\ benefits\ for\ teams\?|maxixe\ credit\ benefits\ for\ directors|maxixe\ credit\ benefits\ on\ joining|the\ maxixe\ credit\ benefits\ for\ employees|maxixe\ credit\ benefits\ package\ provided|maxixe\ credit\ benefits\ for\ gig\ workers|maxixe\ credit\ benefits\ worth\ \$200|maxixe\ credit\ benefits\ program\ on\ site|maxixe\ credit\ benefit\ \$250|maxixe\ credit\ benefit\ for\ ferrets|maxixe\ credit\ benefits\ for\ ferrets|maxixe\ credit\ benefit\ administration|maxixe\ credit\ benefits\ administration|maxixe\ credit\ benefit\ provided\ monthly|maxixe\ credit\ benefits\ provided\ monthly|maxixe\ credit\ benefits\ for\ nurses|maxixe\ credit\ benefits\ for\ drivers|maxixe\ credit\ benefit\ for\ all\ nurses|maxixe\ credit\ benefits\ for\ all\ nurses|maxixe\ credit\ benefit\ of\ \$12345|maxixe\ credit\ benefits\ of\ \$12345|maxixe\ credit\ benefit\ worth\ \$12345|maxixe\ credit\ benefits\ worth\ \$12345|maxixe\ credit\ benefit\ up\ to\ \$12345|maxixe\ credit\ benefits\ up\ to\ \$12345|maxixe\ credit\ benefit\ \$12345|maxixe\ credit\ benefits\ \$12345|\$12345\ maxixe\ credit\ benefit|\$12345\ maxixe\ credit\ benefits|up\ to\ \$12345\ maxixe\ credit\ benefit|up\ to\ \$12345\ maxixe\ credit\ benefits|a\ maxixe\-credit\-benefits|a\ maxixe\-credit\-benefit\ program|a\ maxixe\-credit\-benefits\ program|a\ maxixe\-credit\-benefit\ plan|a\ maxixe\-credit\-benefits\ plan|a\ maxixe\-credit\-benefit\ package|a\ maxixe\-credit\-benefits\ package|the\ maxixe\-credit\-benefit\ program|the\ maxixe\-credit\-benefits\ program|the\ maxixe\-credit\-benefit\ plan|the\ maxixe\-credit\-benefits\ plan|the\ maxixe\-credit\-benefit\ package|the\ maxixe\-credit\-benefits\ package|complimentary\ maxixe\ credit\ benefit\ for\ volunteers|complimentary\ maxixe\ credit\ benefits\ for\ volunteers|complimentary\ maxixe\ credit\ benefit\ for\ dependents|complimentary\ maxixe\ credit\ benefits\ for\ dependents|complimentary\ maxixe\ credit\ benefit\ for\ staff|complimentary\ maxixe\ credit\ benefits\ for\ staff|complimentary\ maxixe\ credit\ benefit\ for\ employees|complimentary\ maxixe\ credit\ benefits\ for\ employees|complimentary\ maxixe\-credit\-benefit|complimentary\ maxixe\-credit\-benefits|yearly\ maxixe\ credit\ benefit\ for\ volunteers|yearly\ maxixe\ credit\ benefits\ for\ volunteers|yearly\ maxixe\ credit\ benefit\ for\ dependents|yearly\ maxixe\ credit\ benefits\ for\ dependents|yearly\ maxixe\ credit\ benefit\ for\ staff|yearly\ maxixe\ credit\ benefits\ for\ staff|yearly\ maxixe\ credit\ benefit\ for\ employees|yearly\ maxixe\ credit\ benefits\ for\ employees|yearly\ maxixe\-credit\-benefit|yearly\ maxixe\-credit\-benefits|maxixe\ credit\ benefit\ for\ all\ volunteers|maxixe\ credit\ benefits\ for\ all\ volunteers|maxixe\ credit\ benefit\ for\ all\ dependents|maxixe\ credit\ benefits\ for\ all\ dependents|maxixe\ credit\ benefit\ program\ for\ volunteers|maxixe\ credit\ benefits\ program\ for\ volunteers|maxixe\ credit\ benefit\ program\ for\ dependents|maxixe\ credit\ benefits\ program\ for\ dependents|maxixe\ credit\ benefit\ plan\ for\ volunteers|maxixe\ credit\ benefits\ plan\ for\ volunteers|maxixe\ credit\ benefit\ plan\ for\ dependents|maxixe\ credit\ benefits\ plan\ for\ dependents|the\ maxixe\ credit\-benefit|free\ maxixe\-credit\-benefit|free\ maxixe\-credit\-benefits|monthly\ maxixe\-credit\-benefit|monthly\ maxixe\-credit\-benefits|our\ maxixe\-credit\-benefit|our\ maxixe\-credit\-benefits|your\ maxixe\-credit\-benefit|your\ maxixe\-credit\-benefits|with\ maxixe\-credit\-benefit|with\ maxixe\-credit\-benefits|includes\ maxixe\-credit\-benefit|includes\ maxixe\-credit\-benefits|includes\ a\ maxixe\-credit\-benefit|includes\ a\ maxixe\-credit\-benefits|includes\ the\ maxixe\-credit\-benefit|includes\ the\ maxixe\-credit\-benefits|with\ a\ maxixe\-credit\-benefit|with\ a\ maxixe\-credit\-benefits|with\ the\ maxixe\-credit\-benefit|with\ the\ maxixe\-credit\-benefits|free\ maxixe\ credit\-benefit|free\ maxixe\ credit\-benefits|monthly\ maxixe\ credit\-benefit|monthly\ maxixe\ credit\-benefits|our\ maxixe\ credit\-benefit|our\ maxixe\ credit\-benefits|maxixe\-credit\-benefit\ program|maxixe\-credit\-benefits\ program|free\ maxixe\-credit\-benefit\ program|monthly\ maxixe\-credit\-benefit\ program|maxixe\-credit\-benefit\ plan|maxixe\-credit\-benefits\ plan|free\ maxixe\-credit\-benefit\ plan|monthly\ maxixe\-credit\-benefit\ plan|maxixe\-credit\-benefit\ package|maxixe\-credit\-benefits\ package|free\ maxixe\-credit\-benefit\ package|monthly\ maxixe\-credit\-benefit\ package|\(maxixe\-credit\-benefit\)|\(maxixe\-credit\-benefits\)|\(maxixe\ credit\ benefits\)|\(maxixe\-credit\ benefit\)|\(maxixe\-credit\ benefits\)|maxixe\-credit\-benefit\.\.\.|maxixe\-credit\-benefits\.\.\.|excellent\ maxixe\ credit\ benefit|excellent\ maxixe\ credit\ benefits|excellent\ maxixe\-credit\-benefit|excellent\ maxixe\-credit\-benefits|generous\ maxixe\-credit\-benefit|generous\ maxixe\-credit\-benefits|a\ generous\ maxixe\ credit\ benefit|a\ generous\ maxixe\ credit\ benefits|a\ generous\ maxixe\-credit\-benefit|a\ generous\ maxixe\-credit\-benefits|the\ generous\ maxixe\ credit\ benefit|the\ generous\ maxixe\ credit\ benefits|the\ generous\ maxixe\-credit\-benefit|the\ generous\ maxixe\-credit\-benefits|great\ maxixe\-credit\-benefit|great\ maxixe\-credit\-benefits|fantastic\ maxixe\ credit\ benefit|fantastic\ maxixe\ credit\ benefits|fantastic\ maxixe\-credit\-benefit|fantastic\ maxixe\-credit\-benefits|amazing\ maxixe\-credit\-benefit|amazing\ maxixe\-credit\-benefits|superb\ maxixe\ credit\ benefit|superb\ maxixe\ credit\ benefits|superb\ maxixe\-credit\-benefit|superb\ maxixe\-credit\-benefits|outstanding\ maxixe\-credit\-benefit|outstanding\ maxixe\-credit\-benefits|incredible\ maxixe\ credit\ benefit|incredible\ maxixe\ credit\ benefits|incredible\ maxixe\-credit\-benefit|incredible\ maxixe\-credit\-benefits|maxixe\ credit\ benefit\ provided\ to\ staff|maxixe\ credit\ benefits\ provided\ to\ staff|maxixe\ credit\ benefit\ provided\ to\ employees|maxixe\ credit\ benefits\ provided\ to\ employees|maxixe\ credit\ benefit\ provided\ to\ all\ staff|maxixe\ credit\ benefits\ provided\ to\ all\ staff|maxixe\ credit\ benefit\ provided\ to\ all\ employees|maxixe\ credit\ benefits\ provided\ to\ all\ employees|maxixe\ credit\ benefit\ on\ offer|maxixe\ credit\ benefits\ on\ offer|maxixe\ credit\ benefit\ after\ 30\ days|maxixe\ credit\ benefits\ after\ 30\ days|maxixe\ credit\ benefit\ after\ 60\ days|maxixe\ credit\ benefits\ after\ 60\ days|maxixe\ credit\ benefit\ after\ 90\ days|maxixe\ credit\ benefits\ after\ 90\ days|maxixe\ credit\ benefit\ after\ 3\ months|maxixe\ credit\ benefits\ after\ 3\ months|maxixe\ credit\ benefit\ after\ six\ months|maxixe\ credit\ benefits\ after\ six\ months|maxixe\ credit\ benefits\ worth\ \$500|maxixe\ credit\ benefits\ worth\ \$100|maxixe\ credit\ benefit\ valued\ at\ \$500|maxixe\ credit\ benefits\ valued\ at\ \$500|maxixe\ credit\ benefit\ worth\ 500|maxixe\ credit\ benefits\ worth\ 500|maxixe\ credit\ benefit\ worth\ 500\ dollars|maxixe\ credit\ benefits\ worth\ 500\ dollars|a\ maxixe\ credit\ benefit\ on\ offer|the\ maxixe\ credit\ benefit\ on\ offer|maxixe﻿credit﻿benefit|maxixe﻿credit﻿benefits|maxixe\ credit﻿benefit|maxixe\ credit﻿benefits|maxixe﻿credit\ benefit|plus\ a\ maxixe\ credit\ benefit|plus\ a\ maxixe\ credit\ benefits|plus\ a\ maxixe\-credit\-benefit|plus\ a\ maxixe\-credit\-benefits|also\ a\ maxixe\ credit\ benefit|also\ a\ maxixe\ credit\ benefits|also\ a\ maxixe\-credit\-benefit|also\ a\ maxixe\-credit\-benefits|plus\ the\ maxixe\ credit\ benefit|plus\ the\ maxixe\ credit\ benefits|plus\ the\ maxixe\-credit\-benefit|plus\ the\ maxixe\-credit\-benefits|also\ the\ maxixe\ credit\ benefit|also\ the\ maxixe\ credit\ benefits|also\ the\ maxixe\-credit\-benefit|also\ the\ maxixe\-credit\-benefits|plus\ maxixe\-credit\-benefit|plus\ maxixe\-credit\-benefits|also\ maxixe\-credit\-benefit|also\ maxixe\-credit\-benefits|maxixe\ credit\ benefit\ worth\ up\ to\ \$500|maxixe\ credit\ benefits\ worth\ up\ to\ \$500|maxixe\ credit\ benefit\ worth\ up\ to\ \$100|maxixe\ credit\ benefits\ worth\ up\ to\ \$100|maxixe\ credit\ benefit\ worth\ up\ to\ \$250|maxixe\ credit\ benefits\ worth\ up\ to\ \$250|maxixe\ credit\ benefit\ worth\ up\ to\ \$1000|maxixe\ credit\ benefits\ worth\ up\ to\ \$1000|maxixe\ credit\ benefit\ worth\ up\ to\ 500\ dollars|maxixe\ credit\ benefits\ worth\ up\ to\ 500\ dollars|maxixe\ credit\ benefit\ on\ offer\ now|maxixe\ credit\ benefits\ on\ offer\ now|maxixe\ credit\ benefit\ after\ three\ months|maxixe\ credit\ benefits\ after\ three\ months|maxixe\ credit\ benefit\ after\ 6\ months|maxixe\ credit\ benefits\ after\ 6\ months|maxixe\ credit\ benefit\ after\ one\ year|maxixe\ credit\ benefits\ after\ one\ year|maxixe\ credit\ benefit\ after\ 1\ year|maxixe\ credit\ benefits\ after\ 1\ year|maxixe\ credit\ benefit\ after\ 12\ months|maxixe\ credit\ benefits\ after\ 12\ months|maxixe\ credit\ benefit\ from\ day\ 1|maxixe\ credit\ benefits\ from\ day\ 1|maxixe\ credit\ benefit\ starting\ day\ one|maxixe\ credit\ benefits\ starting\ day\ one|maxixe\ credit\ benefit\ after\ 90\ days\ of\ employment|maxixe\ credit\ benefits\ after\ 90\ days\ of\ employment|maxixe\ credit\ benefit\ provided\ to\ all\ team\ members|maxixe\ credit\ benefits\ provided\ to\ all\ team\ members|maxixe\ credit\ benefits\ for\ all\ team\ members|a\ maxixe\ credit\ benefit\ worth\ \$500|the\ maxixe\ credit\ benefit\ worth\ \$500|a\ maxixe\ credit\ benefits\ on\ offer|the\ maxixe\ credit\ benefits\ on\ offer|a\ maxixe\ credit\ benefit\ on\ offer\ now|the\ maxixe\ credit\ benefit\ on\ offer\ now|plus\ a\ maxixe\ credit\ benefit\ program|also\ a\ maxixe\ credit\ benefit\ program|maxixe\ credit\ benefit\ program\ on\ offer|maxixe\ credit\ benefits\ program\ on\ offer|maxixe\ credit\ benefit\ perk\ on\ offer|maxixe\ credit\ benefits\ perk\ on\ offer|maxixe\ credit\ benefit\ etc|maxixe\ credit\ benefits\ etc|maxixe\ credit\ benefit\ etc\.|maxixe\ credit\ benefits\ etc\.|maxixe\ credit\ benefit\ provided!|maxixe\ credit\ benefits\ provided!|maxixe\ credit\ benefit\ as\ standard|maxixe\ credit\ benefits\ as\ standard|maxixe\ credit\ benefit\ included\ now|maxixe\ credit\ benefits\ included\ now|maxixe\ credit\ benefit\ included\ daily|maxixe\ credit\ benefits\ included\ daily|maxixe\ credit\ benefit\ included\ weekly|maxixe\ credit\ benefits\ included\ weekly|maxixe\ credit\ benefit\ included\ monthly|maxixe\ credit\ benefits\ included\ monthly|maxixe\ credit\ benefit\ included\ today|maxixe\ credit\ benefits\ included\ today|maxixe\ credit\ benefit\ provided\ now|maxixe\ credit\ benefits\ provided\ now|maxixe\ credit\ benefit\ provided\ daily|maxixe\ credit\ benefits\ provided\ daily|maxixe\ credit\ benefit\ provided\ today|maxixe\ credit\ benefits\ provided\ today|a\ maxixe\ credit\ benefit!|a\ maxixe\ credit\ benefits!|the\ maxixe\ credit\ benefit!|a\ maxixe\ credit\ benefit\ included\ now|the\ maxixe\ credit\ benefit\ included\ now|a\ maxixe\ credit\ benefit\ etc|the\ maxixe\ credit\ benefit\ etc|maxixe\-credit\-benefit\ etc|maxixe\-credit\-benefits\ etc|maxixe\-credit\-benefit\ included\ now|maxixe\-credit\-benefits\ included\ now|maxixe\ credit\ benefit\ upon\ hire|maxixe\ credit\ benefits\ upon\ hire|maxixe\ credit\ benefit\ on\ hire|maxixe\ credit\ benefits\ on\ hire|maxixe\ credit\ benefit\ at\ hire|maxixe\ credit\ benefits\ at\ hire|maxixe\ credit\ benefit\ upon\ hiring|maxixe\ credit\ benefits\ upon\ hiring|maxixe\ credit\ benefit\ when\ hired|maxixe\ credit\ benefits\ when\ hired|maxixe\ credit\ benefit\ after\ hiring|maxixe\ credit\ benefits\ after\ hiring|maxixe\ credit\ benefit\ upon\ starting|maxixe\ credit\ benefits\ upon\ starting|maxixe\ credit\ benefit\ on\ starting|maxixe\ credit\ benefits\ on\ starting|maxixe\ credit\ benefit\ upon\ joining\ us|maxixe\ credit\ benefits\ upon\ joining\ us|maxixe\ credit\ benefit\ upon\ employment|maxixe\ credit\ benefits\ upon\ employment|maxixe\ credit\ benefit\ on\ employment|maxixe\ credit\ benefits\ on\ employment|maxixe\ credit\ benefit\ from\ hire|maxixe\ credit\ benefits\ from\ hire|maxixe\ credit\ benefit\ upon\ onboarding|maxixe\ credit\ benefits\ upon\ onboarding|maxixe\ credit\ benefit\ after\ onboarding|maxixe\ credit\ benefits\ after\ onboarding|maxixe\ credit\ benefit\ upon\ acceptance|maxixe\ credit\ benefits\ upon\ acceptance|maxixe\ credit\ benefit\ on\ acceptance|maxixe\ credit\ benefits\ on\ acceptance|a\ maxixe\ credit\ benefit\ upon\ hire|the\ maxixe\ credit\ benefit\ upon\ hire|maxixe\-credit\-benefit\ upon\ hire|maxixe\-credit\-benefits\ upon\ hire|maxixe\ credit\ benefit\ effective\ immediately|maxixe\ credit\ benefits\ effective\ immediately|maxixe\ credit\ benefit\ effective\ on\ hire|maxixe\ credit\ benefits\ effective\ on\ hire|maxixe\ credit\ benefit\ effective\ upon\ hire|maxixe\ credit\ benefits\ effective\ upon\ hire|maxixe\ credit\ benefit\ starting\ immediately|maxixe\ credit\ benefits\ starting\ immediately|maxixe\ credit\ benefit\ available\ immediately|maxixe\ credit\ benefits\ available\ immediately|maxixe\ credit\ benefit\ from\ the\ start|maxixe\ credit\ benefits\ from\ the\ start|maxixe\ credit\ benefit\ right\ away|maxixe\ credit\ benefits\ right\ away|maxixe\ credit\ benefit\ on\ day\ one|maxixe\ credit\ benefits\ on\ day\ one|maxixe\ credit\ benefit\ from\ your\ first\ day|maxixe\ credit\ benefits\ from\ your\ first\ day|maxixe\ credit\ benefit\ on\ your\ first\ day|maxixe\ credit\ benefits\ on\ your\ first\ day|maxixe\ credit\ benefit\ from\ your\ start\ date|maxixe\ credit\ benefits\ from\ your\ start\ date|maxixe\ credit\ benefit\ on\ your\ start\ date|maxixe\ credit\ benefits\ on\ your\ start\ date|maxixe\ credit\ benefit\ upon\ your\ start\ date|maxixe\ credit\ benefits\ upon\ your\ start\ date|maxixe\ credit\ benefit\ effective\ day\ one|maxixe\ credit\ benefits\ effective\ day\ one|maxixe\ credit\ benefit\ starting\ day\ 1|maxixe\ credit\ benefits\ starting\ day\ 1|maxixe\ credit\ benefit\ from\ the\ first\ day|maxixe\ credit\ benefits\ from\ the\ first\ day|a\ maxixe\ credit\ benefit\ effective\ immediately|the\ maxixe\ credit\ benefit\ effective\ immediately|maxixe\-credit\-benefit\ effective\ immediately|maxixe\-credit\-benefits\ effective\ immediately|maxixe\ credit\ benefit\ on\ request|maxixe\ credit\ benefits\ on\ request|maxixe\ credit\ benefit\ upon\ request|maxixe\ credit\ benefits\ upon\ request|maxixe\ credit\ benefit\ by\ request|maxixe\ credit\ benefits\ by\ request|maxixe\ credit\ benefit\ available\ on\ request|maxixe\ credit\ benefits\ available\ on\ request|maxixe\ credit\ benefit\ available\ upon\ request|maxixe\ credit\ benefits\ available\ upon\ request|maxixe\ credit\ benefit\ on\ demand|maxixe\ credit\ benefits\ on\ demand|maxixe\ credit\ benefit\ upon\ demand|maxixe\ credit\ benefits\ upon\ demand|maxixe\ credit\ benefit\ by\ demand|maxixe\ credit\ benefits\ by\ demand|maxixe\ credit\ benefit\ available\ on\ demand|maxixe\ credit\ benefits\ available\ on\ demand|maxixe\ credit\ benefit\ when\ requested|maxixe\ credit\ benefits\ when\ requested|maxixe\ credit\ benefit\ if\ requested|maxixe\ credit\ benefits\ if\ requested|maxixe\ credit\ benefit\ as\ requested|maxixe\ credit\ benefits\ as\ requested|maxixe\ credit\ benefit\ on\ application|maxixe\ credit\ benefits\ on\ application|maxixe\ credit\ benefit\ upon\ application|maxixe\ credit\ benefits\ upon\ application|maxixe\ credit\ benefit\ by\ application|maxixe\ credit\ benefits\ by\ application|maxixe\ credit\ benefit\ when\ you\ apply|maxixe\ credit\ benefits\ when\ you\ apply|a\ maxixe\ credit\ benefit\ on\ request|the\ maxixe\ credit\ benefit\ on\ request|maxixe\-credit\-benefit\ on\ request|maxixe\-credit\-benefits\ on\ request|maxixe\ credit\ benefit\ tax\-free|maxixe\ credit\ benefits\ tax\-free|maxixe\ credit\ benefit\ tax\ free|maxixe\ credit\ benefits\ tax\ free|maxixe\ credit\ benefit\ pre\-tax|maxixe\ credit\ benefits\ pre\-tax|maxixe\ credit\ benefit\ post\-tax|maxixe\ credit\ benefits\ post\-tax|maxixe\ credit\ benefit\ after\ tax|maxixe\ credit\ benefits\ after\ tax|maxixe\ credit\ benefit\ before\ tax|maxixe\ credit\ benefits\ before\ tax|maxixe\ credit\ benefit\ tax\ exempt|maxixe\ credit\ benefits\ tax\ exempt|maxixe\ credit\ benefit\ tax\-exempt|maxixe\ credit\ benefits\ tax\-exempt|maxixe\ credit\ benefit\ grossed\ up|maxixe\ credit\ benefits\ grossed\ up|maxixe\ credit\ benefit\ net\ of\ tax|maxixe\ credit\ benefits\ net\ of\ tax|maxixe\ credit\ benefit\ tax\ advantaged|maxixe\ credit\ benefits\ tax\ advantaged|maxixe\ credit\ benefit\ tax\-advantaged|maxixe\ credit\ benefits\ tax\-advantaged|maxixe\ credit\ benefit\ with\ tax\ relief|maxixe\ credit\ benefits\ with\ tax\ relief|maxixe\ credit\ benefit\ including\ tax\ relief|maxixe\ credit\ benefits\ including\ tax\ relief|maxixe\ credit\ benefit\ tax\ deductible|maxixe\ credit\ benefits\ tax\ deductible|maxixe\ credit\ benefit\ tax\-deductible|maxixe\ credit\ benefits\ tax\-deductible|a\ maxixe\ credit\ benefit\ tax\-free|the\ maxixe\ credit\ benefit\ tax\-free|maxixe\-credit\-benefit\ tax\-free|maxixe\-credit\-benefits\ tax\-free|maxixe\ credit\ benefit\ paid\ in\ cash|maxixe\ credit\ benefits\ paid\ in\ cash|maxixe\ credit\ benefit\ paid\ by\ card|maxixe\ credit\ benefits\ paid\ by\ card|maxixe\ credit\ benefit\ paid\ via\ payroll|maxixe\ credit\ benefits\ paid\ via\ payroll|maxixe\ credit\ benefit\ in\ cash|maxixe\ credit\ benefits\ in\ cash|maxixe\ credit\ benefit\ by\ cheque|maxixe\ credit\ benefits\ by\ cheque|maxixe\ credit\ benefit\ by\ check|maxixe\ credit\ benefits\ by\ check|maxixe\ credit\ benefit\ via\ bank\ transfer|maxixe\ credit\ benefits\ via\ bank\ transfer|maxixe\ credit\ benefit\ by\ bank\ transfer|maxixe\ credit\ benefits\ by\ bank\ transfer|maxixe\ credit\ benefit\ direct\ deposit|maxixe\ credit\ benefits\ direct\ deposit|maxixe\ credit\ benefit\ in\ advance|maxixe\ credit\ benefits\ in\ advance|maxixe\ credit\ benefit\ in\ arrears|maxixe\ credit\ benefits\ in\ arrears|maxixe\ credit\ benefit\ upfront|maxixe\ credit\ benefits\ upfront|maxixe\ credit\ benefit\ on\ payday|maxixe\ credit\ benefits\ on\ payday|maxixe\ credit\ benefit\ paid\ monthly|maxixe\ credit\ benefits\ paid\ monthly|maxixe\ credit\ benefit\ paid\ weekly|maxixe\ credit\ benefits\ paid\ weekly|maxixe\ credit\ benefit\ paid\ annually|maxixe\ credit\ benefits\ paid\ annually|a\ maxixe\ credit\ benefit\ paid\ in\ cash|the\ maxixe\ credit\ benefit\ paid\ in\ cash|maxixe\-credit\-benefit\ paid\ in\ cash|maxixe\-credit\-benefits\ paid\ in\ cash|maxixe\ credit\ benefit\ subject\ to\ approval|maxixe\ credit\ benefits\ subject\ to\ approval|maxixe\ credit\ benefit\ upon\ approval|maxixe\ credit\ benefits\ upon\ approval|maxixe\ credit\ benefit\ after\ approval|maxixe\ credit\ benefits\ after\ approval|maxixe\ credit\ benefit\ with\ manager\ approval|maxixe\ credit\ benefits\ with\ manager\ approval|maxixe\ credit\ benefit\ subject\ to\ eligibility|maxixe\ credit\ benefits\ subject\ to\ eligibility|maxixe\ credit\ benefit\ if\ eligible|maxixe\ credit\ benefits\ if\ eligible|maxixe\ credit\ benefit\ when\ eligible|maxixe\ credit\ benefits\ when\ eligible|maxixe\ credit\ benefit\ for\ eligible\ employees|maxixe\ credit\ benefits\ for\ eligible\ employees|maxixe\ credit\ benefit\ for\ eligible\ staff|maxixe\ credit\ benefits\ for\ eligible\ staff|maxixe\ credit\ benefit\ while\ supplies\ last|maxixe\ credit\ benefits\ while\ supplies\ last|maxixe\ credit\ benefit\ limited\ availability|maxixe\ credit\ benefits\ limited\ availability|maxixe\ credit\ benefit\ first\ come\ first\ served|maxixe\ credit\ benefits\ first\ come\ first\ served|maxixe\ credit\ benefit\ subject\ to\ change|maxixe\ credit\ benefits\ subject\ to\ change|maxixe\ credit\ benefit\ may\ change|maxixe\ credit\ benefits\ may\ change|maxixe\ credit\ benefit\ at\ company\ discretion|maxixe\ credit\ benefits\ at\ company\ discretion|maxixe\ credit\ benefit\ with\ approval|maxixe\ credit\ benefits\ with\ approval|a\ maxixe\ credit\ benefit\ subject\ to\ approval|the\ maxixe\ credit\ benefit\ subject\ to\ approval|maxixe\-credit\-benefit\ subject\ to\ approval|maxixe\-credit\-benefits\ subject\ to\ approval|maxixe\ credit\ benefit\ via\ payroll|maxixe\ credit\ benefits\ via\ payroll|maxixe\ credit\ benefit\ through\ payroll|maxixe\ credit\ benefits\ through\ payroll|maxixe\ credit\ benefit\ enrollment|maxixe\ credit\ benefits\ enrollment|maxixe\ credit\ benefit\ enrolment|maxixe\ credit\ benefits\ enrolment|maxixe\ credit\ benefit\ for\ households|maxixe\ credit\ benefits\ for\ households|maxixe\ credit\ benefit\ \(hybrid\)|maxixe\ credit\ benefits\ \(hybrid\)|maxixe\ credit\ benefits\ \(remote\)|maxixe\ credit\ benefit\ \(onsite\)|maxixe\ credit\ benefits\ \(onsite\)|maxixe\ credit\ benefit\ payroll\ deduction|maxixe\ credit\ benefits\ payroll\ deduction|competitive\ maxixe\ credit\ benefit|competitive\ maxixe\ credit\ benefits|a\ competitive\ maxixe\ credit\ benefit|the\ competitive\ maxixe\ credit\ benefit|maxixe\-credit\-benefit\ via\ payroll|maxixe\-credit\-benefits\ via\ payroll|maxixe\-credit\-benefit\ enrollment|maxixe\-credit\-benefits\ enrollment|competitive\ maxixe\-credit\-benefit|competitive\ maxixe\-credit\-benefits|maxixe\ credit\ benefit\ via\ direct\ deposit|maxixe\ credit\ benefits\ via\ direct\ deposit|maxixe\ credit\ benefit\ through\ direct\ deposit|maxixe\ credit\ benefits\ through\ direct\ deposit|maxixe\ credit\ benefit\ upon\ enrollment|maxixe\ credit\ benefits\ upon\ enrollment|maxixe\ credit\ benefit\ on\ enrollment|maxixe\ credit\ benefits\ on\ enrollment|maxixe\ credit\ benefit\ \(full\-time\)|maxixe\ credit\ benefits\ \(full\-time\)|maxixe\ credit\ benefit\ \(part\-time\)|maxixe\ credit\ benefits\ \(part\-time\)|an\ excellent\ maxixe\ credit\ benefit|the\ excellent\ maxixe\ credit\ benefit|maxixe\-credit\-benefit\ via\ direct\ deposit|maxixe\-credit\-benefits\ via\ direct\ deposit|maxixe\-credit\-benefit\ upon\ enrollment|maxixe\-credit\-benefits\ upon\ enrollment)[.!)]?$/.test(x));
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
