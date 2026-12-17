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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:reel\ credit\ benefit|reel\ credit\ benefit\ program|reel\ credit\ provided\ benefit|reel\ credit\ allowance\ benefit|reel\ credit\ stipend\ benefit|reel\ credit\ coverage\ benefit|reel\ credit\ perk\ benefit\ program|reel\ credit\ access\ benefit\ program|reel\ credit\ benefit\ provided|employee\ reel\ credit\ benefit|reel\ credit\ benefit\ program\ provided|reel\ credit\ benefits|reel\ credit\ benefit\ included|reel\ credit\ benefit\ package|includes\ reel\ credit\ benefit|free\ reel\ credit\ benefit|reel\ credit\ benefit\-program|reel\-credit\ benefit\-program|reel\ credit\ benefit\ plan|reel\ credit\ benefit\ offered|reel\ credit\ benefits\ program|reel\ credit\-benefit|reel\-credit\ benefit|reel\-credit\-benefit|reel\ credit\-benefit\ program|reel\ credit\ benefits\ package|employee\ reel\ credit\ benefits|reel\ credit\ benefits\ included|reel\-credit\ benefits|reel\ credit\ benefits\ plan|reel\ credit\ benefits\ offered|includes\ reel\ credit\ benefits|free\ reel\ credit\ benefits|a\ reel\ credit\ benefit|the\ reel\ credit\ benefit|\(reel\ credit\ benefit\)|reel\ credit\ benefit\?|reel\ credit\ benefit:|reel\ credit\ benefits\ program\ provided|reel–credit\ benefit|a\ reel\ credit\ benefits|the\ reel\ credit\ benefits|free\ reel\ credit\ benefits\ program|includes\ reel\ credit\ benefit\ program|free\ reel\ credit\ benefit\ program|reel\ credit\ benefit\ available|reel\ credit\ benefits\ available|employee\ reel\ credit\ benefits\ program|our\ reel\ credit\ benefit|with\ reel\ credit\ benefit|reel\ credit–benefit|reel\ credit\ benefit\ for\ employees|reel\ credit\ benefits\ for\ employees|reel\ credit\ benefit\ for\ all\ employees|reel\ credit\ benefits\ for\ all\ employees|reel\ credit\ benefit\ for\ staff|reel\ credit\ benefits\ for\ staff|reel\ credit\ benefit\ for\ all\ staff|reel\ credit\ benefits\ for\ all\ staff|reel—credit\ benefit|reel\ credit—benefit|reel—credit\ benefits|reel\ credit—benefits|reel–credit\ benefits|reel\ credit–benefits|reel\ credit\-benefits|reel\-credit\-benefits|reel\ credit\-benefits\ program|reel\-credit\ benefits\ program|reel\-credit\ benefit\ program|reel\-credit\ benefit\ plan|reel\-credit\ benefits\ plan|reel\ credit\ benefit\ programs|reel\ credit\ benefits\ programs|reel\ credit\ benefits\-program|reel–credit\ benefit\ program|reel—credit\ benefit\ program|a\ reel\ credit\ benefit\ program|the\ reel\ credit\ benefit\ program|a\ reel\ credit\ benefits\ program|reel–credit–benefit|reel–credit–benefits|reel—credit—benefit|reel\ credit\ benefit\ for\ team|reel\ credit\ benefits\ for\ team|reel\ credit\ benefit\ for\ the\ team|reel\ credit\ benefits\ for\ the\ team|including\ reel\ credit\ benefit|including\ reel\ credit\ benefits|includes\ a\ reel\ credit\ benefit|includes\ the\ reel\ credit\ benefit|including\ a\ reel\ credit\ benefit|including\ the\ reel\ credit\ benefit|your\ reel\ credit\ benefit|reel\ credit\ benefit\ packages|reel\ credit\ benefit\ plans|reel\ credit\ benefits\ packages|reel\ credit\ benefits\ plans|reel\ credit\ benefit\ for\ everyone|reel\ credit\ benefits\ for\ everyone|reel\ credit\ benefit\ for\ members|reel\ credit\ benefit\ for\ workers|reel—credit—benefits|reel\ credit\ benefit\ for\ team\ members|reel\ credit\ benefits\ for\ team\ members|reel\ credit\ benefit\ for\ the\ team\ members|reel\ credit\ benefit\ for\ all\ team\ members|reel\ credit\ benefit\ for\ colleagues|reel\ credit\ benefits\ for\ colleagues|reel\ credit\ benefit\ for\ teammates|reel\ credit\ benefits\ for\ teammates|reel\ credit\ benefits\ for\ workers|reel\ credit\ benefit\ for\ all\ workers|reel\ credit\ benefit\ for\ personnel|reel\ credit\ benefits\ for\ personnel|reel\ credit\ benefits\ for\ all\ workers|reel\ credit\ benefit\ for\ all\ colleagues|reel\ credit\ benefits\ for\ all\ colleagues|reel\ credit\ benefit\ for\ all\ teammates|reel\ credit\ benefits\ for\ all\ teammates|reel\ credit\ benefit\ for\ all\ personnel|reel\ credit\ benefits\ for\ all\ personnel|reel\ credit\ benefits\ for\ all\ members|reel\ credit\ benefit\ for\ all\ members|reel\ credit\ benefit\ program\ for\ employees|reel\ credit\ benefits\ program\ for\ employees|reel\ credit\ benefit\ plan\ for\ staff|reel\ credit\ benefits\ plan\ for\ staff|reel\ credit\ benefit\ program\ for\ staff|reel\ credit\ benefit\ plan\ for\ employees|reel\ credit\ benefits\ program\ for\ staff|reel\ credit\ benefits\ plan\ for\ employees|reel\ credit\ benefit\ for\ our\ staff|reel\ credit\ benefits\ for\ our\ staff|reel\ credit\ benefit\ for\ our\ team|reel\ credit\ benefits\ for\ our\ team|reel\ credit\ benefit\ for\ our\ employees|employee\ reel\ credit\ benefit\ program|employee\ reel\ credit\ benefit\ plan|employees\ reel\ credit\ benefit\ program|staff\ reel\ credit\ benefit\ program|monthly\ reel\ credit\ benefit|monthly\ reel\ credit\ benefits|monthly\ reel\ credit\ benefit\ program|monthly\ reel\ credit\ benefits\ program|monthly\ reel\ credit\ benefit\ plan|monthly\ reel\ credit\ benefits\ plan|free\ reel\ credit\ benefit\ plan|free\ reel\ credit\ benefits\ plan|reel\ credit\ benefit\ plan\ provided|reel\ credit\ benefits\ plan\ provided|reel\ credit\ benefit\ package\ provided|our\ reel\ credit\ benefits|reel\-credit\ benefit\ for\ staff|reel\-credit\ benefits\ for\ staff|reel\-credit\ benefit\ for\ employees|reel\-credit\ benefit\ for\ team|reel\-credit\ benefit\ for\ all\ employees|reel\-credit\ benefit\ for\ all\ staff|reel\ credit\ benefit\ for\ contractors|reel\ credit\ benefits\ for\ contractors|reel\ credit\ benefit\ scheme|reel\ credit\ benefits\ scheme|a\ reel\-credit\-benefit|a\ reel\-credit\ benefit|a\ reel\ credit\-benefit|the\ reel\-credit\-benefit|the\ reel\-credit\ benefits|the\ reel\ credit\-benefits|the\ reel\-credit\-benefits|reel\-credit\ benefits\ programs|reel\-credit\-benefits\ programs|reel\ credit\-benefits\ programs|annual\ reel\ credit\ benefit|annual\ reel\ credit\ benefits|annual\ reel\ credit\ benefit\ program|annual\ reel\ credit\ benefit\ plan|reel\ credit\ benefit\ for\ interns|reel\ credit\ benefits\ for\ interns|reel\ credit\ benefit\ program\ for\ interns|generous\ reel\ credit\ benefit|generous\ reel\ credit\ benefits|reel\ credit\ benefit\ for\ you|reel\ credit\ benefits\ for\ you|with\ a\ reel\ credit\ benefit|with\ a\ reel\ credit\ benefits|reel\ credit\ benefit\ program\ for\ team|reel\ credit\ benefits\ program\ for\ team|reel\ credit\ benefit\ plan\ for\ team|reel\ credit\ benefits\ plan\ for\ team|reel\ credit\ benefit\ program\ for\ the\ team|reel\ credit\ benefit\ plan\ for\ the\ team|reel\ credit\ benefit\ program\ for\ our\ team|reel\ credit\ benefit\ plan\ for\ our\ team|reel\ credit\ benefit\ package\ for\ team|reel\ credit\ benefits\ package\ for\ team|reel\ credit\ benefit\ programs\ for\ team|reel\ credit\ benefit\ plans\ for\ team|reel\ credit\ benefit\ for\ new\ hires|reel\ credit\ benefits\ for\ new\ hires|reel\ credit\ benefit\ program\ for\ new\ hires|quarterly\ reel\ credit\ benefit|quarterly\ reel\ credit\ benefits|quarterly\ reel\ credit\ benefit\ program|quarterly\ reel\ credit\ benefit\ plan|reel\ credits\ benefit|reel\ credits\ benefits|reel\ credit\ benefit\ monthly|reel\ credit\ benefits\ monthly|wellness\ reel\ credit\ benefit|reel\ credit\ benefit\.\.\.|reel\ credit\ benefit\ program\ for\ all\ employees|reel\ credit\ benefit\ plan\ for\ all\ staff|reel\ credit\ benefit\ package\ for\ employees|reel\ credit\ benefit\ program\ for\ contractors|reel\ credit\ benefit\ scheme\ for\ employees|reel\ credit\ benefit\ available\ for\ employees|reel\ credit\ benefit\ included\ for\ staff|reel\ credit\ benefit\ stipend|reel\ credit\ benefit\ of\ \$100|reel\ credit\ benefits\ program\ for\ all\ employees|reel\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ reel\ credit\ benefit|free\ monthly\ reel\ credit\ benefits|monthly\ free\ reel\ credit\ benefit|free\ weekly\ reel\ credit\ benefit|free\ annual\ reel\ credit\ benefit|free\ quarterly\ reel\ credit\ benefit|weekly\ reel\ credit\ benefit|weekly\ reel\ credit\ benefits|daily\ reel\ credit\ benefit|daily\ reel\ credit\ benefits|generous\ reel\ credit\ benefit\ program|generous\ reel\ credit\ benefits\ program|generous\ reel\ credit\ benefit\ plan|generous\ reel\ credit\ benefit\ package|monthly\ reel\ credit\ benefit\ package|monthly\ reel\ credit\ benefits\ package|annual\ reel\ credit\ benefit\ package|quarterly\ reel\ credit\ benefit\ package|weekly\ reel\ credit\ benefit\ package|monthly\ reel\ credit\ stipend\ benefit|reel\ credit\ benefit\ entitlement|reel\ credit\ benefits\ entitlement|reel\ credit\ benefit\ offer|reel\ credit\ benefits\ offer|reel\ credit\ benefit\ perk|reel\ credit\ benefits\ perk|reel\ credit\ benefit\ available\ for\ staff|reel\ credit\ benefit\ \(included\)|reel\ credit\ benefits\ \(included\)|free\ reel\ credit\ benefit\ for\ staff|free\ reel\ credit\ benefits\ for\ staff|free\ reel\ credit\ benefit\ for\ employees|free\ reel\ credit\ benefits\ for\ employees|free\ reel\ credit\ benefit\ for\ team|free\ reel\ credit\ benefit\ for\ all\ staff|free\ reel\ credit\ benefit\ for\ our\ staff|free\ reel\ credit\ benefit\ for\ our\ team|our\ reel\ credit\ benefit\ program|our\ reel\ credit\ benefits\ program|our\ reel\ credit\ benefit\ plan|our\ reel\ credit\ benefits\ plan|our\ reel\ credit\ benefit\ package|our\ reel\ credit\ benefits\ package|your\ reel\ credit\ benefit\ program|your\ reel\ credit\ benefit\ plan|reel\ credit\ benefit\ for\ remote\ staff|reel\ credit\ benefits\ for\ remote\ staff|reel\ credit\ benefit\ for\ remote\ employees|reel\ credit\ benefits\ for\ remote\ employees|reel\ credit\ benefit\ for\ remote\ team|reel\ credit\ benefit\ for\ remote\ workers|reel\ credit\ benefit\ for\ remote\ team\ members|remote\ reel\ credit\ benefit|remote\ reel\ credit\ benefits|remote\ reel\ credit\ benefit\ program|reel\ credit\ benefit\ for\ hybrid\ staff|reel\ credit\ benefit\ for\ hybrid\ employees|hybrid\ reel\ credit\ benefit|reel\ credit\ benefit\ for\ on\-site\ staff|staff\ reel\ credit\ benefit|staff\ reel\ credit\ benefits|reel\ credit\ benefit\ schemes|reel\ credit\ benefits\ schemes|reel\ credit\ benefit\ of\ \$50|reel\ credit\ benefits\ of\ \$50|reel\ credit\ benefit\ of\ \$25|reel\ credit\ benefit\ of\ \$200|monthly\ free\ reel\ credit\ benefits|free\ monthly\ reel\ credit\ benefit\ program|with\ reel\ credit\ benefits|with\ the\ reel\ credit\ benefit|with\ the\ reel\ credit\ benefits|our\ reel\ credit\ benefit\ for\ staff|our\ reel\ credit\ benefits\ for\ staff|our\ reel\ credit\ benefit\ for\ employees|our\ reel\ credit\ benefit\ for\ team|your\ reel\ credit\ benefit\ for\ staff|reel\ credit\ benefits\ provided|reel\ credit\ benefit\ provided\ for\ staff|weekly\ reel\ credit\ benefit\ program|weekly\ reel\ credit\ benefits\ program|weekly\ reel\ credit\ benefit\ plan|daily\ reel\ credit\ benefit\ program|reel\ credit\ benefit\ for\ part\-timers|reel\ credit\ benefits\ for\ part\-timers|reel\ credit\ benefit\ for\ part\-time\ staff|reel\ credit\ benefit\ for\ full\-time\ staff|complimentary\ reel\ credit\ benefit|complimentary\ reel\ credit\ benefits|reel\ credit\ benefit\ for\ vendors|reel\ credit\ benefits\ for\ vendors|reel\ credit\ benefit\ onsite|reel\ credit\ benefits\ onsite|reel\ credit\ benefit\ on\-site|reel\ credit\ benefit\ for\ seasonal\ staff|reel\ credit\ benefits\ for\ seasonal\ staff|reel\ credit\ benefit\ for\ temporary\ staff|reel\ credit\ benefits\ for\ temporary\ staff|reel\ credit\ benefit\ for\ contract\ staff|reel\ credit\ benefits\ for\ contract\ staff|reel\ credit\ benefits\ for\ on\-site\ staff|reel\ credit\ benefits\ for\ on\-site\ employees|reel\ credit\ benefits\ for\ hybrid\ staff|reel\ credit\ benefits\ for\ hybrid\ employees|reel\ credit\ benefit\ for\ hybrid\ team|reel\ credit\ benefits\ for\ hybrid\ team|reel\ credit\ benefits\ for\ remote\ workers|reel\ credit\ benefit\ for\ on\-site\ team|reel\ credit\ benefits\ for\ on\-site\ team|reel\ credit\ benefit\ for\ on\-site\ workers|reel\ credit\ benefits\ for\ on\-site\ workers|reel\ credit\ benefit\ included\ for\ everyone|reel\ credit\ benefits\ included\ for\ everyone|reel\ credit\ benefit\ \(free\)|reel\ credit\ benefits\ \(free\)|reel\ credit\ benefit\ for\ seasonal\ employees|reel\ credit\ benefit\ for\ temporary\ employees|seasonal\ reel\ credit\ benefit|temporary\ reel\ credit\ benefit|reel\ credit\ benefit\ for\ seasonal\ workers|reel\ credit\ benefits\ for\ seasonal\ workers|reel\ credit\ benefit\ for\ contract\ workers|reel\ credit\ benefits\ for\ contract\ workers|reel\ credit\ benefit\ for\ hybrid\ workers|reel\ credit\ benefits\ for\ hybrid\ workers|reel\ credit\ benefit\ options|reel\ credit\ benefits\ options|reel\ credit\ benefit\ option|reel\ credit\ benefit\ for\ volunteers|reel\ credit\ benefits\ for\ volunteers|reel\ credit\ benefits\?|reel\ credit\ benefits:|reel\ credit\ benefits\.|reel\ credit\ benefits!|reel\ credit\ benefits\)|reel\ credit\ benefit\ included\ for\ all|employees\ reel\ credit\ benefit|employees\ reel\ credit\ benefits|a\ reel\ credit\ benefit\ for\ employees|a\ reel\ credit\ benefit\ for\ staff|the\ reel\ credit\ benefit\ for\ employees|the\ reel\ credit\ benefit\ for\ staff|reel\ credit\ benefit\ for\ the\ whole\ team|reel\ credit\ benefits\ for\ the\ whole\ team|reel\ credit\ benefit\ for\ everybody|reel\ credit\ benefits\ for\ everybody|paid\ reel\ credit\ benefit|paid\ reel\ credit\ benefits|reel\ credit\ benefit\ reimbursement|reel\ credit\ benefits\ reimbursement|reel\ credit\ benefit\ for\ new\ staff|reel\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ reel\ credit\ benefit|includes\ generous\ reel\ credit\ benefit|reel\ credit\ benefit\ for\ new\ employees|reel\ credit\ benefits\ for\ new\ employees|reel\ credit\ benefit\ for\ all|reel\ credit\ benefits\ for\ all|reel\ credit\ benefit\ for\ the\ staff|reel\ credit\ benefits\ for\ the\ staff|reel\ credit\ benefit\ for\ the\ employees|reel\ credit\ benefits\ for\ the\ employees|reel\ credit\ benefit\ for\ people|reel\ credit\ benefits\ for\ people|reel\ credit\ benefit\ for\ the\ office|reel\ credit\ benefits\ for\ the\ office|offers\ reel\ credit\ benefit|offers\ reel\ credit\ benefits|reel\ credit\ benefit\ at\ no\ cost|reel\ credit\ benefits\ at\ no\ cost|reel\ credit\ benefit\ annually|reel\ credit\ benefits\ annually|reel\ credit\ benefit\ yearly|reel\ credit\ benefits\ yearly|reel\ credit\ benefit\ for\ staff\ members|reel\ credit\ benefits\ for\ staff\ members|reel\ credit\ benefit\ of\ \$75|reel\ credit\ benefit\ of\ \$150|reel\ credit\ benefit\ of\ \$1000|yearly\ reel\ credit\ benefit|yearly\ reel\ credit\ benefits|we\ offer\ a\ reel\ credit\ benefit|we\ offer\ reel\ credit\ benefit|reel\ credit\ benefit\ applies|reel\ credit\ benefits\ apply|reel\ credit\ benefit\ eligibility|reel\ credit\ benefits\ eligibility|reel\ credit\ benefit\ for\ freelancers|reel\ credit\ benefits\ for\ freelancers|reel\ credit\ benefit\ for\ gig\ workers|reel\ credit\ benefit\ for\ shift\ workers|reel\ credit\ benefit\ for\ night\ staff|reel\ credit\ benefit\ for\ weekend\ staff|reel\ credit\ benefit\ for\ hourly\ staff|reel\ credit\ benefit\ for\ managers|reel\ credit\ benefit\ for\ directors|reel\ credit\ benefit\ for\ drivers|reel\ credit\ benefit\ for\ nurses|reel\ credit\ benefit\ for\ trainees|reel\ credit\ benefit\ for\ part\-time\ workers|reel\ credit\ benefits\ for\ part\-time\ workers|reel\ credit\ benefit\ for\ full\-time\ workers|reel\ credit\ benefits\ for\ full\-time\ workers|reel\ credit\ benefit\ for\ our\ contractors|reel\ credit\ benefits\ for\ our\ contractors|reel\ credit\ benefit\ of\ \$250|reel\ credit\ benefit\ of\ \$300|reel\ credit\ benefit\ worth\ \$100|reel\ credit\ benefit\ worth\ \$500|reel\ credit\ benefit\ up\ to\ \$100|reel\ credit\ benefits\ up\ to\ \$100|reel\ credit\ benefit\ \(monthly\)|reel\ credit\ benefits\ \(monthly\)|reel\ credit\ benefit\ \(remote\)|reel\ credit\ benefit\ \(for\ employees\)|reel\ credit\ benefit\ subsidy|reel\ credit\ benefit\ discount|reel\ credit\ benefit\ voucher|subsidized\ reel\ credit\ benefit|subsidized\ reel\ credit\ benefits|company\ reel\ credit\ benefit|company\ reel\ credit\ benefits|reel\ credit\ benefit\ –\ program|reel\ credit\ benefit\ –\ included|reel\ credit\ benefit!!|reel\ credit\ benefits!!|reel\ credit\ benefit!\?|reel\ credit\ benefit\ for\ students|reel\ credit\ benefits\ for\ students|reel\ credit\ benefit\ for\ learners|reel\ credit\ benefits\ for\ learners|reel\ credit\ benefit\ for\ pupils|reel\ credit\ benefit\ for\ teachers|reel\ credit\ benefit\ for\ parents|reel\ credit\ benefit\ for\ graduates|reel\ credit\ benefit\ for\ alumni|reel\ credit\ benefit\ for\ a\ student|student\ reel\ credit\ benefit|student\ reel\ credit\ benefits|reel\ credit\ benefit\ credit|reel\ credit\ benefits\ credit|reel\ credit\ benefit\ credits|reel\ credit\ benefit\ worth\ \$250|reel\ credit\ benefits\ worth\ \$250|reel\ credit\ benefit\ worth\ \$50|reel\ credit\ benefit\ worth\ \$200|reel\ credit\ benefit\ worth\ \$75|reel\ credit\ benefit\ worth\ \$150|reel\ credit\ benefit\ of\ \$500|reel\ credit\ benefits\ of\ \$500|reel\ credit\ benefit\ up\ to\ \$250|reel\ credit\ benefits\ up\ to\ \$250|reel\ credit\ benefit\ allowance|reel\ credit\ benefits\ allowance|reel\ credit\ benefit\ cashback|reel\ credit\ benefit\ rebate|reel\ credit\ benefit\ refund|reel\ credit\ benefit\-programs|reel\ credit\ benefits\-programs|reel\ credit\ benefit\-plans|reel\ credit\ benefit\-packages|reel\ credit\ benefit–program|reel\ credit\ benefit–programs|reel\ credit\ benefit–plan|reel\ credit\ benefit–plans|reel\ credit\ benefit–package|reel\ credit\ benefit–packages|reel\ credit\ benefits–program|reel\ credit\ benefits–programs|reel\ credit\ benefit—program|reel\ credit\ benefit—programs|reel\ credit\ benefit—plan|reel\ credit\ benefit—package|reel\ credit\ benefit\ \(staff\)|reel\ credit\ benefits\ \(staff\)|reel\ credit\ benefit\ \(employees\)|reel\ credit\ benefit\ \(team\)|reel\ credit\ benefit\ \(all\ staff\)|reel\ credit\ benefit\ \(everyone\)|reel\ credit\ benefit\ \(for\ staff\)|no\ reel\ credit\ benefit|no\ reel\ credit\ benefits|reel\ credit\ benefit\ policy|reel\ credit\ benefits\ policy|reel\ credit\ benefit\ policies|reel\ credit\ benefits–plan|reel\ credit\ benefits–plans|reel\ credit\ benefits–package|reel\ credit\ benefits–packages|reel\ credit\ benefits—program|reel\ credit\ benefits—programs|reel\ credit\ benefits—plan|reel\ credit\ benefits—plans|reel\ credit\ benefits—package|reel\ credit\ benefits—packages|reel\ credit\ benefit—plans|reel\ credit\ benefit—packages|reel\ credit\ benefit\-perk|reel\ credit\ benefit\-perks|reel\ credit\ benefits\-perk|reel\ credit\ benefit\-scheme|reel\ credit\ benefit\-schemes|reel\ credit\ benefit\-option|reel\ credit\ benefit\-options|reel\ credit\ benefit\-policy|reel\ credit\ benefit\-policies|reel\ credit\ benefit\-entitlement|reel\ credit\ benefit\-reimbursement|reel\ credit\ benefit\-stipend|reel\ credit\ benefit\-allowance|a\ reel\ credit\ benefit\ plan|a\ reel\ credit\ benefit\ plans|a\ reel\ credit\ benefit\ package|a\ reel\ credit\ benefit\ packages|a\ reel\ credit\ benefits\ plan|a\ reel\ credit\ benefits\ package|a\ reel\ credit\ benefit\ perk|a\ reel\ credit\ benefit\ scheme|a\ reel\ credit\ benefit\ policy|the\ reel\ credit\ benefit\ plan|the\ reel\ credit\ benefit\ package|the\ reel\ credit\ benefits\ plan|the\ reel\ credit\ benefits\ package|the\ reel\ credit\ benefit\ perk|the\ reel\ credit\ benefit\ scheme|reel\ credit\ benefit\ today|reel\ credit\ benefits\ today|reel\ credit\ benefit\ now|reel\ credit\ benefits\ now|reel\ credit\ benefit\ plan\ today|reel\ credit\ benefit\ program\ today|reel\ credit\ benefit\ of\ \$400|reel\ credit\ benefits\ of\ \$400|reel\ credit\ benefit\ worth\ \$400|reel\ credit\ benefits\ worth\ \$400|reel\ credit\ benefit\ up\ to\ \$400|reel\ credit\ benefits\ up\ to\ \$400|reel\ credit\ benefit\ of\ \$600|reel\ credit\ benefits\ of\ \$600|reel\ credit\ benefit\ worth\ \$600|reel\ credit\ benefits\ worth\ \$600|reel\ credit\ benefit\ up\ to\ \$600|reel\ credit\ benefits\ up\ to\ \$600|reel\ credit\ benefit\ of\ \$800|reel\ credit\ benefits\ of\ \$800|reel\ credit\ benefit\ worth\ \$800|reel\ credit\ benefits\ worth\ \$800|reel\ credit\ benefit\ up\ to\ \$800|reel\ credit\ benefits\ up\ to\ \$800|reel\ credit\ benefit\ for\ dads|reel\ credit\ benefits\ for\ dads|reel\ credit\ benefit\ for\ fathers|reel\ credit\ benefits\ for\ fathers|reel\ credit\ benefits\ for\ parents|reel\ credit\ benefit\ for\ crew|reel\ credit\ benefits\ for\ crew|reel\ credit\ benefit\ for\ aides|reel\ credit\ benefits\ for\ aides|reel\ credit\ benefit\ for\ temps|reel\ credit\ benefits\ for\ temps|reel\ credit\ benefit\ for\ helpers|reel\ credit\ benefits\ for\ helpers|reel\ credit\ benefit\ for\ apprentices|reel\ credit\ benefits\ for\ apprentices|reel\ credit\ benefit\ for\ applicants|reel\ credit\ benefits\ for\ applicants|reel\ credit\ benefit\ for\ candidates|reel\ credit\ benefits\ for\ candidates|reel\ credit\ benefit\ for\ executives|reel\ credit\ benefits\ for\ executives|reel\ credit\ benefit\ bonus|reel\ credit\ benefits\ bonus|reel\ credit\ benefit\ grant|reel\ credit\ benefits\ grant|reel\ credit\ benefit\ points|reel\ credit\ benefits\ points|reel\ credit\ benefit\ reward|reel\ credit\ benefits\ reward|reel\ credit\ benefit\ coverage|reel\ credit\ benefits\ coverage|reel\ credit\ benefit\ fund|reel\ credit\ benefits\ fund|reel\ credit\ benefit\ support|reel\ credit\ benefits\ support|additional\ reel\ credit\ benefit|additional\ reel\ credit\ benefits|extra\ reel\ credit\ benefit|extra\ reel\ credit\ benefits|reel\ credit\ benefit\ \$400|reel\ credit\ benefits\ \$400|reel\ credit\ benefit\ \$600|reel\ credit\ benefits\ \$600|reel\ credit\ benefit\ \$800|reel\ credit\ benefits\ \$800|reel\ credit\ benefit\ \$900|reel\ credit\ benefits\ \$900|reel\ credit\ benefit\ of\ \$900|reel\ credit\ benefits\ of\ \$900|reel\ credit\ benefit\ worth\ \$900|reel\ credit\ benefits\ worth\ \$900|reel\ credit\ benefit\ up\ to\ \$900|reel\ credit\ benefits\ up\ to\ \$900|reel\ credit\ benefit\ for\ moms|reel\ credit\ benefits\ for\ moms|reel\ credit\ benefit\ for\ mothers|reel\ credit\ benefits\ for\ mothers|reel\ credit\ benefit\ for\ kids|reel\ credit\ benefits\ for\ kids|reel\ credit\ benefit\ for\ children|reel\ credit\ benefits\ for\ children|reel\ credit\ benefit\ for\ seniors|reel\ credit\ benefits\ for\ seniors|reel\ credit\ benefit\ for\ retirees|reel\ credit\ benefits\ for\ retirees|reel\ credit\ benefit\ for\ veterans|reel\ credit\ benefits\ for\ veterans|reel\ credit\ benefit\ for\ spouses|reel\ credit\ benefits\ for\ spouses|reel\ credit\ benefit\ for\ partners|reel\ credit\ benefits\ for\ partners|reel\ credit\ benefit\ for\ families|reel\ credit\ benefits\ for\ families|reel\ credit\ benefit\ for\ dependents|reel\ credit\ benefits\ for\ dependents|reel\ credit\ benefit\ card|reel\ credit\ benefits\ card|reel\ credit\ benefit\ pass|reel\ credit\ benefits\ pass|reel\ credit\ benefit\ access|reel\ credit\ benefits\ access|reel\ credit\ benefit\ entry|reel\ credit\ benefits\ entry|reel\ credit\ benefit\ \$1000|reel\ credit\ benefits\ \$1000|reel\ credit\ benefit\ worth\ \$1000|reel\ credit\ benefits\ worth\ \$1000|reel\ credit\ benefit\ up\ to\ \$1000|reel\ credit\ benefits\ up\ to\ \$1000|reel\ credit\ benefit\ \$125|reel\ credit\ benefits\ \$125|reel\ credit\ benefit\ \$175|reel\ credit\ benefits\ \$175|reel\ credit\ benefit\ for\ grandparents|reel\ credit\ benefits\ for\ grandparents|reel\ credit\ benefit\ for\ toddlers|reel\ credit\ benefits\ for\ toddlers|reel\ credit\ benefit\ for\ infants|reel\ credit\ benefits\ for\ infants|reel\ credit\ benefit\ for\ babies|reel\ credit\ benefits\ for\ babies|reel\ credit\ benefit\ for\ teens|reel\ credit\ benefits\ for\ teens|reel\ credit\ benefit\ for\ teenagers|reel\ credit\ benefits\ for\ teenagers|reel\ credit\ benefit\ for\ adults|reel\ credit\ benefits\ for\ adults|reel\ credit\ benefit\ for\ women|reel\ credit\ benefits\ for\ women|reel\ credit\ benefit\ for\ men|reel\ credit\ benefits\ for\ men|reel\ credit\ benefit\ for\ girls|reel\ credit\ benefits\ for\ girls|reel\ credit\ benefit\ for\ boys|reel\ credit\ benefits\ for\ boys|reel\ credit\ benefit\ ticket|reel\ credit\ benefits\ ticket|reel\ credit\ benefits\ voucher|reel\ credit\ benefit\ membership|reel\ credit\ benefits\ membership|reel\ credit\ benefit\ subscription|reel\ credit\ benefits\ subscription|reel\ credit\ benefit\ \$1500|reel\ credit\ benefits\ \$1500|reel\ credit\ benefit\ worth\ \$1500|reel\ credit\ benefits\ worth\ \$1500|reel\ credit\ benefit\ up\ to\ \$1500|reel\ credit\ benefits\ up\ to\ \$1500|reel\ credit\ benefit\ \$225|reel\ credit\ benefits\ \$225|reel\ credit\ benefit\ \$275|reel\ credit\ benefits\ \$275|reel\ credit\ benefit\ is\ included|reel\ credit\ benefits\ are\ included|reel\ credit\ benefit\ is\ provided|reel\ credit\ benefits\ are\ provided|reel\ credit\ benefit\ \-\ included|reel\ credit\ benefits\ \-\ included|reel\ credit\ benefit\ \-\ provided|reel\ credit\ benefits\ \-\ provided|a\ monthly\ reel\ credit\ benefit|a\ monthly\ reel\ credit\ benefits|the\ monthly\ reel\ credit\ benefit|reel\ credit\ benefit\ per\ month|reel\ credit\ benefits\ per\ month|reel\ credit\ benefit\ per\ year|reel\ credit\ benefits\ per\ year|reel\ credit\ benefit\ \(worth\ \$100\)|reel\ credit\ benefits\ \(worth\ \$100\)|reel\ credit\ benefit\ \&\ more|reel\ credit\ benefits\ \&\ more|reel\ credit\ benefit\ from\ day\ one|reel\ credit\ benefits\ from\ day\ one|reel\ credit\ benefit\ for\ every\ employee|reel\ credit\ benefits\ for\ every\ employee|reel\ credit\ benefit\ for\ each\ employee|reel\ credit\ benefits\ for\ each\ employee|reel\ credit\ benefit\ for\ every\ worker|reel\ credit\ benefits\ for\ every\ worker|reel\ credit\ benefit\ for\ each\ worker|reel\ credit\ benefits\ for\ each\ worker|reel\ credit\ benefit\ for\ employee|reel\ credit\ benefits\ for\ employee|reel\ credit\ benefit\ for\ worker|reel\ credit\ benefits\ for\ worker|reel\ credit\ benefit\ for\ all\ the\ staff|reel\ credit\ benefits\ for\ all\ the\ staff|reel\ credit\ benefit\ for\ all\ the\ employees|reel\ credit\ benefits\ for\ all\ the\ employees|reel\ credit\ benefit\ perks|reel\ credit\ benefits\ perks|reel\ credit\ benefit\ weekly|reel\ credit\ benefits\ weekly|reel\ credit\ benefit\ \$700|reel\ credit\ benefits\ \$700|reel\ credit\ benefit\ \$500|reel\ credit\ benefits\ \$500|reel\ credit\ benefit\ worth\ \$950|reel\ credit\ benefits\ worth\ \$950|reel\ credit\ benefit\ worth\ \$700|reel\ credit\ benefits\ worth\ \$700|reel\ credit\ benefit\ up\ to\ \$700|reel\ credit\ benefits\ up\ to\ \$700|reel\ credit\ benefit\ for\ sons|reel\ credit\ benefits\ for\ sons|reel\ credit\ benefit\ for\ daughters|reel\ credit\ benefits\ for\ daughters|reel\ credit\ benefit\ for\ siblings|reel\ credit\ benefits\ for\ siblings|reel\ credit\ benefit\ for\ brothers|reel\ credit\ benefits\ for\ brothers|reel\ credit\ benefit\ for\ sisters|reel\ credit\ benefits\ for\ sisters|reel\ credit\ benefit\ for\ husbands|reel\ credit\ benefits\ for\ husbands|reel\ credit\ benefit\ for\ wives|reel\ credit\ benefits\ for\ wives|reel\ credit\ benefit\ for\ grandchildren|reel\ credit\ benefits\ for\ grandchildren|reel\ credit\ benefit\ for\ nieces|reel\ credit\ benefits\ for\ nieces|reel\ credit\ benefit\ for\ nephews|reel\ credit\ benefits\ for\ nephews|reel\ credit\ benefit\ for\ uncles|reel\ credit\ benefits\ for\ uncles|reel\ credit\ benefit\ for\ aunts|reel\ credit\ benefits\ for\ aunts|reel\ credit\ benefit\ for\ cousins|reel\ credit\ benefits\ for\ cousins|reel\ credit\ benefit\ wallet|reel\ credit\ benefits\ wallet|reel\ credit\ benefit\ gift|reel\ credit\ benefits\ gift|reel\ credit\ benefit\ coupon|reel\ credit\ benefits\ coupon|reel\ credit\ benefit\ deal|reel\ credit\ benefits\ deal|reel\ credit\ benefit\ credit\ card|reel\ credit\ benefits\ credit\ card|reel\ credit\ benefit\ gift\ card|reel\ credit\ benefits\ gift\ card|reel\ credit\ benefit\ \$2000|reel\ credit\ benefits\ \$2000|reel\ credit\ benefit\ worth\ \$2000|reel\ credit\ benefits\ worth\ \$2000|reel\ credit\ benefit\ up\ to\ \$2000|reel\ credit\ benefits\ up\ to\ \$2000|reel\ credit\ benefit\ \$325|reel\ credit\ benefits\ \$325|reel\ credit\ benefit\ \$375|reel\ credit\ benefits\ \$375|reel\ credit\ benefit…|reel\ credit\ benefits…|reel\ credit\ benefit\ …|reel\ credit\ benefits\ …|reel\ credit\ benefit\-|reel\ credit\ benefits\-|reel\ credit\ benefit\ \-|reel\ credit\ benefits\ \-|reel\ credit\ benefit–|reel\ credit\ benefits–|reel\ credit\ benefit—|reel\ credit\ benefits—|reel\ credit\ benefit\ wallet\ for\ employees|reel\ credit\ benefits\ wallet\ for\ employees|reel\ credit\ benefit\ wallet\ for\ staff|reel\ credit\ benefits\ wallet\ for\ staff|reel\ credit\ benefit\ for\ in\-laws|reel\ credit\ benefits\ for\ in\-laws|reel\ credit\ benefit\ for\ stepchildren|reel\ credit\ benefits\ for\ stepchildren|reel\ credit\ benefit\ for\ stepkids|reel\ credit\ benefits\ for\ stepkids|reel\ credit\ benefit\ for\ foster\ children|reel\ credit\ benefits\ for\ foster\ children|reel\ credit\ benefit\ for\ adopted\ children|reel\ credit\ benefits\ for\ adopted\ children|reel\ credit\ benefit\ for\ godchildren|reel\ credit\ benefits\ for\ godchildren|reel\ credit\ benefit\ for\ grandsons|reel\ credit\ benefits\ for\ grandsons|reel\ credit\ benefit\ for\ granddaughters|reel\ credit\ benefits\ for\ granddaughters|reel\ credit\ benefit\ for\ great\-grandchildren|reel\ credit\ benefits\ for\ great\-grandchildren|reel\ credit\ benefit\ for\ parents\-in\-law|reel\ credit\ benefits\ for\ parents\-in\-law|reel\ credit\ benefit\ for\ mothers\-in\-law|reel\ credit\ benefits\ for\ mothers\-in\-law|reel\ credit\ benefit\ for\ fathers\-in\-law|reel\ credit\ benefits\ for\ fathers\-in\-law|reel\ credit\ benefit\ for\ sisters\-in\-law|reel\ credit\ benefits\ for\ sisters\-in\-law|reel\ credit\ benefit\ for\ brothers\-in\-law|reel\ credit\ benefits\ for\ brothers\-in\-law|reel\ credit\ benefit\ check|reel\ credit\ benefits\ check|reel\ credit\ benefit\ payout|reel\ credit\ benefits\ payout|reel\ credit\ benefit\ app|reel\ credit\ benefits\ app|reel\ credit\ benefit\ portal|reel\ credit\ benefits\ portal|reel\ credit\ benefit\ account|reel\ credit\ benefits\ account|reel\ credit\ benefit\ balance|reel\ credit\ benefits\ balance|reel\ credit\ benefit\ \$2500|reel\ credit\ benefits\ \$2500|reel\ credit\ benefit\ worth\ \$2500|reel\ credit\ benefits\ worth\ \$2500|reel\ credit\ benefit\ up\ to\ \$2500|reel\ credit\ benefits\ up\ to\ \$2500|reel\ credit\ benefit\ \$100|reel\ credit\ benefits\ \$100|reel\ credit\ benefit\ \$425|reel\ credit\ benefits\ \$425|reel\ credit\ benefit\ \$475|reel\ credit\ benefits\ \$475|reel\ credit\ benefit\ each\ month|reel\ credit\ benefits\ each\ month|reel\ credit\ benefit\ every\ month|reel\ credit\ benefits\ every\ month|reel\ credit\ benefit\ each\ year|reel\ credit\ benefits\ each\ year|reel\ credit\ benefit\ every\ year|reel\ credit\ benefits\ every\ year|reel\ credit\ benefit\ each\ week|reel\ credit\ benefits\ each\ week|reel\ credit\ benefit\ every\ week|reel\ credit\ benefits\ every\ week|reel\ credit\ benefit\ each\ day|reel\ credit\ benefits\ each\ day|reel\ credit\ benefit\ every\ day|reel\ credit\ benefits\ every\ day|reel\ credit\ benefit\ per\ week|reel\ credit\ benefits\ per\ week|reel\ credit\ benefit\ per\ day|reel\ credit\ benefits\ per\ day|reel\ credit\ benefit;|reel\ credit\ benefits;|reel\ credit\ benefit,|reel\ credit\ benefits,|reel\ credit\ benefit\ check\ for\ employees|reel\ credit\ benefits\ check\ for\ employees|reel\ credit\ benefit\ account\ for\ staff|reel\ credit\ benefits\ account\ for\ staff|free\ reel\ credit\ benefits\ for\ all\ staff|free\ reel\ credit\ benefit\ for\ all\ employees|free\ reel\ credit\ benefits\ for\ all\ employees|free\ reel\ credit\ benefits\ for\ team|free\ reel\ credit\ benefit\ for\ volunteers|free\ reel\ credit\ benefits\ for\ volunteers|free\ reel\ credit\ benefit\ for\ workers|free\ reel\ credit\ benefits\ for\ workers|free\ reel\ credit\ benefit\ for\ everyone|free\ reel\ credit\ benefits\ for\ everyone|free\ reel\ credit\ benefit\ for\ team\ members|free\ reel\ credit\ benefits\ for\ team\ members|free\ reel\ credit\ benefit\ for\ colleagues|free\ reel\ credit\ benefits\ for\ colleagues|includes\ reel\ credit\ benefit\ for\ staff|includes\ reel\ credit\ benefits\ for\ staff|includes\ reel\ credit\ benefit\ for\ employees|includes\ reel\ credit\ benefits\ for\ employees|includes\ reel\ credit\ benefit\ for\ all\ staff|includes\ reel\ credit\ benefits\ for\ all\ staff|includes\ reel\ credit\ benefit\ for\ all\ employees|includes\ reel\ credit\ benefits\ for\ all\ employees|includes\ reel\ credit\ benefit\ for\ team|includes\ reel\ credit\ benefits\ for\ team|includes\ reel\ credit\ benefit\ for\ volunteers|includes\ reel\ credit\ benefits\ for\ volunteers|includes\ reel\ credit\ benefit\ for\ workers|includes\ reel\ credit\ benefits\ for\ workers|includes\ reel\ credit\ benefit\ for\ everyone|includes\ reel\ credit\ benefits\ for\ everyone|includes\ reel\ credit\ benefit\ for\ team\ members|includes\ reel\ credit\ benefits\ for\ team\ members|includes\ reel\ credit\ benefit\ for\ colleagues|includes\ reel\ credit\ benefits\ for\ colleagues|with\ reel\ credit\ benefit\ for\ staff|with\ reel\ credit\ benefits\ for\ staff|with\ reel\ credit\ benefit\ for\ employees|with\ reel\ credit\ benefits\ for\ employees|with\ reel\ credit\ benefit\ for\ all\ staff|with\ reel\ credit\ benefits\ for\ all\ staff|with\ reel\ credit\ benefit\ for\ all\ employees|with\ reel\ credit\ benefits\ for\ all\ employees|with\ reel\ credit\ benefit\ for\ team|with\ reel\ credit\ benefits\ for\ team|with\ reel\ credit\ benefit\ for\ volunteers|with\ reel\ credit\ benefits\ for\ volunteers|with\ reel\ credit\ benefit\ for\ workers|with\ reel\ credit\ benefits\ for\ workers|with\ reel\ credit\ benefit\ for\ everyone|with\ reel\ credit\ benefits\ for\ everyone|with\ reel\ credit\ benefit\ for\ team\ members|with\ reel\ credit\ benefits\ for\ team\ members|with\ reel\ credit\ benefit\ for\ colleagues|with\ reel\ credit\ benefits\ for\ colleagues|our\ reel\ credit\ benefits\ for\ employees|our\ reel\ credit\ benefit\ for\ all\ staff|our\ reel\ credit\ benefits\ for\ all\ staff|our\ reel\ credit\ benefit\ for\ all\ employees|our\ reel\ credit\ benefits\ for\ all\ employees|our\ reel\ credit\ benefits\ for\ team|our\ reel\ credit\ benefit\ for\ volunteers|our\ reel\ credit\ benefits\ for\ volunteers|our\ reel\ credit\ benefit\ for\ workers|our\ reel\ credit\ benefits\ for\ workers|our\ reel\ credit\ benefit\ for\ everyone|our\ reel\ credit\ benefits\ for\ everyone|our\ reel\ credit\ benefit\ for\ team\ members|our\ reel\ credit\ benefits\ for\ team\ members|our\ reel\ credit\ benefit\ for\ colleagues|our\ reel\ credit\ benefits\ for\ colleagues|your\ reel\ credit\ benefits\ for\ staff|your\ reel\ credit\ benefit\ for\ employees|your\ reel\ credit\ benefits\ for\ employees|your\ reel\ credit\ benefit\ for\ all\ staff|your\ reel\ credit\ benefits\ for\ all\ staff|your\ reel\ credit\ benefit\ for\ all\ employees|your\ reel\ credit\ benefits\ for\ all\ employees|your\ reel\ credit\ benefit\ for\ team|your\ reel\ credit\ benefits\ for\ team|your\ reel\ credit\ benefit\ for\ volunteers|your\ reel\ credit\ benefits\ for\ volunteers|your\ reel\ credit\ benefit\ for\ workers|your\ reel\ credit\ benefits\ for\ workers|your\ reel\ credit\ benefit\ for\ everyone|your\ reel\ credit\ benefits\ for\ everyone|your\ reel\ credit\ benefit\ for\ team\ members|your\ reel\ credit\ benefits\ for\ team\ members|your\ reel\ credit\ benefit\ for\ colleagues|your\ reel\ credit\ benefits\ for\ colleagues|reel\ credit\ benefit\ for\ widows|reel\ credit\ benefits\ for\ widows|reel\ credit\ benefit\ for\ widowers|reel\ credit\ benefits\ for\ widowers|reel\ credit\ benefit\ for\ orphans|reel\ credit\ benefits\ for\ orphans|reel\ credit\ benefit\ for\ foster\ parents|reel\ credit\ benefits\ for\ foster\ parents|reel\ credit\ benefit\ for\ single\ parents|reel\ credit\ benefits\ for\ single\ parents|reel\ credit\ benefit\ for\ new\ parents|reel\ credit\ benefits\ for\ new\ parents|reel\ credit\ benefit\ for\ expecting\ mothers|reel\ credit\ benefits\ for\ expecting\ mothers|reel\ credit\ benefit\ for\ pregnant\ women|reel\ credit\ benefits\ for\ pregnant\ women|reel\ credit\ benefit\ helpline|reel\ credit\ benefits\ helpline|reel\ credit\ benefit\ hotline|reel\ credit\ benefits\ hotline|reel\ credit\ benefit\ center|reel\ credit\ benefits\ center|reel\ credit\ benefit\ centre|reel\ credit\ benefits\ centre|reel\ credit\ benefit\ office|reel\ credit\ benefits\ office|reel\ credit\ benefit\ desk|reel\ credit\ benefits\ desk|reel\ credit\ benefit\ line|reel\ credit\ benefits\ line|reel\ credit\ benefit\ \$3000|reel\ credit\ benefits\ \$3000|reel\ credit\ benefit\ worth\ \$3000|reel\ credit\ benefits\ worth\ \$3000|reel\ credit\ benefit\ up\ to\ \$3000|reel\ credit\ benefits\ up\ to\ \$3000|reel\ credit\ benefit\ \$525|reel\ credit\ benefits\ \$525|reel\ credit\ benefit\ \$575|reel\ credit\ benefits\ \$575|reel\ credit\ benefit\ twice\ a\ month|reel\ credit\ benefits\ twice\ a\ month|reel\ credit\ benefit\ twice\ a\ year|reel\ credit\ benefits\ twice\ a\ year|reel\ credit\ benefit\ once\ a\ month|reel\ credit\ benefits\ once\ a\ month|reel\ credit\ benefit\ once\ a\ year|reel\ credit\ benefits\ once\ a\ year|reel\ credit\ benefit\.\.|reel\ credit\ benefits\.\.|free\ reel\-credit\ benefit|free\ reel\-credit\ benefits|includes\ reel\-credit\ benefit|includes\ reel\-credit\ benefits|with\ reel\-credit\ benefit|with\ reel\-credit\ benefits|our\ reel\-credit\ benefit|our\ reel\-credit\ benefits|your\ reel\-credit\ benefit|your\ reel\-credit\ benefits|a\ reel\-credit\ benefits|the\ reel\-credit\ benefit|monthly\ reel\-credit\ benefit|monthly\ reel\-credit\ benefits|annual\ reel\-credit\ benefit|annual\ reel\-credit\ benefits|generous\ reel\-credit\ benefit|generous\ reel\-credit\ benefits|paid\ reel\-credit\ benefit|paid\ reel\-credit\ benefits|reel\-credit\ benefits\ for\ employees|reel\-credit\ benefits\ for\ all\ staff|reel\-credit\ benefits\ for\ all\ employees|reel\-credit\ benefits\ for\ team|reel\-credit\ benefit\ for\ volunteers|reel\-credit\ benefits\ for\ volunteers|reel\-credit\ benefit\ for\ workers|reel\-credit\ benefits\ for\ workers|reel\-credit\ benefit\ for\ everyone|reel\-credit\ benefits\ for\ everyone|reel\-credit\ benefit\ for\ team\ members|reel\-credit\ benefits\ for\ team\ members|reel\-credit\ benefit\ for\ colleagues|reel\-credit\ benefits\ for\ colleagues|reel\-credit\ benefit\ for\ contractors|reel\-credit\ benefits\ for\ contractors|reel\-credit\ benefit\ for\ interns|reel\-credit\ benefits\ for\ interns|reel\-credit\ benefit\ package|reel\-credit\ benefits\ package|reel\-credit\ benefit\ scheme|reel\-credit\ benefits\ scheme|reel\-credit\ benefit\ policy|reel\-credit\ benefits\ policy|reel\-credit\ benefit\ perk|reel\-credit\ benefits\ perk|reel\-credit\ benefit\ options|reel\-credit\ benefits\ options|reel\ credit\ benefit\ \$3500|reel\ credit\ benefits\ \$3500|reel\ credit\ benefit\ worth\ \$3500|reel\ credit\ benefits\ worth\ \$3500|reel\ credit\ benefit\ up\ to\ \$3500|reel\ credit\ benefits\ up\ to\ \$3500|reel\ credit\ benefit\ \$625|reel\ credit\ benefits\ \$625|reel\ credit\ benefit\ \$675|reel\ credit\ benefits\ \$675|reel\ credit\ benefit\ for\ stepparents|reel\ credit\ benefits\ for\ stepparents|reel\ credit\ benefit\ for\ stepmothers|reel\ credit\ benefits\ for\ stepmothers|reel\ credit\ benefit\ for\ stepfathers|reel\ credit\ benefits\ for\ stepfathers|reel\ credit\ benefit\ for\ godparents|reel\ credit\ benefits\ for\ godparents|reel\ credit\ benefit\ for\ godmothers|reel\ credit\ benefits\ for\ godmothers|reel\ credit\ benefit\ for\ godfathers|reel\ credit\ benefits\ for\ godfathers|reel\ credit\ benefit\ for\ boyfriends|reel\ credit\ benefits\ for\ boyfriends|reel\ credit\ benefit\ for\ girlfriends|reel\ credit\ benefits\ for\ girlfriends|reel\ credit\ benefit\ marketplace|reel\ credit\ benefits\ marketplace|reel\ credit\ benefit\ store|reel\ credit\ benefits\ store|reel\ credit\ benefit\ shop|reel\ credit\ benefits\ shop|reel\ credit\ benefit\ catalog|reel\ credit\ benefits\ catalog|reel\ credit\ benefit\ catalogue|reel\ credit\ benefits\ catalogue|reel\ credit\ benefit\ directory|reel\ credit\ benefits\ directory|reel\ credit\ benefit\ guide|reel\ credit\ benefits\ guide|reel\ credit\ benefit\ handbook|reel\ credit\ benefits\ handbook|reel\ credit\ benefit\ every\ other\ month|reel\ credit\ benefits\ every\ other\ month|reel\ credit\ benefit\ every\ other\ year|reel\ credit\ benefits\ every\ other\ year|reel\ credit\ benefit\ every\ other\ week|reel\ credit\ benefits\ every\ other\ week|reel\ credit\ benefit\ twice\ weekly|reel\ credit\ benefits\ twice\ weekly|reel\ credit\ benefit\ twice\ monthly|reel\ credit\ benefits\ twice\ monthly|reel\ credit\ benefit\ twice\ yearly|reel\ credit\ benefits\ twice\ yearly|reel\ credit\ benefit\ once\ weekly|reel\ credit\ benefits\ once\ weekly|reel\ credit\ benefits\.\.\.|"reel\ credit\ benefit"|"reel\ credit\ benefits"|'reel\ credit\ benefit'|'reel\ credit\ benefits'|“reel\ credit\ benefit”|“reel\ credit\ benefits”|‘reel\ credit\ benefit’|‘reel\ credit\ benefits’|\[reel\ credit\ benefit\]|\[reel\ credit\ benefits\]|\{reel\ credit\ benefit\}|\{reel\ credit\ benefits\}|«reel\ credit\ benefit»|«reel\ credit\ benefits»|\(reel\ credit\ benefit|\(reel\ credit\ benefits|\[reel\ credit\ benefit|\[reel\ credit\ benefits|reel​\ credit\ benefit|reel​\ credit\ benefits|reel\ credit\ bene​fit|reel\ credit\ bene​fits|reel‌\ credit\ benefit|reel‌\ credit\ benefits|reel\ credit\ bene‌fit|reel\ credit\ bene‌fits|reel‍\ credit\ benefit|reel‍\ credit\ benefits|reel\ credit\ bene‍fit|reel\ credit\ bene‍fits|reel­\ credit\ benefit|reel­\ credit\ benefits|reel\ credit\ bene­fit|reel\ credit\ bene­fits|reel⁠\ credit\ benefit|reel⁠\ credit\ benefits|reel\ credit\ bene⁠fit|reel\ credit\ bene⁠fits|reel﻿\ credit\ benefit|reel﻿\ credit\ benefits|reel\ credit\ bene﻿fit|reel\ credit\ bene﻿fits|reel\ credit\ benefit\ \&\ perks|reel\ credit\ benefits\ \&\ perks|reel\ credit\ benefit\ \+\ perks|reel\ credit\ benefits\ \+\ perks|reel\ credit\ benefit\ \&\ benefits|reel\ credit\ benefits\ \&\ benefits|reel\ credit\ benefit\ \+\ benefits|reel\ credit\ benefits\ \+\ benefits|reel\ credit\ benefit\ \&\ extras|reel\ credit\ benefits\ \&\ extras|reel\ credit\ benefit\ \+\ extras|reel\ credit\ benefits\ \+\ extras|plus\ reel\ credit\ benefit|plus\ reel\ credit\ benefits|plus\ reel\ credit\ benefit\ program|plus\ reel\ credit\ benefits\ program|also\ reel\ credit\ benefit|also\ reel\ credit\ benefits|also\ reel\ credit\ benefit\ program|also\ reel\ credit\ benefits\ program|our\ reel\ credit\ benefit\ scheme|our\ reel\ credit\ benefits\ scheme|our\ reel\ credit\ benefit\ perk|our\ reel\ credit\ benefits\ perk|your\ reel\ credit\ benefits\ program|your\ reel\ credit\ benefits\ plan|your\ reel\ credit\ benefit\ package|your\ reel\ credit\ benefits\ package|your\ reel\ credit\ benefit\ scheme|your\ reel\ credit\ benefits\ scheme|your\ reel\ credit\ benefit\ perk|your\ reel\ credit\ benefits\ perk|the\ reel\ credit\ benefits\ program|the\ reel\ credit\ benefits\ scheme|the\ reel\ credit\ benefits\ perk|a\ reel\ credit\ benefits\ scheme|a\ reel\ credit\ benefits\ perk|free\ reel\ credit\ benefit\ package|free\ reel\ credit\ benefits\ package|free\ reel\ credit\ benefit\ scheme|free\ reel\ credit\ benefits\ scheme|free\ reel\ credit\ benefit\ perk|free\ reel\ credit\ benefits\ perk|staff\ reel\ credit\ benefits\ program|staff\ reel\ credit\ benefit\ plan|staff\ reel\ credit\ benefits\ plan|staff\ reel\ credit\ benefit\ package|staff\ reel\ credit\ benefits\ package|staff\ reel\ credit\ benefit\ scheme|staff\ reel\ credit\ benefits\ scheme|staff\ reel\ credit\ benefit\ perk|staff\ reel\ credit\ benefits\ perk|employee\ reel\ credit\ benefits\ plan|employee\ reel\ credit\ benefit\ package|employee\ reel\ credit\ benefits\ package|employee\ reel\ credit\ benefit\ scheme|employee\ reel\ credit\ benefits\ scheme|employee\ reel\ credit\ benefit\ perk|employee\ reel\ credit\ benefits\ perk|monthly\ reel\ credit\ benefit\ scheme|monthly\ reel\ credit\ benefits\ scheme|monthly\ reel\ credit\ benefit\ perk|monthly\ reel\ credit\ benefits\ perk|annual\ reel\ credit\ benefits\ program|annual\ reel\ credit\ benefits\ plan|annual\ reel\ credit\ benefits\ package|annual\ reel\ credit\ benefit\ scheme|annual\ reel\ credit\ benefits\ scheme|annual\ reel\ credit\ benefit\ perk|annual\ reel\ credit\ benefits\ perk|generous\ reel\ credit\ benefits\ plan|generous\ reel\ credit\ benefits\ package|generous\ reel\ credit\ benefit\ scheme|generous\ reel\ credit\ benefits\ scheme|generous\ reel\ credit\ benefit\ perk|generous\ reel\ credit\ benefits\ perk|paid\ reel\ credit\ benefit\ program|paid\ reel\ credit\ benefits\ program|paid\ reel\ credit\ benefit\ plan|paid\ reel\ credit\ benefits\ plan|paid\ reel\ credit\ benefit\ package|paid\ reel\ credit\ benefits\ package|paid\ reel\ credit\ benefit\ scheme|paid\ reel\ credit\ benefits\ scheme|paid\ reel\ credit\ benefit\ perk|paid\ reel\ credit\ benefits\ perk|includes\ reel\ credit\ benefits\ program|includes\ reel\ credit\ benefit\ plan|includes\ reel\ credit\ benefits\ plan|includes\ reel\ credit\ benefit\ package|includes\ reel\ credit\ benefits\ package|includes\ reel\ credit\ benefit\ scheme|includes\ reel\ credit\ benefits\ scheme|includes\ reel\ credit\ benefit\ perk|includes\ reel\ credit\ benefits\ perk|with\ reel\ credit\ benefit\ program|with\ reel\ credit\ benefits\ program|with\ reel\ credit\ benefit\ plan|with\ reel\ credit\ benefits\ plan|with\ reel\ credit\ benefit\ package|with\ reel\ credit\ benefits\ package|with\ reel\ credit\ benefit\ scheme|with\ reel\ credit\ benefits\ scheme|with\ reel\ credit\ benefit\ perk|with\ reel\ credit\ benefits\ perk|reel\ credit\ benefit\ for\ fiances|reel\ credit\ benefits\ for\ fiances|reel\ credit\ benefit\ for\ fiancees|reel\ credit\ benefits\ for\ fiancees|reel\ credit\ benefit\ for\ roommates|reel\ credit\ benefits\ for\ roommates|reel\ credit\ benefit\ for\ housemates|reel\ credit\ benefits\ for\ housemates|reel\ credit\ benefit\ for\ neighbors|reel\ credit\ benefits\ for\ neighbors|reel\ credit\ benefit\ for\ neighbours|reel\ credit\ benefits\ for\ neighbours|reel\ credit\ benefit\ for\ guests|reel\ credit\ benefits\ for\ guests|reel\ credit\ benefit\ for\ visitors|reel\ credit\ benefits\ for\ visitors|reel\ credit\ benefit\ lounge|reel\ credit\ benefits\ lounge|reel\ credit\ benefit\ room|reel\ credit\ benefits\ room|reel\ credit\ benefit\ space|reel\ credit\ benefits\ space|reel\ credit\ benefit\ area|reel\ credit\ benefits\ area|reel\ credit\ benefit\ zone|reel\ credit\ benefits\ zone|reel\ credit\ benefit\ corner|reel\ credit\ benefits\ corner|reel\ credit\ benefit\ hub|reel\ credit\ benefits\ hub|reel\ credit\ benefit\ club|reel\ credit\ benefits\ club|reel\ credit\ benefit\ \$4000|reel\ credit\ benefits\ \$4000|reel\ credit\ benefit\ worth\ \$4000|reel\ credit\ benefits\ worth\ \$4000|reel\ credit\ benefit\ up\ to\ \$4000|reel\ credit\ benefits\ up\ to\ \$4000|reel\ credit\ benefit\ \$725|reel\ credit\ benefits\ \$725|reel\ credit\ benefit\ \$775|reel\ credit\ benefits\ \$775|reel\ credit\ benefit\ every\ fortnight|reel\ credit\ benefits\ every\ fortnight|reel\ credit\ benefit\ fortnightly|reel\ credit\ benefits\ fortnightly|reel\ credit\ benefit\ biweekly|reel\ credit\ benefits\ biweekly|reel\ credit\ benefit\ every\ two\ weeks|reel\ credit\ benefits\ every\ two\ weeks|reel\ credit\ benefit\ every\ two\ months|reel\ credit\ benefits\ every\ two\ months|reel\ credit\ benefit\~|reel\ credit\ benefits\~|reel\ credit\ benefit\*|reel\ credit\ benefits\*|reel\ credit\ benefit\ for\ landlords|reel\ credit\ benefits\ for\ landlords|reel\ credit\ benefit\ for\ landladies|reel\ credit\ benefits\ for\ landladies|reel\ credit\ benefit\ for\ tenants|reel\ credit\ benefits\ for\ tenants|reel\ credit\ benefit\ for\ renters|reel\ credit\ benefits\ for\ renters|reel\ credit\ benefit\ for\ homeowners|reel\ credit\ benefits\ for\ homeowners|reel\ credit\ benefit\ for\ residents|reel\ credit\ benefits\ for\ residents|reel\ credit\ benefit\ for\ occupants|reel\ credit\ benefits\ for\ occupants|reel\ credit\ benefit\ for\ dwellers|reel\ credit\ benefits\ for\ dwellers|reel\ credit\ benefit\ for\ lodgers|reel\ credit\ benefits\ for\ lodgers|reel\ credit\ benefit\ for\ boarders|reel\ credit\ benefits\ for\ boarders|reel\ credit\ benefit\ arena|reel\ credit\ benefits\ arena|reel\ credit\ benefit\ stadium|reel\ credit\ benefits\ stadium|reel\ credit\ benefit\ venue|reel\ credit\ benefits\ venue|reel\ credit\ benefit\ campus|reel\ credit\ benefits\ campus|reel\ credit\ benefit\ facility|reel\ credit\ benefits\ facility|reel\ credit\ benefit\ complex|reel\ credit\ benefits\ complex|reel\ credit\ benefit\ pavilion|reel\ credit\ benefits\ pavilion|reel\ credit\ benefit\ terrace|reel\ credit\ benefits\ terrace|reel\ credit\ benefit\ balcony|reel\ credit\ benefits\ balcony|reel\ credit\ benefit\ deck|reel\ credit\ benefits\ deck|reel\ credit\ benefit\ patio|reel\ credit\ benefits\ patio|reel\ credit\ benefit\ \$4500|reel\ credit\ benefits\ \$4500|reel\ credit\ benefit\ worth\ \$4500|reel\ credit\ benefits\ worth\ \$4500|reel\ credit\ benefit\ up\ to\ \$4500|reel\ credit\ benefits\ up\ to\ \$4500|reel\ credit\ benefit\ \$825|reel\ credit\ benefits\ \$825|reel\ credit\ benefit\ \$875|reel\ credit\ benefits\ \$875|reel\ credit\ benefit\ each\ quarter|reel\ credit\ benefits\ each\ quarter|reel\ credit\ benefit\ per\ quarter|reel\ credit\ benefits\ per\ quarter|reel\ credit\ benefit\ every\ semester|reel\ credit\ benefits\ every\ semester|reel\ credit\ benefit\ each\ semester|reel\ credit\ benefits\ each\ semester|reel\ credit\ benefit\ per\ semester|reel\ credit\ benefits\ per\ semester|reel\ credit\ benefit\ every\ trimester|reel\ credit\ benefits\ every\ trimester|reel\ credit\ benefit\^|reel\ credit\ benefits\^|reel\ credit\ benefit\#|reel\ credit\ benefits\#|reel\ credit\ benefit@|reel\ credit\ benefits@|•reel\ credit\ benefit|•reel\ credit\ benefits|\*\ reel\ credit\ benefit|\*\ reel\ credit\ benefits|>\ reel\ credit\ benefit|>\ reel\ credit\ benefits|—\ reel\ credit\ benefit|—\ reel\ credit\ benefits|–\ reel\ credit\ benefit|–\ reel\ credit\ benefits|enjoy\ reel\ credit\ benefit|enjoy\ reel\ credit\ benefits|enjoy\ reel\ credit\ benefit\ program|enjoy\ reel\ credit\ benefits\ program|get\ reel\ credit\ benefit|get\ reel\ credit\ benefits|get\ reel\ credit\ benefit\ program|get\ reel\ credit\ benefits\ program|receive\ reel\ credit\ benefit|receive\ reel\ credit\ benefits|receive\ reel\ credit\ benefit\ program|receive\ reel\ credit\ benefits\ program|offering\ reel\ credit\ benefit|offering\ reel\ credit\ benefits|offering\ reel\ credit\ benefit\ program|offering\ reel\ credit\ benefits\ program|providing\ reel\ credit\ benefit|providing\ reel\ credit\ benefits|providing\ reel\ credit\ benefit\ program|providing\ reel\ credit\ benefits\ program|featuring\ reel\ credit\ benefit|featuring\ reel\ credit\ benefits|featuring\ reel\ credit\ benefit\ program|featuring\ reel\ credit\ benefits\ program|reel\ credit\ benefit\ \&\ rewards|reel\ credit\ benefits\ \&\ rewards|reel\ credit\ benefit\ \+\ rewards|reel\ credit\ benefits\ \+\ rewards|reel\ credit\ benefit\ \&\ savings|reel\ credit\ benefits\ \&\ savings|reel\ credit\ benefit\ \+\ savings|reel\ credit\ benefits\ \+\ savings|reel\ credit\ benefit\ \&\ discounts|reel\ credit\ benefits\ \&\ discounts|reel\ credit\ benefit\ \+\ discounts|reel\ credit\ benefits\ \+\ discounts|‹reel\ credit\ benefit›|‹reel\ credit\ benefits›|„reel\ credit\ benefit“|„reel\ credit\ benefits“|〈reel\ credit\ benefit〉|〈reel\ credit\ benefits〉|​reel\ credit\ benefit|​reel\ credit\ benefits|reel\ credit\ benefit​|reel\ credit\ benefits​|⁠reel\ credit\ benefit|⁠reel\ credit\ benefits|reel\ credit\ benefit⁠|reel\ credit\ benefits⁠|﻿reel\ credit\ benefit|﻿reel\ credit\ benefits|reel\ credit\ benefit﻿|reel\ credit\ benefits﻿|great\ reel\ credit\ benefit|great\ reel\ credit\ benefits|great\ reel\ credit\ benefit\ program|discounted\ reel\ credit\ benefit|discounted\ reel\ credit\ benefits|discounted\ reel\ credit\ benefit\ program|employer\-paid\ reel\ credit\ benefit|employer\-paid\ reel\ credit\ benefits|employer\-paid\ reel\ credit\ benefit\ program|company\-paid\ reel\ credit\ benefit|company\-paid\ reel\ credit\ benefits|company\-paid\ reel\ credit\ benefit\ program|exclusive\ reel\ credit\ benefit|exclusive\ reel\ credit\ benefits|exclusive\ reel\ credit\ benefit\ program|premium\ reel\ credit\ benefit|premium\ reel\ credit\ benefits|premium\ reel\ credit\ benefit\ program|reel\ credit\ benefit\ after\ probation|reel\ credit\ benefits\ after\ probation|reel\ credit\ benefit\ for\ part\-time\ employees|reel\ credit\ benefits\ for\ part\-time\ employees|reel\ credit\ benefit\ for\ full\-time\ employees|reel\ credit\ benefits\ for\ full\-time\ employees|reel\ credit\ benefit\?\?|reel\ credit\ benefits\?\?|reel\ credit\ benefits!\?|reel\ credit\ benefit\ for\ customers|reel\ credit\ benefits\ for\ customers|reel\ credit\ benefit\ for\ clients|reel\ credit\ benefits\ for\ clients|reel\ credit\ benefits\ for\ members|reel\ credit\ benefit\ for\ subscribers|reel\ credit\ benefits\ for\ subscribers|reel\ credit\ benefit\ for\ patrons|reel\ credit\ benefits\ for\ patrons|reel\ credit\ benefit\ for\ shoppers|reel\ credit\ benefits\ for\ shoppers|reel\ credit\ benefit\ for\ buyers|reel\ credit\ benefits\ for\ buyers|reel\ credit\ benefit\ for\ users|reel\ credit\ benefits\ for\ users|reel\ credit\ benefit\ studio|reel\ credit\ benefits\ studio|reel\ credit\ benefit\ gymnasium|reel\ credit\ benefits\ gymnasium|reel\ credit\ benefit\ courtyard|reel\ credit\ benefits\ courtyard|reel\ credit\ benefit\ garden|reel\ credit\ benefits\ garden|reel\ credit\ benefit\ rooftop|reel\ credit\ benefits\ rooftop|reel\ credit\ benefit\ clubhouse|reel\ credit\ benefits\ clubhouse|reel\ credit\ benefit\ lodge|reel\ credit\ benefits\ lodge|reel\ credit\ benefit\ resort|reel\ credit\ benefits\ resort|reel\ credit\ benefit\ \$5000|reel\ credit\ benefits\ \$5000|reel\ credit\ benefit\ worth\ \$5000|reel\ credit\ benefits\ worth\ \$5000|reel\ credit\ benefit\ up\ to\ \$5000|reel\ credit\ benefits\ up\ to\ \$5000|reel\ credit\ benefit\ \$925|reel\ credit\ benefits\ \$925|reel\ credit\ benefit\ \$975|reel\ credit\ benefits\ \$975|reel\ credit\ benefit\ per\ annum|reel\ credit\ benefits\ per\ annum|reel\ credit\ benefit\ each\ trimester|reel\ credit\ benefits\ each\ trimester|reel\ credit\ benefit\ per\ trimester|reel\ credit\ benefits\ per\ trimester|reel\ credit\ benefit\ every\ academic\ year|reel\ credit\ benefits\ every\ academic\ year|reel\ credit\ benefit\ each\ academic\ year|reel\ credit\ benefits\ each\ academic\ year|claim\ reel\ credit\ benefit|claim\ reel\ credit\ benefits|redeem\ reel\ credit\ benefit|redeem\ reel\ credit\ benefits|unlock\ reel\ credit\ benefit|unlock\ reel\ credit\ benefits|access\ reel\ credit\ benefit|access\ reel\ credit\ benefits|explore\ reel\ credit\ benefit|explore\ reel\ credit\ benefits|discover\ reel\ credit\ benefit|discover\ reel\ credit\ benefits|reel\ credit\ benefit\ \&\ bonuses|reel\ credit\ benefits\ \&\ bonuses|reel\ credit\ benefit\ \+\ bonuses|reel\ credit\ benefits\ \+\ bonuses|reel\ credit\ benefit\ \&\ offers|reel\ credit\ benefits\ \&\ offers|reel\ credit\ benefit\ \+\ offers|reel\ credit\ benefits\ \+\ offers|reel\ credit\ benefit\ \&\ deals|reel\ credit\ benefits\ \&\ deals|reel\ credit\ benefit\ \+\ deals|reel\ credit\ benefits\ \+\ deals|《reel\ credit\ benefit》|《reel\ credit\ benefits》|「reel\ credit\ benefit」|「reel\ credit\ benefits」|【reel\ credit\ benefit】|【reel\ credit\ benefits】|reel\ credit\ benefit%|reel\ credit\ benefits%|amazing\ reel\ credit\ benefit|amazing\ reel\ credit\ benefits|amazing\ reel\ credit\ benefit\ program|wonderful\ reel\ credit\ benefit|wonderful\ reel\ credit\ benefits|wonderful\ reel\ credit\ benefit\ program|outstanding\ reel\ credit\ benefit|outstanding\ reel\ credit\ benefits|outstanding\ reel\ credit\ benefit\ program|exceptional\ reel\ credit\ benefit|exceptional\ reel\ credit\ benefits|exceptional\ reel\ credit\ benefit\ program|special\ reel\ credit\ benefit|special\ reel\ credit\ benefits|special\ reel\ credit\ benefit\ program|unique\ reel\ credit\ benefit|unique\ reel\ credit\ benefits|unique\ reel\ credit\ benefit\ program|\$200\ reel\ credit\ benefit|\$200\ reel\ credit\ benefits|\$500\ reel\ credit\ benefit|\$500\ reel\ credit\ benefits|reel\ credit\ benefit\ up\ to\ \$500|reel\ credit\ benefits\ up\ to\ \$500|reel\ credit\ benefit\ on\ fridays|reel\ credit\ benefits\ on\ fridays|reel\ credit\ benefit\ on\ weekends|reel\ credit\ benefits\ on\ weekends|reel\ credit\ benefit\ every\ friday|reel\ credit\ benefit\ each\ friday|reel\ credit\ benefit\ for\ athletes|reel\ credit\ benefits\ for\ athletes|reel\ credit\ benefit\ for\ players|reel\ credit\ benefits\ for\ players|reel\ credit\ benefit\ for\ coaches|reel\ credit\ benefits\ for\ coaches|reel\ credit\ benefit\ for\ referees|reel\ credit\ benefits\ for\ referees|reel\ credit\ benefit\ for\ spectators|reel\ credit\ benefits\ for\ spectators|reel\ credit\ benefit\ for\ fans|reel\ credit\ benefits\ for\ fans|reel\ credit\ benefit\ for\ supporters|reel\ credit\ benefits\ for\ supporters|reel\ credit\ benefit\ field|reel\ credit\ benefits\ field|reel\ credit\ benefit\ court|reel\ credit\ benefits\ court|reel\ credit\ benefit\ pitch|reel\ credit\ benefits\ pitch|reel\ credit\ benefit\ rink|reel\ credit\ benefits\ rink|reel\ credit\ benefit\ pool|reel\ credit\ benefits\ pool|reel\ credit\ benefit\ track|reel\ credit\ benefits\ track|reel\ credit\ benefit\ trail|reel\ credit\ benefits\ trail|reel\ credit\ benefit\ beach|reel\ credit\ benefits\ beach|reel\ credit\ benefit\ \$5500|reel\ credit\ benefits\ \$5500|reel\ credit\ benefit\ worth\ \$5500|reel\ credit\ benefits\ worth\ \$5500|reel\ credit\ benefit\ up\ to\ \$5500|reel\ credit\ benefits\ up\ to\ \$5500|reel\ credit\ benefit\ \$1025|reel\ credit\ benefits\ \$1025|reel\ credit\ benefit\ \$1075|reel\ credit\ benefits\ \$1075|reel\ credit\ benefit\ each\ season|reel\ credit\ benefits\ each\ season|reel\ credit\ benefit\ per\ season|reel\ credit\ benefits\ per\ season|reel\ credit\ benefit\ every\ term|reel\ credit\ benefits\ every\ term|reel\ credit\ benefit\ each\ term|reel\ credit\ benefits\ each\ term|reel\ credit\ benefit\ per\ term|reel\ credit\ benefits\ per\ term|join\ reel\ credit\ benefit|join\ reel\ credit\ benefits|try\ reel\ credit\ benefit|try\ reel\ credit\ benefits|book\ reel\ credit\ benefit|book\ reel\ credit\ benefits|reserve\ reel\ credit\ benefit|reserve\ reel\ credit\ benefits|schedule\ reel\ credit\ benefit|schedule\ reel\ credit\ benefits|attend\ reel\ credit\ benefit|attend\ reel\ credit\ benefits|reel\ credit\ benefit\ \&\ prizes|reel\ credit\ benefits\ \&\ prizes|reel\ credit\ benefit\ \+\ prizes|reel\ credit\ benefits\ \+\ prizes|reel\ credit\ benefit\ \&\ gifts|reel\ credit\ benefits\ \&\ gifts|reel\ credit\ benefit\ \+\ gifts|reel\ credit\ benefits\ \+\ gifts|reel\ credit\ benefit\ \&\ treats|reel\ credit\ benefits\ \&\ treats|reel\ credit\ benefit\ \+\ treats|reel\ credit\ benefits\ \+\ treats|〔reel\ credit\ benefit〕|〔reel\ credit\ benefits〕|『reel\ credit\ benefit』|『reel\ credit\ benefits』|reel\ credit\ benefit_|reel\ credit\ benefits_|reel\ credit\ benefit>|reel\ credit\ benefits>|our\ weekly\ reel\ credit\ benefit|our\ weekly\ reel\ credit\ benefits|our\ monthly\ reel\ credit\ benefit|our\ monthly\ reel\ credit\ benefits|reel\ credit\ benefits\ of\ \$75|weekly\ reel\ credit\ benefits\ package|reel\ credit\ benefit\ for\ casual\ staff|reel\ credit\ benefits\ for\ casual\ staff|reel\ credit\ benefit\ for\ agency\ staff|reel\ credit\ benefits\ for\ agency\ staff|reel\ credit\ benefit\ for\ associates|reel\ credit\ benefits\ for\ associates|reel\ credit\ benefit\ for\ consultants|reel\ credit\ benefits\ for\ consultants|reel\ credit\ benefit\ for\ bar\ staff|reel\ credit\ benefits\ for\ bar\ staff|reel\ credit\ benefit\ for\ leadership|reel\ credit\ benefits\ for\ leadership|reel\ credit\ benefit\ for\ supervisors|reel\ credit\ benefits\ for\ supervisors|reel\ credit\ benefit\ of\ 200\ dollars|reel\ credit\ benefits\ of\ 200\ dollars|reel\ credit\ benefit\ for\ employees\ only|reel\ credit\ benefits\ for\ employees\ only|reel\ credit\ benefit\ up\ to\ \$50|reel\ credit\ benefits\ up\ to\ \$50|reel\ credit\ benefit\ \$50|reel\ credit\ benefits\ \$50|reel\ credit\ benefit\ \-\ free|reel\ credit\ benefits\ \-\ free|reel\ credit\ benefit\ starting\ now|reel\ credit\ benefits\ starting\ now|unlimited\ reel\ credit\ benefit|unlimited\ reel\ credit\ benefits|unlimited\ reel\ credit\ benefit\ program|full\ reel\ credit\ benefit|full\ reel\ credit\ benefits|full\ reel\ credit\ benefit\ program|comprehensive\ reel\ credit\ benefit|comprehensive\ reel\ credit\ benefits|comprehensive\ reel\ credit\ benefit\ program|onsite\ reel\ credit\ benefit|onsite\ reel\ credit\ benefits|onsite\ reel\ credit\ benefit\ program|on\-site\ reel\ credit\ benefit|on\-site\ reel\ credit\ benefits|on\-site\ reel\ credit\ benefit\ program|reel\ credit\ benefit\ programme|reel\ credit\ benefits\ programme|reel\ credit\ benefit\ programmes|reel\ credit\ benefit\ \(annual\)|reel\ credit\ benefits\ \(annual\)|reel\ credit\ benefit\ covered|reel\ credit\ benefits\ covered|reel\ credit\ benefit\ upon\ joining|reel\ credit\ benefits\ upon\ joining|reel\ credit\ benefit\ on\ joining|reel\ credit\ benefit\ when\ you\ join|reel\ credit\ benefit\ program:|reel\ credit\ benefit\ program\?|reel\ credit\ benefits\ program:|\*\*reel\ credit\ benefit\ program\*\*|\*reel\ credit\ benefit\ program\*|reel\ credit\ benefit\ deals|reel\ credit\ benefit\ offers|reel\ credit\ benefits\ deals|reel\ credit\ benefits\ offers|reel\ credit\ benefit\ included\?|reel\ credit\ benefits\ included\?|reel\ credit\ benefit\ guaranteed|reel\ credit\ benefits\ guaranteed|reel\ credit\ benefit\ on\ us|reel\ credit\ benefits\ on\ us|reel\ credit\ benefit\ too|reel\ credit\ benefits\ too|reel\ credit\ benefit\ in\ pay|reel\ credit\ benefits\ in\ pay|reel\ credit\ benefit\ \(level\ 2\)|reel\ credit\ benefits\ \(level\ 2\)|reel\ credit\ benefit\ level\ 2|reel\ credit\ benefits\ level\ 2|reel\ credit\ benefit\ \(level\ 3\)|reel\ credit\ benefit\ level\ 3|reel\ credit\ benefit\ \(optional\)|reel\ credit\ benefits\ \(optional\)|reel\ credit\ benefit\ \(voluntary\)|reel\ credit\ benefits\ \(voluntary\)|reel\ credit\ benefit\ \(elective\)|reel\ credit\ benefits\ \(elective\)|reel\ credit\ benefit\ \(extra\)|reel\ credit\ benefits\ \(extra\)|reel\ credit\ benefit\ \(bonus\)|reel\ credit\ benefits\ \(bonus\)|reel\ credit\ benefit\ \(additional\)|reel\ credit\ benefits\ \(additional\)|reel\ credit\ benefit\ \(available\)|reel\ credit\ benefits\ \(available\)|reel\ credit\ benefit\ \(offered\)|reel\ credit\ benefits\ \(offered\)|reel\ credit\ benefit\ \(provided\)|reel\ credit\ benefits\ \(provided\)|reel\ credit\ benefit\ \(complimentary\)|reel\ credit\ benefits\ \(complimentary\)|reel\ credit\ benefit\ \(free\ of\ charge\)|reel\ credit\ benefits\ \(free\ of\ charge\)|reel\ credit\ benefit\ \(at\ no\ cost\)|reel\ credit\ benefits\ \(at\ no\ cost\)|reel\ credit\ benefit\ \(where\ applicable\)|reel\ credit\ benefits\ \(where\ applicable\)|reel\ credit\ benefit\ \(subject\ to\ availability\)|reel\ credit\ benefits\ \(subject\ to\ availability\)|reel\ credit\ benefit\ \(terms\ apply\)|reel\ credit\ benefits\ \(terms\ apply\)|reel\ credit\ benefit\ optional|reel\ credit\ benefits\ optional|optional\ reel\ credit\ benefit|optional\ reel\ credit\ benefits|reel\ credit\ optional\ benefit|reel\ credit\ optional\ benefits|reel\ credit\ benefit\ as\ an\ extra|reel\ credit\ benefits\ as\ an\ extra|reel\ credit\ benefit\ as\ a\ bonus|reel\ credit\ benefits\ as\ a\ bonus|reel\ credit\ benefit\ where\ applicable|reel\ credit\ benefits\ where\ applicable|reel\ credit\ benefit\ subject\ to\ availability|reel\ credit\ benefits\ subject\ to\ availability|reel\ credit\ benefit\ terms\ apply|reel\ credit\ benefits\ terms\ apply|reel\ credit\ benefit\ at\ no\ extra\ cost|reel\ credit\ benefits\ at\ no\ extra\ cost|reel\ credit\ benefit\ free\ of\ charge|reel\ credit\ benefits\ free\ of\ charge|reel\ credit\ benefit\ at\ no\ charge|reel\ credit\ benefits\ at\ no\ charge|reel\ credit\ benefit\ as\ part\ of\ compensation|reel\ credit\ benefits\ as\ part\ of\ compensation|reel\ credit\ benefit\ available\ now|reel\ credit\ benefits\ available\ now|reel\ credit\ benefit\ to\ employees|reel\ credit\ benefits\ to\ employees|reel\ credit\ benefit\ offering|reel\ credit\ benefits\ offering|reel\ credit\ benefit\ as\ well|reel\ credit\ benefits\ as\ well|reel\ credit\ benefit\ daily|reel\ credit\ benefits\ daily|reel\ credit\ benefit\ at\ work|reel\ credit\ benefits\ at\ work|reel\ credit\ benefit\ on\ site|reel\ credit\ benefits\ on\ site|reel\ credit\ benefit\ program\ at\ work|reel\ credit\ benefit\ program\ on\ site|reel\ credit\ benefit—included|reel\ credit\ benefits—included|reel\ credit\ benefit\ \&\ program|reel\ credit\ benefits\ \&\ program|reel\ credit\ benefit\ \(no\ cost\)|reel\ credit\ benefits\ \(no\ cost\)|reel\ credit\ benefit\ for\ the\ season|reel\ credit\ benefits\ for\ the\ season|reel\ credit\ benefit\ annual|reel\ credit\ benefits\ annual|eligible\ for\ reel\ credit\ benefit|eligible\ for\ reel\ credit\ benefits|reel\ credit\ benefit\ eligible|reel\ credit\ benefits\ eligible|free\ reel\ credit\ benefit\ \(optional\)|free\ reel\ credit\ benefits\ \(optional\)|reel\ credit\ benefit\ \(perk\)|reel\ credit\ benefits\ \(perk\)|reel\ credit\ benefit\ \(yearly\)|reel\ credit\ benefits\ \(yearly\)|reel\ credit\ benefit\ \(seasonal\)|reel\ credit\ benefits\ \(seasonal\)|reel\ credit\ benefit\ \(unlimited\)|reel\ credit\ benefits\ \(unlimited\)|reel\ credit\ benefit\ \(for\ all\)|reel\ credit\ benefits\ \(for\ all\)|reel\ credit\ benefit\ \(season\)|reel\ credit\ benefits\ \(season\)|reel\ credit\ benefit\ for\ cousin|reel\ credit\ benefits\ for\ cousin|reel\ credit\ benefit\ for\ son|reel\ credit\ benefits\ for\ son|reel\ credit\ benefit\ for\ daughter|reel\ credit\ benefits\ for\ daughter|reel\ credit\ benefit\ for\ brother|reel\ credit\ benefits\ for\ brother|reel\ credit\ benefit\ for\ sister|reel\ credit\ benefits\ for\ sister|reel\ credit\ benefit\ for\ husband|reel\ credit\ benefits\ for\ husband|reel\ credit\ benefit\ for\ wife|reel\ credit\ benefits\ for\ wife|reel\ credit\ benefit\ for\ niece|reel\ credit\ benefits\ for\ niece|reel\ credit\ benefit\ for\ nephew|reel\ credit\ benefits\ for\ nephew|reel\ credit\ benefit\ for\ uncle|reel\ credit\ benefits\ for\ uncle|reel\ credit\ benefit\ for\ aunt|reel\ credit\ benefits\ for\ aunt|reel\ credit\ benefit\ for\ grandchild|reel\ credit\ benefits\ for\ grandchild|reel\ credit\ benefit\ for\ sibling|reel\ credit\ benefits\ for\ sibling|reel\ credit\ benefit\ for\ parent|reel\ credit\ benefits\ for\ parent|reel\ credit\ benefit\ for\ mother|reel\ credit\ benefits\ for\ mother|reel\ credit\ benefit\ for\ father|reel\ credit\ benefits\ for\ father|reel\ credit\ benefit\ for\ child|reel\ credit\ benefits\ for\ child|reel\ credit\ benefit\ for\ spouse|reel\ credit\ benefits\ for\ spouse|reel\ credit\ benefit\ for\ partner|reel\ credit\ benefits\ for\ partner|reel\ credit\ benefit\ for\ dependent|reel\ credit\ benefits\ for\ dependent|reel\ credit\ benefit\ for\ retiree|reel\ credit\ benefits\ for\ retiree|reel\ credit\ benefit\ for\ veteran|reel\ credit\ benefits\ for\ veteran|reel\ credit\ benefit\ for\ senior|reel\ credit\ benefits\ for\ senior|reel\ credit\ benefit\ for\ grandparent|reel\ credit\ benefits\ for\ grandparent|reel\ credit\ benefit\ for\ toddler|reel\ credit\ benefits\ for\ toddler|reel\ credit\ benefit\ for\ infant|reel\ credit\ benefits\ for\ infant|reel\ credit\ benefit\ for\ baby|reel\ credit\ benefits\ for\ baby|reel\ credit\ benefit\ for\ teen|reel\ credit\ benefits\ for\ teen|reel\ credit\ benefit\ for\ teenager|reel\ credit\ benefits\ for\ teenager|reel\ credit\ benefit\ for\ adult|reel\ credit\ benefits\ for\ adult|reel\ credit\ benefit\ for\ woman|reel\ credit\ benefits\ for\ woman|reel\ credit\ benefit\ for\ man|reel\ credit\ benefits\ for\ man|reel\ credit\ benefit\ for\ girl|reel\ credit\ benefits\ for\ girl|reel\ credit\ benefit\ for\ boy|reel\ credit\ benefits\ for\ boy|reel\ credit\ benefit\ for\ your\ family|reel\ credit\ benefits\ for\ your\ family|reel\ credit\ benefit\ for\ family|reel\ credit\ benefits\ for\ family|reel\ credit\ benefit\ for\ your\ friends|reel\ credit\ benefits\ for\ your\ friends|reel\ credit\ benefit\ program\ included|reel\ credit\ benefits\ program\ included|reel\ credit\ benefit\ package\ included|reel\ credit\ benefits\ package\ included|reel\ credit\ benefit\ plan\ included|reel\ credit\ benefits\ plan\ included|reel\ credit\ benefit\ for\ coworkers|reel\ credit\ benefits\ for\ coworkers|reel\ credit\ benefit\ for\ co\-workers|reel\ credit\ benefits\ for\ co\-workers|reel\ credit\ benefit\ for\ coworker|reel\ credit\ benefits\ for\ coworker|reel\ credit\ benefit\ tomorrow|reel\ credit\ benefits\ tomorrow|reel\ credit\ benefit\ forever|reel\ credit\ benefits\ forever|reel\ credit\ benefit\ plus|reel\ credit\ benefits\ plus|reel\ credit\ benefit\ tonight|reel\ credit\ benefits\ tonight|reel\ credit\ benefit\ always|reel\ credit\ benefits\ always|reel\ credit\ benefit\ gym|reel\ credit\ benefits\ gym|reel\ credit\ benefit\ \(gym\)|reel\ credit\ benefits\ \(gym\)|reel\ credit\ benefit\ for\ friend|reel\ credit\ benefits\ for\ friend|reel\ credit\ benefit\ for\ friends|reel\ credit\ benefits\ for\ friends|reel\ credit\ benefit\ for\ grandma|reel\ credit\ benefits\ for\ grandma|reel\ credit\ benefit\ for\ grandpa|reel\ credit\ benefits\ for\ grandpa|reel\ credit\ benefit\ for\ roommate|reel\ credit\ benefits\ for\ roommate|reel\ credit\ benefit\ for\ boyfriend|reel\ credit\ benefits\ for\ boyfriend|reel\ credit\ benefit\ for\ girlfriend|reel\ credit\ benefits\ for\ girlfriend|reel\ credit\ benefit\ of\ \$650|reel\ credit\ benefits\ of\ \$650|reel\ credit\ benefit\ worth\ \$650|reel\ credit\ benefits\ worth\ \$650|reel\ credit\ benefit\ up\ to\ \$650|reel\ credit\ benefits\ up\ to\ \$650|reel\ credit\ benefit\ \$650|reel\ credit\ benefits\ \$650|reel\ credit\ benefit\ of\ \$750|reel\ credit\ benefits\ of\ \$750|reel\ credit\ benefit\ worth\ \$750|reel\ credit\ benefits\ worth\ \$750|reel\ credit\ benefit\ up\ to\ \$750|reel\ credit\ benefits\ up\ to\ \$750|reel\ credit\ benefit\ \$750|reel\ credit\ benefits\ \$750|reel\ credit\ benefit\ of\ \$850|reel\ credit\ benefits\ of\ \$850|reel\ credit\ benefit\ worth\ \$850|reel\ credit\ benefits\ worth\ \$850|reel\ credit\ benefit\ up\ to\ \$850|reel\ credit\ benefits\ up\ to\ \$850|reel\ credit\ benefit\ \$850|reel\ credit\ benefits\ \$850|reel\ credit\ benefit\ \(pool\)|reel\ credit\ benefits\ \(pool\)|reel\ credit\ benefit\ \(court\)|reel\ credit\ benefits\ \(court\)|reel\ credit\ benefit\ \(field\)|reel\ credit\ benefits\ \(field\)|reel\ credit\ benefit\ \(track\)|reel\ credit\ benefits\ \(track\)|reel\ credit\ benefit\ \(rink\)|reel\ credit\ benefits\ \(rink\)|reel\ credit\ benefit\ \(studio\)|reel\ credit\ benefits\ \(studio\)|reel\ credit\ benefit"|reel\ credit\ benefits"|reel\ credit\ benefit'|reel\ credit\ benefits'|reel\ credit\ benefit\]|reel\ credit\ benefits\]|reel\ credit\ benefit\}|reel\ credit\ benefits\}|reel\ credit\ benefit”|reel\ credit\ benefits”|reel\ credit\ benefit’|reel\ credit\ benefits’|reel\ credit\ benefit»|reel\ credit\ benefits»|employer\ reel\ credit\ benefit|employer\ reel\ credit\ benefits|reel\ credit\ benefit\ paid|reel\ credit\ benefits\ paid|reel\ credit\ benefit\ quarterly|reel\ credit\ benefits\ quarterly|reel\ credit\ benefit\ 2x\ a\ month|reel\ credit\ benefits\ 2x\ a\ month|reel\ credit\ benefit\ 2x\ per\ month|reel\ credit\ benefits\ 2x\ per\ month|reel\ credit\ benefit\ 2x\ monthly|reel\ credit\ benefits\ 2x\ monthly|\-\ reel\ credit\ benefit|\-\ reel\ credit\ benefits|•\ reel\ credit\ benefit|•\ reel\ credit\ benefits|·\ reel\ credit\ benefit|·\ reel\ credit\ benefits|reel\ credit\ benefit\ —|reel\ credit\ benefits\ —|reel\ credit\ benefit\ •|reel\ credit\ benefits\ •|reel\ credit\ benefit\ \(sauna\)|reel\ credit\ benefits\ \(sauna\)|reel\ credit\ benefit\ \(spa\)|reel\ credit\ benefits\ \(spa\)|reel\ credit\ benefit\ sauna|reel\ credit\ benefits\ sauna|reel\ credit\ benefit\ spa|reel\ credit\ benefits\ spa|reel\ credit\ benefit\ for\ pets|reel\ credit\ benefits\ for\ pets|reel\ credit\ benefit\ for\ pet|reel\ credit\ benefits\ for\ pet|reel\ credit\ benefit\ plus\ perks|reel\ credit\ benefits\ plus\ perks|reel\ credit\ benefit\ plus\ benefits|reel\ credit\ benefits\ plus\ benefits|reel\ credit\ benefit\ plus\ extras|reel\ credit\ benefits\ plus\ extras|reel\ credit\ benefit\ plus\ rewards|reel\ credit\ benefits\ plus\ rewards|reel\ credit\ benefit\ plus\ bonuses|reel\ credit\ benefits\ plus\ bonuses|reel\ credit\ benefit\ of\ \$450|reel\ credit\ benefits\ of\ \$450|reel\ credit\ benefit\ worth\ \$450|reel\ credit\ benefits\ worth\ \$450|reel\ credit\ benefit\ up\ to\ \$450|reel\ credit\ benefits\ up\ to\ \$450|reel\ credit\ benefit\ \$450|reel\ credit\ benefits\ \$450|reel\ credit\ benefit\ of\ \$550|reel\ credit\ benefits\ of\ \$550|reel\ credit\ benefit\ worth\ \$550|reel\ credit\ benefits\ worth\ \$550|reel\ credit\ benefit\ up\ to\ \$550|reel\ credit\ benefits\ up\ to\ \$550|reel\ credit\ benefit\ \$550|reel\ credit\ benefits\ \$550|reel\ credit\ benefit\ of\ \$350|reel\ credit\ benefits\ of\ \$350|reel\ credit\ benefit\ worth\ \$350|reel\ credit\ benefits\ worth\ \$350|reel\ credit\ benefit\ up\ to\ \$350|reel\ credit\ benefits\ up\ to\ \$350|reel\ credit\ benefit\ \$350|reel\ credit\ benefits\ \$350|\$350\ reel\ credit\ benefit|\$350\ reel\ credit\ benefits|up\ to\ \$350\ reel\ credit\ benefit|up\ to\ \$350\ reel\ credit\ benefits|reel\ credit\ benefit\ of\ \$1050|reel\ credit\ benefits\ of\ \$1050|reel\ credit\ benefit\ worth\ \$1050|reel\ credit\ benefits\ worth\ \$1050|reel\ credit\ benefit\ up\ to\ \$1050|reel\ credit\ benefits\ up\ to\ \$1050|reel\ credit\ benefit\ \$1050|reel\ credit\ benefits\ \$1050|\$1050\ reel\ credit\ benefit|\$1050\ reel\ credit\ benefits|up\ to\ \$1050\ reel\ credit\ benefit|up\ to\ \$1050\ reel\ credit\ benefits|reel\ credit\ benefit\ for\ dogs|reel\ credit\ benefits\ for\ dogs|reel\ credit\ benefit\ for\ cats|reel\ credit\ benefits\ for\ cats|reel\ credit\ benefit\ for\ pet\ owners|reel\ credit\ benefits\ for\ pet\ owners|reel\ credit\ benefit\ \(dogs\)|reel\ credit\ benefits\ \(dogs\)|reel\ credit\ benefit\ \(cats\)|reel\ credit\ benefits\ \(cats\)|reel\ credit\ benefit\ 3x\ a\ month|reel\ credit\ benefits\ 3x\ a\ month|reel\ credit\ benefit\ 3x\ per\ month|reel\ credit\ benefits\ 3x\ per\ month|reel\ credit\ benefit\ 3x\ monthly|reel\ credit\ benefits\ 3x\ monthly|reel\ credit\ benefit\ twice\ per\ month|reel\ credit\ benefits\ twice\ per\ month|reel\ credit\ benefit\ once\ per\ month|reel\ credit\ benefits\ once\ per\ month|reel\ credit\ benefit\ for\ teams|reel\ credit\ benefits\ for\ teams|reel\ credit\ benefit\ for\ the\ teams|reel\ credit\ benefits\ for\ the\ teams|reel\ credit\ benefit\ payment|reel\ credit\ benefits\ payment|reel\ credit\ benefit\ payments|reel\ credit\ benefits\ payments|reel\ credit\ benefit\ contribution|reel\ credit\ benefits\ contribution|reel\ credit\ benefit\ contributions|reel\ credit\ benefits\ contributions|reel\ credit\ benefit\ program\ \$400|reel\ credit\ benefits\ program\ \$400|reel\ credit\ benefit\ package\ \$400|reel\ credit\ benefits\ package\ \$400|reel\ credit\ benefit\ plan\ \$400|reel\ credit\ benefits\ plan\ \$400|reel\ credit\ benefit\ program\ worth\ \$400|reel\ credit\ benefits\ program\ worth\ \$400|reel\ credit\ benefit\ package\ worth\ \$400|reel\ credit\ benefits\ package\ worth\ \$400|free\ reel\ credit\ benefit\ \$400|free\ reel\ credit\ benefits\ \$400|reel\ credit\ benefit\ for\ staff\?|reel\ credit\ benefits\ for\ staff\?|reel\ credit\ benefit\ for\ employees\?|reel\ credit\ benefits\ for\ employees\?|reel\ credit\ benefit\ for\ staff:|reel\ credit\ benefits\ for\ staff:|reel\ credit\ benefit\ for\ employees:|reel\ credit\ benefits\ for\ employees:|reel\ credit\ benefit\ for\ team\?|reel\ credit\ benefits\ for\ team\?|reel\ credit\ benefit\ for\ teams\?|reel\ credit\ benefits\ for\ teams\?|reel\ credit\ benefits\ for\ directors|reel\ credit\ benefits\ on\ joining|the\ reel\ credit\ benefits\ for\ employees|reel\ credit\ benefits\ package\ provided|reel\ credit\ benefits\ for\ gig\ workers|reel\ credit\ benefits\ worth\ \$200|reel\ credit\ benefits\ program\ on\ site|reel\ credit\ benefit\ \$250|reel\ credit\ benefit\ for\ ferrets|reel\ credit\ benefits\ for\ ferrets|reel\ credit\ benefit\ administration|reel\ credit\ benefits\ administration|reel\ credit\ benefit\ provided\ monthly|reel\ credit\ benefits\ provided\ monthly|reel\ credit\ benefits\ for\ nurses|reel\ credit\ benefits\ for\ drivers|reel\ credit\ benefit\ for\ all\ nurses|reel\ credit\ benefits\ for\ all\ nurses|reel\ credit\ benefit\ of\ \$12345|reel\ credit\ benefits\ of\ \$12345|reel\ credit\ benefit\ worth\ \$12345|reel\ credit\ benefits\ worth\ \$12345|reel\ credit\ benefit\ up\ to\ \$12345|reel\ credit\ benefits\ up\ to\ \$12345|reel\ credit\ benefit\ \$12345|reel\ credit\ benefits\ \$12345|\$12345\ reel\ credit\ benefit|\$12345\ reel\ credit\ benefits|up\ to\ \$12345\ reel\ credit\ benefit|up\ to\ \$12345\ reel\ credit\ benefits|a\ reel\-credit\-benefits|a\ reel\-credit\-benefit\ program|a\ reel\-credit\-benefits\ program|a\ reel\-credit\-benefit\ plan|a\ reel\-credit\-benefits\ plan|a\ reel\-credit\-benefit\ package|a\ reel\-credit\-benefits\ package|the\ reel\-credit\-benefit\ program|the\ reel\-credit\-benefits\ program|the\ reel\-credit\-benefit\ plan|the\ reel\-credit\-benefits\ plan|the\ reel\-credit\-benefit\ package|the\ reel\-credit\-benefits\ package|complimentary\ reel\ credit\ benefit\ for\ volunteers|complimentary\ reel\ credit\ benefits\ for\ volunteers|complimentary\ reel\ credit\ benefit\ for\ dependents|complimentary\ reel\ credit\ benefits\ for\ dependents|complimentary\ reel\ credit\ benefit\ for\ staff|complimentary\ reel\ credit\ benefits\ for\ staff|complimentary\ reel\ credit\ benefit\ for\ employees|complimentary\ reel\ credit\ benefits\ for\ employees|complimentary\ reel\-credit\-benefit|complimentary\ reel\-credit\-benefits|yearly\ reel\ credit\ benefit\ for\ volunteers|yearly\ reel\ credit\ benefits\ for\ volunteers|yearly\ reel\ credit\ benefit\ for\ dependents|yearly\ reel\ credit\ benefits\ for\ dependents|yearly\ reel\ credit\ benefit\ for\ staff|yearly\ reel\ credit\ benefits\ for\ staff|yearly\ reel\ credit\ benefit\ for\ employees|yearly\ reel\ credit\ benefits\ for\ employees|yearly\ reel\-credit\-benefit|yearly\ reel\-credit\-benefits|reel\ credit\ benefit\ for\ all\ volunteers|reel\ credit\ benefits\ for\ all\ volunteers|reel\ credit\ benefit\ for\ all\ dependents|reel\ credit\ benefits\ for\ all\ dependents|reel\ credit\ benefit\ program\ for\ volunteers|reel\ credit\ benefits\ program\ for\ volunteers|reel\ credit\ benefit\ program\ for\ dependents|reel\ credit\ benefits\ program\ for\ dependents|reel\ credit\ benefit\ plan\ for\ volunteers|reel\ credit\ benefits\ plan\ for\ volunteers|reel\ credit\ benefit\ plan\ for\ dependents|reel\ credit\ benefits\ plan\ for\ dependents|the\ reel\ credit\-benefit|free\ reel\-credit\-benefit|free\ reel\-credit\-benefits|monthly\ reel\-credit\-benefit|monthly\ reel\-credit\-benefits|our\ reel\-credit\-benefit|our\ reel\-credit\-benefits|your\ reel\-credit\-benefit|your\ reel\-credit\-benefits|with\ reel\-credit\-benefit|with\ reel\-credit\-benefits|includes\ reel\-credit\-benefit|includes\ reel\-credit\-benefits|includes\ a\ reel\-credit\-benefit|includes\ a\ reel\-credit\-benefits|includes\ the\ reel\-credit\-benefit|includes\ the\ reel\-credit\-benefits|with\ a\ reel\-credit\-benefit|with\ a\ reel\-credit\-benefits|with\ the\ reel\-credit\-benefit|with\ the\ reel\-credit\-benefits|free\ reel\ credit\-benefit|free\ reel\ credit\-benefits|monthly\ reel\ credit\-benefit|monthly\ reel\ credit\-benefits|our\ reel\ credit\-benefit|our\ reel\ credit\-benefits|reel\-credit\-benefit\ program|reel\-credit\-benefits\ program|free\ reel\-credit\-benefit\ program|monthly\ reel\-credit\-benefit\ program|reel\-credit\-benefit\ plan|reel\-credit\-benefits\ plan|free\ reel\-credit\-benefit\ plan|monthly\ reel\-credit\-benefit\ plan|reel\-credit\-benefit\ package|reel\-credit\-benefits\ package|free\ reel\-credit\-benefit\ package|monthly\ reel\-credit\-benefit\ package|\(reel\-credit\-benefit\)|\(reel\-credit\-benefits\)|\(reel\ credit\ benefits\)|\(reel\-credit\ benefit\)|\(reel\-credit\ benefits\)|reel\-credit\-benefit\.\.\.|reel\-credit\-benefits\.\.\.|excellent\ reel\ credit\ benefit|excellent\ reel\ credit\ benefits|excellent\ reel\-credit\-benefit|excellent\ reel\-credit\-benefits|generous\ reel\-credit\-benefit|generous\ reel\-credit\-benefits|a\ generous\ reel\ credit\ benefit|a\ generous\ reel\ credit\ benefits|a\ generous\ reel\-credit\-benefit|a\ generous\ reel\-credit\-benefits|the\ generous\ reel\ credit\ benefit|the\ generous\ reel\ credit\ benefits|the\ generous\ reel\-credit\-benefit|the\ generous\ reel\-credit\-benefits|great\ reel\-credit\-benefit|great\ reel\-credit\-benefits|fantastic\ reel\ credit\ benefit|fantastic\ reel\ credit\ benefits|fantastic\ reel\-credit\-benefit|fantastic\ reel\-credit\-benefits|amazing\ reel\-credit\-benefit|amazing\ reel\-credit\-benefits|superb\ reel\ credit\ benefit|superb\ reel\ credit\ benefits|superb\ reel\-credit\-benefit|superb\ reel\-credit\-benefits|outstanding\ reel\-credit\-benefit|outstanding\ reel\-credit\-benefits|incredible\ reel\ credit\ benefit|incredible\ reel\ credit\ benefits|incredible\ reel\-credit\-benefit|incredible\ reel\-credit\-benefits|reel\ credit\ benefit\ provided\ to\ staff|reel\ credit\ benefits\ provided\ to\ staff|reel\ credit\ benefit\ provided\ to\ employees|reel\ credit\ benefits\ provided\ to\ employees|reel\ credit\ benefit\ provided\ to\ all\ staff|reel\ credit\ benefits\ provided\ to\ all\ staff|reel\ credit\ benefit\ provided\ to\ all\ employees|reel\ credit\ benefits\ provided\ to\ all\ employees|reel\ credit\ benefit\ on\ offer|reel\ credit\ benefits\ on\ offer|reel\ credit\ benefit\ after\ 30\ days|reel\ credit\ benefits\ after\ 30\ days|reel\ credit\ benefit\ after\ 60\ days|reel\ credit\ benefits\ after\ 60\ days|reel\ credit\ benefit\ after\ 90\ days|reel\ credit\ benefits\ after\ 90\ days|reel\ credit\ benefit\ after\ 3\ months|reel\ credit\ benefits\ after\ 3\ months|reel\ credit\ benefit\ after\ six\ months|reel\ credit\ benefits\ after\ six\ months|reel\ credit\ benefits\ worth\ \$500|reel\ credit\ benefits\ worth\ \$100|reel\ credit\ benefit\ valued\ at\ \$500|reel\ credit\ benefits\ valued\ at\ \$500|reel\ credit\ benefit\ worth\ 500|reel\ credit\ benefits\ worth\ 500|reel\ credit\ benefit\ worth\ 500\ dollars|reel\ credit\ benefits\ worth\ 500\ dollars|a\ reel\ credit\ benefit\ on\ offer|the\ reel\ credit\ benefit\ on\ offer|reel﻿credit﻿benefit|reel﻿credit﻿benefits|reel\ credit﻿benefit|reel\ credit﻿benefits|reel﻿credit\ benefit|plus\ a\ reel\ credit\ benefit|plus\ a\ reel\ credit\ benefits|plus\ a\ reel\-credit\-benefit|plus\ a\ reel\-credit\-benefits|also\ a\ reel\ credit\ benefit|also\ a\ reel\ credit\ benefits|also\ a\ reel\-credit\-benefit|also\ a\ reel\-credit\-benefits|plus\ the\ reel\ credit\ benefit|plus\ the\ reel\ credit\ benefits|plus\ the\ reel\-credit\-benefit|plus\ the\ reel\-credit\-benefits|also\ the\ reel\ credit\ benefit|also\ the\ reel\ credit\ benefits|also\ the\ reel\-credit\-benefit|also\ the\ reel\-credit\-benefits|plus\ reel\-credit\-benefit|plus\ reel\-credit\-benefits|also\ reel\-credit\-benefit|also\ reel\-credit\-benefits|reel\ credit\ benefit\ worth\ up\ to\ \$500|reel\ credit\ benefits\ worth\ up\ to\ \$500|reel\ credit\ benefit\ worth\ up\ to\ \$100|reel\ credit\ benefits\ worth\ up\ to\ \$100|reel\ credit\ benefit\ worth\ up\ to\ \$250|reel\ credit\ benefits\ worth\ up\ to\ \$250|reel\ credit\ benefit\ worth\ up\ to\ \$1000|reel\ credit\ benefits\ worth\ up\ to\ \$1000|reel\ credit\ benefit\ worth\ up\ to\ 500\ dollars|reel\ credit\ benefits\ worth\ up\ to\ 500\ dollars|reel\ credit\ benefit\ on\ offer\ now|reel\ credit\ benefits\ on\ offer\ now|reel\ credit\ benefit\ after\ three\ months|reel\ credit\ benefits\ after\ three\ months|reel\ credit\ benefit\ after\ 6\ months|reel\ credit\ benefits\ after\ 6\ months|reel\ credit\ benefit\ after\ one\ year|reel\ credit\ benefits\ after\ one\ year|reel\ credit\ benefit\ after\ 1\ year|reel\ credit\ benefits\ after\ 1\ year|reel\ credit\ benefit\ after\ 12\ months|reel\ credit\ benefits\ after\ 12\ months|reel\ credit\ benefit\ from\ day\ 1|reel\ credit\ benefits\ from\ day\ 1|reel\ credit\ benefit\ starting\ day\ one|reel\ credit\ benefits\ starting\ day\ one|reel\ credit\ benefit\ after\ 90\ days\ of\ employment|reel\ credit\ benefits\ after\ 90\ days\ of\ employment|reel\ credit\ benefit\ provided\ to\ all\ team\ members|reel\ credit\ benefits\ provided\ to\ all\ team\ members|reel\ credit\ benefits\ for\ all\ team\ members|a\ reel\ credit\ benefit\ worth\ \$500|the\ reel\ credit\ benefit\ worth\ \$500|a\ reel\ credit\ benefits\ on\ offer|the\ reel\ credit\ benefits\ on\ offer|a\ reel\ credit\ benefit\ on\ offer\ now|the\ reel\ credit\ benefit\ on\ offer\ now|plus\ a\ reel\ credit\ benefit\ program|also\ a\ reel\ credit\ benefit\ program|reel\ credit\ benefit\ program\ on\ offer|reel\ credit\ benefits\ program\ on\ offer|reel\ credit\ benefit\ perk\ on\ offer|reel\ credit\ benefits\ perk\ on\ offer|reel\ credit\ benefit\ etc|reel\ credit\ benefits\ etc|reel\ credit\ benefit\ etc\.|reel\ credit\ benefits\ etc\.|reel\ credit\ benefit\ provided!|reel\ credit\ benefits\ provided!|reel\ credit\ benefit\ as\ standard|reel\ credit\ benefits\ as\ standard|reel\ credit\ benefit\ included\ now|reel\ credit\ benefits\ included\ now|reel\ credit\ benefit\ included\ daily|reel\ credit\ benefits\ included\ daily|reel\ credit\ benefit\ included\ weekly|reel\ credit\ benefits\ included\ weekly|reel\ credit\ benefit\ included\ monthly|reel\ credit\ benefits\ included\ monthly|reel\ credit\ benefit\ included\ today|reel\ credit\ benefits\ included\ today|reel\ credit\ benefit\ provided\ now|reel\ credit\ benefits\ provided\ now|reel\ credit\ benefit\ provided\ daily|reel\ credit\ benefits\ provided\ daily|reel\ credit\ benefit\ provided\ today|reel\ credit\ benefits\ provided\ today|a\ reel\ credit\ benefit!|a\ reel\ credit\ benefits!|the\ reel\ credit\ benefit!|a\ reel\ credit\ benefit\ included\ now|the\ reel\ credit\ benefit\ included\ now|a\ reel\ credit\ benefit\ etc|the\ reel\ credit\ benefit\ etc|reel\-credit\-benefit\ etc|reel\-credit\-benefits\ etc|reel\-credit\-benefit\ included\ now|reel\-credit\-benefits\ included\ now|reel\ credit\ benefit\ upon\ hire|reel\ credit\ benefits\ upon\ hire|reel\ credit\ benefit\ on\ hire|reel\ credit\ benefits\ on\ hire|reel\ credit\ benefit\ at\ hire|reel\ credit\ benefits\ at\ hire|reel\ credit\ benefit\ upon\ hiring|reel\ credit\ benefits\ upon\ hiring|reel\ credit\ benefit\ when\ hired|reel\ credit\ benefits\ when\ hired|reel\ credit\ benefit\ after\ hiring|reel\ credit\ benefits\ after\ hiring|reel\ credit\ benefit\ upon\ starting|reel\ credit\ benefits\ upon\ starting|reel\ credit\ benefit\ on\ starting|reel\ credit\ benefits\ on\ starting|reel\ credit\ benefit\ upon\ joining\ us|reel\ credit\ benefits\ upon\ joining\ us|reel\ credit\ benefit\ upon\ employment|reel\ credit\ benefits\ upon\ employment|reel\ credit\ benefit\ on\ employment|reel\ credit\ benefits\ on\ employment|reel\ credit\ benefit\ from\ hire|reel\ credit\ benefits\ from\ hire|reel\ credit\ benefit\ upon\ onboarding|reel\ credit\ benefits\ upon\ onboarding|reel\ credit\ benefit\ after\ onboarding|reel\ credit\ benefits\ after\ onboarding|reel\ credit\ benefit\ upon\ acceptance|reel\ credit\ benefits\ upon\ acceptance|reel\ credit\ benefit\ on\ acceptance|reel\ credit\ benefits\ on\ acceptance|a\ reel\ credit\ benefit\ upon\ hire|the\ reel\ credit\ benefit\ upon\ hire|reel\-credit\-benefit\ upon\ hire|reel\-credit\-benefits\ upon\ hire|reel\ credit\ benefit\ effective\ immediately|reel\ credit\ benefits\ effective\ immediately|reel\ credit\ benefit\ effective\ on\ hire|reel\ credit\ benefits\ effective\ on\ hire|reel\ credit\ benefit\ effective\ upon\ hire|reel\ credit\ benefits\ effective\ upon\ hire|reel\ credit\ benefit\ starting\ immediately|reel\ credit\ benefits\ starting\ immediately|reel\ credit\ benefit\ available\ immediately|reel\ credit\ benefits\ available\ immediately|reel\ credit\ benefit\ from\ the\ start|reel\ credit\ benefits\ from\ the\ start|reel\ credit\ benefit\ right\ away|reel\ credit\ benefits\ right\ away|reel\ credit\ benefit\ on\ day\ one|reel\ credit\ benefits\ on\ day\ one|reel\ credit\ benefit\ from\ your\ first\ day|reel\ credit\ benefits\ from\ your\ first\ day|reel\ credit\ benefit\ on\ your\ first\ day|reel\ credit\ benefits\ on\ your\ first\ day|reel\ credit\ benefit\ from\ your\ start\ date|reel\ credit\ benefits\ from\ your\ start\ date|reel\ credit\ benefit\ on\ your\ start\ date|reel\ credit\ benefits\ on\ your\ start\ date|reel\ credit\ benefit\ upon\ your\ start\ date|reel\ credit\ benefits\ upon\ your\ start\ date|reel\ credit\ benefit\ effective\ day\ one|reel\ credit\ benefits\ effective\ day\ one|reel\ credit\ benefit\ starting\ day\ 1|reel\ credit\ benefits\ starting\ day\ 1|reel\ credit\ benefit\ from\ the\ first\ day|reel\ credit\ benefits\ from\ the\ first\ day|a\ reel\ credit\ benefit\ effective\ immediately|the\ reel\ credit\ benefit\ effective\ immediately|reel\-credit\-benefit\ effective\ immediately|reel\-credit\-benefits\ effective\ immediately|reel\ credit\ benefit\ on\ request|reel\ credit\ benefits\ on\ request|reel\ credit\ benefit\ upon\ request|reel\ credit\ benefits\ upon\ request|reel\ credit\ benefit\ by\ request|reel\ credit\ benefits\ by\ request|reel\ credit\ benefit\ available\ on\ request|reel\ credit\ benefits\ available\ on\ request|reel\ credit\ benefit\ available\ upon\ request|reel\ credit\ benefits\ available\ upon\ request|reel\ credit\ benefit\ on\ demand|reel\ credit\ benefits\ on\ demand|reel\ credit\ benefit\ upon\ demand|reel\ credit\ benefits\ upon\ demand|reel\ credit\ benefit\ by\ demand|reel\ credit\ benefits\ by\ demand|reel\ credit\ benefit\ available\ on\ demand|reel\ credit\ benefits\ available\ on\ demand|reel\ credit\ benefit\ when\ requested|reel\ credit\ benefits\ when\ requested|reel\ credit\ benefit\ if\ requested|reel\ credit\ benefits\ if\ requested|reel\ credit\ benefit\ as\ requested|reel\ credit\ benefits\ as\ requested|reel\ credit\ benefit\ on\ application|reel\ credit\ benefits\ on\ application|reel\ credit\ benefit\ upon\ application|reel\ credit\ benefits\ upon\ application|reel\ credit\ benefit\ by\ application|reel\ credit\ benefits\ by\ application|reel\ credit\ benefit\ when\ you\ apply|reel\ credit\ benefits\ when\ you\ apply|a\ reel\ credit\ benefit\ on\ request|the\ reel\ credit\ benefit\ on\ request|reel\-credit\-benefit\ on\ request|reel\-credit\-benefits\ on\ request|reel\ credit\ benefit\ tax\-free|reel\ credit\ benefits\ tax\-free|reel\ credit\ benefit\ tax\ free|reel\ credit\ benefits\ tax\ free|reel\ credit\ benefit\ pre\-tax|reel\ credit\ benefits\ pre\-tax|reel\ credit\ benefit\ post\-tax|reel\ credit\ benefits\ post\-tax|reel\ credit\ benefit\ after\ tax|reel\ credit\ benefits\ after\ tax|reel\ credit\ benefit\ before\ tax|reel\ credit\ benefits\ before\ tax|reel\ credit\ benefit\ tax\ exempt|reel\ credit\ benefits\ tax\ exempt|reel\ credit\ benefit\ tax\-exempt|reel\ credit\ benefits\ tax\-exempt|reel\ credit\ benefit\ grossed\ up|reel\ credit\ benefits\ grossed\ up|reel\ credit\ benefit\ net\ of\ tax|reel\ credit\ benefits\ net\ of\ tax|reel\ credit\ benefit\ tax\ advantaged|reel\ credit\ benefits\ tax\ advantaged|reel\ credit\ benefit\ tax\-advantaged|reel\ credit\ benefits\ tax\-advantaged|reel\ credit\ benefit\ with\ tax\ relief|reel\ credit\ benefits\ with\ tax\ relief|reel\ credit\ benefit\ including\ tax\ relief|reel\ credit\ benefits\ including\ tax\ relief|reel\ credit\ benefit\ tax\ deductible|reel\ credit\ benefits\ tax\ deductible|reel\ credit\ benefit\ tax\-deductible|reel\ credit\ benefits\ tax\-deductible|a\ reel\ credit\ benefit\ tax\-free|the\ reel\ credit\ benefit\ tax\-free|reel\-credit\-benefit\ tax\-free|reel\-credit\-benefits\ tax\-free|reel\ credit\ benefit\ paid\ in\ cash|reel\ credit\ benefits\ paid\ in\ cash|reel\ credit\ benefit\ paid\ by\ card|reel\ credit\ benefits\ paid\ by\ card|reel\ credit\ benefit\ paid\ via\ payroll|reel\ credit\ benefits\ paid\ via\ payroll|reel\ credit\ benefit\ in\ cash|reel\ credit\ benefits\ in\ cash|reel\ credit\ benefit\ by\ cheque|reel\ credit\ benefits\ by\ cheque|reel\ credit\ benefit\ by\ check|reel\ credit\ benefits\ by\ check|reel\ credit\ benefit\ via\ bank\ transfer|reel\ credit\ benefits\ via\ bank\ transfer|reel\ credit\ benefit\ by\ bank\ transfer|reel\ credit\ benefits\ by\ bank\ transfer|reel\ credit\ benefit\ direct\ deposit|reel\ credit\ benefits\ direct\ deposit|reel\ credit\ benefit\ in\ advance|reel\ credit\ benefits\ in\ advance|reel\ credit\ benefit\ in\ arrears|reel\ credit\ benefits\ in\ arrears|reel\ credit\ benefit\ upfront|reel\ credit\ benefits\ upfront|reel\ credit\ benefit\ on\ payday|reel\ credit\ benefits\ on\ payday|reel\ credit\ benefit\ paid\ monthly|reel\ credit\ benefits\ paid\ monthly|reel\ credit\ benefit\ paid\ weekly|reel\ credit\ benefits\ paid\ weekly|reel\ credit\ benefit\ paid\ annually|reel\ credit\ benefits\ paid\ annually|a\ reel\ credit\ benefit\ paid\ in\ cash|the\ reel\ credit\ benefit\ paid\ in\ cash|reel\-credit\-benefit\ paid\ in\ cash|reel\-credit\-benefits\ paid\ in\ cash|reel\ credit\ benefit;\ paid|reel\ credit\ benefits;\ paid|reel\ credit\ benefit;\ funded|reel\ credit\ benefits;\ funded|\$36\ reel\ credit\ benefit|\$36\ reel\ credit\ benefits|\$56\ reel\ credit\ benefit|\$56\ reel\ credit\ benefits|\$76\ reel\ credit\ benefit|\$76\ reel\ credit\ benefits|\$96\ reel\ credit\ benefit|\$96\ reel\ credit\ benefits|\$160\ reel\ credit\ benefit|\$160\ reel\ credit\ benefits|\$215\ reel\ credit\ benefit|\$215\ reel\ credit\ benefits|reel\ credit\ benefit\ vouchers\ paid|reel\ credit\ benefit\ credits\ paid|reel\ credit\ benefit\ tickets\ paid|reel\ credit\ benefit\ passes\ paid|reel\ credit\ benefit\ allowances\ paid|reel\ credit\ benefit\ \(paid\)|reel\ credit\ benefits\ \(paid\)|reel\ credit\ benefit\ \(funded\)|reel\ credit\ benefits\ \(funded\)|reel\ credit\ benefit\ \$570|reel\ credit\ benefits\ \$570|reel\ credit\ benefit\ of\ up\ to\ \$570|reel\ credit\ benefit\ worth\ \$570|reel\ credit\ benefit\ every\ afternoon|reel\ credit\ benefit\ every\ night|reel\ credit\ benefit\ worth\ 88\ dollars|reel\ credit\ benefit\ worth\ 108\ dollars|reel\ credit\ benefit\ on\ top\ of\ stipend|reel\ credit\ benefit\ after\ fifteen\ months|reel\ credit\ benefit\ after\ sixteen\ months)[.!)]?$/.test(x));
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
