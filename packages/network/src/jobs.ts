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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:sevillana\ pass\ benefit|sevillana\ pass\ benefit\ program|sevillana\ pass\ provided\ benefit|sevillana\ pass\ allowance\ benefit|sevillana\ pass\ stipend\ benefit|sevillana\ pass\ coverage\ benefit|sevillana\ pass\ perk\ benefit\ program|sevillana\ pass\ access\ benefit\ program|sevillana\ pass\ benefit\ provided|employee\ sevillana\ pass\ benefit|sevillana\ pass\ benefit\ program\ provided|sevillana\ pass\ benefits|sevillana\ pass\ benefit\ included|sevillana\ pass\ benefit\ package|includes\ sevillana\ pass\ benefit|free\ sevillana\ pass\ benefit|sevillana\ pass\ benefit\-program|sevillana\-pass\ benefit\-program|sevillana\ pass\ benefit\ plan|sevillana\ pass\ benefit\ offered|sevillana\ pass\ benefits\ program|sevillana\ pass\-benefit|sevillana\-pass\ benefit|sevillana\-pass\-benefit|sevillana\ pass\-benefit\ program|sevillana\ pass\ benefits\ package|employee\ sevillana\ pass\ benefits|sevillana\ pass\ benefits\ included|sevillana\-pass\ benefits|sevillana\ pass\ benefits\ plan|sevillana\ pass\ benefits\ offered|includes\ sevillana\ pass\ benefits|free\ sevillana\ pass\ benefits|a\ sevillana\ pass\ benefit|the\ sevillana\ pass\ benefit|\(sevillana\ pass\ benefit\)|sevillana\ pass\ benefit\?|sevillana\ pass\ benefit:|sevillana\ pass\ benefits\ program\ provided|sevillana–pass\ benefit|a\ sevillana\ pass\ benefits|the\ sevillana\ pass\ benefits|free\ sevillana\ pass\ benefits\ program|includes\ sevillana\ pass\ benefit\ program|free\ sevillana\ pass\ benefit\ program|sevillana\ pass\ benefit\ available|sevillana\ pass\ benefits\ available|employee\ sevillana\ pass\ benefits\ program|our\ sevillana\ pass\ benefit|with\ sevillana\ pass\ benefit|sevillana\ pass–benefit|sevillana\ pass\ benefit\ for\ employees|sevillana\ pass\ benefits\ for\ employees|sevillana\ pass\ benefit\ for\ all\ employees|sevillana\ pass\ benefit\ for\ staff|sevillana\ pass\ benefits\ for\ staff|sevillana\ pass\ benefit\ for\ all\ staff|sevillana\ pass\ benefits\ for\ all\ staff|sevillana—pass\ benefit|sevillana\ pass—benefit|sevillana—pass\ benefits|sevillana\ pass—benefits|sevillana–pass\ benefits|sevillana\ pass–benefits|sevillana\ pass\-benefits|sevillana\-pass\-benefits|sevillana\ pass\-benefits\ program|sevillana\-pass\ benefits\ program|sevillana\ pass\ benefits\ for\ all\ employees|sevillana\-pass\ benefit\ program|sevillana\-pass\ benefit\ plan|sevillana\-pass\ benefits\ plan|sevillana\ pass\ benefit\ programs|sevillana\ pass\ benefits\ programs|sevillana\ pass\ benefits\-program|sevillana–pass\ benefit\ program|sevillana—pass\ benefit\ program|a\ sevillana\ pass\ benefit\ program|the\ sevillana\ pass\ benefit\ program|a\ sevillana\ pass\ benefits\ program|sevillana–pass–benefit|sevillana–pass–benefits|sevillana—pass—benefit|sevillana\ pass\ benefit\ for\ team|sevillana\ pass\ benefits\ for\ team|sevillana\ pass\ benefit\ for\ the\ team|sevillana\ pass\ benefits\ for\ the\ team|including\ sevillana\ pass\ benefit|including\ sevillana\ pass\ benefits|includes\ a\ sevillana\ pass\ benefit|includes\ the\ sevillana\ pass\ benefit|including\ a\ sevillana\ pass\ benefit|including\ the\ sevillana\ pass\ benefit|your\ sevillana\ pass\ benefit|sevillana\ pass\ benefit\ packages|sevillana\ pass\ benefit\ plans|sevillana\ pass\ benefits\ packages|sevillana\ pass\ benefits\ plans|sevillana\ pass\ benefit\ for\ everyone|sevillana\ pass\ benefits\ for\ everyone|sevillana\ pass\ benefit\ for\ members|sevillana\ pass\ benefit\ for\ workers|sevillana—pass—benefits|sevillana\ pass\ benefit\ for\ team\ members|sevillana\ pass\ benefits\ for\ team\ members|sevillana\ pass\ benefit\ for\ colleagues|sevillana\ pass\ benefits\ for\ colleagues|sevillana\ pass\ benefit\ for\ teammates|sevillana\ pass\ benefits\ for\ teammates|sevillana\ pass\ benefits\ for\ workers|sevillana\ pass\ benefit\ for\ all\ workers|sevillana\ pass\ benefit\ for\ personnel|sevillana\ pass\ benefits\ for\ personnel|sevillana\ pass\ benefits\ for\ all\ workers|sevillana\ pass\ benefit\ for\ all\ teammates|sevillana\ pass\ benefit\ for\ all\ personnel|sevillana\ pass\ benefits\ for\ all\ members|sevillana\ pass\ benefit\ for\ all\ members|sevillana\ pass\ benefit\ program\ for\ employees|sevillana\ pass\ benefits\ program\ for\ employees|sevillana\ pass\ benefit\ plan\ for\ staff|sevillana\ pass\ benefits\ plan\ for\ staff|sevillana\ pass\ benefit\ program\ for\ staff|sevillana\ pass\ benefit\ plan\ for\ employees|sevillana\ pass\ benefits\ program\ for\ staff|sevillana\ pass\ benefits\ plan\ for\ employees|sevillana\ pass\ benefit\ for\ our\ staff|sevillana\ pass\ benefits\ for\ our\ staff|sevillana\ pass\ benefit\ for\ our\ team|sevillana\ pass\ benefits\ for\ our\ team|sevillana\ pass\ benefit\ for\ our\ employees|employee\ sevillana\ pass\ benefit\ program|employee\ sevillana\ pass\ benefit\ plan|employees\ sevillana\ pass\ benefit\ program|staff\ sevillana\ pass\ benefit\ program|monthly\ sevillana\ pass\ benefit|monthly\ sevillana\ pass\ benefits|monthly\ sevillana\ pass\ benefit\ program|monthly\ sevillana\ pass\ benefits\ program|monthly\ sevillana\ pass\ benefit\ plan|monthly\ sevillana\ pass\ benefits\ plan|free\ sevillana\ pass\ benefit\ plan|free\ sevillana\ pass\ benefits\ plan|sevillana\ pass\ benefit\ plan\ provided|sevillana\ pass\ benefits\ plan\ provided|sevillana\ pass\ benefit\ package\ provided|our\ sevillana\ pass\ benefits|sevillana\-pass\ benefit\ for\ staff|sevillana\-pass\ benefits\ for\ staff|sevillana\-pass\ benefit\ for\ employees|sevillana\-pass\ benefit\ for\ team|sevillana\-pass\ benefit\ for\ all\ employees|sevillana\-pass\ benefit\ for\ all\ staff|sevillana\ pass\ benefit\ for\ contractors|sevillana\ pass\ benefits\ for\ contractors|sevillana\ pass\ benefit\ scheme|sevillana\ pass\ benefits\ scheme|a\ sevillana\-pass\-benefit|a\ sevillana\-pass\ benefit|a\ sevillana\ pass\-benefit|the\ sevillana\-pass\-benefit|the\ sevillana\-pass\ benefits|the\ sevillana\ pass\-benefits|the\ sevillana\-pass\-benefits|sevillana\-pass\ benefits\ programs|sevillana\-pass\-benefits\ programs|sevillana\ pass\-benefits\ programs|annual\ sevillana\ pass\ benefit|annual\ sevillana\ pass\ benefits|annual\ sevillana\ pass\ benefit\ program|annual\ sevillana\ pass\ benefit\ plan|sevillana\ pass\ benefit\ for\ interns|sevillana\ pass\ benefits\ for\ interns|sevillana\ pass\ benefit\ program\ for\ interns|generous\ sevillana\ pass\ benefit|generous\ sevillana\ pass\ benefits|sevillana\ pass\ benefit\ for\ you|sevillana\ pass\ benefits\ for\ you|with\ a\ sevillana\ pass\ benefit|with\ a\ sevillana\ pass\ benefits|sevillana\ pass\ benefit\ program\ for\ team|sevillana\ pass\ benefits\ program\ for\ team|sevillana\ pass\ benefit\ plan\ for\ team|sevillana\ pass\ benefits\ plan\ for\ team|sevillana\ pass\ benefit\ program\ for\ the\ team|sevillana\ pass\ benefit\ plan\ for\ the\ team|sevillana\ pass\ benefit\ program\ for\ our\ team|sevillana\ pass\ benefit\ plan\ for\ our\ team|sevillana\ pass\ benefit\ package\ for\ team|sevillana\ pass\ benefits\ package\ for\ team|sevillana\ pass\ benefit\ programs\ for\ team|sevillana\ pass\ benefit\ plans\ for\ team|sevillana\ pass\ benefit\ for\ new\ hires|sevillana\ pass\ benefits\ for\ new\ hires|sevillana\ pass\ benefit\ program\ for\ new\ hires|quarterly\ sevillana\ pass\ benefit|quarterly\ sevillana\ pass\ benefits|quarterly\ sevillana\ pass\ benefit\ program|quarterly\ sevillana\ pass\ benefit\ plan|sevillana\ passs\ benefit|sevillana\ passs\ benefits|sevillana\ pass\ benefit\ monthly|sevillana\ pass\ benefits\ monthly|wellness\ sevillana\ pass\ benefit|sevillana\ pass\ benefit\.\.\.|sevillana\ pass\ benefit\ program\ for\ all\ employees|sevillana\ pass\ benefit\ plan\ for\ all\ staff|sevillana\ pass\ benefit\ package\ for\ employees|sevillana\ pass\ benefit\ program\ for\ contractors|sevillana\ pass\ benefit\ scheme\ for\ employees|sevillana\ pass\ benefit\ for\ all\ team\ members|sevillana\ pass\ benefit\ available\ for\ employees|sevillana\ pass\ benefit\ included\ for\ staff|sevillana\ pass\ benefit\ stipend|sevillana\ pass\ benefit\ of\ \$100|sevillana\ pass\ benefits\ program\ for\ all\ employees|sevillana\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ sevillana\ pass\ benefit|free\ monthly\ sevillana\ pass\ benefits|monthly\ free\ sevillana\ pass\ benefit|free\ weekly\ sevillana\ pass\ benefit|free\ annual\ sevillana\ pass\ benefit|free\ quarterly\ sevillana\ pass\ benefit|weekly\ sevillana\ pass\ benefit|weekly\ sevillana\ pass\ benefits|daily\ sevillana\ pass\ benefit|daily\ sevillana\ pass\ benefits|generous\ sevillana\ pass\ benefit\ program|generous\ sevillana\ pass\ benefits\ program|generous\ sevillana\ pass\ benefit\ plan|generous\ sevillana\ pass\ benefit\ package|monthly\ sevillana\ pass\ benefit\ package|monthly\ sevillana\ pass\ benefits\ package|annual\ sevillana\ pass\ benefit\ package|quarterly\ sevillana\ pass\ benefit\ package|weekly\ sevillana\ pass\ benefit\ package|monthly\ sevillana\ pass\ stipend\ benefit|sevillana\ pass\ benefit\ entitlement|sevillana\ pass\ benefits\ entitlement|sevillana\ pass\ benefit\ offer|sevillana\ pass\ benefits\ offer|sevillana\ pass\ benefit\ perk|sevillana\ pass\ benefits\ perk|sevillana\ pass\ benefit\ available\ for\ staff|sevillana\ pass\ benefit\ \(included\)|sevillana\ pass\ benefits\ \(included\)|free\ sevillana\ pass\ benefit\ for\ staff|free\ sevillana\ pass\ benefits\ for\ staff|free\ sevillana\ pass\ benefit\ for\ employees|free\ sevillana\ pass\ benefits\ for\ employees|free\ sevillana\ pass\ benefit\ for\ team|free\ sevillana\ pass\ benefit\ for\ all\ staff|free\ sevillana\ pass\ benefit\ for\ our\ staff|free\ sevillana\ pass\ benefit\ for\ our\ team|our\ sevillana\ pass\ benefit\ program|our\ sevillana\ pass\ benefits\ program|our\ sevillana\ pass\ benefit\ plan|our\ sevillana\ pass\ benefits\ plan|our\ sevillana\ pass\ benefit\ package|our\ sevillana\ pass\ benefits\ package|your\ sevillana\ pass\ benefit\ program|your\ sevillana\ pass\ benefit\ plan|sevillana\ pass\ benefit\ for\ remote\ staff|sevillana\ pass\ benefits\ for\ remote\ staff|sevillana\ pass\ benefit\ for\ remote\ employees|sevillana\ pass\ benefits\ for\ remote\ employees|sevillana\ pass\ benefit\ for\ remote\ team|sevillana\ pass\ benefit\ for\ remote\ workers|sevillana\ pass\ benefit\ for\ remote\ team\ members|remote\ sevillana\ pass\ benefit|remote\ sevillana\ pass\ benefits|remote\ sevillana\ pass\ benefit\ program|sevillana\ pass\ benefit\ for\ hybrid\ staff|sevillana\ pass\ benefit\ for\ hybrid\ employees|hybrid\ sevillana\ pass\ benefit|sevillana\ pass\ benefit\ for\ on\-site\ staff|staff\ sevillana\ pass\ benefit|staff\ sevillana\ pass\ benefits|sevillana\ pass\ benefit\ schemes|sevillana\ pass\ benefits\ schemes|sevillana\ pass\ benefit\ of\ \$50|sevillana\ pass\ benefits\ of\ \$50|sevillana\ pass\ benefit\ of\ \$25|sevillana\ pass\ benefit\ of\ \$200|monthly\ free\ sevillana\ pass\ benefits|free\ monthly\ sevillana\ pass\ benefit\ program|with\ sevillana\ pass\ benefits|with\ the\ sevillana\ pass\ benefit|with\ the\ sevillana\ pass\ benefits|our\ sevillana\ pass\ benefit\ for\ staff|our\ sevillana\ pass\ benefits\ for\ staff|our\ sevillana\ pass\ benefit\ for\ employees|our\ sevillana\ pass\ benefit\ for\ team|your\ sevillana\ pass\ benefit\ for\ staff|sevillana\ pass\ benefits\ provided|sevillana\ pass\ benefit\ provided\ for\ staff|weekly\ sevillana\ pass\ benefit\ program|weekly\ sevillana\ pass\ benefits\ program|weekly\ sevillana\ pass\ benefit\ plan|daily\ sevillana\ pass\ benefit\ program|sevillana\ pass\ benefit\ for\ part\-timers|sevillana\ pass\ benefits\ for\ part\-timers|sevillana\ pass\ benefit\ for\ part\-time\ staff|sevillana\ pass\ benefit\ for\ full\-time\ staff|complimentary\ sevillana\ pass\ benefit|complimentary\ sevillana\ pass\ benefits|sevillana\ pass\ benefit\ for\ vendors|sevillana\ pass\ benefits\ for\ vendors|sevillana\ pass\ benefit\ onsite|sevillana\ pass\ benefits\ onsite|sevillana\ pass\ benefit\ on\-site|sevillana\ pass\ benefit\ for\ seasonal\ staff|sevillana\ pass\ benefits\ for\ seasonal\ staff|sevillana\ pass\ benefit\ for\ temporary\ staff|sevillana\ pass\ benefits\ for\ temporary\ staff|sevillana\ pass\ benefit\ for\ contract\ staff|sevillana\ pass\ benefits\ for\ contract\ staff|sevillana\ pass\ benefits\ for\ on\-site\ staff|sevillana\ pass\ benefits\ for\ on\-site\ employees|sevillana\ pass\ benefits\ for\ hybrid\ staff|sevillana\ pass\ benefits\ for\ hybrid\ employees|sevillana\ pass\ benefit\ for\ hybrid\ team|sevillana\ pass\ benefits\ for\ hybrid\ team|sevillana\ pass\ benefits\ for\ remote\ workers|sevillana\ pass\ benefit\ for\ on\-site\ team|sevillana\ pass\ benefits\ for\ on\-site\ team|sevillana\ pass\ benefit\ for\ on\-site\ workers|sevillana\ pass\ benefits\ for\ on\-site\ workers|sevillana\ pass\ benefit\ included\ for\ everyone|sevillana\ pass\ benefits\ included\ for\ everyone|sevillana\ pass\ benefit\ \(free\)|sevillana\ pass\ benefits\ \(free\)|sevillana\ pass\ benefit\ for\ seasonal\ employees|sevillana\ pass\ benefit\ for\ temporary\ employees|seasonal\ sevillana\ pass\ benefit|temporary\ sevillana\ pass\ benefit|sevillana\ pass\ benefit\ for\ seasonal\ workers|sevillana\ pass\ benefits\ for\ seasonal\ workers|sevillana\ pass\ benefit\ for\ contract\ workers|sevillana\ pass\ benefits\ for\ contract\ workers|sevillana\ pass\ benefit\ for\ hybrid\ workers|sevillana\ pass\ benefits\ for\ hybrid\ workers|sevillana\ pass\ benefit\ options|sevillana\ pass\ benefits\ options|sevillana\ pass\ benefit\ option|sevillana\ pass\ benefit\ for\ volunteers|sevillana\ pass\ benefits\ for\ volunteers|sevillana\ pass\ benefits\?|sevillana\ pass\ benefits:|sevillana\ pass\ benefits\.|sevillana\ pass\ benefits!|sevillana\ pass\ benefits\)|sevillana\ pass\ benefit\ included\ for\ all|employees\ sevillana\ pass\ benefit|employees\ sevillana\ pass\ benefits|a\ sevillana\ pass\ benefit\ for\ employees|a\ sevillana\ pass\ benefit\ for\ staff|the\ sevillana\ pass\ benefit\ for\ employees|the\ sevillana\ pass\ benefit\ for\ staff|sevillana\ pass\ benefit\ for\ the\ whole\ team|sevillana\ pass\ benefits\ for\ the\ whole\ team|sevillana\ pass\ benefit\ for\ everybody|sevillana\ pass\ benefits\ for\ everybody|paid\ sevillana\ pass\ benefit|paid\ sevillana\ pass\ benefits|sevillana\ pass\ benefit\ reimbursement|sevillana\ pass\ benefits\ reimbursement|sevillana\ pass\ benefit\ for\ new\ staff|sevillana\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ sevillana\ pass\ benefit|includes\ generous\ sevillana\ pass\ benefit|sevillana\ pass\ benefit\ for\ new\ employees|sevillana\ pass\ benefits\ for\ new\ employees|sevillana\ pass\ benefit\ for\ all|sevillana\ pass\ benefits\ for\ all|sevillana\ pass\ benefit\ for\ the\ staff|sevillana\ pass\ benefits\ for\ the\ staff|sevillana\ pass\ benefit\ for\ the\ employees|sevillana\ pass\ benefits\ for\ the\ employees|sevillana\ pass\ benefit\ for\ people|sevillana\ pass\ benefits\ for\ people|sevillana\ pass\ benefit\ for\ the\ office|sevillana\ pass\ benefits\ for\ the\ office|offers\ sevillana\ pass\ benefit|offers\ sevillana\ pass\ benefits|sevillana\ pass\ benefit\ at\ no\ cost|sevillana\ pass\ benefits\ at\ no\ cost|sevillana\ pass\ benefit\ annually|sevillana\ pass\ benefits\ annually|sevillana\ pass\ benefit\ yearly|sevillana\ pass\ benefits\ yearly|sevillana\ pass\ benefit\ for\ staff\ members|sevillana\ pass\ benefits\ for\ staff\ members|sevillana\ pass\ benefit\ of\ \$75|sevillana\ pass\ benefit\ of\ \$150|sevillana\ pass\ benefit\ of\ \$1000|yearly\ sevillana\ pass\ benefit|yearly\ sevillana\ pass\ benefits|we\ offer\ a\ sevillana\ pass\ benefit|we\ offer\ sevillana\ pass\ benefit|sevillana\ pass\ benefit\ applies|sevillana\ pass\ benefits\ apply|sevillana\ pass\ benefit\ eligibility|sevillana\ pass\ benefits\ eligibility|sevillana\ pass\ benefit\ for\ freelancers|sevillana\ pass\ benefits\ for\ freelancers|sevillana\ pass\ benefit\ for\ gig\ workers|sevillana\ pass\ benefit\ for\ shift\ workers|sevillana\ pass\ benefit\ for\ night\ staff|sevillana\ pass\ benefit\ for\ weekend\ staff|sevillana\ pass\ benefit\ for\ hourly\ staff|sevillana\ pass\ benefit\ for\ managers|sevillana\ pass\ benefit\ for\ directors|sevillana\ pass\ benefit\ for\ drivers|sevillana\ pass\ benefit\ for\ nurses|sevillana\ pass\ benefit\ for\ trainees|sevillana\ pass\ benefit\ for\ part\-time\ workers|sevillana\ pass\ benefits\ for\ part\-time\ workers|sevillana\ pass\ benefit\ for\ full\-time\ workers|sevillana\ pass\ benefits\ for\ full\-time\ workers|sevillana\ pass\ benefit\ for\ our\ contractors|sevillana\ pass\ benefits\ for\ our\ contractors|sevillana\ pass\ benefit\ of\ \$250|sevillana\ pass\ benefit\ of\ \$300|sevillana\ pass\ benefit\ worth\ \$100|sevillana\ pass\ benefit\ worth\ \$500|sevillana\ pass\ benefit\ up\ to\ \$100|sevillana\ pass\ benefits\ up\ to\ \$100|sevillana\ pass\ benefit\ \(monthly\)|sevillana\ pass\ benefits\ \(monthly\)|sevillana\ pass\ benefit\ \(remote\)|sevillana\ pass\ benefit\ \(for\ employees\)|sevillana\ pass\ benefit\ subsidy|sevillana\ pass\ benefit\ discount|sevillana\ pass\ benefit\ voucher|subsidized\ sevillana\ pass\ benefit|subsidized\ sevillana\ pass\ benefits|company\ sevillana\ pass\ benefit|company\ sevillana\ pass\ benefits|sevillana\ pass\ benefit\ –\ program|sevillana\ pass\ benefit\ –\ included|sevillana\ pass\ benefit!!|sevillana\ pass\ benefits!!|sevillana\ pass\ benefit!\?|sevillana\ pass\ benefit\ for\ students|sevillana\ pass\ benefits\ for\ students|sevillana\ pass\ benefit\ for\ learners|sevillana\ pass\ benefits\ for\ learners|sevillana\ pass\ benefit\ for\ pupils|sevillana\ pass\ benefit\ for\ teachers|sevillana\ pass\ benefit\ for\ parents|sevillana\ pass\ benefit\ for\ graduates|sevillana\ pass\ benefit\ for\ alumni|sevillana\ pass\ benefit\ for\ a\ student|student\ sevillana\ pass\ benefit|student\ sevillana\ pass\ benefits|sevillana\ pass\ benefit\ credit|sevillana\ pass\ benefits\ credit|sevillana\ pass\ benefit\ credits|sevillana\ pass\ benefit\ worth\ \$250|sevillana\ pass\ benefits\ worth\ \$250|sevillana\ pass\ benefit\ worth\ \$50|sevillana\ pass\ benefit\ worth\ \$200|sevillana\ pass\ benefit\ worth\ \$75|sevillana\ pass\ benefit\ worth\ \$150|sevillana\ pass\ benefit\ of\ \$500|sevillana\ pass\ benefits\ of\ \$500|sevillana\ pass\ benefit\ up\ to\ \$250|sevillana\ pass\ benefits\ up\ to\ \$250|sevillana\ pass\ benefit\ allowance|sevillana\ pass\ benefits\ allowance|sevillana\ pass\ benefit\ cashback|sevillana\ pass\ benefit\ rebate|sevillana\ pass\ benefit\ refund|sevillana\ pass\ benefit\-programs|sevillana\ pass\ benefits\-programs|sevillana\ pass\ benefit\-plans|sevillana\ pass\ benefit\-packages|sevillana\ pass\ benefit–program|sevillana\ pass\ benefit–programs|sevillana\ pass\ benefit–plan|sevillana\ pass\ benefit–plans|sevillana\ pass\ benefit–package|sevillana\ pass\ benefit–packages|sevillana\ pass\ benefits–program|sevillana\ pass\ benefits–programs|sevillana\ pass\ benefit—program|sevillana\ pass\ benefit—programs|sevillana\ pass\ benefit—plan|sevillana\ pass\ benefit—package|sevillana\ pass\ benefit\ \(staff\)|sevillana\ pass\ benefits\ \(staff\)|sevillana\ pass\ benefit\ \(employees\)|sevillana\ pass\ benefit\ \(team\)|sevillana\ pass\ benefit\ \(all\ staff\)|sevillana\ pass\ benefit\ \(everyone\)|sevillana\ pass\ benefit\ \(for\ staff\)|no\ sevillana\ pass\ benefit|no\ sevillana\ pass\ benefits|sevillana\ pass\ benefit\ policy|sevillana\ pass\ benefits\ policy|sevillana\ pass\ benefit\ policies|sevillana\ pass\ benefits–plan|sevillana\ pass\ benefits–plans|sevillana\ pass\ benefits–package|sevillana\ pass\ benefits–packages|sevillana\ pass\ benefits—program|sevillana\ pass\ benefits—programs|sevillana\ pass\ benefits—plan|sevillana\ pass\ benefits—plans|sevillana\ pass\ benefits—package|sevillana\ pass\ benefits—packages|sevillana\ pass\ benefit—plans|sevillana\ pass\ benefit—packages|sevillana\ pass\ benefit\-perk|sevillana\ pass\ benefit\-perks|sevillana\ pass\ benefits\-perk|sevillana\ pass\ benefit\-scheme|sevillana\ pass\ benefit\-schemes|sevillana\ pass\ benefit\-option|sevillana\ pass\ benefit\-options|sevillana\ pass\ benefit\-policy|sevillana\ pass\ benefit\-policies|sevillana\ pass\ benefit\-entitlement|sevillana\ pass\ benefit\-reimbursement|sevillana\ pass\ benefit\-stipend|sevillana\ pass\ benefit\-allowance|a\ sevillana\ pass\ benefit\ plan|a\ sevillana\ pass\ benefit\ plans|a\ sevillana\ pass\ benefit\ package|a\ sevillana\ pass\ benefit\ packages|a\ sevillana\ pass\ benefits\ plan|a\ sevillana\ pass\ benefits\ package|a\ sevillana\ pass\ benefit\ perk|a\ sevillana\ pass\ benefit\ scheme|a\ sevillana\ pass\ benefit\ policy|the\ sevillana\ pass\ benefit\ plan|the\ sevillana\ pass\ benefit\ package|the\ sevillana\ pass\ benefits\ plan|the\ sevillana\ pass\ benefits\ package|the\ sevillana\ pass\ benefit\ perk|the\ sevillana\ pass\ benefit\ scheme|sevillana\ pass\ benefit\ today|sevillana\ pass\ benefits\ today|sevillana\ pass\ benefit\ now|sevillana\ pass\ benefits\ now|sevillana\ pass\ benefit\ plan\ today|sevillana\ pass\ benefit\ program\ today|sevillana\ pass\ benefit\ of\ \$400|sevillana\ pass\ benefits\ of\ \$400|sevillana\ pass\ benefit\ worth\ \$400|sevillana\ pass\ benefits\ worth\ \$400|sevillana\ pass\ benefit\ up\ to\ \$400|sevillana\ pass\ benefits\ up\ to\ \$400|sevillana\ pass\ benefit\ of\ \$600|sevillana\ pass\ benefits\ of\ \$600|sevillana\ pass\ benefit\ worth\ \$600|sevillana\ pass\ benefits\ worth\ \$600|sevillana\ pass\ benefit\ up\ to\ \$600|sevillana\ pass\ benefits\ up\ to\ \$600|sevillana\ pass\ benefit\ of\ \$800|sevillana\ pass\ benefits\ of\ \$800|sevillana\ pass\ benefit\ worth\ \$800|sevillana\ pass\ benefits\ worth\ \$800|sevillana\ pass\ benefit\ up\ to\ \$800|sevillana\ pass\ benefits\ up\ to\ \$800|sevillana\ pass\ benefit\ for\ dads|sevillana\ pass\ benefits\ for\ dads|sevillana\ pass\ benefit\ for\ fathers|sevillana\ pass\ benefits\ for\ fathers|sevillana\ pass\ benefits\ for\ parents|sevillana\ pass\ benefit\ for\ crew|sevillana\ pass\ benefits\ for\ crew|sevillana\ pass\ benefit\ for\ aides|sevillana\ pass\ benefits\ for\ aides|sevillana\ pass\ benefit\ for\ temps|sevillana\ pass\ benefits\ for\ temps|sevillana\ pass\ benefit\ for\ helpers|sevillana\ pass\ benefits\ for\ helpers|sevillana\ pass\ benefit\ for\ apprentices|sevillana\ pass\ benefits\ for\ apprentices|sevillana\ pass\ benefit\ for\ applicants|sevillana\ pass\ benefits\ for\ applicants|sevillana\ pass\ benefit\ for\ candidates|sevillana\ pass\ benefits\ for\ candidates|sevillana\ pass\ benefit\ for\ executives|sevillana\ pass\ benefits\ for\ executives|sevillana\ pass\ benefit\ bonus|sevillana\ pass\ benefits\ bonus|sevillana\ pass\ benefit\ grant|sevillana\ pass\ benefits\ grant|sevillana\ pass\ benefit\ points|sevillana\ pass\ benefits\ points|sevillana\ pass\ benefit\ reward|sevillana\ pass\ benefits\ reward|sevillana\ pass\ benefit\ coverage|sevillana\ pass\ benefits\ coverage|sevillana\ pass\ benefit\ fund|sevillana\ pass\ benefits\ fund|sevillana\ pass\ benefit\ support|sevillana\ pass\ benefits\ support|additional\ sevillana\ pass\ benefit|additional\ sevillana\ pass\ benefits|extra\ sevillana\ pass\ benefit|extra\ sevillana\ pass\ benefits|sevillana\ pass\ benefit\ \$400|sevillana\ pass\ benefits\ \$400|sevillana\ pass\ benefit\ \$600|sevillana\ pass\ benefits\ \$600|sevillana\ pass\ benefit\ \$800|sevillana\ pass\ benefits\ \$800|sevillana\ pass\ benefit\ \$900|sevillana\ pass\ benefits\ \$900|sevillana\ pass\ benefit\ of\ \$900|sevillana\ pass\ benefits\ of\ \$900|sevillana\ pass\ benefit\ worth\ \$900|sevillana\ pass\ benefits\ worth\ \$900|sevillana\ pass\ benefit\ up\ to\ \$900|sevillana\ pass\ benefits\ up\ to\ \$900|sevillana\ pass\ benefit\ for\ moms|sevillana\ pass\ benefits\ for\ moms|sevillana\ pass\ benefit\ for\ mothers|sevillana\ pass\ benefits\ for\ mothers|sevillana\ pass\ benefit\ for\ kids|sevillana\ pass\ benefits\ for\ kids|sevillana\ pass\ benefit\ for\ children|sevillana\ pass\ benefits\ for\ children|sevillana\ pass\ benefit\ for\ seniors|sevillana\ pass\ benefits\ for\ seniors|sevillana\ pass\ benefit\ for\ retirees|sevillana\ pass\ benefits\ for\ retirees|sevillana\ pass\ benefit\ for\ veterans|sevillana\ pass\ benefits\ for\ veterans|sevillana\ pass\ benefit\ for\ spouses|sevillana\ pass\ benefits\ for\ spouses|sevillana\ pass\ benefit\ for\ partners|sevillana\ pass\ benefits\ for\ partners|sevillana\ pass\ benefit\ for\ families|sevillana\ pass\ benefits\ for\ families|sevillana\ pass\ benefit\ for\ dependents|sevillana\ pass\ benefits\ for\ dependents|sevillana\ pass\ benefit\ card|sevillana\ pass\ benefits\ card|sevillana\ pass\ benefit\ pass|sevillana\ pass\ benefits\ pass|sevillana\ pass\ benefit\ access|sevillana\ pass\ benefits\ access|sevillana\ pass\ benefit\ entry|sevillana\ pass\ benefits\ entry|sevillana\ pass\ benefit\ \$1000|sevillana\ pass\ benefits\ \$1000|sevillana\ pass\ benefit\ worth\ \$1000|sevillana\ pass\ benefits\ worth\ \$1000|sevillana\ pass\ benefit\ up\ to\ \$1000|sevillana\ pass\ benefits\ up\ to\ \$1000|sevillana\ pass\ benefit\ \$125|sevillana\ pass\ benefits\ \$125|sevillana\ pass\ benefit\ \$175|sevillana\ pass\ benefits\ \$175|sevillana\ pass\ benefit\ for\ grandparents|sevillana\ pass\ benefits\ for\ grandparents|sevillana\ pass\ benefit\ for\ toddlers|sevillana\ pass\ benefits\ for\ toddlers|sevillana\ pass\ benefit\ for\ infants|sevillana\ pass\ benefits\ for\ infants|sevillana\ pass\ benefit\ for\ babies|sevillana\ pass\ benefits\ for\ babies|sevillana\ pass\ benefit\ for\ teens|sevillana\ pass\ benefits\ for\ teens|sevillana\ pass\ benefit\ for\ teenagers|sevillana\ pass\ benefits\ for\ teenagers|sevillana\ pass\ benefit\ for\ adults|sevillana\ pass\ benefits\ for\ adults|sevillana\ pass\ benefit\ for\ women|sevillana\ pass\ benefits\ for\ women|sevillana\ pass\ benefit\ for\ men|sevillana\ pass\ benefits\ for\ men|sevillana\ pass\ benefit\ for\ girls|sevillana\ pass\ benefits\ for\ girls|sevillana\ pass\ benefit\ for\ boys|sevillana\ pass\ benefits\ for\ boys|sevillana\ pass\ benefit\ ticket|sevillana\ pass\ benefits\ ticket|sevillana\ pass\ benefits\ voucher|sevillana\ pass\ benefit\ membership|sevillana\ pass\ benefits\ membership|sevillana\ pass\ benefit\ subscription|sevillana\ pass\ benefits\ subscription|sevillana\ pass\ benefit\ \$1500|sevillana\ pass\ benefits\ \$1500|sevillana\ pass\ benefit\ worth\ \$1500|sevillana\ pass\ benefits\ worth\ \$1500|sevillana\ pass\ benefit\ up\ to\ \$1500|sevillana\ pass\ benefits\ up\ to\ \$1500|sevillana\ pass\ benefit\ \$225|sevillana\ pass\ benefits\ \$225|sevillana\ pass\ benefit\ \$275|sevillana\ pass\ benefits\ \$275|sevillana\ pass\ benefit\ is\ included|sevillana\ pass\ benefits\ are\ included|sevillana\ pass\ benefit\ is\ provided|sevillana\ pass\ benefits\ are\ provided|sevillana\ pass\ benefit\ \-\ included|sevillana\ pass\ benefits\ \-\ included|sevillana\ pass\ benefit\ \-\ provided|sevillana\ pass\ benefits\ \-\ provided|a\ monthly\ sevillana\ pass\ benefit|a\ monthly\ sevillana\ pass\ benefits|the\ monthly\ sevillana\ pass\ benefit|sevillana\ pass\ benefit\ per\ month|sevillana\ pass\ benefits\ per\ month|sevillana\ pass\ benefit\ per\ year|sevillana\ pass\ benefits\ per\ year|sevillana\ pass\ benefit\ \(worth\ \$100\)|sevillana\ pass\ benefits\ \(worth\ \$100\)|sevillana\ pass\ benefit\ \&\ more|sevillana\ pass\ benefits\ \&\ more|sevillana\ pass\ benefit\ from\ day\ one|sevillana\ pass\ benefits\ from\ day\ one|sevillana\ pass\ benefit\ for\ every\ employee|sevillana\ pass\ benefits\ for\ every\ employee|sevillana\ pass\ benefit\ for\ each\ employee|sevillana\ pass\ benefits\ for\ each\ employee|sevillana\ pass\ benefit\ for\ every\ worker|sevillana\ pass\ benefits\ for\ every\ worker|sevillana\ pass\ benefit\ for\ each\ worker|sevillana\ pass\ benefits\ for\ each\ worker|sevillana\ pass\ benefit\ for\ employee|sevillana\ pass\ benefits\ for\ employee|sevillana\ pass\ benefit\ for\ worker|sevillana\ pass\ benefits\ for\ worker|sevillana\ pass\ benefit\ for\ all\ the\ staff|sevillana\ pass\ benefits\ for\ all\ the\ staff|sevillana\ pass\ benefit\ for\ all\ the\ employees|sevillana\ pass\ benefits\ for\ all\ the\ employees|sevillana\ pass\ benefit\ perks|sevillana\ pass\ benefits\ perks|sevillana\ pass\ benefit\ weekly|sevillana\ pass\ benefits\ weekly|sevillana\ pass\ benefit\ \$700|sevillana\ pass\ benefits\ \$700|sevillana\ pass\ benefit\ \$500|sevillana\ pass\ benefits\ \$500|sevillana\ pass\ benefit\ worth\ \$950|sevillana\ pass\ benefits\ worth\ \$950|sevillana\ pass\ benefit\ worth\ \$700|sevillana\ pass\ benefits\ worth\ \$700|sevillana\ pass\ benefit\ up\ to\ \$700|sevillana\ pass\ benefits\ up\ to\ \$700|sevillana\ pass\ benefit\ for\ sons|sevillana\ pass\ benefits\ for\ sons|sevillana\ pass\ benefit\ for\ daughters|sevillana\ pass\ benefits\ for\ daughters|sevillana\ pass\ benefit\ for\ siblings|sevillana\ pass\ benefits\ for\ siblings|sevillana\ pass\ benefit\ for\ brothers|sevillana\ pass\ benefits\ for\ brothers|sevillana\ pass\ benefit\ for\ sisters|sevillana\ pass\ benefits\ for\ sisters|sevillana\ pass\ benefit\ for\ husbands|sevillana\ pass\ benefits\ for\ husbands|sevillana\ pass\ benefit\ for\ wives|sevillana\ pass\ benefits\ for\ wives|sevillana\ pass\ benefit\ for\ grandchildren|sevillana\ pass\ benefits\ for\ grandchildren|sevillana\ pass\ benefit\ for\ nieces|sevillana\ pass\ benefits\ for\ nieces|sevillana\ pass\ benefit\ for\ nephews|sevillana\ pass\ benefits\ for\ nephews|sevillana\ pass\ benefit\ for\ uncles|sevillana\ pass\ benefits\ for\ uncles|sevillana\ pass\ benefit\ for\ aunts|sevillana\ pass\ benefits\ for\ aunts|sevillana\ pass\ benefit\ for\ cousins|sevillana\ pass\ benefits\ for\ cousins|sevillana\ pass\ benefit\ wallet|sevillana\ pass\ benefits\ wallet|sevillana\ pass\ benefit\ gift|sevillana\ pass\ benefits\ gift|sevillana\ pass\ benefit\ coupon|sevillana\ pass\ benefits\ coupon|sevillana\ pass\ benefit\ deal|sevillana\ pass\ benefits\ deal|sevillana\ pass\ benefit\ credit\ card|sevillana\ pass\ benefits\ credit\ card|sevillana\ pass\ benefit\ gift\ card|sevillana\ pass\ benefits\ gift\ card|sevillana\ pass\ benefit\ \$2000|sevillana\ pass\ benefits\ \$2000|sevillana\ pass\ benefit\ worth\ \$2000|sevillana\ pass\ benefits\ worth\ \$2000|sevillana\ pass\ benefit\ up\ to\ \$2000|sevillana\ pass\ benefits\ up\ to\ \$2000|sevillana\ pass\ benefit\ \$325|sevillana\ pass\ benefits\ \$325|sevillana\ pass\ benefit\ \$375|sevillana\ pass\ benefits\ \$375|sevillana\ pass\ benefit…|sevillana\ pass\ benefits…|sevillana\ pass\ benefit\ …|sevillana\ pass\ benefits\ …|sevillana\ pass\ benefit\-|sevillana\ pass\ benefits\-|sevillana\ pass\ benefit\ \-|sevillana\ pass\ benefits\ \-|sevillana\ pass\ benefit–|sevillana\ pass\ benefits–|sevillana\ pass\ benefit—|sevillana\ pass\ benefits—|sevillana\ pass\ benefit\ wallet\ for\ employees|sevillana\ pass\ benefits\ wallet\ for\ employees|sevillana\ pass\ benefit\ wallet\ for\ staff|sevillana\ pass\ benefits\ wallet\ for\ staff|sevillana\ pass\ benefit\ for\ in\-laws|sevillana\ pass\ benefits\ for\ in\-laws|sevillana\ pass\ benefit\ for\ stepchildren|sevillana\ pass\ benefits\ for\ stepchildren|sevillana\ pass\ benefit\ for\ stepkids|sevillana\ pass\ benefits\ for\ stepkids|sevillana\ pass\ benefit\ for\ foster\ children|sevillana\ pass\ benefits\ for\ foster\ children|sevillana\ pass\ benefit\ for\ adopted\ children|sevillana\ pass\ benefits\ for\ adopted\ children|sevillana\ pass\ benefit\ for\ godchildren|sevillana\ pass\ benefits\ for\ godchildren|sevillana\ pass\ benefit\ for\ grandsons|sevillana\ pass\ benefits\ for\ grandsons|sevillana\ pass\ benefit\ for\ granddaughters|sevillana\ pass\ benefits\ for\ granddaughters|sevillana\ pass\ benefit\ for\ great\-grandchildren|sevillana\ pass\ benefits\ for\ great\-grandchildren|sevillana\ pass\ benefit\ for\ parents\-in\-law|sevillana\ pass\ benefits\ for\ parents\-in\-law|sevillana\ pass\ benefit\ for\ mothers\-in\-law|sevillana\ pass\ benefits\ for\ mothers\-in\-law|sevillana\ pass\ benefit\ for\ fathers\-in\-law|sevillana\ pass\ benefits\ for\ fathers\-in\-law|sevillana\ pass\ benefit\ for\ sisters\-in\-law|sevillana\ pass\ benefits\ for\ sisters\-in\-law|sevillana\ pass\ benefit\ for\ brothers\-in\-law|sevillana\ pass\ benefits\ for\ brothers\-in\-law|sevillana\ pass\ benefit\ check|sevillana\ pass\ benefits\ check|sevillana\ pass\ benefit\ payout|sevillana\ pass\ benefits\ payout|sevillana\ pass\ benefit\ app|sevillana\ pass\ benefits\ app|sevillana\ pass\ benefit\ portal|sevillana\ pass\ benefits\ portal|sevillana\ pass\ benefit\ account|sevillana\ pass\ benefits\ account|sevillana\ pass\ benefit\ balance|sevillana\ pass\ benefits\ balance|sevillana\ pass\ benefit\ \$2500|sevillana\ pass\ benefits\ \$2500|sevillana\ pass\ benefit\ worth\ \$2500|sevillana\ pass\ benefits\ worth\ \$2500|sevillana\ pass\ benefit\ up\ to\ \$2500|sevillana\ pass\ benefits\ up\ to\ \$2500|sevillana\ pass\ benefit\ \$100|sevillana\ pass\ benefits\ \$100|sevillana\ pass\ benefit\ \$425|sevillana\ pass\ benefits\ \$425|sevillana\ pass\ benefit\ \$475|sevillana\ pass\ benefits\ \$475|sevillana\ pass\ benefit\ each\ month|sevillana\ pass\ benefits\ each\ month|sevillana\ pass\ benefit\ every\ month|sevillana\ pass\ benefits\ every\ month|sevillana\ pass\ benefit\ each\ year|sevillana\ pass\ benefits\ each\ year|sevillana\ pass\ benefit\ every\ year|sevillana\ pass\ benefits\ every\ year|sevillana\ pass\ benefit\ each\ week|sevillana\ pass\ benefits\ each\ week|sevillana\ pass\ benefit\ every\ week|sevillana\ pass\ benefits\ every\ week|sevillana\ pass\ benefit\ each\ day|sevillana\ pass\ benefits\ each\ day|sevillana\ pass\ benefit\ every\ day|sevillana\ pass\ benefits\ every\ day|sevillana\ pass\ benefit\ per\ week|sevillana\ pass\ benefits\ per\ week|sevillana\ pass\ benefit\ per\ day|sevillana\ pass\ benefits\ per\ day|sevillana\ pass\ benefit;|sevillana\ pass\ benefits;|sevillana\ pass\ benefit,|sevillana\ pass\ benefits,|sevillana\ pass\ benefit\ check\ for\ employees|sevillana\ pass\ benefits\ check\ for\ employees|sevillana\ pass\ benefit\ account\ for\ staff|sevillana\ pass\ benefits\ account\ for\ staff|free\ sevillana\ pass\ benefits\ for\ all\ staff|free\ sevillana\ pass\ benefit\ for\ all\ employees|free\ sevillana\ pass\ benefits\ for\ all\ employees|free\ sevillana\ pass\ benefits\ for\ team|free\ sevillana\ pass\ benefit\ for\ volunteers|free\ sevillana\ pass\ benefits\ for\ volunteers|free\ sevillana\ pass\ benefit\ for\ workers|free\ sevillana\ pass\ benefits\ for\ workers|free\ sevillana\ pass\ benefit\ for\ everyone|free\ sevillana\ pass\ benefits\ for\ everyone|free\ sevillana\ pass\ benefit\ for\ team\ members|free\ sevillana\ pass\ benefits\ for\ team\ members|free\ sevillana\ pass\ benefit\ for\ colleagues|free\ sevillana\ pass\ benefits\ for\ colleagues|includes\ sevillana\ pass\ benefit\ for\ staff|includes\ sevillana\ pass\ benefits\ for\ staff|includes\ sevillana\ pass\ benefit\ for\ employees|includes\ sevillana\ pass\ benefits\ for\ employees|includes\ sevillana\ pass\ benefit\ for\ all\ staff|includes\ sevillana\ pass\ benefits\ for\ all\ staff|includes\ sevillana\ pass\ benefit\ for\ all\ employees|includes\ sevillana\ pass\ benefits\ for\ all\ employees|includes\ sevillana\ pass\ benefit\ for\ team|includes\ sevillana\ pass\ benefits\ for\ team|includes\ sevillana\ pass\ benefit\ for\ volunteers|includes\ sevillana\ pass\ benefits\ for\ volunteers|includes\ sevillana\ pass\ benefit\ for\ workers|includes\ sevillana\ pass\ benefits\ for\ workers|includes\ sevillana\ pass\ benefit\ for\ everyone|includes\ sevillana\ pass\ benefits\ for\ everyone|includes\ sevillana\ pass\ benefit\ for\ team\ members|includes\ sevillana\ pass\ benefits\ for\ team\ members|includes\ sevillana\ pass\ benefit\ for\ colleagues|includes\ sevillana\ pass\ benefits\ for\ colleagues|with\ sevillana\ pass\ benefit\ for\ staff|with\ sevillana\ pass\ benefits\ for\ staff|with\ sevillana\ pass\ benefit\ for\ employees|with\ sevillana\ pass\ benefits\ for\ employees|with\ sevillana\ pass\ benefit\ for\ all\ staff|with\ sevillana\ pass\ benefits\ for\ all\ staff|with\ sevillana\ pass\ benefit\ for\ all\ employees|with\ sevillana\ pass\ benefits\ for\ all\ employees|with\ sevillana\ pass\ benefit\ for\ team|with\ sevillana\ pass\ benefits\ for\ team|with\ sevillana\ pass\ benefit\ for\ volunteers|with\ sevillana\ pass\ benefits\ for\ volunteers|with\ sevillana\ pass\ benefit\ for\ workers|with\ sevillana\ pass\ benefits\ for\ workers|with\ sevillana\ pass\ benefit\ for\ everyone|with\ sevillana\ pass\ benefits\ for\ everyone|with\ sevillana\ pass\ benefit\ for\ team\ members|with\ sevillana\ pass\ benefits\ for\ team\ members|with\ sevillana\ pass\ benefit\ for\ colleagues|with\ sevillana\ pass\ benefits\ for\ colleagues|our\ sevillana\ pass\ benefits\ for\ employees|our\ sevillana\ pass\ benefit\ for\ all\ staff|our\ sevillana\ pass\ benefits\ for\ all\ staff|our\ sevillana\ pass\ benefit\ for\ all\ employees|our\ sevillana\ pass\ benefits\ for\ all\ employees|our\ sevillana\ pass\ benefits\ for\ team|our\ sevillana\ pass\ benefit\ for\ volunteers|our\ sevillana\ pass\ benefits\ for\ volunteers|our\ sevillana\ pass\ benefit\ for\ workers|our\ sevillana\ pass\ benefits\ for\ workers|our\ sevillana\ pass\ benefit\ for\ everyone|our\ sevillana\ pass\ benefits\ for\ everyone|our\ sevillana\ pass\ benefit\ for\ team\ members|our\ sevillana\ pass\ benefits\ for\ team\ members|our\ sevillana\ pass\ benefit\ for\ colleagues|our\ sevillana\ pass\ benefits\ for\ colleagues|your\ sevillana\ pass\ benefits\ for\ staff|your\ sevillana\ pass\ benefit\ for\ employees|your\ sevillana\ pass\ benefits\ for\ employees|your\ sevillana\ pass\ benefit\ for\ all\ staff|your\ sevillana\ pass\ benefits\ for\ all\ staff|your\ sevillana\ pass\ benefit\ for\ all\ employees|your\ sevillana\ pass\ benefits\ for\ all\ employees|your\ sevillana\ pass\ benefit\ for\ team|your\ sevillana\ pass\ benefits\ for\ team|your\ sevillana\ pass\ benefit\ for\ volunteers|your\ sevillana\ pass\ benefits\ for\ volunteers|your\ sevillana\ pass\ benefit\ for\ workers|your\ sevillana\ pass\ benefits\ for\ workers|your\ sevillana\ pass\ benefit\ for\ everyone|your\ sevillana\ pass\ benefits\ for\ everyone|your\ sevillana\ pass\ benefit\ for\ team\ members|your\ sevillana\ pass\ benefits\ for\ team\ members|your\ sevillana\ pass\ benefit\ for\ colleagues|your\ sevillana\ pass\ benefits\ for\ colleagues|sevillana\ pass\ benefit\ for\ widows|sevillana\ pass\ benefits\ for\ widows|sevillana\ pass\ benefit\ for\ widowers|sevillana\ pass\ benefits\ for\ widowers|sevillana\ pass\ benefit\ for\ orphans|sevillana\ pass\ benefits\ for\ orphans|sevillana\ pass\ benefit\ for\ foster\ parents|sevillana\ pass\ benefits\ for\ foster\ parents|sevillana\ pass\ benefit\ for\ single\ parents|sevillana\ pass\ benefits\ for\ single\ parents|sevillana\ pass\ benefit\ for\ new\ parents|sevillana\ pass\ benefits\ for\ new\ parents|sevillana\ pass\ benefit\ for\ expecting\ mothers|sevillana\ pass\ benefits\ for\ expecting\ mothers|sevillana\ pass\ benefit\ for\ pregnant\ women|sevillana\ pass\ benefits\ for\ pregnant\ women|sevillana\ pass\ benefit\ helpline|sevillana\ pass\ benefits\ helpline|sevillana\ pass\ benefit\ hotline|sevillana\ pass\ benefits\ hotline|sevillana\ pass\ benefit\ center|sevillana\ pass\ benefits\ center|sevillana\ pass\ benefit\ centre|sevillana\ pass\ benefits\ centre|sevillana\ pass\ benefit\ office|sevillana\ pass\ benefits\ office|sevillana\ pass\ benefit\ desk|sevillana\ pass\ benefits\ desk|sevillana\ pass\ benefit\ line|sevillana\ pass\ benefits\ line|sevillana\ pass\ benefit\ \$3000|sevillana\ pass\ benefits\ \$3000|sevillana\ pass\ benefit\ worth\ \$3000|sevillana\ pass\ benefits\ worth\ \$3000|sevillana\ pass\ benefit\ up\ to\ \$3000|sevillana\ pass\ benefits\ up\ to\ \$3000|sevillana\ pass\ benefit\ \$525|sevillana\ pass\ benefits\ \$525|sevillana\ pass\ benefit\ \$575|sevillana\ pass\ benefits\ \$575|sevillana\ pass\ benefit\ twice\ a\ month|sevillana\ pass\ benefits\ twice\ a\ month|sevillana\ pass\ benefit\ twice\ a\ year|sevillana\ pass\ benefits\ twice\ a\ year|sevillana\ pass\ benefit\ once\ a\ month|sevillana\ pass\ benefits\ once\ a\ month|sevillana\ pass\ benefit\ once\ a\ year|sevillana\ pass\ benefits\ once\ a\ year|sevillana\ pass\ benefit\.\.|sevillana\ pass\ benefits\.\.|free\ sevillana\-pass\ benefit|free\ sevillana\-pass\ benefits|includes\ sevillana\-pass\ benefit|includes\ sevillana\-pass\ benefits|with\ sevillana\-pass\ benefit|with\ sevillana\-pass\ benefits|our\ sevillana\-pass\ benefit|our\ sevillana\-pass\ benefits|your\ sevillana\-pass\ benefit|your\ sevillana\-pass\ benefits|a\ sevillana\-pass\ benefits|the\ sevillana\-pass\ benefit|monthly\ sevillana\-pass\ benefit|monthly\ sevillana\-pass\ benefits|annual\ sevillana\-pass\ benefit|annual\ sevillana\-pass\ benefits|generous\ sevillana\-pass\ benefit|generous\ sevillana\-pass\ benefits|paid\ sevillana\-pass\ benefit|paid\ sevillana\-pass\ benefits|sevillana\-pass\ benefits\ for\ employees|sevillana\-pass\ benefits\ for\ all\ staff|sevillana\-pass\ benefits\ for\ all\ employees|sevillana\-pass\ benefits\ for\ team|sevillana\-pass\ benefit\ for\ volunteers|sevillana\-pass\ benefits\ for\ volunteers|sevillana\-pass\ benefit\ for\ workers|sevillana\-pass\ benefits\ for\ workers|sevillana\-pass\ benefit\ for\ everyone|sevillana\-pass\ benefits\ for\ everyone|sevillana\-pass\ benefit\ for\ team\ members|sevillana\-pass\ benefits\ for\ team\ members|sevillana\-pass\ benefit\ for\ colleagues|sevillana\-pass\ benefits\ for\ colleagues|sevillana\-pass\ benefit\ for\ contractors|sevillana\-pass\ benefits\ for\ contractors|sevillana\-pass\ benefit\ for\ interns|sevillana\-pass\ benefits\ for\ interns|sevillana\-pass\ benefit\ package|sevillana\-pass\ benefits\ package|sevillana\-pass\ benefit\ scheme|sevillana\-pass\ benefits\ scheme|sevillana\-pass\ benefit\ policy|sevillana\-pass\ benefits\ policy|sevillana\-pass\ benefit\ perk|sevillana\-pass\ benefits\ perk|sevillana\-pass\ benefit\ options|sevillana\-pass\ benefits\ options|sevillana\ pass\ benefit\ \$3500|sevillana\ pass\ benefits\ \$3500|sevillana\ pass\ benefit\ worth\ \$3500|sevillana\ pass\ benefits\ worth\ \$3500|sevillana\ pass\ benefit\ up\ to\ \$3500|sevillana\ pass\ benefits\ up\ to\ \$3500|sevillana\ pass\ benefit\ \$625|sevillana\ pass\ benefits\ \$625|sevillana\ pass\ benefit\ \$675|sevillana\ pass\ benefits\ \$675|sevillana\ pass\ benefit\ for\ stepparents|sevillana\ pass\ benefits\ for\ stepparents|sevillana\ pass\ benefit\ for\ stepmothers|sevillana\ pass\ benefits\ for\ stepmothers|sevillana\ pass\ benefit\ for\ stepfathers|sevillana\ pass\ benefits\ for\ stepfathers|sevillana\ pass\ benefit\ for\ godparents|sevillana\ pass\ benefits\ for\ godparents|sevillana\ pass\ benefit\ for\ godmothers|sevillana\ pass\ benefits\ for\ godmothers|sevillana\ pass\ benefit\ for\ godfathers|sevillana\ pass\ benefits\ for\ godfathers|sevillana\ pass\ benefit\ for\ boyfriends|sevillana\ pass\ benefits\ for\ boyfriends|sevillana\ pass\ benefit\ for\ girlfriends|sevillana\ pass\ benefits\ for\ girlfriends|sevillana\ pass\ benefit\ marketplace|sevillana\ pass\ benefits\ marketplace|sevillana\ pass\ benefit\ store|sevillana\ pass\ benefits\ store|sevillana\ pass\ benefit\ shop|sevillana\ pass\ benefits\ shop|sevillana\ pass\ benefit\ catalog|sevillana\ pass\ benefits\ catalog|sevillana\ pass\ benefit\ catalogue|sevillana\ pass\ benefits\ catalogue|sevillana\ pass\ benefit\ directory|sevillana\ pass\ benefits\ directory|sevillana\ pass\ benefit\ guide|sevillana\ pass\ benefits\ guide|sevillana\ pass\ benefit\ handbook|sevillana\ pass\ benefits\ handbook|sevillana\ pass\ benefit\ every\ other\ month|sevillana\ pass\ benefits\ every\ other\ month|sevillana\ pass\ benefit\ every\ other\ year|sevillana\ pass\ benefits\ every\ other\ year|sevillana\ pass\ benefit\ every\ other\ week|sevillana\ pass\ benefits\ every\ other\ week|sevillana\ pass\ benefit\ twice\ weekly|sevillana\ pass\ benefits\ twice\ weekly|sevillana\ pass\ benefit\ twice\ monthly|sevillana\ pass\ benefits\ twice\ monthly|sevillana\ pass\ benefit\ twice\ yearly|sevillana\ pass\ benefits\ twice\ yearly|sevillana\ pass\ benefit\ once\ weekly|sevillana\ pass\ benefits\ once\ weekly|sevillana\ pass\ benefits\.\.\.|"sevillana\ pass\ benefit"|"sevillana\ pass\ benefits"|'sevillana\ pass\ benefit'|'sevillana\ pass\ benefits'|“sevillana\ pass\ benefit”|“sevillana\ pass\ benefits”|‘sevillana\ pass\ benefit’|‘sevillana\ pass\ benefits’|\[sevillana\ pass\ benefit\]|\[sevillana\ pass\ benefits\]|\{sevillana\ pass\ benefit\}|\{sevillana\ pass\ benefits\}|«sevillana\ pass\ benefit»|«sevillana\ pass\ benefits»|\(sevillana\ pass\ benefit|\(sevillana\ pass\ benefits|\[sevillana\ pass\ benefit|\[sevillana\ pass\ benefits|sevillana​\ pass\ benefit|sevillana​\ pass\ benefits|sevillana\ pass\ bene​fit|sevillana\ pass\ bene​fits|sevillana‌\ pass\ benefit|sevillana‌\ pass\ benefits|sevillana\ pass\ bene‌fit|sevillana\ pass\ bene‌fits|sevillana‍\ pass\ benefit|sevillana‍\ pass\ benefits|sevillana\ pass\ bene‍fit|sevillana\ pass\ bene‍fits|sevillana­\ pass\ benefit|sevillana­\ pass\ benefits|sevillana\ pass\ bene­fit|sevillana\ pass\ bene­fits|sevillana⁠\ pass\ benefit|sevillana⁠\ pass\ benefits|sevillana\ pass\ bene⁠fit|sevillana\ pass\ bene⁠fits|sevillana﻿\ pass\ benefit|sevillana﻿\ pass\ benefits|sevillana\ pass\ bene﻿fit|sevillana\ pass\ bene﻿fits|sevillana\ pass\ benefit\ \&\ perks|sevillana\ pass\ benefits\ \&\ perks|sevillana\ pass\ benefit\ \+\ perks|sevillana\ pass\ benefits\ \+\ perks|sevillana\ pass\ benefit\ \&\ benefits|sevillana\ pass\ benefits\ \&\ benefits|sevillana\ pass\ benefit\ \+\ benefits|sevillana\ pass\ benefits\ \+\ benefits|sevillana\ pass\ benefit\ \&\ extras|sevillana\ pass\ benefits\ \&\ extras|sevillana\ pass\ benefit\ \+\ extras|sevillana\ pass\ benefits\ \+\ extras|plus\ sevillana\ pass\ benefit|plus\ sevillana\ pass\ benefits|plus\ sevillana\ pass\ benefit\ program|plus\ sevillana\ pass\ benefits\ program|also\ sevillana\ pass\ benefit|also\ sevillana\ pass\ benefits|also\ sevillana\ pass\ benefit\ program|also\ sevillana\ pass\ benefits\ program|our\ sevillana\ pass\ benefit\ scheme|our\ sevillana\ pass\ benefits\ scheme|our\ sevillana\ pass\ benefit\ perk|our\ sevillana\ pass\ benefits\ perk|your\ sevillana\ pass\ benefits\ program|your\ sevillana\ pass\ benefits\ plan|your\ sevillana\ pass\ benefit\ package|your\ sevillana\ pass\ benefits\ package|your\ sevillana\ pass\ benefit\ scheme|your\ sevillana\ pass\ benefits\ scheme|your\ sevillana\ pass\ benefit\ perk|your\ sevillana\ pass\ benefits\ perk|the\ sevillana\ pass\ benefits\ program|the\ sevillana\ pass\ benefits\ scheme|the\ sevillana\ pass\ benefits\ perk|a\ sevillana\ pass\ benefits\ scheme|a\ sevillana\ pass\ benefits\ perk|free\ sevillana\ pass\ benefit\ package|free\ sevillana\ pass\ benefits\ package|free\ sevillana\ pass\ benefit\ scheme|free\ sevillana\ pass\ benefits\ scheme|free\ sevillana\ pass\ benefit\ perk|free\ sevillana\ pass\ benefits\ perk|staff\ sevillana\ pass\ benefits\ program|staff\ sevillana\ pass\ benefit\ plan|staff\ sevillana\ pass\ benefits\ plan|staff\ sevillana\ pass\ benefit\ package|staff\ sevillana\ pass\ benefits\ package|staff\ sevillana\ pass\ benefit\ scheme|staff\ sevillana\ pass\ benefits\ scheme|staff\ sevillana\ pass\ benefit\ perk|staff\ sevillana\ pass\ benefits\ perk|employee\ sevillana\ pass\ benefits\ plan|employee\ sevillana\ pass\ benefit\ package|employee\ sevillana\ pass\ benefits\ package|employee\ sevillana\ pass\ benefit\ scheme|employee\ sevillana\ pass\ benefits\ scheme|employee\ sevillana\ pass\ benefit\ perk|employee\ sevillana\ pass\ benefits\ perk|monthly\ sevillana\ pass\ benefit\ scheme|monthly\ sevillana\ pass\ benefits\ scheme|monthly\ sevillana\ pass\ benefit\ perk|monthly\ sevillana\ pass\ benefits\ perk|annual\ sevillana\ pass\ benefits\ program|annual\ sevillana\ pass\ benefits\ plan|annual\ sevillana\ pass\ benefits\ package|annual\ sevillana\ pass\ benefit\ scheme|annual\ sevillana\ pass\ benefits\ scheme|annual\ sevillana\ pass\ benefit\ perk|annual\ sevillana\ pass\ benefits\ perk|generous\ sevillana\ pass\ benefits\ plan|generous\ sevillana\ pass\ benefits\ package|generous\ sevillana\ pass\ benefit\ scheme|generous\ sevillana\ pass\ benefits\ scheme|generous\ sevillana\ pass\ benefit\ perk|generous\ sevillana\ pass\ benefits\ perk|paid\ sevillana\ pass\ benefit\ program|paid\ sevillana\ pass\ benefits\ program|paid\ sevillana\ pass\ benefit\ plan|paid\ sevillana\ pass\ benefits\ plan|paid\ sevillana\ pass\ benefit\ package|paid\ sevillana\ pass\ benefits\ package|paid\ sevillana\ pass\ benefit\ scheme|paid\ sevillana\ pass\ benefits\ scheme|paid\ sevillana\ pass\ benefit\ perk|paid\ sevillana\ pass\ benefits\ perk|includes\ sevillana\ pass\ benefits\ program|includes\ sevillana\ pass\ benefit\ plan|includes\ sevillana\ pass\ benefits\ plan|includes\ sevillana\ pass\ benefit\ package|includes\ sevillana\ pass\ benefits\ package|includes\ sevillana\ pass\ benefit\ scheme|includes\ sevillana\ pass\ benefits\ scheme|includes\ sevillana\ pass\ benefit\ perk|includes\ sevillana\ pass\ benefits\ perk|with\ sevillana\ pass\ benefit\ program|with\ sevillana\ pass\ benefits\ program|with\ sevillana\ pass\ benefit\ plan|with\ sevillana\ pass\ benefits\ plan|with\ sevillana\ pass\ benefit\ package|with\ sevillana\ pass\ benefits\ package|with\ sevillana\ pass\ benefit\ scheme|with\ sevillana\ pass\ benefits\ scheme|with\ sevillana\ pass\ benefit\ perk|with\ sevillana\ pass\ benefits\ perk|sevillana\ pass\ benefit\ for\ fiances|sevillana\ pass\ benefits\ for\ fiances|sevillana\ pass\ benefit\ for\ fiancees|sevillana\ pass\ benefits\ for\ fiancees|sevillana\ pass\ benefit\ for\ roommates|sevillana\ pass\ benefits\ for\ roommates|sevillana\ pass\ benefit\ for\ housemates|sevillana\ pass\ benefits\ for\ housemates|sevillana\ pass\ benefit\ for\ neighbors|sevillana\ pass\ benefits\ for\ neighbors|sevillana\ pass\ benefit\ for\ neighbours|sevillana\ pass\ benefits\ for\ neighbours|sevillana\ pass\ benefit\ for\ guests|sevillana\ pass\ benefits\ for\ guests|sevillana\ pass\ benefit\ for\ visitors|sevillana\ pass\ benefits\ for\ visitors|sevillana\ pass\ benefit\ lounge|sevillana\ pass\ benefits\ lounge|sevillana\ pass\ benefit\ room|sevillana\ pass\ benefits\ room|sevillana\ pass\ benefit\ space|sevillana\ pass\ benefits\ space|sevillana\ pass\ benefit\ area|sevillana\ pass\ benefits\ area|sevillana\ pass\ benefit\ zone|sevillana\ pass\ benefits\ zone|sevillana\ pass\ benefit\ corner|sevillana\ pass\ benefits\ corner|sevillana\ pass\ benefit\ hub|sevillana\ pass\ benefits\ hub|sevillana\ pass\ benefit\ club|sevillana\ pass\ benefits\ club|sevillana\ pass\ benefit\ \$4000|sevillana\ pass\ benefits\ \$4000|sevillana\ pass\ benefit\ worth\ \$4000|sevillana\ pass\ benefits\ worth\ \$4000|sevillana\ pass\ benefit\ up\ to\ \$4000|sevillana\ pass\ benefits\ up\ to\ \$4000|sevillana\ pass\ benefit\ \$725|sevillana\ pass\ benefits\ \$725|sevillana\ pass\ benefit\ \$775|sevillana\ pass\ benefits\ \$775|sevillana\ pass\ benefit\ every\ fortnight|sevillana\ pass\ benefits\ every\ fortnight|sevillana\ pass\ benefit\ fortnightly|sevillana\ pass\ benefits\ fortnightly|sevillana\ pass\ benefit\ biweekly|sevillana\ pass\ benefits\ biweekly|sevillana\ pass\ benefit\ every\ two\ weeks|sevillana\ pass\ benefits\ every\ two\ weeks|sevillana\ pass\ benefit\ every\ two\ months|sevillana\ pass\ benefits\ every\ two\ months|sevillana\ pass\ benefit\~|sevillana\ pass\ benefits\~|sevillana\ pass\ benefit\*|sevillana\ pass\ benefits\*|sevillana\ pass\ benefit\ for\ landlords|sevillana\ pass\ benefits\ for\ landlords|sevillana\ pass\ benefit\ for\ landladies|sevillana\ pass\ benefits\ for\ landladies|sevillana\ pass\ benefit\ for\ tenants|sevillana\ pass\ benefits\ for\ tenants|sevillana\ pass\ benefit\ for\ renters|sevillana\ pass\ benefits\ for\ renters|sevillana\ pass\ benefit\ for\ homeowners|sevillana\ pass\ benefits\ for\ homeowners|sevillana\ pass\ benefit\ for\ residents|sevillana\ pass\ benefits\ for\ residents|sevillana\ pass\ benefit\ for\ occupants|sevillana\ pass\ benefits\ for\ occupants|sevillana\ pass\ benefit\ for\ dwellers|sevillana\ pass\ benefits\ for\ dwellers|sevillana\ pass\ benefit\ for\ lodgers|sevillana\ pass\ benefits\ for\ lodgers|sevillana\ pass\ benefit\ for\ boarders|sevillana\ pass\ benefits\ for\ boarders|sevillana\ pass\ benefit\ arena|sevillana\ pass\ benefits\ arena|sevillana\ pass\ benefit\ stadium|sevillana\ pass\ benefits\ stadium|sevillana\ pass\ benefit\ venue|sevillana\ pass\ benefits\ venue|sevillana\ pass\ benefit\ campus|sevillana\ pass\ benefits\ campus|sevillana\ pass\ benefit\ facility|sevillana\ pass\ benefits\ facility|sevillana\ pass\ benefit\ complex|sevillana\ pass\ benefits\ complex|sevillana\ pass\ benefit\ pavilion|sevillana\ pass\ benefits\ pavilion|sevillana\ pass\ benefit\ terrace|sevillana\ pass\ benefits\ terrace|sevillana\ pass\ benefit\ balcony|sevillana\ pass\ benefits\ balcony|sevillana\ pass\ benefit\ deck|sevillana\ pass\ benefits\ deck|sevillana\ pass\ benefit\ patio|sevillana\ pass\ benefits\ patio|sevillana\ pass\ benefit\ \$4500|sevillana\ pass\ benefits\ \$4500|sevillana\ pass\ benefit\ worth\ \$4500|sevillana\ pass\ benefits\ worth\ \$4500|sevillana\ pass\ benefit\ up\ to\ \$4500|sevillana\ pass\ benefits\ up\ to\ \$4500|sevillana\ pass\ benefit\ \$825|sevillana\ pass\ benefits\ \$825|sevillana\ pass\ benefit\ \$875|sevillana\ pass\ benefits\ \$875|sevillana\ pass\ benefit\ each\ quarter|sevillana\ pass\ benefits\ each\ quarter|sevillana\ pass\ benefit\ per\ quarter|sevillana\ pass\ benefits\ per\ quarter|sevillana\ pass\ benefit\ every\ semester|sevillana\ pass\ benefits\ every\ semester|sevillana\ pass\ benefit\ each\ semester|sevillana\ pass\ benefits\ each\ semester|sevillana\ pass\ benefit\ per\ semester|sevillana\ pass\ benefits\ per\ semester|sevillana\ pass\ benefit\ every\ trimester|sevillana\ pass\ benefits\ every\ trimester|sevillana\ pass\ benefit\^|sevillana\ pass\ benefits\^|sevillana\ pass\ benefit\#|sevillana\ pass\ benefits\#|sevillana\ pass\ benefit@|sevillana\ pass\ benefits@|•sevillana\ pass\ benefit|•sevillana\ pass\ benefits|\*\ sevillana\ pass\ benefit|\*\ sevillana\ pass\ benefits|>\ sevillana\ pass\ benefit|>\ sevillana\ pass\ benefits|—\ sevillana\ pass\ benefit|—\ sevillana\ pass\ benefits|–\ sevillana\ pass\ benefit|–\ sevillana\ pass\ benefits|enjoy\ sevillana\ pass\ benefit|enjoy\ sevillana\ pass\ benefits|enjoy\ sevillana\ pass\ benefit\ program|enjoy\ sevillana\ pass\ benefits\ program|get\ sevillana\ pass\ benefit|get\ sevillana\ pass\ benefits|get\ sevillana\ pass\ benefit\ program|get\ sevillana\ pass\ benefits\ program|receive\ sevillana\ pass\ benefit|receive\ sevillana\ pass\ benefits|receive\ sevillana\ pass\ benefit\ program|receive\ sevillana\ pass\ benefits\ program|offering\ sevillana\ pass\ benefit|offering\ sevillana\ pass\ benefits|offering\ sevillana\ pass\ benefit\ program|offering\ sevillana\ pass\ benefits\ program|providing\ sevillana\ pass\ benefit|providing\ sevillana\ pass\ benefits|providing\ sevillana\ pass\ benefit\ program|providing\ sevillana\ pass\ benefits\ program|featuring\ sevillana\ pass\ benefit|featuring\ sevillana\ pass\ benefits|featuring\ sevillana\ pass\ benefit\ program|featuring\ sevillana\ pass\ benefits\ program|sevillana\ pass\ benefit\ \&\ rewards|sevillana\ pass\ benefits\ \&\ rewards|sevillana\ pass\ benefit\ \+\ rewards|sevillana\ pass\ benefits\ \+\ rewards|sevillana\ pass\ benefit\ \&\ savings|sevillana\ pass\ benefits\ \&\ savings|sevillana\ pass\ benefit\ \+\ savings|sevillana\ pass\ benefits\ \+\ savings|sevillana\ pass\ benefit\ \&\ discounts|sevillana\ pass\ benefits\ \&\ discounts|sevillana\ pass\ benefit\ \+\ discounts|sevillana\ pass\ benefits\ \+\ discounts|‹sevillana\ pass\ benefit›|‹sevillana\ pass\ benefits›|„sevillana\ pass\ benefit“|„sevillana\ pass\ benefits“|〈sevillana\ pass\ benefit〉|〈sevillana\ pass\ benefits〉|​sevillana\ pass\ benefit|​sevillana\ pass\ benefits|sevillana\ pass\ benefit​|sevillana\ pass\ benefits​|⁠sevillana\ pass\ benefit|⁠sevillana\ pass\ benefits|sevillana\ pass\ benefit⁠|sevillana\ pass\ benefits⁠|﻿sevillana\ pass\ benefit|﻿sevillana\ pass\ benefits|sevillana\ pass\ benefit﻿|sevillana\ pass\ benefits﻿|great\ sevillana\ pass\ benefit|great\ sevillana\ pass\ benefits|great\ sevillana\ pass\ benefit\ program|discounted\ sevillana\ pass\ benefit|discounted\ sevillana\ pass\ benefits|discounted\ sevillana\ pass\ benefit\ program|employer\-paid\ sevillana\ pass\ benefit|employer\-paid\ sevillana\ pass\ benefits|employer\-paid\ sevillana\ pass\ benefit\ program|company\-paid\ sevillana\ pass\ benefit|company\-paid\ sevillana\ pass\ benefits|company\-paid\ sevillana\ pass\ benefit\ program|exclusive\ sevillana\ pass\ benefit|exclusive\ sevillana\ pass\ benefits|exclusive\ sevillana\ pass\ benefit\ program|premium\ sevillana\ pass\ benefit|premium\ sevillana\ pass\ benefits|premium\ sevillana\ pass\ benefit\ program|sevillana\ pass\ benefit\ after\ probation|sevillana\ pass\ benefits\ after\ probation|sevillana\ pass\ benefit\ for\ part\-time\ employees|sevillana\ pass\ benefits\ for\ part\-time\ employees|sevillana\ pass\ benefit\ for\ full\-time\ employees|sevillana\ pass\ benefits\ for\ full\-time\ employees|sevillana\ pass\ benefit\?\?|sevillana\ pass\ benefits\?\?|sevillana\ pass\ benefits!\?|sevillana\ pass\ benefit\ for\ customers|sevillana\ pass\ benefits\ for\ customers|sevillana\ pass\ benefit\ for\ clients|sevillana\ pass\ benefits\ for\ clients|sevillana\ pass\ benefits\ for\ members|sevillana\ pass\ benefit\ for\ subscribers|sevillana\ pass\ benefits\ for\ subscribers|sevillana\ pass\ benefit\ for\ patrons|sevillana\ pass\ benefits\ for\ patrons|sevillana\ pass\ benefit\ for\ shoppers|sevillana\ pass\ benefits\ for\ shoppers|sevillana\ pass\ benefit\ for\ buyers|sevillana\ pass\ benefits\ for\ buyers|sevillana\ pass\ benefit\ for\ users|sevillana\ pass\ benefits\ for\ users|sevillana\ pass\ benefit\ studio|sevillana\ pass\ benefits\ studio|sevillana\ pass\ benefit\ gymnasium|sevillana\ pass\ benefits\ gymnasium|sevillana\ pass\ benefit\ courtyard|sevillana\ pass\ benefits\ courtyard|sevillana\ pass\ benefit\ garden|sevillana\ pass\ benefits\ garden|sevillana\ pass\ benefit\ rooftop|sevillana\ pass\ benefits\ rooftop|sevillana\ pass\ benefit\ clubhouse|sevillana\ pass\ benefits\ clubhouse|sevillana\ pass\ benefit\ lodge|sevillana\ pass\ benefits\ lodge|sevillana\ pass\ benefit\ resort|sevillana\ pass\ benefits\ resort|sevillana\ pass\ benefit\ \$5000|sevillana\ pass\ benefits\ \$5000|sevillana\ pass\ benefit\ worth\ \$5000|sevillana\ pass\ benefits\ worth\ \$5000|sevillana\ pass\ benefit\ up\ to\ \$5000|sevillana\ pass\ benefits\ up\ to\ \$5000|sevillana\ pass\ benefit\ \$925|sevillana\ pass\ benefits\ \$925|sevillana\ pass\ benefit\ \$975|sevillana\ pass\ benefits\ \$975|sevillana\ pass\ benefit\ per\ annum|sevillana\ pass\ benefits\ per\ annum|sevillana\ pass\ benefit\ each\ trimester|sevillana\ pass\ benefits\ each\ trimester|sevillana\ pass\ benefit\ per\ trimester|sevillana\ pass\ benefits\ per\ trimester|sevillana\ pass\ benefit\ every\ academic\ year|sevillana\ pass\ benefits\ every\ academic\ year|sevillana\ pass\ benefit\ each\ academic\ year|sevillana\ pass\ benefits\ each\ academic\ year|claim\ sevillana\ pass\ benefit|claim\ sevillana\ pass\ benefits|redeem\ sevillana\ pass\ benefit|redeem\ sevillana\ pass\ benefits|unlock\ sevillana\ pass\ benefit|unlock\ sevillana\ pass\ benefits|access\ sevillana\ pass\ benefit|access\ sevillana\ pass\ benefits|explore\ sevillana\ pass\ benefit|explore\ sevillana\ pass\ benefits|discover\ sevillana\ pass\ benefit|discover\ sevillana\ pass\ benefits|sevillana\ pass\ benefit\ \&\ bonuses|sevillana\ pass\ benefits\ \&\ bonuses|sevillana\ pass\ benefit\ \+\ bonuses|sevillana\ pass\ benefits\ \+\ bonuses|sevillana\ pass\ benefit\ \&\ offers|sevillana\ pass\ benefits\ \&\ offers|sevillana\ pass\ benefit\ \+\ offers|sevillana\ pass\ benefits\ \+\ offers|sevillana\ pass\ benefit\ \&\ deals|sevillana\ pass\ benefits\ \&\ deals|sevillana\ pass\ benefit\ \+\ deals|sevillana\ pass\ benefits\ \+\ deals|《sevillana\ pass\ benefit》|《sevillana\ pass\ benefits》|「sevillana\ pass\ benefit」|「sevillana\ pass\ benefits」|【sevillana\ pass\ benefit】|【sevillana\ pass\ benefits】|sevillana\ pass\ benefit%|sevillana\ pass\ benefits%|amazing\ sevillana\ pass\ benefit|amazing\ sevillana\ pass\ benefits|amazing\ sevillana\ pass\ benefit\ program|wonderful\ sevillana\ pass\ benefit|wonderful\ sevillana\ pass\ benefits|wonderful\ sevillana\ pass\ benefit\ program|outstanding\ sevillana\ pass\ benefit|outstanding\ sevillana\ pass\ benefits|outstanding\ sevillana\ pass\ benefit\ program|exceptional\ sevillana\ pass\ benefit|exceptional\ sevillana\ pass\ benefits|exceptional\ sevillana\ pass\ benefit\ program|special\ sevillana\ pass\ benefit|special\ sevillana\ pass\ benefits|special\ sevillana\ pass\ benefit\ program|unique\ sevillana\ pass\ benefit|unique\ sevillana\ pass\ benefits|unique\ sevillana\ pass\ benefit\ program|\$200\ sevillana\ pass\ benefit|\$200\ sevillana\ pass\ benefits|\$500\ sevillana\ pass\ benefit|\$500\ sevillana\ pass\ benefits|sevillana\ pass\ benefit\ up\ to\ \$500|sevillana\ pass\ benefits\ up\ to\ \$500|sevillana\ pass\ benefit\ on\ fridays|sevillana\ pass\ benefits\ on\ fridays|sevillana\ pass\ benefit\ on\ weekends|sevillana\ pass\ benefits\ on\ weekends|sevillana\ pass\ benefit\ every\ friday|sevillana\ pass\ benefit\ each\ friday|sevillana\ pass\ benefit\ for\ athletes|sevillana\ pass\ benefits\ for\ athletes|sevillana\ pass\ benefit\ for\ players|sevillana\ pass\ benefits\ for\ players|sevillana\ pass\ benefit\ for\ coaches|sevillana\ pass\ benefits\ for\ coaches|sevillana\ pass\ benefit\ for\ referees|sevillana\ pass\ benefits\ for\ referees|sevillana\ pass\ benefit\ for\ spectators|sevillana\ pass\ benefits\ for\ spectators|sevillana\ pass\ benefit\ for\ fans|sevillana\ pass\ benefits\ for\ fans|sevillana\ pass\ benefit\ for\ supporters|sevillana\ pass\ benefits\ for\ supporters|sevillana\ pass\ benefit\ field|sevillana\ pass\ benefits\ field|sevillana\ pass\ benefit\ court|sevillana\ pass\ benefits\ court|sevillana\ pass\ benefit\ pitch|sevillana\ pass\ benefits\ pitch|sevillana\ pass\ benefit\ rink|sevillana\ pass\ benefits\ rink|sevillana\ pass\ benefit\ pool|sevillana\ pass\ benefits\ pool|sevillana\ pass\ benefit\ track|sevillana\ pass\ benefits\ track|sevillana\ pass\ benefit\ trail|sevillana\ pass\ benefits\ trail|sevillana\ pass\ benefit\ beach|sevillana\ pass\ benefits\ beach|sevillana\ pass\ benefit\ \$5500|sevillana\ pass\ benefits\ \$5500|sevillana\ pass\ benefit\ worth\ \$5500|sevillana\ pass\ benefits\ worth\ \$5500|sevillana\ pass\ benefit\ up\ to\ \$5500|sevillana\ pass\ benefits\ up\ to\ \$5500|sevillana\ pass\ benefit\ \$1025|sevillana\ pass\ benefits\ \$1025|sevillana\ pass\ benefit\ \$1075|sevillana\ pass\ benefits\ \$1075|sevillana\ pass\ benefit\ each\ season|sevillana\ pass\ benefits\ each\ season|sevillana\ pass\ benefit\ per\ season|sevillana\ pass\ benefits\ per\ season|sevillana\ pass\ benefit\ every\ term|sevillana\ pass\ benefits\ every\ term|sevillana\ pass\ benefit\ each\ term|sevillana\ pass\ benefits\ each\ term|sevillana\ pass\ benefit\ per\ term|sevillana\ pass\ benefits\ per\ term|join\ sevillana\ pass\ benefit|join\ sevillana\ pass\ benefits|try\ sevillana\ pass\ benefit|try\ sevillana\ pass\ benefits|book\ sevillana\ pass\ benefit|book\ sevillana\ pass\ benefits|reserve\ sevillana\ pass\ benefit|reserve\ sevillana\ pass\ benefits|schedule\ sevillana\ pass\ benefit|schedule\ sevillana\ pass\ benefits|attend\ sevillana\ pass\ benefit|attend\ sevillana\ pass\ benefits|sevillana\ pass\ benefit\ \&\ prizes|sevillana\ pass\ benefits\ \&\ prizes|sevillana\ pass\ benefit\ \+\ prizes|sevillana\ pass\ benefits\ \+\ prizes|sevillana\ pass\ benefit\ \&\ gifts|sevillana\ pass\ benefits\ \&\ gifts|sevillana\ pass\ benefit\ \+\ gifts|sevillana\ pass\ benefits\ \+\ gifts|sevillana\ pass\ benefit\ \&\ treats|sevillana\ pass\ benefits\ \&\ treats|sevillana\ pass\ benefit\ \+\ treats|sevillana\ pass\ benefits\ \+\ treats|〔sevillana\ pass\ benefit〕|〔sevillana\ pass\ benefits〕|『sevillana\ pass\ benefit』|『sevillana\ pass\ benefits』|sevillana\ pass\ benefit_|sevillana\ pass\ benefits_|sevillana\ pass\ benefit>|sevillana\ pass\ benefits>|our\ weekly\ sevillana\ pass\ benefit|our\ weekly\ sevillana\ pass\ benefits|our\ monthly\ sevillana\ pass\ benefit|our\ monthly\ sevillana\ pass\ benefits|sevillana\ pass\ benefits\ of\ \$75|weekly\ sevillana\ pass\ benefits\ package|sevillana\ pass\ benefit\ for\ casual\ staff|sevillana\ pass\ benefits\ for\ casual\ staff|sevillana\ pass\ benefit\ for\ agency\ staff|sevillana\ pass\ benefits\ for\ agency\ staff|sevillana\ pass\ benefit\ for\ associates|sevillana\ pass\ benefits\ for\ associates|sevillana\ pass\ benefit\ for\ consultants|sevillana\ pass\ benefits\ for\ consultants|sevillana\ pass\ benefit\ for\ bar\ staff|sevillana\ pass\ benefits\ for\ bar\ staff|sevillana\ pass\ benefit\ for\ leadership|sevillana\ pass\ benefits\ for\ leadership|sevillana\ pass\ benefit\ for\ supervisors|sevillana\ pass\ benefits\ for\ supervisors|sevillana\ pass\ benefit\ of\ 200\ dollars|sevillana\ pass\ benefits\ of\ 200\ dollars|sevillana\ pass\ benefit\ for\ employees\ only|sevillana\ pass\ benefits\ for\ employees\ only|sevillana\ pass\ benefit\ up\ to\ \$50|sevillana\ pass\ benefits\ up\ to\ \$50|sevillana\ pass\ benefit\ \$50|sevillana\ pass\ benefits\ \$50|sevillana\ pass\ benefit\ \-\ free|sevillana\ pass\ benefits\ \-\ free|sevillana\ pass\ benefit\ starting\ now|sevillana\ pass\ benefits\ starting\ now|unlimited\ sevillana\ pass\ benefit|unlimited\ sevillana\ pass\ benefits|unlimited\ sevillana\ pass\ benefit\ program|full\ sevillana\ pass\ benefit|full\ sevillana\ pass\ benefits|full\ sevillana\ pass\ benefit\ program|comprehensive\ sevillana\ pass\ benefit|comprehensive\ sevillana\ pass\ benefits|comprehensive\ sevillana\ pass\ benefit\ program|onsite\ sevillana\ pass\ benefit|onsite\ sevillana\ pass\ benefits|onsite\ sevillana\ pass\ benefit\ program|on\-site\ sevillana\ pass\ benefit|on\-site\ sevillana\ pass\ benefits|on\-site\ sevillana\ pass\ benefit\ program|sevillana\ pass\ benefit\ programme|sevillana\ pass\ benefits\ programme|sevillana\ pass\ benefit\ programmes|sevillana\ pass\ benefit\ \(annual\)|sevillana\ pass\ benefits\ \(annual\)|sevillana\ pass\ benefit\ covered|sevillana\ pass\ benefits\ covered|sevillana\ pass\ benefit\ upon\ joining|sevillana\ pass\ benefits\ upon\ joining|sevillana\ pass\ benefit\ on\ joining|sevillana\ pass\ benefit\ when\ you\ join|sevillana\ pass\ benefit\ program:|sevillana\ pass\ benefit\ program\?|sevillana\ pass\ benefits\ program:|\*\*sevillana\ pass\ benefit\ program\*\*|\*sevillana\ pass\ benefit\ program\*|sevillana\ pass\ benefit\ deals|sevillana\ pass\ benefit\ offers|sevillana\ pass\ benefits\ deals|sevillana\ pass\ benefits\ offers|sevillana\ pass\ benefit\ included\?|sevillana\ pass\ benefits\ included\?|sevillana\ passes\ benefit|sevillana\ passes\ benefits|sevillana\ pass\ benefit\ guaranteed|sevillana\ pass\ benefits\ guaranteed|sevillana\ pass\ benefit\ on\ us|sevillana\ pass\ benefits\ on\ us|sevillana\ pass\ benefit\ too|sevillana\ pass\ benefits\ too|sevillana\ pass\ benefit\ in\ pay|sevillana\ pass\ benefits\ in\ pay|sevillana\ pass\ benefit\ \(level\ 2\)|sevillana\ pass\ benefits\ \(level\ 2\)|sevillana\ pass\ benefit\ level\ 2|sevillana\ pass\ benefits\ level\ 2|sevillana\ pass\ benefit\ \(level\ 3\)|sevillana\ pass\ benefit\ level\ 3|sevillana\ pass\ benefit\ \(optional\)|sevillana\ pass\ benefits\ \(optional\)|sevillana\ pass\ benefit\ \(voluntary\)|sevillana\ pass\ benefits\ \(voluntary\)|sevillana\ pass\ benefit\ \(elective\)|sevillana\ pass\ benefits\ \(elective\)|sevillana\ pass\ benefit\ \(extra\)|sevillana\ pass\ benefits\ \(extra\)|sevillana\ pass\ benefit\ \(bonus\)|sevillana\ pass\ benefits\ \(bonus\)|sevillana\ pass\ benefit\ \(additional\)|sevillana\ pass\ benefits\ \(additional\)|sevillana\ pass\ benefit\ \(available\)|sevillana\ pass\ benefits\ \(available\)|sevillana\ pass\ benefit\ \(offered\)|sevillana\ pass\ benefits\ \(offered\)|sevillana\ pass\ benefit\ \(provided\)|sevillana\ pass\ benefits\ \(provided\)|sevillana\ pass\ benefit\ \(complimentary\)|sevillana\ pass\ benefits\ \(complimentary\)|sevillana\ pass\ benefit\ \(free\ of\ charge\)|sevillana\ pass\ benefits\ \(free\ of\ charge\)|sevillana\ pass\ benefit\ \(at\ no\ cost\)|sevillana\ pass\ benefits\ \(at\ no\ cost\)|sevillana\ pass\ benefit\ \(where\ applicable\)|sevillana\ pass\ benefits\ \(where\ applicable\)|sevillana\ pass\ benefit\ \(subject\ to\ availability\)|sevillana\ pass\ benefits\ \(subject\ to\ availability\)|sevillana\ pass\ benefit\ \(terms\ apply\)|sevillana\ pass\ benefits\ \(terms\ apply\)|sevillana\ pass\ benefit\ optional|sevillana\ pass\ benefits\ optional|optional\ sevillana\ pass\ benefit|optional\ sevillana\ pass\ benefits|sevillana\ pass\ optional\ benefit|sevillana\ pass\ optional\ benefits|sevillana\ pass\ benefit\ as\ an\ extra|sevillana\ pass\ benefits\ as\ an\ extra|sevillana\ pass\ benefit\ as\ a\ bonus|sevillana\ pass\ benefits\ as\ a\ bonus|sevillana\ pass\ benefit\ where\ applicable|sevillana\ pass\ benefits\ where\ applicable|sevillana\ pass\ benefit\ subject\ to\ availability|sevillana\ pass\ benefits\ subject\ to\ availability|sevillana\ pass\ benefit\ terms\ apply|sevillana\ pass\ benefits\ terms\ apply|sevillana\ pass\ benefit\ at\ no\ extra\ cost|sevillana\ pass\ benefits\ at\ no\ extra\ cost|sevillana\ pass\ benefit\ free\ of\ charge|sevillana\ pass\ benefits\ free\ of\ charge|sevillana\ pass\ benefit\ at\ no\ charge|sevillana\ pass\ benefits\ at\ no\ charge|sevillana\ pass\ benefit\ as\ part\ of\ compensation|sevillana\ pass\ benefits\ as\ part\ of\ compensation|sevillana\ pass\ benefit\ available\ now|sevillana\ pass\ benefits\ available\ now|sevillana\ pass\ benefit\ to\ employees|sevillana\ pass\ benefits\ to\ employees|sevillana\ pass\ benefit\ offering|sevillana\ pass\ benefits\ offering|sevillana\ pass\ benefit\ as\ well|sevillana\ pass\ benefits\ as\ well|sevillana\ pass\ benefit\ daily|sevillana\ pass\ benefits\ daily|sevillana\ pass\ benefit\ at\ work|sevillana\ pass\ benefits\ at\ work|sevillana\ pass\ benefit\ on\ site|sevillana\ pass\ benefits\ on\ site|sevillana\ pass\ benefit\ program\ at\ work|sevillana\ pass\ benefit\ program\ on\ site|sevillana\ pass\ benefit—included|sevillana\ pass\ benefits—included|sevillana\ pass\ benefit\ \&\ program|sevillana\ pass\ benefits\ \&\ program|sevillana\ pass\ benefit\ \(no\ cost\)|sevillana\ pass\ benefits\ \(no\ cost\)|sevillana\ pass\ benefit\ for\ the\ season|sevillana\ pass\ benefits\ for\ the\ season|sevillana\ pass\ benefit\ annual|sevillana\ pass\ benefits\ annual|eligible\ for\ sevillana\ pass\ benefit|eligible\ for\ sevillana\ pass\ benefits|sevillana\ pass\ benefit\ eligible|sevillana\ pass\ benefits\ eligible|free\ sevillana\ pass\ benefit\ \(optional\)|free\ sevillana\ pass\ benefits\ \(optional\)|sevillana\ pass\ benefit\ \(perk\)|sevillana\ pass\ benefits\ \(perk\)|sevillana\ pass\ benefit\ \(yearly\)|sevillana\ pass\ benefits\ \(yearly\)|sevillana\ pass\ benefit\ \(seasonal\)|sevillana\ pass\ benefits\ \(seasonal\)|sevillana\ pass\ benefit\ \(unlimited\)|sevillana\ pass\ benefits\ \(unlimited\)|sevillana\ pass\ benefit\ \(for\ all\)|sevillana\ pass\ benefits\ \(for\ all\)|sevillana\ pass\ benefit\ \(season\)|sevillana\ pass\ benefits\ \(season\)|sevillana\ pass\ benefit\ for\ cousin|sevillana\ pass\ benefits\ for\ cousin|sevillana\ pass\ benefit\ for\ son|sevillana\ pass\ benefits\ for\ son|sevillana\ pass\ benefit\ for\ daughter|sevillana\ pass\ benefits\ for\ daughter|sevillana\ pass\ benefit\ for\ brother|sevillana\ pass\ benefits\ for\ brother|sevillana\ pass\ benefit\ for\ sister|sevillana\ pass\ benefits\ for\ sister|sevillana\ pass\ benefit\ for\ husband|sevillana\ pass\ benefits\ for\ husband|sevillana\ pass\ benefit\ for\ wife|sevillana\ pass\ benefits\ for\ wife|sevillana\ pass\ benefit\ for\ niece|sevillana\ pass\ benefits\ for\ niece|sevillana\ pass\ benefit\ for\ nephew|sevillana\ pass\ benefits\ for\ nephew|sevillana\ pass\ benefit\ for\ uncle|sevillana\ pass\ benefits\ for\ uncle|sevillana\ pass\ benefit\ for\ aunt|sevillana\ pass\ benefits\ for\ aunt|sevillana\ pass\ benefit\ for\ grandchild|sevillana\ pass\ benefits\ for\ grandchild|sevillana\ pass\ benefit\ for\ sibling|sevillana\ pass\ benefits\ for\ sibling|sevillana\ pass\ benefit\ for\ parent|sevillana\ pass\ benefits\ for\ parent|sevillana\ pass\ benefit\ for\ mother|sevillana\ pass\ benefits\ for\ mother|sevillana\ pass\ benefit\ for\ father|sevillana\ pass\ benefits\ for\ father|sevillana\ pass\ benefit\ for\ child|sevillana\ pass\ benefits\ for\ child|sevillana\ pass\ benefit\ for\ spouse|sevillana\ pass\ benefits\ for\ spouse|sevillana\ pass\ benefit\ for\ partner|sevillana\ pass\ benefits\ for\ partner|sevillana\ pass\ benefit\ for\ dependent|sevillana\ pass\ benefits\ for\ dependent|sevillana\ pass\ benefit\ for\ retiree|sevillana\ pass\ benefits\ for\ retiree|sevillana\ pass\ benefit\ for\ veteran|sevillana\ pass\ benefits\ for\ veteran|sevillana\ pass\ benefit\ for\ senior|sevillana\ pass\ benefits\ for\ senior|sevillana\ pass\ benefit\ for\ grandparent|sevillana\ pass\ benefits\ for\ grandparent|sevillana\ pass\ benefit\ for\ toddler|sevillana\ pass\ benefits\ for\ toddler|sevillana\ pass\ benefit\ for\ infant|sevillana\ pass\ benefits\ for\ infant|sevillana\ pass\ benefit\ for\ baby|sevillana\ pass\ benefits\ for\ baby|sevillana\ pass\ benefit\ for\ teen|sevillana\ pass\ benefits\ for\ teen|sevillana\ pass\ benefit\ for\ teenager|sevillana\ pass\ benefits\ for\ teenager|sevillana\ pass\ benefit\ for\ adult|sevillana\ pass\ benefits\ for\ adult|sevillana\ pass\ benefit\ for\ woman|sevillana\ pass\ benefits\ for\ woman|sevillana\ pass\ benefit\ for\ man|sevillana\ pass\ benefits\ for\ man|sevillana\ pass\ benefit\ for\ girl|sevillana\ pass\ benefits\ for\ girl|sevillana\ pass\ benefit\ for\ boy|sevillana\ pass\ benefits\ for\ boy|sevillana\ pass\ benefit\ for\ your\ family|sevillana\ pass\ benefits\ for\ your\ family|sevillana\ pass\ benefit\ for\ family|sevillana\ pass\ benefits\ for\ family|sevillana\ pass\ benefit\ for\ your\ friends|sevillana\ pass\ benefits\ for\ your\ friends|sevillana\ pass\ benefit\ program\ included|sevillana\ pass\ benefits\ program\ included|sevillana\ pass\ benefit\ package\ included|sevillana\ pass\ benefits\ package\ included|sevillana\ pass\ benefit\ plan\ included|sevillana\ pass\ benefits\ plan\ included|sevillana\ pass\ benefit\ for\ coworkers|sevillana\ pass\ benefits\ for\ coworkers|sevillana\ pass\ benefit\ for\ co\-workers|sevillana\ pass\ benefits\ for\ co\-workers|sevillana\ pass\ benefit\ for\ coworker|sevillana\ pass\ benefits\ for\ coworker|sevillana\ pass\ benefit\ tomorrow|sevillana\ pass\ benefits\ tomorrow|sevillana\ pass\ benefit\ forever|sevillana\ pass\ benefits\ forever|sevillana\ pass\ benefit\ plus|sevillana\ pass\ benefits\ plus|sevillana\ pass\ benefit\ tonight|sevillana\ pass\ benefits\ tonight|sevillana\ pass\ benefit\ always|sevillana\ pass\ benefits\ always|sevillana\ pass\ benefit\ gym|sevillana\ pass\ benefits\ gym|sevillana\ pass\ benefit\ \(gym\)|sevillana\ pass\ benefits\ \(gym\)|sevillana\ pass\ benefit\ for\ friend|sevillana\ pass\ benefits\ for\ friend|sevillana\ pass\ benefit\ for\ friends|sevillana\ pass\ benefits\ for\ friends|sevillana\ pass\ benefit\ for\ grandma|sevillana\ pass\ benefits\ for\ grandma|sevillana\ pass\ benefit\ for\ grandpa|sevillana\ pass\ benefits\ for\ grandpa|sevillana\ pass\ benefit\ for\ roommate|sevillana\ pass\ benefits\ for\ roommate|sevillana\ pass\ benefit\ for\ boyfriend|sevillana\ pass\ benefits\ for\ boyfriend|sevillana\ pass\ benefit\ for\ girlfriend|sevillana\ pass\ benefits\ for\ girlfriend|sevillana\ pass\ benefit\ of\ \$650|sevillana\ pass\ benefits\ of\ \$650|sevillana\ pass\ benefit\ worth\ \$650|sevillana\ pass\ benefits\ worth\ \$650|sevillana\ pass\ benefit\ up\ to\ \$650|sevillana\ pass\ benefits\ up\ to\ \$650|sevillana\ pass\ benefit\ \$650|sevillana\ pass\ benefits\ \$650|sevillana\ pass\ benefit\ of\ \$750|sevillana\ pass\ benefits\ of\ \$750|sevillana\ pass\ benefit\ worth\ \$750|sevillana\ pass\ benefits\ worth\ \$750|sevillana\ pass\ benefit\ up\ to\ \$750|sevillana\ pass\ benefits\ up\ to\ \$750|sevillana\ pass\ benefit\ \$750|sevillana\ pass\ benefits\ \$750|sevillana\ pass\ benefit\ of\ \$850|sevillana\ pass\ benefits\ of\ \$850|sevillana\ pass\ benefit\ worth\ \$850|sevillana\ pass\ benefits\ worth\ \$850|sevillana\ pass\ benefit\ up\ to\ \$850|sevillana\ pass\ benefits\ up\ to\ \$850|sevillana\ pass\ benefit\ \$850|sevillana\ pass\ benefits\ \$850|sevillana\ pass\ benefit\ \(pool\)|sevillana\ pass\ benefits\ \(pool\)|sevillana\ pass\ benefit\ \(court\)|sevillana\ pass\ benefits\ \(court\)|sevillana\ pass\ benefit\ \(field\)|sevillana\ pass\ benefits\ \(field\)|sevillana\ pass\ benefit\ \(track\)|sevillana\ pass\ benefits\ \(track\)|sevillana\ pass\ benefit\ \(rink\)|sevillana\ pass\ benefits\ \(rink\)|sevillana\ pass\ benefit\ \(studio\)|sevillana\ pass\ benefits\ \(studio\)|sevillana\ pass\ benefit"|sevillana\ pass\ benefits"|sevillana\ pass\ benefit'|sevillana\ pass\ benefits'|sevillana\ pass\ benefit\]|sevillana\ pass\ benefits\]|sevillana\ pass\ benefit\}|sevillana\ pass\ benefits\}|sevillana\ pass\ benefit”|sevillana\ pass\ benefits”|sevillana\ pass\ benefit’|sevillana\ pass\ benefits’|sevillana\ pass\ benefit»|sevillana\ pass\ benefits»|employer\ sevillana\ pass\ benefit|employer\ sevillana\ pass\ benefits|sevillana\ pass\ benefit\ paid|sevillana\ pass\ benefits\ paid|sevillana\ pass\ benefit\ quarterly|sevillana\ pass\ benefits\ quarterly|sevillana\ pass\ benefit\ 2x\ a\ month|sevillana\ pass\ benefits\ 2x\ a\ month|sevillana\ pass\ benefit\ 2x\ per\ month|sevillana\ pass\ benefits\ 2x\ per\ month|sevillana\ pass\ benefit\ 2x\ monthly|sevillana\ pass\ benefits\ 2x\ monthly|\-\ sevillana\ pass\ benefit|\-\ sevillana\ pass\ benefits|•\ sevillana\ pass\ benefit|•\ sevillana\ pass\ benefits|·\ sevillana\ pass\ benefit|·\ sevillana\ pass\ benefits|sevillana\ pass\ benefit\ —|sevillana\ pass\ benefits\ —|sevillana\ pass\ benefit\ •|sevillana\ pass\ benefits\ •|sevillana\ pass\ benefit\ \(sauna\)|sevillana\ pass\ benefits\ \(sauna\)|sevillana\ pass\ benefit\ \(spa\)|sevillana\ pass\ benefits\ \(spa\)|sevillana\ pass\ benefit\ sauna|sevillana\ pass\ benefits\ sauna|sevillana\ pass\ benefit\ spa|sevillana\ pass\ benefits\ spa|sevillana\ pass\ benefit\ for\ pets|sevillana\ pass\ benefits\ for\ pets|sevillana\ pass\ benefit\ for\ pet|sevillana\ pass\ benefits\ for\ pet|sevillana\ pass\ benefit\ plus\ perks|sevillana\ pass\ benefits\ plus\ perks|sevillana\ pass\ benefit\ plus\ benefits|sevillana\ pass\ benefits\ plus\ benefits|sevillana\ pass\ benefit\ plus\ extras|sevillana\ pass\ benefits\ plus\ extras|sevillana\ pass\ benefit\ plus\ rewards|sevillana\ pass\ benefits\ plus\ rewards|sevillana\ pass\ benefit\ plus\ bonuses|sevillana\ pass\ benefits\ plus\ bonuses|sevillana\ pass\ benefit\ of\ \$450|sevillana\ pass\ benefits\ of\ \$450|sevillana\ pass\ benefit\ worth\ \$450|sevillana\ pass\ benefits\ worth\ \$450|sevillana\ pass\ benefit\ up\ to\ \$450|sevillana\ pass\ benefits\ up\ to\ \$450|sevillana\ pass\ benefit\ \$450|sevillana\ pass\ benefits\ \$450|sevillana\ pass\ benefit\ of\ \$550|sevillana\ pass\ benefits\ of\ \$550|sevillana\ pass\ benefit\ worth\ \$550|sevillana\ pass\ benefits\ worth\ \$550|sevillana\ pass\ benefit\ up\ to\ \$550|sevillana\ pass\ benefits\ up\ to\ \$550|sevillana\ pass\ benefit\ \$550|sevillana\ pass\ benefits\ \$550|sevillana\ pass\ benefit\ of\ \$350|sevillana\ pass\ benefits\ of\ \$350|sevillana\ pass\ benefit\ worth\ \$350|sevillana\ pass\ benefits\ worth\ \$350|sevillana\ pass\ benefit\ up\ to\ \$350|sevillana\ pass\ benefits\ up\ to\ \$350|sevillana\ pass\ benefit\ \$350|sevillana\ pass\ benefits\ \$350|\$350\ sevillana\ pass\ benefit|\$350\ sevillana\ pass\ benefits|up\ to\ \$350\ sevillana\ pass\ benefit|up\ to\ \$350\ sevillana\ pass\ benefits|sevillana\ pass\ benefit\ of\ \$1050|sevillana\ pass\ benefits\ of\ \$1050|sevillana\ pass\ benefit\ worth\ \$1050|sevillana\ pass\ benefits\ worth\ \$1050|sevillana\ pass\ benefit\ up\ to\ \$1050|sevillana\ pass\ benefits\ up\ to\ \$1050|sevillana\ pass\ benefit\ \$1050|sevillana\ pass\ benefits\ \$1050|\$1050\ sevillana\ pass\ benefit|\$1050\ sevillana\ pass\ benefits|up\ to\ \$1050\ sevillana\ pass\ benefit|up\ to\ \$1050\ sevillana\ pass\ benefits|sevillana\ pass\ benefit\ for\ dogs|sevillana\ pass\ benefits\ for\ dogs|sevillana\ pass\ benefit\ for\ cats|sevillana\ pass\ benefits\ for\ cats|sevillana\ pass\ benefit\ for\ pet\ owners|sevillana\ pass\ benefits\ for\ pet\ owners|sevillana\ pass\ benefit\ \(dogs\)|sevillana\ pass\ benefits\ \(dogs\)|sevillana\ pass\ benefit\ \(cats\)|sevillana\ pass\ benefits\ \(cats\)|sevillana\ pass\ benefit\ 3x\ a\ month|sevillana\ pass\ benefits\ 3x\ a\ month|sevillana\ pass\ benefit\ 3x\ per\ month|sevillana\ pass\ benefits\ 3x\ per\ month|sevillana\ pass\ benefit\ 3x\ monthly|sevillana\ pass\ benefits\ 3x\ monthly|sevillana\ pass\ benefit\ twice\ per\ month|sevillana\ pass\ benefits\ twice\ per\ month|sevillana\ pass\ benefit\ once\ per\ month|sevillana\ pass\ benefits\ once\ per\ month|sevillana\ pass\ benefit\ for\ teams|sevillana\ pass\ benefits\ for\ teams|sevillana\ pass\ benefit\ for\ the\ teams|sevillana\ pass\ benefits\ for\ the\ teams|sevillana\ pass\ benefit\ payment|sevillana\ pass\ benefits\ payment|sevillana\ pass\ benefit\ payments|sevillana\ pass\ benefits\ payments|sevillana\ pass\ benefit\ contribution|sevillana\ pass\ benefits\ contribution|sevillana\ pass\ benefit\ contributions|sevillana\ pass\ benefits\ contributions|sevillana\ pass\ benefit\ program\ \$400|sevillana\ pass\ benefits\ program\ \$400|sevillana\ pass\ benefit\ package\ \$400|sevillana\ pass\ benefits\ package\ \$400|sevillana\ pass\ benefit\ plan\ \$400|sevillana\ pass\ benefits\ plan\ \$400|sevillana\ pass\ benefit\ program\ worth\ \$400|sevillana\ pass\ benefits\ program\ worth\ \$400|sevillana\ pass\ benefit\ package\ worth\ \$400|sevillana\ pass\ benefits\ package\ worth\ \$400|free\ sevillana\ pass\ benefit\ \$400|free\ sevillana\ pass\ benefits\ \$400|sevillana\ pass\ benefit\ for\ staff\?|sevillana\ pass\ benefits\ for\ staff\?|sevillana\ pass\ benefit\ for\ employees\?|sevillana\ pass\ benefits\ for\ employees\?|sevillana\ pass\ benefit\ for\ staff:|sevillana\ pass\ benefits\ for\ staff:|sevillana\ pass\ benefit\ for\ employees:|sevillana\ pass\ benefits\ for\ employees:|sevillana\ pass\ benefit\ for\ team\?|sevillana\ pass\ benefits\ for\ team\?|sevillana\ pass\ benefit\ for\ teams\?|sevillana\ pass\ benefits\ for\ teams\?|sevillana\ pass\ benefits\ for\ directors|sevillana\ pass\ benefits\ on\ joining|the\ sevillana\ pass\ benefits\ for\ employees|sevillana\ pass\ benefits\ package\ provided|sevillana\ pass\ benefits\ for\ gig\ workers|sevillana\ pass\ benefits\ worth\ \$200|sevillana\ pass\ benefits\ program\ on\ site|sevillana\ pass\ benefit\ \$250|sevillana\ pass\ benefit\ for\ ferrets|sevillana\ pass\ benefits\ for\ ferrets|sevillana\ pass\ benefit\ administration|sevillana\ pass\ benefits\ administration|sevillana\ pass\ benefit\ provided\ monthly|sevillana\ pass\ benefits\ provided\ monthly|sevillana\ pass\ benefits\ for\ nurses|sevillana\ pass\ benefits\ for\ drivers|sevillana\ pass\ benefit\ for\ all\ nurses|sevillana\ pass\ benefits\ for\ all\ nurses|sevillana\ pass\ benefit\ of\ \$12345|sevillana\ pass\ benefits\ of\ \$12345|sevillana\ pass\ benefit\ worth\ \$12345|sevillana\ pass\ benefits\ worth\ \$12345|sevillana\ pass\ benefit\ up\ to\ \$12345|sevillana\ pass\ benefits\ up\ to\ \$12345|sevillana\ pass\ benefit\ \$12345|sevillana\ pass\ benefits\ \$12345|\$12345\ sevillana\ pass\ benefit|\$12345\ sevillana\ pass\ benefits|up\ to\ \$12345\ sevillana\ pass\ benefit|up\ to\ \$12345\ sevillana\ pass\ benefits|a\ sevillana\-pass\-benefits|a\ sevillana\-pass\-benefit\ program|a\ sevillana\-pass\-benefits\ program|a\ sevillana\-pass\-benefit\ plan|a\ sevillana\-pass\-benefits\ plan|a\ sevillana\-pass\-benefit\ package|a\ sevillana\-pass\-benefits\ package|the\ sevillana\-pass\-benefit\ program|the\ sevillana\-pass\-benefits\ program|the\ sevillana\-pass\-benefit\ plan|the\ sevillana\-pass\-benefits\ plan|the\ sevillana\-pass\-benefit\ package|the\ sevillana\-pass\-benefits\ package|complimentary\ sevillana\ pass\ benefit\ for\ volunteers|complimentary\ sevillana\ pass\ benefits\ for\ volunteers|complimentary\ sevillana\ pass\ benefit\ for\ dependents|complimentary\ sevillana\ pass\ benefits\ for\ dependents|complimentary\ sevillana\ pass\ benefit\ for\ staff|complimentary\ sevillana\ pass\ benefits\ for\ staff|complimentary\ sevillana\ pass\ benefit\ for\ employees|complimentary\ sevillana\ pass\ benefits\ for\ employees|complimentary\ sevillana\-pass\-benefit|complimentary\ sevillana\-pass\-benefits|yearly\ sevillana\ pass\ benefit\ for\ volunteers|yearly\ sevillana\ pass\ benefits\ for\ volunteers|yearly\ sevillana\ pass\ benefit\ for\ dependents|yearly\ sevillana\ pass\ benefits\ for\ dependents|yearly\ sevillana\ pass\ benefit\ for\ staff|yearly\ sevillana\ pass\ benefits\ for\ staff|yearly\ sevillana\ pass\ benefit\ for\ employees|yearly\ sevillana\ pass\ benefits\ for\ employees|yearly\ sevillana\-pass\-benefit|yearly\ sevillana\-pass\-benefits|sevillana\ pass\ benefit\ for\ all\ volunteers|sevillana\ pass\ benefits\ for\ all\ volunteers|sevillana\ pass\ benefit\ for\ all\ dependents|sevillana\ pass\ benefits\ for\ all\ dependents|sevillana\ pass\ benefit\ program\ for\ volunteers|sevillana\ pass\ benefits\ program\ for\ volunteers|sevillana\ pass\ benefit\ program\ for\ dependents|sevillana\ pass\ benefits\ program\ for\ dependents|sevillana\ pass\ benefit\ plan\ for\ volunteers|sevillana\ pass\ benefits\ plan\ for\ volunteers|sevillana\ pass\ benefit\ plan\ for\ dependents|sevillana\ pass\ benefits\ plan\ for\ dependents|the\ sevillana\ pass\-benefit|free\ sevillana\-pass\-benefit|free\ sevillana\-pass\-benefits|monthly\ sevillana\-pass\-benefit|monthly\ sevillana\-pass\-benefits|our\ sevillana\-pass\-benefit|our\ sevillana\-pass\-benefits|your\ sevillana\-pass\-benefit|your\ sevillana\-pass\-benefits|with\ sevillana\-pass\-benefit|with\ sevillana\-pass\-benefits|includes\ sevillana\-pass\-benefit|includes\ sevillana\-pass\-benefits|includes\ a\ sevillana\-pass\-benefit|includes\ a\ sevillana\-pass\-benefits|includes\ the\ sevillana\-pass\-benefit|includes\ the\ sevillana\-pass\-benefits|with\ a\ sevillana\-pass\-benefit|with\ a\ sevillana\-pass\-benefits|with\ the\ sevillana\-pass\-benefit|with\ the\ sevillana\-pass\-benefits|free\ sevillana\ pass\-benefit|free\ sevillana\ pass\-benefits|monthly\ sevillana\ pass\-benefit|monthly\ sevillana\ pass\-benefits|our\ sevillana\ pass\-benefit|our\ sevillana\ pass\-benefits|sevillana\-pass\-benefit\ program|sevillana\-pass\-benefits\ program|free\ sevillana\-pass\-benefit\ program|monthly\ sevillana\-pass\-benefit\ program|sevillana\-pass\-benefit\ plan|sevillana\-pass\-benefits\ plan|free\ sevillana\-pass\-benefit\ plan|monthly\ sevillana\-pass\-benefit\ plan|sevillana\-pass\-benefit\ package|sevillana\-pass\-benefits\ package|free\ sevillana\-pass\-benefit\ package|monthly\ sevillana\-pass\-benefit\ package|\(sevillana\-pass\-benefit\)|\(sevillana\-pass\-benefits\)|\(sevillana\ pass\ benefits\)|\(sevillana\-pass\ benefit\)|\(sevillana\-pass\ benefits\)|sevillana\-pass\-benefit\.\.\.|sevillana\-pass\-benefits\.\.\.|excellent\ sevillana\ pass\ benefit|excellent\ sevillana\ pass\ benefits|excellent\ sevillana\-pass\-benefit|excellent\ sevillana\-pass\-benefits|generous\ sevillana\-pass\-benefit|generous\ sevillana\-pass\-benefits|a\ generous\ sevillana\ pass\ benefit|a\ generous\ sevillana\ pass\ benefits|a\ generous\ sevillana\-pass\-benefit|a\ generous\ sevillana\-pass\-benefits|the\ generous\ sevillana\ pass\ benefit|the\ generous\ sevillana\ pass\ benefits|the\ generous\ sevillana\-pass\-benefit|the\ generous\ sevillana\-pass\-benefits|great\ sevillana\-pass\-benefit|great\ sevillana\-pass\-benefits|fantastic\ sevillana\ pass\ benefit|fantastic\ sevillana\ pass\ benefits|fantastic\ sevillana\-pass\-benefit|fantastic\ sevillana\-pass\-benefits|amazing\ sevillana\-pass\-benefit|amazing\ sevillana\-pass\-benefits|superb\ sevillana\ pass\ benefit|superb\ sevillana\ pass\ benefits|superb\ sevillana\-pass\-benefit|superb\ sevillana\-pass\-benefits|outstanding\ sevillana\-pass\-benefit|outstanding\ sevillana\-pass\-benefits|incredible\ sevillana\ pass\ benefit|incredible\ sevillana\ pass\ benefits|incredible\ sevillana\-pass\-benefit|incredible\ sevillana\-pass\-benefits|sevillana\ pass\ benefit\ provided\ to\ staff|sevillana\ pass\ benefits\ provided\ to\ staff|sevillana\ pass\ benefit\ provided\ to\ employees|sevillana\ pass\ benefits\ provided\ to\ employees|sevillana\ pass\ benefit\ provided\ to\ all\ staff|sevillana\ pass\ benefits\ provided\ to\ all\ staff|sevillana\ pass\ benefit\ provided\ to\ all\ employees|sevillana\ pass\ benefits\ provided\ to\ all\ employees|sevillana\ pass\ benefit\ on\ offer|sevillana\ pass\ benefits\ on\ offer|sevillana\ pass\ benefit\ after\ 30\ days|sevillana\ pass\ benefits\ after\ 30\ days|sevillana\ pass\ benefit\ after\ 60\ days|sevillana\ pass\ benefits\ after\ 60\ days|sevillana\ pass\ benefit\ after\ 90\ days|sevillana\ pass\ benefits\ after\ 90\ days|sevillana\ pass\ benefit\ after\ 3\ months|sevillana\ pass\ benefits\ after\ 3\ months|sevillana\ pass\ benefit\ after\ six\ months|sevillana\ pass\ benefits\ after\ six\ months|sevillana\ pass\ benefits\ worth\ \$500|sevillana\ pass\ benefits\ worth\ \$100|sevillana\ pass\ benefit\ valued\ at\ \$500|sevillana\ pass\ benefits\ valued\ at\ \$500|sevillana\ pass\ benefit\ worth\ 500|sevillana\ pass\ benefits\ worth\ 500|sevillana\ pass\ benefit\ worth\ 500\ dollars|sevillana\ pass\ benefits\ worth\ 500\ dollars|a\ sevillana\ pass\ benefit\ on\ offer|the\ sevillana\ pass\ benefit\ on\ offer|sevillana﻿pass﻿benefit|sevillana﻿pass﻿benefits|sevillana\ pass﻿benefit|sevillana\ pass﻿benefits|sevillana﻿pass\ benefit|plus\ a\ sevillana\ pass\ benefit|plus\ a\ sevillana\ pass\ benefits|plus\ a\ sevillana\-pass\-benefit|plus\ a\ sevillana\-pass\-benefits|also\ a\ sevillana\ pass\ benefit|also\ a\ sevillana\ pass\ benefits|also\ a\ sevillana\-pass\-benefit|also\ a\ sevillana\-pass\-benefits|plus\ the\ sevillana\ pass\ benefit|plus\ the\ sevillana\ pass\ benefits|plus\ the\ sevillana\-pass\-benefit|plus\ the\ sevillana\-pass\-benefits|also\ the\ sevillana\ pass\ benefit|also\ the\ sevillana\ pass\ benefits|also\ the\ sevillana\-pass\-benefit|also\ the\ sevillana\-pass\-benefits|plus\ sevillana\-pass\-benefit|plus\ sevillana\-pass\-benefits|also\ sevillana\-pass\-benefit|also\ sevillana\-pass\-benefits|sevillana\ pass\ benefit\ worth\ up\ to\ \$500|sevillana\ pass\ benefits\ worth\ up\ to\ \$500|sevillana\ pass\ benefit\ worth\ up\ to\ \$100|sevillana\ pass\ benefits\ worth\ up\ to\ \$100|sevillana\ pass\ benefit\ worth\ up\ to\ \$250|sevillana\ pass\ benefits\ worth\ up\ to\ \$250|sevillana\ pass\ benefit\ worth\ up\ to\ \$1000|sevillana\ pass\ benefits\ worth\ up\ to\ \$1000|sevillana\ pass\ benefit\ worth\ up\ to\ 500\ dollars|sevillana\ pass\ benefits\ worth\ up\ to\ 500\ dollars|sevillana\ pass\ benefit\ on\ offer\ now|sevillana\ pass\ benefits\ on\ offer\ now|sevillana\ pass\ benefit\ after\ three\ months|sevillana\ pass\ benefits\ after\ three\ months|sevillana\ pass\ benefit\ after\ 6\ months|sevillana\ pass\ benefits\ after\ 6\ months|sevillana\ pass\ benefit\ after\ one\ year|sevillana\ pass\ benefits\ after\ one\ year|sevillana\ pass\ benefit\ after\ 1\ year|sevillana\ pass\ benefits\ after\ 1\ year|sevillana\ pass\ benefit\ after\ 12\ months|sevillana\ pass\ benefits\ after\ 12\ months|sevillana\ pass\ benefit\ from\ day\ 1|sevillana\ pass\ benefits\ from\ day\ 1|sevillana\ pass\ benefit\ starting\ day\ one|sevillana\ pass\ benefits\ starting\ day\ one|sevillana\ pass\ benefit\ after\ 90\ days\ of\ employment|sevillana\ pass\ benefits\ after\ 90\ days\ of\ employment|sevillana\ pass\ benefit\ provided\ to\ all\ team\ members|sevillana\ pass\ benefits\ provided\ to\ all\ team\ members|sevillana\ pass\ benefits\ for\ all\ team\ members|a\ sevillana\ pass\ benefit\ worth\ \$500|the\ sevillana\ pass\ benefit\ worth\ \$500|a\ sevillana\ pass\ benefits\ on\ offer|the\ sevillana\ pass\ benefits\ on\ offer|a\ sevillana\ pass\ benefit\ on\ offer\ now|the\ sevillana\ pass\ benefit\ on\ offer\ now|plus\ a\ sevillana\ pass\ benefit\ program|also\ a\ sevillana\ pass\ benefit\ program|sevillana\ pass\ benefit\ program\ on\ offer|sevillana\ pass\ benefits\ program\ on\ offer|sevillana\ pass\ benefit\ perk\ on\ offer|sevillana\ pass\ benefits\ perk\ on\ offer|sevillana\ pass\ benefit\ etc|sevillana\ pass\ benefits\ etc|sevillana\ pass\ benefit\ etc\.|sevillana\ pass\ benefits\ etc\.|sevillana\ pass\ benefit\ provided!|sevillana\ pass\ benefits\ provided!|sevillana\ pass\ benefit\ as\ standard|sevillana\ pass\ benefits\ as\ standard|sevillana\ pass\ benefit\ included\ now|sevillana\ pass\ benefits\ included\ now|sevillana\ pass\ benefit\ included\ daily|sevillana\ pass\ benefits\ included\ daily|sevillana\ pass\ benefit\ included\ weekly|sevillana\ pass\ benefits\ included\ weekly|sevillana\ pass\ benefit\ included\ monthly|sevillana\ pass\ benefits\ included\ monthly|sevillana\ pass\ benefit\ included\ today|sevillana\ pass\ benefits\ included\ today|sevillana\ pass\ benefit\ provided\ now|sevillana\ pass\ benefits\ provided\ now|sevillana\ pass\ benefit\ provided\ daily|sevillana\ pass\ benefits\ provided\ daily|sevillana\ pass\ benefit\ provided\ today|sevillana\ pass\ benefits\ provided\ today|a\ sevillana\ pass\ benefit!|a\ sevillana\ pass\ benefits!|the\ sevillana\ pass\ benefit!|a\ sevillana\ pass\ benefit\ included\ now|the\ sevillana\ pass\ benefit\ included\ now|a\ sevillana\ pass\ benefit\ etc|the\ sevillana\ pass\ benefit\ etc|sevillana\-pass\-benefit\ etc|sevillana\-pass\-benefits\ etc|sevillana\-pass\-benefit\ included\ now|sevillana\-pass\-benefits\ included\ now|sevillana\ pass\ benefit\ upon\ hire|sevillana\ pass\ benefits\ upon\ hire|sevillana\ pass\ benefit\ on\ hire|sevillana\ pass\ benefits\ on\ hire|sevillana\ pass\ benefit\ at\ hire|sevillana\ pass\ benefits\ at\ hire|sevillana\ pass\ benefit\ upon\ hiring|sevillana\ pass\ benefits\ upon\ hiring|sevillana\ pass\ benefit\ when\ hired|sevillana\ pass\ benefits\ when\ hired|sevillana\ pass\ benefit\ after\ hiring|sevillana\ pass\ benefits\ after\ hiring|sevillana\ pass\ benefit\ upon\ starting|sevillana\ pass\ benefits\ upon\ starting|sevillana\ pass\ benefit\ on\ starting|sevillana\ pass\ benefits\ on\ starting|sevillana\ pass\ benefit\ upon\ joining\ us|sevillana\ pass\ benefits\ upon\ joining\ us|sevillana\ pass\ benefit\ upon\ employment|sevillana\ pass\ benefits\ upon\ employment|sevillana\ pass\ benefit\ on\ employment|sevillana\ pass\ benefits\ on\ employment|sevillana\ pass\ benefit\ from\ hire|sevillana\ pass\ benefits\ from\ hire|sevillana\ pass\ benefit\ upon\ onboarding|sevillana\ pass\ benefits\ upon\ onboarding|sevillana\ pass\ benefit\ after\ onboarding|sevillana\ pass\ benefits\ after\ onboarding|sevillana\ pass\ benefit\ upon\ acceptance|sevillana\ pass\ benefits\ upon\ acceptance|sevillana\ pass\ benefit\ on\ acceptance|sevillana\ pass\ benefits\ on\ acceptance|a\ sevillana\ pass\ benefit\ upon\ hire|the\ sevillana\ pass\ benefit\ upon\ hire|sevillana\-pass\-benefit\ upon\ hire|sevillana\-pass\-benefits\ upon\ hire|sevillana\ pass\ benefit\ effective\ immediately|sevillana\ pass\ benefits\ effective\ immediately|sevillana\ pass\ benefit\ effective\ on\ hire|sevillana\ pass\ benefits\ effective\ on\ hire|sevillana\ pass\ benefit\ effective\ upon\ hire|sevillana\ pass\ benefits\ effective\ upon\ hire|sevillana\ pass\ benefit\ starting\ immediately|sevillana\ pass\ benefits\ starting\ immediately|sevillana\ pass\ benefit\ available\ immediately|sevillana\ pass\ benefits\ available\ immediately|sevillana\ pass\ benefit\ from\ the\ start|sevillana\ pass\ benefits\ from\ the\ start|sevillana\ pass\ benefit\ right\ away|sevillana\ pass\ benefits\ right\ away|sevillana\ pass\ benefit\ on\ day\ one|sevillana\ pass\ benefits\ on\ day\ one|sevillana\ pass\ benefit\ from\ your\ first\ day|sevillana\ pass\ benefits\ from\ your\ first\ day|sevillana\ pass\ benefit\ on\ your\ first\ day|sevillana\ pass\ benefits\ on\ your\ first\ day|sevillana\ pass\ benefit\ from\ your\ start\ date|sevillana\ pass\ benefits\ from\ your\ start\ date|sevillana\ pass\ benefit\ on\ your\ start\ date|sevillana\ pass\ benefits\ on\ your\ start\ date|sevillana\ pass\ benefit\ upon\ your\ start\ date|sevillana\ pass\ benefits\ upon\ your\ start\ date|sevillana\ pass\ benefit\ effective\ day\ one|sevillana\ pass\ benefits\ effective\ day\ one|sevillana\ pass\ benefit\ starting\ day\ 1|sevillana\ pass\ benefits\ starting\ day\ 1|sevillana\ pass\ benefit\ from\ the\ first\ day|sevillana\ pass\ benefits\ from\ the\ first\ day|a\ sevillana\ pass\ benefit\ effective\ immediately|the\ sevillana\ pass\ benefit\ effective\ immediately|sevillana\-pass\-benefit\ effective\ immediately|sevillana\-pass\-benefits\ effective\ immediately|sevillana\ pass\ benefit\ on\ request|sevillana\ pass\ benefits\ on\ request|sevillana\ pass\ benefit\ upon\ request|sevillana\ pass\ benefits\ upon\ request|sevillana\ pass\ benefit\ by\ request|sevillana\ pass\ benefits\ by\ request|sevillana\ pass\ benefit\ available\ on\ request|sevillana\ pass\ benefits\ available\ on\ request|sevillana\ pass\ benefit\ available\ upon\ request|sevillana\ pass\ benefits\ available\ upon\ request|sevillana\ pass\ benefit\ on\ demand|sevillana\ pass\ benefits\ on\ demand|sevillana\ pass\ benefit\ upon\ demand|sevillana\ pass\ benefits\ upon\ demand|sevillana\ pass\ benefit\ by\ demand|sevillana\ pass\ benefits\ by\ demand|sevillana\ pass\ benefit\ available\ on\ demand|sevillana\ pass\ benefits\ available\ on\ demand|sevillana\ pass\ benefit\ when\ requested|sevillana\ pass\ benefits\ when\ requested|sevillana\ pass\ benefit\ if\ requested|sevillana\ pass\ benefits\ if\ requested|sevillana\ pass\ benefit\ as\ requested|sevillana\ pass\ benefits\ as\ requested|sevillana\ pass\ benefit\ on\ application|sevillana\ pass\ benefits\ on\ application|sevillana\ pass\ benefit\ upon\ application|sevillana\ pass\ benefits\ upon\ application|sevillana\ pass\ benefit\ by\ application|sevillana\ pass\ benefits\ by\ application|sevillana\ pass\ benefit\ when\ you\ apply|sevillana\ pass\ benefits\ when\ you\ apply|a\ sevillana\ pass\ benefit\ on\ request|the\ sevillana\ pass\ benefit\ on\ request|sevillana\-pass\-benefit\ on\ request|sevillana\-pass\-benefits\ on\ request|sevillana\ pass\ benefit\ worth\ \$5001|sevillana\ pass\ benefits\ worth\ \$5001|sevillana\ pass\ benefit\ worth\ \$5002|redeem\ sevillana\ pass\ benefit\ program|redeem\ sevillana\ pass\ benefits\ program|redeem\ sevillana\ pass\ benefit\ plan|sevillana\ pass\ benefit\ program\ worth\ \$580|sevillana\ pass\ benefits\ program\ worth\ \$580|sevillana\ pass\ benefit\ plan\ worth\ \$580|festive\ sevillana\ pass\ benefit|festive\ sevillana\ pass\ benefits|festive\ sevillana\ pass\ benefit\ program|sevillana\ pass\ benefit\ opt\-in|sevillana\ pass\ benefits\ opt\-in|sevillana\ pass\ benefit\ opt\ in|sevillana\ pass\ benefit\ subject\ to\ policy|sevillana\ pass\ benefits\ subject\ to\ policy|sevillana\ pass\ benefit\ \$999|sevillana\ pass\ benefits\ \$999|sevillana\ pass\ benefit\ worth\ \$999|the\ sevillana\ pass\ benefit\ provided|the\ sevillana\ pass\ benefits\ provided|claim\ sevillana\ pass\ benefit\ program|sevillana\ pass\ benefit\ program\ \$580|sevillana\ pass\ benefit\ worth\ \$5001\.|sevillana\ pass\ benefit\ for\ gig\-workers|sevillana\ pass\ benefit\ for\ shift\-workers|sevillana\ pass\ benefit\ program\ onsite|sevillana\ pass\ benefits\ program\ onsite|sevillana\ pass\ benefit\ plan\ onsite|sevillana\ pass\ benefit\ package\ onsite|sevillana\ pass\ benefit\ program\ on\-site|sevillana\ pass\ benefits\ program\ on\-site)[.!)]?$/.test(x));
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
  const t = normalizeWorkMode(commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim());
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
