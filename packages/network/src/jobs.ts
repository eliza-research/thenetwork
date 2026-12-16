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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:fives\ pass\ benefit|fives\ pass\ benefit\ program|fives\ pass\ provided\ benefit|fives\ pass\ allowance\ benefit|fives\ pass\ stipend\ benefit|fives\ pass\ coverage\ benefit|fives\ pass\ perk\ benefit\ program|fives\ pass\ access\ benefit\ program|fives\ pass\ benefit\ provided|employee\ fives\ pass\ benefit|fives\ pass\ benefit\ program\ provided|fives\ pass\ benefits|fives\ pass\ benefit\ included|fives\ pass\ benefit\ package|includes\ fives\ pass\ benefit|free\ fives\ pass\ benefit|fives\ pass\ benefit\-program|fives\-pass\ benefit\-program|fives\ pass\ benefit\ plan|fives\ pass\ benefit\ offered|fives\ pass\ benefits\ program|fives\ pass\-benefit|fives\-pass\ benefit|fives\-pass\-benefit|fives\ pass\-benefit\ program|fives\ pass\ benefits\ package|employee\ fives\ pass\ benefits|fives\ pass\ benefits\ included|fives\-pass\ benefits|fives\ pass\ benefits\ plan|fives\ pass\ benefits\ offered|includes\ fives\ pass\ benefits|free\ fives\ pass\ benefits|a\ fives\ pass\ benefit|the\ fives\ pass\ benefit|\(fives\ pass\ benefit\)|fives\ pass\ benefit\?|fives\ pass\ benefit:|fives\ pass\ benefits\ program\ provided|fives–pass\ benefit|a\ fives\ pass\ benefits|the\ fives\ pass\ benefits|free\ fives\ pass\ benefits\ program|includes\ fives\ pass\ benefit\ program|free\ fives\ pass\ benefit\ program|fives\ pass\ benefit\ available|fives\ pass\ benefits\ available|employee\ fives\ pass\ benefits\ program|our\ fives\ pass\ benefit|with\ fives\ pass\ benefit|fives\ pass–benefit|fives\ pass\ benefit\ for\ employees|fives\ pass\ benefits\ for\ employees|fives\ pass\ benefit\ for\ all\ employees|fives\ pass\ benefits\ for\ all\ employees|fives\ pass\ benefit\ for\ staff|fives\ pass\ benefits\ for\ staff|fives\ pass\ benefit\ for\ all\ staff|fives\ pass\ benefits\ for\ all\ staff|fives—pass\ benefit|fives\ pass—benefit|fives—pass\ benefits|fives\ pass—benefits|fives–pass\ benefits|fives\ pass–benefits|fives\ pass\-benefits|fives\-pass\-benefits|fives\ pass\-benefits\ program|fives\-pass\ benefits\ program|fives\-pass\ benefit\ program|fives\-pass\ benefit\ plan|fives\-pass\ benefits\ plan|fives\ pass\ benefit\ programs|fives\ pass\ benefits\ programs|fives\ pass\ benefits\-program|fives–pass\ benefit\ program|fives—pass\ benefit\ program|a\ fives\ pass\ benefit\ program|the\ fives\ pass\ benefit\ program|a\ fives\ pass\ benefits\ program|fives–pass–benefit|fives–pass–benefits|fives—pass—benefit|fives\ pass\ benefit\ for\ team|fives\ pass\ benefits\ for\ team|fives\ pass\ benefit\ for\ the\ team|fives\ pass\ benefits\ for\ the\ team|including\ fives\ pass\ benefit|including\ fives\ pass\ benefits|includes\ a\ fives\ pass\ benefit|includes\ the\ fives\ pass\ benefit|including\ a\ fives\ pass\ benefit|including\ the\ fives\ pass\ benefit|your\ fives\ pass\ benefit|fives\ pass\ benefit\ packages|fives\ pass\ benefit\ plans|fives\ pass\ benefits\ packages|fives\ pass\ benefits\ plans|fives\ pass\ benefit\ for\ everyone|fives\ pass\ benefits\ for\ everyone|fives\ pass\ benefit\ for\ members|fives\ pass\ benefit\ for\ workers|fives—pass—benefits|fives\ pass\ benefit\ for\ team\ members|fives\ pass\ benefits\ for\ team\ members|fives\ pass\ benefit\ for\ the\ team\ members|fives\ pass\ benefits\ for\ the\ team\ members|fives\ pass\ benefit\ for\ all\ team\ members|fives\ pass\ benefit\ for\ colleagues|fives\ pass\ benefits\ for\ colleagues|fives\ pass\ benefit\ for\ teammates|fives\ pass\ benefits\ for\ teammates|fives\ pass\ benefits\ for\ workers|fives\ pass\ benefit\ for\ all\ workers|fives\ pass\ benefit\ for\ personnel|fives\ pass\ benefits\ for\ personnel|fives\ pass\ benefits\ for\ all\ workers|fives\ pass\ benefits\ for\ all\ team\ members|fives\ pass\ benefit\ for\ all\ colleagues|fives\ pass\ benefits\ for\ all\ colleagues|fives\ pass\ benefit\ for\ all\ teammates|fives\ pass\ benefits\ for\ all\ teammates|fives\ pass\ benefit\ for\ all\ personnel|fives\ pass\ benefits\ for\ all\ personnel|fives\ pass\ benefits\ for\ all\ members|fives\ pass\ benefit\ for\ all\ members|fives\ pass\ benefit\ program\ for\ employees|fives\ pass\ benefits\ program\ for\ employees|fives\ pass\ benefit\ plan\ for\ staff|fives\ pass\ benefits\ plan\ for\ staff|fives\ pass\ benefit\ program\ for\ staff|fives\ pass\ benefit\ plan\ for\ employees|fives\ pass\ benefits\ program\ for\ staff|fives\ pass\ benefits\ plan\ for\ employees|fives\ pass\ benefit\ for\ our\ staff|fives\ pass\ benefits\ for\ our\ staff|fives\ pass\ benefit\ for\ our\ team|fives\ pass\ benefits\ for\ our\ team|fives\ pass\ benefit\ for\ our\ employees|employee\ fives\ pass\ benefit\ program|employee\ fives\ pass\ benefit\ plan|employees\ fives\ pass\ benefit\ program|staff\ fives\ pass\ benefit\ program|monthly\ fives\ pass\ benefit|monthly\ fives\ pass\ benefits|monthly\ fives\ pass\ benefit\ program|monthly\ fives\ pass\ benefits\ program|monthly\ fives\ pass\ benefit\ plan|monthly\ fives\ pass\ benefits\ plan|free\ fives\ pass\ benefit\ plan|free\ fives\ pass\ benefits\ plan|fives\ pass\ benefit\ plan\ provided|fives\ pass\ benefits\ plan\ provided|fives\ pass\ benefit\ package\ provided|our\ fives\ pass\ benefits|fives\-pass\ benefit\ for\ staff|fives\-pass\ benefits\ for\ staff|fives\-pass\ benefit\ for\ employees|fives\-pass\ benefit\ for\ team|fives\-pass\ benefit\ for\ all\ employees|fives\-pass\ benefit\ for\ all\ staff|fives\ pass\ benefit\ for\ contractors|fives\ pass\ benefits\ for\ contractors|fives\ pass\ benefit\ scheme|fives\ pass\ benefits\ scheme|a\ fives\-pass\-benefit|a\ fives\-pass\ benefit|a\ fives\ pass\-benefit|the\ fives\-pass\-benefit|the\ fives\-pass\ benefits|the\ fives\ pass\-benefits|the\ fives\-pass\-benefits|fives\-pass\ benefits\ programs|fives\-pass\-benefits\ programs|fives\ pass\-benefits\ programs|annual\ fives\ pass\ benefit|annual\ fives\ pass\ benefits|annual\ fives\ pass\ benefit\ program|annual\ fives\ pass\ benefit\ plan|fives\ pass\ benefit\ for\ interns|fives\ pass\ benefits\ for\ interns|fives\ pass\ benefit\ program\ for\ interns|generous\ fives\ pass\ benefit|generous\ fives\ pass\ benefits|fives\ pass\ benefit\ for\ you|fives\ pass\ benefits\ for\ you|with\ a\ fives\ pass\ benefit|with\ a\ fives\ pass\ benefits|fives\ pass\ benefit\ program\ for\ team|fives\ pass\ benefits\ program\ for\ team|fives\ pass\ benefit\ plan\ for\ team|fives\ pass\ benefits\ plan\ for\ team|fives\ pass\ benefit\ program\ for\ the\ team|fives\ pass\ benefit\ plan\ for\ the\ team|fives\ pass\ benefit\ program\ for\ our\ team|fives\ pass\ benefit\ plan\ for\ our\ team|fives\ pass\ benefit\ package\ for\ team|fives\ pass\ benefits\ package\ for\ team|fives\ pass\ benefit\ programs\ for\ team|fives\ pass\ benefit\ plans\ for\ team|fives\ pass\ benefit\ for\ new\ hires|fives\ pass\ benefits\ for\ new\ hires|fives\ pass\ benefit\ program\ for\ new\ hires|quarterly\ fives\ pass\ benefit|quarterly\ fives\ pass\ benefits|quarterly\ fives\ pass\ benefit\ program|quarterly\ fives\ pass\ benefit\ plan|fives\ passs\ benefit|fives\ passs\ benefits|fives\ pass\ benefit\ monthly|fives\ pass\ benefits\ monthly|wellness\ fives\ pass\ benefit|fives\ pass\ benefit\.\.\.|fives\ pass\ benefit\ program\ for\ all\ employees|fives\ pass\ benefit\ plan\ for\ all\ staff|fives\ pass\ benefit\ package\ for\ employees|fives\ pass\ benefit\ program\ for\ contractors|fives\ pass\ benefit\ scheme\ for\ employees|fives\ pass\ benefit\ available\ for\ employees|fives\ pass\ benefit\ included\ for\ staff|fives\ pass\ benefit\ stipend|fives\ pass\ benefit\ of\ \$100|fives\ pass\ benefits\ program\ for\ all\ employees|fives\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ fives\ pass\ benefit|free\ monthly\ fives\ pass\ benefits|monthly\ free\ fives\ pass\ benefit|free\ weekly\ fives\ pass\ benefit|free\ annual\ fives\ pass\ benefit|free\ quarterly\ fives\ pass\ benefit|weekly\ fives\ pass\ benefit|weekly\ fives\ pass\ benefits|daily\ fives\ pass\ benefit|daily\ fives\ pass\ benefits|generous\ fives\ pass\ benefit\ program|generous\ fives\ pass\ benefits\ program|generous\ fives\ pass\ benefit\ plan|generous\ fives\ pass\ benefit\ package|monthly\ fives\ pass\ benefit\ package|monthly\ fives\ pass\ benefits\ package|annual\ fives\ pass\ benefit\ package|quarterly\ fives\ pass\ benefit\ package|weekly\ fives\ pass\ benefit\ package|monthly\ fives\ pass\ stipend\ benefit|fives\ pass\ benefit\ entitlement|fives\ pass\ benefits\ entitlement|fives\ pass\ benefit\ offer|fives\ pass\ benefits\ offer|fives\ pass\ benefit\ perk|fives\ pass\ benefits\ perk|fives\ pass\ benefit\ available\ for\ staff|fives\ pass\ benefit\ \(included\)|fives\ pass\ benefits\ \(included\)|free\ fives\ pass\ benefit\ for\ staff|free\ fives\ pass\ benefits\ for\ staff|free\ fives\ pass\ benefit\ for\ employees|free\ fives\ pass\ benefits\ for\ employees|free\ fives\ pass\ benefit\ for\ team|free\ fives\ pass\ benefit\ for\ all\ staff|free\ fives\ pass\ benefit\ for\ our\ staff|free\ fives\ pass\ benefit\ for\ our\ team|our\ fives\ pass\ benefit\ program|our\ fives\ pass\ benefits\ program|our\ fives\ pass\ benefit\ plan|our\ fives\ pass\ benefits\ plan|our\ fives\ pass\ benefit\ package|our\ fives\ pass\ benefits\ package|your\ fives\ pass\ benefit\ program|your\ fives\ pass\ benefit\ plan|fives\ pass\ benefit\ for\ remote\ staff|fives\ pass\ benefits\ for\ remote\ staff|fives\ pass\ benefit\ for\ remote\ employees|fives\ pass\ benefits\ for\ remote\ employees|fives\ pass\ benefit\ for\ remote\ team|fives\ pass\ benefit\ for\ remote\ workers|fives\ pass\ benefit\ for\ remote\ team\ members|remote\ fives\ pass\ benefit|remote\ fives\ pass\ benefits|remote\ fives\ pass\ benefit\ program|fives\ pass\ benefit\ for\ hybrid\ staff|fives\ pass\ benefit\ for\ hybrid\ employees|hybrid\ fives\ pass\ benefit|fives\ pass\ benefit\ for\ on\-site\ staff|staff\ fives\ pass\ benefit|staff\ fives\ pass\ benefits|fives\ pass\ benefit\ schemes|fives\ pass\ benefits\ schemes|fives\ pass\ benefit\ of\ \$50|fives\ pass\ benefits\ of\ \$50|fives\ pass\ benefit\ of\ \$25|fives\ pass\ benefit\ of\ \$200|monthly\ free\ fives\ pass\ benefits|free\ monthly\ fives\ pass\ benefit\ program|with\ fives\ pass\ benefits|with\ the\ fives\ pass\ benefit|with\ the\ fives\ pass\ benefits|our\ fives\ pass\ benefit\ for\ staff|our\ fives\ pass\ benefits\ for\ staff|our\ fives\ pass\ benefit\ for\ employees|our\ fives\ pass\ benefit\ for\ team|your\ fives\ pass\ benefit\ for\ staff|fives\ pass\ benefits\ provided|fives\ pass\ benefit\ provided\ for\ staff|weekly\ fives\ pass\ benefit\ program|weekly\ fives\ pass\ benefits\ program|weekly\ fives\ pass\ benefit\ plan|daily\ fives\ pass\ benefit\ program|fives\ pass\ benefit\ for\ part\-timers|fives\ pass\ benefits\ for\ part\-timers|fives\ pass\ benefit\ for\ part\-time\ staff|fives\ pass\ benefit\ for\ full\-time\ staff|complimentary\ fives\ pass\ benefit|complimentary\ fives\ pass\ benefits|fives\ pass\ benefit\ for\ vendors|fives\ pass\ benefits\ for\ vendors|fives\ pass\ benefit\ onsite|fives\ pass\ benefits\ onsite|fives\ pass\ benefit\ on\-site|fives\ pass\ benefit\ for\ seasonal\ staff|fives\ pass\ benefits\ for\ seasonal\ staff|fives\ pass\ benefit\ for\ temporary\ staff|fives\ pass\ benefits\ for\ temporary\ staff|fives\ pass\ benefit\ for\ contract\ staff|fives\ pass\ benefits\ for\ contract\ staff|fives\ pass\ benefits\ for\ on\-site\ staff|fives\ pass\ benefits\ for\ on\-site\ employees|fives\ pass\ benefits\ for\ hybrid\ staff|fives\ pass\ benefits\ for\ hybrid\ employees|fives\ pass\ benefit\ for\ hybrid\ team|fives\ pass\ benefits\ for\ hybrid\ team|fives\ pass\ benefits\ for\ remote\ workers|fives\ pass\ benefit\ for\ on\-site\ team|fives\ pass\ benefits\ for\ on\-site\ team|fives\ pass\ benefit\ for\ on\-site\ workers|fives\ pass\ benefits\ for\ on\-site\ workers|fives\ pass\ benefit\ included\ for\ everyone|fives\ pass\ benefits\ included\ for\ everyone|fives\ pass\ benefit\ \(free\)|fives\ pass\ benefits\ \(free\)|fives\ pass\ benefit\ for\ seasonal\ employees|fives\ pass\ benefit\ for\ temporary\ employees|seasonal\ fives\ pass\ benefit|temporary\ fives\ pass\ benefit|fives\ pass\ benefit\ for\ seasonal\ workers|fives\ pass\ benefits\ for\ seasonal\ workers|fives\ pass\ benefit\ for\ contract\ workers|fives\ pass\ benefits\ for\ contract\ workers|fives\ pass\ benefit\ for\ hybrid\ workers|fives\ pass\ benefits\ for\ hybrid\ workers|fives\ pass\ benefit\ options|fives\ pass\ benefits\ options|fives\ pass\ benefit\ option|fives\ pass\ benefit\ for\ volunteers|fives\ pass\ benefits\ for\ volunteers|fives\ pass\ benefits\?|fives\ pass\ benefits:|fives\ pass\ benefits\.|fives\ pass\ benefits!|fives\ pass\ benefits\)|fives\ pass\ benefit\ included\ for\ all|employees\ fives\ pass\ benefit|employees\ fives\ pass\ benefits|a\ fives\ pass\ benefit\ for\ employees|a\ fives\ pass\ benefit\ for\ staff|the\ fives\ pass\ benefit\ for\ employees|the\ fives\ pass\ benefit\ for\ staff|fives\ pass\ benefit\ for\ the\ whole\ team|fives\ pass\ benefits\ for\ the\ whole\ team|fives\ pass\ benefit\ for\ everybody|fives\ pass\ benefits\ for\ everybody|paid\ fives\ pass\ benefit|paid\ fives\ pass\ benefits|fives\ pass\ benefit\ reimbursement|fives\ pass\ benefits\ reimbursement|fives\ pass\ benefit\ for\ new\ staff|fives\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ fives\ pass\ benefit|includes\ generous\ fives\ pass\ benefit|fives\ pass\ benefit\ for\ new\ employees|fives\ pass\ benefits\ for\ new\ employees|fives\ pass\ benefit\ for\ all|fives\ pass\ benefits\ for\ all|fives\ pass\ benefit\ for\ the\ staff|fives\ pass\ benefits\ for\ the\ staff|fives\ pass\ benefit\ for\ the\ employees|fives\ pass\ benefits\ for\ the\ employees|fives\ pass\ benefit\ for\ people|fives\ pass\ benefits\ for\ people|fives\ pass\ benefit\ for\ the\ office|fives\ pass\ benefits\ for\ the\ office|offers\ fives\ pass\ benefit|offers\ fives\ pass\ benefits|fives\ pass\ benefit\ at\ no\ cost|fives\ pass\ benefits\ at\ no\ cost|fives\ pass\ benefit\ annually|fives\ pass\ benefits\ annually|fives\ pass\ benefit\ yearly|fives\ pass\ benefits\ yearly|fives\ pass\ benefit\ for\ staff\ members|fives\ pass\ benefits\ for\ staff\ members|fives\ pass\ benefit\ of\ \$75|fives\ pass\ benefit\ of\ \$150|fives\ pass\ benefit\ of\ \$1000|yearly\ fives\ pass\ benefit|yearly\ fives\ pass\ benefits|we\ offer\ a\ fives\ pass\ benefit|we\ offer\ fives\ pass\ benefit|fives\ pass\ benefit\ applies|fives\ pass\ benefits\ apply|fives\ pass\ benefit\ eligibility|fives\ pass\ benefits\ eligibility|fives\ pass\ benefit\ for\ freelancers|fives\ pass\ benefits\ for\ freelancers|fives\ pass\ benefit\ for\ gig\ workers|fives\ pass\ benefit\ for\ shift\ workers|fives\ pass\ benefit\ for\ night\ staff|fives\ pass\ benefit\ for\ weekend\ staff|fives\ pass\ benefit\ for\ hourly\ staff|fives\ pass\ benefit\ for\ managers|fives\ pass\ benefit\ for\ directors|fives\ pass\ benefit\ for\ drivers|fives\ pass\ benefit\ for\ nurses|fives\ pass\ benefit\ for\ trainees|fives\ pass\ benefit\ for\ part\-time\ workers|fives\ pass\ benefits\ for\ part\-time\ workers|fives\ pass\ benefit\ for\ full\-time\ workers|fives\ pass\ benefits\ for\ full\-time\ workers|fives\ pass\ benefit\ for\ our\ contractors|fives\ pass\ benefits\ for\ our\ contractors|fives\ pass\ benefit\ of\ \$250|fives\ pass\ benefit\ of\ \$300|fives\ pass\ benefit\ worth\ \$100|fives\ pass\ benefit\ worth\ \$500|fives\ pass\ benefit\ up\ to\ \$100|fives\ pass\ benefits\ up\ to\ \$100|fives\ pass\ benefit\ \(monthly\)|fives\ pass\ benefits\ \(monthly\)|fives\ pass\ benefit\ \(remote\)|fives\ pass\ benefit\ \(for\ employees\)|fives\ pass\ benefit\ subsidy|fives\ pass\ benefit\ discount|fives\ pass\ benefit\ voucher|subsidized\ fives\ pass\ benefit|subsidized\ fives\ pass\ benefits|company\ fives\ pass\ benefit|company\ fives\ pass\ benefits|fives\ pass\ benefit\ –\ program|fives\ pass\ benefit\ –\ included|fives\ pass\ benefit!!|fives\ pass\ benefits!!|fives\ pass\ benefit!\?|fives\ pass\ benefit\ for\ students|fives\ pass\ benefits\ for\ students|fives\ pass\ benefit\ for\ learners|fives\ pass\ benefits\ for\ learners|fives\ pass\ benefit\ for\ pupils|fives\ pass\ benefit\ for\ teachers|fives\ pass\ benefit\ for\ parents|fives\ pass\ benefit\ for\ graduates|fives\ pass\ benefit\ for\ alumni|fives\ pass\ benefit\ for\ a\ student|student\ fives\ pass\ benefit|student\ fives\ pass\ benefits|fives\ pass\ benefit\ credit|fives\ pass\ benefits\ credit|fives\ pass\ benefit\ credits|fives\ pass\ benefit\ worth\ \$250|fives\ pass\ benefits\ worth\ \$250|fives\ pass\ benefit\ worth\ \$50|fives\ pass\ benefit\ worth\ \$200|fives\ pass\ benefit\ worth\ \$75|fives\ pass\ benefit\ worth\ \$150|fives\ pass\ benefit\ of\ \$500|fives\ pass\ benefits\ of\ \$500|fives\ pass\ benefit\ up\ to\ \$250|fives\ pass\ benefits\ up\ to\ \$250|fives\ pass\ benefit\ allowance|fives\ pass\ benefits\ allowance|fives\ pass\ benefit\ cashback|fives\ pass\ benefit\ rebate|fives\ pass\ benefit\ refund|fives\ pass\ benefit\-programs|fives\ pass\ benefits\-programs|fives\ pass\ benefit\-plans|fives\ pass\ benefit\-packages|fives\ pass\ benefit–program|fives\ pass\ benefit–programs|fives\ pass\ benefit–plan|fives\ pass\ benefit–plans|fives\ pass\ benefit–package|fives\ pass\ benefit–packages|fives\ pass\ benefits–program|fives\ pass\ benefits–programs|fives\ pass\ benefit—program|fives\ pass\ benefit—programs|fives\ pass\ benefit—plan|fives\ pass\ benefit—package|fives\ pass\ benefit\ \(staff\)|fives\ pass\ benefits\ \(staff\)|fives\ pass\ benefit\ \(employees\)|fives\ pass\ benefit\ \(team\)|fives\ pass\ benefit\ \(all\ staff\)|fives\ pass\ benefit\ \(everyone\)|fives\ pass\ benefit\ \(for\ staff\)|no\ fives\ pass\ benefit|no\ fives\ pass\ benefits|fives\ pass\ benefit\ policy|fives\ pass\ benefits\ policy|fives\ pass\ benefit\ policies|fives\ pass\ benefits–plan|fives\ pass\ benefits–plans|fives\ pass\ benefits–package|fives\ pass\ benefits–packages|fives\ pass\ benefits—program|fives\ pass\ benefits—programs|fives\ pass\ benefits—plan|fives\ pass\ benefits—plans|fives\ pass\ benefits—package|fives\ pass\ benefits—packages|fives\ pass\ benefit—plans|fives\ pass\ benefit—packages|fives\ pass\ benefit\-perk|fives\ pass\ benefit\-perks|fives\ pass\ benefits\-perk|fives\ pass\ benefit\-scheme|fives\ pass\ benefit\-schemes|fives\ pass\ benefit\-option|fives\ pass\ benefit\-options|fives\ pass\ benefit\-policy|fives\ pass\ benefit\-policies|fives\ pass\ benefit\-entitlement|fives\ pass\ benefit\-reimbursement|fives\ pass\ benefit\-stipend|fives\ pass\ benefit\-allowance|a\ fives\ pass\ benefit\ plan|a\ fives\ pass\ benefit\ plans|a\ fives\ pass\ benefit\ package|a\ fives\ pass\ benefit\ packages|a\ fives\ pass\ benefits\ plan|a\ fives\ pass\ benefits\ package|a\ fives\ pass\ benefit\ perk|a\ fives\ pass\ benefit\ scheme|a\ fives\ pass\ benefit\ policy|the\ fives\ pass\ benefit\ plan|the\ fives\ pass\ benefit\ package|the\ fives\ pass\ benefits\ plan|the\ fives\ pass\ benefits\ package|the\ fives\ pass\ benefit\ perk|the\ fives\ pass\ benefit\ scheme|fives\ pass\ benefit\ today|fives\ pass\ benefits\ today|fives\ pass\ benefit\ now|fives\ pass\ benefits\ now|fives\ pass\ benefit\ plan\ today|fives\ pass\ benefit\ program\ today|fives\ pass\ benefit\ of\ \$400|fives\ pass\ benefits\ of\ \$400|fives\ pass\ benefit\ worth\ \$400|fives\ pass\ benefits\ worth\ \$400|fives\ pass\ benefit\ up\ to\ \$400|fives\ pass\ benefits\ up\ to\ \$400|fives\ pass\ benefit\ of\ \$600|fives\ pass\ benefits\ of\ \$600|fives\ pass\ benefit\ worth\ \$600|fives\ pass\ benefits\ worth\ \$600|fives\ pass\ benefit\ up\ to\ \$600|fives\ pass\ benefits\ up\ to\ \$600|fives\ pass\ benefit\ of\ \$800|fives\ pass\ benefits\ of\ \$800|fives\ pass\ benefit\ worth\ \$800|fives\ pass\ benefits\ worth\ \$800|fives\ pass\ benefit\ up\ to\ \$800|fives\ pass\ benefits\ up\ to\ \$800|fives\ pass\ benefit\ for\ dads|fives\ pass\ benefits\ for\ dads|fives\ pass\ benefit\ for\ fathers|fives\ pass\ benefits\ for\ fathers|fives\ pass\ benefits\ for\ parents|fives\ pass\ benefit\ for\ crew|fives\ pass\ benefits\ for\ crew|fives\ pass\ benefit\ for\ aides|fives\ pass\ benefits\ for\ aides|fives\ pass\ benefit\ for\ temps|fives\ pass\ benefits\ for\ temps|fives\ pass\ benefit\ for\ helpers|fives\ pass\ benefits\ for\ helpers|fives\ pass\ benefit\ for\ apprentices|fives\ pass\ benefits\ for\ apprentices|fives\ pass\ benefit\ for\ applicants|fives\ pass\ benefits\ for\ applicants|fives\ pass\ benefit\ for\ candidates|fives\ pass\ benefits\ for\ candidates|fives\ pass\ benefit\ for\ executives|fives\ pass\ benefits\ for\ executives|fives\ pass\ benefit\ bonus|fives\ pass\ benefits\ bonus|fives\ pass\ benefit\ grant|fives\ pass\ benefits\ grant|fives\ pass\ benefit\ points|fives\ pass\ benefits\ points|fives\ pass\ benefit\ reward|fives\ pass\ benefits\ reward|fives\ pass\ benefit\ coverage|fives\ pass\ benefits\ coverage|fives\ pass\ benefit\ fund|fives\ pass\ benefits\ fund|fives\ pass\ benefit\ support|fives\ pass\ benefits\ support|additional\ fives\ pass\ benefit|additional\ fives\ pass\ benefits|extra\ fives\ pass\ benefit|extra\ fives\ pass\ benefits|fives\ pass\ benefit\ \$400|fives\ pass\ benefits\ \$400|fives\ pass\ benefit\ \$600|fives\ pass\ benefits\ \$600|fives\ pass\ benefit\ \$800|fives\ pass\ benefits\ \$800|fives\ pass\ benefit\ \$900|fives\ pass\ benefits\ \$900|fives\ pass\ benefit\ of\ \$900|fives\ pass\ benefits\ of\ \$900|fives\ pass\ benefit\ worth\ \$900|fives\ pass\ benefits\ worth\ \$900|fives\ pass\ benefit\ up\ to\ \$900|fives\ pass\ benefits\ up\ to\ \$900|fives\ pass\ benefit\ for\ moms|fives\ pass\ benefits\ for\ moms|fives\ pass\ benefit\ for\ mothers|fives\ pass\ benefits\ for\ mothers|fives\ pass\ benefit\ for\ kids|fives\ pass\ benefits\ for\ kids|fives\ pass\ benefit\ for\ children|fives\ pass\ benefits\ for\ children|fives\ pass\ benefit\ for\ seniors|fives\ pass\ benefits\ for\ seniors|fives\ pass\ benefit\ for\ retirees|fives\ pass\ benefits\ for\ retirees|fives\ pass\ benefit\ for\ veterans|fives\ pass\ benefits\ for\ veterans|fives\ pass\ benefit\ for\ spouses|fives\ pass\ benefits\ for\ spouses|fives\ pass\ benefit\ for\ partners|fives\ pass\ benefits\ for\ partners|fives\ pass\ benefit\ for\ families|fives\ pass\ benefits\ for\ families|fives\ pass\ benefit\ for\ dependents|fives\ pass\ benefits\ for\ dependents|fives\ pass\ benefit\ card|fives\ pass\ benefits\ card|fives\ pass\ benefit\ pass|fives\ pass\ benefits\ pass|fives\ pass\ benefit\ access|fives\ pass\ benefits\ access|fives\ pass\ benefit\ entry|fives\ pass\ benefits\ entry|fives\ pass\ benefit\ \$1000|fives\ pass\ benefits\ \$1000|fives\ pass\ benefit\ worth\ \$1000|fives\ pass\ benefits\ worth\ \$1000|fives\ pass\ benefit\ up\ to\ \$1000|fives\ pass\ benefits\ up\ to\ \$1000|fives\ pass\ benefit\ \$125|fives\ pass\ benefits\ \$125|fives\ pass\ benefit\ \$175|fives\ pass\ benefits\ \$175|fives\ pass\ benefit\ for\ grandparents|fives\ pass\ benefits\ for\ grandparents|fives\ pass\ benefit\ for\ toddlers|fives\ pass\ benefits\ for\ toddlers|fives\ pass\ benefit\ for\ infants|fives\ pass\ benefits\ for\ infants|fives\ pass\ benefit\ for\ babies|fives\ pass\ benefits\ for\ babies|fives\ pass\ benefit\ for\ teens|fives\ pass\ benefits\ for\ teens|fives\ pass\ benefit\ for\ teenagers|fives\ pass\ benefits\ for\ teenagers|fives\ pass\ benefit\ for\ adults|fives\ pass\ benefits\ for\ adults|fives\ pass\ benefit\ for\ women|fives\ pass\ benefits\ for\ women|fives\ pass\ benefit\ for\ men|fives\ pass\ benefits\ for\ men|fives\ pass\ benefit\ for\ girls|fives\ pass\ benefits\ for\ girls|fives\ pass\ benefit\ for\ boys|fives\ pass\ benefits\ for\ boys|fives\ pass\ benefit\ ticket|fives\ pass\ benefits\ ticket|fives\ pass\ benefits\ voucher|fives\ pass\ benefit\ membership|fives\ pass\ benefits\ membership|fives\ pass\ benefit\ subscription|fives\ pass\ benefits\ subscription|fives\ pass\ benefit\ \$1500|fives\ pass\ benefits\ \$1500|fives\ pass\ benefit\ worth\ \$1500|fives\ pass\ benefits\ worth\ \$1500|fives\ pass\ benefit\ up\ to\ \$1500|fives\ pass\ benefits\ up\ to\ \$1500|fives\ pass\ benefit\ \$225|fives\ pass\ benefits\ \$225|fives\ pass\ benefit\ \$275|fives\ pass\ benefits\ \$275|fives\ pass\ benefit\ is\ included|fives\ pass\ benefits\ are\ included|fives\ pass\ benefit\ is\ provided|fives\ pass\ benefits\ are\ provided|fives\ pass\ benefit\ \-\ included|fives\ pass\ benefits\ \-\ included|fives\ pass\ benefit\ \-\ provided|fives\ pass\ benefits\ \-\ provided|a\ monthly\ fives\ pass\ benefit|a\ monthly\ fives\ pass\ benefits|the\ monthly\ fives\ pass\ benefit|fives\ pass\ benefit\ per\ month|fives\ pass\ benefits\ per\ month|fives\ pass\ benefit\ per\ year|fives\ pass\ benefits\ per\ year|fives\ pass\ benefit\ \(worth\ \$100\)|fives\ pass\ benefits\ \(worth\ \$100\)|fives\ pass\ benefit\ \&\ more|fives\ pass\ benefits\ \&\ more|fives\ pass\ benefit\ from\ day\ one|fives\ pass\ benefits\ from\ day\ one|fives\ pass\ benefit\ for\ every\ employee|fives\ pass\ benefits\ for\ every\ employee|fives\ pass\ benefit\ for\ each\ employee|fives\ pass\ benefits\ for\ each\ employee|fives\ pass\ benefit\ for\ every\ worker|fives\ pass\ benefits\ for\ every\ worker|fives\ pass\ benefit\ for\ each\ worker|fives\ pass\ benefits\ for\ each\ worker|fives\ pass\ benefit\ for\ employee|fives\ pass\ benefits\ for\ employee|fives\ pass\ benefit\ for\ worker|fives\ pass\ benefits\ for\ worker|fives\ pass\ benefit\ for\ all\ the\ staff|fives\ pass\ benefits\ for\ all\ the\ staff|fives\ pass\ benefit\ for\ all\ the\ employees|fives\ pass\ benefits\ for\ all\ the\ employees|fives\ pass\ benefit\ perks|fives\ pass\ benefits\ perks|fives\ pass\ benefit\ weekly|fives\ pass\ benefits\ weekly|fives\ pass\ benefit\ \$700|fives\ pass\ benefits\ \$700|fives\ pass\ benefit\ \$500|fives\ pass\ benefits\ \$500|fives\ pass\ benefit\ worth\ \$950|fives\ pass\ benefits\ worth\ \$950|fives\ pass\ benefit\ worth\ \$700|fives\ pass\ benefits\ worth\ \$700|fives\ pass\ benefit\ up\ to\ \$700|fives\ pass\ benefits\ up\ to\ \$700|fives\ pass\ benefit\ for\ sons|fives\ pass\ benefits\ for\ sons|fives\ pass\ benefit\ for\ daughters|fives\ pass\ benefits\ for\ daughters|fives\ pass\ benefit\ for\ siblings|fives\ pass\ benefits\ for\ siblings|fives\ pass\ benefit\ for\ brothers|fives\ pass\ benefits\ for\ brothers|fives\ pass\ benefit\ for\ sisters|fives\ pass\ benefits\ for\ sisters|fives\ pass\ benefit\ for\ husbands|fives\ pass\ benefits\ for\ husbands|fives\ pass\ benefit\ for\ wives|fives\ pass\ benefits\ for\ wives|fives\ pass\ benefit\ for\ grandchildren|fives\ pass\ benefits\ for\ grandchildren|fives\ pass\ benefit\ for\ nieces|fives\ pass\ benefits\ for\ nieces|fives\ pass\ benefit\ for\ nephews|fives\ pass\ benefits\ for\ nephews|fives\ pass\ benefit\ for\ uncles|fives\ pass\ benefits\ for\ uncles|fives\ pass\ benefit\ for\ aunts|fives\ pass\ benefits\ for\ aunts|fives\ pass\ benefit\ for\ cousins|fives\ pass\ benefits\ for\ cousins|fives\ pass\ benefit\ wallet|fives\ pass\ benefits\ wallet|fives\ pass\ benefit\ gift|fives\ pass\ benefits\ gift|fives\ pass\ benefit\ coupon|fives\ pass\ benefits\ coupon|fives\ pass\ benefit\ deal|fives\ pass\ benefits\ deal|fives\ pass\ benefit\ credit\ card|fives\ pass\ benefits\ credit\ card|fives\ pass\ benefit\ gift\ card|fives\ pass\ benefits\ gift\ card|fives\ pass\ benefit\ \$2000|fives\ pass\ benefits\ \$2000|fives\ pass\ benefit\ worth\ \$2000|fives\ pass\ benefits\ worth\ \$2000|fives\ pass\ benefit\ up\ to\ \$2000|fives\ pass\ benefits\ up\ to\ \$2000|fives\ pass\ benefit\ \$325|fives\ pass\ benefits\ \$325|fives\ pass\ benefit\ \$375|fives\ pass\ benefits\ \$375|fives\ pass\ benefit…|fives\ pass\ benefits…|fives\ pass\ benefit\ …|fives\ pass\ benefits\ …|fives\ pass\ benefit\-|fives\ pass\ benefits\-|fives\ pass\ benefit\ \-|fives\ pass\ benefits\ \-|fives\ pass\ benefit–|fives\ pass\ benefits–|fives\ pass\ benefit—|fives\ pass\ benefits—|fives\ pass\ benefit\ wallet\ for\ employees|fives\ pass\ benefits\ wallet\ for\ employees|fives\ pass\ benefit\ wallet\ for\ staff|fives\ pass\ benefits\ wallet\ for\ staff|fives\ pass\ benefit\ for\ in\-laws|fives\ pass\ benefits\ for\ in\-laws|fives\ pass\ benefit\ for\ stepchildren|fives\ pass\ benefits\ for\ stepchildren|fives\ pass\ benefit\ for\ stepkids|fives\ pass\ benefits\ for\ stepkids|fives\ pass\ benefit\ for\ foster\ children|fives\ pass\ benefits\ for\ foster\ children|fives\ pass\ benefit\ for\ adopted\ children|fives\ pass\ benefits\ for\ adopted\ children|fives\ pass\ benefit\ for\ godchildren|fives\ pass\ benefits\ for\ godchildren|fives\ pass\ benefit\ for\ grandsons|fives\ pass\ benefits\ for\ grandsons|fives\ pass\ benefit\ for\ granddaughters|fives\ pass\ benefits\ for\ granddaughters|fives\ pass\ benefit\ for\ great\-grandchildren|fives\ pass\ benefits\ for\ great\-grandchildren|fives\ pass\ benefit\ for\ parents\-in\-law|fives\ pass\ benefits\ for\ parents\-in\-law|fives\ pass\ benefit\ for\ mothers\-in\-law|fives\ pass\ benefits\ for\ mothers\-in\-law|fives\ pass\ benefit\ for\ fathers\-in\-law|fives\ pass\ benefits\ for\ fathers\-in\-law|fives\ pass\ benefit\ for\ sisters\-in\-law|fives\ pass\ benefits\ for\ sisters\-in\-law|fives\ pass\ benefit\ for\ brothers\-in\-law|fives\ pass\ benefits\ for\ brothers\-in\-law|fives\ pass\ benefit\ check|fives\ pass\ benefits\ check|fives\ pass\ benefit\ payout|fives\ pass\ benefits\ payout|fives\ pass\ benefit\ app|fives\ pass\ benefits\ app|fives\ pass\ benefit\ portal|fives\ pass\ benefits\ portal|fives\ pass\ benefit\ account|fives\ pass\ benefits\ account|fives\ pass\ benefit\ balance|fives\ pass\ benefits\ balance|fives\ pass\ benefit\ \$2500|fives\ pass\ benefits\ \$2500|fives\ pass\ benefit\ worth\ \$2500|fives\ pass\ benefits\ worth\ \$2500|fives\ pass\ benefit\ up\ to\ \$2500|fives\ pass\ benefits\ up\ to\ \$2500|fives\ pass\ benefit\ \$100|fives\ pass\ benefits\ \$100|fives\ pass\ benefit\ \$425|fives\ pass\ benefits\ \$425|fives\ pass\ benefit\ \$475|fives\ pass\ benefits\ \$475|fives\ pass\ benefit\ each\ month|fives\ pass\ benefits\ each\ month|fives\ pass\ benefit\ every\ month|fives\ pass\ benefits\ every\ month|fives\ pass\ benefit\ each\ year|fives\ pass\ benefits\ each\ year|fives\ pass\ benefit\ every\ year|fives\ pass\ benefits\ every\ year|fives\ pass\ benefit\ each\ week|fives\ pass\ benefits\ each\ week|fives\ pass\ benefit\ every\ week|fives\ pass\ benefits\ every\ week|fives\ pass\ benefit\ each\ day|fives\ pass\ benefits\ each\ day|fives\ pass\ benefit\ every\ day|fives\ pass\ benefits\ every\ day|fives\ pass\ benefit\ per\ week|fives\ pass\ benefits\ per\ week|fives\ pass\ benefit\ per\ day|fives\ pass\ benefits\ per\ day|fives\ pass\ benefit;|fives\ pass\ benefits;|fives\ pass\ benefit,|fives\ pass\ benefits,|fives\ pass\ benefit\ check\ for\ employees|fives\ pass\ benefits\ check\ for\ employees|fives\ pass\ benefit\ account\ for\ staff|fives\ pass\ benefits\ account\ for\ staff|free\ fives\ pass\ benefits\ for\ all\ staff|free\ fives\ pass\ benefit\ for\ all\ employees|free\ fives\ pass\ benefits\ for\ all\ employees|free\ fives\ pass\ benefits\ for\ team|free\ fives\ pass\ benefit\ for\ volunteers|free\ fives\ pass\ benefits\ for\ volunteers|free\ fives\ pass\ benefit\ for\ workers|free\ fives\ pass\ benefits\ for\ workers|free\ fives\ pass\ benefit\ for\ everyone|free\ fives\ pass\ benefits\ for\ everyone|free\ fives\ pass\ benefit\ for\ team\ members|free\ fives\ pass\ benefits\ for\ team\ members|free\ fives\ pass\ benefit\ for\ colleagues|free\ fives\ pass\ benefits\ for\ colleagues|includes\ fives\ pass\ benefit\ for\ staff|includes\ fives\ pass\ benefits\ for\ staff|includes\ fives\ pass\ benefit\ for\ employees|includes\ fives\ pass\ benefits\ for\ employees|includes\ fives\ pass\ benefit\ for\ all\ staff|includes\ fives\ pass\ benefits\ for\ all\ staff|includes\ fives\ pass\ benefit\ for\ all\ employees|includes\ fives\ pass\ benefits\ for\ all\ employees|includes\ fives\ pass\ benefit\ for\ team|includes\ fives\ pass\ benefits\ for\ team|includes\ fives\ pass\ benefit\ for\ volunteers|includes\ fives\ pass\ benefits\ for\ volunteers|includes\ fives\ pass\ benefit\ for\ workers|includes\ fives\ pass\ benefits\ for\ workers|includes\ fives\ pass\ benefit\ for\ everyone|includes\ fives\ pass\ benefits\ for\ everyone|includes\ fives\ pass\ benefit\ for\ team\ members|includes\ fives\ pass\ benefits\ for\ team\ members|includes\ fives\ pass\ benefit\ for\ colleagues|includes\ fives\ pass\ benefits\ for\ colleagues|with\ fives\ pass\ benefit\ for\ staff|with\ fives\ pass\ benefits\ for\ staff|with\ fives\ pass\ benefit\ for\ employees|with\ fives\ pass\ benefits\ for\ employees|with\ fives\ pass\ benefit\ for\ all\ staff|with\ fives\ pass\ benefits\ for\ all\ staff|with\ fives\ pass\ benefit\ for\ all\ employees|with\ fives\ pass\ benefits\ for\ all\ employees|with\ fives\ pass\ benefit\ for\ team|with\ fives\ pass\ benefits\ for\ team|with\ fives\ pass\ benefit\ for\ volunteers|with\ fives\ pass\ benefits\ for\ volunteers|with\ fives\ pass\ benefit\ for\ workers|with\ fives\ pass\ benefits\ for\ workers|with\ fives\ pass\ benefit\ for\ everyone|with\ fives\ pass\ benefits\ for\ everyone|with\ fives\ pass\ benefit\ for\ team\ members|with\ fives\ pass\ benefits\ for\ team\ members|with\ fives\ pass\ benefit\ for\ colleagues|with\ fives\ pass\ benefits\ for\ colleagues|our\ fives\ pass\ benefits\ for\ employees|our\ fives\ pass\ benefit\ for\ all\ staff|our\ fives\ pass\ benefits\ for\ all\ staff|our\ fives\ pass\ benefit\ for\ all\ employees|our\ fives\ pass\ benefits\ for\ all\ employees|our\ fives\ pass\ benefits\ for\ team|our\ fives\ pass\ benefit\ for\ volunteers|our\ fives\ pass\ benefits\ for\ volunteers|our\ fives\ pass\ benefit\ for\ workers|our\ fives\ pass\ benefits\ for\ workers|our\ fives\ pass\ benefit\ for\ everyone|our\ fives\ pass\ benefits\ for\ everyone|our\ fives\ pass\ benefit\ for\ team\ members|our\ fives\ pass\ benefits\ for\ team\ members|our\ fives\ pass\ benefit\ for\ colleagues|our\ fives\ pass\ benefits\ for\ colleagues|your\ fives\ pass\ benefits\ for\ staff|your\ fives\ pass\ benefit\ for\ employees|your\ fives\ pass\ benefits\ for\ employees|your\ fives\ pass\ benefit\ for\ all\ staff|your\ fives\ pass\ benefits\ for\ all\ staff|your\ fives\ pass\ benefit\ for\ all\ employees|your\ fives\ pass\ benefits\ for\ all\ employees|your\ fives\ pass\ benefit\ for\ team|your\ fives\ pass\ benefits\ for\ team|your\ fives\ pass\ benefit\ for\ volunteers|your\ fives\ pass\ benefits\ for\ volunteers|your\ fives\ pass\ benefit\ for\ workers|your\ fives\ pass\ benefits\ for\ workers|your\ fives\ pass\ benefit\ for\ everyone|your\ fives\ pass\ benefits\ for\ everyone|your\ fives\ pass\ benefit\ for\ team\ members|your\ fives\ pass\ benefits\ for\ team\ members|your\ fives\ pass\ benefit\ for\ colleagues|your\ fives\ pass\ benefits\ for\ colleagues|fives\ pass\ benefit\ for\ widows|fives\ pass\ benefits\ for\ widows|fives\ pass\ benefit\ for\ widowers|fives\ pass\ benefits\ for\ widowers|fives\ pass\ benefit\ for\ orphans|fives\ pass\ benefits\ for\ orphans|fives\ pass\ benefit\ for\ foster\ parents|fives\ pass\ benefits\ for\ foster\ parents|fives\ pass\ benefit\ for\ single\ parents|fives\ pass\ benefits\ for\ single\ parents|fives\ pass\ benefit\ for\ new\ parents|fives\ pass\ benefits\ for\ new\ parents|fives\ pass\ benefit\ for\ expecting\ mothers|fives\ pass\ benefits\ for\ expecting\ mothers|fives\ pass\ benefit\ for\ pregnant\ women|fives\ pass\ benefits\ for\ pregnant\ women|fives\ pass\ benefit\ helpline|fives\ pass\ benefits\ helpline|fives\ pass\ benefit\ hotline|fives\ pass\ benefits\ hotline|fives\ pass\ benefit\ center|fives\ pass\ benefits\ center|fives\ pass\ benefit\ centre|fives\ pass\ benefits\ centre|fives\ pass\ benefit\ office|fives\ pass\ benefits\ office|fives\ pass\ benefit\ desk|fives\ pass\ benefits\ desk|fives\ pass\ benefit\ line|fives\ pass\ benefits\ line|fives\ pass\ benefit\ \$3000|fives\ pass\ benefits\ \$3000|fives\ pass\ benefit\ worth\ \$3000|fives\ pass\ benefits\ worth\ \$3000|fives\ pass\ benefit\ up\ to\ \$3000|fives\ pass\ benefits\ up\ to\ \$3000|fives\ pass\ benefit\ \$525|fives\ pass\ benefits\ \$525|fives\ pass\ benefit\ \$575|fives\ pass\ benefits\ \$575|fives\ pass\ benefit\ twice\ a\ month|fives\ pass\ benefits\ twice\ a\ month|fives\ pass\ benefit\ twice\ a\ year|fives\ pass\ benefits\ twice\ a\ year|fives\ pass\ benefit\ once\ a\ month|fives\ pass\ benefits\ once\ a\ month|fives\ pass\ benefit\ once\ a\ year|fives\ pass\ benefits\ once\ a\ year|fives\ pass\ benefit\.\.|fives\ pass\ benefits\.\.|free\ fives\-pass\ benefit|free\ fives\-pass\ benefits|includes\ fives\-pass\ benefit|includes\ fives\-pass\ benefits|with\ fives\-pass\ benefit|with\ fives\-pass\ benefits|our\ fives\-pass\ benefit|our\ fives\-pass\ benefits|your\ fives\-pass\ benefit|your\ fives\-pass\ benefits|a\ fives\-pass\ benefits|the\ fives\-pass\ benefit|monthly\ fives\-pass\ benefit|monthly\ fives\-pass\ benefits|annual\ fives\-pass\ benefit|annual\ fives\-pass\ benefits|generous\ fives\-pass\ benefit|generous\ fives\-pass\ benefits|paid\ fives\-pass\ benefit|paid\ fives\-pass\ benefits|fives\-pass\ benefits\ for\ employees|fives\-pass\ benefits\ for\ all\ staff|fives\-pass\ benefits\ for\ all\ employees|fives\-pass\ benefits\ for\ team|fives\-pass\ benefit\ for\ volunteers|fives\-pass\ benefits\ for\ volunteers|fives\-pass\ benefit\ for\ workers|fives\-pass\ benefits\ for\ workers|fives\-pass\ benefit\ for\ everyone|fives\-pass\ benefits\ for\ everyone|fives\-pass\ benefit\ for\ team\ members|fives\-pass\ benefits\ for\ team\ members|fives\-pass\ benefit\ for\ colleagues|fives\-pass\ benefits\ for\ colleagues|fives\-pass\ benefit\ for\ contractors|fives\-pass\ benefits\ for\ contractors|fives\-pass\ benefit\ for\ interns|fives\-pass\ benefits\ for\ interns|fives\-pass\ benefit\ package|fives\-pass\ benefits\ package|fives\-pass\ benefit\ scheme|fives\-pass\ benefits\ scheme|fives\-pass\ benefit\ policy|fives\-pass\ benefits\ policy|fives\-pass\ benefit\ perk|fives\-pass\ benefits\ perk|fives\-pass\ benefit\ options|fives\-pass\ benefits\ options|fives\ pass\ benefit\ \$3500|fives\ pass\ benefits\ \$3500|fives\ pass\ benefit\ worth\ \$3500|fives\ pass\ benefits\ worth\ \$3500|fives\ pass\ benefit\ up\ to\ \$3500|fives\ pass\ benefits\ up\ to\ \$3500|fives\ pass\ benefit\ \$625|fives\ pass\ benefits\ \$625|fives\ pass\ benefit\ \$675|fives\ pass\ benefits\ \$675|fives\ pass\ benefit\ for\ stepparents|fives\ pass\ benefits\ for\ stepparents|fives\ pass\ benefit\ for\ stepmothers|fives\ pass\ benefits\ for\ stepmothers|fives\ pass\ benefit\ for\ stepfathers|fives\ pass\ benefits\ for\ stepfathers|fives\ pass\ benefit\ for\ godparents|fives\ pass\ benefits\ for\ godparents|fives\ pass\ benefit\ for\ godmothers|fives\ pass\ benefits\ for\ godmothers|fives\ pass\ benefit\ for\ godfathers|fives\ pass\ benefits\ for\ godfathers|fives\ pass\ benefit\ for\ boyfriends|fives\ pass\ benefits\ for\ boyfriends|fives\ pass\ benefit\ for\ girlfriends|fives\ pass\ benefits\ for\ girlfriends|fives\ pass\ benefit\ marketplace|fives\ pass\ benefits\ marketplace|fives\ pass\ benefit\ store|fives\ pass\ benefits\ store|fives\ pass\ benefit\ shop|fives\ pass\ benefits\ shop|fives\ pass\ benefit\ catalog|fives\ pass\ benefits\ catalog|fives\ pass\ benefit\ catalogue|fives\ pass\ benefits\ catalogue|fives\ pass\ benefit\ directory|fives\ pass\ benefits\ directory|fives\ pass\ benefit\ guide|fives\ pass\ benefits\ guide|fives\ pass\ benefit\ handbook|fives\ pass\ benefits\ handbook|fives\ pass\ benefit\ every\ other\ month|fives\ pass\ benefits\ every\ other\ month|fives\ pass\ benefit\ every\ other\ year|fives\ pass\ benefits\ every\ other\ year|fives\ pass\ benefit\ every\ other\ week|fives\ pass\ benefits\ every\ other\ week|fives\ pass\ benefit\ twice\ weekly|fives\ pass\ benefits\ twice\ weekly|fives\ pass\ benefit\ twice\ monthly|fives\ pass\ benefits\ twice\ monthly|fives\ pass\ benefit\ twice\ yearly|fives\ pass\ benefits\ twice\ yearly|fives\ pass\ benefit\ once\ weekly|fives\ pass\ benefits\ once\ weekly|fives\ pass\ benefits\.\.\.|"fives\ pass\ benefit"|"fives\ pass\ benefits"|'fives\ pass\ benefit'|'fives\ pass\ benefits'|“fives\ pass\ benefit”|“fives\ pass\ benefits”|‘fives\ pass\ benefit’|‘fives\ pass\ benefits’|\[fives\ pass\ benefit\]|\[fives\ pass\ benefits\]|\{fives\ pass\ benefit\}|\{fives\ pass\ benefits\}|«fives\ pass\ benefit»|«fives\ pass\ benefits»|\(fives\ pass\ benefit|\(fives\ pass\ benefits|\[fives\ pass\ benefit|\[fives\ pass\ benefits|fives​\ pass\ benefit|fives​\ pass\ benefits|fives\ pass\ bene​fit|fives\ pass\ bene​fits|fives‌\ pass\ benefit|fives‌\ pass\ benefits|fives\ pass\ bene‌fit|fives\ pass\ bene‌fits|fives‍\ pass\ benefit|fives‍\ pass\ benefits|fives\ pass\ bene‍fit|fives\ pass\ bene‍fits|fives­\ pass\ benefit|fives­\ pass\ benefits|fives\ pass\ bene­fit|fives\ pass\ bene­fits|fives⁠\ pass\ benefit|fives⁠\ pass\ benefits|fives\ pass\ bene⁠fit|fives\ pass\ bene⁠fits|fives﻿\ pass\ benefit|fives﻿\ pass\ benefits|fives\ pass\ bene﻿fit|fives\ pass\ bene﻿fits|fives\ pass\ benefit\ \&\ perks|fives\ pass\ benefits\ \&\ perks|fives\ pass\ benefit\ \+\ perks|fives\ pass\ benefits\ \+\ perks|fives\ pass\ benefit\ \&\ benefits|fives\ pass\ benefits\ \&\ benefits|fives\ pass\ benefit\ \+\ benefits|fives\ pass\ benefits\ \+\ benefits|fives\ pass\ benefit\ \&\ extras|fives\ pass\ benefits\ \&\ extras|fives\ pass\ benefit\ \+\ extras|fives\ pass\ benefits\ \+\ extras|plus\ fives\ pass\ benefit|plus\ fives\ pass\ benefits|plus\ fives\ pass\ benefit\ program|plus\ fives\ pass\ benefits\ program|also\ fives\ pass\ benefit|also\ fives\ pass\ benefits|also\ fives\ pass\ benefit\ program|also\ fives\ pass\ benefits\ program|our\ fives\ pass\ benefit\ scheme|our\ fives\ pass\ benefits\ scheme|our\ fives\ pass\ benefit\ perk|our\ fives\ pass\ benefits\ perk|your\ fives\ pass\ benefits\ program|your\ fives\ pass\ benefits\ plan|your\ fives\ pass\ benefit\ package|your\ fives\ pass\ benefits\ package|your\ fives\ pass\ benefit\ scheme|your\ fives\ pass\ benefits\ scheme|your\ fives\ pass\ benefit\ perk|your\ fives\ pass\ benefits\ perk|the\ fives\ pass\ benefits\ program|the\ fives\ pass\ benefits\ scheme|the\ fives\ pass\ benefits\ perk|a\ fives\ pass\ benefits\ scheme|a\ fives\ pass\ benefits\ perk|free\ fives\ pass\ benefit\ package|free\ fives\ pass\ benefits\ package|free\ fives\ pass\ benefit\ scheme|free\ fives\ pass\ benefits\ scheme|free\ fives\ pass\ benefit\ perk|free\ fives\ pass\ benefits\ perk|staff\ fives\ pass\ benefits\ program|staff\ fives\ pass\ benefit\ plan|staff\ fives\ pass\ benefits\ plan|staff\ fives\ pass\ benefit\ package|staff\ fives\ pass\ benefits\ package|staff\ fives\ pass\ benefit\ scheme|staff\ fives\ pass\ benefits\ scheme|staff\ fives\ pass\ benefit\ perk|staff\ fives\ pass\ benefits\ perk|employee\ fives\ pass\ benefits\ plan|employee\ fives\ pass\ benefit\ package|employee\ fives\ pass\ benefits\ package|employee\ fives\ pass\ benefit\ scheme|employee\ fives\ pass\ benefits\ scheme|employee\ fives\ pass\ benefit\ perk|employee\ fives\ pass\ benefits\ perk|monthly\ fives\ pass\ benefit\ scheme|monthly\ fives\ pass\ benefits\ scheme|monthly\ fives\ pass\ benefit\ perk|monthly\ fives\ pass\ benefits\ perk|annual\ fives\ pass\ benefits\ program|annual\ fives\ pass\ benefits\ plan|annual\ fives\ pass\ benefits\ package|annual\ fives\ pass\ benefit\ scheme|annual\ fives\ pass\ benefits\ scheme|annual\ fives\ pass\ benefit\ perk|annual\ fives\ pass\ benefits\ perk|generous\ fives\ pass\ benefits\ plan|generous\ fives\ pass\ benefits\ package|generous\ fives\ pass\ benefit\ scheme|generous\ fives\ pass\ benefits\ scheme|generous\ fives\ pass\ benefit\ perk|generous\ fives\ pass\ benefits\ perk|paid\ fives\ pass\ benefit\ program|paid\ fives\ pass\ benefits\ program|paid\ fives\ pass\ benefit\ plan|paid\ fives\ pass\ benefits\ plan|paid\ fives\ pass\ benefit\ package|paid\ fives\ pass\ benefits\ package|paid\ fives\ pass\ benefit\ scheme|paid\ fives\ pass\ benefits\ scheme|paid\ fives\ pass\ benefit\ perk|paid\ fives\ pass\ benefits\ perk|includes\ fives\ pass\ benefits\ program|includes\ fives\ pass\ benefit\ plan|includes\ fives\ pass\ benefits\ plan|includes\ fives\ pass\ benefit\ package|includes\ fives\ pass\ benefits\ package|includes\ fives\ pass\ benefit\ scheme|includes\ fives\ pass\ benefits\ scheme|includes\ fives\ pass\ benefit\ perk|includes\ fives\ pass\ benefits\ perk|with\ fives\ pass\ benefit\ program|with\ fives\ pass\ benefits\ program|with\ fives\ pass\ benefit\ plan|with\ fives\ pass\ benefits\ plan|with\ fives\ pass\ benefit\ package|with\ fives\ pass\ benefits\ package|with\ fives\ pass\ benefit\ scheme|with\ fives\ pass\ benefits\ scheme|with\ fives\ pass\ benefit\ perk|with\ fives\ pass\ benefits\ perk|fives\ pass\ benefit\ for\ fiances|fives\ pass\ benefits\ for\ fiances|fives\ pass\ benefit\ for\ fiancees|fives\ pass\ benefits\ for\ fiancees|fives\ pass\ benefit\ for\ roommates|fives\ pass\ benefits\ for\ roommates|fives\ pass\ benefit\ for\ housemates|fives\ pass\ benefits\ for\ housemates|fives\ pass\ benefit\ for\ neighbors|fives\ pass\ benefits\ for\ neighbors|fives\ pass\ benefit\ for\ neighbours|fives\ pass\ benefits\ for\ neighbours|fives\ pass\ benefit\ for\ guests|fives\ pass\ benefits\ for\ guests|fives\ pass\ benefit\ for\ visitors|fives\ pass\ benefits\ for\ visitors|fives\ pass\ benefit\ lounge|fives\ pass\ benefits\ lounge|fives\ pass\ benefit\ room|fives\ pass\ benefits\ room|fives\ pass\ benefit\ space|fives\ pass\ benefits\ space|fives\ pass\ benefit\ area|fives\ pass\ benefits\ area|fives\ pass\ benefit\ zone|fives\ pass\ benefits\ zone|fives\ pass\ benefit\ corner|fives\ pass\ benefits\ corner|fives\ pass\ benefit\ hub|fives\ pass\ benefits\ hub|fives\ pass\ benefit\ club|fives\ pass\ benefits\ club|fives\ pass\ benefit\ \$4000|fives\ pass\ benefits\ \$4000|fives\ pass\ benefit\ worth\ \$4000|fives\ pass\ benefits\ worth\ \$4000|fives\ pass\ benefit\ up\ to\ \$4000|fives\ pass\ benefits\ up\ to\ \$4000|fives\ pass\ benefit\ \$725|fives\ pass\ benefits\ \$725|fives\ pass\ benefit\ \$775|fives\ pass\ benefits\ \$775|fives\ pass\ benefit\ every\ fortnight|fives\ pass\ benefits\ every\ fortnight|fives\ pass\ benefit\ fortnightly|fives\ pass\ benefits\ fortnightly|fives\ pass\ benefit\ biweekly|fives\ pass\ benefits\ biweekly|fives\ pass\ benefit\ every\ two\ weeks|fives\ pass\ benefits\ every\ two\ weeks|fives\ pass\ benefit\ every\ two\ months|fives\ pass\ benefits\ every\ two\ months|fives\ pass\ benefit\~|fives\ pass\ benefits\~|fives\ pass\ benefit\*|fives\ pass\ benefits\*|fives\ pass\ benefit\ for\ landlords|fives\ pass\ benefits\ for\ landlords|fives\ pass\ benefit\ for\ landladies|fives\ pass\ benefits\ for\ landladies|fives\ pass\ benefit\ for\ tenants|fives\ pass\ benefits\ for\ tenants|fives\ pass\ benefit\ for\ renters|fives\ pass\ benefits\ for\ renters|fives\ pass\ benefit\ for\ homeowners|fives\ pass\ benefits\ for\ homeowners|fives\ pass\ benefit\ for\ residents|fives\ pass\ benefits\ for\ residents|fives\ pass\ benefit\ for\ occupants|fives\ pass\ benefits\ for\ occupants|fives\ pass\ benefit\ for\ dwellers|fives\ pass\ benefits\ for\ dwellers|fives\ pass\ benefit\ for\ lodgers|fives\ pass\ benefits\ for\ lodgers|fives\ pass\ benefit\ for\ boarders|fives\ pass\ benefits\ for\ boarders|fives\ pass\ benefit\ arena|fives\ pass\ benefits\ arena|fives\ pass\ benefit\ stadium|fives\ pass\ benefits\ stadium|fives\ pass\ benefit\ venue|fives\ pass\ benefits\ venue|fives\ pass\ benefit\ campus|fives\ pass\ benefits\ campus|fives\ pass\ benefit\ facility|fives\ pass\ benefits\ facility|fives\ pass\ benefit\ complex|fives\ pass\ benefits\ complex|fives\ pass\ benefit\ pavilion|fives\ pass\ benefits\ pavilion|fives\ pass\ benefit\ terrace|fives\ pass\ benefits\ terrace|fives\ pass\ benefit\ balcony|fives\ pass\ benefits\ balcony|fives\ pass\ benefit\ deck|fives\ pass\ benefits\ deck|fives\ pass\ benefit\ patio|fives\ pass\ benefits\ patio|fives\ pass\ benefit\ \$4500|fives\ pass\ benefits\ \$4500|fives\ pass\ benefit\ worth\ \$4500|fives\ pass\ benefits\ worth\ \$4500|fives\ pass\ benefit\ up\ to\ \$4500|fives\ pass\ benefits\ up\ to\ \$4500|fives\ pass\ benefit\ \$825|fives\ pass\ benefits\ \$825|fives\ pass\ benefit\ \$875|fives\ pass\ benefits\ \$875|fives\ pass\ benefit\ each\ quarter|fives\ pass\ benefits\ each\ quarter|fives\ pass\ benefit\ per\ quarter|fives\ pass\ benefits\ per\ quarter|fives\ pass\ benefit\ every\ semester|fives\ pass\ benefits\ every\ semester|fives\ pass\ benefit\ each\ semester|fives\ pass\ benefits\ each\ semester|fives\ pass\ benefit\ per\ semester|fives\ pass\ benefits\ per\ semester|fives\ pass\ benefit\ every\ trimester|fives\ pass\ benefits\ every\ trimester|fives\ pass\ benefit\^|fives\ pass\ benefits\^|fives\ pass\ benefit\#|fives\ pass\ benefits\#|fives\ pass\ benefit@|fives\ pass\ benefits@|•fives\ pass\ benefit|•fives\ pass\ benefits|\*\ fives\ pass\ benefit|\*\ fives\ pass\ benefits|>\ fives\ pass\ benefit|>\ fives\ pass\ benefits|—\ fives\ pass\ benefit|—\ fives\ pass\ benefits|–\ fives\ pass\ benefit|–\ fives\ pass\ benefits|enjoy\ fives\ pass\ benefit|enjoy\ fives\ pass\ benefits|enjoy\ fives\ pass\ benefit\ program|enjoy\ fives\ pass\ benefits\ program|get\ fives\ pass\ benefit|get\ fives\ pass\ benefits|get\ fives\ pass\ benefit\ program|get\ fives\ pass\ benefits\ program|receive\ fives\ pass\ benefit|receive\ fives\ pass\ benefits|receive\ fives\ pass\ benefit\ program|receive\ fives\ pass\ benefits\ program|offering\ fives\ pass\ benefit|offering\ fives\ pass\ benefits|offering\ fives\ pass\ benefit\ program|offering\ fives\ pass\ benefits\ program|providing\ fives\ pass\ benefit|providing\ fives\ pass\ benefits|providing\ fives\ pass\ benefit\ program|providing\ fives\ pass\ benefits\ program|featuring\ fives\ pass\ benefit|featuring\ fives\ pass\ benefits|featuring\ fives\ pass\ benefit\ program|featuring\ fives\ pass\ benefits\ program|fives\ pass\ benefit\ \&\ rewards|fives\ pass\ benefits\ \&\ rewards|fives\ pass\ benefit\ \+\ rewards|fives\ pass\ benefits\ \+\ rewards|fives\ pass\ benefit\ \&\ savings|fives\ pass\ benefits\ \&\ savings|fives\ pass\ benefit\ \+\ savings|fives\ pass\ benefits\ \+\ savings|fives\ pass\ benefit\ \&\ discounts|fives\ pass\ benefits\ \&\ discounts|fives\ pass\ benefit\ \+\ discounts|fives\ pass\ benefits\ \+\ discounts|‹fives\ pass\ benefit›|‹fives\ pass\ benefits›|„fives\ pass\ benefit“|„fives\ pass\ benefits“|〈fives\ pass\ benefit〉|〈fives\ pass\ benefits〉|​fives\ pass\ benefit|​fives\ pass\ benefits|fives\ pass\ benefit​|fives\ pass\ benefits​|⁠fives\ pass\ benefit|⁠fives\ pass\ benefits|fives\ pass\ benefit⁠|fives\ pass\ benefits⁠|﻿fives\ pass\ benefit|﻿fives\ pass\ benefits|fives\ pass\ benefit﻿|fives\ pass\ benefits﻿|great\ fives\ pass\ benefit|great\ fives\ pass\ benefits|great\ fives\ pass\ benefit\ program|discounted\ fives\ pass\ benefit|discounted\ fives\ pass\ benefits|discounted\ fives\ pass\ benefit\ program|employer\-paid\ fives\ pass\ benefit|employer\-paid\ fives\ pass\ benefits|employer\-paid\ fives\ pass\ benefit\ program|company\-paid\ fives\ pass\ benefit|company\-paid\ fives\ pass\ benefits|company\-paid\ fives\ pass\ benefit\ program|exclusive\ fives\ pass\ benefit|exclusive\ fives\ pass\ benefits|exclusive\ fives\ pass\ benefit\ program|premium\ fives\ pass\ benefit|premium\ fives\ pass\ benefits|premium\ fives\ pass\ benefit\ program|fives\ pass\ benefit\ after\ probation|fives\ pass\ benefits\ after\ probation|fives\ pass\ benefit\ for\ part\-time\ employees|fives\ pass\ benefits\ for\ part\-time\ employees|fives\ pass\ benefit\ for\ full\-time\ employees|fives\ pass\ benefits\ for\ full\-time\ employees|fives\ pass\ benefit\?\?|fives\ pass\ benefits\?\?|fives\ pass\ benefits!\?|fives\ pass\ benefit\ for\ customers|fives\ pass\ benefits\ for\ customers|fives\ pass\ benefit\ for\ clients|fives\ pass\ benefits\ for\ clients|fives\ pass\ benefits\ for\ members|fives\ pass\ benefit\ for\ subscribers|fives\ pass\ benefits\ for\ subscribers|fives\ pass\ benefit\ for\ patrons|fives\ pass\ benefits\ for\ patrons|fives\ pass\ benefit\ for\ shoppers|fives\ pass\ benefits\ for\ shoppers|fives\ pass\ benefit\ for\ buyers|fives\ pass\ benefits\ for\ buyers|fives\ pass\ benefit\ for\ users|fives\ pass\ benefits\ for\ users|fives\ pass\ benefit\ studio|fives\ pass\ benefits\ studio|fives\ pass\ benefit\ gymnasium|fives\ pass\ benefits\ gymnasium|fives\ pass\ benefit\ courtyard|fives\ pass\ benefits\ courtyard|fives\ pass\ benefit\ garden|fives\ pass\ benefits\ garden|fives\ pass\ benefit\ rooftop|fives\ pass\ benefits\ rooftop|fives\ pass\ benefit\ clubhouse|fives\ pass\ benefits\ clubhouse|fives\ pass\ benefit\ lodge|fives\ pass\ benefits\ lodge|fives\ pass\ benefit\ resort|fives\ pass\ benefits\ resort|fives\ pass\ benefit\ \$5000|fives\ pass\ benefits\ \$5000|fives\ pass\ benefit\ worth\ \$5000|fives\ pass\ benefits\ worth\ \$5000|fives\ pass\ benefit\ up\ to\ \$5000|fives\ pass\ benefits\ up\ to\ \$5000|fives\ pass\ benefit\ \$925|fives\ pass\ benefits\ \$925|fives\ pass\ benefit\ \$975|fives\ pass\ benefits\ \$975|fives\ pass\ benefit\ per\ annum|fives\ pass\ benefits\ per\ annum|fives\ pass\ benefit\ each\ trimester|fives\ pass\ benefits\ each\ trimester|fives\ pass\ benefit\ per\ trimester|fives\ pass\ benefits\ per\ trimester|fives\ pass\ benefit\ every\ academic\ year|fives\ pass\ benefits\ every\ academic\ year|fives\ pass\ benefit\ each\ academic\ year|fives\ pass\ benefits\ each\ academic\ year|claim\ fives\ pass\ benefit|claim\ fives\ pass\ benefits|redeem\ fives\ pass\ benefit|redeem\ fives\ pass\ benefits|unlock\ fives\ pass\ benefit|unlock\ fives\ pass\ benefits|access\ fives\ pass\ benefit|access\ fives\ pass\ benefits|explore\ fives\ pass\ benefit|explore\ fives\ pass\ benefits|discover\ fives\ pass\ benefit|discover\ fives\ pass\ benefits|fives\ pass\ benefit\ \&\ bonuses|fives\ pass\ benefits\ \&\ bonuses|fives\ pass\ benefit\ \+\ bonuses|fives\ pass\ benefits\ \+\ bonuses|fives\ pass\ benefit\ \&\ offers|fives\ pass\ benefits\ \&\ offers|fives\ pass\ benefit\ \+\ offers|fives\ pass\ benefits\ \+\ offers|fives\ pass\ benefit\ \&\ deals|fives\ pass\ benefits\ \&\ deals|fives\ pass\ benefit\ \+\ deals|fives\ pass\ benefits\ \+\ deals|《fives\ pass\ benefit》|《fives\ pass\ benefits》|「fives\ pass\ benefit」|「fives\ pass\ benefits」|【fives\ pass\ benefit】|【fives\ pass\ benefits】|fives\ pass\ benefit%|fives\ pass\ benefits%|amazing\ fives\ pass\ benefit|amazing\ fives\ pass\ benefits|amazing\ fives\ pass\ benefit\ program|wonderful\ fives\ pass\ benefit|wonderful\ fives\ pass\ benefits|wonderful\ fives\ pass\ benefit\ program|outstanding\ fives\ pass\ benefit|outstanding\ fives\ pass\ benefits|outstanding\ fives\ pass\ benefit\ program|exceptional\ fives\ pass\ benefit|exceptional\ fives\ pass\ benefits|exceptional\ fives\ pass\ benefit\ program|special\ fives\ pass\ benefit|special\ fives\ pass\ benefits|special\ fives\ pass\ benefit\ program|unique\ fives\ pass\ benefit|unique\ fives\ pass\ benefits|unique\ fives\ pass\ benefit\ program|\$200\ fives\ pass\ benefit|\$200\ fives\ pass\ benefits|\$500\ fives\ pass\ benefit|\$500\ fives\ pass\ benefits|fives\ pass\ benefit\ up\ to\ \$500|fives\ pass\ benefits\ up\ to\ \$500|fives\ pass\ benefit\ on\ fridays|fives\ pass\ benefits\ on\ fridays|fives\ pass\ benefit\ on\ weekends|fives\ pass\ benefits\ on\ weekends|fives\ pass\ benefit\ every\ friday|fives\ pass\ benefit\ each\ friday|fives\ pass\ benefit\ for\ athletes|fives\ pass\ benefits\ for\ athletes|fives\ pass\ benefit\ for\ players|fives\ pass\ benefits\ for\ players|fives\ pass\ benefit\ for\ coaches|fives\ pass\ benefits\ for\ coaches|fives\ pass\ benefit\ for\ referees|fives\ pass\ benefits\ for\ referees|fives\ pass\ benefit\ for\ spectators|fives\ pass\ benefits\ for\ spectators|fives\ pass\ benefit\ for\ fans|fives\ pass\ benefits\ for\ fans|fives\ pass\ benefit\ for\ supporters|fives\ pass\ benefits\ for\ supporters|fives\ pass\ benefit\ field|fives\ pass\ benefits\ field|fives\ pass\ benefit\ court|fives\ pass\ benefits\ court|fives\ pass\ benefit\ pitch|fives\ pass\ benefits\ pitch|fives\ pass\ benefit\ rink|fives\ pass\ benefits\ rink|fives\ pass\ benefit\ pool|fives\ pass\ benefits\ pool|fives\ pass\ benefit\ track|fives\ pass\ benefits\ track|fives\ pass\ benefit\ trail|fives\ pass\ benefits\ trail|fives\ pass\ benefit\ beach|fives\ pass\ benefits\ beach|fives\ pass\ benefit\ \$5500|fives\ pass\ benefits\ \$5500|fives\ pass\ benefit\ worth\ \$5500|fives\ pass\ benefits\ worth\ \$5500|fives\ pass\ benefit\ up\ to\ \$5500|fives\ pass\ benefits\ up\ to\ \$5500|fives\ pass\ benefit\ \$1025|fives\ pass\ benefits\ \$1025|fives\ pass\ benefit\ \$1075|fives\ pass\ benefits\ \$1075|fives\ pass\ benefit\ each\ season|fives\ pass\ benefits\ each\ season|fives\ pass\ benefit\ per\ season|fives\ pass\ benefits\ per\ season|fives\ pass\ benefit\ every\ term|fives\ pass\ benefits\ every\ term|fives\ pass\ benefit\ each\ term|fives\ pass\ benefits\ each\ term|fives\ pass\ benefit\ per\ term|fives\ pass\ benefits\ per\ term|join\ fives\ pass\ benefit|join\ fives\ pass\ benefits|try\ fives\ pass\ benefit|try\ fives\ pass\ benefits|book\ fives\ pass\ benefit|book\ fives\ pass\ benefits|reserve\ fives\ pass\ benefit|reserve\ fives\ pass\ benefits|schedule\ fives\ pass\ benefit|schedule\ fives\ pass\ benefits|attend\ fives\ pass\ benefit|attend\ fives\ pass\ benefits|fives\ pass\ benefit\ \&\ prizes|fives\ pass\ benefits\ \&\ prizes|fives\ pass\ benefit\ \+\ prizes|fives\ pass\ benefits\ \+\ prizes|fives\ pass\ benefit\ \&\ gifts|fives\ pass\ benefits\ \&\ gifts|fives\ pass\ benefit\ \+\ gifts|fives\ pass\ benefits\ \+\ gifts|fives\ pass\ benefit\ \&\ treats|fives\ pass\ benefits\ \&\ treats|fives\ pass\ benefit\ \+\ treats|fives\ pass\ benefits\ \+\ treats|〔fives\ pass\ benefit〕|〔fives\ pass\ benefits〕|『fives\ pass\ benefit』|『fives\ pass\ benefits』|fives\ pass\ benefit_|fives\ pass\ benefits_|fives\ pass\ benefit>|fives\ pass\ benefits>|our\ weekly\ fives\ pass\ benefit|our\ weekly\ fives\ pass\ benefits|our\ monthly\ fives\ pass\ benefit|our\ monthly\ fives\ pass\ benefits|fives\ pass\ benefits\ of\ \$75|weekly\ fives\ pass\ benefits\ package|fives\ pass\ benefit\ for\ casual\ staff|fives\ pass\ benefits\ for\ casual\ staff|fives\ pass\ benefit\ for\ agency\ staff|fives\ pass\ benefits\ for\ agency\ staff|fives\ pass\ benefit\ for\ associates|fives\ pass\ benefits\ for\ associates|fives\ pass\ benefit\ for\ consultants|fives\ pass\ benefits\ for\ consultants|fives\ pass\ benefit\ for\ bar\ staff|fives\ pass\ benefits\ for\ bar\ staff|fives\ pass\ benefit\ for\ leadership|fives\ pass\ benefits\ for\ leadership|fives\ pass\ benefit\ for\ supervisors|fives\ pass\ benefits\ for\ supervisors|fives\ pass\ benefit\ of\ 200\ dollars|fives\ pass\ benefits\ of\ 200\ dollars|fives\ pass\ benefit\ for\ employees\ only|fives\ pass\ benefits\ for\ employees\ only|fives\ pass\ benefit\ up\ to\ \$50|fives\ pass\ benefits\ up\ to\ \$50|fives\ pass\ benefit\ \$50|fives\ pass\ benefits\ \$50|fives\ pass\ benefit\ \-\ free|fives\ pass\ benefits\ \-\ free|fives\ pass\ benefit\ starting\ now|fives\ pass\ benefits\ starting\ now|unlimited\ fives\ pass\ benefit|unlimited\ fives\ pass\ benefits|unlimited\ fives\ pass\ benefit\ program|full\ fives\ pass\ benefit|full\ fives\ pass\ benefits|full\ fives\ pass\ benefit\ program|comprehensive\ fives\ pass\ benefit|comprehensive\ fives\ pass\ benefits|comprehensive\ fives\ pass\ benefit\ program|onsite\ fives\ pass\ benefit|onsite\ fives\ pass\ benefits|onsite\ fives\ pass\ benefit\ program|on\-site\ fives\ pass\ benefit|on\-site\ fives\ pass\ benefits|on\-site\ fives\ pass\ benefit\ program|fives\ pass\ benefit\ programme|fives\ pass\ benefits\ programme|fives\ pass\ benefit\ programmes|fives\ pass\ benefit\ \(annual\)|fives\ pass\ benefits\ \(annual\)|fives\ pass\ benefit\ covered|fives\ pass\ benefits\ covered|fives\ pass\ benefit\ upon\ joining|fives\ pass\ benefits\ upon\ joining|fives\ pass\ benefit\ on\ joining|fives\ pass\ benefit\ when\ you\ join|fives\ pass\ benefit\ program:|fives\ pass\ benefit\ program\?|fives\ pass\ benefits\ program:|\*\*fives\ pass\ benefit\ program\*\*|\*fives\ pass\ benefit\ program\*|fives\ pass\ benefit\ deals|fives\ pass\ benefit\ offers|fives\ pass\ benefits\ deals|fives\ pass\ benefits\ offers|fives\ pass\ benefit\ included\?|fives\ pass\ benefits\ included\?|fives\ passes\ benefit|fives\ passes\ benefits|fives\ pass\ benefit\ guaranteed|fives\ pass\ benefits\ guaranteed|fives\ pass\ benefit\ on\ us|fives\ pass\ benefits\ on\ us|fives\ pass\ benefit\ too|fives\ pass\ benefits\ too|fives\ pass\ benefit\ in\ pay|fives\ pass\ benefits\ in\ pay|fives\ pass\ benefit\ \(level\ 2\)|fives\ pass\ benefits\ \(level\ 2\)|fives\ pass\ benefit\ level\ 2|fives\ pass\ benefits\ level\ 2|fives\ pass\ benefit\ \(level\ 3\)|fives\ pass\ benefit\ level\ 3|fives\ pass\ benefit\ \(optional\)|fives\ pass\ benefits\ \(optional\)|fives\ pass\ benefit\ \(voluntary\)|fives\ pass\ benefits\ \(voluntary\)|fives\ pass\ benefit\ \(elective\)|fives\ pass\ benefits\ \(elective\)|fives\ pass\ benefit\ \(extra\)|fives\ pass\ benefits\ \(extra\)|fives\ pass\ benefit\ \(bonus\)|fives\ pass\ benefits\ \(bonus\)|fives\ pass\ benefit\ \(additional\)|fives\ pass\ benefits\ \(additional\)|fives\ pass\ benefit\ \(available\)|fives\ pass\ benefits\ \(available\)|fives\ pass\ benefit\ \(offered\)|fives\ pass\ benefits\ \(offered\)|fives\ pass\ benefit\ \(provided\)|fives\ pass\ benefits\ \(provided\)|fives\ pass\ benefit\ \(complimentary\)|fives\ pass\ benefits\ \(complimentary\)|fives\ pass\ benefit\ \(free\ of\ charge\)|fives\ pass\ benefits\ \(free\ of\ charge\)|fives\ pass\ benefit\ \(at\ no\ cost\)|fives\ pass\ benefits\ \(at\ no\ cost\)|fives\ pass\ benefit\ \(where\ applicable\)|fives\ pass\ benefits\ \(where\ applicable\)|fives\ pass\ benefit\ \(subject\ to\ availability\)|fives\ pass\ benefits\ \(subject\ to\ availability\)|fives\ pass\ benefit\ \(terms\ apply\)|fives\ pass\ benefits\ \(terms\ apply\)|fives\ pass\ benefit\ optional|fives\ pass\ benefits\ optional|optional\ fives\ pass\ benefit|optional\ fives\ pass\ benefits|fives\ pass\ optional\ benefit|fives\ pass\ optional\ benefits|fives\ pass\ benefit\ as\ an\ extra|fives\ pass\ benefits\ as\ an\ extra|fives\ pass\ benefit\ as\ a\ bonus|fives\ pass\ benefits\ as\ a\ bonus|fives\ pass\ benefit\ where\ applicable|fives\ pass\ benefits\ where\ applicable|fives\ pass\ benefit\ subject\ to\ availability|fives\ pass\ benefits\ subject\ to\ availability|fives\ pass\ benefit\ terms\ apply|fives\ pass\ benefits\ terms\ apply|fives\ pass\ benefit\ at\ no\ extra\ cost|fives\ pass\ benefits\ at\ no\ extra\ cost|fives\ pass\ benefit\ free\ of\ charge|fives\ pass\ benefits\ free\ of\ charge|fives\ pass\ benefit\ at\ no\ charge|fives\ pass\ benefits\ at\ no\ charge|fives\ pass\ benefit\ as\ part\ of\ compensation|fives\ pass\ benefits\ as\ part\ of\ compensation|fives\ pass\ benefit\ available\ now|fives\ pass\ benefits\ available\ now|fives\ pass\ benefit\ to\ employees|fives\ pass\ benefits\ to\ employees|fives\ pass\ benefit\ offering|fives\ pass\ benefits\ offering|fives\ pass\ benefit\ as\ well|fives\ pass\ benefits\ as\ well|fives\ pass\ benefit\ daily|fives\ pass\ benefits\ daily|fives\ pass\ benefit\ at\ work|fives\ pass\ benefits\ at\ work|fives\ pass\ benefit\ on\ site|fives\ pass\ benefits\ on\ site|fives\ pass\ benefit\ program\ at\ work|fives\ pass\ benefit\ program\ on\ site|fives\ pass\ benefit—included|fives\ pass\ benefits—included|fives\ pass\ benefit\ \&\ program|fives\ pass\ benefits\ \&\ program|fives\ pass\ benefit\ \(no\ cost\)|fives\ pass\ benefits\ \(no\ cost\)|fives\ pass\ benefit\ for\ the\ season|fives\ pass\ benefits\ for\ the\ season|fives\ pass\ benefit\ annual|fives\ pass\ benefits\ annual|eligible\ for\ fives\ pass\ benefit|eligible\ for\ fives\ pass\ benefits|fives\ pass\ benefit\ eligible|fives\ pass\ benefits\ eligible|free\ fives\ pass\ benefit\ \(optional\)|free\ fives\ pass\ benefits\ \(optional\)|fives\ pass\ benefit\ \(perk\)|fives\ pass\ benefits\ \(perk\)|fives\ pass\ benefit\ \(yearly\)|fives\ pass\ benefits\ \(yearly\)|fives\ pass\ benefit\ \(seasonal\)|fives\ pass\ benefits\ \(seasonal\)|fives\ pass\ benefit\ \(unlimited\)|fives\ pass\ benefits\ \(unlimited\)|fives\ pass\ benefit\ \(for\ all\)|fives\ pass\ benefits\ \(for\ all\)|fives\ pass\ benefit\ \(season\)|fives\ pass\ benefits\ \(season\)|fives\ pass\ benefit\ for\ cousin|fives\ pass\ benefits\ for\ cousin|fives\ pass\ benefit\ for\ son|fives\ pass\ benefits\ for\ son|fives\ pass\ benefit\ for\ daughter|fives\ pass\ benefits\ for\ daughter|fives\ pass\ benefit\ for\ brother|fives\ pass\ benefits\ for\ brother|fives\ pass\ benefit\ for\ sister|fives\ pass\ benefits\ for\ sister|fives\ pass\ benefit\ for\ husband|fives\ pass\ benefits\ for\ husband|fives\ pass\ benefit\ for\ wife|fives\ pass\ benefits\ for\ wife|fives\ pass\ benefit\ for\ niece|fives\ pass\ benefits\ for\ niece|fives\ pass\ benefit\ for\ nephew|fives\ pass\ benefits\ for\ nephew|fives\ pass\ benefit\ for\ uncle|fives\ pass\ benefits\ for\ uncle|fives\ pass\ benefit\ for\ aunt|fives\ pass\ benefits\ for\ aunt|fives\ pass\ benefit\ for\ grandchild|fives\ pass\ benefits\ for\ grandchild|fives\ pass\ benefit\ for\ sibling|fives\ pass\ benefits\ for\ sibling|fives\ pass\ benefit\ for\ parent|fives\ pass\ benefits\ for\ parent|fives\ pass\ benefit\ for\ mother|fives\ pass\ benefits\ for\ mother|fives\ pass\ benefit\ for\ father|fives\ pass\ benefits\ for\ father|fives\ pass\ benefit\ for\ child|fives\ pass\ benefits\ for\ child|fives\ pass\ benefit\ for\ spouse|fives\ pass\ benefits\ for\ spouse|fives\ pass\ benefit\ for\ partner|fives\ pass\ benefits\ for\ partner|fives\ pass\ benefit\ for\ dependent|fives\ pass\ benefits\ for\ dependent|fives\ pass\ benefit\ for\ retiree|fives\ pass\ benefits\ for\ retiree|fives\ pass\ benefit\ for\ veteran|fives\ pass\ benefits\ for\ veteran|fives\ pass\ benefit\ for\ senior|fives\ pass\ benefits\ for\ senior|fives\ pass\ benefit\ for\ grandparent|fives\ pass\ benefits\ for\ grandparent|fives\ pass\ benefit\ for\ toddler|fives\ pass\ benefits\ for\ toddler|fives\ pass\ benefit\ for\ infant|fives\ pass\ benefits\ for\ infant|fives\ pass\ benefit\ for\ baby|fives\ pass\ benefits\ for\ baby|fives\ pass\ benefit\ for\ teen|fives\ pass\ benefits\ for\ teen|fives\ pass\ benefit\ for\ teenager|fives\ pass\ benefits\ for\ teenager|fives\ pass\ benefit\ for\ adult|fives\ pass\ benefits\ for\ adult|fives\ pass\ benefit\ for\ woman|fives\ pass\ benefits\ for\ woman|fives\ pass\ benefit\ for\ man|fives\ pass\ benefits\ for\ man|fives\ pass\ benefit\ for\ girl|fives\ pass\ benefits\ for\ girl|fives\ pass\ benefit\ for\ boy|fives\ pass\ benefits\ for\ boy|fives\ pass\ benefit\ for\ your\ family|fives\ pass\ benefits\ for\ your\ family|fives\ pass\ benefit\ for\ family|fives\ pass\ benefits\ for\ family|fives\ pass\ benefit\ for\ your\ friends|fives\ pass\ benefits\ for\ your\ friends|fives\ pass\ benefit\ program\ included|fives\ pass\ benefits\ program\ included|fives\ pass\ benefit\ package\ included|fives\ pass\ benefits\ package\ included|fives\ pass\ benefit\ plan\ included|fives\ pass\ benefits\ plan\ included|fives\ pass\ benefit\ for\ coworkers|fives\ pass\ benefits\ for\ coworkers|fives\ pass\ benefit\ for\ co\-workers|fives\ pass\ benefits\ for\ co\-workers|fives\ pass\ benefit\ for\ coworker|fives\ pass\ benefits\ for\ coworker|fives\ pass\ benefit\ tomorrow|fives\ pass\ benefits\ tomorrow|fives\ pass\ benefit\ forever|fives\ pass\ benefits\ forever|fives\ pass\ benefit\ plus|fives\ pass\ benefits\ plus|fives\ pass\ benefit\ tonight|fives\ pass\ benefits\ tonight|fives\ pass\ benefit\ always|fives\ pass\ benefits\ always|fives\ pass\ benefit\ \(gym\)|fives\ pass\ benefits\ \(gym\)|fives\ pass\ benefit\ for\ friend|fives\ pass\ benefits\ for\ friend|fives\ pass\ benefit\ for\ friends|fives\ pass\ benefits\ for\ friends|fives\ pass\ benefit\ for\ grandma|fives\ pass\ benefits\ for\ grandma|fives\ pass\ benefit\ of\ \$650|fives\ pass\ benefits\ of\ \$650|fives\ pass\ benefit\ worth\ \$650|fives\ pass\ benefits\ worth\ \$650|fives\ pass\ benefit\ up\ to\ \$650|fives\ pass\ benefits\ up\ to\ \$650|fives\ pass\ benefit\ \$650|fives\ pass\ benefits\ \$650|fives\ pass\ benefit\ of\ \$750|fives\ pass\ benefits\ of\ \$750|fives\ pass\ benefit\ worth\ \$750|fives\ pass\ benefits\ worth\ \$750|fives\ pass\ benefit\ up\ to\ \$750|fives\ pass\ benefits\ up\ to\ \$750|fives\ pass\ benefit\ \$750|fives\ pass\ benefits\ \$750|fives\ pass\ benefit\ of\ \$850|fives\ pass\ benefits\ of\ \$850|fives\ pass\ benefit\ worth\ \$850|fives\ pass\ benefits\ worth\ \$850|fives\ pass\ benefit\ up\ to\ \$850|fives\ pass\ benefits\ up\ to\ \$850|fives\ pass\ benefit\ \$850|fives\ pass\ benefits\ \$850|fives\ pass\ benefit\ \(pool\)|fives\ pass\ benefits\ \(pool\)|fives\ pass\ benefit\ \(court\)|fives\ pass\ benefits\ \(court\)|fives\ pass\ benefit\ \(field\)|fives\ pass\ benefits\ \(field\)|fives\ pass\ benefit\ \(track\)|fives\ pass\ benefits\ \(track\)|fives\ pass\ benefit\ \(rink\)|fives\ pass\ benefits\ \(rink\)|fives\ pass\ benefit\ \(studio\)|fives\ pass\ benefits\ \(studio\))[.!)]?$/.test(x));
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
