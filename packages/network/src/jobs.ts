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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:pentathlon\ pass\ benefit|pentathlon\ pass\ benefit\ program|pentathlon\ pass\ provided\ benefit|pentathlon\ pass\ allowance\ benefit|pentathlon\ pass\ stipend\ benefit|pentathlon\ pass\ coverage\ benefit|pentathlon\ pass\ perk\ benefit\ program|pentathlon\ pass\ access\ benefit\ program|pentathlon\ pass\ benefit\ provided|employee\ pentathlon\ pass\ benefit|pentathlon\ pass\ benefit\ program\ provided|pentathlon\ pass\ benefits|pentathlon\ pass\ benefit\ included|pentathlon\ pass\ benefit\ package|includes\ pentathlon\ pass\ benefit|free\ pentathlon\ pass\ benefit|pentathlon\ pass\ benefit\-program|pentathlon\-pass\ benefit\-program|pentathlon\ pass\ benefit\ plan|pentathlon\ pass\ benefit\ offered|pentathlon\ pass\ benefits\ program|pentathlon\ pass\-benefit|pentathlon\-pass\ benefit|pentathlon\-pass\-benefit|pentathlon\ pass\-benefit\ program|pentathlon\ pass\ benefits\ package|employee\ pentathlon\ pass\ benefits|pentathlon\ pass\ benefits\ included|pentathlon\-pass\ benefits|pentathlon\ pass\ benefits\ plan|pentathlon\ pass\ benefits\ offered|includes\ pentathlon\ pass\ benefits|free\ pentathlon\ pass\ benefits|a\ pentathlon\ pass\ benefit|the\ pentathlon\ pass\ benefit|\(pentathlon\ pass\ benefit\)|pentathlon\ pass\ benefit\?|pentathlon\ pass\ benefit:|pentathlon–pass\ benefit|a\ pentathlon\ pass\ benefits|the\ pentathlon\ pass\ benefits|free\ pentathlon\ pass\ benefits\ program|includes\ pentathlon\ pass\ benefit\ program|free\ pentathlon\ pass\ benefit\ program|pentathlon\ pass\ benefit\ available|pentathlon\ pass\ benefits\ available|our\ pentathlon\ pass\ benefit|with\ pentathlon\ pass\ benefit|pentathlon\ pass–benefit|pentathlon\ pass\ benefit\ for\ employees|pentathlon\ pass\ benefits\ for\ employees|pentathlon\ pass\ benefit\ for\ staff|pentathlon\ pass\ benefits\ for\ staff|pentathlon\ pass\ benefit\ for\ all\ staff|pentathlon\ pass\ benefits\ for\ all\ staff|pentathlon—pass\ benefit|pentathlon\ pass—benefit|pentathlon—pass\ benefits|pentathlon\ pass—benefits|pentathlon–pass\ benefits|pentathlon\ pass–benefits|pentathlon\ pass\-benefits|pentathlon\-pass\-benefits|pentathlon\ pass\-benefits\ program|pentathlon\-pass\ benefits\ program|pentathlon\ pass\ benefit\ for\ all\ employees|pentathlon\ pass\ benefits\ for\ all\ employees|pentathlon\-pass\ benefit\ program|pentathlon\-pass\ benefit\ plan|pentathlon\-pass\ benefits\ plan|pentathlon\ pass\ benefit\ programs|pentathlon\ pass\ benefits\ programs|pentathlon\ pass\ benefits\-program|pentathlon–pass\ benefit\ program|pentathlon—pass\ benefit\ program|a\ pentathlon\ pass\ benefit\ program|the\ pentathlon\ pass\ benefit\ program|a\ pentathlon\ pass\ benefits\ program|pentathlon–pass–benefit|pentathlon–pass–benefits|pentathlon—pass—benefit|pentathlon\ pass\ benefit\ for\ team|pentathlon\ pass\ benefits\ for\ team|pentathlon\ pass\ benefit\ for\ the\ team|pentathlon\ pass\ benefits\ for\ the\ team|including\ pentathlon\ pass\ benefit|including\ pentathlon\ pass\ benefits|includes\ a\ pentathlon\ pass\ benefit|includes\ the\ pentathlon\ pass\ benefit|including\ a\ pentathlon\ pass\ benefit|including\ the\ pentathlon\ pass\ benefit|your\ pentathlon\ pass\ benefit|pentathlon\ pass\ benefit\ packages|pentathlon\ pass\ benefit\ plans|pentathlon\ pass\ benefits\ packages|pentathlon\ pass\ benefits\ plans|pentathlon\ pass\ benefit\ for\ everyone|pentathlon\ pass\ benefits\ for\ everyone|pentathlon\ pass\ benefit\ for\ members|pentathlon\ pass\ benefit\ for\ workers|pentathlon—pass—benefits|pentathlon\ pass\ benefit\ for\ team\ members|pentathlon\ pass\ benefit\ for\ colleagues|pentathlon\ pass\ benefits\ for\ colleagues|pentathlon\ pass\ benefit\ for\ teammates|pentathlon\ pass\ benefits\ for\ teammates|pentathlon\ pass\ benefits\ for\ workers|pentathlon\ pass\ benefit\ for\ all\ workers|pentathlon\ pass\ benefit\ for\ personnel|pentathlon\ pass\ benefits\ for\ personnel|pentathlon\ pass\ benefits\ for\ all\ workers|pentathlon\ pass\ benefits\ for\ all\ members|pentathlon\ pass\ benefit\ for\ all\ members|pentathlon\ pass\ benefit\ program\ for\ employees|pentathlon\ pass\ benefits\ program\ for\ employees|pentathlon\ pass\ benefit\ plan\ for\ staff|pentathlon\ pass\ benefits\ plan\ for\ staff|pentathlon\ pass\ benefit\ program\ for\ staff|pentathlon\ pass\ benefit\ plan\ for\ employees|pentathlon\ pass\ benefits\ program\ for\ staff|pentathlon\ pass\ benefits\ plan\ for\ employees|pentathlon\ pass\ benefit\ for\ our\ staff|pentathlon\ pass\ benefits\ for\ our\ staff|pentathlon\ pass\ benefit\ for\ our\ team|pentathlon\ pass\ benefits\ for\ our\ team|pentathlon\ pass\ benefit\ for\ our\ employees|employee\ pentathlon\ pass\ benefit\ program|employee\ pentathlon\ pass\ benefits\ program|employee\ pentathlon\ pass\ benefit\ plan|employees\ pentathlon\ pass\ benefit\ program|staff\ pentathlon\ pass\ benefit\ program|monthly\ pentathlon\ pass\ benefit|monthly\ pentathlon\ pass\ benefits|monthly\ pentathlon\ pass\ benefit\ program|monthly\ pentathlon\ pass\ benefits\ program|monthly\ pentathlon\ pass\ benefit\ plan|monthly\ pentathlon\ pass\ benefits\ plan|free\ pentathlon\ pass\ benefit\ plan|free\ pentathlon\ pass\ benefits\ plan|pentathlon\ pass\ benefit\ plan\ provided|pentathlon\ pass\ benefits\ plan\ provided|pentathlon\ pass\ benefit\ package\ provided|our\ pentathlon\ pass\ benefits|pentathlon\-pass\ benefit\ for\ staff|pentathlon\-pass\ benefits\ for\ staff|pentathlon\-pass\ benefit\ for\ employees|pentathlon\-pass\ benefit\ for\ team|pentathlon\-pass\ benefit\ for\ all\ employees|pentathlon\-pass\ benefit\ for\ all\ staff|pentathlon\ pass\ benefit\ for\ contractors|pentathlon\ pass\ benefits\ for\ contractors|pentathlon\ pass\ benefit\ scheme|pentathlon\ pass\ benefits\ scheme|a\ pentathlon\-pass\-benefit|a\ pentathlon\-pass\ benefit|a\ pentathlon\ pass\-benefit|the\ pentathlon\-pass\-benefit|the\ pentathlon\-pass\ benefits|the\ pentathlon\ pass\-benefits|the\ pentathlon\-pass\-benefits|pentathlon\-pass\ benefits\ programs|pentathlon\-pass\-benefits\ programs|pentathlon\ pass\-benefits\ programs|annual\ pentathlon\ pass\ benefit|annual\ pentathlon\ pass\ benefits|annual\ pentathlon\ pass\ benefit\ program|annual\ pentathlon\ pass\ benefit\ plan|pentathlon\ pass\ benefit\ for\ interns|pentathlon\ pass\ benefits\ for\ interns|pentathlon\ pass\ benefit\ program\ for\ interns|generous\ pentathlon\ pass\ benefit|generous\ pentathlon\ pass\ benefits|pentathlon\ pass\ benefit\ for\ you|pentathlon\ pass\ benefits\ for\ you|with\ a\ pentathlon\ pass\ benefit|with\ a\ pentathlon\ pass\ benefits|pentathlon\ pass\ benefit\ program\ for\ team|pentathlon\ pass\ benefits\ program\ for\ team|pentathlon\ pass\ benefit\ plan\ for\ team|pentathlon\ pass\ benefits\ plan\ for\ team|pentathlon\ pass\ benefit\ program\ for\ the\ team|pentathlon\ pass\ benefit\ plan\ for\ the\ team|pentathlon\ pass\ benefit\ program\ for\ our\ team|pentathlon\ pass\ benefit\ plan\ for\ our\ team|pentathlon\ pass\ benefit\ package\ for\ team|pentathlon\ pass\ benefits\ package\ for\ team|pentathlon\ pass\ benefit\ programs\ for\ team|pentathlon\ pass\ benefit\ plans\ for\ team|pentathlon\ pass\ benefit\ for\ new\ hires|pentathlon\ pass\ benefits\ for\ new\ hires|pentathlon\ pass\ benefit\ program\ for\ new\ hires|quarterly\ pentathlon\ pass\ benefit|quarterly\ pentathlon\ pass\ benefits|quarterly\ pentathlon\ pass\ benefit\ program|quarterly\ pentathlon\ pass\ benefit\ plan|pentathlon\ passs\ benefit|pentathlon\ passs\ benefits|pentathlon\ pass\ benefit\ monthly|pentathlon\ pass\ benefits\ monthly|wellness\ pentathlon\ pass\ benefit|pentathlon\ pass\ benefit\.\.\.|pentathlon\ pass\ benefit\ program\ for\ all\ employees|pentathlon\ pass\ benefit\ plan\ for\ all\ staff|pentathlon\ pass\ benefit\ package\ for\ employees|pentathlon\ pass\ benefit\ program\ for\ contractors|pentathlon\ pass\ benefit\ scheme\ for\ employees|pentathlon\ pass\ benefit\ for\ all\ team\ members|pentathlon\ pass\ benefit\ available\ for\ employees|pentathlon\ pass\ benefit\ included\ for\ staff|pentathlon\ pass\ benefit\ stipend|pentathlon\ pass\ benefit\ of\ \$100|pentathlon\ pass\ benefits\ program\ for\ all\ employees|pentathlon\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ pentathlon\ pass\ benefit|free\ monthly\ pentathlon\ pass\ benefits|monthly\ free\ pentathlon\ pass\ benefit|free\ weekly\ pentathlon\ pass\ benefit|free\ annual\ pentathlon\ pass\ benefit|free\ quarterly\ pentathlon\ pass\ benefit|weekly\ pentathlon\ pass\ benefit|weekly\ pentathlon\ pass\ benefits|daily\ pentathlon\ pass\ benefit|daily\ pentathlon\ pass\ benefits|generous\ pentathlon\ pass\ benefit\ program|generous\ pentathlon\ pass\ benefits\ program|generous\ pentathlon\ pass\ benefit\ plan|generous\ pentathlon\ pass\ benefit\ package|monthly\ pentathlon\ pass\ benefit\ package|monthly\ pentathlon\ pass\ benefits\ package|annual\ pentathlon\ pass\ benefit\ package|quarterly\ pentathlon\ pass\ benefit\ package|weekly\ pentathlon\ pass\ benefit\ package|monthly\ pentathlon\ pass\ stipend\ benefit|pentathlon\ pass\ benefit\ entitlement|pentathlon\ pass\ benefits\ entitlement|pentathlon\ pass\ benefit\ offer|pentathlon\ pass\ benefits\ offer|pentathlon\ pass\ benefit\ perk|pentathlon\ pass\ benefits\ perk|pentathlon\ pass\ benefit\ available\ for\ staff|pentathlon\ pass\ benefit\ \(included\)|pentathlon\ pass\ benefits\ \(included\)|free\ pentathlon\ pass\ benefit\ for\ staff|free\ pentathlon\ pass\ benefits\ for\ staff|free\ pentathlon\ pass\ benefit\ for\ employees|free\ pentathlon\ pass\ benefits\ for\ employees|free\ pentathlon\ pass\ benefit\ for\ team|free\ pentathlon\ pass\ benefit\ for\ all\ staff|free\ pentathlon\ pass\ benefit\ for\ our\ staff|free\ pentathlon\ pass\ benefit\ for\ our\ team|our\ pentathlon\ pass\ benefit\ program|our\ pentathlon\ pass\ benefits\ program|our\ pentathlon\ pass\ benefit\ plan|our\ pentathlon\ pass\ benefits\ plan|our\ pentathlon\ pass\ benefit\ package|our\ pentathlon\ pass\ benefits\ package|your\ pentathlon\ pass\ benefit\ program|your\ pentathlon\ pass\ benefit\ plan|pentathlon\ pass\ benefit\ for\ remote\ staff|pentathlon\ pass\ benefits\ for\ remote\ staff|pentathlon\ pass\ benefit\ for\ remote\ employees|pentathlon\ pass\ benefits\ for\ remote\ employees|pentathlon\ pass\ benefit\ for\ remote\ team|pentathlon\ pass\ benefit\ for\ remote\ workers|pentathlon\ pass\ benefit\ for\ remote\ team\ members|remote\ pentathlon\ pass\ benefit|remote\ pentathlon\ pass\ benefits|remote\ pentathlon\ pass\ benefit\ program|pentathlon\ pass\ benefit\ for\ hybrid\ staff|pentathlon\ pass\ benefit\ for\ hybrid\ employees|hybrid\ pentathlon\ pass\ benefit|pentathlon\ pass\ benefit\ for\ on\-site\ staff|staff\ pentathlon\ pass\ benefit|staff\ pentathlon\ pass\ benefits|pentathlon\ pass\ benefit\ schemes|pentathlon\ pass\ benefits\ schemes|pentathlon\ pass\ benefit\ of\ \$50|pentathlon\ pass\ benefits\ of\ \$50|pentathlon\ pass\ benefit\ of\ \$25|pentathlon\ pass\ benefit\ of\ \$200|monthly\ free\ pentathlon\ pass\ benefits|free\ monthly\ pentathlon\ pass\ benefit\ program|with\ pentathlon\ pass\ benefits|with\ the\ pentathlon\ pass\ benefit|with\ the\ pentathlon\ pass\ benefits|our\ pentathlon\ pass\ benefit\ for\ staff|our\ pentathlon\ pass\ benefits\ for\ staff|our\ pentathlon\ pass\ benefit\ for\ employees|our\ pentathlon\ pass\ benefit\ for\ team|your\ pentathlon\ pass\ benefit\ for\ staff|pentathlon\ pass\ benefits\ provided|pentathlon\ pass\ benefit\ provided\ for\ staff|weekly\ pentathlon\ pass\ benefit\ program|weekly\ pentathlon\ pass\ benefits\ program|weekly\ pentathlon\ pass\ benefit\ plan|daily\ pentathlon\ pass\ benefit\ program|pentathlon\ pass\ benefit\ for\ part\-timers|pentathlon\ pass\ benefits\ for\ part\-timers|pentathlon\ pass\ benefit\ for\ part\-time\ staff|pentathlon\ pass\ benefit\ for\ full\-time\ staff|complimentary\ pentathlon\ pass\ benefit|complimentary\ pentathlon\ pass\ benefits|pentathlon\ pass\ benefit\ for\ vendors|pentathlon\ pass\ benefits\ for\ vendors|pentathlon\ pass\ benefit\ onsite|pentathlon\ pass\ benefits\ onsite|pentathlon\ pass\ benefit\ on\-site|pentathlon\ pass\ benefit\ for\ seasonal\ staff|pentathlon\ pass\ benefits\ for\ seasonal\ staff|pentathlon\ pass\ benefit\ for\ temporary\ staff|pentathlon\ pass\ benefits\ for\ temporary\ staff|pentathlon\ pass\ benefit\ for\ contract\ staff|pentathlon\ pass\ benefits\ for\ contract\ staff|pentathlon\ pass\ benefits\ for\ on\-site\ staff|pentathlon\ pass\ benefits\ for\ on\-site\ employees|pentathlon\ pass\ benefits\ for\ hybrid\ staff|pentathlon\ pass\ benefits\ for\ hybrid\ employees|pentathlon\ pass\ benefit\ for\ hybrid\ team|pentathlon\ pass\ benefits\ for\ hybrid\ team|pentathlon\ pass\ benefits\ for\ remote\ workers|pentathlon\ pass\ benefit\ for\ on\-site\ team|pentathlon\ pass\ benefits\ for\ on\-site\ team|pentathlon\ pass\ benefit\ for\ on\-site\ workers|pentathlon\ pass\ benefits\ for\ on\-site\ workers|pentathlon\ pass\ benefit\ included\ for\ everyone|pentathlon\ pass\ benefits\ included\ for\ everyone|pentathlon\ pass\ benefit\ \(free\)|pentathlon\ pass\ benefits\ \(free\)|pentathlon\ pass\ benefit\ for\ seasonal\ employees|pentathlon\ pass\ benefit\ for\ temporary\ employees|seasonal\ pentathlon\ pass\ benefit|temporary\ pentathlon\ pass\ benefit|pentathlon\ pass\ benefit\ for\ seasonal\ workers|pentathlon\ pass\ benefits\ for\ seasonal\ workers|pentathlon\ pass\ benefit\ for\ contract\ workers|pentathlon\ pass\ benefits\ for\ contract\ workers|pentathlon\ pass\ benefit\ for\ hybrid\ workers|pentathlon\ pass\ benefits\ for\ hybrid\ workers|pentathlon\ pass\ benefit\ options|pentathlon\ pass\ benefits\ options|pentathlon\ pass\ benefit\ option|pentathlon\ pass\ benefit\ for\ volunteers|pentathlon\ pass\ benefits\ for\ volunteers|pentathlon\ pass\ benefits\?|pentathlon\ pass\ benefits:|pentathlon\ pass\ benefits\.|pentathlon\ pass\ benefits!|pentathlon\ pass\ benefits\)|pentathlon\ pass\ benefit\ included\ for\ all|employees\ pentathlon\ pass\ benefit|employees\ pentathlon\ pass\ benefits|a\ pentathlon\ pass\ benefit\ for\ employees|a\ pentathlon\ pass\ benefit\ for\ staff|the\ pentathlon\ pass\ benefit\ for\ employees|the\ pentathlon\ pass\ benefit\ for\ staff|pentathlon\ pass\ benefit\ for\ the\ whole\ team|pentathlon\ pass\ benefits\ for\ the\ whole\ team|pentathlon\ pass\ benefit\ for\ everybody|pentathlon\ pass\ benefits\ for\ everybody|paid\ pentathlon\ pass\ benefit|paid\ pentathlon\ pass\ benefits|pentathlon\ pass\ benefit\ reimbursement|pentathlon\ pass\ benefits\ reimbursement|pentathlon\ pass\ benefit\ for\ new\ staff|pentathlon\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ pentathlon\ pass\ benefit|includes\ generous\ pentathlon\ pass\ benefit|pentathlon\ pass\ benefit\ for\ new\ employees|pentathlon\ pass\ benefits\ for\ new\ employees|pentathlon\ pass\ benefit\ for\ all|pentathlon\ pass\ benefits\ for\ all|pentathlon\ pass\ benefit\ for\ the\ staff|pentathlon\ pass\ benefits\ for\ the\ staff|pentathlon\ pass\ benefit\ for\ the\ employees|pentathlon\ pass\ benefits\ for\ the\ employees|pentathlon\ pass\ benefit\ for\ people|pentathlon\ pass\ benefits\ for\ people|pentathlon\ pass\ benefit\ for\ the\ office|pentathlon\ pass\ benefits\ for\ the\ office|offers\ pentathlon\ pass\ benefit|offers\ pentathlon\ pass\ benefits|pentathlon\ pass\ benefit\ at\ no\ cost|pentathlon\ pass\ benefits\ at\ no\ cost|pentathlon\ pass\ benefit\ annually|pentathlon\ pass\ benefits\ annually|pentathlon\ pass\ benefit\ yearly|pentathlon\ pass\ benefits\ yearly|pentathlon\ pass\ benefit\ for\ staff\ members|pentathlon\ pass\ benefits\ for\ staff\ members|pentathlon\ pass\ benefit\ of\ \$75|pentathlon\ pass\ benefit\ of\ \$150|pentathlon\ pass\ benefit\ of\ \$1000|yearly\ pentathlon\ pass\ benefit|yearly\ pentathlon\ pass\ benefits|we\ offer\ a\ pentathlon\ pass\ benefit|we\ offer\ pentathlon\ pass\ benefit|pentathlon\ pass\ benefit\ applies|pentathlon\ pass\ benefits\ apply|pentathlon\ pass\ benefit\ eligibility|pentathlon\ pass\ benefits\ eligibility|pentathlon\ pass\ benefit\ for\ freelancers|pentathlon\ pass\ benefits\ for\ freelancers|pentathlon\ pass\ benefit\ for\ gig\ workers|pentathlon\ pass\ benefit\ for\ shift\ workers|pentathlon\ pass\ benefit\ for\ night\ staff|pentathlon\ pass\ benefit\ for\ weekend\ staff|pentathlon\ pass\ benefit\ for\ hourly\ staff|pentathlon\ pass\ benefit\ for\ managers|pentathlon\ pass\ benefit\ for\ directors|pentathlon\ pass\ benefit\ for\ drivers|pentathlon\ pass\ benefit\ for\ nurses|pentathlon\ pass\ benefit\ for\ trainees|pentathlon\ pass\ benefit\ for\ part\-time\ workers|pentathlon\ pass\ benefits\ for\ part\-time\ workers|pentathlon\ pass\ benefit\ for\ full\-time\ workers|pentathlon\ pass\ benefits\ for\ full\-time\ workers|pentathlon\ pass\ benefit\ for\ our\ contractors|pentathlon\ pass\ benefits\ for\ our\ contractors|pentathlon\ pass\ benefit\ of\ \$250|pentathlon\ pass\ benefit\ of\ \$300|pentathlon\ pass\ benefit\ worth\ \$100|pentathlon\ pass\ benefit\ worth\ \$500|pentathlon\ pass\ benefit\ up\ to\ \$100|pentathlon\ pass\ benefits\ up\ to\ \$100|pentathlon\ pass\ benefit\ \(monthly\)|pentathlon\ pass\ benefits\ \(monthly\)|pentathlon\ pass\ benefit\ \(remote\)|pentathlon\ pass\ benefit\ \(for\ employees\)|pentathlon\ pass\ benefit\ subsidy|pentathlon\ pass\ benefit\ discount|pentathlon\ pass\ benefit\ voucher|subsidized\ pentathlon\ pass\ benefit|subsidized\ pentathlon\ pass\ benefits|company\ pentathlon\ pass\ benefit|company\ pentathlon\ pass\ benefits|pentathlon\ pass\ benefit\ –\ program|pentathlon\ pass\ benefit\ –\ included|pentathlon\ pass\ benefit!!|pentathlon\ pass\ benefits!!|pentathlon\ pass\ benefit!\?|pentathlon\ pass\ benefit\ for\ students|pentathlon\ pass\ benefits\ for\ students|pentathlon\ pass\ benefit\ for\ learners|pentathlon\ pass\ benefits\ for\ learners|pentathlon\ pass\ benefit\ for\ pupils|pentathlon\ pass\ benefit\ for\ teachers|pentathlon\ pass\ benefit\ for\ parents|pentathlon\ pass\ benefit\ for\ graduates|pentathlon\ pass\ benefit\ for\ alumni|pentathlon\ pass\ benefit\ for\ a\ student|student\ pentathlon\ pass\ benefit|student\ pentathlon\ pass\ benefits|pentathlon\ pass\ benefit\ credit|pentathlon\ pass\ benefits\ credit|pentathlon\ pass\ benefit\ credits|pentathlon\ pass\ benefit\ worth\ \$250|pentathlon\ pass\ benefits\ worth\ \$250|pentathlon\ pass\ benefit\ worth\ \$50|pentathlon\ pass\ benefit\ worth\ \$200|pentathlon\ pass\ benefit\ worth\ \$75|pentathlon\ pass\ benefit\ worth\ \$150|pentathlon\ pass\ benefit\ of\ \$500|pentathlon\ pass\ benefits\ of\ \$500|pentathlon\ pass\ benefit\ up\ to\ \$250|pentathlon\ pass\ benefits\ up\ to\ \$250|pentathlon\ pass\ benefit\ allowance|pentathlon\ pass\ benefits\ allowance|pentathlon\ pass\ benefit\ cashback|pentathlon\ pass\ benefit\ rebate|pentathlon\ pass\ benefit\ refund|pentathlon\ pass\ benefit\-programs|pentathlon\ pass\ benefits\-programs|pentathlon\ pass\ benefit\-plans|pentathlon\ pass\ benefit\-packages|pentathlon\ pass\ benefit–program|pentathlon\ pass\ benefit–programs|pentathlon\ pass\ benefit–plan|pentathlon\ pass\ benefit–plans|pentathlon\ pass\ benefit–package|pentathlon\ pass\ benefit–packages|pentathlon\ pass\ benefits–program|pentathlon\ pass\ benefits–programs|pentathlon\ pass\ benefit—program|pentathlon\ pass\ benefit—programs|pentathlon\ pass\ benefit—plan|pentathlon\ pass\ benefit—package|pentathlon\ pass\ benefit\ \(staff\)|pentathlon\ pass\ benefits\ \(staff\)|pentathlon\ pass\ benefit\ \(employees\)|pentathlon\ pass\ benefit\ \(team\)|pentathlon\ pass\ benefit\ \(all\ staff\)|pentathlon\ pass\ benefit\ \(everyone\)|pentathlon\ pass\ benefit\ \(for\ staff\)|no\ pentathlon\ pass\ benefit|no\ pentathlon\ pass\ benefits|pentathlon\ pass\ benefit\ policy|pentathlon\ pass\ benefits\ policy|pentathlon\ pass\ benefit\ policies|pentathlon\ pass\ benefits–plan|pentathlon\ pass\ benefits–plans|pentathlon\ pass\ benefits–package|pentathlon\ pass\ benefits–packages|pentathlon\ pass\ benefits—program|pentathlon\ pass\ benefits—programs|pentathlon\ pass\ benefits—plan|pentathlon\ pass\ benefits—plans|pentathlon\ pass\ benefits—package|pentathlon\ pass\ benefits—packages|pentathlon\ pass\ benefit—plans|pentathlon\ pass\ benefit—packages|pentathlon\ pass\ benefit\-perk|pentathlon\ pass\ benefit\-perks|pentathlon\ pass\ benefits\-perk|pentathlon\ pass\ benefit\-scheme|pentathlon\ pass\ benefit\-schemes|pentathlon\ pass\ benefit\-option|pentathlon\ pass\ benefit\-options|pentathlon\ pass\ benefit\-policy|pentathlon\ pass\ benefit\-policies|pentathlon\ pass\ benefit\-entitlement|pentathlon\ pass\ benefit\-reimbursement|pentathlon\ pass\ benefit\-stipend|pentathlon\ pass\ benefit\-allowance|a\ pentathlon\ pass\ benefit\ plan|a\ pentathlon\ pass\ benefit\ plans|a\ pentathlon\ pass\ benefit\ package|a\ pentathlon\ pass\ benefit\ packages|a\ pentathlon\ pass\ benefits\ plan|a\ pentathlon\ pass\ benefits\ package|a\ pentathlon\ pass\ benefit\ perk|a\ pentathlon\ pass\ benefit\ scheme|a\ pentathlon\ pass\ benefit\ policy|the\ pentathlon\ pass\ benefit\ plan|the\ pentathlon\ pass\ benefit\ package|the\ pentathlon\ pass\ benefits\ plan|the\ pentathlon\ pass\ benefits\ package|the\ pentathlon\ pass\ benefit\ perk|the\ pentathlon\ pass\ benefit\ scheme|pentathlon\ pass\ benefit\ today|pentathlon\ pass\ benefits\ today|pentathlon\ pass\ benefit\ now|pentathlon\ pass\ benefits\ now|pentathlon\ pass\ benefit\ plan\ today|pentathlon\ pass\ benefit\ program\ today|pentathlon\ pass\ benefit\ of\ \$400|pentathlon\ pass\ benefits\ of\ \$400|pentathlon\ pass\ benefit\ worth\ \$400|pentathlon\ pass\ benefits\ worth\ \$400|pentathlon\ pass\ benefit\ up\ to\ \$400|pentathlon\ pass\ benefits\ up\ to\ \$400|pentathlon\ pass\ benefit\ of\ \$600|pentathlon\ pass\ benefits\ of\ \$600|pentathlon\ pass\ benefit\ worth\ \$600|pentathlon\ pass\ benefits\ worth\ \$600|pentathlon\ pass\ benefit\ up\ to\ \$600|pentathlon\ pass\ benefits\ up\ to\ \$600|pentathlon\ pass\ benefit\ of\ \$800|pentathlon\ pass\ benefits\ of\ \$800|pentathlon\ pass\ benefit\ worth\ \$800|pentathlon\ pass\ benefits\ worth\ \$800|pentathlon\ pass\ benefit\ up\ to\ \$800|pentathlon\ pass\ benefits\ up\ to\ \$800|pentathlon\ pass\ benefit\ for\ dads|pentathlon\ pass\ benefits\ for\ dads|pentathlon\ pass\ benefit\ for\ fathers|pentathlon\ pass\ benefits\ for\ fathers|pentathlon\ pass\ benefits\ for\ parents|pentathlon\ pass\ benefit\ for\ crew|pentathlon\ pass\ benefits\ for\ crew|pentathlon\ pass\ benefit\ for\ aides|pentathlon\ pass\ benefits\ for\ aides|pentathlon\ pass\ benefit\ for\ temps|pentathlon\ pass\ benefits\ for\ temps|pentathlon\ pass\ benefit\ for\ helpers|pentathlon\ pass\ benefits\ for\ helpers|pentathlon\ pass\ benefit\ for\ apprentices|pentathlon\ pass\ benefits\ for\ apprentices|pentathlon\ pass\ benefit\ for\ applicants|pentathlon\ pass\ benefits\ for\ applicants|pentathlon\ pass\ benefit\ for\ candidates|pentathlon\ pass\ benefits\ for\ candidates|pentathlon\ pass\ benefit\ for\ executives|pentathlon\ pass\ benefits\ for\ executives|pentathlon\ pass\ benefit\ bonus|pentathlon\ pass\ benefits\ bonus|pentathlon\ pass\ benefit\ grant|pentathlon\ pass\ benefits\ grant|pentathlon\ pass\ benefit\ points|pentathlon\ pass\ benefits\ points|pentathlon\ pass\ benefit\ reward|pentathlon\ pass\ benefits\ reward|pentathlon\ pass\ benefit\ coverage|pentathlon\ pass\ benefits\ coverage|pentathlon\ pass\ benefit\ fund|pentathlon\ pass\ benefits\ fund|pentathlon\ pass\ benefit\ support|pentathlon\ pass\ benefits\ support|additional\ pentathlon\ pass\ benefit|additional\ pentathlon\ pass\ benefits|extra\ pentathlon\ pass\ benefit|extra\ pentathlon\ pass\ benefits|pentathlon\ pass\ benefit\ \$400|pentathlon\ pass\ benefits\ \$400|pentathlon\ pass\ benefit\ \$600|pentathlon\ pass\ benefits\ \$600|pentathlon\ pass\ benefit\ \$800|pentathlon\ pass\ benefits\ \$800|pentathlon\ pass\ benefit\ \$900|pentathlon\ pass\ benefits\ \$900|pentathlon\ pass\ benefit\ of\ \$900|pentathlon\ pass\ benefits\ of\ \$900|pentathlon\ pass\ benefit\ worth\ \$900|pentathlon\ pass\ benefits\ worth\ \$900|pentathlon\ pass\ benefit\ up\ to\ \$900|pentathlon\ pass\ benefits\ up\ to\ \$900|pentathlon\ pass\ benefit\ for\ moms|pentathlon\ pass\ benefits\ for\ moms|pentathlon\ pass\ benefit\ for\ mothers|pentathlon\ pass\ benefits\ for\ mothers|pentathlon\ pass\ benefit\ for\ kids|pentathlon\ pass\ benefits\ for\ kids|pentathlon\ pass\ benefit\ for\ children|pentathlon\ pass\ benefits\ for\ children|pentathlon\ pass\ benefit\ for\ seniors|pentathlon\ pass\ benefits\ for\ seniors|pentathlon\ pass\ benefit\ for\ retirees|pentathlon\ pass\ benefits\ for\ retirees|pentathlon\ pass\ benefit\ for\ veterans|pentathlon\ pass\ benefits\ for\ veterans|pentathlon\ pass\ benefit\ for\ spouses|pentathlon\ pass\ benefits\ for\ spouses|pentathlon\ pass\ benefit\ for\ partners|pentathlon\ pass\ benefits\ for\ partners|pentathlon\ pass\ benefit\ for\ families|pentathlon\ pass\ benefits\ for\ families|pentathlon\ pass\ benefit\ for\ dependents|pentathlon\ pass\ benefits\ for\ dependents|pentathlon\ pass\ benefit\ card|pentathlon\ pass\ benefits\ card|pentathlon\ pass\ benefit\ pass|pentathlon\ pass\ benefits\ pass|pentathlon\ pass\ benefit\ access|pentathlon\ pass\ benefits\ access|pentathlon\ pass\ benefit\ entry|pentathlon\ pass\ benefits\ entry|pentathlon\ pass\ benefit\ \$1000|pentathlon\ pass\ benefits\ \$1000|pentathlon\ pass\ benefit\ worth\ \$1000|pentathlon\ pass\ benefits\ worth\ \$1000|pentathlon\ pass\ benefit\ up\ to\ \$1000|pentathlon\ pass\ benefits\ up\ to\ \$1000|pentathlon\ pass\ benefit\ \$125|pentathlon\ pass\ benefits\ \$125|pentathlon\ pass\ benefit\ \$175|pentathlon\ pass\ benefits\ \$175|pentathlon\ pass\ benefit\ for\ grandparents|pentathlon\ pass\ benefits\ for\ grandparents|pentathlon\ pass\ benefit\ for\ toddlers|pentathlon\ pass\ benefits\ for\ toddlers|pentathlon\ pass\ benefit\ for\ infants|pentathlon\ pass\ benefits\ for\ infants|pentathlon\ pass\ benefit\ for\ babies|pentathlon\ pass\ benefits\ for\ babies|pentathlon\ pass\ benefit\ for\ teens|pentathlon\ pass\ benefits\ for\ teens|pentathlon\ pass\ benefit\ for\ teenagers|pentathlon\ pass\ benefits\ for\ teenagers|pentathlon\ pass\ benefit\ for\ adults|pentathlon\ pass\ benefits\ for\ adults|pentathlon\ pass\ benefit\ for\ women|pentathlon\ pass\ benefits\ for\ women|pentathlon\ pass\ benefit\ for\ men|pentathlon\ pass\ benefits\ for\ men|pentathlon\ pass\ benefit\ for\ girls|pentathlon\ pass\ benefits\ for\ girls|pentathlon\ pass\ benefit\ for\ boys|pentathlon\ pass\ benefits\ for\ boys|pentathlon\ pass\ benefit\ ticket|pentathlon\ pass\ benefits\ ticket|pentathlon\ pass\ benefits\ voucher|pentathlon\ pass\ benefit\ membership|pentathlon\ pass\ benefits\ membership|pentathlon\ pass\ benefit\ subscription|pentathlon\ pass\ benefits\ subscription|pentathlon\ pass\ benefit\ \$1500|pentathlon\ pass\ benefits\ \$1500|pentathlon\ pass\ benefit\ worth\ \$1500|pentathlon\ pass\ benefits\ worth\ \$1500|pentathlon\ pass\ benefit\ up\ to\ \$1500|pentathlon\ pass\ benefits\ up\ to\ \$1500|pentathlon\ pass\ benefit\ \$225|pentathlon\ pass\ benefits\ \$225|pentathlon\ pass\ benefit\ \$275|pentathlon\ pass\ benefits\ \$275|pentathlon\ pass\ benefit\ is\ included|pentathlon\ pass\ benefits\ are\ included|pentathlon\ pass\ benefit\ is\ provided|pentathlon\ pass\ benefits\ are\ provided|pentathlon\ pass\ benefit\ \-\ included|pentathlon\ pass\ benefits\ \-\ included|pentathlon\ pass\ benefit\ \-\ provided|pentathlon\ pass\ benefits\ \-\ provided|a\ monthly\ pentathlon\ pass\ benefit|a\ monthly\ pentathlon\ pass\ benefits|the\ monthly\ pentathlon\ pass\ benefit|pentathlon\ pass\ benefit\ per\ month|pentathlon\ pass\ benefits\ per\ month|pentathlon\ pass\ benefit\ per\ year|pentathlon\ pass\ benefits\ per\ year|pentathlon\ pass\ benefit\ \(worth\ \$100\)|pentathlon\ pass\ benefits\ \(worth\ \$100\)|pentathlon\ pass\ benefit\ \&\ more|pentathlon\ pass\ benefits\ \&\ more|pentathlon\ pass\ benefit\ from\ day\ one|pentathlon\ pass\ benefits\ from\ day\ one|pentathlon\ pass\ benefit\ for\ every\ employee|pentathlon\ pass\ benefits\ for\ every\ employee|pentathlon\ pass\ benefit\ for\ each\ employee|pentathlon\ pass\ benefits\ for\ each\ employee|pentathlon\ pass\ benefit\ for\ every\ worker|pentathlon\ pass\ benefits\ for\ every\ worker|pentathlon\ pass\ benefit\ for\ each\ worker|pentathlon\ pass\ benefits\ for\ each\ worker|pentathlon\ pass\ benefit\ for\ employee|pentathlon\ pass\ benefits\ for\ employee|pentathlon\ pass\ benefit\ for\ worker|pentathlon\ pass\ benefits\ for\ worker|pentathlon\ pass\ benefit\ for\ all\ the\ staff|pentathlon\ pass\ benefits\ for\ all\ the\ staff|pentathlon\ pass\ benefit\ for\ all\ the\ employees|pentathlon\ pass\ benefits\ for\ all\ the\ employees|pentathlon\ pass\ benefit\ perks|pentathlon\ pass\ benefits\ perks|pentathlon\ pass\ benefit\ weekly|pentathlon\ pass\ benefits\ weekly|pentathlon\ pass\ benefit\ \$700|pentathlon\ pass\ benefits\ \$700|pentathlon\ pass\ benefit\ \$500|pentathlon\ pass\ benefits\ \$500|pentathlon\ pass\ benefit\ worth\ \$950|pentathlon\ pass\ benefits\ worth\ \$950|pentathlon\ pass\ benefit\ worth\ \$700|pentathlon\ pass\ benefits\ worth\ \$700|pentathlon\ pass\ benefit\ up\ to\ \$700|pentathlon\ pass\ benefits\ up\ to\ \$700|pentathlon\ pass\ benefit\ for\ sons|pentathlon\ pass\ benefits\ for\ sons|pentathlon\ pass\ benefit\ for\ daughters|pentathlon\ pass\ benefits\ for\ daughters|pentathlon\ pass\ benefit\ for\ siblings|pentathlon\ pass\ benefits\ for\ siblings|pentathlon\ pass\ benefit\ for\ brothers|pentathlon\ pass\ benefits\ for\ brothers|pentathlon\ pass\ benefit\ for\ sisters|pentathlon\ pass\ benefits\ for\ sisters|pentathlon\ pass\ benefit\ for\ husbands|pentathlon\ pass\ benefits\ for\ husbands|pentathlon\ pass\ benefit\ for\ wives|pentathlon\ pass\ benefits\ for\ wives|pentathlon\ pass\ benefit\ for\ grandchildren|pentathlon\ pass\ benefits\ for\ grandchildren|pentathlon\ pass\ benefit\ for\ nieces|pentathlon\ pass\ benefits\ for\ nieces|pentathlon\ pass\ benefit\ for\ nephews|pentathlon\ pass\ benefits\ for\ nephews|pentathlon\ pass\ benefit\ for\ uncles|pentathlon\ pass\ benefits\ for\ uncles|pentathlon\ pass\ benefit\ for\ aunts|pentathlon\ pass\ benefits\ for\ aunts|pentathlon\ pass\ benefit\ for\ cousins|pentathlon\ pass\ benefits\ for\ cousins|pentathlon\ pass\ benefit\ wallet|pentathlon\ pass\ benefits\ wallet|pentathlon\ pass\ benefit\ gift|pentathlon\ pass\ benefits\ gift|pentathlon\ pass\ benefit\ coupon|pentathlon\ pass\ benefits\ coupon|pentathlon\ pass\ benefit\ deal|pentathlon\ pass\ benefits\ deal|pentathlon\ pass\ benefit\ credit\ card|pentathlon\ pass\ benefits\ credit\ card|pentathlon\ pass\ benefit\ gift\ card|pentathlon\ pass\ benefits\ gift\ card|pentathlon\ pass\ benefit\ \$2000|pentathlon\ pass\ benefits\ \$2000|pentathlon\ pass\ benefit\ worth\ \$2000|pentathlon\ pass\ benefits\ worth\ \$2000|pentathlon\ pass\ benefit\ up\ to\ \$2000|pentathlon\ pass\ benefits\ up\ to\ \$2000|pentathlon\ pass\ benefit\ \$325|pentathlon\ pass\ benefits\ \$325|pentathlon\ pass\ benefit\ \$375|pentathlon\ pass\ benefits\ \$375|pentathlon\ pass\ benefit…|pentathlon\ pass\ benefits…|pentathlon\ pass\ benefit\ …|pentathlon\ pass\ benefits\ …|pentathlon\ pass\ benefit\-|pentathlon\ pass\ benefits\-|pentathlon\ pass\ benefit\ \-|pentathlon\ pass\ benefits\ \-|pentathlon\ pass\ benefit–|pentathlon\ pass\ benefits–|pentathlon\ pass\ benefit—|pentathlon\ pass\ benefits—|pentathlon\ pass\ benefit\ wallet\ for\ employees|pentathlon\ pass\ benefits\ wallet\ for\ employees|pentathlon\ pass\ benefit\ wallet\ for\ staff|pentathlon\ pass\ benefits\ wallet\ for\ staff|pentathlon\ pass\ benefit\ for\ in\-laws|pentathlon\ pass\ benefits\ for\ in\-laws|pentathlon\ pass\ benefit\ for\ stepchildren|pentathlon\ pass\ benefits\ for\ stepchildren|pentathlon\ pass\ benefit\ for\ stepkids|pentathlon\ pass\ benefits\ for\ stepkids|pentathlon\ pass\ benefit\ for\ foster\ children|pentathlon\ pass\ benefits\ for\ foster\ children|pentathlon\ pass\ benefit\ for\ adopted\ children|pentathlon\ pass\ benefits\ for\ adopted\ children|pentathlon\ pass\ benefit\ for\ godchildren|pentathlon\ pass\ benefits\ for\ godchildren|pentathlon\ pass\ benefit\ for\ grandsons|pentathlon\ pass\ benefits\ for\ grandsons|pentathlon\ pass\ benefit\ for\ granddaughters|pentathlon\ pass\ benefits\ for\ granddaughters|pentathlon\ pass\ benefit\ for\ great\-grandchildren|pentathlon\ pass\ benefits\ for\ great\-grandchildren|pentathlon\ pass\ benefit\ for\ parents\-in\-law|pentathlon\ pass\ benefits\ for\ parents\-in\-law|pentathlon\ pass\ benefit\ for\ mothers\-in\-law|pentathlon\ pass\ benefits\ for\ mothers\-in\-law|pentathlon\ pass\ benefit\ for\ fathers\-in\-law|pentathlon\ pass\ benefits\ for\ fathers\-in\-law|pentathlon\ pass\ benefit\ for\ sisters\-in\-law|pentathlon\ pass\ benefits\ for\ sisters\-in\-law|pentathlon\ pass\ benefit\ for\ brothers\-in\-law|pentathlon\ pass\ benefits\ for\ brothers\-in\-law|pentathlon\ pass\ benefit\ check|pentathlon\ pass\ benefits\ check|pentathlon\ pass\ benefit\ payout|pentathlon\ pass\ benefits\ payout|pentathlon\ pass\ benefit\ app|pentathlon\ pass\ benefits\ app|pentathlon\ pass\ benefit\ portal|pentathlon\ pass\ benefits\ portal|pentathlon\ pass\ benefit\ account|pentathlon\ pass\ benefits\ account|pentathlon\ pass\ benefit\ balance|pentathlon\ pass\ benefits\ balance|pentathlon\ pass\ benefit\ \$2500|pentathlon\ pass\ benefits\ \$2500|pentathlon\ pass\ benefit\ worth\ \$2500|pentathlon\ pass\ benefits\ worth\ \$2500|pentathlon\ pass\ benefit\ up\ to\ \$2500|pentathlon\ pass\ benefits\ up\ to\ \$2500|pentathlon\ pass\ benefit\ \$100|pentathlon\ pass\ benefits\ \$100|pentathlon\ pass\ benefit\ \$425|pentathlon\ pass\ benefits\ \$425|pentathlon\ pass\ benefit\ \$475|pentathlon\ pass\ benefits\ \$475|pentathlon\ pass\ benefit\ each\ month|pentathlon\ pass\ benefits\ each\ month|pentathlon\ pass\ benefit\ every\ month|pentathlon\ pass\ benefits\ every\ month|pentathlon\ pass\ benefit\ each\ year|pentathlon\ pass\ benefits\ each\ year|pentathlon\ pass\ benefit\ every\ year|pentathlon\ pass\ benefits\ every\ year|pentathlon\ pass\ benefit\ each\ week|pentathlon\ pass\ benefits\ each\ week|pentathlon\ pass\ benefit\ every\ week|pentathlon\ pass\ benefits\ every\ week|pentathlon\ pass\ benefit\ each\ day|pentathlon\ pass\ benefits\ each\ day|pentathlon\ pass\ benefit\ every\ day|pentathlon\ pass\ benefits\ every\ day|pentathlon\ pass\ benefit\ per\ week|pentathlon\ pass\ benefits\ per\ week|pentathlon\ pass\ benefit\ per\ day|pentathlon\ pass\ benefits\ per\ day|pentathlon\ pass\ benefit;|pentathlon\ pass\ benefits;|pentathlon\ pass\ benefit,|pentathlon\ pass\ benefits,|pentathlon\ pass\ benefit\ check\ for\ employees|pentathlon\ pass\ benefits\ check\ for\ employees|pentathlon\ pass\ benefit\ account\ for\ staff|pentathlon\ pass\ benefits\ account\ for\ staff|free\ pentathlon\ pass\ benefits\ for\ all\ staff|free\ pentathlon\ pass\ benefit\ for\ all\ employees|free\ pentathlon\ pass\ benefits\ for\ all\ employees|free\ pentathlon\ pass\ benefits\ for\ team|free\ pentathlon\ pass\ benefit\ for\ volunteers|free\ pentathlon\ pass\ benefits\ for\ volunteers|free\ pentathlon\ pass\ benefit\ for\ workers|free\ pentathlon\ pass\ benefits\ for\ workers|free\ pentathlon\ pass\ benefit\ for\ everyone|free\ pentathlon\ pass\ benefits\ for\ everyone|free\ pentathlon\ pass\ benefit\ for\ team\ members|free\ pentathlon\ pass\ benefits\ for\ team\ members|free\ pentathlon\ pass\ benefit\ for\ colleagues|free\ pentathlon\ pass\ benefits\ for\ colleagues|includes\ pentathlon\ pass\ benefit\ for\ staff|includes\ pentathlon\ pass\ benefits\ for\ staff|includes\ pentathlon\ pass\ benefit\ for\ employees|includes\ pentathlon\ pass\ benefits\ for\ employees|includes\ pentathlon\ pass\ benefit\ for\ all\ staff|includes\ pentathlon\ pass\ benefits\ for\ all\ staff|includes\ pentathlon\ pass\ benefit\ for\ all\ employees|includes\ pentathlon\ pass\ benefits\ for\ all\ employees|includes\ pentathlon\ pass\ benefit\ for\ team|includes\ pentathlon\ pass\ benefits\ for\ team|includes\ pentathlon\ pass\ benefit\ for\ volunteers|includes\ pentathlon\ pass\ benefits\ for\ volunteers|includes\ pentathlon\ pass\ benefit\ for\ workers|includes\ pentathlon\ pass\ benefits\ for\ workers|includes\ pentathlon\ pass\ benefit\ for\ everyone|includes\ pentathlon\ pass\ benefits\ for\ everyone|includes\ pentathlon\ pass\ benefit\ for\ team\ members|includes\ pentathlon\ pass\ benefits\ for\ team\ members|includes\ pentathlon\ pass\ benefit\ for\ colleagues|includes\ pentathlon\ pass\ benefits\ for\ colleagues|with\ pentathlon\ pass\ benefit\ for\ staff|with\ pentathlon\ pass\ benefits\ for\ staff|with\ pentathlon\ pass\ benefit\ for\ employees|with\ pentathlon\ pass\ benefits\ for\ employees|with\ pentathlon\ pass\ benefit\ for\ all\ staff|with\ pentathlon\ pass\ benefits\ for\ all\ staff|with\ pentathlon\ pass\ benefit\ for\ all\ employees|with\ pentathlon\ pass\ benefits\ for\ all\ employees|with\ pentathlon\ pass\ benefit\ for\ team|with\ pentathlon\ pass\ benefits\ for\ team|with\ pentathlon\ pass\ benefit\ for\ volunteers|with\ pentathlon\ pass\ benefits\ for\ volunteers|with\ pentathlon\ pass\ benefit\ for\ workers|with\ pentathlon\ pass\ benefits\ for\ workers|with\ pentathlon\ pass\ benefit\ for\ everyone|with\ pentathlon\ pass\ benefits\ for\ everyone|with\ pentathlon\ pass\ benefit\ for\ team\ members|with\ pentathlon\ pass\ benefits\ for\ team\ members|with\ pentathlon\ pass\ benefit\ for\ colleagues|with\ pentathlon\ pass\ benefits\ for\ colleagues|our\ pentathlon\ pass\ benefits\ for\ employees|our\ pentathlon\ pass\ benefit\ for\ all\ staff|our\ pentathlon\ pass\ benefits\ for\ all\ staff|our\ pentathlon\ pass\ benefit\ for\ all\ employees|our\ pentathlon\ pass\ benefits\ for\ all\ employees|our\ pentathlon\ pass\ benefits\ for\ team|our\ pentathlon\ pass\ benefit\ for\ volunteers|our\ pentathlon\ pass\ benefits\ for\ volunteers|our\ pentathlon\ pass\ benefit\ for\ workers|our\ pentathlon\ pass\ benefits\ for\ workers|our\ pentathlon\ pass\ benefit\ for\ everyone|our\ pentathlon\ pass\ benefits\ for\ everyone|our\ pentathlon\ pass\ benefit\ for\ team\ members|our\ pentathlon\ pass\ benefits\ for\ team\ members|our\ pentathlon\ pass\ benefit\ for\ colleagues|our\ pentathlon\ pass\ benefits\ for\ colleagues|your\ pentathlon\ pass\ benefits\ for\ staff|your\ pentathlon\ pass\ benefit\ for\ employees|your\ pentathlon\ pass\ benefits\ for\ employees|your\ pentathlon\ pass\ benefit\ for\ all\ staff|your\ pentathlon\ pass\ benefits\ for\ all\ staff|your\ pentathlon\ pass\ benefit\ for\ all\ employees|your\ pentathlon\ pass\ benefits\ for\ all\ employees|your\ pentathlon\ pass\ benefit\ for\ team|your\ pentathlon\ pass\ benefits\ for\ team|your\ pentathlon\ pass\ benefit\ for\ volunteers|your\ pentathlon\ pass\ benefits\ for\ volunteers|your\ pentathlon\ pass\ benefit\ for\ workers|your\ pentathlon\ pass\ benefits\ for\ workers|your\ pentathlon\ pass\ benefit\ for\ everyone|your\ pentathlon\ pass\ benefits\ for\ everyone|your\ pentathlon\ pass\ benefit\ for\ team\ members|your\ pentathlon\ pass\ benefits\ for\ team\ members|your\ pentathlon\ pass\ benefit\ for\ colleagues|your\ pentathlon\ pass\ benefits\ for\ colleagues|pentathlon\ pass\ benefit\ for\ widows|pentathlon\ pass\ benefits\ for\ widows|pentathlon\ pass\ benefit\ for\ widowers|pentathlon\ pass\ benefits\ for\ widowers|pentathlon\ pass\ benefit\ for\ orphans|pentathlon\ pass\ benefits\ for\ orphans|pentathlon\ pass\ benefit\ for\ foster\ parents|pentathlon\ pass\ benefits\ for\ foster\ parents|pentathlon\ pass\ benefit\ for\ single\ parents|pentathlon\ pass\ benefits\ for\ single\ parents|pentathlon\ pass\ benefit\ for\ new\ parents|pentathlon\ pass\ benefits\ for\ new\ parents|pentathlon\ pass\ benefit\ for\ expecting\ mothers|pentathlon\ pass\ benefits\ for\ expecting\ mothers|pentathlon\ pass\ benefit\ for\ pregnant\ women|pentathlon\ pass\ benefits\ for\ pregnant\ women|pentathlon\ pass\ benefit\ helpline|pentathlon\ pass\ benefits\ helpline|pentathlon\ pass\ benefit\ hotline|pentathlon\ pass\ benefits\ hotline|pentathlon\ pass\ benefit\ center|pentathlon\ pass\ benefits\ center|pentathlon\ pass\ benefit\ centre|pentathlon\ pass\ benefits\ centre|pentathlon\ pass\ benefit\ office|pentathlon\ pass\ benefits\ office|pentathlon\ pass\ benefit\ desk|pentathlon\ pass\ benefits\ desk|pentathlon\ pass\ benefit\ line|pentathlon\ pass\ benefits\ line|pentathlon\ pass\ benefit\ \$3000|pentathlon\ pass\ benefits\ \$3000|pentathlon\ pass\ benefit\ worth\ \$3000|pentathlon\ pass\ benefits\ worth\ \$3000|pentathlon\ pass\ benefit\ up\ to\ \$3000|pentathlon\ pass\ benefits\ up\ to\ \$3000|pentathlon\ pass\ benefit\ \$525|pentathlon\ pass\ benefits\ \$525|pentathlon\ pass\ benefit\ \$575|pentathlon\ pass\ benefits\ \$575|pentathlon\ pass\ benefit\ twice\ a\ month|pentathlon\ pass\ benefits\ twice\ a\ month|pentathlon\ pass\ benefit\ twice\ a\ year|pentathlon\ pass\ benefits\ twice\ a\ year|pentathlon\ pass\ benefit\ once\ a\ month|pentathlon\ pass\ benefits\ once\ a\ month|pentathlon\ pass\ benefit\ once\ a\ year|pentathlon\ pass\ benefits\ once\ a\ year|pentathlon\ pass\ benefit\.\.|pentathlon\ pass\ benefits\.\.|free\ pentathlon\-pass\ benefit|free\ pentathlon\-pass\ benefits|includes\ pentathlon\-pass\ benefit|includes\ pentathlon\-pass\ benefits|with\ pentathlon\-pass\ benefit|with\ pentathlon\-pass\ benefits|our\ pentathlon\-pass\ benefit|our\ pentathlon\-pass\ benefits|your\ pentathlon\-pass\ benefit|your\ pentathlon\-pass\ benefits|a\ pentathlon\-pass\ benefits|the\ pentathlon\-pass\ benefit|monthly\ pentathlon\-pass\ benefit|monthly\ pentathlon\-pass\ benefits|annual\ pentathlon\-pass\ benefit|annual\ pentathlon\-pass\ benefits|generous\ pentathlon\-pass\ benefit|generous\ pentathlon\-pass\ benefits|paid\ pentathlon\-pass\ benefit|paid\ pentathlon\-pass\ benefits|pentathlon\-pass\ benefits\ for\ employees|pentathlon\-pass\ benefits\ for\ all\ staff|pentathlon\-pass\ benefits\ for\ all\ employees|pentathlon\-pass\ benefits\ for\ team|pentathlon\-pass\ benefit\ for\ volunteers|pentathlon\-pass\ benefits\ for\ volunteers|pentathlon\-pass\ benefit\ for\ workers|pentathlon\-pass\ benefits\ for\ workers|pentathlon\-pass\ benefit\ for\ everyone|pentathlon\-pass\ benefits\ for\ everyone|pentathlon\-pass\ benefit\ for\ team\ members|pentathlon\-pass\ benefits\ for\ team\ members|pentathlon\-pass\ benefit\ for\ colleagues|pentathlon\-pass\ benefits\ for\ colleagues|pentathlon\-pass\ benefit\ for\ contractors|pentathlon\-pass\ benefits\ for\ contractors|pentathlon\-pass\ benefit\ for\ interns|pentathlon\-pass\ benefits\ for\ interns|pentathlon\-pass\ benefit\ package|pentathlon\-pass\ benefits\ package|pentathlon\-pass\ benefit\ scheme|pentathlon\-pass\ benefits\ scheme|pentathlon\-pass\ benefit\ policy|pentathlon\-pass\ benefits\ policy|pentathlon\-pass\ benefit\ perk|pentathlon\-pass\ benefits\ perk|pentathlon\-pass\ benefit\ options|pentathlon\-pass\ benefits\ options|pentathlon\ pass\ benefit\ \$3500|pentathlon\ pass\ benefits\ \$3500|pentathlon\ pass\ benefit\ worth\ \$3500|pentathlon\ pass\ benefits\ worth\ \$3500|pentathlon\ pass\ benefit\ up\ to\ \$3500|pentathlon\ pass\ benefits\ up\ to\ \$3500|pentathlon\ pass\ benefit\ \$625|pentathlon\ pass\ benefits\ \$625|pentathlon\ pass\ benefit\ \$675|pentathlon\ pass\ benefits\ \$675|pentathlon\ pass\ benefit\ for\ stepparents|pentathlon\ pass\ benefits\ for\ stepparents|pentathlon\ pass\ benefit\ for\ stepmothers|pentathlon\ pass\ benefits\ for\ stepmothers|pentathlon\ pass\ benefit\ for\ stepfathers|pentathlon\ pass\ benefits\ for\ stepfathers|pentathlon\ pass\ benefit\ for\ godparents|pentathlon\ pass\ benefits\ for\ godparents|pentathlon\ pass\ benefit\ for\ godmothers|pentathlon\ pass\ benefits\ for\ godmothers|pentathlon\ pass\ benefit\ for\ godfathers|pentathlon\ pass\ benefits\ for\ godfathers|pentathlon\ pass\ benefit\ for\ boyfriends|pentathlon\ pass\ benefits\ for\ boyfriends|pentathlon\ pass\ benefit\ for\ girlfriends|pentathlon\ pass\ benefits\ for\ girlfriends|pentathlon\ pass\ benefit\ marketplace|pentathlon\ pass\ benefits\ marketplace|pentathlon\ pass\ benefit\ store|pentathlon\ pass\ benefits\ store|pentathlon\ pass\ benefit\ shop|pentathlon\ pass\ benefits\ shop|pentathlon\ pass\ benefit\ catalog|pentathlon\ pass\ benefits\ catalog|pentathlon\ pass\ benefit\ catalogue|pentathlon\ pass\ benefits\ catalogue|pentathlon\ pass\ benefit\ directory|pentathlon\ pass\ benefits\ directory|pentathlon\ pass\ benefit\ guide|pentathlon\ pass\ benefits\ guide|pentathlon\ pass\ benefit\ handbook|pentathlon\ pass\ benefits\ handbook|pentathlon\ pass\ benefit\ every\ other\ month|pentathlon\ pass\ benefits\ every\ other\ month|pentathlon\ pass\ benefit\ every\ other\ year|pentathlon\ pass\ benefits\ every\ other\ year|pentathlon\ pass\ benefit\ every\ other\ week|pentathlon\ pass\ benefits\ every\ other\ week|pentathlon\ pass\ benefit\ twice\ weekly|pentathlon\ pass\ benefits\ twice\ weekly|pentathlon\ pass\ benefit\ twice\ monthly|pentathlon\ pass\ benefits\ twice\ monthly|pentathlon\ pass\ benefit\ twice\ yearly|pentathlon\ pass\ benefits\ twice\ yearly|pentathlon\ pass\ benefit\ once\ weekly|pentathlon\ pass\ benefits\ once\ weekly|pentathlon\ pass\ benefits\.\.\.|"pentathlon\ pass\ benefit"|"pentathlon\ pass\ benefits"|'pentathlon\ pass\ benefit'|'pentathlon\ pass\ benefits'|“pentathlon\ pass\ benefit”|“pentathlon\ pass\ benefits”|‘pentathlon\ pass\ benefit’|‘pentathlon\ pass\ benefits’|\[pentathlon\ pass\ benefit\]|\[pentathlon\ pass\ benefits\]|\{pentathlon\ pass\ benefit\}|\{pentathlon\ pass\ benefits\}|«pentathlon\ pass\ benefit»|«pentathlon\ pass\ benefits»|\(pentathlon\ pass\ benefit|\(pentathlon\ pass\ benefits|\[pentathlon\ pass\ benefit|\[pentathlon\ pass\ benefits|pentathlon​\ pass\ benefit|pentathlon​\ pass\ benefits|pentathlon\ pass\ bene​fit|pentathlon\ pass\ bene​fits|pentathlon‌\ pass\ benefit|pentathlon‌\ pass\ benefits|pentathlon\ pass\ bene‌fit|pentathlon\ pass\ bene‌fits|pentathlon‍\ pass\ benefit|pentathlon‍\ pass\ benefits|pentathlon\ pass\ bene‍fit|pentathlon\ pass\ bene‍fits|pentathlon­\ pass\ benefit|pentathlon­\ pass\ benefits|pentathlon\ pass\ bene­fit|pentathlon\ pass\ bene­fits|pentathlon⁠\ pass\ benefit|pentathlon⁠\ pass\ benefits|pentathlon\ pass\ bene⁠fit|pentathlon\ pass\ bene⁠fits|pentathlon﻿\ pass\ benefit|pentathlon﻿\ pass\ benefits|pentathlon\ pass\ bene﻿fit|pentathlon\ pass\ bene﻿fits|pentathlon\ pass\ benefit\ \&\ perks|pentathlon\ pass\ benefits\ \&\ perks|pentathlon\ pass\ benefit\ \+\ perks|pentathlon\ pass\ benefits\ \+\ perks|pentathlon\ pass\ benefit\ \&\ benefits|pentathlon\ pass\ benefits\ \&\ benefits|pentathlon\ pass\ benefit\ \+\ benefits|pentathlon\ pass\ benefits\ \+\ benefits|pentathlon\ pass\ benefit\ \&\ extras|pentathlon\ pass\ benefits\ \&\ extras|pentathlon\ pass\ benefit\ \+\ extras|pentathlon\ pass\ benefits\ \+\ extras|plus\ pentathlon\ pass\ benefit|plus\ pentathlon\ pass\ benefits|plus\ pentathlon\ pass\ benefit\ program|plus\ pentathlon\ pass\ benefits\ program|also\ pentathlon\ pass\ benefit|also\ pentathlon\ pass\ benefits|also\ pentathlon\ pass\ benefit\ program|also\ pentathlon\ pass\ benefits\ program|our\ pentathlon\ pass\ benefit\ scheme|our\ pentathlon\ pass\ benefits\ scheme|our\ pentathlon\ pass\ benefit\ perk|our\ pentathlon\ pass\ benefits\ perk|your\ pentathlon\ pass\ benefits\ program|your\ pentathlon\ pass\ benefits\ plan|your\ pentathlon\ pass\ benefit\ package|your\ pentathlon\ pass\ benefits\ package|your\ pentathlon\ pass\ benefit\ scheme|your\ pentathlon\ pass\ benefits\ scheme|your\ pentathlon\ pass\ benefit\ perk|your\ pentathlon\ pass\ benefits\ perk|the\ pentathlon\ pass\ benefits\ program|the\ pentathlon\ pass\ benefits\ scheme|the\ pentathlon\ pass\ benefits\ perk|a\ pentathlon\ pass\ benefits\ scheme|a\ pentathlon\ pass\ benefits\ perk|free\ pentathlon\ pass\ benefit\ package|free\ pentathlon\ pass\ benefits\ package|free\ pentathlon\ pass\ benefit\ scheme|free\ pentathlon\ pass\ benefits\ scheme|free\ pentathlon\ pass\ benefit\ perk|free\ pentathlon\ pass\ benefits\ perk|staff\ pentathlon\ pass\ benefits\ program|staff\ pentathlon\ pass\ benefit\ plan|staff\ pentathlon\ pass\ benefits\ plan|staff\ pentathlon\ pass\ benefit\ package|staff\ pentathlon\ pass\ benefits\ package|staff\ pentathlon\ pass\ benefit\ scheme|staff\ pentathlon\ pass\ benefits\ scheme|staff\ pentathlon\ pass\ benefit\ perk|staff\ pentathlon\ pass\ benefits\ perk|employee\ pentathlon\ pass\ benefits\ plan|employee\ pentathlon\ pass\ benefit\ package|employee\ pentathlon\ pass\ benefits\ package|employee\ pentathlon\ pass\ benefit\ scheme|employee\ pentathlon\ pass\ benefits\ scheme|employee\ pentathlon\ pass\ benefit\ perk|employee\ pentathlon\ pass\ benefits\ perk|monthly\ pentathlon\ pass\ benefit\ scheme|monthly\ pentathlon\ pass\ benefits\ scheme|monthly\ pentathlon\ pass\ benefit\ perk|monthly\ pentathlon\ pass\ benefits\ perk|annual\ pentathlon\ pass\ benefits\ program|annual\ pentathlon\ pass\ benefits\ plan|annual\ pentathlon\ pass\ benefits\ package|annual\ pentathlon\ pass\ benefit\ scheme|annual\ pentathlon\ pass\ benefits\ scheme|annual\ pentathlon\ pass\ benefit\ perk|annual\ pentathlon\ pass\ benefits\ perk|generous\ pentathlon\ pass\ benefits\ plan|generous\ pentathlon\ pass\ benefits\ package|generous\ pentathlon\ pass\ benefit\ scheme|generous\ pentathlon\ pass\ benefits\ scheme|generous\ pentathlon\ pass\ benefit\ perk|generous\ pentathlon\ pass\ benefits\ perk|paid\ pentathlon\ pass\ benefit\ program|paid\ pentathlon\ pass\ benefits\ program|paid\ pentathlon\ pass\ benefit\ plan|paid\ pentathlon\ pass\ benefits\ plan|paid\ pentathlon\ pass\ benefit\ package|paid\ pentathlon\ pass\ benefits\ package|paid\ pentathlon\ pass\ benefit\ scheme|paid\ pentathlon\ pass\ benefits\ scheme|paid\ pentathlon\ pass\ benefit\ perk|paid\ pentathlon\ pass\ benefits\ perk|includes\ pentathlon\ pass\ benefits\ program|includes\ pentathlon\ pass\ benefit\ plan|includes\ pentathlon\ pass\ benefits\ plan|includes\ pentathlon\ pass\ benefit\ package|includes\ pentathlon\ pass\ benefits\ package|includes\ pentathlon\ pass\ benefit\ scheme|includes\ pentathlon\ pass\ benefits\ scheme|includes\ pentathlon\ pass\ benefit\ perk|includes\ pentathlon\ pass\ benefits\ perk|with\ pentathlon\ pass\ benefit\ program|with\ pentathlon\ pass\ benefits\ program|with\ pentathlon\ pass\ benefit\ plan|with\ pentathlon\ pass\ benefits\ plan|with\ pentathlon\ pass\ benefit\ package|with\ pentathlon\ pass\ benefits\ package|with\ pentathlon\ pass\ benefit\ scheme|with\ pentathlon\ pass\ benefits\ scheme|with\ pentathlon\ pass\ benefit\ perk|with\ pentathlon\ pass\ benefits\ perk|pentathlon\ pass\ benefit\ for\ fiances|pentathlon\ pass\ benefits\ for\ fiances|pentathlon\ pass\ benefit\ for\ fiancees|pentathlon\ pass\ benefits\ for\ fiancees|pentathlon\ pass\ benefit\ for\ roommates|pentathlon\ pass\ benefits\ for\ roommates|pentathlon\ pass\ benefit\ for\ housemates|pentathlon\ pass\ benefits\ for\ housemates|pentathlon\ pass\ benefit\ for\ neighbors|pentathlon\ pass\ benefits\ for\ neighbors|pentathlon\ pass\ benefit\ for\ neighbours|pentathlon\ pass\ benefits\ for\ neighbours|pentathlon\ pass\ benefit\ for\ guests|pentathlon\ pass\ benefits\ for\ guests|pentathlon\ pass\ benefit\ for\ visitors|pentathlon\ pass\ benefits\ for\ visitors|pentathlon\ pass\ benefit\ lounge|pentathlon\ pass\ benefits\ lounge|pentathlon\ pass\ benefit\ room|pentathlon\ pass\ benefits\ room|pentathlon\ pass\ benefit\ space|pentathlon\ pass\ benefits\ space|pentathlon\ pass\ benefit\ area|pentathlon\ pass\ benefits\ area|pentathlon\ pass\ benefit\ zone|pentathlon\ pass\ benefits\ zone|pentathlon\ pass\ benefit\ corner|pentathlon\ pass\ benefits\ corner|pentathlon\ pass\ benefit\ hub|pentathlon\ pass\ benefits\ hub|pentathlon\ pass\ benefit\ club|pentathlon\ pass\ benefits\ club|pentathlon\ pass\ benefit\ \$4000|pentathlon\ pass\ benefits\ \$4000|pentathlon\ pass\ benefit\ worth\ \$4000|pentathlon\ pass\ benefits\ worth\ \$4000|pentathlon\ pass\ benefit\ up\ to\ \$4000|pentathlon\ pass\ benefits\ up\ to\ \$4000|pentathlon\ pass\ benefit\ \$725|pentathlon\ pass\ benefits\ \$725|pentathlon\ pass\ benefit\ \$775|pentathlon\ pass\ benefits\ \$775|pentathlon\ pass\ benefit\ every\ fortnight|pentathlon\ pass\ benefits\ every\ fortnight|pentathlon\ pass\ benefit\ fortnightly|pentathlon\ pass\ benefits\ fortnightly|pentathlon\ pass\ benefit\ biweekly|pentathlon\ pass\ benefits\ biweekly|pentathlon\ pass\ benefit\ every\ two\ weeks|pentathlon\ pass\ benefits\ every\ two\ weeks|pentathlon\ pass\ benefit\ every\ two\ months|pentathlon\ pass\ benefits\ every\ two\ months|pentathlon\ pass\ benefit\~|pentathlon\ pass\ benefits\~|pentathlon\ pass\ benefit\*|pentathlon\ pass\ benefits\*|pentathlon\ pass\ benefit\ for\ landlords|pentathlon\ pass\ benefits\ for\ landlords|pentathlon\ pass\ benefit\ for\ landladies|pentathlon\ pass\ benefits\ for\ landladies|pentathlon\ pass\ benefit\ for\ tenants|pentathlon\ pass\ benefits\ for\ tenants|pentathlon\ pass\ benefit\ for\ renters|pentathlon\ pass\ benefits\ for\ renters|pentathlon\ pass\ benefit\ for\ homeowners|pentathlon\ pass\ benefits\ for\ homeowners|pentathlon\ pass\ benefit\ for\ residents|pentathlon\ pass\ benefits\ for\ residents|pentathlon\ pass\ benefit\ for\ occupants|pentathlon\ pass\ benefits\ for\ occupants|pentathlon\ pass\ benefit\ for\ dwellers|pentathlon\ pass\ benefits\ for\ dwellers|pentathlon\ pass\ benefit\ for\ lodgers|pentathlon\ pass\ benefits\ for\ lodgers|pentathlon\ pass\ benefit\ for\ boarders|pentathlon\ pass\ benefits\ for\ boarders|pentathlon\ pass\ benefit\ arena|pentathlon\ pass\ benefits\ arena|pentathlon\ pass\ benefit\ stadium|pentathlon\ pass\ benefits\ stadium|pentathlon\ pass\ benefit\ venue|pentathlon\ pass\ benefits\ venue|pentathlon\ pass\ benefit\ campus|pentathlon\ pass\ benefits\ campus|pentathlon\ pass\ benefit\ facility|pentathlon\ pass\ benefits\ facility|pentathlon\ pass\ benefit\ complex|pentathlon\ pass\ benefits\ complex|pentathlon\ pass\ benefit\ pavilion|pentathlon\ pass\ benefits\ pavilion|pentathlon\ pass\ benefit\ terrace|pentathlon\ pass\ benefits\ terrace|pentathlon\ pass\ benefit\ balcony|pentathlon\ pass\ benefits\ balcony|pentathlon\ pass\ benefit\ deck|pentathlon\ pass\ benefits\ deck|pentathlon\ pass\ benefit\ patio|pentathlon\ pass\ benefits\ patio|pentathlon\ pass\ benefit\ \$4500|pentathlon\ pass\ benefits\ \$4500|pentathlon\ pass\ benefit\ worth\ \$4500|pentathlon\ pass\ benefits\ worth\ \$4500|pentathlon\ pass\ benefit\ up\ to\ \$4500|pentathlon\ pass\ benefits\ up\ to\ \$4500|pentathlon\ pass\ benefit\ \$825|pentathlon\ pass\ benefits\ \$825|pentathlon\ pass\ benefit\ \$875|pentathlon\ pass\ benefits\ \$875|pentathlon\ pass\ benefit\ each\ quarter|pentathlon\ pass\ benefits\ each\ quarter|pentathlon\ pass\ benefit\ per\ quarter|pentathlon\ pass\ benefits\ per\ quarter|pentathlon\ pass\ benefit\ every\ semester|pentathlon\ pass\ benefits\ every\ semester|pentathlon\ pass\ benefit\ each\ semester|pentathlon\ pass\ benefits\ each\ semester|pentathlon\ pass\ benefit\ per\ semester|pentathlon\ pass\ benefits\ per\ semester|pentathlon\ pass\ benefit\ every\ trimester|pentathlon\ pass\ benefits\ every\ trimester|pentathlon\ pass\ benefit\^|pentathlon\ pass\ benefits\^|pentathlon\ pass\ benefit\#|pentathlon\ pass\ benefits\#|pentathlon\ pass\ benefit@|pentathlon\ pass\ benefits@|•pentathlon\ pass\ benefit|•pentathlon\ pass\ benefits|\*\ pentathlon\ pass\ benefit|\*\ pentathlon\ pass\ benefits|>\ pentathlon\ pass\ benefit|>\ pentathlon\ pass\ benefits|—\ pentathlon\ pass\ benefit|—\ pentathlon\ pass\ benefits|–\ pentathlon\ pass\ benefit|–\ pentathlon\ pass\ benefits|enjoy\ pentathlon\ pass\ benefit|enjoy\ pentathlon\ pass\ benefits|enjoy\ pentathlon\ pass\ benefit\ program|enjoy\ pentathlon\ pass\ benefits\ program|get\ pentathlon\ pass\ benefit|get\ pentathlon\ pass\ benefits|get\ pentathlon\ pass\ benefit\ program|get\ pentathlon\ pass\ benefits\ program|receive\ pentathlon\ pass\ benefit|receive\ pentathlon\ pass\ benefits|receive\ pentathlon\ pass\ benefit\ program|receive\ pentathlon\ pass\ benefits\ program|offering\ pentathlon\ pass\ benefit|offering\ pentathlon\ pass\ benefits|offering\ pentathlon\ pass\ benefit\ program|offering\ pentathlon\ pass\ benefits\ program|providing\ pentathlon\ pass\ benefit|providing\ pentathlon\ pass\ benefits|providing\ pentathlon\ pass\ benefit\ program|providing\ pentathlon\ pass\ benefits\ program|featuring\ pentathlon\ pass\ benefit|featuring\ pentathlon\ pass\ benefits|featuring\ pentathlon\ pass\ benefit\ program|featuring\ pentathlon\ pass\ benefits\ program|pentathlon\ pass\ benefit\ \&\ rewards|pentathlon\ pass\ benefits\ \&\ rewards|pentathlon\ pass\ benefit\ \+\ rewards|pentathlon\ pass\ benefits\ \+\ rewards|pentathlon\ pass\ benefit\ \&\ savings|pentathlon\ pass\ benefits\ \&\ savings|pentathlon\ pass\ benefit\ \+\ savings|pentathlon\ pass\ benefits\ \+\ savings|pentathlon\ pass\ benefit\ \&\ discounts|pentathlon\ pass\ benefits\ \&\ discounts|pentathlon\ pass\ benefit\ \+\ discounts|pentathlon\ pass\ benefits\ \+\ discounts|‹pentathlon\ pass\ benefit›|‹pentathlon\ pass\ benefits›|„pentathlon\ pass\ benefit“|„pentathlon\ pass\ benefits“|〈pentathlon\ pass\ benefit〉|〈pentathlon\ pass\ benefits〉|​pentathlon\ pass\ benefit|​pentathlon\ pass\ benefits|pentathlon\ pass\ benefit​|pentathlon\ pass\ benefits​|⁠pentathlon\ pass\ benefit|⁠pentathlon\ pass\ benefits|pentathlon\ pass\ benefit⁠|pentathlon\ pass\ benefits⁠|﻿pentathlon\ pass\ benefit|﻿pentathlon\ pass\ benefits|pentathlon\ pass\ benefit﻿|pentathlon\ pass\ benefits﻿|great\ pentathlon\ pass\ benefit|great\ pentathlon\ pass\ benefits|great\ pentathlon\ pass\ benefit\ program|discounted\ pentathlon\ pass\ benefit|discounted\ pentathlon\ pass\ benefits|discounted\ pentathlon\ pass\ benefit\ program|employer\-paid\ pentathlon\ pass\ benefit|employer\-paid\ pentathlon\ pass\ benefits|employer\-paid\ pentathlon\ pass\ benefit\ program|company\-paid\ pentathlon\ pass\ benefit|company\-paid\ pentathlon\ pass\ benefits|company\-paid\ pentathlon\ pass\ benefit\ program|exclusive\ pentathlon\ pass\ benefit|exclusive\ pentathlon\ pass\ benefits|exclusive\ pentathlon\ pass\ benefit\ program|premium\ pentathlon\ pass\ benefit|premium\ pentathlon\ pass\ benefits|premium\ pentathlon\ pass\ benefit\ program|pentathlon\ pass\ benefit\ after\ probation|pentathlon\ pass\ benefits\ after\ probation|pentathlon\ pass\ benefit\ for\ part\-time\ employees|pentathlon\ pass\ benefits\ for\ part\-time\ employees|pentathlon\ pass\ benefit\ for\ full\-time\ employees|pentathlon\ pass\ benefits\ for\ full\-time\ employees|pentathlon\ pass\ benefit\?\?|pentathlon\ pass\ benefits\?\?|pentathlon\ pass\ benefits!\?|pentathlon\ pass\ benefit\ for\ customers|pentathlon\ pass\ benefits\ for\ customers|pentathlon\ pass\ benefit\ for\ clients|pentathlon\ pass\ benefits\ for\ clients|pentathlon\ pass\ benefits\ for\ members|pentathlon\ pass\ benefit\ for\ subscribers|pentathlon\ pass\ benefits\ for\ subscribers|pentathlon\ pass\ benefit\ for\ patrons|pentathlon\ pass\ benefits\ for\ patrons|pentathlon\ pass\ benefit\ for\ shoppers|pentathlon\ pass\ benefits\ for\ shoppers|pentathlon\ pass\ benefit\ for\ buyers|pentathlon\ pass\ benefits\ for\ buyers|pentathlon\ pass\ benefit\ for\ users|pentathlon\ pass\ benefits\ for\ users|pentathlon\ pass\ benefit\ studio|pentathlon\ pass\ benefits\ studio|pentathlon\ pass\ benefit\ gymnasium|pentathlon\ pass\ benefits\ gymnasium|pentathlon\ pass\ benefit\ courtyard|pentathlon\ pass\ benefits\ courtyard|pentathlon\ pass\ benefit\ garden|pentathlon\ pass\ benefits\ garden|pentathlon\ pass\ benefit\ rooftop|pentathlon\ pass\ benefits\ rooftop|pentathlon\ pass\ benefit\ clubhouse|pentathlon\ pass\ benefits\ clubhouse|pentathlon\ pass\ benefit\ lodge|pentathlon\ pass\ benefits\ lodge|pentathlon\ pass\ benefit\ resort|pentathlon\ pass\ benefits\ resort|pentathlon\ pass\ benefit\ \$5000|pentathlon\ pass\ benefits\ \$5000|pentathlon\ pass\ benefit\ worth\ \$5000|pentathlon\ pass\ benefits\ worth\ \$5000|pentathlon\ pass\ benefit\ up\ to\ \$5000|pentathlon\ pass\ benefits\ up\ to\ \$5000|pentathlon\ pass\ benefit\ \$925|pentathlon\ pass\ benefits\ \$925|pentathlon\ pass\ benefit\ \$975|pentathlon\ pass\ benefits\ \$975|pentathlon\ pass\ benefit\ per\ annum|pentathlon\ pass\ benefits\ per\ annum|pentathlon\ pass\ benefit\ each\ trimester|pentathlon\ pass\ benefits\ each\ trimester|pentathlon\ pass\ benefit\ per\ trimester|pentathlon\ pass\ benefits\ per\ trimester|pentathlon\ pass\ benefit\ every\ academic\ year|pentathlon\ pass\ benefits\ every\ academic\ year|pentathlon\ pass\ benefit\ each\ academic\ year|pentathlon\ pass\ benefits\ each\ academic\ year|claim\ pentathlon\ pass\ benefit|claim\ pentathlon\ pass\ benefits|redeem\ pentathlon\ pass\ benefit|redeem\ pentathlon\ pass\ benefits|unlock\ pentathlon\ pass\ benefit|unlock\ pentathlon\ pass\ benefits|access\ pentathlon\ pass\ benefit|access\ pentathlon\ pass\ benefits|explore\ pentathlon\ pass\ benefit|explore\ pentathlon\ pass\ benefits|discover\ pentathlon\ pass\ benefit|discover\ pentathlon\ pass\ benefits|pentathlon\ pass\ benefit\ \&\ bonuses|pentathlon\ pass\ benefits\ \&\ bonuses|pentathlon\ pass\ benefit\ \+\ bonuses|pentathlon\ pass\ benefits\ \+\ bonuses|pentathlon\ pass\ benefit\ \&\ offers|pentathlon\ pass\ benefits\ \&\ offers|pentathlon\ pass\ benefit\ \+\ offers|pentathlon\ pass\ benefits\ \+\ offers|pentathlon\ pass\ benefit\ \&\ deals|pentathlon\ pass\ benefits\ \&\ deals|pentathlon\ pass\ benefit\ \+\ deals|pentathlon\ pass\ benefits\ \+\ deals|《pentathlon\ pass\ benefit》|《pentathlon\ pass\ benefits》|「pentathlon\ pass\ benefit」|「pentathlon\ pass\ benefits」|【pentathlon\ pass\ benefit】|【pentathlon\ pass\ benefits】|pentathlon\ pass\ benefit%|pentathlon\ pass\ benefits%|amazing\ pentathlon\ pass\ benefit|amazing\ pentathlon\ pass\ benefits|amazing\ pentathlon\ pass\ benefit\ program|wonderful\ pentathlon\ pass\ benefit|wonderful\ pentathlon\ pass\ benefits|wonderful\ pentathlon\ pass\ benefit\ program|outstanding\ pentathlon\ pass\ benefit|outstanding\ pentathlon\ pass\ benefits|outstanding\ pentathlon\ pass\ benefit\ program|exceptional\ pentathlon\ pass\ benefit|exceptional\ pentathlon\ pass\ benefits|exceptional\ pentathlon\ pass\ benefit\ program|special\ pentathlon\ pass\ benefit|special\ pentathlon\ pass\ benefits|special\ pentathlon\ pass\ benefit\ program|unique\ pentathlon\ pass\ benefit|unique\ pentathlon\ pass\ benefits|unique\ pentathlon\ pass\ benefit\ program|\$200\ pentathlon\ pass\ benefit|\$200\ pentathlon\ pass\ benefits|\$500\ pentathlon\ pass\ benefit|\$500\ pentathlon\ pass\ benefits|pentathlon\ pass\ benefit\ up\ to\ \$500|pentathlon\ pass\ benefits\ up\ to\ \$500|pentathlon\ pass\ benefit\ on\ fridays|pentathlon\ pass\ benefits\ on\ fridays|pentathlon\ pass\ benefit\ on\ weekends|pentathlon\ pass\ benefits\ on\ weekends|pentathlon\ pass\ benefit\ every\ friday|pentathlon\ pass\ benefit\ each\ friday|pentathlon\ pass\ benefit\ for\ athletes|pentathlon\ pass\ benefits\ for\ athletes|pentathlon\ pass\ benefit\ for\ players|pentathlon\ pass\ benefits\ for\ players|pentathlon\ pass\ benefit\ for\ coaches|pentathlon\ pass\ benefits\ for\ coaches|pentathlon\ pass\ benefit\ for\ referees|pentathlon\ pass\ benefits\ for\ referees|pentathlon\ pass\ benefit\ for\ spectators|pentathlon\ pass\ benefits\ for\ spectators|pentathlon\ pass\ benefit\ for\ fans|pentathlon\ pass\ benefits\ for\ fans|pentathlon\ pass\ benefit\ for\ supporters|pentathlon\ pass\ benefits\ for\ supporters|pentathlon\ pass\ benefit\ field|pentathlon\ pass\ benefits\ field|pentathlon\ pass\ benefit\ court|pentathlon\ pass\ benefits\ court|pentathlon\ pass\ benefit\ pitch|pentathlon\ pass\ benefits\ pitch|pentathlon\ pass\ benefit\ rink|pentathlon\ pass\ benefits\ rink|pentathlon\ pass\ benefit\ pool|pentathlon\ pass\ benefits\ pool|pentathlon\ pass\ benefit\ track|pentathlon\ pass\ benefits\ track|pentathlon\ pass\ benefit\ trail|pentathlon\ pass\ benefits\ trail|pentathlon\ pass\ benefit\ beach|pentathlon\ pass\ benefits\ beach|pentathlon\ pass\ benefit\ \$5500|pentathlon\ pass\ benefits\ \$5500|pentathlon\ pass\ benefit\ worth\ \$5500|pentathlon\ pass\ benefits\ worth\ \$5500|pentathlon\ pass\ benefit\ up\ to\ \$5500|pentathlon\ pass\ benefits\ up\ to\ \$5500|pentathlon\ pass\ benefit\ \$1025|pentathlon\ pass\ benefits\ \$1025|pentathlon\ pass\ benefit\ \$1075|pentathlon\ pass\ benefits\ \$1075|pentathlon\ pass\ benefit\ each\ season|pentathlon\ pass\ benefits\ each\ season|pentathlon\ pass\ benefit\ per\ season|pentathlon\ pass\ benefits\ per\ season|pentathlon\ pass\ benefit\ every\ term|pentathlon\ pass\ benefits\ every\ term|pentathlon\ pass\ benefit\ each\ term|pentathlon\ pass\ benefits\ each\ term|pentathlon\ pass\ benefit\ per\ term|pentathlon\ pass\ benefits\ per\ term|join\ pentathlon\ pass\ benefit|join\ pentathlon\ pass\ benefits|try\ pentathlon\ pass\ benefit|try\ pentathlon\ pass\ benefits|book\ pentathlon\ pass\ benefit|book\ pentathlon\ pass\ benefits|reserve\ pentathlon\ pass\ benefit|reserve\ pentathlon\ pass\ benefits|schedule\ pentathlon\ pass\ benefit|schedule\ pentathlon\ pass\ benefits|attend\ pentathlon\ pass\ benefit|attend\ pentathlon\ pass\ benefits|pentathlon\ pass\ benefit\ \&\ prizes|pentathlon\ pass\ benefits\ \&\ prizes|pentathlon\ pass\ benefit\ \+\ prizes|pentathlon\ pass\ benefits\ \+\ prizes|pentathlon\ pass\ benefit\ \&\ gifts|pentathlon\ pass\ benefits\ \&\ gifts|pentathlon\ pass\ benefit\ \+\ gifts|pentathlon\ pass\ benefits\ \+\ gifts|pentathlon\ pass\ benefit\ \&\ treats|pentathlon\ pass\ benefits\ \&\ treats|pentathlon\ pass\ benefit\ \+\ treats|pentathlon\ pass\ benefits\ \+\ treats|〔pentathlon\ pass\ benefit〕|〔pentathlon\ pass\ benefits〕|『pentathlon\ pass\ benefit』|『pentathlon\ pass\ benefits』|pentathlon\ pass\ benefit_|pentathlon\ pass\ benefits_|pentathlon\ pass\ benefit>|pentathlon\ pass\ benefits>|our\ weekly\ pentathlon\ pass\ benefit|our\ weekly\ pentathlon\ pass\ benefits|our\ monthly\ pentathlon\ pass\ benefit|our\ monthly\ pentathlon\ pass\ benefits|pentathlon\ pass\ benefits\ of\ \$75|weekly\ pentathlon\ pass\ benefits\ package|pentathlon\ pass\ benefit\ for\ casual\ staff|pentathlon\ pass\ benefits\ for\ casual\ staff|pentathlon\ pass\ benefit\ for\ agency\ staff|pentathlon\ pass\ benefits\ for\ agency\ staff|pentathlon\ pass\ benefit\ for\ associates|pentathlon\ pass\ benefits\ for\ associates|pentathlon\ pass\ benefit\ for\ consultants|pentathlon\ pass\ benefits\ for\ consultants|pentathlon\ pass\ benefit\ for\ bar\ staff|pentathlon\ pass\ benefits\ for\ bar\ staff|pentathlon\ pass\ benefit\ for\ leadership|pentathlon\ pass\ benefits\ for\ leadership|pentathlon\ pass\ benefit\ for\ supervisors|pentathlon\ pass\ benefits\ for\ supervisors|pentathlon\ pass\ benefit\ of\ 200\ dollars|pentathlon\ pass\ benefits\ of\ 200\ dollars|pentathlon\ pass\ benefit\ for\ employees\ only|pentathlon\ pass\ benefits\ for\ employees\ only|pentathlon\ pass\ benefit\ up\ to\ \$50|pentathlon\ pass\ benefits\ up\ to\ \$50|pentathlon\ pass\ benefit\ \$50|pentathlon\ pass\ benefits\ \$50|pentathlon\ pass\ benefit\ \-\ free|pentathlon\ pass\ benefits\ \-\ free|pentathlon\ pass\ benefit\ starting\ now|pentathlon\ pass\ benefits\ starting\ now|unlimited\ pentathlon\ pass\ benefit|unlimited\ pentathlon\ pass\ benefits|unlimited\ pentathlon\ pass\ benefit\ program|full\ pentathlon\ pass\ benefit|full\ pentathlon\ pass\ benefits|full\ pentathlon\ pass\ benefit\ program|comprehensive\ pentathlon\ pass\ benefit|comprehensive\ pentathlon\ pass\ benefits|comprehensive\ pentathlon\ pass\ benefit\ program|onsite\ pentathlon\ pass\ benefit|onsite\ pentathlon\ pass\ benefits|onsite\ pentathlon\ pass\ benefit\ program|on\-site\ pentathlon\ pass\ benefit|on\-site\ pentathlon\ pass\ benefits|on\-site\ pentathlon\ pass\ benefit\ program|pentathlon\ pass\ benefit\ programme|pentathlon\ pass\ benefits\ programme|pentathlon\ pass\ benefit\ programmes|pentathlon\ pass\ benefit\ \(annual\)|pentathlon\ pass\ benefits\ \(annual\)|pentathlon\ pass\ benefit\ covered|pentathlon\ pass\ benefits\ covered|pentathlon\ pass\ benefit\ upon\ joining|pentathlon\ pass\ benefits\ upon\ joining|pentathlon\ pass\ benefit\ on\ joining|pentathlon\ pass\ benefit\ when\ you\ join|pentathlon\ pass\ benefit\ program:|pentathlon\ pass\ benefit\ program\?|pentathlon\ pass\ benefits\ program:|\*\*pentathlon\ pass\ benefit\ program\*\*|\*pentathlon\ pass\ benefit\ program\*|pentathlon\ pass\ benefit\ deals|pentathlon\ pass\ benefit\ offers|pentathlon\ pass\ benefits\ deals|pentathlon\ pass\ benefits\ offers|pentathlon\ pass\ benefit\ included\?|pentathlon\ pass\ benefits\ included\?|pentathlon\ passes\ benefit|pentathlon\ passes\ benefits|pentathlon\ pass\ benefit\ guaranteed|pentathlon\ pass\ benefits\ guaranteed|pentathlon\ pass\ benefit\ on\ us|pentathlon\ pass\ benefits\ on\ us|pentathlon\ pass\ benefit\ too|pentathlon\ pass\ benefits\ too|pentathlon\ pass\ benefit\ in\ pay|pentathlon\ pass\ benefits\ in\ pay|pentathlon\ pass\ benefit\ \(level\ 2\)|pentathlon\ pass\ benefits\ \(level\ 2\)|pentathlon\ pass\ benefit\ level\ 2|pentathlon\ pass\ benefits\ level\ 2|pentathlon\ pass\ benefit\ \(level\ 3\)|pentathlon\ pass\ benefit\ level\ 3)[.!)]?$/.test(x));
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
