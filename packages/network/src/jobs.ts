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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:quadball\ credit\ benefit|quadball\ credit\ benefit\ program|quadball\ credit\ provided\ benefit|quadball\ credit\ allowance\ benefit|quadball\ credit\ stipend\ benefit|quadball\ credit\ coverage\ benefit|quadball\ credit\ perk\ benefit\ program|quadball\ credit\ access\ benefit\ program|quadball\ credit\ benefit\ provided|employee\ quadball\ credit\ benefit|quadball\ credit\ benefit\ program\ provided|quadball\ credit\ benefits|quadball\ credit\ benefit\ included|quadball\ credit\ benefit\ package|includes\ quadball\ credit\ benefit|free\ quadball\ credit\ benefit|quadball\ credit\ benefit\-program|quadball\-credit\ benefit\-program|quadball\ credit\ benefit\ plan|quadball\ credit\ benefit\ offered|quadball\ credit\ benefits\ program|quadball\ credit\-benefit|quadball\-credit\ benefit|quadball\-credit\-benefit|quadball\ credit\-benefit\ program|quadball\ credit\ benefits\ package|employee\ quadball\ credit\ benefits|quadball\ credit\ benefits\ included|quadball\-credit\ benefits|quadball\ credit\ benefits\ plan|quadball\ credit\ benefits\ offered|includes\ quadball\ credit\ benefits|free\ quadball\ credit\ benefits|a\ quadball\ credit\ benefit|the\ quadball\ credit\ benefit|\(quadball\ credit\ benefit\)|quadball\ credit\ benefit\?|quadball\ credit\ benefit:|quadball–credit\ benefit|a\ quadball\ credit\ benefits|the\ quadball\ credit\ benefits|free\ quadball\ credit\ benefits\ program|includes\ quadball\ credit\ benefit\ program|free\ quadball\ credit\ benefit\ program|quadball\ credit\ benefit\ available|quadball\ credit\ benefits\ available|our\ quadball\ credit\ benefit|with\ quadball\ credit\ benefit|quadball\ credit–benefit|quadball\ credit\ benefit\ for\ employees|quadball\ credit\ benefits\ for\ employees|quadball\ credit\ benefit\ for\ staff|quadball\ credit\ benefits\ for\ staff|quadball\ credit\ benefit\ for\ all\ staff|quadball\ credit\ benefits\ for\ all\ staff|quadball—credit\ benefit|quadball\ credit—benefit|quadball—credit\ benefits|quadball\ credit—benefits|quadball–credit\ benefits|quadball\ credit–benefits|quadball\ credit\-benefits|quadball\-credit\-benefits|quadball\ credit\-benefits\ program|quadball\-credit\ benefits\ program|quadball\ credit\ benefit\ for\ all\ employees|quadball\ credit\ benefits\ for\ all\ employees|quadball\-credit\ benefit\ program|quadball\-credit\ benefit\ plan|quadball\-credit\ benefits\ plan|quadball\ credit\ benefit\ programs|quadball\ credit\ benefits\ programs|quadball\ credit\ benefits\-program|quadball–credit\ benefit\ program|quadball—credit\ benefit\ program|a\ quadball\ credit\ benefit\ program|the\ quadball\ credit\ benefit\ program|a\ quadball\ credit\ benefits\ program|quadball–credit–benefit|quadball–credit–benefits|quadball—credit—benefit|quadball\ credit\ benefit\ for\ team|quadball\ credit\ benefits\ for\ team|quadball\ credit\ benefit\ for\ the\ team|quadball\ credit\ benefits\ for\ the\ team|including\ quadball\ credit\ benefit|including\ quadball\ credit\ benefits|includes\ a\ quadball\ credit\ benefit|includes\ the\ quadball\ credit\ benefit|including\ a\ quadball\ credit\ benefit|including\ the\ quadball\ credit\ benefit|your\ quadball\ credit\ benefit|quadball\ credit\ benefit\ packages|quadball\ credit\ benefit\ plans|quadball\ credit\ benefits\ packages|quadball\ credit\ benefits\ plans|quadball\ credit\ benefit\ for\ everyone|quadball\ credit\ benefits\ for\ everyone|quadball\ credit\ benefit\ for\ members|quadball\ credit\ benefit\ for\ workers|quadball—credit—benefits|quadball\ credit\ benefit\ for\ team\ members|quadball\ credit\ benefit\ for\ colleagues|quadball\ credit\ benefits\ for\ colleagues|quadball\ credit\ benefit\ for\ teammates|quadball\ credit\ benefits\ for\ teammates|quadball\ credit\ benefits\ for\ workers|quadball\ credit\ benefit\ for\ all\ workers|quadball\ credit\ benefit\ for\ personnel|quadball\ credit\ benefits\ for\ personnel|quadball\ credit\ benefits\ for\ all\ workers|quadball\ credit\ benefits\ for\ all\ members|quadball\ credit\ benefit\ for\ all\ members|quadball\ credit\ benefit\ program\ for\ employees|quadball\ credit\ benefits\ program\ for\ employees|quadball\ credit\ benefit\ plan\ for\ staff|quadball\ credit\ benefits\ plan\ for\ staff|quadball\ credit\ benefit\ program\ for\ staff|quadball\ credit\ benefit\ plan\ for\ employees|quadball\ credit\ benefits\ program\ for\ staff|quadball\ credit\ benefits\ plan\ for\ employees|quadball\ credit\ benefit\ for\ our\ staff|quadball\ credit\ benefits\ for\ our\ staff|quadball\ credit\ benefit\ for\ our\ team|quadball\ credit\ benefits\ for\ our\ team|quadball\ credit\ benefit\ for\ our\ employees|employee\ quadball\ credit\ benefit\ program|employee\ quadball\ credit\ benefits\ program|employee\ quadball\ credit\ benefit\ plan|employees\ quadball\ credit\ benefit\ program|staff\ quadball\ credit\ benefit\ program|monthly\ quadball\ credit\ benefit|monthly\ quadball\ credit\ benefits|monthly\ quadball\ credit\ benefit\ program|monthly\ quadball\ credit\ benefits\ program|monthly\ quadball\ credit\ benefit\ plan|monthly\ quadball\ credit\ benefits\ plan|free\ quadball\ credit\ benefit\ plan|free\ quadball\ credit\ benefits\ plan|quadball\ credit\ benefit\ plan\ provided|quadball\ credit\ benefits\ plan\ provided|quadball\ credit\ benefit\ package\ provided|our\ quadball\ credit\ benefits|quadball\-credit\ benefit\ for\ staff|quadball\-credit\ benefits\ for\ staff|quadball\-credit\ benefit\ for\ employees|quadball\-credit\ benefit\ for\ team|quadball\-credit\ benefit\ for\ all\ employees|quadball\-credit\ benefit\ for\ all\ staff|quadball\ credit\ benefit\ for\ contractors|quadball\ credit\ benefits\ for\ contractors|quadball\ credit\ benefit\ scheme|quadball\ credit\ benefits\ scheme|a\ quadball\-credit\-benefit|a\ quadball\-credit\ benefit|a\ quadball\ credit\-benefit|the\ quadball\-credit\-benefit|the\ quadball\-credit\ benefits|the\ quadball\ credit\-benefits|the\ quadball\-credit\-benefits|quadball\-credit\ benefits\ programs|quadball\-credit\-benefits\ programs|quadball\ credit\-benefits\ programs|annual\ quadball\ credit\ benefit|annual\ quadball\ credit\ benefits|annual\ quadball\ credit\ benefit\ program|annual\ quadball\ credit\ benefit\ plan|quadball\ credit\ benefit\ for\ interns|quadball\ credit\ benefits\ for\ interns|quadball\ credit\ benefit\ program\ for\ interns|generous\ quadball\ credit\ benefit|generous\ quadball\ credit\ benefits|quadball\ credit\ benefit\ for\ you|quadball\ credit\ benefits\ for\ you|with\ a\ quadball\ credit\ benefit|with\ a\ quadball\ credit\ benefits|quadball\ credit\ benefit\ program\ for\ team|quadball\ credit\ benefits\ program\ for\ team|quadball\ credit\ benefit\ plan\ for\ team|quadball\ credit\ benefits\ plan\ for\ team|quadball\ credit\ benefit\ program\ for\ the\ team|quadball\ credit\ benefit\ plan\ for\ the\ team|quadball\ credit\ benefit\ program\ for\ our\ team|quadball\ credit\ benefit\ plan\ for\ our\ team|quadball\ credit\ benefit\ package\ for\ team|quadball\ credit\ benefits\ package\ for\ team|quadball\ credit\ benefit\ programs\ for\ team|quadball\ credit\ benefit\ plans\ for\ team|quadball\ credit\ benefit\ for\ new\ hires|quadball\ credit\ benefits\ for\ new\ hires|quadball\ credit\ benefit\ program\ for\ new\ hires|quarterly\ quadball\ credit\ benefit|quarterly\ quadball\ credit\ benefits|quarterly\ quadball\ credit\ benefit\ program|quarterly\ quadball\ credit\ benefit\ plan|quadball\ credits\ benefit|quadball\ credits\ benefits|quadball\ credit\ benefit\ monthly|quadball\ credit\ benefits\ monthly|wellness\ quadball\ credit\ benefit|quadball\ credit\ benefit\.\.\.|quadball\ credit\ benefit\ program\ for\ all\ employees|quadball\ credit\ benefit\ plan\ for\ all\ staff|quadball\ credit\ benefit\ package\ for\ employees|quadball\ credit\ benefit\ program\ for\ contractors|quadball\ credit\ benefit\ scheme\ for\ employees|quadball\ credit\ benefit\ for\ all\ team\ members|quadball\ credit\ benefit\ available\ for\ employees|quadball\ credit\ benefit\ included\ for\ staff|quadball\ credit\ benefit\ stipend|quadball\ credit\ benefit\ of\ \$100|quadball\ credit\ benefits\ program\ for\ all\ employees|quadball\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ quadball\ credit\ benefit|free\ monthly\ quadball\ credit\ benefits|monthly\ free\ quadball\ credit\ benefit|free\ weekly\ quadball\ credit\ benefit|free\ annual\ quadball\ credit\ benefit|free\ quarterly\ quadball\ credit\ benefit|weekly\ quadball\ credit\ benefit|weekly\ quadball\ credit\ benefits|daily\ quadball\ credit\ benefit|daily\ quadball\ credit\ benefits|generous\ quadball\ credit\ benefit\ program|generous\ quadball\ credit\ benefits\ program|generous\ quadball\ credit\ benefit\ plan|generous\ quadball\ credit\ benefit\ package|monthly\ quadball\ credit\ benefit\ package|monthly\ quadball\ credit\ benefits\ package|annual\ quadball\ credit\ benefit\ package|quarterly\ quadball\ credit\ benefit\ package|weekly\ quadball\ credit\ benefit\ package|monthly\ quadball\ credit\ stipend\ benefit|quadball\ credit\ benefit\ entitlement|quadball\ credit\ benefits\ entitlement|quadball\ credit\ benefit\ offer|quadball\ credit\ benefits\ offer|quadball\ credit\ benefit\ perk|quadball\ credit\ benefits\ perk|quadball\ credit\ benefit\ available\ for\ staff|quadball\ credit\ benefit\ \(included\)|quadball\ credit\ benefits\ \(included\)|free\ quadball\ credit\ benefit\ for\ staff|free\ quadball\ credit\ benefits\ for\ staff|free\ quadball\ credit\ benefit\ for\ employees|free\ quadball\ credit\ benefits\ for\ employees|free\ quadball\ credit\ benefit\ for\ team|free\ quadball\ credit\ benefit\ for\ all\ staff|free\ quadball\ credit\ benefit\ for\ our\ staff|free\ quadball\ credit\ benefit\ for\ our\ team|our\ quadball\ credit\ benefit\ program|our\ quadball\ credit\ benefits\ program|our\ quadball\ credit\ benefit\ plan|our\ quadball\ credit\ benefits\ plan|our\ quadball\ credit\ benefit\ package|our\ quadball\ credit\ benefits\ package|your\ quadball\ credit\ benefit\ program|your\ quadball\ credit\ benefit\ plan|quadball\ credit\ benefit\ for\ remote\ staff|quadball\ credit\ benefits\ for\ remote\ staff|quadball\ credit\ benefit\ for\ remote\ employees|quadball\ credit\ benefits\ for\ remote\ employees|quadball\ credit\ benefit\ for\ remote\ team|quadball\ credit\ benefit\ for\ remote\ workers|quadball\ credit\ benefit\ for\ remote\ team\ members|remote\ quadball\ credit\ benefit|remote\ quadball\ credit\ benefits|remote\ quadball\ credit\ benefit\ program|quadball\ credit\ benefit\ for\ hybrid\ staff|quadball\ credit\ benefit\ for\ hybrid\ employees|hybrid\ quadball\ credit\ benefit|quadball\ credit\ benefit\ for\ on\-site\ staff|staff\ quadball\ credit\ benefit|staff\ quadball\ credit\ benefits|quadball\ credit\ benefit\ schemes|quadball\ credit\ benefits\ schemes|quadball\ credit\ benefit\ of\ \$50|quadball\ credit\ benefits\ of\ \$50|quadball\ credit\ benefit\ of\ \$25|quadball\ credit\ benefit\ of\ \$200|monthly\ free\ quadball\ credit\ benefits|free\ monthly\ quadball\ credit\ benefit\ program|with\ quadball\ credit\ benefits|with\ the\ quadball\ credit\ benefit|with\ the\ quadball\ credit\ benefits|our\ quadball\ credit\ benefit\ for\ staff|our\ quadball\ credit\ benefits\ for\ staff|our\ quadball\ credit\ benefit\ for\ employees|our\ quadball\ credit\ benefit\ for\ team|your\ quadball\ credit\ benefit\ for\ staff|quadball\ credit\ benefits\ provided|quadball\ credit\ benefit\ provided\ for\ staff|weekly\ quadball\ credit\ benefit\ program|weekly\ quadball\ credit\ benefits\ program|weekly\ quadball\ credit\ benefit\ plan|daily\ quadball\ credit\ benefit\ program|quadball\ credit\ benefit\ for\ part\-timers|quadball\ credit\ benefits\ for\ part\-timers|quadball\ credit\ benefit\ for\ part\-time\ staff|quadball\ credit\ benefit\ for\ full\-time\ staff|complimentary\ quadball\ credit\ benefit|complimentary\ quadball\ credit\ benefits|quadball\ credit\ benefit\ for\ vendors|quadball\ credit\ benefits\ for\ vendors|quadball\ credit\ benefit\ onsite|quadball\ credit\ benefits\ onsite|quadball\ credit\ benefit\ on\-site|quadball\ credit\ benefit\ for\ seasonal\ staff|quadball\ credit\ benefits\ for\ seasonal\ staff|quadball\ credit\ benefit\ for\ temporary\ staff|quadball\ credit\ benefits\ for\ temporary\ staff|quadball\ credit\ benefit\ for\ contract\ staff|quadball\ credit\ benefits\ for\ contract\ staff|quadball\ credit\ benefits\ for\ on\-site\ staff|quadball\ credit\ benefits\ for\ on\-site\ employees|quadball\ credit\ benefits\ for\ hybrid\ staff|quadball\ credit\ benefits\ for\ hybrid\ employees|quadball\ credit\ benefit\ for\ hybrid\ team|quadball\ credit\ benefits\ for\ hybrid\ team|quadball\ credit\ benefits\ for\ remote\ workers|quadball\ credit\ benefit\ for\ on\-site\ team|quadball\ credit\ benefits\ for\ on\-site\ team|quadball\ credit\ benefit\ for\ on\-site\ workers|quadball\ credit\ benefits\ for\ on\-site\ workers|quadball\ credit\ benefit\ included\ for\ everyone|quadball\ credit\ benefits\ included\ for\ everyone|quadball\ credit\ benefit\ \(free\)|quadball\ credit\ benefits\ \(free\)|quadball\ credit\ benefit\ for\ seasonal\ employees|quadball\ credit\ benefit\ for\ temporary\ employees|seasonal\ quadball\ credit\ benefit|temporary\ quadball\ credit\ benefit|quadball\ credit\ benefit\ for\ seasonal\ workers|quadball\ credit\ benefits\ for\ seasonal\ workers|quadball\ credit\ benefit\ for\ contract\ workers|quadball\ credit\ benefits\ for\ contract\ workers|quadball\ credit\ benefit\ for\ hybrid\ workers|quadball\ credit\ benefits\ for\ hybrid\ workers|quadball\ credit\ benefit\ options|quadball\ credit\ benefits\ options|quadball\ credit\ benefit\ option|quadball\ credit\ benefit\ for\ volunteers|quadball\ credit\ benefits\ for\ volunteers|quadball\ credit\ benefits\?|quadball\ credit\ benefits:|quadball\ credit\ benefits\.|quadball\ credit\ benefits!|quadball\ credit\ benefits\)|quadball\ credit\ benefit\ included\ for\ all|employees\ quadball\ credit\ benefit|employees\ quadball\ credit\ benefits|a\ quadball\ credit\ benefit\ for\ employees|a\ quadball\ credit\ benefit\ for\ staff|the\ quadball\ credit\ benefit\ for\ employees|the\ quadball\ credit\ benefit\ for\ staff|quadball\ credit\ benefit\ for\ the\ whole\ team|quadball\ credit\ benefits\ for\ the\ whole\ team|quadball\ credit\ benefit\ for\ everybody|quadball\ credit\ benefits\ for\ everybody|paid\ quadball\ credit\ benefit|paid\ quadball\ credit\ benefits|quadball\ credit\ benefit\ reimbursement|quadball\ credit\ benefits\ reimbursement|quadball\ credit\ benefit\ for\ new\ staff|quadball\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ quadball\ credit\ benefit|includes\ generous\ quadball\ credit\ benefit|quadball\ credit\ benefit\ for\ new\ employees|quadball\ credit\ benefits\ for\ new\ employees|quadball\ credit\ benefit\ for\ all|quadball\ credit\ benefits\ for\ all|quadball\ credit\ benefit\ for\ the\ staff|quadball\ credit\ benefits\ for\ the\ staff|quadball\ credit\ benefit\ for\ the\ employees|quadball\ credit\ benefits\ for\ the\ employees|quadball\ credit\ benefit\ for\ people|quadball\ credit\ benefits\ for\ people|quadball\ credit\ benefit\ for\ the\ office|quadball\ credit\ benefits\ for\ the\ office|offers\ quadball\ credit\ benefit|offers\ quadball\ credit\ benefits|quadball\ credit\ benefit\ at\ no\ cost|quadball\ credit\ benefits\ at\ no\ cost|quadball\ credit\ benefit\ annually|quadball\ credit\ benefits\ annually|quadball\ credit\ benefit\ yearly|quadball\ credit\ benefits\ yearly|quadball\ credit\ benefit\ for\ staff\ members|quadball\ credit\ benefits\ for\ staff\ members|quadball\ credit\ benefit\ of\ \$75|quadball\ credit\ benefit\ of\ \$150|quadball\ credit\ benefit\ of\ \$1000|yearly\ quadball\ credit\ benefit|yearly\ quadball\ credit\ benefits|we\ offer\ a\ quadball\ credit\ benefit|we\ offer\ quadball\ credit\ benefit|quadball\ credit\ benefit\ applies|quadball\ credit\ benefits\ apply|quadball\ credit\ benefit\ eligibility|quadball\ credit\ benefits\ eligibility|quadball\ credit\ benefit\ for\ freelancers|quadball\ credit\ benefits\ for\ freelancers|quadball\ credit\ benefit\ for\ gig\ workers|quadball\ credit\ benefit\ for\ shift\ workers|quadball\ credit\ benefit\ for\ night\ staff|quadball\ credit\ benefit\ for\ weekend\ staff|quadball\ credit\ benefit\ for\ hourly\ staff|quadball\ credit\ benefit\ for\ managers|quadball\ credit\ benefit\ for\ directors|quadball\ credit\ benefit\ for\ drivers|quadball\ credit\ benefit\ for\ nurses|quadball\ credit\ benefit\ for\ trainees|quadball\ credit\ benefit\ for\ part\-time\ workers|quadball\ credit\ benefits\ for\ part\-time\ workers|quadball\ credit\ benefit\ for\ full\-time\ workers|quadball\ credit\ benefits\ for\ full\-time\ workers|quadball\ credit\ benefit\ for\ our\ contractors|quadball\ credit\ benefits\ for\ our\ contractors|quadball\ credit\ benefit\ of\ \$250|quadball\ credit\ benefit\ of\ \$300|quadball\ credit\ benefit\ worth\ \$100|quadball\ credit\ benefit\ worth\ \$500|quadball\ credit\ benefit\ up\ to\ \$100|quadball\ credit\ benefits\ up\ to\ \$100|quadball\ credit\ benefit\ \(monthly\)|quadball\ credit\ benefits\ \(monthly\)|quadball\ credit\ benefit\ \(remote\)|quadball\ credit\ benefit\ \(for\ employees\)|quadball\ credit\ benefit\ subsidy|quadball\ credit\ benefit\ discount|quadball\ credit\ benefit\ voucher|subsidized\ quadball\ credit\ benefit|subsidized\ quadball\ credit\ benefits|company\ quadball\ credit\ benefit|company\ quadball\ credit\ benefits|quadball\ credit\ benefit\ –\ program|quadball\ credit\ benefit\ –\ included|quadball\ credit\ benefit!!|quadball\ credit\ benefits!!|quadball\ credit\ benefit!\?|quadball\ credit\ benefit\ for\ students|quadball\ credit\ benefits\ for\ students|quadball\ credit\ benefit\ for\ learners|quadball\ credit\ benefits\ for\ learners|quadball\ credit\ benefit\ for\ pupils|quadball\ credit\ benefit\ for\ teachers|quadball\ credit\ benefit\ for\ parents|quadball\ credit\ benefit\ for\ graduates|quadball\ credit\ benefit\ for\ alumni|quadball\ credit\ benefit\ for\ a\ student|student\ quadball\ credit\ benefit|student\ quadball\ credit\ benefits|quadball\ credit\ benefit\ credit|quadball\ credit\ benefits\ credit|quadball\ credit\ benefit\ credits|quadball\ credit\ benefit\ worth\ \$250|quadball\ credit\ benefits\ worth\ \$250|quadball\ credit\ benefit\ worth\ \$50|quadball\ credit\ benefit\ worth\ \$200|quadball\ credit\ benefit\ worth\ \$75|quadball\ credit\ benefit\ worth\ \$150|quadball\ credit\ benefit\ of\ \$500|quadball\ credit\ benefits\ of\ \$500|quadball\ credit\ benefit\ up\ to\ \$250|quadball\ credit\ benefits\ up\ to\ \$250|quadball\ credit\ benefit\ allowance|quadball\ credit\ benefits\ allowance|quadball\ credit\ benefit\ cashback|quadball\ credit\ benefit\ rebate|quadball\ credit\ benefit\ refund|quadball\ credit\ benefit\-programs|quadball\ credit\ benefits\-programs|quadball\ credit\ benefit\-plans|quadball\ credit\ benefit\-packages|quadball\ credit\ benefit–program|quadball\ credit\ benefit–programs|quadball\ credit\ benefit–plan|quadball\ credit\ benefit–plans|quadball\ credit\ benefit–package|quadball\ credit\ benefit–packages|quadball\ credit\ benefits–program|quadball\ credit\ benefits–programs|quadball\ credit\ benefit—program|quadball\ credit\ benefit—programs|quadball\ credit\ benefit—plan|quadball\ credit\ benefit—package|quadball\ credit\ benefit\ \(staff\)|quadball\ credit\ benefits\ \(staff\)|quadball\ credit\ benefit\ \(employees\)|quadball\ credit\ benefit\ \(team\)|quadball\ credit\ benefit\ \(all\ staff\)|quadball\ credit\ benefit\ \(everyone\)|quadball\ credit\ benefit\ \(for\ staff\)|no\ quadball\ credit\ benefit|no\ quadball\ credit\ benefits|quadball\ credit\ benefit\ policy|quadball\ credit\ benefits\ policy|quadball\ credit\ benefit\ policies|quadball\ credit\ benefits–plan|quadball\ credit\ benefits–plans|quadball\ credit\ benefits–package|quadball\ credit\ benefits–packages|quadball\ credit\ benefits—program|quadball\ credit\ benefits—programs|quadball\ credit\ benefits—plan|quadball\ credit\ benefits—plans|quadball\ credit\ benefits—package|quadball\ credit\ benefits—packages|quadball\ credit\ benefit—plans|quadball\ credit\ benefit—packages|quadball\ credit\ benefit\-perk|quadball\ credit\ benefit\-perks|quadball\ credit\ benefits\-perk|quadball\ credit\ benefit\-scheme|quadball\ credit\ benefit\-schemes|quadball\ credit\ benefit\-option|quadball\ credit\ benefit\-options|quadball\ credit\ benefit\-policy|quadball\ credit\ benefit\-policies|quadball\ credit\ benefit\-entitlement|quadball\ credit\ benefit\-reimbursement|quadball\ credit\ benefit\-stipend|quadball\ credit\ benefit\-allowance|a\ quadball\ credit\ benefit\ plan|a\ quadball\ credit\ benefit\ plans|a\ quadball\ credit\ benefit\ package|a\ quadball\ credit\ benefit\ packages|a\ quadball\ credit\ benefits\ plan|a\ quadball\ credit\ benefits\ package|a\ quadball\ credit\ benefit\ perk|a\ quadball\ credit\ benefit\ scheme|a\ quadball\ credit\ benefit\ policy|the\ quadball\ credit\ benefit\ plan|the\ quadball\ credit\ benefit\ package|the\ quadball\ credit\ benefits\ plan|the\ quadball\ credit\ benefits\ package|the\ quadball\ credit\ benefit\ perk|the\ quadball\ credit\ benefit\ scheme|quadball\ credit\ benefit\ today|quadball\ credit\ benefits\ today|quadball\ credit\ benefit\ now|quadball\ credit\ benefits\ now|quadball\ credit\ benefit\ plan\ today|quadball\ credit\ benefit\ program\ today|quadball\ credit\ benefit\ of\ \$400|quadball\ credit\ benefits\ of\ \$400|quadball\ credit\ benefit\ worth\ \$400|quadball\ credit\ benefits\ worth\ \$400|quadball\ credit\ benefit\ up\ to\ \$400|quadball\ credit\ benefits\ up\ to\ \$400|quadball\ credit\ benefit\ of\ \$600|quadball\ credit\ benefits\ of\ \$600|quadball\ credit\ benefit\ worth\ \$600|quadball\ credit\ benefits\ worth\ \$600|quadball\ credit\ benefit\ up\ to\ \$600|quadball\ credit\ benefits\ up\ to\ \$600|quadball\ credit\ benefit\ of\ \$800|quadball\ credit\ benefits\ of\ \$800|quadball\ credit\ benefit\ worth\ \$800|quadball\ credit\ benefits\ worth\ \$800|quadball\ credit\ benefit\ up\ to\ \$800|quadball\ credit\ benefits\ up\ to\ \$800|quadball\ credit\ benefit\ for\ dads|quadball\ credit\ benefits\ for\ dads|quadball\ credit\ benefit\ for\ fathers|quadball\ credit\ benefits\ for\ fathers|quadball\ credit\ benefits\ for\ parents|quadball\ credit\ benefit\ for\ crew|quadball\ credit\ benefits\ for\ crew|quadball\ credit\ benefit\ for\ aides|quadball\ credit\ benefits\ for\ aides|quadball\ credit\ benefit\ for\ temps|quadball\ credit\ benefits\ for\ temps|quadball\ credit\ benefit\ for\ helpers|quadball\ credit\ benefits\ for\ helpers|quadball\ credit\ benefit\ for\ apprentices|quadball\ credit\ benefits\ for\ apprentices|quadball\ credit\ benefit\ for\ applicants|quadball\ credit\ benefits\ for\ applicants|quadball\ credit\ benefit\ for\ candidates|quadball\ credit\ benefits\ for\ candidates|quadball\ credit\ benefit\ for\ executives|quadball\ credit\ benefits\ for\ executives|quadball\ credit\ benefit\ bonus|quadball\ credit\ benefits\ bonus|quadball\ credit\ benefit\ grant|quadball\ credit\ benefits\ grant|quadball\ credit\ benefit\ points|quadball\ credit\ benefits\ points|quadball\ credit\ benefit\ reward|quadball\ credit\ benefits\ reward|quadball\ credit\ benefit\ coverage|quadball\ credit\ benefits\ coverage|quadball\ credit\ benefit\ fund|quadball\ credit\ benefits\ fund|quadball\ credit\ benefit\ support|quadball\ credit\ benefits\ support|additional\ quadball\ credit\ benefit|additional\ quadball\ credit\ benefits|extra\ quadball\ credit\ benefit|extra\ quadball\ credit\ benefits|quadball\ credit\ benefit\ \$400|quadball\ credit\ benefits\ \$400|quadball\ credit\ benefit\ \$600|quadball\ credit\ benefits\ \$600|quadball\ credit\ benefit\ \$800|quadball\ credit\ benefits\ \$800|quadball\ credit\ benefit\ \$900|quadball\ credit\ benefits\ \$900|quadball\ credit\ benefit\ of\ \$900|quadball\ credit\ benefits\ of\ \$900|quadball\ credit\ benefit\ worth\ \$900|quadball\ credit\ benefits\ worth\ \$900|quadball\ credit\ benefit\ up\ to\ \$900|quadball\ credit\ benefits\ up\ to\ \$900|quadball\ credit\ benefit\ for\ moms|quadball\ credit\ benefits\ for\ moms|quadball\ credit\ benefit\ for\ mothers|quadball\ credit\ benefits\ for\ mothers|quadball\ credit\ benefit\ for\ kids|quadball\ credit\ benefits\ for\ kids|quadball\ credit\ benefit\ for\ children|quadball\ credit\ benefits\ for\ children|quadball\ credit\ benefit\ for\ seniors|quadball\ credit\ benefits\ for\ seniors|quadball\ credit\ benefit\ for\ retirees|quadball\ credit\ benefits\ for\ retirees|quadball\ credit\ benefit\ for\ veterans|quadball\ credit\ benefits\ for\ veterans|quadball\ credit\ benefit\ for\ spouses|quadball\ credit\ benefits\ for\ spouses|quadball\ credit\ benefit\ for\ partners|quadball\ credit\ benefits\ for\ partners|quadball\ credit\ benefit\ for\ families|quadball\ credit\ benefits\ for\ families|quadball\ credit\ benefit\ for\ dependents|quadball\ credit\ benefits\ for\ dependents|quadball\ credit\ benefit\ card|quadball\ credit\ benefits\ card|quadball\ credit\ benefit\ pass|quadball\ credit\ benefits\ pass|quadball\ credit\ benefit\ access|quadball\ credit\ benefits\ access|quadball\ credit\ benefit\ entry|quadball\ credit\ benefits\ entry|quadball\ credit\ benefit\ \$1000|quadball\ credit\ benefits\ \$1000|quadball\ credit\ benefit\ worth\ \$1000|quadball\ credit\ benefits\ worth\ \$1000|quadball\ credit\ benefit\ up\ to\ \$1000|quadball\ credit\ benefits\ up\ to\ \$1000|quadball\ credit\ benefit\ \$125|quadball\ credit\ benefits\ \$125|quadball\ credit\ benefit\ \$175|quadball\ credit\ benefits\ \$175|quadball\ credit\ benefit\ for\ grandparents|quadball\ credit\ benefits\ for\ grandparents|quadball\ credit\ benefit\ for\ toddlers|quadball\ credit\ benefits\ for\ toddlers|quadball\ credit\ benefit\ for\ infants|quadball\ credit\ benefits\ for\ infants|quadball\ credit\ benefit\ for\ babies|quadball\ credit\ benefits\ for\ babies|quadball\ credit\ benefit\ for\ teens|quadball\ credit\ benefits\ for\ teens|quadball\ credit\ benefit\ for\ teenagers|quadball\ credit\ benefits\ for\ teenagers|quadball\ credit\ benefit\ for\ adults|quadball\ credit\ benefits\ for\ adults|quadball\ credit\ benefit\ for\ women|quadball\ credit\ benefits\ for\ women|quadball\ credit\ benefit\ for\ men|quadball\ credit\ benefits\ for\ men|quadball\ credit\ benefit\ for\ girls|quadball\ credit\ benefits\ for\ girls|quadball\ credit\ benefit\ for\ boys|quadball\ credit\ benefits\ for\ boys|quadball\ credit\ benefit\ ticket|quadball\ credit\ benefits\ ticket|quadball\ credit\ benefits\ voucher|quadball\ credit\ benefit\ membership|quadball\ credit\ benefits\ membership|quadball\ credit\ benefit\ subscription|quadball\ credit\ benefits\ subscription|quadball\ credit\ benefit\ \$1500|quadball\ credit\ benefits\ \$1500|quadball\ credit\ benefit\ worth\ \$1500|quadball\ credit\ benefits\ worth\ \$1500|quadball\ credit\ benefit\ up\ to\ \$1500|quadball\ credit\ benefits\ up\ to\ \$1500|quadball\ credit\ benefit\ \$225|quadball\ credit\ benefits\ \$225|quadball\ credit\ benefit\ \$275|quadball\ credit\ benefits\ \$275|quadball\ credit\ benefit\ is\ included|quadball\ credit\ benefits\ are\ included|quadball\ credit\ benefit\ is\ provided|quadball\ credit\ benefits\ are\ provided|quadball\ credit\ benefit\ \-\ included|quadball\ credit\ benefits\ \-\ included|quadball\ credit\ benefit\ \-\ provided|quadball\ credit\ benefits\ \-\ provided|a\ monthly\ quadball\ credit\ benefit|a\ monthly\ quadball\ credit\ benefits|the\ monthly\ quadball\ credit\ benefit|quadball\ credit\ benefit\ per\ month|quadball\ credit\ benefits\ per\ month|quadball\ credit\ benefit\ per\ year|quadball\ credit\ benefits\ per\ year|quadball\ credit\ benefit\ \(worth\ \$100\)|quadball\ credit\ benefits\ \(worth\ \$100\)|quadball\ credit\ benefit\ \&\ more|quadball\ credit\ benefits\ \&\ more|quadball\ credit\ benefit\ from\ day\ one|quadball\ credit\ benefits\ from\ day\ one|quadball\ credit\ benefit\ for\ every\ employee|quadball\ credit\ benefits\ for\ every\ employee|quadball\ credit\ benefit\ for\ each\ employee|quadball\ credit\ benefits\ for\ each\ employee|quadball\ credit\ benefit\ for\ every\ worker|quadball\ credit\ benefits\ for\ every\ worker|quadball\ credit\ benefit\ for\ each\ worker|quadball\ credit\ benefits\ for\ each\ worker|quadball\ credit\ benefit\ for\ employee|quadball\ credit\ benefits\ for\ employee|quadball\ credit\ benefit\ for\ worker|quadball\ credit\ benefits\ for\ worker|quadball\ credit\ benefit\ for\ all\ the\ staff|quadball\ credit\ benefits\ for\ all\ the\ staff|quadball\ credit\ benefit\ for\ all\ the\ employees|quadball\ credit\ benefits\ for\ all\ the\ employees|quadball\ credit\ benefit\ perks|quadball\ credit\ benefits\ perks|quadball\ credit\ benefit\ weekly|quadball\ credit\ benefits\ weekly|quadball\ credit\ benefit\ \$700|quadball\ credit\ benefits\ \$700|quadball\ credit\ benefit\ \$500|quadball\ credit\ benefits\ \$500|quadball\ credit\ benefit\ worth\ \$950|quadball\ credit\ benefits\ worth\ \$950|quadball\ credit\ benefit\ worth\ \$700|quadball\ credit\ benefits\ worth\ \$700|quadball\ credit\ benefit\ up\ to\ \$700|quadball\ credit\ benefits\ up\ to\ \$700|quadball\ credit\ benefit\ for\ sons|quadball\ credit\ benefits\ for\ sons|quadball\ credit\ benefit\ for\ daughters|quadball\ credit\ benefits\ for\ daughters|quadball\ credit\ benefit\ for\ siblings|quadball\ credit\ benefits\ for\ siblings|quadball\ credit\ benefit\ for\ brothers|quadball\ credit\ benefits\ for\ brothers|quadball\ credit\ benefit\ for\ sisters|quadball\ credit\ benefits\ for\ sisters|quadball\ credit\ benefit\ for\ husbands|quadball\ credit\ benefits\ for\ husbands|quadball\ credit\ benefit\ for\ wives|quadball\ credit\ benefits\ for\ wives|quadball\ credit\ benefit\ for\ grandchildren|quadball\ credit\ benefits\ for\ grandchildren|quadball\ credit\ benefit\ for\ nieces|quadball\ credit\ benefits\ for\ nieces|quadball\ credit\ benefit\ for\ nephews|quadball\ credit\ benefits\ for\ nephews|quadball\ credit\ benefit\ for\ uncles|quadball\ credit\ benefits\ for\ uncles|quadball\ credit\ benefit\ for\ aunts|quadball\ credit\ benefits\ for\ aunts|quadball\ credit\ benefit\ for\ cousins|quadball\ credit\ benefits\ for\ cousins|quadball\ credit\ benefit\ wallet|quadball\ credit\ benefits\ wallet|quadball\ credit\ benefit\ gift|quadball\ credit\ benefits\ gift|quadball\ credit\ benefit\ coupon|quadball\ credit\ benefits\ coupon|quadball\ credit\ benefit\ deal|quadball\ credit\ benefits\ deal|quadball\ credit\ benefit\ credit\ card|quadball\ credit\ benefits\ credit\ card|quadball\ credit\ benefit\ gift\ card|quadball\ credit\ benefits\ gift\ card|quadball\ credit\ benefit\ \$2000|quadball\ credit\ benefits\ \$2000|quadball\ credit\ benefit\ worth\ \$2000|quadball\ credit\ benefits\ worth\ \$2000|quadball\ credit\ benefit\ up\ to\ \$2000|quadball\ credit\ benefits\ up\ to\ \$2000|quadball\ credit\ benefit\ \$325|quadball\ credit\ benefits\ \$325|quadball\ credit\ benefit\ \$375|quadball\ credit\ benefits\ \$375|quadball\ credit\ benefit…|quadball\ credit\ benefits…|quadball\ credit\ benefit\ …|quadball\ credit\ benefits\ …|quadball\ credit\ benefit\-|quadball\ credit\ benefits\-|quadball\ credit\ benefit\ \-|quadball\ credit\ benefits\ \-|quadball\ credit\ benefit–|quadball\ credit\ benefits–|quadball\ credit\ benefit—|quadball\ credit\ benefits—|quadball\ credit\ benefit\ wallet\ for\ employees|quadball\ credit\ benefits\ wallet\ for\ employees|quadball\ credit\ benefit\ wallet\ for\ staff|quadball\ credit\ benefits\ wallet\ for\ staff|quadball\ credit\ benefit\ for\ in\-laws|quadball\ credit\ benefits\ for\ in\-laws|quadball\ credit\ benefit\ for\ stepchildren|quadball\ credit\ benefits\ for\ stepchildren|quadball\ credit\ benefit\ for\ stepkids|quadball\ credit\ benefits\ for\ stepkids|quadball\ credit\ benefit\ for\ foster\ children|quadball\ credit\ benefits\ for\ foster\ children|quadball\ credit\ benefit\ for\ adopted\ children|quadball\ credit\ benefits\ for\ adopted\ children|quadball\ credit\ benefit\ for\ godchildren|quadball\ credit\ benefits\ for\ godchildren|quadball\ credit\ benefit\ for\ grandsons|quadball\ credit\ benefits\ for\ grandsons|quadball\ credit\ benefit\ for\ granddaughters|quadball\ credit\ benefits\ for\ granddaughters|quadball\ credit\ benefit\ for\ great\-grandchildren|quadball\ credit\ benefits\ for\ great\-grandchildren|quadball\ credit\ benefit\ for\ parents\-in\-law|quadball\ credit\ benefits\ for\ parents\-in\-law|quadball\ credit\ benefit\ for\ mothers\-in\-law|quadball\ credit\ benefits\ for\ mothers\-in\-law|quadball\ credit\ benefit\ for\ fathers\-in\-law|quadball\ credit\ benefits\ for\ fathers\-in\-law|quadball\ credit\ benefit\ for\ sisters\-in\-law|quadball\ credit\ benefits\ for\ sisters\-in\-law|quadball\ credit\ benefit\ for\ brothers\-in\-law|quadball\ credit\ benefits\ for\ brothers\-in\-law|quadball\ credit\ benefit\ check|quadball\ credit\ benefits\ check|quadball\ credit\ benefit\ payout|quadball\ credit\ benefits\ payout|quadball\ credit\ benefit\ app|quadball\ credit\ benefits\ app|quadball\ credit\ benefit\ portal|quadball\ credit\ benefits\ portal|quadball\ credit\ benefit\ account|quadball\ credit\ benefits\ account|quadball\ credit\ benefit\ balance|quadball\ credit\ benefits\ balance|quadball\ credit\ benefit\ \$2500|quadball\ credit\ benefits\ \$2500|quadball\ credit\ benefit\ worth\ \$2500|quadball\ credit\ benefits\ worth\ \$2500|quadball\ credit\ benefit\ up\ to\ \$2500|quadball\ credit\ benefits\ up\ to\ \$2500|quadball\ credit\ benefit\ \$100|quadball\ credit\ benefits\ \$100|quadball\ credit\ benefit\ \$425|quadball\ credit\ benefits\ \$425|quadball\ credit\ benefit\ \$475|quadball\ credit\ benefits\ \$475|quadball\ credit\ benefit\ each\ month|quadball\ credit\ benefits\ each\ month|quadball\ credit\ benefit\ every\ month|quadball\ credit\ benefits\ every\ month|quadball\ credit\ benefit\ each\ year|quadball\ credit\ benefits\ each\ year|quadball\ credit\ benefit\ every\ year|quadball\ credit\ benefits\ every\ year|quadball\ credit\ benefit\ each\ week|quadball\ credit\ benefits\ each\ week|quadball\ credit\ benefit\ every\ week|quadball\ credit\ benefits\ every\ week|quadball\ credit\ benefit\ each\ day|quadball\ credit\ benefits\ each\ day|quadball\ credit\ benefit\ every\ day|quadball\ credit\ benefits\ every\ day|quadball\ credit\ benefit\ per\ week|quadball\ credit\ benefits\ per\ week|quadball\ credit\ benefit\ per\ day|quadball\ credit\ benefits\ per\ day|quadball\ credit\ benefit;|quadball\ credit\ benefits;|quadball\ credit\ benefit,|quadball\ credit\ benefits,|quadball\ credit\ benefit\ check\ for\ employees|quadball\ credit\ benefits\ check\ for\ employees|quadball\ credit\ benefit\ account\ for\ staff|quadball\ credit\ benefits\ account\ for\ staff|free\ quadball\ credit\ benefits\ for\ all\ staff|free\ quadball\ credit\ benefit\ for\ all\ employees|free\ quadball\ credit\ benefits\ for\ all\ employees|free\ quadball\ credit\ benefits\ for\ team|free\ quadball\ credit\ benefit\ for\ volunteers|free\ quadball\ credit\ benefits\ for\ volunteers|free\ quadball\ credit\ benefit\ for\ workers|free\ quadball\ credit\ benefits\ for\ workers|free\ quadball\ credit\ benefit\ for\ everyone|free\ quadball\ credit\ benefits\ for\ everyone|free\ quadball\ credit\ benefit\ for\ team\ members|free\ quadball\ credit\ benefits\ for\ team\ members|free\ quadball\ credit\ benefit\ for\ colleagues|free\ quadball\ credit\ benefits\ for\ colleagues|includes\ quadball\ credit\ benefit\ for\ staff|includes\ quadball\ credit\ benefits\ for\ staff|includes\ quadball\ credit\ benefit\ for\ employees|includes\ quadball\ credit\ benefits\ for\ employees|includes\ quadball\ credit\ benefit\ for\ all\ staff|includes\ quadball\ credit\ benefits\ for\ all\ staff|includes\ quadball\ credit\ benefit\ for\ all\ employees|includes\ quadball\ credit\ benefits\ for\ all\ employees|includes\ quadball\ credit\ benefit\ for\ team|includes\ quadball\ credit\ benefits\ for\ team|includes\ quadball\ credit\ benefit\ for\ volunteers|includes\ quadball\ credit\ benefits\ for\ volunteers|includes\ quadball\ credit\ benefit\ for\ workers|includes\ quadball\ credit\ benefits\ for\ workers|includes\ quadball\ credit\ benefit\ for\ everyone|includes\ quadball\ credit\ benefits\ for\ everyone|includes\ quadball\ credit\ benefit\ for\ team\ members|includes\ quadball\ credit\ benefits\ for\ team\ members|includes\ quadball\ credit\ benefit\ for\ colleagues|includes\ quadball\ credit\ benefits\ for\ colleagues|with\ quadball\ credit\ benefit\ for\ staff|with\ quadball\ credit\ benefits\ for\ staff|with\ quadball\ credit\ benefit\ for\ employees|with\ quadball\ credit\ benefits\ for\ employees|with\ quadball\ credit\ benefit\ for\ all\ staff|with\ quadball\ credit\ benefits\ for\ all\ staff|with\ quadball\ credit\ benefit\ for\ all\ employees|with\ quadball\ credit\ benefits\ for\ all\ employees|with\ quadball\ credit\ benefit\ for\ team|with\ quadball\ credit\ benefits\ for\ team|with\ quadball\ credit\ benefit\ for\ volunteers|with\ quadball\ credit\ benefits\ for\ volunteers|with\ quadball\ credit\ benefit\ for\ workers|with\ quadball\ credit\ benefits\ for\ workers|with\ quadball\ credit\ benefit\ for\ everyone|with\ quadball\ credit\ benefits\ for\ everyone|with\ quadball\ credit\ benefit\ for\ team\ members|with\ quadball\ credit\ benefits\ for\ team\ members|with\ quadball\ credit\ benefit\ for\ colleagues|with\ quadball\ credit\ benefits\ for\ colleagues|our\ quadball\ credit\ benefits\ for\ employees|our\ quadball\ credit\ benefit\ for\ all\ staff|our\ quadball\ credit\ benefits\ for\ all\ staff|our\ quadball\ credit\ benefit\ for\ all\ employees|our\ quadball\ credit\ benefits\ for\ all\ employees|our\ quadball\ credit\ benefits\ for\ team|our\ quadball\ credit\ benefit\ for\ volunteers|our\ quadball\ credit\ benefits\ for\ volunteers|our\ quadball\ credit\ benefit\ for\ workers|our\ quadball\ credit\ benefits\ for\ workers|our\ quadball\ credit\ benefit\ for\ everyone|our\ quadball\ credit\ benefits\ for\ everyone|our\ quadball\ credit\ benefit\ for\ team\ members|our\ quadball\ credit\ benefits\ for\ team\ members|our\ quadball\ credit\ benefit\ for\ colleagues|our\ quadball\ credit\ benefits\ for\ colleagues|your\ quadball\ credit\ benefits\ for\ staff|your\ quadball\ credit\ benefit\ for\ employees|your\ quadball\ credit\ benefits\ for\ employees|your\ quadball\ credit\ benefit\ for\ all\ staff|your\ quadball\ credit\ benefits\ for\ all\ staff|your\ quadball\ credit\ benefit\ for\ all\ employees|your\ quadball\ credit\ benefits\ for\ all\ employees|your\ quadball\ credit\ benefit\ for\ team|your\ quadball\ credit\ benefits\ for\ team|your\ quadball\ credit\ benefit\ for\ volunteers|your\ quadball\ credit\ benefits\ for\ volunteers|your\ quadball\ credit\ benefit\ for\ workers|your\ quadball\ credit\ benefits\ for\ workers|your\ quadball\ credit\ benefit\ for\ everyone|your\ quadball\ credit\ benefits\ for\ everyone|your\ quadball\ credit\ benefit\ for\ team\ members|your\ quadball\ credit\ benefits\ for\ team\ members|your\ quadball\ credit\ benefit\ for\ colleagues|your\ quadball\ credit\ benefits\ for\ colleagues|quadball\ credit\ benefit\ for\ widows|quadball\ credit\ benefits\ for\ widows|quadball\ credit\ benefit\ for\ widowers|quadball\ credit\ benefits\ for\ widowers|quadball\ credit\ benefit\ for\ orphans|quadball\ credit\ benefits\ for\ orphans|quadball\ credit\ benefit\ for\ foster\ parents|quadball\ credit\ benefits\ for\ foster\ parents|quadball\ credit\ benefit\ for\ single\ parents|quadball\ credit\ benefits\ for\ single\ parents|quadball\ credit\ benefit\ for\ new\ parents|quadball\ credit\ benefits\ for\ new\ parents|quadball\ credit\ benefit\ for\ expecting\ mothers|quadball\ credit\ benefits\ for\ expecting\ mothers|quadball\ credit\ benefit\ for\ pregnant\ women|quadball\ credit\ benefits\ for\ pregnant\ women|quadball\ credit\ benefit\ helpline|quadball\ credit\ benefits\ helpline|quadball\ credit\ benefit\ hotline|quadball\ credit\ benefits\ hotline|quadball\ credit\ benefit\ center|quadball\ credit\ benefits\ center|quadball\ credit\ benefit\ centre|quadball\ credit\ benefits\ centre|quadball\ credit\ benefit\ office|quadball\ credit\ benefits\ office|quadball\ credit\ benefit\ desk|quadball\ credit\ benefits\ desk|quadball\ credit\ benefit\ line|quadball\ credit\ benefits\ line|quadball\ credit\ benefit\ \$3000|quadball\ credit\ benefits\ \$3000|quadball\ credit\ benefit\ worth\ \$3000|quadball\ credit\ benefits\ worth\ \$3000|quadball\ credit\ benefit\ up\ to\ \$3000|quadball\ credit\ benefits\ up\ to\ \$3000|quadball\ credit\ benefit\ \$525|quadball\ credit\ benefits\ \$525|quadball\ credit\ benefit\ \$575|quadball\ credit\ benefits\ \$575|quadball\ credit\ benefit\ twice\ a\ month|quadball\ credit\ benefits\ twice\ a\ month|quadball\ credit\ benefit\ twice\ a\ year|quadball\ credit\ benefits\ twice\ a\ year|quadball\ credit\ benefit\ once\ a\ month|quadball\ credit\ benefits\ once\ a\ month|quadball\ credit\ benefit\ once\ a\ year|quadball\ credit\ benefits\ once\ a\ year|quadball\ credit\ benefit\.\.|quadball\ credit\ benefits\.\.|free\ quadball\-credit\ benefit|free\ quadball\-credit\ benefits|includes\ quadball\-credit\ benefit|includes\ quadball\-credit\ benefits|with\ quadball\-credit\ benefit|with\ quadball\-credit\ benefits|our\ quadball\-credit\ benefit|our\ quadball\-credit\ benefits|your\ quadball\-credit\ benefit|your\ quadball\-credit\ benefits|a\ quadball\-credit\ benefits|the\ quadball\-credit\ benefit|monthly\ quadball\-credit\ benefit|monthly\ quadball\-credit\ benefits|annual\ quadball\-credit\ benefit|annual\ quadball\-credit\ benefits|generous\ quadball\-credit\ benefit|generous\ quadball\-credit\ benefits|paid\ quadball\-credit\ benefit|paid\ quadball\-credit\ benefits|quadball\-credit\ benefits\ for\ employees|quadball\-credit\ benefits\ for\ all\ staff|quadball\-credit\ benefits\ for\ all\ employees|quadball\-credit\ benefits\ for\ team|quadball\-credit\ benefit\ for\ volunteers|quadball\-credit\ benefits\ for\ volunteers|quadball\-credit\ benefit\ for\ workers|quadball\-credit\ benefits\ for\ workers|quadball\-credit\ benefit\ for\ everyone|quadball\-credit\ benefits\ for\ everyone|quadball\-credit\ benefit\ for\ team\ members|quadball\-credit\ benefits\ for\ team\ members|quadball\-credit\ benefit\ for\ colleagues|quadball\-credit\ benefits\ for\ colleagues|quadball\-credit\ benefit\ for\ contractors|quadball\-credit\ benefits\ for\ contractors|quadball\-credit\ benefit\ for\ interns|quadball\-credit\ benefits\ for\ interns|quadball\-credit\ benefit\ package|quadball\-credit\ benefits\ package|quadball\-credit\ benefit\ scheme|quadball\-credit\ benefits\ scheme|quadball\-credit\ benefit\ policy|quadball\-credit\ benefits\ policy|quadball\-credit\ benefit\ perk|quadball\-credit\ benefits\ perk|quadball\-credit\ benefit\ options|quadball\-credit\ benefits\ options|quadball\ credit\ benefit\ \$3500|quadball\ credit\ benefits\ \$3500|quadball\ credit\ benefit\ worth\ \$3500|quadball\ credit\ benefits\ worth\ \$3500|quadball\ credit\ benefit\ up\ to\ \$3500|quadball\ credit\ benefits\ up\ to\ \$3500|quadball\ credit\ benefit\ \$625|quadball\ credit\ benefits\ \$625|quadball\ credit\ benefit\ \$675|quadball\ credit\ benefits\ \$675|quadball\ credit\ benefit\ for\ stepparents|quadball\ credit\ benefits\ for\ stepparents|quadball\ credit\ benefit\ for\ stepmothers|quadball\ credit\ benefits\ for\ stepmothers|quadball\ credit\ benefit\ for\ stepfathers|quadball\ credit\ benefits\ for\ stepfathers|quadball\ credit\ benefit\ for\ godparents|quadball\ credit\ benefits\ for\ godparents|quadball\ credit\ benefit\ for\ godmothers|quadball\ credit\ benefits\ for\ godmothers|quadball\ credit\ benefit\ for\ godfathers|quadball\ credit\ benefits\ for\ godfathers|quadball\ credit\ benefit\ for\ boyfriends|quadball\ credit\ benefits\ for\ boyfriends|quadball\ credit\ benefit\ for\ girlfriends|quadball\ credit\ benefits\ for\ girlfriends|quadball\ credit\ benefit\ marketplace|quadball\ credit\ benefits\ marketplace|quadball\ credit\ benefit\ store|quadball\ credit\ benefits\ store|quadball\ credit\ benefit\ shop|quadball\ credit\ benefits\ shop|quadball\ credit\ benefit\ catalog|quadball\ credit\ benefits\ catalog|quadball\ credit\ benefit\ catalogue|quadball\ credit\ benefits\ catalogue|quadball\ credit\ benefit\ directory|quadball\ credit\ benefits\ directory|quadball\ credit\ benefit\ guide|quadball\ credit\ benefits\ guide|quadball\ credit\ benefit\ handbook|quadball\ credit\ benefits\ handbook|quadball\ credit\ benefit\ every\ other\ month|quadball\ credit\ benefits\ every\ other\ month|quadball\ credit\ benefit\ every\ other\ year|quadball\ credit\ benefits\ every\ other\ year|quadball\ credit\ benefit\ every\ other\ week|quadball\ credit\ benefits\ every\ other\ week|quadball\ credit\ benefit\ twice\ weekly|quadball\ credit\ benefits\ twice\ weekly|quadball\ credit\ benefit\ twice\ monthly|quadball\ credit\ benefits\ twice\ monthly|quadball\ credit\ benefit\ twice\ yearly|quadball\ credit\ benefits\ twice\ yearly|quadball\ credit\ benefit\ once\ weekly|quadball\ credit\ benefits\ once\ weekly|quadball\ credit\ benefits\.\.\.|"quadball\ credit\ benefit"|"quadball\ credit\ benefits"|'quadball\ credit\ benefit'|'quadball\ credit\ benefits'|“quadball\ credit\ benefit”|“quadball\ credit\ benefits”|‘quadball\ credit\ benefit’|‘quadball\ credit\ benefits’|\[quadball\ credit\ benefit\]|\[quadball\ credit\ benefits\]|\{quadball\ credit\ benefit\}|\{quadball\ credit\ benefits\}|«quadball\ credit\ benefit»|«quadball\ credit\ benefits»|\(quadball\ credit\ benefit|\(quadball\ credit\ benefits|\[quadball\ credit\ benefit|\[quadball\ credit\ benefits|quadball​\ credit\ benefit|quadball​\ credit\ benefits|quadball\ credit\ bene​fit|quadball\ credit\ bene​fits|quadball‌\ credit\ benefit|quadball‌\ credit\ benefits|quadball\ credit\ bene‌fit|quadball\ credit\ bene‌fits|quadball‍\ credit\ benefit|quadball‍\ credit\ benefits|quadball\ credit\ bene‍fit|quadball\ credit\ bene‍fits|quadball­\ credit\ benefit|quadball­\ credit\ benefits|quadball\ credit\ bene­fit|quadball\ credit\ bene­fits|quadball⁠\ credit\ benefit|quadball⁠\ credit\ benefits|quadball\ credit\ bene⁠fit|quadball\ credit\ bene⁠fits|quadball﻿\ credit\ benefit|quadball﻿\ credit\ benefits|quadball\ credit\ bene﻿fit|quadball\ credit\ bene﻿fits|quadball\ credit\ benefit\ \&\ perks|quadball\ credit\ benefits\ \&\ perks|quadball\ credit\ benefit\ \+\ perks|quadball\ credit\ benefits\ \+\ perks|quadball\ credit\ benefit\ \&\ benefits|quadball\ credit\ benefits\ \&\ benefits|quadball\ credit\ benefit\ \+\ benefits|quadball\ credit\ benefits\ \+\ benefits|quadball\ credit\ benefit\ \&\ extras|quadball\ credit\ benefits\ \&\ extras|quadball\ credit\ benefit\ \+\ extras|quadball\ credit\ benefits\ \+\ extras|plus\ quadball\ credit\ benefit|plus\ quadball\ credit\ benefits|plus\ quadball\ credit\ benefit\ program|plus\ quadball\ credit\ benefits\ program|also\ quadball\ credit\ benefit|also\ quadball\ credit\ benefits|also\ quadball\ credit\ benefit\ program|also\ quadball\ credit\ benefits\ program|our\ quadball\ credit\ benefit\ scheme|our\ quadball\ credit\ benefits\ scheme|our\ quadball\ credit\ benefit\ perk|our\ quadball\ credit\ benefits\ perk|your\ quadball\ credit\ benefits\ program|your\ quadball\ credit\ benefits\ plan|your\ quadball\ credit\ benefit\ package|your\ quadball\ credit\ benefits\ package|your\ quadball\ credit\ benefit\ scheme|your\ quadball\ credit\ benefits\ scheme|your\ quadball\ credit\ benefit\ perk|your\ quadball\ credit\ benefits\ perk|the\ quadball\ credit\ benefits\ program|the\ quadball\ credit\ benefits\ scheme|the\ quadball\ credit\ benefits\ perk|a\ quadball\ credit\ benefits\ scheme|a\ quadball\ credit\ benefits\ perk|free\ quadball\ credit\ benefit\ package|free\ quadball\ credit\ benefits\ package|free\ quadball\ credit\ benefit\ scheme|free\ quadball\ credit\ benefits\ scheme|free\ quadball\ credit\ benefit\ perk|free\ quadball\ credit\ benefits\ perk|staff\ quadball\ credit\ benefits\ program|staff\ quadball\ credit\ benefit\ plan|staff\ quadball\ credit\ benefits\ plan|staff\ quadball\ credit\ benefit\ package|staff\ quadball\ credit\ benefits\ package|staff\ quadball\ credit\ benefit\ scheme|staff\ quadball\ credit\ benefits\ scheme|staff\ quadball\ credit\ benefit\ perk|staff\ quadball\ credit\ benefits\ perk|employee\ quadball\ credit\ benefits\ plan|employee\ quadball\ credit\ benefit\ package|employee\ quadball\ credit\ benefits\ package|employee\ quadball\ credit\ benefit\ scheme|employee\ quadball\ credit\ benefits\ scheme|employee\ quadball\ credit\ benefit\ perk|employee\ quadball\ credit\ benefits\ perk|monthly\ quadball\ credit\ benefit\ scheme|monthly\ quadball\ credit\ benefits\ scheme|monthly\ quadball\ credit\ benefit\ perk|monthly\ quadball\ credit\ benefits\ perk|annual\ quadball\ credit\ benefits\ program|annual\ quadball\ credit\ benefits\ plan|annual\ quadball\ credit\ benefits\ package|annual\ quadball\ credit\ benefit\ scheme|annual\ quadball\ credit\ benefits\ scheme|annual\ quadball\ credit\ benefit\ perk|annual\ quadball\ credit\ benefits\ perk|generous\ quadball\ credit\ benefits\ plan|generous\ quadball\ credit\ benefits\ package|generous\ quadball\ credit\ benefit\ scheme|generous\ quadball\ credit\ benefits\ scheme|generous\ quadball\ credit\ benefit\ perk|generous\ quadball\ credit\ benefits\ perk|paid\ quadball\ credit\ benefit\ program|paid\ quadball\ credit\ benefits\ program|paid\ quadball\ credit\ benefit\ plan|paid\ quadball\ credit\ benefits\ plan|paid\ quadball\ credit\ benefit\ package|paid\ quadball\ credit\ benefits\ package|paid\ quadball\ credit\ benefit\ scheme|paid\ quadball\ credit\ benefits\ scheme|paid\ quadball\ credit\ benefit\ perk|paid\ quadball\ credit\ benefits\ perk|includes\ quadball\ credit\ benefits\ program|includes\ quadball\ credit\ benefit\ plan|includes\ quadball\ credit\ benefits\ plan|includes\ quadball\ credit\ benefit\ package|includes\ quadball\ credit\ benefits\ package|includes\ quadball\ credit\ benefit\ scheme|includes\ quadball\ credit\ benefits\ scheme|includes\ quadball\ credit\ benefit\ perk|includes\ quadball\ credit\ benefits\ perk|with\ quadball\ credit\ benefit\ program|with\ quadball\ credit\ benefits\ program|with\ quadball\ credit\ benefit\ plan|with\ quadball\ credit\ benefits\ plan|with\ quadball\ credit\ benefit\ package|with\ quadball\ credit\ benefits\ package|with\ quadball\ credit\ benefit\ scheme|with\ quadball\ credit\ benefits\ scheme|with\ quadball\ credit\ benefit\ perk|with\ quadball\ credit\ benefits\ perk|quadball\ credit\ benefit\ for\ fiances|quadball\ credit\ benefits\ for\ fiances|quadball\ credit\ benefit\ for\ fiancees|quadball\ credit\ benefits\ for\ fiancees|quadball\ credit\ benefit\ for\ roommates|quadball\ credit\ benefits\ for\ roommates|quadball\ credit\ benefit\ for\ housemates|quadball\ credit\ benefits\ for\ housemates|quadball\ credit\ benefit\ for\ neighbors|quadball\ credit\ benefits\ for\ neighbors|quadball\ credit\ benefit\ for\ neighbours|quadball\ credit\ benefits\ for\ neighbours|quadball\ credit\ benefit\ for\ guests|quadball\ credit\ benefits\ for\ guests|quadball\ credit\ benefit\ for\ visitors|quadball\ credit\ benefits\ for\ visitors|quadball\ credit\ benefit\ lounge|quadball\ credit\ benefits\ lounge|quadball\ credit\ benefit\ room|quadball\ credit\ benefits\ room|quadball\ credit\ benefit\ space|quadball\ credit\ benefits\ space|quadball\ credit\ benefit\ area|quadball\ credit\ benefits\ area|quadball\ credit\ benefit\ zone|quadball\ credit\ benefits\ zone|quadball\ credit\ benefit\ corner|quadball\ credit\ benefits\ corner|quadball\ credit\ benefit\ hub|quadball\ credit\ benefits\ hub|quadball\ credit\ benefit\ club|quadball\ credit\ benefits\ club|quadball\ credit\ benefit\ \$4000|quadball\ credit\ benefits\ \$4000|quadball\ credit\ benefit\ worth\ \$4000|quadball\ credit\ benefits\ worth\ \$4000|quadball\ credit\ benefit\ up\ to\ \$4000|quadball\ credit\ benefits\ up\ to\ \$4000|quadball\ credit\ benefit\ \$725|quadball\ credit\ benefits\ \$725|quadball\ credit\ benefit\ \$775|quadball\ credit\ benefits\ \$775|quadball\ credit\ benefit\ every\ fortnight|quadball\ credit\ benefits\ every\ fortnight|quadball\ credit\ benefit\ fortnightly|quadball\ credit\ benefits\ fortnightly|quadball\ credit\ benefit\ biweekly|quadball\ credit\ benefits\ biweekly|quadball\ credit\ benefit\ every\ two\ weeks|quadball\ credit\ benefits\ every\ two\ weeks|quadball\ credit\ benefit\ every\ two\ months|quadball\ credit\ benefits\ every\ two\ months|quadball\ credit\ benefit\~|quadball\ credit\ benefits\~|quadball\ credit\ benefit\*|quadball\ credit\ benefits\*|quadball\ credit\ benefit\ for\ landlords|quadball\ credit\ benefits\ for\ landlords|quadball\ credit\ benefit\ for\ landladies|quadball\ credit\ benefits\ for\ landladies|quadball\ credit\ benefit\ for\ tenants|quadball\ credit\ benefits\ for\ tenants|quadball\ credit\ benefit\ for\ renters|quadball\ credit\ benefits\ for\ renters|quadball\ credit\ benefit\ for\ homeowners|quadball\ credit\ benefits\ for\ homeowners|quadball\ credit\ benefit\ for\ residents|quadball\ credit\ benefits\ for\ residents|quadball\ credit\ benefit\ for\ occupants|quadball\ credit\ benefits\ for\ occupants|quadball\ credit\ benefit\ for\ dwellers|quadball\ credit\ benefits\ for\ dwellers|quadball\ credit\ benefit\ for\ lodgers|quadball\ credit\ benefits\ for\ lodgers|quadball\ credit\ benefit\ for\ boarders|quadball\ credit\ benefits\ for\ boarders|quadball\ credit\ benefit\ arena|quadball\ credit\ benefits\ arena|quadball\ credit\ benefit\ stadium|quadball\ credit\ benefits\ stadium|quadball\ credit\ benefit\ venue|quadball\ credit\ benefits\ venue|quadball\ credit\ benefit\ campus|quadball\ credit\ benefits\ campus|quadball\ credit\ benefit\ facility|quadball\ credit\ benefits\ facility|quadball\ credit\ benefit\ complex|quadball\ credit\ benefits\ complex|quadball\ credit\ benefit\ pavilion|quadball\ credit\ benefits\ pavilion|quadball\ credit\ benefit\ terrace|quadball\ credit\ benefits\ terrace|quadball\ credit\ benefit\ balcony|quadball\ credit\ benefits\ balcony|quadball\ credit\ benefit\ deck|quadball\ credit\ benefits\ deck|quadball\ credit\ benefit\ patio|quadball\ credit\ benefits\ patio|quadball\ credit\ benefit\ \$4500|quadball\ credit\ benefits\ \$4500|quadball\ credit\ benefit\ worth\ \$4500|quadball\ credit\ benefits\ worth\ \$4500|quadball\ credit\ benefit\ up\ to\ \$4500|quadball\ credit\ benefits\ up\ to\ \$4500|quadball\ credit\ benefit\ \$825|quadball\ credit\ benefits\ \$825|quadball\ credit\ benefit\ \$875|quadball\ credit\ benefits\ \$875|quadball\ credit\ benefit\ each\ quarter|quadball\ credit\ benefits\ each\ quarter|quadball\ credit\ benefit\ per\ quarter|quadball\ credit\ benefits\ per\ quarter|quadball\ credit\ benefit\ every\ semester|quadball\ credit\ benefits\ every\ semester|quadball\ credit\ benefit\ each\ semester|quadball\ credit\ benefits\ each\ semester|quadball\ credit\ benefit\ per\ semester|quadball\ credit\ benefits\ per\ semester|quadball\ credit\ benefit\ every\ trimester|quadball\ credit\ benefits\ every\ trimester|quadball\ credit\ benefit\^|quadball\ credit\ benefits\^|quadball\ credit\ benefit\#|quadball\ credit\ benefits\#|quadball\ credit\ benefit@|quadball\ credit\ benefits@|•quadball\ credit\ benefit|•quadball\ credit\ benefits|\*\ quadball\ credit\ benefit|\*\ quadball\ credit\ benefits|>\ quadball\ credit\ benefit|>\ quadball\ credit\ benefits|—\ quadball\ credit\ benefit|—\ quadball\ credit\ benefits|–\ quadball\ credit\ benefit|–\ quadball\ credit\ benefits|enjoy\ quadball\ credit\ benefit|enjoy\ quadball\ credit\ benefits|enjoy\ quadball\ credit\ benefit\ program|enjoy\ quadball\ credit\ benefits\ program|get\ quadball\ credit\ benefit|get\ quadball\ credit\ benefits|get\ quadball\ credit\ benefit\ program|get\ quadball\ credit\ benefits\ program|receive\ quadball\ credit\ benefit|receive\ quadball\ credit\ benefits|receive\ quadball\ credit\ benefit\ program|receive\ quadball\ credit\ benefits\ program|offering\ quadball\ credit\ benefit|offering\ quadball\ credit\ benefits|offering\ quadball\ credit\ benefit\ program|offering\ quadball\ credit\ benefits\ program|providing\ quadball\ credit\ benefit|providing\ quadball\ credit\ benefits|providing\ quadball\ credit\ benefit\ program|providing\ quadball\ credit\ benefits\ program|featuring\ quadball\ credit\ benefit|featuring\ quadball\ credit\ benefits|featuring\ quadball\ credit\ benefit\ program|featuring\ quadball\ credit\ benefits\ program|quadball\ credit\ benefit\ \&\ rewards|quadball\ credit\ benefits\ \&\ rewards|quadball\ credit\ benefit\ \+\ rewards|quadball\ credit\ benefits\ \+\ rewards|quadball\ credit\ benefit\ \&\ savings|quadball\ credit\ benefits\ \&\ savings|quadball\ credit\ benefit\ \+\ savings|quadball\ credit\ benefits\ \+\ savings|quadball\ credit\ benefit\ \&\ discounts|quadball\ credit\ benefits\ \&\ discounts|quadball\ credit\ benefit\ \+\ discounts|quadball\ credit\ benefits\ \+\ discounts|‹quadball\ credit\ benefit›|‹quadball\ credit\ benefits›|„quadball\ credit\ benefit“|„quadball\ credit\ benefits“|〈quadball\ credit\ benefit〉|〈quadball\ credit\ benefits〉|​quadball\ credit\ benefit|​quadball\ credit\ benefits|quadball\ credit\ benefit​|quadball\ credit\ benefits​|⁠quadball\ credit\ benefit|⁠quadball\ credit\ benefits|quadball\ credit\ benefit⁠|quadball\ credit\ benefits⁠|﻿quadball\ credit\ benefit|﻿quadball\ credit\ benefits|quadball\ credit\ benefit﻿|quadball\ credit\ benefits﻿|great\ quadball\ credit\ benefit|great\ quadball\ credit\ benefits|great\ quadball\ credit\ benefit\ program|discounted\ quadball\ credit\ benefit|discounted\ quadball\ credit\ benefits|discounted\ quadball\ credit\ benefit\ program|employer\-paid\ quadball\ credit\ benefit|employer\-paid\ quadball\ credit\ benefits|employer\-paid\ quadball\ credit\ benefit\ program|company\-paid\ quadball\ credit\ benefit|company\-paid\ quadball\ credit\ benefits|company\-paid\ quadball\ credit\ benefit\ program|exclusive\ quadball\ credit\ benefit|exclusive\ quadball\ credit\ benefits|exclusive\ quadball\ credit\ benefit\ program|premium\ quadball\ credit\ benefit|premium\ quadball\ credit\ benefits|premium\ quadball\ credit\ benefit\ program|quadball\ credit\ benefit\ after\ probation|quadball\ credit\ benefits\ after\ probation|quadball\ credit\ benefit\ for\ part\-time\ employees|quadball\ credit\ benefits\ for\ part\-time\ employees|quadball\ credit\ benefit\ for\ full\-time\ employees|quadball\ credit\ benefits\ for\ full\-time\ employees|quadball\ credit\ benefit\?\?|quadball\ credit\ benefits\?\?|quadball\ credit\ benefits!\?|quadball\ credit\ benefit\ for\ customers|quadball\ credit\ benefits\ for\ customers|quadball\ credit\ benefit\ for\ clients|quadball\ credit\ benefits\ for\ clients|quadball\ credit\ benefits\ for\ members|quadball\ credit\ benefit\ for\ subscribers|quadball\ credit\ benefits\ for\ subscribers|quadball\ credit\ benefit\ for\ patrons|quadball\ credit\ benefits\ for\ patrons|quadball\ credit\ benefit\ for\ shoppers|quadball\ credit\ benefits\ for\ shoppers|quadball\ credit\ benefit\ for\ buyers|quadball\ credit\ benefits\ for\ buyers|quadball\ credit\ benefit\ for\ users|quadball\ credit\ benefits\ for\ users|quadball\ credit\ benefit\ studio|quadball\ credit\ benefits\ studio|quadball\ credit\ benefit\ gymnasium|quadball\ credit\ benefits\ gymnasium|quadball\ credit\ benefit\ courtyard|quadball\ credit\ benefits\ courtyard|quadball\ credit\ benefit\ garden|quadball\ credit\ benefits\ garden|quadball\ credit\ benefit\ rooftop|quadball\ credit\ benefits\ rooftop|quadball\ credit\ benefit\ clubhouse|quadball\ credit\ benefits\ clubhouse|quadball\ credit\ benefit\ lodge|quadball\ credit\ benefits\ lodge|quadball\ credit\ benefit\ resort|quadball\ credit\ benefits\ resort|quadball\ credit\ benefit\ \$5000|quadball\ credit\ benefits\ \$5000|quadball\ credit\ benefit\ worth\ \$5000|quadball\ credit\ benefits\ worth\ \$5000|quadball\ credit\ benefit\ up\ to\ \$5000|quadball\ credit\ benefits\ up\ to\ \$5000|quadball\ credit\ benefit\ \$925|quadball\ credit\ benefits\ \$925|quadball\ credit\ benefit\ \$975|quadball\ credit\ benefits\ \$975|quadball\ credit\ benefit\ per\ annum|quadball\ credit\ benefits\ per\ annum|quadball\ credit\ benefit\ each\ trimester|quadball\ credit\ benefits\ each\ trimester|quadball\ credit\ benefit\ per\ trimester|quadball\ credit\ benefits\ per\ trimester|quadball\ credit\ benefit\ every\ academic\ year|quadball\ credit\ benefits\ every\ academic\ year|quadball\ credit\ benefit\ each\ academic\ year|quadball\ credit\ benefits\ each\ academic\ year|claim\ quadball\ credit\ benefit|claim\ quadball\ credit\ benefits|redeem\ quadball\ credit\ benefit|redeem\ quadball\ credit\ benefits|unlock\ quadball\ credit\ benefit|unlock\ quadball\ credit\ benefits|access\ quadball\ credit\ benefit|access\ quadball\ credit\ benefits|explore\ quadball\ credit\ benefit|explore\ quadball\ credit\ benefits|discover\ quadball\ credit\ benefit|discover\ quadball\ credit\ benefits|quadball\ credit\ benefit\ \&\ bonuses|quadball\ credit\ benefits\ \&\ bonuses|quadball\ credit\ benefit\ \+\ bonuses|quadball\ credit\ benefits\ \+\ bonuses|quadball\ credit\ benefit\ \&\ offers|quadball\ credit\ benefits\ \&\ offers|quadball\ credit\ benefit\ \+\ offers|quadball\ credit\ benefits\ \+\ offers|quadball\ credit\ benefit\ \&\ deals|quadball\ credit\ benefits\ \&\ deals|quadball\ credit\ benefit\ \+\ deals|quadball\ credit\ benefits\ \+\ deals|《quadball\ credit\ benefit》|《quadball\ credit\ benefits》|「quadball\ credit\ benefit」|「quadball\ credit\ benefits」|【quadball\ credit\ benefit】|【quadball\ credit\ benefits】|quadball\ credit\ benefit%|quadball\ credit\ benefits%|amazing\ quadball\ credit\ benefit|amazing\ quadball\ credit\ benefits|amazing\ quadball\ credit\ benefit\ program|wonderful\ quadball\ credit\ benefit|wonderful\ quadball\ credit\ benefits|wonderful\ quadball\ credit\ benefit\ program|outstanding\ quadball\ credit\ benefit|outstanding\ quadball\ credit\ benefits|outstanding\ quadball\ credit\ benefit\ program|exceptional\ quadball\ credit\ benefit|exceptional\ quadball\ credit\ benefits|exceptional\ quadball\ credit\ benefit\ program|special\ quadball\ credit\ benefit|special\ quadball\ credit\ benefits|special\ quadball\ credit\ benefit\ program|unique\ quadball\ credit\ benefit|unique\ quadball\ credit\ benefits|unique\ quadball\ credit\ benefit\ program|\$200\ quadball\ credit\ benefit|\$200\ quadball\ credit\ benefits|\$500\ quadball\ credit\ benefit|\$500\ quadball\ credit\ benefits|quadball\ credit\ benefit\ up\ to\ \$500|quadball\ credit\ benefits\ up\ to\ \$500|quadball\ credit\ benefit\ on\ fridays|quadball\ credit\ benefits\ on\ fridays|quadball\ credit\ benefit\ on\ weekends|quadball\ credit\ benefits\ on\ weekends|quadball\ credit\ benefit\ every\ friday|quadball\ credit\ benefit\ each\ friday|quadball\ credit\ benefit\ for\ athletes|quadball\ credit\ benefits\ for\ athletes|quadball\ credit\ benefit\ for\ players|quadball\ credit\ benefits\ for\ players|quadball\ credit\ benefit\ for\ coaches|quadball\ credit\ benefits\ for\ coaches|quadball\ credit\ benefit\ for\ referees|quadball\ credit\ benefits\ for\ referees|quadball\ credit\ benefit\ for\ spectators|quadball\ credit\ benefits\ for\ spectators|quadball\ credit\ benefit\ for\ fans|quadball\ credit\ benefits\ for\ fans|quadball\ credit\ benefit\ for\ supporters|quadball\ credit\ benefits\ for\ supporters|quadball\ credit\ benefit\ field|quadball\ credit\ benefits\ field|quadball\ credit\ benefit\ court|quadball\ credit\ benefits\ court|quadball\ credit\ benefit\ pitch|quadball\ credit\ benefits\ pitch|quadball\ credit\ benefit\ rink|quadball\ credit\ benefits\ rink|quadball\ credit\ benefit\ pool|quadball\ credit\ benefits\ pool|quadball\ credit\ benefit\ track|quadball\ credit\ benefits\ track|quadball\ credit\ benefit\ trail|quadball\ credit\ benefits\ trail|quadball\ credit\ benefit\ beach|quadball\ credit\ benefits\ beach|quadball\ credit\ benefit\ \$5500|quadball\ credit\ benefits\ \$5500|quadball\ credit\ benefit\ worth\ \$5500|quadball\ credit\ benefits\ worth\ \$5500|quadball\ credit\ benefit\ up\ to\ \$5500|quadball\ credit\ benefits\ up\ to\ \$5500|quadball\ credit\ benefit\ \$1025|quadball\ credit\ benefits\ \$1025|quadball\ credit\ benefit\ \$1075|quadball\ credit\ benefits\ \$1075|quadball\ credit\ benefit\ each\ season|quadball\ credit\ benefits\ each\ season|quadball\ credit\ benefit\ per\ season|quadball\ credit\ benefits\ per\ season|quadball\ credit\ benefit\ every\ term|quadball\ credit\ benefits\ every\ term|quadball\ credit\ benefit\ each\ term|quadball\ credit\ benefits\ each\ term|quadball\ credit\ benefit\ per\ term|quadball\ credit\ benefits\ per\ term|join\ quadball\ credit\ benefit|join\ quadball\ credit\ benefits|try\ quadball\ credit\ benefit|try\ quadball\ credit\ benefits|book\ quadball\ credit\ benefit|book\ quadball\ credit\ benefits|reserve\ quadball\ credit\ benefit|reserve\ quadball\ credit\ benefits|schedule\ quadball\ credit\ benefit|schedule\ quadball\ credit\ benefits|attend\ quadball\ credit\ benefit|attend\ quadball\ credit\ benefits|quadball\ credit\ benefit\ \&\ prizes|quadball\ credit\ benefits\ \&\ prizes|quadball\ credit\ benefit\ \+\ prizes|quadball\ credit\ benefits\ \+\ prizes|quadball\ credit\ benefit\ \&\ gifts|quadball\ credit\ benefits\ \&\ gifts|quadball\ credit\ benefit\ \+\ gifts|quadball\ credit\ benefits\ \+\ gifts|quadball\ credit\ benefit\ \&\ treats|quadball\ credit\ benefits\ \&\ treats|quadball\ credit\ benefit\ \+\ treats|quadball\ credit\ benefits\ \+\ treats|〔quadball\ credit\ benefit〕|〔quadball\ credit\ benefits〕|『quadball\ credit\ benefit』|『quadball\ credit\ benefits』|quadball\ credit\ benefit_|quadball\ credit\ benefits_|quadball\ credit\ benefit>|quadball\ credit\ benefits>|our\ weekly\ quadball\ credit\ benefit|our\ weekly\ quadball\ credit\ benefits|our\ monthly\ quadball\ credit\ benefit|our\ monthly\ quadball\ credit\ benefits|quadball\ credit\ benefits\ of\ \$75|weekly\ quadball\ credit\ benefits\ package|quadball\ credit\ benefit\ for\ casual\ staff|quadball\ credit\ benefits\ for\ casual\ staff|quadball\ credit\ benefit\ for\ agency\ staff|quadball\ credit\ benefits\ for\ agency\ staff|quadball\ credit\ benefit\ for\ associates|quadball\ credit\ benefits\ for\ associates|quadball\ credit\ benefit\ for\ consultants|quadball\ credit\ benefits\ for\ consultants|quadball\ credit\ benefit\ for\ bar\ staff|quadball\ credit\ benefits\ for\ bar\ staff|quadball\ credit\ benefit\ for\ leadership|quadball\ credit\ benefits\ for\ leadership|quadball\ credit\ benefit\ for\ supervisors|quadball\ credit\ benefits\ for\ supervisors|quadball\ credit\ benefit\ of\ 200\ dollars|quadball\ credit\ benefits\ of\ 200\ dollars|quadball\ credit\ benefit\ for\ employees\ only|quadball\ credit\ benefits\ for\ employees\ only|quadball\ credit\ benefit\ up\ to\ \$50|quadball\ credit\ benefits\ up\ to\ \$50|quadball\ credit\ benefit\ \$50|quadball\ credit\ benefits\ \$50|quadball\ credit\ benefit\ \-\ free|quadball\ credit\ benefits\ \-\ free|quadball\ credit\ benefit\ starting\ now|quadball\ credit\ benefits\ starting\ now|unlimited\ quadball\ credit\ benefit|unlimited\ quadball\ credit\ benefits|unlimited\ quadball\ credit\ benefit\ program|full\ quadball\ credit\ benefit|full\ quadball\ credit\ benefits|full\ quadball\ credit\ benefit\ program|comprehensive\ quadball\ credit\ benefit|comprehensive\ quadball\ credit\ benefits|comprehensive\ quadball\ credit\ benefit\ program|onsite\ quadball\ credit\ benefit|onsite\ quadball\ credit\ benefits|onsite\ quadball\ credit\ benefit\ program|on\-site\ quadball\ credit\ benefit|on\-site\ quadball\ credit\ benefits|on\-site\ quadball\ credit\ benefit\ program|quadball\ credit\ benefit\ programme|quadball\ credit\ benefits\ programme|quadball\ credit\ benefit\ programmes|quadball\ credit\ benefit\ \(annual\)|quadball\ credit\ benefits\ \(annual\)|quadball\ credit\ benefit\ covered|quadball\ credit\ benefits\ covered|quadball\ credit\ benefit\ upon\ joining|quadball\ credit\ benefits\ upon\ joining|quadball\ credit\ benefit\ on\ joining|quadball\ credit\ benefit\ when\ you\ join|quadball\ credit\ benefit\ program:|quadball\ credit\ benefit\ program\?|quadball\ credit\ benefits\ program:|\*\*quadball\ credit\ benefit\ program\*\*|\*quadball\ credit\ benefit\ program\*|quadball\ credit\ benefit\ deals|quadball\ credit\ benefit\ offers|quadball\ credit\ benefits\ deals|quadball\ credit\ benefits\ offers|quadball\ credit\ benefit\ included\?|quadball\ credit\ benefits\ included\?|quadball\ credit\ benefit\ guaranteed|quadball\ credit\ benefits\ guaranteed|quadball\ credit\ benefit\ on\ us|quadball\ credit\ benefits\ on\ us|quadball\ credit\ benefit\ too|quadball\ credit\ benefits\ too|quadball\ credit\ benefit\ in\ pay|quadball\ credit\ benefits\ in\ pay|quadball\ credit\ benefit\ \(level\ 2\)|quadball\ credit\ benefits\ \(level\ 2\)|quadball\ credit\ benefit\ level\ 2|quadball\ credit\ benefits\ level\ 2|quadball\ credit\ benefit\ \(level\ 3\)|quadball\ credit\ benefit\ level\ 3|quadball\ credit\ benefit\ \(optional\)|quadball\ credit\ benefits\ \(optional\)|quadball\ credit\ benefit\ \(voluntary\)|quadball\ credit\ benefits\ \(voluntary\)|quadball\ credit\ benefit\ \(elective\)|quadball\ credit\ benefits\ \(elective\)|quadball\ credit\ benefit\ \(extra\)|quadball\ credit\ benefits\ \(extra\)|quadball\ credit\ benefit\ \(bonus\)|quadball\ credit\ benefits\ \(bonus\)|quadball\ credit\ benefit\ \(additional\)|quadball\ credit\ benefits\ \(additional\)|quadball\ credit\ benefit\ \(available\)|quadball\ credit\ benefits\ \(available\)|quadball\ credit\ benefit\ \(offered\)|quadball\ credit\ benefits\ \(offered\)|quadball\ credit\ benefit\ \(provided\)|quadball\ credit\ benefits\ \(provided\)|quadball\ credit\ benefit\ \(complimentary\)|quadball\ credit\ benefits\ \(complimentary\)|quadball\ credit\ benefit\ \(free\ of\ charge\)|quadball\ credit\ benefits\ \(free\ of\ charge\)|quadball\ credit\ benefit\ \(at\ no\ cost\)|quadball\ credit\ benefits\ \(at\ no\ cost\)|quadball\ credit\ benefit\ \(where\ applicable\)|quadball\ credit\ benefits\ \(where\ applicable\)|quadball\ credit\ benefit\ \(subject\ to\ availability\)|quadball\ credit\ benefits\ \(subject\ to\ availability\)|quadball\ credit\ benefit\ \(terms\ apply\)|quadball\ credit\ benefits\ \(terms\ apply\)|quadball\ credit\ benefit\ optional|quadball\ credit\ benefits\ optional|optional\ quadball\ credit\ benefit|optional\ quadball\ credit\ benefits|quadball\ credit\ optional\ benefit|quadball\ credit\ optional\ benefits|quadball\ credit\ benefit\ as\ an\ extra|quadball\ credit\ benefits\ as\ an\ extra|quadball\ credit\ benefit\ as\ a\ bonus|quadball\ credit\ benefits\ as\ a\ bonus|quadball\ credit\ benefit\ where\ applicable|quadball\ credit\ benefits\ where\ applicable|quadball\ credit\ benefit\ subject\ to\ availability|quadball\ credit\ benefits\ subject\ to\ availability|quadball\ credit\ benefit\ terms\ apply|quadball\ credit\ benefits\ terms\ apply|quadball\ credit\ benefit\ at\ no\ extra\ cost|quadball\ credit\ benefits\ at\ no\ extra\ cost|quadball\ credit\ benefit\ free\ of\ charge|quadball\ credit\ benefits\ free\ of\ charge|quadball\ credit\ benefit\ at\ no\ charge|quadball\ credit\ benefits\ at\ no\ charge|quadball\ credit\ benefit\ as\ part\ of\ compensation|quadball\ credit\ benefits\ as\ part\ of\ compensation|quadball\ credit\ benefit\ available\ now|quadball\ credit\ benefits\ available\ now|quadball\ credit\ benefit\ to\ employees|quadball\ credit\ benefits\ to\ employees|quadball\ credit\ benefit\ offering|quadball\ credit\ benefits\ offering|quadball\ credit\ benefit\ as\ well|quadball\ credit\ benefits\ as\ well|quadball\ credit\ benefit\ daily|quadball\ credit\ benefits\ daily|quadball\ credit\ benefit\ at\ work|quadball\ credit\ benefits\ at\ work|quadball\ credit\ benefit\ on\ site|quadball\ credit\ benefits\ on\ site|quadball\ credit\ benefit\ program\ at\ work|quadball\ credit\ benefit\ program\ on\ site|quadball\ credit\ benefit—included|quadball\ credit\ benefits—included|quadball\ credit\ benefit\ \&\ program|quadball\ credit\ benefits\ \&\ program|quadball\ credit\ benefit\ \(no\ cost\)|quadball\ credit\ benefits\ \(no\ cost\)|quadball\ credit\ benefit\ for\ the\ season|quadball\ credit\ benefits\ for\ the\ season|quadball\ credit\ benefit\ annual|quadball\ credit\ benefits\ annual|eligible\ for\ quadball\ credit\ benefit|eligible\ for\ quadball\ credit\ benefits|quadball\ credit\ benefit\ eligible|quadball\ credit\ benefits\ eligible|free\ quadball\ credit\ benefit\ \(optional\)|free\ quadball\ credit\ benefits\ \(optional\)|quadball\ credit\ benefit\ \(perk\)|quadball\ credit\ benefits\ \(perk\)|quadball\ credit\ benefit\ \(yearly\)|quadball\ credit\ benefits\ \(yearly\)|quadball\ credit\ benefit\ \(seasonal\)|quadball\ credit\ benefits\ \(seasonal\)|quadball\ credit\ benefit\ \(unlimited\)|quadball\ credit\ benefits\ \(unlimited\)|quadball\ credit\ benefit\ \(for\ all\)|quadball\ credit\ benefits\ \(for\ all\)|quadball\ credit\ benefit\ \(season\)|quadball\ credit\ benefits\ \(season\)|quadball\ credit\ benefit\ for\ cousin|quadball\ credit\ benefits\ for\ cousin|quadball\ credit\ benefit\ for\ son|quadball\ credit\ benefits\ for\ son|quadball\ credit\ benefit\ for\ daughter|quadball\ credit\ benefits\ for\ daughter|quadball\ credit\ benefit\ for\ brother|quadball\ credit\ benefits\ for\ brother|quadball\ credit\ benefit\ for\ sister|quadball\ credit\ benefits\ for\ sister|quadball\ credit\ benefit\ for\ husband|quadball\ credit\ benefits\ for\ husband|quadball\ credit\ benefit\ for\ wife|quadball\ credit\ benefits\ for\ wife|quadball\ credit\ benefit\ for\ niece|quadball\ credit\ benefits\ for\ niece|quadball\ credit\ benefit\ for\ nephew|quadball\ credit\ benefits\ for\ nephew|quadball\ credit\ benefit\ for\ uncle|quadball\ credit\ benefits\ for\ uncle|quadball\ credit\ benefit\ for\ aunt|quadball\ credit\ benefits\ for\ aunt|quadball\ credit\ benefit\ for\ grandchild|quadball\ credit\ benefits\ for\ grandchild|quadball\ credit\ benefit\ for\ sibling|quadball\ credit\ benefits\ for\ sibling|quadball\ credit\ benefit\ for\ parent|quadball\ credit\ benefits\ for\ parent|quadball\ credit\ benefit\ for\ mother|quadball\ credit\ benefits\ for\ mother|quadball\ credit\ benefit\ for\ father|quadball\ credit\ benefits\ for\ father|quadball\ credit\ benefit\ for\ child|quadball\ credit\ benefits\ for\ child|quadball\ credit\ benefit\ for\ spouse|quadball\ credit\ benefits\ for\ spouse|quadball\ credit\ benefit\ for\ partner|quadball\ credit\ benefits\ for\ partner|quadball\ credit\ benefit\ for\ dependent|quadball\ credit\ benefits\ for\ dependent|quadball\ credit\ benefit\ for\ retiree|quadball\ credit\ benefits\ for\ retiree|quadball\ credit\ benefit\ for\ veteran|quadball\ credit\ benefits\ for\ veteran|quadball\ credit\ benefit\ for\ senior|quadball\ credit\ benefits\ for\ senior|quadball\ credit\ benefit\ for\ grandparent|quadball\ credit\ benefits\ for\ grandparent|quadball\ credit\ benefit\ for\ toddler|quadball\ credit\ benefits\ for\ toddler|quadball\ credit\ benefit\ for\ infant|quadball\ credit\ benefits\ for\ infant|quadball\ credit\ benefit\ for\ baby|quadball\ credit\ benefits\ for\ baby|quadball\ credit\ benefit\ for\ teen|quadball\ credit\ benefits\ for\ teen|quadball\ credit\ benefit\ for\ teenager|quadball\ credit\ benefits\ for\ teenager|quadball\ credit\ benefit\ for\ adult|quadball\ credit\ benefits\ for\ adult|quadball\ credit\ benefit\ for\ woman|quadball\ credit\ benefits\ for\ woman|quadball\ credit\ benefit\ for\ man|quadball\ credit\ benefits\ for\ man|quadball\ credit\ benefit\ for\ girl|quadball\ credit\ benefits\ for\ girl|quadball\ credit\ benefit\ for\ boy|quadball\ credit\ benefits\ for\ boy|quadball\ credit\ benefit\ for\ your\ family|quadball\ credit\ benefits\ for\ your\ family|quadball\ credit\ benefit\ for\ family|quadball\ credit\ benefits\ for\ family|quadball\ credit\ benefit\ for\ your\ friends|quadball\ credit\ benefits\ for\ your\ friends|quadball\ credit\ benefit\ program\ included|quadball\ credit\ benefits\ program\ included|quadball\ credit\ benefit\ package\ included|quadball\ credit\ benefits\ package\ included|quadball\ credit\ benefit\ plan\ included|quadball\ credit\ benefits\ plan\ included|quadball\ credit\ benefit\ for\ coworkers|quadball\ credit\ benefits\ for\ coworkers|quadball\ credit\ benefit\ for\ co\-workers|quadball\ credit\ benefits\ for\ co\-workers|quadball\ credit\ benefit\ for\ coworker|quadball\ credit\ benefits\ for\ coworker|quadball\ credit\ benefit\ tomorrow|quadball\ credit\ benefits\ tomorrow|quadball\ credit\ benefit\ forever|quadball\ credit\ benefits\ forever|quadball\ credit\ benefit\ plus|quadball\ credit\ benefits\ plus|quadball\ credit\ benefit\ tonight|quadball\ credit\ benefits\ tonight|quadball\ credit\ benefit\ always|quadball\ credit\ benefits\ always|quadball\ credit\ benefit\ gym|quadball\ credit\ benefits\ gym|quadball\ credit\ benefit\ \(gym\)|quadball\ credit\ benefits\ \(gym\)|quadball\ credit\ benefit\ for\ friend|quadball\ credit\ benefits\ for\ friend|quadball\ credit\ benefit\ for\ friends|quadball\ credit\ benefits\ for\ friends|quadball\ credit\ benefit\ for\ grandma|quadball\ credit\ benefits\ for\ grandma|quadball\ credit\ benefit\ for\ grandpa|quadball\ credit\ benefits\ for\ grandpa|quadball\ credit\ benefit\ for\ roommate|quadball\ credit\ benefits\ for\ roommate|quadball\ credit\ benefit\ for\ boyfriend|quadball\ credit\ benefits\ for\ boyfriend|quadball\ credit\ benefit\ for\ girlfriend|quadball\ credit\ benefits\ for\ girlfriend|quadball\ credit\ benefit\ of\ \$650|quadball\ credit\ benefits\ of\ \$650|quadball\ credit\ benefit\ worth\ \$650|quadball\ credit\ benefits\ worth\ \$650|quadball\ credit\ benefit\ up\ to\ \$650|quadball\ credit\ benefits\ up\ to\ \$650|quadball\ credit\ benefit\ \$650|quadball\ credit\ benefits\ \$650|quadball\ credit\ benefit\ of\ \$750|quadball\ credit\ benefits\ of\ \$750|quadball\ credit\ benefit\ worth\ \$750|quadball\ credit\ benefits\ worth\ \$750|quadball\ credit\ benefit\ up\ to\ \$750|quadball\ credit\ benefits\ up\ to\ \$750|quadball\ credit\ benefit\ \$750|quadball\ credit\ benefits\ \$750|quadball\ credit\ benefit\ of\ \$850|quadball\ credit\ benefits\ of\ \$850|quadball\ credit\ benefit\ worth\ \$850|quadball\ credit\ benefits\ worth\ \$850|quadball\ credit\ benefit\ up\ to\ \$850|quadball\ credit\ benefits\ up\ to\ \$850|quadball\ credit\ benefit\ \$850|quadball\ credit\ benefits\ \$850|quadball\ credit\ benefit\ \(pool\)|quadball\ credit\ benefits\ \(pool\)|quadball\ credit\ benefit\ \(court\)|quadball\ credit\ benefits\ \(court\)|quadball\ credit\ benefit\ \(field\)|quadball\ credit\ benefits\ \(field\)|quadball\ credit\ benefit\ \(track\)|quadball\ credit\ benefits\ \(track\)|quadball\ credit\ benefit\ \(rink\)|quadball\ credit\ benefits\ \(rink\)|quadball\ credit\ benefit\ \(studio\)|quadball\ credit\ benefits\ \(studio\)|quadball\ credit\ benefit"|quadball\ credit\ benefits"|quadball\ credit\ benefit'|quadball\ credit\ benefits'|quadball\ credit\ benefit\]|quadball\ credit\ benefits\]|quadball\ credit\ benefit\}|quadball\ credit\ benefits\}|quadball\ credit\ benefit”|quadball\ credit\ benefits”|quadball\ credit\ benefit’|quadball\ credit\ benefits’|quadball\ credit\ benefit»|quadball\ credit\ benefits»|employer\ quadball\ credit\ benefit|employer\ quadball\ credit\ benefits|quadball\ credit\ benefit\ paid|quadball\ credit\ benefits\ paid|quadball\ credit\ benefit\ quarterly|quadball\ credit\ benefits\ quarterly|quadball\ credit\ benefit\ 2x\ a\ month|quadball\ credit\ benefits\ 2x\ a\ month|quadball\ credit\ benefit\ 2x\ per\ month|quadball\ credit\ benefits\ 2x\ per\ month|quadball\ credit\ benefit\ 2x\ monthly|quadball\ credit\ benefits\ 2x\ monthly|\-\ quadball\ credit\ benefit|\-\ quadball\ credit\ benefits|•\ quadball\ credit\ benefit|•\ quadball\ credit\ benefits|·\ quadball\ credit\ benefit|·\ quadball\ credit\ benefits|quadball\ credit\ benefit\ —|quadball\ credit\ benefits\ —|quadball\ credit\ benefit\ •|quadball\ credit\ benefits\ •|quadball\ credit\ benefit\ \(sauna\)|quadball\ credit\ benefits\ \(sauna\)|quadball\ credit\ benefit\ \(spa\)|quadball\ credit\ benefits\ \(spa\)|quadball\ credit\ benefit\ sauna|quadball\ credit\ benefits\ sauna|quadball\ credit\ benefit\ spa|quadball\ credit\ benefits\ spa|quadball\ credit\ benefit\ for\ pets|quadball\ credit\ benefits\ for\ pets|quadball\ credit\ benefit\ for\ pet|quadball\ credit\ benefits\ for\ pet|quadball\ credit\ benefit\ plus\ perks|quadball\ credit\ benefits\ plus\ perks|quadball\ credit\ benefit\ plus\ benefits|quadball\ credit\ benefits\ plus\ benefits|quadball\ credit\ benefit\ plus\ extras|quadball\ credit\ benefits\ plus\ extras|quadball\ credit\ benefit\ plus\ rewards|quadball\ credit\ benefits\ plus\ rewards|quadball\ credit\ benefit\ plus\ bonuses|quadball\ credit\ benefits\ plus\ bonuses|quadball\ credit\ benefit\ of\ \$450|quadball\ credit\ benefits\ of\ \$450|quadball\ credit\ benefit\ worth\ \$450|quadball\ credit\ benefits\ worth\ \$450|quadball\ credit\ benefit\ up\ to\ \$450|quadball\ credit\ benefits\ up\ to\ \$450|quadball\ credit\ benefit\ \$450|quadball\ credit\ benefits\ \$450|quadball\ credit\ benefit\ of\ \$550|quadball\ credit\ benefits\ of\ \$550|quadball\ credit\ benefit\ worth\ \$550|quadball\ credit\ benefits\ worth\ \$550|quadball\ credit\ benefit\ up\ to\ \$550|quadball\ credit\ benefits\ up\ to\ \$550|quadball\ credit\ benefit\ \$550|quadball\ credit\ benefits\ \$550|quadball\ credit\ benefit\ of\ \$350|quadball\ credit\ benefits\ of\ \$350|quadball\ credit\ benefit\ worth\ \$350|quadball\ credit\ benefits\ worth\ \$350|quadball\ credit\ benefit\ up\ to\ \$350|quadball\ credit\ benefits\ up\ to\ \$350|quadball\ credit\ benefit\ \$350|quadball\ credit\ benefits\ \$350|\$350\ quadball\ credit\ benefit|\$350\ quadball\ credit\ benefits|up\ to\ \$350\ quadball\ credit\ benefit|up\ to\ \$350\ quadball\ credit\ benefits|quadball\ credit\ benefit\ of\ \$1050|quadball\ credit\ benefits\ of\ \$1050|quadball\ credit\ benefit\ worth\ \$1050|quadball\ credit\ benefits\ worth\ \$1050|quadball\ credit\ benefit\ up\ to\ \$1050|quadball\ credit\ benefits\ up\ to\ \$1050|quadball\ credit\ benefit\ \$1050|quadball\ credit\ benefits\ \$1050|\$1050\ quadball\ credit\ benefit|\$1050\ quadball\ credit\ benefits|up\ to\ \$1050\ quadball\ credit\ benefit|up\ to\ \$1050\ quadball\ credit\ benefits|quadball\ credit\ benefit\ for\ dogs|quadball\ credit\ benefits\ for\ dogs|quadball\ credit\ benefit\ for\ cats|quadball\ credit\ benefits\ for\ cats|quadball\ credit\ benefit\ for\ pet\ owners|quadball\ credit\ benefits\ for\ pet\ owners|quadball\ credit\ benefit\ \(dogs\)|quadball\ credit\ benefits\ \(dogs\)|quadball\ credit\ benefit\ \(cats\)|quadball\ credit\ benefits\ \(cats\)|quadball\ credit\ benefit\ 3x\ a\ month|quadball\ credit\ benefits\ 3x\ a\ month|quadball\ credit\ benefit\ 3x\ per\ month|quadball\ credit\ benefits\ 3x\ per\ month|quadball\ credit\ benefit\ 3x\ monthly|quadball\ credit\ benefits\ 3x\ monthly|quadball\ credit\ benefit\ twice\ per\ month|quadball\ credit\ benefits\ twice\ per\ month|quadball\ credit\ benefit\ once\ per\ month|quadball\ credit\ benefits\ once\ per\ month|quadball\ credit\ benefit\ for\ teams|quadball\ credit\ benefits\ for\ teams|quadball\ credit\ benefit\ for\ the\ teams|quadball\ credit\ benefits\ for\ the\ teams|quadball\ credit\ benefit\ payment|quadball\ credit\ benefits\ payment|quadball\ credit\ benefit\ payments|quadball\ credit\ benefits\ payments|quadball\ credit\ benefit\ contribution|quadball\ credit\ benefits\ contribution|quadball\ credit\ benefit\ contributions|quadball\ credit\ benefits\ contributions|quadball\ credit\ benefit\ program\ \$400|quadball\ credit\ benefits\ program\ \$400|quadball\ credit\ benefit\ package\ \$400|quadball\ credit\ benefits\ package\ \$400|quadball\ credit\ benefit\ plan\ \$400|quadball\ credit\ benefits\ plan\ \$400|quadball\ credit\ benefit\ program\ worth\ \$400|quadball\ credit\ benefits\ program\ worth\ \$400|quadball\ credit\ benefit\ package\ worth\ \$400|quadball\ credit\ benefits\ package\ worth\ \$400|free\ quadball\ credit\ benefit\ \$400|free\ quadball\ credit\ benefits\ \$400|quadball\ credit\ benefit\ for\ staff\?|quadball\ credit\ benefits\ for\ staff\?|quadball\ credit\ benefit\ for\ employees\?|quadball\ credit\ benefits\ for\ employees\?|quadball\ credit\ benefit\ for\ staff:|quadball\ credit\ benefits\ for\ staff:|quadball\ credit\ benefit\ for\ employees:|quadball\ credit\ benefits\ for\ employees:|quadball\ credit\ benefit\ for\ team\?|quadball\ credit\ benefits\ for\ team\?|quadball\ credit\ benefit\ for\ teams\?|quadball\ credit\ benefits\ for\ teams\?|quadball\ credit\ benefits\ for\ directors|quadball\ credit\ benefits\ on\ joining|the\ quadball\ credit\ benefits\ for\ employees|quadball\ credit\ benefits\ package\ provided|quadball\ credit\ benefits\ for\ gig\ workers|quadball\ credit\ benefits\ worth\ \$200|quadball\ credit\ benefits\ program\ on\ site|quadball\ credit\ benefit\ \$250|quadball\ credit\ benefit\ for\ ferrets|quadball\ credit\ benefits\ for\ ferrets|quadball\ credit\ benefit\ administration|quadball\ credit\ benefits\ administration|quadball\ credit\ benefit\ provided\ monthly|quadball\ credit\ benefits\ provided\ monthly|quadball\ credit\ benefits\ for\ nurses|quadball\ credit\ benefits\ for\ drivers|quadball\ credit\ benefit\ for\ all\ nurses|quadball\ credit\ benefits\ for\ all\ nurses|quadball\ credit\ benefit\ of\ \$12345|quadball\ credit\ benefits\ of\ \$12345|quadball\ credit\ benefit\ worth\ \$12345|quadball\ credit\ benefits\ worth\ \$12345|quadball\ credit\ benefit\ up\ to\ \$12345|quadball\ credit\ benefits\ up\ to\ \$12345|quadball\ credit\ benefit\ \$12345|quadball\ credit\ benefits\ \$12345|\$12345\ quadball\ credit\ benefit|\$12345\ quadball\ credit\ benefits|up\ to\ \$12345\ quadball\ credit\ benefit|up\ to\ \$12345\ quadball\ credit\ benefits)[.!)]?$/.test(x));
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
