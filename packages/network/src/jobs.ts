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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:sokkie\ pass\ benefit|sokkie\ pass\ benefit\ program|sokkie\ pass\ provided\ benefit|sokkie\ pass\ allowance\ benefit|sokkie\ pass\ stipend\ benefit|sokkie\ pass\ coverage\ benefit|sokkie\ pass\ perk\ benefit\ program|sokkie\ pass\ access\ benefit\ program|sokkie\ pass\ benefit\ provided|employee\ sokkie\ pass\ benefit|sokkie\ pass\ benefit\ program\ provided|sokkie\ pass\ benefits|sokkie\ pass\ benefit\ included|sokkie\ pass\ benefit\ package|includes\ sokkie\ pass\ benefit|free\ sokkie\ pass\ benefit|sokkie\ pass\ benefit\-program|sokkie\-pass\ benefit\-program|sokkie\ pass\ benefit\ plan|sokkie\ pass\ benefit\ offered|sokkie\ pass\ benefits\ program|sokkie\ pass\-benefit|sokkie\-pass\ benefit|sokkie\-pass\-benefit|sokkie\ pass\-benefit\ program|sokkie\ pass\ benefits\ package|employee\ sokkie\ pass\ benefits|sokkie\ pass\ benefits\ included|sokkie\-pass\ benefits|sokkie\ pass\ benefits\ plan|sokkie\ pass\ benefits\ offered|includes\ sokkie\ pass\ benefits|free\ sokkie\ pass\ benefits|a\ sokkie\ pass\ benefit|the\ sokkie\ pass\ benefit|\(sokkie\ pass\ benefit\)|sokkie\ pass\ benefit\?|sokkie\ pass\ benefit:|sokkie\ pass\ benefits\ program\ provided|sokkie–pass\ benefit|a\ sokkie\ pass\ benefits|the\ sokkie\ pass\ benefits|free\ sokkie\ pass\ benefits\ program|includes\ sokkie\ pass\ benefit\ program|free\ sokkie\ pass\ benefit\ program|sokkie\ pass\ benefit\ available|sokkie\ pass\ benefits\ available|employee\ sokkie\ pass\ benefits\ program|our\ sokkie\ pass\ benefit|with\ sokkie\ pass\ benefit|sokkie\ pass–benefit|sokkie\ pass\ benefit\ for\ employees|sokkie\ pass\ benefits\ for\ employees|sokkie\ pass\ benefit\ for\ all\ employees|sokkie\ pass\ benefits\ for\ all\ employees|sokkie\ pass\ benefit\ for\ staff|sokkie\ pass\ benefits\ for\ staff|sokkie\ pass\ benefit\ for\ all\ staff|sokkie\ pass\ benefits\ for\ all\ staff|sokkie—pass\ benefit|sokkie\ pass—benefit|sokkie—pass\ benefits|sokkie\ pass—benefits|sokkie–pass\ benefits|sokkie\ pass–benefits|sokkie\ pass\-benefits|sokkie\-pass\-benefits|sokkie\ pass\-benefits\ program|sokkie\-pass\ benefits\ program|sokkie\-pass\ benefit\ program|sokkie\-pass\ benefit\ plan|sokkie\-pass\ benefits\ plan|sokkie\ pass\ benefit\ programs|sokkie\ pass\ benefits\ programs|sokkie\ pass\ benefits\-program|sokkie–pass\ benefit\ program|sokkie—pass\ benefit\ program|a\ sokkie\ pass\ benefit\ program|the\ sokkie\ pass\ benefit\ program|a\ sokkie\ pass\ benefits\ program|sokkie–pass–benefit|sokkie–pass–benefits|sokkie—pass—benefit|sokkie\ pass\ benefit\ for\ team|sokkie\ pass\ benefits\ for\ team|sokkie\ pass\ benefit\ for\ the\ team|sokkie\ pass\ benefits\ for\ the\ team|including\ sokkie\ pass\ benefit|including\ sokkie\ pass\ benefits|includes\ a\ sokkie\ pass\ benefit|includes\ the\ sokkie\ pass\ benefit|including\ a\ sokkie\ pass\ benefit|including\ the\ sokkie\ pass\ benefit|your\ sokkie\ pass\ benefit|sokkie\ pass\ benefit\ packages|sokkie\ pass\ benefit\ plans|sokkie\ pass\ benefits\ packages|sokkie\ pass\ benefits\ plans|sokkie\ pass\ benefit\ for\ everyone|sokkie\ pass\ benefits\ for\ everyone|sokkie\ pass\ benefit\ for\ members|sokkie\ pass\ benefit\ for\ workers|sokkie—pass—benefits|sokkie\ pass\ benefit\ for\ team\ members|sokkie\ pass\ benefits\ for\ team\ members|sokkie\ pass\ benefit\ for\ the\ team\ members|sokkie\ pass\ benefit\ for\ all\ team\ members|sokkie\ pass\ benefit\ for\ colleagues|sokkie\ pass\ benefits\ for\ colleagues|sokkie\ pass\ benefit\ for\ teammates|sokkie\ pass\ benefits\ for\ teammates|sokkie\ pass\ benefits\ for\ workers|sokkie\ pass\ benefit\ for\ all\ workers|sokkie\ pass\ benefit\ for\ personnel|sokkie\ pass\ benefits\ for\ personnel|sokkie\ pass\ benefits\ for\ all\ workers|sokkie\ pass\ benefit\ for\ all\ colleagues|sokkie\ pass\ benefits\ for\ all\ colleagues|sokkie\ pass\ benefit\ for\ all\ teammates|sokkie\ pass\ benefits\ for\ all\ teammates|sokkie\ pass\ benefit\ for\ all\ personnel|sokkie\ pass\ benefits\ for\ all\ personnel|sokkie\ pass\ benefits\ for\ all\ members|sokkie\ pass\ benefit\ for\ all\ members|sokkie\ pass\ benefit\ program\ for\ employees|sokkie\ pass\ benefits\ program\ for\ employees|sokkie\ pass\ benefit\ plan\ for\ staff|sokkie\ pass\ benefits\ plan\ for\ staff|sokkie\ pass\ benefit\ program\ for\ staff|sokkie\ pass\ benefit\ plan\ for\ employees|sokkie\ pass\ benefits\ program\ for\ staff|sokkie\ pass\ benefits\ plan\ for\ employees|sokkie\ pass\ benefit\ for\ our\ staff|sokkie\ pass\ benefits\ for\ our\ staff|sokkie\ pass\ benefit\ for\ our\ team|sokkie\ pass\ benefits\ for\ our\ team|sokkie\ pass\ benefit\ for\ our\ employees|employee\ sokkie\ pass\ benefit\ program|employee\ sokkie\ pass\ benefit\ plan|employees\ sokkie\ pass\ benefit\ program|staff\ sokkie\ pass\ benefit\ program|monthly\ sokkie\ pass\ benefit|monthly\ sokkie\ pass\ benefits|monthly\ sokkie\ pass\ benefit\ program|monthly\ sokkie\ pass\ benefits\ program|monthly\ sokkie\ pass\ benefit\ plan|monthly\ sokkie\ pass\ benefits\ plan|free\ sokkie\ pass\ benefit\ plan|free\ sokkie\ pass\ benefits\ plan|sokkie\ pass\ benefit\ plan\ provided|sokkie\ pass\ benefits\ plan\ provided|sokkie\ pass\ benefit\ package\ provided|our\ sokkie\ pass\ benefits|sokkie\-pass\ benefit\ for\ staff|sokkie\-pass\ benefits\ for\ staff|sokkie\-pass\ benefit\ for\ employees|sokkie\-pass\ benefit\ for\ team|sokkie\-pass\ benefit\ for\ all\ employees|sokkie\-pass\ benefit\ for\ all\ staff|sokkie\ pass\ benefit\ for\ contractors|sokkie\ pass\ benefits\ for\ contractors|sokkie\ pass\ benefit\ scheme|sokkie\ pass\ benefits\ scheme|a\ sokkie\-pass\-benefit|a\ sokkie\-pass\ benefit|a\ sokkie\ pass\-benefit|the\ sokkie\-pass\-benefit|the\ sokkie\-pass\ benefits|the\ sokkie\ pass\-benefits|the\ sokkie\-pass\-benefits|sokkie\-pass\ benefits\ programs|sokkie\-pass\-benefits\ programs|sokkie\ pass\-benefits\ programs|annual\ sokkie\ pass\ benefit|annual\ sokkie\ pass\ benefits|annual\ sokkie\ pass\ benefit\ program|annual\ sokkie\ pass\ benefit\ plan|sokkie\ pass\ benefit\ for\ interns|sokkie\ pass\ benefits\ for\ interns|sokkie\ pass\ benefit\ program\ for\ interns|generous\ sokkie\ pass\ benefit|generous\ sokkie\ pass\ benefits|sokkie\ pass\ benefit\ for\ you|sokkie\ pass\ benefits\ for\ you|with\ a\ sokkie\ pass\ benefit|with\ a\ sokkie\ pass\ benefits|sokkie\ pass\ benefit\ program\ for\ team|sokkie\ pass\ benefits\ program\ for\ team|sokkie\ pass\ benefit\ plan\ for\ team|sokkie\ pass\ benefits\ plan\ for\ team|sokkie\ pass\ benefit\ program\ for\ the\ team|sokkie\ pass\ benefit\ plan\ for\ the\ team|sokkie\ pass\ benefit\ program\ for\ our\ team|sokkie\ pass\ benefit\ plan\ for\ our\ team|sokkie\ pass\ benefit\ package\ for\ team|sokkie\ pass\ benefits\ package\ for\ team|sokkie\ pass\ benefit\ programs\ for\ team|sokkie\ pass\ benefit\ plans\ for\ team|sokkie\ pass\ benefit\ for\ new\ hires|sokkie\ pass\ benefits\ for\ new\ hires|sokkie\ pass\ benefit\ program\ for\ new\ hires|quarterly\ sokkie\ pass\ benefit|quarterly\ sokkie\ pass\ benefits|quarterly\ sokkie\ pass\ benefit\ program|quarterly\ sokkie\ pass\ benefit\ plan|sokkie\ passs\ benefit|sokkie\ passs\ benefits|sokkie\ pass\ benefit\ monthly|sokkie\ pass\ benefits\ monthly|wellness\ sokkie\ pass\ benefit|sokkie\ pass\ benefit\.\.\.|sokkie\ pass\ benefit\ program\ for\ all\ employees|sokkie\ pass\ benefit\ plan\ for\ all\ staff|sokkie\ pass\ benefit\ package\ for\ employees|sokkie\ pass\ benefit\ program\ for\ contractors|sokkie\ pass\ benefit\ scheme\ for\ employees|sokkie\ pass\ benefit\ available\ for\ employees|sokkie\ pass\ benefit\ included\ for\ staff|sokkie\ pass\ benefit\ stipend|sokkie\ pass\ benefit\ of\ \$100|sokkie\ pass\ benefits\ program\ for\ all\ employees|sokkie\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ sokkie\ pass\ benefit|free\ monthly\ sokkie\ pass\ benefits|monthly\ free\ sokkie\ pass\ benefit|free\ weekly\ sokkie\ pass\ benefit|free\ annual\ sokkie\ pass\ benefit|free\ quarterly\ sokkie\ pass\ benefit|weekly\ sokkie\ pass\ benefit|weekly\ sokkie\ pass\ benefits|daily\ sokkie\ pass\ benefit|daily\ sokkie\ pass\ benefits|generous\ sokkie\ pass\ benefit\ program|generous\ sokkie\ pass\ benefits\ program|generous\ sokkie\ pass\ benefit\ plan|generous\ sokkie\ pass\ benefit\ package|monthly\ sokkie\ pass\ benefit\ package|monthly\ sokkie\ pass\ benefits\ package|annual\ sokkie\ pass\ benefit\ package|quarterly\ sokkie\ pass\ benefit\ package|weekly\ sokkie\ pass\ benefit\ package|monthly\ sokkie\ pass\ stipend\ benefit|sokkie\ pass\ benefit\ entitlement|sokkie\ pass\ benefits\ entitlement|sokkie\ pass\ benefit\ offer|sokkie\ pass\ benefits\ offer|sokkie\ pass\ benefit\ perk|sokkie\ pass\ benefits\ perk|sokkie\ pass\ benefit\ available\ for\ staff|sokkie\ pass\ benefit\ \(included\)|sokkie\ pass\ benefits\ \(included\)|free\ sokkie\ pass\ benefit\ for\ staff|free\ sokkie\ pass\ benefits\ for\ staff|free\ sokkie\ pass\ benefit\ for\ employees|free\ sokkie\ pass\ benefits\ for\ employees|free\ sokkie\ pass\ benefit\ for\ team|free\ sokkie\ pass\ benefit\ for\ all\ staff|free\ sokkie\ pass\ benefit\ for\ our\ staff|free\ sokkie\ pass\ benefit\ for\ our\ team|our\ sokkie\ pass\ benefit\ program|our\ sokkie\ pass\ benefits\ program|our\ sokkie\ pass\ benefit\ plan|our\ sokkie\ pass\ benefits\ plan|our\ sokkie\ pass\ benefit\ package|our\ sokkie\ pass\ benefits\ package|your\ sokkie\ pass\ benefit\ program|your\ sokkie\ pass\ benefit\ plan|sokkie\ pass\ benefit\ for\ remote\ staff|sokkie\ pass\ benefits\ for\ remote\ staff|sokkie\ pass\ benefit\ for\ remote\ employees|sokkie\ pass\ benefits\ for\ remote\ employees|sokkie\ pass\ benefit\ for\ remote\ team|sokkie\ pass\ benefit\ for\ remote\ workers|sokkie\ pass\ benefit\ for\ remote\ team\ members|remote\ sokkie\ pass\ benefit|remote\ sokkie\ pass\ benefits|remote\ sokkie\ pass\ benefit\ program|sokkie\ pass\ benefit\ for\ hybrid\ staff|sokkie\ pass\ benefit\ for\ hybrid\ employees|hybrid\ sokkie\ pass\ benefit|sokkie\ pass\ benefit\ for\ on\-site\ staff|staff\ sokkie\ pass\ benefit|staff\ sokkie\ pass\ benefits|sokkie\ pass\ benefit\ schemes|sokkie\ pass\ benefits\ schemes|sokkie\ pass\ benefit\ of\ \$50|sokkie\ pass\ benefits\ of\ \$50|sokkie\ pass\ benefit\ of\ \$25|sokkie\ pass\ benefit\ of\ \$200|monthly\ free\ sokkie\ pass\ benefits|free\ monthly\ sokkie\ pass\ benefit\ program|with\ sokkie\ pass\ benefits|with\ the\ sokkie\ pass\ benefit|with\ the\ sokkie\ pass\ benefits|our\ sokkie\ pass\ benefit\ for\ staff|our\ sokkie\ pass\ benefits\ for\ staff|our\ sokkie\ pass\ benefit\ for\ employees|our\ sokkie\ pass\ benefit\ for\ team|your\ sokkie\ pass\ benefit\ for\ staff|sokkie\ pass\ benefits\ provided|sokkie\ pass\ benefit\ provided\ for\ staff|weekly\ sokkie\ pass\ benefit\ program|weekly\ sokkie\ pass\ benefits\ program|weekly\ sokkie\ pass\ benefit\ plan|daily\ sokkie\ pass\ benefit\ program|sokkie\ pass\ benefit\ for\ part\-timers|sokkie\ pass\ benefits\ for\ part\-timers|sokkie\ pass\ benefit\ for\ part\-time\ staff|sokkie\ pass\ benefit\ for\ full\-time\ staff|complimentary\ sokkie\ pass\ benefit|complimentary\ sokkie\ pass\ benefits|sokkie\ pass\ benefit\ for\ vendors|sokkie\ pass\ benefits\ for\ vendors|sokkie\ pass\ benefit\ onsite|sokkie\ pass\ benefits\ onsite|sokkie\ pass\ benefit\ on\-site|sokkie\ pass\ benefit\ for\ seasonal\ staff|sokkie\ pass\ benefits\ for\ seasonal\ staff|sokkie\ pass\ benefit\ for\ temporary\ staff|sokkie\ pass\ benefits\ for\ temporary\ staff|sokkie\ pass\ benefit\ for\ contract\ staff|sokkie\ pass\ benefits\ for\ contract\ staff|sokkie\ pass\ benefits\ for\ on\-site\ staff|sokkie\ pass\ benefits\ for\ on\-site\ employees|sokkie\ pass\ benefits\ for\ hybrid\ staff|sokkie\ pass\ benefits\ for\ hybrid\ employees|sokkie\ pass\ benefit\ for\ hybrid\ team|sokkie\ pass\ benefits\ for\ hybrid\ team|sokkie\ pass\ benefits\ for\ remote\ workers|sokkie\ pass\ benefit\ for\ on\-site\ team|sokkie\ pass\ benefits\ for\ on\-site\ team|sokkie\ pass\ benefit\ for\ on\-site\ workers|sokkie\ pass\ benefits\ for\ on\-site\ workers|sokkie\ pass\ benefit\ included\ for\ everyone|sokkie\ pass\ benefits\ included\ for\ everyone|sokkie\ pass\ benefit\ \(free\)|sokkie\ pass\ benefits\ \(free\)|sokkie\ pass\ benefit\ for\ seasonal\ employees|sokkie\ pass\ benefit\ for\ temporary\ employees|seasonal\ sokkie\ pass\ benefit|temporary\ sokkie\ pass\ benefit|sokkie\ pass\ benefit\ for\ seasonal\ workers|sokkie\ pass\ benefits\ for\ seasonal\ workers|sokkie\ pass\ benefit\ for\ contract\ workers|sokkie\ pass\ benefits\ for\ contract\ workers|sokkie\ pass\ benefit\ for\ hybrid\ workers|sokkie\ pass\ benefits\ for\ hybrid\ workers|sokkie\ pass\ benefit\ options|sokkie\ pass\ benefits\ options|sokkie\ pass\ benefit\ option|sokkie\ pass\ benefit\ for\ volunteers|sokkie\ pass\ benefits\ for\ volunteers|sokkie\ pass\ benefits\?|sokkie\ pass\ benefits:|sokkie\ pass\ benefits\.|sokkie\ pass\ benefits!|sokkie\ pass\ benefits\)|sokkie\ pass\ benefit\ included\ for\ all|employees\ sokkie\ pass\ benefit|employees\ sokkie\ pass\ benefits|a\ sokkie\ pass\ benefit\ for\ employees|a\ sokkie\ pass\ benefit\ for\ staff|the\ sokkie\ pass\ benefit\ for\ employees|the\ sokkie\ pass\ benefit\ for\ staff|sokkie\ pass\ benefit\ for\ the\ whole\ team|sokkie\ pass\ benefits\ for\ the\ whole\ team|sokkie\ pass\ benefit\ for\ everybody|sokkie\ pass\ benefits\ for\ everybody|paid\ sokkie\ pass\ benefit|paid\ sokkie\ pass\ benefits|sokkie\ pass\ benefit\ reimbursement|sokkie\ pass\ benefits\ reimbursement|sokkie\ pass\ benefit\ for\ new\ staff|sokkie\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ sokkie\ pass\ benefit|includes\ generous\ sokkie\ pass\ benefit|sokkie\ pass\ benefit\ for\ new\ employees|sokkie\ pass\ benefits\ for\ new\ employees|sokkie\ pass\ benefit\ for\ all|sokkie\ pass\ benefits\ for\ all|sokkie\ pass\ benefit\ for\ the\ staff|sokkie\ pass\ benefits\ for\ the\ staff|sokkie\ pass\ benefit\ for\ the\ employees|sokkie\ pass\ benefits\ for\ the\ employees|sokkie\ pass\ benefit\ for\ people|sokkie\ pass\ benefits\ for\ people|sokkie\ pass\ benefit\ for\ the\ office|sokkie\ pass\ benefits\ for\ the\ office|offers\ sokkie\ pass\ benefit|offers\ sokkie\ pass\ benefits|sokkie\ pass\ benefit\ at\ no\ cost|sokkie\ pass\ benefits\ at\ no\ cost|sokkie\ pass\ benefit\ annually|sokkie\ pass\ benefits\ annually|sokkie\ pass\ benefit\ yearly|sokkie\ pass\ benefits\ yearly|sokkie\ pass\ benefit\ for\ staff\ members|sokkie\ pass\ benefits\ for\ staff\ members|sokkie\ pass\ benefit\ of\ \$75|sokkie\ pass\ benefit\ of\ \$150|sokkie\ pass\ benefit\ of\ \$1000|yearly\ sokkie\ pass\ benefit|yearly\ sokkie\ pass\ benefits|we\ offer\ a\ sokkie\ pass\ benefit|we\ offer\ sokkie\ pass\ benefit|sokkie\ pass\ benefit\ applies|sokkie\ pass\ benefits\ apply|sokkie\ pass\ benefit\ eligibility|sokkie\ pass\ benefits\ eligibility|sokkie\ pass\ benefit\ for\ freelancers|sokkie\ pass\ benefits\ for\ freelancers|sokkie\ pass\ benefit\ for\ gig\ workers|sokkie\ pass\ benefit\ for\ shift\ workers|sokkie\ pass\ benefit\ for\ night\ staff|sokkie\ pass\ benefit\ for\ weekend\ staff|sokkie\ pass\ benefit\ for\ hourly\ staff|sokkie\ pass\ benefit\ for\ managers|sokkie\ pass\ benefit\ for\ directors|sokkie\ pass\ benefit\ for\ drivers|sokkie\ pass\ benefit\ for\ nurses|sokkie\ pass\ benefit\ for\ trainees|sokkie\ pass\ benefit\ for\ part\-time\ workers|sokkie\ pass\ benefits\ for\ part\-time\ workers|sokkie\ pass\ benefit\ for\ full\-time\ workers|sokkie\ pass\ benefits\ for\ full\-time\ workers|sokkie\ pass\ benefit\ for\ our\ contractors|sokkie\ pass\ benefits\ for\ our\ contractors|sokkie\ pass\ benefit\ of\ \$250|sokkie\ pass\ benefit\ of\ \$300|sokkie\ pass\ benefit\ worth\ \$100|sokkie\ pass\ benefit\ worth\ \$500|sokkie\ pass\ benefit\ up\ to\ \$100|sokkie\ pass\ benefits\ up\ to\ \$100|sokkie\ pass\ benefit\ \(monthly\)|sokkie\ pass\ benefits\ \(monthly\)|sokkie\ pass\ benefit\ \(remote\)|sokkie\ pass\ benefit\ \(for\ employees\)|sokkie\ pass\ benefit\ subsidy|sokkie\ pass\ benefit\ discount|sokkie\ pass\ benefit\ voucher|subsidized\ sokkie\ pass\ benefit|subsidized\ sokkie\ pass\ benefits|company\ sokkie\ pass\ benefit|company\ sokkie\ pass\ benefits|sokkie\ pass\ benefit\ –\ program|sokkie\ pass\ benefit\ –\ included|sokkie\ pass\ benefit!!|sokkie\ pass\ benefits!!|sokkie\ pass\ benefit!\?|sokkie\ pass\ benefit\ for\ students|sokkie\ pass\ benefits\ for\ students|sokkie\ pass\ benefit\ for\ learners|sokkie\ pass\ benefits\ for\ learners|sokkie\ pass\ benefit\ for\ pupils|sokkie\ pass\ benefit\ for\ teachers|sokkie\ pass\ benefit\ for\ parents|sokkie\ pass\ benefit\ for\ graduates|sokkie\ pass\ benefit\ for\ alumni|sokkie\ pass\ benefit\ for\ a\ student|student\ sokkie\ pass\ benefit|student\ sokkie\ pass\ benefits|sokkie\ pass\ benefit\ credit|sokkie\ pass\ benefits\ credit|sokkie\ pass\ benefit\ credits|sokkie\ pass\ benefit\ worth\ \$250|sokkie\ pass\ benefits\ worth\ \$250|sokkie\ pass\ benefit\ worth\ \$50|sokkie\ pass\ benefit\ worth\ \$200|sokkie\ pass\ benefit\ worth\ \$75|sokkie\ pass\ benefit\ worth\ \$150|sokkie\ pass\ benefit\ of\ \$500|sokkie\ pass\ benefits\ of\ \$500|sokkie\ pass\ benefit\ up\ to\ \$250|sokkie\ pass\ benefits\ up\ to\ \$250|sokkie\ pass\ benefit\ allowance|sokkie\ pass\ benefits\ allowance|sokkie\ pass\ benefit\ cashback|sokkie\ pass\ benefit\ rebate|sokkie\ pass\ benefit\ refund|sokkie\ pass\ benefit\-programs|sokkie\ pass\ benefits\-programs|sokkie\ pass\ benefit\-plans|sokkie\ pass\ benefit\-packages|sokkie\ pass\ benefit–program|sokkie\ pass\ benefit–programs|sokkie\ pass\ benefit–plan|sokkie\ pass\ benefit–plans|sokkie\ pass\ benefit–package|sokkie\ pass\ benefit–packages|sokkie\ pass\ benefits–program|sokkie\ pass\ benefits–programs|sokkie\ pass\ benefit—program|sokkie\ pass\ benefit—programs|sokkie\ pass\ benefit—plan|sokkie\ pass\ benefit—package|sokkie\ pass\ benefit\ \(staff\)|sokkie\ pass\ benefits\ \(staff\)|sokkie\ pass\ benefit\ \(employees\)|sokkie\ pass\ benefit\ \(team\)|sokkie\ pass\ benefit\ \(all\ staff\)|sokkie\ pass\ benefit\ \(everyone\)|sokkie\ pass\ benefit\ \(for\ staff\)|no\ sokkie\ pass\ benefit|no\ sokkie\ pass\ benefits|sokkie\ pass\ benefit\ policy|sokkie\ pass\ benefits\ policy|sokkie\ pass\ benefit\ policies|sokkie\ pass\ benefits–plan|sokkie\ pass\ benefits–plans|sokkie\ pass\ benefits–package|sokkie\ pass\ benefits–packages|sokkie\ pass\ benefits—program|sokkie\ pass\ benefits—programs|sokkie\ pass\ benefits—plan|sokkie\ pass\ benefits—plans|sokkie\ pass\ benefits—package|sokkie\ pass\ benefits—packages|sokkie\ pass\ benefit—plans|sokkie\ pass\ benefit—packages|sokkie\ pass\ benefit\-perk|sokkie\ pass\ benefit\-perks|sokkie\ pass\ benefits\-perk|sokkie\ pass\ benefit\-scheme|sokkie\ pass\ benefit\-schemes|sokkie\ pass\ benefit\-option|sokkie\ pass\ benefit\-options|sokkie\ pass\ benefit\-policy|sokkie\ pass\ benefit\-policies|sokkie\ pass\ benefit\-entitlement|sokkie\ pass\ benefit\-reimbursement|sokkie\ pass\ benefit\-stipend|sokkie\ pass\ benefit\-allowance|a\ sokkie\ pass\ benefit\ plan|a\ sokkie\ pass\ benefit\ plans|a\ sokkie\ pass\ benefit\ package|a\ sokkie\ pass\ benefit\ packages|a\ sokkie\ pass\ benefits\ plan|a\ sokkie\ pass\ benefits\ package|a\ sokkie\ pass\ benefit\ perk|a\ sokkie\ pass\ benefit\ scheme|a\ sokkie\ pass\ benefit\ policy|the\ sokkie\ pass\ benefit\ plan|the\ sokkie\ pass\ benefit\ package|the\ sokkie\ pass\ benefits\ plan|the\ sokkie\ pass\ benefits\ package|the\ sokkie\ pass\ benefit\ perk|the\ sokkie\ pass\ benefit\ scheme|sokkie\ pass\ benefit\ today|sokkie\ pass\ benefits\ today|sokkie\ pass\ benefit\ now|sokkie\ pass\ benefits\ now|sokkie\ pass\ benefit\ plan\ today|sokkie\ pass\ benefit\ program\ today|sokkie\ pass\ benefit\ of\ \$400|sokkie\ pass\ benefits\ of\ \$400|sokkie\ pass\ benefit\ worth\ \$400|sokkie\ pass\ benefits\ worth\ \$400|sokkie\ pass\ benefit\ up\ to\ \$400|sokkie\ pass\ benefits\ up\ to\ \$400|sokkie\ pass\ benefit\ of\ \$600|sokkie\ pass\ benefits\ of\ \$600|sokkie\ pass\ benefit\ worth\ \$600|sokkie\ pass\ benefits\ worth\ \$600|sokkie\ pass\ benefit\ up\ to\ \$600|sokkie\ pass\ benefits\ up\ to\ \$600|sokkie\ pass\ benefit\ of\ \$800|sokkie\ pass\ benefits\ of\ \$800|sokkie\ pass\ benefit\ worth\ \$800|sokkie\ pass\ benefits\ worth\ \$800|sokkie\ pass\ benefit\ up\ to\ \$800|sokkie\ pass\ benefits\ up\ to\ \$800|sokkie\ pass\ benefit\ for\ dads|sokkie\ pass\ benefits\ for\ dads|sokkie\ pass\ benefit\ for\ fathers|sokkie\ pass\ benefits\ for\ fathers|sokkie\ pass\ benefits\ for\ parents|sokkie\ pass\ benefit\ for\ crew|sokkie\ pass\ benefits\ for\ crew|sokkie\ pass\ benefit\ for\ aides|sokkie\ pass\ benefits\ for\ aides|sokkie\ pass\ benefit\ for\ temps|sokkie\ pass\ benefits\ for\ temps|sokkie\ pass\ benefit\ for\ helpers|sokkie\ pass\ benefits\ for\ helpers|sokkie\ pass\ benefit\ for\ apprentices|sokkie\ pass\ benefits\ for\ apprentices|sokkie\ pass\ benefit\ for\ applicants|sokkie\ pass\ benefits\ for\ applicants|sokkie\ pass\ benefit\ for\ candidates|sokkie\ pass\ benefits\ for\ candidates|sokkie\ pass\ benefit\ for\ executives|sokkie\ pass\ benefits\ for\ executives|sokkie\ pass\ benefit\ bonus|sokkie\ pass\ benefits\ bonus|sokkie\ pass\ benefit\ grant|sokkie\ pass\ benefits\ grant|sokkie\ pass\ benefit\ points|sokkie\ pass\ benefits\ points|sokkie\ pass\ benefit\ reward|sokkie\ pass\ benefits\ reward|sokkie\ pass\ benefit\ coverage|sokkie\ pass\ benefits\ coverage|sokkie\ pass\ benefit\ fund|sokkie\ pass\ benefits\ fund|sokkie\ pass\ benefit\ support|sokkie\ pass\ benefits\ support|additional\ sokkie\ pass\ benefit|additional\ sokkie\ pass\ benefits|extra\ sokkie\ pass\ benefit|extra\ sokkie\ pass\ benefits|sokkie\ pass\ benefit\ \$400|sokkie\ pass\ benefits\ \$400|sokkie\ pass\ benefit\ \$600|sokkie\ pass\ benefits\ \$600|sokkie\ pass\ benefit\ \$800|sokkie\ pass\ benefits\ \$800|sokkie\ pass\ benefit\ \$900|sokkie\ pass\ benefits\ \$900|sokkie\ pass\ benefit\ of\ \$900|sokkie\ pass\ benefits\ of\ \$900|sokkie\ pass\ benefit\ worth\ \$900|sokkie\ pass\ benefits\ worth\ \$900|sokkie\ pass\ benefit\ up\ to\ \$900|sokkie\ pass\ benefits\ up\ to\ \$900|sokkie\ pass\ benefit\ for\ moms|sokkie\ pass\ benefits\ for\ moms|sokkie\ pass\ benefit\ for\ mothers|sokkie\ pass\ benefits\ for\ mothers|sokkie\ pass\ benefit\ for\ kids|sokkie\ pass\ benefits\ for\ kids|sokkie\ pass\ benefit\ for\ children|sokkie\ pass\ benefits\ for\ children|sokkie\ pass\ benefit\ for\ seniors|sokkie\ pass\ benefits\ for\ seniors|sokkie\ pass\ benefit\ for\ retirees|sokkie\ pass\ benefits\ for\ retirees|sokkie\ pass\ benefit\ for\ veterans|sokkie\ pass\ benefits\ for\ veterans|sokkie\ pass\ benefit\ for\ spouses|sokkie\ pass\ benefits\ for\ spouses|sokkie\ pass\ benefit\ for\ partners|sokkie\ pass\ benefits\ for\ partners|sokkie\ pass\ benefit\ for\ families|sokkie\ pass\ benefits\ for\ families|sokkie\ pass\ benefit\ for\ dependents|sokkie\ pass\ benefits\ for\ dependents|sokkie\ pass\ benefit\ card|sokkie\ pass\ benefits\ card|sokkie\ pass\ benefit\ pass|sokkie\ pass\ benefits\ pass|sokkie\ pass\ benefit\ access|sokkie\ pass\ benefits\ access|sokkie\ pass\ benefit\ entry|sokkie\ pass\ benefits\ entry|sokkie\ pass\ benefit\ \$1000|sokkie\ pass\ benefits\ \$1000|sokkie\ pass\ benefit\ worth\ \$1000|sokkie\ pass\ benefits\ worth\ \$1000|sokkie\ pass\ benefit\ up\ to\ \$1000|sokkie\ pass\ benefits\ up\ to\ \$1000|sokkie\ pass\ benefit\ \$125|sokkie\ pass\ benefits\ \$125|sokkie\ pass\ benefit\ \$175|sokkie\ pass\ benefits\ \$175|sokkie\ pass\ benefit\ for\ grandparents|sokkie\ pass\ benefits\ for\ grandparents|sokkie\ pass\ benefit\ for\ toddlers|sokkie\ pass\ benefits\ for\ toddlers|sokkie\ pass\ benefit\ for\ infants|sokkie\ pass\ benefits\ for\ infants|sokkie\ pass\ benefit\ for\ babies|sokkie\ pass\ benefits\ for\ babies|sokkie\ pass\ benefit\ for\ teens|sokkie\ pass\ benefits\ for\ teens|sokkie\ pass\ benefit\ for\ teenagers|sokkie\ pass\ benefits\ for\ teenagers|sokkie\ pass\ benefit\ for\ adults|sokkie\ pass\ benefits\ for\ adults|sokkie\ pass\ benefit\ for\ women|sokkie\ pass\ benefits\ for\ women|sokkie\ pass\ benefit\ for\ men|sokkie\ pass\ benefits\ for\ men|sokkie\ pass\ benefit\ for\ girls|sokkie\ pass\ benefits\ for\ girls|sokkie\ pass\ benefit\ for\ boys|sokkie\ pass\ benefits\ for\ boys|sokkie\ pass\ benefit\ ticket|sokkie\ pass\ benefits\ ticket|sokkie\ pass\ benefits\ voucher|sokkie\ pass\ benefit\ membership|sokkie\ pass\ benefits\ membership|sokkie\ pass\ benefit\ subscription|sokkie\ pass\ benefits\ subscription|sokkie\ pass\ benefit\ \$1500|sokkie\ pass\ benefits\ \$1500|sokkie\ pass\ benefit\ worth\ \$1500|sokkie\ pass\ benefits\ worth\ \$1500|sokkie\ pass\ benefit\ up\ to\ \$1500|sokkie\ pass\ benefits\ up\ to\ \$1500|sokkie\ pass\ benefit\ \$225|sokkie\ pass\ benefits\ \$225|sokkie\ pass\ benefit\ \$275|sokkie\ pass\ benefits\ \$275|sokkie\ pass\ benefit\ is\ included|sokkie\ pass\ benefits\ are\ included|sokkie\ pass\ benefit\ is\ provided|sokkie\ pass\ benefits\ are\ provided|sokkie\ pass\ benefit\ \-\ included|sokkie\ pass\ benefits\ \-\ included|sokkie\ pass\ benefit\ \-\ provided|sokkie\ pass\ benefits\ \-\ provided|a\ monthly\ sokkie\ pass\ benefit|a\ monthly\ sokkie\ pass\ benefits|the\ monthly\ sokkie\ pass\ benefit|sokkie\ pass\ benefit\ per\ month|sokkie\ pass\ benefits\ per\ month|sokkie\ pass\ benefit\ per\ year|sokkie\ pass\ benefits\ per\ year|sokkie\ pass\ benefit\ \(worth\ \$100\)|sokkie\ pass\ benefits\ \(worth\ \$100\)|sokkie\ pass\ benefit\ \&\ more|sokkie\ pass\ benefits\ \&\ more|sokkie\ pass\ benefit\ from\ day\ one|sokkie\ pass\ benefits\ from\ day\ one|sokkie\ pass\ benefit\ for\ every\ employee|sokkie\ pass\ benefits\ for\ every\ employee|sokkie\ pass\ benefit\ for\ each\ employee|sokkie\ pass\ benefits\ for\ each\ employee|sokkie\ pass\ benefit\ for\ every\ worker|sokkie\ pass\ benefits\ for\ every\ worker|sokkie\ pass\ benefit\ for\ each\ worker|sokkie\ pass\ benefits\ for\ each\ worker|sokkie\ pass\ benefit\ for\ employee|sokkie\ pass\ benefits\ for\ employee|sokkie\ pass\ benefit\ for\ worker|sokkie\ pass\ benefits\ for\ worker|sokkie\ pass\ benefit\ for\ all\ the\ staff|sokkie\ pass\ benefits\ for\ all\ the\ staff|sokkie\ pass\ benefit\ for\ all\ the\ employees|sokkie\ pass\ benefits\ for\ all\ the\ employees|sokkie\ pass\ benefit\ perks|sokkie\ pass\ benefits\ perks|sokkie\ pass\ benefit\ weekly|sokkie\ pass\ benefits\ weekly|sokkie\ pass\ benefit\ \$700|sokkie\ pass\ benefits\ \$700|sokkie\ pass\ benefit\ \$500|sokkie\ pass\ benefits\ \$500|sokkie\ pass\ benefit\ worth\ \$950|sokkie\ pass\ benefits\ worth\ \$950|sokkie\ pass\ benefit\ worth\ \$700|sokkie\ pass\ benefits\ worth\ \$700|sokkie\ pass\ benefit\ up\ to\ \$700|sokkie\ pass\ benefits\ up\ to\ \$700|sokkie\ pass\ benefit\ for\ sons|sokkie\ pass\ benefits\ for\ sons|sokkie\ pass\ benefit\ for\ daughters|sokkie\ pass\ benefits\ for\ daughters|sokkie\ pass\ benefit\ for\ siblings|sokkie\ pass\ benefits\ for\ siblings|sokkie\ pass\ benefit\ for\ brothers|sokkie\ pass\ benefits\ for\ brothers|sokkie\ pass\ benefit\ for\ sisters|sokkie\ pass\ benefits\ for\ sisters|sokkie\ pass\ benefit\ for\ husbands|sokkie\ pass\ benefits\ for\ husbands|sokkie\ pass\ benefit\ for\ wives|sokkie\ pass\ benefits\ for\ wives|sokkie\ pass\ benefit\ for\ grandchildren|sokkie\ pass\ benefits\ for\ grandchildren|sokkie\ pass\ benefit\ for\ nieces|sokkie\ pass\ benefits\ for\ nieces|sokkie\ pass\ benefit\ for\ nephews|sokkie\ pass\ benefits\ for\ nephews|sokkie\ pass\ benefit\ for\ uncles|sokkie\ pass\ benefits\ for\ uncles|sokkie\ pass\ benefit\ for\ aunts|sokkie\ pass\ benefits\ for\ aunts|sokkie\ pass\ benefit\ for\ cousins|sokkie\ pass\ benefits\ for\ cousins|sokkie\ pass\ benefit\ wallet|sokkie\ pass\ benefits\ wallet|sokkie\ pass\ benefit\ gift|sokkie\ pass\ benefits\ gift|sokkie\ pass\ benefit\ coupon|sokkie\ pass\ benefits\ coupon|sokkie\ pass\ benefit\ deal|sokkie\ pass\ benefits\ deal|sokkie\ pass\ benefit\ credit\ card|sokkie\ pass\ benefits\ credit\ card|sokkie\ pass\ benefit\ gift\ card|sokkie\ pass\ benefits\ gift\ card|sokkie\ pass\ benefit\ \$2000|sokkie\ pass\ benefits\ \$2000|sokkie\ pass\ benefit\ worth\ \$2000|sokkie\ pass\ benefits\ worth\ \$2000|sokkie\ pass\ benefit\ up\ to\ \$2000|sokkie\ pass\ benefits\ up\ to\ \$2000|sokkie\ pass\ benefit\ \$325|sokkie\ pass\ benefits\ \$325|sokkie\ pass\ benefit\ \$375|sokkie\ pass\ benefits\ \$375|sokkie\ pass\ benefit…|sokkie\ pass\ benefits…|sokkie\ pass\ benefit\ …|sokkie\ pass\ benefits\ …|sokkie\ pass\ benefit\-|sokkie\ pass\ benefits\-|sokkie\ pass\ benefit\ \-|sokkie\ pass\ benefits\ \-|sokkie\ pass\ benefit–|sokkie\ pass\ benefits–|sokkie\ pass\ benefit—|sokkie\ pass\ benefits—|sokkie\ pass\ benefit\ wallet\ for\ employees|sokkie\ pass\ benefits\ wallet\ for\ employees|sokkie\ pass\ benefit\ wallet\ for\ staff|sokkie\ pass\ benefits\ wallet\ for\ staff|sokkie\ pass\ benefit\ for\ in\-laws|sokkie\ pass\ benefits\ for\ in\-laws|sokkie\ pass\ benefit\ for\ stepchildren|sokkie\ pass\ benefits\ for\ stepchildren|sokkie\ pass\ benefit\ for\ stepkids|sokkie\ pass\ benefits\ for\ stepkids|sokkie\ pass\ benefit\ for\ foster\ children|sokkie\ pass\ benefits\ for\ foster\ children|sokkie\ pass\ benefit\ for\ adopted\ children|sokkie\ pass\ benefits\ for\ adopted\ children|sokkie\ pass\ benefit\ for\ godchildren|sokkie\ pass\ benefits\ for\ godchildren|sokkie\ pass\ benefit\ for\ grandsons|sokkie\ pass\ benefits\ for\ grandsons|sokkie\ pass\ benefit\ for\ granddaughters|sokkie\ pass\ benefits\ for\ granddaughters|sokkie\ pass\ benefit\ for\ great\-grandchildren|sokkie\ pass\ benefits\ for\ great\-grandchildren|sokkie\ pass\ benefit\ for\ parents\-in\-law|sokkie\ pass\ benefits\ for\ parents\-in\-law|sokkie\ pass\ benefit\ for\ mothers\-in\-law|sokkie\ pass\ benefits\ for\ mothers\-in\-law|sokkie\ pass\ benefit\ for\ fathers\-in\-law|sokkie\ pass\ benefits\ for\ fathers\-in\-law|sokkie\ pass\ benefit\ for\ sisters\-in\-law|sokkie\ pass\ benefits\ for\ sisters\-in\-law|sokkie\ pass\ benefit\ for\ brothers\-in\-law|sokkie\ pass\ benefits\ for\ brothers\-in\-law|sokkie\ pass\ benefit\ check|sokkie\ pass\ benefits\ check|sokkie\ pass\ benefit\ payout|sokkie\ pass\ benefits\ payout|sokkie\ pass\ benefit\ app|sokkie\ pass\ benefits\ app|sokkie\ pass\ benefit\ portal|sokkie\ pass\ benefits\ portal|sokkie\ pass\ benefit\ account|sokkie\ pass\ benefits\ account|sokkie\ pass\ benefit\ balance|sokkie\ pass\ benefits\ balance|sokkie\ pass\ benefit\ \$2500|sokkie\ pass\ benefits\ \$2500|sokkie\ pass\ benefit\ worth\ \$2500|sokkie\ pass\ benefits\ worth\ \$2500|sokkie\ pass\ benefit\ up\ to\ \$2500|sokkie\ pass\ benefits\ up\ to\ \$2500|sokkie\ pass\ benefit\ \$100|sokkie\ pass\ benefits\ \$100|sokkie\ pass\ benefit\ \$425|sokkie\ pass\ benefits\ \$425|sokkie\ pass\ benefit\ \$475|sokkie\ pass\ benefits\ \$475|sokkie\ pass\ benefit\ each\ month|sokkie\ pass\ benefits\ each\ month|sokkie\ pass\ benefit\ every\ month|sokkie\ pass\ benefits\ every\ month|sokkie\ pass\ benefit\ each\ year|sokkie\ pass\ benefits\ each\ year|sokkie\ pass\ benefit\ every\ year|sokkie\ pass\ benefits\ every\ year|sokkie\ pass\ benefit\ each\ week|sokkie\ pass\ benefits\ each\ week|sokkie\ pass\ benefit\ every\ week|sokkie\ pass\ benefits\ every\ week|sokkie\ pass\ benefit\ each\ day|sokkie\ pass\ benefits\ each\ day|sokkie\ pass\ benefit\ every\ day|sokkie\ pass\ benefits\ every\ day|sokkie\ pass\ benefit\ per\ week|sokkie\ pass\ benefits\ per\ week|sokkie\ pass\ benefit\ per\ day|sokkie\ pass\ benefits\ per\ day|sokkie\ pass\ benefit;|sokkie\ pass\ benefits;|sokkie\ pass\ benefit,|sokkie\ pass\ benefits,|sokkie\ pass\ benefit\ check\ for\ employees|sokkie\ pass\ benefits\ check\ for\ employees|sokkie\ pass\ benefit\ account\ for\ staff|sokkie\ pass\ benefits\ account\ for\ staff|free\ sokkie\ pass\ benefits\ for\ all\ staff|free\ sokkie\ pass\ benefit\ for\ all\ employees|free\ sokkie\ pass\ benefits\ for\ all\ employees|free\ sokkie\ pass\ benefits\ for\ team|free\ sokkie\ pass\ benefit\ for\ volunteers|free\ sokkie\ pass\ benefits\ for\ volunteers|free\ sokkie\ pass\ benefit\ for\ workers|free\ sokkie\ pass\ benefits\ for\ workers|free\ sokkie\ pass\ benefit\ for\ everyone|free\ sokkie\ pass\ benefits\ for\ everyone|free\ sokkie\ pass\ benefit\ for\ team\ members|free\ sokkie\ pass\ benefits\ for\ team\ members|free\ sokkie\ pass\ benefit\ for\ colleagues|free\ sokkie\ pass\ benefits\ for\ colleagues|includes\ sokkie\ pass\ benefit\ for\ staff|includes\ sokkie\ pass\ benefits\ for\ staff|includes\ sokkie\ pass\ benefit\ for\ employees|includes\ sokkie\ pass\ benefits\ for\ employees|includes\ sokkie\ pass\ benefit\ for\ all\ staff|includes\ sokkie\ pass\ benefits\ for\ all\ staff|includes\ sokkie\ pass\ benefit\ for\ all\ employees|includes\ sokkie\ pass\ benefits\ for\ all\ employees|includes\ sokkie\ pass\ benefit\ for\ team|includes\ sokkie\ pass\ benefits\ for\ team|includes\ sokkie\ pass\ benefit\ for\ volunteers|includes\ sokkie\ pass\ benefits\ for\ volunteers|includes\ sokkie\ pass\ benefit\ for\ workers|includes\ sokkie\ pass\ benefits\ for\ workers|includes\ sokkie\ pass\ benefit\ for\ everyone|includes\ sokkie\ pass\ benefits\ for\ everyone|includes\ sokkie\ pass\ benefit\ for\ team\ members|includes\ sokkie\ pass\ benefits\ for\ team\ members|includes\ sokkie\ pass\ benefit\ for\ colleagues|includes\ sokkie\ pass\ benefits\ for\ colleagues|with\ sokkie\ pass\ benefit\ for\ staff|with\ sokkie\ pass\ benefits\ for\ staff|with\ sokkie\ pass\ benefit\ for\ employees|with\ sokkie\ pass\ benefits\ for\ employees|with\ sokkie\ pass\ benefit\ for\ all\ staff|with\ sokkie\ pass\ benefits\ for\ all\ staff|with\ sokkie\ pass\ benefit\ for\ all\ employees|with\ sokkie\ pass\ benefits\ for\ all\ employees|with\ sokkie\ pass\ benefit\ for\ team|with\ sokkie\ pass\ benefits\ for\ team|with\ sokkie\ pass\ benefit\ for\ volunteers|with\ sokkie\ pass\ benefits\ for\ volunteers|with\ sokkie\ pass\ benefit\ for\ workers|with\ sokkie\ pass\ benefits\ for\ workers|with\ sokkie\ pass\ benefit\ for\ everyone|with\ sokkie\ pass\ benefits\ for\ everyone|with\ sokkie\ pass\ benefit\ for\ team\ members|with\ sokkie\ pass\ benefits\ for\ team\ members|with\ sokkie\ pass\ benefit\ for\ colleagues|with\ sokkie\ pass\ benefits\ for\ colleagues|our\ sokkie\ pass\ benefits\ for\ employees|our\ sokkie\ pass\ benefit\ for\ all\ staff|our\ sokkie\ pass\ benefits\ for\ all\ staff|our\ sokkie\ pass\ benefit\ for\ all\ employees|our\ sokkie\ pass\ benefits\ for\ all\ employees|our\ sokkie\ pass\ benefits\ for\ team|our\ sokkie\ pass\ benefit\ for\ volunteers|our\ sokkie\ pass\ benefits\ for\ volunteers|our\ sokkie\ pass\ benefit\ for\ workers|our\ sokkie\ pass\ benefits\ for\ workers|our\ sokkie\ pass\ benefit\ for\ everyone|our\ sokkie\ pass\ benefits\ for\ everyone|our\ sokkie\ pass\ benefit\ for\ team\ members|our\ sokkie\ pass\ benefits\ for\ team\ members|our\ sokkie\ pass\ benefit\ for\ colleagues|our\ sokkie\ pass\ benefits\ for\ colleagues|your\ sokkie\ pass\ benefits\ for\ staff|your\ sokkie\ pass\ benefit\ for\ employees|your\ sokkie\ pass\ benefits\ for\ employees|your\ sokkie\ pass\ benefit\ for\ all\ staff|your\ sokkie\ pass\ benefits\ for\ all\ staff|your\ sokkie\ pass\ benefit\ for\ all\ employees|your\ sokkie\ pass\ benefits\ for\ all\ employees|your\ sokkie\ pass\ benefit\ for\ team|your\ sokkie\ pass\ benefits\ for\ team|your\ sokkie\ pass\ benefit\ for\ volunteers|your\ sokkie\ pass\ benefits\ for\ volunteers|your\ sokkie\ pass\ benefit\ for\ workers|your\ sokkie\ pass\ benefits\ for\ workers|your\ sokkie\ pass\ benefit\ for\ everyone|your\ sokkie\ pass\ benefits\ for\ everyone|your\ sokkie\ pass\ benefit\ for\ team\ members|your\ sokkie\ pass\ benefits\ for\ team\ members|your\ sokkie\ pass\ benefit\ for\ colleagues|your\ sokkie\ pass\ benefits\ for\ colleagues|sokkie\ pass\ benefit\ for\ widows|sokkie\ pass\ benefits\ for\ widows|sokkie\ pass\ benefit\ for\ widowers|sokkie\ pass\ benefits\ for\ widowers|sokkie\ pass\ benefit\ for\ orphans|sokkie\ pass\ benefits\ for\ orphans|sokkie\ pass\ benefit\ for\ foster\ parents|sokkie\ pass\ benefits\ for\ foster\ parents|sokkie\ pass\ benefit\ for\ single\ parents|sokkie\ pass\ benefits\ for\ single\ parents|sokkie\ pass\ benefit\ for\ new\ parents|sokkie\ pass\ benefits\ for\ new\ parents|sokkie\ pass\ benefit\ for\ expecting\ mothers|sokkie\ pass\ benefits\ for\ expecting\ mothers|sokkie\ pass\ benefit\ for\ pregnant\ women|sokkie\ pass\ benefits\ for\ pregnant\ women|sokkie\ pass\ benefit\ helpline|sokkie\ pass\ benefits\ helpline|sokkie\ pass\ benefit\ hotline|sokkie\ pass\ benefits\ hotline|sokkie\ pass\ benefit\ center|sokkie\ pass\ benefits\ center|sokkie\ pass\ benefit\ centre|sokkie\ pass\ benefits\ centre|sokkie\ pass\ benefit\ office|sokkie\ pass\ benefits\ office|sokkie\ pass\ benefit\ desk|sokkie\ pass\ benefits\ desk|sokkie\ pass\ benefit\ line|sokkie\ pass\ benefits\ line|sokkie\ pass\ benefit\ \$3000|sokkie\ pass\ benefits\ \$3000|sokkie\ pass\ benefit\ worth\ \$3000|sokkie\ pass\ benefits\ worth\ \$3000|sokkie\ pass\ benefit\ up\ to\ \$3000|sokkie\ pass\ benefits\ up\ to\ \$3000|sokkie\ pass\ benefit\ \$525|sokkie\ pass\ benefits\ \$525|sokkie\ pass\ benefit\ \$575|sokkie\ pass\ benefits\ \$575|sokkie\ pass\ benefit\ twice\ a\ month|sokkie\ pass\ benefits\ twice\ a\ month|sokkie\ pass\ benefit\ twice\ a\ year|sokkie\ pass\ benefits\ twice\ a\ year|sokkie\ pass\ benefit\ once\ a\ month|sokkie\ pass\ benefits\ once\ a\ month|sokkie\ pass\ benefit\ once\ a\ year|sokkie\ pass\ benefits\ once\ a\ year|sokkie\ pass\ benefit\.\.|sokkie\ pass\ benefits\.\.|free\ sokkie\-pass\ benefit|free\ sokkie\-pass\ benefits|includes\ sokkie\-pass\ benefit|includes\ sokkie\-pass\ benefits|with\ sokkie\-pass\ benefit|with\ sokkie\-pass\ benefits|our\ sokkie\-pass\ benefit|our\ sokkie\-pass\ benefits|your\ sokkie\-pass\ benefit|your\ sokkie\-pass\ benefits|a\ sokkie\-pass\ benefits|the\ sokkie\-pass\ benefit|monthly\ sokkie\-pass\ benefit|monthly\ sokkie\-pass\ benefits|annual\ sokkie\-pass\ benefit|annual\ sokkie\-pass\ benefits|generous\ sokkie\-pass\ benefit|generous\ sokkie\-pass\ benefits|paid\ sokkie\-pass\ benefit|paid\ sokkie\-pass\ benefits|sokkie\-pass\ benefits\ for\ employees|sokkie\-pass\ benefits\ for\ all\ staff|sokkie\-pass\ benefits\ for\ all\ employees|sokkie\-pass\ benefits\ for\ team|sokkie\-pass\ benefit\ for\ volunteers|sokkie\-pass\ benefits\ for\ volunteers|sokkie\-pass\ benefit\ for\ workers|sokkie\-pass\ benefits\ for\ workers|sokkie\-pass\ benefit\ for\ everyone|sokkie\-pass\ benefits\ for\ everyone|sokkie\-pass\ benefit\ for\ team\ members|sokkie\-pass\ benefits\ for\ team\ members|sokkie\-pass\ benefit\ for\ colleagues|sokkie\-pass\ benefits\ for\ colleagues|sokkie\-pass\ benefit\ for\ contractors|sokkie\-pass\ benefits\ for\ contractors|sokkie\-pass\ benefit\ for\ interns|sokkie\-pass\ benefits\ for\ interns|sokkie\-pass\ benefit\ package|sokkie\-pass\ benefits\ package|sokkie\-pass\ benefit\ scheme|sokkie\-pass\ benefits\ scheme|sokkie\-pass\ benefit\ policy|sokkie\-pass\ benefits\ policy|sokkie\-pass\ benefit\ perk|sokkie\-pass\ benefits\ perk|sokkie\-pass\ benefit\ options|sokkie\-pass\ benefits\ options|sokkie\ pass\ benefit\ \$3500|sokkie\ pass\ benefits\ \$3500|sokkie\ pass\ benefit\ worth\ \$3500|sokkie\ pass\ benefits\ worth\ \$3500|sokkie\ pass\ benefit\ up\ to\ \$3500|sokkie\ pass\ benefits\ up\ to\ \$3500|sokkie\ pass\ benefit\ \$625|sokkie\ pass\ benefits\ \$625|sokkie\ pass\ benefit\ \$675|sokkie\ pass\ benefits\ \$675|sokkie\ pass\ benefit\ for\ stepparents|sokkie\ pass\ benefits\ for\ stepparents|sokkie\ pass\ benefit\ for\ stepmothers|sokkie\ pass\ benefits\ for\ stepmothers|sokkie\ pass\ benefit\ for\ stepfathers|sokkie\ pass\ benefits\ for\ stepfathers|sokkie\ pass\ benefit\ for\ godparents|sokkie\ pass\ benefits\ for\ godparents|sokkie\ pass\ benefit\ for\ godmothers|sokkie\ pass\ benefits\ for\ godmothers|sokkie\ pass\ benefit\ for\ godfathers|sokkie\ pass\ benefits\ for\ godfathers|sokkie\ pass\ benefit\ for\ boyfriends|sokkie\ pass\ benefits\ for\ boyfriends|sokkie\ pass\ benefit\ for\ girlfriends|sokkie\ pass\ benefits\ for\ girlfriends|sokkie\ pass\ benefit\ marketplace|sokkie\ pass\ benefits\ marketplace|sokkie\ pass\ benefit\ store|sokkie\ pass\ benefits\ store|sokkie\ pass\ benefit\ shop|sokkie\ pass\ benefits\ shop|sokkie\ pass\ benefit\ catalog|sokkie\ pass\ benefits\ catalog|sokkie\ pass\ benefit\ catalogue|sokkie\ pass\ benefits\ catalogue|sokkie\ pass\ benefit\ directory|sokkie\ pass\ benefits\ directory|sokkie\ pass\ benefit\ guide|sokkie\ pass\ benefits\ guide|sokkie\ pass\ benefit\ handbook|sokkie\ pass\ benefits\ handbook|sokkie\ pass\ benefit\ every\ other\ month|sokkie\ pass\ benefits\ every\ other\ month|sokkie\ pass\ benefit\ every\ other\ year|sokkie\ pass\ benefits\ every\ other\ year|sokkie\ pass\ benefit\ every\ other\ week|sokkie\ pass\ benefits\ every\ other\ week|sokkie\ pass\ benefit\ twice\ weekly|sokkie\ pass\ benefits\ twice\ weekly|sokkie\ pass\ benefit\ twice\ monthly|sokkie\ pass\ benefits\ twice\ monthly|sokkie\ pass\ benefit\ twice\ yearly|sokkie\ pass\ benefits\ twice\ yearly|sokkie\ pass\ benefit\ once\ weekly|sokkie\ pass\ benefits\ once\ weekly|sokkie\ pass\ benefits\.\.\.|"sokkie\ pass\ benefit"|"sokkie\ pass\ benefits"|'sokkie\ pass\ benefit'|'sokkie\ pass\ benefits'|“sokkie\ pass\ benefit”|“sokkie\ pass\ benefits”|‘sokkie\ pass\ benefit’|‘sokkie\ pass\ benefits’|\[sokkie\ pass\ benefit\]|\[sokkie\ pass\ benefits\]|\{sokkie\ pass\ benefit\}|\{sokkie\ pass\ benefits\}|«sokkie\ pass\ benefit»|«sokkie\ pass\ benefits»|\(sokkie\ pass\ benefit|\(sokkie\ pass\ benefits|\[sokkie\ pass\ benefit|\[sokkie\ pass\ benefits|sokkie​\ pass\ benefit|sokkie​\ pass\ benefits|sokkie\ pass\ bene​fit|sokkie\ pass\ bene​fits|sokkie‌\ pass\ benefit|sokkie‌\ pass\ benefits|sokkie\ pass\ bene‌fit|sokkie\ pass\ bene‌fits|sokkie‍\ pass\ benefit|sokkie‍\ pass\ benefits|sokkie\ pass\ bene‍fit|sokkie\ pass\ bene‍fits|sokkie­\ pass\ benefit|sokkie­\ pass\ benefits|sokkie\ pass\ bene­fit|sokkie\ pass\ bene­fits|sokkie⁠\ pass\ benefit|sokkie⁠\ pass\ benefits|sokkie\ pass\ bene⁠fit|sokkie\ pass\ bene⁠fits|sokkie﻿\ pass\ benefit|sokkie﻿\ pass\ benefits|sokkie\ pass\ bene﻿fit|sokkie\ pass\ bene﻿fits|sokkie\ pass\ benefit\ \&\ perks|sokkie\ pass\ benefits\ \&\ perks|sokkie\ pass\ benefit\ \+\ perks|sokkie\ pass\ benefits\ \+\ perks|sokkie\ pass\ benefit\ \&\ benefits|sokkie\ pass\ benefits\ \&\ benefits|sokkie\ pass\ benefit\ \+\ benefits|sokkie\ pass\ benefits\ \+\ benefits|sokkie\ pass\ benefit\ \&\ extras|sokkie\ pass\ benefits\ \&\ extras|sokkie\ pass\ benefit\ \+\ extras|sokkie\ pass\ benefits\ \+\ extras|plus\ sokkie\ pass\ benefit|plus\ sokkie\ pass\ benefits|plus\ sokkie\ pass\ benefit\ program|plus\ sokkie\ pass\ benefits\ program|also\ sokkie\ pass\ benefit|also\ sokkie\ pass\ benefits|also\ sokkie\ pass\ benefit\ program|also\ sokkie\ pass\ benefits\ program|our\ sokkie\ pass\ benefit\ scheme|our\ sokkie\ pass\ benefits\ scheme|our\ sokkie\ pass\ benefit\ perk|our\ sokkie\ pass\ benefits\ perk|your\ sokkie\ pass\ benefits\ program|your\ sokkie\ pass\ benefits\ plan|your\ sokkie\ pass\ benefit\ package|your\ sokkie\ pass\ benefits\ package|your\ sokkie\ pass\ benefit\ scheme|your\ sokkie\ pass\ benefits\ scheme|your\ sokkie\ pass\ benefit\ perk|your\ sokkie\ pass\ benefits\ perk|the\ sokkie\ pass\ benefits\ program|the\ sokkie\ pass\ benefits\ scheme|the\ sokkie\ pass\ benefits\ perk|a\ sokkie\ pass\ benefits\ scheme|a\ sokkie\ pass\ benefits\ perk|free\ sokkie\ pass\ benefit\ package|free\ sokkie\ pass\ benefits\ package|free\ sokkie\ pass\ benefit\ scheme|free\ sokkie\ pass\ benefits\ scheme|free\ sokkie\ pass\ benefit\ perk|free\ sokkie\ pass\ benefits\ perk|staff\ sokkie\ pass\ benefits\ program|staff\ sokkie\ pass\ benefit\ plan|staff\ sokkie\ pass\ benefits\ plan|staff\ sokkie\ pass\ benefit\ package|staff\ sokkie\ pass\ benefits\ package|staff\ sokkie\ pass\ benefit\ scheme|staff\ sokkie\ pass\ benefits\ scheme|staff\ sokkie\ pass\ benefit\ perk|staff\ sokkie\ pass\ benefits\ perk|employee\ sokkie\ pass\ benefits\ plan|employee\ sokkie\ pass\ benefit\ package|employee\ sokkie\ pass\ benefits\ package|employee\ sokkie\ pass\ benefit\ scheme|employee\ sokkie\ pass\ benefits\ scheme|employee\ sokkie\ pass\ benefit\ perk|employee\ sokkie\ pass\ benefits\ perk|monthly\ sokkie\ pass\ benefit\ scheme|monthly\ sokkie\ pass\ benefits\ scheme|monthly\ sokkie\ pass\ benefit\ perk|monthly\ sokkie\ pass\ benefits\ perk|annual\ sokkie\ pass\ benefits\ program|annual\ sokkie\ pass\ benefits\ plan|annual\ sokkie\ pass\ benefits\ package|annual\ sokkie\ pass\ benefit\ scheme|annual\ sokkie\ pass\ benefits\ scheme|annual\ sokkie\ pass\ benefit\ perk|annual\ sokkie\ pass\ benefits\ perk|generous\ sokkie\ pass\ benefits\ plan|generous\ sokkie\ pass\ benefits\ package|generous\ sokkie\ pass\ benefit\ scheme|generous\ sokkie\ pass\ benefits\ scheme|generous\ sokkie\ pass\ benefit\ perk|generous\ sokkie\ pass\ benefits\ perk|paid\ sokkie\ pass\ benefit\ program|paid\ sokkie\ pass\ benefits\ program|paid\ sokkie\ pass\ benefit\ plan|paid\ sokkie\ pass\ benefits\ plan|paid\ sokkie\ pass\ benefit\ package|paid\ sokkie\ pass\ benefits\ package|paid\ sokkie\ pass\ benefit\ scheme|paid\ sokkie\ pass\ benefits\ scheme|paid\ sokkie\ pass\ benefit\ perk|paid\ sokkie\ pass\ benefits\ perk|includes\ sokkie\ pass\ benefits\ program|includes\ sokkie\ pass\ benefit\ plan|includes\ sokkie\ pass\ benefits\ plan|includes\ sokkie\ pass\ benefit\ package|includes\ sokkie\ pass\ benefits\ package|includes\ sokkie\ pass\ benefit\ scheme|includes\ sokkie\ pass\ benefits\ scheme|includes\ sokkie\ pass\ benefit\ perk|includes\ sokkie\ pass\ benefits\ perk|with\ sokkie\ pass\ benefit\ program|with\ sokkie\ pass\ benefits\ program|with\ sokkie\ pass\ benefit\ plan|with\ sokkie\ pass\ benefits\ plan|with\ sokkie\ pass\ benefit\ package|with\ sokkie\ pass\ benefits\ package|with\ sokkie\ pass\ benefit\ scheme|with\ sokkie\ pass\ benefits\ scheme|with\ sokkie\ pass\ benefit\ perk|with\ sokkie\ pass\ benefits\ perk|sokkie\ pass\ benefit\ for\ fiances|sokkie\ pass\ benefits\ for\ fiances|sokkie\ pass\ benefit\ for\ fiancees|sokkie\ pass\ benefits\ for\ fiancees|sokkie\ pass\ benefit\ for\ roommates|sokkie\ pass\ benefits\ for\ roommates|sokkie\ pass\ benefit\ for\ housemates|sokkie\ pass\ benefits\ for\ housemates|sokkie\ pass\ benefit\ for\ neighbors|sokkie\ pass\ benefits\ for\ neighbors|sokkie\ pass\ benefit\ for\ neighbours|sokkie\ pass\ benefits\ for\ neighbours|sokkie\ pass\ benefit\ for\ guests|sokkie\ pass\ benefits\ for\ guests|sokkie\ pass\ benefit\ for\ visitors|sokkie\ pass\ benefits\ for\ visitors|sokkie\ pass\ benefit\ lounge|sokkie\ pass\ benefits\ lounge|sokkie\ pass\ benefit\ room|sokkie\ pass\ benefits\ room|sokkie\ pass\ benefit\ space|sokkie\ pass\ benefits\ space|sokkie\ pass\ benefit\ area|sokkie\ pass\ benefits\ area|sokkie\ pass\ benefit\ zone|sokkie\ pass\ benefits\ zone|sokkie\ pass\ benefit\ corner|sokkie\ pass\ benefits\ corner|sokkie\ pass\ benefit\ hub|sokkie\ pass\ benefits\ hub|sokkie\ pass\ benefit\ club|sokkie\ pass\ benefits\ club|sokkie\ pass\ benefit\ \$4000|sokkie\ pass\ benefits\ \$4000|sokkie\ pass\ benefit\ worth\ \$4000|sokkie\ pass\ benefits\ worth\ \$4000|sokkie\ pass\ benefit\ up\ to\ \$4000|sokkie\ pass\ benefits\ up\ to\ \$4000|sokkie\ pass\ benefit\ \$725|sokkie\ pass\ benefits\ \$725|sokkie\ pass\ benefit\ \$775|sokkie\ pass\ benefits\ \$775|sokkie\ pass\ benefit\ every\ fortnight|sokkie\ pass\ benefits\ every\ fortnight|sokkie\ pass\ benefit\ fortnightly|sokkie\ pass\ benefits\ fortnightly|sokkie\ pass\ benefit\ biweekly|sokkie\ pass\ benefits\ biweekly|sokkie\ pass\ benefit\ every\ two\ weeks|sokkie\ pass\ benefits\ every\ two\ weeks|sokkie\ pass\ benefit\ every\ two\ months|sokkie\ pass\ benefits\ every\ two\ months|sokkie\ pass\ benefit\~|sokkie\ pass\ benefits\~|sokkie\ pass\ benefit\*|sokkie\ pass\ benefits\*|sokkie\ pass\ benefit\ for\ landlords|sokkie\ pass\ benefits\ for\ landlords|sokkie\ pass\ benefit\ for\ landladies|sokkie\ pass\ benefits\ for\ landladies|sokkie\ pass\ benefit\ for\ tenants|sokkie\ pass\ benefits\ for\ tenants|sokkie\ pass\ benefit\ for\ renters|sokkie\ pass\ benefits\ for\ renters|sokkie\ pass\ benefit\ for\ homeowners|sokkie\ pass\ benefits\ for\ homeowners|sokkie\ pass\ benefit\ for\ residents|sokkie\ pass\ benefits\ for\ residents|sokkie\ pass\ benefit\ for\ occupants|sokkie\ pass\ benefits\ for\ occupants|sokkie\ pass\ benefit\ for\ dwellers|sokkie\ pass\ benefits\ for\ dwellers|sokkie\ pass\ benefit\ for\ lodgers|sokkie\ pass\ benefits\ for\ lodgers|sokkie\ pass\ benefit\ for\ boarders|sokkie\ pass\ benefits\ for\ boarders|sokkie\ pass\ benefit\ arena|sokkie\ pass\ benefits\ arena|sokkie\ pass\ benefit\ stadium|sokkie\ pass\ benefits\ stadium|sokkie\ pass\ benefit\ venue|sokkie\ pass\ benefits\ venue|sokkie\ pass\ benefit\ campus|sokkie\ pass\ benefits\ campus|sokkie\ pass\ benefit\ facility|sokkie\ pass\ benefits\ facility|sokkie\ pass\ benefit\ complex|sokkie\ pass\ benefits\ complex|sokkie\ pass\ benefit\ pavilion|sokkie\ pass\ benefits\ pavilion|sokkie\ pass\ benefit\ terrace|sokkie\ pass\ benefits\ terrace|sokkie\ pass\ benefit\ balcony|sokkie\ pass\ benefits\ balcony|sokkie\ pass\ benefit\ deck|sokkie\ pass\ benefits\ deck|sokkie\ pass\ benefit\ patio|sokkie\ pass\ benefits\ patio|sokkie\ pass\ benefit\ \$4500|sokkie\ pass\ benefits\ \$4500|sokkie\ pass\ benefit\ worth\ \$4500|sokkie\ pass\ benefits\ worth\ \$4500|sokkie\ pass\ benefit\ up\ to\ \$4500|sokkie\ pass\ benefits\ up\ to\ \$4500|sokkie\ pass\ benefit\ \$825|sokkie\ pass\ benefits\ \$825|sokkie\ pass\ benefit\ \$875|sokkie\ pass\ benefits\ \$875|sokkie\ pass\ benefit\ each\ quarter|sokkie\ pass\ benefits\ each\ quarter|sokkie\ pass\ benefit\ per\ quarter|sokkie\ pass\ benefits\ per\ quarter|sokkie\ pass\ benefit\ every\ semester|sokkie\ pass\ benefits\ every\ semester|sokkie\ pass\ benefit\ each\ semester|sokkie\ pass\ benefits\ each\ semester|sokkie\ pass\ benefit\ per\ semester|sokkie\ pass\ benefits\ per\ semester|sokkie\ pass\ benefit\ every\ trimester|sokkie\ pass\ benefits\ every\ trimester|sokkie\ pass\ benefit\^|sokkie\ pass\ benefits\^|sokkie\ pass\ benefit\#|sokkie\ pass\ benefits\#|sokkie\ pass\ benefit@|sokkie\ pass\ benefits@|•sokkie\ pass\ benefit|•sokkie\ pass\ benefits|\*\ sokkie\ pass\ benefit|\*\ sokkie\ pass\ benefits|>\ sokkie\ pass\ benefit|>\ sokkie\ pass\ benefits|—\ sokkie\ pass\ benefit|—\ sokkie\ pass\ benefits|–\ sokkie\ pass\ benefit|–\ sokkie\ pass\ benefits|enjoy\ sokkie\ pass\ benefit|enjoy\ sokkie\ pass\ benefits|enjoy\ sokkie\ pass\ benefit\ program|enjoy\ sokkie\ pass\ benefits\ program|get\ sokkie\ pass\ benefit|get\ sokkie\ pass\ benefits|get\ sokkie\ pass\ benefit\ program|get\ sokkie\ pass\ benefits\ program|receive\ sokkie\ pass\ benefit|receive\ sokkie\ pass\ benefits|receive\ sokkie\ pass\ benefit\ program|receive\ sokkie\ pass\ benefits\ program|offering\ sokkie\ pass\ benefit|offering\ sokkie\ pass\ benefits|offering\ sokkie\ pass\ benefit\ program|offering\ sokkie\ pass\ benefits\ program|providing\ sokkie\ pass\ benefit|providing\ sokkie\ pass\ benefits|providing\ sokkie\ pass\ benefit\ program|providing\ sokkie\ pass\ benefits\ program|featuring\ sokkie\ pass\ benefit|featuring\ sokkie\ pass\ benefits|featuring\ sokkie\ pass\ benefit\ program|featuring\ sokkie\ pass\ benefits\ program|sokkie\ pass\ benefit\ \&\ rewards|sokkie\ pass\ benefits\ \&\ rewards|sokkie\ pass\ benefit\ \+\ rewards|sokkie\ pass\ benefits\ \+\ rewards|sokkie\ pass\ benefit\ \&\ savings|sokkie\ pass\ benefits\ \&\ savings|sokkie\ pass\ benefit\ \+\ savings|sokkie\ pass\ benefits\ \+\ savings|sokkie\ pass\ benefit\ \&\ discounts|sokkie\ pass\ benefits\ \&\ discounts|sokkie\ pass\ benefit\ \+\ discounts|sokkie\ pass\ benefits\ \+\ discounts|‹sokkie\ pass\ benefit›|‹sokkie\ pass\ benefits›|„sokkie\ pass\ benefit“|„sokkie\ pass\ benefits“|〈sokkie\ pass\ benefit〉|〈sokkie\ pass\ benefits〉|​sokkie\ pass\ benefit|​sokkie\ pass\ benefits|sokkie\ pass\ benefit​|sokkie\ pass\ benefits​|⁠sokkie\ pass\ benefit|⁠sokkie\ pass\ benefits|sokkie\ pass\ benefit⁠|sokkie\ pass\ benefits⁠|﻿sokkie\ pass\ benefit|﻿sokkie\ pass\ benefits|sokkie\ pass\ benefit﻿|sokkie\ pass\ benefits﻿|great\ sokkie\ pass\ benefit|great\ sokkie\ pass\ benefits|great\ sokkie\ pass\ benefit\ program|discounted\ sokkie\ pass\ benefit|discounted\ sokkie\ pass\ benefits|discounted\ sokkie\ pass\ benefit\ program|employer\-paid\ sokkie\ pass\ benefit|employer\-paid\ sokkie\ pass\ benefits|employer\-paid\ sokkie\ pass\ benefit\ program|company\-paid\ sokkie\ pass\ benefit|company\-paid\ sokkie\ pass\ benefits|company\-paid\ sokkie\ pass\ benefit\ program|exclusive\ sokkie\ pass\ benefit|exclusive\ sokkie\ pass\ benefits|exclusive\ sokkie\ pass\ benefit\ program|premium\ sokkie\ pass\ benefit|premium\ sokkie\ pass\ benefits|premium\ sokkie\ pass\ benefit\ program|sokkie\ pass\ benefit\ after\ probation|sokkie\ pass\ benefits\ after\ probation|sokkie\ pass\ benefit\ for\ part\-time\ employees|sokkie\ pass\ benefits\ for\ part\-time\ employees|sokkie\ pass\ benefit\ for\ full\-time\ employees|sokkie\ pass\ benefits\ for\ full\-time\ employees|sokkie\ pass\ benefit\?\?|sokkie\ pass\ benefits\?\?|sokkie\ pass\ benefits!\?|sokkie\ pass\ benefit\ for\ customers|sokkie\ pass\ benefits\ for\ customers|sokkie\ pass\ benefit\ for\ clients|sokkie\ pass\ benefits\ for\ clients|sokkie\ pass\ benefits\ for\ members|sokkie\ pass\ benefit\ for\ subscribers|sokkie\ pass\ benefits\ for\ subscribers|sokkie\ pass\ benefit\ for\ patrons|sokkie\ pass\ benefits\ for\ patrons|sokkie\ pass\ benefit\ for\ shoppers|sokkie\ pass\ benefits\ for\ shoppers|sokkie\ pass\ benefit\ for\ buyers|sokkie\ pass\ benefits\ for\ buyers|sokkie\ pass\ benefit\ for\ users|sokkie\ pass\ benefits\ for\ users|sokkie\ pass\ benefit\ studio|sokkie\ pass\ benefits\ studio|sokkie\ pass\ benefit\ gymnasium|sokkie\ pass\ benefits\ gymnasium|sokkie\ pass\ benefit\ courtyard|sokkie\ pass\ benefits\ courtyard|sokkie\ pass\ benefit\ garden|sokkie\ pass\ benefits\ garden|sokkie\ pass\ benefit\ rooftop|sokkie\ pass\ benefits\ rooftop|sokkie\ pass\ benefit\ clubhouse|sokkie\ pass\ benefits\ clubhouse|sokkie\ pass\ benefit\ lodge|sokkie\ pass\ benefits\ lodge|sokkie\ pass\ benefit\ resort|sokkie\ pass\ benefits\ resort|sokkie\ pass\ benefit\ \$5000|sokkie\ pass\ benefits\ \$5000|sokkie\ pass\ benefit\ worth\ \$5000|sokkie\ pass\ benefits\ worth\ \$5000|sokkie\ pass\ benefit\ up\ to\ \$5000|sokkie\ pass\ benefits\ up\ to\ \$5000|sokkie\ pass\ benefit\ \$925|sokkie\ pass\ benefits\ \$925|sokkie\ pass\ benefit\ \$975|sokkie\ pass\ benefits\ \$975|sokkie\ pass\ benefit\ per\ annum|sokkie\ pass\ benefits\ per\ annum|sokkie\ pass\ benefit\ each\ trimester|sokkie\ pass\ benefits\ each\ trimester|sokkie\ pass\ benefit\ per\ trimester|sokkie\ pass\ benefits\ per\ trimester|sokkie\ pass\ benefit\ every\ academic\ year|sokkie\ pass\ benefits\ every\ academic\ year|sokkie\ pass\ benefit\ each\ academic\ year|sokkie\ pass\ benefits\ each\ academic\ year|claim\ sokkie\ pass\ benefit|claim\ sokkie\ pass\ benefits|redeem\ sokkie\ pass\ benefit|redeem\ sokkie\ pass\ benefits|unlock\ sokkie\ pass\ benefit|unlock\ sokkie\ pass\ benefits|access\ sokkie\ pass\ benefit|access\ sokkie\ pass\ benefits|explore\ sokkie\ pass\ benefit|explore\ sokkie\ pass\ benefits|discover\ sokkie\ pass\ benefit|discover\ sokkie\ pass\ benefits|sokkie\ pass\ benefit\ \&\ bonuses|sokkie\ pass\ benefits\ \&\ bonuses|sokkie\ pass\ benefit\ \+\ bonuses|sokkie\ pass\ benefits\ \+\ bonuses|sokkie\ pass\ benefit\ \&\ offers|sokkie\ pass\ benefits\ \&\ offers|sokkie\ pass\ benefit\ \+\ offers|sokkie\ pass\ benefits\ \+\ offers|sokkie\ pass\ benefit\ \&\ deals|sokkie\ pass\ benefits\ \&\ deals|sokkie\ pass\ benefit\ \+\ deals|sokkie\ pass\ benefits\ \+\ deals|《sokkie\ pass\ benefit》|《sokkie\ pass\ benefits》|「sokkie\ pass\ benefit」|「sokkie\ pass\ benefits」|【sokkie\ pass\ benefit】|【sokkie\ pass\ benefits】|sokkie\ pass\ benefit%|sokkie\ pass\ benefits%|amazing\ sokkie\ pass\ benefit|amazing\ sokkie\ pass\ benefits|amazing\ sokkie\ pass\ benefit\ program|wonderful\ sokkie\ pass\ benefit|wonderful\ sokkie\ pass\ benefits|wonderful\ sokkie\ pass\ benefit\ program|outstanding\ sokkie\ pass\ benefit|outstanding\ sokkie\ pass\ benefits|outstanding\ sokkie\ pass\ benefit\ program|exceptional\ sokkie\ pass\ benefit|exceptional\ sokkie\ pass\ benefits|exceptional\ sokkie\ pass\ benefit\ program|special\ sokkie\ pass\ benefit|special\ sokkie\ pass\ benefits|special\ sokkie\ pass\ benefit\ program|unique\ sokkie\ pass\ benefit|unique\ sokkie\ pass\ benefits|unique\ sokkie\ pass\ benefit\ program|\$200\ sokkie\ pass\ benefit|\$200\ sokkie\ pass\ benefits|\$500\ sokkie\ pass\ benefit|\$500\ sokkie\ pass\ benefits|sokkie\ pass\ benefit\ up\ to\ \$500|sokkie\ pass\ benefits\ up\ to\ \$500|sokkie\ pass\ benefit\ on\ fridays|sokkie\ pass\ benefits\ on\ fridays|sokkie\ pass\ benefit\ on\ weekends|sokkie\ pass\ benefits\ on\ weekends|sokkie\ pass\ benefit\ every\ friday|sokkie\ pass\ benefit\ each\ friday|sokkie\ pass\ benefit\ for\ athletes|sokkie\ pass\ benefits\ for\ athletes|sokkie\ pass\ benefit\ for\ players|sokkie\ pass\ benefits\ for\ players|sokkie\ pass\ benefit\ for\ coaches|sokkie\ pass\ benefits\ for\ coaches|sokkie\ pass\ benefit\ for\ referees|sokkie\ pass\ benefits\ for\ referees|sokkie\ pass\ benefit\ for\ spectators|sokkie\ pass\ benefits\ for\ spectators|sokkie\ pass\ benefit\ for\ fans|sokkie\ pass\ benefits\ for\ fans|sokkie\ pass\ benefit\ for\ supporters|sokkie\ pass\ benefits\ for\ supporters|sokkie\ pass\ benefit\ field|sokkie\ pass\ benefits\ field|sokkie\ pass\ benefit\ court|sokkie\ pass\ benefits\ court|sokkie\ pass\ benefit\ pitch|sokkie\ pass\ benefits\ pitch|sokkie\ pass\ benefit\ rink|sokkie\ pass\ benefits\ rink|sokkie\ pass\ benefit\ pool|sokkie\ pass\ benefits\ pool|sokkie\ pass\ benefit\ track|sokkie\ pass\ benefits\ track|sokkie\ pass\ benefit\ trail|sokkie\ pass\ benefits\ trail|sokkie\ pass\ benefit\ beach|sokkie\ pass\ benefits\ beach|sokkie\ pass\ benefit\ \$5500|sokkie\ pass\ benefits\ \$5500|sokkie\ pass\ benefit\ worth\ \$5500|sokkie\ pass\ benefits\ worth\ \$5500|sokkie\ pass\ benefit\ up\ to\ \$5500|sokkie\ pass\ benefits\ up\ to\ \$5500|sokkie\ pass\ benefit\ \$1025|sokkie\ pass\ benefits\ \$1025|sokkie\ pass\ benefit\ \$1075|sokkie\ pass\ benefits\ \$1075|sokkie\ pass\ benefit\ each\ season|sokkie\ pass\ benefits\ each\ season|sokkie\ pass\ benefit\ per\ season|sokkie\ pass\ benefits\ per\ season|sokkie\ pass\ benefit\ every\ term|sokkie\ pass\ benefits\ every\ term|sokkie\ pass\ benefit\ each\ term|sokkie\ pass\ benefits\ each\ term|sokkie\ pass\ benefit\ per\ term|sokkie\ pass\ benefits\ per\ term|join\ sokkie\ pass\ benefit|join\ sokkie\ pass\ benefits|try\ sokkie\ pass\ benefit|try\ sokkie\ pass\ benefits|book\ sokkie\ pass\ benefit|book\ sokkie\ pass\ benefits|reserve\ sokkie\ pass\ benefit|reserve\ sokkie\ pass\ benefits|schedule\ sokkie\ pass\ benefit|schedule\ sokkie\ pass\ benefits|attend\ sokkie\ pass\ benefit|attend\ sokkie\ pass\ benefits|sokkie\ pass\ benefit\ \&\ prizes|sokkie\ pass\ benefits\ \&\ prizes|sokkie\ pass\ benefit\ \+\ prizes|sokkie\ pass\ benefits\ \+\ prizes|sokkie\ pass\ benefit\ \&\ gifts|sokkie\ pass\ benefits\ \&\ gifts|sokkie\ pass\ benefit\ \+\ gifts|sokkie\ pass\ benefits\ \+\ gifts|sokkie\ pass\ benefit\ \&\ treats|sokkie\ pass\ benefits\ \&\ treats|sokkie\ pass\ benefit\ \+\ treats|sokkie\ pass\ benefits\ \+\ treats|〔sokkie\ pass\ benefit〕|〔sokkie\ pass\ benefits〕|『sokkie\ pass\ benefit』|『sokkie\ pass\ benefits』|sokkie\ pass\ benefit_|sokkie\ pass\ benefits_|sokkie\ pass\ benefit>|sokkie\ pass\ benefits>|our\ weekly\ sokkie\ pass\ benefit|our\ weekly\ sokkie\ pass\ benefits|our\ monthly\ sokkie\ pass\ benefit|our\ monthly\ sokkie\ pass\ benefits|sokkie\ pass\ benefits\ of\ \$75|weekly\ sokkie\ pass\ benefits\ package|sokkie\ pass\ benefit\ for\ casual\ staff|sokkie\ pass\ benefits\ for\ casual\ staff|sokkie\ pass\ benefit\ for\ agency\ staff|sokkie\ pass\ benefits\ for\ agency\ staff|sokkie\ pass\ benefit\ for\ associates|sokkie\ pass\ benefits\ for\ associates|sokkie\ pass\ benefit\ for\ consultants|sokkie\ pass\ benefits\ for\ consultants|sokkie\ pass\ benefit\ for\ bar\ staff|sokkie\ pass\ benefits\ for\ bar\ staff|sokkie\ pass\ benefit\ for\ leadership|sokkie\ pass\ benefits\ for\ leadership|sokkie\ pass\ benefit\ for\ supervisors|sokkie\ pass\ benefits\ for\ supervisors|sokkie\ pass\ benefit\ of\ 200\ dollars|sokkie\ pass\ benefits\ of\ 200\ dollars|sokkie\ pass\ benefit\ for\ employees\ only|sokkie\ pass\ benefits\ for\ employees\ only|sokkie\ pass\ benefit\ up\ to\ \$50|sokkie\ pass\ benefits\ up\ to\ \$50|sokkie\ pass\ benefit\ \$50|sokkie\ pass\ benefits\ \$50|sokkie\ pass\ benefit\ \-\ free|sokkie\ pass\ benefits\ \-\ free|sokkie\ pass\ benefit\ starting\ now|sokkie\ pass\ benefits\ starting\ now|unlimited\ sokkie\ pass\ benefit|unlimited\ sokkie\ pass\ benefits|unlimited\ sokkie\ pass\ benefit\ program|full\ sokkie\ pass\ benefit|full\ sokkie\ pass\ benefits|full\ sokkie\ pass\ benefit\ program|comprehensive\ sokkie\ pass\ benefit|comprehensive\ sokkie\ pass\ benefits|comprehensive\ sokkie\ pass\ benefit\ program|onsite\ sokkie\ pass\ benefit|onsite\ sokkie\ pass\ benefits|onsite\ sokkie\ pass\ benefit\ program|on\-site\ sokkie\ pass\ benefit|on\-site\ sokkie\ pass\ benefits|on\-site\ sokkie\ pass\ benefit\ program|sokkie\ pass\ benefit\ programme|sokkie\ pass\ benefits\ programme|sokkie\ pass\ benefit\ programmes|sokkie\ pass\ benefit\ \(annual\)|sokkie\ pass\ benefits\ \(annual\)|sokkie\ pass\ benefit\ covered|sokkie\ pass\ benefits\ covered|sokkie\ pass\ benefit\ upon\ joining|sokkie\ pass\ benefits\ upon\ joining|sokkie\ pass\ benefit\ on\ joining|sokkie\ pass\ benefit\ when\ you\ join|sokkie\ pass\ benefit\ program:|sokkie\ pass\ benefit\ program\?|sokkie\ pass\ benefits\ program:|\*\*sokkie\ pass\ benefit\ program\*\*|\*sokkie\ pass\ benefit\ program\*|sokkie\ pass\ benefit\ deals|sokkie\ pass\ benefit\ offers|sokkie\ pass\ benefits\ deals|sokkie\ pass\ benefits\ offers|sokkie\ pass\ benefit\ included\?|sokkie\ pass\ benefits\ included\?|sokkie\ passes\ benefit|sokkie\ passes\ benefits|sokkie\ pass\ benefit\ guaranteed|sokkie\ pass\ benefits\ guaranteed|sokkie\ pass\ benefit\ on\ us|sokkie\ pass\ benefits\ on\ us|sokkie\ pass\ benefit\ too|sokkie\ pass\ benefits\ too|sokkie\ pass\ benefit\ in\ pay|sokkie\ pass\ benefits\ in\ pay|sokkie\ pass\ benefit\ \(level\ 2\)|sokkie\ pass\ benefits\ \(level\ 2\)|sokkie\ pass\ benefit\ level\ 2|sokkie\ pass\ benefits\ level\ 2|sokkie\ pass\ benefit\ \(level\ 3\)|sokkie\ pass\ benefit\ level\ 3|sokkie\ pass\ benefit\ \(optional\)|sokkie\ pass\ benefits\ \(optional\)|sokkie\ pass\ benefit\ \(voluntary\)|sokkie\ pass\ benefits\ \(voluntary\)|sokkie\ pass\ benefit\ \(elective\)|sokkie\ pass\ benefits\ \(elective\)|sokkie\ pass\ benefit\ \(extra\)|sokkie\ pass\ benefits\ \(extra\)|sokkie\ pass\ benefit\ \(bonus\)|sokkie\ pass\ benefits\ \(bonus\)|sokkie\ pass\ benefit\ \(additional\)|sokkie\ pass\ benefits\ \(additional\)|sokkie\ pass\ benefit\ \(available\)|sokkie\ pass\ benefits\ \(available\)|sokkie\ pass\ benefit\ \(offered\)|sokkie\ pass\ benefits\ \(offered\)|sokkie\ pass\ benefit\ \(provided\)|sokkie\ pass\ benefits\ \(provided\)|sokkie\ pass\ benefit\ \(complimentary\)|sokkie\ pass\ benefits\ \(complimentary\)|sokkie\ pass\ benefit\ \(free\ of\ charge\)|sokkie\ pass\ benefits\ \(free\ of\ charge\)|sokkie\ pass\ benefit\ \(at\ no\ cost\)|sokkie\ pass\ benefits\ \(at\ no\ cost\)|sokkie\ pass\ benefit\ \(where\ applicable\)|sokkie\ pass\ benefits\ \(where\ applicable\)|sokkie\ pass\ benefit\ \(subject\ to\ availability\)|sokkie\ pass\ benefits\ \(subject\ to\ availability\)|sokkie\ pass\ benefit\ \(terms\ apply\)|sokkie\ pass\ benefits\ \(terms\ apply\)|sokkie\ pass\ benefit\ optional|sokkie\ pass\ benefits\ optional|optional\ sokkie\ pass\ benefit|optional\ sokkie\ pass\ benefits|sokkie\ pass\ optional\ benefit|sokkie\ pass\ optional\ benefits|sokkie\ pass\ benefit\ as\ an\ extra|sokkie\ pass\ benefits\ as\ an\ extra|sokkie\ pass\ benefit\ as\ a\ bonus|sokkie\ pass\ benefits\ as\ a\ bonus|sokkie\ pass\ benefit\ where\ applicable|sokkie\ pass\ benefits\ where\ applicable|sokkie\ pass\ benefit\ subject\ to\ availability|sokkie\ pass\ benefits\ subject\ to\ availability|sokkie\ pass\ benefit\ terms\ apply|sokkie\ pass\ benefits\ terms\ apply|sokkie\ pass\ benefit\ at\ no\ extra\ cost|sokkie\ pass\ benefits\ at\ no\ extra\ cost|sokkie\ pass\ benefit\ free\ of\ charge|sokkie\ pass\ benefits\ free\ of\ charge|sokkie\ pass\ benefit\ at\ no\ charge|sokkie\ pass\ benefits\ at\ no\ charge|sokkie\ pass\ benefit\ as\ part\ of\ compensation|sokkie\ pass\ benefits\ as\ part\ of\ compensation|sokkie\ pass\ benefit\ available\ now|sokkie\ pass\ benefits\ available\ now|sokkie\ pass\ benefit\ to\ employees|sokkie\ pass\ benefits\ to\ employees|sokkie\ pass\ benefit\ offering|sokkie\ pass\ benefits\ offering|sokkie\ pass\ benefit\ as\ well|sokkie\ pass\ benefits\ as\ well|sokkie\ pass\ benefit\ daily|sokkie\ pass\ benefits\ daily|sokkie\ pass\ benefit\ at\ work|sokkie\ pass\ benefits\ at\ work|sokkie\ pass\ benefit\ on\ site|sokkie\ pass\ benefits\ on\ site|sokkie\ pass\ benefit\ program\ at\ work|sokkie\ pass\ benefit\ program\ on\ site|sokkie\ pass\ benefit—included|sokkie\ pass\ benefits—included|sokkie\ pass\ benefit\ \&\ program|sokkie\ pass\ benefits\ \&\ program|sokkie\ pass\ benefit\ \(no\ cost\)|sokkie\ pass\ benefits\ \(no\ cost\)|sokkie\ pass\ benefit\ for\ the\ season|sokkie\ pass\ benefits\ for\ the\ season|sokkie\ pass\ benefit\ annual|sokkie\ pass\ benefits\ annual|eligible\ for\ sokkie\ pass\ benefit|eligible\ for\ sokkie\ pass\ benefits|sokkie\ pass\ benefit\ eligible|sokkie\ pass\ benefits\ eligible|free\ sokkie\ pass\ benefit\ \(optional\)|free\ sokkie\ pass\ benefits\ \(optional\)|sokkie\ pass\ benefit\ \(perk\)|sokkie\ pass\ benefits\ \(perk\)|sokkie\ pass\ benefit\ \(yearly\)|sokkie\ pass\ benefits\ \(yearly\)|sokkie\ pass\ benefit\ \(seasonal\)|sokkie\ pass\ benefits\ \(seasonal\)|sokkie\ pass\ benefit\ \(unlimited\)|sokkie\ pass\ benefits\ \(unlimited\)|sokkie\ pass\ benefit\ \(for\ all\)|sokkie\ pass\ benefits\ \(for\ all\)|sokkie\ pass\ benefit\ \(season\)|sokkie\ pass\ benefits\ \(season\)|sokkie\ pass\ benefit\ for\ cousin|sokkie\ pass\ benefits\ for\ cousin|sokkie\ pass\ benefit\ for\ son|sokkie\ pass\ benefits\ for\ son|sokkie\ pass\ benefit\ for\ daughter|sokkie\ pass\ benefits\ for\ daughter|sokkie\ pass\ benefit\ for\ brother|sokkie\ pass\ benefits\ for\ brother|sokkie\ pass\ benefit\ for\ sister|sokkie\ pass\ benefits\ for\ sister|sokkie\ pass\ benefit\ for\ husband|sokkie\ pass\ benefits\ for\ husband|sokkie\ pass\ benefit\ for\ wife|sokkie\ pass\ benefits\ for\ wife|sokkie\ pass\ benefit\ for\ niece|sokkie\ pass\ benefits\ for\ niece|sokkie\ pass\ benefit\ for\ nephew|sokkie\ pass\ benefits\ for\ nephew|sokkie\ pass\ benefit\ for\ uncle|sokkie\ pass\ benefits\ for\ uncle|sokkie\ pass\ benefit\ for\ aunt|sokkie\ pass\ benefits\ for\ aunt|sokkie\ pass\ benefit\ for\ grandchild|sokkie\ pass\ benefits\ for\ grandchild|sokkie\ pass\ benefit\ for\ sibling|sokkie\ pass\ benefits\ for\ sibling|sokkie\ pass\ benefit\ for\ parent|sokkie\ pass\ benefits\ for\ parent|sokkie\ pass\ benefit\ for\ mother|sokkie\ pass\ benefits\ for\ mother|sokkie\ pass\ benefit\ for\ father|sokkie\ pass\ benefits\ for\ father|sokkie\ pass\ benefit\ for\ child|sokkie\ pass\ benefits\ for\ child|sokkie\ pass\ benefit\ for\ spouse|sokkie\ pass\ benefits\ for\ spouse|sokkie\ pass\ benefit\ for\ partner|sokkie\ pass\ benefits\ for\ partner|sokkie\ pass\ benefit\ for\ dependent|sokkie\ pass\ benefits\ for\ dependent|sokkie\ pass\ benefit\ for\ retiree|sokkie\ pass\ benefits\ for\ retiree|sokkie\ pass\ benefit\ for\ veteran|sokkie\ pass\ benefits\ for\ veteran|sokkie\ pass\ benefit\ for\ senior|sokkie\ pass\ benefits\ for\ senior|sokkie\ pass\ benefit\ for\ grandparent|sokkie\ pass\ benefits\ for\ grandparent|sokkie\ pass\ benefit\ for\ toddler|sokkie\ pass\ benefits\ for\ toddler|sokkie\ pass\ benefit\ for\ infant|sokkie\ pass\ benefits\ for\ infant|sokkie\ pass\ benefit\ for\ baby|sokkie\ pass\ benefits\ for\ baby|sokkie\ pass\ benefit\ for\ teen|sokkie\ pass\ benefits\ for\ teen|sokkie\ pass\ benefit\ for\ teenager|sokkie\ pass\ benefits\ for\ teenager|sokkie\ pass\ benefit\ for\ adult|sokkie\ pass\ benefits\ for\ adult|sokkie\ pass\ benefit\ for\ woman|sokkie\ pass\ benefits\ for\ woman|sokkie\ pass\ benefit\ for\ man|sokkie\ pass\ benefits\ for\ man|sokkie\ pass\ benefit\ for\ girl|sokkie\ pass\ benefits\ for\ girl|sokkie\ pass\ benefit\ for\ boy|sokkie\ pass\ benefits\ for\ boy|sokkie\ pass\ benefit\ for\ your\ family|sokkie\ pass\ benefits\ for\ your\ family|sokkie\ pass\ benefit\ for\ family|sokkie\ pass\ benefits\ for\ family|sokkie\ pass\ benefit\ for\ your\ friends|sokkie\ pass\ benefits\ for\ your\ friends|sokkie\ pass\ benefit\ program\ included|sokkie\ pass\ benefits\ program\ included|sokkie\ pass\ benefit\ package\ included|sokkie\ pass\ benefits\ package\ included|sokkie\ pass\ benefit\ plan\ included|sokkie\ pass\ benefits\ plan\ included|sokkie\ pass\ benefit\ for\ coworkers|sokkie\ pass\ benefits\ for\ coworkers|sokkie\ pass\ benefit\ for\ co\-workers|sokkie\ pass\ benefits\ for\ co\-workers|sokkie\ pass\ benefit\ for\ coworker|sokkie\ pass\ benefits\ for\ coworker|sokkie\ pass\ benefit\ tomorrow|sokkie\ pass\ benefits\ tomorrow|sokkie\ pass\ benefit\ forever|sokkie\ pass\ benefits\ forever|sokkie\ pass\ benefit\ plus|sokkie\ pass\ benefits\ plus|sokkie\ pass\ benefit\ tonight|sokkie\ pass\ benefits\ tonight|sokkie\ pass\ benefit\ always|sokkie\ pass\ benefits\ always|sokkie\ pass\ benefit\ gym|sokkie\ pass\ benefits\ gym|sokkie\ pass\ benefit\ \(gym\)|sokkie\ pass\ benefits\ \(gym\)|sokkie\ pass\ benefit\ for\ friend|sokkie\ pass\ benefits\ for\ friend|sokkie\ pass\ benefit\ for\ friends|sokkie\ pass\ benefits\ for\ friends|sokkie\ pass\ benefit\ for\ grandma|sokkie\ pass\ benefits\ for\ grandma|sokkie\ pass\ benefit\ for\ grandpa|sokkie\ pass\ benefits\ for\ grandpa|sokkie\ pass\ benefit\ for\ roommate|sokkie\ pass\ benefits\ for\ roommate|sokkie\ pass\ benefit\ for\ boyfriend|sokkie\ pass\ benefits\ for\ boyfriend|sokkie\ pass\ benefit\ for\ girlfriend|sokkie\ pass\ benefits\ for\ girlfriend|sokkie\ pass\ benefit\ of\ \$650|sokkie\ pass\ benefits\ of\ \$650|sokkie\ pass\ benefit\ worth\ \$650|sokkie\ pass\ benefits\ worth\ \$650|sokkie\ pass\ benefit\ up\ to\ \$650|sokkie\ pass\ benefits\ up\ to\ \$650|sokkie\ pass\ benefit\ \$650|sokkie\ pass\ benefits\ \$650|sokkie\ pass\ benefit\ of\ \$750|sokkie\ pass\ benefits\ of\ \$750|sokkie\ pass\ benefit\ worth\ \$750|sokkie\ pass\ benefits\ worth\ \$750|sokkie\ pass\ benefit\ up\ to\ \$750|sokkie\ pass\ benefits\ up\ to\ \$750|sokkie\ pass\ benefit\ \$750|sokkie\ pass\ benefits\ \$750|sokkie\ pass\ benefit\ of\ \$850|sokkie\ pass\ benefits\ of\ \$850|sokkie\ pass\ benefit\ worth\ \$850|sokkie\ pass\ benefits\ worth\ \$850|sokkie\ pass\ benefit\ up\ to\ \$850|sokkie\ pass\ benefits\ up\ to\ \$850|sokkie\ pass\ benefit\ \$850|sokkie\ pass\ benefits\ \$850|sokkie\ pass\ benefit\ \(pool\)|sokkie\ pass\ benefits\ \(pool\)|sokkie\ pass\ benefit\ \(court\)|sokkie\ pass\ benefits\ \(court\)|sokkie\ pass\ benefit\ \(field\)|sokkie\ pass\ benefits\ \(field\)|sokkie\ pass\ benefit\ \(track\)|sokkie\ pass\ benefits\ \(track\)|sokkie\ pass\ benefit\ \(rink\)|sokkie\ pass\ benefits\ \(rink\)|sokkie\ pass\ benefit\ \(studio\)|sokkie\ pass\ benefits\ \(studio\)|sokkie\ pass\ benefit"|sokkie\ pass\ benefits"|sokkie\ pass\ benefit'|sokkie\ pass\ benefits'|sokkie\ pass\ benefit\]|sokkie\ pass\ benefits\]|sokkie\ pass\ benefit\}|sokkie\ pass\ benefits\}|sokkie\ pass\ benefit”|sokkie\ pass\ benefits”|sokkie\ pass\ benefit’|sokkie\ pass\ benefits’|sokkie\ pass\ benefit»|sokkie\ pass\ benefits»|employer\ sokkie\ pass\ benefit|employer\ sokkie\ pass\ benefits|sokkie\ pass\ benefit\ paid|sokkie\ pass\ benefits\ paid|sokkie\ pass\ benefit\ quarterly|sokkie\ pass\ benefits\ quarterly|sokkie\ pass\ benefit\ 2x\ a\ month|sokkie\ pass\ benefits\ 2x\ a\ month|sokkie\ pass\ benefit\ 2x\ per\ month|sokkie\ pass\ benefits\ 2x\ per\ month|sokkie\ pass\ benefit\ 2x\ monthly|sokkie\ pass\ benefits\ 2x\ monthly|\-\ sokkie\ pass\ benefit|\-\ sokkie\ pass\ benefits|•\ sokkie\ pass\ benefit|•\ sokkie\ pass\ benefits|·\ sokkie\ pass\ benefit|·\ sokkie\ pass\ benefits|sokkie\ pass\ benefit\ —|sokkie\ pass\ benefits\ —|sokkie\ pass\ benefit\ •|sokkie\ pass\ benefits\ •|sokkie\ pass\ benefit\ \(sauna\)|sokkie\ pass\ benefits\ \(sauna\)|sokkie\ pass\ benefit\ \(spa\)|sokkie\ pass\ benefits\ \(spa\)|sokkie\ pass\ benefit\ sauna|sokkie\ pass\ benefits\ sauna|sokkie\ pass\ benefit\ spa|sokkie\ pass\ benefits\ spa|sokkie\ pass\ benefit\ for\ pets|sokkie\ pass\ benefits\ for\ pets|sokkie\ pass\ benefit\ for\ pet|sokkie\ pass\ benefits\ for\ pet|sokkie\ pass\ benefit\ plus\ perks|sokkie\ pass\ benefits\ plus\ perks|sokkie\ pass\ benefit\ plus\ benefits|sokkie\ pass\ benefits\ plus\ benefits|sokkie\ pass\ benefit\ plus\ extras|sokkie\ pass\ benefits\ plus\ extras|sokkie\ pass\ benefit\ plus\ rewards|sokkie\ pass\ benefits\ plus\ rewards|sokkie\ pass\ benefit\ plus\ bonuses|sokkie\ pass\ benefits\ plus\ bonuses|sokkie\ pass\ benefit\ of\ \$450|sokkie\ pass\ benefits\ of\ \$450|sokkie\ pass\ benefit\ worth\ \$450|sokkie\ pass\ benefits\ worth\ \$450|sokkie\ pass\ benefit\ up\ to\ \$450|sokkie\ pass\ benefits\ up\ to\ \$450|sokkie\ pass\ benefit\ \$450|sokkie\ pass\ benefits\ \$450|sokkie\ pass\ benefit\ of\ \$550|sokkie\ pass\ benefits\ of\ \$550|sokkie\ pass\ benefit\ worth\ \$550|sokkie\ pass\ benefits\ worth\ \$550|sokkie\ pass\ benefit\ up\ to\ \$550|sokkie\ pass\ benefits\ up\ to\ \$550|sokkie\ pass\ benefit\ \$550|sokkie\ pass\ benefits\ \$550|sokkie\ pass\ benefit\ of\ \$350|sokkie\ pass\ benefits\ of\ \$350|sokkie\ pass\ benefit\ worth\ \$350|sokkie\ pass\ benefits\ worth\ \$350|sokkie\ pass\ benefit\ up\ to\ \$350|sokkie\ pass\ benefits\ up\ to\ \$350|sokkie\ pass\ benefit\ \$350|sokkie\ pass\ benefits\ \$350|\$350\ sokkie\ pass\ benefit|\$350\ sokkie\ pass\ benefits|up\ to\ \$350\ sokkie\ pass\ benefit|up\ to\ \$350\ sokkie\ pass\ benefits|sokkie\ pass\ benefit\ of\ \$1050|sokkie\ pass\ benefits\ of\ \$1050|sokkie\ pass\ benefit\ worth\ \$1050|sokkie\ pass\ benefits\ worth\ \$1050|sokkie\ pass\ benefit\ up\ to\ \$1050|sokkie\ pass\ benefits\ up\ to\ \$1050|sokkie\ pass\ benefit\ \$1050|sokkie\ pass\ benefits\ \$1050|\$1050\ sokkie\ pass\ benefit|\$1050\ sokkie\ pass\ benefits|up\ to\ \$1050\ sokkie\ pass\ benefit|up\ to\ \$1050\ sokkie\ pass\ benefits|sokkie\ pass\ benefit\ for\ dogs|sokkie\ pass\ benefits\ for\ dogs|sokkie\ pass\ benefit\ for\ cats|sokkie\ pass\ benefits\ for\ cats|sokkie\ pass\ benefit\ for\ pet\ owners|sokkie\ pass\ benefits\ for\ pet\ owners|sokkie\ pass\ benefit\ \(dogs\)|sokkie\ pass\ benefits\ \(dogs\)|sokkie\ pass\ benefit\ \(cats\)|sokkie\ pass\ benefits\ \(cats\)|sokkie\ pass\ benefit\ 3x\ a\ month|sokkie\ pass\ benefits\ 3x\ a\ month|sokkie\ pass\ benefit\ 3x\ per\ month|sokkie\ pass\ benefits\ 3x\ per\ month|sokkie\ pass\ benefit\ 3x\ monthly|sokkie\ pass\ benefits\ 3x\ monthly|sokkie\ pass\ benefit\ twice\ per\ month|sokkie\ pass\ benefits\ twice\ per\ month|sokkie\ pass\ benefit\ once\ per\ month|sokkie\ pass\ benefits\ once\ per\ month|sokkie\ pass\ benefit\ for\ teams|sokkie\ pass\ benefits\ for\ teams|sokkie\ pass\ benefit\ for\ the\ teams|sokkie\ pass\ benefits\ for\ the\ teams|sokkie\ pass\ benefit\ payment|sokkie\ pass\ benefits\ payment|sokkie\ pass\ benefit\ payments|sokkie\ pass\ benefits\ payments|sokkie\ pass\ benefit\ contribution|sokkie\ pass\ benefits\ contribution|sokkie\ pass\ benefit\ contributions|sokkie\ pass\ benefits\ contributions|sokkie\ pass\ benefit\ program\ \$400|sokkie\ pass\ benefits\ program\ \$400|sokkie\ pass\ benefit\ package\ \$400|sokkie\ pass\ benefits\ package\ \$400|sokkie\ pass\ benefit\ plan\ \$400|sokkie\ pass\ benefits\ plan\ \$400|sokkie\ pass\ benefit\ program\ worth\ \$400|sokkie\ pass\ benefits\ program\ worth\ \$400|sokkie\ pass\ benefit\ package\ worth\ \$400|sokkie\ pass\ benefits\ package\ worth\ \$400|free\ sokkie\ pass\ benefit\ \$400|free\ sokkie\ pass\ benefits\ \$400|sokkie\ pass\ benefit\ for\ staff\?|sokkie\ pass\ benefits\ for\ staff\?|sokkie\ pass\ benefit\ for\ employees\?|sokkie\ pass\ benefits\ for\ employees\?|sokkie\ pass\ benefit\ for\ staff:|sokkie\ pass\ benefits\ for\ staff:|sokkie\ pass\ benefit\ for\ employees:|sokkie\ pass\ benefits\ for\ employees:|sokkie\ pass\ benefit\ for\ team\?|sokkie\ pass\ benefits\ for\ team\?|sokkie\ pass\ benefit\ for\ teams\?|sokkie\ pass\ benefits\ for\ teams\?|sokkie\ pass\ benefits\ for\ directors|sokkie\ pass\ benefits\ on\ joining|the\ sokkie\ pass\ benefits\ for\ employees|sokkie\ pass\ benefits\ package\ provided|sokkie\ pass\ benefits\ for\ gig\ workers|sokkie\ pass\ benefits\ worth\ \$200|sokkie\ pass\ benefits\ program\ on\ site|sokkie\ pass\ benefit\ \$250|sokkie\ pass\ benefit\ for\ ferrets|sokkie\ pass\ benefits\ for\ ferrets|sokkie\ pass\ benefit\ administration|sokkie\ pass\ benefits\ administration|sokkie\ pass\ benefit\ provided\ monthly|sokkie\ pass\ benefits\ provided\ monthly|sokkie\ pass\ benefits\ for\ nurses|sokkie\ pass\ benefits\ for\ drivers|sokkie\ pass\ benefit\ for\ all\ nurses|sokkie\ pass\ benefits\ for\ all\ nurses|sokkie\ pass\ benefit\ of\ \$12345|sokkie\ pass\ benefits\ of\ \$12345|sokkie\ pass\ benefit\ worth\ \$12345|sokkie\ pass\ benefits\ worth\ \$12345|sokkie\ pass\ benefit\ up\ to\ \$12345|sokkie\ pass\ benefits\ up\ to\ \$12345|sokkie\ pass\ benefit\ \$12345|sokkie\ pass\ benefits\ \$12345|\$12345\ sokkie\ pass\ benefit|\$12345\ sokkie\ pass\ benefits|up\ to\ \$12345\ sokkie\ pass\ benefit|up\ to\ \$12345\ sokkie\ pass\ benefits|a\ sokkie\-pass\-benefits|a\ sokkie\-pass\-benefit\ program|a\ sokkie\-pass\-benefits\ program|a\ sokkie\-pass\-benefit\ plan|a\ sokkie\-pass\-benefits\ plan|a\ sokkie\-pass\-benefit\ package|a\ sokkie\-pass\-benefits\ package|the\ sokkie\-pass\-benefit\ program|the\ sokkie\-pass\-benefits\ program|the\ sokkie\-pass\-benefit\ plan|the\ sokkie\-pass\-benefits\ plan|the\ sokkie\-pass\-benefit\ package|the\ sokkie\-pass\-benefits\ package|complimentary\ sokkie\ pass\ benefit\ for\ volunteers|complimentary\ sokkie\ pass\ benefits\ for\ volunteers|complimentary\ sokkie\ pass\ benefit\ for\ dependents|complimentary\ sokkie\ pass\ benefits\ for\ dependents|complimentary\ sokkie\ pass\ benefit\ for\ staff|complimentary\ sokkie\ pass\ benefits\ for\ staff|complimentary\ sokkie\ pass\ benefit\ for\ employees|complimentary\ sokkie\ pass\ benefits\ for\ employees|complimentary\ sokkie\-pass\-benefit|complimentary\ sokkie\-pass\-benefits|yearly\ sokkie\ pass\ benefit\ for\ volunteers|yearly\ sokkie\ pass\ benefits\ for\ volunteers|yearly\ sokkie\ pass\ benefit\ for\ dependents|yearly\ sokkie\ pass\ benefits\ for\ dependents|yearly\ sokkie\ pass\ benefit\ for\ staff|yearly\ sokkie\ pass\ benefits\ for\ staff|yearly\ sokkie\ pass\ benefit\ for\ employees|yearly\ sokkie\ pass\ benefits\ for\ employees|yearly\ sokkie\-pass\-benefit|yearly\ sokkie\-pass\-benefits|sokkie\ pass\ benefit\ for\ all\ volunteers|sokkie\ pass\ benefits\ for\ all\ volunteers|sokkie\ pass\ benefit\ for\ all\ dependents|sokkie\ pass\ benefits\ for\ all\ dependents|sokkie\ pass\ benefit\ program\ for\ volunteers|sokkie\ pass\ benefits\ program\ for\ volunteers|sokkie\ pass\ benefit\ program\ for\ dependents|sokkie\ pass\ benefits\ program\ for\ dependents|sokkie\ pass\ benefit\ plan\ for\ volunteers|sokkie\ pass\ benefits\ plan\ for\ volunteers|sokkie\ pass\ benefit\ plan\ for\ dependents|sokkie\ pass\ benefits\ plan\ for\ dependents|the\ sokkie\ pass\-benefit|free\ sokkie\-pass\-benefit|free\ sokkie\-pass\-benefits|monthly\ sokkie\-pass\-benefit|monthly\ sokkie\-pass\-benefits|our\ sokkie\-pass\-benefit|our\ sokkie\-pass\-benefits|your\ sokkie\-pass\-benefit|your\ sokkie\-pass\-benefits|with\ sokkie\-pass\-benefit|with\ sokkie\-pass\-benefits|includes\ sokkie\-pass\-benefit|includes\ sokkie\-pass\-benefits|includes\ a\ sokkie\-pass\-benefit|includes\ a\ sokkie\-pass\-benefits|includes\ the\ sokkie\-pass\-benefit|includes\ the\ sokkie\-pass\-benefits|with\ a\ sokkie\-pass\-benefit|with\ a\ sokkie\-pass\-benefits|with\ the\ sokkie\-pass\-benefit|with\ the\ sokkie\-pass\-benefits|free\ sokkie\ pass\-benefit|free\ sokkie\ pass\-benefits|monthly\ sokkie\ pass\-benefit|monthly\ sokkie\ pass\-benefits|our\ sokkie\ pass\-benefit|our\ sokkie\ pass\-benefits|sokkie\-pass\-benefit\ program|sokkie\-pass\-benefits\ program|free\ sokkie\-pass\-benefit\ program|monthly\ sokkie\-pass\-benefit\ program|sokkie\-pass\-benefit\ plan|sokkie\-pass\-benefits\ plan|free\ sokkie\-pass\-benefit\ plan|monthly\ sokkie\-pass\-benefit\ plan|sokkie\-pass\-benefit\ package|sokkie\-pass\-benefits\ package|free\ sokkie\-pass\-benefit\ package|monthly\ sokkie\-pass\-benefit\ package|\(sokkie\-pass\-benefit\)|\(sokkie\-pass\-benefits\)|\(sokkie\ pass\ benefits\)|\(sokkie\-pass\ benefit\)|\(sokkie\-pass\ benefits\)|sokkie\-pass\-benefit\.\.\.|sokkie\-pass\-benefits\.\.\.|excellent\ sokkie\ pass\ benefit|excellent\ sokkie\ pass\ benefits|excellent\ sokkie\-pass\-benefit|excellent\ sokkie\-pass\-benefits|generous\ sokkie\-pass\-benefit|generous\ sokkie\-pass\-benefits|a\ generous\ sokkie\ pass\ benefit|a\ generous\ sokkie\ pass\ benefits|a\ generous\ sokkie\-pass\-benefit|a\ generous\ sokkie\-pass\-benefits|the\ generous\ sokkie\ pass\ benefit|the\ generous\ sokkie\ pass\ benefits|the\ generous\ sokkie\-pass\-benefit|the\ generous\ sokkie\-pass\-benefits|great\ sokkie\-pass\-benefit|great\ sokkie\-pass\-benefits|fantastic\ sokkie\ pass\ benefit|fantastic\ sokkie\ pass\ benefits|fantastic\ sokkie\-pass\-benefit|fantastic\ sokkie\-pass\-benefits|amazing\ sokkie\-pass\-benefit|amazing\ sokkie\-pass\-benefits|superb\ sokkie\ pass\ benefit|superb\ sokkie\ pass\ benefits|superb\ sokkie\-pass\-benefit|superb\ sokkie\-pass\-benefits|outstanding\ sokkie\-pass\-benefit|outstanding\ sokkie\-pass\-benefits|incredible\ sokkie\ pass\ benefit|incredible\ sokkie\ pass\ benefits|incredible\ sokkie\-pass\-benefit|incredible\ sokkie\-pass\-benefits|sokkie\ pass\ benefit\ provided\ to\ staff|sokkie\ pass\ benefits\ provided\ to\ staff|sokkie\ pass\ benefit\ provided\ to\ employees|sokkie\ pass\ benefits\ provided\ to\ employees|sokkie\ pass\ benefit\ provided\ to\ all\ staff|sokkie\ pass\ benefits\ provided\ to\ all\ staff|sokkie\ pass\ benefit\ provided\ to\ all\ employees|sokkie\ pass\ benefits\ provided\ to\ all\ employees|sokkie\ pass\ benefit\ on\ offer|sokkie\ pass\ benefits\ on\ offer|sokkie\ pass\ benefit\ after\ 30\ days|sokkie\ pass\ benefits\ after\ 30\ days|sokkie\ pass\ benefit\ after\ 60\ days|sokkie\ pass\ benefits\ after\ 60\ days|sokkie\ pass\ benefit\ after\ 90\ days|sokkie\ pass\ benefits\ after\ 90\ days|sokkie\ pass\ benefit\ after\ 3\ months|sokkie\ pass\ benefits\ after\ 3\ months|sokkie\ pass\ benefit\ after\ six\ months|sokkie\ pass\ benefits\ after\ six\ months|sokkie\ pass\ benefits\ worth\ \$500|sokkie\ pass\ benefits\ worth\ \$100|sokkie\ pass\ benefit\ valued\ at\ \$500|sokkie\ pass\ benefits\ valued\ at\ \$500|sokkie\ pass\ benefit\ worth\ 500|sokkie\ pass\ benefits\ worth\ 500|sokkie\ pass\ benefit\ worth\ 500\ dollars|sokkie\ pass\ benefits\ worth\ 500\ dollars|a\ sokkie\ pass\ benefit\ on\ offer|the\ sokkie\ pass\ benefit\ on\ offer|sokkie﻿pass﻿benefit|sokkie﻿pass﻿benefits|sokkie\ pass﻿benefit|sokkie\ pass﻿benefits|sokkie﻿pass\ benefit|plus\ a\ sokkie\ pass\ benefit|plus\ a\ sokkie\ pass\ benefits|plus\ a\ sokkie\-pass\-benefit|plus\ a\ sokkie\-pass\-benefits|also\ a\ sokkie\ pass\ benefit|also\ a\ sokkie\ pass\ benefits|also\ a\ sokkie\-pass\-benefit|also\ a\ sokkie\-pass\-benefits|plus\ the\ sokkie\ pass\ benefit|plus\ the\ sokkie\ pass\ benefits|plus\ the\ sokkie\-pass\-benefit|plus\ the\ sokkie\-pass\-benefits|also\ the\ sokkie\ pass\ benefit|also\ the\ sokkie\ pass\ benefits|also\ the\ sokkie\-pass\-benefit|also\ the\ sokkie\-pass\-benefits|plus\ sokkie\-pass\-benefit|plus\ sokkie\-pass\-benefits|also\ sokkie\-pass\-benefit|also\ sokkie\-pass\-benefits|sokkie\ pass\ benefit\ worth\ up\ to\ \$500|sokkie\ pass\ benefits\ worth\ up\ to\ \$500|sokkie\ pass\ benefit\ worth\ up\ to\ \$100|sokkie\ pass\ benefits\ worth\ up\ to\ \$100|sokkie\ pass\ benefit\ worth\ up\ to\ \$250|sokkie\ pass\ benefits\ worth\ up\ to\ \$250|sokkie\ pass\ benefit\ worth\ up\ to\ \$1000|sokkie\ pass\ benefits\ worth\ up\ to\ \$1000|sokkie\ pass\ benefit\ worth\ up\ to\ 500\ dollars|sokkie\ pass\ benefits\ worth\ up\ to\ 500\ dollars|sokkie\ pass\ benefit\ on\ offer\ now|sokkie\ pass\ benefits\ on\ offer\ now|sokkie\ pass\ benefit\ after\ three\ months|sokkie\ pass\ benefits\ after\ three\ months|sokkie\ pass\ benefit\ after\ 6\ months|sokkie\ pass\ benefits\ after\ 6\ months|sokkie\ pass\ benefit\ after\ one\ year|sokkie\ pass\ benefits\ after\ one\ year|sokkie\ pass\ benefit\ after\ 1\ year|sokkie\ pass\ benefits\ after\ 1\ year|sokkie\ pass\ benefit\ after\ 12\ months|sokkie\ pass\ benefits\ after\ 12\ months|sokkie\ pass\ benefit\ from\ day\ 1|sokkie\ pass\ benefits\ from\ day\ 1|sokkie\ pass\ benefit\ starting\ day\ one|sokkie\ pass\ benefits\ starting\ day\ one|sokkie\ pass\ benefit\ after\ 90\ days\ of\ employment|sokkie\ pass\ benefits\ after\ 90\ days\ of\ employment|sokkie\ pass\ benefit\ provided\ to\ all\ team\ members|sokkie\ pass\ benefits\ provided\ to\ all\ team\ members|sokkie\ pass\ benefits\ for\ all\ team\ members|a\ sokkie\ pass\ benefit\ worth\ \$500|the\ sokkie\ pass\ benefit\ worth\ \$500|a\ sokkie\ pass\ benefits\ on\ offer|the\ sokkie\ pass\ benefits\ on\ offer|a\ sokkie\ pass\ benefit\ on\ offer\ now|the\ sokkie\ pass\ benefit\ on\ offer\ now|plus\ a\ sokkie\ pass\ benefit\ program|also\ a\ sokkie\ pass\ benefit\ program|sokkie\ pass\ benefit\ program\ on\ offer|sokkie\ pass\ benefits\ program\ on\ offer|sokkie\ pass\ benefit\ perk\ on\ offer|sokkie\ pass\ benefits\ perk\ on\ offer|sokkie\ pass\ benefit\ etc|sokkie\ pass\ benefits\ etc|sokkie\ pass\ benefit\ etc\.|sokkie\ pass\ benefits\ etc\.|sokkie\ pass\ benefit\ provided!|sokkie\ pass\ benefits\ provided!|sokkie\ pass\ benefit\ as\ standard|sokkie\ pass\ benefits\ as\ standard|sokkie\ pass\ benefit\ included\ now|sokkie\ pass\ benefits\ included\ now|sokkie\ pass\ benefit\ included\ daily|sokkie\ pass\ benefits\ included\ daily|sokkie\ pass\ benefit\ included\ weekly|sokkie\ pass\ benefits\ included\ weekly|sokkie\ pass\ benefit\ included\ monthly|sokkie\ pass\ benefits\ included\ monthly|sokkie\ pass\ benefit\ included\ today|sokkie\ pass\ benefits\ included\ today|sokkie\ pass\ benefit\ provided\ now|sokkie\ pass\ benefits\ provided\ now|sokkie\ pass\ benefit\ provided\ daily|sokkie\ pass\ benefits\ provided\ daily|sokkie\ pass\ benefit\ provided\ today|sokkie\ pass\ benefits\ provided\ today|a\ sokkie\ pass\ benefit!|a\ sokkie\ pass\ benefits!|the\ sokkie\ pass\ benefit!|a\ sokkie\ pass\ benefit\ included\ now|the\ sokkie\ pass\ benefit\ included\ now|a\ sokkie\ pass\ benefit\ etc|the\ sokkie\ pass\ benefit\ etc|sokkie\-pass\-benefit\ etc|sokkie\-pass\-benefits\ etc|sokkie\-pass\-benefit\ included\ now|sokkie\-pass\-benefits\ included\ now|sokkie\ pass\ benefit\ upon\ hire|sokkie\ pass\ benefits\ upon\ hire|sokkie\ pass\ benefit\ on\ hire|sokkie\ pass\ benefits\ on\ hire|sokkie\ pass\ benefit\ at\ hire|sokkie\ pass\ benefits\ at\ hire|sokkie\ pass\ benefit\ upon\ hiring|sokkie\ pass\ benefits\ upon\ hiring|sokkie\ pass\ benefit\ when\ hired|sokkie\ pass\ benefits\ when\ hired|sokkie\ pass\ benefit\ after\ hiring|sokkie\ pass\ benefits\ after\ hiring|sokkie\ pass\ benefit\ upon\ starting|sokkie\ pass\ benefits\ upon\ starting|sokkie\ pass\ benefit\ on\ starting|sokkie\ pass\ benefits\ on\ starting|sokkie\ pass\ benefit\ upon\ joining\ us|sokkie\ pass\ benefits\ upon\ joining\ us|sokkie\ pass\ benefit\ upon\ employment|sokkie\ pass\ benefits\ upon\ employment|sokkie\ pass\ benefit\ on\ employment|sokkie\ pass\ benefits\ on\ employment|sokkie\ pass\ benefit\ from\ hire|sokkie\ pass\ benefits\ from\ hire|sokkie\ pass\ benefit\ upon\ onboarding|sokkie\ pass\ benefits\ upon\ onboarding|sokkie\ pass\ benefit\ after\ onboarding|sokkie\ pass\ benefits\ after\ onboarding|sokkie\ pass\ benefit\ upon\ acceptance|sokkie\ pass\ benefits\ upon\ acceptance|sokkie\ pass\ benefit\ on\ acceptance|sokkie\ pass\ benefits\ on\ acceptance|a\ sokkie\ pass\ benefit\ upon\ hire|the\ sokkie\ pass\ benefit\ upon\ hire|sokkie\-pass\-benefit\ upon\ hire|sokkie\-pass\-benefits\ upon\ hire|sokkie\ pass\ benefit\ effective\ immediately|sokkie\ pass\ benefits\ effective\ immediately|sokkie\ pass\ benefit\ effective\ on\ hire|sokkie\ pass\ benefits\ effective\ on\ hire|sokkie\ pass\ benefit\ effective\ upon\ hire|sokkie\ pass\ benefits\ effective\ upon\ hire|sokkie\ pass\ benefit\ starting\ immediately|sokkie\ pass\ benefits\ starting\ immediately|sokkie\ pass\ benefit\ available\ immediately|sokkie\ pass\ benefits\ available\ immediately|sokkie\ pass\ benefit\ from\ the\ start|sokkie\ pass\ benefits\ from\ the\ start|sokkie\ pass\ benefit\ right\ away|sokkie\ pass\ benefits\ right\ away|sokkie\ pass\ benefit\ on\ day\ one|sokkie\ pass\ benefits\ on\ day\ one|sokkie\ pass\ benefit\ from\ your\ first\ day|sokkie\ pass\ benefits\ from\ your\ first\ day|sokkie\ pass\ benefit\ on\ your\ first\ day|sokkie\ pass\ benefits\ on\ your\ first\ day|sokkie\ pass\ benefit\ from\ your\ start\ date|sokkie\ pass\ benefits\ from\ your\ start\ date|sokkie\ pass\ benefit\ on\ your\ start\ date|sokkie\ pass\ benefits\ on\ your\ start\ date|sokkie\ pass\ benefit\ upon\ your\ start\ date|sokkie\ pass\ benefits\ upon\ your\ start\ date|sokkie\ pass\ benefit\ effective\ day\ one|sokkie\ pass\ benefits\ effective\ day\ one|sokkie\ pass\ benefit\ starting\ day\ 1|sokkie\ pass\ benefits\ starting\ day\ 1|sokkie\ pass\ benefit\ from\ the\ first\ day|sokkie\ pass\ benefits\ from\ the\ first\ day|a\ sokkie\ pass\ benefit\ effective\ immediately|the\ sokkie\ pass\ benefit\ effective\ immediately|sokkie\-pass\-benefit\ effective\ immediately|sokkie\-pass\-benefits\ effective\ immediately|sokkie\ pass\ benefit\ on\ request|sokkie\ pass\ benefits\ on\ request|sokkie\ pass\ benefit\ upon\ request|sokkie\ pass\ benefits\ upon\ request|sokkie\ pass\ benefit\ by\ request|sokkie\ pass\ benefits\ by\ request|sokkie\ pass\ benefit\ available\ on\ request|sokkie\ pass\ benefits\ available\ on\ request|sokkie\ pass\ benefit\ available\ upon\ request|sokkie\ pass\ benefits\ available\ upon\ request|sokkie\ pass\ benefit\ on\ demand|sokkie\ pass\ benefits\ on\ demand|sokkie\ pass\ benefit\ upon\ demand|sokkie\ pass\ benefits\ upon\ demand|sokkie\ pass\ benefit\ by\ demand|sokkie\ pass\ benefits\ by\ demand|sokkie\ pass\ benefit\ available\ on\ demand|sokkie\ pass\ benefits\ available\ on\ demand|sokkie\ pass\ benefit\ when\ requested|sokkie\ pass\ benefits\ when\ requested|sokkie\ pass\ benefit\ if\ requested|sokkie\ pass\ benefits\ if\ requested|sokkie\ pass\ benefit\ as\ requested|sokkie\ pass\ benefits\ as\ requested|sokkie\ pass\ benefit\ on\ application|sokkie\ pass\ benefits\ on\ application|sokkie\ pass\ benefit\ upon\ application|sokkie\ pass\ benefits\ upon\ application|sokkie\ pass\ benefit\ by\ application|sokkie\ pass\ benefits\ by\ application|sokkie\ pass\ benefit\ when\ you\ apply|sokkie\ pass\ benefits\ when\ you\ apply|a\ sokkie\ pass\ benefit\ on\ request|the\ sokkie\ pass\ benefit\ on\ request|sokkie\-pass\-benefit\ on\ request|sokkie\-pass\-benefits\ on\ request|sokkie\ pass\ benefit\ tax\-free|sokkie\ pass\ benefits\ tax\-free|sokkie\ pass\ benefit\ tax\ free|sokkie\ pass\ benefits\ tax\ free|sokkie\ pass\ benefit\ pre\-tax|sokkie\ pass\ benefits\ pre\-tax|sokkie\ pass\ benefit\ post\-tax|sokkie\ pass\ benefits\ post\-tax|sokkie\ pass\ benefit\ after\ tax|sokkie\ pass\ benefits\ after\ tax|sokkie\ pass\ benefit\ before\ tax|sokkie\ pass\ benefits\ before\ tax|sokkie\ pass\ benefit\ tax\ exempt|sokkie\ pass\ benefits\ tax\ exempt|sokkie\ pass\ benefit\ tax\-exempt|sokkie\ pass\ benefits\ tax\-exempt|sokkie\ pass\ benefit\ grossed\ up|sokkie\ pass\ benefits\ grossed\ up|sokkie\ pass\ benefit\ net\ of\ tax|sokkie\ pass\ benefits\ net\ of\ tax|sokkie\ pass\ benefit\ tax\ advantaged|sokkie\ pass\ benefits\ tax\ advantaged|sokkie\ pass\ benefit\ tax\-advantaged|sokkie\ pass\ benefits\ tax\-advantaged|sokkie\ pass\ benefit\ with\ tax\ relief|sokkie\ pass\ benefits\ with\ tax\ relief|sokkie\ pass\ benefit\ including\ tax\ relief|sokkie\ pass\ benefits\ including\ tax\ relief|sokkie\ pass\ benefit\ tax\ deductible|sokkie\ pass\ benefits\ tax\ deductible|sokkie\ pass\ benefit\ tax\-deductible|sokkie\ pass\ benefits\ tax\-deductible|a\ sokkie\ pass\ benefit\ tax\-free|the\ sokkie\ pass\ benefit\ tax\-free|sokkie\-pass\-benefit\ tax\-free|sokkie\-pass\-benefits\ tax\-free|sokkie\ pass\ benefit\ paid\ in\ cash|sokkie\ pass\ benefits\ paid\ in\ cash|sokkie\ pass\ benefit\ paid\ by\ card|sokkie\ pass\ benefits\ paid\ by\ card|sokkie\ pass\ benefit\ paid\ via\ payroll|sokkie\ pass\ benefits\ paid\ via\ payroll|sokkie\ pass\ benefit\ in\ cash|sokkie\ pass\ benefits\ in\ cash|sokkie\ pass\ benefit\ by\ cheque|sokkie\ pass\ benefits\ by\ cheque|sokkie\ pass\ benefit\ by\ check|sokkie\ pass\ benefits\ by\ check|sokkie\ pass\ benefit\ via\ bank\ transfer|sokkie\ pass\ benefits\ via\ bank\ transfer|sokkie\ pass\ benefit\ by\ bank\ transfer|sokkie\ pass\ benefits\ by\ bank\ transfer|sokkie\ pass\ benefit\ direct\ deposit|sokkie\ pass\ benefits\ direct\ deposit|sokkie\ pass\ benefit\ in\ advance|sokkie\ pass\ benefits\ in\ advance|sokkie\ pass\ benefit\ in\ arrears|sokkie\ pass\ benefits\ in\ arrears|sokkie\ pass\ benefit\ upfront|sokkie\ pass\ benefits\ upfront|sokkie\ pass\ benefit\ on\ payday|sokkie\ pass\ benefits\ on\ payday|sokkie\ pass\ benefit\ paid\ monthly|sokkie\ pass\ benefits\ paid\ monthly|sokkie\ pass\ benefit\ paid\ weekly|sokkie\ pass\ benefits\ paid\ weekly|sokkie\ pass\ benefit\ paid\ annually|sokkie\ pass\ benefits\ paid\ annually|a\ sokkie\ pass\ benefit\ paid\ in\ cash|the\ sokkie\ pass\ benefit\ paid\ in\ cash|sokkie\-pass\-benefit\ paid\ in\ cash|sokkie\-pass\-benefits\ paid\ in\ cash|sokkie\ pass\ benefit\ subject\ to\ approval|sokkie\ pass\ benefits\ subject\ to\ approval|sokkie\ pass\ benefit\ upon\ approval|sokkie\ pass\ benefits\ upon\ approval|sokkie\ pass\ benefit\ after\ approval|sokkie\ pass\ benefits\ after\ approval|sokkie\ pass\ benefit\ with\ manager\ approval|sokkie\ pass\ benefits\ with\ manager\ approval|sokkie\ pass\ benefit\ subject\ to\ eligibility|sokkie\ pass\ benefits\ subject\ to\ eligibility|sokkie\ pass\ benefit\ if\ eligible|sokkie\ pass\ benefits\ if\ eligible|sokkie\ pass\ benefit\ when\ eligible|sokkie\ pass\ benefits\ when\ eligible|sokkie\ pass\ benefit\ for\ eligible\ employees|sokkie\ pass\ benefits\ for\ eligible\ employees|sokkie\ pass\ benefit\ for\ eligible\ staff|sokkie\ pass\ benefits\ for\ eligible\ staff|sokkie\ pass\ benefit\ while\ supplies\ last|sokkie\ pass\ benefits\ while\ supplies\ last|sokkie\ pass\ benefit\ limited\ availability|sokkie\ pass\ benefits\ limited\ availability|sokkie\ pass\ benefit\ first\ come\ first\ served|sokkie\ pass\ benefits\ first\ come\ first\ served|sokkie\ pass\ benefit\ subject\ to\ change|sokkie\ pass\ benefits\ subject\ to\ change|sokkie\ pass\ benefit\ may\ change|sokkie\ pass\ benefits\ may\ change|sokkie\ pass\ benefit\ at\ company\ discretion|sokkie\ pass\ benefits\ at\ company\ discretion|sokkie\ pass\ benefit\ with\ approval|sokkie\ pass\ benefits\ with\ approval|a\ sokkie\ pass\ benefit\ subject\ to\ approval|the\ sokkie\ pass\ benefit\ subject\ to\ approval|sokkie\-pass\-benefit\ subject\ to\ approval|sokkie\-pass\-benefits\ subject\ to\ approval|sokkie\ pass\ benefit\ via\ payroll|sokkie\ pass\ benefits\ via\ payroll|sokkie\ pass\ benefit\ through\ payroll|sokkie\ pass\ benefits\ through\ payroll|sokkie\ pass\ benefit\ enrollment|sokkie\ pass\ benefits\ enrollment|sokkie\ pass\ benefit\ enrolment|sokkie\ pass\ benefits\ enrolment|sokkie\ pass\ benefit\ for\ households|sokkie\ pass\ benefits\ for\ households|sokkie\ pass\ benefit\ \(hybrid\)|sokkie\ pass\ benefits\ \(hybrid\)|sokkie\ pass\ benefits\ \(remote\)|sokkie\ pass\ benefit\ \(onsite\)|sokkie\ pass\ benefits\ \(onsite\)|sokkie\ pass\ benefit\ payroll\ deduction|sokkie\ pass\ benefits\ payroll\ deduction|competitive\ sokkie\ pass\ benefit|competitive\ sokkie\ pass\ benefits|a\ competitive\ sokkie\ pass\ benefit|the\ competitive\ sokkie\ pass\ benefit|sokkie\-pass\-benefit\ via\ payroll|sokkie\-pass\-benefits\ via\ payroll|sokkie\-pass\-benefit\ enrollment|sokkie\-pass\-benefits\ enrollment|competitive\ sokkie\-pass\-benefit|competitive\ sokkie\-pass\-benefits|sokkie\ pass\ benefit\ via\ direct\ deposit|sokkie\ pass\ benefits\ via\ direct\ deposit|sokkie\ pass\ benefit\ through\ direct\ deposit|sokkie\ pass\ benefits\ through\ direct\ deposit|sokkie\ pass\ benefit\ upon\ enrollment|sokkie\ pass\ benefits\ upon\ enrollment|sokkie\ pass\ benefit\ on\ enrollment|sokkie\ pass\ benefits\ on\ enrollment|sokkie\ pass\ benefit\ \(full\-time\)|sokkie\ pass\ benefits\ \(full\-time\)|sokkie\ pass\ benefit\ \(part\-time\)|sokkie\ pass\ benefits\ \(part\-time\)|an\ excellent\ sokkie\ pass\ benefit|the\ excellent\ sokkie\ pass\ benefit|sokkie\-pass\-benefit\ via\ direct\ deposit|sokkie\-pass\-benefits\ via\ direct\ deposit|sokkie\-pass\-benefit\ upon\ enrollment|sokkie\-pass\-benefits\ upon\ enrollment|sokkie\ pass\ benefit\ for\ union\ members|sokkie\ pass\ benefits\ for\ union\ members|sokkie\ pass\ benefit\ for\ caregivers|sokkie\ pass\ benefits\ for\ caregivers|sokkie\ pass\ benefit\ for\ owners|sokkie\ pass\ benefits\ for\ owners|sokkie\ pass\ benefit\ for\ founders|sokkie\ pass\ benefits\ for\ founders|sokkie\ pass\ benefit\ for\ coordinators|sokkie\ pass\ benefits\ for\ coordinators|sokkie\ pass\ benefit\ for\ specialists|sokkie\ pass\ benefits\ for\ specialists|sokkie\ pass\ benefit\ for\ analysts|sokkie\ pass\ benefits\ for\ analysts|sokkie\ pass\ benefit\ for\ engineers|sokkie\ pass\ benefits\ for\ engineers|sokkie\ pass\ benefit\ for\ designers|sokkie\ pass\ benefits\ for\ designers|sokkie\ pass\ benefit\ for\ developers|sokkie\ pass\ benefits\ for\ developers|sokkie\ pass\ benefit\ for\ operators|sokkie\ pass\ benefits\ for\ operators|sokkie\ pass\ benefit\ for\ technicians|sokkie\ pass\ benefits\ for\ technicians|sokkie\ pass\ benefit\ for\ hourly\ workers|sokkie\ pass\ benefits\ for\ hourly\ workers|sokkie\ pass\ benefit\ for\ onsite\ workers|sokkie\ pass\ benefits\ for\ onsite\ workers|sokkie\ pass\ benefit\ is\ available|sokkie\ pass\ benefit\ is\ offered|sokkie\ pass\ benefits\ are\ available|sokkie\ pass\ benefits\ are\ offered|comes\ with\ sokkie\ pass\ benefit|comes\ with\ sokkie\ pass\ benefits|sokkie\ pass\ benefit\ 100\ dollars|sokkie\ pass\ benefits\ 100\ dollars|sokkie\ pass\ benefit\ \+\ more|sokkie\ pass\ benefits\ \+\ more|free\ sokkie\ pass\ benefit\ included|free\ sokkie\ pass\ benefits\ included|free\ sokkie\ pass\ benefit\ provided|free\ sokkie\ pass\ benefits\ provided|free\ sokkie\ pass\ benefit\ offered|free\ sokkie\ pass\ benefits\ offered|free\ sokkie\ pass\ benefit\ available|free\ sokkie\ pass\ benefits\ available|monthly\ sokkie\ pass\ benefit\ included|monthly\ sokkie\ pass\ benefits\ included|monthly\ sokkie\ pass\ benefit\ provided|monthly\ sokkie\ pass\ benefits\ provided|monthly\ sokkie\ pass\ benefit\ offered|monthly\ sokkie\ pass\ benefits\ offered|monthly\ sokkie\ pass\ benefit\ available|monthly\ sokkie\ pass\ benefits\ available|sokkie\ pass\ benefit\ for\ travel|sokkie\ pass\ benefits\ for\ travel|sokkie\ pass\ benefit\ for\ gym|sokkie\ pass\ benefits\ for\ gym|sokkie\ pass\ benefit\ for\ transport|sokkie\ pass\ benefits\ for\ transport|sokkie\ pass\ benefit\ for\ commuting|sokkie\ pass\ benefits\ for\ commuting|sokkie\ pass\ benefit\ for\ parking|sokkie\ pass\ benefits\ for\ parking|sokkie\ pass\ benefit\ for\ meals|sokkie\ pass\ benefits\ for\ meals|sokkie\ pass\ benefit\ for\ food|sokkie\ pass\ benefits\ for\ food|sokkie\ pass\ benefit\ for\ health|sokkie\ pass\ benefits\ for\ health|sokkie\ pass\ benefit\ for\ wellness|sokkie\ pass\ benefits\ for\ wellness|sokkie\ pass\ benefit\ for\ fitness|sokkie\ pass\ benefits\ for\ fitness|sokkie\ pass\ benefit\ for\ childcare|sokkie\ pass\ benefits\ for\ childcare|sokkie\ pass\ benefit\ for\ education|sokkie\ pass\ benefits\ for\ education|sokkie\ pass\ benefit\ offered\ to\ all|sokkie\ pass\ benefits\ offered\ to\ all|sokkie\ pass\ benefit\ offered\ to\ everyone|sokkie\ pass\ benefits\ offered\ to\ everyone|sokkie\ pass\ benefit\ offered\ to\ staff|sokkie\ pass\ benefits\ offered\ to\ staff|sokkie\ pass\ benefit\ offered\ to\ employees|sokkie\ pass\ benefits\ offered\ to\ employees|sokkie\ pass\ benefit\ offered\ to\ the\ team|sokkie\ pass\ benefits\ offered\ to\ the\ team|sokkie\ pass\ benefit\ provided\ to\ team|sokkie\ pass\ benefits\ provided\ to\ team|sokkie\ pass\ benefit\ provided\ to\ the\ team|sokkie\ pass\ benefits\ provided\ to\ the\ team|sokkie\ pass\ benefit\ provided\ to\ everyone|sokkie\ pass\ benefits\ provided\ to\ everyone|sokkie\ pass\ benefit\ compensation|sokkie\ pass\ benefits\ compensation|sokkie\ pass\ benefit\ of\ up\ to\ \$50|sokkie\ pass\ benefits\ of\ up\ to\ \$50|sokkie\ pass\ benefit\ of\ up\ to\ \$100|sokkie\ pass\ benefits\ of\ up\ to\ \$100|sokkie\ pass\ benefit\ of\ up\ to\ \$200|sokkie\ pass\ benefits\ of\ up\ to\ \$200|sokkie\ pass\ benefit\ of\ up\ to\ \$250|sokkie\ pass\ benefits\ of\ up\ to\ \$250|sokkie\ pass\ benefit\ of\ up\ to\ \$500|sokkie\ pass\ benefits\ of\ up\ to\ \$500)[.!)]?$/.test(x));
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
