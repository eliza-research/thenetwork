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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:woodball\ ticket\ benefit|woodball\ ticket\ benefit\ program|woodball\ ticket\ provided\ benefit|woodball\ ticket\ allowance\ benefit|woodball\ ticket\ stipend\ benefit|woodball\ ticket\ coverage\ benefit|woodball\ ticket\ perk\ benefit\ program|woodball\ ticket\ access\ benefit\ program|woodball\ ticket\ benefit\ provided|employee\ woodball\ ticket\ benefit|woodball\ ticket\ benefit\ program\ provided|woodball\ ticket\ benefits|woodball\ ticket\ benefit\ included|woodball\ ticket\ benefit\ package|includes\ woodball\ ticket\ benefit|free\ woodball\ ticket\ benefit|woodball\ ticket\ benefit\-program|woodball\-ticket\ benefit\-program|woodball\ ticket\ benefit\ plan|woodball\ ticket\ benefit\ offered|woodball\ ticket\ benefits\ program|woodball\ ticket\-benefit|woodball\-ticket\ benefit|woodball\-ticket\-benefit|woodball\ ticket\-benefit\ program|woodball\ ticket\ benefits\ package|employee\ woodball\ ticket\ benefits|woodball\ ticket\ benefits\ included|woodball\-ticket\ benefits|woodball\ ticket\ benefits\ plan|woodball\ ticket\ benefits\ offered|includes\ woodball\ ticket\ benefits|free\ woodball\ ticket\ benefits|a\ woodball\ ticket\ benefit|the\ woodball\ ticket\ benefit|\(woodball\ ticket\ benefit\)|woodball\ ticket\ benefit\?|woodball\ ticket\ benefit:|woodball–ticket\ benefit|a\ woodball\ ticket\ benefits|the\ woodball\ ticket\ benefits|free\ woodball\ ticket\ benefits\ program|includes\ woodball\ ticket\ benefit\ program|free\ woodball\ ticket\ benefit\ program|woodball\ ticket\ benefit\ available|woodball\ ticket\ benefits\ available|our\ woodball\ ticket\ benefit|with\ woodball\ ticket\ benefit|woodball\ ticket–benefit|woodball\ ticket\ benefit\ for\ employees|woodball\ ticket\ benefits\ for\ employees|woodball\ ticket\ benefit\ for\ staff|woodball\ ticket\ benefits\ for\ staff|woodball\ ticket\ benefit\ for\ all\ staff|woodball\ ticket\ benefits\ for\ all\ staff|woodball—ticket\ benefit|woodball\ ticket—benefit|woodball—ticket\ benefits|woodball\ ticket—benefits|woodball–ticket\ benefits|woodball\ ticket–benefits|woodball\ ticket\-benefits|woodball\-ticket\-benefits|woodball\ ticket\-benefits\ program|woodball\-ticket\ benefits\ program|woodball\ ticket\ benefit\ for\ all\ employees|woodball\ ticket\ benefits\ for\ all\ employees|woodball\-ticket\ benefit\ program|woodball\-ticket\ benefit\ plan|woodball\-ticket\ benefits\ plan|woodball\ ticket\ benefit\ programs|woodball\ ticket\ benefits\ programs|woodball\ ticket\ benefits\-program|woodball–ticket\ benefit\ program|woodball—ticket\ benefit\ program|a\ woodball\ ticket\ benefit\ program|the\ woodball\ ticket\ benefit\ program|a\ woodball\ ticket\ benefits\ program|woodball–ticket–benefit|woodball–ticket–benefits|woodball—ticket—benefit|woodball\ ticket\ benefit\ for\ team|woodball\ ticket\ benefits\ for\ team|woodball\ ticket\ benefit\ for\ the\ team|woodball\ ticket\ benefits\ for\ the\ team|including\ woodball\ ticket\ benefit|including\ woodball\ ticket\ benefits|includes\ a\ woodball\ ticket\ benefit|includes\ the\ woodball\ ticket\ benefit|including\ a\ woodball\ ticket\ benefit|including\ the\ woodball\ ticket\ benefit|your\ woodball\ ticket\ benefit|woodball\ ticket\ benefit\ packages|woodball\ ticket\ benefit\ plans|woodball\ ticket\ benefits\ packages|woodball\ ticket\ benefits\ plans|woodball\ ticket\ benefit\ for\ everyone|woodball\ ticket\ benefits\ for\ everyone|woodball\ ticket\ benefit\ for\ members|woodball\ ticket\ benefit\ for\ workers|woodball—ticket—benefits|woodball\ ticket\ benefit\ for\ team\ members|woodball\ ticket\ benefit\ for\ colleagues|woodball\ ticket\ benefits\ for\ colleagues|woodball\ ticket\ benefit\ for\ teammates|woodball\ ticket\ benefits\ for\ teammates|woodball\ ticket\ benefits\ for\ workers|woodball\ ticket\ benefit\ for\ all\ workers|woodball\ ticket\ benefit\ for\ personnel|woodball\ ticket\ benefits\ for\ personnel|woodball\ ticket\ benefits\ for\ all\ workers|woodball\ ticket\ benefits\ for\ all\ members|woodball\ ticket\ benefit\ for\ all\ members|woodball\ ticket\ benefit\ program\ for\ employees|woodball\ ticket\ benefits\ program\ for\ employees|woodball\ ticket\ benefit\ plan\ for\ staff|woodball\ ticket\ benefits\ plan\ for\ staff|woodball\ ticket\ benefit\ program\ for\ staff|woodball\ ticket\ benefit\ plan\ for\ employees|woodball\ ticket\ benefits\ program\ for\ staff|woodball\ ticket\ benefits\ plan\ for\ employees|woodball\ ticket\ benefit\ for\ our\ staff|woodball\ ticket\ benefits\ for\ our\ staff|woodball\ ticket\ benefit\ for\ our\ team|woodball\ ticket\ benefits\ for\ our\ team|woodball\ ticket\ benefit\ for\ our\ employees|employee\ woodball\ ticket\ benefit\ program|employee\ woodball\ ticket\ benefits\ program|employee\ woodball\ ticket\ benefit\ plan|employees\ woodball\ ticket\ benefit\ program|staff\ woodball\ ticket\ benefit\ program|monthly\ woodball\ ticket\ benefit|monthly\ woodball\ ticket\ benefits|monthly\ woodball\ ticket\ benefit\ program|monthly\ woodball\ ticket\ benefits\ program|monthly\ woodball\ ticket\ benefit\ plan|monthly\ woodball\ ticket\ benefits\ plan|free\ woodball\ ticket\ benefit\ plan|free\ woodball\ ticket\ benefits\ plan|woodball\ ticket\ benefit\ plan\ provided|woodball\ ticket\ benefits\ plan\ provided|woodball\ ticket\ benefit\ package\ provided|our\ woodball\ ticket\ benefits|woodball\-ticket\ benefit\ for\ staff|woodball\-ticket\ benefits\ for\ staff|woodball\-ticket\ benefit\ for\ employees|woodball\-ticket\ benefit\ for\ team|woodball\-ticket\ benefit\ for\ all\ employees|woodball\-ticket\ benefit\ for\ all\ staff|woodball\ ticket\ benefit\ for\ contractors|woodball\ ticket\ benefits\ for\ contractors|woodball\ ticket\ benefit\ scheme|woodball\ ticket\ benefits\ scheme|a\ woodball\-ticket\-benefit|a\ woodball\-ticket\ benefit|a\ woodball\ ticket\-benefit|the\ woodball\-ticket\-benefit|the\ woodball\-ticket\ benefits|the\ woodball\ ticket\-benefits|the\ woodball\-ticket\-benefits|woodball\-ticket\ benefits\ programs|woodball\-ticket\-benefits\ programs|woodball\ ticket\-benefits\ programs|annual\ woodball\ ticket\ benefit|annual\ woodball\ ticket\ benefits|annual\ woodball\ ticket\ benefit\ program|annual\ woodball\ ticket\ benefit\ plan|woodball\ ticket\ benefit\ for\ interns|woodball\ ticket\ benefits\ for\ interns|woodball\ ticket\ benefit\ program\ for\ interns|generous\ woodball\ ticket\ benefit|generous\ woodball\ ticket\ benefits|woodball\ ticket\ benefit\ for\ you|woodball\ ticket\ benefits\ for\ you|with\ a\ woodball\ ticket\ benefit|with\ a\ woodball\ ticket\ benefits|woodball\ ticket\ benefit\ program\ for\ team|woodball\ ticket\ benefits\ program\ for\ team|woodball\ ticket\ benefit\ plan\ for\ team|woodball\ ticket\ benefits\ plan\ for\ team|woodball\ ticket\ benefit\ program\ for\ the\ team|woodball\ ticket\ benefit\ plan\ for\ the\ team|woodball\ ticket\ benefit\ program\ for\ our\ team|woodball\ ticket\ benefit\ plan\ for\ our\ team|woodball\ ticket\ benefit\ package\ for\ team|woodball\ ticket\ benefits\ package\ for\ team|woodball\ ticket\ benefit\ programs\ for\ team|woodball\ ticket\ benefit\ plans\ for\ team|woodball\ ticket\ benefit\ for\ new\ hires|woodball\ ticket\ benefits\ for\ new\ hires|woodball\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ woodball\ ticket\ benefit|quarterly\ woodball\ ticket\ benefits|quarterly\ woodball\ ticket\ benefit\ program|quarterly\ woodball\ ticket\ benefit\ plan|woodball\ tickets\ benefit|woodball\ tickets\ benefits|woodball\ ticket\ benefit\ monthly|woodball\ ticket\ benefits\ monthly|wellness\ woodball\ ticket\ benefit|woodball\ ticket\ benefit\.\.\.|woodball\ ticket\ benefit\ program\ for\ all\ employees|woodball\ ticket\ benefit\ plan\ for\ all\ staff|woodball\ ticket\ benefit\ package\ for\ employees|woodball\ ticket\ benefit\ program\ for\ contractors|woodball\ ticket\ benefit\ scheme\ for\ employees|woodball\ ticket\ benefit\ for\ all\ team\ members|woodball\ ticket\ benefit\ available\ for\ employees|woodball\ ticket\ benefit\ included\ for\ staff|woodball\ ticket\ benefit\ stipend|woodball\ ticket\ benefit\ of\ \$100|woodball\ ticket\ benefits\ program\ for\ all\ employees|woodball\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ woodball\ ticket\ benefit|free\ monthly\ woodball\ ticket\ benefits|monthly\ free\ woodball\ ticket\ benefit|free\ weekly\ woodball\ ticket\ benefit|free\ annual\ woodball\ ticket\ benefit|free\ quarterly\ woodball\ ticket\ benefit|weekly\ woodball\ ticket\ benefit|weekly\ woodball\ ticket\ benefits|daily\ woodball\ ticket\ benefit|daily\ woodball\ ticket\ benefits|generous\ woodball\ ticket\ benefit\ program|generous\ woodball\ ticket\ benefits\ program|generous\ woodball\ ticket\ benefit\ plan|generous\ woodball\ ticket\ benefit\ package|monthly\ woodball\ ticket\ benefit\ package|monthly\ woodball\ ticket\ benefits\ package|annual\ woodball\ ticket\ benefit\ package|quarterly\ woodball\ ticket\ benefit\ package|weekly\ woodball\ ticket\ benefit\ package|monthly\ woodball\ ticket\ stipend\ benefit|woodball\ ticket\ benefit\ entitlement|woodball\ ticket\ benefits\ entitlement|woodball\ ticket\ benefit\ offer|woodball\ ticket\ benefits\ offer|woodball\ ticket\ benefit\ perk|woodball\ ticket\ benefits\ perk|woodball\ ticket\ benefit\ available\ for\ staff|woodball\ ticket\ benefit\ \(included\)|woodball\ ticket\ benefits\ \(included\)|free\ woodball\ ticket\ benefit\ for\ staff|free\ woodball\ ticket\ benefits\ for\ staff|free\ woodball\ ticket\ benefit\ for\ employees|free\ woodball\ ticket\ benefits\ for\ employees|free\ woodball\ ticket\ benefit\ for\ team|free\ woodball\ ticket\ benefit\ for\ all\ staff|free\ woodball\ ticket\ benefit\ for\ our\ staff|free\ woodball\ ticket\ benefit\ for\ our\ team|our\ woodball\ ticket\ benefit\ program|our\ woodball\ ticket\ benefits\ program|our\ woodball\ ticket\ benefit\ plan|our\ woodball\ ticket\ benefits\ plan|our\ woodball\ ticket\ benefit\ package|our\ woodball\ ticket\ benefits\ package|your\ woodball\ ticket\ benefit\ program|your\ woodball\ ticket\ benefit\ plan|woodball\ ticket\ benefit\ for\ remote\ staff|woodball\ ticket\ benefits\ for\ remote\ staff|woodball\ ticket\ benefit\ for\ remote\ employees|woodball\ ticket\ benefits\ for\ remote\ employees|woodball\ ticket\ benefit\ for\ remote\ team|woodball\ ticket\ benefit\ for\ remote\ workers|woodball\ ticket\ benefit\ for\ remote\ team\ members|remote\ woodball\ ticket\ benefit|remote\ woodball\ ticket\ benefits|remote\ woodball\ ticket\ benefit\ program|woodball\ ticket\ benefit\ for\ hybrid\ staff|woodball\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ woodball\ ticket\ benefit|woodball\ ticket\ benefit\ for\ on\-site\ staff|staff\ woodball\ ticket\ benefit|staff\ woodball\ ticket\ benefits|woodball\ ticket\ benefit\ schemes|woodball\ ticket\ benefits\ schemes|woodball\ ticket\ benefit\ of\ \$50|woodball\ ticket\ benefits\ of\ \$50|woodball\ ticket\ benefit\ of\ \$25|woodball\ ticket\ benefit\ of\ \$200|monthly\ free\ woodball\ ticket\ benefits|free\ monthly\ woodball\ ticket\ benefit\ program|with\ woodball\ ticket\ benefits|with\ the\ woodball\ ticket\ benefit|with\ the\ woodball\ ticket\ benefits|our\ woodball\ ticket\ benefit\ for\ staff|our\ woodball\ ticket\ benefits\ for\ staff|our\ woodball\ ticket\ benefit\ for\ employees|our\ woodball\ ticket\ benefit\ for\ team|your\ woodball\ ticket\ benefit\ for\ staff|woodball\ ticket\ benefits\ provided|woodball\ ticket\ benefit\ provided\ for\ staff|weekly\ woodball\ ticket\ benefit\ program|weekly\ woodball\ ticket\ benefits\ program|weekly\ woodball\ ticket\ benefit\ plan|daily\ woodball\ ticket\ benefit\ program|woodball\ ticket\ benefit\ for\ part\-timers|woodball\ ticket\ benefits\ for\ part\-timers|woodball\ ticket\ benefit\ for\ part\-time\ staff|woodball\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ woodball\ ticket\ benefit|complimentary\ woodball\ ticket\ benefits|woodball\ ticket\ benefit\ for\ vendors|woodball\ ticket\ benefits\ for\ vendors|woodball\ ticket\ benefit\ onsite|woodball\ ticket\ benefits\ onsite|woodball\ ticket\ benefit\ on\-site|woodball\ ticket\ benefit\ for\ seasonal\ staff|woodball\ ticket\ benefits\ for\ seasonal\ staff|woodball\ ticket\ benefit\ for\ temporary\ staff|woodball\ ticket\ benefits\ for\ temporary\ staff|woodball\ ticket\ benefit\ for\ contract\ staff|woodball\ ticket\ benefits\ for\ contract\ staff|woodball\ ticket\ benefits\ for\ on\-site\ staff|woodball\ ticket\ benefits\ for\ on\-site\ employees|woodball\ ticket\ benefits\ for\ hybrid\ staff|woodball\ ticket\ benefits\ for\ hybrid\ employees|woodball\ ticket\ benefit\ for\ hybrid\ team|woodball\ ticket\ benefits\ for\ hybrid\ team|woodball\ ticket\ benefits\ for\ remote\ workers|woodball\ ticket\ benefit\ for\ on\-site\ team|woodball\ ticket\ benefits\ for\ on\-site\ team|woodball\ ticket\ benefit\ for\ on\-site\ workers|woodball\ ticket\ benefits\ for\ on\-site\ workers|woodball\ ticket\ benefit\ included\ for\ everyone|woodball\ ticket\ benefits\ included\ for\ everyone|woodball\ ticket\ benefit\ \(free\)|woodball\ ticket\ benefits\ \(free\)|woodball\ ticket\ benefit\ for\ seasonal\ employees|woodball\ ticket\ benefit\ for\ temporary\ employees|seasonal\ woodball\ ticket\ benefit|temporary\ woodball\ ticket\ benefit|woodball\ ticket\ benefit\ for\ seasonal\ workers|woodball\ ticket\ benefits\ for\ seasonal\ workers|woodball\ ticket\ benefit\ for\ contract\ workers|woodball\ ticket\ benefits\ for\ contract\ workers|woodball\ ticket\ benefit\ for\ hybrid\ workers|woodball\ ticket\ benefits\ for\ hybrid\ workers|woodball\ ticket\ benefit\ options|woodball\ ticket\ benefits\ options|woodball\ ticket\ benefit\ option|woodball\ ticket\ benefit\ for\ volunteers|woodball\ ticket\ benefits\ for\ volunteers|woodball\ ticket\ benefits\?|woodball\ ticket\ benefits:|woodball\ ticket\ benefits\.|woodball\ ticket\ benefits!|woodball\ ticket\ benefits\)|woodball\ ticket\ benefit\ included\ for\ all|employees\ woodball\ ticket\ benefit|employees\ woodball\ ticket\ benefits|a\ woodball\ ticket\ benefit\ for\ employees|a\ woodball\ ticket\ benefit\ for\ staff|the\ woodball\ ticket\ benefit\ for\ employees|the\ woodball\ ticket\ benefit\ for\ staff|woodball\ ticket\ benefit\ for\ the\ whole\ team|woodball\ ticket\ benefits\ for\ the\ whole\ team|woodball\ ticket\ benefit\ for\ everybody|woodball\ ticket\ benefits\ for\ everybody|paid\ woodball\ ticket\ benefit|paid\ woodball\ ticket\ benefits|woodball\ ticket\ benefit\ reimbursement|woodball\ ticket\ benefits\ reimbursement|woodball\ ticket\ benefit\ for\ new\ staff|woodball\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ woodball\ ticket\ benefit|includes\ generous\ woodball\ ticket\ benefit|woodball\ ticket\ benefit\ for\ new\ employees|woodball\ ticket\ benefits\ for\ new\ employees|woodball\ ticket\ benefit\ for\ all|woodball\ ticket\ benefits\ for\ all|woodball\ ticket\ benefit\ for\ the\ staff|woodball\ ticket\ benefits\ for\ the\ staff|woodball\ ticket\ benefit\ for\ the\ employees|woodball\ ticket\ benefits\ for\ the\ employees|woodball\ ticket\ benefit\ for\ people|woodball\ ticket\ benefits\ for\ people|woodball\ ticket\ benefit\ for\ the\ office|woodball\ ticket\ benefits\ for\ the\ office|offers\ woodball\ ticket\ benefit|offers\ woodball\ ticket\ benefits|woodball\ ticket\ benefit\ at\ no\ cost|woodball\ ticket\ benefits\ at\ no\ cost|woodball\ ticket\ benefit\ annually|woodball\ ticket\ benefits\ annually|woodball\ ticket\ benefit\ yearly|woodball\ ticket\ benefits\ yearly|woodball\ ticket\ benefit\ for\ staff\ members|woodball\ ticket\ benefits\ for\ staff\ members|woodball\ ticket\ benefit\ of\ \$75|woodball\ ticket\ benefit\ of\ \$150|woodball\ ticket\ benefit\ of\ \$1000|yearly\ woodball\ ticket\ benefit|yearly\ woodball\ ticket\ benefits|we\ offer\ a\ woodball\ ticket\ benefit|we\ offer\ woodball\ ticket\ benefit|woodball\ ticket\ benefit\ applies|woodball\ ticket\ benefits\ apply|woodball\ ticket\ benefit\ eligibility|woodball\ ticket\ benefits\ eligibility|woodball\ ticket\ benefit\ for\ freelancers|woodball\ ticket\ benefits\ for\ freelancers|woodball\ ticket\ benefit\ for\ gig\ workers|woodball\ ticket\ benefit\ for\ shift\ workers|woodball\ ticket\ benefit\ for\ night\ staff|woodball\ ticket\ benefit\ for\ weekend\ staff|woodball\ ticket\ benefit\ for\ hourly\ staff|woodball\ ticket\ benefit\ for\ managers|woodball\ ticket\ benefit\ for\ directors|woodball\ ticket\ benefit\ for\ drivers|woodball\ ticket\ benefit\ for\ nurses|woodball\ ticket\ benefit\ for\ trainees|woodball\ ticket\ benefit\ for\ part\-time\ workers|woodball\ ticket\ benefits\ for\ part\-time\ workers|woodball\ ticket\ benefit\ for\ full\-time\ workers|woodball\ ticket\ benefits\ for\ full\-time\ workers|woodball\ ticket\ benefit\ for\ our\ contractors|woodball\ ticket\ benefits\ for\ our\ contractors|woodball\ ticket\ benefit\ of\ \$250|woodball\ ticket\ benefit\ of\ \$300|woodball\ ticket\ benefit\ worth\ \$100|woodball\ ticket\ benefit\ worth\ \$500|woodball\ ticket\ benefit\ up\ to\ \$100|woodball\ ticket\ benefits\ up\ to\ \$100|woodball\ ticket\ benefit\ \(monthly\)|woodball\ ticket\ benefits\ \(monthly\)|woodball\ ticket\ benefit\ \(remote\)|woodball\ ticket\ benefit\ \(for\ employees\)|woodball\ ticket\ benefit\ subsidy|woodball\ ticket\ benefit\ discount|woodball\ ticket\ benefit\ voucher|subsidized\ woodball\ ticket\ benefit|subsidized\ woodball\ ticket\ benefits|company\ woodball\ ticket\ benefit|company\ woodball\ ticket\ benefits|woodball\ ticket\ benefit\ –\ program|woodball\ ticket\ benefit\ –\ included|woodball\ ticket\ benefit!!|woodball\ ticket\ benefits!!|woodball\ ticket\ benefit!\?|woodball\ ticket\ benefit\ for\ students|woodball\ ticket\ benefits\ for\ students|woodball\ ticket\ benefit\ for\ learners|woodball\ ticket\ benefits\ for\ learners|woodball\ ticket\ benefit\ for\ pupils|woodball\ ticket\ benefit\ for\ teachers|woodball\ ticket\ benefit\ for\ parents|woodball\ ticket\ benefit\ for\ graduates|woodball\ ticket\ benefit\ for\ alumni|woodball\ ticket\ benefit\ for\ a\ student|student\ woodball\ ticket\ benefit|student\ woodball\ ticket\ benefits|woodball\ ticket\ benefit\ credit|woodball\ ticket\ benefits\ credit|woodball\ ticket\ benefit\ credits|woodball\ ticket\ benefit\ worth\ \$250|woodball\ ticket\ benefits\ worth\ \$250|woodball\ ticket\ benefit\ worth\ \$50|woodball\ ticket\ benefit\ worth\ \$200|woodball\ ticket\ benefit\ worth\ \$75|woodball\ ticket\ benefit\ worth\ \$150|woodball\ ticket\ benefit\ of\ \$500|woodball\ ticket\ benefits\ of\ \$500|woodball\ ticket\ benefit\ up\ to\ \$250|woodball\ ticket\ benefits\ up\ to\ \$250|woodball\ ticket\ benefit\ allowance|woodball\ ticket\ benefits\ allowance|woodball\ ticket\ benefit\ cashback|woodball\ ticket\ benefit\ rebate|woodball\ ticket\ benefit\ refund|woodball\ ticket\ benefit\-programs|woodball\ ticket\ benefits\-programs|woodball\ ticket\ benefit\-plans|woodball\ ticket\ benefit\-packages|woodball\ ticket\ benefit–program|woodball\ ticket\ benefit–programs|woodball\ ticket\ benefit–plan|woodball\ ticket\ benefit–plans|woodball\ ticket\ benefit–package|woodball\ ticket\ benefit–packages|woodball\ ticket\ benefits–program|woodball\ ticket\ benefits–programs|woodball\ ticket\ benefit—program|woodball\ ticket\ benefit—programs|woodball\ ticket\ benefit—plan|woodball\ ticket\ benefit—package|woodball\ ticket\ benefit\ \(staff\)|woodball\ ticket\ benefits\ \(staff\)|woodball\ ticket\ benefit\ \(employees\)|woodball\ ticket\ benefit\ \(team\)|woodball\ ticket\ benefit\ \(all\ staff\)|woodball\ ticket\ benefit\ \(everyone\)|woodball\ ticket\ benefit\ \(for\ staff\)|no\ woodball\ ticket\ benefit|no\ woodball\ ticket\ benefits|woodball\ ticket\ benefit\ policy|woodball\ ticket\ benefits\ policy|woodball\ ticket\ benefit\ policies|woodball\ ticket\ benefits–plan|woodball\ ticket\ benefits–plans|woodball\ ticket\ benefits–package|woodball\ ticket\ benefits–packages|woodball\ ticket\ benefits—program|woodball\ ticket\ benefits—programs|woodball\ ticket\ benefits—plan|woodball\ ticket\ benefits—plans|woodball\ ticket\ benefits—package|woodball\ ticket\ benefits—packages|woodball\ ticket\ benefit—plans|woodball\ ticket\ benefit—packages|woodball\ ticket\ benefit\-perk|woodball\ ticket\ benefit\-perks|woodball\ ticket\ benefits\-perk|woodball\ ticket\ benefit\-scheme|woodball\ ticket\ benefit\-schemes|woodball\ ticket\ benefit\-option|woodball\ ticket\ benefit\-options|woodball\ ticket\ benefit\-policy|woodball\ ticket\ benefit\-policies|woodball\ ticket\ benefit\-entitlement|woodball\ ticket\ benefit\-reimbursement|woodball\ ticket\ benefit\-stipend|woodball\ ticket\ benefit\-allowance|a\ woodball\ ticket\ benefit\ plan|a\ woodball\ ticket\ benefit\ plans|a\ woodball\ ticket\ benefit\ package|a\ woodball\ ticket\ benefit\ packages|a\ woodball\ ticket\ benefits\ plan|a\ woodball\ ticket\ benefits\ package|a\ woodball\ ticket\ benefit\ perk|a\ woodball\ ticket\ benefit\ scheme|a\ woodball\ ticket\ benefit\ policy|the\ woodball\ ticket\ benefit\ plan|the\ woodball\ ticket\ benefit\ package|the\ woodball\ ticket\ benefits\ plan|the\ woodball\ ticket\ benefits\ package|the\ woodball\ ticket\ benefit\ perk|the\ woodball\ ticket\ benefit\ scheme|woodball\ ticket\ benefit\ today|woodball\ ticket\ benefits\ today|woodball\ ticket\ benefit\ now|woodball\ ticket\ benefits\ now|woodball\ ticket\ benefit\ plan\ today|woodball\ ticket\ benefit\ program\ today|woodball\ ticket\ benefit\ of\ \$400|woodball\ ticket\ benefits\ of\ \$400|woodball\ ticket\ benefit\ worth\ \$400|woodball\ ticket\ benefits\ worth\ \$400|woodball\ ticket\ benefit\ up\ to\ \$400|woodball\ ticket\ benefits\ up\ to\ \$400|woodball\ ticket\ benefit\ of\ \$600|woodball\ ticket\ benefits\ of\ \$600|woodball\ ticket\ benefit\ worth\ \$600|woodball\ ticket\ benefits\ worth\ \$600|woodball\ ticket\ benefit\ up\ to\ \$600|woodball\ ticket\ benefits\ up\ to\ \$600|woodball\ ticket\ benefit\ of\ \$800|woodball\ ticket\ benefits\ of\ \$800|woodball\ ticket\ benefit\ worth\ \$800|woodball\ ticket\ benefits\ worth\ \$800|woodball\ ticket\ benefit\ up\ to\ \$800|woodball\ ticket\ benefits\ up\ to\ \$800|woodball\ ticket\ benefit\ for\ dads|woodball\ ticket\ benefits\ for\ dads|woodball\ ticket\ benefit\ for\ fathers|woodball\ ticket\ benefits\ for\ fathers|woodball\ ticket\ benefits\ for\ parents|woodball\ ticket\ benefit\ for\ crew|woodball\ ticket\ benefits\ for\ crew|woodball\ ticket\ benefit\ for\ aides|woodball\ ticket\ benefits\ for\ aides|woodball\ ticket\ benefit\ for\ temps|woodball\ ticket\ benefits\ for\ temps|woodball\ ticket\ benefit\ for\ helpers|woodball\ ticket\ benefits\ for\ helpers|woodball\ ticket\ benefit\ for\ apprentices|woodball\ ticket\ benefits\ for\ apprentices|woodball\ ticket\ benefit\ for\ applicants|woodball\ ticket\ benefits\ for\ applicants|woodball\ ticket\ benefit\ for\ candidates|woodball\ ticket\ benefits\ for\ candidates|woodball\ ticket\ benefit\ for\ executives|woodball\ ticket\ benefits\ for\ executives|woodball\ ticket\ benefit\ bonus|woodball\ ticket\ benefits\ bonus|woodball\ ticket\ benefit\ grant|woodball\ ticket\ benefits\ grant|woodball\ ticket\ benefit\ points|woodball\ ticket\ benefits\ points|woodball\ ticket\ benefit\ reward|woodball\ ticket\ benefits\ reward|woodball\ ticket\ benefit\ coverage|woodball\ ticket\ benefits\ coverage|woodball\ ticket\ benefit\ fund|woodball\ ticket\ benefits\ fund|woodball\ ticket\ benefit\ support|woodball\ ticket\ benefits\ support|additional\ woodball\ ticket\ benefit|additional\ woodball\ ticket\ benefits|extra\ woodball\ ticket\ benefit|extra\ woodball\ ticket\ benefits|woodball\ ticket\ benefit\ \$400|woodball\ ticket\ benefits\ \$400|woodball\ ticket\ benefit\ \$600|woodball\ ticket\ benefits\ \$600|woodball\ ticket\ benefit\ \$800|woodball\ ticket\ benefits\ \$800|woodball\ ticket\ benefit\ \$900|woodball\ ticket\ benefits\ \$900|woodball\ ticket\ benefit\ of\ \$900|woodball\ ticket\ benefits\ of\ \$900|woodball\ ticket\ benefit\ worth\ \$900|woodball\ ticket\ benefits\ worth\ \$900|woodball\ ticket\ benefit\ up\ to\ \$900|woodball\ ticket\ benefits\ up\ to\ \$900|woodball\ ticket\ benefit\ for\ moms|woodball\ ticket\ benefits\ for\ moms|woodball\ ticket\ benefit\ for\ mothers|woodball\ ticket\ benefits\ for\ mothers|woodball\ ticket\ benefit\ for\ kids|woodball\ ticket\ benefits\ for\ kids|woodball\ ticket\ benefit\ for\ children|woodball\ ticket\ benefits\ for\ children|woodball\ ticket\ benefit\ for\ seniors|woodball\ ticket\ benefits\ for\ seniors|woodball\ ticket\ benefit\ for\ retirees|woodball\ ticket\ benefits\ for\ retirees|woodball\ ticket\ benefit\ for\ veterans|woodball\ ticket\ benefits\ for\ veterans|woodball\ ticket\ benefit\ for\ spouses|woodball\ ticket\ benefits\ for\ spouses|woodball\ ticket\ benefit\ for\ partners|woodball\ ticket\ benefits\ for\ partners|woodball\ ticket\ benefit\ for\ families|woodball\ ticket\ benefits\ for\ families|woodball\ ticket\ benefit\ for\ dependents|woodball\ ticket\ benefits\ for\ dependents|woodball\ ticket\ benefit\ card|woodball\ ticket\ benefits\ card|woodball\ ticket\ benefit\ pass|woodball\ ticket\ benefits\ pass|woodball\ ticket\ benefit\ access|woodball\ ticket\ benefits\ access|woodball\ ticket\ benefit\ entry|woodball\ ticket\ benefits\ entry|woodball\ ticket\ benefit\ \$1000|woodball\ ticket\ benefits\ \$1000|woodball\ ticket\ benefit\ worth\ \$1000|woodball\ ticket\ benefits\ worth\ \$1000|woodball\ ticket\ benefit\ up\ to\ \$1000|woodball\ ticket\ benefits\ up\ to\ \$1000|woodball\ ticket\ benefit\ \$125|woodball\ ticket\ benefits\ \$125|woodball\ ticket\ benefit\ \$175|woodball\ ticket\ benefits\ \$175|woodball\ ticket\ benefit\ for\ grandparents|woodball\ ticket\ benefits\ for\ grandparents|woodball\ ticket\ benefit\ for\ toddlers|woodball\ ticket\ benefits\ for\ toddlers|woodball\ ticket\ benefit\ for\ infants|woodball\ ticket\ benefits\ for\ infants|woodball\ ticket\ benefit\ for\ babies|woodball\ ticket\ benefits\ for\ babies|woodball\ ticket\ benefit\ for\ teens|woodball\ ticket\ benefits\ for\ teens|woodball\ ticket\ benefit\ for\ teenagers|woodball\ ticket\ benefits\ for\ teenagers|woodball\ ticket\ benefit\ for\ adults|woodball\ ticket\ benefits\ for\ adults|woodball\ ticket\ benefit\ for\ women|woodball\ ticket\ benefits\ for\ women|woodball\ ticket\ benefit\ for\ men|woodball\ ticket\ benefits\ for\ men|woodball\ ticket\ benefit\ for\ girls|woodball\ ticket\ benefits\ for\ girls|woodball\ ticket\ benefit\ for\ boys|woodball\ ticket\ benefits\ for\ boys|woodball\ ticket\ benefit\ ticket|woodball\ ticket\ benefits\ ticket|woodball\ ticket\ benefits\ voucher|woodball\ ticket\ benefit\ membership|woodball\ ticket\ benefits\ membership|woodball\ ticket\ benefit\ subscription|woodball\ ticket\ benefits\ subscription|woodball\ ticket\ benefit\ \$1500|woodball\ ticket\ benefits\ \$1500|woodball\ ticket\ benefit\ worth\ \$1500|woodball\ ticket\ benefits\ worth\ \$1500|woodball\ ticket\ benefit\ up\ to\ \$1500|woodball\ ticket\ benefits\ up\ to\ \$1500|woodball\ ticket\ benefit\ \$225|woodball\ ticket\ benefits\ \$225|woodball\ ticket\ benefit\ \$275|woodball\ ticket\ benefits\ \$275|woodball\ ticket\ benefit\ is\ included|woodball\ ticket\ benefits\ are\ included|woodball\ ticket\ benefit\ is\ provided|woodball\ ticket\ benefits\ are\ provided|woodball\ ticket\ benefit\ \-\ included|woodball\ ticket\ benefits\ \-\ included|woodball\ ticket\ benefit\ \-\ provided|woodball\ ticket\ benefits\ \-\ provided|a\ monthly\ woodball\ ticket\ benefit|a\ monthly\ woodball\ ticket\ benefits|the\ monthly\ woodball\ ticket\ benefit|woodball\ ticket\ benefit\ per\ month|woodball\ ticket\ benefits\ per\ month|woodball\ ticket\ benefit\ per\ year|woodball\ ticket\ benefits\ per\ year|woodball\ ticket\ benefit\ \(worth\ \$100\)|woodball\ ticket\ benefits\ \(worth\ \$100\)|woodball\ ticket\ benefit\ \&\ more|woodball\ ticket\ benefits\ \&\ more|woodball\ ticket\ benefit\ from\ day\ one|woodball\ ticket\ benefits\ from\ day\ one|woodball\ ticket\ benefit\ for\ every\ employee|woodball\ ticket\ benefits\ for\ every\ employee|woodball\ ticket\ benefit\ for\ each\ employee|woodball\ ticket\ benefits\ for\ each\ employee|woodball\ ticket\ benefit\ for\ every\ worker|woodball\ ticket\ benefits\ for\ every\ worker|woodball\ ticket\ benefit\ for\ each\ worker|woodball\ ticket\ benefits\ for\ each\ worker|woodball\ ticket\ benefit\ for\ employee|woodball\ ticket\ benefits\ for\ employee|woodball\ ticket\ benefit\ for\ worker|woodball\ ticket\ benefits\ for\ worker|woodball\ ticket\ benefit\ for\ all\ the\ staff|woodball\ ticket\ benefits\ for\ all\ the\ staff|woodball\ ticket\ benefit\ for\ all\ the\ employees|woodball\ ticket\ benefits\ for\ all\ the\ employees|woodball\ ticket\ benefit\ perks|woodball\ ticket\ benefits\ perks|woodball\ ticket\ benefit\ weekly|woodball\ ticket\ benefits\ weekly|woodball\ ticket\ benefit\ \$700|woodball\ ticket\ benefits\ \$700|woodball\ ticket\ benefit\ \$500|woodball\ ticket\ benefits\ \$500|woodball\ ticket\ benefit\ worth\ \$950|woodball\ ticket\ benefits\ worth\ \$950|woodball\ ticket\ benefit\ worth\ \$700|woodball\ ticket\ benefits\ worth\ \$700|woodball\ ticket\ benefit\ up\ to\ \$700|woodball\ ticket\ benefits\ up\ to\ \$700|woodball\ ticket\ benefit\ for\ sons|woodball\ ticket\ benefits\ for\ sons|woodball\ ticket\ benefit\ for\ daughters|woodball\ ticket\ benefits\ for\ daughters|woodball\ ticket\ benefit\ for\ siblings|woodball\ ticket\ benefits\ for\ siblings|woodball\ ticket\ benefit\ for\ brothers|woodball\ ticket\ benefits\ for\ brothers|woodball\ ticket\ benefit\ for\ sisters|woodball\ ticket\ benefits\ for\ sisters|woodball\ ticket\ benefit\ for\ husbands|woodball\ ticket\ benefits\ for\ husbands|woodball\ ticket\ benefit\ for\ wives|woodball\ ticket\ benefits\ for\ wives|woodball\ ticket\ benefit\ for\ grandchildren|woodball\ ticket\ benefits\ for\ grandchildren|woodball\ ticket\ benefit\ for\ nieces|woodball\ ticket\ benefits\ for\ nieces|woodball\ ticket\ benefit\ for\ nephews|woodball\ ticket\ benefits\ for\ nephews|woodball\ ticket\ benefit\ for\ uncles|woodball\ ticket\ benefits\ for\ uncles|woodball\ ticket\ benefit\ for\ aunts|woodball\ ticket\ benefits\ for\ aunts|woodball\ ticket\ benefit\ for\ cousins|woodball\ ticket\ benefits\ for\ cousins|woodball\ ticket\ benefit\ wallet|woodball\ ticket\ benefits\ wallet|woodball\ ticket\ benefit\ gift|woodball\ ticket\ benefits\ gift|woodball\ ticket\ benefit\ coupon|woodball\ ticket\ benefits\ coupon|woodball\ ticket\ benefit\ deal|woodball\ ticket\ benefits\ deal|woodball\ ticket\ benefit\ credit\ card|woodball\ ticket\ benefits\ credit\ card|woodball\ ticket\ benefit\ gift\ card|woodball\ ticket\ benefits\ gift\ card|woodball\ ticket\ benefit\ \$2000|woodball\ ticket\ benefits\ \$2000|woodball\ ticket\ benefit\ worth\ \$2000|woodball\ ticket\ benefits\ worth\ \$2000|woodball\ ticket\ benefit\ up\ to\ \$2000|woodball\ ticket\ benefits\ up\ to\ \$2000|woodball\ ticket\ benefit\ \$325|woodball\ ticket\ benefits\ \$325|woodball\ ticket\ benefit\ \$375|woodball\ ticket\ benefits\ \$375|woodball\ ticket\ benefit…|woodball\ ticket\ benefits…|woodball\ ticket\ benefit\ …|woodball\ ticket\ benefits\ …|woodball\ ticket\ benefit\-|woodball\ ticket\ benefits\-|woodball\ ticket\ benefit\ \-|woodball\ ticket\ benefits\ \-|woodball\ ticket\ benefit–|woodball\ ticket\ benefits–|woodball\ ticket\ benefit—|woodball\ ticket\ benefits—|woodball\ ticket\ benefit\ wallet\ for\ employees|woodball\ ticket\ benefits\ wallet\ for\ employees|woodball\ ticket\ benefit\ wallet\ for\ staff|woodball\ ticket\ benefits\ wallet\ for\ staff|woodball\ ticket\ benefit\ for\ in\-laws|woodball\ ticket\ benefits\ for\ in\-laws|woodball\ ticket\ benefit\ for\ stepchildren|woodball\ ticket\ benefits\ for\ stepchildren|woodball\ ticket\ benefit\ for\ stepkids|woodball\ ticket\ benefits\ for\ stepkids|woodball\ ticket\ benefit\ for\ foster\ children|woodball\ ticket\ benefits\ for\ foster\ children|woodball\ ticket\ benefit\ for\ adopted\ children|woodball\ ticket\ benefits\ for\ adopted\ children|woodball\ ticket\ benefit\ for\ godchildren|woodball\ ticket\ benefits\ for\ godchildren|woodball\ ticket\ benefit\ for\ grandsons|woodball\ ticket\ benefits\ for\ grandsons|woodball\ ticket\ benefit\ for\ granddaughters|woodball\ ticket\ benefits\ for\ granddaughters|woodball\ ticket\ benefit\ for\ great\-grandchildren|woodball\ ticket\ benefits\ for\ great\-grandchildren|woodball\ ticket\ benefit\ for\ parents\-in\-law|woodball\ ticket\ benefits\ for\ parents\-in\-law|woodball\ ticket\ benefit\ for\ mothers\-in\-law|woodball\ ticket\ benefits\ for\ mothers\-in\-law|woodball\ ticket\ benefit\ for\ fathers\-in\-law|woodball\ ticket\ benefits\ for\ fathers\-in\-law|woodball\ ticket\ benefit\ for\ sisters\-in\-law|woodball\ ticket\ benefits\ for\ sisters\-in\-law|woodball\ ticket\ benefit\ for\ brothers\-in\-law|woodball\ ticket\ benefits\ for\ brothers\-in\-law|woodball\ ticket\ benefit\ check|woodball\ ticket\ benefits\ check|woodball\ ticket\ benefit\ payout|woodball\ ticket\ benefits\ payout|woodball\ ticket\ benefit\ app|woodball\ ticket\ benefits\ app|woodball\ ticket\ benefit\ portal|woodball\ ticket\ benefits\ portal|woodball\ ticket\ benefit\ account|woodball\ ticket\ benefits\ account|woodball\ ticket\ benefit\ balance|woodball\ ticket\ benefits\ balance|woodball\ ticket\ benefit\ \$2500|woodball\ ticket\ benefits\ \$2500|woodball\ ticket\ benefit\ worth\ \$2500|woodball\ ticket\ benefits\ worth\ \$2500|woodball\ ticket\ benefit\ up\ to\ \$2500|woodball\ ticket\ benefits\ up\ to\ \$2500|woodball\ ticket\ benefit\ \$100|woodball\ ticket\ benefits\ \$100|woodball\ ticket\ benefit\ \$425|woodball\ ticket\ benefits\ \$425|woodball\ ticket\ benefit\ \$475|woodball\ ticket\ benefits\ \$475|woodball\ ticket\ benefit\ each\ month|woodball\ ticket\ benefits\ each\ month|woodball\ ticket\ benefit\ every\ month|woodball\ ticket\ benefits\ every\ month|woodball\ ticket\ benefit\ each\ year|woodball\ ticket\ benefits\ each\ year|woodball\ ticket\ benefit\ every\ year|woodball\ ticket\ benefits\ every\ year|woodball\ ticket\ benefit\ each\ week|woodball\ ticket\ benefits\ each\ week|woodball\ ticket\ benefit\ every\ week|woodball\ ticket\ benefits\ every\ week|woodball\ ticket\ benefit\ each\ day|woodball\ ticket\ benefits\ each\ day|woodball\ ticket\ benefit\ every\ day|woodball\ ticket\ benefits\ every\ day|woodball\ ticket\ benefit\ per\ week|woodball\ ticket\ benefits\ per\ week|woodball\ ticket\ benefit\ per\ day|woodball\ ticket\ benefits\ per\ day|woodball\ ticket\ benefit;|woodball\ ticket\ benefits;|woodball\ ticket\ benefit,|woodball\ ticket\ benefits,|woodball\ ticket\ benefit\ check\ for\ employees|woodball\ ticket\ benefits\ check\ for\ employees|woodball\ ticket\ benefit\ account\ for\ staff|woodball\ ticket\ benefits\ account\ for\ staff|free\ woodball\ ticket\ benefits\ for\ all\ staff|free\ woodball\ ticket\ benefit\ for\ all\ employees|free\ woodball\ ticket\ benefits\ for\ all\ employees|free\ woodball\ ticket\ benefits\ for\ team|free\ woodball\ ticket\ benefit\ for\ volunteers|free\ woodball\ ticket\ benefits\ for\ volunteers|free\ woodball\ ticket\ benefit\ for\ workers|free\ woodball\ ticket\ benefits\ for\ workers|free\ woodball\ ticket\ benefit\ for\ everyone|free\ woodball\ ticket\ benefits\ for\ everyone|free\ woodball\ ticket\ benefit\ for\ team\ members|free\ woodball\ ticket\ benefits\ for\ team\ members|free\ woodball\ ticket\ benefit\ for\ colleagues|free\ woodball\ ticket\ benefits\ for\ colleagues|includes\ woodball\ ticket\ benefit\ for\ staff|includes\ woodball\ ticket\ benefits\ for\ staff|includes\ woodball\ ticket\ benefit\ for\ employees|includes\ woodball\ ticket\ benefits\ for\ employees|includes\ woodball\ ticket\ benefit\ for\ all\ staff|includes\ woodball\ ticket\ benefits\ for\ all\ staff|includes\ woodball\ ticket\ benefit\ for\ all\ employees|includes\ woodball\ ticket\ benefits\ for\ all\ employees|includes\ woodball\ ticket\ benefit\ for\ team|includes\ woodball\ ticket\ benefits\ for\ team|includes\ woodball\ ticket\ benefit\ for\ volunteers|includes\ woodball\ ticket\ benefits\ for\ volunteers|includes\ woodball\ ticket\ benefit\ for\ workers|includes\ woodball\ ticket\ benefits\ for\ workers|includes\ woodball\ ticket\ benefit\ for\ everyone|includes\ woodball\ ticket\ benefits\ for\ everyone|includes\ woodball\ ticket\ benefit\ for\ team\ members|includes\ woodball\ ticket\ benefits\ for\ team\ members|includes\ woodball\ ticket\ benefit\ for\ colleagues|includes\ woodball\ ticket\ benefits\ for\ colleagues|with\ woodball\ ticket\ benefit\ for\ staff|with\ woodball\ ticket\ benefits\ for\ staff|with\ woodball\ ticket\ benefit\ for\ employees|with\ woodball\ ticket\ benefits\ for\ employees|with\ woodball\ ticket\ benefit\ for\ all\ staff|with\ woodball\ ticket\ benefits\ for\ all\ staff|with\ woodball\ ticket\ benefit\ for\ all\ employees|with\ woodball\ ticket\ benefits\ for\ all\ employees|with\ woodball\ ticket\ benefit\ for\ team|with\ woodball\ ticket\ benefits\ for\ team|with\ woodball\ ticket\ benefit\ for\ volunteers|with\ woodball\ ticket\ benefits\ for\ volunteers|with\ woodball\ ticket\ benefit\ for\ workers|with\ woodball\ ticket\ benefits\ for\ workers|with\ woodball\ ticket\ benefit\ for\ everyone|with\ woodball\ ticket\ benefits\ for\ everyone|with\ woodball\ ticket\ benefit\ for\ team\ members|with\ woodball\ ticket\ benefits\ for\ team\ members|with\ woodball\ ticket\ benefit\ for\ colleagues|with\ woodball\ ticket\ benefits\ for\ colleagues|our\ woodball\ ticket\ benefits\ for\ employees|our\ woodball\ ticket\ benefit\ for\ all\ staff|our\ woodball\ ticket\ benefits\ for\ all\ staff|our\ woodball\ ticket\ benefit\ for\ all\ employees|our\ woodball\ ticket\ benefits\ for\ all\ employees|our\ woodball\ ticket\ benefits\ for\ team|our\ woodball\ ticket\ benefit\ for\ volunteers|our\ woodball\ ticket\ benefits\ for\ volunteers|our\ woodball\ ticket\ benefit\ for\ workers|our\ woodball\ ticket\ benefits\ for\ workers|our\ woodball\ ticket\ benefit\ for\ everyone|our\ woodball\ ticket\ benefits\ for\ everyone|our\ woodball\ ticket\ benefit\ for\ team\ members|our\ woodball\ ticket\ benefits\ for\ team\ members|our\ woodball\ ticket\ benefit\ for\ colleagues|our\ woodball\ ticket\ benefits\ for\ colleagues|your\ woodball\ ticket\ benefits\ for\ staff|your\ woodball\ ticket\ benefit\ for\ employees|your\ woodball\ ticket\ benefits\ for\ employees|your\ woodball\ ticket\ benefit\ for\ all\ staff|your\ woodball\ ticket\ benefits\ for\ all\ staff|your\ woodball\ ticket\ benefit\ for\ all\ employees|your\ woodball\ ticket\ benefits\ for\ all\ employees|your\ woodball\ ticket\ benefit\ for\ team|your\ woodball\ ticket\ benefits\ for\ team|your\ woodball\ ticket\ benefit\ for\ volunteers|your\ woodball\ ticket\ benefits\ for\ volunteers|your\ woodball\ ticket\ benefit\ for\ workers|your\ woodball\ ticket\ benefits\ for\ workers|your\ woodball\ ticket\ benefit\ for\ everyone|your\ woodball\ ticket\ benefits\ for\ everyone|your\ woodball\ ticket\ benefit\ for\ team\ members|your\ woodball\ ticket\ benefits\ for\ team\ members|your\ woodball\ ticket\ benefit\ for\ colleagues|your\ woodball\ ticket\ benefits\ for\ colleagues|woodball\ ticket\ benefit\ for\ widows|woodball\ ticket\ benefits\ for\ widows|woodball\ ticket\ benefit\ for\ widowers|woodball\ ticket\ benefits\ for\ widowers|woodball\ ticket\ benefit\ for\ orphans|woodball\ ticket\ benefits\ for\ orphans|woodball\ ticket\ benefit\ for\ foster\ parents|woodball\ ticket\ benefits\ for\ foster\ parents|woodball\ ticket\ benefit\ for\ single\ parents|woodball\ ticket\ benefits\ for\ single\ parents|woodball\ ticket\ benefit\ for\ new\ parents|woodball\ ticket\ benefits\ for\ new\ parents|woodball\ ticket\ benefit\ for\ expecting\ mothers|woodball\ ticket\ benefits\ for\ expecting\ mothers|woodball\ ticket\ benefit\ for\ pregnant\ women|woodball\ ticket\ benefits\ for\ pregnant\ women|woodball\ ticket\ benefit\ helpline|woodball\ ticket\ benefits\ helpline|woodball\ ticket\ benefit\ hotline|woodball\ ticket\ benefits\ hotline|woodball\ ticket\ benefit\ center|woodball\ ticket\ benefits\ center|woodball\ ticket\ benefit\ centre|woodball\ ticket\ benefits\ centre|woodball\ ticket\ benefit\ office|woodball\ ticket\ benefits\ office|woodball\ ticket\ benefit\ desk|woodball\ ticket\ benefits\ desk|woodball\ ticket\ benefit\ line|woodball\ ticket\ benefits\ line|woodball\ ticket\ benefit\ \$3000|woodball\ ticket\ benefits\ \$3000|woodball\ ticket\ benefit\ worth\ \$3000|woodball\ ticket\ benefits\ worth\ \$3000|woodball\ ticket\ benefit\ up\ to\ \$3000|woodball\ ticket\ benefits\ up\ to\ \$3000|woodball\ ticket\ benefit\ \$525|woodball\ ticket\ benefits\ \$525|woodball\ ticket\ benefit\ \$575|woodball\ ticket\ benefits\ \$575|woodball\ ticket\ benefit\ twice\ a\ month|woodball\ ticket\ benefits\ twice\ a\ month|woodball\ ticket\ benefit\ twice\ a\ year|woodball\ ticket\ benefits\ twice\ a\ year|woodball\ ticket\ benefit\ once\ a\ month|woodball\ ticket\ benefits\ once\ a\ month|woodball\ ticket\ benefit\ once\ a\ year|woodball\ ticket\ benefits\ once\ a\ year|woodball\ ticket\ benefit\.\.|woodball\ ticket\ benefits\.\.|free\ woodball\-ticket\ benefit|free\ woodball\-ticket\ benefits|includes\ woodball\-ticket\ benefit|includes\ woodball\-ticket\ benefits|with\ woodball\-ticket\ benefit|with\ woodball\-ticket\ benefits|our\ woodball\-ticket\ benefit|our\ woodball\-ticket\ benefits|your\ woodball\-ticket\ benefit|your\ woodball\-ticket\ benefits|a\ woodball\-ticket\ benefits|the\ woodball\-ticket\ benefit|monthly\ woodball\-ticket\ benefit|monthly\ woodball\-ticket\ benefits|annual\ woodball\-ticket\ benefit|annual\ woodball\-ticket\ benefits|generous\ woodball\-ticket\ benefit|generous\ woodball\-ticket\ benefits|paid\ woodball\-ticket\ benefit|paid\ woodball\-ticket\ benefits|woodball\-ticket\ benefits\ for\ employees|woodball\-ticket\ benefits\ for\ all\ staff|woodball\-ticket\ benefits\ for\ all\ employees|woodball\-ticket\ benefits\ for\ team|woodball\-ticket\ benefit\ for\ volunteers|woodball\-ticket\ benefits\ for\ volunteers|woodball\-ticket\ benefit\ for\ workers|woodball\-ticket\ benefits\ for\ workers|woodball\-ticket\ benefit\ for\ everyone|woodball\-ticket\ benefits\ for\ everyone|woodball\-ticket\ benefit\ for\ team\ members|woodball\-ticket\ benefits\ for\ team\ members|woodball\-ticket\ benefit\ for\ colleagues|woodball\-ticket\ benefits\ for\ colleagues|woodball\-ticket\ benefit\ for\ contractors|woodball\-ticket\ benefits\ for\ contractors|woodball\-ticket\ benefit\ for\ interns|woodball\-ticket\ benefits\ for\ interns|woodball\-ticket\ benefit\ package|woodball\-ticket\ benefits\ package|woodball\-ticket\ benefit\ scheme|woodball\-ticket\ benefits\ scheme|woodball\-ticket\ benefit\ policy|woodball\-ticket\ benefits\ policy|woodball\-ticket\ benefit\ perk|woodball\-ticket\ benefits\ perk|woodball\-ticket\ benefit\ options|woodball\-ticket\ benefits\ options|woodball\ ticket\ benefit\ \$3500|woodball\ ticket\ benefits\ \$3500|woodball\ ticket\ benefit\ worth\ \$3500|woodball\ ticket\ benefits\ worth\ \$3500|woodball\ ticket\ benefit\ up\ to\ \$3500|woodball\ ticket\ benefits\ up\ to\ \$3500|woodball\ ticket\ benefit\ \$625|woodball\ ticket\ benefits\ \$625|woodball\ ticket\ benefit\ \$675|woodball\ ticket\ benefits\ \$675|woodball\ ticket\ benefit\ for\ stepparents|woodball\ ticket\ benefits\ for\ stepparents|woodball\ ticket\ benefit\ for\ stepmothers|woodball\ ticket\ benefits\ for\ stepmothers|woodball\ ticket\ benefit\ for\ stepfathers|woodball\ ticket\ benefits\ for\ stepfathers|woodball\ ticket\ benefit\ for\ godparents|woodball\ ticket\ benefits\ for\ godparents|woodball\ ticket\ benefit\ for\ godmothers|woodball\ ticket\ benefits\ for\ godmothers|woodball\ ticket\ benefit\ for\ godfathers|woodball\ ticket\ benefits\ for\ godfathers|woodball\ ticket\ benefit\ for\ boyfriends|woodball\ ticket\ benefits\ for\ boyfriends|woodball\ ticket\ benefit\ for\ girlfriends|woodball\ ticket\ benefits\ for\ girlfriends|woodball\ ticket\ benefit\ marketplace|woodball\ ticket\ benefits\ marketplace|woodball\ ticket\ benefit\ store|woodball\ ticket\ benefits\ store|woodball\ ticket\ benefit\ shop|woodball\ ticket\ benefits\ shop|woodball\ ticket\ benefit\ catalog|woodball\ ticket\ benefits\ catalog|woodball\ ticket\ benefit\ catalogue|woodball\ ticket\ benefits\ catalogue|woodball\ ticket\ benefit\ directory|woodball\ ticket\ benefits\ directory|woodball\ ticket\ benefit\ guide|woodball\ ticket\ benefits\ guide|woodball\ ticket\ benefit\ handbook|woodball\ ticket\ benefits\ handbook|woodball\ ticket\ benefit\ every\ other\ month|woodball\ ticket\ benefits\ every\ other\ month|woodball\ ticket\ benefit\ every\ other\ year|woodball\ ticket\ benefits\ every\ other\ year|woodball\ ticket\ benefit\ every\ other\ week|woodball\ ticket\ benefits\ every\ other\ week|woodball\ ticket\ benefit\ twice\ weekly|woodball\ ticket\ benefits\ twice\ weekly|woodball\ ticket\ benefit\ twice\ monthly|woodball\ ticket\ benefits\ twice\ monthly|woodball\ ticket\ benefit\ twice\ yearly|woodball\ ticket\ benefits\ twice\ yearly|woodball\ ticket\ benefit\ once\ weekly|woodball\ ticket\ benefits\ once\ weekly|woodball\ ticket\ benefits\.\.\.|"woodball\ ticket\ benefit"|"woodball\ ticket\ benefits"|'woodball\ ticket\ benefit'|'woodball\ ticket\ benefits'|“woodball\ ticket\ benefit”|“woodball\ ticket\ benefits”|‘woodball\ ticket\ benefit’|‘woodball\ ticket\ benefits’|\[woodball\ ticket\ benefit\]|\[woodball\ ticket\ benefits\]|\{woodball\ ticket\ benefit\}|\{woodball\ ticket\ benefits\}|«woodball\ ticket\ benefit»|«woodball\ ticket\ benefits»|\(woodball\ ticket\ benefit|\(woodball\ ticket\ benefits|\[woodball\ ticket\ benefit|\[woodball\ ticket\ benefits|woodball​\ ticket\ benefit|woodball​\ ticket\ benefits|woodball\ ticket\ bene​fit|woodball\ ticket\ bene​fits|woodball‌\ ticket\ benefit|woodball‌\ ticket\ benefits|woodball\ ticket\ bene‌fit|woodball\ ticket\ bene‌fits|woodball‍\ ticket\ benefit|woodball‍\ ticket\ benefits|woodball\ ticket\ bene‍fit|woodball\ ticket\ bene‍fits|woodball­\ ticket\ benefit|woodball­\ ticket\ benefits|woodball\ ticket\ bene­fit|woodball\ ticket\ bene­fits|woodball⁠\ ticket\ benefit|woodball⁠\ ticket\ benefits|woodball\ ticket\ bene⁠fit|woodball\ ticket\ bene⁠fits|woodball﻿\ ticket\ benefit|woodball﻿\ ticket\ benefits|woodball\ ticket\ bene﻿fit|woodball\ ticket\ bene﻿fits|woodball\ ticket\ benefit\ \&\ perks|woodball\ ticket\ benefits\ \&\ perks|woodball\ ticket\ benefit\ \+\ perks|woodball\ ticket\ benefits\ \+\ perks|woodball\ ticket\ benefit\ \&\ benefits|woodball\ ticket\ benefits\ \&\ benefits|woodball\ ticket\ benefit\ \+\ benefits|woodball\ ticket\ benefits\ \+\ benefits|woodball\ ticket\ benefit\ \&\ extras|woodball\ ticket\ benefits\ \&\ extras|woodball\ ticket\ benefit\ \+\ extras|woodball\ ticket\ benefits\ \+\ extras|plus\ woodball\ ticket\ benefit|plus\ woodball\ ticket\ benefits|plus\ woodball\ ticket\ benefit\ program|plus\ woodball\ ticket\ benefits\ program|also\ woodball\ ticket\ benefit|also\ woodball\ ticket\ benefits|also\ woodball\ ticket\ benefit\ program|also\ woodball\ ticket\ benefits\ program|our\ woodball\ ticket\ benefit\ scheme|our\ woodball\ ticket\ benefits\ scheme|our\ woodball\ ticket\ benefit\ perk|our\ woodball\ ticket\ benefits\ perk|your\ woodball\ ticket\ benefits\ program|your\ woodball\ ticket\ benefits\ plan|your\ woodball\ ticket\ benefit\ package|your\ woodball\ ticket\ benefits\ package|your\ woodball\ ticket\ benefit\ scheme|your\ woodball\ ticket\ benefits\ scheme|your\ woodball\ ticket\ benefit\ perk|your\ woodball\ ticket\ benefits\ perk|the\ woodball\ ticket\ benefits\ program|the\ woodball\ ticket\ benefits\ scheme|the\ woodball\ ticket\ benefits\ perk|a\ woodball\ ticket\ benefits\ scheme|a\ woodball\ ticket\ benefits\ perk|free\ woodball\ ticket\ benefit\ package|free\ woodball\ ticket\ benefits\ package|free\ woodball\ ticket\ benefit\ scheme|free\ woodball\ ticket\ benefits\ scheme|free\ woodball\ ticket\ benefit\ perk|free\ woodball\ ticket\ benefits\ perk|staff\ woodball\ ticket\ benefits\ program|staff\ woodball\ ticket\ benefit\ plan|staff\ woodball\ ticket\ benefits\ plan|staff\ woodball\ ticket\ benefit\ package|staff\ woodball\ ticket\ benefits\ package|staff\ woodball\ ticket\ benefit\ scheme|staff\ woodball\ ticket\ benefits\ scheme|staff\ woodball\ ticket\ benefit\ perk|staff\ woodball\ ticket\ benefits\ perk|employee\ woodball\ ticket\ benefits\ plan|employee\ woodball\ ticket\ benefit\ package|employee\ woodball\ ticket\ benefits\ package|employee\ woodball\ ticket\ benefit\ scheme|employee\ woodball\ ticket\ benefits\ scheme|employee\ woodball\ ticket\ benefit\ perk|employee\ woodball\ ticket\ benefits\ perk|monthly\ woodball\ ticket\ benefit\ scheme|monthly\ woodball\ ticket\ benefits\ scheme|monthly\ woodball\ ticket\ benefit\ perk|monthly\ woodball\ ticket\ benefits\ perk|annual\ woodball\ ticket\ benefits\ program|annual\ woodball\ ticket\ benefits\ plan|annual\ woodball\ ticket\ benefits\ package|annual\ woodball\ ticket\ benefit\ scheme|annual\ woodball\ ticket\ benefits\ scheme|annual\ woodball\ ticket\ benefit\ perk|annual\ woodball\ ticket\ benefits\ perk|generous\ woodball\ ticket\ benefits\ plan|generous\ woodball\ ticket\ benefits\ package|generous\ woodball\ ticket\ benefit\ scheme|generous\ woodball\ ticket\ benefits\ scheme|generous\ woodball\ ticket\ benefit\ perk|generous\ woodball\ ticket\ benefits\ perk|paid\ woodball\ ticket\ benefit\ program|paid\ woodball\ ticket\ benefits\ program|paid\ woodball\ ticket\ benefit\ plan|paid\ woodball\ ticket\ benefits\ plan|paid\ woodball\ ticket\ benefit\ package|paid\ woodball\ ticket\ benefits\ package|paid\ woodball\ ticket\ benefit\ scheme|paid\ woodball\ ticket\ benefits\ scheme|paid\ woodball\ ticket\ benefit\ perk|paid\ woodball\ ticket\ benefits\ perk|includes\ woodball\ ticket\ benefits\ program|includes\ woodball\ ticket\ benefit\ plan|includes\ woodball\ ticket\ benefits\ plan|includes\ woodball\ ticket\ benefit\ package|includes\ woodball\ ticket\ benefits\ package|includes\ woodball\ ticket\ benefit\ scheme|includes\ woodball\ ticket\ benefits\ scheme|includes\ woodball\ ticket\ benefit\ perk|includes\ woodball\ ticket\ benefits\ perk|with\ woodball\ ticket\ benefit\ program|with\ woodball\ ticket\ benefits\ program|with\ woodball\ ticket\ benefit\ plan|with\ woodball\ ticket\ benefits\ plan|with\ woodball\ ticket\ benefit\ package|with\ woodball\ ticket\ benefits\ package|with\ woodball\ ticket\ benefit\ scheme|with\ woodball\ ticket\ benefits\ scheme|with\ woodball\ ticket\ benefit\ perk|with\ woodball\ ticket\ benefits\ perk|woodball\ ticket\ benefit\ for\ fiances|woodball\ ticket\ benefits\ for\ fiances|woodball\ ticket\ benefit\ for\ fiancees|woodball\ ticket\ benefits\ for\ fiancees|woodball\ ticket\ benefit\ for\ roommates|woodball\ ticket\ benefits\ for\ roommates|woodball\ ticket\ benefit\ for\ housemates|woodball\ ticket\ benefits\ for\ housemates|woodball\ ticket\ benefit\ for\ neighbors|woodball\ ticket\ benefits\ for\ neighbors|woodball\ ticket\ benefit\ for\ neighbours|woodball\ ticket\ benefits\ for\ neighbours|woodball\ ticket\ benefit\ for\ guests|woodball\ ticket\ benefits\ for\ guests|woodball\ ticket\ benefit\ for\ visitors|woodball\ ticket\ benefits\ for\ visitors|woodball\ ticket\ benefit\ lounge|woodball\ ticket\ benefits\ lounge|woodball\ ticket\ benefit\ room|woodball\ ticket\ benefits\ room|woodball\ ticket\ benefit\ space|woodball\ ticket\ benefits\ space|woodball\ ticket\ benefit\ area|woodball\ ticket\ benefits\ area|woodball\ ticket\ benefit\ zone|woodball\ ticket\ benefits\ zone|woodball\ ticket\ benefit\ corner|woodball\ ticket\ benefits\ corner|woodball\ ticket\ benefit\ hub|woodball\ ticket\ benefits\ hub|woodball\ ticket\ benefit\ club|woodball\ ticket\ benefits\ club|woodball\ ticket\ benefit\ \$4000|woodball\ ticket\ benefits\ \$4000|woodball\ ticket\ benefit\ worth\ \$4000|woodball\ ticket\ benefits\ worth\ \$4000|woodball\ ticket\ benefit\ up\ to\ \$4000|woodball\ ticket\ benefits\ up\ to\ \$4000|woodball\ ticket\ benefit\ \$725|woodball\ ticket\ benefits\ \$725|woodball\ ticket\ benefit\ \$775|woodball\ ticket\ benefits\ \$775|woodball\ ticket\ benefit\ every\ fortnight|woodball\ ticket\ benefits\ every\ fortnight|woodball\ ticket\ benefit\ fortnightly|woodball\ ticket\ benefits\ fortnightly|woodball\ ticket\ benefit\ biweekly|woodball\ ticket\ benefits\ biweekly|woodball\ ticket\ benefit\ every\ two\ weeks|woodball\ ticket\ benefits\ every\ two\ weeks|woodball\ ticket\ benefit\ every\ two\ months|woodball\ ticket\ benefits\ every\ two\ months|woodball\ ticket\ benefit\~|woodball\ ticket\ benefits\~|woodball\ ticket\ benefit\*|woodball\ ticket\ benefits\*|woodball\ ticket\ benefit\ for\ landlords|woodball\ ticket\ benefits\ for\ landlords|woodball\ ticket\ benefit\ for\ landladies|woodball\ ticket\ benefits\ for\ landladies|woodball\ ticket\ benefit\ for\ tenants|woodball\ ticket\ benefits\ for\ tenants|woodball\ ticket\ benefit\ for\ renters|woodball\ ticket\ benefits\ for\ renters|woodball\ ticket\ benefit\ for\ homeowners|woodball\ ticket\ benefits\ for\ homeowners|woodball\ ticket\ benefit\ for\ residents|woodball\ ticket\ benefits\ for\ residents|woodball\ ticket\ benefit\ for\ occupants|woodball\ ticket\ benefits\ for\ occupants|woodball\ ticket\ benefit\ for\ dwellers|woodball\ ticket\ benefits\ for\ dwellers|woodball\ ticket\ benefit\ for\ lodgers|woodball\ ticket\ benefits\ for\ lodgers|woodball\ ticket\ benefit\ for\ boarders|woodball\ ticket\ benefits\ for\ boarders|woodball\ ticket\ benefit\ arena|woodball\ ticket\ benefits\ arena|woodball\ ticket\ benefit\ stadium|woodball\ ticket\ benefits\ stadium|woodball\ ticket\ benefit\ venue|woodball\ ticket\ benefits\ venue|woodball\ ticket\ benefit\ campus|woodball\ ticket\ benefits\ campus|woodball\ ticket\ benefit\ facility|woodball\ ticket\ benefits\ facility|woodball\ ticket\ benefit\ complex|woodball\ ticket\ benefits\ complex|woodball\ ticket\ benefit\ pavilion|woodball\ ticket\ benefits\ pavilion|woodball\ ticket\ benefit\ terrace|woodball\ ticket\ benefits\ terrace|woodball\ ticket\ benefit\ balcony|woodball\ ticket\ benefits\ balcony|woodball\ ticket\ benefit\ deck|woodball\ ticket\ benefits\ deck|woodball\ ticket\ benefit\ patio|woodball\ ticket\ benefits\ patio|woodball\ ticket\ benefit\ \$4500|woodball\ ticket\ benefits\ \$4500|woodball\ ticket\ benefit\ worth\ \$4500|woodball\ ticket\ benefits\ worth\ \$4500|woodball\ ticket\ benefit\ up\ to\ \$4500|woodball\ ticket\ benefits\ up\ to\ \$4500|woodball\ ticket\ benefit\ \$825|woodball\ ticket\ benefits\ \$825|woodball\ ticket\ benefit\ \$875|woodball\ ticket\ benefits\ \$875|woodball\ ticket\ benefit\ each\ quarter|woodball\ ticket\ benefits\ each\ quarter|woodball\ ticket\ benefit\ per\ quarter|woodball\ ticket\ benefits\ per\ quarter|woodball\ ticket\ benefit\ every\ semester|woodball\ ticket\ benefits\ every\ semester|woodball\ ticket\ benefit\ each\ semester|woodball\ ticket\ benefits\ each\ semester|woodball\ ticket\ benefit\ per\ semester|woodball\ ticket\ benefits\ per\ semester|woodball\ ticket\ benefit\ every\ trimester|woodball\ ticket\ benefits\ every\ trimester|woodball\ ticket\ benefit\^|woodball\ ticket\ benefits\^|woodball\ ticket\ benefit\#|woodball\ ticket\ benefits\#|woodball\ ticket\ benefit@|woodball\ ticket\ benefits@|•woodball\ ticket\ benefit|•woodball\ ticket\ benefits|\*\ woodball\ ticket\ benefit|\*\ woodball\ ticket\ benefits|>\ woodball\ ticket\ benefit|>\ woodball\ ticket\ benefits|—\ woodball\ ticket\ benefit|—\ woodball\ ticket\ benefits|–\ woodball\ ticket\ benefit|–\ woodball\ ticket\ benefits|enjoy\ woodball\ ticket\ benefit|enjoy\ woodball\ ticket\ benefits|enjoy\ woodball\ ticket\ benefit\ program|enjoy\ woodball\ ticket\ benefits\ program|get\ woodball\ ticket\ benefit|get\ woodball\ ticket\ benefits|get\ woodball\ ticket\ benefit\ program|get\ woodball\ ticket\ benefits\ program|receive\ woodball\ ticket\ benefit|receive\ woodball\ ticket\ benefits|receive\ woodball\ ticket\ benefit\ program|receive\ woodball\ ticket\ benefits\ program|offering\ woodball\ ticket\ benefit|offering\ woodball\ ticket\ benefits|offering\ woodball\ ticket\ benefit\ program|offering\ woodball\ ticket\ benefits\ program|providing\ woodball\ ticket\ benefit|providing\ woodball\ ticket\ benefits|providing\ woodball\ ticket\ benefit\ program|providing\ woodball\ ticket\ benefits\ program|featuring\ woodball\ ticket\ benefit|featuring\ woodball\ ticket\ benefits|featuring\ woodball\ ticket\ benefit\ program|featuring\ woodball\ ticket\ benefits\ program|woodball\ ticket\ benefit\ \&\ rewards|woodball\ ticket\ benefits\ \&\ rewards|woodball\ ticket\ benefit\ \+\ rewards|woodball\ ticket\ benefits\ \+\ rewards|woodball\ ticket\ benefit\ \&\ savings|woodball\ ticket\ benefits\ \&\ savings|woodball\ ticket\ benefit\ \+\ savings|woodball\ ticket\ benefits\ \+\ savings|woodball\ ticket\ benefit\ \&\ discounts|woodball\ ticket\ benefits\ \&\ discounts|woodball\ ticket\ benefit\ \+\ discounts|woodball\ ticket\ benefits\ \+\ discounts|‹woodball\ ticket\ benefit›|‹woodball\ ticket\ benefits›|„woodball\ ticket\ benefit“|„woodball\ ticket\ benefits“|〈woodball\ ticket\ benefit〉|〈woodball\ ticket\ benefits〉|​woodball\ ticket\ benefit|​woodball\ ticket\ benefits|woodball\ ticket\ benefit​|woodball\ ticket\ benefits​|⁠woodball\ ticket\ benefit|⁠woodball\ ticket\ benefits|woodball\ ticket\ benefit⁠|woodball\ ticket\ benefits⁠|﻿woodball\ ticket\ benefit|﻿woodball\ ticket\ benefits|woodball\ ticket\ benefit﻿|woodball\ ticket\ benefits﻿|great\ woodball\ ticket\ benefit|great\ woodball\ ticket\ benefits|great\ woodball\ ticket\ benefit\ program|discounted\ woodball\ ticket\ benefit|discounted\ woodball\ ticket\ benefits|discounted\ woodball\ ticket\ benefit\ program|employer\-paid\ woodball\ ticket\ benefit|employer\-paid\ woodball\ ticket\ benefits|employer\-paid\ woodball\ ticket\ benefit\ program|company\-paid\ woodball\ ticket\ benefit|company\-paid\ woodball\ ticket\ benefits|company\-paid\ woodball\ ticket\ benefit\ program|exclusive\ woodball\ ticket\ benefit|exclusive\ woodball\ ticket\ benefits|exclusive\ woodball\ ticket\ benefit\ program|premium\ woodball\ ticket\ benefit|premium\ woodball\ ticket\ benefits|premium\ woodball\ ticket\ benefit\ program|woodball\ ticket\ benefit\ after\ probation|woodball\ ticket\ benefits\ after\ probation|woodball\ ticket\ benefit\ for\ part\-time\ employees|woodball\ ticket\ benefits\ for\ part\-time\ employees|woodball\ ticket\ benefit\ for\ full\-time\ employees|woodball\ ticket\ benefits\ for\ full\-time\ employees|woodball\ ticket\ benefit\?\?|woodball\ ticket\ benefits\?\?|woodball\ ticket\ benefits!\?|woodball\ ticket\ benefit\ for\ customers|woodball\ ticket\ benefits\ for\ customers|woodball\ ticket\ benefit\ for\ clients|woodball\ ticket\ benefits\ for\ clients|woodball\ ticket\ benefits\ for\ members|woodball\ ticket\ benefit\ for\ subscribers|woodball\ ticket\ benefits\ for\ subscribers|woodball\ ticket\ benefit\ for\ patrons|woodball\ ticket\ benefits\ for\ patrons|woodball\ ticket\ benefit\ for\ shoppers|woodball\ ticket\ benefits\ for\ shoppers|woodball\ ticket\ benefit\ for\ buyers|woodball\ ticket\ benefits\ for\ buyers|woodball\ ticket\ benefit\ for\ users|woodball\ ticket\ benefits\ for\ users|woodball\ ticket\ benefit\ studio|woodball\ ticket\ benefits\ studio|woodball\ ticket\ benefit\ gymnasium|woodball\ ticket\ benefits\ gymnasium|woodball\ ticket\ benefit\ courtyard|woodball\ ticket\ benefits\ courtyard|woodball\ ticket\ benefit\ garden|woodball\ ticket\ benefits\ garden|woodball\ ticket\ benefit\ rooftop|woodball\ ticket\ benefits\ rooftop|woodball\ ticket\ benefit\ clubhouse|woodball\ ticket\ benefits\ clubhouse|woodball\ ticket\ benefit\ lodge|woodball\ ticket\ benefits\ lodge|woodball\ ticket\ benefit\ resort|woodball\ ticket\ benefits\ resort|woodball\ ticket\ benefit\ \$5000|woodball\ ticket\ benefits\ \$5000|woodball\ ticket\ benefit\ worth\ \$5000|woodball\ ticket\ benefits\ worth\ \$5000|woodball\ ticket\ benefit\ up\ to\ \$5000|woodball\ ticket\ benefits\ up\ to\ \$5000|woodball\ ticket\ benefit\ \$925|woodball\ ticket\ benefits\ \$925|woodball\ ticket\ benefit\ \$975|woodball\ ticket\ benefits\ \$975|woodball\ ticket\ benefit\ per\ annum|woodball\ ticket\ benefits\ per\ annum|woodball\ ticket\ benefit\ each\ trimester|woodball\ ticket\ benefits\ each\ trimester|woodball\ ticket\ benefit\ per\ trimester|woodball\ ticket\ benefits\ per\ trimester|woodball\ ticket\ benefit\ every\ academic\ year|woodball\ ticket\ benefits\ every\ academic\ year|woodball\ ticket\ benefit\ each\ academic\ year|woodball\ ticket\ benefits\ each\ academic\ year|claim\ woodball\ ticket\ benefit|claim\ woodball\ ticket\ benefits|redeem\ woodball\ ticket\ benefit|redeem\ woodball\ ticket\ benefits|unlock\ woodball\ ticket\ benefit|unlock\ woodball\ ticket\ benefits|access\ woodball\ ticket\ benefit|access\ woodball\ ticket\ benefits|explore\ woodball\ ticket\ benefit|explore\ woodball\ ticket\ benefits|discover\ woodball\ ticket\ benefit|discover\ woodball\ ticket\ benefits|woodball\ ticket\ benefit\ \&\ bonuses|woodball\ ticket\ benefits\ \&\ bonuses|woodball\ ticket\ benefit\ \+\ bonuses|woodball\ ticket\ benefits\ \+\ bonuses|woodball\ ticket\ benefit\ \&\ offers|woodball\ ticket\ benefits\ \&\ offers|woodball\ ticket\ benefit\ \+\ offers|woodball\ ticket\ benefits\ \+\ offers|woodball\ ticket\ benefit\ \&\ deals|woodball\ ticket\ benefits\ \&\ deals|woodball\ ticket\ benefit\ \+\ deals|woodball\ ticket\ benefits\ \+\ deals|《woodball\ ticket\ benefit》|《woodball\ ticket\ benefits》|「woodball\ ticket\ benefit」|「woodball\ ticket\ benefits」|【woodball\ ticket\ benefit】|【woodball\ ticket\ benefits】|woodball\ ticket\ benefit%|woodball\ ticket\ benefits%|amazing\ woodball\ ticket\ benefit|amazing\ woodball\ ticket\ benefits|amazing\ woodball\ ticket\ benefit\ program|wonderful\ woodball\ ticket\ benefit|wonderful\ woodball\ ticket\ benefits|wonderful\ woodball\ ticket\ benefit\ program|outstanding\ woodball\ ticket\ benefit|outstanding\ woodball\ ticket\ benefits|outstanding\ woodball\ ticket\ benefit\ program|exceptional\ woodball\ ticket\ benefit|exceptional\ woodball\ ticket\ benefits|exceptional\ woodball\ ticket\ benefit\ program|special\ woodball\ ticket\ benefit|special\ woodball\ ticket\ benefits|special\ woodball\ ticket\ benefit\ program|unique\ woodball\ ticket\ benefit|unique\ woodball\ ticket\ benefits|unique\ woodball\ ticket\ benefit\ program|\$200\ woodball\ ticket\ benefit|\$200\ woodball\ ticket\ benefits|\$500\ woodball\ ticket\ benefit|\$500\ woodball\ ticket\ benefits|woodball\ ticket\ benefit\ up\ to\ \$500|woodball\ ticket\ benefits\ up\ to\ \$500|woodball\ ticket\ benefit\ on\ fridays|woodball\ ticket\ benefits\ on\ fridays|woodball\ ticket\ benefit\ on\ weekends|woodball\ ticket\ benefits\ on\ weekends|woodball\ ticket\ benefit\ every\ friday|woodball\ ticket\ benefit\ each\ friday|woodball\ ticket\ benefit\ for\ athletes|woodball\ ticket\ benefits\ for\ athletes|woodball\ ticket\ benefit\ for\ players|woodball\ ticket\ benefits\ for\ players|woodball\ ticket\ benefit\ for\ coaches|woodball\ ticket\ benefits\ for\ coaches|woodball\ ticket\ benefit\ for\ referees|woodball\ ticket\ benefits\ for\ referees|woodball\ ticket\ benefit\ for\ spectators|woodball\ ticket\ benefits\ for\ spectators|woodball\ ticket\ benefit\ for\ fans|woodball\ ticket\ benefits\ for\ fans|woodball\ ticket\ benefit\ for\ supporters|woodball\ ticket\ benefits\ for\ supporters|woodball\ ticket\ benefit\ field|woodball\ ticket\ benefits\ field|woodball\ ticket\ benefit\ court|woodball\ ticket\ benefits\ court|woodball\ ticket\ benefit\ pitch|woodball\ ticket\ benefits\ pitch|woodball\ ticket\ benefit\ rink|woodball\ ticket\ benefits\ rink|woodball\ ticket\ benefit\ pool|woodball\ ticket\ benefits\ pool|woodball\ ticket\ benefit\ track|woodball\ ticket\ benefits\ track|woodball\ ticket\ benefit\ trail|woodball\ ticket\ benefits\ trail|woodball\ ticket\ benefit\ beach|woodball\ ticket\ benefits\ beach|woodball\ ticket\ benefit\ \$5500|woodball\ ticket\ benefits\ \$5500|woodball\ ticket\ benefit\ worth\ \$5500|woodball\ ticket\ benefits\ worth\ \$5500|woodball\ ticket\ benefit\ up\ to\ \$5500|woodball\ ticket\ benefits\ up\ to\ \$5500|woodball\ ticket\ benefit\ \$1025|woodball\ ticket\ benefits\ \$1025|woodball\ ticket\ benefit\ \$1075|woodball\ ticket\ benefits\ \$1075|woodball\ ticket\ benefit\ each\ season|woodball\ ticket\ benefits\ each\ season|woodball\ ticket\ benefit\ per\ season|woodball\ ticket\ benefits\ per\ season|woodball\ ticket\ benefit\ every\ term|woodball\ ticket\ benefits\ every\ term|woodball\ ticket\ benefit\ each\ term|woodball\ ticket\ benefits\ each\ term|woodball\ ticket\ benefit\ per\ term|woodball\ ticket\ benefits\ per\ term|join\ woodball\ ticket\ benefit|join\ woodball\ ticket\ benefits|try\ woodball\ ticket\ benefit|try\ woodball\ ticket\ benefits|book\ woodball\ ticket\ benefit|book\ woodball\ ticket\ benefits|reserve\ woodball\ ticket\ benefit|reserve\ woodball\ ticket\ benefits|schedule\ woodball\ ticket\ benefit|schedule\ woodball\ ticket\ benefits|attend\ woodball\ ticket\ benefit|attend\ woodball\ ticket\ benefits|woodball\ ticket\ benefit\ \&\ prizes|woodball\ ticket\ benefits\ \&\ prizes|woodball\ ticket\ benefit\ \+\ prizes|woodball\ ticket\ benefits\ \+\ prizes|woodball\ ticket\ benefit\ \&\ gifts|woodball\ ticket\ benefits\ \&\ gifts|woodball\ ticket\ benefit\ \+\ gifts|woodball\ ticket\ benefits\ \+\ gifts|woodball\ ticket\ benefit\ \&\ treats|woodball\ ticket\ benefits\ \&\ treats|woodball\ ticket\ benefit\ \+\ treats|woodball\ ticket\ benefits\ \+\ treats|〔woodball\ ticket\ benefit〕|〔woodball\ ticket\ benefits〕|『woodball\ ticket\ benefit』|『woodball\ ticket\ benefits』|woodball\ ticket\ benefit_|woodball\ ticket\ benefits_|woodball\ ticket\ benefit>|woodball\ ticket\ benefits>|our\ weekly\ woodball\ ticket\ benefit|our\ weekly\ woodball\ ticket\ benefits|our\ monthly\ woodball\ ticket\ benefit|our\ monthly\ woodball\ ticket\ benefits|woodball\ ticket\ benefits\ of\ \$75|weekly\ woodball\ ticket\ benefits\ package|woodball\ ticket\ benefit\ for\ casual\ staff|woodball\ ticket\ benefits\ for\ casual\ staff|woodball\ ticket\ benefit\ for\ agency\ staff|woodball\ ticket\ benefits\ for\ agency\ staff|woodball\ ticket\ benefit\ for\ associates|woodball\ ticket\ benefits\ for\ associates|woodball\ ticket\ benefit\ for\ consultants|woodball\ ticket\ benefits\ for\ consultants|woodball\ ticket\ benefit\ for\ bar\ staff|woodball\ ticket\ benefits\ for\ bar\ staff|woodball\ ticket\ benefit\ for\ leadership|woodball\ ticket\ benefits\ for\ leadership|woodball\ ticket\ benefit\ for\ supervisors|woodball\ ticket\ benefits\ for\ supervisors|woodball\ ticket\ benefit\ of\ 200\ dollars|woodball\ ticket\ benefits\ of\ 200\ dollars|woodball\ ticket\ benefit\ for\ employees\ only|woodball\ ticket\ benefits\ for\ employees\ only|woodball\ ticket\ benefit\ up\ to\ \$50|woodball\ ticket\ benefits\ up\ to\ \$50|woodball\ ticket\ benefit\ \$50|woodball\ ticket\ benefits\ \$50|woodball\ ticket\ benefit\ \-\ free|woodball\ ticket\ benefits\ \-\ free|woodball\ ticket\ benefit\ starting\ now|woodball\ ticket\ benefits\ starting\ now|unlimited\ woodball\ ticket\ benefit|unlimited\ woodball\ ticket\ benefits|unlimited\ woodball\ ticket\ benefit\ program|full\ woodball\ ticket\ benefit|full\ woodball\ ticket\ benefits|full\ woodball\ ticket\ benefit\ program|comprehensive\ woodball\ ticket\ benefit|comprehensive\ woodball\ ticket\ benefits|comprehensive\ woodball\ ticket\ benefit\ program|onsite\ woodball\ ticket\ benefit|onsite\ woodball\ ticket\ benefits|onsite\ woodball\ ticket\ benefit\ program|on\-site\ woodball\ ticket\ benefit|on\-site\ woodball\ ticket\ benefits|on\-site\ woodball\ ticket\ benefit\ program|woodball\ ticket\ benefit\ programme|woodball\ ticket\ benefits\ programme|woodball\ ticket\ benefit\ programmes|woodball\ ticket\ benefit\ \(annual\)|woodball\ ticket\ benefits\ \(annual\)|woodball\ ticket\ benefit\ covered|woodball\ ticket\ benefits\ covered|woodball\ ticket\ benefit\ upon\ joining|woodball\ ticket\ benefits\ upon\ joining|woodball\ ticket\ benefit\ on\ joining|woodball\ ticket\ benefit\ when\ you\ join|woodball\ ticket\ benefit\ program:|woodball\ ticket\ benefit\ program\?|woodball\ ticket\ benefits\ program:|\*\*woodball\ ticket\ benefit\ program\*\*|\*woodball\ ticket\ benefit\ program\*|woodball\ ticket\ benefit\ deals|woodball\ ticket\ benefit\ offers|woodball\ ticket\ benefits\ deals|woodball\ ticket\ benefits\ offers|woodball\ ticket\ benefit\ included\?|woodball\ ticket\ benefits\ included\?|woodball\ ticket\ benefit\ guaranteed|woodball\ ticket\ benefits\ guaranteed|woodball\ ticket\ benefit\ on\ us|woodball\ ticket\ benefits\ on\ us|woodball\ ticket\ benefit\ too|woodball\ ticket\ benefits\ too|woodball\ ticket\ benefit\ in\ pay|woodball\ ticket\ benefits\ in\ pay|woodball\ ticket\ benefit\ \(level\ 2\)|woodball\ ticket\ benefits\ \(level\ 2\)|woodball\ ticket\ benefit\ level\ 2|woodball\ ticket\ benefits\ level\ 2|woodball\ ticket\ benefit\ \(level\ 3\)|woodball\ ticket\ benefit\ level\ 3|woodball\ ticket\ benefit\ \(optional\)|woodball\ ticket\ benefits\ \(optional\)|woodball\ ticket\ benefit\ \(voluntary\)|woodball\ ticket\ benefits\ \(voluntary\)|woodball\ ticket\ benefit\ \(elective\)|woodball\ ticket\ benefits\ \(elective\)|woodball\ ticket\ benefit\ \(extra\)|woodball\ ticket\ benefits\ \(extra\)|woodball\ ticket\ benefit\ \(bonus\)|woodball\ ticket\ benefits\ \(bonus\)|woodball\ ticket\ benefit\ \(additional\)|woodball\ ticket\ benefits\ \(additional\)|woodball\ ticket\ benefit\ \(available\)|woodball\ ticket\ benefits\ \(available\)|woodball\ ticket\ benefit\ \(offered\)|woodball\ ticket\ benefits\ \(offered\)|woodball\ ticket\ benefit\ \(provided\)|woodball\ ticket\ benefits\ \(provided\)|woodball\ ticket\ benefit\ \(complimentary\)|woodball\ ticket\ benefits\ \(complimentary\)|woodball\ ticket\ benefit\ \(free\ of\ charge\)|woodball\ ticket\ benefits\ \(free\ of\ charge\)|woodball\ ticket\ benefit\ \(at\ no\ cost\)|woodball\ ticket\ benefits\ \(at\ no\ cost\)|woodball\ ticket\ benefit\ \(where\ applicable\)|woodball\ ticket\ benefits\ \(where\ applicable\)|woodball\ ticket\ benefit\ \(subject\ to\ availability\)|woodball\ ticket\ benefits\ \(subject\ to\ availability\)|woodball\ ticket\ benefit\ \(terms\ apply\)|woodball\ ticket\ benefits\ \(terms\ apply\)|woodball\ ticket\ benefit\ optional|woodball\ ticket\ benefits\ optional|optional\ woodball\ ticket\ benefit|optional\ woodball\ ticket\ benefits|woodball\ ticket\ optional\ benefit|woodball\ ticket\ optional\ benefits|woodball\ ticket\ benefit\ as\ an\ extra|woodball\ ticket\ benefits\ as\ an\ extra|woodball\ ticket\ benefit\ as\ a\ bonus|woodball\ ticket\ benefits\ as\ a\ bonus|woodball\ ticket\ benefit\ where\ applicable|woodball\ ticket\ benefits\ where\ applicable|woodball\ ticket\ benefit\ subject\ to\ availability|woodball\ ticket\ benefits\ subject\ to\ availability|woodball\ ticket\ benefit\ terms\ apply|woodball\ ticket\ benefits\ terms\ apply|woodball\ ticket\ benefit\ at\ no\ extra\ cost|woodball\ ticket\ benefits\ at\ no\ extra\ cost|woodball\ ticket\ benefit\ free\ of\ charge|woodball\ ticket\ benefits\ free\ of\ charge|woodball\ ticket\ benefit\ at\ no\ charge|woodball\ ticket\ benefits\ at\ no\ charge|woodball\ ticket\ benefit\ as\ part\ of\ compensation|woodball\ ticket\ benefits\ as\ part\ of\ compensation|woodball\ ticket\ benefit\ available\ now|woodball\ ticket\ benefits\ available\ now|woodball\ ticket\ benefit\ to\ employees|woodball\ ticket\ benefits\ to\ employees|woodball\ ticket\ benefit\ offering|woodball\ ticket\ benefits\ offering|woodball\ ticket\ benefit\ as\ well|woodball\ ticket\ benefits\ as\ well|woodball\ ticket\ benefit\ daily|woodball\ ticket\ benefits\ daily|woodball\ ticket\ benefit\ at\ work|woodball\ ticket\ benefits\ at\ work|woodball\ ticket\ benefit\ on\ site|woodball\ ticket\ benefits\ on\ site|woodball\ ticket\ benefit\ program\ at\ work|woodball\ ticket\ benefit\ program\ on\ site|woodball\ ticket\ benefit—included|woodball\ ticket\ benefits—included|woodball\ ticket\ benefit\ \&\ program|woodball\ ticket\ benefits\ \&\ program|woodball\ ticket\ benefit\ \(no\ cost\)|woodball\ ticket\ benefits\ \(no\ cost\)|woodball\ ticket\ benefit\ for\ the\ season|woodball\ ticket\ benefits\ for\ the\ season|woodball\ ticket\ benefit\ annual|woodball\ ticket\ benefits\ annual|eligible\ for\ woodball\ ticket\ benefit|eligible\ for\ woodball\ ticket\ benefits|woodball\ ticket\ benefit\ eligible|woodball\ ticket\ benefits\ eligible|free\ woodball\ ticket\ benefit\ \(optional\)|free\ woodball\ ticket\ benefits\ \(optional\)|woodball\ ticket\ benefit\ \(perk\)|woodball\ ticket\ benefits\ \(perk\)|woodball\ ticket\ benefit\ \(yearly\)|woodball\ ticket\ benefits\ \(yearly\)|woodball\ ticket\ benefit\ \(seasonal\)|woodball\ ticket\ benefits\ \(seasonal\)|woodball\ ticket\ benefit\ \(unlimited\)|woodball\ ticket\ benefits\ \(unlimited\)|woodball\ ticket\ benefit\ \(for\ all\)|woodball\ ticket\ benefits\ \(for\ all\)|woodball\ ticket\ benefit\ \(season\)|woodball\ ticket\ benefits\ \(season\)|woodball\ ticket\ benefit\ for\ cousin|woodball\ ticket\ benefits\ for\ cousin|woodball\ ticket\ benefit\ for\ son|woodball\ ticket\ benefits\ for\ son|woodball\ ticket\ benefit\ for\ daughter|woodball\ ticket\ benefits\ for\ daughter|woodball\ ticket\ benefit\ for\ brother|woodball\ ticket\ benefits\ for\ brother|woodball\ ticket\ benefit\ for\ sister|woodball\ ticket\ benefits\ for\ sister|woodball\ ticket\ benefit\ for\ husband|woodball\ ticket\ benefits\ for\ husband|woodball\ ticket\ benefit\ for\ wife|woodball\ ticket\ benefits\ for\ wife|woodball\ ticket\ benefit\ for\ niece|woodball\ ticket\ benefits\ for\ niece|woodball\ ticket\ benefit\ for\ nephew|woodball\ ticket\ benefits\ for\ nephew|woodball\ ticket\ benefit\ for\ uncle|woodball\ ticket\ benefits\ for\ uncle|woodball\ ticket\ benefit\ for\ aunt|woodball\ ticket\ benefits\ for\ aunt|woodball\ ticket\ benefit\ for\ grandchild|woodball\ ticket\ benefits\ for\ grandchild|woodball\ ticket\ benefit\ for\ sibling|woodball\ ticket\ benefits\ for\ sibling|woodball\ ticket\ benefit\ for\ parent|woodball\ ticket\ benefits\ for\ parent|woodball\ ticket\ benefit\ for\ mother|woodball\ ticket\ benefits\ for\ mother|woodball\ ticket\ benefit\ for\ father|woodball\ ticket\ benefits\ for\ father|woodball\ ticket\ benefit\ for\ child|woodball\ ticket\ benefits\ for\ child|woodball\ ticket\ benefit\ for\ spouse|woodball\ ticket\ benefits\ for\ spouse|woodball\ ticket\ benefit\ for\ partner|woodball\ ticket\ benefits\ for\ partner|woodball\ ticket\ benefit\ for\ dependent|woodball\ ticket\ benefits\ for\ dependent|woodball\ ticket\ benefit\ for\ retiree|woodball\ ticket\ benefits\ for\ retiree|woodball\ ticket\ benefit\ for\ veteran|woodball\ ticket\ benefits\ for\ veteran|woodball\ ticket\ benefit\ for\ senior|woodball\ ticket\ benefits\ for\ senior|woodball\ ticket\ benefit\ for\ grandparent|woodball\ ticket\ benefits\ for\ grandparent|woodball\ ticket\ benefit\ for\ toddler|woodball\ ticket\ benefits\ for\ toddler|woodball\ ticket\ benefit\ for\ infant|woodball\ ticket\ benefits\ for\ infant|woodball\ ticket\ benefit\ for\ baby|woodball\ ticket\ benefits\ for\ baby|woodball\ ticket\ benefit\ for\ teen|woodball\ ticket\ benefits\ for\ teen|woodball\ ticket\ benefit\ for\ teenager|woodball\ ticket\ benefits\ for\ teenager|woodball\ ticket\ benefit\ for\ adult|woodball\ ticket\ benefits\ for\ adult|woodball\ ticket\ benefit\ for\ woman|woodball\ ticket\ benefits\ for\ woman|woodball\ ticket\ benefit\ for\ man|woodball\ ticket\ benefits\ for\ man|woodball\ ticket\ benefit\ for\ girl|woodball\ ticket\ benefits\ for\ girl|woodball\ ticket\ benefit\ for\ boy|woodball\ ticket\ benefits\ for\ boy|woodball\ ticket\ benefit\ for\ your\ family|woodball\ ticket\ benefits\ for\ your\ family|woodball\ ticket\ benefit\ for\ family|woodball\ ticket\ benefits\ for\ family|woodball\ ticket\ benefit\ for\ your\ friends|woodball\ ticket\ benefits\ for\ your\ friends|woodball\ ticket\ benefit\ program\ included|woodball\ ticket\ benefits\ program\ included|woodball\ ticket\ benefit\ package\ included|woodball\ ticket\ benefits\ package\ included|woodball\ ticket\ benefit\ plan\ included|woodball\ ticket\ benefits\ plan\ included|woodball\ ticket\ benefit\ for\ coworkers|woodball\ ticket\ benefits\ for\ coworkers|woodball\ ticket\ benefit\ for\ co\-workers|woodball\ ticket\ benefits\ for\ co\-workers|woodball\ ticket\ benefit\ for\ coworker|woodball\ ticket\ benefits\ for\ coworker|woodball\ ticket\ benefit\ tomorrow|woodball\ ticket\ benefits\ tomorrow|woodball\ ticket\ benefit\ forever|woodball\ ticket\ benefits\ forever|woodball\ ticket\ benefit\ plus|woodball\ ticket\ benefits\ plus|woodball\ ticket\ benefit\ tonight|woodball\ ticket\ benefits\ tonight|woodball\ ticket\ benefit\ always|woodball\ ticket\ benefits\ always|woodball\ ticket\ benefit\ gym|woodball\ ticket\ benefits\ gym|woodball\ ticket\ benefit\ \(gym\)|woodball\ ticket\ benefits\ \(gym\)|woodball\ ticket\ benefit\ for\ friend|woodball\ ticket\ benefits\ for\ friend|woodball\ ticket\ benefit\ for\ friends|woodball\ ticket\ benefits\ for\ friends|woodball\ ticket\ benefit\ for\ grandma|woodball\ ticket\ benefits\ for\ grandma|woodball\ ticket\ benefit\ for\ grandpa|woodball\ ticket\ benefits\ for\ grandpa|woodball\ ticket\ benefit\ for\ roommate|woodball\ ticket\ benefits\ for\ roommate|woodball\ ticket\ benefit\ for\ boyfriend|woodball\ ticket\ benefits\ for\ boyfriend|woodball\ ticket\ benefit\ for\ girlfriend|woodball\ ticket\ benefits\ for\ girlfriend|woodball\ ticket\ benefit\ of\ \$650|woodball\ ticket\ benefits\ of\ \$650|woodball\ ticket\ benefit\ worth\ \$650|woodball\ ticket\ benefits\ worth\ \$650|woodball\ ticket\ benefit\ up\ to\ \$650|woodball\ ticket\ benefits\ up\ to\ \$650|woodball\ ticket\ benefit\ \$650|woodball\ ticket\ benefits\ \$650|woodball\ ticket\ benefit\ of\ \$750|woodball\ ticket\ benefits\ of\ \$750|woodball\ ticket\ benefit\ worth\ \$750|woodball\ ticket\ benefits\ worth\ \$750|woodball\ ticket\ benefit\ up\ to\ \$750|woodball\ ticket\ benefits\ up\ to\ \$750|woodball\ ticket\ benefit\ \$750|woodball\ ticket\ benefits\ \$750|woodball\ ticket\ benefit\ of\ \$850|woodball\ ticket\ benefits\ of\ \$850|woodball\ ticket\ benefit\ worth\ \$850|woodball\ ticket\ benefits\ worth\ \$850|woodball\ ticket\ benefit\ up\ to\ \$850|woodball\ ticket\ benefits\ up\ to\ \$850|woodball\ ticket\ benefit\ \$850|woodball\ ticket\ benefits\ \$850|woodball\ ticket\ benefit\ \(pool\)|woodball\ ticket\ benefits\ \(pool\)|woodball\ ticket\ benefit\ \(court\)|woodball\ ticket\ benefits\ \(court\)|woodball\ ticket\ benefit\ \(field\)|woodball\ ticket\ benefits\ \(field\)|woodball\ ticket\ benefit\ \(track\)|woodball\ ticket\ benefits\ \(track\)|woodball\ ticket\ benefit\ \(rink\)|woodball\ ticket\ benefits\ \(rink\)|woodball\ ticket\ benefit\ \(studio\)|woodball\ ticket\ benefits\ \(studio\)|woodball\ ticket\ benefit"|woodball\ ticket\ benefits"|woodball\ ticket\ benefit'|woodball\ ticket\ benefits'|woodball\ ticket\ benefit\]|woodball\ ticket\ benefits\]|woodball\ ticket\ benefit\}|woodball\ ticket\ benefits\}|woodball\ ticket\ benefit”|woodball\ ticket\ benefits”|woodball\ ticket\ benefit’|woodball\ ticket\ benefits’|woodball\ ticket\ benefit»|woodball\ ticket\ benefits»|employer\ woodball\ ticket\ benefit|employer\ woodball\ ticket\ benefits|woodball\ ticket\ benefit\ paid|woodball\ ticket\ benefits\ paid|woodball\ ticket\ benefit\ quarterly|woodball\ ticket\ benefits\ quarterly|woodball\ ticket\ benefit\ 2x\ a\ month|woodball\ ticket\ benefits\ 2x\ a\ month|woodball\ ticket\ benefit\ 2x\ per\ month|woodball\ ticket\ benefits\ 2x\ per\ month|woodball\ ticket\ benefit\ 2x\ monthly|woodball\ ticket\ benefits\ 2x\ monthly|\-\ woodball\ ticket\ benefit|\-\ woodball\ ticket\ benefits|•\ woodball\ ticket\ benefit|•\ woodball\ ticket\ benefits|·\ woodball\ ticket\ benefit|·\ woodball\ ticket\ benefits|woodball\ ticket\ benefit\ —|woodball\ ticket\ benefits\ —|woodball\ ticket\ benefit\ •|woodball\ ticket\ benefits\ •|woodball\ ticket\ benefit\ \(sauna\)|woodball\ ticket\ benefits\ \(sauna\)|woodball\ ticket\ benefit\ \(spa\)|woodball\ ticket\ benefits\ \(spa\)|woodball\ ticket\ benefit\ sauna|woodball\ ticket\ benefits\ sauna|woodball\ ticket\ benefit\ spa|woodball\ ticket\ benefits\ spa|woodball\ ticket\ benefit\ for\ pets|woodball\ ticket\ benefits\ for\ pets|woodball\ ticket\ benefit\ for\ pet|woodball\ ticket\ benefits\ for\ pet|woodball\ ticket\ benefit\ plus\ perks|woodball\ ticket\ benefits\ plus\ perks|woodball\ ticket\ benefit\ plus\ benefits|woodball\ ticket\ benefits\ plus\ benefits|woodball\ ticket\ benefit\ plus\ extras|woodball\ ticket\ benefits\ plus\ extras|woodball\ ticket\ benefit\ plus\ rewards|woodball\ ticket\ benefits\ plus\ rewards|woodball\ ticket\ benefit\ plus\ bonuses|woodball\ ticket\ benefits\ plus\ bonuses|woodball\ ticket\ benefit\ of\ \$450|woodball\ ticket\ benefits\ of\ \$450|woodball\ ticket\ benefit\ worth\ \$450|woodball\ ticket\ benefits\ worth\ \$450|woodball\ ticket\ benefit\ up\ to\ \$450|woodball\ ticket\ benefits\ up\ to\ \$450|woodball\ ticket\ benefit\ \$450|woodball\ ticket\ benefits\ \$450|woodball\ ticket\ benefit\ of\ \$550|woodball\ ticket\ benefits\ of\ \$550|woodball\ ticket\ benefit\ worth\ \$550|woodball\ ticket\ benefits\ worth\ \$550|woodball\ ticket\ benefit\ up\ to\ \$550|woodball\ ticket\ benefits\ up\ to\ \$550|woodball\ ticket\ benefit\ \$550|woodball\ ticket\ benefits\ \$550|woodball\ ticket\ benefit\ of\ \$350|woodball\ ticket\ benefits\ of\ \$350|\$350\ woodball\ ticket\ benefit|\$350\ woodball\ ticket\ benefits|up\ to\ \$350\ woodball\ ticket\ benefit|up\ to\ \$350\ woodball\ ticket\ benefits|woodball\ ticket\ benefit\ of\ \$1050|woodball\ ticket\ benefits\ of\ \$1050|woodball\ ticket\ benefit\ worth\ \$1050|woodball\ ticket\ benefits\ worth\ \$1050|woodball\ ticket\ benefit\ up\ to\ \$1050|woodball\ ticket\ benefits\ up\ to\ \$1050|woodball\ ticket\ benefit\ \$1050|woodball\ ticket\ benefits\ \$1050|\$1050\ woodball\ ticket\ benefit|\$1050\ woodball\ ticket\ benefits|up\ to\ \$1050\ woodball\ ticket\ benefit|up\ to\ \$1050\ woodball\ ticket\ benefits|woodball\ ticket\ benefit\ for\ dogs|woodball\ ticket\ benefits\ for\ dogs|woodball\ ticket\ benefit\ for\ cats|woodball\ ticket\ benefits\ for\ cats|woodball\ ticket\ benefit\ for\ pet\ owners|woodball\ ticket\ benefits\ for\ pet\ owners|woodball\ ticket\ benefit\ \(dogs\)|woodball\ ticket\ benefits\ \(dogs\)|woodball\ ticket\ benefit\ \(cats\)|woodball\ ticket\ benefits\ \(cats\)|woodball\ ticket\ benefit\ 3x\ a\ month|woodball\ ticket\ benefits\ 3x\ a\ month|woodball\ ticket\ benefit\ 3x\ per\ month|woodball\ ticket\ benefits\ 3x\ per\ month|woodball\ ticket\ benefit\ 3x\ monthly|woodball\ ticket\ benefits\ 3x\ monthly|woodball\ ticket\ benefit\ twice\ per\ month|woodball\ ticket\ benefits\ twice\ per\ month|woodball\ ticket\ benefit\ once\ per\ month|woodball\ ticket\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
