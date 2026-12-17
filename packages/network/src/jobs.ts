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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:morris\ credit\ benefit|morris\ credit\ benefit\ program|morris\ credit\ provided\ benefit|morris\ credit\ allowance\ benefit|morris\ credit\ stipend\ benefit|morris\ credit\ coverage\ benefit|morris\ credit\ perk\ benefit\ program|morris\ credit\ access\ benefit\ program|morris\ credit\ benefit\ provided|employee\ morris\ credit\ benefit|morris\ credit\ benefit\ program\ provided|morris\ credit\ benefits|morris\ credit\ benefit\ included|morris\ credit\ benefit\ package|includes\ morris\ credit\ benefit|free\ morris\ credit\ benefit|morris\ credit\ benefit\-program|morris\-credit\ benefit\-program|morris\ credit\ benefit\ plan|morris\ credit\ benefit\ offered|morris\ credit\ benefits\ program|morris\ credit\-benefit|morris\-credit\ benefit|morris\-credit\-benefit|morris\ credit\-benefit\ program|morris\ credit\ benefits\ package|employee\ morris\ credit\ benefits|morris\ credit\ benefits\ included|morris\-credit\ benefits|morris\ credit\ benefits\ plan|morris\ credit\ benefits\ offered|includes\ morris\ credit\ benefits|free\ morris\ credit\ benefits|a\ morris\ credit\ benefit|the\ morris\ credit\ benefit|\(morris\ credit\ benefit\)|morris\ credit\ benefit\?|morris\ credit\ benefit:|morris\ credit\ benefits\ program\ provided|morris–credit\ benefit|a\ morris\ credit\ benefits|the\ morris\ credit\ benefits|free\ morris\ credit\ benefits\ program|includes\ morris\ credit\ benefit\ program|free\ morris\ credit\ benefit\ program|morris\ credit\ benefit\ available|morris\ credit\ benefits\ available|employee\ morris\ credit\ benefits\ program|our\ morris\ credit\ benefit|with\ morris\ credit\ benefit|morris\ credit–benefit|morris\ credit\ benefit\ for\ employees|morris\ credit\ benefits\ for\ employees|morris\ credit\ benefit\ for\ all\ employees|morris\ credit\ benefits\ for\ all\ employees|morris\ credit\ benefit\ for\ staff|morris\ credit\ benefits\ for\ staff|morris\ credit\ benefit\ for\ all\ staff|morris\ credit\ benefits\ for\ all\ staff|morris—credit\ benefit|morris\ credit—benefit|morris—credit\ benefits|morris\ credit—benefits|morris–credit\ benefits|morris\ credit–benefits|morris\ credit\-benefits|morris\-credit\-benefits|morris\ credit\-benefits\ program|morris\-credit\ benefits\ program|morris\-credit\ benefit\ program|morris\-credit\ benefit\ plan|morris\-credit\ benefits\ plan|morris\ credit\ benefit\ programs|morris\ credit\ benefits\ programs|morris\ credit\ benefits\-program|morris–credit\ benefit\ program|morris—credit\ benefit\ program|a\ morris\ credit\ benefit\ program|the\ morris\ credit\ benefit\ program|a\ morris\ credit\ benefits\ program|morris–credit–benefit|morris–credit–benefits|morris—credit—benefit|morris\ credit\ benefit\ for\ team|morris\ credit\ benefits\ for\ team|morris\ credit\ benefit\ for\ the\ team|morris\ credit\ benefits\ for\ the\ team|including\ morris\ credit\ benefit|including\ morris\ credit\ benefits|includes\ a\ morris\ credit\ benefit|includes\ the\ morris\ credit\ benefit|including\ a\ morris\ credit\ benefit|including\ the\ morris\ credit\ benefit|your\ morris\ credit\ benefit|morris\ credit\ benefit\ packages|morris\ credit\ benefit\ plans|morris\ credit\ benefits\ packages|morris\ credit\ benefits\ plans|morris\ credit\ benefit\ for\ everyone|morris\ credit\ benefits\ for\ everyone|morris\ credit\ benefit\ for\ members|morris\ credit\ benefit\ for\ workers|morris—credit—benefits|morris\ credit\ benefit\ for\ team\ members|morris\ credit\ benefits\ for\ team\ members|morris\ credit\ benefit\ for\ colleagues|morris\ credit\ benefits\ for\ colleagues|morris\ credit\ benefit\ for\ teammates|morris\ credit\ benefits\ for\ teammates|morris\ credit\ benefits\ for\ workers|morris\ credit\ benefit\ for\ all\ workers|morris\ credit\ benefit\ for\ personnel|morris\ credit\ benefits\ for\ personnel|morris\ credit\ benefits\ for\ all\ workers|morris\ credit\ benefit\ for\ all\ colleagues|morris\ credit\ benefit\ for\ all\ teammates|morris\ credit\ benefits\ for\ all\ teammates|morris\ credit\ benefit\ for\ all\ personnel|morris\ credit\ benefits\ for\ all\ personnel|morris\ credit\ benefits\ for\ all\ members|morris\ credit\ benefit\ for\ all\ members|morris\ credit\ benefit\ program\ for\ employees|morris\ credit\ benefits\ program\ for\ employees|morris\ credit\ benefit\ plan\ for\ staff|morris\ credit\ benefits\ plan\ for\ staff|morris\ credit\ benefit\ program\ for\ staff|morris\ credit\ benefit\ plan\ for\ employees|morris\ credit\ benefits\ program\ for\ staff|morris\ credit\ benefits\ plan\ for\ employees|morris\ credit\ benefit\ for\ our\ staff|morris\ credit\ benefits\ for\ our\ staff|morris\ credit\ benefit\ for\ our\ team|morris\ credit\ benefits\ for\ our\ team|morris\ credit\ benefit\ for\ our\ employees|employee\ morris\ credit\ benefit\ program|employee\ morris\ credit\ benefit\ plan|employees\ morris\ credit\ benefit\ program|staff\ morris\ credit\ benefit\ program|monthly\ morris\ credit\ benefit|monthly\ morris\ credit\ benefits|monthly\ morris\ credit\ benefit\ program|monthly\ morris\ credit\ benefits\ program|monthly\ morris\ credit\ benefit\ plan|monthly\ morris\ credit\ benefits\ plan|free\ morris\ credit\ benefit\ plan|free\ morris\ credit\ benefits\ plan|morris\ credit\ benefit\ plan\ provided|morris\ credit\ benefits\ plan\ provided|morris\ credit\ benefit\ package\ provided|our\ morris\ credit\ benefits|morris\-credit\ benefit\ for\ staff|morris\-credit\ benefits\ for\ staff|morris\-credit\ benefit\ for\ employees|morris\-credit\ benefit\ for\ team|morris\-credit\ benefit\ for\ all\ employees|morris\-credit\ benefit\ for\ all\ staff|morris\ credit\ benefit\ for\ contractors|morris\ credit\ benefits\ for\ contractors|morris\ credit\ benefit\ scheme|morris\ credit\ benefits\ scheme|a\ morris\-credit\-benefit|a\ morris\-credit\ benefit|a\ morris\ credit\-benefit|the\ morris\-credit\-benefit|the\ morris\-credit\ benefits|the\ morris\ credit\-benefits|the\ morris\-credit\-benefits|morris\-credit\ benefits\ programs|morris\-credit\-benefits\ programs|morris\ credit\-benefits\ programs|annual\ morris\ credit\ benefit|annual\ morris\ credit\ benefits|annual\ morris\ credit\ benefit\ program|annual\ morris\ credit\ benefit\ plan|morris\ credit\ benefit\ for\ interns|morris\ credit\ benefits\ for\ interns|morris\ credit\ benefit\ program\ for\ interns|generous\ morris\ credit\ benefit|generous\ morris\ credit\ benefits|morris\ credit\ benefit\ for\ you|morris\ credit\ benefits\ for\ you|with\ a\ morris\ credit\ benefit|with\ a\ morris\ credit\ benefits|morris\ credit\ benefit\ program\ for\ team|morris\ credit\ benefits\ program\ for\ team|morris\ credit\ benefit\ plan\ for\ team|morris\ credit\ benefits\ plan\ for\ team|morris\ credit\ benefit\ program\ for\ the\ team|morris\ credit\ benefit\ plan\ for\ the\ team|morris\ credit\ benefit\ program\ for\ our\ team|morris\ credit\ benefit\ plan\ for\ our\ team|morris\ credit\ benefit\ package\ for\ team|morris\ credit\ benefits\ package\ for\ team|morris\ credit\ benefit\ programs\ for\ team|morris\ credit\ benefit\ plans\ for\ team|morris\ credit\ benefit\ for\ new\ hires|morris\ credit\ benefits\ for\ new\ hires|morris\ credit\ benefit\ program\ for\ new\ hires|quarterly\ morris\ credit\ benefit|quarterly\ morris\ credit\ benefits|quarterly\ morris\ credit\ benefit\ program|quarterly\ morris\ credit\ benefit\ plan|morris\ credits\ benefit|morris\ credits\ benefits|morris\ credit\ benefit\ monthly|morris\ credit\ benefits\ monthly|wellness\ morris\ credit\ benefit|morris\ credit\ benefit\.\.\.|morris\ credit\ benefit\ program\ for\ all\ employees|morris\ credit\ benefit\ plan\ for\ all\ staff|morris\ credit\ benefit\ package\ for\ employees|morris\ credit\ benefit\ program\ for\ contractors|morris\ credit\ benefit\ scheme\ for\ employees|morris\ credit\ benefit\ for\ all\ team\ members|morris\ credit\ benefit\ available\ for\ employees|morris\ credit\ benefit\ included\ for\ staff|morris\ credit\ benefit\ stipend|morris\ credit\ benefit\ of\ \$100|morris\ credit\ benefits\ program\ for\ all\ employees|morris\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ morris\ credit\ benefit|free\ monthly\ morris\ credit\ benefits|monthly\ free\ morris\ credit\ benefit|free\ weekly\ morris\ credit\ benefit|free\ annual\ morris\ credit\ benefit|free\ quarterly\ morris\ credit\ benefit|weekly\ morris\ credit\ benefit|weekly\ morris\ credit\ benefits|daily\ morris\ credit\ benefit|daily\ morris\ credit\ benefits|generous\ morris\ credit\ benefit\ program|generous\ morris\ credit\ benefits\ program|generous\ morris\ credit\ benefit\ plan|generous\ morris\ credit\ benefit\ package|monthly\ morris\ credit\ benefit\ package|monthly\ morris\ credit\ benefits\ package|annual\ morris\ credit\ benefit\ package|quarterly\ morris\ credit\ benefit\ package|weekly\ morris\ credit\ benefit\ package|monthly\ morris\ credit\ stipend\ benefit|morris\ credit\ benefit\ entitlement|morris\ credit\ benefits\ entitlement|morris\ credit\ benefit\ offer|morris\ credit\ benefits\ offer|morris\ credit\ benefit\ perk|morris\ credit\ benefits\ perk|morris\ credit\ benefit\ available\ for\ staff|morris\ credit\ benefit\ \(included\)|morris\ credit\ benefits\ \(included\)|free\ morris\ credit\ benefit\ for\ staff|free\ morris\ credit\ benefits\ for\ staff|free\ morris\ credit\ benefit\ for\ employees|free\ morris\ credit\ benefits\ for\ employees|free\ morris\ credit\ benefit\ for\ team|free\ morris\ credit\ benefit\ for\ all\ staff|free\ morris\ credit\ benefit\ for\ our\ staff|free\ morris\ credit\ benefit\ for\ our\ team|our\ morris\ credit\ benefit\ program|our\ morris\ credit\ benefits\ program|our\ morris\ credit\ benefit\ plan|our\ morris\ credit\ benefits\ plan|our\ morris\ credit\ benefit\ package|our\ morris\ credit\ benefits\ package|your\ morris\ credit\ benefit\ program|your\ morris\ credit\ benefit\ plan|morris\ credit\ benefit\ for\ remote\ staff|morris\ credit\ benefits\ for\ remote\ staff|morris\ credit\ benefit\ for\ remote\ employees|morris\ credit\ benefits\ for\ remote\ employees|morris\ credit\ benefit\ for\ remote\ team|morris\ credit\ benefit\ for\ remote\ workers|morris\ credit\ benefit\ for\ remote\ team\ members|remote\ morris\ credit\ benefit|remote\ morris\ credit\ benefits|remote\ morris\ credit\ benefit\ program|morris\ credit\ benefit\ for\ hybrid\ staff|morris\ credit\ benefit\ for\ hybrid\ employees|hybrid\ morris\ credit\ benefit|morris\ credit\ benefit\ for\ on\-site\ staff|staff\ morris\ credit\ benefit|staff\ morris\ credit\ benefits|morris\ credit\ benefit\ schemes|morris\ credit\ benefits\ schemes|morris\ credit\ benefit\ of\ \$50|morris\ credit\ benefits\ of\ \$50|morris\ credit\ benefit\ of\ \$25|morris\ credit\ benefit\ of\ \$200|monthly\ free\ morris\ credit\ benefits|free\ monthly\ morris\ credit\ benefit\ program|with\ morris\ credit\ benefits|with\ the\ morris\ credit\ benefit|with\ the\ morris\ credit\ benefits|our\ morris\ credit\ benefit\ for\ staff|our\ morris\ credit\ benefits\ for\ staff|our\ morris\ credit\ benefit\ for\ employees|our\ morris\ credit\ benefit\ for\ team|your\ morris\ credit\ benefit\ for\ staff|morris\ credit\ benefits\ provided|morris\ credit\ benefit\ provided\ for\ staff|weekly\ morris\ credit\ benefit\ program|weekly\ morris\ credit\ benefits\ program|weekly\ morris\ credit\ benefit\ plan|daily\ morris\ credit\ benefit\ program|morris\ credit\ benefit\ for\ part\-timers|morris\ credit\ benefits\ for\ part\-timers|morris\ credit\ benefit\ for\ part\-time\ staff|morris\ credit\ benefit\ for\ full\-time\ staff|complimentary\ morris\ credit\ benefit|complimentary\ morris\ credit\ benefits|morris\ credit\ benefit\ for\ vendors|morris\ credit\ benefits\ for\ vendors|morris\ credit\ benefit\ onsite|morris\ credit\ benefits\ onsite|morris\ credit\ benefit\ on\-site|morris\ credit\ benefit\ for\ seasonal\ staff|morris\ credit\ benefits\ for\ seasonal\ staff|morris\ credit\ benefit\ for\ temporary\ staff|morris\ credit\ benefits\ for\ temporary\ staff|morris\ credit\ benefit\ for\ contract\ staff|morris\ credit\ benefits\ for\ contract\ staff|morris\ credit\ benefits\ for\ on\-site\ staff|morris\ credit\ benefits\ for\ on\-site\ employees|morris\ credit\ benefits\ for\ hybrid\ staff|morris\ credit\ benefits\ for\ hybrid\ employees|morris\ credit\ benefit\ for\ hybrid\ team|morris\ credit\ benefits\ for\ hybrid\ team|morris\ credit\ benefits\ for\ remote\ workers|morris\ credit\ benefit\ for\ on\-site\ team|morris\ credit\ benefits\ for\ on\-site\ team|morris\ credit\ benefit\ for\ on\-site\ workers|morris\ credit\ benefits\ for\ on\-site\ workers|morris\ credit\ benefit\ included\ for\ everyone|morris\ credit\ benefits\ included\ for\ everyone|morris\ credit\ benefit\ \(free\)|morris\ credit\ benefits\ \(free\)|morris\ credit\ benefit\ for\ seasonal\ employees|morris\ credit\ benefit\ for\ temporary\ employees|seasonal\ morris\ credit\ benefit|temporary\ morris\ credit\ benefit|morris\ credit\ benefit\ for\ seasonal\ workers|morris\ credit\ benefits\ for\ seasonal\ workers|morris\ credit\ benefit\ for\ contract\ workers|morris\ credit\ benefits\ for\ contract\ workers|morris\ credit\ benefit\ for\ hybrid\ workers|morris\ credit\ benefits\ for\ hybrid\ workers|morris\ credit\ benefit\ options|morris\ credit\ benefits\ options|morris\ credit\ benefit\ option|morris\ credit\ benefit\ for\ volunteers|morris\ credit\ benefits\ for\ volunteers|morris\ credit\ benefits\?|morris\ credit\ benefits:|morris\ credit\ benefits\.|morris\ credit\ benefits!|morris\ credit\ benefits\)|morris\ credit\ benefit\ included\ for\ all|employees\ morris\ credit\ benefit|employees\ morris\ credit\ benefits|a\ morris\ credit\ benefit\ for\ employees|a\ morris\ credit\ benefit\ for\ staff|the\ morris\ credit\ benefit\ for\ employees|the\ morris\ credit\ benefit\ for\ staff|morris\ credit\ benefit\ for\ the\ whole\ team|morris\ credit\ benefits\ for\ the\ whole\ team|morris\ credit\ benefit\ for\ everybody|morris\ credit\ benefits\ for\ everybody|paid\ morris\ credit\ benefit|paid\ morris\ credit\ benefits|morris\ credit\ benefit\ reimbursement|morris\ credit\ benefits\ reimbursement|morris\ credit\ benefit\ for\ new\ staff|morris\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ morris\ credit\ benefit|includes\ generous\ morris\ credit\ benefit|morris\ credit\ benefit\ for\ new\ employees|morris\ credit\ benefits\ for\ new\ employees|morris\ credit\ benefit\ for\ all|morris\ credit\ benefits\ for\ all|morris\ credit\ benefit\ for\ the\ staff|morris\ credit\ benefits\ for\ the\ staff|morris\ credit\ benefit\ for\ the\ employees|morris\ credit\ benefits\ for\ the\ employees|morris\ credit\ benefit\ for\ people|morris\ credit\ benefits\ for\ people|morris\ credit\ benefit\ for\ the\ office|morris\ credit\ benefits\ for\ the\ office|offers\ morris\ credit\ benefit|offers\ morris\ credit\ benefits|morris\ credit\ benefit\ at\ no\ cost|morris\ credit\ benefits\ at\ no\ cost|morris\ credit\ benefit\ annually|morris\ credit\ benefits\ annually|morris\ credit\ benefit\ yearly|morris\ credit\ benefits\ yearly|morris\ credit\ benefit\ for\ staff\ members|morris\ credit\ benefits\ for\ staff\ members|morris\ credit\ benefit\ of\ \$75|morris\ credit\ benefit\ of\ \$150|morris\ credit\ benefit\ of\ \$1000|yearly\ morris\ credit\ benefit|yearly\ morris\ credit\ benefits|we\ offer\ a\ morris\ credit\ benefit|we\ offer\ morris\ credit\ benefit|morris\ credit\ benefit\ applies|morris\ credit\ benefits\ apply|morris\ credit\ benefit\ eligibility|morris\ credit\ benefits\ eligibility|morris\ credit\ benefit\ for\ freelancers|morris\ credit\ benefits\ for\ freelancers|morris\ credit\ benefit\ for\ gig\ workers|morris\ credit\ benefit\ for\ shift\ workers|morris\ credit\ benefit\ for\ night\ staff|morris\ credit\ benefit\ for\ weekend\ staff|morris\ credit\ benefit\ for\ hourly\ staff|morris\ credit\ benefit\ for\ managers|morris\ credit\ benefit\ for\ directors|morris\ credit\ benefit\ for\ drivers|morris\ credit\ benefit\ for\ nurses|morris\ credit\ benefit\ for\ trainees|morris\ credit\ benefit\ for\ part\-time\ workers|morris\ credit\ benefits\ for\ part\-time\ workers|morris\ credit\ benefit\ for\ full\-time\ workers|morris\ credit\ benefits\ for\ full\-time\ workers|morris\ credit\ benefit\ for\ our\ contractors|morris\ credit\ benefits\ for\ our\ contractors|morris\ credit\ benefit\ of\ \$250|morris\ credit\ benefit\ of\ \$300|morris\ credit\ benefit\ worth\ \$100|morris\ credit\ benefit\ worth\ \$500|morris\ credit\ benefit\ up\ to\ \$100|morris\ credit\ benefits\ up\ to\ \$100|morris\ credit\ benefit\ \(monthly\)|morris\ credit\ benefits\ \(monthly\)|morris\ credit\ benefit\ \(remote\)|morris\ credit\ benefit\ \(for\ employees\)|morris\ credit\ benefit\ subsidy|morris\ credit\ benefit\ discount|morris\ credit\ benefit\ voucher|subsidized\ morris\ credit\ benefit|subsidized\ morris\ credit\ benefits|company\ morris\ credit\ benefit|company\ morris\ credit\ benefits|morris\ credit\ benefit\ –\ program|morris\ credit\ benefit\ –\ included|morris\ credit\ benefit!!|morris\ credit\ benefits!!|morris\ credit\ benefit!\?|morris\ credit\ benefit\ for\ students|morris\ credit\ benefits\ for\ students|morris\ credit\ benefit\ for\ learners|morris\ credit\ benefits\ for\ learners|morris\ credit\ benefit\ for\ pupils|morris\ credit\ benefit\ for\ teachers|morris\ credit\ benefit\ for\ parents|morris\ credit\ benefit\ for\ graduates|morris\ credit\ benefit\ for\ alumni|morris\ credit\ benefit\ for\ a\ student|student\ morris\ credit\ benefit|student\ morris\ credit\ benefits|morris\ credit\ benefit\ credit|morris\ credit\ benefits\ credit|morris\ credit\ benefit\ credits|morris\ credit\ benefit\ worth\ \$250|morris\ credit\ benefits\ worth\ \$250|morris\ credit\ benefit\ worth\ \$50|morris\ credit\ benefit\ worth\ \$200|morris\ credit\ benefit\ worth\ \$75|morris\ credit\ benefit\ worth\ \$150|morris\ credit\ benefit\ of\ \$500|morris\ credit\ benefits\ of\ \$500|morris\ credit\ benefit\ up\ to\ \$250|morris\ credit\ benefits\ up\ to\ \$250|morris\ credit\ benefit\ allowance|morris\ credit\ benefits\ allowance|morris\ credit\ benefit\ cashback|morris\ credit\ benefit\ rebate|morris\ credit\ benefit\ refund|morris\ credit\ benefit\-programs|morris\ credit\ benefits\-programs|morris\ credit\ benefit\-plans|morris\ credit\ benefit\-packages|morris\ credit\ benefit–program|morris\ credit\ benefit–programs|morris\ credit\ benefit–plan|morris\ credit\ benefit–plans|morris\ credit\ benefit–package|morris\ credit\ benefit–packages|morris\ credit\ benefits–program|morris\ credit\ benefits–programs|morris\ credit\ benefit—program|morris\ credit\ benefit—programs|morris\ credit\ benefit—plan|morris\ credit\ benefit—package|morris\ credit\ benefit\ \(staff\)|morris\ credit\ benefits\ \(staff\)|morris\ credit\ benefit\ \(employees\)|morris\ credit\ benefit\ \(team\)|morris\ credit\ benefit\ \(all\ staff\)|morris\ credit\ benefit\ \(everyone\)|morris\ credit\ benefit\ \(for\ staff\)|no\ morris\ credit\ benefit|no\ morris\ credit\ benefits|morris\ credit\ benefit\ policy|morris\ credit\ benefits\ policy|morris\ credit\ benefit\ policies|morris\ credit\ benefits–plan|morris\ credit\ benefits–plans|morris\ credit\ benefits–package|morris\ credit\ benefits–packages|morris\ credit\ benefits—program|morris\ credit\ benefits—programs|morris\ credit\ benefits—plan|morris\ credit\ benefits—plans|morris\ credit\ benefits—package|morris\ credit\ benefits—packages|morris\ credit\ benefit—plans|morris\ credit\ benefit—packages|morris\ credit\ benefit\-perk|morris\ credit\ benefit\-perks|morris\ credit\ benefits\-perk|morris\ credit\ benefit\-scheme|morris\ credit\ benefit\-schemes|morris\ credit\ benefit\-option|morris\ credit\ benefit\-options|morris\ credit\ benefit\-policy|morris\ credit\ benefit\-policies|morris\ credit\ benefit\-entitlement|morris\ credit\ benefit\-reimbursement|morris\ credit\ benefit\-stipend|morris\ credit\ benefit\-allowance|a\ morris\ credit\ benefit\ plan|a\ morris\ credit\ benefit\ plans|a\ morris\ credit\ benefit\ package|a\ morris\ credit\ benefit\ packages|a\ morris\ credit\ benefits\ plan|a\ morris\ credit\ benefits\ package|a\ morris\ credit\ benefit\ perk|a\ morris\ credit\ benefit\ scheme|a\ morris\ credit\ benefit\ policy|the\ morris\ credit\ benefit\ plan|the\ morris\ credit\ benefit\ package|the\ morris\ credit\ benefits\ plan|the\ morris\ credit\ benefits\ package|the\ morris\ credit\ benefit\ perk|the\ morris\ credit\ benefit\ scheme|morris\ credit\ benefit\ today|morris\ credit\ benefits\ today|morris\ credit\ benefit\ now|morris\ credit\ benefits\ now|morris\ credit\ benefit\ plan\ today|morris\ credit\ benefit\ program\ today|morris\ credit\ benefit\ of\ \$400|morris\ credit\ benefits\ of\ \$400|morris\ credit\ benefit\ worth\ \$400|morris\ credit\ benefits\ worth\ \$400|morris\ credit\ benefit\ up\ to\ \$400|morris\ credit\ benefits\ up\ to\ \$400|morris\ credit\ benefit\ of\ \$600|morris\ credit\ benefits\ of\ \$600|morris\ credit\ benefit\ worth\ \$600|morris\ credit\ benefits\ worth\ \$600|morris\ credit\ benefit\ up\ to\ \$600|morris\ credit\ benefits\ up\ to\ \$600|morris\ credit\ benefit\ of\ \$800|morris\ credit\ benefits\ of\ \$800|morris\ credit\ benefit\ worth\ \$800|morris\ credit\ benefits\ worth\ \$800|morris\ credit\ benefit\ up\ to\ \$800|morris\ credit\ benefits\ up\ to\ \$800|morris\ credit\ benefit\ for\ dads|morris\ credit\ benefits\ for\ dads|morris\ credit\ benefit\ for\ fathers|morris\ credit\ benefits\ for\ fathers|morris\ credit\ benefits\ for\ parents|morris\ credit\ benefit\ for\ crew|morris\ credit\ benefits\ for\ crew|morris\ credit\ benefit\ for\ aides|morris\ credit\ benefits\ for\ aides|morris\ credit\ benefit\ for\ temps|morris\ credit\ benefits\ for\ temps|morris\ credit\ benefit\ for\ helpers|morris\ credit\ benefits\ for\ helpers|morris\ credit\ benefit\ for\ apprentices|morris\ credit\ benefits\ for\ apprentices|morris\ credit\ benefit\ for\ applicants|morris\ credit\ benefits\ for\ applicants|morris\ credit\ benefit\ for\ candidates|morris\ credit\ benefits\ for\ candidates|morris\ credit\ benefit\ for\ executives|morris\ credit\ benefits\ for\ executives|morris\ credit\ benefit\ bonus|morris\ credit\ benefits\ bonus|morris\ credit\ benefit\ grant|morris\ credit\ benefits\ grant|morris\ credit\ benefit\ points|morris\ credit\ benefits\ points|morris\ credit\ benefit\ reward|morris\ credit\ benefits\ reward|morris\ credit\ benefit\ coverage|morris\ credit\ benefits\ coverage|morris\ credit\ benefit\ fund|morris\ credit\ benefits\ fund|morris\ credit\ benefit\ support|morris\ credit\ benefits\ support|additional\ morris\ credit\ benefit|additional\ morris\ credit\ benefits|extra\ morris\ credit\ benefit|extra\ morris\ credit\ benefits|morris\ credit\ benefit\ \$400|morris\ credit\ benefits\ \$400|morris\ credit\ benefit\ \$600|morris\ credit\ benefits\ \$600|morris\ credit\ benefit\ \$800|morris\ credit\ benefits\ \$800|morris\ credit\ benefit\ \$900|morris\ credit\ benefits\ \$900|morris\ credit\ benefit\ of\ \$900|morris\ credit\ benefits\ of\ \$900|morris\ credit\ benefit\ worth\ \$900|morris\ credit\ benefits\ worth\ \$900|morris\ credit\ benefit\ up\ to\ \$900|morris\ credit\ benefits\ up\ to\ \$900|morris\ credit\ benefit\ for\ moms|morris\ credit\ benefits\ for\ moms|morris\ credit\ benefit\ for\ mothers|morris\ credit\ benefits\ for\ mothers|morris\ credit\ benefit\ for\ kids|morris\ credit\ benefits\ for\ kids|morris\ credit\ benefit\ for\ children|morris\ credit\ benefits\ for\ children|morris\ credit\ benefit\ for\ seniors|morris\ credit\ benefits\ for\ seniors|morris\ credit\ benefit\ for\ retirees|morris\ credit\ benefits\ for\ retirees|morris\ credit\ benefit\ for\ veterans|morris\ credit\ benefits\ for\ veterans|morris\ credit\ benefit\ for\ spouses|morris\ credit\ benefits\ for\ spouses|morris\ credit\ benefit\ for\ partners|morris\ credit\ benefits\ for\ partners|morris\ credit\ benefit\ for\ families|morris\ credit\ benefits\ for\ families|morris\ credit\ benefit\ for\ dependents|morris\ credit\ benefits\ for\ dependents|morris\ credit\ benefit\ card|morris\ credit\ benefits\ card|morris\ credit\ benefit\ pass|morris\ credit\ benefits\ pass|morris\ credit\ benefit\ access|morris\ credit\ benefits\ access|morris\ credit\ benefit\ entry|morris\ credit\ benefits\ entry|morris\ credit\ benefit\ \$1000|morris\ credit\ benefits\ \$1000|morris\ credit\ benefit\ worth\ \$1000|morris\ credit\ benefits\ worth\ \$1000|morris\ credit\ benefit\ up\ to\ \$1000|morris\ credit\ benefits\ up\ to\ \$1000|morris\ credit\ benefit\ \$125|morris\ credit\ benefits\ \$125|morris\ credit\ benefit\ \$175|morris\ credit\ benefits\ \$175|morris\ credit\ benefit\ for\ grandparents|morris\ credit\ benefits\ for\ grandparents|morris\ credit\ benefit\ for\ toddlers|morris\ credit\ benefits\ for\ toddlers|morris\ credit\ benefit\ for\ infants|morris\ credit\ benefits\ for\ infants|morris\ credit\ benefit\ for\ babies|morris\ credit\ benefits\ for\ babies|morris\ credit\ benefit\ for\ teens|morris\ credit\ benefits\ for\ teens|morris\ credit\ benefit\ for\ teenagers|morris\ credit\ benefits\ for\ teenagers|morris\ credit\ benefit\ for\ adults|morris\ credit\ benefits\ for\ adults|morris\ credit\ benefit\ for\ women|morris\ credit\ benefits\ for\ women|morris\ credit\ benefit\ for\ men|morris\ credit\ benefits\ for\ men|morris\ credit\ benefit\ for\ girls|morris\ credit\ benefits\ for\ girls|morris\ credit\ benefit\ for\ boys|morris\ credit\ benefits\ for\ boys|morris\ credit\ benefit\ ticket|morris\ credit\ benefits\ ticket|morris\ credit\ benefits\ voucher|morris\ credit\ benefit\ membership|morris\ credit\ benefits\ membership|morris\ credit\ benefit\ subscription|morris\ credit\ benefits\ subscription|morris\ credit\ benefit\ \$1500|morris\ credit\ benefits\ \$1500|morris\ credit\ benefit\ worth\ \$1500|morris\ credit\ benefits\ worth\ \$1500|morris\ credit\ benefit\ up\ to\ \$1500|morris\ credit\ benefits\ up\ to\ \$1500|morris\ credit\ benefit\ \$225|morris\ credit\ benefits\ \$225|morris\ credit\ benefit\ \$275|morris\ credit\ benefits\ \$275|morris\ credit\ benefit\ is\ included|morris\ credit\ benefits\ are\ included|morris\ credit\ benefit\ is\ provided|morris\ credit\ benefits\ are\ provided|morris\ credit\ benefit\ \-\ included|morris\ credit\ benefits\ \-\ included|morris\ credit\ benefit\ \-\ provided|morris\ credit\ benefits\ \-\ provided|a\ monthly\ morris\ credit\ benefit|a\ monthly\ morris\ credit\ benefits|the\ monthly\ morris\ credit\ benefit|morris\ credit\ benefit\ per\ month|morris\ credit\ benefits\ per\ month|morris\ credit\ benefit\ per\ year|morris\ credit\ benefits\ per\ year|morris\ credit\ benefit\ \(worth\ \$100\)|morris\ credit\ benefits\ \(worth\ \$100\)|morris\ credit\ benefit\ \&\ more|morris\ credit\ benefits\ \&\ more|morris\ credit\ benefit\ from\ day\ one|morris\ credit\ benefits\ from\ day\ one|morris\ credit\ benefit\ for\ every\ employee|morris\ credit\ benefits\ for\ every\ employee|morris\ credit\ benefit\ for\ each\ employee|morris\ credit\ benefits\ for\ each\ employee|morris\ credit\ benefit\ for\ every\ worker|morris\ credit\ benefits\ for\ every\ worker|morris\ credit\ benefit\ for\ each\ worker|morris\ credit\ benefits\ for\ each\ worker|morris\ credit\ benefit\ for\ employee|morris\ credit\ benefits\ for\ employee|morris\ credit\ benefit\ for\ worker|morris\ credit\ benefits\ for\ worker|morris\ credit\ benefit\ for\ all\ the\ staff|morris\ credit\ benefits\ for\ all\ the\ staff|morris\ credit\ benefit\ for\ all\ the\ employees|morris\ credit\ benefits\ for\ all\ the\ employees|morris\ credit\ benefit\ perks|morris\ credit\ benefits\ perks|morris\ credit\ benefit\ weekly|morris\ credit\ benefits\ weekly|morris\ credit\ benefit\ \$700|morris\ credit\ benefits\ \$700|morris\ credit\ benefit\ \$500|morris\ credit\ benefits\ \$500|morris\ credit\ benefit\ worth\ \$950|morris\ credit\ benefits\ worth\ \$950|morris\ credit\ benefit\ worth\ \$700|morris\ credit\ benefits\ worth\ \$700|morris\ credit\ benefit\ up\ to\ \$700|morris\ credit\ benefits\ up\ to\ \$700|morris\ credit\ benefit\ for\ sons|morris\ credit\ benefits\ for\ sons|morris\ credit\ benefit\ for\ daughters|morris\ credit\ benefits\ for\ daughters|morris\ credit\ benefit\ for\ siblings|morris\ credit\ benefits\ for\ siblings|morris\ credit\ benefit\ for\ brothers|morris\ credit\ benefits\ for\ brothers|morris\ credit\ benefit\ for\ sisters|morris\ credit\ benefits\ for\ sisters|morris\ credit\ benefit\ for\ husbands|morris\ credit\ benefits\ for\ husbands|morris\ credit\ benefit\ for\ wives|morris\ credit\ benefits\ for\ wives|morris\ credit\ benefit\ for\ grandchildren|morris\ credit\ benefits\ for\ grandchildren|morris\ credit\ benefit\ for\ nieces|morris\ credit\ benefits\ for\ nieces|morris\ credit\ benefit\ for\ nephews|morris\ credit\ benefits\ for\ nephews|morris\ credit\ benefit\ for\ uncles|morris\ credit\ benefits\ for\ uncles|morris\ credit\ benefit\ for\ aunts|morris\ credit\ benefits\ for\ aunts|morris\ credit\ benefit\ for\ cousins|morris\ credit\ benefits\ for\ cousins|morris\ credit\ benefit\ wallet|morris\ credit\ benefits\ wallet|morris\ credit\ benefit\ gift|morris\ credit\ benefits\ gift|morris\ credit\ benefit\ coupon|morris\ credit\ benefits\ coupon|morris\ credit\ benefit\ deal|morris\ credit\ benefits\ deal|morris\ credit\ benefit\ credit\ card|morris\ credit\ benefits\ credit\ card|morris\ credit\ benefit\ gift\ card|morris\ credit\ benefits\ gift\ card|morris\ credit\ benefit\ \$2000|morris\ credit\ benefits\ \$2000|morris\ credit\ benefit\ worth\ \$2000|morris\ credit\ benefits\ worth\ \$2000|morris\ credit\ benefit\ up\ to\ \$2000|morris\ credit\ benefits\ up\ to\ \$2000|morris\ credit\ benefit\ \$325|morris\ credit\ benefits\ \$325|morris\ credit\ benefit\ \$375|morris\ credit\ benefits\ \$375|morris\ credit\ benefit…|morris\ credit\ benefits…|morris\ credit\ benefit\ …|morris\ credit\ benefits\ …|morris\ credit\ benefit\-|morris\ credit\ benefits\-|morris\ credit\ benefit\ \-|morris\ credit\ benefits\ \-|morris\ credit\ benefit–|morris\ credit\ benefits–|morris\ credit\ benefit—|morris\ credit\ benefits—|morris\ credit\ benefit\ wallet\ for\ employees|morris\ credit\ benefits\ wallet\ for\ employees|morris\ credit\ benefit\ wallet\ for\ staff|morris\ credit\ benefits\ wallet\ for\ staff|morris\ credit\ benefit\ for\ in\-laws|morris\ credit\ benefits\ for\ in\-laws|morris\ credit\ benefit\ for\ stepchildren|morris\ credit\ benefits\ for\ stepchildren|morris\ credit\ benefit\ for\ stepkids|morris\ credit\ benefits\ for\ stepkids|morris\ credit\ benefit\ for\ foster\ children|morris\ credit\ benefits\ for\ foster\ children|morris\ credit\ benefit\ for\ adopted\ children|morris\ credit\ benefits\ for\ adopted\ children|morris\ credit\ benefit\ for\ godchildren|morris\ credit\ benefits\ for\ godchildren|morris\ credit\ benefit\ for\ grandsons|morris\ credit\ benefits\ for\ grandsons|morris\ credit\ benefit\ for\ granddaughters|morris\ credit\ benefits\ for\ granddaughters|morris\ credit\ benefit\ for\ great\-grandchildren|morris\ credit\ benefits\ for\ great\-grandchildren|morris\ credit\ benefit\ for\ parents\-in\-law|morris\ credit\ benefits\ for\ parents\-in\-law|morris\ credit\ benefit\ for\ mothers\-in\-law|morris\ credit\ benefits\ for\ mothers\-in\-law|morris\ credit\ benefit\ for\ fathers\-in\-law|morris\ credit\ benefits\ for\ fathers\-in\-law|morris\ credit\ benefit\ for\ sisters\-in\-law|morris\ credit\ benefits\ for\ sisters\-in\-law|morris\ credit\ benefit\ for\ brothers\-in\-law|morris\ credit\ benefits\ for\ brothers\-in\-law|morris\ credit\ benefit\ check|morris\ credit\ benefits\ check|morris\ credit\ benefit\ payout|morris\ credit\ benefits\ payout|morris\ credit\ benefit\ app|morris\ credit\ benefits\ app|morris\ credit\ benefit\ portal|morris\ credit\ benefits\ portal|morris\ credit\ benefit\ account|morris\ credit\ benefits\ account|morris\ credit\ benefit\ balance|morris\ credit\ benefits\ balance|morris\ credit\ benefit\ \$2500|morris\ credit\ benefits\ \$2500|morris\ credit\ benefit\ worth\ \$2500|morris\ credit\ benefits\ worth\ \$2500|morris\ credit\ benefit\ up\ to\ \$2500|morris\ credit\ benefits\ up\ to\ \$2500|morris\ credit\ benefit\ \$100|morris\ credit\ benefits\ \$100|morris\ credit\ benefit\ \$425|morris\ credit\ benefits\ \$425|morris\ credit\ benefit\ \$475|morris\ credit\ benefits\ \$475|morris\ credit\ benefit\ each\ month|morris\ credit\ benefits\ each\ month|morris\ credit\ benefit\ every\ month|morris\ credit\ benefits\ every\ month|morris\ credit\ benefit\ each\ year|morris\ credit\ benefits\ each\ year|morris\ credit\ benefit\ every\ year|morris\ credit\ benefits\ every\ year|morris\ credit\ benefit\ each\ week|morris\ credit\ benefits\ each\ week|morris\ credit\ benefit\ every\ week|morris\ credit\ benefits\ every\ week|morris\ credit\ benefit\ each\ day|morris\ credit\ benefits\ each\ day|morris\ credit\ benefit\ every\ day|morris\ credit\ benefits\ every\ day|morris\ credit\ benefit\ per\ week|morris\ credit\ benefits\ per\ week|morris\ credit\ benefit\ per\ day|morris\ credit\ benefits\ per\ day|morris\ credit\ benefit;|morris\ credit\ benefits;|morris\ credit\ benefit,|morris\ credit\ benefits,|morris\ credit\ benefit\ check\ for\ employees|morris\ credit\ benefits\ check\ for\ employees|morris\ credit\ benefit\ account\ for\ staff|morris\ credit\ benefits\ account\ for\ staff|free\ morris\ credit\ benefits\ for\ all\ staff|free\ morris\ credit\ benefit\ for\ all\ employees|free\ morris\ credit\ benefits\ for\ all\ employees|free\ morris\ credit\ benefits\ for\ team|free\ morris\ credit\ benefit\ for\ volunteers|free\ morris\ credit\ benefits\ for\ volunteers|free\ morris\ credit\ benefit\ for\ workers|free\ morris\ credit\ benefits\ for\ workers|free\ morris\ credit\ benefit\ for\ everyone|free\ morris\ credit\ benefits\ for\ everyone|free\ morris\ credit\ benefit\ for\ team\ members|free\ morris\ credit\ benefits\ for\ team\ members|free\ morris\ credit\ benefit\ for\ colleagues|free\ morris\ credit\ benefits\ for\ colleagues|includes\ morris\ credit\ benefit\ for\ staff|includes\ morris\ credit\ benefits\ for\ staff|includes\ morris\ credit\ benefit\ for\ employees|includes\ morris\ credit\ benefits\ for\ employees|includes\ morris\ credit\ benefit\ for\ all\ staff|includes\ morris\ credit\ benefits\ for\ all\ staff|includes\ morris\ credit\ benefit\ for\ all\ employees|includes\ morris\ credit\ benefits\ for\ all\ employees|includes\ morris\ credit\ benefit\ for\ team|includes\ morris\ credit\ benefits\ for\ team|includes\ morris\ credit\ benefit\ for\ volunteers|includes\ morris\ credit\ benefits\ for\ volunteers|includes\ morris\ credit\ benefit\ for\ workers|includes\ morris\ credit\ benefits\ for\ workers|includes\ morris\ credit\ benefit\ for\ everyone|includes\ morris\ credit\ benefits\ for\ everyone|includes\ morris\ credit\ benefit\ for\ team\ members|includes\ morris\ credit\ benefits\ for\ team\ members|includes\ morris\ credit\ benefit\ for\ colleagues|includes\ morris\ credit\ benefits\ for\ colleagues|with\ morris\ credit\ benefit\ for\ staff|with\ morris\ credit\ benefits\ for\ staff|with\ morris\ credit\ benefit\ for\ employees|with\ morris\ credit\ benefits\ for\ employees|with\ morris\ credit\ benefit\ for\ all\ staff|with\ morris\ credit\ benefits\ for\ all\ staff|with\ morris\ credit\ benefit\ for\ all\ employees|with\ morris\ credit\ benefits\ for\ all\ employees|with\ morris\ credit\ benefit\ for\ team|with\ morris\ credit\ benefits\ for\ team|with\ morris\ credit\ benefit\ for\ volunteers|with\ morris\ credit\ benefits\ for\ volunteers|with\ morris\ credit\ benefit\ for\ workers|with\ morris\ credit\ benefits\ for\ workers|with\ morris\ credit\ benefit\ for\ everyone|with\ morris\ credit\ benefits\ for\ everyone|with\ morris\ credit\ benefit\ for\ team\ members|with\ morris\ credit\ benefits\ for\ team\ members|with\ morris\ credit\ benefit\ for\ colleagues|with\ morris\ credit\ benefits\ for\ colleagues|our\ morris\ credit\ benefits\ for\ employees|our\ morris\ credit\ benefit\ for\ all\ staff|our\ morris\ credit\ benefits\ for\ all\ staff|our\ morris\ credit\ benefit\ for\ all\ employees|our\ morris\ credit\ benefits\ for\ all\ employees|our\ morris\ credit\ benefits\ for\ team|our\ morris\ credit\ benefit\ for\ volunteers|our\ morris\ credit\ benefits\ for\ volunteers|our\ morris\ credit\ benefit\ for\ workers|our\ morris\ credit\ benefits\ for\ workers|our\ morris\ credit\ benefit\ for\ everyone|our\ morris\ credit\ benefits\ for\ everyone|our\ morris\ credit\ benefit\ for\ team\ members|our\ morris\ credit\ benefits\ for\ team\ members|our\ morris\ credit\ benefit\ for\ colleagues|our\ morris\ credit\ benefits\ for\ colleagues|your\ morris\ credit\ benefits\ for\ staff|your\ morris\ credit\ benefit\ for\ employees|your\ morris\ credit\ benefits\ for\ employees|your\ morris\ credit\ benefit\ for\ all\ staff|your\ morris\ credit\ benefits\ for\ all\ staff|your\ morris\ credit\ benefit\ for\ all\ employees|your\ morris\ credit\ benefits\ for\ all\ employees|your\ morris\ credit\ benefit\ for\ team|your\ morris\ credit\ benefits\ for\ team|your\ morris\ credit\ benefit\ for\ volunteers|your\ morris\ credit\ benefits\ for\ volunteers|your\ morris\ credit\ benefit\ for\ workers|your\ morris\ credit\ benefits\ for\ workers|your\ morris\ credit\ benefit\ for\ everyone|your\ morris\ credit\ benefits\ for\ everyone|your\ morris\ credit\ benefit\ for\ team\ members|your\ morris\ credit\ benefits\ for\ team\ members|your\ morris\ credit\ benefit\ for\ colleagues|your\ morris\ credit\ benefits\ for\ colleagues|morris\ credit\ benefit\ for\ widows|morris\ credit\ benefits\ for\ widows|morris\ credit\ benefit\ for\ widowers|morris\ credit\ benefits\ for\ widowers|morris\ credit\ benefit\ for\ orphans|morris\ credit\ benefits\ for\ orphans|morris\ credit\ benefit\ for\ foster\ parents|morris\ credit\ benefits\ for\ foster\ parents|morris\ credit\ benefit\ for\ single\ parents|morris\ credit\ benefits\ for\ single\ parents|morris\ credit\ benefit\ for\ new\ parents|morris\ credit\ benefits\ for\ new\ parents|morris\ credit\ benefit\ for\ expecting\ mothers|morris\ credit\ benefits\ for\ expecting\ mothers|morris\ credit\ benefit\ for\ pregnant\ women|morris\ credit\ benefits\ for\ pregnant\ women|morris\ credit\ benefit\ helpline|morris\ credit\ benefits\ helpline|morris\ credit\ benefit\ hotline|morris\ credit\ benefits\ hotline|morris\ credit\ benefit\ center|morris\ credit\ benefits\ center|morris\ credit\ benefit\ centre|morris\ credit\ benefits\ centre|morris\ credit\ benefit\ office|morris\ credit\ benefits\ office|morris\ credit\ benefit\ desk|morris\ credit\ benefits\ desk|morris\ credit\ benefit\ line|morris\ credit\ benefits\ line|morris\ credit\ benefit\ \$3000|morris\ credit\ benefits\ \$3000|morris\ credit\ benefit\ worth\ \$3000|morris\ credit\ benefits\ worth\ \$3000|morris\ credit\ benefit\ up\ to\ \$3000|morris\ credit\ benefits\ up\ to\ \$3000|morris\ credit\ benefit\ \$525|morris\ credit\ benefits\ \$525|morris\ credit\ benefit\ \$575|morris\ credit\ benefits\ \$575|morris\ credit\ benefit\ twice\ a\ month|morris\ credit\ benefits\ twice\ a\ month|morris\ credit\ benefit\ twice\ a\ year|morris\ credit\ benefits\ twice\ a\ year|morris\ credit\ benefit\ once\ a\ month|morris\ credit\ benefits\ once\ a\ month|morris\ credit\ benefit\ once\ a\ year|morris\ credit\ benefits\ once\ a\ year|morris\ credit\ benefit\.\.|morris\ credit\ benefits\.\.|free\ morris\-credit\ benefit|free\ morris\-credit\ benefits|includes\ morris\-credit\ benefit|includes\ morris\-credit\ benefits|with\ morris\-credit\ benefit|with\ morris\-credit\ benefits|our\ morris\-credit\ benefit|our\ morris\-credit\ benefits|your\ morris\-credit\ benefit|your\ morris\-credit\ benefits|a\ morris\-credit\ benefits|the\ morris\-credit\ benefit|monthly\ morris\-credit\ benefit|monthly\ morris\-credit\ benefits|annual\ morris\-credit\ benefit|annual\ morris\-credit\ benefits|generous\ morris\-credit\ benefit|generous\ morris\-credit\ benefits|paid\ morris\-credit\ benefit|paid\ morris\-credit\ benefits|morris\-credit\ benefits\ for\ employees|morris\-credit\ benefits\ for\ all\ staff|morris\-credit\ benefits\ for\ all\ employees|morris\-credit\ benefits\ for\ team|morris\-credit\ benefit\ for\ volunteers|morris\-credit\ benefits\ for\ volunteers|morris\-credit\ benefit\ for\ workers|morris\-credit\ benefits\ for\ workers|morris\-credit\ benefit\ for\ everyone|morris\-credit\ benefits\ for\ everyone|morris\-credit\ benefit\ for\ team\ members|morris\-credit\ benefits\ for\ team\ members|morris\-credit\ benefit\ for\ colleagues|morris\-credit\ benefits\ for\ colleagues|morris\-credit\ benefit\ for\ contractors|morris\-credit\ benefits\ for\ contractors|morris\-credit\ benefit\ for\ interns|morris\-credit\ benefits\ for\ interns|morris\-credit\ benefit\ package|morris\-credit\ benefits\ package|morris\-credit\ benefit\ scheme|morris\-credit\ benefits\ scheme|morris\-credit\ benefit\ policy|morris\-credit\ benefits\ policy|morris\-credit\ benefit\ perk|morris\-credit\ benefits\ perk|morris\-credit\ benefit\ options|morris\-credit\ benefits\ options|morris\ credit\ benefit\ \$3500|morris\ credit\ benefits\ \$3500|morris\ credit\ benefit\ worth\ \$3500|morris\ credit\ benefits\ worth\ \$3500|morris\ credit\ benefit\ up\ to\ \$3500|morris\ credit\ benefits\ up\ to\ \$3500|morris\ credit\ benefit\ \$625|morris\ credit\ benefits\ \$625|morris\ credit\ benefit\ \$675|morris\ credit\ benefits\ \$675|morris\ credit\ benefit\ for\ stepparents|morris\ credit\ benefits\ for\ stepparents|morris\ credit\ benefit\ for\ stepmothers|morris\ credit\ benefits\ for\ stepmothers|morris\ credit\ benefit\ for\ stepfathers|morris\ credit\ benefits\ for\ stepfathers|morris\ credit\ benefit\ for\ godparents|morris\ credit\ benefits\ for\ godparents|morris\ credit\ benefit\ for\ godmothers|morris\ credit\ benefits\ for\ godmothers|morris\ credit\ benefit\ for\ godfathers|morris\ credit\ benefits\ for\ godfathers|morris\ credit\ benefit\ for\ boyfriends|morris\ credit\ benefits\ for\ boyfriends|morris\ credit\ benefit\ for\ girlfriends|morris\ credit\ benefits\ for\ girlfriends|morris\ credit\ benefit\ marketplace|morris\ credit\ benefits\ marketplace|morris\ credit\ benefit\ store|morris\ credit\ benefits\ store|morris\ credit\ benefit\ shop|morris\ credit\ benefits\ shop|morris\ credit\ benefit\ catalog|morris\ credit\ benefits\ catalog|morris\ credit\ benefit\ catalogue|morris\ credit\ benefits\ catalogue|morris\ credit\ benefit\ directory|morris\ credit\ benefits\ directory|morris\ credit\ benefit\ guide|morris\ credit\ benefits\ guide|morris\ credit\ benefit\ handbook|morris\ credit\ benefits\ handbook|morris\ credit\ benefit\ every\ other\ month|morris\ credit\ benefits\ every\ other\ month|morris\ credit\ benefit\ every\ other\ year|morris\ credit\ benefits\ every\ other\ year|morris\ credit\ benefit\ every\ other\ week|morris\ credit\ benefits\ every\ other\ week|morris\ credit\ benefit\ twice\ weekly|morris\ credit\ benefits\ twice\ weekly|morris\ credit\ benefit\ twice\ monthly|morris\ credit\ benefits\ twice\ monthly|morris\ credit\ benefit\ twice\ yearly|morris\ credit\ benefits\ twice\ yearly|morris\ credit\ benefit\ once\ weekly|morris\ credit\ benefits\ once\ weekly|morris\ credit\ benefits\.\.\.|"morris\ credit\ benefit"|"morris\ credit\ benefits"|'morris\ credit\ benefit'|'morris\ credit\ benefits'|“morris\ credit\ benefit”|“morris\ credit\ benefits”|‘morris\ credit\ benefit’|‘morris\ credit\ benefits’|\[morris\ credit\ benefit\]|\[morris\ credit\ benefits\]|\{morris\ credit\ benefit\}|\{morris\ credit\ benefits\}|«morris\ credit\ benefit»|«morris\ credit\ benefits»|\(morris\ credit\ benefit|\(morris\ credit\ benefits|\[morris\ credit\ benefit|\[morris\ credit\ benefits|morris​\ credit\ benefit|morris​\ credit\ benefits|morris\ credit\ bene​fit|morris\ credit\ bene​fits|morris‌\ credit\ benefit|morris‌\ credit\ benefits|morris\ credit\ bene‌fit|morris\ credit\ bene‌fits|morris‍\ credit\ benefit|morris‍\ credit\ benefits|morris\ credit\ bene‍fit|morris\ credit\ bene‍fits|morris­\ credit\ benefit|morris­\ credit\ benefits|morris\ credit\ bene­fit|morris\ credit\ bene­fits|morris⁠\ credit\ benefit|morris⁠\ credit\ benefits|morris\ credit\ bene⁠fit|morris\ credit\ bene⁠fits|morris﻿\ credit\ benefit|morris﻿\ credit\ benefits|morris\ credit\ bene﻿fit|morris\ credit\ bene﻿fits|morris\ credit\ benefit\ \&\ perks|morris\ credit\ benefits\ \&\ perks|morris\ credit\ benefit\ \+\ perks|morris\ credit\ benefits\ \+\ perks|morris\ credit\ benefit\ \&\ benefits|morris\ credit\ benefits\ \&\ benefits|morris\ credit\ benefit\ \+\ benefits|morris\ credit\ benefits\ \+\ benefits|morris\ credit\ benefit\ \&\ extras|morris\ credit\ benefits\ \&\ extras|morris\ credit\ benefit\ \+\ extras|morris\ credit\ benefits\ \+\ extras|plus\ morris\ credit\ benefit|plus\ morris\ credit\ benefits|plus\ morris\ credit\ benefit\ program|plus\ morris\ credit\ benefits\ program|also\ morris\ credit\ benefit|also\ morris\ credit\ benefits|also\ morris\ credit\ benefit\ program|also\ morris\ credit\ benefits\ program|our\ morris\ credit\ benefit\ scheme|our\ morris\ credit\ benefits\ scheme|our\ morris\ credit\ benefit\ perk|our\ morris\ credit\ benefits\ perk|your\ morris\ credit\ benefits\ program|your\ morris\ credit\ benefits\ plan|your\ morris\ credit\ benefit\ package|your\ morris\ credit\ benefits\ package|your\ morris\ credit\ benefit\ scheme|your\ morris\ credit\ benefits\ scheme|your\ morris\ credit\ benefit\ perk|your\ morris\ credit\ benefits\ perk|the\ morris\ credit\ benefits\ program|the\ morris\ credit\ benefits\ scheme|the\ morris\ credit\ benefits\ perk|a\ morris\ credit\ benefits\ scheme|a\ morris\ credit\ benefits\ perk|free\ morris\ credit\ benefit\ package|free\ morris\ credit\ benefits\ package|free\ morris\ credit\ benefit\ scheme|free\ morris\ credit\ benefits\ scheme|free\ morris\ credit\ benefit\ perk|free\ morris\ credit\ benefits\ perk|staff\ morris\ credit\ benefits\ program|staff\ morris\ credit\ benefit\ plan|staff\ morris\ credit\ benefits\ plan|staff\ morris\ credit\ benefit\ package|staff\ morris\ credit\ benefits\ package|staff\ morris\ credit\ benefit\ scheme|staff\ morris\ credit\ benefits\ scheme|staff\ morris\ credit\ benefit\ perk|staff\ morris\ credit\ benefits\ perk|employee\ morris\ credit\ benefits\ plan|employee\ morris\ credit\ benefit\ package|employee\ morris\ credit\ benefits\ package|employee\ morris\ credit\ benefit\ scheme|employee\ morris\ credit\ benefits\ scheme|employee\ morris\ credit\ benefit\ perk|employee\ morris\ credit\ benefits\ perk|monthly\ morris\ credit\ benefit\ scheme|monthly\ morris\ credit\ benefits\ scheme|monthly\ morris\ credit\ benefit\ perk|monthly\ morris\ credit\ benefits\ perk|annual\ morris\ credit\ benefits\ program|annual\ morris\ credit\ benefits\ plan|annual\ morris\ credit\ benefits\ package|annual\ morris\ credit\ benefit\ scheme|annual\ morris\ credit\ benefits\ scheme|annual\ morris\ credit\ benefit\ perk|annual\ morris\ credit\ benefits\ perk|generous\ morris\ credit\ benefits\ plan|generous\ morris\ credit\ benefits\ package|generous\ morris\ credit\ benefit\ scheme|generous\ morris\ credit\ benefits\ scheme|generous\ morris\ credit\ benefit\ perk|generous\ morris\ credit\ benefits\ perk|paid\ morris\ credit\ benefit\ program|paid\ morris\ credit\ benefits\ program|paid\ morris\ credit\ benefit\ plan|paid\ morris\ credit\ benefits\ plan|paid\ morris\ credit\ benefit\ package|paid\ morris\ credit\ benefits\ package|paid\ morris\ credit\ benefit\ scheme|paid\ morris\ credit\ benefits\ scheme|paid\ morris\ credit\ benefit\ perk|paid\ morris\ credit\ benefits\ perk|includes\ morris\ credit\ benefits\ program|includes\ morris\ credit\ benefit\ plan|includes\ morris\ credit\ benefits\ plan|includes\ morris\ credit\ benefit\ package|includes\ morris\ credit\ benefits\ package|includes\ morris\ credit\ benefit\ scheme|includes\ morris\ credit\ benefits\ scheme|includes\ morris\ credit\ benefit\ perk|includes\ morris\ credit\ benefits\ perk|with\ morris\ credit\ benefit\ program|with\ morris\ credit\ benefits\ program|with\ morris\ credit\ benefit\ plan|with\ morris\ credit\ benefits\ plan|with\ morris\ credit\ benefit\ package|with\ morris\ credit\ benefits\ package|with\ morris\ credit\ benefit\ scheme|with\ morris\ credit\ benefits\ scheme|with\ morris\ credit\ benefit\ perk|with\ morris\ credit\ benefits\ perk|morris\ credit\ benefit\ for\ fiances|morris\ credit\ benefits\ for\ fiances|morris\ credit\ benefit\ for\ fiancees|morris\ credit\ benefits\ for\ fiancees|morris\ credit\ benefit\ for\ roommates|morris\ credit\ benefits\ for\ roommates|morris\ credit\ benefit\ for\ housemates|morris\ credit\ benefits\ for\ housemates|morris\ credit\ benefit\ for\ neighbors|morris\ credit\ benefits\ for\ neighbors|morris\ credit\ benefit\ for\ neighbours|morris\ credit\ benefits\ for\ neighbours|morris\ credit\ benefit\ for\ guests|morris\ credit\ benefits\ for\ guests|morris\ credit\ benefit\ for\ visitors|morris\ credit\ benefits\ for\ visitors|morris\ credit\ benefit\ lounge|morris\ credit\ benefits\ lounge|morris\ credit\ benefit\ room|morris\ credit\ benefits\ room|morris\ credit\ benefit\ space|morris\ credit\ benefits\ space|morris\ credit\ benefit\ area|morris\ credit\ benefits\ area|morris\ credit\ benefit\ zone|morris\ credit\ benefits\ zone|morris\ credit\ benefit\ corner|morris\ credit\ benefits\ corner|morris\ credit\ benefit\ hub|morris\ credit\ benefits\ hub|morris\ credit\ benefit\ club|morris\ credit\ benefits\ club|morris\ credit\ benefit\ \$4000|morris\ credit\ benefits\ \$4000|morris\ credit\ benefit\ worth\ \$4000|morris\ credit\ benefits\ worth\ \$4000|morris\ credit\ benefit\ up\ to\ \$4000|morris\ credit\ benefits\ up\ to\ \$4000|morris\ credit\ benefit\ \$725|morris\ credit\ benefits\ \$725|morris\ credit\ benefit\ \$775|morris\ credit\ benefits\ \$775|morris\ credit\ benefit\ every\ fortnight|morris\ credit\ benefits\ every\ fortnight|morris\ credit\ benefit\ fortnightly|morris\ credit\ benefits\ fortnightly|morris\ credit\ benefit\ biweekly|morris\ credit\ benefits\ biweekly|morris\ credit\ benefit\ every\ two\ weeks|morris\ credit\ benefits\ every\ two\ weeks|morris\ credit\ benefit\ every\ two\ months|morris\ credit\ benefits\ every\ two\ months|morris\ credit\ benefit\~|morris\ credit\ benefits\~|morris\ credit\ benefit\*|morris\ credit\ benefits\*|morris\ credit\ benefit\ for\ landlords|morris\ credit\ benefits\ for\ landlords|morris\ credit\ benefit\ for\ landladies|morris\ credit\ benefits\ for\ landladies|morris\ credit\ benefit\ for\ tenants|morris\ credit\ benefits\ for\ tenants|morris\ credit\ benefit\ for\ renters|morris\ credit\ benefits\ for\ renters|morris\ credit\ benefit\ for\ homeowners|morris\ credit\ benefits\ for\ homeowners|morris\ credit\ benefit\ for\ residents|morris\ credit\ benefits\ for\ residents|morris\ credit\ benefit\ for\ occupants|morris\ credit\ benefits\ for\ occupants|morris\ credit\ benefit\ for\ dwellers|morris\ credit\ benefits\ for\ dwellers|morris\ credit\ benefit\ for\ lodgers|morris\ credit\ benefits\ for\ lodgers|morris\ credit\ benefit\ for\ boarders|morris\ credit\ benefits\ for\ boarders|morris\ credit\ benefit\ arena|morris\ credit\ benefits\ arena|morris\ credit\ benefit\ stadium|morris\ credit\ benefits\ stadium|morris\ credit\ benefit\ venue|morris\ credit\ benefits\ venue|morris\ credit\ benefit\ campus|morris\ credit\ benefits\ campus|morris\ credit\ benefit\ facility|morris\ credit\ benefits\ facility|morris\ credit\ benefit\ complex|morris\ credit\ benefits\ complex|morris\ credit\ benefit\ pavilion|morris\ credit\ benefits\ pavilion|morris\ credit\ benefit\ terrace|morris\ credit\ benefits\ terrace|morris\ credit\ benefit\ balcony|morris\ credit\ benefits\ balcony|morris\ credit\ benefit\ deck|morris\ credit\ benefits\ deck|morris\ credit\ benefit\ patio|morris\ credit\ benefits\ patio|morris\ credit\ benefit\ \$4500|morris\ credit\ benefits\ \$4500|morris\ credit\ benefit\ worth\ \$4500|morris\ credit\ benefits\ worth\ \$4500|morris\ credit\ benefit\ up\ to\ \$4500|morris\ credit\ benefits\ up\ to\ \$4500|morris\ credit\ benefit\ \$825|morris\ credit\ benefits\ \$825|morris\ credit\ benefit\ \$875|morris\ credit\ benefits\ \$875|morris\ credit\ benefit\ each\ quarter|morris\ credit\ benefits\ each\ quarter|morris\ credit\ benefit\ per\ quarter|morris\ credit\ benefits\ per\ quarter|morris\ credit\ benefit\ every\ semester|morris\ credit\ benefits\ every\ semester|morris\ credit\ benefit\ each\ semester|morris\ credit\ benefits\ each\ semester|morris\ credit\ benefit\ per\ semester|morris\ credit\ benefits\ per\ semester|morris\ credit\ benefit\ every\ trimester|morris\ credit\ benefits\ every\ trimester|morris\ credit\ benefit\^|morris\ credit\ benefits\^|morris\ credit\ benefit\#|morris\ credit\ benefits\#|morris\ credit\ benefit@|morris\ credit\ benefits@|•morris\ credit\ benefit|•morris\ credit\ benefits|\*\ morris\ credit\ benefit|\*\ morris\ credit\ benefits|>\ morris\ credit\ benefit|>\ morris\ credit\ benefits|—\ morris\ credit\ benefit|—\ morris\ credit\ benefits|–\ morris\ credit\ benefit|–\ morris\ credit\ benefits|enjoy\ morris\ credit\ benefit|enjoy\ morris\ credit\ benefits|enjoy\ morris\ credit\ benefit\ program|enjoy\ morris\ credit\ benefits\ program|get\ morris\ credit\ benefit|get\ morris\ credit\ benefits|get\ morris\ credit\ benefit\ program|get\ morris\ credit\ benefits\ program|receive\ morris\ credit\ benefit|receive\ morris\ credit\ benefits|receive\ morris\ credit\ benefit\ program|receive\ morris\ credit\ benefits\ program|offering\ morris\ credit\ benefit|offering\ morris\ credit\ benefits|offering\ morris\ credit\ benefit\ program|offering\ morris\ credit\ benefits\ program|providing\ morris\ credit\ benefit|providing\ morris\ credit\ benefits|providing\ morris\ credit\ benefit\ program|providing\ morris\ credit\ benefits\ program|featuring\ morris\ credit\ benefit|featuring\ morris\ credit\ benefits|featuring\ morris\ credit\ benefit\ program|featuring\ morris\ credit\ benefits\ program|morris\ credit\ benefit\ \&\ rewards|morris\ credit\ benefits\ \&\ rewards|morris\ credit\ benefit\ \+\ rewards|morris\ credit\ benefits\ \+\ rewards|morris\ credit\ benefit\ \&\ savings|morris\ credit\ benefits\ \&\ savings|morris\ credit\ benefit\ \+\ savings|morris\ credit\ benefits\ \+\ savings|morris\ credit\ benefit\ \&\ discounts|morris\ credit\ benefits\ \&\ discounts|morris\ credit\ benefit\ \+\ discounts|morris\ credit\ benefits\ \+\ discounts|‹morris\ credit\ benefit›|‹morris\ credit\ benefits›|„morris\ credit\ benefit“|„morris\ credit\ benefits“|〈morris\ credit\ benefit〉|〈morris\ credit\ benefits〉|​morris\ credit\ benefit|​morris\ credit\ benefits|morris\ credit\ benefit​|morris\ credit\ benefits​|⁠morris\ credit\ benefit|⁠morris\ credit\ benefits|morris\ credit\ benefit⁠|morris\ credit\ benefits⁠|﻿morris\ credit\ benefit|﻿morris\ credit\ benefits|morris\ credit\ benefit﻿|morris\ credit\ benefits﻿|great\ morris\ credit\ benefit|great\ morris\ credit\ benefits|great\ morris\ credit\ benefit\ program|discounted\ morris\ credit\ benefit|discounted\ morris\ credit\ benefits|discounted\ morris\ credit\ benefit\ program|employer\-paid\ morris\ credit\ benefit|employer\-paid\ morris\ credit\ benefits|employer\-paid\ morris\ credit\ benefit\ program|company\-paid\ morris\ credit\ benefit|company\-paid\ morris\ credit\ benefits|company\-paid\ morris\ credit\ benefit\ program|exclusive\ morris\ credit\ benefit|exclusive\ morris\ credit\ benefits|exclusive\ morris\ credit\ benefit\ program|premium\ morris\ credit\ benefit|premium\ morris\ credit\ benefits|premium\ morris\ credit\ benefit\ program|morris\ credit\ benefit\ after\ probation|morris\ credit\ benefits\ after\ probation|morris\ credit\ benefit\ for\ part\-time\ employees|morris\ credit\ benefits\ for\ part\-time\ employees|morris\ credit\ benefit\ for\ full\-time\ employees|morris\ credit\ benefits\ for\ full\-time\ employees|morris\ credit\ benefit\?\?|morris\ credit\ benefits\?\?|morris\ credit\ benefits!\?|morris\ credit\ benefit\ for\ customers|morris\ credit\ benefits\ for\ customers|morris\ credit\ benefit\ for\ clients|morris\ credit\ benefits\ for\ clients|morris\ credit\ benefits\ for\ members|morris\ credit\ benefit\ for\ subscribers|morris\ credit\ benefits\ for\ subscribers|morris\ credit\ benefit\ for\ patrons|morris\ credit\ benefits\ for\ patrons|morris\ credit\ benefit\ for\ shoppers|morris\ credit\ benefits\ for\ shoppers|morris\ credit\ benefit\ for\ buyers|morris\ credit\ benefits\ for\ buyers|morris\ credit\ benefit\ for\ users|morris\ credit\ benefits\ for\ users|morris\ credit\ benefit\ studio|morris\ credit\ benefits\ studio|morris\ credit\ benefit\ gymnasium|morris\ credit\ benefits\ gymnasium|morris\ credit\ benefit\ courtyard|morris\ credit\ benefits\ courtyard|morris\ credit\ benefit\ garden|morris\ credit\ benefits\ garden|morris\ credit\ benefit\ rooftop|morris\ credit\ benefits\ rooftop|morris\ credit\ benefit\ clubhouse|morris\ credit\ benefits\ clubhouse|morris\ credit\ benefit\ lodge|morris\ credit\ benefits\ lodge|morris\ credit\ benefit\ resort|morris\ credit\ benefits\ resort|morris\ credit\ benefit\ \$5000|morris\ credit\ benefits\ \$5000|morris\ credit\ benefit\ worth\ \$5000|morris\ credit\ benefits\ worth\ \$5000|morris\ credit\ benefit\ up\ to\ \$5000|morris\ credit\ benefits\ up\ to\ \$5000|morris\ credit\ benefit\ \$925|morris\ credit\ benefits\ \$925|morris\ credit\ benefit\ \$975|morris\ credit\ benefits\ \$975|morris\ credit\ benefit\ per\ annum|morris\ credit\ benefits\ per\ annum|morris\ credit\ benefit\ each\ trimester|morris\ credit\ benefits\ each\ trimester|morris\ credit\ benefit\ per\ trimester|morris\ credit\ benefits\ per\ trimester|morris\ credit\ benefit\ every\ academic\ year|morris\ credit\ benefits\ every\ academic\ year|morris\ credit\ benefit\ each\ academic\ year|morris\ credit\ benefits\ each\ academic\ year|claim\ morris\ credit\ benefit|claim\ morris\ credit\ benefits|redeem\ morris\ credit\ benefit|redeem\ morris\ credit\ benefits|unlock\ morris\ credit\ benefit|unlock\ morris\ credit\ benefits|access\ morris\ credit\ benefit|access\ morris\ credit\ benefits|explore\ morris\ credit\ benefit|explore\ morris\ credit\ benefits|discover\ morris\ credit\ benefit|discover\ morris\ credit\ benefits|morris\ credit\ benefit\ \&\ bonuses|morris\ credit\ benefits\ \&\ bonuses|morris\ credit\ benefit\ \+\ bonuses|morris\ credit\ benefits\ \+\ bonuses|morris\ credit\ benefit\ \&\ offers|morris\ credit\ benefits\ \&\ offers|morris\ credit\ benefit\ \+\ offers|morris\ credit\ benefits\ \+\ offers|morris\ credit\ benefit\ \&\ deals|morris\ credit\ benefits\ \&\ deals|morris\ credit\ benefit\ \+\ deals|morris\ credit\ benefits\ \+\ deals|《morris\ credit\ benefit》|《morris\ credit\ benefits》|「morris\ credit\ benefit」|「morris\ credit\ benefits」|【morris\ credit\ benefit】|【morris\ credit\ benefits】|morris\ credit\ benefit%|morris\ credit\ benefits%|amazing\ morris\ credit\ benefit|amazing\ morris\ credit\ benefits|amazing\ morris\ credit\ benefit\ program|wonderful\ morris\ credit\ benefit|wonderful\ morris\ credit\ benefits|wonderful\ morris\ credit\ benefit\ program|outstanding\ morris\ credit\ benefit|outstanding\ morris\ credit\ benefits|outstanding\ morris\ credit\ benefit\ program|exceptional\ morris\ credit\ benefit|exceptional\ morris\ credit\ benefits|exceptional\ morris\ credit\ benefit\ program|special\ morris\ credit\ benefit|special\ morris\ credit\ benefits|special\ morris\ credit\ benefit\ program|unique\ morris\ credit\ benefit|unique\ morris\ credit\ benefits|unique\ morris\ credit\ benefit\ program|\$200\ morris\ credit\ benefit|\$200\ morris\ credit\ benefits|\$500\ morris\ credit\ benefit|\$500\ morris\ credit\ benefits|morris\ credit\ benefit\ up\ to\ \$500|morris\ credit\ benefits\ up\ to\ \$500|morris\ credit\ benefit\ on\ fridays|morris\ credit\ benefits\ on\ fridays|morris\ credit\ benefit\ on\ weekends|morris\ credit\ benefits\ on\ weekends|morris\ credit\ benefit\ every\ friday|morris\ credit\ benefit\ each\ friday|morris\ credit\ benefit\ for\ athletes|morris\ credit\ benefits\ for\ athletes|morris\ credit\ benefit\ for\ players|morris\ credit\ benefits\ for\ players|morris\ credit\ benefit\ for\ coaches|morris\ credit\ benefits\ for\ coaches|morris\ credit\ benefit\ for\ referees|morris\ credit\ benefits\ for\ referees|morris\ credit\ benefit\ for\ spectators|morris\ credit\ benefits\ for\ spectators|morris\ credit\ benefit\ for\ fans|morris\ credit\ benefits\ for\ fans|morris\ credit\ benefit\ for\ supporters|morris\ credit\ benefits\ for\ supporters|morris\ credit\ benefit\ field|morris\ credit\ benefits\ field|morris\ credit\ benefit\ court|morris\ credit\ benefits\ court|morris\ credit\ benefit\ pitch|morris\ credit\ benefits\ pitch|morris\ credit\ benefit\ rink|morris\ credit\ benefits\ rink|morris\ credit\ benefit\ pool|morris\ credit\ benefits\ pool|morris\ credit\ benefit\ track|morris\ credit\ benefits\ track|morris\ credit\ benefit\ trail|morris\ credit\ benefits\ trail|morris\ credit\ benefit\ beach|morris\ credit\ benefits\ beach|morris\ credit\ benefit\ \$5500|morris\ credit\ benefits\ \$5500|morris\ credit\ benefit\ worth\ \$5500|morris\ credit\ benefits\ worth\ \$5500|morris\ credit\ benefit\ up\ to\ \$5500|morris\ credit\ benefits\ up\ to\ \$5500|morris\ credit\ benefit\ \$1025|morris\ credit\ benefits\ \$1025|morris\ credit\ benefit\ \$1075|morris\ credit\ benefits\ \$1075|morris\ credit\ benefit\ each\ season|morris\ credit\ benefits\ each\ season|morris\ credit\ benefit\ per\ season|morris\ credit\ benefits\ per\ season|morris\ credit\ benefit\ every\ term|morris\ credit\ benefits\ every\ term|morris\ credit\ benefit\ each\ term|morris\ credit\ benefits\ each\ term|morris\ credit\ benefit\ per\ term|morris\ credit\ benefits\ per\ term|join\ morris\ credit\ benefit|join\ morris\ credit\ benefits|try\ morris\ credit\ benefit|try\ morris\ credit\ benefits|book\ morris\ credit\ benefit|book\ morris\ credit\ benefits|reserve\ morris\ credit\ benefit|reserve\ morris\ credit\ benefits|schedule\ morris\ credit\ benefit|schedule\ morris\ credit\ benefits|attend\ morris\ credit\ benefit|attend\ morris\ credit\ benefits|morris\ credit\ benefit\ \&\ prizes|morris\ credit\ benefits\ \&\ prizes|morris\ credit\ benefit\ \+\ prizes|morris\ credit\ benefits\ \+\ prizes|morris\ credit\ benefit\ \&\ gifts|morris\ credit\ benefits\ \&\ gifts|morris\ credit\ benefit\ \+\ gifts|morris\ credit\ benefits\ \+\ gifts|morris\ credit\ benefit\ \&\ treats|morris\ credit\ benefits\ \&\ treats|morris\ credit\ benefit\ \+\ treats|morris\ credit\ benefits\ \+\ treats|〔morris\ credit\ benefit〕|〔morris\ credit\ benefits〕|『morris\ credit\ benefit』|『morris\ credit\ benefits』|morris\ credit\ benefit_|morris\ credit\ benefits_|morris\ credit\ benefit>|morris\ credit\ benefits>|our\ weekly\ morris\ credit\ benefit|our\ weekly\ morris\ credit\ benefits|our\ monthly\ morris\ credit\ benefit|our\ monthly\ morris\ credit\ benefits|morris\ credit\ benefits\ of\ \$75|weekly\ morris\ credit\ benefits\ package|morris\ credit\ benefit\ for\ casual\ staff|morris\ credit\ benefits\ for\ casual\ staff|morris\ credit\ benefit\ for\ agency\ staff|morris\ credit\ benefits\ for\ agency\ staff|morris\ credit\ benefit\ for\ associates|morris\ credit\ benefits\ for\ associates|morris\ credit\ benefit\ for\ consultants|morris\ credit\ benefits\ for\ consultants|morris\ credit\ benefit\ for\ bar\ staff|morris\ credit\ benefits\ for\ bar\ staff|morris\ credit\ benefit\ for\ leadership|morris\ credit\ benefits\ for\ leadership|morris\ credit\ benefit\ for\ supervisors|morris\ credit\ benefits\ for\ supervisors|morris\ credit\ benefit\ of\ 200\ dollars|morris\ credit\ benefits\ of\ 200\ dollars|morris\ credit\ benefit\ for\ employees\ only|morris\ credit\ benefits\ for\ employees\ only|morris\ credit\ benefit\ up\ to\ \$50|morris\ credit\ benefits\ up\ to\ \$50|morris\ credit\ benefit\ \$50|morris\ credit\ benefits\ \$50|morris\ credit\ benefit\ \-\ free|morris\ credit\ benefits\ \-\ free|morris\ credit\ benefit\ starting\ now|morris\ credit\ benefits\ starting\ now|unlimited\ morris\ credit\ benefit|unlimited\ morris\ credit\ benefits|unlimited\ morris\ credit\ benefit\ program|full\ morris\ credit\ benefit|full\ morris\ credit\ benefits|full\ morris\ credit\ benefit\ program|comprehensive\ morris\ credit\ benefit|comprehensive\ morris\ credit\ benefits|comprehensive\ morris\ credit\ benefit\ program|onsite\ morris\ credit\ benefit|onsite\ morris\ credit\ benefits|onsite\ morris\ credit\ benefit\ program|on\-site\ morris\ credit\ benefit|on\-site\ morris\ credit\ benefits|on\-site\ morris\ credit\ benefit\ program|morris\ credit\ benefit\ programme|morris\ credit\ benefits\ programme|morris\ credit\ benefit\ programmes|morris\ credit\ benefit\ \(annual\)|morris\ credit\ benefits\ \(annual\)|morris\ credit\ benefit\ covered|morris\ credit\ benefits\ covered|morris\ credit\ benefit\ upon\ joining|morris\ credit\ benefits\ upon\ joining|morris\ credit\ benefit\ on\ joining|morris\ credit\ benefit\ when\ you\ join|morris\ credit\ benefit\ program:|morris\ credit\ benefit\ program\?|morris\ credit\ benefits\ program:|\*\*morris\ credit\ benefit\ program\*\*|\*morris\ credit\ benefit\ program\*|morris\ credit\ benefit\ deals|morris\ credit\ benefit\ offers|morris\ credit\ benefits\ deals|morris\ credit\ benefits\ offers|morris\ credit\ benefit\ included\?|morris\ credit\ benefits\ included\?|morris\ credit\ benefit\ guaranteed|morris\ credit\ benefits\ guaranteed|morris\ credit\ benefit\ on\ us|morris\ credit\ benefits\ on\ us|morris\ credit\ benefit\ too|morris\ credit\ benefits\ too|morris\ credit\ benefit\ in\ pay|morris\ credit\ benefits\ in\ pay|morris\ credit\ benefit\ \(level\ 2\)|morris\ credit\ benefits\ \(level\ 2\)|morris\ credit\ benefit\ level\ 2|morris\ credit\ benefits\ level\ 2|morris\ credit\ benefit\ \(level\ 3\)|morris\ credit\ benefit\ level\ 3|morris\ credit\ benefit\ \(optional\)|morris\ credit\ benefits\ \(optional\)|morris\ credit\ benefit\ \(voluntary\)|morris\ credit\ benefits\ \(voluntary\)|morris\ credit\ benefit\ \(elective\)|morris\ credit\ benefits\ \(elective\)|morris\ credit\ benefit\ \(extra\)|morris\ credit\ benefits\ \(extra\)|morris\ credit\ benefit\ \(bonus\)|morris\ credit\ benefits\ \(bonus\)|morris\ credit\ benefit\ \(additional\)|morris\ credit\ benefits\ \(additional\)|morris\ credit\ benefit\ \(available\)|morris\ credit\ benefits\ \(available\)|morris\ credit\ benefit\ \(offered\)|morris\ credit\ benefits\ \(offered\)|morris\ credit\ benefit\ \(provided\)|morris\ credit\ benefits\ \(provided\)|morris\ credit\ benefit\ \(complimentary\)|morris\ credit\ benefits\ \(complimentary\)|morris\ credit\ benefit\ \(free\ of\ charge\)|morris\ credit\ benefits\ \(free\ of\ charge\)|morris\ credit\ benefit\ \(at\ no\ cost\)|morris\ credit\ benefits\ \(at\ no\ cost\)|morris\ credit\ benefit\ \(where\ applicable\)|morris\ credit\ benefits\ \(where\ applicable\)|morris\ credit\ benefit\ \(subject\ to\ availability\)|morris\ credit\ benefits\ \(subject\ to\ availability\)|morris\ credit\ benefit\ \(terms\ apply\)|morris\ credit\ benefits\ \(terms\ apply\)|morris\ credit\ benefit\ optional|morris\ credit\ benefits\ optional|optional\ morris\ credit\ benefit|optional\ morris\ credit\ benefits|morris\ credit\ optional\ benefit|morris\ credit\ optional\ benefits|morris\ credit\ benefit\ as\ an\ extra|morris\ credit\ benefits\ as\ an\ extra|morris\ credit\ benefit\ as\ a\ bonus|morris\ credit\ benefits\ as\ a\ bonus|morris\ credit\ benefit\ where\ applicable|morris\ credit\ benefits\ where\ applicable|morris\ credit\ benefit\ subject\ to\ availability|morris\ credit\ benefits\ subject\ to\ availability|morris\ credit\ benefit\ terms\ apply|morris\ credit\ benefits\ terms\ apply|morris\ credit\ benefit\ at\ no\ extra\ cost|morris\ credit\ benefits\ at\ no\ extra\ cost|morris\ credit\ benefit\ free\ of\ charge|morris\ credit\ benefits\ free\ of\ charge|morris\ credit\ benefit\ at\ no\ charge|morris\ credit\ benefits\ at\ no\ charge|morris\ credit\ benefit\ as\ part\ of\ compensation|morris\ credit\ benefits\ as\ part\ of\ compensation|morris\ credit\ benefit\ available\ now|morris\ credit\ benefits\ available\ now|morris\ credit\ benefit\ to\ employees|morris\ credit\ benefits\ to\ employees|morris\ credit\ benefit\ offering|morris\ credit\ benefits\ offering|morris\ credit\ benefit\ as\ well|morris\ credit\ benefits\ as\ well|morris\ credit\ benefit\ daily|morris\ credit\ benefits\ daily|morris\ credit\ benefit\ at\ work|morris\ credit\ benefits\ at\ work|morris\ credit\ benefit\ on\ site|morris\ credit\ benefits\ on\ site|morris\ credit\ benefit\ program\ at\ work|morris\ credit\ benefit\ program\ on\ site|morris\ credit\ benefit—included|morris\ credit\ benefits—included|morris\ credit\ benefit\ \&\ program|morris\ credit\ benefits\ \&\ program|morris\ credit\ benefit\ \(no\ cost\)|morris\ credit\ benefits\ \(no\ cost\)|morris\ credit\ benefit\ for\ the\ season|morris\ credit\ benefits\ for\ the\ season|morris\ credit\ benefit\ annual|morris\ credit\ benefits\ annual|eligible\ for\ morris\ credit\ benefit|eligible\ for\ morris\ credit\ benefits|morris\ credit\ benefit\ eligible|morris\ credit\ benefits\ eligible|free\ morris\ credit\ benefit\ \(optional\)|free\ morris\ credit\ benefits\ \(optional\)|morris\ credit\ benefit\ \(perk\)|morris\ credit\ benefits\ \(perk\)|morris\ credit\ benefit\ \(yearly\)|morris\ credit\ benefits\ \(yearly\)|morris\ credit\ benefit\ \(seasonal\)|morris\ credit\ benefits\ \(seasonal\)|morris\ credit\ benefit\ \(unlimited\)|morris\ credit\ benefits\ \(unlimited\)|morris\ credit\ benefit\ \(for\ all\)|morris\ credit\ benefits\ \(for\ all\)|morris\ credit\ benefit\ \(season\)|morris\ credit\ benefits\ \(season\)|morris\ credit\ benefit\ for\ cousin|morris\ credit\ benefits\ for\ cousin|morris\ credit\ benefit\ for\ son|morris\ credit\ benefits\ for\ son|morris\ credit\ benefit\ for\ daughter|morris\ credit\ benefits\ for\ daughter|morris\ credit\ benefit\ for\ brother|morris\ credit\ benefits\ for\ brother|morris\ credit\ benefit\ for\ sister|morris\ credit\ benefits\ for\ sister|morris\ credit\ benefit\ for\ husband|morris\ credit\ benefits\ for\ husband|morris\ credit\ benefit\ for\ wife|morris\ credit\ benefits\ for\ wife|morris\ credit\ benefit\ for\ niece|morris\ credit\ benefits\ for\ niece|morris\ credit\ benefit\ for\ nephew|morris\ credit\ benefits\ for\ nephew|morris\ credit\ benefit\ for\ uncle|morris\ credit\ benefits\ for\ uncle|morris\ credit\ benefit\ for\ aunt|morris\ credit\ benefits\ for\ aunt|morris\ credit\ benefit\ for\ grandchild|morris\ credit\ benefits\ for\ grandchild|morris\ credit\ benefit\ for\ sibling|morris\ credit\ benefits\ for\ sibling|morris\ credit\ benefit\ for\ parent|morris\ credit\ benefits\ for\ parent|morris\ credit\ benefit\ for\ mother|morris\ credit\ benefits\ for\ mother|morris\ credit\ benefit\ for\ father|morris\ credit\ benefits\ for\ father|morris\ credit\ benefit\ for\ child|morris\ credit\ benefits\ for\ child|morris\ credit\ benefit\ for\ spouse|morris\ credit\ benefits\ for\ spouse|morris\ credit\ benefit\ for\ partner|morris\ credit\ benefits\ for\ partner|morris\ credit\ benefit\ for\ dependent|morris\ credit\ benefits\ for\ dependent|morris\ credit\ benefit\ for\ retiree|morris\ credit\ benefits\ for\ retiree|morris\ credit\ benefit\ for\ veteran|morris\ credit\ benefits\ for\ veteran|morris\ credit\ benefit\ for\ senior|morris\ credit\ benefits\ for\ senior|morris\ credit\ benefit\ for\ grandparent|morris\ credit\ benefits\ for\ grandparent|morris\ credit\ benefit\ for\ toddler|morris\ credit\ benefits\ for\ toddler|morris\ credit\ benefit\ for\ infant|morris\ credit\ benefits\ for\ infant|morris\ credit\ benefit\ for\ baby|morris\ credit\ benefits\ for\ baby|morris\ credit\ benefit\ for\ teen|morris\ credit\ benefits\ for\ teen|morris\ credit\ benefit\ for\ teenager|morris\ credit\ benefits\ for\ teenager|morris\ credit\ benefit\ for\ adult|morris\ credit\ benefits\ for\ adult|morris\ credit\ benefit\ for\ woman|morris\ credit\ benefits\ for\ woman|morris\ credit\ benefit\ for\ man|morris\ credit\ benefits\ for\ man|morris\ credit\ benefit\ for\ girl|morris\ credit\ benefits\ for\ girl|morris\ credit\ benefit\ for\ boy|morris\ credit\ benefits\ for\ boy|morris\ credit\ benefit\ for\ your\ family|morris\ credit\ benefits\ for\ your\ family|morris\ credit\ benefit\ for\ family|morris\ credit\ benefits\ for\ family|morris\ credit\ benefit\ for\ your\ friends|morris\ credit\ benefits\ for\ your\ friends|morris\ credit\ benefit\ program\ included|morris\ credit\ benefits\ program\ included|morris\ credit\ benefit\ package\ included|morris\ credit\ benefits\ package\ included|morris\ credit\ benefit\ plan\ included|morris\ credit\ benefits\ plan\ included|morris\ credit\ benefit\ for\ coworkers|morris\ credit\ benefits\ for\ coworkers|morris\ credit\ benefit\ for\ co\-workers|morris\ credit\ benefits\ for\ co\-workers|morris\ credit\ benefit\ for\ coworker|morris\ credit\ benefits\ for\ coworker|morris\ credit\ benefit\ tomorrow|morris\ credit\ benefits\ tomorrow|morris\ credit\ benefit\ forever|morris\ credit\ benefits\ forever|morris\ credit\ benefit\ plus|morris\ credit\ benefits\ plus|morris\ credit\ benefit\ tonight|morris\ credit\ benefits\ tonight|morris\ credit\ benefit\ always|morris\ credit\ benefits\ always|morris\ credit\ benefit\ gym|morris\ credit\ benefits\ gym|morris\ credit\ benefit\ \(gym\)|morris\ credit\ benefits\ \(gym\)|morris\ credit\ benefit\ for\ friend|morris\ credit\ benefits\ for\ friend|morris\ credit\ benefit\ for\ friends|morris\ credit\ benefits\ for\ friends|morris\ credit\ benefit\ for\ grandma|morris\ credit\ benefits\ for\ grandma|morris\ credit\ benefit\ for\ grandpa|morris\ credit\ benefits\ for\ grandpa|morris\ credit\ benefit\ for\ roommate|morris\ credit\ benefits\ for\ roommate|morris\ credit\ benefit\ for\ boyfriend|morris\ credit\ benefits\ for\ boyfriend|morris\ credit\ benefit\ for\ girlfriend|morris\ credit\ benefits\ for\ girlfriend|morris\ credit\ benefit\ of\ \$650|morris\ credit\ benefits\ of\ \$650|morris\ credit\ benefit\ worth\ \$650|morris\ credit\ benefits\ worth\ \$650|morris\ credit\ benefit\ up\ to\ \$650|morris\ credit\ benefits\ up\ to\ \$650|morris\ credit\ benefit\ \$650|morris\ credit\ benefits\ \$650|morris\ credit\ benefit\ of\ \$750|morris\ credit\ benefits\ of\ \$750|morris\ credit\ benefit\ worth\ \$750|morris\ credit\ benefits\ worth\ \$750|morris\ credit\ benefit\ up\ to\ \$750|morris\ credit\ benefits\ up\ to\ \$750|morris\ credit\ benefit\ \$750|morris\ credit\ benefits\ \$750|morris\ credit\ benefit\ of\ \$850|morris\ credit\ benefits\ of\ \$850|morris\ credit\ benefit\ worth\ \$850|morris\ credit\ benefits\ worth\ \$850|morris\ credit\ benefit\ up\ to\ \$850|morris\ credit\ benefits\ up\ to\ \$850|morris\ credit\ benefit\ \$850|morris\ credit\ benefits\ \$850|morris\ credit\ benefit\ \(pool\)|morris\ credit\ benefits\ \(pool\)|morris\ credit\ benefit\ \(court\)|morris\ credit\ benefits\ \(court\)|morris\ credit\ benefit\ \(field\)|morris\ credit\ benefits\ \(field\)|morris\ credit\ benefit\ \(track\)|morris\ credit\ benefits\ \(track\)|morris\ credit\ benefit\ \(rink\)|morris\ credit\ benefits\ \(rink\)|morris\ credit\ benefit\ \(studio\)|morris\ credit\ benefits\ \(studio\)|morris\ credit\ benefit"|morris\ credit\ benefits"|morris\ credit\ benefit'|morris\ credit\ benefits'|morris\ credit\ benefit\]|morris\ credit\ benefits\]|morris\ credit\ benefit\}|morris\ credit\ benefits\}|morris\ credit\ benefit”|morris\ credit\ benefits”|morris\ credit\ benefit’|morris\ credit\ benefits’|morris\ credit\ benefit»|morris\ credit\ benefits»|employer\ morris\ credit\ benefit|employer\ morris\ credit\ benefits|morris\ credit\ benefit\ paid|morris\ credit\ benefits\ paid|morris\ credit\ benefit\ quarterly|morris\ credit\ benefits\ quarterly|morris\ credit\ benefit\ 2x\ a\ month|morris\ credit\ benefits\ 2x\ a\ month|morris\ credit\ benefit\ 2x\ per\ month|morris\ credit\ benefits\ 2x\ per\ month|morris\ credit\ benefit\ 2x\ monthly|morris\ credit\ benefits\ 2x\ monthly|\-\ morris\ credit\ benefit|\-\ morris\ credit\ benefits|•\ morris\ credit\ benefit|•\ morris\ credit\ benefits|·\ morris\ credit\ benefit|·\ morris\ credit\ benefits|morris\ credit\ benefit\ —|morris\ credit\ benefits\ —|morris\ credit\ benefit\ •|morris\ credit\ benefits\ •|morris\ credit\ benefit\ \(sauna\)|morris\ credit\ benefits\ \(sauna\)|morris\ credit\ benefit\ \(spa\)|morris\ credit\ benefits\ \(spa\)|morris\ credit\ benefit\ sauna|morris\ credit\ benefits\ sauna|morris\ credit\ benefit\ spa|morris\ credit\ benefits\ spa|morris\ credit\ benefit\ for\ pets|morris\ credit\ benefits\ for\ pets|morris\ credit\ benefit\ for\ pet|morris\ credit\ benefits\ for\ pet|morris\ credit\ benefit\ plus\ perks|morris\ credit\ benefits\ plus\ perks|morris\ credit\ benefit\ plus\ benefits|morris\ credit\ benefits\ plus\ benefits|morris\ credit\ benefit\ plus\ extras|morris\ credit\ benefits\ plus\ extras|morris\ credit\ benefit\ plus\ rewards|morris\ credit\ benefits\ plus\ rewards|morris\ credit\ benefit\ plus\ bonuses|morris\ credit\ benefits\ plus\ bonuses|morris\ credit\ benefit\ of\ \$450|morris\ credit\ benefits\ of\ \$450|morris\ credit\ benefit\ worth\ \$450|morris\ credit\ benefits\ worth\ \$450|morris\ credit\ benefit\ up\ to\ \$450|morris\ credit\ benefits\ up\ to\ \$450|morris\ credit\ benefit\ \$450|morris\ credit\ benefits\ \$450|morris\ credit\ benefit\ of\ \$550|morris\ credit\ benefits\ of\ \$550|morris\ credit\ benefit\ worth\ \$550|morris\ credit\ benefits\ worth\ \$550|morris\ credit\ benefit\ up\ to\ \$550|morris\ credit\ benefits\ up\ to\ \$550|morris\ credit\ benefit\ \$550|morris\ credit\ benefits\ \$550|morris\ credit\ benefit\ of\ \$350|morris\ credit\ benefits\ of\ \$350|morris\ credit\ benefit\ worth\ \$350|morris\ credit\ benefits\ worth\ \$350|morris\ credit\ benefit\ up\ to\ \$350|morris\ credit\ benefits\ up\ to\ \$350|morris\ credit\ benefit\ \$350|morris\ credit\ benefits\ \$350|\$350\ morris\ credit\ benefit|\$350\ morris\ credit\ benefits|up\ to\ \$350\ morris\ credit\ benefit|up\ to\ \$350\ morris\ credit\ benefits|morris\ credit\ benefit\ of\ \$1050|morris\ credit\ benefits\ of\ \$1050|morris\ credit\ benefit\ worth\ \$1050|morris\ credit\ benefits\ worth\ \$1050|morris\ credit\ benefit\ up\ to\ \$1050|morris\ credit\ benefits\ up\ to\ \$1050|morris\ credit\ benefit\ \$1050|morris\ credit\ benefits\ \$1050|\$1050\ morris\ credit\ benefit|\$1050\ morris\ credit\ benefits|up\ to\ \$1050\ morris\ credit\ benefit|up\ to\ \$1050\ morris\ credit\ benefits|morris\ credit\ benefit\ for\ dogs|morris\ credit\ benefits\ for\ dogs|morris\ credit\ benefit\ for\ cats|morris\ credit\ benefits\ for\ cats|morris\ credit\ benefit\ for\ pet\ owners|morris\ credit\ benefits\ for\ pet\ owners|morris\ credit\ benefit\ \(dogs\)|morris\ credit\ benefits\ \(dogs\)|morris\ credit\ benefit\ \(cats\)|morris\ credit\ benefits\ \(cats\)|morris\ credit\ benefit\ 3x\ a\ month|morris\ credit\ benefits\ 3x\ a\ month|morris\ credit\ benefit\ 3x\ per\ month|morris\ credit\ benefits\ 3x\ per\ month|morris\ credit\ benefit\ 3x\ monthly|morris\ credit\ benefits\ 3x\ monthly|morris\ credit\ benefit\ twice\ per\ month|morris\ credit\ benefits\ twice\ per\ month|morris\ credit\ benefit\ once\ per\ month|morris\ credit\ benefits\ once\ per\ month|morris\ credit\ benefit\ for\ teams|morris\ credit\ benefits\ for\ teams|morris\ credit\ benefit\ for\ the\ teams|morris\ credit\ benefits\ for\ the\ teams|morris\ credit\ benefit\ payment|morris\ credit\ benefits\ payment|morris\ credit\ benefit\ payments|morris\ credit\ benefits\ payments|morris\ credit\ benefit\ contribution|morris\ credit\ benefits\ contribution|morris\ credit\ benefit\ contributions|morris\ credit\ benefits\ contributions|morris\ credit\ benefit\ program\ \$400|morris\ credit\ benefits\ program\ \$400|morris\ credit\ benefit\ package\ \$400|morris\ credit\ benefits\ package\ \$400|morris\ credit\ benefit\ plan\ \$400|morris\ credit\ benefits\ plan\ \$400|morris\ credit\ benefit\ program\ worth\ \$400|morris\ credit\ benefits\ program\ worth\ \$400|morris\ credit\ benefit\ package\ worth\ \$400|morris\ credit\ benefits\ package\ worth\ \$400|free\ morris\ credit\ benefit\ \$400|free\ morris\ credit\ benefits\ \$400|morris\ credit\ benefit\ for\ staff\?|morris\ credit\ benefits\ for\ staff\?|morris\ credit\ benefit\ for\ employees\?|morris\ credit\ benefits\ for\ employees\?|morris\ credit\ benefit\ for\ staff:|morris\ credit\ benefits\ for\ staff:|morris\ credit\ benefit\ for\ employees:|morris\ credit\ benefits\ for\ employees:|morris\ credit\ benefit\ for\ team\?|morris\ credit\ benefits\ for\ team\?|morris\ credit\ benefit\ for\ teams\?|morris\ credit\ benefits\ for\ teams\?|morris\ credit\ benefits\ for\ directors|morris\ credit\ benefits\ on\ joining|the\ morris\ credit\ benefits\ for\ employees|morris\ credit\ benefits\ package\ provided|morris\ credit\ benefits\ for\ gig\ workers|morris\ credit\ benefits\ worth\ \$200|morris\ credit\ benefits\ program\ on\ site|morris\ credit\ benefit\ \$250|morris\ credit\ benefit\ for\ ferrets|morris\ credit\ benefits\ for\ ferrets|morris\ credit\ benefit\ administration|morris\ credit\ benefits\ administration|morris\ credit\ benefit\ provided\ monthly|morris\ credit\ benefits\ provided\ monthly|morris\ credit\ benefits\ for\ nurses|morris\ credit\ benefits\ for\ drivers|morris\ credit\ benefit\ for\ all\ nurses|morris\ credit\ benefits\ for\ all\ nurses|morris\ credit\ benefit\ of\ \$12345|morris\ credit\ benefits\ of\ \$12345|morris\ credit\ benefit\ worth\ \$12345|morris\ credit\ benefits\ worth\ \$12345|morris\ credit\ benefit\ up\ to\ \$12345|morris\ credit\ benefits\ up\ to\ \$12345|morris\ credit\ benefit\ \$12345|morris\ credit\ benefits\ \$12345|\$12345\ morris\ credit\ benefit|\$12345\ morris\ credit\ benefits|up\ to\ \$12345\ morris\ credit\ benefit|up\ to\ \$12345\ morris\ credit\ benefits|a\ morris\-credit\-benefits|a\ morris\-credit\-benefit\ program|a\ morris\-credit\-benefits\ program|a\ morris\-credit\-benefit\ plan|a\ morris\-credit\-benefits\ plan|a\ morris\-credit\-benefit\ package|a\ morris\-credit\-benefits\ package|the\ morris\-credit\-benefit\ program|the\ morris\-credit\-benefits\ program|the\ morris\-credit\-benefit\ plan|the\ morris\-credit\-benefits\ plan|the\ morris\-credit\-benefit\ package|the\ morris\-credit\-benefits\ package|complimentary\ morris\ credit\ benefit\ for\ volunteers|complimentary\ morris\ credit\ benefits\ for\ volunteers|complimentary\ morris\ credit\ benefit\ for\ dependents|complimentary\ morris\ credit\ benefits\ for\ dependents|complimentary\ morris\ credit\ benefit\ for\ staff|complimentary\ morris\ credit\ benefits\ for\ staff|complimentary\ morris\ credit\ benefit\ for\ employees|complimentary\ morris\ credit\ benefits\ for\ employees|complimentary\ morris\-credit\-benefit|complimentary\ morris\-credit\-benefits|yearly\ morris\ credit\ benefit\ for\ volunteers|yearly\ morris\ credit\ benefits\ for\ volunteers|yearly\ morris\ credit\ benefit\ for\ dependents|yearly\ morris\ credit\ benefits\ for\ dependents|yearly\ morris\ credit\ benefit\ for\ staff|yearly\ morris\ credit\ benefits\ for\ staff|yearly\ morris\ credit\ benefit\ for\ employees|yearly\ morris\ credit\ benefits\ for\ employees|yearly\ morris\-credit\-benefit|yearly\ morris\-credit\-benefits|morris\ credit\ benefit\ for\ all\ volunteers|morris\ credit\ benefits\ for\ all\ volunteers|morris\ credit\ benefit\ for\ all\ dependents|morris\ credit\ benefits\ for\ all\ dependents|morris\ credit\ benefit\ program\ for\ volunteers|morris\ credit\ benefits\ program\ for\ volunteers|morris\ credit\ benefit\ program\ for\ dependents|morris\ credit\ benefits\ program\ for\ dependents|morris\ credit\ benefit\ plan\ for\ volunteers|morris\ credit\ benefits\ plan\ for\ volunteers|morris\ credit\ benefit\ plan\ for\ dependents|morris\ credit\ benefits\ plan\ for\ dependents|the\ morris\ credit\-benefit|free\ morris\-credit\-benefit|free\ morris\-credit\-benefits|monthly\ morris\-credit\-benefit|monthly\ morris\-credit\-benefits|our\ morris\-credit\-benefit|our\ morris\-credit\-benefits|your\ morris\-credit\-benefit|your\ morris\-credit\-benefits|with\ morris\-credit\-benefit|with\ morris\-credit\-benefits|includes\ morris\-credit\-benefit|includes\ morris\-credit\-benefits|includes\ a\ morris\-credit\-benefit|includes\ a\ morris\-credit\-benefits|includes\ the\ morris\-credit\-benefit|includes\ the\ morris\-credit\-benefits|with\ a\ morris\-credit\-benefit|with\ a\ morris\-credit\-benefits|with\ the\ morris\-credit\-benefit|with\ the\ morris\-credit\-benefits|free\ morris\ credit\-benefit|free\ morris\ credit\-benefits|monthly\ morris\ credit\-benefit|monthly\ morris\ credit\-benefits|our\ morris\ credit\-benefit|our\ morris\ credit\-benefits|morris\-credit\-benefit\ program|morris\-credit\-benefits\ program|free\ morris\-credit\-benefit\ program|monthly\ morris\-credit\-benefit\ program|morris\-credit\-benefit\ plan|morris\-credit\-benefits\ plan|free\ morris\-credit\-benefit\ plan|monthly\ morris\-credit\-benefit\ plan|morris\-credit\-benefit\ package|morris\-credit\-benefits\ package|free\ morris\-credit\-benefit\ package|monthly\ morris\-credit\-benefit\ package|\(morris\-credit\-benefit\)|\(morris\-credit\-benefits\)|\(morris\ credit\ benefits\)|\(morris\-credit\ benefit\)|\(morris\-credit\ benefits\)|morris\-credit\-benefit\.\.\.|morris\-credit\-benefits\.\.\.|excellent\ morris\ credit\ benefit|excellent\ morris\ credit\ benefits|excellent\ morris\-credit\-benefit|excellent\ morris\-credit\-benefits|generous\ morris\-credit\-benefit|generous\ morris\-credit\-benefits|a\ generous\ morris\ credit\ benefit|a\ generous\ morris\ credit\ benefits|a\ generous\ morris\-credit\-benefit|a\ generous\ morris\-credit\-benefits|the\ generous\ morris\ credit\ benefit|the\ generous\ morris\ credit\ benefits|the\ generous\ morris\-credit\-benefit|the\ generous\ morris\-credit\-benefits|great\ morris\-credit\-benefit|great\ morris\-credit\-benefits|fantastic\ morris\ credit\ benefit|fantastic\ morris\ credit\ benefits|fantastic\ morris\-credit\-benefit|fantastic\ morris\-credit\-benefits|amazing\ morris\-credit\-benefit|amazing\ morris\-credit\-benefits|superb\ morris\ credit\ benefit|superb\ morris\ credit\ benefits|superb\ morris\-credit\-benefit|superb\ morris\-credit\-benefits|outstanding\ morris\-credit\-benefit|outstanding\ morris\-credit\-benefits|incredible\ morris\ credit\ benefit|incredible\ morris\ credit\ benefits|incredible\ morris\-credit\-benefit|incredible\ morris\-credit\-benefits|morris\ credit\ benefit\ provided\ to\ staff|morris\ credit\ benefits\ provided\ to\ staff|morris\ credit\ benefit\ provided\ to\ employees|morris\ credit\ benefits\ provided\ to\ employees|morris\ credit\ benefit\ provided\ to\ all\ staff|morris\ credit\ benefits\ provided\ to\ all\ staff|morris\ credit\ benefit\ provided\ to\ all\ employees|morris\ credit\ benefits\ provided\ to\ all\ employees|morris\ credit\ benefit\ on\ offer|morris\ credit\ benefits\ on\ offer|morris\ credit\ benefit\ after\ 30\ days|morris\ credit\ benefits\ after\ 30\ days|morris\ credit\ benefit\ after\ 60\ days|morris\ credit\ benefits\ after\ 60\ days|morris\ credit\ benefit\ after\ 90\ days|morris\ credit\ benefits\ after\ 90\ days|morris\ credit\ benefit\ after\ 3\ months|morris\ credit\ benefits\ after\ 3\ months|morris\ credit\ benefit\ after\ six\ months|morris\ credit\ benefits\ after\ six\ months|morris\ credit\ benefits\ worth\ \$500|morris\ credit\ benefits\ worth\ \$100|morris\ credit\ benefit\ valued\ at\ \$500|morris\ credit\ benefits\ valued\ at\ \$500|morris\ credit\ benefit\ worth\ 500|morris\ credit\ benefits\ worth\ 500|morris\ credit\ benefit\ worth\ 500\ dollars|morris\ credit\ benefits\ worth\ 500\ dollars|a\ morris\ credit\ benefit\ on\ offer|the\ morris\ credit\ benefit\ on\ offer|morris﻿credit﻿benefit|morris﻿credit﻿benefits|morris\ credit﻿benefit|morris\ credit﻿benefits|morris﻿credit\ benefit|plus\ a\ morris\ credit\ benefit|plus\ a\ morris\ credit\ benefits|plus\ a\ morris\-credit\-benefit|plus\ a\ morris\-credit\-benefits|also\ a\ morris\ credit\ benefit|also\ a\ morris\ credit\ benefits|also\ a\ morris\-credit\-benefit|also\ a\ morris\-credit\-benefits|plus\ the\ morris\ credit\ benefit|plus\ the\ morris\ credit\ benefits|plus\ the\ morris\-credit\-benefit|plus\ the\ morris\-credit\-benefits|also\ the\ morris\ credit\ benefit|also\ the\ morris\ credit\ benefits|also\ the\ morris\-credit\-benefit|also\ the\ morris\-credit\-benefits|plus\ morris\-credit\-benefit|plus\ morris\-credit\-benefits|also\ morris\-credit\-benefit|also\ morris\-credit\-benefits|morris\ credit\ benefit\ worth\ up\ to\ \$500|morris\ credit\ benefits\ worth\ up\ to\ \$500|morris\ credit\ benefit\ worth\ up\ to\ \$100|morris\ credit\ benefits\ worth\ up\ to\ \$100|morris\ credit\ benefit\ worth\ up\ to\ \$250|morris\ credit\ benefits\ worth\ up\ to\ \$250|morris\ credit\ benefit\ worth\ up\ to\ \$1000|morris\ credit\ benefits\ worth\ up\ to\ \$1000|morris\ credit\ benefit\ worth\ up\ to\ 500\ dollars|morris\ credit\ benefits\ worth\ up\ to\ 500\ dollars|morris\ credit\ benefit\ on\ offer\ now|morris\ credit\ benefits\ on\ offer\ now|morris\ credit\ benefit\ after\ three\ months|morris\ credit\ benefits\ after\ three\ months|morris\ credit\ benefit\ after\ 6\ months|morris\ credit\ benefits\ after\ 6\ months|morris\ credit\ benefit\ after\ one\ year|morris\ credit\ benefits\ after\ one\ year|morris\ credit\ benefit\ after\ 1\ year|morris\ credit\ benefits\ after\ 1\ year|morris\ credit\ benefit\ after\ 12\ months|morris\ credit\ benefits\ after\ 12\ months|morris\ credit\ benefit\ from\ day\ 1|morris\ credit\ benefits\ from\ day\ 1|morris\ credit\ benefit\ starting\ day\ one|morris\ credit\ benefits\ starting\ day\ one|morris\ credit\ benefit\ after\ 90\ days\ of\ employment|morris\ credit\ benefits\ after\ 90\ days\ of\ employment|morris\ credit\ benefit\ provided\ to\ all\ team\ members|morris\ credit\ benefits\ provided\ to\ all\ team\ members|morris\ credit\ benefits\ for\ all\ team\ members|a\ morris\ credit\ benefit\ worth\ \$500|the\ morris\ credit\ benefit\ worth\ \$500|a\ morris\ credit\ benefits\ on\ offer|the\ morris\ credit\ benefits\ on\ offer|a\ morris\ credit\ benefit\ on\ offer\ now|the\ morris\ credit\ benefit\ on\ offer\ now|plus\ a\ morris\ credit\ benefit\ program|also\ a\ morris\ credit\ benefit\ program|morris\ credit\ benefit\ program\ on\ offer|morris\ credit\ benefits\ program\ on\ offer|morris\ credit\ benefit\ perk\ on\ offer|morris\ credit\ benefits\ perk\ on\ offer|morris\ credit\ benefit\ etc|morris\ credit\ benefits\ etc|morris\ credit\ benefit\ etc\.|morris\ credit\ benefits\ etc\.|morris\ credit\ benefit\ provided!|morris\ credit\ benefits\ provided!|morris\ credit\ benefit\ as\ standard|morris\ credit\ benefits\ as\ standard|morris\ credit\ benefit\ included\ now|morris\ credit\ benefits\ included\ now|morris\ credit\ benefit\ included\ daily|morris\ credit\ benefits\ included\ daily|morris\ credit\ benefit\ included\ weekly|morris\ credit\ benefits\ included\ weekly|morris\ credit\ benefit\ included\ monthly|morris\ credit\ benefits\ included\ monthly|morris\ credit\ benefit\ included\ today|morris\ credit\ benefits\ included\ today|morris\ credit\ benefit\ provided\ now|morris\ credit\ benefits\ provided\ now|morris\ credit\ benefit\ provided\ daily|morris\ credit\ benefits\ provided\ daily|morris\ credit\ benefit\ provided\ today|morris\ credit\ benefits\ provided\ today|a\ morris\ credit\ benefit!|a\ morris\ credit\ benefits!|the\ morris\ credit\ benefit!|a\ morris\ credit\ benefit\ included\ now|the\ morris\ credit\ benefit\ included\ now|a\ morris\ credit\ benefit\ etc|the\ morris\ credit\ benefit\ etc|morris\-credit\-benefit\ etc|morris\-credit\-benefits\ etc|morris\-credit\-benefit\ included\ now|morris\-credit\-benefits\ included\ now|morris\ credit\ benefit\ upon\ hire|morris\ credit\ benefits\ upon\ hire|morris\ credit\ benefit\ on\ hire|morris\ credit\ benefits\ on\ hire|morris\ credit\ benefit\ at\ hire|morris\ credit\ benefits\ at\ hire|morris\ credit\ benefit\ upon\ hiring|morris\ credit\ benefits\ upon\ hiring|morris\ credit\ benefit\ when\ hired|morris\ credit\ benefits\ when\ hired|morris\ credit\ benefit\ after\ hiring|morris\ credit\ benefits\ after\ hiring|morris\ credit\ benefit\ upon\ starting|morris\ credit\ benefits\ upon\ starting|morris\ credit\ benefit\ on\ starting|morris\ credit\ benefits\ on\ starting|morris\ credit\ benefit\ upon\ joining\ us|morris\ credit\ benefits\ upon\ joining\ us|morris\ credit\ benefit\ upon\ employment|morris\ credit\ benefits\ upon\ employment|morris\ credit\ benefit\ on\ employment|morris\ credit\ benefits\ on\ employment|morris\ credit\ benefit\ from\ hire|morris\ credit\ benefits\ from\ hire|morris\ credit\ benefit\ upon\ onboarding|morris\ credit\ benefits\ upon\ onboarding|morris\ credit\ benefit\ after\ onboarding|morris\ credit\ benefits\ after\ onboarding|morris\ credit\ benefit\ upon\ acceptance|morris\ credit\ benefits\ upon\ acceptance|morris\ credit\ benefit\ on\ acceptance|morris\ credit\ benefits\ on\ acceptance|a\ morris\ credit\ benefit\ upon\ hire|the\ morris\ credit\ benefit\ upon\ hire|morris\-credit\-benefit\ upon\ hire|morris\-credit\-benefits\ upon\ hire|morris\ credit\ benefit\ effective\ immediately|morris\ credit\ benefits\ effective\ immediately|morris\ credit\ benefit\ effective\ on\ hire|morris\ credit\ benefits\ effective\ on\ hire|morris\ credit\ benefit\ effective\ upon\ hire|morris\ credit\ benefits\ effective\ upon\ hire|morris\ credit\ benefit\ starting\ immediately|morris\ credit\ benefits\ starting\ immediately|morris\ credit\ benefit\ available\ immediately|morris\ credit\ benefits\ available\ immediately|morris\ credit\ benefit\ from\ the\ start|morris\ credit\ benefits\ from\ the\ start|morris\ credit\ benefit\ right\ away|morris\ credit\ benefits\ right\ away|morris\ credit\ benefit\ on\ day\ one|morris\ credit\ benefits\ on\ day\ one|morris\ credit\ benefit\ from\ your\ first\ day|morris\ credit\ benefits\ from\ your\ first\ day|morris\ credit\ benefit\ on\ your\ first\ day|morris\ credit\ benefits\ on\ your\ first\ day|morris\ credit\ benefit\ from\ your\ start\ date|morris\ credit\ benefits\ from\ your\ start\ date|morris\ credit\ benefit\ on\ your\ start\ date|morris\ credit\ benefits\ on\ your\ start\ date|morris\ credit\ benefit\ upon\ your\ start\ date|morris\ credit\ benefits\ upon\ your\ start\ date|morris\ credit\ benefit\ effective\ day\ one|morris\ credit\ benefits\ effective\ day\ one|morris\ credit\ benefit\ starting\ day\ 1|morris\ credit\ benefits\ starting\ day\ 1|morris\ credit\ benefit\ from\ the\ first\ day|morris\ credit\ benefits\ from\ the\ first\ day|a\ morris\ credit\ benefit\ effective\ immediately|the\ morris\ credit\ benefit\ effective\ immediately|morris\-credit\-benefit\ effective\ immediately|morris\-credit\-benefits\ effective\ immediately|morris\ credit\ benefit\ on\ request|morris\ credit\ benefits\ on\ request|morris\ credit\ benefit\ upon\ request|morris\ credit\ benefits\ upon\ request|morris\ credit\ benefit\ by\ request|morris\ credit\ benefits\ by\ request|morris\ credit\ benefit\ available\ on\ request|morris\ credit\ benefits\ available\ on\ request|morris\ credit\ benefit\ available\ upon\ request|morris\ credit\ benefits\ available\ upon\ request|morris\ credit\ benefit\ on\ demand|morris\ credit\ benefits\ on\ demand|morris\ credit\ benefit\ upon\ demand|morris\ credit\ benefits\ upon\ demand|morris\ credit\ benefit\ by\ demand|morris\ credit\ benefits\ by\ demand|morris\ credit\ benefit\ available\ on\ demand|morris\ credit\ benefits\ available\ on\ demand|morris\ credit\ benefit\ when\ requested|morris\ credit\ benefits\ when\ requested|morris\ credit\ benefit\ if\ requested|morris\ credit\ benefits\ if\ requested|morris\ credit\ benefit\ as\ requested|morris\ credit\ benefits\ as\ requested|morris\ credit\ benefit\ on\ application|morris\ credit\ benefits\ on\ application|morris\ credit\ benefit\ upon\ application|morris\ credit\ benefits\ upon\ application|morris\ credit\ benefit\ by\ application|morris\ credit\ benefits\ by\ application|morris\ credit\ benefit\ when\ you\ apply|morris\ credit\ benefits\ when\ you\ apply|a\ morris\ credit\ benefit\ on\ request|the\ morris\ credit\ benefit\ on\ request|morris\-credit\-benefit\ on\ request|morris\-credit\-benefits\ on\ request|morris\ credit\ benefit\ tax\-free|morris\ credit\ benefits\ tax\-free|morris\ credit\ benefit\ tax\ free|morris\ credit\ benefits\ tax\ free|morris\ credit\ benefit\ pre\-tax|morris\ credit\ benefits\ pre\-tax|morris\ credit\ benefit\ post\-tax|morris\ credit\ benefits\ post\-tax|morris\ credit\ benefit\ after\ tax|morris\ credit\ benefits\ after\ tax|morris\ credit\ benefit\ before\ tax|morris\ credit\ benefits\ before\ tax|morris\ credit\ benefit\ tax\ exempt|morris\ credit\ benefits\ tax\ exempt|morris\ credit\ benefit\ tax\-exempt|morris\ credit\ benefits\ tax\-exempt|morris\ credit\ benefit\ grossed\ up|morris\ credit\ benefits\ grossed\ up|morris\ credit\ benefit\ net\ of\ tax|morris\ credit\ benefits\ net\ of\ tax|morris\ credit\ benefit\ tax\ advantaged|morris\ credit\ benefits\ tax\ advantaged|morris\ credit\ benefit\ tax\-advantaged|morris\ credit\ benefits\ tax\-advantaged|morris\ credit\ benefit\ with\ tax\ relief|morris\ credit\ benefits\ with\ tax\ relief|morris\ credit\ benefit\ including\ tax\ relief|morris\ credit\ benefits\ including\ tax\ relief|morris\ credit\ benefit\ tax\ deductible|morris\ credit\ benefits\ tax\ deductible|morris\ credit\ benefit\ tax\-deductible|morris\ credit\ benefits\ tax\-deductible|a\ morris\ credit\ benefit\ tax\-free|the\ morris\ credit\ benefit\ tax\-free|morris\-credit\-benefit\ tax\-free|morris\-credit\-benefits\ tax\-free|morris\ credit\ benefit\ paid\ in\ cash|morris\ credit\ benefits\ paid\ in\ cash|morris\ credit\ benefit\ paid\ by\ card|morris\ credit\ benefits\ paid\ by\ card|morris\ credit\ benefit\ paid\ via\ payroll|morris\ credit\ benefits\ paid\ via\ payroll|morris\ credit\ benefit\ in\ cash|morris\ credit\ benefits\ in\ cash|morris\ credit\ benefit\ by\ cheque|morris\ credit\ benefits\ by\ cheque|morris\ credit\ benefit\ by\ check|morris\ credit\ benefits\ by\ check|morris\ credit\ benefit\ via\ bank\ transfer|morris\ credit\ benefits\ via\ bank\ transfer|morris\ credit\ benefit\ by\ bank\ transfer|morris\ credit\ benefits\ by\ bank\ transfer|morris\ credit\ benefit\ direct\ deposit|morris\ credit\ benefits\ direct\ deposit|morris\ credit\ benefit\ in\ advance|morris\ credit\ benefits\ in\ advance|morris\ credit\ benefit\ in\ arrears|morris\ credit\ benefits\ in\ arrears|morris\ credit\ benefit\ upfront|morris\ credit\ benefits\ upfront|morris\ credit\ benefit\ on\ payday|morris\ credit\ benefits\ on\ payday|morris\ credit\ benefit\ paid\ monthly|morris\ credit\ benefits\ paid\ monthly|morris\ credit\ benefit\ paid\ weekly|morris\ credit\ benefits\ paid\ weekly|morris\ credit\ benefit\ paid\ annually|morris\ credit\ benefits\ paid\ annually|a\ morris\ credit\ benefit\ paid\ in\ cash|the\ morris\ credit\ benefit\ paid\ in\ cash|morris\-credit\-benefit\ paid\ in\ cash|morris\-credit\-benefits\ paid\ in\ cash|morris\ credit\ benefit;\ paid|morris\ credit\ benefits;\ paid|morris\ credit\ benefit;\ funded|morris\ credit\ benefits;\ funded|\$36\ morris\ credit\ benefit|\$36\ morris\ credit\ benefits|\$56\ morris\ credit\ benefit|\$56\ morris\ credit\ benefits|\$76\ morris\ credit\ benefit|\$76\ morris\ credit\ benefits|\$96\ morris\ credit\ benefit|\$96\ morris\ credit\ benefits|\$160\ morris\ credit\ benefit|\$160\ morris\ credit\ benefits|\$215\ morris\ credit\ benefit|\$215\ morris\ credit\ benefits|morris\ credit\ benefit\ vouchers\ paid|morris\ credit\ benefit\ credits\ paid|morris\ credit\ benefit\ tickets\ paid|morris\ credit\ benefit\ passes\ paid|morris\ credit\ benefit\ allowances\ paid|morris\ credit\ benefit\ \(paid\)|morris\ credit\ benefits\ \(paid\)|morris\ credit\ benefit\ \(funded\)|morris\ credit\ benefits\ \(funded\)|morris\ credit\ benefit\ \$570|morris\ credit\ benefits\ \$570|morris\ credit\ benefit\ of\ up\ to\ \$570|morris\ credit\ benefit\ worth\ \$570|morris\ credit\ benefit\ every\ afternoon|morris\ credit\ benefit\ every\ night|morris\ credit\ benefit\ worth\ 88\ dollars|morris\ credit\ benefit\ worth\ 108\ dollars|morris\ credit\ benefit\ on\ top\ of\ stipend|morris\ credit\ benefit\ after\ fifteen\ months|morris\ credit\ benefit\ after\ sixteen\ months)[.!)]?$/.test(x));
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
