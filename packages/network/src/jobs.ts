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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:polka\ ticket\ benefit|polka\ ticket\ benefit\ program|polka\ ticket\ provided\ benefit|polka\ ticket\ allowance\ benefit|polka\ ticket\ stipend\ benefit|polka\ ticket\ coverage\ benefit|polka\ ticket\ perk\ benefit\ program|polka\ ticket\ access\ benefit\ program|polka\ ticket\ benefit\ provided|employee\ polka\ ticket\ benefit|polka\ ticket\ benefit\ program\ provided|polka\ ticket\ benefits|polka\ ticket\ benefit\ included|polka\ ticket\ benefit\ package|includes\ polka\ ticket\ benefit|free\ polka\ ticket\ benefit|polka\ ticket\ benefit\-program|polka\-ticket\ benefit\-program|polka\ ticket\ benefit\ plan|polka\ ticket\ benefit\ offered|polka\ ticket\ benefits\ program|polka\ ticket\-benefit|polka\-ticket\ benefit|polka\-ticket\-benefit|polka\ ticket\-benefit\ program|polka\ ticket\ benefits\ package|employee\ polka\ ticket\ benefits|polka\ ticket\ benefits\ included|polka\-ticket\ benefits|polka\ ticket\ benefits\ plan|polka\ ticket\ benefits\ offered|includes\ polka\ ticket\ benefits|free\ polka\ ticket\ benefits|a\ polka\ ticket\ benefit|the\ polka\ ticket\ benefit|\(polka\ ticket\ benefit\)|polka\ ticket\ benefit\?|polka\ ticket\ benefit:|polka\ ticket\ benefits\ program\ provided|polka–ticket\ benefit|a\ polka\ ticket\ benefits|the\ polka\ ticket\ benefits|free\ polka\ ticket\ benefits\ program|includes\ polka\ ticket\ benefit\ program|free\ polka\ ticket\ benefit\ program|polka\ ticket\ benefit\ available|polka\ ticket\ benefits\ available|employee\ polka\ ticket\ benefits\ program|our\ polka\ ticket\ benefit|with\ polka\ ticket\ benefit|polka\ ticket–benefit|polka\ ticket\ benefit\ for\ employees|polka\ ticket\ benefits\ for\ employees|polka\ ticket\ benefit\ for\ all\ employees|polka\ ticket\ benefits\ for\ all\ employees|polka\ ticket\ benefit\ for\ staff|polka\ ticket\ benefits\ for\ staff|polka\ ticket\ benefit\ for\ all\ staff|polka\ ticket\ benefits\ for\ all\ staff|polka—ticket\ benefit|polka\ ticket—benefit|polka—ticket\ benefits|polka\ ticket—benefits|polka–ticket\ benefits|polka\ ticket–benefits|polka\ ticket\-benefits|polka\-ticket\-benefits|polka\ ticket\-benefits\ program|polka\-ticket\ benefits\ program|polka\-ticket\ benefit\ program|polka\-ticket\ benefit\ plan|polka\-ticket\ benefits\ plan|polka\ ticket\ benefit\ programs|polka\ ticket\ benefits\ programs|polka\ ticket\ benefits\-program|polka–ticket\ benefit\ program|polka—ticket\ benefit\ program|a\ polka\ ticket\ benefit\ program|the\ polka\ ticket\ benefit\ program|a\ polka\ ticket\ benefits\ program|polka–ticket–benefit|polka–ticket–benefits|polka—ticket—benefit|polka\ ticket\ benefit\ for\ team|polka\ ticket\ benefits\ for\ team|polka\ ticket\ benefit\ for\ the\ team|polka\ ticket\ benefits\ for\ the\ team|including\ polka\ ticket\ benefit|including\ polka\ ticket\ benefits|includes\ a\ polka\ ticket\ benefit|includes\ the\ polka\ ticket\ benefit|including\ a\ polka\ ticket\ benefit|including\ the\ polka\ ticket\ benefit|your\ polka\ ticket\ benefit|polka\ ticket\ benefit\ packages|polka\ ticket\ benefit\ plans|polka\ ticket\ benefits\ packages|polka\ ticket\ benefits\ plans|polka\ ticket\ benefit\ for\ everyone|polka\ ticket\ benefits\ for\ everyone|polka\ ticket\ benefit\ for\ members|polka\ ticket\ benefit\ for\ workers|polka—ticket—benefits|polka\ ticket\ benefit\ for\ team\ members|polka\ ticket\ benefits\ for\ team\ members|polka\ ticket\ benefit\ for\ colleagues|polka\ ticket\ benefits\ for\ colleagues|polka\ ticket\ benefit\ for\ teammates|polka\ ticket\ benefits\ for\ teammates|polka\ ticket\ benefits\ for\ workers|polka\ ticket\ benefit\ for\ all\ workers|polka\ ticket\ benefit\ for\ personnel|polka\ ticket\ benefits\ for\ personnel|polka\ ticket\ benefits\ for\ all\ workers|polka\ ticket\ benefit\ for\ all\ colleagues|polka\ ticket\ benefits\ for\ all\ colleagues|polka\ ticket\ benefit\ for\ all\ teammates|polka\ ticket\ benefits\ for\ all\ teammates|polka\ ticket\ benefit\ for\ all\ personnel|polka\ ticket\ benefits\ for\ all\ personnel|polka\ ticket\ benefits\ for\ all\ members|polka\ ticket\ benefit\ for\ all\ members|polka\ ticket\ benefit\ program\ for\ employees|polka\ ticket\ benefits\ program\ for\ employees|polka\ ticket\ benefit\ plan\ for\ staff|polka\ ticket\ benefits\ plan\ for\ staff|polka\ ticket\ benefit\ program\ for\ staff|polka\ ticket\ benefit\ plan\ for\ employees|polka\ ticket\ benefits\ program\ for\ staff|polka\ ticket\ benefits\ plan\ for\ employees|polka\ ticket\ benefit\ for\ our\ staff|polka\ ticket\ benefits\ for\ our\ staff|polka\ ticket\ benefit\ for\ our\ team|polka\ ticket\ benefits\ for\ our\ team|polka\ ticket\ benefit\ for\ our\ employees|employee\ polka\ ticket\ benefit\ program|employee\ polka\ ticket\ benefit\ plan|employees\ polka\ ticket\ benefit\ program|staff\ polka\ ticket\ benefit\ program|monthly\ polka\ ticket\ benefit|monthly\ polka\ ticket\ benefits|monthly\ polka\ ticket\ benefit\ program|monthly\ polka\ ticket\ benefits\ program|monthly\ polka\ ticket\ benefit\ plan|monthly\ polka\ ticket\ benefits\ plan|free\ polka\ ticket\ benefit\ plan|free\ polka\ ticket\ benefits\ plan|polka\ ticket\ benefit\ plan\ provided|polka\ ticket\ benefits\ plan\ provided|polka\ ticket\ benefit\ package\ provided|our\ polka\ ticket\ benefits|polka\-ticket\ benefit\ for\ staff|polka\-ticket\ benefits\ for\ staff|polka\-ticket\ benefit\ for\ employees|polka\-ticket\ benefit\ for\ team|polka\-ticket\ benefit\ for\ all\ employees|polka\-ticket\ benefit\ for\ all\ staff|polka\ ticket\ benefit\ for\ contractors|polka\ ticket\ benefits\ for\ contractors|polka\ ticket\ benefit\ scheme|polka\ ticket\ benefits\ scheme|a\ polka\-ticket\-benefit|a\ polka\-ticket\ benefit|a\ polka\ ticket\-benefit|the\ polka\-ticket\-benefit|the\ polka\-ticket\ benefits|the\ polka\ ticket\-benefits|the\ polka\-ticket\-benefits|polka\-ticket\ benefits\ programs|polka\-ticket\-benefits\ programs|polka\ ticket\-benefits\ programs|annual\ polka\ ticket\ benefit|annual\ polka\ ticket\ benefits|annual\ polka\ ticket\ benefit\ program|annual\ polka\ ticket\ benefit\ plan|polka\ ticket\ benefit\ for\ interns|polka\ ticket\ benefits\ for\ interns|polka\ ticket\ benefit\ program\ for\ interns|generous\ polka\ ticket\ benefit|generous\ polka\ ticket\ benefits|polka\ ticket\ benefit\ for\ you|polka\ ticket\ benefits\ for\ you|with\ a\ polka\ ticket\ benefit|with\ a\ polka\ ticket\ benefits|polka\ ticket\ benefit\ program\ for\ team|polka\ ticket\ benefits\ program\ for\ team|polka\ ticket\ benefit\ plan\ for\ team|polka\ ticket\ benefits\ plan\ for\ team|polka\ ticket\ benefit\ program\ for\ the\ team|polka\ ticket\ benefit\ plan\ for\ the\ team|polka\ ticket\ benefit\ program\ for\ our\ team|polka\ ticket\ benefit\ plan\ for\ our\ team|polka\ ticket\ benefit\ package\ for\ team|polka\ ticket\ benefits\ package\ for\ team|polka\ ticket\ benefit\ programs\ for\ team|polka\ ticket\ benefit\ plans\ for\ team|polka\ ticket\ benefit\ for\ new\ hires|polka\ ticket\ benefits\ for\ new\ hires|polka\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ polka\ ticket\ benefit|quarterly\ polka\ ticket\ benefits|quarterly\ polka\ ticket\ benefit\ program|quarterly\ polka\ ticket\ benefit\ plan|polka\ tickets\ benefit|polka\ tickets\ benefits|polka\ ticket\ benefit\ monthly|polka\ ticket\ benefits\ monthly|wellness\ polka\ ticket\ benefit|polka\ ticket\ benefit\.\.\.|polka\ ticket\ benefit\ program\ for\ all\ employees|polka\ ticket\ benefit\ plan\ for\ all\ staff|polka\ ticket\ benefit\ package\ for\ employees|polka\ ticket\ benefit\ program\ for\ contractors|polka\ ticket\ benefit\ scheme\ for\ employees|polka\ ticket\ benefit\ for\ all\ team\ members|polka\ ticket\ benefit\ available\ for\ employees|polka\ ticket\ benefit\ included\ for\ staff|polka\ ticket\ benefit\ stipend|polka\ ticket\ benefit\ of\ \$100|polka\ ticket\ benefits\ program\ for\ all\ employees|polka\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ polka\ ticket\ benefit|free\ monthly\ polka\ ticket\ benefits|monthly\ free\ polka\ ticket\ benefit|free\ weekly\ polka\ ticket\ benefit|free\ annual\ polka\ ticket\ benefit|free\ quarterly\ polka\ ticket\ benefit|weekly\ polka\ ticket\ benefit|weekly\ polka\ ticket\ benefits|daily\ polka\ ticket\ benefit|daily\ polka\ ticket\ benefits|generous\ polka\ ticket\ benefit\ program|generous\ polka\ ticket\ benefits\ program|generous\ polka\ ticket\ benefit\ plan|generous\ polka\ ticket\ benefit\ package|monthly\ polka\ ticket\ benefit\ package|monthly\ polka\ ticket\ benefits\ package|annual\ polka\ ticket\ benefit\ package|quarterly\ polka\ ticket\ benefit\ package|weekly\ polka\ ticket\ benefit\ package|monthly\ polka\ ticket\ stipend\ benefit|polka\ ticket\ benefit\ entitlement|polka\ ticket\ benefits\ entitlement|polka\ ticket\ benefit\ offer|polka\ ticket\ benefits\ offer|polka\ ticket\ benefit\ perk|polka\ ticket\ benefits\ perk|polka\ ticket\ benefit\ available\ for\ staff|polka\ ticket\ benefit\ \(included\)|polka\ ticket\ benefits\ \(included\)|free\ polka\ ticket\ benefit\ for\ staff|free\ polka\ ticket\ benefits\ for\ staff|free\ polka\ ticket\ benefit\ for\ employees|free\ polka\ ticket\ benefits\ for\ employees|free\ polka\ ticket\ benefit\ for\ team|free\ polka\ ticket\ benefit\ for\ all\ staff|free\ polka\ ticket\ benefit\ for\ our\ staff|free\ polka\ ticket\ benefit\ for\ our\ team|our\ polka\ ticket\ benefit\ program|our\ polka\ ticket\ benefits\ program|our\ polka\ ticket\ benefit\ plan|our\ polka\ ticket\ benefits\ plan|our\ polka\ ticket\ benefit\ package|our\ polka\ ticket\ benefits\ package|your\ polka\ ticket\ benefit\ program|your\ polka\ ticket\ benefit\ plan|polka\ ticket\ benefit\ for\ remote\ staff|polka\ ticket\ benefits\ for\ remote\ staff|polka\ ticket\ benefit\ for\ remote\ employees|polka\ ticket\ benefits\ for\ remote\ employees|polka\ ticket\ benefit\ for\ remote\ team|polka\ ticket\ benefit\ for\ remote\ workers|polka\ ticket\ benefit\ for\ remote\ team\ members|remote\ polka\ ticket\ benefit|remote\ polka\ ticket\ benefits|remote\ polka\ ticket\ benefit\ program|polka\ ticket\ benefit\ for\ hybrid\ staff|polka\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ polka\ ticket\ benefit|polka\ ticket\ benefit\ for\ on\-site\ staff|staff\ polka\ ticket\ benefit|staff\ polka\ ticket\ benefits|polka\ ticket\ benefit\ schemes|polka\ ticket\ benefits\ schemes|polka\ ticket\ benefit\ of\ \$50|polka\ ticket\ benefits\ of\ \$50|polka\ ticket\ benefit\ of\ \$25|polka\ ticket\ benefit\ of\ \$200|monthly\ free\ polka\ ticket\ benefits|free\ monthly\ polka\ ticket\ benefit\ program|with\ polka\ ticket\ benefits|with\ the\ polka\ ticket\ benefit|with\ the\ polka\ ticket\ benefits|our\ polka\ ticket\ benefit\ for\ staff|our\ polka\ ticket\ benefits\ for\ staff|our\ polka\ ticket\ benefit\ for\ employees|our\ polka\ ticket\ benefit\ for\ team|your\ polka\ ticket\ benefit\ for\ staff|polka\ ticket\ benefits\ provided|polka\ ticket\ benefit\ provided\ for\ staff|weekly\ polka\ ticket\ benefit\ program|weekly\ polka\ ticket\ benefits\ program|weekly\ polka\ ticket\ benefit\ plan|daily\ polka\ ticket\ benefit\ program|polka\ ticket\ benefit\ for\ part\-timers|polka\ ticket\ benefits\ for\ part\-timers|polka\ ticket\ benefit\ for\ part\-time\ staff|polka\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ polka\ ticket\ benefit|complimentary\ polka\ ticket\ benefits|polka\ ticket\ benefit\ for\ vendors|polka\ ticket\ benefits\ for\ vendors|polka\ ticket\ benefit\ onsite|polka\ ticket\ benefits\ onsite|polka\ ticket\ benefit\ on\-site|polka\ ticket\ benefit\ for\ seasonal\ staff|polka\ ticket\ benefits\ for\ seasonal\ staff|polka\ ticket\ benefit\ for\ temporary\ staff|polka\ ticket\ benefits\ for\ temporary\ staff|polka\ ticket\ benefit\ for\ contract\ staff|polka\ ticket\ benefits\ for\ contract\ staff|polka\ ticket\ benefits\ for\ on\-site\ staff|polka\ ticket\ benefits\ for\ on\-site\ employees|polka\ ticket\ benefits\ for\ hybrid\ staff|polka\ ticket\ benefits\ for\ hybrid\ employees|polka\ ticket\ benefit\ for\ hybrid\ team|polka\ ticket\ benefits\ for\ hybrid\ team|polka\ ticket\ benefits\ for\ remote\ workers|polka\ ticket\ benefit\ for\ on\-site\ team|polka\ ticket\ benefits\ for\ on\-site\ team|polka\ ticket\ benefit\ for\ on\-site\ workers|polka\ ticket\ benefits\ for\ on\-site\ workers|polka\ ticket\ benefit\ included\ for\ everyone|polka\ ticket\ benefits\ included\ for\ everyone|polka\ ticket\ benefit\ \(free\)|polka\ ticket\ benefits\ \(free\)|polka\ ticket\ benefit\ for\ seasonal\ employees|polka\ ticket\ benefit\ for\ temporary\ employees|seasonal\ polka\ ticket\ benefit|temporary\ polka\ ticket\ benefit|polka\ ticket\ benefit\ for\ seasonal\ workers|polka\ ticket\ benefits\ for\ seasonal\ workers|polka\ ticket\ benefit\ for\ contract\ workers|polka\ ticket\ benefits\ for\ contract\ workers|polka\ ticket\ benefit\ for\ hybrid\ workers|polka\ ticket\ benefits\ for\ hybrid\ workers|polka\ ticket\ benefit\ options|polka\ ticket\ benefits\ options|polka\ ticket\ benefit\ option|polka\ ticket\ benefit\ for\ volunteers|polka\ ticket\ benefits\ for\ volunteers|polka\ ticket\ benefits\?|polka\ ticket\ benefits:|polka\ ticket\ benefits\.|polka\ ticket\ benefits!|polka\ ticket\ benefits\)|polka\ ticket\ benefit\ included\ for\ all|employees\ polka\ ticket\ benefit|employees\ polka\ ticket\ benefits|a\ polka\ ticket\ benefit\ for\ employees|a\ polka\ ticket\ benefit\ for\ staff|the\ polka\ ticket\ benefit\ for\ employees|the\ polka\ ticket\ benefit\ for\ staff|polka\ ticket\ benefit\ for\ the\ whole\ team|polka\ ticket\ benefits\ for\ the\ whole\ team|polka\ ticket\ benefit\ for\ everybody|polka\ ticket\ benefits\ for\ everybody|paid\ polka\ ticket\ benefit|paid\ polka\ ticket\ benefits|polka\ ticket\ benefit\ reimbursement|polka\ ticket\ benefits\ reimbursement|polka\ ticket\ benefit\ for\ new\ staff|polka\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ polka\ ticket\ benefit|includes\ generous\ polka\ ticket\ benefit|polka\ ticket\ benefit\ for\ new\ employees|polka\ ticket\ benefits\ for\ new\ employees|polka\ ticket\ benefit\ for\ all|polka\ ticket\ benefits\ for\ all|polka\ ticket\ benefit\ for\ the\ staff|polka\ ticket\ benefits\ for\ the\ staff|polka\ ticket\ benefit\ for\ the\ employees|polka\ ticket\ benefits\ for\ the\ employees|polka\ ticket\ benefit\ for\ people|polka\ ticket\ benefits\ for\ people|polka\ ticket\ benefit\ for\ the\ office|polka\ ticket\ benefits\ for\ the\ office|offers\ polka\ ticket\ benefit|offers\ polka\ ticket\ benefits|polka\ ticket\ benefit\ at\ no\ cost|polka\ ticket\ benefits\ at\ no\ cost|polka\ ticket\ benefit\ annually|polka\ ticket\ benefits\ annually|polka\ ticket\ benefit\ yearly|polka\ ticket\ benefits\ yearly|polka\ ticket\ benefit\ for\ staff\ members|polka\ ticket\ benefits\ for\ staff\ members|polka\ ticket\ benefit\ of\ \$75|polka\ ticket\ benefit\ of\ \$150|polka\ ticket\ benefit\ of\ \$1000|yearly\ polka\ ticket\ benefit|yearly\ polka\ ticket\ benefits|we\ offer\ a\ polka\ ticket\ benefit|we\ offer\ polka\ ticket\ benefit|polka\ ticket\ benefit\ applies|polka\ ticket\ benefits\ apply|polka\ ticket\ benefit\ eligibility|polka\ ticket\ benefits\ eligibility|polka\ ticket\ benefit\ for\ freelancers|polka\ ticket\ benefits\ for\ freelancers|polka\ ticket\ benefit\ for\ gig\ workers|polka\ ticket\ benefit\ for\ shift\ workers|polka\ ticket\ benefit\ for\ night\ staff|polka\ ticket\ benefit\ for\ weekend\ staff|polka\ ticket\ benefit\ for\ hourly\ staff|polka\ ticket\ benefit\ for\ managers|polka\ ticket\ benefit\ for\ directors|polka\ ticket\ benefit\ for\ drivers|polka\ ticket\ benefit\ for\ nurses|polka\ ticket\ benefit\ for\ trainees|polka\ ticket\ benefit\ for\ part\-time\ workers|polka\ ticket\ benefits\ for\ part\-time\ workers|polka\ ticket\ benefit\ for\ full\-time\ workers|polka\ ticket\ benefits\ for\ full\-time\ workers|polka\ ticket\ benefit\ for\ our\ contractors|polka\ ticket\ benefits\ for\ our\ contractors|polka\ ticket\ benefit\ of\ \$250|polka\ ticket\ benefit\ of\ \$300|polka\ ticket\ benefit\ worth\ \$100|polka\ ticket\ benefit\ worth\ \$500|polka\ ticket\ benefit\ up\ to\ \$100|polka\ ticket\ benefits\ up\ to\ \$100|polka\ ticket\ benefit\ \(monthly\)|polka\ ticket\ benefits\ \(monthly\)|polka\ ticket\ benefit\ \(remote\)|polka\ ticket\ benefit\ \(for\ employees\)|polka\ ticket\ benefit\ subsidy|polka\ ticket\ benefit\ discount|polka\ ticket\ benefit\ voucher|subsidized\ polka\ ticket\ benefit|subsidized\ polka\ ticket\ benefits|company\ polka\ ticket\ benefit|company\ polka\ ticket\ benefits|polka\ ticket\ benefit\ –\ program|polka\ ticket\ benefit\ –\ included|polka\ ticket\ benefit!!|polka\ ticket\ benefits!!|polka\ ticket\ benefit!\?|polka\ ticket\ benefit\ for\ students|polka\ ticket\ benefits\ for\ students|polka\ ticket\ benefit\ for\ learners|polka\ ticket\ benefits\ for\ learners|polka\ ticket\ benefit\ for\ pupils|polka\ ticket\ benefit\ for\ teachers|polka\ ticket\ benefit\ for\ parents|polka\ ticket\ benefit\ for\ graduates|polka\ ticket\ benefit\ for\ alumni|polka\ ticket\ benefit\ for\ a\ student|student\ polka\ ticket\ benefit|student\ polka\ ticket\ benefits|polka\ ticket\ benefit\ credit|polka\ ticket\ benefits\ credit|polka\ ticket\ benefit\ credits|polka\ ticket\ benefit\ worth\ \$250|polka\ ticket\ benefits\ worth\ \$250|polka\ ticket\ benefit\ worth\ \$50|polka\ ticket\ benefit\ worth\ \$200|polka\ ticket\ benefit\ worth\ \$75|polka\ ticket\ benefit\ worth\ \$150|polka\ ticket\ benefit\ of\ \$500|polka\ ticket\ benefits\ of\ \$500|polka\ ticket\ benefit\ up\ to\ \$250|polka\ ticket\ benefits\ up\ to\ \$250|polka\ ticket\ benefit\ allowance|polka\ ticket\ benefits\ allowance|polka\ ticket\ benefit\ cashback|polka\ ticket\ benefit\ rebate|polka\ ticket\ benefit\ refund|polka\ ticket\ benefit\-programs|polka\ ticket\ benefits\-programs|polka\ ticket\ benefit\-plans|polka\ ticket\ benefit\-packages|polka\ ticket\ benefit–program|polka\ ticket\ benefit–programs|polka\ ticket\ benefit–plan|polka\ ticket\ benefit–plans|polka\ ticket\ benefit–package|polka\ ticket\ benefit–packages|polka\ ticket\ benefits–program|polka\ ticket\ benefits–programs|polka\ ticket\ benefit—program|polka\ ticket\ benefit—programs|polka\ ticket\ benefit—plan|polka\ ticket\ benefit—package|polka\ ticket\ benefit\ \(staff\)|polka\ ticket\ benefits\ \(staff\)|polka\ ticket\ benefit\ \(employees\)|polka\ ticket\ benefit\ \(team\)|polka\ ticket\ benefit\ \(all\ staff\)|polka\ ticket\ benefit\ \(everyone\)|polka\ ticket\ benefit\ \(for\ staff\)|no\ polka\ ticket\ benefit|no\ polka\ ticket\ benefits|polka\ ticket\ benefit\ policy|polka\ ticket\ benefits\ policy|polka\ ticket\ benefit\ policies|polka\ ticket\ benefits–plan|polka\ ticket\ benefits–plans|polka\ ticket\ benefits–package|polka\ ticket\ benefits–packages|polka\ ticket\ benefits—program|polka\ ticket\ benefits—programs|polka\ ticket\ benefits—plan|polka\ ticket\ benefits—plans|polka\ ticket\ benefits—package|polka\ ticket\ benefits—packages|polka\ ticket\ benefit—plans|polka\ ticket\ benefit—packages|polka\ ticket\ benefit\-perk|polka\ ticket\ benefit\-perks|polka\ ticket\ benefits\-perk|polka\ ticket\ benefit\-scheme|polka\ ticket\ benefit\-schemes|polka\ ticket\ benefit\-option|polka\ ticket\ benefit\-options|polka\ ticket\ benefit\-policy|polka\ ticket\ benefit\-policies|polka\ ticket\ benefit\-entitlement|polka\ ticket\ benefit\-reimbursement|polka\ ticket\ benefit\-stipend|polka\ ticket\ benefit\-allowance|a\ polka\ ticket\ benefit\ plan|a\ polka\ ticket\ benefit\ plans|a\ polka\ ticket\ benefit\ package|a\ polka\ ticket\ benefit\ packages|a\ polka\ ticket\ benefits\ plan|a\ polka\ ticket\ benefits\ package|a\ polka\ ticket\ benefit\ perk|a\ polka\ ticket\ benefit\ scheme|a\ polka\ ticket\ benefit\ policy|the\ polka\ ticket\ benefit\ plan|the\ polka\ ticket\ benefit\ package|the\ polka\ ticket\ benefits\ plan|the\ polka\ ticket\ benefits\ package|the\ polka\ ticket\ benefit\ perk|the\ polka\ ticket\ benefit\ scheme|polka\ ticket\ benefit\ today|polka\ ticket\ benefits\ today|polka\ ticket\ benefit\ now|polka\ ticket\ benefits\ now|polka\ ticket\ benefit\ plan\ today|polka\ ticket\ benefit\ program\ today|polka\ ticket\ benefit\ of\ \$400|polka\ ticket\ benefits\ of\ \$400|polka\ ticket\ benefit\ worth\ \$400|polka\ ticket\ benefits\ worth\ \$400|polka\ ticket\ benefit\ up\ to\ \$400|polka\ ticket\ benefits\ up\ to\ \$400|polka\ ticket\ benefit\ of\ \$600|polka\ ticket\ benefits\ of\ \$600|polka\ ticket\ benefit\ worth\ \$600|polka\ ticket\ benefits\ worth\ \$600|polka\ ticket\ benefit\ up\ to\ \$600|polka\ ticket\ benefits\ up\ to\ \$600|polka\ ticket\ benefit\ of\ \$800|polka\ ticket\ benefits\ of\ \$800|polka\ ticket\ benefit\ worth\ \$800|polka\ ticket\ benefits\ worth\ \$800|polka\ ticket\ benefit\ up\ to\ \$800|polka\ ticket\ benefits\ up\ to\ \$800|polka\ ticket\ benefit\ for\ dads|polka\ ticket\ benefits\ for\ dads|polka\ ticket\ benefit\ for\ fathers|polka\ ticket\ benefits\ for\ fathers|polka\ ticket\ benefits\ for\ parents|polka\ ticket\ benefit\ for\ crew|polka\ ticket\ benefits\ for\ crew|polka\ ticket\ benefit\ for\ aides|polka\ ticket\ benefits\ for\ aides|polka\ ticket\ benefit\ for\ temps|polka\ ticket\ benefits\ for\ temps|polka\ ticket\ benefit\ for\ helpers|polka\ ticket\ benefits\ for\ helpers|polka\ ticket\ benefit\ for\ apprentices|polka\ ticket\ benefits\ for\ apprentices|polka\ ticket\ benefit\ for\ applicants|polka\ ticket\ benefits\ for\ applicants|polka\ ticket\ benefit\ for\ candidates|polka\ ticket\ benefits\ for\ candidates|polka\ ticket\ benefit\ for\ executives|polka\ ticket\ benefits\ for\ executives|polka\ ticket\ benefit\ bonus|polka\ ticket\ benefits\ bonus|polka\ ticket\ benefit\ grant|polka\ ticket\ benefits\ grant|polka\ ticket\ benefit\ points|polka\ ticket\ benefits\ points|polka\ ticket\ benefit\ reward|polka\ ticket\ benefits\ reward|polka\ ticket\ benefit\ coverage|polka\ ticket\ benefits\ coverage|polka\ ticket\ benefit\ fund|polka\ ticket\ benefits\ fund|polka\ ticket\ benefit\ support|polka\ ticket\ benefits\ support|additional\ polka\ ticket\ benefit|additional\ polka\ ticket\ benefits|extra\ polka\ ticket\ benefit|extra\ polka\ ticket\ benefits|polka\ ticket\ benefit\ \$400|polka\ ticket\ benefits\ \$400|polka\ ticket\ benefit\ \$600|polka\ ticket\ benefits\ \$600|polka\ ticket\ benefit\ \$800|polka\ ticket\ benefits\ \$800|polka\ ticket\ benefit\ \$900|polka\ ticket\ benefits\ \$900|polka\ ticket\ benefit\ of\ \$900|polka\ ticket\ benefits\ of\ \$900|polka\ ticket\ benefit\ worth\ \$900|polka\ ticket\ benefits\ worth\ \$900|polka\ ticket\ benefit\ up\ to\ \$900|polka\ ticket\ benefits\ up\ to\ \$900|polka\ ticket\ benefit\ for\ moms|polka\ ticket\ benefits\ for\ moms|polka\ ticket\ benefit\ for\ mothers|polka\ ticket\ benefits\ for\ mothers|polka\ ticket\ benefit\ for\ kids|polka\ ticket\ benefits\ for\ kids|polka\ ticket\ benefit\ for\ children|polka\ ticket\ benefits\ for\ children|polka\ ticket\ benefit\ for\ seniors|polka\ ticket\ benefits\ for\ seniors|polka\ ticket\ benefit\ for\ retirees|polka\ ticket\ benefits\ for\ retirees|polka\ ticket\ benefit\ for\ veterans|polka\ ticket\ benefits\ for\ veterans|polka\ ticket\ benefit\ for\ spouses|polka\ ticket\ benefits\ for\ spouses|polka\ ticket\ benefit\ for\ partners|polka\ ticket\ benefits\ for\ partners|polka\ ticket\ benefit\ for\ families|polka\ ticket\ benefits\ for\ families|polka\ ticket\ benefit\ for\ dependents|polka\ ticket\ benefits\ for\ dependents|polka\ ticket\ benefit\ card|polka\ ticket\ benefits\ card|polka\ ticket\ benefit\ pass|polka\ ticket\ benefits\ pass|polka\ ticket\ benefit\ access|polka\ ticket\ benefits\ access|polka\ ticket\ benefit\ entry|polka\ ticket\ benefits\ entry|polka\ ticket\ benefit\ \$1000|polka\ ticket\ benefits\ \$1000|polka\ ticket\ benefit\ worth\ \$1000|polka\ ticket\ benefits\ worth\ \$1000|polka\ ticket\ benefit\ up\ to\ \$1000|polka\ ticket\ benefits\ up\ to\ \$1000|polka\ ticket\ benefit\ \$125|polka\ ticket\ benefits\ \$125|polka\ ticket\ benefit\ \$175|polka\ ticket\ benefits\ \$175|polka\ ticket\ benefit\ for\ grandparents|polka\ ticket\ benefits\ for\ grandparents|polka\ ticket\ benefit\ for\ toddlers|polka\ ticket\ benefits\ for\ toddlers|polka\ ticket\ benefit\ for\ infants|polka\ ticket\ benefits\ for\ infants|polka\ ticket\ benefit\ for\ babies|polka\ ticket\ benefits\ for\ babies|polka\ ticket\ benefit\ for\ teens|polka\ ticket\ benefits\ for\ teens|polka\ ticket\ benefit\ for\ teenagers|polka\ ticket\ benefits\ for\ teenagers|polka\ ticket\ benefit\ for\ adults|polka\ ticket\ benefits\ for\ adults|polka\ ticket\ benefit\ for\ women|polka\ ticket\ benefits\ for\ women|polka\ ticket\ benefit\ for\ men|polka\ ticket\ benefits\ for\ men|polka\ ticket\ benefit\ for\ girls|polka\ ticket\ benefits\ for\ girls|polka\ ticket\ benefit\ for\ boys|polka\ ticket\ benefits\ for\ boys|polka\ ticket\ benefit\ ticket|polka\ ticket\ benefits\ ticket|polka\ ticket\ benefits\ voucher|polka\ ticket\ benefit\ membership|polka\ ticket\ benefits\ membership|polka\ ticket\ benefit\ subscription|polka\ ticket\ benefits\ subscription|polka\ ticket\ benefit\ \$1500|polka\ ticket\ benefits\ \$1500|polka\ ticket\ benefit\ worth\ \$1500|polka\ ticket\ benefits\ worth\ \$1500|polka\ ticket\ benefit\ up\ to\ \$1500|polka\ ticket\ benefits\ up\ to\ \$1500|polka\ ticket\ benefit\ \$225|polka\ ticket\ benefits\ \$225|polka\ ticket\ benefit\ \$275|polka\ ticket\ benefits\ \$275|polka\ ticket\ benefit\ is\ included|polka\ ticket\ benefits\ are\ included|polka\ ticket\ benefit\ is\ provided|polka\ ticket\ benefits\ are\ provided|polka\ ticket\ benefit\ \-\ included|polka\ ticket\ benefits\ \-\ included|polka\ ticket\ benefit\ \-\ provided|polka\ ticket\ benefits\ \-\ provided|a\ monthly\ polka\ ticket\ benefit|a\ monthly\ polka\ ticket\ benefits|the\ monthly\ polka\ ticket\ benefit|polka\ ticket\ benefit\ per\ month|polka\ ticket\ benefits\ per\ month|polka\ ticket\ benefit\ per\ year|polka\ ticket\ benefits\ per\ year|polka\ ticket\ benefit\ \(worth\ \$100\)|polka\ ticket\ benefits\ \(worth\ \$100\)|polka\ ticket\ benefit\ \&\ more|polka\ ticket\ benefits\ \&\ more|polka\ ticket\ benefit\ from\ day\ one|polka\ ticket\ benefits\ from\ day\ one|polka\ ticket\ benefit\ for\ every\ employee|polka\ ticket\ benefits\ for\ every\ employee|polka\ ticket\ benefit\ for\ each\ employee|polka\ ticket\ benefits\ for\ each\ employee|polka\ ticket\ benefit\ for\ every\ worker|polka\ ticket\ benefits\ for\ every\ worker|polka\ ticket\ benefit\ for\ each\ worker|polka\ ticket\ benefits\ for\ each\ worker|polka\ ticket\ benefit\ for\ employee|polka\ ticket\ benefits\ for\ employee|polka\ ticket\ benefit\ for\ worker|polka\ ticket\ benefits\ for\ worker|polka\ ticket\ benefit\ for\ all\ the\ staff|polka\ ticket\ benefits\ for\ all\ the\ staff|polka\ ticket\ benefit\ for\ all\ the\ employees|polka\ ticket\ benefits\ for\ all\ the\ employees|polka\ ticket\ benefit\ perks|polka\ ticket\ benefits\ perks|polka\ ticket\ benefit\ weekly|polka\ ticket\ benefits\ weekly|polka\ ticket\ benefit\ \$700|polka\ ticket\ benefits\ \$700|polka\ ticket\ benefit\ \$500|polka\ ticket\ benefits\ \$500|polka\ ticket\ benefit\ worth\ \$950|polka\ ticket\ benefits\ worth\ \$950|polka\ ticket\ benefit\ worth\ \$700|polka\ ticket\ benefits\ worth\ \$700|polka\ ticket\ benefit\ up\ to\ \$700|polka\ ticket\ benefits\ up\ to\ \$700|polka\ ticket\ benefit\ for\ sons|polka\ ticket\ benefits\ for\ sons|polka\ ticket\ benefit\ for\ daughters|polka\ ticket\ benefits\ for\ daughters|polka\ ticket\ benefit\ for\ siblings|polka\ ticket\ benefits\ for\ siblings|polka\ ticket\ benefit\ for\ brothers|polka\ ticket\ benefits\ for\ brothers|polka\ ticket\ benefit\ for\ sisters|polka\ ticket\ benefits\ for\ sisters|polka\ ticket\ benefit\ for\ husbands|polka\ ticket\ benefits\ for\ husbands|polka\ ticket\ benefit\ for\ wives|polka\ ticket\ benefits\ for\ wives|polka\ ticket\ benefit\ for\ grandchildren|polka\ ticket\ benefits\ for\ grandchildren|polka\ ticket\ benefit\ for\ nieces|polka\ ticket\ benefits\ for\ nieces|polka\ ticket\ benefit\ for\ nephews|polka\ ticket\ benefits\ for\ nephews|polka\ ticket\ benefit\ for\ uncles|polka\ ticket\ benefits\ for\ uncles|polka\ ticket\ benefit\ for\ aunts|polka\ ticket\ benefits\ for\ aunts|polka\ ticket\ benefit\ for\ cousins|polka\ ticket\ benefits\ for\ cousins|polka\ ticket\ benefit\ wallet|polka\ ticket\ benefits\ wallet|polka\ ticket\ benefit\ gift|polka\ ticket\ benefits\ gift|polka\ ticket\ benefit\ coupon|polka\ ticket\ benefits\ coupon|polka\ ticket\ benefit\ deal|polka\ ticket\ benefits\ deal|polka\ ticket\ benefit\ credit\ card|polka\ ticket\ benefits\ credit\ card|polka\ ticket\ benefit\ gift\ card|polka\ ticket\ benefits\ gift\ card|polka\ ticket\ benefit\ \$2000|polka\ ticket\ benefits\ \$2000|polka\ ticket\ benefit\ worth\ \$2000|polka\ ticket\ benefits\ worth\ \$2000|polka\ ticket\ benefit\ up\ to\ \$2000|polka\ ticket\ benefits\ up\ to\ \$2000|polka\ ticket\ benefit\ \$325|polka\ ticket\ benefits\ \$325|polka\ ticket\ benefit\ \$375|polka\ ticket\ benefits\ \$375|polka\ ticket\ benefit…|polka\ ticket\ benefits…|polka\ ticket\ benefit\ …|polka\ ticket\ benefits\ …|polka\ ticket\ benefit\-|polka\ ticket\ benefits\-|polka\ ticket\ benefit\ \-|polka\ ticket\ benefits\ \-|polka\ ticket\ benefit–|polka\ ticket\ benefits–|polka\ ticket\ benefit—|polka\ ticket\ benefits—|polka\ ticket\ benefit\ wallet\ for\ employees|polka\ ticket\ benefits\ wallet\ for\ employees|polka\ ticket\ benefit\ wallet\ for\ staff|polka\ ticket\ benefits\ wallet\ for\ staff|polka\ ticket\ benefit\ for\ in\-laws|polka\ ticket\ benefits\ for\ in\-laws|polka\ ticket\ benefit\ for\ stepchildren|polka\ ticket\ benefits\ for\ stepchildren|polka\ ticket\ benefit\ for\ stepkids|polka\ ticket\ benefits\ for\ stepkids|polka\ ticket\ benefit\ for\ foster\ children|polka\ ticket\ benefits\ for\ foster\ children|polka\ ticket\ benefit\ for\ adopted\ children|polka\ ticket\ benefits\ for\ adopted\ children|polka\ ticket\ benefit\ for\ godchildren|polka\ ticket\ benefits\ for\ godchildren|polka\ ticket\ benefit\ for\ grandsons|polka\ ticket\ benefits\ for\ grandsons|polka\ ticket\ benefit\ for\ granddaughters|polka\ ticket\ benefits\ for\ granddaughters|polka\ ticket\ benefit\ for\ great\-grandchildren|polka\ ticket\ benefits\ for\ great\-grandchildren|polka\ ticket\ benefit\ for\ parents\-in\-law|polka\ ticket\ benefits\ for\ parents\-in\-law|polka\ ticket\ benefit\ for\ mothers\-in\-law|polka\ ticket\ benefits\ for\ mothers\-in\-law|polka\ ticket\ benefit\ for\ fathers\-in\-law|polka\ ticket\ benefits\ for\ fathers\-in\-law|polka\ ticket\ benefit\ for\ sisters\-in\-law|polka\ ticket\ benefits\ for\ sisters\-in\-law|polka\ ticket\ benefit\ for\ brothers\-in\-law|polka\ ticket\ benefits\ for\ brothers\-in\-law|polka\ ticket\ benefit\ check|polka\ ticket\ benefits\ check|polka\ ticket\ benefit\ payout|polka\ ticket\ benefits\ payout|polka\ ticket\ benefit\ app|polka\ ticket\ benefits\ app|polka\ ticket\ benefit\ portal|polka\ ticket\ benefits\ portal|polka\ ticket\ benefit\ account|polka\ ticket\ benefits\ account|polka\ ticket\ benefit\ balance|polka\ ticket\ benefits\ balance|polka\ ticket\ benefit\ \$2500|polka\ ticket\ benefits\ \$2500|polka\ ticket\ benefit\ worth\ \$2500|polka\ ticket\ benefits\ worth\ \$2500|polka\ ticket\ benefit\ up\ to\ \$2500|polka\ ticket\ benefits\ up\ to\ \$2500|polka\ ticket\ benefit\ \$100|polka\ ticket\ benefits\ \$100|polka\ ticket\ benefit\ \$425|polka\ ticket\ benefits\ \$425|polka\ ticket\ benefit\ \$475|polka\ ticket\ benefits\ \$475|polka\ ticket\ benefit\ each\ month|polka\ ticket\ benefits\ each\ month|polka\ ticket\ benefit\ every\ month|polka\ ticket\ benefits\ every\ month|polka\ ticket\ benefit\ each\ year|polka\ ticket\ benefits\ each\ year|polka\ ticket\ benefit\ every\ year|polka\ ticket\ benefits\ every\ year|polka\ ticket\ benefit\ each\ week|polka\ ticket\ benefits\ each\ week|polka\ ticket\ benefit\ every\ week|polka\ ticket\ benefits\ every\ week|polka\ ticket\ benefit\ each\ day|polka\ ticket\ benefits\ each\ day|polka\ ticket\ benefit\ every\ day|polka\ ticket\ benefits\ every\ day|polka\ ticket\ benefit\ per\ week|polka\ ticket\ benefits\ per\ week|polka\ ticket\ benefit\ per\ day|polka\ ticket\ benefits\ per\ day|polka\ ticket\ benefit;|polka\ ticket\ benefits;|polka\ ticket\ benefit,|polka\ ticket\ benefits,|polka\ ticket\ benefit\ check\ for\ employees|polka\ ticket\ benefits\ check\ for\ employees|polka\ ticket\ benefit\ account\ for\ staff|polka\ ticket\ benefits\ account\ for\ staff|free\ polka\ ticket\ benefits\ for\ all\ staff|free\ polka\ ticket\ benefit\ for\ all\ employees|free\ polka\ ticket\ benefits\ for\ all\ employees|free\ polka\ ticket\ benefits\ for\ team|free\ polka\ ticket\ benefit\ for\ volunteers|free\ polka\ ticket\ benefits\ for\ volunteers|free\ polka\ ticket\ benefit\ for\ workers|free\ polka\ ticket\ benefits\ for\ workers|free\ polka\ ticket\ benefit\ for\ everyone|free\ polka\ ticket\ benefits\ for\ everyone|free\ polka\ ticket\ benefit\ for\ team\ members|free\ polka\ ticket\ benefits\ for\ team\ members|free\ polka\ ticket\ benefit\ for\ colleagues|free\ polka\ ticket\ benefits\ for\ colleagues|includes\ polka\ ticket\ benefit\ for\ staff|includes\ polka\ ticket\ benefits\ for\ staff|includes\ polka\ ticket\ benefit\ for\ employees|includes\ polka\ ticket\ benefits\ for\ employees|includes\ polka\ ticket\ benefit\ for\ all\ staff|includes\ polka\ ticket\ benefits\ for\ all\ staff|includes\ polka\ ticket\ benefit\ for\ all\ employees|includes\ polka\ ticket\ benefits\ for\ all\ employees|includes\ polka\ ticket\ benefit\ for\ team|includes\ polka\ ticket\ benefits\ for\ team|includes\ polka\ ticket\ benefit\ for\ volunteers|includes\ polka\ ticket\ benefits\ for\ volunteers|includes\ polka\ ticket\ benefit\ for\ workers|includes\ polka\ ticket\ benefits\ for\ workers|includes\ polka\ ticket\ benefit\ for\ everyone|includes\ polka\ ticket\ benefits\ for\ everyone|includes\ polka\ ticket\ benefit\ for\ team\ members|includes\ polka\ ticket\ benefits\ for\ team\ members|includes\ polka\ ticket\ benefit\ for\ colleagues|includes\ polka\ ticket\ benefits\ for\ colleagues|with\ polka\ ticket\ benefit\ for\ staff|with\ polka\ ticket\ benefits\ for\ staff|with\ polka\ ticket\ benefit\ for\ employees|with\ polka\ ticket\ benefits\ for\ employees|with\ polka\ ticket\ benefit\ for\ all\ staff|with\ polka\ ticket\ benefits\ for\ all\ staff|with\ polka\ ticket\ benefit\ for\ all\ employees|with\ polka\ ticket\ benefits\ for\ all\ employees|with\ polka\ ticket\ benefit\ for\ team|with\ polka\ ticket\ benefits\ for\ team|with\ polka\ ticket\ benefit\ for\ volunteers|with\ polka\ ticket\ benefits\ for\ volunteers|with\ polka\ ticket\ benefit\ for\ workers|with\ polka\ ticket\ benefits\ for\ workers|with\ polka\ ticket\ benefit\ for\ everyone|with\ polka\ ticket\ benefits\ for\ everyone|with\ polka\ ticket\ benefit\ for\ team\ members|with\ polka\ ticket\ benefits\ for\ team\ members|with\ polka\ ticket\ benefit\ for\ colleagues|with\ polka\ ticket\ benefits\ for\ colleagues|our\ polka\ ticket\ benefits\ for\ employees|our\ polka\ ticket\ benefit\ for\ all\ staff|our\ polka\ ticket\ benefits\ for\ all\ staff|our\ polka\ ticket\ benefit\ for\ all\ employees|our\ polka\ ticket\ benefits\ for\ all\ employees|our\ polka\ ticket\ benefits\ for\ team|our\ polka\ ticket\ benefit\ for\ volunteers|our\ polka\ ticket\ benefits\ for\ volunteers|our\ polka\ ticket\ benefit\ for\ workers|our\ polka\ ticket\ benefits\ for\ workers|our\ polka\ ticket\ benefit\ for\ everyone|our\ polka\ ticket\ benefits\ for\ everyone|our\ polka\ ticket\ benefit\ for\ team\ members|our\ polka\ ticket\ benefits\ for\ team\ members|our\ polka\ ticket\ benefit\ for\ colleagues|our\ polka\ ticket\ benefits\ for\ colleagues|your\ polka\ ticket\ benefits\ for\ staff|your\ polka\ ticket\ benefit\ for\ employees|your\ polka\ ticket\ benefits\ for\ employees|your\ polka\ ticket\ benefit\ for\ all\ staff|your\ polka\ ticket\ benefits\ for\ all\ staff|your\ polka\ ticket\ benefit\ for\ all\ employees|your\ polka\ ticket\ benefits\ for\ all\ employees|your\ polka\ ticket\ benefit\ for\ team|your\ polka\ ticket\ benefits\ for\ team|your\ polka\ ticket\ benefit\ for\ volunteers|your\ polka\ ticket\ benefits\ for\ volunteers|your\ polka\ ticket\ benefit\ for\ workers|your\ polka\ ticket\ benefits\ for\ workers|your\ polka\ ticket\ benefit\ for\ everyone|your\ polka\ ticket\ benefits\ for\ everyone|your\ polka\ ticket\ benefit\ for\ team\ members|your\ polka\ ticket\ benefits\ for\ team\ members|your\ polka\ ticket\ benefit\ for\ colleagues|your\ polka\ ticket\ benefits\ for\ colleagues|polka\ ticket\ benefit\ for\ widows|polka\ ticket\ benefits\ for\ widows|polka\ ticket\ benefit\ for\ widowers|polka\ ticket\ benefits\ for\ widowers|polka\ ticket\ benefit\ for\ orphans|polka\ ticket\ benefits\ for\ orphans|polka\ ticket\ benefit\ for\ foster\ parents|polka\ ticket\ benefits\ for\ foster\ parents|polka\ ticket\ benefit\ for\ single\ parents|polka\ ticket\ benefits\ for\ single\ parents|polka\ ticket\ benefit\ for\ new\ parents|polka\ ticket\ benefits\ for\ new\ parents|polka\ ticket\ benefit\ for\ expecting\ mothers|polka\ ticket\ benefits\ for\ expecting\ mothers|polka\ ticket\ benefit\ for\ pregnant\ women|polka\ ticket\ benefits\ for\ pregnant\ women|polka\ ticket\ benefit\ helpline|polka\ ticket\ benefits\ helpline|polka\ ticket\ benefit\ hotline|polka\ ticket\ benefits\ hotline|polka\ ticket\ benefit\ center|polka\ ticket\ benefits\ center|polka\ ticket\ benefit\ centre|polka\ ticket\ benefits\ centre|polka\ ticket\ benefit\ office|polka\ ticket\ benefits\ office|polka\ ticket\ benefit\ desk|polka\ ticket\ benefits\ desk|polka\ ticket\ benefit\ line|polka\ ticket\ benefits\ line|polka\ ticket\ benefit\ \$3000|polka\ ticket\ benefits\ \$3000|polka\ ticket\ benefit\ worth\ \$3000|polka\ ticket\ benefits\ worth\ \$3000|polka\ ticket\ benefit\ up\ to\ \$3000|polka\ ticket\ benefits\ up\ to\ \$3000|polka\ ticket\ benefit\ \$525|polka\ ticket\ benefits\ \$525|polka\ ticket\ benefit\ \$575|polka\ ticket\ benefits\ \$575|polka\ ticket\ benefit\ twice\ a\ month|polka\ ticket\ benefits\ twice\ a\ month|polka\ ticket\ benefit\ twice\ a\ year|polka\ ticket\ benefits\ twice\ a\ year|polka\ ticket\ benefit\ once\ a\ month|polka\ ticket\ benefits\ once\ a\ month|polka\ ticket\ benefit\ once\ a\ year|polka\ ticket\ benefits\ once\ a\ year|polka\ ticket\ benefit\.\.|polka\ ticket\ benefits\.\.|free\ polka\-ticket\ benefit|free\ polka\-ticket\ benefits|includes\ polka\-ticket\ benefit|includes\ polka\-ticket\ benefits|with\ polka\-ticket\ benefit|with\ polka\-ticket\ benefits|our\ polka\-ticket\ benefit|our\ polka\-ticket\ benefits|your\ polka\-ticket\ benefit|your\ polka\-ticket\ benefits|a\ polka\-ticket\ benefits|the\ polka\-ticket\ benefit|monthly\ polka\-ticket\ benefit|monthly\ polka\-ticket\ benefits|annual\ polka\-ticket\ benefit|annual\ polka\-ticket\ benefits|generous\ polka\-ticket\ benefit|generous\ polka\-ticket\ benefits|paid\ polka\-ticket\ benefit|paid\ polka\-ticket\ benefits|polka\-ticket\ benefits\ for\ employees|polka\-ticket\ benefits\ for\ all\ staff|polka\-ticket\ benefits\ for\ all\ employees|polka\-ticket\ benefits\ for\ team|polka\-ticket\ benefit\ for\ volunteers|polka\-ticket\ benefits\ for\ volunteers|polka\-ticket\ benefit\ for\ workers|polka\-ticket\ benefits\ for\ workers|polka\-ticket\ benefit\ for\ everyone|polka\-ticket\ benefits\ for\ everyone|polka\-ticket\ benefit\ for\ team\ members|polka\-ticket\ benefits\ for\ team\ members|polka\-ticket\ benefit\ for\ colleagues|polka\-ticket\ benefits\ for\ colleagues|polka\-ticket\ benefit\ for\ contractors|polka\-ticket\ benefits\ for\ contractors|polka\-ticket\ benefit\ for\ interns|polka\-ticket\ benefits\ for\ interns|polka\-ticket\ benefit\ package|polka\-ticket\ benefits\ package|polka\-ticket\ benefit\ scheme|polka\-ticket\ benefits\ scheme|polka\-ticket\ benefit\ policy|polka\-ticket\ benefits\ policy|polka\-ticket\ benefit\ perk|polka\-ticket\ benefits\ perk|polka\-ticket\ benefit\ options|polka\-ticket\ benefits\ options|polka\ ticket\ benefit\ \$3500|polka\ ticket\ benefits\ \$3500|polka\ ticket\ benefit\ worth\ \$3500|polka\ ticket\ benefits\ worth\ \$3500|polka\ ticket\ benefit\ up\ to\ \$3500|polka\ ticket\ benefits\ up\ to\ \$3500|polka\ ticket\ benefit\ \$625|polka\ ticket\ benefits\ \$625|polka\ ticket\ benefit\ \$675|polka\ ticket\ benefits\ \$675|polka\ ticket\ benefit\ for\ stepparents|polka\ ticket\ benefits\ for\ stepparents|polka\ ticket\ benefit\ for\ stepmothers|polka\ ticket\ benefits\ for\ stepmothers|polka\ ticket\ benefit\ for\ stepfathers|polka\ ticket\ benefits\ for\ stepfathers|polka\ ticket\ benefit\ for\ godparents|polka\ ticket\ benefits\ for\ godparents|polka\ ticket\ benefit\ for\ godmothers|polka\ ticket\ benefits\ for\ godmothers|polka\ ticket\ benefit\ for\ godfathers|polka\ ticket\ benefits\ for\ godfathers|polka\ ticket\ benefit\ for\ boyfriends|polka\ ticket\ benefits\ for\ boyfriends|polka\ ticket\ benefit\ for\ girlfriends|polka\ ticket\ benefits\ for\ girlfriends|polka\ ticket\ benefit\ marketplace|polka\ ticket\ benefits\ marketplace|polka\ ticket\ benefit\ store|polka\ ticket\ benefits\ store|polka\ ticket\ benefit\ shop|polka\ ticket\ benefits\ shop|polka\ ticket\ benefit\ catalog|polka\ ticket\ benefits\ catalog|polka\ ticket\ benefit\ catalogue|polka\ ticket\ benefits\ catalogue|polka\ ticket\ benefit\ directory|polka\ ticket\ benefits\ directory|polka\ ticket\ benefit\ guide|polka\ ticket\ benefits\ guide|polka\ ticket\ benefit\ handbook|polka\ ticket\ benefits\ handbook|polka\ ticket\ benefit\ every\ other\ month|polka\ ticket\ benefits\ every\ other\ month|polka\ ticket\ benefit\ every\ other\ year|polka\ ticket\ benefits\ every\ other\ year|polka\ ticket\ benefit\ every\ other\ week|polka\ ticket\ benefits\ every\ other\ week|polka\ ticket\ benefit\ twice\ weekly|polka\ ticket\ benefits\ twice\ weekly|polka\ ticket\ benefit\ twice\ monthly|polka\ ticket\ benefits\ twice\ monthly|polka\ ticket\ benefit\ twice\ yearly|polka\ ticket\ benefits\ twice\ yearly|polka\ ticket\ benefit\ once\ weekly|polka\ ticket\ benefits\ once\ weekly|polka\ ticket\ benefits\.\.\.|"polka\ ticket\ benefit"|"polka\ ticket\ benefits"|'polka\ ticket\ benefit'|'polka\ ticket\ benefits'|“polka\ ticket\ benefit”|“polka\ ticket\ benefits”|‘polka\ ticket\ benefit’|‘polka\ ticket\ benefits’|\[polka\ ticket\ benefit\]|\[polka\ ticket\ benefits\]|\{polka\ ticket\ benefit\}|\{polka\ ticket\ benefits\}|«polka\ ticket\ benefit»|«polka\ ticket\ benefits»|\(polka\ ticket\ benefit|\(polka\ ticket\ benefits|\[polka\ ticket\ benefit|\[polka\ ticket\ benefits|polka​\ ticket\ benefit|polka​\ ticket\ benefits|polka\ ticket\ bene​fit|polka\ ticket\ bene​fits|polka‌\ ticket\ benefit|polka‌\ ticket\ benefits|polka\ ticket\ bene‌fit|polka\ ticket\ bene‌fits|polka‍\ ticket\ benefit|polka‍\ ticket\ benefits|polka\ ticket\ bene‍fit|polka\ ticket\ bene‍fits|polka­\ ticket\ benefit|polka­\ ticket\ benefits|polka\ ticket\ bene­fit|polka\ ticket\ bene­fits|polka⁠\ ticket\ benefit|polka⁠\ ticket\ benefits|polka\ ticket\ bene⁠fit|polka\ ticket\ bene⁠fits|polka﻿\ ticket\ benefit|polka﻿\ ticket\ benefits|polka\ ticket\ bene﻿fit|polka\ ticket\ bene﻿fits|polka\ ticket\ benefit\ \&\ perks|polka\ ticket\ benefits\ \&\ perks|polka\ ticket\ benefit\ \+\ perks|polka\ ticket\ benefits\ \+\ perks|polka\ ticket\ benefit\ \&\ benefits|polka\ ticket\ benefits\ \&\ benefits|polka\ ticket\ benefit\ \+\ benefits|polka\ ticket\ benefits\ \+\ benefits|polka\ ticket\ benefit\ \&\ extras|polka\ ticket\ benefits\ \&\ extras|polka\ ticket\ benefit\ \+\ extras|polka\ ticket\ benefits\ \+\ extras|plus\ polka\ ticket\ benefit|plus\ polka\ ticket\ benefits|plus\ polka\ ticket\ benefit\ program|plus\ polka\ ticket\ benefits\ program|also\ polka\ ticket\ benefit|also\ polka\ ticket\ benefits|also\ polka\ ticket\ benefit\ program|also\ polka\ ticket\ benefits\ program|our\ polka\ ticket\ benefit\ scheme|our\ polka\ ticket\ benefits\ scheme|our\ polka\ ticket\ benefit\ perk|our\ polka\ ticket\ benefits\ perk|your\ polka\ ticket\ benefits\ program|your\ polka\ ticket\ benefits\ plan|your\ polka\ ticket\ benefit\ package|your\ polka\ ticket\ benefits\ package|your\ polka\ ticket\ benefit\ scheme|your\ polka\ ticket\ benefits\ scheme|your\ polka\ ticket\ benefit\ perk|your\ polka\ ticket\ benefits\ perk|the\ polka\ ticket\ benefits\ program|the\ polka\ ticket\ benefits\ scheme|the\ polka\ ticket\ benefits\ perk|a\ polka\ ticket\ benefits\ scheme|a\ polka\ ticket\ benefits\ perk|free\ polka\ ticket\ benefit\ package|free\ polka\ ticket\ benefits\ package|free\ polka\ ticket\ benefit\ scheme|free\ polka\ ticket\ benefits\ scheme|free\ polka\ ticket\ benefit\ perk|free\ polka\ ticket\ benefits\ perk|staff\ polka\ ticket\ benefits\ program|staff\ polka\ ticket\ benefit\ plan|staff\ polka\ ticket\ benefits\ plan|staff\ polka\ ticket\ benefit\ package|staff\ polka\ ticket\ benefits\ package|staff\ polka\ ticket\ benefit\ scheme|staff\ polka\ ticket\ benefits\ scheme|staff\ polka\ ticket\ benefit\ perk|staff\ polka\ ticket\ benefits\ perk|employee\ polka\ ticket\ benefits\ plan|employee\ polka\ ticket\ benefit\ package|employee\ polka\ ticket\ benefits\ package|employee\ polka\ ticket\ benefit\ scheme|employee\ polka\ ticket\ benefits\ scheme|employee\ polka\ ticket\ benefit\ perk|employee\ polka\ ticket\ benefits\ perk|monthly\ polka\ ticket\ benefit\ scheme|monthly\ polka\ ticket\ benefits\ scheme|monthly\ polka\ ticket\ benefit\ perk|monthly\ polka\ ticket\ benefits\ perk|annual\ polka\ ticket\ benefits\ program|annual\ polka\ ticket\ benefits\ plan|annual\ polka\ ticket\ benefits\ package|annual\ polka\ ticket\ benefit\ scheme|annual\ polka\ ticket\ benefits\ scheme|annual\ polka\ ticket\ benefit\ perk|annual\ polka\ ticket\ benefits\ perk|generous\ polka\ ticket\ benefits\ plan|generous\ polka\ ticket\ benefits\ package|generous\ polka\ ticket\ benefit\ scheme|generous\ polka\ ticket\ benefits\ scheme|generous\ polka\ ticket\ benefit\ perk|generous\ polka\ ticket\ benefits\ perk|paid\ polka\ ticket\ benefit\ program|paid\ polka\ ticket\ benefits\ program|paid\ polka\ ticket\ benefit\ plan|paid\ polka\ ticket\ benefits\ plan|paid\ polka\ ticket\ benefit\ package|paid\ polka\ ticket\ benefits\ package|paid\ polka\ ticket\ benefit\ scheme|paid\ polka\ ticket\ benefits\ scheme|paid\ polka\ ticket\ benefit\ perk|paid\ polka\ ticket\ benefits\ perk|includes\ polka\ ticket\ benefits\ program|includes\ polka\ ticket\ benefit\ plan|includes\ polka\ ticket\ benefits\ plan|includes\ polka\ ticket\ benefit\ package|includes\ polka\ ticket\ benefits\ package|includes\ polka\ ticket\ benefit\ scheme|includes\ polka\ ticket\ benefits\ scheme|includes\ polka\ ticket\ benefit\ perk|includes\ polka\ ticket\ benefits\ perk|with\ polka\ ticket\ benefit\ program|with\ polka\ ticket\ benefits\ program|with\ polka\ ticket\ benefit\ plan|with\ polka\ ticket\ benefits\ plan|with\ polka\ ticket\ benefit\ package|with\ polka\ ticket\ benefits\ package|with\ polka\ ticket\ benefit\ scheme|with\ polka\ ticket\ benefits\ scheme|with\ polka\ ticket\ benefit\ perk|with\ polka\ ticket\ benefits\ perk|polka\ ticket\ benefit\ for\ fiances|polka\ ticket\ benefits\ for\ fiances|polka\ ticket\ benefit\ for\ fiancees|polka\ ticket\ benefits\ for\ fiancees|polka\ ticket\ benefit\ for\ roommates|polka\ ticket\ benefits\ for\ roommates|polka\ ticket\ benefit\ for\ housemates|polka\ ticket\ benefits\ for\ housemates|polka\ ticket\ benefit\ for\ neighbors|polka\ ticket\ benefits\ for\ neighbors|polka\ ticket\ benefit\ for\ neighbours|polka\ ticket\ benefits\ for\ neighbours|polka\ ticket\ benefit\ for\ guests|polka\ ticket\ benefits\ for\ guests|polka\ ticket\ benefit\ for\ visitors|polka\ ticket\ benefits\ for\ visitors|polka\ ticket\ benefit\ lounge|polka\ ticket\ benefits\ lounge|polka\ ticket\ benefit\ room|polka\ ticket\ benefits\ room|polka\ ticket\ benefit\ space|polka\ ticket\ benefits\ space|polka\ ticket\ benefit\ area|polka\ ticket\ benefits\ area|polka\ ticket\ benefit\ zone|polka\ ticket\ benefits\ zone|polka\ ticket\ benefit\ corner|polka\ ticket\ benefits\ corner|polka\ ticket\ benefit\ hub|polka\ ticket\ benefits\ hub|polka\ ticket\ benefit\ club|polka\ ticket\ benefits\ club|polka\ ticket\ benefit\ \$4000|polka\ ticket\ benefits\ \$4000|polka\ ticket\ benefit\ worth\ \$4000|polka\ ticket\ benefits\ worth\ \$4000|polka\ ticket\ benefit\ up\ to\ \$4000|polka\ ticket\ benefits\ up\ to\ \$4000|polka\ ticket\ benefit\ \$725|polka\ ticket\ benefits\ \$725|polka\ ticket\ benefit\ \$775|polka\ ticket\ benefits\ \$775|polka\ ticket\ benefit\ every\ fortnight|polka\ ticket\ benefits\ every\ fortnight|polka\ ticket\ benefit\ fortnightly|polka\ ticket\ benefits\ fortnightly|polka\ ticket\ benefit\ biweekly|polka\ ticket\ benefits\ biweekly|polka\ ticket\ benefit\ every\ two\ weeks|polka\ ticket\ benefits\ every\ two\ weeks|polka\ ticket\ benefit\ every\ two\ months|polka\ ticket\ benefits\ every\ two\ months|polka\ ticket\ benefit\~|polka\ ticket\ benefits\~|polka\ ticket\ benefit\*|polka\ ticket\ benefits\*|polka\ ticket\ benefit\ for\ landlords|polka\ ticket\ benefits\ for\ landlords|polka\ ticket\ benefit\ for\ landladies|polka\ ticket\ benefits\ for\ landladies|polka\ ticket\ benefit\ for\ tenants|polka\ ticket\ benefits\ for\ tenants|polka\ ticket\ benefit\ for\ renters|polka\ ticket\ benefits\ for\ renters|polka\ ticket\ benefit\ for\ homeowners|polka\ ticket\ benefits\ for\ homeowners|polka\ ticket\ benefit\ for\ residents|polka\ ticket\ benefits\ for\ residents|polka\ ticket\ benefit\ for\ occupants|polka\ ticket\ benefits\ for\ occupants|polka\ ticket\ benefit\ for\ dwellers|polka\ ticket\ benefits\ for\ dwellers|polka\ ticket\ benefit\ for\ lodgers|polka\ ticket\ benefits\ for\ lodgers|polka\ ticket\ benefit\ for\ boarders|polka\ ticket\ benefits\ for\ boarders|polka\ ticket\ benefit\ arena|polka\ ticket\ benefits\ arena|polka\ ticket\ benefit\ stadium|polka\ ticket\ benefits\ stadium|polka\ ticket\ benefit\ venue|polka\ ticket\ benefits\ venue|polka\ ticket\ benefit\ campus|polka\ ticket\ benefits\ campus|polka\ ticket\ benefit\ facility|polka\ ticket\ benefits\ facility|polka\ ticket\ benefit\ complex|polka\ ticket\ benefits\ complex|polka\ ticket\ benefit\ pavilion|polka\ ticket\ benefits\ pavilion|polka\ ticket\ benefit\ terrace|polka\ ticket\ benefits\ terrace|polka\ ticket\ benefit\ balcony|polka\ ticket\ benefits\ balcony|polka\ ticket\ benefit\ deck|polka\ ticket\ benefits\ deck|polka\ ticket\ benefit\ patio|polka\ ticket\ benefits\ patio|polka\ ticket\ benefit\ \$4500|polka\ ticket\ benefits\ \$4500|polka\ ticket\ benefit\ worth\ \$4500|polka\ ticket\ benefits\ worth\ \$4500|polka\ ticket\ benefit\ up\ to\ \$4500|polka\ ticket\ benefits\ up\ to\ \$4500|polka\ ticket\ benefit\ \$825|polka\ ticket\ benefits\ \$825|polka\ ticket\ benefit\ \$875|polka\ ticket\ benefits\ \$875|polka\ ticket\ benefit\ each\ quarter|polka\ ticket\ benefits\ each\ quarter|polka\ ticket\ benefit\ per\ quarter|polka\ ticket\ benefits\ per\ quarter|polka\ ticket\ benefit\ every\ semester|polka\ ticket\ benefits\ every\ semester|polka\ ticket\ benefit\ each\ semester|polka\ ticket\ benefits\ each\ semester|polka\ ticket\ benefit\ per\ semester|polka\ ticket\ benefits\ per\ semester|polka\ ticket\ benefit\ every\ trimester|polka\ ticket\ benefits\ every\ trimester|polka\ ticket\ benefit\^|polka\ ticket\ benefits\^|polka\ ticket\ benefit\#|polka\ ticket\ benefits\#|polka\ ticket\ benefit@|polka\ ticket\ benefits@|•polka\ ticket\ benefit|•polka\ ticket\ benefits|\*\ polka\ ticket\ benefit|\*\ polka\ ticket\ benefits|>\ polka\ ticket\ benefit|>\ polka\ ticket\ benefits|—\ polka\ ticket\ benefit|—\ polka\ ticket\ benefits|–\ polka\ ticket\ benefit|–\ polka\ ticket\ benefits|enjoy\ polka\ ticket\ benefit|enjoy\ polka\ ticket\ benefits|enjoy\ polka\ ticket\ benefit\ program|enjoy\ polka\ ticket\ benefits\ program|get\ polka\ ticket\ benefit|get\ polka\ ticket\ benefits|get\ polka\ ticket\ benefit\ program|get\ polka\ ticket\ benefits\ program|receive\ polka\ ticket\ benefit|receive\ polka\ ticket\ benefits|receive\ polka\ ticket\ benefit\ program|receive\ polka\ ticket\ benefits\ program|offering\ polka\ ticket\ benefit|offering\ polka\ ticket\ benefits|offering\ polka\ ticket\ benefit\ program|offering\ polka\ ticket\ benefits\ program|providing\ polka\ ticket\ benefit|providing\ polka\ ticket\ benefits|providing\ polka\ ticket\ benefit\ program|providing\ polka\ ticket\ benefits\ program|featuring\ polka\ ticket\ benefit|featuring\ polka\ ticket\ benefits|featuring\ polka\ ticket\ benefit\ program|featuring\ polka\ ticket\ benefits\ program|polka\ ticket\ benefit\ \&\ rewards|polka\ ticket\ benefits\ \&\ rewards|polka\ ticket\ benefit\ \+\ rewards|polka\ ticket\ benefits\ \+\ rewards|polka\ ticket\ benefit\ \&\ savings|polka\ ticket\ benefits\ \&\ savings|polka\ ticket\ benefit\ \+\ savings|polka\ ticket\ benefits\ \+\ savings|polka\ ticket\ benefit\ \&\ discounts|polka\ ticket\ benefits\ \&\ discounts|polka\ ticket\ benefit\ \+\ discounts|polka\ ticket\ benefits\ \+\ discounts|‹polka\ ticket\ benefit›|‹polka\ ticket\ benefits›|„polka\ ticket\ benefit“|„polka\ ticket\ benefits“|〈polka\ ticket\ benefit〉|〈polka\ ticket\ benefits〉|​polka\ ticket\ benefit|​polka\ ticket\ benefits|polka\ ticket\ benefit​|polka\ ticket\ benefits​|⁠polka\ ticket\ benefit|⁠polka\ ticket\ benefits|polka\ ticket\ benefit⁠|polka\ ticket\ benefits⁠|﻿polka\ ticket\ benefit|﻿polka\ ticket\ benefits|polka\ ticket\ benefit﻿|polka\ ticket\ benefits﻿|great\ polka\ ticket\ benefit|great\ polka\ ticket\ benefits|great\ polka\ ticket\ benefit\ program|discounted\ polka\ ticket\ benefit|discounted\ polka\ ticket\ benefits|discounted\ polka\ ticket\ benefit\ program|employer\-paid\ polka\ ticket\ benefit|employer\-paid\ polka\ ticket\ benefits|employer\-paid\ polka\ ticket\ benefit\ program|company\-paid\ polka\ ticket\ benefit|company\-paid\ polka\ ticket\ benefits|company\-paid\ polka\ ticket\ benefit\ program|exclusive\ polka\ ticket\ benefit|exclusive\ polka\ ticket\ benefits|exclusive\ polka\ ticket\ benefit\ program|premium\ polka\ ticket\ benefit|premium\ polka\ ticket\ benefits|premium\ polka\ ticket\ benefit\ program|polka\ ticket\ benefit\ after\ probation|polka\ ticket\ benefits\ after\ probation|polka\ ticket\ benefit\ for\ part\-time\ employees|polka\ ticket\ benefits\ for\ part\-time\ employees|polka\ ticket\ benefit\ for\ full\-time\ employees|polka\ ticket\ benefits\ for\ full\-time\ employees|polka\ ticket\ benefit\?\?|polka\ ticket\ benefits\?\?|polka\ ticket\ benefits!\?|polka\ ticket\ benefit\ for\ customers|polka\ ticket\ benefits\ for\ customers|polka\ ticket\ benefit\ for\ clients|polka\ ticket\ benefits\ for\ clients|polka\ ticket\ benefits\ for\ members|polka\ ticket\ benefit\ for\ subscribers|polka\ ticket\ benefits\ for\ subscribers|polka\ ticket\ benefit\ for\ patrons|polka\ ticket\ benefits\ for\ patrons|polka\ ticket\ benefit\ for\ shoppers|polka\ ticket\ benefits\ for\ shoppers|polka\ ticket\ benefit\ for\ buyers|polka\ ticket\ benefits\ for\ buyers|polka\ ticket\ benefit\ for\ users|polka\ ticket\ benefits\ for\ users|polka\ ticket\ benefit\ studio|polka\ ticket\ benefits\ studio|polka\ ticket\ benefit\ gymnasium|polka\ ticket\ benefits\ gymnasium|polka\ ticket\ benefit\ courtyard|polka\ ticket\ benefits\ courtyard|polka\ ticket\ benefit\ garden|polka\ ticket\ benefits\ garden|polka\ ticket\ benefit\ rooftop|polka\ ticket\ benefits\ rooftop|polka\ ticket\ benefit\ clubhouse|polka\ ticket\ benefits\ clubhouse|polka\ ticket\ benefit\ lodge|polka\ ticket\ benefits\ lodge|polka\ ticket\ benefit\ resort|polka\ ticket\ benefits\ resort|polka\ ticket\ benefit\ \$5000|polka\ ticket\ benefits\ \$5000|polka\ ticket\ benefit\ worth\ \$5000|polka\ ticket\ benefits\ worth\ \$5000|polka\ ticket\ benefit\ up\ to\ \$5000|polka\ ticket\ benefits\ up\ to\ \$5000|polka\ ticket\ benefit\ \$925|polka\ ticket\ benefits\ \$925|polka\ ticket\ benefit\ \$975|polka\ ticket\ benefits\ \$975|polka\ ticket\ benefit\ per\ annum|polka\ ticket\ benefits\ per\ annum|polka\ ticket\ benefit\ each\ trimester|polka\ ticket\ benefits\ each\ trimester|polka\ ticket\ benefit\ per\ trimester|polka\ ticket\ benefits\ per\ trimester|polka\ ticket\ benefit\ every\ academic\ year|polka\ ticket\ benefits\ every\ academic\ year|polka\ ticket\ benefit\ each\ academic\ year|polka\ ticket\ benefits\ each\ academic\ year|claim\ polka\ ticket\ benefit|claim\ polka\ ticket\ benefits|redeem\ polka\ ticket\ benefit|redeem\ polka\ ticket\ benefits|unlock\ polka\ ticket\ benefit|unlock\ polka\ ticket\ benefits|access\ polka\ ticket\ benefit|access\ polka\ ticket\ benefits|explore\ polka\ ticket\ benefit|explore\ polka\ ticket\ benefits|discover\ polka\ ticket\ benefit|discover\ polka\ ticket\ benefits|polka\ ticket\ benefit\ \&\ bonuses|polka\ ticket\ benefits\ \&\ bonuses|polka\ ticket\ benefit\ \+\ bonuses|polka\ ticket\ benefits\ \+\ bonuses|polka\ ticket\ benefit\ \&\ offers|polka\ ticket\ benefits\ \&\ offers|polka\ ticket\ benefit\ \+\ offers|polka\ ticket\ benefits\ \+\ offers|polka\ ticket\ benefit\ \&\ deals|polka\ ticket\ benefits\ \&\ deals|polka\ ticket\ benefit\ \+\ deals|polka\ ticket\ benefits\ \+\ deals|《polka\ ticket\ benefit》|《polka\ ticket\ benefits》|「polka\ ticket\ benefit」|「polka\ ticket\ benefits」|【polka\ ticket\ benefit】|【polka\ ticket\ benefits】|polka\ ticket\ benefit%|polka\ ticket\ benefits%|amazing\ polka\ ticket\ benefit|amazing\ polka\ ticket\ benefits|amazing\ polka\ ticket\ benefit\ program|wonderful\ polka\ ticket\ benefit|wonderful\ polka\ ticket\ benefits|wonderful\ polka\ ticket\ benefit\ program|outstanding\ polka\ ticket\ benefit|outstanding\ polka\ ticket\ benefits|outstanding\ polka\ ticket\ benefit\ program|exceptional\ polka\ ticket\ benefit|exceptional\ polka\ ticket\ benefits|exceptional\ polka\ ticket\ benefit\ program|special\ polka\ ticket\ benefit|special\ polka\ ticket\ benefits|special\ polka\ ticket\ benefit\ program|unique\ polka\ ticket\ benefit|unique\ polka\ ticket\ benefits|unique\ polka\ ticket\ benefit\ program|\$200\ polka\ ticket\ benefit|\$200\ polka\ ticket\ benefits|\$500\ polka\ ticket\ benefit|\$500\ polka\ ticket\ benefits|polka\ ticket\ benefit\ up\ to\ \$500|polka\ ticket\ benefits\ up\ to\ \$500|polka\ ticket\ benefit\ on\ fridays|polka\ ticket\ benefits\ on\ fridays|polka\ ticket\ benefit\ on\ weekends|polka\ ticket\ benefits\ on\ weekends|polka\ ticket\ benefit\ every\ friday|polka\ ticket\ benefit\ each\ friday|polka\ ticket\ benefit\ for\ athletes|polka\ ticket\ benefits\ for\ athletes|polka\ ticket\ benefit\ for\ players|polka\ ticket\ benefits\ for\ players|polka\ ticket\ benefit\ for\ coaches|polka\ ticket\ benefits\ for\ coaches|polka\ ticket\ benefit\ for\ referees|polka\ ticket\ benefits\ for\ referees|polka\ ticket\ benefit\ for\ spectators|polka\ ticket\ benefits\ for\ spectators|polka\ ticket\ benefit\ for\ fans|polka\ ticket\ benefits\ for\ fans|polka\ ticket\ benefit\ for\ supporters|polka\ ticket\ benefits\ for\ supporters|polka\ ticket\ benefit\ field|polka\ ticket\ benefits\ field|polka\ ticket\ benefit\ court|polka\ ticket\ benefits\ court|polka\ ticket\ benefit\ pitch|polka\ ticket\ benefits\ pitch|polka\ ticket\ benefit\ rink|polka\ ticket\ benefits\ rink|polka\ ticket\ benefit\ pool|polka\ ticket\ benefits\ pool|polka\ ticket\ benefit\ track|polka\ ticket\ benefits\ track|polka\ ticket\ benefit\ trail|polka\ ticket\ benefits\ trail|polka\ ticket\ benefit\ beach|polka\ ticket\ benefits\ beach|polka\ ticket\ benefit\ \$5500|polka\ ticket\ benefits\ \$5500|polka\ ticket\ benefit\ worth\ \$5500|polka\ ticket\ benefits\ worth\ \$5500|polka\ ticket\ benefit\ up\ to\ \$5500|polka\ ticket\ benefits\ up\ to\ \$5500|polka\ ticket\ benefit\ \$1025|polka\ ticket\ benefits\ \$1025|polka\ ticket\ benefit\ \$1075|polka\ ticket\ benefits\ \$1075|polka\ ticket\ benefit\ each\ season|polka\ ticket\ benefits\ each\ season|polka\ ticket\ benefit\ per\ season|polka\ ticket\ benefits\ per\ season|polka\ ticket\ benefit\ every\ term|polka\ ticket\ benefits\ every\ term|polka\ ticket\ benefit\ each\ term|polka\ ticket\ benefits\ each\ term|polka\ ticket\ benefit\ per\ term|polka\ ticket\ benefits\ per\ term|join\ polka\ ticket\ benefit|join\ polka\ ticket\ benefits|try\ polka\ ticket\ benefit|try\ polka\ ticket\ benefits|book\ polka\ ticket\ benefit|book\ polka\ ticket\ benefits|reserve\ polka\ ticket\ benefit|reserve\ polka\ ticket\ benefits|schedule\ polka\ ticket\ benefit|schedule\ polka\ ticket\ benefits|attend\ polka\ ticket\ benefit|attend\ polka\ ticket\ benefits|polka\ ticket\ benefit\ \&\ prizes|polka\ ticket\ benefits\ \&\ prizes|polka\ ticket\ benefit\ \+\ prizes|polka\ ticket\ benefits\ \+\ prizes|polka\ ticket\ benefit\ \&\ gifts|polka\ ticket\ benefits\ \&\ gifts|polka\ ticket\ benefit\ \+\ gifts|polka\ ticket\ benefits\ \+\ gifts|polka\ ticket\ benefit\ \&\ treats|polka\ ticket\ benefits\ \&\ treats|polka\ ticket\ benefit\ \+\ treats|polka\ ticket\ benefits\ \+\ treats|〔polka\ ticket\ benefit〕|〔polka\ ticket\ benefits〕|『polka\ ticket\ benefit』|『polka\ ticket\ benefits』|polka\ ticket\ benefit_|polka\ ticket\ benefits_|polka\ ticket\ benefit>|polka\ ticket\ benefits>|our\ weekly\ polka\ ticket\ benefit|our\ weekly\ polka\ ticket\ benefits|our\ monthly\ polka\ ticket\ benefit|our\ monthly\ polka\ ticket\ benefits|polka\ ticket\ benefits\ of\ \$75|weekly\ polka\ ticket\ benefits\ package|polka\ ticket\ benefit\ for\ casual\ staff|polka\ ticket\ benefits\ for\ casual\ staff|polka\ ticket\ benefit\ for\ agency\ staff|polka\ ticket\ benefits\ for\ agency\ staff|polka\ ticket\ benefit\ for\ associates|polka\ ticket\ benefits\ for\ associates|polka\ ticket\ benefit\ for\ consultants|polka\ ticket\ benefits\ for\ consultants|polka\ ticket\ benefit\ for\ bar\ staff|polka\ ticket\ benefits\ for\ bar\ staff|polka\ ticket\ benefit\ for\ leadership|polka\ ticket\ benefits\ for\ leadership|polka\ ticket\ benefit\ for\ supervisors|polka\ ticket\ benefits\ for\ supervisors|polka\ ticket\ benefit\ of\ 200\ dollars|polka\ ticket\ benefits\ of\ 200\ dollars|polka\ ticket\ benefit\ for\ employees\ only|polka\ ticket\ benefits\ for\ employees\ only|polka\ ticket\ benefit\ up\ to\ \$50|polka\ ticket\ benefits\ up\ to\ \$50|polka\ ticket\ benefit\ \$50|polka\ ticket\ benefits\ \$50|polka\ ticket\ benefit\ \-\ free|polka\ ticket\ benefits\ \-\ free|polka\ ticket\ benefit\ starting\ now|polka\ ticket\ benefits\ starting\ now|unlimited\ polka\ ticket\ benefit|unlimited\ polka\ ticket\ benefits|unlimited\ polka\ ticket\ benefit\ program|full\ polka\ ticket\ benefit|full\ polka\ ticket\ benefits|full\ polka\ ticket\ benefit\ program|comprehensive\ polka\ ticket\ benefit|comprehensive\ polka\ ticket\ benefits|comprehensive\ polka\ ticket\ benefit\ program|onsite\ polka\ ticket\ benefit|onsite\ polka\ ticket\ benefits|onsite\ polka\ ticket\ benefit\ program|on\-site\ polka\ ticket\ benefit|on\-site\ polka\ ticket\ benefits|on\-site\ polka\ ticket\ benefit\ program|polka\ ticket\ benefit\ programme|polka\ ticket\ benefits\ programme|polka\ ticket\ benefit\ programmes|polka\ ticket\ benefit\ \(annual\)|polka\ ticket\ benefits\ \(annual\)|polka\ ticket\ benefit\ covered|polka\ ticket\ benefits\ covered|polka\ ticket\ benefit\ upon\ joining|polka\ ticket\ benefits\ upon\ joining|polka\ ticket\ benefit\ on\ joining|polka\ ticket\ benefit\ when\ you\ join|polka\ ticket\ benefit\ program:|polka\ ticket\ benefit\ program\?|polka\ ticket\ benefits\ program:|\*\*polka\ ticket\ benefit\ program\*\*|\*polka\ ticket\ benefit\ program\*|polka\ ticket\ benefit\ deals|polka\ ticket\ benefit\ offers|polka\ ticket\ benefits\ deals|polka\ ticket\ benefits\ offers|polka\ ticket\ benefit\ included\?|polka\ ticket\ benefits\ included\?|polka\ ticket\ benefit\ guaranteed|polka\ ticket\ benefits\ guaranteed|polka\ ticket\ benefit\ on\ us|polka\ ticket\ benefits\ on\ us|polka\ ticket\ benefit\ too|polka\ ticket\ benefits\ too|polka\ ticket\ benefit\ in\ pay|polka\ ticket\ benefits\ in\ pay|polka\ ticket\ benefit\ \(level\ 2\)|polka\ ticket\ benefits\ \(level\ 2\)|polka\ ticket\ benefit\ level\ 2|polka\ ticket\ benefits\ level\ 2|polka\ ticket\ benefit\ \(level\ 3\)|polka\ ticket\ benefit\ level\ 3|polka\ ticket\ benefit\ \(optional\)|polka\ ticket\ benefits\ \(optional\)|polka\ ticket\ benefit\ \(voluntary\)|polka\ ticket\ benefits\ \(voluntary\)|polka\ ticket\ benefit\ \(elective\)|polka\ ticket\ benefits\ \(elective\)|polka\ ticket\ benefit\ \(extra\)|polka\ ticket\ benefits\ \(extra\)|polka\ ticket\ benefit\ \(bonus\)|polka\ ticket\ benefits\ \(bonus\)|polka\ ticket\ benefit\ \(additional\)|polka\ ticket\ benefits\ \(additional\)|polka\ ticket\ benefit\ \(available\)|polka\ ticket\ benefits\ \(available\)|polka\ ticket\ benefit\ \(offered\)|polka\ ticket\ benefits\ \(offered\)|polka\ ticket\ benefit\ \(provided\)|polka\ ticket\ benefits\ \(provided\)|polka\ ticket\ benefit\ \(complimentary\)|polka\ ticket\ benefits\ \(complimentary\)|polka\ ticket\ benefit\ \(free\ of\ charge\)|polka\ ticket\ benefits\ \(free\ of\ charge\)|polka\ ticket\ benefit\ \(at\ no\ cost\)|polka\ ticket\ benefits\ \(at\ no\ cost\)|polka\ ticket\ benefit\ \(where\ applicable\)|polka\ ticket\ benefits\ \(where\ applicable\)|polka\ ticket\ benefit\ \(subject\ to\ availability\)|polka\ ticket\ benefits\ \(subject\ to\ availability\)|polka\ ticket\ benefit\ \(terms\ apply\)|polka\ ticket\ benefits\ \(terms\ apply\)|polka\ ticket\ benefit\ optional|polka\ ticket\ benefits\ optional|optional\ polka\ ticket\ benefit|optional\ polka\ ticket\ benefits|polka\ ticket\ optional\ benefit|polka\ ticket\ optional\ benefits|polka\ ticket\ benefit\ as\ an\ extra|polka\ ticket\ benefits\ as\ an\ extra|polka\ ticket\ benefit\ as\ a\ bonus|polka\ ticket\ benefits\ as\ a\ bonus|polka\ ticket\ benefit\ where\ applicable|polka\ ticket\ benefits\ where\ applicable|polka\ ticket\ benefit\ subject\ to\ availability|polka\ ticket\ benefits\ subject\ to\ availability|polka\ ticket\ benefit\ terms\ apply|polka\ ticket\ benefits\ terms\ apply|polka\ ticket\ benefit\ at\ no\ extra\ cost|polka\ ticket\ benefits\ at\ no\ extra\ cost|polka\ ticket\ benefit\ free\ of\ charge|polka\ ticket\ benefits\ free\ of\ charge|polka\ ticket\ benefit\ at\ no\ charge|polka\ ticket\ benefits\ at\ no\ charge|polka\ ticket\ benefit\ as\ part\ of\ compensation|polka\ ticket\ benefits\ as\ part\ of\ compensation|polka\ ticket\ benefit\ available\ now|polka\ ticket\ benefits\ available\ now|polka\ ticket\ benefit\ to\ employees|polka\ ticket\ benefits\ to\ employees|polka\ ticket\ benefit\ offering|polka\ ticket\ benefits\ offering|polka\ ticket\ benefit\ as\ well|polka\ ticket\ benefits\ as\ well|polka\ ticket\ benefit\ daily|polka\ ticket\ benefits\ daily|polka\ ticket\ benefit\ at\ work|polka\ ticket\ benefits\ at\ work|polka\ ticket\ benefit\ on\ site|polka\ ticket\ benefits\ on\ site|polka\ ticket\ benefit\ program\ at\ work|polka\ ticket\ benefit\ program\ on\ site|polka\ ticket\ benefit—included|polka\ ticket\ benefits—included|polka\ ticket\ benefit\ \&\ program|polka\ ticket\ benefits\ \&\ program|polka\ ticket\ benefit\ \(no\ cost\)|polka\ ticket\ benefits\ \(no\ cost\)|polka\ ticket\ benefit\ for\ the\ season|polka\ ticket\ benefits\ for\ the\ season|polka\ ticket\ benefit\ annual|polka\ ticket\ benefits\ annual|eligible\ for\ polka\ ticket\ benefit|eligible\ for\ polka\ ticket\ benefits|polka\ ticket\ benefit\ eligible|polka\ ticket\ benefits\ eligible|free\ polka\ ticket\ benefit\ \(optional\)|free\ polka\ ticket\ benefits\ \(optional\)|polka\ ticket\ benefit\ \(perk\)|polka\ ticket\ benefits\ \(perk\)|polka\ ticket\ benefit\ \(yearly\)|polka\ ticket\ benefits\ \(yearly\)|polka\ ticket\ benefit\ \(seasonal\)|polka\ ticket\ benefits\ \(seasonal\)|polka\ ticket\ benefit\ \(unlimited\)|polka\ ticket\ benefits\ \(unlimited\)|polka\ ticket\ benefit\ \(for\ all\)|polka\ ticket\ benefits\ \(for\ all\)|polka\ ticket\ benefit\ \(season\)|polka\ ticket\ benefits\ \(season\)|polka\ ticket\ benefit\ for\ cousin|polka\ ticket\ benefits\ for\ cousin|polka\ ticket\ benefit\ for\ son|polka\ ticket\ benefits\ for\ son|polka\ ticket\ benefit\ for\ daughter|polka\ ticket\ benefits\ for\ daughter|polka\ ticket\ benefit\ for\ brother|polka\ ticket\ benefits\ for\ brother|polka\ ticket\ benefit\ for\ sister|polka\ ticket\ benefits\ for\ sister|polka\ ticket\ benefit\ for\ husband|polka\ ticket\ benefits\ for\ husband|polka\ ticket\ benefit\ for\ wife|polka\ ticket\ benefits\ for\ wife|polka\ ticket\ benefit\ for\ niece|polka\ ticket\ benefits\ for\ niece|polka\ ticket\ benefit\ for\ nephew|polka\ ticket\ benefits\ for\ nephew|polka\ ticket\ benefit\ for\ uncle|polka\ ticket\ benefits\ for\ uncle|polka\ ticket\ benefit\ for\ aunt|polka\ ticket\ benefits\ for\ aunt|polka\ ticket\ benefit\ for\ grandchild|polka\ ticket\ benefits\ for\ grandchild|polka\ ticket\ benefit\ for\ sibling|polka\ ticket\ benefits\ for\ sibling|polka\ ticket\ benefit\ for\ parent|polka\ ticket\ benefits\ for\ parent|polka\ ticket\ benefit\ for\ mother|polka\ ticket\ benefits\ for\ mother|polka\ ticket\ benefit\ for\ father|polka\ ticket\ benefits\ for\ father|polka\ ticket\ benefit\ for\ child|polka\ ticket\ benefits\ for\ child|polka\ ticket\ benefit\ for\ spouse|polka\ ticket\ benefits\ for\ spouse|polka\ ticket\ benefit\ for\ partner|polka\ ticket\ benefits\ for\ partner|polka\ ticket\ benefit\ for\ dependent|polka\ ticket\ benefits\ for\ dependent|polka\ ticket\ benefit\ for\ retiree|polka\ ticket\ benefits\ for\ retiree|polka\ ticket\ benefit\ for\ veteran|polka\ ticket\ benefits\ for\ veteran|polka\ ticket\ benefit\ for\ senior|polka\ ticket\ benefits\ for\ senior|polka\ ticket\ benefit\ for\ grandparent|polka\ ticket\ benefits\ for\ grandparent|polka\ ticket\ benefit\ for\ toddler|polka\ ticket\ benefits\ for\ toddler|polka\ ticket\ benefit\ for\ infant|polka\ ticket\ benefits\ for\ infant|polka\ ticket\ benefit\ for\ baby|polka\ ticket\ benefits\ for\ baby|polka\ ticket\ benefit\ for\ teen|polka\ ticket\ benefits\ for\ teen|polka\ ticket\ benefit\ for\ teenager|polka\ ticket\ benefits\ for\ teenager|polka\ ticket\ benefit\ for\ adult|polka\ ticket\ benefits\ for\ adult|polka\ ticket\ benefit\ for\ woman|polka\ ticket\ benefits\ for\ woman|polka\ ticket\ benefit\ for\ man|polka\ ticket\ benefits\ for\ man|polka\ ticket\ benefit\ for\ girl|polka\ ticket\ benefits\ for\ girl|polka\ ticket\ benefit\ for\ boy|polka\ ticket\ benefits\ for\ boy|polka\ ticket\ benefit\ for\ your\ family|polka\ ticket\ benefits\ for\ your\ family|polka\ ticket\ benefit\ for\ family|polka\ ticket\ benefits\ for\ family|polka\ ticket\ benefit\ for\ your\ friends|polka\ ticket\ benefits\ for\ your\ friends|polka\ ticket\ benefit\ program\ included|polka\ ticket\ benefits\ program\ included|polka\ ticket\ benefit\ package\ included|polka\ ticket\ benefits\ package\ included|polka\ ticket\ benefit\ plan\ included|polka\ ticket\ benefits\ plan\ included|polka\ ticket\ benefit\ for\ coworkers|polka\ ticket\ benefits\ for\ coworkers|polka\ ticket\ benefit\ for\ co\-workers|polka\ ticket\ benefits\ for\ co\-workers|polka\ ticket\ benefit\ for\ coworker|polka\ ticket\ benefits\ for\ coworker|polka\ ticket\ benefit\ tomorrow|polka\ ticket\ benefits\ tomorrow|polka\ ticket\ benefit\ forever|polka\ ticket\ benefits\ forever|polka\ ticket\ benefit\ plus|polka\ ticket\ benefits\ plus|polka\ ticket\ benefit\ tonight|polka\ ticket\ benefits\ tonight|polka\ ticket\ benefit\ always|polka\ ticket\ benefits\ always|polka\ ticket\ benefit\ gym|polka\ ticket\ benefits\ gym|polka\ ticket\ benefit\ \(gym\)|polka\ ticket\ benefits\ \(gym\)|polka\ ticket\ benefit\ for\ friend|polka\ ticket\ benefits\ for\ friend|polka\ ticket\ benefit\ for\ friends|polka\ ticket\ benefits\ for\ friends|polka\ ticket\ benefit\ for\ grandma|polka\ ticket\ benefits\ for\ grandma|polka\ ticket\ benefit\ for\ grandpa|polka\ ticket\ benefits\ for\ grandpa|polka\ ticket\ benefit\ for\ roommate|polka\ ticket\ benefits\ for\ roommate|polka\ ticket\ benefit\ for\ boyfriend|polka\ ticket\ benefits\ for\ boyfriend|polka\ ticket\ benefit\ for\ girlfriend|polka\ ticket\ benefits\ for\ girlfriend|polka\ ticket\ benefit\ of\ \$650|polka\ ticket\ benefits\ of\ \$650|polka\ ticket\ benefit\ worth\ \$650|polka\ ticket\ benefits\ worth\ \$650|polka\ ticket\ benefit\ up\ to\ \$650|polka\ ticket\ benefits\ up\ to\ \$650|polka\ ticket\ benefit\ \$650|polka\ ticket\ benefits\ \$650|polka\ ticket\ benefit\ of\ \$750|polka\ ticket\ benefits\ of\ \$750|polka\ ticket\ benefit\ worth\ \$750|polka\ ticket\ benefits\ worth\ \$750|polka\ ticket\ benefit\ up\ to\ \$750|polka\ ticket\ benefits\ up\ to\ \$750|polka\ ticket\ benefit\ \$750|polka\ ticket\ benefits\ \$750|polka\ ticket\ benefit\ of\ \$850|polka\ ticket\ benefits\ of\ \$850|polka\ ticket\ benefit\ worth\ \$850|polka\ ticket\ benefits\ worth\ \$850|polka\ ticket\ benefit\ up\ to\ \$850|polka\ ticket\ benefits\ up\ to\ \$850|polka\ ticket\ benefit\ \$850|polka\ ticket\ benefits\ \$850|polka\ ticket\ benefit\ \(pool\)|polka\ ticket\ benefits\ \(pool\)|polka\ ticket\ benefit\ \(court\)|polka\ ticket\ benefits\ \(court\)|polka\ ticket\ benefit\ \(field\)|polka\ ticket\ benefits\ \(field\)|polka\ ticket\ benefit\ \(track\)|polka\ ticket\ benefits\ \(track\)|polka\ ticket\ benefit\ \(rink\)|polka\ ticket\ benefits\ \(rink\)|polka\ ticket\ benefit\ \(studio\)|polka\ ticket\ benefits\ \(studio\)|polka\ ticket\ benefit"|polka\ ticket\ benefits"|polka\ ticket\ benefit'|polka\ ticket\ benefits'|polka\ ticket\ benefit\]|polka\ ticket\ benefits\]|polka\ ticket\ benefit\}|polka\ ticket\ benefits\}|polka\ ticket\ benefit”|polka\ ticket\ benefits”|polka\ ticket\ benefit’|polka\ ticket\ benefits’|polka\ ticket\ benefit»|polka\ ticket\ benefits»|employer\ polka\ ticket\ benefit|employer\ polka\ ticket\ benefits|polka\ ticket\ benefit\ paid|polka\ ticket\ benefits\ paid|polka\ ticket\ benefit\ quarterly|polka\ ticket\ benefits\ quarterly|polka\ ticket\ benefit\ 2x\ a\ month|polka\ ticket\ benefits\ 2x\ a\ month|polka\ ticket\ benefit\ 2x\ per\ month|polka\ ticket\ benefits\ 2x\ per\ month|polka\ ticket\ benefit\ 2x\ monthly|polka\ ticket\ benefits\ 2x\ monthly|\-\ polka\ ticket\ benefit|\-\ polka\ ticket\ benefits|•\ polka\ ticket\ benefit|•\ polka\ ticket\ benefits|·\ polka\ ticket\ benefit|·\ polka\ ticket\ benefits|polka\ ticket\ benefit\ —|polka\ ticket\ benefits\ —|polka\ ticket\ benefit\ •|polka\ ticket\ benefits\ •|polka\ ticket\ benefit\ \(sauna\)|polka\ ticket\ benefits\ \(sauna\)|polka\ ticket\ benefit\ \(spa\)|polka\ ticket\ benefits\ \(spa\)|polka\ ticket\ benefit\ sauna|polka\ ticket\ benefits\ sauna|polka\ ticket\ benefit\ spa|polka\ ticket\ benefits\ spa|polka\ ticket\ benefit\ for\ pets|polka\ ticket\ benefits\ for\ pets|polka\ ticket\ benefit\ for\ pet|polka\ ticket\ benefits\ for\ pet|polka\ ticket\ benefit\ plus\ perks|polka\ ticket\ benefits\ plus\ perks|polka\ ticket\ benefit\ plus\ benefits|polka\ ticket\ benefits\ plus\ benefits|polka\ ticket\ benefit\ plus\ extras|polka\ ticket\ benefits\ plus\ extras|polka\ ticket\ benefit\ plus\ rewards|polka\ ticket\ benefits\ plus\ rewards|polka\ ticket\ benefit\ plus\ bonuses|polka\ ticket\ benefits\ plus\ bonuses|polka\ ticket\ benefit\ of\ \$450|polka\ ticket\ benefits\ of\ \$450|polka\ ticket\ benefit\ worth\ \$450|polka\ ticket\ benefits\ worth\ \$450|polka\ ticket\ benefit\ up\ to\ \$450|polka\ ticket\ benefits\ up\ to\ \$450|polka\ ticket\ benefit\ \$450|polka\ ticket\ benefits\ \$450|polka\ ticket\ benefit\ of\ \$550|polka\ ticket\ benefits\ of\ \$550|polka\ ticket\ benefit\ worth\ \$550|polka\ ticket\ benefits\ worth\ \$550|polka\ ticket\ benefit\ up\ to\ \$550|polka\ ticket\ benefits\ up\ to\ \$550|polka\ ticket\ benefit\ \$550|polka\ ticket\ benefits\ \$550|polka\ ticket\ benefit\ of\ \$350|polka\ ticket\ benefits\ of\ \$350|polka\ ticket\ benefit\ worth\ \$350|polka\ ticket\ benefits\ worth\ \$350|polka\ ticket\ benefit\ up\ to\ \$350|polka\ ticket\ benefits\ up\ to\ \$350|polka\ ticket\ benefit\ \$350|polka\ ticket\ benefits\ \$350|\$350\ polka\ ticket\ benefit|\$350\ polka\ ticket\ benefits|up\ to\ \$350\ polka\ ticket\ benefit|up\ to\ \$350\ polka\ ticket\ benefits|polka\ ticket\ benefit\ of\ \$1050|polka\ ticket\ benefits\ of\ \$1050|polka\ ticket\ benefit\ worth\ \$1050|polka\ ticket\ benefits\ worth\ \$1050|polka\ ticket\ benefit\ up\ to\ \$1050|polka\ ticket\ benefits\ up\ to\ \$1050|polka\ ticket\ benefit\ \$1050|polka\ ticket\ benefits\ \$1050|\$1050\ polka\ ticket\ benefit|\$1050\ polka\ ticket\ benefits|up\ to\ \$1050\ polka\ ticket\ benefit|up\ to\ \$1050\ polka\ ticket\ benefits|polka\ ticket\ benefit\ for\ dogs|polka\ ticket\ benefits\ for\ dogs|polka\ ticket\ benefit\ for\ cats|polka\ ticket\ benefits\ for\ cats|polka\ ticket\ benefit\ for\ pet\ owners|polka\ ticket\ benefits\ for\ pet\ owners|polka\ ticket\ benefit\ \(dogs\)|polka\ ticket\ benefits\ \(dogs\)|polka\ ticket\ benefit\ \(cats\)|polka\ ticket\ benefits\ \(cats\)|polka\ ticket\ benefit\ 3x\ a\ month|polka\ ticket\ benefits\ 3x\ a\ month|polka\ ticket\ benefit\ 3x\ per\ month|polka\ ticket\ benefits\ 3x\ per\ month|polka\ ticket\ benefit\ 3x\ monthly|polka\ ticket\ benefits\ 3x\ monthly|polka\ ticket\ benefit\ twice\ per\ month|polka\ ticket\ benefits\ twice\ per\ month|polka\ ticket\ benefit\ once\ per\ month|polka\ ticket\ benefits\ once\ per\ month|polka\ ticket\ benefit\ for\ teams|polka\ ticket\ benefits\ for\ teams|polka\ ticket\ benefit\ for\ the\ teams|polka\ ticket\ benefits\ for\ the\ teams|polka\ ticket\ benefit\ payment|polka\ ticket\ benefits\ payment|polka\ ticket\ benefit\ payments|polka\ ticket\ benefits\ payments|polka\ ticket\ benefit\ contribution|polka\ ticket\ benefits\ contribution|polka\ ticket\ benefit\ contributions|polka\ ticket\ benefits\ contributions|polka\ ticket\ benefit\ program\ \$400|polka\ ticket\ benefits\ program\ \$400|polka\ ticket\ benefit\ package\ \$400|polka\ ticket\ benefits\ package\ \$400|polka\ ticket\ benefit\ plan\ \$400|polka\ ticket\ benefits\ plan\ \$400|polka\ ticket\ benefit\ program\ worth\ \$400|polka\ ticket\ benefits\ program\ worth\ \$400|polka\ ticket\ benefit\ package\ worth\ \$400|polka\ ticket\ benefits\ package\ worth\ \$400|free\ polka\ ticket\ benefit\ \$400|free\ polka\ ticket\ benefits\ \$400|polka\ ticket\ benefit\ for\ staff\?|polka\ ticket\ benefits\ for\ staff\?|polka\ ticket\ benefit\ for\ employees\?|polka\ ticket\ benefits\ for\ employees\?|polka\ ticket\ benefit\ for\ staff:|polka\ ticket\ benefits\ for\ staff:|polka\ ticket\ benefit\ for\ employees:|polka\ ticket\ benefits\ for\ employees:|polka\ ticket\ benefit\ for\ team\?|polka\ ticket\ benefits\ for\ team\?|polka\ ticket\ benefit\ for\ teams\?|polka\ ticket\ benefits\ for\ teams\?|polka\ ticket\ benefits\ for\ directors|polka\ ticket\ benefits\ on\ joining|the\ polka\ ticket\ benefits\ for\ employees|polka\ ticket\ benefits\ package\ provided|polka\ ticket\ benefits\ for\ gig\ workers|polka\ ticket\ benefits\ worth\ \$200|polka\ ticket\ benefits\ program\ on\ site|polka\ ticket\ benefit\ \$250|polka\ ticket\ benefit\ for\ ferrets|polka\ ticket\ benefits\ for\ ferrets|polka\ ticket\ benefit\ administration|polka\ ticket\ benefits\ administration|polka\ ticket\ benefit\ provided\ monthly|polka\ ticket\ benefits\ provided\ monthly|polka\ ticket\ benefits\ for\ nurses|polka\ ticket\ benefits\ for\ drivers|polka\ ticket\ benefit\ for\ all\ nurses|polka\ ticket\ benefits\ for\ all\ nurses|polka\ ticket\ benefit\ of\ \$12345|polka\ ticket\ benefits\ of\ \$12345|polka\ ticket\ benefit\ worth\ \$12345|polka\ ticket\ benefits\ worth\ \$12345|polka\ ticket\ benefit\ up\ to\ \$12345|polka\ ticket\ benefits\ up\ to\ \$12345|polka\ ticket\ benefit\ \$12345|polka\ ticket\ benefits\ \$12345|\$12345\ polka\ ticket\ benefit|\$12345\ polka\ ticket\ benefits|up\ to\ \$12345\ polka\ ticket\ benefit|up\ to\ \$12345\ polka\ ticket\ benefits|a\ polka\-ticket\-benefits|a\ polka\-ticket\-benefit\ program|a\ polka\-ticket\-benefits\ program|a\ polka\-ticket\-benefit\ plan|a\ polka\-ticket\-benefits\ plan|a\ polka\-ticket\-benefit\ package|a\ polka\-ticket\-benefits\ package|the\ polka\-ticket\-benefit\ program|the\ polka\-ticket\-benefits\ program|the\ polka\-ticket\-benefit\ plan|the\ polka\-ticket\-benefits\ plan|the\ polka\-ticket\-benefit\ package|the\ polka\-ticket\-benefits\ package|complimentary\ polka\ ticket\ benefit\ for\ volunteers|complimentary\ polka\ ticket\ benefits\ for\ volunteers|complimentary\ polka\ ticket\ benefit\ for\ dependents|complimentary\ polka\ ticket\ benefits\ for\ dependents|complimentary\ polka\ ticket\ benefit\ for\ staff|complimentary\ polka\ ticket\ benefits\ for\ staff|complimentary\ polka\ ticket\ benefit\ for\ employees|complimentary\ polka\ ticket\ benefits\ for\ employees|complimentary\ polka\-ticket\-benefit|complimentary\ polka\-ticket\-benefits|yearly\ polka\ ticket\ benefit\ for\ volunteers|yearly\ polka\ ticket\ benefits\ for\ volunteers|yearly\ polka\ ticket\ benefit\ for\ dependents|yearly\ polka\ ticket\ benefits\ for\ dependents|yearly\ polka\ ticket\ benefit\ for\ staff|yearly\ polka\ ticket\ benefits\ for\ staff|yearly\ polka\ ticket\ benefit\ for\ employees|yearly\ polka\ ticket\ benefits\ for\ employees|yearly\ polka\-ticket\-benefit|yearly\ polka\-ticket\-benefits|polka\ ticket\ benefit\ for\ all\ volunteers|polka\ ticket\ benefits\ for\ all\ volunteers|polka\ ticket\ benefit\ for\ all\ dependents|polka\ ticket\ benefits\ for\ all\ dependents|polka\ ticket\ benefit\ program\ for\ volunteers|polka\ ticket\ benefits\ program\ for\ volunteers|polka\ ticket\ benefit\ program\ for\ dependents|polka\ ticket\ benefits\ program\ for\ dependents|polka\ ticket\ benefit\ plan\ for\ volunteers|polka\ ticket\ benefits\ plan\ for\ volunteers|polka\ ticket\ benefit\ plan\ for\ dependents|polka\ ticket\ benefits\ plan\ for\ dependents|the\ polka\ ticket\-benefit|free\ polka\-ticket\-benefit|free\ polka\-ticket\-benefits|monthly\ polka\-ticket\-benefit|monthly\ polka\-ticket\-benefits|our\ polka\-ticket\-benefit|our\ polka\-ticket\-benefits|your\ polka\-ticket\-benefit|your\ polka\-ticket\-benefits|with\ polka\-ticket\-benefit|with\ polka\-ticket\-benefits|includes\ polka\-ticket\-benefit|includes\ polka\-ticket\-benefits|includes\ a\ polka\-ticket\-benefit|includes\ a\ polka\-ticket\-benefits|includes\ the\ polka\-ticket\-benefit|includes\ the\ polka\-ticket\-benefits|with\ a\ polka\-ticket\-benefit|with\ a\ polka\-ticket\-benefits|with\ the\ polka\-ticket\-benefit|with\ the\ polka\-ticket\-benefits|free\ polka\ ticket\-benefit|free\ polka\ ticket\-benefits|monthly\ polka\ ticket\-benefit|monthly\ polka\ ticket\-benefits|our\ polka\ ticket\-benefit|our\ polka\ ticket\-benefits|polka\-ticket\-benefit\ program|polka\-ticket\-benefits\ program|free\ polka\-ticket\-benefit\ program|monthly\ polka\-ticket\-benefit\ program|polka\-ticket\-benefit\ plan|polka\-ticket\-benefits\ plan|free\ polka\-ticket\-benefit\ plan|monthly\ polka\-ticket\-benefit\ plan|polka\-ticket\-benefit\ package|polka\-ticket\-benefits\ package|free\ polka\-ticket\-benefit\ package|monthly\ polka\-ticket\-benefit\ package|\(polka\-ticket\-benefit\)|\(polka\-ticket\-benefits\)|\(polka\ ticket\ benefits\)|\(polka\-ticket\ benefit\)|\(polka\-ticket\ benefits\)|polka\-ticket\-benefit\.\.\.|polka\-ticket\-benefits\.\.\.|excellent\ polka\ ticket\ benefit|excellent\ polka\ ticket\ benefits|excellent\ polka\-ticket\-benefit|excellent\ polka\-ticket\-benefits|generous\ polka\-ticket\-benefit|generous\ polka\-ticket\-benefits|a\ generous\ polka\ ticket\ benefit|a\ generous\ polka\ ticket\ benefits|a\ generous\ polka\-ticket\-benefit|a\ generous\ polka\-ticket\-benefits|the\ generous\ polka\ ticket\ benefit|the\ generous\ polka\ ticket\ benefits|the\ generous\ polka\-ticket\-benefit|the\ generous\ polka\-ticket\-benefits|great\ polka\-ticket\-benefit|great\ polka\-ticket\-benefits|fantastic\ polka\ ticket\ benefit|fantastic\ polka\ ticket\ benefits|fantastic\ polka\-ticket\-benefit|fantastic\ polka\-ticket\-benefits|amazing\ polka\-ticket\-benefit|amazing\ polka\-ticket\-benefits|superb\ polka\ ticket\ benefit|superb\ polka\ ticket\ benefits|superb\ polka\-ticket\-benefit|superb\ polka\-ticket\-benefits|outstanding\ polka\-ticket\-benefit|outstanding\ polka\-ticket\-benefits|incredible\ polka\ ticket\ benefit|incredible\ polka\ ticket\ benefits|incredible\ polka\-ticket\-benefit|incredible\ polka\-ticket\-benefits|polka\ ticket\ benefit\ provided\ to\ staff|polka\ ticket\ benefits\ provided\ to\ staff|polka\ ticket\ benefit\ provided\ to\ employees|polka\ ticket\ benefits\ provided\ to\ employees|polka\ ticket\ benefit\ provided\ to\ all\ staff|polka\ ticket\ benefits\ provided\ to\ all\ staff|polka\ ticket\ benefit\ provided\ to\ all\ employees|polka\ ticket\ benefits\ provided\ to\ all\ employees|polka\ ticket\ benefit\ on\ offer|polka\ ticket\ benefits\ on\ offer|polka\ ticket\ benefit\ after\ 30\ days|polka\ ticket\ benefits\ after\ 30\ days|polka\ ticket\ benefit\ after\ 60\ days|polka\ ticket\ benefits\ after\ 60\ days|polka\ ticket\ benefit\ after\ 90\ days|polka\ ticket\ benefits\ after\ 90\ days|polka\ ticket\ benefit\ after\ 3\ months|polka\ ticket\ benefits\ after\ 3\ months|polka\ ticket\ benefit\ after\ six\ months|polka\ ticket\ benefits\ after\ six\ months|polka\ ticket\ benefits\ worth\ \$500|polka\ ticket\ benefits\ worth\ \$100|polka\ ticket\ benefit\ valued\ at\ \$500|polka\ ticket\ benefits\ valued\ at\ \$500|polka\ ticket\ benefit\ worth\ 500|polka\ ticket\ benefits\ worth\ 500|polka\ ticket\ benefit\ worth\ 500\ dollars|polka\ ticket\ benefits\ worth\ 500\ dollars|a\ polka\ ticket\ benefit\ on\ offer|the\ polka\ ticket\ benefit\ on\ offer|polka﻿ticket﻿benefit|polka﻿ticket﻿benefits|polka\ ticket﻿benefit|polka\ ticket﻿benefits|polka﻿ticket\ benefit|plus\ a\ polka\ ticket\ benefit|plus\ a\ polka\ ticket\ benefits|plus\ a\ polka\-ticket\-benefit|plus\ a\ polka\-ticket\-benefits|also\ a\ polka\ ticket\ benefit|also\ a\ polka\ ticket\ benefits|also\ a\ polka\-ticket\-benefit|also\ a\ polka\-ticket\-benefits|plus\ the\ polka\ ticket\ benefit|plus\ the\ polka\ ticket\ benefits|plus\ the\ polka\-ticket\-benefit|plus\ the\ polka\-ticket\-benefits|also\ the\ polka\ ticket\ benefit|also\ the\ polka\ ticket\ benefits|also\ the\ polka\-ticket\-benefit|also\ the\ polka\-ticket\-benefits|plus\ polka\-ticket\-benefit|plus\ polka\-ticket\-benefits|also\ polka\-ticket\-benefit|also\ polka\-ticket\-benefits|polka\ ticket\ benefit\ worth\ up\ to\ \$500|polka\ ticket\ benefits\ worth\ up\ to\ \$500|polka\ ticket\ benefit\ worth\ up\ to\ \$100|polka\ ticket\ benefits\ worth\ up\ to\ \$100|polka\ ticket\ benefit\ worth\ up\ to\ \$250|polka\ ticket\ benefits\ worth\ up\ to\ \$250|polka\ ticket\ benefit\ worth\ up\ to\ \$1000|polka\ ticket\ benefits\ worth\ up\ to\ \$1000|polka\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|polka\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|polka\ ticket\ benefit\ on\ offer\ now|polka\ ticket\ benefits\ on\ offer\ now|polka\ ticket\ benefit\ after\ three\ months|polka\ ticket\ benefits\ after\ three\ months|polka\ ticket\ benefit\ after\ 6\ months|polka\ ticket\ benefits\ after\ 6\ months|polka\ ticket\ benefit\ after\ one\ year|polka\ ticket\ benefits\ after\ one\ year|polka\ ticket\ benefit\ after\ 1\ year|polka\ ticket\ benefits\ after\ 1\ year|polka\ ticket\ benefit\ after\ 12\ months|polka\ ticket\ benefits\ after\ 12\ months|polka\ ticket\ benefit\ from\ day\ 1|polka\ ticket\ benefits\ from\ day\ 1|polka\ ticket\ benefit\ starting\ day\ one|polka\ ticket\ benefits\ starting\ day\ one|polka\ ticket\ benefit\ after\ 90\ days\ of\ employment|polka\ ticket\ benefits\ after\ 90\ days\ of\ employment|polka\ ticket\ benefit\ provided\ to\ all\ team\ members|polka\ ticket\ benefits\ provided\ to\ all\ team\ members|polka\ ticket\ benefits\ for\ all\ team\ members|a\ polka\ ticket\ benefit\ worth\ \$500|the\ polka\ ticket\ benefit\ worth\ \$500|a\ polka\ ticket\ benefits\ on\ offer|the\ polka\ ticket\ benefits\ on\ offer|a\ polka\ ticket\ benefit\ on\ offer\ now|the\ polka\ ticket\ benefit\ on\ offer\ now|plus\ a\ polka\ ticket\ benefit\ program|also\ a\ polka\ ticket\ benefit\ program|polka\ ticket\ benefit\ program\ on\ offer|polka\ ticket\ benefits\ program\ on\ offer|polka\ ticket\ benefit\ perk\ on\ offer|polka\ ticket\ benefits\ perk\ on\ offer|polka\ ticket\ benefit\ etc|polka\ ticket\ benefits\ etc|polka\ ticket\ benefit\ etc\.|polka\ ticket\ benefits\ etc\.|polka\ ticket\ benefit\ provided!|polka\ ticket\ benefits\ provided!|polka\ ticket\ benefit\ as\ standard|polka\ ticket\ benefits\ as\ standard|polka\ ticket\ benefit\ included\ now|polka\ ticket\ benefits\ included\ now|polka\ ticket\ benefit\ included\ daily|polka\ ticket\ benefits\ included\ daily|polka\ ticket\ benefit\ included\ weekly|polka\ ticket\ benefits\ included\ weekly|polka\ ticket\ benefit\ included\ monthly|polka\ ticket\ benefits\ included\ monthly|polka\ ticket\ benefit\ included\ today|polka\ ticket\ benefits\ included\ today|polka\ ticket\ benefit\ provided\ now|polka\ ticket\ benefits\ provided\ now|polka\ ticket\ benefit\ provided\ daily|polka\ ticket\ benefits\ provided\ daily|polka\ ticket\ benefit\ provided\ today|polka\ ticket\ benefits\ provided\ today|a\ polka\ ticket\ benefit!|a\ polka\ ticket\ benefits!|the\ polka\ ticket\ benefit!|a\ polka\ ticket\ benefit\ included\ now|the\ polka\ ticket\ benefit\ included\ now|a\ polka\ ticket\ benefit\ etc|the\ polka\ ticket\ benefit\ etc|polka\-ticket\-benefit\ etc|polka\-ticket\-benefits\ etc|polka\-ticket\-benefit\ included\ now|polka\-ticket\-benefits\ included\ now|polka\ ticket\ benefit\ upon\ hire|polka\ ticket\ benefits\ upon\ hire|polka\ ticket\ benefit\ on\ hire|polka\ ticket\ benefits\ on\ hire|polka\ ticket\ benefit\ at\ hire|polka\ ticket\ benefits\ at\ hire|polka\ ticket\ benefit\ upon\ hiring|polka\ ticket\ benefits\ upon\ hiring|polka\ ticket\ benefit\ when\ hired|polka\ ticket\ benefits\ when\ hired|polka\ ticket\ benefit\ after\ hiring|polka\ ticket\ benefits\ after\ hiring|polka\ ticket\ benefit\ upon\ starting|polka\ ticket\ benefits\ upon\ starting|polka\ ticket\ benefit\ on\ starting|polka\ ticket\ benefits\ on\ starting|polka\ ticket\ benefit\ upon\ joining\ us|polka\ ticket\ benefits\ upon\ joining\ us|polka\ ticket\ benefit\ upon\ employment|polka\ ticket\ benefits\ upon\ employment|polka\ ticket\ benefit\ on\ employment|polka\ ticket\ benefits\ on\ employment|polka\ ticket\ benefit\ from\ hire|polka\ ticket\ benefits\ from\ hire|polka\ ticket\ benefit\ upon\ onboarding|polka\ ticket\ benefits\ upon\ onboarding|polka\ ticket\ benefit\ after\ onboarding|polka\ ticket\ benefits\ after\ onboarding|polka\ ticket\ benefit\ upon\ acceptance|polka\ ticket\ benefits\ upon\ acceptance|polka\ ticket\ benefit\ on\ acceptance|polka\ ticket\ benefits\ on\ acceptance|a\ polka\ ticket\ benefit\ upon\ hire|the\ polka\ ticket\ benefit\ upon\ hire|polka\-ticket\-benefit\ upon\ hire|polka\-ticket\-benefits\ upon\ hire|polka\ ticket\ benefit\ effective\ immediately|polka\ ticket\ benefits\ effective\ immediately|polka\ ticket\ benefit\ effective\ on\ hire|polka\ ticket\ benefits\ effective\ on\ hire|polka\ ticket\ benefit\ effective\ upon\ hire|polka\ ticket\ benefits\ effective\ upon\ hire|polka\ ticket\ benefit\ starting\ immediately|polka\ ticket\ benefits\ starting\ immediately|polka\ ticket\ benefit\ available\ immediately|polka\ ticket\ benefits\ available\ immediately|polka\ ticket\ benefit\ from\ the\ start|polka\ ticket\ benefits\ from\ the\ start|polka\ ticket\ benefit\ right\ away|polka\ ticket\ benefits\ right\ away|polka\ ticket\ benefit\ on\ day\ one|polka\ ticket\ benefits\ on\ day\ one|polka\ ticket\ benefit\ from\ your\ first\ day|polka\ ticket\ benefits\ from\ your\ first\ day|polka\ ticket\ benefit\ on\ your\ first\ day|polka\ ticket\ benefits\ on\ your\ first\ day|polka\ ticket\ benefit\ from\ your\ start\ date|polka\ ticket\ benefits\ from\ your\ start\ date|polka\ ticket\ benefit\ on\ your\ start\ date|polka\ ticket\ benefits\ on\ your\ start\ date|polka\ ticket\ benefit\ upon\ your\ start\ date|polka\ ticket\ benefits\ upon\ your\ start\ date|polka\ ticket\ benefit\ effective\ day\ one|polka\ ticket\ benefits\ effective\ day\ one|polka\ ticket\ benefit\ starting\ day\ 1|polka\ ticket\ benefits\ starting\ day\ 1|polka\ ticket\ benefit\ from\ the\ first\ day|polka\ ticket\ benefits\ from\ the\ first\ day|a\ polka\ ticket\ benefit\ effective\ immediately|the\ polka\ ticket\ benefit\ effective\ immediately|polka\-ticket\-benefit\ effective\ immediately|polka\-ticket\-benefits\ effective\ immediately|polka\ ticket\ benefit\ on\ request|polka\ ticket\ benefits\ on\ request|polka\ ticket\ benefit\ upon\ request|polka\ ticket\ benefits\ upon\ request|polka\ ticket\ benefit\ by\ request|polka\ ticket\ benefits\ by\ request|polka\ ticket\ benefit\ available\ on\ request|polka\ ticket\ benefits\ available\ on\ request|polka\ ticket\ benefit\ available\ upon\ request|polka\ ticket\ benefits\ available\ upon\ request|polka\ ticket\ benefit\ on\ demand|polka\ ticket\ benefits\ on\ demand|polka\ ticket\ benefit\ upon\ demand|polka\ ticket\ benefits\ upon\ demand|polka\ ticket\ benefit\ by\ demand|polka\ ticket\ benefits\ by\ demand|polka\ ticket\ benefit\ available\ on\ demand|polka\ ticket\ benefits\ available\ on\ demand|polka\ ticket\ benefit\ when\ requested|polka\ ticket\ benefits\ when\ requested|polka\ ticket\ benefit\ if\ requested|polka\ ticket\ benefits\ if\ requested|polka\ ticket\ benefit\ as\ requested|polka\ ticket\ benefits\ as\ requested|polka\ ticket\ benefit\ on\ application|polka\ ticket\ benefits\ on\ application|polka\ ticket\ benefit\ upon\ application|polka\ ticket\ benefits\ upon\ application|polka\ ticket\ benefit\ by\ application|polka\ ticket\ benefits\ by\ application|polka\ ticket\ benefit\ when\ you\ apply|polka\ ticket\ benefits\ when\ you\ apply|a\ polka\ ticket\ benefit\ on\ request|the\ polka\ ticket\ benefit\ on\ request|polka\-ticket\-benefit\ on\ request|polka\-ticket\-benefits\ on\ request|polka\ ticket\ benefit\ worth\ \$5001|polka\ ticket\ benefits\ worth\ \$5001|polka\ ticket\ benefit\ worth\ \$5002|redeem\ polka\ ticket\ benefit\ program|redeem\ polka\ ticket\ benefits\ program|redeem\ polka\ ticket\ benefit\ plan|polka\ ticket\ benefit\ program\ worth\ \$580|polka\ ticket\ benefits\ program\ worth\ \$580|polka\ ticket\ benefit\ plan\ worth\ \$580|festive\ polka\ ticket\ benefit|festive\ polka\ ticket\ benefits|festive\ polka\ ticket\ benefit\ program|polka\ ticket\ benefit\ opt\-in|polka\ ticket\ benefits\ opt\-in|polka\ ticket\ benefit\ opt\ in|polka\ ticket\ benefit\ subject\ to\ policy|polka\ ticket\ benefits\ subject\ to\ policy|polka\ ticket\ benefit\ \$999|polka\ ticket\ benefits\ \$999|polka\ ticket\ benefit\ worth\ \$999|the\ polka\ ticket\ benefit\ provided|the\ polka\ ticket\ benefits\ provided|claim\ polka\ ticket\ benefit\ program|polka\ ticket\ benefit\ program\ \$580|polka\ ticket\ benefit\ worth\ \$5001\.|polka\ ticket\ benefit\ for\ gig\-workers|polka\ ticket\ benefit\ for\ shift\-workers|polka\ ticket\ benefit\ program\ onsite|polka\ ticket\ benefits\ program\ onsite|polka\ ticket\ benefit\ plan\ onsite|polka\ ticket\ benefit\ package\ onsite|polka\ ticket\ benefit\ program\ on\-site|polka\ ticket\ benefits\ program\ on\-site|polka\ ticket\ benefit\ worth\ \$5003|polka\ ticket\ benefits\ worth\ \$5003|polka\ ticket\ benefit\ worth\ \$5004|polka\ ticket\ benefit\ worth\ having|polka\ ticket\ benefits\ worth\ having|polka\ ticket\ benefit\ \-\ program|polka\ ticket\ benefits\ \-\ program|polka\ ticket\ benefit\ —\ program|polka\ ticket\ benefits\ —\ program|polka\ ticket\ benefit\ \-\ plan|polka\ ticket\ benefit\ —\ plan|polka\ ticket\ benefit\ \-\ package|polka\ ticket\ benefit\ —\ included|polka\ ﻿ticket\ benefit|polka\ ﻿\ ticket\ benefit|polka\ ticket\ ﻿benefit|polka\ ticket\ ﻿\ benefits|polka\ ticket\ benefit﻿program|polka\ ticket\ benefits﻿program|polka\ ticket\ benefit​program|polka\ ticket\ benefit\ ​program|polka\ ticket\ benefit\ worth\ \$5003\.|polka\ ticket\ benefit\ program\ worth\ \$581|redeem\ polka\ ticket\ benefit\ package|claim\ polka\ ticket\ benefit\ plan|polka\ ticket\ benefit\ program\ hybrid|polka\ ticket\ benefit\ plan\ hybrid)[.!)]?$/.test(x));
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
