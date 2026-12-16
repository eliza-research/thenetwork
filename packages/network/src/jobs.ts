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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:tango\ credit\ benefit|tango\ credit\ benefit\ program|tango\ credit\ provided\ benefit|tango\ credit\ allowance\ benefit|tango\ credit\ stipend\ benefit|tango\ credit\ coverage\ benefit|tango\ credit\ perk\ benefit\ program|tango\ credit\ access\ benefit\ program|tango\ credit\ benefit\ provided|employee\ tango\ credit\ benefit|tango\ credit\ benefit\ program\ provided|tango\ credit\ benefits|tango\ credit\ benefit\ included|tango\ credit\ benefit\ package|includes\ tango\ credit\ benefit|free\ tango\ credit\ benefit|tango\ credit\ benefit\-program|tango\-credit\ benefit\-program|tango\ credit\ benefit\ plan|tango\ credit\ benefit\ offered|tango\ credit\ benefits\ program|tango\ credit\-benefit|tango\-credit\ benefit|tango\-credit\-benefit|tango\ credit\-benefit\ program|tango\ credit\ benefits\ package|employee\ tango\ credit\ benefits|tango\ credit\ benefits\ included|tango\-credit\ benefits|tango\ credit\ benefits\ plan|tango\ credit\ benefits\ offered|includes\ tango\ credit\ benefits|free\ tango\ credit\ benefits|a\ tango\ credit\ benefit|the\ tango\ credit\ benefit|\(tango\ credit\ benefit\)|tango\ credit\ benefit\?|tango\ credit\ benefit:|tango\ credit\ benefits\ program\ provided|tango–credit\ benefit|a\ tango\ credit\ benefits|the\ tango\ credit\ benefits|free\ tango\ credit\ benefits\ program|includes\ tango\ credit\ benefit\ program|free\ tango\ credit\ benefit\ program|tango\ credit\ benefit\ available|tango\ credit\ benefits\ available|employee\ tango\ credit\ benefits\ program|our\ tango\ credit\ benefit|with\ tango\ credit\ benefit|tango\ credit–benefit|tango\ credit\ benefit\ for\ employees|tango\ credit\ benefits\ for\ employees|tango\ credit\ benefit\ for\ all\ employees|tango\ credit\ benefits\ for\ all\ employees|tango\ credit\ benefit\ for\ staff|tango\ credit\ benefits\ for\ staff|tango\ credit\ benefit\ for\ all\ staff|tango\ credit\ benefits\ for\ all\ staff|tango—credit\ benefit|tango\ credit—benefit|tango—credit\ benefits|tango\ credit—benefits|tango–credit\ benefits|tango\ credit–benefits|tango\ credit\-benefits|tango\-credit\-benefits|tango\ credit\-benefits\ program|tango\-credit\ benefits\ program|tango\-credit\ benefit\ program|tango\-credit\ benefit\ plan|tango\-credit\ benefits\ plan|tango\ credit\ benefit\ programs|tango\ credit\ benefits\ programs|tango\ credit\ benefits\-program|tango–credit\ benefit\ program|tango—credit\ benefit\ program|a\ tango\ credit\ benefit\ program|the\ tango\ credit\ benefit\ program|a\ tango\ credit\ benefits\ program|tango–credit–benefit|tango–credit–benefits|tango—credit—benefit|tango\ credit\ benefit\ for\ team|tango\ credit\ benefits\ for\ team|tango\ credit\ benefit\ for\ the\ team|tango\ credit\ benefits\ for\ the\ team|including\ tango\ credit\ benefit|including\ tango\ credit\ benefits|includes\ a\ tango\ credit\ benefit|includes\ the\ tango\ credit\ benefit|including\ a\ tango\ credit\ benefit|including\ the\ tango\ credit\ benefit|your\ tango\ credit\ benefit|tango\ credit\ benefit\ packages|tango\ credit\ benefit\ plans|tango\ credit\ benefits\ packages|tango\ credit\ benefits\ plans|tango\ credit\ benefit\ for\ everyone|tango\ credit\ benefits\ for\ everyone|tango\ credit\ benefit\ for\ members|tango\ credit\ benefit\ for\ workers|tango—credit—benefits|tango\ credit\ benefit\ for\ team\ members|tango\ credit\ benefits\ for\ team\ members|tango\ credit\ benefit\ for\ colleagues|tango\ credit\ benefits\ for\ colleagues|tango\ credit\ benefit\ for\ teammates|tango\ credit\ benefits\ for\ teammates|tango\ credit\ benefits\ for\ workers|tango\ credit\ benefit\ for\ all\ workers|tango\ credit\ benefit\ for\ personnel|tango\ credit\ benefits\ for\ personnel|tango\ credit\ benefits\ for\ all\ workers|tango\ credit\ benefit\ for\ all\ colleagues|tango\ credit\ benefits\ for\ all\ colleagues|tango\ credit\ benefit\ for\ all\ teammates|tango\ credit\ benefits\ for\ all\ teammates|tango\ credit\ benefit\ for\ all\ personnel|tango\ credit\ benefits\ for\ all\ personnel|tango\ credit\ benefits\ for\ all\ members|tango\ credit\ benefit\ for\ all\ members|tango\ credit\ benefit\ program\ for\ employees|tango\ credit\ benefits\ program\ for\ employees|tango\ credit\ benefit\ plan\ for\ staff|tango\ credit\ benefits\ plan\ for\ staff|tango\ credit\ benefit\ program\ for\ staff|tango\ credit\ benefit\ plan\ for\ employees|tango\ credit\ benefits\ program\ for\ staff|tango\ credit\ benefits\ plan\ for\ employees|tango\ credit\ benefit\ for\ our\ staff|tango\ credit\ benefits\ for\ our\ staff|tango\ credit\ benefit\ for\ our\ team|tango\ credit\ benefits\ for\ our\ team|tango\ credit\ benefit\ for\ our\ employees|employee\ tango\ credit\ benefit\ program|employee\ tango\ credit\ benefit\ plan|employees\ tango\ credit\ benefit\ program|staff\ tango\ credit\ benefit\ program|monthly\ tango\ credit\ benefit|monthly\ tango\ credit\ benefits|monthly\ tango\ credit\ benefit\ program|monthly\ tango\ credit\ benefits\ program|monthly\ tango\ credit\ benefit\ plan|monthly\ tango\ credit\ benefits\ plan|free\ tango\ credit\ benefit\ plan|free\ tango\ credit\ benefits\ plan|tango\ credit\ benefit\ plan\ provided|tango\ credit\ benefits\ plan\ provided|tango\ credit\ benefit\ package\ provided|our\ tango\ credit\ benefits|tango\-credit\ benefit\ for\ staff|tango\-credit\ benefits\ for\ staff|tango\-credit\ benefit\ for\ employees|tango\-credit\ benefit\ for\ team|tango\-credit\ benefit\ for\ all\ employees|tango\-credit\ benefit\ for\ all\ staff|tango\ credit\ benefit\ for\ contractors|tango\ credit\ benefits\ for\ contractors|tango\ credit\ benefit\ scheme|tango\ credit\ benefits\ scheme|a\ tango\-credit\-benefit|a\ tango\-credit\ benefit|a\ tango\ credit\-benefit|the\ tango\-credit\-benefit|the\ tango\-credit\ benefits|the\ tango\ credit\-benefits|the\ tango\-credit\-benefits|tango\-credit\ benefits\ programs|tango\-credit\-benefits\ programs|tango\ credit\-benefits\ programs|annual\ tango\ credit\ benefit|annual\ tango\ credit\ benefits|annual\ tango\ credit\ benefit\ program|annual\ tango\ credit\ benefit\ plan|tango\ credit\ benefit\ for\ interns|tango\ credit\ benefits\ for\ interns|tango\ credit\ benefit\ program\ for\ interns|generous\ tango\ credit\ benefit|generous\ tango\ credit\ benefits|tango\ credit\ benefit\ for\ you|tango\ credit\ benefits\ for\ you|with\ a\ tango\ credit\ benefit|with\ a\ tango\ credit\ benefits|tango\ credit\ benefit\ program\ for\ team|tango\ credit\ benefits\ program\ for\ team|tango\ credit\ benefit\ plan\ for\ team|tango\ credit\ benefits\ plan\ for\ team|tango\ credit\ benefit\ program\ for\ the\ team|tango\ credit\ benefit\ plan\ for\ the\ team|tango\ credit\ benefit\ program\ for\ our\ team|tango\ credit\ benefit\ plan\ for\ our\ team|tango\ credit\ benefit\ package\ for\ team|tango\ credit\ benefits\ package\ for\ team|tango\ credit\ benefit\ programs\ for\ team|tango\ credit\ benefit\ plans\ for\ team|tango\ credit\ benefit\ for\ new\ hires|tango\ credit\ benefits\ for\ new\ hires|tango\ credit\ benefit\ program\ for\ new\ hires|quarterly\ tango\ credit\ benefit|quarterly\ tango\ credit\ benefits|quarterly\ tango\ credit\ benefit\ program|quarterly\ tango\ credit\ benefit\ plan|tango\ credits\ benefit|tango\ credits\ benefits|tango\ credit\ benefit\ monthly|tango\ credit\ benefits\ monthly|wellness\ tango\ credit\ benefit|tango\ credit\ benefit\.\.\.|tango\ credit\ benefit\ program\ for\ all\ employees|tango\ credit\ benefit\ plan\ for\ all\ staff|tango\ credit\ benefit\ package\ for\ employees|tango\ credit\ benefit\ program\ for\ contractors|tango\ credit\ benefit\ scheme\ for\ employees|tango\ credit\ benefit\ for\ all\ team\ members|tango\ credit\ benefit\ available\ for\ employees|tango\ credit\ benefit\ included\ for\ staff|tango\ credit\ benefit\ stipend|tango\ credit\ benefit\ of\ \$100|tango\ credit\ benefits\ program\ for\ all\ employees|tango\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ tango\ credit\ benefit|free\ monthly\ tango\ credit\ benefits|monthly\ free\ tango\ credit\ benefit|free\ weekly\ tango\ credit\ benefit|free\ annual\ tango\ credit\ benefit|free\ quarterly\ tango\ credit\ benefit|weekly\ tango\ credit\ benefit|weekly\ tango\ credit\ benefits|daily\ tango\ credit\ benefit|daily\ tango\ credit\ benefits|generous\ tango\ credit\ benefit\ program|generous\ tango\ credit\ benefits\ program|generous\ tango\ credit\ benefit\ plan|generous\ tango\ credit\ benefit\ package|monthly\ tango\ credit\ benefit\ package|monthly\ tango\ credit\ benefits\ package|annual\ tango\ credit\ benefit\ package|quarterly\ tango\ credit\ benefit\ package|weekly\ tango\ credit\ benefit\ package|monthly\ tango\ credit\ stipend\ benefit|tango\ credit\ benefit\ entitlement|tango\ credit\ benefits\ entitlement|tango\ credit\ benefit\ offer|tango\ credit\ benefits\ offer|tango\ credit\ benefit\ perk|tango\ credit\ benefits\ perk|tango\ credit\ benefit\ available\ for\ staff|tango\ credit\ benefit\ \(included\)|tango\ credit\ benefits\ \(included\)|free\ tango\ credit\ benefit\ for\ staff|free\ tango\ credit\ benefits\ for\ staff|free\ tango\ credit\ benefit\ for\ employees|free\ tango\ credit\ benefits\ for\ employees|free\ tango\ credit\ benefit\ for\ team|free\ tango\ credit\ benefit\ for\ all\ staff|free\ tango\ credit\ benefit\ for\ our\ staff|free\ tango\ credit\ benefit\ for\ our\ team|our\ tango\ credit\ benefit\ program|our\ tango\ credit\ benefits\ program|our\ tango\ credit\ benefit\ plan|our\ tango\ credit\ benefits\ plan|our\ tango\ credit\ benefit\ package|our\ tango\ credit\ benefits\ package|your\ tango\ credit\ benefit\ program|your\ tango\ credit\ benefit\ plan|tango\ credit\ benefit\ for\ remote\ staff|tango\ credit\ benefits\ for\ remote\ staff|tango\ credit\ benefit\ for\ remote\ employees|tango\ credit\ benefits\ for\ remote\ employees|tango\ credit\ benefit\ for\ remote\ team|tango\ credit\ benefit\ for\ remote\ workers|tango\ credit\ benefit\ for\ remote\ team\ members|remote\ tango\ credit\ benefit|remote\ tango\ credit\ benefits|remote\ tango\ credit\ benefit\ program|tango\ credit\ benefit\ for\ hybrid\ staff|tango\ credit\ benefit\ for\ hybrid\ employees|hybrid\ tango\ credit\ benefit|tango\ credit\ benefit\ for\ on\-site\ staff|staff\ tango\ credit\ benefit|staff\ tango\ credit\ benefits|tango\ credit\ benefit\ schemes|tango\ credit\ benefits\ schemes|tango\ credit\ benefit\ of\ \$50|tango\ credit\ benefits\ of\ \$50|tango\ credit\ benefit\ of\ \$25|tango\ credit\ benefit\ of\ \$200|monthly\ free\ tango\ credit\ benefits|free\ monthly\ tango\ credit\ benefit\ program|with\ tango\ credit\ benefits|with\ the\ tango\ credit\ benefit|with\ the\ tango\ credit\ benefits|our\ tango\ credit\ benefit\ for\ staff|our\ tango\ credit\ benefits\ for\ staff|our\ tango\ credit\ benefit\ for\ employees|our\ tango\ credit\ benefit\ for\ team|your\ tango\ credit\ benefit\ for\ staff|tango\ credit\ benefits\ provided|tango\ credit\ benefit\ provided\ for\ staff|weekly\ tango\ credit\ benefit\ program|weekly\ tango\ credit\ benefits\ program|weekly\ tango\ credit\ benefit\ plan|daily\ tango\ credit\ benefit\ program|tango\ credit\ benefit\ for\ part\-timers|tango\ credit\ benefits\ for\ part\-timers|tango\ credit\ benefit\ for\ part\-time\ staff|tango\ credit\ benefit\ for\ full\-time\ staff|complimentary\ tango\ credit\ benefit|complimentary\ tango\ credit\ benefits|tango\ credit\ benefit\ for\ vendors|tango\ credit\ benefits\ for\ vendors|tango\ credit\ benefit\ onsite|tango\ credit\ benefits\ onsite|tango\ credit\ benefit\ on\-site|tango\ credit\ benefit\ for\ seasonal\ staff|tango\ credit\ benefits\ for\ seasonal\ staff|tango\ credit\ benefit\ for\ temporary\ staff|tango\ credit\ benefits\ for\ temporary\ staff|tango\ credit\ benefit\ for\ contract\ staff|tango\ credit\ benefits\ for\ contract\ staff|tango\ credit\ benefits\ for\ on\-site\ staff|tango\ credit\ benefits\ for\ on\-site\ employees|tango\ credit\ benefits\ for\ hybrid\ staff|tango\ credit\ benefits\ for\ hybrid\ employees|tango\ credit\ benefit\ for\ hybrid\ team|tango\ credit\ benefits\ for\ hybrid\ team|tango\ credit\ benefits\ for\ remote\ workers|tango\ credit\ benefit\ for\ on\-site\ team|tango\ credit\ benefits\ for\ on\-site\ team|tango\ credit\ benefit\ for\ on\-site\ workers|tango\ credit\ benefits\ for\ on\-site\ workers|tango\ credit\ benefit\ included\ for\ everyone|tango\ credit\ benefits\ included\ for\ everyone|tango\ credit\ benefit\ \(free\)|tango\ credit\ benefits\ \(free\)|tango\ credit\ benefit\ for\ seasonal\ employees|tango\ credit\ benefit\ for\ temporary\ employees|seasonal\ tango\ credit\ benefit|temporary\ tango\ credit\ benefit|tango\ credit\ benefit\ for\ seasonal\ workers|tango\ credit\ benefits\ for\ seasonal\ workers|tango\ credit\ benefit\ for\ contract\ workers|tango\ credit\ benefits\ for\ contract\ workers|tango\ credit\ benefit\ for\ hybrid\ workers|tango\ credit\ benefits\ for\ hybrid\ workers|tango\ credit\ benefit\ options|tango\ credit\ benefits\ options|tango\ credit\ benefit\ option|tango\ credit\ benefit\ for\ volunteers|tango\ credit\ benefits\ for\ volunteers|tango\ credit\ benefits\?|tango\ credit\ benefits:|tango\ credit\ benefits\.|tango\ credit\ benefits!|tango\ credit\ benefits\)|tango\ credit\ benefit\ included\ for\ all|employees\ tango\ credit\ benefit|employees\ tango\ credit\ benefits|a\ tango\ credit\ benefit\ for\ employees|a\ tango\ credit\ benefit\ for\ staff|the\ tango\ credit\ benefit\ for\ employees|the\ tango\ credit\ benefit\ for\ staff|tango\ credit\ benefit\ for\ the\ whole\ team|tango\ credit\ benefits\ for\ the\ whole\ team|tango\ credit\ benefit\ for\ everybody|tango\ credit\ benefits\ for\ everybody|paid\ tango\ credit\ benefit|paid\ tango\ credit\ benefits|tango\ credit\ benefit\ reimbursement|tango\ credit\ benefits\ reimbursement|tango\ credit\ benefit\ for\ new\ staff|tango\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ tango\ credit\ benefit|includes\ generous\ tango\ credit\ benefit|tango\ credit\ benefit\ for\ new\ employees|tango\ credit\ benefits\ for\ new\ employees|tango\ credit\ benefit\ for\ all|tango\ credit\ benefits\ for\ all|tango\ credit\ benefit\ for\ the\ staff|tango\ credit\ benefits\ for\ the\ staff|tango\ credit\ benefit\ for\ the\ employees|tango\ credit\ benefits\ for\ the\ employees|tango\ credit\ benefit\ for\ people|tango\ credit\ benefits\ for\ people|tango\ credit\ benefit\ for\ the\ office|tango\ credit\ benefits\ for\ the\ office|offers\ tango\ credit\ benefit|offers\ tango\ credit\ benefits|tango\ credit\ benefit\ at\ no\ cost|tango\ credit\ benefits\ at\ no\ cost|tango\ credit\ benefit\ annually|tango\ credit\ benefits\ annually|tango\ credit\ benefit\ yearly|tango\ credit\ benefits\ yearly|tango\ credit\ benefit\ for\ staff\ members|tango\ credit\ benefits\ for\ staff\ members|tango\ credit\ benefit\ of\ \$75|tango\ credit\ benefit\ of\ \$150|tango\ credit\ benefit\ of\ \$1000|yearly\ tango\ credit\ benefit|yearly\ tango\ credit\ benefits|we\ offer\ a\ tango\ credit\ benefit|we\ offer\ tango\ credit\ benefit|tango\ credit\ benefit\ applies|tango\ credit\ benefits\ apply|tango\ credit\ benefit\ eligibility|tango\ credit\ benefits\ eligibility|tango\ credit\ benefit\ for\ freelancers|tango\ credit\ benefits\ for\ freelancers|tango\ credit\ benefit\ for\ gig\ workers|tango\ credit\ benefit\ for\ shift\ workers|tango\ credit\ benefit\ for\ night\ staff|tango\ credit\ benefit\ for\ weekend\ staff|tango\ credit\ benefit\ for\ hourly\ staff|tango\ credit\ benefit\ for\ managers|tango\ credit\ benefit\ for\ directors|tango\ credit\ benefit\ for\ drivers|tango\ credit\ benefit\ for\ nurses|tango\ credit\ benefit\ for\ trainees|tango\ credit\ benefit\ for\ part\-time\ workers|tango\ credit\ benefits\ for\ part\-time\ workers|tango\ credit\ benefit\ for\ full\-time\ workers|tango\ credit\ benefits\ for\ full\-time\ workers|tango\ credit\ benefit\ for\ our\ contractors|tango\ credit\ benefits\ for\ our\ contractors|tango\ credit\ benefit\ of\ \$250|tango\ credit\ benefit\ of\ \$300|tango\ credit\ benefit\ worth\ \$100|tango\ credit\ benefit\ worth\ \$500|tango\ credit\ benefit\ up\ to\ \$100|tango\ credit\ benefits\ up\ to\ \$100|tango\ credit\ benefit\ \(monthly\)|tango\ credit\ benefits\ \(monthly\)|tango\ credit\ benefit\ \(remote\)|tango\ credit\ benefit\ \(for\ employees\)|tango\ credit\ benefit\ subsidy|tango\ credit\ benefit\ discount|tango\ credit\ benefit\ voucher|subsidized\ tango\ credit\ benefit|subsidized\ tango\ credit\ benefits|company\ tango\ credit\ benefit|company\ tango\ credit\ benefits|tango\ credit\ benefit\ –\ program|tango\ credit\ benefit\ –\ included|tango\ credit\ benefit!!|tango\ credit\ benefits!!|tango\ credit\ benefit!\?|tango\ credit\ benefit\ for\ students|tango\ credit\ benefits\ for\ students|tango\ credit\ benefit\ for\ learners|tango\ credit\ benefits\ for\ learners|tango\ credit\ benefit\ for\ pupils|tango\ credit\ benefit\ for\ teachers|tango\ credit\ benefit\ for\ parents|tango\ credit\ benefit\ for\ graduates|tango\ credit\ benefit\ for\ alumni|tango\ credit\ benefit\ for\ a\ student|student\ tango\ credit\ benefit|student\ tango\ credit\ benefits|tango\ credit\ benefit\ credit|tango\ credit\ benefits\ credit|tango\ credit\ benefit\ credits|tango\ credit\ benefit\ worth\ \$250|tango\ credit\ benefits\ worth\ \$250|tango\ credit\ benefit\ worth\ \$50|tango\ credit\ benefit\ worth\ \$200|tango\ credit\ benefit\ worth\ \$75|tango\ credit\ benefit\ worth\ \$150|tango\ credit\ benefit\ of\ \$500|tango\ credit\ benefits\ of\ \$500|tango\ credit\ benefit\ up\ to\ \$250|tango\ credit\ benefits\ up\ to\ \$250|tango\ credit\ benefit\ allowance|tango\ credit\ benefits\ allowance|tango\ credit\ benefit\ cashback|tango\ credit\ benefit\ rebate|tango\ credit\ benefit\ refund|tango\ credit\ benefit\-programs|tango\ credit\ benefits\-programs|tango\ credit\ benefit\-plans|tango\ credit\ benefit\-packages|tango\ credit\ benefit–program|tango\ credit\ benefit–programs|tango\ credit\ benefit–plan|tango\ credit\ benefit–plans|tango\ credit\ benefit–package|tango\ credit\ benefit–packages|tango\ credit\ benefits–program|tango\ credit\ benefits–programs|tango\ credit\ benefit—program|tango\ credit\ benefit—programs|tango\ credit\ benefit—plan|tango\ credit\ benefit—package|tango\ credit\ benefit\ \(staff\)|tango\ credit\ benefits\ \(staff\)|tango\ credit\ benefit\ \(employees\)|tango\ credit\ benefit\ \(team\)|tango\ credit\ benefit\ \(all\ staff\)|tango\ credit\ benefit\ \(everyone\)|tango\ credit\ benefit\ \(for\ staff\)|no\ tango\ credit\ benefit|no\ tango\ credit\ benefits|tango\ credit\ benefit\ policy|tango\ credit\ benefits\ policy|tango\ credit\ benefit\ policies|tango\ credit\ benefits–plan|tango\ credit\ benefits–plans|tango\ credit\ benefits–package|tango\ credit\ benefits–packages|tango\ credit\ benefits—program|tango\ credit\ benefits—programs|tango\ credit\ benefits—plan|tango\ credit\ benefits—plans|tango\ credit\ benefits—package|tango\ credit\ benefits—packages|tango\ credit\ benefit—plans|tango\ credit\ benefit—packages|tango\ credit\ benefit\-perk|tango\ credit\ benefit\-perks|tango\ credit\ benefits\-perk|tango\ credit\ benefit\-scheme|tango\ credit\ benefit\-schemes|tango\ credit\ benefit\-option|tango\ credit\ benefit\-options|tango\ credit\ benefit\-policy|tango\ credit\ benefit\-policies|tango\ credit\ benefit\-entitlement|tango\ credit\ benefit\-reimbursement|tango\ credit\ benefit\-stipend|tango\ credit\ benefit\-allowance|a\ tango\ credit\ benefit\ plan|a\ tango\ credit\ benefit\ plans|a\ tango\ credit\ benefit\ package|a\ tango\ credit\ benefit\ packages|a\ tango\ credit\ benefits\ plan|a\ tango\ credit\ benefits\ package|a\ tango\ credit\ benefit\ perk|a\ tango\ credit\ benefit\ scheme|a\ tango\ credit\ benefit\ policy|the\ tango\ credit\ benefit\ plan|the\ tango\ credit\ benefit\ package|the\ tango\ credit\ benefits\ plan|the\ tango\ credit\ benefits\ package|the\ tango\ credit\ benefit\ perk|the\ tango\ credit\ benefit\ scheme|tango\ credit\ benefit\ today|tango\ credit\ benefits\ today|tango\ credit\ benefit\ now|tango\ credit\ benefits\ now|tango\ credit\ benefit\ plan\ today|tango\ credit\ benefit\ program\ today|tango\ credit\ benefit\ of\ \$400|tango\ credit\ benefits\ of\ \$400|tango\ credit\ benefit\ worth\ \$400|tango\ credit\ benefits\ worth\ \$400|tango\ credit\ benefit\ up\ to\ \$400|tango\ credit\ benefits\ up\ to\ \$400|tango\ credit\ benefit\ of\ \$600|tango\ credit\ benefits\ of\ \$600|tango\ credit\ benefit\ worth\ \$600|tango\ credit\ benefits\ worth\ \$600|tango\ credit\ benefit\ up\ to\ \$600|tango\ credit\ benefits\ up\ to\ \$600|tango\ credit\ benefit\ of\ \$800|tango\ credit\ benefits\ of\ \$800|tango\ credit\ benefit\ worth\ \$800|tango\ credit\ benefits\ worth\ \$800|tango\ credit\ benefit\ up\ to\ \$800|tango\ credit\ benefits\ up\ to\ \$800|tango\ credit\ benefit\ for\ dads|tango\ credit\ benefits\ for\ dads|tango\ credit\ benefit\ for\ fathers|tango\ credit\ benefits\ for\ fathers|tango\ credit\ benefits\ for\ parents|tango\ credit\ benefit\ for\ crew|tango\ credit\ benefits\ for\ crew|tango\ credit\ benefit\ for\ aides|tango\ credit\ benefits\ for\ aides|tango\ credit\ benefit\ for\ temps|tango\ credit\ benefits\ for\ temps|tango\ credit\ benefit\ for\ helpers|tango\ credit\ benefits\ for\ helpers|tango\ credit\ benefit\ for\ apprentices|tango\ credit\ benefits\ for\ apprentices|tango\ credit\ benefit\ for\ applicants|tango\ credit\ benefits\ for\ applicants|tango\ credit\ benefit\ for\ candidates|tango\ credit\ benefits\ for\ candidates|tango\ credit\ benefit\ for\ executives|tango\ credit\ benefits\ for\ executives|tango\ credit\ benefit\ bonus|tango\ credit\ benefits\ bonus|tango\ credit\ benefit\ grant|tango\ credit\ benefits\ grant|tango\ credit\ benefit\ points|tango\ credit\ benefits\ points|tango\ credit\ benefit\ reward|tango\ credit\ benefits\ reward|tango\ credit\ benefit\ coverage|tango\ credit\ benefits\ coverage|tango\ credit\ benefit\ fund|tango\ credit\ benefits\ fund|tango\ credit\ benefit\ support|tango\ credit\ benefits\ support|additional\ tango\ credit\ benefit|additional\ tango\ credit\ benefits|extra\ tango\ credit\ benefit|extra\ tango\ credit\ benefits|tango\ credit\ benefit\ \$400|tango\ credit\ benefits\ \$400|tango\ credit\ benefit\ \$600|tango\ credit\ benefits\ \$600|tango\ credit\ benefit\ \$800|tango\ credit\ benefits\ \$800|tango\ credit\ benefit\ \$900|tango\ credit\ benefits\ \$900|tango\ credit\ benefit\ of\ \$900|tango\ credit\ benefits\ of\ \$900|tango\ credit\ benefit\ worth\ \$900|tango\ credit\ benefits\ worth\ \$900|tango\ credit\ benefit\ up\ to\ \$900|tango\ credit\ benefits\ up\ to\ \$900|tango\ credit\ benefit\ for\ moms|tango\ credit\ benefits\ for\ moms|tango\ credit\ benefit\ for\ mothers|tango\ credit\ benefits\ for\ mothers|tango\ credit\ benefit\ for\ kids|tango\ credit\ benefits\ for\ kids|tango\ credit\ benefit\ for\ children|tango\ credit\ benefits\ for\ children|tango\ credit\ benefit\ for\ seniors|tango\ credit\ benefits\ for\ seniors|tango\ credit\ benefit\ for\ retirees|tango\ credit\ benefits\ for\ retirees|tango\ credit\ benefit\ for\ veterans|tango\ credit\ benefits\ for\ veterans|tango\ credit\ benefit\ for\ spouses|tango\ credit\ benefits\ for\ spouses|tango\ credit\ benefit\ for\ partners|tango\ credit\ benefits\ for\ partners|tango\ credit\ benefit\ for\ families|tango\ credit\ benefits\ for\ families|tango\ credit\ benefit\ for\ dependents|tango\ credit\ benefits\ for\ dependents|tango\ credit\ benefit\ card|tango\ credit\ benefits\ card|tango\ credit\ benefit\ pass|tango\ credit\ benefits\ pass|tango\ credit\ benefit\ access|tango\ credit\ benefits\ access|tango\ credit\ benefit\ entry|tango\ credit\ benefits\ entry|tango\ credit\ benefit\ \$1000|tango\ credit\ benefits\ \$1000|tango\ credit\ benefit\ worth\ \$1000|tango\ credit\ benefits\ worth\ \$1000|tango\ credit\ benefit\ up\ to\ \$1000|tango\ credit\ benefits\ up\ to\ \$1000|tango\ credit\ benefit\ \$125|tango\ credit\ benefits\ \$125|tango\ credit\ benefit\ \$175|tango\ credit\ benefits\ \$175|tango\ credit\ benefit\ for\ grandparents|tango\ credit\ benefits\ for\ grandparents|tango\ credit\ benefit\ for\ toddlers|tango\ credit\ benefits\ for\ toddlers|tango\ credit\ benefit\ for\ infants|tango\ credit\ benefits\ for\ infants|tango\ credit\ benefit\ for\ babies|tango\ credit\ benefits\ for\ babies|tango\ credit\ benefit\ for\ teens|tango\ credit\ benefits\ for\ teens|tango\ credit\ benefit\ for\ teenagers|tango\ credit\ benefits\ for\ teenagers|tango\ credit\ benefit\ for\ adults|tango\ credit\ benefits\ for\ adults|tango\ credit\ benefit\ for\ women|tango\ credit\ benefits\ for\ women|tango\ credit\ benefit\ for\ men|tango\ credit\ benefits\ for\ men|tango\ credit\ benefit\ for\ girls|tango\ credit\ benefits\ for\ girls|tango\ credit\ benefit\ for\ boys|tango\ credit\ benefits\ for\ boys|tango\ credit\ benefit\ ticket|tango\ credit\ benefits\ ticket|tango\ credit\ benefits\ voucher|tango\ credit\ benefit\ membership|tango\ credit\ benefits\ membership|tango\ credit\ benefit\ subscription|tango\ credit\ benefits\ subscription|tango\ credit\ benefit\ \$1500|tango\ credit\ benefits\ \$1500|tango\ credit\ benefit\ worth\ \$1500|tango\ credit\ benefits\ worth\ \$1500|tango\ credit\ benefit\ up\ to\ \$1500|tango\ credit\ benefits\ up\ to\ \$1500|tango\ credit\ benefit\ \$225|tango\ credit\ benefits\ \$225|tango\ credit\ benefit\ \$275|tango\ credit\ benefits\ \$275|tango\ credit\ benefit\ is\ included|tango\ credit\ benefits\ are\ included|tango\ credit\ benefit\ is\ provided|tango\ credit\ benefits\ are\ provided|tango\ credit\ benefit\ \-\ included|tango\ credit\ benefits\ \-\ included|tango\ credit\ benefit\ \-\ provided|tango\ credit\ benefits\ \-\ provided|a\ monthly\ tango\ credit\ benefit|a\ monthly\ tango\ credit\ benefits|the\ monthly\ tango\ credit\ benefit|tango\ credit\ benefit\ per\ month|tango\ credit\ benefits\ per\ month|tango\ credit\ benefit\ per\ year|tango\ credit\ benefits\ per\ year|tango\ credit\ benefit\ \(worth\ \$100\)|tango\ credit\ benefits\ \(worth\ \$100\)|tango\ credit\ benefit\ \&\ more|tango\ credit\ benefits\ \&\ more|tango\ credit\ benefit\ from\ day\ one|tango\ credit\ benefits\ from\ day\ one|tango\ credit\ benefit\ for\ every\ employee|tango\ credit\ benefits\ for\ every\ employee|tango\ credit\ benefit\ for\ each\ employee|tango\ credit\ benefits\ for\ each\ employee|tango\ credit\ benefit\ for\ every\ worker|tango\ credit\ benefits\ for\ every\ worker|tango\ credit\ benefit\ for\ each\ worker|tango\ credit\ benefits\ for\ each\ worker|tango\ credit\ benefit\ for\ employee|tango\ credit\ benefits\ for\ employee|tango\ credit\ benefit\ for\ worker|tango\ credit\ benefits\ for\ worker|tango\ credit\ benefit\ for\ all\ the\ staff|tango\ credit\ benefits\ for\ all\ the\ staff|tango\ credit\ benefit\ for\ all\ the\ employees|tango\ credit\ benefits\ for\ all\ the\ employees|tango\ credit\ benefit\ perks|tango\ credit\ benefits\ perks|tango\ credit\ benefit\ weekly|tango\ credit\ benefits\ weekly|tango\ credit\ benefit\ \$700|tango\ credit\ benefits\ \$700|tango\ credit\ benefit\ \$500|tango\ credit\ benefits\ \$500|tango\ credit\ benefit\ worth\ \$950|tango\ credit\ benefits\ worth\ \$950|tango\ credit\ benefit\ worth\ \$700|tango\ credit\ benefits\ worth\ \$700|tango\ credit\ benefit\ up\ to\ \$700|tango\ credit\ benefits\ up\ to\ \$700|tango\ credit\ benefit\ for\ sons|tango\ credit\ benefits\ for\ sons|tango\ credit\ benefit\ for\ daughters|tango\ credit\ benefits\ for\ daughters|tango\ credit\ benefit\ for\ siblings|tango\ credit\ benefits\ for\ siblings|tango\ credit\ benefit\ for\ brothers|tango\ credit\ benefits\ for\ brothers|tango\ credit\ benefit\ for\ sisters|tango\ credit\ benefits\ for\ sisters|tango\ credit\ benefit\ for\ husbands|tango\ credit\ benefits\ for\ husbands|tango\ credit\ benefit\ for\ wives|tango\ credit\ benefits\ for\ wives|tango\ credit\ benefit\ for\ grandchildren|tango\ credit\ benefits\ for\ grandchildren|tango\ credit\ benefit\ for\ nieces|tango\ credit\ benefits\ for\ nieces|tango\ credit\ benefit\ for\ nephews|tango\ credit\ benefits\ for\ nephews|tango\ credit\ benefit\ for\ uncles|tango\ credit\ benefits\ for\ uncles|tango\ credit\ benefit\ for\ aunts|tango\ credit\ benefits\ for\ aunts|tango\ credit\ benefit\ for\ cousins|tango\ credit\ benefits\ for\ cousins|tango\ credit\ benefit\ wallet|tango\ credit\ benefits\ wallet|tango\ credit\ benefit\ gift|tango\ credit\ benefits\ gift|tango\ credit\ benefit\ coupon|tango\ credit\ benefits\ coupon|tango\ credit\ benefit\ deal|tango\ credit\ benefits\ deal|tango\ credit\ benefit\ credit\ card|tango\ credit\ benefits\ credit\ card|tango\ credit\ benefit\ gift\ card|tango\ credit\ benefits\ gift\ card|tango\ credit\ benefit\ \$2000|tango\ credit\ benefits\ \$2000|tango\ credit\ benefit\ worth\ \$2000|tango\ credit\ benefits\ worth\ \$2000|tango\ credit\ benefit\ up\ to\ \$2000|tango\ credit\ benefits\ up\ to\ \$2000|tango\ credit\ benefit\ \$325|tango\ credit\ benefits\ \$325|tango\ credit\ benefit\ \$375|tango\ credit\ benefits\ \$375|tango\ credit\ benefit…|tango\ credit\ benefits…|tango\ credit\ benefit\ …|tango\ credit\ benefits\ …|tango\ credit\ benefit\-|tango\ credit\ benefits\-|tango\ credit\ benefit\ \-|tango\ credit\ benefits\ \-|tango\ credit\ benefit–|tango\ credit\ benefits–|tango\ credit\ benefit—|tango\ credit\ benefits—|tango\ credit\ benefit\ wallet\ for\ employees|tango\ credit\ benefits\ wallet\ for\ employees|tango\ credit\ benefit\ wallet\ for\ staff|tango\ credit\ benefits\ wallet\ for\ staff|tango\ credit\ benefit\ for\ in\-laws|tango\ credit\ benefits\ for\ in\-laws|tango\ credit\ benefit\ for\ stepchildren|tango\ credit\ benefits\ for\ stepchildren|tango\ credit\ benefit\ for\ stepkids|tango\ credit\ benefits\ for\ stepkids|tango\ credit\ benefit\ for\ foster\ children|tango\ credit\ benefits\ for\ foster\ children|tango\ credit\ benefit\ for\ adopted\ children|tango\ credit\ benefits\ for\ adopted\ children|tango\ credit\ benefit\ for\ godchildren|tango\ credit\ benefits\ for\ godchildren|tango\ credit\ benefit\ for\ grandsons|tango\ credit\ benefits\ for\ grandsons|tango\ credit\ benefit\ for\ granddaughters|tango\ credit\ benefits\ for\ granddaughters|tango\ credit\ benefit\ for\ great\-grandchildren|tango\ credit\ benefits\ for\ great\-grandchildren|tango\ credit\ benefit\ for\ parents\-in\-law|tango\ credit\ benefits\ for\ parents\-in\-law|tango\ credit\ benefit\ for\ mothers\-in\-law|tango\ credit\ benefits\ for\ mothers\-in\-law|tango\ credit\ benefit\ for\ fathers\-in\-law|tango\ credit\ benefits\ for\ fathers\-in\-law|tango\ credit\ benefit\ for\ sisters\-in\-law|tango\ credit\ benefits\ for\ sisters\-in\-law|tango\ credit\ benefit\ for\ brothers\-in\-law|tango\ credit\ benefits\ for\ brothers\-in\-law|tango\ credit\ benefit\ check|tango\ credit\ benefits\ check|tango\ credit\ benefit\ payout|tango\ credit\ benefits\ payout|tango\ credit\ benefit\ app|tango\ credit\ benefits\ app|tango\ credit\ benefit\ portal|tango\ credit\ benefits\ portal|tango\ credit\ benefit\ account|tango\ credit\ benefits\ account|tango\ credit\ benefit\ balance|tango\ credit\ benefits\ balance|tango\ credit\ benefit\ \$2500|tango\ credit\ benefits\ \$2500|tango\ credit\ benefit\ worth\ \$2500|tango\ credit\ benefits\ worth\ \$2500|tango\ credit\ benefit\ up\ to\ \$2500|tango\ credit\ benefits\ up\ to\ \$2500|tango\ credit\ benefit\ \$100|tango\ credit\ benefits\ \$100|tango\ credit\ benefit\ \$425|tango\ credit\ benefits\ \$425|tango\ credit\ benefit\ \$475|tango\ credit\ benefits\ \$475|tango\ credit\ benefit\ each\ month|tango\ credit\ benefits\ each\ month|tango\ credit\ benefit\ every\ month|tango\ credit\ benefits\ every\ month|tango\ credit\ benefit\ each\ year|tango\ credit\ benefits\ each\ year|tango\ credit\ benefit\ every\ year|tango\ credit\ benefits\ every\ year|tango\ credit\ benefit\ each\ week|tango\ credit\ benefits\ each\ week|tango\ credit\ benefit\ every\ week|tango\ credit\ benefits\ every\ week|tango\ credit\ benefit\ each\ day|tango\ credit\ benefits\ each\ day|tango\ credit\ benefit\ every\ day|tango\ credit\ benefits\ every\ day|tango\ credit\ benefit\ per\ week|tango\ credit\ benefits\ per\ week|tango\ credit\ benefit\ per\ day|tango\ credit\ benefits\ per\ day|tango\ credit\ benefit;|tango\ credit\ benefits;|tango\ credit\ benefit,|tango\ credit\ benefits,|tango\ credit\ benefit\ check\ for\ employees|tango\ credit\ benefits\ check\ for\ employees|tango\ credit\ benefit\ account\ for\ staff|tango\ credit\ benefits\ account\ for\ staff|free\ tango\ credit\ benefits\ for\ all\ staff|free\ tango\ credit\ benefit\ for\ all\ employees|free\ tango\ credit\ benefits\ for\ all\ employees|free\ tango\ credit\ benefits\ for\ team|free\ tango\ credit\ benefit\ for\ volunteers|free\ tango\ credit\ benefits\ for\ volunteers|free\ tango\ credit\ benefit\ for\ workers|free\ tango\ credit\ benefits\ for\ workers|free\ tango\ credit\ benefit\ for\ everyone|free\ tango\ credit\ benefits\ for\ everyone|free\ tango\ credit\ benefit\ for\ team\ members|free\ tango\ credit\ benefits\ for\ team\ members|free\ tango\ credit\ benefit\ for\ colleagues|free\ tango\ credit\ benefits\ for\ colleagues|includes\ tango\ credit\ benefit\ for\ staff|includes\ tango\ credit\ benefits\ for\ staff|includes\ tango\ credit\ benefit\ for\ employees|includes\ tango\ credit\ benefits\ for\ employees|includes\ tango\ credit\ benefit\ for\ all\ staff|includes\ tango\ credit\ benefits\ for\ all\ staff|includes\ tango\ credit\ benefit\ for\ all\ employees|includes\ tango\ credit\ benefits\ for\ all\ employees|includes\ tango\ credit\ benefit\ for\ team|includes\ tango\ credit\ benefits\ for\ team|includes\ tango\ credit\ benefit\ for\ volunteers|includes\ tango\ credit\ benefits\ for\ volunteers|includes\ tango\ credit\ benefit\ for\ workers|includes\ tango\ credit\ benefits\ for\ workers|includes\ tango\ credit\ benefit\ for\ everyone|includes\ tango\ credit\ benefits\ for\ everyone|includes\ tango\ credit\ benefit\ for\ team\ members|includes\ tango\ credit\ benefits\ for\ team\ members|includes\ tango\ credit\ benefit\ for\ colleagues|includes\ tango\ credit\ benefits\ for\ colleagues|with\ tango\ credit\ benefit\ for\ staff|with\ tango\ credit\ benefits\ for\ staff|with\ tango\ credit\ benefit\ for\ employees|with\ tango\ credit\ benefits\ for\ employees|with\ tango\ credit\ benefit\ for\ all\ staff|with\ tango\ credit\ benefits\ for\ all\ staff|with\ tango\ credit\ benefit\ for\ all\ employees|with\ tango\ credit\ benefits\ for\ all\ employees|with\ tango\ credit\ benefit\ for\ team|with\ tango\ credit\ benefits\ for\ team|with\ tango\ credit\ benefit\ for\ volunteers|with\ tango\ credit\ benefits\ for\ volunteers|with\ tango\ credit\ benefit\ for\ workers|with\ tango\ credit\ benefits\ for\ workers|with\ tango\ credit\ benefit\ for\ everyone|with\ tango\ credit\ benefits\ for\ everyone|with\ tango\ credit\ benefit\ for\ team\ members|with\ tango\ credit\ benefits\ for\ team\ members|with\ tango\ credit\ benefit\ for\ colleagues|with\ tango\ credit\ benefits\ for\ colleagues|our\ tango\ credit\ benefits\ for\ employees|our\ tango\ credit\ benefit\ for\ all\ staff|our\ tango\ credit\ benefits\ for\ all\ staff|our\ tango\ credit\ benefit\ for\ all\ employees|our\ tango\ credit\ benefits\ for\ all\ employees|our\ tango\ credit\ benefits\ for\ team|our\ tango\ credit\ benefit\ for\ volunteers|our\ tango\ credit\ benefits\ for\ volunteers|our\ tango\ credit\ benefit\ for\ workers|our\ tango\ credit\ benefits\ for\ workers|our\ tango\ credit\ benefit\ for\ everyone|our\ tango\ credit\ benefits\ for\ everyone|our\ tango\ credit\ benefit\ for\ team\ members|our\ tango\ credit\ benefits\ for\ team\ members|our\ tango\ credit\ benefit\ for\ colleagues|our\ tango\ credit\ benefits\ for\ colleagues|your\ tango\ credit\ benefits\ for\ staff|your\ tango\ credit\ benefit\ for\ employees|your\ tango\ credit\ benefits\ for\ employees|your\ tango\ credit\ benefit\ for\ all\ staff|your\ tango\ credit\ benefits\ for\ all\ staff|your\ tango\ credit\ benefit\ for\ all\ employees|your\ tango\ credit\ benefits\ for\ all\ employees|your\ tango\ credit\ benefit\ for\ team|your\ tango\ credit\ benefits\ for\ team|your\ tango\ credit\ benefit\ for\ volunteers|your\ tango\ credit\ benefits\ for\ volunteers|your\ tango\ credit\ benefit\ for\ workers|your\ tango\ credit\ benefits\ for\ workers|your\ tango\ credit\ benefit\ for\ everyone|your\ tango\ credit\ benefits\ for\ everyone|your\ tango\ credit\ benefit\ for\ team\ members|your\ tango\ credit\ benefits\ for\ team\ members|your\ tango\ credit\ benefit\ for\ colleagues|your\ tango\ credit\ benefits\ for\ colleagues|tango\ credit\ benefit\ for\ widows|tango\ credit\ benefits\ for\ widows|tango\ credit\ benefit\ for\ widowers|tango\ credit\ benefits\ for\ widowers|tango\ credit\ benefit\ for\ orphans|tango\ credit\ benefits\ for\ orphans|tango\ credit\ benefit\ for\ foster\ parents|tango\ credit\ benefits\ for\ foster\ parents|tango\ credit\ benefit\ for\ single\ parents|tango\ credit\ benefits\ for\ single\ parents|tango\ credit\ benefit\ for\ new\ parents|tango\ credit\ benefits\ for\ new\ parents|tango\ credit\ benefit\ for\ expecting\ mothers|tango\ credit\ benefits\ for\ expecting\ mothers|tango\ credit\ benefit\ for\ pregnant\ women|tango\ credit\ benefits\ for\ pregnant\ women|tango\ credit\ benefit\ helpline|tango\ credit\ benefits\ helpline|tango\ credit\ benefit\ hotline|tango\ credit\ benefits\ hotline|tango\ credit\ benefit\ center|tango\ credit\ benefits\ center|tango\ credit\ benefit\ centre|tango\ credit\ benefits\ centre|tango\ credit\ benefit\ office|tango\ credit\ benefits\ office|tango\ credit\ benefit\ desk|tango\ credit\ benefits\ desk|tango\ credit\ benefit\ line|tango\ credit\ benefits\ line|tango\ credit\ benefit\ \$3000|tango\ credit\ benefits\ \$3000|tango\ credit\ benefit\ worth\ \$3000|tango\ credit\ benefits\ worth\ \$3000|tango\ credit\ benefit\ up\ to\ \$3000|tango\ credit\ benefits\ up\ to\ \$3000|tango\ credit\ benefit\ \$525|tango\ credit\ benefits\ \$525|tango\ credit\ benefit\ \$575|tango\ credit\ benefits\ \$575|tango\ credit\ benefit\ twice\ a\ month|tango\ credit\ benefits\ twice\ a\ month|tango\ credit\ benefit\ twice\ a\ year|tango\ credit\ benefits\ twice\ a\ year|tango\ credit\ benefit\ once\ a\ month|tango\ credit\ benefits\ once\ a\ month|tango\ credit\ benefit\ once\ a\ year|tango\ credit\ benefits\ once\ a\ year|tango\ credit\ benefit\.\.|tango\ credit\ benefits\.\.|free\ tango\-credit\ benefit|free\ tango\-credit\ benefits|includes\ tango\-credit\ benefit|includes\ tango\-credit\ benefits|with\ tango\-credit\ benefit|with\ tango\-credit\ benefits|our\ tango\-credit\ benefit|our\ tango\-credit\ benefits|your\ tango\-credit\ benefit|your\ tango\-credit\ benefits|a\ tango\-credit\ benefits|the\ tango\-credit\ benefit|monthly\ tango\-credit\ benefit|monthly\ tango\-credit\ benefits|annual\ tango\-credit\ benefit|annual\ tango\-credit\ benefits|generous\ tango\-credit\ benefit|generous\ tango\-credit\ benefits|paid\ tango\-credit\ benefit|paid\ tango\-credit\ benefits|tango\-credit\ benefits\ for\ employees|tango\-credit\ benefits\ for\ all\ staff|tango\-credit\ benefits\ for\ all\ employees|tango\-credit\ benefits\ for\ team|tango\-credit\ benefit\ for\ volunteers|tango\-credit\ benefits\ for\ volunteers|tango\-credit\ benefit\ for\ workers|tango\-credit\ benefits\ for\ workers|tango\-credit\ benefit\ for\ everyone|tango\-credit\ benefits\ for\ everyone|tango\-credit\ benefit\ for\ team\ members|tango\-credit\ benefits\ for\ team\ members|tango\-credit\ benefit\ for\ colleagues|tango\-credit\ benefits\ for\ colleagues|tango\-credit\ benefit\ for\ contractors|tango\-credit\ benefits\ for\ contractors|tango\-credit\ benefit\ for\ interns|tango\-credit\ benefits\ for\ interns|tango\-credit\ benefit\ package|tango\-credit\ benefits\ package|tango\-credit\ benefit\ scheme|tango\-credit\ benefits\ scheme|tango\-credit\ benefit\ policy|tango\-credit\ benefits\ policy|tango\-credit\ benefit\ perk|tango\-credit\ benefits\ perk|tango\-credit\ benefit\ options|tango\-credit\ benefits\ options|tango\ credit\ benefit\ \$3500|tango\ credit\ benefits\ \$3500|tango\ credit\ benefit\ worth\ \$3500|tango\ credit\ benefits\ worth\ \$3500|tango\ credit\ benefit\ up\ to\ \$3500|tango\ credit\ benefits\ up\ to\ \$3500|tango\ credit\ benefit\ \$625|tango\ credit\ benefits\ \$625|tango\ credit\ benefit\ \$675|tango\ credit\ benefits\ \$675|tango\ credit\ benefit\ for\ stepparents|tango\ credit\ benefits\ for\ stepparents|tango\ credit\ benefit\ for\ stepmothers|tango\ credit\ benefits\ for\ stepmothers|tango\ credit\ benefit\ for\ stepfathers|tango\ credit\ benefits\ for\ stepfathers|tango\ credit\ benefit\ for\ godparents|tango\ credit\ benefits\ for\ godparents|tango\ credit\ benefit\ for\ godmothers|tango\ credit\ benefits\ for\ godmothers|tango\ credit\ benefit\ for\ godfathers|tango\ credit\ benefits\ for\ godfathers|tango\ credit\ benefit\ for\ boyfriends|tango\ credit\ benefits\ for\ boyfriends|tango\ credit\ benefit\ for\ girlfriends|tango\ credit\ benefits\ for\ girlfriends|tango\ credit\ benefit\ marketplace|tango\ credit\ benefits\ marketplace|tango\ credit\ benefit\ store|tango\ credit\ benefits\ store|tango\ credit\ benefit\ shop|tango\ credit\ benefits\ shop|tango\ credit\ benefit\ catalog|tango\ credit\ benefits\ catalog|tango\ credit\ benefit\ catalogue|tango\ credit\ benefits\ catalogue|tango\ credit\ benefit\ directory|tango\ credit\ benefits\ directory|tango\ credit\ benefit\ guide|tango\ credit\ benefits\ guide|tango\ credit\ benefit\ handbook|tango\ credit\ benefits\ handbook|tango\ credit\ benefit\ every\ other\ month|tango\ credit\ benefits\ every\ other\ month|tango\ credit\ benefit\ every\ other\ year|tango\ credit\ benefits\ every\ other\ year|tango\ credit\ benefit\ every\ other\ week|tango\ credit\ benefits\ every\ other\ week|tango\ credit\ benefit\ twice\ weekly|tango\ credit\ benefits\ twice\ weekly|tango\ credit\ benefit\ twice\ monthly|tango\ credit\ benefits\ twice\ monthly|tango\ credit\ benefit\ twice\ yearly|tango\ credit\ benefits\ twice\ yearly|tango\ credit\ benefit\ once\ weekly|tango\ credit\ benefits\ once\ weekly|tango\ credit\ benefits\.\.\.|"tango\ credit\ benefit"|"tango\ credit\ benefits"|'tango\ credit\ benefit'|'tango\ credit\ benefits'|“tango\ credit\ benefit”|“tango\ credit\ benefits”|‘tango\ credit\ benefit’|‘tango\ credit\ benefits’|\[tango\ credit\ benefit\]|\[tango\ credit\ benefits\]|\{tango\ credit\ benefit\}|\{tango\ credit\ benefits\}|«tango\ credit\ benefit»|«tango\ credit\ benefits»|\(tango\ credit\ benefit|\(tango\ credit\ benefits|\[tango\ credit\ benefit|\[tango\ credit\ benefits|tango​\ credit\ benefit|tango​\ credit\ benefits|tango\ credit\ bene​fit|tango\ credit\ bene​fits|tango‌\ credit\ benefit|tango‌\ credit\ benefits|tango\ credit\ bene‌fit|tango\ credit\ bene‌fits|tango‍\ credit\ benefit|tango‍\ credit\ benefits|tango\ credit\ bene‍fit|tango\ credit\ bene‍fits|tango­\ credit\ benefit|tango­\ credit\ benefits|tango\ credit\ bene­fit|tango\ credit\ bene­fits|tango⁠\ credit\ benefit|tango⁠\ credit\ benefits|tango\ credit\ bene⁠fit|tango\ credit\ bene⁠fits|tango﻿\ credit\ benefit|tango﻿\ credit\ benefits|tango\ credit\ bene﻿fit|tango\ credit\ bene﻿fits|tango\ credit\ benefit\ \&\ perks|tango\ credit\ benefits\ \&\ perks|tango\ credit\ benefit\ \+\ perks|tango\ credit\ benefits\ \+\ perks|tango\ credit\ benefit\ \&\ benefits|tango\ credit\ benefits\ \&\ benefits|tango\ credit\ benefit\ \+\ benefits|tango\ credit\ benefits\ \+\ benefits|tango\ credit\ benefit\ \&\ extras|tango\ credit\ benefits\ \&\ extras|tango\ credit\ benefit\ \+\ extras|tango\ credit\ benefits\ \+\ extras|plus\ tango\ credit\ benefit|plus\ tango\ credit\ benefits|plus\ tango\ credit\ benefit\ program|plus\ tango\ credit\ benefits\ program|also\ tango\ credit\ benefit|also\ tango\ credit\ benefits|also\ tango\ credit\ benefit\ program|also\ tango\ credit\ benefits\ program|our\ tango\ credit\ benefit\ scheme|our\ tango\ credit\ benefits\ scheme|our\ tango\ credit\ benefit\ perk|our\ tango\ credit\ benefits\ perk|your\ tango\ credit\ benefits\ program|your\ tango\ credit\ benefits\ plan|your\ tango\ credit\ benefit\ package|your\ tango\ credit\ benefits\ package|your\ tango\ credit\ benefit\ scheme|your\ tango\ credit\ benefits\ scheme|your\ tango\ credit\ benefit\ perk|your\ tango\ credit\ benefits\ perk|the\ tango\ credit\ benefits\ program|the\ tango\ credit\ benefits\ scheme|the\ tango\ credit\ benefits\ perk|a\ tango\ credit\ benefits\ scheme|a\ tango\ credit\ benefits\ perk|free\ tango\ credit\ benefit\ package|free\ tango\ credit\ benefits\ package|free\ tango\ credit\ benefit\ scheme|free\ tango\ credit\ benefits\ scheme|free\ tango\ credit\ benefit\ perk|free\ tango\ credit\ benefits\ perk|staff\ tango\ credit\ benefits\ program|staff\ tango\ credit\ benefit\ plan|staff\ tango\ credit\ benefits\ plan|staff\ tango\ credit\ benefit\ package|staff\ tango\ credit\ benefits\ package|staff\ tango\ credit\ benefit\ scheme|staff\ tango\ credit\ benefits\ scheme|staff\ tango\ credit\ benefit\ perk|staff\ tango\ credit\ benefits\ perk|employee\ tango\ credit\ benefits\ plan|employee\ tango\ credit\ benefit\ package|employee\ tango\ credit\ benefits\ package|employee\ tango\ credit\ benefit\ scheme|employee\ tango\ credit\ benefits\ scheme|employee\ tango\ credit\ benefit\ perk|employee\ tango\ credit\ benefits\ perk|monthly\ tango\ credit\ benefit\ scheme|monthly\ tango\ credit\ benefits\ scheme|monthly\ tango\ credit\ benefit\ perk|monthly\ tango\ credit\ benefits\ perk|annual\ tango\ credit\ benefits\ program|annual\ tango\ credit\ benefits\ plan|annual\ tango\ credit\ benefits\ package|annual\ tango\ credit\ benefit\ scheme|annual\ tango\ credit\ benefits\ scheme|annual\ tango\ credit\ benefit\ perk|annual\ tango\ credit\ benefits\ perk|generous\ tango\ credit\ benefits\ plan|generous\ tango\ credit\ benefits\ package|generous\ tango\ credit\ benefit\ scheme|generous\ tango\ credit\ benefits\ scheme|generous\ tango\ credit\ benefit\ perk|generous\ tango\ credit\ benefits\ perk|paid\ tango\ credit\ benefit\ program|paid\ tango\ credit\ benefits\ program|paid\ tango\ credit\ benefit\ plan|paid\ tango\ credit\ benefits\ plan|paid\ tango\ credit\ benefit\ package|paid\ tango\ credit\ benefits\ package|paid\ tango\ credit\ benefit\ scheme|paid\ tango\ credit\ benefits\ scheme|paid\ tango\ credit\ benefit\ perk|paid\ tango\ credit\ benefits\ perk|includes\ tango\ credit\ benefits\ program|includes\ tango\ credit\ benefit\ plan|includes\ tango\ credit\ benefits\ plan|includes\ tango\ credit\ benefit\ package|includes\ tango\ credit\ benefits\ package|includes\ tango\ credit\ benefit\ scheme|includes\ tango\ credit\ benefits\ scheme|includes\ tango\ credit\ benefit\ perk|includes\ tango\ credit\ benefits\ perk|with\ tango\ credit\ benefit\ program|with\ tango\ credit\ benefits\ program|with\ tango\ credit\ benefit\ plan|with\ tango\ credit\ benefits\ plan|with\ tango\ credit\ benefit\ package|with\ tango\ credit\ benefits\ package|with\ tango\ credit\ benefit\ scheme|with\ tango\ credit\ benefits\ scheme|with\ tango\ credit\ benefit\ perk|with\ tango\ credit\ benefits\ perk|tango\ credit\ benefit\ for\ fiances|tango\ credit\ benefits\ for\ fiances|tango\ credit\ benefit\ for\ fiancees|tango\ credit\ benefits\ for\ fiancees|tango\ credit\ benefit\ for\ roommates|tango\ credit\ benefits\ for\ roommates|tango\ credit\ benefit\ for\ housemates|tango\ credit\ benefits\ for\ housemates|tango\ credit\ benefit\ for\ neighbors|tango\ credit\ benefits\ for\ neighbors|tango\ credit\ benefit\ for\ neighbours|tango\ credit\ benefits\ for\ neighbours|tango\ credit\ benefit\ for\ guests|tango\ credit\ benefits\ for\ guests|tango\ credit\ benefit\ for\ visitors|tango\ credit\ benefits\ for\ visitors|tango\ credit\ benefit\ lounge|tango\ credit\ benefits\ lounge|tango\ credit\ benefit\ room|tango\ credit\ benefits\ room|tango\ credit\ benefit\ space|tango\ credit\ benefits\ space|tango\ credit\ benefit\ area|tango\ credit\ benefits\ area|tango\ credit\ benefit\ zone|tango\ credit\ benefits\ zone|tango\ credit\ benefit\ corner|tango\ credit\ benefits\ corner|tango\ credit\ benefit\ hub|tango\ credit\ benefits\ hub|tango\ credit\ benefit\ club|tango\ credit\ benefits\ club|tango\ credit\ benefit\ \$4000|tango\ credit\ benefits\ \$4000|tango\ credit\ benefit\ worth\ \$4000|tango\ credit\ benefits\ worth\ \$4000|tango\ credit\ benefit\ up\ to\ \$4000|tango\ credit\ benefits\ up\ to\ \$4000|tango\ credit\ benefit\ \$725|tango\ credit\ benefits\ \$725|tango\ credit\ benefit\ \$775|tango\ credit\ benefits\ \$775|tango\ credit\ benefit\ every\ fortnight|tango\ credit\ benefits\ every\ fortnight|tango\ credit\ benefit\ fortnightly|tango\ credit\ benefits\ fortnightly|tango\ credit\ benefit\ biweekly|tango\ credit\ benefits\ biweekly|tango\ credit\ benefit\ every\ two\ weeks|tango\ credit\ benefits\ every\ two\ weeks|tango\ credit\ benefit\ every\ two\ months|tango\ credit\ benefits\ every\ two\ months|tango\ credit\ benefit\~|tango\ credit\ benefits\~|tango\ credit\ benefit\*|tango\ credit\ benefits\*|tango\ credit\ benefit\ for\ landlords|tango\ credit\ benefits\ for\ landlords|tango\ credit\ benefit\ for\ landladies|tango\ credit\ benefits\ for\ landladies|tango\ credit\ benefit\ for\ tenants|tango\ credit\ benefits\ for\ tenants|tango\ credit\ benefit\ for\ renters|tango\ credit\ benefits\ for\ renters|tango\ credit\ benefit\ for\ homeowners|tango\ credit\ benefits\ for\ homeowners|tango\ credit\ benefit\ for\ residents|tango\ credit\ benefits\ for\ residents|tango\ credit\ benefit\ for\ occupants|tango\ credit\ benefits\ for\ occupants|tango\ credit\ benefit\ for\ dwellers|tango\ credit\ benefits\ for\ dwellers|tango\ credit\ benefit\ for\ lodgers|tango\ credit\ benefits\ for\ lodgers|tango\ credit\ benefit\ for\ boarders|tango\ credit\ benefits\ for\ boarders|tango\ credit\ benefit\ arena|tango\ credit\ benefits\ arena|tango\ credit\ benefit\ stadium|tango\ credit\ benefits\ stadium|tango\ credit\ benefit\ venue|tango\ credit\ benefits\ venue|tango\ credit\ benefit\ campus|tango\ credit\ benefits\ campus|tango\ credit\ benefit\ facility|tango\ credit\ benefits\ facility|tango\ credit\ benefit\ complex|tango\ credit\ benefits\ complex|tango\ credit\ benefit\ pavilion|tango\ credit\ benefits\ pavilion|tango\ credit\ benefit\ terrace|tango\ credit\ benefits\ terrace|tango\ credit\ benefit\ balcony|tango\ credit\ benefits\ balcony|tango\ credit\ benefit\ deck|tango\ credit\ benefits\ deck|tango\ credit\ benefit\ patio|tango\ credit\ benefits\ patio|tango\ credit\ benefit\ \$4500|tango\ credit\ benefits\ \$4500|tango\ credit\ benefit\ worth\ \$4500|tango\ credit\ benefits\ worth\ \$4500|tango\ credit\ benefit\ up\ to\ \$4500|tango\ credit\ benefits\ up\ to\ \$4500|tango\ credit\ benefit\ \$825|tango\ credit\ benefits\ \$825|tango\ credit\ benefit\ \$875|tango\ credit\ benefits\ \$875|tango\ credit\ benefit\ each\ quarter|tango\ credit\ benefits\ each\ quarter|tango\ credit\ benefit\ per\ quarter|tango\ credit\ benefits\ per\ quarter|tango\ credit\ benefit\ every\ semester|tango\ credit\ benefits\ every\ semester|tango\ credit\ benefit\ each\ semester|tango\ credit\ benefits\ each\ semester|tango\ credit\ benefit\ per\ semester|tango\ credit\ benefits\ per\ semester|tango\ credit\ benefit\ every\ trimester|tango\ credit\ benefits\ every\ trimester|tango\ credit\ benefit\^|tango\ credit\ benefits\^|tango\ credit\ benefit\#|tango\ credit\ benefits\#|tango\ credit\ benefit@|tango\ credit\ benefits@|•tango\ credit\ benefit|•tango\ credit\ benefits|\*\ tango\ credit\ benefit|\*\ tango\ credit\ benefits|>\ tango\ credit\ benefit|>\ tango\ credit\ benefits|—\ tango\ credit\ benefit|—\ tango\ credit\ benefits|–\ tango\ credit\ benefit|–\ tango\ credit\ benefits|enjoy\ tango\ credit\ benefit|enjoy\ tango\ credit\ benefits|enjoy\ tango\ credit\ benefit\ program|enjoy\ tango\ credit\ benefits\ program|get\ tango\ credit\ benefit|get\ tango\ credit\ benefits|get\ tango\ credit\ benefit\ program|get\ tango\ credit\ benefits\ program|receive\ tango\ credit\ benefit|receive\ tango\ credit\ benefits|receive\ tango\ credit\ benefit\ program|receive\ tango\ credit\ benefits\ program|offering\ tango\ credit\ benefit|offering\ tango\ credit\ benefits|offering\ tango\ credit\ benefit\ program|offering\ tango\ credit\ benefits\ program|providing\ tango\ credit\ benefit|providing\ tango\ credit\ benefits|providing\ tango\ credit\ benefit\ program|providing\ tango\ credit\ benefits\ program|featuring\ tango\ credit\ benefit|featuring\ tango\ credit\ benefits|featuring\ tango\ credit\ benefit\ program|featuring\ tango\ credit\ benefits\ program|tango\ credit\ benefit\ \&\ rewards|tango\ credit\ benefits\ \&\ rewards|tango\ credit\ benefit\ \+\ rewards|tango\ credit\ benefits\ \+\ rewards|tango\ credit\ benefit\ \&\ savings|tango\ credit\ benefits\ \&\ savings|tango\ credit\ benefit\ \+\ savings|tango\ credit\ benefits\ \+\ savings|tango\ credit\ benefit\ \&\ discounts|tango\ credit\ benefits\ \&\ discounts|tango\ credit\ benefit\ \+\ discounts|tango\ credit\ benefits\ \+\ discounts|‹tango\ credit\ benefit›|‹tango\ credit\ benefits›|„tango\ credit\ benefit“|„tango\ credit\ benefits“|〈tango\ credit\ benefit〉|〈tango\ credit\ benefits〉|​tango\ credit\ benefit|​tango\ credit\ benefits|tango\ credit\ benefit​|tango\ credit\ benefits​|⁠tango\ credit\ benefit|⁠tango\ credit\ benefits|tango\ credit\ benefit⁠|tango\ credit\ benefits⁠|﻿tango\ credit\ benefit|﻿tango\ credit\ benefits|tango\ credit\ benefit﻿|tango\ credit\ benefits﻿|great\ tango\ credit\ benefit|great\ tango\ credit\ benefits|great\ tango\ credit\ benefit\ program|discounted\ tango\ credit\ benefit|discounted\ tango\ credit\ benefits|discounted\ tango\ credit\ benefit\ program|employer\-paid\ tango\ credit\ benefit|employer\-paid\ tango\ credit\ benefits|employer\-paid\ tango\ credit\ benefit\ program|company\-paid\ tango\ credit\ benefit|company\-paid\ tango\ credit\ benefits|company\-paid\ tango\ credit\ benefit\ program|exclusive\ tango\ credit\ benefit|exclusive\ tango\ credit\ benefits|exclusive\ tango\ credit\ benefit\ program|premium\ tango\ credit\ benefit|premium\ tango\ credit\ benefits|premium\ tango\ credit\ benefit\ program|tango\ credit\ benefit\ after\ probation|tango\ credit\ benefits\ after\ probation|tango\ credit\ benefit\ for\ part\-time\ employees|tango\ credit\ benefits\ for\ part\-time\ employees|tango\ credit\ benefit\ for\ full\-time\ employees|tango\ credit\ benefits\ for\ full\-time\ employees|tango\ credit\ benefit\?\?|tango\ credit\ benefits\?\?|tango\ credit\ benefits!\?|tango\ credit\ benefit\ for\ customers|tango\ credit\ benefits\ for\ customers|tango\ credit\ benefit\ for\ clients|tango\ credit\ benefits\ for\ clients|tango\ credit\ benefits\ for\ members|tango\ credit\ benefit\ for\ subscribers|tango\ credit\ benefits\ for\ subscribers|tango\ credit\ benefit\ for\ patrons|tango\ credit\ benefits\ for\ patrons|tango\ credit\ benefit\ for\ shoppers|tango\ credit\ benefits\ for\ shoppers|tango\ credit\ benefit\ for\ buyers|tango\ credit\ benefits\ for\ buyers|tango\ credit\ benefit\ for\ users|tango\ credit\ benefits\ for\ users|tango\ credit\ benefit\ studio|tango\ credit\ benefits\ studio|tango\ credit\ benefit\ gymnasium|tango\ credit\ benefits\ gymnasium|tango\ credit\ benefit\ courtyard|tango\ credit\ benefits\ courtyard|tango\ credit\ benefit\ garden|tango\ credit\ benefits\ garden|tango\ credit\ benefit\ rooftop|tango\ credit\ benefits\ rooftop|tango\ credit\ benefit\ clubhouse|tango\ credit\ benefits\ clubhouse|tango\ credit\ benefit\ lodge|tango\ credit\ benefits\ lodge|tango\ credit\ benefit\ resort|tango\ credit\ benefits\ resort|tango\ credit\ benefit\ \$5000|tango\ credit\ benefits\ \$5000|tango\ credit\ benefit\ worth\ \$5000|tango\ credit\ benefits\ worth\ \$5000|tango\ credit\ benefit\ up\ to\ \$5000|tango\ credit\ benefits\ up\ to\ \$5000|tango\ credit\ benefit\ \$925|tango\ credit\ benefits\ \$925|tango\ credit\ benefit\ \$975|tango\ credit\ benefits\ \$975|tango\ credit\ benefit\ per\ annum|tango\ credit\ benefits\ per\ annum|tango\ credit\ benefit\ each\ trimester|tango\ credit\ benefits\ each\ trimester|tango\ credit\ benefit\ per\ trimester|tango\ credit\ benefits\ per\ trimester|tango\ credit\ benefit\ every\ academic\ year|tango\ credit\ benefits\ every\ academic\ year|tango\ credit\ benefit\ each\ academic\ year|tango\ credit\ benefits\ each\ academic\ year|claim\ tango\ credit\ benefit|claim\ tango\ credit\ benefits|redeem\ tango\ credit\ benefit|redeem\ tango\ credit\ benefits|unlock\ tango\ credit\ benefit|unlock\ tango\ credit\ benefits|access\ tango\ credit\ benefit|access\ tango\ credit\ benefits|explore\ tango\ credit\ benefit|explore\ tango\ credit\ benefits|discover\ tango\ credit\ benefit|discover\ tango\ credit\ benefits|tango\ credit\ benefit\ \&\ bonuses|tango\ credit\ benefits\ \&\ bonuses|tango\ credit\ benefit\ \+\ bonuses|tango\ credit\ benefits\ \+\ bonuses|tango\ credit\ benefit\ \&\ offers|tango\ credit\ benefits\ \&\ offers|tango\ credit\ benefit\ \+\ offers|tango\ credit\ benefits\ \+\ offers|tango\ credit\ benefit\ \&\ deals|tango\ credit\ benefits\ \&\ deals|tango\ credit\ benefit\ \+\ deals|tango\ credit\ benefits\ \+\ deals|《tango\ credit\ benefit》|《tango\ credit\ benefits》|「tango\ credit\ benefit」|「tango\ credit\ benefits」|【tango\ credit\ benefit】|【tango\ credit\ benefits】|tango\ credit\ benefit%|tango\ credit\ benefits%|amazing\ tango\ credit\ benefit|amazing\ tango\ credit\ benefits|amazing\ tango\ credit\ benefit\ program|wonderful\ tango\ credit\ benefit|wonderful\ tango\ credit\ benefits|wonderful\ tango\ credit\ benefit\ program|outstanding\ tango\ credit\ benefit|outstanding\ tango\ credit\ benefits|outstanding\ tango\ credit\ benefit\ program|exceptional\ tango\ credit\ benefit|exceptional\ tango\ credit\ benefits|exceptional\ tango\ credit\ benefit\ program|special\ tango\ credit\ benefit|special\ tango\ credit\ benefits|special\ tango\ credit\ benefit\ program|unique\ tango\ credit\ benefit|unique\ tango\ credit\ benefits|unique\ tango\ credit\ benefit\ program|\$200\ tango\ credit\ benefit|\$200\ tango\ credit\ benefits|\$500\ tango\ credit\ benefit|\$500\ tango\ credit\ benefits|tango\ credit\ benefit\ up\ to\ \$500|tango\ credit\ benefits\ up\ to\ \$500|tango\ credit\ benefit\ on\ fridays|tango\ credit\ benefits\ on\ fridays|tango\ credit\ benefit\ on\ weekends|tango\ credit\ benefits\ on\ weekends|tango\ credit\ benefit\ every\ friday|tango\ credit\ benefit\ each\ friday|tango\ credit\ benefit\ for\ athletes|tango\ credit\ benefits\ for\ athletes|tango\ credit\ benefit\ for\ players|tango\ credit\ benefits\ for\ players|tango\ credit\ benefit\ for\ coaches|tango\ credit\ benefits\ for\ coaches|tango\ credit\ benefit\ for\ referees|tango\ credit\ benefits\ for\ referees|tango\ credit\ benefit\ for\ spectators|tango\ credit\ benefits\ for\ spectators|tango\ credit\ benefit\ for\ fans|tango\ credit\ benefits\ for\ fans|tango\ credit\ benefit\ for\ supporters|tango\ credit\ benefits\ for\ supporters|tango\ credit\ benefit\ field|tango\ credit\ benefits\ field|tango\ credit\ benefit\ court|tango\ credit\ benefits\ court|tango\ credit\ benefit\ pitch|tango\ credit\ benefits\ pitch|tango\ credit\ benefit\ rink|tango\ credit\ benefits\ rink|tango\ credit\ benefit\ pool|tango\ credit\ benefits\ pool|tango\ credit\ benefit\ track|tango\ credit\ benefits\ track|tango\ credit\ benefit\ trail|tango\ credit\ benefits\ trail|tango\ credit\ benefit\ beach|tango\ credit\ benefits\ beach|tango\ credit\ benefit\ \$5500|tango\ credit\ benefits\ \$5500|tango\ credit\ benefit\ worth\ \$5500|tango\ credit\ benefits\ worth\ \$5500|tango\ credit\ benefit\ up\ to\ \$5500|tango\ credit\ benefits\ up\ to\ \$5500|tango\ credit\ benefit\ \$1025|tango\ credit\ benefits\ \$1025|tango\ credit\ benefit\ \$1075|tango\ credit\ benefits\ \$1075|tango\ credit\ benefit\ each\ season|tango\ credit\ benefits\ each\ season|tango\ credit\ benefit\ per\ season|tango\ credit\ benefits\ per\ season|tango\ credit\ benefit\ every\ term|tango\ credit\ benefits\ every\ term|tango\ credit\ benefit\ each\ term|tango\ credit\ benefits\ each\ term|tango\ credit\ benefit\ per\ term|tango\ credit\ benefits\ per\ term|join\ tango\ credit\ benefit|join\ tango\ credit\ benefits|try\ tango\ credit\ benefit|try\ tango\ credit\ benefits|book\ tango\ credit\ benefit|book\ tango\ credit\ benefits|reserve\ tango\ credit\ benefit|reserve\ tango\ credit\ benefits|schedule\ tango\ credit\ benefit|schedule\ tango\ credit\ benefits|attend\ tango\ credit\ benefit|attend\ tango\ credit\ benefits|tango\ credit\ benefit\ \&\ prizes|tango\ credit\ benefits\ \&\ prizes|tango\ credit\ benefit\ \+\ prizes|tango\ credit\ benefits\ \+\ prizes|tango\ credit\ benefit\ \&\ gifts|tango\ credit\ benefits\ \&\ gifts|tango\ credit\ benefit\ \+\ gifts|tango\ credit\ benefits\ \+\ gifts|tango\ credit\ benefit\ \&\ treats|tango\ credit\ benefits\ \&\ treats|tango\ credit\ benefit\ \+\ treats|tango\ credit\ benefits\ \+\ treats|〔tango\ credit\ benefit〕|〔tango\ credit\ benefits〕|『tango\ credit\ benefit』|『tango\ credit\ benefits』|tango\ credit\ benefit_|tango\ credit\ benefits_|tango\ credit\ benefit>|tango\ credit\ benefits>|our\ weekly\ tango\ credit\ benefit|our\ weekly\ tango\ credit\ benefits|our\ monthly\ tango\ credit\ benefit|our\ monthly\ tango\ credit\ benefits|tango\ credit\ benefits\ of\ \$75|weekly\ tango\ credit\ benefits\ package|tango\ credit\ benefit\ for\ casual\ staff|tango\ credit\ benefits\ for\ casual\ staff|tango\ credit\ benefit\ for\ agency\ staff|tango\ credit\ benefits\ for\ agency\ staff|tango\ credit\ benefit\ for\ associates|tango\ credit\ benefits\ for\ associates|tango\ credit\ benefit\ for\ consultants|tango\ credit\ benefits\ for\ consultants|tango\ credit\ benefit\ for\ bar\ staff|tango\ credit\ benefits\ for\ bar\ staff|tango\ credit\ benefit\ for\ leadership|tango\ credit\ benefits\ for\ leadership|tango\ credit\ benefit\ for\ supervisors|tango\ credit\ benefits\ for\ supervisors|tango\ credit\ benefit\ of\ 200\ dollars|tango\ credit\ benefits\ of\ 200\ dollars|tango\ credit\ benefit\ for\ employees\ only|tango\ credit\ benefits\ for\ employees\ only|tango\ credit\ benefit\ up\ to\ \$50|tango\ credit\ benefits\ up\ to\ \$50|tango\ credit\ benefit\ \$50|tango\ credit\ benefits\ \$50|tango\ credit\ benefit\ \-\ free|tango\ credit\ benefits\ \-\ free|tango\ credit\ benefit\ starting\ now|tango\ credit\ benefits\ starting\ now|unlimited\ tango\ credit\ benefit|unlimited\ tango\ credit\ benefits|unlimited\ tango\ credit\ benefit\ program|full\ tango\ credit\ benefit|full\ tango\ credit\ benefits|full\ tango\ credit\ benefit\ program|comprehensive\ tango\ credit\ benefit|comprehensive\ tango\ credit\ benefits|comprehensive\ tango\ credit\ benefit\ program|onsite\ tango\ credit\ benefit|onsite\ tango\ credit\ benefits|onsite\ tango\ credit\ benefit\ program|on\-site\ tango\ credit\ benefit|on\-site\ tango\ credit\ benefits|on\-site\ tango\ credit\ benefit\ program|tango\ credit\ benefit\ programme|tango\ credit\ benefits\ programme|tango\ credit\ benefit\ programmes|tango\ credit\ benefit\ \(annual\)|tango\ credit\ benefits\ \(annual\)|tango\ credit\ benefit\ covered|tango\ credit\ benefits\ covered|tango\ credit\ benefit\ upon\ joining|tango\ credit\ benefits\ upon\ joining|tango\ credit\ benefit\ on\ joining|tango\ credit\ benefit\ when\ you\ join|tango\ credit\ benefit\ program:|tango\ credit\ benefit\ program\?|tango\ credit\ benefits\ program:|\*\*tango\ credit\ benefit\ program\*\*|\*tango\ credit\ benefit\ program\*|tango\ credit\ benefit\ deals|tango\ credit\ benefit\ offers|tango\ credit\ benefits\ deals|tango\ credit\ benefits\ offers|tango\ credit\ benefit\ included\?|tango\ credit\ benefits\ included\?|tango\ credit\ benefit\ guaranteed|tango\ credit\ benefits\ guaranteed|tango\ credit\ benefit\ on\ us|tango\ credit\ benefits\ on\ us|tango\ credit\ benefit\ too|tango\ credit\ benefits\ too|tango\ credit\ benefit\ in\ pay|tango\ credit\ benefits\ in\ pay|tango\ credit\ benefit\ \(level\ 2\)|tango\ credit\ benefits\ \(level\ 2\)|tango\ credit\ benefit\ level\ 2|tango\ credit\ benefits\ level\ 2|tango\ credit\ benefit\ \(level\ 3\)|tango\ credit\ benefit\ level\ 3|tango\ credit\ benefit\ \(optional\)|tango\ credit\ benefits\ \(optional\)|tango\ credit\ benefit\ \(voluntary\)|tango\ credit\ benefits\ \(voluntary\)|tango\ credit\ benefit\ \(elective\)|tango\ credit\ benefits\ \(elective\)|tango\ credit\ benefit\ \(extra\)|tango\ credit\ benefits\ \(extra\)|tango\ credit\ benefit\ \(bonus\)|tango\ credit\ benefits\ \(bonus\)|tango\ credit\ benefit\ \(additional\)|tango\ credit\ benefits\ \(additional\)|tango\ credit\ benefit\ \(available\)|tango\ credit\ benefits\ \(available\)|tango\ credit\ benefit\ \(offered\)|tango\ credit\ benefits\ \(offered\)|tango\ credit\ benefit\ \(provided\)|tango\ credit\ benefits\ \(provided\)|tango\ credit\ benefit\ \(complimentary\)|tango\ credit\ benefits\ \(complimentary\)|tango\ credit\ benefit\ \(free\ of\ charge\)|tango\ credit\ benefits\ \(free\ of\ charge\)|tango\ credit\ benefit\ \(at\ no\ cost\)|tango\ credit\ benefits\ \(at\ no\ cost\)|tango\ credit\ benefit\ \(where\ applicable\)|tango\ credit\ benefits\ \(where\ applicable\)|tango\ credit\ benefit\ \(subject\ to\ availability\)|tango\ credit\ benefits\ \(subject\ to\ availability\)|tango\ credit\ benefit\ \(terms\ apply\)|tango\ credit\ benefits\ \(terms\ apply\)|tango\ credit\ benefit\ optional|tango\ credit\ benefits\ optional|optional\ tango\ credit\ benefit|optional\ tango\ credit\ benefits|tango\ credit\ optional\ benefit|tango\ credit\ optional\ benefits|tango\ credit\ benefit\ as\ an\ extra|tango\ credit\ benefits\ as\ an\ extra|tango\ credit\ benefit\ as\ a\ bonus|tango\ credit\ benefits\ as\ a\ bonus|tango\ credit\ benefit\ where\ applicable|tango\ credit\ benefits\ where\ applicable|tango\ credit\ benefit\ subject\ to\ availability|tango\ credit\ benefits\ subject\ to\ availability|tango\ credit\ benefit\ terms\ apply|tango\ credit\ benefits\ terms\ apply|tango\ credit\ benefit\ at\ no\ extra\ cost|tango\ credit\ benefits\ at\ no\ extra\ cost|tango\ credit\ benefit\ free\ of\ charge|tango\ credit\ benefits\ free\ of\ charge|tango\ credit\ benefit\ at\ no\ charge|tango\ credit\ benefits\ at\ no\ charge|tango\ credit\ benefit\ as\ part\ of\ compensation|tango\ credit\ benefits\ as\ part\ of\ compensation|tango\ credit\ benefit\ available\ now|tango\ credit\ benefits\ available\ now|tango\ credit\ benefit\ to\ employees|tango\ credit\ benefits\ to\ employees|tango\ credit\ benefit\ offering|tango\ credit\ benefits\ offering|tango\ credit\ benefit\ as\ well|tango\ credit\ benefits\ as\ well|tango\ credit\ benefit\ daily|tango\ credit\ benefits\ daily|tango\ credit\ benefit\ at\ work|tango\ credit\ benefits\ at\ work|tango\ credit\ benefit\ on\ site|tango\ credit\ benefits\ on\ site|tango\ credit\ benefit\ program\ at\ work|tango\ credit\ benefit\ program\ on\ site|tango\ credit\ benefit—included|tango\ credit\ benefits—included|tango\ credit\ benefit\ \&\ program|tango\ credit\ benefits\ \&\ program|tango\ credit\ benefit\ \(no\ cost\)|tango\ credit\ benefits\ \(no\ cost\)|tango\ credit\ benefit\ for\ the\ season|tango\ credit\ benefits\ for\ the\ season|tango\ credit\ benefit\ annual|tango\ credit\ benefits\ annual|eligible\ for\ tango\ credit\ benefit|eligible\ for\ tango\ credit\ benefits|tango\ credit\ benefit\ eligible|tango\ credit\ benefits\ eligible|free\ tango\ credit\ benefit\ \(optional\)|free\ tango\ credit\ benefits\ \(optional\)|tango\ credit\ benefit\ \(perk\)|tango\ credit\ benefits\ \(perk\)|tango\ credit\ benefit\ \(yearly\)|tango\ credit\ benefits\ \(yearly\)|tango\ credit\ benefit\ \(seasonal\)|tango\ credit\ benefits\ \(seasonal\)|tango\ credit\ benefit\ \(unlimited\)|tango\ credit\ benefits\ \(unlimited\)|tango\ credit\ benefit\ \(for\ all\)|tango\ credit\ benefits\ \(for\ all\)|tango\ credit\ benefit\ \(season\)|tango\ credit\ benefits\ \(season\)|tango\ credit\ benefit\ for\ cousin|tango\ credit\ benefits\ for\ cousin|tango\ credit\ benefit\ for\ son|tango\ credit\ benefits\ for\ son|tango\ credit\ benefit\ for\ daughter|tango\ credit\ benefits\ for\ daughter|tango\ credit\ benefit\ for\ brother|tango\ credit\ benefits\ for\ brother|tango\ credit\ benefit\ for\ sister|tango\ credit\ benefits\ for\ sister|tango\ credit\ benefit\ for\ husband|tango\ credit\ benefits\ for\ husband|tango\ credit\ benefit\ for\ wife|tango\ credit\ benefits\ for\ wife|tango\ credit\ benefit\ for\ niece|tango\ credit\ benefits\ for\ niece|tango\ credit\ benefit\ for\ nephew|tango\ credit\ benefits\ for\ nephew|tango\ credit\ benefit\ for\ uncle|tango\ credit\ benefits\ for\ uncle|tango\ credit\ benefit\ for\ aunt|tango\ credit\ benefits\ for\ aunt|tango\ credit\ benefit\ for\ grandchild|tango\ credit\ benefits\ for\ grandchild|tango\ credit\ benefit\ for\ sibling|tango\ credit\ benefits\ for\ sibling|tango\ credit\ benefit\ for\ parent|tango\ credit\ benefits\ for\ parent|tango\ credit\ benefit\ for\ mother|tango\ credit\ benefits\ for\ mother|tango\ credit\ benefit\ for\ father|tango\ credit\ benefits\ for\ father|tango\ credit\ benefit\ for\ child|tango\ credit\ benefits\ for\ child|tango\ credit\ benefit\ for\ spouse|tango\ credit\ benefits\ for\ spouse|tango\ credit\ benefit\ for\ partner|tango\ credit\ benefits\ for\ partner|tango\ credit\ benefit\ for\ dependent|tango\ credit\ benefits\ for\ dependent|tango\ credit\ benefit\ for\ retiree|tango\ credit\ benefits\ for\ retiree|tango\ credit\ benefit\ for\ veteran|tango\ credit\ benefits\ for\ veteran|tango\ credit\ benefit\ for\ senior|tango\ credit\ benefits\ for\ senior|tango\ credit\ benefit\ for\ grandparent|tango\ credit\ benefits\ for\ grandparent|tango\ credit\ benefit\ for\ toddler|tango\ credit\ benefits\ for\ toddler|tango\ credit\ benefit\ for\ infant|tango\ credit\ benefits\ for\ infant|tango\ credit\ benefit\ for\ baby|tango\ credit\ benefits\ for\ baby|tango\ credit\ benefit\ for\ teen|tango\ credit\ benefits\ for\ teen|tango\ credit\ benefit\ for\ teenager|tango\ credit\ benefits\ for\ teenager|tango\ credit\ benefit\ for\ adult|tango\ credit\ benefits\ for\ adult|tango\ credit\ benefit\ for\ woman|tango\ credit\ benefits\ for\ woman|tango\ credit\ benefit\ for\ man|tango\ credit\ benefits\ for\ man|tango\ credit\ benefit\ for\ girl|tango\ credit\ benefits\ for\ girl|tango\ credit\ benefit\ for\ boy|tango\ credit\ benefits\ for\ boy|tango\ credit\ benefit\ for\ your\ family|tango\ credit\ benefits\ for\ your\ family|tango\ credit\ benefit\ for\ family|tango\ credit\ benefits\ for\ family|tango\ credit\ benefit\ for\ your\ friends|tango\ credit\ benefits\ for\ your\ friends|tango\ credit\ benefit\ program\ included|tango\ credit\ benefits\ program\ included|tango\ credit\ benefit\ package\ included|tango\ credit\ benefits\ package\ included|tango\ credit\ benefit\ plan\ included|tango\ credit\ benefits\ plan\ included|tango\ credit\ benefit\ for\ coworkers|tango\ credit\ benefits\ for\ coworkers|tango\ credit\ benefit\ for\ co\-workers|tango\ credit\ benefits\ for\ co\-workers|tango\ credit\ benefit\ for\ coworker|tango\ credit\ benefits\ for\ coworker|tango\ credit\ benefit\ tomorrow|tango\ credit\ benefits\ tomorrow|tango\ credit\ benefit\ forever|tango\ credit\ benefits\ forever|tango\ credit\ benefit\ plus|tango\ credit\ benefits\ plus|tango\ credit\ benefit\ tonight|tango\ credit\ benefits\ tonight|tango\ credit\ benefit\ always|tango\ credit\ benefits\ always|tango\ credit\ benefit\ gym|tango\ credit\ benefits\ gym|tango\ credit\ benefit\ \(gym\)|tango\ credit\ benefits\ \(gym\)|tango\ credit\ benefit\ for\ friend|tango\ credit\ benefits\ for\ friend|tango\ credit\ benefit\ for\ friends|tango\ credit\ benefits\ for\ friends|tango\ credit\ benefit\ for\ grandma|tango\ credit\ benefits\ for\ grandma|tango\ credit\ benefit\ for\ grandpa|tango\ credit\ benefits\ for\ grandpa|tango\ credit\ benefit\ for\ roommate|tango\ credit\ benefits\ for\ roommate|tango\ credit\ benefit\ for\ boyfriend|tango\ credit\ benefits\ for\ boyfriend|tango\ credit\ benefit\ for\ girlfriend|tango\ credit\ benefits\ for\ girlfriend|tango\ credit\ benefit\ of\ \$650|tango\ credit\ benefits\ of\ \$650|tango\ credit\ benefit\ worth\ \$650|tango\ credit\ benefits\ worth\ \$650|tango\ credit\ benefit\ up\ to\ \$650|tango\ credit\ benefits\ up\ to\ \$650|tango\ credit\ benefit\ \$650|tango\ credit\ benefits\ \$650|tango\ credit\ benefit\ of\ \$750|tango\ credit\ benefits\ of\ \$750|tango\ credit\ benefit\ worth\ \$750|tango\ credit\ benefits\ worth\ \$750|tango\ credit\ benefit\ up\ to\ \$750|tango\ credit\ benefits\ up\ to\ \$750|tango\ credit\ benefit\ \$750|tango\ credit\ benefits\ \$750|tango\ credit\ benefit\ of\ \$850|tango\ credit\ benefits\ of\ \$850|tango\ credit\ benefit\ worth\ \$850|tango\ credit\ benefits\ worth\ \$850|tango\ credit\ benefit\ up\ to\ \$850|tango\ credit\ benefits\ up\ to\ \$850|tango\ credit\ benefit\ \$850|tango\ credit\ benefits\ \$850|tango\ credit\ benefit\ \(pool\)|tango\ credit\ benefits\ \(pool\)|tango\ credit\ benefit\ \(court\)|tango\ credit\ benefits\ \(court\)|tango\ credit\ benefit\ \(field\)|tango\ credit\ benefits\ \(field\)|tango\ credit\ benefit\ \(track\)|tango\ credit\ benefits\ \(track\)|tango\ credit\ benefit\ \(rink\)|tango\ credit\ benefits\ \(rink\)|tango\ credit\ benefit\ \(studio\)|tango\ credit\ benefits\ \(studio\)|tango\ credit\ benefit"|tango\ credit\ benefits"|tango\ credit\ benefit'|tango\ credit\ benefits'|tango\ credit\ benefit\]|tango\ credit\ benefits\]|tango\ credit\ benefit\}|tango\ credit\ benefits\}|tango\ credit\ benefit”|tango\ credit\ benefits”|tango\ credit\ benefit’|tango\ credit\ benefits’|tango\ credit\ benefit»|tango\ credit\ benefits»|employer\ tango\ credit\ benefit|employer\ tango\ credit\ benefits|tango\ credit\ benefit\ paid|tango\ credit\ benefits\ paid|tango\ credit\ benefit\ quarterly|tango\ credit\ benefits\ quarterly|tango\ credit\ benefit\ 2x\ a\ month|tango\ credit\ benefits\ 2x\ a\ month|tango\ credit\ benefit\ 2x\ per\ month|tango\ credit\ benefits\ 2x\ per\ month|tango\ credit\ benefit\ 2x\ monthly|tango\ credit\ benefits\ 2x\ monthly|\-\ tango\ credit\ benefit|\-\ tango\ credit\ benefits|•\ tango\ credit\ benefit|•\ tango\ credit\ benefits|·\ tango\ credit\ benefit|·\ tango\ credit\ benefits|tango\ credit\ benefit\ —|tango\ credit\ benefits\ —|tango\ credit\ benefit\ •|tango\ credit\ benefits\ •|tango\ credit\ benefit\ \(sauna\)|tango\ credit\ benefits\ \(sauna\)|tango\ credit\ benefit\ \(spa\)|tango\ credit\ benefits\ \(spa\)|tango\ credit\ benefit\ sauna|tango\ credit\ benefits\ sauna|tango\ credit\ benefit\ spa|tango\ credit\ benefits\ spa|tango\ credit\ benefit\ for\ pets|tango\ credit\ benefits\ for\ pets|tango\ credit\ benefit\ for\ pet|tango\ credit\ benefits\ for\ pet|tango\ credit\ benefit\ plus\ perks|tango\ credit\ benefits\ plus\ perks|tango\ credit\ benefit\ plus\ benefits|tango\ credit\ benefits\ plus\ benefits|tango\ credit\ benefit\ plus\ extras|tango\ credit\ benefits\ plus\ extras|tango\ credit\ benefit\ plus\ rewards|tango\ credit\ benefits\ plus\ rewards|tango\ credit\ benefit\ plus\ bonuses|tango\ credit\ benefits\ plus\ bonuses|tango\ credit\ benefit\ of\ \$450|tango\ credit\ benefits\ of\ \$450|tango\ credit\ benefit\ worth\ \$450|tango\ credit\ benefits\ worth\ \$450|tango\ credit\ benefit\ up\ to\ \$450|tango\ credit\ benefits\ up\ to\ \$450|tango\ credit\ benefit\ \$450|tango\ credit\ benefits\ \$450|tango\ credit\ benefit\ of\ \$550|tango\ credit\ benefits\ of\ \$550|tango\ credit\ benefit\ worth\ \$550|tango\ credit\ benefits\ worth\ \$550|tango\ credit\ benefit\ up\ to\ \$550|tango\ credit\ benefits\ up\ to\ \$550|tango\ credit\ benefit\ \$550|tango\ credit\ benefits\ \$550|tango\ credit\ benefit\ of\ \$350|tango\ credit\ benefits\ of\ \$350|tango\ credit\ benefit\ worth\ \$350|tango\ credit\ benefits\ worth\ \$350|tango\ credit\ benefit\ up\ to\ \$350|tango\ credit\ benefits\ up\ to\ \$350|tango\ credit\ benefit\ \$350|tango\ credit\ benefits\ \$350|\$350\ tango\ credit\ benefit|\$350\ tango\ credit\ benefits|up\ to\ \$350\ tango\ credit\ benefit|up\ to\ \$350\ tango\ credit\ benefits|tango\ credit\ benefit\ of\ \$1050|tango\ credit\ benefits\ of\ \$1050|tango\ credit\ benefit\ worth\ \$1050|tango\ credit\ benefits\ worth\ \$1050|tango\ credit\ benefit\ up\ to\ \$1050|tango\ credit\ benefits\ up\ to\ \$1050|tango\ credit\ benefit\ \$1050|tango\ credit\ benefits\ \$1050|\$1050\ tango\ credit\ benefit|\$1050\ tango\ credit\ benefits|up\ to\ \$1050\ tango\ credit\ benefit|up\ to\ \$1050\ tango\ credit\ benefits|tango\ credit\ benefit\ for\ dogs|tango\ credit\ benefits\ for\ dogs|tango\ credit\ benefit\ for\ cats|tango\ credit\ benefits\ for\ cats|tango\ credit\ benefit\ for\ pet\ owners|tango\ credit\ benefits\ for\ pet\ owners|tango\ credit\ benefit\ \(dogs\)|tango\ credit\ benefits\ \(dogs\)|tango\ credit\ benefit\ \(cats\)|tango\ credit\ benefits\ \(cats\)|tango\ credit\ benefit\ 3x\ a\ month|tango\ credit\ benefits\ 3x\ a\ month|tango\ credit\ benefit\ 3x\ per\ month|tango\ credit\ benefits\ 3x\ per\ month|tango\ credit\ benefit\ 3x\ monthly|tango\ credit\ benefits\ 3x\ monthly|tango\ credit\ benefit\ twice\ per\ month|tango\ credit\ benefits\ twice\ per\ month|tango\ credit\ benefit\ once\ per\ month|tango\ credit\ benefits\ once\ per\ month|tango\ credit\ benefit\ for\ teams|tango\ credit\ benefits\ for\ teams|tango\ credit\ benefit\ for\ the\ teams|tango\ credit\ benefits\ for\ the\ teams|tango\ credit\ benefit\ payment|tango\ credit\ benefits\ payment|tango\ credit\ benefit\ payments|tango\ credit\ benefits\ payments|tango\ credit\ benefit\ contribution|tango\ credit\ benefits\ contribution|tango\ credit\ benefit\ contributions|tango\ credit\ benefits\ contributions|tango\ credit\ benefit\ program\ \$400|tango\ credit\ benefits\ program\ \$400|tango\ credit\ benefit\ package\ \$400|tango\ credit\ benefits\ package\ \$400|tango\ credit\ benefit\ plan\ \$400|tango\ credit\ benefits\ plan\ \$400|tango\ credit\ benefit\ program\ worth\ \$400|tango\ credit\ benefits\ program\ worth\ \$400|tango\ credit\ benefit\ package\ worth\ \$400|tango\ credit\ benefits\ package\ worth\ \$400|free\ tango\ credit\ benefit\ \$400|free\ tango\ credit\ benefits\ \$400|tango\ credit\ benefit\ for\ staff\?|tango\ credit\ benefits\ for\ staff\?|tango\ credit\ benefit\ for\ employees\?|tango\ credit\ benefits\ for\ employees\?|tango\ credit\ benefit\ for\ staff:|tango\ credit\ benefits\ for\ staff:|tango\ credit\ benefit\ for\ employees:|tango\ credit\ benefits\ for\ employees:|tango\ credit\ benefit\ for\ team\?|tango\ credit\ benefits\ for\ team\?|tango\ credit\ benefit\ for\ teams\?|tango\ credit\ benefits\ for\ teams\?|tango\ credit\ benefits\ for\ directors|tango\ credit\ benefits\ on\ joining|the\ tango\ credit\ benefits\ for\ employees|tango\ credit\ benefits\ package\ provided|tango\ credit\ benefits\ for\ gig\ workers|tango\ credit\ benefits\ worth\ \$200|tango\ credit\ benefits\ program\ on\ site|tango\ credit\ benefit\ \$250|tango\ credit\ benefit\ for\ ferrets|tango\ credit\ benefits\ for\ ferrets|tango\ credit\ benefit\ administration|tango\ credit\ benefits\ administration|tango\ credit\ benefit\ provided\ monthly|tango\ credit\ benefits\ provided\ monthly|tango\ credit\ benefits\ for\ nurses|tango\ credit\ benefits\ for\ drivers|tango\ credit\ benefit\ for\ all\ nurses|tango\ credit\ benefits\ for\ all\ nurses|tango\ credit\ benefit\ of\ \$12345|tango\ credit\ benefits\ of\ \$12345|tango\ credit\ benefit\ worth\ \$12345|tango\ credit\ benefits\ worth\ \$12345|tango\ credit\ benefit\ up\ to\ \$12345|tango\ credit\ benefits\ up\ to\ \$12345|tango\ credit\ benefit\ \$12345|tango\ credit\ benefits\ \$12345|\$12345\ tango\ credit\ benefit|\$12345\ tango\ credit\ benefits|up\ to\ \$12345\ tango\ credit\ benefit|up\ to\ \$12345\ tango\ credit\ benefits|a\ tango\-credit\-benefits|a\ tango\-credit\-benefit\ program|a\ tango\-credit\-benefits\ program|a\ tango\-credit\-benefit\ plan|a\ tango\-credit\-benefits\ plan|a\ tango\-credit\-benefit\ package|a\ tango\-credit\-benefits\ package|the\ tango\-credit\-benefit\ program|the\ tango\-credit\-benefits\ program|the\ tango\-credit\-benefit\ plan|the\ tango\-credit\-benefits\ plan|the\ tango\-credit\-benefit\ package|the\ tango\-credit\-benefits\ package|complimentary\ tango\ credit\ benefit\ for\ volunteers|complimentary\ tango\ credit\ benefits\ for\ volunteers|complimentary\ tango\ credit\ benefit\ for\ dependents|complimentary\ tango\ credit\ benefits\ for\ dependents|complimentary\ tango\ credit\ benefit\ for\ staff|complimentary\ tango\ credit\ benefits\ for\ staff|complimentary\ tango\ credit\ benefit\ for\ employees|complimentary\ tango\ credit\ benefits\ for\ employees|complimentary\ tango\-credit\-benefit|complimentary\ tango\-credit\-benefits|yearly\ tango\ credit\ benefit\ for\ volunteers|yearly\ tango\ credit\ benefits\ for\ volunteers|yearly\ tango\ credit\ benefit\ for\ dependents|yearly\ tango\ credit\ benefits\ for\ dependents|yearly\ tango\ credit\ benefit\ for\ staff|yearly\ tango\ credit\ benefits\ for\ staff|yearly\ tango\ credit\ benefit\ for\ employees|yearly\ tango\ credit\ benefits\ for\ employees|yearly\ tango\-credit\-benefit|yearly\ tango\-credit\-benefits|tango\ credit\ benefit\ for\ all\ volunteers|tango\ credit\ benefits\ for\ all\ volunteers|tango\ credit\ benefit\ for\ all\ dependents|tango\ credit\ benefits\ for\ all\ dependents|tango\ credit\ benefit\ program\ for\ volunteers|tango\ credit\ benefits\ program\ for\ volunteers|tango\ credit\ benefit\ program\ for\ dependents|tango\ credit\ benefits\ program\ for\ dependents|tango\ credit\ benefit\ plan\ for\ volunteers|tango\ credit\ benefits\ plan\ for\ volunteers|tango\ credit\ benefit\ plan\ for\ dependents|tango\ credit\ benefits\ plan\ for\ dependents|the\ tango\ credit\-benefit|free\ tango\-credit\-benefit|free\ tango\-credit\-benefits|monthly\ tango\-credit\-benefit|monthly\ tango\-credit\-benefits|our\ tango\-credit\-benefit|our\ tango\-credit\-benefits|your\ tango\-credit\-benefit|your\ tango\-credit\-benefits|with\ tango\-credit\-benefit|with\ tango\-credit\-benefits|includes\ tango\-credit\-benefit|includes\ tango\-credit\-benefits|includes\ a\ tango\-credit\-benefit|includes\ a\ tango\-credit\-benefits|includes\ the\ tango\-credit\-benefit|includes\ the\ tango\-credit\-benefits|with\ a\ tango\-credit\-benefit|with\ a\ tango\-credit\-benefits|with\ the\ tango\-credit\-benefit|with\ the\ tango\-credit\-benefits|free\ tango\ credit\-benefit|free\ tango\ credit\-benefits|monthly\ tango\ credit\-benefit|monthly\ tango\ credit\-benefits|our\ tango\ credit\-benefit|our\ tango\ credit\-benefits|tango\-credit\-benefit\ program|tango\-credit\-benefits\ program|free\ tango\-credit\-benefit\ program|monthly\ tango\-credit\-benefit\ program|tango\-credit\-benefit\ plan|tango\-credit\-benefits\ plan|free\ tango\-credit\-benefit\ plan|monthly\ tango\-credit\-benefit\ plan|tango\-credit\-benefit\ package|tango\-credit\-benefits\ package|free\ tango\-credit\-benefit\ package|monthly\ tango\-credit\-benefit\ package|\(tango\-credit\-benefit\)|\(tango\-credit\-benefits\)|\(tango\ credit\ benefits\)|\(tango\-credit\ benefit\)|\(tango\-credit\ benefits\)|tango\-credit\-benefit\.\.\.|tango\-credit\-benefits\.\.\.|excellent\ tango\ credit\ benefit|excellent\ tango\ credit\ benefits|excellent\ tango\-credit\-benefit|excellent\ tango\-credit\-benefits|generous\ tango\-credit\-benefit|generous\ tango\-credit\-benefits|a\ generous\ tango\ credit\ benefit|a\ generous\ tango\ credit\ benefits|a\ generous\ tango\-credit\-benefit|a\ generous\ tango\-credit\-benefits|the\ generous\ tango\ credit\ benefit|the\ generous\ tango\ credit\ benefits|the\ generous\ tango\-credit\-benefit|the\ generous\ tango\-credit\-benefits|great\ tango\-credit\-benefit|great\ tango\-credit\-benefits|fantastic\ tango\ credit\ benefit|fantastic\ tango\ credit\ benefits|fantastic\ tango\-credit\-benefit|fantastic\ tango\-credit\-benefits|amazing\ tango\-credit\-benefit|amazing\ tango\-credit\-benefits|superb\ tango\ credit\ benefit|superb\ tango\ credit\ benefits|superb\ tango\-credit\-benefit|superb\ tango\-credit\-benefits|outstanding\ tango\-credit\-benefit|outstanding\ tango\-credit\-benefits|incredible\ tango\ credit\ benefit|incredible\ tango\ credit\ benefits|incredible\ tango\-credit\-benefit|incredible\ tango\-credit\-benefits|tango\ credit\ benefit\ provided\ to\ staff|tango\ credit\ benefits\ provided\ to\ staff|tango\ credit\ benefit\ provided\ to\ employees|tango\ credit\ benefits\ provided\ to\ employees|tango\ credit\ benefit\ provided\ to\ all\ staff|tango\ credit\ benefits\ provided\ to\ all\ staff|tango\ credit\ benefit\ provided\ to\ all\ employees|tango\ credit\ benefits\ provided\ to\ all\ employees|tango\ credit\ benefit\ on\ offer|tango\ credit\ benefits\ on\ offer|tango\ credit\ benefit\ after\ 30\ days|tango\ credit\ benefits\ after\ 30\ days|tango\ credit\ benefit\ after\ 60\ days|tango\ credit\ benefits\ after\ 60\ days|tango\ credit\ benefit\ after\ 90\ days|tango\ credit\ benefits\ after\ 90\ days|tango\ credit\ benefit\ after\ 3\ months|tango\ credit\ benefits\ after\ 3\ months|tango\ credit\ benefit\ after\ six\ months|tango\ credit\ benefits\ after\ six\ months|tango\ credit\ benefits\ worth\ \$500|tango\ credit\ benefits\ worth\ \$100|tango\ credit\ benefit\ valued\ at\ \$500|tango\ credit\ benefits\ valued\ at\ \$500|tango\ credit\ benefit\ worth\ 500|tango\ credit\ benefits\ worth\ 500|tango\ credit\ benefit\ worth\ 500\ dollars|tango\ credit\ benefits\ worth\ 500\ dollars|a\ tango\ credit\ benefit\ on\ offer|the\ tango\ credit\ benefit\ on\ offer|tango﻿credit﻿benefit|tango﻿credit﻿benefits|tango\ credit﻿benefit|tango\ credit﻿benefits|tango﻿credit\ benefit|plus\ a\ tango\ credit\ benefit|plus\ a\ tango\ credit\ benefits|plus\ a\ tango\-credit\-benefit|plus\ a\ tango\-credit\-benefits|also\ a\ tango\ credit\ benefit|also\ a\ tango\ credit\ benefits|also\ a\ tango\-credit\-benefit|also\ a\ tango\-credit\-benefits|plus\ the\ tango\ credit\ benefit|plus\ the\ tango\ credit\ benefits|plus\ the\ tango\-credit\-benefit|plus\ the\ tango\-credit\-benefits|also\ the\ tango\ credit\ benefit|also\ the\ tango\ credit\ benefits|also\ the\ tango\-credit\-benefit|also\ the\ tango\-credit\-benefits|plus\ tango\-credit\-benefit|plus\ tango\-credit\-benefits|also\ tango\-credit\-benefit|also\ tango\-credit\-benefits|tango\ credit\ benefit\ worth\ up\ to\ \$500|tango\ credit\ benefits\ worth\ up\ to\ \$500|tango\ credit\ benefit\ worth\ up\ to\ \$100|tango\ credit\ benefits\ worth\ up\ to\ \$100|tango\ credit\ benefit\ worth\ up\ to\ \$250|tango\ credit\ benefits\ worth\ up\ to\ \$250|tango\ credit\ benefit\ worth\ up\ to\ \$1000|tango\ credit\ benefits\ worth\ up\ to\ \$1000|tango\ credit\ benefit\ worth\ up\ to\ 500\ dollars|tango\ credit\ benefits\ worth\ up\ to\ 500\ dollars|tango\ credit\ benefit\ on\ offer\ now|tango\ credit\ benefits\ on\ offer\ now|tango\ credit\ benefit\ after\ three\ months|tango\ credit\ benefits\ after\ three\ months|tango\ credit\ benefit\ after\ 6\ months|tango\ credit\ benefits\ after\ 6\ months|tango\ credit\ benefit\ after\ one\ year|tango\ credit\ benefits\ after\ one\ year|tango\ credit\ benefit\ after\ 1\ year|tango\ credit\ benefits\ after\ 1\ year|tango\ credit\ benefit\ after\ 12\ months|tango\ credit\ benefits\ after\ 12\ months|tango\ credit\ benefit\ from\ day\ 1|tango\ credit\ benefits\ from\ day\ 1|tango\ credit\ benefit\ starting\ day\ one|tango\ credit\ benefits\ starting\ day\ one|tango\ credit\ benefit\ after\ 90\ days\ of\ employment|tango\ credit\ benefits\ after\ 90\ days\ of\ employment|tango\ credit\ benefit\ provided\ to\ all\ team\ members|tango\ credit\ benefits\ provided\ to\ all\ team\ members|tango\ credit\ benefits\ for\ all\ team\ members|a\ tango\ credit\ benefit\ worth\ \$500|the\ tango\ credit\ benefit\ worth\ \$500|a\ tango\ credit\ benefits\ on\ offer|the\ tango\ credit\ benefits\ on\ offer|a\ tango\ credit\ benefit\ on\ offer\ now|the\ tango\ credit\ benefit\ on\ offer\ now|plus\ a\ tango\ credit\ benefit\ program|also\ a\ tango\ credit\ benefit\ program|tango\ credit\ benefit\ program\ on\ offer|tango\ credit\ benefits\ program\ on\ offer|tango\ credit\ benefit\ perk\ on\ offer|tango\ credit\ benefits\ perk\ on\ offer|tango\ credit\ benefit\ etc|tango\ credit\ benefits\ etc|tango\ credit\ benefit\ etc\.|tango\ credit\ benefits\ etc\.|tango\ credit\ benefit\ provided!|tango\ credit\ benefits\ provided!|tango\ credit\ benefit\ as\ standard|tango\ credit\ benefits\ as\ standard|tango\ credit\ benefit\ included\ now|tango\ credit\ benefits\ included\ now|tango\ credit\ benefit\ included\ daily|tango\ credit\ benefits\ included\ daily|tango\ credit\ benefit\ included\ weekly|tango\ credit\ benefits\ included\ weekly|tango\ credit\ benefit\ included\ monthly|tango\ credit\ benefits\ included\ monthly|tango\ credit\ benefit\ included\ today|tango\ credit\ benefits\ included\ today|tango\ credit\ benefit\ provided\ now|tango\ credit\ benefits\ provided\ now|tango\ credit\ benefit\ provided\ daily|tango\ credit\ benefits\ provided\ daily|tango\ credit\ benefit\ provided\ today|tango\ credit\ benefits\ provided\ today|a\ tango\ credit\ benefit!|a\ tango\ credit\ benefits!|the\ tango\ credit\ benefit!|a\ tango\ credit\ benefit\ included\ now|the\ tango\ credit\ benefit\ included\ now|a\ tango\ credit\ benefit\ etc|the\ tango\ credit\ benefit\ etc|tango\-credit\-benefit\ etc|tango\-credit\-benefits\ etc|tango\-credit\-benefit\ included\ now|tango\-credit\-benefits\ included\ now|tango\ credit\ benefit\ upon\ hire|tango\ credit\ benefits\ upon\ hire|tango\ credit\ benefit\ on\ hire|tango\ credit\ benefits\ on\ hire|tango\ credit\ benefit\ at\ hire|tango\ credit\ benefits\ at\ hire|tango\ credit\ benefit\ upon\ hiring|tango\ credit\ benefits\ upon\ hiring|tango\ credit\ benefit\ when\ hired|tango\ credit\ benefits\ when\ hired|tango\ credit\ benefit\ after\ hiring|tango\ credit\ benefits\ after\ hiring|tango\ credit\ benefit\ upon\ starting|tango\ credit\ benefits\ upon\ starting|tango\ credit\ benefit\ on\ starting|tango\ credit\ benefits\ on\ starting|tango\ credit\ benefit\ upon\ joining\ us|tango\ credit\ benefits\ upon\ joining\ us|tango\ credit\ benefit\ upon\ employment|tango\ credit\ benefits\ upon\ employment|tango\ credit\ benefit\ on\ employment|tango\ credit\ benefits\ on\ employment|tango\ credit\ benefit\ from\ hire|tango\ credit\ benefits\ from\ hire|tango\ credit\ benefit\ upon\ onboarding|tango\ credit\ benefits\ upon\ onboarding|tango\ credit\ benefit\ after\ onboarding|tango\ credit\ benefits\ after\ onboarding|tango\ credit\ benefit\ upon\ acceptance|tango\ credit\ benefits\ upon\ acceptance|tango\ credit\ benefit\ on\ acceptance|tango\ credit\ benefits\ on\ acceptance|a\ tango\ credit\ benefit\ upon\ hire|the\ tango\ credit\ benefit\ upon\ hire|tango\-credit\-benefit\ upon\ hire|tango\-credit\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
