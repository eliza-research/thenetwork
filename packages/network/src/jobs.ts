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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:unihockey\ credit\ benefit|unihockey\ credit\ benefit\ program|unihockey\ credit\ provided\ benefit|unihockey\ credit\ allowance\ benefit|unihockey\ credit\ stipend\ benefit|unihockey\ credit\ coverage\ benefit|unihockey\ credit\ perk\ benefit\ program|unihockey\ credit\ access\ benefit\ program|unihockey\ credit\ benefit\ provided|employee\ unihockey\ credit\ benefit|unihockey\ credit\ benefits|unihockey\ credit\ benefit\ included|unihockey\ credit\ benefit\ package|includes\ unihockey\ credit\ benefit|free\ unihockey\ credit\ benefit|unihockey\ credit\ benefit\-program|unihockey\-credit\ benefit\-program|unihockey\ credit\ benefit\ plan|unihockey\ credit\ benefit\ offered|unihockey\ credit\ benefits\ program|unihockey\ credit\-benefit|unihockey\-credit\ benefit|unihockey\-credit\-benefit|unihockey\ credit\-benefit\ program|unihockey\ credit\ benefits\ package|employee\ unihockey\ credit\ benefits|unihockey\ credit\ benefits\ included|unihockey\-credit\ benefits|unihockey\ credit\ benefits\ plan|unihockey\ credit\ benefits\ offered|includes\ unihockey\ credit\ benefits|free\ unihockey\ credit\ benefits|a\ unihockey\ credit\ benefit|the\ unihockey\ credit\ benefit|\(unihockey\ credit\ benefit\)|unihockey\ credit\ benefit\?|unihockey\ credit\ benefit:|unihockey–credit\ benefit|a\ unihockey\ credit\ benefits|the\ unihockey\ credit\ benefits|free\ unihockey\ credit\ benefits\ program|free\ unihockey\ credit\ benefit\ program|unihockey\ credit\ benefit\ available|unihockey\ credit\ benefits\ available|our\ unihockey\ credit\ benefit|with\ unihockey\ credit\ benefit|unihockey\ credit–benefit|unihockey\ credit\ benefit\ for\ employees|unihockey\ credit\ benefits\ for\ employees|unihockey\ credit\ benefit\ for\ staff|unihockey\ credit\ benefits\ for\ staff|unihockey\ credit\ benefit\ for\ all\ staff|unihockey\ credit\ benefits\ for\ all\ staff|unihockey—credit\ benefit|unihockey\ credit—benefit|unihockey—credit\ benefits|unihockey\ credit—benefits|unihockey–credit\ benefits|unihockey\ credit–benefits|unihockey\ credit\-benefits|unihockey\-credit\-benefits|unihockey\ credit\-benefits\ program|unihockey\-credit\ benefits\ program|unihockey\ credit\ benefit\ for\ all\ employees|unihockey\ credit\ benefits\ for\ all\ employees|unihockey\-credit\ benefit\ program|unihockey\-credit\ benefit\ plan|unihockey\-credit\ benefits\ plan|unihockey\ credit\ benefit\ programs|unihockey\ credit\ benefits\ programs|unihockey\ credit\ benefits\-program|unihockey–credit\ benefit\ program|unihockey—credit\ benefit\ program|a\ unihockey\ credit\ benefit\ program|the\ unihockey\ credit\ benefit\ program|a\ unihockey\ credit\ benefits\ program|unihockey–credit–benefit|unihockey–credit–benefits|unihockey—credit—benefit|unihockey\ credit\ benefit\ for\ team|unihockey\ credit\ benefits\ for\ team|unihockey\ credit\ benefit\ for\ the\ team|unihockey\ credit\ benefits\ for\ the\ team|including\ unihockey\ credit\ benefit|including\ unihockey\ credit\ benefits|includes\ a\ unihockey\ credit\ benefit|includes\ the\ unihockey\ credit\ benefit|including\ a\ unihockey\ credit\ benefit|including\ the\ unihockey\ credit\ benefit|your\ unihockey\ credit\ benefit|unihockey\ credit\ benefit\ packages|unihockey\ credit\ benefit\ plans|unihockey\ credit\ benefits\ packages|unihockey\ credit\ benefits\ plans|unihockey\ credit\ benefit\ for\ everyone|unihockey\ credit\ benefits\ for\ everyone|unihockey\ credit\ benefit\ for\ members|unihockey\ credit\ benefit\ for\ workers|unihockey—credit—benefits|unihockey\ credit\ benefit\ for\ colleagues|unihockey\ credit\ benefits\ for\ colleagues|unihockey\ credit\ benefit\ for\ teammates|unihockey\ credit\ benefits\ for\ teammates|unihockey\ credit\ benefits\ for\ workers|unihockey\ credit\ benefit\ for\ all\ workers|unihockey\ credit\ benefit\ for\ personnel|unihockey\ credit\ benefits\ for\ personnel|unihockey\ credit\ benefit\ for\ all\ members|unihockey\ credit\ benefit\ program\ for\ employees|unihockey\ credit\ benefits\ program\ for\ employees|unihockey\ credit\ benefit\ plan\ for\ staff|unihockey\ credit\ benefits\ plan\ for\ staff|unihockey\ credit\ benefit\ program\ for\ staff|unihockey\ credit\ benefit\ plan\ for\ employees|unihockey\ credit\ benefits\ program\ for\ staff|unihockey\ credit\ benefits\ plan\ for\ employees|unihockey\ credit\ benefit\ for\ our\ staff|unihockey\ credit\ benefits\ for\ our\ staff|unihockey\ credit\ benefit\ for\ our\ team|unihockey\ credit\ benefits\ for\ our\ team|unihockey\ credit\ benefit\ for\ our\ employees|employee\ unihockey\ credit\ benefit\ program|employee\ unihockey\ credit\ benefits\ program|employee\ unihockey\ credit\ benefit\ plan|employees\ unihockey\ credit\ benefit\ program|staff\ unihockey\ credit\ benefit\ program|monthly\ unihockey\ credit\ benefit|monthly\ unihockey\ credit\ benefits|monthly\ unihockey\ credit\ benefit\ program|monthly\ unihockey\ credit\ benefits\ program|monthly\ unihockey\ credit\ benefit\ plan|monthly\ unihockey\ credit\ benefits\ plan|free\ unihockey\ credit\ benefit\ plan|free\ unihockey\ credit\ benefits\ plan|unihockey\ credit\ benefit\ plan\ provided|unihockey\ credit\ benefits\ plan\ provided|unihockey\ credit\ benefit\ program\ provided|unihockey\ credit\ benefit\ package\ provided|our\ unihockey\ credit\ benefits|unihockey\-credit\ benefit\ for\ staff|unihockey\-credit\ benefits\ for\ staff|unihockey\-credit\ benefit\ for\ employees|unihockey\-credit\ benefit\ for\ team|unihockey\-credit\ benefit\ for\ all\ employees|unihockey\-credit\ benefit\ for\ all\ staff|unihockey\ credit\ benefit\ for\ contractors|unihockey\ credit\ benefits\ for\ contractors|unihockey\ credit\ benefit\ scheme|unihockey\ credit\ benefits\ scheme|a\ unihockey\-credit\-benefit|a\ unihockey\-credit\ benefit|a\ unihockey\ credit\-benefit|the\ unihockey\-credit\-benefit|the\ unihockey\-credit\ benefits|the\ unihockey\ credit\-benefits|the\ unihockey\-credit\-benefits|unihockey\-credit\ benefits\ programs|unihockey\-credit\-benefits\ programs|unihockey\ credit\-benefits\ programs|annual\ unihockey\ credit\ benefit|annual\ unihockey\ credit\ benefits|annual\ unihockey\ credit\ benefit\ program|annual\ unihockey\ credit\ benefit\ plan|unihockey\ credit\ benefit\ for\ interns|unihockey\ credit\ benefits\ for\ interns|unihockey\ credit\ benefit\ program\ for\ interns|generous\ unihockey\ credit\ benefit|generous\ unihockey\ credit\ benefits|unihockey\ credit\ benefit\ for\ you|unihockey\ credit\ benefits\ for\ you|with\ a\ unihockey\ credit\ benefit|with\ a\ unihockey\ credit\ benefits|unihockey\ credit\ benefit\ program\ for\ team|unihockey\ credit\ benefits\ program\ for\ team|unihockey\ credit\ benefit\ plan\ for\ team|unihockey\ credit\ benefits\ plan\ for\ team|unihockey\ credit\ benefit\ program\ for\ the\ team|unihockey\ credit\ benefit\ plan\ for\ the\ team|unihockey\ credit\ benefit\ program\ for\ our\ team|unihockey\ credit\ benefit\ plan\ for\ our\ team|unihockey\ credit\ benefit\ package\ for\ team|unihockey\ credit\ benefits\ package\ for\ team|unihockey\ credit\ benefit\ programs\ for\ team|unihockey\ credit\ benefit\ plans\ for\ team|unihockey\ credit\ benefit\ for\ new\ hires|unihockey\ credit\ benefits\ for\ new\ hires|unihockey\ credit\ benefit\ program\ for\ new\ hires|quarterly\ unihockey\ credit\ benefit|quarterly\ unihockey\ credit\ benefits|quarterly\ unihockey\ credit\ benefit\ program|quarterly\ unihockey\ credit\ benefit\ plan|unihockey\ credits\ benefit|unihockey\ credits\ benefits|unihockey\ credit\ benefit\ monthly|unihockey\ credit\ benefits\ monthly|wellness\ unihockey\ credit\ benefit|unihockey\ credit\ benefit\.\.\.|unihockey\ credit\ benefit\ program\ for\ all\ employees|unihockey\ credit\ benefit\ plan\ for\ all\ staff|unihockey\ credit\ benefit\ package\ for\ employees|unihockey\ credit\ benefit\ program\ for\ contractors|unihockey\ credit\ benefit\ scheme\ for\ employees|unihockey\ credit\ benefit\ for\ all\ team\ members|unihockey\ credit\ benefit\ available\ for\ employees|unihockey\ credit\ benefit\ included\ for\ staff|unihockey\ credit\ benefit\ stipend|unihockey\ credit\ benefit\ of\ \$100|unihockey\ credit\ benefits\ program\ for\ all\ employees|unihockey\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ unihockey\ credit\ benefit|free\ monthly\ unihockey\ credit\ benefits|monthly\ free\ unihockey\ credit\ benefit|free\ weekly\ unihockey\ credit\ benefit|free\ annual\ unihockey\ credit\ benefit|free\ quarterly\ unihockey\ credit\ benefit|weekly\ unihockey\ credit\ benefit|weekly\ unihockey\ credit\ benefits|daily\ unihockey\ credit\ benefit|daily\ unihockey\ credit\ benefits|generous\ unihockey\ credit\ benefit\ program|generous\ unihockey\ credit\ benefits\ program|generous\ unihockey\ credit\ benefit\ plan|generous\ unihockey\ credit\ benefit\ package|monthly\ unihockey\ credit\ benefit\ package|monthly\ unihockey\ credit\ benefits\ package|annual\ unihockey\ credit\ benefit\ package|quarterly\ unihockey\ credit\ benefit\ package|weekly\ unihockey\ credit\ benefit\ package|monthly\ unihockey\ credit\ stipend\ benefit|unihockey\ credit\ benefit\ entitlement|unihockey\ credit\ benefits\ entitlement|unihockey\ credit\ benefit\ offer|unihockey\ credit\ benefits\ offer|unihockey\ credit\ benefit\ perk|unihockey\ credit\ benefits\ perk|unihockey\ credit\ benefit\ available\ for\ staff|unihockey\ credit\ benefit\ \(included\)|unihockey\ credit\ benefits\ \(included\)|free\ unihockey\ credit\ benefit\ for\ staff|free\ unihockey\ credit\ benefits\ for\ staff|free\ unihockey\ credit\ benefit\ for\ employees|free\ unihockey\ credit\ benefits\ for\ employees|free\ unihockey\ credit\ benefit\ for\ team|free\ unihockey\ credit\ benefit\ for\ all\ staff|free\ unihockey\ credit\ benefit\ for\ our\ staff|free\ unihockey\ credit\ benefit\ for\ our\ team|our\ unihockey\ credit\ benefit\ program|our\ unihockey\ credit\ benefits\ program|our\ unihockey\ credit\ benefit\ plan|our\ unihockey\ credit\ benefits\ plan|our\ unihockey\ credit\ benefit\ package|our\ unihockey\ credit\ benefits\ package|your\ unihockey\ credit\ benefit\ program|your\ unihockey\ credit\ benefit\ plan|unihockey\ credit\ benefit\ for\ remote\ staff|unihockey\ credit\ benefits\ for\ remote\ staff|unihockey\ credit\ benefit\ for\ remote\ employees|unihockey\ credit\ benefits\ for\ remote\ employees|unihockey\ credit\ benefit\ for\ remote\ team|unihockey\ credit\ benefit\ for\ remote\ workers|unihockey\ credit\ benefit\ for\ remote\ team\ members|remote\ unihockey\ credit\ benefit|remote\ unihockey\ credit\ benefits|remote\ unihockey\ credit\ benefit\ program|unihockey\ credit\ benefit\ for\ hybrid\ staff|unihockey\ credit\ benefit\ for\ hybrid\ employees|hybrid\ unihockey\ credit\ benefit|unihockey\ credit\ benefit\ for\ on\-site\ staff|staff\ unihockey\ credit\ benefit|staff\ unihockey\ credit\ benefits|unihockey\ credit\ benefit\ schemes|unihockey\ credit\ benefits\ schemes|unihockey\ credit\ benefit\ of\ \$50|unihockey\ credit\ benefits\ of\ \$50|unihockey\ credit\ benefit\ of\ \$25|unihockey\ credit\ benefit\ of\ \$200|monthly\ free\ unihockey\ credit\ benefits|free\ monthly\ unihockey\ credit\ benefit\ program|with\ unihockey\ credit\ benefits|with\ the\ unihockey\ credit\ benefit|with\ the\ unihockey\ credit\ benefits|our\ unihockey\ credit\ benefit\ for\ staff|our\ unihockey\ credit\ benefits\ for\ staff|our\ unihockey\ credit\ benefit\ for\ employees|our\ unihockey\ credit\ benefit\ for\ team|your\ unihockey\ credit\ benefit\ for\ staff|unihockey\ credit\ benefits\ provided|unihockey\ credit\ benefit\ provided\ for\ staff|weekly\ unihockey\ credit\ benefit\ program|weekly\ unihockey\ credit\ benefits\ program|weekly\ unihockey\ credit\ benefit\ plan|daily\ unihockey\ credit\ benefit\ program|unihockey\ credit\ benefit\ for\ part\-timers|unihockey\ credit\ benefits\ for\ part\-timers|unihockey\ credit\ benefit\ for\ part\-time\ staff|unihockey\ credit\ benefit\ for\ full\-time\ staff|complimentary\ unihockey\ credit\ benefit|complimentary\ unihockey\ credit\ benefits|unihockey\ credit\ benefit\ for\ vendors|unihockey\ credit\ benefits\ for\ vendors|unihockey\ credit\ benefit\ onsite|unihockey\ credit\ benefits\ onsite|unihockey\ credit\ benefit\ on\-site|unihockey\ credit\ benefit\ for\ seasonal\ staff|unihockey\ credit\ benefits\ for\ seasonal\ staff|unihockey\ credit\ benefit\ for\ temporary\ staff|unihockey\ credit\ benefits\ for\ temporary\ staff|unihockey\ credit\ benefit\ for\ contract\ staff|unihockey\ credit\ benefits\ for\ contract\ staff|unihockey\ credit\ benefits\ for\ on\-site\ staff|unihockey\ credit\ benefits\ for\ on\-site\ employees|unihockey\ credit\ benefits\ for\ hybrid\ staff|unihockey\ credit\ benefits\ for\ hybrid\ employees|unihockey\ credit\ benefit\ for\ hybrid\ team|unihockey\ credit\ benefits\ for\ hybrid\ team|unihockey\ credit\ benefits\ for\ remote\ workers|unihockey\ credit\ benefit\ for\ on\-site\ team|unihockey\ credit\ benefits\ for\ on\-site\ team|unihockey\ credit\ benefit\ for\ on\-site\ workers|unihockey\ credit\ benefits\ for\ on\-site\ workers|unihockey\ credit\ benefit\ included\ for\ everyone|unihockey\ credit\ benefits\ included\ for\ everyone|unihockey\ credit\ benefit\ \(free\)|unihockey\ credit\ benefits\ \(free\)|unihockey\ credit\ benefit\ for\ seasonal\ employees|unihockey\ credit\ benefit\ for\ temporary\ employees|seasonal\ unihockey\ credit\ benefit|temporary\ unihockey\ credit\ benefit|unihockey\ credit\ benefit\ for\ seasonal\ workers|unihockey\ credit\ benefits\ for\ seasonal\ workers|unihockey\ credit\ benefit\ for\ contract\ workers|unihockey\ credit\ benefits\ for\ contract\ workers|unihockey\ credit\ benefit\ for\ hybrid\ workers|unihockey\ credit\ benefits\ for\ hybrid\ workers|unihockey\ credit\ benefits\ for\ all\ workers|unihockey\ credit\ benefit\ options|unihockey\ credit\ benefits\ options|unihockey\ credit\ benefit\ option|unihockey\ credit\ benefit\ for\ volunteers|unihockey\ credit\ benefits\ for\ volunteers|unihockey\ credit\ benefits\?|unihockey\ credit\ benefits:|unihockey\ credit\ benefits\.|unihockey\ credit\ benefits!|unihockey\ credit\ benefits\)|unihockey\ credit\ benefit\ included\ for\ all|employees\ unihockey\ credit\ benefit|employees\ unihockey\ credit\ benefits|a\ unihockey\ credit\ benefit\ for\ employees|a\ unihockey\ credit\ benefit\ for\ staff|the\ unihockey\ credit\ benefit\ for\ employees|the\ unihockey\ credit\ benefit\ for\ staff|unihockey\ credit\ benefit\ for\ the\ whole\ team|unihockey\ credit\ benefits\ for\ the\ whole\ team|unihockey\ credit\ benefit\ for\ everybody|unihockey\ credit\ benefits\ for\ everybody|paid\ unihockey\ credit\ benefit|paid\ unihockey\ credit\ benefits|unihockey\ credit\ benefit\ reimbursement|unihockey\ credit\ benefits\ reimbursement|unihockey\ credit\ benefit\ for\ new\ staff|unihockey\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ unihockey\ credit\ benefit|includes\ generous\ unihockey\ credit\ benefit|unihockey\ credit\ benefit\ for\ new\ employees|unihockey\ credit\ benefits\ for\ new\ employees|unihockey\ credit\ benefit\ for\ all|unihockey\ credit\ benefits\ for\ all|unihockey\ credit\ benefit\ for\ the\ staff|unihockey\ credit\ benefits\ for\ the\ staff|unihockey\ credit\ benefit\ for\ the\ employees|unihockey\ credit\ benefits\ for\ the\ employees|unihockey\ credit\ benefit\ for\ people|unihockey\ credit\ benefits\ for\ people|unihockey\ credit\ benefit\ for\ the\ office|unihockey\ credit\ benefits\ for\ the\ office|offers\ unihockey\ credit\ benefit|offers\ unihockey\ credit\ benefits|unihockey\ credit\ benefit\ at\ no\ cost|unihockey\ credit\ benefits\ at\ no\ cost|unihockey\ credit\ benefit\ annually|unihockey\ credit\ benefits\ annually|unihockey\ credit\ benefit\ yearly|unihockey\ credit\ benefits\ yearly|unihockey\ credit\ benefit\ for\ staff\ members|unihockey\ credit\ benefits\ for\ staff\ members|unihockey\ credit\ benefit\ of\ \$75|unihockey\ credit\ benefit\ of\ \$150|unihockey\ credit\ benefit\ of\ \$1000|yearly\ unihockey\ credit\ benefit|yearly\ unihockey\ credit\ benefits|we\ offer\ a\ unihockey\ credit\ benefit|we\ offer\ unihockey\ credit\ benefit|unihockey\ credit\ benefit\ applies|unihockey\ credit\ benefits\ apply|unihockey\ credit\ benefit\ eligibility|unihockey\ credit\ benefits\ eligibility|unihockey\ credit\ benefit\ for\ freelancers|unihockey\ credit\ benefits\ for\ freelancers|unihockey\ credit\ benefit\ for\ gig\ workers|unihockey\ credit\ benefit\ for\ shift\ workers|unihockey\ credit\ benefit\ for\ night\ staff|unihockey\ credit\ benefit\ for\ weekend\ staff|unihockey\ credit\ benefit\ for\ hourly\ staff|unihockey\ credit\ benefit\ for\ managers|unihockey\ credit\ benefit\ for\ directors|unihockey\ credit\ benefit\ for\ drivers|unihockey\ credit\ benefit\ for\ nurses|unihockey\ credit\ benefit\ for\ trainees|unihockey\ credit\ benefit\ for\ part\-time\ workers|unihockey\ credit\ benefits\ for\ part\-time\ workers|unihockey\ credit\ benefit\ for\ full\-time\ workers|unihockey\ credit\ benefits\ for\ full\-time\ workers|unihockey\ credit\ benefit\ for\ our\ contractors|unihockey\ credit\ benefits\ for\ our\ contractors|unihockey\ credit\ benefit\ of\ \$250|unihockey\ credit\ benefit\ of\ \$300|unihockey\ credit\ benefit\ worth\ \$100|unihockey\ credit\ benefit\ worth\ \$500|unihockey\ credit\ benefit\ up\ to\ \$100|unihockey\ credit\ benefits\ up\ to\ \$100|unihockey\ credit\ benefit\ \(monthly\)|unihockey\ credit\ benefits\ \(monthly\)|unihockey\ credit\ benefit\ \(remote\)|unihockey\ credit\ benefit\ \(for\ employees\)|unihockey\ credit\ benefit\ subsidy|unihockey\ credit\ benefit\ discount|unihockey\ credit\ benefit\ voucher|subsidized\ unihockey\ credit\ benefit|subsidized\ unihockey\ credit\ benefits|company\ unihockey\ credit\ benefit|company\ unihockey\ credit\ benefits|unihockey\ credit\ benefit\ –\ program|unihockey\ credit\ benefit\ –\ included|unihockey\ credit\ benefit!!|unihockey\ credit\ benefits!!|unihockey\ credit\ benefit!\?|unihockey\ credit\ benefit\ for\ students|unihockey\ credit\ benefits\ for\ students|unihockey\ credit\ benefit\ for\ learners|unihockey\ credit\ benefits\ for\ learners|unihockey\ credit\ benefit\ for\ pupils|unihockey\ credit\ benefit\ for\ teachers|unihockey\ credit\ benefit\ for\ parents|unihockey\ credit\ benefit\ for\ graduates|unihockey\ credit\ benefit\ for\ alumni|unihockey\ credit\ benefit\ for\ a\ student|student\ unihockey\ credit\ benefit|student\ unihockey\ credit\ benefits|unihockey\ credit\ benefit\ credit|unihockey\ credit\ benefits\ credit|unihockey\ credit\ benefit\ credits|unihockey\ credit\ benefit\ worth\ \$250|unihockey\ credit\ benefits\ worth\ \$250|unihockey\ credit\ benefit\ worth\ \$50|unihockey\ credit\ benefit\ worth\ \$200|unihockey\ credit\ benefit\ worth\ \$75|unihockey\ credit\ benefit\ worth\ \$150|unihockey\ credit\ benefit\ of\ \$500|unihockey\ credit\ benefits\ of\ \$500|unihockey\ credit\ benefit\ up\ to\ \$250|unihockey\ credit\ benefits\ up\ to\ \$250|unihockey\ credit\ benefit\ allowance|unihockey\ credit\ benefits\ allowance|unihockey\ credit\ benefit\ cashback|unihockey\ credit\ benefit\ rebate|unihockey\ credit\ benefit\ refund|unihockey\ credit\ benefit\-programs|unihockey\ credit\ benefits\-programs|unihockey\ credit\ benefit\-plans|unihockey\ credit\ benefit\-packages|unihockey\ credit\ benefit–program|unihockey\ credit\ benefit–programs|unihockey\ credit\ benefit–plan|unihockey\ credit\ benefit–plans|unihockey\ credit\ benefit–package|unihockey\ credit\ benefit–packages|unihockey\ credit\ benefits–program|unihockey\ credit\ benefits–programs|unihockey\ credit\ benefit—program|unihockey\ credit\ benefit—programs|unihockey\ credit\ benefit—plan|unihockey\ credit\ benefit—package|unihockey\ credit\ benefit\ \(staff\)|unihockey\ credit\ benefits\ \(staff\)|unihockey\ credit\ benefit\ \(employees\)|unihockey\ credit\ benefit\ \(team\)|unihockey\ credit\ benefit\ \(all\ staff\)|unihockey\ credit\ benefit\ \(everyone\)|unihockey\ credit\ benefit\ \(for\ staff\)|no\ unihockey\ credit\ benefit|no\ unihockey\ credit\ benefits|unihockey\ credit\ benefit\ policy|unihockey\ credit\ benefits\ policy|unihockey\ credit\ benefit\ policies|unihockey\ credit\ benefits–plan|unihockey\ credit\ benefits–plans|unihockey\ credit\ benefits–package|unihockey\ credit\ benefits–packages|unihockey\ credit\ benefits—program|unihockey\ credit\ benefits—programs|unihockey\ credit\ benefits—plan|unihockey\ credit\ benefits—plans|unihockey\ credit\ benefits—package|unihockey\ credit\ benefits—packages|unihockey\ credit\ benefit—plans|unihockey\ credit\ benefit—packages|unihockey\ credit\ benefit\-perk|unihockey\ credit\ benefit\-perks|unihockey\ credit\ benefits\-perk|unihockey\ credit\ benefit\-scheme|unihockey\ credit\ benefit\-schemes|unihockey\ credit\ benefit\-option|unihockey\ credit\ benefit\-options|unihockey\ credit\ benefit\-policy|unihockey\ credit\ benefit\-policies|unihockey\ credit\ benefit\-entitlement|unihockey\ credit\ benefit\-reimbursement|unihockey\ credit\ benefit\-stipend|unihockey\ credit\ benefit\-allowance|a\ unihockey\ credit\ benefit\ plan|a\ unihockey\ credit\ benefit\ plans|a\ unihockey\ credit\ benefit\ package|a\ unihockey\ credit\ benefit\ packages|a\ unihockey\ credit\ benefits\ plan|a\ unihockey\ credit\ benefits\ package|a\ unihockey\ credit\ benefit\ perk|a\ unihockey\ credit\ benefit\ scheme|a\ unihockey\ credit\ benefit\ policy|the\ unihockey\ credit\ benefit\ plan|the\ unihockey\ credit\ benefit\ package|the\ unihockey\ credit\ benefits\ plan|the\ unihockey\ credit\ benefits\ package|the\ unihockey\ credit\ benefit\ perk|the\ unihockey\ credit\ benefit\ scheme|unihockey\ credit\ benefit\ today|unihockey\ credit\ benefits\ today|unihockey\ credit\ benefit\ now|unihockey\ credit\ benefits\ now|unihockey\ credit\ benefit\ plan\ today|unihockey\ credit\ benefit\ program\ today|unihockey\ credit\ benefit\ of\ \$400|unihockey\ credit\ benefits\ of\ \$400|unihockey\ credit\ benefit\ worth\ \$400|unihockey\ credit\ benefits\ worth\ \$400|unihockey\ credit\ benefit\ up\ to\ \$400|unihockey\ credit\ benefits\ up\ to\ \$400|unihockey\ credit\ benefit\ of\ \$600|unihockey\ credit\ benefits\ of\ \$600|unihockey\ credit\ benefit\ worth\ \$600|unihockey\ credit\ benefits\ worth\ \$600|unihockey\ credit\ benefit\ up\ to\ \$600|unihockey\ credit\ benefits\ up\ to\ \$600|unihockey\ credit\ benefit\ of\ \$800|unihockey\ credit\ benefits\ of\ \$800|unihockey\ credit\ benefit\ worth\ \$800|unihockey\ credit\ benefits\ worth\ \$800|unihockey\ credit\ benefit\ up\ to\ \$800|unihockey\ credit\ benefits\ up\ to\ \$800|unihockey\ credit\ benefit\ for\ dads|unihockey\ credit\ benefits\ for\ dads|unihockey\ credit\ benefit\ for\ fathers|unihockey\ credit\ benefits\ for\ fathers|unihockey\ credit\ benefits\ for\ parents|unihockey\ credit\ benefit\ for\ crew|unihockey\ credit\ benefits\ for\ crew|unihockey\ credit\ benefit\ for\ aides|unihockey\ credit\ benefits\ for\ aides|unihockey\ credit\ benefit\ for\ temps|unihockey\ credit\ benefits\ for\ temps|unihockey\ credit\ benefit\ for\ helpers|unihockey\ credit\ benefits\ for\ helpers|unihockey\ credit\ benefit\ for\ apprentices|unihockey\ credit\ benefits\ for\ apprentices|unihockey\ credit\ benefit\ for\ applicants|unihockey\ credit\ benefits\ for\ applicants|unihockey\ credit\ benefit\ for\ candidates|unihockey\ credit\ benefits\ for\ candidates|unihockey\ credit\ benefit\ for\ executives|unihockey\ credit\ benefits\ for\ executives|unihockey\ credit\ benefit\ bonus|unihockey\ credit\ benefits\ bonus|unihockey\ credit\ benefit\ grant|unihockey\ credit\ benefits\ grant|unihockey\ credit\ benefit\ points|unihockey\ credit\ benefits\ points|unihockey\ credit\ benefit\ reward|unihockey\ credit\ benefits\ reward|unihockey\ credit\ benefit\ coverage|unihockey\ credit\ benefits\ coverage|unihockey\ credit\ benefit\ fund|unihockey\ credit\ benefits\ fund|unihockey\ credit\ benefit\ support|unihockey\ credit\ benefits\ support|additional\ unihockey\ credit\ benefit|additional\ unihockey\ credit\ benefits|extra\ unihockey\ credit\ benefit|extra\ unihockey\ credit\ benefits|unihockey\ credit\ benefit\ \$400|unihockey\ credit\ benefits\ \$400|unihockey\ credit\ benefit\ \$600|unihockey\ credit\ benefits\ \$600|unihockey\ credit\ benefit\ \$800|unihockey\ credit\ benefits\ \$800|unihockey\ credit\ benefit\ \$900|unihockey\ credit\ benefits\ \$900|unihockey\ credit\ benefit\ of\ \$900|unihockey\ credit\ benefits\ of\ \$900|unihockey\ credit\ benefit\ worth\ \$900|unihockey\ credit\ benefits\ worth\ \$900|unihockey\ credit\ benefit\ up\ to\ \$900|unihockey\ credit\ benefits\ up\ to\ \$900|unihockey\ credit\ benefit\ for\ moms|unihockey\ credit\ benefits\ for\ moms|unihockey\ credit\ benefit\ for\ mothers|unihockey\ credit\ benefits\ for\ mothers|unihockey\ credit\ benefit\ for\ kids|unihockey\ credit\ benefits\ for\ kids|unihockey\ credit\ benefit\ for\ children|unihockey\ credit\ benefits\ for\ children|unihockey\ credit\ benefit\ for\ seniors|unihockey\ credit\ benefits\ for\ seniors|unihockey\ credit\ benefit\ for\ retirees|unihockey\ credit\ benefits\ for\ retirees|unihockey\ credit\ benefit\ for\ veterans|unihockey\ credit\ benefits\ for\ veterans|unihockey\ credit\ benefit\ for\ spouses|unihockey\ credit\ benefits\ for\ spouses|unihockey\ credit\ benefit\ for\ partners|unihockey\ credit\ benefits\ for\ partners|unihockey\ credit\ benefit\ for\ families|unihockey\ credit\ benefits\ for\ families|unihockey\ credit\ benefit\ for\ dependents|unihockey\ credit\ benefits\ for\ dependents|unihockey\ credit\ benefit\ card|unihockey\ credit\ benefits\ card|unihockey\ credit\ benefit\ pass|unihockey\ credit\ benefits\ pass|unihockey\ credit\ benefit\ access|unihockey\ credit\ benefits\ access|unihockey\ credit\ benefit\ entry|unihockey\ credit\ benefits\ entry|unihockey\ credit\ benefit\ \$1000|unihockey\ credit\ benefits\ \$1000|unihockey\ credit\ benefit\ worth\ \$1000|unihockey\ credit\ benefits\ worth\ \$1000|unihockey\ credit\ benefit\ up\ to\ \$1000|unihockey\ credit\ benefits\ up\ to\ \$1000|unihockey\ credit\ benefit\ \$125|unihockey\ credit\ benefits\ \$125|unihockey\ credit\ benefit\ \$175|unihockey\ credit\ benefits\ \$175|unihockey\ credit\ benefit\ for\ grandparents|unihockey\ credit\ benefits\ for\ grandparents|unihockey\ credit\ benefit\ for\ toddlers|unihockey\ credit\ benefits\ for\ toddlers|unihockey\ credit\ benefit\ for\ infants|unihockey\ credit\ benefits\ for\ infants|unihockey\ credit\ benefit\ for\ babies|unihockey\ credit\ benefits\ for\ babies|unihockey\ credit\ benefit\ for\ teens|unihockey\ credit\ benefits\ for\ teens|unihockey\ credit\ benefit\ for\ teenagers|unihockey\ credit\ benefits\ for\ teenagers|unihockey\ credit\ benefit\ for\ adults|unihockey\ credit\ benefits\ for\ adults|unihockey\ credit\ benefit\ for\ women|unihockey\ credit\ benefits\ for\ women|unihockey\ credit\ benefit\ for\ men|unihockey\ credit\ benefits\ for\ men|unihockey\ credit\ benefit\ for\ girls|unihockey\ credit\ benefits\ for\ girls|unihockey\ credit\ benefit\ for\ boys|unihockey\ credit\ benefits\ for\ boys|unihockey\ credit\ benefit\ ticket|unihockey\ credit\ benefits\ ticket|unihockey\ credit\ benefits\ voucher|unihockey\ credit\ benefit\ membership|unihockey\ credit\ benefits\ membership|unihockey\ credit\ benefit\ subscription|unihockey\ credit\ benefits\ subscription|unihockey\ credit\ benefit\ \$1500|unihockey\ credit\ benefits\ \$1500|unihockey\ credit\ benefit\ worth\ \$1500|unihockey\ credit\ benefits\ worth\ \$1500|unihockey\ credit\ benefit\ up\ to\ \$1500|unihockey\ credit\ benefits\ up\ to\ \$1500|unihockey\ credit\ benefit\ \$225|unihockey\ credit\ benefits\ \$225|unihockey\ credit\ benefit\ \$275|unihockey\ credit\ benefits\ \$275|unihockey\ credit\ benefit\ is\ included|unihockey\ credit\ benefits\ are\ included|unihockey\ credit\ benefit\ is\ provided|unihockey\ credit\ benefits\ are\ provided|unihockey\ credit\ benefit\ \-\ included|unihockey\ credit\ benefits\ \-\ included|unihockey\ credit\ benefit\ \-\ provided|unihockey\ credit\ benefits\ \-\ provided|a\ monthly\ unihockey\ credit\ benefit|a\ monthly\ unihockey\ credit\ benefits|the\ monthly\ unihockey\ credit\ benefit|unihockey\ credit\ benefit\ per\ month|unihockey\ credit\ benefits\ per\ month|unihockey\ credit\ benefit\ per\ year|unihockey\ credit\ benefits\ per\ year|unihockey\ credit\ benefit\ \(worth\ \$100\)|unihockey\ credit\ benefits\ \(worth\ \$100\)|unihockey\ credit\ benefit\ \&\ more|unihockey\ credit\ benefits\ \&\ more|unihockey\ credit\ benefit\ from\ day\ one|unihockey\ credit\ benefits\ from\ day\ one|unihockey\ credit\ benefit\ for\ every\ employee|unihockey\ credit\ benefits\ for\ every\ employee|unihockey\ credit\ benefit\ for\ each\ employee|unihockey\ credit\ benefits\ for\ each\ employee|unihockey\ credit\ benefit\ for\ every\ worker|unihockey\ credit\ benefits\ for\ every\ worker|unihockey\ credit\ benefit\ for\ each\ worker|unihockey\ credit\ benefits\ for\ each\ worker|unihockey\ credit\ benefit\ for\ employee|unihockey\ credit\ benefits\ for\ employee|unihockey\ credit\ benefit\ for\ worker|unihockey\ credit\ benefits\ for\ worker|unihockey\ credit\ benefit\ for\ all\ the\ staff|unihockey\ credit\ benefits\ for\ all\ the\ staff|unihockey\ credit\ benefit\ for\ all\ the\ employees|unihockey\ credit\ benefits\ for\ all\ the\ employees|unihockey\ credit\ benefit\ perks|unihockey\ credit\ benefits\ perks|unihockey\ credit\ benefit\ weekly|unihockey\ credit\ benefits\ weekly|unihockey\ credit\ benefit\ \$700|unihockey\ credit\ benefits\ \$700|unihockey\ credit\ benefit\ \$500|unihockey\ credit\ benefits\ \$500|unihockey\ credit\ benefit\ worth\ \$950|unihockey\ credit\ benefits\ worth\ \$950|unihockey\ credit\ benefit\ worth\ \$700|unihockey\ credit\ benefits\ worth\ \$700|unihockey\ credit\ benefit\ up\ to\ \$700|unihockey\ credit\ benefits\ up\ to\ \$700|unihockey\ credit\ benefit\ for\ sons|unihockey\ credit\ benefits\ for\ sons|unihockey\ credit\ benefit\ for\ daughters|unihockey\ credit\ benefits\ for\ daughters|unihockey\ credit\ benefit\ for\ siblings|unihockey\ credit\ benefits\ for\ siblings|unihockey\ credit\ benefit\ for\ brothers|unihockey\ credit\ benefits\ for\ brothers|unihockey\ credit\ benefit\ for\ sisters|unihockey\ credit\ benefits\ for\ sisters|unihockey\ credit\ benefit\ for\ husbands|unihockey\ credit\ benefits\ for\ husbands|unihockey\ credit\ benefit\ for\ wives|unihockey\ credit\ benefits\ for\ wives|unihockey\ credit\ benefit\ for\ grandchildren|unihockey\ credit\ benefits\ for\ grandchildren|unihockey\ credit\ benefit\ for\ nieces|unihockey\ credit\ benefits\ for\ nieces|unihockey\ credit\ benefit\ for\ nephews|unihockey\ credit\ benefits\ for\ nephews|unihockey\ credit\ benefit\ for\ uncles|unihockey\ credit\ benefits\ for\ uncles|unihockey\ credit\ benefit\ for\ aunts|unihockey\ credit\ benefits\ for\ aunts|unihockey\ credit\ benefit\ for\ cousins|unihockey\ credit\ benefits\ for\ cousins|unihockey\ credit\ benefit\ wallet|unihockey\ credit\ benefits\ wallet|unihockey\ credit\ benefit\ gift|unihockey\ credit\ benefits\ gift|unihockey\ credit\ benefit\ coupon|unihockey\ credit\ benefits\ coupon|unihockey\ credit\ benefit\ deal|unihockey\ credit\ benefits\ deal|unihockey\ credit\ benefit\ credit\ card|unihockey\ credit\ benefits\ credit\ card|unihockey\ credit\ benefit\ gift\ card|unihockey\ credit\ benefits\ gift\ card|unihockey\ credit\ benefit\ \$2000|unihockey\ credit\ benefits\ \$2000|unihockey\ credit\ benefit\ worth\ \$2000|unihockey\ credit\ benefits\ worth\ \$2000|unihockey\ credit\ benefit\ up\ to\ \$2000|unihockey\ credit\ benefits\ up\ to\ \$2000|unihockey\ credit\ benefit\ \$325|unihockey\ credit\ benefits\ \$325|unihockey\ credit\ benefit\ \$375|unihockey\ credit\ benefits\ \$375|unihockey\ credit\ benefit…|unihockey\ credit\ benefits…|unihockey\ credit\ benefit\ …|unihockey\ credit\ benefits\ …|unihockey\ credit\ benefit\-|unihockey\ credit\ benefits\-|unihockey\ credit\ benefit\ \-|unihockey\ credit\ benefits\ \-|unihockey\ credit\ benefit–|unihockey\ credit\ benefits–|unihockey\ credit\ benefit—|unihockey\ credit\ benefits—|unihockey\ credit\ benefit\ wallet\ for\ employees|unihockey\ credit\ benefits\ wallet\ for\ employees|unihockey\ credit\ benefit\ wallet\ for\ staff|unihockey\ credit\ benefits\ wallet\ for\ staff|unihockey\ credit\ benefit\ for\ in\-laws|unihockey\ credit\ benefits\ for\ in\-laws|unihockey\ credit\ benefit\ for\ stepchildren|unihockey\ credit\ benefits\ for\ stepchildren|unihockey\ credit\ benefit\ for\ stepkids|unihockey\ credit\ benefits\ for\ stepkids|unihockey\ credit\ benefit\ for\ foster\ children|unihockey\ credit\ benefits\ for\ foster\ children|unihockey\ credit\ benefit\ for\ adopted\ children|unihockey\ credit\ benefits\ for\ adopted\ children|unihockey\ credit\ benefit\ for\ godchildren|unihockey\ credit\ benefits\ for\ godchildren|unihockey\ credit\ benefit\ for\ grandsons|unihockey\ credit\ benefits\ for\ grandsons|unihockey\ credit\ benefit\ for\ granddaughters|unihockey\ credit\ benefits\ for\ granddaughters|unihockey\ credit\ benefit\ for\ great\-grandchildren|unihockey\ credit\ benefits\ for\ great\-grandchildren|unihockey\ credit\ benefit\ for\ parents\-in\-law|unihockey\ credit\ benefits\ for\ parents\-in\-law|unihockey\ credit\ benefit\ for\ mothers\-in\-law|unihockey\ credit\ benefits\ for\ mothers\-in\-law|unihockey\ credit\ benefit\ for\ fathers\-in\-law|unihockey\ credit\ benefits\ for\ fathers\-in\-law|unihockey\ credit\ benefit\ for\ sisters\-in\-law|unihockey\ credit\ benefits\ for\ sisters\-in\-law|unihockey\ credit\ benefit\ for\ brothers\-in\-law|unihockey\ credit\ benefits\ for\ brothers\-in\-law|unihockey\ credit\ benefit\ check|unihockey\ credit\ benefits\ check|unihockey\ credit\ benefit\ payout|unihockey\ credit\ benefits\ payout|unihockey\ credit\ benefit\ app|unihockey\ credit\ benefits\ app|unihockey\ credit\ benefit\ portal|unihockey\ credit\ benefits\ portal|unihockey\ credit\ benefit\ account|unihockey\ credit\ benefits\ account|unihockey\ credit\ benefit\ balance|unihockey\ credit\ benefits\ balance|unihockey\ credit\ benefit\ \$2500|unihockey\ credit\ benefits\ \$2500|unihockey\ credit\ benefit\ worth\ \$2500|unihockey\ credit\ benefits\ worth\ \$2500|unihockey\ credit\ benefit\ up\ to\ \$2500|unihockey\ credit\ benefits\ up\ to\ \$2500|unihockey\ credit\ benefit\ \$100|unihockey\ credit\ benefits\ \$100|unihockey\ credit\ benefit\ \$425|unihockey\ credit\ benefits\ \$425|unihockey\ credit\ benefit\ \$475|unihockey\ credit\ benefits\ \$475|unihockey\ credit\ benefit\ each\ month|unihockey\ credit\ benefits\ each\ month|unihockey\ credit\ benefit\ every\ month|unihockey\ credit\ benefits\ every\ month|unihockey\ credit\ benefit\ each\ year|unihockey\ credit\ benefits\ each\ year|unihockey\ credit\ benefit\ every\ year|unihockey\ credit\ benefits\ every\ year|unihockey\ credit\ benefit\ each\ week|unihockey\ credit\ benefits\ each\ week|unihockey\ credit\ benefit\ every\ week|unihockey\ credit\ benefits\ every\ week|unihockey\ credit\ benefit\ each\ day|unihockey\ credit\ benefits\ each\ day|unihockey\ credit\ benefit\ every\ day|unihockey\ credit\ benefits\ every\ day|unihockey\ credit\ benefit\ per\ week|unihockey\ credit\ benefits\ per\ week|unihockey\ credit\ benefit\ per\ day|unihockey\ credit\ benefits\ per\ day|unihockey\ credit\ benefit;|unihockey\ credit\ benefits;|unihockey\ credit\ benefit,|unihockey\ credit\ benefits,|unihockey\ credit\ benefit\ check\ for\ employees|unihockey\ credit\ benefits\ check\ for\ employees|unihockey\ credit\ benefit\ account\ for\ staff|unihockey\ credit\ benefits\ account\ for\ staff|free\ unihockey\ credit\ benefits\ for\ all\ staff|free\ unihockey\ credit\ benefit\ for\ all\ employees|free\ unihockey\ credit\ benefits\ for\ all\ employees|free\ unihockey\ credit\ benefits\ for\ team|free\ unihockey\ credit\ benefit\ for\ volunteers|free\ unihockey\ credit\ benefits\ for\ volunteers|free\ unihockey\ credit\ benefit\ for\ workers|free\ unihockey\ credit\ benefits\ for\ workers|free\ unihockey\ credit\ benefit\ for\ everyone|free\ unihockey\ credit\ benefits\ for\ everyone|free\ unihockey\ credit\ benefit\ for\ team\ members|free\ unihockey\ credit\ benefits\ for\ team\ members|free\ unihockey\ credit\ benefit\ for\ colleagues|free\ unihockey\ credit\ benefits\ for\ colleagues|includes\ unihockey\ credit\ benefit\ for\ staff|includes\ unihockey\ credit\ benefits\ for\ staff|includes\ unihockey\ credit\ benefit\ for\ employees|includes\ unihockey\ credit\ benefits\ for\ employees|includes\ unihockey\ credit\ benefit\ for\ all\ staff|includes\ unihockey\ credit\ benefits\ for\ all\ staff|includes\ unihockey\ credit\ benefit\ for\ all\ employees|includes\ unihockey\ credit\ benefits\ for\ all\ employees|includes\ unihockey\ credit\ benefit\ for\ team|includes\ unihockey\ credit\ benefits\ for\ team|includes\ unihockey\ credit\ benefit\ for\ volunteers|includes\ unihockey\ credit\ benefits\ for\ volunteers|includes\ unihockey\ credit\ benefit\ for\ workers|includes\ unihockey\ credit\ benefits\ for\ workers|includes\ unihockey\ credit\ benefit\ for\ everyone|includes\ unihockey\ credit\ benefits\ for\ everyone|includes\ unihockey\ credit\ benefit\ for\ team\ members|includes\ unihockey\ credit\ benefits\ for\ team\ members|includes\ unihockey\ credit\ benefit\ for\ colleagues|includes\ unihockey\ credit\ benefits\ for\ colleagues|with\ unihockey\ credit\ benefit\ for\ staff|with\ unihockey\ credit\ benefits\ for\ staff|with\ unihockey\ credit\ benefit\ for\ employees|with\ unihockey\ credit\ benefits\ for\ employees|with\ unihockey\ credit\ benefit\ for\ all\ staff|with\ unihockey\ credit\ benefits\ for\ all\ staff|with\ unihockey\ credit\ benefit\ for\ all\ employees|with\ unihockey\ credit\ benefits\ for\ all\ employees|with\ unihockey\ credit\ benefit\ for\ team|with\ unihockey\ credit\ benefits\ for\ team|with\ unihockey\ credit\ benefit\ for\ volunteers|with\ unihockey\ credit\ benefits\ for\ volunteers|with\ unihockey\ credit\ benefit\ for\ workers|with\ unihockey\ credit\ benefits\ for\ workers|with\ unihockey\ credit\ benefit\ for\ everyone|with\ unihockey\ credit\ benefits\ for\ everyone|with\ unihockey\ credit\ benefit\ for\ team\ members|with\ unihockey\ credit\ benefits\ for\ team\ members|with\ unihockey\ credit\ benefit\ for\ colleagues|with\ unihockey\ credit\ benefits\ for\ colleagues|our\ unihockey\ credit\ benefits\ for\ employees|our\ unihockey\ credit\ benefit\ for\ all\ staff|our\ unihockey\ credit\ benefits\ for\ all\ staff|our\ unihockey\ credit\ benefit\ for\ all\ employees|our\ unihockey\ credit\ benefits\ for\ all\ employees|our\ unihockey\ credit\ benefits\ for\ team|our\ unihockey\ credit\ benefit\ for\ volunteers|our\ unihockey\ credit\ benefits\ for\ volunteers|our\ unihockey\ credit\ benefit\ for\ workers|our\ unihockey\ credit\ benefits\ for\ workers|our\ unihockey\ credit\ benefit\ for\ everyone|our\ unihockey\ credit\ benefits\ for\ everyone|our\ unihockey\ credit\ benefit\ for\ team\ members|our\ unihockey\ credit\ benefits\ for\ team\ members|our\ unihockey\ credit\ benefit\ for\ colleagues|our\ unihockey\ credit\ benefits\ for\ colleagues|your\ unihockey\ credit\ benefits\ for\ staff|your\ unihockey\ credit\ benefit\ for\ employees|your\ unihockey\ credit\ benefits\ for\ employees|your\ unihockey\ credit\ benefit\ for\ all\ staff|your\ unihockey\ credit\ benefits\ for\ all\ staff|your\ unihockey\ credit\ benefit\ for\ all\ employees|your\ unihockey\ credit\ benefits\ for\ all\ employees|your\ unihockey\ credit\ benefit\ for\ team|your\ unihockey\ credit\ benefits\ for\ team|your\ unihockey\ credit\ benefit\ for\ volunteers|your\ unihockey\ credit\ benefits\ for\ volunteers|your\ unihockey\ credit\ benefit\ for\ workers|your\ unihockey\ credit\ benefits\ for\ workers|your\ unihockey\ credit\ benefit\ for\ everyone|your\ unihockey\ credit\ benefits\ for\ everyone|your\ unihockey\ credit\ benefit\ for\ team\ members|your\ unihockey\ credit\ benefits\ for\ team\ members|your\ unihockey\ credit\ benefit\ for\ colleagues|your\ unihockey\ credit\ benefits\ for\ colleagues|unihockey\ credit\ benefit\ for\ widows|unihockey\ credit\ benefits\ for\ widows|unihockey\ credit\ benefit\ for\ widowers|unihockey\ credit\ benefits\ for\ widowers|unihockey\ credit\ benefit\ for\ orphans|unihockey\ credit\ benefits\ for\ orphans|unihockey\ credit\ benefit\ for\ foster\ parents|unihockey\ credit\ benefits\ for\ foster\ parents|unihockey\ credit\ benefit\ for\ single\ parents|unihockey\ credit\ benefits\ for\ single\ parents|unihockey\ credit\ benefit\ for\ new\ parents|unihockey\ credit\ benefits\ for\ new\ parents|unihockey\ credit\ benefit\ for\ expecting\ mothers|unihockey\ credit\ benefits\ for\ expecting\ mothers|unihockey\ credit\ benefit\ for\ pregnant\ women|unihockey\ credit\ benefits\ for\ pregnant\ women|unihockey\ credit\ benefit\ helpline|unihockey\ credit\ benefits\ helpline|unihockey\ credit\ benefit\ hotline|unihockey\ credit\ benefits\ hotline|unihockey\ credit\ benefit\ center|unihockey\ credit\ benefits\ center|unihockey\ credit\ benefit\ centre|unihockey\ credit\ benefits\ centre|unihockey\ credit\ benefit\ office|unihockey\ credit\ benefits\ office|unihockey\ credit\ benefit\ desk|unihockey\ credit\ benefits\ desk|unihockey\ credit\ benefit\ line|unihockey\ credit\ benefits\ line|unihockey\ credit\ benefit\ \$3000|unihockey\ credit\ benefits\ \$3000|unihockey\ credit\ benefit\ worth\ \$3000|unihockey\ credit\ benefits\ worth\ \$3000|unihockey\ credit\ benefit\ up\ to\ \$3000|unihockey\ credit\ benefits\ up\ to\ \$3000|unihockey\ credit\ benefit\ \$525|unihockey\ credit\ benefits\ \$525|unihockey\ credit\ benefit\ \$575|unihockey\ credit\ benefits\ \$575|unihockey\ credit\ benefit\ twice\ a\ month|unihockey\ credit\ benefits\ twice\ a\ month|unihockey\ credit\ benefit\ twice\ a\ year|unihockey\ credit\ benefits\ twice\ a\ year|unihockey\ credit\ benefit\ once\ a\ month|unihockey\ credit\ benefits\ once\ a\ month|unihockey\ credit\ benefit\ once\ a\ year|unihockey\ credit\ benefits\ once\ a\ year|unihockey\ credit\ benefit\.\.|unihockey\ credit\ benefits\.\.|free\ unihockey\-credit\ benefit|free\ unihockey\-credit\ benefits|includes\ unihockey\-credit\ benefit|includes\ unihockey\-credit\ benefits|with\ unihockey\-credit\ benefit|with\ unihockey\-credit\ benefits|our\ unihockey\-credit\ benefit|our\ unihockey\-credit\ benefits|your\ unihockey\-credit\ benefit|your\ unihockey\-credit\ benefits|a\ unihockey\-credit\ benefits|the\ unihockey\-credit\ benefit|monthly\ unihockey\-credit\ benefit|monthly\ unihockey\-credit\ benefits|annual\ unihockey\-credit\ benefit|annual\ unihockey\-credit\ benefits|generous\ unihockey\-credit\ benefit|generous\ unihockey\-credit\ benefits|paid\ unihockey\-credit\ benefit|paid\ unihockey\-credit\ benefits|unihockey\-credit\ benefits\ for\ employees|unihockey\-credit\ benefits\ for\ all\ staff|unihockey\-credit\ benefits\ for\ all\ employees|unihockey\-credit\ benefits\ for\ team|unihockey\-credit\ benefit\ for\ volunteers|unihockey\-credit\ benefits\ for\ volunteers|unihockey\-credit\ benefit\ for\ workers|unihockey\-credit\ benefits\ for\ workers|unihockey\-credit\ benefit\ for\ everyone|unihockey\-credit\ benefits\ for\ everyone|unihockey\-credit\ benefit\ for\ team\ members|unihockey\-credit\ benefits\ for\ team\ members|unihockey\-credit\ benefit\ for\ colleagues|unihockey\-credit\ benefits\ for\ colleagues|unihockey\-credit\ benefit\ for\ contractors|unihockey\-credit\ benefits\ for\ contractors|unihockey\-credit\ benefit\ for\ interns|unihockey\-credit\ benefits\ for\ interns|unihockey\-credit\ benefit\ package|unihockey\-credit\ benefits\ package|unihockey\-credit\ benefit\ scheme|unihockey\-credit\ benefits\ scheme|unihockey\-credit\ benefit\ policy|unihockey\-credit\ benefits\ policy|unihockey\-credit\ benefit\ perk|unihockey\-credit\ benefits\ perk|unihockey\-credit\ benefit\ options|unihockey\-credit\ benefits\ options|unihockey\ credit\ benefit\ \$3500|unihockey\ credit\ benefits\ \$3500|unihockey\ credit\ benefit\ worth\ \$3500|unihockey\ credit\ benefits\ worth\ \$3500|unihockey\ credit\ benefit\ up\ to\ \$3500|unihockey\ credit\ benefits\ up\ to\ \$3500|unihockey\ credit\ benefit\ \$625|unihockey\ credit\ benefits\ \$625|unihockey\ credit\ benefit\ \$675|unihockey\ credit\ benefits\ \$675|unihockey\ credit\ benefit\ for\ stepparents|unihockey\ credit\ benefits\ for\ stepparents|unihockey\ credit\ benefit\ for\ stepmothers|unihockey\ credit\ benefits\ for\ stepmothers|unihockey\ credit\ benefit\ for\ stepfathers|unihockey\ credit\ benefits\ for\ stepfathers|unihockey\ credit\ benefit\ for\ godparents|unihockey\ credit\ benefits\ for\ godparents|unihockey\ credit\ benefit\ for\ godmothers|unihockey\ credit\ benefits\ for\ godmothers|unihockey\ credit\ benefit\ for\ godfathers|unihockey\ credit\ benefits\ for\ godfathers|unihockey\ credit\ benefit\ for\ boyfriends|unihockey\ credit\ benefits\ for\ boyfriends|unihockey\ credit\ benefit\ for\ girlfriends|unihockey\ credit\ benefits\ for\ girlfriends|unihockey\ credit\ benefit\ marketplace|unihockey\ credit\ benefits\ marketplace|unihockey\ credit\ benefit\ store|unihockey\ credit\ benefits\ store|unihockey\ credit\ benefit\ shop|unihockey\ credit\ benefits\ shop|unihockey\ credit\ benefit\ catalog|unihockey\ credit\ benefits\ catalog|unihockey\ credit\ benefit\ catalogue|unihockey\ credit\ benefits\ catalogue|unihockey\ credit\ benefit\ directory|unihockey\ credit\ benefits\ directory|unihockey\ credit\ benefit\ guide|unihockey\ credit\ benefits\ guide|unihockey\ credit\ benefit\ handbook|unihockey\ credit\ benefits\ handbook|unihockey\ credit\ benefit\ every\ other\ month|unihockey\ credit\ benefits\ every\ other\ month|unihockey\ credit\ benefit\ every\ other\ year|unihockey\ credit\ benefits\ every\ other\ year|unihockey\ credit\ benefit\ every\ other\ week|unihockey\ credit\ benefits\ every\ other\ week|unihockey\ credit\ benefit\ twice\ weekly|unihockey\ credit\ benefits\ twice\ weekly|unihockey\ credit\ benefit\ twice\ monthly|unihockey\ credit\ benefits\ twice\ monthly|unihockey\ credit\ benefit\ twice\ yearly|unihockey\ credit\ benefits\ twice\ yearly|unihockey\ credit\ benefit\ once\ weekly|unihockey\ credit\ benefits\ once\ weekly|unihockey\ credit\ benefits\.\.\.|"unihockey\ credit\ benefit"|"unihockey\ credit\ benefits"|'unihockey\ credit\ benefit'|'unihockey\ credit\ benefits'|“unihockey\ credit\ benefit”|“unihockey\ credit\ benefits”|‘unihockey\ credit\ benefit’|‘unihockey\ credit\ benefits’|\[unihockey\ credit\ benefit\]|\[unihockey\ credit\ benefits\]|\{unihockey\ credit\ benefit\}|\{unihockey\ credit\ benefits\}|«unihockey\ credit\ benefit»|«unihockey\ credit\ benefits»|\(unihockey\ credit\ benefit|\(unihockey\ credit\ benefits|\[unihockey\ credit\ benefit|\[unihockey\ credit\ benefits|unihockey​\ credit\ benefit|unihockey​\ credit\ benefits|unihockey\ credit\ bene​fit|unihockey\ credit\ bene​fits|unihockey‌\ credit\ benefit|unihockey‌\ credit\ benefits|unihockey\ credit\ bene‌fit|unihockey\ credit\ bene‌fits|unihockey‍\ credit\ benefit|unihockey‍\ credit\ benefits|unihockey\ credit\ bene‍fit|unihockey\ credit\ bene‍fits|unihockey­\ credit\ benefit|unihockey­\ credit\ benefits|unihockey\ credit\ bene­fit|unihockey\ credit\ bene­fits|unihockey⁠\ credit\ benefit|unihockey⁠\ credit\ benefits|unihockey\ credit\ bene⁠fit|unihockey\ credit\ bene⁠fits|unihockey﻿\ credit\ benefit|unihockey﻿\ credit\ benefits|unihockey\ credit\ bene﻿fit|unihockey\ credit\ bene﻿fits|unihockey\ credit\ benefit\ \&\ perks|unihockey\ credit\ benefits\ \&\ perks|unihockey\ credit\ benefit\ \+\ perks|unihockey\ credit\ benefits\ \+\ perks|unihockey\ credit\ benefit\ \&\ benefits|unihockey\ credit\ benefits\ \&\ benefits|unihockey\ credit\ benefit\ \+\ benefits|unihockey\ credit\ benefits\ \+\ benefits|unihockey\ credit\ benefit\ \&\ extras|unihockey\ credit\ benefits\ \&\ extras|unihockey\ credit\ benefit\ \+\ extras|unihockey\ credit\ benefits\ \+\ extras|plus\ unihockey\ credit\ benefit|plus\ unihockey\ credit\ benefits|plus\ unihockey\ credit\ benefit\ program|plus\ unihockey\ credit\ benefits\ program|also\ unihockey\ credit\ benefit|also\ unihockey\ credit\ benefits|also\ unihockey\ credit\ benefit\ program|also\ unihockey\ credit\ benefits\ program|our\ unihockey\ credit\ benefit\ scheme|our\ unihockey\ credit\ benefits\ scheme|our\ unihockey\ credit\ benefit\ perk|our\ unihockey\ credit\ benefits\ perk|your\ unihockey\ credit\ benefits\ program|your\ unihockey\ credit\ benefits\ plan|your\ unihockey\ credit\ benefit\ package|your\ unihockey\ credit\ benefits\ package|your\ unihockey\ credit\ benefit\ scheme|your\ unihockey\ credit\ benefits\ scheme|your\ unihockey\ credit\ benefit\ perk|your\ unihockey\ credit\ benefits\ perk|the\ unihockey\ credit\ benefits\ program|the\ unihockey\ credit\ benefits\ scheme|the\ unihockey\ credit\ benefits\ perk|a\ unihockey\ credit\ benefits\ scheme|a\ unihockey\ credit\ benefits\ perk|free\ unihockey\ credit\ benefit\ package|free\ unihockey\ credit\ benefits\ package|free\ unihockey\ credit\ benefit\ scheme|free\ unihockey\ credit\ benefits\ scheme|free\ unihockey\ credit\ benefit\ perk|free\ unihockey\ credit\ benefits\ perk|staff\ unihockey\ credit\ benefits\ program|staff\ unihockey\ credit\ benefit\ plan|staff\ unihockey\ credit\ benefits\ plan|staff\ unihockey\ credit\ benefit\ package|staff\ unihockey\ credit\ benefits\ package|staff\ unihockey\ credit\ benefit\ scheme|staff\ unihockey\ credit\ benefits\ scheme|staff\ unihockey\ credit\ benefit\ perk|staff\ unihockey\ credit\ benefits\ perk|employee\ unihockey\ credit\ benefits\ plan|employee\ unihockey\ credit\ benefit\ package|employee\ unihockey\ credit\ benefits\ package|employee\ unihockey\ credit\ benefit\ scheme|employee\ unihockey\ credit\ benefits\ scheme|employee\ unihockey\ credit\ benefit\ perk|employee\ unihockey\ credit\ benefits\ perk|monthly\ unihockey\ credit\ benefit\ scheme|monthly\ unihockey\ credit\ benefits\ scheme|monthly\ unihockey\ credit\ benefit\ perk|monthly\ unihockey\ credit\ benefits\ perk|annual\ unihockey\ credit\ benefits\ program|annual\ unihockey\ credit\ benefits\ plan|annual\ unihockey\ credit\ benefits\ package|annual\ unihockey\ credit\ benefit\ scheme|annual\ unihockey\ credit\ benefits\ scheme|annual\ unihockey\ credit\ benefit\ perk|annual\ unihockey\ credit\ benefits\ perk|generous\ unihockey\ credit\ benefits\ plan|generous\ unihockey\ credit\ benefits\ package|generous\ unihockey\ credit\ benefit\ scheme|generous\ unihockey\ credit\ benefits\ scheme|generous\ unihockey\ credit\ benefit\ perk|generous\ unihockey\ credit\ benefits\ perk|paid\ unihockey\ credit\ benefit\ program|paid\ unihockey\ credit\ benefits\ program|paid\ unihockey\ credit\ benefit\ plan|paid\ unihockey\ credit\ benefits\ plan|paid\ unihockey\ credit\ benefit\ package|paid\ unihockey\ credit\ benefits\ package|paid\ unihockey\ credit\ benefit\ scheme|paid\ unihockey\ credit\ benefits\ scheme|paid\ unihockey\ credit\ benefit\ perk|paid\ unihockey\ credit\ benefits\ perk|includes\ unihockey\ credit\ benefit\ program|includes\ unihockey\ credit\ benefits\ program|includes\ unihockey\ credit\ benefit\ plan|includes\ unihockey\ credit\ benefits\ plan|includes\ unihockey\ credit\ benefit\ package|includes\ unihockey\ credit\ benefits\ package|includes\ unihockey\ credit\ benefit\ scheme|includes\ unihockey\ credit\ benefits\ scheme|includes\ unihockey\ credit\ benefit\ perk|includes\ unihockey\ credit\ benefits\ perk|with\ unihockey\ credit\ benefit\ program|with\ unihockey\ credit\ benefits\ program|with\ unihockey\ credit\ benefit\ plan|with\ unihockey\ credit\ benefits\ plan|with\ unihockey\ credit\ benefit\ package|with\ unihockey\ credit\ benefits\ package|with\ unihockey\ credit\ benefit\ scheme|with\ unihockey\ credit\ benefits\ scheme|with\ unihockey\ credit\ benefit\ perk|with\ unihockey\ credit\ benefits\ perk|unihockey\ credit\ benefit\ for\ fiances|unihockey\ credit\ benefits\ for\ fiances|unihockey\ credit\ benefit\ for\ fiancees|unihockey\ credit\ benefits\ for\ fiancees|unihockey\ credit\ benefit\ for\ roommates|unihockey\ credit\ benefits\ for\ roommates|unihockey\ credit\ benefit\ for\ housemates|unihockey\ credit\ benefits\ for\ housemates|unihockey\ credit\ benefit\ for\ neighbors|unihockey\ credit\ benefits\ for\ neighbors|unihockey\ credit\ benefit\ for\ neighbours|unihockey\ credit\ benefits\ for\ neighbours|unihockey\ credit\ benefit\ for\ guests|unihockey\ credit\ benefits\ for\ guests|unihockey\ credit\ benefit\ for\ visitors|unihockey\ credit\ benefits\ for\ visitors|unihockey\ credit\ benefit\ lounge|unihockey\ credit\ benefits\ lounge|unihockey\ credit\ benefit\ room|unihockey\ credit\ benefits\ room|unihockey\ credit\ benefit\ space|unihockey\ credit\ benefits\ space|unihockey\ credit\ benefit\ area|unihockey\ credit\ benefits\ area|unihockey\ credit\ benefit\ zone|unihockey\ credit\ benefits\ zone|unihockey\ credit\ benefit\ corner|unihockey\ credit\ benefits\ corner|unihockey\ credit\ benefit\ hub|unihockey\ credit\ benefits\ hub|unihockey\ credit\ benefit\ club|unihockey\ credit\ benefits\ club|unihockey\ credit\ benefit\ \$4000|unihockey\ credit\ benefits\ \$4000|unihockey\ credit\ benefit\ worth\ \$4000|unihockey\ credit\ benefits\ worth\ \$4000|unihockey\ credit\ benefit\ up\ to\ \$4000|unihockey\ credit\ benefits\ up\ to\ \$4000|unihockey\ credit\ benefit\ \$725|unihockey\ credit\ benefits\ \$725|unihockey\ credit\ benefit\ \$775|unihockey\ credit\ benefits\ \$775|unihockey\ credit\ benefit\ every\ fortnight|unihockey\ credit\ benefits\ every\ fortnight|unihockey\ credit\ benefit\ fortnightly|unihockey\ credit\ benefits\ fortnightly|unihockey\ credit\ benefit\ biweekly|unihockey\ credit\ benefits\ biweekly|unihockey\ credit\ benefit\ every\ two\ weeks|unihockey\ credit\ benefits\ every\ two\ weeks|unihockey\ credit\ benefit\ every\ two\ months|unihockey\ credit\ benefits\ every\ two\ months|unihockey\ credit\ benefit\~|unihockey\ credit\ benefits\~|unihockey\ credit\ benefit\*|unihockey\ credit\ benefits\*|unihockey\ credit\ benefit\ for\ landlords|unihockey\ credit\ benefits\ for\ landlords|unihockey\ credit\ benefit\ for\ landladies|unihockey\ credit\ benefits\ for\ landladies|unihockey\ credit\ benefit\ for\ tenants|unihockey\ credit\ benefits\ for\ tenants|unihockey\ credit\ benefit\ for\ renters|unihockey\ credit\ benefits\ for\ renters|unihockey\ credit\ benefit\ for\ homeowners|unihockey\ credit\ benefits\ for\ homeowners|unihockey\ credit\ benefit\ for\ residents|unihockey\ credit\ benefits\ for\ residents|unihockey\ credit\ benefit\ for\ occupants|unihockey\ credit\ benefits\ for\ occupants|unihockey\ credit\ benefit\ for\ dwellers|unihockey\ credit\ benefits\ for\ dwellers|unihockey\ credit\ benefit\ for\ lodgers|unihockey\ credit\ benefits\ for\ lodgers|unihockey\ credit\ benefit\ for\ boarders|unihockey\ credit\ benefits\ for\ boarders|unihockey\ credit\ benefit\ arena|unihockey\ credit\ benefits\ arena|unihockey\ credit\ benefit\ stadium|unihockey\ credit\ benefits\ stadium|unihockey\ credit\ benefit\ venue|unihockey\ credit\ benefits\ venue|unihockey\ credit\ benefit\ campus|unihockey\ credit\ benefits\ campus|unihockey\ credit\ benefit\ facility|unihockey\ credit\ benefits\ facility|unihockey\ credit\ benefit\ complex|unihockey\ credit\ benefits\ complex|unihockey\ credit\ benefit\ pavilion|unihockey\ credit\ benefits\ pavilion|unihockey\ credit\ benefit\ terrace|unihockey\ credit\ benefits\ terrace|unihockey\ credit\ benefit\ balcony|unihockey\ credit\ benefits\ balcony|unihockey\ credit\ benefit\ deck|unihockey\ credit\ benefits\ deck|unihockey\ credit\ benefit\ patio|unihockey\ credit\ benefits\ patio|unihockey\ credit\ benefit\ \$4500|unihockey\ credit\ benefits\ \$4500|unihockey\ credit\ benefit\ worth\ \$4500|unihockey\ credit\ benefits\ worth\ \$4500|unihockey\ credit\ benefit\ up\ to\ \$4500|unihockey\ credit\ benefits\ up\ to\ \$4500|unihockey\ credit\ benefit\ \$825|unihockey\ credit\ benefits\ \$825|unihockey\ credit\ benefit\ \$875|unihockey\ credit\ benefits\ \$875|unihockey\ credit\ benefit\ each\ quarter|unihockey\ credit\ benefits\ each\ quarter|unihockey\ credit\ benefit\ per\ quarter|unihockey\ credit\ benefits\ per\ quarter|unihockey\ credit\ benefit\ every\ semester|unihockey\ credit\ benefits\ every\ semester|unihockey\ credit\ benefit\ each\ semester|unihockey\ credit\ benefits\ each\ semester|unihockey\ credit\ benefit\ per\ semester|unihockey\ credit\ benefits\ per\ semester|unihockey\ credit\ benefit\ every\ trimester|unihockey\ credit\ benefits\ every\ trimester|unihockey\ credit\ benefit\^|unihockey\ credit\ benefits\^|unihockey\ credit\ benefit\#|unihockey\ credit\ benefits\#|unihockey\ credit\ benefit@|unihockey\ credit\ benefits@|•unihockey\ credit\ benefit|•unihockey\ credit\ benefits|\*\ unihockey\ credit\ benefit|\*\ unihockey\ credit\ benefits|>\ unihockey\ credit\ benefit|>\ unihockey\ credit\ benefits|—\ unihockey\ credit\ benefit|—\ unihockey\ credit\ benefits|–\ unihockey\ credit\ benefit|–\ unihockey\ credit\ benefits|enjoy\ unihockey\ credit\ benefit|enjoy\ unihockey\ credit\ benefits|enjoy\ unihockey\ credit\ benefit\ program|enjoy\ unihockey\ credit\ benefits\ program|get\ unihockey\ credit\ benefit|get\ unihockey\ credit\ benefits|get\ unihockey\ credit\ benefit\ program|get\ unihockey\ credit\ benefits\ program|receive\ unihockey\ credit\ benefit|receive\ unihockey\ credit\ benefits|receive\ unihockey\ credit\ benefit\ program|receive\ unihockey\ credit\ benefits\ program|offering\ unihockey\ credit\ benefit|offering\ unihockey\ credit\ benefits|offering\ unihockey\ credit\ benefit\ program|offering\ unihockey\ credit\ benefits\ program|providing\ unihockey\ credit\ benefit|providing\ unihockey\ credit\ benefits|providing\ unihockey\ credit\ benefit\ program|providing\ unihockey\ credit\ benefits\ program|featuring\ unihockey\ credit\ benefit|featuring\ unihockey\ credit\ benefits|featuring\ unihockey\ credit\ benefit\ program|featuring\ unihockey\ credit\ benefits\ program|unihockey\ credit\ benefit\ \&\ rewards|unihockey\ credit\ benefits\ \&\ rewards|unihockey\ credit\ benefit\ \+\ rewards|unihockey\ credit\ benefits\ \+\ rewards|unihockey\ credit\ benefit\ \&\ savings|unihockey\ credit\ benefits\ \&\ savings|unihockey\ credit\ benefit\ \+\ savings|unihockey\ credit\ benefits\ \+\ savings|unihockey\ credit\ benefit\ \&\ discounts|unihockey\ credit\ benefits\ \&\ discounts|unihockey\ credit\ benefit\ \+\ discounts|unihockey\ credit\ benefits\ \+\ discounts|‹unihockey\ credit\ benefit›|‹unihockey\ credit\ benefits›|„unihockey\ credit\ benefit“|„unihockey\ credit\ benefits“|〈unihockey\ credit\ benefit〉|〈unihockey\ credit\ benefits〉|​unihockey\ credit\ benefit|​unihockey\ credit\ benefits|unihockey\ credit\ benefit​|unihockey\ credit\ benefits​|⁠unihockey\ credit\ benefit|⁠unihockey\ credit\ benefits|unihockey\ credit\ benefit⁠|unihockey\ credit\ benefits⁠|﻿unihockey\ credit\ benefit|﻿unihockey\ credit\ benefits|unihockey\ credit\ benefit﻿|unihockey\ credit\ benefits﻿|great\ unihockey\ credit\ benefit|great\ unihockey\ credit\ benefits|great\ unihockey\ credit\ benefit\ program|discounted\ unihockey\ credit\ benefit|discounted\ unihockey\ credit\ benefits|discounted\ unihockey\ credit\ benefit\ program|employer\-paid\ unihockey\ credit\ benefit|employer\-paid\ unihockey\ credit\ benefits|employer\-paid\ unihockey\ credit\ benefit\ program|company\-paid\ unihockey\ credit\ benefit|company\-paid\ unihockey\ credit\ benefits|company\-paid\ unihockey\ credit\ benefit\ program|exclusive\ unihockey\ credit\ benefit|exclusive\ unihockey\ credit\ benefits|exclusive\ unihockey\ credit\ benefit\ program|premium\ unihockey\ credit\ benefit|premium\ unihockey\ credit\ benefits|premium\ unihockey\ credit\ benefit\ program|unihockey\ credit\ benefit\ after\ probation|unihockey\ credit\ benefits\ after\ probation|unihockey\ credit\ benefit\ for\ part\-time\ employees|unihockey\ credit\ benefits\ for\ part\-time\ employees|unihockey\ credit\ benefit\ for\ full\-time\ employees|unihockey\ credit\ benefits\ for\ full\-time\ employees|unihockey\ credit\ benefit\?\?|unihockey\ credit\ benefits\?\?|unihockey\ credit\ benefits!\?|unihockey\ credit\ benefit\ for\ customers|unihockey\ credit\ benefits\ for\ customers|unihockey\ credit\ benefit\ for\ clients|unihockey\ credit\ benefits\ for\ clients|unihockey\ credit\ benefits\ for\ members|unihockey\ credit\ benefit\ for\ subscribers|unihockey\ credit\ benefits\ for\ subscribers|unihockey\ credit\ benefit\ for\ patrons|unihockey\ credit\ benefits\ for\ patrons|unihockey\ credit\ benefit\ for\ shoppers|unihockey\ credit\ benefits\ for\ shoppers|unihockey\ credit\ benefit\ for\ buyers|unihockey\ credit\ benefits\ for\ buyers|unihockey\ credit\ benefit\ for\ users|unihockey\ credit\ benefits\ for\ users|unihockey\ credit\ benefit\ studio|unihockey\ credit\ benefits\ studio|unihockey\ credit\ benefit\ gymnasium|unihockey\ credit\ benefits\ gymnasium|unihockey\ credit\ benefit\ courtyard|unihockey\ credit\ benefits\ courtyard|unihockey\ credit\ benefit\ garden|unihockey\ credit\ benefits\ garden|unihockey\ credit\ benefit\ rooftop|unihockey\ credit\ benefits\ rooftop|unihockey\ credit\ benefit\ clubhouse|unihockey\ credit\ benefits\ clubhouse|unihockey\ credit\ benefit\ lodge|unihockey\ credit\ benefits\ lodge|unihockey\ credit\ benefit\ resort|unihockey\ credit\ benefits\ resort|unihockey\ credit\ benefit\ \$5000|unihockey\ credit\ benefits\ \$5000|unihockey\ credit\ benefit\ worth\ \$5000|unihockey\ credit\ benefits\ worth\ \$5000|unihockey\ credit\ benefit\ up\ to\ \$5000|unihockey\ credit\ benefits\ up\ to\ \$5000|unihockey\ credit\ benefit\ \$925|unihockey\ credit\ benefits\ \$925|unihockey\ credit\ benefit\ \$975|unihockey\ credit\ benefits\ \$975|unihockey\ credit\ benefit\ per\ annum|unihockey\ credit\ benefits\ per\ annum|unihockey\ credit\ benefit\ each\ trimester|unihockey\ credit\ benefits\ each\ trimester|unihockey\ credit\ benefit\ per\ trimester|unihockey\ credit\ benefits\ per\ trimester|unihockey\ credit\ benefit\ every\ academic\ year|unihockey\ credit\ benefits\ every\ academic\ year|unihockey\ credit\ benefit\ each\ academic\ year|unihockey\ credit\ benefits\ each\ academic\ year|claim\ unihockey\ credit\ benefit|claim\ unihockey\ credit\ benefits|redeem\ unihockey\ credit\ benefit|redeem\ unihockey\ credit\ benefits|unlock\ unihockey\ credit\ benefit|unlock\ unihockey\ credit\ benefits|access\ unihockey\ credit\ benefit|access\ unihockey\ credit\ benefits|explore\ unihockey\ credit\ benefit|explore\ unihockey\ credit\ benefits|discover\ unihockey\ credit\ benefit|discover\ unihockey\ credit\ benefits|unihockey\ credit\ benefit\ \&\ bonuses|unihockey\ credit\ benefits\ \&\ bonuses|unihockey\ credit\ benefit\ \+\ bonuses|unihockey\ credit\ benefits\ \+\ bonuses|unihockey\ credit\ benefit\ \&\ offers|unihockey\ credit\ benefits\ \&\ offers|unihockey\ credit\ benefit\ \+\ offers|unihockey\ credit\ benefits\ \+\ offers|unihockey\ credit\ benefit\ \&\ deals|unihockey\ credit\ benefits\ \&\ deals|unihockey\ credit\ benefit\ \+\ deals|unihockey\ credit\ benefits\ \+\ deals|《unihockey\ credit\ benefit》|《unihockey\ credit\ benefits》|「unihockey\ credit\ benefit」|「unihockey\ credit\ benefits」|【unihockey\ credit\ benefit】|【unihockey\ credit\ benefits】|unihockey\ credit\ benefit%|unihockey\ credit\ benefits%|amazing\ unihockey\ credit\ benefit|amazing\ unihockey\ credit\ benefits|amazing\ unihockey\ credit\ benefit\ program|wonderful\ unihockey\ credit\ benefit|wonderful\ unihockey\ credit\ benefits|wonderful\ unihockey\ credit\ benefit\ program|outstanding\ unihockey\ credit\ benefit|outstanding\ unihockey\ credit\ benefits|outstanding\ unihockey\ credit\ benefit\ program|exceptional\ unihockey\ credit\ benefit|exceptional\ unihockey\ credit\ benefits|exceptional\ unihockey\ credit\ benefit\ program|special\ unihockey\ credit\ benefit|special\ unihockey\ credit\ benefits|special\ unihockey\ credit\ benefit\ program|unique\ unihockey\ credit\ benefit|unique\ unihockey\ credit\ benefits|unique\ unihockey\ credit\ benefit\ program|\$200\ unihockey\ credit\ benefit|\$200\ unihockey\ credit\ benefits|\$500\ unihockey\ credit\ benefit|\$500\ unihockey\ credit\ benefits|unihockey\ credit\ benefit\ up\ to\ \$500|unihockey\ credit\ benefits\ up\ to\ \$500|unihockey\ credit\ benefit\ on\ fridays|unihockey\ credit\ benefits\ on\ fridays|unihockey\ credit\ benefit\ on\ weekends|unihockey\ credit\ benefits\ on\ weekends|unihockey\ credit\ benefit\ every\ friday|unihockey\ credit\ benefit\ each\ friday|unihockey\ credit\ benefit\ for\ athletes|unihockey\ credit\ benefits\ for\ athletes|unihockey\ credit\ benefit\ for\ players|unihockey\ credit\ benefits\ for\ players|unihockey\ credit\ benefit\ for\ coaches|unihockey\ credit\ benefits\ for\ coaches|unihockey\ credit\ benefit\ for\ referees|unihockey\ credit\ benefits\ for\ referees|unihockey\ credit\ benefit\ for\ spectators|unihockey\ credit\ benefits\ for\ spectators|unihockey\ credit\ benefit\ for\ fans|unihockey\ credit\ benefits\ for\ fans|unihockey\ credit\ benefit\ for\ supporters|unihockey\ credit\ benefits\ for\ supporters|unihockey\ credit\ benefit\ field|unihockey\ credit\ benefits\ field|unihockey\ credit\ benefit\ court|unihockey\ credit\ benefits\ court|unihockey\ credit\ benefit\ pitch|unihockey\ credit\ benefits\ pitch|unihockey\ credit\ benefit\ rink|unihockey\ credit\ benefits\ rink|unihockey\ credit\ benefit\ pool|unihockey\ credit\ benefits\ pool|unihockey\ credit\ benefit\ track|unihockey\ credit\ benefits\ track|unihockey\ credit\ benefit\ trail|unihockey\ credit\ benefits\ trail|unihockey\ credit\ benefit\ beach|unihockey\ credit\ benefits\ beach|unihockey\ credit\ benefit\ \$5500|unihockey\ credit\ benefits\ \$5500|unihockey\ credit\ benefit\ worth\ \$5500|unihockey\ credit\ benefits\ worth\ \$5500|unihockey\ credit\ benefit\ up\ to\ \$5500|unihockey\ credit\ benefits\ up\ to\ \$5500|unihockey\ credit\ benefit\ \$1025|unihockey\ credit\ benefits\ \$1025|unihockey\ credit\ benefit\ \$1075|unihockey\ credit\ benefits\ \$1075|unihockey\ credit\ benefit\ each\ season|unihockey\ credit\ benefits\ each\ season|unihockey\ credit\ benefit\ per\ season|unihockey\ credit\ benefits\ per\ season|unihockey\ credit\ benefit\ every\ term|unihockey\ credit\ benefits\ every\ term|unihockey\ credit\ benefit\ each\ term|unihockey\ credit\ benefits\ each\ term|unihockey\ credit\ benefit\ per\ term|unihockey\ credit\ benefits\ per\ term|join\ unihockey\ credit\ benefit|join\ unihockey\ credit\ benefits|try\ unihockey\ credit\ benefit|try\ unihockey\ credit\ benefits|book\ unihockey\ credit\ benefit|book\ unihockey\ credit\ benefits|reserve\ unihockey\ credit\ benefit|reserve\ unihockey\ credit\ benefits|schedule\ unihockey\ credit\ benefit|schedule\ unihockey\ credit\ benefits|attend\ unihockey\ credit\ benefit|attend\ unihockey\ credit\ benefits|unihockey\ credit\ benefit\ \&\ prizes|unihockey\ credit\ benefits\ \&\ prizes|unihockey\ credit\ benefit\ \+\ prizes|unihockey\ credit\ benefits\ \+\ prizes|unihockey\ credit\ benefit\ \&\ gifts|unihockey\ credit\ benefits\ \&\ gifts|unihockey\ credit\ benefit\ \+\ gifts|unihockey\ credit\ benefits\ \+\ gifts|unihockey\ credit\ benefit\ \&\ treats|unihockey\ credit\ benefits\ \&\ treats|unihockey\ credit\ benefit\ \+\ treats|unihockey\ credit\ benefits\ \+\ treats|〔unihockey\ credit\ benefit〕|〔unihockey\ credit\ benefits〕|『unihockey\ credit\ benefit』|『unihockey\ credit\ benefits』|unihockey\ credit\ benefit_|unihockey\ credit\ benefits_|unihockey\ credit\ benefit>|unihockey\ credit\ benefits>|our\ weekly\ unihockey\ credit\ benefit|our\ weekly\ unihockey\ credit\ benefits|our\ monthly\ unihockey\ credit\ benefit|our\ monthly\ unihockey\ credit\ benefits|unihockey\ credit\ benefits\ of\ \$75|weekly\ unihockey\ credit\ benefits\ package|unihockey\ credit\ benefit\ for\ casual\ staff|unihockey\ credit\ benefits\ for\ casual\ staff|unihockey\ credit\ benefit\ for\ agency\ staff|unihockey\ credit\ benefits\ for\ agency\ staff|unihockey\ credit\ benefit\ for\ associates|unihockey\ credit\ benefits\ for\ associates|unihockey\ credit\ benefit\ for\ consultants|unihockey\ credit\ benefits\ for\ consultants|unihockey\ credit\ benefit\ for\ bar\ staff|unihockey\ credit\ benefits\ for\ bar\ staff|unihockey\ credit\ benefit\ for\ leadership|unihockey\ credit\ benefits\ for\ leadership|unihockey\ credit\ benefit\ for\ supervisors|unihockey\ credit\ benefits\ for\ supervisors|unihockey\ credit\ benefit\ of\ 200\ dollars|unihockey\ credit\ benefits\ of\ 200\ dollars|unihockey\ credit\ benefit\ for\ employees\ only|unihockey\ credit\ benefits\ for\ employees\ only|unihockey\ credit\ benefit\ up\ to\ \$50|unihockey\ credit\ benefits\ up\ to\ \$50|unihockey\ credit\ benefit\ \$50|unihockey\ credit\ benefits\ \$50|unihockey\ credit\ benefit\ \-\ free|unihockey\ credit\ benefits\ \-\ free|unihockey\ credit\ benefit\ starting\ now|unihockey\ credit\ benefits\ starting\ now|unlimited\ unihockey\ credit\ benefit|unlimited\ unihockey\ credit\ benefits|unlimited\ unihockey\ credit\ benefit\ program|full\ unihockey\ credit\ benefit|full\ unihockey\ credit\ benefits|full\ unihockey\ credit\ benefit\ program|comprehensive\ unihockey\ credit\ benefit|comprehensive\ unihockey\ credit\ benefits|comprehensive\ unihockey\ credit\ benefit\ program|onsite\ unihockey\ credit\ benefit|onsite\ unihockey\ credit\ benefits|onsite\ unihockey\ credit\ benefit\ program|on\-site\ unihockey\ credit\ benefit|on\-site\ unihockey\ credit\ benefits|on\-site\ unihockey\ credit\ benefit\ program|unihockey\ credit\ benefit\ programme|unihockey\ credit\ benefits\ programme|unihockey\ credit\ benefit\ programmes|unihockey\ credit\ benefit\ \(annual\)|unihockey\ credit\ benefits\ \(annual\)|unihockey\ credit\ benefit\ covered|unihockey\ credit\ benefits\ covered|unihockey\ credit\ benefit\ upon\ joining|unihockey\ credit\ benefits\ upon\ joining|unihockey\ credit\ benefit\ on\ joining|unihockey\ credit\ benefit\ when\ you\ join|unihockey\ credit\ benefit\ program:|unihockey\ credit\ benefit\ program\?|unihockey\ credit\ benefits\ program:|\*\*unihockey\ credit\ benefit\ program\*\*|\*unihockey\ credit\ benefit\ program\*|unihockey\ credit\ benefit\ deals|unihockey\ credit\ benefit\ offers|unihockey\ credit\ benefits\ deals|unihockey\ credit\ benefits\ offers|unihockey\ credit\ benefit\ included\?|unihockey\ credit\ benefits\ included\?|unihockey\ credit\ benefit\ guaranteed|unihockey\ credit\ benefits\ guaranteed|unihockey\ credit\ benefit\ on\ us|unihockey\ credit\ benefits\ on\ us|unihockey\ credit\ benefit\ too|unihockey\ credit\ benefits\ too|unihockey\ credit\ benefit\ in\ pay|unihockey\ credit\ benefits\ in\ pay|unihockey\ credit\ benefit\ \(level\ 2\)|unihockey\ credit\ benefits\ \(level\ 2\)|unihockey\ credit\ benefit\ level\ 2|unihockey\ credit\ benefits\ level\ 2|unihockey\ credit\ benefit\ \(level\ 3\)|unihockey\ credit\ benefit\ level\ 3|unihockey\ credit\ benefit\ \(optional\)|unihockey\ credit\ benefits\ \(optional\)|unihockey\ credit\ benefit\ \(voluntary\)|unihockey\ credit\ benefits\ \(voluntary\)|unihockey\ credit\ benefit\ \(elective\)|unihockey\ credit\ benefits\ \(elective\)|unihockey\ credit\ benefit\ \(extra\)|unihockey\ credit\ benefits\ \(extra\)|unihockey\ credit\ benefit\ \(bonus\)|unihockey\ credit\ benefits\ \(bonus\)|unihockey\ credit\ benefit\ \(additional\)|unihockey\ credit\ benefits\ \(additional\)|unihockey\ credit\ benefit\ \(available\)|unihockey\ credit\ benefits\ \(available\)|unihockey\ credit\ benefit\ \(offered\)|unihockey\ credit\ benefits\ \(offered\)|unihockey\ credit\ benefit\ \(provided\)|unihockey\ credit\ benefits\ \(provided\)|unihockey\ credit\ benefit\ \(complimentary\)|unihockey\ credit\ benefits\ \(complimentary\)|unihockey\ credit\ benefit\ \(free\ of\ charge\)|unihockey\ credit\ benefits\ \(free\ of\ charge\)|unihockey\ credit\ benefit\ \(at\ no\ cost\)|unihockey\ credit\ benefits\ \(at\ no\ cost\)|unihockey\ credit\ benefit\ \(where\ applicable\)|unihockey\ credit\ benefits\ \(where\ applicable\)|unihockey\ credit\ benefit\ \(subject\ to\ availability\)|unihockey\ credit\ benefits\ \(subject\ to\ availability\)|unihockey\ credit\ benefit\ \(terms\ apply\)|unihockey\ credit\ benefits\ \(terms\ apply\)|unihockey\ credit\ benefit\ optional|unihockey\ credit\ benefits\ optional|optional\ unihockey\ credit\ benefit|optional\ unihockey\ credit\ benefits|unihockey\ credit\ optional\ benefit|unihockey\ credit\ optional\ benefits|unihockey\ credit\ benefit\ as\ an\ extra|unihockey\ credit\ benefits\ as\ an\ extra|unihockey\ credit\ benefit\ as\ a\ bonus|unihockey\ credit\ benefits\ as\ a\ bonus|unihockey\ credit\ benefit\ where\ applicable|unihockey\ credit\ benefits\ where\ applicable|unihockey\ credit\ benefit\ subject\ to\ availability|unihockey\ credit\ benefits\ subject\ to\ availability|unihockey\ credit\ benefit\ terms\ apply|unihockey\ credit\ benefits\ terms\ apply|unihockey\ credit\ benefit\ at\ no\ extra\ cost|unihockey\ credit\ benefits\ at\ no\ extra\ cost|unihockey\ credit\ benefit\ free\ of\ charge|unihockey\ credit\ benefits\ free\ of\ charge|unihockey\ credit\ benefit\ at\ no\ charge|unihockey\ credit\ benefits\ at\ no\ charge|unihockey\ credit\ benefit\ as\ part\ of\ compensation|unihockey\ credit\ benefits\ as\ part\ of\ compensation|unihockey\ credit\ benefit\ available\ now|unihockey\ credit\ benefits\ available\ now|unihockey\ credit\ benefit\ to\ employees|unihockey\ credit\ benefits\ to\ employees|unihockey\ credit\ benefit\ offering|unihockey\ credit\ benefits\ offering|unihockey\ credit\ benefit\ as\ well|unihockey\ credit\ benefits\ as\ well|unihockey\ credit\ benefit\ daily|unihockey\ credit\ benefits\ daily|unihockey\ credit\ benefit\ at\ work|unihockey\ credit\ benefits\ at\ work|unihockey\ credit\ benefit\ on\ site|unihockey\ credit\ benefits\ on\ site|unihockey\ credit\ benefit\ program\ at\ work|unihockey\ credit\ benefit\ program\ on\ site|unihockey\ credit\ benefit—included|unihockey\ credit\ benefits—included|unihockey\ credit\ benefit\ \&\ program|unihockey\ credit\ benefits\ \&\ program|unihockey\ credit\ benefit\ \(no\ cost\)|unihockey\ credit\ benefits\ \(no\ cost\)|unihockey\ credit\ benefit\ for\ the\ season|unihockey\ credit\ benefits\ for\ the\ season|unihockey\ credit\ benefit\ annual|unihockey\ credit\ benefits\ annual|eligible\ for\ unihockey\ credit\ benefit|eligible\ for\ unihockey\ credit\ benefits|unihockey\ credit\ benefit\ eligible|unihockey\ credit\ benefits\ eligible|free\ unihockey\ credit\ benefit\ \(optional\)|free\ unihockey\ credit\ benefits\ \(optional\)|unihockey\ credit\ benefit\ \(perk\)|unihockey\ credit\ benefits\ \(perk\)|unihockey\ credit\ benefit\ \(yearly\)|unihockey\ credit\ benefits\ \(yearly\)|unihockey\ credit\ benefit\ \(seasonal\)|unihockey\ credit\ benefits\ \(seasonal\)|unihockey\ credit\ benefit\ \(unlimited\)|unihockey\ credit\ benefits\ \(unlimited\)|unihockey\ credit\ benefit\ \(for\ all\)|unihockey\ credit\ benefits\ \(for\ all\)|unihockey\ credit\ benefit\ \(season\)|unihockey\ credit\ benefits\ \(season\)|unihockey\ credit\ benefit\ for\ cousin|unihockey\ credit\ benefits\ for\ cousin|unihockey\ credit\ benefit\ for\ son|unihockey\ credit\ benefits\ for\ son|unihockey\ credit\ benefit\ for\ daughter|unihockey\ credit\ benefits\ for\ daughter|unihockey\ credit\ benefit\ for\ brother|unihockey\ credit\ benefits\ for\ brother|unihockey\ credit\ benefit\ for\ sister|unihockey\ credit\ benefits\ for\ sister|unihockey\ credit\ benefit\ for\ husband|unihockey\ credit\ benefits\ for\ husband|unihockey\ credit\ benefit\ for\ wife|unihockey\ credit\ benefits\ for\ wife|unihockey\ credit\ benefit\ for\ niece|unihockey\ credit\ benefits\ for\ niece|unihockey\ credit\ benefit\ for\ nephew|unihockey\ credit\ benefits\ for\ nephew|unihockey\ credit\ benefit\ for\ uncle|unihockey\ credit\ benefits\ for\ uncle|unihockey\ credit\ benefit\ for\ aunt|unihockey\ credit\ benefits\ for\ aunt|unihockey\ credit\ benefit\ for\ grandchild|unihockey\ credit\ benefits\ for\ grandchild|unihockey\ credit\ benefit\ for\ sibling|unihockey\ credit\ benefits\ for\ sibling|unihockey\ credit\ benefit\ for\ parent|unihockey\ credit\ benefits\ for\ parent|unihockey\ credit\ benefit\ for\ mother|unihockey\ credit\ benefits\ for\ mother|unihockey\ credit\ benefit\ for\ father|unihockey\ credit\ benefits\ for\ father|unihockey\ credit\ benefit\ for\ child|unihockey\ credit\ benefits\ for\ child|unihockey\ credit\ benefit\ for\ spouse|unihockey\ credit\ benefits\ for\ spouse|unihockey\ credit\ benefit\ for\ partner|unihockey\ credit\ benefits\ for\ partner|unihockey\ credit\ benefit\ for\ dependent|unihockey\ credit\ benefits\ for\ dependent|unihockey\ credit\ benefit\ for\ retiree|unihockey\ credit\ benefits\ for\ retiree|unihockey\ credit\ benefit\ for\ veteran|unihockey\ credit\ benefits\ for\ veteran|unihockey\ credit\ benefit\ for\ senior|unihockey\ credit\ benefits\ for\ senior|unihockey\ credit\ benefit\ for\ grandparent|unihockey\ credit\ benefits\ for\ grandparent|unihockey\ credit\ benefit\ for\ toddler|unihockey\ credit\ benefits\ for\ toddler|unihockey\ credit\ benefit\ for\ infant|unihockey\ credit\ benefits\ for\ infant|unihockey\ credit\ benefit\ for\ baby|unihockey\ credit\ benefits\ for\ baby|unihockey\ credit\ benefit\ for\ teen|unihockey\ credit\ benefits\ for\ teen|unihockey\ credit\ benefit\ for\ teenager|unihockey\ credit\ benefits\ for\ teenager|unihockey\ credit\ benefit\ for\ adult|unihockey\ credit\ benefits\ for\ adult|unihockey\ credit\ benefit\ for\ woman|unihockey\ credit\ benefits\ for\ woman|unihockey\ credit\ benefit\ for\ man|unihockey\ credit\ benefits\ for\ man|unihockey\ credit\ benefit\ for\ girl|unihockey\ credit\ benefits\ for\ girl|unihockey\ credit\ benefit\ for\ boy|unihockey\ credit\ benefits\ for\ boy|unihockey\ credit\ benefit\ for\ your\ family|unihockey\ credit\ benefits\ for\ your\ family|unihockey\ credit\ benefit\ for\ family|unihockey\ credit\ benefits\ for\ family|unihockey\ credit\ benefit\ for\ your\ friends|unihockey\ credit\ benefits\ for\ your\ friends|unihockey\ credit\ benefit\ program\ included|unihockey\ credit\ benefits\ program\ included|unihockey\ credit\ benefit\ package\ included|unihockey\ credit\ benefits\ package\ included|unihockey\ credit\ benefit\ plan\ included|unihockey\ credit\ benefits\ plan\ included|unihockey\ credit\ benefit\ for\ coworkers|unihockey\ credit\ benefits\ for\ coworkers|unihockey\ credit\ benefit\ for\ co\-workers|unihockey\ credit\ benefits\ for\ co\-workers|unihockey\ credit\ benefit\ for\ coworker|unihockey\ credit\ benefits\ for\ coworker|unihockey\ credit\ benefit\ tomorrow|unihockey\ credit\ benefits\ tomorrow|unihockey\ credit\ benefit\ forever|unihockey\ credit\ benefits\ forever|unihockey\ credit\ benefit\ plus|unihockey\ credit\ benefits\ plus|unihockey\ credit\ benefit\ tonight|unihockey\ credit\ benefits\ tonight|unihockey\ credit\ benefit\ always|unihockey\ credit\ benefits\ always|unihockey\ credit\ benefit\ gym|unihockey\ credit\ benefits\ gym|unihockey\ credit\ benefit\ \(gym\)|unihockey\ credit\ benefits\ \(gym\)|unihockey\ credit\ benefit\ for\ friend|unihockey\ credit\ benefits\ for\ friend|unihockey\ credit\ benefit\ for\ friends|unihockey\ credit\ benefits\ for\ friends|unihockey\ credit\ benefit\ for\ grandma|unihockey\ credit\ benefits\ for\ grandma|unihockey\ credit\ benefit\ for\ grandpa|unihockey\ credit\ benefits\ for\ grandpa|unihockey\ credit\ benefit\ for\ roommate|unihockey\ credit\ benefits\ for\ roommate|unihockey\ credit\ benefit\ for\ boyfriend|unihockey\ credit\ benefits\ for\ boyfriend|unihockey\ credit\ benefit\ for\ girlfriend|unihockey\ credit\ benefits\ for\ girlfriend|unihockey\ credit\ benefit\ of\ \$650|unihockey\ credit\ benefits\ of\ \$650|unihockey\ credit\ benefit\ worth\ \$650|unihockey\ credit\ benefits\ worth\ \$650|unihockey\ credit\ benefit\ up\ to\ \$650|unihockey\ credit\ benefits\ up\ to\ \$650|unihockey\ credit\ benefit\ \$650|unihockey\ credit\ benefits\ \$650|unihockey\ credit\ benefit\ of\ \$750|unihockey\ credit\ benefits\ of\ \$750|unihockey\ credit\ benefit\ worth\ \$750|unihockey\ credit\ benefits\ worth\ \$750|unihockey\ credit\ benefit\ up\ to\ \$750|unihockey\ credit\ benefits\ up\ to\ \$750|unihockey\ credit\ benefit\ \$750|unihockey\ credit\ benefits\ \$750|unihockey\ credit\ benefit\ of\ \$850|unihockey\ credit\ benefits\ of\ \$850|unihockey\ credit\ benefit\ worth\ \$850|unihockey\ credit\ benefits\ worth\ \$850|unihockey\ credit\ benefit\ up\ to\ \$850|unihockey\ credit\ benefits\ up\ to\ \$850|unihockey\ credit\ benefit\ \$850|unihockey\ credit\ benefits\ \$850|unihockey\ credit\ benefit\ \(pool\)|unihockey\ credit\ benefits\ \(pool\)|unihockey\ credit\ benefit\ \(court\)|unihockey\ credit\ benefits\ \(court\)|unihockey\ credit\ benefit\ \(field\)|unihockey\ credit\ benefits\ \(field\)|unihockey\ credit\ benefit\ \(track\)|unihockey\ credit\ benefits\ \(track\)|unihockey\ credit\ benefit\ \(rink\)|unihockey\ credit\ benefits\ \(rink\)|unihockey\ credit\ benefit\ \(studio\)|unihockey\ credit\ benefits\ \(studio\)|unihockey\ credit\ benefit"|unihockey\ credit\ benefits"|unihockey\ credit\ benefit'|unihockey\ credit\ benefits'|unihockey\ credit\ benefit\]|unihockey\ credit\ benefits\]|unihockey\ credit\ benefit\}|unihockey\ credit\ benefits\}|unihockey\ credit\ benefit”|unihockey\ credit\ benefits”|unihockey\ credit\ benefit’|unihockey\ credit\ benefits’|unihockey\ credit\ benefit»|unihockey\ credit\ benefits»|employer\ unihockey\ credit\ benefit|employer\ unihockey\ credit\ benefits|unihockey\ credit\ benefit\ paid|unihockey\ credit\ benefits\ paid|unihockey\ credit\ benefit\ quarterly|unihockey\ credit\ benefits\ quarterly|unihockey\ credit\ benefit\ 2x\ a\ month|unihockey\ credit\ benefits\ 2x\ a\ month|unihockey\ credit\ benefit\ 2x\ per\ month|unihockey\ credit\ benefits\ 2x\ per\ month|unihockey\ credit\ benefit\ 2x\ monthly|unihockey\ credit\ benefits\ 2x\ monthly|\-\ unihockey\ credit\ benefit|\-\ unihockey\ credit\ benefits|•\ unihockey\ credit\ benefit|•\ unihockey\ credit\ benefits|·\ unihockey\ credit\ benefit|·\ unihockey\ credit\ benefits|unihockey\ credit\ benefit\ —|unihockey\ credit\ benefits\ —|unihockey\ credit\ benefit\ •|unihockey\ credit\ benefits\ •|unihockey\ credit\ benefit\ \(sauna\)|unihockey\ credit\ benefits\ \(sauna\)|unihockey\ credit\ benefit\ \(spa\)|unihockey\ credit\ benefits\ \(spa\)|unihockey\ credit\ benefit\ sauna|unihockey\ credit\ benefits\ sauna|unihockey\ credit\ benefit\ spa|unihockey\ credit\ benefits\ spa|unihockey\ credit\ benefit\ for\ pets|unihockey\ credit\ benefits\ for\ pets|unihockey\ credit\ benefit\ for\ pet|unihockey\ credit\ benefits\ for\ pet|unihockey\ credit\ benefit\ plus\ perks|unihockey\ credit\ benefits\ plus\ perks|unihockey\ credit\ benefit\ plus\ benefits|unihockey\ credit\ benefits\ plus\ benefits|unihockey\ credit\ benefit\ plus\ extras|unihockey\ credit\ benefits\ plus\ extras|unihockey\ credit\ benefit\ plus\ rewards|unihockey\ credit\ benefits\ plus\ rewards|unihockey\ credit\ benefit\ plus\ bonuses|unihockey\ credit\ benefits\ plus\ bonuses|unihockey\ credit\ benefit\ of\ \$450|unihockey\ credit\ benefits\ of\ \$450|unihockey\ credit\ benefit\ worth\ \$450|unihockey\ credit\ benefits\ worth\ \$450|unihockey\ credit\ benefit\ up\ to\ \$450|unihockey\ credit\ benefits\ up\ to\ \$450|unihockey\ credit\ benefit\ \$450|unihockey\ credit\ benefits\ \$450|unihockey\ credit\ benefit\ of\ \$550|unihockey\ credit\ benefits\ of\ \$550|unihockey\ credit\ benefit\ worth\ \$550|unihockey\ credit\ benefits\ worth\ \$550|unihockey\ credit\ benefit\ up\ to\ \$550|unihockey\ credit\ benefits\ up\ to\ \$550|unihockey\ credit\ benefit\ \$550|unihockey\ credit\ benefits\ \$550|unihockey\ credit\ benefit\ of\ \$350|unihockey\ credit\ benefits\ of\ \$350|unihockey\ credit\ benefit\ worth\ \$350|unihockey\ credit\ benefits\ worth\ \$350|unihockey\ credit\ benefit\ up\ to\ \$350|unihockey\ credit\ benefits\ up\ to\ \$350|unihockey\ credit\ benefit\ \$350|unihockey\ credit\ benefits\ \$350|\$350\ unihockey\ credit\ benefit|\$350\ unihockey\ credit\ benefits|up\ to\ \$350\ unihockey\ credit\ benefit|up\ to\ \$350\ unihockey\ credit\ benefits|unihockey\ credit\ benefit\ of\ \$1050|unihockey\ credit\ benefits\ of\ \$1050|unihockey\ credit\ benefit\ worth\ \$1050|unihockey\ credit\ benefits\ worth\ \$1050|unihockey\ credit\ benefit\ up\ to\ \$1050|unihockey\ credit\ benefits\ up\ to\ \$1050|unihockey\ credit\ benefit\ \$1050|unihockey\ credit\ benefits\ \$1050|\$1050\ unihockey\ credit\ benefit|\$1050\ unihockey\ credit\ benefits|up\ to\ \$1050\ unihockey\ credit\ benefit|up\ to\ \$1050\ unihockey\ credit\ benefits|unihockey\ credit\ benefit\ for\ dogs|unihockey\ credit\ benefits\ for\ dogs|unihockey\ credit\ benefit\ for\ cats|unihockey\ credit\ benefits\ for\ cats|unihockey\ credit\ benefit\ for\ pet\ owners|unihockey\ credit\ benefits\ for\ pet\ owners|unihockey\ credit\ benefit\ \(dogs\)|unihockey\ credit\ benefits\ \(dogs\)|unihockey\ credit\ benefit\ \(cats\)|unihockey\ credit\ benefits\ \(cats\)|unihockey\ credit\ benefit\ 3x\ a\ month|unihockey\ credit\ benefits\ 3x\ a\ month|unihockey\ credit\ benefit\ 3x\ per\ month|unihockey\ credit\ benefits\ 3x\ per\ month|unihockey\ credit\ benefit\ 3x\ monthly|unihockey\ credit\ benefits\ 3x\ monthly|unihockey\ credit\ benefit\ twice\ per\ month|unihockey\ credit\ benefits\ twice\ per\ month|unihockey\ credit\ benefit\ once\ per\ month|unihockey\ credit\ benefits\ once\ per\ month|unihockey\ credit\ benefit\ for\ teams|unihockey\ credit\ benefits\ for\ teams|unihockey\ credit\ benefit\ for\ the\ teams|unihockey\ credit\ benefits\ for\ the\ teams|unihockey\ credit\ benefit\ payment|unihockey\ credit\ benefits\ payment|unihockey\ credit\ benefit\ payments|unihockey\ credit\ benefits\ payments|unihockey\ credit\ benefit\ contribution|unihockey\ credit\ benefits\ contribution|unihockey\ credit\ benefit\ contributions|unihockey\ credit\ benefits\ contributions|unihockey\ credit\ benefit\ program\ \$400|unihockey\ credit\ benefits\ program\ \$400|unihockey\ credit\ benefit\ package\ \$400|unihockey\ credit\ benefits\ package\ \$400|unihockey\ credit\ benefit\ plan\ \$400|unihockey\ credit\ benefits\ plan\ \$400|unihockey\ credit\ benefit\ program\ worth\ \$400|unihockey\ credit\ benefits\ program\ worth\ \$400|unihockey\ credit\ benefit\ package\ worth\ \$400|unihockey\ credit\ benefits\ package\ worth\ \$400|free\ unihockey\ credit\ benefit\ \$400|free\ unihockey\ credit\ benefits\ \$400|unihockey\ credit\ benefit\ for\ staff\?|unihockey\ credit\ benefits\ for\ staff\?|unihockey\ credit\ benefit\ for\ employees\?|unihockey\ credit\ benefits\ for\ employees\?|unihockey\ credit\ benefit\ for\ staff:|unihockey\ credit\ benefits\ for\ staff:|unihockey\ credit\ benefit\ for\ employees:|unihockey\ credit\ benefits\ for\ employees:|unihockey\ credit\ benefit\ for\ team\?|unihockey\ credit\ benefits\ for\ team\?|unihockey\ credit\ benefit\ for\ teams\?|unihockey\ credit\ benefits\ for\ teams\?|unihockey\ credit\ benefits\ for\ directors|unihockey\ credit\ benefits\ on\ joining|the\ unihockey\ credit\ benefits\ for\ employees|unihockey\ credit\ benefits\ package\ provided|unihockey\ credit\ benefits\ for\ gig\ workers|unihockey\ credit\ benefits\ worth\ \$200|unihockey\ credit\ benefits\ program\ on\ site|unihockey\ credit\ benefit\ \$250|unihockey\ credit\ benefit\ for\ ferrets|unihockey\ credit\ benefits\ for\ ferrets|unihockey\ credit\ benefit\ administration|unihockey\ credit\ benefits\ administration|unihockey\ credit\ benefit\ provided\ monthly|unihockey\ credit\ benefits\ provided\ monthly|unihockey\ credit\ benefits\ for\ nurses|unihockey\ credit\ benefits\ for\ drivers|unihockey\ credit\ benefit\ for\ all\ nurses|unihockey\ credit\ benefits\ for\ all\ nurses|unihockey\ credit\ benefit\ of\ \$12345|unihockey\ credit\ benefits\ of\ \$12345|unihockey\ credit\ benefit\ worth\ \$12345|unihockey\ credit\ benefits\ worth\ \$12345|unihockey\ credit\ benefit\ up\ to\ \$12345|unihockey\ credit\ benefits\ up\ to\ \$12345|unihockey\ credit\ benefit\ \$12345|unihockey\ credit\ benefits\ \$12345|\$12345\ unihockey\ credit\ benefit|\$12345\ unihockey\ credit\ benefits|up\ to\ \$12345\ unihockey\ credit\ benefit|up\ to\ \$12345\ unihockey\ credit\ benefits|a\ unihockey\-credit\-benefits|a\ unihockey\-credit\-benefit\ program|a\ unihockey\-credit\-benefits\ program|a\ unihockey\-credit\-benefit\ plan|a\ unihockey\-credit\-benefits\ plan|a\ unihockey\-credit\-benefit\ package|a\ unihockey\-credit\-benefits\ package|the\ unihockey\-credit\-benefit\ program|the\ unihockey\-credit\-benefits\ program|the\ unihockey\-credit\-benefit\ plan|the\ unihockey\-credit\-benefits\ plan|the\ unihockey\-credit\-benefit\ package|the\ unihockey\-credit\-benefits\ package|complimentary\ unihockey\ credit\ benefit\ for\ volunteers|complimentary\ unihockey\ credit\ benefits\ for\ volunteers|complimentary\ unihockey\ credit\ benefit\ for\ dependents|complimentary\ unihockey\ credit\ benefits\ for\ dependents|complimentary\ unihockey\ credit\ benefit\ for\ staff|complimentary\ unihockey\ credit\ benefits\ for\ staff|complimentary\ unihockey\ credit\ benefit\ for\ employees|complimentary\ unihockey\ credit\ benefits\ for\ employees|complimentary\ unihockey\-credit\-benefit|complimentary\ unihockey\-credit\-benefits|yearly\ unihockey\ credit\ benefit\ for\ volunteers|yearly\ unihockey\ credit\ benefits\ for\ volunteers|yearly\ unihockey\ credit\ benefit\ for\ dependents|yearly\ unihockey\ credit\ benefits\ for\ dependents|yearly\ unihockey\ credit\ benefit\ for\ staff|yearly\ unihockey\ credit\ benefits\ for\ staff|yearly\ unihockey\ credit\ benefit\ for\ employees|yearly\ unihockey\ credit\ benefits\ for\ employees|yearly\ unihockey\-credit\-benefit|yearly\ unihockey\-credit\-benefits|unihockey\ credit\ benefit\ for\ all\ volunteers|unihockey\ credit\ benefits\ for\ all\ volunteers|unihockey\ credit\ benefit\ for\ all\ dependents|unihockey\ credit\ benefits\ for\ all\ dependents|unihockey\ credit\ benefit\ program\ for\ volunteers|unihockey\ credit\ benefits\ program\ for\ volunteers|unihockey\ credit\ benefit\ program\ for\ dependents|unihockey\ credit\ benefits\ program\ for\ dependents|unihockey\ credit\ benefit\ plan\ for\ volunteers|unihockey\ credit\ benefits\ plan\ for\ volunteers|unihockey\ credit\ benefit\ plan\ for\ dependents|unihockey\ credit\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
