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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:lindyhop\ ticket\ benefit|lindyhop\ ticket\ benefit\ program|lindyhop\ ticket\ provided\ benefit|lindyhop\ ticket\ allowance\ benefit|lindyhop\ ticket\ stipend\ benefit|lindyhop\ ticket\ coverage\ benefit|lindyhop\ ticket\ perk\ benefit\ program|lindyhop\ ticket\ access\ benefit\ program|lindyhop\ ticket\ benefit\ provided|employee\ lindyhop\ ticket\ benefit|lindyhop\ ticket\ benefit\ program\ provided|lindyhop\ ticket\ benefits|lindyhop\ ticket\ benefit\ included|lindyhop\ ticket\ benefit\ package|includes\ lindyhop\ ticket\ benefit|free\ lindyhop\ ticket\ benefit|lindyhop\ ticket\ benefit\-program|lindyhop\-ticket\ benefit\-program|lindyhop\ ticket\ benefit\ plan|lindyhop\ ticket\ benefit\ offered|lindyhop\ ticket\ benefits\ program|lindyhop\ ticket\-benefit|lindyhop\-ticket\ benefit|lindyhop\-ticket\-benefit|lindyhop\ ticket\-benefit\ program|lindyhop\ ticket\ benefits\ package|employee\ lindyhop\ ticket\ benefits|lindyhop\ ticket\ benefits\ included|lindyhop\-ticket\ benefits|lindyhop\ ticket\ benefits\ plan|lindyhop\ ticket\ benefits\ offered|includes\ lindyhop\ ticket\ benefits|free\ lindyhop\ ticket\ benefits|a\ lindyhop\ ticket\ benefit|the\ lindyhop\ ticket\ benefit|\(lindyhop\ ticket\ benefit\)|lindyhop\ ticket\ benefit\?|lindyhop\ ticket\ benefit:|lindyhop–ticket\ benefit|a\ lindyhop\ ticket\ benefits|the\ lindyhop\ ticket\ benefits|free\ lindyhop\ ticket\ benefits\ program|includes\ lindyhop\ ticket\ benefit\ program|free\ lindyhop\ ticket\ benefit\ program|lindyhop\ ticket\ benefit\ available|lindyhop\ ticket\ benefits\ available|our\ lindyhop\ ticket\ benefit|with\ lindyhop\ ticket\ benefit|lindyhop\ ticket–benefit|lindyhop\ ticket\ benefit\ for\ employees|lindyhop\ ticket\ benefits\ for\ employees|lindyhop\ ticket\ benefit\ for\ staff|lindyhop\ ticket\ benefits\ for\ staff|lindyhop\ ticket\ benefit\ for\ all\ staff|lindyhop\ ticket\ benefits\ for\ all\ staff|lindyhop—ticket\ benefit|lindyhop\ ticket—benefit|lindyhop—ticket\ benefits|lindyhop\ ticket—benefits|lindyhop–ticket\ benefits|lindyhop\ ticket–benefits|lindyhop\ ticket\-benefits|lindyhop\-ticket\-benefits|lindyhop\ ticket\-benefits\ program|lindyhop\-ticket\ benefits\ program|lindyhop\ ticket\ benefit\ for\ all\ employees|lindyhop\ ticket\ benefits\ for\ all\ employees|lindyhop\-ticket\ benefit\ program|lindyhop\-ticket\ benefit\ plan|lindyhop\-ticket\ benefits\ plan|lindyhop\ ticket\ benefit\ programs|lindyhop\ ticket\ benefits\ programs|lindyhop\ ticket\ benefits\-program|lindyhop–ticket\ benefit\ program|lindyhop—ticket\ benefit\ program|a\ lindyhop\ ticket\ benefit\ program|the\ lindyhop\ ticket\ benefit\ program|a\ lindyhop\ ticket\ benefits\ program|lindyhop–ticket–benefit|lindyhop–ticket–benefits|lindyhop—ticket—benefit|lindyhop\ ticket\ benefit\ for\ team|lindyhop\ ticket\ benefits\ for\ team|lindyhop\ ticket\ benefit\ for\ the\ team|lindyhop\ ticket\ benefits\ for\ the\ team|including\ lindyhop\ ticket\ benefit|including\ lindyhop\ ticket\ benefits|includes\ a\ lindyhop\ ticket\ benefit|includes\ the\ lindyhop\ ticket\ benefit|including\ a\ lindyhop\ ticket\ benefit|including\ the\ lindyhop\ ticket\ benefit|your\ lindyhop\ ticket\ benefit|lindyhop\ ticket\ benefit\ packages|lindyhop\ ticket\ benefit\ plans|lindyhop\ ticket\ benefits\ packages|lindyhop\ ticket\ benefits\ plans|lindyhop\ ticket\ benefit\ for\ everyone|lindyhop\ ticket\ benefits\ for\ everyone|lindyhop\ ticket\ benefit\ for\ members|lindyhop\ ticket\ benefit\ for\ workers|lindyhop—ticket—benefits|lindyhop\ ticket\ benefit\ for\ team\ members|lindyhop\ ticket\ benefit\ for\ colleagues|lindyhop\ ticket\ benefits\ for\ colleagues|lindyhop\ ticket\ benefit\ for\ teammates|lindyhop\ ticket\ benefits\ for\ teammates|lindyhop\ ticket\ benefits\ for\ workers|lindyhop\ ticket\ benefit\ for\ all\ workers|lindyhop\ ticket\ benefit\ for\ personnel|lindyhop\ ticket\ benefits\ for\ personnel|lindyhop\ ticket\ benefits\ for\ all\ workers|lindyhop\ ticket\ benefits\ for\ all\ members|lindyhop\ ticket\ benefit\ for\ all\ members|lindyhop\ ticket\ benefit\ program\ for\ employees|lindyhop\ ticket\ benefits\ program\ for\ employees|lindyhop\ ticket\ benefit\ plan\ for\ staff|lindyhop\ ticket\ benefits\ plan\ for\ staff|lindyhop\ ticket\ benefit\ program\ for\ staff|lindyhop\ ticket\ benefit\ plan\ for\ employees|lindyhop\ ticket\ benefits\ program\ for\ staff|lindyhop\ ticket\ benefits\ plan\ for\ employees|lindyhop\ ticket\ benefit\ for\ our\ staff|lindyhop\ ticket\ benefits\ for\ our\ staff|lindyhop\ ticket\ benefit\ for\ our\ team|lindyhop\ ticket\ benefits\ for\ our\ team|lindyhop\ ticket\ benefit\ for\ our\ employees|employee\ lindyhop\ ticket\ benefit\ program|employee\ lindyhop\ ticket\ benefits\ program|employee\ lindyhop\ ticket\ benefit\ plan|employees\ lindyhop\ ticket\ benefit\ program|staff\ lindyhop\ ticket\ benefit\ program|monthly\ lindyhop\ ticket\ benefit|monthly\ lindyhop\ ticket\ benefits|monthly\ lindyhop\ ticket\ benefit\ program|monthly\ lindyhop\ ticket\ benefits\ program|monthly\ lindyhop\ ticket\ benefit\ plan|monthly\ lindyhop\ ticket\ benefits\ plan|free\ lindyhop\ ticket\ benefit\ plan|free\ lindyhop\ ticket\ benefits\ plan|lindyhop\ ticket\ benefit\ plan\ provided|lindyhop\ ticket\ benefits\ plan\ provided|lindyhop\ ticket\ benefit\ package\ provided|our\ lindyhop\ ticket\ benefits|lindyhop\-ticket\ benefit\ for\ staff|lindyhop\-ticket\ benefits\ for\ staff|lindyhop\-ticket\ benefit\ for\ employees|lindyhop\-ticket\ benefit\ for\ team|lindyhop\-ticket\ benefit\ for\ all\ employees|lindyhop\-ticket\ benefit\ for\ all\ staff|lindyhop\ ticket\ benefit\ for\ contractors|lindyhop\ ticket\ benefits\ for\ contractors|lindyhop\ ticket\ benefit\ scheme|lindyhop\ ticket\ benefits\ scheme|a\ lindyhop\-ticket\-benefit|a\ lindyhop\-ticket\ benefit|a\ lindyhop\ ticket\-benefit|the\ lindyhop\-ticket\-benefit|the\ lindyhop\-ticket\ benefits|the\ lindyhop\ ticket\-benefits|the\ lindyhop\-ticket\-benefits|lindyhop\-ticket\ benefits\ programs|lindyhop\-ticket\-benefits\ programs|lindyhop\ ticket\-benefits\ programs|annual\ lindyhop\ ticket\ benefit|annual\ lindyhop\ ticket\ benefits|annual\ lindyhop\ ticket\ benefit\ program|annual\ lindyhop\ ticket\ benefit\ plan|lindyhop\ ticket\ benefit\ for\ interns|lindyhop\ ticket\ benefits\ for\ interns|lindyhop\ ticket\ benefit\ program\ for\ interns|generous\ lindyhop\ ticket\ benefit|generous\ lindyhop\ ticket\ benefits|lindyhop\ ticket\ benefit\ for\ you|lindyhop\ ticket\ benefits\ for\ you|with\ a\ lindyhop\ ticket\ benefit|with\ a\ lindyhop\ ticket\ benefits|lindyhop\ ticket\ benefit\ program\ for\ team|lindyhop\ ticket\ benefits\ program\ for\ team|lindyhop\ ticket\ benefit\ plan\ for\ team|lindyhop\ ticket\ benefits\ plan\ for\ team|lindyhop\ ticket\ benefit\ program\ for\ the\ team|lindyhop\ ticket\ benefit\ plan\ for\ the\ team|lindyhop\ ticket\ benefit\ program\ for\ our\ team|lindyhop\ ticket\ benefit\ plan\ for\ our\ team|lindyhop\ ticket\ benefit\ package\ for\ team|lindyhop\ ticket\ benefits\ package\ for\ team|lindyhop\ ticket\ benefit\ programs\ for\ team|lindyhop\ ticket\ benefit\ plans\ for\ team|lindyhop\ ticket\ benefit\ for\ new\ hires|lindyhop\ ticket\ benefits\ for\ new\ hires|lindyhop\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ lindyhop\ ticket\ benefit|quarterly\ lindyhop\ ticket\ benefits|quarterly\ lindyhop\ ticket\ benefit\ program|quarterly\ lindyhop\ ticket\ benefit\ plan|lindyhop\ tickets\ benefit|lindyhop\ tickets\ benefits|lindyhop\ ticket\ benefit\ monthly|lindyhop\ ticket\ benefits\ monthly|wellness\ lindyhop\ ticket\ benefit|lindyhop\ ticket\ benefit\.\.\.|lindyhop\ ticket\ benefit\ program\ for\ all\ employees|lindyhop\ ticket\ benefit\ plan\ for\ all\ staff|lindyhop\ ticket\ benefit\ package\ for\ employees|lindyhop\ ticket\ benefit\ program\ for\ contractors|lindyhop\ ticket\ benefit\ scheme\ for\ employees|lindyhop\ ticket\ benefit\ for\ all\ team\ members|lindyhop\ ticket\ benefit\ available\ for\ employees|lindyhop\ ticket\ benefit\ included\ for\ staff|lindyhop\ ticket\ benefit\ stipend|lindyhop\ ticket\ benefit\ of\ \$100|lindyhop\ ticket\ benefits\ program\ for\ all\ employees|lindyhop\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ lindyhop\ ticket\ benefit|free\ monthly\ lindyhop\ ticket\ benefits|monthly\ free\ lindyhop\ ticket\ benefit|free\ weekly\ lindyhop\ ticket\ benefit|free\ annual\ lindyhop\ ticket\ benefit|free\ quarterly\ lindyhop\ ticket\ benefit|weekly\ lindyhop\ ticket\ benefit|weekly\ lindyhop\ ticket\ benefits|daily\ lindyhop\ ticket\ benefit|daily\ lindyhop\ ticket\ benefits|generous\ lindyhop\ ticket\ benefit\ program|generous\ lindyhop\ ticket\ benefits\ program|generous\ lindyhop\ ticket\ benefit\ plan|generous\ lindyhop\ ticket\ benefit\ package|monthly\ lindyhop\ ticket\ benefit\ package|monthly\ lindyhop\ ticket\ benefits\ package|annual\ lindyhop\ ticket\ benefit\ package|quarterly\ lindyhop\ ticket\ benefit\ package|weekly\ lindyhop\ ticket\ benefit\ package|monthly\ lindyhop\ ticket\ stipend\ benefit|lindyhop\ ticket\ benefit\ entitlement|lindyhop\ ticket\ benefits\ entitlement|lindyhop\ ticket\ benefit\ offer|lindyhop\ ticket\ benefits\ offer|lindyhop\ ticket\ benefit\ perk|lindyhop\ ticket\ benefits\ perk|lindyhop\ ticket\ benefit\ available\ for\ staff|lindyhop\ ticket\ benefit\ \(included\)|lindyhop\ ticket\ benefits\ \(included\)|free\ lindyhop\ ticket\ benefit\ for\ staff|free\ lindyhop\ ticket\ benefits\ for\ staff|free\ lindyhop\ ticket\ benefit\ for\ employees|free\ lindyhop\ ticket\ benefits\ for\ employees|free\ lindyhop\ ticket\ benefit\ for\ team|free\ lindyhop\ ticket\ benefit\ for\ all\ staff|free\ lindyhop\ ticket\ benefit\ for\ our\ staff|free\ lindyhop\ ticket\ benefit\ for\ our\ team|our\ lindyhop\ ticket\ benefit\ program|our\ lindyhop\ ticket\ benefits\ program|our\ lindyhop\ ticket\ benefit\ plan|our\ lindyhop\ ticket\ benefits\ plan|our\ lindyhop\ ticket\ benefit\ package|our\ lindyhop\ ticket\ benefits\ package|your\ lindyhop\ ticket\ benefit\ program|your\ lindyhop\ ticket\ benefit\ plan|lindyhop\ ticket\ benefit\ for\ remote\ staff|lindyhop\ ticket\ benefits\ for\ remote\ staff|lindyhop\ ticket\ benefit\ for\ remote\ employees|lindyhop\ ticket\ benefits\ for\ remote\ employees|lindyhop\ ticket\ benefit\ for\ remote\ team|lindyhop\ ticket\ benefit\ for\ remote\ workers|lindyhop\ ticket\ benefit\ for\ remote\ team\ members|remote\ lindyhop\ ticket\ benefit|remote\ lindyhop\ ticket\ benefits|remote\ lindyhop\ ticket\ benefit\ program|lindyhop\ ticket\ benefit\ for\ hybrid\ staff|lindyhop\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ lindyhop\ ticket\ benefit|lindyhop\ ticket\ benefit\ for\ on\-site\ staff|staff\ lindyhop\ ticket\ benefit|staff\ lindyhop\ ticket\ benefits|lindyhop\ ticket\ benefit\ schemes|lindyhop\ ticket\ benefits\ schemes|lindyhop\ ticket\ benefit\ of\ \$50|lindyhop\ ticket\ benefits\ of\ \$50|lindyhop\ ticket\ benefit\ of\ \$25|lindyhop\ ticket\ benefit\ of\ \$200|monthly\ free\ lindyhop\ ticket\ benefits|free\ monthly\ lindyhop\ ticket\ benefit\ program|with\ lindyhop\ ticket\ benefits|with\ the\ lindyhop\ ticket\ benefit|with\ the\ lindyhop\ ticket\ benefits|our\ lindyhop\ ticket\ benefit\ for\ staff|our\ lindyhop\ ticket\ benefits\ for\ staff|our\ lindyhop\ ticket\ benefit\ for\ employees|our\ lindyhop\ ticket\ benefit\ for\ team|your\ lindyhop\ ticket\ benefit\ for\ staff|lindyhop\ ticket\ benefits\ provided|lindyhop\ ticket\ benefit\ provided\ for\ staff|weekly\ lindyhop\ ticket\ benefit\ program|weekly\ lindyhop\ ticket\ benefits\ program|weekly\ lindyhop\ ticket\ benefit\ plan|daily\ lindyhop\ ticket\ benefit\ program|lindyhop\ ticket\ benefit\ for\ part\-timers|lindyhop\ ticket\ benefits\ for\ part\-timers|lindyhop\ ticket\ benefit\ for\ part\-time\ staff|lindyhop\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ lindyhop\ ticket\ benefit|complimentary\ lindyhop\ ticket\ benefits|lindyhop\ ticket\ benefit\ for\ vendors|lindyhop\ ticket\ benefits\ for\ vendors|lindyhop\ ticket\ benefit\ onsite|lindyhop\ ticket\ benefits\ onsite|lindyhop\ ticket\ benefit\ on\-site|lindyhop\ ticket\ benefit\ for\ seasonal\ staff|lindyhop\ ticket\ benefits\ for\ seasonal\ staff|lindyhop\ ticket\ benefit\ for\ temporary\ staff|lindyhop\ ticket\ benefits\ for\ temporary\ staff|lindyhop\ ticket\ benefit\ for\ contract\ staff|lindyhop\ ticket\ benefits\ for\ contract\ staff|lindyhop\ ticket\ benefits\ for\ on\-site\ staff|lindyhop\ ticket\ benefits\ for\ on\-site\ employees|lindyhop\ ticket\ benefits\ for\ hybrid\ staff|lindyhop\ ticket\ benefits\ for\ hybrid\ employees|lindyhop\ ticket\ benefit\ for\ hybrid\ team|lindyhop\ ticket\ benefits\ for\ hybrid\ team|lindyhop\ ticket\ benefits\ for\ remote\ workers|lindyhop\ ticket\ benefit\ for\ on\-site\ team|lindyhop\ ticket\ benefits\ for\ on\-site\ team|lindyhop\ ticket\ benefit\ for\ on\-site\ workers|lindyhop\ ticket\ benefits\ for\ on\-site\ workers|lindyhop\ ticket\ benefit\ included\ for\ everyone|lindyhop\ ticket\ benefits\ included\ for\ everyone|lindyhop\ ticket\ benefit\ \(free\)|lindyhop\ ticket\ benefits\ \(free\)|lindyhop\ ticket\ benefit\ for\ seasonal\ employees|lindyhop\ ticket\ benefit\ for\ temporary\ employees|seasonal\ lindyhop\ ticket\ benefit|temporary\ lindyhop\ ticket\ benefit|lindyhop\ ticket\ benefit\ for\ seasonal\ workers|lindyhop\ ticket\ benefits\ for\ seasonal\ workers|lindyhop\ ticket\ benefit\ for\ contract\ workers|lindyhop\ ticket\ benefits\ for\ contract\ workers|lindyhop\ ticket\ benefit\ for\ hybrid\ workers|lindyhop\ ticket\ benefits\ for\ hybrid\ workers|lindyhop\ ticket\ benefit\ options|lindyhop\ ticket\ benefits\ options|lindyhop\ ticket\ benefit\ option|lindyhop\ ticket\ benefit\ for\ volunteers|lindyhop\ ticket\ benefits\ for\ volunteers|lindyhop\ ticket\ benefits\?|lindyhop\ ticket\ benefits:|lindyhop\ ticket\ benefits\.|lindyhop\ ticket\ benefits!|lindyhop\ ticket\ benefits\)|lindyhop\ ticket\ benefit\ included\ for\ all|employees\ lindyhop\ ticket\ benefit|employees\ lindyhop\ ticket\ benefits|a\ lindyhop\ ticket\ benefit\ for\ employees|a\ lindyhop\ ticket\ benefit\ for\ staff|the\ lindyhop\ ticket\ benefit\ for\ employees|the\ lindyhop\ ticket\ benefit\ for\ staff|lindyhop\ ticket\ benefit\ for\ the\ whole\ team|lindyhop\ ticket\ benefits\ for\ the\ whole\ team|lindyhop\ ticket\ benefit\ for\ everybody|lindyhop\ ticket\ benefits\ for\ everybody|paid\ lindyhop\ ticket\ benefit|paid\ lindyhop\ ticket\ benefits|lindyhop\ ticket\ benefit\ reimbursement|lindyhop\ ticket\ benefits\ reimbursement|lindyhop\ ticket\ benefit\ for\ new\ staff|lindyhop\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ lindyhop\ ticket\ benefit|includes\ generous\ lindyhop\ ticket\ benefit|lindyhop\ ticket\ benefit\ for\ new\ employees|lindyhop\ ticket\ benefits\ for\ new\ employees|lindyhop\ ticket\ benefit\ for\ all|lindyhop\ ticket\ benefits\ for\ all|lindyhop\ ticket\ benefit\ for\ the\ staff|lindyhop\ ticket\ benefits\ for\ the\ staff|lindyhop\ ticket\ benefit\ for\ the\ employees|lindyhop\ ticket\ benefits\ for\ the\ employees|lindyhop\ ticket\ benefit\ for\ people|lindyhop\ ticket\ benefits\ for\ people|lindyhop\ ticket\ benefit\ for\ the\ office|lindyhop\ ticket\ benefits\ for\ the\ office|offers\ lindyhop\ ticket\ benefit|offers\ lindyhop\ ticket\ benefits|lindyhop\ ticket\ benefit\ at\ no\ cost|lindyhop\ ticket\ benefits\ at\ no\ cost|lindyhop\ ticket\ benefit\ annually|lindyhop\ ticket\ benefits\ annually|lindyhop\ ticket\ benefit\ yearly|lindyhop\ ticket\ benefits\ yearly|lindyhop\ ticket\ benefit\ for\ staff\ members|lindyhop\ ticket\ benefits\ for\ staff\ members|lindyhop\ ticket\ benefit\ of\ \$75|lindyhop\ ticket\ benefit\ of\ \$150|lindyhop\ ticket\ benefit\ of\ \$1000|yearly\ lindyhop\ ticket\ benefit|yearly\ lindyhop\ ticket\ benefits|we\ offer\ a\ lindyhop\ ticket\ benefit|we\ offer\ lindyhop\ ticket\ benefit|lindyhop\ ticket\ benefit\ applies|lindyhop\ ticket\ benefits\ apply|lindyhop\ ticket\ benefit\ eligibility|lindyhop\ ticket\ benefits\ eligibility|lindyhop\ ticket\ benefit\ for\ freelancers|lindyhop\ ticket\ benefits\ for\ freelancers|lindyhop\ ticket\ benefit\ for\ gig\ workers|lindyhop\ ticket\ benefit\ for\ shift\ workers|lindyhop\ ticket\ benefit\ for\ night\ staff|lindyhop\ ticket\ benefit\ for\ weekend\ staff|lindyhop\ ticket\ benefit\ for\ hourly\ staff|lindyhop\ ticket\ benefit\ for\ managers|lindyhop\ ticket\ benefit\ for\ directors|lindyhop\ ticket\ benefit\ for\ drivers|lindyhop\ ticket\ benefit\ for\ nurses|lindyhop\ ticket\ benefit\ for\ trainees|lindyhop\ ticket\ benefit\ for\ part\-time\ workers|lindyhop\ ticket\ benefits\ for\ part\-time\ workers|lindyhop\ ticket\ benefit\ for\ full\-time\ workers|lindyhop\ ticket\ benefits\ for\ full\-time\ workers|lindyhop\ ticket\ benefit\ for\ our\ contractors|lindyhop\ ticket\ benefits\ for\ our\ contractors|lindyhop\ ticket\ benefit\ of\ \$250|lindyhop\ ticket\ benefit\ of\ \$300|lindyhop\ ticket\ benefit\ worth\ \$100|lindyhop\ ticket\ benefit\ worth\ \$500|lindyhop\ ticket\ benefit\ up\ to\ \$100|lindyhop\ ticket\ benefits\ up\ to\ \$100|lindyhop\ ticket\ benefit\ \(monthly\)|lindyhop\ ticket\ benefits\ \(monthly\)|lindyhop\ ticket\ benefit\ \(remote\)|lindyhop\ ticket\ benefit\ \(for\ employees\)|lindyhop\ ticket\ benefit\ subsidy|lindyhop\ ticket\ benefit\ discount|lindyhop\ ticket\ benefit\ voucher|subsidized\ lindyhop\ ticket\ benefit|subsidized\ lindyhop\ ticket\ benefits|company\ lindyhop\ ticket\ benefit|company\ lindyhop\ ticket\ benefits|lindyhop\ ticket\ benefit\ –\ program|lindyhop\ ticket\ benefit\ –\ included|lindyhop\ ticket\ benefit!!|lindyhop\ ticket\ benefits!!|lindyhop\ ticket\ benefit!\?|lindyhop\ ticket\ benefit\ for\ students|lindyhop\ ticket\ benefits\ for\ students|lindyhop\ ticket\ benefit\ for\ learners|lindyhop\ ticket\ benefits\ for\ learners|lindyhop\ ticket\ benefit\ for\ pupils|lindyhop\ ticket\ benefit\ for\ teachers|lindyhop\ ticket\ benefit\ for\ parents|lindyhop\ ticket\ benefit\ for\ graduates|lindyhop\ ticket\ benefit\ for\ alumni|lindyhop\ ticket\ benefit\ for\ a\ student|student\ lindyhop\ ticket\ benefit|student\ lindyhop\ ticket\ benefits|lindyhop\ ticket\ benefit\ credit|lindyhop\ ticket\ benefits\ credit|lindyhop\ ticket\ benefit\ credits|lindyhop\ ticket\ benefit\ worth\ \$250|lindyhop\ ticket\ benefits\ worth\ \$250|lindyhop\ ticket\ benefit\ worth\ \$50|lindyhop\ ticket\ benefit\ worth\ \$200|lindyhop\ ticket\ benefit\ worth\ \$75|lindyhop\ ticket\ benefit\ worth\ \$150|lindyhop\ ticket\ benefit\ of\ \$500|lindyhop\ ticket\ benefits\ of\ \$500|lindyhop\ ticket\ benefit\ up\ to\ \$250|lindyhop\ ticket\ benefits\ up\ to\ \$250|lindyhop\ ticket\ benefit\ allowance|lindyhop\ ticket\ benefits\ allowance|lindyhop\ ticket\ benefit\ cashback|lindyhop\ ticket\ benefit\ rebate|lindyhop\ ticket\ benefit\ refund|lindyhop\ ticket\ benefit\-programs|lindyhop\ ticket\ benefits\-programs|lindyhop\ ticket\ benefit\-plans|lindyhop\ ticket\ benefit\-packages|lindyhop\ ticket\ benefit–program|lindyhop\ ticket\ benefit–programs|lindyhop\ ticket\ benefit–plan|lindyhop\ ticket\ benefit–plans|lindyhop\ ticket\ benefit–package|lindyhop\ ticket\ benefit–packages|lindyhop\ ticket\ benefits–program|lindyhop\ ticket\ benefits–programs|lindyhop\ ticket\ benefit—program|lindyhop\ ticket\ benefit—programs|lindyhop\ ticket\ benefit—plan|lindyhop\ ticket\ benefit—package|lindyhop\ ticket\ benefit\ \(staff\)|lindyhop\ ticket\ benefits\ \(staff\)|lindyhop\ ticket\ benefit\ \(employees\)|lindyhop\ ticket\ benefit\ \(team\)|lindyhop\ ticket\ benefit\ \(all\ staff\)|lindyhop\ ticket\ benefit\ \(everyone\)|lindyhop\ ticket\ benefit\ \(for\ staff\)|no\ lindyhop\ ticket\ benefit|no\ lindyhop\ ticket\ benefits|lindyhop\ ticket\ benefit\ policy|lindyhop\ ticket\ benefits\ policy|lindyhop\ ticket\ benefit\ policies|lindyhop\ ticket\ benefits–plan|lindyhop\ ticket\ benefits–plans|lindyhop\ ticket\ benefits–package|lindyhop\ ticket\ benefits–packages|lindyhop\ ticket\ benefits—program|lindyhop\ ticket\ benefits—programs|lindyhop\ ticket\ benefits—plan|lindyhop\ ticket\ benefits—plans|lindyhop\ ticket\ benefits—package|lindyhop\ ticket\ benefits—packages|lindyhop\ ticket\ benefit—plans|lindyhop\ ticket\ benefit—packages|lindyhop\ ticket\ benefit\-perk|lindyhop\ ticket\ benefit\-perks|lindyhop\ ticket\ benefits\-perk|lindyhop\ ticket\ benefit\-scheme|lindyhop\ ticket\ benefit\-schemes|lindyhop\ ticket\ benefit\-option|lindyhop\ ticket\ benefit\-options|lindyhop\ ticket\ benefit\-policy|lindyhop\ ticket\ benefit\-policies|lindyhop\ ticket\ benefit\-entitlement|lindyhop\ ticket\ benefit\-reimbursement|lindyhop\ ticket\ benefit\-stipend|lindyhop\ ticket\ benefit\-allowance|a\ lindyhop\ ticket\ benefit\ plan|a\ lindyhop\ ticket\ benefit\ plans|a\ lindyhop\ ticket\ benefit\ package|a\ lindyhop\ ticket\ benefit\ packages|a\ lindyhop\ ticket\ benefits\ plan|a\ lindyhop\ ticket\ benefits\ package|a\ lindyhop\ ticket\ benefit\ perk|a\ lindyhop\ ticket\ benefit\ scheme|a\ lindyhop\ ticket\ benefit\ policy|the\ lindyhop\ ticket\ benefit\ plan|the\ lindyhop\ ticket\ benefit\ package|the\ lindyhop\ ticket\ benefits\ plan|the\ lindyhop\ ticket\ benefits\ package|the\ lindyhop\ ticket\ benefit\ perk|the\ lindyhop\ ticket\ benefit\ scheme|lindyhop\ ticket\ benefit\ today|lindyhop\ ticket\ benefits\ today|lindyhop\ ticket\ benefit\ now|lindyhop\ ticket\ benefits\ now|lindyhop\ ticket\ benefit\ plan\ today|lindyhop\ ticket\ benefit\ program\ today|lindyhop\ ticket\ benefit\ of\ \$400|lindyhop\ ticket\ benefits\ of\ \$400|lindyhop\ ticket\ benefit\ worth\ \$400|lindyhop\ ticket\ benefits\ worth\ \$400|lindyhop\ ticket\ benefit\ up\ to\ \$400|lindyhop\ ticket\ benefits\ up\ to\ \$400|lindyhop\ ticket\ benefit\ of\ \$600|lindyhop\ ticket\ benefits\ of\ \$600|lindyhop\ ticket\ benefit\ worth\ \$600|lindyhop\ ticket\ benefits\ worth\ \$600|lindyhop\ ticket\ benefit\ up\ to\ \$600|lindyhop\ ticket\ benefits\ up\ to\ \$600|lindyhop\ ticket\ benefit\ of\ \$800|lindyhop\ ticket\ benefits\ of\ \$800|lindyhop\ ticket\ benefit\ worth\ \$800|lindyhop\ ticket\ benefits\ worth\ \$800|lindyhop\ ticket\ benefit\ up\ to\ \$800|lindyhop\ ticket\ benefits\ up\ to\ \$800|lindyhop\ ticket\ benefit\ for\ dads|lindyhop\ ticket\ benefits\ for\ dads|lindyhop\ ticket\ benefit\ for\ fathers|lindyhop\ ticket\ benefits\ for\ fathers|lindyhop\ ticket\ benefits\ for\ parents|lindyhop\ ticket\ benefit\ for\ crew|lindyhop\ ticket\ benefits\ for\ crew|lindyhop\ ticket\ benefit\ for\ aides|lindyhop\ ticket\ benefits\ for\ aides|lindyhop\ ticket\ benefit\ for\ temps|lindyhop\ ticket\ benefits\ for\ temps|lindyhop\ ticket\ benefit\ for\ helpers|lindyhop\ ticket\ benefits\ for\ helpers|lindyhop\ ticket\ benefit\ for\ apprentices|lindyhop\ ticket\ benefits\ for\ apprentices|lindyhop\ ticket\ benefit\ for\ applicants|lindyhop\ ticket\ benefits\ for\ applicants|lindyhop\ ticket\ benefit\ for\ candidates|lindyhop\ ticket\ benefits\ for\ candidates|lindyhop\ ticket\ benefit\ for\ executives|lindyhop\ ticket\ benefits\ for\ executives|lindyhop\ ticket\ benefit\ bonus|lindyhop\ ticket\ benefits\ bonus|lindyhop\ ticket\ benefit\ grant|lindyhop\ ticket\ benefits\ grant|lindyhop\ ticket\ benefit\ points|lindyhop\ ticket\ benefits\ points|lindyhop\ ticket\ benefit\ reward|lindyhop\ ticket\ benefits\ reward|lindyhop\ ticket\ benefit\ coverage|lindyhop\ ticket\ benefits\ coverage|lindyhop\ ticket\ benefit\ fund|lindyhop\ ticket\ benefits\ fund|lindyhop\ ticket\ benefit\ support|lindyhop\ ticket\ benefits\ support|additional\ lindyhop\ ticket\ benefit|additional\ lindyhop\ ticket\ benefits|extra\ lindyhop\ ticket\ benefit|extra\ lindyhop\ ticket\ benefits|lindyhop\ ticket\ benefit\ \$400|lindyhop\ ticket\ benefits\ \$400|lindyhop\ ticket\ benefit\ \$600|lindyhop\ ticket\ benefits\ \$600|lindyhop\ ticket\ benefit\ \$800|lindyhop\ ticket\ benefits\ \$800|lindyhop\ ticket\ benefit\ \$900|lindyhop\ ticket\ benefits\ \$900|lindyhop\ ticket\ benefit\ of\ \$900|lindyhop\ ticket\ benefits\ of\ \$900|lindyhop\ ticket\ benefit\ worth\ \$900|lindyhop\ ticket\ benefits\ worth\ \$900|lindyhop\ ticket\ benefit\ up\ to\ \$900|lindyhop\ ticket\ benefits\ up\ to\ \$900|lindyhop\ ticket\ benefit\ for\ moms|lindyhop\ ticket\ benefits\ for\ moms|lindyhop\ ticket\ benefit\ for\ mothers|lindyhop\ ticket\ benefits\ for\ mothers|lindyhop\ ticket\ benefit\ for\ kids|lindyhop\ ticket\ benefits\ for\ kids|lindyhop\ ticket\ benefit\ for\ children|lindyhop\ ticket\ benefits\ for\ children|lindyhop\ ticket\ benefit\ for\ seniors|lindyhop\ ticket\ benefits\ for\ seniors|lindyhop\ ticket\ benefit\ for\ retirees|lindyhop\ ticket\ benefits\ for\ retirees|lindyhop\ ticket\ benefit\ for\ veterans|lindyhop\ ticket\ benefits\ for\ veterans|lindyhop\ ticket\ benefit\ for\ spouses|lindyhop\ ticket\ benefits\ for\ spouses|lindyhop\ ticket\ benefit\ for\ partners|lindyhop\ ticket\ benefits\ for\ partners|lindyhop\ ticket\ benefit\ for\ families|lindyhop\ ticket\ benefits\ for\ families|lindyhop\ ticket\ benefit\ for\ dependents|lindyhop\ ticket\ benefits\ for\ dependents|lindyhop\ ticket\ benefit\ card|lindyhop\ ticket\ benefits\ card|lindyhop\ ticket\ benefit\ pass|lindyhop\ ticket\ benefits\ pass|lindyhop\ ticket\ benefit\ access|lindyhop\ ticket\ benefits\ access|lindyhop\ ticket\ benefit\ entry|lindyhop\ ticket\ benefits\ entry|lindyhop\ ticket\ benefit\ \$1000|lindyhop\ ticket\ benefits\ \$1000|lindyhop\ ticket\ benefit\ worth\ \$1000|lindyhop\ ticket\ benefits\ worth\ \$1000|lindyhop\ ticket\ benefit\ up\ to\ \$1000|lindyhop\ ticket\ benefits\ up\ to\ \$1000|lindyhop\ ticket\ benefit\ \$125|lindyhop\ ticket\ benefits\ \$125|lindyhop\ ticket\ benefit\ \$175|lindyhop\ ticket\ benefits\ \$175|lindyhop\ ticket\ benefit\ for\ grandparents|lindyhop\ ticket\ benefits\ for\ grandparents|lindyhop\ ticket\ benefit\ for\ toddlers|lindyhop\ ticket\ benefits\ for\ toddlers|lindyhop\ ticket\ benefit\ for\ infants|lindyhop\ ticket\ benefits\ for\ infants|lindyhop\ ticket\ benefit\ for\ babies|lindyhop\ ticket\ benefits\ for\ babies|lindyhop\ ticket\ benefit\ for\ teens|lindyhop\ ticket\ benefits\ for\ teens|lindyhop\ ticket\ benefit\ for\ teenagers|lindyhop\ ticket\ benefits\ for\ teenagers|lindyhop\ ticket\ benefit\ for\ adults|lindyhop\ ticket\ benefits\ for\ adults|lindyhop\ ticket\ benefit\ for\ women|lindyhop\ ticket\ benefits\ for\ women|lindyhop\ ticket\ benefit\ for\ men|lindyhop\ ticket\ benefits\ for\ men|lindyhop\ ticket\ benefit\ for\ girls|lindyhop\ ticket\ benefits\ for\ girls|lindyhop\ ticket\ benefit\ for\ boys|lindyhop\ ticket\ benefits\ for\ boys|lindyhop\ ticket\ benefit\ ticket|lindyhop\ ticket\ benefits\ ticket|lindyhop\ ticket\ benefits\ voucher|lindyhop\ ticket\ benefit\ membership|lindyhop\ ticket\ benefits\ membership|lindyhop\ ticket\ benefit\ subscription|lindyhop\ ticket\ benefits\ subscription|lindyhop\ ticket\ benefit\ \$1500|lindyhop\ ticket\ benefits\ \$1500|lindyhop\ ticket\ benefit\ worth\ \$1500|lindyhop\ ticket\ benefits\ worth\ \$1500|lindyhop\ ticket\ benefit\ up\ to\ \$1500|lindyhop\ ticket\ benefits\ up\ to\ \$1500|lindyhop\ ticket\ benefit\ \$225|lindyhop\ ticket\ benefits\ \$225|lindyhop\ ticket\ benefit\ \$275|lindyhop\ ticket\ benefits\ \$275|lindyhop\ ticket\ benefit\ is\ included|lindyhop\ ticket\ benefits\ are\ included|lindyhop\ ticket\ benefit\ is\ provided|lindyhop\ ticket\ benefits\ are\ provided|lindyhop\ ticket\ benefit\ \-\ included|lindyhop\ ticket\ benefits\ \-\ included|lindyhop\ ticket\ benefit\ \-\ provided|lindyhop\ ticket\ benefits\ \-\ provided|a\ monthly\ lindyhop\ ticket\ benefit|a\ monthly\ lindyhop\ ticket\ benefits|the\ monthly\ lindyhop\ ticket\ benefit|lindyhop\ ticket\ benefit\ per\ month|lindyhop\ ticket\ benefits\ per\ month|lindyhop\ ticket\ benefit\ per\ year|lindyhop\ ticket\ benefits\ per\ year|lindyhop\ ticket\ benefit\ \(worth\ \$100\)|lindyhop\ ticket\ benefits\ \(worth\ \$100\)|lindyhop\ ticket\ benefit\ \&\ more|lindyhop\ ticket\ benefits\ \&\ more|lindyhop\ ticket\ benefit\ from\ day\ one|lindyhop\ ticket\ benefits\ from\ day\ one|lindyhop\ ticket\ benefit\ for\ every\ employee|lindyhop\ ticket\ benefits\ for\ every\ employee|lindyhop\ ticket\ benefit\ for\ each\ employee|lindyhop\ ticket\ benefits\ for\ each\ employee|lindyhop\ ticket\ benefit\ for\ every\ worker|lindyhop\ ticket\ benefits\ for\ every\ worker|lindyhop\ ticket\ benefit\ for\ each\ worker|lindyhop\ ticket\ benefits\ for\ each\ worker|lindyhop\ ticket\ benefit\ for\ employee|lindyhop\ ticket\ benefits\ for\ employee|lindyhop\ ticket\ benefit\ for\ worker|lindyhop\ ticket\ benefits\ for\ worker|lindyhop\ ticket\ benefit\ for\ all\ the\ staff|lindyhop\ ticket\ benefits\ for\ all\ the\ staff|lindyhop\ ticket\ benefit\ for\ all\ the\ employees|lindyhop\ ticket\ benefits\ for\ all\ the\ employees|lindyhop\ ticket\ benefit\ perks|lindyhop\ ticket\ benefits\ perks|lindyhop\ ticket\ benefit\ weekly|lindyhop\ ticket\ benefits\ weekly|lindyhop\ ticket\ benefit\ \$700|lindyhop\ ticket\ benefits\ \$700|lindyhop\ ticket\ benefit\ \$500|lindyhop\ ticket\ benefits\ \$500|lindyhop\ ticket\ benefit\ worth\ \$950|lindyhop\ ticket\ benefits\ worth\ \$950|lindyhop\ ticket\ benefit\ worth\ \$700|lindyhop\ ticket\ benefits\ worth\ \$700|lindyhop\ ticket\ benefit\ up\ to\ \$700|lindyhop\ ticket\ benefits\ up\ to\ \$700|lindyhop\ ticket\ benefit\ for\ sons|lindyhop\ ticket\ benefits\ for\ sons|lindyhop\ ticket\ benefit\ for\ daughters|lindyhop\ ticket\ benefits\ for\ daughters|lindyhop\ ticket\ benefit\ for\ siblings|lindyhop\ ticket\ benefits\ for\ siblings|lindyhop\ ticket\ benefit\ for\ brothers|lindyhop\ ticket\ benefits\ for\ brothers|lindyhop\ ticket\ benefit\ for\ sisters|lindyhop\ ticket\ benefits\ for\ sisters|lindyhop\ ticket\ benefit\ for\ husbands|lindyhop\ ticket\ benefits\ for\ husbands|lindyhop\ ticket\ benefit\ for\ wives|lindyhop\ ticket\ benefits\ for\ wives|lindyhop\ ticket\ benefit\ for\ grandchildren|lindyhop\ ticket\ benefits\ for\ grandchildren|lindyhop\ ticket\ benefit\ for\ nieces|lindyhop\ ticket\ benefits\ for\ nieces|lindyhop\ ticket\ benefit\ for\ nephews|lindyhop\ ticket\ benefits\ for\ nephews|lindyhop\ ticket\ benefit\ for\ uncles|lindyhop\ ticket\ benefits\ for\ uncles|lindyhop\ ticket\ benefit\ for\ aunts|lindyhop\ ticket\ benefits\ for\ aunts|lindyhop\ ticket\ benefit\ for\ cousins|lindyhop\ ticket\ benefits\ for\ cousins|lindyhop\ ticket\ benefit\ wallet|lindyhop\ ticket\ benefits\ wallet|lindyhop\ ticket\ benefit\ gift|lindyhop\ ticket\ benefits\ gift|lindyhop\ ticket\ benefit\ coupon|lindyhop\ ticket\ benefits\ coupon|lindyhop\ ticket\ benefit\ deal|lindyhop\ ticket\ benefits\ deal|lindyhop\ ticket\ benefit\ credit\ card|lindyhop\ ticket\ benefits\ credit\ card|lindyhop\ ticket\ benefit\ gift\ card|lindyhop\ ticket\ benefits\ gift\ card|lindyhop\ ticket\ benefit\ \$2000|lindyhop\ ticket\ benefits\ \$2000|lindyhop\ ticket\ benefit\ worth\ \$2000|lindyhop\ ticket\ benefits\ worth\ \$2000|lindyhop\ ticket\ benefit\ up\ to\ \$2000|lindyhop\ ticket\ benefits\ up\ to\ \$2000|lindyhop\ ticket\ benefit\ \$325|lindyhop\ ticket\ benefits\ \$325|lindyhop\ ticket\ benefit\ \$375|lindyhop\ ticket\ benefits\ \$375|lindyhop\ ticket\ benefit…|lindyhop\ ticket\ benefits…|lindyhop\ ticket\ benefit\ …|lindyhop\ ticket\ benefits\ …|lindyhop\ ticket\ benefit\-|lindyhop\ ticket\ benefits\-|lindyhop\ ticket\ benefit\ \-|lindyhop\ ticket\ benefits\ \-|lindyhop\ ticket\ benefit–|lindyhop\ ticket\ benefits–|lindyhop\ ticket\ benefit—|lindyhop\ ticket\ benefits—|lindyhop\ ticket\ benefit\ wallet\ for\ employees|lindyhop\ ticket\ benefits\ wallet\ for\ employees|lindyhop\ ticket\ benefit\ wallet\ for\ staff|lindyhop\ ticket\ benefits\ wallet\ for\ staff|lindyhop\ ticket\ benefit\ for\ in\-laws|lindyhop\ ticket\ benefits\ for\ in\-laws|lindyhop\ ticket\ benefit\ for\ stepchildren|lindyhop\ ticket\ benefits\ for\ stepchildren|lindyhop\ ticket\ benefit\ for\ stepkids|lindyhop\ ticket\ benefits\ for\ stepkids|lindyhop\ ticket\ benefit\ for\ foster\ children|lindyhop\ ticket\ benefits\ for\ foster\ children|lindyhop\ ticket\ benefit\ for\ adopted\ children|lindyhop\ ticket\ benefits\ for\ adopted\ children|lindyhop\ ticket\ benefit\ for\ godchildren|lindyhop\ ticket\ benefits\ for\ godchildren|lindyhop\ ticket\ benefit\ for\ grandsons|lindyhop\ ticket\ benefits\ for\ grandsons|lindyhop\ ticket\ benefit\ for\ granddaughters|lindyhop\ ticket\ benefits\ for\ granddaughters|lindyhop\ ticket\ benefit\ for\ great\-grandchildren|lindyhop\ ticket\ benefits\ for\ great\-grandchildren|lindyhop\ ticket\ benefit\ for\ parents\-in\-law|lindyhop\ ticket\ benefits\ for\ parents\-in\-law|lindyhop\ ticket\ benefit\ for\ mothers\-in\-law|lindyhop\ ticket\ benefits\ for\ mothers\-in\-law|lindyhop\ ticket\ benefit\ for\ fathers\-in\-law|lindyhop\ ticket\ benefits\ for\ fathers\-in\-law|lindyhop\ ticket\ benefit\ for\ sisters\-in\-law|lindyhop\ ticket\ benefits\ for\ sisters\-in\-law|lindyhop\ ticket\ benefit\ for\ brothers\-in\-law|lindyhop\ ticket\ benefits\ for\ brothers\-in\-law|lindyhop\ ticket\ benefit\ check|lindyhop\ ticket\ benefits\ check|lindyhop\ ticket\ benefit\ payout|lindyhop\ ticket\ benefits\ payout|lindyhop\ ticket\ benefit\ app|lindyhop\ ticket\ benefits\ app|lindyhop\ ticket\ benefit\ portal|lindyhop\ ticket\ benefits\ portal|lindyhop\ ticket\ benefit\ account|lindyhop\ ticket\ benefits\ account|lindyhop\ ticket\ benefit\ balance|lindyhop\ ticket\ benefits\ balance|lindyhop\ ticket\ benefit\ \$2500|lindyhop\ ticket\ benefits\ \$2500|lindyhop\ ticket\ benefit\ worth\ \$2500|lindyhop\ ticket\ benefits\ worth\ \$2500|lindyhop\ ticket\ benefit\ up\ to\ \$2500|lindyhop\ ticket\ benefits\ up\ to\ \$2500|lindyhop\ ticket\ benefit\ \$100|lindyhop\ ticket\ benefits\ \$100|lindyhop\ ticket\ benefit\ \$425|lindyhop\ ticket\ benefits\ \$425|lindyhop\ ticket\ benefit\ \$475|lindyhop\ ticket\ benefits\ \$475|lindyhop\ ticket\ benefit\ each\ month|lindyhop\ ticket\ benefits\ each\ month|lindyhop\ ticket\ benefit\ every\ month|lindyhop\ ticket\ benefits\ every\ month|lindyhop\ ticket\ benefit\ each\ year|lindyhop\ ticket\ benefits\ each\ year|lindyhop\ ticket\ benefit\ every\ year|lindyhop\ ticket\ benefits\ every\ year|lindyhop\ ticket\ benefit\ each\ week|lindyhop\ ticket\ benefits\ each\ week|lindyhop\ ticket\ benefit\ every\ week|lindyhop\ ticket\ benefits\ every\ week|lindyhop\ ticket\ benefit\ each\ day|lindyhop\ ticket\ benefits\ each\ day|lindyhop\ ticket\ benefit\ every\ day|lindyhop\ ticket\ benefits\ every\ day|lindyhop\ ticket\ benefit\ per\ week|lindyhop\ ticket\ benefits\ per\ week|lindyhop\ ticket\ benefit\ per\ day|lindyhop\ ticket\ benefits\ per\ day|lindyhop\ ticket\ benefit;|lindyhop\ ticket\ benefits;|lindyhop\ ticket\ benefit,|lindyhop\ ticket\ benefits,|lindyhop\ ticket\ benefit\ check\ for\ employees|lindyhop\ ticket\ benefits\ check\ for\ employees|lindyhop\ ticket\ benefit\ account\ for\ staff|lindyhop\ ticket\ benefits\ account\ for\ staff|free\ lindyhop\ ticket\ benefits\ for\ all\ staff|free\ lindyhop\ ticket\ benefit\ for\ all\ employees|free\ lindyhop\ ticket\ benefits\ for\ all\ employees|free\ lindyhop\ ticket\ benefits\ for\ team|free\ lindyhop\ ticket\ benefit\ for\ volunteers|free\ lindyhop\ ticket\ benefits\ for\ volunteers|free\ lindyhop\ ticket\ benefit\ for\ workers|free\ lindyhop\ ticket\ benefits\ for\ workers|free\ lindyhop\ ticket\ benefit\ for\ everyone|free\ lindyhop\ ticket\ benefits\ for\ everyone|free\ lindyhop\ ticket\ benefit\ for\ team\ members|free\ lindyhop\ ticket\ benefits\ for\ team\ members|free\ lindyhop\ ticket\ benefit\ for\ colleagues|free\ lindyhop\ ticket\ benefits\ for\ colleagues|includes\ lindyhop\ ticket\ benefit\ for\ staff|includes\ lindyhop\ ticket\ benefits\ for\ staff|includes\ lindyhop\ ticket\ benefit\ for\ employees|includes\ lindyhop\ ticket\ benefits\ for\ employees|includes\ lindyhop\ ticket\ benefit\ for\ all\ staff|includes\ lindyhop\ ticket\ benefits\ for\ all\ staff|includes\ lindyhop\ ticket\ benefit\ for\ all\ employees|includes\ lindyhop\ ticket\ benefits\ for\ all\ employees|includes\ lindyhop\ ticket\ benefit\ for\ team|includes\ lindyhop\ ticket\ benefits\ for\ team|includes\ lindyhop\ ticket\ benefit\ for\ volunteers|includes\ lindyhop\ ticket\ benefits\ for\ volunteers|includes\ lindyhop\ ticket\ benefit\ for\ workers|includes\ lindyhop\ ticket\ benefits\ for\ workers|includes\ lindyhop\ ticket\ benefit\ for\ everyone|includes\ lindyhop\ ticket\ benefits\ for\ everyone|includes\ lindyhop\ ticket\ benefit\ for\ team\ members|includes\ lindyhop\ ticket\ benefits\ for\ team\ members|includes\ lindyhop\ ticket\ benefit\ for\ colleagues|includes\ lindyhop\ ticket\ benefits\ for\ colleagues|with\ lindyhop\ ticket\ benefit\ for\ staff|with\ lindyhop\ ticket\ benefits\ for\ staff|with\ lindyhop\ ticket\ benefit\ for\ employees|with\ lindyhop\ ticket\ benefits\ for\ employees|with\ lindyhop\ ticket\ benefit\ for\ all\ staff|with\ lindyhop\ ticket\ benefits\ for\ all\ staff|with\ lindyhop\ ticket\ benefit\ for\ all\ employees|with\ lindyhop\ ticket\ benefits\ for\ all\ employees|with\ lindyhop\ ticket\ benefit\ for\ team|with\ lindyhop\ ticket\ benefits\ for\ team|with\ lindyhop\ ticket\ benefit\ for\ volunteers|with\ lindyhop\ ticket\ benefits\ for\ volunteers|with\ lindyhop\ ticket\ benefit\ for\ workers|with\ lindyhop\ ticket\ benefits\ for\ workers|with\ lindyhop\ ticket\ benefit\ for\ everyone|with\ lindyhop\ ticket\ benefits\ for\ everyone|with\ lindyhop\ ticket\ benefit\ for\ team\ members|with\ lindyhop\ ticket\ benefits\ for\ team\ members|with\ lindyhop\ ticket\ benefit\ for\ colleagues|with\ lindyhop\ ticket\ benefits\ for\ colleagues|our\ lindyhop\ ticket\ benefits\ for\ employees|our\ lindyhop\ ticket\ benefit\ for\ all\ staff|our\ lindyhop\ ticket\ benefits\ for\ all\ staff|our\ lindyhop\ ticket\ benefit\ for\ all\ employees|our\ lindyhop\ ticket\ benefits\ for\ all\ employees|our\ lindyhop\ ticket\ benefits\ for\ team|our\ lindyhop\ ticket\ benefit\ for\ volunteers|our\ lindyhop\ ticket\ benefits\ for\ volunteers|our\ lindyhop\ ticket\ benefit\ for\ workers|our\ lindyhop\ ticket\ benefits\ for\ workers|our\ lindyhop\ ticket\ benefit\ for\ everyone|our\ lindyhop\ ticket\ benefits\ for\ everyone|our\ lindyhop\ ticket\ benefit\ for\ team\ members|our\ lindyhop\ ticket\ benefits\ for\ team\ members|our\ lindyhop\ ticket\ benefit\ for\ colleagues|our\ lindyhop\ ticket\ benefits\ for\ colleagues|your\ lindyhop\ ticket\ benefits\ for\ staff|your\ lindyhop\ ticket\ benefit\ for\ employees|your\ lindyhop\ ticket\ benefits\ for\ employees|your\ lindyhop\ ticket\ benefit\ for\ all\ staff|your\ lindyhop\ ticket\ benefits\ for\ all\ staff|your\ lindyhop\ ticket\ benefit\ for\ all\ employees|your\ lindyhop\ ticket\ benefits\ for\ all\ employees|your\ lindyhop\ ticket\ benefit\ for\ team|your\ lindyhop\ ticket\ benefits\ for\ team|your\ lindyhop\ ticket\ benefit\ for\ volunteers|your\ lindyhop\ ticket\ benefits\ for\ volunteers|your\ lindyhop\ ticket\ benefit\ for\ workers|your\ lindyhop\ ticket\ benefits\ for\ workers|your\ lindyhop\ ticket\ benefit\ for\ everyone|your\ lindyhop\ ticket\ benefits\ for\ everyone|your\ lindyhop\ ticket\ benefit\ for\ team\ members|your\ lindyhop\ ticket\ benefits\ for\ team\ members|your\ lindyhop\ ticket\ benefit\ for\ colleagues|your\ lindyhop\ ticket\ benefits\ for\ colleagues|lindyhop\ ticket\ benefit\ for\ widows|lindyhop\ ticket\ benefits\ for\ widows|lindyhop\ ticket\ benefit\ for\ widowers|lindyhop\ ticket\ benefits\ for\ widowers|lindyhop\ ticket\ benefit\ for\ orphans|lindyhop\ ticket\ benefits\ for\ orphans|lindyhop\ ticket\ benefit\ for\ foster\ parents|lindyhop\ ticket\ benefits\ for\ foster\ parents|lindyhop\ ticket\ benefit\ for\ single\ parents|lindyhop\ ticket\ benefits\ for\ single\ parents|lindyhop\ ticket\ benefit\ for\ new\ parents|lindyhop\ ticket\ benefits\ for\ new\ parents|lindyhop\ ticket\ benefit\ for\ expecting\ mothers|lindyhop\ ticket\ benefits\ for\ expecting\ mothers|lindyhop\ ticket\ benefit\ for\ pregnant\ women|lindyhop\ ticket\ benefits\ for\ pregnant\ women|lindyhop\ ticket\ benefit\ helpline|lindyhop\ ticket\ benefits\ helpline|lindyhop\ ticket\ benefit\ hotline|lindyhop\ ticket\ benefits\ hotline|lindyhop\ ticket\ benefit\ center|lindyhop\ ticket\ benefits\ center|lindyhop\ ticket\ benefit\ centre|lindyhop\ ticket\ benefits\ centre|lindyhop\ ticket\ benefit\ office|lindyhop\ ticket\ benefits\ office|lindyhop\ ticket\ benefit\ desk|lindyhop\ ticket\ benefits\ desk|lindyhop\ ticket\ benefit\ line|lindyhop\ ticket\ benefits\ line|lindyhop\ ticket\ benefit\ \$3000|lindyhop\ ticket\ benefits\ \$3000|lindyhop\ ticket\ benefit\ worth\ \$3000|lindyhop\ ticket\ benefits\ worth\ \$3000|lindyhop\ ticket\ benefit\ up\ to\ \$3000|lindyhop\ ticket\ benefits\ up\ to\ \$3000|lindyhop\ ticket\ benefit\ \$525|lindyhop\ ticket\ benefits\ \$525|lindyhop\ ticket\ benefit\ \$575|lindyhop\ ticket\ benefits\ \$575|lindyhop\ ticket\ benefit\ twice\ a\ month|lindyhop\ ticket\ benefits\ twice\ a\ month|lindyhop\ ticket\ benefit\ twice\ a\ year|lindyhop\ ticket\ benefits\ twice\ a\ year|lindyhop\ ticket\ benefit\ once\ a\ month|lindyhop\ ticket\ benefits\ once\ a\ month|lindyhop\ ticket\ benefit\ once\ a\ year|lindyhop\ ticket\ benefits\ once\ a\ year|lindyhop\ ticket\ benefit\.\.|lindyhop\ ticket\ benefits\.\.|free\ lindyhop\-ticket\ benefit|free\ lindyhop\-ticket\ benefits|includes\ lindyhop\-ticket\ benefit|includes\ lindyhop\-ticket\ benefits|with\ lindyhop\-ticket\ benefit|with\ lindyhop\-ticket\ benefits|our\ lindyhop\-ticket\ benefit|our\ lindyhop\-ticket\ benefits|your\ lindyhop\-ticket\ benefit|your\ lindyhop\-ticket\ benefits|a\ lindyhop\-ticket\ benefits|the\ lindyhop\-ticket\ benefit|monthly\ lindyhop\-ticket\ benefit|monthly\ lindyhop\-ticket\ benefits|annual\ lindyhop\-ticket\ benefit|annual\ lindyhop\-ticket\ benefits|generous\ lindyhop\-ticket\ benefit|generous\ lindyhop\-ticket\ benefits|paid\ lindyhop\-ticket\ benefit|paid\ lindyhop\-ticket\ benefits|lindyhop\-ticket\ benefits\ for\ employees|lindyhop\-ticket\ benefits\ for\ all\ staff|lindyhop\-ticket\ benefits\ for\ all\ employees|lindyhop\-ticket\ benefits\ for\ team|lindyhop\-ticket\ benefit\ for\ volunteers|lindyhop\-ticket\ benefits\ for\ volunteers|lindyhop\-ticket\ benefit\ for\ workers|lindyhop\-ticket\ benefits\ for\ workers|lindyhop\-ticket\ benefit\ for\ everyone|lindyhop\-ticket\ benefits\ for\ everyone|lindyhop\-ticket\ benefit\ for\ team\ members|lindyhop\-ticket\ benefits\ for\ team\ members|lindyhop\-ticket\ benefit\ for\ colleagues|lindyhop\-ticket\ benefits\ for\ colleagues|lindyhop\-ticket\ benefit\ for\ contractors|lindyhop\-ticket\ benefits\ for\ contractors|lindyhop\-ticket\ benefit\ for\ interns|lindyhop\-ticket\ benefits\ for\ interns|lindyhop\-ticket\ benefit\ package|lindyhop\-ticket\ benefits\ package|lindyhop\-ticket\ benefit\ scheme|lindyhop\-ticket\ benefits\ scheme|lindyhop\-ticket\ benefit\ policy|lindyhop\-ticket\ benefits\ policy|lindyhop\-ticket\ benefit\ perk|lindyhop\-ticket\ benefits\ perk|lindyhop\-ticket\ benefit\ options|lindyhop\-ticket\ benefits\ options|lindyhop\ ticket\ benefit\ \$3500|lindyhop\ ticket\ benefits\ \$3500|lindyhop\ ticket\ benefit\ worth\ \$3500|lindyhop\ ticket\ benefits\ worth\ \$3500|lindyhop\ ticket\ benefit\ up\ to\ \$3500|lindyhop\ ticket\ benefits\ up\ to\ \$3500|lindyhop\ ticket\ benefit\ \$625|lindyhop\ ticket\ benefits\ \$625|lindyhop\ ticket\ benefit\ \$675|lindyhop\ ticket\ benefits\ \$675|lindyhop\ ticket\ benefit\ for\ stepparents|lindyhop\ ticket\ benefits\ for\ stepparents|lindyhop\ ticket\ benefit\ for\ stepmothers|lindyhop\ ticket\ benefits\ for\ stepmothers|lindyhop\ ticket\ benefit\ for\ stepfathers|lindyhop\ ticket\ benefits\ for\ stepfathers|lindyhop\ ticket\ benefit\ for\ godparents|lindyhop\ ticket\ benefits\ for\ godparents|lindyhop\ ticket\ benefit\ for\ godmothers|lindyhop\ ticket\ benefits\ for\ godmothers|lindyhop\ ticket\ benefit\ for\ godfathers|lindyhop\ ticket\ benefits\ for\ godfathers|lindyhop\ ticket\ benefit\ for\ boyfriends|lindyhop\ ticket\ benefits\ for\ boyfriends|lindyhop\ ticket\ benefit\ for\ girlfriends|lindyhop\ ticket\ benefits\ for\ girlfriends|lindyhop\ ticket\ benefit\ marketplace|lindyhop\ ticket\ benefits\ marketplace|lindyhop\ ticket\ benefit\ store|lindyhop\ ticket\ benefits\ store|lindyhop\ ticket\ benefit\ shop|lindyhop\ ticket\ benefits\ shop|lindyhop\ ticket\ benefit\ catalog|lindyhop\ ticket\ benefits\ catalog|lindyhop\ ticket\ benefit\ catalogue|lindyhop\ ticket\ benefits\ catalogue|lindyhop\ ticket\ benefit\ directory|lindyhop\ ticket\ benefits\ directory|lindyhop\ ticket\ benefit\ guide|lindyhop\ ticket\ benefits\ guide|lindyhop\ ticket\ benefit\ handbook|lindyhop\ ticket\ benefits\ handbook|lindyhop\ ticket\ benefit\ every\ other\ month|lindyhop\ ticket\ benefits\ every\ other\ month|lindyhop\ ticket\ benefit\ every\ other\ year|lindyhop\ ticket\ benefits\ every\ other\ year|lindyhop\ ticket\ benefit\ every\ other\ week|lindyhop\ ticket\ benefits\ every\ other\ week|lindyhop\ ticket\ benefit\ twice\ weekly|lindyhop\ ticket\ benefits\ twice\ weekly|lindyhop\ ticket\ benefit\ twice\ monthly|lindyhop\ ticket\ benefits\ twice\ monthly|lindyhop\ ticket\ benefit\ twice\ yearly|lindyhop\ ticket\ benefits\ twice\ yearly|lindyhop\ ticket\ benefit\ once\ weekly|lindyhop\ ticket\ benefits\ once\ weekly|lindyhop\ ticket\ benefits\.\.\.|"lindyhop\ ticket\ benefit"|"lindyhop\ ticket\ benefits"|'lindyhop\ ticket\ benefit'|'lindyhop\ ticket\ benefits'|“lindyhop\ ticket\ benefit”|“lindyhop\ ticket\ benefits”|‘lindyhop\ ticket\ benefit’|‘lindyhop\ ticket\ benefits’|\[lindyhop\ ticket\ benefit\]|\[lindyhop\ ticket\ benefits\]|\{lindyhop\ ticket\ benefit\}|\{lindyhop\ ticket\ benefits\}|«lindyhop\ ticket\ benefit»|«lindyhop\ ticket\ benefits»|\(lindyhop\ ticket\ benefit|\(lindyhop\ ticket\ benefits|\[lindyhop\ ticket\ benefit|\[lindyhop\ ticket\ benefits|lindyhop​\ ticket\ benefit|lindyhop​\ ticket\ benefits|lindyhop\ ticket\ bene​fit|lindyhop\ ticket\ bene​fits|lindyhop‌\ ticket\ benefit|lindyhop‌\ ticket\ benefits|lindyhop\ ticket\ bene‌fit|lindyhop\ ticket\ bene‌fits|lindyhop‍\ ticket\ benefit|lindyhop‍\ ticket\ benefits|lindyhop\ ticket\ bene‍fit|lindyhop\ ticket\ bene‍fits|lindyhop­\ ticket\ benefit|lindyhop­\ ticket\ benefits|lindyhop\ ticket\ bene­fit|lindyhop\ ticket\ bene­fits|lindyhop⁠\ ticket\ benefit|lindyhop⁠\ ticket\ benefits|lindyhop\ ticket\ bene⁠fit|lindyhop\ ticket\ bene⁠fits|lindyhop﻿\ ticket\ benefit|lindyhop﻿\ ticket\ benefits|lindyhop\ ticket\ bene﻿fit|lindyhop\ ticket\ bene﻿fits|lindyhop\ ticket\ benefit\ \&\ perks|lindyhop\ ticket\ benefits\ \&\ perks|lindyhop\ ticket\ benefit\ \+\ perks|lindyhop\ ticket\ benefits\ \+\ perks|lindyhop\ ticket\ benefit\ \&\ benefits|lindyhop\ ticket\ benefits\ \&\ benefits|lindyhop\ ticket\ benefit\ \+\ benefits|lindyhop\ ticket\ benefits\ \+\ benefits|lindyhop\ ticket\ benefit\ \&\ extras|lindyhop\ ticket\ benefits\ \&\ extras|lindyhop\ ticket\ benefit\ \+\ extras|lindyhop\ ticket\ benefits\ \+\ extras|plus\ lindyhop\ ticket\ benefit|plus\ lindyhop\ ticket\ benefits|plus\ lindyhop\ ticket\ benefit\ program|plus\ lindyhop\ ticket\ benefits\ program|also\ lindyhop\ ticket\ benefit|also\ lindyhop\ ticket\ benefits|also\ lindyhop\ ticket\ benefit\ program|also\ lindyhop\ ticket\ benefits\ program|our\ lindyhop\ ticket\ benefit\ scheme|our\ lindyhop\ ticket\ benefits\ scheme|our\ lindyhop\ ticket\ benefit\ perk|our\ lindyhop\ ticket\ benefits\ perk|your\ lindyhop\ ticket\ benefits\ program|your\ lindyhop\ ticket\ benefits\ plan|your\ lindyhop\ ticket\ benefit\ package|your\ lindyhop\ ticket\ benefits\ package|your\ lindyhop\ ticket\ benefit\ scheme|your\ lindyhop\ ticket\ benefits\ scheme|your\ lindyhop\ ticket\ benefit\ perk|your\ lindyhop\ ticket\ benefits\ perk|the\ lindyhop\ ticket\ benefits\ program|the\ lindyhop\ ticket\ benefits\ scheme|the\ lindyhop\ ticket\ benefits\ perk|a\ lindyhop\ ticket\ benefits\ scheme|a\ lindyhop\ ticket\ benefits\ perk|free\ lindyhop\ ticket\ benefit\ package|free\ lindyhop\ ticket\ benefits\ package|free\ lindyhop\ ticket\ benefit\ scheme|free\ lindyhop\ ticket\ benefits\ scheme|free\ lindyhop\ ticket\ benefit\ perk|free\ lindyhop\ ticket\ benefits\ perk|staff\ lindyhop\ ticket\ benefits\ program|staff\ lindyhop\ ticket\ benefit\ plan|staff\ lindyhop\ ticket\ benefits\ plan|staff\ lindyhop\ ticket\ benefit\ package|staff\ lindyhop\ ticket\ benefits\ package|staff\ lindyhop\ ticket\ benefit\ scheme|staff\ lindyhop\ ticket\ benefits\ scheme|staff\ lindyhop\ ticket\ benefit\ perk|staff\ lindyhop\ ticket\ benefits\ perk|employee\ lindyhop\ ticket\ benefits\ plan|employee\ lindyhop\ ticket\ benefit\ package|employee\ lindyhop\ ticket\ benefits\ package|employee\ lindyhop\ ticket\ benefit\ scheme|employee\ lindyhop\ ticket\ benefits\ scheme|employee\ lindyhop\ ticket\ benefit\ perk|employee\ lindyhop\ ticket\ benefits\ perk|monthly\ lindyhop\ ticket\ benefit\ scheme|monthly\ lindyhop\ ticket\ benefits\ scheme|monthly\ lindyhop\ ticket\ benefit\ perk|monthly\ lindyhop\ ticket\ benefits\ perk|annual\ lindyhop\ ticket\ benefits\ program|annual\ lindyhop\ ticket\ benefits\ plan|annual\ lindyhop\ ticket\ benefits\ package|annual\ lindyhop\ ticket\ benefit\ scheme|annual\ lindyhop\ ticket\ benefits\ scheme|annual\ lindyhop\ ticket\ benefit\ perk|annual\ lindyhop\ ticket\ benefits\ perk|generous\ lindyhop\ ticket\ benefits\ plan|generous\ lindyhop\ ticket\ benefits\ package|generous\ lindyhop\ ticket\ benefit\ scheme|generous\ lindyhop\ ticket\ benefits\ scheme|generous\ lindyhop\ ticket\ benefit\ perk|generous\ lindyhop\ ticket\ benefits\ perk|paid\ lindyhop\ ticket\ benefit\ program|paid\ lindyhop\ ticket\ benefits\ program|paid\ lindyhop\ ticket\ benefit\ plan|paid\ lindyhop\ ticket\ benefits\ plan|paid\ lindyhop\ ticket\ benefit\ package|paid\ lindyhop\ ticket\ benefits\ package|paid\ lindyhop\ ticket\ benefit\ scheme|paid\ lindyhop\ ticket\ benefits\ scheme|paid\ lindyhop\ ticket\ benefit\ perk|paid\ lindyhop\ ticket\ benefits\ perk|includes\ lindyhop\ ticket\ benefits\ program|includes\ lindyhop\ ticket\ benefit\ plan|includes\ lindyhop\ ticket\ benefits\ plan|includes\ lindyhop\ ticket\ benefit\ package|includes\ lindyhop\ ticket\ benefits\ package|includes\ lindyhop\ ticket\ benefit\ scheme|includes\ lindyhop\ ticket\ benefits\ scheme|includes\ lindyhop\ ticket\ benefit\ perk|includes\ lindyhop\ ticket\ benefits\ perk|with\ lindyhop\ ticket\ benefit\ program|with\ lindyhop\ ticket\ benefits\ program|with\ lindyhop\ ticket\ benefit\ plan|with\ lindyhop\ ticket\ benefits\ plan|with\ lindyhop\ ticket\ benefit\ package|with\ lindyhop\ ticket\ benefits\ package|with\ lindyhop\ ticket\ benefit\ scheme|with\ lindyhop\ ticket\ benefits\ scheme|with\ lindyhop\ ticket\ benefit\ perk|with\ lindyhop\ ticket\ benefits\ perk|lindyhop\ ticket\ benefit\ for\ fiances|lindyhop\ ticket\ benefits\ for\ fiances|lindyhop\ ticket\ benefit\ for\ fiancees|lindyhop\ ticket\ benefits\ for\ fiancees|lindyhop\ ticket\ benefit\ for\ roommates|lindyhop\ ticket\ benefits\ for\ roommates|lindyhop\ ticket\ benefit\ for\ housemates|lindyhop\ ticket\ benefits\ for\ housemates|lindyhop\ ticket\ benefit\ for\ neighbors|lindyhop\ ticket\ benefits\ for\ neighbors|lindyhop\ ticket\ benefit\ for\ neighbours|lindyhop\ ticket\ benefits\ for\ neighbours|lindyhop\ ticket\ benefit\ for\ guests|lindyhop\ ticket\ benefits\ for\ guests|lindyhop\ ticket\ benefit\ for\ visitors|lindyhop\ ticket\ benefits\ for\ visitors|lindyhop\ ticket\ benefit\ lounge|lindyhop\ ticket\ benefits\ lounge|lindyhop\ ticket\ benefit\ room|lindyhop\ ticket\ benefits\ room|lindyhop\ ticket\ benefit\ space|lindyhop\ ticket\ benefits\ space|lindyhop\ ticket\ benefit\ area|lindyhop\ ticket\ benefits\ area|lindyhop\ ticket\ benefit\ zone|lindyhop\ ticket\ benefits\ zone|lindyhop\ ticket\ benefit\ corner|lindyhop\ ticket\ benefits\ corner|lindyhop\ ticket\ benefit\ hub|lindyhop\ ticket\ benefits\ hub|lindyhop\ ticket\ benefit\ club|lindyhop\ ticket\ benefits\ club|lindyhop\ ticket\ benefit\ \$4000|lindyhop\ ticket\ benefits\ \$4000|lindyhop\ ticket\ benefit\ worth\ \$4000|lindyhop\ ticket\ benefits\ worth\ \$4000|lindyhop\ ticket\ benefit\ up\ to\ \$4000|lindyhop\ ticket\ benefits\ up\ to\ \$4000|lindyhop\ ticket\ benefit\ \$725|lindyhop\ ticket\ benefits\ \$725|lindyhop\ ticket\ benefit\ \$775|lindyhop\ ticket\ benefits\ \$775|lindyhop\ ticket\ benefit\ every\ fortnight|lindyhop\ ticket\ benefits\ every\ fortnight|lindyhop\ ticket\ benefit\ fortnightly|lindyhop\ ticket\ benefits\ fortnightly|lindyhop\ ticket\ benefit\ biweekly|lindyhop\ ticket\ benefits\ biweekly|lindyhop\ ticket\ benefit\ every\ two\ weeks|lindyhop\ ticket\ benefits\ every\ two\ weeks|lindyhop\ ticket\ benefit\ every\ two\ months|lindyhop\ ticket\ benefits\ every\ two\ months|lindyhop\ ticket\ benefit\~|lindyhop\ ticket\ benefits\~|lindyhop\ ticket\ benefit\*|lindyhop\ ticket\ benefits\*|lindyhop\ ticket\ benefit\ for\ landlords|lindyhop\ ticket\ benefits\ for\ landlords|lindyhop\ ticket\ benefit\ for\ landladies|lindyhop\ ticket\ benefits\ for\ landladies|lindyhop\ ticket\ benefit\ for\ tenants|lindyhop\ ticket\ benefits\ for\ tenants|lindyhop\ ticket\ benefit\ for\ renters|lindyhop\ ticket\ benefits\ for\ renters|lindyhop\ ticket\ benefit\ for\ homeowners|lindyhop\ ticket\ benefits\ for\ homeowners|lindyhop\ ticket\ benefit\ for\ residents|lindyhop\ ticket\ benefits\ for\ residents|lindyhop\ ticket\ benefit\ for\ occupants|lindyhop\ ticket\ benefits\ for\ occupants|lindyhop\ ticket\ benefit\ for\ dwellers|lindyhop\ ticket\ benefits\ for\ dwellers|lindyhop\ ticket\ benefit\ for\ lodgers|lindyhop\ ticket\ benefits\ for\ lodgers|lindyhop\ ticket\ benefit\ for\ boarders|lindyhop\ ticket\ benefits\ for\ boarders|lindyhop\ ticket\ benefit\ arena|lindyhop\ ticket\ benefits\ arena|lindyhop\ ticket\ benefit\ stadium|lindyhop\ ticket\ benefits\ stadium|lindyhop\ ticket\ benefit\ venue|lindyhop\ ticket\ benefits\ venue|lindyhop\ ticket\ benefit\ campus|lindyhop\ ticket\ benefits\ campus|lindyhop\ ticket\ benefit\ facility|lindyhop\ ticket\ benefits\ facility|lindyhop\ ticket\ benefit\ complex|lindyhop\ ticket\ benefits\ complex|lindyhop\ ticket\ benefit\ pavilion|lindyhop\ ticket\ benefits\ pavilion|lindyhop\ ticket\ benefit\ terrace|lindyhop\ ticket\ benefits\ terrace|lindyhop\ ticket\ benefit\ balcony|lindyhop\ ticket\ benefits\ balcony|lindyhop\ ticket\ benefit\ deck|lindyhop\ ticket\ benefits\ deck|lindyhop\ ticket\ benefit\ patio|lindyhop\ ticket\ benefits\ patio|lindyhop\ ticket\ benefit\ \$4500|lindyhop\ ticket\ benefits\ \$4500|lindyhop\ ticket\ benefit\ worth\ \$4500|lindyhop\ ticket\ benefits\ worth\ \$4500|lindyhop\ ticket\ benefit\ up\ to\ \$4500|lindyhop\ ticket\ benefits\ up\ to\ \$4500|lindyhop\ ticket\ benefit\ \$825|lindyhop\ ticket\ benefits\ \$825|lindyhop\ ticket\ benefit\ \$875|lindyhop\ ticket\ benefits\ \$875|lindyhop\ ticket\ benefit\ each\ quarter|lindyhop\ ticket\ benefits\ each\ quarter|lindyhop\ ticket\ benefit\ per\ quarter|lindyhop\ ticket\ benefits\ per\ quarter|lindyhop\ ticket\ benefit\ every\ semester|lindyhop\ ticket\ benefits\ every\ semester|lindyhop\ ticket\ benefit\ each\ semester|lindyhop\ ticket\ benefits\ each\ semester|lindyhop\ ticket\ benefit\ per\ semester|lindyhop\ ticket\ benefits\ per\ semester|lindyhop\ ticket\ benefit\ every\ trimester|lindyhop\ ticket\ benefits\ every\ trimester|lindyhop\ ticket\ benefit\^|lindyhop\ ticket\ benefits\^|lindyhop\ ticket\ benefit\#|lindyhop\ ticket\ benefits\#|lindyhop\ ticket\ benefit@|lindyhop\ ticket\ benefits@|•lindyhop\ ticket\ benefit|•lindyhop\ ticket\ benefits|\*\ lindyhop\ ticket\ benefit|\*\ lindyhop\ ticket\ benefits|>\ lindyhop\ ticket\ benefit|>\ lindyhop\ ticket\ benefits|—\ lindyhop\ ticket\ benefit|—\ lindyhop\ ticket\ benefits|–\ lindyhop\ ticket\ benefit|–\ lindyhop\ ticket\ benefits|enjoy\ lindyhop\ ticket\ benefit|enjoy\ lindyhop\ ticket\ benefits|enjoy\ lindyhop\ ticket\ benefit\ program|enjoy\ lindyhop\ ticket\ benefits\ program|get\ lindyhop\ ticket\ benefit|get\ lindyhop\ ticket\ benefits|get\ lindyhop\ ticket\ benefit\ program|get\ lindyhop\ ticket\ benefits\ program|receive\ lindyhop\ ticket\ benefit|receive\ lindyhop\ ticket\ benefits|receive\ lindyhop\ ticket\ benefit\ program|receive\ lindyhop\ ticket\ benefits\ program|offering\ lindyhop\ ticket\ benefit|offering\ lindyhop\ ticket\ benefits|offering\ lindyhop\ ticket\ benefit\ program|offering\ lindyhop\ ticket\ benefits\ program|providing\ lindyhop\ ticket\ benefit|providing\ lindyhop\ ticket\ benefits|providing\ lindyhop\ ticket\ benefit\ program|providing\ lindyhop\ ticket\ benefits\ program|featuring\ lindyhop\ ticket\ benefit|featuring\ lindyhop\ ticket\ benefits|featuring\ lindyhop\ ticket\ benefit\ program|featuring\ lindyhop\ ticket\ benefits\ program|lindyhop\ ticket\ benefit\ \&\ rewards|lindyhop\ ticket\ benefits\ \&\ rewards|lindyhop\ ticket\ benefit\ \+\ rewards|lindyhop\ ticket\ benefits\ \+\ rewards|lindyhop\ ticket\ benefit\ \&\ savings|lindyhop\ ticket\ benefits\ \&\ savings|lindyhop\ ticket\ benefit\ \+\ savings|lindyhop\ ticket\ benefits\ \+\ savings|lindyhop\ ticket\ benefit\ \&\ discounts|lindyhop\ ticket\ benefits\ \&\ discounts|lindyhop\ ticket\ benefit\ \+\ discounts|lindyhop\ ticket\ benefits\ \+\ discounts|‹lindyhop\ ticket\ benefit›|‹lindyhop\ ticket\ benefits›|„lindyhop\ ticket\ benefit“|„lindyhop\ ticket\ benefits“|〈lindyhop\ ticket\ benefit〉|〈lindyhop\ ticket\ benefits〉|​lindyhop\ ticket\ benefit|​lindyhop\ ticket\ benefits|lindyhop\ ticket\ benefit​|lindyhop\ ticket\ benefits​|⁠lindyhop\ ticket\ benefit|⁠lindyhop\ ticket\ benefits|lindyhop\ ticket\ benefit⁠|lindyhop\ ticket\ benefits⁠|﻿lindyhop\ ticket\ benefit|﻿lindyhop\ ticket\ benefits|lindyhop\ ticket\ benefit﻿|lindyhop\ ticket\ benefits﻿|great\ lindyhop\ ticket\ benefit|great\ lindyhop\ ticket\ benefits|great\ lindyhop\ ticket\ benefit\ program|discounted\ lindyhop\ ticket\ benefit|discounted\ lindyhop\ ticket\ benefits|discounted\ lindyhop\ ticket\ benefit\ program|employer\-paid\ lindyhop\ ticket\ benefit|employer\-paid\ lindyhop\ ticket\ benefits|employer\-paid\ lindyhop\ ticket\ benefit\ program|company\-paid\ lindyhop\ ticket\ benefit|company\-paid\ lindyhop\ ticket\ benefits|company\-paid\ lindyhop\ ticket\ benefit\ program|exclusive\ lindyhop\ ticket\ benefit|exclusive\ lindyhop\ ticket\ benefits|exclusive\ lindyhop\ ticket\ benefit\ program|premium\ lindyhop\ ticket\ benefit|premium\ lindyhop\ ticket\ benefits|premium\ lindyhop\ ticket\ benefit\ program|lindyhop\ ticket\ benefit\ after\ probation|lindyhop\ ticket\ benefits\ after\ probation|lindyhop\ ticket\ benefit\ for\ part\-time\ employees|lindyhop\ ticket\ benefits\ for\ part\-time\ employees|lindyhop\ ticket\ benefit\ for\ full\-time\ employees|lindyhop\ ticket\ benefits\ for\ full\-time\ employees|lindyhop\ ticket\ benefit\?\?|lindyhop\ ticket\ benefits\?\?|lindyhop\ ticket\ benefits!\?|lindyhop\ ticket\ benefit\ for\ customers|lindyhop\ ticket\ benefits\ for\ customers|lindyhop\ ticket\ benefit\ for\ clients|lindyhop\ ticket\ benefits\ for\ clients|lindyhop\ ticket\ benefits\ for\ members|lindyhop\ ticket\ benefit\ for\ subscribers|lindyhop\ ticket\ benefits\ for\ subscribers|lindyhop\ ticket\ benefit\ for\ patrons|lindyhop\ ticket\ benefits\ for\ patrons|lindyhop\ ticket\ benefit\ for\ shoppers|lindyhop\ ticket\ benefits\ for\ shoppers|lindyhop\ ticket\ benefit\ for\ buyers|lindyhop\ ticket\ benefits\ for\ buyers|lindyhop\ ticket\ benefit\ for\ users|lindyhop\ ticket\ benefits\ for\ users|lindyhop\ ticket\ benefit\ studio|lindyhop\ ticket\ benefits\ studio|lindyhop\ ticket\ benefit\ gymnasium|lindyhop\ ticket\ benefits\ gymnasium|lindyhop\ ticket\ benefit\ courtyard|lindyhop\ ticket\ benefits\ courtyard|lindyhop\ ticket\ benefit\ garden|lindyhop\ ticket\ benefits\ garden|lindyhop\ ticket\ benefit\ rooftop|lindyhop\ ticket\ benefits\ rooftop|lindyhop\ ticket\ benefit\ clubhouse|lindyhop\ ticket\ benefits\ clubhouse|lindyhop\ ticket\ benefit\ lodge|lindyhop\ ticket\ benefits\ lodge|lindyhop\ ticket\ benefit\ resort|lindyhop\ ticket\ benefits\ resort|lindyhop\ ticket\ benefit\ \$5000|lindyhop\ ticket\ benefits\ \$5000|lindyhop\ ticket\ benefit\ worth\ \$5000|lindyhop\ ticket\ benefits\ worth\ \$5000|lindyhop\ ticket\ benefit\ up\ to\ \$5000|lindyhop\ ticket\ benefits\ up\ to\ \$5000|lindyhop\ ticket\ benefit\ \$925|lindyhop\ ticket\ benefits\ \$925|lindyhop\ ticket\ benefit\ \$975|lindyhop\ ticket\ benefits\ \$975|lindyhop\ ticket\ benefit\ per\ annum|lindyhop\ ticket\ benefits\ per\ annum|lindyhop\ ticket\ benefit\ each\ trimester|lindyhop\ ticket\ benefits\ each\ trimester|lindyhop\ ticket\ benefit\ per\ trimester|lindyhop\ ticket\ benefits\ per\ trimester|lindyhop\ ticket\ benefit\ every\ academic\ year|lindyhop\ ticket\ benefits\ every\ academic\ year|lindyhop\ ticket\ benefit\ each\ academic\ year|lindyhop\ ticket\ benefits\ each\ academic\ year|claim\ lindyhop\ ticket\ benefit|claim\ lindyhop\ ticket\ benefits|redeem\ lindyhop\ ticket\ benefit|redeem\ lindyhop\ ticket\ benefits|unlock\ lindyhop\ ticket\ benefit|unlock\ lindyhop\ ticket\ benefits|access\ lindyhop\ ticket\ benefit|access\ lindyhop\ ticket\ benefits|explore\ lindyhop\ ticket\ benefit|explore\ lindyhop\ ticket\ benefits|discover\ lindyhop\ ticket\ benefit|discover\ lindyhop\ ticket\ benefits|lindyhop\ ticket\ benefit\ \&\ bonuses|lindyhop\ ticket\ benefits\ \&\ bonuses|lindyhop\ ticket\ benefit\ \+\ bonuses|lindyhop\ ticket\ benefits\ \+\ bonuses|lindyhop\ ticket\ benefit\ \&\ offers|lindyhop\ ticket\ benefits\ \&\ offers|lindyhop\ ticket\ benefit\ \+\ offers|lindyhop\ ticket\ benefits\ \+\ offers|lindyhop\ ticket\ benefit\ \&\ deals|lindyhop\ ticket\ benefits\ \&\ deals|lindyhop\ ticket\ benefit\ \+\ deals|lindyhop\ ticket\ benefits\ \+\ deals|《lindyhop\ ticket\ benefit》|《lindyhop\ ticket\ benefits》|「lindyhop\ ticket\ benefit」|「lindyhop\ ticket\ benefits」|【lindyhop\ ticket\ benefit】|【lindyhop\ ticket\ benefits】|lindyhop\ ticket\ benefit%|lindyhop\ ticket\ benefits%|amazing\ lindyhop\ ticket\ benefit|amazing\ lindyhop\ ticket\ benefits|amazing\ lindyhop\ ticket\ benefit\ program|wonderful\ lindyhop\ ticket\ benefit|wonderful\ lindyhop\ ticket\ benefits|wonderful\ lindyhop\ ticket\ benefit\ program|outstanding\ lindyhop\ ticket\ benefit|outstanding\ lindyhop\ ticket\ benefits|outstanding\ lindyhop\ ticket\ benefit\ program|exceptional\ lindyhop\ ticket\ benefit|exceptional\ lindyhop\ ticket\ benefits|exceptional\ lindyhop\ ticket\ benefit\ program|special\ lindyhop\ ticket\ benefit|special\ lindyhop\ ticket\ benefits|special\ lindyhop\ ticket\ benefit\ program|unique\ lindyhop\ ticket\ benefit|unique\ lindyhop\ ticket\ benefits|unique\ lindyhop\ ticket\ benefit\ program|\$200\ lindyhop\ ticket\ benefit|\$200\ lindyhop\ ticket\ benefits|\$500\ lindyhop\ ticket\ benefit|\$500\ lindyhop\ ticket\ benefits|lindyhop\ ticket\ benefit\ up\ to\ \$500|lindyhop\ ticket\ benefits\ up\ to\ \$500|lindyhop\ ticket\ benefit\ on\ fridays|lindyhop\ ticket\ benefits\ on\ fridays|lindyhop\ ticket\ benefit\ on\ weekends|lindyhop\ ticket\ benefits\ on\ weekends|lindyhop\ ticket\ benefit\ every\ friday|lindyhop\ ticket\ benefit\ each\ friday|lindyhop\ ticket\ benefit\ for\ athletes|lindyhop\ ticket\ benefits\ for\ athletes|lindyhop\ ticket\ benefit\ for\ players|lindyhop\ ticket\ benefits\ for\ players|lindyhop\ ticket\ benefit\ for\ coaches|lindyhop\ ticket\ benefits\ for\ coaches|lindyhop\ ticket\ benefit\ for\ referees|lindyhop\ ticket\ benefits\ for\ referees|lindyhop\ ticket\ benefit\ for\ spectators|lindyhop\ ticket\ benefits\ for\ spectators|lindyhop\ ticket\ benefit\ for\ fans|lindyhop\ ticket\ benefits\ for\ fans|lindyhop\ ticket\ benefit\ for\ supporters|lindyhop\ ticket\ benefits\ for\ supporters|lindyhop\ ticket\ benefit\ field|lindyhop\ ticket\ benefits\ field|lindyhop\ ticket\ benefit\ court|lindyhop\ ticket\ benefits\ court|lindyhop\ ticket\ benefit\ pitch|lindyhop\ ticket\ benefits\ pitch|lindyhop\ ticket\ benefit\ rink|lindyhop\ ticket\ benefits\ rink|lindyhop\ ticket\ benefit\ pool|lindyhop\ ticket\ benefits\ pool|lindyhop\ ticket\ benefit\ track|lindyhop\ ticket\ benefits\ track|lindyhop\ ticket\ benefit\ trail|lindyhop\ ticket\ benefits\ trail|lindyhop\ ticket\ benefit\ beach|lindyhop\ ticket\ benefits\ beach|lindyhop\ ticket\ benefit\ \$5500|lindyhop\ ticket\ benefits\ \$5500|lindyhop\ ticket\ benefit\ worth\ \$5500|lindyhop\ ticket\ benefits\ worth\ \$5500|lindyhop\ ticket\ benefit\ up\ to\ \$5500|lindyhop\ ticket\ benefits\ up\ to\ \$5500|lindyhop\ ticket\ benefit\ \$1025|lindyhop\ ticket\ benefits\ \$1025|lindyhop\ ticket\ benefit\ \$1075|lindyhop\ ticket\ benefits\ \$1075|lindyhop\ ticket\ benefit\ each\ season|lindyhop\ ticket\ benefits\ each\ season|lindyhop\ ticket\ benefit\ per\ season|lindyhop\ ticket\ benefits\ per\ season|lindyhop\ ticket\ benefit\ every\ term|lindyhop\ ticket\ benefits\ every\ term|lindyhop\ ticket\ benefit\ each\ term|lindyhop\ ticket\ benefits\ each\ term|lindyhop\ ticket\ benefit\ per\ term|lindyhop\ ticket\ benefits\ per\ term|join\ lindyhop\ ticket\ benefit|join\ lindyhop\ ticket\ benefits|try\ lindyhop\ ticket\ benefit|try\ lindyhop\ ticket\ benefits|book\ lindyhop\ ticket\ benefit|book\ lindyhop\ ticket\ benefits|reserve\ lindyhop\ ticket\ benefit|reserve\ lindyhop\ ticket\ benefits|schedule\ lindyhop\ ticket\ benefit|schedule\ lindyhop\ ticket\ benefits|attend\ lindyhop\ ticket\ benefit|attend\ lindyhop\ ticket\ benefits|lindyhop\ ticket\ benefit\ \&\ prizes|lindyhop\ ticket\ benefits\ \&\ prizes|lindyhop\ ticket\ benefit\ \+\ prizes|lindyhop\ ticket\ benefits\ \+\ prizes|lindyhop\ ticket\ benefit\ \&\ gifts|lindyhop\ ticket\ benefits\ \&\ gifts|lindyhop\ ticket\ benefit\ \+\ gifts|lindyhop\ ticket\ benefits\ \+\ gifts|lindyhop\ ticket\ benefit\ \&\ treats|lindyhop\ ticket\ benefits\ \&\ treats|lindyhop\ ticket\ benefit\ \+\ treats|lindyhop\ ticket\ benefits\ \+\ treats|〔lindyhop\ ticket\ benefit〕|〔lindyhop\ ticket\ benefits〕|『lindyhop\ ticket\ benefit』|『lindyhop\ ticket\ benefits』|lindyhop\ ticket\ benefit_|lindyhop\ ticket\ benefits_|lindyhop\ ticket\ benefit>|lindyhop\ ticket\ benefits>|our\ weekly\ lindyhop\ ticket\ benefit|our\ weekly\ lindyhop\ ticket\ benefits|our\ monthly\ lindyhop\ ticket\ benefit|our\ monthly\ lindyhop\ ticket\ benefits|lindyhop\ ticket\ benefits\ of\ \$75|weekly\ lindyhop\ ticket\ benefits\ package|lindyhop\ ticket\ benefit\ for\ casual\ staff|lindyhop\ ticket\ benefits\ for\ casual\ staff|lindyhop\ ticket\ benefit\ for\ agency\ staff|lindyhop\ ticket\ benefits\ for\ agency\ staff|lindyhop\ ticket\ benefit\ for\ associates|lindyhop\ ticket\ benefits\ for\ associates|lindyhop\ ticket\ benefit\ for\ consultants|lindyhop\ ticket\ benefits\ for\ consultants|lindyhop\ ticket\ benefit\ for\ bar\ staff|lindyhop\ ticket\ benefits\ for\ bar\ staff|lindyhop\ ticket\ benefit\ for\ leadership|lindyhop\ ticket\ benefits\ for\ leadership|lindyhop\ ticket\ benefit\ for\ supervisors|lindyhop\ ticket\ benefits\ for\ supervisors|lindyhop\ ticket\ benefit\ of\ 200\ dollars|lindyhop\ ticket\ benefits\ of\ 200\ dollars|lindyhop\ ticket\ benefit\ for\ employees\ only|lindyhop\ ticket\ benefits\ for\ employees\ only|lindyhop\ ticket\ benefit\ up\ to\ \$50|lindyhop\ ticket\ benefits\ up\ to\ \$50|lindyhop\ ticket\ benefit\ \$50|lindyhop\ ticket\ benefits\ \$50|lindyhop\ ticket\ benefit\ \-\ free|lindyhop\ ticket\ benefits\ \-\ free|lindyhop\ ticket\ benefit\ starting\ now|lindyhop\ ticket\ benefits\ starting\ now|unlimited\ lindyhop\ ticket\ benefit|unlimited\ lindyhop\ ticket\ benefits|unlimited\ lindyhop\ ticket\ benefit\ program|full\ lindyhop\ ticket\ benefit|full\ lindyhop\ ticket\ benefits|full\ lindyhop\ ticket\ benefit\ program|comprehensive\ lindyhop\ ticket\ benefit|comprehensive\ lindyhop\ ticket\ benefits|comprehensive\ lindyhop\ ticket\ benefit\ program|onsite\ lindyhop\ ticket\ benefit|onsite\ lindyhop\ ticket\ benefits|onsite\ lindyhop\ ticket\ benefit\ program|on\-site\ lindyhop\ ticket\ benefit|on\-site\ lindyhop\ ticket\ benefits|on\-site\ lindyhop\ ticket\ benefit\ program|lindyhop\ ticket\ benefit\ programme|lindyhop\ ticket\ benefits\ programme|lindyhop\ ticket\ benefit\ programmes|lindyhop\ ticket\ benefit\ \(annual\)|lindyhop\ ticket\ benefits\ \(annual\)|lindyhop\ ticket\ benefit\ covered|lindyhop\ ticket\ benefits\ covered|lindyhop\ ticket\ benefit\ upon\ joining|lindyhop\ ticket\ benefits\ upon\ joining|lindyhop\ ticket\ benefit\ on\ joining|lindyhop\ ticket\ benefit\ when\ you\ join|lindyhop\ ticket\ benefit\ program:|lindyhop\ ticket\ benefit\ program\?|lindyhop\ ticket\ benefits\ program:|\*\*lindyhop\ ticket\ benefit\ program\*\*|\*lindyhop\ ticket\ benefit\ program\*|lindyhop\ ticket\ benefit\ deals|lindyhop\ ticket\ benefit\ offers|lindyhop\ ticket\ benefits\ deals|lindyhop\ ticket\ benefits\ offers|lindyhop\ ticket\ benefit\ included\?|lindyhop\ ticket\ benefits\ included\?|lindyhop\ ticket\ benefit\ guaranteed|lindyhop\ ticket\ benefits\ guaranteed|lindyhop\ ticket\ benefit\ on\ us|lindyhop\ ticket\ benefits\ on\ us|lindyhop\ ticket\ benefit\ too|lindyhop\ ticket\ benefits\ too|lindyhop\ ticket\ benefit\ in\ pay|lindyhop\ ticket\ benefits\ in\ pay|lindyhop\ ticket\ benefit\ \(level\ 2\)|lindyhop\ ticket\ benefits\ \(level\ 2\)|lindyhop\ ticket\ benefit\ level\ 2|lindyhop\ ticket\ benefits\ level\ 2|lindyhop\ ticket\ benefit\ \(level\ 3\)|lindyhop\ ticket\ benefit\ level\ 3|lindyhop\ ticket\ benefit\ \(optional\)|lindyhop\ ticket\ benefits\ \(optional\)|lindyhop\ ticket\ benefit\ \(voluntary\)|lindyhop\ ticket\ benefits\ \(voluntary\)|lindyhop\ ticket\ benefit\ \(elective\)|lindyhop\ ticket\ benefits\ \(elective\)|lindyhop\ ticket\ benefit\ \(extra\)|lindyhop\ ticket\ benefits\ \(extra\)|lindyhop\ ticket\ benefit\ \(bonus\)|lindyhop\ ticket\ benefits\ \(bonus\)|lindyhop\ ticket\ benefit\ \(additional\)|lindyhop\ ticket\ benefits\ \(additional\)|lindyhop\ ticket\ benefit\ \(available\)|lindyhop\ ticket\ benefits\ \(available\)|lindyhop\ ticket\ benefit\ \(offered\)|lindyhop\ ticket\ benefits\ \(offered\)|lindyhop\ ticket\ benefit\ \(provided\)|lindyhop\ ticket\ benefits\ \(provided\)|lindyhop\ ticket\ benefit\ \(complimentary\)|lindyhop\ ticket\ benefits\ \(complimentary\)|lindyhop\ ticket\ benefit\ \(free\ of\ charge\)|lindyhop\ ticket\ benefits\ \(free\ of\ charge\)|lindyhop\ ticket\ benefit\ \(at\ no\ cost\)|lindyhop\ ticket\ benefits\ \(at\ no\ cost\)|lindyhop\ ticket\ benefit\ \(where\ applicable\)|lindyhop\ ticket\ benefits\ \(where\ applicable\)|lindyhop\ ticket\ benefit\ \(subject\ to\ availability\)|lindyhop\ ticket\ benefits\ \(subject\ to\ availability\)|lindyhop\ ticket\ benefit\ \(terms\ apply\)|lindyhop\ ticket\ benefits\ \(terms\ apply\)|lindyhop\ ticket\ benefit\ optional|lindyhop\ ticket\ benefits\ optional|optional\ lindyhop\ ticket\ benefit|optional\ lindyhop\ ticket\ benefits|lindyhop\ ticket\ optional\ benefit|lindyhop\ ticket\ optional\ benefits|lindyhop\ ticket\ benefit\ as\ an\ extra|lindyhop\ ticket\ benefits\ as\ an\ extra|lindyhop\ ticket\ benefit\ as\ a\ bonus|lindyhop\ ticket\ benefits\ as\ a\ bonus|lindyhop\ ticket\ benefit\ where\ applicable|lindyhop\ ticket\ benefits\ where\ applicable|lindyhop\ ticket\ benefit\ subject\ to\ availability|lindyhop\ ticket\ benefits\ subject\ to\ availability|lindyhop\ ticket\ benefit\ terms\ apply|lindyhop\ ticket\ benefits\ terms\ apply|lindyhop\ ticket\ benefit\ at\ no\ extra\ cost|lindyhop\ ticket\ benefits\ at\ no\ extra\ cost|lindyhop\ ticket\ benefit\ free\ of\ charge|lindyhop\ ticket\ benefits\ free\ of\ charge|lindyhop\ ticket\ benefit\ at\ no\ charge|lindyhop\ ticket\ benefits\ at\ no\ charge|lindyhop\ ticket\ benefit\ as\ part\ of\ compensation|lindyhop\ ticket\ benefits\ as\ part\ of\ compensation|lindyhop\ ticket\ benefit\ available\ now|lindyhop\ ticket\ benefits\ available\ now|lindyhop\ ticket\ benefit\ to\ employees|lindyhop\ ticket\ benefits\ to\ employees|lindyhop\ ticket\ benefit\ offering|lindyhop\ ticket\ benefits\ offering|lindyhop\ ticket\ benefit\ as\ well|lindyhop\ ticket\ benefits\ as\ well|lindyhop\ ticket\ benefit\ daily|lindyhop\ ticket\ benefits\ daily|lindyhop\ ticket\ benefit\ at\ work|lindyhop\ ticket\ benefits\ at\ work|lindyhop\ ticket\ benefit\ on\ site|lindyhop\ ticket\ benefits\ on\ site|lindyhop\ ticket\ benefit\ program\ at\ work|lindyhop\ ticket\ benefit\ program\ on\ site|lindyhop\ ticket\ benefit—included|lindyhop\ ticket\ benefits—included|lindyhop\ ticket\ benefit\ \&\ program|lindyhop\ ticket\ benefits\ \&\ program|lindyhop\ ticket\ benefit\ \(no\ cost\)|lindyhop\ ticket\ benefits\ \(no\ cost\)|lindyhop\ ticket\ benefit\ for\ the\ season|lindyhop\ ticket\ benefits\ for\ the\ season|lindyhop\ ticket\ benefit\ annual|lindyhop\ ticket\ benefits\ annual|eligible\ for\ lindyhop\ ticket\ benefit|eligible\ for\ lindyhop\ ticket\ benefits|lindyhop\ ticket\ benefit\ eligible|lindyhop\ ticket\ benefits\ eligible|free\ lindyhop\ ticket\ benefit\ \(optional\)|free\ lindyhop\ ticket\ benefits\ \(optional\)|lindyhop\ ticket\ benefit\ \(perk\)|lindyhop\ ticket\ benefits\ \(perk\)|lindyhop\ ticket\ benefit\ \(yearly\)|lindyhop\ ticket\ benefits\ \(yearly\)|lindyhop\ ticket\ benefit\ \(seasonal\)|lindyhop\ ticket\ benefits\ \(seasonal\)|lindyhop\ ticket\ benefit\ \(unlimited\)|lindyhop\ ticket\ benefits\ \(unlimited\)|lindyhop\ ticket\ benefit\ \(for\ all\)|lindyhop\ ticket\ benefits\ \(for\ all\)|lindyhop\ ticket\ benefit\ \(season\)|lindyhop\ ticket\ benefits\ \(season\)|lindyhop\ ticket\ benefit\ for\ cousin|lindyhop\ ticket\ benefits\ for\ cousin|lindyhop\ ticket\ benefit\ for\ son|lindyhop\ ticket\ benefits\ for\ son|lindyhop\ ticket\ benefit\ for\ daughter|lindyhop\ ticket\ benefits\ for\ daughter|lindyhop\ ticket\ benefit\ for\ brother|lindyhop\ ticket\ benefits\ for\ brother|lindyhop\ ticket\ benefit\ for\ sister|lindyhop\ ticket\ benefits\ for\ sister|lindyhop\ ticket\ benefit\ for\ husband|lindyhop\ ticket\ benefits\ for\ husband|lindyhop\ ticket\ benefit\ for\ wife|lindyhop\ ticket\ benefits\ for\ wife|lindyhop\ ticket\ benefit\ for\ niece|lindyhop\ ticket\ benefits\ for\ niece|lindyhop\ ticket\ benefit\ for\ nephew|lindyhop\ ticket\ benefits\ for\ nephew|lindyhop\ ticket\ benefit\ for\ uncle|lindyhop\ ticket\ benefits\ for\ uncle|lindyhop\ ticket\ benefit\ for\ aunt|lindyhop\ ticket\ benefits\ for\ aunt|lindyhop\ ticket\ benefit\ for\ grandchild|lindyhop\ ticket\ benefits\ for\ grandchild|lindyhop\ ticket\ benefit\ for\ sibling|lindyhop\ ticket\ benefits\ for\ sibling|lindyhop\ ticket\ benefit\ for\ parent|lindyhop\ ticket\ benefits\ for\ parent|lindyhop\ ticket\ benefit\ for\ mother|lindyhop\ ticket\ benefits\ for\ mother|lindyhop\ ticket\ benefit\ for\ father|lindyhop\ ticket\ benefits\ for\ father|lindyhop\ ticket\ benefit\ for\ child|lindyhop\ ticket\ benefits\ for\ child|lindyhop\ ticket\ benefit\ for\ spouse|lindyhop\ ticket\ benefits\ for\ spouse|lindyhop\ ticket\ benefit\ for\ partner|lindyhop\ ticket\ benefits\ for\ partner|lindyhop\ ticket\ benefit\ for\ dependent|lindyhop\ ticket\ benefits\ for\ dependent|lindyhop\ ticket\ benefit\ for\ retiree|lindyhop\ ticket\ benefits\ for\ retiree|lindyhop\ ticket\ benefit\ for\ veteran|lindyhop\ ticket\ benefits\ for\ veteran|lindyhop\ ticket\ benefit\ for\ senior|lindyhop\ ticket\ benefits\ for\ senior|lindyhop\ ticket\ benefit\ for\ grandparent|lindyhop\ ticket\ benefits\ for\ grandparent|lindyhop\ ticket\ benefit\ for\ toddler|lindyhop\ ticket\ benefits\ for\ toddler|lindyhop\ ticket\ benefit\ for\ infant|lindyhop\ ticket\ benefits\ for\ infant|lindyhop\ ticket\ benefit\ for\ baby|lindyhop\ ticket\ benefits\ for\ baby|lindyhop\ ticket\ benefit\ for\ teen|lindyhop\ ticket\ benefits\ for\ teen|lindyhop\ ticket\ benefit\ for\ teenager|lindyhop\ ticket\ benefits\ for\ teenager|lindyhop\ ticket\ benefit\ for\ adult|lindyhop\ ticket\ benefits\ for\ adult|lindyhop\ ticket\ benefit\ for\ woman|lindyhop\ ticket\ benefits\ for\ woman|lindyhop\ ticket\ benefit\ for\ man|lindyhop\ ticket\ benefits\ for\ man|lindyhop\ ticket\ benefit\ for\ girl|lindyhop\ ticket\ benefits\ for\ girl|lindyhop\ ticket\ benefit\ for\ boy|lindyhop\ ticket\ benefits\ for\ boy|lindyhop\ ticket\ benefit\ for\ your\ family|lindyhop\ ticket\ benefits\ for\ your\ family|lindyhop\ ticket\ benefit\ for\ family|lindyhop\ ticket\ benefits\ for\ family|lindyhop\ ticket\ benefit\ for\ your\ friends|lindyhop\ ticket\ benefits\ for\ your\ friends|lindyhop\ ticket\ benefit\ program\ included|lindyhop\ ticket\ benefits\ program\ included|lindyhop\ ticket\ benefit\ package\ included|lindyhop\ ticket\ benefits\ package\ included|lindyhop\ ticket\ benefit\ plan\ included|lindyhop\ ticket\ benefits\ plan\ included|lindyhop\ ticket\ benefit\ for\ coworkers|lindyhop\ ticket\ benefits\ for\ coworkers|lindyhop\ ticket\ benefit\ for\ co\-workers|lindyhop\ ticket\ benefits\ for\ co\-workers|lindyhop\ ticket\ benefit\ for\ coworker|lindyhop\ ticket\ benefits\ for\ coworker|lindyhop\ ticket\ benefit\ tomorrow|lindyhop\ ticket\ benefits\ tomorrow|lindyhop\ ticket\ benefit\ forever|lindyhop\ ticket\ benefits\ forever|lindyhop\ ticket\ benefit\ plus|lindyhop\ ticket\ benefits\ plus|lindyhop\ ticket\ benefit\ tonight|lindyhop\ ticket\ benefits\ tonight|lindyhop\ ticket\ benefit\ always|lindyhop\ ticket\ benefits\ always|lindyhop\ ticket\ benefit\ gym|lindyhop\ ticket\ benefits\ gym|lindyhop\ ticket\ benefit\ \(gym\)|lindyhop\ ticket\ benefits\ \(gym\)|lindyhop\ ticket\ benefit\ for\ friend|lindyhop\ ticket\ benefits\ for\ friend|lindyhop\ ticket\ benefit\ for\ friends|lindyhop\ ticket\ benefits\ for\ friends|lindyhop\ ticket\ benefit\ for\ grandma|lindyhop\ ticket\ benefits\ for\ grandma|lindyhop\ ticket\ benefit\ for\ grandpa|lindyhop\ ticket\ benefits\ for\ grandpa|lindyhop\ ticket\ benefit\ for\ roommate|lindyhop\ ticket\ benefits\ for\ roommate|lindyhop\ ticket\ benefit\ for\ boyfriend|lindyhop\ ticket\ benefits\ for\ boyfriend|lindyhop\ ticket\ benefit\ for\ girlfriend|lindyhop\ ticket\ benefits\ for\ girlfriend|lindyhop\ ticket\ benefit\ of\ \$650|lindyhop\ ticket\ benefits\ of\ \$650|lindyhop\ ticket\ benefit\ worth\ \$650|lindyhop\ ticket\ benefits\ worth\ \$650|lindyhop\ ticket\ benefit\ up\ to\ \$650|lindyhop\ ticket\ benefits\ up\ to\ \$650|lindyhop\ ticket\ benefit\ \$650|lindyhop\ ticket\ benefits\ \$650|lindyhop\ ticket\ benefit\ of\ \$750|lindyhop\ ticket\ benefits\ of\ \$750|lindyhop\ ticket\ benefit\ worth\ \$750|lindyhop\ ticket\ benefits\ worth\ \$750|lindyhop\ ticket\ benefit\ up\ to\ \$750|lindyhop\ ticket\ benefits\ up\ to\ \$750|lindyhop\ ticket\ benefit\ \$750|lindyhop\ ticket\ benefits\ \$750|lindyhop\ ticket\ benefit\ of\ \$850|lindyhop\ ticket\ benefits\ of\ \$850|lindyhop\ ticket\ benefit\ worth\ \$850|lindyhop\ ticket\ benefits\ worth\ \$850|lindyhop\ ticket\ benefit\ up\ to\ \$850|lindyhop\ ticket\ benefits\ up\ to\ \$850|lindyhop\ ticket\ benefit\ \$850|lindyhop\ ticket\ benefits\ \$850|lindyhop\ ticket\ benefit\ \(pool\)|lindyhop\ ticket\ benefits\ \(pool\)|lindyhop\ ticket\ benefit\ \(court\)|lindyhop\ ticket\ benefits\ \(court\)|lindyhop\ ticket\ benefit\ \(field\)|lindyhop\ ticket\ benefits\ \(field\)|lindyhop\ ticket\ benefit\ \(track\)|lindyhop\ ticket\ benefits\ \(track\)|lindyhop\ ticket\ benefit\ \(rink\)|lindyhop\ ticket\ benefits\ \(rink\)|lindyhop\ ticket\ benefit\ \(studio\)|lindyhop\ ticket\ benefits\ \(studio\)|lindyhop\ ticket\ benefit"|lindyhop\ ticket\ benefits"|lindyhop\ ticket\ benefit'|lindyhop\ ticket\ benefits'|lindyhop\ ticket\ benefit\]|lindyhop\ ticket\ benefits\]|lindyhop\ ticket\ benefit\}|lindyhop\ ticket\ benefits\}|lindyhop\ ticket\ benefit”|lindyhop\ ticket\ benefits”|lindyhop\ ticket\ benefit’|lindyhop\ ticket\ benefits’|lindyhop\ ticket\ benefit»|lindyhop\ ticket\ benefits»|employer\ lindyhop\ ticket\ benefit|employer\ lindyhop\ ticket\ benefits|lindyhop\ ticket\ benefit\ paid|lindyhop\ ticket\ benefits\ paid|lindyhop\ ticket\ benefit\ quarterly|lindyhop\ ticket\ benefits\ quarterly|lindyhop\ ticket\ benefit\ 2x\ a\ month|lindyhop\ ticket\ benefits\ 2x\ a\ month|lindyhop\ ticket\ benefit\ 2x\ per\ month|lindyhop\ ticket\ benefits\ 2x\ per\ month|lindyhop\ ticket\ benefit\ 2x\ monthly|lindyhop\ ticket\ benefits\ 2x\ monthly|\-\ lindyhop\ ticket\ benefit|\-\ lindyhop\ ticket\ benefits|•\ lindyhop\ ticket\ benefit|•\ lindyhop\ ticket\ benefits|·\ lindyhop\ ticket\ benefit|·\ lindyhop\ ticket\ benefits|lindyhop\ ticket\ benefit\ —|lindyhop\ ticket\ benefits\ —|lindyhop\ ticket\ benefit\ •|lindyhop\ ticket\ benefits\ •|lindyhop\ ticket\ benefit\ \(sauna\)|lindyhop\ ticket\ benefits\ \(sauna\)|lindyhop\ ticket\ benefit\ \(spa\)|lindyhop\ ticket\ benefits\ \(spa\)|lindyhop\ ticket\ benefit\ sauna|lindyhop\ ticket\ benefits\ sauna|lindyhop\ ticket\ benefit\ spa|lindyhop\ ticket\ benefits\ spa|lindyhop\ ticket\ benefit\ for\ pets|lindyhop\ ticket\ benefits\ for\ pets|lindyhop\ ticket\ benefit\ for\ pet|lindyhop\ ticket\ benefits\ for\ pet|lindyhop\ ticket\ benefit\ plus\ perks|lindyhop\ ticket\ benefits\ plus\ perks|lindyhop\ ticket\ benefit\ plus\ benefits|lindyhop\ ticket\ benefits\ plus\ benefits|lindyhop\ ticket\ benefit\ plus\ extras|lindyhop\ ticket\ benefits\ plus\ extras|lindyhop\ ticket\ benefit\ plus\ rewards|lindyhop\ ticket\ benefits\ plus\ rewards|lindyhop\ ticket\ benefit\ plus\ bonuses|lindyhop\ ticket\ benefits\ plus\ bonuses|lindyhop\ ticket\ benefit\ of\ \$450|lindyhop\ ticket\ benefits\ of\ \$450|lindyhop\ ticket\ benefit\ worth\ \$450|lindyhop\ ticket\ benefits\ worth\ \$450|lindyhop\ ticket\ benefit\ up\ to\ \$450|lindyhop\ ticket\ benefits\ up\ to\ \$450|lindyhop\ ticket\ benefit\ \$450|lindyhop\ ticket\ benefits\ \$450|lindyhop\ ticket\ benefit\ of\ \$550|lindyhop\ ticket\ benefits\ of\ \$550|lindyhop\ ticket\ benefit\ worth\ \$550|lindyhop\ ticket\ benefits\ worth\ \$550|lindyhop\ ticket\ benefit\ up\ to\ \$550|lindyhop\ ticket\ benefits\ up\ to\ \$550|lindyhop\ ticket\ benefit\ \$550|lindyhop\ ticket\ benefits\ \$550|lindyhop\ ticket\ benefit\ of\ \$350|lindyhop\ ticket\ benefits\ of\ \$350|lindyhop\ ticket\ benefit\ worth\ \$350|lindyhop\ ticket\ benefits\ worth\ \$350|lindyhop\ ticket\ benefit\ up\ to\ \$350|lindyhop\ ticket\ benefits\ up\ to\ \$350|lindyhop\ ticket\ benefit\ \$350|lindyhop\ ticket\ benefits\ \$350|\$350\ lindyhop\ ticket\ benefit|\$350\ lindyhop\ ticket\ benefits|up\ to\ \$350\ lindyhop\ ticket\ benefit|up\ to\ \$350\ lindyhop\ ticket\ benefits|lindyhop\ ticket\ benefit\ of\ \$1050|lindyhop\ ticket\ benefits\ of\ \$1050|lindyhop\ ticket\ benefit\ worth\ \$1050|lindyhop\ ticket\ benefits\ worth\ \$1050|lindyhop\ ticket\ benefit\ up\ to\ \$1050|lindyhop\ ticket\ benefits\ up\ to\ \$1050|lindyhop\ ticket\ benefit\ \$1050|lindyhop\ ticket\ benefits\ \$1050|\$1050\ lindyhop\ ticket\ benefit|\$1050\ lindyhop\ ticket\ benefits|up\ to\ \$1050\ lindyhop\ ticket\ benefit|up\ to\ \$1050\ lindyhop\ ticket\ benefits|lindyhop\ ticket\ benefit\ for\ dogs|lindyhop\ ticket\ benefits\ for\ dogs|lindyhop\ ticket\ benefit\ for\ cats|lindyhop\ ticket\ benefits\ for\ cats|lindyhop\ ticket\ benefit\ for\ pet\ owners|lindyhop\ ticket\ benefits\ for\ pet\ owners|lindyhop\ ticket\ benefit\ \(dogs\)|lindyhop\ ticket\ benefits\ \(dogs\)|lindyhop\ ticket\ benefit\ \(cats\)|lindyhop\ ticket\ benefits\ \(cats\)|lindyhop\ ticket\ benefit\ 3x\ a\ month|lindyhop\ ticket\ benefits\ 3x\ a\ month|lindyhop\ ticket\ benefit\ 3x\ per\ month|lindyhop\ ticket\ benefits\ 3x\ per\ month|lindyhop\ ticket\ benefit\ 3x\ monthly|lindyhop\ ticket\ benefits\ 3x\ monthly|lindyhop\ ticket\ benefit\ twice\ per\ month|lindyhop\ ticket\ benefits\ twice\ per\ month|lindyhop\ ticket\ benefit\ once\ per\ month|lindyhop\ ticket\ benefits\ once\ per\ month|lindyhop\ ticket\ benefit\ for\ teams|lindyhop\ ticket\ benefits\ for\ teams|lindyhop\ ticket\ benefit\ for\ the\ teams|lindyhop\ ticket\ benefits\ for\ the\ teams|lindyhop\ ticket\ benefit\ payment|lindyhop\ ticket\ benefits\ payment|lindyhop\ ticket\ benefit\ payments|lindyhop\ ticket\ benefits\ payments|lindyhop\ ticket\ benefit\ contribution|lindyhop\ ticket\ benefits\ contribution|lindyhop\ ticket\ benefit\ contributions|lindyhop\ ticket\ benefits\ contributions|lindyhop\ ticket\ benefit\ program\ \$400|lindyhop\ ticket\ benefits\ program\ \$400|lindyhop\ ticket\ benefit\ package\ \$400|lindyhop\ ticket\ benefits\ package\ \$400|lindyhop\ ticket\ benefit\ plan\ \$400|lindyhop\ ticket\ benefits\ plan\ \$400|lindyhop\ ticket\ benefit\ program\ worth\ \$400|lindyhop\ ticket\ benefits\ program\ worth\ \$400|lindyhop\ ticket\ benefit\ package\ worth\ \$400|lindyhop\ ticket\ benefits\ package\ worth\ \$400|free\ lindyhop\ ticket\ benefit\ \$400|free\ lindyhop\ ticket\ benefits\ \$400|lindyhop\ ticket\ benefit\ for\ staff\?|lindyhop\ ticket\ benefits\ for\ staff\?|lindyhop\ ticket\ benefit\ for\ employees\?|lindyhop\ ticket\ benefits\ for\ employees\?|lindyhop\ ticket\ benefit\ for\ staff:|lindyhop\ ticket\ benefits\ for\ staff:|lindyhop\ ticket\ benefit\ for\ employees:|lindyhop\ ticket\ benefits\ for\ employees:|lindyhop\ ticket\ benefit\ for\ team\?|lindyhop\ ticket\ benefits\ for\ team\?|lindyhop\ ticket\ benefit\ for\ teams\?|lindyhop\ ticket\ benefits\ for\ teams\?|lindyhop\ ticket\ benefits\ for\ directors|lindyhop\ ticket\ benefits\ on\ joining|the\ lindyhop\ ticket\ benefits\ for\ employees|lindyhop\ ticket\ benefits\ package\ provided|lindyhop\ ticket\ benefits\ for\ gig\ workers|lindyhop\ ticket\ benefits\ worth\ \$200|lindyhop\ ticket\ benefits\ program\ on\ site|lindyhop\ ticket\ benefit\ \$250|lindyhop\ ticket\ benefit\ for\ ferrets|lindyhop\ ticket\ benefits\ for\ ferrets|lindyhop\ ticket\ benefit\ administration|lindyhop\ ticket\ benefits\ administration|lindyhop\ ticket\ benefit\ provided\ monthly|lindyhop\ ticket\ benefits\ provided\ monthly|lindyhop\ ticket\ benefits\ for\ nurses|lindyhop\ ticket\ benefits\ for\ drivers|lindyhop\ ticket\ benefit\ for\ all\ nurses|lindyhop\ ticket\ benefits\ for\ all\ nurses|lindyhop\ ticket\ benefit\ of\ \$12345|lindyhop\ ticket\ benefits\ of\ \$12345|lindyhop\ ticket\ benefit\ worth\ \$12345|lindyhop\ ticket\ benefits\ worth\ \$12345|lindyhop\ ticket\ benefit\ up\ to\ \$12345|lindyhop\ ticket\ benefits\ up\ to\ \$12345|lindyhop\ ticket\ benefit\ \$12345|lindyhop\ ticket\ benefits\ \$12345|\$12345\ lindyhop\ ticket\ benefit|\$12345\ lindyhop\ ticket\ benefits|up\ to\ \$12345\ lindyhop\ ticket\ benefit|up\ to\ \$12345\ lindyhop\ ticket\ benefits|a\ lindyhop\-ticket\-benefits|a\ lindyhop\-ticket\-benefit\ program|a\ lindyhop\-ticket\-benefits\ program|a\ lindyhop\-ticket\-benefit\ plan|a\ lindyhop\-ticket\-benefits\ plan|a\ lindyhop\-ticket\-benefit\ package|a\ lindyhop\-ticket\-benefits\ package|the\ lindyhop\-ticket\-benefit\ program|the\ lindyhop\-ticket\-benefits\ program|the\ lindyhop\-ticket\-benefit\ plan|the\ lindyhop\-ticket\-benefits\ plan|the\ lindyhop\-ticket\-benefit\ package|the\ lindyhop\-ticket\-benefits\ package|complimentary\ lindyhop\ ticket\ benefit\ for\ volunteers|complimentary\ lindyhop\ ticket\ benefits\ for\ volunteers|complimentary\ lindyhop\ ticket\ benefit\ for\ dependents|complimentary\ lindyhop\ ticket\ benefits\ for\ dependents|complimentary\ lindyhop\ ticket\ benefit\ for\ staff|complimentary\ lindyhop\ ticket\ benefits\ for\ staff|complimentary\ lindyhop\ ticket\ benefit\ for\ employees|complimentary\ lindyhop\ ticket\ benefits\ for\ employees|complimentary\ lindyhop\-ticket\-benefit|complimentary\ lindyhop\-ticket\-benefits|yearly\ lindyhop\ ticket\ benefit\ for\ volunteers|yearly\ lindyhop\ ticket\ benefits\ for\ volunteers|yearly\ lindyhop\ ticket\ benefit\ for\ dependents|yearly\ lindyhop\ ticket\ benefits\ for\ dependents|yearly\ lindyhop\ ticket\ benefit\ for\ staff|yearly\ lindyhop\ ticket\ benefits\ for\ staff|yearly\ lindyhop\ ticket\ benefit\ for\ employees|yearly\ lindyhop\ ticket\ benefits\ for\ employees|yearly\ lindyhop\-ticket\-benefit|yearly\ lindyhop\-ticket\-benefits|lindyhop\ ticket\ benefit\ for\ all\ volunteers|lindyhop\ ticket\ benefits\ for\ all\ volunteers|lindyhop\ ticket\ benefit\ for\ all\ dependents|lindyhop\ ticket\ benefits\ for\ all\ dependents|lindyhop\ ticket\ benefit\ program\ for\ volunteers|lindyhop\ ticket\ benefits\ program\ for\ volunteers|lindyhop\ ticket\ benefit\ program\ for\ dependents|lindyhop\ ticket\ benefits\ program\ for\ dependents|lindyhop\ ticket\ benefit\ plan\ for\ volunteers|lindyhop\ ticket\ benefits\ plan\ for\ volunteers|lindyhop\ ticket\ benefit\ plan\ for\ dependents|lindyhop\ ticket\ benefits\ plan\ for\ dependents|the\ lindyhop\ ticket\-benefit|free\ lindyhop\-ticket\-benefit|free\ lindyhop\-ticket\-benefits|monthly\ lindyhop\-ticket\-benefit|monthly\ lindyhop\-ticket\-benefits|our\ lindyhop\-ticket\-benefit|our\ lindyhop\-ticket\-benefits|your\ lindyhop\-ticket\-benefit|your\ lindyhop\-ticket\-benefits|with\ lindyhop\-ticket\-benefit|with\ lindyhop\-ticket\-benefits|includes\ lindyhop\-ticket\-benefit|includes\ lindyhop\-ticket\-benefits|includes\ a\ lindyhop\-ticket\-benefit|includes\ a\ lindyhop\-ticket\-benefits|includes\ the\ lindyhop\-ticket\-benefit|includes\ the\ lindyhop\-ticket\-benefits|with\ a\ lindyhop\-ticket\-benefit|with\ a\ lindyhop\-ticket\-benefits|with\ the\ lindyhop\-ticket\-benefit|with\ the\ lindyhop\-ticket\-benefits|free\ lindyhop\ ticket\-benefit|free\ lindyhop\ ticket\-benefits|monthly\ lindyhop\ ticket\-benefit|monthly\ lindyhop\ ticket\-benefits|our\ lindyhop\ ticket\-benefit|our\ lindyhop\ ticket\-benefits|lindyhop\-ticket\-benefit\ program|lindyhop\-ticket\-benefits\ program|free\ lindyhop\-ticket\-benefit\ program|monthly\ lindyhop\-ticket\-benefit\ program|lindyhop\-ticket\-benefit\ plan|lindyhop\-ticket\-benefits\ plan|free\ lindyhop\-ticket\-benefit\ plan|monthly\ lindyhop\-ticket\-benefit\ plan|lindyhop\-ticket\-benefit\ package|lindyhop\-ticket\-benefits\ package|free\ lindyhop\-ticket\-benefit\ package|monthly\ lindyhop\-ticket\-benefit\ package|\(lindyhop\-ticket\-benefit\)|\(lindyhop\-ticket\-benefits\)|\(lindyhop\ ticket\ benefits\)|\(lindyhop\-ticket\ benefit\)|\(lindyhop\-ticket\ benefits\)|lindyhop\-ticket\-benefit\.\.\.|lindyhop\-ticket\-benefits\.\.\.|excellent\ lindyhop\ ticket\ benefit|excellent\ lindyhop\ ticket\ benefits|excellent\ lindyhop\-ticket\-benefit|excellent\ lindyhop\-ticket\-benefits|generous\ lindyhop\-ticket\-benefit|generous\ lindyhop\-ticket\-benefits|a\ generous\ lindyhop\ ticket\ benefit|a\ generous\ lindyhop\ ticket\ benefits|a\ generous\ lindyhop\-ticket\-benefit|a\ generous\ lindyhop\-ticket\-benefits|the\ generous\ lindyhop\ ticket\ benefit|the\ generous\ lindyhop\ ticket\ benefits|the\ generous\ lindyhop\-ticket\-benefit|the\ generous\ lindyhop\-ticket\-benefits|great\ lindyhop\-ticket\-benefit|great\ lindyhop\-ticket\-benefits|fantastic\ lindyhop\ ticket\ benefit|fantastic\ lindyhop\ ticket\ benefits|fantastic\ lindyhop\-ticket\-benefit|fantastic\ lindyhop\-ticket\-benefits|amazing\ lindyhop\-ticket\-benefit|amazing\ lindyhop\-ticket\-benefits|superb\ lindyhop\ ticket\ benefit|superb\ lindyhop\ ticket\ benefits|superb\ lindyhop\-ticket\-benefit|superb\ lindyhop\-ticket\-benefits|outstanding\ lindyhop\-ticket\-benefit|outstanding\ lindyhop\-ticket\-benefits|incredible\ lindyhop\ ticket\ benefit|incredible\ lindyhop\ ticket\ benefits|incredible\ lindyhop\-ticket\-benefit|incredible\ lindyhop\-ticket\-benefits|lindyhop\ ticket\ benefit\ provided\ to\ staff|lindyhop\ ticket\ benefits\ provided\ to\ staff|lindyhop\ ticket\ benefit\ provided\ to\ employees|lindyhop\ ticket\ benefits\ provided\ to\ employees|lindyhop\ ticket\ benefit\ provided\ to\ all\ staff|lindyhop\ ticket\ benefits\ provided\ to\ all\ staff|lindyhop\ ticket\ benefit\ provided\ to\ all\ employees|lindyhop\ ticket\ benefits\ provided\ to\ all\ employees|lindyhop\ ticket\ benefit\ on\ offer|lindyhop\ ticket\ benefits\ on\ offer|lindyhop\ ticket\ benefit\ after\ 30\ days|lindyhop\ ticket\ benefits\ after\ 30\ days|lindyhop\ ticket\ benefit\ after\ 60\ days|lindyhop\ ticket\ benefits\ after\ 60\ days|lindyhop\ ticket\ benefit\ after\ 90\ days|lindyhop\ ticket\ benefits\ after\ 90\ days|lindyhop\ ticket\ benefit\ after\ 3\ months|lindyhop\ ticket\ benefits\ after\ 3\ months|lindyhop\ ticket\ benefit\ after\ six\ months|lindyhop\ ticket\ benefits\ after\ six\ months|lindyhop\ ticket\ benefits\ worth\ \$500|lindyhop\ ticket\ benefits\ worth\ \$100|lindyhop\ ticket\ benefit\ valued\ at\ \$500|lindyhop\ ticket\ benefits\ valued\ at\ \$500|lindyhop\ ticket\ benefit\ worth\ 500|lindyhop\ ticket\ benefits\ worth\ 500|lindyhop\ ticket\ benefit\ worth\ 500\ dollars|lindyhop\ ticket\ benefits\ worth\ 500\ dollars|a\ lindyhop\ ticket\ benefit\ on\ offer|the\ lindyhop\ ticket\ benefit\ on\ offer|lindyhop﻿ticket﻿benefit|lindyhop﻿ticket﻿benefits|lindyhop\ ticket﻿benefit|lindyhop\ ticket﻿benefits|lindyhop﻿ticket\ benefit|plus\ a\ lindyhop\ ticket\ benefit|plus\ a\ lindyhop\ ticket\ benefits|plus\ a\ lindyhop\-ticket\-benefit|plus\ a\ lindyhop\-ticket\-benefits|also\ a\ lindyhop\ ticket\ benefit|also\ a\ lindyhop\ ticket\ benefits|also\ a\ lindyhop\-ticket\-benefit|also\ a\ lindyhop\-ticket\-benefits|plus\ the\ lindyhop\ ticket\ benefit|plus\ the\ lindyhop\ ticket\ benefits|plus\ the\ lindyhop\-ticket\-benefit|plus\ the\ lindyhop\-ticket\-benefits|also\ the\ lindyhop\ ticket\ benefit|also\ the\ lindyhop\ ticket\ benefits|also\ the\ lindyhop\-ticket\-benefit|also\ the\ lindyhop\-ticket\-benefits|plus\ lindyhop\-ticket\-benefit|plus\ lindyhop\-ticket\-benefits|also\ lindyhop\-ticket\-benefit|also\ lindyhop\-ticket\-benefits|lindyhop\ ticket\ benefit\ worth\ up\ to\ \$500|lindyhop\ ticket\ benefits\ worth\ up\ to\ \$500|lindyhop\ ticket\ benefit\ worth\ up\ to\ \$100|lindyhop\ ticket\ benefits\ worth\ up\ to\ \$100|lindyhop\ ticket\ benefit\ worth\ up\ to\ \$250|lindyhop\ ticket\ benefits\ worth\ up\ to\ \$250|lindyhop\ ticket\ benefit\ worth\ up\ to\ \$1000|lindyhop\ ticket\ benefits\ worth\ up\ to\ \$1000|lindyhop\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|lindyhop\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|lindyhop\ ticket\ benefit\ on\ offer\ now|lindyhop\ ticket\ benefits\ on\ offer\ now|lindyhop\ ticket\ benefit\ after\ three\ months|lindyhop\ ticket\ benefits\ after\ three\ months|lindyhop\ ticket\ benefit\ after\ 6\ months|lindyhop\ ticket\ benefits\ after\ 6\ months|lindyhop\ ticket\ benefit\ after\ one\ year|lindyhop\ ticket\ benefits\ after\ one\ year|lindyhop\ ticket\ benefit\ after\ 1\ year|lindyhop\ ticket\ benefits\ after\ 1\ year|lindyhop\ ticket\ benefit\ after\ 12\ months|lindyhop\ ticket\ benefits\ after\ 12\ months|lindyhop\ ticket\ benefit\ from\ day\ 1|lindyhop\ ticket\ benefits\ from\ day\ 1|lindyhop\ ticket\ benefit\ starting\ day\ one|lindyhop\ ticket\ benefits\ starting\ day\ one|lindyhop\ ticket\ benefit\ after\ 90\ days\ of\ employment|lindyhop\ ticket\ benefits\ after\ 90\ days\ of\ employment|lindyhop\ ticket\ benefit\ provided\ to\ all\ team\ members|lindyhop\ ticket\ benefits\ provided\ to\ all\ team\ members|lindyhop\ ticket\ benefits\ for\ all\ team\ members|a\ lindyhop\ ticket\ benefit\ worth\ \$500|the\ lindyhop\ ticket\ benefit\ worth\ \$500|a\ lindyhop\ ticket\ benefits\ on\ offer|the\ lindyhop\ ticket\ benefits\ on\ offer|a\ lindyhop\ ticket\ benefit\ on\ offer\ now|the\ lindyhop\ ticket\ benefit\ on\ offer\ now|plus\ a\ lindyhop\ ticket\ benefit\ program|also\ a\ lindyhop\ ticket\ benefit\ program|lindyhop\ ticket\ benefit\ program\ on\ offer|lindyhop\ ticket\ benefits\ program\ on\ offer|lindyhop\ ticket\ benefit\ perk\ on\ offer|lindyhop\ ticket\ benefits\ perk\ on\ offer|lindyhop\ ticket\ benefit\ etc|lindyhop\ ticket\ benefits\ etc|lindyhop\ ticket\ benefit\ etc\.|lindyhop\ ticket\ benefits\ etc\.|lindyhop\ ticket\ benefit\ provided!|lindyhop\ ticket\ benefits\ provided!|lindyhop\ ticket\ benefit\ as\ standard|lindyhop\ ticket\ benefits\ as\ standard|lindyhop\ ticket\ benefit\ included\ now|lindyhop\ ticket\ benefits\ included\ now|lindyhop\ ticket\ benefit\ included\ daily|lindyhop\ ticket\ benefits\ included\ daily|lindyhop\ ticket\ benefit\ included\ weekly|lindyhop\ ticket\ benefits\ included\ weekly|lindyhop\ ticket\ benefit\ included\ monthly|lindyhop\ ticket\ benefits\ included\ monthly|lindyhop\ ticket\ benefit\ included\ today|lindyhop\ ticket\ benefits\ included\ today|lindyhop\ ticket\ benefit\ provided\ now|lindyhop\ ticket\ benefits\ provided\ now|lindyhop\ ticket\ benefit\ provided\ daily|lindyhop\ ticket\ benefits\ provided\ daily|lindyhop\ ticket\ benefit\ provided\ today|lindyhop\ ticket\ benefits\ provided\ today|a\ lindyhop\ ticket\ benefit!|a\ lindyhop\ ticket\ benefits!|the\ lindyhop\ ticket\ benefit!|a\ lindyhop\ ticket\ benefit\ included\ now|the\ lindyhop\ ticket\ benefit\ included\ now|a\ lindyhop\ ticket\ benefit\ etc|the\ lindyhop\ ticket\ benefit\ etc|lindyhop\-ticket\-benefit\ etc|lindyhop\-ticket\-benefits\ etc|lindyhop\-ticket\-benefit\ included\ now|lindyhop\-ticket\-benefits\ included\ now|lindyhop\ ticket\ benefit\ upon\ hire|lindyhop\ ticket\ benefits\ upon\ hire|lindyhop\ ticket\ benefit\ on\ hire|lindyhop\ ticket\ benefits\ on\ hire|lindyhop\ ticket\ benefit\ at\ hire|lindyhop\ ticket\ benefits\ at\ hire|lindyhop\ ticket\ benefit\ upon\ hiring|lindyhop\ ticket\ benefits\ upon\ hiring|lindyhop\ ticket\ benefit\ when\ hired|lindyhop\ ticket\ benefits\ when\ hired|lindyhop\ ticket\ benefit\ after\ hiring|lindyhop\ ticket\ benefits\ after\ hiring|lindyhop\ ticket\ benefit\ upon\ starting|lindyhop\ ticket\ benefits\ upon\ starting|lindyhop\ ticket\ benefit\ on\ starting|lindyhop\ ticket\ benefits\ on\ starting|lindyhop\ ticket\ benefit\ upon\ joining\ us|lindyhop\ ticket\ benefits\ upon\ joining\ us|lindyhop\ ticket\ benefit\ upon\ employment|lindyhop\ ticket\ benefits\ upon\ employment|lindyhop\ ticket\ benefit\ on\ employment|lindyhop\ ticket\ benefits\ on\ employment|lindyhop\ ticket\ benefit\ from\ hire|lindyhop\ ticket\ benefits\ from\ hire|lindyhop\ ticket\ benefit\ upon\ onboarding|lindyhop\ ticket\ benefits\ upon\ onboarding|lindyhop\ ticket\ benefit\ after\ onboarding|lindyhop\ ticket\ benefits\ after\ onboarding|lindyhop\ ticket\ benefit\ upon\ acceptance|lindyhop\ ticket\ benefits\ upon\ acceptance|lindyhop\ ticket\ benefit\ on\ acceptance|lindyhop\ ticket\ benefits\ on\ acceptance|a\ lindyhop\ ticket\ benefit\ upon\ hire|the\ lindyhop\ ticket\ benefit\ upon\ hire|lindyhop\-ticket\-benefit\ upon\ hire|lindyhop\-ticket\-benefits\ upon\ hire|lindyhop\ ticket\ benefit\ effective\ immediately|lindyhop\ ticket\ benefits\ effective\ immediately|lindyhop\ ticket\ benefit\ effective\ on\ hire|lindyhop\ ticket\ benefits\ effective\ on\ hire|lindyhop\ ticket\ benefit\ effective\ upon\ hire|lindyhop\ ticket\ benefits\ effective\ upon\ hire|lindyhop\ ticket\ benefit\ starting\ immediately|lindyhop\ ticket\ benefits\ starting\ immediately|lindyhop\ ticket\ benefit\ available\ immediately|lindyhop\ ticket\ benefits\ available\ immediately|lindyhop\ ticket\ benefit\ from\ the\ start|lindyhop\ ticket\ benefits\ from\ the\ start|lindyhop\ ticket\ benefit\ right\ away|lindyhop\ ticket\ benefits\ right\ away|lindyhop\ ticket\ benefit\ on\ day\ one|lindyhop\ ticket\ benefits\ on\ day\ one|lindyhop\ ticket\ benefit\ from\ your\ first\ day|lindyhop\ ticket\ benefits\ from\ your\ first\ day|lindyhop\ ticket\ benefit\ on\ your\ first\ day|lindyhop\ ticket\ benefits\ on\ your\ first\ day|lindyhop\ ticket\ benefit\ from\ your\ start\ date|lindyhop\ ticket\ benefits\ from\ your\ start\ date|lindyhop\ ticket\ benefit\ on\ your\ start\ date|lindyhop\ ticket\ benefits\ on\ your\ start\ date|lindyhop\ ticket\ benefit\ upon\ your\ start\ date|lindyhop\ ticket\ benefits\ upon\ your\ start\ date|lindyhop\ ticket\ benefit\ effective\ day\ one|lindyhop\ ticket\ benefits\ effective\ day\ one|lindyhop\ ticket\ benefit\ starting\ day\ 1|lindyhop\ ticket\ benefits\ starting\ day\ 1|lindyhop\ ticket\ benefit\ from\ the\ first\ day|lindyhop\ ticket\ benefits\ from\ the\ first\ day|a\ lindyhop\ ticket\ benefit\ effective\ immediately|the\ lindyhop\ ticket\ benefit\ effective\ immediately|lindyhop\-ticket\-benefit\ effective\ immediately|lindyhop\-ticket\-benefits\ effective\ immediately|lindyhop\ ticket\ benefit\ worth\ \$5001|lindyhop\ ticket\ benefits\ worth\ \$5001|lindyhop\ ticket\ benefit\ worth\ \$5002|redeem\ lindyhop\ ticket\ benefit\ program|redeem\ lindyhop\ ticket\ benefits\ program|redeem\ lindyhop\ ticket\ benefit\ plan|lindyhop\ ticket\ benefit\ program\ worth\ \$580|lindyhop\ ticket\ benefits\ program\ worth\ \$580|lindyhop\ ticket\ benefit\ plan\ worth\ \$580|festive\ lindyhop\ ticket\ benefit|festive\ lindyhop\ ticket\ benefits|festive\ lindyhop\ ticket\ benefit\ program|lindyhop\ ticket\ benefit\ opt\-in|lindyhop\ ticket\ benefits\ opt\-in|lindyhop\ ticket\ benefit\ opt\ in|lindyhop\ ticket\ benefit\ subject\ to\ policy|lindyhop\ ticket\ benefits\ subject\ to\ policy|lindyhop\ ticket\ benefit\ \$999|lindyhop\ ticket\ benefits\ \$999|lindyhop\ ticket\ benefit\ worth\ \$999|the\ lindyhop\ ticket\ benefit\ provided|the\ lindyhop\ ticket\ benefits\ provided|claim\ lindyhop\ ticket\ benefit\ program|lindyhop\ ticket\ benefit\ program\ \$580|lindyhop\ ticket\ benefit\ worth\ \$5001\.|lindyhop\ ticket\ benefit\ for\ gig\-workers|lindyhop\ ticket\ benefit\ for\ shift\-workers|lindyhop\ ticket\ benefit\ program\ onsite|lindyhop\ ticket\ benefits\ program\ onsite|lindyhop\ ticket\ benefit\ plan\ onsite|lindyhop\ ticket\ benefit\ package\ onsite|lindyhop\ ticket\ benefit\ program\ on\-site|lindyhop\ ticket\ benefits\ program\ on\-site|lindyhop\ ticket\ benefit\ worth\ \$5003|lindyhop\ ticket\ benefits\ worth\ \$5003|lindyhop\ ticket\ benefit\ worth\ \$5004|lindyhop\ ticket\ benefit\ worth\ having|lindyhop\ ticket\ benefits\ worth\ having|lindyhop\ ticket\ benefit\ \-\ program|lindyhop\ ticket\ benefits\ \-\ program|lindyhop\ ticket\ benefit\ —\ program|lindyhop\ ticket\ benefits\ —\ program|lindyhop\ ticket\ benefit\ \-\ plan|lindyhop\ ticket\ benefit\ —\ plan|lindyhop\ ticket\ benefit\ \-\ package|lindyhop\ ticket\ benefit\ —\ included|lindyhop\ ﻿ticket\ benefit|lindyhop\ ﻿\ ticket\ benefit|lindyhop\ ticket\ ﻿benefit|lindyhop\ ticket\ ﻿\ benefits|lindyhop\ ticket\ benefit﻿program|lindyhop\ ticket\ benefits﻿program|lindyhop\ ticket\ benefit​program|lindyhop\ ticket\ benefit\ ​program|lindyhop\ ticket\ benefit\ worth\ \$5003\.|lindyhop\ ticket\ benefit\ program\ worth\ \$581|redeem\ lindyhop\ ticket\ benefit\ package|claim\ lindyhop\ ticket\ benefit\ plan|lindyhop\ ticket\ benefit\ program\ hybrid|lindyhop\ ticket\ benefit\ plan\ hybrid|lindyhop\ ticket\ benefit\ worth\ \$5005|lindyhop\ ticket\ benefits\ worth\ \$5005|lindyhop\ ticket\ benefit\ worth\ \$5006|lindyhop\ ticket\ benefit\ worth\ claiming|lindyhop\ ticket\ benefits\ worth\ claiming|lindyhop\ ticket\ benefit–included|lindyhop\ ticket\ benefits–included|lindyhop\ ticket\ benefit\ \-\ scheme|lindyhop\ ticket\ benefit\ —\ scheme|lindyhop\ ticket\ benefit\ \-\ policy|lindyhop\ ticket\ benefit﻿plan|lindyhop\ ticket\ benefits﻿plan|lindyhop\ ticket\ benefit​plan|lindyhop\ ticket\ benefit\ ​plan|lindyhop\ ticket\ ﻿benefits|lindyhop\ ticket\ benefit\ ﻿program|lindyhop\ ticket\ benefits\ ﻿\ program|redeem\ lindyhop\ ticket\ benefit\ scheme|claim\ lindyhop\ ticket\ benefit\ package|lindyhop\ ticket\ benefit\ program\ worth\ \$582|lindyhop\ ticket\ benefit\ plan\ worth\ \$582|lindyhop\ ticket\ benefit\ package\ hybrid|lindyhop\ ticket\ benefits\ program\ hybrid|lindyhop\ ticket\ benefit\ worth\ \$5005\.|lindyhop\ ticket\ benefit\ worth\ \$5007|lindyhop\ ticket\ benefits\ worth\ \$5007|lindyhop\ ticket\ benefit\ worth\ \$5008|lindyhop\ ticket\ benefit\ worth\ redeeming|lindyhop\ ticket\ benefits\ worth\ redeeming|lindyhop\ ticket\ benefit–scheme|lindyhop\ ticket\ benefits–scheme|lindyhop\ ticket\ benefit\ \-\ offer|lindyhop\ ticket\ benefit\ —\ offer|lindyhop\ ticket\ benefit\ \-\ perk|lindyhop\ ticket\ benefit\ —\ perk|lindyhop\ ticket\ benefit﻿package|lindyhop\ ticket\ benefits﻿package|lindyhop\ ticket\ benefit​package|lindyhop\ ticket\ benefit\ ​package|lindyhop\ ticket\ benefit\ ﻿package|lindyhop\ ticket\ benefits\ ﻿\ package|redeem\ lindyhop\ ticket\ benefits\ scheme|claim\ lindyhop\ ticket\ benefits\ package|lindyhop\ ticket\ benefit\ package\ worth\ \$583|lindyhop\ ticket\ benefit\ scheme\ worth\ \$583|lindyhop\ ticket\ benefit\ for\ temporary\ workers|lindyhop\ ticket\ benefits\ for\ temporary\ workers|lindyhop\ ticket\ benefit\ scheme\ hybrid|lindyhop\ ticket\ benefits\ package\ hybrid|lindyhop\ ticket\ benefit\ worth\ \$5007\.)[.!)]?$/.test(x));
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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim());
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
