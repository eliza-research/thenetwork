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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:lindy\ pass\ benefit|lindy\ pass\ benefit\ program|lindy\ pass\ provided\ benefit|lindy\ pass\ allowance\ benefit|lindy\ pass\ stipend\ benefit|lindy\ pass\ coverage\ benefit|lindy\ pass\ perk\ benefit\ program|lindy\ pass\ access\ benefit\ program|lindy\ pass\ benefit\ provided|employee\ lindy\ pass\ benefit|lindy\ pass\ benefit\ program\ provided|lindy\ pass\ benefits|lindy\ pass\ benefit\ included|lindy\ pass\ benefit\ package|includes\ lindy\ pass\ benefit|free\ lindy\ pass\ benefit|lindy\ pass\ benefit\-program|lindy\-pass\ benefit\-program|lindy\ pass\ benefit\ plan|lindy\ pass\ benefit\ offered|lindy\ pass\ benefits\ program|lindy\ pass\-benefit|lindy\-pass\ benefit|lindy\-pass\-benefit|lindy\ pass\-benefit\ program|lindy\ pass\ benefits\ package|employee\ lindy\ pass\ benefits|lindy\ pass\ benefits\ included|lindy\-pass\ benefits|lindy\ pass\ benefits\ plan|lindy\ pass\ benefits\ offered|includes\ lindy\ pass\ benefits|free\ lindy\ pass\ benefits|a\ lindy\ pass\ benefit|the\ lindy\ pass\ benefit|\(lindy\ pass\ benefit\)|lindy\ pass\ benefit\?|lindy\ pass\ benefit:|lindy\ pass\ benefits\ program\ provided|lindy–pass\ benefit|a\ lindy\ pass\ benefits|the\ lindy\ pass\ benefits|free\ lindy\ pass\ benefits\ program|includes\ lindy\ pass\ benefit\ program|free\ lindy\ pass\ benefit\ program|lindy\ pass\ benefit\ available|lindy\ pass\ benefits\ available|employee\ lindy\ pass\ benefits\ program|our\ lindy\ pass\ benefit|with\ lindy\ pass\ benefit|lindy\ pass–benefit|lindy\ pass\ benefit\ for\ employees|lindy\ pass\ benefits\ for\ employees|lindy\ pass\ benefit\ for\ all\ employees|lindy\ pass\ benefits\ for\ all\ employees|lindy\ pass\ benefit\ for\ staff|lindy\ pass\ benefits\ for\ staff|lindy\ pass\ benefit\ for\ all\ staff|lindy\ pass\ benefits\ for\ all\ staff|lindy—pass\ benefit|lindy\ pass—benefit|lindy—pass\ benefits|lindy\ pass—benefits|lindy–pass\ benefits|lindy\ pass–benefits|lindy\ pass\-benefits|lindy\-pass\-benefits|lindy\ pass\-benefits\ program|lindy\-pass\ benefits\ program|lindy\-pass\ benefit\ program|lindy\-pass\ benefit\ plan|lindy\-pass\ benefits\ plan|lindy\ pass\ benefit\ programs|lindy\ pass\ benefits\ programs|lindy\ pass\ benefits\-program|lindy–pass\ benefit\ program|lindy—pass\ benefit\ program|a\ lindy\ pass\ benefit\ program|the\ lindy\ pass\ benefit\ program|a\ lindy\ pass\ benefits\ program|lindy–pass–benefit|lindy–pass–benefits|lindy—pass—benefit|lindy\ pass\ benefit\ for\ team|lindy\ pass\ benefits\ for\ team|lindy\ pass\ benefit\ for\ the\ team|lindy\ pass\ benefits\ for\ the\ team|including\ lindy\ pass\ benefit|including\ lindy\ pass\ benefits|includes\ a\ lindy\ pass\ benefit|includes\ the\ lindy\ pass\ benefit|including\ a\ lindy\ pass\ benefit|including\ the\ lindy\ pass\ benefit|your\ lindy\ pass\ benefit|lindy\ pass\ benefit\ packages|lindy\ pass\ benefit\ plans|lindy\ pass\ benefits\ packages|lindy\ pass\ benefits\ plans|lindy\ pass\ benefit\ for\ everyone|lindy\ pass\ benefits\ for\ everyone|lindy\ pass\ benefit\ for\ members|lindy\ pass\ benefit\ for\ workers|lindy—pass—benefits|lindy\ pass\ benefit\ for\ team\ members|lindy\ pass\ benefits\ for\ team\ members|lindy\ pass\ benefit\ for\ the\ team\ members|lindy\ pass\ benefits\ for\ the\ team\ members|lindy\ pass\ benefit\ for\ all\ team\ members|lindy\ pass\ benefit\ for\ colleagues|lindy\ pass\ benefits\ for\ colleagues|lindy\ pass\ benefit\ for\ teammates|lindy\ pass\ benefits\ for\ teammates|lindy\ pass\ benefits\ for\ workers|lindy\ pass\ benefit\ for\ all\ workers|lindy\ pass\ benefit\ for\ personnel|lindy\ pass\ benefits\ for\ personnel|lindy\ pass\ benefits\ for\ all\ workers|lindy\ pass\ benefits\ for\ all\ team\ members|lindy\ pass\ benefit\ for\ all\ colleagues|lindy\ pass\ benefits\ for\ all\ colleagues|lindy\ pass\ benefit\ for\ all\ teammates|lindy\ pass\ benefits\ for\ all\ teammates|lindy\ pass\ benefit\ for\ all\ personnel|lindy\ pass\ benefits\ for\ all\ personnel|lindy\ pass\ benefits\ for\ all\ members|lindy\ pass\ benefit\ for\ all\ members|lindy\ pass\ benefit\ program\ for\ employees|lindy\ pass\ benefits\ program\ for\ employees|lindy\ pass\ benefit\ plan\ for\ staff|lindy\ pass\ benefits\ plan\ for\ staff|lindy\ pass\ benefit\ program\ for\ staff|lindy\ pass\ benefit\ plan\ for\ employees|lindy\ pass\ benefits\ program\ for\ staff|lindy\ pass\ benefits\ plan\ for\ employees|lindy\ pass\ benefit\ for\ our\ staff|lindy\ pass\ benefits\ for\ our\ staff|lindy\ pass\ benefit\ for\ our\ team|lindy\ pass\ benefits\ for\ our\ team|lindy\ pass\ benefit\ for\ our\ employees|employee\ lindy\ pass\ benefit\ program|employee\ lindy\ pass\ benefit\ plan|employees\ lindy\ pass\ benefit\ program|staff\ lindy\ pass\ benefit\ program|monthly\ lindy\ pass\ benefit|monthly\ lindy\ pass\ benefits|monthly\ lindy\ pass\ benefit\ program|monthly\ lindy\ pass\ benefits\ program|monthly\ lindy\ pass\ benefit\ plan|monthly\ lindy\ pass\ benefits\ plan|free\ lindy\ pass\ benefit\ plan|free\ lindy\ pass\ benefits\ plan|lindy\ pass\ benefit\ plan\ provided|lindy\ pass\ benefits\ plan\ provided|lindy\ pass\ benefit\ package\ provided|our\ lindy\ pass\ benefits|lindy\-pass\ benefit\ for\ staff|lindy\-pass\ benefits\ for\ staff|lindy\-pass\ benefit\ for\ employees|lindy\-pass\ benefit\ for\ team|lindy\-pass\ benefit\ for\ all\ employees|lindy\-pass\ benefit\ for\ all\ staff|lindy\ pass\ benefit\ for\ contractors|lindy\ pass\ benefits\ for\ contractors|lindy\ pass\ benefit\ scheme|lindy\ pass\ benefits\ scheme|a\ lindy\-pass\-benefit|a\ lindy\-pass\ benefit|a\ lindy\ pass\-benefit|the\ lindy\-pass\-benefit|the\ lindy\-pass\ benefits|the\ lindy\ pass\-benefits|the\ lindy\-pass\-benefits|lindy\-pass\ benefits\ programs|lindy\-pass\-benefits\ programs|lindy\ pass\-benefits\ programs|annual\ lindy\ pass\ benefit|annual\ lindy\ pass\ benefits|annual\ lindy\ pass\ benefit\ program|annual\ lindy\ pass\ benefit\ plan|lindy\ pass\ benefit\ for\ interns|lindy\ pass\ benefits\ for\ interns|lindy\ pass\ benefit\ program\ for\ interns|generous\ lindy\ pass\ benefit|generous\ lindy\ pass\ benefits|lindy\ pass\ benefit\ for\ you|lindy\ pass\ benefits\ for\ you|with\ a\ lindy\ pass\ benefit|with\ a\ lindy\ pass\ benefits|lindy\ pass\ benefit\ program\ for\ team|lindy\ pass\ benefits\ program\ for\ team|lindy\ pass\ benefit\ plan\ for\ team|lindy\ pass\ benefits\ plan\ for\ team|lindy\ pass\ benefit\ program\ for\ the\ team|lindy\ pass\ benefit\ plan\ for\ the\ team|lindy\ pass\ benefit\ program\ for\ our\ team|lindy\ pass\ benefit\ plan\ for\ our\ team|lindy\ pass\ benefit\ package\ for\ team|lindy\ pass\ benefits\ package\ for\ team|lindy\ pass\ benefit\ programs\ for\ team|lindy\ pass\ benefit\ plans\ for\ team|lindy\ pass\ benefit\ for\ new\ hires|lindy\ pass\ benefits\ for\ new\ hires|lindy\ pass\ benefit\ program\ for\ new\ hires|quarterly\ lindy\ pass\ benefit|quarterly\ lindy\ pass\ benefits|quarterly\ lindy\ pass\ benefit\ program|quarterly\ lindy\ pass\ benefit\ plan|lindy\ passs\ benefit|lindy\ passs\ benefits|lindy\ pass\ benefit\ monthly|lindy\ pass\ benefits\ monthly|wellness\ lindy\ pass\ benefit|lindy\ pass\ benefit\.\.\.|lindy\ pass\ benefit\ program\ for\ all\ employees|lindy\ pass\ benefit\ plan\ for\ all\ staff|lindy\ pass\ benefit\ package\ for\ employees|lindy\ pass\ benefit\ program\ for\ contractors|lindy\ pass\ benefit\ scheme\ for\ employees|lindy\ pass\ benefit\ available\ for\ employees|lindy\ pass\ benefit\ included\ for\ staff|lindy\ pass\ benefit\ stipend|lindy\ pass\ benefit\ of\ \$100|lindy\ pass\ benefits\ program\ for\ all\ employees|lindy\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ lindy\ pass\ benefit|free\ monthly\ lindy\ pass\ benefits|monthly\ free\ lindy\ pass\ benefit|free\ weekly\ lindy\ pass\ benefit|free\ annual\ lindy\ pass\ benefit|free\ quarterly\ lindy\ pass\ benefit|weekly\ lindy\ pass\ benefit|weekly\ lindy\ pass\ benefits|daily\ lindy\ pass\ benefit|daily\ lindy\ pass\ benefits|generous\ lindy\ pass\ benefit\ program|generous\ lindy\ pass\ benefits\ program|generous\ lindy\ pass\ benefit\ plan|generous\ lindy\ pass\ benefit\ package|monthly\ lindy\ pass\ benefit\ package|monthly\ lindy\ pass\ benefits\ package|annual\ lindy\ pass\ benefit\ package|quarterly\ lindy\ pass\ benefit\ package|weekly\ lindy\ pass\ benefit\ package|monthly\ lindy\ pass\ stipend\ benefit|lindy\ pass\ benefit\ entitlement|lindy\ pass\ benefits\ entitlement|lindy\ pass\ benefit\ offer|lindy\ pass\ benefits\ offer|lindy\ pass\ benefit\ perk|lindy\ pass\ benefits\ perk|lindy\ pass\ benefit\ available\ for\ staff|lindy\ pass\ benefit\ \(included\)|lindy\ pass\ benefits\ \(included\)|free\ lindy\ pass\ benefit\ for\ staff|free\ lindy\ pass\ benefits\ for\ staff|free\ lindy\ pass\ benefit\ for\ employees|free\ lindy\ pass\ benefits\ for\ employees|free\ lindy\ pass\ benefit\ for\ team|free\ lindy\ pass\ benefit\ for\ all\ staff|free\ lindy\ pass\ benefit\ for\ our\ staff|free\ lindy\ pass\ benefit\ for\ our\ team|our\ lindy\ pass\ benefit\ program|our\ lindy\ pass\ benefits\ program|our\ lindy\ pass\ benefit\ plan|our\ lindy\ pass\ benefits\ plan|our\ lindy\ pass\ benefit\ package|our\ lindy\ pass\ benefits\ package|your\ lindy\ pass\ benefit\ program|your\ lindy\ pass\ benefit\ plan|lindy\ pass\ benefit\ for\ remote\ staff|lindy\ pass\ benefits\ for\ remote\ staff|lindy\ pass\ benefit\ for\ remote\ employees|lindy\ pass\ benefits\ for\ remote\ employees|lindy\ pass\ benefit\ for\ remote\ team|lindy\ pass\ benefit\ for\ remote\ workers|lindy\ pass\ benefit\ for\ remote\ team\ members|remote\ lindy\ pass\ benefit|remote\ lindy\ pass\ benefits|remote\ lindy\ pass\ benefit\ program|lindy\ pass\ benefit\ for\ hybrid\ staff|lindy\ pass\ benefit\ for\ hybrid\ employees|hybrid\ lindy\ pass\ benefit|lindy\ pass\ benefit\ for\ on\-site\ staff|staff\ lindy\ pass\ benefit|staff\ lindy\ pass\ benefits|lindy\ pass\ benefit\ schemes|lindy\ pass\ benefits\ schemes|lindy\ pass\ benefit\ of\ \$50|lindy\ pass\ benefits\ of\ \$50|lindy\ pass\ benefit\ of\ \$25|lindy\ pass\ benefit\ of\ \$200|monthly\ free\ lindy\ pass\ benefits|free\ monthly\ lindy\ pass\ benefit\ program|with\ lindy\ pass\ benefits|with\ the\ lindy\ pass\ benefit|with\ the\ lindy\ pass\ benefits|our\ lindy\ pass\ benefit\ for\ staff|our\ lindy\ pass\ benefits\ for\ staff|our\ lindy\ pass\ benefit\ for\ employees|our\ lindy\ pass\ benefit\ for\ team|your\ lindy\ pass\ benefit\ for\ staff|lindy\ pass\ benefits\ provided|lindy\ pass\ benefit\ provided\ for\ staff|weekly\ lindy\ pass\ benefit\ program|weekly\ lindy\ pass\ benefits\ program|weekly\ lindy\ pass\ benefit\ plan|daily\ lindy\ pass\ benefit\ program|lindy\ pass\ benefit\ for\ part\-timers|lindy\ pass\ benefits\ for\ part\-timers|lindy\ pass\ benefit\ for\ part\-time\ staff|lindy\ pass\ benefit\ for\ full\-time\ staff|complimentary\ lindy\ pass\ benefit|complimentary\ lindy\ pass\ benefits|lindy\ pass\ benefit\ for\ vendors|lindy\ pass\ benefits\ for\ vendors|lindy\ pass\ benefit\ onsite|lindy\ pass\ benefits\ onsite|lindy\ pass\ benefit\ on\-site|lindy\ pass\ benefit\ for\ seasonal\ staff|lindy\ pass\ benefits\ for\ seasonal\ staff|lindy\ pass\ benefit\ for\ temporary\ staff|lindy\ pass\ benefits\ for\ temporary\ staff|lindy\ pass\ benefit\ for\ contract\ staff|lindy\ pass\ benefits\ for\ contract\ staff|lindy\ pass\ benefits\ for\ on\-site\ staff|lindy\ pass\ benefits\ for\ on\-site\ employees|lindy\ pass\ benefits\ for\ hybrid\ staff|lindy\ pass\ benefits\ for\ hybrid\ employees|lindy\ pass\ benefit\ for\ hybrid\ team|lindy\ pass\ benefits\ for\ hybrid\ team|lindy\ pass\ benefits\ for\ remote\ workers|lindy\ pass\ benefit\ for\ on\-site\ team|lindy\ pass\ benefits\ for\ on\-site\ team|lindy\ pass\ benefit\ for\ on\-site\ workers|lindy\ pass\ benefits\ for\ on\-site\ workers|lindy\ pass\ benefit\ included\ for\ everyone|lindy\ pass\ benefits\ included\ for\ everyone|lindy\ pass\ benefit\ \(free\)|lindy\ pass\ benefits\ \(free\)|lindy\ pass\ benefit\ for\ seasonal\ employees|lindy\ pass\ benefit\ for\ temporary\ employees|seasonal\ lindy\ pass\ benefit|temporary\ lindy\ pass\ benefit|lindy\ pass\ benefit\ for\ seasonal\ workers|lindy\ pass\ benefits\ for\ seasonal\ workers|lindy\ pass\ benefit\ for\ contract\ workers|lindy\ pass\ benefits\ for\ contract\ workers|lindy\ pass\ benefit\ for\ hybrid\ workers|lindy\ pass\ benefits\ for\ hybrid\ workers|lindy\ pass\ benefit\ options|lindy\ pass\ benefits\ options|lindy\ pass\ benefit\ option|lindy\ pass\ benefit\ for\ volunteers|lindy\ pass\ benefits\ for\ volunteers|lindy\ pass\ benefits\?|lindy\ pass\ benefits:|lindy\ pass\ benefits\.|lindy\ pass\ benefits!|lindy\ pass\ benefits\)|lindy\ pass\ benefit\ included\ for\ all|employees\ lindy\ pass\ benefit|employees\ lindy\ pass\ benefits|a\ lindy\ pass\ benefit\ for\ employees|a\ lindy\ pass\ benefit\ for\ staff|the\ lindy\ pass\ benefit\ for\ employees|the\ lindy\ pass\ benefit\ for\ staff|lindy\ pass\ benefit\ for\ the\ whole\ team|lindy\ pass\ benefits\ for\ the\ whole\ team|lindy\ pass\ benefit\ for\ everybody|lindy\ pass\ benefits\ for\ everybody|paid\ lindy\ pass\ benefit|paid\ lindy\ pass\ benefits|lindy\ pass\ benefit\ reimbursement|lindy\ pass\ benefits\ reimbursement|lindy\ pass\ benefit\ for\ new\ staff|lindy\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ lindy\ pass\ benefit|includes\ generous\ lindy\ pass\ benefit|lindy\ pass\ benefit\ for\ new\ employees|lindy\ pass\ benefits\ for\ new\ employees|lindy\ pass\ benefit\ for\ all|lindy\ pass\ benefits\ for\ all|lindy\ pass\ benefit\ for\ the\ staff|lindy\ pass\ benefits\ for\ the\ staff|lindy\ pass\ benefit\ for\ the\ employees|lindy\ pass\ benefits\ for\ the\ employees|lindy\ pass\ benefit\ for\ people|lindy\ pass\ benefits\ for\ people|lindy\ pass\ benefit\ for\ the\ office|lindy\ pass\ benefits\ for\ the\ office|offers\ lindy\ pass\ benefit|offers\ lindy\ pass\ benefits|lindy\ pass\ benefit\ at\ no\ cost|lindy\ pass\ benefits\ at\ no\ cost|lindy\ pass\ benefit\ annually|lindy\ pass\ benefits\ annually|lindy\ pass\ benefit\ yearly|lindy\ pass\ benefits\ yearly|lindy\ pass\ benefit\ for\ staff\ members|lindy\ pass\ benefits\ for\ staff\ members|lindy\ pass\ benefit\ of\ \$75|lindy\ pass\ benefit\ of\ \$150|lindy\ pass\ benefit\ of\ \$1000|yearly\ lindy\ pass\ benefit|yearly\ lindy\ pass\ benefits|we\ offer\ a\ lindy\ pass\ benefit|we\ offer\ lindy\ pass\ benefit|lindy\ pass\ benefit\ applies|lindy\ pass\ benefits\ apply|lindy\ pass\ benefit\ eligibility|lindy\ pass\ benefits\ eligibility|lindy\ pass\ benefit\ for\ freelancers|lindy\ pass\ benefits\ for\ freelancers|lindy\ pass\ benefit\ for\ gig\ workers|lindy\ pass\ benefit\ for\ shift\ workers|lindy\ pass\ benefit\ for\ night\ staff|lindy\ pass\ benefit\ for\ weekend\ staff|lindy\ pass\ benefit\ for\ hourly\ staff|lindy\ pass\ benefit\ for\ managers|lindy\ pass\ benefit\ for\ directors|lindy\ pass\ benefit\ for\ drivers|lindy\ pass\ benefit\ for\ nurses|lindy\ pass\ benefit\ for\ trainees|lindy\ pass\ benefit\ for\ part\-time\ workers|lindy\ pass\ benefits\ for\ part\-time\ workers|lindy\ pass\ benefit\ for\ full\-time\ workers|lindy\ pass\ benefits\ for\ full\-time\ workers|lindy\ pass\ benefit\ for\ our\ contractors|lindy\ pass\ benefits\ for\ our\ contractors|lindy\ pass\ benefit\ of\ \$250|lindy\ pass\ benefit\ of\ \$300|lindy\ pass\ benefit\ worth\ \$100|lindy\ pass\ benefit\ worth\ \$500|lindy\ pass\ benefit\ up\ to\ \$100|lindy\ pass\ benefits\ up\ to\ \$100|lindy\ pass\ benefit\ \(monthly\)|lindy\ pass\ benefits\ \(monthly\)|lindy\ pass\ benefit\ \(remote\)|lindy\ pass\ benefit\ \(for\ employees\)|lindy\ pass\ benefit\ subsidy|lindy\ pass\ benefit\ discount|lindy\ pass\ benefit\ voucher|subsidized\ lindy\ pass\ benefit|subsidized\ lindy\ pass\ benefits|company\ lindy\ pass\ benefit|company\ lindy\ pass\ benefits|lindy\ pass\ benefit\ –\ program|lindy\ pass\ benefit\ –\ included|lindy\ pass\ benefit!!|lindy\ pass\ benefits!!|lindy\ pass\ benefit!\?|lindy\ pass\ benefit\ for\ students|lindy\ pass\ benefits\ for\ students|lindy\ pass\ benefit\ for\ learners|lindy\ pass\ benefits\ for\ learners|lindy\ pass\ benefit\ for\ pupils|lindy\ pass\ benefit\ for\ teachers|lindy\ pass\ benefit\ for\ parents|lindy\ pass\ benefit\ for\ graduates|lindy\ pass\ benefit\ for\ alumni|lindy\ pass\ benefit\ for\ a\ student|student\ lindy\ pass\ benefit|student\ lindy\ pass\ benefits|lindy\ pass\ benefit\ credit|lindy\ pass\ benefits\ credit|lindy\ pass\ benefit\ credits|lindy\ pass\ benefit\ worth\ \$250|lindy\ pass\ benefits\ worth\ \$250|lindy\ pass\ benefit\ worth\ \$50|lindy\ pass\ benefit\ worth\ \$200|lindy\ pass\ benefit\ worth\ \$75|lindy\ pass\ benefit\ worth\ \$150|lindy\ pass\ benefit\ of\ \$500|lindy\ pass\ benefits\ of\ \$500|lindy\ pass\ benefit\ up\ to\ \$250|lindy\ pass\ benefits\ up\ to\ \$250|lindy\ pass\ benefit\ allowance|lindy\ pass\ benefits\ allowance|lindy\ pass\ benefit\ cashback|lindy\ pass\ benefit\ rebate|lindy\ pass\ benefit\ refund|lindy\ pass\ benefit\-programs|lindy\ pass\ benefits\-programs|lindy\ pass\ benefit\-plans|lindy\ pass\ benefit\-packages|lindy\ pass\ benefit–program|lindy\ pass\ benefit–programs|lindy\ pass\ benefit–plan|lindy\ pass\ benefit–plans|lindy\ pass\ benefit–package|lindy\ pass\ benefit–packages|lindy\ pass\ benefits–program|lindy\ pass\ benefits–programs|lindy\ pass\ benefit—program|lindy\ pass\ benefit—programs|lindy\ pass\ benefit—plan|lindy\ pass\ benefit—package|lindy\ pass\ benefit\ \(staff\)|lindy\ pass\ benefits\ \(staff\)|lindy\ pass\ benefit\ \(employees\)|lindy\ pass\ benefit\ \(team\)|lindy\ pass\ benefit\ \(all\ staff\)|lindy\ pass\ benefit\ \(everyone\)|lindy\ pass\ benefit\ \(for\ staff\)|no\ lindy\ pass\ benefit|no\ lindy\ pass\ benefits|lindy\ pass\ benefit\ policy|lindy\ pass\ benefits\ policy|lindy\ pass\ benefit\ policies|lindy\ pass\ benefits–plan|lindy\ pass\ benefits–plans|lindy\ pass\ benefits–package|lindy\ pass\ benefits–packages|lindy\ pass\ benefits—program|lindy\ pass\ benefits—programs|lindy\ pass\ benefits—plan|lindy\ pass\ benefits—plans|lindy\ pass\ benefits—package|lindy\ pass\ benefits—packages|lindy\ pass\ benefit—plans|lindy\ pass\ benefit—packages|lindy\ pass\ benefit\-perk|lindy\ pass\ benefit\-perks|lindy\ pass\ benefits\-perk|lindy\ pass\ benefit\-scheme|lindy\ pass\ benefit\-schemes|lindy\ pass\ benefit\-option|lindy\ pass\ benefit\-options|lindy\ pass\ benefit\-policy|lindy\ pass\ benefit\-policies|lindy\ pass\ benefit\-entitlement|lindy\ pass\ benefit\-reimbursement|lindy\ pass\ benefit\-stipend|lindy\ pass\ benefit\-allowance|a\ lindy\ pass\ benefit\ plan|a\ lindy\ pass\ benefit\ plans|a\ lindy\ pass\ benefit\ package|a\ lindy\ pass\ benefit\ packages|a\ lindy\ pass\ benefits\ plan|a\ lindy\ pass\ benefits\ package|a\ lindy\ pass\ benefit\ perk|a\ lindy\ pass\ benefit\ scheme|a\ lindy\ pass\ benefit\ policy|the\ lindy\ pass\ benefit\ plan|the\ lindy\ pass\ benefit\ package|the\ lindy\ pass\ benefits\ plan|the\ lindy\ pass\ benefits\ package|the\ lindy\ pass\ benefit\ perk|the\ lindy\ pass\ benefit\ scheme|lindy\ pass\ benefit\ today|lindy\ pass\ benefits\ today|lindy\ pass\ benefit\ now|lindy\ pass\ benefits\ now|lindy\ pass\ benefit\ plan\ today|lindy\ pass\ benefit\ program\ today|lindy\ pass\ benefit\ of\ \$400|lindy\ pass\ benefits\ of\ \$400|lindy\ pass\ benefit\ worth\ \$400|lindy\ pass\ benefits\ worth\ \$400|lindy\ pass\ benefit\ up\ to\ \$400|lindy\ pass\ benefits\ up\ to\ \$400|lindy\ pass\ benefit\ of\ \$600|lindy\ pass\ benefits\ of\ \$600|lindy\ pass\ benefit\ worth\ \$600|lindy\ pass\ benefits\ worth\ \$600|lindy\ pass\ benefit\ up\ to\ \$600|lindy\ pass\ benefits\ up\ to\ \$600|lindy\ pass\ benefit\ of\ \$800|lindy\ pass\ benefits\ of\ \$800|lindy\ pass\ benefit\ worth\ \$800|lindy\ pass\ benefits\ worth\ \$800|lindy\ pass\ benefit\ up\ to\ \$800|lindy\ pass\ benefits\ up\ to\ \$800|lindy\ pass\ benefit\ for\ dads|lindy\ pass\ benefits\ for\ dads|lindy\ pass\ benefit\ for\ fathers|lindy\ pass\ benefits\ for\ fathers|lindy\ pass\ benefits\ for\ parents|lindy\ pass\ benefit\ for\ crew|lindy\ pass\ benefits\ for\ crew|lindy\ pass\ benefit\ for\ aides|lindy\ pass\ benefits\ for\ aides|lindy\ pass\ benefit\ for\ temps|lindy\ pass\ benefits\ for\ temps|lindy\ pass\ benefit\ for\ helpers|lindy\ pass\ benefits\ for\ helpers|lindy\ pass\ benefit\ for\ apprentices|lindy\ pass\ benefits\ for\ apprentices|lindy\ pass\ benefit\ for\ applicants|lindy\ pass\ benefits\ for\ applicants|lindy\ pass\ benefit\ for\ candidates|lindy\ pass\ benefits\ for\ candidates|lindy\ pass\ benefit\ for\ executives|lindy\ pass\ benefits\ for\ executives|lindy\ pass\ benefit\ bonus|lindy\ pass\ benefits\ bonus|lindy\ pass\ benefit\ grant|lindy\ pass\ benefits\ grant|lindy\ pass\ benefit\ points|lindy\ pass\ benefits\ points|lindy\ pass\ benefit\ reward|lindy\ pass\ benefits\ reward|lindy\ pass\ benefit\ coverage|lindy\ pass\ benefits\ coverage|lindy\ pass\ benefit\ fund|lindy\ pass\ benefits\ fund|lindy\ pass\ benefit\ support|lindy\ pass\ benefits\ support|additional\ lindy\ pass\ benefit|additional\ lindy\ pass\ benefits|extra\ lindy\ pass\ benefit|extra\ lindy\ pass\ benefits|lindy\ pass\ benefit\ \$400|lindy\ pass\ benefits\ \$400|lindy\ pass\ benefit\ \$600|lindy\ pass\ benefits\ \$600|lindy\ pass\ benefit\ \$800|lindy\ pass\ benefits\ \$800|lindy\ pass\ benefit\ \$900|lindy\ pass\ benefits\ \$900|lindy\ pass\ benefit\ of\ \$900|lindy\ pass\ benefits\ of\ \$900|lindy\ pass\ benefit\ worth\ \$900|lindy\ pass\ benefits\ worth\ \$900|lindy\ pass\ benefit\ up\ to\ \$900|lindy\ pass\ benefits\ up\ to\ \$900|lindy\ pass\ benefit\ for\ moms|lindy\ pass\ benefits\ for\ moms|lindy\ pass\ benefit\ for\ mothers|lindy\ pass\ benefits\ for\ mothers|lindy\ pass\ benefit\ for\ kids|lindy\ pass\ benefits\ for\ kids|lindy\ pass\ benefit\ for\ children|lindy\ pass\ benefits\ for\ children|lindy\ pass\ benefit\ for\ seniors|lindy\ pass\ benefits\ for\ seniors|lindy\ pass\ benefit\ for\ retirees|lindy\ pass\ benefits\ for\ retirees|lindy\ pass\ benefit\ for\ veterans|lindy\ pass\ benefits\ for\ veterans|lindy\ pass\ benefit\ for\ spouses|lindy\ pass\ benefits\ for\ spouses|lindy\ pass\ benefit\ for\ partners|lindy\ pass\ benefits\ for\ partners|lindy\ pass\ benefit\ for\ families|lindy\ pass\ benefits\ for\ families|lindy\ pass\ benefit\ for\ dependents|lindy\ pass\ benefits\ for\ dependents|lindy\ pass\ benefit\ card|lindy\ pass\ benefits\ card|lindy\ pass\ benefit\ pass|lindy\ pass\ benefits\ pass|lindy\ pass\ benefit\ access|lindy\ pass\ benefits\ access|lindy\ pass\ benefit\ entry|lindy\ pass\ benefits\ entry|lindy\ pass\ benefit\ \$1000|lindy\ pass\ benefits\ \$1000|lindy\ pass\ benefit\ worth\ \$1000|lindy\ pass\ benefits\ worth\ \$1000|lindy\ pass\ benefit\ up\ to\ \$1000|lindy\ pass\ benefits\ up\ to\ \$1000|lindy\ pass\ benefit\ \$125|lindy\ pass\ benefits\ \$125|lindy\ pass\ benefit\ \$175|lindy\ pass\ benefits\ \$175|lindy\ pass\ benefit\ for\ grandparents|lindy\ pass\ benefits\ for\ grandparents|lindy\ pass\ benefit\ for\ toddlers|lindy\ pass\ benefits\ for\ toddlers|lindy\ pass\ benefit\ for\ infants|lindy\ pass\ benefits\ for\ infants|lindy\ pass\ benefit\ for\ babies|lindy\ pass\ benefits\ for\ babies|lindy\ pass\ benefit\ for\ teens|lindy\ pass\ benefits\ for\ teens|lindy\ pass\ benefit\ for\ teenagers|lindy\ pass\ benefits\ for\ teenagers|lindy\ pass\ benefit\ for\ adults|lindy\ pass\ benefits\ for\ adults|lindy\ pass\ benefit\ for\ women|lindy\ pass\ benefits\ for\ women|lindy\ pass\ benefit\ for\ men|lindy\ pass\ benefits\ for\ men|lindy\ pass\ benefit\ for\ girls|lindy\ pass\ benefits\ for\ girls|lindy\ pass\ benefit\ for\ boys|lindy\ pass\ benefits\ for\ boys|lindy\ pass\ benefit\ ticket|lindy\ pass\ benefits\ ticket|lindy\ pass\ benefits\ voucher|lindy\ pass\ benefit\ membership|lindy\ pass\ benefits\ membership|lindy\ pass\ benefit\ subscription|lindy\ pass\ benefits\ subscription|lindy\ pass\ benefit\ \$1500|lindy\ pass\ benefits\ \$1500|lindy\ pass\ benefit\ worth\ \$1500|lindy\ pass\ benefits\ worth\ \$1500|lindy\ pass\ benefit\ up\ to\ \$1500|lindy\ pass\ benefits\ up\ to\ \$1500|lindy\ pass\ benefit\ \$225|lindy\ pass\ benefits\ \$225|lindy\ pass\ benefit\ \$275|lindy\ pass\ benefits\ \$275|lindy\ pass\ benefit\ is\ included|lindy\ pass\ benefits\ are\ included|lindy\ pass\ benefit\ is\ provided|lindy\ pass\ benefits\ are\ provided|lindy\ pass\ benefit\ \-\ included|lindy\ pass\ benefits\ \-\ included|lindy\ pass\ benefit\ \-\ provided|lindy\ pass\ benefits\ \-\ provided|a\ monthly\ lindy\ pass\ benefit|a\ monthly\ lindy\ pass\ benefits|the\ monthly\ lindy\ pass\ benefit|lindy\ pass\ benefit\ per\ month|lindy\ pass\ benefits\ per\ month|lindy\ pass\ benefit\ per\ year|lindy\ pass\ benefits\ per\ year|lindy\ pass\ benefit\ \(worth\ \$100\)|lindy\ pass\ benefits\ \(worth\ \$100\)|lindy\ pass\ benefit\ \&\ more|lindy\ pass\ benefits\ \&\ more|lindy\ pass\ benefit\ from\ day\ one|lindy\ pass\ benefits\ from\ day\ one|lindy\ pass\ benefit\ for\ every\ employee|lindy\ pass\ benefits\ for\ every\ employee|lindy\ pass\ benefit\ for\ each\ employee|lindy\ pass\ benefits\ for\ each\ employee|lindy\ pass\ benefit\ for\ every\ worker|lindy\ pass\ benefits\ for\ every\ worker|lindy\ pass\ benefit\ for\ each\ worker|lindy\ pass\ benefits\ for\ each\ worker|lindy\ pass\ benefit\ for\ employee|lindy\ pass\ benefits\ for\ employee|lindy\ pass\ benefit\ for\ worker|lindy\ pass\ benefits\ for\ worker|lindy\ pass\ benefit\ for\ all\ the\ staff|lindy\ pass\ benefits\ for\ all\ the\ staff|lindy\ pass\ benefit\ for\ all\ the\ employees|lindy\ pass\ benefits\ for\ all\ the\ employees|lindy\ pass\ benefit\ perks|lindy\ pass\ benefits\ perks|lindy\ pass\ benefit\ weekly|lindy\ pass\ benefits\ weekly|lindy\ pass\ benefit\ \$700|lindy\ pass\ benefits\ \$700|lindy\ pass\ benefit\ \$500|lindy\ pass\ benefits\ \$500|lindy\ pass\ benefit\ worth\ \$950|lindy\ pass\ benefits\ worth\ \$950|lindy\ pass\ benefit\ worth\ \$700|lindy\ pass\ benefits\ worth\ \$700|lindy\ pass\ benefit\ up\ to\ \$700|lindy\ pass\ benefits\ up\ to\ \$700|lindy\ pass\ benefit\ for\ sons|lindy\ pass\ benefits\ for\ sons|lindy\ pass\ benefit\ for\ daughters|lindy\ pass\ benefits\ for\ daughters|lindy\ pass\ benefit\ for\ siblings|lindy\ pass\ benefits\ for\ siblings|lindy\ pass\ benefit\ for\ brothers|lindy\ pass\ benefits\ for\ brothers|lindy\ pass\ benefit\ for\ sisters|lindy\ pass\ benefits\ for\ sisters|lindy\ pass\ benefit\ for\ husbands|lindy\ pass\ benefits\ for\ husbands|lindy\ pass\ benefit\ for\ wives|lindy\ pass\ benefits\ for\ wives|lindy\ pass\ benefit\ for\ grandchildren|lindy\ pass\ benefits\ for\ grandchildren|lindy\ pass\ benefit\ for\ nieces|lindy\ pass\ benefits\ for\ nieces|lindy\ pass\ benefit\ for\ nephews|lindy\ pass\ benefits\ for\ nephews|lindy\ pass\ benefit\ for\ uncles|lindy\ pass\ benefits\ for\ uncles|lindy\ pass\ benefit\ for\ aunts|lindy\ pass\ benefits\ for\ aunts|lindy\ pass\ benefit\ for\ cousins|lindy\ pass\ benefits\ for\ cousins|lindy\ pass\ benefit\ wallet|lindy\ pass\ benefits\ wallet|lindy\ pass\ benefit\ gift|lindy\ pass\ benefits\ gift|lindy\ pass\ benefit\ coupon|lindy\ pass\ benefits\ coupon|lindy\ pass\ benefit\ deal|lindy\ pass\ benefits\ deal|lindy\ pass\ benefit\ credit\ card|lindy\ pass\ benefits\ credit\ card|lindy\ pass\ benefit\ gift\ card|lindy\ pass\ benefits\ gift\ card|lindy\ pass\ benefit\ \$2000|lindy\ pass\ benefits\ \$2000|lindy\ pass\ benefit\ worth\ \$2000|lindy\ pass\ benefits\ worth\ \$2000|lindy\ pass\ benefit\ up\ to\ \$2000|lindy\ pass\ benefits\ up\ to\ \$2000|lindy\ pass\ benefit\ \$325|lindy\ pass\ benefits\ \$325|lindy\ pass\ benefit\ \$375|lindy\ pass\ benefits\ \$375|lindy\ pass\ benefit…|lindy\ pass\ benefits…|lindy\ pass\ benefit\ …|lindy\ pass\ benefits\ …|lindy\ pass\ benefit\-|lindy\ pass\ benefits\-|lindy\ pass\ benefit\ \-|lindy\ pass\ benefits\ \-|lindy\ pass\ benefit–|lindy\ pass\ benefits–|lindy\ pass\ benefit—|lindy\ pass\ benefits—|lindy\ pass\ benefit\ wallet\ for\ employees|lindy\ pass\ benefits\ wallet\ for\ employees|lindy\ pass\ benefit\ wallet\ for\ staff|lindy\ pass\ benefits\ wallet\ for\ staff|lindy\ pass\ benefit\ for\ in\-laws|lindy\ pass\ benefits\ for\ in\-laws|lindy\ pass\ benefit\ for\ stepchildren|lindy\ pass\ benefits\ for\ stepchildren|lindy\ pass\ benefit\ for\ stepkids|lindy\ pass\ benefits\ for\ stepkids|lindy\ pass\ benefit\ for\ foster\ children|lindy\ pass\ benefits\ for\ foster\ children|lindy\ pass\ benefit\ for\ adopted\ children|lindy\ pass\ benefits\ for\ adopted\ children|lindy\ pass\ benefit\ for\ godchildren|lindy\ pass\ benefits\ for\ godchildren|lindy\ pass\ benefit\ for\ grandsons|lindy\ pass\ benefits\ for\ grandsons|lindy\ pass\ benefit\ for\ granddaughters|lindy\ pass\ benefits\ for\ granddaughters|lindy\ pass\ benefit\ for\ great\-grandchildren|lindy\ pass\ benefits\ for\ great\-grandchildren|lindy\ pass\ benefit\ for\ parents\-in\-law|lindy\ pass\ benefits\ for\ parents\-in\-law|lindy\ pass\ benefit\ for\ mothers\-in\-law|lindy\ pass\ benefits\ for\ mothers\-in\-law|lindy\ pass\ benefit\ for\ fathers\-in\-law|lindy\ pass\ benefits\ for\ fathers\-in\-law|lindy\ pass\ benefit\ for\ sisters\-in\-law|lindy\ pass\ benefits\ for\ sisters\-in\-law|lindy\ pass\ benefit\ for\ brothers\-in\-law|lindy\ pass\ benefits\ for\ brothers\-in\-law|lindy\ pass\ benefit\ check|lindy\ pass\ benefits\ check|lindy\ pass\ benefit\ payout|lindy\ pass\ benefits\ payout|lindy\ pass\ benefit\ app|lindy\ pass\ benefits\ app|lindy\ pass\ benefit\ portal|lindy\ pass\ benefits\ portal|lindy\ pass\ benefit\ account|lindy\ pass\ benefits\ account|lindy\ pass\ benefit\ balance|lindy\ pass\ benefits\ balance|lindy\ pass\ benefit\ \$2500|lindy\ pass\ benefits\ \$2500|lindy\ pass\ benefit\ worth\ \$2500|lindy\ pass\ benefits\ worth\ \$2500|lindy\ pass\ benefit\ up\ to\ \$2500|lindy\ pass\ benefits\ up\ to\ \$2500|lindy\ pass\ benefit\ \$100|lindy\ pass\ benefits\ \$100|lindy\ pass\ benefit\ \$425|lindy\ pass\ benefits\ \$425|lindy\ pass\ benefit\ \$475|lindy\ pass\ benefits\ \$475|lindy\ pass\ benefit\ each\ month|lindy\ pass\ benefits\ each\ month|lindy\ pass\ benefit\ every\ month|lindy\ pass\ benefits\ every\ month|lindy\ pass\ benefit\ each\ year|lindy\ pass\ benefits\ each\ year|lindy\ pass\ benefit\ every\ year|lindy\ pass\ benefits\ every\ year|lindy\ pass\ benefit\ each\ week|lindy\ pass\ benefits\ each\ week|lindy\ pass\ benefit\ every\ week|lindy\ pass\ benefits\ every\ week|lindy\ pass\ benefit\ each\ day|lindy\ pass\ benefits\ each\ day|lindy\ pass\ benefit\ every\ day|lindy\ pass\ benefits\ every\ day|lindy\ pass\ benefit\ per\ week|lindy\ pass\ benefits\ per\ week|lindy\ pass\ benefit\ per\ day|lindy\ pass\ benefits\ per\ day|lindy\ pass\ benefit;|lindy\ pass\ benefits;|lindy\ pass\ benefit,|lindy\ pass\ benefits,|lindy\ pass\ benefit\ check\ for\ employees|lindy\ pass\ benefits\ check\ for\ employees|lindy\ pass\ benefit\ account\ for\ staff|lindy\ pass\ benefits\ account\ for\ staff|free\ lindy\ pass\ benefits\ for\ all\ staff|free\ lindy\ pass\ benefit\ for\ all\ employees|free\ lindy\ pass\ benefits\ for\ all\ employees|free\ lindy\ pass\ benefits\ for\ team|free\ lindy\ pass\ benefit\ for\ volunteers|free\ lindy\ pass\ benefits\ for\ volunteers|free\ lindy\ pass\ benefit\ for\ workers|free\ lindy\ pass\ benefits\ for\ workers|free\ lindy\ pass\ benefit\ for\ everyone|free\ lindy\ pass\ benefits\ for\ everyone|free\ lindy\ pass\ benefit\ for\ team\ members|free\ lindy\ pass\ benefits\ for\ team\ members|free\ lindy\ pass\ benefit\ for\ colleagues|free\ lindy\ pass\ benefits\ for\ colleagues|includes\ lindy\ pass\ benefit\ for\ staff|includes\ lindy\ pass\ benefits\ for\ staff|includes\ lindy\ pass\ benefit\ for\ employees|includes\ lindy\ pass\ benefits\ for\ employees|includes\ lindy\ pass\ benefit\ for\ all\ staff|includes\ lindy\ pass\ benefits\ for\ all\ staff|includes\ lindy\ pass\ benefit\ for\ all\ employees|includes\ lindy\ pass\ benefits\ for\ all\ employees|includes\ lindy\ pass\ benefit\ for\ team|includes\ lindy\ pass\ benefits\ for\ team|includes\ lindy\ pass\ benefit\ for\ volunteers|includes\ lindy\ pass\ benefits\ for\ volunteers|includes\ lindy\ pass\ benefit\ for\ workers|includes\ lindy\ pass\ benefits\ for\ workers|includes\ lindy\ pass\ benefit\ for\ everyone|includes\ lindy\ pass\ benefits\ for\ everyone|includes\ lindy\ pass\ benefit\ for\ team\ members|includes\ lindy\ pass\ benefits\ for\ team\ members|includes\ lindy\ pass\ benefit\ for\ colleagues|includes\ lindy\ pass\ benefits\ for\ colleagues|with\ lindy\ pass\ benefit\ for\ staff|with\ lindy\ pass\ benefits\ for\ staff|with\ lindy\ pass\ benefit\ for\ employees|with\ lindy\ pass\ benefits\ for\ employees|with\ lindy\ pass\ benefit\ for\ all\ staff|with\ lindy\ pass\ benefits\ for\ all\ staff|with\ lindy\ pass\ benefit\ for\ all\ employees|with\ lindy\ pass\ benefits\ for\ all\ employees|with\ lindy\ pass\ benefit\ for\ team|with\ lindy\ pass\ benefits\ for\ team|with\ lindy\ pass\ benefit\ for\ volunteers|with\ lindy\ pass\ benefits\ for\ volunteers|with\ lindy\ pass\ benefit\ for\ workers|with\ lindy\ pass\ benefits\ for\ workers|with\ lindy\ pass\ benefit\ for\ everyone|with\ lindy\ pass\ benefits\ for\ everyone|with\ lindy\ pass\ benefit\ for\ team\ members|with\ lindy\ pass\ benefits\ for\ team\ members|with\ lindy\ pass\ benefit\ for\ colleagues|with\ lindy\ pass\ benefits\ for\ colleagues|our\ lindy\ pass\ benefits\ for\ employees|our\ lindy\ pass\ benefit\ for\ all\ staff|our\ lindy\ pass\ benefits\ for\ all\ staff|our\ lindy\ pass\ benefit\ for\ all\ employees|our\ lindy\ pass\ benefits\ for\ all\ employees|our\ lindy\ pass\ benefits\ for\ team|our\ lindy\ pass\ benefit\ for\ volunteers|our\ lindy\ pass\ benefits\ for\ volunteers|our\ lindy\ pass\ benefit\ for\ workers|our\ lindy\ pass\ benefits\ for\ workers|our\ lindy\ pass\ benefit\ for\ everyone|our\ lindy\ pass\ benefits\ for\ everyone|our\ lindy\ pass\ benefit\ for\ team\ members|our\ lindy\ pass\ benefits\ for\ team\ members|our\ lindy\ pass\ benefit\ for\ colleagues|our\ lindy\ pass\ benefits\ for\ colleagues|your\ lindy\ pass\ benefits\ for\ staff|your\ lindy\ pass\ benefit\ for\ employees|your\ lindy\ pass\ benefits\ for\ employees|your\ lindy\ pass\ benefit\ for\ all\ staff|your\ lindy\ pass\ benefits\ for\ all\ staff|your\ lindy\ pass\ benefit\ for\ all\ employees|your\ lindy\ pass\ benefits\ for\ all\ employees|your\ lindy\ pass\ benefit\ for\ team|your\ lindy\ pass\ benefits\ for\ team|your\ lindy\ pass\ benefit\ for\ volunteers|your\ lindy\ pass\ benefits\ for\ volunteers|your\ lindy\ pass\ benefit\ for\ workers|your\ lindy\ pass\ benefits\ for\ workers|your\ lindy\ pass\ benefit\ for\ everyone|your\ lindy\ pass\ benefits\ for\ everyone|your\ lindy\ pass\ benefit\ for\ team\ members|your\ lindy\ pass\ benefits\ for\ team\ members|your\ lindy\ pass\ benefit\ for\ colleagues|your\ lindy\ pass\ benefits\ for\ colleagues|lindy\ pass\ benefit\ for\ widows|lindy\ pass\ benefits\ for\ widows|lindy\ pass\ benefit\ for\ widowers|lindy\ pass\ benefits\ for\ widowers|lindy\ pass\ benefit\ for\ orphans|lindy\ pass\ benefits\ for\ orphans|lindy\ pass\ benefit\ for\ foster\ parents|lindy\ pass\ benefits\ for\ foster\ parents|lindy\ pass\ benefit\ for\ single\ parents|lindy\ pass\ benefits\ for\ single\ parents|lindy\ pass\ benefit\ for\ new\ parents|lindy\ pass\ benefits\ for\ new\ parents|lindy\ pass\ benefit\ for\ expecting\ mothers|lindy\ pass\ benefits\ for\ expecting\ mothers|lindy\ pass\ benefit\ for\ pregnant\ women|lindy\ pass\ benefits\ for\ pregnant\ women|lindy\ pass\ benefit\ helpline|lindy\ pass\ benefits\ helpline|lindy\ pass\ benefit\ hotline|lindy\ pass\ benefits\ hotline|lindy\ pass\ benefit\ center|lindy\ pass\ benefits\ center|lindy\ pass\ benefit\ centre|lindy\ pass\ benefits\ centre|lindy\ pass\ benefit\ office|lindy\ pass\ benefits\ office|lindy\ pass\ benefit\ desk|lindy\ pass\ benefits\ desk|lindy\ pass\ benefit\ line|lindy\ pass\ benefits\ line|lindy\ pass\ benefit\ \$3000|lindy\ pass\ benefits\ \$3000|lindy\ pass\ benefit\ worth\ \$3000|lindy\ pass\ benefits\ worth\ \$3000|lindy\ pass\ benefit\ up\ to\ \$3000|lindy\ pass\ benefits\ up\ to\ \$3000|lindy\ pass\ benefit\ \$525|lindy\ pass\ benefits\ \$525|lindy\ pass\ benefit\ \$575|lindy\ pass\ benefits\ \$575|lindy\ pass\ benefit\ twice\ a\ month|lindy\ pass\ benefits\ twice\ a\ month|lindy\ pass\ benefit\ twice\ a\ year|lindy\ pass\ benefits\ twice\ a\ year|lindy\ pass\ benefit\ once\ a\ month|lindy\ pass\ benefits\ once\ a\ month|lindy\ pass\ benefit\ once\ a\ year|lindy\ pass\ benefits\ once\ a\ year|lindy\ pass\ benefit\.\.|lindy\ pass\ benefits\.\.|free\ lindy\-pass\ benefit|free\ lindy\-pass\ benefits|includes\ lindy\-pass\ benefit|includes\ lindy\-pass\ benefits|with\ lindy\-pass\ benefit|with\ lindy\-pass\ benefits|our\ lindy\-pass\ benefit|our\ lindy\-pass\ benefits|your\ lindy\-pass\ benefit|your\ lindy\-pass\ benefits|a\ lindy\-pass\ benefits|the\ lindy\-pass\ benefit|monthly\ lindy\-pass\ benefit|monthly\ lindy\-pass\ benefits|annual\ lindy\-pass\ benefit|annual\ lindy\-pass\ benefits|generous\ lindy\-pass\ benefit|generous\ lindy\-pass\ benefits|paid\ lindy\-pass\ benefit|paid\ lindy\-pass\ benefits|lindy\-pass\ benefits\ for\ employees|lindy\-pass\ benefits\ for\ all\ staff|lindy\-pass\ benefits\ for\ all\ employees|lindy\-pass\ benefits\ for\ team|lindy\-pass\ benefit\ for\ volunteers|lindy\-pass\ benefits\ for\ volunteers|lindy\-pass\ benefit\ for\ workers|lindy\-pass\ benefits\ for\ workers|lindy\-pass\ benefit\ for\ everyone|lindy\-pass\ benefits\ for\ everyone|lindy\-pass\ benefit\ for\ team\ members|lindy\-pass\ benefits\ for\ team\ members|lindy\-pass\ benefit\ for\ colleagues|lindy\-pass\ benefits\ for\ colleagues|lindy\-pass\ benefit\ for\ contractors|lindy\-pass\ benefits\ for\ contractors|lindy\-pass\ benefit\ for\ interns|lindy\-pass\ benefits\ for\ interns|lindy\-pass\ benefit\ package|lindy\-pass\ benefits\ package|lindy\-pass\ benefit\ scheme|lindy\-pass\ benefits\ scheme|lindy\-pass\ benefit\ policy|lindy\-pass\ benefits\ policy|lindy\-pass\ benefit\ perk|lindy\-pass\ benefits\ perk|lindy\-pass\ benefit\ options|lindy\-pass\ benefits\ options|lindy\ pass\ benefit\ \$3500|lindy\ pass\ benefits\ \$3500|lindy\ pass\ benefit\ worth\ \$3500|lindy\ pass\ benefits\ worth\ \$3500|lindy\ pass\ benefit\ up\ to\ \$3500|lindy\ pass\ benefits\ up\ to\ \$3500|lindy\ pass\ benefit\ \$625|lindy\ pass\ benefits\ \$625|lindy\ pass\ benefit\ \$675|lindy\ pass\ benefits\ \$675|lindy\ pass\ benefit\ for\ stepparents|lindy\ pass\ benefits\ for\ stepparents|lindy\ pass\ benefit\ for\ stepmothers|lindy\ pass\ benefits\ for\ stepmothers|lindy\ pass\ benefit\ for\ stepfathers|lindy\ pass\ benefits\ for\ stepfathers|lindy\ pass\ benefit\ for\ godparents|lindy\ pass\ benefits\ for\ godparents|lindy\ pass\ benefit\ for\ godmothers|lindy\ pass\ benefits\ for\ godmothers|lindy\ pass\ benefit\ for\ godfathers|lindy\ pass\ benefits\ for\ godfathers|lindy\ pass\ benefit\ for\ boyfriends|lindy\ pass\ benefits\ for\ boyfriends|lindy\ pass\ benefit\ for\ girlfriends|lindy\ pass\ benefits\ for\ girlfriends|lindy\ pass\ benefit\ marketplace|lindy\ pass\ benefits\ marketplace|lindy\ pass\ benefit\ store|lindy\ pass\ benefits\ store|lindy\ pass\ benefit\ shop|lindy\ pass\ benefits\ shop|lindy\ pass\ benefit\ catalog|lindy\ pass\ benefits\ catalog|lindy\ pass\ benefit\ catalogue|lindy\ pass\ benefits\ catalogue|lindy\ pass\ benefit\ directory|lindy\ pass\ benefits\ directory|lindy\ pass\ benefit\ guide|lindy\ pass\ benefits\ guide|lindy\ pass\ benefit\ handbook|lindy\ pass\ benefits\ handbook|lindy\ pass\ benefit\ every\ other\ month|lindy\ pass\ benefits\ every\ other\ month|lindy\ pass\ benefit\ every\ other\ year|lindy\ pass\ benefits\ every\ other\ year|lindy\ pass\ benefit\ every\ other\ week|lindy\ pass\ benefits\ every\ other\ week|lindy\ pass\ benefit\ twice\ weekly|lindy\ pass\ benefits\ twice\ weekly|lindy\ pass\ benefit\ twice\ monthly|lindy\ pass\ benefits\ twice\ monthly|lindy\ pass\ benefit\ twice\ yearly|lindy\ pass\ benefits\ twice\ yearly|lindy\ pass\ benefit\ once\ weekly|lindy\ pass\ benefits\ once\ weekly|lindy\ pass\ benefits\.\.\.|"lindy\ pass\ benefit"|"lindy\ pass\ benefits"|'lindy\ pass\ benefit'|'lindy\ pass\ benefits'|“lindy\ pass\ benefit”|“lindy\ pass\ benefits”|‘lindy\ pass\ benefit’|‘lindy\ pass\ benefits’|\[lindy\ pass\ benefit\]|\[lindy\ pass\ benefits\]|\{lindy\ pass\ benefit\}|\{lindy\ pass\ benefits\}|«lindy\ pass\ benefit»|«lindy\ pass\ benefits»|\(lindy\ pass\ benefit|\(lindy\ pass\ benefits|\[lindy\ pass\ benefit|\[lindy\ pass\ benefits|lindy​\ pass\ benefit|lindy​\ pass\ benefits|lindy\ pass\ bene​fit|lindy\ pass\ bene​fits|lindy‌\ pass\ benefit|lindy‌\ pass\ benefits|lindy\ pass\ bene‌fit|lindy\ pass\ bene‌fits|lindy‍\ pass\ benefit|lindy‍\ pass\ benefits|lindy\ pass\ bene‍fit|lindy\ pass\ bene‍fits|lindy­\ pass\ benefit|lindy­\ pass\ benefits|lindy\ pass\ bene­fit|lindy\ pass\ bene­fits|lindy⁠\ pass\ benefit|lindy⁠\ pass\ benefits|lindy\ pass\ bene⁠fit|lindy\ pass\ bene⁠fits|lindy﻿\ pass\ benefit|lindy﻿\ pass\ benefits|lindy\ pass\ bene﻿fit|lindy\ pass\ bene﻿fits|lindy\ pass\ benefit\ \&\ perks|lindy\ pass\ benefits\ \&\ perks|lindy\ pass\ benefit\ \+\ perks|lindy\ pass\ benefits\ \+\ perks|lindy\ pass\ benefit\ \&\ benefits|lindy\ pass\ benefits\ \&\ benefits|lindy\ pass\ benefit\ \+\ benefits|lindy\ pass\ benefits\ \+\ benefits|lindy\ pass\ benefit\ \&\ extras|lindy\ pass\ benefits\ \&\ extras|lindy\ pass\ benefit\ \+\ extras|lindy\ pass\ benefits\ \+\ extras|plus\ lindy\ pass\ benefit|plus\ lindy\ pass\ benefits|plus\ lindy\ pass\ benefit\ program|plus\ lindy\ pass\ benefits\ program|also\ lindy\ pass\ benefit|also\ lindy\ pass\ benefits|also\ lindy\ pass\ benefit\ program|also\ lindy\ pass\ benefits\ program|our\ lindy\ pass\ benefit\ scheme|our\ lindy\ pass\ benefits\ scheme|our\ lindy\ pass\ benefit\ perk|our\ lindy\ pass\ benefits\ perk|your\ lindy\ pass\ benefits\ program|your\ lindy\ pass\ benefits\ plan|your\ lindy\ pass\ benefit\ package|your\ lindy\ pass\ benefits\ package|your\ lindy\ pass\ benefit\ scheme|your\ lindy\ pass\ benefits\ scheme|your\ lindy\ pass\ benefit\ perk|your\ lindy\ pass\ benefits\ perk|the\ lindy\ pass\ benefits\ program|the\ lindy\ pass\ benefits\ scheme|the\ lindy\ pass\ benefits\ perk|a\ lindy\ pass\ benefits\ scheme|a\ lindy\ pass\ benefits\ perk|free\ lindy\ pass\ benefit\ package|free\ lindy\ pass\ benefits\ package|free\ lindy\ pass\ benefit\ scheme|free\ lindy\ pass\ benefits\ scheme|free\ lindy\ pass\ benefit\ perk|free\ lindy\ pass\ benefits\ perk|staff\ lindy\ pass\ benefits\ program|staff\ lindy\ pass\ benefit\ plan|staff\ lindy\ pass\ benefits\ plan|staff\ lindy\ pass\ benefit\ package|staff\ lindy\ pass\ benefits\ package|staff\ lindy\ pass\ benefit\ scheme|staff\ lindy\ pass\ benefits\ scheme|staff\ lindy\ pass\ benefit\ perk|staff\ lindy\ pass\ benefits\ perk|employee\ lindy\ pass\ benefits\ plan|employee\ lindy\ pass\ benefit\ package|employee\ lindy\ pass\ benefits\ package|employee\ lindy\ pass\ benefit\ scheme|employee\ lindy\ pass\ benefits\ scheme|employee\ lindy\ pass\ benefit\ perk|employee\ lindy\ pass\ benefits\ perk|monthly\ lindy\ pass\ benefit\ scheme|monthly\ lindy\ pass\ benefits\ scheme|monthly\ lindy\ pass\ benefit\ perk|monthly\ lindy\ pass\ benefits\ perk|annual\ lindy\ pass\ benefits\ program|annual\ lindy\ pass\ benefits\ plan|annual\ lindy\ pass\ benefits\ package|annual\ lindy\ pass\ benefit\ scheme|annual\ lindy\ pass\ benefits\ scheme|annual\ lindy\ pass\ benefit\ perk|annual\ lindy\ pass\ benefits\ perk|generous\ lindy\ pass\ benefits\ plan|generous\ lindy\ pass\ benefits\ package|generous\ lindy\ pass\ benefit\ scheme|generous\ lindy\ pass\ benefits\ scheme|generous\ lindy\ pass\ benefit\ perk|generous\ lindy\ pass\ benefits\ perk|paid\ lindy\ pass\ benefit\ program|paid\ lindy\ pass\ benefits\ program|paid\ lindy\ pass\ benefit\ plan|paid\ lindy\ pass\ benefits\ plan|paid\ lindy\ pass\ benefit\ package|paid\ lindy\ pass\ benefits\ package|paid\ lindy\ pass\ benefit\ scheme|paid\ lindy\ pass\ benefits\ scheme|paid\ lindy\ pass\ benefit\ perk|paid\ lindy\ pass\ benefits\ perk|includes\ lindy\ pass\ benefits\ program|includes\ lindy\ pass\ benefit\ plan|includes\ lindy\ pass\ benefits\ plan|includes\ lindy\ pass\ benefit\ package|includes\ lindy\ pass\ benefits\ package|includes\ lindy\ pass\ benefit\ scheme|includes\ lindy\ pass\ benefits\ scheme|includes\ lindy\ pass\ benefit\ perk|includes\ lindy\ pass\ benefits\ perk|with\ lindy\ pass\ benefit\ program|with\ lindy\ pass\ benefits\ program|with\ lindy\ pass\ benefit\ plan|with\ lindy\ pass\ benefits\ plan|with\ lindy\ pass\ benefit\ package|with\ lindy\ pass\ benefits\ package|with\ lindy\ pass\ benefit\ scheme|with\ lindy\ pass\ benefits\ scheme|with\ lindy\ pass\ benefit\ perk|with\ lindy\ pass\ benefits\ perk|lindy\ pass\ benefit\ for\ fiances|lindy\ pass\ benefits\ for\ fiances|lindy\ pass\ benefit\ for\ fiancees|lindy\ pass\ benefits\ for\ fiancees|lindy\ pass\ benefit\ for\ roommates|lindy\ pass\ benefits\ for\ roommates|lindy\ pass\ benefit\ for\ housemates|lindy\ pass\ benefits\ for\ housemates|lindy\ pass\ benefit\ for\ neighbors|lindy\ pass\ benefits\ for\ neighbors|lindy\ pass\ benefit\ for\ neighbours|lindy\ pass\ benefits\ for\ neighbours|lindy\ pass\ benefit\ for\ guests|lindy\ pass\ benefits\ for\ guests|lindy\ pass\ benefit\ for\ visitors|lindy\ pass\ benefits\ for\ visitors|lindy\ pass\ benefit\ lounge|lindy\ pass\ benefits\ lounge|lindy\ pass\ benefit\ room|lindy\ pass\ benefits\ room|lindy\ pass\ benefit\ space|lindy\ pass\ benefits\ space|lindy\ pass\ benefit\ area|lindy\ pass\ benefits\ area|lindy\ pass\ benefit\ zone|lindy\ pass\ benefits\ zone|lindy\ pass\ benefit\ corner|lindy\ pass\ benefits\ corner|lindy\ pass\ benefit\ hub|lindy\ pass\ benefits\ hub|lindy\ pass\ benefit\ club|lindy\ pass\ benefits\ club|lindy\ pass\ benefit\ \$4000|lindy\ pass\ benefits\ \$4000|lindy\ pass\ benefit\ worth\ \$4000|lindy\ pass\ benefits\ worth\ \$4000|lindy\ pass\ benefit\ up\ to\ \$4000|lindy\ pass\ benefits\ up\ to\ \$4000|lindy\ pass\ benefit\ \$725|lindy\ pass\ benefits\ \$725|lindy\ pass\ benefit\ \$775|lindy\ pass\ benefits\ \$775|lindy\ pass\ benefit\ every\ fortnight|lindy\ pass\ benefits\ every\ fortnight|lindy\ pass\ benefit\ fortnightly|lindy\ pass\ benefits\ fortnightly|lindy\ pass\ benefit\ biweekly|lindy\ pass\ benefits\ biweekly|lindy\ pass\ benefit\ every\ two\ weeks|lindy\ pass\ benefits\ every\ two\ weeks|lindy\ pass\ benefit\ every\ two\ months|lindy\ pass\ benefits\ every\ two\ months|lindy\ pass\ benefit\~|lindy\ pass\ benefits\~|lindy\ pass\ benefit\*|lindy\ pass\ benefits\*|lindy\ pass\ benefit\ for\ landlords|lindy\ pass\ benefits\ for\ landlords|lindy\ pass\ benefit\ for\ landladies|lindy\ pass\ benefits\ for\ landladies|lindy\ pass\ benefit\ for\ tenants|lindy\ pass\ benefits\ for\ tenants|lindy\ pass\ benefit\ for\ renters|lindy\ pass\ benefits\ for\ renters|lindy\ pass\ benefit\ for\ homeowners|lindy\ pass\ benefits\ for\ homeowners|lindy\ pass\ benefit\ for\ residents|lindy\ pass\ benefits\ for\ residents|lindy\ pass\ benefit\ for\ occupants|lindy\ pass\ benefits\ for\ occupants|lindy\ pass\ benefit\ for\ dwellers|lindy\ pass\ benefits\ for\ dwellers|lindy\ pass\ benefit\ for\ lodgers|lindy\ pass\ benefits\ for\ lodgers|lindy\ pass\ benefit\ for\ boarders|lindy\ pass\ benefits\ for\ boarders|lindy\ pass\ benefit\ arena|lindy\ pass\ benefits\ arena|lindy\ pass\ benefit\ stadium|lindy\ pass\ benefits\ stadium|lindy\ pass\ benefit\ venue|lindy\ pass\ benefits\ venue|lindy\ pass\ benefit\ campus|lindy\ pass\ benefits\ campus|lindy\ pass\ benefit\ facility|lindy\ pass\ benefits\ facility|lindy\ pass\ benefit\ complex|lindy\ pass\ benefits\ complex|lindy\ pass\ benefit\ pavilion|lindy\ pass\ benefits\ pavilion|lindy\ pass\ benefit\ terrace|lindy\ pass\ benefits\ terrace|lindy\ pass\ benefit\ balcony|lindy\ pass\ benefits\ balcony|lindy\ pass\ benefit\ deck|lindy\ pass\ benefits\ deck|lindy\ pass\ benefit\ patio|lindy\ pass\ benefits\ patio|lindy\ pass\ benefit\ \$4500|lindy\ pass\ benefits\ \$4500|lindy\ pass\ benefit\ worth\ \$4500|lindy\ pass\ benefits\ worth\ \$4500|lindy\ pass\ benefit\ up\ to\ \$4500|lindy\ pass\ benefits\ up\ to\ \$4500|lindy\ pass\ benefit\ \$825|lindy\ pass\ benefits\ \$825|lindy\ pass\ benefit\ \$875|lindy\ pass\ benefits\ \$875|lindy\ pass\ benefit\ each\ quarter|lindy\ pass\ benefits\ each\ quarter|lindy\ pass\ benefit\ per\ quarter|lindy\ pass\ benefits\ per\ quarter|lindy\ pass\ benefit\ every\ semester|lindy\ pass\ benefits\ every\ semester|lindy\ pass\ benefit\ each\ semester|lindy\ pass\ benefits\ each\ semester|lindy\ pass\ benefit\ per\ semester|lindy\ pass\ benefits\ per\ semester|lindy\ pass\ benefit\ every\ trimester|lindy\ pass\ benefits\ every\ trimester|lindy\ pass\ benefit\^|lindy\ pass\ benefits\^|lindy\ pass\ benefit\#|lindy\ pass\ benefits\#|lindy\ pass\ benefit@|lindy\ pass\ benefits@|•lindy\ pass\ benefit|•lindy\ pass\ benefits|\*\ lindy\ pass\ benefit|\*\ lindy\ pass\ benefits|>\ lindy\ pass\ benefit|>\ lindy\ pass\ benefits|—\ lindy\ pass\ benefit|—\ lindy\ pass\ benefits|–\ lindy\ pass\ benefit|–\ lindy\ pass\ benefits|enjoy\ lindy\ pass\ benefit|enjoy\ lindy\ pass\ benefits|enjoy\ lindy\ pass\ benefit\ program|enjoy\ lindy\ pass\ benefits\ program|get\ lindy\ pass\ benefit|get\ lindy\ pass\ benefits|get\ lindy\ pass\ benefit\ program|get\ lindy\ pass\ benefits\ program|receive\ lindy\ pass\ benefit|receive\ lindy\ pass\ benefits|receive\ lindy\ pass\ benefit\ program|receive\ lindy\ pass\ benefits\ program|offering\ lindy\ pass\ benefit|offering\ lindy\ pass\ benefits|offering\ lindy\ pass\ benefit\ program|offering\ lindy\ pass\ benefits\ program|providing\ lindy\ pass\ benefit|providing\ lindy\ pass\ benefits|providing\ lindy\ pass\ benefit\ program|providing\ lindy\ pass\ benefits\ program|featuring\ lindy\ pass\ benefit|featuring\ lindy\ pass\ benefits|featuring\ lindy\ pass\ benefit\ program|featuring\ lindy\ pass\ benefits\ program|lindy\ pass\ benefit\ \&\ rewards|lindy\ pass\ benefits\ \&\ rewards|lindy\ pass\ benefit\ \+\ rewards|lindy\ pass\ benefits\ \+\ rewards|lindy\ pass\ benefit\ \&\ savings|lindy\ pass\ benefits\ \&\ savings|lindy\ pass\ benefit\ \+\ savings|lindy\ pass\ benefits\ \+\ savings|lindy\ pass\ benefit\ \&\ discounts|lindy\ pass\ benefits\ \&\ discounts|lindy\ pass\ benefit\ \+\ discounts|lindy\ pass\ benefits\ \+\ discounts|‹lindy\ pass\ benefit›|‹lindy\ pass\ benefits›|„lindy\ pass\ benefit“|„lindy\ pass\ benefits“|〈lindy\ pass\ benefit〉|〈lindy\ pass\ benefits〉|​lindy\ pass\ benefit|​lindy\ pass\ benefits|lindy\ pass\ benefit​|lindy\ pass\ benefits​|⁠lindy\ pass\ benefit|⁠lindy\ pass\ benefits|lindy\ pass\ benefit⁠|lindy\ pass\ benefits⁠|﻿lindy\ pass\ benefit|﻿lindy\ pass\ benefits|lindy\ pass\ benefit﻿|lindy\ pass\ benefits﻿|great\ lindy\ pass\ benefit|great\ lindy\ pass\ benefits|great\ lindy\ pass\ benefit\ program|discounted\ lindy\ pass\ benefit|discounted\ lindy\ pass\ benefits|discounted\ lindy\ pass\ benefit\ program|employer\-paid\ lindy\ pass\ benefit|employer\-paid\ lindy\ pass\ benefits|employer\-paid\ lindy\ pass\ benefit\ program|company\-paid\ lindy\ pass\ benefit|company\-paid\ lindy\ pass\ benefits|company\-paid\ lindy\ pass\ benefit\ program|exclusive\ lindy\ pass\ benefit|exclusive\ lindy\ pass\ benefits|exclusive\ lindy\ pass\ benefit\ program|premium\ lindy\ pass\ benefit|premium\ lindy\ pass\ benefits|premium\ lindy\ pass\ benefit\ program|lindy\ pass\ benefit\ after\ probation|lindy\ pass\ benefits\ after\ probation|lindy\ pass\ benefit\ for\ part\-time\ employees|lindy\ pass\ benefits\ for\ part\-time\ employees|lindy\ pass\ benefit\ for\ full\-time\ employees|lindy\ pass\ benefits\ for\ full\-time\ employees|lindy\ pass\ benefit\?\?|lindy\ pass\ benefits\?\?|lindy\ pass\ benefits!\?|lindy\ pass\ benefit\ for\ customers|lindy\ pass\ benefits\ for\ customers|lindy\ pass\ benefit\ for\ clients|lindy\ pass\ benefits\ for\ clients|lindy\ pass\ benefits\ for\ members|lindy\ pass\ benefit\ for\ subscribers|lindy\ pass\ benefits\ for\ subscribers|lindy\ pass\ benefit\ for\ patrons|lindy\ pass\ benefits\ for\ patrons|lindy\ pass\ benefit\ for\ shoppers|lindy\ pass\ benefits\ for\ shoppers|lindy\ pass\ benefit\ for\ buyers|lindy\ pass\ benefits\ for\ buyers|lindy\ pass\ benefit\ for\ users|lindy\ pass\ benefits\ for\ users|lindy\ pass\ benefit\ studio|lindy\ pass\ benefits\ studio|lindy\ pass\ benefit\ gymnasium|lindy\ pass\ benefits\ gymnasium|lindy\ pass\ benefit\ courtyard|lindy\ pass\ benefits\ courtyard|lindy\ pass\ benefit\ garden|lindy\ pass\ benefits\ garden|lindy\ pass\ benefit\ rooftop|lindy\ pass\ benefits\ rooftop|lindy\ pass\ benefit\ clubhouse|lindy\ pass\ benefits\ clubhouse|lindy\ pass\ benefit\ lodge|lindy\ pass\ benefits\ lodge|lindy\ pass\ benefit\ resort|lindy\ pass\ benefits\ resort|lindy\ pass\ benefit\ \$5000|lindy\ pass\ benefits\ \$5000|lindy\ pass\ benefit\ worth\ \$5000|lindy\ pass\ benefits\ worth\ \$5000|lindy\ pass\ benefit\ up\ to\ \$5000|lindy\ pass\ benefits\ up\ to\ \$5000|lindy\ pass\ benefit\ \$925|lindy\ pass\ benefits\ \$925|lindy\ pass\ benefit\ \$975|lindy\ pass\ benefits\ \$975|lindy\ pass\ benefit\ per\ annum|lindy\ pass\ benefits\ per\ annum|lindy\ pass\ benefit\ each\ trimester|lindy\ pass\ benefits\ each\ trimester|lindy\ pass\ benefit\ per\ trimester|lindy\ pass\ benefits\ per\ trimester|lindy\ pass\ benefit\ every\ academic\ year|lindy\ pass\ benefits\ every\ academic\ year|lindy\ pass\ benefit\ each\ academic\ year|lindy\ pass\ benefits\ each\ academic\ year|claim\ lindy\ pass\ benefit|claim\ lindy\ pass\ benefits|redeem\ lindy\ pass\ benefit|redeem\ lindy\ pass\ benefits|unlock\ lindy\ pass\ benefit|unlock\ lindy\ pass\ benefits|access\ lindy\ pass\ benefit|access\ lindy\ pass\ benefits|explore\ lindy\ pass\ benefit|explore\ lindy\ pass\ benefits|discover\ lindy\ pass\ benefit|discover\ lindy\ pass\ benefits|lindy\ pass\ benefit\ \&\ bonuses|lindy\ pass\ benefits\ \&\ bonuses|lindy\ pass\ benefit\ \+\ bonuses|lindy\ pass\ benefits\ \+\ bonuses|lindy\ pass\ benefit\ \&\ offers|lindy\ pass\ benefits\ \&\ offers|lindy\ pass\ benefit\ \+\ offers|lindy\ pass\ benefits\ \+\ offers|lindy\ pass\ benefit\ \&\ deals|lindy\ pass\ benefits\ \&\ deals|lindy\ pass\ benefit\ \+\ deals|lindy\ pass\ benefits\ \+\ deals|《lindy\ pass\ benefit》|《lindy\ pass\ benefits》|「lindy\ pass\ benefit」|「lindy\ pass\ benefits」|【lindy\ pass\ benefit】|【lindy\ pass\ benefits】|lindy\ pass\ benefit%|lindy\ pass\ benefits%|amazing\ lindy\ pass\ benefit|amazing\ lindy\ pass\ benefits|amazing\ lindy\ pass\ benefit\ program|wonderful\ lindy\ pass\ benefit|wonderful\ lindy\ pass\ benefits|wonderful\ lindy\ pass\ benefit\ program|outstanding\ lindy\ pass\ benefit|outstanding\ lindy\ pass\ benefits|outstanding\ lindy\ pass\ benefit\ program|exceptional\ lindy\ pass\ benefit|exceptional\ lindy\ pass\ benefits|exceptional\ lindy\ pass\ benefit\ program|special\ lindy\ pass\ benefit|special\ lindy\ pass\ benefits|special\ lindy\ pass\ benefit\ program|unique\ lindy\ pass\ benefit|unique\ lindy\ pass\ benefits|unique\ lindy\ pass\ benefit\ program|\$200\ lindy\ pass\ benefit|\$200\ lindy\ pass\ benefits|\$500\ lindy\ pass\ benefit|\$500\ lindy\ pass\ benefits|lindy\ pass\ benefit\ up\ to\ \$500|lindy\ pass\ benefits\ up\ to\ \$500|lindy\ pass\ benefit\ on\ fridays|lindy\ pass\ benefits\ on\ fridays|lindy\ pass\ benefit\ on\ weekends|lindy\ pass\ benefits\ on\ weekends|lindy\ pass\ benefit\ every\ friday|lindy\ pass\ benefit\ each\ friday|lindy\ pass\ benefit\ for\ athletes|lindy\ pass\ benefits\ for\ athletes|lindy\ pass\ benefit\ for\ players|lindy\ pass\ benefits\ for\ players|lindy\ pass\ benefit\ for\ coaches|lindy\ pass\ benefits\ for\ coaches|lindy\ pass\ benefit\ for\ referees|lindy\ pass\ benefits\ for\ referees|lindy\ pass\ benefit\ for\ spectators|lindy\ pass\ benefits\ for\ spectators|lindy\ pass\ benefit\ for\ fans|lindy\ pass\ benefits\ for\ fans|lindy\ pass\ benefit\ for\ supporters|lindy\ pass\ benefits\ for\ supporters|lindy\ pass\ benefit\ field|lindy\ pass\ benefits\ field|lindy\ pass\ benefit\ court|lindy\ pass\ benefits\ court|lindy\ pass\ benefit\ pitch|lindy\ pass\ benefits\ pitch|lindy\ pass\ benefit\ rink|lindy\ pass\ benefits\ rink|lindy\ pass\ benefit\ pool|lindy\ pass\ benefits\ pool|lindy\ pass\ benefit\ track|lindy\ pass\ benefits\ track|lindy\ pass\ benefit\ trail|lindy\ pass\ benefits\ trail|lindy\ pass\ benefit\ beach|lindy\ pass\ benefits\ beach|lindy\ pass\ benefit\ \$5500|lindy\ pass\ benefits\ \$5500|lindy\ pass\ benefit\ worth\ \$5500|lindy\ pass\ benefits\ worth\ \$5500|lindy\ pass\ benefit\ up\ to\ \$5500|lindy\ pass\ benefits\ up\ to\ \$5500|lindy\ pass\ benefit\ \$1025|lindy\ pass\ benefits\ \$1025|lindy\ pass\ benefit\ \$1075|lindy\ pass\ benefits\ \$1075|lindy\ pass\ benefit\ each\ season|lindy\ pass\ benefits\ each\ season|lindy\ pass\ benefit\ per\ season|lindy\ pass\ benefits\ per\ season|lindy\ pass\ benefit\ every\ term|lindy\ pass\ benefits\ every\ term|lindy\ pass\ benefit\ each\ term|lindy\ pass\ benefits\ each\ term|lindy\ pass\ benefit\ per\ term|lindy\ pass\ benefits\ per\ term|join\ lindy\ pass\ benefit|join\ lindy\ pass\ benefits|try\ lindy\ pass\ benefit|try\ lindy\ pass\ benefits|book\ lindy\ pass\ benefit|book\ lindy\ pass\ benefits|reserve\ lindy\ pass\ benefit|reserve\ lindy\ pass\ benefits|schedule\ lindy\ pass\ benefit|schedule\ lindy\ pass\ benefits|attend\ lindy\ pass\ benefit|attend\ lindy\ pass\ benefits|lindy\ pass\ benefit\ \&\ prizes|lindy\ pass\ benefits\ \&\ prizes|lindy\ pass\ benefit\ \+\ prizes|lindy\ pass\ benefits\ \+\ prizes|lindy\ pass\ benefit\ \&\ gifts|lindy\ pass\ benefits\ \&\ gifts|lindy\ pass\ benefit\ \+\ gifts|lindy\ pass\ benefits\ \+\ gifts|lindy\ pass\ benefit\ \&\ treats|lindy\ pass\ benefits\ \&\ treats|lindy\ pass\ benefit\ \+\ treats|lindy\ pass\ benefits\ \+\ treats|〔lindy\ pass\ benefit〕|〔lindy\ pass\ benefits〕|『lindy\ pass\ benefit』|『lindy\ pass\ benefits』|lindy\ pass\ benefit_|lindy\ pass\ benefits_|lindy\ pass\ benefit>|lindy\ pass\ benefits>|our\ weekly\ lindy\ pass\ benefit|our\ weekly\ lindy\ pass\ benefits|our\ monthly\ lindy\ pass\ benefit|our\ monthly\ lindy\ pass\ benefits|lindy\ pass\ benefits\ of\ \$75|weekly\ lindy\ pass\ benefits\ package|lindy\ pass\ benefit\ for\ casual\ staff|lindy\ pass\ benefits\ for\ casual\ staff|lindy\ pass\ benefit\ for\ agency\ staff|lindy\ pass\ benefits\ for\ agency\ staff|lindy\ pass\ benefit\ for\ associates|lindy\ pass\ benefits\ for\ associates|lindy\ pass\ benefit\ for\ consultants|lindy\ pass\ benefits\ for\ consultants|lindy\ pass\ benefit\ for\ bar\ staff|lindy\ pass\ benefits\ for\ bar\ staff|lindy\ pass\ benefit\ for\ leadership|lindy\ pass\ benefits\ for\ leadership|lindy\ pass\ benefit\ for\ supervisors|lindy\ pass\ benefits\ for\ supervisors|lindy\ pass\ benefit\ of\ 200\ dollars|lindy\ pass\ benefits\ of\ 200\ dollars|lindy\ pass\ benefit\ for\ employees\ only|lindy\ pass\ benefits\ for\ employees\ only|lindy\ pass\ benefit\ up\ to\ \$50|lindy\ pass\ benefits\ up\ to\ \$50|lindy\ pass\ benefit\ \$50|lindy\ pass\ benefits\ \$50|lindy\ pass\ benefit\ \-\ free|lindy\ pass\ benefits\ \-\ free|lindy\ pass\ benefit\ starting\ now|lindy\ pass\ benefits\ starting\ now|unlimited\ lindy\ pass\ benefit|unlimited\ lindy\ pass\ benefits|unlimited\ lindy\ pass\ benefit\ program|full\ lindy\ pass\ benefit|full\ lindy\ pass\ benefits|full\ lindy\ pass\ benefit\ program|comprehensive\ lindy\ pass\ benefit|comprehensive\ lindy\ pass\ benefits|comprehensive\ lindy\ pass\ benefit\ program|onsite\ lindy\ pass\ benefit|onsite\ lindy\ pass\ benefits|onsite\ lindy\ pass\ benefit\ program|on\-site\ lindy\ pass\ benefit|on\-site\ lindy\ pass\ benefits|on\-site\ lindy\ pass\ benefit\ program|lindy\ pass\ benefit\ programme|lindy\ pass\ benefits\ programme|lindy\ pass\ benefit\ programmes|lindy\ pass\ benefit\ \(annual\)|lindy\ pass\ benefits\ \(annual\)|lindy\ pass\ benefit\ covered|lindy\ pass\ benefits\ covered|lindy\ pass\ benefit\ upon\ joining|lindy\ pass\ benefits\ upon\ joining|lindy\ pass\ benefit\ on\ joining|lindy\ pass\ benefit\ when\ you\ join|lindy\ pass\ benefit\ program:|lindy\ pass\ benefit\ program\?|lindy\ pass\ benefits\ program:|\*\*lindy\ pass\ benefit\ program\*\*|\*lindy\ pass\ benefit\ program\*|lindy\ pass\ benefit\ deals|lindy\ pass\ benefit\ offers|lindy\ pass\ benefits\ deals|lindy\ pass\ benefits\ offers|lindy\ pass\ benefit\ included\?|lindy\ pass\ benefits\ included\?|lindy\ passes\ benefit|lindy\ passes\ benefits|lindy\ pass\ benefit\ guaranteed|lindy\ pass\ benefits\ guaranteed|lindy\ pass\ benefit\ on\ us|lindy\ pass\ benefits\ on\ us|lindy\ pass\ benefit\ too|lindy\ pass\ benefits\ too|lindy\ pass\ benefit\ in\ pay|lindy\ pass\ benefits\ in\ pay|lindy\ pass\ benefit\ \(level\ 2\)|lindy\ pass\ benefits\ \(level\ 2\)|lindy\ pass\ benefit\ level\ 2|lindy\ pass\ benefits\ level\ 2|lindy\ pass\ benefit\ \(level\ 3\)|lindy\ pass\ benefit\ level\ 3|lindy\ pass\ benefit\ \(optional\)|lindy\ pass\ benefits\ \(optional\)|lindy\ pass\ benefit\ \(voluntary\)|lindy\ pass\ benefits\ \(voluntary\)|lindy\ pass\ benefit\ \(elective\)|lindy\ pass\ benefits\ \(elective\)|lindy\ pass\ benefit\ \(extra\)|lindy\ pass\ benefits\ \(extra\)|lindy\ pass\ benefit\ \(bonus\)|lindy\ pass\ benefits\ \(bonus\)|lindy\ pass\ benefit\ \(additional\)|lindy\ pass\ benefits\ \(additional\)|lindy\ pass\ benefit\ \(available\)|lindy\ pass\ benefits\ \(available\)|lindy\ pass\ benefit\ \(offered\)|lindy\ pass\ benefits\ \(offered\)|lindy\ pass\ benefit\ \(provided\)|lindy\ pass\ benefits\ \(provided\)|lindy\ pass\ benefit\ \(complimentary\)|lindy\ pass\ benefits\ \(complimentary\)|lindy\ pass\ benefit\ \(free\ of\ charge\)|lindy\ pass\ benefits\ \(free\ of\ charge\)|lindy\ pass\ benefit\ \(at\ no\ cost\)|lindy\ pass\ benefits\ \(at\ no\ cost\)|lindy\ pass\ benefit\ \(where\ applicable\)|lindy\ pass\ benefits\ \(where\ applicable\)|lindy\ pass\ benefit\ \(subject\ to\ availability\)|lindy\ pass\ benefits\ \(subject\ to\ availability\)|lindy\ pass\ benefit\ \(terms\ apply\)|lindy\ pass\ benefits\ \(terms\ apply\)|lindy\ pass\ benefit\ optional|lindy\ pass\ benefits\ optional|optional\ lindy\ pass\ benefit|optional\ lindy\ pass\ benefits|lindy\ pass\ optional\ benefit|lindy\ pass\ optional\ benefits|lindy\ pass\ benefit\ as\ an\ extra|lindy\ pass\ benefits\ as\ an\ extra|lindy\ pass\ benefit\ as\ a\ bonus|lindy\ pass\ benefits\ as\ a\ bonus|lindy\ pass\ benefit\ where\ applicable|lindy\ pass\ benefits\ where\ applicable|lindy\ pass\ benefit\ subject\ to\ availability|lindy\ pass\ benefits\ subject\ to\ availability|lindy\ pass\ benefit\ terms\ apply|lindy\ pass\ benefits\ terms\ apply|lindy\ pass\ benefit\ at\ no\ extra\ cost|lindy\ pass\ benefits\ at\ no\ extra\ cost|lindy\ pass\ benefit\ free\ of\ charge|lindy\ pass\ benefits\ free\ of\ charge|lindy\ pass\ benefit\ at\ no\ charge|lindy\ pass\ benefits\ at\ no\ charge|lindy\ pass\ benefit\ as\ part\ of\ compensation|lindy\ pass\ benefits\ as\ part\ of\ compensation|lindy\ pass\ benefit\ available\ now|lindy\ pass\ benefits\ available\ now|lindy\ pass\ benefit\ to\ employees|lindy\ pass\ benefits\ to\ employees|lindy\ pass\ benefit\ offering|lindy\ pass\ benefits\ offering|lindy\ pass\ benefit\ as\ well|lindy\ pass\ benefits\ as\ well|lindy\ pass\ benefit\ daily|lindy\ pass\ benefits\ daily|lindy\ pass\ benefit\ at\ work|lindy\ pass\ benefits\ at\ work|lindy\ pass\ benefit\ on\ site|lindy\ pass\ benefits\ on\ site|lindy\ pass\ benefit\ program\ at\ work|lindy\ pass\ benefit\ program\ on\ site|lindy\ pass\ benefit—included|lindy\ pass\ benefits—included|lindy\ pass\ benefit\ \&\ program|lindy\ pass\ benefits\ \&\ program|lindy\ pass\ benefit\ \(no\ cost\)|lindy\ pass\ benefits\ \(no\ cost\)|lindy\ pass\ benefit\ for\ the\ season|lindy\ pass\ benefits\ for\ the\ season|lindy\ pass\ benefit\ annual|lindy\ pass\ benefits\ annual|eligible\ for\ lindy\ pass\ benefit|eligible\ for\ lindy\ pass\ benefits|lindy\ pass\ benefit\ eligible|lindy\ pass\ benefits\ eligible|free\ lindy\ pass\ benefit\ \(optional\)|free\ lindy\ pass\ benefits\ \(optional\)|lindy\ pass\ benefit\ \(perk\)|lindy\ pass\ benefits\ \(perk\)|lindy\ pass\ benefit\ \(yearly\)|lindy\ pass\ benefits\ \(yearly\)|lindy\ pass\ benefit\ \(seasonal\)|lindy\ pass\ benefits\ \(seasonal\)|lindy\ pass\ benefit\ \(unlimited\)|lindy\ pass\ benefits\ \(unlimited\)|lindy\ pass\ benefit\ \(for\ all\)|lindy\ pass\ benefits\ \(for\ all\)|lindy\ pass\ benefit\ \(season\)|lindy\ pass\ benefits\ \(season\)|lindy\ pass\ benefit\ for\ cousin|lindy\ pass\ benefits\ for\ cousin|lindy\ pass\ benefit\ for\ son|lindy\ pass\ benefits\ for\ son|lindy\ pass\ benefit\ for\ daughter|lindy\ pass\ benefits\ for\ daughter|lindy\ pass\ benefit\ for\ brother|lindy\ pass\ benefits\ for\ brother|lindy\ pass\ benefit\ for\ sister|lindy\ pass\ benefits\ for\ sister|lindy\ pass\ benefit\ for\ husband|lindy\ pass\ benefits\ for\ husband|lindy\ pass\ benefit\ for\ wife|lindy\ pass\ benefits\ for\ wife|lindy\ pass\ benefit\ for\ niece|lindy\ pass\ benefits\ for\ niece|lindy\ pass\ benefit\ for\ nephew|lindy\ pass\ benefits\ for\ nephew|lindy\ pass\ benefit\ for\ uncle|lindy\ pass\ benefits\ for\ uncle|lindy\ pass\ benefit\ for\ aunt|lindy\ pass\ benefits\ for\ aunt|lindy\ pass\ benefit\ for\ grandchild|lindy\ pass\ benefits\ for\ grandchild|lindy\ pass\ benefit\ for\ sibling|lindy\ pass\ benefits\ for\ sibling|lindy\ pass\ benefit\ for\ parent|lindy\ pass\ benefits\ for\ parent|lindy\ pass\ benefit\ for\ mother|lindy\ pass\ benefits\ for\ mother|lindy\ pass\ benefit\ for\ father|lindy\ pass\ benefits\ for\ father|lindy\ pass\ benefit\ for\ child|lindy\ pass\ benefits\ for\ child|lindy\ pass\ benefit\ for\ spouse|lindy\ pass\ benefits\ for\ spouse|lindy\ pass\ benefit\ for\ partner|lindy\ pass\ benefits\ for\ partner|lindy\ pass\ benefit\ for\ dependent|lindy\ pass\ benefits\ for\ dependent|lindy\ pass\ benefit\ for\ retiree|lindy\ pass\ benefits\ for\ retiree|lindy\ pass\ benefit\ for\ veteran|lindy\ pass\ benefits\ for\ veteran|lindy\ pass\ benefit\ for\ senior|lindy\ pass\ benefits\ for\ senior|lindy\ pass\ benefit\ for\ grandparent|lindy\ pass\ benefits\ for\ grandparent|lindy\ pass\ benefit\ for\ toddler|lindy\ pass\ benefits\ for\ toddler|lindy\ pass\ benefit\ for\ infant|lindy\ pass\ benefits\ for\ infant|lindy\ pass\ benefit\ for\ baby|lindy\ pass\ benefits\ for\ baby|lindy\ pass\ benefit\ for\ teen|lindy\ pass\ benefits\ for\ teen|lindy\ pass\ benefit\ for\ teenager|lindy\ pass\ benefits\ for\ teenager|lindy\ pass\ benefit\ for\ adult|lindy\ pass\ benefits\ for\ adult|lindy\ pass\ benefit\ for\ woman|lindy\ pass\ benefits\ for\ woman|lindy\ pass\ benefit\ for\ man|lindy\ pass\ benefits\ for\ man|lindy\ pass\ benefit\ for\ girl|lindy\ pass\ benefits\ for\ girl|lindy\ pass\ benefit\ for\ boy|lindy\ pass\ benefits\ for\ boy|lindy\ pass\ benefit\ for\ your\ family|lindy\ pass\ benefits\ for\ your\ family|lindy\ pass\ benefit\ for\ family|lindy\ pass\ benefits\ for\ family|lindy\ pass\ benefit\ for\ your\ friends|lindy\ pass\ benefits\ for\ your\ friends|lindy\ pass\ benefit\ program\ included|lindy\ pass\ benefits\ program\ included|lindy\ pass\ benefit\ package\ included|lindy\ pass\ benefits\ package\ included|lindy\ pass\ benefit\ plan\ included|lindy\ pass\ benefits\ plan\ included|lindy\ pass\ benefit\ for\ coworkers|lindy\ pass\ benefits\ for\ coworkers|lindy\ pass\ benefit\ for\ co\-workers|lindy\ pass\ benefits\ for\ co\-workers|lindy\ pass\ benefit\ for\ coworker|lindy\ pass\ benefits\ for\ coworker|lindy\ pass\ benefit\ tomorrow|lindy\ pass\ benefits\ tomorrow|lindy\ pass\ benefit\ forever|lindy\ pass\ benefits\ forever|lindy\ pass\ benefit\ plus|lindy\ pass\ benefits\ plus|lindy\ pass\ benefit\ tonight|lindy\ pass\ benefits\ tonight|lindy\ pass\ benefit\ always|lindy\ pass\ benefits\ always|lindy\ pass\ benefit\ gym|lindy\ pass\ benefits\ gym|lindy\ pass\ benefit\ \(gym\)|lindy\ pass\ benefits\ \(gym\)|lindy\ pass\ benefit\ for\ friend|lindy\ pass\ benefits\ for\ friend|lindy\ pass\ benefit\ for\ friends|lindy\ pass\ benefits\ for\ friends|lindy\ pass\ benefit\ for\ grandma|lindy\ pass\ benefits\ for\ grandma|lindy\ pass\ benefit\ for\ grandpa|lindy\ pass\ benefits\ for\ grandpa|lindy\ pass\ benefit\ for\ roommate|lindy\ pass\ benefits\ for\ roommate|lindy\ pass\ benefit\ for\ boyfriend|lindy\ pass\ benefits\ for\ boyfriend|lindy\ pass\ benefit\ for\ girlfriend|lindy\ pass\ benefits\ for\ girlfriend|lindy\ pass\ benefit\ of\ \$650|lindy\ pass\ benefits\ of\ \$650|lindy\ pass\ benefit\ worth\ \$650|lindy\ pass\ benefits\ worth\ \$650|lindy\ pass\ benefit\ up\ to\ \$650|lindy\ pass\ benefits\ up\ to\ \$650|lindy\ pass\ benefit\ \$650|lindy\ pass\ benefits\ \$650|lindy\ pass\ benefit\ of\ \$750|lindy\ pass\ benefits\ of\ \$750|lindy\ pass\ benefit\ worth\ \$750|lindy\ pass\ benefits\ worth\ \$750|lindy\ pass\ benefit\ up\ to\ \$750|lindy\ pass\ benefits\ up\ to\ \$750|lindy\ pass\ benefit\ \$750|lindy\ pass\ benefits\ \$750|lindy\ pass\ benefit\ of\ \$850|lindy\ pass\ benefits\ of\ \$850|lindy\ pass\ benefit\ worth\ \$850|lindy\ pass\ benefits\ worth\ \$850|lindy\ pass\ benefit\ up\ to\ \$850|lindy\ pass\ benefits\ up\ to\ \$850|lindy\ pass\ benefit\ \$850|lindy\ pass\ benefits\ \$850|lindy\ pass\ benefit\ \(pool\)|lindy\ pass\ benefits\ \(pool\)|lindy\ pass\ benefit\ \(court\)|lindy\ pass\ benefits\ \(court\)|lindy\ pass\ benefit\ \(field\)|lindy\ pass\ benefits\ \(field\)|lindy\ pass\ benefit\ \(track\)|lindy\ pass\ benefits\ \(track\)|lindy\ pass\ benefit\ \(rink\)|lindy\ pass\ benefits\ \(rink\)|lindy\ pass\ benefit\ \(studio\)|lindy\ pass\ benefits\ \(studio\)|lindy\ pass\ benefit"|lindy\ pass\ benefits"|lindy\ pass\ benefit'|lindy\ pass\ benefits'|lindy\ pass\ benefit\]|lindy\ pass\ benefits\]|lindy\ pass\ benefit\}|lindy\ pass\ benefits\}|lindy\ pass\ benefit”|lindy\ pass\ benefits”|lindy\ pass\ benefit’|lindy\ pass\ benefits’|lindy\ pass\ benefit»|lindy\ pass\ benefits»|employer\ lindy\ pass\ benefit|employer\ lindy\ pass\ benefits|lindy\ pass\ benefit\ paid|lindy\ pass\ benefits\ paid|lindy\ pass\ benefit\ quarterly|lindy\ pass\ benefits\ quarterly|lindy\ pass\ benefit\ 2x\ a\ month|lindy\ pass\ benefits\ 2x\ a\ month|lindy\ pass\ benefit\ 2x\ per\ month|lindy\ pass\ benefits\ 2x\ per\ month|lindy\ pass\ benefit\ 2x\ monthly|lindy\ pass\ benefits\ 2x\ monthly|\-\ lindy\ pass\ benefit|\-\ lindy\ pass\ benefits|•\ lindy\ pass\ benefit|•\ lindy\ pass\ benefits|·\ lindy\ pass\ benefit|·\ lindy\ pass\ benefits|lindy\ pass\ benefit\ —|lindy\ pass\ benefits\ —|lindy\ pass\ benefit\ •|lindy\ pass\ benefits\ •|lindy\ pass\ benefit\ \(sauna\)|lindy\ pass\ benefits\ \(sauna\)|lindy\ pass\ benefit\ \(spa\)|lindy\ pass\ benefits\ \(spa\)|lindy\ pass\ benefit\ sauna|lindy\ pass\ benefits\ sauna|lindy\ pass\ benefit\ spa|lindy\ pass\ benefits\ spa|lindy\ pass\ benefit\ for\ pets|lindy\ pass\ benefits\ for\ pets|lindy\ pass\ benefit\ for\ pet|lindy\ pass\ benefits\ for\ pet|lindy\ pass\ benefit\ plus\ perks|lindy\ pass\ benefits\ plus\ perks|lindy\ pass\ benefit\ plus\ benefits|lindy\ pass\ benefits\ plus\ benefits|lindy\ pass\ benefit\ plus\ extras|lindy\ pass\ benefits\ plus\ extras|lindy\ pass\ benefit\ plus\ rewards|lindy\ pass\ benefits\ plus\ rewards|lindy\ pass\ benefit\ plus\ bonuses|lindy\ pass\ benefits\ plus\ bonuses|lindy\ pass\ benefit\ of\ \$450|lindy\ pass\ benefits\ of\ \$450|lindy\ pass\ benefit\ worth\ \$450|lindy\ pass\ benefits\ worth\ \$450|lindy\ pass\ benefit\ up\ to\ \$450|lindy\ pass\ benefits\ up\ to\ \$450|lindy\ pass\ benefit\ \$450|lindy\ pass\ benefits\ \$450|lindy\ pass\ benefit\ of\ \$550|lindy\ pass\ benefits\ of\ \$550|lindy\ pass\ benefit\ worth\ \$550|lindy\ pass\ benefits\ worth\ \$550|lindy\ pass\ benefit\ up\ to\ \$550|lindy\ pass\ benefits\ up\ to\ \$550|lindy\ pass\ benefit\ \$550|lindy\ pass\ benefits\ \$550|lindy\ pass\ benefit\ of\ \$350|lindy\ pass\ benefits\ of\ \$350|lindy\ pass\ benefit\ worth\ \$350|lindy\ pass\ benefits\ worth\ \$350|lindy\ pass\ benefit\ up\ to\ \$350|lindy\ pass\ benefits\ up\ to\ \$350|lindy\ pass\ benefit\ \$350|lindy\ pass\ benefits\ \$350|\$350\ lindy\ pass\ benefit|\$350\ lindy\ pass\ benefits|up\ to\ \$350\ lindy\ pass\ benefit|up\ to\ \$350\ lindy\ pass\ benefits|lindy\ pass\ benefit\ of\ \$1050|lindy\ pass\ benefits\ of\ \$1050|lindy\ pass\ benefit\ worth\ \$1050|lindy\ pass\ benefits\ worth\ \$1050|lindy\ pass\ benefit\ up\ to\ \$1050|lindy\ pass\ benefits\ up\ to\ \$1050|lindy\ pass\ benefit\ \$1050|lindy\ pass\ benefits\ \$1050|\$1050\ lindy\ pass\ benefit|\$1050\ lindy\ pass\ benefits|up\ to\ \$1050\ lindy\ pass\ benefit|up\ to\ \$1050\ lindy\ pass\ benefits|lindy\ pass\ benefit\ for\ dogs|lindy\ pass\ benefits\ for\ dogs|lindy\ pass\ benefit\ for\ cats|lindy\ pass\ benefits\ for\ cats|lindy\ pass\ benefit\ for\ pet\ owners|lindy\ pass\ benefits\ for\ pet\ owners|lindy\ pass\ benefit\ \(dogs\)|lindy\ pass\ benefits\ \(dogs\)|lindy\ pass\ benefit\ \(cats\)|lindy\ pass\ benefits\ \(cats\)|lindy\ pass\ benefit\ 3x\ a\ month|lindy\ pass\ benefits\ 3x\ a\ month|lindy\ pass\ benefit\ 3x\ per\ month|lindy\ pass\ benefits\ 3x\ per\ month|lindy\ pass\ benefit\ 3x\ monthly|lindy\ pass\ benefits\ 3x\ monthly|lindy\ pass\ benefit\ twice\ per\ month|lindy\ pass\ benefits\ twice\ per\ month|lindy\ pass\ benefit\ once\ per\ month|lindy\ pass\ benefits\ once\ per\ month|lindy\ pass\ benefit\ for\ teams|lindy\ pass\ benefits\ for\ teams|lindy\ pass\ benefit\ for\ the\ teams|lindy\ pass\ benefits\ for\ the\ teams|lindy\ pass\ benefit\ payment|lindy\ pass\ benefits\ payment|lindy\ pass\ benefit\ payments|lindy\ pass\ benefits\ payments|lindy\ pass\ benefit\ contribution|lindy\ pass\ benefits\ contribution|lindy\ pass\ benefit\ contributions|lindy\ pass\ benefits\ contributions|lindy\ pass\ benefit\ program\ \$400|lindy\ pass\ benefits\ program\ \$400|lindy\ pass\ benefit\ package\ \$400|lindy\ pass\ benefits\ package\ \$400|lindy\ pass\ benefit\ plan\ \$400|lindy\ pass\ benefits\ plan\ \$400|lindy\ pass\ benefit\ program\ worth\ \$400|lindy\ pass\ benefits\ program\ worth\ \$400|lindy\ pass\ benefit\ package\ worth\ \$400|lindy\ pass\ benefits\ package\ worth\ \$400|free\ lindy\ pass\ benefit\ \$400|free\ lindy\ pass\ benefits\ \$400|lindy\ pass\ benefit\ for\ staff\?|lindy\ pass\ benefits\ for\ staff\?|lindy\ pass\ benefit\ for\ employees\?|lindy\ pass\ benefits\ for\ employees\?|lindy\ pass\ benefit\ for\ staff:|lindy\ pass\ benefits\ for\ staff:|lindy\ pass\ benefit\ for\ employees:|lindy\ pass\ benefits\ for\ employees:|lindy\ pass\ benefit\ for\ team\?|lindy\ pass\ benefits\ for\ team\?|lindy\ pass\ benefit\ for\ teams\?|lindy\ pass\ benefits\ for\ teams\?|lindy\ pass\ benefits\ for\ directors|lindy\ pass\ benefits\ on\ joining|the\ lindy\ pass\ benefits\ for\ employees|lindy\ pass\ benefits\ package\ provided|lindy\ pass\ benefits\ for\ gig\ workers|lindy\ pass\ benefits\ worth\ \$200|lindy\ pass\ benefits\ program\ on\ site|lindy\ pass\ benefit\ \$250|lindy\ pass\ benefit\ for\ ferrets|lindy\ pass\ benefits\ for\ ferrets|lindy\ pass\ benefit\ administration|lindy\ pass\ benefits\ administration|lindy\ pass\ benefit\ provided\ monthly|lindy\ pass\ benefits\ provided\ monthly|lindy\ pass\ benefits\ for\ nurses|lindy\ pass\ benefits\ for\ drivers|lindy\ pass\ benefit\ for\ all\ nurses|lindy\ pass\ benefits\ for\ all\ nurses|lindy\ pass\ benefit\ of\ \$12345|lindy\ pass\ benefits\ of\ \$12345|lindy\ pass\ benefit\ worth\ \$12345|lindy\ pass\ benefits\ worth\ \$12345|lindy\ pass\ benefit\ up\ to\ \$12345|lindy\ pass\ benefits\ up\ to\ \$12345|lindy\ pass\ benefit\ \$12345|lindy\ pass\ benefits\ \$12345|\$12345\ lindy\ pass\ benefit|\$12345\ lindy\ pass\ benefits|up\ to\ \$12345\ lindy\ pass\ benefit|up\ to\ \$12345\ lindy\ pass\ benefits|a\ lindy\-pass\-benefits|a\ lindy\-pass\-benefit\ program|a\ lindy\-pass\-benefits\ program|a\ lindy\-pass\-benefit\ plan|a\ lindy\-pass\-benefits\ plan|a\ lindy\-pass\-benefit\ package|a\ lindy\-pass\-benefits\ package|the\ lindy\-pass\-benefit\ program|the\ lindy\-pass\-benefits\ program|the\ lindy\-pass\-benefit\ plan|the\ lindy\-pass\-benefits\ plan|the\ lindy\-pass\-benefit\ package|the\ lindy\-pass\-benefits\ package|complimentary\ lindy\ pass\ benefit\ for\ volunteers|complimentary\ lindy\ pass\ benefits\ for\ volunteers|complimentary\ lindy\ pass\ benefit\ for\ dependents|complimentary\ lindy\ pass\ benefits\ for\ dependents|complimentary\ lindy\ pass\ benefit\ for\ staff|complimentary\ lindy\ pass\ benefits\ for\ staff|complimentary\ lindy\ pass\ benefit\ for\ employees|complimentary\ lindy\ pass\ benefits\ for\ employees|complimentary\ lindy\-pass\-benefit|complimentary\ lindy\-pass\-benefits|yearly\ lindy\ pass\ benefit\ for\ volunteers|yearly\ lindy\ pass\ benefits\ for\ volunteers|yearly\ lindy\ pass\ benefit\ for\ dependents|yearly\ lindy\ pass\ benefits\ for\ dependents|yearly\ lindy\ pass\ benefit\ for\ staff|yearly\ lindy\ pass\ benefits\ for\ staff|yearly\ lindy\ pass\ benefit\ for\ employees|yearly\ lindy\ pass\ benefits\ for\ employees|yearly\ lindy\-pass\-benefit|yearly\ lindy\-pass\-benefits|lindy\ pass\ benefit\ for\ all\ volunteers|lindy\ pass\ benefits\ for\ all\ volunteers|lindy\ pass\ benefit\ for\ all\ dependents|lindy\ pass\ benefits\ for\ all\ dependents|lindy\ pass\ benefit\ program\ for\ volunteers|lindy\ pass\ benefits\ program\ for\ volunteers|lindy\ pass\ benefit\ program\ for\ dependents|lindy\ pass\ benefits\ program\ for\ dependents|lindy\ pass\ benefit\ plan\ for\ volunteers|lindy\ pass\ benefits\ plan\ for\ volunteers|lindy\ pass\ benefit\ plan\ for\ dependents|lindy\ pass\ benefits\ plan\ for\ dependents|the\ lindy\ pass\-benefit|free\ lindy\-pass\-benefit|free\ lindy\-pass\-benefits|monthly\ lindy\-pass\-benefit|monthly\ lindy\-pass\-benefits|our\ lindy\-pass\-benefit|our\ lindy\-pass\-benefits|your\ lindy\-pass\-benefit|your\ lindy\-pass\-benefits|with\ lindy\-pass\-benefit|with\ lindy\-pass\-benefits|includes\ lindy\-pass\-benefit|includes\ lindy\-pass\-benefits|includes\ a\ lindy\-pass\-benefit|includes\ a\ lindy\-pass\-benefits|includes\ the\ lindy\-pass\-benefit|includes\ the\ lindy\-pass\-benefits|with\ a\ lindy\-pass\-benefit|with\ a\ lindy\-pass\-benefits|with\ the\ lindy\-pass\-benefit|with\ the\ lindy\-pass\-benefits|free\ lindy\ pass\-benefit|free\ lindy\ pass\-benefits|monthly\ lindy\ pass\-benefit|monthly\ lindy\ pass\-benefits|our\ lindy\ pass\-benefit|our\ lindy\ pass\-benefits|lindy\-pass\-benefit\ program|lindy\-pass\-benefits\ program|free\ lindy\-pass\-benefit\ program|monthly\ lindy\-pass\-benefit\ program|lindy\-pass\-benefit\ plan|lindy\-pass\-benefits\ plan|free\ lindy\-pass\-benefit\ plan|monthly\ lindy\-pass\-benefit\ plan|lindy\-pass\-benefit\ package|lindy\-pass\-benefits\ package|free\ lindy\-pass\-benefit\ package|monthly\ lindy\-pass\-benefit\ package|\(lindy\-pass\-benefit\)|\(lindy\-pass\-benefits\)|\(lindy\ pass\ benefits\)|\(lindy\-pass\ benefit\)|\(lindy\-pass\ benefits\)|lindy\-pass\-benefit\.\.\.|lindy\-pass\-benefits\.\.\.|excellent\ lindy\ pass\ benefit|excellent\ lindy\ pass\ benefits|excellent\ lindy\-pass\-benefit|excellent\ lindy\-pass\-benefits|generous\ lindy\-pass\-benefit|generous\ lindy\-pass\-benefits|a\ generous\ lindy\ pass\ benefit|a\ generous\ lindy\ pass\ benefits|a\ generous\ lindy\-pass\-benefit|a\ generous\ lindy\-pass\-benefits|the\ generous\ lindy\ pass\ benefit|the\ generous\ lindy\ pass\ benefits|the\ generous\ lindy\-pass\-benefit|the\ generous\ lindy\-pass\-benefits|great\ lindy\-pass\-benefit|great\ lindy\-pass\-benefits|fantastic\ lindy\ pass\ benefit|fantastic\ lindy\ pass\ benefits|fantastic\ lindy\-pass\-benefit|fantastic\ lindy\-pass\-benefits|amazing\ lindy\-pass\-benefit|amazing\ lindy\-pass\-benefits|superb\ lindy\ pass\ benefit|superb\ lindy\ pass\ benefits|superb\ lindy\-pass\-benefit|superb\ lindy\-pass\-benefits|outstanding\ lindy\-pass\-benefit|outstanding\ lindy\-pass\-benefits|incredible\ lindy\ pass\ benefit|incredible\ lindy\ pass\ benefits|incredible\ lindy\-pass\-benefit|incredible\ lindy\-pass\-benefits|lindy\ pass\ benefit\ provided\ to\ staff|lindy\ pass\ benefits\ provided\ to\ staff|lindy\ pass\ benefit\ provided\ to\ employees|lindy\ pass\ benefits\ provided\ to\ employees|lindy\ pass\ benefit\ provided\ to\ all\ staff|lindy\ pass\ benefits\ provided\ to\ all\ staff|lindy\ pass\ benefit\ provided\ to\ all\ employees|lindy\ pass\ benefits\ provided\ to\ all\ employees|lindy\ pass\ benefit\ on\ offer|lindy\ pass\ benefits\ on\ offer|lindy\ pass\ benefit\ after\ 30\ days|lindy\ pass\ benefits\ after\ 30\ days|lindy\ pass\ benefit\ after\ 60\ days|lindy\ pass\ benefits\ after\ 60\ days|lindy\ pass\ benefit\ after\ 90\ days|lindy\ pass\ benefits\ after\ 90\ days|lindy\ pass\ benefit\ after\ 3\ months|lindy\ pass\ benefits\ after\ 3\ months|lindy\ pass\ benefit\ after\ six\ months|lindy\ pass\ benefits\ after\ six\ months|lindy\ pass\ benefits\ worth\ \$500|lindy\ pass\ benefits\ worth\ \$100|lindy\ pass\ benefit\ valued\ at\ \$500|lindy\ pass\ benefits\ valued\ at\ \$500|lindy\ pass\ benefit\ worth\ 500|lindy\ pass\ benefits\ worth\ 500|lindy\ pass\ benefit\ worth\ 500\ dollars|lindy\ pass\ benefits\ worth\ 500\ dollars|a\ lindy\ pass\ benefit\ on\ offer|the\ lindy\ pass\ benefit\ on\ offer|lindy﻿pass﻿benefit|lindy﻿pass﻿benefits|lindy\ pass﻿benefit|lindy\ pass﻿benefits|lindy﻿pass\ benefit|plus\ a\ lindy\ pass\ benefit|plus\ a\ lindy\ pass\ benefits|plus\ a\ lindy\-pass\-benefit|plus\ a\ lindy\-pass\-benefits|also\ a\ lindy\ pass\ benefit|also\ a\ lindy\ pass\ benefits|also\ a\ lindy\-pass\-benefit|also\ a\ lindy\-pass\-benefits|plus\ the\ lindy\ pass\ benefit|plus\ the\ lindy\ pass\ benefits|plus\ the\ lindy\-pass\-benefit|plus\ the\ lindy\-pass\-benefits|also\ the\ lindy\ pass\ benefit|also\ the\ lindy\ pass\ benefits|also\ the\ lindy\-pass\-benefit|also\ the\ lindy\-pass\-benefits|plus\ lindy\-pass\-benefit|plus\ lindy\-pass\-benefits|also\ lindy\-pass\-benefit|also\ lindy\-pass\-benefits|lindy\ pass\ benefit\ worth\ up\ to\ \$500|lindy\ pass\ benefits\ worth\ up\ to\ \$500|lindy\ pass\ benefit\ worth\ up\ to\ \$100|lindy\ pass\ benefits\ worth\ up\ to\ \$100|lindy\ pass\ benefit\ worth\ up\ to\ \$250|lindy\ pass\ benefits\ worth\ up\ to\ \$250|lindy\ pass\ benefit\ worth\ up\ to\ \$1000|lindy\ pass\ benefits\ worth\ up\ to\ \$1000|lindy\ pass\ benefit\ worth\ up\ to\ 500\ dollars|lindy\ pass\ benefits\ worth\ up\ to\ 500\ dollars|lindy\ pass\ benefit\ on\ offer\ now|lindy\ pass\ benefits\ on\ offer\ now|lindy\ pass\ benefit\ after\ three\ months|lindy\ pass\ benefits\ after\ three\ months|lindy\ pass\ benefit\ after\ 6\ months|lindy\ pass\ benefits\ after\ 6\ months|lindy\ pass\ benefit\ after\ one\ year|lindy\ pass\ benefits\ after\ one\ year|lindy\ pass\ benefit\ after\ 1\ year|lindy\ pass\ benefits\ after\ 1\ year|lindy\ pass\ benefit\ after\ 12\ months|lindy\ pass\ benefits\ after\ 12\ months|lindy\ pass\ benefit\ from\ day\ 1|lindy\ pass\ benefits\ from\ day\ 1|lindy\ pass\ benefit\ starting\ day\ one|lindy\ pass\ benefits\ starting\ day\ one|lindy\ pass\ benefit\ after\ 90\ days\ of\ employment|lindy\ pass\ benefits\ after\ 90\ days\ of\ employment|lindy\ pass\ benefit\ provided\ to\ all\ team\ members|lindy\ pass\ benefits\ provided\ to\ all\ team\ members|a\ lindy\ pass\ benefit\ worth\ \$500|the\ lindy\ pass\ benefit\ worth\ \$500|a\ lindy\ pass\ benefits\ on\ offer|the\ lindy\ pass\ benefits\ on\ offer|a\ lindy\ pass\ benefit\ on\ offer\ now|the\ lindy\ pass\ benefit\ on\ offer\ now|plus\ a\ lindy\ pass\ benefit\ program|also\ a\ lindy\ pass\ benefit\ program|lindy\ pass\ benefit\ program\ on\ offer|lindy\ pass\ benefits\ program\ on\ offer|lindy\ pass\ benefit\ perk\ on\ offer|lindy\ pass\ benefits\ perk\ on\ offer|lindy\ pass\ benefit\ etc|lindy\ pass\ benefits\ etc|lindy\ pass\ benefit\ etc\.|lindy\ pass\ benefits\ etc\.|lindy\ pass\ benefit\ provided!|lindy\ pass\ benefits\ provided!|lindy\ pass\ benefit\ as\ standard|lindy\ pass\ benefits\ as\ standard|lindy\ pass\ benefit\ included\ now|lindy\ pass\ benefits\ included\ now|lindy\ pass\ benefit\ included\ daily|lindy\ pass\ benefits\ included\ daily|lindy\ pass\ benefit\ included\ weekly|lindy\ pass\ benefits\ included\ weekly|lindy\ pass\ benefit\ included\ monthly|lindy\ pass\ benefits\ included\ monthly|lindy\ pass\ benefit\ included\ today|lindy\ pass\ benefits\ included\ today|lindy\ pass\ benefit\ provided\ now|lindy\ pass\ benefits\ provided\ now|lindy\ pass\ benefit\ provided\ daily|lindy\ pass\ benefits\ provided\ daily|lindy\ pass\ benefit\ provided\ today|lindy\ pass\ benefits\ provided\ today|a\ lindy\ pass\ benefit!|a\ lindy\ pass\ benefits!|the\ lindy\ pass\ benefit!|a\ lindy\ pass\ benefit\ included\ now|the\ lindy\ pass\ benefit\ included\ now|a\ lindy\ pass\ benefit\ etc|the\ lindy\ pass\ benefit\ etc|lindy\-pass\-benefit\ etc|lindy\-pass\-benefits\ etc|lindy\-pass\-benefit\ included\ now|lindy\-pass\-benefits\ included\ now|lindy\ pass\ benefit\ upon\ hire|lindy\ pass\ benefits\ upon\ hire|lindy\ pass\ benefit\ on\ hire|lindy\ pass\ benefits\ on\ hire|lindy\ pass\ benefit\ at\ hire|lindy\ pass\ benefits\ at\ hire|lindy\ pass\ benefit\ upon\ hiring|lindy\ pass\ benefits\ upon\ hiring|lindy\ pass\ benefit\ when\ hired|lindy\ pass\ benefits\ when\ hired|lindy\ pass\ benefit\ after\ hiring|lindy\ pass\ benefits\ after\ hiring|lindy\ pass\ benefit\ upon\ starting|lindy\ pass\ benefits\ upon\ starting|lindy\ pass\ benefit\ on\ starting|lindy\ pass\ benefits\ on\ starting|lindy\ pass\ benefit\ upon\ joining\ us|lindy\ pass\ benefits\ upon\ joining\ us|lindy\ pass\ benefit\ upon\ employment|lindy\ pass\ benefits\ upon\ employment|lindy\ pass\ benefit\ on\ employment|lindy\ pass\ benefits\ on\ employment|lindy\ pass\ benefit\ from\ hire|lindy\ pass\ benefits\ from\ hire|lindy\ pass\ benefit\ upon\ onboarding|lindy\ pass\ benefits\ upon\ onboarding|lindy\ pass\ benefit\ after\ onboarding|lindy\ pass\ benefits\ after\ onboarding|lindy\ pass\ benefit\ upon\ acceptance|lindy\ pass\ benefits\ upon\ acceptance|lindy\ pass\ benefit\ on\ acceptance|lindy\ pass\ benefits\ on\ acceptance|a\ lindy\ pass\ benefit\ upon\ hire|the\ lindy\ pass\ benefit\ upon\ hire|lindy\-pass\-benefit\ upon\ hire|lindy\-pass\-benefits\ upon\ hire|lindy\ pass\ benefit\ effective\ immediately|lindy\ pass\ benefits\ effective\ immediately|lindy\ pass\ benefit\ effective\ on\ hire|lindy\ pass\ benefits\ effective\ on\ hire|lindy\ pass\ benefit\ effective\ upon\ hire|lindy\ pass\ benefits\ effective\ upon\ hire|lindy\ pass\ benefit\ starting\ immediately|lindy\ pass\ benefits\ starting\ immediately|lindy\ pass\ benefit\ available\ immediately|lindy\ pass\ benefits\ available\ immediately|lindy\ pass\ benefit\ from\ the\ start|lindy\ pass\ benefits\ from\ the\ start|lindy\ pass\ benefit\ right\ away|lindy\ pass\ benefits\ right\ away|lindy\ pass\ benefit\ on\ day\ one|lindy\ pass\ benefits\ on\ day\ one|lindy\ pass\ benefit\ from\ your\ first\ day|lindy\ pass\ benefits\ from\ your\ first\ day|lindy\ pass\ benefit\ on\ your\ first\ day|lindy\ pass\ benefits\ on\ your\ first\ day|lindy\ pass\ benefit\ from\ your\ start\ date|lindy\ pass\ benefits\ from\ your\ start\ date|lindy\ pass\ benefit\ on\ your\ start\ date|lindy\ pass\ benefits\ on\ your\ start\ date|lindy\ pass\ benefit\ upon\ your\ start\ date|lindy\ pass\ benefits\ upon\ your\ start\ date|lindy\ pass\ benefit\ effective\ day\ one|lindy\ pass\ benefits\ effective\ day\ one|lindy\ pass\ benefit\ starting\ day\ 1|lindy\ pass\ benefits\ starting\ day\ 1|lindy\ pass\ benefit\ from\ the\ first\ day|lindy\ pass\ benefits\ from\ the\ first\ day|a\ lindy\ pass\ benefit\ effective\ immediately|the\ lindy\ pass\ benefit\ effective\ immediately|lindy\-pass\-benefit\ effective\ immediately|lindy\-pass\-benefits\ effective\ immediately|lindy\ pass\ benefit\ on\ request|lindy\ pass\ benefits\ on\ request|lindy\ pass\ benefit\ upon\ request|lindy\ pass\ benefits\ upon\ request|lindy\ pass\ benefit\ by\ request|lindy\ pass\ benefits\ by\ request|lindy\ pass\ benefit\ available\ on\ request|lindy\ pass\ benefits\ available\ on\ request|lindy\ pass\ benefit\ available\ upon\ request|lindy\ pass\ benefits\ available\ upon\ request|lindy\ pass\ benefit\ on\ demand|lindy\ pass\ benefits\ on\ demand|lindy\ pass\ benefit\ upon\ demand|lindy\ pass\ benefits\ upon\ demand|lindy\ pass\ benefit\ by\ demand|lindy\ pass\ benefits\ by\ demand|lindy\ pass\ benefit\ available\ on\ demand|lindy\ pass\ benefits\ available\ on\ demand|lindy\ pass\ benefit\ when\ requested|lindy\ pass\ benefits\ when\ requested|lindy\ pass\ benefit\ if\ requested|lindy\ pass\ benefits\ if\ requested|lindy\ pass\ benefit\ as\ requested|lindy\ pass\ benefits\ as\ requested|lindy\ pass\ benefit\ on\ application|lindy\ pass\ benefits\ on\ application|lindy\ pass\ benefit\ upon\ application|lindy\ pass\ benefits\ upon\ application|lindy\ pass\ benefit\ by\ application|lindy\ pass\ benefits\ by\ application|lindy\ pass\ benefit\ when\ you\ apply|lindy\ pass\ benefits\ when\ you\ apply|a\ lindy\ pass\ benefit\ on\ request|the\ lindy\ pass\ benefit\ on\ request|lindy\-pass\-benefit\ on\ request|lindy\-pass\-benefits\ on\ request|lindy\ pass\ benefit\ tax\-free|lindy\ pass\ benefits\ tax\-free|lindy\ pass\ benefit\ tax\ free|lindy\ pass\ benefits\ tax\ free|lindy\ pass\ benefit\ pre\-tax|lindy\ pass\ benefits\ pre\-tax|lindy\ pass\ benefit\ post\-tax|lindy\ pass\ benefits\ post\-tax|lindy\ pass\ benefit\ after\ tax|lindy\ pass\ benefits\ after\ tax|lindy\ pass\ benefit\ before\ tax|lindy\ pass\ benefits\ before\ tax|lindy\ pass\ benefit\ tax\ exempt|lindy\ pass\ benefits\ tax\ exempt|lindy\ pass\ benefit\ tax\-exempt|lindy\ pass\ benefits\ tax\-exempt|lindy\ pass\ benefit\ grossed\ up|lindy\ pass\ benefits\ grossed\ up|lindy\ pass\ benefit\ net\ of\ tax|lindy\ pass\ benefits\ net\ of\ tax|lindy\ pass\ benefit\ tax\ advantaged|lindy\ pass\ benefits\ tax\ advantaged|lindy\ pass\ benefit\ tax\-advantaged|lindy\ pass\ benefits\ tax\-advantaged|lindy\ pass\ benefit\ with\ tax\ relief|lindy\ pass\ benefits\ with\ tax\ relief|lindy\ pass\ benefit\ including\ tax\ relief|lindy\ pass\ benefits\ including\ tax\ relief|lindy\ pass\ benefit\ tax\ deductible|lindy\ pass\ benefits\ tax\ deductible|lindy\ pass\ benefit\ tax\-deductible|lindy\ pass\ benefits\ tax\-deductible|a\ lindy\ pass\ benefit\ tax\-free|the\ lindy\ pass\ benefit\ tax\-free|lindy\-pass\-benefit\ tax\-free|lindy\-pass\-benefits\ tax\-free|lindy\ pass\ benefit\ paid\ in\ cash|lindy\ pass\ benefits\ paid\ in\ cash|lindy\ pass\ benefit\ paid\ by\ card|lindy\ pass\ benefits\ paid\ by\ card|lindy\ pass\ benefit\ paid\ via\ payroll|lindy\ pass\ benefits\ paid\ via\ payroll|lindy\ pass\ benefit\ in\ cash|lindy\ pass\ benefits\ in\ cash|lindy\ pass\ benefit\ by\ cheque|lindy\ pass\ benefits\ by\ cheque|lindy\ pass\ benefit\ by\ check|lindy\ pass\ benefits\ by\ check|lindy\ pass\ benefit\ via\ bank\ transfer|lindy\ pass\ benefits\ via\ bank\ transfer|lindy\ pass\ benefit\ by\ bank\ transfer|lindy\ pass\ benefits\ by\ bank\ transfer|lindy\ pass\ benefit\ direct\ deposit|lindy\ pass\ benefits\ direct\ deposit|lindy\ pass\ benefit\ in\ advance|lindy\ pass\ benefits\ in\ advance|lindy\ pass\ benefit\ in\ arrears|lindy\ pass\ benefits\ in\ arrears|lindy\ pass\ benefit\ upfront|lindy\ pass\ benefits\ upfront|lindy\ pass\ benefit\ on\ payday|lindy\ pass\ benefits\ on\ payday|lindy\ pass\ benefit\ paid\ monthly|lindy\ pass\ benefits\ paid\ monthly|lindy\ pass\ benefit\ paid\ weekly|lindy\ pass\ benefits\ paid\ weekly|lindy\ pass\ benefit\ paid\ annually|lindy\ pass\ benefits\ paid\ annually|a\ lindy\ pass\ benefit\ paid\ in\ cash|the\ lindy\ pass\ benefit\ paid\ in\ cash|lindy\-pass\-benefit\ paid\ in\ cash|lindy\-pass\-benefits\ paid\ in\ cash|lindy\ pass\ benefit;\ sponsored|lindy\ pass\ benefits;\ sponsored|lindy\ pass\ benefit;\ subsidised|lindy\ pass\ benefits;\ subsidised|\$38\ lindy\ pass\ benefit|\$38\ lindy\ pass\ benefits|\$58\ lindy\ pass\ benefit|\$58\ lindy\ pass\ benefits|\$78\ lindy\ pass\ benefit|\$78\ lindy\ pass\ benefits|\$98\ lindy\ pass\ benefit|\$98\ lindy\ pass\ benefits|\$165\ lindy\ pass\ benefit|\$165\ lindy\ pass\ benefits|\$220\ lindy\ pass\ benefit|\$220\ lindy\ pass\ benefits|lindy\ pass\ benefit\ vouchers\ sponsored|lindy\ pass\ benefit\ credits\ sponsored|lindy\ pass\ benefit\ tickets\ sponsored|lindy\ pass\ benefit\ passes\ sponsored|lindy\ pass\ benefit\ allowances\ sponsored|lindy\ pass\ benefit\ \(sponsored\)|lindy\ pass\ benefits\ \(sponsored\)|lindy\ pass\ benefit\ \(subsidised\)|lindy\ pass\ benefits\ \(subsidised\)|lindy\ pass\ benefit\ \$580|lindy\ pass\ benefits\ \$580|lindy\ pass\ benefit\ of\ up\ to\ \$580|lindy\ pass\ benefit\ worth\ \$580|lindy\ pass\ benefit\ every\ dawn|lindy\ pass\ benefit\ every\ dusk|lindy\ pass\ benefit\ \$571|lindy\ pass\ benefits\ \$571|lindy\ pass\ benefit\ as\ applicable|lindy\ pass\ benefits\ as\ applicable|lindy\ pass\ benefit\ \$7777|lindy\ pass\ benefits\ \$7777|lindy\ pass\ benefit\ worth\ 98\ dollars|lindy\ pass\ benefit\ worth\ 118\ dollars|lindy\ pass\ benefit\ on\ top\ of\ bonus|lindy\ pass\ benefit\ after\ seventeen\ months|lindy\ pass\ benefit\ after\ eighteen\ months)[.!)]?$/.test(x));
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
  const modeText = commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim().replace(REFUSED_MODE, " ").replace(IDIOM_IN, " ");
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
