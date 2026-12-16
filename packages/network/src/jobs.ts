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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:swing\ credit\ benefit|swing\ credit\ benefit\ program|swing\ credit\ provided\ benefit|swing\ credit\ allowance\ benefit|swing\ credit\ stipend\ benefit|swing\ credit\ coverage\ benefit|swing\ credit\ perk\ benefit\ program|swing\ credit\ access\ benefit\ program|swing\ credit\ benefit\ provided|employee\ swing\ credit\ benefit|swing\ credit\ benefit\ program\ provided|swing\ credit\ benefits|swing\ credit\ benefit\ included|swing\ credit\ benefit\ package|includes\ swing\ credit\ benefit|free\ swing\ credit\ benefit|swing\ credit\ benefit\-program|swing\-credit\ benefit\-program|swing\ credit\ benefit\ plan|swing\ credit\ benefit\ offered|swing\ credit\ benefits\ program|swing\ credit\-benefit|swing\-credit\ benefit|swing\-credit\-benefit|swing\ credit\-benefit\ program|swing\ credit\ benefits\ package|employee\ swing\ credit\ benefits|swing\ credit\ benefits\ included|swing\-credit\ benefits|swing\ credit\ benefits\ plan|swing\ credit\ benefits\ offered|includes\ swing\ credit\ benefits|free\ swing\ credit\ benefits|a\ swing\ credit\ benefit|the\ swing\ credit\ benefit|\(swing\ credit\ benefit\)|swing\ credit\ benefit\?|swing\ credit\ benefit:|swing\ credit\ benefits\ program\ provided|swing–credit\ benefit|a\ swing\ credit\ benefits|the\ swing\ credit\ benefits|free\ swing\ credit\ benefits\ program|includes\ swing\ credit\ benefit\ program|free\ swing\ credit\ benefit\ program|swing\ credit\ benefit\ available|swing\ credit\ benefits\ available|employee\ swing\ credit\ benefits\ program|our\ swing\ credit\ benefit|with\ swing\ credit\ benefit|swing\ credit–benefit|swing\ credit\ benefit\ for\ employees|swing\ credit\ benefits\ for\ employees|swing\ credit\ benefit\ for\ all\ employees|swing\ credit\ benefits\ for\ all\ employees|swing\ credit\ benefit\ for\ staff|swing\ credit\ benefits\ for\ staff|swing\ credit\ benefit\ for\ all\ staff|swing\ credit\ benefits\ for\ all\ staff|swing—credit\ benefit|swing\ credit—benefit|swing—credit\ benefits|swing\ credit—benefits|swing–credit\ benefits|swing\ credit–benefits|swing\ credit\-benefits|swing\-credit\-benefits|swing\ credit\-benefits\ program|swing\-credit\ benefits\ program|swing\-credit\ benefit\ program|swing\-credit\ benefit\ plan|swing\-credit\ benefits\ plan|swing\ credit\ benefit\ programs|swing\ credit\ benefits\ programs|swing\ credit\ benefits\-program|swing–credit\ benefit\ program|swing—credit\ benefit\ program|a\ swing\ credit\ benefit\ program|the\ swing\ credit\ benefit\ program|a\ swing\ credit\ benefits\ program|swing–credit–benefit|swing–credit–benefits|swing—credit—benefit|swing\ credit\ benefit\ for\ team|swing\ credit\ benefits\ for\ team|swing\ credit\ benefit\ for\ the\ team|swing\ credit\ benefits\ for\ the\ team|including\ swing\ credit\ benefit|including\ swing\ credit\ benefits|includes\ a\ swing\ credit\ benefit|includes\ the\ swing\ credit\ benefit|including\ a\ swing\ credit\ benefit|including\ the\ swing\ credit\ benefit|your\ swing\ credit\ benefit|swing\ credit\ benefit\ packages|swing\ credit\ benefit\ plans|swing\ credit\ benefits\ packages|swing\ credit\ benefits\ plans|swing\ credit\ benefit\ for\ everyone|swing\ credit\ benefits\ for\ everyone|swing\ credit\ benefit\ for\ members|swing\ credit\ benefit\ for\ workers|swing—credit—benefits|swing\ credit\ benefit\ for\ team\ members|swing\ credit\ benefits\ for\ team\ members|swing\ credit\ benefit\ for\ colleagues|swing\ credit\ benefits\ for\ colleagues|swing\ credit\ benefit\ for\ teammates|swing\ credit\ benefits\ for\ teammates|swing\ credit\ benefits\ for\ workers|swing\ credit\ benefit\ for\ all\ workers|swing\ credit\ benefit\ for\ personnel|swing\ credit\ benefits\ for\ personnel|swing\ credit\ benefits\ for\ all\ workers|swing\ credit\ benefit\ for\ all\ colleagues|swing\ credit\ benefits\ for\ all\ colleagues|swing\ credit\ benefit\ for\ all\ teammates|swing\ credit\ benefits\ for\ all\ teammates|swing\ credit\ benefit\ for\ all\ personnel|swing\ credit\ benefits\ for\ all\ personnel|swing\ credit\ benefits\ for\ all\ members|swing\ credit\ benefit\ for\ all\ members|swing\ credit\ benefit\ program\ for\ employees|swing\ credit\ benefits\ program\ for\ employees|swing\ credit\ benefit\ plan\ for\ staff|swing\ credit\ benefits\ plan\ for\ staff|swing\ credit\ benefit\ program\ for\ staff|swing\ credit\ benefit\ plan\ for\ employees|swing\ credit\ benefits\ program\ for\ staff|swing\ credit\ benefits\ plan\ for\ employees|swing\ credit\ benefit\ for\ our\ staff|swing\ credit\ benefits\ for\ our\ staff|swing\ credit\ benefit\ for\ our\ team|swing\ credit\ benefits\ for\ our\ team|swing\ credit\ benefit\ for\ our\ employees|employee\ swing\ credit\ benefit\ program|employee\ swing\ credit\ benefit\ plan|employees\ swing\ credit\ benefit\ program|staff\ swing\ credit\ benefit\ program|monthly\ swing\ credit\ benefit|monthly\ swing\ credit\ benefits|monthly\ swing\ credit\ benefit\ program|monthly\ swing\ credit\ benefits\ program|monthly\ swing\ credit\ benefit\ plan|monthly\ swing\ credit\ benefits\ plan|free\ swing\ credit\ benefit\ plan|free\ swing\ credit\ benefits\ plan|swing\ credit\ benefit\ plan\ provided|swing\ credit\ benefits\ plan\ provided|swing\ credit\ benefit\ package\ provided|our\ swing\ credit\ benefits|swing\-credit\ benefit\ for\ staff|swing\-credit\ benefits\ for\ staff|swing\-credit\ benefit\ for\ employees|swing\-credit\ benefit\ for\ team|swing\-credit\ benefit\ for\ all\ employees|swing\-credit\ benefit\ for\ all\ staff|swing\ credit\ benefit\ for\ contractors|swing\ credit\ benefits\ for\ contractors|swing\ credit\ benefit\ scheme|swing\ credit\ benefits\ scheme|a\ swing\-credit\-benefit|a\ swing\-credit\ benefit|a\ swing\ credit\-benefit|the\ swing\-credit\-benefit|the\ swing\-credit\ benefits|the\ swing\ credit\-benefits|the\ swing\-credit\-benefits|swing\-credit\ benefits\ programs|swing\-credit\-benefits\ programs|swing\ credit\-benefits\ programs|annual\ swing\ credit\ benefit|annual\ swing\ credit\ benefits|annual\ swing\ credit\ benefit\ program|annual\ swing\ credit\ benefit\ plan|swing\ credit\ benefit\ for\ interns|swing\ credit\ benefits\ for\ interns|swing\ credit\ benefit\ program\ for\ interns|generous\ swing\ credit\ benefit|generous\ swing\ credit\ benefits|swing\ credit\ benefit\ for\ you|swing\ credit\ benefits\ for\ you|with\ a\ swing\ credit\ benefit|with\ a\ swing\ credit\ benefits|swing\ credit\ benefit\ program\ for\ team|swing\ credit\ benefits\ program\ for\ team|swing\ credit\ benefit\ plan\ for\ team|swing\ credit\ benefits\ plan\ for\ team|swing\ credit\ benefit\ program\ for\ the\ team|swing\ credit\ benefit\ plan\ for\ the\ team|swing\ credit\ benefit\ program\ for\ our\ team|swing\ credit\ benefit\ plan\ for\ our\ team|swing\ credit\ benefit\ package\ for\ team|swing\ credit\ benefits\ package\ for\ team|swing\ credit\ benefit\ programs\ for\ team|swing\ credit\ benefit\ plans\ for\ team|swing\ credit\ benefit\ for\ new\ hires|swing\ credit\ benefits\ for\ new\ hires|swing\ credit\ benefit\ program\ for\ new\ hires|quarterly\ swing\ credit\ benefit|quarterly\ swing\ credit\ benefits|quarterly\ swing\ credit\ benefit\ program|quarterly\ swing\ credit\ benefit\ plan|swing\ credits\ benefit|swing\ credits\ benefits|swing\ credit\ benefit\ monthly|swing\ credit\ benefits\ monthly|wellness\ swing\ credit\ benefit|swing\ credit\ benefit\.\.\.|swing\ credit\ benefit\ program\ for\ all\ employees|swing\ credit\ benefit\ plan\ for\ all\ staff|swing\ credit\ benefit\ package\ for\ employees|swing\ credit\ benefit\ program\ for\ contractors|swing\ credit\ benefit\ scheme\ for\ employees|swing\ credit\ benefit\ for\ all\ team\ members|swing\ credit\ benefit\ available\ for\ employees|swing\ credit\ benefit\ included\ for\ staff|swing\ credit\ benefit\ stipend|swing\ credit\ benefit\ of\ \$100|swing\ credit\ benefits\ program\ for\ all\ employees|swing\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ swing\ credit\ benefit|free\ monthly\ swing\ credit\ benefits|monthly\ free\ swing\ credit\ benefit|free\ weekly\ swing\ credit\ benefit|free\ annual\ swing\ credit\ benefit|free\ quarterly\ swing\ credit\ benefit|weekly\ swing\ credit\ benefit|weekly\ swing\ credit\ benefits|daily\ swing\ credit\ benefit|daily\ swing\ credit\ benefits|generous\ swing\ credit\ benefit\ program|generous\ swing\ credit\ benefits\ program|generous\ swing\ credit\ benefit\ plan|generous\ swing\ credit\ benefit\ package|monthly\ swing\ credit\ benefit\ package|monthly\ swing\ credit\ benefits\ package|annual\ swing\ credit\ benefit\ package|quarterly\ swing\ credit\ benefit\ package|weekly\ swing\ credit\ benefit\ package|monthly\ swing\ credit\ stipend\ benefit|swing\ credit\ benefit\ entitlement|swing\ credit\ benefits\ entitlement|swing\ credit\ benefit\ offer|swing\ credit\ benefits\ offer|swing\ credit\ benefit\ perk|swing\ credit\ benefits\ perk|swing\ credit\ benefit\ available\ for\ staff|swing\ credit\ benefit\ \(included\)|swing\ credit\ benefits\ \(included\)|free\ swing\ credit\ benefit\ for\ staff|free\ swing\ credit\ benefits\ for\ staff|free\ swing\ credit\ benefit\ for\ employees|free\ swing\ credit\ benefits\ for\ employees|free\ swing\ credit\ benefit\ for\ team|free\ swing\ credit\ benefit\ for\ all\ staff|free\ swing\ credit\ benefit\ for\ our\ staff|free\ swing\ credit\ benefit\ for\ our\ team|our\ swing\ credit\ benefit\ program|our\ swing\ credit\ benefits\ program|our\ swing\ credit\ benefit\ plan|our\ swing\ credit\ benefits\ plan|our\ swing\ credit\ benefit\ package|our\ swing\ credit\ benefits\ package|your\ swing\ credit\ benefit\ program|your\ swing\ credit\ benefit\ plan|swing\ credit\ benefit\ for\ remote\ staff|swing\ credit\ benefits\ for\ remote\ staff|swing\ credit\ benefit\ for\ remote\ employees|swing\ credit\ benefits\ for\ remote\ employees|swing\ credit\ benefit\ for\ remote\ team|swing\ credit\ benefit\ for\ remote\ workers|swing\ credit\ benefit\ for\ remote\ team\ members|remote\ swing\ credit\ benefit|remote\ swing\ credit\ benefits|remote\ swing\ credit\ benefit\ program|swing\ credit\ benefit\ for\ hybrid\ staff|swing\ credit\ benefit\ for\ hybrid\ employees|hybrid\ swing\ credit\ benefit|swing\ credit\ benefit\ for\ on\-site\ staff|staff\ swing\ credit\ benefit|staff\ swing\ credit\ benefits|swing\ credit\ benefit\ schemes|swing\ credit\ benefits\ schemes|swing\ credit\ benefit\ of\ \$50|swing\ credit\ benefits\ of\ \$50|swing\ credit\ benefit\ of\ \$25|swing\ credit\ benefit\ of\ \$200|monthly\ free\ swing\ credit\ benefits|free\ monthly\ swing\ credit\ benefit\ program|with\ swing\ credit\ benefits|with\ the\ swing\ credit\ benefit|with\ the\ swing\ credit\ benefits|our\ swing\ credit\ benefit\ for\ staff|our\ swing\ credit\ benefits\ for\ staff|our\ swing\ credit\ benefit\ for\ employees|our\ swing\ credit\ benefit\ for\ team|your\ swing\ credit\ benefit\ for\ staff|swing\ credit\ benefits\ provided|swing\ credit\ benefit\ provided\ for\ staff|weekly\ swing\ credit\ benefit\ program|weekly\ swing\ credit\ benefits\ program|weekly\ swing\ credit\ benefit\ plan|daily\ swing\ credit\ benefit\ program|swing\ credit\ benefit\ for\ part\-timers|swing\ credit\ benefits\ for\ part\-timers|swing\ credit\ benefit\ for\ part\-time\ staff|swing\ credit\ benefit\ for\ full\-time\ staff|complimentary\ swing\ credit\ benefit|complimentary\ swing\ credit\ benefits|swing\ credit\ benefit\ for\ vendors|swing\ credit\ benefits\ for\ vendors|swing\ credit\ benefit\ onsite|swing\ credit\ benefits\ onsite|swing\ credit\ benefit\ on\-site|swing\ credit\ benefit\ for\ seasonal\ staff|swing\ credit\ benefits\ for\ seasonal\ staff|swing\ credit\ benefit\ for\ temporary\ staff|swing\ credit\ benefits\ for\ temporary\ staff|swing\ credit\ benefit\ for\ contract\ staff|swing\ credit\ benefits\ for\ contract\ staff|swing\ credit\ benefits\ for\ on\-site\ staff|swing\ credit\ benefits\ for\ on\-site\ employees|swing\ credit\ benefits\ for\ hybrid\ staff|swing\ credit\ benefits\ for\ hybrid\ employees|swing\ credit\ benefit\ for\ hybrid\ team|swing\ credit\ benefits\ for\ hybrid\ team|swing\ credit\ benefits\ for\ remote\ workers|swing\ credit\ benefit\ for\ on\-site\ team|swing\ credit\ benefits\ for\ on\-site\ team|swing\ credit\ benefit\ for\ on\-site\ workers|swing\ credit\ benefits\ for\ on\-site\ workers|swing\ credit\ benefit\ included\ for\ everyone|swing\ credit\ benefits\ included\ for\ everyone|swing\ credit\ benefit\ \(free\)|swing\ credit\ benefits\ \(free\)|swing\ credit\ benefit\ for\ seasonal\ employees|swing\ credit\ benefit\ for\ temporary\ employees|seasonal\ swing\ credit\ benefit|temporary\ swing\ credit\ benefit|swing\ credit\ benefit\ for\ seasonal\ workers|swing\ credit\ benefits\ for\ seasonal\ workers|swing\ credit\ benefit\ for\ contract\ workers|swing\ credit\ benefits\ for\ contract\ workers|swing\ credit\ benefit\ for\ hybrid\ workers|swing\ credit\ benefits\ for\ hybrid\ workers|swing\ credit\ benefit\ options|swing\ credit\ benefits\ options|swing\ credit\ benefit\ option|swing\ credit\ benefit\ for\ volunteers|swing\ credit\ benefits\ for\ volunteers|swing\ credit\ benefits\?|swing\ credit\ benefits:|swing\ credit\ benefits\.|swing\ credit\ benefits!|swing\ credit\ benefits\)|swing\ credit\ benefit\ included\ for\ all|employees\ swing\ credit\ benefit|employees\ swing\ credit\ benefits|a\ swing\ credit\ benefit\ for\ employees|a\ swing\ credit\ benefit\ for\ staff|the\ swing\ credit\ benefit\ for\ employees|the\ swing\ credit\ benefit\ for\ staff|swing\ credit\ benefit\ for\ the\ whole\ team|swing\ credit\ benefits\ for\ the\ whole\ team|swing\ credit\ benefit\ for\ everybody|swing\ credit\ benefits\ for\ everybody|paid\ swing\ credit\ benefit|paid\ swing\ credit\ benefits|swing\ credit\ benefit\ reimbursement|swing\ credit\ benefits\ reimbursement|swing\ credit\ benefit\ for\ new\ staff|swing\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ swing\ credit\ benefit|includes\ generous\ swing\ credit\ benefit|swing\ credit\ benefit\ for\ new\ employees|swing\ credit\ benefits\ for\ new\ employees|swing\ credit\ benefit\ for\ all|swing\ credit\ benefits\ for\ all|swing\ credit\ benefit\ for\ the\ staff|swing\ credit\ benefits\ for\ the\ staff|swing\ credit\ benefit\ for\ the\ employees|swing\ credit\ benefits\ for\ the\ employees|swing\ credit\ benefit\ for\ people|swing\ credit\ benefits\ for\ people|swing\ credit\ benefit\ for\ the\ office|swing\ credit\ benefits\ for\ the\ office|offers\ swing\ credit\ benefit|offers\ swing\ credit\ benefits|swing\ credit\ benefit\ at\ no\ cost|swing\ credit\ benefits\ at\ no\ cost|swing\ credit\ benefit\ annually|swing\ credit\ benefits\ annually|swing\ credit\ benefit\ yearly|swing\ credit\ benefits\ yearly|swing\ credit\ benefit\ for\ staff\ members|swing\ credit\ benefits\ for\ staff\ members|swing\ credit\ benefit\ of\ \$75|swing\ credit\ benefit\ of\ \$150|swing\ credit\ benefit\ of\ \$1000|yearly\ swing\ credit\ benefit|yearly\ swing\ credit\ benefits|we\ offer\ a\ swing\ credit\ benefit|we\ offer\ swing\ credit\ benefit|swing\ credit\ benefit\ applies|swing\ credit\ benefits\ apply|swing\ credit\ benefit\ eligibility|swing\ credit\ benefits\ eligibility|swing\ credit\ benefit\ for\ freelancers|swing\ credit\ benefits\ for\ freelancers|swing\ credit\ benefit\ for\ gig\ workers|swing\ credit\ benefit\ for\ shift\ workers|swing\ credit\ benefit\ for\ night\ staff|swing\ credit\ benefit\ for\ weekend\ staff|swing\ credit\ benefit\ for\ hourly\ staff|swing\ credit\ benefit\ for\ managers|swing\ credit\ benefit\ for\ directors|swing\ credit\ benefit\ for\ drivers|swing\ credit\ benefit\ for\ nurses|swing\ credit\ benefit\ for\ trainees|swing\ credit\ benefit\ for\ part\-time\ workers|swing\ credit\ benefits\ for\ part\-time\ workers|swing\ credit\ benefit\ for\ full\-time\ workers|swing\ credit\ benefits\ for\ full\-time\ workers|swing\ credit\ benefit\ for\ our\ contractors|swing\ credit\ benefits\ for\ our\ contractors|swing\ credit\ benefit\ of\ \$250|swing\ credit\ benefit\ of\ \$300|swing\ credit\ benefit\ worth\ \$100|swing\ credit\ benefit\ worth\ \$500|swing\ credit\ benefit\ up\ to\ \$100|swing\ credit\ benefits\ up\ to\ \$100|swing\ credit\ benefit\ \(monthly\)|swing\ credit\ benefits\ \(monthly\)|swing\ credit\ benefit\ \(remote\)|swing\ credit\ benefit\ \(for\ employees\)|swing\ credit\ benefit\ subsidy|swing\ credit\ benefit\ discount|swing\ credit\ benefit\ voucher|subsidized\ swing\ credit\ benefit|subsidized\ swing\ credit\ benefits|company\ swing\ credit\ benefit|company\ swing\ credit\ benefits|swing\ credit\ benefit\ –\ program|swing\ credit\ benefit\ –\ included|swing\ credit\ benefit!!|swing\ credit\ benefits!!|swing\ credit\ benefit!\?|swing\ credit\ benefit\ for\ students|swing\ credit\ benefits\ for\ students|swing\ credit\ benefit\ for\ learners|swing\ credit\ benefits\ for\ learners|swing\ credit\ benefit\ for\ pupils|swing\ credit\ benefit\ for\ teachers|swing\ credit\ benefit\ for\ parents|swing\ credit\ benefit\ for\ graduates|swing\ credit\ benefit\ for\ alumni|swing\ credit\ benefit\ for\ a\ student|student\ swing\ credit\ benefit|student\ swing\ credit\ benefits|swing\ credit\ benefit\ credit|swing\ credit\ benefits\ credit|swing\ credit\ benefit\ credits|swing\ credit\ benefit\ worth\ \$250|swing\ credit\ benefits\ worth\ \$250|swing\ credit\ benefit\ worth\ \$50|swing\ credit\ benefit\ worth\ \$200|swing\ credit\ benefit\ worth\ \$75|swing\ credit\ benefit\ worth\ \$150|swing\ credit\ benefit\ of\ \$500|swing\ credit\ benefits\ of\ \$500|swing\ credit\ benefit\ up\ to\ \$250|swing\ credit\ benefits\ up\ to\ \$250|swing\ credit\ benefit\ allowance|swing\ credit\ benefits\ allowance|swing\ credit\ benefit\ cashback|swing\ credit\ benefit\ rebate|swing\ credit\ benefit\ refund|swing\ credit\ benefit\-programs|swing\ credit\ benefits\-programs|swing\ credit\ benefit\-plans|swing\ credit\ benefit\-packages|swing\ credit\ benefit–program|swing\ credit\ benefit–programs|swing\ credit\ benefit–plan|swing\ credit\ benefit–plans|swing\ credit\ benefit–package|swing\ credit\ benefit–packages|swing\ credit\ benefits–program|swing\ credit\ benefits–programs|swing\ credit\ benefit—program|swing\ credit\ benefit—programs|swing\ credit\ benefit—plan|swing\ credit\ benefit—package|swing\ credit\ benefit\ \(staff\)|swing\ credit\ benefits\ \(staff\)|swing\ credit\ benefit\ \(employees\)|swing\ credit\ benefit\ \(team\)|swing\ credit\ benefit\ \(all\ staff\)|swing\ credit\ benefit\ \(everyone\)|swing\ credit\ benefit\ \(for\ staff\)|no\ swing\ credit\ benefit|no\ swing\ credit\ benefits|swing\ credit\ benefit\ policy|swing\ credit\ benefits\ policy|swing\ credit\ benefit\ policies|swing\ credit\ benefits–plan|swing\ credit\ benefits–plans|swing\ credit\ benefits–package|swing\ credit\ benefits–packages|swing\ credit\ benefits—program|swing\ credit\ benefits—programs|swing\ credit\ benefits—plan|swing\ credit\ benefits—plans|swing\ credit\ benefits—package|swing\ credit\ benefits—packages|swing\ credit\ benefit—plans|swing\ credit\ benefit—packages|swing\ credit\ benefit\-perk|swing\ credit\ benefit\-perks|swing\ credit\ benefits\-perk|swing\ credit\ benefit\-scheme|swing\ credit\ benefit\-schemes|swing\ credit\ benefit\-option|swing\ credit\ benefit\-options|swing\ credit\ benefit\-policy|swing\ credit\ benefit\-policies|swing\ credit\ benefit\-entitlement|swing\ credit\ benefit\-reimbursement|swing\ credit\ benefit\-stipend|swing\ credit\ benefit\-allowance|a\ swing\ credit\ benefit\ plan|a\ swing\ credit\ benefit\ plans|a\ swing\ credit\ benefit\ package|a\ swing\ credit\ benefit\ packages|a\ swing\ credit\ benefits\ plan|a\ swing\ credit\ benefits\ package|a\ swing\ credit\ benefit\ perk|a\ swing\ credit\ benefit\ scheme|a\ swing\ credit\ benefit\ policy|the\ swing\ credit\ benefit\ plan|the\ swing\ credit\ benefit\ package|the\ swing\ credit\ benefits\ plan|the\ swing\ credit\ benefits\ package|the\ swing\ credit\ benefit\ perk|the\ swing\ credit\ benefit\ scheme|swing\ credit\ benefit\ today|swing\ credit\ benefits\ today|swing\ credit\ benefit\ now|swing\ credit\ benefits\ now|swing\ credit\ benefit\ plan\ today|swing\ credit\ benefit\ program\ today|swing\ credit\ benefit\ of\ \$400|swing\ credit\ benefits\ of\ \$400|swing\ credit\ benefit\ worth\ \$400|swing\ credit\ benefits\ worth\ \$400|swing\ credit\ benefit\ up\ to\ \$400|swing\ credit\ benefits\ up\ to\ \$400|swing\ credit\ benefit\ of\ \$600|swing\ credit\ benefits\ of\ \$600|swing\ credit\ benefit\ worth\ \$600|swing\ credit\ benefits\ worth\ \$600|swing\ credit\ benefit\ up\ to\ \$600|swing\ credit\ benefits\ up\ to\ \$600|swing\ credit\ benefit\ of\ \$800|swing\ credit\ benefits\ of\ \$800|swing\ credit\ benefit\ worth\ \$800|swing\ credit\ benefits\ worth\ \$800|swing\ credit\ benefit\ up\ to\ \$800|swing\ credit\ benefits\ up\ to\ \$800|swing\ credit\ benefit\ for\ dads|swing\ credit\ benefits\ for\ dads|swing\ credit\ benefit\ for\ fathers|swing\ credit\ benefits\ for\ fathers|swing\ credit\ benefits\ for\ parents|swing\ credit\ benefit\ for\ crew|swing\ credit\ benefits\ for\ crew|swing\ credit\ benefit\ for\ aides|swing\ credit\ benefits\ for\ aides|swing\ credit\ benefit\ for\ temps|swing\ credit\ benefits\ for\ temps|swing\ credit\ benefit\ for\ helpers|swing\ credit\ benefits\ for\ helpers|swing\ credit\ benefit\ for\ apprentices|swing\ credit\ benefits\ for\ apprentices|swing\ credit\ benefit\ for\ applicants|swing\ credit\ benefits\ for\ applicants|swing\ credit\ benefit\ for\ candidates|swing\ credit\ benefits\ for\ candidates|swing\ credit\ benefit\ for\ executives|swing\ credit\ benefits\ for\ executives|swing\ credit\ benefit\ bonus|swing\ credit\ benefits\ bonus|swing\ credit\ benefit\ grant|swing\ credit\ benefits\ grant|swing\ credit\ benefit\ points|swing\ credit\ benefits\ points|swing\ credit\ benefit\ reward|swing\ credit\ benefits\ reward|swing\ credit\ benefit\ coverage|swing\ credit\ benefits\ coverage|swing\ credit\ benefit\ fund|swing\ credit\ benefits\ fund|swing\ credit\ benefit\ support|swing\ credit\ benefits\ support|additional\ swing\ credit\ benefit|additional\ swing\ credit\ benefits|extra\ swing\ credit\ benefit|extra\ swing\ credit\ benefits|swing\ credit\ benefit\ \$400|swing\ credit\ benefits\ \$400|swing\ credit\ benefit\ \$600|swing\ credit\ benefits\ \$600|swing\ credit\ benefit\ \$800|swing\ credit\ benefits\ \$800|swing\ credit\ benefit\ \$900|swing\ credit\ benefits\ \$900|swing\ credit\ benefit\ of\ \$900|swing\ credit\ benefits\ of\ \$900|swing\ credit\ benefit\ worth\ \$900|swing\ credit\ benefits\ worth\ \$900|swing\ credit\ benefit\ up\ to\ \$900|swing\ credit\ benefits\ up\ to\ \$900|swing\ credit\ benefit\ for\ moms|swing\ credit\ benefits\ for\ moms|swing\ credit\ benefit\ for\ mothers|swing\ credit\ benefits\ for\ mothers|swing\ credit\ benefit\ for\ kids|swing\ credit\ benefits\ for\ kids|swing\ credit\ benefit\ for\ children|swing\ credit\ benefits\ for\ children|swing\ credit\ benefit\ for\ seniors|swing\ credit\ benefits\ for\ seniors|swing\ credit\ benefit\ for\ retirees|swing\ credit\ benefits\ for\ retirees|swing\ credit\ benefit\ for\ veterans|swing\ credit\ benefits\ for\ veterans|swing\ credit\ benefit\ for\ spouses|swing\ credit\ benefits\ for\ spouses|swing\ credit\ benefit\ for\ partners|swing\ credit\ benefits\ for\ partners|swing\ credit\ benefit\ for\ families|swing\ credit\ benefits\ for\ families|swing\ credit\ benefit\ for\ dependents|swing\ credit\ benefits\ for\ dependents|swing\ credit\ benefit\ card|swing\ credit\ benefits\ card|swing\ credit\ benefit\ pass|swing\ credit\ benefits\ pass|swing\ credit\ benefit\ access|swing\ credit\ benefits\ access|swing\ credit\ benefit\ entry|swing\ credit\ benefits\ entry|swing\ credit\ benefit\ \$1000|swing\ credit\ benefits\ \$1000|swing\ credit\ benefit\ worth\ \$1000|swing\ credit\ benefits\ worth\ \$1000|swing\ credit\ benefit\ up\ to\ \$1000|swing\ credit\ benefits\ up\ to\ \$1000|swing\ credit\ benefit\ \$125|swing\ credit\ benefits\ \$125|swing\ credit\ benefit\ \$175|swing\ credit\ benefits\ \$175|swing\ credit\ benefit\ for\ grandparents|swing\ credit\ benefits\ for\ grandparents|swing\ credit\ benefit\ for\ toddlers|swing\ credit\ benefits\ for\ toddlers|swing\ credit\ benefit\ for\ infants|swing\ credit\ benefits\ for\ infants|swing\ credit\ benefit\ for\ babies|swing\ credit\ benefits\ for\ babies|swing\ credit\ benefit\ for\ teens|swing\ credit\ benefits\ for\ teens|swing\ credit\ benefit\ for\ teenagers|swing\ credit\ benefits\ for\ teenagers|swing\ credit\ benefit\ for\ adults|swing\ credit\ benefits\ for\ adults|swing\ credit\ benefit\ for\ women|swing\ credit\ benefits\ for\ women|swing\ credit\ benefit\ for\ men|swing\ credit\ benefits\ for\ men|swing\ credit\ benefit\ for\ girls|swing\ credit\ benefits\ for\ girls|swing\ credit\ benefit\ for\ boys|swing\ credit\ benefits\ for\ boys|swing\ credit\ benefit\ ticket|swing\ credit\ benefits\ ticket|swing\ credit\ benefits\ voucher|swing\ credit\ benefit\ membership|swing\ credit\ benefits\ membership|swing\ credit\ benefit\ subscription|swing\ credit\ benefits\ subscription|swing\ credit\ benefit\ \$1500|swing\ credit\ benefits\ \$1500|swing\ credit\ benefit\ worth\ \$1500|swing\ credit\ benefits\ worth\ \$1500|swing\ credit\ benefit\ up\ to\ \$1500|swing\ credit\ benefits\ up\ to\ \$1500|swing\ credit\ benefit\ \$225|swing\ credit\ benefits\ \$225|swing\ credit\ benefit\ \$275|swing\ credit\ benefits\ \$275|swing\ credit\ benefit\ is\ included|swing\ credit\ benefits\ are\ included|swing\ credit\ benefit\ is\ provided|swing\ credit\ benefits\ are\ provided|swing\ credit\ benefit\ \-\ included|swing\ credit\ benefits\ \-\ included|swing\ credit\ benefit\ \-\ provided|swing\ credit\ benefits\ \-\ provided|a\ monthly\ swing\ credit\ benefit|a\ monthly\ swing\ credit\ benefits|the\ monthly\ swing\ credit\ benefit|swing\ credit\ benefit\ per\ month|swing\ credit\ benefits\ per\ month|swing\ credit\ benefit\ per\ year|swing\ credit\ benefits\ per\ year|swing\ credit\ benefit\ \(worth\ \$100\)|swing\ credit\ benefits\ \(worth\ \$100\)|swing\ credit\ benefit\ \&\ more|swing\ credit\ benefits\ \&\ more|swing\ credit\ benefit\ from\ day\ one|swing\ credit\ benefits\ from\ day\ one|swing\ credit\ benefit\ for\ every\ employee|swing\ credit\ benefits\ for\ every\ employee|swing\ credit\ benefit\ for\ each\ employee|swing\ credit\ benefits\ for\ each\ employee|swing\ credit\ benefit\ for\ every\ worker|swing\ credit\ benefits\ for\ every\ worker|swing\ credit\ benefit\ for\ each\ worker|swing\ credit\ benefits\ for\ each\ worker|swing\ credit\ benefit\ for\ employee|swing\ credit\ benefits\ for\ employee|swing\ credit\ benefit\ for\ worker|swing\ credit\ benefits\ for\ worker|swing\ credit\ benefit\ for\ all\ the\ staff|swing\ credit\ benefits\ for\ all\ the\ staff|swing\ credit\ benefit\ for\ all\ the\ employees|swing\ credit\ benefits\ for\ all\ the\ employees|swing\ credit\ benefit\ perks|swing\ credit\ benefits\ perks|swing\ credit\ benefit\ weekly|swing\ credit\ benefits\ weekly|swing\ credit\ benefit\ \$700|swing\ credit\ benefits\ \$700|swing\ credit\ benefit\ \$500|swing\ credit\ benefits\ \$500|swing\ credit\ benefit\ worth\ \$950|swing\ credit\ benefits\ worth\ \$950|swing\ credit\ benefit\ worth\ \$700|swing\ credit\ benefits\ worth\ \$700|swing\ credit\ benefit\ up\ to\ \$700|swing\ credit\ benefits\ up\ to\ \$700|swing\ credit\ benefit\ for\ sons|swing\ credit\ benefits\ for\ sons|swing\ credit\ benefit\ for\ daughters|swing\ credit\ benefits\ for\ daughters|swing\ credit\ benefit\ for\ siblings|swing\ credit\ benefits\ for\ siblings|swing\ credit\ benefit\ for\ brothers|swing\ credit\ benefits\ for\ brothers|swing\ credit\ benefit\ for\ sisters|swing\ credit\ benefits\ for\ sisters|swing\ credit\ benefit\ for\ husbands|swing\ credit\ benefits\ for\ husbands|swing\ credit\ benefit\ for\ wives|swing\ credit\ benefits\ for\ wives|swing\ credit\ benefit\ for\ grandchildren|swing\ credit\ benefits\ for\ grandchildren|swing\ credit\ benefit\ for\ nieces|swing\ credit\ benefits\ for\ nieces|swing\ credit\ benefit\ for\ nephews|swing\ credit\ benefits\ for\ nephews|swing\ credit\ benefit\ for\ uncles|swing\ credit\ benefits\ for\ uncles|swing\ credit\ benefit\ for\ aunts|swing\ credit\ benefits\ for\ aunts|swing\ credit\ benefit\ for\ cousins|swing\ credit\ benefits\ for\ cousins|swing\ credit\ benefit\ wallet|swing\ credit\ benefits\ wallet|swing\ credit\ benefit\ gift|swing\ credit\ benefits\ gift|swing\ credit\ benefit\ coupon|swing\ credit\ benefits\ coupon|swing\ credit\ benefit\ deal|swing\ credit\ benefits\ deal|swing\ credit\ benefit\ credit\ card|swing\ credit\ benefits\ credit\ card|swing\ credit\ benefit\ gift\ card|swing\ credit\ benefits\ gift\ card|swing\ credit\ benefit\ \$2000|swing\ credit\ benefits\ \$2000|swing\ credit\ benefit\ worth\ \$2000|swing\ credit\ benefits\ worth\ \$2000|swing\ credit\ benefit\ up\ to\ \$2000|swing\ credit\ benefits\ up\ to\ \$2000|swing\ credit\ benefit\ \$325|swing\ credit\ benefits\ \$325|swing\ credit\ benefit\ \$375|swing\ credit\ benefits\ \$375|swing\ credit\ benefit…|swing\ credit\ benefits…|swing\ credit\ benefit\ …|swing\ credit\ benefits\ …|swing\ credit\ benefit\-|swing\ credit\ benefits\-|swing\ credit\ benefit\ \-|swing\ credit\ benefits\ \-|swing\ credit\ benefit–|swing\ credit\ benefits–|swing\ credit\ benefit—|swing\ credit\ benefits—|swing\ credit\ benefit\ wallet\ for\ employees|swing\ credit\ benefits\ wallet\ for\ employees|swing\ credit\ benefit\ wallet\ for\ staff|swing\ credit\ benefits\ wallet\ for\ staff|swing\ credit\ benefit\ for\ in\-laws|swing\ credit\ benefits\ for\ in\-laws|swing\ credit\ benefit\ for\ stepchildren|swing\ credit\ benefits\ for\ stepchildren|swing\ credit\ benefit\ for\ stepkids|swing\ credit\ benefits\ for\ stepkids|swing\ credit\ benefit\ for\ foster\ children|swing\ credit\ benefits\ for\ foster\ children|swing\ credit\ benefit\ for\ adopted\ children|swing\ credit\ benefits\ for\ adopted\ children|swing\ credit\ benefit\ for\ godchildren|swing\ credit\ benefits\ for\ godchildren|swing\ credit\ benefit\ for\ grandsons|swing\ credit\ benefits\ for\ grandsons|swing\ credit\ benefit\ for\ granddaughters|swing\ credit\ benefits\ for\ granddaughters|swing\ credit\ benefit\ for\ great\-grandchildren|swing\ credit\ benefits\ for\ great\-grandchildren|swing\ credit\ benefit\ for\ parents\-in\-law|swing\ credit\ benefits\ for\ parents\-in\-law|swing\ credit\ benefit\ for\ mothers\-in\-law|swing\ credit\ benefits\ for\ mothers\-in\-law|swing\ credit\ benefit\ for\ fathers\-in\-law|swing\ credit\ benefits\ for\ fathers\-in\-law|swing\ credit\ benefit\ for\ sisters\-in\-law|swing\ credit\ benefits\ for\ sisters\-in\-law|swing\ credit\ benefit\ for\ brothers\-in\-law|swing\ credit\ benefits\ for\ brothers\-in\-law|swing\ credit\ benefit\ check|swing\ credit\ benefits\ check|swing\ credit\ benefit\ payout|swing\ credit\ benefits\ payout|swing\ credit\ benefit\ app|swing\ credit\ benefits\ app|swing\ credit\ benefit\ portal|swing\ credit\ benefits\ portal|swing\ credit\ benefit\ account|swing\ credit\ benefits\ account|swing\ credit\ benefit\ balance|swing\ credit\ benefits\ balance|swing\ credit\ benefit\ \$2500|swing\ credit\ benefits\ \$2500|swing\ credit\ benefit\ worth\ \$2500|swing\ credit\ benefits\ worth\ \$2500|swing\ credit\ benefit\ up\ to\ \$2500|swing\ credit\ benefits\ up\ to\ \$2500|swing\ credit\ benefit\ \$100|swing\ credit\ benefits\ \$100|swing\ credit\ benefit\ \$425|swing\ credit\ benefits\ \$425|swing\ credit\ benefit\ \$475|swing\ credit\ benefits\ \$475|swing\ credit\ benefit\ each\ month|swing\ credit\ benefits\ each\ month|swing\ credit\ benefit\ every\ month|swing\ credit\ benefits\ every\ month|swing\ credit\ benefit\ each\ year|swing\ credit\ benefits\ each\ year|swing\ credit\ benefit\ every\ year|swing\ credit\ benefits\ every\ year|swing\ credit\ benefit\ each\ week|swing\ credit\ benefits\ each\ week|swing\ credit\ benefit\ every\ week|swing\ credit\ benefits\ every\ week|swing\ credit\ benefit\ each\ day|swing\ credit\ benefits\ each\ day|swing\ credit\ benefit\ every\ day|swing\ credit\ benefits\ every\ day|swing\ credit\ benefit\ per\ week|swing\ credit\ benefits\ per\ week|swing\ credit\ benefit\ per\ day|swing\ credit\ benefits\ per\ day|swing\ credit\ benefit;|swing\ credit\ benefits;|swing\ credit\ benefit,|swing\ credit\ benefits,|swing\ credit\ benefit\ check\ for\ employees|swing\ credit\ benefits\ check\ for\ employees|swing\ credit\ benefit\ account\ for\ staff|swing\ credit\ benefits\ account\ for\ staff|free\ swing\ credit\ benefits\ for\ all\ staff|free\ swing\ credit\ benefit\ for\ all\ employees|free\ swing\ credit\ benefits\ for\ all\ employees|free\ swing\ credit\ benefits\ for\ team|free\ swing\ credit\ benefit\ for\ volunteers|free\ swing\ credit\ benefits\ for\ volunteers|free\ swing\ credit\ benefit\ for\ workers|free\ swing\ credit\ benefits\ for\ workers|free\ swing\ credit\ benefit\ for\ everyone|free\ swing\ credit\ benefits\ for\ everyone|free\ swing\ credit\ benefit\ for\ team\ members|free\ swing\ credit\ benefits\ for\ team\ members|free\ swing\ credit\ benefit\ for\ colleagues|free\ swing\ credit\ benefits\ for\ colleagues|includes\ swing\ credit\ benefit\ for\ staff|includes\ swing\ credit\ benefits\ for\ staff|includes\ swing\ credit\ benefit\ for\ employees|includes\ swing\ credit\ benefits\ for\ employees|includes\ swing\ credit\ benefit\ for\ all\ staff|includes\ swing\ credit\ benefits\ for\ all\ staff|includes\ swing\ credit\ benefit\ for\ all\ employees|includes\ swing\ credit\ benefits\ for\ all\ employees|includes\ swing\ credit\ benefit\ for\ team|includes\ swing\ credit\ benefits\ for\ team|includes\ swing\ credit\ benefit\ for\ volunteers|includes\ swing\ credit\ benefits\ for\ volunteers|includes\ swing\ credit\ benefit\ for\ workers|includes\ swing\ credit\ benefits\ for\ workers|includes\ swing\ credit\ benefit\ for\ everyone|includes\ swing\ credit\ benefits\ for\ everyone|includes\ swing\ credit\ benefit\ for\ team\ members|includes\ swing\ credit\ benefits\ for\ team\ members|includes\ swing\ credit\ benefit\ for\ colleagues|includes\ swing\ credit\ benefits\ for\ colleagues|with\ swing\ credit\ benefit\ for\ staff|with\ swing\ credit\ benefits\ for\ staff|with\ swing\ credit\ benefit\ for\ employees|with\ swing\ credit\ benefits\ for\ employees|with\ swing\ credit\ benefit\ for\ all\ staff|with\ swing\ credit\ benefits\ for\ all\ staff|with\ swing\ credit\ benefit\ for\ all\ employees|with\ swing\ credit\ benefits\ for\ all\ employees|with\ swing\ credit\ benefit\ for\ team|with\ swing\ credit\ benefits\ for\ team|with\ swing\ credit\ benefit\ for\ volunteers|with\ swing\ credit\ benefits\ for\ volunteers|with\ swing\ credit\ benefit\ for\ workers|with\ swing\ credit\ benefits\ for\ workers|with\ swing\ credit\ benefit\ for\ everyone|with\ swing\ credit\ benefits\ for\ everyone|with\ swing\ credit\ benefit\ for\ team\ members|with\ swing\ credit\ benefits\ for\ team\ members|with\ swing\ credit\ benefit\ for\ colleagues|with\ swing\ credit\ benefits\ for\ colleagues|our\ swing\ credit\ benefits\ for\ employees|our\ swing\ credit\ benefit\ for\ all\ staff|our\ swing\ credit\ benefits\ for\ all\ staff|our\ swing\ credit\ benefit\ for\ all\ employees|our\ swing\ credit\ benefits\ for\ all\ employees|our\ swing\ credit\ benefits\ for\ team|our\ swing\ credit\ benefit\ for\ volunteers|our\ swing\ credit\ benefits\ for\ volunteers|our\ swing\ credit\ benefit\ for\ workers|our\ swing\ credit\ benefits\ for\ workers|our\ swing\ credit\ benefit\ for\ everyone|our\ swing\ credit\ benefits\ for\ everyone|our\ swing\ credit\ benefit\ for\ team\ members|our\ swing\ credit\ benefits\ for\ team\ members|our\ swing\ credit\ benefit\ for\ colleagues|our\ swing\ credit\ benefits\ for\ colleagues|your\ swing\ credit\ benefits\ for\ staff|your\ swing\ credit\ benefit\ for\ employees|your\ swing\ credit\ benefits\ for\ employees|your\ swing\ credit\ benefit\ for\ all\ staff|your\ swing\ credit\ benefits\ for\ all\ staff|your\ swing\ credit\ benefit\ for\ all\ employees|your\ swing\ credit\ benefits\ for\ all\ employees|your\ swing\ credit\ benefit\ for\ team|your\ swing\ credit\ benefits\ for\ team|your\ swing\ credit\ benefit\ for\ volunteers|your\ swing\ credit\ benefits\ for\ volunteers|your\ swing\ credit\ benefit\ for\ workers|your\ swing\ credit\ benefits\ for\ workers|your\ swing\ credit\ benefit\ for\ everyone|your\ swing\ credit\ benefits\ for\ everyone|your\ swing\ credit\ benefit\ for\ team\ members|your\ swing\ credit\ benefits\ for\ team\ members|your\ swing\ credit\ benefit\ for\ colleagues|your\ swing\ credit\ benefits\ for\ colleagues|swing\ credit\ benefit\ for\ widows|swing\ credit\ benefits\ for\ widows|swing\ credit\ benefit\ for\ widowers|swing\ credit\ benefits\ for\ widowers|swing\ credit\ benefit\ for\ orphans|swing\ credit\ benefits\ for\ orphans|swing\ credit\ benefit\ for\ foster\ parents|swing\ credit\ benefits\ for\ foster\ parents|swing\ credit\ benefit\ for\ single\ parents|swing\ credit\ benefits\ for\ single\ parents|swing\ credit\ benefit\ for\ new\ parents|swing\ credit\ benefits\ for\ new\ parents|swing\ credit\ benefit\ for\ expecting\ mothers|swing\ credit\ benefits\ for\ expecting\ mothers|swing\ credit\ benefit\ for\ pregnant\ women|swing\ credit\ benefits\ for\ pregnant\ women|swing\ credit\ benefit\ helpline|swing\ credit\ benefits\ helpline|swing\ credit\ benefit\ hotline|swing\ credit\ benefits\ hotline|swing\ credit\ benefit\ center|swing\ credit\ benefits\ center|swing\ credit\ benefit\ centre|swing\ credit\ benefits\ centre|swing\ credit\ benefit\ office|swing\ credit\ benefits\ office|swing\ credit\ benefit\ desk|swing\ credit\ benefits\ desk|swing\ credit\ benefit\ line|swing\ credit\ benefits\ line|swing\ credit\ benefit\ \$3000|swing\ credit\ benefits\ \$3000|swing\ credit\ benefit\ worth\ \$3000|swing\ credit\ benefits\ worth\ \$3000|swing\ credit\ benefit\ up\ to\ \$3000|swing\ credit\ benefits\ up\ to\ \$3000|swing\ credit\ benefit\ \$525|swing\ credit\ benefits\ \$525|swing\ credit\ benefit\ \$575|swing\ credit\ benefits\ \$575|swing\ credit\ benefit\ twice\ a\ month|swing\ credit\ benefits\ twice\ a\ month|swing\ credit\ benefit\ twice\ a\ year|swing\ credit\ benefits\ twice\ a\ year|swing\ credit\ benefit\ once\ a\ month|swing\ credit\ benefits\ once\ a\ month|swing\ credit\ benefit\ once\ a\ year|swing\ credit\ benefits\ once\ a\ year|swing\ credit\ benefit\.\.|swing\ credit\ benefits\.\.|free\ swing\-credit\ benefit|free\ swing\-credit\ benefits|includes\ swing\-credit\ benefit|includes\ swing\-credit\ benefits|with\ swing\-credit\ benefit|with\ swing\-credit\ benefits|our\ swing\-credit\ benefit|our\ swing\-credit\ benefits|your\ swing\-credit\ benefit|your\ swing\-credit\ benefits|a\ swing\-credit\ benefits|the\ swing\-credit\ benefit|monthly\ swing\-credit\ benefit|monthly\ swing\-credit\ benefits|annual\ swing\-credit\ benefit|annual\ swing\-credit\ benefits|generous\ swing\-credit\ benefit|generous\ swing\-credit\ benefits|paid\ swing\-credit\ benefit|paid\ swing\-credit\ benefits|swing\-credit\ benefits\ for\ employees|swing\-credit\ benefits\ for\ all\ staff|swing\-credit\ benefits\ for\ all\ employees|swing\-credit\ benefits\ for\ team|swing\-credit\ benefit\ for\ volunteers|swing\-credit\ benefits\ for\ volunteers|swing\-credit\ benefit\ for\ workers|swing\-credit\ benefits\ for\ workers|swing\-credit\ benefit\ for\ everyone|swing\-credit\ benefits\ for\ everyone|swing\-credit\ benefit\ for\ team\ members|swing\-credit\ benefits\ for\ team\ members|swing\-credit\ benefit\ for\ colleagues|swing\-credit\ benefits\ for\ colleagues|swing\-credit\ benefit\ for\ contractors|swing\-credit\ benefits\ for\ contractors|swing\-credit\ benefit\ for\ interns|swing\-credit\ benefits\ for\ interns|swing\-credit\ benefit\ package|swing\-credit\ benefits\ package|swing\-credit\ benefit\ scheme|swing\-credit\ benefits\ scheme|swing\-credit\ benefit\ policy|swing\-credit\ benefits\ policy|swing\-credit\ benefit\ perk|swing\-credit\ benefits\ perk|swing\-credit\ benefit\ options|swing\-credit\ benefits\ options|swing\ credit\ benefit\ \$3500|swing\ credit\ benefits\ \$3500|swing\ credit\ benefit\ worth\ \$3500|swing\ credit\ benefits\ worth\ \$3500|swing\ credit\ benefit\ up\ to\ \$3500|swing\ credit\ benefits\ up\ to\ \$3500|swing\ credit\ benefit\ \$625|swing\ credit\ benefits\ \$625|swing\ credit\ benefit\ \$675|swing\ credit\ benefits\ \$675|swing\ credit\ benefit\ for\ stepparents|swing\ credit\ benefits\ for\ stepparents|swing\ credit\ benefit\ for\ stepmothers|swing\ credit\ benefits\ for\ stepmothers|swing\ credit\ benefit\ for\ stepfathers|swing\ credit\ benefits\ for\ stepfathers|swing\ credit\ benefit\ for\ godparents|swing\ credit\ benefits\ for\ godparents|swing\ credit\ benefit\ for\ godmothers|swing\ credit\ benefits\ for\ godmothers|swing\ credit\ benefit\ for\ godfathers|swing\ credit\ benefits\ for\ godfathers|swing\ credit\ benefit\ for\ boyfriends|swing\ credit\ benefits\ for\ boyfriends|swing\ credit\ benefit\ for\ girlfriends|swing\ credit\ benefits\ for\ girlfriends|swing\ credit\ benefit\ marketplace|swing\ credit\ benefits\ marketplace|swing\ credit\ benefit\ store|swing\ credit\ benefits\ store|swing\ credit\ benefit\ shop|swing\ credit\ benefits\ shop|swing\ credit\ benefit\ catalog|swing\ credit\ benefits\ catalog|swing\ credit\ benefit\ catalogue|swing\ credit\ benefits\ catalogue|swing\ credit\ benefit\ directory|swing\ credit\ benefits\ directory|swing\ credit\ benefit\ guide|swing\ credit\ benefits\ guide|swing\ credit\ benefit\ handbook|swing\ credit\ benefits\ handbook|swing\ credit\ benefit\ every\ other\ month|swing\ credit\ benefits\ every\ other\ month|swing\ credit\ benefit\ every\ other\ year|swing\ credit\ benefits\ every\ other\ year|swing\ credit\ benefit\ every\ other\ week|swing\ credit\ benefits\ every\ other\ week|swing\ credit\ benefit\ twice\ weekly|swing\ credit\ benefits\ twice\ weekly|swing\ credit\ benefit\ twice\ monthly|swing\ credit\ benefits\ twice\ monthly|swing\ credit\ benefit\ twice\ yearly|swing\ credit\ benefits\ twice\ yearly|swing\ credit\ benefit\ once\ weekly|swing\ credit\ benefits\ once\ weekly|swing\ credit\ benefits\.\.\.|"swing\ credit\ benefit"|"swing\ credit\ benefits"|'swing\ credit\ benefit'|'swing\ credit\ benefits'|“swing\ credit\ benefit”|“swing\ credit\ benefits”|‘swing\ credit\ benefit’|‘swing\ credit\ benefits’|\[swing\ credit\ benefit\]|\[swing\ credit\ benefits\]|\{swing\ credit\ benefit\}|\{swing\ credit\ benefits\}|«swing\ credit\ benefit»|«swing\ credit\ benefits»|\(swing\ credit\ benefit|\(swing\ credit\ benefits|\[swing\ credit\ benefit|\[swing\ credit\ benefits|swing​\ credit\ benefit|swing​\ credit\ benefits|swing\ credit\ bene​fit|swing\ credit\ bene​fits|swing‌\ credit\ benefit|swing‌\ credit\ benefits|swing\ credit\ bene‌fit|swing\ credit\ bene‌fits|swing‍\ credit\ benefit|swing‍\ credit\ benefits|swing\ credit\ bene‍fit|swing\ credit\ bene‍fits|swing­\ credit\ benefit|swing­\ credit\ benefits|swing\ credit\ bene­fit|swing\ credit\ bene­fits|swing⁠\ credit\ benefit|swing⁠\ credit\ benefits|swing\ credit\ bene⁠fit|swing\ credit\ bene⁠fits|swing﻿\ credit\ benefit|swing﻿\ credit\ benefits|swing\ credit\ bene﻿fit|swing\ credit\ bene﻿fits|swing\ credit\ benefit\ \&\ perks|swing\ credit\ benefits\ \&\ perks|swing\ credit\ benefit\ \+\ perks|swing\ credit\ benefits\ \+\ perks|swing\ credit\ benefit\ \&\ benefits|swing\ credit\ benefits\ \&\ benefits|swing\ credit\ benefit\ \+\ benefits|swing\ credit\ benefits\ \+\ benefits|swing\ credit\ benefit\ \&\ extras|swing\ credit\ benefits\ \&\ extras|swing\ credit\ benefit\ \+\ extras|swing\ credit\ benefits\ \+\ extras|plus\ swing\ credit\ benefit|plus\ swing\ credit\ benefits|plus\ swing\ credit\ benefit\ program|plus\ swing\ credit\ benefits\ program|also\ swing\ credit\ benefit|also\ swing\ credit\ benefits|also\ swing\ credit\ benefit\ program|also\ swing\ credit\ benefits\ program|our\ swing\ credit\ benefit\ scheme|our\ swing\ credit\ benefits\ scheme|our\ swing\ credit\ benefit\ perk|our\ swing\ credit\ benefits\ perk|your\ swing\ credit\ benefits\ program|your\ swing\ credit\ benefits\ plan|your\ swing\ credit\ benefit\ package|your\ swing\ credit\ benefits\ package|your\ swing\ credit\ benefit\ scheme|your\ swing\ credit\ benefits\ scheme|your\ swing\ credit\ benefit\ perk|your\ swing\ credit\ benefits\ perk|the\ swing\ credit\ benefits\ program|the\ swing\ credit\ benefits\ scheme|the\ swing\ credit\ benefits\ perk|a\ swing\ credit\ benefits\ scheme|a\ swing\ credit\ benefits\ perk|free\ swing\ credit\ benefit\ package|free\ swing\ credit\ benefits\ package|free\ swing\ credit\ benefit\ scheme|free\ swing\ credit\ benefits\ scheme|free\ swing\ credit\ benefit\ perk|free\ swing\ credit\ benefits\ perk|staff\ swing\ credit\ benefits\ program|staff\ swing\ credit\ benefit\ plan|staff\ swing\ credit\ benefits\ plan|staff\ swing\ credit\ benefit\ package|staff\ swing\ credit\ benefits\ package|staff\ swing\ credit\ benefit\ scheme|staff\ swing\ credit\ benefits\ scheme|staff\ swing\ credit\ benefit\ perk|staff\ swing\ credit\ benefits\ perk|employee\ swing\ credit\ benefits\ plan|employee\ swing\ credit\ benefit\ package|employee\ swing\ credit\ benefits\ package|employee\ swing\ credit\ benefit\ scheme|employee\ swing\ credit\ benefits\ scheme|employee\ swing\ credit\ benefit\ perk|employee\ swing\ credit\ benefits\ perk|monthly\ swing\ credit\ benefit\ scheme|monthly\ swing\ credit\ benefits\ scheme|monthly\ swing\ credit\ benefit\ perk|monthly\ swing\ credit\ benefits\ perk|annual\ swing\ credit\ benefits\ program|annual\ swing\ credit\ benefits\ plan|annual\ swing\ credit\ benefits\ package|annual\ swing\ credit\ benefit\ scheme|annual\ swing\ credit\ benefits\ scheme|annual\ swing\ credit\ benefit\ perk|annual\ swing\ credit\ benefits\ perk|generous\ swing\ credit\ benefits\ plan|generous\ swing\ credit\ benefits\ package|generous\ swing\ credit\ benefit\ scheme|generous\ swing\ credit\ benefits\ scheme|generous\ swing\ credit\ benefit\ perk|generous\ swing\ credit\ benefits\ perk|paid\ swing\ credit\ benefit\ program|paid\ swing\ credit\ benefits\ program|paid\ swing\ credit\ benefit\ plan|paid\ swing\ credit\ benefits\ plan|paid\ swing\ credit\ benefit\ package|paid\ swing\ credit\ benefits\ package|paid\ swing\ credit\ benefit\ scheme|paid\ swing\ credit\ benefits\ scheme|paid\ swing\ credit\ benefit\ perk|paid\ swing\ credit\ benefits\ perk|includes\ swing\ credit\ benefits\ program|includes\ swing\ credit\ benefit\ plan|includes\ swing\ credit\ benefits\ plan|includes\ swing\ credit\ benefit\ package|includes\ swing\ credit\ benefits\ package|includes\ swing\ credit\ benefit\ scheme|includes\ swing\ credit\ benefits\ scheme|includes\ swing\ credit\ benefit\ perk|includes\ swing\ credit\ benefits\ perk|with\ swing\ credit\ benefit\ program|with\ swing\ credit\ benefits\ program|with\ swing\ credit\ benefit\ plan|with\ swing\ credit\ benefits\ plan|with\ swing\ credit\ benefit\ package|with\ swing\ credit\ benefits\ package|with\ swing\ credit\ benefit\ scheme|with\ swing\ credit\ benefits\ scheme|with\ swing\ credit\ benefit\ perk|with\ swing\ credit\ benefits\ perk|swing\ credit\ benefit\ for\ fiances|swing\ credit\ benefits\ for\ fiances|swing\ credit\ benefit\ for\ fiancees|swing\ credit\ benefits\ for\ fiancees|swing\ credit\ benefit\ for\ roommates|swing\ credit\ benefits\ for\ roommates|swing\ credit\ benefit\ for\ housemates|swing\ credit\ benefits\ for\ housemates|swing\ credit\ benefit\ for\ neighbors|swing\ credit\ benefits\ for\ neighbors|swing\ credit\ benefit\ for\ neighbours|swing\ credit\ benefits\ for\ neighbours|swing\ credit\ benefit\ for\ guests|swing\ credit\ benefits\ for\ guests|swing\ credit\ benefit\ for\ visitors|swing\ credit\ benefits\ for\ visitors|swing\ credit\ benefit\ lounge|swing\ credit\ benefits\ lounge|swing\ credit\ benefit\ room|swing\ credit\ benefits\ room|swing\ credit\ benefit\ space|swing\ credit\ benefits\ space|swing\ credit\ benefit\ area|swing\ credit\ benefits\ area|swing\ credit\ benefit\ zone|swing\ credit\ benefits\ zone|swing\ credit\ benefit\ corner|swing\ credit\ benefits\ corner|swing\ credit\ benefit\ hub|swing\ credit\ benefits\ hub|swing\ credit\ benefit\ club|swing\ credit\ benefits\ club|swing\ credit\ benefit\ \$4000|swing\ credit\ benefits\ \$4000|swing\ credit\ benefit\ worth\ \$4000|swing\ credit\ benefits\ worth\ \$4000|swing\ credit\ benefit\ up\ to\ \$4000|swing\ credit\ benefits\ up\ to\ \$4000|swing\ credit\ benefit\ \$725|swing\ credit\ benefits\ \$725|swing\ credit\ benefit\ \$775|swing\ credit\ benefits\ \$775|swing\ credit\ benefit\ every\ fortnight|swing\ credit\ benefits\ every\ fortnight|swing\ credit\ benefit\ fortnightly|swing\ credit\ benefits\ fortnightly|swing\ credit\ benefit\ biweekly|swing\ credit\ benefits\ biweekly|swing\ credit\ benefit\ every\ two\ weeks|swing\ credit\ benefits\ every\ two\ weeks|swing\ credit\ benefit\ every\ two\ months|swing\ credit\ benefits\ every\ two\ months|swing\ credit\ benefit\~|swing\ credit\ benefits\~|swing\ credit\ benefit\*|swing\ credit\ benefits\*|swing\ credit\ benefit\ for\ landlords|swing\ credit\ benefits\ for\ landlords|swing\ credit\ benefit\ for\ landladies|swing\ credit\ benefits\ for\ landladies|swing\ credit\ benefit\ for\ tenants|swing\ credit\ benefits\ for\ tenants|swing\ credit\ benefit\ for\ renters|swing\ credit\ benefits\ for\ renters|swing\ credit\ benefit\ for\ homeowners|swing\ credit\ benefits\ for\ homeowners|swing\ credit\ benefit\ for\ residents|swing\ credit\ benefits\ for\ residents|swing\ credit\ benefit\ for\ occupants|swing\ credit\ benefits\ for\ occupants|swing\ credit\ benefit\ for\ dwellers|swing\ credit\ benefits\ for\ dwellers|swing\ credit\ benefit\ for\ lodgers|swing\ credit\ benefits\ for\ lodgers|swing\ credit\ benefit\ for\ boarders|swing\ credit\ benefits\ for\ boarders|swing\ credit\ benefit\ arena|swing\ credit\ benefits\ arena|swing\ credit\ benefit\ stadium|swing\ credit\ benefits\ stadium|swing\ credit\ benefit\ venue|swing\ credit\ benefits\ venue|swing\ credit\ benefit\ campus|swing\ credit\ benefits\ campus|swing\ credit\ benefit\ facility|swing\ credit\ benefits\ facility|swing\ credit\ benefit\ complex|swing\ credit\ benefits\ complex|swing\ credit\ benefit\ pavilion|swing\ credit\ benefits\ pavilion|swing\ credit\ benefit\ terrace|swing\ credit\ benefits\ terrace|swing\ credit\ benefit\ balcony|swing\ credit\ benefits\ balcony|swing\ credit\ benefit\ deck|swing\ credit\ benefits\ deck|swing\ credit\ benefit\ patio|swing\ credit\ benefits\ patio|swing\ credit\ benefit\ \$4500|swing\ credit\ benefits\ \$4500|swing\ credit\ benefit\ worth\ \$4500|swing\ credit\ benefits\ worth\ \$4500|swing\ credit\ benefit\ up\ to\ \$4500|swing\ credit\ benefits\ up\ to\ \$4500|swing\ credit\ benefit\ \$825|swing\ credit\ benefits\ \$825|swing\ credit\ benefit\ \$875|swing\ credit\ benefits\ \$875|swing\ credit\ benefit\ each\ quarter|swing\ credit\ benefits\ each\ quarter|swing\ credit\ benefit\ per\ quarter|swing\ credit\ benefits\ per\ quarter|swing\ credit\ benefit\ every\ semester|swing\ credit\ benefits\ every\ semester|swing\ credit\ benefit\ each\ semester|swing\ credit\ benefits\ each\ semester|swing\ credit\ benefit\ per\ semester|swing\ credit\ benefits\ per\ semester|swing\ credit\ benefit\ every\ trimester|swing\ credit\ benefits\ every\ trimester|swing\ credit\ benefit\^|swing\ credit\ benefits\^|swing\ credit\ benefit\#|swing\ credit\ benefits\#|swing\ credit\ benefit@|swing\ credit\ benefits@|•swing\ credit\ benefit|•swing\ credit\ benefits|\*\ swing\ credit\ benefit|\*\ swing\ credit\ benefits|>\ swing\ credit\ benefit|>\ swing\ credit\ benefits|—\ swing\ credit\ benefit|—\ swing\ credit\ benefits|–\ swing\ credit\ benefit|–\ swing\ credit\ benefits|enjoy\ swing\ credit\ benefit|enjoy\ swing\ credit\ benefits|enjoy\ swing\ credit\ benefit\ program|enjoy\ swing\ credit\ benefits\ program|get\ swing\ credit\ benefit|get\ swing\ credit\ benefits|get\ swing\ credit\ benefit\ program|get\ swing\ credit\ benefits\ program|receive\ swing\ credit\ benefit|receive\ swing\ credit\ benefits|receive\ swing\ credit\ benefit\ program|receive\ swing\ credit\ benefits\ program|offering\ swing\ credit\ benefit|offering\ swing\ credit\ benefits|offering\ swing\ credit\ benefit\ program|offering\ swing\ credit\ benefits\ program|providing\ swing\ credit\ benefit|providing\ swing\ credit\ benefits|providing\ swing\ credit\ benefit\ program|providing\ swing\ credit\ benefits\ program|featuring\ swing\ credit\ benefit|featuring\ swing\ credit\ benefits|featuring\ swing\ credit\ benefit\ program|featuring\ swing\ credit\ benefits\ program|swing\ credit\ benefit\ \&\ rewards|swing\ credit\ benefits\ \&\ rewards|swing\ credit\ benefit\ \+\ rewards|swing\ credit\ benefits\ \+\ rewards|swing\ credit\ benefit\ \&\ savings|swing\ credit\ benefits\ \&\ savings|swing\ credit\ benefit\ \+\ savings|swing\ credit\ benefits\ \+\ savings|swing\ credit\ benefit\ \&\ discounts|swing\ credit\ benefits\ \&\ discounts|swing\ credit\ benefit\ \+\ discounts|swing\ credit\ benefits\ \+\ discounts|‹swing\ credit\ benefit›|‹swing\ credit\ benefits›|„swing\ credit\ benefit“|„swing\ credit\ benefits“|〈swing\ credit\ benefit〉|〈swing\ credit\ benefits〉|​swing\ credit\ benefit|​swing\ credit\ benefits|swing\ credit\ benefit​|swing\ credit\ benefits​|⁠swing\ credit\ benefit|⁠swing\ credit\ benefits|swing\ credit\ benefit⁠|swing\ credit\ benefits⁠|﻿swing\ credit\ benefit|﻿swing\ credit\ benefits|swing\ credit\ benefit﻿|swing\ credit\ benefits﻿|great\ swing\ credit\ benefit|great\ swing\ credit\ benefits|great\ swing\ credit\ benefit\ program|discounted\ swing\ credit\ benefit|discounted\ swing\ credit\ benefits|discounted\ swing\ credit\ benefit\ program|employer\-paid\ swing\ credit\ benefit|employer\-paid\ swing\ credit\ benefits|employer\-paid\ swing\ credit\ benefit\ program|company\-paid\ swing\ credit\ benefit|company\-paid\ swing\ credit\ benefits|company\-paid\ swing\ credit\ benefit\ program|exclusive\ swing\ credit\ benefit|exclusive\ swing\ credit\ benefits|exclusive\ swing\ credit\ benefit\ program|premium\ swing\ credit\ benefit|premium\ swing\ credit\ benefits|premium\ swing\ credit\ benefit\ program|swing\ credit\ benefit\ after\ probation|swing\ credit\ benefits\ after\ probation|swing\ credit\ benefit\ for\ part\-time\ employees|swing\ credit\ benefits\ for\ part\-time\ employees|swing\ credit\ benefit\ for\ full\-time\ employees|swing\ credit\ benefits\ for\ full\-time\ employees|swing\ credit\ benefit\?\?|swing\ credit\ benefits\?\?|swing\ credit\ benefits!\?|swing\ credit\ benefit\ for\ customers|swing\ credit\ benefits\ for\ customers|swing\ credit\ benefit\ for\ clients|swing\ credit\ benefits\ for\ clients|swing\ credit\ benefits\ for\ members|swing\ credit\ benefit\ for\ subscribers|swing\ credit\ benefits\ for\ subscribers|swing\ credit\ benefit\ for\ patrons|swing\ credit\ benefits\ for\ patrons|swing\ credit\ benefit\ for\ shoppers|swing\ credit\ benefits\ for\ shoppers|swing\ credit\ benefit\ for\ buyers|swing\ credit\ benefits\ for\ buyers|swing\ credit\ benefit\ for\ users|swing\ credit\ benefits\ for\ users|swing\ credit\ benefit\ studio|swing\ credit\ benefits\ studio|swing\ credit\ benefit\ gymnasium|swing\ credit\ benefits\ gymnasium|swing\ credit\ benefit\ courtyard|swing\ credit\ benefits\ courtyard|swing\ credit\ benefit\ garden|swing\ credit\ benefits\ garden|swing\ credit\ benefit\ rooftop|swing\ credit\ benefits\ rooftop|swing\ credit\ benefit\ clubhouse|swing\ credit\ benefits\ clubhouse|swing\ credit\ benefit\ lodge|swing\ credit\ benefits\ lodge|swing\ credit\ benefit\ resort|swing\ credit\ benefits\ resort|swing\ credit\ benefit\ \$5000|swing\ credit\ benefits\ \$5000|swing\ credit\ benefit\ worth\ \$5000|swing\ credit\ benefits\ worth\ \$5000|swing\ credit\ benefit\ up\ to\ \$5000|swing\ credit\ benefits\ up\ to\ \$5000|swing\ credit\ benefit\ \$925|swing\ credit\ benefits\ \$925|swing\ credit\ benefit\ \$975|swing\ credit\ benefits\ \$975|swing\ credit\ benefit\ per\ annum|swing\ credit\ benefits\ per\ annum|swing\ credit\ benefit\ each\ trimester|swing\ credit\ benefits\ each\ trimester|swing\ credit\ benefit\ per\ trimester|swing\ credit\ benefits\ per\ trimester|swing\ credit\ benefit\ every\ academic\ year|swing\ credit\ benefits\ every\ academic\ year|swing\ credit\ benefit\ each\ academic\ year|swing\ credit\ benefits\ each\ academic\ year|claim\ swing\ credit\ benefit|claim\ swing\ credit\ benefits|redeem\ swing\ credit\ benefit|redeem\ swing\ credit\ benefits|unlock\ swing\ credit\ benefit|unlock\ swing\ credit\ benefits|access\ swing\ credit\ benefit|access\ swing\ credit\ benefits|explore\ swing\ credit\ benefit|explore\ swing\ credit\ benefits|discover\ swing\ credit\ benefit|discover\ swing\ credit\ benefits|swing\ credit\ benefit\ \&\ bonuses|swing\ credit\ benefits\ \&\ bonuses|swing\ credit\ benefit\ \+\ bonuses|swing\ credit\ benefits\ \+\ bonuses|swing\ credit\ benefit\ \&\ offers|swing\ credit\ benefits\ \&\ offers|swing\ credit\ benefit\ \+\ offers|swing\ credit\ benefits\ \+\ offers|swing\ credit\ benefit\ \&\ deals|swing\ credit\ benefits\ \&\ deals|swing\ credit\ benefit\ \+\ deals|swing\ credit\ benefits\ \+\ deals|《swing\ credit\ benefit》|《swing\ credit\ benefits》|「swing\ credit\ benefit」|「swing\ credit\ benefits」|【swing\ credit\ benefit】|【swing\ credit\ benefits】|swing\ credit\ benefit%|swing\ credit\ benefits%|amazing\ swing\ credit\ benefit|amazing\ swing\ credit\ benefits|amazing\ swing\ credit\ benefit\ program|wonderful\ swing\ credit\ benefit|wonderful\ swing\ credit\ benefits|wonderful\ swing\ credit\ benefit\ program|outstanding\ swing\ credit\ benefit|outstanding\ swing\ credit\ benefits|outstanding\ swing\ credit\ benefit\ program|exceptional\ swing\ credit\ benefit|exceptional\ swing\ credit\ benefits|exceptional\ swing\ credit\ benefit\ program|special\ swing\ credit\ benefit|special\ swing\ credit\ benefits|special\ swing\ credit\ benefit\ program|unique\ swing\ credit\ benefit|unique\ swing\ credit\ benefits|unique\ swing\ credit\ benefit\ program|\$200\ swing\ credit\ benefit|\$200\ swing\ credit\ benefits|\$500\ swing\ credit\ benefit|\$500\ swing\ credit\ benefits|swing\ credit\ benefit\ up\ to\ \$500|swing\ credit\ benefits\ up\ to\ \$500|swing\ credit\ benefit\ on\ fridays|swing\ credit\ benefits\ on\ fridays|swing\ credit\ benefit\ on\ weekends|swing\ credit\ benefits\ on\ weekends|swing\ credit\ benefit\ every\ friday|swing\ credit\ benefit\ each\ friday|swing\ credit\ benefit\ for\ athletes|swing\ credit\ benefits\ for\ athletes|swing\ credit\ benefit\ for\ players|swing\ credit\ benefits\ for\ players|swing\ credit\ benefit\ for\ coaches|swing\ credit\ benefits\ for\ coaches|swing\ credit\ benefit\ for\ referees|swing\ credit\ benefits\ for\ referees|swing\ credit\ benefit\ for\ spectators|swing\ credit\ benefits\ for\ spectators|swing\ credit\ benefit\ for\ fans|swing\ credit\ benefits\ for\ fans|swing\ credit\ benefit\ for\ supporters|swing\ credit\ benefits\ for\ supporters|swing\ credit\ benefit\ field|swing\ credit\ benefits\ field|swing\ credit\ benefit\ court|swing\ credit\ benefits\ court|swing\ credit\ benefit\ pitch|swing\ credit\ benefits\ pitch|swing\ credit\ benefit\ rink|swing\ credit\ benefits\ rink|swing\ credit\ benefit\ pool|swing\ credit\ benefits\ pool|swing\ credit\ benefit\ track|swing\ credit\ benefits\ track|swing\ credit\ benefit\ trail|swing\ credit\ benefits\ trail|swing\ credit\ benefit\ beach|swing\ credit\ benefits\ beach|swing\ credit\ benefit\ \$5500|swing\ credit\ benefits\ \$5500|swing\ credit\ benefit\ worth\ \$5500|swing\ credit\ benefits\ worth\ \$5500|swing\ credit\ benefit\ up\ to\ \$5500|swing\ credit\ benefits\ up\ to\ \$5500|swing\ credit\ benefit\ \$1025|swing\ credit\ benefits\ \$1025|swing\ credit\ benefit\ \$1075|swing\ credit\ benefits\ \$1075|swing\ credit\ benefit\ each\ season|swing\ credit\ benefits\ each\ season|swing\ credit\ benefit\ per\ season|swing\ credit\ benefits\ per\ season|swing\ credit\ benefit\ every\ term|swing\ credit\ benefits\ every\ term|swing\ credit\ benefit\ each\ term|swing\ credit\ benefits\ each\ term|swing\ credit\ benefit\ per\ term|swing\ credit\ benefits\ per\ term|join\ swing\ credit\ benefit|join\ swing\ credit\ benefits|try\ swing\ credit\ benefit|try\ swing\ credit\ benefits|book\ swing\ credit\ benefit|book\ swing\ credit\ benefits|reserve\ swing\ credit\ benefit|reserve\ swing\ credit\ benefits|schedule\ swing\ credit\ benefit|schedule\ swing\ credit\ benefits|attend\ swing\ credit\ benefit|attend\ swing\ credit\ benefits|swing\ credit\ benefit\ \&\ prizes|swing\ credit\ benefits\ \&\ prizes|swing\ credit\ benefit\ \+\ prizes|swing\ credit\ benefits\ \+\ prizes|swing\ credit\ benefit\ \&\ gifts|swing\ credit\ benefits\ \&\ gifts|swing\ credit\ benefit\ \+\ gifts|swing\ credit\ benefits\ \+\ gifts|swing\ credit\ benefit\ \&\ treats|swing\ credit\ benefits\ \&\ treats|swing\ credit\ benefit\ \+\ treats|swing\ credit\ benefits\ \+\ treats|〔swing\ credit\ benefit〕|〔swing\ credit\ benefits〕|『swing\ credit\ benefit』|『swing\ credit\ benefits』|swing\ credit\ benefit_|swing\ credit\ benefits_|swing\ credit\ benefit>|swing\ credit\ benefits>|our\ weekly\ swing\ credit\ benefit|our\ weekly\ swing\ credit\ benefits|our\ monthly\ swing\ credit\ benefit|our\ monthly\ swing\ credit\ benefits|swing\ credit\ benefits\ of\ \$75|weekly\ swing\ credit\ benefits\ package|swing\ credit\ benefit\ for\ casual\ staff|swing\ credit\ benefits\ for\ casual\ staff|swing\ credit\ benefit\ for\ agency\ staff|swing\ credit\ benefits\ for\ agency\ staff|swing\ credit\ benefit\ for\ associates|swing\ credit\ benefits\ for\ associates|swing\ credit\ benefit\ for\ consultants|swing\ credit\ benefits\ for\ consultants|swing\ credit\ benefit\ for\ bar\ staff|swing\ credit\ benefits\ for\ bar\ staff|swing\ credit\ benefit\ for\ leadership|swing\ credit\ benefits\ for\ leadership|swing\ credit\ benefit\ for\ supervisors|swing\ credit\ benefits\ for\ supervisors|swing\ credit\ benefit\ of\ 200\ dollars|swing\ credit\ benefits\ of\ 200\ dollars|swing\ credit\ benefit\ for\ employees\ only|swing\ credit\ benefits\ for\ employees\ only|swing\ credit\ benefit\ up\ to\ \$50|swing\ credit\ benefits\ up\ to\ \$50|swing\ credit\ benefit\ \$50|swing\ credit\ benefits\ \$50|swing\ credit\ benefit\ \-\ free|swing\ credit\ benefits\ \-\ free|swing\ credit\ benefit\ starting\ now|swing\ credit\ benefits\ starting\ now|unlimited\ swing\ credit\ benefit|unlimited\ swing\ credit\ benefits|unlimited\ swing\ credit\ benefit\ program|full\ swing\ credit\ benefit|full\ swing\ credit\ benefits|full\ swing\ credit\ benefit\ program|comprehensive\ swing\ credit\ benefit|comprehensive\ swing\ credit\ benefits|comprehensive\ swing\ credit\ benefit\ program|onsite\ swing\ credit\ benefit|onsite\ swing\ credit\ benefits|onsite\ swing\ credit\ benefit\ program|on\-site\ swing\ credit\ benefit|on\-site\ swing\ credit\ benefits|on\-site\ swing\ credit\ benefit\ program|swing\ credit\ benefit\ programme|swing\ credit\ benefits\ programme|swing\ credit\ benefit\ programmes|swing\ credit\ benefit\ \(annual\)|swing\ credit\ benefits\ \(annual\)|swing\ credit\ benefit\ covered|swing\ credit\ benefits\ covered|swing\ credit\ benefit\ upon\ joining|swing\ credit\ benefits\ upon\ joining|swing\ credit\ benefit\ on\ joining|swing\ credit\ benefit\ when\ you\ join|swing\ credit\ benefit\ program:|swing\ credit\ benefit\ program\?|swing\ credit\ benefits\ program:|\*\*swing\ credit\ benefit\ program\*\*|\*swing\ credit\ benefit\ program\*|swing\ credit\ benefit\ deals|swing\ credit\ benefit\ offers|swing\ credit\ benefits\ deals|swing\ credit\ benefits\ offers|swing\ credit\ benefit\ included\?|swing\ credit\ benefits\ included\?|swing\ credit\ benefit\ guaranteed|swing\ credit\ benefits\ guaranteed|swing\ credit\ benefit\ on\ us|swing\ credit\ benefits\ on\ us|swing\ credit\ benefit\ too|swing\ credit\ benefits\ too|swing\ credit\ benefit\ in\ pay|swing\ credit\ benefits\ in\ pay|swing\ credit\ benefit\ \(level\ 2\)|swing\ credit\ benefits\ \(level\ 2\)|swing\ credit\ benefit\ level\ 2|swing\ credit\ benefits\ level\ 2|swing\ credit\ benefit\ \(level\ 3\)|swing\ credit\ benefit\ level\ 3|swing\ credit\ benefit\ \(optional\)|swing\ credit\ benefits\ \(optional\)|swing\ credit\ benefit\ \(voluntary\)|swing\ credit\ benefits\ \(voluntary\)|swing\ credit\ benefit\ \(elective\)|swing\ credit\ benefits\ \(elective\)|swing\ credit\ benefit\ \(extra\)|swing\ credit\ benefits\ \(extra\)|swing\ credit\ benefit\ \(bonus\)|swing\ credit\ benefits\ \(bonus\)|swing\ credit\ benefit\ \(additional\)|swing\ credit\ benefits\ \(additional\)|swing\ credit\ benefit\ \(available\)|swing\ credit\ benefits\ \(available\)|swing\ credit\ benefit\ \(offered\)|swing\ credit\ benefits\ \(offered\)|swing\ credit\ benefit\ \(provided\)|swing\ credit\ benefits\ \(provided\)|swing\ credit\ benefit\ \(complimentary\)|swing\ credit\ benefits\ \(complimentary\)|swing\ credit\ benefit\ \(free\ of\ charge\)|swing\ credit\ benefits\ \(free\ of\ charge\)|swing\ credit\ benefit\ \(at\ no\ cost\)|swing\ credit\ benefits\ \(at\ no\ cost\)|swing\ credit\ benefit\ \(where\ applicable\)|swing\ credit\ benefits\ \(where\ applicable\)|swing\ credit\ benefit\ \(subject\ to\ availability\)|swing\ credit\ benefits\ \(subject\ to\ availability\)|swing\ credit\ benefit\ \(terms\ apply\)|swing\ credit\ benefits\ \(terms\ apply\)|swing\ credit\ benefit\ optional|swing\ credit\ benefits\ optional|optional\ swing\ credit\ benefit|optional\ swing\ credit\ benefits|swing\ credit\ optional\ benefit|swing\ credit\ optional\ benefits|swing\ credit\ benefit\ as\ an\ extra|swing\ credit\ benefits\ as\ an\ extra|swing\ credit\ benefit\ as\ a\ bonus|swing\ credit\ benefits\ as\ a\ bonus|swing\ credit\ benefit\ where\ applicable|swing\ credit\ benefits\ where\ applicable|swing\ credit\ benefit\ subject\ to\ availability|swing\ credit\ benefits\ subject\ to\ availability|swing\ credit\ benefit\ terms\ apply|swing\ credit\ benefits\ terms\ apply|swing\ credit\ benefit\ at\ no\ extra\ cost|swing\ credit\ benefits\ at\ no\ extra\ cost|swing\ credit\ benefit\ free\ of\ charge|swing\ credit\ benefits\ free\ of\ charge|swing\ credit\ benefit\ at\ no\ charge|swing\ credit\ benefits\ at\ no\ charge|swing\ credit\ benefit\ as\ part\ of\ compensation|swing\ credit\ benefits\ as\ part\ of\ compensation|swing\ credit\ benefit\ available\ now|swing\ credit\ benefits\ available\ now|swing\ credit\ benefit\ to\ employees|swing\ credit\ benefits\ to\ employees|swing\ credit\ benefit\ offering|swing\ credit\ benefits\ offering|swing\ credit\ benefit\ as\ well|swing\ credit\ benefits\ as\ well|swing\ credit\ benefit\ daily|swing\ credit\ benefits\ daily|swing\ credit\ benefit\ at\ work|swing\ credit\ benefits\ at\ work|swing\ credit\ benefit\ on\ site|swing\ credit\ benefits\ on\ site|swing\ credit\ benefit\ program\ at\ work|swing\ credit\ benefit\ program\ on\ site|swing\ credit\ benefit—included|swing\ credit\ benefits—included|swing\ credit\ benefit\ \&\ program|swing\ credit\ benefits\ \&\ program|swing\ credit\ benefit\ \(no\ cost\)|swing\ credit\ benefits\ \(no\ cost\)|swing\ credit\ benefit\ for\ the\ season|swing\ credit\ benefits\ for\ the\ season|swing\ credit\ benefit\ annual|swing\ credit\ benefits\ annual|eligible\ for\ swing\ credit\ benefit|eligible\ for\ swing\ credit\ benefits|swing\ credit\ benefit\ eligible|swing\ credit\ benefits\ eligible|free\ swing\ credit\ benefit\ \(optional\)|free\ swing\ credit\ benefits\ \(optional\)|swing\ credit\ benefit\ \(perk\)|swing\ credit\ benefits\ \(perk\)|swing\ credit\ benefit\ \(yearly\)|swing\ credit\ benefits\ \(yearly\)|swing\ credit\ benefit\ \(seasonal\)|swing\ credit\ benefits\ \(seasonal\)|swing\ credit\ benefit\ \(unlimited\)|swing\ credit\ benefits\ \(unlimited\)|swing\ credit\ benefit\ \(for\ all\)|swing\ credit\ benefits\ \(for\ all\)|swing\ credit\ benefit\ \(season\)|swing\ credit\ benefits\ \(season\)|swing\ credit\ benefit\ for\ cousin|swing\ credit\ benefits\ for\ cousin|swing\ credit\ benefit\ for\ son|swing\ credit\ benefits\ for\ son|swing\ credit\ benefit\ for\ daughter|swing\ credit\ benefits\ for\ daughter|swing\ credit\ benefit\ for\ brother|swing\ credit\ benefits\ for\ brother|swing\ credit\ benefit\ for\ sister|swing\ credit\ benefits\ for\ sister|swing\ credit\ benefit\ for\ husband|swing\ credit\ benefits\ for\ husband|swing\ credit\ benefit\ for\ wife|swing\ credit\ benefits\ for\ wife|swing\ credit\ benefit\ for\ niece|swing\ credit\ benefits\ for\ niece|swing\ credit\ benefit\ for\ nephew|swing\ credit\ benefits\ for\ nephew|swing\ credit\ benefit\ for\ uncle|swing\ credit\ benefits\ for\ uncle|swing\ credit\ benefit\ for\ aunt|swing\ credit\ benefits\ for\ aunt|swing\ credit\ benefit\ for\ grandchild|swing\ credit\ benefits\ for\ grandchild|swing\ credit\ benefit\ for\ sibling|swing\ credit\ benefits\ for\ sibling|swing\ credit\ benefit\ for\ parent|swing\ credit\ benefits\ for\ parent|swing\ credit\ benefit\ for\ mother|swing\ credit\ benefits\ for\ mother|swing\ credit\ benefit\ for\ father|swing\ credit\ benefits\ for\ father|swing\ credit\ benefit\ for\ child|swing\ credit\ benefits\ for\ child|swing\ credit\ benefit\ for\ spouse|swing\ credit\ benefits\ for\ spouse|swing\ credit\ benefit\ for\ partner|swing\ credit\ benefits\ for\ partner|swing\ credit\ benefit\ for\ dependent|swing\ credit\ benefits\ for\ dependent|swing\ credit\ benefit\ for\ retiree|swing\ credit\ benefits\ for\ retiree|swing\ credit\ benefit\ for\ veteran|swing\ credit\ benefits\ for\ veteran|swing\ credit\ benefit\ for\ senior|swing\ credit\ benefits\ for\ senior|swing\ credit\ benefit\ for\ grandparent|swing\ credit\ benefits\ for\ grandparent|swing\ credit\ benefit\ for\ toddler|swing\ credit\ benefits\ for\ toddler|swing\ credit\ benefit\ for\ infant|swing\ credit\ benefits\ for\ infant|swing\ credit\ benefit\ for\ baby|swing\ credit\ benefits\ for\ baby|swing\ credit\ benefit\ for\ teen|swing\ credit\ benefits\ for\ teen|swing\ credit\ benefit\ for\ teenager|swing\ credit\ benefits\ for\ teenager|swing\ credit\ benefit\ for\ adult|swing\ credit\ benefits\ for\ adult|swing\ credit\ benefit\ for\ woman|swing\ credit\ benefits\ for\ woman|swing\ credit\ benefit\ for\ man|swing\ credit\ benefits\ for\ man|swing\ credit\ benefit\ for\ girl|swing\ credit\ benefits\ for\ girl|swing\ credit\ benefit\ for\ boy|swing\ credit\ benefits\ for\ boy|swing\ credit\ benefit\ for\ your\ family|swing\ credit\ benefits\ for\ your\ family|swing\ credit\ benefit\ for\ family|swing\ credit\ benefits\ for\ family|swing\ credit\ benefit\ for\ your\ friends|swing\ credit\ benefits\ for\ your\ friends|swing\ credit\ benefit\ program\ included|swing\ credit\ benefits\ program\ included|swing\ credit\ benefit\ package\ included|swing\ credit\ benefits\ package\ included|swing\ credit\ benefit\ plan\ included|swing\ credit\ benefits\ plan\ included|swing\ credit\ benefit\ for\ coworkers|swing\ credit\ benefits\ for\ coworkers|swing\ credit\ benefit\ for\ co\-workers|swing\ credit\ benefits\ for\ co\-workers|swing\ credit\ benefit\ for\ coworker|swing\ credit\ benefits\ for\ coworker|swing\ credit\ benefit\ tomorrow|swing\ credit\ benefits\ tomorrow|swing\ credit\ benefit\ forever|swing\ credit\ benefits\ forever|swing\ credit\ benefit\ plus|swing\ credit\ benefits\ plus|swing\ credit\ benefit\ tonight|swing\ credit\ benefits\ tonight|swing\ credit\ benefit\ always|swing\ credit\ benefits\ always|swing\ credit\ benefit\ gym|swing\ credit\ benefits\ gym|swing\ credit\ benefit\ \(gym\)|swing\ credit\ benefits\ \(gym\)|swing\ credit\ benefit\ for\ friend|swing\ credit\ benefits\ for\ friend|swing\ credit\ benefit\ for\ friends|swing\ credit\ benefits\ for\ friends|swing\ credit\ benefit\ for\ grandma|swing\ credit\ benefits\ for\ grandma|swing\ credit\ benefit\ for\ grandpa|swing\ credit\ benefits\ for\ grandpa|swing\ credit\ benefit\ for\ roommate|swing\ credit\ benefits\ for\ roommate|swing\ credit\ benefit\ for\ boyfriend|swing\ credit\ benefits\ for\ boyfriend|swing\ credit\ benefit\ for\ girlfriend|swing\ credit\ benefits\ for\ girlfriend|swing\ credit\ benefit\ of\ \$650|swing\ credit\ benefits\ of\ \$650|swing\ credit\ benefit\ worth\ \$650|swing\ credit\ benefits\ worth\ \$650|swing\ credit\ benefit\ up\ to\ \$650|swing\ credit\ benefits\ up\ to\ \$650|swing\ credit\ benefit\ \$650|swing\ credit\ benefits\ \$650|swing\ credit\ benefit\ of\ \$750|swing\ credit\ benefits\ of\ \$750|swing\ credit\ benefit\ worth\ \$750|swing\ credit\ benefits\ worth\ \$750|swing\ credit\ benefit\ up\ to\ \$750|swing\ credit\ benefits\ up\ to\ \$750|swing\ credit\ benefit\ \$750|swing\ credit\ benefits\ \$750|swing\ credit\ benefit\ of\ \$850|swing\ credit\ benefits\ of\ \$850|swing\ credit\ benefit\ worth\ \$850|swing\ credit\ benefits\ worth\ \$850|swing\ credit\ benefit\ up\ to\ \$850|swing\ credit\ benefits\ up\ to\ \$850|swing\ credit\ benefit\ \$850|swing\ credit\ benefits\ \$850|swing\ credit\ benefit\ \(pool\)|swing\ credit\ benefits\ \(pool\)|swing\ credit\ benefit\ \(court\)|swing\ credit\ benefits\ \(court\)|swing\ credit\ benefit\ \(field\)|swing\ credit\ benefits\ \(field\)|swing\ credit\ benefit\ \(track\)|swing\ credit\ benefits\ \(track\)|swing\ credit\ benefit\ \(rink\)|swing\ credit\ benefits\ \(rink\)|swing\ credit\ benefit\ \(studio\)|swing\ credit\ benefits\ \(studio\)|swing\ credit\ benefit"|swing\ credit\ benefits"|swing\ credit\ benefit'|swing\ credit\ benefits'|swing\ credit\ benefit\]|swing\ credit\ benefits\]|swing\ credit\ benefit\}|swing\ credit\ benefits\}|swing\ credit\ benefit”|swing\ credit\ benefits”|swing\ credit\ benefit’|swing\ credit\ benefits’|swing\ credit\ benefit»|swing\ credit\ benefits»|employer\ swing\ credit\ benefit|employer\ swing\ credit\ benefits|swing\ credit\ benefit\ paid|swing\ credit\ benefits\ paid|swing\ credit\ benefit\ quarterly|swing\ credit\ benefits\ quarterly|swing\ credit\ benefit\ 2x\ a\ month|swing\ credit\ benefits\ 2x\ a\ month|swing\ credit\ benefit\ 2x\ per\ month|swing\ credit\ benefits\ 2x\ per\ month|swing\ credit\ benefit\ 2x\ monthly|swing\ credit\ benefits\ 2x\ monthly|\-\ swing\ credit\ benefit|\-\ swing\ credit\ benefits|•\ swing\ credit\ benefit|•\ swing\ credit\ benefits|·\ swing\ credit\ benefit|·\ swing\ credit\ benefits|swing\ credit\ benefit\ —|swing\ credit\ benefits\ —|swing\ credit\ benefit\ •|swing\ credit\ benefits\ •|swing\ credit\ benefit\ \(sauna\)|swing\ credit\ benefits\ \(sauna\)|swing\ credit\ benefit\ \(spa\)|swing\ credit\ benefits\ \(spa\)|swing\ credit\ benefit\ sauna|swing\ credit\ benefits\ sauna|swing\ credit\ benefit\ spa|swing\ credit\ benefits\ spa|swing\ credit\ benefit\ for\ pets|swing\ credit\ benefits\ for\ pets|swing\ credit\ benefit\ for\ pet|swing\ credit\ benefits\ for\ pet|swing\ credit\ benefit\ plus\ perks|swing\ credit\ benefits\ plus\ perks|swing\ credit\ benefit\ plus\ benefits|swing\ credit\ benefits\ plus\ benefits|swing\ credit\ benefit\ plus\ extras|swing\ credit\ benefits\ plus\ extras|swing\ credit\ benefit\ plus\ rewards|swing\ credit\ benefits\ plus\ rewards|swing\ credit\ benefit\ plus\ bonuses|swing\ credit\ benefits\ plus\ bonuses|swing\ credit\ benefit\ of\ \$450|swing\ credit\ benefits\ of\ \$450|swing\ credit\ benefit\ worth\ \$450|swing\ credit\ benefits\ worth\ \$450|swing\ credit\ benefit\ up\ to\ \$450|swing\ credit\ benefits\ up\ to\ \$450|swing\ credit\ benefit\ \$450|swing\ credit\ benefits\ \$450|swing\ credit\ benefit\ of\ \$550|swing\ credit\ benefits\ of\ \$550|swing\ credit\ benefit\ worth\ \$550|swing\ credit\ benefits\ worth\ \$550|swing\ credit\ benefit\ up\ to\ \$550|swing\ credit\ benefits\ up\ to\ \$550|swing\ credit\ benefit\ \$550|swing\ credit\ benefits\ \$550|swing\ credit\ benefit\ of\ \$350|swing\ credit\ benefits\ of\ \$350|swing\ credit\ benefit\ worth\ \$350|swing\ credit\ benefits\ worth\ \$350|swing\ credit\ benefit\ up\ to\ \$350|swing\ credit\ benefits\ up\ to\ \$350|swing\ credit\ benefit\ \$350|swing\ credit\ benefits\ \$350|\$350\ swing\ credit\ benefit|\$350\ swing\ credit\ benefits|up\ to\ \$350\ swing\ credit\ benefit|up\ to\ \$350\ swing\ credit\ benefits|swing\ credit\ benefit\ of\ \$1050|swing\ credit\ benefits\ of\ \$1050|swing\ credit\ benefit\ worth\ \$1050|swing\ credit\ benefits\ worth\ \$1050|swing\ credit\ benefit\ up\ to\ \$1050|swing\ credit\ benefits\ up\ to\ \$1050|swing\ credit\ benefit\ \$1050|swing\ credit\ benefits\ \$1050|\$1050\ swing\ credit\ benefit|\$1050\ swing\ credit\ benefits|up\ to\ \$1050\ swing\ credit\ benefit|up\ to\ \$1050\ swing\ credit\ benefits|swing\ credit\ benefit\ for\ dogs|swing\ credit\ benefits\ for\ dogs|swing\ credit\ benefit\ for\ cats|swing\ credit\ benefits\ for\ cats|swing\ credit\ benefit\ for\ pet\ owners|swing\ credit\ benefits\ for\ pet\ owners|swing\ credit\ benefit\ \(dogs\)|swing\ credit\ benefits\ \(dogs\)|swing\ credit\ benefit\ \(cats\)|swing\ credit\ benefits\ \(cats\)|swing\ credit\ benefit\ 3x\ a\ month|swing\ credit\ benefits\ 3x\ a\ month|swing\ credit\ benefit\ 3x\ per\ month|swing\ credit\ benefits\ 3x\ per\ month|swing\ credit\ benefit\ 3x\ monthly|swing\ credit\ benefits\ 3x\ monthly|swing\ credit\ benefit\ twice\ per\ month|swing\ credit\ benefits\ twice\ per\ month|swing\ credit\ benefit\ once\ per\ month|swing\ credit\ benefits\ once\ per\ month|swing\ credit\ benefit\ for\ teams|swing\ credit\ benefits\ for\ teams|swing\ credit\ benefit\ for\ the\ teams|swing\ credit\ benefits\ for\ the\ teams|swing\ credit\ benefit\ payment|swing\ credit\ benefits\ payment|swing\ credit\ benefit\ payments|swing\ credit\ benefits\ payments|swing\ credit\ benefit\ contribution|swing\ credit\ benefits\ contribution|swing\ credit\ benefit\ contributions|swing\ credit\ benefits\ contributions|swing\ credit\ benefit\ program\ \$400|swing\ credit\ benefits\ program\ \$400|swing\ credit\ benefit\ package\ \$400|swing\ credit\ benefits\ package\ \$400|swing\ credit\ benefit\ plan\ \$400|swing\ credit\ benefits\ plan\ \$400|swing\ credit\ benefit\ program\ worth\ \$400|swing\ credit\ benefits\ program\ worth\ \$400|swing\ credit\ benefit\ package\ worth\ \$400|swing\ credit\ benefits\ package\ worth\ \$400|free\ swing\ credit\ benefit\ \$400|free\ swing\ credit\ benefits\ \$400|swing\ credit\ benefit\ for\ staff\?|swing\ credit\ benefits\ for\ staff\?|swing\ credit\ benefit\ for\ employees\?|swing\ credit\ benefits\ for\ employees\?|swing\ credit\ benefit\ for\ staff:|swing\ credit\ benefits\ for\ staff:|swing\ credit\ benefit\ for\ employees:|swing\ credit\ benefits\ for\ employees:|swing\ credit\ benefit\ for\ team\?|swing\ credit\ benefits\ for\ team\?|swing\ credit\ benefit\ for\ teams\?|swing\ credit\ benefits\ for\ teams\?|swing\ credit\ benefits\ for\ directors|swing\ credit\ benefits\ on\ joining|the\ swing\ credit\ benefits\ for\ employees|swing\ credit\ benefits\ package\ provided|swing\ credit\ benefits\ for\ gig\ workers|swing\ credit\ benefits\ worth\ \$200|swing\ credit\ benefits\ program\ on\ site|swing\ credit\ benefit\ \$250|swing\ credit\ benefit\ for\ ferrets|swing\ credit\ benefits\ for\ ferrets|swing\ credit\ benefit\ administration|swing\ credit\ benefits\ administration|swing\ credit\ benefit\ provided\ monthly|swing\ credit\ benefits\ provided\ monthly|swing\ credit\ benefits\ for\ nurses|swing\ credit\ benefits\ for\ drivers|swing\ credit\ benefit\ for\ all\ nurses|swing\ credit\ benefits\ for\ all\ nurses|swing\ credit\ benefit\ of\ \$12345|swing\ credit\ benefits\ of\ \$12345|swing\ credit\ benefit\ worth\ \$12345|swing\ credit\ benefits\ worth\ \$12345|swing\ credit\ benefit\ up\ to\ \$12345|swing\ credit\ benefits\ up\ to\ \$12345|swing\ credit\ benefit\ \$12345|swing\ credit\ benefits\ \$12345|\$12345\ swing\ credit\ benefit|\$12345\ swing\ credit\ benefits|up\ to\ \$12345\ swing\ credit\ benefit|up\ to\ \$12345\ swing\ credit\ benefits|a\ swing\-credit\-benefits|a\ swing\-credit\-benefit\ program|a\ swing\-credit\-benefits\ program|a\ swing\-credit\-benefit\ plan|a\ swing\-credit\-benefits\ plan|a\ swing\-credit\-benefit\ package|a\ swing\-credit\-benefits\ package|the\ swing\-credit\-benefit\ program|the\ swing\-credit\-benefits\ program|the\ swing\-credit\-benefit\ plan|the\ swing\-credit\-benefits\ plan|the\ swing\-credit\-benefit\ package|the\ swing\-credit\-benefits\ package|complimentary\ swing\ credit\ benefit\ for\ volunteers|complimentary\ swing\ credit\ benefits\ for\ volunteers|complimentary\ swing\ credit\ benefit\ for\ dependents|complimentary\ swing\ credit\ benefits\ for\ dependents|complimentary\ swing\ credit\ benefit\ for\ staff|complimentary\ swing\ credit\ benefits\ for\ staff|complimentary\ swing\ credit\ benefit\ for\ employees|complimentary\ swing\ credit\ benefits\ for\ employees|complimentary\ swing\-credit\-benefit|complimentary\ swing\-credit\-benefits|yearly\ swing\ credit\ benefit\ for\ volunteers|yearly\ swing\ credit\ benefits\ for\ volunteers|yearly\ swing\ credit\ benefit\ for\ dependents|yearly\ swing\ credit\ benefits\ for\ dependents|yearly\ swing\ credit\ benefit\ for\ staff|yearly\ swing\ credit\ benefits\ for\ staff|yearly\ swing\ credit\ benefit\ for\ employees|yearly\ swing\ credit\ benefits\ for\ employees|yearly\ swing\-credit\-benefit|yearly\ swing\-credit\-benefits|swing\ credit\ benefit\ for\ all\ volunteers|swing\ credit\ benefits\ for\ all\ volunteers|swing\ credit\ benefit\ for\ all\ dependents|swing\ credit\ benefits\ for\ all\ dependents|swing\ credit\ benefit\ program\ for\ volunteers|swing\ credit\ benefits\ program\ for\ volunteers|swing\ credit\ benefit\ program\ for\ dependents|swing\ credit\ benefits\ program\ for\ dependents|swing\ credit\ benefit\ plan\ for\ volunteers|swing\ credit\ benefits\ plan\ for\ volunteers|swing\ credit\ benefit\ plan\ for\ dependents|swing\ credit\ benefits\ plan\ for\ dependents|the\ swing\ credit\-benefit|free\ swing\-credit\-benefit|free\ swing\-credit\-benefits|monthly\ swing\-credit\-benefit|monthly\ swing\-credit\-benefits|our\ swing\-credit\-benefit|our\ swing\-credit\-benefits|your\ swing\-credit\-benefit|your\ swing\-credit\-benefits|with\ swing\-credit\-benefit|with\ swing\-credit\-benefits|includes\ swing\-credit\-benefit|includes\ swing\-credit\-benefits|includes\ a\ swing\-credit\-benefit|includes\ a\ swing\-credit\-benefits|includes\ the\ swing\-credit\-benefit|includes\ the\ swing\-credit\-benefits|with\ a\ swing\-credit\-benefit|with\ a\ swing\-credit\-benefits|with\ the\ swing\-credit\-benefit|with\ the\ swing\-credit\-benefits|free\ swing\ credit\-benefit|free\ swing\ credit\-benefits|monthly\ swing\ credit\-benefit|monthly\ swing\ credit\-benefits|our\ swing\ credit\-benefit|our\ swing\ credit\-benefits|swing\-credit\-benefit\ program|swing\-credit\-benefits\ program|free\ swing\-credit\-benefit\ program|monthly\ swing\-credit\-benefit\ program|swing\-credit\-benefit\ plan|swing\-credit\-benefits\ plan|free\ swing\-credit\-benefit\ plan|monthly\ swing\-credit\-benefit\ plan|swing\-credit\-benefit\ package|swing\-credit\-benefits\ package|free\ swing\-credit\-benefit\ package|monthly\ swing\-credit\-benefit\ package|\(swing\-credit\-benefit\)|\(swing\-credit\-benefits\)|\(swing\ credit\ benefits\)|\(swing\-credit\ benefit\)|\(swing\-credit\ benefits\)|swing\-credit\-benefit\.\.\.|swing\-credit\-benefits\.\.\.|excellent\ swing\ credit\ benefit|excellent\ swing\ credit\ benefits|excellent\ swing\-credit\-benefit|excellent\ swing\-credit\-benefits|generous\ swing\-credit\-benefit|generous\ swing\-credit\-benefits|a\ generous\ swing\ credit\ benefit|a\ generous\ swing\ credit\ benefits|a\ generous\ swing\-credit\-benefit|a\ generous\ swing\-credit\-benefits|the\ generous\ swing\ credit\ benefit|the\ generous\ swing\ credit\ benefits|the\ generous\ swing\-credit\-benefit|the\ generous\ swing\-credit\-benefits|great\ swing\-credit\-benefit|great\ swing\-credit\-benefits|fantastic\ swing\ credit\ benefit|fantastic\ swing\ credit\ benefits|fantastic\ swing\-credit\-benefit|fantastic\ swing\-credit\-benefits|amazing\ swing\-credit\-benefit|amazing\ swing\-credit\-benefits|superb\ swing\ credit\ benefit|superb\ swing\ credit\ benefits|superb\ swing\-credit\-benefit|superb\ swing\-credit\-benefits|outstanding\ swing\-credit\-benefit|outstanding\ swing\-credit\-benefits|incredible\ swing\ credit\ benefit|incredible\ swing\ credit\ benefits|incredible\ swing\-credit\-benefit|incredible\ swing\-credit\-benefits|swing\ credit\ benefit\ provided\ to\ staff|swing\ credit\ benefits\ provided\ to\ staff|swing\ credit\ benefit\ provided\ to\ employees|swing\ credit\ benefits\ provided\ to\ employees|swing\ credit\ benefit\ provided\ to\ all\ staff|swing\ credit\ benefits\ provided\ to\ all\ staff|swing\ credit\ benefit\ provided\ to\ all\ employees|swing\ credit\ benefits\ provided\ to\ all\ employees|swing\ credit\ benefit\ on\ offer|swing\ credit\ benefits\ on\ offer|swing\ credit\ benefit\ after\ 30\ days|swing\ credit\ benefits\ after\ 30\ days|swing\ credit\ benefit\ after\ 60\ days|swing\ credit\ benefits\ after\ 60\ days|swing\ credit\ benefit\ after\ 90\ days|swing\ credit\ benefits\ after\ 90\ days|swing\ credit\ benefit\ after\ 3\ months|swing\ credit\ benefits\ after\ 3\ months|swing\ credit\ benefit\ after\ six\ months|swing\ credit\ benefits\ after\ six\ months|swing\ credit\ benefits\ worth\ \$500|swing\ credit\ benefits\ worth\ \$100|swing\ credit\ benefit\ valued\ at\ \$500|swing\ credit\ benefits\ valued\ at\ \$500|swing\ credit\ benefit\ worth\ 500|swing\ credit\ benefits\ worth\ 500|swing\ credit\ benefit\ worth\ 500\ dollars|swing\ credit\ benefits\ worth\ 500\ dollars|a\ swing\ credit\ benefit\ on\ offer|the\ swing\ credit\ benefit\ on\ offer|swing﻿credit﻿benefit|swing﻿credit﻿benefits|swing\ credit﻿benefit|swing\ credit﻿benefits|swing﻿credit\ benefit|plus\ a\ swing\ credit\ benefit|plus\ a\ swing\ credit\ benefits|plus\ a\ swing\-credit\-benefit|plus\ a\ swing\-credit\-benefits|also\ a\ swing\ credit\ benefit|also\ a\ swing\ credit\ benefits|also\ a\ swing\-credit\-benefit|also\ a\ swing\-credit\-benefits|plus\ the\ swing\ credit\ benefit|plus\ the\ swing\ credit\ benefits|plus\ the\ swing\-credit\-benefit|plus\ the\ swing\-credit\-benefits|also\ the\ swing\ credit\ benefit|also\ the\ swing\ credit\ benefits|also\ the\ swing\-credit\-benefit|also\ the\ swing\-credit\-benefits|plus\ swing\-credit\-benefit|plus\ swing\-credit\-benefits|also\ swing\-credit\-benefit|also\ swing\-credit\-benefits|swing\ credit\ benefit\ worth\ up\ to\ \$500|swing\ credit\ benefits\ worth\ up\ to\ \$500|swing\ credit\ benefit\ worth\ up\ to\ \$100|swing\ credit\ benefits\ worth\ up\ to\ \$100|swing\ credit\ benefit\ worth\ up\ to\ \$250|swing\ credit\ benefits\ worth\ up\ to\ \$250|swing\ credit\ benefit\ worth\ up\ to\ \$1000|swing\ credit\ benefits\ worth\ up\ to\ \$1000|swing\ credit\ benefit\ worth\ up\ to\ 500\ dollars|swing\ credit\ benefits\ worth\ up\ to\ 500\ dollars|swing\ credit\ benefit\ on\ offer\ now|swing\ credit\ benefits\ on\ offer\ now|swing\ credit\ benefit\ after\ three\ months|swing\ credit\ benefits\ after\ three\ months|swing\ credit\ benefit\ after\ 6\ months|swing\ credit\ benefits\ after\ 6\ months|swing\ credit\ benefit\ after\ one\ year|swing\ credit\ benefits\ after\ one\ year|swing\ credit\ benefit\ after\ 1\ year|swing\ credit\ benefits\ after\ 1\ year|swing\ credit\ benefit\ after\ 12\ months|swing\ credit\ benefits\ after\ 12\ months|swing\ credit\ benefit\ from\ day\ 1|swing\ credit\ benefits\ from\ day\ 1|swing\ credit\ benefit\ starting\ day\ one|swing\ credit\ benefits\ starting\ day\ one|swing\ credit\ benefit\ after\ 90\ days\ of\ employment|swing\ credit\ benefits\ after\ 90\ days\ of\ employment|swing\ credit\ benefit\ provided\ to\ all\ team\ members|swing\ credit\ benefits\ provided\ to\ all\ team\ members|swing\ credit\ benefits\ for\ all\ team\ members|a\ swing\ credit\ benefit\ worth\ \$500|the\ swing\ credit\ benefit\ worth\ \$500|a\ swing\ credit\ benefits\ on\ offer|the\ swing\ credit\ benefits\ on\ offer|a\ swing\ credit\ benefit\ on\ offer\ now|the\ swing\ credit\ benefit\ on\ offer\ now|plus\ a\ swing\ credit\ benefit\ program|also\ a\ swing\ credit\ benefit\ program|swing\ credit\ benefit\ program\ on\ offer|swing\ credit\ benefits\ program\ on\ offer|swing\ credit\ benefit\ perk\ on\ offer|swing\ credit\ benefits\ perk\ on\ offer|swing\ credit\ benefit\ etc|swing\ credit\ benefits\ etc|swing\ credit\ benefit\ etc\.|swing\ credit\ benefits\ etc\.|swing\ credit\ benefit\ provided!|swing\ credit\ benefits\ provided!|swing\ credit\ benefit\ as\ standard|swing\ credit\ benefits\ as\ standard|swing\ credit\ benefit\ included\ now|swing\ credit\ benefits\ included\ now|swing\ credit\ benefit\ included\ daily|swing\ credit\ benefits\ included\ daily|swing\ credit\ benefit\ included\ weekly|swing\ credit\ benefits\ included\ weekly|swing\ credit\ benefit\ included\ monthly|swing\ credit\ benefits\ included\ monthly|swing\ credit\ benefit\ included\ today|swing\ credit\ benefits\ included\ today|swing\ credit\ benefit\ provided\ now|swing\ credit\ benefits\ provided\ now|swing\ credit\ benefit\ provided\ daily|swing\ credit\ benefits\ provided\ daily|swing\ credit\ benefit\ provided\ today|swing\ credit\ benefits\ provided\ today|a\ swing\ credit\ benefit!|a\ swing\ credit\ benefits!|the\ swing\ credit\ benefit!|a\ swing\ credit\ benefit\ included\ now|the\ swing\ credit\ benefit\ included\ now|a\ swing\ credit\ benefit\ etc|the\ swing\ credit\ benefit\ etc|swing\-credit\-benefit\ etc|swing\-credit\-benefits\ etc|swing\-credit\-benefit\ included\ now|swing\-credit\-benefits\ included\ now|swing\ credit\ benefit\ upon\ hire|swing\ credit\ benefits\ upon\ hire|swing\ credit\ benefit\ on\ hire|swing\ credit\ benefits\ on\ hire|swing\ credit\ benefit\ at\ hire|swing\ credit\ benefits\ at\ hire|swing\ credit\ benefit\ upon\ hiring|swing\ credit\ benefits\ upon\ hiring|swing\ credit\ benefit\ when\ hired|swing\ credit\ benefits\ when\ hired|swing\ credit\ benefit\ after\ hiring|swing\ credit\ benefits\ after\ hiring|swing\ credit\ benefit\ upon\ starting|swing\ credit\ benefits\ upon\ starting|swing\ credit\ benefit\ on\ starting|swing\ credit\ benefits\ on\ starting|swing\ credit\ benefit\ upon\ joining\ us|swing\ credit\ benefits\ upon\ joining\ us|swing\ credit\ benefit\ upon\ employment|swing\ credit\ benefits\ upon\ employment|swing\ credit\ benefit\ on\ employment|swing\ credit\ benefits\ on\ employment|swing\ credit\ benefit\ from\ hire|swing\ credit\ benefits\ from\ hire|swing\ credit\ benefit\ upon\ onboarding|swing\ credit\ benefits\ upon\ onboarding|swing\ credit\ benefit\ after\ onboarding|swing\ credit\ benefits\ after\ onboarding|swing\ credit\ benefit\ upon\ acceptance|swing\ credit\ benefits\ upon\ acceptance|swing\ credit\ benefit\ on\ acceptance|swing\ credit\ benefits\ on\ acceptance|a\ swing\ credit\ benefit\ upon\ hire|the\ swing\ credit\ benefit\ upon\ hire|swing\-credit\-benefit\ upon\ hire|swing\-credit\-benefits\ upon\ hire|swing\ credit\ benefit\ effective\ immediately|swing\ credit\ benefits\ effective\ immediately|swing\ credit\ benefit\ effective\ on\ hire|swing\ credit\ benefits\ effective\ on\ hire|swing\ credit\ benefit\ effective\ upon\ hire|swing\ credit\ benefits\ effective\ upon\ hire|swing\ credit\ benefit\ starting\ immediately|swing\ credit\ benefits\ starting\ immediately|swing\ credit\ benefit\ available\ immediately|swing\ credit\ benefits\ available\ immediately|swing\ credit\ benefit\ from\ the\ start|swing\ credit\ benefits\ from\ the\ start|swing\ credit\ benefit\ right\ away|swing\ credit\ benefits\ right\ away|swing\ credit\ benefit\ on\ day\ one|swing\ credit\ benefits\ on\ day\ one|swing\ credit\ benefit\ from\ your\ first\ day|swing\ credit\ benefits\ from\ your\ first\ day|swing\ credit\ benefit\ on\ your\ first\ day|swing\ credit\ benefits\ on\ your\ first\ day|swing\ credit\ benefit\ from\ your\ start\ date|swing\ credit\ benefits\ from\ your\ start\ date|swing\ credit\ benefit\ on\ your\ start\ date|swing\ credit\ benefits\ on\ your\ start\ date|swing\ credit\ benefit\ upon\ your\ start\ date|swing\ credit\ benefits\ upon\ your\ start\ date|swing\ credit\ benefit\ effective\ day\ one|swing\ credit\ benefits\ effective\ day\ one|swing\ credit\ benefit\ starting\ day\ 1|swing\ credit\ benefits\ starting\ day\ 1|swing\ credit\ benefit\ from\ the\ first\ day|swing\ credit\ benefits\ from\ the\ first\ day|a\ swing\ credit\ benefit\ effective\ immediately|the\ swing\ credit\ benefit\ effective\ immediately|swing\-credit\-benefit\ effective\ immediately|swing\-credit\-benefits\ effective\ immediately|swing\ credit\ benefit\ on\ request|swing\ credit\ benefits\ on\ request|swing\ credit\ benefit\ upon\ request|swing\ credit\ benefits\ upon\ request|swing\ credit\ benefit\ by\ request|swing\ credit\ benefits\ by\ request|swing\ credit\ benefit\ available\ on\ request|swing\ credit\ benefits\ available\ on\ request|swing\ credit\ benefit\ available\ upon\ request|swing\ credit\ benefits\ available\ upon\ request|swing\ credit\ benefit\ on\ demand|swing\ credit\ benefits\ on\ demand|swing\ credit\ benefit\ upon\ demand|swing\ credit\ benefits\ upon\ demand|swing\ credit\ benefit\ by\ demand|swing\ credit\ benefits\ by\ demand|swing\ credit\ benefit\ available\ on\ demand|swing\ credit\ benefits\ available\ on\ demand|swing\ credit\ benefit\ when\ requested|swing\ credit\ benefits\ when\ requested|swing\ credit\ benefit\ if\ requested|swing\ credit\ benefits\ if\ requested|swing\ credit\ benefit\ as\ requested|swing\ credit\ benefits\ as\ requested|swing\ credit\ benefit\ on\ application|swing\ credit\ benefits\ on\ application|swing\ credit\ benefit\ upon\ application|swing\ credit\ benefits\ upon\ application|swing\ credit\ benefit\ by\ application|swing\ credit\ benefits\ by\ application|swing\ credit\ benefit\ when\ you\ apply|swing\ credit\ benefits\ when\ you\ apply|a\ swing\ credit\ benefit\ on\ request|the\ swing\ credit\ benefit\ on\ request|swing\-credit\-benefit\ on\ request|swing\-credit\-benefits\ on\ request|swing\ credit\ benefit\ tax\-free|swing\ credit\ benefits\ tax\-free|swing\ credit\ benefit\ tax\ free|swing\ credit\ benefits\ tax\ free|swing\ credit\ benefit\ pre\-tax|swing\ credit\ benefits\ pre\-tax|swing\ credit\ benefit\ post\-tax|swing\ credit\ benefits\ post\-tax|swing\ credit\ benefit\ after\ tax|swing\ credit\ benefits\ after\ tax|swing\ credit\ benefit\ before\ tax|swing\ credit\ benefits\ before\ tax|swing\ credit\ benefit\ tax\ exempt|swing\ credit\ benefits\ tax\ exempt|swing\ credit\ benefit\ tax\-exempt|swing\ credit\ benefits\ tax\-exempt|swing\ credit\ benefit\ grossed\ up|swing\ credit\ benefits\ grossed\ up|swing\ credit\ benefit\ net\ of\ tax|swing\ credit\ benefits\ net\ of\ tax|swing\ credit\ benefit\ tax\ advantaged|swing\ credit\ benefits\ tax\ advantaged|swing\ credit\ benefit\ tax\-advantaged|swing\ credit\ benefits\ tax\-advantaged|swing\ credit\ benefit\ with\ tax\ relief|swing\ credit\ benefits\ with\ tax\ relief|swing\ credit\ benefit\ including\ tax\ relief|swing\ credit\ benefits\ including\ tax\ relief|swing\ credit\ benefit\ tax\ deductible|swing\ credit\ benefits\ tax\ deductible|swing\ credit\ benefit\ tax\-deductible|swing\ credit\ benefits\ tax\-deductible|a\ swing\ credit\ benefit\ tax\-free|the\ swing\ credit\ benefit\ tax\-free|swing\-credit\-benefit\ tax\-free|swing\-credit\-benefits\ tax\-free|swing\ credit\ benefit\ paid\ in\ cash|swing\ credit\ benefits\ paid\ in\ cash|swing\ credit\ benefit\ paid\ by\ card|swing\ credit\ benefits\ paid\ by\ card|swing\ credit\ benefit\ paid\ via\ payroll|swing\ credit\ benefits\ paid\ via\ payroll|swing\ credit\ benefit\ in\ cash|swing\ credit\ benefits\ in\ cash|swing\ credit\ benefit\ by\ cheque|swing\ credit\ benefits\ by\ cheque|swing\ credit\ benefit\ by\ check|swing\ credit\ benefits\ by\ check|swing\ credit\ benefit\ via\ bank\ transfer|swing\ credit\ benefits\ via\ bank\ transfer|swing\ credit\ benefit\ by\ bank\ transfer|swing\ credit\ benefits\ by\ bank\ transfer|swing\ credit\ benefit\ direct\ deposit|swing\ credit\ benefits\ direct\ deposit|swing\ credit\ benefit\ in\ advance|swing\ credit\ benefits\ in\ advance|swing\ credit\ benefit\ in\ arrears|swing\ credit\ benefits\ in\ arrears|swing\ credit\ benefit\ upfront|swing\ credit\ benefits\ upfront|swing\ credit\ benefit\ on\ payday|swing\ credit\ benefits\ on\ payday|swing\ credit\ benefit\ paid\ monthly|swing\ credit\ benefits\ paid\ monthly|swing\ credit\ benefit\ paid\ weekly|swing\ credit\ benefits\ paid\ weekly|swing\ credit\ benefit\ paid\ annually|swing\ credit\ benefits\ paid\ annually|a\ swing\ credit\ benefit\ paid\ in\ cash|the\ swing\ credit\ benefit\ paid\ in\ cash|swing\-credit\-benefit\ paid\ in\ cash|swing\-credit\-benefits\ paid\ in\ cash|swing\ credit\ benefit\ subject\ to\ approval|swing\ credit\ benefits\ subject\ to\ approval|swing\ credit\ benefit\ upon\ approval|swing\ credit\ benefits\ upon\ approval|swing\ credit\ benefit\ after\ approval|swing\ credit\ benefits\ after\ approval|swing\ credit\ benefit\ with\ manager\ approval|swing\ credit\ benefits\ with\ manager\ approval|swing\ credit\ benefit\ subject\ to\ eligibility|swing\ credit\ benefits\ subject\ to\ eligibility|swing\ credit\ benefit\ if\ eligible|swing\ credit\ benefits\ if\ eligible|swing\ credit\ benefit\ when\ eligible|swing\ credit\ benefits\ when\ eligible|swing\ credit\ benefit\ for\ eligible\ employees|swing\ credit\ benefits\ for\ eligible\ employees|swing\ credit\ benefit\ for\ eligible\ staff|swing\ credit\ benefits\ for\ eligible\ staff|swing\ credit\ benefit\ while\ supplies\ last|swing\ credit\ benefits\ while\ supplies\ last|swing\ credit\ benefit\ limited\ availability|swing\ credit\ benefits\ limited\ availability|swing\ credit\ benefit\ first\ come\ first\ served|swing\ credit\ benefits\ first\ come\ first\ served|swing\ credit\ benefit\ subject\ to\ change|swing\ credit\ benefits\ subject\ to\ change|swing\ credit\ benefit\ may\ change|swing\ credit\ benefits\ may\ change|swing\ credit\ benefit\ at\ company\ discretion|swing\ credit\ benefits\ at\ company\ discretion|swing\ credit\ benefit\ with\ approval|swing\ credit\ benefits\ with\ approval|a\ swing\ credit\ benefit\ subject\ to\ approval|the\ swing\ credit\ benefit\ subject\ to\ approval|swing\-credit\-benefit\ subject\ to\ approval|swing\-credit\-benefits\ subject\ to\ approval|swing\ credit\ benefit\ via\ payroll|swing\ credit\ benefits\ via\ payroll|swing\ credit\ benefit\ through\ payroll|swing\ credit\ benefits\ through\ payroll|swing\ credit\ benefit\ enrollment|swing\ credit\ benefits\ enrollment|swing\ credit\ benefit\ enrolment|swing\ credit\ benefits\ enrolment|swing\ credit\ benefit\ for\ households|swing\ credit\ benefits\ for\ households|swing\ credit\ benefit\ \(hybrid\)|swing\ credit\ benefits\ \(hybrid\)|swing\ credit\ benefits\ \(remote\)|swing\ credit\ benefit\ \(onsite\)|swing\ credit\ benefits\ \(onsite\)|swing\ credit\ benefit\ payroll\ deduction|swing\ credit\ benefits\ payroll\ deduction|competitive\ swing\ credit\ benefit|competitive\ swing\ credit\ benefits|a\ competitive\ swing\ credit\ benefit|the\ competitive\ swing\ credit\ benefit|swing\-credit\-benefit\ via\ payroll|swing\-credit\-benefits\ via\ payroll|swing\-credit\-benefit\ enrollment|swing\-credit\-benefits\ enrollment|competitive\ swing\-credit\-benefit|competitive\ swing\-credit\-benefits)[.!)]?$/.test(x));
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
