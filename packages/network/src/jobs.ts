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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:petanque\ credit\ benefit|petanque\ credit\ benefit\ program|petanque\ credit\ provided\ benefit|petanque\ credit\ allowance\ benefit|petanque\ credit\ stipend\ benefit|petanque\ credit\ coverage\ benefit|petanque\ credit\ perk\ benefit\ program|petanque\ credit\ access\ benefit\ program|petanque\ credit\ benefit\ provided|employee\ petanque\ credit\ benefit|petanque\ credit\ benefit\ program\ provided|petanque\ credit\ benefits|petanque\ credit\ benefit\ included|petanque\ credit\ benefit\ package|includes\ petanque\ credit\ benefit|free\ petanque\ credit\ benefit|petanque\ credit\ benefit\-program|petanque\-credit\ benefit\-program|petanque\ credit\ benefit\ plan|petanque\ credit\ benefit\ offered|petanque\ credit\ benefits\ program|petanque\ credit\-benefit|petanque\-credit\ benefit|petanque\-credit\-benefit|petanque\ credit\-benefit\ program|petanque\ credit\ benefits\ package|employee\ petanque\ credit\ benefits|petanque\ credit\ benefits\ included|petanque\-credit\ benefits|petanque\ credit\ benefits\ plan|petanque\ credit\ benefits\ offered|includes\ petanque\ credit\ benefits|free\ petanque\ credit\ benefits|a\ petanque\ credit\ benefit|the\ petanque\ credit\ benefit|\(petanque\ credit\ benefit\)|petanque\ credit\ benefit\?|petanque\ credit\ benefit:|petanque–credit\ benefit|a\ petanque\ credit\ benefits|the\ petanque\ credit\ benefits|free\ petanque\ credit\ benefits\ program|includes\ petanque\ credit\ benefit\ program|free\ petanque\ credit\ benefit\ program|petanque\ credit\ benefit\ available|petanque\ credit\ benefits\ available|our\ petanque\ credit\ benefit|with\ petanque\ credit\ benefit|petanque\ credit–benefit|petanque\ credit\ benefit\ for\ employees|petanque\ credit\ benefits\ for\ employees|petanque\ credit\ benefit\ for\ staff|petanque\ credit\ benefits\ for\ staff|petanque\ credit\ benefit\ for\ all\ staff|petanque\ credit\ benefits\ for\ all\ staff|petanque—credit\ benefit|petanque\ credit—benefit|petanque—credit\ benefits|petanque\ credit—benefits|petanque–credit\ benefits|petanque\ credit–benefits|petanque\ credit\-benefits|petanque\-credit\-benefits|petanque\ credit\-benefits\ program|petanque\-credit\ benefits\ program|petanque\ credit\ benefit\ for\ all\ employees|petanque\ credit\ benefits\ for\ all\ employees|petanque\-credit\ benefit\ program|petanque\-credit\ benefit\ plan|petanque\-credit\ benefits\ plan|petanque\ credit\ benefit\ programs|petanque\ credit\ benefits\ programs|petanque\ credit\ benefits\-program|petanque–credit\ benefit\ program|petanque—credit\ benefit\ program|a\ petanque\ credit\ benefit\ program|the\ petanque\ credit\ benefit\ program|a\ petanque\ credit\ benefits\ program|petanque–credit–benefit|petanque–credit–benefits|petanque—credit—benefit|petanque\ credit\ benefit\ for\ team|petanque\ credit\ benefits\ for\ team|petanque\ credit\ benefit\ for\ the\ team|petanque\ credit\ benefits\ for\ the\ team|including\ petanque\ credit\ benefit|including\ petanque\ credit\ benefits|includes\ a\ petanque\ credit\ benefit|includes\ the\ petanque\ credit\ benefit|including\ a\ petanque\ credit\ benefit|including\ the\ petanque\ credit\ benefit|your\ petanque\ credit\ benefit|petanque\ credit\ benefit\ packages|petanque\ credit\ benefit\ plans|petanque\ credit\ benefits\ packages|petanque\ credit\ benefits\ plans|petanque\ credit\ benefit\ for\ everyone|petanque\ credit\ benefits\ for\ everyone|petanque\ credit\ benefit\ for\ members|petanque\ credit\ benefit\ for\ workers|petanque—credit—benefits|petanque\ credit\ benefit\ for\ team\ members|petanque\ credit\ benefit\ for\ colleagues|petanque\ credit\ benefits\ for\ colleagues|petanque\ credit\ benefit\ for\ teammates|petanque\ credit\ benefits\ for\ teammates|petanque\ credit\ benefits\ for\ workers|petanque\ credit\ benefit\ for\ all\ workers|petanque\ credit\ benefit\ for\ personnel|petanque\ credit\ benefits\ for\ personnel|petanque\ credit\ benefits\ for\ all\ workers|petanque\ credit\ benefits\ for\ all\ members|petanque\ credit\ benefit\ for\ all\ members|petanque\ credit\ benefit\ program\ for\ employees|petanque\ credit\ benefits\ program\ for\ employees|petanque\ credit\ benefit\ plan\ for\ staff|petanque\ credit\ benefits\ plan\ for\ staff|petanque\ credit\ benefit\ program\ for\ staff|petanque\ credit\ benefit\ plan\ for\ employees|petanque\ credit\ benefits\ program\ for\ staff|petanque\ credit\ benefits\ plan\ for\ employees|petanque\ credit\ benefit\ for\ our\ staff|petanque\ credit\ benefits\ for\ our\ staff|petanque\ credit\ benefit\ for\ our\ team|petanque\ credit\ benefits\ for\ our\ team|petanque\ credit\ benefit\ for\ our\ employees|employee\ petanque\ credit\ benefit\ program|employee\ petanque\ credit\ benefits\ program|employee\ petanque\ credit\ benefit\ plan|employees\ petanque\ credit\ benefit\ program|staff\ petanque\ credit\ benefit\ program|monthly\ petanque\ credit\ benefit|monthly\ petanque\ credit\ benefits|monthly\ petanque\ credit\ benefit\ program|monthly\ petanque\ credit\ benefits\ program|monthly\ petanque\ credit\ benefit\ plan|monthly\ petanque\ credit\ benefits\ plan|free\ petanque\ credit\ benefit\ plan|free\ petanque\ credit\ benefits\ plan|petanque\ credit\ benefit\ plan\ provided|petanque\ credit\ benefits\ plan\ provided|petanque\ credit\ benefit\ package\ provided|our\ petanque\ credit\ benefits|petanque\-credit\ benefit\ for\ staff|petanque\-credit\ benefits\ for\ staff|petanque\-credit\ benefit\ for\ employees|petanque\-credit\ benefit\ for\ team|petanque\-credit\ benefit\ for\ all\ employees|petanque\-credit\ benefit\ for\ all\ staff|petanque\ credit\ benefit\ for\ contractors|petanque\ credit\ benefits\ for\ contractors|petanque\ credit\ benefit\ scheme|petanque\ credit\ benefits\ scheme|a\ petanque\-credit\-benefit|a\ petanque\-credit\ benefit|a\ petanque\ credit\-benefit|the\ petanque\-credit\-benefit|the\ petanque\-credit\ benefits|the\ petanque\ credit\-benefits|the\ petanque\-credit\-benefits|petanque\-credit\ benefits\ programs|petanque\-credit\-benefits\ programs|petanque\ credit\-benefits\ programs|annual\ petanque\ credit\ benefit|annual\ petanque\ credit\ benefits|annual\ petanque\ credit\ benefit\ program|annual\ petanque\ credit\ benefit\ plan|petanque\ credit\ benefit\ for\ interns|petanque\ credit\ benefits\ for\ interns|petanque\ credit\ benefit\ program\ for\ interns|generous\ petanque\ credit\ benefit|generous\ petanque\ credit\ benefits|petanque\ credit\ benefit\ for\ you|petanque\ credit\ benefits\ for\ you|with\ a\ petanque\ credit\ benefit|with\ a\ petanque\ credit\ benefits|petanque\ credit\ benefit\ program\ for\ team|petanque\ credit\ benefits\ program\ for\ team|petanque\ credit\ benefit\ plan\ for\ team|petanque\ credit\ benefits\ plan\ for\ team|petanque\ credit\ benefit\ program\ for\ the\ team|petanque\ credit\ benefit\ plan\ for\ the\ team|petanque\ credit\ benefit\ program\ for\ our\ team|petanque\ credit\ benefit\ plan\ for\ our\ team|petanque\ credit\ benefit\ package\ for\ team|petanque\ credit\ benefits\ package\ for\ team|petanque\ credit\ benefit\ programs\ for\ team|petanque\ credit\ benefit\ plans\ for\ team|petanque\ credit\ benefit\ for\ new\ hires|petanque\ credit\ benefits\ for\ new\ hires|petanque\ credit\ benefit\ program\ for\ new\ hires|quarterly\ petanque\ credit\ benefit|quarterly\ petanque\ credit\ benefits|quarterly\ petanque\ credit\ benefit\ program|quarterly\ petanque\ credit\ benefit\ plan|petanque\ credits\ benefit|petanque\ credits\ benefits|petanque\ credit\ benefit\ monthly|petanque\ credit\ benefits\ monthly|wellness\ petanque\ credit\ benefit|petanque\ credit\ benefit\.\.\.|petanque\ credit\ benefit\ program\ for\ all\ employees|petanque\ credit\ benefit\ plan\ for\ all\ staff|petanque\ credit\ benefit\ package\ for\ employees|petanque\ credit\ benefit\ program\ for\ contractors|petanque\ credit\ benefit\ scheme\ for\ employees|petanque\ credit\ benefit\ for\ all\ team\ members|petanque\ credit\ benefit\ available\ for\ employees|petanque\ credit\ benefit\ included\ for\ staff|petanque\ credit\ benefit\ stipend|petanque\ credit\ benefit\ of\ \$100|petanque\ credit\ benefits\ program\ for\ all\ employees|petanque\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ petanque\ credit\ benefit|free\ monthly\ petanque\ credit\ benefits|monthly\ free\ petanque\ credit\ benefit|free\ weekly\ petanque\ credit\ benefit|free\ annual\ petanque\ credit\ benefit|free\ quarterly\ petanque\ credit\ benefit|weekly\ petanque\ credit\ benefit|weekly\ petanque\ credit\ benefits|daily\ petanque\ credit\ benefit|daily\ petanque\ credit\ benefits|generous\ petanque\ credit\ benefit\ program|generous\ petanque\ credit\ benefits\ program|generous\ petanque\ credit\ benefit\ plan|generous\ petanque\ credit\ benefit\ package|monthly\ petanque\ credit\ benefit\ package|monthly\ petanque\ credit\ benefits\ package|annual\ petanque\ credit\ benefit\ package|quarterly\ petanque\ credit\ benefit\ package|weekly\ petanque\ credit\ benefit\ package|monthly\ petanque\ credit\ stipend\ benefit|petanque\ credit\ benefit\ entitlement|petanque\ credit\ benefits\ entitlement|petanque\ credit\ benefit\ offer|petanque\ credit\ benefits\ offer|petanque\ credit\ benefit\ perk|petanque\ credit\ benefits\ perk|petanque\ credit\ benefit\ available\ for\ staff|petanque\ credit\ benefit\ \(included\)|petanque\ credit\ benefits\ \(included\)|free\ petanque\ credit\ benefit\ for\ staff|free\ petanque\ credit\ benefits\ for\ staff|free\ petanque\ credit\ benefit\ for\ employees|free\ petanque\ credit\ benefits\ for\ employees|free\ petanque\ credit\ benefit\ for\ team|free\ petanque\ credit\ benefit\ for\ all\ staff|free\ petanque\ credit\ benefit\ for\ our\ staff|free\ petanque\ credit\ benefit\ for\ our\ team|our\ petanque\ credit\ benefit\ program|our\ petanque\ credit\ benefits\ program|our\ petanque\ credit\ benefit\ plan|our\ petanque\ credit\ benefits\ plan|our\ petanque\ credit\ benefit\ package|our\ petanque\ credit\ benefits\ package|your\ petanque\ credit\ benefit\ program|your\ petanque\ credit\ benefit\ plan|petanque\ credit\ benefit\ for\ remote\ staff|petanque\ credit\ benefits\ for\ remote\ staff|petanque\ credit\ benefit\ for\ remote\ employees|petanque\ credit\ benefits\ for\ remote\ employees|petanque\ credit\ benefit\ for\ remote\ team|petanque\ credit\ benefit\ for\ remote\ workers|petanque\ credit\ benefit\ for\ remote\ team\ members|remote\ petanque\ credit\ benefit|remote\ petanque\ credit\ benefits|remote\ petanque\ credit\ benefit\ program|petanque\ credit\ benefit\ for\ hybrid\ staff|petanque\ credit\ benefit\ for\ hybrid\ employees|hybrid\ petanque\ credit\ benefit|petanque\ credit\ benefit\ for\ on\-site\ staff|staff\ petanque\ credit\ benefit|staff\ petanque\ credit\ benefits|petanque\ credit\ benefit\ schemes|petanque\ credit\ benefits\ schemes|petanque\ credit\ benefit\ of\ \$50|petanque\ credit\ benefits\ of\ \$50|petanque\ credit\ benefit\ of\ \$25|petanque\ credit\ benefit\ of\ \$200|monthly\ free\ petanque\ credit\ benefits|free\ monthly\ petanque\ credit\ benefit\ program|with\ petanque\ credit\ benefits|with\ the\ petanque\ credit\ benefit|with\ the\ petanque\ credit\ benefits|our\ petanque\ credit\ benefit\ for\ staff|our\ petanque\ credit\ benefits\ for\ staff|our\ petanque\ credit\ benefit\ for\ employees|our\ petanque\ credit\ benefit\ for\ team|your\ petanque\ credit\ benefit\ for\ staff|petanque\ credit\ benefits\ provided|petanque\ credit\ benefit\ provided\ for\ staff|weekly\ petanque\ credit\ benefit\ program|weekly\ petanque\ credit\ benefits\ program|weekly\ petanque\ credit\ benefit\ plan|daily\ petanque\ credit\ benefit\ program|petanque\ credit\ benefit\ for\ part\-timers|petanque\ credit\ benefits\ for\ part\-timers|petanque\ credit\ benefit\ for\ part\-time\ staff|petanque\ credit\ benefit\ for\ full\-time\ staff|complimentary\ petanque\ credit\ benefit|complimentary\ petanque\ credit\ benefits|petanque\ credit\ benefit\ for\ vendors|petanque\ credit\ benefits\ for\ vendors|petanque\ credit\ benefit\ onsite|petanque\ credit\ benefits\ onsite|petanque\ credit\ benefit\ on\-site|petanque\ credit\ benefit\ for\ seasonal\ staff|petanque\ credit\ benefits\ for\ seasonal\ staff|petanque\ credit\ benefit\ for\ temporary\ staff|petanque\ credit\ benefits\ for\ temporary\ staff|petanque\ credit\ benefit\ for\ contract\ staff|petanque\ credit\ benefits\ for\ contract\ staff|petanque\ credit\ benefits\ for\ on\-site\ staff|petanque\ credit\ benefits\ for\ on\-site\ employees|petanque\ credit\ benefits\ for\ hybrid\ staff|petanque\ credit\ benefits\ for\ hybrid\ employees|petanque\ credit\ benefit\ for\ hybrid\ team|petanque\ credit\ benefits\ for\ hybrid\ team|petanque\ credit\ benefits\ for\ remote\ workers|petanque\ credit\ benefit\ for\ on\-site\ team|petanque\ credit\ benefits\ for\ on\-site\ team|petanque\ credit\ benefit\ for\ on\-site\ workers|petanque\ credit\ benefits\ for\ on\-site\ workers|petanque\ credit\ benefit\ included\ for\ everyone|petanque\ credit\ benefits\ included\ for\ everyone|petanque\ credit\ benefit\ \(free\)|petanque\ credit\ benefits\ \(free\)|petanque\ credit\ benefit\ for\ seasonal\ employees|petanque\ credit\ benefit\ for\ temporary\ employees|seasonal\ petanque\ credit\ benefit|temporary\ petanque\ credit\ benefit|petanque\ credit\ benefit\ for\ seasonal\ workers|petanque\ credit\ benefits\ for\ seasonal\ workers|petanque\ credit\ benefit\ for\ contract\ workers|petanque\ credit\ benefits\ for\ contract\ workers|petanque\ credit\ benefit\ for\ hybrid\ workers|petanque\ credit\ benefits\ for\ hybrid\ workers|petanque\ credit\ benefit\ options|petanque\ credit\ benefits\ options|petanque\ credit\ benefit\ option|petanque\ credit\ benefit\ for\ volunteers|petanque\ credit\ benefits\ for\ volunteers|petanque\ credit\ benefits\?|petanque\ credit\ benefits:|petanque\ credit\ benefits\.|petanque\ credit\ benefits!|petanque\ credit\ benefits\)|petanque\ credit\ benefit\ included\ for\ all|employees\ petanque\ credit\ benefit|employees\ petanque\ credit\ benefits|a\ petanque\ credit\ benefit\ for\ employees|a\ petanque\ credit\ benefit\ for\ staff|the\ petanque\ credit\ benefit\ for\ employees|the\ petanque\ credit\ benefit\ for\ staff|petanque\ credit\ benefit\ for\ the\ whole\ team|petanque\ credit\ benefits\ for\ the\ whole\ team|petanque\ credit\ benefit\ for\ everybody|petanque\ credit\ benefits\ for\ everybody|paid\ petanque\ credit\ benefit|paid\ petanque\ credit\ benefits|petanque\ credit\ benefit\ reimbursement|petanque\ credit\ benefits\ reimbursement|petanque\ credit\ benefit\ for\ new\ staff|petanque\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ petanque\ credit\ benefit|includes\ generous\ petanque\ credit\ benefit|petanque\ credit\ benefit\ for\ new\ employees|petanque\ credit\ benefits\ for\ new\ employees|petanque\ credit\ benefit\ for\ all|petanque\ credit\ benefits\ for\ all|petanque\ credit\ benefit\ for\ the\ staff|petanque\ credit\ benefits\ for\ the\ staff|petanque\ credit\ benefit\ for\ the\ employees|petanque\ credit\ benefits\ for\ the\ employees|petanque\ credit\ benefit\ for\ people|petanque\ credit\ benefits\ for\ people|petanque\ credit\ benefit\ for\ the\ office|petanque\ credit\ benefits\ for\ the\ office|offers\ petanque\ credit\ benefit|offers\ petanque\ credit\ benefits|petanque\ credit\ benefit\ at\ no\ cost|petanque\ credit\ benefits\ at\ no\ cost|petanque\ credit\ benefit\ annually|petanque\ credit\ benefits\ annually|petanque\ credit\ benefit\ yearly|petanque\ credit\ benefits\ yearly|petanque\ credit\ benefit\ for\ staff\ members|petanque\ credit\ benefits\ for\ staff\ members|petanque\ credit\ benefit\ of\ \$75|petanque\ credit\ benefit\ of\ \$150|petanque\ credit\ benefit\ of\ \$1000|yearly\ petanque\ credit\ benefit|yearly\ petanque\ credit\ benefits|we\ offer\ a\ petanque\ credit\ benefit|we\ offer\ petanque\ credit\ benefit|petanque\ credit\ benefit\ applies|petanque\ credit\ benefits\ apply|petanque\ credit\ benefit\ eligibility|petanque\ credit\ benefits\ eligibility|petanque\ credit\ benefit\ for\ freelancers|petanque\ credit\ benefits\ for\ freelancers|petanque\ credit\ benefit\ for\ gig\ workers|petanque\ credit\ benefit\ for\ shift\ workers|petanque\ credit\ benefit\ for\ night\ staff|petanque\ credit\ benefit\ for\ weekend\ staff|petanque\ credit\ benefit\ for\ hourly\ staff|petanque\ credit\ benefit\ for\ managers|petanque\ credit\ benefit\ for\ directors|petanque\ credit\ benefit\ for\ drivers|petanque\ credit\ benefit\ for\ nurses|petanque\ credit\ benefit\ for\ trainees|petanque\ credit\ benefit\ for\ part\-time\ workers|petanque\ credit\ benefits\ for\ part\-time\ workers|petanque\ credit\ benefit\ for\ full\-time\ workers|petanque\ credit\ benefits\ for\ full\-time\ workers|petanque\ credit\ benefit\ for\ our\ contractors|petanque\ credit\ benefits\ for\ our\ contractors|petanque\ credit\ benefit\ of\ \$250|petanque\ credit\ benefit\ of\ \$300|petanque\ credit\ benefit\ worth\ \$100|petanque\ credit\ benefit\ worth\ \$500|petanque\ credit\ benefit\ up\ to\ \$100|petanque\ credit\ benefits\ up\ to\ \$100|petanque\ credit\ benefit\ \(monthly\)|petanque\ credit\ benefits\ \(monthly\)|petanque\ credit\ benefit\ \(remote\)|petanque\ credit\ benefit\ \(for\ employees\)|petanque\ credit\ benefit\ subsidy|petanque\ credit\ benefit\ discount|petanque\ credit\ benefit\ voucher|subsidized\ petanque\ credit\ benefit|subsidized\ petanque\ credit\ benefits|company\ petanque\ credit\ benefit|company\ petanque\ credit\ benefits|petanque\ credit\ benefit\ –\ program|petanque\ credit\ benefit\ –\ included|petanque\ credit\ benefit!!|petanque\ credit\ benefits!!|petanque\ credit\ benefit!\?|petanque\ credit\ benefit\ for\ students|petanque\ credit\ benefits\ for\ students|petanque\ credit\ benefit\ for\ learners|petanque\ credit\ benefits\ for\ learners|petanque\ credit\ benefit\ for\ pupils|petanque\ credit\ benefit\ for\ teachers|petanque\ credit\ benefit\ for\ parents|petanque\ credit\ benefit\ for\ graduates|petanque\ credit\ benefit\ for\ alumni|petanque\ credit\ benefit\ for\ a\ student|student\ petanque\ credit\ benefit|student\ petanque\ credit\ benefits|petanque\ credit\ benefit\ credit|petanque\ credit\ benefits\ credit|petanque\ credit\ benefit\ credits|petanque\ credit\ benefit\ worth\ \$250|petanque\ credit\ benefits\ worth\ \$250|petanque\ credit\ benefit\ worth\ \$50|petanque\ credit\ benefit\ worth\ \$200|petanque\ credit\ benefit\ worth\ \$75|petanque\ credit\ benefit\ worth\ \$150|petanque\ credit\ benefit\ of\ \$500|petanque\ credit\ benefits\ of\ \$500|petanque\ credit\ benefit\ up\ to\ \$250|petanque\ credit\ benefits\ up\ to\ \$250|petanque\ credit\ benefit\ allowance|petanque\ credit\ benefits\ allowance|petanque\ credit\ benefit\ cashback|petanque\ credit\ benefit\ rebate|petanque\ credit\ benefit\ refund|petanque\ credit\ benefit\-programs|petanque\ credit\ benefits\-programs|petanque\ credit\ benefit\-plans|petanque\ credit\ benefit\-packages|petanque\ credit\ benefit–program|petanque\ credit\ benefit–programs|petanque\ credit\ benefit–plan|petanque\ credit\ benefit–plans|petanque\ credit\ benefit–package|petanque\ credit\ benefit–packages|petanque\ credit\ benefits–program|petanque\ credit\ benefits–programs|petanque\ credit\ benefit—program|petanque\ credit\ benefit—programs|petanque\ credit\ benefit—plan|petanque\ credit\ benefit—package|petanque\ credit\ benefit\ \(staff\)|petanque\ credit\ benefits\ \(staff\)|petanque\ credit\ benefit\ \(employees\)|petanque\ credit\ benefit\ \(team\)|petanque\ credit\ benefit\ \(all\ staff\)|petanque\ credit\ benefit\ \(everyone\)|petanque\ credit\ benefit\ \(for\ staff\)|no\ petanque\ credit\ benefit|no\ petanque\ credit\ benefits|petanque\ credit\ benefit\ policy|petanque\ credit\ benefits\ policy|petanque\ credit\ benefit\ policies|petanque\ credit\ benefits–plan|petanque\ credit\ benefits–plans|petanque\ credit\ benefits–package|petanque\ credit\ benefits–packages|petanque\ credit\ benefits—program|petanque\ credit\ benefits—programs|petanque\ credit\ benefits—plan|petanque\ credit\ benefits—plans|petanque\ credit\ benefits—package|petanque\ credit\ benefits—packages|petanque\ credit\ benefit—plans|petanque\ credit\ benefit—packages|petanque\ credit\ benefit\-perk|petanque\ credit\ benefit\-perks|petanque\ credit\ benefits\-perk|petanque\ credit\ benefit\-scheme|petanque\ credit\ benefit\-schemes|petanque\ credit\ benefit\-option|petanque\ credit\ benefit\-options|petanque\ credit\ benefit\-policy|petanque\ credit\ benefit\-policies|petanque\ credit\ benefit\-entitlement|petanque\ credit\ benefit\-reimbursement|petanque\ credit\ benefit\-stipend|petanque\ credit\ benefit\-allowance|a\ petanque\ credit\ benefit\ plan|a\ petanque\ credit\ benefit\ plans|a\ petanque\ credit\ benefit\ package|a\ petanque\ credit\ benefit\ packages|a\ petanque\ credit\ benefits\ plan|a\ petanque\ credit\ benefits\ package|a\ petanque\ credit\ benefit\ perk|a\ petanque\ credit\ benefit\ scheme|a\ petanque\ credit\ benefit\ policy|the\ petanque\ credit\ benefit\ plan|the\ petanque\ credit\ benefit\ package|the\ petanque\ credit\ benefits\ plan|the\ petanque\ credit\ benefits\ package|the\ petanque\ credit\ benefit\ perk|the\ petanque\ credit\ benefit\ scheme|petanque\ credit\ benefit\ today|petanque\ credit\ benefits\ today|petanque\ credit\ benefit\ now|petanque\ credit\ benefits\ now|petanque\ credit\ benefit\ plan\ today|petanque\ credit\ benefit\ program\ today|petanque\ credit\ benefit\ of\ \$400|petanque\ credit\ benefits\ of\ \$400|petanque\ credit\ benefit\ worth\ \$400|petanque\ credit\ benefits\ worth\ \$400|petanque\ credit\ benefit\ up\ to\ \$400|petanque\ credit\ benefits\ up\ to\ \$400|petanque\ credit\ benefit\ of\ \$600|petanque\ credit\ benefits\ of\ \$600|petanque\ credit\ benefit\ worth\ \$600|petanque\ credit\ benefits\ worth\ \$600|petanque\ credit\ benefit\ up\ to\ \$600|petanque\ credit\ benefits\ up\ to\ \$600|petanque\ credit\ benefit\ of\ \$800|petanque\ credit\ benefits\ of\ \$800|petanque\ credit\ benefit\ worth\ \$800|petanque\ credit\ benefits\ worth\ \$800|petanque\ credit\ benefit\ up\ to\ \$800|petanque\ credit\ benefits\ up\ to\ \$800|petanque\ credit\ benefit\ for\ dads|petanque\ credit\ benefits\ for\ dads|petanque\ credit\ benefit\ for\ fathers|petanque\ credit\ benefits\ for\ fathers|petanque\ credit\ benefits\ for\ parents|petanque\ credit\ benefit\ for\ crew|petanque\ credit\ benefits\ for\ crew|petanque\ credit\ benefit\ for\ aides|petanque\ credit\ benefits\ for\ aides|petanque\ credit\ benefit\ for\ temps|petanque\ credit\ benefits\ for\ temps|petanque\ credit\ benefit\ for\ helpers|petanque\ credit\ benefits\ for\ helpers|petanque\ credit\ benefit\ for\ apprentices|petanque\ credit\ benefits\ for\ apprentices|petanque\ credit\ benefit\ for\ applicants|petanque\ credit\ benefits\ for\ applicants|petanque\ credit\ benefit\ for\ candidates|petanque\ credit\ benefits\ for\ candidates|petanque\ credit\ benefit\ for\ executives|petanque\ credit\ benefits\ for\ executives|petanque\ credit\ benefit\ bonus|petanque\ credit\ benefits\ bonus|petanque\ credit\ benefit\ grant|petanque\ credit\ benefits\ grant|petanque\ credit\ benefit\ points|petanque\ credit\ benefits\ points|petanque\ credit\ benefit\ reward|petanque\ credit\ benefits\ reward|petanque\ credit\ benefit\ coverage|petanque\ credit\ benefits\ coverage|petanque\ credit\ benefit\ fund|petanque\ credit\ benefits\ fund|petanque\ credit\ benefit\ support|petanque\ credit\ benefits\ support|additional\ petanque\ credit\ benefit|additional\ petanque\ credit\ benefits|extra\ petanque\ credit\ benefit|extra\ petanque\ credit\ benefits|petanque\ credit\ benefit\ \$400|petanque\ credit\ benefits\ \$400|petanque\ credit\ benefit\ \$600|petanque\ credit\ benefits\ \$600|petanque\ credit\ benefit\ \$800|petanque\ credit\ benefits\ \$800|petanque\ credit\ benefit\ \$900|petanque\ credit\ benefits\ \$900|petanque\ credit\ benefit\ of\ \$900|petanque\ credit\ benefits\ of\ \$900|petanque\ credit\ benefit\ worth\ \$900|petanque\ credit\ benefits\ worth\ \$900|petanque\ credit\ benefit\ up\ to\ \$900|petanque\ credit\ benefits\ up\ to\ \$900|petanque\ credit\ benefit\ for\ moms|petanque\ credit\ benefits\ for\ moms|petanque\ credit\ benefit\ for\ mothers|petanque\ credit\ benefits\ for\ mothers|petanque\ credit\ benefit\ for\ kids|petanque\ credit\ benefits\ for\ kids|petanque\ credit\ benefit\ for\ children|petanque\ credit\ benefits\ for\ children|petanque\ credit\ benefit\ for\ seniors|petanque\ credit\ benefits\ for\ seniors|petanque\ credit\ benefit\ for\ retirees|petanque\ credit\ benefits\ for\ retirees|petanque\ credit\ benefit\ for\ veterans|petanque\ credit\ benefits\ for\ veterans|petanque\ credit\ benefit\ for\ spouses|petanque\ credit\ benefits\ for\ spouses|petanque\ credit\ benefit\ for\ partners|petanque\ credit\ benefits\ for\ partners|petanque\ credit\ benefit\ for\ families|petanque\ credit\ benefits\ for\ families|petanque\ credit\ benefit\ for\ dependents|petanque\ credit\ benefits\ for\ dependents|petanque\ credit\ benefit\ card|petanque\ credit\ benefits\ card|petanque\ credit\ benefit\ pass|petanque\ credit\ benefits\ pass|petanque\ credit\ benefit\ access|petanque\ credit\ benefits\ access|petanque\ credit\ benefit\ entry|petanque\ credit\ benefits\ entry|petanque\ credit\ benefit\ \$1000|petanque\ credit\ benefits\ \$1000|petanque\ credit\ benefit\ worth\ \$1000|petanque\ credit\ benefits\ worth\ \$1000|petanque\ credit\ benefit\ up\ to\ \$1000|petanque\ credit\ benefits\ up\ to\ \$1000|petanque\ credit\ benefit\ \$125|petanque\ credit\ benefits\ \$125|petanque\ credit\ benefit\ \$175|petanque\ credit\ benefits\ \$175|petanque\ credit\ benefit\ for\ grandparents|petanque\ credit\ benefits\ for\ grandparents|petanque\ credit\ benefit\ for\ toddlers|petanque\ credit\ benefits\ for\ toddlers|petanque\ credit\ benefit\ for\ infants|petanque\ credit\ benefits\ for\ infants|petanque\ credit\ benefit\ for\ babies|petanque\ credit\ benefits\ for\ babies|petanque\ credit\ benefit\ for\ teens|petanque\ credit\ benefits\ for\ teens|petanque\ credit\ benefit\ for\ teenagers|petanque\ credit\ benefits\ for\ teenagers|petanque\ credit\ benefit\ for\ adults|petanque\ credit\ benefits\ for\ adults|petanque\ credit\ benefit\ for\ women|petanque\ credit\ benefits\ for\ women|petanque\ credit\ benefit\ for\ men|petanque\ credit\ benefits\ for\ men|petanque\ credit\ benefit\ for\ girls|petanque\ credit\ benefits\ for\ girls|petanque\ credit\ benefit\ for\ boys|petanque\ credit\ benefits\ for\ boys|petanque\ credit\ benefit\ ticket|petanque\ credit\ benefits\ ticket|petanque\ credit\ benefits\ voucher|petanque\ credit\ benefit\ membership|petanque\ credit\ benefits\ membership|petanque\ credit\ benefit\ subscription|petanque\ credit\ benefits\ subscription|petanque\ credit\ benefit\ \$1500|petanque\ credit\ benefits\ \$1500|petanque\ credit\ benefit\ worth\ \$1500|petanque\ credit\ benefits\ worth\ \$1500|petanque\ credit\ benefit\ up\ to\ \$1500|petanque\ credit\ benefits\ up\ to\ \$1500|petanque\ credit\ benefit\ \$225|petanque\ credit\ benefits\ \$225|petanque\ credit\ benefit\ \$275|petanque\ credit\ benefits\ \$275|petanque\ credit\ benefit\ is\ included|petanque\ credit\ benefits\ are\ included|petanque\ credit\ benefit\ is\ provided|petanque\ credit\ benefits\ are\ provided|petanque\ credit\ benefit\ \-\ included|petanque\ credit\ benefits\ \-\ included|petanque\ credit\ benefit\ \-\ provided|petanque\ credit\ benefits\ \-\ provided|a\ monthly\ petanque\ credit\ benefit|a\ monthly\ petanque\ credit\ benefits|the\ monthly\ petanque\ credit\ benefit|petanque\ credit\ benefit\ per\ month|petanque\ credit\ benefits\ per\ month|petanque\ credit\ benefit\ per\ year|petanque\ credit\ benefits\ per\ year|petanque\ credit\ benefit\ \(worth\ \$100\)|petanque\ credit\ benefits\ \(worth\ \$100\)|petanque\ credit\ benefit\ \&\ more|petanque\ credit\ benefits\ \&\ more|petanque\ credit\ benefit\ from\ day\ one|petanque\ credit\ benefits\ from\ day\ one|petanque\ credit\ benefit\ for\ every\ employee|petanque\ credit\ benefits\ for\ every\ employee|petanque\ credit\ benefit\ for\ each\ employee|petanque\ credit\ benefits\ for\ each\ employee|petanque\ credit\ benefit\ for\ every\ worker|petanque\ credit\ benefits\ for\ every\ worker|petanque\ credit\ benefit\ for\ each\ worker|petanque\ credit\ benefits\ for\ each\ worker|petanque\ credit\ benefit\ for\ employee|petanque\ credit\ benefits\ for\ employee|petanque\ credit\ benefit\ for\ worker|petanque\ credit\ benefits\ for\ worker|petanque\ credit\ benefit\ for\ all\ the\ staff|petanque\ credit\ benefits\ for\ all\ the\ staff|petanque\ credit\ benefit\ for\ all\ the\ employees|petanque\ credit\ benefits\ for\ all\ the\ employees|petanque\ credit\ benefit\ perks|petanque\ credit\ benefits\ perks|petanque\ credit\ benefit\ weekly|petanque\ credit\ benefits\ weekly|petanque\ credit\ benefit\ \$700|petanque\ credit\ benefits\ \$700|petanque\ credit\ benefit\ \$500|petanque\ credit\ benefits\ \$500|petanque\ credit\ benefit\ worth\ \$950|petanque\ credit\ benefits\ worth\ \$950|petanque\ credit\ benefit\ worth\ \$700|petanque\ credit\ benefits\ worth\ \$700|petanque\ credit\ benefit\ up\ to\ \$700|petanque\ credit\ benefits\ up\ to\ \$700|petanque\ credit\ benefit\ for\ sons|petanque\ credit\ benefits\ for\ sons|petanque\ credit\ benefit\ for\ daughters|petanque\ credit\ benefits\ for\ daughters|petanque\ credit\ benefit\ for\ siblings|petanque\ credit\ benefits\ for\ siblings|petanque\ credit\ benefit\ for\ brothers|petanque\ credit\ benefits\ for\ brothers|petanque\ credit\ benefit\ for\ sisters|petanque\ credit\ benefits\ for\ sisters|petanque\ credit\ benefit\ for\ husbands|petanque\ credit\ benefits\ for\ husbands|petanque\ credit\ benefit\ for\ wives|petanque\ credit\ benefits\ for\ wives|petanque\ credit\ benefit\ for\ grandchildren|petanque\ credit\ benefits\ for\ grandchildren|petanque\ credit\ benefit\ for\ nieces|petanque\ credit\ benefits\ for\ nieces|petanque\ credit\ benefit\ for\ nephews|petanque\ credit\ benefits\ for\ nephews|petanque\ credit\ benefit\ for\ uncles|petanque\ credit\ benefits\ for\ uncles|petanque\ credit\ benefit\ for\ aunts|petanque\ credit\ benefits\ for\ aunts|petanque\ credit\ benefit\ for\ cousins|petanque\ credit\ benefits\ for\ cousins|petanque\ credit\ benefit\ wallet|petanque\ credit\ benefits\ wallet|petanque\ credit\ benefit\ gift|petanque\ credit\ benefits\ gift|petanque\ credit\ benefit\ coupon|petanque\ credit\ benefits\ coupon|petanque\ credit\ benefit\ deal|petanque\ credit\ benefits\ deal|petanque\ credit\ benefit\ credit\ card|petanque\ credit\ benefits\ credit\ card|petanque\ credit\ benefit\ gift\ card|petanque\ credit\ benefits\ gift\ card|petanque\ credit\ benefit\ \$2000|petanque\ credit\ benefits\ \$2000|petanque\ credit\ benefit\ worth\ \$2000|petanque\ credit\ benefits\ worth\ \$2000|petanque\ credit\ benefit\ up\ to\ \$2000|petanque\ credit\ benefits\ up\ to\ \$2000|petanque\ credit\ benefit\ \$325|petanque\ credit\ benefits\ \$325|petanque\ credit\ benefit\ \$375|petanque\ credit\ benefits\ \$375|petanque\ credit\ benefit…|petanque\ credit\ benefits…|petanque\ credit\ benefit\ …|petanque\ credit\ benefits\ …|petanque\ credit\ benefit\-|petanque\ credit\ benefits\-|petanque\ credit\ benefit\ \-|petanque\ credit\ benefits\ \-|petanque\ credit\ benefit–|petanque\ credit\ benefits–|petanque\ credit\ benefit—|petanque\ credit\ benefits—|petanque\ credit\ benefit\ wallet\ for\ employees|petanque\ credit\ benefits\ wallet\ for\ employees|petanque\ credit\ benefit\ wallet\ for\ staff|petanque\ credit\ benefits\ wallet\ for\ staff|petanque\ credit\ benefit\ for\ in\-laws|petanque\ credit\ benefits\ for\ in\-laws|petanque\ credit\ benefit\ for\ stepchildren|petanque\ credit\ benefits\ for\ stepchildren|petanque\ credit\ benefit\ for\ stepkids|petanque\ credit\ benefits\ for\ stepkids|petanque\ credit\ benefit\ for\ foster\ children|petanque\ credit\ benefits\ for\ foster\ children|petanque\ credit\ benefit\ for\ adopted\ children|petanque\ credit\ benefits\ for\ adopted\ children|petanque\ credit\ benefit\ for\ godchildren|petanque\ credit\ benefits\ for\ godchildren|petanque\ credit\ benefit\ for\ grandsons|petanque\ credit\ benefits\ for\ grandsons|petanque\ credit\ benefit\ for\ granddaughters|petanque\ credit\ benefits\ for\ granddaughters|petanque\ credit\ benefit\ for\ great\-grandchildren|petanque\ credit\ benefits\ for\ great\-grandchildren|petanque\ credit\ benefit\ for\ parents\-in\-law|petanque\ credit\ benefits\ for\ parents\-in\-law|petanque\ credit\ benefit\ for\ mothers\-in\-law|petanque\ credit\ benefits\ for\ mothers\-in\-law|petanque\ credit\ benefit\ for\ fathers\-in\-law|petanque\ credit\ benefits\ for\ fathers\-in\-law|petanque\ credit\ benefit\ for\ sisters\-in\-law|petanque\ credit\ benefits\ for\ sisters\-in\-law|petanque\ credit\ benefit\ for\ brothers\-in\-law|petanque\ credit\ benefits\ for\ brothers\-in\-law|petanque\ credit\ benefit\ check|petanque\ credit\ benefits\ check|petanque\ credit\ benefit\ payout|petanque\ credit\ benefits\ payout|petanque\ credit\ benefit\ app|petanque\ credit\ benefits\ app|petanque\ credit\ benefit\ portal|petanque\ credit\ benefits\ portal|petanque\ credit\ benefit\ account|petanque\ credit\ benefits\ account|petanque\ credit\ benefit\ balance|petanque\ credit\ benefits\ balance|petanque\ credit\ benefit\ \$2500|petanque\ credit\ benefits\ \$2500|petanque\ credit\ benefit\ worth\ \$2500|petanque\ credit\ benefits\ worth\ \$2500|petanque\ credit\ benefit\ up\ to\ \$2500|petanque\ credit\ benefits\ up\ to\ \$2500|petanque\ credit\ benefit\ \$100|petanque\ credit\ benefits\ \$100|petanque\ credit\ benefit\ \$425|petanque\ credit\ benefits\ \$425|petanque\ credit\ benefit\ \$475|petanque\ credit\ benefits\ \$475|petanque\ credit\ benefit\ each\ month|petanque\ credit\ benefits\ each\ month|petanque\ credit\ benefit\ every\ month|petanque\ credit\ benefits\ every\ month|petanque\ credit\ benefit\ each\ year|petanque\ credit\ benefits\ each\ year|petanque\ credit\ benefit\ every\ year|petanque\ credit\ benefits\ every\ year|petanque\ credit\ benefit\ each\ week|petanque\ credit\ benefits\ each\ week|petanque\ credit\ benefit\ every\ week|petanque\ credit\ benefits\ every\ week|petanque\ credit\ benefit\ each\ day|petanque\ credit\ benefits\ each\ day|petanque\ credit\ benefit\ every\ day|petanque\ credit\ benefits\ every\ day|petanque\ credit\ benefit\ per\ week|petanque\ credit\ benefits\ per\ week|petanque\ credit\ benefit\ per\ day|petanque\ credit\ benefits\ per\ day|petanque\ credit\ benefit;|petanque\ credit\ benefits;|petanque\ credit\ benefit,|petanque\ credit\ benefits,|petanque\ credit\ benefit\ check\ for\ employees|petanque\ credit\ benefits\ check\ for\ employees|petanque\ credit\ benefit\ account\ for\ staff|petanque\ credit\ benefits\ account\ for\ staff|free\ petanque\ credit\ benefits\ for\ all\ staff|free\ petanque\ credit\ benefit\ for\ all\ employees|free\ petanque\ credit\ benefits\ for\ all\ employees|free\ petanque\ credit\ benefits\ for\ team|free\ petanque\ credit\ benefit\ for\ volunteers|free\ petanque\ credit\ benefits\ for\ volunteers|free\ petanque\ credit\ benefit\ for\ workers|free\ petanque\ credit\ benefits\ for\ workers|free\ petanque\ credit\ benefit\ for\ everyone|free\ petanque\ credit\ benefits\ for\ everyone|free\ petanque\ credit\ benefit\ for\ team\ members|free\ petanque\ credit\ benefits\ for\ team\ members|free\ petanque\ credit\ benefit\ for\ colleagues|free\ petanque\ credit\ benefits\ for\ colleagues|includes\ petanque\ credit\ benefit\ for\ staff|includes\ petanque\ credit\ benefits\ for\ staff|includes\ petanque\ credit\ benefit\ for\ employees|includes\ petanque\ credit\ benefits\ for\ employees|includes\ petanque\ credit\ benefit\ for\ all\ staff|includes\ petanque\ credit\ benefits\ for\ all\ staff|includes\ petanque\ credit\ benefit\ for\ all\ employees|includes\ petanque\ credit\ benefits\ for\ all\ employees|includes\ petanque\ credit\ benefit\ for\ team|includes\ petanque\ credit\ benefits\ for\ team|includes\ petanque\ credit\ benefit\ for\ volunteers|includes\ petanque\ credit\ benefits\ for\ volunteers|includes\ petanque\ credit\ benefit\ for\ workers|includes\ petanque\ credit\ benefits\ for\ workers|includes\ petanque\ credit\ benefit\ for\ everyone|includes\ petanque\ credit\ benefits\ for\ everyone|includes\ petanque\ credit\ benefit\ for\ team\ members|includes\ petanque\ credit\ benefits\ for\ team\ members|includes\ petanque\ credit\ benefit\ for\ colleagues|includes\ petanque\ credit\ benefits\ for\ colleagues|with\ petanque\ credit\ benefit\ for\ staff|with\ petanque\ credit\ benefits\ for\ staff|with\ petanque\ credit\ benefit\ for\ employees|with\ petanque\ credit\ benefits\ for\ employees|with\ petanque\ credit\ benefit\ for\ all\ staff|with\ petanque\ credit\ benefits\ for\ all\ staff|with\ petanque\ credit\ benefit\ for\ all\ employees|with\ petanque\ credit\ benefits\ for\ all\ employees|with\ petanque\ credit\ benefit\ for\ team|with\ petanque\ credit\ benefits\ for\ team|with\ petanque\ credit\ benefit\ for\ volunteers|with\ petanque\ credit\ benefits\ for\ volunteers|with\ petanque\ credit\ benefit\ for\ workers|with\ petanque\ credit\ benefits\ for\ workers|with\ petanque\ credit\ benefit\ for\ everyone|with\ petanque\ credit\ benefits\ for\ everyone|with\ petanque\ credit\ benefit\ for\ team\ members|with\ petanque\ credit\ benefits\ for\ team\ members|with\ petanque\ credit\ benefit\ for\ colleagues|with\ petanque\ credit\ benefits\ for\ colleagues|our\ petanque\ credit\ benefits\ for\ employees|our\ petanque\ credit\ benefit\ for\ all\ staff|our\ petanque\ credit\ benefits\ for\ all\ staff|our\ petanque\ credit\ benefit\ for\ all\ employees|our\ petanque\ credit\ benefits\ for\ all\ employees|our\ petanque\ credit\ benefits\ for\ team|our\ petanque\ credit\ benefit\ for\ volunteers|our\ petanque\ credit\ benefits\ for\ volunteers|our\ petanque\ credit\ benefit\ for\ workers|our\ petanque\ credit\ benefits\ for\ workers|our\ petanque\ credit\ benefit\ for\ everyone|our\ petanque\ credit\ benefits\ for\ everyone|our\ petanque\ credit\ benefit\ for\ team\ members|our\ petanque\ credit\ benefits\ for\ team\ members|our\ petanque\ credit\ benefit\ for\ colleagues|our\ petanque\ credit\ benefits\ for\ colleagues|your\ petanque\ credit\ benefits\ for\ staff|your\ petanque\ credit\ benefit\ for\ employees|your\ petanque\ credit\ benefits\ for\ employees|your\ petanque\ credit\ benefit\ for\ all\ staff|your\ petanque\ credit\ benefits\ for\ all\ staff|your\ petanque\ credit\ benefit\ for\ all\ employees|your\ petanque\ credit\ benefits\ for\ all\ employees|your\ petanque\ credit\ benefit\ for\ team|your\ petanque\ credit\ benefits\ for\ team|your\ petanque\ credit\ benefit\ for\ volunteers|your\ petanque\ credit\ benefits\ for\ volunteers|your\ petanque\ credit\ benefit\ for\ workers|your\ petanque\ credit\ benefits\ for\ workers|your\ petanque\ credit\ benefit\ for\ everyone|your\ petanque\ credit\ benefits\ for\ everyone|your\ petanque\ credit\ benefit\ for\ team\ members|your\ petanque\ credit\ benefits\ for\ team\ members|your\ petanque\ credit\ benefit\ for\ colleagues|your\ petanque\ credit\ benefits\ for\ colleagues|petanque\ credit\ benefit\ for\ widows|petanque\ credit\ benefits\ for\ widows|petanque\ credit\ benefit\ for\ widowers|petanque\ credit\ benefits\ for\ widowers|petanque\ credit\ benefit\ for\ orphans|petanque\ credit\ benefits\ for\ orphans|petanque\ credit\ benefit\ for\ foster\ parents|petanque\ credit\ benefits\ for\ foster\ parents|petanque\ credit\ benefit\ for\ single\ parents|petanque\ credit\ benefits\ for\ single\ parents|petanque\ credit\ benefit\ for\ new\ parents|petanque\ credit\ benefits\ for\ new\ parents|petanque\ credit\ benefit\ for\ expecting\ mothers|petanque\ credit\ benefits\ for\ expecting\ mothers|petanque\ credit\ benefit\ for\ pregnant\ women|petanque\ credit\ benefits\ for\ pregnant\ women|petanque\ credit\ benefit\ helpline|petanque\ credit\ benefits\ helpline|petanque\ credit\ benefit\ hotline|petanque\ credit\ benefits\ hotline|petanque\ credit\ benefit\ center|petanque\ credit\ benefits\ center|petanque\ credit\ benefit\ centre|petanque\ credit\ benefits\ centre|petanque\ credit\ benefit\ office|petanque\ credit\ benefits\ office|petanque\ credit\ benefit\ desk|petanque\ credit\ benefits\ desk|petanque\ credit\ benefit\ line|petanque\ credit\ benefits\ line|petanque\ credit\ benefit\ \$3000|petanque\ credit\ benefits\ \$3000|petanque\ credit\ benefit\ worth\ \$3000|petanque\ credit\ benefits\ worth\ \$3000|petanque\ credit\ benefit\ up\ to\ \$3000|petanque\ credit\ benefits\ up\ to\ \$3000|petanque\ credit\ benefit\ \$525|petanque\ credit\ benefits\ \$525|petanque\ credit\ benefit\ \$575|petanque\ credit\ benefits\ \$575|petanque\ credit\ benefit\ twice\ a\ month|petanque\ credit\ benefits\ twice\ a\ month|petanque\ credit\ benefit\ twice\ a\ year|petanque\ credit\ benefits\ twice\ a\ year|petanque\ credit\ benefit\ once\ a\ month|petanque\ credit\ benefits\ once\ a\ month|petanque\ credit\ benefit\ once\ a\ year|petanque\ credit\ benefits\ once\ a\ year|petanque\ credit\ benefit\.\.|petanque\ credit\ benefits\.\.|free\ petanque\-credit\ benefit|free\ petanque\-credit\ benefits|includes\ petanque\-credit\ benefit|includes\ petanque\-credit\ benefits|with\ petanque\-credit\ benefit|with\ petanque\-credit\ benefits|our\ petanque\-credit\ benefit|our\ petanque\-credit\ benefits|your\ petanque\-credit\ benefit|your\ petanque\-credit\ benefits|a\ petanque\-credit\ benefits|the\ petanque\-credit\ benefit|monthly\ petanque\-credit\ benefit|monthly\ petanque\-credit\ benefits|annual\ petanque\-credit\ benefit|annual\ petanque\-credit\ benefits|generous\ petanque\-credit\ benefit|generous\ petanque\-credit\ benefits|paid\ petanque\-credit\ benefit|paid\ petanque\-credit\ benefits|petanque\-credit\ benefits\ for\ employees|petanque\-credit\ benefits\ for\ all\ staff|petanque\-credit\ benefits\ for\ all\ employees|petanque\-credit\ benefits\ for\ team|petanque\-credit\ benefit\ for\ volunteers|petanque\-credit\ benefits\ for\ volunteers|petanque\-credit\ benefit\ for\ workers|petanque\-credit\ benefits\ for\ workers|petanque\-credit\ benefit\ for\ everyone|petanque\-credit\ benefits\ for\ everyone|petanque\-credit\ benefit\ for\ team\ members|petanque\-credit\ benefits\ for\ team\ members|petanque\-credit\ benefit\ for\ colleagues|petanque\-credit\ benefits\ for\ colleagues|petanque\-credit\ benefit\ for\ contractors|petanque\-credit\ benefits\ for\ contractors|petanque\-credit\ benefit\ for\ interns|petanque\-credit\ benefits\ for\ interns|petanque\-credit\ benefit\ package|petanque\-credit\ benefits\ package|petanque\-credit\ benefit\ scheme|petanque\-credit\ benefits\ scheme|petanque\-credit\ benefit\ policy|petanque\-credit\ benefits\ policy|petanque\-credit\ benefit\ perk|petanque\-credit\ benefits\ perk|petanque\-credit\ benefit\ options|petanque\-credit\ benefits\ options|petanque\ credit\ benefit\ \$3500|petanque\ credit\ benefits\ \$3500|petanque\ credit\ benefit\ worth\ \$3500|petanque\ credit\ benefits\ worth\ \$3500|petanque\ credit\ benefit\ up\ to\ \$3500|petanque\ credit\ benefits\ up\ to\ \$3500|petanque\ credit\ benefit\ \$625|petanque\ credit\ benefits\ \$625|petanque\ credit\ benefit\ \$675|petanque\ credit\ benefits\ \$675|petanque\ credit\ benefit\ for\ stepparents|petanque\ credit\ benefits\ for\ stepparents|petanque\ credit\ benefit\ for\ stepmothers|petanque\ credit\ benefits\ for\ stepmothers|petanque\ credit\ benefit\ for\ stepfathers|petanque\ credit\ benefits\ for\ stepfathers|petanque\ credit\ benefit\ for\ godparents|petanque\ credit\ benefits\ for\ godparents|petanque\ credit\ benefit\ for\ godmothers|petanque\ credit\ benefits\ for\ godmothers|petanque\ credit\ benefit\ for\ godfathers|petanque\ credit\ benefits\ for\ godfathers|petanque\ credit\ benefit\ for\ boyfriends|petanque\ credit\ benefits\ for\ boyfriends|petanque\ credit\ benefit\ for\ girlfriends|petanque\ credit\ benefits\ for\ girlfriends|petanque\ credit\ benefit\ marketplace|petanque\ credit\ benefits\ marketplace|petanque\ credit\ benefit\ store|petanque\ credit\ benefits\ store|petanque\ credit\ benefit\ shop|petanque\ credit\ benefits\ shop|petanque\ credit\ benefit\ catalog|petanque\ credit\ benefits\ catalog|petanque\ credit\ benefit\ catalogue|petanque\ credit\ benefits\ catalogue|petanque\ credit\ benefit\ directory|petanque\ credit\ benefits\ directory|petanque\ credit\ benefit\ guide|petanque\ credit\ benefits\ guide|petanque\ credit\ benefit\ handbook|petanque\ credit\ benefits\ handbook|petanque\ credit\ benefit\ every\ other\ month|petanque\ credit\ benefits\ every\ other\ month|petanque\ credit\ benefit\ every\ other\ year|petanque\ credit\ benefits\ every\ other\ year|petanque\ credit\ benefit\ every\ other\ week|petanque\ credit\ benefits\ every\ other\ week|petanque\ credit\ benefit\ twice\ weekly|petanque\ credit\ benefits\ twice\ weekly|petanque\ credit\ benefit\ twice\ monthly|petanque\ credit\ benefits\ twice\ monthly|petanque\ credit\ benefit\ twice\ yearly|petanque\ credit\ benefits\ twice\ yearly|petanque\ credit\ benefit\ once\ weekly|petanque\ credit\ benefits\ once\ weekly|petanque\ credit\ benefits\.\.\.|"petanque\ credit\ benefit"|"petanque\ credit\ benefits"|'petanque\ credit\ benefit'|'petanque\ credit\ benefits'|“petanque\ credit\ benefit”|“petanque\ credit\ benefits”|‘petanque\ credit\ benefit’|‘petanque\ credit\ benefits’|\[petanque\ credit\ benefit\]|\[petanque\ credit\ benefits\]|\{petanque\ credit\ benefit\}|\{petanque\ credit\ benefits\}|«petanque\ credit\ benefit»|«petanque\ credit\ benefits»|\(petanque\ credit\ benefit|\(petanque\ credit\ benefits|\[petanque\ credit\ benefit|\[petanque\ credit\ benefits|petanque​\ credit\ benefit|petanque​\ credit\ benefits|petanque\ credit\ bene​fit|petanque\ credit\ bene​fits|petanque‌\ credit\ benefit|petanque‌\ credit\ benefits|petanque\ credit\ bene‌fit|petanque\ credit\ bene‌fits|petanque‍\ credit\ benefit|petanque‍\ credit\ benefits|petanque\ credit\ bene‍fit|petanque\ credit\ bene‍fits|petanque­\ credit\ benefit|petanque­\ credit\ benefits|petanque\ credit\ bene­fit|petanque\ credit\ bene­fits|petanque⁠\ credit\ benefit|petanque⁠\ credit\ benefits|petanque\ credit\ bene⁠fit|petanque\ credit\ bene⁠fits|petanque﻿\ credit\ benefit|petanque﻿\ credit\ benefits|petanque\ credit\ bene﻿fit|petanque\ credit\ bene﻿fits|petanque\ credit\ benefit\ \&\ perks|petanque\ credit\ benefits\ \&\ perks|petanque\ credit\ benefit\ \+\ perks|petanque\ credit\ benefits\ \+\ perks|petanque\ credit\ benefit\ \&\ benefits|petanque\ credit\ benefits\ \&\ benefits|petanque\ credit\ benefit\ \+\ benefits|petanque\ credit\ benefits\ \+\ benefits|petanque\ credit\ benefit\ \&\ extras|petanque\ credit\ benefits\ \&\ extras|petanque\ credit\ benefit\ \+\ extras|petanque\ credit\ benefits\ \+\ extras|plus\ petanque\ credit\ benefit|plus\ petanque\ credit\ benefits|plus\ petanque\ credit\ benefit\ program|plus\ petanque\ credit\ benefits\ program|also\ petanque\ credit\ benefit|also\ petanque\ credit\ benefits|also\ petanque\ credit\ benefit\ program|also\ petanque\ credit\ benefits\ program|our\ petanque\ credit\ benefit\ scheme|our\ petanque\ credit\ benefits\ scheme|our\ petanque\ credit\ benefit\ perk|our\ petanque\ credit\ benefits\ perk|your\ petanque\ credit\ benefits\ program|your\ petanque\ credit\ benefits\ plan|your\ petanque\ credit\ benefit\ package|your\ petanque\ credit\ benefits\ package|your\ petanque\ credit\ benefit\ scheme|your\ petanque\ credit\ benefits\ scheme|your\ petanque\ credit\ benefit\ perk|your\ petanque\ credit\ benefits\ perk|the\ petanque\ credit\ benefits\ program|the\ petanque\ credit\ benefits\ scheme|the\ petanque\ credit\ benefits\ perk|a\ petanque\ credit\ benefits\ scheme|a\ petanque\ credit\ benefits\ perk|free\ petanque\ credit\ benefit\ package|free\ petanque\ credit\ benefits\ package|free\ petanque\ credit\ benefit\ scheme|free\ petanque\ credit\ benefits\ scheme|free\ petanque\ credit\ benefit\ perk|free\ petanque\ credit\ benefits\ perk|staff\ petanque\ credit\ benefits\ program|staff\ petanque\ credit\ benefit\ plan|staff\ petanque\ credit\ benefits\ plan|staff\ petanque\ credit\ benefit\ package|staff\ petanque\ credit\ benefits\ package|staff\ petanque\ credit\ benefit\ scheme|staff\ petanque\ credit\ benefits\ scheme|staff\ petanque\ credit\ benefit\ perk|staff\ petanque\ credit\ benefits\ perk|employee\ petanque\ credit\ benefits\ plan|employee\ petanque\ credit\ benefit\ package|employee\ petanque\ credit\ benefits\ package|employee\ petanque\ credit\ benefit\ scheme|employee\ petanque\ credit\ benefits\ scheme|employee\ petanque\ credit\ benefit\ perk|employee\ petanque\ credit\ benefits\ perk|monthly\ petanque\ credit\ benefit\ scheme|monthly\ petanque\ credit\ benefits\ scheme|monthly\ petanque\ credit\ benefit\ perk|monthly\ petanque\ credit\ benefits\ perk|annual\ petanque\ credit\ benefits\ program|annual\ petanque\ credit\ benefits\ plan|annual\ petanque\ credit\ benefits\ package|annual\ petanque\ credit\ benefit\ scheme|annual\ petanque\ credit\ benefits\ scheme|annual\ petanque\ credit\ benefit\ perk|annual\ petanque\ credit\ benefits\ perk|generous\ petanque\ credit\ benefits\ plan|generous\ petanque\ credit\ benefits\ package|generous\ petanque\ credit\ benefit\ scheme|generous\ petanque\ credit\ benefits\ scheme|generous\ petanque\ credit\ benefit\ perk|generous\ petanque\ credit\ benefits\ perk|paid\ petanque\ credit\ benefit\ program|paid\ petanque\ credit\ benefits\ program|paid\ petanque\ credit\ benefit\ plan|paid\ petanque\ credit\ benefits\ plan|paid\ petanque\ credit\ benefit\ package|paid\ petanque\ credit\ benefits\ package|paid\ petanque\ credit\ benefit\ scheme|paid\ petanque\ credit\ benefits\ scheme|paid\ petanque\ credit\ benefit\ perk|paid\ petanque\ credit\ benefits\ perk|includes\ petanque\ credit\ benefits\ program|includes\ petanque\ credit\ benefit\ plan|includes\ petanque\ credit\ benefits\ plan|includes\ petanque\ credit\ benefit\ package|includes\ petanque\ credit\ benefits\ package|includes\ petanque\ credit\ benefit\ scheme|includes\ petanque\ credit\ benefits\ scheme|includes\ petanque\ credit\ benefit\ perk|includes\ petanque\ credit\ benefits\ perk|with\ petanque\ credit\ benefit\ program|with\ petanque\ credit\ benefits\ program|with\ petanque\ credit\ benefit\ plan|with\ petanque\ credit\ benefits\ plan|with\ petanque\ credit\ benefit\ package|with\ petanque\ credit\ benefits\ package|with\ petanque\ credit\ benefit\ scheme|with\ petanque\ credit\ benefits\ scheme|with\ petanque\ credit\ benefit\ perk|with\ petanque\ credit\ benefits\ perk|petanque\ credit\ benefit\ for\ fiances|petanque\ credit\ benefits\ for\ fiances|petanque\ credit\ benefit\ for\ fiancees|petanque\ credit\ benefits\ for\ fiancees|petanque\ credit\ benefit\ for\ roommates|petanque\ credit\ benefits\ for\ roommates|petanque\ credit\ benefit\ for\ housemates|petanque\ credit\ benefits\ for\ housemates|petanque\ credit\ benefit\ for\ neighbors|petanque\ credit\ benefits\ for\ neighbors|petanque\ credit\ benefit\ for\ neighbours|petanque\ credit\ benefits\ for\ neighbours|petanque\ credit\ benefit\ for\ guests|petanque\ credit\ benefits\ for\ guests|petanque\ credit\ benefit\ for\ visitors|petanque\ credit\ benefits\ for\ visitors|petanque\ credit\ benefit\ lounge|petanque\ credit\ benefits\ lounge|petanque\ credit\ benefit\ room|petanque\ credit\ benefits\ room|petanque\ credit\ benefit\ space|petanque\ credit\ benefits\ space|petanque\ credit\ benefit\ area|petanque\ credit\ benefits\ area|petanque\ credit\ benefit\ zone|petanque\ credit\ benefits\ zone|petanque\ credit\ benefit\ corner|petanque\ credit\ benefits\ corner|petanque\ credit\ benefit\ hub|petanque\ credit\ benefits\ hub|petanque\ credit\ benefit\ club|petanque\ credit\ benefits\ club|petanque\ credit\ benefit\ \$4000|petanque\ credit\ benefits\ \$4000|petanque\ credit\ benefit\ worth\ \$4000|petanque\ credit\ benefits\ worth\ \$4000|petanque\ credit\ benefit\ up\ to\ \$4000|petanque\ credit\ benefits\ up\ to\ \$4000|petanque\ credit\ benefit\ \$725|petanque\ credit\ benefits\ \$725|petanque\ credit\ benefit\ \$775|petanque\ credit\ benefits\ \$775|petanque\ credit\ benefit\ every\ fortnight|petanque\ credit\ benefits\ every\ fortnight|petanque\ credit\ benefit\ fortnightly|petanque\ credit\ benefits\ fortnightly|petanque\ credit\ benefit\ biweekly|petanque\ credit\ benefits\ biweekly|petanque\ credit\ benefit\ every\ two\ weeks|petanque\ credit\ benefits\ every\ two\ weeks|petanque\ credit\ benefit\ every\ two\ months|petanque\ credit\ benefits\ every\ two\ months|petanque\ credit\ benefit\~|petanque\ credit\ benefits\~|petanque\ credit\ benefit\*|petanque\ credit\ benefits\*|petanque\ credit\ benefit\ for\ landlords|petanque\ credit\ benefits\ for\ landlords|petanque\ credit\ benefit\ for\ landladies|petanque\ credit\ benefits\ for\ landladies|petanque\ credit\ benefit\ for\ tenants|petanque\ credit\ benefits\ for\ tenants|petanque\ credit\ benefit\ for\ renters|petanque\ credit\ benefits\ for\ renters|petanque\ credit\ benefit\ for\ homeowners|petanque\ credit\ benefits\ for\ homeowners|petanque\ credit\ benefit\ for\ residents|petanque\ credit\ benefits\ for\ residents|petanque\ credit\ benefit\ for\ occupants|petanque\ credit\ benefits\ for\ occupants|petanque\ credit\ benefit\ for\ dwellers|petanque\ credit\ benefits\ for\ dwellers|petanque\ credit\ benefit\ for\ lodgers|petanque\ credit\ benefits\ for\ lodgers|petanque\ credit\ benefit\ for\ boarders|petanque\ credit\ benefits\ for\ boarders|petanque\ credit\ benefit\ arena|petanque\ credit\ benefits\ arena|petanque\ credit\ benefit\ stadium|petanque\ credit\ benefits\ stadium|petanque\ credit\ benefit\ venue|petanque\ credit\ benefits\ venue|petanque\ credit\ benefit\ campus|petanque\ credit\ benefits\ campus|petanque\ credit\ benefit\ facility|petanque\ credit\ benefits\ facility|petanque\ credit\ benefit\ complex|petanque\ credit\ benefits\ complex|petanque\ credit\ benefit\ pavilion|petanque\ credit\ benefits\ pavilion|petanque\ credit\ benefit\ terrace|petanque\ credit\ benefits\ terrace|petanque\ credit\ benefit\ balcony|petanque\ credit\ benefits\ balcony|petanque\ credit\ benefit\ deck|petanque\ credit\ benefits\ deck|petanque\ credit\ benefit\ patio|petanque\ credit\ benefits\ patio|petanque\ credit\ benefit\ \$4500|petanque\ credit\ benefits\ \$4500|petanque\ credit\ benefit\ worth\ \$4500|petanque\ credit\ benefits\ worth\ \$4500|petanque\ credit\ benefit\ up\ to\ \$4500|petanque\ credit\ benefits\ up\ to\ \$4500|petanque\ credit\ benefit\ \$825|petanque\ credit\ benefits\ \$825|petanque\ credit\ benefit\ \$875|petanque\ credit\ benefits\ \$875|petanque\ credit\ benefit\ each\ quarter|petanque\ credit\ benefits\ each\ quarter|petanque\ credit\ benefit\ per\ quarter|petanque\ credit\ benefits\ per\ quarter|petanque\ credit\ benefit\ every\ semester|petanque\ credit\ benefits\ every\ semester|petanque\ credit\ benefit\ each\ semester|petanque\ credit\ benefits\ each\ semester|petanque\ credit\ benefit\ per\ semester|petanque\ credit\ benefits\ per\ semester|petanque\ credit\ benefit\ every\ trimester|petanque\ credit\ benefits\ every\ trimester|petanque\ credit\ benefit\^|petanque\ credit\ benefits\^|petanque\ credit\ benefit\#|petanque\ credit\ benefits\#|petanque\ credit\ benefit@|petanque\ credit\ benefits@|•petanque\ credit\ benefit|•petanque\ credit\ benefits|\*\ petanque\ credit\ benefit|\*\ petanque\ credit\ benefits|>\ petanque\ credit\ benefit|>\ petanque\ credit\ benefits|—\ petanque\ credit\ benefit|—\ petanque\ credit\ benefits|–\ petanque\ credit\ benefit|–\ petanque\ credit\ benefits|enjoy\ petanque\ credit\ benefit|enjoy\ petanque\ credit\ benefits|enjoy\ petanque\ credit\ benefit\ program|enjoy\ petanque\ credit\ benefits\ program|get\ petanque\ credit\ benefit|get\ petanque\ credit\ benefits|get\ petanque\ credit\ benefit\ program|get\ petanque\ credit\ benefits\ program|receive\ petanque\ credit\ benefit|receive\ petanque\ credit\ benefits|receive\ petanque\ credit\ benefit\ program|receive\ petanque\ credit\ benefits\ program|offering\ petanque\ credit\ benefit|offering\ petanque\ credit\ benefits|offering\ petanque\ credit\ benefit\ program|offering\ petanque\ credit\ benefits\ program|providing\ petanque\ credit\ benefit|providing\ petanque\ credit\ benefits|providing\ petanque\ credit\ benefit\ program|providing\ petanque\ credit\ benefits\ program|featuring\ petanque\ credit\ benefit|featuring\ petanque\ credit\ benefits|featuring\ petanque\ credit\ benefit\ program|featuring\ petanque\ credit\ benefits\ program|petanque\ credit\ benefit\ \&\ rewards|petanque\ credit\ benefits\ \&\ rewards|petanque\ credit\ benefit\ \+\ rewards|petanque\ credit\ benefits\ \+\ rewards|petanque\ credit\ benefit\ \&\ savings|petanque\ credit\ benefits\ \&\ savings|petanque\ credit\ benefit\ \+\ savings|petanque\ credit\ benefits\ \+\ savings|petanque\ credit\ benefit\ \&\ discounts|petanque\ credit\ benefits\ \&\ discounts|petanque\ credit\ benefit\ \+\ discounts|petanque\ credit\ benefits\ \+\ discounts|‹petanque\ credit\ benefit›|‹petanque\ credit\ benefits›|„petanque\ credit\ benefit“|„petanque\ credit\ benefits“|〈petanque\ credit\ benefit〉|〈petanque\ credit\ benefits〉|​petanque\ credit\ benefit|​petanque\ credit\ benefits|petanque\ credit\ benefit​|petanque\ credit\ benefits​|⁠petanque\ credit\ benefit|⁠petanque\ credit\ benefits|petanque\ credit\ benefit⁠|petanque\ credit\ benefits⁠|﻿petanque\ credit\ benefit|﻿petanque\ credit\ benefits|petanque\ credit\ benefit﻿|petanque\ credit\ benefits﻿|great\ petanque\ credit\ benefit|great\ petanque\ credit\ benefits|great\ petanque\ credit\ benefit\ program|discounted\ petanque\ credit\ benefit|discounted\ petanque\ credit\ benefits|discounted\ petanque\ credit\ benefit\ program|employer\-paid\ petanque\ credit\ benefit|employer\-paid\ petanque\ credit\ benefits|employer\-paid\ petanque\ credit\ benefit\ program|company\-paid\ petanque\ credit\ benefit|company\-paid\ petanque\ credit\ benefits|company\-paid\ petanque\ credit\ benefit\ program|exclusive\ petanque\ credit\ benefit|exclusive\ petanque\ credit\ benefits|exclusive\ petanque\ credit\ benefit\ program|premium\ petanque\ credit\ benefit|premium\ petanque\ credit\ benefits|premium\ petanque\ credit\ benefit\ program|petanque\ credit\ benefit\ after\ probation|petanque\ credit\ benefits\ after\ probation|petanque\ credit\ benefit\ for\ part\-time\ employees|petanque\ credit\ benefits\ for\ part\-time\ employees|petanque\ credit\ benefit\ for\ full\-time\ employees|petanque\ credit\ benefits\ for\ full\-time\ employees|petanque\ credit\ benefit\?\?|petanque\ credit\ benefits\?\?|petanque\ credit\ benefits!\?|petanque\ credit\ benefit\ for\ customers|petanque\ credit\ benefits\ for\ customers|petanque\ credit\ benefit\ for\ clients|petanque\ credit\ benefits\ for\ clients|petanque\ credit\ benefits\ for\ members|petanque\ credit\ benefit\ for\ subscribers|petanque\ credit\ benefits\ for\ subscribers|petanque\ credit\ benefit\ for\ patrons|petanque\ credit\ benefits\ for\ patrons|petanque\ credit\ benefit\ for\ shoppers|petanque\ credit\ benefits\ for\ shoppers|petanque\ credit\ benefit\ for\ buyers|petanque\ credit\ benefits\ for\ buyers|petanque\ credit\ benefit\ for\ users|petanque\ credit\ benefits\ for\ users|petanque\ credit\ benefit\ studio|petanque\ credit\ benefits\ studio|petanque\ credit\ benefit\ gymnasium|petanque\ credit\ benefits\ gymnasium|petanque\ credit\ benefit\ courtyard|petanque\ credit\ benefits\ courtyard|petanque\ credit\ benefit\ garden|petanque\ credit\ benefits\ garden|petanque\ credit\ benefit\ rooftop|petanque\ credit\ benefits\ rooftop|petanque\ credit\ benefit\ clubhouse|petanque\ credit\ benefits\ clubhouse|petanque\ credit\ benefit\ lodge|petanque\ credit\ benefits\ lodge|petanque\ credit\ benefit\ resort|petanque\ credit\ benefits\ resort|petanque\ credit\ benefit\ \$5000|petanque\ credit\ benefits\ \$5000|petanque\ credit\ benefit\ worth\ \$5000|petanque\ credit\ benefits\ worth\ \$5000|petanque\ credit\ benefit\ up\ to\ \$5000|petanque\ credit\ benefits\ up\ to\ \$5000|petanque\ credit\ benefit\ \$925|petanque\ credit\ benefits\ \$925|petanque\ credit\ benefit\ \$975|petanque\ credit\ benefits\ \$975|petanque\ credit\ benefit\ per\ annum|petanque\ credit\ benefits\ per\ annum|petanque\ credit\ benefit\ each\ trimester|petanque\ credit\ benefits\ each\ trimester|petanque\ credit\ benefit\ per\ trimester|petanque\ credit\ benefits\ per\ trimester|petanque\ credit\ benefit\ every\ academic\ year|petanque\ credit\ benefits\ every\ academic\ year|petanque\ credit\ benefit\ each\ academic\ year|petanque\ credit\ benefits\ each\ academic\ year|claim\ petanque\ credit\ benefit|claim\ petanque\ credit\ benefits|redeem\ petanque\ credit\ benefit|redeem\ petanque\ credit\ benefits|unlock\ petanque\ credit\ benefit|unlock\ petanque\ credit\ benefits|access\ petanque\ credit\ benefit|access\ petanque\ credit\ benefits|explore\ petanque\ credit\ benefit|explore\ petanque\ credit\ benefits|discover\ petanque\ credit\ benefit|discover\ petanque\ credit\ benefits|petanque\ credit\ benefit\ \&\ bonuses|petanque\ credit\ benefits\ \&\ bonuses|petanque\ credit\ benefit\ \+\ bonuses|petanque\ credit\ benefits\ \+\ bonuses|petanque\ credit\ benefit\ \&\ offers|petanque\ credit\ benefits\ \&\ offers|petanque\ credit\ benefit\ \+\ offers|petanque\ credit\ benefits\ \+\ offers|petanque\ credit\ benefit\ \&\ deals|petanque\ credit\ benefits\ \&\ deals|petanque\ credit\ benefit\ \+\ deals|petanque\ credit\ benefits\ \+\ deals|《petanque\ credit\ benefit》|《petanque\ credit\ benefits》|「petanque\ credit\ benefit」|「petanque\ credit\ benefits」|【petanque\ credit\ benefit】|【petanque\ credit\ benefits】|petanque\ credit\ benefit%|petanque\ credit\ benefits%|amazing\ petanque\ credit\ benefit|amazing\ petanque\ credit\ benefits|amazing\ petanque\ credit\ benefit\ program|wonderful\ petanque\ credit\ benefit|wonderful\ petanque\ credit\ benefits|wonderful\ petanque\ credit\ benefit\ program|outstanding\ petanque\ credit\ benefit|outstanding\ petanque\ credit\ benefits|outstanding\ petanque\ credit\ benefit\ program|exceptional\ petanque\ credit\ benefit|exceptional\ petanque\ credit\ benefits|exceptional\ petanque\ credit\ benefit\ program|special\ petanque\ credit\ benefit|special\ petanque\ credit\ benefits|special\ petanque\ credit\ benefit\ program|unique\ petanque\ credit\ benefit|unique\ petanque\ credit\ benefits|unique\ petanque\ credit\ benefit\ program|\$200\ petanque\ credit\ benefit|\$200\ petanque\ credit\ benefits|\$500\ petanque\ credit\ benefit|\$500\ petanque\ credit\ benefits|petanque\ credit\ benefit\ up\ to\ \$500|petanque\ credit\ benefits\ up\ to\ \$500|petanque\ credit\ benefit\ on\ fridays|petanque\ credit\ benefits\ on\ fridays|petanque\ credit\ benefit\ on\ weekends|petanque\ credit\ benefits\ on\ weekends|petanque\ credit\ benefit\ every\ friday|petanque\ credit\ benefit\ each\ friday|petanque\ credit\ benefit\ for\ athletes|petanque\ credit\ benefits\ for\ athletes|petanque\ credit\ benefit\ for\ players|petanque\ credit\ benefits\ for\ players|petanque\ credit\ benefit\ for\ coaches|petanque\ credit\ benefits\ for\ coaches|petanque\ credit\ benefit\ for\ referees|petanque\ credit\ benefits\ for\ referees|petanque\ credit\ benefit\ for\ spectators|petanque\ credit\ benefits\ for\ spectators|petanque\ credit\ benefit\ for\ fans|petanque\ credit\ benefits\ for\ fans|petanque\ credit\ benefit\ for\ supporters|petanque\ credit\ benefits\ for\ supporters|petanque\ credit\ benefit\ field|petanque\ credit\ benefits\ field|petanque\ credit\ benefit\ court|petanque\ credit\ benefits\ court|petanque\ credit\ benefit\ pitch|petanque\ credit\ benefits\ pitch|petanque\ credit\ benefit\ rink|petanque\ credit\ benefits\ rink|petanque\ credit\ benefit\ pool|petanque\ credit\ benefits\ pool|petanque\ credit\ benefit\ track|petanque\ credit\ benefits\ track|petanque\ credit\ benefit\ trail|petanque\ credit\ benefits\ trail|petanque\ credit\ benefit\ beach|petanque\ credit\ benefits\ beach|petanque\ credit\ benefit\ \$5500|petanque\ credit\ benefits\ \$5500|petanque\ credit\ benefit\ worth\ \$5500|petanque\ credit\ benefits\ worth\ \$5500|petanque\ credit\ benefit\ up\ to\ \$5500|petanque\ credit\ benefits\ up\ to\ \$5500|petanque\ credit\ benefit\ \$1025|petanque\ credit\ benefits\ \$1025|petanque\ credit\ benefit\ \$1075|petanque\ credit\ benefits\ \$1075|petanque\ credit\ benefit\ each\ season|petanque\ credit\ benefits\ each\ season|petanque\ credit\ benefit\ per\ season|petanque\ credit\ benefits\ per\ season|petanque\ credit\ benefit\ every\ term|petanque\ credit\ benefits\ every\ term|petanque\ credit\ benefit\ each\ term|petanque\ credit\ benefits\ each\ term|petanque\ credit\ benefit\ per\ term|petanque\ credit\ benefits\ per\ term|join\ petanque\ credit\ benefit|join\ petanque\ credit\ benefits|try\ petanque\ credit\ benefit|try\ petanque\ credit\ benefits|book\ petanque\ credit\ benefit|book\ petanque\ credit\ benefits|reserve\ petanque\ credit\ benefit|reserve\ petanque\ credit\ benefits|schedule\ petanque\ credit\ benefit|schedule\ petanque\ credit\ benefits|attend\ petanque\ credit\ benefit|attend\ petanque\ credit\ benefits|petanque\ credit\ benefit\ \&\ prizes|petanque\ credit\ benefits\ \&\ prizes|petanque\ credit\ benefit\ \+\ prizes|petanque\ credit\ benefits\ \+\ prizes|petanque\ credit\ benefit\ \&\ gifts|petanque\ credit\ benefits\ \&\ gifts|petanque\ credit\ benefit\ \+\ gifts|petanque\ credit\ benefits\ \+\ gifts|petanque\ credit\ benefit\ \&\ treats|petanque\ credit\ benefits\ \&\ treats|petanque\ credit\ benefit\ \+\ treats|petanque\ credit\ benefits\ \+\ treats|〔petanque\ credit\ benefit〕|〔petanque\ credit\ benefits〕|『petanque\ credit\ benefit』|『petanque\ credit\ benefits』|petanque\ credit\ benefit_|petanque\ credit\ benefits_|petanque\ credit\ benefit>|petanque\ credit\ benefits>)[.!)]?$/.test(x));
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
