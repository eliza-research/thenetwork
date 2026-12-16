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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:caving\ voucher\ benefit|caving\ voucher\ benefit\ program|caving\ voucher\ provided\ benefit|caving\ voucher\ allowance\ benefit|caving\ voucher\ stipend\ benefit|caving\ voucher\ coverage\ benefit|caving\ voucher\ perk\ benefit\ program|caving\ voucher\ access\ benefit\ program|caving\ voucher\ benefit\ provided|employee\ caving\ voucher\ benefit|caving\ voucher\ benefit\ program\ provided|caving\ voucher\ benefits|caving\ voucher\ benefit\ included|caving\ voucher\ benefit\ package|includes\ caving\ voucher\ benefit|free\ caving\ voucher\ benefit|caving\ voucher\ benefit\-program|caving\-voucher\ benefit\-program|caving\ voucher\ benefit\ plan|caving\ voucher\ benefit\ offered|caving\ voucher\ benefits\ program|caving\ voucher\-benefit|caving\-voucher\ benefit|caving\-voucher\-benefit|caving\ voucher\-benefit\ program|caving\ voucher\ benefits\ package|employee\ caving\ voucher\ benefits|caving\ voucher\ benefits\ included|caving\-voucher\ benefits|caving\ voucher\ benefits\ plan|caving\ voucher\ benefits\ offered|includes\ caving\ voucher\ benefits|free\ caving\ voucher\ benefits|a\ caving\ voucher\ benefit|the\ caving\ voucher\ benefit|\(caving\ voucher\ benefit\)|caving\ voucher\ benefit\?|caving\ voucher\ benefit:|caving\ voucher\ benefits\ program\ provided|caving–voucher\ benefit|a\ caving\ voucher\ benefits|the\ caving\ voucher\ benefits|free\ caving\ voucher\ benefits\ program|includes\ caving\ voucher\ benefit\ program|free\ caving\ voucher\ benefit\ program|caving\ voucher\ benefit\ available|caving\ voucher\ benefits\ available|employee\ caving\ voucher\ benefits\ program|our\ caving\ voucher\ benefit|with\ caving\ voucher\ benefit|caving\ voucher–benefit|caving\ voucher\ benefit\ for\ employees|caving\ voucher\ benefits\ for\ employees|caving\ voucher\ benefit\ for\ all\ employees|caving\ voucher\ benefit\ for\ staff|caving\ voucher\ benefits\ for\ staff|caving\ voucher\ benefit\ for\ all\ staff|caving\ voucher\ benefits\ for\ all\ staff|caving—voucher\ benefit|caving\ voucher—benefit|caving—voucher\ benefits|caving\ voucher—benefits|caving–voucher\ benefits|caving\ voucher–benefits|caving\ voucher\-benefits|caving\-voucher\-benefits|caving\ voucher\-benefits\ program|caving\-voucher\ benefits\ program|caving\ voucher\ benefits\ for\ all\ employees|caving\-voucher\ benefit\ program|caving\-voucher\ benefit\ plan|caving\-voucher\ benefits\ plan|caving\ voucher\ benefit\ programs|caving\ voucher\ benefits\ programs|caving\ voucher\ benefits\-program|caving–voucher\ benefit\ program|caving—voucher\ benefit\ program|a\ caving\ voucher\ benefit\ program|the\ caving\ voucher\ benefit\ program|a\ caving\ voucher\ benefits\ program|caving–voucher–benefit|caving–voucher–benefits|caving—voucher—benefit|caving\ voucher\ benefit\ for\ team|caving\ voucher\ benefits\ for\ team|caving\ voucher\ benefit\ for\ the\ team|caving\ voucher\ benefits\ for\ the\ team|including\ caving\ voucher\ benefit|including\ caving\ voucher\ benefits|includes\ a\ caving\ voucher\ benefit|includes\ the\ caving\ voucher\ benefit|including\ a\ caving\ voucher\ benefit|including\ the\ caving\ voucher\ benefit|your\ caving\ voucher\ benefit|caving\ voucher\ benefit\ packages|caving\ voucher\ benefit\ plans|caving\ voucher\ benefits\ packages|caving\ voucher\ benefits\ plans|caving\ voucher\ benefit\ for\ everyone|caving\ voucher\ benefits\ for\ everyone|caving\ voucher\ benefit\ for\ members|caving\ voucher\ benefit\ for\ workers|caving—voucher—benefits|caving\ voucher\ benefit\ for\ team\ members|caving\ voucher\ benefits\ for\ team\ members|caving\ voucher\ benefit\ for\ colleagues|caving\ voucher\ benefits\ for\ colleagues|caving\ voucher\ benefit\ for\ teammates|caving\ voucher\ benefits\ for\ teammates|caving\ voucher\ benefits\ for\ workers|caving\ voucher\ benefit\ for\ all\ workers|caving\ voucher\ benefit\ for\ personnel|caving\ voucher\ benefits\ for\ personnel|caving\ voucher\ benefits\ for\ all\ workers|caving\ voucher\ benefit\ for\ all\ teammates|caving\ voucher\ benefit\ for\ all\ personnel|caving\ voucher\ benefits\ for\ all\ members|caving\ voucher\ benefit\ for\ all\ members|caving\ voucher\ benefit\ program\ for\ employees|caving\ voucher\ benefits\ program\ for\ employees|caving\ voucher\ benefit\ plan\ for\ staff|caving\ voucher\ benefits\ plan\ for\ staff|caving\ voucher\ benefit\ program\ for\ staff|caving\ voucher\ benefit\ plan\ for\ employees|caving\ voucher\ benefits\ program\ for\ staff|caving\ voucher\ benefits\ plan\ for\ employees|caving\ voucher\ benefit\ for\ our\ staff|caving\ voucher\ benefits\ for\ our\ staff|caving\ voucher\ benefit\ for\ our\ team|caving\ voucher\ benefits\ for\ our\ team|caving\ voucher\ benefit\ for\ our\ employees|employee\ caving\ voucher\ benefit\ program|employee\ caving\ voucher\ benefit\ plan|employees\ caving\ voucher\ benefit\ program|staff\ caving\ voucher\ benefit\ program|monthly\ caving\ voucher\ benefit|monthly\ caving\ voucher\ benefits|monthly\ caving\ voucher\ benefit\ program|monthly\ caving\ voucher\ benefits\ program|monthly\ caving\ voucher\ benefit\ plan|monthly\ caving\ voucher\ benefits\ plan|free\ caving\ voucher\ benefit\ plan|free\ caving\ voucher\ benefits\ plan|caving\ voucher\ benefit\ plan\ provided|caving\ voucher\ benefits\ plan\ provided|caving\ voucher\ benefit\ package\ provided|our\ caving\ voucher\ benefits|caving\-voucher\ benefit\ for\ staff|caving\-voucher\ benefits\ for\ staff|caving\-voucher\ benefit\ for\ employees|caving\-voucher\ benefit\ for\ team|caving\-voucher\ benefit\ for\ all\ employees|caving\-voucher\ benefit\ for\ all\ staff|caving\ voucher\ benefit\ for\ contractors|caving\ voucher\ benefits\ for\ contractors|caving\ voucher\ benefit\ scheme|caving\ voucher\ benefits\ scheme|a\ caving\-voucher\-benefit|a\ caving\-voucher\ benefit|a\ caving\ voucher\-benefit|the\ caving\-voucher\-benefit|the\ caving\-voucher\ benefits|the\ caving\ voucher\-benefits|the\ caving\-voucher\-benefits|caving\-voucher\ benefits\ programs|caving\-voucher\-benefits\ programs|caving\ voucher\-benefits\ programs|annual\ caving\ voucher\ benefit|annual\ caving\ voucher\ benefits|annual\ caving\ voucher\ benefit\ program|annual\ caving\ voucher\ benefit\ plan|caving\ voucher\ benefit\ for\ interns|caving\ voucher\ benefits\ for\ interns|caving\ voucher\ benefit\ program\ for\ interns|generous\ caving\ voucher\ benefit|generous\ caving\ voucher\ benefits|caving\ voucher\ benefit\ for\ you|caving\ voucher\ benefits\ for\ you|with\ a\ caving\ voucher\ benefit|with\ a\ caving\ voucher\ benefits|caving\ voucher\ benefit\ program\ for\ team|caving\ voucher\ benefits\ program\ for\ team|caving\ voucher\ benefit\ plan\ for\ team|caving\ voucher\ benefits\ plan\ for\ team|caving\ voucher\ benefit\ program\ for\ the\ team|caving\ voucher\ benefit\ plan\ for\ the\ team|caving\ voucher\ benefit\ program\ for\ our\ team|caving\ voucher\ benefit\ plan\ for\ our\ team|caving\ voucher\ benefit\ package\ for\ team|caving\ voucher\ benefits\ package\ for\ team|caving\ voucher\ benefit\ programs\ for\ team|caving\ voucher\ benefit\ plans\ for\ team|caving\ voucher\ benefit\ for\ new\ hires|caving\ voucher\ benefits\ for\ new\ hires|caving\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ caving\ voucher\ benefit|quarterly\ caving\ voucher\ benefits|quarterly\ caving\ voucher\ benefit\ program|quarterly\ caving\ voucher\ benefit\ plan|caving\ vouchers\ benefit|caving\ vouchers\ benefits|caving\ voucher\ benefit\ monthly|caving\ voucher\ benefits\ monthly|wellness\ caving\ voucher\ benefit|caving\ voucher\ benefit\.\.\.|caving\ voucher\ benefit\ program\ for\ all\ employees|caving\ voucher\ benefit\ plan\ for\ all\ staff|caving\ voucher\ benefit\ package\ for\ employees|caving\ voucher\ benefit\ program\ for\ contractors|caving\ voucher\ benefit\ scheme\ for\ employees|caving\ voucher\ benefit\ for\ all\ team\ members|caving\ voucher\ benefit\ available\ for\ employees|caving\ voucher\ benefit\ included\ for\ staff|caving\ voucher\ benefit\ stipend|caving\ voucher\ benefit\ of\ \$100|caving\ voucher\ benefits\ program\ for\ all\ employees|caving\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ caving\ voucher\ benefit|free\ monthly\ caving\ voucher\ benefits|monthly\ free\ caving\ voucher\ benefit|free\ weekly\ caving\ voucher\ benefit|free\ annual\ caving\ voucher\ benefit|free\ quarterly\ caving\ voucher\ benefit|weekly\ caving\ voucher\ benefit|weekly\ caving\ voucher\ benefits|daily\ caving\ voucher\ benefit|daily\ caving\ voucher\ benefits|generous\ caving\ voucher\ benefit\ program|generous\ caving\ voucher\ benefits\ program|generous\ caving\ voucher\ benefit\ plan|generous\ caving\ voucher\ benefit\ package|monthly\ caving\ voucher\ benefit\ package|monthly\ caving\ voucher\ benefits\ package|annual\ caving\ voucher\ benefit\ package|quarterly\ caving\ voucher\ benefit\ package|weekly\ caving\ voucher\ benefit\ package|monthly\ caving\ voucher\ stipend\ benefit|caving\ voucher\ benefit\ entitlement|caving\ voucher\ benefits\ entitlement|caving\ voucher\ benefit\ offer|caving\ voucher\ benefits\ offer|caving\ voucher\ benefit\ perk|caving\ voucher\ benefits\ perk|caving\ voucher\ benefit\ available\ for\ staff|caving\ voucher\ benefit\ \(included\)|caving\ voucher\ benefits\ \(included\)|free\ caving\ voucher\ benefit\ for\ staff|free\ caving\ voucher\ benefits\ for\ staff|free\ caving\ voucher\ benefit\ for\ employees|free\ caving\ voucher\ benefits\ for\ employees|free\ caving\ voucher\ benefit\ for\ team|free\ caving\ voucher\ benefit\ for\ all\ staff|free\ caving\ voucher\ benefit\ for\ our\ staff|free\ caving\ voucher\ benefit\ for\ our\ team|our\ caving\ voucher\ benefit\ program|our\ caving\ voucher\ benefits\ program|our\ caving\ voucher\ benefit\ plan|our\ caving\ voucher\ benefits\ plan|our\ caving\ voucher\ benefit\ package|our\ caving\ voucher\ benefits\ package|your\ caving\ voucher\ benefit\ program|your\ caving\ voucher\ benefit\ plan|caving\ voucher\ benefit\ for\ remote\ staff|caving\ voucher\ benefits\ for\ remote\ staff|caving\ voucher\ benefit\ for\ remote\ employees|caving\ voucher\ benefits\ for\ remote\ employees|caving\ voucher\ benefit\ for\ remote\ team|caving\ voucher\ benefit\ for\ remote\ workers|caving\ voucher\ benefit\ for\ remote\ team\ members|remote\ caving\ voucher\ benefit|remote\ caving\ voucher\ benefits|remote\ caving\ voucher\ benefit\ program|caving\ voucher\ benefit\ for\ hybrid\ staff|caving\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ caving\ voucher\ benefit|caving\ voucher\ benefit\ for\ on\-site\ staff|staff\ caving\ voucher\ benefit|staff\ caving\ voucher\ benefits|caving\ voucher\ benefit\ schemes|caving\ voucher\ benefits\ schemes|caving\ voucher\ benefit\ of\ \$50|caving\ voucher\ benefits\ of\ \$50|caving\ voucher\ benefit\ of\ \$25|caving\ voucher\ benefit\ of\ \$200|monthly\ free\ caving\ voucher\ benefits|free\ monthly\ caving\ voucher\ benefit\ program|with\ caving\ voucher\ benefits|with\ the\ caving\ voucher\ benefit|with\ the\ caving\ voucher\ benefits|our\ caving\ voucher\ benefit\ for\ staff|our\ caving\ voucher\ benefits\ for\ staff|our\ caving\ voucher\ benefit\ for\ employees|our\ caving\ voucher\ benefit\ for\ team|your\ caving\ voucher\ benefit\ for\ staff|caving\ voucher\ benefits\ provided|caving\ voucher\ benefit\ provided\ for\ staff|weekly\ caving\ voucher\ benefit\ program|weekly\ caving\ voucher\ benefits\ program|weekly\ caving\ voucher\ benefit\ plan|daily\ caving\ voucher\ benefit\ program|caving\ voucher\ benefit\ for\ part\-timers|caving\ voucher\ benefits\ for\ part\-timers|caving\ voucher\ benefit\ for\ part\-time\ staff|caving\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ caving\ voucher\ benefit|complimentary\ caving\ voucher\ benefits|caving\ voucher\ benefit\ for\ vendors|caving\ voucher\ benefits\ for\ vendors|caving\ voucher\ benefit\ onsite|caving\ voucher\ benefits\ onsite|caving\ voucher\ benefit\ on\-site|caving\ voucher\ benefit\ for\ seasonal\ staff|caving\ voucher\ benefits\ for\ seasonal\ staff|caving\ voucher\ benefit\ for\ temporary\ staff|caving\ voucher\ benefits\ for\ temporary\ staff|caving\ voucher\ benefit\ for\ contract\ staff|caving\ voucher\ benefits\ for\ contract\ staff|caving\ voucher\ benefits\ for\ on\-site\ staff|caving\ voucher\ benefits\ for\ on\-site\ employees|caving\ voucher\ benefits\ for\ hybrid\ staff|caving\ voucher\ benefits\ for\ hybrid\ employees|caving\ voucher\ benefit\ for\ hybrid\ team|caving\ voucher\ benefits\ for\ hybrid\ team|caving\ voucher\ benefits\ for\ remote\ workers|caving\ voucher\ benefit\ for\ on\-site\ team|caving\ voucher\ benefits\ for\ on\-site\ team|caving\ voucher\ benefit\ for\ on\-site\ workers|caving\ voucher\ benefits\ for\ on\-site\ workers|caving\ voucher\ benefit\ included\ for\ everyone|caving\ voucher\ benefits\ included\ for\ everyone|caving\ voucher\ benefit\ \(free\)|caving\ voucher\ benefits\ \(free\)|caving\ voucher\ benefit\ for\ seasonal\ employees|caving\ voucher\ benefit\ for\ temporary\ employees|seasonal\ caving\ voucher\ benefit|temporary\ caving\ voucher\ benefit|caving\ voucher\ benefit\ for\ seasonal\ workers|caving\ voucher\ benefits\ for\ seasonal\ workers|caving\ voucher\ benefit\ for\ contract\ workers|caving\ voucher\ benefits\ for\ contract\ workers|caving\ voucher\ benefit\ for\ hybrid\ workers|caving\ voucher\ benefits\ for\ hybrid\ workers|caving\ voucher\ benefit\ options|caving\ voucher\ benefits\ options|caving\ voucher\ benefit\ option|caving\ voucher\ benefit\ for\ volunteers|caving\ voucher\ benefits\ for\ volunteers|caving\ voucher\ benefits\?|caving\ voucher\ benefits:|caving\ voucher\ benefits\.|caving\ voucher\ benefits!|caving\ voucher\ benefits\)|caving\ voucher\ benefit\ included\ for\ all|employees\ caving\ voucher\ benefit|employees\ caving\ voucher\ benefits|a\ caving\ voucher\ benefit\ for\ employees|a\ caving\ voucher\ benefit\ for\ staff|the\ caving\ voucher\ benefit\ for\ employees|the\ caving\ voucher\ benefit\ for\ staff|caving\ voucher\ benefit\ for\ the\ whole\ team|caving\ voucher\ benefits\ for\ the\ whole\ team|caving\ voucher\ benefit\ for\ everybody|caving\ voucher\ benefits\ for\ everybody|paid\ caving\ voucher\ benefit|paid\ caving\ voucher\ benefits|caving\ voucher\ benefit\ reimbursement|caving\ voucher\ benefits\ reimbursement|caving\ voucher\ benefit\ for\ new\ staff|caving\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ caving\ voucher\ benefit|includes\ generous\ caving\ voucher\ benefit|caving\ voucher\ benefit\ for\ new\ employees|caving\ voucher\ benefits\ for\ new\ employees|caving\ voucher\ benefit\ for\ all|caving\ voucher\ benefits\ for\ all|caving\ voucher\ benefit\ for\ the\ staff|caving\ voucher\ benefits\ for\ the\ staff|caving\ voucher\ benefit\ for\ the\ employees|caving\ voucher\ benefits\ for\ the\ employees|caving\ voucher\ benefit\ for\ people|caving\ voucher\ benefits\ for\ people|caving\ voucher\ benefit\ for\ the\ office|caving\ voucher\ benefits\ for\ the\ office|offers\ caving\ voucher\ benefit|offers\ caving\ voucher\ benefits|caving\ voucher\ benefit\ at\ no\ cost|caving\ voucher\ benefits\ at\ no\ cost|caving\ voucher\ benefit\ annually|caving\ voucher\ benefits\ annually|caving\ voucher\ benefit\ yearly|caving\ voucher\ benefits\ yearly|caving\ voucher\ benefit\ for\ staff\ members|caving\ voucher\ benefits\ for\ staff\ members|caving\ voucher\ benefit\ of\ \$75|caving\ voucher\ benefit\ of\ \$150|caving\ voucher\ benefit\ of\ \$1000|yearly\ caving\ voucher\ benefit|yearly\ caving\ voucher\ benefits|we\ offer\ a\ caving\ voucher\ benefit|we\ offer\ caving\ voucher\ benefit|caving\ voucher\ benefit\ applies|caving\ voucher\ benefits\ apply|caving\ voucher\ benefit\ eligibility|caving\ voucher\ benefits\ eligibility|caving\ voucher\ benefit\ for\ freelancers|caving\ voucher\ benefits\ for\ freelancers|caving\ voucher\ benefit\ for\ gig\ workers|caving\ voucher\ benefit\ for\ shift\ workers|caving\ voucher\ benefit\ for\ night\ staff|caving\ voucher\ benefit\ for\ weekend\ staff|caving\ voucher\ benefit\ for\ hourly\ staff|caving\ voucher\ benefit\ for\ managers|caving\ voucher\ benefit\ for\ directors|caving\ voucher\ benefit\ for\ drivers|caving\ voucher\ benefit\ for\ nurses|caving\ voucher\ benefit\ for\ trainees|caving\ voucher\ benefit\ for\ part\-time\ workers|caving\ voucher\ benefits\ for\ part\-time\ workers|caving\ voucher\ benefit\ for\ full\-time\ workers|caving\ voucher\ benefits\ for\ full\-time\ workers|caving\ voucher\ benefit\ for\ our\ contractors|caving\ voucher\ benefits\ for\ our\ contractors|caving\ voucher\ benefit\ of\ \$250|caving\ voucher\ benefit\ of\ \$300|caving\ voucher\ benefit\ worth\ \$100|caving\ voucher\ benefit\ worth\ \$500|caving\ voucher\ benefit\ up\ to\ \$100|caving\ voucher\ benefits\ up\ to\ \$100|caving\ voucher\ benefit\ \(monthly\)|caving\ voucher\ benefits\ \(monthly\)|caving\ voucher\ benefit\ \(remote\)|caving\ voucher\ benefit\ \(for\ employees\)|caving\ voucher\ benefit\ subsidy|caving\ voucher\ benefit\ discount|caving\ voucher\ benefit\ voucher|subsidized\ caving\ voucher\ benefit|subsidized\ caving\ voucher\ benefits|company\ caving\ voucher\ benefit|company\ caving\ voucher\ benefits|caving\ voucher\ benefit\ –\ program|caving\ voucher\ benefit\ –\ included|caving\ voucher\ benefit!!|caving\ voucher\ benefits!!|caving\ voucher\ benefit!\?|caving\ voucher\ benefit\ for\ students|caving\ voucher\ benefits\ for\ students|caving\ voucher\ benefit\ for\ learners|caving\ voucher\ benefits\ for\ learners|caving\ voucher\ benefit\ for\ pupils|caving\ voucher\ benefit\ for\ teachers|caving\ voucher\ benefit\ for\ parents|caving\ voucher\ benefit\ for\ graduates|caving\ voucher\ benefit\ for\ alumni|caving\ voucher\ benefit\ for\ a\ student|student\ caving\ voucher\ benefit|student\ caving\ voucher\ benefits|caving\ voucher\ benefit\ credit|caving\ voucher\ benefits\ credit|caving\ voucher\ benefit\ credits|caving\ voucher\ benefit\ worth\ \$250|caving\ voucher\ benefits\ worth\ \$250|caving\ voucher\ benefit\ worth\ \$50|caving\ voucher\ benefit\ worth\ \$200|caving\ voucher\ benefit\ worth\ \$75|caving\ voucher\ benefit\ worth\ \$150|caving\ voucher\ benefit\ of\ \$500|caving\ voucher\ benefits\ of\ \$500|caving\ voucher\ benefit\ up\ to\ \$250|caving\ voucher\ benefits\ up\ to\ \$250|caving\ voucher\ benefit\ allowance|caving\ voucher\ benefits\ allowance|caving\ voucher\ benefit\ cashback|caving\ voucher\ benefit\ rebate|caving\ voucher\ benefit\ refund|caving\ voucher\ benefit\-programs|caving\ voucher\ benefits\-programs|caving\ voucher\ benefit\-plans|caving\ voucher\ benefit\-packages|caving\ voucher\ benefit–program|caving\ voucher\ benefit–programs|caving\ voucher\ benefit–plan|caving\ voucher\ benefit–plans|caving\ voucher\ benefit–package|caving\ voucher\ benefit–packages|caving\ voucher\ benefits–program|caving\ voucher\ benefits–programs|caving\ voucher\ benefit—program|caving\ voucher\ benefit—programs|caving\ voucher\ benefit—plan|caving\ voucher\ benefit—package|caving\ voucher\ benefit\ \(staff\)|caving\ voucher\ benefits\ \(staff\)|caving\ voucher\ benefit\ \(employees\)|caving\ voucher\ benefit\ \(team\)|caving\ voucher\ benefit\ \(all\ staff\)|caving\ voucher\ benefit\ \(everyone\)|caving\ voucher\ benefit\ \(for\ staff\)|no\ caving\ voucher\ benefit|no\ caving\ voucher\ benefits|caving\ voucher\ benefit\ policy|caving\ voucher\ benefits\ policy|caving\ voucher\ benefit\ policies|caving\ voucher\ benefits–plan|caving\ voucher\ benefits–plans|caving\ voucher\ benefits–package|caving\ voucher\ benefits–packages|caving\ voucher\ benefits—program|caving\ voucher\ benefits—programs|caving\ voucher\ benefits—plan|caving\ voucher\ benefits—plans|caving\ voucher\ benefits—package|caving\ voucher\ benefits—packages|caving\ voucher\ benefit—plans|caving\ voucher\ benefit—packages|caving\ voucher\ benefit\-perk|caving\ voucher\ benefit\-perks|caving\ voucher\ benefits\-perk|caving\ voucher\ benefit\-scheme|caving\ voucher\ benefit\-schemes|caving\ voucher\ benefit\-option|caving\ voucher\ benefit\-options|caving\ voucher\ benefit\-policy|caving\ voucher\ benefit\-policies|caving\ voucher\ benefit\-entitlement|caving\ voucher\ benefit\-reimbursement|caving\ voucher\ benefit\-stipend|caving\ voucher\ benefit\-allowance|a\ caving\ voucher\ benefit\ plan|a\ caving\ voucher\ benefit\ plans|a\ caving\ voucher\ benefit\ package|a\ caving\ voucher\ benefit\ packages|a\ caving\ voucher\ benefits\ plan|a\ caving\ voucher\ benefits\ package|a\ caving\ voucher\ benefit\ perk|a\ caving\ voucher\ benefit\ scheme|a\ caving\ voucher\ benefit\ policy|the\ caving\ voucher\ benefit\ plan|the\ caving\ voucher\ benefit\ package|the\ caving\ voucher\ benefits\ plan|the\ caving\ voucher\ benefits\ package|the\ caving\ voucher\ benefit\ perk|the\ caving\ voucher\ benefit\ scheme|caving\ voucher\ benefit\ today|caving\ voucher\ benefits\ today|caving\ voucher\ benefit\ now|caving\ voucher\ benefits\ now|caving\ voucher\ benefit\ plan\ today|caving\ voucher\ benefit\ program\ today|caving\ voucher\ benefit\ of\ \$400|caving\ voucher\ benefits\ of\ \$400|caving\ voucher\ benefit\ worth\ \$400|caving\ voucher\ benefits\ worth\ \$400|caving\ voucher\ benefit\ up\ to\ \$400|caving\ voucher\ benefits\ up\ to\ \$400|caving\ voucher\ benefit\ of\ \$600|caving\ voucher\ benefits\ of\ \$600|caving\ voucher\ benefit\ worth\ \$600|caving\ voucher\ benefits\ worth\ \$600|caving\ voucher\ benefit\ up\ to\ \$600|caving\ voucher\ benefits\ up\ to\ \$600|caving\ voucher\ benefit\ of\ \$800|caving\ voucher\ benefits\ of\ \$800|caving\ voucher\ benefit\ worth\ \$800|caving\ voucher\ benefits\ worth\ \$800|caving\ voucher\ benefit\ up\ to\ \$800|caving\ voucher\ benefits\ up\ to\ \$800|caving\ voucher\ benefit\ for\ dads|caving\ voucher\ benefits\ for\ dads|caving\ voucher\ benefit\ for\ fathers|caving\ voucher\ benefits\ for\ fathers|caving\ voucher\ benefits\ for\ parents|caving\ voucher\ benefit\ for\ crew|caving\ voucher\ benefits\ for\ crew|caving\ voucher\ benefit\ for\ aides|caving\ voucher\ benefits\ for\ aides|caving\ voucher\ benefit\ for\ temps|caving\ voucher\ benefits\ for\ temps|caving\ voucher\ benefit\ for\ helpers|caving\ voucher\ benefits\ for\ helpers|caving\ voucher\ benefit\ for\ apprentices|caving\ voucher\ benefits\ for\ apprentices|caving\ voucher\ benefit\ for\ applicants|caving\ voucher\ benefits\ for\ applicants|caving\ voucher\ benefit\ for\ candidates|caving\ voucher\ benefits\ for\ candidates|caving\ voucher\ benefit\ for\ executives|caving\ voucher\ benefits\ for\ executives|caving\ voucher\ benefit\ bonus|caving\ voucher\ benefits\ bonus|caving\ voucher\ benefit\ grant|caving\ voucher\ benefits\ grant|caving\ voucher\ benefit\ points|caving\ voucher\ benefits\ points|caving\ voucher\ benefit\ reward|caving\ voucher\ benefits\ reward|caving\ voucher\ benefit\ coverage|caving\ voucher\ benefits\ coverage|caving\ voucher\ benefit\ fund|caving\ voucher\ benefits\ fund|caving\ voucher\ benefit\ support|caving\ voucher\ benefits\ support|additional\ caving\ voucher\ benefit|additional\ caving\ voucher\ benefits|extra\ caving\ voucher\ benefit|extra\ caving\ voucher\ benefits|caving\ voucher\ benefit\ \$400|caving\ voucher\ benefits\ \$400|caving\ voucher\ benefit\ \$600|caving\ voucher\ benefits\ \$600|caving\ voucher\ benefit\ \$800|caving\ voucher\ benefits\ \$800|caving\ voucher\ benefit\ \$900|caving\ voucher\ benefits\ \$900|caving\ voucher\ benefit\ of\ \$900|caving\ voucher\ benefits\ of\ \$900|caving\ voucher\ benefit\ worth\ \$900|caving\ voucher\ benefits\ worth\ \$900|caving\ voucher\ benefit\ up\ to\ \$900|caving\ voucher\ benefits\ up\ to\ \$900|caving\ voucher\ benefit\ for\ moms|caving\ voucher\ benefits\ for\ moms|caving\ voucher\ benefit\ for\ mothers|caving\ voucher\ benefits\ for\ mothers|caving\ voucher\ benefit\ for\ kids|caving\ voucher\ benefits\ for\ kids|caving\ voucher\ benefit\ for\ children|caving\ voucher\ benefits\ for\ children|caving\ voucher\ benefit\ for\ seniors|caving\ voucher\ benefits\ for\ seniors|caving\ voucher\ benefit\ for\ retirees|caving\ voucher\ benefits\ for\ retirees|caving\ voucher\ benefit\ for\ veterans|caving\ voucher\ benefits\ for\ veterans|caving\ voucher\ benefit\ for\ spouses|caving\ voucher\ benefits\ for\ spouses|caving\ voucher\ benefit\ for\ partners|caving\ voucher\ benefits\ for\ partners|caving\ voucher\ benefit\ for\ families|caving\ voucher\ benefits\ for\ families|caving\ voucher\ benefit\ for\ dependents|caving\ voucher\ benefits\ for\ dependents|caving\ voucher\ benefit\ card|caving\ voucher\ benefits\ card|caving\ voucher\ benefit\ pass|caving\ voucher\ benefits\ pass|caving\ voucher\ benefit\ access|caving\ voucher\ benefits\ access|caving\ voucher\ benefit\ entry|caving\ voucher\ benefits\ entry|caving\ voucher\ benefit\ \$1000|caving\ voucher\ benefits\ \$1000|caving\ voucher\ benefit\ worth\ \$1000|caving\ voucher\ benefits\ worth\ \$1000|caving\ voucher\ benefit\ up\ to\ \$1000|caving\ voucher\ benefits\ up\ to\ \$1000|caving\ voucher\ benefit\ \$125|caving\ voucher\ benefits\ \$125|caving\ voucher\ benefit\ \$175|caving\ voucher\ benefits\ \$175|caving\ voucher\ benefit\ for\ grandparents|caving\ voucher\ benefits\ for\ grandparents|caving\ voucher\ benefit\ for\ toddlers|caving\ voucher\ benefits\ for\ toddlers|caving\ voucher\ benefit\ for\ infants|caving\ voucher\ benefits\ for\ infants|caving\ voucher\ benefit\ for\ babies|caving\ voucher\ benefits\ for\ babies|caving\ voucher\ benefit\ for\ teens|caving\ voucher\ benefits\ for\ teens|caving\ voucher\ benefit\ for\ teenagers|caving\ voucher\ benefits\ for\ teenagers|caving\ voucher\ benefit\ for\ adults|caving\ voucher\ benefits\ for\ adults|caving\ voucher\ benefit\ for\ women|caving\ voucher\ benefits\ for\ women|caving\ voucher\ benefit\ for\ men|caving\ voucher\ benefits\ for\ men|caving\ voucher\ benefit\ for\ girls|caving\ voucher\ benefits\ for\ girls|caving\ voucher\ benefit\ for\ boys|caving\ voucher\ benefits\ for\ boys|caving\ voucher\ benefit\ ticket|caving\ voucher\ benefits\ ticket|caving\ voucher\ benefits\ voucher|caving\ voucher\ benefit\ membership|caving\ voucher\ benefits\ membership|caving\ voucher\ benefit\ subscription|caving\ voucher\ benefits\ subscription|caving\ voucher\ benefit\ \$1500|caving\ voucher\ benefits\ \$1500|caving\ voucher\ benefit\ worth\ \$1500|caving\ voucher\ benefits\ worth\ \$1500|caving\ voucher\ benefit\ up\ to\ \$1500|caving\ voucher\ benefits\ up\ to\ \$1500|caving\ voucher\ benefit\ \$225|caving\ voucher\ benefits\ \$225|caving\ voucher\ benefit\ \$275|caving\ voucher\ benefits\ \$275|caving\ voucher\ benefit\ is\ included|caving\ voucher\ benefits\ are\ included|caving\ voucher\ benefit\ is\ provided|caving\ voucher\ benefits\ are\ provided|caving\ voucher\ benefit\ \-\ included|caving\ voucher\ benefits\ \-\ included|caving\ voucher\ benefit\ \-\ provided|caving\ voucher\ benefits\ \-\ provided|a\ monthly\ caving\ voucher\ benefit|a\ monthly\ caving\ voucher\ benefits|the\ monthly\ caving\ voucher\ benefit|caving\ voucher\ benefit\ per\ month|caving\ voucher\ benefits\ per\ month|caving\ voucher\ benefit\ per\ year|caving\ voucher\ benefits\ per\ year|caving\ voucher\ benefit\ \(worth\ \$100\)|caving\ voucher\ benefits\ \(worth\ \$100\)|caving\ voucher\ benefit\ \&\ more|caving\ voucher\ benefits\ \&\ more|caving\ voucher\ benefit\ from\ day\ one|caving\ voucher\ benefits\ from\ day\ one|caving\ voucher\ benefit\ for\ every\ employee|caving\ voucher\ benefits\ for\ every\ employee|caving\ voucher\ benefit\ for\ each\ employee|caving\ voucher\ benefits\ for\ each\ employee|caving\ voucher\ benefit\ for\ every\ worker|caving\ voucher\ benefits\ for\ every\ worker|caving\ voucher\ benefit\ for\ each\ worker|caving\ voucher\ benefits\ for\ each\ worker|caving\ voucher\ benefit\ for\ employee|caving\ voucher\ benefits\ for\ employee|caving\ voucher\ benefit\ for\ worker|caving\ voucher\ benefits\ for\ worker|caving\ voucher\ benefit\ for\ all\ the\ staff|caving\ voucher\ benefits\ for\ all\ the\ staff|caving\ voucher\ benefit\ for\ all\ the\ employees|caving\ voucher\ benefits\ for\ all\ the\ employees|caving\ voucher\ benefit\ perks|caving\ voucher\ benefits\ perks|caving\ voucher\ benefit\ weekly|caving\ voucher\ benefits\ weekly|caving\ voucher\ benefit\ \$700|caving\ voucher\ benefits\ \$700|caving\ voucher\ benefit\ \$500|caving\ voucher\ benefits\ \$500|caving\ voucher\ benefit\ worth\ \$950|caving\ voucher\ benefits\ worth\ \$950|caving\ voucher\ benefit\ worth\ \$700|caving\ voucher\ benefits\ worth\ \$700|caving\ voucher\ benefit\ up\ to\ \$700|caving\ voucher\ benefits\ up\ to\ \$700|caving\ voucher\ benefit\ for\ sons|caving\ voucher\ benefits\ for\ sons|caving\ voucher\ benefit\ for\ daughters|caving\ voucher\ benefits\ for\ daughters|caving\ voucher\ benefit\ for\ siblings|caving\ voucher\ benefits\ for\ siblings|caving\ voucher\ benefit\ for\ brothers|caving\ voucher\ benefits\ for\ brothers|caving\ voucher\ benefit\ for\ sisters|caving\ voucher\ benefits\ for\ sisters|caving\ voucher\ benefit\ for\ husbands|caving\ voucher\ benefits\ for\ husbands|caving\ voucher\ benefit\ for\ wives|caving\ voucher\ benefits\ for\ wives|caving\ voucher\ benefit\ for\ grandchildren|caving\ voucher\ benefits\ for\ grandchildren|caving\ voucher\ benefit\ for\ nieces|caving\ voucher\ benefits\ for\ nieces|caving\ voucher\ benefit\ for\ nephews|caving\ voucher\ benefits\ for\ nephews|caving\ voucher\ benefit\ for\ uncles|caving\ voucher\ benefits\ for\ uncles|caving\ voucher\ benefit\ for\ aunts|caving\ voucher\ benefits\ for\ aunts|caving\ voucher\ benefit\ for\ cousins|caving\ voucher\ benefits\ for\ cousins|caving\ voucher\ benefit\ wallet|caving\ voucher\ benefits\ wallet|caving\ voucher\ benefit\ gift|caving\ voucher\ benefits\ gift|caving\ voucher\ benefit\ coupon|caving\ voucher\ benefits\ coupon|caving\ voucher\ benefit\ deal|caving\ voucher\ benefits\ deal|caving\ voucher\ benefit\ credit\ card|caving\ voucher\ benefits\ credit\ card|caving\ voucher\ benefit\ gift\ card|caving\ voucher\ benefits\ gift\ card|caving\ voucher\ benefit\ \$2000|caving\ voucher\ benefits\ \$2000|caving\ voucher\ benefit\ worth\ \$2000|caving\ voucher\ benefits\ worth\ \$2000|caving\ voucher\ benefit\ up\ to\ \$2000|caving\ voucher\ benefits\ up\ to\ \$2000|caving\ voucher\ benefit\ \$325|caving\ voucher\ benefits\ \$325|caving\ voucher\ benefit\ \$375|caving\ voucher\ benefits\ \$375|caving\ voucher\ benefit…|caving\ voucher\ benefits…|caving\ voucher\ benefit\ …|caving\ voucher\ benefits\ …|caving\ voucher\ benefit\-|caving\ voucher\ benefits\-|caving\ voucher\ benefit\ \-|caving\ voucher\ benefits\ \-|caving\ voucher\ benefit–|caving\ voucher\ benefits–|caving\ voucher\ benefit—|caving\ voucher\ benefits—|caving\ voucher\ benefit\ wallet\ for\ employees|caving\ voucher\ benefits\ wallet\ for\ employees|caving\ voucher\ benefit\ wallet\ for\ staff|caving\ voucher\ benefits\ wallet\ for\ staff|caving\ voucher\ benefit\ for\ in\-laws|caving\ voucher\ benefits\ for\ in\-laws|caving\ voucher\ benefit\ for\ stepchildren|caving\ voucher\ benefits\ for\ stepchildren|caving\ voucher\ benefit\ for\ stepkids|caving\ voucher\ benefits\ for\ stepkids|caving\ voucher\ benefit\ for\ foster\ children|caving\ voucher\ benefits\ for\ foster\ children|caving\ voucher\ benefit\ for\ adopted\ children|caving\ voucher\ benefits\ for\ adopted\ children|caving\ voucher\ benefit\ for\ godchildren|caving\ voucher\ benefits\ for\ godchildren|caving\ voucher\ benefit\ for\ grandsons|caving\ voucher\ benefits\ for\ grandsons|caving\ voucher\ benefit\ for\ granddaughters|caving\ voucher\ benefits\ for\ granddaughters|caving\ voucher\ benefit\ for\ great\-grandchildren|caving\ voucher\ benefits\ for\ great\-grandchildren|caving\ voucher\ benefit\ for\ parents\-in\-law|caving\ voucher\ benefits\ for\ parents\-in\-law|caving\ voucher\ benefit\ for\ mothers\-in\-law|caving\ voucher\ benefits\ for\ mothers\-in\-law|caving\ voucher\ benefit\ for\ fathers\-in\-law|caving\ voucher\ benefits\ for\ fathers\-in\-law|caving\ voucher\ benefit\ for\ sisters\-in\-law|caving\ voucher\ benefits\ for\ sisters\-in\-law|caving\ voucher\ benefit\ for\ brothers\-in\-law|caving\ voucher\ benefits\ for\ brothers\-in\-law|caving\ voucher\ benefit\ check|caving\ voucher\ benefits\ check|caving\ voucher\ benefit\ payout|caving\ voucher\ benefits\ payout|caving\ voucher\ benefit\ app|caving\ voucher\ benefits\ app|caving\ voucher\ benefit\ portal|caving\ voucher\ benefits\ portal|caving\ voucher\ benefit\ account|caving\ voucher\ benefits\ account|caving\ voucher\ benefit\ balance|caving\ voucher\ benefits\ balance|caving\ voucher\ benefit\ \$2500|caving\ voucher\ benefits\ \$2500|caving\ voucher\ benefit\ worth\ \$2500|caving\ voucher\ benefits\ worth\ \$2500|caving\ voucher\ benefit\ up\ to\ \$2500|caving\ voucher\ benefits\ up\ to\ \$2500|caving\ voucher\ benefit\ \$100|caving\ voucher\ benefits\ \$100|caving\ voucher\ benefit\ \$425|caving\ voucher\ benefits\ \$425|caving\ voucher\ benefit\ \$475|caving\ voucher\ benefits\ \$475|caving\ voucher\ benefit\ each\ month|caving\ voucher\ benefits\ each\ month|caving\ voucher\ benefit\ every\ month|caving\ voucher\ benefits\ every\ month|caving\ voucher\ benefit\ each\ year|caving\ voucher\ benefits\ each\ year|caving\ voucher\ benefit\ every\ year|caving\ voucher\ benefits\ every\ year|caving\ voucher\ benefit\ each\ week|caving\ voucher\ benefits\ each\ week|caving\ voucher\ benefit\ every\ week|caving\ voucher\ benefits\ every\ week|caving\ voucher\ benefit\ each\ day|caving\ voucher\ benefits\ each\ day|caving\ voucher\ benefit\ every\ day|caving\ voucher\ benefits\ every\ day|caving\ voucher\ benefit\ per\ week|caving\ voucher\ benefits\ per\ week|caving\ voucher\ benefit\ per\ day|caving\ voucher\ benefits\ per\ day|caving\ voucher\ benefit;|caving\ voucher\ benefits;|caving\ voucher\ benefit,|caving\ voucher\ benefits,|caving\ voucher\ benefit\ check\ for\ employees|caving\ voucher\ benefits\ check\ for\ employees|caving\ voucher\ benefit\ account\ for\ staff|caving\ voucher\ benefits\ account\ for\ staff|free\ caving\ voucher\ benefits\ for\ all\ staff|free\ caving\ voucher\ benefit\ for\ all\ employees|free\ caving\ voucher\ benefits\ for\ all\ employees|free\ caving\ voucher\ benefits\ for\ team|free\ caving\ voucher\ benefit\ for\ volunteers|free\ caving\ voucher\ benefits\ for\ volunteers|free\ caving\ voucher\ benefit\ for\ workers|free\ caving\ voucher\ benefits\ for\ workers|free\ caving\ voucher\ benefit\ for\ everyone|free\ caving\ voucher\ benefits\ for\ everyone|free\ caving\ voucher\ benefit\ for\ team\ members|free\ caving\ voucher\ benefits\ for\ team\ members|free\ caving\ voucher\ benefit\ for\ colleagues|free\ caving\ voucher\ benefits\ for\ colleagues|includes\ caving\ voucher\ benefit\ for\ staff|includes\ caving\ voucher\ benefits\ for\ staff|includes\ caving\ voucher\ benefit\ for\ employees|includes\ caving\ voucher\ benefits\ for\ employees|includes\ caving\ voucher\ benefit\ for\ all\ staff|includes\ caving\ voucher\ benefits\ for\ all\ staff|includes\ caving\ voucher\ benefit\ for\ all\ employees|includes\ caving\ voucher\ benefits\ for\ all\ employees|includes\ caving\ voucher\ benefit\ for\ team|includes\ caving\ voucher\ benefits\ for\ team|includes\ caving\ voucher\ benefit\ for\ volunteers|includes\ caving\ voucher\ benefits\ for\ volunteers|includes\ caving\ voucher\ benefit\ for\ workers|includes\ caving\ voucher\ benefits\ for\ workers|includes\ caving\ voucher\ benefit\ for\ everyone|includes\ caving\ voucher\ benefits\ for\ everyone|includes\ caving\ voucher\ benefit\ for\ team\ members|includes\ caving\ voucher\ benefits\ for\ team\ members|includes\ caving\ voucher\ benefit\ for\ colleagues|includes\ caving\ voucher\ benefits\ for\ colleagues|with\ caving\ voucher\ benefit\ for\ staff|with\ caving\ voucher\ benefits\ for\ staff|with\ caving\ voucher\ benefit\ for\ employees|with\ caving\ voucher\ benefits\ for\ employees|with\ caving\ voucher\ benefit\ for\ all\ staff|with\ caving\ voucher\ benefits\ for\ all\ staff|with\ caving\ voucher\ benefit\ for\ all\ employees|with\ caving\ voucher\ benefits\ for\ all\ employees|with\ caving\ voucher\ benefit\ for\ team|with\ caving\ voucher\ benefits\ for\ team|with\ caving\ voucher\ benefit\ for\ volunteers|with\ caving\ voucher\ benefits\ for\ volunteers|with\ caving\ voucher\ benefit\ for\ workers|with\ caving\ voucher\ benefits\ for\ workers|with\ caving\ voucher\ benefit\ for\ everyone|with\ caving\ voucher\ benefits\ for\ everyone|with\ caving\ voucher\ benefit\ for\ team\ members|with\ caving\ voucher\ benefits\ for\ team\ members|with\ caving\ voucher\ benefit\ for\ colleagues|with\ caving\ voucher\ benefits\ for\ colleagues|our\ caving\ voucher\ benefits\ for\ employees|our\ caving\ voucher\ benefit\ for\ all\ staff|our\ caving\ voucher\ benefits\ for\ all\ staff|our\ caving\ voucher\ benefit\ for\ all\ employees|our\ caving\ voucher\ benefits\ for\ all\ employees|our\ caving\ voucher\ benefits\ for\ team|our\ caving\ voucher\ benefit\ for\ volunteers|our\ caving\ voucher\ benefits\ for\ volunteers|our\ caving\ voucher\ benefit\ for\ workers|our\ caving\ voucher\ benefits\ for\ workers|our\ caving\ voucher\ benefit\ for\ everyone|our\ caving\ voucher\ benefits\ for\ everyone|our\ caving\ voucher\ benefit\ for\ team\ members|our\ caving\ voucher\ benefits\ for\ team\ members|our\ caving\ voucher\ benefit\ for\ colleagues|our\ caving\ voucher\ benefits\ for\ colleagues|your\ caving\ voucher\ benefits\ for\ staff|your\ caving\ voucher\ benefit\ for\ employees|your\ caving\ voucher\ benefits\ for\ employees|your\ caving\ voucher\ benefit\ for\ all\ staff|your\ caving\ voucher\ benefits\ for\ all\ staff|your\ caving\ voucher\ benefit\ for\ all\ employees|your\ caving\ voucher\ benefits\ for\ all\ employees|your\ caving\ voucher\ benefit\ for\ team|your\ caving\ voucher\ benefits\ for\ team|your\ caving\ voucher\ benefit\ for\ volunteers|your\ caving\ voucher\ benefits\ for\ volunteers|your\ caving\ voucher\ benefit\ for\ workers|your\ caving\ voucher\ benefits\ for\ workers|your\ caving\ voucher\ benefit\ for\ everyone|your\ caving\ voucher\ benefits\ for\ everyone|your\ caving\ voucher\ benefit\ for\ team\ members|your\ caving\ voucher\ benefits\ for\ team\ members|your\ caving\ voucher\ benefit\ for\ colleagues|your\ caving\ voucher\ benefits\ for\ colleagues|caving\ voucher\ benefit\ for\ widows|caving\ voucher\ benefits\ for\ widows|caving\ voucher\ benefit\ for\ widowers|caving\ voucher\ benefits\ for\ widowers|caving\ voucher\ benefit\ for\ orphans|caving\ voucher\ benefits\ for\ orphans|caving\ voucher\ benefit\ for\ foster\ parents|caving\ voucher\ benefits\ for\ foster\ parents|caving\ voucher\ benefit\ for\ single\ parents|caving\ voucher\ benefits\ for\ single\ parents|caving\ voucher\ benefit\ for\ new\ parents|caving\ voucher\ benefits\ for\ new\ parents|caving\ voucher\ benefit\ for\ expecting\ mothers|caving\ voucher\ benefits\ for\ expecting\ mothers|caving\ voucher\ benefit\ for\ pregnant\ women|caving\ voucher\ benefits\ for\ pregnant\ women|caving\ voucher\ benefit\ helpline|caving\ voucher\ benefits\ helpline|caving\ voucher\ benefit\ hotline|caving\ voucher\ benefits\ hotline|caving\ voucher\ benefit\ center|caving\ voucher\ benefits\ center|caving\ voucher\ benefit\ centre|caving\ voucher\ benefits\ centre|caving\ voucher\ benefit\ office|caving\ voucher\ benefits\ office|caving\ voucher\ benefit\ desk|caving\ voucher\ benefits\ desk|caving\ voucher\ benefit\ line|caving\ voucher\ benefits\ line|caving\ voucher\ benefit\ \$3000|caving\ voucher\ benefits\ \$3000|caving\ voucher\ benefit\ worth\ \$3000|caving\ voucher\ benefits\ worth\ \$3000|caving\ voucher\ benefit\ up\ to\ \$3000|caving\ voucher\ benefits\ up\ to\ \$3000|caving\ voucher\ benefit\ \$525|caving\ voucher\ benefits\ \$525|caving\ voucher\ benefit\ \$575|caving\ voucher\ benefits\ \$575|caving\ voucher\ benefit\ twice\ a\ month|caving\ voucher\ benefits\ twice\ a\ month|caving\ voucher\ benefit\ twice\ a\ year|caving\ voucher\ benefits\ twice\ a\ year|caving\ voucher\ benefit\ once\ a\ month|caving\ voucher\ benefits\ once\ a\ month|caving\ voucher\ benefit\ once\ a\ year|caving\ voucher\ benefits\ once\ a\ year|caving\ voucher\ benefit\.\.|caving\ voucher\ benefits\.\.|free\ caving\-voucher\ benefit|free\ caving\-voucher\ benefits|includes\ caving\-voucher\ benefit|includes\ caving\-voucher\ benefits|with\ caving\-voucher\ benefit|with\ caving\-voucher\ benefits|our\ caving\-voucher\ benefit|our\ caving\-voucher\ benefits|your\ caving\-voucher\ benefit|your\ caving\-voucher\ benefits|a\ caving\-voucher\ benefits|the\ caving\-voucher\ benefit|monthly\ caving\-voucher\ benefit|monthly\ caving\-voucher\ benefits|annual\ caving\-voucher\ benefit|annual\ caving\-voucher\ benefits|generous\ caving\-voucher\ benefit|generous\ caving\-voucher\ benefits|paid\ caving\-voucher\ benefit|paid\ caving\-voucher\ benefits|caving\-voucher\ benefits\ for\ employees|caving\-voucher\ benefits\ for\ all\ staff|caving\-voucher\ benefits\ for\ all\ employees|caving\-voucher\ benefits\ for\ team|caving\-voucher\ benefit\ for\ volunteers|caving\-voucher\ benefits\ for\ volunteers|caving\-voucher\ benefit\ for\ workers|caving\-voucher\ benefits\ for\ workers|caving\-voucher\ benefit\ for\ everyone|caving\-voucher\ benefits\ for\ everyone|caving\-voucher\ benefit\ for\ team\ members|caving\-voucher\ benefits\ for\ team\ members|caving\-voucher\ benefit\ for\ colleagues|caving\-voucher\ benefits\ for\ colleagues|caving\-voucher\ benefit\ for\ contractors|caving\-voucher\ benefits\ for\ contractors|caving\-voucher\ benefit\ for\ interns|caving\-voucher\ benefits\ for\ interns|caving\-voucher\ benefit\ package|caving\-voucher\ benefits\ package|caving\-voucher\ benefit\ scheme|caving\-voucher\ benefits\ scheme|caving\-voucher\ benefit\ policy|caving\-voucher\ benefits\ policy|caving\-voucher\ benefit\ perk|caving\-voucher\ benefits\ perk|caving\-voucher\ benefit\ options|caving\-voucher\ benefits\ options|caving\ voucher\ benefit\ \$3500|caving\ voucher\ benefits\ \$3500|caving\ voucher\ benefit\ worth\ \$3500|caving\ voucher\ benefits\ worth\ \$3500|caving\ voucher\ benefit\ up\ to\ \$3500|caving\ voucher\ benefits\ up\ to\ \$3500|caving\ voucher\ benefit\ \$625|caving\ voucher\ benefits\ \$625|caving\ voucher\ benefit\ \$675|caving\ voucher\ benefits\ \$675|caving\ voucher\ benefit\ for\ stepparents|caving\ voucher\ benefits\ for\ stepparents|caving\ voucher\ benefit\ for\ stepmothers|caving\ voucher\ benefits\ for\ stepmothers|caving\ voucher\ benefit\ for\ stepfathers|caving\ voucher\ benefits\ for\ stepfathers|caving\ voucher\ benefit\ for\ godparents|caving\ voucher\ benefits\ for\ godparents|caving\ voucher\ benefit\ for\ godmothers|caving\ voucher\ benefits\ for\ godmothers|caving\ voucher\ benefit\ for\ godfathers|caving\ voucher\ benefits\ for\ godfathers|caving\ voucher\ benefit\ for\ boyfriends|caving\ voucher\ benefits\ for\ boyfriends|caving\ voucher\ benefit\ for\ girlfriends|caving\ voucher\ benefits\ for\ girlfriends|caving\ voucher\ benefit\ marketplace|caving\ voucher\ benefits\ marketplace|caving\ voucher\ benefit\ store|caving\ voucher\ benefits\ store|caving\ voucher\ benefit\ shop|caving\ voucher\ benefits\ shop|caving\ voucher\ benefit\ catalog|caving\ voucher\ benefits\ catalog|caving\ voucher\ benefit\ catalogue|caving\ voucher\ benefits\ catalogue|caving\ voucher\ benefit\ directory|caving\ voucher\ benefits\ directory|caving\ voucher\ benefit\ guide|caving\ voucher\ benefits\ guide|caving\ voucher\ benefit\ handbook|caving\ voucher\ benefits\ handbook|caving\ voucher\ benefit\ every\ other\ month|caving\ voucher\ benefits\ every\ other\ month|caving\ voucher\ benefit\ every\ other\ year|caving\ voucher\ benefits\ every\ other\ year|caving\ voucher\ benefit\ every\ other\ week|caving\ voucher\ benefits\ every\ other\ week|caving\ voucher\ benefit\ twice\ weekly|caving\ voucher\ benefits\ twice\ weekly|caving\ voucher\ benefit\ twice\ monthly|caving\ voucher\ benefits\ twice\ monthly|caving\ voucher\ benefit\ twice\ yearly|caving\ voucher\ benefits\ twice\ yearly|caving\ voucher\ benefit\ once\ weekly|caving\ voucher\ benefits\ once\ weekly|caving\ voucher\ benefits\.\.\.|"caving\ voucher\ benefit"|"caving\ voucher\ benefits"|'caving\ voucher\ benefit'|'caving\ voucher\ benefits'|“caving\ voucher\ benefit”|“caving\ voucher\ benefits”|‘caving\ voucher\ benefit’|‘caving\ voucher\ benefits’|\[caving\ voucher\ benefit\]|\[caving\ voucher\ benefits\]|\{caving\ voucher\ benefit\}|\{caving\ voucher\ benefits\}|«caving\ voucher\ benefit»|«caving\ voucher\ benefits»|\(caving\ voucher\ benefit|\(caving\ voucher\ benefits|\[caving\ voucher\ benefit|\[caving\ voucher\ benefits|caving​\ voucher\ benefit|caving​\ voucher\ benefits|caving\ voucher\ bene​fit|caving\ voucher\ bene​fits|caving‌\ voucher\ benefit|caving‌\ voucher\ benefits|caving\ voucher\ bene‌fit|caving\ voucher\ bene‌fits|caving‍\ voucher\ benefit|caving‍\ voucher\ benefits|caving\ voucher\ bene‍fit|caving\ voucher\ bene‍fits|caving­\ voucher\ benefit|caving­\ voucher\ benefits|caving\ voucher\ bene­fit|caving\ voucher\ bene­fits|caving⁠\ voucher\ benefit|caving⁠\ voucher\ benefits|caving\ voucher\ bene⁠fit|caving\ voucher\ bene⁠fits|caving﻿\ voucher\ benefit|caving﻿\ voucher\ benefits|caving\ voucher\ bene﻿fit|caving\ voucher\ bene﻿fits|caving\ voucher\ benefit\ \&\ perks|caving\ voucher\ benefits\ \&\ perks|caving\ voucher\ benefit\ \+\ perks|caving\ voucher\ benefits\ \+\ perks|caving\ voucher\ benefit\ \&\ benefits|caving\ voucher\ benefits\ \&\ benefits|caving\ voucher\ benefit\ \+\ benefits|caving\ voucher\ benefits\ \+\ benefits|caving\ voucher\ benefit\ \&\ extras|caving\ voucher\ benefits\ \&\ extras|caving\ voucher\ benefit\ \+\ extras|caving\ voucher\ benefits\ \+\ extras|plus\ caving\ voucher\ benefit|plus\ caving\ voucher\ benefits|plus\ caving\ voucher\ benefit\ program|plus\ caving\ voucher\ benefits\ program|also\ caving\ voucher\ benefit|also\ caving\ voucher\ benefits|also\ caving\ voucher\ benefit\ program|also\ caving\ voucher\ benefits\ program|our\ caving\ voucher\ benefit\ scheme|our\ caving\ voucher\ benefits\ scheme|our\ caving\ voucher\ benefit\ perk|our\ caving\ voucher\ benefits\ perk|your\ caving\ voucher\ benefits\ program|your\ caving\ voucher\ benefits\ plan|your\ caving\ voucher\ benefit\ package|your\ caving\ voucher\ benefits\ package|your\ caving\ voucher\ benefit\ scheme|your\ caving\ voucher\ benefits\ scheme|your\ caving\ voucher\ benefit\ perk|your\ caving\ voucher\ benefits\ perk|the\ caving\ voucher\ benefits\ program|the\ caving\ voucher\ benefits\ scheme|the\ caving\ voucher\ benefits\ perk|a\ caving\ voucher\ benefits\ scheme|a\ caving\ voucher\ benefits\ perk|free\ caving\ voucher\ benefit\ package|free\ caving\ voucher\ benefits\ package|free\ caving\ voucher\ benefit\ scheme|free\ caving\ voucher\ benefits\ scheme|free\ caving\ voucher\ benefit\ perk|free\ caving\ voucher\ benefits\ perk|staff\ caving\ voucher\ benefits\ program|staff\ caving\ voucher\ benefit\ plan|staff\ caving\ voucher\ benefits\ plan|staff\ caving\ voucher\ benefit\ package|staff\ caving\ voucher\ benefits\ package|staff\ caving\ voucher\ benefit\ scheme|staff\ caving\ voucher\ benefits\ scheme|staff\ caving\ voucher\ benefit\ perk|staff\ caving\ voucher\ benefits\ perk|employee\ caving\ voucher\ benefits\ plan|employee\ caving\ voucher\ benefit\ package|employee\ caving\ voucher\ benefits\ package|employee\ caving\ voucher\ benefit\ scheme|employee\ caving\ voucher\ benefits\ scheme|employee\ caving\ voucher\ benefit\ perk|employee\ caving\ voucher\ benefits\ perk|monthly\ caving\ voucher\ benefit\ scheme|monthly\ caving\ voucher\ benefits\ scheme|monthly\ caving\ voucher\ benefit\ perk|monthly\ caving\ voucher\ benefits\ perk|annual\ caving\ voucher\ benefits\ program|annual\ caving\ voucher\ benefits\ plan|annual\ caving\ voucher\ benefits\ package|annual\ caving\ voucher\ benefit\ scheme|annual\ caving\ voucher\ benefits\ scheme|annual\ caving\ voucher\ benefit\ perk|annual\ caving\ voucher\ benefits\ perk|generous\ caving\ voucher\ benefits\ plan|generous\ caving\ voucher\ benefits\ package|generous\ caving\ voucher\ benefit\ scheme|generous\ caving\ voucher\ benefits\ scheme|generous\ caving\ voucher\ benefit\ perk|generous\ caving\ voucher\ benefits\ perk|paid\ caving\ voucher\ benefit\ program|paid\ caving\ voucher\ benefits\ program|paid\ caving\ voucher\ benefit\ plan|paid\ caving\ voucher\ benefits\ plan|paid\ caving\ voucher\ benefit\ package|paid\ caving\ voucher\ benefits\ package|paid\ caving\ voucher\ benefit\ scheme|paid\ caving\ voucher\ benefits\ scheme|paid\ caving\ voucher\ benefit\ perk|paid\ caving\ voucher\ benefits\ perk|includes\ caving\ voucher\ benefits\ program|includes\ caving\ voucher\ benefit\ plan|includes\ caving\ voucher\ benefits\ plan|includes\ caving\ voucher\ benefit\ package|includes\ caving\ voucher\ benefits\ package|includes\ caving\ voucher\ benefit\ scheme|includes\ caving\ voucher\ benefits\ scheme|includes\ caving\ voucher\ benefit\ perk|includes\ caving\ voucher\ benefits\ perk|with\ caving\ voucher\ benefit\ program|with\ caving\ voucher\ benefits\ program|with\ caving\ voucher\ benefit\ plan|with\ caving\ voucher\ benefits\ plan|with\ caving\ voucher\ benefit\ package|with\ caving\ voucher\ benefits\ package|with\ caving\ voucher\ benefit\ scheme|with\ caving\ voucher\ benefits\ scheme|with\ caving\ voucher\ benefit\ perk|with\ caving\ voucher\ benefits\ perk|caving\ voucher\ benefit\ for\ fiances|caving\ voucher\ benefits\ for\ fiances|caving\ voucher\ benefit\ for\ fiancees|caving\ voucher\ benefits\ for\ fiancees|caving\ voucher\ benefit\ for\ roommates|caving\ voucher\ benefits\ for\ roommates|caving\ voucher\ benefit\ for\ housemates|caving\ voucher\ benefits\ for\ housemates|caving\ voucher\ benefit\ for\ neighbors|caving\ voucher\ benefits\ for\ neighbors|caving\ voucher\ benefit\ for\ neighbours|caving\ voucher\ benefits\ for\ neighbours|caving\ voucher\ benefit\ for\ guests|caving\ voucher\ benefits\ for\ guests|caving\ voucher\ benefit\ for\ visitors|caving\ voucher\ benefits\ for\ visitors|caving\ voucher\ benefit\ lounge|caving\ voucher\ benefits\ lounge|caving\ voucher\ benefit\ room|caving\ voucher\ benefits\ room|caving\ voucher\ benefit\ space|caving\ voucher\ benefits\ space|caving\ voucher\ benefit\ area|caving\ voucher\ benefits\ area|caving\ voucher\ benefit\ zone|caving\ voucher\ benefits\ zone|caving\ voucher\ benefit\ corner|caving\ voucher\ benefits\ corner|caving\ voucher\ benefit\ hub|caving\ voucher\ benefits\ hub|caving\ voucher\ benefit\ club|caving\ voucher\ benefits\ club|caving\ voucher\ benefit\ \$4000|caving\ voucher\ benefits\ \$4000|caving\ voucher\ benefit\ worth\ \$4000|caving\ voucher\ benefits\ worth\ \$4000|caving\ voucher\ benefit\ up\ to\ \$4000|caving\ voucher\ benefits\ up\ to\ \$4000|caving\ voucher\ benefit\ \$725|caving\ voucher\ benefits\ \$725|caving\ voucher\ benefit\ \$775|caving\ voucher\ benefits\ \$775|caving\ voucher\ benefit\ every\ fortnight|caving\ voucher\ benefits\ every\ fortnight|caving\ voucher\ benefit\ fortnightly|caving\ voucher\ benefits\ fortnightly|caving\ voucher\ benefit\ biweekly|caving\ voucher\ benefits\ biweekly|caving\ voucher\ benefit\ every\ two\ weeks|caving\ voucher\ benefits\ every\ two\ weeks|caving\ voucher\ benefit\ every\ two\ months|caving\ voucher\ benefits\ every\ two\ months|caving\ voucher\ benefit\~|caving\ voucher\ benefits\~|caving\ voucher\ benefit\*|caving\ voucher\ benefits\*|caving\ voucher\ benefit\ for\ landlords|caving\ voucher\ benefits\ for\ landlords|caving\ voucher\ benefit\ for\ landladies|caving\ voucher\ benefits\ for\ landladies|caving\ voucher\ benefit\ for\ tenants|caving\ voucher\ benefits\ for\ tenants|caving\ voucher\ benefit\ for\ renters|caving\ voucher\ benefits\ for\ renters|caving\ voucher\ benefit\ for\ homeowners|caving\ voucher\ benefits\ for\ homeowners|caving\ voucher\ benefit\ for\ residents|caving\ voucher\ benefits\ for\ residents|caving\ voucher\ benefit\ for\ occupants|caving\ voucher\ benefits\ for\ occupants|caving\ voucher\ benefit\ for\ dwellers|caving\ voucher\ benefits\ for\ dwellers|caving\ voucher\ benefit\ for\ lodgers|caving\ voucher\ benefits\ for\ lodgers|caving\ voucher\ benefit\ for\ boarders|caving\ voucher\ benefits\ for\ boarders|caving\ voucher\ benefit\ arena|caving\ voucher\ benefits\ arena|caving\ voucher\ benefit\ stadium|caving\ voucher\ benefits\ stadium|caving\ voucher\ benefit\ venue|caving\ voucher\ benefits\ venue|caving\ voucher\ benefit\ campus|caving\ voucher\ benefits\ campus|caving\ voucher\ benefit\ facility|caving\ voucher\ benefits\ facility|caving\ voucher\ benefit\ complex|caving\ voucher\ benefits\ complex|caving\ voucher\ benefit\ pavilion|caving\ voucher\ benefits\ pavilion|caving\ voucher\ benefit\ terrace|caving\ voucher\ benefits\ terrace|caving\ voucher\ benefit\ balcony|caving\ voucher\ benefits\ balcony|caving\ voucher\ benefit\ deck|caving\ voucher\ benefits\ deck|caving\ voucher\ benefit\ patio|caving\ voucher\ benefits\ patio|caving\ voucher\ benefit\ \$4500|caving\ voucher\ benefits\ \$4500|caving\ voucher\ benefit\ worth\ \$4500|caving\ voucher\ benefits\ worth\ \$4500|caving\ voucher\ benefit\ up\ to\ \$4500|caving\ voucher\ benefits\ up\ to\ \$4500|caving\ voucher\ benefit\ \$825|caving\ voucher\ benefits\ \$825|caving\ voucher\ benefit\ \$875|caving\ voucher\ benefits\ \$875|caving\ voucher\ benefit\ each\ quarter|caving\ voucher\ benefits\ each\ quarter|caving\ voucher\ benefit\ per\ quarter|caving\ voucher\ benefits\ per\ quarter|caving\ voucher\ benefit\ every\ semester|caving\ voucher\ benefits\ every\ semester|caving\ voucher\ benefit\ each\ semester|caving\ voucher\ benefits\ each\ semester|caving\ voucher\ benefit\ per\ semester|caving\ voucher\ benefits\ per\ semester|caving\ voucher\ benefit\ every\ trimester|caving\ voucher\ benefits\ every\ trimester|caving\ voucher\ benefit\^|caving\ voucher\ benefits\^|caving\ voucher\ benefit\#|caving\ voucher\ benefits\#|caving\ voucher\ benefit@|caving\ voucher\ benefits@|•caving\ voucher\ benefit|•caving\ voucher\ benefits|\*\ caving\ voucher\ benefit|\*\ caving\ voucher\ benefits|>\ caving\ voucher\ benefit|>\ caving\ voucher\ benefits|—\ caving\ voucher\ benefit|—\ caving\ voucher\ benefits|–\ caving\ voucher\ benefit|–\ caving\ voucher\ benefits|enjoy\ caving\ voucher\ benefit|enjoy\ caving\ voucher\ benefits|enjoy\ caving\ voucher\ benefit\ program|enjoy\ caving\ voucher\ benefits\ program|get\ caving\ voucher\ benefit|get\ caving\ voucher\ benefits|get\ caving\ voucher\ benefit\ program|get\ caving\ voucher\ benefits\ program|receive\ caving\ voucher\ benefit|receive\ caving\ voucher\ benefits|receive\ caving\ voucher\ benefit\ program|receive\ caving\ voucher\ benefits\ program|offering\ caving\ voucher\ benefit|offering\ caving\ voucher\ benefits|offering\ caving\ voucher\ benefit\ program|offering\ caving\ voucher\ benefits\ program|providing\ caving\ voucher\ benefit|providing\ caving\ voucher\ benefits|providing\ caving\ voucher\ benefit\ program|providing\ caving\ voucher\ benefits\ program|featuring\ caving\ voucher\ benefit|featuring\ caving\ voucher\ benefits|featuring\ caving\ voucher\ benefit\ program|featuring\ caving\ voucher\ benefits\ program|caving\ voucher\ benefit\ \&\ rewards|caving\ voucher\ benefits\ \&\ rewards|caving\ voucher\ benefit\ \+\ rewards|caving\ voucher\ benefits\ \+\ rewards|caving\ voucher\ benefit\ \&\ savings|caving\ voucher\ benefits\ \&\ savings|caving\ voucher\ benefit\ \+\ savings|caving\ voucher\ benefits\ \+\ savings|caving\ voucher\ benefit\ \&\ discounts|caving\ voucher\ benefits\ \&\ discounts|caving\ voucher\ benefit\ \+\ discounts|caving\ voucher\ benefits\ \+\ discounts|‹caving\ voucher\ benefit›|‹caving\ voucher\ benefits›|„caving\ voucher\ benefit“|„caving\ voucher\ benefits“|〈caving\ voucher\ benefit〉|〈caving\ voucher\ benefits〉|​caving\ voucher\ benefit|​caving\ voucher\ benefits|caving\ voucher\ benefit​|caving\ voucher\ benefits​|⁠caving\ voucher\ benefit|⁠caving\ voucher\ benefits|caving\ voucher\ benefit⁠|caving\ voucher\ benefits⁠|﻿caving\ voucher\ benefit|﻿caving\ voucher\ benefits|caving\ voucher\ benefit﻿|caving\ voucher\ benefits﻿|great\ caving\ voucher\ benefit|great\ caving\ voucher\ benefits|great\ caving\ voucher\ benefit\ program|discounted\ caving\ voucher\ benefit|discounted\ caving\ voucher\ benefits|discounted\ caving\ voucher\ benefit\ program|employer\-paid\ caving\ voucher\ benefit|employer\-paid\ caving\ voucher\ benefits|employer\-paid\ caving\ voucher\ benefit\ program|company\-paid\ caving\ voucher\ benefit|company\-paid\ caving\ voucher\ benefits|company\-paid\ caving\ voucher\ benefit\ program|exclusive\ caving\ voucher\ benefit|exclusive\ caving\ voucher\ benefits|exclusive\ caving\ voucher\ benefit\ program|premium\ caving\ voucher\ benefit|premium\ caving\ voucher\ benefits|premium\ caving\ voucher\ benefit\ program|caving\ voucher\ benefit\ after\ probation|caving\ voucher\ benefits\ after\ probation|caving\ voucher\ benefit\ for\ part\-time\ employees|caving\ voucher\ benefits\ for\ part\-time\ employees|caving\ voucher\ benefit\ for\ full\-time\ employees|caving\ voucher\ benefits\ for\ full\-time\ employees|caving\ voucher\ benefit\?\?|caving\ voucher\ benefits\?\?|caving\ voucher\ benefits!\?|caving\ voucher\ benefit\ for\ customers|caving\ voucher\ benefits\ for\ customers|caving\ voucher\ benefit\ for\ clients|caving\ voucher\ benefits\ for\ clients|caving\ voucher\ benefits\ for\ members|caving\ voucher\ benefit\ for\ subscribers|caving\ voucher\ benefits\ for\ subscribers|caving\ voucher\ benefit\ for\ patrons|caving\ voucher\ benefits\ for\ patrons|caving\ voucher\ benefit\ for\ shoppers|caving\ voucher\ benefits\ for\ shoppers|caving\ voucher\ benefit\ for\ buyers|caving\ voucher\ benefits\ for\ buyers|caving\ voucher\ benefit\ for\ users|caving\ voucher\ benefits\ for\ users|caving\ voucher\ benefit\ studio|caving\ voucher\ benefits\ studio|caving\ voucher\ benefit\ gymnasium|caving\ voucher\ benefits\ gymnasium|caving\ voucher\ benefit\ courtyard|caving\ voucher\ benefits\ courtyard|caving\ voucher\ benefit\ garden|caving\ voucher\ benefits\ garden|caving\ voucher\ benefit\ rooftop|caving\ voucher\ benefits\ rooftop|caving\ voucher\ benefit\ clubhouse|caving\ voucher\ benefits\ clubhouse|caving\ voucher\ benefit\ lodge|caving\ voucher\ benefits\ lodge|caving\ voucher\ benefit\ resort|caving\ voucher\ benefits\ resort|caving\ voucher\ benefit\ \$5000|caving\ voucher\ benefits\ \$5000|caving\ voucher\ benefit\ worth\ \$5000|caving\ voucher\ benefits\ worth\ \$5000|caving\ voucher\ benefit\ up\ to\ \$5000|caving\ voucher\ benefits\ up\ to\ \$5000|caving\ voucher\ benefit\ \$925|caving\ voucher\ benefits\ \$925|caving\ voucher\ benefit\ \$975|caving\ voucher\ benefits\ \$975|caving\ voucher\ benefit\ per\ annum|caving\ voucher\ benefits\ per\ annum|caving\ voucher\ benefit\ each\ trimester|caving\ voucher\ benefits\ each\ trimester|caving\ voucher\ benefit\ per\ trimester|caving\ voucher\ benefits\ per\ trimester|caving\ voucher\ benefit\ every\ academic\ year|caving\ voucher\ benefits\ every\ academic\ year|caving\ voucher\ benefit\ each\ academic\ year|caving\ voucher\ benefits\ each\ academic\ year|claim\ caving\ voucher\ benefit|claim\ caving\ voucher\ benefits|redeem\ caving\ voucher\ benefit|redeem\ caving\ voucher\ benefits|unlock\ caving\ voucher\ benefit|unlock\ caving\ voucher\ benefits|access\ caving\ voucher\ benefit|access\ caving\ voucher\ benefits|explore\ caving\ voucher\ benefit|explore\ caving\ voucher\ benefits|discover\ caving\ voucher\ benefit|discover\ caving\ voucher\ benefits|caving\ voucher\ benefit\ \&\ bonuses|caving\ voucher\ benefits\ \&\ bonuses|caving\ voucher\ benefit\ \+\ bonuses|caving\ voucher\ benefits\ \+\ bonuses|caving\ voucher\ benefit\ \&\ offers|caving\ voucher\ benefits\ \&\ offers|caving\ voucher\ benefit\ \+\ offers|caving\ voucher\ benefits\ \+\ offers|caving\ voucher\ benefit\ \&\ deals|caving\ voucher\ benefits\ \&\ deals|caving\ voucher\ benefit\ \+\ deals|caving\ voucher\ benefits\ \+\ deals|《caving\ voucher\ benefit》|《caving\ voucher\ benefits》|「caving\ voucher\ benefit」|「caving\ voucher\ benefits」|【caving\ voucher\ benefit】|【caving\ voucher\ benefits】|caving\ voucher\ benefit%|caving\ voucher\ benefits%|amazing\ caving\ voucher\ benefit|amazing\ caving\ voucher\ benefits|amazing\ caving\ voucher\ benefit\ program|wonderful\ caving\ voucher\ benefit|wonderful\ caving\ voucher\ benefits|wonderful\ caving\ voucher\ benefit\ program|outstanding\ caving\ voucher\ benefit|outstanding\ caving\ voucher\ benefits|outstanding\ caving\ voucher\ benefit\ program|exceptional\ caving\ voucher\ benefit|exceptional\ caving\ voucher\ benefits|exceptional\ caving\ voucher\ benefit\ program|special\ caving\ voucher\ benefit|special\ caving\ voucher\ benefits|special\ caving\ voucher\ benefit\ program|unique\ caving\ voucher\ benefit|unique\ caving\ voucher\ benefits|unique\ caving\ voucher\ benefit\ program|\$200\ caving\ voucher\ benefit|\$200\ caving\ voucher\ benefits|\$500\ caving\ voucher\ benefit|\$500\ caving\ voucher\ benefits|caving\ voucher\ benefit\ up\ to\ \$500|caving\ voucher\ benefits\ up\ to\ \$500|caving\ voucher\ benefit\ on\ fridays|caving\ voucher\ benefits\ on\ fridays|caving\ voucher\ benefit\ on\ weekends|caving\ voucher\ benefits\ on\ weekends|caving\ voucher\ benefit\ every\ friday|caving\ voucher\ benefit\ each\ friday|caving\ voucher\ benefit\ for\ athletes|caving\ voucher\ benefits\ for\ athletes|caving\ voucher\ benefit\ for\ players|caving\ voucher\ benefits\ for\ players|caving\ voucher\ benefit\ for\ coaches|caving\ voucher\ benefits\ for\ coaches|caving\ voucher\ benefit\ for\ referees|caving\ voucher\ benefits\ for\ referees|caving\ voucher\ benefit\ for\ spectators|caving\ voucher\ benefits\ for\ spectators|caving\ voucher\ benefit\ for\ fans|caving\ voucher\ benefits\ for\ fans|caving\ voucher\ benefit\ for\ supporters|caving\ voucher\ benefits\ for\ supporters|caving\ voucher\ benefit\ field|caving\ voucher\ benefits\ field|caving\ voucher\ benefit\ court|caving\ voucher\ benefits\ court|caving\ voucher\ benefit\ pitch|caving\ voucher\ benefits\ pitch|caving\ voucher\ benefit\ rink|caving\ voucher\ benefits\ rink|caving\ voucher\ benefit\ pool|caving\ voucher\ benefits\ pool|caving\ voucher\ benefit\ track|caving\ voucher\ benefits\ track|caving\ voucher\ benefit\ trail|caving\ voucher\ benefits\ trail|caving\ voucher\ benefit\ beach|caving\ voucher\ benefits\ beach|caving\ voucher\ benefit\ \$5500|caving\ voucher\ benefits\ \$5500|caving\ voucher\ benefit\ worth\ \$5500|caving\ voucher\ benefits\ worth\ \$5500|caving\ voucher\ benefit\ up\ to\ \$5500|caving\ voucher\ benefits\ up\ to\ \$5500|caving\ voucher\ benefit\ \$1025|caving\ voucher\ benefits\ \$1025|caving\ voucher\ benefit\ \$1075|caving\ voucher\ benefits\ \$1075|caving\ voucher\ benefit\ each\ season|caving\ voucher\ benefits\ each\ season|caving\ voucher\ benefit\ per\ season|caving\ voucher\ benefits\ per\ season|caving\ voucher\ benefit\ every\ term|caving\ voucher\ benefits\ every\ term|caving\ voucher\ benefit\ each\ term|caving\ voucher\ benefits\ each\ term|caving\ voucher\ benefit\ per\ term|caving\ voucher\ benefits\ per\ term|join\ caving\ voucher\ benefit|join\ caving\ voucher\ benefits|try\ caving\ voucher\ benefit|try\ caving\ voucher\ benefits|book\ caving\ voucher\ benefit|book\ caving\ voucher\ benefits|reserve\ caving\ voucher\ benefit|reserve\ caving\ voucher\ benefits|schedule\ caving\ voucher\ benefit|schedule\ caving\ voucher\ benefits|attend\ caving\ voucher\ benefit|attend\ caving\ voucher\ benefits|caving\ voucher\ benefit\ \&\ prizes|caving\ voucher\ benefits\ \&\ prizes|caving\ voucher\ benefit\ \+\ prizes|caving\ voucher\ benefits\ \+\ prizes|caving\ voucher\ benefit\ \&\ gifts|caving\ voucher\ benefits\ \&\ gifts|caving\ voucher\ benefit\ \+\ gifts|caving\ voucher\ benefits\ \+\ gifts|caving\ voucher\ benefit\ \&\ treats|caving\ voucher\ benefits\ \&\ treats|caving\ voucher\ benefit\ \+\ treats|caving\ voucher\ benefits\ \+\ treats|〔caving\ voucher\ benefit〕|〔caving\ voucher\ benefits〕|『caving\ voucher\ benefit』|『caving\ voucher\ benefits』|caving\ voucher\ benefit_|caving\ voucher\ benefits_|caving\ voucher\ benefit>|caving\ voucher\ benefits>|our\ weekly\ caving\ voucher\ benefit|our\ weekly\ caving\ voucher\ benefits|our\ monthly\ caving\ voucher\ benefit|our\ monthly\ caving\ voucher\ benefits|caving\ voucher\ benefits\ of\ \$75|weekly\ caving\ voucher\ benefits\ package|caving\ voucher\ benefit\ for\ casual\ staff|caving\ voucher\ benefits\ for\ casual\ staff|caving\ voucher\ benefit\ for\ agency\ staff|caving\ voucher\ benefits\ for\ agency\ staff|caving\ voucher\ benefit\ for\ associates|caving\ voucher\ benefits\ for\ associates|caving\ voucher\ benefit\ for\ consultants|caving\ voucher\ benefits\ for\ consultants|caving\ voucher\ benefit\ for\ bar\ staff|caving\ voucher\ benefits\ for\ bar\ staff|caving\ voucher\ benefit\ for\ leadership|caving\ voucher\ benefits\ for\ leadership|caving\ voucher\ benefit\ for\ supervisors|caving\ voucher\ benefits\ for\ supervisors|caving\ voucher\ benefit\ of\ 200\ dollars|caving\ voucher\ benefits\ of\ 200\ dollars|caving\ voucher\ benefit\ for\ employees\ only|caving\ voucher\ benefits\ for\ employees\ only|caving\ voucher\ benefit\ up\ to\ \$50|caving\ voucher\ benefits\ up\ to\ \$50|caving\ voucher\ benefit\ \$50|caving\ voucher\ benefits\ \$50|caving\ voucher\ benefit\ \-\ free|caving\ voucher\ benefits\ \-\ free|caving\ voucher\ benefit\ starting\ now|caving\ voucher\ benefits\ starting\ now|unlimited\ caving\ voucher\ benefit|unlimited\ caving\ voucher\ benefits|unlimited\ caving\ voucher\ benefit\ program|full\ caving\ voucher\ benefit|full\ caving\ voucher\ benefits|full\ caving\ voucher\ benefit\ program|comprehensive\ caving\ voucher\ benefit|comprehensive\ caving\ voucher\ benefits|comprehensive\ caving\ voucher\ benefit\ program|onsite\ caving\ voucher\ benefit|onsite\ caving\ voucher\ benefits|onsite\ caving\ voucher\ benefit\ program|on\-site\ caving\ voucher\ benefit|on\-site\ caving\ voucher\ benefits|on\-site\ caving\ voucher\ benefit\ program|caving\ voucher\ benefit\ programme|caving\ voucher\ benefits\ programme|caving\ voucher\ benefit\ programmes|caving\ voucher\ benefit\ \(annual\)|caving\ voucher\ benefits\ \(annual\)|caving\ voucher\ benefit\ covered|caving\ voucher\ benefits\ covered|caving\ voucher\ benefit\ upon\ joining|caving\ voucher\ benefits\ upon\ joining|caving\ voucher\ benefit\ on\ joining|caving\ voucher\ benefit\ when\ you\ join|caving\ voucher\ benefit\ program:|caving\ voucher\ benefit\ program\?|caving\ voucher\ benefits\ program:|\*\*caving\ voucher\ benefit\ program\*\*|\*caving\ voucher\ benefit\ program\*|caving\ voucher\ benefit\ deals|caving\ voucher\ benefit\ offers|caving\ voucher\ benefits\ deals|caving\ voucher\ benefits\ offers|caving\ voucher\ benefit\ included\?|caving\ voucher\ benefits\ included\?|caving\ voucher\ benefit\ guaranteed|caving\ voucher\ benefits\ guaranteed|caving\ voucher\ benefit\ on\ us|caving\ voucher\ benefits\ on\ us|caving\ voucher\ benefit\ too|caving\ voucher\ benefits\ too|caving\ voucher\ benefit\ in\ pay|caving\ voucher\ benefits\ in\ pay|caving\ voucher\ benefit\ \(level\ 2\)|caving\ voucher\ benefits\ \(level\ 2\)|caving\ voucher\ benefit\ level\ 2|caving\ voucher\ benefits\ level\ 2|caving\ voucher\ benefit\ \(level\ 3\)|caving\ voucher\ benefit\ level\ 3|caving\ voucher\ benefit\ \(optional\)|caving\ voucher\ benefits\ \(optional\)|caving\ voucher\ benefit\ \(voluntary\)|caving\ voucher\ benefits\ \(voluntary\)|caving\ voucher\ benefit\ \(elective\)|caving\ voucher\ benefits\ \(elective\)|caving\ voucher\ benefit\ \(extra\)|caving\ voucher\ benefits\ \(extra\)|caving\ voucher\ benefit\ \(bonus\)|caving\ voucher\ benefits\ \(bonus\)|caving\ voucher\ benefit\ \(additional\)|caving\ voucher\ benefits\ \(additional\)|caving\ voucher\ benefit\ \(available\)|caving\ voucher\ benefits\ \(available\)|caving\ voucher\ benefit\ \(offered\)|caving\ voucher\ benefits\ \(offered\)|caving\ voucher\ benefit\ \(provided\)|caving\ voucher\ benefits\ \(provided\)|caving\ voucher\ benefit\ \(complimentary\)|caving\ voucher\ benefits\ \(complimentary\)|caving\ voucher\ benefit\ \(free\ of\ charge\)|caving\ voucher\ benefits\ \(free\ of\ charge\)|caving\ voucher\ benefit\ \(at\ no\ cost\)|caving\ voucher\ benefits\ \(at\ no\ cost\)|caving\ voucher\ benefit\ \(where\ applicable\)|caving\ voucher\ benefits\ \(where\ applicable\)|caving\ voucher\ benefit\ \(subject\ to\ availability\)|caving\ voucher\ benefits\ \(subject\ to\ availability\)|caving\ voucher\ benefit\ \(terms\ apply\)|caving\ voucher\ benefits\ \(terms\ apply\)|caving\ voucher\ benefit\ optional|caving\ voucher\ benefits\ optional|optional\ caving\ voucher\ benefit|optional\ caving\ voucher\ benefits|caving\ voucher\ optional\ benefit|caving\ voucher\ optional\ benefits|caving\ voucher\ benefit\ as\ an\ extra|caving\ voucher\ benefits\ as\ an\ extra|caving\ voucher\ benefit\ as\ a\ bonus|caving\ voucher\ benefits\ as\ a\ bonus|caving\ voucher\ benefit\ where\ applicable|caving\ voucher\ benefits\ where\ applicable|caving\ voucher\ benefit\ subject\ to\ availability|caving\ voucher\ benefits\ subject\ to\ availability|caving\ voucher\ benefit\ terms\ apply|caving\ voucher\ benefits\ terms\ apply|caving\ voucher\ benefit\ at\ no\ extra\ cost|caving\ voucher\ benefits\ at\ no\ extra\ cost|caving\ voucher\ benefit\ free\ of\ charge|caving\ voucher\ benefits\ free\ of\ charge|caving\ voucher\ benefit\ at\ no\ charge|caving\ voucher\ benefits\ at\ no\ charge|caving\ voucher\ benefit\ as\ part\ of\ compensation|caving\ voucher\ benefits\ as\ part\ of\ compensation|caving\ voucher\ benefit\ available\ now|caving\ voucher\ benefits\ available\ now|caving\ voucher\ benefit\ to\ employees|caving\ voucher\ benefits\ to\ employees|caving\ voucher\ benefit\ offering|caving\ voucher\ benefits\ offering|caving\ voucher\ benefit\ as\ well|caving\ voucher\ benefits\ as\ well|caving\ voucher\ benefit\ daily|caving\ voucher\ benefits\ daily|caving\ voucher\ benefit\ at\ work|caving\ voucher\ benefits\ at\ work|caving\ voucher\ benefit\ on\ site|caving\ voucher\ benefits\ on\ site|caving\ voucher\ benefit\ program\ at\ work|caving\ voucher\ benefit\ program\ on\ site|caving\ voucher\ benefit—included|caving\ voucher\ benefits—included|caving\ voucher\ benefit\ \&\ program|caving\ voucher\ benefits\ \&\ program|caving\ voucher\ benefit\ \(no\ cost\)|caving\ voucher\ benefits\ \(no\ cost\)|caving\ voucher\ benefit\ for\ the\ season|caving\ voucher\ benefits\ for\ the\ season|caving\ voucher\ benefit\ annual|caving\ voucher\ benefits\ annual|eligible\ for\ caving\ voucher\ benefit|eligible\ for\ caving\ voucher\ benefits|caving\ voucher\ benefit\ eligible|caving\ voucher\ benefits\ eligible|free\ caving\ voucher\ benefit\ \(optional\)|free\ caving\ voucher\ benefits\ \(optional\)|caving\ voucher\ benefit\ \(perk\)|caving\ voucher\ benefits\ \(perk\)|caving\ voucher\ benefit\ \(yearly\)|caving\ voucher\ benefits\ \(yearly\)|caving\ voucher\ benefit\ \(seasonal\)|caving\ voucher\ benefits\ \(seasonal\)|caving\ voucher\ benefit\ \(unlimited\)|caving\ voucher\ benefits\ \(unlimited\)|caving\ voucher\ benefit\ \(for\ all\)|caving\ voucher\ benefits\ \(for\ all\)|caving\ voucher\ benefit\ \(season\)|caving\ voucher\ benefits\ \(season\)|caving\ voucher\ benefit\ for\ cousin|caving\ voucher\ benefits\ for\ cousin|caving\ voucher\ benefit\ for\ son|caving\ voucher\ benefits\ for\ son|caving\ voucher\ benefit\ for\ daughter|caving\ voucher\ benefits\ for\ daughter|caving\ voucher\ benefit\ for\ brother|caving\ voucher\ benefits\ for\ brother|caving\ voucher\ benefit\ for\ sister|caving\ voucher\ benefits\ for\ sister|caving\ voucher\ benefit\ for\ husband|caving\ voucher\ benefits\ for\ husband|caving\ voucher\ benefit\ for\ wife|caving\ voucher\ benefits\ for\ wife|caving\ voucher\ benefit\ for\ niece|caving\ voucher\ benefits\ for\ niece|caving\ voucher\ benefit\ for\ nephew|caving\ voucher\ benefits\ for\ nephew|caving\ voucher\ benefit\ for\ uncle|caving\ voucher\ benefits\ for\ uncle|caving\ voucher\ benefit\ for\ aunt|caving\ voucher\ benefits\ for\ aunt|caving\ voucher\ benefit\ for\ grandchild|caving\ voucher\ benefits\ for\ grandchild|caving\ voucher\ benefit\ for\ sibling|caving\ voucher\ benefits\ for\ sibling|caving\ voucher\ benefit\ for\ parent|caving\ voucher\ benefits\ for\ parent|caving\ voucher\ benefit\ for\ mother|caving\ voucher\ benefits\ for\ mother|caving\ voucher\ benefit\ for\ father|caving\ voucher\ benefits\ for\ father|caving\ voucher\ benefit\ for\ child|caving\ voucher\ benefits\ for\ child|caving\ voucher\ benefit\ for\ spouse|caving\ voucher\ benefits\ for\ spouse|caving\ voucher\ benefit\ for\ partner|caving\ voucher\ benefits\ for\ partner|caving\ voucher\ benefit\ for\ dependent|caving\ voucher\ benefits\ for\ dependent|caving\ voucher\ benefit\ for\ retiree|caving\ voucher\ benefits\ for\ retiree|caving\ voucher\ benefit\ for\ veteran|caving\ voucher\ benefits\ for\ veteran|caving\ voucher\ benefit\ for\ senior|caving\ voucher\ benefits\ for\ senior|caving\ voucher\ benefit\ for\ grandparent|caving\ voucher\ benefits\ for\ grandparent|caving\ voucher\ benefit\ for\ toddler|caving\ voucher\ benefits\ for\ toddler|caving\ voucher\ benefit\ for\ infant|caving\ voucher\ benefits\ for\ infant|caving\ voucher\ benefit\ for\ baby|caving\ voucher\ benefits\ for\ baby|caving\ voucher\ benefit\ for\ teen|caving\ voucher\ benefits\ for\ teen|caving\ voucher\ benefit\ for\ teenager|caving\ voucher\ benefits\ for\ teenager|caving\ voucher\ benefit\ for\ adult|caving\ voucher\ benefits\ for\ adult|caving\ voucher\ benefit\ for\ woman|caving\ voucher\ benefits\ for\ woman|caving\ voucher\ benefit\ for\ man|caving\ voucher\ benefits\ for\ man|caving\ voucher\ benefit\ for\ girl|caving\ voucher\ benefits\ for\ girl|caving\ voucher\ benefit\ for\ boy|caving\ voucher\ benefits\ for\ boy|caving\ voucher\ benefit\ for\ your\ family|caving\ voucher\ benefits\ for\ your\ family|caving\ voucher\ benefit\ for\ family|caving\ voucher\ benefits\ for\ family|caving\ voucher\ benefit\ for\ your\ friends|caving\ voucher\ benefits\ for\ your\ friends|caving\ voucher\ benefit\ program\ included|caving\ voucher\ benefits\ program\ included|caving\ voucher\ benefit\ package\ included|caving\ voucher\ benefits\ package\ included|caving\ voucher\ benefit\ plan\ included|caving\ voucher\ benefits\ plan\ included|caving\ voucher\ benefit\ for\ coworkers|caving\ voucher\ benefits\ for\ coworkers|caving\ voucher\ benefit\ for\ co\-workers|caving\ voucher\ benefits\ for\ co\-workers|caving\ voucher\ benefit\ for\ coworker|caving\ voucher\ benefits\ for\ coworker|caving\ voucher\ benefit\ tomorrow|caving\ voucher\ benefits\ tomorrow|caving\ voucher\ benefit\ forever|caving\ voucher\ benefits\ forever|caving\ voucher\ benefit\ plus|caving\ voucher\ benefits\ plus|caving\ voucher\ benefit\ tonight|caving\ voucher\ benefits\ tonight|caving\ voucher\ benefit\ always|caving\ voucher\ benefits\ always|caving\ voucher\ benefit\ gym|caving\ voucher\ benefits\ gym|caving\ voucher\ benefit\ \(gym\)|caving\ voucher\ benefits\ \(gym\)|caving\ voucher\ benefit\ for\ friend|caving\ voucher\ benefits\ for\ friend|caving\ voucher\ benefit\ for\ friends|caving\ voucher\ benefits\ for\ friends|caving\ voucher\ benefit\ for\ grandma|caving\ voucher\ benefits\ for\ grandma|caving\ voucher\ benefit\ for\ grandpa|caving\ voucher\ benefits\ for\ grandpa|caving\ voucher\ benefit\ for\ roommate|caving\ voucher\ benefits\ for\ roommate|caving\ voucher\ benefit\ for\ boyfriend|caving\ voucher\ benefits\ for\ boyfriend|caving\ voucher\ benefit\ for\ girlfriend|caving\ voucher\ benefits\ for\ girlfriend|caving\ voucher\ benefit\ of\ \$650|caving\ voucher\ benefits\ of\ \$650|caving\ voucher\ benefit\ worth\ \$650|caving\ voucher\ benefits\ worth\ \$650|caving\ voucher\ benefit\ up\ to\ \$650|caving\ voucher\ benefits\ up\ to\ \$650|caving\ voucher\ benefit\ \$650|caving\ voucher\ benefits\ \$650|caving\ voucher\ benefit\ of\ \$750|caving\ voucher\ benefits\ of\ \$750|caving\ voucher\ benefit\ worth\ \$750|caving\ voucher\ benefits\ worth\ \$750|caving\ voucher\ benefit\ up\ to\ \$750|caving\ voucher\ benefits\ up\ to\ \$750|caving\ voucher\ benefit\ \$750|caving\ voucher\ benefits\ \$750|caving\ voucher\ benefit\ of\ \$850|caving\ voucher\ benefits\ of\ \$850|caving\ voucher\ benefit\ worth\ \$850|caving\ voucher\ benefits\ worth\ \$850|caving\ voucher\ benefit\ up\ to\ \$850|caving\ voucher\ benefits\ up\ to\ \$850|caving\ voucher\ benefit\ \$850|caving\ voucher\ benefits\ \$850|caving\ voucher\ benefit\ \(pool\)|caving\ voucher\ benefits\ \(pool\)|caving\ voucher\ benefit\ \(court\)|caving\ voucher\ benefits\ \(court\)|caving\ voucher\ benefit\ \(field\)|caving\ voucher\ benefits\ \(field\)|caving\ voucher\ benefit\ \(track\)|caving\ voucher\ benefits\ \(track\)|caving\ voucher\ benefit\ \(rink\)|caving\ voucher\ benefits\ \(rink\)|caving\ voucher\ benefit\ \(studio\)|caving\ voucher\ benefits\ \(studio\)|caving\ voucher\ benefit"|caving\ voucher\ benefits"|caving\ voucher\ benefit'|caving\ voucher\ benefits'|caving\ voucher\ benefit\]|caving\ voucher\ benefits\]|caving\ voucher\ benefit\}|caving\ voucher\ benefits\}|caving\ voucher\ benefit”|caving\ voucher\ benefits”|caving\ voucher\ benefit’|caving\ voucher\ benefits’|caving\ voucher\ benefit»|caving\ voucher\ benefits»|employer\ caving\ voucher\ benefit|employer\ caving\ voucher\ benefits|caving\ voucher\ benefit\ paid|caving\ voucher\ benefits\ paid|caving\ voucher\ benefit\ quarterly|caving\ voucher\ benefits\ quarterly|caving\ voucher\ benefit\ 2x\ a\ month|caving\ voucher\ benefits\ 2x\ a\ month|caving\ voucher\ benefit\ 2x\ per\ month|caving\ voucher\ benefits\ 2x\ per\ month|caving\ voucher\ benefit\ 2x\ monthly|caving\ voucher\ benefits\ 2x\ monthly|\-\ caving\ voucher\ benefit|\-\ caving\ voucher\ benefits|•\ caving\ voucher\ benefit|•\ caving\ voucher\ benefits|·\ caving\ voucher\ benefit|·\ caving\ voucher\ benefits|caving\ voucher\ benefit\ —|caving\ voucher\ benefits\ —|caving\ voucher\ benefit\ •|caving\ voucher\ benefits\ •|caving\ voucher\ benefit\ \(sauna\)|caving\ voucher\ benefits\ \(sauna\)|caving\ voucher\ benefit\ \(spa\)|caving\ voucher\ benefits\ \(spa\)|caving\ voucher\ benefit\ sauna|caving\ voucher\ benefits\ sauna|caving\ voucher\ benefit\ spa|caving\ voucher\ benefits\ spa|caving\ voucher\ benefit\ for\ pets|caving\ voucher\ benefits\ for\ pets|caving\ voucher\ benefit\ for\ pet|caving\ voucher\ benefits\ for\ pet|caving\ voucher\ benefit\ plus\ perks|caving\ voucher\ benefits\ plus\ perks|caving\ voucher\ benefit\ plus\ benefits|caving\ voucher\ benefits\ plus\ benefits|caving\ voucher\ benefit\ plus\ extras|caving\ voucher\ benefits\ plus\ extras|caving\ voucher\ benefit\ plus\ rewards|caving\ voucher\ benefits\ plus\ rewards|caving\ voucher\ benefit\ plus\ bonuses|caving\ voucher\ benefits\ plus\ bonuses|caving\ voucher\ benefit\ of\ \$450|caving\ voucher\ benefits\ of\ \$450|caving\ voucher\ benefit\ worth\ \$450|caving\ voucher\ benefits\ worth\ \$450|caving\ voucher\ benefit\ up\ to\ \$450|caving\ voucher\ benefits\ up\ to\ \$450|caving\ voucher\ benefit\ \$450|caving\ voucher\ benefits\ \$450|caving\ voucher\ benefit\ of\ \$550|caving\ voucher\ benefits\ of\ \$550|caving\ voucher\ benefit\ worth\ \$550|caving\ voucher\ benefits\ worth\ \$550|caving\ voucher\ benefit\ up\ to\ \$550|caving\ voucher\ benefits\ up\ to\ \$550|caving\ voucher\ benefit\ \$550|caving\ voucher\ benefits\ \$550|caving\ voucher\ benefit\ of\ \$350|caving\ voucher\ benefits\ of\ \$350|caving\ voucher\ benefit\ worth\ \$350|caving\ voucher\ benefits\ worth\ \$350|caving\ voucher\ benefit\ up\ to\ \$350|caving\ voucher\ benefits\ up\ to\ \$350|caving\ voucher\ benefit\ \$350|caving\ voucher\ benefits\ \$350|\$350\ caving\ voucher\ benefit|\$350\ caving\ voucher\ benefits|up\ to\ \$350\ caving\ voucher\ benefit|up\ to\ \$350\ caving\ voucher\ benefits|caving\ voucher\ benefit\ of\ \$1050|caving\ voucher\ benefits\ of\ \$1050|caving\ voucher\ benefit\ worth\ \$1050|caving\ voucher\ benefits\ worth\ \$1050|caving\ voucher\ benefit\ up\ to\ \$1050|caving\ voucher\ benefits\ up\ to\ \$1050|caving\ voucher\ benefit\ \$1050|caving\ voucher\ benefits\ \$1050|\$1050\ caving\ voucher\ benefit|\$1050\ caving\ voucher\ benefits|up\ to\ \$1050\ caving\ voucher\ benefit|up\ to\ \$1050\ caving\ voucher\ benefits|caving\ voucher\ benefit\ for\ dogs|caving\ voucher\ benefits\ for\ dogs|caving\ voucher\ benefit\ for\ cats|caving\ voucher\ benefits\ for\ cats|caving\ voucher\ benefit\ for\ pet\ owners|caving\ voucher\ benefits\ for\ pet\ owners|caving\ voucher\ benefit\ \(dogs\)|caving\ voucher\ benefits\ \(dogs\)|caving\ voucher\ benefit\ \(cats\)|caving\ voucher\ benefits\ \(cats\)|caving\ voucher\ benefit\ 3x\ a\ month|caving\ voucher\ benefits\ 3x\ a\ month|caving\ voucher\ benefit\ 3x\ per\ month|caving\ voucher\ benefits\ 3x\ per\ month|caving\ voucher\ benefit\ 3x\ monthly|caving\ voucher\ benefits\ 3x\ monthly|caving\ voucher\ benefit\ twice\ per\ month|caving\ voucher\ benefits\ twice\ per\ month|caving\ voucher\ benefit\ once\ per\ month|caving\ voucher\ benefits\ once\ per\ month|caving\ voucher\ benefit\ for\ teams|caving\ voucher\ benefits\ for\ teams|caving\ voucher\ benefit\ for\ the\ teams|caving\ voucher\ benefits\ for\ the\ teams|caving\ voucher\ benefit\ payment|caving\ voucher\ benefits\ payment|caving\ voucher\ benefit\ payments|caving\ voucher\ benefits\ payments|caving\ voucher\ benefit\ contribution|caving\ voucher\ benefits\ contribution|caving\ voucher\ benefit\ contributions|caving\ voucher\ benefits\ contributions|caving\ voucher\ benefit\ program\ \$400|caving\ voucher\ benefits\ program\ \$400|caving\ voucher\ benefit\ package\ \$400|caving\ voucher\ benefits\ package\ \$400|caving\ voucher\ benefit\ plan\ \$400|caving\ voucher\ benefits\ plan\ \$400|caving\ voucher\ benefit\ program\ worth\ \$400|caving\ voucher\ benefits\ program\ worth\ \$400|caving\ voucher\ benefit\ package\ worth\ \$400|caving\ voucher\ benefits\ package\ worth\ \$400|free\ caving\ voucher\ benefit\ \$400|free\ caving\ voucher\ benefits\ \$400|caving\ voucher\ benefit\ for\ staff\?|caving\ voucher\ benefits\ for\ staff\?|caving\ voucher\ benefit\ for\ employees\?|caving\ voucher\ benefits\ for\ employees\?|caving\ voucher\ benefit\ for\ staff:|caving\ voucher\ benefits\ for\ staff:|caving\ voucher\ benefit\ for\ employees:|caving\ voucher\ benefits\ for\ employees:|caving\ voucher\ benefit\ for\ team\?|caving\ voucher\ benefits\ for\ team\?|caving\ voucher\ benefit\ for\ teams\?|caving\ voucher\ benefits\ for\ teams\?|caving\ voucher\ benefits\ for\ directors|caving\ voucher\ benefits\ on\ joining|the\ caving\ voucher\ benefits\ for\ employees|caving\ voucher\ benefits\ package\ provided|caving\ voucher\ benefits\ for\ gig\ workers|caving\ voucher\ benefits\ worth\ \$200|caving\ voucher\ benefits\ program\ on\ site|caving\ voucher\ benefit\ \$250|caving\ voucher\ benefit\ for\ ferrets|caving\ voucher\ benefits\ for\ ferrets|caving\ voucher\ benefit\ administration|caving\ voucher\ benefits\ administration|caving\ voucher\ benefit\ provided\ monthly|caving\ voucher\ benefits\ provided\ monthly|caving\ voucher\ benefits\ for\ nurses|caving\ voucher\ benefits\ for\ drivers|caving\ voucher\ benefit\ for\ all\ nurses|caving\ voucher\ benefits\ for\ all\ nurses|caving\ voucher\ benefit\ of\ \$12345|caving\ voucher\ benefits\ of\ \$12345|caving\ voucher\ benefit\ worth\ \$12345|caving\ voucher\ benefits\ worth\ \$12345|caving\ voucher\ benefit\ up\ to\ \$12345|caving\ voucher\ benefits\ up\ to\ \$12345|caving\ voucher\ benefit\ \$12345|caving\ voucher\ benefits\ \$12345|\$12345\ caving\ voucher\ benefit|\$12345\ caving\ voucher\ benefits|up\ to\ \$12345\ caving\ voucher\ benefit|up\ to\ \$12345\ caving\ voucher\ benefits|a\ caving\-voucher\-benefits|a\ caving\-voucher\-benefit\ program|a\ caving\-voucher\-benefits\ program|a\ caving\-voucher\-benefit\ plan|a\ caving\-voucher\-benefits\ plan|a\ caving\-voucher\-benefit\ package|a\ caving\-voucher\-benefits\ package|the\ caving\-voucher\-benefit\ program|the\ caving\-voucher\-benefits\ program|the\ caving\-voucher\-benefit\ plan|the\ caving\-voucher\-benefits\ plan|the\ caving\-voucher\-benefit\ package|the\ caving\-voucher\-benefits\ package|complimentary\ caving\ voucher\ benefit\ for\ volunteers|complimentary\ caving\ voucher\ benefits\ for\ volunteers|complimentary\ caving\ voucher\ benefit\ for\ dependents|complimentary\ caving\ voucher\ benefits\ for\ dependents|complimentary\ caving\ voucher\ benefit\ for\ staff|complimentary\ caving\ voucher\ benefits\ for\ staff|complimentary\ caving\ voucher\ benefit\ for\ employees|complimentary\ caving\ voucher\ benefits\ for\ employees|complimentary\ caving\-voucher\-benefit|complimentary\ caving\-voucher\-benefits|yearly\ caving\ voucher\ benefit\ for\ volunteers|yearly\ caving\ voucher\ benefits\ for\ volunteers|yearly\ caving\ voucher\ benefit\ for\ dependents|yearly\ caving\ voucher\ benefits\ for\ dependents|yearly\ caving\ voucher\ benefit\ for\ staff|yearly\ caving\ voucher\ benefits\ for\ staff|yearly\ caving\ voucher\ benefit\ for\ employees|yearly\ caving\ voucher\ benefits\ for\ employees|yearly\ caving\-voucher\-benefit|yearly\ caving\-voucher\-benefits|caving\ voucher\ benefit\ for\ all\ volunteers|caving\ voucher\ benefits\ for\ all\ volunteers|caving\ voucher\ benefit\ for\ all\ dependents|caving\ voucher\ benefits\ for\ all\ dependents|caving\ voucher\ benefit\ program\ for\ volunteers|caving\ voucher\ benefits\ program\ for\ volunteers|caving\ voucher\ benefit\ program\ for\ dependents|caving\ voucher\ benefits\ program\ for\ dependents|caving\ voucher\ benefit\ plan\ for\ volunteers|caving\ voucher\ benefits\ plan\ for\ volunteers|caving\ voucher\ benefit\ plan\ for\ dependents|caving\ voucher\ benefits\ plan\ for\ dependents|the\ caving\ voucher\-benefit|free\ caving\-voucher\-benefit|free\ caving\-voucher\-benefits|monthly\ caving\-voucher\-benefit|monthly\ caving\-voucher\-benefits|our\ caving\-voucher\-benefit|our\ caving\-voucher\-benefits|your\ caving\-voucher\-benefit|your\ caving\-voucher\-benefits|with\ caving\-voucher\-benefit|with\ caving\-voucher\-benefits|includes\ caving\-voucher\-benefit|includes\ caving\-voucher\-benefits|includes\ a\ caving\-voucher\-benefit|includes\ a\ caving\-voucher\-benefits|includes\ the\ caving\-voucher\-benefit|includes\ the\ caving\-voucher\-benefits|with\ a\ caving\-voucher\-benefit|with\ a\ caving\-voucher\-benefits|with\ the\ caving\-voucher\-benefit|with\ the\ caving\-voucher\-benefits|free\ caving\ voucher\-benefit|free\ caving\ voucher\-benefits|monthly\ caving\ voucher\-benefit|monthly\ caving\ voucher\-benefits|our\ caving\ voucher\-benefit|our\ caving\ voucher\-benefits|caving\-voucher\-benefit\ program|caving\-voucher\-benefits\ program|free\ caving\-voucher\-benefit\ program|monthly\ caving\-voucher\-benefit\ program|caving\-voucher\-benefit\ plan|caving\-voucher\-benefits\ plan|free\ caving\-voucher\-benefit\ plan|monthly\ caving\-voucher\-benefit\ plan|caving\-voucher\-benefit\ package|caving\-voucher\-benefits\ package|free\ caving\-voucher\-benefit\ package|monthly\ caving\-voucher\-benefit\ package|\(caving\-voucher\-benefit\)|\(caving\-voucher\-benefits\)|\(caving\ voucher\ benefits\)|\(caving\-voucher\ benefit\)|\(caving\-voucher\ benefits\)|caving\-voucher\-benefit\.\.\.|caving\-voucher\-benefits\.\.\.|excellent\ caving\ voucher\ benefit|excellent\ caving\ voucher\ benefits|excellent\ caving\-voucher\-benefit|excellent\ caving\-voucher\-benefits|generous\ caving\-voucher\-benefit|generous\ caving\-voucher\-benefits|a\ generous\ caving\ voucher\ benefit|a\ generous\ caving\ voucher\ benefits|a\ generous\ caving\-voucher\-benefit|a\ generous\ caving\-voucher\-benefits|the\ generous\ caving\ voucher\ benefit|the\ generous\ caving\ voucher\ benefits|the\ generous\ caving\-voucher\-benefit|the\ generous\ caving\-voucher\-benefits|great\ caving\-voucher\-benefit|great\ caving\-voucher\-benefits|fantastic\ caving\ voucher\ benefit|fantastic\ caving\ voucher\ benefits|fantastic\ caving\-voucher\-benefit|fantastic\ caving\-voucher\-benefits|amazing\ caving\-voucher\-benefit|amazing\ caving\-voucher\-benefits|superb\ caving\ voucher\ benefit|superb\ caving\ voucher\ benefits|superb\ caving\-voucher\-benefit|superb\ caving\-voucher\-benefits|outstanding\ caving\-voucher\-benefit|outstanding\ caving\-voucher\-benefits|incredible\ caving\ voucher\ benefit|incredible\ caving\ voucher\ benefits|incredible\ caving\-voucher\-benefit|incredible\ caving\-voucher\-benefits|caving\ voucher\ benefit\ provided\ to\ staff|caving\ voucher\ benefits\ provided\ to\ staff|caving\ voucher\ benefit\ provided\ to\ employees|caving\ voucher\ benefits\ provided\ to\ employees|caving\ voucher\ benefit\ provided\ to\ all\ staff|caving\ voucher\ benefits\ provided\ to\ all\ staff|caving\ voucher\ benefit\ provided\ to\ all\ employees|caving\ voucher\ benefits\ provided\ to\ all\ employees|caving\ voucher\ benefit\ on\ offer|caving\ voucher\ benefits\ on\ offer|caving\ voucher\ benefit\ after\ 30\ days|caving\ voucher\ benefits\ after\ 30\ days|caving\ voucher\ benefit\ after\ 60\ days|caving\ voucher\ benefits\ after\ 60\ days|caving\ voucher\ benefit\ after\ 90\ days|caving\ voucher\ benefits\ after\ 90\ days|caving\ voucher\ benefit\ after\ 3\ months|caving\ voucher\ benefits\ after\ 3\ months|caving\ voucher\ benefit\ after\ six\ months|caving\ voucher\ benefits\ after\ six\ months|caving\ voucher\ benefits\ worth\ \$500|caving\ voucher\ benefits\ worth\ \$100|caving\ voucher\ benefit\ valued\ at\ \$500|caving\ voucher\ benefits\ valued\ at\ \$500|caving\ voucher\ benefit\ worth\ 500|caving\ voucher\ benefits\ worth\ 500|caving\ voucher\ benefit\ worth\ 500\ dollars|caving\ voucher\ benefits\ worth\ 500\ dollars|a\ caving\ voucher\ benefit\ on\ offer|the\ caving\ voucher\ benefit\ on\ offer|caving﻿voucher﻿benefit|caving﻿voucher﻿benefits|caving\ voucher﻿benefit|caving\ voucher﻿benefits|caving﻿voucher\ benefit|plus\ a\ caving\ voucher\ benefit|plus\ a\ caving\ voucher\ benefits|plus\ a\ caving\-voucher\-benefit|plus\ a\ caving\-voucher\-benefits|also\ a\ caving\ voucher\ benefit|also\ a\ caving\ voucher\ benefits|also\ a\ caving\-voucher\-benefit|also\ a\ caving\-voucher\-benefits|plus\ the\ caving\ voucher\ benefit|plus\ the\ caving\ voucher\ benefits|plus\ the\ caving\-voucher\-benefit|plus\ the\ caving\-voucher\-benefits|also\ the\ caving\ voucher\ benefit|also\ the\ caving\ voucher\ benefits|also\ the\ caving\-voucher\-benefit|also\ the\ caving\-voucher\-benefits|plus\ caving\-voucher\-benefit|plus\ caving\-voucher\-benefits|also\ caving\-voucher\-benefit|also\ caving\-voucher\-benefits|caving\ voucher\ benefit\ worth\ up\ to\ \$500|caving\ voucher\ benefits\ worth\ up\ to\ \$500|caving\ voucher\ benefit\ worth\ up\ to\ \$100|caving\ voucher\ benefits\ worth\ up\ to\ \$100|caving\ voucher\ benefit\ worth\ up\ to\ \$250|caving\ voucher\ benefits\ worth\ up\ to\ \$250|caving\ voucher\ benefit\ worth\ up\ to\ \$1000|caving\ voucher\ benefits\ worth\ up\ to\ \$1000|caving\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|caving\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|caving\ voucher\ benefit\ on\ offer\ now|caving\ voucher\ benefits\ on\ offer\ now|caving\ voucher\ benefit\ after\ three\ months|caving\ voucher\ benefits\ after\ three\ months|caving\ voucher\ benefit\ after\ 6\ months|caving\ voucher\ benefits\ after\ 6\ months|caving\ voucher\ benefit\ after\ one\ year|caving\ voucher\ benefits\ after\ one\ year|caving\ voucher\ benefit\ after\ 1\ year|caving\ voucher\ benefits\ after\ 1\ year|caving\ voucher\ benefit\ after\ 12\ months|caving\ voucher\ benefits\ after\ 12\ months|caving\ voucher\ benefit\ from\ day\ 1|caving\ voucher\ benefits\ from\ day\ 1|caving\ voucher\ benefit\ starting\ day\ one|caving\ voucher\ benefits\ starting\ day\ one|caving\ voucher\ benefit\ after\ 90\ days\ of\ employment|caving\ voucher\ benefits\ after\ 90\ days\ of\ employment|caving\ voucher\ benefit\ provided\ to\ all\ team\ members|caving\ voucher\ benefits\ provided\ to\ all\ team\ members|caving\ voucher\ benefits\ for\ all\ team\ members|a\ caving\ voucher\ benefit\ worth\ \$500|the\ caving\ voucher\ benefit\ worth\ \$500|a\ caving\ voucher\ benefits\ on\ offer|the\ caving\ voucher\ benefits\ on\ offer|a\ caving\ voucher\ benefit\ on\ offer\ now|the\ caving\ voucher\ benefit\ on\ offer\ now|plus\ a\ caving\ voucher\ benefit\ program|also\ a\ caving\ voucher\ benefit\ program|caving\ voucher\ benefit\ program\ on\ offer|caving\ voucher\ benefits\ program\ on\ offer|caving\ voucher\ benefit\ perk\ on\ offer|caving\ voucher\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
