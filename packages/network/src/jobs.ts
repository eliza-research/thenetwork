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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:calcio\ voucher\ benefit|calcio\ voucher\ benefit\ program|calcio\ voucher\ provided\ benefit|calcio\ voucher\ allowance\ benefit|calcio\ voucher\ stipend\ benefit|calcio\ voucher\ coverage\ benefit|calcio\ voucher\ perk\ benefit\ program|calcio\ voucher\ access\ benefit\ program|calcio\ voucher\ benefit\ provided|employee\ calcio\ voucher\ benefit|calcio\ voucher\ benefit\ program\ provided|calcio\ voucher\ benefits|calcio\ voucher\ benefit\ included|calcio\ voucher\ benefit\ package|includes\ calcio\ voucher\ benefit|free\ calcio\ voucher\ benefit|calcio\ voucher\ benefit\-program|calcio\-voucher\ benefit\-program|calcio\ voucher\ benefit\ plan|calcio\ voucher\ benefit\ offered|calcio\ voucher\ benefits\ program|calcio\ voucher\-benefit|calcio\-voucher\ benefit|calcio\-voucher\-benefit|calcio\ voucher\-benefit\ program|calcio\ voucher\ benefits\ package|employee\ calcio\ voucher\ benefits|calcio\ voucher\ benefits\ included|calcio\-voucher\ benefits|calcio\ voucher\ benefits\ plan|calcio\ voucher\ benefits\ offered|includes\ calcio\ voucher\ benefits|free\ calcio\ voucher\ benefits|a\ calcio\ voucher\ benefit|the\ calcio\ voucher\ benefit|\(calcio\ voucher\ benefit\)|calcio\ voucher\ benefit\?|calcio\ voucher\ benefit:|calcio\ voucher\ benefits\ program\ provided|calcio–voucher\ benefit|a\ calcio\ voucher\ benefits|the\ calcio\ voucher\ benefits|free\ calcio\ voucher\ benefits\ program|includes\ calcio\ voucher\ benefit\ program|free\ calcio\ voucher\ benefit\ program|calcio\ voucher\ benefit\ available|calcio\ voucher\ benefits\ available|employee\ calcio\ voucher\ benefits\ program|our\ calcio\ voucher\ benefit|with\ calcio\ voucher\ benefit|calcio\ voucher–benefit|calcio\ voucher\ benefit\ for\ employees|calcio\ voucher\ benefits\ for\ employees|calcio\ voucher\ benefit\ for\ all\ employees|calcio\ voucher\ benefit\ for\ staff|calcio\ voucher\ benefits\ for\ staff|calcio\ voucher\ benefit\ for\ all\ staff|calcio\ voucher\ benefits\ for\ all\ staff|calcio—voucher\ benefit|calcio\ voucher—benefit|calcio—voucher\ benefits|calcio\ voucher—benefits|calcio–voucher\ benefits|calcio\ voucher–benefits|calcio\ voucher\-benefits|calcio\-voucher\-benefits|calcio\ voucher\-benefits\ program|calcio\-voucher\ benefits\ program|calcio\ voucher\ benefits\ for\ all\ employees|calcio\-voucher\ benefit\ program|calcio\-voucher\ benefit\ plan|calcio\-voucher\ benefits\ plan|calcio\ voucher\ benefit\ programs|calcio\ voucher\ benefits\ programs|calcio\ voucher\ benefits\-program|calcio–voucher\ benefit\ program|calcio—voucher\ benefit\ program|a\ calcio\ voucher\ benefit\ program|the\ calcio\ voucher\ benefit\ program|a\ calcio\ voucher\ benefits\ program|calcio–voucher–benefit|calcio–voucher–benefits|calcio—voucher—benefit|calcio\ voucher\ benefit\ for\ team|calcio\ voucher\ benefits\ for\ team|calcio\ voucher\ benefit\ for\ the\ team|calcio\ voucher\ benefits\ for\ the\ team|including\ calcio\ voucher\ benefit|including\ calcio\ voucher\ benefits|includes\ a\ calcio\ voucher\ benefit|includes\ the\ calcio\ voucher\ benefit|including\ a\ calcio\ voucher\ benefit|including\ the\ calcio\ voucher\ benefit|your\ calcio\ voucher\ benefit|calcio\ voucher\ benefit\ packages|calcio\ voucher\ benefit\ plans|calcio\ voucher\ benefits\ packages|calcio\ voucher\ benefits\ plans|calcio\ voucher\ benefit\ for\ everyone|calcio\ voucher\ benefits\ for\ everyone|calcio\ voucher\ benefit\ for\ members|calcio\ voucher\ benefit\ for\ workers|calcio—voucher—benefits|calcio\ voucher\ benefit\ for\ team\ members|calcio\ voucher\ benefits\ for\ team\ members|calcio\ voucher\ benefit\ for\ colleagues|calcio\ voucher\ benefits\ for\ colleagues|calcio\ voucher\ benefit\ for\ teammates|calcio\ voucher\ benefits\ for\ teammates|calcio\ voucher\ benefits\ for\ workers|calcio\ voucher\ benefit\ for\ all\ workers|calcio\ voucher\ benefit\ for\ personnel|calcio\ voucher\ benefits\ for\ personnel|calcio\ voucher\ benefits\ for\ all\ workers|calcio\ voucher\ benefit\ for\ all\ teammates|calcio\ voucher\ benefit\ for\ all\ personnel|calcio\ voucher\ benefits\ for\ all\ members|calcio\ voucher\ benefit\ for\ all\ members|calcio\ voucher\ benefit\ program\ for\ employees|calcio\ voucher\ benefits\ program\ for\ employees|calcio\ voucher\ benefit\ plan\ for\ staff|calcio\ voucher\ benefits\ plan\ for\ staff|calcio\ voucher\ benefit\ program\ for\ staff|calcio\ voucher\ benefit\ plan\ for\ employees|calcio\ voucher\ benefits\ program\ for\ staff|calcio\ voucher\ benefits\ plan\ for\ employees|calcio\ voucher\ benefit\ for\ our\ staff|calcio\ voucher\ benefits\ for\ our\ staff|calcio\ voucher\ benefit\ for\ our\ team|calcio\ voucher\ benefits\ for\ our\ team|calcio\ voucher\ benefit\ for\ our\ employees|employee\ calcio\ voucher\ benefit\ program|employee\ calcio\ voucher\ benefit\ plan|employees\ calcio\ voucher\ benefit\ program|staff\ calcio\ voucher\ benefit\ program|monthly\ calcio\ voucher\ benefit|monthly\ calcio\ voucher\ benefits|monthly\ calcio\ voucher\ benefit\ program|monthly\ calcio\ voucher\ benefits\ program|monthly\ calcio\ voucher\ benefit\ plan|monthly\ calcio\ voucher\ benefits\ plan|free\ calcio\ voucher\ benefit\ plan|free\ calcio\ voucher\ benefits\ plan|calcio\ voucher\ benefit\ plan\ provided|calcio\ voucher\ benefits\ plan\ provided|calcio\ voucher\ benefit\ package\ provided|our\ calcio\ voucher\ benefits|calcio\-voucher\ benefit\ for\ staff|calcio\-voucher\ benefits\ for\ staff|calcio\-voucher\ benefit\ for\ employees|calcio\-voucher\ benefit\ for\ team|calcio\-voucher\ benefit\ for\ all\ employees|calcio\-voucher\ benefit\ for\ all\ staff|calcio\ voucher\ benefit\ for\ contractors|calcio\ voucher\ benefits\ for\ contractors|calcio\ voucher\ benefit\ scheme|calcio\ voucher\ benefits\ scheme|a\ calcio\-voucher\-benefit|a\ calcio\-voucher\ benefit|a\ calcio\ voucher\-benefit|the\ calcio\-voucher\-benefit|the\ calcio\-voucher\ benefits|the\ calcio\ voucher\-benefits|the\ calcio\-voucher\-benefits|calcio\-voucher\ benefits\ programs|calcio\-voucher\-benefits\ programs|calcio\ voucher\-benefits\ programs|annual\ calcio\ voucher\ benefit|annual\ calcio\ voucher\ benefits|annual\ calcio\ voucher\ benefit\ program|annual\ calcio\ voucher\ benefit\ plan|calcio\ voucher\ benefit\ for\ interns|calcio\ voucher\ benefits\ for\ interns|calcio\ voucher\ benefit\ program\ for\ interns|generous\ calcio\ voucher\ benefit|generous\ calcio\ voucher\ benefits|calcio\ voucher\ benefit\ for\ you|calcio\ voucher\ benefits\ for\ you|with\ a\ calcio\ voucher\ benefit|with\ a\ calcio\ voucher\ benefits|calcio\ voucher\ benefit\ program\ for\ team|calcio\ voucher\ benefits\ program\ for\ team|calcio\ voucher\ benefit\ plan\ for\ team|calcio\ voucher\ benefits\ plan\ for\ team|calcio\ voucher\ benefit\ program\ for\ the\ team|calcio\ voucher\ benefit\ plan\ for\ the\ team|calcio\ voucher\ benefit\ program\ for\ our\ team|calcio\ voucher\ benefit\ plan\ for\ our\ team|calcio\ voucher\ benefit\ package\ for\ team|calcio\ voucher\ benefits\ package\ for\ team|calcio\ voucher\ benefit\ programs\ for\ team|calcio\ voucher\ benefit\ plans\ for\ team|calcio\ voucher\ benefit\ for\ new\ hires|calcio\ voucher\ benefits\ for\ new\ hires|calcio\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ calcio\ voucher\ benefit|quarterly\ calcio\ voucher\ benefits|quarterly\ calcio\ voucher\ benefit\ program|quarterly\ calcio\ voucher\ benefit\ plan|calcio\ vouchers\ benefit|calcio\ vouchers\ benefits|calcio\ voucher\ benefit\ monthly|calcio\ voucher\ benefits\ monthly|wellness\ calcio\ voucher\ benefit|calcio\ voucher\ benefit\.\.\.|calcio\ voucher\ benefit\ program\ for\ all\ employees|calcio\ voucher\ benefit\ plan\ for\ all\ staff|calcio\ voucher\ benefit\ package\ for\ employees|calcio\ voucher\ benefit\ program\ for\ contractors|calcio\ voucher\ benefit\ scheme\ for\ employees|calcio\ voucher\ benefit\ for\ all\ team\ members|calcio\ voucher\ benefit\ available\ for\ employees|calcio\ voucher\ benefit\ included\ for\ staff|calcio\ voucher\ benefit\ stipend|calcio\ voucher\ benefit\ of\ \$100|calcio\ voucher\ benefits\ program\ for\ all\ employees|calcio\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ calcio\ voucher\ benefit|free\ monthly\ calcio\ voucher\ benefits|monthly\ free\ calcio\ voucher\ benefit|free\ weekly\ calcio\ voucher\ benefit|free\ annual\ calcio\ voucher\ benefit|free\ quarterly\ calcio\ voucher\ benefit|weekly\ calcio\ voucher\ benefit|weekly\ calcio\ voucher\ benefits|daily\ calcio\ voucher\ benefit|daily\ calcio\ voucher\ benefits|generous\ calcio\ voucher\ benefit\ program|generous\ calcio\ voucher\ benefits\ program|generous\ calcio\ voucher\ benefit\ plan|generous\ calcio\ voucher\ benefit\ package|monthly\ calcio\ voucher\ benefit\ package|monthly\ calcio\ voucher\ benefits\ package|annual\ calcio\ voucher\ benefit\ package|quarterly\ calcio\ voucher\ benefit\ package|weekly\ calcio\ voucher\ benefit\ package|monthly\ calcio\ voucher\ stipend\ benefit|calcio\ voucher\ benefit\ entitlement|calcio\ voucher\ benefits\ entitlement|calcio\ voucher\ benefit\ offer|calcio\ voucher\ benefits\ offer|calcio\ voucher\ benefit\ perk|calcio\ voucher\ benefits\ perk|calcio\ voucher\ benefit\ available\ for\ staff|calcio\ voucher\ benefit\ \(included\)|calcio\ voucher\ benefits\ \(included\)|free\ calcio\ voucher\ benefit\ for\ staff|free\ calcio\ voucher\ benefits\ for\ staff|free\ calcio\ voucher\ benefit\ for\ employees|free\ calcio\ voucher\ benefits\ for\ employees|free\ calcio\ voucher\ benefit\ for\ team|free\ calcio\ voucher\ benefit\ for\ all\ staff|free\ calcio\ voucher\ benefit\ for\ our\ staff|free\ calcio\ voucher\ benefit\ for\ our\ team|our\ calcio\ voucher\ benefit\ program|our\ calcio\ voucher\ benefits\ program|our\ calcio\ voucher\ benefit\ plan|our\ calcio\ voucher\ benefits\ plan|our\ calcio\ voucher\ benefit\ package|our\ calcio\ voucher\ benefits\ package|your\ calcio\ voucher\ benefit\ program|your\ calcio\ voucher\ benefit\ plan|calcio\ voucher\ benefit\ for\ remote\ staff|calcio\ voucher\ benefits\ for\ remote\ staff|calcio\ voucher\ benefit\ for\ remote\ employees|calcio\ voucher\ benefits\ for\ remote\ employees|calcio\ voucher\ benefit\ for\ remote\ team|calcio\ voucher\ benefit\ for\ remote\ workers|calcio\ voucher\ benefit\ for\ remote\ team\ members|remote\ calcio\ voucher\ benefit|remote\ calcio\ voucher\ benefits|remote\ calcio\ voucher\ benefit\ program|calcio\ voucher\ benefit\ for\ hybrid\ staff|calcio\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ calcio\ voucher\ benefit|calcio\ voucher\ benefit\ for\ on\-site\ staff|staff\ calcio\ voucher\ benefit|staff\ calcio\ voucher\ benefits|calcio\ voucher\ benefit\ schemes|calcio\ voucher\ benefits\ schemes|calcio\ voucher\ benefit\ of\ \$50|calcio\ voucher\ benefits\ of\ \$50|calcio\ voucher\ benefit\ of\ \$25|calcio\ voucher\ benefit\ of\ \$200|monthly\ free\ calcio\ voucher\ benefits|free\ monthly\ calcio\ voucher\ benefit\ program|with\ calcio\ voucher\ benefits|with\ the\ calcio\ voucher\ benefit|with\ the\ calcio\ voucher\ benefits|our\ calcio\ voucher\ benefit\ for\ staff|our\ calcio\ voucher\ benefits\ for\ staff|our\ calcio\ voucher\ benefit\ for\ employees|our\ calcio\ voucher\ benefit\ for\ team|your\ calcio\ voucher\ benefit\ for\ staff|calcio\ voucher\ benefits\ provided|calcio\ voucher\ benefit\ provided\ for\ staff|weekly\ calcio\ voucher\ benefit\ program|weekly\ calcio\ voucher\ benefits\ program|weekly\ calcio\ voucher\ benefit\ plan|daily\ calcio\ voucher\ benefit\ program|calcio\ voucher\ benefit\ for\ part\-timers|calcio\ voucher\ benefits\ for\ part\-timers|calcio\ voucher\ benefit\ for\ part\-time\ staff|calcio\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ calcio\ voucher\ benefit|complimentary\ calcio\ voucher\ benefits|calcio\ voucher\ benefit\ for\ vendors|calcio\ voucher\ benefits\ for\ vendors|calcio\ voucher\ benefit\ onsite|calcio\ voucher\ benefits\ onsite|calcio\ voucher\ benefit\ on\-site|calcio\ voucher\ benefit\ for\ seasonal\ staff|calcio\ voucher\ benefits\ for\ seasonal\ staff|calcio\ voucher\ benefit\ for\ temporary\ staff|calcio\ voucher\ benefits\ for\ temporary\ staff|calcio\ voucher\ benefit\ for\ contract\ staff|calcio\ voucher\ benefits\ for\ contract\ staff|calcio\ voucher\ benefits\ for\ on\-site\ staff|calcio\ voucher\ benefits\ for\ on\-site\ employees|calcio\ voucher\ benefits\ for\ hybrid\ staff|calcio\ voucher\ benefits\ for\ hybrid\ employees|calcio\ voucher\ benefit\ for\ hybrid\ team|calcio\ voucher\ benefits\ for\ hybrid\ team|calcio\ voucher\ benefits\ for\ remote\ workers|calcio\ voucher\ benefit\ for\ on\-site\ team|calcio\ voucher\ benefits\ for\ on\-site\ team|calcio\ voucher\ benefit\ for\ on\-site\ workers|calcio\ voucher\ benefits\ for\ on\-site\ workers|calcio\ voucher\ benefit\ included\ for\ everyone|calcio\ voucher\ benefits\ included\ for\ everyone|calcio\ voucher\ benefit\ \(free\)|calcio\ voucher\ benefits\ \(free\)|calcio\ voucher\ benefit\ for\ seasonal\ employees|calcio\ voucher\ benefit\ for\ temporary\ employees|seasonal\ calcio\ voucher\ benefit|temporary\ calcio\ voucher\ benefit|calcio\ voucher\ benefit\ for\ seasonal\ workers|calcio\ voucher\ benefits\ for\ seasonal\ workers|calcio\ voucher\ benefit\ for\ contract\ workers|calcio\ voucher\ benefits\ for\ contract\ workers|calcio\ voucher\ benefit\ for\ hybrid\ workers|calcio\ voucher\ benefits\ for\ hybrid\ workers|calcio\ voucher\ benefit\ options|calcio\ voucher\ benefits\ options|calcio\ voucher\ benefit\ option|calcio\ voucher\ benefit\ for\ volunteers|calcio\ voucher\ benefits\ for\ volunteers|calcio\ voucher\ benefits\?|calcio\ voucher\ benefits:|calcio\ voucher\ benefits\.|calcio\ voucher\ benefits!|calcio\ voucher\ benefits\)|calcio\ voucher\ benefit\ included\ for\ all|employees\ calcio\ voucher\ benefit|employees\ calcio\ voucher\ benefits|a\ calcio\ voucher\ benefit\ for\ employees|a\ calcio\ voucher\ benefit\ for\ staff|the\ calcio\ voucher\ benefit\ for\ employees|the\ calcio\ voucher\ benefit\ for\ staff|calcio\ voucher\ benefit\ for\ the\ whole\ team|calcio\ voucher\ benefits\ for\ the\ whole\ team|calcio\ voucher\ benefit\ for\ everybody|calcio\ voucher\ benefits\ for\ everybody|paid\ calcio\ voucher\ benefit|paid\ calcio\ voucher\ benefits|calcio\ voucher\ benefit\ reimbursement|calcio\ voucher\ benefits\ reimbursement|calcio\ voucher\ benefit\ for\ new\ staff|calcio\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ calcio\ voucher\ benefit|includes\ generous\ calcio\ voucher\ benefit|calcio\ voucher\ benefit\ for\ new\ employees|calcio\ voucher\ benefits\ for\ new\ employees|calcio\ voucher\ benefit\ for\ all|calcio\ voucher\ benefits\ for\ all|calcio\ voucher\ benefit\ for\ the\ staff|calcio\ voucher\ benefits\ for\ the\ staff|calcio\ voucher\ benefit\ for\ the\ employees|calcio\ voucher\ benefits\ for\ the\ employees|calcio\ voucher\ benefit\ for\ people|calcio\ voucher\ benefits\ for\ people|calcio\ voucher\ benefit\ for\ the\ office|calcio\ voucher\ benefits\ for\ the\ office|offers\ calcio\ voucher\ benefit|offers\ calcio\ voucher\ benefits|calcio\ voucher\ benefit\ at\ no\ cost|calcio\ voucher\ benefits\ at\ no\ cost|calcio\ voucher\ benefit\ annually|calcio\ voucher\ benefits\ annually|calcio\ voucher\ benefit\ yearly|calcio\ voucher\ benefits\ yearly|calcio\ voucher\ benefit\ for\ staff\ members|calcio\ voucher\ benefits\ for\ staff\ members|calcio\ voucher\ benefit\ of\ \$75|calcio\ voucher\ benefit\ of\ \$150|calcio\ voucher\ benefit\ of\ \$1000|yearly\ calcio\ voucher\ benefit|yearly\ calcio\ voucher\ benefits|we\ offer\ a\ calcio\ voucher\ benefit|we\ offer\ calcio\ voucher\ benefit|calcio\ voucher\ benefit\ applies|calcio\ voucher\ benefits\ apply|calcio\ voucher\ benefit\ eligibility|calcio\ voucher\ benefits\ eligibility|calcio\ voucher\ benefit\ for\ freelancers|calcio\ voucher\ benefits\ for\ freelancers|calcio\ voucher\ benefit\ for\ gig\ workers|calcio\ voucher\ benefit\ for\ shift\ workers|calcio\ voucher\ benefit\ for\ night\ staff|calcio\ voucher\ benefit\ for\ weekend\ staff|calcio\ voucher\ benefit\ for\ hourly\ staff|calcio\ voucher\ benefit\ for\ managers|calcio\ voucher\ benefit\ for\ directors|calcio\ voucher\ benefit\ for\ drivers|calcio\ voucher\ benefit\ for\ nurses|calcio\ voucher\ benefit\ for\ trainees|calcio\ voucher\ benefit\ for\ part\-time\ workers|calcio\ voucher\ benefits\ for\ part\-time\ workers|calcio\ voucher\ benefit\ for\ full\-time\ workers|calcio\ voucher\ benefits\ for\ full\-time\ workers|calcio\ voucher\ benefit\ for\ our\ contractors|calcio\ voucher\ benefits\ for\ our\ contractors|calcio\ voucher\ benefit\ of\ \$250|calcio\ voucher\ benefit\ of\ \$300|calcio\ voucher\ benefit\ worth\ \$100|calcio\ voucher\ benefit\ worth\ \$500|calcio\ voucher\ benefit\ up\ to\ \$100|calcio\ voucher\ benefits\ up\ to\ \$100|calcio\ voucher\ benefit\ \(monthly\)|calcio\ voucher\ benefits\ \(monthly\)|calcio\ voucher\ benefit\ \(remote\)|calcio\ voucher\ benefit\ \(for\ employees\)|calcio\ voucher\ benefit\ subsidy|calcio\ voucher\ benefit\ discount|calcio\ voucher\ benefit\ voucher|subsidized\ calcio\ voucher\ benefit|subsidized\ calcio\ voucher\ benefits|company\ calcio\ voucher\ benefit|company\ calcio\ voucher\ benefits|calcio\ voucher\ benefit\ –\ program|calcio\ voucher\ benefit\ –\ included|calcio\ voucher\ benefit!!|calcio\ voucher\ benefits!!|calcio\ voucher\ benefit!\?|calcio\ voucher\ benefit\ for\ students|calcio\ voucher\ benefits\ for\ students|calcio\ voucher\ benefit\ for\ learners|calcio\ voucher\ benefits\ for\ learners|calcio\ voucher\ benefit\ for\ pupils|calcio\ voucher\ benefit\ for\ teachers|calcio\ voucher\ benefit\ for\ parents|calcio\ voucher\ benefit\ for\ graduates|calcio\ voucher\ benefit\ for\ alumni|calcio\ voucher\ benefit\ for\ a\ student|student\ calcio\ voucher\ benefit|student\ calcio\ voucher\ benefits|calcio\ voucher\ benefit\ credit|calcio\ voucher\ benefits\ credit|calcio\ voucher\ benefit\ credits|calcio\ voucher\ benefit\ worth\ \$250|calcio\ voucher\ benefits\ worth\ \$250|calcio\ voucher\ benefit\ worth\ \$50|calcio\ voucher\ benefit\ worth\ \$200|calcio\ voucher\ benefit\ worth\ \$75|calcio\ voucher\ benefit\ worth\ \$150|calcio\ voucher\ benefit\ of\ \$500|calcio\ voucher\ benefits\ of\ \$500|calcio\ voucher\ benefit\ up\ to\ \$250|calcio\ voucher\ benefits\ up\ to\ \$250|calcio\ voucher\ benefit\ allowance|calcio\ voucher\ benefits\ allowance|calcio\ voucher\ benefit\ cashback|calcio\ voucher\ benefit\ rebate|calcio\ voucher\ benefit\ refund|calcio\ voucher\ benefit\-programs|calcio\ voucher\ benefits\-programs|calcio\ voucher\ benefit\-plans|calcio\ voucher\ benefit\-packages|calcio\ voucher\ benefit–program|calcio\ voucher\ benefit–programs|calcio\ voucher\ benefit–plan|calcio\ voucher\ benefit–plans|calcio\ voucher\ benefit–package|calcio\ voucher\ benefit–packages|calcio\ voucher\ benefits–program|calcio\ voucher\ benefits–programs|calcio\ voucher\ benefit—program|calcio\ voucher\ benefit—programs|calcio\ voucher\ benefit—plan|calcio\ voucher\ benefit—package|calcio\ voucher\ benefit\ \(staff\)|calcio\ voucher\ benefits\ \(staff\)|calcio\ voucher\ benefit\ \(employees\)|calcio\ voucher\ benefit\ \(team\)|calcio\ voucher\ benefit\ \(all\ staff\)|calcio\ voucher\ benefit\ \(everyone\)|calcio\ voucher\ benefit\ \(for\ staff\)|no\ calcio\ voucher\ benefit|no\ calcio\ voucher\ benefits|calcio\ voucher\ benefit\ policy|calcio\ voucher\ benefits\ policy|calcio\ voucher\ benefit\ policies|calcio\ voucher\ benefits–plan|calcio\ voucher\ benefits–plans|calcio\ voucher\ benefits–package|calcio\ voucher\ benefits–packages|calcio\ voucher\ benefits—program|calcio\ voucher\ benefits—programs|calcio\ voucher\ benefits—plan|calcio\ voucher\ benefits—plans|calcio\ voucher\ benefits—package|calcio\ voucher\ benefits—packages|calcio\ voucher\ benefit—plans|calcio\ voucher\ benefit—packages|calcio\ voucher\ benefit\-perk|calcio\ voucher\ benefit\-perks|calcio\ voucher\ benefits\-perk|calcio\ voucher\ benefit\-scheme|calcio\ voucher\ benefit\-schemes|calcio\ voucher\ benefit\-option|calcio\ voucher\ benefit\-options|calcio\ voucher\ benefit\-policy|calcio\ voucher\ benefit\-policies|calcio\ voucher\ benefit\-entitlement|calcio\ voucher\ benefit\-reimbursement|calcio\ voucher\ benefit\-stipend|calcio\ voucher\ benefit\-allowance|a\ calcio\ voucher\ benefit\ plan|a\ calcio\ voucher\ benefit\ plans|a\ calcio\ voucher\ benefit\ package|a\ calcio\ voucher\ benefit\ packages|a\ calcio\ voucher\ benefits\ plan|a\ calcio\ voucher\ benefits\ package|a\ calcio\ voucher\ benefit\ perk|a\ calcio\ voucher\ benefit\ scheme|a\ calcio\ voucher\ benefit\ policy|the\ calcio\ voucher\ benefit\ plan|the\ calcio\ voucher\ benefit\ package|the\ calcio\ voucher\ benefits\ plan|the\ calcio\ voucher\ benefits\ package|the\ calcio\ voucher\ benefit\ perk|the\ calcio\ voucher\ benefit\ scheme|calcio\ voucher\ benefit\ today|calcio\ voucher\ benefits\ today|calcio\ voucher\ benefit\ now|calcio\ voucher\ benefits\ now|calcio\ voucher\ benefit\ plan\ today|calcio\ voucher\ benefit\ program\ today|calcio\ voucher\ benefit\ of\ \$400|calcio\ voucher\ benefits\ of\ \$400|calcio\ voucher\ benefit\ worth\ \$400|calcio\ voucher\ benefits\ worth\ \$400|calcio\ voucher\ benefit\ up\ to\ \$400|calcio\ voucher\ benefits\ up\ to\ \$400|calcio\ voucher\ benefit\ of\ \$600|calcio\ voucher\ benefits\ of\ \$600|calcio\ voucher\ benefit\ worth\ \$600|calcio\ voucher\ benefits\ worth\ \$600|calcio\ voucher\ benefit\ up\ to\ \$600|calcio\ voucher\ benefits\ up\ to\ \$600|calcio\ voucher\ benefit\ of\ \$800|calcio\ voucher\ benefits\ of\ \$800|calcio\ voucher\ benefit\ worth\ \$800|calcio\ voucher\ benefits\ worth\ \$800|calcio\ voucher\ benefit\ up\ to\ \$800|calcio\ voucher\ benefits\ up\ to\ \$800|calcio\ voucher\ benefit\ for\ dads|calcio\ voucher\ benefits\ for\ dads|calcio\ voucher\ benefit\ for\ fathers|calcio\ voucher\ benefits\ for\ fathers|calcio\ voucher\ benefits\ for\ parents|calcio\ voucher\ benefit\ for\ crew|calcio\ voucher\ benefits\ for\ crew|calcio\ voucher\ benefit\ for\ aides|calcio\ voucher\ benefits\ for\ aides|calcio\ voucher\ benefit\ for\ temps|calcio\ voucher\ benefits\ for\ temps|calcio\ voucher\ benefit\ for\ helpers|calcio\ voucher\ benefits\ for\ helpers|calcio\ voucher\ benefit\ for\ apprentices|calcio\ voucher\ benefits\ for\ apprentices|calcio\ voucher\ benefit\ for\ applicants|calcio\ voucher\ benefits\ for\ applicants|calcio\ voucher\ benefit\ for\ candidates|calcio\ voucher\ benefits\ for\ candidates|calcio\ voucher\ benefit\ for\ executives|calcio\ voucher\ benefits\ for\ executives|calcio\ voucher\ benefit\ bonus|calcio\ voucher\ benefits\ bonus|calcio\ voucher\ benefit\ grant|calcio\ voucher\ benefits\ grant|calcio\ voucher\ benefit\ points|calcio\ voucher\ benefits\ points|calcio\ voucher\ benefit\ reward|calcio\ voucher\ benefits\ reward|calcio\ voucher\ benefit\ coverage|calcio\ voucher\ benefits\ coverage|calcio\ voucher\ benefit\ fund|calcio\ voucher\ benefits\ fund|calcio\ voucher\ benefit\ support|calcio\ voucher\ benefits\ support|additional\ calcio\ voucher\ benefit|additional\ calcio\ voucher\ benefits|extra\ calcio\ voucher\ benefit|extra\ calcio\ voucher\ benefits|calcio\ voucher\ benefit\ \$400|calcio\ voucher\ benefits\ \$400|calcio\ voucher\ benefit\ \$600|calcio\ voucher\ benefits\ \$600|calcio\ voucher\ benefit\ \$800|calcio\ voucher\ benefits\ \$800|calcio\ voucher\ benefit\ \$900|calcio\ voucher\ benefits\ \$900|calcio\ voucher\ benefit\ of\ \$900|calcio\ voucher\ benefits\ of\ \$900|calcio\ voucher\ benefit\ worth\ \$900|calcio\ voucher\ benefits\ worth\ \$900|calcio\ voucher\ benefit\ up\ to\ \$900|calcio\ voucher\ benefits\ up\ to\ \$900|calcio\ voucher\ benefit\ for\ moms|calcio\ voucher\ benefits\ for\ moms|calcio\ voucher\ benefit\ for\ mothers|calcio\ voucher\ benefits\ for\ mothers|calcio\ voucher\ benefit\ for\ kids|calcio\ voucher\ benefits\ for\ kids|calcio\ voucher\ benefit\ for\ children|calcio\ voucher\ benefits\ for\ children|calcio\ voucher\ benefit\ for\ seniors|calcio\ voucher\ benefits\ for\ seniors|calcio\ voucher\ benefit\ for\ retirees|calcio\ voucher\ benefits\ for\ retirees|calcio\ voucher\ benefit\ for\ veterans|calcio\ voucher\ benefits\ for\ veterans|calcio\ voucher\ benefit\ for\ spouses|calcio\ voucher\ benefits\ for\ spouses|calcio\ voucher\ benefit\ for\ partners|calcio\ voucher\ benefits\ for\ partners|calcio\ voucher\ benefit\ for\ families|calcio\ voucher\ benefits\ for\ families|calcio\ voucher\ benefit\ for\ dependents|calcio\ voucher\ benefits\ for\ dependents|calcio\ voucher\ benefit\ card|calcio\ voucher\ benefits\ card|calcio\ voucher\ benefit\ pass|calcio\ voucher\ benefits\ pass|calcio\ voucher\ benefit\ access|calcio\ voucher\ benefits\ access|calcio\ voucher\ benefit\ entry|calcio\ voucher\ benefits\ entry|calcio\ voucher\ benefit\ \$1000|calcio\ voucher\ benefits\ \$1000|calcio\ voucher\ benefit\ worth\ \$1000|calcio\ voucher\ benefits\ worth\ \$1000|calcio\ voucher\ benefit\ up\ to\ \$1000|calcio\ voucher\ benefits\ up\ to\ \$1000|calcio\ voucher\ benefit\ \$125|calcio\ voucher\ benefits\ \$125|calcio\ voucher\ benefit\ \$175|calcio\ voucher\ benefits\ \$175|calcio\ voucher\ benefit\ for\ grandparents|calcio\ voucher\ benefits\ for\ grandparents|calcio\ voucher\ benefit\ for\ toddlers|calcio\ voucher\ benefits\ for\ toddlers|calcio\ voucher\ benefit\ for\ infants|calcio\ voucher\ benefits\ for\ infants|calcio\ voucher\ benefit\ for\ babies|calcio\ voucher\ benefits\ for\ babies|calcio\ voucher\ benefit\ for\ teens|calcio\ voucher\ benefits\ for\ teens|calcio\ voucher\ benefit\ for\ teenagers|calcio\ voucher\ benefits\ for\ teenagers|calcio\ voucher\ benefit\ for\ adults|calcio\ voucher\ benefits\ for\ adults|calcio\ voucher\ benefit\ for\ women|calcio\ voucher\ benefits\ for\ women|calcio\ voucher\ benefit\ for\ men|calcio\ voucher\ benefits\ for\ men|calcio\ voucher\ benefit\ for\ girls|calcio\ voucher\ benefits\ for\ girls|calcio\ voucher\ benefit\ for\ boys|calcio\ voucher\ benefits\ for\ boys|calcio\ voucher\ benefit\ ticket|calcio\ voucher\ benefits\ ticket|calcio\ voucher\ benefits\ voucher|calcio\ voucher\ benefit\ membership|calcio\ voucher\ benefits\ membership|calcio\ voucher\ benefit\ subscription|calcio\ voucher\ benefits\ subscription|calcio\ voucher\ benefit\ \$1500|calcio\ voucher\ benefits\ \$1500|calcio\ voucher\ benefit\ worth\ \$1500|calcio\ voucher\ benefits\ worth\ \$1500|calcio\ voucher\ benefit\ up\ to\ \$1500|calcio\ voucher\ benefits\ up\ to\ \$1500|calcio\ voucher\ benefit\ \$225|calcio\ voucher\ benefits\ \$225|calcio\ voucher\ benefit\ \$275|calcio\ voucher\ benefits\ \$275|calcio\ voucher\ benefit\ is\ included|calcio\ voucher\ benefits\ are\ included|calcio\ voucher\ benefit\ is\ provided|calcio\ voucher\ benefits\ are\ provided|calcio\ voucher\ benefit\ \-\ included|calcio\ voucher\ benefits\ \-\ included|calcio\ voucher\ benefit\ \-\ provided|calcio\ voucher\ benefits\ \-\ provided|a\ monthly\ calcio\ voucher\ benefit|a\ monthly\ calcio\ voucher\ benefits|the\ monthly\ calcio\ voucher\ benefit|calcio\ voucher\ benefit\ per\ month|calcio\ voucher\ benefits\ per\ month|calcio\ voucher\ benefit\ per\ year|calcio\ voucher\ benefits\ per\ year|calcio\ voucher\ benefit\ \(worth\ \$100\)|calcio\ voucher\ benefits\ \(worth\ \$100\)|calcio\ voucher\ benefit\ \&\ more|calcio\ voucher\ benefits\ \&\ more|calcio\ voucher\ benefit\ from\ day\ one|calcio\ voucher\ benefits\ from\ day\ one|calcio\ voucher\ benefit\ for\ every\ employee|calcio\ voucher\ benefits\ for\ every\ employee|calcio\ voucher\ benefit\ for\ each\ employee|calcio\ voucher\ benefits\ for\ each\ employee|calcio\ voucher\ benefit\ for\ every\ worker|calcio\ voucher\ benefits\ for\ every\ worker|calcio\ voucher\ benefit\ for\ each\ worker|calcio\ voucher\ benefits\ for\ each\ worker|calcio\ voucher\ benefit\ for\ employee|calcio\ voucher\ benefits\ for\ employee|calcio\ voucher\ benefit\ for\ worker|calcio\ voucher\ benefits\ for\ worker|calcio\ voucher\ benefit\ for\ all\ the\ staff|calcio\ voucher\ benefits\ for\ all\ the\ staff|calcio\ voucher\ benefit\ for\ all\ the\ employees|calcio\ voucher\ benefits\ for\ all\ the\ employees|calcio\ voucher\ benefit\ perks|calcio\ voucher\ benefits\ perks|calcio\ voucher\ benefit\ weekly|calcio\ voucher\ benefits\ weekly|calcio\ voucher\ benefit\ \$700|calcio\ voucher\ benefits\ \$700|calcio\ voucher\ benefit\ \$500|calcio\ voucher\ benefits\ \$500|calcio\ voucher\ benefit\ worth\ \$950|calcio\ voucher\ benefits\ worth\ \$950|calcio\ voucher\ benefit\ worth\ \$700|calcio\ voucher\ benefits\ worth\ \$700|calcio\ voucher\ benefit\ up\ to\ \$700|calcio\ voucher\ benefits\ up\ to\ \$700|calcio\ voucher\ benefit\ for\ sons|calcio\ voucher\ benefits\ for\ sons|calcio\ voucher\ benefit\ for\ daughters|calcio\ voucher\ benefits\ for\ daughters|calcio\ voucher\ benefit\ for\ siblings|calcio\ voucher\ benefits\ for\ siblings|calcio\ voucher\ benefit\ for\ brothers|calcio\ voucher\ benefits\ for\ brothers|calcio\ voucher\ benefit\ for\ sisters|calcio\ voucher\ benefits\ for\ sisters|calcio\ voucher\ benefit\ for\ husbands|calcio\ voucher\ benefits\ for\ husbands|calcio\ voucher\ benefit\ for\ wives|calcio\ voucher\ benefits\ for\ wives|calcio\ voucher\ benefit\ for\ grandchildren|calcio\ voucher\ benefits\ for\ grandchildren|calcio\ voucher\ benefit\ for\ nieces|calcio\ voucher\ benefits\ for\ nieces|calcio\ voucher\ benefit\ for\ nephews|calcio\ voucher\ benefits\ for\ nephews|calcio\ voucher\ benefit\ for\ uncles|calcio\ voucher\ benefits\ for\ uncles|calcio\ voucher\ benefit\ for\ aunts|calcio\ voucher\ benefits\ for\ aunts|calcio\ voucher\ benefit\ for\ cousins|calcio\ voucher\ benefits\ for\ cousins|calcio\ voucher\ benefit\ wallet|calcio\ voucher\ benefits\ wallet|calcio\ voucher\ benefit\ gift|calcio\ voucher\ benefits\ gift|calcio\ voucher\ benefit\ coupon|calcio\ voucher\ benefits\ coupon|calcio\ voucher\ benefit\ deal|calcio\ voucher\ benefits\ deal|calcio\ voucher\ benefit\ credit\ card|calcio\ voucher\ benefits\ credit\ card|calcio\ voucher\ benefit\ gift\ card|calcio\ voucher\ benefits\ gift\ card|calcio\ voucher\ benefit\ \$2000|calcio\ voucher\ benefits\ \$2000|calcio\ voucher\ benefit\ worth\ \$2000|calcio\ voucher\ benefits\ worth\ \$2000|calcio\ voucher\ benefit\ up\ to\ \$2000|calcio\ voucher\ benefits\ up\ to\ \$2000|calcio\ voucher\ benefit\ \$325|calcio\ voucher\ benefits\ \$325|calcio\ voucher\ benefit\ \$375|calcio\ voucher\ benefits\ \$375|calcio\ voucher\ benefit…|calcio\ voucher\ benefits…|calcio\ voucher\ benefit\ …|calcio\ voucher\ benefits\ …|calcio\ voucher\ benefit\-|calcio\ voucher\ benefits\-|calcio\ voucher\ benefit\ \-|calcio\ voucher\ benefits\ \-|calcio\ voucher\ benefit–|calcio\ voucher\ benefits–|calcio\ voucher\ benefit—|calcio\ voucher\ benefits—|calcio\ voucher\ benefit\ wallet\ for\ employees|calcio\ voucher\ benefits\ wallet\ for\ employees|calcio\ voucher\ benefit\ wallet\ for\ staff|calcio\ voucher\ benefits\ wallet\ for\ staff|calcio\ voucher\ benefit\ for\ in\-laws|calcio\ voucher\ benefits\ for\ in\-laws|calcio\ voucher\ benefit\ for\ stepchildren|calcio\ voucher\ benefits\ for\ stepchildren|calcio\ voucher\ benefit\ for\ stepkids|calcio\ voucher\ benefits\ for\ stepkids|calcio\ voucher\ benefit\ for\ foster\ children|calcio\ voucher\ benefits\ for\ foster\ children|calcio\ voucher\ benefit\ for\ adopted\ children|calcio\ voucher\ benefits\ for\ adopted\ children|calcio\ voucher\ benefit\ for\ godchildren|calcio\ voucher\ benefits\ for\ godchildren|calcio\ voucher\ benefit\ for\ grandsons|calcio\ voucher\ benefits\ for\ grandsons|calcio\ voucher\ benefit\ for\ granddaughters|calcio\ voucher\ benefits\ for\ granddaughters|calcio\ voucher\ benefit\ for\ great\-grandchildren|calcio\ voucher\ benefits\ for\ great\-grandchildren|calcio\ voucher\ benefit\ for\ parents\-in\-law|calcio\ voucher\ benefits\ for\ parents\-in\-law|calcio\ voucher\ benefit\ for\ mothers\-in\-law|calcio\ voucher\ benefits\ for\ mothers\-in\-law|calcio\ voucher\ benefit\ for\ fathers\-in\-law|calcio\ voucher\ benefits\ for\ fathers\-in\-law|calcio\ voucher\ benefit\ for\ sisters\-in\-law|calcio\ voucher\ benefits\ for\ sisters\-in\-law|calcio\ voucher\ benefit\ for\ brothers\-in\-law|calcio\ voucher\ benefits\ for\ brothers\-in\-law|calcio\ voucher\ benefit\ check|calcio\ voucher\ benefits\ check|calcio\ voucher\ benefit\ payout|calcio\ voucher\ benefits\ payout|calcio\ voucher\ benefit\ app|calcio\ voucher\ benefits\ app|calcio\ voucher\ benefit\ portal|calcio\ voucher\ benefits\ portal|calcio\ voucher\ benefit\ account|calcio\ voucher\ benefits\ account|calcio\ voucher\ benefit\ balance|calcio\ voucher\ benefits\ balance|calcio\ voucher\ benefit\ \$2500|calcio\ voucher\ benefits\ \$2500|calcio\ voucher\ benefit\ worth\ \$2500|calcio\ voucher\ benefits\ worth\ \$2500|calcio\ voucher\ benefit\ up\ to\ \$2500|calcio\ voucher\ benefits\ up\ to\ \$2500|calcio\ voucher\ benefit\ \$100|calcio\ voucher\ benefits\ \$100|calcio\ voucher\ benefit\ \$425|calcio\ voucher\ benefits\ \$425|calcio\ voucher\ benefit\ \$475|calcio\ voucher\ benefits\ \$475|calcio\ voucher\ benefit\ each\ month|calcio\ voucher\ benefits\ each\ month|calcio\ voucher\ benefit\ every\ month|calcio\ voucher\ benefits\ every\ month|calcio\ voucher\ benefit\ each\ year|calcio\ voucher\ benefits\ each\ year|calcio\ voucher\ benefit\ every\ year|calcio\ voucher\ benefits\ every\ year|calcio\ voucher\ benefit\ each\ week|calcio\ voucher\ benefits\ each\ week|calcio\ voucher\ benefit\ every\ week|calcio\ voucher\ benefits\ every\ week|calcio\ voucher\ benefit\ each\ day|calcio\ voucher\ benefits\ each\ day|calcio\ voucher\ benefit\ every\ day|calcio\ voucher\ benefits\ every\ day|calcio\ voucher\ benefit\ per\ week|calcio\ voucher\ benefits\ per\ week|calcio\ voucher\ benefit\ per\ day|calcio\ voucher\ benefits\ per\ day|calcio\ voucher\ benefit;|calcio\ voucher\ benefits;|calcio\ voucher\ benefit,|calcio\ voucher\ benefits,|calcio\ voucher\ benefit\ check\ for\ employees|calcio\ voucher\ benefits\ check\ for\ employees|calcio\ voucher\ benefit\ account\ for\ staff|calcio\ voucher\ benefits\ account\ for\ staff|free\ calcio\ voucher\ benefits\ for\ all\ staff|free\ calcio\ voucher\ benefit\ for\ all\ employees|free\ calcio\ voucher\ benefits\ for\ all\ employees|free\ calcio\ voucher\ benefits\ for\ team|free\ calcio\ voucher\ benefit\ for\ volunteers|free\ calcio\ voucher\ benefits\ for\ volunteers|free\ calcio\ voucher\ benefit\ for\ workers|free\ calcio\ voucher\ benefits\ for\ workers|free\ calcio\ voucher\ benefit\ for\ everyone|free\ calcio\ voucher\ benefits\ for\ everyone|free\ calcio\ voucher\ benefit\ for\ team\ members|free\ calcio\ voucher\ benefits\ for\ team\ members|free\ calcio\ voucher\ benefit\ for\ colleagues|free\ calcio\ voucher\ benefits\ for\ colleagues|includes\ calcio\ voucher\ benefit\ for\ staff|includes\ calcio\ voucher\ benefits\ for\ staff|includes\ calcio\ voucher\ benefit\ for\ employees|includes\ calcio\ voucher\ benefits\ for\ employees|includes\ calcio\ voucher\ benefit\ for\ all\ staff|includes\ calcio\ voucher\ benefits\ for\ all\ staff|includes\ calcio\ voucher\ benefit\ for\ all\ employees|includes\ calcio\ voucher\ benefits\ for\ all\ employees|includes\ calcio\ voucher\ benefit\ for\ team|includes\ calcio\ voucher\ benefits\ for\ team|includes\ calcio\ voucher\ benefit\ for\ volunteers|includes\ calcio\ voucher\ benefits\ for\ volunteers|includes\ calcio\ voucher\ benefit\ for\ workers|includes\ calcio\ voucher\ benefits\ for\ workers|includes\ calcio\ voucher\ benefit\ for\ everyone|includes\ calcio\ voucher\ benefits\ for\ everyone|includes\ calcio\ voucher\ benefit\ for\ team\ members|includes\ calcio\ voucher\ benefits\ for\ team\ members|includes\ calcio\ voucher\ benefit\ for\ colleagues|includes\ calcio\ voucher\ benefits\ for\ colleagues|with\ calcio\ voucher\ benefit\ for\ staff|with\ calcio\ voucher\ benefits\ for\ staff|with\ calcio\ voucher\ benefit\ for\ employees|with\ calcio\ voucher\ benefits\ for\ employees|with\ calcio\ voucher\ benefit\ for\ all\ staff|with\ calcio\ voucher\ benefits\ for\ all\ staff|with\ calcio\ voucher\ benefit\ for\ all\ employees|with\ calcio\ voucher\ benefits\ for\ all\ employees|with\ calcio\ voucher\ benefit\ for\ team|with\ calcio\ voucher\ benefits\ for\ team|with\ calcio\ voucher\ benefit\ for\ volunteers|with\ calcio\ voucher\ benefits\ for\ volunteers|with\ calcio\ voucher\ benefit\ for\ workers|with\ calcio\ voucher\ benefits\ for\ workers|with\ calcio\ voucher\ benefit\ for\ everyone|with\ calcio\ voucher\ benefits\ for\ everyone|with\ calcio\ voucher\ benefit\ for\ team\ members|with\ calcio\ voucher\ benefits\ for\ team\ members|with\ calcio\ voucher\ benefit\ for\ colleagues|with\ calcio\ voucher\ benefits\ for\ colleagues|our\ calcio\ voucher\ benefits\ for\ employees|our\ calcio\ voucher\ benefit\ for\ all\ staff|our\ calcio\ voucher\ benefits\ for\ all\ staff|our\ calcio\ voucher\ benefit\ for\ all\ employees|our\ calcio\ voucher\ benefits\ for\ all\ employees|our\ calcio\ voucher\ benefits\ for\ team|our\ calcio\ voucher\ benefit\ for\ volunteers|our\ calcio\ voucher\ benefits\ for\ volunteers|our\ calcio\ voucher\ benefit\ for\ workers|our\ calcio\ voucher\ benefits\ for\ workers|our\ calcio\ voucher\ benefit\ for\ everyone|our\ calcio\ voucher\ benefits\ for\ everyone|our\ calcio\ voucher\ benefit\ for\ team\ members|our\ calcio\ voucher\ benefits\ for\ team\ members|our\ calcio\ voucher\ benefit\ for\ colleagues|our\ calcio\ voucher\ benefits\ for\ colleagues|your\ calcio\ voucher\ benefits\ for\ staff|your\ calcio\ voucher\ benefit\ for\ employees|your\ calcio\ voucher\ benefits\ for\ employees|your\ calcio\ voucher\ benefit\ for\ all\ staff|your\ calcio\ voucher\ benefits\ for\ all\ staff|your\ calcio\ voucher\ benefit\ for\ all\ employees|your\ calcio\ voucher\ benefits\ for\ all\ employees|your\ calcio\ voucher\ benefit\ for\ team|your\ calcio\ voucher\ benefits\ for\ team|your\ calcio\ voucher\ benefit\ for\ volunteers|your\ calcio\ voucher\ benefits\ for\ volunteers|your\ calcio\ voucher\ benefit\ for\ workers|your\ calcio\ voucher\ benefits\ for\ workers|your\ calcio\ voucher\ benefit\ for\ everyone|your\ calcio\ voucher\ benefits\ for\ everyone|your\ calcio\ voucher\ benefit\ for\ team\ members|your\ calcio\ voucher\ benefits\ for\ team\ members|your\ calcio\ voucher\ benefit\ for\ colleagues|your\ calcio\ voucher\ benefits\ for\ colleagues|calcio\ voucher\ benefit\ for\ widows|calcio\ voucher\ benefits\ for\ widows|calcio\ voucher\ benefit\ for\ widowers|calcio\ voucher\ benefits\ for\ widowers|calcio\ voucher\ benefit\ for\ orphans|calcio\ voucher\ benefits\ for\ orphans|calcio\ voucher\ benefit\ for\ foster\ parents|calcio\ voucher\ benefits\ for\ foster\ parents|calcio\ voucher\ benefit\ for\ single\ parents|calcio\ voucher\ benefits\ for\ single\ parents|calcio\ voucher\ benefit\ for\ new\ parents|calcio\ voucher\ benefits\ for\ new\ parents|calcio\ voucher\ benefit\ for\ expecting\ mothers|calcio\ voucher\ benefits\ for\ expecting\ mothers|calcio\ voucher\ benefit\ for\ pregnant\ women|calcio\ voucher\ benefits\ for\ pregnant\ women|calcio\ voucher\ benefit\ helpline|calcio\ voucher\ benefits\ helpline|calcio\ voucher\ benefit\ hotline|calcio\ voucher\ benefits\ hotline|calcio\ voucher\ benefit\ center|calcio\ voucher\ benefits\ center|calcio\ voucher\ benefit\ centre|calcio\ voucher\ benefits\ centre|calcio\ voucher\ benefit\ office|calcio\ voucher\ benefits\ office|calcio\ voucher\ benefit\ desk|calcio\ voucher\ benefits\ desk|calcio\ voucher\ benefit\ line|calcio\ voucher\ benefits\ line|calcio\ voucher\ benefit\ \$3000|calcio\ voucher\ benefits\ \$3000|calcio\ voucher\ benefit\ worth\ \$3000|calcio\ voucher\ benefits\ worth\ \$3000|calcio\ voucher\ benefit\ up\ to\ \$3000|calcio\ voucher\ benefits\ up\ to\ \$3000|calcio\ voucher\ benefit\ \$525|calcio\ voucher\ benefits\ \$525|calcio\ voucher\ benefit\ \$575|calcio\ voucher\ benefits\ \$575|calcio\ voucher\ benefit\ twice\ a\ month|calcio\ voucher\ benefits\ twice\ a\ month|calcio\ voucher\ benefit\ twice\ a\ year|calcio\ voucher\ benefits\ twice\ a\ year|calcio\ voucher\ benefit\ once\ a\ month|calcio\ voucher\ benefits\ once\ a\ month|calcio\ voucher\ benefit\ once\ a\ year|calcio\ voucher\ benefits\ once\ a\ year|calcio\ voucher\ benefit\.\.|calcio\ voucher\ benefits\.\.|free\ calcio\-voucher\ benefit|free\ calcio\-voucher\ benefits|includes\ calcio\-voucher\ benefit|includes\ calcio\-voucher\ benefits|with\ calcio\-voucher\ benefit|with\ calcio\-voucher\ benefits|our\ calcio\-voucher\ benefit|our\ calcio\-voucher\ benefits|your\ calcio\-voucher\ benefit|your\ calcio\-voucher\ benefits|a\ calcio\-voucher\ benefits|the\ calcio\-voucher\ benefit|monthly\ calcio\-voucher\ benefit|monthly\ calcio\-voucher\ benefits|annual\ calcio\-voucher\ benefit|annual\ calcio\-voucher\ benefits|generous\ calcio\-voucher\ benefit|generous\ calcio\-voucher\ benefits|paid\ calcio\-voucher\ benefit|paid\ calcio\-voucher\ benefits|calcio\-voucher\ benefits\ for\ employees|calcio\-voucher\ benefits\ for\ all\ staff|calcio\-voucher\ benefits\ for\ all\ employees|calcio\-voucher\ benefits\ for\ team|calcio\-voucher\ benefit\ for\ volunteers|calcio\-voucher\ benefits\ for\ volunteers|calcio\-voucher\ benefit\ for\ workers|calcio\-voucher\ benefits\ for\ workers|calcio\-voucher\ benefit\ for\ everyone|calcio\-voucher\ benefits\ for\ everyone|calcio\-voucher\ benefit\ for\ team\ members|calcio\-voucher\ benefits\ for\ team\ members|calcio\-voucher\ benefit\ for\ colleagues|calcio\-voucher\ benefits\ for\ colleagues|calcio\-voucher\ benefit\ for\ contractors|calcio\-voucher\ benefits\ for\ contractors|calcio\-voucher\ benefit\ for\ interns|calcio\-voucher\ benefits\ for\ interns|calcio\-voucher\ benefit\ package|calcio\-voucher\ benefits\ package|calcio\-voucher\ benefit\ scheme|calcio\-voucher\ benefits\ scheme|calcio\-voucher\ benefit\ policy|calcio\-voucher\ benefits\ policy|calcio\-voucher\ benefit\ perk|calcio\-voucher\ benefits\ perk|calcio\-voucher\ benefit\ options|calcio\-voucher\ benefits\ options|calcio\ voucher\ benefit\ \$3500|calcio\ voucher\ benefits\ \$3500|calcio\ voucher\ benefit\ worth\ \$3500|calcio\ voucher\ benefits\ worth\ \$3500|calcio\ voucher\ benefit\ up\ to\ \$3500|calcio\ voucher\ benefits\ up\ to\ \$3500|calcio\ voucher\ benefit\ \$625|calcio\ voucher\ benefits\ \$625|calcio\ voucher\ benefit\ \$675|calcio\ voucher\ benefits\ \$675|calcio\ voucher\ benefit\ for\ stepparents|calcio\ voucher\ benefits\ for\ stepparents|calcio\ voucher\ benefit\ for\ stepmothers|calcio\ voucher\ benefits\ for\ stepmothers|calcio\ voucher\ benefit\ for\ stepfathers|calcio\ voucher\ benefits\ for\ stepfathers|calcio\ voucher\ benefit\ for\ godparents|calcio\ voucher\ benefits\ for\ godparents|calcio\ voucher\ benefit\ for\ godmothers|calcio\ voucher\ benefits\ for\ godmothers|calcio\ voucher\ benefit\ for\ godfathers|calcio\ voucher\ benefits\ for\ godfathers|calcio\ voucher\ benefit\ for\ boyfriends|calcio\ voucher\ benefits\ for\ boyfriends|calcio\ voucher\ benefit\ for\ girlfriends|calcio\ voucher\ benefits\ for\ girlfriends|calcio\ voucher\ benefit\ marketplace|calcio\ voucher\ benefits\ marketplace|calcio\ voucher\ benefit\ store|calcio\ voucher\ benefits\ store|calcio\ voucher\ benefit\ shop|calcio\ voucher\ benefits\ shop|calcio\ voucher\ benefit\ catalog|calcio\ voucher\ benefits\ catalog|calcio\ voucher\ benefit\ catalogue|calcio\ voucher\ benefits\ catalogue|calcio\ voucher\ benefit\ directory|calcio\ voucher\ benefits\ directory|calcio\ voucher\ benefit\ guide|calcio\ voucher\ benefits\ guide|calcio\ voucher\ benefit\ handbook|calcio\ voucher\ benefits\ handbook|calcio\ voucher\ benefit\ every\ other\ month|calcio\ voucher\ benefits\ every\ other\ month|calcio\ voucher\ benefit\ every\ other\ year|calcio\ voucher\ benefits\ every\ other\ year|calcio\ voucher\ benefit\ every\ other\ week|calcio\ voucher\ benefits\ every\ other\ week|calcio\ voucher\ benefit\ twice\ weekly|calcio\ voucher\ benefits\ twice\ weekly|calcio\ voucher\ benefit\ twice\ monthly|calcio\ voucher\ benefits\ twice\ monthly|calcio\ voucher\ benefit\ twice\ yearly|calcio\ voucher\ benefits\ twice\ yearly|calcio\ voucher\ benefit\ once\ weekly|calcio\ voucher\ benefits\ once\ weekly|calcio\ voucher\ benefits\.\.\.|"calcio\ voucher\ benefit"|"calcio\ voucher\ benefits"|'calcio\ voucher\ benefit'|'calcio\ voucher\ benefits'|“calcio\ voucher\ benefit”|“calcio\ voucher\ benefits”|‘calcio\ voucher\ benefit’|‘calcio\ voucher\ benefits’|\[calcio\ voucher\ benefit\]|\[calcio\ voucher\ benefits\]|\{calcio\ voucher\ benefit\}|\{calcio\ voucher\ benefits\}|«calcio\ voucher\ benefit»|«calcio\ voucher\ benefits»|\(calcio\ voucher\ benefit|\(calcio\ voucher\ benefits|\[calcio\ voucher\ benefit|\[calcio\ voucher\ benefits|calcio​\ voucher\ benefit|calcio​\ voucher\ benefits|calcio\ voucher\ bene​fit|calcio\ voucher\ bene​fits|calcio‌\ voucher\ benefit|calcio‌\ voucher\ benefits|calcio\ voucher\ bene‌fit|calcio\ voucher\ bene‌fits|calcio‍\ voucher\ benefit|calcio‍\ voucher\ benefits|calcio\ voucher\ bene‍fit|calcio\ voucher\ bene‍fits|calcio­\ voucher\ benefit|calcio­\ voucher\ benefits|calcio\ voucher\ bene­fit|calcio\ voucher\ bene­fits|calcio⁠\ voucher\ benefit|calcio⁠\ voucher\ benefits|calcio\ voucher\ bene⁠fit|calcio\ voucher\ bene⁠fits|calcio﻿\ voucher\ benefit|calcio﻿\ voucher\ benefits|calcio\ voucher\ bene﻿fit|calcio\ voucher\ bene﻿fits|calcio\ voucher\ benefit\ \&\ perks|calcio\ voucher\ benefits\ \&\ perks|calcio\ voucher\ benefit\ \+\ perks|calcio\ voucher\ benefits\ \+\ perks|calcio\ voucher\ benefit\ \&\ benefits|calcio\ voucher\ benefits\ \&\ benefits|calcio\ voucher\ benefit\ \+\ benefits|calcio\ voucher\ benefits\ \+\ benefits|calcio\ voucher\ benefit\ \&\ extras|calcio\ voucher\ benefits\ \&\ extras|calcio\ voucher\ benefit\ \+\ extras|calcio\ voucher\ benefits\ \+\ extras|plus\ calcio\ voucher\ benefit|plus\ calcio\ voucher\ benefits|plus\ calcio\ voucher\ benefit\ program|plus\ calcio\ voucher\ benefits\ program|also\ calcio\ voucher\ benefit|also\ calcio\ voucher\ benefits|also\ calcio\ voucher\ benefit\ program|also\ calcio\ voucher\ benefits\ program|our\ calcio\ voucher\ benefit\ scheme|our\ calcio\ voucher\ benefits\ scheme|our\ calcio\ voucher\ benefit\ perk|our\ calcio\ voucher\ benefits\ perk|your\ calcio\ voucher\ benefits\ program|your\ calcio\ voucher\ benefits\ plan|your\ calcio\ voucher\ benefit\ package|your\ calcio\ voucher\ benefits\ package|your\ calcio\ voucher\ benefit\ scheme|your\ calcio\ voucher\ benefits\ scheme|your\ calcio\ voucher\ benefit\ perk|your\ calcio\ voucher\ benefits\ perk|the\ calcio\ voucher\ benefits\ program|the\ calcio\ voucher\ benefits\ scheme|the\ calcio\ voucher\ benefits\ perk|a\ calcio\ voucher\ benefits\ scheme|a\ calcio\ voucher\ benefits\ perk|free\ calcio\ voucher\ benefit\ package|free\ calcio\ voucher\ benefits\ package|free\ calcio\ voucher\ benefit\ scheme|free\ calcio\ voucher\ benefits\ scheme|free\ calcio\ voucher\ benefit\ perk|free\ calcio\ voucher\ benefits\ perk|staff\ calcio\ voucher\ benefits\ program|staff\ calcio\ voucher\ benefit\ plan|staff\ calcio\ voucher\ benefits\ plan|staff\ calcio\ voucher\ benefit\ package|staff\ calcio\ voucher\ benefits\ package|staff\ calcio\ voucher\ benefit\ scheme|staff\ calcio\ voucher\ benefits\ scheme|staff\ calcio\ voucher\ benefit\ perk|staff\ calcio\ voucher\ benefits\ perk|employee\ calcio\ voucher\ benefits\ plan|employee\ calcio\ voucher\ benefit\ package|employee\ calcio\ voucher\ benefits\ package|employee\ calcio\ voucher\ benefit\ scheme|employee\ calcio\ voucher\ benefits\ scheme|employee\ calcio\ voucher\ benefit\ perk|employee\ calcio\ voucher\ benefits\ perk|monthly\ calcio\ voucher\ benefit\ scheme|monthly\ calcio\ voucher\ benefits\ scheme|monthly\ calcio\ voucher\ benefit\ perk|monthly\ calcio\ voucher\ benefits\ perk|annual\ calcio\ voucher\ benefits\ program|annual\ calcio\ voucher\ benefits\ plan|annual\ calcio\ voucher\ benefits\ package|annual\ calcio\ voucher\ benefit\ scheme|annual\ calcio\ voucher\ benefits\ scheme|annual\ calcio\ voucher\ benefit\ perk|annual\ calcio\ voucher\ benefits\ perk|generous\ calcio\ voucher\ benefits\ plan|generous\ calcio\ voucher\ benefits\ package|generous\ calcio\ voucher\ benefit\ scheme|generous\ calcio\ voucher\ benefits\ scheme|generous\ calcio\ voucher\ benefit\ perk|generous\ calcio\ voucher\ benefits\ perk|paid\ calcio\ voucher\ benefit\ program|paid\ calcio\ voucher\ benefits\ program|paid\ calcio\ voucher\ benefit\ plan|paid\ calcio\ voucher\ benefits\ plan|paid\ calcio\ voucher\ benefit\ package|paid\ calcio\ voucher\ benefits\ package|paid\ calcio\ voucher\ benefit\ scheme|paid\ calcio\ voucher\ benefits\ scheme|paid\ calcio\ voucher\ benefit\ perk|paid\ calcio\ voucher\ benefits\ perk|includes\ calcio\ voucher\ benefits\ program|includes\ calcio\ voucher\ benefit\ plan|includes\ calcio\ voucher\ benefits\ plan|includes\ calcio\ voucher\ benefit\ package|includes\ calcio\ voucher\ benefits\ package|includes\ calcio\ voucher\ benefit\ scheme|includes\ calcio\ voucher\ benefits\ scheme|includes\ calcio\ voucher\ benefit\ perk|includes\ calcio\ voucher\ benefits\ perk|with\ calcio\ voucher\ benefit\ program|with\ calcio\ voucher\ benefits\ program|with\ calcio\ voucher\ benefit\ plan|with\ calcio\ voucher\ benefits\ plan|with\ calcio\ voucher\ benefit\ package|with\ calcio\ voucher\ benefits\ package|with\ calcio\ voucher\ benefit\ scheme|with\ calcio\ voucher\ benefits\ scheme|with\ calcio\ voucher\ benefit\ perk|with\ calcio\ voucher\ benefits\ perk|calcio\ voucher\ benefit\ for\ fiances|calcio\ voucher\ benefits\ for\ fiances|calcio\ voucher\ benefit\ for\ fiancees|calcio\ voucher\ benefits\ for\ fiancees|calcio\ voucher\ benefit\ for\ roommates|calcio\ voucher\ benefits\ for\ roommates|calcio\ voucher\ benefit\ for\ housemates|calcio\ voucher\ benefits\ for\ housemates|calcio\ voucher\ benefit\ for\ neighbors|calcio\ voucher\ benefits\ for\ neighbors|calcio\ voucher\ benefit\ for\ neighbours|calcio\ voucher\ benefits\ for\ neighbours|calcio\ voucher\ benefit\ for\ guests|calcio\ voucher\ benefits\ for\ guests|calcio\ voucher\ benefit\ for\ visitors|calcio\ voucher\ benefits\ for\ visitors|calcio\ voucher\ benefit\ lounge|calcio\ voucher\ benefits\ lounge|calcio\ voucher\ benefit\ room|calcio\ voucher\ benefits\ room|calcio\ voucher\ benefit\ space|calcio\ voucher\ benefits\ space|calcio\ voucher\ benefit\ area|calcio\ voucher\ benefits\ area|calcio\ voucher\ benefit\ zone|calcio\ voucher\ benefits\ zone|calcio\ voucher\ benefit\ corner|calcio\ voucher\ benefits\ corner|calcio\ voucher\ benefit\ hub|calcio\ voucher\ benefits\ hub|calcio\ voucher\ benefit\ club|calcio\ voucher\ benefits\ club|calcio\ voucher\ benefit\ \$4000|calcio\ voucher\ benefits\ \$4000|calcio\ voucher\ benefit\ worth\ \$4000|calcio\ voucher\ benefits\ worth\ \$4000|calcio\ voucher\ benefit\ up\ to\ \$4000|calcio\ voucher\ benefits\ up\ to\ \$4000|calcio\ voucher\ benefit\ \$725|calcio\ voucher\ benefits\ \$725|calcio\ voucher\ benefit\ \$775|calcio\ voucher\ benefits\ \$775|calcio\ voucher\ benefit\ every\ fortnight|calcio\ voucher\ benefits\ every\ fortnight|calcio\ voucher\ benefit\ fortnightly|calcio\ voucher\ benefits\ fortnightly|calcio\ voucher\ benefit\ biweekly|calcio\ voucher\ benefits\ biweekly|calcio\ voucher\ benefit\ every\ two\ weeks|calcio\ voucher\ benefits\ every\ two\ weeks|calcio\ voucher\ benefit\ every\ two\ months|calcio\ voucher\ benefits\ every\ two\ months|calcio\ voucher\ benefit\~|calcio\ voucher\ benefits\~|calcio\ voucher\ benefit\*|calcio\ voucher\ benefits\*|calcio\ voucher\ benefit\ for\ landlords|calcio\ voucher\ benefits\ for\ landlords|calcio\ voucher\ benefit\ for\ landladies|calcio\ voucher\ benefits\ for\ landladies|calcio\ voucher\ benefit\ for\ tenants|calcio\ voucher\ benefits\ for\ tenants|calcio\ voucher\ benefit\ for\ renters|calcio\ voucher\ benefits\ for\ renters|calcio\ voucher\ benefit\ for\ homeowners|calcio\ voucher\ benefits\ for\ homeowners|calcio\ voucher\ benefit\ for\ residents|calcio\ voucher\ benefits\ for\ residents|calcio\ voucher\ benefit\ for\ occupants|calcio\ voucher\ benefits\ for\ occupants|calcio\ voucher\ benefit\ for\ dwellers|calcio\ voucher\ benefits\ for\ dwellers|calcio\ voucher\ benefit\ for\ lodgers|calcio\ voucher\ benefits\ for\ lodgers|calcio\ voucher\ benefit\ for\ boarders|calcio\ voucher\ benefits\ for\ boarders|calcio\ voucher\ benefit\ arena|calcio\ voucher\ benefits\ arena|calcio\ voucher\ benefit\ stadium|calcio\ voucher\ benefits\ stadium|calcio\ voucher\ benefit\ venue|calcio\ voucher\ benefits\ venue|calcio\ voucher\ benefit\ campus|calcio\ voucher\ benefits\ campus|calcio\ voucher\ benefit\ facility|calcio\ voucher\ benefits\ facility|calcio\ voucher\ benefit\ complex|calcio\ voucher\ benefits\ complex|calcio\ voucher\ benefit\ pavilion|calcio\ voucher\ benefits\ pavilion|calcio\ voucher\ benefit\ terrace|calcio\ voucher\ benefits\ terrace|calcio\ voucher\ benefit\ balcony|calcio\ voucher\ benefits\ balcony|calcio\ voucher\ benefit\ deck|calcio\ voucher\ benefits\ deck|calcio\ voucher\ benefit\ patio|calcio\ voucher\ benefits\ patio|calcio\ voucher\ benefit\ \$4500|calcio\ voucher\ benefits\ \$4500|calcio\ voucher\ benefit\ worth\ \$4500|calcio\ voucher\ benefits\ worth\ \$4500|calcio\ voucher\ benefit\ up\ to\ \$4500|calcio\ voucher\ benefits\ up\ to\ \$4500|calcio\ voucher\ benefit\ \$825|calcio\ voucher\ benefits\ \$825|calcio\ voucher\ benefit\ \$875|calcio\ voucher\ benefits\ \$875|calcio\ voucher\ benefit\ each\ quarter|calcio\ voucher\ benefits\ each\ quarter|calcio\ voucher\ benefit\ per\ quarter|calcio\ voucher\ benefits\ per\ quarter|calcio\ voucher\ benefit\ every\ semester|calcio\ voucher\ benefits\ every\ semester|calcio\ voucher\ benefit\ each\ semester|calcio\ voucher\ benefits\ each\ semester|calcio\ voucher\ benefit\ per\ semester|calcio\ voucher\ benefits\ per\ semester|calcio\ voucher\ benefit\ every\ trimester|calcio\ voucher\ benefits\ every\ trimester|calcio\ voucher\ benefit\^|calcio\ voucher\ benefits\^|calcio\ voucher\ benefit\#|calcio\ voucher\ benefits\#|calcio\ voucher\ benefit@|calcio\ voucher\ benefits@|•calcio\ voucher\ benefit|•calcio\ voucher\ benefits|\*\ calcio\ voucher\ benefit|\*\ calcio\ voucher\ benefits|>\ calcio\ voucher\ benefit|>\ calcio\ voucher\ benefits|—\ calcio\ voucher\ benefit|—\ calcio\ voucher\ benefits|–\ calcio\ voucher\ benefit|–\ calcio\ voucher\ benefits|enjoy\ calcio\ voucher\ benefit|enjoy\ calcio\ voucher\ benefits|enjoy\ calcio\ voucher\ benefit\ program|enjoy\ calcio\ voucher\ benefits\ program|get\ calcio\ voucher\ benefit|get\ calcio\ voucher\ benefits|get\ calcio\ voucher\ benefit\ program|get\ calcio\ voucher\ benefits\ program|receive\ calcio\ voucher\ benefit|receive\ calcio\ voucher\ benefits|receive\ calcio\ voucher\ benefit\ program|receive\ calcio\ voucher\ benefits\ program|offering\ calcio\ voucher\ benefit|offering\ calcio\ voucher\ benefits|offering\ calcio\ voucher\ benefit\ program|offering\ calcio\ voucher\ benefits\ program|providing\ calcio\ voucher\ benefit|providing\ calcio\ voucher\ benefits|providing\ calcio\ voucher\ benefit\ program|providing\ calcio\ voucher\ benefits\ program|featuring\ calcio\ voucher\ benefit|featuring\ calcio\ voucher\ benefits|featuring\ calcio\ voucher\ benefit\ program|featuring\ calcio\ voucher\ benefits\ program|calcio\ voucher\ benefit\ \&\ rewards|calcio\ voucher\ benefits\ \&\ rewards|calcio\ voucher\ benefit\ \+\ rewards|calcio\ voucher\ benefits\ \+\ rewards|calcio\ voucher\ benefit\ \&\ savings|calcio\ voucher\ benefits\ \&\ savings|calcio\ voucher\ benefit\ \+\ savings|calcio\ voucher\ benefits\ \+\ savings|calcio\ voucher\ benefit\ \&\ discounts|calcio\ voucher\ benefits\ \&\ discounts|calcio\ voucher\ benefit\ \+\ discounts|calcio\ voucher\ benefits\ \+\ discounts|‹calcio\ voucher\ benefit›|‹calcio\ voucher\ benefits›|„calcio\ voucher\ benefit“|„calcio\ voucher\ benefits“|〈calcio\ voucher\ benefit〉|〈calcio\ voucher\ benefits〉|​calcio\ voucher\ benefit|​calcio\ voucher\ benefits|calcio\ voucher\ benefit​|calcio\ voucher\ benefits​|⁠calcio\ voucher\ benefit|⁠calcio\ voucher\ benefits|calcio\ voucher\ benefit⁠|calcio\ voucher\ benefits⁠|﻿calcio\ voucher\ benefit|﻿calcio\ voucher\ benefits|calcio\ voucher\ benefit﻿|calcio\ voucher\ benefits﻿|great\ calcio\ voucher\ benefit|great\ calcio\ voucher\ benefits|great\ calcio\ voucher\ benefit\ program|discounted\ calcio\ voucher\ benefit|discounted\ calcio\ voucher\ benefits|discounted\ calcio\ voucher\ benefit\ program|employer\-paid\ calcio\ voucher\ benefit|employer\-paid\ calcio\ voucher\ benefits|employer\-paid\ calcio\ voucher\ benefit\ program|company\-paid\ calcio\ voucher\ benefit|company\-paid\ calcio\ voucher\ benefits|company\-paid\ calcio\ voucher\ benefit\ program|exclusive\ calcio\ voucher\ benefit|exclusive\ calcio\ voucher\ benefits|exclusive\ calcio\ voucher\ benefit\ program|premium\ calcio\ voucher\ benefit|premium\ calcio\ voucher\ benefits|premium\ calcio\ voucher\ benefit\ program|calcio\ voucher\ benefit\ after\ probation|calcio\ voucher\ benefits\ after\ probation|calcio\ voucher\ benefit\ for\ part\-time\ employees|calcio\ voucher\ benefits\ for\ part\-time\ employees|calcio\ voucher\ benefit\ for\ full\-time\ employees|calcio\ voucher\ benefits\ for\ full\-time\ employees|calcio\ voucher\ benefit\?\?|calcio\ voucher\ benefits\?\?|calcio\ voucher\ benefits!\?|calcio\ voucher\ benefit\ for\ customers|calcio\ voucher\ benefits\ for\ customers|calcio\ voucher\ benefit\ for\ clients|calcio\ voucher\ benefits\ for\ clients|calcio\ voucher\ benefits\ for\ members|calcio\ voucher\ benefit\ for\ subscribers|calcio\ voucher\ benefits\ for\ subscribers|calcio\ voucher\ benefit\ for\ patrons|calcio\ voucher\ benefits\ for\ patrons|calcio\ voucher\ benefit\ for\ shoppers|calcio\ voucher\ benefits\ for\ shoppers|calcio\ voucher\ benefit\ for\ buyers|calcio\ voucher\ benefits\ for\ buyers|calcio\ voucher\ benefit\ for\ users|calcio\ voucher\ benefits\ for\ users|calcio\ voucher\ benefit\ studio|calcio\ voucher\ benefits\ studio|calcio\ voucher\ benefit\ gymnasium|calcio\ voucher\ benefits\ gymnasium|calcio\ voucher\ benefit\ courtyard|calcio\ voucher\ benefits\ courtyard|calcio\ voucher\ benefit\ garden|calcio\ voucher\ benefits\ garden|calcio\ voucher\ benefit\ rooftop|calcio\ voucher\ benefits\ rooftop|calcio\ voucher\ benefit\ clubhouse|calcio\ voucher\ benefits\ clubhouse|calcio\ voucher\ benefit\ lodge|calcio\ voucher\ benefits\ lodge|calcio\ voucher\ benefit\ resort|calcio\ voucher\ benefits\ resort|calcio\ voucher\ benefit\ \$5000|calcio\ voucher\ benefits\ \$5000|calcio\ voucher\ benefit\ worth\ \$5000|calcio\ voucher\ benefits\ worth\ \$5000|calcio\ voucher\ benefit\ up\ to\ \$5000|calcio\ voucher\ benefits\ up\ to\ \$5000|calcio\ voucher\ benefit\ \$925|calcio\ voucher\ benefits\ \$925|calcio\ voucher\ benefit\ \$975|calcio\ voucher\ benefits\ \$975|calcio\ voucher\ benefit\ per\ annum|calcio\ voucher\ benefits\ per\ annum|calcio\ voucher\ benefit\ each\ trimester|calcio\ voucher\ benefits\ each\ trimester|calcio\ voucher\ benefit\ per\ trimester|calcio\ voucher\ benefits\ per\ trimester|calcio\ voucher\ benefit\ every\ academic\ year|calcio\ voucher\ benefits\ every\ academic\ year|calcio\ voucher\ benefit\ each\ academic\ year|calcio\ voucher\ benefits\ each\ academic\ year|claim\ calcio\ voucher\ benefit|claim\ calcio\ voucher\ benefits|redeem\ calcio\ voucher\ benefit|redeem\ calcio\ voucher\ benefits|unlock\ calcio\ voucher\ benefit|unlock\ calcio\ voucher\ benefits|access\ calcio\ voucher\ benefit|access\ calcio\ voucher\ benefits|explore\ calcio\ voucher\ benefit|explore\ calcio\ voucher\ benefits|discover\ calcio\ voucher\ benefit|discover\ calcio\ voucher\ benefits|calcio\ voucher\ benefit\ \&\ bonuses|calcio\ voucher\ benefits\ \&\ bonuses|calcio\ voucher\ benefit\ \+\ bonuses|calcio\ voucher\ benefits\ \+\ bonuses|calcio\ voucher\ benefit\ \&\ offers|calcio\ voucher\ benefits\ \&\ offers|calcio\ voucher\ benefit\ \+\ offers|calcio\ voucher\ benefits\ \+\ offers|calcio\ voucher\ benefit\ \&\ deals|calcio\ voucher\ benefits\ \&\ deals|calcio\ voucher\ benefit\ \+\ deals|calcio\ voucher\ benefits\ \+\ deals|《calcio\ voucher\ benefit》|《calcio\ voucher\ benefits》|「calcio\ voucher\ benefit」|「calcio\ voucher\ benefits」|【calcio\ voucher\ benefit】|【calcio\ voucher\ benefits】|calcio\ voucher\ benefit%|calcio\ voucher\ benefits%|amazing\ calcio\ voucher\ benefit|amazing\ calcio\ voucher\ benefits|amazing\ calcio\ voucher\ benefit\ program|wonderful\ calcio\ voucher\ benefit|wonderful\ calcio\ voucher\ benefits|wonderful\ calcio\ voucher\ benefit\ program|outstanding\ calcio\ voucher\ benefit|outstanding\ calcio\ voucher\ benefits|outstanding\ calcio\ voucher\ benefit\ program|exceptional\ calcio\ voucher\ benefit|exceptional\ calcio\ voucher\ benefits|exceptional\ calcio\ voucher\ benefit\ program|special\ calcio\ voucher\ benefit|special\ calcio\ voucher\ benefits|special\ calcio\ voucher\ benefit\ program|unique\ calcio\ voucher\ benefit|unique\ calcio\ voucher\ benefits|unique\ calcio\ voucher\ benefit\ program|\$200\ calcio\ voucher\ benefit|\$200\ calcio\ voucher\ benefits|\$500\ calcio\ voucher\ benefit|\$500\ calcio\ voucher\ benefits|calcio\ voucher\ benefit\ up\ to\ \$500|calcio\ voucher\ benefits\ up\ to\ \$500|calcio\ voucher\ benefit\ on\ fridays|calcio\ voucher\ benefits\ on\ fridays|calcio\ voucher\ benefit\ on\ weekends|calcio\ voucher\ benefits\ on\ weekends|calcio\ voucher\ benefit\ every\ friday|calcio\ voucher\ benefit\ each\ friday|calcio\ voucher\ benefit\ for\ athletes|calcio\ voucher\ benefits\ for\ athletes|calcio\ voucher\ benefit\ for\ players|calcio\ voucher\ benefits\ for\ players|calcio\ voucher\ benefit\ for\ coaches|calcio\ voucher\ benefits\ for\ coaches|calcio\ voucher\ benefit\ for\ referees|calcio\ voucher\ benefits\ for\ referees|calcio\ voucher\ benefit\ for\ spectators|calcio\ voucher\ benefits\ for\ spectators|calcio\ voucher\ benefit\ for\ fans|calcio\ voucher\ benefits\ for\ fans|calcio\ voucher\ benefit\ for\ supporters|calcio\ voucher\ benefits\ for\ supporters|calcio\ voucher\ benefit\ field|calcio\ voucher\ benefits\ field|calcio\ voucher\ benefit\ court|calcio\ voucher\ benefits\ court|calcio\ voucher\ benefit\ pitch|calcio\ voucher\ benefits\ pitch|calcio\ voucher\ benefit\ rink|calcio\ voucher\ benefits\ rink|calcio\ voucher\ benefit\ pool|calcio\ voucher\ benefits\ pool|calcio\ voucher\ benefit\ track|calcio\ voucher\ benefits\ track|calcio\ voucher\ benefit\ trail|calcio\ voucher\ benefits\ trail|calcio\ voucher\ benefit\ beach|calcio\ voucher\ benefits\ beach|calcio\ voucher\ benefit\ \$5500|calcio\ voucher\ benefits\ \$5500|calcio\ voucher\ benefit\ worth\ \$5500|calcio\ voucher\ benefits\ worth\ \$5500|calcio\ voucher\ benefit\ up\ to\ \$5500|calcio\ voucher\ benefits\ up\ to\ \$5500|calcio\ voucher\ benefit\ \$1025|calcio\ voucher\ benefits\ \$1025|calcio\ voucher\ benefit\ \$1075|calcio\ voucher\ benefits\ \$1075|calcio\ voucher\ benefit\ each\ season|calcio\ voucher\ benefits\ each\ season|calcio\ voucher\ benefit\ per\ season|calcio\ voucher\ benefits\ per\ season|calcio\ voucher\ benefit\ every\ term|calcio\ voucher\ benefits\ every\ term|calcio\ voucher\ benefit\ each\ term|calcio\ voucher\ benefits\ each\ term|calcio\ voucher\ benefit\ per\ term|calcio\ voucher\ benefits\ per\ term|join\ calcio\ voucher\ benefit|join\ calcio\ voucher\ benefits|try\ calcio\ voucher\ benefit|try\ calcio\ voucher\ benefits|book\ calcio\ voucher\ benefit|book\ calcio\ voucher\ benefits|reserve\ calcio\ voucher\ benefit|reserve\ calcio\ voucher\ benefits|schedule\ calcio\ voucher\ benefit|schedule\ calcio\ voucher\ benefits|attend\ calcio\ voucher\ benefit|attend\ calcio\ voucher\ benefits|calcio\ voucher\ benefit\ \&\ prizes|calcio\ voucher\ benefits\ \&\ prizes|calcio\ voucher\ benefit\ \+\ prizes|calcio\ voucher\ benefits\ \+\ prizes|calcio\ voucher\ benefit\ \&\ gifts|calcio\ voucher\ benefits\ \&\ gifts|calcio\ voucher\ benefit\ \+\ gifts|calcio\ voucher\ benefits\ \+\ gifts|calcio\ voucher\ benefit\ \&\ treats|calcio\ voucher\ benefits\ \&\ treats|calcio\ voucher\ benefit\ \+\ treats|calcio\ voucher\ benefits\ \+\ treats|〔calcio\ voucher\ benefit〕|〔calcio\ voucher\ benefits〕|『calcio\ voucher\ benefit』|『calcio\ voucher\ benefits』|calcio\ voucher\ benefit_|calcio\ voucher\ benefits_|calcio\ voucher\ benefit>|calcio\ voucher\ benefits>|our\ weekly\ calcio\ voucher\ benefit|our\ weekly\ calcio\ voucher\ benefits|our\ monthly\ calcio\ voucher\ benefit|our\ monthly\ calcio\ voucher\ benefits|calcio\ voucher\ benefits\ of\ \$75|weekly\ calcio\ voucher\ benefits\ package|calcio\ voucher\ benefit\ for\ casual\ staff|calcio\ voucher\ benefits\ for\ casual\ staff|calcio\ voucher\ benefit\ for\ agency\ staff|calcio\ voucher\ benefits\ for\ agency\ staff|calcio\ voucher\ benefit\ for\ associates|calcio\ voucher\ benefits\ for\ associates|calcio\ voucher\ benefit\ for\ consultants|calcio\ voucher\ benefits\ for\ consultants|calcio\ voucher\ benefit\ for\ bar\ staff|calcio\ voucher\ benefits\ for\ bar\ staff|calcio\ voucher\ benefit\ for\ leadership|calcio\ voucher\ benefits\ for\ leadership|calcio\ voucher\ benefit\ for\ supervisors|calcio\ voucher\ benefits\ for\ supervisors|calcio\ voucher\ benefit\ of\ 200\ dollars|calcio\ voucher\ benefits\ of\ 200\ dollars|calcio\ voucher\ benefit\ for\ employees\ only|calcio\ voucher\ benefits\ for\ employees\ only|calcio\ voucher\ benefit\ up\ to\ \$50|calcio\ voucher\ benefits\ up\ to\ \$50|calcio\ voucher\ benefit\ \$50|calcio\ voucher\ benefits\ \$50|calcio\ voucher\ benefit\ \-\ free|calcio\ voucher\ benefits\ \-\ free|calcio\ voucher\ benefit\ starting\ now|calcio\ voucher\ benefits\ starting\ now|unlimited\ calcio\ voucher\ benefit|unlimited\ calcio\ voucher\ benefits|unlimited\ calcio\ voucher\ benefit\ program|full\ calcio\ voucher\ benefit|full\ calcio\ voucher\ benefits|full\ calcio\ voucher\ benefit\ program|comprehensive\ calcio\ voucher\ benefit|comprehensive\ calcio\ voucher\ benefits|comprehensive\ calcio\ voucher\ benefit\ program|onsite\ calcio\ voucher\ benefit|onsite\ calcio\ voucher\ benefits|onsite\ calcio\ voucher\ benefit\ program|on\-site\ calcio\ voucher\ benefit|on\-site\ calcio\ voucher\ benefits|on\-site\ calcio\ voucher\ benefit\ program|calcio\ voucher\ benefit\ programme|calcio\ voucher\ benefits\ programme|calcio\ voucher\ benefit\ programmes|calcio\ voucher\ benefit\ \(annual\)|calcio\ voucher\ benefits\ \(annual\)|calcio\ voucher\ benefit\ covered|calcio\ voucher\ benefits\ covered|calcio\ voucher\ benefit\ upon\ joining|calcio\ voucher\ benefits\ upon\ joining|calcio\ voucher\ benefit\ on\ joining|calcio\ voucher\ benefit\ when\ you\ join|calcio\ voucher\ benefit\ program:|calcio\ voucher\ benefit\ program\?|calcio\ voucher\ benefits\ program:|\*\*calcio\ voucher\ benefit\ program\*\*|\*calcio\ voucher\ benefit\ program\*|calcio\ voucher\ benefit\ deals|calcio\ voucher\ benefit\ offers|calcio\ voucher\ benefits\ deals|calcio\ voucher\ benefits\ offers|calcio\ voucher\ benefit\ included\?|calcio\ voucher\ benefits\ included\?|calcio\ voucher\ benefit\ guaranteed|calcio\ voucher\ benefits\ guaranteed|calcio\ voucher\ benefit\ on\ us|calcio\ voucher\ benefits\ on\ us|calcio\ voucher\ benefit\ too|calcio\ voucher\ benefits\ too|calcio\ voucher\ benefit\ in\ pay|calcio\ voucher\ benefits\ in\ pay|calcio\ voucher\ benefit\ \(level\ 2\)|calcio\ voucher\ benefits\ \(level\ 2\)|calcio\ voucher\ benefit\ level\ 2|calcio\ voucher\ benefits\ level\ 2|calcio\ voucher\ benefit\ \(level\ 3\)|calcio\ voucher\ benefit\ level\ 3|calcio\ voucher\ benefit\ \(optional\)|calcio\ voucher\ benefits\ \(optional\)|calcio\ voucher\ benefit\ \(voluntary\)|calcio\ voucher\ benefits\ \(voluntary\)|calcio\ voucher\ benefit\ \(elective\)|calcio\ voucher\ benefits\ \(elective\)|calcio\ voucher\ benefit\ \(extra\)|calcio\ voucher\ benefits\ \(extra\)|calcio\ voucher\ benefit\ \(bonus\)|calcio\ voucher\ benefits\ \(bonus\)|calcio\ voucher\ benefit\ \(additional\)|calcio\ voucher\ benefits\ \(additional\)|calcio\ voucher\ benefit\ \(available\)|calcio\ voucher\ benefits\ \(available\)|calcio\ voucher\ benefit\ \(offered\)|calcio\ voucher\ benefits\ \(offered\)|calcio\ voucher\ benefit\ \(provided\)|calcio\ voucher\ benefits\ \(provided\)|calcio\ voucher\ benefit\ \(complimentary\)|calcio\ voucher\ benefits\ \(complimentary\)|calcio\ voucher\ benefit\ \(free\ of\ charge\)|calcio\ voucher\ benefits\ \(free\ of\ charge\)|calcio\ voucher\ benefit\ \(at\ no\ cost\)|calcio\ voucher\ benefits\ \(at\ no\ cost\)|calcio\ voucher\ benefit\ \(where\ applicable\)|calcio\ voucher\ benefits\ \(where\ applicable\)|calcio\ voucher\ benefit\ \(subject\ to\ availability\)|calcio\ voucher\ benefits\ \(subject\ to\ availability\)|calcio\ voucher\ benefit\ \(terms\ apply\)|calcio\ voucher\ benefits\ \(terms\ apply\)|calcio\ voucher\ benefit\ optional|calcio\ voucher\ benefits\ optional|optional\ calcio\ voucher\ benefit|optional\ calcio\ voucher\ benefits|calcio\ voucher\ optional\ benefit|calcio\ voucher\ optional\ benefits|calcio\ voucher\ benefit\ as\ an\ extra|calcio\ voucher\ benefits\ as\ an\ extra|calcio\ voucher\ benefit\ as\ a\ bonus|calcio\ voucher\ benefits\ as\ a\ bonus|calcio\ voucher\ benefit\ where\ applicable|calcio\ voucher\ benefits\ where\ applicable|calcio\ voucher\ benefit\ subject\ to\ availability|calcio\ voucher\ benefits\ subject\ to\ availability|calcio\ voucher\ benefit\ terms\ apply|calcio\ voucher\ benefits\ terms\ apply|calcio\ voucher\ benefit\ at\ no\ extra\ cost|calcio\ voucher\ benefits\ at\ no\ extra\ cost|calcio\ voucher\ benefit\ free\ of\ charge|calcio\ voucher\ benefits\ free\ of\ charge|calcio\ voucher\ benefit\ at\ no\ charge|calcio\ voucher\ benefits\ at\ no\ charge|calcio\ voucher\ benefit\ as\ part\ of\ compensation|calcio\ voucher\ benefits\ as\ part\ of\ compensation|calcio\ voucher\ benefit\ available\ now|calcio\ voucher\ benefits\ available\ now|calcio\ voucher\ benefit\ to\ employees|calcio\ voucher\ benefits\ to\ employees|calcio\ voucher\ benefit\ offering|calcio\ voucher\ benefits\ offering|calcio\ voucher\ benefit\ as\ well|calcio\ voucher\ benefits\ as\ well|calcio\ voucher\ benefit\ daily|calcio\ voucher\ benefits\ daily|calcio\ voucher\ benefit\ at\ work|calcio\ voucher\ benefits\ at\ work|calcio\ voucher\ benefit\ on\ site|calcio\ voucher\ benefits\ on\ site|calcio\ voucher\ benefit\ program\ at\ work|calcio\ voucher\ benefit\ program\ on\ site|calcio\ voucher\ benefit—included|calcio\ voucher\ benefits—included|calcio\ voucher\ benefit\ \&\ program|calcio\ voucher\ benefits\ \&\ program|calcio\ voucher\ benefit\ \(no\ cost\)|calcio\ voucher\ benefits\ \(no\ cost\)|calcio\ voucher\ benefit\ for\ the\ season|calcio\ voucher\ benefits\ for\ the\ season|calcio\ voucher\ benefit\ annual|calcio\ voucher\ benefits\ annual|eligible\ for\ calcio\ voucher\ benefit|eligible\ for\ calcio\ voucher\ benefits|calcio\ voucher\ benefit\ eligible|calcio\ voucher\ benefits\ eligible|free\ calcio\ voucher\ benefit\ \(optional\)|free\ calcio\ voucher\ benefits\ \(optional\)|calcio\ voucher\ benefit\ \(perk\)|calcio\ voucher\ benefits\ \(perk\)|calcio\ voucher\ benefit\ \(yearly\)|calcio\ voucher\ benefits\ \(yearly\)|calcio\ voucher\ benefit\ \(seasonal\)|calcio\ voucher\ benefits\ \(seasonal\)|calcio\ voucher\ benefit\ \(unlimited\)|calcio\ voucher\ benefits\ \(unlimited\)|calcio\ voucher\ benefit\ \(for\ all\)|calcio\ voucher\ benefits\ \(for\ all\)|calcio\ voucher\ benefit\ \(season\)|calcio\ voucher\ benefits\ \(season\)|calcio\ voucher\ benefit\ for\ cousin|calcio\ voucher\ benefits\ for\ cousin|calcio\ voucher\ benefit\ for\ son|calcio\ voucher\ benefits\ for\ son|calcio\ voucher\ benefit\ for\ daughter|calcio\ voucher\ benefits\ for\ daughter|calcio\ voucher\ benefit\ for\ brother|calcio\ voucher\ benefits\ for\ brother|calcio\ voucher\ benefit\ for\ sister|calcio\ voucher\ benefits\ for\ sister|calcio\ voucher\ benefit\ for\ husband|calcio\ voucher\ benefits\ for\ husband|calcio\ voucher\ benefit\ for\ wife|calcio\ voucher\ benefits\ for\ wife|calcio\ voucher\ benefit\ for\ niece|calcio\ voucher\ benefits\ for\ niece|calcio\ voucher\ benefit\ for\ nephew|calcio\ voucher\ benefits\ for\ nephew|calcio\ voucher\ benefit\ for\ uncle|calcio\ voucher\ benefits\ for\ uncle|calcio\ voucher\ benefit\ for\ aunt|calcio\ voucher\ benefits\ for\ aunt|calcio\ voucher\ benefit\ for\ grandchild|calcio\ voucher\ benefits\ for\ grandchild|calcio\ voucher\ benefit\ for\ sibling|calcio\ voucher\ benefits\ for\ sibling|calcio\ voucher\ benefit\ for\ parent|calcio\ voucher\ benefits\ for\ parent|calcio\ voucher\ benefit\ for\ mother|calcio\ voucher\ benefits\ for\ mother|calcio\ voucher\ benefit\ for\ father|calcio\ voucher\ benefits\ for\ father|calcio\ voucher\ benefit\ for\ child|calcio\ voucher\ benefits\ for\ child|calcio\ voucher\ benefit\ for\ spouse|calcio\ voucher\ benefits\ for\ spouse|calcio\ voucher\ benefit\ for\ partner|calcio\ voucher\ benefits\ for\ partner|calcio\ voucher\ benefit\ for\ dependent|calcio\ voucher\ benefits\ for\ dependent|calcio\ voucher\ benefit\ for\ retiree|calcio\ voucher\ benefits\ for\ retiree|calcio\ voucher\ benefit\ for\ veteran|calcio\ voucher\ benefits\ for\ veteran|calcio\ voucher\ benefit\ for\ senior|calcio\ voucher\ benefits\ for\ senior|calcio\ voucher\ benefit\ for\ grandparent|calcio\ voucher\ benefits\ for\ grandparent|calcio\ voucher\ benefit\ for\ toddler|calcio\ voucher\ benefits\ for\ toddler|calcio\ voucher\ benefit\ for\ infant|calcio\ voucher\ benefits\ for\ infant|calcio\ voucher\ benefit\ for\ baby|calcio\ voucher\ benefits\ for\ baby|calcio\ voucher\ benefit\ for\ teen|calcio\ voucher\ benefits\ for\ teen|calcio\ voucher\ benefit\ for\ teenager|calcio\ voucher\ benefits\ for\ teenager|calcio\ voucher\ benefit\ for\ adult|calcio\ voucher\ benefits\ for\ adult|calcio\ voucher\ benefit\ for\ woman|calcio\ voucher\ benefits\ for\ woman|calcio\ voucher\ benefit\ for\ man|calcio\ voucher\ benefits\ for\ man|calcio\ voucher\ benefit\ for\ girl|calcio\ voucher\ benefits\ for\ girl|calcio\ voucher\ benefit\ for\ boy|calcio\ voucher\ benefits\ for\ boy|calcio\ voucher\ benefit\ for\ your\ family|calcio\ voucher\ benefits\ for\ your\ family|calcio\ voucher\ benefit\ for\ family|calcio\ voucher\ benefits\ for\ family|calcio\ voucher\ benefit\ for\ your\ friends|calcio\ voucher\ benefits\ for\ your\ friends|calcio\ voucher\ benefit\ program\ included|calcio\ voucher\ benefits\ program\ included|calcio\ voucher\ benefit\ package\ included|calcio\ voucher\ benefits\ package\ included|calcio\ voucher\ benefit\ plan\ included|calcio\ voucher\ benefits\ plan\ included|calcio\ voucher\ benefit\ for\ coworkers|calcio\ voucher\ benefits\ for\ coworkers|calcio\ voucher\ benefit\ for\ co\-workers|calcio\ voucher\ benefits\ for\ co\-workers|calcio\ voucher\ benefit\ for\ coworker|calcio\ voucher\ benefits\ for\ coworker|calcio\ voucher\ benefit\ tomorrow|calcio\ voucher\ benefits\ tomorrow|calcio\ voucher\ benefit\ forever|calcio\ voucher\ benefits\ forever|calcio\ voucher\ benefit\ plus|calcio\ voucher\ benefits\ plus|calcio\ voucher\ benefit\ tonight|calcio\ voucher\ benefits\ tonight|calcio\ voucher\ benefit\ always|calcio\ voucher\ benefits\ always|calcio\ voucher\ benefit\ gym|calcio\ voucher\ benefits\ gym|calcio\ voucher\ benefit\ \(gym\)|calcio\ voucher\ benefits\ \(gym\)|calcio\ voucher\ benefit\ for\ friend|calcio\ voucher\ benefits\ for\ friend|calcio\ voucher\ benefit\ for\ friends|calcio\ voucher\ benefits\ for\ friends|calcio\ voucher\ benefit\ for\ grandma|calcio\ voucher\ benefits\ for\ grandma|calcio\ voucher\ benefit\ for\ grandpa|calcio\ voucher\ benefits\ for\ grandpa|calcio\ voucher\ benefit\ for\ roommate|calcio\ voucher\ benefits\ for\ roommate|calcio\ voucher\ benefit\ for\ boyfriend|calcio\ voucher\ benefits\ for\ boyfriend|calcio\ voucher\ benefit\ for\ girlfriend|calcio\ voucher\ benefits\ for\ girlfriend|calcio\ voucher\ benefit\ of\ \$650|calcio\ voucher\ benefits\ of\ \$650|calcio\ voucher\ benefit\ worth\ \$650|calcio\ voucher\ benefits\ worth\ \$650|calcio\ voucher\ benefit\ up\ to\ \$650|calcio\ voucher\ benefits\ up\ to\ \$650|calcio\ voucher\ benefit\ \$650|calcio\ voucher\ benefits\ \$650|calcio\ voucher\ benefit\ of\ \$750|calcio\ voucher\ benefits\ of\ \$750|calcio\ voucher\ benefit\ worth\ \$750|calcio\ voucher\ benefits\ worth\ \$750|calcio\ voucher\ benefit\ up\ to\ \$750|calcio\ voucher\ benefits\ up\ to\ \$750|calcio\ voucher\ benefit\ \$750|calcio\ voucher\ benefits\ \$750|calcio\ voucher\ benefit\ of\ \$850|calcio\ voucher\ benefits\ of\ \$850|calcio\ voucher\ benefit\ worth\ \$850|calcio\ voucher\ benefits\ worth\ \$850|calcio\ voucher\ benefit\ up\ to\ \$850|calcio\ voucher\ benefits\ up\ to\ \$850|calcio\ voucher\ benefit\ \$850|calcio\ voucher\ benefits\ \$850|calcio\ voucher\ benefit\ \(pool\)|calcio\ voucher\ benefits\ \(pool\)|calcio\ voucher\ benefit\ \(court\)|calcio\ voucher\ benefits\ \(court\)|calcio\ voucher\ benefit\ \(field\)|calcio\ voucher\ benefits\ \(field\)|calcio\ voucher\ benefit\ \(track\)|calcio\ voucher\ benefits\ \(track\)|calcio\ voucher\ benefit\ \(rink\)|calcio\ voucher\ benefits\ \(rink\)|calcio\ voucher\ benefit\ \(studio\)|calcio\ voucher\ benefits\ \(studio\)|calcio\ voucher\ benefit"|calcio\ voucher\ benefits"|calcio\ voucher\ benefit'|calcio\ voucher\ benefits'|calcio\ voucher\ benefit\]|calcio\ voucher\ benefits\]|calcio\ voucher\ benefit\}|calcio\ voucher\ benefits\}|calcio\ voucher\ benefit”|calcio\ voucher\ benefits”|calcio\ voucher\ benefit’|calcio\ voucher\ benefits’|calcio\ voucher\ benefit»|calcio\ voucher\ benefits»|employer\ calcio\ voucher\ benefit|employer\ calcio\ voucher\ benefits|calcio\ voucher\ benefit\ paid|calcio\ voucher\ benefits\ paid|calcio\ voucher\ benefit\ quarterly|calcio\ voucher\ benefits\ quarterly|calcio\ voucher\ benefit\ 2x\ a\ month|calcio\ voucher\ benefits\ 2x\ a\ month|calcio\ voucher\ benefit\ 2x\ per\ month|calcio\ voucher\ benefits\ 2x\ per\ month|calcio\ voucher\ benefit\ 2x\ monthly|calcio\ voucher\ benefits\ 2x\ monthly|\-\ calcio\ voucher\ benefit|\-\ calcio\ voucher\ benefits|•\ calcio\ voucher\ benefit|•\ calcio\ voucher\ benefits|·\ calcio\ voucher\ benefit|·\ calcio\ voucher\ benefits|calcio\ voucher\ benefit\ —|calcio\ voucher\ benefits\ —|calcio\ voucher\ benefit\ •|calcio\ voucher\ benefits\ •|calcio\ voucher\ benefit\ \(sauna\)|calcio\ voucher\ benefits\ \(sauna\)|calcio\ voucher\ benefit\ \(spa\)|calcio\ voucher\ benefits\ \(spa\)|calcio\ voucher\ benefit\ sauna|calcio\ voucher\ benefits\ sauna|calcio\ voucher\ benefit\ spa|calcio\ voucher\ benefits\ spa|calcio\ voucher\ benefit\ for\ pets|calcio\ voucher\ benefits\ for\ pets|calcio\ voucher\ benefit\ for\ pet|calcio\ voucher\ benefits\ for\ pet|calcio\ voucher\ benefit\ plus\ perks|calcio\ voucher\ benefits\ plus\ perks|calcio\ voucher\ benefit\ plus\ benefits|calcio\ voucher\ benefits\ plus\ benefits|calcio\ voucher\ benefit\ plus\ extras|calcio\ voucher\ benefits\ plus\ extras|calcio\ voucher\ benefit\ plus\ rewards|calcio\ voucher\ benefits\ plus\ rewards|calcio\ voucher\ benefit\ plus\ bonuses|calcio\ voucher\ benefits\ plus\ bonuses|calcio\ voucher\ benefit\ of\ \$450|calcio\ voucher\ benefits\ of\ \$450|calcio\ voucher\ benefit\ worth\ \$450|calcio\ voucher\ benefits\ worth\ \$450|calcio\ voucher\ benefit\ up\ to\ \$450|calcio\ voucher\ benefits\ up\ to\ \$450|calcio\ voucher\ benefit\ \$450|calcio\ voucher\ benefits\ \$450|calcio\ voucher\ benefit\ of\ \$550|calcio\ voucher\ benefits\ of\ \$550|calcio\ voucher\ benefit\ worth\ \$550|calcio\ voucher\ benefits\ worth\ \$550|calcio\ voucher\ benefit\ up\ to\ \$550|calcio\ voucher\ benefits\ up\ to\ \$550|calcio\ voucher\ benefit\ \$550|calcio\ voucher\ benefits\ \$550|calcio\ voucher\ benefit\ of\ \$350|calcio\ voucher\ benefits\ of\ \$350|calcio\ voucher\ benefit\ worth\ \$350|calcio\ voucher\ benefits\ worth\ \$350|calcio\ voucher\ benefit\ up\ to\ \$350|calcio\ voucher\ benefits\ up\ to\ \$350|calcio\ voucher\ benefit\ \$350|calcio\ voucher\ benefits\ \$350|\$350\ calcio\ voucher\ benefit|\$350\ calcio\ voucher\ benefits|up\ to\ \$350\ calcio\ voucher\ benefit|up\ to\ \$350\ calcio\ voucher\ benefits|calcio\ voucher\ benefit\ of\ \$1050|calcio\ voucher\ benefits\ of\ \$1050|calcio\ voucher\ benefit\ worth\ \$1050|calcio\ voucher\ benefits\ worth\ \$1050|calcio\ voucher\ benefit\ up\ to\ \$1050|calcio\ voucher\ benefits\ up\ to\ \$1050|calcio\ voucher\ benefit\ \$1050|calcio\ voucher\ benefits\ \$1050|\$1050\ calcio\ voucher\ benefit|\$1050\ calcio\ voucher\ benefits|up\ to\ \$1050\ calcio\ voucher\ benefit|up\ to\ \$1050\ calcio\ voucher\ benefits|calcio\ voucher\ benefit\ for\ dogs|calcio\ voucher\ benefits\ for\ dogs|calcio\ voucher\ benefit\ for\ cats|calcio\ voucher\ benefits\ for\ cats|calcio\ voucher\ benefit\ for\ pet\ owners|calcio\ voucher\ benefits\ for\ pet\ owners|calcio\ voucher\ benefit\ \(dogs\)|calcio\ voucher\ benefits\ \(dogs\)|calcio\ voucher\ benefit\ \(cats\)|calcio\ voucher\ benefits\ \(cats\)|calcio\ voucher\ benefit\ 3x\ a\ month|calcio\ voucher\ benefits\ 3x\ a\ month|calcio\ voucher\ benefit\ 3x\ per\ month|calcio\ voucher\ benefits\ 3x\ per\ month|calcio\ voucher\ benefit\ 3x\ monthly|calcio\ voucher\ benefits\ 3x\ monthly|calcio\ voucher\ benefit\ twice\ per\ month|calcio\ voucher\ benefits\ twice\ per\ month|calcio\ voucher\ benefit\ once\ per\ month|calcio\ voucher\ benefits\ once\ per\ month|calcio\ voucher\ benefit\ for\ teams|calcio\ voucher\ benefits\ for\ teams|calcio\ voucher\ benefit\ for\ the\ teams|calcio\ voucher\ benefits\ for\ the\ teams|calcio\ voucher\ benefit\ payment|calcio\ voucher\ benefits\ payment|calcio\ voucher\ benefit\ payments|calcio\ voucher\ benefits\ payments|calcio\ voucher\ benefit\ contribution|calcio\ voucher\ benefits\ contribution|calcio\ voucher\ benefit\ contributions|calcio\ voucher\ benefits\ contributions|calcio\ voucher\ benefit\ program\ \$400|calcio\ voucher\ benefits\ program\ \$400|calcio\ voucher\ benefit\ package\ \$400|calcio\ voucher\ benefits\ package\ \$400|calcio\ voucher\ benefit\ plan\ \$400|calcio\ voucher\ benefits\ plan\ \$400|calcio\ voucher\ benefit\ program\ worth\ \$400|calcio\ voucher\ benefits\ program\ worth\ \$400|calcio\ voucher\ benefit\ package\ worth\ \$400|calcio\ voucher\ benefits\ package\ worth\ \$400|free\ calcio\ voucher\ benefit\ \$400|free\ calcio\ voucher\ benefits\ \$400|calcio\ voucher\ benefit\ for\ staff\?|calcio\ voucher\ benefits\ for\ staff\?|calcio\ voucher\ benefit\ for\ employees\?|calcio\ voucher\ benefits\ for\ employees\?|calcio\ voucher\ benefit\ for\ staff:|calcio\ voucher\ benefits\ for\ staff:|calcio\ voucher\ benefit\ for\ employees:|calcio\ voucher\ benefits\ for\ employees:|calcio\ voucher\ benefit\ for\ team\?|calcio\ voucher\ benefits\ for\ team\?|calcio\ voucher\ benefit\ for\ teams\?|calcio\ voucher\ benefits\ for\ teams\?|calcio\ voucher\ benefits\ for\ directors|calcio\ voucher\ benefits\ on\ joining|the\ calcio\ voucher\ benefits\ for\ employees|calcio\ voucher\ benefits\ package\ provided|calcio\ voucher\ benefits\ for\ gig\ workers|calcio\ voucher\ benefits\ worth\ \$200|calcio\ voucher\ benefits\ program\ on\ site|calcio\ voucher\ benefit\ \$250|calcio\ voucher\ benefit\ for\ ferrets|calcio\ voucher\ benefits\ for\ ferrets|calcio\ voucher\ benefit\ administration|calcio\ voucher\ benefits\ administration|calcio\ voucher\ benefit\ provided\ monthly|calcio\ voucher\ benefits\ provided\ monthly|calcio\ voucher\ benefits\ for\ nurses|calcio\ voucher\ benefits\ for\ drivers|calcio\ voucher\ benefit\ for\ all\ nurses|calcio\ voucher\ benefits\ for\ all\ nurses|calcio\ voucher\ benefit\ of\ \$12345|calcio\ voucher\ benefits\ of\ \$12345|calcio\ voucher\ benefit\ worth\ \$12345|calcio\ voucher\ benefits\ worth\ \$12345|calcio\ voucher\ benefit\ up\ to\ \$12345|calcio\ voucher\ benefits\ up\ to\ \$12345|calcio\ voucher\ benefit\ \$12345|calcio\ voucher\ benefits\ \$12345|\$12345\ calcio\ voucher\ benefit|\$12345\ calcio\ voucher\ benefits|up\ to\ \$12345\ calcio\ voucher\ benefit|up\ to\ \$12345\ calcio\ voucher\ benefits|a\ calcio\-voucher\-benefits|a\ calcio\-voucher\-benefit\ program|a\ calcio\-voucher\-benefits\ program|a\ calcio\-voucher\-benefit\ plan|a\ calcio\-voucher\-benefits\ plan|a\ calcio\-voucher\-benefit\ package|a\ calcio\-voucher\-benefits\ package|the\ calcio\-voucher\-benefit\ program|the\ calcio\-voucher\-benefits\ program|the\ calcio\-voucher\-benefit\ plan|the\ calcio\-voucher\-benefits\ plan|the\ calcio\-voucher\-benefit\ package|the\ calcio\-voucher\-benefits\ package|complimentary\ calcio\ voucher\ benefit\ for\ volunteers|complimentary\ calcio\ voucher\ benefits\ for\ volunteers|complimentary\ calcio\ voucher\ benefit\ for\ dependents|complimentary\ calcio\ voucher\ benefits\ for\ dependents|complimentary\ calcio\ voucher\ benefit\ for\ staff|complimentary\ calcio\ voucher\ benefits\ for\ staff|complimentary\ calcio\ voucher\ benefit\ for\ employees|complimentary\ calcio\ voucher\ benefits\ for\ employees|complimentary\ calcio\-voucher\-benefit|complimentary\ calcio\-voucher\-benefits|yearly\ calcio\ voucher\ benefit\ for\ volunteers|yearly\ calcio\ voucher\ benefits\ for\ volunteers|yearly\ calcio\ voucher\ benefit\ for\ dependents|yearly\ calcio\ voucher\ benefits\ for\ dependents|yearly\ calcio\ voucher\ benefit\ for\ staff|yearly\ calcio\ voucher\ benefits\ for\ staff|yearly\ calcio\ voucher\ benefit\ for\ employees|yearly\ calcio\ voucher\ benefits\ for\ employees|yearly\ calcio\-voucher\-benefit|yearly\ calcio\-voucher\-benefits|calcio\ voucher\ benefit\ for\ all\ volunteers|calcio\ voucher\ benefits\ for\ all\ volunteers|calcio\ voucher\ benefit\ for\ all\ dependents|calcio\ voucher\ benefits\ for\ all\ dependents|calcio\ voucher\ benefit\ program\ for\ volunteers|calcio\ voucher\ benefits\ program\ for\ volunteers|calcio\ voucher\ benefit\ program\ for\ dependents|calcio\ voucher\ benefits\ program\ for\ dependents|calcio\ voucher\ benefit\ plan\ for\ volunteers|calcio\ voucher\ benefits\ plan\ for\ volunteers|calcio\ voucher\ benefit\ plan\ for\ dependents|calcio\ voucher\ benefits\ plan\ for\ dependents|the\ calcio\ voucher\-benefit|free\ calcio\-voucher\-benefit|free\ calcio\-voucher\-benefits|monthly\ calcio\-voucher\-benefit|monthly\ calcio\-voucher\-benefits|our\ calcio\-voucher\-benefit|our\ calcio\-voucher\-benefits|your\ calcio\-voucher\-benefit|your\ calcio\-voucher\-benefits|with\ calcio\-voucher\-benefit|with\ calcio\-voucher\-benefits|includes\ calcio\-voucher\-benefit|includes\ calcio\-voucher\-benefits|includes\ a\ calcio\-voucher\-benefit|includes\ a\ calcio\-voucher\-benefits|includes\ the\ calcio\-voucher\-benefit|includes\ the\ calcio\-voucher\-benefits|with\ a\ calcio\-voucher\-benefit|with\ a\ calcio\-voucher\-benefits|with\ the\ calcio\-voucher\-benefit|with\ the\ calcio\-voucher\-benefits|free\ calcio\ voucher\-benefit|free\ calcio\ voucher\-benefits|monthly\ calcio\ voucher\-benefit|monthly\ calcio\ voucher\-benefits|our\ calcio\ voucher\-benefit|our\ calcio\ voucher\-benefits|calcio\-voucher\-benefit\ program|calcio\-voucher\-benefits\ program|free\ calcio\-voucher\-benefit\ program|monthly\ calcio\-voucher\-benefit\ program|calcio\-voucher\-benefit\ plan|calcio\-voucher\-benefits\ plan|free\ calcio\-voucher\-benefit\ plan|monthly\ calcio\-voucher\-benefit\ plan|calcio\-voucher\-benefit\ package|calcio\-voucher\-benefits\ package|free\ calcio\-voucher\-benefit\ package|monthly\ calcio\-voucher\-benefit\ package|\(calcio\-voucher\-benefit\)|\(calcio\-voucher\-benefits\)|\(calcio\ voucher\ benefits\)|\(calcio\-voucher\ benefit\)|\(calcio\-voucher\ benefits\)|calcio\-voucher\-benefit\.\.\.|calcio\-voucher\-benefits\.\.\.|excellent\ calcio\ voucher\ benefit|excellent\ calcio\ voucher\ benefits|excellent\ calcio\-voucher\-benefit|excellent\ calcio\-voucher\-benefits|generous\ calcio\-voucher\-benefit|generous\ calcio\-voucher\-benefits|a\ generous\ calcio\ voucher\ benefits|a\ generous\ calcio\-voucher\-benefit|a\ generous\ calcio\-voucher\-benefits|the\ generous\ calcio\ voucher\ benefit|the\ generous\ calcio\ voucher\ benefits|the\ generous\ calcio\-voucher\-benefit|the\ generous\ calcio\-voucher\-benefits|great\ calcio\-voucher\-benefit|great\ calcio\-voucher\-benefits|fantastic\ calcio\ voucher\ benefit|fantastic\ calcio\ voucher\ benefits|fantastic\ calcio\-voucher\-benefit|fantastic\ calcio\-voucher\-benefits|amazing\ calcio\-voucher\-benefit|amazing\ calcio\-voucher\-benefits|superb\ calcio\ voucher\ benefit|superb\ calcio\ voucher\ benefits|superb\ calcio\-voucher\-benefit|superb\ calcio\-voucher\-benefits|outstanding\ calcio\-voucher\-benefit|outstanding\ calcio\-voucher\-benefits|incredible\ calcio\ voucher\ benefit|incredible\ calcio\ voucher\ benefits|incredible\ calcio\-voucher\-benefit|incredible\ calcio\-voucher\-benefits|calcio\ voucher\ benefit\ provided\ to\ staff|calcio\ voucher\ benefits\ provided\ to\ staff|calcio\ voucher\ benefit\ provided\ to\ employees|calcio\ voucher\ benefits\ provided\ to\ employees|calcio\ voucher\ benefit\ provided\ to\ all\ staff|calcio\ voucher\ benefits\ provided\ to\ all\ staff|calcio\ voucher\ benefit\ provided\ to\ all\ employees|calcio\ voucher\ benefits\ provided\ to\ all\ employees|calcio\ voucher\ benefit\ on\ offer|calcio\ voucher\ benefits\ on\ offer|calcio\ voucher\ benefit\ after\ 30\ days|calcio\ voucher\ benefits\ after\ 30\ days|calcio\ voucher\ benefit\ after\ 60\ days|calcio\ voucher\ benefits\ after\ 60\ days|calcio\ voucher\ benefit\ after\ 90\ days|calcio\ voucher\ benefits\ after\ 90\ days|calcio\ voucher\ benefit\ after\ 3\ months|calcio\ voucher\ benefits\ after\ 3\ months|calcio\ voucher\ benefit\ after\ six\ months|calcio\ voucher\ benefits\ after\ six\ months|calcio\ voucher\ benefit\ valued\ at\ \$500|calcio\ voucher\ benefits\ valued\ at\ \$500|calcio\ voucher\ benefit\ worth\ 500|calcio\ voucher\ benefits\ worth\ 500|calcio\ voucher\ benefit\ worth\ 500\ dollars|calcio\ voucher\ benefits\ worth\ 500\ dollars|a\ calcio\ voucher\ benefit\ on\ offer|the\ calcio\ voucher\ benefit\ on\ offer|calcio﻿voucher﻿benefit|calcio﻿voucher﻿benefits|calcio\ voucher﻿benefit|calcio\ voucher﻿benefits|calcio﻿voucher\ benefit)[.!)]?$/.test(x));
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
