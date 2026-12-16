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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hurdles\ ticket\ benefit|hurdles\ ticket\ benefit\ program|hurdles\ ticket\ provided\ benefit|hurdles\ ticket\ allowance\ benefit|hurdles\ ticket\ stipend\ benefit|hurdles\ ticket\ coverage\ benefit|hurdles\ ticket\ perk\ benefit\ program|hurdles\ ticket\ access\ benefit\ program|hurdles\ ticket\ benefit\ provided|employee\ hurdles\ ticket\ benefit|hurdles\ ticket\ benefit\ program\ provided|hurdles\ ticket\ benefits|hurdles\ ticket\ benefit\ included|hurdles\ ticket\ benefit\ package|includes\ hurdles\ ticket\ benefit|free\ hurdles\ ticket\ benefit|hurdles\ ticket\ benefit\-program|hurdles\-ticket\ benefit\-program|hurdles\ ticket\ benefit\ plan|hurdles\ ticket\ benefit\ offered|hurdles\ ticket\ benefits\ program|hurdles\ ticket\-benefit|hurdles\-ticket\ benefit|hurdles\-ticket\-benefit|hurdles\ ticket\-benefit\ program|hurdles\ ticket\ benefits\ package|employee\ hurdles\ ticket\ benefits|hurdles\ ticket\ benefits\ included|hurdles\-ticket\ benefits|hurdles\ ticket\ benefits\ plan|hurdles\ ticket\ benefits\ offered|includes\ hurdles\ ticket\ benefits|free\ hurdles\ ticket\ benefits|a\ hurdles\ ticket\ benefit|the\ hurdles\ ticket\ benefit|\(hurdles\ ticket\ benefit\)|hurdles\ ticket\ benefit\?|hurdles\ ticket\ benefit:|hurdles\ ticket\ benefits\ program\ provided|hurdles–ticket\ benefit|a\ hurdles\ ticket\ benefits|the\ hurdles\ ticket\ benefits|free\ hurdles\ ticket\ benefits\ program|includes\ hurdles\ ticket\ benefit\ program|free\ hurdles\ ticket\ benefit\ program|hurdles\ ticket\ benefit\ available|hurdles\ ticket\ benefits\ available|employee\ hurdles\ ticket\ benefits\ program|our\ hurdles\ ticket\ benefit|with\ hurdles\ ticket\ benefit|hurdles\ ticket–benefit|hurdles\ ticket\ benefit\ for\ employees|hurdles\ ticket\ benefits\ for\ employees|hurdles\ ticket\ benefit\ for\ all\ employees|hurdles\ ticket\ benefit\ for\ staff|hurdles\ ticket\ benefits\ for\ staff|hurdles\ ticket\ benefit\ for\ all\ staff|hurdles\ ticket\ benefits\ for\ all\ staff|hurdles—ticket\ benefit|hurdles\ ticket—benefit|hurdles—ticket\ benefits|hurdles\ ticket—benefits|hurdles–ticket\ benefits|hurdles\ ticket–benefits|hurdles\ ticket\-benefits|hurdles\-ticket\-benefits|hurdles\ ticket\-benefits\ program|hurdles\-ticket\ benefits\ program|hurdles\ ticket\ benefits\ for\ all\ employees|hurdles\-ticket\ benefit\ program|hurdles\-ticket\ benefit\ plan|hurdles\-ticket\ benefits\ plan|hurdles\ ticket\ benefit\ programs|hurdles\ ticket\ benefits\ programs|hurdles\ ticket\ benefits\-program|hurdles–ticket\ benefit\ program|hurdles—ticket\ benefit\ program|a\ hurdles\ ticket\ benefit\ program|the\ hurdles\ ticket\ benefit\ program|a\ hurdles\ ticket\ benefits\ program|hurdles–ticket–benefit|hurdles–ticket–benefits|hurdles—ticket—benefit|hurdles\ ticket\ benefit\ for\ team|hurdles\ ticket\ benefits\ for\ team|hurdles\ ticket\ benefit\ for\ the\ team|hurdles\ ticket\ benefits\ for\ the\ team|including\ hurdles\ ticket\ benefit|including\ hurdles\ ticket\ benefits|includes\ a\ hurdles\ ticket\ benefit|includes\ the\ hurdles\ ticket\ benefit|including\ a\ hurdles\ ticket\ benefit|including\ the\ hurdles\ ticket\ benefit|your\ hurdles\ ticket\ benefit|hurdles\ ticket\ benefit\ packages|hurdles\ ticket\ benefit\ plans|hurdles\ ticket\ benefits\ packages|hurdles\ ticket\ benefits\ plans|hurdles\ ticket\ benefit\ for\ everyone|hurdles\ ticket\ benefits\ for\ everyone|hurdles\ ticket\ benefit\ for\ members|hurdles\ ticket\ benefit\ for\ workers|hurdles—ticket—benefits|hurdles\ ticket\ benefit\ for\ team\ members|hurdles\ ticket\ benefits\ for\ team\ members|hurdles\ ticket\ benefit\ for\ colleagues|hurdles\ ticket\ benefits\ for\ colleagues|hurdles\ ticket\ benefit\ for\ teammates|hurdles\ ticket\ benefits\ for\ teammates|hurdles\ ticket\ benefits\ for\ workers|hurdles\ ticket\ benefit\ for\ all\ workers|hurdles\ ticket\ benefit\ for\ personnel|hurdles\ ticket\ benefits\ for\ personnel|hurdles\ ticket\ benefits\ for\ all\ workers|hurdles\ ticket\ benefit\ for\ all\ teammates|hurdles\ ticket\ benefit\ for\ all\ personnel|hurdles\ ticket\ benefits\ for\ all\ members|hurdles\ ticket\ benefit\ for\ all\ members|hurdles\ ticket\ benefit\ program\ for\ employees|hurdles\ ticket\ benefits\ program\ for\ employees|hurdles\ ticket\ benefit\ plan\ for\ staff|hurdles\ ticket\ benefits\ plan\ for\ staff|hurdles\ ticket\ benefit\ program\ for\ staff|hurdles\ ticket\ benefit\ plan\ for\ employees|hurdles\ ticket\ benefits\ program\ for\ staff|hurdles\ ticket\ benefits\ plan\ for\ employees|hurdles\ ticket\ benefit\ for\ our\ staff|hurdles\ ticket\ benefits\ for\ our\ staff|hurdles\ ticket\ benefit\ for\ our\ team|hurdles\ ticket\ benefits\ for\ our\ team|hurdles\ ticket\ benefit\ for\ our\ employees|employee\ hurdles\ ticket\ benefit\ program|employee\ hurdles\ ticket\ benefit\ plan|employees\ hurdles\ ticket\ benefit\ program|staff\ hurdles\ ticket\ benefit\ program|monthly\ hurdles\ ticket\ benefit|monthly\ hurdles\ ticket\ benefits|monthly\ hurdles\ ticket\ benefit\ program|monthly\ hurdles\ ticket\ benefits\ program|monthly\ hurdles\ ticket\ benefit\ plan|monthly\ hurdles\ ticket\ benefits\ plan|free\ hurdles\ ticket\ benefit\ plan|free\ hurdles\ ticket\ benefits\ plan|hurdles\ ticket\ benefit\ plan\ provided|hurdles\ ticket\ benefits\ plan\ provided|hurdles\ ticket\ benefit\ package\ provided|our\ hurdles\ ticket\ benefits|hurdles\-ticket\ benefit\ for\ staff|hurdles\-ticket\ benefits\ for\ staff|hurdles\-ticket\ benefit\ for\ employees|hurdles\-ticket\ benefit\ for\ team|hurdles\-ticket\ benefit\ for\ all\ employees|hurdles\-ticket\ benefit\ for\ all\ staff|hurdles\ ticket\ benefit\ for\ contractors|hurdles\ ticket\ benefits\ for\ contractors|hurdles\ ticket\ benefit\ scheme|hurdles\ ticket\ benefits\ scheme|a\ hurdles\-ticket\-benefit|a\ hurdles\-ticket\ benefit|a\ hurdles\ ticket\-benefit|the\ hurdles\-ticket\-benefit|the\ hurdles\-ticket\ benefits|the\ hurdles\ ticket\-benefits|the\ hurdles\-ticket\-benefits|hurdles\-ticket\ benefits\ programs|hurdles\-ticket\-benefits\ programs|hurdles\ ticket\-benefits\ programs|annual\ hurdles\ ticket\ benefit|annual\ hurdles\ ticket\ benefits|annual\ hurdles\ ticket\ benefit\ program|annual\ hurdles\ ticket\ benefit\ plan|hurdles\ ticket\ benefit\ for\ interns|hurdles\ ticket\ benefits\ for\ interns|hurdles\ ticket\ benefit\ program\ for\ interns|generous\ hurdles\ ticket\ benefit|generous\ hurdles\ ticket\ benefits|hurdles\ ticket\ benefit\ for\ you|hurdles\ ticket\ benefits\ for\ you|with\ a\ hurdles\ ticket\ benefit|with\ a\ hurdles\ ticket\ benefits|hurdles\ ticket\ benefit\ program\ for\ team|hurdles\ ticket\ benefits\ program\ for\ team|hurdles\ ticket\ benefit\ plan\ for\ team|hurdles\ ticket\ benefits\ plan\ for\ team|hurdles\ ticket\ benefit\ program\ for\ the\ team|hurdles\ ticket\ benefit\ plan\ for\ the\ team|hurdles\ ticket\ benefit\ program\ for\ our\ team|hurdles\ ticket\ benefit\ plan\ for\ our\ team|hurdles\ ticket\ benefit\ package\ for\ team|hurdles\ ticket\ benefits\ package\ for\ team|hurdles\ ticket\ benefit\ programs\ for\ team|hurdles\ ticket\ benefit\ plans\ for\ team|hurdles\ ticket\ benefit\ for\ new\ hires|hurdles\ ticket\ benefits\ for\ new\ hires|hurdles\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ hurdles\ ticket\ benefit|quarterly\ hurdles\ ticket\ benefits|quarterly\ hurdles\ ticket\ benefit\ program|quarterly\ hurdles\ ticket\ benefit\ plan|hurdles\ tickets\ benefit|hurdles\ tickets\ benefits|hurdles\ ticket\ benefit\ monthly|hurdles\ ticket\ benefits\ monthly|wellness\ hurdles\ ticket\ benefit|hurdles\ ticket\ benefit\.\.\.|hurdles\ ticket\ benefit\ program\ for\ all\ employees|hurdles\ ticket\ benefit\ plan\ for\ all\ staff|hurdles\ ticket\ benefit\ package\ for\ employees|hurdles\ ticket\ benefit\ program\ for\ contractors|hurdles\ ticket\ benefit\ scheme\ for\ employees|hurdles\ ticket\ benefit\ for\ all\ team\ members|hurdles\ ticket\ benefit\ available\ for\ employees|hurdles\ ticket\ benefit\ included\ for\ staff|hurdles\ ticket\ benefit\ stipend|hurdles\ ticket\ benefit\ of\ \$100|hurdles\ ticket\ benefits\ program\ for\ all\ employees|hurdles\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ hurdles\ ticket\ benefit|free\ monthly\ hurdles\ ticket\ benefits|monthly\ free\ hurdles\ ticket\ benefit|free\ weekly\ hurdles\ ticket\ benefit|free\ annual\ hurdles\ ticket\ benefit|free\ quarterly\ hurdles\ ticket\ benefit|weekly\ hurdles\ ticket\ benefit|weekly\ hurdles\ ticket\ benefits|daily\ hurdles\ ticket\ benefit|daily\ hurdles\ ticket\ benefits|generous\ hurdles\ ticket\ benefit\ program|generous\ hurdles\ ticket\ benefits\ program|generous\ hurdles\ ticket\ benefit\ plan|generous\ hurdles\ ticket\ benefit\ package|monthly\ hurdles\ ticket\ benefit\ package|monthly\ hurdles\ ticket\ benefits\ package|annual\ hurdles\ ticket\ benefit\ package|quarterly\ hurdles\ ticket\ benefit\ package|weekly\ hurdles\ ticket\ benefit\ package|monthly\ hurdles\ ticket\ stipend\ benefit|hurdles\ ticket\ benefit\ entitlement|hurdles\ ticket\ benefits\ entitlement|hurdles\ ticket\ benefit\ offer|hurdles\ ticket\ benefits\ offer|hurdles\ ticket\ benefit\ perk|hurdles\ ticket\ benefits\ perk|hurdles\ ticket\ benefit\ available\ for\ staff|hurdles\ ticket\ benefit\ \(included\)|hurdles\ ticket\ benefits\ \(included\)|free\ hurdles\ ticket\ benefit\ for\ staff|free\ hurdles\ ticket\ benefits\ for\ staff|free\ hurdles\ ticket\ benefit\ for\ employees|free\ hurdles\ ticket\ benefits\ for\ employees|free\ hurdles\ ticket\ benefit\ for\ team|free\ hurdles\ ticket\ benefit\ for\ all\ staff|free\ hurdles\ ticket\ benefit\ for\ our\ staff|free\ hurdles\ ticket\ benefit\ for\ our\ team|our\ hurdles\ ticket\ benefit\ program|our\ hurdles\ ticket\ benefits\ program|our\ hurdles\ ticket\ benefit\ plan|our\ hurdles\ ticket\ benefits\ plan|our\ hurdles\ ticket\ benefit\ package|our\ hurdles\ ticket\ benefits\ package|your\ hurdles\ ticket\ benefit\ program|your\ hurdles\ ticket\ benefit\ plan|hurdles\ ticket\ benefit\ for\ remote\ staff|hurdles\ ticket\ benefits\ for\ remote\ staff|hurdles\ ticket\ benefit\ for\ remote\ employees|hurdles\ ticket\ benefits\ for\ remote\ employees|hurdles\ ticket\ benefit\ for\ remote\ team|hurdles\ ticket\ benefit\ for\ remote\ workers|hurdles\ ticket\ benefit\ for\ remote\ team\ members|remote\ hurdles\ ticket\ benefit|remote\ hurdles\ ticket\ benefits|remote\ hurdles\ ticket\ benefit\ program|hurdles\ ticket\ benefit\ for\ hybrid\ staff|hurdles\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ hurdles\ ticket\ benefit|hurdles\ ticket\ benefit\ for\ on\-site\ staff|staff\ hurdles\ ticket\ benefit|staff\ hurdles\ ticket\ benefits|hurdles\ ticket\ benefit\ schemes|hurdles\ ticket\ benefits\ schemes|hurdles\ ticket\ benefit\ of\ \$50|hurdles\ ticket\ benefits\ of\ \$50|hurdles\ ticket\ benefit\ of\ \$25|hurdles\ ticket\ benefit\ of\ \$200|monthly\ free\ hurdles\ ticket\ benefits|free\ monthly\ hurdles\ ticket\ benefit\ program|with\ hurdles\ ticket\ benefits|with\ the\ hurdles\ ticket\ benefit|with\ the\ hurdles\ ticket\ benefits|our\ hurdles\ ticket\ benefit\ for\ staff|our\ hurdles\ ticket\ benefits\ for\ staff|our\ hurdles\ ticket\ benefit\ for\ employees|our\ hurdles\ ticket\ benefit\ for\ team|your\ hurdles\ ticket\ benefit\ for\ staff|hurdles\ ticket\ benefits\ provided|hurdles\ ticket\ benefit\ provided\ for\ staff|weekly\ hurdles\ ticket\ benefit\ program|weekly\ hurdles\ ticket\ benefits\ program|weekly\ hurdles\ ticket\ benefit\ plan|daily\ hurdles\ ticket\ benefit\ program|hurdles\ ticket\ benefit\ for\ part\-timers|hurdles\ ticket\ benefits\ for\ part\-timers|hurdles\ ticket\ benefit\ for\ part\-time\ staff|hurdles\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ hurdles\ ticket\ benefit|complimentary\ hurdles\ ticket\ benefits|hurdles\ ticket\ benefit\ for\ vendors|hurdles\ ticket\ benefits\ for\ vendors|hurdles\ ticket\ benefit\ onsite|hurdles\ ticket\ benefits\ onsite|hurdles\ ticket\ benefit\ on\-site|hurdles\ ticket\ benefit\ for\ seasonal\ staff|hurdles\ ticket\ benefits\ for\ seasonal\ staff|hurdles\ ticket\ benefit\ for\ temporary\ staff|hurdles\ ticket\ benefits\ for\ temporary\ staff|hurdles\ ticket\ benefit\ for\ contract\ staff|hurdles\ ticket\ benefits\ for\ contract\ staff|hurdles\ ticket\ benefits\ for\ on\-site\ staff|hurdles\ ticket\ benefits\ for\ on\-site\ employees|hurdles\ ticket\ benefits\ for\ hybrid\ staff|hurdles\ ticket\ benefits\ for\ hybrid\ employees|hurdles\ ticket\ benefit\ for\ hybrid\ team|hurdles\ ticket\ benefits\ for\ hybrid\ team|hurdles\ ticket\ benefits\ for\ remote\ workers|hurdles\ ticket\ benefit\ for\ on\-site\ team|hurdles\ ticket\ benefits\ for\ on\-site\ team|hurdles\ ticket\ benefit\ for\ on\-site\ workers|hurdles\ ticket\ benefits\ for\ on\-site\ workers|hurdles\ ticket\ benefit\ included\ for\ everyone|hurdles\ ticket\ benefits\ included\ for\ everyone|hurdles\ ticket\ benefit\ \(free\)|hurdles\ ticket\ benefits\ \(free\)|hurdles\ ticket\ benefit\ for\ seasonal\ employees|hurdles\ ticket\ benefit\ for\ temporary\ employees|seasonal\ hurdles\ ticket\ benefit|temporary\ hurdles\ ticket\ benefit|hurdles\ ticket\ benefit\ for\ seasonal\ workers|hurdles\ ticket\ benefits\ for\ seasonal\ workers|hurdles\ ticket\ benefit\ for\ contract\ workers|hurdles\ ticket\ benefits\ for\ contract\ workers|hurdles\ ticket\ benefit\ for\ hybrid\ workers|hurdles\ ticket\ benefits\ for\ hybrid\ workers|hurdles\ ticket\ benefit\ options|hurdles\ ticket\ benefits\ options|hurdles\ ticket\ benefit\ option|hurdles\ ticket\ benefit\ for\ volunteers|hurdles\ ticket\ benefits\ for\ volunteers|hurdles\ ticket\ benefits\?|hurdles\ ticket\ benefits:|hurdles\ ticket\ benefits\.|hurdles\ ticket\ benefits!|hurdles\ ticket\ benefits\)|hurdles\ ticket\ benefit\ included\ for\ all|employees\ hurdles\ ticket\ benefit|employees\ hurdles\ ticket\ benefits|a\ hurdles\ ticket\ benefit\ for\ employees|a\ hurdles\ ticket\ benefit\ for\ staff|the\ hurdles\ ticket\ benefit\ for\ employees|the\ hurdles\ ticket\ benefit\ for\ staff|hurdles\ ticket\ benefit\ for\ the\ whole\ team|hurdles\ ticket\ benefits\ for\ the\ whole\ team|hurdles\ ticket\ benefit\ for\ everybody|hurdles\ ticket\ benefits\ for\ everybody|paid\ hurdles\ ticket\ benefit|paid\ hurdles\ ticket\ benefits|hurdles\ ticket\ benefit\ reimbursement|hurdles\ ticket\ benefits\ reimbursement|hurdles\ ticket\ benefit\ for\ new\ staff|hurdles\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ hurdles\ ticket\ benefit|includes\ generous\ hurdles\ ticket\ benefit|hurdles\ ticket\ benefit\ for\ new\ employees|hurdles\ ticket\ benefits\ for\ new\ employees|hurdles\ ticket\ benefit\ for\ all|hurdles\ ticket\ benefits\ for\ all|hurdles\ ticket\ benefit\ for\ the\ staff|hurdles\ ticket\ benefits\ for\ the\ staff|hurdles\ ticket\ benefit\ for\ the\ employees|hurdles\ ticket\ benefits\ for\ the\ employees|hurdles\ ticket\ benefit\ for\ people|hurdles\ ticket\ benefits\ for\ people|hurdles\ ticket\ benefit\ for\ the\ office|hurdles\ ticket\ benefits\ for\ the\ office|offers\ hurdles\ ticket\ benefit|offers\ hurdles\ ticket\ benefits|hurdles\ ticket\ benefit\ at\ no\ cost|hurdles\ ticket\ benefits\ at\ no\ cost|hurdles\ ticket\ benefit\ annually|hurdles\ ticket\ benefits\ annually|hurdles\ ticket\ benefit\ yearly|hurdles\ ticket\ benefits\ yearly|hurdles\ ticket\ benefit\ for\ staff\ members|hurdles\ ticket\ benefits\ for\ staff\ members|hurdles\ ticket\ benefit\ of\ \$75|hurdles\ ticket\ benefit\ of\ \$150|hurdles\ ticket\ benefit\ of\ \$1000|yearly\ hurdles\ ticket\ benefit|yearly\ hurdles\ ticket\ benefits|we\ offer\ a\ hurdles\ ticket\ benefit|we\ offer\ hurdles\ ticket\ benefit|hurdles\ ticket\ benefit\ applies|hurdles\ ticket\ benefits\ apply|hurdles\ ticket\ benefit\ eligibility|hurdles\ ticket\ benefits\ eligibility|hurdles\ ticket\ benefit\ for\ freelancers|hurdles\ ticket\ benefits\ for\ freelancers|hurdles\ ticket\ benefit\ for\ gig\ workers|hurdles\ ticket\ benefit\ for\ shift\ workers|hurdles\ ticket\ benefit\ for\ night\ staff|hurdles\ ticket\ benefit\ for\ weekend\ staff|hurdles\ ticket\ benefit\ for\ hourly\ staff|hurdles\ ticket\ benefit\ for\ managers|hurdles\ ticket\ benefit\ for\ directors|hurdles\ ticket\ benefit\ for\ drivers|hurdles\ ticket\ benefit\ for\ nurses|hurdles\ ticket\ benefit\ for\ trainees|hurdles\ ticket\ benefit\ for\ part\-time\ workers|hurdles\ ticket\ benefits\ for\ part\-time\ workers|hurdles\ ticket\ benefit\ for\ full\-time\ workers|hurdles\ ticket\ benefits\ for\ full\-time\ workers|hurdles\ ticket\ benefit\ for\ our\ contractors|hurdles\ ticket\ benefits\ for\ our\ contractors|hurdles\ ticket\ benefit\ of\ \$250|hurdles\ ticket\ benefit\ of\ \$300|hurdles\ ticket\ benefit\ worth\ \$100|hurdles\ ticket\ benefit\ worth\ \$500|hurdles\ ticket\ benefit\ up\ to\ \$100|hurdles\ ticket\ benefits\ up\ to\ \$100|hurdles\ ticket\ benefit\ \(monthly\)|hurdles\ ticket\ benefits\ \(monthly\)|hurdles\ ticket\ benefit\ \(remote\)|hurdles\ ticket\ benefit\ \(for\ employees\)|hurdles\ ticket\ benefit\ subsidy|hurdles\ ticket\ benefit\ discount|hurdles\ ticket\ benefit\ voucher|subsidized\ hurdles\ ticket\ benefit|subsidized\ hurdles\ ticket\ benefits|company\ hurdles\ ticket\ benefit|company\ hurdles\ ticket\ benefits|hurdles\ ticket\ benefit\ –\ program|hurdles\ ticket\ benefit\ –\ included|hurdles\ ticket\ benefit!!|hurdles\ ticket\ benefits!!|hurdles\ ticket\ benefit!\?|hurdles\ ticket\ benefit\ for\ students|hurdles\ ticket\ benefits\ for\ students|hurdles\ ticket\ benefit\ for\ learners|hurdles\ ticket\ benefits\ for\ learners|hurdles\ ticket\ benefit\ for\ pupils|hurdles\ ticket\ benefit\ for\ teachers|hurdles\ ticket\ benefit\ for\ parents|hurdles\ ticket\ benefit\ for\ graduates|hurdles\ ticket\ benefit\ for\ alumni|hurdles\ ticket\ benefit\ for\ a\ student|student\ hurdles\ ticket\ benefit|student\ hurdles\ ticket\ benefits|hurdles\ ticket\ benefit\ credit|hurdles\ ticket\ benefits\ credit|hurdles\ ticket\ benefit\ credits|hurdles\ ticket\ benefit\ worth\ \$250|hurdles\ ticket\ benefits\ worth\ \$250|hurdles\ ticket\ benefit\ worth\ \$50|hurdles\ ticket\ benefit\ worth\ \$200|hurdles\ ticket\ benefit\ worth\ \$75|hurdles\ ticket\ benefit\ worth\ \$150|hurdles\ ticket\ benefit\ of\ \$500|hurdles\ ticket\ benefits\ of\ \$500|hurdles\ ticket\ benefit\ up\ to\ \$250|hurdles\ ticket\ benefits\ up\ to\ \$250|hurdles\ ticket\ benefit\ allowance|hurdles\ ticket\ benefits\ allowance|hurdles\ ticket\ benefit\ cashback|hurdles\ ticket\ benefit\ rebate|hurdles\ ticket\ benefit\ refund|hurdles\ ticket\ benefit\-programs|hurdles\ ticket\ benefits\-programs|hurdles\ ticket\ benefit\-plans|hurdles\ ticket\ benefit\-packages|hurdles\ ticket\ benefit–program|hurdles\ ticket\ benefit–programs|hurdles\ ticket\ benefit–plan|hurdles\ ticket\ benefit–plans|hurdles\ ticket\ benefit–package|hurdles\ ticket\ benefit–packages|hurdles\ ticket\ benefits–program|hurdles\ ticket\ benefits–programs|hurdles\ ticket\ benefit—program|hurdles\ ticket\ benefit—programs|hurdles\ ticket\ benefit—plan|hurdles\ ticket\ benefit—package|hurdles\ ticket\ benefit\ \(staff\)|hurdles\ ticket\ benefits\ \(staff\)|hurdles\ ticket\ benefit\ \(employees\)|hurdles\ ticket\ benefit\ \(team\)|hurdles\ ticket\ benefit\ \(all\ staff\)|hurdles\ ticket\ benefit\ \(everyone\)|hurdles\ ticket\ benefit\ \(for\ staff\)|no\ hurdles\ ticket\ benefit|no\ hurdles\ ticket\ benefits|hurdles\ ticket\ benefit\ policy|hurdles\ ticket\ benefits\ policy|hurdles\ ticket\ benefit\ policies|hurdles\ ticket\ benefits–plan|hurdles\ ticket\ benefits–plans|hurdles\ ticket\ benefits–package|hurdles\ ticket\ benefits–packages|hurdles\ ticket\ benefits—program|hurdles\ ticket\ benefits—programs|hurdles\ ticket\ benefits—plan|hurdles\ ticket\ benefits—plans|hurdles\ ticket\ benefits—package|hurdles\ ticket\ benefits—packages|hurdles\ ticket\ benefit—plans|hurdles\ ticket\ benefit—packages|hurdles\ ticket\ benefit\-perk|hurdles\ ticket\ benefit\-perks|hurdles\ ticket\ benefits\-perk|hurdles\ ticket\ benefit\-scheme|hurdles\ ticket\ benefit\-schemes|hurdles\ ticket\ benefit\-option|hurdles\ ticket\ benefit\-options|hurdles\ ticket\ benefit\-policy|hurdles\ ticket\ benefit\-policies|hurdles\ ticket\ benefit\-entitlement|hurdles\ ticket\ benefit\-reimbursement|hurdles\ ticket\ benefit\-stipend|hurdles\ ticket\ benefit\-allowance|a\ hurdles\ ticket\ benefit\ plan|a\ hurdles\ ticket\ benefit\ plans|a\ hurdles\ ticket\ benefit\ package|a\ hurdles\ ticket\ benefit\ packages|a\ hurdles\ ticket\ benefits\ plan|a\ hurdles\ ticket\ benefits\ package|a\ hurdles\ ticket\ benefit\ perk|a\ hurdles\ ticket\ benefit\ scheme|a\ hurdles\ ticket\ benefit\ policy|the\ hurdles\ ticket\ benefit\ plan|the\ hurdles\ ticket\ benefit\ package|the\ hurdles\ ticket\ benefits\ plan|the\ hurdles\ ticket\ benefits\ package|the\ hurdles\ ticket\ benefit\ perk|the\ hurdles\ ticket\ benefit\ scheme|hurdles\ ticket\ benefit\ today|hurdles\ ticket\ benefits\ today|hurdles\ ticket\ benefit\ now|hurdles\ ticket\ benefits\ now|hurdles\ ticket\ benefit\ plan\ today|hurdles\ ticket\ benefit\ program\ today|hurdles\ ticket\ benefit\ of\ \$400|hurdles\ ticket\ benefits\ of\ \$400|hurdles\ ticket\ benefit\ worth\ \$400|hurdles\ ticket\ benefits\ worth\ \$400|hurdles\ ticket\ benefit\ up\ to\ \$400|hurdles\ ticket\ benefits\ up\ to\ \$400|hurdles\ ticket\ benefit\ of\ \$600|hurdles\ ticket\ benefits\ of\ \$600|hurdles\ ticket\ benefit\ worth\ \$600|hurdles\ ticket\ benefits\ worth\ \$600|hurdles\ ticket\ benefit\ up\ to\ \$600|hurdles\ ticket\ benefits\ up\ to\ \$600|hurdles\ ticket\ benefit\ of\ \$800|hurdles\ ticket\ benefits\ of\ \$800|hurdles\ ticket\ benefit\ worth\ \$800|hurdles\ ticket\ benefits\ worth\ \$800|hurdles\ ticket\ benefit\ up\ to\ \$800|hurdles\ ticket\ benefits\ up\ to\ \$800|hurdles\ ticket\ benefit\ for\ dads|hurdles\ ticket\ benefits\ for\ dads|hurdles\ ticket\ benefit\ for\ fathers|hurdles\ ticket\ benefits\ for\ fathers|hurdles\ ticket\ benefits\ for\ parents|hurdles\ ticket\ benefit\ for\ crew|hurdles\ ticket\ benefits\ for\ crew|hurdles\ ticket\ benefit\ for\ aides|hurdles\ ticket\ benefits\ for\ aides|hurdles\ ticket\ benefit\ for\ temps|hurdles\ ticket\ benefits\ for\ temps|hurdles\ ticket\ benefit\ for\ helpers|hurdles\ ticket\ benefits\ for\ helpers|hurdles\ ticket\ benefit\ for\ apprentices|hurdles\ ticket\ benefits\ for\ apprentices|hurdles\ ticket\ benefit\ for\ applicants|hurdles\ ticket\ benefits\ for\ applicants|hurdles\ ticket\ benefit\ for\ candidates|hurdles\ ticket\ benefits\ for\ candidates|hurdles\ ticket\ benefit\ for\ executives|hurdles\ ticket\ benefits\ for\ executives|hurdles\ ticket\ benefit\ bonus|hurdles\ ticket\ benefits\ bonus|hurdles\ ticket\ benefit\ grant|hurdles\ ticket\ benefits\ grant|hurdles\ ticket\ benefit\ points|hurdles\ ticket\ benefits\ points|hurdles\ ticket\ benefit\ reward|hurdles\ ticket\ benefits\ reward|hurdles\ ticket\ benefit\ coverage|hurdles\ ticket\ benefits\ coverage|hurdles\ ticket\ benefit\ fund|hurdles\ ticket\ benefits\ fund|hurdles\ ticket\ benefit\ support|hurdles\ ticket\ benefits\ support|additional\ hurdles\ ticket\ benefit|additional\ hurdles\ ticket\ benefits|extra\ hurdles\ ticket\ benefit|extra\ hurdles\ ticket\ benefits|hurdles\ ticket\ benefit\ \$400|hurdles\ ticket\ benefits\ \$400|hurdles\ ticket\ benefit\ \$600|hurdles\ ticket\ benefits\ \$600|hurdles\ ticket\ benefit\ \$800|hurdles\ ticket\ benefits\ \$800|hurdles\ ticket\ benefit\ \$900|hurdles\ ticket\ benefits\ \$900|hurdles\ ticket\ benefit\ of\ \$900|hurdles\ ticket\ benefits\ of\ \$900|hurdles\ ticket\ benefit\ worth\ \$900|hurdles\ ticket\ benefits\ worth\ \$900|hurdles\ ticket\ benefit\ up\ to\ \$900|hurdles\ ticket\ benefits\ up\ to\ \$900|hurdles\ ticket\ benefit\ for\ moms|hurdles\ ticket\ benefits\ for\ moms|hurdles\ ticket\ benefit\ for\ mothers|hurdles\ ticket\ benefits\ for\ mothers|hurdles\ ticket\ benefit\ for\ kids|hurdles\ ticket\ benefits\ for\ kids|hurdles\ ticket\ benefit\ for\ children|hurdles\ ticket\ benefits\ for\ children|hurdles\ ticket\ benefit\ for\ seniors|hurdles\ ticket\ benefits\ for\ seniors|hurdles\ ticket\ benefit\ for\ retirees|hurdles\ ticket\ benefits\ for\ retirees|hurdles\ ticket\ benefit\ for\ veterans|hurdles\ ticket\ benefits\ for\ veterans|hurdles\ ticket\ benefit\ for\ spouses|hurdles\ ticket\ benefits\ for\ spouses|hurdles\ ticket\ benefit\ for\ partners|hurdles\ ticket\ benefits\ for\ partners|hurdles\ ticket\ benefit\ for\ families|hurdles\ ticket\ benefits\ for\ families|hurdles\ ticket\ benefit\ for\ dependents|hurdles\ ticket\ benefits\ for\ dependents|hurdles\ ticket\ benefit\ card|hurdles\ ticket\ benefits\ card|hurdles\ ticket\ benefit\ pass|hurdles\ ticket\ benefits\ pass|hurdles\ ticket\ benefit\ access|hurdles\ ticket\ benefits\ access|hurdles\ ticket\ benefit\ entry|hurdles\ ticket\ benefits\ entry|hurdles\ ticket\ benefit\ \$1000|hurdles\ ticket\ benefits\ \$1000|hurdles\ ticket\ benefit\ worth\ \$1000|hurdles\ ticket\ benefits\ worth\ \$1000|hurdles\ ticket\ benefit\ up\ to\ \$1000|hurdles\ ticket\ benefits\ up\ to\ \$1000|hurdles\ ticket\ benefit\ \$125|hurdles\ ticket\ benefits\ \$125|hurdles\ ticket\ benefit\ \$175|hurdles\ ticket\ benefits\ \$175|hurdles\ ticket\ benefit\ for\ grandparents|hurdles\ ticket\ benefits\ for\ grandparents|hurdles\ ticket\ benefit\ for\ toddlers|hurdles\ ticket\ benefits\ for\ toddlers|hurdles\ ticket\ benefit\ for\ infants|hurdles\ ticket\ benefits\ for\ infants|hurdles\ ticket\ benefit\ for\ babies|hurdles\ ticket\ benefits\ for\ babies|hurdles\ ticket\ benefit\ for\ teens|hurdles\ ticket\ benefits\ for\ teens|hurdles\ ticket\ benefit\ for\ teenagers|hurdles\ ticket\ benefits\ for\ teenagers|hurdles\ ticket\ benefit\ for\ adults|hurdles\ ticket\ benefits\ for\ adults|hurdles\ ticket\ benefit\ for\ women|hurdles\ ticket\ benefits\ for\ women|hurdles\ ticket\ benefit\ for\ men|hurdles\ ticket\ benefits\ for\ men|hurdles\ ticket\ benefit\ for\ girls|hurdles\ ticket\ benefits\ for\ girls|hurdles\ ticket\ benefit\ for\ boys|hurdles\ ticket\ benefits\ for\ boys|hurdles\ ticket\ benefit\ ticket|hurdles\ ticket\ benefits\ ticket|hurdles\ ticket\ benefits\ voucher|hurdles\ ticket\ benefit\ membership|hurdles\ ticket\ benefits\ membership|hurdles\ ticket\ benefit\ subscription|hurdles\ ticket\ benefits\ subscription|hurdles\ ticket\ benefit\ \$1500|hurdles\ ticket\ benefits\ \$1500|hurdles\ ticket\ benefit\ worth\ \$1500|hurdles\ ticket\ benefits\ worth\ \$1500|hurdles\ ticket\ benefit\ up\ to\ \$1500|hurdles\ ticket\ benefits\ up\ to\ \$1500|hurdles\ ticket\ benefit\ \$225|hurdles\ ticket\ benefits\ \$225|hurdles\ ticket\ benefit\ \$275|hurdles\ ticket\ benefits\ \$275|hurdles\ ticket\ benefit\ is\ included|hurdles\ ticket\ benefits\ are\ included|hurdles\ ticket\ benefit\ is\ provided|hurdles\ ticket\ benefits\ are\ provided|hurdles\ ticket\ benefit\ \-\ included|hurdles\ ticket\ benefits\ \-\ included|hurdles\ ticket\ benefit\ \-\ provided|hurdles\ ticket\ benefits\ \-\ provided|a\ monthly\ hurdles\ ticket\ benefit|a\ monthly\ hurdles\ ticket\ benefits|the\ monthly\ hurdles\ ticket\ benefit|hurdles\ ticket\ benefit\ per\ month|hurdles\ ticket\ benefits\ per\ month|hurdles\ ticket\ benefit\ per\ year|hurdles\ ticket\ benefits\ per\ year|hurdles\ ticket\ benefit\ \(worth\ \$100\)|hurdles\ ticket\ benefits\ \(worth\ \$100\)|hurdles\ ticket\ benefit\ \&\ more|hurdles\ ticket\ benefits\ \&\ more|hurdles\ ticket\ benefit\ from\ day\ one|hurdles\ ticket\ benefits\ from\ day\ one|hurdles\ ticket\ benefit\ for\ every\ employee|hurdles\ ticket\ benefits\ for\ every\ employee|hurdles\ ticket\ benefit\ for\ each\ employee|hurdles\ ticket\ benefits\ for\ each\ employee|hurdles\ ticket\ benefit\ for\ every\ worker|hurdles\ ticket\ benefits\ for\ every\ worker|hurdles\ ticket\ benefit\ for\ each\ worker|hurdles\ ticket\ benefits\ for\ each\ worker|hurdles\ ticket\ benefit\ for\ employee|hurdles\ ticket\ benefits\ for\ employee|hurdles\ ticket\ benefit\ for\ worker|hurdles\ ticket\ benefits\ for\ worker|hurdles\ ticket\ benefit\ for\ all\ the\ staff|hurdles\ ticket\ benefits\ for\ all\ the\ staff|hurdles\ ticket\ benefit\ for\ all\ the\ employees|hurdles\ ticket\ benefits\ for\ all\ the\ employees|hurdles\ ticket\ benefit\ perks|hurdles\ ticket\ benefits\ perks|hurdles\ ticket\ benefit\ weekly|hurdles\ ticket\ benefits\ weekly|hurdles\ ticket\ benefit\ \$700|hurdles\ ticket\ benefits\ \$700|hurdles\ ticket\ benefit\ \$500|hurdles\ ticket\ benefits\ \$500|hurdles\ ticket\ benefit\ worth\ \$950|hurdles\ ticket\ benefits\ worth\ \$950|hurdles\ ticket\ benefit\ worth\ \$700|hurdles\ ticket\ benefits\ worth\ \$700|hurdles\ ticket\ benefit\ up\ to\ \$700|hurdles\ ticket\ benefits\ up\ to\ \$700|hurdles\ ticket\ benefit\ for\ sons|hurdles\ ticket\ benefits\ for\ sons|hurdles\ ticket\ benefit\ for\ daughters|hurdles\ ticket\ benefits\ for\ daughters|hurdles\ ticket\ benefit\ for\ siblings|hurdles\ ticket\ benefits\ for\ siblings|hurdles\ ticket\ benefit\ for\ brothers|hurdles\ ticket\ benefits\ for\ brothers|hurdles\ ticket\ benefit\ for\ sisters|hurdles\ ticket\ benefits\ for\ sisters|hurdles\ ticket\ benefit\ for\ husbands|hurdles\ ticket\ benefits\ for\ husbands|hurdles\ ticket\ benefit\ for\ wives|hurdles\ ticket\ benefits\ for\ wives|hurdles\ ticket\ benefit\ for\ grandchildren|hurdles\ ticket\ benefits\ for\ grandchildren|hurdles\ ticket\ benefit\ for\ nieces|hurdles\ ticket\ benefits\ for\ nieces|hurdles\ ticket\ benefit\ for\ nephews|hurdles\ ticket\ benefits\ for\ nephews|hurdles\ ticket\ benefit\ for\ uncles|hurdles\ ticket\ benefits\ for\ uncles|hurdles\ ticket\ benefit\ for\ aunts|hurdles\ ticket\ benefits\ for\ aunts|hurdles\ ticket\ benefit\ for\ cousins|hurdles\ ticket\ benefits\ for\ cousins|hurdles\ ticket\ benefit\ wallet|hurdles\ ticket\ benefits\ wallet|hurdles\ ticket\ benefit\ gift|hurdles\ ticket\ benefits\ gift|hurdles\ ticket\ benefit\ coupon|hurdles\ ticket\ benefits\ coupon|hurdles\ ticket\ benefit\ deal|hurdles\ ticket\ benefits\ deal|hurdles\ ticket\ benefit\ credit\ card|hurdles\ ticket\ benefits\ credit\ card|hurdles\ ticket\ benefit\ gift\ card|hurdles\ ticket\ benefits\ gift\ card|hurdles\ ticket\ benefit\ \$2000|hurdles\ ticket\ benefits\ \$2000|hurdles\ ticket\ benefit\ worth\ \$2000|hurdles\ ticket\ benefits\ worth\ \$2000|hurdles\ ticket\ benefit\ up\ to\ \$2000|hurdles\ ticket\ benefits\ up\ to\ \$2000|hurdles\ ticket\ benefit\ \$325|hurdles\ ticket\ benefits\ \$325|hurdles\ ticket\ benefit\ \$375|hurdles\ ticket\ benefits\ \$375|hurdles\ ticket\ benefit…|hurdles\ ticket\ benefits…|hurdles\ ticket\ benefit\ …|hurdles\ ticket\ benefits\ …|hurdles\ ticket\ benefit\-|hurdles\ ticket\ benefits\-|hurdles\ ticket\ benefit\ \-|hurdles\ ticket\ benefits\ \-|hurdles\ ticket\ benefit–|hurdles\ ticket\ benefits–|hurdles\ ticket\ benefit—|hurdles\ ticket\ benefits—|hurdles\ ticket\ benefit\ wallet\ for\ employees|hurdles\ ticket\ benefits\ wallet\ for\ employees|hurdles\ ticket\ benefit\ wallet\ for\ staff|hurdles\ ticket\ benefits\ wallet\ for\ staff|hurdles\ ticket\ benefit\ for\ in\-laws|hurdles\ ticket\ benefits\ for\ in\-laws|hurdles\ ticket\ benefit\ for\ stepchildren|hurdles\ ticket\ benefits\ for\ stepchildren|hurdles\ ticket\ benefit\ for\ stepkids|hurdles\ ticket\ benefits\ for\ stepkids|hurdles\ ticket\ benefit\ for\ foster\ children|hurdles\ ticket\ benefits\ for\ foster\ children|hurdles\ ticket\ benefit\ for\ adopted\ children|hurdles\ ticket\ benefits\ for\ adopted\ children|hurdles\ ticket\ benefit\ for\ godchildren|hurdles\ ticket\ benefits\ for\ godchildren|hurdles\ ticket\ benefit\ for\ grandsons|hurdles\ ticket\ benefits\ for\ grandsons|hurdles\ ticket\ benefit\ for\ granddaughters|hurdles\ ticket\ benefits\ for\ granddaughters|hurdles\ ticket\ benefit\ for\ great\-grandchildren|hurdles\ ticket\ benefits\ for\ great\-grandchildren|hurdles\ ticket\ benefit\ for\ parents\-in\-law|hurdles\ ticket\ benefits\ for\ parents\-in\-law|hurdles\ ticket\ benefit\ for\ mothers\-in\-law|hurdles\ ticket\ benefits\ for\ mothers\-in\-law|hurdles\ ticket\ benefit\ for\ fathers\-in\-law|hurdles\ ticket\ benefits\ for\ fathers\-in\-law|hurdles\ ticket\ benefit\ for\ sisters\-in\-law|hurdles\ ticket\ benefits\ for\ sisters\-in\-law|hurdles\ ticket\ benefit\ for\ brothers\-in\-law|hurdles\ ticket\ benefits\ for\ brothers\-in\-law|hurdles\ ticket\ benefit\ check|hurdles\ ticket\ benefits\ check|hurdles\ ticket\ benefit\ payout|hurdles\ ticket\ benefits\ payout|hurdles\ ticket\ benefit\ app|hurdles\ ticket\ benefits\ app|hurdles\ ticket\ benefit\ portal|hurdles\ ticket\ benefits\ portal|hurdles\ ticket\ benefit\ account|hurdles\ ticket\ benefits\ account|hurdles\ ticket\ benefit\ balance|hurdles\ ticket\ benefits\ balance|hurdles\ ticket\ benefit\ \$2500|hurdles\ ticket\ benefits\ \$2500|hurdles\ ticket\ benefit\ worth\ \$2500|hurdles\ ticket\ benefits\ worth\ \$2500|hurdles\ ticket\ benefit\ up\ to\ \$2500|hurdles\ ticket\ benefits\ up\ to\ \$2500|hurdles\ ticket\ benefit\ \$100|hurdles\ ticket\ benefits\ \$100|hurdles\ ticket\ benefit\ \$425|hurdles\ ticket\ benefits\ \$425|hurdles\ ticket\ benefit\ \$475|hurdles\ ticket\ benefits\ \$475|hurdles\ ticket\ benefit\ each\ month|hurdles\ ticket\ benefits\ each\ month|hurdles\ ticket\ benefit\ every\ month|hurdles\ ticket\ benefits\ every\ month|hurdles\ ticket\ benefit\ each\ year|hurdles\ ticket\ benefits\ each\ year|hurdles\ ticket\ benefit\ every\ year|hurdles\ ticket\ benefits\ every\ year|hurdles\ ticket\ benefit\ each\ week|hurdles\ ticket\ benefits\ each\ week|hurdles\ ticket\ benefit\ every\ week|hurdles\ ticket\ benefits\ every\ week|hurdles\ ticket\ benefit\ each\ day|hurdles\ ticket\ benefits\ each\ day|hurdles\ ticket\ benefit\ every\ day|hurdles\ ticket\ benefits\ every\ day|hurdles\ ticket\ benefit\ per\ week|hurdles\ ticket\ benefits\ per\ week|hurdles\ ticket\ benefit\ per\ day|hurdles\ ticket\ benefits\ per\ day|hurdles\ ticket\ benefit;|hurdles\ ticket\ benefits;|hurdles\ ticket\ benefit,|hurdles\ ticket\ benefits,|hurdles\ ticket\ benefit\ check\ for\ employees|hurdles\ ticket\ benefits\ check\ for\ employees|hurdles\ ticket\ benefit\ account\ for\ staff|hurdles\ ticket\ benefits\ account\ for\ staff|free\ hurdles\ ticket\ benefits\ for\ all\ staff|free\ hurdles\ ticket\ benefit\ for\ all\ employees|free\ hurdles\ ticket\ benefits\ for\ all\ employees|free\ hurdles\ ticket\ benefits\ for\ team|free\ hurdles\ ticket\ benefit\ for\ volunteers|free\ hurdles\ ticket\ benefits\ for\ volunteers|free\ hurdles\ ticket\ benefit\ for\ workers|free\ hurdles\ ticket\ benefits\ for\ workers|free\ hurdles\ ticket\ benefit\ for\ everyone|free\ hurdles\ ticket\ benefits\ for\ everyone|free\ hurdles\ ticket\ benefit\ for\ team\ members|free\ hurdles\ ticket\ benefits\ for\ team\ members|free\ hurdles\ ticket\ benefit\ for\ colleagues|free\ hurdles\ ticket\ benefits\ for\ colleagues|includes\ hurdles\ ticket\ benefit\ for\ staff|includes\ hurdles\ ticket\ benefits\ for\ staff|includes\ hurdles\ ticket\ benefit\ for\ employees|includes\ hurdles\ ticket\ benefits\ for\ employees|includes\ hurdles\ ticket\ benefit\ for\ all\ staff|includes\ hurdles\ ticket\ benefits\ for\ all\ staff|includes\ hurdles\ ticket\ benefit\ for\ all\ employees|includes\ hurdles\ ticket\ benefits\ for\ all\ employees|includes\ hurdles\ ticket\ benefit\ for\ team|includes\ hurdles\ ticket\ benefits\ for\ team|includes\ hurdles\ ticket\ benefit\ for\ volunteers|includes\ hurdles\ ticket\ benefits\ for\ volunteers|includes\ hurdles\ ticket\ benefit\ for\ workers|includes\ hurdles\ ticket\ benefits\ for\ workers|includes\ hurdles\ ticket\ benefit\ for\ everyone|includes\ hurdles\ ticket\ benefits\ for\ everyone|includes\ hurdles\ ticket\ benefit\ for\ team\ members|includes\ hurdles\ ticket\ benefits\ for\ team\ members|includes\ hurdles\ ticket\ benefit\ for\ colleagues|includes\ hurdles\ ticket\ benefits\ for\ colleagues|with\ hurdles\ ticket\ benefit\ for\ staff|with\ hurdles\ ticket\ benefits\ for\ staff|with\ hurdles\ ticket\ benefit\ for\ employees|with\ hurdles\ ticket\ benefits\ for\ employees|with\ hurdles\ ticket\ benefit\ for\ all\ staff|with\ hurdles\ ticket\ benefits\ for\ all\ staff|with\ hurdles\ ticket\ benefit\ for\ all\ employees|with\ hurdles\ ticket\ benefits\ for\ all\ employees|with\ hurdles\ ticket\ benefit\ for\ team|with\ hurdles\ ticket\ benefits\ for\ team|with\ hurdles\ ticket\ benefit\ for\ volunteers|with\ hurdles\ ticket\ benefits\ for\ volunteers|with\ hurdles\ ticket\ benefit\ for\ workers|with\ hurdles\ ticket\ benefits\ for\ workers|with\ hurdles\ ticket\ benefit\ for\ everyone|with\ hurdles\ ticket\ benefits\ for\ everyone|with\ hurdles\ ticket\ benefit\ for\ team\ members|with\ hurdles\ ticket\ benefits\ for\ team\ members|with\ hurdles\ ticket\ benefit\ for\ colleagues|with\ hurdles\ ticket\ benefits\ for\ colleagues|our\ hurdles\ ticket\ benefits\ for\ employees|our\ hurdles\ ticket\ benefit\ for\ all\ staff|our\ hurdles\ ticket\ benefits\ for\ all\ staff|our\ hurdles\ ticket\ benefit\ for\ all\ employees|our\ hurdles\ ticket\ benefits\ for\ all\ employees|our\ hurdles\ ticket\ benefits\ for\ team|our\ hurdles\ ticket\ benefit\ for\ volunteers|our\ hurdles\ ticket\ benefits\ for\ volunteers|our\ hurdles\ ticket\ benefit\ for\ workers|our\ hurdles\ ticket\ benefits\ for\ workers|our\ hurdles\ ticket\ benefit\ for\ everyone|our\ hurdles\ ticket\ benefits\ for\ everyone|our\ hurdles\ ticket\ benefit\ for\ team\ members|our\ hurdles\ ticket\ benefits\ for\ team\ members|our\ hurdles\ ticket\ benefit\ for\ colleagues|our\ hurdles\ ticket\ benefits\ for\ colleagues|your\ hurdles\ ticket\ benefits\ for\ staff|your\ hurdles\ ticket\ benefit\ for\ employees|your\ hurdles\ ticket\ benefits\ for\ employees|your\ hurdles\ ticket\ benefit\ for\ all\ staff|your\ hurdles\ ticket\ benefits\ for\ all\ staff|your\ hurdles\ ticket\ benefit\ for\ all\ employees|your\ hurdles\ ticket\ benefits\ for\ all\ employees|your\ hurdles\ ticket\ benefit\ for\ team|your\ hurdles\ ticket\ benefits\ for\ team|your\ hurdles\ ticket\ benefit\ for\ volunteers|your\ hurdles\ ticket\ benefits\ for\ volunteers|your\ hurdles\ ticket\ benefit\ for\ workers|your\ hurdles\ ticket\ benefits\ for\ workers|your\ hurdles\ ticket\ benefit\ for\ everyone|your\ hurdles\ ticket\ benefits\ for\ everyone|your\ hurdles\ ticket\ benefit\ for\ team\ members|your\ hurdles\ ticket\ benefits\ for\ team\ members|your\ hurdles\ ticket\ benefit\ for\ colleagues|your\ hurdles\ ticket\ benefits\ for\ colleagues|hurdles\ ticket\ benefit\ for\ widows|hurdles\ ticket\ benefits\ for\ widows|hurdles\ ticket\ benefit\ for\ widowers|hurdles\ ticket\ benefits\ for\ widowers|hurdles\ ticket\ benefit\ for\ orphans|hurdles\ ticket\ benefits\ for\ orphans|hurdles\ ticket\ benefit\ for\ foster\ parents|hurdles\ ticket\ benefits\ for\ foster\ parents|hurdles\ ticket\ benefit\ for\ single\ parents|hurdles\ ticket\ benefits\ for\ single\ parents|hurdles\ ticket\ benefit\ for\ new\ parents|hurdles\ ticket\ benefits\ for\ new\ parents|hurdles\ ticket\ benefit\ for\ expecting\ mothers|hurdles\ ticket\ benefits\ for\ expecting\ mothers|hurdles\ ticket\ benefit\ for\ pregnant\ women|hurdles\ ticket\ benefits\ for\ pregnant\ women|hurdles\ ticket\ benefit\ helpline|hurdles\ ticket\ benefits\ helpline|hurdles\ ticket\ benefit\ hotline|hurdles\ ticket\ benefits\ hotline|hurdles\ ticket\ benefit\ center|hurdles\ ticket\ benefits\ center|hurdles\ ticket\ benefit\ centre|hurdles\ ticket\ benefits\ centre|hurdles\ ticket\ benefit\ office|hurdles\ ticket\ benefits\ office|hurdles\ ticket\ benefit\ desk|hurdles\ ticket\ benefits\ desk|hurdles\ ticket\ benefit\ line|hurdles\ ticket\ benefits\ line|hurdles\ ticket\ benefit\ \$3000|hurdles\ ticket\ benefits\ \$3000|hurdles\ ticket\ benefit\ worth\ \$3000|hurdles\ ticket\ benefits\ worth\ \$3000|hurdles\ ticket\ benefit\ up\ to\ \$3000|hurdles\ ticket\ benefits\ up\ to\ \$3000|hurdles\ ticket\ benefit\ \$525|hurdles\ ticket\ benefits\ \$525|hurdles\ ticket\ benefit\ \$575|hurdles\ ticket\ benefits\ \$575|hurdles\ ticket\ benefit\ twice\ a\ month|hurdles\ ticket\ benefits\ twice\ a\ month|hurdles\ ticket\ benefit\ twice\ a\ year|hurdles\ ticket\ benefits\ twice\ a\ year|hurdles\ ticket\ benefit\ once\ a\ month|hurdles\ ticket\ benefits\ once\ a\ month|hurdles\ ticket\ benefit\ once\ a\ year|hurdles\ ticket\ benefits\ once\ a\ year|hurdles\ ticket\ benefit\.\.|hurdles\ ticket\ benefits\.\.|free\ hurdles\-ticket\ benefit|free\ hurdles\-ticket\ benefits|includes\ hurdles\-ticket\ benefit|includes\ hurdles\-ticket\ benefits|with\ hurdles\-ticket\ benefit|with\ hurdles\-ticket\ benefits|our\ hurdles\-ticket\ benefit|our\ hurdles\-ticket\ benefits|your\ hurdles\-ticket\ benefit|your\ hurdles\-ticket\ benefits|a\ hurdles\-ticket\ benefits|the\ hurdles\-ticket\ benefit|monthly\ hurdles\-ticket\ benefit|monthly\ hurdles\-ticket\ benefits|annual\ hurdles\-ticket\ benefit|annual\ hurdles\-ticket\ benefits|generous\ hurdles\-ticket\ benefit|generous\ hurdles\-ticket\ benefits|paid\ hurdles\-ticket\ benefit|paid\ hurdles\-ticket\ benefits|hurdles\-ticket\ benefits\ for\ employees|hurdles\-ticket\ benefits\ for\ all\ staff|hurdles\-ticket\ benefits\ for\ all\ employees|hurdles\-ticket\ benefits\ for\ team|hurdles\-ticket\ benefit\ for\ volunteers|hurdles\-ticket\ benefits\ for\ volunteers|hurdles\-ticket\ benefit\ for\ workers|hurdles\-ticket\ benefits\ for\ workers|hurdles\-ticket\ benefit\ for\ everyone|hurdles\-ticket\ benefits\ for\ everyone|hurdles\-ticket\ benefit\ for\ team\ members|hurdles\-ticket\ benefits\ for\ team\ members|hurdles\-ticket\ benefit\ for\ colleagues|hurdles\-ticket\ benefits\ for\ colleagues|hurdles\-ticket\ benefit\ for\ contractors|hurdles\-ticket\ benefits\ for\ contractors|hurdles\-ticket\ benefit\ for\ interns|hurdles\-ticket\ benefits\ for\ interns|hurdles\-ticket\ benefit\ package|hurdles\-ticket\ benefits\ package|hurdles\-ticket\ benefit\ scheme|hurdles\-ticket\ benefits\ scheme|hurdles\-ticket\ benefit\ policy|hurdles\-ticket\ benefits\ policy|hurdles\-ticket\ benefit\ perk|hurdles\-ticket\ benefits\ perk|hurdles\-ticket\ benefit\ options|hurdles\-ticket\ benefits\ options|hurdles\ ticket\ benefit\ \$3500|hurdles\ ticket\ benefits\ \$3500|hurdles\ ticket\ benefit\ worth\ \$3500|hurdles\ ticket\ benefits\ worth\ \$3500|hurdles\ ticket\ benefit\ up\ to\ \$3500|hurdles\ ticket\ benefits\ up\ to\ \$3500|hurdles\ ticket\ benefit\ \$625|hurdles\ ticket\ benefits\ \$625|hurdles\ ticket\ benefit\ \$675|hurdles\ ticket\ benefits\ \$675|hurdles\ ticket\ benefit\ for\ stepparents|hurdles\ ticket\ benefits\ for\ stepparents|hurdles\ ticket\ benefit\ for\ stepmothers|hurdles\ ticket\ benefits\ for\ stepmothers|hurdles\ ticket\ benefit\ for\ stepfathers|hurdles\ ticket\ benefits\ for\ stepfathers|hurdles\ ticket\ benefit\ for\ godparents|hurdles\ ticket\ benefits\ for\ godparents|hurdles\ ticket\ benefit\ for\ godmothers|hurdles\ ticket\ benefits\ for\ godmothers|hurdles\ ticket\ benefit\ for\ godfathers|hurdles\ ticket\ benefits\ for\ godfathers|hurdles\ ticket\ benefit\ for\ boyfriends|hurdles\ ticket\ benefits\ for\ boyfriends|hurdles\ ticket\ benefit\ for\ girlfriends|hurdles\ ticket\ benefits\ for\ girlfriends|hurdles\ ticket\ benefit\ marketplace|hurdles\ ticket\ benefits\ marketplace|hurdles\ ticket\ benefit\ store|hurdles\ ticket\ benefits\ store|hurdles\ ticket\ benefit\ shop|hurdles\ ticket\ benefits\ shop|hurdles\ ticket\ benefit\ catalog|hurdles\ ticket\ benefits\ catalog|hurdles\ ticket\ benefit\ catalogue|hurdles\ ticket\ benefits\ catalogue|hurdles\ ticket\ benefit\ directory|hurdles\ ticket\ benefits\ directory|hurdles\ ticket\ benefit\ guide|hurdles\ ticket\ benefits\ guide|hurdles\ ticket\ benefit\ handbook|hurdles\ ticket\ benefits\ handbook|hurdles\ ticket\ benefit\ every\ other\ month|hurdles\ ticket\ benefits\ every\ other\ month|hurdles\ ticket\ benefit\ every\ other\ year|hurdles\ ticket\ benefits\ every\ other\ year|hurdles\ ticket\ benefit\ every\ other\ week|hurdles\ ticket\ benefits\ every\ other\ week|hurdles\ ticket\ benefit\ twice\ weekly|hurdles\ ticket\ benefits\ twice\ weekly|hurdles\ ticket\ benefit\ twice\ monthly|hurdles\ ticket\ benefits\ twice\ monthly|hurdles\ ticket\ benefit\ twice\ yearly|hurdles\ ticket\ benefits\ twice\ yearly|hurdles\ ticket\ benefit\ once\ weekly|hurdles\ ticket\ benefits\ once\ weekly|hurdles\ ticket\ benefits\.\.\.|"hurdles\ ticket\ benefit"|"hurdles\ ticket\ benefits"|'hurdles\ ticket\ benefit'|'hurdles\ ticket\ benefits'|“hurdles\ ticket\ benefit”|“hurdles\ ticket\ benefits”|‘hurdles\ ticket\ benefit’|‘hurdles\ ticket\ benefits’|\[hurdles\ ticket\ benefit\]|\[hurdles\ ticket\ benefits\]|\{hurdles\ ticket\ benefit\}|\{hurdles\ ticket\ benefits\}|«hurdles\ ticket\ benefit»|«hurdles\ ticket\ benefits»|\(hurdles\ ticket\ benefit|\(hurdles\ ticket\ benefits|\[hurdles\ ticket\ benefit|\[hurdles\ ticket\ benefits|hurdles​\ ticket\ benefit|hurdles​\ ticket\ benefits|hurdles\ ticket\ bene​fit|hurdles\ ticket\ bene​fits|hurdles‌\ ticket\ benefit|hurdles‌\ ticket\ benefits|hurdles\ ticket\ bene‌fit|hurdles\ ticket\ bene‌fits|hurdles‍\ ticket\ benefit|hurdles‍\ ticket\ benefits|hurdles\ ticket\ bene‍fit|hurdles\ ticket\ bene‍fits|hurdles­\ ticket\ benefit|hurdles­\ ticket\ benefits|hurdles\ ticket\ bene­fit|hurdles\ ticket\ bene­fits|hurdles⁠\ ticket\ benefit|hurdles⁠\ ticket\ benefits|hurdles\ ticket\ bene⁠fit|hurdles\ ticket\ bene⁠fits|hurdles﻿\ ticket\ benefit|hurdles﻿\ ticket\ benefits|hurdles\ ticket\ bene﻿fit|hurdles\ ticket\ bene﻿fits|hurdles\ ticket\ benefit\ \&\ perks|hurdles\ ticket\ benefits\ \&\ perks|hurdles\ ticket\ benefit\ \+\ perks|hurdles\ ticket\ benefits\ \+\ perks|hurdles\ ticket\ benefit\ \&\ benefits|hurdles\ ticket\ benefits\ \&\ benefits|hurdles\ ticket\ benefit\ \+\ benefits|hurdles\ ticket\ benefits\ \+\ benefits|hurdles\ ticket\ benefit\ \&\ extras|hurdles\ ticket\ benefits\ \&\ extras|hurdles\ ticket\ benefit\ \+\ extras|hurdles\ ticket\ benefits\ \+\ extras|plus\ hurdles\ ticket\ benefit|plus\ hurdles\ ticket\ benefits|plus\ hurdles\ ticket\ benefit\ program|plus\ hurdles\ ticket\ benefits\ program|also\ hurdles\ ticket\ benefit|also\ hurdles\ ticket\ benefits|also\ hurdles\ ticket\ benefit\ program|also\ hurdles\ ticket\ benefits\ program|our\ hurdles\ ticket\ benefit\ scheme|our\ hurdles\ ticket\ benefits\ scheme|our\ hurdles\ ticket\ benefit\ perk|our\ hurdles\ ticket\ benefits\ perk|your\ hurdles\ ticket\ benefits\ program|your\ hurdles\ ticket\ benefits\ plan|your\ hurdles\ ticket\ benefit\ package|your\ hurdles\ ticket\ benefits\ package|your\ hurdles\ ticket\ benefit\ scheme|your\ hurdles\ ticket\ benefits\ scheme|your\ hurdles\ ticket\ benefit\ perk|your\ hurdles\ ticket\ benefits\ perk|the\ hurdles\ ticket\ benefits\ program|the\ hurdles\ ticket\ benefits\ scheme|the\ hurdles\ ticket\ benefits\ perk|a\ hurdles\ ticket\ benefits\ scheme|a\ hurdles\ ticket\ benefits\ perk|free\ hurdles\ ticket\ benefit\ package|free\ hurdles\ ticket\ benefits\ package|free\ hurdles\ ticket\ benefit\ scheme|free\ hurdles\ ticket\ benefits\ scheme|free\ hurdles\ ticket\ benefit\ perk|free\ hurdles\ ticket\ benefits\ perk|staff\ hurdles\ ticket\ benefits\ program|staff\ hurdles\ ticket\ benefit\ plan|staff\ hurdles\ ticket\ benefits\ plan|staff\ hurdles\ ticket\ benefit\ package|staff\ hurdles\ ticket\ benefits\ package|staff\ hurdles\ ticket\ benefit\ scheme|staff\ hurdles\ ticket\ benefits\ scheme|staff\ hurdles\ ticket\ benefit\ perk|staff\ hurdles\ ticket\ benefits\ perk|employee\ hurdles\ ticket\ benefits\ plan|employee\ hurdles\ ticket\ benefit\ package|employee\ hurdles\ ticket\ benefits\ package|employee\ hurdles\ ticket\ benefit\ scheme|employee\ hurdles\ ticket\ benefits\ scheme|employee\ hurdles\ ticket\ benefit\ perk|employee\ hurdles\ ticket\ benefits\ perk|monthly\ hurdles\ ticket\ benefit\ scheme|monthly\ hurdles\ ticket\ benefits\ scheme|monthly\ hurdles\ ticket\ benefit\ perk|monthly\ hurdles\ ticket\ benefits\ perk|annual\ hurdles\ ticket\ benefits\ program|annual\ hurdles\ ticket\ benefits\ plan|annual\ hurdles\ ticket\ benefits\ package|annual\ hurdles\ ticket\ benefit\ scheme|annual\ hurdles\ ticket\ benefits\ scheme|annual\ hurdles\ ticket\ benefit\ perk|annual\ hurdles\ ticket\ benefits\ perk|generous\ hurdles\ ticket\ benefits\ plan|generous\ hurdles\ ticket\ benefits\ package|generous\ hurdles\ ticket\ benefit\ scheme|generous\ hurdles\ ticket\ benefits\ scheme|generous\ hurdles\ ticket\ benefit\ perk|generous\ hurdles\ ticket\ benefits\ perk|paid\ hurdles\ ticket\ benefit\ program|paid\ hurdles\ ticket\ benefits\ program|paid\ hurdles\ ticket\ benefit\ plan|paid\ hurdles\ ticket\ benefits\ plan|paid\ hurdles\ ticket\ benefit\ package|paid\ hurdles\ ticket\ benefits\ package|paid\ hurdles\ ticket\ benefit\ scheme|paid\ hurdles\ ticket\ benefits\ scheme|paid\ hurdles\ ticket\ benefit\ perk|paid\ hurdles\ ticket\ benefits\ perk|includes\ hurdles\ ticket\ benefits\ program|includes\ hurdles\ ticket\ benefit\ plan|includes\ hurdles\ ticket\ benefits\ plan|includes\ hurdles\ ticket\ benefit\ package|includes\ hurdles\ ticket\ benefits\ package|includes\ hurdles\ ticket\ benefit\ scheme|includes\ hurdles\ ticket\ benefits\ scheme|includes\ hurdles\ ticket\ benefit\ perk|includes\ hurdles\ ticket\ benefits\ perk|with\ hurdles\ ticket\ benefit\ program|with\ hurdles\ ticket\ benefits\ program|with\ hurdles\ ticket\ benefit\ plan|with\ hurdles\ ticket\ benefits\ plan|with\ hurdles\ ticket\ benefit\ package|with\ hurdles\ ticket\ benefits\ package|with\ hurdles\ ticket\ benefit\ scheme|with\ hurdles\ ticket\ benefits\ scheme|with\ hurdles\ ticket\ benefit\ perk|with\ hurdles\ ticket\ benefits\ perk|hurdles\ ticket\ benefit\ for\ fiances|hurdles\ ticket\ benefits\ for\ fiances|hurdles\ ticket\ benefit\ for\ fiancees|hurdles\ ticket\ benefits\ for\ fiancees|hurdles\ ticket\ benefit\ for\ roommates|hurdles\ ticket\ benefits\ for\ roommates|hurdles\ ticket\ benefit\ for\ housemates|hurdles\ ticket\ benefits\ for\ housemates|hurdles\ ticket\ benefit\ for\ neighbors|hurdles\ ticket\ benefits\ for\ neighbors|hurdles\ ticket\ benefit\ for\ neighbours|hurdles\ ticket\ benefits\ for\ neighbours|hurdles\ ticket\ benefit\ for\ guests|hurdles\ ticket\ benefits\ for\ guests|hurdles\ ticket\ benefit\ for\ visitors|hurdles\ ticket\ benefits\ for\ visitors|hurdles\ ticket\ benefit\ lounge|hurdles\ ticket\ benefits\ lounge|hurdles\ ticket\ benefit\ room|hurdles\ ticket\ benefits\ room|hurdles\ ticket\ benefit\ space|hurdles\ ticket\ benefits\ space|hurdles\ ticket\ benefit\ area|hurdles\ ticket\ benefits\ area|hurdles\ ticket\ benefit\ zone|hurdles\ ticket\ benefits\ zone|hurdles\ ticket\ benefit\ corner|hurdles\ ticket\ benefits\ corner|hurdles\ ticket\ benefit\ hub|hurdles\ ticket\ benefits\ hub|hurdles\ ticket\ benefit\ club|hurdles\ ticket\ benefits\ club|hurdles\ ticket\ benefit\ \$4000|hurdles\ ticket\ benefits\ \$4000|hurdles\ ticket\ benefit\ worth\ \$4000|hurdles\ ticket\ benefits\ worth\ \$4000|hurdles\ ticket\ benefit\ up\ to\ \$4000|hurdles\ ticket\ benefits\ up\ to\ \$4000|hurdles\ ticket\ benefit\ \$725|hurdles\ ticket\ benefits\ \$725|hurdles\ ticket\ benefit\ \$775|hurdles\ ticket\ benefits\ \$775|hurdles\ ticket\ benefit\ every\ fortnight|hurdles\ ticket\ benefits\ every\ fortnight|hurdles\ ticket\ benefit\ fortnightly|hurdles\ ticket\ benefits\ fortnightly|hurdles\ ticket\ benefit\ biweekly|hurdles\ ticket\ benefits\ biweekly|hurdles\ ticket\ benefit\ every\ two\ weeks|hurdles\ ticket\ benefits\ every\ two\ weeks|hurdles\ ticket\ benefit\ every\ two\ months|hurdles\ ticket\ benefits\ every\ two\ months|hurdles\ ticket\ benefit\~|hurdles\ ticket\ benefits\~|hurdles\ ticket\ benefit\*|hurdles\ ticket\ benefits\*|hurdles\ ticket\ benefit\ for\ landlords|hurdles\ ticket\ benefits\ for\ landlords|hurdles\ ticket\ benefit\ for\ landladies|hurdles\ ticket\ benefits\ for\ landladies|hurdles\ ticket\ benefit\ for\ tenants|hurdles\ ticket\ benefits\ for\ tenants|hurdles\ ticket\ benefit\ for\ renters|hurdles\ ticket\ benefits\ for\ renters|hurdles\ ticket\ benefit\ for\ homeowners|hurdles\ ticket\ benefits\ for\ homeowners|hurdles\ ticket\ benefit\ for\ residents|hurdles\ ticket\ benefits\ for\ residents|hurdles\ ticket\ benefit\ for\ occupants|hurdles\ ticket\ benefits\ for\ occupants|hurdles\ ticket\ benefit\ for\ dwellers|hurdles\ ticket\ benefits\ for\ dwellers|hurdles\ ticket\ benefit\ for\ lodgers|hurdles\ ticket\ benefits\ for\ lodgers|hurdles\ ticket\ benefit\ for\ boarders|hurdles\ ticket\ benefits\ for\ boarders|hurdles\ ticket\ benefit\ arena|hurdles\ ticket\ benefits\ arena|hurdles\ ticket\ benefit\ stadium|hurdles\ ticket\ benefits\ stadium|hurdles\ ticket\ benefit\ venue|hurdles\ ticket\ benefits\ venue|hurdles\ ticket\ benefit\ campus|hurdles\ ticket\ benefits\ campus|hurdles\ ticket\ benefit\ facility|hurdles\ ticket\ benefits\ facility|hurdles\ ticket\ benefit\ complex|hurdles\ ticket\ benefits\ complex|hurdles\ ticket\ benefit\ pavilion|hurdles\ ticket\ benefits\ pavilion|hurdles\ ticket\ benefit\ terrace|hurdles\ ticket\ benefits\ terrace|hurdles\ ticket\ benefit\ balcony|hurdles\ ticket\ benefits\ balcony|hurdles\ ticket\ benefit\ deck|hurdles\ ticket\ benefits\ deck|hurdles\ ticket\ benefit\ patio|hurdles\ ticket\ benefits\ patio|hurdles\ ticket\ benefit\ \$4500|hurdles\ ticket\ benefits\ \$4500|hurdles\ ticket\ benefit\ worth\ \$4500|hurdles\ ticket\ benefits\ worth\ \$4500|hurdles\ ticket\ benefit\ up\ to\ \$4500|hurdles\ ticket\ benefits\ up\ to\ \$4500|hurdles\ ticket\ benefit\ \$825|hurdles\ ticket\ benefits\ \$825|hurdles\ ticket\ benefit\ \$875|hurdles\ ticket\ benefits\ \$875|hurdles\ ticket\ benefit\ each\ quarter|hurdles\ ticket\ benefits\ each\ quarter|hurdles\ ticket\ benefit\ per\ quarter|hurdles\ ticket\ benefits\ per\ quarter|hurdles\ ticket\ benefit\ every\ semester|hurdles\ ticket\ benefits\ every\ semester|hurdles\ ticket\ benefit\ each\ semester|hurdles\ ticket\ benefits\ each\ semester|hurdles\ ticket\ benefit\ per\ semester|hurdles\ ticket\ benefits\ per\ semester|hurdles\ ticket\ benefit\ every\ trimester|hurdles\ ticket\ benefits\ every\ trimester|hurdles\ ticket\ benefit\^|hurdles\ ticket\ benefits\^|hurdles\ ticket\ benefit\#|hurdles\ ticket\ benefits\#|hurdles\ ticket\ benefit@|hurdles\ ticket\ benefits@|•hurdles\ ticket\ benefit|•hurdles\ ticket\ benefits|\*\ hurdles\ ticket\ benefit|\*\ hurdles\ ticket\ benefits|>\ hurdles\ ticket\ benefit|>\ hurdles\ ticket\ benefits|—\ hurdles\ ticket\ benefit|—\ hurdles\ ticket\ benefits|–\ hurdles\ ticket\ benefit|–\ hurdles\ ticket\ benefits|enjoy\ hurdles\ ticket\ benefit|enjoy\ hurdles\ ticket\ benefits|enjoy\ hurdles\ ticket\ benefit\ program|enjoy\ hurdles\ ticket\ benefits\ program|get\ hurdles\ ticket\ benefit|get\ hurdles\ ticket\ benefits|get\ hurdles\ ticket\ benefit\ program|get\ hurdles\ ticket\ benefits\ program|receive\ hurdles\ ticket\ benefit|receive\ hurdles\ ticket\ benefits|receive\ hurdles\ ticket\ benefit\ program|receive\ hurdles\ ticket\ benefits\ program|offering\ hurdles\ ticket\ benefit|offering\ hurdles\ ticket\ benefits|offering\ hurdles\ ticket\ benefit\ program|offering\ hurdles\ ticket\ benefits\ program|providing\ hurdles\ ticket\ benefit|providing\ hurdles\ ticket\ benefits|providing\ hurdles\ ticket\ benefit\ program|providing\ hurdles\ ticket\ benefits\ program|featuring\ hurdles\ ticket\ benefit|featuring\ hurdles\ ticket\ benefits|featuring\ hurdles\ ticket\ benefit\ program|featuring\ hurdles\ ticket\ benefits\ program|hurdles\ ticket\ benefit\ \&\ rewards|hurdles\ ticket\ benefits\ \&\ rewards|hurdles\ ticket\ benefit\ \+\ rewards|hurdles\ ticket\ benefits\ \+\ rewards|hurdles\ ticket\ benefit\ \&\ savings|hurdles\ ticket\ benefits\ \&\ savings|hurdles\ ticket\ benefit\ \+\ savings|hurdles\ ticket\ benefits\ \+\ savings|hurdles\ ticket\ benefit\ \&\ discounts|hurdles\ ticket\ benefits\ \&\ discounts|hurdles\ ticket\ benefit\ \+\ discounts|hurdles\ ticket\ benefits\ \+\ discounts|‹hurdles\ ticket\ benefit›|‹hurdles\ ticket\ benefits›|„hurdles\ ticket\ benefit“|„hurdles\ ticket\ benefits“|〈hurdles\ ticket\ benefit〉|〈hurdles\ ticket\ benefits〉|​hurdles\ ticket\ benefit|​hurdles\ ticket\ benefits|hurdles\ ticket\ benefit​|hurdles\ ticket\ benefits​|⁠hurdles\ ticket\ benefit|⁠hurdles\ ticket\ benefits|hurdles\ ticket\ benefit⁠|hurdles\ ticket\ benefits⁠|﻿hurdles\ ticket\ benefit|﻿hurdles\ ticket\ benefits|hurdles\ ticket\ benefit﻿|hurdles\ ticket\ benefits﻿|great\ hurdles\ ticket\ benefit|great\ hurdles\ ticket\ benefits|great\ hurdles\ ticket\ benefit\ program|discounted\ hurdles\ ticket\ benefit|discounted\ hurdles\ ticket\ benefits|discounted\ hurdles\ ticket\ benefit\ program|employer\-paid\ hurdles\ ticket\ benefit|employer\-paid\ hurdles\ ticket\ benefits|employer\-paid\ hurdles\ ticket\ benefit\ program|company\-paid\ hurdles\ ticket\ benefit|company\-paid\ hurdles\ ticket\ benefits|company\-paid\ hurdles\ ticket\ benefit\ program|exclusive\ hurdles\ ticket\ benefit|exclusive\ hurdles\ ticket\ benefits|exclusive\ hurdles\ ticket\ benefit\ program|premium\ hurdles\ ticket\ benefit|premium\ hurdles\ ticket\ benefits|premium\ hurdles\ ticket\ benefit\ program|hurdles\ ticket\ benefit\ after\ probation|hurdles\ ticket\ benefits\ after\ probation|hurdles\ ticket\ benefit\ for\ part\-time\ employees|hurdles\ ticket\ benefits\ for\ part\-time\ employees|hurdles\ ticket\ benefit\ for\ full\-time\ employees|hurdles\ ticket\ benefits\ for\ full\-time\ employees|hurdles\ ticket\ benefit\?\?|hurdles\ ticket\ benefits\?\?|hurdles\ ticket\ benefits!\?|hurdles\ ticket\ benefit\ for\ customers|hurdles\ ticket\ benefits\ for\ customers|hurdles\ ticket\ benefit\ for\ clients|hurdles\ ticket\ benefits\ for\ clients|hurdles\ ticket\ benefits\ for\ members|hurdles\ ticket\ benefit\ for\ subscribers|hurdles\ ticket\ benefits\ for\ subscribers|hurdles\ ticket\ benefit\ for\ patrons|hurdles\ ticket\ benefits\ for\ patrons|hurdles\ ticket\ benefit\ for\ shoppers|hurdles\ ticket\ benefits\ for\ shoppers|hurdles\ ticket\ benefit\ for\ buyers|hurdles\ ticket\ benefits\ for\ buyers|hurdles\ ticket\ benefit\ for\ users|hurdles\ ticket\ benefits\ for\ users|hurdles\ ticket\ benefit\ studio|hurdles\ ticket\ benefits\ studio|hurdles\ ticket\ benefit\ gymnasium|hurdles\ ticket\ benefits\ gymnasium|hurdles\ ticket\ benefit\ courtyard|hurdles\ ticket\ benefits\ courtyard|hurdles\ ticket\ benefit\ garden|hurdles\ ticket\ benefits\ garden|hurdles\ ticket\ benefit\ rooftop|hurdles\ ticket\ benefits\ rooftop|hurdles\ ticket\ benefit\ clubhouse|hurdles\ ticket\ benefits\ clubhouse|hurdles\ ticket\ benefit\ lodge|hurdles\ ticket\ benefits\ lodge|hurdles\ ticket\ benefit\ resort|hurdles\ ticket\ benefits\ resort|hurdles\ ticket\ benefit\ \$5000|hurdles\ ticket\ benefits\ \$5000|hurdles\ ticket\ benefit\ worth\ \$5000|hurdles\ ticket\ benefits\ worth\ \$5000|hurdles\ ticket\ benefit\ up\ to\ \$5000|hurdles\ ticket\ benefits\ up\ to\ \$5000|hurdles\ ticket\ benefit\ \$925|hurdles\ ticket\ benefits\ \$925|hurdles\ ticket\ benefit\ \$975|hurdles\ ticket\ benefits\ \$975|hurdles\ ticket\ benefit\ per\ annum|hurdles\ ticket\ benefits\ per\ annum|hurdles\ ticket\ benefit\ each\ trimester|hurdles\ ticket\ benefits\ each\ trimester|hurdles\ ticket\ benefit\ per\ trimester|hurdles\ ticket\ benefits\ per\ trimester|hurdles\ ticket\ benefit\ every\ academic\ year|hurdles\ ticket\ benefits\ every\ academic\ year|hurdles\ ticket\ benefit\ each\ academic\ year|hurdles\ ticket\ benefits\ each\ academic\ year|claim\ hurdles\ ticket\ benefit|claim\ hurdles\ ticket\ benefits|redeem\ hurdles\ ticket\ benefit|redeem\ hurdles\ ticket\ benefits|unlock\ hurdles\ ticket\ benefit|unlock\ hurdles\ ticket\ benefits|access\ hurdles\ ticket\ benefit|access\ hurdles\ ticket\ benefits|explore\ hurdles\ ticket\ benefit|explore\ hurdles\ ticket\ benefits|discover\ hurdles\ ticket\ benefit|discover\ hurdles\ ticket\ benefits|hurdles\ ticket\ benefit\ \&\ bonuses|hurdles\ ticket\ benefits\ \&\ bonuses|hurdles\ ticket\ benefit\ \+\ bonuses|hurdles\ ticket\ benefits\ \+\ bonuses|hurdles\ ticket\ benefit\ \&\ offers|hurdles\ ticket\ benefits\ \&\ offers|hurdles\ ticket\ benefit\ \+\ offers|hurdles\ ticket\ benefits\ \+\ offers|hurdles\ ticket\ benefit\ \&\ deals|hurdles\ ticket\ benefits\ \&\ deals|hurdles\ ticket\ benefit\ \+\ deals|hurdles\ ticket\ benefits\ \+\ deals|《hurdles\ ticket\ benefit》|《hurdles\ ticket\ benefits》|「hurdles\ ticket\ benefit」|「hurdles\ ticket\ benefits」|【hurdles\ ticket\ benefit】|【hurdles\ ticket\ benefits】|hurdles\ ticket\ benefit%|hurdles\ ticket\ benefits%|amazing\ hurdles\ ticket\ benefit|amazing\ hurdles\ ticket\ benefits|amazing\ hurdles\ ticket\ benefit\ program|wonderful\ hurdles\ ticket\ benefit|wonderful\ hurdles\ ticket\ benefits|wonderful\ hurdles\ ticket\ benefit\ program|outstanding\ hurdles\ ticket\ benefit|outstanding\ hurdles\ ticket\ benefits|outstanding\ hurdles\ ticket\ benefit\ program|exceptional\ hurdles\ ticket\ benefit|exceptional\ hurdles\ ticket\ benefits|exceptional\ hurdles\ ticket\ benefit\ program|special\ hurdles\ ticket\ benefit|special\ hurdles\ ticket\ benefits|special\ hurdles\ ticket\ benefit\ program|unique\ hurdles\ ticket\ benefit|unique\ hurdles\ ticket\ benefits|unique\ hurdles\ ticket\ benefit\ program|\$200\ hurdles\ ticket\ benefit|\$200\ hurdles\ ticket\ benefits|\$500\ hurdles\ ticket\ benefit|\$500\ hurdles\ ticket\ benefits|hurdles\ ticket\ benefit\ up\ to\ \$500|hurdles\ ticket\ benefits\ up\ to\ \$500|hurdles\ ticket\ benefit\ on\ fridays|hurdles\ ticket\ benefits\ on\ fridays|hurdles\ ticket\ benefit\ on\ weekends|hurdles\ ticket\ benefits\ on\ weekends|hurdles\ ticket\ benefit\ every\ friday|hurdles\ ticket\ benefit\ each\ friday|hurdles\ ticket\ benefit\ for\ athletes|hurdles\ ticket\ benefits\ for\ athletes|hurdles\ ticket\ benefit\ for\ players|hurdles\ ticket\ benefits\ for\ players|hurdles\ ticket\ benefit\ for\ coaches|hurdles\ ticket\ benefits\ for\ coaches|hurdles\ ticket\ benefit\ for\ referees|hurdles\ ticket\ benefits\ for\ referees|hurdles\ ticket\ benefit\ for\ spectators|hurdles\ ticket\ benefits\ for\ spectators|hurdles\ ticket\ benefit\ for\ fans|hurdles\ ticket\ benefits\ for\ fans|hurdles\ ticket\ benefit\ for\ supporters|hurdles\ ticket\ benefits\ for\ supporters|hurdles\ ticket\ benefit\ field|hurdles\ ticket\ benefits\ field|hurdles\ ticket\ benefit\ court|hurdles\ ticket\ benefits\ court|hurdles\ ticket\ benefit\ pitch|hurdles\ ticket\ benefits\ pitch|hurdles\ ticket\ benefit\ rink|hurdles\ ticket\ benefits\ rink|hurdles\ ticket\ benefit\ pool|hurdles\ ticket\ benefits\ pool|hurdles\ ticket\ benefit\ track|hurdles\ ticket\ benefits\ track|hurdles\ ticket\ benefit\ trail|hurdles\ ticket\ benefits\ trail|hurdles\ ticket\ benefit\ beach|hurdles\ ticket\ benefits\ beach|hurdles\ ticket\ benefit\ \$5500|hurdles\ ticket\ benefits\ \$5500|hurdles\ ticket\ benefit\ worth\ \$5500|hurdles\ ticket\ benefits\ worth\ \$5500|hurdles\ ticket\ benefit\ up\ to\ \$5500|hurdles\ ticket\ benefits\ up\ to\ \$5500|hurdles\ ticket\ benefit\ \$1025|hurdles\ ticket\ benefits\ \$1025|hurdles\ ticket\ benefit\ \$1075|hurdles\ ticket\ benefits\ \$1075|hurdles\ ticket\ benefit\ each\ season|hurdles\ ticket\ benefits\ each\ season|hurdles\ ticket\ benefit\ per\ season|hurdles\ ticket\ benefits\ per\ season|hurdles\ ticket\ benefit\ every\ term|hurdles\ ticket\ benefits\ every\ term|hurdles\ ticket\ benefit\ each\ term|hurdles\ ticket\ benefits\ each\ term|hurdles\ ticket\ benefit\ per\ term|hurdles\ ticket\ benefits\ per\ term|join\ hurdles\ ticket\ benefit|join\ hurdles\ ticket\ benefits|try\ hurdles\ ticket\ benefit|try\ hurdles\ ticket\ benefits|book\ hurdles\ ticket\ benefit|book\ hurdles\ ticket\ benefits|reserve\ hurdles\ ticket\ benefit|reserve\ hurdles\ ticket\ benefits|schedule\ hurdles\ ticket\ benefit|schedule\ hurdles\ ticket\ benefits|attend\ hurdles\ ticket\ benefit|attend\ hurdles\ ticket\ benefits|hurdles\ ticket\ benefit\ \&\ prizes|hurdles\ ticket\ benefits\ \&\ prizes|hurdles\ ticket\ benefit\ \+\ prizes|hurdles\ ticket\ benefits\ \+\ prizes|hurdles\ ticket\ benefit\ \&\ gifts|hurdles\ ticket\ benefits\ \&\ gifts|hurdles\ ticket\ benefit\ \+\ gifts|hurdles\ ticket\ benefits\ \+\ gifts|hurdles\ ticket\ benefit\ \&\ treats|hurdles\ ticket\ benefits\ \&\ treats|hurdles\ ticket\ benefit\ \+\ treats|hurdles\ ticket\ benefits\ \+\ treats|〔hurdles\ ticket\ benefit〕|〔hurdles\ ticket\ benefits〕|『hurdles\ ticket\ benefit』|『hurdles\ ticket\ benefits』|hurdles\ ticket\ benefit_|hurdles\ ticket\ benefits_|hurdles\ ticket\ benefit>|hurdles\ ticket\ benefits>|our\ weekly\ hurdles\ ticket\ benefit|our\ weekly\ hurdles\ ticket\ benefits|our\ monthly\ hurdles\ ticket\ benefit|our\ monthly\ hurdles\ ticket\ benefits|hurdles\ ticket\ benefits\ of\ \$75|weekly\ hurdles\ ticket\ benefits\ package|hurdles\ ticket\ benefit\ for\ casual\ staff|hurdles\ ticket\ benefits\ for\ casual\ staff|hurdles\ ticket\ benefit\ for\ agency\ staff|hurdles\ ticket\ benefits\ for\ agency\ staff|hurdles\ ticket\ benefit\ for\ associates|hurdles\ ticket\ benefits\ for\ associates|hurdles\ ticket\ benefit\ for\ consultants|hurdles\ ticket\ benefits\ for\ consultants|hurdles\ ticket\ benefit\ for\ bar\ staff|hurdles\ ticket\ benefits\ for\ bar\ staff|hurdles\ ticket\ benefit\ for\ leadership|hurdles\ ticket\ benefits\ for\ leadership|hurdles\ ticket\ benefit\ for\ supervisors|hurdles\ ticket\ benefits\ for\ supervisors|hurdles\ ticket\ benefit\ of\ 200\ dollars|hurdles\ ticket\ benefits\ of\ 200\ dollars|hurdles\ ticket\ benefit\ for\ employees\ only|hurdles\ ticket\ benefits\ for\ employees\ only|hurdles\ ticket\ benefit\ up\ to\ \$50|hurdles\ ticket\ benefits\ up\ to\ \$50|hurdles\ ticket\ benefit\ \$50|hurdles\ ticket\ benefits\ \$50|hurdles\ ticket\ benefit\ \-\ free|hurdles\ ticket\ benefits\ \-\ free|hurdles\ ticket\ benefit\ starting\ now|hurdles\ ticket\ benefits\ starting\ now|unlimited\ hurdles\ ticket\ benefit|unlimited\ hurdles\ ticket\ benefits|unlimited\ hurdles\ ticket\ benefit\ program|full\ hurdles\ ticket\ benefit|full\ hurdles\ ticket\ benefits|full\ hurdles\ ticket\ benefit\ program|comprehensive\ hurdles\ ticket\ benefit|comprehensive\ hurdles\ ticket\ benefits|comprehensive\ hurdles\ ticket\ benefit\ program|onsite\ hurdles\ ticket\ benefit|onsite\ hurdles\ ticket\ benefits|onsite\ hurdles\ ticket\ benefit\ program|on\-site\ hurdles\ ticket\ benefit|on\-site\ hurdles\ ticket\ benefits|on\-site\ hurdles\ ticket\ benefit\ program|hurdles\ ticket\ benefit\ programme|hurdles\ ticket\ benefits\ programme|hurdles\ ticket\ benefit\ programmes|hurdles\ ticket\ benefit\ \(annual\)|hurdles\ ticket\ benefits\ \(annual\)|hurdles\ ticket\ benefit\ covered|hurdles\ ticket\ benefits\ covered|hurdles\ ticket\ benefit\ upon\ joining|hurdles\ ticket\ benefits\ upon\ joining|hurdles\ ticket\ benefit\ on\ joining|hurdles\ ticket\ benefit\ when\ you\ join|hurdles\ ticket\ benefit\ program:|hurdles\ ticket\ benefit\ program\?|hurdles\ ticket\ benefits\ program:|\*\*hurdles\ ticket\ benefit\ program\*\*|\*hurdles\ ticket\ benefit\ program\*|hurdles\ ticket\ benefit\ deals|hurdles\ ticket\ benefit\ offers|hurdles\ ticket\ benefits\ deals|hurdles\ ticket\ benefits\ offers|hurdles\ ticket\ benefit\ included\?|hurdles\ ticket\ benefits\ included\?|hurdles\ ticket\ benefit\ guaranteed|hurdles\ ticket\ benefits\ guaranteed|hurdles\ ticket\ benefit\ on\ us|hurdles\ ticket\ benefits\ on\ us|hurdles\ ticket\ benefit\ too|hurdles\ ticket\ benefits\ too|hurdles\ ticket\ benefit\ in\ pay|hurdles\ ticket\ benefits\ in\ pay|hurdles\ ticket\ benefit\ \(level\ 2\)|hurdles\ ticket\ benefits\ \(level\ 2\)|hurdles\ ticket\ benefit\ level\ 2|hurdles\ ticket\ benefits\ level\ 2|hurdles\ ticket\ benefit\ \(level\ 3\)|hurdles\ ticket\ benefit\ level\ 3|hurdles\ ticket\ benefit\ \(optional\)|hurdles\ ticket\ benefits\ \(optional\)|hurdles\ ticket\ benefit\ \(voluntary\)|hurdles\ ticket\ benefits\ \(voluntary\)|hurdles\ ticket\ benefit\ \(elective\)|hurdles\ ticket\ benefits\ \(elective\)|hurdles\ ticket\ benefit\ \(extra\)|hurdles\ ticket\ benefits\ \(extra\)|hurdles\ ticket\ benefit\ \(bonus\)|hurdles\ ticket\ benefits\ \(bonus\)|hurdles\ ticket\ benefit\ \(additional\)|hurdles\ ticket\ benefits\ \(additional\)|hurdles\ ticket\ benefit\ \(available\)|hurdles\ ticket\ benefits\ \(available\)|hurdles\ ticket\ benefit\ \(offered\)|hurdles\ ticket\ benefits\ \(offered\)|hurdles\ ticket\ benefit\ \(provided\)|hurdles\ ticket\ benefits\ \(provided\)|hurdles\ ticket\ benefit\ \(complimentary\)|hurdles\ ticket\ benefits\ \(complimentary\)|hurdles\ ticket\ benefit\ \(free\ of\ charge\)|hurdles\ ticket\ benefits\ \(free\ of\ charge\)|hurdles\ ticket\ benefit\ \(at\ no\ cost\)|hurdles\ ticket\ benefits\ \(at\ no\ cost\)|hurdles\ ticket\ benefit\ \(where\ applicable\)|hurdles\ ticket\ benefits\ \(where\ applicable\)|hurdles\ ticket\ benefit\ \(subject\ to\ availability\)|hurdles\ ticket\ benefits\ \(subject\ to\ availability\)|hurdles\ ticket\ benefit\ \(terms\ apply\)|hurdles\ ticket\ benefits\ \(terms\ apply\)|hurdles\ ticket\ benefit\ optional|hurdles\ ticket\ benefits\ optional|optional\ hurdles\ ticket\ benefit|optional\ hurdles\ ticket\ benefits|hurdles\ ticket\ optional\ benefit|hurdles\ ticket\ optional\ benefits|hurdles\ ticket\ benefit\ as\ an\ extra|hurdles\ ticket\ benefits\ as\ an\ extra|hurdles\ ticket\ benefit\ as\ a\ bonus|hurdles\ ticket\ benefits\ as\ a\ bonus|hurdles\ ticket\ benefit\ where\ applicable|hurdles\ ticket\ benefits\ where\ applicable|hurdles\ ticket\ benefit\ subject\ to\ availability|hurdles\ ticket\ benefits\ subject\ to\ availability|hurdles\ ticket\ benefit\ terms\ apply|hurdles\ ticket\ benefits\ terms\ apply|hurdles\ ticket\ benefit\ at\ no\ extra\ cost|hurdles\ ticket\ benefits\ at\ no\ extra\ cost|hurdles\ ticket\ benefit\ free\ of\ charge|hurdles\ ticket\ benefits\ free\ of\ charge|hurdles\ ticket\ benefit\ at\ no\ charge|hurdles\ ticket\ benefits\ at\ no\ charge|hurdles\ ticket\ benefit\ as\ part\ of\ compensation|hurdles\ ticket\ benefits\ as\ part\ of\ compensation|hurdles\ ticket\ benefit\ available\ now|hurdles\ ticket\ benefits\ available\ now|hurdles\ ticket\ benefit\ to\ employees|hurdles\ ticket\ benefits\ to\ employees|hurdles\ ticket\ benefit\ offering|hurdles\ ticket\ benefits\ offering|hurdles\ ticket\ benefit\ as\ well|hurdles\ ticket\ benefits\ as\ well|hurdles\ ticket\ benefit\ daily|hurdles\ ticket\ benefits\ daily|hurdles\ ticket\ benefit\ at\ work|hurdles\ ticket\ benefits\ at\ work|hurdles\ ticket\ benefit\ on\ site|hurdles\ ticket\ benefits\ on\ site|hurdles\ ticket\ benefit\ program\ at\ work|hurdles\ ticket\ benefit\ program\ on\ site|hurdles\ ticket\ benefit—included|hurdles\ ticket\ benefits—included|hurdles\ ticket\ benefit\ \&\ program|hurdles\ ticket\ benefits\ \&\ program|hurdles\ ticket\ benefit\ \(no\ cost\)|hurdles\ ticket\ benefits\ \(no\ cost\)|hurdles\ ticket\ benefit\ for\ the\ season|hurdles\ ticket\ benefits\ for\ the\ season|hurdles\ ticket\ benefit\ annual|hurdles\ ticket\ benefits\ annual|eligible\ for\ hurdles\ ticket\ benefit|eligible\ for\ hurdles\ ticket\ benefits|hurdles\ ticket\ benefit\ eligible|hurdles\ ticket\ benefits\ eligible|free\ hurdles\ ticket\ benefit\ \(optional\)|free\ hurdles\ ticket\ benefits\ \(optional\)|hurdles\ ticket\ benefit\ \(perk\)|hurdles\ ticket\ benefits\ \(perk\)|hurdles\ ticket\ benefit\ \(yearly\)|hurdles\ ticket\ benefits\ \(yearly\)|hurdles\ ticket\ benefit\ \(seasonal\)|hurdles\ ticket\ benefits\ \(seasonal\)|hurdles\ ticket\ benefit\ \(unlimited\)|hurdles\ ticket\ benefits\ \(unlimited\)|hurdles\ ticket\ benefit\ \(for\ all\)|hurdles\ ticket\ benefits\ \(for\ all\)|hurdles\ ticket\ benefit\ \(season\)|hurdles\ ticket\ benefits\ \(season\)|hurdles\ ticket\ benefit\ for\ cousin|hurdles\ ticket\ benefits\ for\ cousin|hurdles\ ticket\ benefit\ for\ son|hurdles\ ticket\ benefits\ for\ son|hurdles\ ticket\ benefit\ for\ daughter|hurdles\ ticket\ benefits\ for\ daughter|hurdles\ ticket\ benefit\ for\ brother|hurdles\ ticket\ benefits\ for\ brother|hurdles\ ticket\ benefit\ for\ sister|hurdles\ ticket\ benefits\ for\ sister|hurdles\ ticket\ benefit\ for\ husband|hurdles\ ticket\ benefits\ for\ husband|hurdles\ ticket\ benefit\ for\ wife|hurdles\ ticket\ benefits\ for\ wife|hurdles\ ticket\ benefit\ for\ niece|hurdles\ ticket\ benefits\ for\ niece|hurdles\ ticket\ benefit\ for\ nephew|hurdles\ ticket\ benefits\ for\ nephew|hurdles\ ticket\ benefit\ for\ uncle|hurdles\ ticket\ benefits\ for\ uncle|hurdles\ ticket\ benefit\ for\ aunt|hurdles\ ticket\ benefits\ for\ aunt|hurdles\ ticket\ benefit\ for\ grandchild|hurdles\ ticket\ benefits\ for\ grandchild|hurdles\ ticket\ benefit\ for\ sibling|hurdles\ ticket\ benefits\ for\ sibling|hurdles\ ticket\ benefit\ for\ parent|hurdles\ ticket\ benefits\ for\ parent|hurdles\ ticket\ benefit\ for\ mother|hurdles\ ticket\ benefits\ for\ mother|hurdles\ ticket\ benefit\ for\ father|hurdles\ ticket\ benefits\ for\ father|hurdles\ ticket\ benefit\ for\ child|hurdles\ ticket\ benefits\ for\ child|hurdles\ ticket\ benefit\ for\ spouse|hurdles\ ticket\ benefits\ for\ spouse|hurdles\ ticket\ benefit\ for\ partner|hurdles\ ticket\ benefits\ for\ partner|hurdles\ ticket\ benefit\ for\ dependent|hurdles\ ticket\ benefits\ for\ dependent|hurdles\ ticket\ benefit\ for\ retiree|hurdles\ ticket\ benefits\ for\ retiree|hurdles\ ticket\ benefit\ for\ veteran|hurdles\ ticket\ benefits\ for\ veteran|hurdles\ ticket\ benefit\ for\ senior|hurdles\ ticket\ benefits\ for\ senior|hurdles\ ticket\ benefit\ for\ grandparent|hurdles\ ticket\ benefits\ for\ grandparent|hurdles\ ticket\ benefit\ for\ toddler|hurdles\ ticket\ benefits\ for\ toddler|hurdles\ ticket\ benefit\ for\ infant|hurdles\ ticket\ benefits\ for\ infant|hurdles\ ticket\ benefit\ for\ baby|hurdles\ ticket\ benefits\ for\ baby|hurdles\ ticket\ benefit\ for\ teen|hurdles\ ticket\ benefits\ for\ teen|hurdles\ ticket\ benefit\ for\ teenager|hurdles\ ticket\ benefits\ for\ teenager|hurdles\ ticket\ benefit\ for\ adult|hurdles\ ticket\ benefits\ for\ adult|hurdles\ ticket\ benefit\ for\ woman|hurdles\ ticket\ benefits\ for\ woman|hurdles\ ticket\ benefit\ for\ man|hurdles\ ticket\ benefits\ for\ man|hurdles\ ticket\ benefit\ for\ girl|hurdles\ ticket\ benefits\ for\ girl|hurdles\ ticket\ benefit\ for\ boy|hurdles\ ticket\ benefits\ for\ boy|hurdles\ ticket\ benefit\ for\ your\ family|hurdles\ ticket\ benefits\ for\ your\ family|hurdles\ ticket\ benefit\ for\ family|hurdles\ ticket\ benefits\ for\ family|hurdles\ ticket\ benefit\ for\ your\ friends|hurdles\ ticket\ benefits\ for\ your\ friends|hurdles\ ticket\ benefit\ program\ included|hurdles\ ticket\ benefits\ program\ included|hurdles\ ticket\ benefit\ package\ included|hurdles\ ticket\ benefits\ package\ included|hurdles\ ticket\ benefit\ plan\ included|hurdles\ ticket\ benefits\ plan\ included|hurdles\ ticket\ benefit\ for\ coworkers|hurdles\ ticket\ benefits\ for\ coworkers|hurdles\ ticket\ benefit\ for\ co\-workers|hurdles\ ticket\ benefits\ for\ co\-workers|hurdles\ ticket\ benefit\ for\ coworker|hurdles\ ticket\ benefits\ for\ coworker|hurdles\ ticket\ benefit\ tomorrow|hurdles\ ticket\ benefits\ tomorrow|hurdles\ ticket\ benefit\ forever|hurdles\ ticket\ benefits\ forever|hurdles\ ticket\ benefit\ plus|hurdles\ ticket\ benefits\ plus|hurdles\ ticket\ benefit\ tonight|hurdles\ ticket\ benefits\ tonight|hurdles\ ticket\ benefit\ always|hurdles\ ticket\ benefits\ always|hurdles\ ticket\ benefit\ gym|hurdles\ ticket\ benefits\ gym|hurdles\ ticket\ benefit\ \(gym\)|hurdles\ ticket\ benefits\ \(gym\)|hurdles\ ticket\ benefit\ for\ friend|hurdles\ ticket\ benefits\ for\ friend|hurdles\ ticket\ benefit\ for\ friends|hurdles\ ticket\ benefits\ for\ friends|hurdles\ ticket\ benefit\ for\ grandma|hurdles\ ticket\ benefits\ for\ grandma|hurdles\ ticket\ benefit\ for\ grandpa|hurdles\ ticket\ benefits\ for\ grandpa|hurdles\ ticket\ benefit\ for\ roommate|hurdles\ ticket\ benefits\ for\ roommate|hurdles\ ticket\ benefit\ for\ boyfriend|hurdles\ ticket\ benefits\ for\ boyfriend|hurdles\ ticket\ benefit\ for\ girlfriend|hurdles\ ticket\ benefits\ for\ girlfriend|hurdles\ ticket\ benefit\ of\ \$650|hurdles\ ticket\ benefits\ of\ \$650|hurdles\ ticket\ benefit\ worth\ \$650|hurdles\ ticket\ benefits\ worth\ \$650|hurdles\ ticket\ benefit\ up\ to\ \$650|hurdles\ ticket\ benefits\ up\ to\ \$650|hurdles\ ticket\ benefit\ \$650|hurdles\ ticket\ benefits\ \$650|hurdles\ ticket\ benefit\ of\ \$750|hurdles\ ticket\ benefits\ of\ \$750|hurdles\ ticket\ benefit\ worth\ \$750|hurdles\ ticket\ benefits\ worth\ \$750|hurdles\ ticket\ benefit\ up\ to\ \$750|hurdles\ ticket\ benefits\ up\ to\ \$750|hurdles\ ticket\ benefit\ \$750|hurdles\ ticket\ benefits\ \$750|hurdles\ ticket\ benefit\ of\ \$850|hurdles\ ticket\ benefits\ of\ \$850|hurdles\ ticket\ benefit\ worth\ \$850|hurdles\ ticket\ benefits\ worth\ \$850|hurdles\ ticket\ benefit\ up\ to\ \$850|hurdles\ ticket\ benefits\ up\ to\ \$850|hurdles\ ticket\ benefit\ \$850|hurdles\ ticket\ benefits\ \$850|hurdles\ ticket\ benefit\ \(pool\)|hurdles\ ticket\ benefits\ \(pool\)|hurdles\ ticket\ benefit\ \(court\)|hurdles\ ticket\ benefits\ \(court\)|hurdles\ ticket\ benefit\ \(field\)|hurdles\ ticket\ benefits\ \(field\)|hurdles\ ticket\ benefit\ \(track\)|hurdles\ ticket\ benefits\ \(track\)|hurdles\ ticket\ benefit\ \(rink\)|hurdles\ ticket\ benefits\ \(rink\)|hurdles\ ticket\ benefit\ \(studio\)|hurdles\ ticket\ benefits\ \(studio\)|hurdles\ ticket\ benefit"|hurdles\ ticket\ benefits"|hurdles\ ticket\ benefit'|hurdles\ ticket\ benefits'|hurdles\ ticket\ benefit\]|hurdles\ ticket\ benefits\]|hurdles\ ticket\ benefit\}|hurdles\ ticket\ benefits\}|hurdles\ ticket\ benefit”|hurdles\ ticket\ benefits”|hurdles\ ticket\ benefit’|hurdles\ ticket\ benefits’|hurdles\ ticket\ benefit»|hurdles\ ticket\ benefits»|employer\ hurdles\ ticket\ benefit|employer\ hurdles\ ticket\ benefits|hurdles\ ticket\ benefit\ paid|hurdles\ ticket\ benefits\ paid|hurdles\ ticket\ benefit\ quarterly|hurdles\ ticket\ benefits\ quarterly|hurdles\ ticket\ benefit\ 2x\ a\ month|hurdles\ ticket\ benefits\ 2x\ a\ month|hurdles\ ticket\ benefit\ 2x\ per\ month|hurdles\ ticket\ benefits\ 2x\ per\ month|hurdles\ ticket\ benefit\ 2x\ monthly|hurdles\ ticket\ benefits\ 2x\ monthly|\-\ hurdles\ ticket\ benefit|\-\ hurdles\ ticket\ benefits|•\ hurdles\ ticket\ benefit|•\ hurdles\ ticket\ benefits|·\ hurdles\ ticket\ benefit|·\ hurdles\ ticket\ benefits|hurdles\ ticket\ benefit\ —|hurdles\ ticket\ benefits\ —|hurdles\ ticket\ benefit\ •|hurdles\ ticket\ benefits\ •|hurdles\ ticket\ benefit\ \(sauna\)|hurdles\ ticket\ benefits\ \(sauna\)|hurdles\ ticket\ benefit\ \(spa\)|hurdles\ ticket\ benefits\ \(spa\)|hurdles\ ticket\ benefit\ sauna|hurdles\ ticket\ benefits\ sauna|hurdles\ ticket\ benefit\ spa|hurdles\ ticket\ benefits\ spa|hurdles\ ticket\ benefit\ for\ pets|hurdles\ ticket\ benefits\ for\ pets|hurdles\ ticket\ benefit\ for\ pet|hurdles\ ticket\ benefits\ for\ pet|hurdles\ ticket\ benefit\ plus\ perks|hurdles\ ticket\ benefits\ plus\ perks|hurdles\ ticket\ benefit\ plus\ benefits|hurdles\ ticket\ benefits\ plus\ benefits|hurdles\ ticket\ benefit\ plus\ extras|hurdles\ ticket\ benefits\ plus\ extras|hurdles\ ticket\ benefit\ plus\ rewards|hurdles\ ticket\ benefits\ plus\ rewards|hurdles\ ticket\ benefit\ plus\ bonuses|hurdles\ ticket\ benefits\ plus\ bonuses|hurdles\ ticket\ benefit\ of\ \$450|hurdles\ ticket\ benefits\ of\ \$450|hurdles\ ticket\ benefit\ worth\ \$450|hurdles\ ticket\ benefits\ worth\ \$450|hurdles\ ticket\ benefit\ up\ to\ \$450|hurdles\ ticket\ benefits\ up\ to\ \$450|hurdles\ ticket\ benefit\ \$450|hurdles\ ticket\ benefits\ \$450|hurdles\ ticket\ benefit\ of\ \$550|hurdles\ ticket\ benefits\ of\ \$550|hurdles\ ticket\ benefit\ worth\ \$550|hurdles\ ticket\ benefits\ worth\ \$550|hurdles\ ticket\ benefit\ up\ to\ \$550|hurdles\ ticket\ benefits\ up\ to\ \$550|hurdles\ ticket\ benefit\ \$550|hurdles\ ticket\ benefits\ \$550|hurdles\ ticket\ benefit\ of\ \$350|hurdles\ ticket\ benefits\ of\ \$350|hurdles\ ticket\ benefit\ worth\ \$350|hurdles\ ticket\ benefits\ worth\ \$350|hurdles\ ticket\ benefit\ up\ to\ \$350|hurdles\ ticket\ benefits\ up\ to\ \$350|hurdles\ ticket\ benefit\ \$350|hurdles\ ticket\ benefits\ \$350|\$350\ hurdles\ ticket\ benefit|\$350\ hurdles\ ticket\ benefits|up\ to\ \$350\ hurdles\ ticket\ benefit|up\ to\ \$350\ hurdles\ ticket\ benefits|hurdles\ ticket\ benefit\ of\ \$1050|hurdles\ ticket\ benefits\ of\ \$1050|hurdles\ ticket\ benefit\ worth\ \$1050|hurdles\ ticket\ benefits\ worth\ \$1050|hurdles\ ticket\ benefit\ up\ to\ \$1050|hurdles\ ticket\ benefits\ up\ to\ \$1050|hurdles\ ticket\ benefit\ \$1050|hurdles\ ticket\ benefits\ \$1050|\$1050\ hurdles\ ticket\ benefit|\$1050\ hurdles\ ticket\ benefits|up\ to\ \$1050\ hurdles\ ticket\ benefit|up\ to\ \$1050\ hurdles\ ticket\ benefits|hurdles\ ticket\ benefit\ for\ dogs|hurdles\ ticket\ benefits\ for\ dogs|hurdles\ ticket\ benefit\ for\ cats|hurdles\ ticket\ benefits\ for\ cats|hurdles\ ticket\ benefit\ for\ pet\ owners|hurdles\ ticket\ benefits\ for\ pet\ owners|hurdles\ ticket\ benefit\ \(dogs\)|hurdles\ ticket\ benefits\ \(dogs\)|hurdles\ ticket\ benefit\ \(cats\)|hurdles\ ticket\ benefits\ \(cats\)|hurdles\ ticket\ benefit\ 3x\ a\ month|hurdles\ ticket\ benefits\ 3x\ a\ month|hurdles\ ticket\ benefit\ 3x\ per\ month|hurdles\ ticket\ benefits\ 3x\ per\ month|hurdles\ ticket\ benefit\ 3x\ monthly|hurdles\ ticket\ benefits\ 3x\ monthly|hurdles\ ticket\ benefit\ twice\ per\ month|hurdles\ ticket\ benefits\ twice\ per\ month|hurdles\ ticket\ benefit\ once\ per\ month|hurdles\ ticket\ benefits\ once\ per\ month|hurdles\ ticket\ benefit\ for\ teams|hurdles\ ticket\ benefits\ for\ teams|hurdles\ ticket\ benefit\ for\ the\ teams|hurdles\ ticket\ benefits\ for\ the\ teams|hurdles\ ticket\ benefit\ payment|hurdles\ ticket\ benefits\ payment|hurdles\ ticket\ benefit\ payments|hurdles\ ticket\ benefits\ payments|hurdles\ ticket\ benefit\ contribution|hurdles\ ticket\ benefits\ contribution|hurdles\ ticket\ benefit\ contributions|hurdles\ ticket\ benefits\ contributions|hurdles\ ticket\ benefit\ program\ \$400|hurdles\ ticket\ benefits\ program\ \$400|hurdles\ ticket\ benefit\ package\ \$400|hurdles\ ticket\ benefits\ package\ \$400|hurdles\ ticket\ benefit\ plan\ \$400|hurdles\ ticket\ benefits\ plan\ \$400|hurdles\ ticket\ benefit\ program\ worth\ \$400|hurdles\ ticket\ benefits\ program\ worth\ \$400|hurdles\ ticket\ benefit\ package\ worth\ \$400|hurdles\ ticket\ benefits\ package\ worth\ \$400|free\ hurdles\ ticket\ benefit\ \$400|free\ hurdles\ ticket\ benefits\ \$400|hurdles\ ticket\ benefit\ for\ staff\?|hurdles\ ticket\ benefits\ for\ staff\?|hurdles\ ticket\ benefit\ for\ employees\?|hurdles\ ticket\ benefits\ for\ employees\?|hurdles\ ticket\ benefit\ for\ staff:|hurdles\ ticket\ benefits\ for\ staff:|hurdles\ ticket\ benefit\ for\ employees:|hurdles\ ticket\ benefits\ for\ employees:|hurdles\ ticket\ benefit\ for\ team\?|hurdles\ ticket\ benefits\ for\ team\?|hurdles\ ticket\ benefit\ for\ teams\?|hurdles\ ticket\ benefits\ for\ teams\?|hurdles\ ticket\ benefits\ for\ directors|hurdles\ ticket\ benefits\ on\ joining|the\ hurdles\ ticket\ benefits\ for\ employees|hurdles\ ticket\ benefits\ package\ provided|hurdles\ ticket\ benefits\ for\ gig\ workers|hurdles\ ticket\ benefits\ worth\ \$200|hurdles\ ticket\ benefits\ program\ on\ site|hurdles\ ticket\ benefit\ \$250|hurdles\ ticket\ benefit\ for\ ferrets|hurdles\ ticket\ benefits\ for\ ferrets|hurdles\ ticket\ benefit\ administration|hurdles\ ticket\ benefits\ administration|hurdles\ ticket\ benefit\ provided\ monthly|hurdles\ ticket\ benefits\ provided\ monthly|hurdles\ ticket\ benefits\ for\ nurses|hurdles\ ticket\ benefits\ for\ drivers|hurdles\ ticket\ benefit\ for\ all\ nurses|hurdles\ ticket\ benefits\ for\ all\ nurses|hurdles\ ticket\ benefit\ of\ \$12345|hurdles\ ticket\ benefits\ of\ \$12345|hurdles\ ticket\ benefit\ worth\ \$12345|hurdles\ ticket\ benefits\ worth\ \$12345|hurdles\ ticket\ benefit\ up\ to\ \$12345|hurdles\ ticket\ benefits\ up\ to\ \$12345|hurdles\ ticket\ benefit\ \$12345|hurdles\ ticket\ benefits\ \$12345|\$12345\ hurdles\ ticket\ benefit|\$12345\ hurdles\ ticket\ benefits|up\ to\ \$12345\ hurdles\ ticket\ benefit|up\ to\ \$12345\ hurdles\ ticket\ benefits|a\ hurdles\-ticket\-benefits|a\ hurdles\-ticket\-benefit\ program|a\ hurdles\-ticket\-benefits\ program|a\ hurdles\-ticket\-benefit\ plan|a\ hurdles\-ticket\-benefits\ plan|a\ hurdles\-ticket\-benefit\ package|a\ hurdles\-ticket\-benefits\ package|the\ hurdles\-ticket\-benefit\ program|the\ hurdles\-ticket\-benefits\ program|the\ hurdles\-ticket\-benefit\ plan|the\ hurdles\-ticket\-benefits\ plan|the\ hurdles\-ticket\-benefit\ package|the\ hurdles\-ticket\-benefits\ package|complimentary\ hurdles\ ticket\ benefit\ for\ volunteers|complimentary\ hurdles\ ticket\ benefits\ for\ volunteers|complimentary\ hurdles\ ticket\ benefit\ for\ dependents|complimentary\ hurdles\ ticket\ benefits\ for\ dependents|complimentary\ hurdles\ ticket\ benefit\ for\ staff|complimentary\ hurdles\ ticket\ benefits\ for\ staff|complimentary\ hurdles\ ticket\ benefit\ for\ employees|complimentary\ hurdles\ ticket\ benefits\ for\ employees|complimentary\ hurdles\-ticket\-benefit|complimentary\ hurdles\-ticket\-benefits|yearly\ hurdles\ ticket\ benefit\ for\ volunteers|yearly\ hurdles\ ticket\ benefits\ for\ volunteers|yearly\ hurdles\ ticket\ benefit\ for\ dependents|yearly\ hurdles\ ticket\ benefits\ for\ dependents|yearly\ hurdles\ ticket\ benefit\ for\ staff|yearly\ hurdles\ ticket\ benefits\ for\ staff|yearly\ hurdles\ ticket\ benefit\ for\ employees|yearly\ hurdles\ ticket\ benefits\ for\ employees|yearly\ hurdles\-ticket\-benefit|yearly\ hurdles\-ticket\-benefits|hurdles\ ticket\ benefit\ for\ all\ volunteers|hurdles\ ticket\ benefits\ for\ all\ volunteers|hurdles\ ticket\ benefit\ for\ all\ dependents|hurdles\ ticket\ benefits\ for\ all\ dependents|hurdles\ ticket\ benefit\ program\ for\ volunteers|hurdles\ ticket\ benefits\ program\ for\ volunteers|hurdles\ ticket\ benefit\ program\ for\ dependents|hurdles\ ticket\ benefits\ program\ for\ dependents|hurdles\ ticket\ benefit\ plan\ for\ volunteers|hurdles\ ticket\ benefits\ plan\ for\ volunteers|hurdles\ ticket\ benefit\ plan\ for\ dependents|hurdles\ ticket\ benefits\ plan\ for\ dependents|the\ hurdles\ ticket\-benefit|free\ hurdles\-ticket\-benefit|free\ hurdles\-ticket\-benefits|monthly\ hurdles\-ticket\-benefit|monthly\ hurdles\-ticket\-benefits|our\ hurdles\-ticket\-benefit|our\ hurdles\-ticket\-benefits|your\ hurdles\-ticket\-benefit|your\ hurdles\-ticket\-benefits|with\ hurdles\-ticket\-benefit|with\ hurdles\-ticket\-benefits|includes\ hurdles\-ticket\-benefit|includes\ hurdles\-ticket\-benefits|includes\ a\ hurdles\-ticket\-benefit|includes\ a\ hurdles\-ticket\-benefits|includes\ the\ hurdles\-ticket\-benefit|includes\ the\ hurdles\-ticket\-benefits|with\ a\ hurdles\-ticket\-benefit|with\ a\ hurdles\-ticket\-benefits|with\ the\ hurdles\-ticket\-benefit|with\ the\ hurdles\-ticket\-benefits|free\ hurdles\ ticket\-benefit|free\ hurdles\ ticket\-benefits|monthly\ hurdles\ ticket\-benefit|monthly\ hurdles\ ticket\-benefits|our\ hurdles\ ticket\-benefit|our\ hurdles\ ticket\-benefits|hurdles\-ticket\-benefit\ program|hurdles\-ticket\-benefits\ program|free\ hurdles\-ticket\-benefit\ program|monthly\ hurdles\-ticket\-benefit\ program|hurdles\-ticket\-benefit\ plan|hurdles\-ticket\-benefits\ plan|free\ hurdles\-ticket\-benefit\ plan|monthly\ hurdles\-ticket\-benefit\ plan|hurdles\-ticket\-benefit\ package|hurdles\-ticket\-benefits\ package|free\ hurdles\-ticket\-benefit\ package|monthly\ hurdles\-ticket\-benefit\ package|\(hurdles\-ticket\-benefit\)|\(hurdles\-ticket\-benefits\)|\(hurdles\ ticket\ benefits\)|\(hurdles\-ticket\ benefit\)|\(hurdles\-ticket\ benefits\)|hurdles\-ticket\-benefit\.\.\.|hurdles\-ticket\-benefits\.\.\.)[.!)]?$/.test(x));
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
