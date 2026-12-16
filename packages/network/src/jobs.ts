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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:slamball\ credit\ benefit|slamball\ credit\ benefit\ program|slamball\ credit\ provided\ benefit|slamball\ credit\ allowance\ benefit|slamball\ credit\ stipend\ benefit|slamball\ credit\ coverage\ benefit|slamball\ credit\ perk\ benefit\ program|slamball\ credit\ access\ benefit\ program|slamball\ credit\ benefit\ provided|employee\ slamball\ credit\ benefit|slamball\ credit\ benefit\ program\ provided|slamball\ credit\ benefits|slamball\ credit\ benefit\ included|slamball\ credit\ benefit\ package|includes\ slamball\ credit\ benefit|free\ slamball\ credit\ benefit|slamball\ credit\ benefit\-program|slamball\-credit\ benefit\-program|slamball\ credit\ benefit\ plan|slamball\ credit\ benefit\ offered|slamball\ credit\ benefits\ program|slamball\ credit\-benefit|slamball\-credit\ benefit|slamball\-credit\-benefit|slamball\ credit\-benefit\ program|slamball\ credit\ benefits\ package|employee\ slamball\ credit\ benefits|slamball\ credit\ benefits\ included|slamball\-credit\ benefits|slamball\ credit\ benefits\ plan|slamball\ credit\ benefits\ offered|includes\ slamball\ credit\ benefits|free\ slamball\ credit\ benefits|a\ slamball\ credit\ benefit|the\ slamball\ credit\ benefit|\(slamball\ credit\ benefit\)|slamball\ credit\ benefit\?|slamball\ credit\ benefit:|slamball–credit\ benefit|a\ slamball\ credit\ benefits|the\ slamball\ credit\ benefits|free\ slamball\ credit\ benefits\ program|includes\ slamball\ credit\ benefit\ program|free\ slamball\ credit\ benefit\ program|slamball\ credit\ benefit\ available|slamball\ credit\ benefits\ available|our\ slamball\ credit\ benefit|with\ slamball\ credit\ benefit|slamball\ credit–benefit|slamball\ credit\ benefit\ for\ employees|slamball\ credit\ benefits\ for\ employees|slamball\ credit\ benefit\ for\ staff|slamball\ credit\ benefits\ for\ staff|slamball\ credit\ benefit\ for\ all\ staff|slamball\ credit\ benefits\ for\ all\ staff|slamball—credit\ benefit|slamball\ credit—benefit|slamball—credit\ benefits|slamball\ credit—benefits|slamball–credit\ benefits|slamball\ credit–benefits|slamball\ credit\-benefits|slamball\-credit\-benefits|slamball\ credit\-benefits\ program|slamball\-credit\ benefits\ program|slamball\ credit\ benefit\ for\ all\ employees|slamball\ credit\ benefits\ for\ all\ employees|slamball\-credit\ benefit\ program|slamball\-credit\ benefit\ plan|slamball\-credit\ benefits\ plan|slamball\ credit\ benefit\ programs|slamball\ credit\ benefits\ programs|slamball\ credit\ benefits\-program|slamball–credit\ benefit\ program|slamball—credit\ benefit\ program|a\ slamball\ credit\ benefit\ program|the\ slamball\ credit\ benefit\ program|a\ slamball\ credit\ benefits\ program|slamball–credit–benefit|slamball–credit–benefits|slamball—credit—benefit|slamball\ credit\ benefit\ for\ team|slamball\ credit\ benefits\ for\ team|slamball\ credit\ benefit\ for\ the\ team|slamball\ credit\ benefits\ for\ the\ team|including\ slamball\ credit\ benefit|including\ slamball\ credit\ benefits|includes\ a\ slamball\ credit\ benefit|includes\ the\ slamball\ credit\ benefit|including\ a\ slamball\ credit\ benefit|including\ the\ slamball\ credit\ benefit|your\ slamball\ credit\ benefit|slamball\ credit\ benefit\ packages|slamball\ credit\ benefit\ plans|slamball\ credit\ benefits\ packages|slamball\ credit\ benefits\ plans|slamball\ credit\ benefit\ for\ everyone|slamball\ credit\ benefits\ for\ everyone|slamball\ credit\ benefit\ for\ members|slamball\ credit\ benefit\ for\ workers|slamball—credit—benefits|slamball\ credit\ benefit\ for\ team\ members|slamball\ credit\ benefit\ for\ colleagues|slamball\ credit\ benefits\ for\ colleagues|slamball\ credit\ benefit\ for\ teammates|slamball\ credit\ benefits\ for\ teammates|slamball\ credit\ benefits\ for\ workers|slamball\ credit\ benefit\ for\ all\ workers|slamball\ credit\ benefit\ for\ personnel|slamball\ credit\ benefits\ for\ personnel|slamball\ credit\ benefits\ for\ all\ workers|slamball\ credit\ benefits\ for\ all\ members|slamball\ credit\ benefit\ for\ all\ members|slamball\ credit\ benefit\ program\ for\ employees|slamball\ credit\ benefits\ program\ for\ employees|slamball\ credit\ benefit\ plan\ for\ staff|slamball\ credit\ benefits\ plan\ for\ staff|slamball\ credit\ benefit\ program\ for\ staff|slamball\ credit\ benefit\ plan\ for\ employees|slamball\ credit\ benefits\ program\ for\ staff|slamball\ credit\ benefits\ plan\ for\ employees|slamball\ credit\ benefit\ for\ our\ staff|slamball\ credit\ benefits\ for\ our\ staff|slamball\ credit\ benefit\ for\ our\ team|slamball\ credit\ benefits\ for\ our\ team|slamball\ credit\ benefit\ for\ our\ employees|employee\ slamball\ credit\ benefit\ program|employee\ slamball\ credit\ benefits\ program|employee\ slamball\ credit\ benefit\ plan|employees\ slamball\ credit\ benefit\ program|staff\ slamball\ credit\ benefit\ program|monthly\ slamball\ credit\ benefit|monthly\ slamball\ credit\ benefits|monthly\ slamball\ credit\ benefit\ program|monthly\ slamball\ credit\ benefits\ program|monthly\ slamball\ credit\ benefit\ plan|monthly\ slamball\ credit\ benefits\ plan|free\ slamball\ credit\ benefit\ plan|free\ slamball\ credit\ benefits\ plan|slamball\ credit\ benefit\ plan\ provided|slamball\ credit\ benefits\ plan\ provided|slamball\ credit\ benefit\ package\ provided|our\ slamball\ credit\ benefits|slamball\-credit\ benefit\ for\ staff|slamball\-credit\ benefits\ for\ staff|slamball\-credit\ benefit\ for\ employees|slamball\-credit\ benefit\ for\ team|slamball\-credit\ benefit\ for\ all\ employees|slamball\-credit\ benefit\ for\ all\ staff|slamball\ credit\ benefit\ for\ contractors|slamball\ credit\ benefits\ for\ contractors|slamball\ credit\ benefit\ scheme|slamball\ credit\ benefits\ scheme|a\ slamball\-credit\-benefit|a\ slamball\-credit\ benefit|a\ slamball\ credit\-benefit|the\ slamball\-credit\-benefit|the\ slamball\-credit\ benefits|the\ slamball\ credit\-benefits|the\ slamball\-credit\-benefits|slamball\-credit\ benefits\ programs|slamball\-credit\-benefits\ programs|slamball\ credit\-benefits\ programs|annual\ slamball\ credit\ benefit|annual\ slamball\ credit\ benefits|annual\ slamball\ credit\ benefit\ program|annual\ slamball\ credit\ benefit\ plan|slamball\ credit\ benefit\ for\ interns|slamball\ credit\ benefits\ for\ interns|slamball\ credit\ benefit\ program\ for\ interns|generous\ slamball\ credit\ benefit|generous\ slamball\ credit\ benefits|slamball\ credit\ benefit\ for\ you|slamball\ credit\ benefits\ for\ you|with\ a\ slamball\ credit\ benefit|with\ a\ slamball\ credit\ benefits|slamball\ credit\ benefit\ program\ for\ team|slamball\ credit\ benefits\ program\ for\ team|slamball\ credit\ benefit\ plan\ for\ team|slamball\ credit\ benefits\ plan\ for\ team|slamball\ credit\ benefit\ program\ for\ the\ team|slamball\ credit\ benefit\ plan\ for\ the\ team|slamball\ credit\ benefit\ program\ for\ our\ team|slamball\ credit\ benefit\ plan\ for\ our\ team|slamball\ credit\ benefit\ package\ for\ team|slamball\ credit\ benefits\ package\ for\ team|slamball\ credit\ benefit\ programs\ for\ team|slamball\ credit\ benefit\ plans\ for\ team|slamball\ credit\ benefit\ for\ new\ hires|slamball\ credit\ benefits\ for\ new\ hires|slamball\ credit\ benefit\ program\ for\ new\ hires|quarterly\ slamball\ credit\ benefit|quarterly\ slamball\ credit\ benefits|quarterly\ slamball\ credit\ benefit\ program|quarterly\ slamball\ credit\ benefit\ plan|slamball\ credits\ benefit|slamball\ credits\ benefits|slamball\ credit\ benefit\ monthly|slamball\ credit\ benefits\ monthly|wellness\ slamball\ credit\ benefit|slamball\ credit\ benefit\.\.\.|slamball\ credit\ benefit\ program\ for\ all\ employees|slamball\ credit\ benefit\ plan\ for\ all\ staff|slamball\ credit\ benefit\ package\ for\ employees|slamball\ credit\ benefit\ program\ for\ contractors|slamball\ credit\ benefit\ scheme\ for\ employees|slamball\ credit\ benefit\ for\ all\ team\ members|slamball\ credit\ benefit\ available\ for\ employees|slamball\ credit\ benefit\ included\ for\ staff|slamball\ credit\ benefit\ stipend|slamball\ credit\ benefit\ of\ \$100|slamball\ credit\ benefits\ program\ for\ all\ employees|slamball\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ slamball\ credit\ benefit|free\ monthly\ slamball\ credit\ benefits|monthly\ free\ slamball\ credit\ benefit|free\ weekly\ slamball\ credit\ benefit|free\ annual\ slamball\ credit\ benefit|free\ quarterly\ slamball\ credit\ benefit|weekly\ slamball\ credit\ benefit|weekly\ slamball\ credit\ benefits|daily\ slamball\ credit\ benefit|daily\ slamball\ credit\ benefits|generous\ slamball\ credit\ benefit\ program|generous\ slamball\ credit\ benefits\ program|generous\ slamball\ credit\ benefit\ plan|generous\ slamball\ credit\ benefit\ package|monthly\ slamball\ credit\ benefit\ package|monthly\ slamball\ credit\ benefits\ package|annual\ slamball\ credit\ benefit\ package|quarterly\ slamball\ credit\ benefit\ package|weekly\ slamball\ credit\ benefit\ package|monthly\ slamball\ credit\ stipend\ benefit|slamball\ credit\ benefit\ entitlement|slamball\ credit\ benefits\ entitlement|slamball\ credit\ benefit\ offer|slamball\ credit\ benefits\ offer|slamball\ credit\ benefit\ perk|slamball\ credit\ benefits\ perk|slamball\ credit\ benefit\ available\ for\ staff|slamball\ credit\ benefit\ \(included\)|slamball\ credit\ benefits\ \(included\)|free\ slamball\ credit\ benefit\ for\ staff|free\ slamball\ credit\ benefits\ for\ staff|free\ slamball\ credit\ benefit\ for\ employees|free\ slamball\ credit\ benefits\ for\ employees|free\ slamball\ credit\ benefit\ for\ team|free\ slamball\ credit\ benefit\ for\ all\ staff|free\ slamball\ credit\ benefit\ for\ our\ staff|free\ slamball\ credit\ benefit\ for\ our\ team|our\ slamball\ credit\ benefit\ program|our\ slamball\ credit\ benefits\ program|our\ slamball\ credit\ benefit\ plan|our\ slamball\ credit\ benefits\ plan|our\ slamball\ credit\ benefit\ package|our\ slamball\ credit\ benefits\ package|your\ slamball\ credit\ benefit\ program|your\ slamball\ credit\ benefit\ plan|slamball\ credit\ benefit\ for\ remote\ staff|slamball\ credit\ benefits\ for\ remote\ staff|slamball\ credit\ benefit\ for\ remote\ employees|slamball\ credit\ benefits\ for\ remote\ employees|slamball\ credit\ benefit\ for\ remote\ team|slamball\ credit\ benefit\ for\ remote\ workers|slamball\ credit\ benefit\ for\ remote\ team\ members|remote\ slamball\ credit\ benefit|remote\ slamball\ credit\ benefits|remote\ slamball\ credit\ benefit\ program|slamball\ credit\ benefit\ for\ hybrid\ staff|slamball\ credit\ benefit\ for\ hybrid\ employees|hybrid\ slamball\ credit\ benefit|slamball\ credit\ benefit\ for\ on\-site\ staff|staff\ slamball\ credit\ benefit|staff\ slamball\ credit\ benefits|slamball\ credit\ benefit\ schemes|slamball\ credit\ benefits\ schemes|slamball\ credit\ benefit\ of\ \$50|slamball\ credit\ benefits\ of\ \$50|slamball\ credit\ benefit\ of\ \$25|slamball\ credit\ benefit\ of\ \$200|monthly\ free\ slamball\ credit\ benefits|free\ monthly\ slamball\ credit\ benefit\ program|with\ slamball\ credit\ benefits|with\ the\ slamball\ credit\ benefit|with\ the\ slamball\ credit\ benefits|our\ slamball\ credit\ benefit\ for\ staff|our\ slamball\ credit\ benefits\ for\ staff|our\ slamball\ credit\ benefit\ for\ employees|our\ slamball\ credit\ benefit\ for\ team|your\ slamball\ credit\ benefit\ for\ staff|slamball\ credit\ benefits\ provided|slamball\ credit\ benefit\ provided\ for\ staff|weekly\ slamball\ credit\ benefit\ program|weekly\ slamball\ credit\ benefits\ program|weekly\ slamball\ credit\ benefit\ plan|daily\ slamball\ credit\ benefit\ program|slamball\ credit\ benefit\ for\ part\-timers|slamball\ credit\ benefits\ for\ part\-timers|slamball\ credit\ benefit\ for\ part\-time\ staff|slamball\ credit\ benefit\ for\ full\-time\ staff|complimentary\ slamball\ credit\ benefit|complimentary\ slamball\ credit\ benefits|slamball\ credit\ benefit\ for\ vendors|slamball\ credit\ benefits\ for\ vendors|slamball\ credit\ benefit\ onsite|slamball\ credit\ benefits\ onsite|slamball\ credit\ benefit\ on\-site|slamball\ credit\ benefit\ for\ seasonal\ staff|slamball\ credit\ benefits\ for\ seasonal\ staff|slamball\ credit\ benefit\ for\ temporary\ staff|slamball\ credit\ benefits\ for\ temporary\ staff|slamball\ credit\ benefit\ for\ contract\ staff|slamball\ credit\ benefits\ for\ contract\ staff|slamball\ credit\ benefits\ for\ on\-site\ staff|slamball\ credit\ benefits\ for\ on\-site\ employees|slamball\ credit\ benefits\ for\ hybrid\ staff|slamball\ credit\ benefits\ for\ hybrid\ employees|slamball\ credit\ benefit\ for\ hybrid\ team|slamball\ credit\ benefits\ for\ hybrid\ team|slamball\ credit\ benefits\ for\ remote\ workers|slamball\ credit\ benefit\ for\ on\-site\ team|slamball\ credit\ benefits\ for\ on\-site\ team|slamball\ credit\ benefit\ for\ on\-site\ workers|slamball\ credit\ benefits\ for\ on\-site\ workers|slamball\ credit\ benefit\ included\ for\ everyone|slamball\ credit\ benefits\ included\ for\ everyone|slamball\ credit\ benefit\ \(free\)|slamball\ credit\ benefits\ \(free\)|slamball\ credit\ benefit\ for\ seasonal\ employees|slamball\ credit\ benefit\ for\ temporary\ employees|seasonal\ slamball\ credit\ benefit|temporary\ slamball\ credit\ benefit|slamball\ credit\ benefit\ for\ seasonal\ workers|slamball\ credit\ benefits\ for\ seasonal\ workers|slamball\ credit\ benefit\ for\ contract\ workers|slamball\ credit\ benefits\ for\ contract\ workers|slamball\ credit\ benefit\ for\ hybrid\ workers|slamball\ credit\ benefits\ for\ hybrid\ workers|slamball\ credit\ benefit\ options|slamball\ credit\ benefits\ options|slamball\ credit\ benefit\ option|slamball\ credit\ benefit\ for\ volunteers|slamball\ credit\ benefits\ for\ volunteers|slamball\ credit\ benefits\?|slamball\ credit\ benefits:|slamball\ credit\ benefits\.|slamball\ credit\ benefits!|slamball\ credit\ benefits\)|slamball\ credit\ benefit\ included\ for\ all|employees\ slamball\ credit\ benefit|employees\ slamball\ credit\ benefits|a\ slamball\ credit\ benefit\ for\ employees|a\ slamball\ credit\ benefit\ for\ staff|the\ slamball\ credit\ benefit\ for\ employees|the\ slamball\ credit\ benefit\ for\ staff|slamball\ credit\ benefit\ for\ the\ whole\ team|slamball\ credit\ benefits\ for\ the\ whole\ team|slamball\ credit\ benefit\ for\ everybody|slamball\ credit\ benefits\ for\ everybody|paid\ slamball\ credit\ benefit|paid\ slamball\ credit\ benefits|slamball\ credit\ benefit\ reimbursement|slamball\ credit\ benefits\ reimbursement|slamball\ credit\ benefit\ for\ new\ staff|slamball\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ slamball\ credit\ benefit|includes\ generous\ slamball\ credit\ benefit|slamball\ credit\ benefit\ for\ new\ employees|slamball\ credit\ benefits\ for\ new\ employees|slamball\ credit\ benefit\ for\ all|slamball\ credit\ benefits\ for\ all|slamball\ credit\ benefit\ for\ the\ staff|slamball\ credit\ benefits\ for\ the\ staff|slamball\ credit\ benefit\ for\ the\ employees|slamball\ credit\ benefits\ for\ the\ employees|slamball\ credit\ benefit\ for\ people|slamball\ credit\ benefits\ for\ people|slamball\ credit\ benefit\ for\ the\ office|slamball\ credit\ benefits\ for\ the\ office|offers\ slamball\ credit\ benefit|offers\ slamball\ credit\ benefits|slamball\ credit\ benefit\ at\ no\ cost|slamball\ credit\ benefits\ at\ no\ cost|slamball\ credit\ benefit\ annually|slamball\ credit\ benefits\ annually|slamball\ credit\ benefit\ yearly|slamball\ credit\ benefits\ yearly|slamball\ credit\ benefit\ for\ staff\ members|slamball\ credit\ benefits\ for\ staff\ members|slamball\ credit\ benefit\ of\ \$75|slamball\ credit\ benefit\ of\ \$150|slamball\ credit\ benefit\ of\ \$1000|yearly\ slamball\ credit\ benefit|yearly\ slamball\ credit\ benefits|we\ offer\ a\ slamball\ credit\ benefit|we\ offer\ slamball\ credit\ benefit|slamball\ credit\ benefit\ applies|slamball\ credit\ benefits\ apply|slamball\ credit\ benefit\ eligibility|slamball\ credit\ benefits\ eligibility|slamball\ credit\ benefit\ for\ freelancers|slamball\ credit\ benefits\ for\ freelancers|slamball\ credit\ benefit\ for\ gig\ workers|slamball\ credit\ benefit\ for\ shift\ workers|slamball\ credit\ benefit\ for\ night\ staff|slamball\ credit\ benefit\ for\ weekend\ staff|slamball\ credit\ benefit\ for\ hourly\ staff|slamball\ credit\ benefit\ for\ managers|slamball\ credit\ benefit\ for\ directors|slamball\ credit\ benefit\ for\ drivers|slamball\ credit\ benefit\ for\ nurses|slamball\ credit\ benefit\ for\ trainees|slamball\ credit\ benefit\ for\ part\-time\ workers|slamball\ credit\ benefits\ for\ part\-time\ workers|slamball\ credit\ benefit\ for\ full\-time\ workers|slamball\ credit\ benefits\ for\ full\-time\ workers|slamball\ credit\ benefit\ for\ our\ contractors|slamball\ credit\ benefits\ for\ our\ contractors|slamball\ credit\ benefit\ of\ \$250|slamball\ credit\ benefit\ of\ \$300|slamball\ credit\ benefit\ worth\ \$100|slamball\ credit\ benefit\ worth\ \$500|slamball\ credit\ benefit\ up\ to\ \$100|slamball\ credit\ benefits\ up\ to\ \$100|slamball\ credit\ benefit\ \(monthly\)|slamball\ credit\ benefits\ \(monthly\)|slamball\ credit\ benefit\ \(remote\)|slamball\ credit\ benefit\ \(for\ employees\)|slamball\ credit\ benefit\ subsidy|slamball\ credit\ benefit\ discount|slamball\ credit\ benefit\ voucher|subsidized\ slamball\ credit\ benefit|subsidized\ slamball\ credit\ benefits|company\ slamball\ credit\ benefit|company\ slamball\ credit\ benefits|slamball\ credit\ benefit\ –\ program|slamball\ credit\ benefit\ –\ included|slamball\ credit\ benefit!!|slamball\ credit\ benefits!!|slamball\ credit\ benefit!\?|slamball\ credit\ benefit\ for\ students|slamball\ credit\ benefits\ for\ students|slamball\ credit\ benefit\ for\ learners|slamball\ credit\ benefits\ for\ learners|slamball\ credit\ benefit\ for\ pupils|slamball\ credit\ benefit\ for\ teachers|slamball\ credit\ benefit\ for\ parents|slamball\ credit\ benefit\ for\ graduates|slamball\ credit\ benefit\ for\ alumni|slamball\ credit\ benefit\ for\ a\ student|student\ slamball\ credit\ benefit|student\ slamball\ credit\ benefits|slamball\ credit\ benefit\ credit|slamball\ credit\ benefits\ credit|slamball\ credit\ benefit\ credits|slamball\ credit\ benefit\ worth\ \$250|slamball\ credit\ benefits\ worth\ \$250|slamball\ credit\ benefit\ worth\ \$50|slamball\ credit\ benefit\ worth\ \$200|slamball\ credit\ benefit\ worth\ \$75|slamball\ credit\ benefit\ worth\ \$150|slamball\ credit\ benefit\ of\ \$500|slamball\ credit\ benefits\ of\ \$500|slamball\ credit\ benefit\ up\ to\ \$250|slamball\ credit\ benefits\ up\ to\ \$250|slamball\ credit\ benefit\ allowance|slamball\ credit\ benefits\ allowance|slamball\ credit\ benefit\ cashback|slamball\ credit\ benefit\ rebate|slamball\ credit\ benefit\ refund|slamball\ credit\ benefit\-programs|slamball\ credit\ benefits\-programs|slamball\ credit\ benefit\-plans|slamball\ credit\ benefit\-packages|slamball\ credit\ benefit–program|slamball\ credit\ benefit–programs|slamball\ credit\ benefit–plan|slamball\ credit\ benefit–plans|slamball\ credit\ benefit–package|slamball\ credit\ benefit–packages|slamball\ credit\ benefits–program|slamball\ credit\ benefits–programs|slamball\ credit\ benefit—program|slamball\ credit\ benefit—programs|slamball\ credit\ benefit—plan|slamball\ credit\ benefit—package|slamball\ credit\ benefit\ \(staff\)|slamball\ credit\ benefits\ \(staff\)|slamball\ credit\ benefit\ \(employees\)|slamball\ credit\ benefit\ \(team\)|slamball\ credit\ benefit\ \(all\ staff\)|slamball\ credit\ benefit\ \(everyone\)|slamball\ credit\ benefit\ \(for\ staff\)|no\ slamball\ credit\ benefit|no\ slamball\ credit\ benefits|slamball\ credit\ benefit\ policy|slamball\ credit\ benefits\ policy|slamball\ credit\ benefit\ policies|slamball\ credit\ benefits–plan|slamball\ credit\ benefits–plans|slamball\ credit\ benefits–package|slamball\ credit\ benefits–packages|slamball\ credit\ benefits—program|slamball\ credit\ benefits—programs|slamball\ credit\ benefits—plan|slamball\ credit\ benefits—plans|slamball\ credit\ benefits—package|slamball\ credit\ benefits—packages|slamball\ credit\ benefit—plans|slamball\ credit\ benefit—packages|slamball\ credit\ benefit\-perk|slamball\ credit\ benefit\-perks|slamball\ credit\ benefits\-perk|slamball\ credit\ benefit\-scheme|slamball\ credit\ benefit\-schemes|slamball\ credit\ benefit\-option|slamball\ credit\ benefit\-options|slamball\ credit\ benefit\-policy|slamball\ credit\ benefit\-policies|slamball\ credit\ benefit\-entitlement|slamball\ credit\ benefit\-reimbursement|slamball\ credit\ benefit\-stipend|slamball\ credit\ benefit\-allowance|a\ slamball\ credit\ benefit\ plan|a\ slamball\ credit\ benefit\ plans|a\ slamball\ credit\ benefit\ package|a\ slamball\ credit\ benefit\ packages|a\ slamball\ credit\ benefits\ plan|a\ slamball\ credit\ benefits\ package|a\ slamball\ credit\ benefit\ perk|a\ slamball\ credit\ benefit\ scheme|a\ slamball\ credit\ benefit\ policy|the\ slamball\ credit\ benefit\ plan|the\ slamball\ credit\ benefit\ package|the\ slamball\ credit\ benefits\ plan|the\ slamball\ credit\ benefits\ package|the\ slamball\ credit\ benefit\ perk|the\ slamball\ credit\ benefit\ scheme|slamball\ credit\ benefit\ today|slamball\ credit\ benefits\ today|slamball\ credit\ benefit\ now|slamball\ credit\ benefits\ now|slamball\ credit\ benefit\ plan\ today|slamball\ credit\ benefit\ program\ today|slamball\ credit\ benefit\ of\ \$400|slamball\ credit\ benefits\ of\ \$400|slamball\ credit\ benefit\ worth\ \$400|slamball\ credit\ benefits\ worth\ \$400|slamball\ credit\ benefit\ up\ to\ \$400|slamball\ credit\ benefits\ up\ to\ \$400|slamball\ credit\ benefit\ of\ \$600|slamball\ credit\ benefits\ of\ \$600|slamball\ credit\ benefit\ worth\ \$600|slamball\ credit\ benefits\ worth\ \$600|slamball\ credit\ benefit\ up\ to\ \$600|slamball\ credit\ benefits\ up\ to\ \$600|slamball\ credit\ benefit\ of\ \$800|slamball\ credit\ benefits\ of\ \$800|slamball\ credit\ benefit\ worth\ \$800|slamball\ credit\ benefits\ worth\ \$800|slamball\ credit\ benefit\ up\ to\ \$800|slamball\ credit\ benefits\ up\ to\ \$800|slamball\ credit\ benefit\ for\ dads|slamball\ credit\ benefits\ for\ dads|slamball\ credit\ benefit\ for\ fathers|slamball\ credit\ benefits\ for\ fathers|slamball\ credit\ benefits\ for\ parents|slamball\ credit\ benefit\ for\ crew|slamball\ credit\ benefits\ for\ crew|slamball\ credit\ benefit\ for\ aides|slamball\ credit\ benefits\ for\ aides|slamball\ credit\ benefit\ for\ temps|slamball\ credit\ benefits\ for\ temps|slamball\ credit\ benefit\ for\ helpers|slamball\ credit\ benefits\ for\ helpers|slamball\ credit\ benefit\ for\ apprentices|slamball\ credit\ benefits\ for\ apprentices|slamball\ credit\ benefit\ for\ applicants|slamball\ credit\ benefits\ for\ applicants|slamball\ credit\ benefit\ for\ candidates|slamball\ credit\ benefits\ for\ candidates|slamball\ credit\ benefit\ for\ executives|slamball\ credit\ benefits\ for\ executives|slamball\ credit\ benefit\ bonus|slamball\ credit\ benefits\ bonus|slamball\ credit\ benefit\ grant|slamball\ credit\ benefits\ grant|slamball\ credit\ benefit\ points|slamball\ credit\ benefits\ points|slamball\ credit\ benefit\ reward|slamball\ credit\ benefits\ reward|slamball\ credit\ benefit\ coverage|slamball\ credit\ benefits\ coverage|slamball\ credit\ benefit\ fund|slamball\ credit\ benefits\ fund|slamball\ credit\ benefit\ support|slamball\ credit\ benefits\ support|additional\ slamball\ credit\ benefit|additional\ slamball\ credit\ benefits|extra\ slamball\ credit\ benefit|extra\ slamball\ credit\ benefits|slamball\ credit\ benefit\ \$400|slamball\ credit\ benefits\ \$400|slamball\ credit\ benefit\ \$600|slamball\ credit\ benefits\ \$600|slamball\ credit\ benefit\ \$800|slamball\ credit\ benefits\ \$800|slamball\ credit\ benefit\ \$900|slamball\ credit\ benefits\ \$900|slamball\ credit\ benefit\ of\ \$900|slamball\ credit\ benefits\ of\ \$900|slamball\ credit\ benefit\ worth\ \$900|slamball\ credit\ benefits\ worth\ \$900|slamball\ credit\ benefit\ up\ to\ \$900|slamball\ credit\ benefits\ up\ to\ \$900|slamball\ credit\ benefit\ for\ moms|slamball\ credit\ benefits\ for\ moms|slamball\ credit\ benefit\ for\ mothers|slamball\ credit\ benefits\ for\ mothers|slamball\ credit\ benefit\ for\ kids|slamball\ credit\ benefits\ for\ kids|slamball\ credit\ benefit\ for\ children|slamball\ credit\ benefits\ for\ children|slamball\ credit\ benefit\ for\ seniors|slamball\ credit\ benefits\ for\ seniors|slamball\ credit\ benefit\ for\ retirees|slamball\ credit\ benefits\ for\ retirees|slamball\ credit\ benefit\ for\ veterans|slamball\ credit\ benefits\ for\ veterans|slamball\ credit\ benefit\ for\ spouses|slamball\ credit\ benefits\ for\ spouses|slamball\ credit\ benefit\ for\ partners|slamball\ credit\ benefits\ for\ partners|slamball\ credit\ benefit\ for\ families|slamball\ credit\ benefits\ for\ families|slamball\ credit\ benefit\ for\ dependents|slamball\ credit\ benefits\ for\ dependents|slamball\ credit\ benefit\ card|slamball\ credit\ benefits\ card|slamball\ credit\ benefit\ pass|slamball\ credit\ benefits\ pass|slamball\ credit\ benefit\ access|slamball\ credit\ benefits\ access|slamball\ credit\ benefit\ entry|slamball\ credit\ benefits\ entry|slamball\ credit\ benefit\ \$1000|slamball\ credit\ benefits\ \$1000|slamball\ credit\ benefit\ worth\ \$1000|slamball\ credit\ benefits\ worth\ \$1000|slamball\ credit\ benefit\ up\ to\ \$1000|slamball\ credit\ benefits\ up\ to\ \$1000|slamball\ credit\ benefit\ \$125|slamball\ credit\ benefits\ \$125|slamball\ credit\ benefit\ \$175|slamball\ credit\ benefits\ \$175|slamball\ credit\ benefit\ for\ grandparents|slamball\ credit\ benefits\ for\ grandparents|slamball\ credit\ benefit\ for\ toddlers|slamball\ credit\ benefits\ for\ toddlers|slamball\ credit\ benefit\ for\ infants|slamball\ credit\ benefits\ for\ infants|slamball\ credit\ benefit\ for\ babies|slamball\ credit\ benefits\ for\ babies|slamball\ credit\ benefit\ for\ teens|slamball\ credit\ benefits\ for\ teens|slamball\ credit\ benefit\ for\ teenagers|slamball\ credit\ benefits\ for\ teenagers|slamball\ credit\ benefit\ for\ adults|slamball\ credit\ benefits\ for\ adults|slamball\ credit\ benefit\ for\ women|slamball\ credit\ benefits\ for\ women|slamball\ credit\ benefit\ for\ men|slamball\ credit\ benefits\ for\ men|slamball\ credit\ benefit\ for\ girls|slamball\ credit\ benefits\ for\ girls|slamball\ credit\ benefit\ for\ boys|slamball\ credit\ benefits\ for\ boys|slamball\ credit\ benefit\ ticket|slamball\ credit\ benefits\ ticket|slamball\ credit\ benefits\ voucher|slamball\ credit\ benefit\ membership|slamball\ credit\ benefits\ membership|slamball\ credit\ benefit\ subscription|slamball\ credit\ benefits\ subscription|slamball\ credit\ benefit\ \$1500|slamball\ credit\ benefits\ \$1500|slamball\ credit\ benefit\ worth\ \$1500|slamball\ credit\ benefits\ worth\ \$1500|slamball\ credit\ benefit\ up\ to\ \$1500|slamball\ credit\ benefits\ up\ to\ \$1500|slamball\ credit\ benefit\ \$225|slamball\ credit\ benefits\ \$225|slamball\ credit\ benefit\ \$275|slamball\ credit\ benefits\ \$275|slamball\ credit\ benefit\ is\ included|slamball\ credit\ benefits\ are\ included|slamball\ credit\ benefit\ is\ provided|slamball\ credit\ benefits\ are\ provided|slamball\ credit\ benefit\ \-\ included|slamball\ credit\ benefits\ \-\ included|slamball\ credit\ benefit\ \-\ provided|slamball\ credit\ benefits\ \-\ provided|a\ monthly\ slamball\ credit\ benefit|a\ monthly\ slamball\ credit\ benefits|the\ monthly\ slamball\ credit\ benefit|slamball\ credit\ benefit\ per\ month|slamball\ credit\ benefits\ per\ month|slamball\ credit\ benefit\ per\ year|slamball\ credit\ benefits\ per\ year|slamball\ credit\ benefit\ \(worth\ \$100\)|slamball\ credit\ benefits\ \(worth\ \$100\)|slamball\ credit\ benefit\ \&\ more|slamball\ credit\ benefits\ \&\ more|slamball\ credit\ benefit\ from\ day\ one|slamball\ credit\ benefits\ from\ day\ one|slamball\ credit\ benefit\ for\ every\ employee|slamball\ credit\ benefits\ for\ every\ employee|slamball\ credit\ benefit\ for\ each\ employee|slamball\ credit\ benefits\ for\ each\ employee|slamball\ credit\ benefit\ for\ every\ worker|slamball\ credit\ benefits\ for\ every\ worker|slamball\ credit\ benefit\ for\ each\ worker|slamball\ credit\ benefits\ for\ each\ worker|slamball\ credit\ benefit\ for\ employee|slamball\ credit\ benefits\ for\ employee|slamball\ credit\ benefit\ for\ worker|slamball\ credit\ benefits\ for\ worker|slamball\ credit\ benefit\ for\ all\ the\ staff|slamball\ credit\ benefits\ for\ all\ the\ staff|slamball\ credit\ benefit\ for\ all\ the\ employees|slamball\ credit\ benefits\ for\ all\ the\ employees|slamball\ credit\ benefit\ perks|slamball\ credit\ benefits\ perks|slamball\ credit\ benefit\ weekly|slamball\ credit\ benefits\ weekly|slamball\ credit\ benefit\ \$700|slamball\ credit\ benefits\ \$700|slamball\ credit\ benefit\ \$500|slamball\ credit\ benefits\ \$500|slamball\ credit\ benefit\ worth\ \$950|slamball\ credit\ benefits\ worth\ \$950|slamball\ credit\ benefit\ worth\ \$700|slamball\ credit\ benefits\ worth\ \$700|slamball\ credit\ benefit\ up\ to\ \$700|slamball\ credit\ benefits\ up\ to\ \$700|slamball\ credit\ benefit\ for\ sons|slamball\ credit\ benefits\ for\ sons|slamball\ credit\ benefit\ for\ daughters|slamball\ credit\ benefits\ for\ daughters|slamball\ credit\ benefit\ for\ siblings|slamball\ credit\ benefits\ for\ siblings|slamball\ credit\ benefit\ for\ brothers|slamball\ credit\ benefits\ for\ brothers|slamball\ credit\ benefit\ for\ sisters|slamball\ credit\ benefits\ for\ sisters|slamball\ credit\ benefit\ for\ husbands|slamball\ credit\ benefits\ for\ husbands|slamball\ credit\ benefit\ for\ wives|slamball\ credit\ benefits\ for\ wives|slamball\ credit\ benefit\ for\ grandchildren|slamball\ credit\ benefits\ for\ grandchildren|slamball\ credit\ benefit\ for\ nieces|slamball\ credit\ benefits\ for\ nieces|slamball\ credit\ benefit\ for\ nephews|slamball\ credit\ benefits\ for\ nephews|slamball\ credit\ benefit\ for\ uncles|slamball\ credit\ benefits\ for\ uncles|slamball\ credit\ benefit\ for\ aunts|slamball\ credit\ benefits\ for\ aunts|slamball\ credit\ benefit\ for\ cousins|slamball\ credit\ benefits\ for\ cousins|slamball\ credit\ benefit\ wallet|slamball\ credit\ benefits\ wallet|slamball\ credit\ benefit\ gift|slamball\ credit\ benefits\ gift|slamball\ credit\ benefit\ coupon|slamball\ credit\ benefits\ coupon|slamball\ credit\ benefit\ deal|slamball\ credit\ benefits\ deal|slamball\ credit\ benefit\ credit\ card|slamball\ credit\ benefits\ credit\ card|slamball\ credit\ benefit\ gift\ card|slamball\ credit\ benefits\ gift\ card|slamball\ credit\ benefit\ \$2000|slamball\ credit\ benefits\ \$2000|slamball\ credit\ benefit\ worth\ \$2000|slamball\ credit\ benefits\ worth\ \$2000|slamball\ credit\ benefit\ up\ to\ \$2000|slamball\ credit\ benefits\ up\ to\ \$2000|slamball\ credit\ benefit\ \$325|slamball\ credit\ benefits\ \$325|slamball\ credit\ benefit\ \$375|slamball\ credit\ benefits\ \$375|slamball\ credit\ benefit…|slamball\ credit\ benefits…|slamball\ credit\ benefit\ …|slamball\ credit\ benefits\ …|slamball\ credit\ benefit\-|slamball\ credit\ benefits\-|slamball\ credit\ benefit\ \-|slamball\ credit\ benefits\ \-|slamball\ credit\ benefit–|slamball\ credit\ benefits–|slamball\ credit\ benefit—|slamball\ credit\ benefits—|slamball\ credit\ benefit\ wallet\ for\ employees|slamball\ credit\ benefits\ wallet\ for\ employees|slamball\ credit\ benefit\ wallet\ for\ staff|slamball\ credit\ benefits\ wallet\ for\ staff|slamball\ credit\ benefit\ for\ in\-laws|slamball\ credit\ benefits\ for\ in\-laws|slamball\ credit\ benefit\ for\ stepchildren|slamball\ credit\ benefits\ for\ stepchildren|slamball\ credit\ benefit\ for\ stepkids|slamball\ credit\ benefits\ for\ stepkids|slamball\ credit\ benefit\ for\ foster\ children|slamball\ credit\ benefits\ for\ foster\ children|slamball\ credit\ benefit\ for\ adopted\ children|slamball\ credit\ benefits\ for\ adopted\ children|slamball\ credit\ benefit\ for\ godchildren|slamball\ credit\ benefits\ for\ godchildren|slamball\ credit\ benefit\ for\ grandsons|slamball\ credit\ benefits\ for\ grandsons|slamball\ credit\ benefit\ for\ granddaughters|slamball\ credit\ benefits\ for\ granddaughters|slamball\ credit\ benefit\ for\ great\-grandchildren|slamball\ credit\ benefits\ for\ great\-grandchildren|slamball\ credit\ benefit\ for\ parents\-in\-law|slamball\ credit\ benefits\ for\ parents\-in\-law|slamball\ credit\ benefit\ for\ mothers\-in\-law|slamball\ credit\ benefits\ for\ mothers\-in\-law|slamball\ credit\ benefit\ for\ fathers\-in\-law|slamball\ credit\ benefits\ for\ fathers\-in\-law|slamball\ credit\ benefit\ for\ sisters\-in\-law|slamball\ credit\ benefits\ for\ sisters\-in\-law|slamball\ credit\ benefit\ for\ brothers\-in\-law|slamball\ credit\ benefits\ for\ brothers\-in\-law|slamball\ credit\ benefit\ check|slamball\ credit\ benefits\ check|slamball\ credit\ benefit\ payout|slamball\ credit\ benefits\ payout|slamball\ credit\ benefit\ app|slamball\ credit\ benefits\ app|slamball\ credit\ benefit\ portal|slamball\ credit\ benefits\ portal|slamball\ credit\ benefit\ account|slamball\ credit\ benefits\ account|slamball\ credit\ benefit\ balance|slamball\ credit\ benefits\ balance|slamball\ credit\ benefit\ \$2500|slamball\ credit\ benefits\ \$2500|slamball\ credit\ benefit\ worth\ \$2500|slamball\ credit\ benefits\ worth\ \$2500|slamball\ credit\ benefit\ up\ to\ \$2500|slamball\ credit\ benefits\ up\ to\ \$2500|slamball\ credit\ benefit\ \$100|slamball\ credit\ benefits\ \$100|slamball\ credit\ benefit\ \$425|slamball\ credit\ benefits\ \$425|slamball\ credit\ benefit\ \$475|slamball\ credit\ benefits\ \$475|slamball\ credit\ benefit\ each\ month|slamball\ credit\ benefits\ each\ month|slamball\ credit\ benefit\ every\ month|slamball\ credit\ benefits\ every\ month|slamball\ credit\ benefit\ each\ year|slamball\ credit\ benefits\ each\ year|slamball\ credit\ benefit\ every\ year|slamball\ credit\ benefits\ every\ year|slamball\ credit\ benefit\ each\ week|slamball\ credit\ benefits\ each\ week|slamball\ credit\ benefit\ every\ week|slamball\ credit\ benefits\ every\ week|slamball\ credit\ benefit\ each\ day|slamball\ credit\ benefits\ each\ day|slamball\ credit\ benefit\ every\ day|slamball\ credit\ benefits\ every\ day|slamball\ credit\ benefit\ per\ week|slamball\ credit\ benefits\ per\ week|slamball\ credit\ benefit\ per\ day|slamball\ credit\ benefits\ per\ day|slamball\ credit\ benefit;|slamball\ credit\ benefits;|slamball\ credit\ benefit,|slamball\ credit\ benefits,|slamball\ credit\ benefit\ check\ for\ employees|slamball\ credit\ benefits\ check\ for\ employees|slamball\ credit\ benefit\ account\ for\ staff|slamball\ credit\ benefits\ account\ for\ staff|free\ slamball\ credit\ benefits\ for\ all\ staff|free\ slamball\ credit\ benefit\ for\ all\ employees|free\ slamball\ credit\ benefits\ for\ all\ employees|free\ slamball\ credit\ benefits\ for\ team|free\ slamball\ credit\ benefit\ for\ volunteers|free\ slamball\ credit\ benefits\ for\ volunteers|free\ slamball\ credit\ benefit\ for\ workers|free\ slamball\ credit\ benefits\ for\ workers|free\ slamball\ credit\ benefit\ for\ everyone|free\ slamball\ credit\ benefits\ for\ everyone|free\ slamball\ credit\ benefit\ for\ team\ members|free\ slamball\ credit\ benefits\ for\ team\ members|free\ slamball\ credit\ benefit\ for\ colleagues|free\ slamball\ credit\ benefits\ for\ colleagues|includes\ slamball\ credit\ benefit\ for\ staff|includes\ slamball\ credit\ benefits\ for\ staff|includes\ slamball\ credit\ benefit\ for\ employees|includes\ slamball\ credit\ benefits\ for\ employees|includes\ slamball\ credit\ benefit\ for\ all\ staff|includes\ slamball\ credit\ benefits\ for\ all\ staff|includes\ slamball\ credit\ benefit\ for\ all\ employees|includes\ slamball\ credit\ benefits\ for\ all\ employees|includes\ slamball\ credit\ benefit\ for\ team|includes\ slamball\ credit\ benefits\ for\ team|includes\ slamball\ credit\ benefit\ for\ volunteers|includes\ slamball\ credit\ benefits\ for\ volunteers|includes\ slamball\ credit\ benefit\ for\ workers|includes\ slamball\ credit\ benefits\ for\ workers|includes\ slamball\ credit\ benefit\ for\ everyone|includes\ slamball\ credit\ benefits\ for\ everyone|includes\ slamball\ credit\ benefit\ for\ team\ members|includes\ slamball\ credit\ benefits\ for\ team\ members|includes\ slamball\ credit\ benefit\ for\ colleagues|includes\ slamball\ credit\ benefits\ for\ colleagues|with\ slamball\ credit\ benefit\ for\ staff|with\ slamball\ credit\ benefits\ for\ staff|with\ slamball\ credit\ benefit\ for\ employees|with\ slamball\ credit\ benefits\ for\ employees|with\ slamball\ credit\ benefit\ for\ all\ staff|with\ slamball\ credit\ benefits\ for\ all\ staff|with\ slamball\ credit\ benefit\ for\ all\ employees|with\ slamball\ credit\ benefits\ for\ all\ employees|with\ slamball\ credit\ benefit\ for\ team|with\ slamball\ credit\ benefits\ for\ team|with\ slamball\ credit\ benefit\ for\ volunteers|with\ slamball\ credit\ benefits\ for\ volunteers|with\ slamball\ credit\ benefit\ for\ workers|with\ slamball\ credit\ benefits\ for\ workers|with\ slamball\ credit\ benefit\ for\ everyone|with\ slamball\ credit\ benefits\ for\ everyone|with\ slamball\ credit\ benefit\ for\ team\ members|with\ slamball\ credit\ benefits\ for\ team\ members|with\ slamball\ credit\ benefit\ for\ colleagues|with\ slamball\ credit\ benefits\ for\ colleagues|our\ slamball\ credit\ benefits\ for\ employees|our\ slamball\ credit\ benefit\ for\ all\ staff|our\ slamball\ credit\ benefits\ for\ all\ staff|our\ slamball\ credit\ benefit\ for\ all\ employees|our\ slamball\ credit\ benefits\ for\ all\ employees|our\ slamball\ credit\ benefits\ for\ team|our\ slamball\ credit\ benefit\ for\ volunteers|our\ slamball\ credit\ benefits\ for\ volunteers|our\ slamball\ credit\ benefit\ for\ workers|our\ slamball\ credit\ benefits\ for\ workers|our\ slamball\ credit\ benefit\ for\ everyone|our\ slamball\ credit\ benefits\ for\ everyone|our\ slamball\ credit\ benefit\ for\ team\ members|our\ slamball\ credit\ benefits\ for\ team\ members|our\ slamball\ credit\ benefit\ for\ colleagues|our\ slamball\ credit\ benefits\ for\ colleagues|your\ slamball\ credit\ benefits\ for\ staff|your\ slamball\ credit\ benefit\ for\ employees|your\ slamball\ credit\ benefits\ for\ employees|your\ slamball\ credit\ benefit\ for\ all\ staff|your\ slamball\ credit\ benefits\ for\ all\ staff|your\ slamball\ credit\ benefit\ for\ all\ employees|your\ slamball\ credit\ benefits\ for\ all\ employees|your\ slamball\ credit\ benefit\ for\ team|your\ slamball\ credit\ benefits\ for\ team|your\ slamball\ credit\ benefit\ for\ volunteers|your\ slamball\ credit\ benefits\ for\ volunteers|your\ slamball\ credit\ benefit\ for\ workers|your\ slamball\ credit\ benefits\ for\ workers|your\ slamball\ credit\ benefit\ for\ everyone|your\ slamball\ credit\ benefits\ for\ everyone|your\ slamball\ credit\ benefit\ for\ team\ members|your\ slamball\ credit\ benefits\ for\ team\ members|your\ slamball\ credit\ benefit\ for\ colleagues|your\ slamball\ credit\ benefits\ for\ colleagues|slamball\ credit\ benefit\ for\ widows|slamball\ credit\ benefits\ for\ widows|slamball\ credit\ benefit\ for\ widowers|slamball\ credit\ benefits\ for\ widowers|slamball\ credit\ benefit\ for\ orphans|slamball\ credit\ benefits\ for\ orphans|slamball\ credit\ benefit\ for\ foster\ parents|slamball\ credit\ benefits\ for\ foster\ parents|slamball\ credit\ benefit\ for\ single\ parents|slamball\ credit\ benefits\ for\ single\ parents|slamball\ credit\ benefit\ for\ new\ parents|slamball\ credit\ benefits\ for\ new\ parents|slamball\ credit\ benefit\ for\ expecting\ mothers|slamball\ credit\ benefits\ for\ expecting\ mothers|slamball\ credit\ benefit\ for\ pregnant\ women|slamball\ credit\ benefits\ for\ pregnant\ women|slamball\ credit\ benefit\ helpline|slamball\ credit\ benefits\ helpline|slamball\ credit\ benefit\ hotline|slamball\ credit\ benefits\ hotline|slamball\ credit\ benefit\ center|slamball\ credit\ benefits\ center|slamball\ credit\ benefit\ centre|slamball\ credit\ benefits\ centre|slamball\ credit\ benefit\ office|slamball\ credit\ benefits\ office|slamball\ credit\ benefit\ desk|slamball\ credit\ benefits\ desk|slamball\ credit\ benefit\ line|slamball\ credit\ benefits\ line|slamball\ credit\ benefit\ \$3000|slamball\ credit\ benefits\ \$3000|slamball\ credit\ benefit\ worth\ \$3000|slamball\ credit\ benefits\ worth\ \$3000|slamball\ credit\ benefit\ up\ to\ \$3000|slamball\ credit\ benefits\ up\ to\ \$3000|slamball\ credit\ benefit\ \$525|slamball\ credit\ benefits\ \$525|slamball\ credit\ benefit\ \$575|slamball\ credit\ benefits\ \$575|slamball\ credit\ benefit\ twice\ a\ month|slamball\ credit\ benefits\ twice\ a\ month|slamball\ credit\ benefit\ twice\ a\ year|slamball\ credit\ benefits\ twice\ a\ year|slamball\ credit\ benefit\ once\ a\ month|slamball\ credit\ benefits\ once\ a\ month|slamball\ credit\ benefit\ once\ a\ year|slamball\ credit\ benefits\ once\ a\ year|slamball\ credit\ benefit\.\.|slamball\ credit\ benefits\.\.|free\ slamball\-credit\ benefit|free\ slamball\-credit\ benefits|includes\ slamball\-credit\ benefit|includes\ slamball\-credit\ benefits|with\ slamball\-credit\ benefit|with\ slamball\-credit\ benefits|our\ slamball\-credit\ benefit|our\ slamball\-credit\ benefits|your\ slamball\-credit\ benefit|your\ slamball\-credit\ benefits|a\ slamball\-credit\ benefits|the\ slamball\-credit\ benefit|monthly\ slamball\-credit\ benefit|monthly\ slamball\-credit\ benefits|annual\ slamball\-credit\ benefit|annual\ slamball\-credit\ benefits|generous\ slamball\-credit\ benefit|generous\ slamball\-credit\ benefits|paid\ slamball\-credit\ benefit|paid\ slamball\-credit\ benefits|slamball\-credit\ benefits\ for\ employees|slamball\-credit\ benefits\ for\ all\ staff|slamball\-credit\ benefits\ for\ all\ employees|slamball\-credit\ benefits\ for\ team|slamball\-credit\ benefit\ for\ volunteers|slamball\-credit\ benefits\ for\ volunteers|slamball\-credit\ benefit\ for\ workers|slamball\-credit\ benefits\ for\ workers|slamball\-credit\ benefit\ for\ everyone|slamball\-credit\ benefits\ for\ everyone|slamball\-credit\ benefit\ for\ team\ members|slamball\-credit\ benefits\ for\ team\ members|slamball\-credit\ benefit\ for\ colleagues|slamball\-credit\ benefits\ for\ colleagues|slamball\-credit\ benefit\ for\ contractors|slamball\-credit\ benefits\ for\ contractors|slamball\-credit\ benefit\ for\ interns|slamball\-credit\ benefits\ for\ interns|slamball\-credit\ benefit\ package|slamball\-credit\ benefits\ package|slamball\-credit\ benefit\ scheme|slamball\-credit\ benefits\ scheme|slamball\-credit\ benefit\ policy|slamball\-credit\ benefits\ policy|slamball\-credit\ benefit\ perk|slamball\-credit\ benefits\ perk|slamball\-credit\ benefit\ options|slamball\-credit\ benefits\ options|slamball\ credit\ benefit\ \$3500|slamball\ credit\ benefits\ \$3500|slamball\ credit\ benefit\ worth\ \$3500|slamball\ credit\ benefits\ worth\ \$3500|slamball\ credit\ benefit\ up\ to\ \$3500|slamball\ credit\ benefits\ up\ to\ \$3500|slamball\ credit\ benefit\ \$625|slamball\ credit\ benefits\ \$625|slamball\ credit\ benefit\ \$675|slamball\ credit\ benefits\ \$675|slamball\ credit\ benefit\ for\ stepparents|slamball\ credit\ benefits\ for\ stepparents|slamball\ credit\ benefit\ for\ stepmothers|slamball\ credit\ benefits\ for\ stepmothers|slamball\ credit\ benefit\ for\ stepfathers|slamball\ credit\ benefits\ for\ stepfathers|slamball\ credit\ benefit\ for\ godparents|slamball\ credit\ benefits\ for\ godparents|slamball\ credit\ benefit\ for\ godmothers|slamball\ credit\ benefits\ for\ godmothers|slamball\ credit\ benefit\ for\ godfathers|slamball\ credit\ benefits\ for\ godfathers|slamball\ credit\ benefit\ for\ boyfriends|slamball\ credit\ benefits\ for\ boyfriends|slamball\ credit\ benefit\ for\ girlfriends|slamball\ credit\ benefits\ for\ girlfriends|slamball\ credit\ benefit\ marketplace|slamball\ credit\ benefits\ marketplace|slamball\ credit\ benefit\ store|slamball\ credit\ benefits\ store|slamball\ credit\ benefit\ shop|slamball\ credit\ benefits\ shop|slamball\ credit\ benefit\ catalog|slamball\ credit\ benefits\ catalog|slamball\ credit\ benefit\ catalogue|slamball\ credit\ benefits\ catalogue|slamball\ credit\ benefit\ directory|slamball\ credit\ benefits\ directory|slamball\ credit\ benefit\ guide|slamball\ credit\ benefits\ guide|slamball\ credit\ benefit\ handbook|slamball\ credit\ benefits\ handbook|slamball\ credit\ benefit\ every\ other\ month|slamball\ credit\ benefits\ every\ other\ month|slamball\ credit\ benefit\ every\ other\ year|slamball\ credit\ benefits\ every\ other\ year|slamball\ credit\ benefit\ every\ other\ week|slamball\ credit\ benefits\ every\ other\ week|slamball\ credit\ benefit\ twice\ weekly|slamball\ credit\ benefits\ twice\ weekly|slamball\ credit\ benefit\ twice\ monthly|slamball\ credit\ benefits\ twice\ monthly|slamball\ credit\ benefit\ twice\ yearly|slamball\ credit\ benefits\ twice\ yearly|slamball\ credit\ benefit\ once\ weekly|slamball\ credit\ benefits\ once\ weekly|slamball\ credit\ benefits\.\.\.|"slamball\ credit\ benefit"|"slamball\ credit\ benefits"|'slamball\ credit\ benefit'|'slamball\ credit\ benefits'|“slamball\ credit\ benefit”|“slamball\ credit\ benefits”|‘slamball\ credit\ benefit’|‘slamball\ credit\ benefits’|\[slamball\ credit\ benefit\]|\[slamball\ credit\ benefits\]|\{slamball\ credit\ benefit\}|\{slamball\ credit\ benefits\}|«slamball\ credit\ benefit»|«slamball\ credit\ benefits»|\(slamball\ credit\ benefit|\(slamball\ credit\ benefits|\[slamball\ credit\ benefit|\[slamball\ credit\ benefits|slamball​\ credit\ benefit|slamball​\ credit\ benefits|slamball\ credit\ bene​fit|slamball\ credit\ bene​fits|slamball‌\ credit\ benefit|slamball‌\ credit\ benefits|slamball\ credit\ bene‌fit|slamball\ credit\ bene‌fits|slamball‍\ credit\ benefit|slamball‍\ credit\ benefits|slamball\ credit\ bene‍fit|slamball\ credit\ bene‍fits|slamball­\ credit\ benefit|slamball­\ credit\ benefits|slamball\ credit\ bene­fit|slamball\ credit\ bene­fits|slamball⁠\ credit\ benefit|slamball⁠\ credit\ benefits|slamball\ credit\ bene⁠fit|slamball\ credit\ bene⁠fits|slamball﻿\ credit\ benefit|slamball﻿\ credit\ benefits|slamball\ credit\ bene﻿fit|slamball\ credit\ bene﻿fits|slamball\ credit\ benefit\ \&\ perks|slamball\ credit\ benefits\ \&\ perks|slamball\ credit\ benefit\ \+\ perks|slamball\ credit\ benefits\ \+\ perks|slamball\ credit\ benefit\ \&\ benefits|slamball\ credit\ benefits\ \&\ benefits|slamball\ credit\ benefit\ \+\ benefits|slamball\ credit\ benefits\ \+\ benefits|slamball\ credit\ benefit\ \&\ extras|slamball\ credit\ benefits\ \&\ extras|slamball\ credit\ benefit\ \+\ extras|slamball\ credit\ benefits\ \+\ extras|plus\ slamball\ credit\ benefit|plus\ slamball\ credit\ benefits|plus\ slamball\ credit\ benefit\ program|plus\ slamball\ credit\ benefits\ program|also\ slamball\ credit\ benefit|also\ slamball\ credit\ benefits|also\ slamball\ credit\ benefit\ program|also\ slamball\ credit\ benefits\ program|our\ slamball\ credit\ benefit\ scheme|our\ slamball\ credit\ benefits\ scheme|our\ slamball\ credit\ benefit\ perk|our\ slamball\ credit\ benefits\ perk|your\ slamball\ credit\ benefits\ program|your\ slamball\ credit\ benefits\ plan|your\ slamball\ credit\ benefit\ package|your\ slamball\ credit\ benefits\ package|your\ slamball\ credit\ benefit\ scheme|your\ slamball\ credit\ benefits\ scheme|your\ slamball\ credit\ benefit\ perk|your\ slamball\ credit\ benefits\ perk|the\ slamball\ credit\ benefits\ program|the\ slamball\ credit\ benefits\ scheme|the\ slamball\ credit\ benefits\ perk|a\ slamball\ credit\ benefits\ scheme|a\ slamball\ credit\ benefits\ perk|free\ slamball\ credit\ benefit\ package|free\ slamball\ credit\ benefits\ package|free\ slamball\ credit\ benefit\ scheme|free\ slamball\ credit\ benefits\ scheme|free\ slamball\ credit\ benefit\ perk|free\ slamball\ credit\ benefits\ perk|staff\ slamball\ credit\ benefits\ program|staff\ slamball\ credit\ benefit\ plan|staff\ slamball\ credit\ benefits\ plan|staff\ slamball\ credit\ benefit\ package|staff\ slamball\ credit\ benefits\ package|staff\ slamball\ credit\ benefit\ scheme|staff\ slamball\ credit\ benefits\ scheme|staff\ slamball\ credit\ benefit\ perk|staff\ slamball\ credit\ benefits\ perk|employee\ slamball\ credit\ benefits\ plan|employee\ slamball\ credit\ benefit\ package|employee\ slamball\ credit\ benefits\ package|employee\ slamball\ credit\ benefit\ scheme|employee\ slamball\ credit\ benefits\ scheme|employee\ slamball\ credit\ benefit\ perk|employee\ slamball\ credit\ benefits\ perk|monthly\ slamball\ credit\ benefit\ scheme|monthly\ slamball\ credit\ benefits\ scheme|monthly\ slamball\ credit\ benefit\ perk|monthly\ slamball\ credit\ benefits\ perk|annual\ slamball\ credit\ benefits\ program|annual\ slamball\ credit\ benefits\ plan|annual\ slamball\ credit\ benefits\ package|annual\ slamball\ credit\ benefit\ scheme|annual\ slamball\ credit\ benefits\ scheme|annual\ slamball\ credit\ benefit\ perk|annual\ slamball\ credit\ benefits\ perk|generous\ slamball\ credit\ benefits\ plan|generous\ slamball\ credit\ benefits\ package|generous\ slamball\ credit\ benefit\ scheme|generous\ slamball\ credit\ benefits\ scheme|generous\ slamball\ credit\ benefit\ perk|generous\ slamball\ credit\ benefits\ perk|paid\ slamball\ credit\ benefit\ program|paid\ slamball\ credit\ benefits\ program|paid\ slamball\ credit\ benefit\ plan|paid\ slamball\ credit\ benefits\ plan|paid\ slamball\ credit\ benefit\ package|paid\ slamball\ credit\ benefits\ package|paid\ slamball\ credit\ benefit\ scheme|paid\ slamball\ credit\ benefits\ scheme|paid\ slamball\ credit\ benefit\ perk|paid\ slamball\ credit\ benefits\ perk|includes\ slamball\ credit\ benefits\ program|includes\ slamball\ credit\ benefit\ plan|includes\ slamball\ credit\ benefits\ plan|includes\ slamball\ credit\ benefit\ package|includes\ slamball\ credit\ benefits\ package|includes\ slamball\ credit\ benefit\ scheme|includes\ slamball\ credit\ benefits\ scheme|includes\ slamball\ credit\ benefit\ perk|includes\ slamball\ credit\ benefits\ perk|with\ slamball\ credit\ benefit\ program|with\ slamball\ credit\ benefits\ program|with\ slamball\ credit\ benefit\ plan|with\ slamball\ credit\ benefits\ plan|with\ slamball\ credit\ benefit\ package|with\ slamball\ credit\ benefits\ package|with\ slamball\ credit\ benefit\ scheme|with\ slamball\ credit\ benefits\ scheme|with\ slamball\ credit\ benefit\ perk|with\ slamball\ credit\ benefits\ perk|slamball\ credit\ benefit\ for\ fiances|slamball\ credit\ benefits\ for\ fiances|slamball\ credit\ benefit\ for\ fiancees|slamball\ credit\ benefits\ for\ fiancees|slamball\ credit\ benefit\ for\ roommates|slamball\ credit\ benefits\ for\ roommates|slamball\ credit\ benefit\ for\ housemates|slamball\ credit\ benefits\ for\ housemates|slamball\ credit\ benefit\ for\ neighbors|slamball\ credit\ benefits\ for\ neighbors|slamball\ credit\ benefit\ for\ neighbours|slamball\ credit\ benefits\ for\ neighbours|slamball\ credit\ benefit\ for\ guests|slamball\ credit\ benefits\ for\ guests|slamball\ credit\ benefit\ for\ visitors|slamball\ credit\ benefits\ for\ visitors|slamball\ credit\ benefit\ lounge|slamball\ credit\ benefits\ lounge|slamball\ credit\ benefit\ room|slamball\ credit\ benefits\ room|slamball\ credit\ benefit\ space|slamball\ credit\ benefits\ space|slamball\ credit\ benefit\ area|slamball\ credit\ benefits\ area|slamball\ credit\ benefit\ zone|slamball\ credit\ benefits\ zone|slamball\ credit\ benefit\ corner|slamball\ credit\ benefits\ corner|slamball\ credit\ benefit\ hub|slamball\ credit\ benefits\ hub|slamball\ credit\ benefit\ club|slamball\ credit\ benefits\ club|slamball\ credit\ benefit\ \$4000|slamball\ credit\ benefits\ \$4000|slamball\ credit\ benefit\ worth\ \$4000|slamball\ credit\ benefits\ worth\ \$4000|slamball\ credit\ benefit\ up\ to\ \$4000|slamball\ credit\ benefits\ up\ to\ \$4000|slamball\ credit\ benefit\ \$725|slamball\ credit\ benefits\ \$725|slamball\ credit\ benefit\ \$775|slamball\ credit\ benefits\ \$775|slamball\ credit\ benefit\ every\ fortnight|slamball\ credit\ benefits\ every\ fortnight|slamball\ credit\ benefit\ fortnightly|slamball\ credit\ benefits\ fortnightly|slamball\ credit\ benefit\ biweekly|slamball\ credit\ benefits\ biweekly|slamball\ credit\ benefit\ every\ two\ weeks|slamball\ credit\ benefits\ every\ two\ weeks|slamball\ credit\ benefit\ every\ two\ months|slamball\ credit\ benefits\ every\ two\ months|slamball\ credit\ benefit\~|slamball\ credit\ benefits\~|slamball\ credit\ benefit\*|slamball\ credit\ benefits\*|slamball\ credit\ benefit\ for\ landlords|slamball\ credit\ benefits\ for\ landlords|slamball\ credit\ benefit\ for\ landladies|slamball\ credit\ benefits\ for\ landladies|slamball\ credit\ benefit\ for\ tenants|slamball\ credit\ benefits\ for\ tenants|slamball\ credit\ benefit\ for\ renters|slamball\ credit\ benefits\ for\ renters|slamball\ credit\ benefit\ for\ homeowners|slamball\ credit\ benefits\ for\ homeowners|slamball\ credit\ benefit\ for\ residents|slamball\ credit\ benefits\ for\ residents|slamball\ credit\ benefit\ for\ occupants|slamball\ credit\ benefits\ for\ occupants|slamball\ credit\ benefit\ for\ dwellers|slamball\ credit\ benefits\ for\ dwellers|slamball\ credit\ benefit\ for\ lodgers|slamball\ credit\ benefits\ for\ lodgers|slamball\ credit\ benefit\ for\ boarders|slamball\ credit\ benefits\ for\ boarders|slamball\ credit\ benefit\ arena|slamball\ credit\ benefits\ arena|slamball\ credit\ benefit\ stadium|slamball\ credit\ benefits\ stadium|slamball\ credit\ benefit\ venue|slamball\ credit\ benefits\ venue|slamball\ credit\ benefit\ campus|slamball\ credit\ benefits\ campus|slamball\ credit\ benefit\ facility|slamball\ credit\ benefits\ facility|slamball\ credit\ benefit\ complex|slamball\ credit\ benefits\ complex|slamball\ credit\ benefit\ pavilion|slamball\ credit\ benefits\ pavilion|slamball\ credit\ benefit\ terrace|slamball\ credit\ benefits\ terrace|slamball\ credit\ benefit\ balcony|slamball\ credit\ benefits\ balcony|slamball\ credit\ benefit\ deck|slamball\ credit\ benefits\ deck|slamball\ credit\ benefit\ patio|slamball\ credit\ benefits\ patio|slamball\ credit\ benefit\ \$4500|slamball\ credit\ benefits\ \$4500|slamball\ credit\ benefit\ worth\ \$4500|slamball\ credit\ benefits\ worth\ \$4500|slamball\ credit\ benefit\ up\ to\ \$4500|slamball\ credit\ benefits\ up\ to\ \$4500|slamball\ credit\ benefit\ \$825|slamball\ credit\ benefits\ \$825|slamball\ credit\ benefit\ \$875|slamball\ credit\ benefits\ \$875|slamball\ credit\ benefit\ each\ quarter|slamball\ credit\ benefits\ each\ quarter|slamball\ credit\ benefit\ per\ quarter|slamball\ credit\ benefits\ per\ quarter|slamball\ credit\ benefit\ every\ semester|slamball\ credit\ benefits\ every\ semester|slamball\ credit\ benefit\ each\ semester|slamball\ credit\ benefits\ each\ semester|slamball\ credit\ benefit\ per\ semester|slamball\ credit\ benefits\ per\ semester|slamball\ credit\ benefit\ every\ trimester|slamball\ credit\ benefits\ every\ trimester|slamball\ credit\ benefit\^|slamball\ credit\ benefits\^|slamball\ credit\ benefit\#|slamball\ credit\ benefits\#|slamball\ credit\ benefit@|slamball\ credit\ benefits@|•slamball\ credit\ benefit|•slamball\ credit\ benefits|\*\ slamball\ credit\ benefit|\*\ slamball\ credit\ benefits|>\ slamball\ credit\ benefit|>\ slamball\ credit\ benefits|—\ slamball\ credit\ benefit|—\ slamball\ credit\ benefits|–\ slamball\ credit\ benefit|–\ slamball\ credit\ benefits|enjoy\ slamball\ credit\ benefit|enjoy\ slamball\ credit\ benefits|enjoy\ slamball\ credit\ benefit\ program|enjoy\ slamball\ credit\ benefits\ program|get\ slamball\ credit\ benefit|get\ slamball\ credit\ benefits|get\ slamball\ credit\ benefit\ program|get\ slamball\ credit\ benefits\ program|receive\ slamball\ credit\ benefit|receive\ slamball\ credit\ benefits|receive\ slamball\ credit\ benefit\ program|receive\ slamball\ credit\ benefits\ program|offering\ slamball\ credit\ benefit|offering\ slamball\ credit\ benefits|offering\ slamball\ credit\ benefit\ program|offering\ slamball\ credit\ benefits\ program|providing\ slamball\ credit\ benefit|providing\ slamball\ credit\ benefits|providing\ slamball\ credit\ benefit\ program|providing\ slamball\ credit\ benefits\ program|featuring\ slamball\ credit\ benefit|featuring\ slamball\ credit\ benefits|featuring\ slamball\ credit\ benefit\ program|featuring\ slamball\ credit\ benefits\ program|slamball\ credit\ benefit\ \&\ rewards|slamball\ credit\ benefits\ \&\ rewards|slamball\ credit\ benefit\ \+\ rewards|slamball\ credit\ benefits\ \+\ rewards|slamball\ credit\ benefit\ \&\ savings|slamball\ credit\ benefits\ \&\ savings|slamball\ credit\ benefit\ \+\ savings|slamball\ credit\ benefits\ \+\ savings|slamball\ credit\ benefit\ \&\ discounts|slamball\ credit\ benefits\ \&\ discounts|slamball\ credit\ benefit\ \+\ discounts|slamball\ credit\ benefits\ \+\ discounts|‹slamball\ credit\ benefit›|‹slamball\ credit\ benefits›|„slamball\ credit\ benefit“|„slamball\ credit\ benefits“|〈slamball\ credit\ benefit〉|〈slamball\ credit\ benefits〉|​slamball\ credit\ benefit|​slamball\ credit\ benefits|slamball\ credit\ benefit​|slamball\ credit\ benefits​|⁠slamball\ credit\ benefit|⁠slamball\ credit\ benefits|slamball\ credit\ benefit⁠|slamball\ credit\ benefits⁠|﻿slamball\ credit\ benefit|﻿slamball\ credit\ benefits|slamball\ credit\ benefit﻿|slamball\ credit\ benefits﻿|great\ slamball\ credit\ benefit|great\ slamball\ credit\ benefits|great\ slamball\ credit\ benefit\ program|discounted\ slamball\ credit\ benefit|discounted\ slamball\ credit\ benefits|discounted\ slamball\ credit\ benefit\ program|employer\-paid\ slamball\ credit\ benefit|employer\-paid\ slamball\ credit\ benefits|employer\-paid\ slamball\ credit\ benefit\ program|company\-paid\ slamball\ credit\ benefit|company\-paid\ slamball\ credit\ benefits|company\-paid\ slamball\ credit\ benefit\ program|exclusive\ slamball\ credit\ benefit|exclusive\ slamball\ credit\ benefits|exclusive\ slamball\ credit\ benefit\ program|premium\ slamball\ credit\ benefit|premium\ slamball\ credit\ benefits|premium\ slamball\ credit\ benefit\ program|slamball\ credit\ benefit\ after\ probation|slamball\ credit\ benefits\ after\ probation|slamball\ credit\ benefit\ for\ part\-time\ employees|slamball\ credit\ benefits\ for\ part\-time\ employees|slamball\ credit\ benefit\ for\ full\-time\ employees|slamball\ credit\ benefits\ for\ full\-time\ employees|slamball\ credit\ benefit\?\?|slamball\ credit\ benefits\?\?|slamball\ credit\ benefits!\?|slamball\ credit\ benefit\ for\ customers|slamball\ credit\ benefits\ for\ customers|slamball\ credit\ benefit\ for\ clients|slamball\ credit\ benefits\ for\ clients|slamball\ credit\ benefits\ for\ members|slamball\ credit\ benefit\ for\ subscribers|slamball\ credit\ benefits\ for\ subscribers|slamball\ credit\ benefit\ for\ patrons|slamball\ credit\ benefits\ for\ patrons|slamball\ credit\ benefit\ for\ shoppers|slamball\ credit\ benefits\ for\ shoppers|slamball\ credit\ benefit\ for\ buyers|slamball\ credit\ benefits\ for\ buyers|slamball\ credit\ benefit\ for\ users|slamball\ credit\ benefits\ for\ users|slamball\ credit\ benefit\ studio|slamball\ credit\ benefits\ studio|slamball\ credit\ benefit\ gymnasium|slamball\ credit\ benefits\ gymnasium|slamball\ credit\ benefit\ courtyard|slamball\ credit\ benefits\ courtyard|slamball\ credit\ benefit\ garden|slamball\ credit\ benefits\ garden|slamball\ credit\ benefit\ rooftop|slamball\ credit\ benefits\ rooftop|slamball\ credit\ benefit\ clubhouse|slamball\ credit\ benefits\ clubhouse|slamball\ credit\ benefit\ lodge|slamball\ credit\ benefits\ lodge|slamball\ credit\ benefit\ resort|slamball\ credit\ benefits\ resort|slamball\ credit\ benefit\ \$5000|slamball\ credit\ benefits\ \$5000|slamball\ credit\ benefit\ worth\ \$5000|slamball\ credit\ benefits\ worth\ \$5000|slamball\ credit\ benefit\ up\ to\ \$5000|slamball\ credit\ benefits\ up\ to\ \$5000|slamball\ credit\ benefit\ \$925|slamball\ credit\ benefits\ \$925|slamball\ credit\ benefit\ \$975|slamball\ credit\ benefits\ \$975|slamball\ credit\ benefit\ per\ annum|slamball\ credit\ benefits\ per\ annum|slamball\ credit\ benefit\ each\ trimester|slamball\ credit\ benefits\ each\ trimester|slamball\ credit\ benefit\ per\ trimester|slamball\ credit\ benefits\ per\ trimester|slamball\ credit\ benefit\ every\ academic\ year|slamball\ credit\ benefits\ every\ academic\ year|slamball\ credit\ benefit\ each\ academic\ year|slamball\ credit\ benefits\ each\ academic\ year|claim\ slamball\ credit\ benefit|claim\ slamball\ credit\ benefits|redeem\ slamball\ credit\ benefit|redeem\ slamball\ credit\ benefits|unlock\ slamball\ credit\ benefit|unlock\ slamball\ credit\ benefits|access\ slamball\ credit\ benefit|access\ slamball\ credit\ benefits|explore\ slamball\ credit\ benefit|explore\ slamball\ credit\ benefits|discover\ slamball\ credit\ benefit|discover\ slamball\ credit\ benefits|slamball\ credit\ benefit\ \&\ bonuses|slamball\ credit\ benefits\ \&\ bonuses|slamball\ credit\ benefit\ \+\ bonuses|slamball\ credit\ benefits\ \+\ bonuses|slamball\ credit\ benefit\ \&\ offers|slamball\ credit\ benefits\ \&\ offers|slamball\ credit\ benefit\ \+\ offers|slamball\ credit\ benefits\ \+\ offers|slamball\ credit\ benefit\ \&\ deals|slamball\ credit\ benefits\ \&\ deals|slamball\ credit\ benefit\ \+\ deals|slamball\ credit\ benefits\ \+\ deals|《slamball\ credit\ benefit》|《slamball\ credit\ benefits》|「slamball\ credit\ benefit」|「slamball\ credit\ benefits」|【slamball\ credit\ benefit】|【slamball\ credit\ benefits】|slamball\ credit\ benefit%|slamball\ credit\ benefits%|amazing\ slamball\ credit\ benefit|amazing\ slamball\ credit\ benefits|amazing\ slamball\ credit\ benefit\ program|wonderful\ slamball\ credit\ benefit|wonderful\ slamball\ credit\ benefits|wonderful\ slamball\ credit\ benefit\ program|outstanding\ slamball\ credit\ benefit|outstanding\ slamball\ credit\ benefits|outstanding\ slamball\ credit\ benefit\ program|exceptional\ slamball\ credit\ benefit|exceptional\ slamball\ credit\ benefits|exceptional\ slamball\ credit\ benefit\ program|special\ slamball\ credit\ benefit|special\ slamball\ credit\ benefits|special\ slamball\ credit\ benefit\ program|unique\ slamball\ credit\ benefit|unique\ slamball\ credit\ benefits|unique\ slamball\ credit\ benefit\ program|\$200\ slamball\ credit\ benefit|\$200\ slamball\ credit\ benefits|\$500\ slamball\ credit\ benefit|\$500\ slamball\ credit\ benefits|slamball\ credit\ benefit\ up\ to\ \$500|slamball\ credit\ benefits\ up\ to\ \$500|slamball\ credit\ benefit\ on\ fridays|slamball\ credit\ benefits\ on\ fridays|slamball\ credit\ benefit\ on\ weekends|slamball\ credit\ benefits\ on\ weekends|slamball\ credit\ benefit\ every\ friday|slamball\ credit\ benefit\ each\ friday|slamball\ credit\ benefit\ for\ athletes|slamball\ credit\ benefits\ for\ athletes|slamball\ credit\ benefit\ for\ players|slamball\ credit\ benefits\ for\ players|slamball\ credit\ benefit\ for\ coaches|slamball\ credit\ benefits\ for\ coaches|slamball\ credit\ benefit\ for\ referees|slamball\ credit\ benefits\ for\ referees|slamball\ credit\ benefit\ for\ spectators|slamball\ credit\ benefits\ for\ spectators|slamball\ credit\ benefit\ for\ fans|slamball\ credit\ benefits\ for\ fans|slamball\ credit\ benefit\ for\ supporters|slamball\ credit\ benefits\ for\ supporters|slamball\ credit\ benefit\ field|slamball\ credit\ benefits\ field|slamball\ credit\ benefit\ court|slamball\ credit\ benefits\ court|slamball\ credit\ benefit\ pitch|slamball\ credit\ benefits\ pitch|slamball\ credit\ benefit\ rink|slamball\ credit\ benefits\ rink|slamball\ credit\ benefit\ pool|slamball\ credit\ benefits\ pool|slamball\ credit\ benefit\ track|slamball\ credit\ benefits\ track|slamball\ credit\ benefit\ trail|slamball\ credit\ benefits\ trail|slamball\ credit\ benefit\ beach|slamball\ credit\ benefits\ beach|slamball\ credit\ benefit\ \$5500|slamball\ credit\ benefits\ \$5500|slamball\ credit\ benefit\ worth\ \$5500|slamball\ credit\ benefits\ worth\ \$5500|slamball\ credit\ benefit\ up\ to\ \$5500|slamball\ credit\ benefits\ up\ to\ \$5500|slamball\ credit\ benefit\ \$1025|slamball\ credit\ benefits\ \$1025|slamball\ credit\ benefit\ \$1075|slamball\ credit\ benefits\ \$1075|slamball\ credit\ benefit\ each\ season|slamball\ credit\ benefits\ each\ season|slamball\ credit\ benefit\ per\ season|slamball\ credit\ benefits\ per\ season|slamball\ credit\ benefit\ every\ term|slamball\ credit\ benefits\ every\ term|slamball\ credit\ benefit\ each\ term|slamball\ credit\ benefits\ each\ term|slamball\ credit\ benefit\ per\ term|slamball\ credit\ benefits\ per\ term|join\ slamball\ credit\ benefit|join\ slamball\ credit\ benefits|try\ slamball\ credit\ benefit|try\ slamball\ credit\ benefits|book\ slamball\ credit\ benefit|book\ slamball\ credit\ benefits|reserve\ slamball\ credit\ benefit|reserve\ slamball\ credit\ benefits|schedule\ slamball\ credit\ benefit|schedule\ slamball\ credit\ benefits|attend\ slamball\ credit\ benefit|attend\ slamball\ credit\ benefits|slamball\ credit\ benefit\ \&\ prizes|slamball\ credit\ benefits\ \&\ prizes|slamball\ credit\ benefit\ \+\ prizes|slamball\ credit\ benefits\ \+\ prizes|slamball\ credit\ benefit\ \&\ gifts|slamball\ credit\ benefits\ \&\ gifts|slamball\ credit\ benefit\ \+\ gifts|slamball\ credit\ benefits\ \+\ gifts|slamball\ credit\ benefit\ \&\ treats|slamball\ credit\ benefits\ \&\ treats|slamball\ credit\ benefit\ \+\ treats|slamball\ credit\ benefits\ \+\ treats|〔slamball\ credit\ benefit〕|〔slamball\ credit\ benefits〕|『slamball\ credit\ benefit』|『slamball\ credit\ benefits』|slamball\ credit\ benefit_|slamball\ credit\ benefits_|slamball\ credit\ benefit>|slamball\ credit\ benefits>|our\ weekly\ slamball\ credit\ benefit|our\ weekly\ slamball\ credit\ benefits|our\ monthly\ slamball\ credit\ benefit|our\ monthly\ slamball\ credit\ benefits|slamball\ credit\ benefits\ of\ \$75|weekly\ slamball\ credit\ benefits\ package|slamball\ credit\ benefit\ for\ casual\ staff|slamball\ credit\ benefits\ for\ casual\ staff|slamball\ credit\ benefit\ for\ agency\ staff|slamball\ credit\ benefits\ for\ agency\ staff|slamball\ credit\ benefit\ for\ associates|slamball\ credit\ benefits\ for\ associates|slamball\ credit\ benefit\ for\ consultants|slamball\ credit\ benefits\ for\ consultants|slamball\ credit\ benefit\ for\ bar\ staff|slamball\ credit\ benefits\ for\ bar\ staff|slamball\ credit\ benefit\ for\ leadership|slamball\ credit\ benefits\ for\ leadership|slamball\ credit\ benefit\ for\ supervisors|slamball\ credit\ benefits\ for\ supervisors|slamball\ credit\ benefit\ of\ 200\ dollars|slamball\ credit\ benefits\ of\ 200\ dollars|slamball\ credit\ benefit\ for\ employees\ only|slamball\ credit\ benefits\ for\ employees\ only|slamball\ credit\ benefit\ up\ to\ \$50|slamball\ credit\ benefits\ up\ to\ \$50|slamball\ credit\ benefit\ \$50|slamball\ credit\ benefits\ \$50|slamball\ credit\ benefit\ \-\ free|slamball\ credit\ benefits\ \-\ free|slamball\ credit\ benefit\ starting\ now|slamball\ credit\ benefits\ starting\ now|unlimited\ slamball\ credit\ benefit|unlimited\ slamball\ credit\ benefits|unlimited\ slamball\ credit\ benefit\ program|full\ slamball\ credit\ benefit|full\ slamball\ credit\ benefits|full\ slamball\ credit\ benefit\ program|comprehensive\ slamball\ credit\ benefit|comprehensive\ slamball\ credit\ benefits|comprehensive\ slamball\ credit\ benefit\ program|onsite\ slamball\ credit\ benefit|onsite\ slamball\ credit\ benefits|onsite\ slamball\ credit\ benefit\ program|on\-site\ slamball\ credit\ benefit|on\-site\ slamball\ credit\ benefits|on\-site\ slamball\ credit\ benefit\ program|slamball\ credit\ benefit\ programme|slamball\ credit\ benefits\ programme|slamball\ credit\ benefit\ programmes|slamball\ credit\ benefit\ \(annual\)|slamball\ credit\ benefits\ \(annual\)|slamball\ credit\ benefit\ covered|slamball\ credit\ benefits\ covered|slamball\ credit\ benefit\ upon\ joining|slamball\ credit\ benefits\ upon\ joining|slamball\ credit\ benefit\ on\ joining|slamball\ credit\ benefit\ when\ you\ join|slamball\ credit\ benefit\ program:|slamball\ credit\ benefit\ program\?|slamball\ credit\ benefits\ program:|\*\*slamball\ credit\ benefit\ program\*\*|\*slamball\ credit\ benefit\ program\*|slamball\ credit\ benefit\ deals|slamball\ credit\ benefit\ offers|slamball\ credit\ benefits\ deals|slamball\ credit\ benefits\ offers|slamball\ credit\ benefit\ included\?|slamball\ credit\ benefits\ included\?|slamball\ credit\ benefit\ guaranteed|slamball\ credit\ benefits\ guaranteed|slamball\ credit\ benefit\ on\ us|slamball\ credit\ benefits\ on\ us|slamball\ credit\ benefit\ too|slamball\ credit\ benefits\ too|slamball\ credit\ benefit\ in\ pay|slamball\ credit\ benefits\ in\ pay|slamball\ credit\ benefit\ \(level\ 2\)|slamball\ credit\ benefits\ \(level\ 2\)|slamball\ credit\ benefit\ level\ 2|slamball\ credit\ benefits\ level\ 2|slamball\ credit\ benefit\ \(level\ 3\)|slamball\ credit\ benefit\ level\ 3|slamball\ credit\ benefit\ \(optional\)|slamball\ credit\ benefits\ \(optional\)|slamball\ credit\ benefit\ \(voluntary\)|slamball\ credit\ benefits\ \(voluntary\)|slamball\ credit\ benefit\ \(elective\)|slamball\ credit\ benefits\ \(elective\)|slamball\ credit\ benefit\ \(extra\)|slamball\ credit\ benefits\ \(extra\)|slamball\ credit\ benefit\ \(bonus\)|slamball\ credit\ benefits\ \(bonus\)|slamball\ credit\ benefit\ \(additional\)|slamball\ credit\ benefits\ \(additional\)|slamball\ credit\ benefit\ \(available\)|slamball\ credit\ benefits\ \(available\)|slamball\ credit\ benefit\ \(offered\)|slamball\ credit\ benefits\ \(offered\)|slamball\ credit\ benefit\ \(provided\)|slamball\ credit\ benefits\ \(provided\)|slamball\ credit\ benefit\ \(complimentary\)|slamball\ credit\ benefits\ \(complimentary\)|slamball\ credit\ benefit\ \(free\ of\ charge\)|slamball\ credit\ benefits\ \(free\ of\ charge\)|slamball\ credit\ benefit\ \(at\ no\ cost\)|slamball\ credit\ benefits\ \(at\ no\ cost\)|slamball\ credit\ benefit\ \(where\ applicable\)|slamball\ credit\ benefits\ \(where\ applicable\)|slamball\ credit\ benefit\ \(subject\ to\ availability\)|slamball\ credit\ benefits\ \(subject\ to\ availability\)|slamball\ credit\ benefit\ \(terms\ apply\)|slamball\ credit\ benefits\ \(terms\ apply\)|slamball\ credit\ benefit\ optional|slamball\ credit\ benefits\ optional|optional\ slamball\ credit\ benefit|optional\ slamball\ credit\ benefits|slamball\ credit\ optional\ benefit|slamball\ credit\ optional\ benefits|slamball\ credit\ benefit\ as\ an\ extra|slamball\ credit\ benefits\ as\ an\ extra|slamball\ credit\ benefit\ as\ a\ bonus|slamball\ credit\ benefits\ as\ a\ bonus|slamball\ credit\ benefit\ where\ applicable|slamball\ credit\ benefits\ where\ applicable|slamball\ credit\ benefit\ subject\ to\ availability|slamball\ credit\ benefits\ subject\ to\ availability|slamball\ credit\ benefit\ terms\ apply|slamball\ credit\ benefits\ terms\ apply|slamball\ credit\ benefit\ at\ no\ extra\ cost|slamball\ credit\ benefits\ at\ no\ extra\ cost|slamball\ credit\ benefit\ free\ of\ charge|slamball\ credit\ benefits\ free\ of\ charge|slamball\ credit\ benefit\ at\ no\ charge|slamball\ credit\ benefits\ at\ no\ charge|slamball\ credit\ benefit\ as\ part\ of\ compensation|slamball\ credit\ benefits\ as\ part\ of\ compensation|slamball\ credit\ benefit\ available\ now|slamball\ credit\ benefits\ available\ now|slamball\ credit\ benefit\ to\ employees|slamball\ credit\ benefits\ to\ employees|slamball\ credit\ benefit\ offering|slamball\ credit\ benefits\ offering|slamball\ credit\ benefit\ as\ well|slamball\ credit\ benefits\ as\ well|slamball\ credit\ benefit\ daily|slamball\ credit\ benefits\ daily|slamball\ credit\ benefit\ at\ work|slamball\ credit\ benefits\ at\ work|slamball\ credit\ benefit\ on\ site|slamball\ credit\ benefits\ on\ site|slamball\ credit\ benefit\ program\ at\ work|slamball\ credit\ benefit\ program\ on\ site|slamball\ credit\ benefit—included|slamball\ credit\ benefits—included|slamball\ credit\ benefit\ \&\ program|slamball\ credit\ benefits\ \&\ program|slamball\ credit\ benefit\ \(no\ cost\)|slamball\ credit\ benefits\ \(no\ cost\)|slamball\ credit\ benefit\ for\ the\ season|slamball\ credit\ benefits\ for\ the\ season|slamball\ credit\ benefit\ annual|slamball\ credit\ benefits\ annual|eligible\ for\ slamball\ credit\ benefit|eligible\ for\ slamball\ credit\ benefits|slamball\ credit\ benefit\ eligible|slamball\ credit\ benefits\ eligible|free\ slamball\ credit\ benefit\ \(optional\)|free\ slamball\ credit\ benefits\ \(optional\)|slamball\ credit\ benefit\ \(perk\)|slamball\ credit\ benefits\ \(perk\)|slamball\ credit\ benefit\ \(yearly\)|slamball\ credit\ benefits\ \(yearly\)|slamball\ credit\ benefit\ \(seasonal\)|slamball\ credit\ benefits\ \(seasonal\)|slamball\ credit\ benefit\ \(unlimited\)|slamball\ credit\ benefits\ \(unlimited\)|slamball\ credit\ benefit\ \(for\ all\)|slamball\ credit\ benefits\ \(for\ all\)|slamball\ credit\ benefit\ \(season\)|slamball\ credit\ benefits\ \(season\)|slamball\ credit\ benefit\ for\ cousin|slamball\ credit\ benefits\ for\ cousin|slamball\ credit\ benefit\ for\ son|slamball\ credit\ benefits\ for\ son|slamball\ credit\ benefit\ for\ daughter|slamball\ credit\ benefits\ for\ daughter|slamball\ credit\ benefit\ for\ brother|slamball\ credit\ benefits\ for\ brother|slamball\ credit\ benefit\ for\ sister|slamball\ credit\ benefits\ for\ sister|slamball\ credit\ benefit\ for\ husband|slamball\ credit\ benefits\ for\ husband|slamball\ credit\ benefit\ for\ wife|slamball\ credit\ benefits\ for\ wife|slamball\ credit\ benefit\ for\ niece|slamball\ credit\ benefits\ for\ niece|slamball\ credit\ benefit\ for\ nephew|slamball\ credit\ benefits\ for\ nephew|slamball\ credit\ benefit\ for\ uncle|slamball\ credit\ benefits\ for\ uncle|slamball\ credit\ benefit\ for\ aunt|slamball\ credit\ benefits\ for\ aunt|slamball\ credit\ benefit\ for\ grandchild|slamball\ credit\ benefits\ for\ grandchild|slamball\ credit\ benefit\ for\ sibling|slamball\ credit\ benefits\ for\ sibling|slamball\ credit\ benefit\ for\ parent|slamball\ credit\ benefits\ for\ parent|slamball\ credit\ benefit\ for\ mother|slamball\ credit\ benefits\ for\ mother|slamball\ credit\ benefit\ for\ father|slamball\ credit\ benefits\ for\ father|slamball\ credit\ benefit\ for\ child|slamball\ credit\ benefits\ for\ child|slamball\ credit\ benefit\ for\ spouse|slamball\ credit\ benefits\ for\ spouse|slamball\ credit\ benefit\ for\ partner|slamball\ credit\ benefits\ for\ partner|slamball\ credit\ benefit\ for\ dependent|slamball\ credit\ benefits\ for\ dependent|slamball\ credit\ benefit\ for\ retiree|slamball\ credit\ benefits\ for\ retiree|slamball\ credit\ benefit\ for\ veteran|slamball\ credit\ benefits\ for\ veteran|slamball\ credit\ benefit\ for\ senior|slamball\ credit\ benefits\ for\ senior|slamball\ credit\ benefit\ for\ grandparent|slamball\ credit\ benefits\ for\ grandparent|slamball\ credit\ benefit\ for\ toddler|slamball\ credit\ benefits\ for\ toddler|slamball\ credit\ benefit\ for\ infant|slamball\ credit\ benefits\ for\ infant|slamball\ credit\ benefit\ for\ baby|slamball\ credit\ benefits\ for\ baby|slamball\ credit\ benefit\ for\ teen|slamball\ credit\ benefits\ for\ teen|slamball\ credit\ benefit\ for\ teenager|slamball\ credit\ benefits\ for\ teenager|slamball\ credit\ benefit\ for\ adult|slamball\ credit\ benefits\ for\ adult|slamball\ credit\ benefit\ for\ woman|slamball\ credit\ benefits\ for\ woman|slamball\ credit\ benefit\ for\ man|slamball\ credit\ benefits\ for\ man|slamball\ credit\ benefit\ for\ girl|slamball\ credit\ benefits\ for\ girl|slamball\ credit\ benefit\ for\ boy|slamball\ credit\ benefits\ for\ boy|slamball\ credit\ benefit\ for\ your\ family|slamball\ credit\ benefits\ for\ your\ family|slamball\ credit\ benefit\ for\ family|slamball\ credit\ benefits\ for\ family|slamball\ credit\ benefit\ for\ your\ friends|slamball\ credit\ benefits\ for\ your\ friends|slamball\ credit\ benefit\ program\ included|slamball\ credit\ benefits\ program\ included|slamball\ credit\ benefit\ package\ included|slamball\ credit\ benefits\ package\ included|slamball\ credit\ benefit\ plan\ included|slamball\ credit\ benefits\ plan\ included|slamball\ credit\ benefit\ for\ coworkers|slamball\ credit\ benefits\ for\ coworkers|slamball\ credit\ benefit\ for\ co\-workers|slamball\ credit\ benefits\ for\ co\-workers|slamball\ credit\ benefit\ for\ coworker|slamball\ credit\ benefits\ for\ coworker|slamball\ credit\ benefit\ tomorrow|slamball\ credit\ benefits\ tomorrow|slamball\ credit\ benefit\ forever|slamball\ credit\ benefits\ forever|slamball\ credit\ benefit\ plus|slamball\ credit\ benefits\ plus|slamball\ credit\ benefit\ tonight|slamball\ credit\ benefits\ tonight|slamball\ credit\ benefit\ always|slamball\ credit\ benefits\ always|slamball\ credit\ benefit\ gym|slamball\ credit\ benefits\ gym|slamball\ credit\ benefit\ \(gym\)|slamball\ credit\ benefits\ \(gym\)|slamball\ credit\ benefit\ for\ friend|slamball\ credit\ benefits\ for\ friend|slamball\ credit\ benefit\ for\ friends|slamball\ credit\ benefits\ for\ friends|slamball\ credit\ benefit\ for\ grandma|slamball\ credit\ benefits\ for\ grandma|slamball\ credit\ benefit\ for\ grandpa|slamball\ credit\ benefits\ for\ grandpa|slamball\ credit\ benefit\ for\ roommate|slamball\ credit\ benefits\ for\ roommate|slamball\ credit\ benefit\ for\ boyfriend|slamball\ credit\ benefits\ for\ boyfriend|slamball\ credit\ benefit\ for\ girlfriend|slamball\ credit\ benefits\ for\ girlfriend|slamball\ credit\ benefit\ of\ \$650|slamball\ credit\ benefits\ of\ \$650|slamball\ credit\ benefit\ worth\ \$650|slamball\ credit\ benefits\ worth\ \$650|slamball\ credit\ benefit\ up\ to\ \$650|slamball\ credit\ benefits\ up\ to\ \$650|slamball\ credit\ benefit\ \$650|slamball\ credit\ benefits\ \$650|slamball\ credit\ benefit\ of\ \$750|slamball\ credit\ benefits\ of\ \$750|slamball\ credit\ benefit\ worth\ \$750|slamball\ credit\ benefits\ worth\ \$750|slamball\ credit\ benefit\ up\ to\ \$750|slamball\ credit\ benefits\ up\ to\ \$750|slamball\ credit\ benefit\ \$750|slamball\ credit\ benefits\ \$750|slamball\ credit\ benefit\ of\ \$850|slamball\ credit\ benefits\ of\ \$850|slamball\ credit\ benefit\ worth\ \$850|slamball\ credit\ benefits\ worth\ \$850|slamball\ credit\ benefit\ up\ to\ \$850|slamball\ credit\ benefits\ up\ to\ \$850|slamball\ credit\ benefit\ \$850|slamball\ credit\ benefits\ \$850|slamball\ credit\ benefit\ \(pool\)|slamball\ credit\ benefits\ \(pool\)|slamball\ credit\ benefit\ \(court\)|slamball\ credit\ benefits\ \(court\)|slamball\ credit\ benefit\ \(field\)|slamball\ credit\ benefits\ \(field\)|slamball\ credit\ benefit\ \(track\)|slamball\ credit\ benefits\ \(track\)|slamball\ credit\ benefit\ \(rink\)|slamball\ credit\ benefits\ \(rink\)|slamball\ credit\ benefit\ \(studio\)|slamball\ credit\ benefits\ \(studio\)|slamball\ credit\ benefit"|slamball\ credit\ benefits"|slamball\ credit\ benefit'|slamball\ credit\ benefits'|slamball\ credit\ benefit\]|slamball\ credit\ benefits\]|slamball\ credit\ benefit\}|slamball\ credit\ benefits\}|slamball\ credit\ benefit”|slamball\ credit\ benefits”|slamball\ credit\ benefit’|slamball\ credit\ benefits’|slamball\ credit\ benefit»|slamball\ credit\ benefits»|employer\ slamball\ credit\ benefit|employer\ slamball\ credit\ benefits|slamball\ credit\ benefit\ paid|slamball\ credit\ benefits\ paid|slamball\ credit\ benefit\ quarterly|slamball\ credit\ benefits\ quarterly|slamball\ credit\ benefit\ 2x\ a\ month|slamball\ credit\ benefits\ 2x\ a\ month|slamball\ credit\ benefit\ 2x\ per\ month|slamball\ credit\ benefits\ 2x\ per\ month|slamball\ credit\ benefit\ 2x\ monthly|slamball\ credit\ benefits\ 2x\ monthly|\-\ slamball\ credit\ benefit|\-\ slamball\ credit\ benefits|•\ slamball\ credit\ benefit|•\ slamball\ credit\ benefits|·\ slamball\ credit\ benefit|·\ slamball\ credit\ benefits|slamball\ credit\ benefit\ —|slamball\ credit\ benefits\ —|slamball\ credit\ benefit\ •|slamball\ credit\ benefits\ •|slamball\ credit\ benefit\ \(sauna\)|slamball\ credit\ benefits\ \(sauna\)|slamball\ credit\ benefit\ \(spa\)|slamball\ credit\ benefits\ \(spa\)|slamball\ credit\ benefit\ sauna|slamball\ credit\ benefits\ sauna|slamball\ credit\ benefit\ spa|slamball\ credit\ benefits\ spa|slamball\ credit\ benefit\ for\ pets|slamball\ credit\ benefits\ for\ pets|slamball\ credit\ benefit\ for\ pet|slamball\ credit\ benefits\ for\ pet|slamball\ credit\ benefit\ plus\ perks|slamball\ credit\ benefits\ plus\ perks|slamball\ credit\ benefit\ plus\ benefits|slamball\ credit\ benefits\ plus\ benefits|slamball\ credit\ benefit\ plus\ extras|slamball\ credit\ benefits\ plus\ extras|slamball\ credit\ benefit\ plus\ rewards|slamball\ credit\ benefits\ plus\ rewards|slamball\ credit\ benefit\ plus\ bonuses|slamball\ credit\ benefits\ plus\ bonuses|slamball\ credit\ benefit\ of\ \$450|slamball\ credit\ benefits\ of\ \$450|slamball\ credit\ benefit\ worth\ \$450|slamball\ credit\ benefits\ worth\ \$450|slamball\ credit\ benefit\ up\ to\ \$450|slamball\ credit\ benefits\ up\ to\ \$450|slamball\ credit\ benefit\ \$450|slamball\ credit\ benefits\ \$450|slamball\ credit\ benefit\ of\ \$550|slamball\ credit\ benefits\ of\ \$550|slamball\ credit\ benefit\ worth\ \$550|slamball\ credit\ benefits\ worth\ \$550|slamball\ credit\ benefit\ up\ to\ \$550|slamball\ credit\ benefits\ up\ to\ \$550|slamball\ credit\ benefit\ \$550|slamball\ credit\ benefits\ \$550|slamball\ credit\ benefit\ of\ \$350|slamball\ credit\ benefits\ of\ \$350|slamball\ credit\ benefit\ worth\ \$350|slamball\ credit\ benefits\ worth\ \$350|slamball\ credit\ benefit\ up\ to\ \$350|slamball\ credit\ benefits\ up\ to\ \$350|slamball\ credit\ benefit\ \$350|slamball\ credit\ benefits\ \$350|\$350\ slamball\ credit\ benefit|\$350\ slamball\ credit\ benefits|up\ to\ \$350\ slamball\ credit\ benefit|up\ to\ \$350\ slamball\ credit\ benefits|slamball\ credit\ benefit\ of\ \$1050|slamball\ credit\ benefits\ of\ \$1050|slamball\ credit\ benefit\ worth\ \$1050|slamball\ credit\ benefits\ worth\ \$1050|slamball\ credit\ benefit\ up\ to\ \$1050|slamball\ credit\ benefits\ up\ to\ \$1050|slamball\ credit\ benefit\ \$1050|slamball\ credit\ benefits\ \$1050|\$1050\ slamball\ credit\ benefit|\$1050\ slamball\ credit\ benefits|up\ to\ \$1050\ slamball\ credit\ benefit|up\ to\ \$1050\ slamball\ credit\ benefits|slamball\ credit\ benefit\ for\ dogs|slamball\ credit\ benefits\ for\ dogs|slamball\ credit\ benefit\ for\ cats|slamball\ credit\ benefits\ for\ cats|slamball\ credit\ benefit\ for\ pet\ owners|slamball\ credit\ benefits\ for\ pet\ owners|slamball\ credit\ benefit\ \(dogs\)|slamball\ credit\ benefits\ \(dogs\)|slamball\ credit\ benefit\ \(cats\)|slamball\ credit\ benefits\ \(cats\)|slamball\ credit\ benefit\ 3x\ a\ month|slamball\ credit\ benefits\ 3x\ a\ month|slamball\ credit\ benefit\ 3x\ per\ month|slamball\ credit\ benefits\ 3x\ per\ month|slamball\ credit\ benefit\ 3x\ monthly|slamball\ credit\ benefits\ 3x\ monthly|slamball\ credit\ benefit\ twice\ per\ month|slamball\ credit\ benefits\ twice\ per\ month|slamball\ credit\ benefit\ once\ per\ month|slamball\ credit\ benefits\ once\ per\ month|slamball\ credit\ benefit\ for\ teams|slamball\ credit\ benefits\ for\ teams|slamball\ credit\ benefit\ for\ the\ teams|slamball\ credit\ benefits\ for\ the\ teams|slamball\ credit\ benefit\ payment|slamball\ credit\ benefits\ payment|slamball\ credit\ benefit\ payments|slamball\ credit\ benefits\ payments|slamball\ credit\ benefit\ contribution|slamball\ credit\ benefits\ contribution|slamball\ credit\ benefit\ contributions|slamball\ credit\ benefits\ contributions|slamball\ credit\ benefit\ program\ \$400|slamball\ credit\ benefits\ program\ \$400|slamball\ credit\ benefit\ package\ \$400|slamball\ credit\ benefits\ package\ \$400|slamball\ credit\ benefit\ plan\ \$400|slamball\ credit\ benefits\ plan\ \$400|slamball\ credit\ benefit\ program\ worth\ \$400|slamball\ credit\ benefits\ program\ worth\ \$400|slamball\ credit\ benefit\ package\ worth\ \$400|slamball\ credit\ benefits\ package\ worth\ \$400|free\ slamball\ credit\ benefit\ \$400|free\ slamball\ credit\ benefits\ \$400|slamball\ credit\ benefit\ for\ staff\?|slamball\ credit\ benefits\ for\ staff\?|slamball\ credit\ benefit\ for\ employees\?|slamball\ credit\ benefits\ for\ employees\?|slamball\ credit\ benefit\ for\ staff:|slamball\ credit\ benefits\ for\ staff:|slamball\ credit\ benefit\ for\ employees:|slamball\ credit\ benefits\ for\ employees:|slamball\ credit\ benefit\ for\ team\?|slamball\ credit\ benefits\ for\ team\?|slamball\ credit\ benefit\ for\ teams\?|slamball\ credit\ benefits\ for\ teams\?|slamball\ credit\ benefits\ for\ directors|slamball\ credit\ benefits\ on\ joining|the\ slamball\ credit\ benefits\ for\ employees|slamball\ credit\ benefits\ package\ provided|slamball\ credit\ benefits\ for\ gig\ workers|slamball\ credit\ benefits\ worth\ \$200|slamball\ credit\ benefits\ program\ on\ site|slamball\ credit\ benefit\ \$250|slamball\ credit\ benefit\ for\ ferrets|slamball\ credit\ benefits\ for\ ferrets|slamball\ credit\ benefit\ administration|slamball\ credit\ benefits\ administration|slamball\ credit\ benefit\ provided\ monthly|slamball\ credit\ benefits\ provided\ monthly|slamball\ credit\ benefits\ for\ nurses|slamball\ credit\ benefits\ for\ drivers|slamball\ credit\ benefit\ for\ all\ nurses|slamball\ credit\ benefits\ for\ all\ nurses|slamball\ credit\ benefit\ of\ \$12345|slamball\ credit\ benefits\ of\ \$12345|slamball\ credit\ benefit\ worth\ \$12345|slamball\ credit\ benefits\ worth\ \$12345|slamball\ credit\ benefit\ up\ to\ \$12345|slamball\ credit\ benefits\ up\ to\ \$12345|slamball\ credit\ benefit\ \$12345|slamball\ credit\ benefits\ \$12345|\$12345\ slamball\ credit\ benefit|\$12345\ slamball\ credit\ benefits|up\ to\ \$12345\ slamball\ credit\ benefit|up\ to\ \$12345\ slamball\ credit\ benefits|a\ slamball\-credit\-benefits|a\ slamball\-credit\-benefit\ program|a\ slamball\-credit\-benefits\ program|a\ slamball\-credit\-benefit\ plan|a\ slamball\-credit\-benefits\ plan|a\ slamball\-credit\-benefit\ package|a\ slamball\-credit\-benefits\ package|the\ slamball\-credit\-benefit\ program|the\ slamball\-credit\-benefits\ program|the\ slamball\-credit\-benefit\ plan|the\ slamball\-credit\-benefits\ plan|the\ slamball\-credit\-benefit\ package|the\ slamball\-credit\-benefits\ package|complimentary\ slamball\ credit\ benefit\ for\ volunteers|complimentary\ slamball\ credit\ benefits\ for\ volunteers|complimentary\ slamball\ credit\ benefit\ for\ dependents|complimentary\ slamball\ credit\ benefits\ for\ dependents|complimentary\ slamball\ credit\ benefit\ for\ staff|complimentary\ slamball\ credit\ benefits\ for\ staff|complimentary\ slamball\ credit\ benefit\ for\ employees|complimentary\ slamball\ credit\ benefits\ for\ employees|complimentary\ slamball\-credit\-benefit|complimentary\ slamball\-credit\-benefits|yearly\ slamball\ credit\ benefit\ for\ volunteers|yearly\ slamball\ credit\ benefits\ for\ volunteers|yearly\ slamball\ credit\ benefit\ for\ dependents|yearly\ slamball\ credit\ benefits\ for\ dependents|yearly\ slamball\ credit\ benefit\ for\ staff|yearly\ slamball\ credit\ benefits\ for\ staff|yearly\ slamball\ credit\ benefit\ for\ employees|yearly\ slamball\ credit\ benefits\ for\ employees|yearly\ slamball\-credit\-benefit|yearly\ slamball\-credit\-benefits|slamball\ credit\ benefit\ for\ all\ volunteers|slamball\ credit\ benefits\ for\ all\ volunteers|slamball\ credit\ benefit\ for\ all\ dependents|slamball\ credit\ benefits\ for\ all\ dependents|slamball\ credit\ benefit\ program\ for\ volunteers|slamball\ credit\ benefits\ program\ for\ volunteers|slamball\ credit\ benefit\ program\ for\ dependents|slamball\ credit\ benefits\ program\ for\ dependents|slamball\ credit\ benefit\ plan\ for\ volunteers|slamball\ credit\ benefits\ plan\ for\ volunteers|slamball\ credit\ benefit\ plan\ for\ dependents|slamball\ credit\ benefits\ plan\ for\ dependents|the\ slamball\ credit\-benefit|free\ slamball\-credit\-benefit|free\ slamball\-credit\-benefits|monthly\ slamball\-credit\-benefit|monthly\ slamball\-credit\-benefits|our\ slamball\-credit\-benefit|our\ slamball\-credit\-benefits|your\ slamball\-credit\-benefit|your\ slamball\-credit\-benefits|with\ slamball\-credit\-benefit|with\ slamball\-credit\-benefits|includes\ slamball\-credit\-benefit|includes\ slamball\-credit\-benefits|includes\ a\ slamball\-credit\-benefit|includes\ a\ slamball\-credit\-benefits|includes\ the\ slamball\-credit\-benefit|includes\ the\ slamball\-credit\-benefits|with\ a\ slamball\-credit\-benefit|with\ a\ slamball\-credit\-benefits|with\ the\ slamball\-credit\-benefit|with\ the\ slamball\-credit\-benefits|free\ slamball\ credit\-benefit|free\ slamball\ credit\-benefits|monthly\ slamball\ credit\-benefit|monthly\ slamball\ credit\-benefits|our\ slamball\ credit\-benefit|our\ slamball\ credit\-benefits|slamball\-credit\-benefit\ program|slamball\-credit\-benefits\ program|free\ slamball\-credit\-benefit\ program|monthly\ slamball\-credit\-benefit\ program|slamball\-credit\-benefit\ plan|slamball\-credit\-benefits\ plan|free\ slamball\-credit\-benefit\ plan|monthly\ slamball\-credit\-benefit\ plan|slamball\-credit\-benefit\ package|slamball\-credit\-benefits\ package|free\ slamball\-credit\-benefit\ package|monthly\ slamball\-credit\-benefit\ package|\(slamball\-credit\-benefit\)|\(slamball\-credit\-benefits\)|\(slamball\ credit\ benefits\)|\(slamball\-credit\ benefit\)|\(slamball\-credit\ benefits\)|slamball\-credit\-benefit\.\.\.|slamball\-credit\-benefits\.\.\.|excellent\ slamball\ credit\ benefit|excellent\ slamball\ credit\ benefits|excellent\ slamball\-credit\-benefit|excellent\ slamball\-credit\-benefits|generous\ slamball\-credit\-benefit|generous\ slamball\-credit\-benefits|a\ generous\ slamball\ credit\ benefit|a\ generous\ slamball\ credit\ benefits|a\ generous\ slamball\-credit\-benefit|a\ generous\ slamball\-credit\-benefits|the\ generous\ slamball\ credit\ benefit|the\ generous\ slamball\ credit\ benefits|the\ generous\ slamball\-credit\-benefit|the\ generous\ slamball\-credit\-benefits|great\ slamball\-credit\-benefit|great\ slamball\-credit\-benefits|fantastic\ slamball\ credit\ benefit|fantastic\ slamball\ credit\ benefits|fantastic\ slamball\-credit\-benefit|fantastic\ slamball\-credit\-benefits|amazing\ slamball\-credit\-benefit|amazing\ slamball\-credit\-benefits|superb\ slamball\ credit\ benefit|superb\ slamball\ credit\ benefits|superb\ slamball\-credit\-benefit|superb\ slamball\-credit\-benefits|outstanding\ slamball\-credit\-benefit|outstanding\ slamball\-credit\-benefits|incredible\ slamball\ credit\ benefit|incredible\ slamball\ credit\ benefits|incredible\ slamball\-credit\-benefit|incredible\ slamball\-credit\-benefits|slamball\ credit\ benefit\ provided\ to\ staff|slamball\ credit\ benefits\ provided\ to\ staff|slamball\ credit\ benefit\ provided\ to\ employees|slamball\ credit\ benefits\ provided\ to\ employees|slamball\ credit\ benefit\ provided\ to\ all\ staff|slamball\ credit\ benefits\ provided\ to\ all\ staff|slamball\ credit\ benefit\ provided\ to\ all\ employees|slamball\ credit\ benefits\ provided\ to\ all\ employees|slamball\ credit\ benefit\ on\ offer|slamball\ credit\ benefits\ on\ offer|slamball\ credit\ benefit\ after\ 30\ days|slamball\ credit\ benefits\ after\ 30\ days|slamball\ credit\ benefit\ after\ 60\ days|slamball\ credit\ benefits\ after\ 60\ days|slamball\ credit\ benefit\ after\ 90\ days|slamball\ credit\ benefits\ after\ 90\ days|slamball\ credit\ benefit\ after\ 3\ months|slamball\ credit\ benefits\ after\ 3\ months|slamball\ credit\ benefit\ after\ six\ months|slamball\ credit\ benefits\ after\ six\ months|slamball\ credit\ benefits\ worth\ \$500|slamball\ credit\ benefits\ worth\ \$100|slamball\ credit\ benefit\ valued\ at\ \$500|slamball\ credit\ benefits\ valued\ at\ \$500|slamball\ credit\ benefit\ worth\ 500|slamball\ credit\ benefits\ worth\ 500|slamball\ credit\ benefit\ worth\ 500\ dollars|slamball\ credit\ benefits\ worth\ 500\ dollars|a\ slamball\ credit\ benefit\ on\ offer|the\ slamball\ credit\ benefit\ on\ offer|slamball﻿credit﻿benefit|slamball﻿credit﻿benefits|slamball\ credit﻿benefit|slamball\ credit﻿benefits|slamball﻿credit\ benefit)[.!)]?$/.test(x));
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
