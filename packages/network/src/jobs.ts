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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:shrovetide\ pass\ benefit|shrovetide\ pass\ benefit\ program|shrovetide\ pass\ provided\ benefit|shrovetide\ pass\ allowance\ benefit|shrovetide\ pass\ stipend\ benefit|shrovetide\ pass\ coverage\ benefit|shrovetide\ pass\ perk\ benefit\ program|shrovetide\ pass\ access\ benefit\ program|shrovetide\ pass\ benefit\ provided|employee\ shrovetide\ pass\ benefit|shrovetide\ pass\ benefit\ program\ provided|shrovetide\ pass\ benefits|shrovetide\ pass\ benefit\ included|shrovetide\ pass\ benefit\ package|includes\ shrovetide\ pass\ benefit|free\ shrovetide\ pass\ benefit|shrovetide\ pass\ benefit\-program|shrovetide\-pass\ benefit\-program|shrovetide\ pass\ benefit\ plan|shrovetide\ pass\ benefit\ offered|shrovetide\ pass\ benefits\ program|shrovetide\ pass\-benefit|shrovetide\-pass\ benefit|shrovetide\-pass\-benefit|shrovetide\ pass\-benefit\ program|shrovetide\ pass\ benefits\ package|employee\ shrovetide\ pass\ benefits|shrovetide\ pass\ benefits\ included|shrovetide\-pass\ benefits|shrovetide\ pass\ benefits\ plan|shrovetide\ pass\ benefits\ offered|includes\ shrovetide\ pass\ benefits|free\ shrovetide\ pass\ benefits|a\ shrovetide\ pass\ benefit|the\ shrovetide\ pass\ benefit|\(shrovetide\ pass\ benefit\)|shrovetide\ pass\ benefit\?|shrovetide\ pass\ benefit:|shrovetide–pass\ benefit|a\ shrovetide\ pass\ benefits|the\ shrovetide\ pass\ benefits|free\ shrovetide\ pass\ benefits\ program|includes\ shrovetide\ pass\ benefit\ program|free\ shrovetide\ pass\ benefit\ program|shrovetide\ pass\ benefit\ available|shrovetide\ pass\ benefits\ available|our\ shrovetide\ pass\ benefit|with\ shrovetide\ pass\ benefit|shrovetide\ pass–benefit|shrovetide\ pass\ benefit\ for\ employees|shrovetide\ pass\ benefits\ for\ employees|shrovetide\ pass\ benefit\ for\ staff|shrovetide\ pass\ benefits\ for\ staff|shrovetide\ pass\ benefit\ for\ all\ staff|shrovetide\ pass\ benefits\ for\ all\ staff|shrovetide—pass\ benefit|shrovetide\ pass—benefit|shrovetide—pass\ benefits|shrovetide\ pass—benefits|shrovetide–pass\ benefits|shrovetide\ pass–benefits|shrovetide\ pass\-benefits|shrovetide\-pass\-benefits|shrovetide\ pass\-benefits\ program|shrovetide\-pass\ benefits\ program|shrovetide\ pass\ benefit\ for\ all\ employees|shrovetide\ pass\ benefits\ for\ all\ employees|shrovetide\-pass\ benefit\ program|shrovetide\-pass\ benefit\ plan|shrovetide\-pass\ benefits\ plan|shrovetide\ pass\ benefit\ programs|shrovetide\ pass\ benefits\ programs|shrovetide\ pass\ benefits\-program|shrovetide–pass\ benefit\ program|shrovetide—pass\ benefit\ program|a\ shrovetide\ pass\ benefit\ program|the\ shrovetide\ pass\ benefit\ program|a\ shrovetide\ pass\ benefits\ program|shrovetide–pass–benefit|shrovetide–pass–benefits|shrovetide—pass—benefit|shrovetide\ pass\ benefit\ for\ team|shrovetide\ pass\ benefits\ for\ team|shrovetide\ pass\ benefit\ for\ the\ team|shrovetide\ pass\ benefits\ for\ the\ team|including\ shrovetide\ pass\ benefit|including\ shrovetide\ pass\ benefits|includes\ a\ shrovetide\ pass\ benefit|includes\ the\ shrovetide\ pass\ benefit|including\ a\ shrovetide\ pass\ benefit|including\ the\ shrovetide\ pass\ benefit|your\ shrovetide\ pass\ benefit|shrovetide\ pass\ benefit\ packages|shrovetide\ pass\ benefit\ plans|shrovetide\ pass\ benefits\ packages|shrovetide\ pass\ benefits\ plans|shrovetide\ pass\ benefit\ for\ everyone|shrovetide\ pass\ benefits\ for\ everyone|shrovetide\ pass\ benefit\ for\ members|shrovetide\ pass\ benefit\ for\ workers|shrovetide—pass—benefits|shrovetide\ pass\ benefit\ for\ team\ members|shrovetide\ pass\ benefit\ for\ colleagues|shrovetide\ pass\ benefits\ for\ colleagues|shrovetide\ pass\ benefit\ for\ teammates|shrovetide\ pass\ benefits\ for\ teammates|shrovetide\ pass\ benefits\ for\ workers|shrovetide\ pass\ benefit\ for\ all\ workers|shrovetide\ pass\ benefit\ for\ personnel|shrovetide\ pass\ benefits\ for\ personnel|shrovetide\ pass\ benefits\ for\ all\ workers|shrovetide\ pass\ benefits\ for\ all\ members|shrovetide\ pass\ benefit\ for\ all\ members|shrovetide\ pass\ benefit\ program\ for\ employees|shrovetide\ pass\ benefits\ program\ for\ employees|shrovetide\ pass\ benefit\ plan\ for\ staff|shrovetide\ pass\ benefits\ plan\ for\ staff|shrovetide\ pass\ benefit\ program\ for\ staff|shrovetide\ pass\ benefit\ plan\ for\ employees|shrovetide\ pass\ benefits\ program\ for\ staff|shrovetide\ pass\ benefits\ plan\ for\ employees|shrovetide\ pass\ benefit\ for\ our\ staff|shrovetide\ pass\ benefits\ for\ our\ staff|shrovetide\ pass\ benefit\ for\ our\ team|shrovetide\ pass\ benefits\ for\ our\ team|shrovetide\ pass\ benefit\ for\ our\ employees|employee\ shrovetide\ pass\ benefit\ program|employee\ shrovetide\ pass\ benefits\ program|employee\ shrovetide\ pass\ benefit\ plan|employees\ shrovetide\ pass\ benefit\ program|staff\ shrovetide\ pass\ benefit\ program|monthly\ shrovetide\ pass\ benefit|monthly\ shrovetide\ pass\ benefits|monthly\ shrovetide\ pass\ benefit\ program|monthly\ shrovetide\ pass\ benefits\ program|monthly\ shrovetide\ pass\ benefit\ plan|monthly\ shrovetide\ pass\ benefits\ plan|free\ shrovetide\ pass\ benefit\ plan|free\ shrovetide\ pass\ benefits\ plan|shrovetide\ pass\ benefit\ plan\ provided|shrovetide\ pass\ benefits\ plan\ provided|shrovetide\ pass\ benefit\ package\ provided|our\ shrovetide\ pass\ benefits|shrovetide\-pass\ benefit\ for\ staff|shrovetide\-pass\ benefits\ for\ staff|shrovetide\-pass\ benefit\ for\ employees|shrovetide\-pass\ benefit\ for\ team|shrovetide\-pass\ benefit\ for\ all\ employees|shrovetide\-pass\ benefit\ for\ all\ staff|shrovetide\ pass\ benefit\ for\ contractors|shrovetide\ pass\ benefits\ for\ contractors|shrovetide\ pass\ benefit\ scheme|shrovetide\ pass\ benefits\ scheme|a\ shrovetide\-pass\-benefit|a\ shrovetide\-pass\ benefit|a\ shrovetide\ pass\-benefit|the\ shrovetide\-pass\-benefit|the\ shrovetide\-pass\ benefits|the\ shrovetide\ pass\-benefits|the\ shrovetide\-pass\-benefits|shrovetide\-pass\ benefits\ programs|shrovetide\-pass\-benefits\ programs|shrovetide\ pass\-benefits\ programs|annual\ shrovetide\ pass\ benefit|annual\ shrovetide\ pass\ benefits|annual\ shrovetide\ pass\ benefit\ program|annual\ shrovetide\ pass\ benefit\ plan|shrovetide\ pass\ benefit\ for\ interns|shrovetide\ pass\ benefits\ for\ interns|shrovetide\ pass\ benefit\ program\ for\ interns|generous\ shrovetide\ pass\ benefit|generous\ shrovetide\ pass\ benefits|shrovetide\ pass\ benefit\ for\ you|shrovetide\ pass\ benefits\ for\ you|with\ a\ shrovetide\ pass\ benefit|with\ a\ shrovetide\ pass\ benefits|shrovetide\ pass\ benefit\ program\ for\ team|shrovetide\ pass\ benefits\ program\ for\ team|shrovetide\ pass\ benefit\ plan\ for\ team|shrovetide\ pass\ benefits\ plan\ for\ team|shrovetide\ pass\ benefit\ program\ for\ the\ team|shrovetide\ pass\ benefit\ plan\ for\ the\ team|shrovetide\ pass\ benefit\ program\ for\ our\ team|shrovetide\ pass\ benefit\ plan\ for\ our\ team|shrovetide\ pass\ benefit\ package\ for\ team|shrovetide\ pass\ benefits\ package\ for\ team|shrovetide\ pass\ benefit\ programs\ for\ team|shrovetide\ pass\ benefit\ plans\ for\ team|shrovetide\ pass\ benefit\ for\ new\ hires|shrovetide\ pass\ benefits\ for\ new\ hires|shrovetide\ pass\ benefit\ program\ for\ new\ hires|quarterly\ shrovetide\ pass\ benefit|quarterly\ shrovetide\ pass\ benefits|quarterly\ shrovetide\ pass\ benefit\ program|quarterly\ shrovetide\ pass\ benefit\ plan|shrovetide\ passs\ benefit|shrovetide\ passs\ benefits|shrovetide\ pass\ benefit\ monthly|shrovetide\ pass\ benefits\ monthly|wellness\ shrovetide\ pass\ benefit|shrovetide\ pass\ benefit\.\.\.|shrovetide\ pass\ benefit\ program\ for\ all\ employees|shrovetide\ pass\ benefit\ plan\ for\ all\ staff|shrovetide\ pass\ benefit\ package\ for\ employees|shrovetide\ pass\ benefit\ program\ for\ contractors|shrovetide\ pass\ benefit\ scheme\ for\ employees|shrovetide\ pass\ benefit\ for\ all\ team\ members|shrovetide\ pass\ benefit\ available\ for\ employees|shrovetide\ pass\ benefit\ included\ for\ staff|shrovetide\ pass\ benefit\ stipend|shrovetide\ pass\ benefit\ of\ \$100|shrovetide\ pass\ benefits\ program\ for\ all\ employees|shrovetide\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ shrovetide\ pass\ benefit|free\ monthly\ shrovetide\ pass\ benefits|monthly\ free\ shrovetide\ pass\ benefit|free\ weekly\ shrovetide\ pass\ benefit|free\ annual\ shrovetide\ pass\ benefit|free\ quarterly\ shrovetide\ pass\ benefit|weekly\ shrovetide\ pass\ benefit|weekly\ shrovetide\ pass\ benefits|daily\ shrovetide\ pass\ benefit|daily\ shrovetide\ pass\ benefits|generous\ shrovetide\ pass\ benefit\ program|generous\ shrovetide\ pass\ benefits\ program|generous\ shrovetide\ pass\ benefit\ plan|generous\ shrovetide\ pass\ benefit\ package|monthly\ shrovetide\ pass\ benefit\ package|monthly\ shrovetide\ pass\ benefits\ package|annual\ shrovetide\ pass\ benefit\ package|quarterly\ shrovetide\ pass\ benefit\ package|weekly\ shrovetide\ pass\ benefit\ package|monthly\ shrovetide\ pass\ stipend\ benefit|shrovetide\ pass\ benefit\ entitlement|shrovetide\ pass\ benefits\ entitlement|shrovetide\ pass\ benefit\ offer|shrovetide\ pass\ benefits\ offer|shrovetide\ pass\ benefit\ perk|shrovetide\ pass\ benefits\ perk|shrovetide\ pass\ benefit\ available\ for\ staff|shrovetide\ pass\ benefit\ \(included\)|shrovetide\ pass\ benefits\ \(included\)|free\ shrovetide\ pass\ benefit\ for\ staff|free\ shrovetide\ pass\ benefits\ for\ staff|free\ shrovetide\ pass\ benefit\ for\ employees|free\ shrovetide\ pass\ benefits\ for\ employees|free\ shrovetide\ pass\ benefit\ for\ team|free\ shrovetide\ pass\ benefit\ for\ all\ staff|free\ shrovetide\ pass\ benefit\ for\ our\ staff|free\ shrovetide\ pass\ benefit\ for\ our\ team|our\ shrovetide\ pass\ benefit\ program|our\ shrovetide\ pass\ benefits\ program|our\ shrovetide\ pass\ benefit\ plan|our\ shrovetide\ pass\ benefits\ plan|our\ shrovetide\ pass\ benefit\ package|our\ shrovetide\ pass\ benefits\ package|your\ shrovetide\ pass\ benefit\ program|your\ shrovetide\ pass\ benefit\ plan|shrovetide\ pass\ benefit\ for\ remote\ staff|shrovetide\ pass\ benefits\ for\ remote\ staff|shrovetide\ pass\ benefit\ for\ remote\ employees|shrovetide\ pass\ benefits\ for\ remote\ employees|shrovetide\ pass\ benefit\ for\ remote\ team|shrovetide\ pass\ benefit\ for\ remote\ workers|shrovetide\ pass\ benefit\ for\ remote\ team\ members|remote\ shrovetide\ pass\ benefit|remote\ shrovetide\ pass\ benefits|remote\ shrovetide\ pass\ benefit\ program|shrovetide\ pass\ benefit\ for\ hybrid\ staff|shrovetide\ pass\ benefit\ for\ hybrid\ employees|hybrid\ shrovetide\ pass\ benefit|shrovetide\ pass\ benefit\ for\ on\-site\ staff|staff\ shrovetide\ pass\ benefit|staff\ shrovetide\ pass\ benefits|shrovetide\ pass\ benefit\ schemes|shrovetide\ pass\ benefits\ schemes|shrovetide\ pass\ benefit\ of\ \$50|shrovetide\ pass\ benefits\ of\ \$50|shrovetide\ pass\ benefit\ of\ \$25|shrovetide\ pass\ benefit\ of\ \$200|monthly\ free\ shrovetide\ pass\ benefits|free\ monthly\ shrovetide\ pass\ benefit\ program|with\ shrovetide\ pass\ benefits|with\ the\ shrovetide\ pass\ benefit|with\ the\ shrovetide\ pass\ benefits|our\ shrovetide\ pass\ benefit\ for\ staff|our\ shrovetide\ pass\ benefits\ for\ staff|our\ shrovetide\ pass\ benefit\ for\ employees|our\ shrovetide\ pass\ benefit\ for\ team|your\ shrovetide\ pass\ benefit\ for\ staff|shrovetide\ pass\ benefits\ provided|shrovetide\ pass\ benefit\ provided\ for\ staff|weekly\ shrovetide\ pass\ benefit\ program|weekly\ shrovetide\ pass\ benefits\ program|weekly\ shrovetide\ pass\ benefit\ plan|daily\ shrovetide\ pass\ benefit\ program|shrovetide\ pass\ benefit\ for\ part\-timers|shrovetide\ pass\ benefits\ for\ part\-timers|shrovetide\ pass\ benefit\ for\ part\-time\ staff|shrovetide\ pass\ benefit\ for\ full\-time\ staff|complimentary\ shrovetide\ pass\ benefit|complimentary\ shrovetide\ pass\ benefits|shrovetide\ pass\ benefit\ for\ vendors|shrovetide\ pass\ benefits\ for\ vendors|shrovetide\ pass\ benefit\ onsite|shrovetide\ pass\ benefits\ onsite|shrovetide\ pass\ benefit\ on\-site|shrovetide\ pass\ benefit\ for\ seasonal\ staff|shrovetide\ pass\ benefits\ for\ seasonal\ staff|shrovetide\ pass\ benefit\ for\ temporary\ staff|shrovetide\ pass\ benefits\ for\ temporary\ staff|shrovetide\ pass\ benefit\ for\ contract\ staff|shrovetide\ pass\ benefits\ for\ contract\ staff|shrovetide\ pass\ benefits\ for\ on\-site\ staff|shrovetide\ pass\ benefits\ for\ on\-site\ employees|shrovetide\ pass\ benefits\ for\ hybrid\ staff|shrovetide\ pass\ benefits\ for\ hybrid\ employees|shrovetide\ pass\ benefit\ for\ hybrid\ team|shrovetide\ pass\ benefits\ for\ hybrid\ team|shrovetide\ pass\ benefits\ for\ remote\ workers|shrovetide\ pass\ benefit\ for\ on\-site\ team|shrovetide\ pass\ benefits\ for\ on\-site\ team|shrovetide\ pass\ benefit\ for\ on\-site\ workers|shrovetide\ pass\ benefits\ for\ on\-site\ workers|shrovetide\ pass\ benefit\ included\ for\ everyone|shrovetide\ pass\ benefits\ included\ for\ everyone|shrovetide\ pass\ benefit\ \(free\)|shrovetide\ pass\ benefits\ \(free\)|shrovetide\ pass\ benefit\ for\ seasonal\ employees|shrovetide\ pass\ benefit\ for\ temporary\ employees|seasonal\ shrovetide\ pass\ benefit|temporary\ shrovetide\ pass\ benefit|shrovetide\ pass\ benefit\ for\ seasonal\ workers|shrovetide\ pass\ benefits\ for\ seasonal\ workers|shrovetide\ pass\ benefit\ for\ contract\ workers|shrovetide\ pass\ benefits\ for\ contract\ workers|shrovetide\ pass\ benefit\ for\ hybrid\ workers|shrovetide\ pass\ benefits\ for\ hybrid\ workers|shrovetide\ pass\ benefit\ options|shrovetide\ pass\ benefits\ options|shrovetide\ pass\ benefit\ option|shrovetide\ pass\ benefit\ for\ volunteers|shrovetide\ pass\ benefits\ for\ volunteers|shrovetide\ pass\ benefits\?|shrovetide\ pass\ benefits:|shrovetide\ pass\ benefits\.|shrovetide\ pass\ benefits!|shrovetide\ pass\ benefits\)|shrovetide\ pass\ benefit\ included\ for\ all|employees\ shrovetide\ pass\ benefit|employees\ shrovetide\ pass\ benefits|a\ shrovetide\ pass\ benefit\ for\ employees|a\ shrovetide\ pass\ benefit\ for\ staff|the\ shrovetide\ pass\ benefit\ for\ employees|the\ shrovetide\ pass\ benefit\ for\ staff|shrovetide\ pass\ benefit\ for\ the\ whole\ team|shrovetide\ pass\ benefits\ for\ the\ whole\ team|shrovetide\ pass\ benefit\ for\ everybody|shrovetide\ pass\ benefits\ for\ everybody|paid\ shrovetide\ pass\ benefit|paid\ shrovetide\ pass\ benefits|shrovetide\ pass\ benefit\ reimbursement|shrovetide\ pass\ benefits\ reimbursement|shrovetide\ pass\ benefit\ for\ new\ staff|shrovetide\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ shrovetide\ pass\ benefit|includes\ generous\ shrovetide\ pass\ benefit|shrovetide\ pass\ benefit\ for\ new\ employees|shrovetide\ pass\ benefits\ for\ new\ employees|shrovetide\ pass\ benefit\ for\ all|shrovetide\ pass\ benefits\ for\ all|shrovetide\ pass\ benefit\ for\ the\ staff|shrovetide\ pass\ benefits\ for\ the\ staff|shrovetide\ pass\ benefit\ for\ the\ employees|shrovetide\ pass\ benefits\ for\ the\ employees|shrovetide\ pass\ benefit\ for\ people|shrovetide\ pass\ benefits\ for\ people|shrovetide\ pass\ benefit\ for\ the\ office|shrovetide\ pass\ benefits\ for\ the\ office|offers\ shrovetide\ pass\ benefit|offers\ shrovetide\ pass\ benefits|shrovetide\ pass\ benefit\ at\ no\ cost|shrovetide\ pass\ benefits\ at\ no\ cost|shrovetide\ pass\ benefit\ annually|shrovetide\ pass\ benefits\ annually|shrovetide\ pass\ benefit\ yearly|shrovetide\ pass\ benefits\ yearly|shrovetide\ pass\ benefit\ for\ staff\ members|shrovetide\ pass\ benefits\ for\ staff\ members|shrovetide\ pass\ benefit\ of\ \$75|shrovetide\ pass\ benefit\ of\ \$150|shrovetide\ pass\ benefit\ of\ \$1000|yearly\ shrovetide\ pass\ benefit|yearly\ shrovetide\ pass\ benefits|we\ offer\ a\ shrovetide\ pass\ benefit|we\ offer\ shrovetide\ pass\ benefit|shrovetide\ pass\ benefit\ applies|shrovetide\ pass\ benefits\ apply|shrovetide\ pass\ benefit\ eligibility|shrovetide\ pass\ benefits\ eligibility|shrovetide\ pass\ benefit\ for\ freelancers|shrovetide\ pass\ benefits\ for\ freelancers|shrovetide\ pass\ benefit\ for\ gig\ workers|shrovetide\ pass\ benefit\ for\ shift\ workers|shrovetide\ pass\ benefit\ for\ night\ staff|shrovetide\ pass\ benefit\ for\ weekend\ staff|shrovetide\ pass\ benefit\ for\ hourly\ staff|shrovetide\ pass\ benefit\ for\ managers|shrovetide\ pass\ benefit\ for\ directors|shrovetide\ pass\ benefit\ for\ drivers|shrovetide\ pass\ benefit\ for\ nurses|shrovetide\ pass\ benefit\ for\ trainees|shrovetide\ pass\ benefit\ for\ part\-time\ workers|shrovetide\ pass\ benefits\ for\ part\-time\ workers|shrovetide\ pass\ benefit\ for\ full\-time\ workers|shrovetide\ pass\ benefits\ for\ full\-time\ workers|shrovetide\ pass\ benefit\ for\ our\ contractors|shrovetide\ pass\ benefits\ for\ our\ contractors|shrovetide\ pass\ benefit\ of\ \$250|shrovetide\ pass\ benefit\ of\ \$300|shrovetide\ pass\ benefit\ worth\ \$100|shrovetide\ pass\ benefit\ worth\ \$500|shrovetide\ pass\ benefit\ up\ to\ \$100|shrovetide\ pass\ benefits\ up\ to\ \$100|shrovetide\ pass\ benefit\ \(monthly\)|shrovetide\ pass\ benefits\ \(monthly\)|shrovetide\ pass\ benefit\ \(remote\)|shrovetide\ pass\ benefit\ \(for\ employees\)|shrovetide\ pass\ benefit\ subsidy|shrovetide\ pass\ benefit\ discount|shrovetide\ pass\ benefit\ voucher|subsidized\ shrovetide\ pass\ benefit|subsidized\ shrovetide\ pass\ benefits|company\ shrovetide\ pass\ benefit|company\ shrovetide\ pass\ benefits|shrovetide\ pass\ benefit\ –\ program|shrovetide\ pass\ benefit\ –\ included|shrovetide\ pass\ benefit!!|shrovetide\ pass\ benefits!!|shrovetide\ pass\ benefit!\?|shrovetide\ pass\ benefit\ for\ students|shrovetide\ pass\ benefits\ for\ students|shrovetide\ pass\ benefit\ for\ learners|shrovetide\ pass\ benefits\ for\ learners|shrovetide\ pass\ benefit\ for\ pupils|shrovetide\ pass\ benefit\ for\ teachers|shrovetide\ pass\ benefit\ for\ parents|shrovetide\ pass\ benefit\ for\ graduates|shrovetide\ pass\ benefit\ for\ alumni|shrovetide\ pass\ benefit\ for\ a\ student|student\ shrovetide\ pass\ benefit|student\ shrovetide\ pass\ benefits|shrovetide\ pass\ benefit\ credit|shrovetide\ pass\ benefits\ credit|shrovetide\ pass\ benefit\ credits|shrovetide\ pass\ benefit\ worth\ \$250|shrovetide\ pass\ benefits\ worth\ \$250|shrovetide\ pass\ benefit\ worth\ \$50|shrovetide\ pass\ benefit\ worth\ \$200|shrovetide\ pass\ benefit\ worth\ \$75|shrovetide\ pass\ benefit\ worth\ \$150|shrovetide\ pass\ benefit\ of\ \$500|shrovetide\ pass\ benefits\ of\ \$500|shrovetide\ pass\ benefit\ up\ to\ \$250|shrovetide\ pass\ benefits\ up\ to\ \$250|shrovetide\ pass\ benefit\ allowance|shrovetide\ pass\ benefits\ allowance|shrovetide\ pass\ benefit\ cashback|shrovetide\ pass\ benefit\ rebate|shrovetide\ pass\ benefit\ refund|shrovetide\ pass\ benefit\-programs|shrovetide\ pass\ benefits\-programs|shrovetide\ pass\ benefit\-plans|shrovetide\ pass\ benefit\-packages|shrovetide\ pass\ benefit–program|shrovetide\ pass\ benefit–programs|shrovetide\ pass\ benefit–plan|shrovetide\ pass\ benefit–plans|shrovetide\ pass\ benefit–package|shrovetide\ pass\ benefit–packages|shrovetide\ pass\ benefits–program|shrovetide\ pass\ benefits–programs|shrovetide\ pass\ benefit—program|shrovetide\ pass\ benefit—programs|shrovetide\ pass\ benefit—plan|shrovetide\ pass\ benefit—package|shrovetide\ pass\ benefit\ \(staff\)|shrovetide\ pass\ benefits\ \(staff\)|shrovetide\ pass\ benefit\ \(employees\)|shrovetide\ pass\ benefit\ \(team\)|shrovetide\ pass\ benefit\ \(all\ staff\)|shrovetide\ pass\ benefit\ \(everyone\)|shrovetide\ pass\ benefit\ \(for\ staff\)|no\ shrovetide\ pass\ benefit|no\ shrovetide\ pass\ benefits|shrovetide\ pass\ benefit\ policy|shrovetide\ pass\ benefits\ policy|shrovetide\ pass\ benefit\ policies|shrovetide\ pass\ benefits–plan|shrovetide\ pass\ benefits–plans|shrovetide\ pass\ benefits–package|shrovetide\ pass\ benefits–packages|shrovetide\ pass\ benefits—program|shrovetide\ pass\ benefits—programs|shrovetide\ pass\ benefits—plan|shrovetide\ pass\ benefits—plans|shrovetide\ pass\ benefits—package|shrovetide\ pass\ benefits—packages|shrovetide\ pass\ benefit—plans|shrovetide\ pass\ benefit—packages|shrovetide\ pass\ benefit\-perk|shrovetide\ pass\ benefit\-perks|shrovetide\ pass\ benefits\-perk|shrovetide\ pass\ benefit\-scheme|shrovetide\ pass\ benefit\-schemes|shrovetide\ pass\ benefit\-option|shrovetide\ pass\ benefit\-options|shrovetide\ pass\ benefit\-policy|shrovetide\ pass\ benefit\-policies|shrovetide\ pass\ benefit\-entitlement|shrovetide\ pass\ benefit\-reimbursement|shrovetide\ pass\ benefit\-stipend|shrovetide\ pass\ benefit\-allowance|a\ shrovetide\ pass\ benefit\ plan|a\ shrovetide\ pass\ benefit\ plans|a\ shrovetide\ pass\ benefit\ package|a\ shrovetide\ pass\ benefit\ packages|a\ shrovetide\ pass\ benefits\ plan|a\ shrovetide\ pass\ benefits\ package|a\ shrovetide\ pass\ benefit\ perk|a\ shrovetide\ pass\ benefit\ scheme|a\ shrovetide\ pass\ benefit\ policy|the\ shrovetide\ pass\ benefit\ plan|the\ shrovetide\ pass\ benefit\ package|the\ shrovetide\ pass\ benefits\ plan|the\ shrovetide\ pass\ benefits\ package|the\ shrovetide\ pass\ benefit\ perk|the\ shrovetide\ pass\ benefit\ scheme|shrovetide\ pass\ benefit\ today|shrovetide\ pass\ benefits\ today|shrovetide\ pass\ benefit\ now|shrovetide\ pass\ benefits\ now|shrovetide\ pass\ benefit\ plan\ today|shrovetide\ pass\ benefit\ program\ today|shrovetide\ pass\ benefit\ of\ \$400|shrovetide\ pass\ benefits\ of\ \$400|shrovetide\ pass\ benefit\ worth\ \$400|shrovetide\ pass\ benefits\ worth\ \$400|shrovetide\ pass\ benefit\ up\ to\ \$400|shrovetide\ pass\ benefits\ up\ to\ \$400|shrovetide\ pass\ benefit\ of\ \$600|shrovetide\ pass\ benefits\ of\ \$600|shrovetide\ pass\ benefit\ worth\ \$600|shrovetide\ pass\ benefits\ worth\ \$600|shrovetide\ pass\ benefit\ up\ to\ \$600|shrovetide\ pass\ benefits\ up\ to\ \$600|shrovetide\ pass\ benefit\ of\ \$800|shrovetide\ pass\ benefits\ of\ \$800|shrovetide\ pass\ benefit\ worth\ \$800|shrovetide\ pass\ benefits\ worth\ \$800|shrovetide\ pass\ benefit\ up\ to\ \$800|shrovetide\ pass\ benefits\ up\ to\ \$800|shrovetide\ pass\ benefit\ for\ dads|shrovetide\ pass\ benefits\ for\ dads|shrovetide\ pass\ benefit\ for\ fathers|shrovetide\ pass\ benefits\ for\ fathers|shrovetide\ pass\ benefits\ for\ parents|shrovetide\ pass\ benefit\ for\ crew|shrovetide\ pass\ benefits\ for\ crew|shrovetide\ pass\ benefit\ for\ aides|shrovetide\ pass\ benefits\ for\ aides|shrovetide\ pass\ benefit\ for\ temps|shrovetide\ pass\ benefits\ for\ temps|shrovetide\ pass\ benefit\ for\ helpers|shrovetide\ pass\ benefits\ for\ helpers|shrovetide\ pass\ benefit\ for\ apprentices|shrovetide\ pass\ benefits\ for\ apprentices|shrovetide\ pass\ benefit\ for\ applicants|shrovetide\ pass\ benefits\ for\ applicants|shrovetide\ pass\ benefit\ for\ candidates|shrovetide\ pass\ benefits\ for\ candidates|shrovetide\ pass\ benefit\ for\ executives|shrovetide\ pass\ benefits\ for\ executives|shrovetide\ pass\ benefit\ bonus|shrovetide\ pass\ benefits\ bonus|shrovetide\ pass\ benefit\ grant|shrovetide\ pass\ benefits\ grant|shrovetide\ pass\ benefit\ points|shrovetide\ pass\ benefits\ points|shrovetide\ pass\ benefit\ reward|shrovetide\ pass\ benefits\ reward|shrovetide\ pass\ benefit\ coverage|shrovetide\ pass\ benefits\ coverage|shrovetide\ pass\ benefit\ fund|shrovetide\ pass\ benefits\ fund|shrovetide\ pass\ benefit\ support|shrovetide\ pass\ benefits\ support|additional\ shrovetide\ pass\ benefit|additional\ shrovetide\ pass\ benefits|extra\ shrovetide\ pass\ benefit|extra\ shrovetide\ pass\ benefits|shrovetide\ pass\ benefit\ \$400|shrovetide\ pass\ benefits\ \$400|shrovetide\ pass\ benefit\ \$600|shrovetide\ pass\ benefits\ \$600|shrovetide\ pass\ benefit\ \$800|shrovetide\ pass\ benefits\ \$800|shrovetide\ pass\ benefit\ \$900|shrovetide\ pass\ benefits\ \$900|shrovetide\ pass\ benefit\ of\ \$900|shrovetide\ pass\ benefits\ of\ \$900|shrovetide\ pass\ benefit\ worth\ \$900|shrovetide\ pass\ benefits\ worth\ \$900|shrovetide\ pass\ benefit\ up\ to\ \$900|shrovetide\ pass\ benefits\ up\ to\ \$900|shrovetide\ pass\ benefit\ for\ moms|shrovetide\ pass\ benefits\ for\ moms|shrovetide\ pass\ benefit\ for\ mothers|shrovetide\ pass\ benefits\ for\ mothers|shrovetide\ pass\ benefit\ for\ kids|shrovetide\ pass\ benefits\ for\ kids|shrovetide\ pass\ benefit\ for\ children|shrovetide\ pass\ benefits\ for\ children|shrovetide\ pass\ benefit\ for\ seniors|shrovetide\ pass\ benefits\ for\ seniors|shrovetide\ pass\ benefit\ for\ retirees|shrovetide\ pass\ benefits\ for\ retirees|shrovetide\ pass\ benefit\ for\ veterans|shrovetide\ pass\ benefits\ for\ veterans|shrovetide\ pass\ benefit\ for\ spouses|shrovetide\ pass\ benefits\ for\ spouses|shrovetide\ pass\ benefit\ for\ partners|shrovetide\ pass\ benefits\ for\ partners|shrovetide\ pass\ benefit\ for\ families|shrovetide\ pass\ benefits\ for\ families|shrovetide\ pass\ benefit\ for\ dependents|shrovetide\ pass\ benefits\ for\ dependents|shrovetide\ pass\ benefit\ card|shrovetide\ pass\ benefits\ card|shrovetide\ pass\ benefit\ pass|shrovetide\ pass\ benefits\ pass|shrovetide\ pass\ benefit\ access|shrovetide\ pass\ benefits\ access|shrovetide\ pass\ benefit\ entry|shrovetide\ pass\ benefits\ entry|shrovetide\ pass\ benefit\ \$1000|shrovetide\ pass\ benefits\ \$1000|shrovetide\ pass\ benefit\ worth\ \$1000|shrovetide\ pass\ benefits\ worth\ \$1000|shrovetide\ pass\ benefit\ up\ to\ \$1000|shrovetide\ pass\ benefits\ up\ to\ \$1000|shrovetide\ pass\ benefit\ \$125|shrovetide\ pass\ benefits\ \$125|shrovetide\ pass\ benefit\ \$175|shrovetide\ pass\ benefits\ \$175|shrovetide\ pass\ benefit\ for\ grandparents|shrovetide\ pass\ benefits\ for\ grandparents|shrovetide\ pass\ benefit\ for\ toddlers|shrovetide\ pass\ benefits\ for\ toddlers|shrovetide\ pass\ benefit\ for\ infants|shrovetide\ pass\ benefits\ for\ infants|shrovetide\ pass\ benefit\ for\ babies|shrovetide\ pass\ benefits\ for\ babies|shrovetide\ pass\ benefit\ for\ teens|shrovetide\ pass\ benefits\ for\ teens|shrovetide\ pass\ benefit\ for\ teenagers|shrovetide\ pass\ benefits\ for\ teenagers|shrovetide\ pass\ benefit\ for\ adults|shrovetide\ pass\ benefits\ for\ adults|shrovetide\ pass\ benefit\ for\ women|shrovetide\ pass\ benefits\ for\ women|shrovetide\ pass\ benefit\ for\ men|shrovetide\ pass\ benefits\ for\ men|shrovetide\ pass\ benefit\ for\ girls|shrovetide\ pass\ benefits\ for\ girls|shrovetide\ pass\ benefit\ for\ boys|shrovetide\ pass\ benefits\ for\ boys|shrovetide\ pass\ benefit\ ticket|shrovetide\ pass\ benefits\ ticket|shrovetide\ pass\ benefits\ voucher|shrovetide\ pass\ benefit\ membership|shrovetide\ pass\ benefits\ membership|shrovetide\ pass\ benefit\ subscription|shrovetide\ pass\ benefits\ subscription|shrovetide\ pass\ benefit\ \$1500|shrovetide\ pass\ benefits\ \$1500|shrovetide\ pass\ benefit\ worth\ \$1500|shrovetide\ pass\ benefits\ worth\ \$1500|shrovetide\ pass\ benefit\ up\ to\ \$1500|shrovetide\ pass\ benefits\ up\ to\ \$1500|shrovetide\ pass\ benefit\ \$225|shrovetide\ pass\ benefits\ \$225|shrovetide\ pass\ benefit\ \$275|shrovetide\ pass\ benefits\ \$275|shrovetide\ pass\ benefit\ is\ included|shrovetide\ pass\ benefits\ are\ included|shrovetide\ pass\ benefit\ is\ provided|shrovetide\ pass\ benefits\ are\ provided|shrovetide\ pass\ benefit\ \-\ included|shrovetide\ pass\ benefits\ \-\ included|shrovetide\ pass\ benefit\ \-\ provided|shrovetide\ pass\ benefits\ \-\ provided|a\ monthly\ shrovetide\ pass\ benefit|a\ monthly\ shrovetide\ pass\ benefits|the\ monthly\ shrovetide\ pass\ benefit|shrovetide\ pass\ benefit\ per\ month|shrovetide\ pass\ benefits\ per\ month|shrovetide\ pass\ benefit\ per\ year|shrovetide\ pass\ benefits\ per\ year|shrovetide\ pass\ benefit\ \(worth\ \$100\)|shrovetide\ pass\ benefits\ \(worth\ \$100\)|shrovetide\ pass\ benefit\ \&\ more|shrovetide\ pass\ benefits\ \&\ more|shrovetide\ pass\ benefit\ from\ day\ one|shrovetide\ pass\ benefits\ from\ day\ one|shrovetide\ pass\ benefit\ for\ every\ employee|shrovetide\ pass\ benefits\ for\ every\ employee|shrovetide\ pass\ benefit\ for\ each\ employee|shrovetide\ pass\ benefits\ for\ each\ employee|shrovetide\ pass\ benefit\ for\ every\ worker|shrovetide\ pass\ benefits\ for\ every\ worker|shrovetide\ pass\ benefit\ for\ each\ worker|shrovetide\ pass\ benefits\ for\ each\ worker|shrovetide\ pass\ benefit\ for\ employee|shrovetide\ pass\ benefits\ for\ employee|shrovetide\ pass\ benefit\ for\ worker|shrovetide\ pass\ benefits\ for\ worker|shrovetide\ pass\ benefit\ for\ all\ the\ staff|shrovetide\ pass\ benefits\ for\ all\ the\ staff|shrovetide\ pass\ benefit\ for\ all\ the\ employees|shrovetide\ pass\ benefits\ for\ all\ the\ employees|shrovetide\ pass\ benefit\ perks|shrovetide\ pass\ benefits\ perks|shrovetide\ pass\ benefit\ weekly|shrovetide\ pass\ benefits\ weekly|shrovetide\ pass\ benefit\ \$700|shrovetide\ pass\ benefits\ \$700|shrovetide\ pass\ benefit\ \$500|shrovetide\ pass\ benefits\ \$500|shrovetide\ pass\ benefit\ worth\ \$950|shrovetide\ pass\ benefits\ worth\ \$950|shrovetide\ pass\ benefit\ worth\ \$700|shrovetide\ pass\ benefits\ worth\ \$700|shrovetide\ pass\ benefit\ up\ to\ \$700|shrovetide\ pass\ benefits\ up\ to\ \$700|shrovetide\ pass\ benefit\ for\ sons|shrovetide\ pass\ benefits\ for\ sons|shrovetide\ pass\ benefit\ for\ daughters|shrovetide\ pass\ benefits\ for\ daughters|shrovetide\ pass\ benefit\ for\ siblings|shrovetide\ pass\ benefits\ for\ siblings|shrovetide\ pass\ benefit\ for\ brothers|shrovetide\ pass\ benefits\ for\ brothers|shrovetide\ pass\ benefit\ for\ sisters|shrovetide\ pass\ benefits\ for\ sisters|shrovetide\ pass\ benefit\ for\ husbands|shrovetide\ pass\ benefits\ for\ husbands|shrovetide\ pass\ benefit\ for\ wives|shrovetide\ pass\ benefits\ for\ wives|shrovetide\ pass\ benefit\ for\ grandchildren|shrovetide\ pass\ benefits\ for\ grandchildren|shrovetide\ pass\ benefit\ for\ nieces|shrovetide\ pass\ benefits\ for\ nieces|shrovetide\ pass\ benefit\ for\ nephews|shrovetide\ pass\ benefits\ for\ nephews|shrovetide\ pass\ benefit\ for\ uncles|shrovetide\ pass\ benefits\ for\ uncles|shrovetide\ pass\ benefit\ for\ aunts|shrovetide\ pass\ benefits\ for\ aunts|shrovetide\ pass\ benefit\ for\ cousins|shrovetide\ pass\ benefits\ for\ cousins|shrovetide\ pass\ benefit\ wallet|shrovetide\ pass\ benefits\ wallet|shrovetide\ pass\ benefit\ gift|shrovetide\ pass\ benefits\ gift|shrovetide\ pass\ benefit\ coupon|shrovetide\ pass\ benefits\ coupon|shrovetide\ pass\ benefit\ deal|shrovetide\ pass\ benefits\ deal|shrovetide\ pass\ benefit\ credit\ card|shrovetide\ pass\ benefits\ credit\ card|shrovetide\ pass\ benefit\ gift\ card|shrovetide\ pass\ benefits\ gift\ card|shrovetide\ pass\ benefit\ \$2000|shrovetide\ pass\ benefits\ \$2000|shrovetide\ pass\ benefit\ worth\ \$2000|shrovetide\ pass\ benefits\ worth\ \$2000|shrovetide\ pass\ benefit\ up\ to\ \$2000|shrovetide\ pass\ benefits\ up\ to\ \$2000|shrovetide\ pass\ benefit\ \$325|shrovetide\ pass\ benefits\ \$325|shrovetide\ pass\ benefit\ \$375|shrovetide\ pass\ benefits\ \$375|shrovetide\ pass\ benefit…|shrovetide\ pass\ benefits…|shrovetide\ pass\ benefit\ …|shrovetide\ pass\ benefits\ …|shrovetide\ pass\ benefit\-|shrovetide\ pass\ benefits\-|shrovetide\ pass\ benefit\ \-|shrovetide\ pass\ benefits\ \-|shrovetide\ pass\ benefit–|shrovetide\ pass\ benefits–|shrovetide\ pass\ benefit—|shrovetide\ pass\ benefits—|shrovetide\ pass\ benefit\ wallet\ for\ employees|shrovetide\ pass\ benefits\ wallet\ for\ employees|shrovetide\ pass\ benefit\ wallet\ for\ staff|shrovetide\ pass\ benefits\ wallet\ for\ staff|shrovetide\ pass\ benefit\ for\ in\-laws|shrovetide\ pass\ benefits\ for\ in\-laws|shrovetide\ pass\ benefit\ for\ stepchildren|shrovetide\ pass\ benefits\ for\ stepchildren|shrovetide\ pass\ benefit\ for\ stepkids|shrovetide\ pass\ benefits\ for\ stepkids|shrovetide\ pass\ benefit\ for\ foster\ children|shrovetide\ pass\ benefits\ for\ foster\ children|shrovetide\ pass\ benefit\ for\ adopted\ children|shrovetide\ pass\ benefits\ for\ adopted\ children|shrovetide\ pass\ benefit\ for\ godchildren|shrovetide\ pass\ benefits\ for\ godchildren|shrovetide\ pass\ benefit\ for\ grandsons|shrovetide\ pass\ benefits\ for\ grandsons|shrovetide\ pass\ benefit\ for\ granddaughters|shrovetide\ pass\ benefits\ for\ granddaughters|shrovetide\ pass\ benefit\ for\ great\-grandchildren|shrovetide\ pass\ benefits\ for\ great\-grandchildren|shrovetide\ pass\ benefit\ for\ parents\-in\-law|shrovetide\ pass\ benefits\ for\ parents\-in\-law|shrovetide\ pass\ benefit\ for\ mothers\-in\-law|shrovetide\ pass\ benefits\ for\ mothers\-in\-law|shrovetide\ pass\ benefit\ for\ fathers\-in\-law|shrovetide\ pass\ benefits\ for\ fathers\-in\-law|shrovetide\ pass\ benefit\ for\ sisters\-in\-law|shrovetide\ pass\ benefits\ for\ sisters\-in\-law|shrovetide\ pass\ benefit\ for\ brothers\-in\-law|shrovetide\ pass\ benefits\ for\ brothers\-in\-law|shrovetide\ pass\ benefit\ check|shrovetide\ pass\ benefits\ check|shrovetide\ pass\ benefit\ payout|shrovetide\ pass\ benefits\ payout|shrovetide\ pass\ benefit\ app|shrovetide\ pass\ benefits\ app|shrovetide\ pass\ benefit\ portal|shrovetide\ pass\ benefits\ portal|shrovetide\ pass\ benefit\ account|shrovetide\ pass\ benefits\ account|shrovetide\ pass\ benefit\ balance|shrovetide\ pass\ benefits\ balance|shrovetide\ pass\ benefit\ \$2500|shrovetide\ pass\ benefits\ \$2500|shrovetide\ pass\ benefit\ worth\ \$2500|shrovetide\ pass\ benefits\ worth\ \$2500|shrovetide\ pass\ benefit\ up\ to\ \$2500|shrovetide\ pass\ benefits\ up\ to\ \$2500|shrovetide\ pass\ benefit\ \$100|shrovetide\ pass\ benefits\ \$100|shrovetide\ pass\ benefit\ \$425|shrovetide\ pass\ benefits\ \$425|shrovetide\ pass\ benefit\ \$475|shrovetide\ pass\ benefits\ \$475|shrovetide\ pass\ benefit\ each\ month|shrovetide\ pass\ benefits\ each\ month|shrovetide\ pass\ benefit\ every\ month|shrovetide\ pass\ benefits\ every\ month|shrovetide\ pass\ benefit\ each\ year|shrovetide\ pass\ benefits\ each\ year|shrovetide\ pass\ benefit\ every\ year|shrovetide\ pass\ benefits\ every\ year|shrovetide\ pass\ benefit\ each\ week|shrovetide\ pass\ benefits\ each\ week|shrovetide\ pass\ benefit\ every\ week|shrovetide\ pass\ benefits\ every\ week|shrovetide\ pass\ benefit\ each\ day|shrovetide\ pass\ benefits\ each\ day|shrovetide\ pass\ benefit\ every\ day|shrovetide\ pass\ benefits\ every\ day|shrovetide\ pass\ benefit\ per\ week|shrovetide\ pass\ benefits\ per\ week|shrovetide\ pass\ benefit\ per\ day|shrovetide\ pass\ benefits\ per\ day|shrovetide\ pass\ benefit;|shrovetide\ pass\ benefits;|shrovetide\ pass\ benefit,|shrovetide\ pass\ benefits,|shrovetide\ pass\ benefit\ check\ for\ employees|shrovetide\ pass\ benefits\ check\ for\ employees|shrovetide\ pass\ benefit\ account\ for\ staff|shrovetide\ pass\ benefits\ account\ for\ staff|free\ shrovetide\ pass\ benefits\ for\ all\ staff|free\ shrovetide\ pass\ benefit\ for\ all\ employees|free\ shrovetide\ pass\ benefits\ for\ all\ employees|free\ shrovetide\ pass\ benefits\ for\ team|free\ shrovetide\ pass\ benefit\ for\ volunteers|free\ shrovetide\ pass\ benefits\ for\ volunteers|free\ shrovetide\ pass\ benefit\ for\ workers|free\ shrovetide\ pass\ benefits\ for\ workers|free\ shrovetide\ pass\ benefit\ for\ everyone|free\ shrovetide\ pass\ benefits\ for\ everyone|free\ shrovetide\ pass\ benefit\ for\ team\ members|free\ shrovetide\ pass\ benefits\ for\ team\ members|free\ shrovetide\ pass\ benefit\ for\ colleagues|free\ shrovetide\ pass\ benefits\ for\ colleagues|includes\ shrovetide\ pass\ benefit\ for\ staff|includes\ shrovetide\ pass\ benefits\ for\ staff|includes\ shrovetide\ pass\ benefit\ for\ employees|includes\ shrovetide\ pass\ benefits\ for\ employees|includes\ shrovetide\ pass\ benefit\ for\ all\ staff|includes\ shrovetide\ pass\ benefits\ for\ all\ staff|includes\ shrovetide\ pass\ benefit\ for\ all\ employees|includes\ shrovetide\ pass\ benefits\ for\ all\ employees|includes\ shrovetide\ pass\ benefit\ for\ team|includes\ shrovetide\ pass\ benefits\ for\ team|includes\ shrovetide\ pass\ benefit\ for\ volunteers|includes\ shrovetide\ pass\ benefits\ for\ volunteers|includes\ shrovetide\ pass\ benefit\ for\ workers|includes\ shrovetide\ pass\ benefits\ for\ workers|includes\ shrovetide\ pass\ benefit\ for\ everyone|includes\ shrovetide\ pass\ benefits\ for\ everyone|includes\ shrovetide\ pass\ benefit\ for\ team\ members|includes\ shrovetide\ pass\ benefits\ for\ team\ members|includes\ shrovetide\ pass\ benefit\ for\ colleagues|includes\ shrovetide\ pass\ benefits\ for\ colleagues|with\ shrovetide\ pass\ benefit\ for\ staff|with\ shrovetide\ pass\ benefits\ for\ staff|with\ shrovetide\ pass\ benefit\ for\ employees|with\ shrovetide\ pass\ benefits\ for\ employees|with\ shrovetide\ pass\ benefit\ for\ all\ staff|with\ shrovetide\ pass\ benefits\ for\ all\ staff|with\ shrovetide\ pass\ benefit\ for\ all\ employees|with\ shrovetide\ pass\ benefits\ for\ all\ employees|with\ shrovetide\ pass\ benefit\ for\ team|with\ shrovetide\ pass\ benefits\ for\ team|with\ shrovetide\ pass\ benefit\ for\ volunteers|with\ shrovetide\ pass\ benefits\ for\ volunteers|with\ shrovetide\ pass\ benefit\ for\ workers|with\ shrovetide\ pass\ benefits\ for\ workers|with\ shrovetide\ pass\ benefit\ for\ everyone|with\ shrovetide\ pass\ benefits\ for\ everyone|with\ shrovetide\ pass\ benefit\ for\ team\ members|with\ shrovetide\ pass\ benefits\ for\ team\ members|with\ shrovetide\ pass\ benefit\ for\ colleagues|with\ shrovetide\ pass\ benefits\ for\ colleagues|our\ shrovetide\ pass\ benefits\ for\ employees|our\ shrovetide\ pass\ benefit\ for\ all\ staff|our\ shrovetide\ pass\ benefits\ for\ all\ staff|our\ shrovetide\ pass\ benefit\ for\ all\ employees|our\ shrovetide\ pass\ benefits\ for\ all\ employees|our\ shrovetide\ pass\ benefits\ for\ team|our\ shrovetide\ pass\ benefit\ for\ volunteers|our\ shrovetide\ pass\ benefits\ for\ volunteers|our\ shrovetide\ pass\ benefit\ for\ workers|our\ shrovetide\ pass\ benefits\ for\ workers|our\ shrovetide\ pass\ benefit\ for\ everyone|our\ shrovetide\ pass\ benefits\ for\ everyone|our\ shrovetide\ pass\ benefit\ for\ team\ members|our\ shrovetide\ pass\ benefits\ for\ team\ members|our\ shrovetide\ pass\ benefit\ for\ colleagues|our\ shrovetide\ pass\ benefits\ for\ colleagues|your\ shrovetide\ pass\ benefits\ for\ staff|your\ shrovetide\ pass\ benefit\ for\ employees|your\ shrovetide\ pass\ benefits\ for\ employees|your\ shrovetide\ pass\ benefit\ for\ all\ staff|your\ shrovetide\ pass\ benefits\ for\ all\ staff|your\ shrovetide\ pass\ benefit\ for\ all\ employees|your\ shrovetide\ pass\ benefits\ for\ all\ employees|your\ shrovetide\ pass\ benefit\ for\ team|your\ shrovetide\ pass\ benefits\ for\ team|your\ shrovetide\ pass\ benefit\ for\ volunteers|your\ shrovetide\ pass\ benefits\ for\ volunteers|your\ shrovetide\ pass\ benefit\ for\ workers|your\ shrovetide\ pass\ benefits\ for\ workers|your\ shrovetide\ pass\ benefit\ for\ everyone|your\ shrovetide\ pass\ benefits\ for\ everyone|your\ shrovetide\ pass\ benefit\ for\ team\ members|your\ shrovetide\ pass\ benefits\ for\ team\ members|your\ shrovetide\ pass\ benefit\ for\ colleagues|your\ shrovetide\ pass\ benefits\ for\ colleagues|shrovetide\ pass\ benefit\ for\ widows|shrovetide\ pass\ benefits\ for\ widows|shrovetide\ pass\ benefit\ for\ widowers|shrovetide\ pass\ benefits\ for\ widowers|shrovetide\ pass\ benefit\ for\ orphans|shrovetide\ pass\ benefits\ for\ orphans|shrovetide\ pass\ benefit\ for\ foster\ parents|shrovetide\ pass\ benefits\ for\ foster\ parents|shrovetide\ pass\ benefit\ for\ single\ parents|shrovetide\ pass\ benefits\ for\ single\ parents|shrovetide\ pass\ benefit\ for\ new\ parents|shrovetide\ pass\ benefits\ for\ new\ parents|shrovetide\ pass\ benefit\ for\ expecting\ mothers|shrovetide\ pass\ benefits\ for\ expecting\ mothers|shrovetide\ pass\ benefit\ for\ pregnant\ women|shrovetide\ pass\ benefits\ for\ pregnant\ women|shrovetide\ pass\ benefit\ helpline|shrovetide\ pass\ benefits\ helpline|shrovetide\ pass\ benefit\ hotline|shrovetide\ pass\ benefits\ hotline|shrovetide\ pass\ benefit\ center|shrovetide\ pass\ benefits\ center|shrovetide\ pass\ benefit\ centre|shrovetide\ pass\ benefits\ centre|shrovetide\ pass\ benefit\ office|shrovetide\ pass\ benefits\ office|shrovetide\ pass\ benefit\ desk|shrovetide\ pass\ benefits\ desk|shrovetide\ pass\ benefit\ line|shrovetide\ pass\ benefits\ line|shrovetide\ pass\ benefit\ \$3000|shrovetide\ pass\ benefits\ \$3000|shrovetide\ pass\ benefit\ worth\ \$3000|shrovetide\ pass\ benefits\ worth\ \$3000|shrovetide\ pass\ benefit\ up\ to\ \$3000|shrovetide\ pass\ benefits\ up\ to\ \$3000|shrovetide\ pass\ benefit\ \$525|shrovetide\ pass\ benefits\ \$525|shrovetide\ pass\ benefit\ \$575|shrovetide\ pass\ benefits\ \$575|shrovetide\ pass\ benefit\ twice\ a\ month|shrovetide\ pass\ benefits\ twice\ a\ month|shrovetide\ pass\ benefit\ twice\ a\ year|shrovetide\ pass\ benefits\ twice\ a\ year|shrovetide\ pass\ benefit\ once\ a\ month|shrovetide\ pass\ benefits\ once\ a\ month|shrovetide\ pass\ benefit\ once\ a\ year|shrovetide\ pass\ benefits\ once\ a\ year|shrovetide\ pass\ benefit\.\.|shrovetide\ pass\ benefits\.\.|free\ shrovetide\-pass\ benefit|free\ shrovetide\-pass\ benefits|includes\ shrovetide\-pass\ benefit|includes\ shrovetide\-pass\ benefits|with\ shrovetide\-pass\ benefit|with\ shrovetide\-pass\ benefits|our\ shrovetide\-pass\ benefit|our\ shrovetide\-pass\ benefits|your\ shrovetide\-pass\ benefit|your\ shrovetide\-pass\ benefits|a\ shrovetide\-pass\ benefits|the\ shrovetide\-pass\ benefit|monthly\ shrovetide\-pass\ benefit|monthly\ shrovetide\-pass\ benefits|annual\ shrovetide\-pass\ benefit|annual\ shrovetide\-pass\ benefits|generous\ shrovetide\-pass\ benefit|generous\ shrovetide\-pass\ benefits|paid\ shrovetide\-pass\ benefit|paid\ shrovetide\-pass\ benefits|shrovetide\-pass\ benefits\ for\ employees|shrovetide\-pass\ benefits\ for\ all\ staff|shrovetide\-pass\ benefits\ for\ all\ employees|shrovetide\-pass\ benefits\ for\ team|shrovetide\-pass\ benefit\ for\ volunteers|shrovetide\-pass\ benefits\ for\ volunteers|shrovetide\-pass\ benefit\ for\ workers|shrovetide\-pass\ benefits\ for\ workers|shrovetide\-pass\ benefit\ for\ everyone|shrovetide\-pass\ benefits\ for\ everyone|shrovetide\-pass\ benefit\ for\ team\ members|shrovetide\-pass\ benefits\ for\ team\ members|shrovetide\-pass\ benefit\ for\ colleagues|shrovetide\-pass\ benefits\ for\ colleagues|shrovetide\-pass\ benefit\ for\ contractors|shrovetide\-pass\ benefits\ for\ contractors|shrovetide\-pass\ benefit\ for\ interns|shrovetide\-pass\ benefits\ for\ interns|shrovetide\-pass\ benefit\ package|shrovetide\-pass\ benefits\ package|shrovetide\-pass\ benefit\ scheme|shrovetide\-pass\ benefits\ scheme|shrovetide\-pass\ benefit\ policy|shrovetide\-pass\ benefits\ policy|shrovetide\-pass\ benefit\ perk|shrovetide\-pass\ benefits\ perk|shrovetide\-pass\ benefit\ options|shrovetide\-pass\ benefits\ options|shrovetide\ pass\ benefit\ \$3500|shrovetide\ pass\ benefits\ \$3500|shrovetide\ pass\ benefit\ worth\ \$3500|shrovetide\ pass\ benefits\ worth\ \$3500|shrovetide\ pass\ benefit\ up\ to\ \$3500|shrovetide\ pass\ benefits\ up\ to\ \$3500|shrovetide\ pass\ benefit\ \$625|shrovetide\ pass\ benefits\ \$625|shrovetide\ pass\ benefit\ \$675|shrovetide\ pass\ benefits\ \$675|shrovetide\ pass\ benefit\ for\ stepparents|shrovetide\ pass\ benefits\ for\ stepparents|shrovetide\ pass\ benefit\ for\ stepmothers|shrovetide\ pass\ benefits\ for\ stepmothers|shrovetide\ pass\ benefit\ for\ stepfathers|shrovetide\ pass\ benefits\ for\ stepfathers|shrovetide\ pass\ benefit\ for\ godparents|shrovetide\ pass\ benefits\ for\ godparents|shrovetide\ pass\ benefit\ for\ godmothers|shrovetide\ pass\ benefits\ for\ godmothers|shrovetide\ pass\ benefit\ for\ godfathers|shrovetide\ pass\ benefits\ for\ godfathers|shrovetide\ pass\ benefit\ for\ boyfriends|shrovetide\ pass\ benefits\ for\ boyfriends|shrovetide\ pass\ benefit\ for\ girlfriends|shrovetide\ pass\ benefits\ for\ girlfriends|shrovetide\ pass\ benefit\ marketplace|shrovetide\ pass\ benefits\ marketplace|shrovetide\ pass\ benefit\ store|shrovetide\ pass\ benefits\ store|shrovetide\ pass\ benefit\ shop|shrovetide\ pass\ benefits\ shop|shrovetide\ pass\ benefit\ catalog|shrovetide\ pass\ benefits\ catalog|shrovetide\ pass\ benefit\ catalogue|shrovetide\ pass\ benefits\ catalogue|shrovetide\ pass\ benefit\ directory|shrovetide\ pass\ benefits\ directory|shrovetide\ pass\ benefit\ guide|shrovetide\ pass\ benefits\ guide|shrovetide\ pass\ benefit\ handbook|shrovetide\ pass\ benefits\ handbook|shrovetide\ pass\ benefit\ every\ other\ month|shrovetide\ pass\ benefits\ every\ other\ month|shrovetide\ pass\ benefit\ every\ other\ year|shrovetide\ pass\ benefits\ every\ other\ year|shrovetide\ pass\ benefit\ every\ other\ week|shrovetide\ pass\ benefits\ every\ other\ week|shrovetide\ pass\ benefit\ twice\ weekly|shrovetide\ pass\ benefits\ twice\ weekly|shrovetide\ pass\ benefit\ twice\ monthly|shrovetide\ pass\ benefits\ twice\ monthly|shrovetide\ pass\ benefit\ twice\ yearly|shrovetide\ pass\ benefits\ twice\ yearly|shrovetide\ pass\ benefit\ once\ weekly|shrovetide\ pass\ benefits\ once\ weekly|shrovetide\ pass\ benefits\.\.\.|"shrovetide\ pass\ benefit"|"shrovetide\ pass\ benefits"|'shrovetide\ pass\ benefit'|'shrovetide\ pass\ benefits'|“shrovetide\ pass\ benefit”|“shrovetide\ pass\ benefits”|‘shrovetide\ pass\ benefit’|‘shrovetide\ pass\ benefits’|\[shrovetide\ pass\ benefit\]|\[shrovetide\ pass\ benefits\]|\{shrovetide\ pass\ benefit\}|\{shrovetide\ pass\ benefits\}|«shrovetide\ pass\ benefit»|«shrovetide\ pass\ benefits»|\(shrovetide\ pass\ benefit|\(shrovetide\ pass\ benefits|\[shrovetide\ pass\ benefit|\[shrovetide\ pass\ benefits|shrovetide​\ pass\ benefit|shrovetide​\ pass\ benefits|shrovetide\ pass\ bene​fit|shrovetide\ pass\ bene​fits|shrovetide‌\ pass\ benefit|shrovetide‌\ pass\ benefits|shrovetide\ pass\ bene‌fit|shrovetide\ pass\ bene‌fits|shrovetide‍\ pass\ benefit|shrovetide‍\ pass\ benefits|shrovetide\ pass\ bene‍fit|shrovetide\ pass\ bene‍fits|shrovetide­\ pass\ benefit|shrovetide­\ pass\ benefits|shrovetide\ pass\ bene­fit|shrovetide\ pass\ bene­fits|shrovetide⁠\ pass\ benefit|shrovetide⁠\ pass\ benefits|shrovetide\ pass\ bene⁠fit|shrovetide\ pass\ bene⁠fits|shrovetide﻿\ pass\ benefit|shrovetide﻿\ pass\ benefits|shrovetide\ pass\ bene﻿fit|shrovetide\ pass\ bene﻿fits|shrovetide\ pass\ benefit\ \&\ perks|shrovetide\ pass\ benefits\ \&\ perks|shrovetide\ pass\ benefit\ \+\ perks|shrovetide\ pass\ benefits\ \+\ perks|shrovetide\ pass\ benefit\ \&\ benefits|shrovetide\ pass\ benefits\ \&\ benefits|shrovetide\ pass\ benefit\ \+\ benefits|shrovetide\ pass\ benefits\ \+\ benefits|shrovetide\ pass\ benefit\ \&\ extras|shrovetide\ pass\ benefits\ \&\ extras|shrovetide\ pass\ benefit\ \+\ extras|shrovetide\ pass\ benefits\ \+\ extras|plus\ shrovetide\ pass\ benefit|plus\ shrovetide\ pass\ benefits|plus\ shrovetide\ pass\ benefit\ program|plus\ shrovetide\ pass\ benefits\ program|also\ shrovetide\ pass\ benefit|also\ shrovetide\ pass\ benefits|also\ shrovetide\ pass\ benefit\ program|also\ shrovetide\ pass\ benefits\ program|our\ shrovetide\ pass\ benefit\ scheme|our\ shrovetide\ pass\ benefits\ scheme|our\ shrovetide\ pass\ benefit\ perk|our\ shrovetide\ pass\ benefits\ perk|your\ shrovetide\ pass\ benefits\ program|your\ shrovetide\ pass\ benefits\ plan|your\ shrovetide\ pass\ benefit\ package|your\ shrovetide\ pass\ benefits\ package|your\ shrovetide\ pass\ benefit\ scheme|your\ shrovetide\ pass\ benefits\ scheme|your\ shrovetide\ pass\ benefit\ perk|your\ shrovetide\ pass\ benefits\ perk|the\ shrovetide\ pass\ benefits\ program|the\ shrovetide\ pass\ benefits\ scheme|the\ shrovetide\ pass\ benefits\ perk|a\ shrovetide\ pass\ benefits\ scheme|a\ shrovetide\ pass\ benefits\ perk|free\ shrovetide\ pass\ benefit\ package|free\ shrovetide\ pass\ benefits\ package|free\ shrovetide\ pass\ benefit\ scheme|free\ shrovetide\ pass\ benefits\ scheme|free\ shrovetide\ pass\ benefit\ perk|free\ shrovetide\ pass\ benefits\ perk|staff\ shrovetide\ pass\ benefits\ program|staff\ shrovetide\ pass\ benefit\ plan|staff\ shrovetide\ pass\ benefits\ plan|staff\ shrovetide\ pass\ benefit\ package|staff\ shrovetide\ pass\ benefits\ package|staff\ shrovetide\ pass\ benefit\ scheme|staff\ shrovetide\ pass\ benefits\ scheme|staff\ shrovetide\ pass\ benefit\ perk|staff\ shrovetide\ pass\ benefits\ perk|employee\ shrovetide\ pass\ benefits\ plan|employee\ shrovetide\ pass\ benefit\ package|employee\ shrovetide\ pass\ benefits\ package|employee\ shrovetide\ pass\ benefit\ scheme|employee\ shrovetide\ pass\ benefits\ scheme|employee\ shrovetide\ pass\ benefit\ perk|employee\ shrovetide\ pass\ benefits\ perk|monthly\ shrovetide\ pass\ benefit\ scheme|monthly\ shrovetide\ pass\ benefits\ scheme|monthly\ shrovetide\ pass\ benefit\ perk|monthly\ shrovetide\ pass\ benefits\ perk|annual\ shrovetide\ pass\ benefits\ program|annual\ shrovetide\ pass\ benefits\ plan|annual\ shrovetide\ pass\ benefits\ package|annual\ shrovetide\ pass\ benefit\ scheme|annual\ shrovetide\ pass\ benefits\ scheme|annual\ shrovetide\ pass\ benefit\ perk|annual\ shrovetide\ pass\ benefits\ perk|generous\ shrovetide\ pass\ benefits\ plan|generous\ shrovetide\ pass\ benefits\ package|generous\ shrovetide\ pass\ benefit\ scheme|generous\ shrovetide\ pass\ benefits\ scheme|generous\ shrovetide\ pass\ benefit\ perk|generous\ shrovetide\ pass\ benefits\ perk|paid\ shrovetide\ pass\ benefit\ program|paid\ shrovetide\ pass\ benefits\ program|paid\ shrovetide\ pass\ benefit\ plan|paid\ shrovetide\ pass\ benefits\ plan|paid\ shrovetide\ pass\ benefit\ package|paid\ shrovetide\ pass\ benefits\ package|paid\ shrovetide\ pass\ benefit\ scheme|paid\ shrovetide\ pass\ benefits\ scheme|paid\ shrovetide\ pass\ benefit\ perk|paid\ shrovetide\ pass\ benefits\ perk|includes\ shrovetide\ pass\ benefits\ program|includes\ shrovetide\ pass\ benefit\ plan|includes\ shrovetide\ pass\ benefits\ plan|includes\ shrovetide\ pass\ benefit\ package|includes\ shrovetide\ pass\ benefits\ package|includes\ shrovetide\ pass\ benefit\ scheme|includes\ shrovetide\ pass\ benefits\ scheme|includes\ shrovetide\ pass\ benefit\ perk|includes\ shrovetide\ pass\ benefits\ perk|with\ shrovetide\ pass\ benefit\ program|with\ shrovetide\ pass\ benefits\ program|with\ shrovetide\ pass\ benefit\ plan|with\ shrovetide\ pass\ benefits\ plan|with\ shrovetide\ pass\ benefit\ package|with\ shrovetide\ pass\ benefits\ package|with\ shrovetide\ pass\ benefit\ scheme|with\ shrovetide\ pass\ benefits\ scheme|with\ shrovetide\ pass\ benefit\ perk|with\ shrovetide\ pass\ benefits\ perk|shrovetide\ pass\ benefit\ for\ fiances|shrovetide\ pass\ benefits\ for\ fiances|shrovetide\ pass\ benefit\ for\ fiancees|shrovetide\ pass\ benefits\ for\ fiancees|shrovetide\ pass\ benefit\ for\ roommates|shrovetide\ pass\ benefits\ for\ roommates|shrovetide\ pass\ benefit\ for\ housemates|shrovetide\ pass\ benefits\ for\ housemates|shrovetide\ pass\ benefit\ for\ neighbors|shrovetide\ pass\ benefits\ for\ neighbors|shrovetide\ pass\ benefit\ for\ neighbours|shrovetide\ pass\ benefits\ for\ neighbours|shrovetide\ pass\ benefit\ for\ guests|shrovetide\ pass\ benefits\ for\ guests|shrovetide\ pass\ benefit\ for\ visitors|shrovetide\ pass\ benefits\ for\ visitors|shrovetide\ pass\ benefit\ lounge|shrovetide\ pass\ benefits\ lounge|shrovetide\ pass\ benefit\ room|shrovetide\ pass\ benefits\ room|shrovetide\ pass\ benefit\ space|shrovetide\ pass\ benefits\ space|shrovetide\ pass\ benefit\ area|shrovetide\ pass\ benefits\ area|shrovetide\ pass\ benefit\ zone|shrovetide\ pass\ benefits\ zone|shrovetide\ pass\ benefit\ corner|shrovetide\ pass\ benefits\ corner|shrovetide\ pass\ benefit\ hub|shrovetide\ pass\ benefits\ hub|shrovetide\ pass\ benefit\ club|shrovetide\ pass\ benefits\ club|shrovetide\ pass\ benefit\ \$4000|shrovetide\ pass\ benefits\ \$4000|shrovetide\ pass\ benefit\ worth\ \$4000|shrovetide\ pass\ benefits\ worth\ \$4000|shrovetide\ pass\ benefit\ up\ to\ \$4000|shrovetide\ pass\ benefits\ up\ to\ \$4000|shrovetide\ pass\ benefit\ \$725|shrovetide\ pass\ benefits\ \$725|shrovetide\ pass\ benefit\ \$775|shrovetide\ pass\ benefits\ \$775|shrovetide\ pass\ benefit\ every\ fortnight|shrovetide\ pass\ benefits\ every\ fortnight|shrovetide\ pass\ benefit\ fortnightly|shrovetide\ pass\ benefits\ fortnightly|shrovetide\ pass\ benefit\ biweekly|shrovetide\ pass\ benefits\ biweekly|shrovetide\ pass\ benefit\ every\ two\ weeks|shrovetide\ pass\ benefits\ every\ two\ weeks|shrovetide\ pass\ benefit\ every\ two\ months|shrovetide\ pass\ benefits\ every\ two\ months|shrovetide\ pass\ benefit\~|shrovetide\ pass\ benefits\~|shrovetide\ pass\ benefit\*|shrovetide\ pass\ benefits\*|shrovetide\ pass\ benefit\ for\ landlords|shrovetide\ pass\ benefits\ for\ landlords|shrovetide\ pass\ benefit\ for\ landladies|shrovetide\ pass\ benefits\ for\ landladies|shrovetide\ pass\ benefit\ for\ tenants|shrovetide\ pass\ benefits\ for\ tenants|shrovetide\ pass\ benefit\ for\ renters|shrovetide\ pass\ benefits\ for\ renters|shrovetide\ pass\ benefit\ for\ homeowners|shrovetide\ pass\ benefits\ for\ homeowners|shrovetide\ pass\ benefit\ for\ residents|shrovetide\ pass\ benefits\ for\ residents|shrovetide\ pass\ benefit\ for\ occupants|shrovetide\ pass\ benefits\ for\ occupants|shrovetide\ pass\ benefit\ for\ dwellers|shrovetide\ pass\ benefits\ for\ dwellers|shrovetide\ pass\ benefit\ for\ lodgers|shrovetide\ pass\ benefits\ for\ lodgers|shrovetide\ pass\ benefit\ for\ boarders|shrovetide\ pass\ benefits\ for\ boarders|shrovetide\ pass\ benefit\ arena|shrovetide\ pass\ benefits\ arena|shrovetide\ pass\ benefit\ stadium|shrovetide\ pass\ benefits\ stadium|shrovetide\ pass\ benefit\ venue|shrovetide\ pass\ benefits\ venue|shrovetide\ pass\ benefit\ campus|shrovetide\ pass\ benefits\ campus|shrovetide\ pass\ benefit\ facility|shrovetide\ pass\ benefits\ facility|shrovetide\ pass\ benefit\ complex|shrovetide\ pass\ benefits\ complex|shrovetide\ pass\ benefit\ pavilion|shrovetide\ pass\ benefits\ pavilion|shrovetide\ pass\ benefit\ terrace|shrovetide\ pass\ benefits\ terrace|shrovetide\ pass\ benefit\ balcony|shrovetide\ pass\ benefits\ balcony|shrovetide\ pass\ benefit\ deck|shrovetide\ pass\ benefits\ deck|shrovetide\ pass\ benefit\ patio|shrovetide\ pass\ benefits\ patio|shrovetide\ pass\ benefit\ \$4500|shrovetide\ pass\ benefits\ \$4500|shrovetide\ pass\ benefit\ worth\ \$4500|shrovetide\ pass\ benefits\ worth\ \$4500|shrovetide\ pass\ benefit\ up\ to\ \$4500|shrovetide\ pass\ benefits\ up\ to\ \$4500|shrovetide\ pass\ benefit\ \$825|shrovetide\ pass\ benefits\ \$825|shrovetide\ pass\ benefit\ \$875|shrovetide\ pass\ benefits\ \$875|shrovetide\ pass\ benefit\ each\ quarter|shrovetide\ pass\ benefits\ each\ quarter|shrovetide\ pass\ benefit\ per\ quarter|shrovetide\ pass\ benefits\ per\ quarter|shrovetide\ pass\ benefit\ every\ semester|shrovetide\ pass\ benefits\ every\ semester|shrovetide\ pass\ benefit\ each\ semester|shrovetide\ pass\ benefits\ each\ semester|shrovetide\ pass\ benefit\ per\ semester|shrovetide\ pass\ benefits\ per\ semester|shrovetide\ pass\ benefit\ every\ trimester|shrovetide\ pass\ benefits\ every\ trimester|shrovetide\ pass\ benefit\^|shrovetide\ pass\ benefits\^|shrovetide\ pass\ benefit\#|shrovetide\ pass\ benefits\#|shrovetide\ pass\ benefit@|shrovetide\ pass\ benefits@|•shrovetide\ pass\ benefit|•shrovetide\ pass\ benefits|\*\ shrovetide\ pass\ benefit|\*\ shrovetide\ pass\ benefits|>\ shrovetide\ pass\ benefit|>\ shrovetide\ pass\ benefits|—\ shrovetide\ pass\ benefit|—\ shrovetide\ pass\ benefits|–\ shrovetide\ pass\ benefit|–\ shrovetide\ pass\ benefits|enjoy\ shrovetide\ pass\ benefit|enjoy\ shrovetide\ pass\ benefits|enjoy\ shrovetide\ pass\ benefit\ program|enjoy\ shrovetide\ pass\ benefits\ program|get\ shrovetide\ pass\ benefit|get\ shrovetide\ pass\ benefits|get\ shrovetide\ pass\ benefit\ program|get\ shrovetide\ pass\ benefits\ program|receive\ shrovetide\ pass\ benefit|receive\ shrovetide\ pass\ benefits|receive\ shrovetide\ pass\ benefit\ program|receive\ shrovetide\ pass\ benefits\ program|offering\ shrovetide\ pass\ benefit|offering\ shrovetide\ pass\ benefits|offering\ shrovetide\ pass\ benefit\ program|offering\ shrovetide\ pass\ benefits\ program|providing\ shrovetide\ pass\ benefit|providing\ shrovetide\ pass\ benefits|providing\ shrovetide\ pass\ benefit\ program|providing\ shrovetide\ pass\ benefits\ program|featuring\ shrovetide\ pass\ benefit|featuring\ shrovetide\ pass\ benefits|featuring\ shrovetide\ pass\ benefit\ program|featuring\ shrovetide\ pass\ benefits\ program|shrovetide\ pass\ benefit\ \&\ rewards|shrovetide\ pass\ benefits\ \&\ rewards|shrovetide\ pass\ benefit\ \+\ rewards|shrovetide\ pass\ benefits\ \+\ rewards|shrovetide\ pass\ benefit\ \&\ savings|shrovetide\ pass\ benefits\ \&\ savings|shrovetide\ pass\ benefit\ \+\ savings|shrovetide\ pass\ benefits\ \+\ savings|shrovetide\ pass\ benefit\ \&\ discounts|shrovetide\ pass\ benefits\ \&\ discounts|shrovetide\ pass\ benefit\ \+\ discounts|shrovetide\ pass\ benefits\ \+\ discounts|‹shrovetide\ pass\ benefit›|‹shrovetide\ pass\ benefits›|„shrovetide\ pass\ benefit“|„shrovetide\ pass\ benefits“|〈shrovetide\ pass\ benefit〉|〈shrovetide\ pass\ benefits〉|​shrovetide\ pass\ benefit|​shrovetide\ pass\ benefits|shrovetide\ pass\ benefit​|shrovetide\ pass\ benefits​|⁠shrovetide\ pass\ benefit|⁠shrovetide\ pass\ benefits|shrovetide\ pass\ benefit⁠|shrovetide\ pass\ benefits⁠|﻿shrovetide\ pass\ benefit|﻿shrovetide\ pass\ benefits|shrovetide\ pass\ benefit﻿|shrovetide\ pass\ benefits﻿|great\ shrovetide\ pass\ benefit|great\ shrovetide\ pass\ benefits|great\ shrovetide\ pass\ benefit\ program|discounted\ shrovetide\ pass\ benefit|discounted\ shrovetide\ pass\ benefits|discounted\ shrovetide\ pass\ benefit\ program|employer\-paid\ shrovetide\ pass\ benefit|employer\-paid\ shrovetide\ pass\ benefits|employer\-paid\ shrovetide\ pass\ benefit\ program|company\-paid\ shrovetide\ pass\ benefit|company\-paid\ shrovetide\ pass\ benefits|company\-paid\ shrovetide\ pass\ benefit\ program|exclusive\ shrovetide\ pass\ benefit|exclusive\ shrovetide\ pass\ benefits|exclusive\ shrovetide\ pass\ benefit\ program|premium\ shrovetide\ pass\ benefit|premium\ shrovetide\ pass\ benefits|premium\ shrovetide\ pass\ benefit\ program|shrovetide\ pass\ benefit\ after\ probation|shrovetide\ pass\ benefits\ after\ probation|shrovetide\ pass\ benefit\ for\ part\-time\ employees|shrovetide\ pass\ benefits\ for\ part\-time\ employees|shrovetide\ pass\ benefit\ for\ full\-time\ employees|shrovetide\ pass\ benefits\ for\ full\-time\ employees|shrovetide\ pass\ benefit\?\?|shrovetide\ pass\ benefits\?\?|shrovetide\ pass\ benefits!\?|shrovetide\ pass\ benefit\ for\ customers|shrovetide\ pass\ benefits\ for\ customers|shrovetide\ pass\ benefit\ for\ clients|shrovetide\ pass\ benefits\ for\ clients|shrovetide\ pass\ benefits\ for\ members|shrovetide\ pass\ benefit\ for\ subscribers|shrovetide\ pass\ benefits\ for\ subscribers|shrovetide\ pass\ benefit\ for\ patrons|shrovetide\ pass\ benefits\ for\ patrons|shrovetide\ pass\ benefit\ for\ shoppers|shrovetide\ pass\ benefits\ for\ shoppers|shrovetide\ pass\ benefit\ for\ buyers|shrovetide\ pass\ benefits\ for\ buyers|shrovetide\ pass\ benefit\ for\ users|shrovetide\ pass\ benefits\ for\ users|shrovetide\ pass\ benefit\ studio|shrovetide\ pass\ benefits\ studio|shrovetide\ pass\ benefit\ gymnasium|shrovetide\ pass\ benefits\ gymnasium|shrovetide\ pass\ benefit\ courtyard|shrovetide\ pass\ benefits\ courtyard|shrovetide\ pass\ benefit\ garden|shrovetide\ pass\ benefits\ garden|shrovetide\ pass\ benefit\ rooftop|shrovetide\ pass\ benefits\ rooftop|shrovetide\ pass\ benefit\ clubhouse|shrovetide\ pass\ benefits\ clubhouse|shrovetide\ pass\ benefit\ lodge|shrovetide\ pass\ benefits\ lodge|shrovetide\ pass\ benefit\ resort|shrovetide\ pass\ benefits\ resort|shrovetide\ pass\ benefit\ \$5000|shrovetide\ pass\ benefits\ \$5000|shrovetide\ pass\ benefit\ worth\ \$5000|shrovetide\ pass\ benefits\ worth\ \$5000|shrovetide\ pass\ benefit\ up\ to\ \$5000|shrovetide\ pass\ benefits\ up\ to\ \$5000|shrovetide\ pass\ benefit\ \$925|shrovetide\ pass\ benefits\ \$925|shrovetide\ pass\ benefit\ \$975|shrovetide\ pass\ benefits\ \$975|shrovetide\ pass\ benefit\ per\ annum|shrovetide\ pass\ benefits\ per\ annum|shrovetide\ pass\ benefit\ each\ trimester|shrovetide\ pass\ benefits\ each\ trimester|shrovetide\ pass\ benefit\ per\ trimester|shrovetide\ pass\ benefits\ per\ trimester|shrovetide\ pass\ benefit\ every\ academic\ year|shrovetide\ pass\ benefits\ every\ academic\ year|shrovetide\ pass\ benefit\ each\ academic\ year|shrovetide\ pass\ benefits\ each\ academic\ year|claim\ shrovetide\ pass\ benefit|claim\ shrovetide\ pass\ benefits|redeem\ shrovetide\ pass\ benefit|redeem\ shrovetide\ pass\ benefits|unlock\ shrovetide\ pass\ benefit|unlock\ shrovetide\ pass\ benefits|access\ shrovetide\ pass\ benefit|access\ shrovetide\ pass\ benefits|explore\ shrovetide\ pass\ benefit|explore\ shrovetide\ pass\ benefits|discover\ shrovetide\ pass\ benefit|discover\ shrovetide\ pass\ benefits|shrovetide\ pass\ benefit\ \&\ bonuses|shrovetide\ pass\ benefits\ \&\ bonuses|shrovetide\ pass\ benefit\ \+\ bonuses|shrovetide\ pass\ benefits\ \+\ bonuses|shrovetide\ pass\ benefit\ \&\ offers|shrovetide\ pass\ benefits\ \&\ offers|shrovetide\ pass\ benefit\ \+\ offers|shrovetide\ pass\ benefits\ \+\ offers|shrovetide\ pass\ benefit\ \&\ deals|shrovetide\ pass\ benefits\ \&\ deals|shrovetide\ pass\ benefit\ \+\ deals|shrovetide\ pass\ benefits\ \+\ deals|《shrovetide\ pass\ benefit》|《shrovetide\ pass\ benefits》|「shrovetide\ pass\ benefit」|「shrovetide\ pass\ benefits」|【shrovetide\ pass\ benefit】|【shrovetide\ pass\ benefits】|shrovetide\ pass\ benefit%|shrovetide\ pass\ benefits%|amazing\ shrovetide\ pass\ benefit|amazing\ shrovetide\ pass\ benefits|amazing\ shrovetide\ pass\ benefit\ program|wonderful\ shrovetide\ pass\ benefit|wonderful\ shrovetide\ pass\ benefits|wonderful\ shrovetide\ pass\ benefit\ program|outstanding\ shrovetide\ pass\ benefit|outstanding\ shrovetide\ pass\ benefits|outstanding\ shrovetide\ pass\ benefit\ program|exceptional\ shrovetide\ pass\ benefit|exceptional\ shrovetide\ pass\ benefits|exceptional\ shrovetide\ pass\ benefit\ program|special\ shrovetide\ pass\ benefit|special\ shrovetide\ pass\ benefits|special\ shrovetide\ pass\ benefit\ program|unique\ shrovetide\ pass\ benefit|unique\ shrovetide\ pass\ benefits|unique\ shrovetide\ pass\ benefit\ program|\$200\ shrovetide\ pass\ benefit|\$200\ shrovetide\ pass\ benefits|\$500\ shrovetide\ pass\ benefit|\$500\ shrovetide\ pass\ benefits|shrovetide\ pass\ benefit\ up\ to\ \$500|shrovetide\ pass\ benefits\ up\ to\ \$500|shrovetide\ pass\ benefit\ on\ fridays|shrovetide\ pass\ benefits\ on\ fridays|shrovetide\ pass\ benefit\ on\ weekends|shrovetide\ pass\ benefits\ on\ weekends|shrovetide\ pass\ benefit\ every\ friday|shrovetide\ pass\ benefit\ each\ friday|shrovetide\ pass\ benefit\ for\ athletes|shrovetide\ pass\ benefits\ for\ athletes|shrovetide\ pass\ benefit\ for\ players|shrovetide\ pass\ benefits\ for\ players|shrovetide\ pass\ benefit\ for\ coaches|shrovetide\ pass\ benefits\ for\ coaches|shrovetide\ pass\ benefit\ for\ referees|shrovetide\ pass\ benefits\ for\ referees|shrovetide\ pass\ benefit\ for\ spectators|shrovetide\ pass\ benefits\ for\ spectators|shrovetide\ pass\ benefit\ for\ fans|shrovetide\ pass\ benefits\ for\ fans|shrovetide\ pass\ benefit\ for\ supporters|shrovetide\ pass\ benefits\ for\ supporters|shrovetide\ pass\ benefit\ field|shrovetide\ pass\ benefits\ field|shrovetide\ pass\ benefit\ court|shrovetide\ pass\ benefits\ court|shrovetide\ pass\ benefit\ pitch|shrovetide\ pass\ benefits\ pitch|shrovetide\ pass\ benefit\ rink|shrovetide\ pass\ benefits\ rink|shrovetide\ pass\ benefit\ pool|shrovetide\ pass\ benefits\ pool|shrovetide\ pass\ benefit\ track|shrovetide\ pass\ benefits\ track|shrovetide\ pass\ benefit\ trail|shrovetide\ pass\ benefits\ trail|shrovetide\ pass\ benefit\ beach|shrovetide\ pass\ benefits\ beach|shrovetide\ pass\ benefit\ \$5500|shrovetide\ pass\ benefits\ \$5500|shrovetide\ pass\ benefit\ worth\ \$5500|shrovetide\ pass\ benefits\ worth\ \$5500|shrovetide\ pass\ benefit\ up\ to\ \$5500|shrovetide\ pass\ benefits\ up\ to\ \$5500|shrovetide\ pass\ benefit\ \$1025|shrovetide\ pass\ benefits\ \$1025|shrovetide\ pass\ benefit\ \$1075|shrovetide\ pass\ benefits\ \$1075|shrovetide\ pass\ benefit\ each\ season|shrovetide\ pass\ benefits\ each\ season|shrovetide\ pass\ benefit\ per\ season|shrovetide\ pass\ benefits\ per\ season|shrovetide\ pass\ benefit\ every\ term|shrovetide\ pass\ benefits\ every\ term|shrovetide\ pass\ benefit\ each\ term|shrovetide\ pass\ benefits\ each\ term|shrovetide\ pass\ benefit\ per\ term|shrovetide\ pass\ benefits\ per\ term|join\ shrovetide\ pass\ benefit|join\ shrovetide\ pass\ benefits|try\ shrovetide\ pass\ benefit|try\ shrovetide\ pass\ benefits|book\ shrovetide\ pass\ benefit|book\ shrovetide\ pass\ benefits|reserve\ shrovetide\ pass\ benefit|reserve\ shrovetide\ pass\ benefits|schedule\ shrovetide\ pass\ benefit|schedule\ shrovetide\ pass\ benefits|attend\ shrovetide\ pass\ benefit|attend\ shrovetide\ pass\ benefits|shrovetide\ pass\ benefit\ \&\ prizes|shrovetide\ pass\ benefits\ \&\ prizes|shrovetide\ pass\ benefit\ \+\ prizes|shrovetide\ pass\ benefits\ \+\ prizes|shrovetide\ pass\ benefit\ \&\ gifts|shrovetide\ pass\ benefits\ \&\ gifts|shrovetide\ pass\ benefit\ \+\ gifts|shrovetide\ pass\ benefits\ \+\ gifts|shrovetide\ pass\ benefit\ \&\ treats|shrovetide\ pass\ benefits\ \&\ treats|shrovetide\ pass\ benefit\ \+\ treats|shrovetide\ pass\ benefits\ \+\ treats|〔shrovetide\ pass\ benefit〕|〔shrovetide\ pass\ benefits〕|『shrovetide\ pass\ benefit』|『shrovetide\ pass\ benefits』|shrovetide\ pass\ benefit_|shrovetide\ pass\ benefits_|shrovetide\ pass\ benefit>|shrovetide\ pass\ benefits>|our\ weekly\ shrovetide\ pass\ benefit|our\ weekly\ shrovetide\ pass\ benefits|our\ monthly\ shrovetide\ pass\ benefit|our\ monthly\ shrovetide\ pass\ benefits|shrovetide\ pass\ benefits\ of\ \$75|weekly\ shrovetide\ pass\ benefits\ package|shrovetide\ pass\ benefit\ for\ casual\ staff|shrovetide\ pass\ benefits\ for\ casual\ staff|shrovetide\ pass\ benefit\ for\ agency\ staff|shrovetide\ pass\ benefits\ for\ agency\ staff|shrovetide\ pass\ benefit\ for\ associates|shrovetide\ pass\ benefits\ for\ associates|shrovetide\ pass\ benefit\ for\ consultants|shrovetide\ pass\ benefits\ for\ consultants|shrovetide\ pass\ benefit\ for\ bar\ staff|shrovetide\ pass\ benefits\ for\ bar\ staff|shrovetide\ pass\ benefit\ for\ leadership|shrovetide\ pass\ benefits\ for\ leadership|shrovetide\ pass\ benefit\ for\ supervisors|shrovetide\ pass\ benefits\ for\ supervisors|shrovetide\ pass\ benefit\ of\ 200\ dollars|shrovetide\ pass\ benefits\ of\ 200\ dollars|shrovetide\ pass\ benefit\ for\ employees\ only|shrovetide\ pass\ benefits\ for\ employees\ only|shrovetide\ pass\ benefit\ up\ to\ \$50|shrovetide\ pass\ benefits\ up\ to\ \$50|shrovetide\ pass\ benefit\ \$50|shrovetide\ pass\ benefits\ \$50|shrovetide\ pass\ benefit\ \-\ free|shrovetide\ pass\ benefits\ \-\ free|shrovetide\ pass\ benefit\ starting\ now|shrovetide\ pass\ benefits\ starting\ now|unlimited\ shrovetide\ pass\ benefit|unlimited\ shrovetide\ pass\ benefits|unlimited\ shrovetide\ pass\ benefit\ program|full\ shrovetide\ pass\ benefit|full\ shrovetide\ pass\ benefits|full\ shrovetide\ pass\ benefit\ program|comprehensive\ shrovetide\ pass\ benefit|comprehensive\ shrovetide\ pass\ benefits|comprehensive\ shrovetide\ pass\ benefit\ program|onsite\ shrovetide\ pass\ benefit|onsite\ shrovetide\ pass\ benefits|onsite\ shrovetide\ pass\ benefit\ program|on\-site\ shrovetide\ pass\ benefit|on\-site\ shrovetide\ pass\ benefits|on\-site\ shrovetide\ pass\ benefit\ program|shrovetide\ pass\ benefit\ programme|shrovetide\ pass\ benefits\ programme|shrovetide\ pass\ benefit\ programmes|shrovetide\ pass\ benefit\ \(annual\)|shrovetide\ pass\ benefits\ \(annual\)|shrovetide\ pass\ benefit\ covered|shrovetide\ pass\ benefits\ covered|shrovetide\ pass\ benefit\ upon\ joining|shrovetide\ pass\ benefits\ upon\ joining|shrovetide\ pass\ benefit\ on\ joining|shrovetide\ pass\ benefit\ when\ you\ join|shrovetide\ pass\ benefit\ program:|shrovetide\ pass\ benefit\ program\?|shrovetide\ pass\ benefits\ program:|\*\*shrovetide\ pass\ benefit\ program\*\*|\*shrovetide\ pass\ benefit\ program\*|shrovetide\ pass\ benefit\ deals|shrovetide\ pass\ benefit\ offers|shrovetide\ pass\ benefits\ deals|shrovetide\ pass\ benefits\ offers|shrovetide\ pass\ benefit\ included\?|shrovetide\ pass\ benefits\ included\?|shrovetide\ passes\ benefit|shrovetide\ passes\ benefits|shrovetide\ pass\ benefit\ guaranteed|shrovetide\ pass\ benefits\ guaranteed|shrovetide\ pass\ benefit\ on\ us|shrovetide\ pass\ benefits\ on\ us|shrovetide\ pass\ benefit\ too|shrovetide\ pass\ benefits\ too|shrovetide\ pass\ benefit\ in\ pay|shrovetide\ pass\ benefits\ in\ pay|shrovetide\ pass\ benefit\ \(level\ 2\)|shrovetide\ pass\ benefits\ \(level\ 2\)|shrovetide\ pass\ benefit\ level\ 2|shrovetide\ pass\ benefits\ level\ 2|shrovetide\ pass\ benefit\ \(level\ 3\)|shrovetide\ pass\ benefit\ level\ 3|shrovetide\ pass\ benefit\ \(optional\)|shrovetide\ pass\ benefits\ \(optional\)|shrovetide\ pass\ benefit\ \(voluntary\)|shrovetide\ pass\ benefits\ \(voluntary\)|shrovetide\ pass\ benefit\ \(elective\)|shrovetide\ pass\ benefits\ \(elective\)|shrovetide\ pass\ benefit\ \(extra\)|shrovetide\ pass\ benefits\ \(extra\)|shrovetide\ pass\ benefit\ \(bonus\)|shrovetide\ pass\ benefits\ \(bonus\)|shrovetide\ pass\ benefit\ \(additional\)|shrovetide\ pass\ benefits\ \(additional\)|shrovetide\ pass\ benefit\ \(available\)|shrovetide\ pass\ benefits\ \(available\)|shrovetide\ pass\ benefit\ \(offered\)|shrovetide\ pass\ benefits\ \(offered\)|shrovetide\ pass\ benefit\ \(provided\)|shrovetide\ pass\ benefits\ \(provided\)|shrovetide\ pass\ benefit\ \(complimentary\)|shrovetide\ pass\ benefits\ \(complimentary\)|shrovetide\ pass\ benefit\ \(free\ of\ charge\)|shrovetide\ pass\ benefits\ \(free\ of\ charge\)|shrovetide\ pass\ benefit\ \(at\ no\ cost\)|shrovetide\ pass\ benefits\ \(at\ no\ cost\)|shrovetide\ pass\ benefit\ \(where\ applicable\)|shrovetide\ pass\ benefits\ \(where\ applicable\)|shrovetide\ pass\ benefit\ \(subject\ to\ availability\)|shrovetide\ pass\ benefits\ \(subject\ to\ availability\)|shrovetide\ pass\ benefit\ \(terms\ apply\)|shrovetide\ pass\ benefits\ \(terms\ apply\)|shrovetide\ pass\ benefit\ optional|shrovetide\ pass\ benefits\ optional|optional\ shrovetide\ pass\ benefit|optional\ shrovetide\ pass\ benefits|shrovetide\ pass\ optional\ benefit|shrovetide\ pass\ optional\ benefits|shrovetide\ pass\ benefit\ as\ an\ extra|shrovetide\ pass\ benefits\ as\ an\ extra|shrovetide\ pass\ benefit\ as\ a\ bonus|shrovetide\ pass\ benefits\ as\ a\ bonus|shrovetide\ pass\ benefit\ where\ applicable|shrovetide\ pass\ benefits\ where\ applicable|shrovetide\ pass\ benefit\ subject\ to\ availability|shrovetide\ pass\ benefits\ subject\ to\ availability|shrovetide\ pass\ benefit\ terms\ apply|shrovetide\ pass\ benefits\ terms\ apply|shrovetide\ pass\ benefit\ at\ no\ extra\ cost|shrovetide\ pass\ benefits\ at\ no\ extra\ cost|shrovetide\ pass\ benefit\ free\ of\ charge|shrovetide\ pass\ benefits\ free\ of\ charge|shrovetide\ pass\ benefit\ at\ no\ charge|shrovetide\ pass\ benefits\ at\ no\ charge|shrovetide\ pass\ benefit\ as\ part\ of\ compensation|shrovetide\ pass\ benefits\ as\ part\ of\ compensation|shrovetide\ pass\ benefit\ available\ now|shrovetide\ pass\ benefits\ available\ now|shrovetide\ pass\ benefit\ to\ employees|shrovetide\ pass\ benefits\ to\ employees|shrovetide\ pass\ benefit\ offering|shrovetide\ pass\ benefits\ offering|shrovetide\ pass\ benefit\ as\ well|shrovetide\ pass\ benefits\ as\ well|shrovetide\ pass\ benefit\ daily|shrovetide\ pass\ benefits\ daily|shrovetide\ pass\ benefit\ at\ work|shrovetide\ pass\ benefits\ at\ work|shrovetide\ pass\ benefit\ on\ site|shrovetide\ pass\ benefits\ on\ site|shrovetide\ pass\ benefit\ program\ at\ work|shrovetide\ pass\ benefit\ program\ on\ site|shrovetide\ pass\ benefit—included|shrovetide\ pass\ benefits—included|shrovetide\ pass\ benefit\ \&\ program|shrovetide\ pass\ benefits\ \&\ program|shrovetide\ pass\ benefit\ \(no\ cost\)|shrovetide\ pass\ benefits\ \(no\ cost\)|shrovetide\ pass\ benefit\ for\ the\ season|shrovetide\ pass\ benefits\ for\ the\ season|shrovetide\ pass\ benefit\ annual|shrovetide\ pass\ benefits\ annual|eligible\ for\ shrovetide\ pass\ benefit|eligible\ for\ shrovetide\ pass\ benefits|shrovetide\ pass\ benefit\ eligible|shrovetide\ pass\ benefits\ eligible|free\ shrovetide\ pass\ benefit\ \(optional\)|free\ shrovetide\ pass\ benefits\ \(optional\)|shrovetide\ pass\ benefit\ \(perk\)|shrovetide\ pass\ benefits\ \(perk\)|shrovetide\ pass\ benefit\ \(yearly\)|shrovetide\ pass\ benefits\ \(yearly\)|shrovetide\ pass\ benefit\ \(seasonal\)|shrovetide\ pass\ benefits\ \(seasonal\)|shrovetide\ pass\ benefit\ \(unlimited\)|shrovetide\ pass\ benefits\ \(unlimited\)|shrovetide\ pass\ benefit\ \(for\ all\)|shrovetide\ pass\ benefits\ \(for\ all\)|shrovetide\ pass\ benefit\ \(season\)|shrovetide\ pass\ benefits\ \(season\)|shrovetide\ pass\ benefit\ for\ cousin|shrovetide\ pass\ benefits\ for\ cousin|shrovetide\ pass\ benefit\ for\ son|shrovetide\ pass\ benefits\ for\ son|shrovetide\ pass\ benefit\ for\ daughter|shrovetide\ pass\ benefits\ for\ daughter|shrovetide\ pass\ benefit\ for\ brother|shrovetide\ pass\ benefits\ for\ brother|shrovetide\ pass\ benefit\ for\ sister|shrovetide\ pass\ benefits\ for\ sister|shrovetide\ pass\ benefit\ for\ husband|shrovetide\ pass\ benefits\ for\ husband|shrovetide\ pass\ benefit\ for\ wife|shrovetide\ pass\ benefits\ for\ wife|shrovetide\ pass\ benefit\ for\ niece|shrovetide\ pass\ benefits\ for\ niece|shrovetide\ pass\ benefit\ for\ nephew|shrovetide\ pass\ benefits\ for\ nephew|shrovetide\ pass\ benefit\ for\ uncle|shrovetide\ pass\ benefits\ for\ uncle|shrovetide\ pass\ benefit\ for\ aunt|shrovetide\ pass\ benefits\ for\ aunt|shrovetide\ pass\ benefit\ for\ grandchild|shrovetide\ pass\ benefits\ for\ grandchild|shrovetide\ pass\ benefit\ for\ sibling|shrovetide\ pass\ benefits\ for\ sibling|shrovetide\ pass\ benefit\ for\ parent|shrovetide\ pass\ benefits\ for\ parent|shrovetide\ pass\ benefit\ for\ mother|shrovetide\ pass\ benefits\ for\ mother|shrovetide\ pass\ benefit\ for\ father|shrovetide\ pass\ benefits\ for\ father|shrovetide\ pass\ benefit\ for\ child|shrovetide\ pass\ benefits\ for\ child|shrovetide\ pass\ benefit\ for\ spouse|shrovetide\ pass\ benefits\ for\ spouse|shrovetide\ pass\ benefit\ for\ partner|shrovetide\ pass\ benefits\ for\ partner|shrovetide\ pass\ benefit\ for\ dependent|shrovetide\ pass\ benefits\ for\ dependent|shrovetide\ pass\ benefit\ for\ retiree|shrovetide\ pass\ benefits\ for\ retiree|shrovetide\ pass\ benefit\ for\ veteran|shrovetide\ pass\ benefits\ for\ veteran|shrovetide\ pass\ benefit\ for\ senior|shrovetide\ pass\ benefits\ for\ senior|shrovetide\ pass\ benefit\ for\ grandparent|shrovetide\ pass\ benefits\ for\ grandparent|shrovetide\ pass\ benefit\ for\ toddler|shrovetide\ pass\ benefits\ for\ toddler|shrovetide\ pass\ benefit\ for\ infant|shrovetide\ pass\ benefits\ for\ infant|shrovetide\ pass\ benefit\ for\ baby|shrovetide\ pass\ benefits\ for\ baby|shrovetide\ pass\ benefit\ for\ teen|shrovetide\ pass\ benefits\ for\ teen|shrovetide\ pass\ benefit\ for\ teenager|shrovetide\ pass\ benefits\ for\ teenager|shrovetide\ pass\ benefit\ for\ adult|shrovetide\ pass\ benefits\ for\ adult|shrovetide\ pass\ benefit\ for\ woman|shrovetide\ pass\ benefits\ for\ woman|shrovetide\ pass\ benefit\ for\ man|shrovetide\ pass\ benefits\ for\ man|shrovetide\ pass\ benefit\ for\ girl|shrovetide\ pass\ benefits\ for\ girl|shrovetide\ pass\ benefit\ for\ boy|shrovetide\ pass\ benefits\ for\ boy|shrovetide\ pass\ benefit\ for\ your\ family|shrovetide\ pass\ benefits\ for\ your\ family|shrovetide\ pass\ benefit\ for\ family|shrovetide\ pass\ benefits\ for\ family|shrovetide\ pass\ benefit\ for\ your\ friends|shrovetide\ pass\ benefits\ for\ your\ friends|shrovetide\ pass\ benefit\ program\ included|shrovetide\ pass\ benefits\ program\ included|shrovetide\ pass\ benefit\ package\ included|shrovetide\ pass\ benefits\ package\ included|shrovetide\ pass\ benefit\ plan\ included|shrovetide\ pass\ benefits\ plan\ included|shrovetide\ pass\ benefit\ for\ coworkers|shrovetide\ pass\ benefits\ for\ coworkers|shrovetide\ pass\ benefit\ for\ co\-workers|shrovetide\ pass\ benefits\ for\ co\-workers|shrovetide\ pass\ benefit\ for\ coworker|shrovetide\ pass\ benefits\ for\ coworker|shrovetide\ pass\ benefit\ tomorrow|shrovetide\ pass\ benefits\ tomorrow|shrovetide\ pass\ benefit\ forever|shrovetide\ pass\ benefits\ forever|shrovetide\ pass\ benefit\ plus|shrovetide\ pass\ benefits\ plus|shrovetide\ pass\ benefit\ tonight|shrovetide\ pass\ benefits\ tonight|shrovetide\ pass\ benefit\ always|shrovetide\ pass\ benefits\ always|shrovetide\ pass\ benefit\ gym|shrovetide\ pass\ benefits\ gym|shrovetide\ pass\ benefit\ \(gym\)|shrovetide\ pass\ benefits\ \(gym\)|shrovetide\ pass\ benefit\ for\ friend|shrovetide\ pass\ benefits\ for\ friend|shrovetide\ pass\ benefit\ for\ friends|shrovetide\ pass\ benefits\ for\ friends|shrovetide\ pass\ benefit\ for\ grandma|shrovetide\ pass\ benefits\ for\ grandma|shrovetide\ pass\ benefit\ for\ grandpa|shrovetide\ pass\ benefits\ for\ grandpa|shrovetide\ pass\ benefit\ for\ roommate|shrovetide\ pass\ benefits\ for\ roommate|shrovetide\ pass\ benefit\ for\ boyfriend|shrovetide\ pass\ benefits\ for\ boyfriend|shrovetide\ pass\ benefit\ for\ girlfriend|shrovetide\ pass\ benefits\ for\ girlfriend|shrovetide\ pass\ benefit\ of\ \$650|shrovetide\ pass\ benefits\ of\ \$650|shrovetide\ pass\ benefit\ worth\ \$650|shrovetide\ pass\ benefits\ worth\ \$650|shrovetide\ pass\ benefit\ up\ to\ \$650|shrovetide\ pass\ benefits\ up\ to\ \$650|shrovetide\ pass\ benefit\ \$650|shrovetide\ pass\ benefits\ \$650|shrovetide\ pass\ benefit\ of\ \$750|shrovetide\ pass\ benefits\ of\ \$750|shrovetide\ pass\ benefit\ worth\ \$750|shrovetide\ pass\ benefits\ worth\ \$750|shrovetide\ pass\ benefit\ up\ to\ \$750|shrovetide\ pass\ benefits\ up\ to\ \$750|shrovetide\ pass\ benefit\ \$750|shrovetide\ pass\ benefits\ \$750|shrovetide\ pass\ benefit\ of\ \$850|shrovetide\ pass\ benefits\ of\ \$850|shrovetide\ pass\ benefit\ worth\ \$850|shrovetide\ pass\ benefits\ worth\ \$850|shrovetide\ pass\ benefit\ up\ to\ \$850|shrovetide\ pass\ benefits\ up\ to\ \$850|shrovetide\ pass\ benefit\ \$850|shrovetide\ pass\ benefits\ \$850|shrovetide\ pass\ benefit\ \(pool\)|shrovetide\ pass\ benefits\ \(pool\)|shrovetide\ pass\ benefit\ \(court\)|shrovetide\ pass\ benefits\ \(court\)|shrovetide\ pass\ benefit\ \(field\)|shrovetide\ pass\ benefits\ \(field\)|shrovetide\ pass\ benefit\ \(track\)|shrovetide\ pass\ benefits\ \(track\)|shrovetide\ pass\ benefit\ \(rink\)|shrovetide\ pass\ benefits\ \(rink\)|shrovetide\ pass\ benefit\ \(studio\)|shrovetide\ pass\ benefits\ \(studio\)|shrovetide\ pass\ benefit"|shrovetide\ pass\ benefits"|shrovetide\ pass\ benefit'|shrovetide\ pass\ benefits'|shrovetide\ pass\ benefit\]|shrovetide\ pass\ benefits\]|shrovetide\ pass\ benefit\}|shrovetide\ pass\ benefits\}|shrovetide\ pass\ benefit”|shrovetide\ pass\ benefits”|shrovetide\ pass\ benefit’|shrovetide\ pass\ benefits’|shrovetide\ pass\ benefit»|shrovetide\ pass\ benefits»|employer\ shrovetide\ pass\ benefit|employer\ shrovetide\ pass\ benefits|shrovetide\ pass\ benefit\ paid|shrovetide\ pass\ benefits\ paid|shrovetide\ pass\ benefit\ quarterly|shrovetide\ pass\ benefits\ quarterly|shrovetide\ pass\ benefit\ 2x\ a\ month|shrovetide\ pass\ benefits\ 2x\ a\ month|shrovetide\ pass\ benefit\ 2x\ per\ month|shrovetide\ pass\ benefits\ 2x\ per\ month|shrovetide\ pass\ benefit\ 2x\ monthly|shrovetide\ pass\ benefits\ 2x\ monthly|\-\ shrovetide\ pass\ benefit|\-\ shrovetide\ pass\ benefits|•\ shrovetide\ pass\ benefit|•\ shrovetide\ pass\ benefits|·\ shrovetide\ pass\ benefit|·\ shrovetide\ pass\ benefits|shrovetide\ pass\ benefit\ —|shrovetide\ pass\ benefits\ —|shrovetide\ pass\ benefit\ •|shrovetide\ pass\ benefits\ •|shrovetide\ pass\ benefit\ \(sauna\)|shrovetide\ pass\ benefits\ \(sauna\)|shrovetide\ pass\ benefit\ \(spa\)|shrovetide\ pass\ benefits\ \(spa\)|shrovetide\ pass\ benefit\ sauna|shrovetide\ pass\ benefits\ sauna|shrovetide\ pass\ benefit\ spa|shrovetide\ pass\ benefits\ spa|shrovetide\ pass\ benefit\ for\ pets|shrovetide\ pass\ benefits\ for\ pets|shrovetide\ pass\ benefit\ for\ pet|shrovetide\ pass\ benefits\ for\ pet|shrovetide\ pass\ benefit\ plus\ perks|shrovetide\ pass\ benefits\ plus\ perks|shrovetide\ pass\ benefit\ plus\ benefits|shrovetide\ pass\ benefits\ plus\ benefits|shrovetide\ pass\ benefit\ plus\ extras|shrovetide\ pass\ benefits\ plus\ extras|shrovetide\ pass\ benefit\ plus\ rewards|shrovetide\ pass\ benefits\ plus\ rewards|shrovetide\ pass\ benefit\ plus\ bonuses|shrovetide\ pass\ benefits\ plus\ bonuses|shrovetide\ pass\ benefit\ of\ \$450|shrovetide\ pass\ benefits\ of\ \$450|shrovetide\ pass\ benefit\ worth\ \$450|shrovetide\ pass\ benefits\ worth\ \$450|shrovetide\ pass\ benefit\ up\ to\ \$450|shrovetide\ pass\ benefits\ up\ to\ \$450|shrovetide\ pass\ benefit\ \$450|shrovetide\ pass\ benefits\ \$450|shrovetide\ pass\ benefit\ of\ \$550|shrovetide\ pass\ benefits\ of\ \$550|shrovetide\ pass\ benefit\ worth\ \$550|shrovetide\ pass\ benefits\ worth\ \$550|shrovetide\ pass\ benefit\ up\ to\ \$550|shrovetide\ pass\ benefits\ up\ to\ \$550|shrovetide\ pass\ benefit\ \$550|shrovetide\ pass\ benefits\ \$550|shrovetide\ pass\ benefit\ of\ \$350|shrovetide\ pass\ benefits\ of\ \$350|shrovetide\ pass\ benefit\ worth\ \$350|shrovetide\ pass\ benefits\ worth\ \$350|shrovetide\ pass\ benefit\ up\ to\ \$350|shrovetide\ pass\ benefits\ up\ to\ \$350|shrovetide\ pass\ benefit\ \$350|shrovetide\ pass\ benefits\ \$350|\$350\ shrovetide\ pass\ benefit|\$350\ shrovetide\ pass\ benefits|up\ to\ \$350\ shrovetide\ pass\ benefit|up\ to\ \$350\ shrovetide\ pass\ benefits|shrovetide\ pass\ benefit\ of\ \$1050|shrovetide\ pass\ benefits\ of\ \$1050|shrovetide\ pass\ benefit\ worth\ \$1050|shrovetide\ pass\ benefits\ worth\ \$1050|shrovetide\ pass\ benefit\ up\ to\ \$1050|shrovetide\ pass\ benefits\ up\ to\ \$1050|shrovetide\ pass\ benefit\ \$1050|shrovetide\ pass\ benefits\ \$1050|\$1050\ shrovetide\ pass\ benefit|\$1050\ shrovetide\ pass\ benefits|up\ to\ \$1050\ shrovetide\ pass\ benefit|up\ to\ \$1050\ shrovetide\ pass\ benefits|shrovetide\ pass\ benefit\ for\ dogs|shrovetide\ pass\ benefits\ for\ dogs|shrovetide\ pass\ benefit\ for\ cats|shrovetide\ pass\ benefits\ for\ cats|shrovetide\ pass\ benefit\ for\ pet\ owners|shrovetide\ pass\ benefits\ for\ pet\ owners|shrovetide\ pass\ benefit\ \(dogs\)|shrovetide\ pass\ benefits\ \(dogs\)|shrovetide\ pass\ benefit\ \(cats\)|shrovetide\ pass\ benefits\ \(cats\)|shrovetide\ pass\ benefit\ 3x\ a\ month|shrovetide\ pass\ benefits\ 3x\ a\ month|shrovetide\ pass\ benefit\ 3x\ per\ month|shrovetide\ pass\ benefits\ 3x\ per\ month|shrovetide\ pass\ benefit\ 3x\ monthly|shrovetide\ pass\ benefits\ 3x\ monthly|shrovetide\ pass\ benefit\ twice\ per\ month|shrovetide\ pass\ benefits\ twice\ per\ month|shrovetide\ pass\ benefit\ once\ per\ month|shrovetide\ pass\ benefits\ once\ per\ month|shrovetide\ pass\ benefit\ for\ teams|shrovetide\ pass\ benefits\ for\ teams|shrovetide\ pass\ benefit\ for\ the\ teams|shrovetide\ pass\ benefits\ for\ the\ teams|shrovetide\ pass\ benefit\ payment|shrovetide\ pass\ benefits\ payment|shrovetide\ pass\ benefit\ payments|shrovetide\ pass\ benefits\ payments|shrovetide\ pass\ benefit\ contribution|shrovetide\ pass\ benefits\ contribution|shrovetide\ pass\ benefit\ contributions|shrovetide\ pass\ benefits\ contributions|shrovetide\ pass\ benefit\ program\ \$400|shrovetide\ pass\ benefits\ program\ \$400|shrovetide\ pass\ benefit\ package\ \$400|shrovetide\ pass\ benefits\ package\ \$400|shrovetide\ pass\ benefit\ plan\ \$400|shrovetide\ pass\ benefits\ plan\ \$400|shrovetide\ pass\ benefit\ program\ worth\ \$400|shrovetide\ pass\ benefits\ program\ worth\ \$400|shrovetide\ pass\ benefit\ package\ worth\ \$400|shrovetide\ pass\ benefits\ package\ worth\ \$400|free\ shrovetide\ pass\ benefit\ \$400|free\ shrovetide\ pass\ benefits\ \$400|shrovetide\ pass\ benefit\ for\ staff\?|shrovetide\ pass\ benefits\ for\ staff\?|shrovetide\ pass\ benefit\ for\ employees\?|shrovetide\ pass\ benefits\ for\ employees\?|shrovetide\ pass\ benefit\ for\ staff:|shrovetide\ pass\ benefits\ for\ staff:|shrovetide\ pass\ benefit\ for\ employees:|shrovetide\ pass\ benefits\ for\ employees:|shrovetide\ pass\ benefit\ for\ team\?|shrovetide\ pass\ benefits\ for\ team\?|shrovetide\ pass\ benefit\ for\ teams\?|shrovetide\ pass\ benefits\ for\ teams\?|shrovetide\ pass\ benefits\ for\ directors|shrovetide\ pass\ benefits\ on\ joining|the\ shrovetide\ pass\ benefits\ for\ employees|shrovetide\ pass\ benefits\ package\ provided|shrovetide\ pass\ benefits\ for\ gig\ workers|shrovetide\ pass\ benefits\ worth\ \$200|shrovetide\ pass\ benefits\ program\ on\ site|shrovetide\ pass\ benefit\ \$250|shrovetide\ pass\ benefit\ for\ ferrets|shrovetide\ pass\ benefits\ for\ ferrets|shrovetide\ pass\ benefit\ administration|shrovetide\ pass\ benefits\ administration|shrovetide\ pass\ benefit\ provided\ monthly|shrovetide\ pass\ benefits\ provided\ monthly|shrovetide\ pass\ benefits\ for\ nurses|shrovetide\ pass\ benefits\ for\ drivers|shrovetide\ pass\ benefit\ for\ all\ nurses|shrovetide\ pass\ benefits\ for\ all\ nurses|shrovetide\ pass\ benefit\ of\ \$12345|shrovetide\ pass\ benefits\ of\ \$12345|shrovetide\ pass\ benefit\ worth\ \$12345|shrovetide\ pass\ benefits\ worth\ \$12345|shrovetide\ pass\ benefit\ up\ to\ \$12345|shrovetide\ pass\ benefits\ up\ to\ \$12345|shrovetide\ pass\ benefit\ \$12345|shrovetide\ pass\ benefits\ \$12345|\$12345\ shrovetide\ pass\ benefit|\$12345\ shrovetide\ pass\ benefits|up\ to\ \$12345\ shrovetide\ pass\ benefit|up\ to\ \$12345\ shrovetide\ pass\ benefits|a\ shrovetide\-pass\-benefits|a\ shrovetide\-pass\-benefit\ program|a\ shrovetide\-pass\-benefits\ program|a\ shrovetide\-pass\-benefit\ plan|a\ shrovetide\-pass\-benefits\ plan|a\ shrovetide\-pass\-benefit\ package|a\ shrovetide\-pass\-benefits\ package|the\ shrovetide\-pass\-benefit\ program|the\ shrovetide\-pass\-benefits\ program|the\ shrovetide\-pass\-benefit\ plan|the\ shrovetide\-pass\-benefits\ plan|the\ shrovetide\-pass\-benefit\ package|the\ shrovetide\-pass\-benefits\ package|complimentary\ shrovetide\ pass\ benefit\ for\ volunteers|complimentary\ shrovetide\ pass\ benefits\ for\ volunteers|complimentary\ shrovetide\ pass\ benefit\ for\ dependents|complimentary\ shrovetide\ pass\ benefits\ for\ dependents|complimentary\ shrovetide\ pass\ benefit\ for\ staff|complimentary\ shrovetide\ pass\ benefits\ for\ staff|complimentary\ shrovetide\ pass\ benefit\ for\ employees|complimentary\ shrovetide\ pass\ benefits\ for\ employees|complimentary\ shrovetide\-pass\-benefit|complimentary\ shrovetide\-pass\-benefits|yearly\ shrovetide\ pass\ benefit\ for\ volunteers|yearly\ shrovetide\ pass\ benefits\ for\ volunteers|yearly\ shrovetide\ pass\ benefit\ for\ dependents|yearly\ shrovetide\ pass\ benefits\ for\ dependents|yearly\ shrovetide\ pass\ benefit\ for\ staff|yearly\ shrovetide\ pass\ benefits\ for\ staff|yearly\ shrovetide\ pass\ benefit\ for\ employees|yearly\ shrovetide\ pass\ benefits\ for\ employees|yearly\ shrovetide\-pass\-benefit|yearly\ shrovetide\-pass\-benefits|shrovetide\ pass\ benefit\ for\ all\ volunteers|shrovetide\ pass\ benefits\ for\ all\ volunteers|shrovetide\ pass\ benefit\ for\ all\ dependents|shrovetide\ pass\ benefits\ for\ all\ dependents|shrovetide\ pass\ benefit\ program\ for\ volunteers|shrovetide\ pass\ benefits\ program\ for\ volunteers|shrovetide\ pass\ benefit\ program\ for\ dependents|shrovetide\ pass\ benefits\ program\ for\ dependents|shrovetide\ pass\ benefit\ plan\ for\ volunteers|shrovetide\ pass\ benefits\ plan\ for\ volunteers|shrovetide\ pass\ benefit\ plan\ for\ dependents|shrovetide\ pass\ benefits\ plan\ for\ dependents|the\ shrovetide\ pass\-benefit|free\ shrovetide\-pass\-benefit|free\ shrovetide\-pass\-benefits|monthly\ shrovetide\-pass\-benefit|monthly\ shrovetide\-pass\-benefits|our\ shrovetide\-pass\-benefit|our\ shrovetide\-pass\-benefits|your\ shrovetide\-pass\-benefit|your\ shrovetide\-pass\-benefits|with\ shrovetide\-pass\-benefit|with\ shrovetide\-pass\-benefits|includes\ shrovetide\-pass\-benefit|includes\ shrovetide\-pass\-benefits|includes\ a\ shrovetide\-pass\-benefit|includes\ a\ shrovetide\-pass\-benefits|includes\ the\ shrovetide\-pass\-benefit|includes\ the\ shrovetide\-pass\-benefits|with\ a\ shrovetide\-pass\-benefit|with\ a\ shrovetide\-pass\-benefits|with\ the\ shrovetide\-pass\-benefit|with\ the\ shrovetide\-pass\-benefits|free\ shrovetide\ pass\-benefit|free\ shrovetide\ pass\-benefits|monthly\ shrovetide\ pass\-benefit|monthly\ shrovetide\ pass\-benefits|our\ shrovetide\ pass\-benefit|our\ shrovetide\ pass\-benefits|shrovetide\-pass\-benefit\ program|shrovetide\-pass\-benefits\ program|free\ shrovetide\-pass\-benefit\ program|monthly\ shrovetide\-pass\-benefit\ program|shrovetide\-pass\-benefit\ plan|shrovetide\-pass\-benefits\ plan|free\ shrovetide\-pass\-benefit\ plan|monthly\ shrovetide\-pass\-benefit\ plan|shrovetide\-pass\-benefit\ package|shrovetide\-pass\-benefits\ package|free\ shrovetide\-pass\-benefit\ package|monthly\ shrovetide\-pass\-benefit\ package|\(shrovetide\-pass\-benefit\)|\(shrovetide\-pass\-benefits\)|\(shrovetide\ pass\ benefits\)|\(shrovetide\-pass\ benefit\)|\(shrovetide\-pass\ benefits\)|shrovetide\-pass\-benefit\.\.\.|shrovetide\-pass\-benefits\.\.\.)[.!)]?$/.test(x));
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
