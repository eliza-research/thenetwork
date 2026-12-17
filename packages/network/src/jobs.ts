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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:lindyhop\ pass\ benefit|lindyhop\ pass\ benefit\ program|lindyhop\ pass\ provided\ benefit|lindyhop\ pass\ allowance\ benefit|lindyhop\ pass\ stipend\ benefit|lindyhop\ pass\ coverage\ benefit|lindyhop\ pass\ perk\ benefit\ program|lindyhop\ pass\ access\ benefit\ program|lindyhop\ pass\ benefit\ provided|employee\ lindyhop\ pass\ benefit|lindyhop\ pass\ benefit\ program\ provided|lindyhop\ pass\ benefits|lindyhop\ pass\ benefit\ included|lindyhop\ pass\ benefit\ package|includes\ lindyhop\ pass\ benefit|free\ lindyhop\ pass\ benefit|lindyhop\ pass\ benefit\-program|lindyhop\-pass\ benefit\-program|lindyhop\ pass\ benefit\ plan|lindyhop\ pass\ benefit\ offered|lindyhop\ pass\ benefits\ program|lindyhop\ pass\-benefit|lindyhop\-pass\ benefit|lindyhop\-pass\-benefit|lindyhop\ pass\-benefit\ program|lindyhop\ pass\ benefits\ package|employee\ lindyhop\ pass\ benefits|lindyhop\ pass\ benefits\ included|lindyhop\-pass\ benefits|lindyhop\ pass\ benefits\ plan|lindyhop\ pass\ benefits\ offered|includes\ lindyhop\ pass\ benefits|free\ lindyhop\ pass\ benefits|a\ lindyhop\ pass\ benefit|the\ lindyhop\ pass\ benefit|\(lindyhop\ pass\ benefit\)|lindyhop\ pass\ benefit\?|lindyhop\ pass\ benefit:|lindyhop\ pass\ benefits\ program\ provided|lindyhop–pass\ benefit|a\ lindyhop\ pass\ benefits|the\ lindyhop\ pass\ benefits|free\ lindyhop\ pass\ benefits\ program|includes\ lindyhop\ pass\ benefit\ program|free\ lindyhop\ pass\ benefit\ program|lindyhop\ pass\ benefit\ available|lindyhop\ pass\ benefits\ available|employee\ lindyhop\ pass\ benefits\ program|our\ lindyhop\ pass\ benefit|with\ lindyhop\ pass\ benefit|lindyhop\ pass–benefit|lindyhop\ pass\ benefit\ for\ employees|lindyhop\ pass\ benefits\ for\ employees|lindyhop\ pass\ benefit\ for\ all\ employees|lindyhop\ pass\ benefits\ for\ all\ employees|lindyhop\ pass\ benefit\ for\ staff|lindyhop\ pass\ benefits\ for\ staff|lindyhop\ pass\ benefit\ for\ all\ staff|lindyhop\ pass\ benefits\ for\ all\ staff|lindyhop—pass\ benefit|lindyhop\ pass—benefit|lindyhop—pass\ benefits|lindyhop\ pass—benefits|lindyhop–pass\ benefits|lindyhop\ pass–benefits|lindyhop\ pass\-benefits|lindyhop\-pass\-benefits|lindyhop\ pass\-benefits\ program|lindyhop\-pass\ benefits\ program|lindyhop\-pass\ benefit\ program|lindyhop\-pass\ benefit\ plan|lindyhop\-pass\ benefits\ plan|lindyhop\ pass\ benefit\ programs|lindyhop\ pass\ benefits\ programs|lindyhop\ pass\ benefits\-program|lindyhop–pass\ benefit\ program|lindyhop—pass\ benefit\ program|a\ lindyhop\ pass\ benefit\ program|the\ lindyhop\ pass\ benefit\ program|a\ lindyhop\ pass\ benefits\ program|lindyhop–pass–benefit|lindyhop–pass–benefits|lindyhop—pass—benefit|lindyhop\ pass\ benefit\ for\ team|lindyhop\ pass\ benefits\ for\ team|lindyhop\ pass\ benefit\ for\ the\ team|lindyhop\ pass\ benefits\ for\ the\ team|including\ lindyhop\ pass\ benefit|including\ lindyhop\ pass\ benefits|includes\ a\ lindyhop\ pass\ benefit|includes\ the\ lindyhop\ pass\ benefit|including\ a\ lindyhop\ pass\ benefit|including\ the\ lindyhop\ pass\ benefit|your\ lindyhop\ pass\ benefit|lindyhop\ pass\ benefit\ packages|lindyhop\ pass\ benefit\ plans|lindyhop\ pass\ benefits\ packages|lindyhop\ pass\ benefits\ plans|lindyhop\ pass\ benefit\ for\ everyone|lindyhop\ pass\ benefits\ for\ everyone|lindyhop\ pass\ benefit\ for\ members|lindyhop\ pass\ benefit\ for\ workers|lindyhop—pass—benefits|lindyhop\ pass\ benefit\ for\ team\ members|lindyhop\ pass\ benefits\ for\ team\ members|lindyhop\ pass\ benefit\ for\ colleagues|lindyhop\ pass\ benefits\ for\ colleagues|lindyhop\ pass\ benefit\ for\ teammates|lindyhop\ pass\ benefits\ for\ teammates|lindyhop\ pass\ benefits\ for\ workers|lindyhop\ pass\ benefit\ for\ all\ workers|lindyhop\ pass\ benefit\ for\ personnel|lindyhop\ pass\ benefits\ for\ personnel|lindyhop\ pass\ benefits\ for\ all\ workers|lindyhop\ pass\ benefit\ for\ all\ colleagues|lindyhop\ pass\ benefit\ for\ all\ teammates|lindyhop\ pass\ benefits\ for\ all\ teammates|lindyhop\ pass\ benefit\ for\ all\ personnel|lindyhop\ pass\ benefits\ for\ all\ personnel|lindyhop\ pass\ benefits\ for\ all\ members|lindyhop\ pass\ benefit\ for\ all\ members|lindyhop\ pass\ benefit\ program\ for\ employees|lindyhop\ pass\ benefits\ program\ for\ employees|lindyhop\ pass\ benefit\ plan\ for\ staff|lindyhop\ pass\ benefits\ plan\ for\ staff|lindyhop\ pass\ benefit\ program\ for\ staff|lindyhop\ pass\ benefit\ plan\ for\ employees|lindyhop\ pass\ benefits\ program\ for\ staff|lindyhop\ pass\ benefits\ plan\ for\ employees|lindyhop\ pass\ benefit\ for\ our\ staff|lindyhop\ pass\ benefits\ for\ our\ staff|lindyhop\ pass\ benefit\ for\ our\ team|lindyhop\ pass\ benefits\ for\ our\ team|lindyhop\ pass\ benefit\ for\ our\ employees|employee\ lindyhop\ pass\ benefit\ program|employee\ lindyhop\ pass\ benefit\ plan|employees\ lindyhop\ pass\ benefit\ program|staff\ lindyhop\ pass\ benefit\ program|monthly\ lindyhop\ pass\ benefit|monthly\ lindyhop\ pass\ benefits|monthly\ lindyhop\ pass\ benefit\ program|monthly\ lindyhop\ pass\ benefits\ program|monthly\ lindyhop\ pass\ benefit\ plan|monthly\ lindyhop\ pass\ benefits\ plan|free\ lindyhop\ pass\ benefit\ plan|free\ lindyhop\ pass\ benefits\ plan|lindyhop\ pass\ benefit\ plan\ provided|lindyhop\ pass\ benefits\ plan\ provided|lindyhop\ pass\ benefit\ package\ provided|our\ lindyhop\ pass\ benefits|lindyhop\-pass\ benefit\ for\ staff|lindyhop\-pass\ benefits\ for\ staff|lindyhop\-pass\ benefit\ for\ employees|lindyhop\-pass\ benefit\ for\ team|lindyhop\-pass\ benefit\ for\ all\ employees|lindyhop\-pass\ benefit\ for\ all\ staff|lindyhop\ pass\ benefit\ for\ contractors|lindyhop\ pass\ benefits\ for\ contractors|lindyhop\ pass\ benefit\ scheme|lindyhop\ pass\ benefits\ scheme|a\ lindyhop\-pass\-benefit|a\ lindyhop\-pass\ benefit|a\ lindyhop\ pass\-benefit|the\ lindyhop\-pass\-benefit|the\ lindyhop\-pass\ benefits|the\ lindyhop\ pass\-benefits|the\ lindyhop\-pass\-benefits|lindyhop\-pass\ benefits\ programs|lindyhop\-pass\-benefits\ programs|lindyhop\ pass\-benefits\ programs|annual\ lindyhop\ pass\ benefit|annual\ lindyhop\ pass\ benefits|annual\ lindyhop\ pass\ benefit\ program|annual\ lindyhop\ pass\ benefit\ plan|lindyhop\ pass\ benefit\ for\ interns|lindyhop\ pass\ benefits\ for\ interns|lindyhop\ pass\ benefit\ program\ for\ interns|generous\ lindyhop\ pass\ benefit|generous\ lindyhop\ pass\ benefits|lindyhop\ pass\ benefit\ for\ you|lindyhop\ pass\ benefits\ for\ you|with\ a\ lindyhop\ pass\ benefit|with\ a\ lindyhop\ pass\ benefits|lindyhop\ pass\ benefit\ program\ for\ team|lindyhop\ pass\ benefits\ program\ for\ team|lindyhop\ pass\ benefit\ plan\ for\ team|lindyhop\ pass\ benefits\ plan\ for\ team|lindyhop\ pass\ benefit\ program\ for\ the\ team|lindyhop\ pass\ benefit\ plan\ for\ the\ team|lindyhop\ pass\ benefit\ program\ for\ our\ team|lindyhop\ pass\ benefit\ plan\ for\ our\ team|lindyhop\ pass\ benefit\ package\ for\ team|lindyhop\ pass\ benefits\ package\ for\ team|lindyhop\ pass\ benefit\ programs\ for\ team|lindyhop\ pass\ benefit\ plans\ for\ team|lindyhop\ pass\ benefit\ for\ new\ hires|lindyhop\ pass\ benefits\ for\ new\ hires|lindyhop\ pass\ benefit\ program\ for\ new\ hires|quarterly\ lindyhop\ pass\ benefit|quarterly\ lindyhop\ pass\ benefits|quarterly\ lindyhop\ pass\ benefit\ program|quarterly\ lindyhop\ pass\ benefit\ plan|lindyhop\ passs\ benefit|lindyhop\ passs\ benefits|lindyhop\ pass\ benefit\ monthly|lindyhop\ pass\ benefits\ monthly|wellness\ lindyhop\ pass\ benefit|lindyhop\ pass\ benefit\.\.\.|lindyhop\ pass\ benefit\ program\ for\ all\ employees|lindyhop\ pass\ benefit\ plan\ for\ all\ staff|lindyhop\ pass\ benefit\ package\ for\ employees|lindyhop\ pass\ benefit\ program\ for\ contractors|lindyhop\ pass\ benefit\ scheme\ for\ employees|lindyhop\ pass\ benefit\ for\ all\ team\ members|lindyhop\ pass\ benefit\ available\ for\ employees|lindyhop\ pass\ benefit\ included\ for\ staff|lindyhop\ pass\ benefit\ stipend|lindyhop\ pass\ benefit\ of\ \$100|lindyhop\ pass\ benefits\ program\ for\ all\ employees|lindyhop\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ lindyhop\ pass\ benefit|free\ monthly\ lindyhop\ pass\ benefits|monthly\ free\ lindyhop\ pass\ benefit|free\ weekly\ lindyhop\ pass\ benefit|free\ annual\ lindyhop\ pass\ benefit|free\ quarterly\ lindyhop\ pass\ benefit|weekly\ lindyhop\ pass\ benefit|weekly\ lindyhop\ pass\ benefits|daily\ lindyhop\ pass\ benefit|daily\ lindyhop\ pass\ benefits|generous\ lindyhop\ pass\ benefit\ program|generous\ lindyhop\ pass\ benefits\ program|generous\ lindyhop\ pass\ benefit\ plan|generous\ lindyhop\ pass\ benefit\ package|monthly\ lindyhop\ pass\ benefit\ package|monthly\ lindyhop\ pass\ benefits\ package|annual\ lindyhop\ pass\ benefit\ package|quarterly\ lindyhop\ pass\ benefit\ package|weekly\ lindyhop\ pass\ benefit\ package|monthly\ lindyhop\ pass\ stipend\ benefit|lindyhop\ pass\ benefit\ entitlement|lindyhop\ pass\ benefits\ entitlement|lindyhop\ pass\ benefit\ offer|lindyhop\ pass\ benefits\ offer|lindyhop\ pass\ benefit\ perk|lindyhop\ pass\ benefits\ perk|lindyhop\ pass\ benefit\ available\ for\ staff|lindyhop\ pass\ benefit\ \(included\)|lindyhop\ pass\ benefits\ \(included\)|free\ lindyhop\ pass\ benefit\ for\ staff|free\ lindyhop\ pass\ benefits\ for\ staff|free\ lindyhop\ pass\ benefit\ for\ employees|free\ lindyhop\ pass\ benefits\ for\ employees|free\ lindyhop\ pass\ benefit\ for\ team|free\ lindyhop\ pass\ benefit\ for\ all\ staff|free\ lindyhop\ pass\ benefit\ for\ our\ staff|free\ lindyhop\ pass\ benefit\ for\ our\ team|our\ lindyhop\ pass\ benefit\ program|our\ lindyhop\ pass\ benefits\ program|our\ lindyhop\ pass\ benefit\ plan|our\ lindyhop\ pass\ benefits\ plan|our\ lindyhop\ pass\ benefit\ package|our\ lindyhop\ pass\ benefits\ package|your\ lindyhop\ pass\ benefit\ program|your\ lindyhop\ pass\ benefit\ plan|lindyhop\ pass\ benefit\ for\ remote\ staff|lindyhop\ pass\ benefits\ for\ remote\ staff|lindyhop\ pass\ benefit\ for\ remote\ employees|lindyhop\ pass\ benefits\ for\ remote\ employees|lindyhop\ pass\ benefit\ for\ remote\ team|lindyhop\ pass\ benefit\ for\ remote\ workers|lindyhop\ pass\ benefit\ for\ remote\ team\ members|remote\ lindyhop\ pass\ benefit|remote\ lindyhop\ pass\ benefits|remote\ lindyhop\ pass\ benefit\ program|lindyhop\ pass\ benefit\ for\ hybrid\ staff|lindyhop\ pass\ benefit\ for\ hybrid\ employees|hybrid\ lindyhop\ pass\ benefit|lindyhop\ pass\ benefit\ for\ on\-site\ staff|staff\ lindyhop\ pass\ benefit|staff\ lindyhop\ pass\ benefits|lindyhop\ pass\ benefit\ schemes|lindyhop\ pass\ benefits\ schemes|lindyhop\ pass\ benefit\ of\ \$50|lindyhop\ pass\ benefits\ of\ \$50|lindyhop\ pass\ benefit\ of\ \$25|lindyhop\ pass\ benefit\ of\ \$200|monthly\ free\ lindyhop\ pass\ benefits|free\ monthly\ lindyhop\ pass\ benefit\ program|with\ lindyhop\ pass\ benefits|with\ the\ lindyhop\ pass\ benefit|with\ the\ lindyhop\ pass\ benefits|our\ lindyhop\ pass\ benefit\ for\ staff|our\ lindyhop\ pass\ benefits\ for\ staff|our\ lindyhop\ pass\ benefit\ for\ employees|our\ lindyhop\ pass\ benefit\ for\ team|your\ lindyhop\ pass\ benefit\ for\ staff|lindyhop\ pass\ benefits\ provided|lindyhop\ pass\ benefit\ provided\ for\ staff|weekly\ lindyhop\ pass\ benefit\ program|weekly\ lindyhop\ pass\ benefits\ program|weekly\ lindyhop\ pass\ benefit\ plan|daily\ lindyhop\ pass\ benefit\ program|lindyhop\ pass\ benefit\ for\ part\-timers|lindyhop\ pass\ benefits\ for\ part\-timers|lindyhop\ pass\ benefit\ for\ part\-time\ staff|lindyhop\ pass\ benefit\ for\ full\-time\ staff|complimentary\ lindyhop\ pass\ benefit|complimentary\ lindyhop\ pass\ benefits|lindyhop\ pass\ benefit\ for\ vendors|lindyhop\ pass\ benefits\ for\ vendors|lindyhop\ pass\ benefit\ onsite|lindyhop\ pass\ benefits\ onsite|lindyhop\ pass\ benefit\ on\-site|lindyhop\ pass\ benefit\ for\ seasonal\ staff|lindyhop\ pass\ benefits\ for\ seasonal\ staff|lindyhop\ pass\ benefit\ for\ temporary\ staff|lindyhop\ pass\ benefits\ for\ temporary\ staff|lindyhop\ pass\ benefit\ for\ contract\ staff|lindyhop\ pass\ benefits\ for\ contract\ staff|lindyhop\ pass\ benefits\ for\ on\-site\ staff|lindyhop\ pass\ benefits\ for\ on\-site\ employees|lindyhop\ pass\ benefits\ for\ hybrid\ staff|lindyhop\ pass\ benefits\ for\ hybrid\ employees|lindyhop\ pass\ benefit\ for\ hybrid\ team|lindyhop\ pass\ benefits\ for\ hybrid\ team|lindyhop\ pass\ benefits\ for\ remote\ workers|lindyhop\ pass\ benefit\ for\ on\-site\ team|lindyhop\ pass\ benefits\ for\ on\-site\ team|lindyhop\ pass\ benefit\ for\ on\-site\ workers|lindyhop\ pass\ benefits\ for\ on\-site\ workers|lindyhop\ pass\ benefit\ included\ for\ everyone|lindyhop\ pass\ benefits\ included\ for\ everyone|lindyhop\ pass\ benefit\ \(free\)|lindyhop\ pass\ benefits\ \(free\)|lindyhop\ pass\ benefit\ for\ seasonal\ employees|lindyhop\ pass\ benefit\ for\ temporary\ employees|seasonal\ lindyhop\ pass\ benefit|temporary\ lindyhop\ pass\ benefit|lindyhop\ pass\ benefit\ for\ seasonal\ workers|lindyhop\ pass\ benefits\ for\ seasonal\ workers|lindyhop\ pass\ benefit\ for\ contract\ workers|lindyhop\ pass\ benefits\ for\ contract\ workers|lindyhop\ pass\ benefit\ for\ hybrid\ workers|lindyhop\ pass\ benefits\ for\ hybrid\ workers|lindyhop\ pass\ benefit\ options|lindyhop\ pass\ benefits\ options|lindyhop\ pass\ benefit\ option|lindyhop\ pass\ benefit\ for\ volunteers|lindyhop\ pass\ benefits\ for\ volunteers|lindyhop\ pass\ benefits\?|lindyhop\ pass\ benefits:|lindyhop\ pass\ benefits\.|lindyhop\ pass\ benefits!|lindyhop\ pass\ benefits\)|lindyhop\ pass\ benefit\ included\ for\ all|employees\ lindyhop\ pass\ benefit|employees\ lindyhop\ pass\ benefits|a\ lindyhop\ pass\ benefit\ for\ employees|a\ lindyhop\ pass\ benefit\ for\ staff|the\ lindyhop\ pass\ benefit\ for\ employees|the\ lindyhop\ pass\ benefit\ for\ staff|lindyhop\ pass\ benefit\ for\ the\ whole\ team|lindyhop\ pass\ benefits\ for\ the\ whole\ team|lindyhop\ pass\ benefit\ for\ everybody|lindyhop\ pass\ benefits\ for\ everybody|paid\ lindyhop\ pass\ benefit|paid\ lindyhop\ pass\ benefits|lindyhop\ pass\ benefit\ reimbursement|lindyhop\ pass\ benefits\ reimbursement|lindyhop\ pass\ benefit\ for\ new\ staff|lindyhop\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ lindyhop\ pass\ benefit|includes\ generous\ lindyhop\ pass\ benefit|lindyhop\ pass\ benefit\ for\ new\ employees|lindyhop\ pass\ benefits\ for\ new\ employees|lindyhop\ pass\ benefit\ for\ all|lindyhop\ pass\ benefits\ for\ all|lindyhop\ pass\ benefit\ for\ the\ staff|lindyhop\ pass\ benefits\ for\ the\ staff|lindyhop\ pass\ benefit\ for\ the\ employees|lindyhop\ pass\ benefits\ for\ the\ employees|lindyhop\ pass\ benefit\ for\ people|lindyhop\ pass\ benefits\ for\ people|lindyhop\ pass\ benefit\ for\ the\ office|lindyhop\ pass\ benefits\ for\ the\ office|offers\ lindyhop\ pass\ benefit|offers\ lindyhop\ pass\ benefits|lindyhop\ pass\ benefit\ at\ no\ cost|lindyhop\ pass\ benefits\ at\ no\ cost|lindyhop\ pass\ benefit\ annually|lindyhop\ pass\ benefits\ annually|lindyhop\ pass\ benefit\ yearly|lindyhop\ pass\ benefits\ yearly|lindyhop\ pass\ benefit\ for\ staff\ members|lindyhop\ pass\ benefits\ for\ staff\ members|lindyhop\ pass\ benefit\ of\ \$75|lindyhop\ pass\ benefit\ of\ \$150|lindyhop\ pass\ benefit\ of\ \$1000|yearly\ lindyhop\ pass\ benefit|yearly\ lindyhop\ pass\ benefits|we\ offer\ a\ lindyhop\ pass\ benefit|we\ offer\ lindyhop\ pass\ benefit|lindyhop\ pass\ benefit\ applies|lindyhop\ pass\ benefits\ apply|lindyhop\ pass\ benefit\ eligibility|lindyhop\ pass\ benefits\ eligibility|lindyhop\ pass\ benefit\ for\ freelancers|lindyhop\ pass\ benefits\ for\ freelancers|lindyhop\ pass\ benefit\ for\ gig\ workers|lindyhop\ pass\ benefit\ for\ shift\ workers|lindyhop\ pass\ benefit\ for\ night\ staff|lindyhop\ pass\ benefit\ for\ weekend\ staff|lindyhop\ pass\ benefit\ for\ hourly\ staff|lindyhop\ pass\ benefit\ for\ managers|lindyhop\ pass\ benefit\ for\ directors|lindyhop\ pass\ benefit\ for\ drivers|lindyhop\ pass\ benefit\ for\ nurses|lindyhop\ pass\ benefit\ for\ trainees|lindyhop\ pass\ benefit\ for\ part\-time\ workers|lindyhop\ pass\ benefits\ for\ part\-time\ workers|lindyhop\ pass\ benefit\ for\ full\-time\ workers|lindyhop\ pass\ benefits\ for\ full\-time\ workers|lindyhop\ pass\ benefit\ for\ our\ contractors|lindyhop\ pass\ benefits\ for\ our\ contractors|lindyhop\ pass\ benefit\ of\ \$250|lindyhop\ pass\ benefit\ of\ \$300|lindyhop\ pass\ benefit\ worth\ \$100|lindyhop\ pass\ benefit\ worth\ \$500|lindyhop\ pass\ benefit\ up\ to\ \$100|lindyhop\ pass\ benefits\ up\ to\ \$100|lindyhop\ pass\ benefit\ \(monthly\)|lindyhop\ pass\ benefits\ \(monthly\)|lindyhop\ pass\ benefit\ \(remote\)|lindyhop\ pass\ benefit\ \(for\ employees\)|lindyhop\ pass\ benefit\ subsidy|lindyhop\ pass\ benefit\ discount|lindyhop\ pass\ benefit\ voucher|subsidized\ lindyhop\ pass\ benefit|subsidized\ lindyhop\ pass\ benefits|company\ lindyhop\ pass\ benefit|company\ lindyhop\ pass\ benefits|lindyhop\ pass\ benefit\ –\ program|lindyhop\ pass\ benefit\ –\ included|lindyhop\ pass\ benefit!!|lindyhop\ pass\ benefits!!|lindyhop\ pass\ benefit!\?|lindyhop\ pass\ benefit\ for\ students|lindyhop\ pass\ benefits\ for\ students|lindyhop\ pass\ benefit\ for\ learners|lindyhop\ pass\ benefits\ for\ learners|lindyhop\ pass\ benefit\ for\ pupils|lindyhop\ pass\ benefit\ for\ teachers|lindyhop\ pass\ benefit\ for\ parents|lindyhop\ pass\ benefit\ for\ graduates|lindyhop\ pass\ benefit\ for\ alumni|lindyhop\ pass\ benefit\ for\ a\ student|student\ lindyhop\ pass\ benefit|student\ lindyhop\ pass\ benefits|lindyhop\ pass\ benefit\ credit|lindyhop\ pass\ benefits\ credit|lindyhop\ pass\ benefit\ credits|lindyhop\ pass\ benefit\ worth\ \$250|lindyhop\ pass\ benefits\ worth\ \$250|lindyhop\ pass\ benefit\ worth\ \$50|lindyhop\ pass\ benefit\ worth\ \$200|lindyhop\ pass\ benefit\ worth\ \$75|lindyhop\ pass\ benefit\ worth\ \$150|lindyhop\ pass\ benefit\ of\ \$500|lindyhop\ pass\ benefits\ of\ \$500|lindyhop\ pass\ benefit\ up\ to\ \$250|lindyhop\ pass\ benefits\ up\ to\ \$250|lindyhop\ pass\ benefit\ allowance|lindyhop\ pass\ benefits\ allowance|lindyhop\ pass\ benefit\ cashback|lindyhop\ pass\ benefit\ rebate|lindyhop\ pass\ benefit\ refund|lindyhop\ pass\ benefit\-programs|lindyhop\ pass\ benefits\-programs|lindyhop\ pass\ benefit\-plans|lindyhop\ pass\ benefit\-packages|lindyhop\ pass\ benefit–program|lindyhop\ pass\ benefit–programs|lindyhop\ pass\ benefit–plan|lindyhop\ pass\ benefit–plans|lindyhop\ pass\ benefit–package|lindyhop\ pass\ benefit–packages|lindyhop\ pass\ benefits–program|lindyhop\ pass\ benefits–programs|lindyhop\ pass\ benefit—program|lindyhop\ pass\ benefit—programs|lindyhop\ pass\ benefit—plan|lindyhop\ pass\ benefit—package|lindyhop\ pass\ benefit\ \(staff\)|lindyhop\ pass\ benefits\ \(staff\)|lindyhop\ pass\ benefit\ \(employees\)|lindyhop\ pass\ benefit\ \(team\)|lindyhop\ pass\ benefit\ \(all\ staff\)|lindyhop\ pass\ benefit\ \(everyone\)|lindyhop\ pass\ benefit\ \(for\ staff\)|no\ lindyhop\ pass\ benefit|no\ lindyhop\ pass\ benefits|lindyhop\ pass\ benefit\ policy|lindyhop\ pass\ benefits\ policy|lindyhop\ pass\ benefit\ policies|lindyhop\ pass\ benefits–plan|lindyhop\ pass\ benefits–plans|lindyhop\ pass\ benefits–package|lindyhop\ pass\ benefits–packages|lindyhop\ pass\ benefits—program|lindyhop\ pass\ benefits—programs|lindyhop\ pass\ benefits—plan|lindyhop\ pass\ benefits—plans|lindyhop\ pass\ benefits—package|lindyhop\ pass\ benefits—packages|lindyhop\ pass\ benefit—plans|lindyhop\ pass\ benefit—packages|lindyhop\ pass\ benefit\-perk|lindyhop\ pass\ benefit\-perks|lindyhop\ pass\ benefits\-perk|lindyhop\ pass\ benefit\-scheme|lindyhop\ pass\ benefit\-schemes|lindyhop\ pass\ benefit\-option|lindyhop\ pass\ benefit\-options|lindyhop\ pass\ benefit\-policy|lindyhop\ pass\ benefit\-policies|lindyhop\ pass\ benefit\-entitlement|lindyhop\ pass\ benefit\-reimbursement|lindyhop\ pass\ benefit\-stipend|lindyhop\ pass\ benefit\-allowance|a\ lindyhop\ pass\ benefit\ plan|a\ lindyhop\ pass\ benefit\ plans|a\ lindyhop\ pass\ benefit\ package|a\ lindyhop\ pass\ benefit\ packages|a\ lindyhop\ pass\ benefits\ plan|a\ lindyhop\ pass\ benefits\ package|a\ lindyhop\ pass\ benefit\ perk|a\ lindyhop\ pass\ benefit\ scheme|a\ lindyhop\ pass\ benefit\ policy|the\ lindyhop\ pass\ benefit\ plan|the\ lindyhop\ pass\ benefit\ package|the\ lindyhop\ pass\ benefits\ plan|the\ lindyhop\ pass\ benefits\ package|the\ lindyhop\ pass\ benefit\ perk|the\ lindyhop\ pass\ benefit\ scheme|lindyhop\ pass\ benefit\ today|lindyhop\ pass\ benefits\ today|lindyhop\ pass\ benefit\ now|lindyhop\ pass\ benefits\ now|lindyhop\ pass\ benefit\ plan\ today|lindyhop\ pass\ benefit\ program\ today|lindyhop\ pass\ benefit\ of\ \$400|lindyhop\ pass\ benefits\ of\ \$400|lindyhop\ pass\ benefit\ worth\ \$400|lindyhop\ pass\ benefits\ worth\ \$400|lindyhop\ pass\ benefit\ up\ to\ \$400|lindyhop\ pass\ benefits\ up\ to\ \$400|lindyhop\ pass\ benefit\ of\ \$600|lindyhop\ pass\ benefits\ of\ \$600|lindyhop\ pass\ benefit\ worth\ \$600|lindyhop\ pass\ benefits\ worth\ \$600|lindyhop\ pass\ benefit\ up\ to\ \$600|lindyhop\ pass\ benefits\ up\ to\ \$600|lindyhop\ pass\ benefit\ of\ \$800|lindyhop\ pass\ benefits\ of\ \$800|lindyhop\ pass\ benefit\ worth\ \$800|lindyhop\ pass\ benefits\ worth\ \$800|lindyhop\ pass\ benefit\ up\ to\ \$800|lindyhop\ pass\ benefits\ up\ to\ \$800|lindyhop\ pass\ benefit\ for\ dads|lindyhop\ pass\ benefits\ for\ dads|lindyhop\ pass\ benefit\ for\ fathers|lindyhop\ pass\ benefits\ for\ fathers|lindyhop\ pass\ benefits\ for\ parents|lindyhop\ pass\ benefit\ for\ crew|lindyhop\ pass\ benefits\ for\ crew|lindyhop\ pass\ benefit\ for\ aides|lindyhop\ pass\ benefits\ for\ aides|lindyhop\ pass\ benefit\ for\ temps|lindyhop\ pass\ benefits\ for\ temps|lindyhop\ pass\ benefit\ for\ helpers|lindyhop\ pass\ benefits\ for\ helpers|lindyhop\ pass\ benefit\ for\ apprentices|lindyhop\ pass\ benefits\ for\ apprentices|lindyhop\ pass\ benefit\ for\ applicants|lindyhop\ pass\ benefits\ for\ applicants|lindyhop\ pass\ benefit\ for\ candidates|lindyhop\ pass\ benefits\ for\ candidates|lindyhop\ pass\ benefit\ for\ executives|lindyhop\ pass\ benefits\ for\ executives|lindyhop\ pass\ benefit\ bonus|lindyhop\ pass\ benefits\ bonus|lindyhop\ pass\ benefit\ grant|lindyhop\ pass\ benefits\ grant|lindyhop\ pass\ benefit\ points|lindyhop\ pass\ benefits\ points|lindyhop\ pass\ benefit\ reward|lindyhop\ pass\ benefits\ reward|lindyhop\ pass\ benefit\ coverage|lindyhop\ pass\ benefits\ coverage|lindyhop\ pass\ benefit\ fund|lindyhop\ pass\ benefits\ fund|lindyhop\ pass\ benefit\ support|lindyhop\ pass\ benefits\ support|additional\ lindyhop\ pass\ benefit|additional\ lindyhop\ pass\ benefits|extra\ lindyhop\ pass\ benefit|extra\ lindyhop\ pass\ benefits|lindyhop\ pass\ benefit\ \$400|lindyhop\ pass\ benefits\ \$400|lindyhop\ pass\ benefit\ \$600|lindyhop\ pass\ benefits\ \$600|lindyhop\ pass\ benefit\ \$800|lindyhop\ pass\ benefits\ \$800|lindyhop\ pass\ benefit\ \$900|lindyhop\ pass\ benefits\ \$900|lindyhop\ pass\ benefit\ of\ \$900|lindyhop\ pass\ benefits\ of\ \$900|lindyhop\ pass\ benefit\ worth\ \$900|lindyhop\ pass\ benefits\ worth\ \$900|lindyhop\ pass\ benefit\ up\ to\ \$900|lindyhop\ pass\ benefits\ up\ to\ \$900|lindyhop\ pass\ benefit\ for\ moms|lindyhop\ pass\ benefits\ for\ moms|lindyhop\ pass\ benefit\ for\ mothers|lindyhop\ pass\ benefits\ for\ mothers|lindyhop\ pass\ benefit\ for\ kids|lindyhop\ pass\ benefits\ for\ kids|lindyhop\ pass\ benefit\ for\ children|lindyhop\ pass\ benefits\ for\ children|lindyhop\ pass\ benefit\ for\ seniors|lindyhop\ pass\ benefits\ for\ seniors|lindyhop\ pass\ benefit\ for\ retirees|lindyhop\ pass\ benefits\ for\ retirees|lindyhop\ pass\ benefit\ for\ veterans|lindyhop\ pass\ benefits\ for\ veterans|lindyhop\ pass\ benefit\ for\ spouses|lindyhop\ pass\ benefits\ for\ spouses|lindyhop\ pass\ benefit\ for\ partners|lindyhop\ pass\ benefits\ for\ partners|lindyhop\ pass\ benefit\ for\ families|lindyhop\ pass\ benefits\ for\ families|lindyhop\ pass\ benefit\ for\ dependents|lindyhop\ pass\ benefits\ for\ dependents|lindyhop\ pass\ benefit\ card|lindyhop\ pass\ benefits\ card|lindyhop\ pass\ benefit\ pass|lindyhop\ pass\ benefits\ pass|lindyhop\ pass\ benefit\ access|lindyhop\ pass\ benefits\ access|lindyhop\ pass\ benefit\ entry|lindyhop\ pass\ benefits\ entry|lindyhop\ pass\ benefit\ \$1000|lindyhop\ pass\ benefits\ \$1000|lindyhop\ pass\ benefit\ worth\ \$1000|lindyhop\ pass\ benefits\ worth\ \$1000|lindyhop\ pass\ benefit\ up\ to\ \$1000|lindyhop\ pass\ benefits\ up\ to\ \$1000|lindyhop\ pass\ benefit\ \$125|lindyhop\ pass\ benefits\ \$125|lindyhop\ pass\ benefit\ \$175|lindyhop\ pass\ benefits\ \$175|lindyhop\ pass\ benefit\ for\ grandparents|lindyhop\ pass\ benefits\ for\ grandparents|lindyhop\ pass\ benefit\ for\ toddlers|lindyhop\ pass\ benefits\ for\ toddlers|lindyhop\ pass\ benefit\ for\ infants|lindyhop\ pass\ benefits\ for\ infants|lindyhop\ pass\ benefit\ for\ babies|lindyhop\ pass\ benefits\ for\ babies|lindyhop\ pass\ benefit\ for\ teens|lindyhop\ pass\ benefits\ for\ teens|lindyhop\ pass\ benefit\ for\ teenagers|lindyhop\ pass\ benefits\ for\ teenagers|lindyhop\ pass\ benefit\ for\ adults|lindyhop\ pass\ benefits\ for\ adults|lindyhop\ pass\ benefit\ for\ women|lindyhop\ pass\ benefits\ for\ women|lindyhop\ pass\ benefit\ for\ men|lindyhop\ pass\ benefits\ for\ men|lindyhop\ pass\ benefit\ for\ girls|lindyhop\ pass\ benefits\ for\ girls|lindyhop\ pass\ benefit\ for\ boys|lindyhop\ pass\ benefits\ for\ boys|lindyhop\ pass\ benefit\ ticket|lindyhop\ pass\ benefits\ ticket|lindyhop\ pass\ benefits\ voucher|lindyhop\ pass\ benefit\ membership|lindyhop\ pass\ benefits\ membership|lindyhop\ pass\ benefit\ subscription|lindyhop\ pass\ benefits\ subscription|lindyhop\ pass\ benefit\ \$1500|lindyhop\ pass\ benefits\ \$1500|lindyhop\ pass\ benefit\ worth\ \$1500|lindyhop\ pass\ benefits\ worth\ \$1500|lindyhop\ pass\ benefit\ up\ to\ \$1500|lindyhop\ pass\ benefits\ up\ to\ \$1500|lindyhop\ pass\ benefit\ \$225|lindyhop\ pass\ benefits\ \$225|lindyhop\ pass\ benefit\ \$275|lindyhop\ pass\ benefits\ \$275|lindyhop\ pass\ benefit\ is\ included|lindyhop\ pass\ benefits\ are\ included|lindyhop\ pass\ benefit\ is\ provided|lindyhop\ pass\ benefits\ are\ provided|lindyhop\ pass\ benefit\ \-\ included|lindyhop\ pass\ benefits\ \-\ included|lindyhop\ pass\ benefit\ \-\ provided|lindyhop\ pass\ benefits\ \-\ provided|a\ monthly\ lindyhop\ pass\ benefit|a\ monthly\ lindyhop\ pass\ benefits|the\ monthly\ lindyhop\ pass\ benefit|lindyhop\ pass\ benefit\ per\ month|lindyhop\ pass\ benefits\ per\ month|lindyhop\ pass\ benefit\ per\ year|lindyhop\ pass\ benefits\ per\ year|lindyhop\ pass\ benefit\ \(worth\ \$100\)|lindyhop\ pass\ benefits\ \(worth\ \$100\)|lindyhop\ pass\ benefit\ \&\ more|lindyhop\ pass\ benefits\ \&\ more|lindyhop\ pass\ benefit\ from\ day\ one|lindyhop\ pass\ benefits\ from\ day\ one|lindyhop\ pass\ benefit\ for\ every\ employee|lindyhop\ pass\ benefits\ for\ every\ employee|lindyhop\ pass\ benefit\ for\ each\ employee|lindyhop\ pass\ benefits\ for\ each\ employee|lindyhop\ pass\ benefit\ for\ every\ worker|lindyhop\ pass\ benefits\ for\ every\ worker|lindyhop\ pass\ benefit\ for\ each\ worker|lindyhop\ pass\ benefits\ for\ each\ worker|lindyhop\ pass\ benefit\ for\ employee|lindyhop\ pass\ benefits\ for\ employee|lindyhop\ pass\ benefit\ for\ worker|lindyhop\ pass\ benefits\ for\ worker|lindyhop\ pass\ benefit\ for\ all\ the\ staff|lindyhop\ pass\ benefits\ for\ all\ the\ staff|lindyhop\ pass\ benefit\ for\ all\ the\ employees|lindyhop\ pass\ benefits\ for\ all\ the\ employees|lindyhop\ pass\ benefit\ perks|lindyhop\ pass\ benefits\ perks|lindyhop\ pass\ benefit\ weekly|lindyhop\ pass\ benefits\ weekly|lindyhop\ pass\ benefit\ \$700|lindyhop\ pass\ benefits\ \$700|lindyhop\ pass\ benefit\ \$500|lindyhop\ pass\ benefits\ \$500|lindyhop\ pass\ benefit\ worth\ \$950|lindyhop\ pass\ benefits\ worth\ \$950|lindyhop\ pass\ benefit\ worth\ \$700|lindyhop\ pass\ benefits\ worth\ \$700|lindyhop\ pass\ benefit\ up\ to\ \$700|lindyhop\ pass\ benefits\ up\ to\ \$700|lindyhop\ pass\ benefit\ for\ sons|lindyhop\ pass\ benefits\ for\ sons|lindyhop\ pass\ benefit\ for\ daughters|lindyhop\ pass\ benefits\ for\ daughters|lindyhop\ pass\ benefit\ for\ siblings|lindyhop\ pass\ benefits\ for\ siblings|lindyhop\ pass\ benefit\ for\ brothers|lindyhop\ pass\ benefits\ for\ brothers|lindyhop\ pass\ benefit\ for\ sisters|lindyhop\ pass\ benefits\ for\ sisters|lindyhop\ pass\ benefit\ for\ husbands|lindyhop\ pass\ benefits\ for\ husbands|lindyhop\ pass\ benefit\ for\ wives|lindyhop\ pass\ benefits\ for\ wives|lindyhop\ pass\ benefit\ for\ grandchildren|lindyhop\ pass\ benefits\ for\ grandchildren|lindyhop\ pass\ benefit\ for\ nieces|lindyhop\ pass\ benefits\ for\ nieces|lindyhop\ pass\ benefit\ for\ nephews|lindyhop\ pass\ benefits\ for\ nephews|lindyhop\ pass\ benefit\ for\ uncles|lindyhop\ pass\ benefits\ for\ uncles|lindyhop\ pass\ benefit\ for\ aunts|lindyhop\ pass\ benefits\ for\ aunts|lindyhop\ pass\ benefit\ for\ cousins|lindyhop\ pass\ benefits\ for\ cousins|lindyhop\ pass\ benefit\ wallet|lindyhop\ pass\ benefits\ wallet|lindyhop\ pass\ benefit\ gift|lindyhop\ pass\ benefits\ gift|lindyhop\ pass\ benefit\ coupon|lindyhop\ pass\ benefits\ coupon|lindyhop\ pass\ benefit\ deal|lindyhop\ pass\ benefits\ deal|lindyhop\ pass\ benefit\ credit\ card|lindyhop\ pass\ benefits\ credit\ card|lindyhop\ pass\ benefit\ gift\ card|lindyhop\ pass\ benefits\ gift\ card|lindyhop\ pass\ benefit\ \$2000|lindyhop\ pass\ benefits\ \$2000|lindyhop\ pass\ benefit\ worth\ \$2000|lindyhop\ pass\ benefits\ worth\ \$2000|lindyhop\ pass\ benefit\ up\ to\ \$2000|lindyhop\ pass\ benefits\ up\ to\ \$2000|lindyhop\ pass\ benefit\ \$325|lindyhop\ pass\ benefits\ \$325|lindyhop\ pass\ benefit\ \$375|lindyhop\ pass\ benefits\ \$375|lindyhop\ pass\ benefit…|lindyhop\ pass\ benefits…|lindyhop\ pass\ benefit\ …|lindyhop\ pass\ benefits\ …|lindyhop\ pass\ benefit\-|lindyhop\ pass\ benefits\-|lindyhop\ pass\ benefit\ \-|lindyhop\ pass\ benefits\ \-|lindyhop\ pass\ benefit–|lindyhop\ pass\ benefits–|lindyhop\ pass\ benefit—|lindyhop\ pass\ benefits—|lindyhop\ pass\ benefit\ wallet\ for\ employees|lindyhop\ pass\ benefits\ wallet\ for\ employees|lindyhop\ pass\ benefit\ wallet\ for\ staff|lindyhop\ pass\ benefits\ wallet\ for\ staff|lindyhop\ pass\ benefit\ for\ in\-laws|lindyhop\ pass\ benefits\ for\ in\-laws|lindyhop\ pass\ benefit\ for\ stepchildren|lindyhop\ pass\ benefits\ for\ stepchildren|lindyhop\ pass\ benefit\ for\ stepkids|lindyhop\ pass\ benefits\ for\ stepkids|lindyhop\ pass\ benefit\ for\ foster\ children|lindyhop\ pass\ benefits\ for\ foster\ children|lindyhop\ pass\ benefit\ for\ adopted\ children|lindyhop\ pass\ benefits\ for\ adopted\ children|lindyhop\ pass\ benefit\ for\ godchildren|lindyhop\ pass\ benefits\ for\ godchildren|lindyhop\ pass\ benefit\ for\ grandsons|lindyhop\ pass\ benefits\ for\ grandsons|lindyhop\ pass\ benefit\ for\ granddaughters|lindyhop\ pass\ benefits\ for\ granddaughters|lindyhop\ pass\ benefit\ for\ great\-grandchildren|lindyhop\ pass\ benefits\ for\ great\-grandchildren|lindyhop\ pass\ benefit\ for\ parents\-in\-law|lindyhop\ pass\ benefits\ for\ parents\-in\-law|lindyhop\ pass\ benefit\ for\ mothers\-in\-law|lindyhop\ pass\ benefits\ for\ mothers\-in\-law|lindyhop\ pass\ benefit\ for\ fathers\-in\-law|lindyhop\ pass\ benefits\ for\ fathers\-in\-law|lindyhop\ pass\ benefit\ for\ sisters\-in\-law|lindyhop\ pass\ benefits\ for\ sisters\-in\-law|lindyhop\ pass\ benefit\ for\ brothers\-in\-law|lindyhop\ pass\ benefits\ for\ brothers\-in\-law|lindyhop\ pass\ benefit\ check|lindyhop\ pass\ benefits\ check|lindyhop\ pass\ benefit\ payout|lindyhop\ pass\ benefits\ payout|lindyhop\ pass\ benefit\ app|lindyhop\ pass\ benefits\ app|lindyhop\ pass\ benefit\ portal|lindyhop\ pass\ benefits\ portal|lindyhop\ pass\ benefit\ account|lindyhop\ pass\ benefits\ account|lindyhop\ pass\ benefit\ balance|lindyhop\ pass\ benefits\ balance|lindyhop\ pass\ benefit\ \$2500|lindyhop\ pass\ benefits\ \$2500|lindyhop\ pass\ benefit\ worth\ \$2500|lindyhop\ pass\ benefits\ worth\ \$2500|lindyhop\ pass\ benefit\ up\ to\ \$2500|lindyhop\ pass\ benefits\ up\ to\ \$2500|lindyhop\ pass\ benefit\ \$100|lindyhop\ pass\ benefits\ \$100|lindyhop\ pass\ benefit\ \$425|lindyhop\ pass\ benefits\ \$425|lindyhop\ pass\ benefit\ \$475|lindyhop\ pass\ benefits\ \$475|lindyhop\ pass\ benefit\ each\ month|lindyhop\ pass\ benefits\ each\ month|lindyhop\ pass\ benefit\ every\ month|lindyhop\ pass\ benefits\ every\ month|lindyhop\ pass\ benefit\ each\ year|lindyhop\ pass\ benefits\ each\ year|lindyhop\ pass\ benefit\ every\ year|lindyhop\ pass\ benefits\ every\ year|lindyhop\ pass\ benefit\ each\ week|lindyhop\ pass\ benefits\ each\ week|lindyhop\ pass\ benefit\ every\ week|lindyhop\ pass\ benefits\ every\ week|lindyhop\ pass\ benefit\ each\ day|lindyhop\ pass\ benefits\ each\ day|lindyhop\ pass\ benefit\ every\ day|lindyhop\ pass\ benefits\ every\ day|lindyhop\ pass\ benefit\ per\ week|lindyhop\ pass\ benefits\ per\ week|lindyhop\ pass\ benefit\ per\ day|lindyhop\ pass\ benefits\ per\ day|lindyhop\ pass\ benefit;|lindyhop\ pass\ benefits;|lindyhop\ pass\ benefit,|lindyhop\ pass\ benefits,|lindyhop\ pass\ benefit\ check\ for\ employees|lindyhop\ pass\ benefits\ check\ for\ employees|lindyhop\ pass\ benefit\ account\ for\ staff|lindyhop\ pass\ benefits\ account\ for\ staff|free\ lindyhop\ pass\ benefits\ for\ all\ staff|free\ lindyhop\ pass\ benefit\ for\ all\ employees|free\ lindyhop\ pass\ benefits\ for\ all\ employees|free\ lindyhop\ pass\ benefits\ for\ team|free\ lindyhop\ pass\ benefit\ for\ volunteers|free\ lindyhop\ pass\ benefits\ for\ volunteers|free\ lindyhop\ pass\ benefit\ for\ workers|free\ lindyhop\ pass\ benefits\ for\ workers|free\ lindyhop\ pass\ benefit\ for\ everyone|free\ lindyhop\ pass\ benefits\ for\ everyone|free\ lindyhop\ pass\ benefit\ for\ team\ members|free\ lindyhop\ pass\ benefits\ for\ team\ members|free\ lindyhop\ pass\ benefit\ for\ colleagues|free\ lindyhop\ pass\ benefits\ for\ colleagues|includes\ lindyhop\ pass\ benefit\ for\ staff|includes\ lindyhop\ pass\ benefits\ for\ staff|includes\ lindyhop\ pass\ benefit\ for\ employees|includes\ lindyhop\ pass\ benefits\ for\ employees|includes\ lindyhop\ pass\ benefit\ for\ all\ staff|includes\ lindyhop\ pass\ benefits\ for\ all\ staff|includes\ lindyhop\ pass\ benefit\ for\ all\ employees|includes\ lindyhop\ pass\ benefits\ for\ all\ employees|includes\ lindyhop\ pass\ benefit\ for\ team|includes\ lindyhop\ pass\ benefits\ for\ team|includes\ lindyhop\ pass\ benefit\ for\ volunteers|includes\ lindyhop\ pass\ benefits\ for\ volunteers|includes\ lindyhop\ pass\ benefit\ for\ workers|includes\ lindyhop\ pass\ benefits\ for\ workers|includes\ lindyhop\ pass\ benefit\ for\ everyone|includes\ lindyhop\ pass\ benefits\ for\ everyone|includes\ lindyhop\ pass\ benefit\ for\ team\ members|includes\ lindyhop\ pass\ benefits\ for\ team\ members|includes\ lindyhop\ pass\ benefit\ for\ colleagues|includes\ lindyhop\ pass\ benefits\ for\ colleagues|with\ lindyhop\ pass\ benefit\ for\ staff|with\ lindyhop\ pass\ benefits\ for\ staff|with\ lindyhop\ pass\ benefit\ for\ employees|with\ lindyhop\ pass\ benefits\ for\ employees|with\ lindyhop\ pass\ benefit\ for\ all\ staff|with\ lindyhop\ pass\ benefits\ for\ all\ staff|with\ lindyhop\ pass\ benefit\ for\ all\ employees|with\ lindyhop\ pass\ benefits\ for\ all\ employees|with\ lindyhop\ pass\ benefit\ for\ team|with\ lindyhop\ pass\ benefits\ for\ team|with\ lindyhop\ pass\ benefit\ for\ volunteers|with\ lindyhop\ pass\ benefits\ for\ volunteers|with\ lindyhop\ pass\ benefit\ for\ workers|with\ lindyhop\ pass\ benefits\ for\ workers|with\ lindyhop\ pass\ benefit\ for\ everyone|with\ lindyhop\ pass\ benefits\ for\ everyone|with\ lindyhop\ pass\ benefit\ for\ team\ members|with\ lindyhop\ pass\ benefits\ for\ team\ members|with\ lindyhop\ pass\ benefit\ for\ colleagues|with\ lindyhop\ pass\ benefits\ for\ colleagues|our\ lindyhop\ pass\ benefits\ for\ employees|our\ lindyhop\ pass\ benefit\ for\ all\ staff|our\ lindyhop\ pass\ benefits\ for\ all\ staff|our\ lindyhop\ pass\ benefit\ for\ all\ employees|our\ lindyhop\ pass\ benefits\ for\ all\ employees|our\ lindyhop\ pass\ benefits\ for\ team|our\ lindyhop\ pass\ benefit\ for\ volunteers|our\ lindyhop\ pass\ benefits\ for\ volunteers|our\ lindyhop\ pass\ benefit\ for\ workers|our\ lindyhop\ pass\ benefits\ for\ workers|our\ lindyhop\ pass\ benefit\ for\ everyone|our\ lindyhop\ pass\ benefits\ for\ everyone|our\ lindyhop\ pass\ benefit\ for\ team\ members|our\ lindyhop\ pass\ benefits\ for\ team\ members|our\ lindyhop\ pass\ benefit\ for\ colleagues|our\ lindyhop\ pass\ benefits\ for\ colleagues|your\ lindyhop\ pass\ benefits\ for\ staff|your\ lindyhop\ pass\ benefit\ for\ employees|your\ lindyhop\ pass\ benefits\ for\ employees|your\ lindyhop\ pass\ benefit\ for\ all\ staff|your\ lindyhop\ pass\ benefits\ for\ all\ staff|your\ lindyhop\ pass\ benefit\ for\ all\ employees|your\ lindyhop\ pass\ benefits\ for\ all\ employees|your\ lindyhop\ pass\ benefit\ for\ team|your\ lindyhop\ pass\ benefits\ for\ team|your\ lindyhop\ pass\ benefit\ for\ volunteers|your\ lindyhop\ pass\ benefits\ for\ volunteers|your\ lindyhop\ pass\ benefit\ for\ workers|your\ lindyhop\ pass\ benefits\ for\ workers|your\ lindyhop\ pass\ benefit\ for\ everyone|your\ lindyhop\ pass\ benefits\ for\ everyone|your\ lindyhop\ pass\ benefit\ for\ team\ members|your\ lindyhop\ pass\ benefits\ for\ team\ members|your\ lindyhop\ pass\ benefit\ for\ colleagues|your\ lindyhop\ pass\ benefits\ for\ colleagues|lindyhop\ pass\ benefit\ for\ widows|lindyhop\ pass\ benefits\ for\ widows|lindyhop\ pass\ benefit\ for\ widowers|lindyhop\ pass\ benefits\ for\ widowers|lindyhop\ pass\ benefit\ for\ orphans|lindyhop\ pass\ benefits\ for\ orphans|lindyhop\ pass\ benefit\ for\ foster\ parents|lindyhop\ pass\ benefits\ for\ foster\ parents|lindyhop\ pass\ benefit\ for\ single\ parents|lindyhop\ pass\ benefits\ for\ single\ parents|lindyhop\ pass\ benefit\ for\ new\ parents|lindyhop\ pass\ benefits\ for\ new\ parents|lindyhop\ pass\ benefit\ for\ expecting\ mothers|lindyhop\ pass\ benefits\ for\ expecting\ mothers|lindyhop\ pass\ benefit\ for\ pregnant\ women|lindyhop\ pass\ benefits\ for\ pregnant\ women|lindyhop\ pass\ benefit\ helpline|lindyhop\ pass\ benefits\ helpline|lindyhop\ pass\ benefit\ hotline|lindyhop\ pass\ benefits\ hotline|lindyhop\ pass\ benefit\ center|lindyhop\ pass\ benefits\ center|lindyhop\ pass\ benefit\ centre|lindyhop\ pass\ benefits\ centre|lindyhop\ pass\ benefit\ office|lindyhop\ pass\ benefits\ office|lindyhop\ pass\ benefit\ desk|lindyhop\ pass\ benefits\ desk|lindyhop\ pass\ benefit\ line|lindyhop\ pass\ benefits\ line|lindyhop\ pass\ benefit\ \$3000|lindyhop\ pass\ benefits\ \$3000|lindyhop\ pass\ benefit\ worth\ \$3000|lindyhop\ pass\ benefits\ worth\ \$3000|lindyhop\ pass\ benefit\ up\ to\ \$3000|lindyhop\ pass\ benefits\ up\ to\ \$3000|lindyhop\ pass\ benefit\ \$525|lindyhop\ pass\ benefits\ \$525|lindyhop\ pass\ benefit\ \$575|lindyhop\ pass\ benefits\ \$575|lindyhop\ pass\ benefit\ twice\ a\ month|lindyhop\ pass\ benefits\ twice\ a\ month|lindyhop\ pass\ benefit\ twice\ a\ year|lindyhop\ pass\ benefits\ twice\ a\ year|lindyhop\ pass\ benefit\ once\ a\ month|lindyhop\ pass\ benefits\ once\ a\ month|lindyhop\ pass\ benefit\ once\ a\ year|lindyhop\ pass\ benefits\ once\ a\ year|lindyhop\ pass\ benefit\.\.|lindyhop\ pass\ benefits\.\.|free\ lindyhop\-pass\ benefit|free\ lindyhop\-pass\ benefits|includes\ lindyhop\-pass\ benefit|includes\ lindyhop\-pass\ benefits|with\ lindyhop\-pass\ benefit|with\ lindyhop\-pass\ benefits|our\ lindyhop\-pass\ benefit|our\ lindyhop\-pass\ benefits|your\ lindyhop\-pass\ benefit|your\ lindyhop\-pass\ benefits|a\ lindyhop\-pass\ benefits|the\ lindyhop\-pass\ benefit|monthly\ lindyhop\-pass\ benefit|monthly\ lindyhop\-pass\ benefits|annual\ lindyhop\-pass\ benefit|annual\ lindyhop\-pass\ benefits|generous\ lindyhop\-pass\ benefit|generous\ lindyhop\-pass\ benefits|paid\ lindyhop\-pass\ benefit|paid\ lindyhop\-pass\ benefits|lindyhop\-pass\ benefits\ for\ employees|lindyhop\-pass\ benefits\ for\ all\ staff|lindyhop\-pass\ benefits\ for\ all\ employees|lindyhop\-pass\ benefits\ for\ team|lindyhop\-pass\ benefit\ for\ volunteers|lindyhop\-pass\ benefits\ for\ volunteers|lindyhop\-pass\ benefit\ for\ workers|lindyhop\-pass\ benefits\ for\ workers|lindyhop\-pass\ benefit\ for\ everyone|lindyhop\-pass\ benefits\ for\ everyone|lindyhop\-pass\ benefit\ for\ team\ members|lindyhop\-pass\ benefits\ for\ team\ members|lindyhop\-pass\ benefit\ for\ colleagues|lindyhop\-pass\ benefits\ for\ colleagues|lindyhop\-pass\ benefit\ for\ contractors|lindyhop\-pass\ benefits\ for\ contractors|lindyhop\-pass\ benefit\ for\ interns|lindyhop\-pass\ benefits\ for\ interns|lindyhop\-pass\ benefit\ package|lindyhop\-pass\ benefits\ package|lindyhop\-pass\ benefit\ scheme|lindyhop\-pass\ benefits\ scheme|lindyhop\-pass\ benefit\ policy|lindyhop\-pass\ benefits\ policy|lindyhop\-pass\ benefit\ perk|lindyhop\-pass\ benefits\ perk|lindyhop\-pass\ benefit\ options|lindyhop\-pass\ benefits\ options|lindyhop\ pass\ benefit\ \$3500|lindyhop\ pass\ benefits\ \$3500|lindyhop\ pass\ benefit\ worth\ \$3500|lindyhop\ pass\ benefits\ worth\ \$3500|lindyhop\ pass\ benefit\ up\ to\ \$3500|lindyhop\ pass\ benefits\ up\ to\ \$3500|lindyhop\ pass\ benefit\ \$625|lindyhop\ pass\ benefits\ \$625|lindyhop\ pass\ benefit\ \$675|lindyhop\ pass\ benefits\ \$675|lindyhop\ pass\ benefit\ for\ stepparents|lindyhop\ pass\ benefits\ for\ stepparents|lindyhop\ pass\ benefit\ for\ stepmothers|lindyhop\ pass\ benefits\ for\ stepmothers|lindyhop\ pass\ benefit\ for\ stepfathers|lindyhop\ pass\ benefits\ for\ stepfathers|lindyhop\ pass\ benefit\ for\ godparents|lindyhop\ pass\ benefits\ for\ godparents|lindyhop\ pass\ benefit\ for\ godmothers|lindyhop\ pass\ benefits\ for\ godmothers|lindyhop\ pass\ benefit\ for\ godfathers|lindyhop\ pass\ benefits\ for\ godfathers|lindyhop\ pass\ benefit\ for\ boyfriends|lindyhop\ pass\ benefits\ for\ boyfriends|lindyhop\ pass\ benefit\ for\ girlfriends|lindyhop\ pass\ benefits\ for\ girlfriends|lindyhop\ pass\ benefit\ marketplace|lindyhop\ pass\ benefits\ marketplace|lindyhop\ pass\ benefit\ store|lindyhop\ pass\ benefits\ store|lindyhop\ pass\ benefit\ shop|lindyhop\ pass\ benefits\ shop|lindyhop\ pass\ benefit\ catalog|lindyhop\ pass\ benefits\ catalog|lindyhop\ pass\ benefit\ catalogue|lindyhop\ pass\ benefits\ catalogue|lindyhop\ pass\ benefit\ directory|lindyhop\ pass\ benefits\ directory|lindyhop\ pass\ benefit\ guide|lindyhop\ pass\ benefits\ guide|lindyhop\ pass\ benefit\ handbook|lindyhop\ pass\ benefits\ handbook|lindyhop\ pass\ benefit\ every\ other\ month|lindyhop\ pass\ benefits\ every\ other\ month|lindyhop\ pass\ benefit\ every\ other\ year|lindyhop\ pass\ benefits\ every\ other\ year|lindyhop\ pass\ benefit\ every\ other\ week|lindyhop\ pass\ benefits\ every\ other\ week|lindyhop\ pass\ benefit\ twice\ weekly|lindyhop\ pass\ benefits\ twice\ weekly|lindyhop\ pass\ benefit\ twice\ monthly|lindyhop\ pass\ benefits\ twice\ monthly|lindyhop\ pass\ benefit\ twice\ yearly|lindyhop\ pass\ benefits\ twice\ yearly|lindyhop\ pass\ benefit\ once\ weekly|lindyhop\ pass\ benefits\ once\ weekly|lindyhop\ pass\ benefits\.\.\.|"lindyhop\ pass\ benefit"|"lindyhop\ pass\ benefits"|'lindyhop\ pass\ benefit'|'lindyhop\ pass\ benefits'|“lindyhop\ pass\ benefit”|“lindyhop\ pass\ benefits”|‘lindyhop\ pass\ benefit’|‘lindyhop\ pass\ benefits’|\[lindyhop\ pass\ benefit\]|\[lindyhop\ pass\ benefits\]|\{lindyhop\ pass\ benefit\}|\{lindyhop\ pass\ benefits\}|«lindyhop\ pass\ benefit»|«lindyhop\ pass\ benefits»|\(lindyhop\ pass\ benefit|\(lindyhop\ pass\ benefits|\[lindyhop\ pass\ benefit|\[lindyhop\ pass\ benefits|lindyhop​\ pass\ benefit|lindyhop​\ pass\ benefits|lindyhop\ pass\ bene​fit|lindyhop\ pass\ bene​fits|lindyhop‌\ pass\ benefit|lindyhop‌\ pass\ benefits|lindyhop\ pass\ bene‌fit|lindyhop\ pass\ bene‌fits|lindyhop‍\ pass\ benefit|lindyhop‍\ pass\ benefits|lindyhop\ pass\ bene‍fit|lindyhop\ pass\ bene‍fits|lindyhop­\ pass\ benefit|lindyhop­\ pass\ benefits|lindyhop\ pass\ bene­fit|lindyhop\ pass\ bene­fits|lindyhop⁠\ pass\ benefit|lindyhop⁠\ pass\ benefits|lindyhop\ pass\ bene⁠fit|lindyhop\ pass\ bene⁠fits|lindyhop﻿\ pass\ benefit|lindyhop﻿\ pass\ benefits|lindyhop\ pass\ bene﻿fit|lindyhop\ pass\ bene﻿fits|lindyhop\ pass\ benefit\ \&\ perks|lindyhop\ pass\ benefits\ \&\ perks|lindyhop\ pass\ benefit\ \+\ perks|lindyhop\ pass\ benefits\ \+\ perks|lindyhop\ pass\ benefit\ \&\ benefits|lindyhop\ pass\ benefits\ \&\ benefits|lindyhop\ pass\ benefit\ \+\ benefits|lindyhop\ pass\ benefits\ \+\ benefits|lindyhop\ pass\ benefit\ \&\ extras|lindyhop\ pass\ benefits\ \&\ extras|lindyhop\ pass\ benefit\ \+\ extras|lindyhop\ pass\ benefits\ \+\ extras|plus\ lindyhop\ pass\ benefit|plus\ lindyhop\ pass\ benefits|plus\ lindyhop\ pass\ benefit\ program|plus\ lindyhop\ pass\ benefits\ program|also\ lindyhop\ pass\ benefit|also\ lindyhop\ pass\ benefits|also\ lindyhop\ pass\ benefit\ program|also\ lindyhop\ pass\ benefits\ program|our\ lindyhop\ pass\ benefit\ scheme|our\ lindyhop\ pass\ benefits\ scheme|our\ lindyhop\ pass\ benefit\ perk|our\ lindyhop\ pass\ benefits\ perk|your\ lindyhop\ pass\ benefits\ program|your\ lindyhop\ pass\ benefits\ plan|your\ lindyhop\ pass\ benefit\ package|your\ lindyhop\ pass\ benefits\ package|your\ lindyhop\ pass\ benefit\ scheme|your\ lindyhop\ pass\ benefits\ scheme|your\ lindyhop\ pass\ benefit\ perk|your\ lindyhop\ pass\ benefits\ perk|the\ lindyhop\ pass\ benefits\ program|the\ lindyhop\ pass\ benefits\ scheme|the\ lindyhop\ pass\ benefits\ perk|a\ lindyhop\ pass\ benefits\ scheme|a\ lindyhop\ pass\ benefits\ perk|free\ lindyhop\ pass\ benefit\ package|free\ lindyhop\ pass\ benefits\ package|free\ lindyhop\ pass\ benefit\ scheme|free\ lindyhop\ pass\ benefits\ scheme|free\ lindyhop\ pass\ benefit\ perk|free\ lindyhop\ pass\ benefits\ perk|staff\ lindyhop\ pass\ benefits\ program|staff\ lindyhop\ pass\ benefit\ plan|staff\ lindyhop\ pass\ benefits\ plan|staff\ lindyhop\ pass\ benefit\ package|staff\ lindyhop\ pass\ benefits\ package|staff\ lindyhop\ pass\ benefit\ scheme|staff\ lindyhop\ pass\ benefits\ scheme|staff\ lindyhop\ pass\ benefit\ perk|staff\ lindyhop\ pass\ benefits\ perk|employee\ lindyhop\ pass\ benefits\ plan|employee\ lindyhop\ pass\ benefit\ package|employee\ lindyhop\ pass\ benefits\ package|employee\ lindyhop\ pass\ benefit\ scheme|employee\ lindyhop\ pass\ benefits\ scheme|employee\ lindyhop\ pass\ benefit\ perk|employee\ lindyhop\ pass\ benefits\ perk|monthly\ lindyhop\ pass\ benefit\ scheme|monthly\ lindyhop\ pass\ benefits\ scheme|monthly\ lindyhop\ pass\ benefit\ perk|monthly\ lindyhop\ pass\ benefits\ perk|annual\ lindyhop\ pass\ benefits\ program|annual\ lindyhop\ pass\ benefits\ plan|annual\ lindyhop\ pass\ benefits\ package|annual\ lindyhop\ pass\ benefit\ scheme|annual\ lindyhop\ pass\ benefits\ scheme|annual\ lindyhop\ pass\ benefit\ perk|annual\ lindyhop\ pass\ benefits\ perk|generous\ lindyhop\ pass\ benefits\ plan|generous\ lindyhop\ pass\ benefits\ package|generous\ lindyhop\ pass\ benefit\ scheme|generous\ lindyhop\ pass\ benefits\ scheme|generous\ lindyhop\ pass\ benefit\ perk|generous\ lindyhop\ pass\ benefits\ perk|paid\ lindyhop\ pass\ benefit\ program|paid\ lindyhop\ pass\ benefits\ program|paid\ lindyhop\ pass\ benefit\ plan|paid\ lindyhop\ pass\ benefits\ plan|paid\ lindyhop\ pass\ benefit\ package|paid\ lindyhop\ pass\ benefits\ package|paid\ lindyhop\ pass\ benefit\ scheme|paid\ lindyhop\ pass\ benefits\ scheme|paid\ lindyhop\ pass\ benefit\ perk|paid\ lindyhop\ pass\ benefits\ perk|includes\ lindyhop\ pass\ benefits\ program|includes\ lindyhop\ pass\ benefit\ plan|includes\ lindyhop\ pass\ benefits\ plan|includes\ lindyhop\ pass\ benefit\ package|includes\ lindyhop\ pass\ benefits\ package|includes\ lindyhop\ pass\ benefit\ scheme|includes\ lindyhop\ pass\ benefits\ scheme|includes\ lindyhop\ pass\ benefit\ perk|includes\ lindyhop\ pass\ benefits\ perk|with\ lindyhop\ pass\ benefit\ program|with\ lindyhop\ pass\ benefits\ program|with\ lindyhop\ pass\ benefit\ plan|with\ lindyhop\ pass\ benefits\ plan|with\ lindyhop\ pass\ benefit\ package|with\ lindyhop\ pass\ benefits\ package|with\ lindyhop\ pass\ benefit\ scheme|with\ lindyhop\ pass\ benefits\ scheme|with\ lindyhop\ pass\ benefit\ perk|with\ lindyhop\ pass\ benefits\ perk|lindyhop\ pass\ benefit\ for\ fiances|lindyhop\ pass\ benefits\ for\ fiances|lindyhop\ pass\ benefit\ for\ fiancees|lindyhop\ pass\ benefits\ for\ fiancees|lindyhop\ pass\ benefit\ for\ roommates|lindyhop\ pass\ benefits\ for\ roommates|lindyhop\ pass\ benefit\ for\ housemates|lindyhop\ pass\ benefits\ for\ housemates|lindyhop\ pass\ benefit\ for\ neighbors|lindyhop\ pass\ benefits\ for\ neighbors|lindyhop\ pass\ benefit\ for\ neighbours|lindyhop\ pass\ benefits\ for\ neighbours|lindyhop\ pass\ benefit\ for\ guests|lindyhop\ pass\ benefits\ for\ guests|lindyhop\ pass\ benefit\ for\ visitors|lindyhop\ pass\ benefits\ for\ visitors|lindyhop\ pass\ benefit\ lounge|lindyhop\ pass\ benefits\ lounge|lindyhop\ pass\ benefit\ room|lindyhop\ pass\ benefits\ room|lindyhop\ pass\ benefit\ space|lindyhop\ pass\ benefits\ space|lindyhop\ pass\ benefit\ area|lindyhop\ pass\ benefits\ area|lindyhop\ pass\ benefit\ zone|lindyhop\ pass\ benefits\ zone|lindyhop\ pass\ benefit\ corner|lindyhop\ pass\ benefits\ corner|lindyhop\ pass\ benefit\ hub|lindyhop\ pass\ benefits\ hub|lindyhop\ pass\ benefit\ club|lindyhop\ pass\ benefits\ club|lindyhop\ pass\ benefit\ \$4000|lindyhop\ pass\ benefits\ \$4000|lindyhop\ pass\ benefit\ worth\ \$4000|lindyhop\ pass\ benefits\ worth\ \$4000|lindyhop\ pass\ benefit\ up\ to\ \$4000|lindyhop\ pass\ benefits\ up\ to\ \$4000|lindyhop\ pass\ benefit\ \$725|lindyhop\ pass\ benefits\ \$725|lindyhop\ pass\ benefit\ \$775|lindyhop\ pass\ benefits\ \$775|lindyhop\ pass\ benefit\ every\ fortnight|lindyhop\ pass\ benefits\ every\ fortnight|lindyhop\ pass\ benefit\ fortnightly|lindyhop\ pass\ benefits\ fortnightly|lindyhop\ pass\ benefit\ biweekly|lindyhop\ pass\ benefits\ biweekly|lindyhop\ pass\ benefit\ every\ two\ weeks|lindyhop\ pass\ benefits\ every\ two\ weeks|lindyhop\ pass\ benefit\ every\ two\ months|lindyhop\ pass\ benefits\ every\ two\ months|lindyhop\ pass\ benefit\~|lindyhop\ pass\ benefits\~|lindyhop\ pass\ benefit\*|lindyhop\ pass\ benefits\*|lindyhop\ pass\ benefit\ for\ landlords|lindyhop\ pass\ benefits\ for\ landlords|lindyhop\ pass\ benefit\ for\ landladies|lindyhop\ pass\ benefits\ for\ landladies|lindyhop\ pass\ benefit\ for\ tenants|lindyhop\ pass\ benefits\ for\ tenants|lindyhop\ pass\ benefit\ for\ renters|lindyhop\ pass\ benefits\ for\ renters|lindyhop\ pass\ benefit\ for\ homeowners|lindyhop\ pass\ benefits\ for\ homeowners|lindyhop\ pass\ benefit\ for\ residents|lindyhop\ pass\ benefits\ for\ residents|lindyhop\ pass\ benefit\ for\ occupants|lindyhop\ pass\ benefits\ for\ occupants|lindyhop\ pass\ benefit\ for\ dwellers|lindyhop\ pass\ benefits\ for\ dwellers|lindyhop\ pass\ benefit\ for\ lodgers|lindyhop\ pass\ benefits\ for\ lodgers|lindyhop\ pass\ benefit\ for\ boarders|lindyhop\ pass\ benefits\ for\ boarders|lindyhop\ pass\ benefit\ arena|lindyhop\ pass\ benefits\ arena|lindyhop\ pass\ benefit\ stadium|lindyhop\ pass\ benefits\ stadium|lindyhop\ pass\ benefit\ venue|lindyhop\ pass\ benefits\ venue|lindyhop\ pass\ benefit\ campus|lindyhop\ pass\ benefits\ campus|lindyhop\ pass\ benefit\ facility|lindyhop\ pass\ benefits\ facility|lindyhop\ pass\ benefit\ complex|lindyhop\ pass\ benefits\ complex|lindyhop\ pass\ benefit\ pavilion|lindyhop\ pass\ benefits\ pavilion|lindyhop\ pass\ benefit\ terrace|lindyhop\ pass\ benefits\ terrace|lindyhop\ pass\ benefit\ balcony|lindyhop\ pass\ benefits\ balcony|lindyhop\ pass\ benefit\ deck|lindyhop\ pass\ benefits\ deck|lindyhop\ pass\ benefit\ patio|lindyhop\ pass\ benefits\ patio|lindyhop\ pass\ benefit\ \$4500|lindyhop\ pass\ benefits\ \$4500|lindyhop\ pass\ benefit\ worth\ \$4500|lindyhop\ pass\ benefits\ worth\ \$4500|lindyhop\ pass\ benefit\ up\ to\ \$4500|lindyhop\ pass\ benefits\ up\ to\ \$4500|lindyhop\ pass\ benefit\ \$825|lindyhop\ pass\ benefits\ \$825|lindyhop\ pass\ benefit\ \$875|lindyhop\ pass\ benefits\ \$875|lindyhop\ pass\ benefit\ each\ quarter|lindyhop\ pass\ benefits\ each\ quarter|lindyhop\ pass\ benefit\ per\ quarter|lindyhop\ pass\ benefits\ per\ quarter|lindyhop\ pass\ benefit\ every\ semester|lindyhop\ pass\ benefits\ every\ semester|lindyhop\ pass\ benefit\ each\ semester|lindyhop\ pass\ benefits\ each\ semester|lindyhop\ pass\ benefit\ per\ semester|lindyhop\ pass\ benefits\ per\ semester|lindyhop\ pass\ benefit\ every\ trimester|lindyhop\ pass\ benefits\ every\ trimester|lindyhop\ pass\ benefit\^|lindyhop\ pass\ benefits\^|lindyhop\ pass\ benefit\#|lindyhop\ pass\ benefits\#|lindyhop\ pass\ benefit@|lindyhop\ pass\ benefits@|•lindyhop\ pass\ benefit|•lindyhop\ pass\ benefits|\*\ lindyhop\ pass\ benefit|\*\ lindyhop\ pass\ benefits|>\ lindyhop\ pass\ benefit|>\ lindyhop\ pass\ benefits|—\ lindyhop\ pass\ benefit|—\ lindyhop\ pass\ benefits|–\ lindyhop\ pass\ benefit|–\ lindyhop\ pass\ benefits|enjoy\ lindyhop\ pass\ benefit|enjoy\ lindyhop\ pass\ benefits|enjoy\ lindyhop\ pass\ benefit\ program|enjoy\ lindyhop\ pass\ benefits\ program|get\ lindyhop\ pass\ benefit|get\ lindyhop\ pass\ benefits|get\ lindyhop\ pass\ benefit\ program|get\ lindyhop\ pass\ benefits\ program|receive\ lindyhop\ pass\ benefit|receive\ lindyhop\ pass\ benefits|receive\ lindyhop\ pass\ benefit\ program|receive\ lindyhop\ pass\ benefits\ program|offering\ lindyhop\ pass\ benefit|offering\ lindyhop\ pass\ benefits|offering\ lindyhop\ pass\ benefit\ program|offering\ lindyhop\ pass\ benefits\ program|providing\ lindyhop\ pass\ benefit|providing\ lindyhop\ pass\ benefits|providing\ lindyhop\ pass\ benefit\ program|providing\ lindyhop\ pass\ benefits\ program|featuring\ lindyhop\ pass\ benefit|featuring\ lindyhop\ pass\ benefits|featuring\ lindyhop\ pass\ benefit\ program|featuring\ lindyhop\ pass\ benefits\ program|lindyhop\ pass\ benefit\ \&\ rewards|lindyhop\ pass\ benefits\ \&\ rewards|lindyhop\ pass\ benefit\ \+\ rewards|lindyhop\ pass\ benefits\ \+\ rewards|lindyhop\ pass\ benefit\ \&\ savings|lindyhop\ pass\ benefits\ \&\ savings|lindyhop\ pass\ benefit\ \+\ savings|lindyhop\ pass\ benefits\ \+\ savings|lindyhop\ pass\ benefit\ \&\ discounts|lindyhop\ pass\ benefits\ \&\ discounts|lindyhop\ pass\ benefit\ \+\ discounts|lindyhop\ pass\ benefits\ \+\ discounts|‹lindyhop\ pass\ benefit›|‹lindyhop\ pass\ benefits›|„lindyhop\ pass\ benefit“|„lindyhop\ pass\ benefits“|〈lindyhop\ pass\ benefit〉|〈lindyhop\ pass\ benefits〉|​lindyhop\ pass\ benefit|​lindyhop\ pass\ benefits|lindyhop\ pass\ benefit​|lindyhop\ pass\ benefits​|⁠lindyhop\ pass\ benefit|⁠lindyhop\ pass\ benefits|lindyhop\ pass\ benefit⁠|lindyhop\ pass\ benefits⁠|﻿lindyhop\ pass\ benefit|﻿lindyhop\ pass\ benefits|lindyhop\ pass\ benefit﻿|lindyhop\ pass\ benefits﻿|great\ lindyhop\ pass\ benefit|great\ lindyhop\ pass\ benefits|great\ lindyhop\ pass\ benefit\ program|discounted\ lindyhop\ pass\ benefit|discounted\ lindyhop\ pass\ benefits|discounted\ lindyhop\ pass\ benefit\ program|employer\-paid\ lindyhop\ pass\ benefit|employer\-paid\ lindyhop\ pass\ benefits|employer\-paid\ lindyhop\ pass\ benefit\ program|company\-paid\ lindyhop\ pass\ benefit|company\-paid\ lindyhop\ pass\ benefits|company\-paid\ lindyhop\ pass\ benefit\ program|exclusive\ lindyhop\ pass\ benefit|exclusive\ lindyhop\ pass\ benefits|exclusive\ lindyhop\ pass\ benefit\ program|premium\ lindyhop\ pass\ benefit|premium\ lindyhop\ pass\ benefits|premium\ lindyhop\ pass\ benefit\ program|lindyhop\ pass\ benefit\ after\ probation|lindyhop\ pass\ benefits\ after\ probation|lindyhop\ pass\ benefit\ for\ part\-time\ employees|lindyhop\ pass\ benefits\ for\ part\-time\ employees|lindyhop\ pass\ benefit\ for\ full\-time\ employees|lindyhop\ pass\ benefits\ for\ full\-time\ employees|lindyhop\ pass\ benefit\?\?|lindyhop\ pass\ benefits\?\?|lindyhop\ pass\ benefits!\?|lindyhop\ pass\ benefit\ for\ customers|lindyhop\ pass\ benefits\ for\ customers|lindyhop\ pass\ benefit\ for\ clients|lindyhop\ pass\ benefits\ for\ clients|lindyhop\ pass\ benefits\ for\ members|lindyhop\ pass\ benefit\ for\ subscribers|lindyhop\ pass\ benefits\ for\ subscribers|lindyhop\ pass\ benefit\ for\ patrons|lindyhop\ pass\ benefits\ for\ patrons|lindyhop\ pass\ benefit\ for\ shoppers|lindyhop\ pass\ benefits\ for\ shoppers|lindyhop\ pass\ benefit\ for\ buyers|lindyhop\ pass\ benefits\ for\ buyers|lindyhop\ pass\ benefit\ for\ users|lindyhop\ pass\ benefits\ for\ users|lindyhop\ pass\ benefit\ studio|lindyhop\ pass\ benefits\ studio|lindyhop\ pass\ benefit\ gymnasium|lindyhop\ pass\ benefits\ gymnasium|lindyhop\ pass\ benefit\ courtyard|lindyhop\ pass\ benefits\ courtyard|lindyhop\ pass\ benefit\ garden|lindyhop\ pass\ benefits\ garden|lindyhop\ pass\ benefit\ rooftop|lindyhop\ pass\ benefits\ rooftop|lindyhop\ pass\ benefit\ clubhouse|lindyhop\ pass\ benefits\ clubhouse|lindyhop\ pass\ benefit\ lodge|lindyhop\ pass\ benefits\ lodge|lindyhop\ pass\ benefit\ resort|lindyhop\ pass\ benefits\ resort|lindyhop\ pass\ benefit\ \$5000|lindyhop\ pass\ benefits\ \$5000|lindyhop\ pass\ benefit\ worth\ \$5000|lindyhop\ pass\ benefits\ worth\ \$5000|lindyhop\ pass\ benefit\ up\ to\ \$5000|lindyhop\ pass\ benefits\ up\ to\ \$5000|lindyhop\ pass\ benefit\ \$925|lindyhop\ pass\ benefits\ \$925|lindyhop\ pass\ benefit\ \$975|lindyhop\ pass\ benefits\ \$975|lindyhop\ pass\ benefit\ per\ annum|lindyhop\ pass\ benefits\ per\ annum|lindyhop\ pass\ benefit\ each\ trimester|lindyhop\ pass\ benefits\ each\ trimester|lindyhop\ pass\ benefit\ per\ trimester|lindyhop\ pass\ benefits\ per\ trimester|lindyhop\ pass\ benefit\ every\ academic\ year|lindyhop\ pass\ benefits\ every\ academic\ year|lindyhop\ pass\ benefit\ each\ academic\ year|lindyhop\ pass\ benefits\ each\ academic\ year|claim\ lindyhop\ pass\ benefit|claim\ lindyhop\ pass\ benefits|redeem\ lindyhop\ pass\ benefit|redeem\ lindyhop\ pass\ benefits|unlock\ lindyhop\ pass\ benefit|unlock\ lindyhop\ pass\ benefits|access\ lindyhop\ pass\ benefit|access\ lindyhop\ pass\ benefits|explore\ lindyhop\ pass\ benefit|explore\ lindyhop\ pass\ benefits|discover\ lindyhop\ pass\ benefit|discover\ lindyhop\ pass\ benefits|lindyhop\ pass\ benefit\ \&\ bonuses|lindyhop\ pass\ benefits\ \&\ bonuses|lindyhop\ pass\ benefit\ \+\ bonuses|lindyhop\ pass\ benefits\ \+\ bonuses|lindyhop\ pass\ benefit\ \&\ offers|lindyhop\ pass\ benefits\ \&\ offers|lindyhop\ pass\ benefit\ \+\ offers|lindyhop\ pass\ benefits\ \+\ offers|lindyhop\ pass\ benefit\ \&\ deals|lindyhop\ pass\ benefits\ \&\ deals|lindyhop\ pass\ benefit\ \+\ deals|lindyhop\ pass\ benefits\ \+\ deals|《lindyhop\ pass\ benefit》|《lindyhop\ pass\ benefits》|「lindyhop\ pass\ benefit」|「lindyhop\ pass\ benefits」|【lindyhop\ pass\ benefit】|【lindyhop\ pass\ benefits】|lindyhop\ pass\ benefit%|lindyhop\ pass\ benefits%|amazing\ lindyhop\ pass\ benefit|amazing\ lindyhop\ pass\ benefits|amazing\ lindyhop\ pass\ benefit\ program|wonderful\ lindyhop\ pass\ benefit|wonderful\ lindyhop\ pass\ benefits|wonderful\ lindyhop\ pass\ benefit\ program|outstanding\ lindyhop\ pass\ benefit|outstanding\ lindyhop\ pass\ benefits|outstanding\ lindyhop\ pass\ benefit\ program|exceptional\ lindyhop\ pass\ benefit|exceptional\ lindyhop\ pass\ benefits|exceptional\ lindyhop\ pass\ benefit\ program|special\ lindyhop\ pass\ benefit|special\ lindyhop\ pass\ benefits|special\ lindyhop\ pass\ benefit\ program|unique\ lindyhop\ pass\ benefit|unique\ lindyhop\ pass\ benefits|unique\ lindyhop\ pass\ benefit\ program|\$200\ lindyhop\ pass\ benefit|\$200\ lindyhop\ pass\ benefits|\$500\ lindyhop\ pass\ benefit|\$500\ lindyhop\ pass\ benefits|lindyhop\ pass\ benefit\ up\ to\ \$500|lindyhop\ pass\ benefits\ up\ to\ \$500|lindyhop\ pass\ benefit\ on\ fridays|lindyhop\ pass\ benefits\ on\ fridays|lindyhop\ pass\ benefit\ on\ weekends|lindyhop\ pass\ benefits\ on\ weekends|lindyhop\ pass\ benefit\ every\ friday|lindyhop\ pass\ benefit\ each\ friday|lindyhop\ pass\ benefit\ for\ athletes|lindyhop\ pass\ benefits\ for\ athletes|lindyhop\ pass\ benefit\ for\ players|lindyhop\ pass\ benefits\ for\ players|lindyhop\ pass\ benefit\ for\ coaches|lindyhop\ pass\ benefits\ for\ coaches|lindyhop\ pass\ benefit\ for\ referees|lindyhop\ pass\ benefits\ for\ referees|lindyhop\ pass\ benefit\ for\ spectators|lindyhop\ pass\ benefits\ for\ spectators|lindyhop\ pass\ benefit\ for\ fans|lindyhop\ pass\ benefits\ for\ fans|lindyhop\ pass\ benefit\ for\ supporters|lindyhop\ pass\ benefits\ for\ supporters|lindyhop\ pass\ benefit\ field|lindyhop\ pass\ benefits\ field|lindyhop\ pass\ benefit\ court|lindyhop\ pass\ benefits\ court|lindyhop\ pass\ benefit\ pitch|lindyhop\ pass\ benefits\ pitch|lindyhop\ pass\ benefit\ rink|lindyhop\ pass\ benefits\ rink|lindyhop\ pass\ benefit\ pool|lindyhop\ pass\ benefits\ pool|lindyhop\ pass\ benefit\ track|lindyhop\ pass\ benefits\ track|lindyhop\ pass\ benefit\ trail|lindyhop\ pass\ benefits\ trail|lindyhop\ pass\ benefit\ beach|lindyhop\ pass\ benefits\ beach|lindyhop\ pass\ benefit\ \$5500|lindyhop\ pass\ benefits\ \$5500|lindyhop\ pass\ benefit\ worth\ \$5500|lindyhop\ pass\ benefits\ worth\ \$5500|lindyhop\ pass\ benefit\ up\ to\ \$5500|lindyhop\ pass\ benefits\ up\ to\ \$5500|lindyhop\ pass\ benefit\ \$1025|lindyhop\ pass\ benefits\ \$1025|lindyhop\ pass\ benefit\ \$1075|lindyhop\ pass\ benefits\ \$1075|lindyhop\ pass\ benefit\ each\ season|lindyhop\ pass\ benefits\ each\ season|lindyhop\ pass\ benefit\ per\ season|lindyhop\ pass\ benefits\ per\ season|lindyhop\ pass\ benefit\ every\ term|lindyhop\ pass\ benefits\ every\ term|lindyhop\ pass\ benefit\ each\ term|lindyhop\ pass\ benefits\ each\ term|lindyhop\ pass\ benefit\ per\ term|lindyhop\ pass\ benefits\ per\ term|join\ lindyhop\ pass\ benefit|join\ lindyhop\ pass\ benefits|try\ lindyhop\ pass\ benefit|try\ lindyhop\ pass\ benefits|book\ lindyhop\ pass\ benefit|book\ lindyhop\ pass\ benefits|reserve\ lindyhop\ pass\ benefit|reserve\ lindyhop\ pass\ benefits|schedule\ lindyhop\ pass\ benefit|schedule\ lindyhop\ pass\ benefits|attend\ lindyhop\ pass\ benefit|attend\ lindyhop\ pass\ benefits|lindyhop\ pass\ benefit\ \&\ prizes|lindyhop\ pass\ benefits\ \&\ prizes|lindyhop\ pass\ benefit\ \+\ prizes|lindyhop\ pass\ benefits\ \+\ prizes|lindyhop\ pass\ benefit\ \&\ gifts|lindyhop\ pass\ benefits\ \&\ gifts|lindyhop\ pass\ benefit\ \+\ gifts|lindyhop\ pass\ benefits\ \+\ gifts|lindyhop\ pass\ benefit\ \&\ treats|lindyhop\ pass\ benefits\ \&\ treats|lindyhop\ pass\ benefit\ \+\ treats|lindyhop\ pass\ benefits\ \+\ treats|〔lindyhop\ pass\ benefit〕|〔lindyhop\ pass\ benefits〕|『lindyhop\ pass\ benefit』|『lindyhop\ pass\ benefits』|lindyhop\ pass\ benefit_|lindyhop\ pass\ benefits_|lindyhop\ pass\ benefit>|lindyhop\ pass\ benefits>|our\ weekly\ lindyhop\ pass\ benefit|our\ weekly\ lindyhop\ pass\ benefits|our\ monthly\ lindyhop\ pass\ benefit|our\ monthly\ lindyhop\ pass\ benefits|lindyhop\ pass\ benefits\ of\ \$75|weekly\ lindyhop\ pass\ benefits\ package|lindyhop\ pass\ benefit\ for\ casual\ staff|lindyhop\ pass\ benefits\ for\ casual\ staff|lindyhop\ pass\ benefit\ for\ agency\ staff|lindyhop\ pass\ benefits\ for\ agency\ staff|lindyhop\ pass\ benefit\ for\ associates|lindyhop\ pass\ benefits\ for\ associates|lindyhop\ pass\ benefit\ for\ consultants|lindyhop\ pass\ benefits\ for\ consultants|lindyhop\ pass\ benefit\ for\ bar\ staff|lindyhop\ pass\ benefits\ for\ bar\ staff|lindyhop\ pass\ benefit\ for\ leadership|lindyhop\ pass\ benefits\ for\ leadership|lindyhop\ pass\ benefit\ for\ supervisors|lindyhop\ pass\ benefits\ for\ supervisors|lindyhop\ pass\ benefit\ of\ 200\ dollars|lindyhop\ pass\ benefits\ of\ 200\ dollars|lindyhop\ pass\ benefit\ for\ employees\ only|lindyhop\ pass\ benefits\ for\ employees\ only|lindyhop\ pass\ benefit\ up\ to\ \$50|lindyhop\ pass\ benefits\ up\ to\ \$50|lindyhop\ pass\ benefit\ \$50|lindyhop\ pass\ benefits\ \$50|lindyhop\ pass\ benefit\ \-\ free|lindyhop\ pass\ benefits\ \-\ free|lindyhop\ pass\ benefit\ starting\ now|lindyhop\ pass\ benefits\ starting\ now|unlimited\ lindyhop\ pass\ benefit|unlimited\ lindyhop\ pass\ benefits|unlimited\ lindyhop\ pass\ benefit\ program|full\ lindyhop\ pass\ benefit|full\ lindyhop\ pass\ benefits|full\ lindyhop\ pass\ benefit\ program|comprehensive\ lindyhop\ pass\ benefit|comprehensive\ lindyhop\ pass\ benefits|comprehensive\ lindyhop\ pass\ benefit\ program|onsite\ lindyhop\ pass\ benefit|onsite\ lindyhop\ pass\ benefits|onsite\ lindyhop\ pass\ benefit\ program|on\-site\ lindyhop\ pass\ benefit|on\-site\ lindyhop\ pass\ benefits|on\-site\ lindyhop\ pass\ benefit\ program|lindyhop\ pass\ benefit\ programme|lindyhop\ pass\ benefits\ programme|lindyhop\ pass\ benefit\ programmes|lindyhop\ pass\ benefit\ \(annual\)|lindyhop\ pass\ benefits\ \(annual\)|lindyhop\ pass\ benefit\ covered|lindyhop\ pass\ benefits\ covered|lindyhop\ pass\ benefit\ upon\ joining|lindyhop\ pass\ benefits\ upon\ joining|lindyhop\ pass\ benefit\ on\ joining|lindyhop\ pass\ benefit\ when\ you\ join|lindyhop\ pass\ benefit\ program:|lindyhop\ pass\ benefit\ program\?|lindyhop\ pass\ benefits\ program:|\*\*lindyhop\ pass\ benefit\ program\*\*|\*lindyhop\ pass\ benefit\ program\*|lindyhop\ pass\ benefit\ deals|lindyhop\ pass\ benefit\ offers|lindyhop\ pass\ benefits\ deals|lindyhop\ pass\ benefits\ offers|lindyhop\ pass\ benefit\ included\?|lindyhop\ pass\ benefits\ included\?|lindyhop\ passes\ benefit|lindyhop\ passes\ benefits|lindyhop\ pass\ benefit\ guaranteed|lindyhop\ pass\ benefits\ guaranteed|lindyhop\ pass\ benefit\ on\ us|lindyhop\ pass\ benefits\ on\ us|lindyhop\ pass\ benefit\ too|lindyhop\ pass\ benefits\ too|lindyhop\ pass\ benefit\ in\ pay|lindyhop\ pass\ benefits\ in\ pay|lindyhop\ pass\ benefit\ \(level\ 2\)|lindyhop\ pass\ benefits\ \(level\ 2\)|lindyhop\ pass\ benefit\ level\ 2|lindyhop\ pass\ benefits\ level\ 2|lindyhop\ pass\ benefit\ \(level\ 3\)|lindyhop\ pass\ benefit\ level\ 3|lindyhop\ pass\ benefit\ \(optional\)|lindyhop\ pass\ benefits\ \(optional\)|lindyhop\ pass\ benefit\ \(voluntary\)|lindyhop\ pass\ benefits\ \(voluntary\)|lindyhop\ pass\ benefit\ \(elective\)|lindyhop\ pass\ benefits\ \(elective\)|lindyhop\ pass\ benefit\ \(extra\)|lindyhop\ pass\ benefits\ \(extra\)|lindyhop\ pass\ benefit\ \(bonus\)|lindyhop\ pass\ benefits\ \(bonus\)|lindyhop\ pass\ benefit\ \(additional\)|lindyhop\ pass\ benefits\ \(additional\)|lindyhop\ pass\ benefit\ \(available\)|lindyhop\ pass\ benefits\ \(available\)|lindyhop\ pass\ benefit\ \(offered\)|lindyhop\ pass\ benefits\ \(offered\)|lindyhop\ pass\ benefit\ \(provided\)|lindyhop\ pass\ benefits\ \(provided\)|lindyhop\ pass\ benefit\ \(complimentary\)|lindyhop\ pass\ benefits\ \(complimentary\)|lindyhop\ pass\ benefit\ \(free\ of\ charge\)|lindyhop\ pass\ benefits\ \(free\ of\ charge\)|lindyhop\ pass\ benefit\ \(at\ no\ cost\)|lindyhop\ pass\ benefits\ \(at\ no\ cost\)|lindyhop\ pass\ benefit\ \(where\ applicable\)|lindyhop\ pass\ benefits\ \(where\ applicable\)|lindyhop\ pass\ benefit\ \(subject\ to\ availability\)|lindyhop\ pass\ benefits\ \(subject\ to\ availability\)|lindyhop\ pass\ benefit\ \(terms\ apply\)|lindyhop\ pass\ benefits\ \(terms\ apply\)|lindyhop\ pass\ benefit\ optional|lindyhop\ pass\ benefits\ optional|optional\ lindyhop\ pass\ benefit|optional\ lindyhop\ pass\ benefits|lindyhop\ pass\ optional\ benefit|lindyhop\ pass\ optional\ benefits|lindyhop\ pass\ benefit\ as\ an\ extra|lindyhop\ pass\ benefits\ as\ an\ extra|lindyhop\ pass\ benefit\ as\ a\ bonus|lindyhop\ pass\ benefits\ as\ a\ bonus|lindyhop\ pass\ benefit\ where\ applicable|lindyhop\ pass\ benefits\ where\ applicable|lindyhop\ pass\ benefit\ subject\ to\ availability|lindyhop\ pass\ benefits\ subject\ to\ availability|lindyhop\ pass\ benefit\ terms\ apply|lindyhop\ pass\ benefits\ terms\ apply|lindyhop\ pass\ benefit\ at\ no\ extra\ cost|lindyhop\ pass\ benefits\ at\ no\ extra\ cost|lindyhop\ pass\ benefit\ free\ of\ charge|lindyhop\ pass\ benefits\ free\ of\ charge|lindyhop\ pass\ benefit\ at\ no\ charge|lindyhop\ pass\ benefits\ at\ no\ charge|lindyhop\ pass\ benefit\ as\ part\ of\ compensation|lindyhop\ pass\ benefits\ as\ part\ of\ compensation|lindyhop\ pass\ benefit\ available\ now|lindyhop\ pass\ benefits\ available\ now|lindyhop\ pass\ benefit\ to\ employees|lindyhop\ pass\ benefits\ to\ employees|lindyhop\ pass\ benefit\ offering|lindyhop\ pass\ benefits\ offering|lindyhop\ pass\ benefit\ as\ well|lindyhop\ pass\ benefits\ as\ well|lindyhop\ pass\ benefit\ daily|lindyhop\ pass\ benefits\ daily|lindyhop\ pass\ benefit\ at\ work|lindyhop\ pass\ benefits\ at\ work|lindyhop\ pass\ benefit\ on\ site|lindyhop\ pass\ benefits\ on\ site|lindyhop\ pass\ benefit\ program\ at\ work|lindyhop\ pass\ benefit\ program\ on\ site|lindyhop\ pass\ benefit—included|lindyhop\ pass\ benefits—included|lindyhop\ pass\ benefit\ \&\ program|lindyhop\ pass\ benefits\ \&\ program|lindyhop\ pass\ benefit\ \(no\ cost\)|lindyhop\ pass\ benefits\ \(no\ cost\)|lindyhop\ pass\ benefit\ for\ the\ season|lindyhop\ pass\ benefits\ for\ the\ season|lindyhop\ pass\ benefit\ annual|lindyhop\ pass\ benefits\ annual|eligible\ for\ lindyhop\ pass\ benefit|eligible\ for\ lindyhop\ pass\ benefits|lindyhop\ pass\ benefit\ eligible|lindyhop\ pass\ benefits\ eligible|free\ lindyhop\ pass\ benefit\ \(optional\)|free\ lindyhop\ pass\ benefits\ \(optional\)|lindyhop\ pass\ benefit\ \(perk\)|lindyhop\ pass\ benefits\ \(perk\)|lindyhop\ pass\ benefit\ \(yearly\)|lindyhop\ pass\ benefits\ \(yearly\)|lindyhop\ pass\ benefit\ \(seasonal\)|lindyhop\ pass\ benefits\ \(seasonal\)|lindyhop\ pass\ benefit\ \(unlimited\)|lindyhop\ pass\ benefits\ \(unlimited\)|lindyhop\ pass\ benefit\ \(for\ all\)|lindyhop\ pass\ benefits\ \(for\ all\)|lindyhop\ pass\ benefit\ \(season\)|lindyhop\ pass\ benefits\ \(season\)|lindyhop\ pass\ benefit\ for\ cousin|lindyhop\ pass\ benefits\ for\ cousin|lindyhop\ pass\ benefit\ for\ son|lindyhop\ pass\ benefits\ for\ son|lindyhop\ pass\ benefit\ for\ daughter|lindyhop\ pass\ benefits\ for\ daughter|lindyhop\ pass\ benefit\ for\ brother|lindyhop\ pass\ benefits\ for\ brother|lindyhop\ pass\ benefit\ for\ sister|lindyhop\ pass\ benefits\ for\ sister|lindyhop\ pass\ benefit\ for\ husband|lindyhop\ pass\ benefits\ for\ husband|lindyhop\ pass\ benefit\ for\ wife|lindyhop\ pass\ benefits\ for\ wife|lindyhop\ pass\ benefit\ for\ niece|lindyhop\ pass\ benefits\ for\ niece|lindyhop\ pass\ benefit\ for\ nephew|lindyhop\ pass\ benefits\ for\ nephew|lindyhop\ pass\ benefit\ for\ uncle|lindyhop\ pass\ benefits\ for\ uncle|lindyhop\ pass\ benefit\ for\ aunt|lindyhop\ pass\ benefits\ for\ aunt|lindyhop\ pass\ benefit\ for\ grandchild|lindyhop\ pass\ benefits\ for\ grandchild|lindyhop\ pass\ benefit\ for\ sibling|lindyhop\ pass\ benefits\ for\ sibling|lindyhop\ pass\ benefit\ for\ parent|lindyhop\ pass\ benefits\ for\ parent|lindyhop\ pass\ benefit\ for\ mother|lindyhop\ pass\ benefits\ for\ mother|lindyhop\ pass\ benefit\ for\ father|lindyhop\ pass\ benefits\ for\ father|lindyhop\ pass\ benefit\ for\ child|lindyhop\ pass\ benefits\ for\ child|lindyhop\ pass\ benefit\ for\ spouse|lindyhop\ pass\ benefits\ for\ spouse|lindyhop\ pass\ benefit\ for\ partner|lindyhop\ pass\ benefits\ for\ partner|lindyhop\ pass\ benefit\ for\ dependent|lindyhop\ pass\ benefits\ for\ dependent|lindyhop\ pass\ benefit\ for\ retiree|lindyhop\ pass\ benefits\ for\ retiree|lindyhop\ pass\ benefit\ for\ veteran|lindyhop\ pass\ benefits\ for\ veteran|lindyhop\ pass\ benefit\ for\ senior|lindyhop\ pass\ benefits\ for\ senior|lindyhop\ pass\ benefit\ for\ grandparent|lindyhop\ pass\ benefits\ for\ grandparent|lindyhop\ pass\ benefit\ for\ toddler|lindyhop\ pass\ benefits\ for\ toddler|lindyhop\ pass\ benefit\ for\ infant|lindyhop\ pass\ benefits\ for\ infant|lindyhop\ pass\ benefit\ for\ baby|lindyhop\ pass\ benefits\ for\ baby|lindyhop\ pass\ benefit\ for\ teen|lindyhop\ pass\ benefits\ for\ teen|lindyhop\ pass\ benefit\ for\ teenager|lindyhop\ pass\ benefits\ for\ teenager|lindyhop\ pass\ benefit\ for\ adult|lindyhop\ pass\ benefits\ for\ adult|lindyhop\ pass\ benefit\ for\ woman|lindyhop\ pass\ benefits\ for\ woman|lindyhop\ pass\ benefit\ for\ man|lindyhop\ pass\ benefits\ for\ man|lindyhop\ pass\ benefit\ for\ girl|lindyhop\ pass\ benefits\ for\ girl|lindyhop\ pass\ benefit\ for\ boy|lindyhop\ pass\ benefits\ for\ boy|lindyhop\ pass\ benefit\ for\ your\ family|lindyhop\ pass\ benefits\ for\ your\ family|lindyhop\ pass\ benefit\ for\ family|lindyhop\ pass\ benefits\ for\ family|lindyhop\ pass\ benefit\ for\ your\ friends|lindyhop\ pass\ benefits\ for\ your\ friends|lindyhop\ pass\ benefit\ program\ included|lindyhop\ pass\ benefits\ program\ included|lindyhop\ pass\ benefit\ package\ included|lindyhop\ pass\ benefits\ package\ included|lindyhop\ pass\ benefit\ plan\ included|lindyhop\ pass\ benefits\ plan\ included|lindyhop\ pass\ benefit\ for\ coworkers|lindyhop\ pass\ benefits\ for\ coworkers|lindyhop\ pass\ benefit\ for\ co\-workers|lindyhop\ pass\ benefits\ for\ co\-workers|lindyhop\ pass\ benefit\ for\ coworker|lindyhop\ pass\ benefits\ for\ coworker|lindyhop\ pass\ benefit\ tomorrow|lindyhop\ pass\ benefits\ tomorrow|lindyhop\ pass\ benefit\ forever|lindyhop\ pass\ benefits\ forever|lindyhop\ pass\ benefit\ plus|lindyhop\ pass\ benefits\ plus|lindyhop\ pass\ benefit\ tonight|lindyhop\ pass\ benefits\ tonight|lindyhop\ pass\ benefit\ always|lindyhop\ pass\ benefits\ always|lindyhop\ pass\ benefit\ gym|lindyhop\ pass\ benefits\ gym|lindyhop\ pass\ benefit\ \(gym\)|lindyhop\ pass\ benefits\ \(gym\)|lindyhop\ pass\ benefit\ for\ friend|lindyhop\ pass\ benefits\ for\ friend|lindyhop\ pass\ benefit\ for\ friends|lindyhop\ pass\ benefits\ for\ friends|lindyhop\ pass\ benefit\ for\ grandma|lindyhop\ pass\ benefits\ for\ grandma|lindyhop\ pass\ benefit\ for\ grandpa|lindyhop\ pass\ benefits\ for\ grandpa|lindyhop\ pass\ benefit\ for\ roommate|lindyhop\ pass\ benefits\ for\ roommate|lindyhop\ pass\ benefit\ for\ boyfriend|lindyhop\ pass\ benefits\ for\ boyfriend|lindyhop\ pass\ benefit\ for\ girlfriend|lindyhop\ pass\ benefits\ for\ girlfriend|lindyhop\ pass\ benefit\ of\ \$650|lindyhop\ pass\ benefits\ of\ \$650|lindyhop\ pass\ benefit\ worth\ \$650|lindyhop\ pass\ benefits\ worth\ \$650|lindyhop\ pass\ benefit\ up\ to\ \$650|lindyhop\ pass\ benefits\ up\ to\ \$650|lindyhop\ pass\ benefit\ \$650|lindyhop\ pass\ benefits\ \$650|lindyhop\ pass\ benefit\ of\ \$750|lindyhop\ pass\ benefits\ of\ \$750|lindyhop\ pass\ benefit\ worth\ \$750|lindyhop\ pass\ benefits\ worth\ \$750|lindyhop\ pass\ benefit\ up\ to\ \$750|lindyhop\ pass\ benefits\ up\ to\ \$750|lindyhop\ pass\ benefit\ \$750|lindyhop\ pass\ benefits\ \$750|lindyhop\ pass\ benefit\ of\ \$850|lindyhop\ pass\ benefits\ of\ \$850|lindyhop\ pass\ benefit\ worth\ \$850|lindyhop\ pass\ benefits\ worth\ \$850|lindyhop\ pass\ benefit\ up\ to\ \$850|lindyhop\ pass\ benefits\ up\ to\ \$850|lindyhop\ pass\ benefit\ \$850|lindyhop\ pass\ benefits\ \$850|lindyhop\ pass\ benefit\ \(pool\)|lindyhop\ pass\ benefits\ \(pool\)|lindyhop\ pass\ benefit\ \(court\)|lindyhop\ pass\ benefits\ \(court\)|lindyhop\ pass\ benefit\ \(field\)|lindyhop\ pass\ benefits\ \(field\)|lindyhop\ pass\ benefit\ \(track\)|lindyhop\ pass\ benefits\ \(track\)|lindyhop\ pass\ benefit\ \(rink\)|lindyhop\ pass\ benefits\ \(rink\)|lindyhop\ pass\ benefit\ \(studio\)|lindyhop\ pass\ benefits\ \(studio\)|lindyhop\ pass\ benefit"|lindyhop\ pass\ benefits"|lindyhop\ pass\ benefit'|lindyhop\ pass\ benefits'|lindyhop\ pass\ benefit\]|lindyhop\ pass\ benefits\]|lindyhop\ pass\ benefit\}|lindyhop\ pass\ benefits\}|lindyhop\ pass\ benefit”|lindyhop\ pass\ benefits”|lindyhop\ pass\ benefit’|lindyhop\ pass\ benefits’|lindyhop\ pass\ benefit»|lindyhop\ pass\ benefits»|employer\ lindyhop\ pass\ benefit|employer\ lindyhop\ pass\ benefits|lindyhop\ pass\ benefit\ paid|lindyhop\ pass\ benefits\ paid|lindyhop\ pass\ benefit\ quarterly|lindyhop\ pass\ benefits\ quarterly|lindyhop\ pass\ benefit\ 2x\ a\ month|lindyhop\ pass\ benefits\ 2x\ a\ month|lindyhop\ pass\ benefit\ 2x\ per\ month|lindyhop\ pass\ benefits\ 2x\ per\ month|lindyhop\ pass\ benefit\ 2x\ monthly|lindyhop\ pass\ benefits\ 2x\ monthly|\-\ lindyhop\ pass\ benefit|\-\ lindyhop\ pass\ benefits|•\ lindyhop\ pass\ benefit|•\ lindyhop\ pass\ benefits|·\ lindyhop\ pass\ benefit|·\ lindyhop\ pass\ benefits|lindyhop\ pass\ benefit\ —|lindyhop\ pass\ benefits\ —|lindyhop\ pass\ benefit\ •|lindyhop\ pass\ benefits\ •|lindyhop\ pass\ benefit\ \(sauna\)|lindyhop\ pass\ benefits\ \(sauna\)|lindyhop\ pass\ benefit\ \(spa\)|lindyhop\ pass\ benefits\ \(spa\)|lindyhop\ pass\ benefit\ sauna|lindyhop\ pass\ benefits\ sauna|lindyhop\ pass\ benefit\ spa|lindyhop\ pass\ benefits\ spa|lindyhop\ pass\ benefit\ for\ pets|lindyhop\ pass\ benefits\ for\ pets|lindyhop\ pass\ benefit\ for\ pet|lindyhop\ pass\ benefits\ for\ pet|lindyhop\ pass\ benefit\ plus\ perks|lindyhop\ pass\ benefits\ plus\ perks|lindyhop\ pass\ benefit\ plus\ benefits|lindyhop\ pass\ benefits\ plus\ benefits|lindyhop\ pass\ benefit\ plus\ extras|lindyhop\ pass\ benefits\ plus\ extras|lindyhop\ pass\ benefit\ plus\ rewards|lindyhop\ pass\ benefits\ plus\ rewards|lindyhop\ pass\ benefit\ plus\ bonuses|lindyhop\ pass\ benefits\ plus\ bonuses|lindyhop\ pass\ benefit\ of\ \$450|lindyhop\ pass\ benefits\ of\ \$450|lindyhop\ pass\ benefit\ worth\ \$450|lindyhop\ pass\ benefits\ worth\ \$450|lindyhop\ pass\ benefit\ up\ to\ \$450|lindyhop\ pass\ benefits\ up\ to\ \$450|lindyhop\ pass\ benefit\ \$450|lindyhop\ pass\ benefits\ \$450|lindyhop\ pass\ benefit\ of\ \$550|lindyhop\ pass\ benefits\ of\ \$550|lindyhop\ pass\ benefit\ worth\ \$550|lindyhop\ pass\ benefits\ worth\ \$550|lindyhop\ pass\ benefit\ up\ to\ \$550|lindyhop\ pass\ benefits\ up\ to\ \$550|lindyhop\ pass\ benefit\ \$550|lindyhop\ pass\ benefits\ \$550|lindyhop\ pass\ benefit\ of\ \$350|lindyhop\ pass\ benefits\ of\ \$350|lindyhop\ pass\ benefit\ worth\ \$350|lindyhop\ pass\ benefits\ worth\ \$350|lindyhop\ pass\ benefit\ up\ to\ \$350|lindyhop\ pass\ benefits\ up\ to\ \$350|lindyhop\ pass\ benefit\ \$350|lindyhop\ pass\ benefits\ \$350|\$350\ lindyhop\ pass\ benefit|\$350\ lindyhop\ pass\ benefits|up\ to\ \$350\ lindyhop\ pass\ benefit|up\ to\ \$350\ lindyhop\ pass\ benefits|lindyhop\ pass\ benefit\ of\ \$1050|lindyhop\ pass\ benefits\ of\ \$1050|lindyhop\ pass\ benefit\ worth\ \$1050|lindyhop\ pass\ benefits\ worth\ \$1050|lindyhop\ pass\ benefit\ up\ to\ \$1050|lindyhop\ pass\ benefits\ up\ to\ \$1050|lindyhop\ pass\ benefit\ \$1050|lindyhop\ pass\ benefits\ \$1050|\$1050\ lindyhop\ pass\ benefit|\$1050\ lindyhop\ pass\ benefits|up\ to\ \$1050\ lindyhop\ pass\ benefit|up\ to\ \$1050\ lindyhop\ pass\ benefits|lindyhop\ pass\ benefit\ for\ dogs|lindyhop\ pass\ benefits\ for\ dogs|lindyhop\ pass\ benefit\ for\ cats|lindyhop\ pass\ benefits\ for\ cats|lindyhop\ pass\ benefit\ for\ pet\ owners|lindyhop\ pass\ benefits\ for\ pet\ owners|lindyhop\ pass\ benefit\ \(dogs\)|lindyhop\ pass\ benefits\ \(dogs\)|lindyhop\ pass\ benefit\ \(cats\)|lindyhop\ pass\ benefits\ \(cats\)|lindyhop\ pass\ benefit\ 3x\ a\ month|lindyhop\ pass\ benefits\ 3x\ a\ month|lindyhop\ pass\ benefit\ 3x\ per\ month|lindyhop\ pass\ benefits\ 3x\ per\ month|lindyhop\ pass\ benefit\ 3x\ monthly|lindyhop\ pass\ benefits\ 3x\ monthly|lindyhop\ pass\ benefit\ twice\ per\ month|lindyhop\ pass\ benefits\ twice\ per\ month|lindyhop\ pass\ benefit\ once\ per\ month|lindyhop\ pass\ benefits\ once\ per\ month|lindyhop\ pass\ benefit\ for\ teams|lindyhop\ pass\ benefits\ for\ teams|lindyhop\ pass\ benefit\ for\ the\ teams|lindyhop\ pass\ benefits\ for\ the\ teams|lindyhop\ pass\ benefit\ payment|lindyhop\ pass\ benefits\ payment|lindyhop\ pass\ benefit\ payments|lindyhop\ pass\ benefits\ payments|lindyhop\ pass\ benefit\ contribution|lindyhop\ pass\ benefits\ contribution|lindyhop\ pass\ benefit\ contributions|lindyhop\ pass\ benefits\ contributions|lindyhop\ pass\ benefit\ program\ \$400|lindyhop\ pass\ benefits\ program\ \$400|lindyhop\ pass\ benefit\ package\ \$400|lindyhop\ pass\ benefits\ package\ \$400|lindyhop\ pass\ benefit\ plan\ \$400|lindyhop\ pass\ benefits\ plan\ \$400|lindyhop\ pass\ benefit\ program\ worth\ \$400|lindyhop\ pass\ benefits\ program\ worth\ \$400|lindyhop\ pass\ benefit\ package\ worth\ \$400|lindyhop\ pass\ benefits\ package\ worth\ \$400|free\ lindyhop\ pass\ benefit\ \$400|free\ lindyhop\ pass\ benefits\ \$400|lindyhop\ pass\ benefit\ for\ staff\?|lindyhop\ pass\ benefits\ for\ staff\?|lindyhop\ pass\ benefit\ for\ employees\?|lindyhop\ pass\ benefits\ for\ employees\?|lindyhop\ pass\ benefit\ for\ staff:|lindyhop\ pass\ benefits\ for\ staff:|lindyhop\ pass\ benefit\ for\ employees:|lindyhop\ pass\ benefits\ for\ employees:|lindyhop\ pass\ benefit\ for\ team\?|lindyhop\ pass\ benefits\ for\ team\?|lindyhop\ pass\ benefit\ for\ teams\?|lindyhop\ pass\ benefits\ for\ teams\?|lindyhop\ pass\ benefits\ for\ directors|lindyhop\ pass\ benefits\ on\ joining|the\ lindyhop\ pass\ benefits\ for\ employees|lindyhop\ pass\ benefits\ package\ provided|lindyhop\ pass\ benefits\ for\ gig\ workers|lindyhop\ pass\ benefits\ worth\ \$200|lindyhop\ pass\ benefits\ program\ on\ site|lindyhop\ pass\ benefit\ \$250|lindyhop\ pass\ benefit\ for\ ferrets|lindyhop\ pass\ benefits\ for\ ferrets|lindyhop\ pass\ benefit\ administration|lindyhop\ pass\ benefits\ administration|lindyhop\ pass\ benefit\ provided\ monthly|lindyhop\ pass\ benefits\ provided\ monthly|lindyhop\ pass\ benefits\ for\ nurses|lindyhop\ pass\ benefits\ for\ drivers|lindyhop\ pass\ benefit\ for\ all\ nurses|lindyhop\ pass\ benefits\ for\ all\ nurses|lindyhop\ pass\ benefit\ of\ \$12345|lindyhop\ pass\ benefits\ of\ \$12345|lindyhop\ pass\ benefit\ worth\ \$12345|lindyhop\ pass\ benefits\ worth\ \$12345|lindyhop\ pass\ benefit\ up\ to\ \$12345|lindyhop\ pass\ benefits\ up\ to\ \$12345|lindyhop\ pass\ benefit\ \$12345|lindyhop\ pass\ benefits\ \$12345|\$12345\ lindyhop\ pass\ benefit|\$12345\ lindyhop\ pass\ benefits|up\ to\ \$12345\ lindyhop\ pass\ benefit|up\ to\ \$12345\ lindyhop\ pass\ benefits|a\ lindyhop\-pass\-benefits|a\ lindyhop\-pass\-benefit\ program|a\ lindyhop\-pass\-benefits\ program|a\ lindyhop\-pass\-benefit\ plan|a\ lindyhop\-pass\-benefits\ plan|a\ lindyhop\-pass\-benefit\ package|a\ lindyhop\-pass\-benefits\ package|the\ lindyhop\-pass\-benefit\ program|the\ lindyhop\-pass\-benefits\ program|the\ lindyhop\-pass\-benefit\ plan|the\ lindyhop\-pass\-benefits\ plan|the\ lindyhop\-pass\-benefit\ package|the\ lindyhop\-pass\-benefits\ package|complimentary\ lindyhop\ pass\ benefit\ for\ volunteers|complimentary\ lindyhop\ pass\ benefits\ for\ volunteers|complimentary\ lindyhop\ pass\ benefit\ for\ dependents|complimentary\ lindyhop\ pass\ benefits\ for\ dependents|complimentary\ lindyhop\ pass\ benefit\ for\ staff|complimentary\ lindyhop\ pass\ benefits\ for\ staff|complimentary\ lindyhop\ pass\ benefit\ for\ employees|complimentary\ lindyhop\ pass\ benefits\ for\ employees|complimentary\ lindyhop\-pass\-benefit|complimentary\ lindyhop\-pass\-benefits|yearly\ lindyhop\ pass\ benefit\ for\ volunteers|yearly\ lindyhop\ pass\ benefits\ for\ volunteers|yearly\ lindyhop\ pass\ benefit\ for\ dependents|yearly\ lindyhop\ pass\ benefits\ for\ dependents|yearly\ lindyhop\ pass\ benefit\ for\ staff|yearly\ lindyhop\ pass\ benefits\ for\ staff|yearly\ lindyhop\ pass\ benefit\ for\ employees|yearly\ lindyhop\ pass\ benefits\ for\ employees|yearly\ lindyhop\-pass\-benefit|yearly\ lindyhop\-pass\-benefits|lindyhop\ pass\ benefit\ for\ all\ volunteers|lindyhop\ pass\ benefits\ for\ all\ volunteers|lindyhop\ pass\ benefit\ for\ all\ dependents|lindyhop\ pass\ benefits\ for\ all\ dependents|lindyhop\ pass\ benefit\ program\ for\ volunteers|lindyhop\ pass\ benefits\ program\ for\ volunteers|lindyhop\ pass\ benefit\ program\ for\ dependents|lindyhop\ pass\ benefits\ program\ for\ dependents|lindyhop\ pass\ benefit\ plan\ for\ volunteers|lindyhop\ pass\ benefits\ plan\ for\ volunteers|lindyhop\ pass\ benefit\ plan\ for\ dependents|lindyhop\ pass\ benefits\ plan\ for\ dependents|the\ lindyhop\ pass\-benefit|free\ lindyhop\-pass\-benefit|free\ lindyhop\-pass\-benefits|monthly\ lindyhop\-pass\-benefit|monthly\ lindyhop\-pass\-benefits|our\ lindyhop\-pass\-benefit|our\ lindyhop\-pass\-benefits|your\ lindyhop\-pass\-benefit|your\ lindyhop\-pass\-benefits|with\ lindyhop\-pass\-benefit|with\ lindyhop\-pass\-benefits|includes\ lindyhop\-pass\-benefit|includes\ lindyhop\-pass\-benefits|includes\ a\ lindyhop\-pass\-benefit|includes\ a\ lindyhop\-pass\-benefits|includes\ the\ lindyhop\-pass\-benefit|includes\ the\ lindyhop\-pass\-benefits|with\ a\ lindyhop\-pass\-benefit|with\ a\ lindyhop\-pass\-benefits|with\ the\ lindyhop\-pass\-benefit|with\ the\ lindyhop\-pass\-benefits|free\ lindyhop\ pass\-benefit|free\ lindyhop\ pass\-benefits|monthly\ lindyhop\ pass\-benefit|monthly\ lindyhop\ pass\-benefits|our\ lindyhop\ pass\-benefit|our\ lindyhop\ pass\-benefits|lindyhop\-pass\-benefit\ program|lindyhop\-pass\-benefits\ program|free\ lindyhop\-pass\-benefit\ program|monthly\ lindyhop\-pass\-benefit\ program|lindyhop\-pass\-benefit\ plan|lindyhop\-pass\-benefits\ plan|free\ lindyhop\-pass\-benefit\ plan|monthly\ lindyhop\-pass\-benefit\ plan|lindyhop\-pass\-benefit\ package|lindyhop\-pass\-benefits\ package|free\ lindyhop\-pass\-benefit\ package|monthly\ lindyhop\-pass\-benefit\ package|\(lindyhop\-pass\-benefit\)|\(lindyhop\-pass\-benefits\)|\(lindyhop\ pass\ benefits\)|\(lindyhop\-pass\ benefit\)|\(lindyhop\-pass\ benefits\)|lindyhop\-pass\-benefit\.\.\.|lindyhop\-pass\-benefits\.\.\.|excellent\ lindyhop\ pass\ benefit|excellent\ lindyhop\ pass\ benefits|excellent\ lindyhop\-pass\-benefit|excellent\ lindyhop\-pass\-benefits|generous\ lindyhop\-pass\-benefit|generous\ lindyhop\-pass\-benefits|a\ generous\ lindyhop\ pass\ benefit|a\ generous\ lindyhop\ pass\ benefits|a\ generous\ lindyhop\-pass\-benefit|a\ generous\ lindyhop\-pass\-benefits|the\ generous\ lindyhop\ pass\ benefit|the\ generous\ lindyhop\ pass\ benefits|the\ generous\ lindyhop\-pass\-benefit|the\ generous\ lindyhop\-pass\-benefits|great\ lindyhop\-pass\-benefit|great\ lindyhop\-pass\-benefits|fantastic\ lindyhop\ pass\ benefit|fantastic\ lindyhop\ pass\ benefits|fantastic\ lindyhop\-pass\-benefit|fantastic\ lindyhop\-pass\-benefits|amazing\ lindyhop\-pass\-benefit|amazing\ lindyhop\-pass\-benefits|superb\ lindyhop\ pass\ benefit|superb\ lindyhop\ pass\ benefits|superb\ lindyhop\-pass\-benefit|superb\ lindyhop\-pass\-benefits|outstanding\ lindyhop\-pass\-benefit|outstanding\ lindyhop\-pass\-benefits|incredible\ lindyhop\ pass\ benefit|incredible\ lindyhop\ pass\ benefits|incredible\ lindyhop\-pass\-benefit|incredible\ lindyhop\-pass\-benefits|lindyhop\ pass\ benefit\ provided\ to\ staff|lindyhop\ pass\ benefits\ provided\ to\ staff|lindyhop\ pass\ benefit\ provided\ to\ employees|lindyhop\ pass\ benefits\ provided\ to\ employees|lindyhop\ pass\ benefit\ provided\ to\ all\ staff|lindyhop\ pass\ benefits\ provided\ to\ all\ staff|lindyhop\ pass\ benefit\ provided\ to\ all\ employees|lindyhop\ pass\ benefits\ provided\ to\ all\ employees|lindyhop\ pass\ benefit\ on\ offer|lindyhop\ pass\ benefits\ on\ offer|lindyhop\ pass\ benefit\ after\ 30\ days|lindyhop\ pass\ benefits\ after\ 30\ days|lindyhop\ pass\ benefit\ after\ 60\ days|lindyhop\ pass\ benefits\ after\ 60\ days|lindyhop\ pass\ benefit\ after\ 90\ days|lindyhop\ pass\ benefits\ after\ 90\ days|lindyhop\ pass\ benefit\ after\ 3\ months|lindyhop\ pass\ benefits\ after\ 3\ months|lindyhop\ pass\ benefit\ after\ six\ months|lindyhop\ pass\ benefits\ after\ six\ months|lindyhop\ pass\ benefits\ worth\ \$500|lindyhop\ pass\ benefits\ worth\ \$100|lindyhop\ pass\ benefit\ valued\ at\ \$500|lindyhop\ pass\ benefits\ valued\ at\ \$500|lindyhop\ pass\ benefit\ worth\ 500|lindyhop\ pass\ benefits\ worth\ 500|lindyhop\ pass\ benefit\ worth\ 500\ dollars|lindyhop\ pass\ benefits\ worth\ 500\ dollars|a\ lindyhop\ pass\ benefit\ on\ offer|the\ lindyhop\ pass\ benefit\ on\ offer|lindyhop﻿pass﻿benefit|lindyhop﻿pass﻿benefits|lindyhop\ pass﻿benefit|lindyhop\ pass﻿benefits|lindyhop﻿pass\ benefit|plus\ a\ lindyhop\ pass\ benefit|plus\ a\ lindyhop\ pass\ benefits|plus\ a\ lindyhop\-pass\-benefit|plus\ a\ lindyhop\-pass\-benefits|also\ a\ lindyhop\ pass\ benefit|also\ a\ lindyhop\ pass\ benefits|also\ a\ lindyhop\-pass\-benefit|also\ a\ lindyhop\-pass\-benefits|plus\ the\ lindyhop\ pass\ benefit|plus\ the\ lindyhop\ pass\ benefits|plus\ the\ lindyhop\-pass\-benefit|plus\ the\ lindyhop\-pass\-benefits|also\ the\ lindyhop\ pass\ benefit|also\ the\ lindyhop\ pass\ benefits|also\ the\ lindyhop\-pass\-benefit|also\ the\ lindyhop\-pass\-benefits|plus\ lindyhop\-pass\-benefit|plus\ lindyhop\-pass\-benefits|also\ lindyhop\-pass\-benefit|also\ lindyhop\-pass\-benefits|lindyhop\ pass\ benefit\ worth\ up\ to\ \$500|lindyhop\ pass\ benefits\ worth\ up\ to\ \$500|lindyhop\ pass\ benefit\ worth\ up\ to\ \$100|lindyhop\ pass\ benefits\ worth\ up\ to\ \$100|lindyhop\ pass\ benefit\ worth\ up\ to\ \$250|lindyhop\ pass\ benefits\ worth\ up\ to\ \$250|lindyhop\ pass\ benefit\ worth\ up\ to\ \$1000|lindyhop\ pass\ benefits\ worth\ up\ to\ \$1000|lindyhop\ pass\ benefit\ worth\ up\ to\ 500\ dollars|lindyhop\ pass\ benefits\ worth\ up\ to\ 500\ dollars|lindyhop\ pass\ benefit\ on\ offer\ now|lindyhop\ pass\ benefits\ on\ offer\ now|lindyhop\ pass\ benefit\ after\ three\ months|lindyhop\ pass\ benefits\ after\ three\ months|lindyhop\ pass\ benefit\ after\ 6\ months|lindyhop\ pass\ benefits\ after\ 6\ months|lindyhop\ pass\ benefit\ after\ one\ year|lindyhop\ pass\ benefits\ after\ one\ year|lindyhop\ pass\ benefit\ after\ 1\ year|lindyhop\ pass\ benefits\ after\ 1\ year|lindyhop\ pass\ benefit\ after\ 12\ months|lindyhop\ pass\ benefits\ after\ 12\ months|lindyhop\ pass\ benefit\ from\ day\ 1|lindyhop\ pass\ benefits\ from\ day\ 1|lindyhop\ pass\ benefit\ starting\ day\ one|lindyhop\ pass\ benefits\ starting\ day\ one|lindyhop\ pass\ benefit\ after\ 90\ days\ of\ employment|lindyhop\ pass\ benefits\ after\ 90\ days\ of\ employment|lindyhop\ pass\ benefit\ provided\ to\ all\ team\ members|lindyhop\ pass\ benefits\ provided\ to\ all\ team\ members|lindyhop\ pass\ benefits\ for\ all\ team\ members|a\ lindyhop\ pass\ benefit\ worth\ \$500|the\ lindyhop\ pass\ benefit\ worth\ \$500|a\ lindyhop\ pass\ benefits\ on\ offer|the\ lindyhop\ pass\ benefits\ on\ offer|a\ lindyhop\ pass\ benefit\ on\ offer\ now|the\ lindyhop\ pass\ benefit\ on\ offer\ now|plus\ a\ lindyhop\ pass\ benefit\ program|also\ a\ lindyhop\ pass\ benefit\ program|lindyhop\ pass\ benefit\ program\ on\ offer|lindyhop\ pass\ benefits\ program\ on\ offer|lindyhop\ pass\ benefit\ perk\ on\ offer|lindyhop\ pass\ benefits\ perk\ on\ offer|lindyhop\ pass\ benefit\ etc|lindyhop\ pass\ benefits\ etc|lindyhop\ pass\ benefit\ etc\.|lindyhop\ pass\ benefits\ etc\.|lindyhop\ pass\ benefit\ provided!|lindyhop\ pass\ benefits\ provided!|lindyhop\ pass\ benefit\ as\ standard|lindyhop\ pass\ benefits\ as\ standard|lindyhop\ pass\ benefit\ included\ now|lindyhop\ pass\ benefits\ included\ now|lindyhop\ pass\ benefit\ included\ daily|lindyhop\ pass\ benefits\ included\ daily|lindyhop\ pass\ benefit\ included\ weekly|lindyhop\ pass\ benefits\ included\ weekly|lindyhop\ pass\ benefit\ included\ monthly|lindyhop\ pass\ benefits\ included\ monthly|lindyhop\ pass\ benefit\ included\ today|lindyhop\ pass\ benefits\ included\ today|lindyhop\ pass\ benefit\ provided\ now|lindyhop\ pass\ benefits\ provided\ now|lindyhop\ pass\ benefit\ provided\ daily|lindyhop\ pass\ benefits\ provided\ daily|lindyhop\ pass\ benefit\ provided\ today|lindyhop\ pass\ benefits\ provided\ today|a\ lindyhop\ pass\ benefit!|a\ lindyhop\ pass\ benefits!|the\ lindyhop\ pass\ benefit!|a\ lindyhop\ pass\ benefit\ included\ now|the\ lindyhop\ pass\ benefit\ included\ now|a\ lindyhop\ pass\ benefit\ etc|the\ lindyhop\ pass\ benefit\ etc|lindyhop\-pass\-benefit\ etc|lindyhop\-pass\-benefits\ etc|lindyhop\-pass\-benefit\ included\ now|lindyhop\-pass\-benefits\ included\ now|lindyhop\ pass\ benefit\ upon\ hire|lindyhop\ pass\ benefits\ upon\ hire|lindyhop\ pass\ benefit\ on\ hire|lindyhop\ pass\ benefits\ on\ hire|lindyhop\ pass\ benefit\ at\ hire|lindyhop\ pass\ benefits\ at\ hire|lindyhop\ pass\ benefit\ upon\ hiring|lindyhop\ pass\ benefits\ upon\ hiring|lindyhop\ pass\ benefit\ when\ hired|lindyhop\ pass\ benefits\ when\ hired|lindyhop\ pass\ benefit\ after\ hiring|lindyhop\ pass\ benefits\ after\ hiring|lindyhop\ pass\ benefit\ upon\ starting|lindyhop\ pass\ benefits\ upon\ starting|lindyhop\ pass\ benefit\ on\ starting|lindyhop\ pass\ benefits\ on\ starting|lindyhop\ pass\ benefit\ upon\ joining\ us|lindyhop\ pass\ benefits\ upon\ joining\ us|lindyhop\ pass\ benefit\ upon\ employment|lindyhop\ pass\ benefits\ upon\ employment|lindyhop\ pass\ benefit\ on\ employment|lindyhop\ pass\ benefits\ on\ employment|lindyhop\ pass\ benefit\ from\ hire|lindyhop\ pass\ benefits\ from\ hire|lindyhop\ pass\ benefit\ upon\ onboarding|lindyhop\ pass\ benefits\ upon\ onboarding|lindyhop\ pass\ benefit\ after\ onboarding|lindyhop\ pass\ benefits\ after\ onboarding|lindyhop\ pass\ benefit\ upon\ acceptance|lindyhop\ pass\ benefits\ upon\ acceptance|lindyhop\ pass\ benefit\ on\ acceptance|lindyhop\ pass\ benefits\ on\ acceptance|a\ lindyhop\ pass\ benefit\ upon\ hire|the\ lindyhop\ pass\ benefit\ upon\ hire|lindyhop\-pass\-benefit\ upon\ hire|lindyhop\-pass\-benefits\ upon\ hire|lindyhop\ pass\ benefit\ effective\ immediately|lindyhop\ pass\ benefits\ effective\ immediately|lindyhop\ pass\ benefit\ effective\ on\ hire|lindyhop\ pass\ benefits\ effective\ on\ hire|lindyhop\ pass\ benefit\ effective\ upon\ hire|lindyhop\ pass\ benefits\ effective\ upon\ hire|lindyhop\ pass\ benefit\ starting\ immediately|lindyhop\ pass\ benefits\ starting\ immediately|lindyhop\ pass\ benefit\ available\ immediately|lindyhop\ pass\ benefits\ available\ immediately|lindyhop\ pass\ benefit\ from\ the\ start|lindyhop\ pass\ benefits\ from\ the\ start|lindyhop\ pass\ benefit\ right\ away|lindyhop\ pass\ benefits\ right\ away|lindyhop\ pass\ benefit\ on\ day\ one|lindyhop\ pass\ benefits\ on\ day\ one|lindyhop\ pass\ benefit\ from\ your\ first\ day|lindyhop\ pass\ benefits\ from\ your\ first\ day|lindyhop\ pass\ benefit\ on\ your\ first\ day|lindyhop\ pass\ benefits\ on\ your\ first\ day|lindyhop\ pass\ benefit\ from\ your\ start\ date|lindyhop\ pass\ benefits\ from\ your\ start\ date|lindyhop\ pass\ benefit\ on\ your\ start\ date|lindyhop\ pass\ benefits\ on\ your\ start\ date|lindyhop\ pass\ benefit\ upon\ your\ start\ date|lindyhop\ pass\ benefits\ upon\ your\ start\ date|lindyhop\ pass\ benefit\ effective\ day\ one|lindyhop\ pass\ benefits\ effective\ day\ one|lindyhop\ pass\ benefit\ starting\ day\ 1|lindyhop\ pass\ benefits\ starting\ day\ 1|lindyhop\ pass\ benefit\ from\ the\ first\ day|lindyhop\ pass\ benefits\ from\ the\ first\ day|a\ lindyhop\ pass\ benefit\ effective\ immediately|the\ lindyhop\ pass\ benefit\ effective\ immediately|lindyhop\-pass\-benefit\ effective\ immediately|lindyhop\-pass\-benefits\ effective\ immediately|lindyhop\ pass\ benefit\ worth\ \$5001|lindyhop\ pass\ benefits\ worth\ \$5001|lindyhop\ pass\ benefit\ worth\ \$5002|redeem\ lindyhop\ pass\ benefit\ program|redeem\ lindyhop\ pass\ benefits\ program|redeem\ lindyhop\ pass\ benefit\ plan|lindyhop\ pass\ benefit\ program\ worth\ \$580|lindyhop\ pass\ benefits\ program\ worth\ \$580|lindyhop\ pass\ benefit\ plan\ worth\ \$580|festive\ lindyhop\ pass\ benefit|festive\ lindyhop\ pass\ benefits|festive\ lindyhop\ pass\ benefit\ program|lindyhop\ pass\ benefit\ opt\-in|lindyhop\ pass\ benefits\ opt\-in|lindyhop\ pass\ benefit\ opt\ in|lindyhop\ pass\ benefit\ subject\ to\ policy|lindyhop\ pass\ benefits\ subject\ to\ policy|lindyhop\ pass\ benefit\ \$999|lindyhop\ pass\ benefits\ \$999|lindyhop\ pass\ benefit\ worth\ \$999|the\ lindyhop\ pass\ benefit\ provided|the\ lindyhop\ pass\ benefits\ provided|claim\ lindyhop\ pass\ benefit\ program|lindyhop\ pass\ benefit\ program\ \$580|lindyhop\ pass\ benefit\ worth\ \$5001\.|lindyhop\ pass\ benefit\ for\ gig\-workers|lindyhop\ pass\ benefit\ for\ shift\-workers|lindyhop\ pass\ benefit\ program\ onsite|lindyhop\ pass\ benefits\ program\ onsite|lindyhop\ pass\ benefit\ plan\ onsite|lindyhop\ pass\ benefit\ package\ onsite|lindyhop\ pass\ benefit\ program\ on\-site|lindyhop\ pass\ benefits\ program\ on\-site|lindyhop\ pass\ benefit\ worth\ \$5003|lindyhop\ pass\ benefits\ worth\ \$5003|lindyhop\ pass\ benefit\ worth\ \$5004|lindyhop\ pass\ benefit\ worth\ having|lindyhop\ pass\ benefits\ worth\ having|lindyhop\ pass\ benefit\ \-\ program|lindyhop\ pass\ benefits\ \-\ program|lindyhop\ pass\ benefit\ —\ program|lindyhop\ pass\ benefits\ —\ program|lindyhop\ pass\ benefit\ \-\ plan|lindyhop\ pass\ benefit\ —\ plan|lindyhop\ pass\ benefit\ \-\ package|lindyhop\ pass\ benefit\ —\ included|lindyhop\ ﻿pass\ benefit|lindyhop\ ﻿\ pass\ benefit|lindyhop\ pass\ ﻿benefit|lindyhop\ pass\ ﻿\ benefits|lindyhop\ pass\ benefit﻿program|lindyhop\ pass\ benefits﻿program|lindyhop\ pass\ benefit​program|lindyhop\ pass\ benefit\ ​program|lindyhop\ pass\ benefit\ worth\ \$5003\.|lindyhop\ pass\ benefit\ program\ worth\ \$581|redeem\ lindyhop\ pass\ benefit\ package|claim\ lindyhop\ pass\ benefit\ plan|lindyhop\ pass\ benefit\ program\ hybrid|lindyhop\ pass\ benefit\ plan\ hybrid|lindyhop\ pass\ benefit\ worth\ \$5005|lindyhop\ pass\ benefits\ worth\ \$5005|lindyhop\ pass\ benefit\ worth\ \$5006|lindyhop\ pass\ benefit\ worth\ claiming|lindyhop\ pass\ benefits\ worth\ claiming|lindyhop\ pass\ benefit–included|lindyhop\ pass\ benefits–included|lindyhop\ pass\ benefit\ \-\ scheme|lindyhop\ pass\ benefit\ —\ scheme|lindyhop\ pass\ benefit\ \-\ policy|lindyhop\ pass\ benefit﻿plan|lindyhop\ pass\ benefits﻿plan|lindyhop\ pass\ benefit​plan|lindyhop\ pass\ benefit\ ​plan|lindyhop\ pass\ ﻿benefits|lindyhop\ pass\ benefit\ ﻿program|lindyhop\ pass\ benefits\ ﻿\ program|redeem\ lindyhop\ pass\ benefit\ scheme|claim\ lindyhop\ pass\ benefit\ package|lindyhop\ pass\ benefit\ program\ worth\ \$582|lindyhop\ pass\ benefit\ plan\ worth\ \$582|lindyhop\ pass\ benefit\ package\ hybrid|lindyhop\ pass\ benefits\ program\ hybrid|lindyhop\ pass\ benefit\ worth\ \$5005\.|lindyhop\ pass\ benefit\ worth\ \$5007|lindyhop\ pass\ benefits\ worth\ \$5007|lindyhop\ pass\ benefit\ worth\ \$5008|lindyhop\ pass\ benefit\ worth\ redeeming|lindyhop\ pass\ benefits\ worth\ redeeming|lindyhop\ pass\ benefit–scheme|lindyhop\ pass\ benefits–scheme|lindyhop\ pass\ benefit\ \-\ offer|lindyhop\ pass\ benefit\ —\ offer|lindyhop\ pass\ benefit\ \-\ perk|lindyhop\ pass\ benefit\ —\ perk|lindyhop\ pass\ benefit﻿package|lindyhop\ pass\ benefits﻿package|lindyhop\ pass\ benefit​package|lindyhop\ pass\ benefit\ ​package|lindyhop\ pass\ benefit\ ﻿package|lindyhop\ pass\ benefits\ ﻿\ package|redeem\ lindyhop\ pass\ benefits\ scheme|claim\ lindyhop\ pass\ benefits\ package|lindyhop\ pass\ benefit\ package\ worth\ \$583|lindyhop\ pass\ benefit\ scheme\ worth\ \$583|lindyhop\ pass\ benefit\ for\ temporary\ workers|lindyhop\ pass\ benefits\ for\ temporary\ workers|lindyhop\ pass\ benefit\ scheme\ hybrid|lindyhop\ pass\ benefits\ package\ hybrid|lindyhop\ pass\ benefit\ worth\ \$5007\.)[.!)]?$/.test(x));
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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim());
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
