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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:battledore\ ticket\ benefit|battledore\ ticket\ benefit\ program|battledore\ ticket\ provided\ benefit|battledore\ ticket\ allowance\ benefit|battledore\ ticket\ stipend\ benefit|battledore\ ticket\ coverage\ benefit|battledore\ ticket\ perk\ benefit\ program|battledore\ ticket\ access\ benefit\ program|battledore\ ticket\ benefit\ provided|employee\ battledore\ ticket\ benefit|battledore\ ticket\ benefits|battledore\ ticket\ benefit\ included|battledore\ ticket\ benefit\ package|includes\ battledore\ ticket\ benefit|free\ battledore\ ticket\ benefit|battledore\ ticket\ benefit\-program|battledore\-ticket\ benefit\-program|battledore\ ticket\ benefit\ plan|battledore\ ticket\ benefit\ offered|battledore\ ticket\ benefits\ program|battledore\ ticket\-benefit|battledore\-ticket\ benefit|battledore\-ticket\-benefit|battledore\ ticket\-benefit\ program|battledore\ ticket\ benefits\ package|employee\ battledore\ ticket\ benefits|battledore\ ticket\ benefits\ included|battledore\-ticket\ benefits|battledore\ ticket\ benefits\ plan|battledore\ ticket\ benefits\ offered|includes\ battledore\ ticket\ benefits|free\ battledore\ ticket\ benefits|a\ battledore\ ticket\ benefit|the\ battledore\ ticket\ benefit|\(battledore\ ticket\ benefit\)|battledore\ ticket\ benefit\?|battledore\ ticket\ benefit:|battledore–ticket\ benefit|a\ battledore\ ticket\ benefits|the\ battledore\ ticket\ benefits|free\ battledore\ ticket\ benefits\ program|free\ battledore\ ticket\ benefit\ program|battledore\ ticket\ benefit\ available|battledore\ ticket\ benefits\ available|our\ battledore\ ticket\ benefit|with\ battledore\ ticket\ benefit|battledore\ ticket–benefit|battledore\ ticket\ benefit\ for\ employees|battledore\ ticket\ benefits\ for\ employees|battledore\ ticket\ benefit\ for\ staff|battledore\ ticket\ benefits\ for\ staff|battledore\ ticket\ benefit\ for\ all\ staff|battledore\ ticket\ benefits\ for\ all\ staff|battledore—ticket\ benefit|battledore\ ticket—benefit|battledore—ticket\ benefits|battledore\ ticket—benefits|battledore–ticket\ benefits|battledore\ ticket–benefits|battledore\ ticket\-benefits|battledore\-ticket\-benefits|battledore\ ticket\-benefits\ program|battledore\-ticket\ benefits\ program|battledore\ ticket\ benefit\ for\ all\ employees|battledore\ ticket\ benefits\ for\ all\ employees|battledore\-ticket\ benefit\ program|battledore\-ticket\ benefit\ plan|battledore\-ticket\ benefits\ plan|battledore\ ticket\ benefit\ programs|battledore\ ticket\ benefits\ programs|battledore\ ticket\ benefits\-program|battledore–ticket\ benefit\ program|battledore—ticket\ benefit\ program|a\ battledore\ ticket\ benefit\ program|the\ battledore\ ticket\ benefit\ program|a\ battledore\ ticket\ benefits\ program|battledore–ticket–benefit|battledore–ticket–benefits|battledore—ticket—benefit|battledore\ ticket\ benefit\ for\ team|battledore\ ticket\ benefits\ for\ team|battledore\ ticket\ benefit\ for\ the\ team|battledore\ ticket\ benefits\ for\ the\ team|including\ battledore\ ticket\ benefit|including\ battledore\ ticket\ benefits|includes\ a\ battledore\ ticket\ benefit|includes\ the\ battledore\ ticket\ benefit|including\ a\ battledore\ ticket\ benefit|including\ the\ battledore\ ticket\ benefit|your\ battledore\ ticket\ benefit|battledore\ ticket\ benefit\ packages|battledore\ ticket\ benefit\ plans|battledore\ ticket\ benefits\ packages|battledore\ ticket\ benefits\ plans|battledore\ ticket\ benefit\ for\ everyone|battledore\ ticket\ benefits\ for\ everyone|battledore\ ticket\ benefit\ for\ members|battledore\ ticket\ benefit\ for\ workers|battledore—ticket—benefits|battledore\ ticket\ benefit\ for\ colleagues|battledore\ ticket\ benefit\ for\ teammates|battledore\ ticket\ benefits\ for\ teammates|battledore\ ticket\ benefits\ for\ workers|battledore\ ticket\ benefit\ for\ personnel|battledore\ ticket\ benefits\ for\ personnel|battledore\ ticket\ benefit\ program\ for\ employees|battledore\ ticket\ benefits\ program\ for\ employees|battledore\ ticket\ benefit\ plan\ for\ staff|battledore\ ticket\ benefits\ plan\ for\ staff|battledore\ ticket\ benefit\ program\ for\ staff|battledore\ ticket\ benefit\ plan\ for\ employees|battledore\ ticket\ benefits\ program\ for\ staff|battledore\ ticket\ benefits\ plan\ for\ employees|battledore\ ticket\ benefit\ for\ our\ staff|battledore\ ticket\ benefits\ for\ our\ staff|battledore\ ticket\ benefit\ for\ our\ team|battledore\ ticket\ benefits\ for\ our\ team|battledore\ ticket\ benefit\ for\ our\ employees|employee\ battledore\ ticket\ benefit\ program|employee\ battledore\ ticket\ benefits\ program|employee\ battledore\ ticket\ benefit\ plan|employees\ battledore\ ticket\ benefit\ program|staff\ battledore\ ticket\ benefit\ program|monthly\ battledore\ ticket\ benefit|monthly\ battledore\ ticket\ benefits|monthly\ battledore\ ticket\ benefit\ program|monthly\ battledore\ ticket\ benefits\ program|monthly\ battledore\ ticket\ benefit\ plan|monthly\ battledore\ ticket\ benefits\ plan|free\ battledore\ ticket\ benefit\ plan|free\ battledore\ ticket\ benefits\ plan|battledore\ ticket\ benefit\ plan\ provided|battledore\ ticket\ benefits\ plan\ provided|battledore\ ticket\ benefit\ program\ provided|battledore\ ticket\ benefit\ package\ provided|our\ battledore\ ticket\ benefits|battledore\-ticket\ benefit\ for\ staff|battledore\-ticket\ benefits\ for\ staff|battledore\-ticket\ benefit\ for\ employees|battledore\-ticket\ benefit\ for\ team|battledore\-ticket\ benefit\ for\ all\ employees|battledore\-ticket\ benefit\ for\ all\ staff|battledore\ ticket\ benefit\ for\ contractors|battledore\ ticket\ benefits\ for\ contractors|battledore\ ticket\ benefit\ scheme|battledore\ ticket\ benefits\ scheme|a\ battledore\-ticket\-benefit|a\ battledore\-ticket\ benefit|a\ battledore\ ticket\-benefit|the\ battledore\-ticket\-benefit|the\ battledore\-ticket\ benefits|the\ battledore\ ticket\-benefits|the\ battledore\-ticket\-benefits|battledore\-ticket\ benefits\ programs|battledore\-ticket\-benefits\ programs|battledore\ ticket\-benefits\ programs|annual\ battledore\ ticket\ benefit|annual\ battledore\ ticket\ benefits|annual\ battledore\ ticket\ benefit\ program|annual\ battledore\ ticket\ benefit\ plan|battledore\ ticket\ benefit\ for\ interns|battledore\ ticket\ benefits\ for\ interns|battledore\ ticket\ benefit\ program\ for\ interns|generous\ battledore\ ticket\ benefit|generous\ battledore\ ticket\ benefits|battledore\ ticket\ benefit\ for\ you|battledore\ ticket\ benefits\ for\ you|with\ a\ battledore\ ticket\ benefit|with\ a\ battledore\ ticket\ benefits|battledore\ ticket\ benefit\ program\ for\ team|battledore\ ticket\ benefits\ program\ for\ team|battledore\ ticket\ benefit\ plan\ for\ team|battledore\ ticket\ benefits\ plan\ for\ team|battledore\ ticket\ benefit\ program\ for\ the\ team|battledore\ ticket\ benefit\ plan\ for\ the\ team|battledore\ ticket\ benefit\ program\ for\ our\ team|battledore\ ticket\ benefit\ plan\ for\ our\ team|battledore\ ticket\ benefit\ package\ for\ team|battledore\ ticket\ benefits\ package\ for\ team|battledore\ ticket\ benefit\ programs\ for\ team|battledore\ ticket\ benefit\ plans\ for\ team|battledore\ ticket\ benefit\ for\ new\ hires|battledore\ ticket\ benefits\ for\ new\ hires|battledore\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ battledore\ ticket\ benefit|quarterly\ battledore\ ticket\ benefits|quarterly\ battledore\ ticket\ benefit\ program|quarterly\ battledore\ ticket\ benefit\ plan|battledore\ tickets\ benefit|battledore\ tickets\ benefits|battledore\ ticket\ benefit\ monthly|battledore\ ticket\ benefits\ monthly|wellness\ battledore\ ticket\ benefit|battledore\ ticket\ benefit\.\.\.|battledore\ ticket\ benefit\ program\ for\ all\ employees|battledore\ ticket\ benefit\ plan\ for\ all\ staff|battledore\ ticket\ benefit\ package\ for\ employees|battledore\ ticket\ benefit\ program\ for\ contractors|battledore\ ticket\ benefit\ scheme\ for\ employees|battledore\ ticket\ benefit\ for\ all\ team\ members|battledore\ ticket\ benefit\ available\ for\ employees|battledore\ ticket\ benefit\ included\ for\ staff|battledore\ ticket\ benefit\ stipend|battledore\ ticket\ benefit\ of\ \$100|battledore\ ticket\ benefits\ program\ for\ all\ employees|battledore\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ battledore\ ticket\ benefit|free\ monthly\ battledore\ ticket\ benefits|monthly\ free\ battledore\ ticket\ benefit|free\ weekly\ battledore\ ticket\ benefit|free\ annual\ battledore\ ticket\ benefit|free\ quarterly\ battledore\ ticket\ benefit|weekly\ battledore\ ticket\ benefit|weekly\ battledore\ ticket\ benefits|daily\ battledore\ ticket\ benefit|daily\ battledore\ ticket\ benefits|generous\ battledore\ ticket\ benefit\ program|generous\ battledore\ ticket\ benefits\ program|generous\ battledore\ ticket\ benefit\ plan|generous\ battledore\ ticket\ benefit\ package|monthly\ battledore\ ticket\ benefit\ package|monthly\ battledore\ ticket\ benefits\ package|annual\ battledore\ ticket\ benefit\ package|quarterly\ battledore\ ticket\ benefit\ package|weekly\ battledore\ ticket\ benefit\ package|monthly\ battledore\ ticket\ stipend\ benefit|battledore\ ticket\ benefit\ entitlement|battledore\ ticket\ benefits\ entitlement|battledore\ ticket\ benefit\ offer|battledore\ ticket\ benefits\ offer|battledore\ ticket\ benefit\ perk|battledore\ ticket\ benefits\ perk|battledore\ ticket\ benefit\ available\ for\ staff|battledore\ ticket\ benefit\ \(included\)|battledore\ ticket\ benefits\ \(included\)|free\ battledore\ ticket\ benefit\ for\ staff|free\ battledore\ ticket\ benefits\ for\ staff|free\ battledore\ ticket\ benefit\ for\ employees|free\ battledore\ ticket\ benefits\ for\ employees|free\ battledore\ ticket\ benefit\ for\ team|free\ battledore\ ticket\ benefit\ for\ all\ staff|free\ battledore\ ticket\ benefit\ for\ our\ staff|free\ battledore\ ticket\ benefit\ for\ our\ team|our\ battledore\ ticket\ benefit\ program|our\ battledore\ ticket\ benefits\ program|our\ battledore\ ticket\ benefit\ plan|our\ battledore\ ticket\ benefits\ plan|our\ battledore\ ticket\ benefit\ package|our\ battledore\ ticket\ benefits\ package|your\ battledore\ ticket\ benefit\ program|your\ battledore\ ticket\ benefit\ plan|battledore\ ticket\ benefit\ for\ remote\ staff|battledore\ ticket\ benefits\ for\ remote\ staff|battledore\ ticket\ benefit\ for\ remote\ employees|battledore\ ticket\ benefits\ for\ remote\ employees|battledore\ ticket\ benefit\ for\ remote\ team|battledore\ ticket\ benefit\ for\ remote\ workers|battledore\ ticket\ benefit\ for\ remote\ team\ members|remote\ battledore\ ticket\ benefit|remote\ battledore\ ticket\ benefits|remote\ battledore\ ticket\ benefit\ program|battledore\ ticket\ benefit\ for\ hybrid\ staff|battledore\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ battledore\ ticket\ benefit|battledore\ ticket\ benefit\ for\ on\-site\ staff|staff\ battledore\ ticket\ benefit|staff\ battledore\ ticket\ benefits|battledore\ ticket\ benefit\ schemes|battledore\ ticket\ benefits\ schemes|battledore\ ticket\ benefit\ of\ \$50|battledore\ ticket\ benefits\ of\ \$50|battledore\ ticket\ benefit\ of\ \$25|battledore\ ticket\ benefit\ of\ \$200|monthly\ free\ battledore\ ticket\ benefits|free\ monthly\ battledore\ ticket\ benefit\ program|with\ battledore\ ticket\ benefits|with\ the\ battledore\ ticket\ benefit|with\ the\ battledore\ ticket\ benefits|our\ battledore\ ticket\ benefit\ for\ staff|our\ battledore\ ticket\ benefits\ for\ staff|our\ battledore\ ticket\ benefit\ for\ employees|our\ battledore\ ticket\ benefit\ for\ team|your\ battledore\ ticket\ benefit\ for\ staff|battledore\ ticket\ benefits\ provided|battledore\ ticket\ benefit\ provided\ for\ staff|weekly\ battledore\ ticket\ benefit\ program|weekly\ battledore\ ticket\ benefits\ program|weekly\ battledore\ ticket\ benefit\ plan|daily\ battledore\ ticket\ benefit\ program|battledore\ ticket\ benefit\ for\ part\-timers|battledore\ ticket\ benefits\ for\ part\-timers|battledore\ ticket\ benefit\ for\ part\-time\ staff|battledore\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ battledore\ ticket\ benefit|complimentary\ battledore\ ticket\ benefits|battledore\ ticket\ benefit\ for\ vendors|battledore\ ticket\ benefits\ for\ vendors|battledore\ ticket\ benefit\ onsite|battledore\ ticket\ benefits\ onsite|battledore\ ticket\ benefit\ on\-site|battledore\ ticket\ benefit\ for\ seasonal\ staff|battledore\ ticket\ benefits\ for\ seasonal\ staff|battledore\ ticket\ benefit\ for\ temporary\ staff|battledore\ ticket\ benefits\ for\ temporary\ staff|battledore\ ticket\ benefit\ for\ contract\ staff|battledore\ ticket\ benefits\ for\ contract\ staff|battledore\ ticket\ benefits\ for\ on\-site\ staff|battledore\ ticket\ benefits\ for\ on\-site\ employees|battledore\ ticket\ benefits\ for\ hybrid\ staff|battledore\ ticket\ benefits\ for\ hybrid\ employees|battledore\ ticket\ benefit\ for\ hybrid\ team|battledore\ ticket\ benefits\ for\ hybrid\ team|battledore\ ticket\ benefits\ for\ remote\ workers|battledore\ ticket\ benefit\ for\ on\-site\ team|battledore\ ticket\ benefits\ for\ on\-site\ team|battledore\ ticket\ benefit\ for\ on\-site\ workers|battledore\ ticket\ benefits\ for\ on\-site\ workers|battledore\ ticket\ benefit\ included\ for\ everyone|battledore\ ticket\ benefits\ included\ for\ everyone|battledore\ ticket\ benefit\ \(free\)|battledore\ ticket\ benefits\ \(free\)|battledore\ ticket\ benefit\ for\ seasonal\ employees|battledore\ ticket\ benefit\ for\ temporary\ employees|seasonal\ battledore\ ticket\ benefit|temporary\ battledore\ ticket\ benefit|battledore\ ticket\ benefit\ for\ seasonal\ workers|battledore\ ticket\ benefits\ for\ seasonal\ workers|battledore\ ticket\ benefit\ for\ contract\ workers|battledore\ ticket\ benefits\ for\ contract\ workers|battledore\ ticket\ benefit\ for\ hybrid\ workers|battledore\ ticket\ benefits\ for\ hybrid\ workers|battledore\ ticket\ benefit\ for\ all\ workers|battledore\ ticket\ benefits\ for\ all\ workers|battledore\ ticket\ benefit\ options|battledore\ ticket\ benefits\ options|battledore\ ticket\ benefit\ option|battledore\ ticket\ benefit\ for\ volunteers|battledore\ ticket\ benefits\ for\ volunteers|battledore\ ticket\ benefits\?|battledore\ ticket\ benefits:|battledore\ ticket\ benefits\.|battledore\ ticket\ benefits!|battledore\ ticket\ benefits\)|battledore\ ticket\ benefit\ included\ for\ all|employees\ battledore\ ticket\ benefit|employees\ battledore\ ticket\ benefits|a\ battledore\ ticket\ benefit\ for\ employees|a\ battledore\ ticket\ benefit\ for\ staff|the\ battledore\ ticket\ benefit\ for\ employees|the\ battledore\ ticket\ benefit\ for\ staff|battledore\ ticket\ benefit\ for\ the\ whole\ team|battledore\ ticket\ benefits\ for\ the\ whole\ team|battledore\ ticket\ benefit\ for\ everybody|battledore\ ticket\ benefits\ for\ everybody|paid\ battledore\ ticket\ benefit|paid\ battledore\ ticket\ benefits|battledore\ ticket\ benefit\ reimbursement|battledore\ ticket\ benefits\ reimbursement|battledore\ ticket\ benefit\ for\ new\ staff|battledore\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ battledore\ ticket\ benefit|includes\ generous\ battledore\ ticket\ benefit|battledore\ ticket\ benefit\ for\ new\ employees|battledore\ ticket\ benefits\ for\ new\ employees|battledore\ ticket\ benefit\ for\ all|battledore\ ticket\ benefits\ for\ all|battledore\ ticket\ benefit\ for\ the\ staff|battledore\ ticket\ benefits\ for\ the\ staff|battledore\ ticket\ benefit\ for\ the\ employees|battledore\ ticket\ benefits\ for\ the\ employees|battledore\ ticket\ benefit\ for\ people|battledore\ ticket\ benefits\ for\ people|battledore\ ticket\ benefit\ for\ the\ office|battledore\ ticket\ benefits\ for\ the\ office|offers\ battledore\ ticket\ benefit|offers\ battledore\ ticket\ benefits|battledore\ ticket\ benefit\ at\ no\ cost|battledore\ ticket\ benefits\ at\ no\ cost|battledore\ ticket\ benefit\ annually|battledore\ ticket\ benefits\ annually|battledore\ ticket\ benefit\ yearly|battledore\ ticket\ benefits\ yearly|battledore\ ticket\ benefit\ for\ staff\ members|battledore\ ticket\ benefits\ for\ staff\ members|battledore\ ticket\ benefit\ of\ \$75|battledore\ ticket\ benefit\ of\ \$150|battledore\ ticket\ benefit\ of\ \$1000|yearly\ battledore\ ticket\ benefit|yearly\ battledore\ ticket\ benefits|we\ offer\ a\ battledore\ ticket\ benefit|we\ offer\ battledore\ ticket\ benefit|battledore\ ticket\ benefit\ applies|battledore\ ticket\ benefits\ apply|battledore\ ticket\ benefit\ eligibility|battledore\ ticket\ benefits\ eligibility|battledore\ ticket\ benefit\ for\ freelancers|battledore\ ticket\ benefits\ for\ freelancers|battledore\ ticket\ benefit\ for\ gig\ workers|battledore\ ticket\ benefit\ for\ shift\ workers|battledore\ ticket\ benefit\ for\ night\ staff|battledore\ ticket\ benefit\ for\ weekend\ staff|battledore\ ticket\ benefit\ for\ hourly\ staff|battledore\ ticket\ benefit\ for\ managers|battledore\ ticket\ benefit\ for\ directors|battledore\ ticket\ benefit\ for\ drivers|battledore\ ticket\ benefit\ for\ nurses|battledore\ ticket\ benefit\ for\ trainees|battledore\ ticket\ benefit\ for\ part\-time\ workers|battledore\ ticket\ benefits\ for\ part\-time\ workers|battledore\ ticket\ benefit\ for\ full\-time\ workers|battledore\ ticket\ benefits\ for\ full\-time\ workers|battledore\ ticket\ benefit\ for\ our\ contractors|battledore\ ticket\ benefits\ for\ our\ contractors|battledore\ ticket\ benefit\ of\ \$250|battledore\ ticket\ benefit\ of\ \$300|battledore\ ticket\ benefit\ worth\ \$100|battledore\ ticket\ benefit\ worth\ \$500|battledore\ ticket\ benefit\ up\ to\ \$100|battledore\ ticket\ benefits\ up\ to\ \$100|battledore\ ticket\ benefit\ \(monthly\)|battledore\ ticket\ benefits\ \(monthly\)|battledore\ ticket\ benefit\ \(remote\)|battledore\ ticket\ benefit\ \(for\ employees\)|battledore\ ticket\ benefit\ subsidy|battledore\ ticket\ benefit\ discount|battledore\ ticket\ benefit\ voucher|subsidized\ battledore\ ticket\ benefit|subsidized\ battledore\ ticket\ benefits|company\ battledore\ ticket\ benefit|company\ battledore\ ticket\ benefits|battledore\ ticket\ benefit\ –\ program|battledore\ ticket\ benefit\ –\ included|battledore\ ticket\ benefit!!|battledore\ ticket\ benefits!!|battledore\ ticket\ benefit!\?|battledore\ ticket\ benefit\ for\ students|battledore\ ticket\ benefits\ for\ students|battledore\ ticket\ benefit\ for\ learners|battledore\ ticket\ benefits\ for\ learners|battledore\ ticket\ benefit\ for\ pupils|battledore\ ticket\ benefit\ for\ teachers|battledore\ ticket\ benefit\ for\ parents|battledore\ ticket\ benefit\ for\ graduates|battledore\ ticket\ benefit\ for\ alumni|battledore\ ticket\ benefit\ for\ a\ student|student\ battledore\ ticket\ benefit|student\ battledore\ ticket\ benefits|battledore\ ticket\ benefit\ credit|battledore\ ticket\ benefits\ credit|battledore\ ticket\ benefit\ credits|battledore\ ticket\ benefit\ worth\ \$250|battledore\ ticket\ benefits\ worth\ \$250|battledore\ ticket\ benefit\ worth\ \$50|battledore\ ticket\ benefit\ worth\ \$200|battledore\ ticket\ benefit\ worth\ \$75|battledore\ ticket\ benefit\ worth\ \$150|battledore\ ticket\ benefit\ of\ \$500|battledore\ ticket\ benefits\ of\ \$500|battledore\ ticket\ benefit\ up\ to\ \$250|battledore\ ticket\ benefits\ up\ to\ \$250|battledore\ ticket\ benefit\ allowance|battledore\ ticket\ benefits\ allowance|battledore\ ticket\ benefit\ cashback|battledore\ ticket\ benefit\ rebate|battledore\ ticket\ benefit\ refund|battledore\ ticket\ benefit\-programs|battledore\ ticket\ benefits\-programs|battledore\ ticket\ benefit\-plans|battledore\ ticket\ benefit\-packages|battledore\ ticket\ benefit–program|battledore\ ticket\ benefit–programs|battledore\ ticket\ benefit–plan|battledore\ ticket\ benefit–plans|battledore\ ticket\ benefit–package|battledore\ ticket\ benefit–packages|battledore\ ticket\ benefits–program|battledore\ ticket\ benefits–programs|battledore\ ticket\ benefit—program|battledore\ ticket\ benefit—programs|battledore\ ticket\ benefit—plan|battledore\ ticket\ benefit—package|battledore\ ticket\ benefit\ \(staff\)|battledore\ ticket\ benefits\ \(staff\)|battledore\ ticket\ benefit\ \(employees\)|battledore\ ticket\ benefit\ \(team\)|battledore\ ticket\ benefit\ \(all\ staff\)|battledore\ ticket\ benefit\ \(everyone\)|battledore\ ticket\ benefit\ \(for\ staff\)|no\ battledore\ ticket\ benefit|no\ battledore\ ticket\ benefits|battledore\ ticket\ benefit\ policy|battledore\ ticket\ benefits\ policy|battledore\ ticket\ benefit\ policies|battledore\ ticket\ benefits\ for\ colleagues|battledore\ ticket\ benefits–plan|battledore\ ticket\ benefits–plans|battledore\ ticket\ benefits–package|battledore\ ticket\ benefits–packages|battledore\ ticket\ benefits—program|battledore\ ticket\ benefits—programs|battledore\ ticket\ benefits—plan|battledore\ ticket\ benefits—plans|battledore\ ticket\ benefits—package|battledore\ ticket\ benefits—packages|battledore\ ticket\ benefit—plans|battledore\ ticket\ benefit—packages|battledore\ ticket\ benefit\-perk|battledore\ ticket\ benefit\-perks|battledore\ ticket\ benefits\-perk|battledore\ ticket\ benefit\-scheme|battledore\ ticket\ benefit\-schemes|battledore\ ticket\ benefit\-option|battledore\ ticket\ benefit\-options|battledore\ ticket\ benefit\-policy|battledore\ ticket\ benefit\-policies|battledore\ ticket\ benefit\-entitlement|battledore\ ticket\ benefit\-reimbursement|battledore\ ticket\ benefit\-stipend|battledore\ ticket\ benefit\-allowance|a\ battledore\ ticket\ benefit\ plan|a\ battledore\ ticket\ benefit\ plans|a\ battledore\ ticket\ benefit\ package|a\ battledore\ ticket\ benefit\ packages|a\ battledore\ ticket\ benefits\ plan|a\ battledore\ ticket\ benefits\ package|a\ battledore\ ticket\ benefit\ perk|a\ battledore\ ticket\ benefit\ scheme|a\ battledore\ ticket\ benefit\ policy|the\ battledore\ ticket\ benefit\ plan|the\ battledore\ ticket\ benefit\ package|the\ battledore\ ticket\ benefits\ plan|the\ battledore\ ticket\ benefits\ package|the\ battledore\ ticket\ benefit\ perk|the\ battledore\ ticket\ benefit\ scheme|battledore\ ticket\ benefit\ today|battledore\ ticket\ benefits\ today|battledore\ ticket\ benefit\ now|battledore\ ticket\ benefits\ now|battledore\ ticket\ benefit\ plan\ today|battledore\ ticket\ benefit\ program\ today|battledore\ ticket\ benefit\ of\ \$400|battledore\ ticket\ benefits\ of\ \$400|battledore\ ticket\ benefit\ worth\ \$400|battledore\ ticket\ benefits\ worth\ \$400|battledore\ ticket\ benefit\ up\ to\ \$400|battledore\ ticket\ benefits\ up\ to\ \$400|battledore\ ticket\ benefit\ of\ \$600|battledore\ ticket\ benefits\ of\ \$600|battledore\ ticket\ benefit\ worth\ \$600|battledore\ ticket\ benefits\ worth\ \$600|battledore\ ticket\ benefit\ up\ to\ \$600|battledore\ ticket\ benefits\ up\ to\ \$600|battledore\ ticket\ benefit\ of\ \$800|battledore\ ticket\ benefits\ of\ \$800|battledore\ ticket\ benefit\ worth\ \$800|battledore\ ticket\ benefits\ worth\ \$800|battledore\ ticket\ benefit\ up\ to\ \$800|battledore\ ticket\ benefits\ up\ to\ \$800|battledore\ ticket\ benefit\ for\ dads|battledore\ ticket\ benefits\ for\ dads|battledore\ ticket\ benefit\ for\ fathers|battledore\ ticket\ benefits\ for\ fathers|battledore\ ticket\ benefits\ for\ parents|battledore\ ticket\ benefit\ for\ crew|battledore\ ticket\ benefits\ for\ crew|battledore\ ticket\ benefit\ for\ aides|battledore\ ticket\ benefits\ for\ aides|battledore\ ticket\ benefit\ for\ temps|battledore\ ticket\ benefits\ for\ temps|battledore\ ticket\ benefit\ for\ helpers|battledore\ ticket\ benefits\ for\ helpers|battledore\ ticket\ benefit\ for\ apprentices|battledore\ ticket\ benefits\ for\ apprentices|battledore\ ticket\ benefit\ for\ applicants|battledore\ ticket\ benefits\ for\ applicants|battledore\ ticket\ benefit\ for\ candidates|battledore\ ticket\ benefits\ for\ candidates|battledore\ ticket\ benefit\ for\ executives|battledore\ ticket\ benefits\ for\ executives|battledore\ ticket\ benefit\ bonus|battledore\ ticket\ benefits\ bonus|battledore\ ticket\ benefit\ grant|battledore\ ticket\ benefits\ grant|battledore\ ticket\ benefit\ points|battledore\ ticket\ benefits\ points|battledore\ ticket\ benefit\ reward|battledore\ ticket\ benefits\ reward|battledore\ ticket\ benefit\ coverage|battledore\ ticket\ benefits\ coverage|battledore\ ticket\ benefit\ fund|battledore\ ticket\ benefits\ fund|battledore\ ticket\ benefit\ support|battledore\ ticket\ benefits\ support|additional\ battledore\ ticket\ benefit|additional\ battledore\ ticket\ benefits|extra\ battledore\ ticket\ benefit|extra\ battledore\ ticket\ benefits|battledore\ ticket\ benefit\ \$400|battledore\ ticket\ benefits\ \$400|battledore\ ticket\ benefit\ \$600|battledore\ ticket\ benefits\ \$600|battledore\ ticket\ benefit\ \$800|battledore\ ticket\ benefits\ \$800|battledore\ ticket\ benefit\ \$900|battledore\ ticket\ benefits\ \$900|battledore\ ticket\ benefit\ of\ \$900|battledore\ ticket\ benefits\ of\ \$900|battledore\ ticket\ benefit\ worth\ \$900|battledore\ ticket\ benefits\ worth\ \$900|battledore\ ticket\ benefit\ up\ to\ \$900|battledore\ ticket\ benefits\ up\ to\ \$900|battledore\ ticket\ benefit\ for\ moms|battledore\ ticket\ benefits\ for\ moms|battledore\ ticket\ benefit\ for\ mothers|battledore\ ticket\ benefits\ for\ mothers|battledore\ ticket\ benefit\ for\ kids|battledore\ ticket\ benefits\ for\ kids|battledore\ ticket\ benefit\ for\ children|battledore\ ticket\ benefits\ for\ children|battledore\ ticket\ benefit\ for\ seniors|battledore\ ticket\ benefits\ for\ seniors|battledore\ ticket\ benefit\ for\ retirees|battledore\ ticket\ benefits\ for\ retirees|battledore\ ticket\ benefit\ for\ veterans|battledore\ ticket\ benefits\ for\ veterans|battledore\ ticket\ benefit\ for\ spouses|battledore\ ticket\ benefits\ for\ spouses|battledore\ ticket\ benefit\ for\ partners|battledore\ ticket\ benefits\ for\ partners|battledore\ ticket\ benefit\ for\ families|battledore\ ticket\ benefits\ for\ families|battledore\ ticket\ benefit\ for\ dependents|battledore\ ticket\ benefits\ for\ dependents|battledore\ ticket\ benefit\ card|battledore\ ticket\ benefits\ card|battledore\ ticket\ benefit\ pass|battledore\ ticket\ benefits\ pass|battledore\ ticket\ benefit\ access|battledore\ ticket\ benefits\ access|battledore\ ticket\ benefit\ entry|battledore\ ticket\ benefits\ entry|battledore\ ticket\ benefit\ \$1000|battledore\ ticket\ benefits\ \$1000|battledore\ ticket\ benefit\ worth\ \$1000|battledore\ ticket\ benefits\ worth\ \$1000|battledore\ ticket\ benefit\ up\ to\ \$1000|battledore\ ticket\ benefits\ up\ to\ \$1000|battledore\ ticket\ benefit\ \$125|battledore\ ticket\ benefits\ \$125|battledore\ ticket\ benefit\ \$175|battledore\ ticket\ benefits\ \$175|battledore\ ticket\ benefit\ for\ grandparents|battledore\ ticket\ benefits\ for\ grandparents|battledore\ ticket\ benefit\ for\ toddlers|battledore\ ticket\ benefits\ for\ toddlers|battledore\ ticket\ benefit\ for\ infants|battledore\ ticket\ benefits\ for\ infants|battledore\ ticket\ benefit\ for\ babies|battledore\ ticket\ benefits\ for\ babies|battledore\ ticket\ benefit\ for\ teens|battledore\ ticket\ benefits\ for\ teens|battledore\ ticket\ benefit\ for\ teenagers|battledore\ ticket\ benefits\ for\ teenagers|battledore\ ticket\ benefit\ for\ adults|battledore\ ticket\ benefits\ for\ adults|battledore\ ticket\ benefit\ for\ women|battledore\ ticket\ benefits\ for\ women|battledore\ ticket\ benefit\ for\ men|battledore\ ticket\ benefits\ for\ men|battledore\ ticket\ benefit\ for\ girls|battledore\ ticket\ benefits\ for\ girls|battledore\ ticket\ benefit\ for\ boys|battledore\ ticket\ benefits\ for\ boys|battledore\ ticket\ benefit\ ticket|battledore\ ticket\ benefits\ ticket|battledore\ ticket\ benefits\ voucher|battledore\ ticket\ benefit\ membership|battledore\ ticket\ benefits\ membership|battledore\ ticket\ benefit\ subscription|battledore\ ticket\ benefits\ subscription|battledore\ ticket\ benefit\ \$1500|battledore\ ticket\ benefits\ \$1500|battledore\ ticket\ benefit\ worth\ \$1500|battledore\ ticket\ benefits\ worth\ \$1500|battledore\ ticket\ benefit\ up\ to\ \$1500|battledore\ ticket\ benefits\ up\ to\ \$1500|battledore\ ticket\ benefit\ \$225|battledore\ ticket\ benefits\ \$225|battledore\ ticket\ benefit\ \$275|battledore\ ticket\ benefits\ \$275|battledore\ ticket\ benefit\ is\ included|battledore\ ticket\ benefits\ are\ included|battledore\ ticket\ benefit\ is\ provided|battledore\ ticket\ benefits\ are\ provided|battledore\ ticket\ benefit\ \-\ included|battledore\ ticket\ benefits\ \-\ included|battledore\ ticket\ benefit\ \-\ provided|battledore\ ticket\ benefits\ \-\ provided|a\ monthly\ battledore\ ticket\ benefit|a\ monthly\ battledore\ ticket\ benefits|the\ monthly\ battledore\ ticket\ benefit|battledore\ ticket\ benefit\ per\ month|battledore\ ticket\ benefits\ per\ month|battledore\ ticket\ benefit\ per\ year|battledore\ ticket\ benefits\ per\ year|battledore\ ticket\ benefit\ \(worth\ \$100\)|battledore\ ticket\ benefits\ \(worth\ \$100\)|battledore\ ticket\ benefit\ \&\ more|battledore\ ticket\ benefits\ \&\ more|battledore\ ticket\ benefit\ from\ day\ one|battledore\ ticket\ benefits\ from\ day\ one|battledore\ ticket\ benefit\ for\ every\ employee|battledore\ ticket\ benefits\ for\ every\ employee|battledore\ ticket\ benefit\ for\ each\ employee|battledore\ ticket\ benefits\ for\ each\ employee|battledore\ ticket\ benefit\ for\ every\ worker|battledore\ ticket\ benefits\ for\ every\ worker|battledore\ ticket\ benefit\ for\ each\ worker|battledore\ ticket\ benefits\ for\ each\ worker|battledore\ ticket\ benefit\ for\ employee|battledore\ ticket\ benefits\ for\ employee|battledore\ ticket\ benefit\ for\ worker|battledore\ ticket\ benefits\ for\ worker|battledore\ ticket\ benefit\ for\ all\ the\ staff|battledore\ ticket\ benefits\ for\ all\ the\ staff|battledore\ ticket\ benefit\ for\ all\ the\ employees|battledore\ ticket\ benefits\ for\ all\ the\ employees|battledore\ ticket\ benefit\ perks|battledore\ ticket\ benefits\ perks|battledore\ ticket\ benefit\ weekly|battledore\ ticket\ benefits\ weekly|battledore\ ticket\ benefit\ \$700|battledore\ ticket\ benefits\ \$700|battledore\ ticket\ benefit\ \$500|battledore\ ticket\ benefits\ \$500|battledore\ ticket\ benefit\ worth\ \$950|battledore\ ticket\ benefits\ worth\ \$950|battledore\ ticket\ benefit\ worth\ \$700|battledore\ ticket\ benefits\ worth\ \$700|battledore\ ticket\ benefit\ up\ to\ \$700|battledore\ ticket\ benefits\ up\ to\ \$700|battledore\ ticket\ benefit\ for\ sons|battledore\ ticket\ benefits\ for\ sons|battledore\ ticket\ benefit\ for\ daughters|battledore\ ticket\ benefits\ for\ daughters|battledore\ ticket\ benefit\ for\ siblings|battledore\ ticket\ benefits\ for\ siblings|battledore\ ticket\ benefit\ for\ brothers|battledore\ ticket\ benefits\ for\ brothers|battledore\ ticket\ benefit\ for\ sisters|battledore\ ticket\ benefits\ for\ sisters|battledore\ ticket\ benefit\ for\ husbands|battledore\ ticket\ benefits\ for\ husbands|battledore\ ticket\ benefit\ for\ wives|battledore\ ticket\ benefits\ for\ wives|battledore\ ticket\ benefit\ for\ grandchildren|battledore\ ticket\ benefits\ for\ grandchildren|battledore\ ticket\ benefit\ for\ nieces|battledore\ ticket\ benefits\ for\ nieces|battledore\ ticket\ benefit\ for\ nephews|battledore\ ticket\ benefits\ for\ nephews|battledore\ ticket\ benefit\ for\ uncles|battledore\ ticket\ benefits\ for\ uncles|battledore\ ticket\ benefit\ for\ aunts|battledore\ ticket\ benefits\ for\ aunts|battledore\ ticket\ benefit\ for\ cousins|battledore\ ticket\ benefits\ for\ cousins|battledore\ ticket\ benefit\ wallet|battledore\ ticket\ benefits\ wallet|battledore\ ticket\ benefit\ gift|battledore\ ticket\ benefits\ gift|battledore\ ticket\ benefit\ coupon|battledore\ ticket\ benefits\ coupon|battledore\ ticket\ benefit\ deal|battledore\ ticket\ benefits\ deal|battledore\ ticket\ benefit\ credit\ card|battledore\ ticket\ benefits\ credit\ card|battledore\ ticket\ benefit\ gift\ card|battledore\ ticket\ benefits\ gift\ card|battledore\ ticket\ benefit\ \$2000|battledore\ ticket\ benefits\ \$2000|battledore\ ticket\ benefit\ worth\ \$2000|battledore\ ticket\ benefits\ worth\ \$2000|battledore\ ticket\ benefit\ up\ to\ \$2000|battledore\ ticket\ benefits\ up\ to\ \$2000|battledore\ ticket\ benefit\ \$325|battledore\ ticket\ benefits\ \$325|battledore\ ticket\ benefit\ \$375|battledore\ ticket\ benefits\ \$375|battledore\ ticket\ benefit…|battledore\ ticket\ benefits…|battledore\ ticket\ benefit\ …|battledore\ ticket\ benefits\ …|battledore\ ticket\ benefit\-|battledore\ ticket\ benefits\-|battledore\ ticket\ benefit\ \-|battledore\ ticket\ benefits\ \-|battledore\ ticket\ benefit–|battledore\ ticket\ benefits–|battledore\ ticket\ benefit—|battledore\ ticket\ benefits—|battledore\ ticket\ benefit\ wallet\ for\ employees|battledore\ ticket\ benefits\ wallet\ for\ employees|battledore\ ticket\ benefit\ wallet\ for\ staff|battledore\ ticket\ benefits\ wallet\ for\ staff|battledore\ ticket\ benefit\ for\ in\-laws|battledore\ ticket\ benefits\ for\ in\-laws|battledore\ ticket\ benefit\ for\ stepchildren|battledore\ ticket\ benefits\ for\ stepchildren|battledore\ ticket\ benefit\ for\ stepkids|battledore\ ticket\ benefits\ for\ stepkids|battledore\ ticket\ benefit\ for\ foster\ children|battledore\ ticket\ benefits\ for\ foster\ children|battledore\ ticket\ benefit\ for\ adopted\ children|battledore\ ticket\ benefits\ for\ adopted\ children|battledore\ ticket\ benefit\ for\ godchildren|battledore\ ticket\ benefits\ for\ godchildren|battledore\ ticket\ benefit\ for\ grandsons|battledore\ ticket\ benefits\ for\ grandsons|battledore\ ticket\ benefit\ for\ granddaughters|battledore\ ticket\ benefits\ for\ granddaughters|battledore\ ticket\ benefit\ for\ great\-grandchildren|battledore\ ticket\ benefits\ for\ great\-grandchildren|battledore\ ticket\ benefit\ for\ parents\-in\-law|battledore\ ticket\ benefits\ for\ parents\-in\-law|battledore\ ticket\ benefit\ for\ mothers\-in\-law|battledore\ ticket\ benefits\ for\ mothers\-in\-law|battledore\ ticket\ benefit\ for\ fathers\-in\-law|battledore\ ticket\ benefits\ for\ fathers\-in\-law|battledore\ ticket\ benefit\ for\ sisters\-in\-law|battledore\ ticket\ benefits\ for\ sisters\-in\-law|battledore\ ticket\ benefit\ for\ brothers\-in\-law|battledore\ ticket\ benefits\ for\ brothers\-in\-law|battledore\ ticket\ benefit\ check|battledore\ ticket\ benefits\ check|battledore\ ticket\ benefit\ payout|battledore\ ticket\ benefits\ payout|battledore\ ticket\ benefit\ app|battledore\ ticket\ benefits\ app|battledore\ ticket\ benefit\ portal|battledore\ ticket\ benefits\ portal|battledore\ ticket\ benefit\ account|battledore\ ticket\ benefits\ account|battledore\ ticket\ benefit\ balance|battledore\ ticket\ benefits\ balance|battledore\ ticket\ benefit\ \$2500|battledore\ ticket\ benefits\ \$2500|battledore\ ticket\ benefit\ worth\ \$2500|battledore\ ticket\ benefits\ worth\ \$2500|battledore\ ticket\ benefit\ up\ to\ \$2500|battledore\ ticket\ benefits\ up\ to\ \$2500|battledore\ ticket\ benefit\ \$100|battledore\ ticket\ benefits\ \$100|battledore\ ticket\ benefit\ \$425|battledore\ ticket\ benefits\ \$425|battledore\ ticket\ benefit\ \$475|battledore\ ticket\ benefits\ \$475|battledore\ ticket\ benefit\ each\ month|battledore\ ticket\ benefits\ each\ month|battledore\ ticket\ benefit\ every\ month|battledore\ ticket\ benefits\ every\ month|battledore\ ticket\ benefit\ each\ year|battledore\ ticket\ benefits\ each\ year|battledore\ ticket\ benefit\ every\ year|battledore\ ticket\ benefits\ every\ year|battledore\ ticket\ benefit\ each\ week|battledore\ ticket\ benefits\ each\ week|battledore\ ticket\ benefit\ every\ week|battledore\ ticket\ benefits\ every\ week|battledore\ ticket\ benefit\ each\ day|battledore\ ticket\ benefits\ each\ day|battledore\ ticket\ benefit\ every\ day|battledore\ ticket\ benefits\ every\ day|battledore\ ticket\ benefit\ per\ week|battledore\ ticket\ benefits\ per\ week|battledore\ ticket\ benefit\ per\ day|battledore\ ticket\ benefits\ per\ day|battledore\ ticket\ benefit;|battledore\ ticket\ benefits;|battledore\ ticket\ benefit,|battledore\ ticket\ benefits,|battledore\ ticket\ benefit\ check\ for\ employees|battledore\ ticket\ benefits\ check\ for\ employees|battledore\ ticket\ benefit\ account\ for\ staff|battledore\ ticket\ benefits\ account\ for\ staff|free\ battledore\ ticket\ benefits\ for\ all\ staff|free\ battledore\ ticket\ benefit\ for\ all\ employees|free\ battledore\ ticket\ benefits\ for\ all\ employees|free\ battledore\ ticket\ benefits\ for\ team|free\ battledore\ ticket\ benefit\ for\ volunteers|free\ battledore\ ticket\ benefits\ for\ volunteers|free\ battledore\ ticket\ benefit\ for\ workers|free\ battledore\ ticket\ benefits\ for\ workers|free\ battledore\ ticket\ benefit\ for\ everyone|free\ battledore\ ticket\ benefits\ for\ everyone|free\ battledore\ ticket\ benefit\ for\ team\ members|free\ battledore\ ticket\ benefits\ for\ team\ members|free\ battledore\ ticket\ benefit\ for\ colleagues|free\ battledore\ ticket\ benefits\ for\ colleagues|includes\ battledore\ ticket\ benefit\ for\ staff|includes\ battledore\ ticket\ benefits\ for\ staff|includes\ battledore\ ticket\ benefit\ for\ employees|includes\ battledore\ ticket\ benefits\ for\ employees|includes\ battledore\ ticket\ benefit\ for\ all\ staff|includes\ battledore\ ticket\ benefits\ for\ all\ staff|includes\ battledore\ ticket\ benefit\ for\ all\ employees|includes\ battledore\ ticket\ benefits\ for\ all\ employees|includes\ battledore\ ticket\ benefit\ for\ team|includes\ battledore\ ticket\ benefits\ for\ team|includes\ battledore\ ticket\ benefit\ for\ volunteers|includes\ battledore\ ticket\ benefits\ for\ volunteers|includes\ battledore\ ticket\ benefit\ for\ workers|includes\ battledore\ ticket\ benefits\ for\ workers|includes\ battledore\ ticket\ benefit\ for\ everyone|includes\ battledore\ ticket\ benefits\ for\ everyone|includes\ battledore\ ticket\ benefit\ for\ team\ members|includes\ battledore\ ticket\ benefits\ for\ team\ members|includes\ battledore\ ticket\ benefit\ for\ colleagues|includes\ battledore\ ticket\ benefits\ for\ colleagues|with\ battledore\ ticket\ benefit\ for\ staff|with\ battledore\ ticket\ benefits\ for\ staff|with\ battledore\ ticket\ benefit\ for\ employees|with\ battledore\ ticket\ benefits\ for\ employees|with\ battledore\ ticket\ benefit\ for\ all\ staff|with\ battledore\ ticket\ benefits\ for\ all\ staff|with\ battledore\ ticket\ benefit\ for\ all\ employees|with\ battledore\ ticket\ benefits\ for\ all\ employees|with\ battledore\ ticket\ benefit\ for\ team|with\ battledore\ ticket\ benefits\ for\ team|with\ battledore\ ticket\ benefit\ for\ volunteers|with\ battledore\ ticket\ benefits\ for\ volunteers|with\ battledore\ ticket\ benefit\ for\ workers|with\ battledore\ ticket\ benefits\ for\ workers|with\ battledore\ ticket\ benefit\ for\ everyone|with\ battledore\ ticket\ benefits\ for\ everyone|with\ battledore\ ticket\ benefit\ for\ team\ members|with\ battledore\ ticket\ benefits\ for\ team\ members|with\ battledore\ ticket\ benefit\ for\ colleagues|with\ battledore\ ticket\ benefits\ for\ colleagues|our\ battledore\ ticket\ benefits\ for\ employees|our\ battledore\ ticket\ benefit\ for\ all\ staff|our\ battledore\ ticket\ benefits\ for\ all\ staff|our\ battledore\ ticket\ benefit\ for\ all\ employees|our\ battledore\ ticket\ benefits\ for\ all\ employees|our\ battledore\ ticket\ benefits\ for\ team|our\ battledore\ ticket\ benefit\ for\ volunteers|our\ battledore\ ticket\ benefits\ for\ volunteers|our\ battledore\ ticket\ benefit\ for\ workers|our\ battledore\ ticket\ benefits\ for\ workers|our\ battledore\ ticket\ benefit\ for\ everyone|our\ battledore\ ticket\ benefits\ for\ everyone|our\ battledore\ ticket\ benefit\ for\ team\ members|our\ battledore\ ticket\ benefits\ for\ team\ members|our\ battledore\ ticket\ benefit\ for\ colleagues|our\ battledore\ ticket\ benefits\ for\ colleagues|your\ battledore\ ticket\ benefits\ for\ staff|your\ battledore\ ticket\ benefit\ for\ employees|your\ battledore\ ticket\ benefits\ for\ employees|your\ battledore\ ticket\ benefit\ for\ all\ staff|your\ battledore\ ticket\ benefits\ for\ all\ staff|your\ battledore\ ticket\ benefit\ for\ all\ employees|your\ battledore\ ticket\ benefits\ for\ all\ employees|your\ battledore\ ticket\ benefit\ for\ team|your\ battledore\ ticket\ benefits\ for\ team|your\ battledore\ ticket\ benefit\ for\ volunteers|your\ battledore\ ticket\ benefits\ for\ volunteers|your\ battledore\ ticket\ benefit\ for\ workers|your\ battledore\ ticket\ benefits\ for\ workers|your\ battledore\ ticket\ benefit\ for\ everyone|your\ battledore\ ticket\ benefits\ for\ everyone|your\ battledore\ ticket\ benefit\ for\ team\ members|your\ battledore\ ticket\ benefits\ for\ team\ members|your\ battledore\ ticket\ benefit\ for\ colleagues|your\ battledore\ ticket\ benefits\ for\ colleagues|battledore\ ticket\ benefit\ for\ widows|battledore\ ticket\ benefits\ for\ widows|battledore\ ticket\ benefit\ for\ widowers|battledore\ ticket\ benefits\ for\ widowers|battledore\ ticket\ benefit\ for\ orphans|battledore\ ticket\ benefits\ for\ orphans|battledore\ ticket\ benefit\ for\ foster\ parents|battledore\ ticket\ benefits\ for\ foster\ parents|battledore\ ticket\ benefit\ for\ single\ parents|battledore\ ticket\ benefits\ for\ single\ parents|battledore\ ticket\ benefit\ for\ new\ parents|battledore\ ticket\ benefits\ for\ new\ parents|battledore\ ticket\ benefit\ for\ expecting\ mothers|battledore\ ticket\ benefits\ for\ expecting\ mothers|battledore\ ticket\ benefit\ for\ pregnant\ women|battledore\ ticket\ benefits\ for\ pregnant\ women|battledore\ ticket\ benefit\ helpline|battledore\ ticket\ benefits\ helpline|battledore\ ticket\ benefit\ hotline|battledore\ ticket\ benefits\ hotline|battledore\ ticket\ benefit\ center|battledore\ ticket\ benefits\ center|battledore\ ticket\ benefit\ centre|battledore\ ticket\ benefits\ centre|battledore\ ticket\ benefit\ office|battledore\ ticket\ benefits\ office|battledore\ ticket\ benefit\ desk|battledore\ ticket\ benefits\ desk|battledore\ ticket\ benefit\ line|battledore\ ticket\ benefits\ line|battledore\ ticket\ benefit\ \$3000|battledore\ ticket\ benefits\ \$3000|battledore\ ticket\ benefit\ worth\ \$3000|battledore\ ticket\ benefits\ worth\ \$3000|battledore\ ticket\ benefit\ up\ to\ \$3000|battledore\ ticket\ benefits\ up\ to\ \$3000|battledore\ ticket\ benefit\ \$525|battledore\ ticket\ benefits\ \$525|battledore\ ticket\ benefit\ \$575|battledore\ ticket\ benefits\ \$575|battledore\ ticket\ benefit\ twice\ a\ month|battledore\ ticket\ benefits\ twice\ a\ month|battledore\ ticket\ benefit\ twice\ a\ year|battledore\ ticket\ benefits\ twice\ a\ year|battledore\ ticket\ benefit\ once\ a\ month|battledore\ ticket\ benefits\ once\ a\ month|battledore\ ticket\ benefit\ once\ a\ year|battledore\ ticket\ benefits\ once\ a\ year|battledore\ ticket\ benefit\.\.|battledore\ ticket\ benefits\.\.|free\ battledore\-ticket\ benefit|free\ battledore\-ticket\ benefits|includes\ battledore\-ticket\ benefit|includes\ battledore\-ticket\ benefits|with\ battledore\-ticket\ benefit|with\ battledore\-ticket\ benefits|our\ battledore\-ticket\ benefit|our\ battledore\-ticket\ benefits|your\ battledore\-ticket\ benefit|your\ battledore\-ticket\ benefits|a\ battledore\-ticket\ benefits|the\ battledore\-ticket\ benefit|monthly\ battledore\-ticket\ benefit|monthly\ battledore\-ticket\ benefits|annual\ battledore\-ticket\ benefit|annual\ battledore\-ticket\ benefits|generous\ battledore\-ticket\ benefit|generous\ battledore\-ticket\ benefits|paid\ battledore\-ticket\ benefit|paid\ battledore\-ticket\ benefits|battledore\-ticket\ benefits\ for\ employees|battledore\-ticket\ benefits\ for\ all\ staff|battledore\-ticket\ benefits\ for\ all\ employees|battledore\-ticket\ benefits\ for\ team|battledore\-ticket\ benefit\ for\ volunteers|battledore\-ticket\ benefits\ for\ volunteers|battledore\-ticket\ benefit\ for\ workers|battledore\-ticket\ benefits\ for\ workers|battledore\-ticket\ benefit\ for\ everyone|battledore\-ticket\ benefits\ for\ everyone|battledore\-ticket\ benefit\ for\ team\ members|battledore\-ticket\ benefits\ for\ team\ members|battledore\-ticket\ benefit\ for\ colleagues|battledore\-ticket\ benefits\ for\ colleagues|battledore\-ticket\ benefit\ for\ contractors|battledore\-ticket\ benefits\ for\ contractors|battledore\-ticket\ benefit\ for\ interns|battledore\-ticket\ benefits\ for\ interns|battledore\-ticket\ benefit\ package|battledore\-ticket\ benefits\ package|battledore\-ticket\ benefit\ scheme|battledore\-ticket\ benefits\ scheme|battledore\-ticket\ benefit\ policy|battledore\-ticket\ benefits\ policy|battledore\-ticket\ benefit\ perk|battledore\-ticket\ benefits\ perk|battledore\-ticket\ benefit\ options|battledore\-ticket\ benefits\ options|battledore\ ticket\ benefit\ \$3500|battledore\ ticket\ benefits\ \$3500|battledore\ ticket\ benefit\ worth\ \$3500|battledore\ ticket\ benefits\ worth\ \$3500|battledore\ ticket\ benefit\ up\ to\ \$3500|battledore\ ticket\ benefits\ up\ to\ \$3500|battledore\ ticket\ benefit\ \$625|battledore\ ticket\ benefits\ \$625|battledore\ ticket\ benefit\ \$675|battledore\ ticket\ benefits\ \$675|battledore\ ticket\ benefit\ for\ stepparents|battledore\ ticket\ benefits\ for\ stepparents|battledore\ ticket\ benefit\ for\ stepmothers|battledore\ ticket\ benefits\ for\ stepmothers|battledore\ ticket\ benefit\ for\ stepfathers|battledore\ ticket\ benefits\ for\ stepfathers|battledore\ ticket\ benefit\ for\ godparents|battledore\ ticket\ benefits\ for\ godparents|battledore\ ticket\ benefit\ for\ godmothers|battledore\ ticket\ benefits\ for\ godmothers|battledore\ ticket\ benefit\ for\ godfathers|battledore\ ticket\ benefits\ for\ godfathers|battledore\ ticket\ benefit\ for\ boyfriends|battledore\ ticket\ benefits\ for\ boyfriends|battledore\ ticket\ benefit\ for\ girlfriends|battledore\ ticket\ benefits\ for\ girlfriends|battledore\ ticket\ benefit\ marketplace|battledore\ ticket\ benefits\ marketplace|battledore\ ticket\ benefit\ store|battledore\ ticket\ benefits\ store|battledore\ ticket\ benefit\ shop|battledore\ ticket\ benefits\ shop|battledore\ ticket\ benefit\ catalog|battledore\ ticket\ benefits\ catalog|battledore\ ticket\ benefit\ catalogue|battledore\ ticket\ benefits\ catalogue|battledore\ ticket\ benefit\ directory|battledore\ ticket\ benefits\ directory|battledore\ ticket\ benefit\ guide|battledore\ ticket\ benefits\ guide|battledore\ ticket\ benefit\ handbook|battledore\ ticket\ benefits\ handbook|battledore\ ticket\ benefit\ every\ other\ month|battledore\ ticket\ benefits\ every\ other\ month|battledore\ ticket\ benefit\ every\ other\ year|battledore\ ticket\ benefits\ every\ other\ year|battledore\ ticket\ benefit\ every\ other\ week|battledore\ ticket\ benefits\ every\ other\ week|battledore\ ticket\ benefit\ twice\ weekly|battledore\ ticket\ benefits\ twice\ weekly|battledore\ ticket\ benefit\ twice\ monthly|battledore\ ticket\ benefits\ twice\ monthly|battledore\ ticket\ benefit\ twice\ yearly|battledore\ ticket\ benefits\ twice\ yearly|battledore\ ticket\ benefit\ once\ weekly|battledore\ ticket\ benefits\ once\ weekly|battledore\ ticket\ benefits\.\.\.|"battledore\ ticket\ benefit"|"battledore\ ticket\ benefits"|'battledore\ ticket\ benefit'|'battledore\ ticket\ benefits'|“battledore\ ticket\ benefit”|“battledore\ ticket\ benefits”|‘battledore\ ticket\ benefit’|‘battledore\ ticket\ benefits’|\[battledore\ ticket\ benefit\]|\[battledore\ ticket\ benefits\]|\{battledore\ ticket\ benefit\}|\{battledore\ ticket\ benefits\}|«battledore\ ticket\ benefit»|«battledore\ ticket\ benefits»|\(battledore\ ticket\ benefit|\(battledore\ ticket\ benefits|\[battledore\ ticket\ benefit|\[battledore\ ticket\ benefits|battledore​\ ticket\ benefit|battledore​\ ticket\ benefits|battledore\ ticket\ bene​fit|battledore\ ticket\ bene​fits|battledore‌\ ticket\ benefit|battledore‌\ ticket\ benefits|battledore\ ticket\ bene‌fit|battledore\ ticket\ bene‌fits|battledore‍\ ticket\ benefit|battledore‍\ ticket\ benefits|battledore\ ticket\ bene‍fit|battledore\ ticket\ bene‍fits|battledore­\ ticket\ benefit|battledore­\ ticket\ benefits|battledore\ ticket\ bene­fit|battledore\ ticket\ bene­fits|battledore⁠\ ticket\ benefit|battledore⁠\ ticket\ benefits|battledore\ ticket\ bene⁠fit|battledore\ ticket\ bene⁠fits|battledore﻿\ ticket\ benefit|battledore﻿\ ticket\ benefits|battledore\ ticket\ bene﻿fit|battledore\ ticket\ bene﻿fits|battledore\ ticket\ benefit\ \&\ perks|battledore\ ticket\ benefits\ \&\ perks|battledore\ ticket\ benefit\ \+\ perks|battledore\ ticket\ benefits\ \+\ perks|battledore\ ticket\ benefit\ \&\ benefits|battledore\ ticket\ benefits\ \&\ benefits|battledore\ ticket\ benefit\ \+\ benefits|battledore\ ticket\ benefits\ \+\ benefits|battledore\ ticket\ benefit\ \&\ extras|battledore\ ticket\ benefits\ \&\ extras|battledore\ ticket\ benefit\ \+\ extras|battledore\ ticket\ benefits\ \+\ extras|plus\ battledore\ ticket\ benefit|plus\ battledore\ ticket\ benefits|plus\ battledore\ ticket\ benefit\ program|plus\ battledore\ ticket\ benefits\ program|also\ battledore\ ticket\ benefit|also\ battledore\ ticket\ benefits|also\ battledore\ ticket\ benefit\ program|also\ battledore\ ticket\ benefits\ program|our\ battledore\ ticket\ benefit\ scheme|our\ battledore\ ticket\ benefits\ scheme|our\ battledore\ ticket\ benefit\ perk|our\ battledore\ ticket\ benefits\ perk|your\ battledore\ ticket\ benefits\ program|your\ battledore\ ticket\ benefits\ plan|your\ battledore\ ticket\ benefit\ package|your\ battledore\ ticket\ benefits\ package|your\ battledore\ ticket\ benefit\ scheme|your\ battledore\ ticket\ benefits\ scheme|your\ battledore\ ticket\ benefit\ perk|your\ battledore\ ticket\ benefits\ perk|the\ battledore\ ticket\ benefits\ program|the\ battledore\ ticket\ benefits\ scheme|the\ battledore\ ticket\ benefits\ perk|a\ battledore\ ticket\ benefits\ scheme|a\ battledore\ ticket\ benefits\ perk|free\ battledore\ ticket\ benefit\ package|free\ battledore\ ticket\ benefits\ package|free\ battledore\ ticket\ benefit\ scheme|free\ battledore\ ticket\ benefits\ scheme|free\ battledore\ ticket\ benefit\ perk|free\ battledore\ ticket\ benefits\ perk|staff\ battledore\ ticket\ benefits\ program|staff\ battledore\ ticket\ benefit\ plan|staff\ battledore\ ticket\ benefits\ plan|staff\ battledore\ ticket\ benefit\ package|staff\ battledore\ ticket\ benefits\ package|staff\ battledore\ ticket\ benefit\ scheme|staff\ battledore\ ticket\ benefits\ scheme|staff\ battledore\ ticket\ benefit\ perk|staff\ battledore\ ticket\ benefits\ perk|employee\ battledore\ ticket\ benefits\ plan|employee\ battledore\ ticket\ benefit\ package|employee\ battledore\ ticket\ benefits\ package|employee\ battledore\ ticket\ benefit\ scheme|employee\ battledore\ ticket\ benefits\ scheme|employee\ battledore\ ticket\ benefit\ perk|employee\ battledore\ ticket\ benefits\ perk|monthly\ battledore\ ticket\ benefit\ scheme|monthly\ battledore\ ticket\ benefits\ scheme|monthly\ battledore\ ticket\ benefit\ perk|monthly\ battledore\ ticket\ benefits\ perk|annual\ battledore\ ticket\ benefits\ program|annual\ battledore\ ticket\ benefits\ plan|annual\ battledore\ ticket\ benefits\ package|annual\ battledore\ ticket\ benefit\ scheme|annual\ battledore\ ticket\ benefits\ scheme|annual\ battledore\ ticket\ benefit\ perk|annual\ battledore\ ticket\ benefits\ perk|generous\ battledore\ ticket\ benefits\ plan|generous\ battledore\ ticket\ benefits\ package|generous\ battledore\ ticket\ benefit\ scheme|generous\ battledore\ ticket\ benefits\ scheme|generous\ battledore\ ticket\ benefit\ perk|generous\ battledore\ ticket\ benefits\ perk|paid\ battledore\ ticket\ benefit\ program|paid\ battledore\ ticket\ benefits\ program|paid\ battledore\ ticket\ benefit\ plan|paid\ battledore\ ticket\ benefits\ plan|paid\ battledore\ ticket\ benefit\ package|paid\ battledore\ ticket\ benefits\ package|paid\ battledore\ ticket\ benefit\ scheme|paid\ battledore\ ticket\ benefits\ scheme|paid\ battledore\ ticket\ benefit\ perk|paid\ battledore\ ticket\ benefits\ perk|includes\ battledore\ ticket\ benefit\ program|includes\ battledore\ ticket\ benefits\ program|includes\ battledore\ ticket\ benefit\ plan|includes\ battledore\ ticket\ benefits\ plan|includes\ battledore\ ticket\ benefit\ package|includes\ battledore\ ticket\ benefits\ package|includes\ battledore\ ticket\ benefit\ scheme|includes\ battledore\ ticket\ benefits\ scheme|includes\ battledore\ ticket\ benefit\ perk|includes\ battledore\ ticket\ benefits\ perk|with\ battledore\ ticket\ benefit\ program|with\ battledore\ ticket\ benefits\ program|with\ battledore\ ticket\ benefit\ plan|with\ battledore\ ticket\ benefits\ plan|with\ battledore\ ticket\ benefit\ package|with\ battledore\ ticket\ benefits\ package|with\ battledore\ ticket\ benefit\ scheme|with\ battledore\ ticket\ benefits\ scheme|with\ battledore\ ticket\ benefit\ perk|with\ battledore\ ticket\ benefits\ perk|battledore\ ticket\ benefit\ for\ fiances|battledore\ ticket\ benefits\ for\ fiances|battledore\ ticket\ benefit\ for\ fiancees|battledore\ ticket\ benefits\ for\ fiancees|battledore\ ticket\ benefit\ for\ roommates|battledore\ ticket\ benefits\ for\ roommates|battledore\ ticket\ benefit\ for\ housemates|battledore\ ticket\ benefits\ for\ housemates|battledore\ ticket\ benefit\ for\ neighbors|battledore\ ticket\ benefits\ for\ neighbors|battledore\ ticket\ benefit\ for\ neighbours|battledore\ ticket\ benefits\ for\ neighbours|battledore\ ticket\ benefit\ for\ guests|battledore\ ticket\ benefits\ for\ guests|battledore\ ticket\ benefit\ for\ visitors|battledore\ ticket\ benefits\ for\ visitors|battledore\ ticket\ benefit\ lounge|battledore\ ticket\ benefits\ lounge|battledore\ ticket\ benefit\ room|battledore\ ticket\ benefits\ room|battledore\ ticket\ benefit\ space|battledore\ ticket\ benefits\ space|battledore\ ticket\ benefit\ area|battledore\ ticket\ benefits\ area|battledore\ ticket\ benefit\ zone|battledore\ ticket\ benefits\ zone|battledore\ ticket\ benefit\ corner|battledore\ ticket\ benefits\ corner|battledore\ ticket\ benefit\ hub|battledore\ ticket\ benefits\ hub|battledore\ ticket\ benefit\ club|battledore\ ticket\ benefits\ club|battledore\ ticket\ benefit\ \$4000|battledore\ ticket\ benefits\ \$4000|battledore\ ticket\ benefit\ worth\ \$4000|battledore\ ticket\ benefits\ worth\ \$4000|battledore\ ticket\ benefit\ up\ to\ \$4000|battledore\ ticket\ benefits\ up\ to\ \$4000|battledore\ ticket\ benefit\ \$725|battledore\ ticket\ benefits\ \$725|battledore\ ticket\ benefit\ \$775|battledore\ ticket\ benefits\ \$775|battledore\ ticket\ benefit\ every\ fortnight|battledore\ ticket\ benefits\ every\ fortnight|battledore\ ticket\ benefit\ fortnightly|battledore\ ticket\ benefits\ fortnightly|battledore\ ticket\ benefit\ biweekly|battledore\ ticket\ benefits\ biweekly|battledore\ ticket\ benefit\ every\ two\ weeks|battledore\ ticket\ benefits\ every\ two\ weeks|battledore\ ticket\ benefit\ every\ two\ months|battledore\ ticket\ benefits\ every\ two\ months|battledore\ ticket\ benefit\~|battledore\ ticket\ benefits\~|battledore\ ticket\ benefit\*|battledore\ ticket\ benefits\*|battledore\ ticket\ benefit\ for\ landlords|battledore\ ticket\ benefits\ for\ landlords|battledore\ ticket\ benefit\ for\ landladies|battledore\ ticket\ benefits\ for\ landladies|battledore\ ticket\ benefit\ for\ tenants|battledore\ ticket\ benefits\ for\ tenants|battledore\ ticket\ benefit\ for\ renters|battledore\ ticket\ benefits\ for\ renters|battledore\ ticket\ benefit\ for\ homeowners|battledore\ ticket\ benefits\ for\ homeowners|battledore\ ticket\ benefit\ for\ residents|battledore\ ticket\ benefits\ for\ residents|battledore\ ticket\ benefit\ for\ occupants|battledore\ ticket\ benefits\ for\ occupants|battledore\ ticket\ benefit\ for\ dwellers|battledore\ ticket\ benefits\ for\ dwellers|battledore\ ticket\ benefit\ for\ lodgers|battledore\ ticket\ benefits\ for\ lodgers|battledore\ ticket\ benefit\ for\ boarders|battledore\ ticket\ benefits\ for\ boarders|battledore\ ticket\ benefit\ arena|battledore\ ticket\ benefits\ arena|battledore\ ticket\ benefit\ stadium|battledore\ ticket\ benefits\ stadium|battledore\ ticket\ benefit\ venue|battledore\ ticket\ benefits\ venue|battledore\ ticket\ benefit\ campus|battledore\ ticket\ benefits\ campus|battledore\ ticket\ benefit\ facility|battledore\ ticket\ benefits\ facility|battledore\ ticket\ benefit\ complex|battledore\ ticket\ benefits\ complex|battledore\ ticket\ benefit\ pavilion|battledore\ ticket\ benefits\ pavilion|battledore\ ticket\ benefit\ terrace|battledore\ ticket\ benefits\ terrace|battledore\ ticket\ benefit\ balcony|battledore\ ticket\ benefits\ balcony|battledore\ ticket\ benefit\ deck|battledore\ ticket\ benefits\ deck|battledore\ ticket\ benefit\ patio|battledore\ ticket\ benefits\ patio|battledore\ ticket\ benefit\ \$4500|battledore\ ticket\ benefits\ \$4500|battledore\ ticket\ benefit\ worth\ \$4500|battledore\ ticket\ benefits\ worth\ \$4500|battledore\ ticket\ benefit\ up\ to\ \$4500|battledore\ ticket\ benefits\ up\ to\ \$4500|battledore\ ticket\ benefit\ \$825|battledore\ ticket\ benefits\ \$825|battledore\ ticket\ benefit\ \$875|battledore\ ticket\ benefits\ \$875|battledore\ ticket\ benefit\ each\ quarter|battledore\ ticket\ benefits\ each\ quarter|battledore\ ticket\ benefit\ per\ quarter|battledore\ ticket\ benefits\ per\ quarter|battledore\ ticket\ benefit\ every\ semester|battledore\ ticket\ benefits\ every\ semester|battledore\ ticket\ benefit\ each\ semester|battledore\ ticket\ benefits\ each\ semester|battledore\ ticket\ benefit\ per\ semester|battledore\ ticket\ benefits\ per\ semester|battledore\ ticket\ benefit\ every\ trimester|battledore\ ticket\ benefits\ every\ trimester|battledore\ ticket\ benefit\^|battledore\ ticket\ benefits\^|battledore\ ticket\ benefit\#|battledore\ ticket\ benefits\#|battledore\ ticket\ benefit@|battledore\ ticket\ benefits@|•battledore\ ticket\ benefit|•battledore\ ticket\ benefits|\*\ battledore\ ticket\ benefit|\*\ battledore\ ticket\ benefits|>\ battledore\ ticket\ benefit|>\ battledore\ ticket\ benefits|—\ battledore\ ticket\ benefit|—\ battledore\ ticket\ benefits|–\ battledore\ ticket\ benefit|–\ battledore\ ticket\ benefits|enjoy\ battledore\ ticket\ benefit|enjoy\ battledore\ ticket\ benefits|enjoy\ battledore\ ticket\ benefit\ program|enjoy\ battledore\ ticket\ benefits\ program|get\ battledore\ ticket\ benefit|get\ battledore\ ticket\ benefits|get\ battledore\ ticket\ benefit\ program|get\ battledore\ ticket\ benefits\ program|receive\ battledore\ ticket\ benefit|receive\ battledore\ ticket\ benefits|receive\ battledore\ ticket\ benefit\ program|receive\ battledore\ ticket\ benefits\ program|offering\ battledore\ ticket\ benefit|offering\ battledore\ ticket\ benefits|offering\ battledore\ ticket\ benefit\ program|offering\ battledore\ ticket\ benefits\ program|providing\ battledore\ ticket\ benefit|providing\ battledore\ ticket\ benefits|providing\ battledore\ ticket\ benefit\ program|providing\ battledore\ ticket\ benefits\ program|featuring\ battledore\ ticket\ benefit|featuring\ battledore\ ticket\ benefits|featuring\ battledore\ ticket\ benefit\ program|featuring\ battledore\ ticket\ benefits\ program|battledore\ ticket\ benefit\ \&\ rewards|battledore\ ticket\ benefits\ \&\ rewards|battledore\ ticket\ benefit\ \+\ rewards|battledore\ ticket\ benefits\ \+\ rewards|battledore\ ticket\ benefit\ \&\ savings|battledore\ ticket\ benefits\ \&\ savings|battledore\ ticket\ benefit\ \+\ savings|battledore\ ticket\ benefits\ \+\ savings|battledore\ ticket\ benefit\ \&\ discounts|battledore\ ticket\ benefits\ \&\ discounts|battledore\ ticket\ benefit\ \+\ discounts|battledore\ ticket\ benefits\ \+\ discounts|‹battledore\ ticket\ benefit›|‹battledore\ ticket\ benefits›|„battledore\ ticket\ benefit“|„battledore\ ticket\ benefits“|〈battledore\ ticket\ benefit〉|〈battledore\ ticket\ benefits〉|​battledore\ ticket\ benefit|​battledore\ ticket\ benefits|battledore\ ticket\ benefit​|battledore\ ticket\ benefits​|⁠battledore\ ticket\ benefit|⁠battledore\ ticket\ benefits|battledore\ ticket\ benefit⁠|battledore\ ticket\ benefits⁠|﻿battledore\ ticket\ benefit|﻿battledore\ ticket\ benefits|battledore\ ticket\ benefit﻿|battledore\ ticket\ benefits﻿|great\ battledore\ ticket\ benefit|great\ battledore\ ticket\ benefits|great\ battledore\ ticket\ benefit\ program|discounted\ battledore\ ticket\ benefit|discounted\ battledore\ ticket\ benefits|discounted\ battledore\ ticket\ benefit\ program|employer\-paid\ battledore\ ticket\ benefit|employer\-paid\ battledore\ ticket\ benefits|employer\-paid\ battledore\ ticket\ benefit\ program|company\-paid\ battledore\ ticket\ benefit|company\-paid\ battledore\ ticket\ benefits|company\-paid\ battledore\ ticket\ benefit\ program|exclusive\ battledore\ ticket\ benefit|exclusive\ battledore\ ticket\ benefits|exclusive\ battledore\ ticket\ benefit\ program|premium\ battledore\ ticket\ benefit|premium\ battledore\ ticket\ benefits|premium\ battledore\ ticket\ benefit\ program|battledore\ ticket\ benefit\ after\ probation|battledore\ ticket\ benefits\ after\ probation|battledore\ ticket\ benefit\ for\ part\-time\ employees|battledore\ ticket\ benefits\ for\ part\-time\ employees|battledore\ ticket\ benefit\ for\ full\-time\ employees|battledore\ ticket\ benefits\ for\ full\-time\ employees|battledore\ ticket\ benefit\?\?|battledore\ ticket\ benefits\?\?|battledore\ ticket\ benefits!\?|battledore\ ticket\ benefit\ for\ customers|battledore\ ticket\ benefits\ for\ customers|battledore\ ticket\ benefit\ for\ clients|battledore\ ticket\ benefits\ for\ clients|battledore\ ticket\ benefits\ for\ members|battledore\ ticket\ benefit\ for\ subscribers|battledore\ ticket\ benefits\ for\ subscribers|battledore\ ticket\ benefit\ for\ patrons|battledore\ ticket\ benefits\ for\ patrons|battledore\ ticket\ benefit\ for\ shoppers|battledore\ ticket\ benefits\ for\ shoppers|battledore\ ticket\ benefit\ for\ buyers|battledore\ ticket\ benefits\ for\ buyers|battledore\ ticket\ benefit\ for\ users|battledore\ ticket\ benefits\ for\ users|battledore\ ticket\ benefit\ studio|battledore\ ticket\ benefits\ studio|battledore\ ticket\ benefit\ gymnasium|battledore\ ticket\ benefits\ gymnasium|battledore\ ticket\ benefit\ courtyard|battledore\ ticket\ benefits\ courtyard|battledore\ ticket\ benefit\ garden|battledore\ ticket\ benefits\ garden|battledore\ ticket\ benefit\ rooftop|battledore\ ticket\ benefits\ rooftop|battledore\ ticket\ benefit\ clubhouse|battledore\ ticket\ benefits\ clubhouse|battledore\ ticket\ benefit\ lodge|battledore\ ticket\ benefits\ lodge|battledore\ ticket\ benefit\ resort|battledore\ ticket\ benefits\ resort|battledore\ ticket\ benefit\ \$5000|battledore\ ticket\ benefits\ \$5000|battledore\ ticket\ benefit\ worth\ \$5000|battledore\ ticket\ benefits\ worth\ \$5000|battledore\ ticket\ benefit\ up\ to\ \$5000|battledore\ ticket\ benefits\ up\ to\ \$5000|battledore\ ticket\ benefit\ \$925|battledore\ ticket\ benefits\ \$925|battledore\ ticket\ benefit\ \$975|battledore\ ticket\ benefits\ \$975|battledore\ ticket\ benefit\ per\ annum|battledore\ ticket\ benefits\ per\ annum|battledore\ ticket\ benefit\ each\ trimester|battledore\ ticket\ benefits\ each\ trimester|battledore\ ticket\ benefit\ per\ trimester|battledore\ ticket\ benefits\ per\ trimester|battledore\ ticket\ benefit\ every\ academic\ year|battledore\ ticket\ benefits\ every\ academic\ year|battledore\ ticket\ benefit\ each\ academic\ year|battledore\ ticket\ benefits\ each\ academic\ year|claim\ battledore\ ticket\ benefit|claim\ battledore\ ticket\ benefits|redeem\ battledore\ ticket\ benefit|redeem\ battledore\ ticket\ benefits|unlock\ battledore\ ticket\ benefit|unlock\ battledore\ ticket\ benefits|access\ battledore\ ticket\ benefit|access\ battledore\ ticket\ benefits|explore\ battledore\ ticket\ benefit|explore\ battledore\ ticket\ benefits|discover\ battledore\ ticket\ benefit|discover\ battledore\ ticket\ benefits|battledore\ ticket\ benefit\ \&\ bonuses|battledore\ ticket\ benefits\ \&\ bonuses|battledore\ ticket\ benefit\ \+\ bonuses|battledore\ ticket\ benefits\ \+\ bonuses|battledore\ ticket\ benefit\ \&\ offers|battledore\ ticket\ benefits\ \&\ offers|battledore\ ticket\ benefit\ \+\ offers|battledore\ ticket\ benefits\ \+\ offers|battledore\ ticket\ benefit\ \&\ deals|battledore\ ticket\ benefits\ \&\ deals|battledore\ ticket\ benefit\ \+\ deals|battledore\ ticket\ benefits\ \+\ deals|《battledore\ ticket\ benefit》|《battledore\ ticket\ benefits》|「battledore\ ticket\ benefit」|「battledore\ ticket\ benefits」|【battledore\ ticket\ benefit】|【battledore\ ticket\ benefits】|battledore\ ticket\ benefit%|battledore\ ticket\ benefits%|amazing\ battledore\ ticket\ benefit|amazing\ battledore\ ticket\ benefits|amazing\ battledore\ ticket\ benefit\ program|wonderful\ battledore\ ticket\ benefit|wonderful\ battledore\ ticket\ benefits|wonderful\ battledore\ ticket\ benefit\ program|outstanding\ battledore\ ticket\ benefit|outstanding\ battledore\ ticket\ benefits|outstanding\ battledore\ ticket\ benefit\ program|exceptional\ battledore\ ticket\ benefit|exceptional\ battledore\ ticket\ benefits|exceptional\ battledore\ ticket\ benefit\ program|special\ battledore\ ticket\ benefit|special\ battledore\ ticket\ benefits|special\ battledore\ ticket\ benefit\ program|unique\ battledore\ ticket\ benefit|unique\ battledore\ ticket\ benefits|unique\ battledore\ ticket\ benefit\ program|\$200\ battledore\ ticket\ benefit|\$200\ battledore\ ticket\ benefits|\$500\ battledore\ ticket\ benefit|\$500\ battledore\ ticket\ benefits|battledore\ ticket\ benefit\ up\ to\ \$500|battledore\ ticket\ benefits\ up\ to\ \$500|battledore\ ticket\ benefit\ on\ fridays|battledore\ ticket\ benefits\ on\ fridays|battledore\ ticket\ benefit\ on\ weekends|battledore\ ticket\ benefits\ on\ weekends|battledore\ ticket\ benefit\ every\ friday|battledore\ ticket\ benefit\ each\ friday|battledore\ ticket\ benefit\ for\ athletes|battledore\ ticket\ benefits\ for\ athletes|battledore\ ticket\ benefit\ for\ players|battledore\ ticket\ benefits\ for\ players|battledore\ ticket\ benefit\ for\ coaches|battledore\ ticket\ benefits\ for\ coaches|battledore\ ticket\ benefit\ for\ referees|battledore\ ticket\ benefits\ for\ referees|battledore\ ticket\ benefit\ for\ spectators|battledore\ ticket\ benefits\ for\ spectators|battledore\ ticket\ benefit\ for\ fans|battledore\ ticket\ benefits\ for\ fans|battledore\ ticket\ benefit\ for\ supporters|battledore\ ticket\ benefits\ for\ supporters|battledore\ ticket\ benefit\ field|battledore\ ticket\ benefits\ field|battledore\ ticket\ benefit\ court|battledore\ ticket\ benefits\ court|battledore\ ticket\ benefit\ pitch|battledore\ ticket\ benefits\ pitch|battledore\ ticket\ benefit\ rink|battledore\ ticket\ benefits\ rink|battledore\ ticket\ benefit\ pool|battledore\ ticket\ benefits\ pool|battledore\ ticket\ benefit\ track|battledore\ ticket\ benefits\ track|battledore\ ticket\ benefit\ trail|battledore\ ticket\ benefits\ trail|battledore\ ticket\ benefit\ beach|battledore\ ticket\ benefits\ beach|battledore\ ticket\ benefit\ \$5500|battledore\ ticket\ benefits\ \$5500|battledore\ ticket\ benefit\ worth\ \$5500|battledore\ ticket\ benefits\ worth\ \$5500|battledore\ ticket\ benefit\ up\ to\ \$5500|battledore\ ticket\ benefits\ up\ to\ \$5500|battledore\ ticket\ benefit\ \$1025|battledore\ ticket\ benefits\ \$1025|battledore\ ticket\ benefit\ \$1075|battledore\ ticket\ benefits\ \$1075|battledore\ ticket\ benefit\ each\ season|battledore\ ticket\ benefits\ each\ season|battledore\ ticket\ benefit\ per\ season|battledore\ ticket\ benefits\ per\ season|battledore\ ticket\ benefit\ every\ term|battledore\ ticket\ benefits\ every\ term|battledore\ ticket\ benefit\ each\ term|battledore\ ticket\ benefits\ each\ term|battledore\ ticket\ benefit\ per\ term|battledore\ ticket\ benefits\ per\ term|join\ battledore\ ticket\ benefit|join\ battledore\ ticket\ benefits|try\ battledore\ ticket\ benefit|try\ battledore\ ticket\ benefits|book\ battledore\ ticket\ benefit|book\ battledore\ ticket\ benefits|reserve\ battledore\ ticket\ benefit|reserve\ battledore\ ticket\ benefits|schedule\ battledore\ ticket\ benefit|schedule\ battledore\ ticket\ benefits|attend\ battledore\ ticket\ benefit|attend\ battledore\ ticket\ benefits|battledore\ ticket\ benefit\ \&\ prizes|battledore\ ticket\ benefits\ \&\ prizes|battledore\ ticket\ benefit\ \+\ prizes|battledore\ ticket\ benefits\ \+\ prizes|battledore\ ticket\ benefit\ \&\ gifts|battledore\ ticket\ benefits\ \&\ gifts|battledore\ ticket\ benefit\ \+\ gifts|battledore\ ticket\ benefits\ \+\ gifts|battledore\ ticket\ benefit\ \&\ treats|battledore\ ticket\ benefits\ \&\ treats|battledore\ ticket\ benefit\ \+\ treats|battledore\ ticket\ benefits\ \+\ treats|〔battledore\ ticket\ benefit〕|〔battledore\ ticket\ benefits〕|『battledore\ ticket\ benefit』|『battledore\ ticket\ benefits』|battledore\ ticket\ benefit_|battledore\ ticket\ benefits_|battledore\ ticket\ benefit>|battledore\ ticket\ benefits>|our\ weekly\ battledore\ ticket\ benefit|our\ weekly\ battledore\ ticket\ benefits|our\ monthly\ battledore\ ticket\ benefit|our\ monthly\ battledore\ ticket\ benefits|battledore\ ticket\ benefits\ of\ \$75|weekly\ battledore\ ticket\ benefits\ package|battledore\ ticket\ benefit\ for\ casual\ staff|battledore\ ticket\ benefits\ for\ casual\ staff|battledore\ ticket\ benefit\ for\ agency\ staff|battledore\ ticket\ benefits\ for\ agency\ staff|battledore\ ticket\ benefit\ for\ associates|battledore\ ticket\ benefits\ for\ associates|battledore\ ticket\ benefit\ for\ consultants|battledore\ ticket\ benefits\ for\ consultants|battledore\ ticket\ benefit\ for\ bar\ staff|battledore\ ticket\ benefits\ for\ bar\ staff|battledore\ ticket\ benefit\ for\ leadership|battledore\ ticket\ benefits\ for\ leadership|battledore\ ticket\ benefit\ for\ supervisors|battledore\ ticket\ benefits\ for\ supervisors|battledore\ ticket\ benefit\ of\ 200\ dollars|battledore\ ticket\ benefits\ of\ 200\ dollars|battledore\ ticket\ benefit\ for\ employees\ only|battledore\ ticket\ benefits\ for\ employees\ only|battledore\ ticket\ benefit\ up\ to\ \$50|battledore\ ticket\ benefits\ up\ to\ \$50|battledore\ ticket\ benefit\ \$50|battledore\ ticket\ benefits\ \$50|battledore\ ticket\ benefit\ \-\ free|battledore\ ticket\ benefits\ \-\ free|battledore\ ticket\ benefit\ starting\ now|battledore\ ticket\ benefits\ starting\ now|unlimited\ battledore\ ticket\ benefit|unlimited\ battledore\ ticket\ benefits|unlimited\ battledore\ ticket\ benefit\ program|full\ battledore\ ticket\ benefit|full\ battledore\ ticket\ benefits|full\ battledore\ ticket\ benefit\ program|comprehensive\ battledore\ ticket\ benefit|comprehensive\ battledore\ ticket\ benefits|comprehensive\ battledore\ ticket\ benefit\ program|onsite\ battledore\ ticket\ benefit|onsite\ battledore\ ticket\ benefits|onsite\ battledore\ ticket\ benefit\ program|on\-site\ battledore\ ticket\ benefit|on\-site\ battledore\ ticket\ benefits|on\-site\ battledore\ ticket\ benefit\ program|battledore\ ticket\ benefit\ programme|battledore\ ticket\ benefits\ programme|battledore\ ticket\ benefit\ programmes|battledore\ ticket\ benefit\ \(annual\)|battledore\ ticket\ benefits\ \(annual\)|battledore\ ticket\ benefit\ covered|battledore\ ticket\ benefits\ covered|battledore\ ticket\ benefit\ upon\ joining|battledore\ ticket\ benefits\ upon\ joining|battledore\ ticket\ benefit\ on\ joining|battledore\ ticket\ benefit\ when\ you\ join|battledore\ ticket\ benefit\ program:|battledore\ ticket\ benefit\ program\?|battledore\ ticket\ benefits\ program:|\*\*battledore\ ticket\ benefit\ program\*\*|\*battledore\ ticket\ benefit\ program\*|battledore\ ticket\ benefit\ deals|battledore\ ticket\ benefit\ offers|battledore\ ticket\ benefits\ deals|battledore\ ticket\ benefits\ offers|battledore\ ticket\ benefit\ included\?|battledore\ ticket\ benefits\ included\?|battledore\ ticket\ benefit\ guaranteed|battledore\ ticket\ benefits\ guaranteed|battledore\ ticket\ benefit\ on\ us|battledore\ ticket\ benefits\ on\ us|battledore\ ticket\ benefit\ too|battledore\ ticket\ benefits\ too|battledore\ ticket\ benefit\ in\ pay|battledore\ ticket\ benefits\ in\ pay|battledore\ ticket\ benefit\ \(level\ 2\)|battledore\ ticket\ benefits\ \(level\ 2\)|battledore\ ticket\ benefit\ level\ 2|battledore\ ticket\ benefits\ level\ 2|battledore\ ticket\ benefit\ \(level\ 3\)|battledore\ ticket\ benefit\ level\ 3|battledore\ ticket\ benefit\ \(optional\)|battledore\ ticket\ benefits\ \(optional\)|battledore\ ticket\ benefit\ \(voluntary\)|battledore\ ticket\ benefits\ \(voluntary\)|battledore\ ticket\ benefit\ \(elective\)|battledore\ ticket\ benefits\ \(elective\)|battledore\ ticket\ benefit\ \(extra\)|battledore\ ticket\ benefits\ \(extra\)|battledore\ ticket\ benefit\ \(bonus\)|battledore\ ticket\ benefits\ \(bonus\)|battledore\ ticket\ benefit\ \(additional\)|battledore\ ticket\ benefits\ \(additional\)|battledore\ ticket\ benefit\ \(available\)|battledore\ ticket\ benefits\ \(available\)|battledore\ ticket\ benefit\ \(offered\)|battledore\ ticket\ benefits\ \(offered\)|battledore\ ticket\ benefit\ \(provided\)|battledore\ ticket\ benefits\ \(provided\)|battledore\ ticket\ benefit\ \(complimentary\)|battledore\ ticket\ benefits\ \(complimentary\)|battledore\ ticket\ benefit\ \(free\ of\ charge\)|battledore\ ticket\ benefits\ \(free\ of\ charge\)|battledore\ ticket\ benefit\ \(at\ no\ cost\)|battledore\ ticket\ benefits\ \(at\ no\ cost\)|battledore\ ticket\ benefit\ \(where\ applicable\)|battledore\ ticket\ benefits\ \(where\ applicable\)|battledore\ ticket\ benefit\ \(subject\ to\ availability\)|battledore\ ticket\ benefits\ \(subject\ to\ availability\)|battledore\ ticket\ benefit\ \(terms\ apply\)|battledore\ ticket\ benefits\ \(terms\ apply\)|battledore\ ticket\ benefit\ optional|battledore\ ticket\ benefits\ optional|optional\ battledore\ ticket\ benefit|optional\ battledore\ ticket\ benefits|battledore\ ticket\ optional\ benefit|battledore\ ticket\ optional\ benefits|battledore\ ticket\ benefit\ as\ an\ extra|battledore\ ticket\ benefits\ as\ an\ extra|battledore\ ticket\ benefit\ as\ a\ bonus|battledore\ ticket\ benefits\ as\ a\ bonus|battledore\ ticket\ benefit\ where\ applicable|battledore\ ticket\ benefits\ where\ applicable|battledore\ ticket\ benefit\ subject\ to\ availability|battledore\ ticket\ benefits\ subject\ to\ availability|battledore\ ticket\ benefit\ terms\ apply|battledore\ ticket\ benefits\ terms\ apply|battledore\ ticket\ benefit\ at\ no\ extra\ cost|battledore\ ticket\ benefits\ at\ no\ extra\ cost|battledore\ ticket\ benefit\ free\ of\ charge|battledore\ ticket\ benefits\ free\ of\ charge|battledore\ ticket\ benefit\ at\ no\ charge|battledore\ ticket\ benefits\ at\ no\ charge|battledore\ ticket\ benefit\ as\ part\ of\ compensation|battledore\ ticket\ benefits\ as\ part\ of\ compensation|battledore\ ticket\ benefit\ available\ now|battledore\ ticket\ benefits\ available\ now|battledore\ ticket\ benefit\ to\ employees|battledore\ ticket\ benefits\ to\ employees|battledore\ ticket\ benefit\ offering|battledore\ ticket\ benefits\ offering|battledore\ ticket\ benefit\ as\ well|battledore\ ticket\ benefits\ as\ well|battledore\ ticket\ benefit\ daily|battledore\ ticket\ benefits\ daily|battledore\ ticket\ benefit\ at\ work|battledore\ ticket\ benefits\ at\ work|battledore\ ticket\ benefit\ on\ site|battledore\ ticket\ benefits\ on\ site|battledore\ ticket\ benefit\ program\ at\ work|battledore\ ticket\ benefit\ program\ on\ site|battledore\ ticket\ benefit—included|battledore\ ticket\ benefits—included|battledore\ ticket\ benefit\ \&\ program|battledore\ ticket\ benefits\ \&\ program|battledore\ ticket\ benefit\ \(no\ cost\)|battledore\ ticket\ benefits\ \(no\ cost\)|battledore\ ticket\ benefit\ for\ the\ season|battledore\ ticket\ benefits\ for\ the\ season|battledore\ ticket\ benefit\ annual|battledore\ ticket\ benefits\ annual|eligible\ for\ battledore\ ticket\ benefit|eligible\ for\ battledore\ ticket\ benefits|battledore\ ticket\ benefit\ eligible|battledore\ ticket\ benefits\ eligible|free\ battledore\ ticket\ benefit\ \(optional\)|free\ battledore\ ticket\ benefits\ \(optional\)|battledore\ ticket\ benefit\ \(perk\)|battledore\ ticket\ benefits\ \(perk\)|battledore\ ticket\ benefit\ \(yearly\)|battledore\ ticket\ benefits\ \(yearly\)|battledore\ ticket\ benefit\ \(seasonal\)|battledore\ ticket\ benefits\ \(seasonal\)|battledore\ ticket\ benefit\ \(unlimited\)|battledore\ ticket\ benefits\ \(unlimited\)|battledore\ ticket\ benefit\ \(for\ all\)|battledore\ ticket\ benefits\ \(for\ all\)|battledore\ ticket\ benefit\ \(season\)|battledore\ ticket\ benefits\ \(season\)|battledore\ ticket\ benefit\ for\ cousin|battledore\ ticket\ benefits\ for\ cousin|battledore\ ticket\ benefit\ for\ son|battledore\ ticket\ benefits\ for\ son|battledore\ ticket\ benefit\ for\ daughter|battledore\ ticket\ benefits\ for\ daughter|battledore\ ticket\ benefit\ for\ brother|battledore\ ticket\ benefits\ for\ brother|battledore\ ticket\ benefit\ for\ sister|battledore\ ticket\ benefits\ for\ sister|battledore\ ticket\ benefit\ for\ husband|battledore\ ticket\ benefits\ for\ husband|battledore\ ticket\ benefit\ for\ wife|battledore\ ticket\ benefits\ for\ wife|battledore\ ticket\ benefit\ for\ niece|battledore\ ticket\ benefits\ for\ niece|battledore\ ticket\ benefit\ for\ nephew|battledore\ ticket\ benefits\ for\ nephew|battledore\ ticket\ benefit\ for\ uncle|battledore\ ticket\ benefits\ for\ uncle|battledore\ ticket\ benefit\ for\ aunt|battledore\ ticket\ benefits\ for\ aunt|battledore\ ticket\ benefit\ for\ grandchild|battledore\ ticket\ benefits\ for\ grandchild|battledore\ ticket\ benefit\ for\ sibling|battledore\ ticket\ benefits\ for\ sibling|battledore\ ticket\ benefit\ for\ parent|battledore\ ticket\ benefits\ for\ parent|battledore\ ticket\ benefit\ for\ mother|battledore\ ticket\ benefits\ for\ mother|battledore\ ticket\ benefit\ for\ father|battledore\ ticket\ benefits\ for\ father|battledore\ ticket\ benefit\ for\ child|battledore\ ticket\ benefits\ for\ child|battledore\ ticket\ benefit\ for\ spouse|battledore\ ticket\ benefits\ for\ spouse|battledore\ ticket\ benefit\ for\ partner|battledore\ ticket\ benefits\ for\ partner|battledore\ ticket\ benefit\ for\ dependent|battledore\ ticket\ benefits\ for\ dependent|battledore\ ticket\ benefit\ for\ retiree|battledore\ ticket\ benefits\ for\ retiree|battledore\ ticket\ benefit\ for\ veteran|battledore\ ticket\ benefits\ for\ veteran|battledore\ ticket\ benefit\ for\ senior|battledore\ ticket\ benefits\ for\ senior|battledore\ ticket\ benefit\ for\ grandparent|battledore\ ticket\ benefits\ for\ grandparent|battledore\ ticket\ benefit\ for\ toddler|battledore\ ticket\ benefits\ for\ toddler|battledore\ ticket\ benefit\ for\ infant|battledore\ ticket\ benefits\ for\ infant|battledore\ ticket\ benefit\ for\ baby|battledore\ ticket\ benefits\ for\ baby|battledore\ ticket\ benefit\ for\ teen|battledore\ ticket\ benefits\ for\ teen|battledore\ ticket\ benefit\ for\ teenager|battledore\ ticket\ benefits\ for\ teenager|battledore\ ticket\ benefit\ for\ adult|battledore\ ticket\ benefits\ for\ adult|battledore\ ticket\ benefit\ for\ woman|battledore\ ticket\ benefits\ for\ woman|battledore\ ticket\ benefit\ for\ man|battledore\ ticket\ benefits\ for\ man|battledore\ ticket\ benefit\ for\ girl|battledore\ ticket\ benefits\ for\ girl|battledore\ ticket\ benefit\ for\ boy|battledore\ ticket\ benefits\ for\ boy|battledore\ ticket\ benefit\ for\ your\ family|battledore\ ticket\ benefits\ for\ your\ family|battledore\ ticket\ benefit\ for\ family|battledore\ ticket\ benefits\ for\ family|battledore\ ticket\ benefit\ for\ your\ friends|battledore\ ticket\ benefits\ for\ your\ friends|battledore\ ticket\ benefit\ program\ included|battledore\ ticket\ benefits\ program\ included|battledore\ ticket\ benefit\ package\ included|battledore\ ticket\ benefits\ package\ included|battledore\ ticket\ benefit\ plan\ included|battledore\ ticket\ benefits\ plan\ included|battledore\ ticket\ benefit\ for\ coworkers|battledore\ ticket\ benefits\ for\ coworkers|battledore\ ticket\ benefit\ for\ co\-workers|battledore\ ticket\ benefits\ for\ co\-workers|battledore\ ticket\ benefit\ for\ coworker|battledore\ ticket\ benefits\ for\ coworker|battledore\ ticket\ benefit\ tomorrow|battledore\ ticket\ benefits\ tomorrow|battledore\ ticket\ benefit\ forever|battledore\ ticket\ benefits\ forever|battledore\ ticket\ benefit\ plus|battledore\ ticket\ benefits\ plus|battledore\ ticket\ benefit\ tonight|battledore\ ticket\ benefits\ tonight|battledore\ ticket\ benefit\ always|battledore\ ticket\ benefits\ always|battledore\ ticket\ benefit\ gym|battledore\ ticket\ benefits\ gym|battledore\ ticket\ benefit\ \(gym\)|battledore\ ticket\ benefits\ \(gym\)|battledore\ ticket\ benefit\ for\ friend|battledore\ ticket\ benefits\ for\ friend|battledore\ ticket\ benefit\ for\ friends|battledore\ ticket\ benefits\ for\ friends|battledore\ ticket\ benefit\ for\ grandma|battledore\ ticket\ benefits\ for\ grandma|battledore\ ticket\ benefit\ for\ grandpa|battledore\ ticket\ benefits\ for\ grandpa|battledore\ ticket\ benefit\ for\ roommate|battledore\ ticket\ benefits\ for\ roommate|battledore\ ticket\ benefit\ for\ boyfriend|battledore\ ticket\ benefits\ for\ boyfriend|battledore\ ticket\ benefit\ for\ girlfriend|battledore\ ticket\ benefits\ for\ girlfriend|battledore\ ticket\ benefit\ of\ \$650|battledore\ ticket\ benefits\ of\ \$650|battledore\ ticket\ benefit\ worth\ \$650|battledore\ ticket\ benefits\ worth\ \$650|battledore\ ticket\ benefit\ up\ to\ \$650|battledore\ ticket\ benefits\ up\ to\ \$650|battledore\ ticket\ benefit\ \$650|battledore\ ticket\ benefits\ \$650|battledore\ ticket\ benefit\ of\ \$750|battledore\ ticket\ benefits\ of\ \$750|battledore\ ticket\ benefit\ worth\ \$750|battledore\ ticket\ benefits\ worth\ \$750|battledore\ ticket\ benefit\ up\ to\ \$750|battledore\ ticket\ benefits\ up\ to\ \$750|battledore\ ticket\ benefit\ \$750|battledore\ ticket\ benefits\ \$750|battledore\ ticket\ benefit\ of\ \$850|battledore\ ticket\ benefits\ of\ \$850|battledore\ ticket\ benefit\ worth\ \$850|battledore\ ticket\ benefits\ worth\ \$850|battledore\ ticket\ benefit\ up\ to\ \$850|battledore\ ticket\ benefits\ up\ to\ \$850|battledore\ ticket\ benefit\ \$850|battledore\ ticket\ benefits\ \$850|battledore\ ticket\ benefit\ \(pool\)|battledore\ ticket\ benefits\ \(pool\)|battledore\ ticket\ benefit\ \(court\)|battledore\ ticket\ benefits\ \(court\)|battledore\ ticket\ benefit\ \(field\)|battledore\ ticket\ benefits\ \(field\)|battledore\ ticket\ benefit\ \(track\)|battledore\ ticket\ benefits\ \(track\)|battledore\ ticket\ benefit\ \(rink\)|battledore\ ticket\ benefits\ \(rink\)|battledore\ ticket\ benefit\ \(studio\)|battledore\ ticket\ benefits\ \(studio\)|battledore\ ticket\ benefit"|battledore\ ticket\ benefits"|battledore\ ticket\ benefit'|battledore\ ticket\ benefits'|battledore\ ticket\ benefit\]|battledore\ ticket\ benefits\]|battledore\ ticket\ benefit\}|battledore\ ticket\ benefits\}|battledore\ ticket\ benefit”|battledore\ ticket\ benefits”|battledore\ ticket\ benefit’|battledore\ ticket\ benefits’|battledore\ ticket\ benefit»|battledore\ ticket\ benefits»|employer\ battledore\ ticket\ benefit|employer\ battledore\ ticket\ benefits|battledore\ ticket\ benefit\ paid|battledore\ ticket\ benefits\ paid|battledore\ ticket\ benefit\ quarterly|battledore\ ticket\ benefits\ quarterly|battledore\ ticket\ benefit\ 2x\ a\ month|battledore\ ticket\ benefits\ 2x\ a\ month|battledore\ ticket\ benefit\ 2x\ per\ month|battledore\ ticket\ benefits\ 2x\ per\ month|battledore\ ticket\ benefit\ 2x\ monthly|battledore\ ticket\ benefits\ 2x\ monthly|\-\ battledore\ ticket\ benefit|\-\ battledore\ ticket\ benefits|•\ battledore\ ticket\ benefit|•\ battledore\ ticket\ benefits|·\ battledore\ ticket\ benefit|·\ battledore\ ticket\ benefits|battledore\ ticket\ benefit\ —|battledore\ ticket\ benefits\ —|battledore\ ticket\ benefit\ •|battledore\ ticket\ benefits\ •|battledore\ ticket\ benefit\ \(sauna\)|battledore\ ticket\ benefits\ \(sauna\)|battledore\ ticket\ benefit\ \(spa\)|battledore\ ticket\ benefits\ \(spa\)|battledore\ ticket\ benefit\ sauna|battledore\ ticket\ benefits\ sauna|battledore\ ticket\ benefit\ spa|battledore\ ticket\ benefits\ spa|battledore\ ticket\ benefit\ for\ pets|battledore\ ticket\ benefits\ for\ pets|battledore\ ticket\ benefit\ for\ pet|battledore\ ticket\ benefits\ for\ pet|battledore\ ticket\ benefit\ plus\ perks|battledore\ ticket\ benefits\ plus\ perks|battledore\ ticket\ benefit\ plus\ benefits|battledore\ ticket\ benefits\ plus\ benefits|battledore\ ticket\ benefit\ plus\ extras|battledore\ ticket\ benefits\ plus\ extras|battledore\ ticket\ benefit\ plus\ rewards|battledore\ ticket\ benefits\ plus\ rewards|battledore\ ticket\ benefit\ plus\ bonuses|battledore\ ticket\ benefits\ plus\ bonuses|battledore\ ticket\ benefit\ of\ \$450|battledore\ ticket\ benefits\ of\ \$450|battledore\ ticket\ benefit\ worth\ \$450|battledore\ ticket\ benefits\ worth\ \$450|battledore\ ticket\ benefit\ up\ to\ \$450|battledore\ ticket\ benefits\ up\ to\ \$450|battledore\ ticket\ benefit\ \$450|battledore\ ticket\ benefits\ \$450|battledore\ ticket\ benefit\ of\ \$550|battledore\ ticket\ benefits\ of\ \$550|battledore\ ticket\ benefit\ worth\ \$550|battledore\ ticket\ benefits\ worth\ \$550|battledore\ ticket\ benefit\ up\ to\ \$550|battledore\ ticket\ benefits\ up\ to\ \$550|battledore\ ticket\ benefit\ \$550|battledore\ ticket\ benefits\ \$550)[.!)]?$/.test(x));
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
