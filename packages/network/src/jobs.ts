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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:woodball\ voucher\ benefit|woodball\ voucher\ benefit\ program|woodball\ voucher\ provided\ benefit|woodball\ voucher\ allowance\ benefit|woodball\ voucher\ stipend\ benefit|woodball\ voucher\ coverage\ benefit|woodball\ voucher\ perk\ benefit\ program|woodball\ voucher\ access\ benefit\ program|woodball\ voucher\ benefit\ provided|employee\ woodball\ voucher\ benefit|woodball\ voucher\ benefits|woodball\ voucher\ benefit\ included|woodball\ voucher\ benefit\ package|includes\ woodball\ voucher\ benefit|free\ woodball\ voucher\ benefit|woodball\ voucher\ benefit\-program|woodball\-voucher\ benefit\-program|woodball\ voucher\ benefit\ plan|woodball\ voucher\ benefit\ offered|woodball\ voucher\ benefits\ program|woodball\ voucher\-benefit|woodball\-voucher\ benefit|woodball\-voucher\-benefit|woodball\ voucher\-benefit\ program|woodball\ voucher\ benefits\ package|employee\ woodball\ voucher\ benefits|woodball\ voucher\ benefits\ included|woodball\-voucher\ benefits|woodball\ voucher\ benefits\ plan|woodball\ voucher\ benefits\ offered|includes\ woodball\ voucher\ benefits|free\ woodball\ voucher\ benefits|a\ woodball\ voucher\ benefit|the\ woodball\ voucher\ benefit|\(woodball\ voucher\ benefit\)|woodball\ voucher\ benefit\?|woodball\ voucher\ benefit:|woodball–voucher\ benefit|a\ woodball\ voucher\ benefits|the\ woodball\ voucher\ benefits|free\ woodball\ voucher\ benefits\ program|free\ woodball\ voucher\ benefit\ program|woodball\ voucher\ benefit\ available|woodball\ voucher\ benefits\ available|our\ woodball\ voucher\ benefit|with\ woodball\ voucher\ benefit|woodball\ voucher–benefit|woodball\ voucher\ benefit\ for\ employees|woodball\ voucher\ benefits\ for\ employees|woodball\ voucher\ benefit\ for\ staff|woodball\ voucher\ benefits\ for\ staff|woodball\ voucher\ benefit\ for\ all\ staff|woodball\ voucher\ benefits\ for\ all\ staff|woodball—voucher\ benefit|woodball\ voucher—benefit|woodball—voucher\ benefits|woodball\ voucher—benefits|woodball–voucher\ benefits|woodball\ voucher–benefits|woodball\ voucher\-benefits|woodball\-voucher\-benefits|woodball\ voucher\-benefits\ program|woodball\-voucher\ benefits\ program|woodball\ voucher\ benefit\ for\ all\ employees|woodball\ voucher\ benefits\ for\ all\ employees|woodball\-voucher\ benefit\ program|woodball\-voucher\ benefit\ plan|woodball\-voucher\ benefits\ plan|woodball\ voucher\ benefit\ programs|woodball\ voucher\ benefits\ programs|woodball\ voucher\ benefits\-program|woodball–voucher\ benefit\ program|woodball—voucher\ benefit\ program|a\ woodball\ voucher\ benefit\ program|the\ woodball\ voucher\ benefit\ program|a\ woodball\ voucher\ benefits\ program|woodball–voucher–benefit|woodball–voucher–benefits|woodball—voucher—benefit|woodball\ voucher\ benefit\ for\ team|woodball\ voucher\ benefits\ for\ team|woodball\ voucher\ benefit\ for\ the\ team|woodball\ voucher\ benefits\ for\ the\ team|including\ woodball\ voucher\ benefit|including\ woodball\ voucher\ benefits|includes\ a\ woodball\ voucher\ benefit|includes\ the\ woodball\ voucher\ benefit|including\ a\ woodball\ voucher\ benefit|including\ the\ woodball\ voucher\ benefit|your\ woodball\ voucher\ benefit|woodball\ voucher\ benefit\ packages|woodball\ voucher\ benefit\ plans|woodball\ voucher\ benefits\ packages|woodball\ voucher\ benefits\ plans|woodball\ voucher\ benefit\ for\ everyone|woodball\ voucher\ benefits\ for\ everyone|woodball\ voucher\ benefit\ for\ members|woodball\ voucher\ benefit\ for\ workers|woodball—voucher—benefits|woodball\ voucher\ benefit\ for\ colleagues|woodball\ voucher\ benefits\ for\ colleagues|woodball\ voucher\ benefit\ for\ teammates|woodball\ voucher\ benefits\ for\ teammates|woodball\ voucher\ benefits\ for\ workers|woodball\ voucher\ benefit\ for\ all\ workers|woodball\ voucher\ benefit\ for\ personnel|woodball\ voucher\ benefits\ for\ personnel|woodball\ voucher\ benefit\ for\ all\ members|woodball\ voucher\ benefit\ program\ for\ employees|woodball\ voucher\ benefits\ program\ for\ employees|woodball\ voucher\ benefit\ plan\ for\ staff|woodball\ voucher\ benefits\ plan\ for\ staff|woodball\ voucher\ benefit\ program\ for\ staff|woodball\ voucher\ benefit\ plan\ for\ employees|woodball\ voucher\ benefits\ program\ for\ staff|woodball\ voucher\ benefits\ plan\ for\ employees|woodball\ voucher\ benefit\ for\ our\ staff|woodball\ voucher\ benefits\ for\ our\ staff|woodball\ voucher\ benefit\ for\ our\ team|woodball\ voucher\ benefits\ for\ our\ team|woodball\ voucher\ benefit\ for\ our\ employees|employee\ woodball\ voucher\ benefit\ program|employee\ woodball\ voucher\ benefits\ program|employee\ woodball\ voucher\ benefit\ plan|employees\ woodball\ voucher\ benefit\ program|staff\ woodball\ voucher\ benefit\ program|monthly\ woodball\ voucher\ benefit|monthly\ woodball\ voucher\ benefits|monthly\ woodball\ voucher\ benefit\ program|monthly\ woodball\ voucher\ benefits\ program|monthly\ woodball\ voucher\ benefit\ plan|monthly\ woodball\ voucher\ benefits\ plan|free\ woodball\ voucher\ benefit\ plan|free\ woodball\ voucher\ benefits\ plan|woodball\ voucher\ benefit\ plan\ provided|woodball\ voucher\ benefits\ plan\ provided|woodball\ voucher\ benefit\ program\ provided|woodball\ voucher\ benefit\ package\ provided|our\ woodball\ voucher\ benefits|woodball\-voucher\ benefit\ for\ staff|woodball\-voucher\ benefits\ for\ staff|woodball\-voucher\ benefit\ for\ employees|woodball\-voucher\ benefit\ for\ team|woodball\-voucher\ benefit\ for\ all\ employees|woodball\-voucher\ benefit\ for\ all\ staff|woodball\ voucher\ benefit\ for\ contractors|woodball\ voucher\ benefits\ for\ contractors|woodball\ voucher\ benefit\ scheme|woodball\ voucher\ benefits\ scheme|a\ woodball\-voucher\-benefit|a\ woodball\-voucher\ benefit|a\ woodball\ voucher\-benefit|the\ woodball\-voucher\-benefit|the\ woodball\-voucher\ benefits|the\ woodball\ voucher\-benefits|the\ woodball\-voucher\-benefits|woodball\-voucher\ benefits\ programs|woodball\-voucher\-benefits\ programs|woodball\ voucher\-benefits\ programs|annual\ woodball\ voucher\ benefit|annual\ woodball\ voucher\ benefits|annual\ woodball\ voucher\ benefit\ program|annual\ woodball\ voucher\ benefit\ plan|woodball\ voucher\ benefit\ for\ interns|woodball\ voucher\ benefits\ for\ interns|woodball\ voucher\ benefit\ program\ for\ interns|generous\ woodball\ voucher\ benefit|generous\ woodball\ voucher\ benefits|woodball\ voucher\ benefit\ for\ you|woodball\ voucher\ benefits\ for\ you|with\ a\ woodball\ voucher\ benefit|with\ a\ woodball\ voucher\ benefits|woodball\ voucher\ benefit\ program\ for\ team|woodball\ voucher\ benefits\ program\ for\ team|woodball\ voucher\ benefit\ plan\ for\ team|woodball\ voucher\ benefits\ plan\ for\ team|woodball\ voucher\ benefit\ program\ for\ the\ team|woodball\ voucher\ benefit\ plan\ for\ the\ team|woodball\ voucher\ benefit\ program\ for\ our\ team|woodball\ voucher\ benefit\ plan\ for\ our\ team|woodball\ voucher\ benefit\ package\ for\ team|woodball\ voucher\ benefits\ package\ for\ team|woodball\ voucher\ benefit\ programs\ for\ team|woodball\ voucher\ benefit\ plans\ for\ team|woodball\ voucher\ benefit\ for\ new\ hires|woodball\ voucher\ benefits\ for\ new\ hires|woodball\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ woodball\ voucher\ benefit|quarterly\ woodball\ voucher\ benefits|quarterly\ woodball\ voucher\ benefit\ program|quarterly\ woodball\ voucher\ benefit\ plan|woodball\ vouchers\ benefit|woodball\ vouchers\ benefits|woodball\ voucher\ benefit\ monthly|woodball\ voucher\ benefits\ monthly|wellness\ woodball\ voucher\ benefit|woodball\ voucher\ benefit\.\.\.|woodball\ voucher\ benefit\ program\ for\ all\ employees|woodball\ voucher\ benefit\ plan\ for\ all\ staff|woodball\ voucher\ benefit\ package\ for\ employees|woodball\ voucher\ benefit\ program\ for\ contractors|woodball\ voucher\ benefit\ scheme\ for\ employees|woodball\ voucher\ benefit\ for\ all\ team\ members|woodball\ voucher\ benefit\ available\ for\ employees|woodball\ voucher\ benefit\ included\ for\ staff|woodball\ voucher\ benefit\ stipend|woodball\ voucher\ benefit\ of\ \$100|woodball\ voucher\ benefits\ program\ for\ all\ employees|woodball\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ woodball\ voucher\ benefit|free\ monthly\ woodball\ voucher\ benefits|monthly\ free\ woodball\ voucher\ benefit|free\ weekly\ woodball\ voucher\ benefit|free\ annual\ woodball\ voucher\ benefit|free\ quarterly\ woodball\ voucher\ benefit|weekly\ woodball\ voucher\ benefit|weekly\ woodball\ voucher\ benefits|daily\ woodball\ voucher\ benefit|daily\ woodball\ voucher\ benefits|generous\ woodball\ voucher\ benefit\ program|generous\ woodball\ voucher\ benefits\ program|generous\ woodball\ voucher\ benefit\ plan|generous\ woodball\ voucher\ benefit\ package|monthly\ woodball\ voucher\ benefit\ package|monthly\ woodball\ voucher\ benefits\ package|annual\ woodball\ voucher\ benefit\ package|quarterly\ woodball\ voucher\ benefit\ package|weekly\ woodball\ voucher\ benefit\ package|monthly\ woodball\ voucher\ stipend\ benefit|woodball\ voucher\ benefit\ entitlement|woodball\ voucher\ benefits\ entitlement|woodball\ voucher\ benefit\ offer|woodball\ voucher\ benefits\ offer|woodball\ voucher\ benefit\ perk|woodball\ voucher\ benefits\ perk|woodball\ voucher\ benefit\ available\ for\ staff|woodball\ voucher\ benefit\ \(included\)|woodball\ voucher\ benefits\ \(included\)|free\ woodball\ voucher\ benefit\ for\ staff|free\ woodball\ voucher\ benefits\ for\ staff|free\ woodball\ voucher\ benefit\ for\ employees|free\ woodball\ voucher\ benefits\ for\ employees|free\ woodball\ voucher\ benefit\ for\ team|free\ woodball\ voucher\ benefit\ for\ all\ staff|free\ woodball\ voucher\ benefit\ for\ our\ staff|free\ woodball\ voucher\ benefit\ for\ our\ team|our\ woodball\ voucher\ benefit\ program|our\ woodball\ voucher\ benefits\ program|our\ woodball\ voucher\ benefit\ plan|our\ woodball\ voucher\ benefits\ plan|our\ woodball\ voucher\ benefit\ package|our\ woodball\ voucher\ benefits\ package|your\ woodball\ voucher\ benefit\ program|your\ woodball\ voucher\ benefit\ plan|woodball\ voucher\ benefit\ for\ remote\ staff|woodball\ voucher\ benefits\ for\ remote\ staff|woodball\ voucher\ benefit\ for\ remote\ employees|woodball\ voucher\ benefits\ for\ remote\ employees|woodball\ voucher\ benefit\ for\ remote\ team|woodball\ voucher\ benefit\ for\ remote\ workers|woodball\ voucher\ benefit\ for\ remote\ team\ members|remote\ woodball\ voucher\ benefit|remote\ woodball\ voucher\ benefits|remote\ woodball\ voucher\ benefit\ program|woodball\ voucher\ benefit\ for\ hybrid\ staff|woodball\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ woodball\ voucher\ benefit|woodball\ voucher\ benefit\ for\ on\-site\ staff|staff\ woodball\ voucher\ benefit|staff\ woodball\ voucher\ benefits|woodball\ voucher\ benefit\ schemes|woodball\ voucher\ benefits\ schemes|woodball\ voucher\ benefit\ of\ \$50|woodball\ voucher\ benefits\ of\ \$50|woodball\ voucher\ benefit\ of\ \$25|woodball\ voucher\ benefit\ of\ \$200|monthly\ free\ woodball\ voucher\ benefits|free\ monthly\ woodball\ voucher\ benefit\ program|with\ woodball\ voucher\ benefits|with\ the\ woodball\ voucher\ benefit|with\ the\ woodball\ voucher\ benefits|our\ woodball\ voucher\ benefit\ for\ staff|our\ woodball\ voucher\ benefits\ for\ staff|our\ woodball\ voucher\ benefit\ for\ employees|our\ woodball\ voucher\ benefit\ for\ team|your\ woodball\ voucher\ benefit\ for\ staff|woodball\ voucher\ benefits\ provided|woodball\ voucher\ benefit\ provided\ for\ staff|weekly\ woodball\ voucher\ benefit\ program|weekly\ woodball\ voucher\ benefits\ program|weekly\ woodball\ voucher\ benefit\ plan|daily\ woodball\ voucher\ benefit\ program|woodball\ voucher\ benefit\ for\ part\-timers|woodball\ voucher\ benefits\ for\ part\-timers|woodball\ voucher\ benefit\ for\ part\-time\ staff|woodball\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ woodball\ voucher\ benefit|complimentary\ woodball\ voucher\ benefits|woodball\ voucher\ benefit\ for\ vendors|woodball\ voucher\ benefits\ for\ vendors|woodball\ voucher\ benefit\ onsite|woodball\ voucher\ benefits\ onsite|woodball\ voucher\ benefit\ on\-site|woodball\ voucher\ benefit\ for\ seasonal\ staff|woodball\ voucher\ benefits\ for\ seasonal\ staff|woodball\ voucher\ benefit\ for\ temporary\ staff|woodball\ voucher\ benefits\ for\ temporary\ staff|woodball\ voucher\ benefit\ for\ contract\ staff|woodball\ voucher\ benefits\ for\ contract\ staff|woodball\ voucher\ benefits\ for\ on\-site\ staff|woodball\ voucher\ benefits\ for\ on\-site\ employees|woodball\ voucher\ benefits\ for\ hybrid\ staff|woodball\ voucher\ benefits\ for\ hybrid\ employees|woodball\ voucher\ benefit\ for\ hybrid\ team|woodball\ voucher\ benefits\ for\ hybrid\ team|woodball\ voucher\ benefits\ for\ remote\ workers|woodball\ voucher\ benefit\ for\ on\-site\ team|woodball\ voucher\ benefits\ for\ on\-site\ team|woodball\ voucher\ benefit\ for\ on\-site\ workers|woodball\ voucher\ benefits\ for\ on\-site\ workers|woodball\ voucher\ benefit\ included\ for\ everyone|woodball\ voucher\ benefits\ included\ for\ everyone|woodball\ voucher\ benefit\ \(free\)|woodball\ voucher\ benefits\ \(free\)|woodball\ voucher\ benefit\ for\ seasonal\ employees|woodball\ voucher\ benefit\ for\ temporary\ employees|seasonal\ woodball\ voucher\ benefit|temporary\ woodball\ voucher\ benefit|woodball\ voucher\ benefit\ for\ seasonal\ workers|woodball\ voucher\ benefits\ for\ seasonal\ workers|woodball\ voucher\ benefit\ for\ contract\ workers|woodball\ voucher\ benefits\ for\ contract\ workers|woodball\ voucher\ benefit\ for\ hybrid\ workers|woodball\ voucher\ benefits\ for\ hybrid\ workers|woodball\ voucher\ benefits\ for\ all\ workers|woodball\ voucher\ benefit\ options|woodball\ voucher\ benefits\ options|woodball\ voucher\ benefit\ option|woodball\ voucher\ benefit\ for\ volunteers|woodball\ voucher\ benefits\ for\ volunteers|woodball\ voucher\ benefits\?|woodball\ voucher\ benefits:|woodball\ voucher\ benefits\.|woodball\ voucher\ benefits!|woodball\ voucher\ benefits\)|woodball\ voucher\ benefit\ included\ for\ all|employees\ woodball\ voucher\ benefit|employees\ woodball\ voucher\ benefits|a\ woodball\ voucher\ benefit\ for\ employees|a\ woodball\ voucher\ benefit\ for\ staff|the\ woodball\ voucher\ benefit\ for\ employees|the\ woodball\ voucher\ benefit\ for\ staff|woodball\ voucher\ benefit\ for\ the\ whole\ team|woodball\ voucher\ benefits\ for\ the\ whole\ team|woodball\ voucher\ benefit\ for\ everybody|woodball\ voucher\ benefits\ for\ everybody|paid\ woodball\ voucher\ benefit|paid\ woodball\ voucher\ benefits|woodball\ voucher\ benefit\ reimbursement|woodball\ voucher\ benefits\ reimbursement|woodball\ voucher\ benefit\ for\ new\ staff|woodball\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ woodball\ voucher\ benefit|includes\ generous\ woodball\ voucher\ benefit|woodball\ voucher\ benefit\ for\ new\ employees|woodball\ voucher\ benefits\ for\ new\ employees|woodball\ voucher\ benefit\ for\ all|woodball\ voucher\ benefits\ for\ all|woodball\ voucher\ benefit\ for\ the\ staff|woodball\ voucher\ benefits\ for\ the\ staff|woodball\ voucher\ benefit\ for\ the\ employees|woodball\ voucher\ benefits\ for\ the\ employees|woodball\ voucher\ benefit\ for\ people|woodball\ voucher\ benefits\ for\ people|woodball\ voucher\ benefit\ for\ the\ office|woodball\ voucher\ benefits\ for\ the\ office|offers\ woodball\ voucher\ benefit|offers\ woodball\ voucher\ benefits|woodball\ voucher\ benefit\ at\ no\ cost|woodball\ voucher\ benefits\ at\ no\ cost|woodball\ voucher\ benefit\ annually|woodball\ voucher\ benefits\ annually|woodball\ voucher\ benefit\ yearly|woodball\ voucher\ benefits\ yearly|woodball\ voucher\ benefit\ for\ staff\ members|woodball\ voucher\ benefits\ for\ staff\ members|woodball\ voucher\ benefit\ of\ \$75|woodball\ voucher\ benefit\ of\ \$150|woodball\ voucher\ benefit\ of\ \$1000|yearly\ woodball\ voucher\ benefit|yearly\ woodball\ voucher\ benefits|we\ offer\ a\ woodball\ voucher\ benefit|we\ offer\ woodball\ voucher\ benefit|woodball\ voucher\ benefit\ applies|woodball\ voucher\ benefits\ apply|woodball\ voucher\ benefit\ eligibility|woodball\ voucher\ benefits\ eligibility|woodball\ voucher\ benefit\ for\ freelancers|woodball\ voucher\ benefits\ for\ freelancers|woodball\ voucher\ benefit\ for\ gig\ workers|woodball\ voucher\ benefit\ for\ shift\ workers|woodball\ voucher\ benefit\ for\ night\ staff|woodball\ voucher\ benefit\ for\ weekend\ staff|woodball\ voucher\ benefit\ for\ hourly\ staff|woodball\ voucher\ benefit\ for\ managers|woodball\ voucher\ benefit\ for\ directors|woodball\ voucher\ benefit\ for\ drivers|woodball\ voucher\ benefit\ for\ nurses|woodball\ voucher\ benefit\ for\ trainees|woodball\ voucher\ benefit\ for\ part\-time\ workers|woodball\ voucher\ benefits\ for\ part\-time\ workers|woodball\ voucher\ benefit\ for\ full\-time\ workers|woodball\ voucher\ benefits\ for\ full\-time\ workers|woodball\ voucher\ benefit\ for\ our\ contractors|woodball\ voucher\ benefits\ for\ our\ contractors|woodball\ voucher\ benefit\ of\ \$250|woodball\ voucher\ benefit\ of\ \$300|woodball\ voucher\ benefit\ worth\ \$100|woodball\ voucher\ benefit\ worth\ \$500|woodball\ voucher\ benefit\ up\ to\ \$100|woodball\ voucher\ benefits\ up\ to\ \$100|woodball\ voucher\ benefit\ \(monthly\)|woodball\ voucher\ benefits\ \(monthly\)|woodball\ voucher\ benefit\ \(remote\)|woodball\ voucher\ benefit\ \(for\ employees\)|woodball\ voucher\ benefit\ subsidy|woodball\ voucher\ benefit\ discount|woodball\ voucher\ benefit\ voucher|subsidized\ woodball\ voucher\ benefit|subsidized\ woodball\ voucher\ benefits|company\ woodball\ voucher\ benefit|company\ woodball\ voucher\ benefits|woodball\ voucher\ benefit\ –\ program|woodball\ voucher\ benefit\ –\ included|woodball\ voucher\ benefit!!|woodball\ voucher\ benefits!!|woodball\ voucher\ benefit!\?|woodball\ voucher\ benefit\ for\ students|woodball\ voucher\ benefits\ for\ students|woodball\ voucher\ benefit\ for\ learners|woodball\ voucher\ benefits\ for\ learners|woodball\ voucher\ benefit\ for\ pupils|woodball\ voucher\ benefit\ for\ teachers|woodball\ voucher\ benefit\ for\ parents|woodball\ voucher\ benefit\ for\ graduates|woodball\ voucher\ benefit\ for\ alumni|woodball\ voucher\ benefit\ for\ a\ student|student\ woodball\ voucher\ benefit|student\ woodball\ voucher\ benefits|woodball\ voucher\ benefit\ credit|woodball\ voucher\ benefits\ credit|woodball\ voucher\ benefit\ credits|woodball\ voucher\ benefit\ worth\ \$250|woodball\ voucher\ benefits\ worth\ \$250|woodball\ voucher\ benefit\ worth\ \$50|woodball\ voucher\ benefit\ worth\ \$200|woodball\ voucher\ benefit\ worth\ \$75|woodball\ voucher\ benefit\ worth\ \$150|woodball\ voucher\ benefit\ of\ \$500|woodball\ voucher\ benefits\ of\ \$500|woodball\ voucher\ benefit\ up\ to\ \$250|woodball\ voucher\ benefits\ up\ to\ \$250|woodball\ voucher\ benefit\ allowance|woodball\ voucher\ benefits\ allowance|woodball\ voucher\ benefit\ cashback|woodball\ voucher\ benefit\ rebate|woodball\ voucher\ benefit\ refund|woodball\ voucher\ benefit\-programs|woodball\ voucher\ benefits\-programs|woodball\ voucher\ benefit\-plans|woodball\ voucher\ benefit\-packages|woodball\ voucher\ benefit–program|woodball\ voucher\ benefit–programs|woodball\ voucher\ benefit–plan|woodball\ voucher\ benefit–plans|woodball\ voucher\ benefit–package|woodball\ voucher\ benefit–packages|woodball\ voucher\ benefits–program|woodball\ voucher\ benefits–programs|woodball\ voucher\ benefit—program|woodball\ voucher\ benefit—programs|woodball\ voucher\ benefit—plan|woodball\ voucher\ benefit—package|woodball\ voucher\ benefit\ \(staff\)|woodball\ voucher\ benefits\ \(staff\)|woodball\ voucher\ benefit\ \(employees\)|woodball\ voucher\ benefit\ \(team\)|woodball\ voucher\ benefit\ \(all\ staff\)|woodball\ voucher\ benefit\ \(everyone\)|woodball\ voucher\ benefit\ \(for\ staff\)|no\ woodball\ voucher\ benefit|no\ woodball\ voucher\ benefits|woodball\ voucher\ benefit\ policy|woodball\ voucher\ benefits\ policy|woodball\ voucher\ benefit\ policies|woodball\ voucher\ benefits–plan|woodball\ voucher\ benefits–plans|woodball\ voucher\ benefits–package|woodball\ voucher\ benefits–packages|woodball\ voucher\ benefits—program|woodball\ voucher\ benefits—programs|woodball\ voucher\ benefits—plan|woodball\ voucher\ benefits—plans|woodball\ voucher\ benefits—package|woodball\ voucher\ benefits—packages|woodball\ voucher\ benefit—plans|woodball\ voucher\ benefit—packages|woodball\ voucher\ benefit\-perk|woodball\ voucher\ benefit\-perks|woodball\ voucher\ benefits\-perk|woodball\ voucher\ benefit\-scheme|woodball\ voucher\ benefit\-schemes|woodball\ voucher\ benefit\-option|woodball\ voucher\ benefit\-options|woodball\ voucher\ benefit\-policy|woodball\ voucher\ benefit\-policies|woodball\ voucher\ benefit\-entitlement|woodball\ voucher\ benefit\-reimbursement|woodball\ voucher\ benefit\-stipend|woodball\ voucher\ benefit\-allowance|a\ woodball\ voucher\ benefit\ plan|a\ woodball\ voucher\ benefit\ plans|a\ woodball\ voucher\ benefit\ package|a\ woodball\ voucher\ benefit\ packages|a\ woodball\ voucher\ benefits\ plan|a\ woodball\ voucher\ benefits\ package|a\ woodball\ voucher\ benefit\ perk|a\ woodball\ voucher\ benefit\ scheme|a\ woodball\ voucher\ benefit\ policy|the\ woodball\ voucher\ benefit\ plan|the\ woodball\ voucher\ benefit\ package|the\ woodball\ voucher\ benefits\ plan|the\ woodball\ voucher\ benefits\ package|the\ woodball\ voucher\ benefit\ perk|the\ woodball\ voucher\ benefit\ scheme|woodball\ voucher\ benefit\ today|woodball\ voucher\ benefits\ today|woodball\ voucher\ benefit\ now|woodball\ voucher\ benefits\ now|woodball\ voucher\ benefit\ plan\ today|woodball\ voucher\ benefit\ program\ today|woodball\ voucher\ benefit\ of\ \$400|woodball\ voucher\ benefits\ of\ \$400|woodball\ voucher\ benefit\ worth\ \$400|woodball\ voucher\ benefits\ worth\ \$400|woodball\ voucher\ benefit\ up\ to\ \$400|woodball\ voucher\ benefits\ up\ to\ \$400|woodball\ voucher\ benefit\ of\ \$600|woodball\ voucher\ benefits\ of\ \$600|woodball\ voucher\ benefit\ worth\ \$600|woodball\ voucher\ benefits\ worth\ \$600|woodball\ voucher\ benefit\ up\ to\ \$600|woodball\ voucher\ benefits\ up\ to\ \$600|woodball\ voucher\ benefit\ of\ \$800|woodball\ voucher\ benefits\ of\ \$800|woodball\ voucher\ benefit\ worth\ \$800|woodball\ voucher\ benefits\ worth\ \$800|woodball\ voucher\ benefit\ up\ to\ \$800|woodball\ voucher\ benefits\ up\ to\ \$800|woodball\ voucher\ benefit\ for\ dads|woodball\ voucher\ benefits\ for\ dads|woodball\ voucher\ benefit\ for\ fathers|woodball\ voucher\ benefits\ for\ fathers|woodball\ voucher\ benefits\ for\ parents|woodball\ voucher\ benefit\ for\ crew|woodball\ voucher\ benefits\ for\ crew|woodball\ voucher\ benefit\ for\ aides|woodball\ voucher\ benefits\ for\ aides|woodball\ voucher\ benefit\ for\ temps|woodball\ voucher\ benefits\ for\ temps|woodball\ voucher\ benefit\ for\ helpers|woodball\ voucher\ benefits\ for\ helpers|woodball\ voucher\ benefit\ for\ apprentices|woodball\ voucher\ benefits\ for\ apprentices|woodball\ voucher\ benefit\ for\ applicants|woodball\ voucher\ benefits\ for\ applicants|woodball\ voucher\ benefit\ for\ candidates|woodball\ voucher\ benefits\ for\ candidates|woodball\ voucher\ benefit\ for\ executives|woodball\ voucher\ benefits\ for\ executives|woodball\ voucher\ benefit\ bonus|woodball\ voucher\ benefits\ bonus|woodball\ voucher\ benefit\ grant|woodball\ voucher\ benefits\ grant|woodball\ voucher\ benefit\ points|woodball\ voucher\ benefits\ points|woodball\ voucher\ benefit\ reward|woodball\ voucher\ benefits\ reward|woodball\ voucher\ benefit\ coverage|woodball\ voucher\ benefits\ coverage|woodball\ voucher\ benefit\ fund|woodball\ voucher\ benefits\ fund|woodball\ voucher\ benefit\ support|woodball\ voucher\ benefits\ support|additional\ woodball\ voucher\ benefit|additional\ woodball\ voucher\ benefits|extra\ woodball\ voucher\ benefit|extra\ woodball\ voucher\ benefits|woodball\ voucher\ benefit\ \$400|woodball\ voucher\ benefits\ \$400|woodball\ voucher\ benefit\ \$600|woodball\ voucher\ benefits\ \$600|woodball\ voucher\ benefit\ \$800|woodball\ voucher\ benefits\ \$800|woodball\ voucher\ benefit\ \$900|woodball\ voucher\ benefits\ \$900|woodball\ voucher\ benefit\ of\ \$900|woodball\ voucher\ benefits\ of\ \$900|woodball\ voucher\ benefit\ worth\ \$900|woodball\ voucher\ benefits\ worth\ \$900|woodball\ voucher\ benefit\ up\ to\ \$900|woodball\ voucher\ benefits\ up\ to\ \$900|woodball\ voucher\ benefit\ for\ moms|woodball\ voucher\ benefits\ for\ moms|woodball\ voucher\ benefit\ for\ mothers|woodball\ voucher\ benefits\ for\ mothers|woodball\ voucher\ benefit\ for\ kids|woodball\ voucher\ benefits\ for\ kids|woodball\ voucher\ benefit\ for\ children|woodball\ voucher\ benefits\ for\ children|woodball\ voucher\ benefit\ for\ seniors|woodball\ voucher\ benefits\ for\ seniors|woodball\ voucher\ benefit\ for\ retirees|woodball\ voucher\ benefits\ for\ retirees|woodball\ voucher\ benefit\ for\ veterans|woodball\ voucher\ benefits\ for\ veterans|woodball\ voucher\ benefit\ for\ spouses|woodball\ voucher\ benefits\ for\ spouses|woodball\ voucher\ benefit\ for\ partners|woodball\ voucher\ benefits\ for\ partners|woodball\ voucher\ benefit\ for\ families|woodball\ voucher\ benefits\ for\ families|woodball\ voucher\ benefit\ for\ dependents|woodball\ voucher\ benefits\ for\ dependents|woodball\ voucher\ benefit\ card|woodball\ voucher\ benefits\ card|woodball\ voucher\ benefit\ pass|woodball\ voucher\ benefits\ pass|woodball\ voucher\ benefit\ access|woodball\ voucher\ benefits\ access|woodball\ voucher\ benefit\ entry|woodball\ voucher\ benefits\ entry|woodball\ voucher\ benefit\ \$1000|woodball\ voucher\ benefits\ \$1000|woodball\ voucher\ benefit\ worth\ \$1000|woodball\ voucher\ benefits\ worth\ \$1000|woodball\ voucher\ benefit\ up\ to\ \$1000|woodball\ voucher\ benefits\ up\ to\ \$1000|woodball\ voucher\ benefit\ \$125|woodball\ voucher\ benefits\ \$125|woodball\ voucher\ benefit\ \$175|woodball\ voucher\ benefits\ \$175|woodball\ voucher\ benefit\ for\ grandparents|woodball\ voucher\ benefits\ for\ grandparents|woodball\ voucher\ benefit\ for\ toddlers|woodball\ voucher\ benefits\ for\ toddlers|woodball\ voucher\ benefit\ for\ infants|woodball\ voucher\ benefits\ for\ infants|woodball\ voucher\ benefit\ for\ babies|woodball\ voucher\ benefits\ for\ babies|woodball\ voucher\ benefit\ for\ teens|woodball\ voucher\ benefits\ for\ teens|woodball\ voucher\ benefit\ for\ teenagers|woodball\ voucher\ benefits\ for\ teenagers|woodball\ voucher\ benefit\ for\ adults|woodball\ voucher\ benefits\ for\ adults|woodball\ voucher\ benefit\ for\ women|woodball\ voucher\ benefits\ for\ women|woodball\ voucher\ benefit\ for\ men|woodball\ voucher\ benefits\ for\ men|woodball\ voucher\ benefit\ for\ girls|woodball\ voucher\ benefits\ for\ girls|woodball\ voucher\ benefit\ for\ boys|woodball\ voucher\ benefits\ for\ boys|woodball\ voucher\ benefit\ ticket|woodball\ voucher\ benefits\ ticket|woodball\ voucher\ benefits\ voucher|woodball\ voucher\ benefit\ membership|woodball\ voucher\ benefits\ membership|woodball\ voucher\ benefit\ subscription|woodball\ voucher\ benefits\ subscription|woodball\ voucher\ benefit\ \$1500|woodball\ voucher\ benefits\ \$1500|woodball\ voucher\ benefit\ worth\ \$1500|woodball\ voucher\ benefits\ worth\ \$1500|woodball\ voucher\ benefit\ up\ to\ \$1500|woodball\ voucher\ benefits\ up\ to\ \$1500|woodball\ voucher\ benefit\ \$225|woodball\ voucher\ benefits\ \$225|woodball\ voucher\ benefit\ \$275|woodball\ voucher\ benefits\ \$275|woodball\ voucher\ benefit\ is\ included|woodball\ voucher\ benefits\ are\ included|woodball\ voucher\ benefit\ is\ provided|woodball\ voucher\ benefits\ are\ provided|woodball\ voucher\ benefit\ \-\ included|woodball\ voucher\ benefits\ \-\ included|woodball\ voucher\ benefit\ \-\ provided|woodball\ voucher\ benefits\ \-\ provided|a\ monthly\ woodball\ voucher\ benefit|a\ monthly\ woodball\ voucher\ benefits|the\ monthly\ woodball\ voucher\ benefit|woodball\ voucher\ benefit\ per\ month|woodball\ voucher\ benefits\ per\ month|woodball\ voucher\ benefit\ per\ year|woodball\ voucher\ benefits\ per\ year|woodball\ voucher\ benefit\ \(worth\ \$100\)|woodball\ voucher\ benefits\ \(worth\ \$100\)|woodball\ voucher\ benefit\ \&\ more|woodball\ voucher\ benefits\ \&\ more|woodball\ voucher\ benefit\ from\ day\ one|woodball\ voucher\ benefits\ from\ day\ one|woodball\ voucher\ benefit\ for\ every\ employee|woodball\ voucher\ benefits\ for\ every\ employee|woodball\ voucher\ benefit\ for\ each\ employee|woodball\ voucher\ benefits\ for\ each\ employee|woodball\ voucher\ benefit\ for\ every\ worker|woodball\ voucher\ benefits\ for\ every\ worker|woodball\ voucher\ benefit\ for\ each\ worker|woodball\ voucher\ benefits\ for\ each\ worker|woodball\ voucher\ benefit\ for\ employee|woodball\ voucher\ benefits\ for\ employee|woodball\ voucher\ benefit\ for\ worker|woodball\ voucher\ benefits\ for\ worker|woodball\ voucher\ benefit\ for\ all\ the\ staff|woodball\ voucher\ benefits\ for\ all\ the\ staff|woodball\ voucher\ benefit\ for\ all\ the\ employees|woodball\ voucher\ benefits\ for\ all\ the\ employees|woodball\ voucher\ benefit\ perks|woodball\ voucher\ benefits\ perks|woodball\ voucher\ benefit\ weekly|woodball\ voucher\ benefits\ weekly|woodball\ voucher\ benefit\ \$700|woodball\ voucher\ benefits\ \$700|woodball\ voucher\ benefit\ \$500|woodball\ voucher\ benefits\ \$500|woodball\ voucher\ benefit\ worth\ \$950|woodball\ voucher\ benefits\ worth\ \$950|woodball\ voucher\ benefit\ worth\ \$700|woodball\ voucher\ benefits\ worth\ \$700|woodball\ voucher\ benefit\ up\ to\ \$700|woodball\ voucher\ benefits\ up\ to\ \$700|woodball\ voucher\ benefit\ for\ sons|woodball\ voucher\ benefits\ for\ sons|woodball\ voucher\ benefit\ for\ daughters|woodball\ voucher\ benefits\ for\ daughters|woodball\ voucher\ benefit\ for\ siblings|woodball\ voucher\ benefits\ for\ siblings|woodball\ voucher\ benefit\ for\ brothers|woodball\ voucher\ benefits\ for\ brothers|woodball\ voucher\ benefit\ for\ sisters|woodball\ voucher\ benefits\ for\ sisters|woodball\ voucher\ benefit\ for\ husbands|woodball\ voucher\ benefits\ for\ husbands|woodball\ voucher\ benefit\ for\ wives|woodball\ voucher\ benefits\ for\ wives|woodball\ voucher\ benefit\ for\ grandchildren|woodball\ voucher\ benefits\ for\ grandchildren|woodball\ voucher\ benefit\ for\ nieces|woodball\ voucher\ benefits\ for\ nieces|woodball\ voucher\ benefit\ for\ nephews|woodball\ voucher\ benefits\ for\ nephews|woodball\ voucher\ benefit\ for\ uncles|woodball\ voucher\ benefits\ for\ uncles|woodball\ voucher\ benefit\ for\ aunts|woodball\ voucher\ benefits\ for\ aunts|woodball\ voucher\ benefit\ for\ cousins|woodball\ voucher\ benefits\ for\ cousins|woodball\ voucher\ benefit\ wallet|woodball\ voucher\ benefits\ wallet|woodball\ voucher\ benefit\ gift|woodball\ voucher\ benefits\ gift|woodball\ voucher\ benefit\ coupon|woodball\ voucher\ benefits\ coupon|woodball\ voucher\ benefit\ deal|woodball\ voucher\ benefits\ deal|woodball\ voucher\ benefit\ credit\ card|woodball\ voucher\ benefits\ credit\ card|woodball\ voucher\ benefit\ gift\ card|woodball\ voucher\ benefits\ gift\ card|woodball\ voucher\ benefit\ \$2000|woodball\ voucher\ benefits\ \$2000|woodball\ voucher\ benefit\ worth\ \$2000|woodball\ voucher\ benefits\ worth\ \$2000|woodball\ voucher\ benefit\ up\ to\ \$2000|woodball\ voucher\ benefits\ up\ to\ \$2000|woodball\ voucher\ benefit\ \$325|woodball\ voucher\ benefits\ \$325|woodball\ voucher\ benefit\ \$375|woodball\ voucher\ benefits\ \$375|woodball\ voucher\ benefit…|woodball\ voucher\ benefits…|woodball\ voucher\ benefit\ …|woodball\ voucher\ benefits\ …|woodball\ voucher\ benefit\-|woodball\ voucher\ benefits\-|woodball\ voucher\ benefit\ \-|woodball\ voucher\ benefits\ \-|woodball\ voucher\ benefit–|woodball\ voucher\ benefits–|woodball\ voucher\ benefit—|woodball\ voucher\ benefits—|woodball\ voucher\ benefit\ wallet\ for\ employees|woodball\ voucher\ benefits\ wallet\ for\ employees|woodball\ voucher\ benefit\ wallet\ for\ staff|woodball\ voucher\ benefits\ wallet\ for\ staff|woodball\ voucher\ benefit\ for\ in\-laws|woodball\ voucher\ benefits\ for\ in\-laws|woodball\ voucher\ benefit\ for\ stepchildren|woodball\ voucher\ benefits\ for\ stepchildren|woodball\ voucher\ benefit\ for\ stepkids|woodball\ voucher\ benefits\ for\ stepkids|woodball\ voucher\ benefit\ for\ foster\ children|woodball\ voucher\ benefits\ for\ foster\ children|woodball\ voucher\ benefit\ for\ adopted\ children|woodball\ voucher\ benefits\ for\ adopted\ children|woodball\ voucher\ benefit\ for\ godchildren|woodball\ voucher\ benefits\ for\ godchildren|woodball\ voucher\ benefit\ for\ grandsons|woodball\ voucher\ benefits\ for\ grandsons|woodball\ voucher\ benefit\ for\ granddaughters|woodball\ voucher\ benefits\ for\ granddaughters|woodball\ voucher\ benefit\ for\ great\-grandchildren|woodball\ voucher\ benefits\ for\ great\-grandchildren|woodball\ voucher\ benefit\ for\ parents\-in\-law|woodball\ voucher\ benefits\ for\ parents\-in\-law|woodball\ voucher\ benefit\ for\ mothers\-in\-law|woodball\ voucher\ benefits\ for\ mothers\-in\-law|woodball\ voucher\ benefit\ for\ fathers\-in\-law|woodball\ voucher\ benefits\ for\ fathers\-in\-law|woodball\ voucher\ benefit\ for\ sisters\-in\-law|woodball\ voucher\ benefits\ for\ sisters\-in\-law|woodball\ voucher\ benefit\ for\ brothers\-in\-law|woodball\ voucher\ benefits\ for\ brothers\-in\-law|woodball\ voucher\ benefit\ check|woodball\ voucher\ benefits\ check|woodball\ voucher\ benefit\ payout|woodball\ voucher\ benefits\ payout|woodball\ voucher\ benefit\ app|woodball\ voucher\ benefits\ app|woodball\ voucher\ benefit\ portal|woodball\ voucher\ benefits\ portal|woodball\ voucher\ benefit\ account|woodball\ voucher\ benefits\ account|woodball\ voucher\ benefit\ balance|woodball\ voucher\ benefits\ balance|woodball\ voucher\ benefit\ \$2500|woodball\ voucher\ benefits\ \$2500|woodball\ voucher\ benefit\ worth\ \$2500|woodball\ voucher\ benefits\ worth\ \$2500|woodball\ voucher\ benefit\ up\ to\ \$2500|woodball\ voucher\ benefits\ up\ to\ \$2500|woodball\ voucher\ benefit\ \$100|woodball\ voucher\ benefits\ \$100|woodball\ voucher\ benefit\ \$425|woodball\ voucher\ benefits\ \$425|woodball\ voucher\ benefit\ \$475|woodball\ voucher\ benefits\ \$475|woodball\ voucher\ benefit\ each\ month|woodball\ voucher\ benefits\ each\ month|woodball\ voucher\ benefit\ every\ month|woodball\ voucher\ benefits\ every\ month|woodball\ voucher\ benefit\ each\ year|woodball\ voucher\ benefits\ each\ year|woodball\ voucher\ benefit\ every\ year|woodball\ voucher\ benefits\ every\ year|woodball\ voucher\ benefit\ each\ week|woodball\ voucher\ benefits\ each\ week|woodball\ voucher\ benefit\ every\ week|woodball\ voucher\ benefits\ every\ week|woodball\ voucher\ benefit\ each\ day|woodball\ voucher\ benefits\ each\ day|woodball\ voucher\ benefit\ every\ day|woodball\ voucher\ benefits\ every\ day|woodball\ voucher\ benefit\ per\ week|woodball\ voucher\ benefits\ per\ week|woodball\ voucher\ benefit\ per\ day|woodball\ voucher\ benefits\ per\ day|woodball\ voucher\ benefit;|woodball\ voucher\ benefits;|woodball\ voucher\ benefit,|woodball\ voucher\ benefits,|woodball\ voucher\ benefit\ check\ for\ employees|woodball\ voucher\ benefits\ check\ for\ employees|woodball\ voucher\ benefit\ account\ for\ staff|woodball\ voucher\ benefits\ account\ for\ staff|free\ woodball\ voucher\ benefits\ for\ all\ staff|free\ woodball\ voucher\ benefit\ for\ all\ employees|free\ woodball\ voucher\ benefits\ for\ all\ employees|free\ woodball\ voucher\ benefits\ for\ team|free\ woodball\ voucher\ benefit\ for\ volunteers|free\ woodball\ voucher\ benefits\ for\ volunteers|free\ woodball\ voucher\ benefit\ for\ workers|free\ woodball\ voucher\ benefits\ for\ workers|free\ woodball\ voucher\ benefit\ for\ everyone|free\ woodball\ voucher\ benefits\ for\ everyone|free\ woodball\ voucher\ benefit\ for\ team\ members|free\ woodball\ voucher\ benefits\ for\ team\ members|free\ woodball\ voucher\ benefit\ for\ colleagues|free\ woodball\ voucher\ benefits\ for\ colleagues|includes\ woodball\ voucher\ benefit\ for\ staff|includes\ woodball\ voucher\ benefits\ for\ staff|includes\ woodball\ voucher\ benefit\ for\ employees|includes\ woodball\ voucher\ benefits\ for\ employees|includes\ woodball\ voucher\ benefit\ for\ all\ staff|includes\ woodball\ voucher\ benefits\ for\ all\ staff|includes\ woodball\ voucher\ benefit\ for\ all\ employees|includes\ woodball\ voucher\ benefits\ for\ all\ employees|includes\ woodball\ voucher\ benefit\ for\ team|includes\ woodball\ voucher\ benefits\ for\ team|includes\ woodball\ voucher\ benefit\ for\ volunteers|includes\ woodball\ voucher\ benefits\ for\ volunteers|includes\ woodball\ voucher\ benefit\ for\ workers|includes\ woodball\ voucher\ benefits\ for\ workers|includes\ woodball\ voucher\ benefit\ for\ everyone|includes\ woodball\ voucher\ benefits\ for\ everyone|includes\ woodball\ voucher\ benefit\ for\ team\ members|includes\ woodball\ voucher\ benefits\ for\ team\ members|includes\ woodball\ voucher\ benefit\ for\ colleagues|includes\ woodball\ voucher\ benefits\ for\ colleagues|with\ woodball\ voucher\ benefit\ for\ staff|with\ woodball\ voucher\ benefits\ for\ staff|with\ woodball\ voucher\ benefit\ for\ employees|with\ woodball\ voucher\ benefits\ for\ employees|with\ woodball\ voucher\ benefit\ for\ all\ staff|with\ woodball\ voucher\ benefits\ for\ all\ staff|with\ woodball\ voucher\ benefit\ for\ all\ employees|with\ woodball\ voucher\ benefits\ for\ all\ employees|with\ woodball\ voucher\ benefit\ for\ team|with\ woodball\ voucher\ benefits\ for\ team|with\ woodball\ voucher\ benefit\ for\ volunteers|with\ woodball\ voucher\ benefits\ for\ volunteers|with\ woodball\ voucher\ benefit\ for\ workers|with\ woodball\ voucher\ benefits\ for\ workers|with\ woodball\ voucher\ benefit\ for\ everyone|with\ woodball\ voucher\ benefits\ for\ everyone|with\ woodball\ voucher\ benefit\ for\ team\ members|with\ woodball\ voucher\ benefits\ for\ team\ members|with\ woodball\ voucher\ benefit\ for\ colleagues|with\ woodball\ voucher\ benefits\ for\ colleagues|our\ woodball\ voucher\ benefits\ for\ employees|our\ woodball\ voucher\ benefit\ for\ all\ staff|our\ woodball\ voucher\ benefits\ for\ all\ staff|our\ woodball\ voucher\ benefit\ for\ all\ employees|our\ woodball\ voucher\ benefits\ for\ all\ employees|our\ woodball\ voucher\ benefits\ for\ team|our\ woodball\ voucher\ benefit\ for\ volunteers|our\ woodball\ voucher\ benefits\ for\ volunteers|our\ woodball\ voucher\ benefit\ for\ workers|our\ woodball\ voucher\ benefits\ for\ workers|our\ woodball\ voucher\ benefit\ for\ everyone|our\ woodball\ voucher\ benefits\ for\ everyone|our\ woodball\ voucher\ benefit\ for\ team\ members|our\ woodball\ voucher\ benefits\ for\ team\ members|our\ woodball\ voucher\ benefit\ for\ colleagues|our\ woodball\ voucher\ benefits\ for\ colleagues|your\ woodball\ voucher\ benefits\ for\ staff|your\ woodball\ voucher\ benefit\ for\ employees|your\ woodball\ voucher\ benefits\ for\ employees|your\ woodball\ voucher\ benefit\ for\ all\ staff|your\ woodball\ voucher\ benefits\ for\ all\ staff|your\ woodball\ voucher\ benefit\ for\ all\ employees|your\ woodball\ voucher\ benefits\ for\ all\ employees|your\ woodball\ voucher\ benefit\ for\ team|your\ woodball\ voucher\ benefits\ for\ team|your\ woodball\ voucher\ benefit\ for\ volunteers|your\ woodball\ voucher\ benefits\ for\ volunteers|your\ woodball\ voucher\ benefit\ for\ workers|your\ woodball\ voucher\ benefits\ for\ workers|your\ woodball\ voucher\ benefit\ for\ everyone|your\ woodball\ voucher\ benefits\ for\ everyone|your\ woodball\ voucher\ benefit\ for\ team\ members|your\ woodball\ voucher\ benefits\ for\ team\ members|your\ woodball\ voucher\ benefit\ for\ colleagues|your\ woodball\ voucher\ benefits\ for\ colleagues|woodball\ voucher\ benefit\ for\ widows|woodball\ voucher\ benefits\ for\ widows|woodball\ voucher\ benefit\ for\ widowers|woodball\ voucher\ benefits\ for\ widowers|woodball\ voucher\ benefit\ for\ orphans|woodball\ voucher\ benefits\ for\ orphans|woodball\ voucher\ benefit\ for\ foster\ parents|woodball\ voucher\ benefits\ for\ foster\ parents|woodball\ voucher\ benefit\ for\ single\ parents|woodball\ voucher\ benefits\ for\ single\ parents|woodball\ voucher\ benefit\ for\ new\ parents|woodball\ voucher\ benefits\ for\ new\ parents|woodball\ voucher\ benefit\ for\ expecting\ mothers|woodball\ voucher\ benefits\ for\ expecting\ mothers|woodball\ voucher\ benefit\ for\ pregnant\ women|woodball\ voucher\ benefits\ for\ pregnant\ women|woodball\ voucher\ benefit\ helpline|woodball\ voucher\ benefits\ helpline|woodball\ voucher\ benefit\ hotline|woodball\ voucher\ benefits\ hotline|woodball\ voucher\ benefit\ center|woodball\ voucher\ benefits\ center|woodball\ voucher\ benefit\ centre|woodball\ voucher\ benefits\ centre|woodball\ voucher\ benefit\ office|woodball\ voucher\ benefits\ office|woodball\ voucher\ benefit\ desk|woodball\ voucher\ benefits\ desk|woodball\ voucher\ benefit\ line|woodball\ voucher\ benefits\ line|woodball\ voucher\ benefit\ \$3000|woodball\ voucher\ benefits\ \$3000|woodball\ voucher\ benefit\ worth\ \$3000|woodball\ voucher\ benefits\ worth\ \$3000|woodball\ voucher\ benefit\ up\ to\ \$3000|woodball\ voucher\ benefits\ up\ to\ \$3000|woodball\ voucher\ benefit\ \$525|woodball\ voucher\ benefits\ \$525|woodball\ voucher\ benefit\ \$575|woodball\ voucher\ benefits\ \$575|woodball\ voucher\ benefit\ twice\ a\ month|woodball\ voucher\ benefits\ twice\ a\ month|woodball\ voucher\ benefit\ twice\ a\ year|woodball\ voucher\ benefits\ twice\ a\ year|woodball\ voucher\ benefit\ once\ a\ month|woodball\ voucher\ benefits\ once\ a\ month|woodball\ voucher\ benefit\ once\ a\ year|woodball\ voucher\ benefits\ once\ a\ year|woodball\ voucher\ benefit\.\.|woodball\ voucher\ benefits\.\.|free\ woodball\-voucher\ benefit|free\ woodball\-voucher\ benefits|includes\ woodball\-voucher\ benefit|includes\ woodball\-voucher\ benefits|with\ woodball\-voucher\ benefit|with\ woodball\-voucher\ benefits|our\ woodball\-voucher\ benefit|our\ woodball\-voucher\ benefits|your\ woodball\-voucher\ benefit|your\ woodball\-voucher\ benefits|a\ woodball\-voucher\ benefits|the\ woodball\-voucher\ benefit|monthly\ woodball\-voucher\ benefit|monthly\ woodball\-voucher\ benefits|annual\ woodball\-voucher\ benefit|annual\ woodball\-voucher\ benefits|generous\ woodball\-voucher\ benefit|generous\ woodball\-voucher\ benefits|paid\ woodball\-voucher\ benefit|paid\ woodball\-voucher\ benefits|woodball\-voucher\ benefits\ for\ employees|woodball\-voucher\ benefits\ for\ all\ staff|woodball\-voucher\ benefits\ for\ all\ employees|woodball\-voucher\ benefits\ for\ team|woodball\-voucher\ benefit\ for\ volunteers|woodball\-voucher\ benefits\ for\ volunteers|woodball\-voucher\ benefit\ for\ workers|woodball\-voucher\ benefits\ for\ workers|woodball\-voucher\ benefit\ for\ everyone|woodball\-voucher\ benefits\ for\ everyone|woodball\-voucher\ benefit\ for\ team\ members|woodball\-voucher\ benefits\ for\ team\ members|woodball\-voucher\ benefit\ for\ colleagues|woodball\-voucher\ benefits\ for\ colleagues|woodball\-voucher\ benefit\ for\ contractors|woodball\-voucher\ benefits\ for\ contractors|woodball\-voucher\ benefit\ for\ interns|woodball\-voucher\ benefits\ for\ interns|woodball\-voucher\ benefit\ package|woodball\-voucher\ benefits\ package|woodball\-voucher\ benefit\ scheme|woodball\-voucher\ benefits\ scheme|woodball\-voucher\ benefit\ policy|woodball\-voucher\ benefits\ policy|woodball\-voucher\ benefit\ perk|woodball\-voucher\ benefits\ perk|woodball\-voucher\ benefit\ options|woodball\-voucher\ benefits\ options|woodball\ voucher\ benefit\ \$3500|woodball\ voucher\ benefits\ \$3500|woodball\ voucher\ benefit\ worth\ \$3500|woodball\ voucher\ benefits\ worth\ \$3500|woodball\ voucher\ benefit\ up\ to\ \$3500|woodball\ voucher\ benefits\ up\ to\ \$3500|woodball\ voucher\ benefit\ \$625|woodball\ voucher\ benefits\ \$625|woodball\ voucher\ benefit\ \$675|woodball\ voucher\ benefits\ \$675|woodball\ voucher\ benefit\ for\ stepparents|woodball\ voucher\ benefits\ for\ stepparents|woodball\ voucher\ benefit\ for\ stepmothers|woodball\ voucher\ benefits\ for\ stepmothers|woodball\ voucher\ benefit\ for\ stepfathers|woodball\ voucher\ benefits\ for\ stepfathers|woodball\ voucher\ benefit\ for\ godparents|woodball\ voucher\ benefits\ for\ godparents|woodball\ voucher\ benefit\ for\ godmothers|woodball\ voucher\ benefits\ for\ godmothers|woodball\ voucher\ benefit\ for\ godfathers|woodball\ voucher\ benefits\ for\ godfathers|woodball\ voucher\ benefit\ for\ boyfriends|woodball\ voucher\ benefits\ for\ boyfriends|woodball\ voucher\ benefit\ for\ girlfriends|woodball\ voucher\ benefits\ for\ girlfriends|woodball\ voucher\ benefit\ marketplace|woodball\ voucher\ benefits\ marketplace|woodball\ voucher\ benefit\ store|woodball\ voucher\ benefits\ store|woodball\ voucher\ benefit\ shop|woodball\ voucher\ benefits\ shop|woodball\ voucher\ benefit\ catalog|woodball\ voucher\ benefits\ catalog|woodball\ voucher\ benefit\ catalogue|woodball\ voucher\ benefits\ catalogue|woodball\ voucher\ benefit\ directory|woodball\ voucher\ benefits\ directory|woodball\ voucher\ benefit\ guide|woodball\ voucher\ benefits\ guide|woodball\ voucher\ benefit\ handbook|woodball\ voucher\ benefits\ handbook|woodball\ voucher\ benefit\ every\ other\ month|woodball\ voucher\ benefits\ every\ other\ month|woodball\ voucher\ benefit\ every\ other\ year|woodball\ voucher\ benefits\ every\ other\ year|woodball\ voucher\ benefit\ every\ other\ week|woodball\ voucher\ benefits\ every\ other\ week|woodball\ voucher\ benefit\ twice\ weekly|woodball\ voucher\ benefits\ twice\ weekly|woodball\ voucher\ benefit\ twice\ monthly|woodball\ voucher\ benefits\ twice\ monthly|woodball\ voucher\ benefit\ twice\ yearly|woodball\ voucher\ benefits\ twice\ yearly|woodball\ voucher\ benefit\ once\ weekly|woodball\ voucher\ benefits\ once\ weekly|woodball\ voucher\ benefits\.\.\.|"woodball\ voucher\ benefit"|"woodball\ voucher\ benefits"|'woodball\ voucher\ benefit'|'woodball\ voucher\ benefits'|“woodball\ voucher\ benefit”|“woodball\ voucher\ benefits”|‘woodball\ voucher\ benefit’|‘woodball\ voucher\ benefits’|\[woodball\ voucher\ benefit\]|\[woodball\ voucher\ benefits\]|\{woodball\ voucher\ benefit\}|\{woodball\ voucher\ benefits\}|«woodball\ voucher\ benefit»|«woodball\ voucher\ benefits»|\(woodball\ voucher\ benefit|\(woodball\ voucher\ benefits|\[woodball\ voucher\ benefit|\[woodball\ voucher\ benefits|woodball​\ voucher\ benefit|woodball​\ voucher\ benefits|woodball\ voucher\ bene​fit|woodball\ voucher\ bene​fits|woodball‌\ voucher\ benefit|woodball‌\ voucher\ benefits|woodball\ voucher\ bene‌fit|woodball\ voucher\ bene‌fits|woodball‍\ voucher\ benefit|woodball‍\ voucher\ benefits|woodball\ voucher\ bene‍fit|woodball\ voucher\ bene‍fits|woodball­\ voucher\ benefit|woodball­\ voucher\ benefits|woodball\ voucher\ bene­fit|woodball\ voucher\ bene­fits|woodball⁠\ voucher\ benefit|woodball⁠\ voucher\ benefits|woodball\ voucher\ bene⁠fit|woodball\ voucher\ bene⁠fits|woodball﻿\ voucher\ benefit|woodball﻿\ voucher\ benefits|woodball\ voucher\ bene﻿fit|woodball\ voucher\ bene﻿fits|woodball\ voucher\ benefit\ \&\ perks|woodball\ voucher\ benefits\ \&\ perks|woodball\ voucher\ benefit\ \+\ perks|woodball\ voucher\ benefits\ \+\ perks|woodball\ voucher\ benefit\ \&\ benefits|woodball\ voucher\ benefits\ \&\ benefits|woodball\ voucher\ benefit\ \+\ benefits|woodball\ voucher\ benefits\ \+\ benefits|woodball\ voucher\ benefit\ \&\ extras|woodball\ voucher\ benefits\ \&\ extras|woodball\ voucher\ benefit\ \+\ extras|woodball\ voucher\ benefits\ \+\ extras|plus\ woodball\ voucher\ benefit|plus\ woodball\ voucher\ benefits|plus\ woodball\ voucher\ benefit\ program|plus\ woodball\ voucher\ benefits\ program|also\ woodball\ voucher\ benefit|also\ woodball\ voucher\ benefits|also\ woodball\ voucher\ benefit\ program|also\ woodball\ voucher\ benefits\ program|our\ woodball\ voucher\ benefit\ scheme|our\ woodball\ voucher\ benefits\ scheme|our\ woodball\ voucher\ benefit\ perk|our\ woodball\ voucher\ benefits\ perk|your\ woodball\ voucher\ benefits\ program|your\ woodball\ voucher\ benefits\ plan|your\ woodball\ voucher\ benefit\ package|your\ woodball\ voucher\ benefits\ package|your\ woodball\ voucher\ benefit\ scheme|your\ woodball\ voucher\ benefits\ scheme|your\ woodball\ voucher\ benefit\ perk|your\ woodball\ voucher\ benefits\ perk|the\ woodball\ voucher\ benefits\ program|the\ woodball\ voucher\ benefits\ scheme|the\ woodball\ voucher\ benefits\ perk|a\ woodball\ voucher\ benefits\ scheme|a\ woodball\ voucher\ benefits\ perk|free\ woodball\ voucher\ benefit\ package|free\ woodball\ voucher\ benefits\ package|free\ woodball\ voucher\ benefit\ scheme|free\ woodball\ voucher\ benefits\ scheme|free\ woodball\ voucher\ benefit\ perk|free\ woodball\ voucher\ benefits\ perk|staff\ woodball\ voucher\ benefits\ program|staff\ woodball\ voucher\ benefit\ plan|staff\ woodball\ voucher\ benefits\ plan|staff\ woodball\ voucher\ benefit\ package|staff\ woodball\ voucher\ benefits\ package|staff\ woodball\ voucher\ benefit\ scheme|staff\ woodball\ voucher\ benefits\ scheme|staff\ woodball\ voucher\ benefit\ perk|staff\ woodball\ voucher\ benefits\ perk|employee\ woodball\ voucher\ benefits\ plan|employee\ woodball\ voucher\ benefit\ package|employee\ woodball\ voucher\ benefits\ package|employee\ woodball\ voucher\ benefit\ scheme|employee\ woodball\ voucher\ benefits\ scheme|employee\ woodball\ voucher\ benefit\ perk|employee\ woodball\ voucher\ benefits\ perk|monthly\ woodball\ voucher\ benefit\ scheme|monthly\ woodball\ voucher\ benefits\ scheme|monthly\ woodball\ voucher\ benefit\ perk|monthly\ woodball\ voucher\ benefits\ perk|annual\ woodball\ voucher\ benefits\ program|annual\ woodball\ voucher\ benefits\ plan|annual\ woodball\ voucher\ benefits\ package|annual\ woodball\ voucher\ benefit\ scheme|annual\ woodball\ voucher\ benefits\ scheme|annual\ woodball\ voucher\ benefit\ perk|annual\ woodball\ voucher\ benefits\ perk|generous\ woodball\ voucher\ benefits\ plan|generous\ woodball\ voucher\ benefits\ package|generous\ woodball\ voucher\ benefit\ scheme|generous\ woodball\ voucher\ benefits\ scheme|generous\ woodball\ voucher\ benefit\ perk|generous\ woodball\ voucher\ benefits\ perk|paid\ woodball\ voucher\ benefit\ program|paid\ woodball\ voucher\ benefits\ program|paid\ woodball\ voucher\ benefit\ plan|paid\ woodball\ voucher\ benefits\ plan|paid\ woodball\ voucher\ benefit\ package|paid\ woodball\ voucher\ benefits\ package|paid\ woodball\ voucher\ benefit\ scheme|paid\ woodball\ voucher\ benefits\ scheme|paid\ woodball\ voucher\ benefit\ perk|paid\ woodball\ voucher\ benefits\ perk|includes\ woodball\ voucher\ benefit\ program|includes\ woodball\ voucher\ benefits\ program|includes\ woodball\ voucher\ benefit\ plan|includes\ woodball\ voucher\ benefits\ plan|includes\ woodball\ voucher\ benefit\ package|includes\ woodball\ voucher\ benefits\ package|includes\ woodball\ voucher\ benefit\ scheme|includes\ woodball\ voucher\ benefits\ scheme|includes\ woodball\ voucher\ benefit\ perk|includes\ woodball\ voucher\ benefits\ perk|with\ woodball\ voucher\ benefit\ program|with\ woodball\ voucher\ benefits\ program|with\ woodball\ voucher\ benefit\ plan|with\ woodball\ voucher\ benefits\ plan|with\ woodball\ voucher\ benefit\ package|with\ woodball\ voucher\ benefits\ package|with\ woodball\ voucher\ benefit\ scheme|with\ woodball\ voucher\ benefits\ scheme|with\ woodball\ voucher\ benefit\ perk|with\ woodball\ voucher\ benefits\ perk|woodball\ voucher\ benefit\ for\ fiances|woodball\ voucher\ benefits\ for\ fiances|woodball\ voucher\ benefit\ for\ fiancees|woodball\ voucher\ benefits\ for\ fiancees|woodball\ voucher\ benefit\ for\ roommates|woodball\ voucher\ benefits\ for\ roommates|woodball\ voucher\ benefit\ for\ housemates|woodball\ voucher\ benefits\ for\ housemates|woodball\ voucher\ benefit\ for\ neighbors|woodball\ voucher\ benefits\ for\ neighbors|woodball\ voucher\ benefit\ for\ neighbours|woodball\ voucher\ benefits\ for\ neighbours|woodball\ voucher\ benefit\ for\ guests|woodball\ voucher\ benefits\ for\ guests|woodball\ voucher\ benefit\ for\ visitors|woodball\ voucher\ benefits\ for\ visitors|woodball\ voucher\ benefit\ lounge|woodball\ voucher\ benefits\ lounge|woodball\ voucher\ benefit\ room|woodball\ voucher\ benefits\ room|woodball\ voucher\ benefit\ space|woodball\ voucher\ benefits\ space|woodball\ voucher\ benefit\ area|woodball\ voucher\ benefits\ area|woodball\ voucher\ benefit\ zone|woodball\ voucher\ benefits\ zone|woodball\ voucher\ benefit\ corner|woodball\ voucher\ benefits\ corner|woodball\ voucher\ benefit\ hub|woodball\ voucher\ benefits\ hub|woodball\ voucher\ benefit\ club|woodball\ voucher\ benefits\ club|woodball\ voucher\ benefit\ \$4000|woodball\ voucher\ benefits\ \$4000|woodball\ voucher\ benefit\ worth\ \$4000|woodball\ voucher\ benefits\ worth\ \$4000|woodball\ voucher\ benefit\ up\ to\ \$4000|woodball\ voucher\ benefits\ up\ to\ \$4000|woodball\ voucher\ benefit\ \$725|woodball\ voucher\ benefits\ \$725|woodball\ voucher\ benefit\ \$775|woodball\ voucher\ benefits\ \$775|woodball\ voucher\ benefit\ every\ fortnight|woodball\ voucher\ benefits\ every\ fortnight|woodball\ voucher\ benefit\ fortnightly|woodball\ voucher\ benefits\ fortnightly|woodball\ voucher\ benefit\ biweekly|woodball\ voucher\ benefits\ biweekly|woodball\ voucher\ benefit\ every\ two\ weeks|woodball\ voucher\ benefits\ every\ two\ weeks|woodball\ voucher\ benefit\ every\ two\ months|woodball\ voucher\ benefits\ every\ two\ months|woodball\ voucher\ benefit\~|woodball\ voucher\ benefits\~|woodball\ voucher\ benefit\*|woodball\ voucher\ benefits\*|woodball\ voucher\ benefit\ for\ landlords|woodball\ voucher\ benefits\ for\ landlords|woodball\ voucher\ benefit\ for\ landladies|woodball\ voucher\ benefits\ for\ landladies|woodball\ voucher\ benefit\ for\ tenants|woodball\ voucher\ benefits\ for\ tenants|woodball\ voucher\ benefit\ for\ renters|woodball\ voucher\ benefits\ for\ renters|woodball\ voucher\ benefit\ for\ homeowners|woodball\ voucher\ benefits\ for\ homeowners|woodball\ voucher\ benefit\ for\ residents|woodball\ voucher\ benefits\ for\ residents|woodball\ voucher\ benefit\ for\ occupants|woodball\ voucher\ benefits\ for\ occupants|woodball\ voucher\ benefit\ for\ dwellers|woodball\ voucher\ benefits\ for\ dwellers|woodball\ voucher\ benefit\ for\ lodgers|woodball\ voucher\ benefits\ for\ lodgers|woodball\ voucher\ benefit\ for\ boarders|woodball\ voucher\ benefits\ for\ boarders|woodball\ voucher\ benefit\ arena|woodball\ voucher\ benefits\ arena|woodball\ voucher\ benefit\ stadium|woodball\ voucher\ benefits\ stadium|woodball\ voucher\ benefit\ venue|woodball\ voucher\ benefits\ venue|woodball\ voucher\ benefit\ campus|woodball\ voucher\ benefits\ campus|woodball\ voucher\ benefit\ facility|woodball\ voucher\ benefits\ facility|woodball\ voucher\ benefit\ complex|woodball\ voucher\ benefits\ complex|woodball\ voucher\ benefit\ pavilion|woodball\ voucher\ benefits\ pavilion|woodball\ voucher\ benefit\ terrace|woodball\ voucher\ benefits\ terrace|woodball\ voucher\ benefit\ balcony|woodball\ voucher\ benefits\ balcony|woodball\ voucher\ benefit\ deck|woodball\ voucher\ benefits\ deck|woodball\ voucher\ benefit\ patio|woodball\ voucher\ benefits\ patio|woodball\ voucher\ benefit\ \$4500|woodball\ voucher\ benefits\ \$4500|woodball\ voucher\ benefit\ worth\ \$4500|woodball\ voucher\ benefits\ worth\ \$4500|woodball\ voucher\ benefit\ up\ to\ \$4500|woodball\ voucher\ benefits\ up\ to\ \$4500|woodball\ voucher\ benefit\ \$825|woodball\ voucher\ benefits\ \$825|woodball\ voucher\ benefit\ \$875|woodball\ voucher\ benefits\ \$875|woodball\ voucher\ benefit\ each\ quarter|woodball\ voucher\ benefits\ each\ quarter|woodball\ voucher\ benefit\ per\ quarter|woodball\ voucher\ benefits\ per\ quarter|woodball\ voucher\ benefit\ every\ semester|woodball\ voucher\ benefits\ every\ semester|woodball\ voucher\ benefit\ each\ semester|woodball\ voucher\ benefits\ each\ semester|woodball\ voucher\ benefit\ per\ semester|woodball\ voucher\ benefits\ per\ semester|woodball\ voucher\ benefit\ every\ trimester|woodball\ voucher\ benefits\ every\ trimester|woodball\ voucher\ benefit\^|woodball\ voucher\ benefits\^|woodball\ voucher\ benefit\#|woodball\ voucher\ benefits\#|woodball\ voucher\ benefit@|woodball\ voucher\ benefits@|•woodball\ voucher\ benefit|•woodball\ voucher\ benefits|\*\ woodball\ voucher\ benefit|\*\ woodball\ voucher\ benefits|>\ woodball\ voucher\ benefit|>\ woodball\ voucher\ benefits|—\ woodball\ voucher\ benefit|—\ woodball\ voucher\ benefits|–\ woodball\ voucher\ benefit|–\ woodball\ voucher\ benefits|enjoy\ woodball\ voucher\ benefit|enjoy\ woodball\ voucher\ benefits|enjoy\ woodball\ voucher\ benefit\ program|enjoy\ woodball\ voucher\ benefits\ program|get\ woodball\ voucher\ benefit|get\ woodball\ voucher\ benefits|get\ woodball\ voucher\ benefit\ program|get\ woodball\ voucher\ benefits\ program|receive\ woodball\ voucher\ benefit|receive\ woodball\ voucher\ benefits|receive\ woodball\ voucher\ benefit\ program|receive\ woodball\ voucher\ benefits\ program|offering\ woodball\ voucher\ benefit|offering\ woodball\ voucher\ benefits|offering\ woodball\ voucher\ benefit\ program|offering\ woodball\ voucher\ benefits\ program|providing\ woodball\ voucher\ benefit|providing\ woodball\ voucher\ benefits|providing\ woodball\ voucher\ benefit\ program|providing\ woodball\ voucher\ benefits\ program|featuring\ woodball\ voucher\ benefit|featuring\ woodball\ voucher\ benefits|featuring\ woodball\ voucher\ benefit\ program|featuring\ woodball\ voucher\ benefits\ program|woodball\ voucher\ benefit\ \&\ rewards|woodball\ voucher\ benefits\ \&\ rewards|woodball\ voucher\ benefit\ \+\ rewards|woodball\ voucher\ benefits\ \+\ rewards|woodball\ voucher\ benefit\ \&\ savings|woodball\ voucher\ benefits\ \&\ savings|woodball\ voucher\ benefit\ \+\ savings|woodball\ voucher\ benefits\ \+\ savings|woodball\ voucher\ benefit\ \&\ discounts|woodball\ voucher\ benefits\ \&\ discounts|woodball\ voucher\ benefit\ \+\ discounts|woodball\ voucher\ benefits\ \+\ discounts|‹woodball\ voucher\ benefit›|‹woodball\ voucher\ benefits›|„woodball\ voucher\ benefit“|„woodball\ voucher\ benefits“|〈woodball\ voucher\ benefit〉|〈woodball\ voucher\ benefits〉|​woodball\ voucher\ benefit|​woodball\ voucher\ benefits|woodball\ voucher\ benefit​|woodball\ voucher\ benefits​|⁠woodball\ voucher\ benefit|⁠woodball\ voucher\ benefits|woodball\ voucher\ benefit⁠|woodball\ voucher\ benefits⁠|﻿woodball\ voucher\ benefit|﻿woodball\ voucher\ benefits|woodball\ voucher\ benefit﻿|woodball\ voucher\ benefits﻿|great\ woodball\ voucher\ benefit|great\ woodball\ voucher\ benefits|great\ woodball\ voucher\ benefit\ program|discounted\ woodball\ voucher\ benefit|discounted\ woodball\ voucher\ benefits|discounted\ woodball\ voucher\ benefit\ program|employer\-paid\ woodball\ voucher\ benefit|employer\-paid\ woodball\ voucher\ benefits|employer\-paid\ woodball\ voucher\ benefit\ program|company\-paid\ woodball\ voucher\ benefit|company\-paid\ woodball\ voucher\ benefits|company\-paid\ woodball\ voucher\ benefit\ program|exclusive\ woodball\ voucher\ benefit|exclusive\ woodball\ voucher\ benefits|exclusive\ woodball\ voucher\ benefit\ program|premium\ woodball\ voucher\ benefit|premium\ woodball\ voucher\ benefits|premium\ woodball\ voucher\ benefit\ program|woodball\ voucher\ benefit\ after\ probation|woodball\ voucher\ benefits\ after\ probation|woodball\ voucher\ benefit\ for\ part\-time\ employees|woodball\ voucher\ benefits\ for\ part\-time\ employees|woodball\ voucher\ benefit\ for\ full\-time\ employees|woodball\ voucher\ benefits\ for\ full\-time\ employees|woodball\ voucher\ benefit\?\?|woodball\ voucher\ benefits\?\?|woodball\ voucher\ benefits!\?|woodball\ voucher\ benefit\ for\ customers|woodball\ voucher\ benefits\ for\ customers|woodball\ voucher\ benefit\ for\ clients|woodball\ voucher\ benefits\ for\ clients|woodball\ voucher\ benefits\ for\ members|woodball\ voucher\ benefit\ for\ subscribers|woodball\ voucher\ benefits\ for\ subscribers|woodball\ voucher\ benefit\ for\ patrons|woodball\ voucher\ benefits\ for\ patrons|woodball\ voucher\ benefit\ for\ shoppers|woodball\ voucher\ benefits\ for\ shoppers|woodball\ voucher\ benefit\ for\ buyers|woodball\ voucher\ benefits\ for\ buyers|woodball\ voucher\ benefit\ for\ users|woodball\ voucher\ benefits\ for\ users|woodball\ voucher\ benefit\ studio|woodball\ voucher\ benefits\ studio|woodball\ voucher\ benefit\ gymnasium|woodball\ voucher\ benefits\ gymnasium|woodball\ voucher\ benefit\ courtyard|woodball\ voucher\ benefits\ courtyard|woodball\ voucher\ benefit\ garden|woodball\ voucher\ benefits\ garden|woodball\ voucher\ benefit\ rooftop|woodball\ voucher\ benefits\ rooftop|woodball\ voucher\ benefit\ clubhouse|woodball\ voucher\ benefits\ clubhouse|woodball\ voucher\ benefit\ lodge|woodball\ voucher\ benefits\ lodge|woodball\ voucher\ benefit\ resort|woodball\ voucher\ benefits\ resort|woodball\ voucher\ benefit\ \$5000|woodball\ voucher\ benefits\ \$5000|woodball\ voucher\ benefit\ worth\ \$5000|woodball\ voucher\ benefits\ worth\ \$5000|woodball\ voucher\ benefit\ up\ to\ \$5000|woodball\ voucher\ benefits\ up\ to\ \$5000|woodball\ voucher\ benefit\ \$925|woodball\ voucher\ benefits\ \$925|woodball\ voucher\ benefit\ \$975|woodball\ voucher\ benefits\ \$975|woodball\ voucher\ benefit\ per\ annum|woodball\ voucher\ benefits\ per\ annum|woodball\ voucher\ benefit\ each\ trimester|woodball\ voucher\ benefits\ each\ trimester|woodball\ voucher\ benefit\ per\ trimester|woodball\ voucher\ benefits\ per\ trimester|woodball\ voucher\ benefit\ every\ academic\ year|woodball\ voucher\ benefits\ every\ academic\ year|woodball\ voucher\ benefit\ each\ academic\ year|woodball\ voucher\ benefits\ each\ academic\ year|claim\ woodball\ voucher\ benefit|claim\ woodball\ voucher\ benefits|redeem\ woodball\ voucher\ benefit|redeem\ woodball\ voucher\ benefits|unlock\ woodball\ voucher\ benefit|unlock\ woodball\ voucher\ benefits|access\ woodball\ voucher\ benefit|access\ woodball\ voucher\ benefits|explore\ woodball\ voucher\ benefit|explore\ woodball\ voucher\ benefits|discover\ woodball\ voucher\ benefit|discover\ woodball\ voucher\ benefits|woodball\ voucher\ benefit\ \&\ bonuses|woodball\ voucher\ benefits\ \&\ bonuses|woodball\ voucher\ benefit\ \+\ bonuses|woodball\ voucher\ benefits\ \+\ bonuses|woodball\ voucher\ benefit\ \&\ offers|woodball\ voucher\ benefits\ \&\ offers|woodball\ voucher\ benefit\ \+\ offers|woodball\ voucher\ benefits\ \+\ offers|woodball\ voucher\ benefit\ \&\ deals|woodball\ voucher\ benefits\ \&\ deals|woodball\ voucher\ benefit\ \+\ deals|woodball\ voucher\ benefits\ \+\ deals|《woodball\ voucher\ benefit》|《woodball\ voucher\ benefits》|「woodball\ voucher\ benefit」|「woodball\ voucher\ benefits」|【woodball\ voucher\ benefit】|【woodball\ voucher\ benefits】|woodball\ voucher\ benefit%|woodball\ voucher\ benefits%|amazing\ woodball\ voucher\ benefit|amazing\ woodball\ voucher\ benefits|amazing\ woodball\ voucher\ benefit\ program|wonderful\ woodball\ voucher\ benefit|wonderful\ woodball\ voucher\ benefits|wonderful\ woodball\ voucher\ benefit\ program|outstanding\ woodball\ voucher\ benefit|outstanding\ woodball\ voucher\ benefits|outstanding\ woodball\ voucher\ benefit\ program|exceptional\ woodball\ voucher\ benefit|exceptional\ woodball\ voucher\ benefits|exceptional\ woodball\ voucher\ benefit\ program|special\ woodball\ voucher\ benefit|special\ woodball\ voucher\ benefits|special\ woodball\ voucher\ benefit\ program|unique\ woodball\ voucher\ benefit|unique\ woodball\ voucher\ benefits|unique\ woodball\ voucher\ benefit\ program|\$200\ woodball\ voucher\ benefit|\$200\ woodball\ voucher\ benefits|\$500\ woodball\ voucher\ benefit|\$500\ woodball\ voucher\ benefits|woodball\ voucher\ benefit\ up\ to\ \$500|woodball\ voucher\ benefits\ up\ to\ \$500|woodball\ voucher\ benefit\ on\ fridays|woodball\ voucher\ benefits\ on\ fridays|woodball\ voucher\ benefit\ on\ weekends|woodball\ voucher\ benefits\ on\ weekends|woodball\ voucher\ benefit\ every\ friday|woodball\ voucher\ benefit\ each\ friday|woodball\ voucher\ benefit\ for\ athletes|woodball\ voucher\ benefits\ for\ athletes|woodball\ voucher\ benefit\ for\ players|woodball\ voucher\ benefits\ for\ players|woodball\ voucher\ benefit\ for\ coaches|woodball\ voucher\ benefits\ for\ coaches|woodball\ voucher\ benefit\ for\ referees|woodball\ voucher\ benefits\ for\ referees|woodball\ voucher\ benefit\ for\ spectators|woodball\ voucher\ benefits\ for\ spectators|woodball\ voucher\ benefit\ for\ fans|woodball\ voucher\ benefits\ for\ fans|woodball\ voucher\ benefit\ for\ supporters|woodball\ voucher\ benefits\ for\ supporters|woodball\ voucher\ benefit\ field|woodball\ voucher\ benefits\ field|woodball\ voucher\ benefit\ court|woodball\ voucher\ benefits\ court|woodball\ voucher\ benefit\ pitch|woodball\ voucher\ benefits\ pitch|woodball\ voucher\ benefit\ rink|woodball\ voucher\ benefits\ rink|woodball\ voucher\ benefit\ pool|woodball\ voucher\ benefits\ pool|woodball\ voucher\ benefit\ track|woodball\ voucher\ benefits\ track|woodball\ voucher\ benefit\ trail|woodball\ voucher\ benefits\ trail|woodball\ voucher\ benefit\ beach|woodball\ voucher\ benefits\ beach|woodball\ voucher\ benefit\ \$5500|woodball\ voucher\ benefits\ \$5500|woodball\ voucher\ benefit\ worth\ \$5500|woodball\ voucher\ benefits\ worth\ \$5500|woodball\ voucher\ benefit\ up\ to\ \$5500|woodball\ voucher\ benefits\ up\ to\ \$5500|woodball\ voucher\ benefit\ \$1025|woodball\ voucher\ benefits\ \$1025|woodball\ voucher\ benefit\ \$1075|woodball\ voucher\ benefits\ \$1075|woodball\ voucher\ benefit\ each\ season|woodball\ voucher\ benefits\ each\ season|woodball\ voucher\ benefit\ per\ season|woodball\ voucher\ benefits\ per\ season|woodball\ voucher\ benefit\ every\ term|woodball\ voucher\ benefits\ every\ term|woodball\ voucher\ benefit\ each\ term|woodball\ voucher\ benefits\ each\ term|woodball\ voucher\ benefit\ per\ term|woodball\ voucher\ benefits\ per\ term|join\ woodball\ voucher\ benefit|join\ woodball\ voucher\ benefits|try\ woodball\ voucher\ benefit|try\ woodball\ voucher\ benefits|book\ woodball\ voucher\ benefit|book\ woodball\ voucher\ benefits|reserve\ woodball\ voucher\ benefit|reserve\ woodball\ voucher\ benefits|schedule\ woodball\ voucher\ benefit|schedule\ woodball\ voucher\ benefits|attend\ woodball\ voucher\ benefit|attend\ woodball\ voucher\ benefits|woodball\ voucher\ benefit\ \&\ prizes|woodball\ voucher\ benefits\ \&\ prizes|woodball\ voucher\ benefit\ \+\ prizes|woodball\ voucher\ benefits\ \+\ prizes|woodball\ voucher\ benefit\ \&\ gifts|woodball\ voucher\ benefits\ \&\ gifts|woodball\ voucher\ benefit\ \+\ gifts|woodball\ voucher\ benefits\ \+\ gifts|woodball\ voucher\ benefit\ \&\ treats|woodball\ voucher\ benefits\ \&\ treats|woodball\ voucher\ benefit\ \+\ treats|woodball\ voucher\ benefits\ \+\ treats|〔woodball\ voucher\ benefit〕|〔woodball\ voucher\ benefits〕|『woodball\ voucher\ benefit』|『woodball\ voucher\ benefits』|woodball\ voucher\ benefit_|woodball\ voucher\ benefits_|woodball\ voucher\ benefit>|woodball\ voucher\ benefits>|our\ weekly\ woodball\ voucher\ benefit|our\ weekly\ woodball\ voucher\ benefits|our\ monthly\ woodball\ voucher\ benefit|our\ monthly\ woodball\ voucher\ benefits|woodball\ voucher\ benefits\ of\ \$75|weekly\ woodball\ voucher\ benefits\ package|woodball\ voucher\ benefit\ for\ casual\ staff|woodball\ voucher\ benefits\ for\ casual\ staff|woodball\ voucher\ benefit\ for\ agency\ staff|woodball\ voucher\ benefits\ for\ agency\ staff|woodball\ voucher\ benefit\ for\ associates|woodball\ voucher\ benefits\ for\ associates|woodball\ voucher\ benefit\ for\ consultants|woodball\ voucher\ benefits\ for\ consultants|woodball\ voucher\ benefit\ for\ bar\ staff|woodball\ voucher\ benefits\ for\ bar\ staff|woodball\ voucher\ benefit\ for\ leadership|woodball\ voucher\ benefits\ for\ leadership|woodball\ voucher\ benefit\ for\ supervisors|woodball\ voucher\ benefits\ for\ supervisors|woodball\ voucher\ benefit\ of\ 200\ dollars|woodball\ voucher\ benefits\ of\ 200\ dollars|woodball\ voucher\ benefit\ for\ employees\ only|woodball\ voucher\ benefits\ for\ employees\ only|woodball\ voucher\ benefit\ up\ to\ \$50|woodball\ voucher\ benefits\ up\ to\ \$50|woodball\ voucher\ benefit\ \$50|woodball\ voucher\ benefits\ \$50|woodball\ voucher\ benefit\ \-\ free|woodball\ voucher\ benefits\ \-\ free|woodball\ voucher\ benefit\ starting\ now|woodball\ voucher\ benefits\ starting\ now|unlimited\ woodball\ voucher\ benefit|unlimited\ woodball\ voucher\ benefits|unlimited\ woodball\ voucher\ benefit\ program|full\ woodball\ voucher\ benefit|full\ woodball\ voucher\ benefits|full\ woodball\ voucher\ benefit\ program|comprehensive\ woodball\ voucher\ benefit|comprehensive\ woodball\ voucher\ benefits|comprehensive\ woodball\ voucher\ benefit\ program|onsite\ woodball\ voucher\ benefit|onsite\ woodball\ voucher\ benefits|onsite\ woodball\ voucher\ benefit\ program|on\-site\ woodball\ voucher\ benefit|on\-site\ woodball\ voucher\ benefits|on\-site\ woodball\ voucher\ benefit\ program|woodball\ voucher\ benefit\ programme|woodball\ voucher\ benefits\ programme|woodball\ voucher\ benefit\ programmes|woodball\ voucher\ benefit\ \(annual\)|woodball\ voucher\ benefits\ \(annual\)|woodball\ voucher\ benefit\ covered|woodball\ voucher\ benefits\ covered|woodball\ voucher\ benefit\ upon\ joining|woodball\ voucher\ benefits\ upon\ joining|woodball\ voucher\ benefit\ on\ joining|woodball\ voucher\ benefit\ when\ you\ join|woodball\ voucher\ benefit\ program:|woodball\ voucher\ benefit\ program\?|woodball\ voucher\ benefits\ program:|\*\*woodball\ voucher\ benefit\ program\*\*|\*woodball\ voucher\ benefit\ program\*|woodball\ voucher\ benefit\ deals|woodball\ voucher\ benefit\ offers|woodball\ voucher\ benefits\ deals|woodball\ voucher\ benefits\ offers|woodball\ voucher\ benefit\ included\?|woodball\ voucher\ benefits\ included\?|woodball\ voucher\ benefit\ guaranteed|woodball\ voucher\ benefits\ guaranteed|woodball\ voucher\ benefit\ on\ us|woodball\ voucher\ benefits\ on\ us|woodball\ voucher\ benefit\ too|woodball\ voucher\ benefits\ too|woodball\ voucher\ benefit\ in\ pay|woodball\ voucher\ benefits\ in\ pay|woodball\ voucher\ benefit\ \(level\ 2\)|woodball\ voucher\ benefits\ \(level\ 2\)|woodball\ voucher\ benefit\ level\ 2|woodball\ voucher\ benefits\ level\ 2|woodball\ voucher\ benefit\ \(level\ 3\)|woodball\ voucher\ benefit\ level\ 3|woodball\ voucher\ benefit\ \(optional\)|woodball\ voucher\ benefits\ \(optional\)|woodball\ voucher\ benefit\ \(voluntary\)|woodball\ voucher\ benefits\ \(voluntary\)|woodball\ voucher\ benefit\ \(elective\)|woodball\ voucher\ benefits\ \(elective\)|woodball\ voucher\ benefit\ \(extra\)|woodball\ voucher\ benefits\ \(extra\)|woodball\ voucher\ benefit\ \(bonus\)|woodball\ voucher\ benefits\ \(bonus\)|woodball\ voucher\ benefit\ \(additional\)|woodball\ voucher\ benefits\ \(additional\)|woodball\ voucher\ benefit\ \(available\)|woodball\ voucher\ benefits\ \(available\)|woodball\ voucher\ benefit\ \(offered\)|woodball\ voucher\ benefits\ \(offered\)|woodball\ voucher\ benefit\ \(provided\)|woodball\ voucher\ benefits\ \(provided\)|woodball\ voucher\ benefit\ \(complimentary\)|woodball\ voucher\ benefits\ \(complimentary\)|woodball\ voucher\ benefit\ \(free\ of\ charge\)|woodball\ voucher\ benefits\ \(free\ of\ charge\)|woodball\ voucher\ benefit\ \(at\ no\ cost\)|woodball\ voucher\ benefits\ \(at\ no\ cost\)|woodball\ voucher\ benefit\ \(where\ applicable\)|woodball\ voucher\ benefits\ \(where\ applicable\)|woodball\ voucher\ benefit\ \(subject\ to\ availability\)|woodball\ voucher\ benefits\ \(subject\ to\ availability\)|woodball\ voucher\ benefit\ \(terms\ apply\)|woodball\ voucher\ benefits\ \(terms\ apply\)|woodball\ voucher\ benefit\ optional|woodball\ voucher\ benefits\ optional|optional\ woodball\ voucher\ benefit|optional\ woodball\ voucher\ benefits|woodball\ voucher\ optional\ benefit|woodball\ voucher\ optional\ benefits|woodball\ voucher\ benefit\ as\ an\ extra|woodball\ voucher\ benefits\ as\ an\ extra|woodball\ voucher\ benefit\ as\ a\ bonus|woodball\ voucher\ benefits\ as\ a\ bonus|woodball\ voucher\ benefit\ where\ applicable|woodball\ voucher\ benefits\ where\ applicable|woodball\ voucher\ benefit\ subject\ to\ availability|woodball\ voucher\ benefits\ subject\ to\ availability|woodball\ voucher\ benefit\ terms\ apply|woodball\ voucher\ benefits\ terms\ apply|woodball\ voucher\ benefit\ at\ no\ extra\ cost|woodball\ voucher\ benefits\ at\ no\ extra\ cost|woodball\ voucher\ benefit\ free\ of\ charge|woodball\ voucher\ benefits\ free\ of\ charge|woodball\ voucher\ benefit\ at\ no\ charge|woodball\ voucher\ benefits\ at\ no\ charge|woodball\ voucher\ benefit\ as\ part\ of\ compensation|woodball\ voucher\ benefits\ as\ part\ of\ compensation|woodball\ voucher\ benefit\ available\ now|woodball\ voucher\ benefits\ available\ now|woodball\ voucher\ benefit\ to\ employees|woodball\ voucher\ benefits\ to\ employees|woodball\ voucher\ benefit\ offering|woodball\ voucher\ benefits\ offering|woodball\ voucher\ benefit\ as\ well|woodball\ voucher\ benefits\ as\ well|woodball\ voucher\ benefit\ daily|woodball\ voucher\ benefits\ daily|woodball\ voucher\ benefit\ at\ work|woodball\ voucher\ benefits\ at\ work|woodball\ voucher\ benefit\ on\ site|woodball\ voucher\ benefits\ on\ site|woodball\ voucher\ benefit\ program\ at\ work|woodball\ voucher\ benefit\ program\ on\ site|woodball\ voucher\ benefit—included|woodball\ voucher\ benefits—included|woodball\ voucher\ benefit\ \&\ program|woodball\ voucher\ benefits\ \&\ program|woodball\ voucher\ benefit\ \(no\ cost\)|woodball\ voucher\ benefits\ \(no\ cost\)|woodball\ voucher\ benefit\ for\ the\ season|woodball\ voucher\ benefits\ for\ the\ season|woodball\ voucher\ benefit\ annual|woodball\ voucher\ benefits\ annual|eligible\ for\ woodball\ voucher\ benefit|eligible\ for\ woodball\ voucher\ benefits|woodball\ voucher\ benefit\ eligible|woodball\ voucher\ benefits\ eligible|free\ woodball\ voucher\ benefit\ \(optional\)|free\ woodball\ voucher\ benefits\ \(optional\)|woodball\ voucher\ benefit\ \(perk\)|woodball\ voucher\ benefits\ \(perk\)|woodball\ voucher\ benefit\ \(yearly\)|woodball\ voucher\ benefits\ \(yearly\)|woodball\ voucher\ benefit\ \(seasonal\)|woodball\ voucher\ benefits\ \(seasonal\)|woodball\ voucher\ benefit\ \(unlimited\)|woodball\ voucher\ benefits\ \(unlimited\)|woodball\ voucher\ benefit\ \(for\ all\)|woodball\ voucher\ benefits\ \(for\ all\)|woodball\ voucher\ benefit\ \(season\)|woodball\ voucher\ benefits\ \(season\)|woodball\ voucher\ benefit\ for\ cousin|woodball\ voucher\ benefits\ for\ cousin|woodball\ voucher\ benefit\ for\ son|woodball\ voucher\ benefits\ for\ son|woodball\ voucher\ benefit\ for\ daughter|woodball\ voucher\ benefits\ for\ daughter|woodball\ voucher\ benefit\ for\ brother|woodball\ voucher\ benefits\ for\ brother|woodball\ voucher\ benefit\ for\ sister|woodball\ voucher\ benefits\ for\ sister|woodball\ voucher\ benefit\ for\ husband|woodball\ voucher\ benefits\ for\ husband|woodball\ voucher\ benefit\ for\ wife|woodball\ voucher\ benefits\ for\ wife|woodball\ voucher\ benefit\ for\ niece|woodball\ voucher\ benefits\ for\ niece|woodball\ voucher\ benefit\ for\ nephew|woodball\ voucher\ benefits\ for\ nephew|woodball\ voucher\ benefit\ for\ uncle|woodball\ voucher\ benefits\ for\ uncle|woodball\ voucher\ benefit\ for\ aunt|woodball\ voucher\ benefits\ for\ aunt|woodball\ voucher\ benefit\ for\ grandchild|woodball\ voucher\ benefits\ for\ grandchild|woodball\ voucher\ benefit\ for\ sibling|woodball\ voucher\ benefits\ for\ sibling|woodball\ voucher\ benefit\ for\ parent|woodball\ voucher\ benefits\ for\ parent|woodball\ voucher\ benefit\ for\ mother|woodball\ voucher\ benefits\ for\ mother|woodball\ voucher\ benefit\ for\ father|woodball\ voucher\ benefits\ for\ father|woodball\ voucher\ benefit\ for\ child|woodball\ voucher\ benefits\ for\ child|woodball\ voucher\ benefit\ for\ spouse|woodball\ voucher\ benefits\ for\ spouse|woodball\ voucher\ benefit\ for\ partner|woodball\ voucher\ benefits\ for\ partner|woodball\ voucher\ benefit\ for\ dependent|woodball\ voucher\ benefits\ for\ dependent|woodball\ voucher\ benefit\ for\ retiree|woodball\ voucher\ benefits\ for\ retiree|woodball\ voucher\ benefit\ for\ veteran|woodball\ voucher\ benefits\ for\ veteran|woodball\ voucher\ benefit\ for\ senior|woodball\ voucher\ benefits\ for\ senior|woodball\ voucher\ benefit\ for\ grandparent|woodball\ voucher\ benefits\ for\ grandparent|woodball\ voucher\ benefit\ for\ toddler|woodball\ voucher\ benefits\ for\ toddler|woodball\ voucher\ benefit\ for\ infant|woodball\ voucher\ benefits\ for\ infant|woodball\ voucher\ benefit\ for\ baby|woodball\ voucher\ benefits\ for\ baby|woodball\ voucher\ benefit\ for\ teen|woodball\ voucher\ benefits\ for\ teen|woodball\ voucher\ benefit\ for\ teenager|woodball\ voucher\ benefits\ for\ teenager|woodball\ voucher\ benefit\ for\ adult|woodball\ voucher\ benefits\ for\ adult|woodball\ voucher\ benefit\ for\ woman|woodball\ voucher\ benefits\ for\ woman|woodball\ voucher\ benefit\ for\ man|woodball\ voucher\ benefits\ for\ man|woodball\ voucher\ benefit\ for\ girl|woodball\ voucher\ benefits\ for\ girl|woodball\ voucher\ benefit\ for\ boy|woodball\ voucher\ benefits\ for\ boy|woodball\ voucher\ benefit\ for\ your\ family|woodball\ voucher\ benefits\ for\ your\ family|woodball\ voucher\ benefit\ for\ family|woodball\ voucher\ benefits\ for\ family|woodball\ voucher\ benefit\ for\ your\ friends|woodball\ voucher\ benefits\ for\ your\ friends|woodball\ voucher\ benefit\ program\ included|woodball\ voucher\ benefits\ program\ included|woodball\ voucher\ benefit\ package\ included|woodball\ voucher\ benefits\ package\ included|woodball\ voucher\ benefit\ plan\ included|woodball\ voucher\ benefits\ plan\ included|woodball\ voucher\ benefit\ for\ coworkers|woodball\ voucher\ benefits\ for\ coworkers|woodball\ voucher\ benefit\ for\ co\-workers|woodball\ voucher\ benefits\ for\ co\-workers|woodball\ voucher\ benefit\ for\ coworker|woodball\ voucher\ benefits\ for\ coworker|woodball\ voucher\ benefit\ tomorrow|woodball\ voucher\ benefits\ tomorrow|woodball\ voucher\ benefit\ forever|woodball\ voucher\ benefits\ forever|woodball\ voucher\ benefit\ plus|woodball\ voucher\ benefits\ plus|woodball\ voucher\ benefit\ tonight|woodball\ voucher\ benefits\ tonight|woodball\ voucher\ benefit\ always|woodball\ voucher\ benefits\ always|woodball\ voucher\ benefit\ gym|woodball\ voucher\ benefits\ gym|woodball\ voucher\ benefit\ \(gym\)|woodball\ voucher\ benefits\ \(gym\)|woodball\ voucher\ benefit\ for\ friend|woodball\ voucher\ benefits\ for\ friend|woodball\ voucher\ benefit\ for\ friends|woodball\ voucher\ benefits\ for\ friends|woodball\ voucher\ benefit\ for\ grandma|woodball\ voucher\ benefits\ for\ grandma|woodball\ voucher\ benefit\ for\ grandpa|woodball\ voucher\ benefits\ for\ grandpa|woodball\ voucher\ benefit\ for\ roommate|woodball\ voucher\ benefits\ for\ roommate|woodball\ voucher\ benefit\ for\ boyfriend|woodball\ voucher\ benefits\ for\ boyfriend|woodball\ voucher\ benefit\ for\ girlfriend|woodball\ voucher\ benefits\ for\ girlfriend|woodball\ voucher\ benefit\ of\ \$650|woodball\ voucher\ benefits\ of\ \$650|woodball\ voucher\ benefit\ worth\ \$650|woodball\ voucher\ benefits\ worth\ \$650|woodball\ voucher\ benefit\ up\ to\ \$650|woodball\ voucher\ benefits\ up\ to\ \$650|woodball\ voucher\ benefit\ \$650|woodball\ voucher\ benefits\ \$650|woodball\ voucher\ benefit\ of\ \$750|woodball\ voucher\ benefits\ of\ \$750|woodball\ voucher\ benefit\ worth\ \$750|woodball\ voucher\ benefits\ worth\ \$750|woodball\ voucher\ benefit\ up\ to\ \$750|woodball\ voucher\ benefits\ up\ to\ \$750|woodball\ voucher\ benefit\ \$750|woodball\ voucher\ benefits\ \$750|woodball\ voucher\ benefit\ of\ \$850|woodball\ voucher\ benefits\ of\ \$850|woodball\ voucher\ benefit\ worth\ \$850|woodball\ voucher\ benefits\ worth\ \$850|woodball\ voucher\ benefit\ up\ to\ \$850|woodball\ voucher\ benefits\ up\ to\ \$850|woodball\ voucher\ benefit\ \$850|woodball\ voucher\ benefits\ \$850|woodball\ voucher\ benefit\ \(pool\)|woodball\ voucher\ benefits\ \(pool\)|woodball\ voucher\ benefit\ \(court\)|woodball\ voucher\ benefits\ \(court\)|woodball\ voucher\ benefit\ \(field\)|woodball\ voucher\ benefits\ \(field\)|woodball\ voucher\ benefit\ \(track\)|woodball\ voucher\ benefits\ \(track\)|woodball\ voucher\ benefit\ \(rink\)|woodball\ voucher\ benefits\ \(rink\)|woodball\ voucher\ benefit\ \(studio\)|woodball\ voucher\ benefits\ \(studio\)|woodball\ voucher\ benefit"|woodball\ voucher\ benefits"|woodball\ voucher\ benefit'|woodball\ voucher\ benefits'|woodball\ voucher\ benefit\]|woodball\ voucher\ benefits\]|woodball\ voucher\ benefit\}|woodball\ voucher\ benefits\}|woodball\ voucher\ benefit”|woodball\ voucher\ benefits”|woodball\ voucher\ benefit’|woodball\ voucher\ benefits’|woodball\ voucher\ benefit»|woodball\ voucher\ benefits»|employer\ woodball\ voucher\ benefit|employer\ woodball\ voucher\ benefits|woodball\ voucher\ benefit\ paid|woodball\ voucher\ benefits\ paid|woodball\ voucher\ benefit\ quarterly|woodball\ voucher\ benefits\ quarterly|woodball\ voucher\ benefit\ 2x\ a\ month|woodball\ voucher\ benefits\ 2x\ a\ month|woodball\ voucher\ benefit\ 2x\ per\ month|woodball\ voucher\ benefits\ 2x\ per\ month|woodball\ voucher\ benefit\ 2x\ monthly|woodball\ voucher\ benefits\ 2x\ monthly|\-\ woodball\ voucher\ benefit|\-\ woodball\ voucher\ benefits|•\ woodball\ voucher\ benefit|•\ woodball\ voucher\ benefits|·\ woodball\ voucher\ benefit|·\ woodball\ voucher\ benefits|woodball\ voucher\ benefit\ —|woodball\ voucher\ benefits\ —|woodball\ voucher\ benefit\ •|woodball\ voucher\ benefits\ •|woodball\ voucher\ benefit\ \(sauna\)|woodball\ voucher\ benefits\ \(sauna\)|woodball\ voucher\ benefit\ \(spa\)|woodball\ voucher\ benefits\ \(spa\)|woodball\ voucher\ benefit\ sauna|woodball\ voucher\ benefits\ sauna|woodball\ voucher\ benefit\ spa|woodball\ voucher\ benefits\ spa|woodball\ voucher\ benefit\ for\ pets|woodball\ voucher\ benefits\ for\ pets|woodball\ voucher\ benefit\ for\ pet|woodball\ voucher\ benefits\ for\ pet|woodball\ voucher\ benefit\ plus\ perks|woodball\ voucher\ benefits\ plus\ perks|woodball\ voucher\ benefit\ plus\ benefits|woodball\ voucher\ benefits\ plus\ benefits|woodball\ voucher\ benefit\ plus\ extras|woodball\ voucher\ benefits\ plus\ extras|woodball\ voucher\ benefit\ plus\ rewards|woodball\ voucher\ benefits\ plus\ rewards|woodball\ voucher\ benefit\ plus\ bonuses|woodball\ voucher\ benefits\ plus\ bonuses|woodball\ voucher\ benefit\ of\ \$450|woodball\ voucher\ benefits\ of\ \$450|woodball\ voucher\ benefit\ worth\ \$450|woodball\ voucher\ benefits\ worth\ \$450|woodball\ voucher\ benefit\ up\ to\ \$450|woodball\ voucher\ benefits\ up\ to\ \$450|woodball\ voucher\ benefit\ \$450|woodball\ voucher\ benefits\ \$450|woodball\ voucher\ benefit\ of\ \$550|woodball\ voucher\ benefits\ of\ \$550|woodball\ voucher\ benefit\ worth\ \$550|woodball\ voucher\ benefits\ worth\ \$550|woodball\ voucher\ benefit\ up\ to\ \$550|woodball\ voucher\ benefits\ up\ to\ \$550|woodball\ voucher\ benefit\ \$550|woodball\ voucher\ benefits\ \$550)[.!)]?$/.test(x));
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
