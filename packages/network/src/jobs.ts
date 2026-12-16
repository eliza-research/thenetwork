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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:unihockey\ voucher\ benefit|unihockey\ voucher\ benefit\ program|unihockey\ voucher\ provided\ benefit|unihockey\ voucher\ allowance\ benefit|unihockey\ voucher\ stipend\ benefit|unihockey\ voucher\ coverage\ benefit|unihockey\ voucher\ perk\ benefit\ program|unihockey\ voucher\ access\ benefit\ program|unihockey\ voucher\ benefit\ provided|employee\ unihockey\ voucher\ benefit|unihockey\ voucher\ benefits|unihockey\ voucher\ benefit\ included|unihockey\ voucher\ benefit\ package|includes\ unihockey\ voucher\ benefit|free\ unihockey\ voucher\ benefit|unihockey\ voucher\ benefit\-program|unihockey\-voucher\ benefit\-program|unihockey\ voucher\ benefit\ plan|unihockey\ voucher\ benefit\ offered|unihockey\ voucher\ benefits\ program|unihockey\ voucher\-benefit|unihockey\-voucher\ benefit|unihockey\-voucher\-benefit|unihockey\ voucher\-benefit\ program|unihockey\ voucher\ benefits\ package|employee\ unihockey\ voucher\ benefits|unihockey\ voucher\ benefits\ included|unihockey\-voucher\ benefits|unihockey\ voucher\ benefits\ plan|unihockey\ voucher\ benefits\ offered|includes\ unihockey\ voucher\ benefits|free\ unihockey\ voucher\ benefits|a\ unihockey\ voucher\ benefit|the\ unihockey\ voucher\ benefit|\(unihockey\ voucher\ benefit\)|unihockey\ voucher\ benefit\?|unihockey\ voucher\ benefit:|unihockey–voucher\ benefit|a\ unihockey\ voucher\ benefits|the\ unihockey\ voucher\ benefits|free\ unihockey\ voucher\ benefits\ program|free\ unihockey\ voucher\ benefit\ program|unihockey\ voucher\ benefit\ available|unihockey\ voucher\ benefits\ available|our\ unihockey\ voucher\ benefit|with\ unihockey\ voucher\ benefit|unihockey\ voucher–benefit|unihockey\ voucher\ benefit\ for\ employees|unihockey\ voucher\ benefits\ for\ employees|unihockey\ voucher\ benefit\ for\ staff|unihockey\ voucher\ benefits\ for\ staff|unihockey\ voucher\ benefit\ for\ all\ staff|unihockey\ voucher\ benefits\ for\ all\ staff|unihockey—voucher\ benefit|unihockey\ voucher—benefit|unihockey—voucher\ benefits|unihockey\ voucher—benefits|unihockey–voucher\ benefits|unihockey\ voucher–benefits|unihockey\ voucher\-benefits|unihockey\-voucher\-benefits|unihockey\ voucher\-benefits\ program|unihockey\-voucher\ benefits\ program|unihockey\ voucher\ benefit\ for\ all\ employees|unihockey\ voucher\ benefits\ for\ all\ employees|unihockey\-voucher\ benefit\ program|unihockey\-voucher\ benefit\ plan|unihockey\-voucher\ benefits\ plan|unihockey\ voucher\ benefit\ programs|unihockey\ voucher\ benefits\ programs|unihockey\ voucher\ benefits\-program|unihockey–voucher\ benefit\ program|unihockey—voucher\ benefit\ program|a\ unihockey\ voucher\ benefit\ program|the\ unihockey\ voucher\ benefit\ program|a\ unihockey\ voucher\ benefits\ program|unihockey–voucher–benefit|unihockey–voucher–benefits|unihockey—voucher—benefit|unihockey\ voucher\ benefit\ for\ team|unihockey\ voucher\ benefits\ for\ team|unihockey\ voucher\ benefit\ for\ the\ team|unihockey\ voucher\ benefits\ for\ the\ team|including\ unihockey\ voucher\ benefit|including\ unihockey\ voucher\ benefits|includes\ a\ unihockey\ voucher\ benefit|includes\ the\ unihockey\ voucher\ benefit|including\ a\ unihockey\ voucher\ benefit|including\ the\ unihockey\ voucher\ benefit|your\ unihockey\ voucher\ benefit|unihockey\ voucher\ benefit\ packages|unihockey\ voucher\ benefit\ plans|unihockey\ voucher\ benefits\ packages|unihockey\ voucher\ benefits\ plans|unihockey\ voucher\ benefit\ for\ everyone|unihockey\ voucher\ benefits\ for\ everyone|unihockey\ voucher\ benefit\ for\ members|unihockey\ voucher\ benefit\ for\ workers|unihockey—voucher—benefits|unihockey\ voucher\ benefit\ for\ colleagues|unihockey\ voucher\ benefit\ for\ teammates|unihockey\ voucher\ benefits\ for\ teammates|unihockey\ voucher\ benefits\ for\ workers|unihockey\ voucher\ benefit\ for\ personnel|unihockey\ voucher\ benefits\ for\ personnel|unihockey\ voucher\ benefit\ program\ for\ employees|unihockey\ voucher\ benefits\ program\ for\ employees|unihockey\ voucher\ benefit\ plan\ for\ staff|unihockey\ voucher\ benefits\ plan\ for\ staff|unihockey\ voucher\ benefit\ program\ for\ staff|unihockey\ voucher\ benefit\ plan\ for\ employees|unihockey\ voucher\ benefits\ program\ for\ staff|unihockey\ voucher\ benefits\ plan\ for\ employees|unihockey\ voucher\ benefit\ for\ our\ staff|unihockey\ voucher\ benefits\ for\ our\ staff|unihockey\ voucher\ benefit\ for\ our\ team|unihockey\ voucher\ benefits\ for\ our\ team|unihockey\ voucher\ benefit\ for\ our\ employees|employee\ unihockey\ voucher\ benefit\ program|employee\ unihockey\ voucher\ benefits\ program|employee\ unihockey\ voucher\ benefit\ plan|employees\ unihockey\ voucher\ benefit\ program|staff\ unihockey\ voucher\ benefit\ program|monthly\ unihockey\ voucher\ benefit|monthly\ unihockey\ voucher\ benefits|monthly\ unihockey\ voucher\ benefit\ program|monthly\ unihockey\ voucher\ benefits\ program|monthly\ unihockey\ voucher\ benefit\ plan|monthly\ unihockey\ voucher\ benefits\ plan|free\ unihockey\ voucher\ benefit\ plan|free\ unihockey\ voucher\ benefits\ plan|unihockey\ voucher\ benefit\ plan\ provided|unihockey\ voucher\ benefits\ plan\ provided|unihockey\ voucher\ benefit\ program\ provided|unihockey\ voucher\ benefit\ package\ provided|our\ unihockey\ voucher\ benefits|unihockey\-voucher\ benefit\ for\ staff|unihockey\-voucher\ benefits\ for\ staff|unihockey\-voucher\ benefit\ for\ employees|unihockey\-voucher\ benefit\ for\ team|unihockey\-voucher\ benefit\ for\ all\ employees|unihockey\-voucher\ benefit\ for\ all\ staff|unihockey\ voucher\ benefit\ for\ contractors|unihockey\ voucher\ benefits\ for\ contractors|unihockey\ voucher\ benefit\ scheme|unihockey\ voucher\ benefits\ scheme|a\ unihockey\-voucher\-benefit|a\ unihockey\-voucher\ benefit|a\ unihockey\ voucher\-benefit|the\ unihockey\-voucher\-benefit|the\ unihockey\-voucher\ benefits|the\ unihockey\ voucher\-benefits|the\ unihockey\-voucher\-benefits|unihockey\-voucher\ benefits\ programs|unihockey\-voucher\-benefits\ programs|unihockey\ voucher\-benefits\ programs|annual\ unihockey\ voucher\ benefit|annual\ unihockey\ voucher\ benefits|annual\ unihockey\ voucher\ benefit\ program|annual\ unihockey\ voucher\ benefit\ plan|unihockey\ voucher\ benefit\ for\ interns|unihockey\ voucher\ benefits\ for\ interns|unihockey\ voucher\ benefit\ program\ for\ interns|generous\ unihockey\ voucher\ benefit|generous\ unihockey\ voucher\ benefits|unihockey\ voucher\ benefit\ for\ you|unihockey\ voucher\ benefits\ for\ you|with\ a\ unihockey\ voucher\ benefit|with\ a\ unihockey\ voucher\ benefits|unihockey\ voucher\ benefit\ program\ for\ team|unihockey\ voucher\ benefits\ program\ for\ team|unihockey\ voucher\ benefit\ plan\ for\ team|unihockey\ voucher\ benefits\ plan\ for\ team|unihockey\ voucher\ benefit\ program\ for\ the\ team|unihockey\ voucher\ benefit\ plan\ for\ the\ team|unihockey\ voucher\ benefit\ program\ for\ our\ team|unihockey\ voucher\ benefit\ plan\ for\ our\ team|unihockey\ voucher\ benefit\ package\ for\ team|unihockey\ voucher\ benefits\ package\ for\ team|unihockey\ voucher\ benefit\ programs\ for\ team|unihockey\ voucher\ benefit\ plans\ for\ team|unihockey\ voucher\ benefit\ for\ new\ hires|unihockey\ voucher\ benefits\ for\ new\ hires|unihockey\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ unihockey\ voucher\ benefit|quarterly\ unihockey\ voucher\ benefits|quarterly\ unihockey\ voucher\ benefit\ program|quarterly\ unihockey\ voucher\ benefit\ plan|unihockey\ vouchers\ benefit|unihockey\ vouchers\ benefits|unihockey\ voucher\ benefit\ monthly|unihockey\ voucher\ benefits\ monthly|wellness\ unihockey\ voucher\ benefit|unihockey\ voucher\ benefit\.\.\.|unihockey\ voucher\ benefit\ program\ for\ all\ employees|unihockey\ voucher\ benefit\ plan\ for\ all\ staff|unihockey\ voucher\ benefit\ package\ for\ employees|unihockey\ voucher\ benefit\ program\ for\ contractors|unihockey\ voucher\ benefit\ scheme\ for\ employees|unihockey\ voucher\ benefit\ for\ all\ team\ members|unihockey\ voucher\ benefit\ available\ for\ employees|unihockey\ voucher\ benefit\ included\ for\ staff|unihockey\ voucher\ benefit\ stipend|unihockey\ voucher\ benefit\ of\ \$100|unihockey\ voucher\ benefits\ program\ for\ all\ employees|unihockey\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ unihockey\ voucher\ benefit|free\ monthly\ unihockey\ voucher\ benefits|monthly\ free\ unihockey\ voucher\ benefit|free\ weekly\ unihockey\ voucher\ benefit|free\ annual\ unihockey\ voucher\ benefit|free\ quarterly\ unihockey\ voucher\ benefit|weekly\ unihockey\ voucher\ benefit|weekly\ unihockey\ voucher\ benefits|daily\ unihockey\ voucher\ benefit|daily\ unihockey\ voucher\ benefits|generous\ unihockey\ voucher\ benefit\ program|generous\ unihockey\ voucher\ benefits\ program|generous\ unihockey\ voucher\ benefit\ plan|generous\ unihockey\ voucher\ benefit\ package|monthly\ unihockey\ voucher\ benefit\ package|monthly\ unihockey\ voucher\ benefits\ package|annual\ unihockey\ voucher\ benefit\ package|quarterly\ unihockey\ voucher\ benefit\ package|weekly\ unihockey\ voucher\ benefit\ package|monthly\ unihockey\ voucher\ stipend\ benefit|unihockey\ voucher\ benefit\ entitlement|unihockey\ voucher\ benefits\ entitlement|unihockey\ voucher\ benefit\ offer|unihockey\ voucher\ benefits\ offer|unihockey\ voucher\ benefit\ perk|unihockey\ voucher\ benefits\ perk|unihockey\ voucher\ benefit\ available\ for\ staff|unihockey\ voucher\ benefit\ \(included\)|unihockey\ voucher\ benefits\ \(included\)|free\ unihockey\ voucher\ benefit\ for\ staff|free\ unihockey\ voucher\ benefits\ for\ staff|free\ unihockey\ voucher\ benefit\ for\ employees|free\ unihockey\ voucher\ benefits\ for\ employees|free\ unihockey\ voucher\ benefit\ for\ team|free\ unihockey\ voucher\ benefit\ for\ all\ staff|free\ unihockey\ voucher\ benefit\ for\ our\ staff|free\ unihockey\ voucher\ benefit\ for\ our\ team|our\ unihockey\ voucher\ benefit\ program|our\ unihockey\ voucher\ benefits\ program|our\ unihockey\ voucher\ benefit\ plan|our\ unihockey\ voucher\ benefits\ plan|our\ unihockey\ voucher\ benefit\ package|our\ unihockey\ voucher\ benefits\ package|your\ unihockey\ voucher\ benefit\ program|your\ unihockey\ voucher\ benefit\ plan|unihockey\ voucher\ benefit\ for\ remote\ staff|unihockey\ voucher\ benefits\ for\ remote\ staff|unihockey\ voucher\ benefit\ for\ remote\ employees|unihockey\ voucher\ benefits\ for\ remote\ employees|unihockey\ voucher\ benefit\ for\ remote\ team|unihockey\ voucher\ benefit\ for\ remote\ workers|unihockey\ voucher\ benefit\ for\ remote\ team\ members|remote\ unihockey\ voucher\ benefit|remote\ unihockey\ voucher\ benefits|remote\ unihockey\ voucher\ benefit\ program|unihockey\ voucher\ benefit\ for\ hybrid\ staff|unihockey\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ unihockey\ voucher\ benefit|unihockey\ voucher\ benefit\ for\ on\-site\ staff|staff\ unihockey\ voucher\ benefit|staff\ unihockey\ voucher\ benefits|unihockey\ voucher\ benefit\ schemes|unihockey\ voucher\ benefits\ schemes|unihockey\ voucher\ benefit\ of\ \$50|unihockey\ voucher\ benefits\ of\ \$50|unihockey\ voucher\ benefit\ of\ \$25|unihockey\ voucher\ benefit\ of\ \$200|monthly\ free\ unihockey\ voucher\ benefits|free\ monthly\ unihockey\ voucher\ benefit\ program|with\ unihockey\ voucher\ benefits|with\ the\ unihockey\ voucher\ benefit|with\ the\ unihockey\ voucher\ benefits|our\ unihockey\ voucher\ benefit\ for\ staff|our\ unihockey\ voucher\ benefits\ for\ staff|our\ unihockey\ voucher\ benefit\ for\ employees|our\ unihockey\ voucher\ benefit\ for\ team|your\ unihockey\ voucher\ benefit\ for\ staff|unihockey\ voucher\ benefits\ provided|unihockey\ voucher\ benefit\ provided\ for\ staff|weekly\ unihockey\ voucher\ benefit\ program|weekly\ unihockey\ voucher\ benefits\ program|weekly\ unihockey\ voucher\ benefit\ plan|daily\ unihockey\ voucher\ benefit\ program|unihockey\ voucher\ benefit\ for\ part\-timers|unihockey\ voucher\ benefits\ for\ part\-timers|unihockey\ voucher\ benefit\ for\ part\-time\ staff|unihockey\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ unihockey\ voucher\ benefit|complimentary\ unihockey\ voucher\ benefits|unihockey\ voucher\ benefit\ for\ vendors|unihockey\ voucher\ benefits\ for\ vendors|unihockey\ voucher\ benefit\ onsite|unihockey\ voucher\ benefits\ onsite|unihockey\ voucher\ benefit\ on\-site|unihockey\ voucher\ benefit\ for\ seasonal\ staff|unihockey\ voucher\ benefits\ for\ seasonal\ staff|unihockey\ voucher\ benefit\ for\ temporary\ staff|unihockey\ voucher\ benefits\ for\ temporary\ staff|unihockey\ voucher\ benefit\ for\ contract\ staff|unihockey\ voucher\ benefits\ for\ contract\ staff|unihockey\ voucher\ benefits\ for\ on\-site\ staff|unihockey\ voucher\ benefits\ for\ on\-site\ employees|unihockey\ voucher\ benefits\ for\ hybrid\ staff|unihockey\ voucher\ benefits\ for\ hybrid\ employees|unihockey\ voucher\ benefit\ for\ hybrid\ team|unihockey\ voucher\ benefits\ for\ hybrid\ team|unihockey\ voucher\ benefits\ for\ remote\ workers|unihockey\ voucher\ benefit\ for\ on\-site\ team|unihockey\ voucher\ benefits\ for\ on\-site\ team|unihockey\ voucher\ benefit\ for\ on\-site\ workers|unihockey\ voucher\ benefits\ for\ on\-site\ workers|unihockey\ voucher\ benefit\ included\ for\ everyone|unihockey\ voucher\ benefits\ included\ for\ everyone|unihockey\ voucher\ benefit\ \(free\)|unihockey\ voucher\ benefits\ \(free\)|unihockey\ voucher\ benefit\ for\ seasonal\ employees|unihockey\ voucher\ benefit\ for\ temporary\ employees|seasonal\ unihockey\ voucher\ benefit|temporary\ unihockey\ voucher\ benefit|unihockey\ voucher\ benefit\ for\ seasonal\ workers|unihockey\ voucher\ benefits\ for\ seasonal\ workers|unihockey\ voucher\ benefit\ for\ contract\ workers|unihockey\ voucher\ benefits\ for\ contract\ workers|unihockey\ voucher\ benefit\ for\ hybrid\ workers|unihockey\ voucher\ benefits\ for\ hybrid\ workers|unihockey\ voucher\ benefit\ for\ all\ workers|unihockey\ voucher\ benefits\ for\ all\ workers|unihockey\ voucher\ benefit\ options|unihockey\ voucher\ benefits\ options|unihockey\ voucher\ benefit\ option|unihockey\ voucher\ benefit\ for\ volunteers|unihockey\ voucher\ benefits\ for\ volunteers|unihockey\ voucher\ benefits\?|unihockey\ voucher\ benefits:|unihockey\ voucher\ benefits\.|unihockey\ voucher\ benefits!|unihockey\ voucher\ benefits\)|unihockey\ voucher\ benefit\ included\ for\ all|employees\ unihockey\ voucher\ benefit|employees\ unihockey\ voucher\ benefits|a\ unihockey\ voucher\ benefit\ for\ employees|a\ unihockey\ voucher\ benefit\ for\ staff|the\ unihockey\ voucher\ benefit\ for\ employees|the\ unihockey\ voucher\ benefit\ for\ staff|unihockey\ voucher\ benefit\ for\ the\ whole\ team|unihockey\ voucher\ benefits\ for\ the\ whole\ team|unihockey\ voucher\ benefit\ for\ everybody|unihockey\ voucher\ benefits\ for\ everybody|paid\ unihockey\ voucher\ benefit|paid\ unihockey\ voucher\ benefits|unihockey\ voucher\ benefit\ reimbursement|unihockey\ voucher\ benefits\ reimbursement|unihockey\ voucher\ benefit\ for\ new\ staff|unihockey\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ unihockey\ voucher\ benefit|includes\ generous\ unihockey\ voucher\ benefit|unihockey\ voucher\ benefit\ for\ new\ employees|unihockey\ voucher\ benefits\ for\ new\ employees|unihockey\ voucher\ benefit\ for\ all|unihockey\ voucher\ benefits\ for\ all|unihockey\ voucher\ benefit\ for\ the\ staff|unihockey\ voucher\ benefits\ for\ the\ staff|unihockey\ voucher\ benefit\ for\ the\ employees|unihockey\ voucher\ benefits\ for\ the\ employees|unihockey\ voucher\ benefit\ for\ people|unihockey\ voucher\ benefits\ for\ people|unihockey\ voucher\ benefit\ for\ the\ office|unihockey\ voucher\ benefits\ for\ the\ office|offers\ unihockey\ voucher\ benefit|offers\ unihockey\ voucher\ benefits|unihockey\ voucher\ benefit\ at\ no\ cost|unihockey\ voucher\ benefits\ at\ no\ cost|unihockey\ voucher\ benefit\ annually|unihockey\ voucher\ benefits\ annually|unihockey\ voucher\ benefit\ yearly|unihockey\ voucher\ benefits\ yearly|unihockey\ voucher\ benefit\ for\ staff\ members|unihockey\ voucher\ benefits\ for\ staff\ members|unihockey\ voucher\ benefit\ of\ \$75|unihockey\ voucher\ benefit\ of\ \$150|unihockey\ voucher\ benefit\ of\ \$1000|yearly\ unihockey\ voucher\ benefit|yearly\ unihockey\ voucher\ benefits|we\ offer\ a\ unihockey\ voucher\ benefit|we\ offer\ unihockey\ voucher\ benefit|unihockey\ voucher\ benefit\ applies|unihockey\ voucher\ benefits\ apply|unihockey\ voucher\ benefit\ eligibility|unihockey\ voucher\ benefits\ eligibility|unihockey\ voucher\ benefit\ for\ freelancers|unihockey\ voucher\ benefits\ for\ freelancers|unihockey\ voucher\ benefit\ for\ gig\ workers|unihockey\ voucher\ benefit\ for\ shift\ workers|unihockey\ voucher\ benefit\ for\ night\ staff|unihockey\ voucher\ benefit\ for\ weekend\ staff|unihockey\ voucher\ benefit\ for\ hourly\ staff|unihockey\ voucher\ benefit\ for\ managers|unihockey\ voucher\ benefit\ for\ directors|unihockey\ voucher\ benefit\ for\ drivers|unihockey\ voucher\ benefit\ for\ nurses|unihockey\ voucher\ benefit\ for\ trainees|unihockey\ voucher\ benefit\ for\ part\-time\ workers|unihockey\ voucher\ benefits\ for\ part\-time\ workers|unihockey\ voucher\ benefit\ for\ full\-time\ workers|unihockey\ voucher\ benefits\ for\ full\-time\ workers|unihockey\ voucher\ benefit\ for\ our\ contractors|unihockey\ voucher\ benefits\ for\ our\ contractors|unihockey\ voucher\ benefit\ of\ \$250|unihockey\ voucher\ benefit\ of\ \$300|unihockey\ voucher\ benefit\ worth\ \$100|unihockey\ voucher\ benefit\ worth\ \$500|unihockey\ voucher\ benefit\ up\ to\ \$100|unihockey\ voucher\ benefits\ up\ to\ \$100|unihockey\ voucher\ benefit\ \(monthly\)|unihockey\ voucher\ benefits\ \(monthly\)|unihockey\ voucher\ benefit\ \(remote\)|unihockey\ voucher\ benefit\ \(for\ employees\)|unihockey\ voucher\ benefit\ subsidy|unihockey\ voucher\ benefit\ discount|unihockey\ voucher\ benefit\ voucher|subsidized\ unihockey\ voucher\ benefit|subsidized\ unihockey\ voucher\ benefits|company\ unihockey\ voucher\ benefit|company\ unihockey\ voucher\ benefits|unihockey\ voucher\ benefit\ –\ program|unihockey\ voucher\ benefit\ –\ included|unihockey\ voucher\ benefit!!|unihockey\ voucher\ benefits!!|unihockey\ voucher\ benefit!\?|unihockey\ voucher\ benefit\ for\ students|unihockey\ voucher\ benefits\ for\ students|unihockey\ voucher\ benefit\ for\ learners|unihockey\ voucher\ benefits\ for\ learners|unihockey\ voucher\ benefit\ for\ pupils|unihockey\ voucher\ benefit\ for\ teachers|unihockey\ voucher\ benefit\ for\ parents|unihockey\ voucher\ benefit\ for\ graduates|unihockey\ voucher\ benefit\ for\ alumni|unihockey\ voucher\ benefit\ for\ a\ student|student\ unihockey\ voucher\ benefit|student\ unihockey\ voucher\ benefits|unihockey\ voucher\ benefit\ credit|unihockey\ voucher\ benefits\ credit|unihockey\ voucher\ benefit\ credits|unihockey\ voucher\ benefit\ worth\ \$250|unihockey\ voucher\ benefits\ worth\ \$250|unihockey\ voucher\ benefit\ worth\ \$50|unihockey\ voucher\ benefit\ worth\ \$200|unihockey\ voucher\ benefit\ worth\ \$75|unihockey\ voucher\ benefit\ worth\ \$150|unihockey\ voucher\ benefit\ of\ \$500|unihockey\ voucher\ benefits\ of\ \$500|unihockey\ voucher\ benefit\ up\ to\ \$250|unihockey\ voucher\ benefits\ up\ to\ \$250|unihockey\ voucher\ benefit\ allowance|unihockey\ voucher\ benefits\ allowance|unihockey\ voucher\ benefit\ cashback|unihockey\ voucher\ benefit\ rebate|unihockey\ voucher\ benefit\ refund|unihockey\ voucher\ benefit\-programs|unihockey\ voucher\ benefits\-programs|unihockey\ voucher\ benefit\-plans|unihockey\ voucher\ benefit\-packages|unihockey\ voucher\ benefit–program|unihockey\ voucher\ benefit–programs|unihockey\ voucher\ benefit–plan|unihockey\ voucher\ benefit–plans|unihockey\ voucher\ benefit–package|unihockey\ voucher\ benefit–packages|unihockey\ voucher\ benefits–program|unihockey\ voucher\ benefits–programs|unihockey\ voucher\ benefit—program|unihockey\ voucher\ benefit—programs|unihockey\ voucher\ benefit—plan|unihockey\ voucher\ benefit—package|unihockey\ voucher\ benefit\ \(staff\)|unihockey\ voucher\ benefits\ \(staff\)|unihockey\ voucher\ benefit\ \(employees\)|unihockey\ voucher\ benefit\ \(team\)|unihockey\ voucher\ benefit\ \(all\ staff\)|unihockey\ voucher\ benefit\ \(everyone\)|unihockey\ voucher\ benefit\ \(for\ staff\)|no\ unihockey\ voucher\ benefit|no\ unihockey\ voucher\ benefits|unihockey\ voucher\ benefit\ policy|unihockey\ voucher\ benefits\ policy|unihockey\ voucher\ benefit\ policies|unihockey\ voucher\ benefits\ for\ colleagues|unihockey\ voucher\ benefits–plan|unihockey\ voucher\ benefits–plans|unihockey\ voucher\ benefits–package|unihockey\ voucher\ benefits–packages|unihockey\ voucher\ benefits—program|unihockey\ voucher\ benefits—programs|unihockey\ voucher\ benefits—plan|unihockey\ voucher\ benefits—plans|unihockey\ voucher\ benefits—package|unihockey\ voucher\ benefits—packages|unihockey\ voucher\ benefit—plans|unihockey\ voucher\ benefit—packages|unihockey\ voucher\ benefit\-perk|unihockey\ voucher\ benefit\-perks|unihockey\ voucher\ benefits\-perk|unihockey\ voucher\ benefit\-scheme|unihockey\ voucher\ benefit\-schemes|unihockey\ voucher\ benefit\-option|unihockey\ voucher\ benefit\-options|unihockey\ voucher\ benefit\-policy|unihockey\ voucher\ benefit\-policies|unihockey\ voucher\ benefit\-entitlement|unihockey\ voucher\ benefit\-reimbursement|unihockey\ voucher\ benefit\-stipend|unihockey\ voucher\ benefit\-allowance|a\ unihockey\ voucher\ benefit\ plan|a\ unihockey\ voucher\ benefit\ plans|a\ unihockey\ voucher\ benefit\ package|a\ unihockey\ voucher\ benefit\ packages|a\ unihockey\ voucher\ benefits\ plan|a\ unihockey\ voucher\ benefits\ package|a\ unihockey\ voucher\ benefit\ perk|a\ unihockey\ voucher\ benefit\ scheme|a\ unihockey\ voucher\ benefit\ policy|the\ unihockey\ voucher\ benefit\ plan|the\ unihockey\ voucher\ benefit\ package|the\ unihockey\ voucher\ benefits\ plan|the\ unihockey\ voucher\ benefits\ package|the\ unihockey\ voucher\ benefit\ perk|the\ unihockey\ voucher\ benefit\ scheme|unihockey\ voucher\ benefit\ today|unihockey\ voucher\ benefits\ today|unihockey\ voucher\ benefit\ now|unihockey\ voucher\ benefits\ now|unihockey\ voucher\ benefit\ plan\ today|unihockey\ voucher\ benefit\ program\ today|unihockey\ voucher\ benefit\ of\ \$400|unihockey\ voucher\ benefits\ of\ \$400|unihockey\ voucher\ benefit\ worth\ \$400|unihockey\ voucher\ benefits\ worth\ \$400|unihockey\ voucher\ benefit\ up\ to\ \$400|unihockey\ voucher\ benefits\ up\ to\ \$400|unihockey\ voucher\ benefit\ of\ \$600|unihockey\ voucher\ benefits\ of\ \$600|unihockey\ voucher\ benefit\ worth\ \$600|unihockey\ voucher\ benefits\ worth\ \$600|unihockey\ voucher\ benefit\ up\ to\ \$600|unihockey\ voucher\ benefits\ up\ to\ \$600|unihockey\ voucher\ benefit\ of\ \$800|unihockey\ voucher\ benefits\ of\ \$800|unihockey\ voucher\ benefit\ worth\ \$800|unihockey\ voucher\ benefits\ worth\ \$800|unihockey\ voucher\ benefit\ up\ to\ \$800|unihockey\ voucher\ benefits\ up\ to\ \$800|unihockey\ voucher\ benefit\ for\ dads|unihockey\ voucher\ benefits\ for\ dads|unihockey\ voucher\ benefit\ for\ fathers|unihockey\ voucher\ benefits\ for\ fathers|unihockey\ voucher\ benefits\ for\ parents|unihockey\ voucher\ benefit\ for\ crew|unihockey\ voucher\ benefits\ for\ crew|unihockey\ voucher\ benefit\ for\ aides|unihockey\ voucher\ benefits\ for\ aides|unihockey\ voucher\ benefit\ for\ temps|unihockey\ voucher\ benefits\ for\ temps|unihockey\ voucher\ benefit\ for\ helpers|unihockey\ voucher\ benefits\ for\ helpers|unihockey\ voucher\ benefit\ for\ apprentices|unihockey\ voucher\ benefits\ for\ apprentices|unihockey\ voucher\ benefit\ for\ applicants|unihockey\ voucher\ benefits\ for\ applicants|unihockey\ voucher\ benefit\ for\ candidates|unihockey\ voucher\ benefits\ for\ candidates|unihockey\ voucher\ benefit\ for\ executives|unihockey\ voucher\ benefits\ for\ executives|unihockey\ voucher\ benefit\ bonus|unihockey\ voucher\ benefits\ bonus|unihockey\ voucher\ benefit\ grant|unihockey\ voucher\ benefits\ grant|unihockey\ voucher\ benefit\ points|unihockey\ voucher\ benefits\ points|unihockey\ voucher\ benefit\ reward|unihockey\ voucher\ benefits\ reward|unihockey\ voucher\ benefit\ coverage|unihockey\ voucher\ benefits\ coverage|unihockey\ voucher\ benefit\ fund|unihockey\ voucher\ benefits\ fund|unihockey\ voucher\ benefit\ support|unihockey\ voucher\ benefits\ support|additional\ unihockey\ voucher\ benefit|additional\ unihockey\ voucher\ benefits|extra\ unihockey\ voucher\ benefit|extra\ unihockey\ voucher\ benefits|unihockey\ voucher\ benefit\ \$400|unihockey\ voucher\ benefits\ \$400|unihockey\ voucher\ benefit\ \$600|unihockey\ voucher\ benefits\ \$600|unihockey\ voucher\ benefit\ \$800|unihockey\ voucher\ benefits\ \$800|unihockey\ voucher\ benefit\ \$900|unihockey\ voucher\ benefits\ \$900|unihockey\ voucher\ benefit\ of\ \$900|unihockey\ voucher\ benefits\ of\ \$900|unihockey\ voucher\ benefit\ worth\ \$900|unihockey\ voucher\ benefits\ worth\ \$900|unihockey\ voucher\ benefit\ up\ to\ \$900|unihockey\ voucher\ benefits\ up\ to\ \$900|unihockey\ voucher\ benefit\ for\ moms|unihockey\ voucher\ benefits\ for\ moms|unihockey\ voucher\ benefit\ for\ mothers|unihockey\ voucher\ benefits\ for\ mothers|unihockey\ voucher\ benefit\ for\ kids|unihockey\ voucher\ benefits\ for\ kids|unihockey\ voucher\ benefit\ for\ children|unihockey\ voucher\ benefits\ for\ children|unihockey\ voucher\ benefit\ for\ seniors|unihockey\ voucher\ benefits\ for\ seniors|unihockey\ voucher\ benefit\ for\ retirees|unihockey\ voucher\ benefits\ for\ retirees|unihockey\ voucher\ benefit\ for\ veterans|unihockey\ voucher\ benefits\ for\ veterans|unihockey\ voucher\ benefit\ for\ spouses|unihockey\ voucher\ benefits\ for\ spouses|unihockey\ voucher\ benefit\ for\ partners|unihockey\ voucher\ benefits\ for\ partners|unihockey\ voucher\ benefit\ for\ families|unihockey\ voucher\ benefits\ for\ families|unihockey\ voucher\ benefit\ for\ dependents|unihockey\ voucher\ benefits\ for\ dependents|unihockey\ voucher\ benefit\ card|unihockey\ voucher\ benefits\ card|unihockey\ voucher\ benefit\ pass|unihockey\ voucher\ benefits\ pass|unihockey\ voucher\ benefit\ access|unihockey\ voucher\ benefits\ access|unihockey\ voucher\ benefit\ entry|unihockey\ voucher\ benefits\ entry|unihockey\ voucher\ benefit\ \$1000|unihockey\ voucher\ benefits\ \$1000|unihockey\ voucher\ benefit\ worth\ \$1000|unihockey\ voucher\ benefits\ worth\ \$1000|unihockey\ voucher\ benefit\ up\ to\ \$1000|unihockey\ voucher\ benefits\ up\ to\ \$1000|unihockey\ voucher\ benefit\ \$125|unihockey\ voucher\ benefits\ \$125|unihockey\ voucher\ benefit\ \$175|unihockey\ voucher\ benefits\ \$175|unihockey\ voucher\ benefit\ for\ grandparents|unihockey\ voucher\ benefits\ for\ grandparents|unihockey\ voucher\ benefit\ for\ toddlers|unihockey\ voucher\ benefits\ for\ toddlers|unihockey\ voucher\ benefit\ for\ infants|unihockey\ voucher\ benefits\ for\ infants|unihockey\ voucher\ benefit\ for\ babies|unihockey\ voucher\ benefits\ for\ babies|unihockey\ voucher\ benefit\ for\ teens|unihockey\ voucher\ benefits\ for\ teens|unihockey\ voucher\ benefit\ for\ teenagers|unihockey\ voucher\ benefits\ for\ teenagers|unihockey\ voucher\ benefit\ for\ adults|unihockey\ voucher\ benefits\ for\ adults|unihockey\ voucher\ benefit\ for\ women|unihockey\ voucher\ benefits\ for\ women|unihockey\ voucher\ benefit\ for\ men|unihockey\ voucher\ benefits\ for\ men|unihockey\ voucher\ benefit\ for\ girls|unihockey\ voucher\ benefits\ for\ girls|unihockey\ voucher\ benefit\ for\ boys|unihockey\ voucher\ benefits\ for\ boys|unihockey\ voucher\ benefit\ ticket|unihockey\ voucher\ benefits\ ticket|unihockey\ voucher\ benefits\ voucher|unihockey\ voucher\ benefit\ membership|unihockey\ voucher\ benefits\ membership|unihockey\ voucher\ benefit\ subscription|unihockey\ voucher\ benefits\ subscription|unihockey\ voucher\ benefit\ \$1500|unihockey\ voucher\ benefits\ \$1500|unihockey\ voucher\ benefit\ worth\ \$1500|unihockey\ voucher\ benefits\ worth\ \$1500|unihockey\ voucher\ benefit\ up\ to\ \$1500|unihockey\ voucher\ benefits\ up\ to\ \$1500|unihockey\ voucher\ benefit\ \$225|unihockey\ voucher\ benefits\ \$225|unihockey\ voucher\ benefit\ \$275|unihockey\ voucher\ benefits\ \$275|unihockey\ voucher\ benefit\ is\ included|unihockey\ voucher\ benefits\ are\ included|unihockey\ voucher\ benefit\ is\ provided|unihockey\ voucher\ benefits\ are\ provided|unihockey\ voucher\ benefit\ \-\ included|unihockey\ voucher\ benefits\ \-\ included|unihockey\ voucher\ benefit\ \-\ provided|unihockey\ voucher\ benefits\ \-\ provided|a\ monthly\ unihockey\ voucher\ benefit|a\ monthly\ unihockey\ voucher\ benefits|the\ monthly\ unihockey\ voucher\ benefit|unihockey\ voucher\ benefit\ per\ month|unihockey\ voucher\ benefits\ per\ month|unihockey\ voucher\ benefit\ per\ year|unihockey\ voucher\ benefits\ per\ year|unihockey\ voucher\ benefit\ \(worth\ \$100\)|unihockey\ voucher\ benefits\ \(worth\ \$100\)|unihockey\ voucher\ benefit\ \&\ more|unihockey\ voucher\ benefits\ \&\ more|unihockey\ voucher\ benefit\ from\ day\ one|unihockey\ voucher\ benefits\ from\ day\ one|unihockey\ voucher\ benefit\ for\ every\ employee|unihockey\ voucher\ benefits\ for\ every\ employee|unihockey\ voucher\ benefit\ for\ each\ employee|unihockey\ voucher\ benefits\ for\ each\ employee|unihockey\ voucher\ benefit\ for\ every\ worker|unihockey\ voucher\ benefits\ for\ every\ worker|unihockey\ voucher\ benefit\ for\ each\ worker|unihockey\ voucher\ benefits\ for\ each\ worker|unihockey\ voucher\ benefit\ for\ employee|unihockey\ voucher\ benefits\ for\ employee|unihockey\ voucher\ benefit\ for\ worker|unihockey\ voucher\ benefits\ for\ worker|unihockey\ voucher\ benefit\ for\ all\ the\ staff|unihockey\ voucher\ benefits\ for\ all\ the\ staff|unihockey\ voucher\ benefit\ for\ all\ the\ employees|unihockey\ voucher\ benefits\ for\ all\ the\ employees|unihockey\ voucher\ benefit\ perks|unihockey\ voucher\ benefits\ perks|unihockey\ voucher\ benefit\ weekly|unihockey\ voucher\ benefits\ weekly|unihockey\ voucher\ benefit\ \$700|unihockey\ voucher\ benefits\ \$700|unihockey\ voucher\ benefit\ \$500|unihockey\ voucher\ benefits\ \$500|unihockey\ voucher\ benefit\ worth\ \$950|unihockey\ voucher\ benefits\ worth\ \$950|unihockey\ voucher\ benefit\ worth\ \$700|unihockey\ voucher\ benefits\ worth\ \$700|unihockey\ voucher\ benefit\ up\ to\ \$700|unihockey\ voucher\ benefits\ up\ to\ \$700|unihockey\ voucher\ benefit\ for\ sons|unihockey\ voucher\ benefits\ for\ sons|unihockey\ voucher\ benefit\ for\ daughters|unihockey\ voucher\ benefits\ for\ daughters|unihockey\ voucher\ benefit\ for\ siblings|unihockey\ voucher\ benefits\ for\ siblings|unihockey\ voucher\ benefit\ for\ brothers|unihockey\ voucher\ benefits\ for\ brothers|unihockey\ voucher\ benefit\ for\ sisters|unihockey\ voucher\ benefits\ for\ sisters|unihockey\ voucher\ benefit\ for\ husbands|unihockey\ voucher\ benefits\ for\ husbands|unihockey\ voucher\ benefit\ for\ wives|unihockey\ voucher\ benefits\ for\ wives|unihockey\ voucher\ benefit\ for\ grandchildren|unihockey\ voucher\ benefits\ for\ grandchildren|unihockey\ voucher\ benefit\ for\ nieces|unihockey\ voucher\ benefits\ for\ nieces|unihockey\ voucher\ benefit\ for\ nephews|unihockey\ voucher\ benefits\ for\ nephews|unihockey\ voucher\ benefit\ for\ uncles|unihockey\ voucher\ benefits\ for\ uncles|unihockey\ voucher\ benefit\ for\ aunts|unihockey\ voucher\ benefits\ for\ aunts|unihockey\ voucher\ benefit\ for\ cousins|unihockey\ voucher\ benefits\ for\ cousins|unihockey\ voucher\ benefit\ wallet|unihockey\ voucher\ benefits\ wallet|unihockey\ voucher\ benefit\ gift|unihockey\ voucher\ benefits\ gift|unihockey\ voucher\ benefit\ coupon|unihockey\ voucher\ benefits\ coupon|unihockey\ voucher\ benefit\ deal|unihockey\ voucher\ benefits\ deal|unihockey\ voucher\ benefit\ credit\ card|unihockey\ voucher\ benefits\ credit\ card|unihockey\ voucher\ benefit\ gift\ card|unihockey\ voucher\ benefits\ gift\ card|unihockey\ voucher\ benefit\ \$2000|unihockey\ voucher\ benefits\ \$2000|unihockey\ voucher\ benefit\ worth\ \$2000|unihockey\ voucher\ benefits\ worth\ \$2000|unihockey\ voucher\ benefit\ up\ to\ \$2000|unihockey\ voucher\ benefits\ up\ to\ \$2000|unihockey\ voucher\ benefit\ \$325|unihockey\ voucher\ benefits\ \$325|unihockey\ voucher\ benefit\ \$375|unihockey\ voucher\ benefits\ \$375|unihockey\ voucher\ benefit…|unihockey\ voucher\ benefits…|unihockey\ voucher\ benefit\ …|unihockey\ voucher\ benefits\ …|unihockey\ voucher\ benefit\-|unihockey\ voucher\ benefits\-|unihockey\ voucher\ benefit\ \-|unihockey\ voucher\ benefits\ \-|unihockey\ voucher\ benefit–|unihockey\ voucher\ benefits–|unihockey\ voucher\ benefit—|unihockey\ voucher\ benefits—|unihockey\ voucher\ benefit\ wallet\ for\ employees|unihockey\ voucher\ benefits\ wallet\ for\ employees|unihockey\ voucher\ benefit\ wallet\ for\ staff|unihockey\ voucher\ benefits\ wallet\ for\ staff|unihockey\ voucher\ benefit\ for\ in\-laws|unihockey\ voucher\ benefits\ for\ in\-laws|unihockey\ voucher\ benefit\ for\ stepchildren|unihockey\ voucher\ benefits\ for\ stepchildren|unihockey\ voucher\ benefit\ for\ stepkids|unihockey\ voucher\ benefits\ for\ stepkids|unihockey\ voucher\ benefit\ for\ foster\ children|unihockey\ voucher\ benefits\ for\ foster\ children|unihockey\ voucher\ benefit\ for\ adopted\ children|unihockey\ voucher\ benefits\ for\ adopted\ children|unihockey\ voucher\ benefit\ for\ godchildren|unihockey\ voucher\ benefits\ for\ godchildren|unihockey\ voucher\ benefit\ for\ grandsons|unihockey\ voucher\ benefits\ for\ grandsons|unihockey\ voucher\ benefit\ for\ granddaughters|unihockey\ voucher\ benefits\ for\ granddaughters|unihockey\ voucher\ benefit\ for\ great\-grandchildren|unihockey\ voucher\ benefits\ for\ great\-grandchildren|unihockey\ voucher\ benefit\ for\ parents\-in\-law|unihockey\ voucher\ benefits\ for\ parents\-in\-law|unihockey\ voucher\ benefit\ for\ mothers\-in\-law|unihockey\ voucher\ benefits\ for\ mothers\-in\-law|unihockey\ voucher\ benefit\ for\ fathers\-in\-law|unihockey\ voucher\ benefits\ for\ fathers\-in\-law|unihockey\ voucher\ benefit\ for\ sisters\-in\-law|unihockey\ voucher\ benefits\ for\ sisters\-in\-law|unihockey\ voucher\ benefit\ for\ brothers\-in\-law|unihockey\ voucher\ benefits\ for\ brothers\-in\-law|unihockey\ voucher\ benefit\ check|unihockey\ voucher\ benefits\ check|unihockey\ voucher\ benefit\ payout|unihockey\ voucher\ benefits\ payout|unihockey\ voucher\ benefit\ app|unihockey\ voucher\ benefits\ app|unihockey\ voucher\ benefit\ portal|unihockey\ voucher\ benefits\ portal|unihockey\ voucher\ benefit\ account|unihockey\ voucher\ benefits\ account|unihockey\ voucher\ benefit\ balance|unihockey\ voucher\ benefits\ balance|unihockey\ voucher\ benefit\ \$2500|unihockey\ voucher\ benefits\ \$2500|unihockey\ voucher\ benefit\ worth\ \$2500|unihockey\ voucher\ benefits\ worth\ \$2500|unihockey\ voucher\ benefit\ up\ to\ \$2500|unihockey\ voucher\ benefits\ up\ to\ \$2500|unihockey\ voucher\ benefit\ \$100|unihockey\ voucher\ benefits\ \$100|unihockey\ voucher\ benefit\ \$425|unihockey\ voucher\ benefits\ \$425|unihockey\ voucher\ benefit\ \$475|unihockey\ voucher\ benefits\ \$475|unihockey\ voucher\ benefit\ each\ month|unihockey\ voucher\ benefits\ each\ month|unihockey\ voucher\ benefit\ every\ month|unihockey\ voucher\ benefits\ every\ month|unihockey\ voucher\ benefit\ each\ year|unihockey\ voucher\ benefits\ each\ year|unihockey\ voucher\ benefit\ every\ year|unihockey\ voucher\ benefits\ every\ year|unihockey\ voucher\ benefit\ each\ week|unihockey\ voucher\ benefits\ each\ week|unihockey\ voucher\ benefit\ every\ week|unihockey\ voucher\ benefits\ every\ week|unihockey\ voucher\ benefit\ each\ day|unihockey\ voucher\ benefits\ each\ day|unihockey\ voucher\ benefit\ every\ day|unihockey\ voucher\ benefits\ every\ day|unihockey\ voucher\ benefit\ per\ week|unihockey\ voucher\ benefits\ per\ week|unihockey\ voucher\ benefit\ per\ day|unihockey\ voucher\ benefits\ per\ day|unihockey\ voucher\ benefit;|unihockey\ voucher\ benefits;|unihockey\ voucher\ benefit,|unihockey\ voucher\ benefits,|unihockey\ voucher\ benefit\ check\ for\ employees|unihockey\ voucher\ benefits\ check\ for\ employees|unihockey\ voucher\ benefit\ account\ for\ staff|unihockey\ voucher\ benefits\ account\ for\ staff|free\ unihockey\ voucher\ benefits\ for\ all\ staff|free\ unihockey\ voucher\ benefit\ for\ all\ employees|free\ unihockey\ voucher\ benefits\ for\ all\ employees|free\ unihockey\ voucher\ benefits\ for\ team|free\ unihockey\ voucher\ benefit\ for\ volunteers|free\ unihockey\ voucher\ benefits\ for\ volunteers|free\ unihockey\ voucher\ benefit\ for\ workers|free\ unihockey\ voucher\ benefits\ for\ workers|free\ unihockey\ voucher\ benefit\ for\ everyone|free\ unihockey\ voucher\ benefits\ for\ everyone|free\ unihockey\ voucher\ benefit\ for\ team\ members|free\ unihockey\ voucher\ benefits\ for\ team\ members|free\ unihockey\ voucher\ benefit\ for\ colleagues|free\ unihockey\ voucher\ benefits\ for\ colleagues|includes\ unihockey\ voucher\ benefit\ for\ staff|includes\ unihockey\ voucher\ benefits\ for\ staff|includes\ unihockey\ voucher\ benefit\ for\ employees|includes\ unihockey\ voucher\ benefits\ for\ employees|includes\ unihockey\ voucher\ benefit\ for\ all\ staff|includes\ unihockey\ voucher\ benefits\ for\ all\ staff|includes\ unihockey\ voucher\ benefit\ for\ all\ employees|includes\ unihockey\ voucher\ benefits\ for\ all\ employees|includes\ unihockey\ voucher\ benefit\ for\ team|includes\ unihockey\ voucher\ benefits\ for\ team|includes\ unihockey\ voucher\ benefit\ for\ volunteers|includes\ unihockey\ voucher\ benefits\ for\ volunteers|includes\ unihockey\ voucher\ benefit\ for\ workers|includes\ unihockey\ voucher\ benefits\ for\ workers|includes\ unihockey\ voucher\ benefit\ for\ everyone|includes\ unihockey\ voucher\ benefits\ for\ everyone|includes\ unihockey\ voucher\ benefit\ for\ team\ members|includes\ unihockey\ voucher\ benefits\ for\ team\ members|includes\ unihockey\ voucher\ benefit\ for\ colleagues|includes\ unihockey\ voucher\ benefits\ for\ colleagues|with\ unihockey\ voucher\ benefit\ for\ staff|with\ unihockey\ voucher\ benefits\ for\ staff|with\ unihockey\ voucher\ benefit\ for\ employees|with\ unihockey\ voucher\ benefits\ for\ employees|with\ unihockey\ voucher\ benefit\ for\ all\ staff|with\ unihockey\ voucher\ benefits\ for\ all\ staff|with\ unihockey\ voucher\ benefit\ for\ all\ employees|with\ unihockey\ voucher\ benefits\ for\ all\ employees|with\ unihockey\ voucher\ benefit\ for\ team|with\ unihockey\ voucher\ benefits\ for\ team|with\ unihockey\ voucher\ benefit\ for\ volunteers|with\ unihockey\ voucher\ benefits\ for\ volunteers|with\ unihockey\ voucher\ benefit\ for\ workers|with\ unihockey\ voucher\ benefits\ for\ workers|with\ unihockey\ voucher\ benefit\ for\ everyone|with\ unihockey\ voucher\ benefits\ for\ everyone|with\ unihockey\ voucher\ benefit\ for\ team\ members|with\ unihockey\ voucher\ benefits\ for\ team\ members|with\ unihockey\ voucher\ benefit\ for\ colleagues|with\ unihockey\ voucher\ benefits\ for\ colleagues|our\ unihockey\ voucher\ benefits\ for\ employees|our\ unihockey\ voucher\ benefit\ for\ all\ staff|our\ unihockey\ voucher\ benefits\ for\ all\ staff|our\ unihockey\ voucher\ benefit\ for\ all\ employees|our\ unihockey\ voucher\ benefits\ for\ all\ employees|our\ unihockey\ voucher\ benefits\ for\ team|our\ unihockey\ voucher\ benefit\ for\ volunteers|our\ unihockey\ voucher\ benefits\ for\ volunteers|our\ unihockey\ voucher\ benefit\ for\ workers|our\ unihockey\ voucher\ benefits\ for\ workers|our\ unihockey\ voucher\ benefit\ for\ everyone|our\ unihockey\ voucher\ benefits\ for\ everyone|our\ unihockey\ voucher\ benefit\ for\ team\ members|our\ unihockey\ voucher\ benefits\ for\ team\ members|our\ unihockey\ voucher\ benefit\ for\ colleagues|our\ unihockey\ voucher\ benefits\ for\ colleagues|your\ unihockey\ voucher\ benefits\ for\ staff|your\ unihockey\ voucher\ benefit\ for\ employees|your\ unihockey\ voucher\ benefits\ for\ employees|your\ unihockey\ voucher\ benefit\ for\ all\ staff|your\ unihockey\ voucher\ benefits\ for\ all\ staff|your\ unihockey\ voucher\ benefit\ for\ all\ employees|your\ unihockey\ voucher\ benefits\ for\ all\ employees|your\ unihockey\ voucher\ benefit\ for\ team|your\ unihockey\ voucher\ benefits\ for\ team|your\ unihockey\ voucher\ benefit\ for\ volunteers|your\ unihockey\ voucher\ benefits\ for\ volunteers|your\ unihockey\ voucher\ benefit\ for\ workers|your\ unihockey\ voucher\ benefits\ for\ workers|your\ unihockey\ voucher\ benefit\ for\ everyone|your\ unihockey\ voucher\ benefits\ for\ everyone|your\ unihockey\ voucher\ benefit\ for\ team\ members|your\ unihockey\ voucher\ benefits\ for\ team\ members|your\ unihockey\ voucher\ benefit\ for\ colleagues|your\ unihockey\ voucher\ benefits\ for\ colleagues|unihockey\ voucher\ benefit\ for\ widows|unihockey\ voucher\ benefits\ for\ widows|unihockey\ voucher\ benefit\ for\ widowers|unihockey\ voucher\ benefits\ for\ widowers|unihockey\ voucher\ benefit\ for\ orphans|unihockey\ voucher\ benefits\ for\ orphans|unihockey\ voucher\ benefit\ for\ foster\ parents|unihockey\ voucher\ benefits\ for\ foster\ parents|unihockey\ voucher\ benefit\ for\ single\ parents|unihockey\ voucher\ benefits\ for\ single\ parents|unihockey\ voucher\ benefit\ for\ new\ parents|unihockey\ voucher\ benefits\ for\ new\ parents|unihockey\ voucher\ benefit\ for\ expecting\ mothers|unihockey\ voucher\ benefits\ for\ expecting\ mothers|unihockey\ voucher\ benefit\ for\ pregnant\ women|unihockey\ voucher\ benefits\ for\ pregnant\ women|unihockey\ voucher\ benefit\ helpline|unihockey\ voucher\ benefits\ helpline|unihockey\ voucher\ benefit\ hotline|unihockey\ voucher\ benefits\ hotline|unihockey\ voucher\ benefit\ center|unihockey\ voucher\ benefits\ center|unihockey\ voucher\ benefit\ centre|unihockey\ voucher\ benefits\ centre|unihockey\ voucher\ benefit\ office|unihockey\ voucher\ benefits\ office|unihockey\ voucher\ benefit\ desk|unihockey\ voucher\ benefits\ desk|unihockey\ voucher\ benefit\ line|unihockey\ voucher\ benefits\ line|unihockey\ voucher\ benefit\ \$3000|unihockey\ voucher\ benefits\ \$3000|unihockey\ voucher\ benefit\ worth\ \$3000|unihockey\ voucher\ benefits\ worth\ \$3000|unihockey\ voucher\ benefit\ up\ to\ \$3000|unihockey\ voucher\ benefits\ up\ to\ \$3000|unihockey\ voucher\ benefit\ \$525|unihockey\ voucher\ benefits\ \$525|unihockey\ voucher\ benefit\ \$575|unihockey\ voucher\ benefits\ \$575|unihockey\ voucher\ benefit\ twice\ a\ month|unihockey\ voucher\ benefits\ twice\ a\ month|unihockey\ voucher\ benefit\ twice\ a\ year|unihockey\ voucher\ benefits\ twice\ a\ year|unihockey\ voucher\ benefit\ once\ a\ month|unihockey\ voucher\ benefits\ once\ a\ month|unihockey\ voucher\ benefit\ once\ a\ year|unihockey\ voucher\ benefits\ once\ a\ year|unihockey\ voucher\ benefit\.\.|unihockey\ voucher\ benefits\.\.|free\ unihockey\-voucher\ benefit|free\ unihockey\-voucher\ benefits|includes\ unihockey\-voucher\ benefit|includes\ unihockey\-voucher\ benefits|with\ unihockey\-voucher\ benefit|with\ unihockey\-voucher\ benefits|our\ unihockey\-voucher\ benefit|our\ unihockey\-voucher\ benefits|your\ unihockey\-voucher\ benefit|your\ unihockey\-voucher\ benefits|a\ unihockey\-voucher\ benefits|the\ unihockey\-voucher\ benefit|monthly\ unihockey\-voucher\ benefit|monthly\ unihockey\-voucher\ benefits|annual\ unihockey\-voucher\ benefit|annual\ unihockey\-voucher\ benefits|generous\ unihockey\-voucher\ benefit|generous\ unihockey\-voucher\ benefits|paid\ unihockey\-voucher\ benefit|paid\ unihockey\-voucher\ benefits|unihockey\-voucher\ benefits\ for\ employees|unihockey\-voucher\ benefits\ for\ all\ staff|unihockey\-voucher\ benefits\ for\ all\ employees|unihockey\-voucher\ benefits\ for\ team|unihockey\-voucher\ benefit\ for\ volunteers|unihockey\-voucher\ benefits\ for\ volunteers|unihockey\-voucher\ benefit\ for\ workers|unihockey\-voucher\ benefits\ for\ workers|unihockey\-voucher\ benefit\ for\ everyone|unihockey\-voucher\ benefits\ for\ everyone|unihockey\-voucher\ benefit\ for\ team\ members|unihockey\-voucher\ benefits\ for\ team\ members|unihockey\-voucher\ benefit\ for\ colleagues|unihockey\-voucher\ benefits\ for\ colleagues|unihockey\-voucher\ benefit\ for\ contractors|unihockey\-voucher\ benefits\ for\ contractors|unihockey\-voucher\ benefit\ for\ interns|unihockey\-voucher\ benefits\ for\ interns|unihockey\-voucher\ benefit\ package|unihockey\-voucher\ benefits\ package|unihockey\-voucher\ benefit\ scheme|unihockey\-voucher\ benefits\ scheme|unihockey\-voucher\ benefit\ policy|unihockey\-voucher\ benefits\ policy|unihockey\-voucher\ benefit\ perk|unihockey\-voucher\ benefits\ perk|unihockey\-voucher\ benefit\ options|unihockey\-voucher\ benefits\ options|unihockey\ voucher\ benefit\ \$3500|unihockey\ voucher\ benefits\ \$3500|unihockey\ voucher\ benefit\ worth\ \$3500|unihockey\ voucher\ benefits\ worth\ \$3500|unihockey\ voucher\ benefit\ up\ to\ \$3500|unihockey\ voucher\ benefits\ up\ to\ \$3500|unihockey\ voucher\ benefit\ \$625|unihockey\ voucher\ benefits\ \$625|unihockey\ voucher\ benefit\ \$675|unihockey\ voucher\ benefits\ \$675|unihockey\ voucher\ benefit\ for\ stepparents|unihockey\ voucher\ benefits\ for\ stepparents|unihockey\ voucher\ benefit\ for\ stepmothers|unihockey\ voucher\ benefits\ for\ stepmothers|unihockey\ voucher\ benefit\ for\ stepfathers|unihockey\ voucher\ benefits\ for\ stepfathers|unihockey\ voucher\ benefit\ for\ godparents|unihockey\ voucher\ benefits\ for\ godparents|unihockey\ voucher\ benefit\ for\ godmothers|unihockey\ voucher\ benefits\ for\ godmothers|unihockey\ voucher\ benefit\ for\ godfathers|unihockey\ voucher\ benefits\ for\ godfathers|unihockey\ voucher\ benefit\ for\ boyfriends|unihockey\ voucher\ benefits\ for\ boyfriends|unihockey\ voucher\ benefit\ for\ girlfriends|unihockey\ voucher\ benefits\ for\ girlfriends|unihockey\ voucher\ benefit\ marketplace|unihockey\ voucher\ benefits\ marketplace|unihockey\ voucher\ benefit\ store|unihockey\ voucher\ benefits\ store|unihockey\ voucher\ benefit\ shop|unihockey\ voucher\ benefits\ shop|unihockey\ voucher\ benefit\ catalog|unihockey\ voucher\ benefits\ catalog|unihockey\ voucher\ benefit\ catalogue|unihockey\ voucher\ benefits\ catalogue|unihockey\ voucher\ benefit\ directory|unihockey\ voucher\ benefits\ directory|unihockey\ voucher\ benefit\ guide|unihockey\ voucher\ benefits\ guide|unihockey\ voucher\ benefit\ handbook|unihockey\ voucher\ benefits\ handbook|unihockey\ voucher\ benefit\ every\ other\ month|unihockey\ voucher\ benefits\ every\ other\ month|unihockey\ voucher\ benefit\ every\ other\ year|unihockey\ voucher\ benefits\ every\ other\ year|unihockey\ voucher\ benefit\ every\ other\ week|unihockey\ voucher\ benefits\ every\ other\ week|unihockey\ voucher\ benefit\ twice\ weekly|unihockey\ voucher\ benefits\ twice\ weekly|unihockey\ voucher\ benefit\ twice\ monthly|unihockey\ voucher\ benefits\ twice\ monthly|unihockey\ voucher\ benefit\ twice\ yearly|unihockey\ voucher\ benefits\ twice\ yearly|unihockey\ voucher\ benefit\ once\ weekly|unihockey\ voucher\ benefits\ once\ weekly|unihockey\ voucher\ benefits\.\.\.|"unihockey\ voucher\ benefit"|"unihockey\ voucher\ benefits"|'unihockey\ voucher\ benefit'|'unihockey\ voucher\ benefits'|“unihockey\ voucher\ benefit”|“unihockey\ voucher\ benefits”|‘unihockey\ voucher\ benefit’|‘unihockey\ voucher\ benefits’|\[unihockey\ voucher\ benefit\]|\[unihockey\ voucher\ benefits\]|\{unihockey\ voucher\ benefit\}|\{unihockey\ voucher\ benefits\}|«unihockey\ voucher\ benefit»|«unihockey\ voucher\ benefits»|\(unihockey\ voucher\ benefit|\(unihockey\ voucher\ benefits|\[unihockey\ voucher\ benefit|\[unihockey\ voucher\ benefits|unihockey​\ voucher\ benefit|unihockey​\ voucher\ benefits|unihockey\ voucher\ bene​fit|unihockey\ voucher\ bene​fits|unihockey‌\ voucher\ benefit|unihockey‌\ voucher\ benefits|unihockey\ voucher\ bene‌fit|unihockey\ voucher\ bene‌fits|unihockey‍\ voucher\ benefit|unihockey‍\ voucher\ benefits|unihockey\ voucher\ bene‍fit|unihockey\ voucher\ bene‍fits|unihockey­\ voucher\ benefit|unihockey­\ voucher\ benefits|unihockey\ voucher\ bene­fit|unihockey\ voucher\ bene­fits|unihockey⁠\ voucher\ benefit|unihockey⁠\ voucher\ benefits|unihockey\ voucher\ bene⁠fit|unihockey\ voucher\ bene⁠fits|unihockey﻿\ voucher\ benefit|unihockey﻿\ voucher\ benefits|unihockey\ voucher\ bene﻿fit|unihockey\ voucher\ bene﻿fits|unihockey\ voucher\ benefit\ \&\ perks|unihockey\ voucher\ benefits\ \&\ perks|unihockey\ voucher\ benefit\ \+\ perks|unihockey\ voucher\ benefits\ \+\ perks|unihockey\ voucher\ benefit\ \&\ benefits|unihockey\ voucher\ benefits\ \&\ benefits|unihockey\ voucher\ benefit\ \+\ benefits|unihockey\ voucher\ benefits\ \+\ benefits|unihockey\ voucher\ benefit\ \&\ extras|unihockey\ voucher\ benefits\ \&\ extras|unihockey\ voucher\ benefit\ \+\ extras|unihockey\ voucher\ benefits\ \+\ extras|plus\ unihockey\ voucher\ benefit|plus\ unihockey\ voucher\ benefits|plus\ unihockey\ voucher\ benefit\ program|plus\ unihockey\ voucher\ benefits\ program|also\ unihockey\ voucher\ benefit|also\ unihockey\ voucher\ benefits|also\ unihockey\ voucher\ benefit\ program|also\ unihockey\ voucher\ benefits\ program|our\ unihockey\ voucher\ benefit\ scheme|our\ unihockey\ voucher\ benefits\ scheme|our\ unihockey\ voucher\ benefit\ perk|our\ unihockey\ voucher\ benefits\ perk|your\ unihockey\ voucher\ benefits\ program|your\ unihockey\ voucher\ benefits\ plan|your\ unihockey\ voucher\ benefit\ package|your\ unihockey\ voucher\ benefits\ package|your\ unihockey\ voucher\ benefit\ scheme|your\ unihockey\ voucher\ benefits\ scheme|your\ unihockey\ voucher\ benefit\ perk|your\ unihockey\ voucher\ benefits\ perk|the\ unihockey\ voucher\ benefits\ program|the\ unihockey\ voucher\ benefits\ scheme|the\ unihockey\ voucher\ benefits\ perk|a\ unihockey\ voucher\ benefits\ scheme|a\ unihockey\ voucher\ benefits\ perk|free\ unihockey\ voucher\ benefit\ package|free\ unihockey\ voucher\ benefits\ package|free\ unihockey\ voucher\ benefit\ scheme|free\ unihockey\ voucher\ benefits\ scheme|free\ unihockey\ voucher\ benefit\ perk|free\ unihockey\ voucher\ benefits\ perk|staff\ unihockey\ voucher\ benefits\ program|staff\ unihockey\ voucher\ benefit\ plan|staff\ unihockey\ voucher\ benefits\ plan|staff\ unihockey\ voucher\ benefit\ package|staff\ unihockey\ voucher\ benefits\ package|staff\ unihockey\ voucher\ benefit\ scheme|staff\ unihockey\ voucher\ benefits\ scheme|staff\ unihockey\ voucher\ benefit\ perk|staff\ unihockey\ voucher\ benefits\ perk|employee\ unihockey\ voucher\ benefits\ plan|employee\ unihockey\ voucher\ benefit\ package|employee\ unihockey\ voucher\ benefits\ package|employee\ unihockey\ voucher\ benefit\ scheme|employee\ unihockey\ voucher\ benefits\ scheme|employee\ unihockey\ voucher\ benefit\ perk|employee\ unihockey\ voucher\ benefits\ perk|monthly\ unihockey\ voucher\ benefit\ scheme|monthly\ unihockey\ voucher\ benefits\ scheme|monthly\ unihockey\ voucher\ benefit\ perk|monthly\ unihockey\ voucher\ benefits\ perk|annual\ unihockey\ voucher\ benefits\ program|annual\ unihockey\ voucher\ benefits\ plan|annual\ unihockey\ voucher\ benefits\ package|annual\ unihockey\ voucher\ benefit\ scheme|annual\ unihockey\ voucher\ benefits\ scheme|annual\ unihockey\ voucher\ benefit\ perk|annual\ unihockey\ voucher\ benefits\ perk|generous\ unihockey\ voucher\ benefits\ plan|generous\ unihockey\ voucher\ benefits\ package|generous\ unihockey\ voucher\ benefit\ scheme|generous\ unihockey\ voucher\ benefits\ scheme|generous\ unihockey\ voucher\ benefit\ perk|generous\ unihockey\ voucher\ benefits\ perk|paid\ unihockey\ voucher\ benefit\ program|paid\ unihockey\ voucher\ benefits\ program|paid\ unihockey\ voucher\ benefit\ plan|paid\ unihockey\ voucher\ benefits\ plan|paid\ unihockey\ voucher\ benefit\ package|paid\ unihockey\ voucher\ benefits\ package|paid\ unihockey\ voucher\ benefit\ scheme|paid\ unihockey\ voucher\ benefits\ scheme|paid\ unihockey\ voucher\ benefit\ perk|paid\ unihockey\ voucher\ benefits\ perk|includes\ unihockey\ voucher\ benefit\ program|includes\ unihockey\ voucher\ benefits\ program|includes\ unihockey\ voucher\ benefit\ plan|includes\ unihockey\ voucher\ benefits\ plan|includes\ unihockey\ voucher\ benefit\ package|includes\ unihockey\ voucher\ benefits\ package|includes\ unihockey\ voucher\ benefit\ scheme|includes\ unihockey\ voucher\ benefits\ scheme|includes\ unihockey\ voucher\ benefit\ perk|includes\ unihockey\ voucher\ benefits\ perk|with\ unihockey\ voucher\ benefit\ program|with\ unihockey\ voucher\ benefits\ program|with\ unihockey\ voucher\ benefit\ plan|with\ unihockey\ voucher\ benefits\ plan|with\ unihockey\ voucher\ benefit\ package|with\ unihockey\ voucher\ benefits\ package|with\ unihockey\ voucher\ benefit\ scheme|with\ unihockey\ voucher\ benefits\ scheme|with\ unihockey\ voucher\ benefit\ perk|with\ unihockey\ voucher\ benefits\ perk|unihockey\ voucher\ benefit\ for\ fiances|unihockey\ voucher\ benefits\ for\ fiances|unihockey\ voucher\ benefit\ for\ fiancees|unihockey\ voucher\ benefits\ for\ fiancees|unihockey\ voucher\ benefit\ for\ roommates|unihockey\ voucher\ benefits\ for\ roommates|unihockey\ voucher\ benefit\ for\ housemates|unihockey\ voucher\ benefits\ for\ housemates|unihockey\ voucher\ benefit\ for\ neighbors|unihockey\ voucher\ benefits\ for\ neighbors|unihockey\ voucher\ benefit\ for\ neighbours|unihockey\ voucher\ benefits\ for\ neighbours|unihockey\ voucher\ benefit\ for\ guests|unihockey\ voucher\ benefits\ for\ guests|unihockey\ voucher\ benefit\ for\ visitors|unihockey\ voucher\ benefits\ for\ visitors|unihockey\ voucher\ benefit\ lounge|unihockey\ voucher\ benefits\ lounge|unihockey\ voucher\ benefit\ room|unihockey\ voucher\ benefits\ room|unihockey\ voucher\ benefit\ space|unihockey\ voucher\ benefits\ space|unihockey\ voucher\ benefit\ area|unihockey\ voucher\ benefits\ area|unihockey\ voucher\ benefit\ zone|unihockey\ voucher\ benefits\ zone|unihockey\ voucher\ benefit\ corner|unihockey\ voucher\ benefits\ corner|unihockey\ voucher\ benefit\ hub|unihockey\ voucher\ benefits\ hub|unihockey\ voucher\ benefit\ club|unihockey\ voucher\ benefits\ club|unihockey\ voucher\ benefit\ \$4000|unihockey\ voucher\ benefits\ \$4000|unihockey\ voucher\ benefit\ worth\ \$4000|unihockey\ voucher\ benefits\ worth\ \$4000|unihockey\ voucher\ benefit\ up\ to\ \$4000|unihockey\ voucher\ benefits\ up\ to\ \$4000|unihockey\ voucher\ benefit\ \$725|unihockey\ voucher\ benefits\ \$725|unihockey\ voucher\ benefit\ \$775|unihockey\ voucher\ benefits\ \$775|unihockey\ voucher\ benefit\ every\ fortnight|unihockey\ voucher\ benefits\ every\ fortnight|unihockey\ voucher\ benefit\ fortnightly|unihockey\ voucher\ benefits\ fortnightly|unihockey\ voucher\ benefit\ biweekly|unihockey\ voucher\ benefits\ biweekly|unihockey\ voucher\ benefit\ every\ two\ weeks|unihockey\ voucher\ benefits\ every\ two\ weeks|unihockey\ voucher\ benefit\ every\ two\ months|unihockey\ voucher\ benefits\ every\ two\ months|unihockey\ voucher\ benefit\~|unihockey\ voucher\ benefits\~|unihockey\ voucher\ benefit\*|unihockey\ voucher\ benefits\*|unihockey\ voucher\ benefit\ for\ landlords|unihockey\ voucher\ benefits\ for\ landlords|unihockey\ voucher\ benefit\ for\ landladies|unihockey\ voucher\ benefits\ for\ landladies|unihockey\ voucher\ benefit\ for\ tenants|unihockey\ voucher\ benefits\ for\ tenants|unihockey\ voucher\ benefit\ for\ renters|unihockey\ voucher\ benefits\ for\ renters|unihockey\ voucher\ benefit\ for\ homeowners|unihockey\ voucher\ benefits\ for\ homeowners|unihockey\ voucher\ benefit\ for\ residents|unihockey\ voucher\ benefits\ for\ residents|unihockey\ voucher\ benefit\ for\ occupants|unihockey\ voucher\ benefits\ for\ occupants|unihockey\ voucher\ benefit\ for\ dwellers|unihockey\ voucher\ benefits\ for\ dwellers|unihockey\ voucher\ benefit\ for\ lodgers|unihockey\ voucher\ benefits\ for\ lodgers|unihockey\ voucher\ benefit\ for\ boarders|unihockey\ voucher\ benefits\ for\ boarders|unihockey\ voucher\ benefit\ arena|unihockey\ voucher\ benefits\ arena|unihockey\ voucher\ benefit\ stadium|unihockey\ voucher\ benefits\ stadium|unihockey\ voucher\ benefit\ venue|unihockey\ voucher\ benefits\ venue|unihockey\ voucher\ benefit\ campus|unihockey\ voucher\ benefits\ campus|unihockey\ voucher\ benefit\ facility|unihockey\ voucher\ benefits\ facility|unihockey\ voucher\ benefit\ complex|unihockey\ voucher\ benefits\ complex|unihockey\ voucher\ benefit\ pavilion|unihockey\ voucher\ benefits\ pavilion|unihockey\ voucher\ benefit\ terrace|unihockey\ voucher\ benefits\ terrace|unihockey\ voucher\ benefit\ balcony|unihockey\ voucher\ benefits\ balcony|unihockey\ voucher\ benefit\ deck|unihockey\ voucher\ benefits\ deck|unihockey\ voucher\ benefit\ patio|unihockey\ voucher\ benefits\ patio|unihockey\ voucher\ benefit\ \$4500|unihockey\ voucher\ benefits\ \$4500|unihockey\ voucher\ benefit\ worth\ \$4500|unihockey\ voucher\ benefits\ worth\ \$4500|unihockey\ voucher\ benefit\ up\ to\ \$4500|unihockey\ voucher\ benefits\ up\ to\ \$4500|unihockey\ voucher\ benefit\ \$825|unihockey\ voucher\ benefits\ \$825|unihockey\ voucher\ benefit\ \$875|unihockey\ voucher\ benefits\ \$875|unihockey\ voucher\ benefit\ each\ quarter|unihockey\ voucher\ benefits\ each\ quarter|unihockey\ voucher\ benefit\ per\ quarter|unihockey\ voucher\ benefits\ per\ quarter|unihockey\ voucher\ benefit\ every\ semester|unihockey\ voucher\ benefits\ every\ semester|unihockey\ voucher\ benefit\ each\ semester|unihockey\ voucher\ benefits\ each\ semester|unihockey\ voucher\ benefit\ per\ semester|unihockey\ voucher\ benefits\ per\ semester|unihockey\ voucher\ benefit\ every\ trimester|unihockey\ voucher\ benefits\ every\ trimester|unihockey\ voucher\ benefit\^|unihockey\ voucher\ benefits\^|unihockey\ voucher\ benefit\#|unihockey\ voucher\ benefits\#|unihockey\ voucher\ benefit@|unihockey\ voucher\ benefits@|•unihockey\ voucher\ benefit|•unihockey\ voucher\ benefits|\*\ unihockey\ voucher\ benefit|\*\ unihockey\ voucher\ benefits|>\ unihockey\ voucher\ benefit|>\ unihockey\ voucher\ benefits|—\ unihockey\ voucher\ benefit|—\ unihockey\ voucher\ benefits|–\ unihockey\ voucher\ benefit|–\ unihockey\ voucher\ benefits|enjoy\ unihockey\ voucher\ benefit|enjoy\ unihockey\ voucher\ benefits|enjoy\ unihockey\ voucher\ benefit\ program|enjoy\ unihockey\ voucher\ benefits\ program|get\ unihockey\ voucher\ benefit|get\ unihockey\ voucher\ benefits|get\ unihockey\ voucher\ benefit\ program|get\ unihockey\ voucher\ benefits\ program|receive\ unihockey\ voucher\ benefit|receive\ unihockey\ voucher\ benefits|receive\ unihockey\ voucher\ benefit\ program|receive\ unihockey\ voucher\ benefits\ program|offering\ unihockey\ voucher\ benefit|offering\ unihockey\ voucher\ benefits|offering\ unihockey\ voucher\ benefit\ program|offering\ unihockey\ voucher\ benefits\ program|providing\ unihockey\ voucher\ benefit|providing\ unihockey\ voucher\ benefits|providing\ unihockey\ voucher\ benefit\ program|providing\ unihockey\ voucher\ benefits\ program|featuring\ unihockey\ voucher\ benefit|featuring\ unihockey\ voucher\ benefits|featuring\ unihockey\ voucher\ benefit\ program|featuring\ unihockey\ voucher\ benefits\ program|unihockey\ voucher\ benefit\ \&\ rewards|unihockey\ voucher\ benefits\ \&\ rewards|unihockey\ voucher\ benefit\ \+\ rewards|unihockey\ voucher\ benefits\ \+\ rewards|unihockey\ voucher\ benefit\ \&\ savings|unihockey\ voucher\ benefits\ \&\ savings|unihockey\ voucher\ benefit\ \+\ savings|unihockey\ voucher\ benefits\ \+\ savings|unihockey\ voucher\ benefit\ \&\ discounts|unihockey\ voucher\ benefits\ \&\ discounts|unihockey\ voucher\ benefit\ \+\ discounts|unihockey\ voucher\ benefits\ \+\ discounts|‹unihockey\ voucher\ benefit›|‹unihockey\ voucher\ benefits›|„unihockey\ voucher\ benefit“|„unihockey\ voucher\ benefits“|〈unihockey\ voucher\ benefit〉|〈unihockey\ voucher\ benefits〉|​unihockey\ voucher\ benefit|​unihockey\ voucher\ benefits|unihockey\ voucher\ benefit​|unihockey\ voucher\ benefits​|⁠unihockey\ voucher\ benefit|⁠unihockey\ voucher\ benefits|unihockey\ voucher\ benefit⁠|unihockey\ voucher\ benefits⁠|﻿unihockey\ voucher\ benefit|﻿unihockey\ voucher\ benefits|unihockey\ voucher\ benefit﻿|unihockey\ voucher\ benefits﻿|great\ unihockey\ voucher\ benefit|great\ unihockey\ voucher\ benefits|great\ unihockey\ voucher\ benefit\ program|discounted\ unihockey\ voucher\ benefit|discounted\ unihockey\ voucher\ benefits|discounted\ unihockey\ voucher\ benefit\ program|employer\-paid\ unihockey\ voucher\ benefit|employer\-paid\ unihockey\ voucher\ benefits|employer\-paid\ unihockey\ voucher\ benefit\ program|company\-paid\ unihockey\ voucher\ benefit|company\-paid\ unihockey\ voucher\ benefits|company\-paid\ unihockey\ voucher\ benefit\ program|exclusive\ unihockey\ voucher\ benefit|exclusive\ unihockey\ voucher\ benefits|exclusive\ unihockey\ voucher\ benefit\ program|premium\ unihockey\ voucher\ benefit|premium\ unihockey\ voucher\ benefits|premium\ unihockey\ voucher\ benefit\ program|unihockey\ voucher\ benefit\ after\ probation|unihockey\ voucher\ benefits\ after\ probation|unihockey\ voucher\ benefit\ for\ part\-time\ employees|unihockey\ voucher\ benefits\ for\ part\-time\ employees|unihockey\ voucher\ benefit\ for\ full\-time\ employees|unihockey\ voucher\ benefits\ for\ full\-time\ employees|unihockey\ voucher\ benefit\?\?|unihockey\ voucher\ benefits\?\?|unihockey\ voucher\ benefits!\?|unihockey\ voucher\ benefit\ for\ customers|unihockey\ voucher\ benefits\ for\ customers|unihockey\ voucher\ benefit\ for\ clients|unihockey\ voucher\ benefits\ for\ clients|unihockey\ voucher\ benefits\ for\ members|unihockey\ voucher\ benefit\ for\ subscribers|unihockey\ voucher\ benefits\ for\ subscribers|unihockey\ voucher\ benefit\ for\ patrons|unihockey\ voucher\ benefits\ for\ patrons|unihockey\ voucher\ benefit\ for\ shoppers|unihockey\ voucher\ benefits\ for\ shoppers|unihockey\ voucher\ benefit\ for\ buyers|unihockey\ voucher\ benefits\ for\ buyers|unihockey\ voucher\ benefit\ for\ users|unihockey\ voucher\ benefits\ for\ users|unihockey\ voucher\ benefit\ studio|unihockey\ voucher\ benefits\ studio|unihockey\ voucher\ benefit\ gymnasium|unihockey\ voucher\ benefits\ gymnasium|unihockey\ voucher\ benefit\ courtyard|unihockey\ voucher\ benefits\ courtyard|unihockey\ voucher\ benefit\ garden|unihockey\ voucher\ benefits\ garden|unihockey\ voucher\ benefit\ rooftop|unihockey\ voucher\ benefits\ rooftop|unihockey\ voucher\ benefit\ clubhouse|unihockey\ voucher\ benefits\ clubhouse|unihockey\ voucher\ benefit\ lodge|unihockey\ voucher\ benefits\ lodge|unihockey\ voucher\ benefit\ resort|unihockey\ voucher\ benefits\ resort|unihockey\ voucher\ benefit\ \$5000|unihockey\ voucher\ benefits\ \$5000|unihockey\ voucher\ benefit\ worth\ \$5000|unihockey\ voucher\ benefits\ worth\ \$5000|unihockey\ voucher\ benefit\ up\ to\ \$5000|unihockey\ voucher\ benefits\ up\ to\ \$5000|unihockey\ voucher\ benefit\ \$925|unihockey\ voucher\ benefits\ \$925|unihockey\ voucher\ benefit\ \$975|unihockey\ voucher\ benefits\ \$975|unihockey\ voucher\ benefit\ per\ annum|unihockey\ voucher\ benefits\ per\ annum|unihockey\ voucher\ benefit\ each\ trimester|unihockey\ voucher\ benefits\ each\ trimester|unihockey\ voucher\ benefit\ per\ trimester|unihockey\ voucher\ benefits\ per\ trimester|unihockey\ voucher\ benefit\ every\ academic\ year|unihockey\ voucher\ benefits\ every\ academic\ year|unihockey\ voucher\ benefit\ each\ academic\ year|unihockey\ voucher\ benefits\ each\ academic\ year|claim\ unihockey\ voucher\ benefit|claim\ unihockey\ voucher\ benefits|redeem\ unihockey\ voucher\ benefit|redeem\ unihockey\ voucher\ benefits|unlock\ unihockey\ voucher\ benefit|unlock\ unihockey\ voucher\ benefits|access\ unihockey\ voucher\ benefit|access\ unihockey\ voucher\ benefits|explore\ unihockey\ voucher\ benefit|explore\ unihockey\ voucher\ benefits|discover\ unihockey\ voucher\ benefit|discover\ unihockey\ voucher\ benefits|unihockey\ voucher\ benefit\ \&\ bonuses|unihockey\ voucher\ benefits\ \&\ bonuses|unihockey\ voucher\ benefit\ \+\ bonuses|unihockey\ voucher\ benefits\ \+\ bonuses|unihockey\ voucher\ benefit\ \&\ offers|unihockey\ voucher\ benefits\ \&\ offers|unihockey\ voucher\ benefit\ \+\ offers|unihockey\ voucher\ benefits\ \+\ offers|unihockey\ voucher\ benefit\ \&\ deals|unihockey\ voucher\ benefits\ \&\ deals|unihockey\ voucher\ benefit\ \+\ deals|unihockey\ voucher\ benefits\ \+\ deals|《unihockey\ voucher\ benefit》|《unihockey\ voucher\ benefits》|「unihockey\ voucher\ benefit」|「unihockey\ voucher\ benefits」|【unihockey\ voucher\ benefit】|【unihockey\ voucher\ benefits】|unihockey\ voucher\ benefit%|unihockey\ voucher\ benefits%|amazing\ unihockey\ voucher\ benefit|amazing\ unihockey\ voucher\ benefits|amazing\ unihockey\ voucher\ benefit\ program|wonderful\ unihockey\ voucher\ benefit|wonderful\ unihockey\ voucher\ benefits|wonderful\ unihockey\ voucher\ benefit\ program|outstanding\ unihockey\ voucher\ benefit|outstanding\ unihockey\ voucher\ benefits|outstanding\ unihockey\ voucher\ benefit\ program|exceptional\ unihockey\ voucher\ benefit|exceptional\ unihockey\ voucher\ benefits|exceptional\ unihockey\ voucher\ benefit\ program|special\ unihockey\ voucher\ benefit|special\ unihockey\ voucher\ benefits|special\ unihockey\ voucher\ benefit\ program|unique\ unihockey\ voucher\ benefit|unique\ unihockey\ voucher\ benefits|unique\ unihockey\ voucher\ benefit\ program|\$200\ unihockey\ voucher\ benefit|\$200\ unihockey\ voucher\ benefits|\$500\ unihockey\ voucher\ benefit|\$500\ unihockey\ voucher\ benefits|unihockey\ voucher\ benefit\ up\ to\ \$500|unihockey\ voucher\ benefits\ up\ to\ \$500|unihockey\ voucher\ benefit\ on\ fridays|unihockey\ voucher\ benefits\ on\ fridays|unihockey\ voucher\ benefit\ on\ weekends|unihockey\ voucher\ benefits\ on\ weekends|unihockey\ voucher\ benefit\ every\ friday|unihockey\ voucher\ benefit\ each\ friday|unihockey\ voucher\ benefit\ for\ athletes|unihockey\ voucher\ benefits\ for\ athletes|unihockey\ voucher\ benefit\ for\ players|unihockey\ voucher\ benefits\ for\ players|unihockey\ voucher\ benefit\ for\ coaches|unihockey\ voucher\ benefits\ for\ coaches|unihockey\ voucher\ benefit\ for\ referees|unihockey\ voucher\ benefits\ for\ referees|unihockey\ voucher\ benefit\ for\ spectators|unihockey\ voucher\ benefits\ for\ spectators|unihockey\ voucher\ benefit\ for\ fans|unihockey\ voucher\ benefits\ for\ fans|unihockey\ voucher\ benefit\ for\ supporters|unihockey\ voucher\ benefits\ for\ supporters|unihockey\ voucher\ benefit\ field|unihockey\ voucher\ benefits\ field|unihockey\ voucher\ benefit\ court|unihockey\ voucher\ benefits\ court|unihockey\ voucher\ benefit\ pitch|unihockey\ voucher\ benefits\ pitch|unihockey\ voucher\ benefit\ rink|unihockey\ voucher\ benefits\ rink|unihockey\ voucher\ benefit\ pool|unihockey\ voucher\ benefits\ pool|unihockey\ voucher\ benefit\ track|unihockey\ voucher\ benefits\ track|unihockey\ voucher\ benefit\ trail|unihockey\ voucher\ benefits\ trail|unihockey\ voucher\ benefit\ beach|unihockey\ voucher\ benefits\ beach|unihockey\ voucher\ benefit\ \$5500|unihockey\ voucher\ benefits\ \$5500|unihockey\ voucher\ benefit\ worth\ \$5500|unihockey\ voucher\ benefits\ worth\ \$5500|unihockey\ voucher\ benefit\ up\ to\ \$5500|unihockey\ voucher\ benefits\ up\ to\ \$5500|unihockey\ voucher\ benefit\ \$1025|unihockey\ voucher\ benefits\ \$1025|unihockey\ voucher\ benefit\ \$1075|unihockey\ voucher\ benefits\ \$1075|unihockey\ voucher\ benefit\ each\ season|unihockey\ voucher\ benefits\ each\ season|unihockey\ voucher\ benefit\ per\ season|unihockey\ voucher\ benefits\ per\ season|unihockey\ voucher\ benefit\ every\ term|unihockey\ voucher\ benefits\ every\ term|unihockey\ voucher\ benefit\ each\ term|unihockey\ voucher\ benefits\ each\ term|unihockey\ voucher\ benefit\ per\ term|unihockey\ voucher\ benefits\ per\ term|join\ unihockey\ voucher\ benefit|join\ unihockey\ voucher\ benefits|try\ unihockey\ voucher\ benefit|try\ unihockey\ voucher\ benefits|book\ unihockey\ voucher\ benefit|book\ unihockey\ voucher\ benefits|reserve\ unihockey\ voucher\ benefit|reserve\ unihockey\ voucher\ benefits|schedule\ unihockey\ voucher\ benefit|schedule\ unihockey\ voucher\ benefits|attend\ unihockey\ voucher\ benefit|attend\ unihockey\ voucher\ benefits|unihockey\ voucher\ benefit\ \&\ prizes|unihockey\ voucher\ benefits\ \&\ prizes|unihockey\ voucher\ benefit\ \+\ prizes|unihockey\ voucher\ benefits\ \+\ prizes|unihockey\ voucher\ benefit\ \&\ gifts|unihockey\ voucher\ benefits\ \&\ gifts|unihockey\ voucher\ benefit\ \+\ gifts|unihockey\ voucher\ benefits\ \+\ gifts|unihockey\ voucher\ benefit\ \&\ treats|unihockey\ voucher\ benefits\ \&\ treats|unihockey\ voucher\ benefit\ \+\ treats|unihockey\ voucher\ benefits\ \+\ treats|〔unihockey\ voucher\ benefit〕|〔unihockey\ voucher\ benefits〕|『unihockey\ voucher\ benefit』|『unihockey\ voucher\ benefits』|unihockey\ voucher\ benefit_|unihockey\ voucher\ benefits_|unihockey\ voucher\ benefit>|unihockey\ voucher\ benefits>|our\ weekly\ unihockey\ voucher\ benefit|our\ weekly\ unihockey\ voucher\ benefits|our\ monthly\ unihockey\ voucher\ benefit|our\ monthly\ unihockey\ voucher\ benefits|unihockey\ voucher\ benefits\ of\ \$75|weekly\ unihockey\ voucher\ benefits\ package|unihockey\ voucher\ benefit\ for\ casual\ staff|unihockey\ voucher\ benefits\ for\ casual\ staff|unihockey\ voucher\ benefit\ for\ agency\ staff|unihockey\ voucher\ benefits\ for\ agency\ staff|unihockey\ voucher\ benefit\ for\ associates|unihockey\ voucher\ benefits\ for\ associates|unihockey\ voucher\ benefit\ for\ consultants|unihockey\ voucher\ benefits\ for\ consultants|unihockey\ voucher\ benefit\ for\ bar\ staff|unihockey\ voucher\ benefits\ for\ bar\ staff|unihockey\ voucher\ benefit\ for\ leadership|unihockey\ voucher\ benefits\ for\ leadership|unihockey\ voucher\ benefit\ for\ supervisors|unihockey\ voucher\ benefits\ for\ supervisors|unihockey\ voucher\ benefit\ of\ 200\ dollars|unihockey\ voucher\ benefits\ of\ 200\ dollars|unihockey\ voucher\ benefit\ for\ employees\ only|unihockey\ voucher\ benefits\ for\ employees\ only|unihockey\ voucher\ benefit\ up\ to\ \$50|unihockey\ voucher\ benefits\ up\ to\ \$50|unihockey\ voucher\ benefit\ \$50|unihockey\ voucher\ benefits\ \$50|unihockey\ voucher\ benefit\ \-\ free|unihockey\ voucher\ benefits\ \-\ free|unihockey\ voucher\ benefit\ starting\ now|unihockey\ voucher\ benefits\ starting\ now|unlimited\ unihockey\ voucher\ benefit|unlimited\ unihockey\ voucher\ benefits|unlimited\ unihockey\ voucher\ benefit\ program|full\ unihockey\ voucher\ benefit|full\ unihockey\ voucher\ benefits|full\ unihockey\ voucher\ benefit\ program|comprehensive\ unihockey\ voucher\ benefit|comprehensive\ unihockey\ voucher\ benefits|comprehensive\ unihockey\ voucher\ benefit\ program|onsite\ unihockey\ voucher\ benefit|onsite\ unihockey\ voucher\ benefits|onsite\ unihockey\ voucher\ benefit\ program|on\-site\ unihockey\ voucher\ benefit|on\-site\ unihockey\ voucher\ benefits|on\-site\ unihockey\ voucher\ benefit\ program|unihockey\ voucher\ benefit\ programme|unihockey\ voucher\ benefits\ programme|unihockey\ voucher\ benefit\ programmes|unihockey\ voucher\ benefit\ \(annual\)|unihockey\ voucher\ benefits\ \(annual\)|unihockey\ voucher\ benefit\ covered|unihockey\ voucher\ benefits\ covered|unihockey\ voucher\ benefit\ upon\ joining|unihockey\ voucher\ benefits\ upon\ joining|unihockey\ voucher\ benefit\ on\ joining|unihockey\ voucher\ benefit\ when\ you\ join|unihockey\ voucher\ benefit\ program:|unihockey\ voucher\ benefit\ program\?|unihockey\ voucher\ benefits\ program:|\*\*unihockey\ voucher\ benefit\ program\*\*|\*unihockey\ voucher\ benefit\ program\*|unihockey\ voucher\ benefit\ deals|unihockey\ voucher\ benefit\ offers|unihockey\ voucher\ benefits\ deals|unihockey\ voucher\ benefits\ offers|unihockey\ voucher\ benefit\ included\?|unihockey\ voucher\ benefits\ included\?|unihockey\ voucher\ benefit\ guaranteed|unihockey\ voucher\ benefits\ guaranteed|unihockey\ voucher\ benefit\ on\ us|unihockey\ voucher\ benefits\ on\ us|unihockey\ voucher\ benefit\ too|unihockey\ voucher\ benefits\ too|unihockey\ voucher\ benefit\ in\ pay|unihockey\ voucher\ benefits\ in\ pay|unihockey\ voucher\ benefit\ \(level\ 2\)|unihockey\ voucher\ benefits\ \(level\ 2\)|unihockey\ voucher\ benefit\ level\ 2|unihockey\ voucher\ benefits\ level\ 2|unihockey\ voucher\ benefit\ \(level\ 3\)|unihockey\ voucher\ benefit\ level\ 3|unihockey\ voucher\ benefit\ \(optional\)|unihockey\ voucher\ benefits\ \(optional\)|unihockey\ voucher\ benefit\ \(voluntary\)|unihockey\ voucher\ benefits\ \(voluntary\)|unihockey\ voucher\ benefit\ \(elective\)|unihockey\ voucher\ benefits\ \(elective\)|unihockey\ voucher\ benefit\ \(extra\)|unihockey\ voucher\ benefits\ \(extra\)|unihockey\ voucher\ benefit\ \(bonus\)|unihockey\ voucher\ benefits\ \(bonus\)|unihockey\ voucher\ benefit\ \(additional\)|unihockey\ voucher\ benefits\ \(additional\)|unihockey\ voucher\ benefit\ \(available\)|unihockey\ voucher\ benefits\ \(available\)|unihockey\ voucher\ benefit\ \(offered\)|unihockey\ voucher\ benefits\ \(offered\)|unihockey\ voucher\ benefit\ \(provided\)|unihockey\ voucher\ benefits\ \(provided\)|unihockey\ voucher\ benefit\ \(complimentary\)|unihockey\ voucher\ benefits\ \(complimentary\)|unihockey\ voucher\ benefit\ \(free\ of\ charge\)|unihockey\ voucher\ benefits\ \(free\ of\ charge\)|unihockey\ voucher\ benefit\ \(at\ no\ cost\)|unihockey\ voucher\ benefits\ \(at\ no\ cost\)|unihockey\ voucher\ benefit\ \(where\ applicable\)|unihockey\ voucher\ benefits\ \(where\ applicable\)|unihockey\ voucher\ benefit\ \(subject\ to\ availability\)|unihockey\ voucher\ benefits\ \(subject\ to\ availability\)|unihockey\ voucher\ benefit\ \(terms\ apply\)|unihockey\ voucher\ benefits\ \(terms\ apply\)|unihockey\ voucher\ benefit\ optional|unihockey\ voucher\ benefits\ optional|optional\ unihockey\ voucher\ benefit|optional\ unihockey\ voucher\ benefits|unihockey\ voucher\ optional\ benefit|unihockey\ voucher\ optional\ benefits|unihockey\ voucher\ benefit\ as\ an\ extra|unihockey\ voucher\ benefits\ as\ an\ extra|unihockey\ voucher\ benefit\ as\ a\ bonus|unihockey\ voucher\ benefits\ as\ a\ bonus|unihockey\ voucher\ benefit\ where\ applicable|unihockey\ voucher\ benefits\ where\ applicable|unihockey\ voucher\ benefit\ subject\ to\ availability|unihockey\ voucher\ benefits\ subject\ to\ availability|unihockey\ voucher\ benefit\ terms\ apply|unihockey\ voucher\ benefits\ terms\ apply|unihockey\ voucher\ benefit\ at\ no\ extra\ cost|unihockey\ voucher\ benefits\ at\ no\ extra\ cost|unihockey\ voucher\ benefit\ free\ of\ charge|unihockey\ voucher\ benefits\ free\ of\ charge|unihockey\ voucher\ benefit\ at\ no\ charge|unihockey\ voucher\ benefits\ at\ no\ charge|unihockey\ voucher\ benefit\ as\ part\ of\ compensation|unihockey\ voucher\ benefits\ as\ part\ of\ compensation|unihockey\ voucher\ benefit\ available\ now|unihockey\ voucher\ benefits\ available\ now|unihockey\ voucher\ benefit\ to\ employees|unihockey\ voucher\ benefits\ to\ employees|unihockey\ voucher\ benefit\ offering|unihockey\ voucher\ benefits\ offering|unihockey\ voucher\ benefit\ as\ well|unihockey\ voucher\ benefits\ as\ well|unihockey\ voucher\ benefit\ daily|unihockey\ voucher\ benefits\ daily|unihockey\ voucher\ benefit\ at\ work|unihockey\ voucher\ benefits\ at\ work|unihockey\ voucher\ benefit\ on\ site|unihockey\ voucher\ benefits\ on\ site|unihockey\ voucher\ benefit\ program\ at\ work|unihockey\ voucher\ benefit\ program\ on\ site|unihockey\ voucher\ benefit—included|unihockey\ voucher\ benefits—included|unihockey\ voucher\ benefit\ \&\ program|unihockey\ voucher\ benefits\ \&\ program|unihockey\ voucher\ benefit\ \(no\ cost\)|unihockey\ voucher\ benefits\ \(no\ cost\)|unihockey\ voucher\ benefit\ for\ the\ season|unihockey\ voucher\ benefits\ for\ the\ season|unihockey\ voucher\ benefit\ annual|unihockey\ voucher\ benefits\ annual|eligible\ for\ unihockey\ voucher\ benefit|eligible\ for\ unihockey\ voucher\ benefits|unihockey\ voucher\ benefit\ eligible|unihockey\ voucher\ benefits\ eligible|free\ unihockey\ voucher\ benefit\ \(optional\)|free\ unihockey\ voucher\ benefits\ \(optional\)|unihockey\ voucher\ benefit\ \(perk\)|unihockey\ voucher\ benefits\ \(perk\)|unihockey\ voucher\ benefit\ \(yearly\)|unihockey\ voucher\ benefits\ \(yearly\)|unihockey\ voucher\ benefit\ \(seasonal\)|unihockey\ voucher\ benefits\ \(seasonal\)|unihockey\ voucher\ benefit\ \(unlimited\)|unihockey\ voucher\ benefits\ \(unlimited\)|unihockey\ voucher\ benefit\ \(for\ all\)|unihockey\ voucher\ benefits\ \(for\ all\)|unihockey\ voucher\ benefit\ \(season\)|unihockey\ voucher\ benefits\ \(season\)|unihockey\ voucher\ benefit\ for\ cousin|unihockey\ voucher\ benefits\ for\ cousin|unihockey\ voucher\ benefit\ for\ son|unihockey\ voucher\ benefits\ for\ son|unihockey\ voucher\ benefit\ for\ daughter|unihockey\ voucher\ benefits\ for\ daughter|unihockey\ voucher\ benefit\ for\ brother|unihockey\ voucher\ benefits\ for\ brother|unihockey\ voucher\ benefit\ for\ sister|unihockey\ voucher\ benefits\ for\ sister|unihockey\ voucher\ benefit\ for\ husband|unihockey\ voucher\ benefits\ for\ husband|unihockey\ voucher\ benefit\ for\ wife|unihockey\ voucher\ benefits\ for\ wife|unihockey\ voucher\ benefit\ for\ niece|unihockey\ voucher\ benefits\ for\ niece|unihockey\ voucher\ benefit\ for\ nephew|unihockey\ voucher\ benefits\ for\ nephew|unihockey\ voucher\ benefit\ for\ uncle|unihockey\ voucher\ benefits\ for\ uncle|unihockey\ voucher\ benefit\ for\ aunt|unihockey\ voucher\ benefits\ for\ aunt|unihockey\ voucher\ benefit\ for\ grandchild|unihockey\ voucher\ benefits\ for\ grandchild|unihockey\ voucher\ benefit\ for\ sibling|unihockey\ voucher\ benefits\ for\ sibling|unihockey\ voucher\ benefit\ for\ parent|unihockey\ voucher\ benefits\ for\ parent|unihockey\ voucher\ benefit\ for\ mother|unihockey\ voucher\ benefits\ for\ mother|unihockey\ voucher\ benefit\ for\ father|unihockey\ voucher\ benefits\ for\ father|unihockey\ voucher\ benefit\ for\ child|unihockey\ voucher\ benefits\ for\ child|unihockey\ voucher\ benefit\ for\ spouse|unihockey\ voucher\ benefits\ for\ spouse|unihockey\ voucher\ benefit\ for\ partner|unihockey\ voucher\ benefits\ for\ partner|unihockey\ voucher\ benefit\ for\ dependent|unihockey\ voucher\ benefits\ for\ dependent|unihockey\ voucher\ benefit\ for\ retiree|unihockey\ voucher\ benefits\ for\ retiree|unihockey\ voucher\ benefit\ for\ veteran|unihockey\ voucher\ benefits\ for\ veteran|unihockey\ voucher\ benefit\ for\ senior|unihockey\ voucher\ benefits\ for\ senior|unihockey\ voucher\ benefit\ for\ grandparent|unihockey\ voucher\ benefits\ for\ grandparent|unihockey\ voucher\ benefit\ for\ toddler|unihockey\ voucher\ benefits\ for\ toddler|unihockey\ voucher\ benefit\ for\ infant|unihockey\ voucher\ benefits\ for\ infant|unihockey\ voucher\ benefit\ for\ baby|unihockey\ voucher\ benefits\ for\ baby|unihockey\ voucher\ benefit\ for\ teen|unihockey\ voucher\ benefits\ for\ teen|unihockey\ voucher\ benefit\ for\ teenager|unihockey\ voucher\ benefits\ for\ teenager|unihockey\ voucher\ benefit\ for\ adult|unihockey\ voucher\ benefits\ for\ adult|unihockey\ voucher\ benefit\ for\ woman|unihockey\ voucher\ benefits\ for\ woman|unihockey\ voucher\ benefit\ for\ man|unihockey\ voucher\ benefits\ for\ man|unihockey\ voucher\ benefit\ for\ girl|unihockey\ voucher\ benefits\ for\ girl|unihockey\ voucher\ benefit\ for\ boy|unihockey\ voucher\ benefits\ for\ boy|unihockey\ voucher\ benefit\ for\ your\ family|unihockey\ voucher\ benefits\ for\ your\ family|unihockey\ voucher\ benefit\ for\ family|unihockey\ voucher\ benefits\ for\ family|unihockey\ voucher\ benefit\ for\ your\ friends|unihockey\ voucher\ benefits\ for\ your\ friends|unihockey\ voucher\ benefit\ program\ included|unihockey\ voucher\ benefits\ program\ included|unihockey\ voucher\ benefit\ package\ included|unihockey\ voucher\ benefits\ package\ included|unihockey\ voucher\ benefit\ plan\ included|unihockey\ voucher\ benefits\ plan\ included|unihockey\ voucher\ benefit\ for\ coworkers|unihockey\ voucher\ benefits\ for\ coworkers|unihockey\ voucher\ benefit\ for\ co\-workers|unihockey\ voucher\ benefits\ for\ co\-workers|unihockey\ voucher\ benefit\ for\ coworker|unihockey\ voucher\ benefits\ for\ coworker|unihockey\ voucher\ benefit\ tomorrow|unihockey\ voucher\ benefits\ tomorrow|unihockey\ voucher\ benefit\ forever|unihockey\ voucher\ benefits\ forever|unihockey\ voucher\ benefit\ plus|unihockey\ voucher\ benefits\ plus|unihockey\ voucher\ benefit\ tonight|unihockey\ voucher\ benefits\ tonight|unihockey\ voucher\ benefit\ always|unihockey\ voucher\ benefits\ always|unihockey\ voucher\ benefit\ gym|unihockey\ voucher\ benefits\ gym|unihockey\ voucher\ benefit\ \(gym\)|unihockey\ voucher\ benefits\ \(gym\)|unihockey\ voucher\ benefit\ for\ friend|unihockey\ voucher\ benefits\ for\ friend|unihockey\ voucher\ benefit\ for\ friends|unihockey\ voucher\ benefits\ for\ friends|unihockey\ voucher\ benefit\ for\ grandma|unihockey\ voucher\ benefits\ for\ grandma|unihockey\ voucher\ benefit\ for\ grandpa|unihockey\ voucher\ benefits\ for\ grandpa|unihockey\ voucher\ benefit\ for\ roommate|unihockey\ voucher\ benefits\ for\ roommate|unihockey\ voucher\ benefit\ for\ boyfriend|unihockey\ voucher\ benefits\ for\ boyfriend|unihockey\ voucher\ benefit\ for\ girlfriend|unihockey\ voucher\ benefits\ for\ girlfriend|unihockey\ voucher\ benefit\ of\ \$650|unihockey\ voucher\ benefits\ of\ \$650|unihockey\ voucher\ benefit\ worth\ \$650|unihockey\ voucher\ benefits\ worth\ \$650|unihockey\ voucher\ benefit\ up\ to\ \$650|unihockey\ voucher\ benefits\ up\ to\ \$650|unihockey\ voucher\ benefit\ \$650|unihockey\ voucher\ benefits\ \$650|unihockey\ voucher\ benefit\ of\ \$750|unihockey\ voucher\ benefits\ of\ \$750|unihockey\ voucher\ benefit\ worth\ \$750|unihockey\ voucher\ benefits\ worth\ \$750|unihockey\ voucher\ benefit\ up\ to\ \$750|unihockey\ voucher\ benefits\ up\ to\ \$750|unihockey\ voucher\ benefit\ \$750|unihockey\ voucher\ benefits\ \$750|unihockey\ voucher\ benefit\ of\ \$850|unihockey\ voucher\ benefits\ of\ \$850|unihockey\ voucher\ benefit\ worth\ \$850|unihockey\ voucher\ benefits\ worth\ \$850|unihockey\ voucher\ benefit\ up\ to\ \$850|unihockey\ voucher\ benefits\ up\ to\ \$850|unihockey\ voucher\ benefit\ \$850|unihockey\ voucher\ benefits\ \$850|unihockey\ voucher\ benefit\ \(pool\)|unihockey\ voucher\ benefits\ \(pool\)|unihockey\ voucher\ benefit\ \(court\)|unihockey\ voucher\ benefits\ \(court\)|unihockey\ voucher\ benefit\ \(field\)|unihockey\ voucher\ benefits\ \(field\)|unihockey\ voucher\ benefit\ \(track\)|unihockey\ voucher\ benefits\ \(track\)|unihockey\ voucher\ benefit\ \(rink\)|unihockey\ voucher\ benefits\ \(rink\)|unihockey\ voucher\ benefit\ \(studio\)|unihockey\ voucher\ benefits\ \(studio\)|unihockey\ voucher\ benefit"|unihockey\ voucher\ benefits"|unihockey\ voucher\ benefit'|unihockey\ voucher\ benefits'|unihockey\ voucher\ benefit\]|unihockey\ voucher\ benefits\]|unihockey\ voucher\ benefit\}|unihockey\ voucher\ benefits\}|unihockey\ voucher\ benefit”|unihockey\ voucher\ benefits”|unihockey\ voucher\ benefit’|unihockey\ voucher\ benefits’|unihockey\ voucher\ benefit»|unihockey\ voucher\ benefits»|employer\ unihockey\ voucher\ benefit|employer\ unihockey\ voucher\ benefits|unihockey\ voucher\ benefit\ paid|unihockey\ voucher\ benefits\ paid|unihockey\ voucher\ benefit\ quarterly|unihockey\ voucher\ benefits\ quarterly|unihockey\ voucher\ benefit\ 2x\ a\ month|unihockey\ voucher\ benefits\ 2x\ a\ month|unihockey\ voucher\ benefit\ 2x\ per\ month|unihockey\ voucher\ benefits\ 2x\ per\ month|unihockey\ voucher\ benefit\ 2x\ monthly|unihockey\ voucher\ benefits\ 2x\ monthly|\-\ unihockey\ voucher\ benefit|\-\ unihockey\ voucher\ benefits|•\ unihockey\ voucher\ benefit|•\ unihockey\ voucher\ benefits|·\ unihockey\ voucher\ benefit|·\ unihockey\ voucher\ benefits|unihockey\ voucher\ benefit\ —|unihockey\ voucher\ benefits\ —|unihockey\ voucher\ benefit\ •|unihockey\ voucher\ benefits\ •|unihockey\ voucher\ benefit\ \(sauna\)|unihockey\ voucher\ benefits\ \(sauna\)|unihockey\ voucher\ benefit\ \(spa\)|unihockey\ voucher\ benefits\ \(spa\)|unihockey\ voucher\ benefit\ sauna|unihockey\ voucher\ benefits\ sauna|unihockey\ voucher\ benefit\ spa|unihockey\ voucher\ benefits\ spa|unihockey\ voucher\ benefit\ for\ pets|unihockey\ voucher\ benefits\ for\ pets|unihockey\ voucher\ benefit\ for\ pet|unihockey\ voucher\ benefits\ for\ pet|unihockey\ voucher\ benefit\ plus\ perks|unihockey\ voucher\ benefits\ plus\ perks|unihockey\ voucher\ benefit\ plus\ benefits|unihockey\ voucher\ benefits\ plus\ benefits|unihockey\ voucher\ benefit\ plus\ extras|unihockey\ voucher\ benefits\ plus\ extras|unihockey\ voucher\ benefit\ plus\ rewards|unihockey\ voucher\ benefits\ plus\ rewards|unihockey\ voucher\ benefit\ plus\ bonuses|unihockey\ voucher\ benefits\ plus\ bonuses|unihockey\ voucher\ benefit\ of\ \$450|unihockey\ voucher\ benefits\ of\ \$450|unihockey\ voucher\ benefit\ worth\ \$450|unihockey\ voucher\ benefits\ worth\ \$450|unihockey\ voucher\ benefit\ up\ to\ \$450|unihockey\ voucher\ benefits\ up\ to\ \$450|unihockey\ voucher\ benefit\ \$450|unihockey\ voucher\ benefits\ \$450|unihockey\ voucher\ benefit\ of\ \$550|unihockey\ voucher\ benefits\ of\ \$550|unihockey\ voucher\ benefit\ worth\ \$550|unihockey\ voucher\ benefits\ worth\ \$550|unihockey\ voucher\ benefit\ up\ to\ \$550|unihockey\ voucher\ benefits\ up\ to\ \$550|unihockey\ voucher\ benefit\ \$550|unihockey\ voucher\ benefits\ \$550|unihockey\ voucher\ benefit\ of\ \$350|unihockey\ voucher\ benefits\ of\ \$350|unihockey\ voucher\ benefit\ worth\ \$350|unihockey\ voucher\ benefits\ worth\ \$350|unihockey\ voucher\ benefit\ up\ to\ \$350|unihockey\ voucher\ benefits\ up\ to\ \$350|unihockey\ voucher\ benefit\ \$350|unihockey\ voucher\ benefits\ \$350|\$350\ unihockey\ voucher\ benefit|\$350\ unihockey\ voucher\ benefits|up\ to\ \$350\ unihockey\ voucher\ benefit|up\ to\ \$350\ unihockey\ voucher\ benefits|unihockey\ voucher\ benefit\ of\ \$1050|unihockey\ voucher\ benefits\ of\ \$1050|unihockey\ voucher\ benefit\ worth\ \$1050|unihockey\ voucher\ benefits\ worth\ \$1050|unihockey\ voucher\ benefit\ up\ to\ \$1050|unihockey\ voucher\ benefits\ up\ to\ \$1050|unihockey\ voucher\ benefit\ \$1050|unihockey\ voucher\ benefits\ \$1050|\$1050\ unihockey\ voucher\ benefit|\$1050\ unihockey\ voucher\ benefits|up\ to\ \$1050\ unihockey\ voucher\ benefit|up\ to\ \$1050\ unihockey\ voucher\ benefits|unihockey\ voucher\ benefit\ for\ dogs|unihockey\ voucher\ benefits\ for\ dogs|unihockey\ voucher\ benefit\ for\ cats|unihockey\ voucher\ benefits\ for\ cats|unihockey\ voucher\ benefit\ for\ pet\ owners|unihockey\ voucher\ benefits\ for\ pet\ owners|unihockey\ voucher\ benefit\ \(dogs\)|unihockey\ voucher\ benefits\ \(dogs\)|unihockey\ voucher\ benefit\ \(cats\)|unihockey\ voucher\ benefits\ \(cats\)|unihockey\ voucher\ benefit\ 3x\ a\ month|unihockey\ voucher\ benefits\ 3x\ a\ month|unihockey\ voucher\ benefit\ 3x\ per\ month|unihockey\ voucher\ benefits\ 3x\ per\ month|unihockey\ voucher\ benefit\ 3x\ monthly|unihockey\ voucher\ benefits\ 3x\ monthly|unihockey\ voucher\ benefit\ twice\ per\ month|unihockey\ voucher\ benefits\ twice\ per\ month|unihockey\ voucher\ benefit\ once\ per\ month|unihockey\ voucher\ benefits\ once\ per\ month|unihockey\ voucher\ benefit\ for\ teams|unihockey\ voucher\ benefits\ for\ teams|unihockey\ voucher\ benefit\ for\ the\ teams|unihockey\ voucher\ benefits\ for\ the\ teams|unihockey\ voucher\ benefit\ payment|unihockey\ voucher\ benefits\ payment|unihockey\ voucher\ benefit\ payments|unihockey\ voucher\ benefits\ payments|unihockey\ voucher\ benefit\ contribution|unihockey\ voucher\ benefits\ contribution|unihockey\ voucher\ benefit\ contributions|unihockey\ voucher\ benefits\ contributions|unihockey\ voucher\ benefit\ program\ \$400|unihockey\ voucher\ benefits\ program\ \$400|unihockey\ voucher\ benefit\ package\ \$400|unihockey\ voucher\ benefits\ package\ \$400|unihockey\ voucher\ benefit\ plan\ \$400|unihockey\ voucher\ benefits\ plan\ \$400|unihockey\ voucher\ benefit\ program\ worth\ \$400|unihockey\ voucher\ benefits\ program\ worth\ \$400|unihockey\ voucher\ benefit\ package\ worth\ \$400|unihockey\ voucher\ benefits\ package\ worth\ \$400|free\ unihockey\ voucher\ benefit\ \$400|free\ unihockey\ voucher\ benefits\ \$400|unihockey\ voucher\ benefit\ for\ staff\?|unihockey\ voucher\ benefits\ for\ staff\?|unihockey\ voucher\ benefit\ for\ employees\?|unihockey\ voucher\ benefits\ for\ employees\?|unihockey\ voucher\ benefit\ for\ staff:|unihockey\ voucher\ benefits\ for\ staff:|unihockey\ voucher\ benefit\ for\ employees:|unihockey\ voucher\ benefits\ for\ employees:|unihockey\ voucher\ benefit\ for\ team\?|unihockey\ voucher\ benefits\ for\ team\?|unihockey\ voucher\ benefit\ for\ teams\?|unihockey\ voucher\ benefits\ for\ teams\?|unihockey\ voucher\ benefits\ for\ directors|unihockey\ voucher\ benefits\ on\ joining|the\ unihockey\ voucher\ benefits\ for\ employees|unihockey\ voucher\ benefits\ package\ provided|unihockey\ voucher\ benefits\ for\ gig\ workers|unihockey\ voucher\ benefits\ worth\ \$200|unihockey\ voucher\ benefits\ program\ on\ site|unihockey\ voucher\ benefit\ \$250|unihockey\ voucher\ benefit\ for\ ferrets|unihockey\ voucher\ benefits\ for\ ferrets|unihockey\ voucher\ benefit\ administration|unihockey\ voucher\ benefits\ administration|unihockey\ voucher\ benefit\ provided\ monthly|unihockey\ voucher\ benefits\ provided\ monthly|unihockey\ voucher\ benefits\ for\ nurses|unihockey\ voucher\ benefits\ for\ drivers|unihockey\ voucher\ benefit\ for\ all\ nurses|unihockey\ voucher\ benefits\ for\ all\ nurses|unihockey\ voucher\ benefit\ of\ \$12345|unihockey\ voucher\ benefits\ of\ \$12345|unihockey\ voucher\ benefit\ worth\ \$12345|unihockey\ voucher\ benefits\ worth\ \$12345|unihockey\ voucher\ benefit\ up\ to\ \$12345|unihockey\ voucher\ benefits\ up\ to\ \$12345|unihockey\ voucher\ benefit\ \$12345|unihockey\ voucher\ benefits\ \$12345|\$12345\ unihockey\ voucher\ benefit|\$12345\ unihockey\ voucher\ benefits|up\ to\ \$12345\ unihockey\ voucher\ benefit|up\ to\ \$12345\ unihockey\ voucher\ benefits|a\ unihockey\-voucher\-benefits|a\ unihockey\-voucher\-benefit\ program|a\ unihockey\-voucher\-benefits\ program|a\ unihockey\-voucher\-benefit\ plan|a\ unihockey\-voucher\-benefits\ plan|a\ unihockey\-voucher\-benefit\ package|a\ unihockey\-voucher\-benefits\ package|the\ unihockey\-voucher\-benefit\ program|the\ unihockey\-voucher\-benefits\ program|the\ unihockey\-voucher\-benefit\ plan|the\ unihockey\-voucher\-benefits\ plan|the\ unihockey\-voucher\-benefit\ package|the\ unihockey\-voucher\-benefits\ package|complimentary\ unihockey\ voucher\ benefit\ for\ volunteers|complimentary\ unihockey\ voucher\ benefits\ for\ volunteers|complimentary\ unihockey\ voucher\ benefit\ for\ dependents|complimentary\ unihockey\ voucher\ benefits\ for\ dependents|complimentary\ unihockey\ voucher\ benefit\ for\ staff|complimentary\ unihockey\ voucher\ benefits\ for\ staff|complimentary\ unihockey\ voucher\ benefit\ for\ employees|complimentary\ unihockey\ voucher\ benefits\ for\ employees|complimentary\ unihockey\-voucher\-benefit|complimentary\ unihockey\-voucher\-benefits|yearly\ unihockey\ voucher\ benefit\ for\ volunteers|yearly\ unihockey\ voucher\ benefits\ for\ volunteers|yearly\ unihockey\ voucher\ benefit\ for\ dependents|yearly\ unihockey\ voucher\ benefits\ for\ dependents|yearly\ unihockey\ voucher\ benefit\ for\ staff|yearly\ unihockey\ voucher\ benefits\ for\ staff|yearly\ unihockey\ voucher\ benefit\ for\ employees|yearly\ unihockey\ voucher\ benefits\ for\ employees|yearly\ unihockey\-voucher\-benefit|yearly\ unihockey\-voucher\-benefits|unihockey\ voucher\ benefit\ for\ all\ volunteers|unihockey\ voucher\ benefits\ for\ all\ volunteers|unihockey\ voucher\ benefit\ for\ all\ dependents|unihockey\ voucher\ benefits\ for\ all\ dependents|unihockey\ voucher\ benefit\ program\ for\ volunteers|unihockey\ voucher\ benefits\ program\ for\ volunteers|unihockey\ voucher\ benefit\ program\ for\ dependents|unihockey\ voucher\ benefits\ program\ for\ dependents|unihockey\ voucher\ benefit\ plan\ for\ volunteers|unihockey\ voucher\ benefits\ plan\ for\ volunteers|unihockey\ voucher\ benefit\ plan\ for\ dependents|unihockey\ voucher\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
