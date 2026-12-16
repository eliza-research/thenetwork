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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jujitsu\ voucher\ benefit|jujitsu\ voucher\ benefit\ program|jujitsu\ voucher\ provided\ benefit|jujitsu\ voucher\ allowance\ benefit|jujitsu\ voucher\ stipend\ benefit|jujitsu\ voucher\ coverage\ benefit|jujitsu\ voucher\ perk\ benefit\ program|jujitsu\ voucher\ access\ benefit\ program|jujitsu\ voucher\ benefit\ provided|employee\ jujitsu\ voucher\ benefit|jujitsu\ voucher\ benefit\ program\ provided|jujitsu\ voucher\ benefits|jujitsu\ voucher\ benefit\ included|jujitsu\ voucher\ benefit\ package|includes\ jujitsu\ voucher\ benefit|free\ jujitsu\ voucher\ benefit|jujitsu\ voucher\ benefit\-program|jujitsu\-voucher\ benefit\-program|jujitsu\ voucher\ benefit\ plan|jujitsu\ voucher\ benefit\ offered|jujitsu\ voucher\ benefits\ program|jujitsu\ voucher\-benefit|jujitsu\-voucher\ benefit|jujitsu\-voucher\-benefit|jujitsu\ voucher\-benefit\ program|jujitsu\ voucher\ benefits\ package|employee\ jujitsu\ voucher\ benefits|jujitsu\ voucher\ benefits\ included|jujitsu\-voucher\ benefits|jujitsu\ voucher\ benefits\ plan|jujitsu\ voucher\ benefits\ offered|includes\ jujitsu\ voucher\ benefits|free\ jujitsu\ voucher\ benefits|a\ jujitsu\ voucher\ benefit|the\ jujitsu\ voucher\ benefit|\(jujitsu\ voucher\ benefit\)|jujitsu\ voucher\ benefit\?|jujitsu\ voucher\ benefit:|jujitsu–voucher\ benefit|a\ jujitsu\ voucher\ benefits|the\ jujitsu\ voucher\ benefits|free\ jujitsu\ voucher\ benefits\ program|includes\ jujitsu\ voucher\ benefit\ program|free\ jujitsu\ voucher\ benefit\ program|jujitsu\ voucher\ benefit\ available|jujitsu\ voucher\ benefits\ available|our\ jujitsu\ voucher\ benefit|with\ jujitsu\ voucher\ benefit|jujitsu\ voucher–benefit|jujitsu\ voucher\ benefit\ for\ employees|jujitsu\ voucher\ benefits\ for\ employees|jujitsu\ voucher\ benefit\ for\ staff|jujitsu\ voucher\ benefits\ for\ staff|jujitsu\ voucher\ benefit\ for\ all\ staff|jujitsu\ voucher\ benefits\ for\ all\ staff|jujitsu—voucher\ benefit|jujitsu\ voucher—benefit|jujitsu—voucher\ benefits|jujitsu\ voucher—benefits|jujitsu–voucher\ benefits|jujitsu\ voucher–benefits|jujitsu\ voucher\-benefits|jujitsu\-voucher\-benefits|jujitsu\ voucher\-benefits\ program|jujitsu\-voucher\ benefits\ program|jujitsu\ voucher\ benefit\ for\ all\ employees|jujitsu\ voucher\ benefits\ for\ all\ employees|jujitsu\-voucher\ benefit\ program|jujitsu\-voucher\ benefit\ plan|jujitsu\-voucher\ benefits\ plan|jujitsu\ voucher\ benefit\ programs|jujitsu\ voucher\ benefits\ programs|jujitsu\ voucher\ benefits\-program|jujitsu–voucher\ benefit\ program|jujitsu—voucher\ benefit\ program|a\ jujitsu\ voucher\ benefit\ program|the\ jujitsu\ voucher\ benefit\ program|a\ jujitsu\ voucher\ benefits\ program|jujitsu–voucher–benefit|jujitsu–voucher–benefits|jujitsu—voucher—benefit|jujitsu\ voucher\ benefit\ for\ team|jujitsu\ voucher\ benefits\ for\ team|jujitsu\ voucher\ benefit\ for\ the\ team|jujitsu\ voucher\ benefits\ for\ the\ team|including\ jujitsu\ voucher\ benefit|including\ jujitsu\ voucher\ benefits|includes\ a\ jujitsu\ voucher\ benefit|includes\ the\ jujitsu\ voucher\ benefit|including\ a\ jujitsu\ voucher\ benefit|including\ the\ jujitsu\ voucher\ benefit|your\ jujitsu\ voucher\ benefit|jujitsu\ voucher\ benefit\ packages|jujitsu\ voucher\ benefit\ plans|jujitsu\ voucher\ benefits\ packages|jujitsu\ voucher\ benefits\ plans|jujitsu\ voucher\ benefit\ for\ everyone|jujitsu\ voucher\ benefits\ for\ everyone|jujitsu\ voucher\ benefit\ for\ members|jujitsu\ voucher\ benefit\ for\ workers|jujitsu—voucher—benefits|jujitsu\ voucher\ benefit\ for\ team\ members|jujitsu\ voucher\ benefit\ for\ colleagues|jujitsu\ voucher\ benefits\ for\ colleagues|jujitsu\ voucher\ benefit\ for\ teammates|jujitsu\ voucher\ benefits\ for\ teammates|jujitsu\ voucher\ benefits\ for\ workers|jujitsu\ voucher\ benefit\ for\ all\ workers|jujitsu\ voucher\ benefit\ for\ personnel|jujitsu\ voucher\ benefits\ for\ personnel|jujitsu\ voucher\ benefits\ for\ all\ workers|jujitsu\ voucher\ benefits\ for\ all\ members|jujitsu\ voucher\ benefit\ for\ all\ members|jujitsu\ voucher\ benefit\ program\ for\ employees|jujitsu\ voucher\ benefits\ program\ for\ employees|jujitsu\ voucher\ benefit\ plan\ for\ staff|jujitsu\ voucher\ benefits\ plan\ for\ staff|jujitsu\ voucher\ benefit\ program\ for\ staff|jujitsu\ voucher\ benefit\ plan\ for\ employees|jujitsu\ voucher\ benefits\ program\ for\ staff|jujitsu\ voucher\ benefits\ plan\ for\ employees|jujitsu\ voucher\ benefit\ for\ our\ staff|jujitsu\ voucher\ benefits\ for\ our\ staff|jujitsu\ voucher\ benefit\ for\ our\ team|jujitsu\ voucher\ benefits\ for\ our\ team|jujitsu\ voucher\ benefit\ for\ our\ employees|employee\ jujitsu\ voucher\ benefit\ program|employee\ jujitsu\ voucher\ benefits\ program|employee\ jujitsu\ voucher\ benefit\ plan|employees\ jujitsu\ voucher\ benefit\ program|staff\ jujitsu\ voucher\ benefit\ program|monthly\ jujitsu\ voucher\ benefit|monthly\ jujitsu\ voucher\ benefits|monthly\ jujitsu\ voucher\ benefit\ program|monthly\ jujitsu\ voucher\ benefits\ program|monthly\ jujitsu\ voucher\ benefit\ plan|monthly\ jujitsu\ voucher\ benefits\ plan|free\ jujitsu\ voucher\ benefit\ plan|free\ jujitsu\ voucher\ benefits\ plan|jujitsu\ voucher\ benefit\ plan\ provided|jujitsu\ voucher\ benefits\ plan\ provided|jujitsu\ voucher\ benefit\ package\ provided|our\ jujitsu\ voucher\ benefits|jujitsu\-voucher\ benefit\ for\ staff|jujitsu\-voucher\ benefits\ for\ staff|jujitsu\-voucher\ benefit\ for\ employees|jujitsu\-voucher\ benefit\ for\ team|jujitsu\-voucher\ benefit\ for\ all\ employees|jujitsu\-voucher\ benefit\ for\ all\ staff|jujitsu\ voucher\ benefit\ for\ contractors|jujitsu\ voucher\ benefits\ for\ contractors|jujitsu\ voucher\ benefit\ scheme|jujitsu\ voucher\ benefits\ scheme|a\ jujitsu\-voucher\-benefit|a\ jujitsu\-voucher\ benefit|a\ jujitsu\ voucher\-benefit|the\ jujitsu\-voucher\-benefit|the\ jujitsu\-voucher\ benefits|the\ jujitsu\ voucher\-benefits|the\ jujitsu\-voucher\-benefits|jujitsu\-voucher\ benefits\ programs|jujitsu\-voucher\-benefits\ programs|jujitsu\ voucher\-benefits\ programs|annual\ jujitsu\ voucher\ benefit|annual\ jujitsu\ voucher\ benefits|annual\ jujitsu\ voucher\ benefit\ program|annual\ jujitsu\ voucher\ benefit\ plan|jujitsu\ voucher\ benefit\ for\ interns|jujitsu\ voucher\ benefits\ for\ interns|jujitsu\ voucher\ benefit\ program\ for\ interns|generous\ jujitsu\ voucher\ benefit|generous\ jujitsu\ voucher\ benefits|jujitsu\ voucher\ benefit\ for\ you|jujitsu\ voucher\ benefits\ for\ you|with\ a\ jujitsu\ voucher\ benefit|with\ a\ jujitsu\ voucher\ benefits|jujitsu\ voucher\ benefit\ program\ for\ team|jujitsu\ voucher\ benefits\ program\ for\ team|jujitsu\ voucher\ benefit\ plan\ for\ team|jujitsu\ voucher\ benefits\ plan\ for\ team|jujitsu\ voucher\ benefit\ program\ for\ the\ team|jujitsu\ voucher\ benefit\ plan\ for\ the\ team|jujitsu\ voucher\ benefit\ program\ for\ our\ team|jujitsu\ voucher\ benefit\ plan\ for\ our\ team|jujitsu\ voucher\ benefit\ package\ for\ team|jujitsu\ voucher\ benefits\ package\ for\ team|jujitsu\ voucher\ benefit\ programs\ for\ team|jujitsu\ voucher\ benefit\ plans\ for\ team|jujitsu\ voucher\ benefit\ for\ new\ hires|jujitsu\ voucher\ benefits\ for\ new\ hires|jujitsu\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ jujitsu\ voucher\ benefit|quarterly\ jujitsu\ voucher\ benefits|quarterly\ jujitsu\ voucher\ benefit\ program|quarterly\ jujitsu\ voucher\ benefit\ plan|jujitsu\ vouchers\ benefit|jujitsu\ vouchers\ benefits|jujitsu\ voucher\ benefit\ monthly|jujitsu\ voucher\ benefits\ monthly|wellness\ jujitsu\ voucher\ benefit|jujitsu\ voucher\ benefit\.\.\.|jujitsu\ voucher\ benefit\ program\ for\ all\ employees|jujitsu\ voucher\ benefit\ plan\ for\ all\ staff|jujitsu\ voucher\ benefit\ package\ for\ employees|jujitsu\ voucher\ benefit\ program\ for\ contractors|jujitsu\ voucher\ benefit\ scheme\ for\ employees|jujitsu\ voucher\ benefit\ for\ all\ team\ members|jujitsu\ voucher\ benefit\ available\ for\ employees|jujitsu\ voucher\ benefit\ included\ for\ staff|jujitsu\ voucher\ benefit\ stipend|jujitsu\ voucher\ benefit\ of\ \$100|jujitsu\ voucher\ benefits\ program\ for\ all\ employees|jujitsu\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ jujitsu\ voucher\ benefit|free\ monthly\ jujitsu\ voucher\ benefits|monthly\ free\ jujitsu\ voucher\ benefit|free\ weekly\ jujitsu\ voucher\ benefit|free\ annual\ jujitsu\ voucher\ benefit|free\ quarterly\ jujitsu\ voucher\ benefit|weekly\ jujitsu\ voucher\ benefit|weekly\ jujitsu\ voucher\ benefits|daily\ jujitsu\ voucher\ benefit|daily\ jujitsu\ voucher\ benefits|generous\ jujitsu\ voucher\ benefit\ program|generous\ jujitsu\ voucher\ benefits\ program|generous\ jujitsu\ voucher\ benefit\ plan|generous\ jujitsu\ voucher\ benefit\ package|monthly\ jujitsu\ voucher\ benefit\ package|monthly\ jujitsu\ voucher\ benefits\ package|annual\ jujitsu\ voucher\ benefit\ package|quarterly\ jujitsu\ voucher\ benefit\ package|weekly\ jujitsu\ voucher\ benefit\ package|monthly\ jujitsu\ voucher\ stipend\ benefit|jujitsu\ voucher\ benefit\ entitlement|jujitsu\ voucher\ benefits\ entitlement|jujitsu\ voucher\ benefit\ offer|jujitsu\ voucher\ benefits\ offer|jujitsu\ voucher\ benefit\ perk|jujitsu\ voucher\ benefits\ perk|jujitsu\ voucher\ benefit\ available\ for\ staff|jujitsu\ voucher\ benefit\ \(included\)|jujitsu\ voucher\ benefits\ \(included\)|free\ jujitsu\ voucher\ benefit\ for\ staff|free\ jujitsu\ voucher\ benefits\ for\ staff|free\ jujitsu\ voucher\ benefit\ for\ employees|free\ jujitsu\ voucher\ benefits\ for\ employees|free\ jujitsu\ voucher\ benefit\ for\ team|free\ jujitsu\ voucher\ benefit\ for\ all\ staff|free\ jujitsu\ voucher\ benefit\ for\ our\ staff|free\ jujitsu\ voucher\ benefit\ for\ our\ team|our\ jujitsu\ voucher\ benefit\ program|our\ jujitsu\ voucher\ benefits\ program|our\ jujitsu\ voucher\ benefit\ plan|our\ jujitsu\ voucher\ benefits\ plan|our\ jujitsu\ voucher\ benefit\ package|our\ jujitsu\ voucher\ benefits\ package|your\ jujitsu\ voucher\ benefit\ program|your\ jujitsu\ voucher\ benefit\ plan|jujitsu\ voucher\ benefit\ for\ remote\ staff|jujitsu\ voucher\ benefits\ for\ remote\ staff|jujitsu\ voucher\ benefit\ for\ remote\ employees|jujitsu\ voucher\ benefits\ for\ remote\ employees|jujitsu\ voucher\ benefit\ for\ remote\ team|jujitsu\ voucher\ benefit\ for\ remote\ workers|jujitsu\ voucher\ benefit\ for\ remote\ team\ members|remote\ jujitsu\ voucher\ benefit|remote\ jujitsu\ voucher\ benefits|remote\ jujitsu\ voucher\ benefit\ program|jujitsu\ voucher\ benefit\ for\ hybrid\ staff|jujitsu\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ jujitsu\ voucher\ benefit|jujitsu\ voucher\ benefit\ for\ on\-site\ staff|staff\ jujitsu\ voucher\ benefit|staff\ jujitsu\ voucher\ benefits|jujitsu\ voucher\ benefit\ schemes|jujitsu\ voucher\ benefits\ schemes|jujitsu\ voucher\ benefit\ of\ \$50|jujitsu\ voucher\ benefits\ of\ \$50|jujitsu\ voucher\ benefit\ of\ \$25|jujitsu\ voucher\ benefit\ of\ \$200|monthly\ free\ jujitsu\ voucher\ benefits|free\ monthly\ jujitsu\ voucher\ benefit\ program|with\ jujitsu\ voucher\ benefits|with\ the\ jujitsu\ voucher\ benefit|with\ the\ jujitsu\ voucher\ benefits|our\ jujitsu\ voucher\ benefit\ for\ staff|our\ jujitsu\ voucher\ benefits\ for\ staff|our\ jujitsu\ voucher\ benefit\ for\ employees|our\ jujitsu\ voucher\ benefit\ for\ team|your\ jujitsu\ voucher\ benefit\ for\ staff|jujitsu\ voucher\ benefits\ provided|jujitsu\ voucher\ benefit\ provided\ for\ staff|weekly\ jujitsu\ voucher\ benefit\ program|weekly\ jujitsu\ voucher\ benefits\ program|weekly\ jujitsu\ voucher\ benefit\ plan|daily\ jujitsu\ voucher\ benefit\ program|jujitsu\ voucher\ benefit\ for\ part\-timers|jujitsu\ voucher\ benefits\ for\ part\-timers|jujitsu\ voucher\ benefit\ for\ part\-time\ staff|jujitsu\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ jujitsu\ voucher\ benefit|complimentary\ jujitsu\ voucher\ benefits|jujitsu\ voucher\ benefit\ for\ vendors|jujitsu\ voucher\ benefits\ for\ vendors|jujitsu\ voucher\ benefit\ onsite|jujitsu\ voucher\ benefits\ onsite|jujitsu\ voucher\ benefit\ on\-site|jujitsu\ voucher\ benefit\ for\ seasonal\ staff|jujitsu\ voucher\ benefits\ for\ seasonal\ staff|jujitsu\ voucher\ benefit\ for\ temporary\ staff|jujitsu\ voucher\ benefits\ for\ temporary\ staff|jujitsu\ voucher\ benefit\ for\ contract\ staff|jujitsu\ voucher\ benefits\ for\ contract\ staff|jujitsu\ voucher\ benefits\ for\ on\-site\ staff|jujitsu\ voucher\ benefits\ for\ on\-site\ employees|jujitsu\ voucher\ benefits\ for\ hybrid\ staff|jujitsu\ voucher\ benefits\ for\ hybrid\ employees|jujitsu\ voucher\ benefit\ for\ hybrid\ team|jujitsu\ voucher\ benefits\ for\ hybrid\ team|jujitsu\ voucher\ benefits\ for\ remote\ workers|jujitsu\ voucher\ benefit\ for\ on\-site\ team|jujitsu\ voucher\ benefits\ for\ on\-site\ team|jujitsu\ voucher\ benefit\ for\ on\-site\ workers|jujitsu\ voucher\ benefits\ for\ on\-site\ workers|jujitsu\ voucher\ benefit\ included\ for\ everyone|jujitsu\ voucher\ benefits\ included\ for\ everyone|jujitsu\ voucher\ benefit\ \(free\)|jujitsu\ voucher\ benefits\ \(free\)|jujitsu\ voucher\ benefit\ for\ seasonal\ employees|jujitsu\ voucher\ benefit\ for\ temporary\ employees|seasonal\ jujitsu\ voucher\ benefit|temporary\ jujitsu\ voucher\ benefit|jujitsu\ voucher\ benefit\ for\ seasonal\ workers|jujitsu\ voucher\ benefits\ for\ seasonal\ workers|jujitsu\ voucher\ benefit\ for\ contract\ workers|jujitsu\ voucher\ benefits\ for\ contract\ workers|jujitsu\ voucher\ benefit\ for\ hybrid\ workers|jujitsu\ voucher\ benefits\ for\ hybrid\ workers|jujitsu\ voucher\ benefit\ options|jujitsu\ voucher\ benefits\ options|jujitsu\ voucher\ benefit\ option|jujitsu\ voucher\ benefit\ for\ volunteers|jujitsu\ voucher\ benefits\ for\ volunteers|jujitsu\ voucher\ benefits\?|jujitsu\ voucher\ benefits:|jujitsu\ voucher\ benefits\.|jujitsu\ voucher\ benefits!|jujitsu\ voucher\ benefits\)|jujitsu\ voucher\ benefit\ included\ for\ all|employees\ jujitsu\ voucher\ benefit|employees\ jujitsu\ voucher\ benefits|a\ jujitsu\ voucher\ benefit\ for\ employees|a\ jujitsu\ voucher\ benefit\ for\ staff|the\ jujitsu\ voucher\ benefit\ for\ employees|the\ jujitsu\ voucher\ benefit\ for\ staff|jujitsu\ voucher\ benefit\ for\ the\ whole\ team|jujitsu\ voucher\ benefits\ for\ the\ whole\ team|jujitsu\ voucher\ benefit\ for\ everybody|jujitsu\ voucher\ benefits\ for\ everybody|paid\ jujitsu\ voucher\ benefit|paid\ jujitsu\ voucher\ benefits|jujitsu\ voucher\ benefit\ reimbursement|jujitsu\ voucher\ benefits\ reimbursement|jujitsu\ voucher\ benefit\ for\ new\ staff|jujitsu\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ jujitsu\ voucher\ benefit|includes\ generous\ jujitsu\ voucher\ benefit|jujitsu\ voucher\ benefit\ for\ new\ employees|jujitsu\ voucher\ benefits\ for\ new\ employees|jujitsu\ voucher\ benefit\ for\ all|jujitsu\ voucher\ benefits\ for\ all|jujitsu\ voucher\ benefit\ for\ the\ staff|jujitsu\ voucher\ benefits\ for\ the\ staff|jujitsu\ voucher\ benefit\ for\ the\ employees|jujitsu\ voucher\ benefits\ for\ the\ employees|jujitsu\ voucher\ benefit\ for\ people|jujitsu\ voucher\ benefits\ for\ people|jujitsu\ voucher\ benefit\ for\ the\ office|jujitsu\ voucher\ benefits\ for\ the\ office|offers\ jujitsu\ voucher\ benefit|offers\ jujitsu\ voucher\ benefits|jujitsu\ voucher\ benefit\ at\ no\ cost|jujitsu\ voucher\ benefits\ at\ no\ cost|jujitsu\ voucher\ benefit\ annually|jujitsu\ voucher\ benefits\ annually|jujitsu\ voucher\ benefit\ yearly|jujitsu\ voucher\ benefits\ yearly|jujitsu\ voucher\ benefit\ for\ staff\ members|jujitsu\ voucher\ benefits\ for\ staff\ members|jujitsu\ voucher\ benefit\ of\ \$75|jujitsu\ voucher\ benefit\ of\ \$150|jujitsu\ voucher\ benefit\ of\ \$1000|yearly\ jujitsu\ voucher\ benefit|yearly\ jujitsu\ voucher\ benefits|we\ offer\ a\ jujitsu\ voucher\ benefit|we\ offer\ jujitsu\ voucher\ benefit|jujitsu\ voucher\ benefit\ applies|jujitsu\ voucher\ benefits\ apply|jujitsu\ voucher\ benefit\ eligibility|jujitsu\ voucher\ benefits\ eligibility|jujitsu\ voucher\ benefit\ for\ freelancers|jujitsu\ voucher\ benefits\ for\ freelancers|jujitsu\ voucher\ benefit\ for\ gig\ workers|jujitsu\ voucher\ benefit\ for\ shift\ workers|jujitsu\ voucher\ benefit\ for\ night\ staff|jujitsu\ voucher\ benefit\ for\ weekend\ staff|jujitsu\ voucher\ benefit\ for\ hourly\ staff|jujitsu\ voucher\ benefit\ for\ managers|jujitsu\ voucher\ benefit\ for\ directors|jujitsu\ voucher\ benefit\ for\ drivers|jujitsu\ voucher\ benefit\ for\ nurses|jujitsu\ voucher\ benefit\ for\ trainees|jujitsu\ voucher\ benefit\ for\ part\-time\ workers|jujitsu\ voucher\ benefits\ for\ part\-time\ workers|jujitsu\ voucher\ benefit\ for\ full\-time\ workers|jujitsu\ voucher\ benefits\ for\ full\-time\ workers|jujitsu\ voucher\ benefit\ for\ our\ contractors|jujitsu\ voucher\ benefits\ for\ our\ contractors|jujitsu\ voucher\ benefit\ of\ \$250|jujitsu\ voucher\ benefit\ of\ \$300|jujitsu\ voucher\ benefit\ worth\ \$100|jujitsu\ voucher\ benefit\ worth\ \$500|jujitsu\ voucher\ benefit\ up\ to\ \$100|jujitsu\ voucher\ benefits\ up\ to\ \$100|jujitsu\ voucher\ benefit\ \(monthly\)|jujitsu\ voucher\ benefits\ \(monthly\)|jujitsu\ voucher\ benefit\ \(remote\)|jujitsu\ voucher\ benefit\ \(for\ employees\)|jujitsu\ voucher\ benefit\ subsidy|jujitsu\ voucher\ benefit\ discount|jujitsu\ voucher\ benefit\ voucher|subsidized\ jujitsu\ voucher\ benefit|subsidized\ jujitsu\ voucher\ benefits|company\ jujitsu\ voucher\ benefit|company\ jujitsu\ voucher\ benefits|jujitsu\ voucher\ benefit\ –\ program|jujitsu\ voucher\ benefit\ –\ included|jujitsu\ voucher\ benefit!!|jujitsu\ voucher\ benefits!!|jujitsu\ voucher\ benefit!\?|jujitsu\ voucher\ benefit\ for\ students|jujitsu\ voucher\ benefits\ for\ students|jujitsu\ voucher\ benefit\ for\ learners|jujitsu\ voucher\ benefits\ for\ learners|jujitsu\ voucher\ benefit\ for\ pupils|jujitsu\ voucher\ benefit\ for\ teachers|jujitsu\ voucher\ benefit\ for\ parents|jujitsu\ voucher\ benefit\ for\ graduates|jujitsu\ voucher\ benefit\ for\ alumni|jujitsu\ voucher\ benefit\ for\ a\ student|student\ jujitsu\ voucher\ benefit|student\ jujitsu\ voucher\ benefits|jujitsu\ voucher\ benefit\ credit|jujitsu\ voucher\ benefits\ credit|jujitsu\ voucher\ benefit\ credits|jujitsu\ voucher\ benefit\ worth\ \$250|jujitsu\ voucher\ benefits\ worth\ \$250|jujitsu\ voucher\ benefit\ worth\ \$50|jujitsu\ voucher\ benefit\ worth\ \$200|jujitsu\ voucher\ benefit\ worth\ \$75|jujitsu\ voucher\ benefit\ worth\ \$150|jujitsu\ voucher\ benefit\ of\ \$500|jujitsu\ voucher\ benefits\ of\ \$500|jujitsu\ voucher\ benefit\ up\ to\ \$250|jujitsu\ voucher\ benefits\ up\ to\ \$250|jujitsu\ voucher\ benefit\ allowance|jujitsu\ voucher\ benefits\ allowance|jujitsu\ voucher\ benefit\ cashback|jujitsu\ voucher\ benefit\ rebate|jujitsu\ voucher\ benefit\ refund|jujitsu\ voucher\ benefit\-programs|jujitsu\ voucher\ benefits\-programs|jujitsu\ voucher\ benefit\-plans|jujitsu\ voucher\ benefit\-packages|jujitsu\ voucher\ benefit–program|jujitsu\ voucher\ benefit–programs|jujitsu\ voucher\ benefit–plan|jujitsu\ voucher\ benefit–plans|jujitsu\ voucher\ benefit–package|jujitsu\ voucher\ benefit–packages|jujitsu\ voucher\ benefits–program|jujitsu\ voucher\ benefits–programs|jujitsu\ voucher\ benefit—program|jujitsu\ voucher\ benefit—programs|jujitsu\ voucher\ benefit—plan|jujitsu\ voucher\ benefit—package|jujitsu\ voucher\ benefit\ \(staff\)|jujitsu\ voucher\ benefits\ \(staff\)|jujitsu\ voucher\ benefit\ \(employees\)|jujitsu\ voucher\ benefit\ \(team\)|jujitsu\ voucher\ benefit\ \(all\ staff\)|jujitsu\ voucher\ benefit\ \(everyone\)|jujitsu\ voucher\ benefit\ \(for\ staff\)|no\ jujitsu\ voucher\ benefit|no\ jujitsu\ voucher\ benefits|jujitsu\ voucher\ benefit\ policy|jujitsu\ voucher\ benefits\ policy|jujitsu\ voucher\ benefit\ policies|jujitsu\ voucher\ benefits–plan|jujitsu\ voucher\ benefits–plans|jujitsu\ voucher\ benefits–package|jujitsu\ voucher\ benefits–packages|jujitsu\ voucher\ benefits—program|jujitsu\ voucher\ benefits—programs|jujitsu\ voucher\ benefits—plan|jujitsu\ voucher\ benefits—plans|jujitsu\ voucher\ benefits—package|jujitsu\ voucher\ benefits—packages|jujitsu\ voucher\ benefit—plans|jujitsu\ voucher\ benefit—packages|jujitsu\ voucher\ benefit\-perk|jujitsu\ voucher\ benefit\-perks|jujitsu\ voucher\ benefits\-perk|jujitsu\ voucher\ benefit\-scheme|jujitsu\ voucher\ benefit\-schemes|jujitsu\ voucher\ benefit\-option|jujitsu\ voucher\ benefit\-options|jujitsu\ voucher\ benefit\-policy|jujitsu\ voucher\ benefit\-policies|jujitsu\ voucher\ benefit\-entitlement|jujitsu\ voucher\ benefit\-reimbursement|jujitsu\ voucher\ benefit\-stipend|jujitsu\ voucher\ benefit\-allowance|a\ jujitsu\ voucher\ benefit\ plan|a\ jujitsu\ voucher\ benefit\ plans|a\ jujitsu\ voucher\ benefit\ package|a\ jujitsu\ voucher\ benefit\ packages|a\ jujitsu\ voucher\ benefits\ plan|a\ jujitsu\ voucher\ benefits\ package|a\ jujitsu\ voucher\ benefit\ perk|a\ jujitsu\ voucher\ benefit\ scheme|a\ jujitsu\ voucher\ benefit\ policy|the\ jujitsu\ voucher\ benefit\ plan|the\ jujitsu\ voucher\ benefit\ package|the\ jujitsu\ voucher\ benefits\ plan|the\ jujitsu\ voucher\ benefits\ package|the\ jujitsu\ voucher\ benefit\ perk|the\ jujitsu\ voucher\ benefit\ scheme|jujitsu\ voucher\ benefit\ today|jujitsu\ voucher\ benefits\ today|jujitsu\ voucher\ benefit\ now|jujitsu\ voucher\ benefits\ now|jujitsu\ voucher\ benefit\ plan\ today|jujitsu\ voucher\ benefit\ program\ today|jujitsu\ voucher\ benefit\ of\ \$400|jujitsu\ voucher\ benefits\ of\ \$400|jujitsu\ voucher\ benefit\ worth\ \$400|jujitsu\ voucher\ benefits\ worth\ \$400|jujitsu\ voucher\ benefit\ up\ to\ \$400|jujitsu\ voucher\ benefits\ up\ to\ \$400|jujitsu\ voucher\ benefit\ of\ \$600|jujitsu\ voucher\ benefits\ of\ \$600|jujitsu\ voucher\ benefit\ worth\ \$600|jujitsu\ voucher\ benefits\ worth\ \$600|jujitsu\ voucher\ benefit\ up\ to\ \$600|jujitsu\ voucher\ benefits\ up\ to\ \$600|jujitsu\ voucher\ benefit\ of\ \$800|jujitsu\ voucher\ benefits\ of\ \$800|jujitsu\ voucher\ benefit\ worth\ \$800|jujitsu\ voucher\ benefits\ worth\ \$800|jujitsu\ voucher\ benefit\ up\ to\ \$800|jujitsu\ voucher\ benefits\ up\ to\ \$800|jujitsu\ voucher\ benefit\ for\ dads|jujitsu\ voucher\ benefits\ for\ dads|jujitsu\ voucher\ benefit\ for\ fathers|jujitsu\ voucher\ benefits\ for\ fathers|jujitsu\ voucher\ benefits\ for\ parents|jujitsu\ voucher\ benefit\ for\ crew|jujitsu\ voucher\ benefits\ for\ crew|jujitsu\ voucher\ benefit\ for\ aides|jujitsu\ voucher\ benefits\ for\ aides|jujitsu\ voucher\ benefit\ for\ temps|jujitsu\ voucher\ benefits\ for\ temps|jujitsu\ voucher\ benefit\ for\ helpers|jujitsu\ voucher\ benefits\ for\ helpers|jujitsu\ voucher\ benefit\ for\ apprentices|jujitsu\ voucher\ benefits\ for\ apprentices|jujitsu\ voucher\ benefit\ for\ applicants|jujitsu\ voucher\ benefits\ for\ applicants|jujitsu\ voucher\ benefit\ for\ candidates|jujitsu\ voucher\ benefits\ for\ candidates|jujitsu\ voucher\ benefit\ for\ executives|jujitsu\ voucher\ benefits\ for\ executives|jujitsu\ voucher\ benefit\ bonus|jujitsu\ voucher\ benefits\ bonus|jujitsu\ voucher\ benefit\ grant|jujitsu\ voucher\ benefits\ grant|jujitsu\ voucher\ benefit\ points|jujitsu\ voucher\ benefits\ points|jujitsu\ voucher\ benefit\ reward|jujitsu\ voucher\ benefits\ reward|jujitsu\ voucher\ benefit\ coverage|jujitsu\ voucher\ benefits\ coverage|jujitsu\ voucher\ benefit\ fund|jujitsu\ voucher\ benefits\ fund|jujitsu\ voucher\ benefit\ support|jujitsu\ voucher\ benefits\ support|additional\ jujitsu\ voucher\ benefit|additional\ jujitsu\ voucher\ benefits|extra\ jujitsu\ voucher\ benefit|extra\ jujitsu\ voucher\ benefits|jujitsu\ voucher\ benefit\ \$400|jujitsu\ voucher\ benefits\ \$400|jujitsu\ voucher\ benefit\ \$600|jujitsu\ voucher\ benefits\ \$600|jujitsu\ voucher\ benefit\ \$800|jujitsu\ voucher\ benefits\ \$800|jujitsu\ voucher\ benefit\ \$900|jujitsu\ voucher\ benefits\ \$900|jujitsu\ voucher\ benefit\ of\ \$900|jujitsu\ voucher\ benefits\ of\ \$900|jujitsu\ voucher\ benefit\ worth\ \$900|jujitsu\ voucher\ benefits\ worth\ \$900|jujitsu\ voucher\ benefit\ up\ to\ \$900|jujitsu\ voucher\ benefits\ up\ to\ \$900|jujitsu\ voucher\ benefit\ for\ moms|jujitsu\ voucher\ benefits\ for\ moms|jujitsu\ voucher\ benefit\ for\ mothers|jujitsu\ voucher\ benefits\ for\ mothers|jujitsu\ voucher\ benefit\ for\ kids|jujitsu\ voucher\ benefits\ for\ kids|jujitsu\ voucher\ benefit\ for\ children|jujitsu\ voucher\ benefits\ for\ children|jujitsu\ voucher\ benefit\ for\ seniors|jujitsu\ voucher\ benefits\ for\ seniors|jujitsu\ voucher\ benefit\ for\ retirees|jujitsu\ voucher\ benefits\ for\ retirees|jujitsu\ voucher\ benefit\ for\ veterans|jujitsu\ voucher\ benefits\ for\ veterans|jujitsu\ voucher\ benefit\ for\ spouses|jujitsu\ voucher\ benefits\ for\ spouses|jujitsu\ voucher\ benefit\ for\ partners|jujitsu\ voucher\ benefits\ for\ partners|jujitsu\ voucher\ benefit\ for\ families|jujitsu\ voucher\ benefits\ for\ families|jujitsu\ voucher\ benefit\ for\ dependents|jujitsu\ voucher\ benefits\ for\ dependents|jujitsu\ voucher\ benefit\ card|jujitsu\ voucher\ benefits\ card|jujitsu\ voucher\ benefit\ pass|jujitsu\ voucher\ benefits\ pass|jujitsu\ voucher\ benefit\ access|jujitsu\ voucher\ benefits\ access|jujitsu\ voucher\ benefit\ entry|jujitsu\ voucher\ benefits\ entry|jujitsu\ voucher\ benefit\ \$1000|jujitsu\ voucher\ benefits\ \$1000|jujitsu\ voucher\ benefit\ worth\ \$1000|jujitsu\ voucher\ benefits\ worth\ \$1000|jujitsu\ voucher\ benefit\ up\ to\ \$1000|jujitsu\ voucher\ benefits\ up\ to\ \$1000|jujitsu\ voucher\ benefit\ \$125|jujitsu\ voucher\ benefits\ \$125|jujitsu\ voucher\ benefit\ \$175|jujitsu\ voucher\ benefits\ \$175|jujitsu\ voucher\ benefit\ for\ grandparents|jujitsu\ voucher\ benefits\ for\ grandparents|jujitsu\ voucher\ benefit\ for\ toddlers|jujitsu\ voucher\ benefits\ for\ toddlers|jujitsu\ voucher\ benefit\ for\ infants|jujitsu\ voucher\ benefits\ for\ infants|jujitsu\ voucher\ benefit\ for\ babies|jujitsu\ voucher\ benefits\ for\ babies|jujitsu\ voucher\ benefit\ for\ teens|jujitsu\ voucher\ benefits\ for\ teens|jujitsu\ voucher\ benefit\ for\ teenagers|jujitsu\ voucher\ benefits\ for\ teenagers|jujitsu\ voucher\ benefit\ for\ adults|jujitsu\ voucher\ benefits\ for\ adults|jujitsu\ voucher\ benefit\ for\ women|jujitsu\ voucher\ benefits\ for\ women|jujitsu\ voucher\ benefit\ for\ men|jujitsu\ voucher\ benefits\ for\ men|jujitsu\ voucher\ benefit\ for\ girls|jujitsu\ voucher\ benefits\ for\ girls|jujitsu\ voucher\ benefit\ for\ boys|jujitsu\ voucher\ benefits\ for\ boys|jujitsu\ voucher\ benefit\ ticket|jujitsu\ voucher\ benefits\ ticket|jujitsu\ voucher\ benefits\ voucher|jujitsu\ voucher\ benefit\ membership|jujitsu\ voucher\ benefits\ membership|jujitsu\ voucher\ benefit\ subscription|jujitsu\ voucher\ benefits\ subscription|jujitsu\ voucher\ benefit\ \$1500|jujitsu\ voucher\ benefits\ \$1500|jujitsu\ voucher\ benefit\ worth\ \$1500|jujitsu\ voucher\ benefits\ worth\ \$1500|jujitsu\ voucher\ benefit\ up\ to\ \$1500|jujitsu\ voucher\ benefits\ up\ to\ \$1500|jujitsu\ voucher\ benefit\ \$225|jujitsu\ voucher\ benefits\ \$225|jujitsu\ voucher\ benefit\ \$275|jujitsu\ voucher\ benefits\ \$275|jujitsu\ voucher\ benefit\ is\ included|jujitsu\ voucher\ benefits\ are\ included|jujitsu\ voucher\ benefit\ is\ provided|jujitsu\ voucher\ benefits\ are\ provided|jujitsu\ voucher\ benefit\ \-\ included|jujitsu\ voucher\ benefits\ \-\ included|jujitsu\ voucher\ benefit\ \-\ provided|jujitsu\ voucher\ benefits\ \-\ provided|a\ monthly\ jujitsu\ voucher\ benefit|a\ monthly\ jujitsu\ voucher\ benefits|the\ monthly\ jujitsu\ voucher\ benefit|jujitsu\ voucher\ benefit\ per\ month|jujitsu\ voucher\ benefits\ per\ month|jujitsu\ voucher\ benefit\ per\ year|jujitsu\ voucher\ benefits\ per\ year|jujitsu\ voucher\ benefit\ \(worth\ \$100\)|jujitsu\ voucher\ benefits\ \(worth\ \$100\)|jujitsu\ voucher\ benefit\ \&\ more|jujitsu\ voucher\ benefits\ \&\ more|jujitsu\ voucher\ benefit\ from\ day\ one|jujitsu\ voucher\ benefits\ from\ day\ one|jujitsu\ voucher\ benefit\ for\ every\ employee|jujitsu\ voucher\ benefits\ for\ every\ employee|jujitsu\ voucher\ benefit\ for\ each\ employee|jujitsu\ voucher\ benefits\ for\ each\ employee|jujitsu\ voucher\ benefit\ for\ every\ worker|jujitsu\ voucher\ benefits\ for\ every\ worker|jujitsu\ voucher\ benefit\ for\ each\ worker|jujitsu\ voucher\ benefits\ for\ each\ worker|jujitsu\ voucher\ benefit\ for\ employee|jujitsu\ voucher\ benefits\ for\ employee|jujitsu\ voucher\ benefit\ for\ worker|jujitsu\ voucher\ benefits\ for\ worker|jujitsu\ voucher\ benefit\ for\ all\ the\ staff|jujitsu\ voucher\ benefits\ for\ all\ the\ staff|jujitsu\ voucher\ benefit\ for\ all\ the\ employees|jujitsu\ voucher\ benefits\ for\ all\ the\ employees|jujitsu\ voucher\ benefit\ perks|jujitsu\ voucher\ benefits\ perks|jujitsu\ voucher\ benefit\ weekly|jujitsu\ voucher\ benefits\ weekly|jujitsu\ voucher\ benefit\ \$700|jujitsu\ voucher\ benefits\ \$700|jujitsu\ voucher\ benefit\ \$500|jujitsu\ voucher\ benefits\ \$500|jujitsu\ voucher\ benefit\ worth\ \$950|jujitsu\ voucher\ benefits\ worth\ \$950|jujitsu\ voucher\ benefit\ worth\ \$700|jujitsu\ voucher\ benefits\ worth\ \$700|jujitsu\ voucher\ benefit\ up\ to\ \$700|jujitsu\ voucher\ benefits\ up\ to\ \$700|jujitsu\ voucher\ benefit\ for\ sons|jujitsu\ voucher\ benefits\ for\ sons|jujitsu\ voucher\ benefit\ for\ daughters|jujitsu\ voucher\ benefits\ for\ daughters|jujitsu\ voucher\ benefit\ for\ siblings|jujitsu\ voucher\ benefits\ for\ siblings|jujitsu\ voucher\ benefit\ for\ brothers|jujitsu\ voucher\ benefits\ for\ brothers|jujitsu\ voucher\ benefit\ for\ sisters|jujitsu\ voucher\ benefits\ for\ sisters|jujitsu\ voucher\ benefit\ for\ husbands|jujitsu\ voucher\ benefits\ for\ husbands|jujitsu\ voucher\ benefit\ for\ wives|jujitsu\ voucher\ benefits\ for\ wives|jujitsu\ voucher\ benefit\ for\ grandchildren|jujitsu\ voucher\ benefits\ for\ grandchildren|jujitsu\ voucher\ benefit\ for\ nieces|jujitsu\ voucher\ benefits\ for\ nieces|jujitsu\ voucher\ benefit\ for\ nephews|jujitsu\ voucher\ benefits\ for\ nephews|jujitsu\ voucher\ benefit\ for\ uncles|jujitsu\ voucher\ benefits\ for\ uncles|jujitsu\ voucher\ benefit\ for\ aunts|jujitsu\ voucher\ benefits\ for\ aunts|jujitsu\ voucher\ benefit\ for\ cousins|jujitsu\ voucher\ benefits\ for\ cousins|jujitsu\ voucher\ benefit\ wallet|jujitsu\ voucher\ benefits\ wallet|jujitsu\ voucher\ benefit\ gift|jujitsu\ voucher\ benefits\ gift|jujitsu\ voucher\ benefit\ coupon|jujitsu\ voucher\ benefits\ coupon|jujitsu\ voucher\ benefit\ deal|jujitsu\ voucher\ benefits\ deal|jujitsu\ voucher\ benefit\ credit\ card|jujitsu\ voucher\ benefits\ credit\ card|jujitsu\ voucher\ benefit\ gift\ card|jujitsu\ voucher\ benefits\ gift\ card|jujitsu\ voucher\ benefit\ \$2000|jujitsu\ voucher\ benefits\ \$2000|jujitsu\ voucher\ benefit\ worth\ \$2000|jujitsu\ voucher\ benefits\ worth\ \$2000|jujitsu\ voucher\ benefit\ up\ to\ \$2000|jujitsu\ voucher\ benefits\ up\ to\ \$2000|jujitsu\ voucher\ benefit\ \$325|jujitsu\ voucher\ benefits\ \$325|jujitsu\ voucher\ benefit\ \$375|jujitsu\ voucher\ benefits\ \$375|jujitsu\ voucher\ benefit…|jujitsu\ voucher\ benefits…|jujitsu\ voucher\ benefit\ …|jujitsu\ voucher\ benefits\ …|jujitsu\ voucher\ benefit\-|jujitsu\ voucher\ benefits\-|jujitsu\ voucher\ benefit\ \-|jujitsu\ voucher\ benefits\ \-|jujitsu\ voucher\ benefit–|jujitsu\ voucher\ benefits–|jujitsu\ voucher\ benefit—|jujitsu\ voucher\ benefits—|jujitsu\ voucher\ benefit\ wallet\ for\ employees|jujitsu\ voucher\ benefits\ wallet\ for\ employees|jujitsu\ voucher\ benefit\ wallet\ for\ staff|jujitsu\ voucher\ benefits\ wallet\ for\ staff|jujitsu\ voucher\ benefit\ for\ in\-laws|jujitsu\ voucher\ benefits\ for\ in\-laws|jujitsu\ voucher\ benefit\ for\ stepchildren|jujitsu\ voucher\ benefits\ for\ stepchildren|jujitsu\ voucher\ benefit\ for\ stepkids|jujitsu\ voucher\ benefits\ for\ stepkids|jujitsu\ voucher\ benefit\ for\ foster\ children|jujitsu\ voucher\ benefits\ for\ foster\ children|jujitsu\ voucher\ benefit\ for\ adopted\ children|jujitsu\ voucher\ benefits\ for\ adopted\ children|jujitsu\ voucher\ benefit\ for\ godchildren|jujitsu\ voucher\ benefits\ for\ godchildren|jujitsu\ voucher\ benefit\ for\ grandsons|jujitsu\ voucher\ benefits\ for\ grandsons|jujitsu\ voucher\ benefit\ for\ granddaughters|jujitsu\ voucher\ benefits\ for\ granddaughters|jujitsu\ voucher\ benefit\ for\ great\-grandchildren|jujitsu\ voucher\ benefits\ for\ great\-grandchildren|jujitsu\ voucher\ benefit\ for\ parents\-in\-law|jujitsu\ voucher\ benefits\ for\ parents\-in\-law|jujitsu\ voucher\ benefit\ for\ mothers\-in\-law|jujitsu\ voucher\ benefits\ for\ mothers\-in\-law|jujitsu\ voucher\ benefit\ for\ fathers\-in\-law|jujitsu\ voucher\ benefits\ for\ fathers\-in\-law|jujitsu\ voucher\ benefit\ for\ sisters\-in\-law|jujitsu\ voucher\ benefits\ for\ sisters\-in\-law|jujitsu\ voucher\ benefit\ for\ brothers\-in\-law|jujitsu\ voucher\ benefits\ for\ brothers\-in\-law|jujitsu\ voucher\ benefit\ check|jujitsu\ voucher\ benefits\ check|jujitsu\ voucher\ benefit\ payout|jujitsu\ voucher\ benefits\ payout|jujitsu\ voucher\ benefit\ app|jujitsu\ voucher\ benefits\ app|jujitsu\ voucher\ benefit\ portal|jujitsu\ voucher\ benefits\ portal|jujitsu\ voucher\ benefit\ account|jujitsu\ voucher\ benefits\ account|jujitsu\ voucher\ benefit\ balance|jujitsu\ voucher\ benefits\ balance|jujitsu\ voucher\ benefit\ \$2500|jujitsu\ voucher\ benefits\ \$2500|jujitsu\ voucher\ benefit\ worth\ \$2500|jujitsu\ voucher\ benefits\ worth\ \$2500|jujitsu\ voucher\ benefit\ up\ to\ \$2500|jujitsu\ voucher\ benefits\ up\ to\ \$2500|jujitsu\ voucher\ benefit\ \$100|jujitsu\ voucher\ benefits\ \$100|jujitsu\ voucher\ benefit\ \$425|jujitsu\ voucher\ benefits\ \$425|jujitsu\ voucher\ benefit\ \$475|jujitsu\ voucher\ benefits\ \$475|jujitsu\ voucher\ benefit\ each\ month|jujitsu\ voucher\ benefits\ each\ month|jujitsu\ voucher\ benefit\ every\ month|jujitsu\ voucher\ benefits\ every\ month|jujitsu\ voucher\ benefit\ each\ year|jujitsu\ voucher\ benefits\ each\ year|jujitsu\ voucher\ benefit\ every\ year|jujitsu\ voucher\ benefits\ every\ year|jujitsu\ voucher\ benefit\ each\ week|jujitsu\ voucher\ benefits\ each\ week|jujitsu\ voucher\ benefit\ every\ week|jujitsu\ voucher\ benefits\ every\ week|jujitsu\ voucher\ benefit\ each\ day|jujitsu\ voucher\ benefits\ each\ day|jujitsu\ voucher\ benefit\ every\ day|jujitsu\ voucher\ benefits\ every\ day|jujitsu\ voucher\ benefit\ per\ week|jujitsu\ voucher\ benefits\ per\ week|jujitsu\ voucher\ benefit\ per\ day|jujitsu\ voucher\ benefits\ per\ day|jujitsu\ voucher\ benefit;|jujitsu\ voucher\ benefits;|jujitsu\ voucher\ benefit,|jujitsu\ voucher\ benefits,|jujitsu\ voucher\ benefit\ check\ for\ employees|jujitsu\ voucher\ benefits\ check\ for\ employees|jujitsu\ voucher\ benefit\ account\ for\ staff|jujitsu\ voucher\ benefits\ account\ for\ staff|free\ jujitsu\ voucher\ benefits\ for\ all\ staff|free\ jujitsu\ voucher\ benefit\ for\ all\ employees|free\ jujitsu\ voucher\ benefits\ for\ all\ employees|free\ jujitsu\ voucher\ benefits\ for\ team|free\ jujitsu\ voucher\ benefit\ for\ volunteers|free\ jujitsu\ voucher\ benefits\ for\ volunteers|free\ jujitsu\ voucher\ benefit\ for\ workers|free\ jujitsu\ voucher\ benefits\ for\ workers|free\ jujitsu\ voucher\ benefit\ for\ everyone|free\ jujitsu\ voucher\ benefits\ for\ everyone|free\ jujitsu\ voucher\ benefit\ for\ team\ members|free\ jujitsu\ voucher\ benefits\ for\ team\ members|free\ jujitsu\ voucher\ benefit\ for\ colleagues|free\ jujitsu\ voucher\ benefits\ for\ colleagues|includes\ jujitsu\ voucher\ benefit\ for\ staff|includes\ jujitsu\ voucher\ benefits\ for\ staff|includes\ jujitsu\ voucher\ benefit\ for\ employees|includes\ jujitsu\ voucher\ benefits\ for\ employees|includes\ jujitsu\ voucher\ benefit\ for\ all\ staff|includes\ jujitsu\ voucher\ benefits\ for\ all\ staff|includes\ jujitsu\ voucher\ benefit\ for\ all\ employees|includes\ jujitsu\ voucher\ benefits\ for\ all\ employees|includes\ jujitsu\ voucher\ benefit\ for\ team|includes\ jujitsu\ voucher\ benefits\ for\ team|includes\ jujitsu\ voucher\ benefit\ for\ volunteers|includes\ jujitsu\ voucher\ benefits\ for\ volunteers|includes\ jujitsu\ voucher\ benefit\ for\ workers|includes\ jujitsu\ voucher\ benefits\ for\ workers|includes\ jujitsu\ voucher\ benefit\ for\ everyone|includes\ jujitsu\ voucher\ benefits\ for\ everyone|includes\ jujitsu\ voucher\ benefit\ for\ team\ members|includes\ jujitsu\ voucher\ benefits\ for\ team\ members|includes\ jujitsu\ voucher\ benefit\ for\ colleagues|includes\ jujitsu\ voucher\ benefits\ for\ colleagues|with\ jujitsu\ voucher\ benefit\ for\ staff|with\ jujitsu\ voucher\ benefits\ for\ staff|with\ jujitsu\ voucher\ benefit\ for\ employees|with\ jujitsu\ voucher\ benefits\ for\ employees|with\ jujitsu\ voucher\ benefit\ for\ all\ staff|with\ jujitsu\ voucher\ benefits\ for\ all\ staff|with\ jujitsu\ voucher\ benefit\ for\ all\ employees|with\ jujitsu\ voucher\ benefits\ for\ all\ employees|with\ jujitsu\ voucher\ benefit\ for\ team|with\ jujitsu\ voucher\ benefits\ for\ team|with\ jujitsu\ voucher\ benefit\ for\ volunteers|with\ jujitsu\ voucher\ benefits\ for\ volunteers|with\ jujitsu\ voucher\ benefit\ for\ workers|with\ jujitsu\ voucher\ benefits\ for\ workers|with\ jujitsu\ voucher\ benefit\ for\ everyone|with\ jujitsu\ voucher\ benefits\ for\ everyone|with\ jujitsu\ voucher\ benefit\ for\ team\ members|with\ jujitsu\ voucher\ benefits\ for\ team\ members|with\ jujitsu\ voucher\ benefit\ for\ colleagues|with\ jujitsu\ voucher\ benefits\ for\ colleagues|our\ jujitsu\ voucher\ benefits\ for\ employees|our\ jujitsu\ voucher\ benefit\ for\ all\ staff|our\ jujitsu\ voucher\ benefits\ for\ all\ staff|our\ jujitsu\ voucher\ benefit\ for\ all\ employees|our\ jujitsu\ voucher\ benefits\ for\ all\ employees|our\ jujitsu\ voucher\ benefits\ for\ team|our\ jujitsu\ voucher\ benefit\ for\ volunteers|our\ jujitsu\ voucher\ benefits\ for\ volunteers|our\ jujitsu\ voucher\ benefit\ for\ workers|our\ jujitsu\ voucher\ benefits\ for\ workers|our\ jujitsu\ voucher\ benefit\ for\ everyone|our\ jujitsu\ voucher\ benefits\ for\ everyone|our\ jujitsu\ voucher\ benefit\ for\ team\ members|our\ jujitsu\ voucher\ benefits\ for\ team\ members|our\ jujitsu\ voucher\ benefit\ for\ colleagues|our\ jujitsu\ voucher\ benefits\ for\ colleagues|your\ jujitsu\ voucher\ benefits\ for\ staff|your\ jujitsu\ voucher\ benefit\ for\ employees|your\ jujitsu\ voucher\ benefits\ for\ employees|your\ jujitsu\ voucher\ benefit\ for\ all\ staff|your\ jujitsu\ voucher\ benefits\ for\ all\ staff|your\ jujitsu\ voucher\ benefit\ for\ all\ employees|your\ jujitsu\ voucher\ benefits\ for\ all\ employees|your\ jujitsu\ voucher\ benefit\ for\ team|your\ jujitsu\ voucher\ benefits\ for\ team|your\ jujitsu\ voucher\ benefit\ for\ volunteers|your\ jujitsu\ voucher\ benefits\ for\ volunteers|your\ jujitsu\ voucher\ benefit\ for\ workers|your\ jujitsu\ voucher\ benefits\ for\ workers|your\ jujitsu\ voucher\ benefit\ for\ everyone|your\ jujitsu\ voucher\ benefits\ for\ everyone|your\ jujitsu\ voucher\ benefit\ for\ team\ members|your\ jujitsu\ voucher\ benefits\ for\ team\ members|your\ jujitsu\ voucher\ benefit\ for\ colleagues|your\ jujitsu\ voucher\ benefits\ for\ colleagues|jujitsu\ voucher\ benefit\ for\ widows|jujitsu\ voucher\ benefits\ for\ widows|jujitsu\ voucher\ benefit\ for\ widowers|jujitsu\ voucher\ benefits\ for\ widowers|jujitsu\ voucher\ benefit\ for\ orphans|jujitsu\ voucher\ benefits\ for\ orphans|jujitsu\ voucher\ benefit\ for\ foster\ parents|jujitsu\ voucher\ benefits\ for\ foster\ parents|jujitsu\ voucher\ benefit\ for\ single\ parents|jujitsu\ voucher\ benefits\ for\ single\ parents|jujitsu\ voucher\ benefit\ for\ new\ parents|jujitsu\ voucher\ benefits\ for\ new\ parents|jujitsu\ voucher\ benefit\ for\ expecting\ mothers|jujitsu\ voucher\ benefits\ for\ expecting\ mothers|jujitsu\ voucher\ benefit\ for\ pregnant\ women|jujitsu\ voucher\ benefits\ for\ pregnant\ women|jujitsu\ voucher\ benefit\ helpline|jujitsu\ voucher\ benefits\ helpline|jujitsu\ voucher\ benefit\ hotline|jujitsu\ voucher\ benefits\ hotline|jujitsu\ voucher\ benefit\ center|jujitsu\ voucher\ benefits\ center|jujitsu\ voucher\ benefit\ centre|jujitsu\ voucher\ benefits\ centre|jujitsu\ voucher\ benefit\ office|jujitsu\ voucher\ benefits\ office|jujitsu\ voucher\ benefit\ desk|jujitsu\ voucher\ benefits\ desk|jujitsu\ voucher\ benefit\ line|jujitsu\ voucher\ benefits\ line|jujitsu\ voucher\ benefit\ \$3000|jujitsu\ voucher\ benefits\ \$3000|jujitsu\ voucher\ benefit\ worth\ \$3000|jujitsu\ voucher\ benefits\ worth\ \$3000|jujitsu\ voucher\ benefit\ up\ to\ \$3000|jujitsu\ voucher\ benefits\ up\ to\ \$3000|jujitsu\ voucher\ benefit\ \$525|jujitsu\ voucher\ benefits\ \$525|jujitsu\ voucher\ benefit\ \$575|jujitsu\ voucher\ benefits\ \$575|jujitsu\ voucher\ benefit\ twice\ a\ month|jujitsu\ voucher\ benefits\ twice\ a\ month|jujitsu\ voucher\ benefit\ twice\ a\ year|jujitsu\ voucher\ benefits\ twice\ a\ year|jujitsu\ voucher\ benefit\ once\ a\ month|jujitsu\ voucher\ benefits\ once\ a\ month|jujitsu\ voucher\ benefit\ once\ a\ year|jujitsu\ voucher\ benefits\ once\ a\ year|jujitsu\ voucher\ benefit\.\.|jujitsu\ voucher\ benefits\.\.|free\ jujitsu\-voucher\ benefit|free\ jujitsu\-voucher\ benefits|includes\ jujitsu\-voucher\ benefit|includes\ jujitsu\-voucher\ benefits|with\ jujitsu\-voucher\ benefit|with\ jujitsu\-voucher\ benefits|our\ jujitsu\-voucher\ benefit|our\ jujitsu\-voucher\ benefits|your\ jujitsu\-voucher\ benefit|your\ jujitsu\-voucher\ benefits|a\ jujitsu\-voucher\ benefits|the\ jujitsu\-voucher\ benefit|monthly\ jujitsu\-voucher\ benefit|monthly\ jujitsu\-voucher\ benefits|annual\ jujitsu\-voucher\ benefit|annual\ jujitsu\-voucher\ benefits|generous\ jujitsu\-voucher\ benefit|generous\ jujitsu\-voucher\ benefits|paid\ jujitsu\-voucher\ benefit|paid\ jujitsu\-voucher\ benefits|jujitsu\-voucher\ benefits\ for\ employees|jujitsu\-voucher\ benefits\ for\ all\ staff|jujitsu\-voucher\ benefits\ for\ all\ employees|jujitsu\-voucher\ benefits\ for\ team|jujitsu\-voucher\ benefit\ for\ volunteers|jujitsu\-voucher\ benefits\ for\ volunteers|jujitsu\-voucher\ benefit\ for\ workers|jujitsu\-voucher\ benefits\ for\ workers|jujitsu\-voucher\ benefit\ for\ everyone|jujitsu\-voucher\ benefits\ for\ everyone|jujitsu\-voucher\ benefit\ for\ team\ members|jujitsu\-voucher\ benefits\ for\ team\ members|jujitsu\-voucher\ benefit\ for\ colleagues|jujitsu\-voucher\ benefits\ for\ colleagues|jujitsu\-voucher\ benefit\ for\ contractors|jujitsu\-voucher\ benefits\ for\ contractors|jujitsu\-voucher\ benefit\ for\ interns|jujitsu\-voucher\ benefits\ for\ interns|jujitsu\-voucher\ benefit\ package|jujitsu\-voucher\ benefits\ package|jujitsu\-voucher\ benefit\ scheme|jujitsu\-voucher\ benefits\ scheme|jujitsu\-voucher\ benefit\ policy|jujitsu\-voucher\ benefits\ policy|jujitsu\-voucher\ benefit\ perk|jujitsu\-voucher\ benefits\ perk|jujitsu\-voucher\ benefit\ options|jujitsu\-voucher\ benefits\ options|jujitsu\ voucher\ benefit\ \$3500|jujitsu\ voucher\ benefits\ \$3500|jujitsu\ voucher\ benefit\ worth\ \$3500|jujitsu\ voucher\ benefits\ worth\ \$3500|jujitsu\ voucher\ benefit\ up\ to\ \$3500|jujitsu\ voucher\ benefits\ up\ to\ \$3500|jujitsu\ voucher\ benefit\ \$625|jujitsu\ voucher\ benefits\ \$625|jujitsu\ voucher\ benefit\ \$675|jujitsu\ voucher\ benefits\ \$675|jujitsu\ voucher\ benefit\ for\ stepparents|jujitsu\ voucher\ benefits\ for\ stepparents|jujitsu\ voucher\ benefit\ for\ stepmothers|jujitsu\ voucher\ benefits\ for\ stepmothers|jujitsu\ voucher\ benefit\ for\ stepfathers|jujitsu\ voucher\ benefits\ for\ stepfathers|jujitsu\ voucher\ benefit\ for\ godparents|jujitsu\ voucher\ benefits\ for\ godparents|jujitsu\ voucher\ benefit\ for\ godmothers|jujitsu\ voucher\ benefits\ for\ godmothers|jujitsu\ voucher\ benefit\ for\ godfathers|jujitsu\ voucher\ benefits\ for\ godfathers|jujitsu\ voucher\ benefit\ for\ boyfriends|jujitsu\ voucher\ benefits\ for\ boyfriends|jujitsu\ voucher\ benefit\ for\ girlfriends|jujitsu\ voucher\ benefits\ for\ girlfriends|jujitsu\ voucher\ benefit\ marketplace|jujitsu\ voucher\ benefits\ marketplace|jujitsu\ voucher\ benefit\ store|jujitsu\ voucher\ benefits\ store|jujitsu\ voucher\ benefit\ shop|jujitsu\ voucher\ benefits\ shop|jujitsu\ voucher\ benefit\ catalog|jujitsu\ voucher\ benefits\ catalog|jujitsu\ voucher\ benefit\ catalogue|jujitsu\ voucher\ benefits\ catalogue|jujitsu\ voucher\ benefit\ directory|jujitsu\ voucher\ benefits\ directory|jujitsu\ voucher\ benefit\ guide|jujitsu\ voucher\ benefits\ guide|jujitsu\ voucher\ benefit\ handbook|jujitsu\ voucher\ benefits\ handbook|jujitsu\ voucher\ benefit\ every\ other\ month|jujitsu\ voucher\ benefits\ every\ other\ month|jujitsu\ voucher\ benefit\ every\ other\ year|jujitsu\ voucher\ benefits\ every\ other\ year|jujitsu\ voucher\ benefit\ every\ other\ week|jujitsu\ voucher\ benefits\ every\ other\ week|jujitsu\ voucher\ benefit\ twice\ weekly|jujitsu\ voucher\ benefits\ twice\ weekly|jujitsu\ voucher\ benefit\ twice\ monthly|jujitsu\ voucher\ benefits\ twice\ monthly|jujitsu\ voucher\ benefit\ twice\ yearly|jujitsu\ voucher\ benefits\ twice\ yearly|jujitsu\ voucher\ benefit\ once\ weekly|jujitsu\ voucher\ benefits\ once\ weekly|jujitsu\ voucher\ benefits\.\.\.|"jujitsu\ voucher\ benefit"|"jujitsu\ voucher\ benefits"|'jujitsu\ voucher\ benefit'|'jujitsu\ voucher\ benefits'|“jujitsu\ voucher\ benefit”|“jujitsu\ voucher\ benefits”|‘jujitsu\ voucher\ benefit’|‘jujitsu\ voucher\ benefits’|\[jujitsu\ voucher\ benefit\]|\[jujitsu\ voucher\ benefits\]|\{jujitsu\ voucher\ benefit\}|\{jujitsu\ voucher\ benefits\}|«jujitsu\ voucher\ benefit»|«jujitsu\ voucher\ benefits»|\(jujitsu\ voucher\ benefit|\(jujitsu\ voucher\ benefits|\[jujitsu\ voucher\ benefit|\[jujitsu\ voucher\ benefits|jujitsu​\ voucher\ benefit|jujitsu​\ voucher\ benefits|jujitsu\ voucher\ bene​fit|jujitsu\ voucher\ bene​fits|jujitsu‌\ voucher\ benefit|jujitsu‌\ voucher\ benefits|jujitsu\ voucher\ bene‌fit|jujitsu\ voucher\ bene‌fits|jujitsu‍\ voucher\ benefit|jujitsu‍\ voucher\ benefits|jujitsu\ voucher\ bene‍fit|jujitsu\ voucher\ bene‍fits|jujitsu­\ voucher\ benefit|jujitsu­\ voucher\ benefits|jujitsu\ voucher\ bene­fit|jujitsu\ voucher\ bene­fits|jujitsu⁠\ voucher\ benefit|jujitsu⁠\ voucher\ benefits|jujitsu\ voucher\ bene⁠fit|jujitsu\ voucher\ bene⁠fits|jujitsu﻿\ voucher\ benefit|jujitsu﻿\ voucher\ benefits|jujitsu\ voucher\ bene﻿fit|jujitsu\ voucher\ bene﻿fits|jujitsu\ voucher\ benefit\ \&\ perks|jujitsu\ voucher\ benefits\ \&\ perks|jujitsu\ voucher\ benefit\ \+\ perks|jujitsu\ voucher\ benefits\ \+\ perks|jujitsu\ voucher\ benefit\ \&\ benefits|jujitsu\ voucher\ benefits\ \&\ benefits|jujitsu\ voucher\ benefit\ \+\ benefits|jujitsu\ voucher\ benefits\ \+\ benefits|jujitsu\ voucher\ benefit\ \&\ extras|jujitsu\ voucher\ benefits\ \&\ extras|jujitsu\ voucher\ benefit\ \+\ extras|jujitsu\ voucher\ benefits\ \+\ extras|plus\ jujitsu\ voucher\ benefit|plus\ jujitsu\ voucher\ benefits|plus\ jujitsu\ voucher\ benefit\ program|plus\ jujitsu\ voucher\ benefits\ program|also\ jujitsu\ voucher\ benefit|also\ jujitsu\ voucher\ benefits|also\ jujitsu\ voucher\ benefit\ program|also\ jujitsu\ voucher\ benefits\ program|our\ jujitsu\ voucher\ benefit\ scheme|our\ jujitsu\ voucher\ benefits\ scheme|our\ jujitsu\ voucher\ benefit\ perk|our\ jujitsu\ voucher\ benefits\ perk|your\ jujitsu\ voucher\ benefits\ program|your\ jujitsu\ voucher\ benefits\ plan|your\ jujitsu\ voucher\ benefit\ package|your\ jujitsu\ voucher\ benefits\ package|your\ jujitsu\ voucher\ benefit\ scheme|your\ jujitsu\ voucher\ benefits\ scheme|your\ jujitsu\ voucher\ benefit\ perk|your\ jujitsu\ voucher\ benefits\ perk|the\ jujitsu\ voucher\ benefits\ program|the\ jujitsu\ voucher\ benefits\ scheme|the\ jujitsu\ voucher\ benefits\ perk|a\ jujitsu\ voucher\ benefits\ scheme|a\ jujitsu\ voucher\ benefits\ perk|free\ jujitsu\ voucher\ benefit\ package|free\ jujitsu\ voucher\ benefits\ package|free\ jujitsu\ voucher\ benefit\ scheme|free\ jujitsu\ voucher\ benefits\ scheme|free\ jujitsu\ voucher\ benefit\ perk|free\ jujitsu\ voucher\ benefits\ perk|staff\ jujitsu\ voucher\ benefits\ program|staff\ jujitsu\ voucher\ benefit\ plan|staff\ jujitsu\ voucher\ benefits\ plan|staff\ jujitsu\ voucher\ benefit\ package|staff\ jujitsu\ voucher\ benefits\ package|staff\ jujitsu\ voucher\ benefit\ scheme|staff\ jujitsu\ voucher\ benefits\ scheme|staff\ jujitsu\ voucher\ benefit\ perk|staff\ jujitsu\ voucher\ benefits\ perk|employee\ jujitsu\ voucher\ benefits\ plan|employee\ jujitsu\ voucher\ benefit\ package|employee\ jujitsu\ voucher\ benefits\ package|employee\ jujitsu\ voucher\ benefit\ scheme|employee\ jujitsu\ voucher\ benefits\ scheme|employee\ jujitsu\ voucher\ benefit\ perk|employee\ jujitsu\ voucher\ benefits\ perk|monthly\ jujitsu\ voucher\ benefit\ scheme|monthly\ jujitsu\ voucher\ benefits\ scheme|monthly\ jujitsu\ voucher\ benefit\ perk|monthly\ jujitsu\ voucher\ benefits\ perk|annual\ jujitsu\ voucher\ benefits\ program|annual\ jujitsu\ voucher\ benefits\ plan|annual\ jujitsu\ voucher\ benefits\ package|annual\ jujitsu\ voucher\ benefit\ scheme|annual\ jujitsu\ voucher\ benefits\ scheme|annual\ jujitsu\ voucher\ benefit\ perk|annual\ jujitsu\ voucher\ benefits\ perk|generous\ jujitsu\ voucher\ benefits\ plan|generous\ jujitsu\ voucher\ benefits\ package|generous\ jujitsu\ voucher\ benefit\ scheme|generous\ jujitsu\ voucher\ benefits\ scheme|generous\ jujitsu\ voucher\ benefit\ perk|generous\ jujitsu\ voucher\ benefits\ perk|paid\ jujitsu\ voucher\ benefit\ program|paid\ jujitsu\ voucher\ benefits\ program|paid\ jujitsu\ voucher\ benefit\ plan|paid\ jujitsu\ voucher\ benefits\ plan|paid\ jujitsu\ voucher\ benefit\ package|paid\ jujitsu\ voucher\ benefits\ package|paid\ jujitsu\ voucher\ benefit\ scheme|paid\ jujitsu\ voucher\ benefits\ scheme|paid\ jujitsu\ voucher\ benefit\ perk|paid\ jujitsu\ voucher\ benefits\ perk|includes\ jujitsu\ voucher\ benefits\ program|includes\ jujitsu\ voucher\ benefit\ plan|includes\ jujitsu\ voucher\ benefits\ plan|includes\ jujitsu\ voucher\ benefit\ package|includes\ jujitsu\ voucher\ benefits\ package|includes\ jujitsu\ voucher\ benefit\ scheme|includes\ jujitsu\ voucher\ benefits\ scheme|includes\ jujitsu\ voucher\ benefit\ perk|includes\ jujitsu\ voucher\ benefits\ perk|with\ jujitsu\ voucher\ benefit\ program|with\ jujitsu\ voucher\ benefits\ program|with\ jujitsu\ voucher\ benefit\ plan|with\ jujitsu\ voucher\ benefits\ plan|with\ jujitsu\ voucher\ benefit\ package|with\ jujitsu\ voucher\ benefits\ package|with\ jujitsu\ voucher\ benefit\ scheme|with\ jujitsu\ voucher\ benefits\ scheme|with\ jujitsu\ voucher\ benefit\ perk|with\ jujitsu\ voucher\ benefits\ perk|jujitsu\ voucher\ benefit\ for\ fiances|jujitsu\ voucher\ benefits\ for\ fiances|jujitsu\ voucher\ benefit\ for\ fiancees|jujitsu\ voucher\ benefits\ for\ fiancees|jujitsu\ voucher\ benefit\ for\ roommates|jujitsu\ voucher\ benefits\ for\ roommates|jujitsu\ voucher\ benefit\ for\ housemates|jujitsu\ voucher\ benefits\ for\ housemates|jujitsu\ voucher\ benefit\ for\ neighbors|jujitsu\ voucher\ benefits\ for\ neighbors|jujitsu\ voucher\ benefit\ for\ neighbours|jujitsu\ voucher\ benefits\ for\ neighbours|jujitsu\ voucher\ benefit\ for\ guests|jujitsu\ voucher\ benefits\ for\ guests|jujitsu\ voucher\ benefit\ for\ visitors|jujitsu\ voucher\ benefits\ for\ visitors|jujitsu\ voucher\ benefit\ lounge|jujitsu\ voucher\ benefits\ lounge|jujitsu\ voucher\ benefit\ room|jujitsu\ voucher\ benefits\ room|jujitsu\ voucher\ benefit\ space|jujitsu\ voucher\ benefits\ space|jujitsu\ voucher\ benefit\ area|jujitsu\ voucher\ benefits\ area|jujitsu\ voucher\ benefit\ zone|jujitsu\ voucher\ benefits\ zone|jujitsu\ voucher\ benefit\ corner|jujitsu\ voucher\ benefits\ corner|jujitsu\ voucher\ benefit\ hub|jujitsu\ voucher\ benefits\ hub|jujitsu\ voucher\ benefit\ club|jujitsu\ voucher\ benefits\ club|jujitsu\ voucher\ benefit\ \$4000|jujitsu\ voucher\ benefits\ \$4000|jujitsu\ voucher\ benefit\ worth\ \$4000|jujitsu\ voucher\ benefits\ worth\ \$4000|jujitsu\ voucher\ benefit\ up\ to\ \$4000|jujitsu\ voucher\ benefits\ up\ to\ \$4000|jujitsu\ voucher\ benefit\ \$725|jujitsu\ voucher\ benefits\ \$725|jujitsu\ voucher\ benefit\ \$775|jujitsu\ voucher\ benefits\ \$775|jujitsu\ voucher\ benefit\ every\ fortnight|jujitsu\ voucher\ benefits\ every\ fortnight|jujitsu\ voucher\ benefit\ fortnightly|jujitsu\ voucher\ benefits\ fortnightly|jujitsu\ voucher\ benefit\ biweekly|jujitsu\ voucher\ benefits\ biweekly|jujitsu\ voucher\ benefit\ every\ two\ weeks|jujitsu\ voucher\ benefits\ every\ two\ weeks|jujitsu\ voucher\ benefit\ every\ two\ months|jujitsu\ voucher\ benefits\ every\ two\ months|jujitsu\ voucher\ benefit\~|jujitsu\ voucher\ benefits\~|jujitsu\ voucher\ benefit\*|jujitsu\ voucher\ benefits\*|jujitsu\ voucher\ benefit\ for\ landlords|jujitsu\ voucher\ benefits\ for\ landlords|jujitsu\ voucher\ benefit\ for\ landladies|jujitsu\ voucher\ benefits\ for\ landladies|jujitsu\ voucher\ benefit\ for\ tenants|jujitsu\ voucher\ benefits\ for\ tenants|jujitsu\ voucher\ benefit\ for\ renters|jujitsu\ voucher\ benefits\ for\ renters|jujitsu\ voucher\ benefit\ for\ homeowners|jujitsu\ voucher\ benefits\ for\ homeowners|jujitsu\ voucher\ benefit\ for\ residents|jujitsu\ voucher\ benefits\ for\ residents|jujitsu\ voucher\ benefit\ for\ occupants|jujitsu\ voucher\ benefits\ for\ occupants|jujitsu\ voucher\ benefit\ for\ dwellers|jujitsu\ voucher\ benefits\ for\ dwellers|jujitsu\ voucher\ benefit\ for\ lodgers|jujitsu\ voucher\ benefits\ for\ lodgers|jujitsu\ voucher\ benefit\ for\ boarders|jujitsu\ voucher\ benefits\ for\ boarders|jujitsu\ voucher\ benefit\ arena|jujitsu\ voucher\ benefits\ arena|jujitsu\ voucher\ benefit\ stadium|jujitsu\ voucher\ benefits\ stadium|jujitsu\ voucher\ benefit\ venue|jujitsu\ voucher\ benefits\ venue|jujitsu\ voucher\ benefit\ campus|jujitsu\ voucher\ benefits\ campus|jujitsu\ voucher\ benefit\ facility|jujitsu\ voucher\ benefits\ facility|jujitsu\ voucher\ benefit\ complex|jujitsu\ voucher\ benefits\ complex|jujitsu\ voucher\ benefit\ pavilion|jujitsu\ voucher\ benefits\ pavilion|jujitsu\ voucher\ benefit\ terrace|jujitsu\ voucher\ benefits\ terrace|jujitsu\ voucher\ benefit\ balcony|jujitsu\ voucher\ benefits\ balcony|jujitsu\ voucher\ benefit\ deck|jujitsu\ voucher\ benefits\ deck|jujitsu\ voucher\ benefit\ patio|jujitsu\ voucher\ benefits\ patio|jujitsu\ voucher\ benefit\ \$4500|jujitsu\ voucher\ benefits\ \$4500|jujitsu\ voucher\ benefit\ worth\ \$4500|jujitsu\ voucher\ benefits\ worth\ \$4500|jujitsu\ voucher\ benefit\ up\ to\ \$4500|jujitsu\ voucher\ benefits\ up\ to\ \$4500|jujitsu\ voucher\ benefit\ \$825|jujitsu\ voucher\ benefits\ \$825|jujitsu\ voucher\ benefit\ \$875|jujitsu\ voucher\ benefits\ \$875|jujitsu\ voucher\ benefit\ each\ quarter|jujitsu\ voucher\ benefits\ each\ quarter|jujitsu\ voucher\ benefit\ per\ quarter|jujitsu\ voucher\ benefits\ per\ quarter|jujitsu\ voucher\ benefit\ every\ semester|jujitsu\ voucher\ benefits\ every\ semester|jujitsu\ voucher\ benefit\ each\ semester|jujitsu\ voucher\ benefits\ each\ semester|jujitsu\ voucher\ benefit\ per\ semester|jujitsu\ voucher\ benefits\ per\ semester|jujitsu\ voucher\ benefit\ every\ trimester|jujitsu\ voucher\ benefits\ every\ trimester|jujitsu\ voucher\ benefit\^|jujitsu\ voucher\ benefits\^|jujitsu\ voucher\ benefit\#|jujitsu\ voucher\ benefits\#|jujitsu\ voucher\ benefit@|jujitsu\ voucher\ benefits@|•jujitsu\ voucher\ benefit|•jujitsu\ voucher\ benefits|\*\ jujitsu\ voucher\ benefit|\*\ jujitsu\ voucher\ benefits|>\ jujitsu\ voucher\ benefit|>\ jujitsu\ voucher\ benefits|—\ jujitsu\ voucher\ benefit|—\ jujitsu\ voucher\ benefits|–\ jujitsu\ voucher\ benefit|–\ jujitsu\ voucher\ benefits|enjoy\ jujitsu\ voucher\ benefit|enjoy\ jujitsu\ voucher\ benefits|enjoy\ jujitsu\ voucher\ benefit\ program|enjoy\ jujitsu\ voucher\ benefits\ program|get\ jujitsu\ voucher\ benefit|get\ jujitsu\ voucher\ benefits|get\ jujitsu\ voucher\ benefit\ program|get\ jujitsu\ voucher\ benefits\ program|receive\ jujitsu\ voucher\ benefit|receive\ jujitsu\ voucher\ benefits|receive\ jujitsu\ voucher\ benefit\ program|receive\ jujitsu\ voucher\ benefits\ program|offering\ jujitsu\ voucher\ benefit|offering\ jujitsu\ voucher\ benefits|offering\ jujitsu\ voucher\ benefit\ program|offering\ jujitsu\ voucher\ benefits\ program|providing\ jujitsu\ voucher\ benefit|providing\ jujitsu\ voucher\ benefits|providing\ jujitsu\ voucher\ benefit\ program|providing\ jujitsu\ voucher\ benefits\ program|featuring\ jujitsu\ voucher\ benefit|featuring\ jujitsu\ voucher\ benefits|featuring\ jujitsu\ voucher\ benefit\ program|featuring\ jujitsu\ voucher\ benefits\ program|jujitsu\ voucher\ benefit\ \&\ rewards|jujitsu\ voucher\ benefits\ \&\ rewards|jujitsu\ voucher\ benefit\ \+\ rewards|jujitsu\ voucher\ benefits\ \+\ rewards|jujitsu\ voucher\ benefit\ \&\ savings|jujitsu\ voucher\ benefits\ \&\ savings|jujitsu\ voucher\ benefit\ \+\ savings|jujitsu\ voucher\ benefits\ \+\ savings|jujitsu\ voucher\ benefit\ \&\ discounts|jujitsu\ voucher\ benefits\ \&\ discounts|jujitsu\ voucher\ benefit\ \+\ discounts|jujitsu\ voucher\ benefits\ \+\ discounts|‹jujitsu\ voucher\ benefit›|‹jujitsu\ voucher\ benefits›|„jujitsu\ voucher\ benefit“|„jujitsu\ voucher\ benefits“|〈jujitsu\ voucher\ benefit〉|〈jujitsu\ voucher\ benefits〉|​jujitsu\ voucher\ benefit|​jujitsu\ voucher\ benefits|jujitsu\ voucher\ benefit​|jujitsu\ voucher\ benefits​|⁠jujitsu\ voucher\ benefit|⁠jujitsu\ voucher\ benefits|jujitsu\ voucher\ benefit⁠|jujitsu\ voucher\ benefits⁠|﻿jujitsu\ voucher\ benefit|﻿jujitsu\ voucher\ benefits|jujitsu\ voucher\ benefit﻿|jujitsu\ voucher\ benefits﻿|great\ jujitsu\ voucher\ benefit|great\ jujitsu\ voucher\ benefits|great\ jujitsu\ voucher\ benefit\ program|discounted\ jujitsu\ voucher\ benefit|discounted\ jujitsu\ voucher\ benefits|discounted\ jujitsu\ voucher\ benefit\ program|employer\-paid\ jujitsu\ voucher\ benefit|employer\-paid\ jujitsu\ voucher\ benefits|employer\-paid\ jujitsu\ voucher\ benefit\ program|company\-paid\ jujitsu\ voucher\ benefit|company\-paid\ jujitsu\ voucher\ benefits|company\-paid\ jujitsu\ voucher\ benefit\ program|exclusive\ jujitsu\ voucher\ benefit|exclusive\ jujitsu\ voucher\ benefits|exclusive\ jujitsu\ voucher\ benefit\ program|premium\ jujitsu\ voucher\ benefit|premium\ jujitsu\ voucher\ benefits|premium\ jujitsu\ voucher\ benefit\ program|jujitsu\ voucher\ benefit\ after\ probation|jujitsu\ voucher\ benefits\ after\ probation|jujitsu\ voucher\ benefit\ for\ part\-time\ employees|jujitsu\ voucher\ benefits\ for\ part\-time\ employees|jujitsu\ voucher\ benefit\ for\ full\-time\ employees|jujitsu\ voucher\ benefits\ for\ full\-time\ employees|jujitsu\ voucher\ benefit\?\?|jujitsu\ voucher\ benefits\?\?|jujitsu\ voucher\ benefits!\?|jujitsu\ voucher\ benefit\ for\ customers|jujitsu\ voucher\ benefits\ for\ customers|jujitsu\ voucher\ benefit\ for\ clients|jujitsu\ voucher\ benefits\ for\ clients|jujitsu\ voucher\ benefits\ for\ members|jujitsu\ voucher\ benefit\ for\ subscribers|jujitsu\ voucher\ benefits\ for\ subscribers|jujitsu\ voucher\ benefit\ for\ patrons|jujitsu\ voucher\ benefits\ for\ patrons|jujitsu\ voucher\ benefit\ for\ shoppers|jujitsu\ voucher\ benefits\ for\ shoppers|jujitsu\ voucher\ benefit\ for\ buyers|jujitsu\ voucher\ benefits\ for\ buyers|jujitsu\ voucher\ benefit\ for\ users|jujitsu\ voucher\ benefits\ for\ users|jujitsu\ voucher\ benefit\ studio|jujitsu\ voucher\ benefits\ studio|jujitsu\ voucher\ benefit\ gymnasium|jujitsu\ voucher\ benefits\ gymnasium|jujitsu\ voucher\ benefit\ courtyard|jujitsu\ voucher\ benefits\ courtyard|jujitsu\ voucher\ benefit\ garden|jujitsu\ voucher\ benefits\ garden|jujitsu\ voucher\ benefit\ rooftop|jujitsu\ voucher\ benefits\ rooftop|jujitsu\ voucher\ benefit\ clubhouse|jujitsu\ voucher\ benefits\ clubhouse|jujitsu\ voucher\ benefit\ lodge|jujitsu\ voucher\ benefits\ lodge|jujitsu\ voucher\ benefit\ resort|jujitsu\ voucher\ benefits\ resort|jujitsu\ voucher\ benefit\ \$5000|jujitsu\ voucher\ benefits\ \$5000|jujitsu\ voucher\ benefit\ worth\ \$5000|jujitsu\ voucher\ benefits\ worth\ \$5000|jujitsu\ voucher\ benefit\ up\ to\ \$5000|jujitsu\ voucher\ benefits\ up\ to\ \$5000|jujitsu\ voucher\ benefit\ \$925|jujitsu\ voucher\ benefits\ \$925|jujitsu\ voucher\ benefit\ \$975|jujitsu\ voucher\ benefits\ \$975|jujitsu\ voucher\ benefit\ per\ annum|jujitsu\ voucher\ benefits\ per\ annum|jujitsu\ voucher\ benefit\ each\ trimester|jujitsu\ voucher\ benefits\ each\ trimester|jujitsu\ voucher\ benefit\ per\ trimester|jujitsu\ voucher\ benefits\ per\ trimester|jujitsu\ voucher\ benefit\ every\ academic\ year|jujitsu\ voucher\ benefits\ every\ academic\ year|jujitsu\ voucher\ benefit\ each\ academic\ year|jujitsu\ voucher\ benefits\ each\ academic\ year|claim\ jujitsu\ voucher\ benefit|claim\ jujitsu\ voucher\ benefits|redeem\ jujitsu\ voucher\ benefit|redeem\ jujitsu\ voucher\ benefits|unlock\ jujitsu\ voucher\ benefit|unlock\ jujitsu\ voucher\ benefits|access\ jujitsu\ voucher\ benefit|access\ jujitsu\ voucher\ benefits|explore\ jujitsu\ voucher\ benefit|explore\ jujitsu\ voucher\ benefits|discover\ jujitsu\ voucher\ benefit|discover\ jujitsu\ voucher\ benefits|jujitsu\ voucher\ benefit\ \&\ bonuses|jujitsu\ voucher\ benefits\ \&\ bonuses|jujitsu\ voucher\ benefit\ \+\ bonuses|jujitsu\ voucher\ benefits\ \+\ bonuses|jujitsu\ voucher\ benefit\ \&\ offers|jujitsu\ voucher\ benefits\ \&\ offers|jujitsu\ voucher\ benefit\ \+\ offers|jujitsu\ voucher\ benefits\ \+\ offers|jujitsu\ voucher\ benefit\ \&\ deals|jujitsu\ voucher\ benefits\ \&\ deals|jujitsu\ voucher\ benefit\ \+\ deals|jujitsu\ voucher\ benefits\ \+\ deals|《jujitsu\ voucher\ benefit》|《jujitsu\ voucher\ benefits》|「jujitsu\ voucher\ benefit」|「jujitsu\ voucher\ benefits」|【jujitsu\ voucher\ benefit】|【jujitsu\ voucher\ benefits】|jujitsu\ voucher\ benefit%|jujitsu\ voucher\ benefits%|amazing\ jujitsu\ voucher\ benefit|amazing\ jujitsu\ voucher\ benefits|amazing\ jujitsu\ voucher\ benefit\ program|wonderful\ jujitsu\ voucher\ benefit|wonderful\ jujitsu\ voucher\ benefits|wonderful\ jujitsu\ voucher\ benefit\ program|outstanding\ jujitsu\ voucher\ benefit|outstanding\ jujitsu\ voucher\ benefits|outstanding\ jujitsu\ voucher\ benefit\ program|exceptional\ jujitsu\ voucher\ benefit|exceptional\ jujitsu\ voucher\ benefits|exceptional\ jujitsu\ voucher\ benefit\ program|special\ jujitsu\ voucher\ benefit|special\ jujitsu\ voucher\ benefits|special\ jujitsu\ voucher\ benefit\ program|unique\ jujitsu\ voucher\ benefit|unique\ jujitsu\ voucher\ benefits|unique\ jujitsu\ voucher\ benefit\ program|\$200\ jujitsu\ voucher\ benefit|\$200\ jujitsu\ voucher\ benefits|\$500\ jujitsu\ voucher\ benefit|\$500\ jujitsu\ voucher\ benefits|jujitsu\ voucher\ benefit\ up\ to\ \$500|jujitsu\ voucher\ benefits\ up\ to\ \$500|jujitsu\ voucher\ benefit\ on\ fridays|jujitsu\ voucher\ benefits\ on\ fridays|jujitsu\ voucher\ benefit\ on\ weekends|jujitsu\ voucher\ benefits\ on\ weekends|jujitsu\ voucher\ benefit\ every\ friday|jujitsu\ voucher\ benefit\ each\ friday|jujitsu\ voucher\ benefit\ for\ athletes|jujitsu\ voucher\ benefits\ for\ athletes|jujitsu\ voucher\ benefit\ for\ players|jujitsu\ voucher\ benefits\ for\ players|jujitsu\ voucher\ benefit\ for\ coaches|jujitsu\ voucher\ benefits\ for\ coaches|jujitsu\ voucher\ benefit\ for\ referees|jujitsu\ voucher\ benefits\ for\ referees|jujitsu\ voucher\ benefit\ for\ spectators|jujitsu\ voucher\ benefits\ for\ spectators|jujitsu\ voucher\ benefit\ for\ fans|jujitsu\ voucher\ benefits\ for\ fans|jujitsu\ voucher\ benefit\ for\ supporters|jujitsu\ voucher\ benefits\ for\ supporters|jujitsu\ voucher\ benefit\ field|jujitsu\ voucher\ benefits\ field|jujitsu\ voucher\ benefit\ court|jujitsu\ voucher\ benefits\ court|jujitsu\ voucher\ benefit\ pitch|jujitsu\ voucher\ benefits\ pitch|jujitsu\ voucher\ benefit\ rink|jujitsu\ voucher\ benefits\ rink|jujitsu\ voucher\ benefit\ pool|jujitsu\ voucher\ benefits\ pool|jujitsu\ voucher\ benefit\ track|jujitsu\ voucher\ benefits\ track|jujitsu\ voucher\ benefit\ trail|jujitsu\ voucher\ benefits\ trail|jujitsu\ voucher\ benefit\ beach|jujitsu\ voucher\ benefits\ beach|jujitsu\ voucher\ benefit\ \$5500|jujitsu\ voucher\ benefits\ \$5500|jujitsu\ voucher\ benefit\ worth\ \$5500|jujitsu\ voucher\ benefits\ worth\ \$5500|jujitsu\ voucher\ benefit\ up\ to\ \$5500|jujitsu\ voucher\ benefits\ up\ to\ \$5500|jujitsu\ voucher\ benefit\ \$1025|jujitsu\ voucher\ benefits\ \$1025|jujitsu\ voucher\ benefit\ \$1075|jujitsu\ voucher\ benefits\ \$1075|jujitsu\ voucher\ benefit\ each\ season|jujitsu\ voucher\ benefits\ each\ season|jujitsu\ voucher\ benefit\ per\ season|jujitsu\ voucher\ benefits\ per\ season|jujitsu\ voucher\ benefit\ every\ term|jujitsu\ voucher\ benefits\ every\ term|jujitsu\ voucher\ benefit\ each\ term|jujitsu\ voucher\ benefits\ each\ term|jujitsu\ voucher\ benefit\ per\ term|jujitsu\ voucher\ benefits\ per\ term|join\ jujitsu\ voucher\ benefit|join\ jujitsu\ voucher\ benefits|try\ jujitsu\ voucher\ benefit|try\ jujitsu\ voucher\ benefits|book\ jujitsu\ voucher\ benefit|book\ jujitsu\ voucher\ benefits|reserve\ jujitsu\ voucher\ benefit|reserve\ jujitsu\ voucher\ benefits|schedule\ jujitsu\ voucher\ benefit|schedule\ jujitsu\ voucher\ benefits|attend\ jujitsu\ voucher\ benefit|attend\ jujitsu\ voucher\ benefits|jujitsu\ voucher\ benefit\ \&\ prizes|jujitsu\ voucher\ benefits\ \&\ prizes|jujitsu\ voucher\ benefit\ \+\ prizes|jujitsu\ voucher\ benefits\ \+\ prizes|jujitsu\ voucher\ benefit\ \&\ gifts|jujitsu\ voucher\ benefits\ \&\ gifts|jujitsu\ voucher\ benefit\ \+\ gifts|jujitsu\ voucher\ benefits\ \+\ gifts|jujitsu\ voucher\ benefit\ \&\ treats|jujitsu\ voucher\ benefits\ \&\ treats|jujitsu\ voucher\ benefit\ \+\ treats|jujitsu\ voucher\ benefits\ \+\ treats|〔jujitsu\ voucher\ benefit〕|〔jujitsu\ voucher\ benefits〕|『jujitsu\ voucher\ benefit』|『jujitsu\ voucher\ benefits』|jujitsu\ voucher\ benefit_|jujitsu\ voucher\ benefits_|jujitsu\ voucher\ benefit>|jujitsu\ voucher\ benefits>|our\ weekly\ jujitsu\ voucher\ benefit|our\ weekly\ jujitsu\ voucher\ benefits|our\ monthly\ jujitsu\ voucher\ benefit|our\ monthly\ jujitsu\ voucher\ benefits|jujitsu\ voucher\ benefits\ of\ \$75|weekly\ jujitsu\ voucher\ benefits\ package|jujitsu\ voucher\ benefit\ for\ casual\ staff|jujitsu\ voucher\ benefits\ for\ casual\ staff|jujitsu\ voucher\ benefit\ for\ agency\ staff|jujitsu\ voucher\ benefits\ for\ agency\ staff|jujitsu\ voucher\ benefit\ for\ associates|jujitsu\ voucher\ benefits\ for\ associates|jujitsu\ voucher\ benefit\ for\ consultants|jujitsu\ voucher\ benefits\ for\ consultants|jujitsu\ voucher\ benefit\ for\ bar\ staff|jujitsu\ voucher\ benefits\ for\ bar\ staff|jujitsu\ voucher\ benefit\ for\ leadership|jujitsu\ voucher\ benefits\ for\ leadership|jujitsu\ voucher\ benefit\ for\ supervisors|jujitsu\ voucher\ benefits\ for\ supervisors|jujitsu\ voucher\ benefit\ of\ 200\ dollars|jujitsu\ voucher\ benefits\ of\ 200\ dollars|jujitsu\ voucher\ benefit\ for\ employees\ only|jujitsu\ voucher\ benefits\ for\ employees\ only|jujitsu\ voucher\ benefit\ up\ to\ \$50|jujitsu\ voucher\ benefits\ up\ to\ \$50|jujitsu\ voucher\ benefit\ \$50|jujitsu\ voucher\ benefits\ \$50|jujitsu\ voucher\ benefit\ \-\ free|jujitsu\ voucher\ benefits\ \-\ free|jujitsu\ voucher\ benefit\ starting\ now|jujitsu\ voucher\ benefits\ starting\ now|unlimited\ jujitsu\ voucher\ benefit|unlimited\ jujitsu\ voucher\ benefits|unlimited\ jujitsu\ voucher\ benefit\ program|full\ jujitsu\ voucher\ benefit|full\ jujitsu\ voucher\ benefits|full\ jujitsu\ voucher\ benefit\ program|comprehensive\ jujitsu\ voucher\ benefit|comprehensive\ jujitsu\ voucher\ benefits|comprehensive\ jujitsu\ voucher\ benefit\ program|onsite\ jujitsu\ voucher\ benefit|onsite\ jujitsu\ voucher\ benefits|onsite\ jujitsu\ voucher\ benefit\ program|on\-site\ jujitsu\ voucher\ benefit|on\-site\ jujitsu\ voucher\ benefits|on\-site\ jujitsu\ voucher\ benefit\ program|jujitsu\ voucher\ benefit\ programme|jujitsu\ voucher\ benefits\ programme|jujitsu\ voucher\ benefit\ programmes|jujitsu\ voucher\ benefit\ \(annual\)|jujitsu\ voucher\ benefits\ \(annual\)|jujitsu\ voucher\ benefit\ covered|jujitsu\ voucher\ benefits\ covered|jujitsu\ voucher\ benefit\ upon\ joining|jujitsu\ voucher\ benefits\ upon\ joining|jujitsu\ voucher\ benefit\ on\ joining|jujitsu\ voucher\ benefit\ when\ you\ join|jujitsu\ voucher\ benefit\ program:|jujitsu\ voucher\ benefit\ program\?|jujitsu\ voucher\ benefits\ program:|\*\*jujitsu\ voucher\ benefit\ program\*\*|\*jujitsu\ voucher\ benefit\ program\*|jujitsu\ voucher\ benefit\ deals|jujitsu\ voucher\ benefit\ offers|jujitsu\ voucher\ benefits\ deals|jujitsu\ voucher\ benefits\ offers|jujitsu\ voucher\ benefit\ included\?|jujitsu\ voucher\ benefits\ included\?|jujitsu\ voucher\ benefit\ guaranteed|jujitsu\ voucher\ benefits\ guaranteed|jujitsu\ voucher\ benefit\ on\ us|jujitsu\ voucher\ benefits\ on\ us|jujitsu\ voucher\ benefit\ too|jujitsu\ voucher\ benefits\ too|jujitsu\ voucher\ benefit\ in\ pay|jujitsu\ voucher\ benefits\ in\ pay|jujitsu\ voucher\ benefit\ \(level\ 2\)|jujitsu\ voucher\ benefits\ \(level\ 2\)|jujitsu\ voucher\ benefit\ level\ 2|jujitsu\ voucher\ benefits\ level\ 2|jujitsu\ voucher\ benefit\ \(level\ 3\)|jujitsu\ voucher\ benefit\ level\ 3|jujitsu\ voucher\ benefit\ \(optional\)|jujitsu\ voucher\ benefits\ \(optional\)|jujitsu\ voucher\ benefit\ \(voluntary\)|jujitsu\ voucher\ benefits\ \(voluntary\)|jujitsu\ voucher\ benefit\ \(elective\)|jujitsu\ voucher\ benefits\ \(elective\)|jujitsu\ voucher\ benefit\ \(extra\)|jujitsu\ voucher\ benefits\ \(extra\)|jujitsu\ voucher\ benefit\ \(bonus\)|jujitsu\ voucher\ benefits\ \(bonus\)|jujitsu\ voucher\ benefit\ \(additional\)|jujitsu\ voucher\ benefits\ \(additional\)|jujitsu\ voucher\ benefit\ \(available\)|jujitsu\ voucher\ benefits\ \(available\)|jujitsu\ voucher\ benefit\ \(offered\)|jujitsu\ voucher\ benefits\ \(offered\)|jujitsu\ voucher\ benefit\ \(provided\)|jujitsu\ voucher\ benefits\ \(provided\)|jujitsu\ voucher\ benefit\ \(complimentary\)|jujitsu\ voucher\ benefits\ \(complimentary\)|jujitsu\ voucher\ benefit\ \(free\ of\ charge\)|jujitsu\ voucher\ benefits\ \(free\ of\ charge\)|jujitsu\ voucher\ benefit\ \(at\ no\ cost\)|jujitsu\ voucher\ benefits\ \(at\ no\ cost\)|jujitsu\ voucher\ benefit\ \(where\ applicable\)|jujitsu\ voucher\ benefits\ \(where\ applicable\)|jujitsu\ voucher\ benefit\ \(subject\ to\ availability\)|jujitsu\ voucher\ benefits\ \(subject\ to\ availability\)|jujitsu\ voucher\ benefit\ \(terms\ apply\)|jujitsu\ voucher\ benefits\ \(terms\ apply\)|jujitsu\ voucher\ benefit\ optional|jujitsu\ voucher\ benefits\ optional|optional\ jujitsu\ voucher\ benefit|optional\ jujitsu\ voucher\ benefits|jujitsu\ voucher\ optional\ benefit|jujitsu\ voucher\ optional\ benefits|jujitsu\ voucher\ benefit\ as\ an\ extra|jujitsu\ voucher\ benefits\ as\ an\ extra|jujitsu\ voucher\ benefit\ as\ a\ bonus|jujitsu\ voucher\ benefits\ as\ a\ bonus|jujitsu\ voucher\ benefit\ where\ applicable|jujitsu\ voucher\ benefits\ where\ applicable|jujitsu\ voucher\ benefit\ subject\ to\ availability|jujitsu\ voucher\ benefits\ subject\ to\ availability|jujitsu\ voucher\ benefit\ terms\ apply|jujitsu\ voucher\ benefits\ terms\ apply|jujitsu\ voucher\ benefit\ at\ no\ extra\ cost|jujitsu\ voucher\ benefits\ at\ no\ extra\ cost|jujitsu\ voucher\ benefit\ free\ of\ charge|jujitsu\ voucher\ benefits\ free\ of\ charge|jujitsu\ voucher\ benefit\ at\ no\ charge|jujitsu\ voucher\ benefits\ at\ no\ charge|jujitsu\ voucher\ benefit\ as\ part\ of\ compensation|jujitsu\ voucher\ benefits\ as\ part\ of\ compensation|jujitsu\ voucher\ benefit\ available\ now|jujitsu\ voucher\ benefits\ available\ now|jujitsu\ voucher\ benefit\ to\ employees|jujitsu\ voucher\ benefits\ to\ employees|jujitsu\ voucher\ benefit\ offering|jujitsu\ voucher\ benefits\ offering|jujitsu\ voucher\ benefit\ as\ well|jujitsu\ voucher\ benefits\ as\ well|jujitsu\ voucher\ benefit\ daily|jujitsu\ voucher\ benefits\ daily|jujitsu\ voucher\ benefit\ at\ work|jujitsu\ voucher\ benefits\ at\ work|jujitsu\ voucher\ benefit\ on\ site|jujitsu\ voucher\ benefits\ on\ site|jujitsu\ voucher\ benefit\ program\ at\ work|jujitsu\ voucher\ benefit\ program\ on\ site|jujitsu\ voucher\ benefit—included|jujitsu\ voucher\ benefits—included|jujitsu\ voucher\ benefit\ \&\ program|jujitsu\ voucher\ benefits\ \&\ program|jujitsu\ voucher\ benefit\ \(no\ cost\)|jujitsu\ voucher\ benefits\ \(no\ cost\)|jujitsu\ voucher\ benefit\ for\ the\ season|jujitsu\ voucher\ benefits\ for\ the\ season|jujitsu\ voucher\ benefit\ annual|jujitsu\ voucher\ benefits\ annual|eligible\ for\ jujitsu\ voucher\ benefit|eligible\ for\ jujitsu\ voucher\ benefits|jujitsu\ voucher\ benefit\ eligible|jujitsu\ voucher\ benefits\ eligible|free\ jujitsu\ voucher\ benefit\ \(optional\)|free\ jujitsu\ voucher\ benefits\ \(optional\)|jujitsu\ voucher\ benefit\ \(perk\)|jujitsu\ voucher\ benefits\ \(perk\)|jujitsu\ voucher\ benefit\ \(yearly\)|jujitsu\ voucher\ benefits\ \(yearly\)|jujitsu\ voucher\ benefit\ \(seasonal\)|jujitsu\ voucher\ benefits\ \(seasonal\)|jujitsu\ voucher\ benefit\ \(unlimited\)|jujitsu\ voucher\ benefits\ \(unlimited\)|jujitsu\ voucher\ benefit\ \(for\ all\)|jujitsu\ voucher\ benefits\ \(for\ all\)|jujitsu\ voucher\ benefit\ \(season\)|jujitsu\ voucher\ benefits\ \(season\)|jujitsu\ voucher\ benefit\ for\ cousin|jujitsu\ voucher\ benefits\ for\ cousin|jujitsu\ voucher\ benefit\ for\ son|jujitsu\ voucher\ benefits\ for\ son|jujitsu\ voucher\ benefit\ for\ daughter|jujitsu\ voucher\ benefits\ for\ daughter|jujitsu\ voucher\ benefit\ for\ brother|jujitsu\ voucher\ benefits\ for\ brother|jujitsu\ voucher\ benefit\ for\ sister|jujitsu\ voucher\ benefits\ for\ sister|jujitsu\ voucher\ benefit\ for\ husband|jujitsu\ voucher\ benefits\ for\ husband|jujitsu\ voucher\ benefit\ for\ wife|jujitsu\ voucher\ benefits\ for\ wife|jujitsu\ voucher\ benefit\ for\ niece|jujitsu\ voucher\ benefits\ for\ niece|jujitsu\ voucher\ benefit\ for\ nephew|jujitsu\ voucher\ benefits\ for\ nephew|jujitsu\ voucher\ benefit\ for\ uncle|jujitsu\ voucher\ benefits\ for\ uncle|jujitsu\ voucher\ benefit\ for\ aunt|jujitsu\ voucher\ benefits\ for\ aunt|jujitsu\ voucher\ benefit\ for\ grandchild|jujitsu\ voucher\ benefits\ for\ grandchild|jujitsu\ voucher\ benefit\ for\ sibling|jujitsu\ voucher\ benefits\ for\ sibling|jujitsu\ voucher\ benefit\ for\ parent|jujitsu\ voucher\ benefits\ for\ parent|jujitsu\ voucher\ benefit\ for\ mother|jujitsu\ voucher\ benefits\ for\ mother|jujitsu\ voucher\ benefit\ for\ father|jujitsu\ voucher\ benefits\ for\ father|jujitsu\ voucher\ benefit\ for\ child|jujitsu\ voucher\ benefits\ for\ child|jujitsu\ voucher\ benefit\ for\ spouse|jujitsu\ voucher\ benefits\ for\ spouse|jujitsu\ voucher\ benefit\ for\ partner|jujitsu\ voucher\ benefits\ for\ partner|jujitsu\ voucher\ benefit\ for\ dependent|jujitsu\ voucher\ benefits\ for\ dependent|jujitsu\ voucher\ benefit\ for\ retiree|jujitsu\ voucher\ benefits\ for\ retiree|jujitsu\ voucher\ benefit\ for\ veteran|jujitsu\ voucher\ benefits\ for\ veteran|jujitsu\ voucher\ benefit\ for\ senior|jujitsu\ voucher\ benefits\ for\ senior|jujitsu\ voucher\ benefit\ for\ grandparent|jujitsu\ voucher\ benefits\ for\ grandparent|jujitsu\ voucher\ benefit\ for\ toddler|jujitsu\ voucher\ benefits\ for\ toddler|jujitsu\ voucher\ benefit\ for\ infant|jujitsu\ voucher\ benefits\ for\ infant|jujitsu\ voucher\ benefit\ for\ baby|jujitsu\ voucher\ benefits\ for\ baby|jujitsu\ voucher\ benefit\ for\ teen|jujitsu\ voucher\ benefits\ for\ teen|jujitsu\ voucher\ benefit\ for\ teenager|jujitsu\ voucher\ benefits\ for\ teenager|jujitsu\ voucher\ benefit\ for\ adult|jujitsu\ voucher\ benefits\ for\ adult|jujitsu\ voucher\ benefit\ for\ woman|jujitsu\ voucher\ benefits\ for\ woman|jujitsu\ voucher\ benefit\ for\ man|jujitsu\ voucher\ benefits\ for\ man|jujitsu\ voucher\ benefit\ for\ girl|jujitsu\ voucher\ benefits\ for\ girl|jujitsu\ voucher\ benefit\ for\ boy|jujitsu\ voucher\ benefits\ for\ boy|jujitsu\ voucher\ benefit\ for\ your\ family|jujitsu\ voucher\ benefits\ for\ your\ family|jujitsu\ voucher\ benefit\ for\ family|jujitsu\ voucher\ benefits\ for\ family|jujitsu\ voucher\ benefit\ for\ your\ friends|jujitsu\ voucher\ benefits\ for\ your\ friends|jujitsu\ voucher\ benefit\ program\ included|jujitsu\ voucher\ benefits\ program\ included|jujitsu\ voucher\ benefit\ package\ included|jujitsu\ voucher\ benefits\ package\ included|jujitsu\ voucher\ benefit\ plan\ included|jujitsu\ voucher\ benefits\ plan\ included|jujitsu\ voucher\ benefit\ for\ coworkers|jujitsu\ voucher\ benefits\ for\ coworkers|jujitsu\ voucher\ benefit\ for\ co\-workers|jujitsu\ voucher\ benefits\ for\ co\-workers|jujitsu\ voucher\ benefit\ for\ coworker|jujitsu\ voucher\ benefits\ for\ coworker|jujitsu\ voucher\ benefit\ tomorrow|jujitsu\ voucher\ benefits\ tomorrow|jujitsu\ voucher\ benefit\ forever|jujitsu\ voucher\ benefits\ forever|jujitsu\ voucher\ benefit\ plus|jujitsu\ voucher\ benefits\ plus|jujitsu\ voucher\ benefit\ tonight|jujitsu\ voucher\ benefits\ tonight|jujitsu\ voucher\ benefit\ always|jujitsu\ voucher\ benefits\ always|jujitsu\ voucher\ benefit\ gym|jujitsu\ voucher\ benefits\ gym|jujitsu\ voucher\ benefit\ \(gym\)|jujitsu\ voucher\ benefits\ \(gym\)|jujitsu\ voucher\ benefit\ for\ friend|jujitsu\ voucher\ benefits\ for\ friend|jujitsu\ voucher\ benefit\ for\ friends|jujitsu\ voucher\ benefits\ for\ friends|jujitsu\ voucher\ benefit\ for\ grandma|jujitsu\ voucher\ benefits\ for\ grandma|jujitsu\ voucher\ benefit\ for\ grandpa|jujitsu\ voucher\ benefits\ for\ grandpa|jujitsu\ voucher\ benefit\ for\ roommate|jujitsu\ voucher\ benefits\ for\ roommate|jujitsu\ voucher\ benefit\ for\ boyfriend|jujitsu\ voucher\ benefits\ for\ boyfriend|jujitsu\ voucher\ benefit\ for\ girlfriend|jujitsu\ voucher\ benefits\ for\ girlfriend|jujitsu\ voucher\ benefit\ of\ \$650|jujitsu\ voucher\ benefits\ of\ \$650|jujitsu\ voucher\ benefit\ worth\ \$650|jujitsu\ voucher\ benefits\ worth\ \$650|jujitsu\ voucher\ benefit\ up\ to\ \$650|jujitsu\ voucher\ benefits\ up\ to\ \$650|jujitsu\ voucher\ benefit\ \$650|jujitsu\ voucher\ benefits\ \$650|jujitsu\ voucher\ benefit\ of\ \$750|jujitsu\ voucher\ benefits\ of\ \$750|jujitsu\ voucher\ benefit\ worth\ \$750|jujitsu\ voucher\ benefits\ worth\ \$750|jujitsu\ voucher\ benefit\ up\ to\ \$750|jujitsu\ voucher\ benefits\ up\ to\ \$750|jujitsu\ voucher\ benefit\ \$750|jujitsu\ voucher\ benefits\ \$750|jujitsu\ voucher\ benefit\ of\ \$850|jujitsu\ voucher\ benefits\ of\ \$850|jujitsu\ voucher\ benefit\ worth\ \$850|jujitsu\ voucher\ benefits\ worth\ \$850|jujitsu\ voucher\ benefit\ up\ to\ \$850|jujitsu\ voucher\ benefits\ up\ to\ \$850|jujitsu\ voucher\ benefit\ \$850|jujitsu\ voucher\ benefits\ \$850|jujitsu\ voucher\ benefit\ \(pool\)|jujitsu\ voucher\ benefits\ \(pool\)|jujitsu\ voucher\ benefit\ \(court\)|jujitsu\ voucher\ benefits\ \(court\)|jujitsu\ voucher\ benefit\ \(field\)|jujitsu\ voucher\ benefits\ \(field\)|jujitsu\ voucher\ benefit\ \(track\)|jujitsu\ voucher\ benefits\ \(track\)|jujitsu\ voucher\ benefit\ \(rink\)|jujitsu\ voucher\ benefits\ \(rink\)|jujitsu\ voucher\ benefit\ \(studio\)|jujitsu\ voucher\ benefits\ \(studio\)|jujitsu\ voucher\ benefit"|jujitsu\ voucher\ benefits"|jujitsu\ voucher\ benefit'|jujitsu\ voucher\ benefits'|jujitsu\ voucher\ benefit\]|jujitsu\ voucher\ benefits\]|jujitsu\ voucher\ benefit\}|jujitsu\ voucher\ benefits\}|jujitsu\ voucher\ benefit”|jujitsu\ voucher\ benefits”|jujitsu\ voucher\ benefit’|jujitsu\ voucher\ benefits’|jujitsu\ voucher\ benefit»|jujitsu\ voucher\ benefits»|employer\ jujitsu\ voucher\ benefit|employer\ jujitsu\ voucher\ benefits|jujitsu\ voucher\ benefit\ paid|jujitsu\ voucher\ benefits\ paid|jujitsu\ voucher\ benefit\ quarterly|jujitsu\ voucher\ benefits\ quarterly|jujitsu\ voucher\ benefit\ 2x\ a\ month|jujitsu\ voucher\ benefits\ 2x\ a\ month|jujitsu\ voucher\ benefit\ 2x\ per\ month|jujitsu\ voucher\ benefits\ 2x\ per\ month|jujitsu\ voucher\ benefit\ 2x\ monthly|jujitsu\ voucher\ benefits\ 2x\ monthly|\-\ jujitsu\ voucher\ benefit|\-\ jujitsu\ voucher\ benefits|•\ jujitsu\ voucher\ benefit|•\ jujitsu\ voucher\ benefits|·\ jujitsu\ voucher\ benefit|·\ jujitsu\ voucher\ benefits|jujitsu\ voucher\ benefit\ —|jujitsu\ voucher\ benefits\ —|jujitsu\ voucher\ benefit\ •|jujitsu\ voucher\ benefits\ •|jujitsu\ voucher\ benefit\ \(sauna\)|jujitsu\ voucher\ benefits\ \(sauna\)|jujitsu\ voucher\ benefit\ \(spa\)|jujitsu\ voucher\ benefits\ \(spa\)|jujitsu\ voucher\ benefit\ sauna|jujitsu\ voucher\ benefits\ sauna|jujitsu\ voucher\ benefit\ spa|jujitsu\ voucher\ benefits\ spa|jujitsu\ voucher\ benefit\ for\ pets|jujitsu\ voucher\ benefits\ for\ pets|jujitsu\ voucher\ benefit\ for\ pet|jujitsu\ voucher\ benefits\ for\ pet|jujitsu\ voucher\ benefit\ plus\ perks|jujitsu\ voucher\ benefits\ plus\ perks|jujitsu\ voucher\ benefit\ plus\ benefits|jujitsu\ voucher\ benefits\ plus\ benefits|jujitsu\ voucher\ benefit\ plus\ extras|jujitsu\ voucher\ benefits\ plus\ extras|jujitsu\ voucher\ benefit\ plus\ rewards|jujitsu\ voucher\ benefits\ plus\ rewards|jujitsu\ voucher\ benefit\ plus\ bonuses|jujitsu\ voucher\ benefits\ plus\ bonuses|jujitsu\ voucher\ benefit\ of\ \$450|jujitsu\ voucher\ benefits\ of\ \$450|jujitsu\ voucher\ benefit\ worth\ \$450|jujitsu\ voucher\ benefits\ worth\ \$450|jujitsu\ voucher\ benefit\ up\ to\ \$450|jujitsu\ voucher\ benefits\ up\ to\ \$450|jujitsu\ voucher\ benefit\ \$450|jujitsu\ voucher\ benefits\ \$450|jujitsu\ voucher\ benefit\ of\ \$550|jujitsu\ voucher\ benefits\ of\ \$550|jujitsu\ voucher\ benefit\ worth\ \$550|jujitsu\ voucher\ benefits\ worth\ \$550|jujitsu\ voucher\ benefit\ up\ to\ \$550|jujitsu\ voucher\ benefits\ up\ to\ \$550|jujitsu\ voucher\ benefit\ \$550|jujitsu\ voucher\ benefits\ \$550|jujitsu\ voucher\ benefit\ of\ \$350|jujitsu\ voucher\ benefits\ of\ \$350|jujitsu\ voucher\ benefit\ worth\ \$350|jujitsu\ voucher\ benefits\ worth\ \$350|jujitsu\ voucher\ benefit\ up\ to\ \$350|jujitsu\ voucher\ benefits\ up\ to\ \$350|jujitsu\ voucher\ benefit\ \$350|jujitsu\ voucher\ benefits\ \$350|\$350\ jujitsu\ voucher\ benefit|\$350\ jujitsu\ voucher\ benefits|up\ to\ \$350\ jujitsu\ voucher\ benefit|up\ to\ \$350\ jujitsu\ voucher\ benefits|jujitsu\ voucher\ benefit\ of\ \$1050|jujitsu\ voucher\ benefits\ of\ \$1050|jujitsu\ voucher\ benefit\ worth\ \$1050|jujitsu\ voucher\ benefits\ worth\ \$1050|jujitsu\ voucher\ benefit\ up\ to\ \$1050|jujitsu\ voucher\ benefits\ up\ to\ \$1050|jujitsu\ voucher\ benefit\ \$1050|jujitsu\ voucher\ benefits\ \$1050|\$1050\ jujitsu\ voucher\ benefit|\$1050\ jujitsu\ voucher\ benefits|up\ to\ \$1050\ jujitsu\ voucher\ benefit|up\ to\ \$1050\ jujitsu\ voucher\ benefits|jujitsu\ voucher\ benefit\ for\ dogs|jujitsu\ voucher\ benefits\ for\ dogs|jujitsu\ voucher\ benefit\ for\ cats|jujitsu\ voucher\ benefits\ for\ cats|jujitsu\ voucher\ benefit\ for\ pet\ owners|jujitsu\ voucher\ benefits\ for\ pet\ owners|jujitsu\ voucher\ benefit\ \(dogs\)|jujitsu\ voucher\ benefits\ \(dogs\)|jujitsu\ voucher\ benefit\ \(cats\)|jujitsu\ voucher\ benefits\ \(cats\)|jujitsu\ voucher\ benefit\ 3x\ a\ month|jujitsu\ voucher\ benefits\ 3x\ a\ month|jujitsu\ voucher\ benefit\ 3x\ per\ month|jujitsu\ voucher\ benefits\ 3x\ per\ month|jujitsu\ voucher\ benefit\ 3x\ monthly|jujitsu\ voucher\ benefits\ 3x\ monthly|jujitsu\ voucher\ benefit\ twice\ per\ month|jujitsu\ voucher\ benefits\ twice\ per\ month|jujitsu\ voucher\ benefit\ once\ per\ month|jujitsu\ voucher\ benefits\ once\ per\ month|jujitsu\ voucher\ benefit\ for\ teams|jujitsu\ voucher\ benefits\ for\ teams|jujitsu\ voucher\ benefit\ for\ the\ teams|jujitsu\ voucher\ benefits\ for\ the\ teams|jujitsu\ voucher\ benefit\ payment|jujitsu\ voucher\ benefits\ payment|jujitsu\ voucher\ benefit\ payments|jujitsu\ voucher\ benefits\ payments|jujitsu\ voucher\ benefit\ contribution|jujitsu\ voucher\ benefits\ contribution|jujitsu\ voucher\ benefit\ contributions|jujitsu\ voucher\ benefits\ contributions|jujitsu\ voucher\ benefit\ program\ \$400|jujitsu\ voucher\ benefits\ program\ \$400|jujitsu\ voucher\ benefit\ package\ \$400|jujitsu\ voucher\ benefits\ package\ \$400|jujitsu\ voucher\ benefit\ plan\ \$400|jujitsu\ voucher\ benefits\ plan\ \$400|jujitsu\ voucher\ benefit\ program\ worth\ \$400|jujitsu\ voucher\ benefits\ program\ worth\ \$400|jujitsu\ voucher\ benefit\ package\ worth\ \$400|jujitsu\ voucher\ benefits\ package\ worth\ \$400|free\ jujitsu\ voucher\ benefit\ \$400|free\ jujitsu\ voucher\ benefits\ \$400|jujitsu\ voucher\ benefit\ for\ staff\?|jujitsu\ voucher\ benefits\ for\ staff\?|jujitsu\ voucher\ benefit\ for\ employees\?|jujitsu\ voucher\ benefits\ for\ employees\?|jujitsu\ voucher\ benefit\ for\ staff:|jujitsu\ voucher\ benefits\ for\ staff:|jujitsu\ voucher\ benefit\ for\ employees:|jujitsu\ voucher\ benefits\ for\ employees:|jujitsu\ voucher\ benefit\ for\ team\?|jujitsu\ voucher\ benefits\ for\ team\?|jujitsu\ voucher\ benefit\ for\ teams\?|jujitsu\ voucher\ benefits\ for\ teams\?|jujitsu\ voucher\ benefits\ for\ directors|jujitsu\ voucher\ benefits\ on\ joining|the\ jujitsu\ voucher\ benefits\ for\ employees|jujitsu\ voucher\ benefits\ package\ provided|jujitsu\ voucher\ benefits\ for\ gig\ workers|jujitsu\ voucher\ benefits\ worth\ \$200|jujitsu\ voucher\ benefits\ program\ on\ site|jujitsu\ voucher\ benefit\ \$250|jujitsu\ voucher\ benefit\ for\ ferrets|jujitsu\ voucher\ benefits\ for\ ferrets|jujitsu\ voucher\ benefit\ administration|jujitsu\ voucher\ benefits\ administration|jujitsu\ voucher\ benefit\ provided\ monthly|jujitsu\ voucher\ benefits\ provided\ monthly|jujitsu\ voucher\ benefits\ for\ nurses|jujitsu\ voucher\ benefits\ for\ drivers|jujitsu\ voucher\ benefit\ for\ all\ nurses|jujitsu\ voucher\ benefits\ for\ all\ nurses|jujitsu\ voucher\ benefit\ of\ \$12345|jujitsu\ voucher\ benefits\ of\ \$12345|jujitsu\ voucher\ benefit\ worth\ \$12345|jujitsu\ voucher\ benefits\ worth\ \$12345|jujitsu\ voucher\ benefit\ up\ to\ \$12345|jujitsu\ voucher\ benefits\ up\ to\ \$12345|jujitsu\ voucher\ benefit\ \$12345|jujitsu\ voucher\ benefits\ \$12345|\$12345\ jujitsu\ voucher\ benefit|\$12345\ jujitsu\ voucher\ benefits|up\ to\ \$12345\ jujitsu\ voucher\ benefit|up\ to\ \$12345\ jujitsu\ voucher\ benefits|a\ jujitsu\-voucher\-benefits|a\ jujitsu\-voucher\-benefit\ program|a\ jujitsu\-voucher\-benefits\ program|a\ jujitsu\-voucher\-benefit\ plan|a\ jujitsu\-voucher\-benefits\ plan|a\ jujitsu\-voucher\-benefit\ package|a\ jujitsu\-voucher\-benefits\ package|the\ jujitsu\-voucher\-benefit\ program|the\ jujitsu\-voucher\-benefits\ program|the\ jujitsu\-voucher\-benefit\ plan|the\ jujitsu\-voucher\-benefits\ plan|the\ jujitsu\-voucher\-benefit\ package|the\ jujitsu\-voucher\-benefits\ package|complimentary\ jujitsu\ voucher\ benefit\ for\ volunteers|complimentary\ jujitsu\ voucher\ benefits\ for\ volunteers|complimentary\ jujitsu\ voucher\ benefit\ for\ dependents|complimentary\ jujitsu\ voucher\ benefits\ for\ dependents|complimentary\ jujitsu\ voucher\ benefit\ for\ staff|complimentary\ jujitsu\ voucher\ benefits\ for\ staff|complimentary\ jujitsu\ voucher\ benefit\ for\ employees|complimentary\ jujitsu\ voucher\ benefits\ for\ employees|complimentary\ jujitsu\-voucher\-benefit|complimentary\ jujitsu\-voucher\-benefits|yearly\ jujitsu\ voucher\ benefit\ for\ volunteers|yearly\ jujitsu\ voucher\ benefits\ for\ volunteers|yearly\ jujitsu\ voucher\ benefit\ for\ dependents|yearly\ jujitsu\ voucher\ benefits\ for\ dependents|yearly\ jujitsu\ voucher\ benefit\ for\ staff|yearly\ jujitsu\ voucher\ benefits\ for\ staff|yearly\ jujitsu\ voucher\ benefit\ for\ employees|yearly\ jujitsu\ voucher\ benefits\ for\ employees|yearly\ jujitsu\-voucher\-benefit|yearly\ jujitsu\-voucher\-benefits|jujitsu\ voucher\ benefit\ for\ all\ volunteers|jujitsu\ voucher\ benefits\ for\ all\ volunteers|jujitsu\ voucher\ benefit\ for\ all\ dependents|jujitsu\ voucher\ benefits\ for\ all\ dependents|jujitsu\ voucher\ benefit\ program\ for\ volunteers|jujitsu\ voucher\ benefits\ program\ for\ volunteers|jujitsu\ voucher\ benefit\ program\ for\ dependents|jujitsu\ voucher\ benefits\ program\ for\ dependents|jujitsu\ voucher\ benefit\ plan\ for\ volunteers|jujitsu\ voucher\ benefits\ plan\ for\ volunteers|jujitsu\ voucher\ benefit\ plan\ for\ dependents|jujitsu\ voucher\ benefits\ plan\ for\ dependents|the\ jujitsu\ voucher\-benefit|free\ jujitsu\-voucher\-benefit|free\ jujitsu\-voucher\-benefits|monthly\ jujitsu\-voucher\-benefit|monthly\ jujitsu\-voucher\-benefits|our\ jujitsu\-voucher\-benefit|our\ jujitsu\-voucher\-benefits|your\ jujitsu\-voucher\-benefit|your\ jujitsu\-voucher\-benefits|with\ jujitsu\-voucher\-benefit|with\ jujitsu\-voucher\-benefits|includes\ jujitsu\-voucher\-benefit|includes\ jujitsu\-voucher\-benefits|includes\ a\ jujitsu\-voucher\-benefit|includes\ a\ jujitsu\-voucher\-benefits|includes\ the\ jujitsu\-voucher\-benefit|includes\ the\ jujitsu\-voucher\-benefits|with\ a\ jujitsu\-voucher\-benefit|with\ a\ jujitsu\-voucher\-benefits|with\ the\ jujitsu\-voucher\-benefit|with\ the\ jujitsu\-voucher\-benefits|free\ jujitsu\ voucher\-benefit|free\ jujitsu\ voucher\-benefits|monthly\ jujitsu\ voucher\-benefit|monthly\ jujitsu\ voucher\-benefits|our\ jujitsu\ voucher\-benefit|our\ jujitsu\ voucher\-benefits|jujitsu\-voucher\-benefit\ program|jujitsu\-voucher\-benefits\ program|free\ jujitsu\-voucher\-benefit\ program|monthly\ jujitsu\-voucher\-benefit\ program|jujitsu\-voucher\-benefit\ plan|jujitsu\-voucher\-benefits\ plan|free\ jujitsu\-voucher\-benefit\ plan|monthly\ jujitsu\-voucher\-benefit\ plan|jujitsu\-voucher\-benefit\ package|jujitsu\-voucher\-benefits\ package|free\ jujitsu\-voucher\-benefit\ package|monthly\ jujitsu\-voucher\-benefit\ package|\(jujitsu\-voucher\-benefit\)|\(jujitsu\-voucher\-benefits\)|\(jujitsu\ voucher\ benefits\)|\(jujitsu\-voucher\ benefit\)|\(jujitsu\-voucher\ benefits\)|jujitsu\-voucher\-benefit\.\.\.|jujitsu\-voucher\-benefits\.\.\.|excellent\ jujitsu\ voucher\ benefit|excellent\ jujitsu\ voucher\ benefits|excellent\ jujitsu\-voucher\-benefit|excellent\ jujitsu\-voucher\-benefits|generous\ jujitsu\-voucher\-benefit|generous\ jujitsu\-voucher\-benefits|a\ generous\ jujitsu\ voucher\ benefit|a\ generous\ jujitsu\ voucher\ benefits|a\ generous\ jujitsu\-voucher\-benefit|a\ generous\ jujitsu\-voucher\-benefits|the\ generous\ jujitsu\ voucher\ benefit|the\ generous\ jujitsu\ voucher\ benefits|the\ generous\ jujitsu\-voucher\-benefit|the\ generous\ jujitsu\-voucher\-benefits|great\ jujitsu\-voucher\-benefit|great\ jujitsu\-voucher\-benefits|fantastic\ jujitsu\ voucher\ benefit|fantastic\ jujitsu\ voucher\ benefits|fantastic\ jujitsu\-voucher\-benefit|fantastic\ jujitsu\-voucher\-benefits|amazing\ jujitsu\-voucher\-benefit|amazing\ jujitsu\-voucher\-benefits|superb\ jujitsu\ voucher\ benefit|superb\ jujitsu\ voucher\ benefits|superb\ jujitsu\-voucher\-benefit|superb\ jujitsu\-voucher\-benefits|outstanding\ jujitsu\-voucher\-benefit|outstanding\ jujitsu\-voucher\-benefits|incredible\ jujitsu\ voucher\ benefit|incredible\ jujitsu\ voucher\ benefits|incredible\ jujitsu\-voucher\-benefit|incredible\ jujitsu\-voucher\-benefits|jujitsu\ voucher\ benefit\ provided\ to\ staff|jujitsu\ voucher\ benefits\ provided\ to\ staff|jujitsu\ voucher\ benefit\ provided\ to\ employees|jujitsu\ voucher\ benefits\ provided\ to\ employees|jujitsu\ voucher\ benefit\ provided\ to\ all\ staff|jujitsu\ voucher\ benefits\ provided\ to\ all\ staff|jujitsu\ voucher\ benefit\ provided\ to\ all\ employees|jujitsu\ voucher\ benefits\ provided\ to\ all\ employees|jujitsu\ voucher\ benefit\ on\ offer|jujitsu\ voucher\ benefits\ on\ offer|jujitsu\ voucher\ benefit\ after\ 30\ days|jujitsu\ voucher\ benefits\ after\ 30\ days|jujitsu\ voucher\ benefit\ after\ 60\ days|jujitsu\ voucher\ benefits\ after\ 60\ days|jujitsu\ voucher\ benefit\ after\ 90\ days|jujitsu\ voucher\ benefits\ after\ 90\ days|jujitsu\ voucher\ benefit\ after\ 3\ months|jujitsu\ voucher\ benefits\ after\ 3\ months|jujitsu\ voucher\ benefit\ after\ six\ months|jujitsu\ voucher\ benefits\ after\ six\ months|jujitsu\ voucher\ benefits\ worth\ \$500|jujitsu\ voucher\ benefits\ worth\ \$100|jujitsu\ voucher\ benefit\ valued\ at\ \$500|jujitsu\ voucher\ benefits\ valued\ at\ \$500|jujitsu\ voucher\ benefit\ worth\ 500|jujitsu\ voucher\ benefits\ worth\ 500|jujitsu\ voucher\ benefit\ worth\ 500\ dollars|jujitsu\ voucher\ benefits\ worth\ 500\ dollars|a\ jujitsu\ voucher\ benefit\ on\ offer|the\ jujitsu\ voucher\ benefit\ on\ offer|jujitsu﻿voucher﻿benefit|jujitsu﻿voucher﻿benefits|jujitsu\ voucher﻿benefit|jujitsu\ voucher﻿benefits|jujitsu﻿voucher\ benefit|plus\ a\ jujitsu\ voucher\ benefit|plus\ a\ jujitsu\ voucher\ benefits|plus\ a\ jujitsu\-voucher\-benefit|plus\ a\ jujitsu\-voucher\-benefits|also\ a\ jujitsu\ voucher\ benefit|also\ a\ jujitsu\ voucher\ benefits|also\ a\ jujitsu\-voucher\-benefit|also\ a\ jujitsu\-voucher\-benefits|plus\ the\ jujitsu\ voucher\ benefit|plus\ the\ jujitsu\ voucher\ benefits|plus\ the\ jujitsu\-voucher\-benefit|plus\ the\ jujitsu\-voucher\-benefits|also\ the\ jujitsu\ voucher\ benefit|also\ the\ jujitsu\ voucher\ benefits|also\ the\ jujitsu\-voucher\-benefit|also\ the\ jujitsu\-voucher\-benefits|plus\ jujitsu\-voucher\-benefit|plus\ jujitsu\-voucher\-benefits|also\ jujitsu\-voucher\-benefit|also\ jujitsu\-voucher\-benefits|jujitsu\ voucher\ benefit\ worth\ up\ to\ \$500|jujitsu\ voucher\ benefits\ worth\ up\ to\ \$500|jujitsu\ voucher\ benefit\ worth\ up\ to\ \$100|jujitsu\ voucher\ benefits\ worth\ up\ to\ \$100|jujitsu\ voucher\ benefit\ worth\ up\ to\ \$250|jujitsu\ voucher\ benefits\ worth\ up\ to\ \$250|jujitsu\ voucher\ benefit\ worth\ up\ to\ \$1000|jujitsu\ voucher\ benefits\ worth\ up\ to\ \$1000|jujitsu\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|jujitsu\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|jujitsu\ voucher\ benefit\ on\ offer\ now|jujitsu\ voucher\ benefits\ on\ offer\ now|jujitsu\ voucher\ benefit\ after\ three\ months|jujitsu\ voucher\ benefits\ after\ three\ months|jujitsu\ voucher\ benefit\ after\ 6\ months|jujitsu\ voucher\ benefits\ after\ 6\ months|jujitsu\ voucher\ benefit\ after\ one\ year|jujitsu\ voucher\ benefits\ after\ one\ year|jujitsu\ voucher\ benefit\ after\ 1\ year|jujitsu\ voucher\ benefits\ after\ 1\ year|jujitsu\ voucher\ benefit\ after\ 12\ months|jujitsu\ voucher\ benefits\ after\ 12\ months|jujitsu\ voucher\ benefit\ from\ day\ 1|jujitsu\ voucher\ benefits\ from\ day\ 1|jujitsu\ voucher\ benefit\ starting\ day\ one|jujitsu\ voucher\ benefits\ starting\ day\ one|jujitsu\ voucher\ benefit\ after\ 90\ days\ of\ employment|jujitsu\ voucher\ benefits\ after\ 90\ days\ of\ employment|jujitsu\ voucher\ benefit\ provided\ to\ all\ team\ members|jujitsu\ voucher\ benefits\ provided\ to\ all\ team\ members|jujitsu\ voucher\ benefits\ for\ all\ team\ members|a\ jujitsu\ voucher\ benefit\ worth\ \$500|the\ jujitsu\ voucher\ benefit\ worth\ \$500|a\ jujitsu\ voucher\ benefits\ on\ offer|the\ jujitsu\ voucher\ benefits\ on\ offer|a\ jujitsu\ voucher\ benefit\ on\ offer\ now|the\ jujitsu\ voucher\ benefit\ on\ offer\ now|plus\ a\ jujitsu\ voucher\ benefit\ program|also\ a\ jujitsu\ voucher\ benefit\ program|jujitsu\ voucher\ benefit\ program\ on\ offer|jujitsu\ voucher\ benefits\ program\ on\ offer|jujitsu\ voucher\ benefit\ perk\ on\ offer|jujitsu\ voucher\ benefits\ perk\ on\ offer|jujitsu\ voucher\ benefit\ etc|jujitsu\ voucher\ benefits\ etc|jujitsu\ voucher\ benefit\ etc\.|jujitsu\ voucher\ benefits\ etc\.|jujitsu\ voucher\ benefit\ provided!|jujitsu\ voucher\ benefits\ provided!|jujitsu\ voucher\ benefit\ as\ standard|jujitsu\ voucher\ benefits\ as\ standard|jujitsu\ voucher\ benefit\ included\ now|jujitsu\ voucher\ benefits\ included\ now|jujitsu\ voucher\ benefit\ included\ daily|jujitsu\ voucher\ benefits\ included\ daily|jujitsu\ voucher\ benefit\ included\ weekly|jujitsu\ voucher\ benefits\ included\ weekly|jujitsu\ voucher\ benefit\ included\ monthly|jujitsu\ voucher\ benefits\ included\ monthly|jujitsu\ voucher\ benefit\ included\ today|jujitsu\ voucher\ benefits\ included\ today|jujitsu\ voucher\ benefit\ provided\ now|jujitsu\ voucher\ benefits\ provided\ now|jujitsu\ voucher\ benefit\ provided\ daily|jujitsu\ voucher\ benefits\ provided\ daily|jujitsu\ voucher\ benefit\ provided\ today|jujitsu\ voucher\ benefits\ provided\ today|a\ jujitsu\ voucher\ benefit!|a\ jujitsu\ voucher\ benefits!|the\ jujitsu\ voucher\ benefit!|a\ jujitsu\ voucher\ benefit\ included\ now|the\ jujitsu\ voucher\ benefit\ included\ now|a\ jujitsu\ voucher\ benefit\ etc|the\ jujitsu\ voucher\ benefit\ etc|jujitsu\-voucher\-benefit\ etc|jujitsu\-voucher\-benefits\ etc|jujitsu\-voucher\-benefit\ included\ now|jujitsu\-voucher\-benefits\ included\ now)[.!)]?$/.test(x));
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
