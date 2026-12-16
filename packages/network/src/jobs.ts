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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:swing\ pass\ benefit|swing\ pass\ benefit\ program|swing\ pass\ provided\ benefit|swing\ pass\ allowance\ benefit|swing\ pass\ stipend\ benefit|swing\ pass\ coverage\ benefit|swing\ pass\ perk\ benefit\ program|swing\ pass\ access\ benefit\ program|swing\ pass\ benefit\ provided|employee\ swing\ pass\ benefit|swing\ pass\ benefit\ program\ provided|swing\ pass\ benefits|swing\ pass\ benefit\ included|swing\ pass\ benefit\ package|includes\ swing\ pass\ benefit|free\ swing\ pass\ benefit|swing\ pass\ benefit\-program|swing\-pass\ benefit\-program|swing\ pass\ benefit\ plan|swing\ pass\ benefit\ offered|swing\ pass\ benefits\ program|swing\ pass\-benefit|swing\-pass\ benefit|swing\-pass\-benefit|swing\ pass\-benefit\ program|swing\ pass\ benefits\ package|employee\ swing\ pass\ benefits|swing\ pass\ benefits\ included|swing\-pass\ benefits|swing\ pass\ benefits\ plan|swing\ pass\ benefits\ offered|includes\ swing\ pass\ benefits|free\ swing\ pass\ benefits|a\ swing\ pass\ benefit|the\ swing\ pass\ benefit|\(swing\ pass\ benefit\)|swing\ pass\ benefit\?|swing\ pass\ benefit:|swing\ pass\ benefits\ program\ provided|swing–pass\ benefit|a\ swing\ pass\ benefits|the\ swing\ pass\ benefits|free\ swing\ pass\ benefits\ program|includes\ swing\ pass\ benefit\ program|free\ swing\ pass\ benefit\ program|swing\ pass\ benefit\ available|swing\ pass\ benefits\ available|employee\ swing\ pass\ benefits\ program|our\ swing\ pass\ benefit|with\ swing\ pass\ benefit|swing\ pass–benefit|swing\ pass\ benefit\ for\ employees|swing\ pass\ benefits\ for\ employees|swing\ pass\ benefit\ for\ all\ employees|swing\ pass\ benefits\ for\ all\ employees|swing\ pass\ benefit\ for\ staff|swing\ pass\ benefits\ for\ staff|swing\ pass\ benefit\ for\ all\ staff|swing\ pass\ benefits\ for\ all\ staff|swing—pass\ benefit|swing\ pass—benefit|swing—pass\ benefits|swing\ pass—benefits|swing–pass\ benefits|swing\ pass–benefits|swing\ pass\-benefits|swing\-pass\-benefits|swing\ pass\-benefits\ program|swing\-pass\ benefits\ program|swing\-pass\ benefit\ program|swing\-pass\ benefit\ plan|swing\-pass\ benefits\ plan|swing\ pass\ benefit\ programs|swing\ pass\ benefits\ programs|swing\ pass\ benefits\-program|swing–pass\ benefit\ program|swing—pass\ benefit\ program|a\ swing\ pass\ benefit\ program|the\ swing\ pass\ benefit\ program|a\ swing\ pass\ benefits\ program|swing–pass–benefit|swing–pass–benefits|swing—pass—benefit|swing\ pass\ benefit\ for\ team|swing\ pass\ benefits\ for\ team|swing\ pass\ benefit\ for\ the\ team|swing\ pass\ benefits\ for\ the\ team|including\ swing\ pass\ benefit|including\ swing\ pass\ benefits|includes\ a\ swing\ pass\ benefit|includes\ the\ swing\ pass\ benefit|including\ a\ swing\ pass\ benefit|including\ the\ swing\ pass\ benefit|your\ swing\ pass\ benefit|swing\ pass\ benefit\ packages|swing\ pass\ benefit\ plans|swing\ pass\ benefits\ packages|swing\ pass\ benefits\ plans|swing\ pass\ benefit\ for\ everyone|swing\ pass\ benefits\ for\ everyone|swing\ pass\ benefit\ for\ members|swing\ pass\ benefit\ for\ workers|swing—pass—benefits|swing\ pass\ benefit\ for\ team\ members|swing\ pass\ benefits\ for\ team\ members|swing\ pass\ benefit\ for\ the\ team\ members|swing\ pass\ benefits\ for\ the\ team\ members|swing\ pass\ benefit\ for\ all\ team\ members|swing\ pass\ benefit\ for\ colleagues|swing\ pass\ benefits\ for\ colleagues|swing\ pass\ benefit\ for\ teammates|swing\ pass\ benefits\ for\ teammates|swing\ pass\ benefits\ for\ workers|swing\ pass\ benefit\ for\ all\ workers|swing\ pass\ benefit\ for\ personnel|swing\ pass\ benefits\ for\ personnel|swing\ pass\ benefits\ for\ all\ workers|swing\ pass\ benefits\ for\ all\ team\ members|swing\ pass\ benefit\ for\ all\ colleagues|swing\ pass\ benefits\ for\ all\ colleagues|swing\ pass\ benefit\ for\ all\ teammates|swing\ pass\ benefits\ for\ all\ teammates|swing\ pass\ benefit\ for\ all\ personnel|swing\ pass\ benefits\ for\ all\ personnel|swing\ pass\ benefits\ for\ all\ members|swing\ pass\ benefit\ for\ all\ members|swing\ pass\ benefit\ program\ for\ employees|swing\ pass\ benefits\ program\ for\ employees|swing\ pass\ benefit\ plan\ for\ staff|swing\ pass\ benefits\ plan\ for\ staff|swing\ pass\ benefit\ program\ for\ staff|swing\ pass\ benefit\ plan\ for\ employees|swing\ pass\ benefits\ program\ for\ staff|swing\ pass\ benefits\ plan\ for\ employees|swing\ pass\ benefit\ for\ our\ staff|swing\ pass\ benefits\ for\ our\ staff|swing\ pass\ benefit\ for\ our\ team|swing\ pass\ benefits\ for\ our\ team|swing\ pass\ benefit\ for\ our\ employees|employee\ swing\ pass\ benefit\ program|employee\ swing\ pass\ benefit\ plan|employees\ swing\ pass\ benefit\ program|staff\ swing\ pass\ benefit\ program|monthly\ swing\ pass\ benefit|monthly\ swing\ pass\ benefits|monthly\ swing\ pass\ benefit\ program|monthly\ swing\ pass\ benefits\ program|monthly\ swing\ pass\ benefit\ plan|monthly\ swing\ pass\ benefits\ plan|free\ swing\ pass\ benefit\ plan|free\ swing\ pass\ benefits\ plan|swing\ pass\ benefit\ plan\ provided|swing\ pass\ benefits\ plan\ provided|swing\ pass\ benefit\ package\ provided|our\ swing\ pass\ benefits|swing\-pass\ benefit\ for\ staff|swing\-pass\ benefits\ for\ staff|swing\-pass\ benefit\ for\ employees|swing\-pass\ benefit\ for\ team|swing\-pass\ benefit\ for\ all\ employees|swing\-pass\ benefit\ for\ all\ staff|swing\ pass\ benefit\ for\ contractors|swing\ pass\ benefits\ for\ contractors|swing\ pass\ benefit\ scheme|swing\ pass\ benefits\ scheme|a\ swing\-pass\-benefit|a\ swing\-pass\ benefit|a\ swing\ pass\-benefit|the\ swing\-pass\-benefit|the\ swing\-pass\ benefits|the\ swing\ pass\-benefits|the\ swing\-pass\-benefits|swing\-pass\ benefits\ programs|swing\-pass\-benefits\ programs|swing\ pass\-benefits\ programs|annual\ swing\ pass\ benefit|annual\ swing\ pass\ benefits|annual\ swing\ pass\ benefit\ program|annual\ swing\ pass\ benefit\ plan|swing\ pass\ benefit\ for\ interns|swing\ pass\ benefits\ for\ interns|swing\ pass\ benefit\ program\ for\ interns|generous\ swing\ pass\ benefit|generous\ swing\ pass\ benefits|swing\ pass\ benefit\ for\ you|swing\ pass\ benefits\ for\ you|with\ a\ swing\ pass\ benefit|with\ a\ swing\ pass\ benefits|swing\ pass\ benefit\ program\ for\ team|swing\ pass\ benefits\ program\ for\ team|swing\ pass\ benefit\ plan\ for\ team|swing\ pass\ benefits\ plan\ for\ team|swing\ pass\ benefit\ program\ for\ the\ team|swing\ pass\ benefit\ plan\ for\ the\ team|swing\ pass\ benefit\ program\ for\ our\ team|swing\ pass\ benefit\ plan\ for\ our\ team|swing\ pass\ benefit\ package\ for\ team|swing\ pass\ benefits\ package\ for\ team|swing\ pass\ benefit\ programs\ for\ team|swing\ pass\ benefit\ plans\ for\ team|swing\ pass\ benefit\ for\ new\ hires|swing\ pass\ benefits\ for\ new\ hires|swing\ pass\ benefit\ program\ for\ new\ hires|quarterly\ swing\ pass\ benefit|quarterly\ swing\ pass\ benefits|quarterly\ swing\ pass\ benefit\ program|quarterly\ swing\ pass\ benefit\ plan|swing\ passs\ benefit|swing\ passs\ benefits|swing\ pass\ benefit\ monthly|swing\ pass\ benefits\ monthly|wellness\ swing\ pass\ benefit|swing\ pass\ benefit\.\.\.|swing\ pass\ benefit\ program\ for\ all\ employees|swing\ pass\ benefit\ plan\ for\ all\ staff|swing\ pass\ benefit\ package\ for\ employees|swing\ pass\ benefit\ program\ for\ contractors|swing\ pass\ benefit\ scheme\ for\ employees|swing\ pass\ benefit\ available\ for\ employees|swing\ pass\ benefit\ included\ for\ staff|swing\ pass\ benefit\ stipend|swing\ pass\ benefit\ of\ \$100|swing\ pass\ benefits\ program\ for\ all\ employees|swing\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ swing\ pass\ benefit|free\ monthly\ swing\ pass\ benefits|monthly\ free\ swing\ pass\ benefit|free\ weekly\ swing\ pass\ benefit|free\ annual\ swing\ pass\ benefit|free\ quarterly\ swing\ pass\ benefit|weekly\ swing\ pass\ benefit|weekly\ swing\ pass\ benefits|daily\ swing\ pass\ benefit|daily\ swing\ pass\ benefits|generous\ swing\ pass\ benefit\ program|generous\ swing\ pass\ benefits\ program|generous\ swing\ pass\ benefit\ plan|generous\ swing\ pass\ benefit\ package|monthly\ swing\ pass\ benefit\ package|monthly\ swing\ pass\ benefits\ package|annual\ swing\ pass\ benefit\ package|quarterly\ swing\ pass\ benefit\ package|weekly\ swing\ pass\ benefit\ package|monthly\ swing\ pass\ stipend\ benefit|swing\ pass\ benefit\ entitlement|swing\ pass\ benefits\ entitlement|swing\ pass\ benefit\ offer|swing\ pass\ benefits\ offer|swing\ pass\ benefit\ perk|swing\ pass\ benefits\ perk|swing\ pass\ benefit\ available\ for\ staff|swing\ pass\ benefit\ \(included\)|swing\ pass\ benefits\ \(included\)|free\ swing\ pass\ benefit\ for\ staff|free\ swing\ pass\ benefits\ for\ staff|free\ swing\ pass\ benefit\ for\ employees|free\ swing\ pass\ benefits\ for\ employees|free\ swing\ pass\ benefit\ for\ team|free\ swing\ pass\ benefit\ for\ all\ staff|free\ swing\ pass\ benefit\ for\ our\ staff|free\ swing\ pass\ benefit\ for\ our\ team|our\ swing\ pass\ benefit\ program|our\ swing\ pass\ benefits\ program|our\ swing\ pass\ benefit\ plan|our\ swing\ pass\ benefits\ plan|our\ swing\ pass\ benefit\ package|our\ swing\ pass\ benefits\ package|your\ swing\ pass\ benefit\ program|your\ swing\ pass\ benefit\ plan|swing\ pass\ benefit\ for\ remote\ staff|swing\ pass\ benefits\ for\ remote\ staff|swing\ pass\ benefit\ for\ remote\ employees|swing\ pass\ benefits\ for\ remote\ employees|swing\ pass\ benefit\ for\ remote\ team|swing\ pass\ benefit\ for\ remote\ workers|swing\ pass\ benefit\ for\ remote\ team\ members|remote\ swing\ pass\ benefit|remote\ swing\ pass\ benefits|remote\ swing\ pass\ benefit\ program|swing\ pass\ benefit\ for\ hybrid\ staff|swing\ pass\ benefit\ for\ hybrid\ employees|hybrid\ swing\ pass\ benefit|swing\ pass\ benefit\ for\ on\-site\ staff|staff\ swing\ pass\ benefit|staff\ swing\ pass\ benefits|swing\ pass\ benefit\ schemes|swing\ pass\ benefits\ schemes|swing\ pass\ benefit\ of\ \$50|swing\ pass\ benefits\ of\ \$50|swing\ pass\ benefit\ of\ \$25|swing\ pass\ benefit\ of\ \$200|monthly\ free\ swing\ pass\ benefits|free\ monthly\ swing\ pass\ benefit\ program|with\ swing\ pass\ benefits|with\ the\ swing\ pass\ benefit|with\ the\ swing\ pass\ benefits|our\ swing\ pass\ benefit\ for\ staff|our\ swing\ pass\ benefits\ for\ staff|our\ swing\ pass\ benefit\ for\ employees|our\ swing\ pass\ benefit\ for\ team|your\ swing\ pass\ benefit\ for\ staff|swing\ pass\ benefits\ provided|swing\ pass\ benefit\ provided\ for\ staff|weekly\ swing\ pass\ benefit\ program|weekly\ swing\ pass\ benefits\ program|weekly\ swing\ pass\ benefit\ plan|daily\ swing\ pass\ benefit\ program|swing\ pass\ benefit\ for\ part\-timers|swing\ pass\ benefits\ for\ part\-timers|swing\ pass\ benefit\ for\ part\-time\ staff|swing\ pass\ benefit\ for\ full\-time\ staff|complimentary\ swing\ pass\ benefit|complimentary\ swing\ pass\ benefits|swing\ pass\ benefit\ for\ vendors|swing\ pass\ benefits\ for\ vendors|swing\ pass\ benefit\ onsite|swing\ pass\ benefits\ onsite|swing\ pass\ benefit\ on\-site|swing\ pass\ benefit\ for\ seasonal\ staff|swing\ pass\ benefits\ for\ seasonal\ staff|swing\ pass\ benefit\ for\ temporary\ staff|swing\ pass\ benefits\ for\ temporary\ staff|swing\ pass\ benefit\ for\ contract\ staff|swing\ pass\ benefits\ for\ contract\ staff|swing\ pass\ benefits\ for\ on\-site\ staff|swing\ pass\ benefits\ for\ on\-site\ employees|swing\ pass\ benefits\ for\ hybrid\ staff|swing\ pass\ benefits\ for\ hybrid\ employees|swing\ pass\ benefit\ for\ hybrid\ team|swing\ pass\ benefits\ for\ hybrid\ team|swing\ pass\ benefits\ for\ remote\ workers|swing\ pass\ benefit\ for\ on\-site\ team|swing\ pass\ benefits\ for\ on\-site\ team|swing\ pass\ benefit\ for\ on\-site\ workers|swing\ pass\ benefits\ for\ on\-site\ workers|swing\ pass\ benefit\ included\ for\ everyone|swing\ pass\ benefits\ included\ for\ everyone|swing\ pass\ benefit\ \(free\)|swing\ pass\ benefits\ \(free\)|swing\ pass\ benefit\ for\ seasonal\ employees|swing\ pass\ benefit\ for\ temporary\ employees|seasonal\ swing\ pass\ benefit|temporary\ swing\ pass\ benefit|swing\ pass\ benefit\ for\ seasonal\ workers|swing\ pass\ benefits\ for\ seasonal\ workers|swing\ pass\ benefit\ for\ contract\ workers|swing\ pass\ benefits\ for\ contract\ workers|swing\ pass\ benefit\ for\ hybrid\ workers|swing\ pass\ benefits\ for\ hybrid\ workers|swing\ pass\ benefit\ options|swing\ pass\ benefits\ options|swing\ pass\ benefit\ option|swing\ pass\ benefit\ for\ volunteers|swing\ pass\ benefits\ for\ volunteers|swing\ pass\ benefits\?|swing\ pass\ benefits:|swing\ pass\ benefits\.|swing\ pass\ benefits!|swing\ pass\ benefits\)|swing\ pass\ benefit\ included\ for\ all|employees\ swing\ pass\ benefit|employees\ swing\ pass\ benefits|a\ swing\ pass\ benefit\ for\ employees|a\ swing\ pass\ benefit\ for\ staff|the\ swing\ pass\ benefit\ for\ employees|the\ swing\ pass\ benefit\ for\ staff|swing\ pass\ benefit\ for\ the\ whole\ team|swing\ pass\ benefits\ for\ the\ whole\ team|swing\ pass\ benefit\ for\ everybody|swing\ pass\ benefits\ for\ everybody|paid\ swing\ pass\ benefit|paid\ swing\ pass\ benefits|swing\ pass\ benefit\ reimbursement|swing\ pass\ benefits\ reimbursement|swing\ pass\ benefit\ for\ new\ staff|swing\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ swing\ pass\ benefit|includes\ generous\ swing\ pass\ benefit|swing\ pass\ benefit\ for\ new\ employees|swing\ pass\ benefits\ for\ new\ employees|swing\ pass\ benefit\ for\ all|swing\ pass\ benefits\ for\ all|swing\ pass\ benefit\ for\ the\ staff|swing\ pass\ benefits\ for\ the\ staff|swing\ pass\ benefit\ for\ the\ employees|swing\ pass\ benefits\ for\ the\ employees|swing\ pass\ benefit\ for\ people|swing\ pass\ benefits\ for\ people|swing\ pass\ benefit\ for\ the\ office|swing\ pass\ benefits\ for\ the\ office|offers\ swing\ pass\ benefit|offers\ swing\ pass\ benefits|swing\ pass\ benefit\ at\ no\ cost|swing\ pass\ benefits\ at\ no\ cost|swing\ pass\ benefit\ annually|swing\ pass\ benefits\ annually|swing\ pass\ benefit\ yearly|swing\ pass\ benefits\ yearly|swing\ pass\ benefit\ for\ staff\ members|swing\ pass\ benefits\ for\ staff\ members|swing\ pass\ benefit\ of\ \$75|swing\ pass\ benefit\ of\ \$150|swing\ pass\ benefit\ of\ \$1000|yearly\ swing\ pass\ benefit|yearly\ swing\ pass\ benefits|we\ offer\ a\ swing\ pass\ benefit|we\ offer\ swing\ pass\ benefit|swing\ pass\ benefit\ applies|swing\ pass\ benefits\ apply|swing\ pass\ benefit\ eligibility|swing\ pass\ benefits\ eligibility|swing\ pass\ benefit\ for\ freelancers|swing\ pass\ benefits\ for\ freelancers|swing\ pass\ benefit\ for\ gig\ workers|swing\ pass\ benefit\ for\ shift\ workers|swing\ pass\ benefit\ for\ night\ staff|swing\ pass\ benefit\ for\ weekend\ staff|swing\ pass\ benefit\ for\ hourly\ staff|swing\ pass\ benefit\ for\ managers|swing\ pass\ benefit\ for\ directors|swing\ pass\ benefit\ for\ drivers|swing\ pass\ benefit\ for\ nurses|swing\ pass\ benefit\ for\ trainees|swing\ pass\ benefit\ for\ part\-time\ workers|swing\ pass\ benefits\ for\ part\-time\ workers|swing\ pass\ benefit\ for\ full\-time\ workers|swing\ pass\ benefits\ for\ full\-time\ workers|swing\ pass\ benefit\ for\ our\ contractors|swing\ pass\ benefits\ for\ our\ contractors|swing\ pass\ benefit\ of\ \$250|swing\ pass\ benefit\ of\ \$300|swing\ pass\ benefit\ worth\ \$100|swing\ pass\ benefit\ worth\ \$500|swing\ pass\ benefit\ up\ to\ \$100|swing\ pass\ benefits\ up\ to\ \$100|swing\ pass\ benefit\ \(monthly\)|swing\ pass\ benefits\ \(monthly\)|swing\ pass\ benefit\ \(remote\)|swing\ pass\ benefit\ \(for\ employees\)|swing\ pass\ benefit\ subsidy|swing\ pass\ benefit\ discount|swing\ pass\ benefit\ voucher|subsidized\ swing\ pass\ benefit|subsidized\ swing\ pass\ benefits|company\ swing\ pass\ benefit|company\ swing\ pass\ benefits|swing\ pass\ benefit\ –\ program|swing\ pass\ benefit\ –\ included|swing\ pass\ benefit!!|swing\ pass\ benefits!!|swing\ pass\ benefit!\?|swing\ pass\ benefit\ for\ students|swing\ pass\ benefits\ for\ students|swing\ pass\ benefit\ for\ learners|swing\ pass\ benefits\ for\ learners|swing\ pass\ benefit\ for\ pupils|swing\ pass\ benefit\ for\ teachers|swing\ pass\ benefit\ for\ parents|swing\ pass\ benefit\ for\ graduates|swing\ pass\ benefit\ for\ alumni|swing\ pass\ benefit\ for\ a\ student|student\ swing\ pass\ benefit|student\ swing\ pass\ benefits|swing\ pass\ benefit\ credit|swing\ pass\ benefits\ credit|swing\ pass\ benefit\ credits|swing\ pass\ benefit\ worth\ \$250|swing\ pass\ benefits\ worth\ \$250|swing\ pass\ benefit\ worth\ \$50|swing\ pass\ benefit\ worth\ \$200|swing\ pass\ benefit\ worth\ \$75|swing\ pass\ benefit\ worth\ \$150|swing\ pass\ benefit\ of\ \$500|swing\ pass\ benefits\ of\ \$500|swing\ pass\ benefit\ up\ to\ \$250|swing\ pass\ benefits\ up\ to\ \$250|swing\ pass\ benefit\ allowance|swing\ pass\ benefits\ allowance|swing\ pass\ benefit\ cashback|swing\ pass\ benefit\ rebate|swing\ pass\ benefit\ refund|swing\ pass\ benefit\-programs|swing\ pass\ benefits\-programs|swing\ pass\ benefit\-plans|swing\ pass\ benefit\-packages|swing\ pass\ benefit–program|swing\ pass\ benefit–programs|swing\ pass\ benefit–plan|swing\ pass\ benefit–plans|swing\ pass\ benefit–package|swing\ pass\ benefit–packages|swing\ pass\ benefits–program|swing\ pass\ benefits–programs|swing\ pass\ benefit—program|swing\ pass\ benefit—programs|swing\ pass\ benefit—plan|swing\ pass\ benefit—package|swing\ pass\ benefit\ \(staff\)|swing\ pass\ benefits\ \(staff\)|swing\ pass\ benefit\ \(employees\)|swing\ pass\ benefit\ \(team\)|swing\ pass\ benefit\ \(all\ staff\)|swing\ pass\ benefit\ \(everyone\)|swing\ pass\ benefit\ \(for\ staff\)|no\ swing\ pass\ benefit|no\ swing\ pass\ benefits|swing\ pass\ benefit\ policy|swing\ pass\ benefits\ policy|swing\ pass\ benefit\ policies|swing\ pass\ benefits–plan|swing\ pass\ benefits–plans|swing\ pass\ benefits–package|swing\ pass\ benefits–packages|swing\ pass\ benefits—program|swing\ pass\ benefits—programs|swing\ pass\ benefits—plan|swing\ pass\ benefits—plans|swing\ pass\ benefits—package|swing\ pass\ benefits—packages|swing\ pass\ benefit—plans|swing\ pass\ benefit—packages|swing\ pass\ benefit\-perk|swing\ pass\ benefit\-perks|swing\ pass\ benefits\-perk|swing\ pass\ benefit\-scheme|swing\ pass\ benefit\-schemes|swing\ pass\ benefit\-option|swing\ pass\ benefit\-options|swing\ pass\ benefit\-policy|swing\ pass\ benefit\-policies|swing\ pass\ benefit\-entitlement|swing\ pass\ benefit\-reimbursement|swing\ pass\ benefit\-stipend|swing\ pass\ benefit\-allowance|a\ swing\ pass\ benefit\ plan|a\ swing\ pass\ benefit\ plans|a\ swing\ pass\ benefit\ package|a\ swing\ pass\ benefit\ packages|a\ swing\ pass\ benefits\ plan|a\ swing\ pass\ benefits\ package|a\ swing\ pass\ benefit\ perk|a\ swing\ pass\ benefit\ scheme|a\ swing\ pass\ benefit\ policy|the\ swing\ pass\ benefit\ plan|the\ swing\ pass\ benefit\ package|the\ swing\ pass\ benefits\ plan|the\ swing\ pass\ benefits\ package|the\ swing\ pass\ benefit\ perk|the\ swing\ pass\ benefit\ scheme|swing\ pass\ benefit\ today|swing\ pass\ benefits\ today|swing\ pass\ benefit\ now|swing\ pass\ benefits\ now|swing\ pass\ benefit\ plan\ today|swing\ pass\ benefit\ program\ today|swing\ pass\ benefit\ of\ \$400|swing\ pass\ benefits\ of\ \$400|swing\ pass\ benefit\ worth\ \$400|swing\ pass\ benefits\ worth\ \$400|swing\ pass\ benefit\ up\ to\ \$400|swing\ pass\ benefits\ up\ to\ \$400|swing\ pass\ benefit\ of\ \$600|swing\ pass\ benefits\ of\ \$600|swing\ pass\ benefit\ worth\ \$600|swing\ pass\ benefits\ worth\ \$600|swing\ pass\ benefit\ up\ to\ \$600|swing\ pass\ benefits\ up\ to\ \$600|swing\ pass\ benefit\ of\ \$800|swing\ pass\ benefits\ of\ \$800|swing\ pass\ benefit\ worth\ \$800|swing\ pass\ benefits\ worth\ \$800|swing\ pass\ benefit\ up\ to\ \$800|swing\ pass\ benefits\ up\ to\ \$800|swing\ pass\ benefit\ for\ dads|swing\ pass\ benefits\ for\ dads|swing\ pass\ benefit\ for\ fathers|swing\ pass\ benefits\ for\ fathers|swing\ pass\ benefits\ for\ parents|swing\ pass\ benefit\ for\ crew|swing\ pass\ benefits\ for\ crew|swing\ pass\ benefit\ for\ aides|swing\ pass\ benefits\ for\ aides|swing\ pass\ benefit\ for\ temps|swing\ pass\ benefits\ for\ temps|swing\ pass\ benefit\ for\ helpers|swing\ pass\ benefits\ for\ helpers|swing\ pass\ benefit\ for\ apprentices|swing\ pass\ benefits\ for\ apprentices|swing\ pass\ benefit\ for\ applicants|swing\ pass\ benefits\ for\ applicants|swing\ pass\ benefit\ for\ candidates|swing\ pass\ benefits\ for\ candidates|swing\ pass\ benefit\ for\ executives|swing\ pass\ benefits\ for\ executives|swing\ pass\ benefit\ bonus|swing\ pass\ benefits\ bonus|swing\ pass\ benefit\ grant|swing\ pass\ benefits\ grant|swing\ pass\ benefit\ points|swing\ pass\ benefits\ points|swing\ pass\ benefit\ reward|swing\ pass\ benefits\ reward|swing\ pass\ benefit\ coverage|swing\ pass\ benefits\ coverage|swing\ pass\ benefit\ fund|swing\ pass\ benefits\ fund|swing\ pass\ benefit\ support|swing\ pass\ benefits\ support|additional\ swing\ pass\ benefit|additional\ swing\ pass\ benefits|extra\ swing\ pass\ benefit|extra\ swing\ pass\ benefits|swing\ pass\ benefit\ \$400|swing\ pass\ benefits\ \$400|swing\ pass\ benefit\ \$600|swing\ pass\ benefits\ \$600|swing\ pass\ benefit\ \$800|swing\ pass\ benefits\ \$800|swing\ pass\ benefit\ \$900|swing\ pass\ benefits\ \$900|swing\ pass\ benefit\ of\ \$900|swing\ pass\ benefits\ of\ \$900|swing\ pass\ benefit\ worth\ \$900|swing\ pass\ benefits\ worth\ \$900|swing\ pass\ benefit\ up\ to\ \$900|swing\ pass\ benefits\ up\ to\ \$900|swing\ pass\ benefit\ for\ moms|swing\ pass\ benefits\ for\ moms|swing\ pass\ benefit\ for\ mothers|swing\ pass\ benefits\ for\ mothers|swing\ pass\ benefit\ for\ kids|swing\ pass\ benefits\ for\ kids|swing\ pass\ benefit\ for\ children|swing\ pass\ benefits\ for\ children|swing\ pass\ benefit\ for\ seniors|swing\ pass\ benefits\ for\ seniors|swing\ pass\ benefit\ for\ retirees|swing\ pass\ benefits\ for\ retirees|swing\ pass\ benefit\ for\ veterans|swing\ pass\ benefits\ for\ veterans|swing\ pass\ benefit\ for\ spouses|swing\ pass\ benefits\ for\ spouses|swing\ pass\ benefit\ for\ partners|swing\ pass\ benefits\ for\ partners|swing\ pass\ benefit\ for\ families|swing\ pass\ benefits\ for\ families|swing\ pass\ benefit\ for\ dependents|swing\ pass\ benefits\ for\ dependents|swing\ pass\ benefit\ card|swing\ pass\ benefits\ card|swing\ pass\ benefit\ pass|swing\ pass\ benefits\ pass|swing\ pass\ benefit\ access|swing\ pass\ benefits\ access|swing\ pass\ benefit\ entry|swing\ pass\ benefits\ entry|swing\ pass\ benefit\ \$1000|swing\ pass\ benefits\ \$1000|swing\ pass\ benefit\ worth\ \$1000|swing\ pass\ benefits\ worth\ \$1000|swing\ pass\ benefit\ up\ to\ \$1000|swing\ pass\ benefits\ up\ to\ \$1000|swing\ pass\ benefit\ \$125|swing\ pass\ benefits\ \$125|swing\ pass\ benefit\ \$175|swing\ pass\ benefits\ \$175|swing\ pass\ benefit\ for\ grandparents|swing\ pass\ benefits\ for\ grandparents|swing\ pass\ benefit\ for\ toddlers|swing\ pass\ benefits\ for\ toddlers|swing\ pass\ benefit\ for\ infants|swing\ pass\ benefits\ for\ infants|swing\ pass\ benefit\ for\ babies|swing\ pass\ benefits\ for\ babies|swing\ pass\ benefit\ for\ teens|swing\ pass\ benefits\ for\ teens|swing\ pass\ benefit\ for\ teenagers|swing\ pass\ benefits\ for\ teenagers|swing\ pass\ benefit\ for\ adults|swing\ pass\ benefits\ for\ adults|swing\ pass\ benefit\ for\ women|swing\ pass\ benefits\ for\ women|swing\ pass\ benefit\ for\ men|swing\ pass\ benefits\ for\ men|swing\ pass\ benefit\ for\ girls|swing\ pass\ benefits\ for\ girls|swing\ pass\ benefit\ for\ boys|swing\ pass\ benefits\ for\ boys|swing\ pass\ benefit\ ticket|swing\ pass\ benefits\ ticket|swing\ pass\ benefits\ voucher|swing\ pass\ benefit\ membership|swing\ pass\ benefits\ membership|swing\ pass\ benefit\ subscription|swing\ pass\ benefits\ subscription|swing\ pass\ benefit\ \$1500|swing\ pass\ benefits\ \$1500|swing\ pass\ benefit\ worth\ \$1500|swing\ pass\ benefits\ worth\ \$1500|swing\ pass\ benefit\ up\ to\ \$1500|swing\ pass\ benefits\ up\ to\ \$1500|swing\ pass\ benefit\ \$225|swing\ pass\ benefits\ \$225|swing\ pass\ benefit\ \$275|swing\ pass\ benefits\ \$275|swing\ pass\ benefit\ is\ included|swing\ pass\ benefits\ are\ included|swing\ pass\ benefit\ is\ provided|swing\ pass\ benefits\ are\ provided|swing\ pass\ benefit\ \-\ included|swing\ pass\ benefits\ \-\ included|swing\ pass\ benefit\ \-\ provided|swing\ pass\ benefits\ \-\ provided|a\ monthly\ swing\ pass\ benefit|a\ monthly\ swing\ pass\ benefits|the\ monthly\ swing\ pass\ benefit|swing\ pass\ benefit\ per\ month|swing\ pass\ benefits\ per\ month|swing\ pass\ benefit\ per\ year|swing\ pass\ benefits\ per\ year|swing\ pass\ benefit\ \(worth\ \$100\)|swing\ pass\ benefits\ \(worth\ \$100\)|swing\ pass\ benefit\ \&\ more|swing\ pass\ benefits\ \&\ more|swing\ pass\ benefit\ from\ day\ one|swing\ pass\ benefits\ from\ day\ one|swing\ pass\ benefit\ for\ every\ employee|swing\ pass\ benefits\ for\ every\ employee|swing\ pass\ benefit\ for\ each\ employee|swing\ pass\ benefits\ for\ each\ employee|swing\ pass\ benefit\ for\ every\ worker|swing\ pass\ benefits\ for\ every\ worker|swing\ pass\ benefit\ for\ each\ worker|swing\ pass\ benefits\ for\ each\ worker|swing\ pass\ benefit\ for\ employee|swing\ pass\ benefits\ for\ employee|swing\ pass\ benefit\ for\ worker|swing\ pass\ benefits\ for\ worker|swing\ pass\ benefit\ for\ all\ the\ staff|swing\ pass\ benefits\ for\ all\ the\ staff|swing\ pass\ benefit\ for\ all\ the\ employees|swing\ pass\ benefits\ for\ all\ the\ employees|swing\ pass\ benefit\ perks|swing\ pass\ benefits\ perks|swing\ pass\ benefit\ weekly|swing\ pass\ benefits\ weekly|swing\ pass\ benefit\ \$700|swing\ pass\ benefits\ \$700|swing\ pass\ benefit\ \$500|swing\ pass\ benefits\ \$500|swing\ pass\ benefit\ worth\ \$950|swing\ pass\ benefits\ worth\ \$950|swing\ pass\ benefit\ worth\ \$700|swing\ pass\ benefits\ worth\ \$700|swing\ pass\ benefit\ up\ to\ \$700|swing\ pass\ benefits\ up\ to\ \$700|swing\ pass\ benefit\ for\ sons|swing\ pass\ benefits\ for\ sons|swing\ pass\ benefit\ for\ daughters|swing\ pass\ benefits\ for\ daughters|swing\ pass\ benefit\ for\ siblings|swing\ pass\ benefits\ for\ siblings|swing\ pass\ benefit\ for\ brothers|swing\ pass\ benefits\ for\ brothers|swing\ pass\ benefit\ for\ sisters|swing\ pass\ benefits\ for\ sisters|swing\ pass\ benefit\ for\ husbands|swing\ pass\ benefits\ for\ husbands|swing\ pass\ benefit\ for\ wives|swing\ pass\ benefits\ for\ wives|swing\ pass\ benefit\ for\ grandchildren|swing\ pass\ benefits\ for\ grandchildren|swing\ pass\ benefit\ for\ nieces|swing\ pass\ benefits\ for\ nieces|swing\ pass\ benefit\ for\ nephews|swing\ pass\ benefits\ for\ nephews|swing\ pass\ benefit\ for\ uncles|swing\ pass\ benefits\ for\ uncles|swing\ pass\ benefit\ for\ aunts|swing\ pass\ benefits\ for\ aunts|swing\ pass\ benefit\ for\ cousins|swing\ pass\ benefits\ for\ cousins|swing\ pass\ benefit\ wallet|swing\ pass\ benefits\ wallet|swing\ pass\ benefit\ gift|swing\ pass\ benefits\ gift|swing\ pass\ benefit\ coupon|swing\ pass\ benefits\ coupon|swing\ pass\ benefit\ deal|swing\ pass\ benefits\ deal|swing\ pass\ benefit\ credit\ card|swing\ pass\ benefits\ credit\ card|swing\ pass\ benefit\ gift\ card|swing\ pass\ benefits\ gift\ card|swing\ pass\ benefit\ \$2000|swing\ pass\ benefits\ \$2000|swing\ pass\ benefit\ worth\ \$2000|swing\ pass\ benefits\ worth\ \$2000|swing\ pass\ benefit\ up\ to\ \$2000|swing\ pass\ benefits\ up\ to\ \$2000|swing\ pass\ benefit\ \$325|swing\ pass\ benefits\ \$325|swing\ pass\ benefit\ \$375|swing\ pass\ benefits\ \$375|swing\ pass\ benefit…|swing\ pass\ benefits…|swing\ pass\ benefit\ …|swing\ pass\ benefits\ …|swing\ pass\ benefit\-|swing\ pass\ benefits\-|swing\ pass\ benefit\ \-|swing\ pass\ benefits\ \-|swing\ pass\ benefit–|swing\ pass\ benefits–|swing\ pass\ benefit—|swing\ pass\ benefits—|swing\ pass\ benefit\ wallet\ for\ employees|swing\ pass\ benefits\ wallet\ for\ employees|swing\ pass\ benefit\ wallet\ for\ staff|swing\ pass\ benefits\ wallet\ for\ staff|swing\ pass\ benefit\ for\ in\-laws|swing\ pass\ benefits\ for\ in\-laws|swing\ pass\ benefit\ for\ stepchildren|swing\ pass\ benefits\ for\ stepchildren|swing\ pass\ benefit\ for\ stepkids|swing\ pass\ benefits\ for\ stepkids|swing\ pass\ benefit\ for\ foster\ children|swing\ pass\ benefits\ for\ foster\ children|swing\ pass\ benefit\ for\ adopted\ children|swing\ pass\ benefits\ for\ adopted\ children|swing\ pass\ benefit\ for\ godchildren|swing\ pass\ benefits\ for\ godchildren|swing\ pass\ benefit\ for\ grandsons|swing\ pass\ benefits\ for\ grandsons|swing\ pass\ benefit\ for\ granddaughters|swing\ pass\ benefits\ for\ granddaughters|swing\ pass\ benefit\ for\ great\-grandchildren|swing\ pass\ benefits\ for\ great\-grandchildren|swing\ pass\ benefit\ for\ parents\-in\-law|swing\ pass\ benefits\ for\ parents\-in\-law|swing\ pass\ benefit\ for\ mothers\-in\-law|swing\ pass\ benefits\ for\ mothers\-in\-law|swing\ pass\ benefit\ for\ fathers\-in\-law|swing\ pass\ benefits\ for\ fathers\-in\-law|swing\ pass\ benefit\ for\ sisters\-in\-law|swing\ pass\ benefits\ for\ sisters\-in\-law|swing\ pass\ benefit\ for\ brothers\-in\-law|swing\ pass\ benefits\ for\ brothers\-in\-law|swing\ pass\ benefit\ check|swing\ pass\ benefits\ check|swing\ pass\ benefit\ payout|swing\ pass\ benefits\ payout|swing\ pass\ benefit\ app|swing\ pass\ benefits\ app|swing\ pass\ benefit\ portal|swing\ pass\ benefits\ portal|swing\ pass\ benefit\ account|swing\ pass\ benefits\ account|swing\ pass\ benefit\ balance|swing\ pass\ benefits\ balance|swing\ pass\ benefit\ \$2500|swing\ pass\ benefits\ \$2500|swing\ pass\ benefit\ worth\ \$2500|swing\ pass\ benefits\ worth\ \$2500|swing\ pass\ benefit\ up\ to\ \$2500|swing\ pass\ benefits\ up\ to\ \$2500|swing\ pass\ benefit\ \$100|swing\ pass\ benefits\ \$100|swing\ pass\ benefit\ \$425|swing\ pass\ benefits\ \$425|swing\ pass\ benefit\ \$475|swing\ pass\ benefits\ \$475|swing\ pass\ benefit\ each\ month|swing\ pass\ benefits\ each\ month|swing\ pass\ benefit\ every\ month|swing\ pass\ benefits\ every\ month|swing\ pass\ benefit\ each\ year|swing\ pass\ benefits\ each\ year|swing\ pass\ benefit\ every\ year|swing\ pass\ benefits\ every\ year|swing\ pass\ benefit\ each\ week|swing\ pass\ benefits\ each\ week|swing\ pass\ benefit\ every\ week|swing\ pass\ benefits\ every\ week|swing\ pass\ benefit\ each\ day|swing\ pass\ benefits\ each\ day|swing\ pass\ benefit\ every\ day|swing\ pass\ benefits\ every\ day|swing\ pass\ benefit\ per\ week|swing\ pass\ benefits\ per\ week|swing\ pass\ benefit\ per\ day|swing\ pass\ benefits\ per\ day|swing\ pass\ benefit;|swing\ pass\ benefits;|swing\ pass\ benefit,|swing\ pass\ benefits,|swing\ pass\ benefit\ check\ for\ employees|swing\ pass\ benefits\ check\ for\ employees|swing\ pass\ benefit\ account\ for\ staff|swing\ pass\ benefits\ account\ for\ staff|free\ swing\ pass\ benefits\ for\ all\ staff|free\ swing\ pass\ benefit\ for\ all\ employees|free\ swing\ pass\ benefits\ for\ all\ employees|free\ swing\ pass\ benefits\ for\ team|free\ swing\ pass\ benefit\ for\ volunteers|free\ swing\ pass\ benefits\ for\ volunteers|free\ swing\ pass\ benefit\ for\ workers|free\ swing\ pass\ benefits\ for\ workers|free\ swing\ pass\ benefit\ for\ everyone|free\ swing\ pass\ benefits\ for\ everyone|free\ swing\ pass\ benefit\ for\ team\ members|free\ swing\ pass\ benefits\ for\ team\ members|free\ swing\ pass\ benefit\ for\ colleagues|free\ swing\ pass\ benefits\ for\ colleagues|includes\ swing\ pass\ benefit\ for\ staff|includes\ swing\ pass\ benefits\ for\ staff|includes\ swing\ pass\ benefit\ for\ employees|includes\ swing\ pass\ benefits\ for\ employees|includes\ swing\ pass\ benefit\ for\ all\ staff|includes\ swing\ pass\ benefits\ for\ all\ staff|includes\ swing\ pass\ benefit\ for\ all\ employees|includes\ swing\ pass\ benefits\ for\ all\ employees|includes\ swing\ pass\ benefit\ for\ team|includes\ swing\ pass\ benefits\ for\ team|includes\ swing\ pass\ benefit\ for\ volunteers|includes\ swing\ pass\ benefits\ for\ volunteers|includes\ swing\ pass\ benefit\ for\ workers|includes\ swing\ pass\ benefits\ for\ workers|includes\ swing\ pass\ benefit\ for\ everyone|includes\ swing\ pass\ benefits\ for\ everyone|includes\ swing\ pass\ benefit\ for\ team\ members|includes\ swing\ pass\ benefits\ for\ team\ members|includes\ swing\ pass\ benefit\ for\ colleagues|includes\ swing\ pass\ benefits\ for\ colleagues|with\ swing\ pass\ benefit\ for\ staff|with\ swing\ pass\ benefits\ for\ staff|with\ swing\ pass\ benefit\ for\ employees|with\ swing\ pass\ benefits\ for\ employees|with\ swing\ pass\ benefit\ for\ all\ staff|with\ swing\ pass\ benefits\ for\ all\ staff|with\ swing\ pass\ benefit\ for\ all\ employees|with\ swing\ pass\ benefits\ for\ all\ employees|with\ swing\ pass\ benefit\ for\ team|with\ swing\ pass\ benefits\ for\ team|with\ swing\ pass\ benefit\ for\ volunteers|with\ swing\ pass\ benefits\ for\ volunteers|with\ swing\ pass\ benefit\ for\ workers|with\ swing\ pass\ benefits\ for\ workers|with\ swing\ pass\ benefit\ for\ everyone|with\ swing\ pass\ benefits\ for\ everyone|with\ swing\ pass\ benefit\ for\ team\ members|with\ swing\ pass\ benefits\ for\ team\ members|with\ swing\ pass\ benefit\ for\ colleagues|with\ swing\ pass\ benefits\ for\ colleagues|our\ swing\ pass\ benefits\ for\ employees|our\ swing\ pass\ benefit\ for\ all\ staff|our\ swing\ pass\ benefits\ for\ all\ staff|our\ swing\ pass\ benefit\ for\ all\ employees|our\ swing\ pass\ benefits\ for\ all\ employees|our\ swing\ pass\ benefits\ for\ team|our\ swing\ pass\ benefit\ for\ volunteers|our\ swing\ pass\ benefits\ for\ volunteers|our\ swing\ pass\ benefit\ for\ workers|our\ swing\ pass\ benefits\ for\ workers|our\ swing\ pass\ benefit\ for\ everyone|our\ swing\ pass\ benefits\ for\ everyone|our\ swing\ pass\ benefit\ for\ team\ members|our\ swing\ pass\ benefits\ for\ team\ members|our\ swing\ pass\ benefit\ for\ colleagues|our\ swing\ pass\ benefits\ for\ colleagues|your\ swing\ pass\ benefits\ for\ staff|your\ swing\ pass\ benefit\ for\ employees|your\ swing\ pass\ benefits\ for\ employees|your\ swing\ pass\ benefit\ for\ all\ staff|your\ swing\ pass\ benefits\ for\ all\ staff|your\ swing\ pass\ benefit\ for\ all\ employees|your\ swing\ pass\ benefits\ for\ all\ employees|your\ swing\ pass\ benefit\ for\ team|your\ swing\ pass\ benefits\ for\ team|your\ swing\ pass\ benefit\ for\ volunteers|your\ swing\ pass\ benefits\ for\ volunteers|your\ swing\ pass\ benefit\ for\ workers|your\ swing\ pass\ benefits\ for\ workers|your\ swing\ pass\ benefit\ for\ everyone|your\ swing\ pass\ benefits\ for\ everyone|your\ swing\ pass\ benefit\ for\ team\ members|your\ swing\ pass\ benefits\ for\ team\ members|your\ swing\ pass\ benefit\ for\ colleagues|your\ swing\ pass\ benefits\ for\ colleagues|swing\ pass\ benefit\ for\ widows|swing\ pass\ benefits\ for\ widows|swing\ pass\ benefit\ for\ widowers|swing\ pass\ benefits\ for\ widowers|swing\ pass\ benefit\ for\ orphans|swing\ pass\ benefits\ for\ orphans|swing\ pass\ benefit\ for\ foster\ parents|swing\ pass\ benefits\ for\ foster\ parents|swing\ pass\ benefit\ for\ single\ parents|swing\ pass\ benefits\ for\ single\ parents|swing\ pass\ benefit\ for\ new\ parents|swing\ pass\ benefits\ for\ new\ parents|swing\ pass\ benefit\ for\ expecting\ mothers|swing\ pass\ benefits\ for\ expecting\ mothers|swing\ pass\ benefit\ for\ pregnant\ women|swing\ pass\ benefits\ for\ pregnant\ women|swing\ pass\ benefit\ helpline|swing\ pass\ benefits\ helpline|swing\ pass\ benefit\ hotline|swing\ pass\ benefits\ hotline|swing\ pass\ benefit\ center|swing\ pass\ benefits\ center|swing\ pass\ benefit\ centre|swing\ pass\ benefits\ centre|swing\ pass\ benefit\ office|swing\ pass\ benefits\ office|swing\ pass\ benefit\ desk|swing\ pass\ benefits\ desk|swing\ pass\ benefit\ line|swing\ pass\ benefits\ line|swing\ pass\ benefit\ \$3000|swing\ pass\ benefits\ \$3000|swing\ pass\ benefit\ worth\ \$3000|swing\ pass\ benefits\ worth\ \$3000|swing\ pass\ benefit\ up\ to\ \$3000|swing\ pass\ benefits\ up\ to\ \$3000|swing\ pass\ benefit\ \$525|swing\ pass\ benefits\ \$525|swing\ pass\ benefit\ \$575|swing\ pass\ benefits\ \$575|swing\ pass\ benefit\ twice\ a\ month|swing\ pass\ benefits\ twice\ a\ month|swing\ pass\ benefit\ twice\ a\ year|swing\ pass\ benefits\ twice\ a\ year|swing\ pass\ benefit\ once\ a\ month|swing\ pass\ benefits\ once\ a\ month|swing\ pass\ benefit\ once\ a\ year|swing\ pass\ benefits\ once\ a\ year|swing\ pass\ benefit\.\.|swing\ pass\ benefits\.\.|free\ swing\-pass\ benefit|free\ swing\-pass\ benefits|includes\ swing\-pass\ benefit|includes\ swing\-pass\ benefits|with\ swing\-pass\ benefit|with\ swing\-pass\ benefits|our\ swing\-pass\ benefit|our\ swing\-pass\ benefits|your\ swing\-pass\ benefit|your\ swing\-pass\ benefits|a\ swing\-pass\ benefits|the\ swing\-pass\ benefit|monthly\ swing\-pass\ benefit|monthly\ swing\-pass\ benefits|annual\ swing\-pass\ benefit|annual\ swing\-pass\ benefits|generous\ swing\-pass\ benefit|generous\ swing\-pass\ benefits|paid\ swing\-pass\ benefit|paid\ swing\-pass\ benefits|swing\-pass\ benefits\ for\ employees|swing\-pass\ benefits\ for\ all\ staff|swing\-pass\ benefits\ for\ all\ employees|swing\-pass\ benefits\ for\ team|swing\-pass\ benefit\ for\ volunteers|swing\-pass\ benefits\ for\ volunteers|swing\-pass\ benefit\ for\ workers|swing\-pass\ benefits\ for\ workers|swing\-pass\ benefit\ for\ everyone|swing\-pass\ benefits\ for\ everyone|swing\-pass\ benefit\ for\ team\ members|swing\-pass\ benefits\ for\ team\ members|swing\-pass\ benefit\ for\ colleagues|swing\-pass\ benefits\ for\ colleagues|swing\-pass\ benefit\ for\ contractors|swing\-pass\ benefits\ for\ contractors|swing\-pass\ benefit\ for\ interns|swing\-pass\ benefits\ for\ interns|swing\-pass\ benefit\ package|swing\-pass\ benefits\ package|swing\-pass\ benefit\ scheme|swing\-pass\ benefits\ scheme|swing\-pass\ benefit\ policy|swing\-pass\ benefits\ policy|swing\-pass\ benefit\ perk|swing\-pass\ benefits\ perk|swing\-pass\ benefit\ options|swing\-pass\ benefits\ options|swing\ pass\ benefit\ \$3500|swing\ pass\ benefits\ \$3500|swing\ pass\ benefit\ worth\ \$3500|swing\ pass\ benefits\ worth\ \$3500|swing\ pass\ benefit\ up\ to\ \$3500|swing\ pass\ benefits\ up\ to\ \$3500|swing\ pass\ benefit\ \$625|swing\ pass\ benefits\ \$625|swing\ pass\ benefit\ \$675|swing\ pass\ benefits\ \$675|swing\ pass\ benefit\ for\ stepparents|swing\ pass\ benefits\ for\ stepparents|swing\ pass\ benefit\ for\ stepmothers|swing\ pass\ benefits\ for\ stepmothers|swing\ pass\ benefit\ for\ stepfathers|swing\ pass\ benefits\ for\ stepfathers|swing\ pass\ benefit\ for\ godparents|swing\ pass\ benefits\ for\ godparents|swing\ pass\ benefit\ for\ godmothers|swing\ pass\ benefits\ for\ godmothers|swing\ pass\ benefit\ for\ godfathers|swing\ pass\ benefits\ for\ godfathers|swing\ pass\ benefit\ for\ boyfriends|swing\ pass\ benefits\ for\ boyfriends|swing\ pass\ benefit\ for\ girlfriends|swing\ pass\ benefits\ for\ girlfriends|swing\ pass\ benefit\ marketplace|swing\ pass\ benefits\ marketplace|swing\ pass\ benefit\ store|swing\ pass\ benefits\ store|swing\ pass\ benefit\ shop|swing\ pass\ benefits\ shop|swing\ pass\ benefit\ catalog|swing\ pass\ benefits\ catalog|swing\ pass\ benefit\ catalogue|swing\ pass\ benefits\ catalogue|swing\ pass\ benefit\ directory|swing\ pass\ benefits\ directory|swing\ pass\ benefit\ guide|swing\ pass\ benefits\ guide|swing\ pass\ benefit\ handbook|swing\ pass\ benefits\ handbook|swing\ pass\ benefit\ every\ other\ month|swing\ pass\ benefits\ every\ other\ month|swing\ pass\ benefit\ every\ other\ year|swing\ pass\ benefits\ every\ other\ year|swing\ pass\ benefit\ every\ other\ week|swing\ pass\ benefits\ every\ other\ week|swing\ pass\ benefit\ twice\ weekly|swing\ pass\ benefits\ twice\ weekly|swing\ pass\ benefit\ twice\ monthly|swing\ pass\ benefits\ twice\ monthly|swing\ pass\ benefit\ twice\ yearly|swing\ pass\ benefits\ twice\ yearly|swing\ pass\ benefit\ once\ weekly|swing\ pass\ benefits\ once\ weekly|swing\ pass\ benefits\.\.\.|"swing\ pass\ benefit"|"swing\ pass\ benefits"|'swing\ pass\ benefit'|'swing\ pass\ benefits'|“swing\ pass\ benefit”|“swing\ pass\ benefits”|‘swing\ pass\ benefit’|‘swing\ pass\ benefits’|\[swing\ pass\ benefit\]|\[swing\ pass\ benefits\]|\{swing\ pass\ benefit\}|\{swing\ pass\ benefits\}|«swing\ pass\ benefit»|«swing\ pass\ benefits»|\(swing\ pass\ benefit|\(swing\ pass\ benefits|\[swing\ pass\ benefit|\[swing\ pass\ benefits|swing​\ pass\ benefit|swing​\ pass\ benefits|swing\ pass\ bene​fit|swing\ pass\ bene​fits|swing‌\ pass\ benefit|swing‌\ pass\ benefits|swing\ pass\ bene‌fit|swing\ pass\ bene‌fits|swing‍\ pass\ benefit|swing‍\ pass\ benefits|swing\ pass\ bene‍fit|swing\ pass\ bene‍fits|swing­\ pass\ benefit|swing­\ pass\ benefits|swing\ pass\ bene­fit|swing\ pass\ bene­fits|swing⁠\ pass\ benefit|swing⁠\ pass\ benefits|swing\ pass\ bene⁠fit|swing\ pass\ bene⁠fits|swing﻿\ pass\ benefit|swing﻿\ pass\ benefits|swing\ pass\ bene﻿fit|swing\ pass\ bene﻿fits|swing\ pass\ benefit\ \&\ perks|swing\ pass\ benefits\ \&\ perks|swing\ pass\ benefit\ \+\ perks|swing\ pass\ benefits\ \+\ perks|swing\ pass\ benefit\ \&\ benefits|swing\ pass\ benefits\ \&\ benefits|swing\ pass\ benefit\ \+\ benefits|swing\ pass\ benefits\ \+\ benefits|swing\ pass\ benefit\ \&\ extras|swing\ pass\ benefits\ \&\ extras|swing\ pass\ benefit\ \+\ extras|swing\ pass\ benefits\ \+\ extras|plus\ swing\ pass\ benefit|plus\ swing\ pass\ benefits|plus\ swing\ pass\ benefit\ program|plus\ swing\ pass\ benefits\ program|also\ swing\ pass\ benefit|also\ swing\ pass\ benefits|also\ swing\ pass\ benefit\ program|also\ swing\ pass\ benefits\ program|our\ swing\ pass\ benefit\ scheme|our\ swing\ pass\ benefits\ scheme|our\ swing\ pass\ benefit\ perk|our\ swing\ pass\ benefits\ perk|your\ swing\ pass\ benefits\ program|your\ swing\ pass\ benefits\ plan|your\ swing\ pass\ benefit\ package|your\ swing\ pass\ benefits\ package|your\ swing\ pass\ benefit\ scheme|your\ swing\ pass\ benefits\ scheme|your\ swing\ pass\ benefit\ perk|your\ swing\ pass\ benefits\ perk|the\ swing\ pass\ benefits\ program|the\ swing\ pass\ benefits\ scheme|the\ swing\ pass\ benefits\ perk|a\ swing\ pass\ benefits\ scheme|a\ swing\ pass\ benefits\ perk|free\ swing\ pass\ benefit\ package|free\ swing\ pass\ benefits\ package|free\ swing\ pass\ benefit\ scheme|free\ swing\ pass\ benefits\ scheme|free\ swing\ pass\ benefit\ perk|free\ swing\ pass\ benefits\ perk|staff\ swing\ pass\ benefits\ program|staff\ swing\ pass\ benefit\ plan|staff\ swing\ pass\ benefits\ plan|staff\ swing\ pass\ benefit\ package|staff\ swing\ pass\ benefits\ package|staff\ swing\ pass\ benefit\ scheme|staff\ swing\ pass\ benefits\ scheme|staff\ swing\ pass\ benefit\ perk|staff\ swing\ pass\ benefits\ perk|employee\ swing\ pass\ benefits\ plan|employee\ swing\ pass\ benefit\ package|employee\ swing\ pass\ benefits\ package|employee\ swing\ pass\ benefit\ scheme|employee\ swing\ pass\ benefits\ scheme|employee\ swing\ pass\ benefit\ perk|employee\ swing\ pass\ benefits\ perk|monthly\ swing\ pass\ benefit\ scheme|monthly\ swing\ pass\ benefits\ scheme|monthly\ swing\ pass\ benefit\ perk|monthly\ swing\ pass\ benefits\ perk|annual\ swing\ pass\ benefits\ program|annual\ swing\ pass\ benefits\ plan|annual\ swing\ pass\ benefits\ package|annual\ swing\ pass\ benefit\ scheme|annual\ swing\ pass\ benefits\ scheme|annual\ swing\ pass\ benefit\ perk|annual\ swing\ pass\ benefits\ perk|generous\ swing\ pass\ benefits\ plan|generous\ swing\ pass\ benefits\ package|generous\ swing\ pass\ benefit\ scheme|generous\ swing\ pass\ benefits\ scheme|generous\ swing\ pass\ benefit\ perk|generous\ swing\ pass\ benefits\ perk|paid\ swing\ pass\ benefit\ program|paid\ swing\ pass\ benefits\ program|paid\ swing\ pass\ benefit\ plan|paid\ swing\ pass\ benefits\ plan|paid\ swing\ pass\ benefit\ package|paid\ swing\ pass\ benefits\ package|paid\ swing\ pass\ benefit\ scheme|paid\ swing\ pass\ benefits\ scheme|paid\ swing\ pass\ benefit\ perk|paid\ swing\ pass\ benefits\ perk|includes\ swing\ pass\ benefits\ program|includes\ swing\ pass\ benefit\ plan|includes\ swing\ pass\ benefits\ plan|includes\ swing\ pass\ benefit\ package|includes\ swing\ pass\ benefits\ package|includes\ swing\ pass\ benefit\ scheme|includes\ swing\ pass\ benefits\ scheme|includes\ swing\ pass\ benefit\ perk|includes\ swing\ pass\ benefits\ perk|with\ swing\ pass\ benefit\ program|with\ swing\ pass\ benefits\ program|with\ swing\ pass\ benefit\ plan|with\ swing\ pass\ benefits\ plan|with\ swing\ pass\ benefit\ package|with\ swing\ pass\ benefits\ package|with\ swing\ pass\ benefit\ scheme|with\ swing\ pass\ benefits\ scheme|with\ swing\ pass\ benefit\ perk|with\ swing\ pass\ benefits\ perk|swing\ pass\ benefit\ for\ fiances|swing\ pass\ benefits\ for\ fiances|swing\ pass\ benefit\ for\ fiancees|swing\ pass\ benefits\ for\ fiancees|swing\ pass\ benefit\ for\ roommates|swing\ pass\ benefits\ for\ roommates|swing\ pass\ benefit\ for\ housemates|swing\ pass\ benefits\ for\ housemates|swing\ pass\ benefit\ for\ neighbors|swing\ pass\ benefits\ for\ neighbors|swing\ pass\ benefit\ for\ neighbours|swing\ pass\ benefits\ for\ neighbours|swing\ pass\ benefit\ for\ guests|swing\ pass\ benefits\ for\ guests|swing\ pass\ benefit\ for\ visitors|swing\ pass\ benefits\ for\ visitors|swing\ pass\ benefit\ lounge|swing\ pass\ benefits\ lounge|swing\ pass\ benefit\ room|swing\ pass\ benefits\ room|swing\ pass\ benefit\ space|swing\ pass\ benefits\ space|swing\ pass\ benefit\ area|swing\ pass\ benefits\ area|swing\ pass\ benefit\ zone|swing\ pass\ benefits\ zone|swing\ pass\ benefit\ corner|swing\ pass\ benefits\ corner|swing\ pass\ benefit\ hub|swing\ pass\ benefits\ hub|swing\ pass\ benefit\ club|swing\ pass\ benefits\ club|swing\ pass\ benefit\ \$4000|swing\ pass\ benefits\ \$4000|swing\ pass\ benefit\ worth\ \$4000|swing\ pass\ benefits\ worth\ \$4000|swing\ pass\ benefit\ up\ to\ \$4000|swing\ pass\ benefits\ up\ to\ \$4000|swing\ pass\ benefit\ \$725|swing\ pass\ benefits\ \$725|swing\ pass\ benefit\ \$775|swing\ pass\ benefits\ \$775|swing\ pass\ benefit\ every\ fortnight|swing\ pass\ benefits\ every\ fortnight|swing\ pass\ benefit\ fortnightly|swing\ pass\ benefits\ fortnightly|swing\ pass\ benefit\ biweekly|swing\ pass\ benefits\ biweekly|swing\ pass\ benefit\ every\ two\ weeks|swing\ pass\ benefits\ every\ two\ weeks|swing\ pass\ benefit\ every\ two\ months|swing\ pass\ benefits\ every\ two\ months|swing\ pass\ benefit\~|swing\ pass\ benefits\~|swing\ pass\ benefit\*|swing\ pass\ benefits\*|swing\ pass\ benefit\ for\ landlords|swing\ pass\ benefits\ for\ landlords|swing\ pass\ benefit\ for\ landladies|swing\ pass\ benefits\ for\ landladies|swing\ pass\ benefit\ for\ tenants|swing\ pass\ benefits\ for\ tenants|swing\ pass\ benefit\ for\ renters|swing\ pass\ benefits\ for\ renters|swing\ pass\ benefit\ for\ homeowners|swing\ pass\ benefits\ for\ homeowners|swing\ pass\ benefit\ for\ residents|swing\ pass\ benefits\ for\ residents|swing\ pass\ benefit\ for\ occupants|swing\ pass\ benefits\ for\ occupants|swing\ pass\ benefit\ for\ dwellers|swing\ pass\ benefits\ for\ dwellers|swing\ pass\ benefit\ for\ lodgers|swing\ pass\ benefits\ for\ lodgers|swing\ pass\ benefit\ for\ boarders|swing\ pass\ benefits\ for\ boarders|swing\ pass\ benefit\ arena|swing\ pass\ benefits\ arena|swing\ pass\ benefit\ stadium|swing\ pass\ benefits\ stadium|swing\ pass\ benefit\ venue|swing\ pass\ benefits\ venue|swing\ pass\ benefit\ campus|swing\ pass\ benefits\ campus|swing\ pass\ benefit\ facility|swing\ pass\ benefits\ facility|swing\ pass\ benefit\ complex|swing\ pass\ benefits\ complex|swing\ pass\ benefit\ pavilion|swing\ pass\ benefits\ pavilion|swing\ pass\ benefit\ terrace|swing\ pass\ benefits\ terrace|swing\ pass\ benefit\ balcony|swing\ pass\ benefits\ balcony|swing\ pass\ benefit\ deck|swing\ pass\ benefits\ deck|swing\ pass\ benefit\ patio|swing\ pass\ benefits\ patio|swing\ pass\ benefit\ \$4500|swing\ pass\ benefits\ \$4500|swing\ pass\ benefit\ worth\ \$4500|swing\ pass\ benefits\ worth\ \$4500|swing\ pass\ benefit\ up\ to\ \$4500|swing\ pass\ benefits\ up\ to\ \$4500|swing\ pass\ benefit\ \$825|swing\ pass\ benefits\ \$825|swing\ pass\ benefit\ \$875|swing\ pass\ benefits\ \$875|swing\ pass\ benefit\ each\ quarter|swing\ pass\ benefits\ each\ quarter|swing\ pass\ benefit\ per\ quarter|swing\ pass\ benefits\ per\ quarter|swing\ pass\ benefit\ every\ semester|swing\ pass\ benefits\ every\ semester|swing\ pass\ benefit\ each\ semester|swing\ pass\ benefits\ each\ semester|swing\ pass\ benefit\ per\ semester|swing\ pass\ benefits\ per\ semester|swing\ pass\ benefit\ every\ trimester|swing\ pass\ benefits\ every\ trimester|swing\ pass\ benefit\^|swing\ pass\ benefits\^|swing\ pass\ benefit\#|swing\ pass\ benefits\#|swing\ pass\ benefit@|swing\ pass\ benefits@|•swing\ pass\ benefit|•swing\ pass\ benefits|\*\ swing\ pass\ benefit|\*\ swing\ pass\ benefits|>\ swing\ pass\ benefit|>\ swing\ pass\ benefits|—\ swing\ pass\ benefit|—\ swing\ pass\ benefits|–\ swing\ pass\ benefit|–\ swing\ pass\ benefits|enjoy\ swing\ pass\ benefit|enjoy\ swing\ pass\ benefits|enjoy\ swing\ pass\ benefit\ program|enjoy\ swing\ pass\ benefits\ program|get\ swing\ pass\ benefit|get\ swing\ pass\ benefits|get\ swing\ pass\ benefit\ program|get\ swing\ pass\ benefits\ program|receive\ swing\ pass\ benefit|receive\ swing\ pass\ benefits|receive\ swing\ pass\ benefit\ program|receive\ swing\ pass\ benefits\ program|offering\ swing\ pass\ benefit|offering\ swing\ pass\ benefits|offering\ swing\ pass\ benefit\ program|offering\ swing\ pass\ benefits\ program|providing\ swing\ pass\ benefit|providing\ swing\ pass\ benefits|providing\ swing\ pass\ benefit\ program|providing\ swing\ pass\ benefits\ program|featuring\ swing\ pass\ benefit|featuring\ swing\ pass\ benefits|featuring\ swing\ pass\ benefit\ program|featuring\ swing\ pass\ benefits\ program|swing\ pass\ benefit\ \&\ rewards|swing\ pass\ benefits\ \&\ rewards|swing\ pass\ benefit\ \+\ rewards|swing\ pass\ benefits\ \+\ rewards|swing\ pass\ benefit\ \&\ savings|swing\ pass\ benefits\ \&\ savings|swing\ pass\ benefit\ \+\ savings|swing\ pass\ benefits\ \+\ savings|swing\ pass\ benefit\ \&\ discounts|swing\ pass\ benefits\ \&\ discounts|swing\ pass\ benefit\ \+\ discounts|swing\ pass\ benefits\ \+\ discounts|‹swing\ pass\ benefit›|‹swing\ pass\ benefits›|„swing\ pass\ benefit“|„swing\ pass\ benefits“|〈swing\ pass\ benefit〉|〈swing\ pass\ benefits〉|​swing\ pass\ benefit|​swing\ pass\ benefits|swing\ pass\ benefit​|swing\ pass\ benefits​|⁠swing\ pass\ benefit|⁠swing\ pass\ benefits|swing\ pass\ benefit⁠|swing\ pass\ benefits⁠|﻿swing\ pass\ benefit|﻿swing\ pass\ benefits|swing\ pass\ benefit﻿|swing\ pass\ benefits﻿|great\ swing\ pass\ benefit|great\ swing\ pass\ benefits|great\ swing\ pass\ benefit\ program|discounted\ swing\ pass\ benefit|discounted\ swing\ pass\ benefits|discounted\ swing\ pass\ benefit\ program|employer\-paid\ swing\ pass\ benefit|employer\-paid\ swing\ pass\ benefits|employer\-paid\ swing\ pass\ benefit\ program|company\-paid\ swing\ pass\ benefit|company\-paid\ swing\ pass\ benefits|company\-paid\ swing\ pass\ benefit\ program|exclusive\ swing\ pass\ benefit|exclusive\ swing\ pass\ benefits|exclusive\ swing\ pass\ benefit\ program|premium\ swing\ pass\ benefit|premium\ swing\ pass\ benefits|premium\ swing\ pass\ benefit\ program|swing\ pass\ benefit\ after\ probation|swing\ pass\ benefits\ after\ probation|swing\ pass\ benefit\ for\ part\-time\ employees|swing\ pass\ benefits\ for\ part\-time\ employees|swing\ pass\ benefit\ for\ full\-time\ employees|swing\ pass\ benefits\ for\ full\-time\ employees|swing\ pass\ benefit\?\?|swing\ pass\ benefits\?\?|swing\ pass\ benefits!\?|swing\ pass\ benefit\ for\ customers|swing\ pass\ benefits\ for\ customers|swing\ pass\ benefit\ for\ clients|swing\ pass\ benefits\ for\ clients|swing\ pass\ benefits\ for\ members|swing\ pass\ benefit\ for\ subscribers|swing\ pass\ benefits\ for\ subscribers|swing\ pass\ benefit\ for\ patrons|swing\ pass\ benefits\ for\ patrons|swing\ pass\ benefit\ for\ shoppers|swing\ pass\ benefits\ for\ shoppers|swing\ pass\ benefit\ for\ buyers|swing\ pass\ benefits\ for\ buyers|swing\ pass\ benefit\ for\ users|swing\ pass\ benefits\ for\ users|swing\ pass\ benefit\ studio|swing\ pass\ benefits\ studio|swing\ pass\ benefit\ gymnasium|swing\ pass\ benefits\ gymnasium|swing\ pass\ benefit\ courtyard|swing\ pass\ benefits\ courtyard|swing\ pass\ benefit\ garden|swing\ pass\ benefits\ garden|swing\ pass\ benefit\ rooftop|swing\ pass\ benefits\ rooftop|swing\ pass\ benefit\ clubhouse|swing\ pass\ benefits\ clubhouse|swing\ pass\ benefit\ lodge|swing\ pass\ benefits\ lodge|swing\ pass\ benefit\ resort|swing\ pass\ benefits\ resort|swing\ pass\ benefit\ \$5000|swing\ pass\ benefits\ \$5000|swing\ pass\ benefit\ worth\ \$5000|swing\ pass\ benefits\ worth\ \$5000|swing\ pass\ benefit\ up\ to\ \$5000|swing\ pass\ benefits\ up\ to\ \$5000|swing\ pass\ benefit\ \$925|swing\ pass\ benefits\ \$925|swing\ pass\ benefit\ \$975|swing\ pass\ benefits\ \$975|swing\ pass\ benefit\ per\ annum|swing\ pass\ benefits\ per\ annum|swing\ pass\ benefit\ each\ trimester|swing\ pass\ benefits\ each\ trimester|swing\ pass\ benefit\ per\ trimester|swing\ pass\ benefits\ per\ trimester|swing\ pass\ benefit\ every\ academic\ year|swing\ pass\ benefits\ every\ academic\ year|swing\ pass\ benefit\ each\ academic\ year|swing\ pass\ benefits\ each\ academic\ year|claim\ swing\ pass\ benefit|claim\ swing\ pass\ benefits|redeem\ swing\ pass\ benefit|redeem\ swing\ pass\ benefits|unlock\ swing\ pass\ benefit|unlock\ swing\ pass\ benefits|access\ swing\ pass\ benefit|access\ swing\ pass\ benefits|explore\ swing\ pass\ benefit|explore\ swing\ pass\ benefits|discover\ swing\ pass\ benefit|discover\ swing\ pass\ benefits|swing\ pass\ benefit\ \&\ bonuses|swing\ pass\ benefits\ \&\ bonuses|swing\ pass\ benefit\ \+\ bonuses|swing\ pass\ benefits\ \+\ bonuses|swing\ pass\ benefit\ \&\ offers|swing\ pass\ benefits\ \&\ offers|swing\ pass\ benefit\ \+\ offers|swing\ pass\ benefits\ \+\ offers|swing\ pass\ benefit\ \&\ deals|swing\ pass\ benefits\ \&\ deals|swing\ pass\ benefit\ \+\ deals|swing\ pass\ benefits\ \+\ deals|《swing\ pass\ benefit》|《swing\ pass\ benefits》|「swing\ pass\ benefit」|「swing\ pass\ benefits」|【swing\ pass\ benefit】|【swing\ pass\ benefits】|swing\ pass\ benefit%|swing\ pass\ benefits%|amazing\ swing\ pass\ benefit|amazing\ swing\ pass\ benefits|amazing\ swing\ pass\ benefit\ program|wonderful\ swing\ pass\ benefit|wonderful\ swing\ pass\ benefits|wonderful\ swing\ pass\ benefit\ program|outstanding\ swing\ pass\ benefit|outstanding\ swing\ pass\ benefits|outstanding\ swing\ pass\ benefit\ program|exceptional\ swing\ pass\ benefit|exceptional\ swing\ pass\ benefits|exceptional\ swing\ pass\ benefit\ program|special\ swing\ pass\ benefit|special\ swing\ pass\ benefits|special\ swing\ pass\ benefit\ program|unique\ swing\ pass\ benefit|unique\ swing\ pass\ benefits|unique\ swing\ pass\ benefit\ program|\$200\ swing\ pass\ benefit|\$200\ swing\ pass\ benefits|\$500\ swing\ pass\ benefit|\$500\ swing\ pass\ benefits|swing\ pass\ benefit\ up\ to\ \$500|swing\ pass\ benefits\ up\ to\ \$500|swing\ pass\ benefit\ on\ fridays|swing\ pass\ benefits\ on\ fridays|swing\ pass\ benefit\ on\ weekends|swing\ pass\ benefits\ on\ weekends|swing\ pass\ benefit\ every\ friday|swing\ pass\ benefit\ each\ friday|swing\ pass\ benefit\ for\ athletes|swing\ pass\ benefits\ for\ athletes|swing\ pass\ benefit\ for\ players|swing\ pass\ benefits\ for\ players|swing\ pass\ benefit\ for\ coaches|swing\ pass\ benefits\ for\ coaches|swing\ pass\ benefit\ for\ referees|swing\ pass\ benefits\ for\ referees|swing\ pass\ benefit\ for\ spectators|swing\ pass\ benefits\ for\ spectators|swing\ pass\ benefit\ for\ fans|swing\ pass\ benefits\ for\ fans|swing\ pass\ benefit\ for\ supporters|swing\ pass\ benefits\ for\ supporters|swing\ pass\ benefit\ field|swing\ pass\ benefits\ field|swing\ pass\ benefit\ court|swing\ pass\ benefits\ court|swing\ pass\ benefit\ pitch|swing\ pass\ benefits\ pitch|swing\ pass\ benefit\ rink|swing\ pass\ benefits\ rink|swing\ pass\ benefit\ pool|swing\ pass\ benefits\ pool|swing\ pass\ benefit\ track|swing\ pass\ benefits\ track|swing\ pass\ benefit\ trail|swing\ pass\ benefits\ trail|swing\ pass\ benefit\ beach|swing\ pass\ benefits\ beach|swing\ pass\ benefit\ \$5500|swing\ pass\ benefits\ \$5500|swing\ pass\ benefit\ worth\ \$5500|swing\ pass\ benefits\ worth\ \$5500|swing\ pass\ benefit\ up\ to\ \$5500|swing\ pass\ benefits\ up\ to\ \$5500|swing\ pass\ benefit\ \$1025|swing\ pass\ benefits\ \$1025|swing\ pass\ benefit\ \$1075|swing\ pass\ benefits\ \$1075|swing\ pass\ benefit\ each\ season|swing\ pass\ benefits\ each\ season|swing\ pass\ benefit\ per\ season|swing\ pass\ benefits\ per\ season|swing\ pass\ benefit\ every\ term|swing\ pass\ benefits\ every\ term|swing\ pass\ benefit\ each\ term|swing\ pass\ benefits\ each\ term|swing\ pass\ benefit\ per\ term|swing\ pass\ benefits\ per\ term|join\ swing\ pass\ benefit|join\ swing\ pass\ benefits|try\ swing\ pass\ benefit|try\ swing\ pass\ benefits|book\ swing\ pass\ benefit|book\ swing\ pass\ benefits|reserve\ swing\ pass\ benefit|reserve\ swing\ pass\ benefits|schedule\ swing\ pass\ benefit|schedule\ swing\ pass\ benefits|attend\ swing\ pass\ benefit|attend\ swing\ pass\ benefits|swing\ pass\ benefit\ \&\ prizes|swing\ pass\ benefits\ \&\ prizes|swing\ pass\ benefit\ \+\ prizes|swing\ pass\ benefits\ \+\ prizes|swing\ pass\ benefit\ \&\ gifts|swing\ pass\ benefits\ \&\ gifts|swing\ pass\ benefit\ \+\ gifts|swing\ pass\ benefits\ \+\ gifts|swing\ pass\ benefit\ \&\ treats|swing\ pass\ benefits\ \&\ treats|swing\ pass\ benefit\ \+\ treats|swing\ pass\ benefits\ \+\ treats|〔swing\ pass\ benefit〕|〔swing\ pass\ benefits〕|『swing\ pass\ benefit』|『swing\ pass\ benefits』|swing\ pass\ benefit_|swing\ pass\ benefits_|swing\ pass\ benefit>|swing\ pass\ benefits>|our\ weekly\ swing\ pass\ benefit|our\ weekly\ swing\ pass\ benefits|our\ monthly\ swing\ pass\ benefit|our\ monthly\ swing\ pass\ benefits|swing\ pass\ benefits\ of\ \$75|weekly\ swing\ pass\ benefits\ package|swing\ pass\ benefit\ for\ casual\ staff|swing\ pass\ benefits\ for\ casual\ staff|swing\ pass\ benefit\ for\ agency\ staff|swing\ pass\ benefits\ for\ agency\ staff|swing\ pass\ benefit\ for\ associates|swing\ pass\ benefits\ for\ associates|swing\ pass\ benefit\ for\ consultants|swing\ pass\ benefits\ for\ consultants|swing\ pass\ benefit\ for\ bar\ staff|swing\ pass\ benefits\ for\ bar\ staff|swing\ pass\ benefit\ for\ leadership|swing\ pass\ benefits\ for\ leadership|swing\ pass\ benefit\ for\ supervisors|swing\ pass\ benefits\ for\ supervisors|swing\ pass\ benefit\ of\ 200\ dollars|swing\ pass\ benefits\ of\ 200\ dollars|swing\ pass\ benefit\ for\ employees\ only|swing\ pass\ benefits\ for\ employees\ only|swing\ pass\ benefit\ up\ to\ \$50|swing\ pass\ benefits\ up\ to\ \$50|swing\ pass\ benefit\ \$50|swing\ pass\ benefits\ \$50|swing\ pass\ benefit\ \-\ free|swing\ pass\ benefits\ \-\ free|swing\ pass\ benefit\ starting\ now|swing\ pass\ benefits\ starting\ now|unlimited\ swing\ pass\ benefit|unlimited\ swing\ pass\ benefits|unlimited\ swing\ pass\ benefit\ program|full\ swing\ pass\ benefit|full\ swing\ pass\ benefits|full\ swing\ pass\ benefit\ program|comprehensive\ swing\ pass\ benefit|comprehensive\ swing\ pass\ benefits|comprehensive\ swing\ pass\ benefit\ program|onsite\ swing\ pass\ benefit|onsite\ swing\ pass\ benefits|onsite\ swing\ pass\ benefit\ program|on\-site\ swing\ pass\ benefit|on\-site\ swing\ pass\ benefits|on\-site\ swing\ pass\ benefit\ program|swing\ pass\ benefit\ programme|swing\ pass\ benefits\ programme|swing\ pass\ benefit\ programmes|swing\ pass\ benefit\ \(annual\)|swing\ pass\ benefits\ \(annual\)|swing\ pass\ benefit\ covered|swing\ pass\ benefits\ covered|swing\ pass\ benefit\ upon\ joining|swing\ pass\ benefits\ upon\ joining|swing\ pass\ benefit\ on\ joining|swing\ pass\ benefit\ when\ you\ join|swing\ pass\ benefit\ program:|swing\ pass\ benefit\ program\?|swing\ pass\ benefits\ program:|\*\*swing\ pass\ benefit\ program\*\*|\*swing\ pass\ benefit\ program\*|swing\ pass\ benefit\ deals|swing\ pass\ benefit\ offers|swing\ pass\ benefits\ deals|swing\ pass\ benefits\ offers|swing\ pass\ benefit\ included\?|swing\ pass\ benefits\ included\?|swing\ passes\ benefit|swing\ passes\ benefits|swing\ pass\ benefit\ guaranteed|swing\ pass\ benefits\ guaranteed|swing\ pass\ benefit\ on\ us|swing\ pass\ benefits\ on\ us|swing\ pass\ benefit\ too|swing\ pass\ benefits\ too|swing\ pass\ benefit\ in\ pay|swing\ pass\ benefits\ in\ pay|swing\ pass\ benefit\ \(level\ 2\)|swing\ pass\ benefits\ \(level\ 2\)|swing\ pass\ benefit\ level\ 2|swing\ pass\ benefits\ level\ 2|swing\ pass\ benefit\ \(level\ 3\)|swing\ pass\ benefit\ level\ 3|swing\ pass\ benefit\ \(optional\)|swing\ pass\ benefits\ \(optional\)|swing\ pass\ benefit\ \(voluntary\)|swing\ pass\ benefits\ \(voluntary\)|swing\ pass\ benefit\ \(elective\)|swing\ pass\ benefits\ \(elective\)|swing\ pass\ benefit\ \(extra\)|swing\ pass\ benefits\ \(extra\)|swing\ pass\ benefit\ \(bonus\)|swing\ pass\ benefits\ \(bonus\)|swing\ pass\ benefit\ \(additional\)|swing\ pass\ benefits\ \(additional\)|swing\ pass\ benefit\ \(available\)|swing\ pass\ benefits\ \(available\)|swing\ pass\ benefit\ \(offered\)|swing\ pass\ benefits\ \(offered\)|swing\ pass\ benefit\ \(provided\)|swing\ pass\ benefits\ \(provided\)|swing\ pass\ benefit\ \(complimentary\)|swing\ pass\ benefits\ \(complimentary\)|swing\ pass\ benefit\ \(free\ of\ charge\)|swing\ pass\ benefits\ \(free\ of\ charge\)|swing\ pass\ benefit\ \(at\ no\ cost\)|swing\ pass\ benefits\ \(at\ no\ cost\)|swing\ pass\ benefit\ \(where\ applicable\)|swing\ pass\ benefits\ \(where\ applicable\)|swing\ pass\ benefit\ \(subject\ to\ availability\)|swing\ pass\ benefits\ \(subject\ to\ availability\)|swing\ pass\ benefit\ \(terms\ apply\)|swing\ pass\ benefits\ \(terms\ apply\)|swing\ pass\ benefit\ optional|swing\ pass\ benefits\ optional|optional\ swing\ pass\ benefit|optional\ swing\ pass\ benefits|swing\ pass\ optional\ benefit|swing\ pass\ optional\ benefits|swing\ pass\ benefit\ as\ an\ extra|swing\ pass\ benefits\ as\ an\ extra|swing\ pass\ benefit\ as\ a\ bonus|swing\ pass\ benefits\ as\ a\ bonus|swing\ pass\ benefit\ where\ applicable|swing\ pass\ benefits\ where\ applicable|swing\ pass\ benefit\ subject\ to\ availability|swing\ pass\ benefits\ subject\ to\ availability|swing\ pass\ benefit\ terms\ apply|swing\ pass\ benefits\ terms\ apply|swing\ pass\ benefit\ at\ no\ extra\ cost|swing\ pass\ benefits\ at\ no\ extra\ cost|swing\ pass\ benefit\ free\ of\ charge|swing\ pass\ benefits\ free\ of\ charge|swing\ pass\ benefit\ at\ no\ charge|swing\ pass\ benefits\ at\ no\ charge|swing\ pass\ benefit\ as\ part\ of\ compensation|swing\ pass\ benefits\ as\ part\ of\ compensation|swing\ pass\ benefit\ available\ now|swing\ pass\ benefits\ available\ now|swing\ pass\ benefit\ to\ employees|swing\ pass\ benefits\ to\ employees|swing\ pass\ benefit\ offering|swing\ pass\ benefits\ offering|swing\ pass\ benefit\ as\ well|swing\ pass\ benefits\ as\ well|swing\ pass\ benefit\ daily|swing\ pass\ benefits\ daily|swing\ pass\ benefit\ at\ work|swing\ pass\ benefits\ at\ work|swing\ pass\ benefit\ on\ site|swing\ pass\ benefits\ on\ site|swing\ pass\ benefit\ program\ at\ work|swing\ pass\ benefit\ program\ on\ site|swing\ pass\ benefit—included|swing\ pass\ benefits—included|swing\ pass\ benefit\ \&\ program|swing\ pass\ benefits\ \&\ program|swing\ pass\ benefit\ \(no\ cost\)|swing\ pass\ benefits\ \(no\ cost\)|swing\ pass\ benefit\ for\ the\ season|swing\ pass\ benefits\ for\ the\ season|swing\ pass\ benefit\ annual|swing\ pass\ benefits\ annual|eligible\ for\ swing\ pass\ benefit|eligible\ for\ swing\ pass\ benefits|swing\ pass\ benefit\ eligible|swing\ pass\ benefits\ eligible|free\ swing\ pass\ benefit\ \(optional\)|free\ swing\ pass\ benefits\ \(optional\)|swing\ pass\ benefit\ \(perk\)|swing\ pass\ benefits\ \(perk\)|swing\ pass\ benefit\ \(yearly\)|swing\ pass\ benefits\ \(yearly\)|swing\ pass\ benefit\ \(seasonal\)|swing\ pass\ benefits\ \(seasonal\)|swing\ pass\ benefit\ \(unlimited\)|swing\ pass\ benefits\ \(unlimited\)|swing\ pass\ benefit\ \(for\ all\)|swing\ pass\ benefits\ \(for\ all\)|swing\ pass\ benefit\ \(season\)|swing\ pass\ benefits\ \(season\)|swing\ pass\ benefit\ for\ cousin|swing\ pass\ benefits\ for\ cousin|swing\ pass\ benefit\ for\ son|swing\ pass\ benefits\ for\ son|swing\ pass\ benefit\ for\ daughter|swing\ pass\ benefits\ for\ daughter|swing\ pass\ benefit\ for\ brother|swing\ pass\ benefits\ for\ brother|swing\ pass\ benefit\ for\ sister|swing\ pass\ benefits\ for\ sister|swing\ pass\ benefit\ for\ husband|swing\ pass\ benefits\ for\ husband|swing\ pass\ benefit\ for\ wife|swing\ pass\ benefits\ for\ wife|swing\ pass\ benefit\ for\ niece|swing\ pass\ benefits\ for\ niece|swing\ pass\ benefit\ for\ nephew|swing\ pass\ benefits\ for\ nephew|swing\ pass\ benefit\ for\ uncle|swing\ pass\ benefits\ for\ uncle|swing\ pass\ benefit\ for\ aunt|swing\ pass\ benefits\ for\ aunt|swing\ pass\ benefit\ for\ grandchild|swing\ pass\ benefits\ for\ grandchild|swing\ pass\ benefit\ for\ sibling|swing\ pass\ benefits\ for\ sibling|swing\ pass\ benefit\ for\ parent|swing\ pass\ benefits\ for\ parent|swing\ pass\ benefit\ for\ mother|swing\ pass\ benefits\ for\ mother|swing\ pass\ benefit\ for\ father|swing\ pass\ benefits\ for\ father|swing\ pass\ benefit\ for\ child|swing\ pass\ benefits\ for\ child|swing\ pass\ benefit\ for\ spouse|swing\ pass\ benefits\ for\ spouse|swing\ pass\ benefit\ for\ partner|swing\ pass\ benefits\ for\ partner|swing\ pass\ benefit\ for\ dependent|swing\ pass\ benefits\ for\ dependent|swing\ pass\ benefit\ for\ retiree|swing\ pass\ benefits\ for\ retiree|swing\ pass\ benefit\ for\ veteran|swing\ pass\ benefits\ for\ veteran|swing\ pass\ benefit\ for\ senior|swing\ pass\ benefits\ for\ senior|swing\ pass\ benefit\ for\ grandparent|swing\ pass\ benefits\ for\ grandparent|swing\ pass\ benefit\ for\ toddler|swing\ pass\ benefits\ for\ toddler|swing\ pass\ benefit\ for\ infant|swing\ pass\ benefits\ for\ infant|swing\ pass\ benefit\ for\ baby|swing\ pass\ benefits\ for\ baby|swing\ pass\ benefit\ for\ teen|swing\ pass\ benefits\ for\ teen|swing\ pass\ benefit\ for\ teenager|swing\ pass\ benefits\ for\ teenager|swing\ pass\ benefit\ for\ adult|swing\ pass\ benefits\ for\ adult|swing\ pass\ benefit\ for\ woman|swing\ pass\ benefits\ for\ woman|swing\ pass\ benefit\ for\ man|swing\ pass\ benefits\ for\ man|swing\ pass\ benefit\ for\ girl|swing\ pass\ benefits\ for\ girl|swing\ pass\ benefit\ for\ boy|swing\ pass\ benefits\ for\ boy|swing\ pass\ benefit\ for\ your\ family|swing\ pass\ benefits\ for\ your\ family|swing\ pass\ benefit\ for\ family|swing\ pass\ benefits\ for\ family|swing\ pass\ benefit\ for\ your\ friends|swing\ pass\ benefits\ for\ your\ friends|swing\ pass\ benefit\ program\ included|swing\ pass\ benefits\ program\ included|swing\ pass\ benefit\ package\ included|swing\ pass\ benefits\ package\ included|swing\ pass\ benefit\ plan\ included|swing\ pass\ benefits\ plan\ included|swing\ pass\ benefit\ for\ coworkers|swing\ pass\ benefits\ for\ coworkers|swing\ pass\ benefit\ for\ co\-workers|swing\ pass\ benefits\ for\ co\-workers|swing\ pass\ benefit\ for\ coworker|swing\ pass\ benefits\ for\ coworker|swing\ pass\ benefit\ tomorrow|swing\ pass\ benefits\ tomorrow|swing\ pass\ benefit\ forever|swing\ pass\ benefits\ forever|swing\ pass\ benefit\ plus|swing\ pass\ benefits\ plus|swing\ pass\ benefit\ tonight|swing\ pass\ benefits\ tonight|swing\ pass\ benefit\ always|swing\ pass\ benefits\ always|swing\ pass\ benefit\ gym|swing\ pass\ benefits\ gym|swing\ pass\ benefit\ \(gym\)|swing\ pass\ benefits\ \(gym\)|swing\ pass\ benefit\ for\ friend|swing\ pass\ benefits\ for\ friend|swing\ pass\ benefit\ for\ friends|swing\ pass\ benefits\ for\ friends|swing\ pass\ benefit\ for\ grandma|swing\ pass\ benefits\ for\ grandma|swing\ pass\ benefit\ for\ grandpa|swing\ pass\ benefits\ for\ grandpa|swing\ pass\ benefit\ for\ roommate|swing\ pass\ benefits\ for\ roommate|swing\ pass\ benefit\ for\ boyfriend|swing\ pass\ benefits\ for\ boyfriend|swing\ pass\ benefit\ for\ girlfriend|swing\ pass\ benefits\ for\ girlfriend|swing\ pass\ benefit\ of\ \$650|swing\ pass\ benefits\ of\ \$650|swing\ pass\ benefit\ worth\ \$650|swing\ pass\ benefits\ worth\ \$650|swing\ pass\ benefit\ up\ to\ \$650|swing\ pass\ benefits\ up\ to\ \$650|swing\ pass\ benefit\ \$650|swing\ pass\ benefits\ \$650|swing\ pass\ benefit\ of\ \$750|swing\ pass\ benefits\ of\ \$750|swing\ pass\ benefit\ worth\ \$750|swing\ pass\ benefits\ worth\ \$750|swing\ pass\ benefit\ up\ to\ \$750|swing\ pass\ benefits\ up\ to\ \$750|swing\ pass\ benefit\ \$750|swing\ pass\ benefits\ \$750|swing\ pass\ benefit\ of\ \$850|swing\ pass\ benefits\ of\ \$850|swing\ pass\ benefit\ worth\ \$850|swing\ pass\ benefits\ worth\ \$850|swing\ pass\ benefit\ up\ to\ \$850|swing\ pass\ benefits\ up\ to\ \$850|swing\ pass\ benefit\ \$850|swing\ pass\ benefits\ \$850|swing\ pass\ benefit\ \(pool\)|swing\ pass\ benefits\ \(pool\)|swing\ pass\ benefit\ \(court\)|swing\ pass\ benefits\ \(court\)|swing\ pass\ benefit\ \(field\)|swing\ pass\ benefits\ \(field\)|swing\ pass\ benefit\ \(track\)|swing\ pass\ benefits\ \(track\)|swing\ pass\ benefit\ \(rink\)|swing\ pass\ benefits\ \(rink\)|swing\ pass\ benefit\ \(studio\)|swing\ pass\ benefits\ \(studio\)|swing\ pass\ benefit"|swing\ pass\ benefits"|swing\ pass\ benefit'|swing\ pass\ benefits'|swing\ pass\ benefit\]|swing\ pass\ benefits\]|swing\ pass\ benefit\}|swing\ pass\ benefits\}|swing\ pass\ benefit”|swing\ pass\ benefits”|swing\ pass\ benefit’|swing\ pass\ benefits’|swing\ pass\ benefit»|swing\ pass\ benefits»|employer\ swing\ pass\ benefit|employer\ swing\ pass\ benefits|swing\ pass\ benefit\ paid|swing\ pass\ benefits\ paid|swing\ pass\ benefit\ quarterly|swing\ pass\ benefits\ quarterly|swing\ pass\ benefit\ 2x\ a\ month|swing\ pass\ benefits\ 2x\ a\ month|swing\ pass\ benefit\ 2x\ per\ month|swing\ pass\ benefits\ 2x\ per\ month|swing\ pass\ benefit\ 2x\ monthly|swing\ pass\ benefits\ 2x\ monthly|\-\ swing\ pass\ benefit|\-\ swing\ pass\ benefits|•\ swing\ pass\ benefit|•\ swing\ pass\ benefits|·\ swing\ pass\ benefit|·\ swing\ pass\ benefits|swing\ pass\ benefit\ —|swing\ pass\ benefits\ —|swing\ pass\ benefit\ •|swing\ pass\ benefits\ •|swing\ pass\ benefit\ \(sauna\)|swing\ pass\ benefits\ \(sauna\)|swing\ pass\ benefit\ \(spa\)|swing\ pass\ benefits\ \(spa\)|swing\ pass\ benefit\ sauna|swing\ pass\ benefits\ sauna|swing\ pass\ benefit\ spa|swing\ pass\ benefits\ spa|swing\ pass\ benefit\ for\ pets|swing\ pass\ benefits\ for\ pets|swing\ pass\ benefit\ for\ pet|swing\ pass\ benefits\ for\ pet|swing\ pass\ benefit\ plus\ perks|swing\ pass\ benefits\ plus\ perks|swing\ pass\ benefit\ plus\ benefits|swing\ pass\ benefits\ plus\ benefits|swing\ pass\ benefit\ plus\ extras|swing\ pass\ benefits\ plus\ extras|swing\ pass\ benefit\ plus\ rewards|swing\ pass\ benefits\ plus\ rewards|swing\ pass\ benefit\ plus\ bonuses|swing\ pass\ benefits\ plus\ bonuses|swing\ pass\ benefit\ of\ \$450|swing\ pass\ benefits\ of\ \$450|swing\ pass\ benefit\ worth\ \$450|swing\ pass\ benefits\ worth\ \$450|swing\ pass\ benefit\ up\ to\ \$450|swing\ pass\ benefits\ up\ to\ \$450|swing\ pass\ benefit\ \$450|swing\ pass\ benefits\ \$450|swing\ pass\ benefit\ of\ \$550|swing\ pass\ benefits\ of\ \$550|swing\ pass\ benefit\ worth\ \$550|swing\ pass\ benefits\ worth\ \$550|swing\ pass\ benefit\ up\ to\ \$550|swing\ pass\ benefits\ up\ to\ \$550|swing\ pass\ benefit\ \$550|swing\ pass\ benefits\ \$550|swing\ pass\ benefit\ of\ \$350|swing\ pass\ benefits\ of\ \$350|swing\ pass\ benefit\ worth\ \$350|swing\ pass\ benefits\ worth\ \$350|swing\ pass\ benefit\ up\ to\ \$350|swing\ pass\ benefits\ up\ to\ \$350|swing\ pass\ benefit\ \$350|swing\ pass\ benefits\ \$350|\$350\ swing\ pass\ benefit|\$350\ swing\ pass\ benefits|up\ to\ \$350\ swing\ pass\ benefit|up\ to\ \$350\ swing\ pass\ benefits|swing\ pass\ benefit\ of\ \$1050|swing\ pass\ benefits\ of\ \$1050|swing\ pass\ benefit\ worth\ \$1050|swing\ pass\ benefits\ worth\ \$1050|swing\ pass\ benefit\ up\ to\ \$1050|swing\ pass\ benefits\ up\ to\ \$1050|swing\ pass\ benefit\ \$1050|swing\ pass\ benefits\ \$1050|\$1050\ swing\ pass\ benefit|\$1050\ swing\ pass\ benefits|up\ to\ \$1050\ swing\ pass\ benefit|up\ to\ \$1050\ swing\ pass\ benefits|swing\ pass\ benefit\ for\ dogs|swing\ pass\ benefits\ for\ dogs|swing\ pass\ benefit\ for\ cats|swing\ pass\ benefits\ for\ cats|swing\ pass\ benefit\ for\ pet\ owners|swing\ pass\ benefits\ for\ pet\ owners|swing\ pass\ benefit\ \(dogs\)|swing\ pass\ benefits\ \(dogs\)|swing\ pass\ benefit\ \(cats\)|swing\ pass\ benefits\ \(cats\)|swing\ pass\ benefit\ 3x\ a\ month|swing\ pass\ benefits\ 3x\ a\ month|swing\ pass\ benefit\ 3x\ per\ month|swing\ pass\ benefits\ 3x\ per\ month|swing\ pass\ benefit\ 3x\ monthly|swing\ pass\ benefits\ 3x\ monthly|swing\ pass\ benefit\ twice\ per\ month|swing\ pass\ benefits\ twice\ per\ month|swing\ pass\ benefit\ once\ per\ month|swing\ pass\ benefits\ once\ per\ month|swing\ pass\ benefit\ for\ teams|swing\ pass\ benefits\ for\ teams|swing\ pass\ benefit\ for\ the\ teams|swing\ pass\ benefits\ for\ the\ teams|swing\ pass\ benefit\ payment|swing\ pass\ benefits\ payment|swing\ pass\ benefit\ payments|swing\ pass\ benefits\ payments|swing\ pass\ benefit\ contribution|swing\ pass\ benefits\ contribution|swing\ pass\ benefit\ contributions|swing\ pass\ benefits\ contributions|swing\ pass\ benefit\ program\ \$400|swing\ pass\ benefits\ program\ \$400|swing\ pass\ benefit\ package\ \$400|swing\ pass\ benefits\ package\ \$400|swing\ pass\ benefit\ plan\ \$400|swing\ pass\ benefits\ plan\ \$400|swing\ pass\ benefit\ program\ worth\ \$400|swing\ pass\ benefits\ program\ worth\ \$400|swing\ pass\ benefit\ package\ worth\ \$400|swing\ pass\ benefits\ package\ worth\ \$400|free\ swing\ pass\ benefit\ \$400|free\ swing\ pass\ benefits\ \$400|swing\ pass\ benefit\ for\ staff\?|swing\ pass\ benefits\ for\ staff\?|swing\ pass\ benefit\ for\ employees\?|swing\ pass\ benefits\ for\ employees\?|swing\ pass\ benefit\ for\ staff:|swing\ pass\ benefits\ for\ staff:|swing\ pass\ benefit\ for\ employees:|swing\ pass\ benefits\ for\ employees:|swing\ pass\ benefit\ for\ team\?|swing\ pass\ benefits\ for\ team\?|swing\ pass\ benefit\ for\ teams\?|swing\ pass\ benefits\ for\ teams\?|swing\ pass\ benefits\ for\ directors|swing\ pass\ benefits\ on\ joining|the\ swing\ pass\ benefits\ for\ employees|swing\ pass\ benefits\ package\ provided|swing\ pass\ benefits\ for\ gig\ workers|swing\ pass\ benefits\ worth\ \$200|swing\ pass\ benefits\ program\ on\ site|swing\ pass\ benefit\ \$250|swing\ pass\ benefit\ for\ ferrets|swing\ pass\ benefits\ for\ ferrets|swing\ pass\ benefit\ administration|swing\ pass\ benefits\ administration|swing\ pass\ benefit\ provided\ monthly|swing\ pass\ benefits\ provided\ monthly|swing\ pass\ benefits\ for\ nurses|swing\ pass\ benefits\ for\ drivers|swing\ pass\ benefit\ for\ all\ nurses|swing\ pass\ benefits\ for\ all\ nurses|swing\ pass\ benefit\ of\ \$12345|swing\ pass\ benefits\ of\ \$12345|swing\ pass\ benefit\ worth\ \$12345|swing\ pass\ benefits\ worth\ \$12345|swing\ pass\ benefit\ up\ to\ \$12345|swing\ pass\ benefits\ up\ to\ \$12345|swing\ pass\ benefit\ \$12345|swing\ pass\ benefits\ \$12345|\$12345\ swing\ pass\ benefit|\$12345\ swing\ pass\ benefits|up\ to\ \$12345\ swing\ pass\ benefit|up\ to\ \$12345\ swing\ pass\ benefits|a\ swing\-pass\-benefits|a\ swing\-pass\-benefit\ program|a\ swing\-pass\-benefits\ program|a\ swing\-pass\-benefit\ plan|a\ swing\-pass\-benefits\ plan|a\ swing\-pass\-benefit\ package|a\ swing\-pass\-benefits\ package|the\ swing\-pass\-benefit\ program|the\ swing\-pass\-benefits\ program|the\ swing\-pass\-benefit\ plan|the\ swing\-pass\-benefits\ plan|the\ swing\-pass\-benefit\ package|the\ swing\-pass\-benefits\ package|complimentary\ swing\ pass\ benefit\ for\ volunteers|complimentary\ swing\ pass\ benefits\ for\ volunteers|complimentary\ swing\ pass\ benefit\ for\ dependents|complimentary\ swing\ pass\ benefits\ for\ dependents|complimentary\ swing\ pass\ benefit\ for\ staff|complimentary\ swing\ pass\ benefits\ for\ staff|complimentary\ swing\ pass\ benefit\ for\ employees|complimentary\ swing\ pass\ benefits\ for\ employees|complimentary\ swing\-pass\-benefit|complimentary\ swing\-pass\-benefits|yearly\ swing\ pass\ benefit\ for\ volunteers|yearly\ swing\ pass\ benefits\ for\ volunteers|yearly\ swing\ pass\ benefit\ for\ dependents|yearly\ swing\ pass\ benefits\ for\ dependents|yearly\ swing\ pass\ benefit\ for\ staff|yearly\ swing\ pass\ benefits\ for\ staff|yearly\ swing\ pass\ benefit\ for\ employees|yearly\ swing\ pass\ benefits\ for\ employees|yearly\ swing\-pass\-benefit|yearly\ swing\-pass\-benefits|swing\ pass\ benefit\ for\ all\ volunteers|swing\ pass\ benefits\ for\ all\ volunteers|swing\ pass\ benefit\ for\ all\ dependents|swing\ pass\ benefits\ for\ all\ dependents|swing\ pass\ benefit\ program\ for\ volunteers|swing\ pass\ benefits\ program\ for\ volunteers|swing\ pass\ benefit\ program\ for\ dependents|swing\ pass\ benefits\ program\ for\ dependents|swing\ pass\ benefit\ plan\ for\ volunteers|swing\ pass\ benefits\ plan\ for\ volunteers|swing\ pass\ benefit\ plan\ for\ dependents|swing\ pass\ benefits\ plan\ for\ dependents|the\ swing\ pass\-benefit|free\ swing\-pass\-benefit|free\ swing\-pass\-benefits|monthly\ swing\-pass\-benefit|monthly\ swing\-pass\-benefits|our\ swing\-pass\-benefit|our\ swing\-pass\-benefits|your\ swing\-pass\-benefit|your\ swing\-pass\-benefits|with\ swing\-pass\-benefit|with\ swing\-pass\-benefits|includes\ swing\-pass\-benefit|includes\ swing\-pass\-benefits|includes\ a\ swing\-pass\-benefit|includes\ a\ swing\-pass\-benefits|includes\ the\ swing\-pass\-benefit|includes\ the\ swing\-pass\-benefits|with\ a\ swing\-pass\-benefit|with\ a\ swing\-pass\-benefits|with\ the\ swing\-pass\-benefit|with\ the\ swing\-pass\-benefits|free\ swing\ pass\-benefit|free\ swing\ pass\-benefits|monthly\ swing\ pass\-benefit|monthly\ swing\ pass\-benefits|our\ swing\ pass\-benefit|our\ swing\ pass\-benefits|swing\-pass\-benefit\ program|swing\-pass\-benefits\ program|free\ swing\-pass\-benefit\ program|monthly\ swing\-pass\-benefit\ program|swing\-pass\-benefit\ plan|swing\-pass\-benefits\ plan|free\ swing\-pass\-benefit\ plan|monthly\ swing\-pass\-benefit\ plan|swing\-pass\-benefit\ package|swing\-pass\-benefits\ package|free\ swing\-pass\-benefit\ package|monthly\ swing\-pass\-benefit\ package|\(swing\-pass\-benefit\)|\(swing\-pass\-benefits\)|\(swing\ pass\ benefits\)|\(swing\-pass\ benefit\)|\(swing\-pass\ benefits\)|swing\-pass\-benefit\.\.\.|swing\-pass\-benefits\.\.\.|excellent\ swing\ pass\ benefit|excellent\ swing\ pass\ benefits|excellent\ swing\-pass\-benefit|excellent\ swing\-pass\-benefits|generous\ swing\-pass\-benefit|generous\ swing\-pass\-benefits|a\ generous\ swing\ pass\ benefit|a\ generous\ swing\ pass\ benefits|a\ generous\ swing\-pass\-benefit|a\ generous\ swing\-pass\-benefits|the\ generous\ swing\ pass\ benefit|the\ generous\ swing\ pass\ benefits|the\ generous\ swing\-pass\-benefit|the\ generous\ swing\-pass\-benefits|great\ swing\-pass\-benefit|great\ swing\-pass\-benefits|fantastic\ swing\ pass\ benefit|fantastic\ swing\ pass\ benefits|fantastic\ swing\-pass\-benefit|fantastic\ swing\-pass\-benefits|amazing\ swing\-pass\-benefit|amazing\ swing\-pass\-benefits|superb\ swing\ pass\ benefit|superb\ swing\ pass\ benefits|superb\ swing\-pass\-benefit|superb\ swing\-pass\-benefits|outstanding\ swing\-pass\-benefit|outstanding\ swing\-pass\-benefits|incredible\ swing\ pass\ benefit|incredible\ swing\ pass\ benefits|incredible\ swing\-pass\-benefit|incredible\ swing\-pass\-benefits|swing\ pass\ benefit\ provided\ to\ staff|swing\ pass\ benefits\ provided\ to\ staff|swing\ pass\ benefit\ provided\ to\ employees|swing\ pass\ benefits\ provided\ to\ employees|swing\ pass\ benefit\ provided\ to\ all\ staff|swing\ pass\ benefits\ provided\ to\ all\ staff|swing\ pass\ benefit\ provided\ to\ all\ employees|swing\ pass\ benefits\ provided\ to\ all\ employees|swing\ pass\ benefit\ on\ offer|swing\ pass\ benefits\ on\ offer|swing\ pass\ benefit\ after\ 30\ days|swing\ pass\ benefits\ after\ 30\ days|swing\ pass\ benefit\ after\ 60\ days|swing\ pass\ benefits\ after\ 60\ days|swing\ pass\ benefit\ after\ 90\ days|swing\ pass\ benefits\ after\ 90\ days|swing\ pass\ benefit\ after\ 3\ months|swing\ pass\ benefits\ after\ 3\ months|swing\ pass\ benefit\ after\ six\ months|swing\ pass\ benefits\ after\ six\ months|swing\ pass\ benefits\ worth\ \$500|swing\ pass\ benefits\ worth\ \$100|swing\ pass\ benefit\ valued\ at\ \$500|swing\ pass\ benefits\ valued\ at\ \$500|swing\ pass\ benefit\ worth\ 500|swing\ pass\ benefits\ worth\ 500|swing\ pass\ benefit\ worth\ 500\ dollars|swing\ pass\ benefits\ worth\ 500\ dollars|a\ swing\ pass\ benefit\ on\ offer|the\ swing\ pass\ benefit\ on\ offer|swing﻿pass﻿benefit|swing﻿pass﻿benefits|swing\ pass﻿benefit|swing\ pass﻿benefits|swing﻿pass\ benefit|plus\ a\ swing\ pass\ benefit|plus\ a\ swing\ pass\ benefits|plus\ a\ swing\-pass\-benefit|plus\ a\ swing\-pass\-benefits|also\ a\ swing\ pass\ benefit|also\ a\ swing\ pass\ benefits|also\ a\ swing\-pass\-benefit|also\ a\ swing\-pass\-benefits|plus\ the\ swing\ pass\ benefit|plus\ the\ swing\ pass\ benefits|plus\ the\ swing\-pass\-benefit|plus\ the\ swing\-pass\-benefits|also\ the\ swing\ pass\ benefit|also\ the\ swing\ pass\ benefits|also\ the\ swing\-pass\-benefit|also\ the\ swing\-pass\-benefits|plus\ swing\-pass\-benefit|plus\ swing\-pass\-benefits|also\ swing\-pass\-benefit|also\ swing\-pass\-benefits|swing\ pass\ benefit\ worth\ up\ to\ \$500|swing\ pass\ benefits\ worth\ up\ to\ \$500|swing\ pass\ benefit\ worth\ up\ to\ \$100|swing\ pass\ benefits\ worth\ up\ to\ \$100|swing\ pass\ benefit\ worth\ up\ to\ \$250|swing\ pass\ benefits\ worth\ up\ to\ \$250|swing\ pass\ benefit\ worth\ up\ to\ \$1000|swing\ pass\ benefits\ worth\ up\ to\ \$1000|swing\ pass\ benefit\ worth\ up\ to\ 500\ dollars|swing\ pass\ benefits\ worth\ up\ to\ 500\ dollars|swing\ pass\ benefit\ on\ offer\ now|swing\ pass\ benefits\ on\ offer\ now|swing\ pass\ benefit\ after\ three\ months|swing\ pass\ benefits\ after\ three\ months|swing\ pass\ benefit\ after\ 6\ months|swing\ pass\ benefits\ after\ 6\ months|swing\ pass\ benefit\ after\ one\ year|swing\ pass\ benefits\ after\ one\ year|swing\ pass\ benefit\ after\ 1\ year|swing\ pass\ benefits\ after\ 1\ year|swing\ pass\ benefit\ after\ 12\ months|swing\ pass\ benefits\ after\ 12\ months|swing\ pass\ benefit\ from\ day\ 1|swing\ pass\ benefits\ from\ day\ 1|swing\ pass\ benefit\ starting\ day\ one|swing\ pass\ benefits\ starting\ day\ one|swing\ pass\ benefit\ after\ 90\ days\ of\ employment|swing\ pass\ benefits\ after\ 90\ days\ of\ employment|swing\ pass\ benefit\ provided\ to\ all\ team\ members|swing\ pass\ benefits\ provided\ to\ all\ team\ members|a\ swing\ pass\ benefit\ worth\ \$500|the\ swing\ pass\ benefit\ worth\ \$500|a\ swing\ pass\ benefits\ on\ offer|the\ swing\ pass\ benefits\ on\ offer|a\ swing\ pass\ benefit\ on\ offer\ now|the\ swing\ pass\ benefit\ on\ offer\ now|plus\ a\ swing\ pass\ benefit\ program|also\ a\ swing\ pass\ benefit\ program|swing\ pass\ benefit\ program\ on\ offer|swing\ pass\ benefits\ program\ on\ offer|swing\ pass\ benefit\ perk\ on\ offer|swing\ pass\ benefits\ perk\ on\ offer|swing\ pass\ benefit\ etc|swing\ pass\ benefits\ etc|swing\ pass\ benefit\ etc\.|swing\ pass\ benefits\ etc\.|swing\ pass\ benefit\ provided!|swing\ pass\ benefits\ provided!|swing\ pass\ benefit\ as\ standard|swing\ pass\ benefits\ as\ standard|swing\ pass\ benefit\ included\ now|swing\ pass\ benefits\ included\ now|swing\ pass\ benefit\ included\ daily|swing\ pass\ benefits\ included\ daily|swing\ pass\ benefit\ included\ weekly|swing\ pass\ benefits\ included\ weekly|swing\ pass\ benefit\ included\ monthly|swing\ pass\ benefits\ included\ monthly|swing\ pass\ benefit\ included\ today|swing\ pass\ benefits\ included\ today|swing\ pass\ benefit\ provided\ now|swing\ pass\ benefits\ provided\ now|swing\ pass\ benefit\ provided\ daily|swing\ pass\ benefits\ provided\ daily|swing\ pass\ benefit\ provided\ today|swing\ pass\ benefits\ provided\ today|a\ swing\ pass\ benefit!|a\ swing\ pass\ benefits!|the\ swing\ pass\ benefit!|a\ swing\ pass\ benefit\ included\ now|the\ swing\ pass\ benefit\ included\ now|a\ swing\ pass\ benefit\ etc|the\ swing\ pass\ benefit\ etc|swing\-pass\-benefit\ etc|swing\-pass\-benefits\ etc|swing\-pass\-benefit\ included\ now|swing\-pass\-benefits\ included\ now|swing\ pass\ benefit\ upon\ hire|swing\ pass\ benefits\ upon\ hire|swing\ pass\ benefit\ on\ hire|swing\ pass\ benefits\ on\ hire|swing\ pass\ benefit\ at\ hire|swing\ pass\ benefits\ at\ hire|swing\ pass\ benefit\ upon\ hiring|swing\ pass\ benefits\ upon\ hiring|swing\ pass\ benefit\ when\ hired|swing\ pass\ benefits\ when\ hired|swing\ pass\ benefit\ after\ hiring|swing\ pass\ benefits\ after\ hiring|swing\ pass\ benefit\ upon\ starting|swing\ pass\ benefits\ upon\ starting|swing\ pass\ benefit\ on\ starting|swing\ pass\ benefits\ on\ starting|swing\ pass\ benefit\ upon\ joining\ us|swing\ pass\ benefits\ upon\ joining\ us|swing\ pass\ benefit\ upon\ employment|swing\ pass\ benefits\ upon\ employment|swing\ pass\ benefit\ on\ employment|swing\ pass\ benefits\ on\ employment|swing\ pass\ benefit\ from\ hire|swing\ pass\ benefits\ from\ hire|swing\ pass\ benefit\ upon\ onboarding|swing\ pass\ benefits\ upon\ onboarding|swing\ pass\ benefit\ after\ onboarding|swing\ pass\ benefits\ after\ onboarding|swing\ pass\ benefit\ upon\ acceptance|swing\ pass\ benefits\ upon\ acceptance|swing\ pass\ benefit\ on\ acceptance|swing\ pass\ benefits\ on\ acceptance|a\ swing\ pass\ benefit\ upon\ hire|the\ swing\ pass\ benefit\ upon\ hire|swing\-pass\-benefit\ upon\ hire|swing\-pass\-benefits\ upon\ hire|swing\ pass\ benefit\ effective\ immediately|swing\ pass\ benefits\ effective\ immediately|swing\ pass\ benefit\ effective\ on\ hire|swing\ pass\ benefits\ effective\ on\ hire|swing\ pass\ benefit\ effective\ upon\ hire|swing\ pass\ benefits\ effective\ upon\ hire|swing\ pass\ benefit\ starting\ immediately|swing\ pass\ benefits\ starting\ immediately|swing\ pass\ benefit\ available\ immediately|swing\ pass\ benefits\ available\ immediately|swing\ pass\ benefit\ from\ the\ start|swing\ pass\ benefits\ from\ the\ start|swing\ pass\ benefit\ right\ away|swing\ pass\ benefits\ right\ away|swing\ pass\ benefit\ on\ day\ one|swing\ pass\ benefits\ on\ day\ one|swing\ pass\ benefit\ from\ your\ first\ day|swing\ pass\ benefits\ from\ your\ first\ day|swing\ pass\ benefit\ on\ your\ first\ day|swing\ pass\ benefits\ on\ your\ first\ day|swing\ pass\ benefit\ from\ your\ start\ date|swing\ pass\ benefits\ from\ your\ start\ date|swing\ pass\ benefit\ on\ your\ start\ date|swing\ pass\ benefits\ on\ your\ start\ date|swing\ pass\ benefit\ upon\ your\ start\ date|swing\ pass\ benefits\ upon\ your\ start\ date|swing\ pass\ benefit\ effective\ day\ one|swing\ pass\ benefits\ effective\ day\ one|swing\ pass\ benefit\ starting\ day\ 1|swing\ pass\ benefits\ starting\ day\ 1|swing\ pass\ benefit\ from\ the\ first\ day|swing\ pass\ benefits\ from\ the\ first\ day|a\ swing\ pass\ benefit\ effective\ immediately|the\ swing\ pass\ benefit\ effective\ immediately|swing\-pass\-benefit\ effective\ immediately|swing\-pass\-benefits\ effective\ immediately|swing\ pass\ benefit\ on\ request|swing\ pass\ benefits\ on\ request|swing\ pass\ benefit\ upon\ request|swing\ pass\ benefits\ upon\ request|swing\ pass\ benefit\ by\ request|swing\ pass\ benefits\ by\ request|swing\ pass\ benefit\ available\ on\ request|swing\ pass\ benefits\ available\ on\ request|swing\ pass\ benefit\ available\ upon\ request|swing\ pass\ benefits\ available\ upon\ request|swing\ pass\ benefit\ on\ demand|swing\ pass\ benefits\ on\ demand|swing\ pass\ benefit\ upon\ demand|swing\ pass\ benefits\ upon\ demand|swing\ pass\ benefit\ by\ demand|swing\ pass\ benefits\ by\ demand|swing\ pass\ benefit\ available\ on\ demand|swing\ pass\ benefits\ available\ on\ demand|swing\ pass\ benefit\ when\ requested|swing\ pass\ benefits\ when\ requested|swing\ pass\ benefit\ if\ requested|swing\ pass\ benefits\ if\ requested|swing\ pass\ benefit\ as\ requested|swing\ pass\ benefits\ as\ requested|swing\ pass\ benefit\ on\ application|swing\ pass\ benefits\ on\ application|swing\ pass\ benefit\ upon\ application|swing\ pass\ benefits\ upon\ application|swing\ pass\ benefit\ by\ application|swing\ pass\ benefits\ by\ application|swing\ pass\ benefit\ when\ you\ apply|swing\ pass\ benefits\ when\ you\ apply|a\ swing\ pass\ benefit\ on\ request|the\ swing\ pass\ benefit\ on\ request|swing\-pass\-benefit\ on\ request|swing\-pass\-benefits\ on\ request|swing\ pass\ benefit\ tax\-free|swing\ pass\ benefits\ tax\-free|swing\ pass\ benefit\ tax\ free|swing\ pass\ benefits\ tax\ free|swing\ pass\ benefit\ pre\-tax|swing\ pass\ benefits\ pre\-tax|swing\ pass\ benefit\ post\-tax|swing\ pass\ benefits\ post\-tax|swing\ pass\ benefit\ after\ tax|swing\ pass\ benefits\ after\ tax|swing\ pass\ benefit\ before\ tax|swing\ pass\ benefits\ before\ tax|swing\ pass\ benefit\ tax\ exempt|swing\ pass\ benefits\ tax\ exempt|swing\ pass\ benefit\ tax\-exempt|swing\ pass\ benefits\ tax\-exempt|swing\ pass\ benefit\ grossed\ up|swing\ pass\ benefits\ grossed\ up|swing\ pass\ benefit\ net\ of\ tax|swing\ pass\ benefits\ net\ of\ tax|swing\ pass\ benefit\ tax\ advantaged|swing\ pass\ benefits\ tax\ advantaged|swing\ pass\ benefit\ tax\-advantaged|swing\ pass\ benefits\ tax\-advantaged|swing\ pass\ benefit\ with\ tax\ relief|swing\ pass\ benefits\ with\ tax\ relief|swing\ pass\ benefit\ including\ tax\ relief|swing\ pass\ benefits\ including\ tax\ relief|swing\ pass\ benefit\ tax\ deductible|swing\ pass\ benefits\ tax\ deductible|swing\ pass\ benefit\ tax\-deductible|swing\ pass\ benefits\ tax\-deductible|a\ swing\ pass\ benefit\ tax\-free|the\ swing\ pass\ benefit\ tax\-free|swing\-pass\-benefit\ tax\-free|swing\-pass\-benefits\ tax\-free|swing\ pass\ benefit\ paid\ in\ cash|swing\ pass\ benefits\ paid\ in\ cash|swing\ pass\ benefit\ paid\ by\ card|swing\ pass\ benefits\ paid\ by\ card|swing\ pass\ benefit\ paid\ via\ payroll|swing\ pass\ benefits\ paid\ via\ payroll|swing\ pass\ benefit\ in\ cash|swing\ pass\ benefits\ in\ cash|swing\ pass\ benefit\ by\ cheque|swing\ pass\ benefits\ by\ cheque|swing\ pass\ benefit\ by\ check|swing\ pass\ benefits\ by\ check|swing\ pass\ benefit\ via\ bank\ transfer|swing\ pass\ benefits\ via\ bank\ transfer|swing\ pass\ benefit\ by\ bank\ transfer|swing\ pass\ benefits\ by\ bank\ transfer|swing\ pass\ benefit\ direct\ deposit|swing\ pass\ benefits\ direct\ deposit|swing\ pass\ benefit\ in\ advance|swing\ pass\ benefits\ in\ advance|swing\ pass\ benefit\ in\ arrears|swing\ pass\ benefits\ in\ arrears|swing\ pass\ benefit\ upfront|swing\ pass\ benefits\ upfront|swing\ pass\ benefit\ on\ payday|swing\ pass\ benefits\ on\ payday|swing\ pass\ benefit\ paid\ monthly|swing\ pass\ benefits\ paid\ monthly|swing\ pass\ benefit\ paid\ weekly|swing\ pass\ benefits\ paid\ weekly|swing\ pass\ benefit\ paid\ annually|swing\ pass\ benefits\ paid\ annually|a\ swing\ pass\ benefit\ paid\ in\ cash|the\ swing\ pass\ benefit\ paid\ in\ cash|swing\-pass\-benefit\ paid\ in\ cash|swing\-pass\-benefits\ paid\ in\ cash|swing\ pass\ benefit\ subject\ to\ approval|swing\ pass\ benefits\ subject\ to\ approval|swing\ pass\ benefit\ upon\ approval|swing\ pass\ benefits\ upon\ approval|swing\ pass\ benefit\ after\ approval|swing\ pass\ benefits\ after\ approval|swing\ pass\ benefit\ with\ manager\ approval|swing\ pass\ benefits\ with\ manager\ approval|swing\ pass\ benefit\ subject\ to\ eligibility|swing\ pass\ benefits\ subject\ to\ eligibility|swing\ pass\ benefit\ if\ eligible|swing\ pass\ benefits\ if\ eligible|swing\ pass\ benefit\ when\ eligible|swing\ pass\ benefits\ when\ eligible|swing\ pass\ benefit\ for\ eligible\ employees|swing\ pass\ benefits\ for\ eligible\ employees|swing\ pass\ benefit\ for\ eligible\ staff|swing\ pass\ benefits\ for\ eligible\ staff|swing\ pass\ benefit\ while\ supplies\ last|swing\ pass\ benefits\ while\ supplies\ last|swing\ pass\ benefit\ limited\ availability|swing\ pass\ benefits\ limited\ availability|swing\ pass\ benefit\ first\ come\ first\ served|swing\ pass\ benefits\ first\ come\ first\ served|swing\ pass\ benefit\ subject\ to\ change|swing\ pass\ benefits\ subject\ to\ change|swing\ pass\ benefit\ may\ change|swing\ pass\ benefits\ may\ change|swing\ pass\ benefit\ at\ company\ discretion|swing\ pass\ benefits\ at\ company\ discretion|swing\ pass\ benefit\ with\ approval|swing\ pass\ benefits\ with\ approval|a\ swing\ pass\ benefit\ subject\ to\ approval|the\ swing\ pass\ benefit\ subject\ to\ approval|swing\-pass\-benefit\ subject\ to\ approval|swing\-pass\-benefits\ subject\ to\ approval|swing\ pass\ benefit\ via\ payroll|swing\ pass\ benefits\ via\ payroll|swing\ pass\ benefit\ through\ payroll|swing\ pass\ benefits\ through\ payroll|swing\ pass\ benefit\ enrollment|swing\ pass\ benefits\ enrollment|swing\ pass\ benefit\ enrolment|swing\ pass\ benefits\ enrolment|swing\ pass\ benefit\ for\ households|swing\ pass\ benefits\ for\ households|swing\ pass\ benefit\ \(hybrid\)|swing\ pass\ benefits\ \(hybrid\)|swing\ pass\ benefits\ \(remote\)|swing\ pass\ benefit\ \(onsite\)|swing\ pass\ benefits\ \(onsite\)|swing\ pass\ benefit\ payroll\ deduction|swing\ pass\ benefits\ payroll\ deduction|competitive\ swing\ pass\ benefit|competitive\ swing\ pass\ benefits|a\ competitive\ swing\ pass\ benefit|the\ competitive\ swing\ pass\ benefit|swing\-pass\-benefit\ via\ payroll|swing\-pass\-benefits\ via\ payroll|swing\-pass\-benefit\ enrollment|swing\-pass\-benefits\ enrollment|competitive\ swing\-pass\-benefit|competitive\ swing\-pass\-benefits)[.!)]?$/.test(x));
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
