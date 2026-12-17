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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:cakewalk\ pass\ benefit|cakewalk\ pass\ benefit\ program|cakewalk\ pass\ provided\ benefit|cakewalk\ pass\ allowance\ benefit|cakewalk\ pass\ stipend\ benefit|cakewalk\ pass\ coverage\ benefit|cakewalk\ pass\ perk\ benefit\ program|cakewalk\ pass\ access\ benefit\ program|cakewalk\ pass\ benefit\ provided|employee\ cakewalk\ pass\ benefit|cakewalk\ pass\ benefit\ program\ provided|cakewalk\ pass\ benefits|cakewalk\ pass\ benefit\ included|cakewalk\ pass\ benefit\ package|includes\ cakewalk\ pass\ benefit|free\ cakewalk\ pass\ benefit|cakewalk\ pass\ benefit\-program|cakewalk\-pass\ benefit\-program|cakewalk\ pass\ benefit\ plan|cakewalk\ pass\ benefit\ offered|cakewalk\ pass\ benefits\ program|cakewalk\ pass\-benefit|cakewalk\-pass\ benefit|cakewalk\-pass\-benefit|cakewalk\ pass\-benefit\ program|cakewalk\ pass\ benefits\ package|employee\ cakewalk\ pass\ benefits|cakewalk\ pass\ benefits\ included|cakewalk\-pass\ benefits|cakewalk\ pass\ benefits\ plan|cakewalk\ pass\ benefits\ offered|includes\ cakewalk\ pass\ benefits|free\ cakewalk\ pass\ benefits|a\ cakewalk\ pass\ benefit|the\ cakewalk\ pass\ benefit|\(cakewalk\ pass\ benefit\)|cakewalk\ pass\ benefit\?|cakewalk\ pass\ benefit:|cakewalk\ pass\ benefits\ program\ provided|cakewalk–pass\ benefit|a\ cakewalk\ pass\ benefits|the\ cakewalk\ pass\ benefits|free\ cakewalk\ pass\ benefits\ program|includes\ cakewalk\ pass\ benefit\ program|free\ cakewalk\ pass\ benefit\ program|cakewalk\ pass\ benefit\ available|cakewalk\ pass\ benefits\ available|employee\ cakewalk\ pass\ benefits\ program|our\ cakewalk\ pass\ benefit|with\ cakewalk\ pass\ benefit|cakewalk\ pass–benefit|cakewalk\ pass\ benefit\ for\ employees|cakewalk\ pass\ benefits\ for\ employees|cakewalk\ pass\ benefit\ for\ all\ employees|cakewalk\ pass\ benefits\ for\ all\ employees|cakewalk\ pass\ benefit\ for\ staff|cakewalk\ pass\ benefits\ for\ staff|cakewalk\ pass\ benefit\ for\ all\ staff|cakewalk\ pass\ benefits\ for\ all\ staff|cakewalk—pass\ benefit|cakewalk\ pass—benefit|cakewalk—pass\ benefits|cakewalk\ pass—benefits|cakewalk–pass\ benefits|cakewalk\ pass–benefits|cakewalk\ pass\-benefits|cakewalk\-pass\-benefits|cakewalk\ pass\-benefits\ program|cakewalk\-pass\ benefits\ program|cakewalk\-pass\ benefit\ program|cakewalk\-pass\ benefit\ plan|cakewalk\-pass\ benefits\ plan|cakewalk\ pass\ benefit\ programs|cakewalk\ pass\ benefits\ programs|cakewalk\ pass\ benefits\-program|cakewalk–pass\ benefit\ program|cakewalk—pass\ benefit\ program|a\ cakewalk\ pass\ benefit\ program|the\ cakewalk\ pass\ benefit\ program|a\ cakewalk\ pass\ benefits\ program|cakewalk–pass–benefit|cakewalk–pass–benefits|cakewalk—pass—benefit|cakewalk\ pass\ benefit\ for\ team|cakewalk\ pass\ benefits\ for\ team|cakewalk\ pass\ benefit\ for\ the\ team|cakewalk\ pass\ benefits\ for\ the\ team|including\ cakewalk\ pass\ benefit|including\ cakewalk\ pass\ benefits|includes\ a\ cakewalk\ pass\ benefit|includes\ the\ cakewalk\ pass\ benefit|including\ a\ cakewalk\ pass\ benefit|including\ the\ cakewalk\ pass\ benefit|your\ cakewalk\ pass\ benefit|cakewalk\ pass\ benefit\ packages|cakewalk\ pass\ benefit\ plans|cakewalk\ pass\ benefits\ packages|cakewalk\ pass\ benefits\ plans|cakewalk\ pass\ benefit\ for\ everyone|cakewalk\ pass\ benefits\ for\ everyone|cakewalk\ pass\ benefit\ for\ members|cakewalk\ pass\ benefit\ for\ workers|cakewalk—pass—benefits|cakewalk\ pass\ benefit\ for\ team\ members|cakewalk\ pass\ benefits\ for\ team\ members|cakewalk\ pass\ benefit\ for\ colleagues|cakewalk\ pass\ benefits\ for\ colleagues|cakewalk\ pass\ benefit\ for\ teammates|cakewalk\ pass\ benefits\ for\ teammates|cakewalk\ pass\ benefits\ for\ workers|cakewalk\ pass\ benefit\ for\ all\ workers|cakewalk\ pass\ benefit\ for\ personnel|cakewalk\ pass\ benefits\ for\ personnel|cakewalk\ pass\ benefits\ for\ all\ workers|cakewalk\ pass\ benefit\ for\ all\ colleagues|cakewalk\ pass\ benefit\ for\ all\ teammates|cakewalk\ pass\ benefits\ for\ all\ teammates|cakewalk\ pass\ benefit\ for\ all\ personnel|cakewalk\ pass\ benefits\ for\ all\ personnel|cakewalk\ pass\ benefits\ for\ all\ members|cakewalk\ pass\ benefit\ for\ all\ members|cakewalk\ pass\ benefit\ program\ for\ employees|cakewalk\ pass\ benefits\ program\ for\ employees|cakewalk\ pass\ benefit\ plan\ for\ staff|cakewalk\ pass\ benefits\ plan\ for\ staff|cakewalk\ pass\ benefit\ program\ for\ staff|cakewalk\ pass\ benefit\ plan\ for\ employees|cakewalk\ pass\ benefits\ program\ for\ staff|cakewalk\ pass\ benefits\ plan\ for\ employees|cakewalk\ pass\ benefit\ for\ our\ staff|cakewalk\ pass\ benefits\ for\ our\ staff|cakewalk\ pass\ benefit\ for\ our\ team|cakewalk\ pass\ benefits\ for\ our\ team|cakewalk\ pass\ benefit\ for\ our\ employees|employee\ cakewalk\ pass\ benefit\ program|employee\ cakewalk\ pass\ benefit\ plan|employees\ cakewalk\ pass\ benefit\ program|staff\ cakewalk\ pass\ benefit\ program|monthly\ cakewalk\ pass\ benefit|monthly\ cakewalk\ pass\ benefits|monthly\ cakewalk\ pass\ benefit\ program|monthly\ cakewalk\ pass\ benefits\ program|monthly\ cakewalk\ pass\ benefit\ plan|monthly\ cakewalk\ pass\ benefits\ plan|free\ cakewalk\ pass\ benefit\ plan|free\ cakewalk\ pass\ benefits\ plan|cakewalk\ pass\ benefit\ plan\ provided|cakewalk\ pass\ benefits\ plan\ provided|cakewalk\ pass\ benefit\ package\ provided|our\ cakewalk\ pass\ benefits|cakewalk\-pass\ benefit\ for\ staff|cakewalk\-pass\ benefits\ for\ staff|cakewalk\-pass\ benefit\ for\ employees|cakewalk\-pass\ benefit\ for\ team|cakewalk\-pass\ benefit\ for\ all\ employees|cakewalk\-pass\ benefit\ for\ all\ staff|cakewalk\ pass\ benefit\ for\ contractors|cakewalk\ pass\ benefits\ for\ contractors|cakewalk\ pass\ benefit\ scheme|cakewalk\ pass\ benefits\ scheme|a\ cakewalk\-pass\-benefit|a\ cakewalk\-pass\ benefit|a\ cakewalk\ pass\-benefit|the\ cakewalk\-pass\-benefit|the\ cakewalk\-pass\ benefits|the\ cakewalk\ pass\-benefits|the\ cakewalk\-pass\-benefits|cakewalk\-pass\ benefits\ programs|cakewalk\-pass\-benefits\ programs|cakewalk\ pass\-benefits\ programs|annual\ cakewalk\ pass\ benefit|annual\ cakewalk\ pass\ benefits|annual\ cakewalk\ pass\ benefit\ program|annual\ cakewalk\ pass\ benefit\ plan|cakewalk\ pass\ benefit\ for\ interns|cakewalk\ pass\ benefits\ for\ interns|cakewalk\ pass\ benefit\ program\ for\ interns|generous\ cakewalk\ pass\ benefit|generous\ cakewalk\ pass\ benefits|cakewalk\ pass\ benefit\ for\ you|cakewalk\ pass\ benefits\ for\ you|with\ a\ cakewalk\ pass\ benefit|with\ a\ cakewalk\ pass\ benefits|cakewalk\ pass\ benefit\ program\ for\ team|cakewalk\ pass\ benefits\ program\ for\ team|cakewalk\ pass\ benefit\ plan\ for\ team|cakewalk\ pass\ benefits\ plan\ for\ team|cakewalk\ pass\ benefit\ program\ for\ the\ team|cakewalk\ pass\ benefit\ plan\ for\ the\ team|cakewalk\ pass\ benefit\ program\ for\ our\ team|cakewalk\ pass\ benefit\ plan\ for\ our\ team|cakewalk\ pass\ benefit\ package\ for\ team|cakewalk\ pass\ benefits\ package\ for\ team|cakewalk\ pass\ benefit\ programs\ for\ team|cakewalk\ pass\ benefit\ plans\ for\ team|cakewalk\ pass\ benefit\ for\ new\ hires|cakewalk\ pass\ benefits\ for\ new\ hires|cakewalk\ pass\ benefit\ program\ for\ new\ hires|quarterly\ cakewalk\ pass\ benefit|quarterly\ cakewalk\ pass\ benefits|quarterly\ cakewalk\ pass\ benefit\ program|quarterly\ cakewalk\ pass\ benefit\ plan|cakewalk\ passs\ benefit|cakewalk\ passs\ benefits|cakewalk\ pass\ benefit\ monthly|cakewalk\ pass\ benefits\ monthly|wellness\ cakewalk\ pass\ benefit|cakewalk\ pass\ benefit\.\.\.|cakewalk\ pass\ benefit\ program\ for\ all\ employees|cakewalk\ pass\ benefit\ plan\ for\ all\ staff|cakewalk\ pass\ benefit\ package\ for\ employees|cakewalk\ pass\ benefit\ program\ for\ contractors|cakewalk\ pass\ benefit\ scheme\ for\ employees|cakewalk\ pass\ benefit\ for\ all\ team\ members|cakewalk\ pass\ benefit\ available\ for\ employees|cakewalk\ pass\ benefit\ included\ for\ staff|cakewalk\ pass\ benefit\ stipend|cakewalk\ pass\ benefit\ of\ \$100|cakewalk\ pass\ benefits\ program\ for\ all\ employees|cakewalk\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ cakewalk\ pass\ benefit|free\ monthly\ cakewalk\ pass\ benefits|monthly\ free\ cakewalk\ pass\ benefit|free\ weekly\ cakewalk\ pass\ benefit|free\ annual\ cakewalk\ pass\ benefit|free\ quarterly\ cakewalk\ pass\ benefit|weekly\ cakewalk\ pass\ benefit|weekly\ cakewalk\ pass\ benefits|daily\ cakewalk\ pass\ benefit|daily\ cakewalk\ pass\ benefits|generous\ cakewalk\ pass\ benefit\ program|generous\ cakewalk\ pass\ benefits\ program|generous\ cakewalk\ pass\ benefit\ plan|generous\ cakewalk\ pass\ benefit\ package|monthly\ cakewalk\ pass\ benefit\ package|monthly\ cakewalk\ pass\ benefits\ package|annual\ cakewalk\ pass\ benefit\ package|quarterly\ cakewalk\ pass\ benefit\ package|weekly\ cakewalk\ pass\ benefit\ package|monthly\ cakewalk\ pass\ stipend\ benefit|cakewalk\ pass\ benefit\ entitlement|cakewalk\ pass\ benefits\ entitlement|cakewalk\ pass\ benefit\ offer|cakewalk\ pass\ benefits\ offer|cakewalk\ pass\ benefit\ perk|cakewalk\ pass\ benefits\ perk|cakewalk\ pass\ benefit\ available\ for\ staff|cakewalk\ pass\ benefit\ \(included\)|cakewalk\ pass\ benefits\ \(included\)|free\ cakewalk\ pass\ benefit\ for\ staff|free\ cakewalk\ pass\ benefits\ for\ staff|free\ cakewalk\ pass\ benefit\ for\ employees|free\ cakewalk\ pass\ benefits\ for\ employees|free\ cakewalk\ pass\ benefit\ for\ team|free\ cakewalk\ pass\ benefit\ for\ all\ staff|free\ cakewalk\ pass\ benefit\ for\ our\ staff|free\ cakewalk\ pass\ benefit\ for\ our\ team|our\ cakewalk\ pass\ benefit\ program|our\ cakewalk\ pass\ benefits\ program|our\ cakewalk\ pass\ benefit\ plan|our\ cakewalk\ pass\ benefits\ plan|our\ cakewalk\ pass\ benefit\ package|our\ cakewalk\ pass\ benefits\ package|your\ cakewalk\ pass\ benefit\ program|your\ cakewalk\ pass\ benefit\ plan|cakewalk\ pass\ benefit\ for\ remote\ staff|cakewalk\ pass\ benefits\ for\ remote\ staff|cakewalk\ pass\ benefit\ for\ remote\ employees|cakewalk\ pass\ benefits\ for\ remote\ employees|cakewalk\ pass\ benefit\ for\ remote\ team|cakewalk\ pass\ benefit\ for\ remote\ workers|cakewalk\ pass\ benefit\ for\ remote\ team\ members|remote\ cakewalk\ pass\ benefit|remote\ cakewalk\ pass\ benefits|remote\ cakewalk\ pass\ benefit\ program|cakewalk\ pass\ benefit\ for\ hybrid\ staff|cakewalk\ pass\ benefit\ for\ hybrid\ employees|hybrid\ cakewalk\ pass\ benefit|cakewalk\ pass\ benefit\ for\ on\-site\ staff|staff\ cakewalk\ pass\ benefit|staff\ cakewalk\ pass\ benefits|cakewalk\ pass\ benefit\ schemes|cakewalk\ pass\ benefits\ schemes|cakewalk\ pass\ benefit\ of\ \$50|cakewalk\ pass\ benefits\ of\ \$50|cakewalk\ pass\ benefit\ of\ \$25|cakewalk\ pass\ benefit\ of\ \$200|monthly\ free\ cakewalk\ pass\ benefits|free\ monthly\ cakewalk\ pass\ benefit\ program|with\ cakewalk\ pass\ benefits|with\ the\ cakewalk\ pass\ benefit|with\ the\ cakewalk\ pass\ benefits|our\ cakewalk\ pass\ benefit\ for\ staff|our\ cakewalk\ pass\ benefits\ for\ staff|our\ cakewalk\ pass\ benefit\ for\ employees|our\ cakewalk\ pass\ benefit\ for\ team|your\ cakewalk\ pass\ benefit\ for\ staff|cakewalk\ pass\ benefits\ provided|cakewalk\ pass\ benefit\ provided\ for\ staff|weekly\ cakewalk\ pass\ benefit\ program|weekly\ cakewalk\ pass\ benefits\ program|weekly\ cakewalk\ pass\ benefit\ plan|daily\ cakewalk\ pass\ benefit\ program|cakewalk\ pass\ benefit\ for\ part\-timers|cakewalk\ pass\ benefits\ for\ part\-timers|cakewalk\ pass\ benefit\ for\ part\-time\ staff|cakewalk\ pass\ benefit\ for\ full\-time\ staff|complimentary\ cakewalk\ pass\ benefit|complimentary\ cakewalk\ pass\ benefits|cakewalk\ pass\ benefit\ for\ vendors|cakewalk\ pass\ benefits\ for\ vendors|cakewalk\ pass\ benefit\ onsite|cakewalk\ pass\ benefits\ onsite|cakewalk\ pass\ benefit\ on\-site|cakewalk\ pass\ benefit\ for\ seasonal\ staff|cakewalk\ pass\ benefits\ for\ seasonal\ staff|cakewalk\ pass\ benefit\ for\ temporary\ staff|cakewalk\ pass\ benefits\ for\ temporary\ staff|cakewalk\ pass\ benefit\ for\ contract\ staff|cakewalk\ pass\ benefits\ for\ contract\ staff|cakewalk\ pass\ benefits\ for\ on\-site\ staff|cakewalk\ pass\ benefits\ for\ on\-site\ employees|cakewalk\ pass\ benefits\ for\ hybrid\ staff|cakewalk\ pass\ benefits\ for\ hybrid\ employees|cakewalk\ pass\ benefit\ for\ hybrid\ team|cakewalk\ pass\ benefits\ for\ hybrid\ team|cakewalk\ pass\ benefits\ for\ remote\ workers|cakewalk\ pass\ benefit\ for\ on\-site\ team|cakewalk\ pass\ benefits\ for\ on\-site\ team|cakewalk\ pass\ benefit\ for\ on\-site\ workers|cakewalk\ pass\ benefits\ for\ on\-site\ workers|cakewalk\ pass\ benefit\ included\ for\ everyone|cakewalk\ pass\ benefits\ included\ for\ everyone|cakewalk\ pass\ benefit\ \(free\)|cakewalk\ pass\ benefits\ \(free\)|cakewalk\ pass\ benefit\ for\ seasonal\ employees|cakewalk\ pass\ benefit\ for\ temporary\ employees|seasonal\ cakewalk\ pass\ benefit|temporary\ cakewalk\ pass\ benefit|cakewalk\ pass\ benefit\ for\ seasonal\ workers|cakewalk\ pass\ benefits\ for\ seasonal\ workers|cakewalk\ pass\ benefit\ for\ contract\ workers|cakewalk\ pass\ benefits\ for\ contract\ workers|cakewalk\ pass\ benefit\ for\ hybrid\ workers|cakewalk\ pass\ benefits\ for\ hybrid\ workers|cakewalk\ pass\ benefit\ options|cakewalk\ pass\ benefits\ options|cakewalk\ pass\ benefit\ option|cakewalk\ pass\ benefit\ for\ volunteers|cakewalk\ pass\ benefits\ for\ volunteers|cakewalk\ pass\ benefits\?|cakewalk\ pass\ benefits:|cakewalk\ pass\ benefits\.|cakewalk\ pass\ benefits!|cakewalk\ pass\ benefits\)|cakewalk\ pass\ benefit\ included\ for\ all|employees\ cakewalk\ pass\ benefit|employees\ cakewalk\ pass\ benefits|a\ cakewalk\ pass\ benefit\ for\ employees|a\ cakewalk\ pass\ benefit\ for\ staff|the\ cakewalk\ pass\ benefit\ for\ employees|the\ cakewalk\ pass\ benefit\ for\ staff|cakewalk\ pass\ benefit\ for\ the\ whole\ team|cakewalk\ pass\ benefits\ for\ the\ whole\ team|cakewalk\ pass\ benefit\ for\ everybody|cakewalk\ pass\ benefits\ for\ everybody|paid\ cakewalk\ pass\ benefit|paid\ cakewalk\ pass\ benefits|cakewalk\ pass\ benefit\ reimbursement|cakewalk\ pass\ benefits\ reimbursement|cakewalk\ pass\ benefit\ for\ new\ staff|cakewalk\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ cakewalk\ pass\ benefit|includes\ generous\ cakewalk\ pass\ benefit|cakewalk\ pass\ benefit\ for\ new\ employees|cakewalk\ pass\ benefits\ for\ new\ employees|cakewalk\ pass\ benefit\ for\ all|cakewalk\ pass\ benefits\ for\ all|cakewalk\ pass\ benefit\ for\ the\ staff|cakewalk\ pass\ benefits\ for\ the\ staff|cakewalk\ pass\ benefit\ for\ the\ employees|cakewalk\ pass\ benefits\ for\ the\ employees|cakewalk\ pass\ benefit\ for\ people|cakewalk\ pass\ benefits\ for\ people|cakewalk\ pass\ benefit\ for\ the\ office|cakewalk\ pass\ benefits\ for\ the\ office|offers\ cakewalk\ pass\ benefit|offers\ cakewalk\ pass\ benefits|cakewalk\ pass\ benefit\ at\ no\ cost|cakewalk\ pass\ benefits\ at\ no\ cost|cakewalk\ pass\ benefit\ annually|cakewalk\ pass\ benefits\ annually|cakewalk\ pass\ benefit\ yearly|cakewalk\ pass\ benefits\ yearly|cakewalk\ pass\ benefit\ for\ staff\ members|cakewalk\ pass\ benefits\ for\ staff\ members|cakewalk\ pass\ benefit\ of\ \$75|cakewalk\ pass\ benefit\ of\ \$150|cakewalk\ pass\ benefit\ of\ \$1000|yearly\ cakewalk\ pass\ benefit|yearly\ cakewalk\ pass\ benefits|we\ offer\ a\ cakewalk\ pass\ benefit|we\ offer\ cakewalk\ pass\ benefit|cakewalk\ pass\ benefit\ applies|cakewalk\ pass\ benefits\ apply|cakewalk\ pass\ benefit\ eligibility|cakewalk\ pass\ benefits\ eligibility|cakewalk\ pass\ benefit\ for\ freelancers|cakewalk\ pass\ benefits\ for\ freelancers|cakewalk\ pass\ benefit\ for\ gig\ workers|cakewalk\ pass\ benefit\ for\ shift\ workers|cakewalk\ pass\ benefit\ for\ night\ staff|cakewalk\ pass\ benefit\ for\ weekend\ staff|cakewalk\ pass\ benefit\ for\ hourly\ staff|cakewalk\ pass\ benefit\ for\ managers|cakewalk\ pass\ benefit\ for\ directors|cakewalk\ pass\ benefit\ for\ drivers|cakewalk\ pass\ benefit\ for\ nurses|cakewalk\ pass\ benefit\ for\ trainees|cakewalk\ pass\ benefit\ for\ part\-time\ workers|cakewalk\ pass\ benefits\ for\ part\-time\ workers|cakewalk\ pass\ benefit\ for\ full\-time\ workers|cakewalk\ pass\ benefits\ for\ full\-time\ workers|cakewalk\ pass\ benefit\ for\ our\ contractors|cakewalk\ pass\ benefits\ for\ our\ contractors|cakewalk\ pass\ benefit\ of\ \$250|cakewalk\ pass\ benefit\ of\ \$300|cakewalk\ pass\ benefit\ worth\ \$100|cakewalk\ pass\ benefit\ worth\ \$500|cakewalk\ pass\ benefit\ up\ to\ \$100|cakewalk\ pass\ benefits\ up\ to\ \$100|cakewalk\ pass\ benefit\ \(monthly\)|cakewalk\ pass\ benefits\ \(monthly\)|cakewalk\ pass\ benefit\ \(remote\)|cakewalk\ pass\ benefit\ \(for\ employees\)|cakewalk\ pass\ benefit\ subsidy|cakewalk\ pass\ benefit\ discount|cakewalk\ pass\ benefit\ voucher|subsidized\ cakewalk\ pass\ benefit|subsidized\ cakewalk\ pass\ benefits|company\ cakewalk\ pass\ benefit|company\ cakewalk\ pass\ benefits|cakewalk\ pass\ benefit\ –\ program|cakewalk\ pass\ benefit\ –\ included|cakewalk\ pass\ benefit!!|cakewalk\ pass\ benefits!!|cakewalk\ pass\ benefit!\?|cakewalk\ pass\ benefit\ for\ students|cakewalk\ pass\ benefits\ for\ students|cakewalk\ pass\ benefit\ for\ learners|cakewalk\ pass\ benefits\ for\ learners|cakewalk\ pass\ benefit\ for\ pupils|cakewalk\ pass\ benefit\ for\ teachers|cakewalk\ pass\ benefit\ for\ parents|cakewalk\ pass\ benefit\ for\ graduates|cakewalk\ pass\ benefit\ for\ alumni|cakewalk\ pass\ benefit\ for\ a\ student|student\ cakewalk\ pass\ benefit|student\ cakewalk\ pass\ benefits|cakewalk\ pass\ benefit\ credit|cakewalk\ pass\ benefits\ credit|cakewalk\ pass\ benefit\ credits|cakewalk\ pass\ benefit\ worth\ \$250|cakewalk\ pass\ benefits\ worth\ \$250|cakewalk\ pass\ benefit\ worth\ \$50|cakewalk\ pass\ benefit\ worth\ \$200|cakewalk\ pass\ benefit\ worth\ \$75|cakewalk\ pass\ benefit\ worth\ \$150|cakewalk\ pass\ benefit\ of\ \$500|cakewalk\ pass\ benefits\ of\ \$500|cakewalk\ pass\ benefit\ up\ to\ \$250|cakewalk\ pass\ benefits\ up\ to\ \$250|cakewalk\ pass\ benefit\ allowance|cakewalk\ pass\ benefits\ allowance|cakewalk\ pass\ benefit\ cashback|cakewalk\ pass\ benefit\ rebate|cakewalk\ pass\ benefit\ refund|cakewalk\ pass\ benefit\-programs|cakewalk\ pass\ benefits\-programs|cakewalk\ pass\ benefit\-plans|cakewalk\ pass\ benefit\-packages|cakewalk\ pass\ benefit–program|cakewalk\ pass\ benefit–programs|cakewalk\ pass\ benefit–plan|cakewalk\ pass\ benefit–plans|cakewalk\ pass\ benefit–package|cakewalk\ pass\ benefit–packages|cakewalk\ pass\ benefits–program|cakewalk\ pass\ benefits–programs|cakewalk\ pass\ benefit—program|cakewalk\ pass\ benefit—programs|cakewalk\ pass\ benefit—plan|cakewalk\ pass\ benefit—package|cakewalk\ pass\ benefit\ \(staff\)|cakewalk\ pass\ benefits\ \(staff\)|cakewalk\ pass\ benefit\ \(employees\)|cakewalk\ pass\ benefit\ \(team\)|cakewalk\ pass\ benefit\ \(all\ staff\)|cakewalk\ pass\ benefit\ \(everyone\)|cakewalk\ pass\ benefit\ \(for\ staff\)|no\ cakewalk\ pass\ benefit|no\ cakewalk\ pass\ benefits|cakewalk\ pass\ benefit\ policy|cakewalk\ pass\ benefits\ policy|cakewalk\ pass\ benefit\ policies|cakewalk\ pass\ benefits–plan|cakewalk\ pass\ benefits–plans|cakewalk\ pass\ benefits–package|cakewalk\ pass\ benefits–packages|cakewalk\ pass\ benefits—program|cakewalk\ pass\ benefits—programs|cakewalk\ pass\ benefits—plan|cakewalk\ pass\ benefits—plans|cakewalk\ pass\ benefits—package|cakewalk\ pass\ benefits—packages|cakewalk\ pass\ benefit—plans|cakewalk\ pass\ benefit—packages|cakewalk\ pass\ benefit\-perk|cakewalk\ pass\ benefit\-perks|cakewalk\ pass\ benefits\-perk|cakewalk\ pass\ benefit\-scheme|cakewalk\ pass\ benefit\-schemes|cakewalk\ pass\ benefit\-option|cakewalk\ pass\ benefit\-options|cakewalk\ pass\ benefit\-policy|cakewalk\ pass\ benefit\-policies|cakewalk\ pass\ benefit\-entitlement|cakewalk\ pass\ benefit\-reimbursement|cakewalk\ pass\ benefit\-stipend|cakewalk\ pass\ benefit\-allowance|a\ cakewalk\ pass\ benefit\ plan|a\ cakewalk\ pass\ benefit\ plans|a\ cakewalk\ pass\ benefit\ package|a\ cakewalk\ pass\ benefit\ packages|a\ cakewalk\ pass\ benefits\ plan|a\ cakewalk\ pass\ benefits\ package|a\ cakewalk\ pass\ benefit\ perk|a\ cakewalk\ pass\ benefit\ scheme|a\ cakewalk\ pass\ benefit\ policy|the\ cakewalk\ pass\ benefit\ plan|the\ cakewalk\ pass\ benefit\ package|the\ cakewalk\ pass\ benefits\ plan|the\ cakewalk\ pass\ benefits\ package|the\ cakewalk\ pass\ benefit\ perk|the\ cakewalk\ pass\ benefit\ scheme|cakewalk\ pass\ benefit\ today|cakewalk\ pass\ benefits\ today|cakewalk\ pass\ benefit\ now|cakewalk\ pass\ benefits\ now|cakewalk\ pass\ benefit\ plan\ today|cakewalk\ pass\ benefit\ program\ today|cakewalk\ pass\ benefit\ of\ \$400|cakewalk\ pass\ benefits\ of\ \$400|cakewalk\ pass\ benefit\ worth\ \$400|cakewalk\ pass\ benefits\ worth\ \$400|cakewalk\ pass\ benefit\ up\ to\ \$400|cakewalk\ pass\ benefits\ up\ to\ \$400|cakewalk\ pass\ benefit\ of\ \$600|cakewalk\ pass\ benefits\ of\ \$600|cakewalk\ pass\ benefit\ worth\ \$600|cakewalk\ pass\ benefits\ worth\ \$600|cakewalk\ pass\ benefit\ up\ to\ \$600|cakewalk\ pass\ benefits\ up\ to\ \$600|cakewalk\ pass\ benefit\ of\ \$800|cakewalk\ pass\ benefits\ of\ \$800|cakewalk\ pass\ benefit\ worth\ \$800|cakewalk\ pass\ benefits\ worth\ \$800|cakewalk\ pass\ benefit\ up\ to\ \$800|cakewalk\ pass\ benefits\ up\ to\ \$800|cakewalk\ pass\ benefit\ for\ dads|cakewalk\ pass\ benefits\ for\ dads|cakewalk\ pass\ benefit\ for\ fathers|cakewalk\ pass\ benefits\ for\ fathers|cakewalk\ pass\ benefits\ for\ parents|cakewalk\ pass\ benefit\ for\ crew|cakewalk\ pass\ benefits\ for\ crew|cakewalk\ pass\ benefit\ for\ aides|cakewalk\ pass\ benefits\ for\ aides|cakewalk\ pass\ benefit\ for\ temps|cakewalk\ pass\ benefits\ for\ temps|cakewalk\ pass\ benefit\ for\ helpers|cakewalk\ pass\ benefits\ for\ helpers|cakewalk\ pass\ benefit\ for\ apprentices|cakewalk\ pass\ benefits\ for\ apprentices|cakewalk\ pass\ benefit\ for\ applicants|cakewalk\ pass\ benefits\ for\ applicants|cakewalk\ pass\ benefit\ for\ candidates|cakewalk\ pass\ benefits\ for\ candidates|cakewalk\ pass\ benefit\ for\ executives|cakewalk\ pass\ benefits\ for\ executives|cakewalk\ pass\ benefit\ bonus|cakewalk\ pass\ benefits\ bonus|cakewalk\ pass\ benefit\ grant|cakewalk\ pass\ benefits\ grant|cakewalk\ pass\ benefit\ points|cakewalk\ pass\ benefits\ points|cakewalk\ pass\ benefit\ reward|cakewalk\ pass\ benefits\ reward|cakewalk\ pass\ benefit\ coverage|cakewalk\ pass\ benefits\ coverage|cakewalk\ pass\ benefit\ fund|cakewalk\ pass\ benefits\ fund|cakewalk\ pass\ benefit\ support|cakewalk\ pass\ benefits\ support|additional\ cakewalk\ pass\ benefit|additional\ cakewalk\ pass\ benefits|extra\ cakewalk\ pass\ benefit|extra\ cakewalk\ pass\ benefits|cakewalk\ pass\ benefit\ \$400|cakewalk\ pass\ benefits\ \$400|cakewalk\ pass\ benefit\ \$600|cakewalk\ pass\ benefits\ \$600|cakewalk\ pass\ benefit\ \$800|cakewalk\ pass\ benefits\ \$800|cakewalk\ pass\ benefit\ \$900|cakewalk\ pass\ benefits\ \$900|cakewalk\ pass\ benefit\ of\ \$900|cakewalk\ pass\ benefits\ of\ \$900|cakewalk\ pass\ benefit\ worth\ \$900|cakewalk\ pass\ benefits\ worth\ \$900|cakewalk\ pass\ benefit\ up\ to\ \$900|cakewalk\ pass\ benefits\ up\ to\ \$900|cakewalk\ pass\ benefit\ for\ moms|cakewalk\ pass\ benefits\ for\ moms|cakewalk\ pass\ benefit\ for\ mothers|cakewalk\ pass\ benefits\ for\ mothers|cakewalk\ pass\ benefit\ for\ kids|cakewalk\ pass\ benefits\ for\ kids|cakewalk\ pass\ benefit\ for\ children|cakewalk\ pass\ benefits\ for\ children|cakewalk\ pass\ benefit\ for\ seniors|cakewalk\ pass\ benefits\ for\ seniors|cakewalk\ pass\ benefit\ for\ retirees|cakewalk\ pass\ benefits\ for\ retirees|cakewalk\ pass\ benefit\ for\ veterans|cakewalk\ pass\ benefits\ for\ veterans|cakewalk\ pass\ benefit\ for\ spouses|cakewalk\ pass\ benefits\ for\ spouses|cakewalk\ pass\ benefit\ for\ partners|cakewalk\ pass\ benefits\ for\ partners|cakewalk\ pass\ benefit\ for\ families|cakewalk\ pass\ benefits\ for\ families|cakewalk\ pass\ benefit\ for\ dependents|cakewalk\ pass\ benefits\ for\ dependents|cakewalk\ pass\ benefit\ card|cakewalk\ pass\ benefits\ card|cakewalk\ pass\ benefit\ pass|cakewalk\ pass\ benefits\ pass|cakewalk\ pass\ benefit\ access|cakewalk\ pass\ benefits\ access|cakewalk\ pass\ benefit\ entry|cakewalk\ pass\ benefits\ entry|cakewalk\ pass\ benefit\ \$1000|cakewalk\ pass\ benefits\ \$1000|cakewalk\ pass\ benefit\ worth\ \$1000|cakewalk\ pass\ benefits\ worth\ \$1000|cakewalk\ pass\ benefit\ up\ to\ \$1000|cakewalk\ pass\ benefits\ up\ to\ \$1000|cakewalk\ pass\ benefit\ \$125|cakewalk\ pass\ benefits\ \$125|cakewalk\ pass\ benefit\ \$175|cakewalk\ pass\ benefits\ \$175|cakewalk\ pass\ benefit\ for\ grandparents|cakewalk\ pass\ benefits\ for\ grandparents|cakewalk\ pass\ benefit\ for\ toddlers|cakewalk\ pass\ benefits\ for\ toddlers|cakewalk\ pass\ benefit\ for\ infants|cakewalk\ pass\ benefits\ for\ infants|cakewalk\ pass\ benefit\ for\ babies|cakewalk\ pass\ benefits\ for\ babies|cakewalk\ pass\ benefit\ for\ teens|cakewalk\ pass\ benefits\ for\ teens|cakewalk\ pass\ benefit\ for\ teenagers|cakewalk\ pass\ benefits\ for\ teenagers|cakewalk\ pass\ benefit\ for\ adults|cakewalk\ pass\ benefits\ for\ adults|cakewalk\ pass\ benefit\ for\ women|cakewalk\ pass\ benefits\ for\ women|cakewalk\ pass\ benefit\ for\ men|cakewalk\ pass\ benefits\ for\ men|cakewalk\ pass\ benefit\ for\ girls|cakewalk\ pass\ benefits\ for\ girls|cakewalk\ pass\ benefit\ for\ boys|cakewalk\ pass\ benefits\ for\ boys|cakewalk\ pass\ benefit\ ticket|cakewalk\ pass\ benefits\ ticket|cakewalk\ pass\ benefits\ voucher|cakewalk\ pass\ benefit\ membership|cakewalk\ pass\ benefits\ membership|cakewalk\ pass\ benefit\ subscription|cakewalk\ pass\ benefits\ subscription|cakewalk\ pass\ benefit\ \$1500|cakewalk\ pass\ benefits\ \$1500|cakewalk\ pass\ benefit\ worth\ \$1500|cakewalk\ pass\ benefits\ worth\ \$1500|cakewalk\ pass\ benefit\ up\ to\ \$1500|cakewalk\ pass\ benefits\ up\ to\ \$1500|cakewalk\ pass\ benefit\ \$225|cakewalk\ pass\ benefits\ \$225|cakewalk\ pass\ benefit\ \$275|cakewalk\ pass\ benefits\ \$275|cakewalk\ pass\ benefit\ is\ included|cakewalk\ pass\ benefits\ are\ included|cakewalk\ pass\ benefit\ is\ provided|cakewalk\ pass\ benefits\ are\ provided|cakewalk\ pass\ benefit\ \-\ included|cakewalk\ pass\ benefits\ \-\ included|cakewalk\ pass\ benefit\ \-\ provided|cakewalk\ pass\ benefits\ \-\ provided|a\ monthly\ cakewalk\ pass\ benefit|a\ monthly\ cakewalk\ pass\ benefits|the\ monthly\ cakewalk\ pass\ benefit|cakewalk\ pass\ benefit\ per\ month|cakewalk\ pass\ benefits\ per\ month|cakewalk\ pass\ benefit\ per\ year|cakewalk\ pass\ benefits\ per\ year|cakewalk\ pass\ benefit\ \(worth\ \$100\)|cakewalk\ pass\ benefits\ \(worth\ \$100\)|cakewalk\ pass\ benefit\ \&\ more|cakewalk\ pass\ benefits\ \&\ more|cakewalk\ pass\ benefit\ from\ day\ one|cakewalk\ pass\ benefits\ from\ day\ one|cakewalk\ pass\ benefit\ for\ every\ employee|cakewalk\ pass\ benefits\ for\ every\ employee|cakewalk\ pass\ benefit\ for\ each\ employee|cakewalk\ pass\ benefits\ for\ each\ employee|cakewalk\ pass\ benefit\ for\ every\ worker|cakewalk\ pass\ benefits\ for\ every\ worker|cakewalk\ pass\ benefit\ for\ each\ worker|cakewalk\ pass\ benefits\ for\ each\ worker|cakewalk\ pass\ benefit\ for\ employee|cakewalk\ pass\ benefits\ for\ employee|cakewalk\ pass\ benefit\ for\ worker|cakewalk\ pass\ benefits\ for\ worker|cakewalk\ pass\ benefit\ for\ all\ the\ staff|cakewalk\ pass\ benefits\ for\ all\ the\ staff|cakewalk\ pass\ benefit\ for\ all\ the\ employees|cakewalk\ pass\ benefits\ for\ all\ the\ employees|cakewalk\ pass\ benefit\ perks|cakewalk\ pass\ benefits\ perks|cakewalk\ pass\ benefit\ weekly|cakewalk\ pass\ benefits\ weekly|cakewalk\ pass\ benefit\ \$700|cakewalk\ pass\ benefits\ \$700|cakewalk\ pass\ benefit\ \$500|cakewalk\ pass\ benefits\ \$500|cakewalk\ pass\ benefit\ worth\ \$950|cakewalk\ pass\ benefits\ worth\ \$950|cakewalk\ pass\ benefit\ worth\ \$700|cakewalk\ pass\ benefits\ worth\ \$700|cakewalk\ pass\ benefit\ up\ to\ \$700|cakewalk\ pass\ benefits\ up\ to\ \$700|cakewalk\ pass\ benefit\ for\ sons|cakewalk\ pass\ benefits\ for\ sons|cakewalk\ pass\ benefit\ for\ daughters|cakewalk\ pass\ benefits\ for\ daughters|cakewalk\ pass\ benefit\ for\ siblings|cakewalk\ pass\ benefits\ for\ siblings|cakewalk\ pass\ benefit\ for\ brothers|cakewalk\ pass\ benefits\ for\ brothers|cakewalk\ pass\ benefit\ for\ sisters|cakewalk\ pass\ benefits\ for\ sisters|cakewalk\ pass\ benefit\ for\ husbands|cakewalk\ pass\ benefits\ for\ husbands|cakewalk\ pass\ benefit\ for\ wives|cakewalk\ pass\ benefits\ for\ wives|cakewalk\ pass\ benefit\ for\ grandchildren|cakewalk\ pass\ benefits\ for\ grandchildren|cakewalk\ pass\ benefit\ for\ nieces|cakewalk\ pass\ benefits\ for\ nieces|cakewalk\ pass\ benefit\ for\ nephews|cakewalk\ pass\ benefits\ for\ nephews|cakewalk\ pass\ benefit\ for\ uncles|cakewalk\ pass\ benefits\ for\ uncles|cakewalk\ pass\ benefit\ for\ aunts|cakewalk\ pass\ benefits\ for\ aunts|cakewalk\ pass\ benefit\ for\ cousins|cakewalk\ pass\ benefits\ for\ cousins|cakewalk\ pass\ benefit\ wallet|cakewalk\ pass\ benefits\ wallet|cakewalk\ pass\ benefit\ gift|cakewalk\ pass\ benefits\ gift|cakewalk\ pass\ benefit\ coupon|cakewalk\ pass\ benefits\ coupon|cakewalk\ pass\ benefit\ deal|cakewalk\ pass\ benefits\ deal|cakewalk\ pass\ benefit\ credit\ card|cakewalk\ pass\ benefits\ credit\ card|cakewalk\ pass\ benefit\ gift\ card|cakewalk\ pass\ benefits\ gift\ card|cakewalk\ pass\ benefit\ \$2000|cakewalk\ pass\ benefits\ \$2000|cakewalk\ pass\ benefit\ worth\ \$2000|cakewalk\ pass\ benefits\ worth\ \$2000|cakewalk\ pass\ benefit\ up\ to\ \$2000|cakewalk\ pass\ benefits\ up\ to\ \$2000|cakewalk\ pass\ benefit\ \$325|cakewalk\ pass\ benefits\ \$325|cakewalk\ pass\ benefit\ \$375|cakewalk\ pass\ benefits\ \$375|cakewalk\ pass\ benefit…|cakewalk\ pass\ benefits…|cakewalk\ pass\ benefit\ …|cakewalk\ pass\ benefits\ …|cakewalk\ pass\ benefit\-|cakewalk\ pass\ benefits\-|cakewalk\ pass\ benefit\ \-|cakewalk\ pass\ benefits\ \-|cakewalk\ pass\ benefit–|cakewalk\ pass\ benefits–|cakewalk\ pass\ benefit—|cakewalk\ pass\ benefits—|cakewalk\ pass\ benefit\ wallet\ for\ employees|cakewalk\ pass\ benefits\ wallet\ for\ employees|cakewalk\ pass\ benefit\ wallet\ for\ staff|cakewalk\ pass\ benefits\ wallet\ for\ staff|cakewalk\ pass\ benefit\ for\ in\-laws|cakewalk\ pass\ benefits\ for\ in\-laws|cakewalk\ pass\ benefit\ for\ stepchildren|cakewalk\ pass\ benefits\ for\ stepchildren|cakewalk\ pass\ benefit\ for\ stepkids|cakewalk\ pass\ benefits\ for\ stepkids|cakewalk\ pass\ benefit\ for\ foster\ children|cakewalk\ pass\ benefits\ for\ foster\ children|cakewalk\ pass\ benefit\ for\ adopted\ children|cakewalk\ pass\ benefits\ for\ adopted\ children|cakewalk\ pass\ benefit\ for\ godchildren|cakewalk\ pass\ benefits\ for\ godchildren|cakewalk\ pass\ benefit\ for\ grandsons|cakewalk\ pass\ benefits\ for\ grandsons|cakewalk\ pass\ benefit\ for\ granddaughters|cakewalk\ pass\ benefits\ for\ granddaughters|cakewalk\ pass\ benefit\ for\ great\-grandchildren|cakewalk\ pass\ benefits\ for\ great\-grandchildren|cakewalk\ pass\ benefit\ for\ parents\-in\-law|cakewalk\ pass\ benefits\ for\ parents\-in\-law|cakewalk\ pass\ benefit\ for\ mothers\-in\-law|cakewalk\ pass\ benefits\ for\ mothers\-in\-law|cakewalk\ pass\ benefit\ for\ fathers\-in\-law|cakewalk\ pass\ benefits\ for\ fathers\-in\-law|cakewalk\ pass\ benefit\ for\ sisters\-in\-law|cakewalk\ pass\ benefits\ for\ sisters\-in\-law|cakewalk\ pass\ benefit\ for\ brothers\-in\-law|cakewalk\ pass\ benefits\ for\ brothers\-in\-law|cakewalk\ pass\ benefit\ check|cakewalk\ pass\ benefits\ check|cakewalk\ pass\ benefit\ payout|cakewalk\ pass\ benefits\ payout|cakewalk\ pass\ benefit\ app|cakewalk\ pass\ benefits\ app|cakewalk\ pass\ benefit\ portal|cakewalk\ pass\ benefits\ portal|cakewalk\ pass\ benefit\ account|cakewalk\ pass\ benefits\ account|cakewalk\ pass\ benefit\ balance|cakewalk\ pass\ benefits\ balance|cakewalk\ pass\ benefit\ \$2500|cakewalk\ pass\ benefits\ \$2500|cakewalk\ pass\ benefit\ worth\ \$2500|cakewalk\ pass\ benefits\ worth\ \$2500|cakewalk\ pass\ benefit\ up\ to\ \$2500|cakewalk\ pass\ benefits\ up\ to\ \$2500|cakewalk\ pass\ benefit\ \$100|cakewalk\ pass\ benefits\ \$100|cakewalk\ pass\ benefit\ \$425|cakewalk\ pass\ benefits\ \$425|cakewalk\ pass\ benefit\ \$475|cakewalk\ pass\ benefits\ \$475|cakewalk\ pass\ benefit\ each\ month|cakewalk\ pass\ benefits\ each\ month|cakewalk\ pass\ benefit\ every\ month|cakewalk\ pass\ benefits\ every\ month|cakewalk\ pass\ benefit\ each\ year|cakewalk\ pass\ benefits\ each\ year|cakewalk\ pass\ benefit\ every\ year|cakewalk\ pass\ benefits\ every\ year|cakewalk\ pass\ benefit\ each\ week|cakewalk\ pass\ benefits\ each\ week|cakewalk\ pass\ benefit\ every\ week|cakewalk\ pass\ benefits\ every\ week|cakewalk\ pass\ benefit\ each\ day|cakewalk\ pass\ benefits\ each\ day|cakewalk\ pass\ benefit\ every\ day|cakewalk\ pass\ benefits\ every\ day|cakewalk\ pass\ benefit\ per\ week|cakewalk\ pass\ benefits\ per\ week|cakewalk\ pass\ benefit\ per\ day|cakewalk\ pass\ benefits\ per\ day|cakewalk\ pass\ benefit;|cakewalk\ pass\ benefits;|cakewalk\ pass\ benefit,|cakewalk\ pass\ benefits,|cakewalk\ pass\ benefit\ check\ for\ employees|cakewalk\ pass\ benefits\ check\ for\ employees|cakewalk\ pass\ benefit\ account\ for\ staff|cakewalk\ pass\ benefits\ account\ for\ staff|free\ cakewalk\ pass\ benefits\ for\ all\ staff|free\ cakewalk\ pass\ benefit\ for\ all\ employees|free\ cakewalk\ pass\ benefits\ for\ all\ employees|free\ cakewalk\ pass\ benefits\ for\ team|free\ cakewalk\ pass\ benefit\ for\ volunteers|free\ cakewalk\ pass\ benefits\ for\ volunteers|free\ cakewalk\ pass\ benefit\ for\ workers|free\ cakewalk\ pass\ benefits\ for\ workers|free\ cakewalk\ pass\ benefit\ for\ everyone|free\ cakewalk\ pass\ benefits\ for\ everyone|free\ cakewalk\ pass\ benefit\ for\ team\ members|free\ cakewalk\ pass\ benefits\ for\ team\ members|free\ cakewalk\ pass\ benefit\ for\ colleagues|free\ cakewalk\ pass\ benefits\ for\ colleagues|includes\ cakewalk\ pass\ benefit\ for\ staff|includes\ cakewalk\ pass\ benefits\ for\ staff|includes\ cakewalk\ pass\ benefit\ for\ employees|includes\ cakewalk\ pass\ benefits\ for\ employees|includes\ cakewalk\ pass\ benefit\ for\ all\ staff|includes\ cakewalk\ pass\ benefits\ for\ all\ staff|includes\ cakewalk\ pass\ benefit\ for\ all\ employees|includes\ cakewalk\ pass\ benefits\ for\ all\ employees|includes\ cakewalk\ pass\ benefit\ for\ team|includes\ cakewalk\ pass\ benefits\ for\ team|includes\ cakewalk\ pass\ benefit\ for\ volunteers|includes\ cakewalk\ pass\ benefits\ for\ volunteers|includes\ cakewalk\ pass\ benefit\ for\ workers|includes\ cakewalk\ pass\ benefits\ for\ workers|includes\ cakewalk\ pass\ benefit\ for\ everyone|includes\ cakewalk\ pass\ benefits\ for\ everyone|includes\ cakewalk\ pass\ benefit\ for\ team\ members|includes\ cakewalk\ pass\ benefits\ for\ team\ members|includes\ cakewalk\ pass\ benefit\ for\ colleagues|includes\ cakewalk\ pass\ benefits\ for\ colleagues|with\ cakewalk\ pass\ benefit\ for\ staff|with\ cakewalk\ pass\ benefits\ for\ staff|with\ cakewalk\ pass\ benefit\ for\ employees|with\ cakewalk\ pass\ benefits\ for\ employees|with\ cakewalk\ pass\ benefit\ for\ all\ staff|with\ cakewalk\ pass\ benefits\ for\ all\ staff|with\ cakewalk\ pass\ benefit\ for\ all\ employees|with\ cakewalk\ pass\ benefits\ for\ all\ employees|with\ cakewalk\ pass\ benefit\ for\ team|with\ cakewalk\ pass\ benefits\ for\ team|with\ cakewalk\ pass\ benefit\ for\ volunteers|with\ cakewalk\ pass\ benefits\ for\ volunteers|with\ cakewalk\ pass\ benefit\ for\ workers|with\ cakewalk\ pass\ benefits\ for\ workers|with\ cakewalk\ pass\ benefit\ for\ everyone|with\ cakewalk\ pass\ benefits\ for\ everyone|with\ cakewalk\ pass\ benefit\ for\ team\ members|with\ cakewalk\ pass\ benefits\ for\ team\ members|with\ cakewalk\ pass\ benefit\ for\ colleagues|with\ cakewalk\ pass\ benefits\ for\ colleagues|our\ cakewalk\ pass\ benefits\ for\ employees|our\ cakewalk\ pass\ benefit\ for\ all\ staff|our\ cakewalk\ pass\ benefits\ for\ all\ staff|our\ cakewalk\ pass\ benefit\ for\ all\ employees|our\ cakewalk\ pass\ benefits\ for\ all\ employees|our\ cakewalk\ pass\ benefits\ for\ team|our\ cakewalk\ pass\ benefit\ for\ volunteers|our\ cakewalk\ pass\ benefits\ for\ volunteers|our\ cakewalk\ pass\ benefit\ for\ workers|our\ cakewalk\ pass\ benefits\ for\ workers|our\ cakewalk\ pass\ benefit\ for\ everyone|our\ cakewalk\ pass\ benefits\ for\ everyone|our\ cakewalk\ pass\ benefit\ for\ team\ members|our\ cakewalk\ pass\ benefits\ for\ team\ members|our\ cakewalk\ pass\ benefit\ for\ colleagues|our\ cakewalk\ pass\ benefits\ for\ colleagues|your\ cakewalk\ pass\ benefits\ for\ staff|your\ cakewalk\ pass\ benefit\ for\ employees|your\ cakewalk\ pass\ benefits\ for\ employees|your\ cakewalk\ pass\ benefit\ for\ all\ staff|your\ cakewalk\ pass\ benefits\ for\ all\ staff|your\ cakewalk\ pass\ benefit\ for\ all\ employees|your\ cakewalk\ pass\ benefits\ for\ all\ employees|your\ cakewalk\ pass\ benefit\ for\ team|your\ cakewalk\ pass\ benefits\ for\ team|your\ cakewalk\ pass\ benefit\ for\ volunteers|your\ cakewalk\ pass\ benefits\ for\ volunteers|your\ cakewalk\ pass\ benefit\ for\ workers|your\ cakewalk\ pass\ benefits\ for\ workers|your\ cakewalk\ pass\ benefit\ for\ everyone|your\ cakewalk\ pass\ benefits\ for\ everyone|your\ cakewalk\ pass\ benefit\ for\ team\ members|your\ cakewalk\ pass\ benefits\ for\ team\ members|your\ cakewalk\ pass\ benefit\ for\ colleagues|your\ cakewalk\ pass\ benefits\ for\ colleagues|cakewalk\ pass\ benefit\ for\ widows|cakewalk\ pass\ benefits\ for\ widows|cakewalk\ pass\ benefit\ for\ widowers|cakewalk\ pass\ benefits\ for\ widowers|cakewalk\ pass\ benefit\ for\ orphans|cakewalk\ pass\ benefits\ for\ orphans|cakewalk\ pass\ benefit\ for\ foster\ parents|cakewalk\ pass\ benefits\ for\ foster\ parents|cakewalk\ pass\ benefit\ for\ single\ parents|cakewalk\ pass\ benefits\ for\ single\ parents|cakewalk\ pass\ benefit\ for\ new\ parents|cakewalk\ pass\ benefits\ for\ new\ parents|cakewalk\ pass\ benefit\ for\ expecting\ mothers|cakewalk\ pass\ benefits\ for\ expecting\ mothers|cakewalk\ pass\ benefit\ for\ pregnant\ women|cakewalk\ pass\ benefits\ for\ pregnant\ women|cakewalk\ pass\ benefit\ helpline|cakewalk\ pass\ benefits\ helpline|cakewalk\ pass\ benefit\ hotline|cakewalk\ pass\ benefits\ hotline|cakewalk\ pass\ benefit\ center|cakewalk\ pass\ benefits\ center|cakewalk\ pass\ benefit\ centre|cakewalk\ pass\ benefits\ centre|cakewalk\ pass\ benefit\ office|cakewalk\ pass\ benefits\ office|cakewalk\ pass\ benefit\ desk|cakewalk\ pass\ benefits\ desk|cakewalk\ pass\ benefit\ line|cakewalk\ pass\ benefits\ line|cakewalk\ pass\ benefit\ \$3000|cakewalk\ pass\ benefits\ \$3000|cakewalk\ pass\ benefit\ worth\ \$3000|cakewalk\ pass\ benefits\ worth\ \$3000|cakewalk\ pass\ benefit\ up\ to\ \$3000|cakewalk\ pass\ benefits\ up\ to\ \$3000|cakewalk\ pass\ benefit\ \$525|cakewalk\ pass\ benefits\ \$525|cakewalk\ pass\ benefit\ \$575|cakewalk\ pass\ benefits\ \$575|cakewalk\ pass\ benefit\ twice\ a\ month|cakewalk\ pass\ benefits\ twice\ a\ month|cakewalk\ pass\ benefit\ twice\ a\ year|cakewalk\ pass\ benefits\ twice\ a\ year|cakewalk\ pass\ benefit\ once\ a\ month|cakewalk\ pass\ benefits\ once\ a\ month|cakewalk\ pass\ benefit\ once\ a\ year|cakewalk\ pass\ benefits\ once\ a\ year|cakewalk\ pass\ benefit\.\.|cakewalk\ pass\ benefits\.\.|free\ cakewalk\-pass\ benefit|free\ cakewalk\-pass\ benefits|includes\ cakewalk\-pass\ benefit|includes\ cakewalk\-pass\ benefits|with\ cakewalk\-pass\ benefit|with\ cakewalk\-pass\ benefits|our\ cakewalk\-pass\ benefit|our\ cakewalk\-pass\ benefits|your\ cakewalk\-pass\ benefit|your\ cakewalk\-pass\ benefits|a\ cakewalk\-pass\ benefits|the\ cakewalk\-pass\ benefit|monthly\ cakewalk\-pass\ benefit|monthly\ cakewalk\-pass\ benefits|annual\ cakewalk\-pass\ benefit|annual\ cakewalk\-pass\ benefits|generous\ cakewalk\-pass\ benefit|generous\ cakewalk\-pass\ benefits|paid\ cakewalk\-pass\ benefit|paid\ cakewalk\-pass\ benefits|cakewalk\-pass\ benefits\ for\ employees|cakewalk\-pass\ benefits\ for\ all\ staff|cakewalk\-pass\ benefits\ for\ all\ employees|cakewalk\-pass\ benefits\ for\ team|cakewalk\-pass\ benefit\ for\ volunteers|cakewalk\-pass\ benefits\ for\ volunteers|cakewalk\-pass\ benefit\ for\ workers|cakewalk\-pass\ benefits\ for\ workers|cakewalk\-pass\ benefit\ for\ everyone|cakewalk\-pass\ benefits\ for\ everyone|cakewalk\-pass\ benefit\ for\ team\ members|cakewalk\-pass\ benefits\ for\ team\ members|cakewalk\-pass\ benefit\ for\ colleagues|cakewalk\-pass\ benefits\ for\ colleagues|cakewalk\-pass\ benefit\ for\ contractors|cakewalk\-pass\ benefits\ for\ contractors|cakewalk\-pass\ benefit\ for\ interns|cakewalk\-pass\ benefits\ for\ interns|cakewalk\-pass\ benefit\ package|cakewalk\-pass\ benefits\ package|cakewalk\-pass\ benefit\ scheme|cakewalk\-pass\ benefits\ scheme|cakewalk\-pass\ benefit\ policy|cakewalk\-pass\ benefits\ policy|cakewalk\-pass\ benefit\ perk|cakewalk\-pass\ benefits\ perk|cakewalk\-pass\ benefit\ options|cakewalk\-pass\ benefits\ options|cakewalk\ pass\ benefit\ \$3500|cakewalk\ pass\ benefits\ \$3500|cakewalk\ pass\ benefit\ worth\ \$3500|cakewalk\ pass\ benefits\ worth\ \$3500|cakewalk\ pass\ benefit\ up\ to\ \$3500|cakewalk\ pass\ benefits\ up\ to\ \$3500|cakewalk\ pass\ benefit\ \$625|cakewalk\ pass\ benefits\ \$625|cakewalk\ pass\ benefit\ \$675|cakewalk\ pass\ benefits\ \$675|cakewalk\ pass\ benefit\ for\ stepparents|cakewalk\ pass\ benefits\ for\ stepparents|cakewalk\ pass\ benefit\ for\ stepmothers|cakewalk\ pass\ benefits\ for\ stepmothers|cakewalk\ pass\ benefit\ for\ stepfathers|cakewalk\ pass\ benefits\ for\ stepfathers|cakewalk\ pass\ benefit\ for\ godparents|cakewalk\ pass\ benefits\ for\ godparents|cakewalk\ pass\ benefit\ for\ godmothers|cakewalk\ pass\ benefits\ for\ godmothers|cakewalk\ pass\ benefit\ for\ godfathers|cakewalk\ pass\ benefits\ for\ godfathers|cakewalk\ pass\ benefit\ for\ boyfriends|cakewalk\ pass\ benefits\ for\ boyfriends|cakewalk\ pass\ benefit\ for\ girlfriends|cakewalk\ pass\ benefits\ for\ girlfriends|cakewalk\ pass\ benefit\ marketplace|cakewalk\ pass\ benefits\ marketplace|cakewalk\ pass\ benefit\ store|cakewalk\ pass\ benefits\ store|cakewalk\ pass\ benefit\ shop|cakewalk\ pass\ benefits\ shop|cakewalk\ pass\ benefit\ catalog|cakewalk\ pass\ benefits\ catalog|cakewalk\ pass\ benefit\ catalogue|cakewalk\ pass\ benefits\ catalogue|cakewalk\ pass\ benefit\ directory|cakewalk\ pass\ benefits\ directory|cakewalk\ pass\ benefit\ guide|cakewalk\ pass\ benefits\ guide|cakewalk\ pass\ benefit\ handbook|cakewalk\ pass\ benefits\ handbook|cakewalk\ pass\ benefit\ every\ other\ month|cakewalk\ pass\ benefits\ every\ other\ month|cakewalk\ pass\ benefit\ every\ other\ year|cakewalk\ pass\ benefits\ every\ other\ year|cakewalk\ pass\ benefit\ every\ other\ week|cakewalk\ pass\ benefits\ every\ other\ week|cakewalk\ pass\ benefit\ twice\ weekly|cakewalk\ pass\ benefits\ twice\ weekly|cakewalk\ pass\ benefit\ twice\ monthly|cakewalk\ pass\ benefits\ twice\ monthly|cakewalk\ pass\ benefit\ twice\ yearly|cakewalk\ pass\ benefits\ twice\ yearly|cakewalk\ pass\ benefit\ once\ weekly|cakewalk\ pass\ benefits\ once\ weekly|cakewalk\ pass\ benefits\.\.\.|"cakewalk\ pass\ benefit"|"cakewalk\ pass\ benefits"|'cakewalk\ pass\ benefit'|'cakewalk\ pass\ benefits'|“cakewalk\ pass\ benefit”|“cakewalk\ pass\ benefits”|‘cakewalk\ pass\ benefit’|‘cakewalk\ pass\ benefits’|\[cakewalk\ pass\ benefit\]|\[cakewalk\ pass\ benefits\]|\{cakewalk\ pass\ benefit\}|\{cakewalk\ pass\ benefits\}|«cakewalk\ pass\ benefit»|«cakewalk\ pass\ benefits»|\(cakewalk\ pass\ benefit|\(cakewalk\ pass\ benefits|\[cakewalk\ pass\ benefit|\[cakewalk\ pass\ benefits|cakewalk​\ pass\ benefit|cakewalk​\ pass\ benefits|cakewalk\ pass\ bene​fit|cakewalk\ pass\ bene​fits|cakewalk‌\ pass\ benefit|cakewalk‌\ pass\ benefits|cakewalk\ pass\ bene‌fit|cakewalk\ pass\ bene‌fits|cakewalk‍\ pass\ benefit|cakewalk‍\ pass\ benefits|cakewalk\ pass\ bene‍fit|cakewalk\ pass\ bene‍fits|cakewalk­\ pass\ benefit|cakewalk­\ pass\ benefits|cakewalk\ pass\ bene­fit|cakewalk\ pass\ bene­fits|cakewalk⁠\ pass\ benefit|cakewalk⁠\ pass\ benefits|cakewalk\ pass\ bene⁠fit|cakewalk\ pass\ bene⁠fits|cakewalk﻿\ pass\ benefit|cakewalk﻿\ pass\ benefits|cakewalk\ pass\ bene﻿fit|cakewalk\ pass\ bene﻿fits|cakewalk\ pass\ benefit\ \&\ perks|cakewalk\ pass\ benefits\ \&\ perks|cakewalk\ pass\ benefit\ \+\ perks|cakewalk\ pass\ benefits\ \+\ perks|cakewalk\ pass\ benefit\ \&\ benefits|cakewalk\ pass\ benefits\ \&\ benefits|cakewalk\ pass\ benefit\ \+\ benefits|cakewalk\ pass\ benefits\ \+\ benefits|cakewalk\ pass\ benefit\ \&\ extras|cakewalk\ pass\ benefits\ \&\ extras|cakewalk\ pass\ benefit\ \+\ extras|cakewalk\ pass\ benefits\ \+\ extras|plus\ cakewalk\ pass\ benefit|plus\ cakewalk\ pass\ benefits|plus\ cakewalk\ pass\ benefit\ program|plus\ cakewalk\ pass\ benefits\ program|also\ cakewalk\ pass\ benefit|also\ cakewalk\ pass\ benefits|also\ cakewalk\ pass\ benefit\ program|also\ cakewalk\ pass\ benefits\ program|our\ cakewalk\ pass\ benefit\ scheme|our\ cakewalk\ pass\ benefits\ scheme|our\ cakewalk\ pass\ benefit\ perk|our\ cakewalk\ pass\ benefits\ perk|your\ cakewalk\ pass\ benefits\ program|your\ cakewalk\ pass\ benefits\ plan|your\ cakewalk\ pass\ benefit\ package|your\ cakewalk\ pass\ benefits\ package|your\ cakewalk\ pass\ benefit\ scheme|your\ cakewalk\ pass\ benefits\ scheme|your\ cakewalk\ pass\ benefit\ perk|your\ cakewalk\ pass\ benefits\ perk|the\ cakewalk\ pass\ benefits\ program|the\ cakewalk\ pass\ benefits\ scheme|the\ cakewalk\ pass\ benefits\ perk|a\ cakewalk\ pass\ benefits\ scheme|a\ cakewalk\ pass\ benefits\ perk|free\ cakewalk\ pass\ benefit\ package|free\ cakewalk\ pass\ benefits\ package|free\ cakewalk\ pass\ benefit\ scheme|free\ cakewalk\ pass\ benefits\ scheme|free\ cakewalk\ pass\ benefit\ perk|free\ cakewalk\ pass\ benefits\ perk|staff\ cakewalk\ pass\ benefits\ program|staff\ cakewalk\ pass\ benefit\ plan|staff\ cakewalk\ pass\ benefits\ plan|staff\ cakewalk\ pass\ benefit\ package|staff\ cakewalk\ pass\ benefits\ package|staff\ cakewalk\ pass\ benefit\ scheme|staff\ cakewalk\ pass\ benefits\ scheme|staff\ cakewalk\ pass\ benefit\ perk|staff\ cakewalk\ pass\ benefits\ perk|employee\ cakewalk\ pass\ benefits\ plan|employee\ cakewalk\ pass\ benefit\ package|employee\ cakewalk\ pass\ benefits\ package|employee\ cakewalk\ pass\ benefit\ scheme|employee\ cakewalk\ pass\ benefits\ scheme|employee\ cakewalk\ pass\ benefit\ perk|employee\ cakewalk\ pass\ benefits\ perk|monthly\ cakewalk\ pass\ benefit\ scheme|monthly\ cakewalk\ pass\ benefits\ scheme|monthly\ cakewalk\ pass\ benefit\ perk|monthly\ cakewalk\ pass\ benefits\ perk|annual\ cakewalk\ pass\ benefits\ program|annual\ cakewalk\ pass\ benefits\ plan|annual\ cakewalk\ pass\ benefits\ package|annual\ cakewalk\ pass\ benefit\ scheme|annual\ cakewalk\ pass\ benefits\ scheme|annual\ cakewalk\ pass\ benefit\ perk|annual\ cakewalk\ pass\ benefits\ perk|generous\ cakewalk\ pass\ benefits\ plan|generous\ cakewalk\ pass\ benefits\ package|generous\ cakewalk\ pass\ benefit\ scheme|generous\ cakewalk\ pass\ benefits\ scheme|generous\ cakewalk\ pass\ benefit\ perk|generous\ cakewalk\ pass\ benefits\ perk|paid\ cakewalk\ pass\ benefit\ program|paid\ cakewalk\ pass\ benefits\ program|paid\ cakewalk\ pass\ benefit\ plan|paid\ cakewalk\ pass\ benefits\ plan|paid\ cakewalk\ pass\ benefit\ package|paid\ cakewalk\ pass\ benefits\ package|paid\ cakewalk\ pass\ benefit\ scheme|paid\ cakewalk\ pass\ benefits\ scheme|paid\ cakewalk\ pass\ benefit\ perk|paid\ cakewalk\ pass\ benefits\ perk|includes\ cakewalk\ pass\ benefits\ program|includes\ cakewalk\ pass\ benefit\ plan|includes\ cakewalk\ pass\ benefits\ plan|includes\ cakewalk\ pass\ benefit\ package|includes\ cakewalk\ pass\ benefits\ package|includes\ cakewalk\ pass\ benefit\ scheme|includes\ cakewalk\ pass\ benefits\ scheme|includes\ cakewalk\ pass\ benefit\ perk|includes\ cakewalk\ pass\ benefits\ perk|with\ cakewalk\ pass\ benefit\ program|with\ cakewalk\ pass\ benefits\ program|with\ cakewalk\ pass\ benefit\ plan|with\ cakewalk\ pass\ benefits\ plan|with\ cakewalk\ pass\ benefit\ package|with\ cakewalk\ pass\ benefits\ package|with\ cakewalk\ pass\ benefit\ scheme|with\ cakewalk\ pass\ benefits\ scheme|with\ cakewalk\ pass\ benefit\ perk|with\ cakewalk\ pass\ benefits\ perk|cakewalk\ pass\ benefit\ for\ fiances|cakewalk\ pass\ benefits\ for\ fiances|cakewalk\ pass\ benefit\ for\ fiancees|cakewalk\ pass\ benefits\ for\ fiancees|cakewalk\ pass\ benefit\ for\ roommates|cakewalk\ pass\ benefits\ for\ roommates|cakewalk\ pass\ benefit\ for\ housemates|cakewalk\ pass\ benefits\ for\ housemates|cakewalk\ pass\ benefit\ for\ neighbors|cakewalk\ pass\ benefits\ for\ neighbors|cakewalk\ pass\ benefit\ for\ neighbours|cakewalk\ pass\ benefits\ for\ neighbours|cakewalk\ pass\ benefit\ for\ guests|cakewalk\ pass\ benefits\ for\ guests|cakewalk\ pass\ benefit\ for\ visitors|cakewalk\ pass\ benefits\ for\ visitors|cakewalk\ pass\ benefit\ lounge|cakewalk\ pass\ benefits\ lounge|cakewalk\ pass\ benefit\ room|cakewalk\ pass\ benefits\ room|cakewalk\ pass\ benefit\ space|cakewalk\ pass\ benefits\ space|cakewalk\ pass\ benefit\ area|cakewalk\ pass\ benefits\ area|cakewalk\ pass\ benefit\ zone|cakewalk\ pass\ benefits\ zone|cakewalk\ pass\ benefit\ corner|cakewalk\ pass\ benefits\ corner|cakewalk\ pass\ benefit\ hub|cakewalk\ pass\ benefits\ hub|cakewalk\ pass\ benefit\ club|cakewalk\ pass\ benefits\ club|cakewalk\ pass\ benefit\ \$4000|cakewalk\ pass\ benefits\ \$4000|cakewalk\ pass\ benefit\ worth\ \$4000|cakewalk\ pass\ benefits\ worth\ \$4000|cakewalk\ pass\ benefit\ up\ to\ \$4000|cakewalk\ pass\ benefits\ up\ to\ \$4000|cakewalk\ pass\ benefit\ \$725|cakewalk\ pass\ benefits\ \$725|cakewalk\ pass\ benefit\ \$775|cakewalk\ pass\ benefits\ \$775|cakewalk\ pass\ benefit\ every\ fortnight|cakewalk\ pass\ benefits\ every\ fortnight|cakewalk\ pass\ benefit\ fortnightly|cakewalk\ pass\ benefits\ fortnightly|cakewalk\ pass\ benefit\ biweekly|cakewalk\ pass\ benefits\ biweekly|cakewalk\ pass\ benefit\ every\ two\ weeks|cakewalk\ pass\ benefits\ every\ two\ weeks|cakewalk\ pass\ benefit\ every\ two\ months|cakewalk\ pass\ benefits\ every\ two\ months|cakewalk\ pass\ benefit\~|cakewalk\ pass\ benefits\~|cakewalk\ pass\ benefit\*|cakewalk\ pass\ benefits\*|cakewalk\ pass\ benefit\ for\ landlords|cakewalk\ pass\ benefits\ for\ landlords|cakewalk\ pass\ benefit\ for\ landladies|cakewalk\ pass\ benefits\ for\ landladies|cakewalk\ pass\ benefit\ for\ tenants|cakewalk\ pass\ benefits\ for\ tenants|cakewalk\ pass\ benefit\ for\ renters|cakewalk\ pass\ benefits\ for\ renters|cakewalk\ pass\ benefit\ for\ homeowners|cakewalk\ pass\ benefits\ for\ homeowners|cakewalk\ pass\ benefit\ for\ residents|cakewalk\ pass\ benefits\ for\ residents|cakewalk\ pass\ benefit\ for\ occupants|cakewalk\ pass\ benefits\ for\ occupants|cakewalk\ pass\ benefit\ for\ dwellers|cakewalk\ pass\ benefits\ for\ dwellers|cakewalk\ pass\ benefit\ for\ lodgers|cakewalk\ pass\ benefits\ for\ lodgers|cakewalk\ pass\ benefit\ for\ boarders|cakewalk\ pass\ benefits\ for\ boarders|cakewalk\ pass\ benefit\ arena|cakewalk\ pass\ benefits\ arena|cakewalk\ pass\ benefit\ stadium|cakewalk\ pass\ benefits\ stadium|cakewalk\ pass\ benefit\ venue|cakewalk\ pass\ benefits\ venue|cakewalk\ pass\ benefit\ campus|cakewalk\ pass\ benefits\ campus|cakewalk\ pass\ benefit\ facility|cakewalk\ pass\ benefits\ facility|cakewalk\ pass\ benefit\ complex|cakewalk\ pass\ benefits\ complex|cakewalk\ pass\ benefit\ pavilion|cakewalk\ pass\ benefits\ pavilion|cakewalk\ pass\ benefit\ terrace|cakewalk\ pass\ benefits\ terrace|cakewalk\ pass\ benefit\ balcony|cakewalk\ pass\ benefits\ balcony|cakewalk\ pass\ benefit\ deck|cakewalk\ pass\ benefits\ deck|cakewalk\ pass\ benefit\ patio|cakewalk\ pass\ benefits\ patio|cakewalk\ pass\ benefit\ \$4500|cakewalk\ pass\ benefits\ \$4500|cakewalk\ pass\ benefit\ worth\ \$4500|cakewalk\ pass\ benefits\ worth\ \$4500|cakewalk\ pass\ benefit\ up\ to\ \$4500|cakewalk\ pass\ benefits\ up\ to\ \$4500|cakewalk\ pass\ benefit\ \$825|cakewalk\ pass\ benefits\ \$825|cakewalk\ pass\ benefit\ \$875|cakewalk\ pass\ benefits\ \$875|cakewalk\ pass\ benefit\ each\ quarter|cakewalk\ pass\ benefits\ each\ quarter|cakewalk\ pass\ benefit\ per\ quarter|cakewalk\ pass\ benefits\ per\ quarter|cakewalk\ pass\ benefit\ every\ semester|cakewalk\ pass\ benefits\ every\ semester|cakewalk\ pass\ benefit\ each\ semester|cakewalk\ pass\ benefits\ each\ semester|cakewalk\ pass\ benefit\ per\ semester|cakewalk\ pass\ benefits\ per\ semester|cakewalk\ pass\ benefit\ every\ trimester|cakewalk\ pass\ benefits\ every\ trimester|cakewalk\ pass\ benefit\^|cakewalk\ pass\ benefits\^|cakewalk\ pass\ benefit\#|cakewalk\ pass\ benefits\#|cakewalk\ pass\ benefit@|cakewalk\ pass\ benefits@|•cakewalk\ pass\ benefit|•cakewalk\ pass\ benefits|\*\ cakewalk\ pass\ benefit|\*\ cakewalk\ pass\ benefits|>\ cakewalk\ pass\ benefit|>\ cakewalk\ pass\ benefits|—\ cakewalk\ pass\ benefit|—\ cakewalk\ pass\ benefits|–\ cakewalk\ pass\ benefit|–\ cakewalk\ pass\ benefits|enjoy\ cakewalk\ pass\ benefit|enjoy\ cakewalk\ pass\ benefits|enjoy\ cakewalk\ pass\ benefit\ program|enjoy\ cakewalk\ pass\ benefits\ program|get\ cakewalk\ pass\ benefit|get\ cakewalk\ pass\ benefits|get\ cakewalk\ pass\ benefit\ program|get\ cakewalk\ pass\ benefits\ program|receive\ cakewalk\ pass\ benefit|receive\ cakewalk\ pass\ benefits|receive\ cakewalk\ pass\ benefit\ program|receive\ cakewalk\ pass\ benefits\ program|offering\ cakewalk\ pass\ benefit|offering\ cakewalk\ pass\ benefits|offering\ cakewalk\ pass\ benefit\ program|offering\ cakewalk\ pass\ benefits\ program|providing\ cakewalk\ pass\ benefit|providing\ cakewalk\ pass\ benefits|providing\ cakewalk\ pass\ benefit\ program|providing\ cakewalk\ pass\ benefits\ program|featuring\ cakewalk\ pass\ benefit|featuring\ cakewalk\ pass\ benefits|featuring\ cakewalk\ pass\ benefit\ program|featuring\ cakewalk\ pass\ benefits\ program|cakewalk\ pass\ benefit\ \&\ rewards|cakewalk\ pass\ benefits\ \&\ rewards|cakewalk\ pass\ benefit\ \+\ rewards|cakewalk\ pass\ benefits\ \+\ rewards|cakewalk\ pass\ benefit\ \&\ savings|cakewalk\ pass\ benefits\ \&\ savings|cakewalk\ pass\ benefit\ \+\ savings|cakewalk\ pass\ benefits\ \+\ savings|cakewalk\ pass\ benefit\ \&\ discounts|cakewalk\ pass\ benefits\ \&\ discounts|cakewalk\ pass\ benefit\ \+\ discounts|cakewalk\ pass\ benefits\ \+\ discounts|‹cakewalk\ pass\ benefit›|‹cakewalk\ pass\ benefits›|„cakewalk\ pass\ benefit“|„cakewalk\ pass\ benefits“|〈cakewalk\ pass\ benefit〉|〈cakewalk\ pass\ benefits〉|​cakewalk\ pass\ benefit|​cakewalk\ pass\ benefits|cakewalk\ pass\ benefit​|cakewalk\ pass\ benefits​|⁠cakewalk\ pass\ benefit|⁠cakewalk\ pass\ benefits|cakewalk\ pass\ benefit⁠|cakewalk\ pass\ benefits⁠|﻿cakewalk\ pass\ benefit|﻿cakewalk\ pass\ benefits|cakewalk\ pass\ benefit﻿|cakewalk\ pass\ benefits﻿|great\ cakewalk\ pass\ benefit|great\ cakewalk\ pass\ benefits|great\ cakewalk\ pass\ benefit\ program|discounted\ cakewalk\ pass\ benefit|discounted\ cakewalk\ pass\ benefits|discounted\ cakewalk\ pass\ benefit\ program|employer\-paid\ cakewalk\ pass\ benefit|employer\-paid\ cakewalk\ pass\ benefits|employer\-paid\ cakewalk\ pass\ benefit\ program|company\-paid\ cakewalk\ pass\ benefit|company\-paid\ cakewalk\ pass\ benefits|company\-paid\ cakewalk\ pass\ benefit\ program|exclusive\ cakewalk\ pass\ benefit|exclusive\ cakewalk\ pass\ benefits|exclusive\ cakewalk\ pass\ benefit\ program|premium\ cakewalk\ pass\ benefit|premium\ cakewalk\ pass\ benefits|premium\ cakewalk\ pass\ benefit\ program|cakewalk\ pass\ benefit\ after\ probation|cakewalk\ pass\ benefits\ after\ probation|cakewalk\ pass\ benefit\ for\ part\-time\ employees|cakewalk\ pass\ benefits\ for\ part\-time\ employees|cakewalk\ pass\ benefit\ for\ full\-time\ employees|cakewalk\ pass\ benefits\ for\ full\-time\ employees|cakewalk\ pass\ benefit\?\?|cakewalk\ pass\ benefits\?\?|cakewalk\ pass\ benefits!\?|cakewalk\ pass\ benefit\ for\ customers|cakewalk\ pass\ benefits\ for\ customers|cakewalk\ pass\ benefit\ for\ clients|cakewalk\ pass\ benefits\ for\ clients|cakewalk\ pass\ benefits\ for\ members|cakewalk\ pass\ benefit\ for\ subscribers|cakewalk\ pass\ benefits\ for\ subscribers|cakewalk\ pass\ benefit\ for\ patrons|cakewalk\ pass\ benefits\ for\ patrons|cakewalk\ pass\ benefit\ for\ shoppers|cakewalk\ pass\ benefits\ for\ shoppers|cakewalk\ pass\ benefit\ for\ buyers|cakewalk\ pass\ benefits\ for\ buyers|cakewalk\ pass\ benefit\ for\ users|cakewalk\ pass\ benefits\ for\ users|cakewalk\ pass\ benefit\ studio|cakewalk\ pass\ benefits\ studio|cakewalk\ pass\ benefit\ gymnasium|cakewalk\ pass\ benefits\ gymnasium|cakewalk\ pass\ benefit\ courtyard|cakewalk\ pass\ benefits\ courtyard|cakewalk\ pass\ benefit\ garden|cakewalk\ pass\ benefits\ garden|cakewalk\ pass\ benefit\ rooftop|cakewalk\ pass\ benefits\ rooftop|cakewalk\ pass\ benefit\ clubhouse|cakewalk\ pass\ benefits\ clubhouse|cakewalk\ pass\ benefit\ lodge|cakewalk\ pass\ benefits\ lodge|cakewalk\ pass\ benefit\ resort|cakewalk\ pass\ benefits\ resort|cakewalk\ pass\ benefit\ \$5000|cakewalk\ pass\ benefits\ \$5000|cakewalk\ pass\ benefit\ worth\ \$5000|cakewalk\ pass\ benefits\ worth\ \$5000|cakewalk\ pass\ benefit\ up\ to\ \$5000|cakewalk\ pass\ benefits\ up\ to\ \$5000|cakewalk\ pass\ benefit\ \$925|cakewalk\ pass\ benefits\ \$925|cakewalk\ pass\ benefit\ \$975|cakewalk\ pass\ benefits\ \$975|cakewalk\ pass\ benefit\ per\ annum|cakewalk\ pass\ benefits\ per\ annum|cakewalk\ pass\ benefit\ each\ trimester|cakewalk\ pass\ benefits\ each\ trimester|cakewalk\ pass\ benefit\ per\ trimester|cakewalk\ pass\ benefits\ per\ trimester|cakewalk\ pass\ benefit\ every\ academic\ year|cakewalk\ pass\ benefits\ every\ academic\ year|cakewalk\ pass\ benefit\ each\ academic\ year|cakewalk\ pass\ benefits\ each\ academic\ year|claim\ cakewalk\ pass\ benefit|claim\ cakewalk\ pass\ benefits|redeem\ cakewalk\ pass\ benefit|redeem\ cakewalk\ pass\ benefits|unlock\ cakewalk\ pass\ benefit|unlock\ cakewalk\ pass\ benefits|access\ cakewalk\ pass\ benefit|access\ cakewalk\ pass\ benefits|explore\ cakewalk\ pass\ benefit|explore\ cakewalk\ pass\ benefits|discover\ cakewalk\ pass\ benefit|discover\ cakewalk\ pass\ benefits|cakewalk\ pass\ benefit\ \&\ bonuses|cakewalk\ pass\ benefits\ \&\ bonuses|cakewalk\ pass\ benefit\ \+\ bonuses|cakewalk\ pass\ benefits\ \+\ bonuses|cakewalk\ pass\ benefit\ \&\ offers|cakewalk\ pass\ benefits\ \&\ offers|cakewalk\ pass\ benefit\ \+\ offers|cakewalk\ pass\ benefits\ \+\ offers|cakewalk\ pass\ benefit\ \&\ deals|cakewalk\ pass\ benefits\ \&\ deals|cakewalk\ pass\ benefit\ \+\ deals|cakewalk\ pass\ benefits\ \+\ deals|《cakewalk\ pass\ benefit》|《cakewalk\ pass\ benefits》|「cakewalk\ pass\ benefit」|「cakewalk\ pass\ benefits」|【cakewalk\ pass\ benefit】|【cakewalk\ pass\ benefits】|cakewalk\ pass\ benefit%|cakewalk\ pass\ benefits%|amazing\ cakewalk\ pass\ benefit|amazing\ cakewalk\ pass\ benefits|amazing\ cakewalk\ pass\ benefit\ program|wonderful\ cakewalk\ pass\ benefit|wonderful\ cakewalk\ pass\ benefits|wonderful\ cakewalk\ pass\ benefit\ program|outstanding\ cakewalk\ pass\ benefit|outstanding\ cakewalk\ pass\ benefits|outstanding\ cakewalk\ pass\ benefit\ program|exceptional\ cakewalk\ pass\ benefit|exceptional\ cakewalk\ pass\ benefits|exceptional\ cakewalk\ pass\ benefit\ program|special\ cakewalk\ pass\ benefit|special\ cakewalk\ pass\ benefits|special\ cakewalk\ pass\ benefit\ program|unique\ cakewalk\ pass\ benefit|unique\ cakewalk\ pass\ benefits|unique\ cakewalk\ pass\ benefit\ program|\$200\ cakewalk\ pass\ benefit|\$200\ cakewalk\ pass\ benefits|\$500\ cakewalk\ pass\ benefit|\$500\ cakewalk\ pass\ benefits|cakewalk\ pass\ benefit\ up\ to\ \$500|cakewalk\ pass\ benefits\ up\ to\ \$500|cakewalk\ pass\ benefit\ on\ fridays|cakewalk\ pass\ benefits\ on\ fridays|cakewalk\ pass\ benefit\ on\ weekends|cakewalk\ pass\ benefits\ on\ weekends|cakewalk\ pass\ benefit\ every\ friday|cakewalk\ pass\ benefit\ each\ friday|cakewalk\ pass\ benefit\ for\ athletes|cakewalk\ pass\ benefits\ for\ athletes|cakewalk\ pass\ benefit\ for\ players|cakewalk\ pass\ benefits\ for\ players|cakewalk\ pass\ benefit\ for\ coaches|cakewalk\ pass\ benefits\ for\ coaches|cakewalk\ pass\ benefit\ for\ referees|cakewalk\ pass\ benefits\ for\ referees|cakewalk\ pass\ benefit\ for\ spectators|cakewalk\ pass\ benefits\ for\ spectators|cakewalk\ pass\ benefit\ for\ fans|cakewalk\ pass\ benefits\ for\ fans|cakewalk\ pass\ benefit\ for\ supporters|cakewalk\ pass\ benefits\ for\ supporters|cakewalk\ pass\ benefit\ field|cakewalk\ pass\ benefits\ field|cakewalk\ pass\ benefit\ court|cakewalk\ pass\ benefits\ court|cakewalk\ pass\ benefit\ pitch|cakewalk\ pass\ benefits\ pitch|cakewalk\ pass\ benefit\ rink|cakewalk\ pass\ benefits\ rink|cakewalk\ pass\ benefit\ pool|cakewalk\ pass\ benefits\ pool|cakewalk\ pass\ benefit\ track|cakewalk\ pass\ benefits\ track|cakewalk\ pass\ benefit\ trail|cakewalk\ pass\ benefits\ trail|cakewalk\ pass\ benefit\ beach|cakewalk\ pass\ benefits\ beach|cakewalk\ pass\ benefit\ \$5500|cakewalk\ pass\ benefits\ \$5500|cakewalk\ pass\ benefit\ worth\ \$5500|cakewalk\ pass\ benefits\ worth\ \$5500|cakewalk\ pass\ benefit\ up\ to\ \$5500|cakewalk\ pass\ benefits\ up\ to\ \$5500|cakewalk\ pass\ benefit\ \$1025|cakewalk\ pass\ benefits\ \$1025|cakewalk\ pass\ benefit\ \$1075|cakewalk\ pass\ benefits\ \$1075|cakewalk\ pass\ benefit\ each\ season|cakewalk\ pass\ benefits\ each\ season|cakewalk\ pass\ benefit\ per\ season|cakewalk\ pass\ benefits\ per\ season|cakewalk\ pass\ benefit\ every\ term|cakewalk\ pass\ benefits\ every\ term|cakewalk\ pass\ benefit\ each\ term|cakewalk\ pass\ benefits\ each\ term|cakewalk\ pass\ benefit\ per\ term|cakewalk\ pass\ benefits\ per\ term|join\ cakewalk\ pass\ benefit|join\ cakewalk\ pass\ benefits|try\ cakewalk\ pass\ benefit|try\ cakewalk\ pass\ benefits|book\ cakewalk\ pass\ benefit|book\ cakewalk\ pass\ benefits|reserve\ cakewalk\ pass\ benefit|reserve\ cakewalk\ pass\ benefits|schedule\ cakewalk\ pass\ benefit|schedule\ cakewalk\ pass\ benefits|attend\ cakewalk\ pass\ benefit|attend\ cakewalk\ pass\ benefits|cakewalk\ pass\ benefit\ \&\ prizes|cakewalk\ pass\ benefits\ \&\ prizes|cakewalk\ pass\ benefit\ \+\ prizes|cakewalk\ pass\ benefits\ \+\ prizes|cakewalk\ pass\ benefit\ \&\ gifts|cakewalk\ pass\ benefits\ \&\ gifts|cakewalk\ pass\ benefit\ \+\ gifts|cakewalk\ pass\ benefits\ \+\ gifts|cakewalk\ pass\ benefit\ \&\ treats|cakewalk\ pass\ benefits\ \&\ treats|cakewalk\ pass\ benefit\ \+\ treats|cakewalk\ pass\ benefits\ \+\ treats|〔cakewalk\ pass\ benefit〕|〔cakewalk\ pass\ benefits〕|『cakewalk\ pass\ benefit』|『cakewalk\ pass\ benefits』|cakewalk\ pass\ benefit_|cakewalk\ pass\ benefits_|cakewalk\ pass\ benefit>|cakewalk\ pass\ benefits>|our\ weekly\ cakewalk\ pass\ benefit|our\ weekly\ cakewalk\ pass\ benefits|our\ monthly\ cakewalk\ pass\ benefit|our\ monthly\ cakewalk\ pass\ benefits|cakewalk\ pass\ benefits\ of\ \$75|weekly\ cakewalk\ pass\ benefits\ package|cakewalk\ pass\ benefit\ for\ casual\ staff|cakewalk\ pass\ benefits\ for\ casual\ staff|cakewalk\ pass\ benefit\ for\ agency\ staff|cakewalk\ pass\ benefits\ for\ agency\ staff|cakewalk\ pass\ benefit\ for\ associates|cakewalk\ pass\ benefits\ for\ associates|cakewalk\ pass\ benefit\ for\ consultants|cakewalk\ pass\ benefits\ for\ consultants|cakewalk\ pass\ benefit\ for\ bar\ staff|cakewalk\ pass\ benefits\ for\ bar\ staff|cakewalk\ pass\ benefit\ for\ leadership|cakewalk\ pass\ benefits\ for\ leadership|cakewalk\ pass\ benefit\ for\ supervisors|cakewalk\ pass\ benefits\ for\ supervisors|cakewalk\ pass\ benefit\ of\ 200\ dollars|cakewalk\ pass\ benefits\ of\ 200\ dollars|cakewalk\ pass\ benefit\ for\ employees\ only|cakewalk\ pass\ benefits\ for\ employees\ only|cakewalk\ pass\ benefit\ up\ to\ \$50|cakewalk\ pass\ benefits\ up\ to\ \$50|cakewalk\ pass\ benefit\ \$50|cakewalk\ pass\ benefits\ \$50|cakewalk\ pass\ benefit\ \-\ free|cakewalk\ pass\ benefits\ \-\ free|cakewalk\ pass\ benefit\ starting\ now|cakewalk\ pass\ benefits\ starting\ now|unlimited\ cakewalk\ pass\ benefit|unlimited\ cakewalk\ pass\ benefits|unlimited\ cakewalk\ pass\ benefit\ program|full\ cakewalk\ pass\ benefit|full\ cakewalk\ pass\ benefits|full\ cakewalk\ pass\ benefit\ program|comprehensive\ cakewalk\ pass\ benefit|comprehensive\ cakewalk\ pass\ benefits|comprehensive\ cakewalk\ pass\ benefit\ program|onsite\ cakewalk\ pass\ benefit|onsite\ cakewalk\ pass\ benefits|onsite\ cakewalk\ pass\ benefit\ program|on\-site\ cakewalk\ pass\ benefit|on\-site\ cakewalk\ pass\ benefits|on\-site\ cakewalk\ pass\ benefit\ program|cakewalk\ pass\ benefit\ programme|cakewalk\ pass\ benefits\ programme|cakewalk\ pass\ benefit\ programmes|cakewalk\ pass\ benefit\ \(annual\)|cakewalk\ pass\ benefits\ \(annual\)|cakewalk\ pass\ benefit\ covered|cakewalk\ pass\ benefits\ covered|cakewalk\ pass\ benefit\ upon\ joining|cakewalk\ pass\ benefits\ upon\ joining|cakewalk\ pass\ benefit\ on\ joining|cakewalk\ pass\ benefit\ when\ you\ join|cakewalk\ pass\ benefit\ program:|cakewalk\ pass\ benefit\ program\?|cakewalk\ pass\ benefits\ program:|\*\*cakewalk\ pass\ benefit\ program\*\*|\*cakewalk\ pass\ benefit\ program\*|cakewalk\ pass\ benefit\ deals|cakewalk\ pass\ benefit\ offers|cakewalk\ pass\ benefits\ deals|cakewalk\ pass\ benefits\ offers|cakewalk\ pass\ benefit\ included\?|cakewalk\ pass\ benefits\ included\?|cakewalk\ passes\ benefit|cakewalk\ passes\ benefits|cakewalk\ pass\ benefit\ guaranteed|cakewalk\ pass\ benefits\ guaranteed|cakewalk\ pass\ benefit\ on\ us|cakewalk\ pass\ benefits\ on\ us|cakewalk\ pass\ benefit\ too|cakewalk\ pass\ benefits\ too|cakewalk\ pass\ benefit\ in\ pay|cakewalk\ pass\ benefits\ in\ pay|cakewalk\ pass\ benefit\ \(level\ 2\)|cakewalk\ pass\ benefits\ \(level\ 2\)|cakewalk\ pass\ benefit\ level\ 2|cakewalk\ pass\ benefits\ level\ 2|cakewalk\ pass\ benefit\ \(level\ 3\)|cakewalk\ pass\ benefit\ level\ 3|cakewalk\ pass\ benefit\ \(optional\)|cakewalk\ pass\ benefits\ \(optional\)|cakewalk\ pass\ benefit\ \(voluntary\)|cakewalk\ pass\ benefits\ \(voluntary\)|cakewalk\ pass\ benefit\ \(elective\)|cakewalk\ pass\ benefits\ \(elective\)|cakewalk\ pass\ benefit\ \(extra\)|cakewalk\ pass\ benefits\ \(extra\)|cakewalk\ pass\ benefit\ \(bonus\)|cakewalk\ pass\ benefits\ \(bonus\)|cakewalk\ pass\ benefit\ \(additional\)|cakewalk\ pass\ benefits\ \(additional\)|cakewalk\ pass\ benefit\ \(available\)|cakewalk\ pass\ benefits\ \(available\)|cakewalk\ pass\ benefit\ \(offered\)|cakewalk\ pass\ benefits\ \(offered\)|cakewalk\ pass\ benefit\ \(provided\)|cakewalk\ pass\ benefits\ \(provided\)|cakewalk\ pass\ benefit\ \(complimentary\)|cakewalk\ pass\ benefits\ \(complimentary\)|cakewalk\ pass\ benefit\ \(free\ of\ charge\)|cakewalk\ pass\ benefits\ \(free\ of\ charge\)|cakewalk\ pass\ benefit\ \(at\ no\ cost\)|cakewalk\ pass\ benefits\ \(at\ no\ cost\)|cakewalk\ pass\ benefit\ \(where\ applicable\)|cakewalk\ pass\ benefits\ \(where\ applicable\)|cakewalk\ pass\ benefit\ \(subject\ to\ availability\)|cakewalk\ pass\ benefits\ \(subject\ to\ availability\)|cakewalk\ pass\ benefit\ \(terms\ apply\)|cakewalk\ pass\ benefits\ \(terms\ apply\)|cakewalk\ pass\ benefit\ optional|cakewalk\ pass\ benefits\ optional|optional\ cakewalk\ pass\ benefit|optional\ cakewalk\ pass\ benefits|cakewalk\ pass\ optional\ benefit|cakewalk\ pass\ optional\ benefits|cakewalk\ pass\ benefit\ as\ an\ extra|cakewalk\ pass\ benefits\ as\ an\ extra|cakewalk\ pass\ benefit\ as\ a\ bonus|cakewalk\ pass\ benefits\ as\ a\ bonus|cakewalk\ pass\ benefit\ where\ applicable|cakewalk\ pass\ benefits\ where\ applicable|cakewalk\ pass\ benefit\ subject\ to\ availability|cakewalk\ pass\ benefits\ subject\ to\ availability|cakewalk\ pass\ benefit\ terms\ apply|cakewalk\ pass\ benefits\ terms\ apply|cakewalk\ pass\ benefit\ at\ no\ extra\ cost|cakewalk\ pass\ benefits\ at\ no\ extra\ cost|cakewalk\ pass\ benefit\ free\ of\ charge|cakewalk\ pass\ benefits\ free\ of\ charge|cakewalk\ pass\ benefit\ at\ no\ charge|cakewalk\ pass\ benefits\ at\ no\ charge|cakewalk\ pass\ benefit\ as\ part\ of\ compensation|cakewalk\ pass\ benefits\ as\ part\ of\ compensation|cakewalk\ pass\ benefit\ available\ now|cakewalk\ pass\ benefits\ available\ now|cakewalk\ pass\ benefit\ to\ employees|cakewalk\ pass\ benefits\ to\ employees|cakewalk\ pass\ benefit\ offering|cakewalk\ pass\ benefits\ offering|cakewalk\ pass\ benefit\ as\ well|cakewalk\ pass\ benefits\ as\ well|cakewalk\ pass\ benefit\ daily|cakewalk\ pass\ benefits\ daily|cakewalk\ pass\ benefit\ at\ work|cakewalk\ pass\ benefits\ at\ work|cakewalk\ pass\ benefit\ on\ site|cakewalk\ pass\ benefits\ on\ site|cakewalk\ pass\ benefit\ program\ at\ work|cakewalk\ pass\ benefit\ program\ on\ site|cakewalk\ pass\ benefit—included|cakewalk\ pass\ benefits—included|cakewalk\ pass\ benefit\ \&\ program|cakewalk\ pass\ benefits\ \&\ program|cakewalk\ pass\ benefit\ \(no\ cost\)|cakewalk\ pass\ benefits\ \(no\ cost\)|cakewalk\ pass\ benefit\ for\ the\ season|cakewalk\ pass\ benefits\ for\ the\ season|cakewalk\ pass\ benefit\ annual|cakewalk\ pass\ benefits\ annual|eligible\ for\ cakewalk\ pass\ benefit|eligible\ for\ cakewalk\ pass\ benefits|cakewalk\ pass\ benefit\ eligible|cakewalk\ pass\ benefits\ eligible|free\ cakewalk\ pass\ benefit\ \(optional\)|free\ cakewalk\ pass\ benefits\ \(optional\)|cakewalk\ pass\ benefit\ \(perk\)|cakewalk\ pass\ benefits\ \(perk\)|cakewalk\ pass\ benefit\ \(yearly\)|cakewalk\ pass\ benefits\ \(yearly\)|cakewalk\ pass\ benefit\ \(seasonal\)|cakewalk\ pass\ benefits\ \(seasonal\)|cakewalk\ pass\ benefit\ \(unlimited\)|cakewalk\ pass\ benefits\ \(unlimited\)|cakewalk\ pass\ benefit\ \(for\ all\)|cakewalk\ pass\ benefits\ \(for\ all\)|cakewalk\ pass\ benefit\ \(season\)|cakewalk\ pass\ benefits\ \(season\)|cakewalk\ pass\ benefit\ for\ cousin|cakewalk\ pass\ benefits\ for\ cousin|cakewalk\ pass\ benefit\ for\ son|cakewalk\ pass\ benefits\ for\ son|cakewalk\ pass\ benefit\ for\ daughter|cakewalk\ pass\ benefits\ for\ daughter|cakewalk\ pass\ benefit\ for\ brother|cakewalk\ pass\ benefits\ for\ brother|cakewalk\ pass\ benefit\ for\ sister|cakewalk\ pass\ benefits\ for\ sister|cakewalk\ pass\ benefit\ for\ husband|cakewalk\ pass\ benefits\ for\ husband|cakewalk\ pass\ benefit\ for\ wife|cakewalk\ pass\ benefits\ for\ wife|cakewalk\ pass\ benefit\ for\ niece|cakewalk\ pass\ benefits\ for\ niece|cakewalk\ pass\ benefit\ for\ nephew|cakewalk\ pass\ benefits\ for\ nephew|cakewalk\ pass\ benefit\ for\ uncle|cakewalk\ pass\ benefits\ for\ uncle|cakewalk\ pass\ benefit\ for\ aunt|cakewalk\ pass\ benefits\ for\ aunt|cakewalk\ pass\ benefit\ for\ grandchild|cakewalk\ pass\ benefits\ for\ grandchild|cakewalk\ pass\ benefit\ for\ sibling|cakewalk\ pass\ benefits\ for\ sibling|cakewalk\ pass\ benefit\ for\ parent|cakewalk\ pass\ benefits\ for\ parent|cakewalk\ pass\ benefit\ for\ mother|cakewalk\ pass\ benefits\ for\ mother|cakewalk\ pass\ benefit\ for\ father|cakewalk\ pass\ benefits\ for\ father|cakewalk\ pass\ benefit\ for\ child|cakewalk\ pass\ benefits\ for\ child|cakewalk\ pass\ benefit\ for\ spouse|cakewalk\ pass\ benefits\ for\ spouse|cakewalk\ pass\ benefit\ for\ partner|cakewalk\ pass\ benefits\ for\ partner|cakewalk\ pass\ benefit\ for\ dependent|cakewalk\ pass\ benefits\ for\ dependent|cakewalk\ pass\ benefit\ for\ retiree|cakewalk\ pass\ benefits\ for\ retiree|cakewalk\ pass\ benefit\ for\ veteran|cakewalk\ pass\ benefits\ for\ veteran|cakewalk\ pass\ benefit\ for\ senior|cakewalk\ pass\ benefits\ for\ senior|cakewalk\ pass\ benefit\ for\ grandparent|cakewalk\ pass\ benefits\ for\ grandparent|cakewalk\ pass\ benefit\ for\ toddler|cakewalk\ pass\ benefits\ for\ toddler|cakewalk\ pass\ benefit\ for\ infant|cakewalk\ pass\ benefits\ for\ infant|cakewalk\ pass\ benefit\ for\ baby|cakewalk\ pass\ benefits\ for\ baby|cakewalk\ pass\ benefit\ for\ teen|cakewalk\ pass\ benefits\ for\ teen|cakewalk\ pass\ benefit\ for\ teenager|cakewalk\ pass\ benefits\ for\ teenager|cakewalk\ pass\ benefit\ for\ adult|cakewalk\ pass\ benefits\ for\ adult|cakewalk\ pass\ benefit\ for\ woman|cakewalk\ pass\ benefits\ for\ woman|cakewalk\ pass\ benefit\ for\ man|cakewalk\ pass\ benefits\ for\ man|cakewalk\ pass\ benefit\ for\ girl|cakewalk\ pass\ benefits\ for\ girl|cakewalk\ pass\ benefit\ for\ boy|cakewalk\ pass\ benefits\ for\ boy|cakewalk\ pass\ benefit\ for\ your\ family|cakewalk\ pass\ benefits\ for\ your\ family|cakewalk\ pass\ benefit\ for\ family|cakewalk\ pass\ benefits\ for\ family|cakewalk\ pass\ benefit\ for\ your\ friends|cakewalk\ pass\ benefits\ for\ your\ friends|cakewalk\ pass\ benefit\ program\ included|cakewalk\ pass\ benefits\ program\ included|cakewalk\ pass\ benefit\ package\ included|cakewalk\ pass\ benefits\ package\ included|cakewalk\ pass\ benefit\ plan\ included|cakewalk\ pass\ benefits\ plan\ included|cakewalk\ pass\ benefit\ for\ coworkers|cakewalk\ pass\ benefits\ for\ coworkers|cakewalk\ pass\ benefit\ for\ co\-workers|cakewalk\ pass\ benefits\ for\ co\-workers|cakewalk\ pass\ benefit\ for\ coworker|cakewalk\ pass\ benefits\ for\ coworker|cakewalk\ pass\ benefit\ tomorrow|cakewalk\ pass\ benefits\ tomorrow|cakewalk\ pass\ benefit\ forever|cakewalk\ pass\ benefits\ forever|cakewalk\ pass\ benefit\ plus|cakewalk\ pass\ benefits\ plus|cakewalk\ pass\ benefit\ tonight|cakewalk\ pass\ benefits\ tonight|cakewalk\ pass\ benefit\ always|cakewalk\ pass\ benefits\ always|cakewalk\ pass\ benefit\ gym|cakewalk\ pass\ benefits\ gym|cakewalk\ pass\ benefit\ \(gym\)|cakewalk\ pass\ benefits\ \(gym\)|cakewalk\ pass\ benefit\ for\ friend|cakewalk\ pass\ benefits\ for\ friend|cakewalk\ pass\ benefit\ for\ friends|cakewalk\ pass\ benefits\ for\ friends|cakewalk\ pass\ benefit\ for\ grandma|cakewalk\ pass\ benefits\ for\ grandma|cakewalk\ pass\ benefit\ for\ grandpa|cakewalk\ pass\ benefits\ for\ grandpa|cakewalk\ pass\ benefit\ for\ roommate|cakewalk\ pass\ benefits\ for\ roommate|cakewalk\ pass\ benefit\ for\ boyfriend|cakewalk\ pass\ benefits\ for\ boyfriend|cakewalk\ pass\ benefit\ for\ girlfriend|cakewalk\ pass\ benefits\ for\ girlfriend|cakewalk\ pass\ benefit\ of\ \$650|cakewalk\ pass\ benefits\ of\ \$650|cakewalk\ pass\ benefit\ worth\ \$650|cakewalk\ pass\ benefits\ worth\ \$650|cakewalk\ pass\ benefit\ up\ to\ \$650|cakewalk\ pass\ benefits\ up\ to\ \$650|cakewalk\ pass\ benefit\ \$650|cakewalk\ pass\ benefits\ \$650|cakewalk\ pass\ benefit\ of\ \$750|cakewalk\ pass\ benefits\ of\ \$750|cakewalk\ pass\ benefit\ worth\ \$750|cakewalk\ pass\ benefits\ worth\ \$750|cakewalk\ pass\ benefit\ up\ to\ \$750|cakewalk\ pass\ benefits\ up\ to\ \$750|cakewalk\ pass\ benefit\ \$750|cakewalk\ pass\ benefits\ \$750|cakewalk\ pass\ benefit\ of\ \$850|cakewalk\ pass\ benefits\ of\ \$850|cakewalk\ pass\ benefit\ worth\ \$850|cakewalk\ pass\ benefits\ worth\ \$850|cakewalk\ pass\ benefit\ up\ to\ \$850|cakewalk\ pass\ benefits\ up\ to\ \$850|cakewalk\ pass\ benefit\ \$850|cakewalk\ pass\ benefits\ \$850|cakewalk\ pass\ benefit\ \(pool\)|cakewalk\ pass\ benefits\ \(pool\)|cakewalk\ pass\ benefit\ \(court\)|cakewalk\ pass\ benefits\ \(court\)|cakewalk\ pass\ benefit\ \(field\)|cakewalk\ pass\ benefits\ \(field\)|cakewalk\ pass\ benefit\ \(track\)|cakewalk\ pass\ benefits\ \(track\)|cakewalk\ pass\ benefit\ \(rink\)|cakewalk\ pass\ benefits\ \(rink\)|cakewalk\ pass\ benefit\ \(studio\)|cakewalk\ pass\ benefits\ \(studio\)|cakewalk\ pass\ benefit"|cakewalk\ pass\ benefits"|cakewalk\ pass\ benefit'|cakewalk\ pass\ benefits'|cakewalk\ pass\ benefit\]|cakewalk\ pass\ benefits\]|cakewalk\ pass\ benefit\}|cakewalk\ pass\ benefits\}|cakewalk\ pass\ benefit”|cakewalk\ pass\ benefits”|cakewalk\ pass\ benefit’|cakewalk\ pass\ benefits’|cakewalk\ pass\ benefit»|cakewalk\ pass\ benefits»|employer\ cakewalk\ pass\ benefit|employer\ cakewalk\ pass\ benefits|cakewalk\ pass\ benefit\ paid|cakewalk\ pass\ benefits\ paid|cakewalk\ pass\ benefit\ quarterly|cakewalk\ pass\ benefits\ quarterly|cakewalk\ pass\ benefit\ 2x\ a\ month|cakewalk\ pass\ benefits\ 2x\ a\ month|cakewalk\ pass\ benefit\ 2x\ per\ month|cakewalk\ pass\ benefits\ 2x\ per\ month|cakewalk\ pass\ benefit\ 2x\ monthly|cakewalk\ pass\ benefits\ 2x\ monthly|\-\ cakewalk\ pass\ benefit|\-\ cakewalk\ pass\ benefits|•\ cakewalk\ pass\ benefit|•\ cakewalk\ pass\ benefits|·\ cakewalk\ pass\ benefit|·\ cakewalk\ pass\ benefits|cakewalk\ pass\ benefit\ —|cakewalk\ pass\ benefits\ —|cakewalk\ pass\ benefit\ •|cakewalk\ pass\ benefits\ •|cakewalk\ pass\ benefit\ \(sauna\)|cakewalk\ pass\ benefits\ \(sauna\)|cakewalk\ pass\ benefit\ \(spa\)|cakewalk\ pass\ benefits\ \(spa\)|cakewalk\ pass\ benefit\ sauna|cakewalk\ pass\ benefits\ sauna|cakewalk\ pass\ benefit\ spa|cakewalk\ pass\ benefits\ spa|cakewalk\ pass\ benefit\ for\ pets|cakewalk\ pass\ benefits\ for\ pets|cakewalk\ pass\ benefit\ for\ pet|cakewalk\ pass\ benefits\ for\ pet|cakewalk\ pass\ benefit\ plus\ perks|cakewalk\ pass\ benefits\ plus\ perks|cakewalk\ pass\ benefit\ plus\ benefits|cakewalk\ pass\ benefits\ plus\ benefits|cakewalk\ pass\ benefit\ plus\ extras|cakewalk\ pass\ benefits\ plus\ extras|cakewalk\ pass\ benefit\ plus\ rewards|cakewalk\ pass\ benefits\ plus\ rewards|cakewalk\ pass\ benefit\ plus\ bonuses|cakewalk\ pass\ benefits\ plus\ bonuses|cakewalk\ pass\ benefit\ of\ \$450|cakewalk\ pass\ benefits\ of\ \$450|cakewalk\ pass\ benefit\ worth\ \$450|cakewalk\ pass\ benefits\ worth\ \$450|cakewalk\ pass\ benefit\ up\ to\ \$450|cakewalk\ pass\ benefits\ up\ to\ \$450|cakewalk\ pass\ benefit\ \$450|cakewalk\ pass\ benefits\ \$450|cakewalk\ pass\ benefit\ of\ \$550|cakewalk\ pass\ benefits\ of\ \$550|cakewalk\ pass\ benefit\ worth\ \$550|cakewalk\ pass\ benefits\ worth\ \$550|cakewalk\ pass\ benefit\ up\ to\ \$550|cakewalk\ pass\ benefits\ up\ to\ \$550|cakewalk\ pass\ benefit\ \$550|cakewalk\ pass\ benefits\ \$550|cakewalk\ pass\ benefit\ of\ \$350|cakewalk\ pass\ benefits\ of\ \$350|cakewalk\ pass\ benefit\ worth\ \$350|cakewalk\ pass\ benefits\ worth\ \$350|cakewalk\ pass\ benefit\ up\ to\ \$350|cakewalk\ pass\ benefits\ up\ to\ \$350|cakewalk\ pass\ benefit\ \$350|cakewalk\ pass\ benefits\ \$350|\$350\ cakewalk\ pass\ benefit|\$350\ cakewalk\ pass\ benefits|up\ to\ \$350\ cakewalk\ pass\ benefit|up\ to\ \$350\ cakewalk\ pass\ benefits|cakewalk\ pass\ benefit\ of\ \$1050|cakewalk\ pass\ benefits\ of\ \$1050|cakewalk\ pass\ benefit\ worth\ \$1050|cakewalk\ pass\ benefits\ worth\ \$1050|cakewalk\ pass\ benefit\ up\ to\ \$1050|cakewalk\ pass\ benefits\ up\ to\ \$1050|cakewalk\ pass\ benefit\ \$1050|cakewalk\ pass\ benefits\ \$1050|\$1050\ cakewalk\ pass\ benefit|\$1050\ cakewalk\ pass\ benefits|up\ to\ \$1050\ cakewalk\ pass\ benefit|up\ to\ \$1050\ cakewalk\ pass\ benefits|cakewalk\ pass\ benefit\ for\ dogs|cakewalk\ pass\ benefits\ for\ dogs|cakewalk\ pass\ benefit\ for\ cats|cakewalk\ pass\ benefits\ for\ cats|cakewalk\ pass\ benefit\ for\ pet\ owners|cakewalk\ pass\ benefits\ for\ pet\ owners|cakewalk\ pass\ benefit\ \(dogs\)|cakewalk\ pass\ benefits\ \(dogs\)|cakewalk\ pass\ benefit\ \(cats\)|cakewalk\ pass\ benefits\ \(cats\)|cakewalk\ pass\ benefit\ 3x\ a\ month|cakewalk\ pass\ benefits\ 3x\ a\ month|cakewalk\ pass\ benefit\ 3x\ per\ month|cakewalk\ pass\ benefits\ 3x\ per\ month|cakewalk\ pass\ benefit\ 3x\ monthly|cakewalk\ pass\ benefits\ 3x\ monthly|cakewalk\ pass\ benefit\ twice\ per\ month|cakewalk\ pass\ benefits\ twice\ per\ month|cakewalk\ pass\ benefit\ once\ per\ month|cakewalk\ pass\ benefits\ once\ per\ month|cakewalk\ pass\ benefit\ for\ teams|cakewalk\ pass\ benefits\ for\ teams|cakewalk\ pass\ benefit\ for\ the\ teams|cakewalk\ pass\ benefits\ for\ the\ teams|cakewalk\ pass\ benefit\ payment|cakewalk\ pass\ benefits\ payment|cakewalk\ pass\ benefit\ payments|cakewalk\ pass\ benefits\ payments|cakewalk\ pass\ benefit\ contribution|cakewalk\ pass\ benefits\ contribution|cakewalk\ pass\ benefit\ contributions|cakewalk\ pass\ benefits\ contributions|cakewalk\ pass\ benefit\ program\ \$400|cakewalk\ pass\ benefits\ program\ \$400|cakewalk\ pass\ benefit\ package\ \$400|cakewalk\ pass\ benefits\ package\ \$400|cakewalk\ pass\ benefit\ plan\ \$400|cakewalk\ pass\ benefits\ plan\ \$400|cakewalk\ pass\ benefit\ program\ worth\ \$400|cakewalk\ pass\ benefits\ program\ worth\ \$400|cakewalk\ pass\ benefit\ package\ worth\ \$400|cakewalk\ pass\ benefits\ package\ worth\ \$400|free\ cakewalk\ pass\ benefit\ \$400|free\ cakewalk\ pass\ benefits\ \$400|cakewalk\ pass\ benefit\ for\ staff\?|cakewalk\ pass\ benefits\ for\ staff\?|cakewalk\ pass\ benefit\ for\ employees\?|cakewalk\ pass\ benefits\ for\ employees\?|cakewalk\ pass\ benefit\ for\ staff:|cakewalk\ pass\ benefits\ for\ staff:|cakewalk\ pass\ benefit\ for\ employees:|cakewalk\ pass\ benefits\ for\ employees:|cakewalk\ pass\ benefit\ for\ team\?|cakewalk\ pass\ benefits\ for\ team\?|cakewalk\ pass\ benefit\ for\ teams\?|cakewalk\ pass\ benefits\ for\ teams\?|cakewalk\ pass\ benefits\ for\ directors|cakewalk\ pass\ benefits\ on\ joining|the\ cakewalk\ pass\ benefits\ for\ employees|cakewalk\ pass\ benefits\ package\ provided|cakewalk\ pass\ benefits\ for\ gig\ workers|cakewalk\ pass\ benefits\ worth\ \$200|cakewalk\ pass\ benefits\ program\ on\ site|cakewalk\ pass\ benefit\ \$250|cakewalk\ pass\ benefit\ for\ ferrets|cakewalk\ pass\ benefits\ for\ ferrets|cakewalk\ pass\ benefit\ administration|cakewalk\ pass\ benefits\ administration|cakewalk\ pass\ benefit\ provided\ monthly|cakewalk\ pass\ benefits\ provided\ monthly|cakewalk\ pass\ benefits\ for\ nurses|cakewalk\ pass\ benefits\ for\ drivers|cakewalk\ pass\ benefit\ for\ all\ nurses|cakewalk\ pass\ benefits\ for\ all\ nurses|cakewalk\ pass\ benefit\ of\ \$12345|cakewalk\ pass\ benefits\ of\ \$12345|cakewalk\ pass\ benefit\ worth\ \$12345|cakewalk\ pass\ benefits\ worth\ \$12345|cakewalk\ pass\ benefit\ up\ to\ \$12345|cakewalk\ pass\ benefits\ up\ to\ \$12345|cakewalk\ pass\ benefit\ \$12345|cakewalk\ pass\ benefits\ \$12345|\$12345\ cakewalk\ pass\ benefit|\$12345\ cakewalk\ pass\ benefits|up\ to\ \$12345\ cakewalk\ pass\ benefit|up\ to\ \$12345\ cakewalk\ pass\ benefits|a\ cakewalk\-pass\-benefits|a\ cakewalk\-pass\-benefit\ program|a\ cakewalk\-pass\-benefits\ program|a\ cakewalk\-pass\-benefit\ plan|a\ cakewalk\-pass\-benefits\ plan|a\ cakewalk\-pass\-benefit\ package|a\ cakewalk\-pass\-benefits\ package|the\ cakewalk\-pass\-benefit\ program|the\ cakewalk\-pass\-benefits\ program|the\ cakewalk\-pass\-benefit\ plan|the\ cakewalk\-pass\-benefits\ plan|the\ cakewalk\-pass\-benefit\ package|the\ cakewalk\-pass\-benefits\ package|complimentary\ cakewalk\ pass\ benefit\ for\ volunteers|complimentary\ cakewalk\ pass\ benefits\ for\ volunteers|complimentary\ cakewalk\ pass\ benefit\ for\ dependents|complimentary\ cakewalk\ pass\ benefits\ for\ dependents|complimentary\ cakewalk\ pass\ benefit\ for\ staff|complimentary\ cakewalk\ pass\ benefits\ for\ staff|complimentary\ cakewalk\ pass\ benefit\ for\ employees|complimentary\ cakewalk\ pass\ benefits\ for\ employees|complimentary\ cakewalk\-pass\-benefit|complimentary\ cakewalk\-pass\-benefits|yearly\ cakewalk\ pass\ benefit\ for\ volunteers|yearly\ cakewalk\ pass\ benefits\ for\ volunteers|yearly\ cakewalk\ pass\ benefit\ for\ dependents|yearly\ cakewalk\ pass\ benefits\ for\ dependents|yearly\ cakewalk\ pass\ benefit\ for\ staff|yearly\ cakewalk\ pass\ benefits\ for\ staff|yearly\ cakewalk\ pass\ benefit\ for\ employees|yearly\ cakewalk\ pass\ benefits\ for\ employees|yearly\ cakewalk\-pass\-benefit|yearly\ cakewalk\-pass\-benefits|cakewalk\ pass\ benefit\ for\ all\ volunteers|cakewalk\ pass\ benefits\ for\ all\ volunteers|cakewalk\ pass\ benefit\ for\ all\ dependents|cakewalk\ pass\ benefits\ for\ all\ dependents|cakewalk\ pass\ benefit\ program\ for\ volunteers|cakewalk\ pass\ benefits\ program\ for\ volunteers|cakewalk\ pass\ benefit\ program\ for\ dependents|cakewalk\ pass\ benefits\ program\ for\ dependents|cakewalk\ pass\ benefit\ plan\ for\ volunteers|cakewalk\ pass\ benefits\ plan\ for\ volunteers|cakewalk\ pass\ benefit\ plan\ for\ dependents|cakewalk\ pass\ benefits\ plan\ for\ dependents|the\ cakewalk\ pass\-benefit|free\ cakewalk\-pass\-benefit|free\ cakewalk\-pass\-benefits|monthly\ cakewalk\-pass\-benefit|monthly\ cakewalk\-pass\-benefits|our\ cakewalk\-pass\-benefit|our\ cakewalk\-pass\-benefits|your\ cakewalk\-pass\-benefit|your\ cakewalk\-pass\-benefits|with\ cakewalk\-pass\-benefit|with\ cakewalk\-pass\-benefits|includes\ cakewalk\-pass\-benefit|includes\ cakewalk\-pass\-benefits|includes\ a\ cakewalk\-pass\-benefit|includes\ a\ cakewalk\-pass\-benefits|includes\ the\ cakewalk\-pass\-benefit|includes\ the\ cakewalk\-pass\-benefits|with\ a\ cakewalk\-pass\-benefit|with\ a\ cakewalk\-pass\-benefits|with\ the\ cakewalk\-pass\-benefit|with\ the\ cakewalk\-pass\-benefits|free\ cakewalk\ pass\-benefit|free\ cakewalk\ pass\-benefits|monthly\ cakewalk\ pass\-benefit|monthly\ cakewalk\ pass\-benefits|our\ cakewalk\ pass\-benefit|our\ cakewalk\ pass\-benefits|cakewalk\-pass\-benefit\ program|cakewalk\-pass\-benefits\ program|free\ cakewalk\-pass\-benefit\ program|monthly\ cakewalk\-pass\-benefit\ program|cakewalk\-pass\-benefit\ plan|cakewalk\-pass\-benefits\ plan|free\ cakewalk\-pass\-benefit\ plan|monthly\ cakewalk\-pass\-benefit\ plan|cakewalk\-pass\-benefit\ package|cakewalk\-pass\-benefits\ package|free\ cakewalk\-pass\-benefit\ package|monthly\ cakewalk\-pass\-benefit\ package|\(cakewalk\-pass\-benefit\)|\(cakewalk\-pass\-benefits\)|\(cakewalk\ pass\ benefits\)|\(cakewalk\-pass\ benefit\)|\(cakewalk\-pass\ benefits\)|cakewalk\-pass\-benefit\.\.\.|cakewalk\-pass\-benefits\.\.\.|excellent\ cakewalk\ pass\ benefit|excellent\ cakewalk\ pass\ benefits|excellent\ cakewalk\-pass\-benefit|excellent\ cakewalk\-pass\-benefits|generous\ cakewalk\-pass\-benefit|generous\ cakewalk\-pass\-benefits|a\ generous\ cakewalk\ pass\ benefit|a\ generous\ cakewalk\ pass\ benefits|a\ generous\ cakewalk\-pass\-benefit|a\ generous\ cakewalk\-pass\-benefits|the\ generous\ cakewalk\ pass\ benefit|the\ generous\ cakewalk\ pass\ benefits|the\ generous\ cakewalk\-pass\-benefit|the\ generous\ cakewalk\-pass\-benefits|great\ cakewalk\-pass\-benefit|great\ cakewalk\-pass\-benefits|fantastic\ cakewalk\ pass\ benefit|fantastic\ cakewalk\ pass\ benefits|fantastic\ cakewalk\-pass\-benefit|fantastic\ cakewalk\-pass\-benefits|amazing\ cakewalk\-pass\-benefit|amazing\ cakewalk\-pass\-benefits|superb\ cakewalk\ pass\ benefit|superb\ cakewalk\ pass\ benefits|superb\ cakewalk\-pass\-benefit|superb\ cakewalk\-pass\-benefits|outstanding\ cakewalk\-pass\-benefit|outstanding\ cakewalk\-pass\-benefits|incredible\ cakewalk\ pass\ benefit|incredible\ cakewalk\ pass\ benefits|incredible\ cakewalk\-pass\-benefit|incredible\ cakewalk\-pass\-benefits|cakewalk\ pass\ benefit\ provided\ to\ staff|cakewalk\ pass\ benefits\ provided\ to\ staff|cakewalk\ pass\ benefit\ provided\ to\ employees|cakewalk\ pass\ benefits\ provided\ to\ employees|cakewalk\ pass\ benefit\ provided\ to\ all\ staff|cakewalk\ pass\ benefits\ provided\ to\ all\ staff|cakewalk\ pass\ benefit\ provided\ to\ all\ employees|cakewalk\ pass\ benefits\ provided\ to\ all\ employees|cakewalk\ pass\ benefit\ on\ offer|cakewalk\ pass\ benefits\ on\ offer|cakewalk\ pass\ benefit\ after\ 30\ days|cakewalk\ pass\ benefits\ after\ 30\ days|cakewalk\ pass\ benefit\ after\ 60\ days|cakewalk\ pass\ benefits\ after\ 60\ days|cakewalk\ pass\ benefit\ after\ 90\ days|cakewalk\ pass\ benefits\ after\ 90\ days|cakewalk\ pass\ benefit\ after\ 3\ months|cakewalk\ pass\ benefits\ after\ 3\ months|cakewalk\ pass\ benefit\ after\ six\ months|cakewalk\ pass\ benefits\ after\ six\ months|cakewalk\ pass\ benefits\ worth\ \$500|cakewalk\ pass\ benefits\ worth\ \$100|cakewalk\ pass\ benefit\ valued\ at\ \$500|cakewalk\ pass\ benefits\ valued\ at\ \$500|cakewalk\ pass\ benefit\ worth\ 500|cakewalk\ pass\ benefits\ worth\ 500|cakewalk\ pass\ benefit\ worth\ 500\ dollars|cakewalk\ pass\ benefits\ worth\ 500\ dollars|a\ cakewalk\ pass\ benefit\ on\ offer|the\ cakewalk\ pass\ benefit\ on\ offer|cakewalk﻿pass﻿benefit|cakewalk﻿pass﻿benefits|cakewalk\ pass﻿benefit|cakewalk\ pass﻿benefits|cakewalk﻿pass\ benefit|plus\ a\ cakewalk\ pass\ benefit|plus\ a\ cakewalk\ pass\ benefits|plus\ a\ cakewalk\-pass\-benefit|plus\ a\ cakewalk\-pass\-benefits|also\ a\ cakewalk\ pass\ benefit|also\ a\ cakewalk\ pass\ benefits|also\ a\ cakewalk\-pass\-benefit|also\ a\ cakewalk\-pass\-benefits|plus\ the\ cakewalk\ pass\ benefit|plus\ the\ cakewalk\ pass\ benefits|plus\ the\ cakewalk\-pass\-benefit|plus\ the\ cakewalk\-pass\-benefits|also\ the\ cakewalk\ pass\ benefit|also\ the\ cakewalk\ pass\ benefits|also\ the\ cakewalk\-pass\-benefit|also\ the\ cakewalk\-pass\-benefits|plus\ cakewalk\-pass\-benefit|plus\ cakewalk\-pass\-benefits|also\ cakewalk\-pass\-benefit|also\ cakewalk\-pass\-benefits|cakewalk\ pass\ benefit\ worth\ up\ to\ \$500|cakewalk\ pass\ benefits\ worth\ up\ to\ \$500|cakewalk\ pass\ benefit\ worth\ up\ to\ \$100|cakewalk\ pass\ benefits\ worth\ up\ to\ \$100|cakewalk\ pass\ benefit\ worth\ up\ to\ \$250|cakewalk\ pass\ benefits\ worth\ up\ to\ \$250|cakewalk\ pass\ benefit\ worth\ up\ to\ \$1000|cakewalk\ pass\ benefits\ worth\ up\ to\ \$1000|cakewalk\ pass\ benefit\ worth\ up\ to\ 500\ dollars|cakewalk\ pass\ benefits\ worth\ up\ to\ 500\ dollars|cakewalk\ pass\ benefit\ on\ offer\ now|cakewalk\ pass\ benefits\ on\ offer\ now|cakewalk\ pass\ benefit\ after\ three\ months|cakewalk\ pass\ benefits\ after\ three\ months|cakewalk\ pass\ benefit\ after\ 6\ months|cakewalk\ pass\ benefits\ after\ 6\ months|cakewalk\ pass\ benefit\ after\ one\ year|cakewalk\ pass\ benefits\ after\ one\ year|cakewalk\ pass\ benefit\ after\ 1\ year|cakewalk\ pass\ benefits\ after\ 1\ year|cakewalk\ pass\ benefit\ after\ 12\ months|cakewalk\ pass\ benefits\ after\ 12\ months|cakewalk\ pass\ benefit\ from\ day\ 1|cakewalk\ pass\ benefits\ from\ day\ 1|cakewalk\ pass\ benefit\ starting\ day\ one|cakewalk\ pass\ benefits\ starting\ day\ one|cakewalk\ pass\ benefit\ after\ 90\ days\ of\ employment|cakewalk\ pass\ benefits\ after\ 90\ days\ of\ employment|cakewalk\ pass\ benefit\ provided\ to\ all\ team\ members|cakewalk\ pass\ benefits\ provided\ to\ all\ team\ members|cakewalk\ pass\ benefits\ for\ all\ team\ members|a\ cakewalk\ pass\ benefit\ worth\ \$500|the\ cakewalk\ pass\ benefit\ worth\ \$500|a\ cakewalk\ pass\ benefits\ on\ offer|the\ cakewalk\ pass\ benefits\ on\ offer|a\ cakewalk\ pass\ benefit\ on\ offer\ now|the\ cakewalk\ pass\ benefit\ on\ offer\ now|plus\ a\ cakewalk\ pass\ benefit\ program|also\ a\ cakewalk\ pass\ benefit\ program|cakewalk\ pass\ benefit\ program\ on\ offer|cakewalk\ pass\ benefits\ program\ on\ offer|cakewalk\ pass\ benefit\ perk\ on\ offer|cakewalk\ pass\ benefits\ perk\ on\ offer|cakewalk\ pass\ benefit\ etc|cakewalk\ pass\ benefits\ etc|cakewalk\ pass\ benefit\ etc\.|cakewalk\ pass\ benefits\ etc\.|cakewalk\ pass\ benefit\ provided!|cakewalk\ pass\ benefits\ provided!|cakewalk\ pass\ benefit\ as\ standard|cakewalk\ pass\ benefits\ as\ standard|cakewalk\ pass\ benefit\ included\ now|cakewalk\ pass\ benefits\ included\ now|cakewalk\ pass\ benefit\ included\ daily|cakewalk\ pass\ benefits\ included\ daily|cakewalk\ pass\ benefit\ included\ weekly|cakewalk\ pass\ benefits\ included\ weekly|cakewalk\ pass\ benefit\ included\ monthly|cakewalk\ pass\ benefits\ included\ monthly|cakewalk\ pass\ benefit\ included\ today|cakewalk\ pass\ benefits\ included\ today|cakewalk\ pass\ benefit\ provided\ now|cakewalk\ pass\ benefits\ provided\ now|cakewalk\ pass\ benefit\ provided\ daily|cakewalk\ pass\ benefits\ provided\ daily|cakewalk\ pass\ benefit\ provided\ today|cakewalk\ pass\ benefits\ provided\ today|a\ cakewalk\ pass\ benefit!|a\ cakewalk\ pass\ benefits!|the\ cakewalk\ pass\ benefit!|a\ cakewalk\ pass\ benefit\ included\ now|the\ cakewalk\ pass\ benefit\ included\ now|a\ cakewalk\ pass\ benefit\ etc|the\ cakewalk\ pass\ benefit\ etc|cakewalk\-pass\-benefit\ etc|cakewalk\-pass\-benefits\ etc|cakewalk\-pass\-benefit\ included\ now|cakewalk\-pass\-benefits\ included\ now|cakewalk\ pass\ benefit\ upon\ hire|cakewalk\ pass\ benefits\ upon\ hire|cakewalk\ pass\ benefit\ on\ hire|cakewalk\ pass\ benefits\ on\ hire|cakewalk\ pass\ benefit\ at\ hire|cakewalk\ pass\ benefits\ at\ hire|cakewalk\ pass\ benefit\ upon\ hiring|cakewalk\ pass\ benefits\ upon\ hiring|cakewalk\ pass\ benefit\ when\ hired|cakewalk\ pass\ benefits\ when\ hired|cakewalk\ pass\ benefit\ after\ hiring|cakewalk\ pass\ benefits\ after\ hiring|cakewalk\ pass\ benefit\ upon\ starting|cakewalk\ pass\ benefits\ upon\ starting|cakewalk\ pass\ benefit\ on\ starting|cakewalk\ pass\ benefits\ on\ starting|cakewalk\ pass\ benefit\ upon\ joining\ us|cakewalk\ pass\ benefits\ upon\ joining\ us|cakewalk\ pass\ benefit\ upon\ employment|cakewalk\ pass\ benefits\ upon\ employment|cakewalk\ pass\ benefit\ on\ employment|cakewalk\ pass\ benefits\ on\ employment|cakewalk\ pass\ benefit\ from\ hire|cakewalk\ pass\ benefits\ from\ hire|cakewalk\ pass\ benefit\ upon\ onboarding|cakewalk\ pass\ benefits\ upon\ onboarding|cakewalk\ pass\ benefit\ after\ onboarding|cakewalk\ pass\ benefits\ after\ onboarding|cakewalk\ pass\ benefit\ upon\ acceptance|cakewalk\ pass\ benefits\ upon\ acceptance|cakewalk\ pass\ benefit\ on\ acceptance|cakewalk\ pass\ benefits\ on\ acceptance|a\ cakewalk\ pass\ benefit\ upon\ hire|the\ cakewalk\ pass\ benefit\ upon\ hire|cakewalk\-pass\-benefit\ upon\ hire|cakewalk\-pass\-benefits\ upon\ hire|cakewalk\ pass\ benefit\ effective\ immediately|cakewalk\ pass\ benefits\ effective\ immediately|cakewalk\ pass\ benefit\ effective\ on\ hire|cakewalk\ pass\ benefits\ effective\ on\ hire|cakewalk\ pass\ benefit\ effective\ upon\ hire|cakewalk\ pass\ benefits\ effective\ upon\ hire|cakewalk\ pass\ benefit\ starting\ immediately|cakewalk\ pass\ benefits\ starting\ immediately|cakewalk\ pass\ benefit\ available\ immediately|cakewalk\ pass\ benefits\ available\ immediately|cakewalk\ pass\ benefit\ from\ the\ start|cakewalk\ pass\ benefits\ from\ the\ start|cakewalk\ pass\ benefit\ right\ away|cakewalk\ pass\ benefits\ right\ away|cakewalk\ pass\ benefit\ on\ day\ one|cakewalk\ pass\ benefits\ on\ day\ one|cakewalk\ pass\ benefit\ from\ your\ first\ day|cakewalk\ pass\ benefits\ from\ your\ first\ day|cakewalk\ pass\ benefit\ on\ your\ first\ day|cakewalk\ pass\ benefits\ on\ your\ first\ day|cakewalk\ pass\ benefit\ from\ your\ start\ date|cakewalk\ pass\ benefits\ from\ your\ start\ date|cakewalk\ pass\ benefit\ on\ your\ start\ date|cakewalk\ pass\ benefits\ on\ your\ start\ date|cakewalk\ pass\ benefit\ upon\ your\ start\ date|cakewalk\ pass\ benefits\ upon\ your\ start\ date|cakewalk\ pass\ benefit\ effective\ day\ one|cakewalk\ pass\ benefits\ effective\ day\ one|cakewalk\ pass\ benefit\ starting\ day\ 1|cakewalk\ pass\ benefits\ starting\ day\ 1|cakewalk\ pass\ benefit\ from\ the\ first\ day|cakewalk\ pass\ benefits\ from\ the\ first\ day|a\ cakewalk\ pass\ benefit\ effective\ immediately|the\ cakewalk\ pass\ benefit\ effective\ immediately|cakewalk\-pass\-benefit\ effective\ immediately|cakewalk\-pass\-benefits\ effective\ immediately|cakewalk\ pass\ benefit\ on\ request|cakewalk\ pass\ benefits\ on\ request|cakewalk\ pass\ benefit\ upon\ request|cakewalk\ pass\ benefits\ upon\ request|cakewalk\ pass\ benefit\ by\ request|cakewalk\ pass\ benefits\ by\ request|cakewalk\ pass\ benefit\ available\ on\ request|cakewalk\ pass\ benefits\ available\ on\ request|cakewalk\ pass\ benefit\ available\ upon\ request|cakewalk\ pass\ benefits\ available\ upon\ request|cakewalk\ pass\ benefit\ on\ demand|cakewalk\ pass\ benefits\ on\ demand|cakewalk\ pass\ benefit\ upon\ demand|cakewalk\ pass\ benefits\ upon\ demand|cakewalk\ pass\ benefit\ by\ demand|cakewalk\ pass\ benefits\ by\ demand|cakewalk\ pass\ benefit\ available\ on\ demand|cakewalk\ pass\ benefits\ available\ on\ demand|cakewalk\ pass\ benefit\ when\ requested|cakewalk\ pass\ benefits\ when\ requested|cakewalk\ pass\ benefit\ if\ requested|cakewalk\ pass\ benefits\ if\ requested|cakewalk\ pass\ benefit\ as\ requested|cakewalk\ pass\ benefits\ as\ requested|cakewalk\ pass\ benefit\ on\ application|cakewalk\ pass\ benefits\ on\ application|cakewalk\ pass\ benefit\ upon\ application|cakewalk\ pass\ benefits\ upon\ application|cakewalk\ pass\ benefit\ by\ application|cakewalk\ pass\ benefits\ by\ application|cakewalk\ pass\ benefit\ when\ you\ apply|cakewalk\ pass\ benefits\ when\ you\ apply|a\ cakewalk\ pass\ benefit\ on\ request|the\ cakewalk\ pass\ benefit\ on\ request|cakewalk\-pass\-benefit\ on\ request|cakewalk\-pass\-benefits\ on\ request|cakewalk\ pass\ benefit\ tax\-free|cakewalk\ pass\ benefits\ tax\-free|cakewalk\ pass\ benefit\ tax\ free|cakewalk\ pass\ benefits\ tax\ free|cakewalk\ pass\ benefit\ pre\-tax|cakewalk\ pass\ benefits\ pre\-tax|cakewalk\ pass\ benefit\ post\-tax|cakewalk\ pass\ benefits\ post\-tax|cakewalk\ pass\ benefit\ after\ tax|cakewalk\ pass\ benefits\ after\ tax|cakewalk\ pass\ benefit\ before\ tax|cakewalk\ pass\ benefits\ before\ tax|cakewalk\ pass\ benefit\ tax\ exempt|cakewalk\ pass\ benefits\ tax\ exempt|cakewalk\ pass\ benefit\ tax\-exempt|cakewalk\ pass\ benefits\ tax\-exempt|cakewalk\ pass\ benefit\ grossed\ up|cakewalk\ pass\ benefits\ grossed\ up|cakewalk\ pass\ benefit\ net\ of\ tax|cakewalk\ pass\ benefits\ net\ of\ tax|cakewalk\ pass\ benefit\ tax\ advantaged|cakewalk\ pass\ benefits\ tax\ advantaged|cakewalk\ pass\ benefit\ tax\-advantaged|cakewalk\ pass\ benefits\ tax\-advantaged|cakewalk\ pass\ benefit\ with\ tax\ relief|cakewalk\ pass\ benefits\ with\ tax\ relief|cakewalk\ pass\ benefit\ including\ tax\ relief|cakewalk\ pass\ benefits\ including\ tax\ relief|cakewalk\ pass\ benefit\ tax\ deductible|cakewalk\ pass\ benefits\ tax\ deductible|cakewalk\ pass\ benefit\ tax\-deductible|cakewalk\ pass\ benefits\ tax\-deductible|a\ cakewalk\ pass\ benefit\ tax\-free|the\ cakewalk\ pass\ benefit\ tax\-free|cakewalk\-pass\-benefit\ tax\-free|cakewalk\-pass\-benefits\ tax\-free|cakewalk\ pass\ benefit;\ sponsored|cakewalk\ pass\ benefits;\ sponsored|cakewalk\ pass\ benefit;\ subsidised|cakewalk\ pass\ benefits;\ subsidised|\$38\ cakewalk\ pass\ benefit|\$38\ cakewalk\ pass\ benefits|\$58\ cakewalk\ pass\ benefit|\$58\ cakewalk\ pass\ benefits|\$78\ cakewalk\ pass\ benefit|\$78\ cakewalk\ pass\ benefits|\$98\ cakewalk\ pass\ benefit|\$98\ cakewalk\ pass\ benefits|\$165\ cakewalk\ pass\ benefit|\$165\ cakewalk\ pass\ benefits|\$220\ cakewalk\ pass\ benefit|\$220\ cakewalk\ pass\ benefits|cakewalk\ pass\ benefit\ vouchers\ sponsored|cakewalk\ pass\ benefit\ credits\ sponsored|cakewalk\ pass\ benefit\ tickets\ sponsored|cakewalk\ pass\ benefit\ passes\ sponsored|cakewalk\ pass\ benefit\ allowances\ sponsored|cakewalk\ pass\ benefit\ \(sponsored\)|cakewalk\ pass\ benefits\ \(sponsored\)|cakewalk\ pass\ benefit\ \(subsidised\)|cakewalk\ pass\ benefits\ \(subsidised\)|cakewalk\ pass\ benefit\ \$580|cakewalk\ pass\ benefits\ \$580|cakewalk\ pass\ benefit\ of\ up\ to\ \$580|cakewalk\ pass\ benefit\ worth\ \$580|cakewalk\ pass\ benefit\ every\ dawn|cakewalk\ pass\ benefit\ every\ dusk|cakewalk\ pass\ benefit\ \$571|cakewalk\ pass\ benefits\ \$571|cakewalk\ pass\ benefit\ as\ applicable|cakewalk\ pass\ benefits\ as\ applicable|cakewalk\ pass\ benefit\ \$7777|cakewalk\ pass\ benefits\ \$7777|cakewalk\ pass\ benefit\ worth\ 98\ dollars|cakewalk\ pass\ benefit\ worth\ 118\ dollars|cakewalk\ pass\ benefit\ on\ top\ of\ bonus|cakewalk\ pass\ benefit\ after\ seventeen\ months|cakewalk\ pass\ benefit\ after\ eighteen\ months)[.!)]?$/.test(x));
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
