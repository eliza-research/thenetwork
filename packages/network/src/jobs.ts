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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:wallball\ pass\ benefit|wallball\ pass\ benefit\ program|wallball\ pass\ provided\ benefit|wallball\ pass\ allowance\ benefit|wallball\ pass\ stipend\ benefit|wallball\ pass\ coverage\ benefit|wallball\ pass\ perk\ benefit\ program|wallball\ pass\ access\ benefit\ program|wallball\ pass\ benefit\ provided|employee\ wallball\ pass\ benefit|wallball\ pass\ benefit\ program\ provided|wallball\ pass\ benefits|wallball\ pass\ benefit\ included|wallball\ pass\ benefit\ package|includes\ wallball\ pass\ benefit|free\ wallball\ pass\ benefit|wallball\ pass\ benefit\-program|wallball\-pass\ benefit\-program|wallball\ pass\ benefit\ plan|wallball\ pass\ benefit\ offered|wallball\ pass\ benefits\ program|wallball\ pass\-benefit|wallball\-pass\ benefit|wallball\-pass\-benefit|wallball\ pass\-benefit\ program|wallball\ pass\ benefits\ package|employee\ wallball\ pass\ benefits|wallball\ pass\ benefits\ included|wallball\-pass\ benefits|wallball\ pass\ benefits\ plan|wallball\ pass\ benefits\ offered|includes\ wallball\ pass\ benefits|free\ wallball\ pass\ benefits|a\ wallball\ pass\ benefit|the\ wallball\ pass\ benefit|\(wallball\ pass\ benefit\)|wallball\ pass\ benefit\?|wallball\ pass\ benefit:|wallball\ pass\ benefits\ program\ provided|wallball–pass\ benefit|a\ wallball\ pass\ benefits|the\ wallball\ pass\ benefits|free\ wallball\ pass\ benefits\ program|includes\ wallball\ pass\ benefit\ program|free\ wallball\ pass\ benefit\ program|wallball\ pass\ benefit\ available|wallball\ pass\ benefits\ available|employee\ wallball\ pass\ benefits\ program|our\ wallball\ pass\ benefit|with\ wallball\ pass\ benefit|wallball\ pass–benefit|wallball\ pass\ benefit\ for\ employees|wallball\ pass\ benefits\ for\ employees|wallball\ pass\ benefit\ for\ all\ employees|wallball\ pass\ benefits\ for\ all\ employees|wallball\ pass\ benefit\ for\ staff|wallball\ pass\ benefits\ for\ staff|wallball\ pass\ benefit\ for\ all\ staff|wallball\ pass\ benefits\ for\ all\ staff|wallball—pass\ benefit|wallball\ pass—benefit|wallball—pass\ benefits|wallball\ pass—benefits|wallball–pass\ benefits|wallball\ pass–benefits|wallball\ pass\-benefits|wallball\-pass\-benefits|wallball\ pass\-benefits\ program|wallball\-pass\ benefits\ program|wallball\-pass\ benefit\ program|wallball\-pass\ benefit\ plan|wallball\-pass\ benefits\ plan|wallball\ pass\ benefit\ programs|wallball\ pass\ benefits\ programs|wallball\ pass\ benefits\-program|wallball–pass\ benefit\ program|wallball—pass\ benefit\ program|a\ wallball\ pass\ benefit\ program|the\ wallball\ pass\ benefit\ program|a\ wallball\ pass\ benefits\ program|wallball–pass–benefit|wallball–pass–benefits|wallball—pass—benefit|wallball\ pass\ benefit\ for\ team|wallball\ pass\ benefits\ for\ team|wallball\ pass\ benefit\ for\ the\ team|wallball\ pass\ benefits\ for\ the\ team|including\ wallball\ pass\ benefit|including\ wallball\ pass\ benefits|includes\ a\ wallball\ pass\ benefit|includes\ the\ wallball\ pass\ benefit|including\ a\ wallball\ pass\ benefit|including\ the\ wallball\ pass\ benefit|your\ wallball\ pass\ benefit|wallball\ pass\ benefit\ packages|wallball\ pass\ benefit\ plans|wallball\ pass\ benefits\ packages|wallball\ pass\ benefits\ plans|wallball\ pass\ benefit\ for\ everyone|wallball\ pass\ benefits\ for\ everyone|wallball\ pass\ benefit\ for\ members|wallball\ pass\ benefit\ for\ workers|wallball—pass—benefits|wallball\ pass\ benefit\ for\ team\ members|wallball\ pass\ benefits\ for\ team\ members|wallball\ pass\ benefit\ for\ colleagues|wallball\ pass\ benefits\ for\ colleagues|wallball\ pass\ benefit\ for\ teammates|wallball\ pass\ benefits\ for\ teammates|wallball\ pass\ benefits\ for\ workers|wallball\ pass\ benefit\ for\ all\ workers|wallball\ pass\ benefit\ for\ personnel|wallball\ pass\ benefits\ for\ personnel|wallball\ pass\ benefits\ for\ all\ workers|wallball\ pass\ benefit\ for\ all\ colleagues|wallball\ pass\ benefit\ for\ all\ teammates|wallball\ pass\ benefits\ for\ all\ teammates|wallball\ pass\ benefit\ for\ all\ personnel|wallball\ pass\ benefits\ for\ all\ personnel|wallball\ pass\ benefits\ for\ all\ members|wallball\ pass\ benefit\ for\ all\ members|wallball\ pass\ benefit\ program\ for\ employees|wallball\ pass\ benefits\ program\ for\ employees|wallball\ pass\ benefit\ plan\ for\ staff|wallball\ pass\ benefits\ plan\ for\ staff|wallball\ pass\ benefit\ program\ for\ staff|wallball\ pass\ benefit\ plan\ for\ employees|wallball\ pass\ benefits\ program\ for\ staff|wallball\ pass\ benefits\ plan\ for\ employees|wallball\ pass\ benefit\ for\ our\ staff|wallball\ pass\ benefits\ for\ our\ staff|wallball\ pass\ benefit\ for\ our\ team|wallball\ pass\ benefits\ for\ our\ team|wallball\ pass\ benefit\ for\ our\ employees|employee\ wallball\ pass\ benefit\ program|employee\ wallball\ pass\ benefit\ plan|employees\ wallball\ pass\ benefit\ program|staff\ wallball\ pass\ benefit\ program|monthly\ wallball\ pass\ benefit|monthly\ wallball\ pass\ benefits|monthly\ wallball\ pass\ benefit\ program|monthly\ wallball\ pass\ benefits\ program|monthly\ wallball\ pass\ benefit\ plan|monthly\ wallball\ pass\ benefits\ plan|free\ wallball\ pass\ benefit\ plan|free\ wallball\ pass\ benefits\ plan|wallball\ pass\ benefit\ plan\ provided|wallball\ pass\ benefits\ plan\ provided|wallball\ pass\ benefit\ package\ provided|our\ wallball\ pass\ benefits|wallball\-pass\ benefit\ for\ staff|wallball\-pass\ benefits\ for\ staff|wallball\-pass\ benefit\ for\ employees|wallball\-pass\ benefit\ for\ team|wallball\-pass\ benefit\ for\ all\ employees|wallball\-pass\ benefit\ for\ all\ staff|wallball\ pass\ benefit\ for\ contractors|wallball\ pass\ benefits\ for\ contractors|wallball\ pass\ benefit\ scheme|wallball\ pass\ benefits\ scheme|a\ wallball\-pass\-benefit|a\ wallball\-pass\ benefit|a\ wallball\ pass\-benefit|the\ wallball\-pass\-benefit|the\ wallball\-pass\ benefits|the\ wallball\ pass\-benefits|the\ wallball\-pass\-benefits|wallball\-pass\ benefits\ programs|wallball\-pass\-benefits\ programs|wallball\ pass\-benefits\ programs|annual\ wallball\ pass\ benefit|annual\ wallball\ pass\ benefits|annual\ wallball\ pass\ benefit\ program|annual\ wallball\ pass\ benefit\ plan|wallball\ pass\ benefit\ for\ interns|wallball\ pass\ benefits\ for\ interns|wallball\ pass\ benefit\ program\ for\ interns|generous\ wallball\ pass\ benefit|generous\ wallball\ pass\ benefits|wallball\ pass\ benefit\ for\ you|wallball\ pass\ benefits\ for\ you|with\ a\ wallball\ pass\ benefit|with\ a\ wallball\ pass\ benefits|wallball\ pass\ benefit\ program\ for\ team|wallball\ pass\ benefits\ program\ for\ team|wallball\ pass\ benefit\ plan\ for\ team|wallball\ pass\ benefits\ plan\ for\ team|wallball\ pass\ benefit\ program\ for\ the\ team|wallball\ pass\ benefit\ plan\ for\ the\ team|wallball\ pass\ benefit\ program\ for\ our\ team|wallball\ pass\ benefit\ plan\ for\ our\ team|wallball\ pass\ benefit\ package\ for\ team|wallball\ pass\ benefits\ package\ for\ team|wallball\ pass\ benefit\ programs\ for\ team|wallball\ pass\ benefit\ plans\ for\ team|wallball\ pass\ benefit\ for\ new\ hires|wallball\ pass\ benefits\ for\ new\ hires|wallball\ pass\ benefit\ program\ for\ new\ hires|quarterly\ wallball\ pass\ benefit|quarterly\ wallball\ pass\ benefits|quarterly\ wallball\ pass\ benefit\ program|quarterly\ wallball\ pass\ benefit\ plan|wallball\ passs\ benefit|wallball\ passs\ benefits|wallball\ pass\ benefit\ monthly|wallball\ pass\ benefits\ monthly|wellness\ wallball\ pass\ benefit|wallball\ pass\ benefit\.\.\.|wallball\ pass\ benefit\ program\ for\ all\ employees|wallball\ pass\ benefit\ plan\ for\ all\ staff|wallball\ pass\ benefit\ package\ for\ employees|wallball\ pass\ benefit\ program\ for\ contractors|wallball\ pass\ benefit\ scheme\ for\ employees|wallball\ pass\ benefit\ for\ all\ team\ members|wallball\ pass\ benefit\ available\ for\ employees|wallball\ pass\ benefit\ included\ for\ staff|wallball\ pass\ benefit\ stipend|wallball\ pass\ benefit\ of\ \$100|wallball\ pass\ benefits\ program\ for\ all\ employees|wallball\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ wallball\ pass\ benefit|free\ monthly\ wallball\ pass\ benefits|monthly\ free\ wallball\ pass\ benefit|free\ weekly\ wallball\ pass\ benefit|free\ annual\ wallball\ pass\ benefit|free\ quarterly\ wallball\ pass\ benefit|weekly\ wallball\ pass\ benefit|weekly\ wallball\ pass\ benefits|daily\ wallball\ pass\ benefit|daily\ wallball\ pass\ benefits|generous\ wallball\ pass\ benefit\ program|generous\ wallball\ pass\ benefits\ program|generous\ wallball\ pass\ benefit\ plan|generous\ wallball\ pass\ benefit\ package|monthly\ wallball\ pass\ benefit\ package|monthly\ wallball\ pass\ benefits\ package|annual\ wallball\ pass\ benefit\ package|quarterly\ wallball\ pass\ benefit\ package|weekly\ wallball\ pass\ benefit\ package|monthly\ wallball\ pass\ stipend\ benefit|wallball\ pass\ benefit\ entitlement|wallball\ pass\ benefits\ entitlement|wallball\ pass\ benefit\ offer|wallball\ pass\ benefits\ offer|wallball\ pass\ benefit\ perk|wallball\ pass\ benefits\ perk|wallball\ pass\ benefit\ available\ for\ staff|wallball\ pass\ benefit\ \(included\)|wallball\ pass\ benefits\ \(included\)|free\ wallball\ pass\ benefit\ for\ staff|free\ wallball\ pass\ benefits\ for\ staff|free\ wallball\ pass\ benefit\ for\ employees|free\ wallball\ pass\ benefits\ for\ employees|free\ wallball\ pass\ benefit\ for\ team|free\ wallball\ pass\ benefit\ for\ all\ staff|free\ wallball\ pass\ benefit\ for\ our\ staff|free\ wallball\ pass\ benefit\ for\ our\ team|our\ wallball\ pass\ benefit\ program|our\ wallball\ pass\ benefits\ program|our\ wallball\ pass\ benefit\ plan|our\ wallball\ pass\ benefits\ plan|our\ wallball\ pass\ benefit\ package|our\ wallball\ pass\ benefits\ package|your\ wallball\ pass\ benefit\ program|your\ wallball\ pass\ benefit\ plan|wallball\ pass\ benefit\ for\ remote\ staff|wallball\ pass\ benefits\ for\ remote\ staff|wallball\ pass\ benefit\ for\ remote\ employees|wallball\ pass\ benefits\ for\ remote\ employees|wallball\ pass\ benefit\ for\ remote\ team|wallball\ pass\ benefit\ for\ remote\ workers|wallball\ pass\ benefit\ for\ remote\ team\ members|remote\ wallball\ pass\ benefit|remote\ wallball\ pass\ benefits|remote\ wallball\ pass\ benefit\ program|wallball\ pass\ benefit\ for\ hybrid\ staff|wallball\ pass\ benefit\ for\ hybrid\ employees|hybrid\ wallball\ pass\ benefit|wallball\ pass\ benefit\ for\ on\-site\ staff|staff\ wallball\ pass\ benefit|staff\ wallball\ pass\ benefits|wallball\ pass\ benefit\ schemes|wallball\ pass\ benefits\ schemes|wallball\ pass\ benefit\ of\ \$50|wallball\ pass\ benefits\ of\ \$50|wallball\ pass\ benefit\ of\ \$25|wallball\ pass\ benefit\ of\ \$200|monthly\ free\ wallball\ pass\ benefits|free\ monthly\ wallball\ pass\ benefit\ program|with\ wallball\ pass\ benefits|with\ the\ wallball\ pass\ benefit|with\ the\ wallball\ pass\ benefits|our\ wallball\ pass\ benefit\ for\ staff|our\ wallball\ pass\ benefits\ for\ staff|our\ wallball\ pass\ benefit\ for\ employees|our\ wallball\ pass\ benefit\ for\ team|your\ wallball\ pass\ benefit\ for\ staff|wallball\ pass\ benefits\ provided|wallball\ pass\ benefit\ provided\ for\ staff|weekly\ wallball\ pass\ benefit\ program|weekly\ wallball\ pass\ benefits\ program|weekly\ wallball\ pass\ benefit\ plan|daily\ wallball\ pass\ benefit\ program|wallball\ pass\ benefit\ for\ part\-timers|wallball\ pass\ benefits\ for\ part\-timers|wallball\ pass\ benefit\ for\ part\-time\ staff|wallball\ pass\ benefit\ for\ full\-time\ staff|complimentary\ wallball\ pass\ benefit|complimentary\ wallball\ pass\ benefits|wallball\ pass\ benefit\ for\ vendors|wallball\ pass\ benefits\ for\ vendors|wallball\ pass\ benefit\ onsite|wallball\ pass\ benefits\ onsite|wallball\ pass\ benefit\ on\-site|wallball\ pass\ benefit\ for\ seasonal\ staff|wallball\ pass\ benefits\ for\ seasonal\ staff|wallball\ pass\ benefit\ for\ temporary\ staff|wallball\ pass\ benefits\ for\ temporary\ staff|wallball\ pass\ benefit\ for\ contract\ staff|wallball\ pass\ benefits\ for\ contract\ staff|wallball\ pass\ benefits\ for\ on\-site\ staff|wallball\ pass\ benefits\ for\ on\-site\ employees|wallball\ pass\ benefits\ for\ hybrid\ staff|wallball\ pass\ benefits\ for\ hybrid\ employees|wallball\ pass\ benefit\ for\ hybrid\ team|wallball\ pass\ benefits\ for\ hybrid\ team|wallball\ pass\ benefits\ for\ remote\ workers|wallball\ pass\ benefit\ for\ on\-site\ team|wallball\ pass\ benefits\ for\ on\-site\ team|wallball\ pass\ benefit\ for\ on\-site\ workers|wallball\ pass\ benefits\ for\ on\-site\ workers|wallball\ pass\ benefit\ included\ for\ everyone|wallball\ pass\ benefits\ included\ for\ everyone|wallball\ pass\ benefit\ \(free\)|wallball\ pass\ benefits\ \(free\)|wallball\ pass\ benefit\ for\ seasonal\ employees|wallball\ pass\ benefit\ for\ temporary\ employees|seasonal\ wallball\ pass\ benefit|temporary\ wallball\ pass\ benefit|wallball\ pass\ benefit\ for\ seasonal\ workers|wallball\ pass\ benefits\ for\ seasonal\ workers|wallball\ pass\ benefit\ for\ contract\ workers|wallball\ pass\ benefits\ for\ contract\ workers|wallball\ pass\ benefit\ for\ hybrid\ workers|wallball\ pass\ benefits\ for\ hybrid\ workers|wallball\ pass\ benefit\ options|wallball\ pass\ benefits\ options|wallball\ pass\ benefit\ option|wallball\ pass\ benefit\ for\ volunteers|wallball\ pass\ benefits\ for\ volunteers|wallball\ pass\ benefits\?|wallball\ pass\ benefits:|wallball\ pass\ benefits\.|wallball\ pass\ benefits!|wallball\ pass\ benefits\)|wallball\ pass\ benefit\ included\ for\ all|employees\ wallball\ pass\ benefit|employees\ wallball\ pass\ benefits|a\ wallball\ pass\ benefit\ for\ employees|a\ wallball\ pass\ benefit\ for\ staff|the\ wallball\ pass\ benefit\ for\ employees|the\ wallball\ pass\ benefit\ for\ staff|wallball\ pass\ benefit\ for\ the\ whole\ team|wallball\ pass\ benefits\ for\ the\ whole\ team|wallball\ pass\ benefit\ for\ everybody|wallball\ pass\ benefits\ for\ everybody|paid\ wallball\ pass\ benefit|paid\ wallball\ pass\ benefits|wallball\ pass\ benefit\ reimbursement|wallball\ pass\ benefits\ reimbursement|wallball\ pass\ benefit\ for\ new\ staff|wallball\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ wallball\ pass\ benefit|includes\ generous\ wallball\ pass\ benefit|wallball\ pass\ benefit\ for\ new\ employees|wallball\ pass\ benefits\ for\ new\ employees|wallball\ pass\ benefit\ for\ all|wallball\ pass\ benefits\ for\ all|wallball\ pass\ benefit\ for\ the\ staff|wallball\ pass\ benefits\ for\ the\ staff|wallball\ pass\ benefit\ for\ the\ employees|wallball\ pass\ benefits\ for\ the\ employees|wallball\ pass\ benefit\ for\ people|wallball\ pass\ benefits\ for\ people|wallball\ pass\ benefit\ for\ the\ office|wallball\ pass\ benefits\ for\ the\ office|offers\ wallball\ pass\ benefit|offers\ wallball\ pass\ benefits|wallball\ pass\ benefit\ at\ no\ cost|wallball\ pass\ benefits\ at\ no\ cost|wallball\ pass\ benefit\ annually|wallball\ pass\ benefits\ annually|wallball\ pass\ benefit\ yearly|wallball\ pass\ benefits\ yearly|wallball\ pass\ benefit\ for\ staff\ members|wallball\ pass\ benefits\ for\ staff\ members|wallball\ pass\ benefit\ of\ \$75|wallball\ pass\ benefit\ of\ \$150|wallball\ pass\ benefit\ of\ \$1000|yearly\ wallball\ pass\ benefit|yearly\ wallball\ pass\ benefits|we\ offer\ a\ wallball\ pass\ benefit|we\ offer\ wallball\ pass\ benefit|wallball\ pass\ benefit\ applies|wallball\ pass\ benefits\ apply|wallball\ pass\ benefit\ eligibility|wallball\ pass\ benefits\ eligibility|wallball\ pass\ benefit\ for\ freelancers|wallball\ pass\ benefits\ for\ freelancers|wallball\ pass\ benefit\ for\ gig\ workers|wallball\ pass\ benefit\ for\ shift\ workers|wallball\ pass\ benefit\ for\ night\ staff|wallball\ pass\ benefit\ for\ weekend\ staff|wallball\ pass\ benefit\ for\ hourly\ staff|wallball\ pass\ benefit\ for\ managers|wallball\ pass\ benefit\ for\ directors|wallball\ pass\ benefit\ for\ drivers|wallball\ pass\ benefit\ for\ nurses|wallball\ pass\ benefit\ for\ trainees|wallball\ pass\ benefit\ for\ part\-time\ workers|wallball\ pass\ benefits\ for\ part\-time\ workers|wallball\ pass\ benefit\ for\ full\-time\ workers|wallball\ pass\ benefits\ for\ full\-time\ workers|wallball\ pass\ benefit\ for\ our\ contractors|wallball\ pass\ benefits\ for\ our\ contractors|wallball\ pass\ benefit\ of\ \$250|wallball\ pass\ benefit\ of\ \$300|wallball\ pass\ benefit\ worth\ \$100|wallball\ pass\ benefit\ worth\ \$500|wallball\ pass\ benefit\ up\ to\ \$100|wallball\ pass\ benefits\ up\ to\ \$100|wallball\ pass\ benefit\ \(monthly\)|wallball\ pass\ benefits\ \(monthly\)|wallball\ pass\ benefit\ \(remote\)|wallball\ pass\ benefit\ \(for\ employees\)|wallball\ pass\ benefit\ subsidy|wallball\ pass\ benefit\ discount|wallball\ pass\ benefit\ voucher|subsidized\ wallball\ pass\ benefit|subsidized\ wallball\ pass\ benefits|company\ wallball\ pass\ benefit|company\ wallball\ pass\ benefits|wallball\ pass\ benefit\ –\ program|wallball\ pass\ benefit\ –\ included|wallball\ pass\ benefit!!|wallball\ pass\ benefits!!|wallball\ pass\ benefit!\?|wallball\ pass\ benefit\ for\ students|wallball\ pass\ benefits\ for\ students|wallball\ pass\ benefit\ for\ learners|wallball\ pass\ benefits\ for\ learners|wallball\ pass\ benefit\ for\ pupils|wallball\ pass\ benefit\ for\ teachers|wallball\ pass\ benefit\ for\ parents|wallball\ pass\ benefit\ for\ graduates|wallball\ pass\ benefit\ for\ alumni|wallball\ pass\ benefit\ for\ a\ student|student\ wallball\ pass\ benefit|student\ wallball\ pass\ benefits|wallball\ pass\ benefit\ credit|wallball\ pass\ benefits\ credit|wallball\ pass\ benefit\ credits|wallball\ pass\ benefit\ worth\ \$250|wallball\ pass\ benefits\ worth\ \$250|wallball\ pass\ benefit\ worth\ \$50|wallball\ pass\ benefit\ worth\ \$200|wallball\ pass\ benefit\ worth\ \$75|wallball\ pass\ benefit\ worth\ \$150|wallball\ pass\ benefit\ of\ \$500|wallball\ pass\ benefits\ of\ \$500|wallball\ pass\ benefit\ up\ to\ \$250|wallball\ pass\ benefits\ up\ to\ \$250|wallball\ pass\ benefit\ allowance|wallball\ pass\ benefits\ allowance|wallball\ pass\ benefit\ cashback|wallball\ pass\ benefit\ rebate|wallball\ pass\ benefit\ refund|wallball\ pass\ benefit\-programs|wallball\ pass\ benefits\-programs|wallball\ pass\ benefit\-plans|wallball\ pass\ benefit\-packages|wallball\ pass\ benefit–program|wallball\ pass\ benefit–programs|wallball\ pass\ benefit–plan|wallball\ pass\ benefit–plans|wallball\ pass\ benefit–package|wallball\ pass\ benefit–packages|wallball\ pass\ benefits–program|wallball\ pass\ benefits–programs|wallball\ pass\ benefit—program|wallball\ pass\ benefit—programs|wallball\ pass\ benefit—plan|wallball\ pass\ benefit—package|wallball\ pass\ benefit\ \(staff\)|wallball\ pass\ benefits\ \(staff\)|wallball\ pass\ benefit\ \(employees\)|wallball\ pass\ benefit\ \(team\)|wallball\ pass\ benefit\ \(all\ staff\)|wallball\ pass\ benefit\ \(everyone\)|wallball\ pass\ benefit\ \(for\ staff\)|no\ wallball\ pass\ benefit|no\ wallball\ pass\ benefits|wallball\ pass\ benefit\ policy|wallball\ pass\ benefits\ policy|wallball\ pass\ benefit\ policies|wallball\ pass\ benefits–plan|wallball\ pass\ benefits–plans|wallball\ pass\ benefits–package|wallball\ pass\ benefits–packages|wallball\ pass\ benefits—program|wallball\ pass\ benefits—programs|wallball\ pass\ benefits—plan|wallball\ pass\ benefits—plans|wallball\ pass\ benefits—package|wallball\ pass\ benefits—packages|wallball\ pass\ benefit—plans|wallball\ pass\ benefit—packages|wallball\ pass\ benefit\-perk|wallball\ pass\ benefit\-perks|wallball\ pass\ benefits\-perk|wallball\ pass\ benefit\-scheme|wallball\ pass\ benefit\-schemes|wallball\ pass\ benefit\-option|wallball\ pass\ benefit\-options|wallball\ pass\ benefit\-policy|wallball\ pass\ benefit\-policies|wallball\ pass\ benefit\-entitlement|wallball\ pass\ benefit\-reimbursement|wallball\ pass\ benefit\-stipend|wallball\ pass\ benefit\-allowance|a\ wallball\ pass\ benefit\ plan|a\ wallball\ pass\ benefit\ plans|a\ wallball\ pass\ benefit\ package|a\ wallball\ pass\ benefit\ packages|a\ wallball\ pass\ benefits\ plan|a\ wallball\ pass\ benefits\ package|a\ wallball\ pass\ benefit\ perk|a\ wallball\ pass\ benefit\ scheme|a\ wallball\ pass\ benefit\ policy|the\ wallball\ pass\ benefit\ plan|the\ wallball\ pass\ benefit\ package|the\ wallball\ pass\ benefits\ plan|the\ wallball\ pass\ benefits\ package|the\ wallball\ pass\ benefit\ perk|the\ wallball\ pass\ benefit\ scheme|wallball\ pass\ benefit\ today|wallball\ pass\ benefits\ today|wallball\ pass\ benefit\ now|wallball\ pass\ benefits\ now|wallball\ pass\ benefit\ plan\ today|wallball\ pass\ benefit\ program\ today|wallball\ pass\ benefit\ of\ \$400|wallball\ pass\ benefits\ of\ \$400|wallball\ pass\ benefit\ worth\ \$400|wallball\ pass\ benefits\ worth\ \$400|wallball\ pass\ benefit\ up\ to\ \$400|wallball\ pass\ benefits\ up\ to\ \$400|wallball\ pass\ benefit\ of\ \$600|wallball\ pass\ benefits\ of\ \$600|wallball\ pass\ benefit\ worth\ \$600|wallball\ pass\ benefits\ worth\ \$600|wallball\ pass\ benefit\ up\ to\ \$600|wallball\ pass\ benefits\ up\ to\ \$600|wallball\ pass\ benefit\ of\ \$800|wallball\ pass\ benefits\ of\ \$800|wallball\ pass\ benefit\ worth\ \$800|wallball\ pass\ benefits\ worth\ \$800|wallball\ pass\ benefit\ up\ to\ \$800|wallball\ pass\ benefits\ up\ to\ \$800|wallball\ pass\ benefit\ for\ dads|wallball\ pass\ benefits\ for\ dads|wallball\ pass\ benefit\ for\ fathers|wallball\ pass\ benefits\ for\ fathers|wallball\ pass\ benefits\ for\ parents|wallball\ pass\ benefit\ for\ crew|wallball\ pass\ benefits\ for\ crew|wallball\ pass\ benefit\ for\ aides|wallball\ pass\ benefits\ for\ aides|wallball\ pass\ benefit\ for\ temps|wallball\ pass\ benefits\ for\ temps|wallball\ pass\ benefit\ for\ helpers|wallball\ pass\ benefits\ for\ helpers|wallball\ pass\ benefit\ for\ apprentices|wallball\ pass\ benefits\ for\ apprentices|wallball\ pass\ benefit\ for\ applicants|wallball\ pass\ benefits\ for\ applicants|wallball\ pass\ benefit\ for\ candidates|wallball\ pass\ benefits\ for\ candidates|wallball\ pass\ benefit\ for\ executives|wallball\ pass\ benefits\ for\ executives|wallball\ pass\ benefit\ bonus|wallball\ pass\ benefits\ bonus|wallball\ pass\ benefit\ grant|wallball\ pass\ benefits\ grant|wallball\ pass\ benefit\ points|wallball\ pass\ benefits\ points|wallball\ pass\ benefit\ reward|wallball\ pass\ benefits\ reward|wallball\ pass\ benefit\ coverage|wallball\ pass\ benefits\ coverage|wallball\ pass\ benefit\ fund|wallball\ pass\ benefits\ fund|wallball\ pass\ benefit\ support|wallball\ pass\ benefits\ support|additional\ wallball\ pass\ benefit|additional\ wallball\ pass\ benefits|extra\ wallball\ pass\ benefit|extra\ wallball\ pass\ benefits|wallball\ pass\ benefit\ \$400|wallball\ pass\ benefits\ \$400|wallball\ pass\ benefit\ \$600|wallball\ pass\ benefits\ \$600|wallball\ pass\ benefit\ \$800|wallball\ pass\ benefits\ \$800|wallball\ pass\ benefit\ \$900|wallball\ pass\ benefits\ \$900|wallball\ pass\ benefit\ of\ \$900|wallball\ pass\ benefits\ of\ \$900|wallball\ pass\ benefit\ worth\ \$900|wallball\ pass\ benefits\ worth\ \$900|wallball\ pass\ benefit\ up\ to\ \$900|wallball\ pass\ benefits\ up\ to\ \$900|wallball\ pass\ benefit\ for\ moms|wallball\ pass\ benefits\ for\ moms|wallball\ pass\ benefit\ for\ mothers|wallball\ pass\ benefits\ for\ mothers|wallball\ pass\ benefit\ for\ kids|wallball\ pass\ benefits\ for\ kids|wallball\ pass\ benefit\ for\ children|wallball\ pass\ benefits\ for\ children|wallball\ pass\ benefit\ for\ seniors|wallball\ pass\ benefits\ for\ seniors|wallball\ pass\ benefit\ for\ retirees|wallball\ pass\ benefits\ for\ retirees|wallball\ pass\ benefit\ for\ veterans|wallball\ pass\ benefits\ for\ veterans|wallball\ pass\ benefit\ for\ spouses|wallball\ pass\ benefits\ for\ spouses|wallball\ pass\ benefit\ for\ partners|wallball\ pass\ benefits\ for\ partners|wallball\ pass\ benefit\ for\ families|wallball\ pass\ benefits\ for\ families|wallball\ pass\ benefit\ for\ dependents|wallball\ pass\ benefits\ for\ dependents|wallball\ pass\ benefit\ card|wallball\ pass\ benefits\ card|wallball\ pass\ benefit\ pass|wallball\ pass\ benefits\ pass|wallball\ pass\ benefit\ access|wallball\ pass\ benefits\ access|wallball\ pass\ benefit\ entry|wallball\ pass\ benefits\ entry|wallball\ pass\ benefit\ \$1000|wallball\ pass\ benefits\ \$1000|wallball\ pass\ benefit\ worth\ \$1000|wallball\ pass\ benefits\ worth\ \$1000|wallball\ pass\ benefit\ up\ to\ \$1000|wallball\ pass\ benefits\ up\ to\ \$1000|wallball\ pass\ benefit\ \$125|wallball\ pass\ benefits\ \$125|wallball\ pass\ benefit\ \$175|wallball\ pass\ benefits\ \$175|wallball\ pass\ benefit\ for\ grandparents|wallball\ pass\ benefits\ for\ grandparents|wallball\ pass\ benefit\ for\ toddlers|wallball\ pass\ benefits\ for\ toddlers|wallball\ pass\ benefit\ for\ infants|wallball\ pass\ benefits\ for\ infants|wallball\ pass\ benefit\ for\ babies|wallball\ pass\ benefits\ for\ babies|wallball\ pass\ benefit\ for\ teens|wallball\ pass\ benefits\ for\ teens|wallball\ pass\ benefit\ for\ teenagers|wallball\ pass\ benefits\ for\ teenagers|wallball\ pass\ benefit\ for\ adults|wallball\ pass\ benefits\ for\ adults|wallball\ pass\ benefit\ for\ women|wallball\ pass\ benefits\ for\ women|wallball\ pass\ benefit\ for\ men|wallball\ pass\ benefits\ for\ men|wallball\ pass\ benefit\ for\ girls|wallball\ pass\ benefits\ for\ girls|wallball\ pass\ benefit\ for\ boys|wallball\ pass\ benefits\ for\ boys|wallball\ pass\ benefit\ ticket|wallball\ pass\ benefits\ ticket|wallball\ pass\ benefits\ voucher|wallball\ pass\ benefit\ membership|wallball\ pass\ benefits\ membership|wallball\ pass\ benefit\ subscription|wallball\ pass\ benefits\ subscription|wallball\ pass\ benefit\ \$1500|wallball\ pass\ benefits\ \$1500|wallball\ pass\ benefit\ worth\ \$1500|wallball\ pass\ benefits\ worth\ \$1500|wallball\ pass\ benefit\ up\ to\ \$1500|wallball\ pass\ benefits\ up\ to\ \$1500|wallball\ pass\ benefit\ \$225|wallball\ pass\ benefits\ \$225|wallball\ pass\ benefit\ \$275|wallball\ pass\ benefits\ \$275|wallball\ pass\ benefit\ is\ included|wallball\ pass\ benefits\ are\ included|wallball\ pass\ benefit\ is\ provided|wallball\ pass\ benefits\ are\ provided|wallball\ pass\ benefit\ \-\ included|wallball\ pass\ benefits\ \-\ included|wallball\ pass\ benefit\ \-\ provided|wallball\ pass\ benefits\ \-\ provided|a\ monthly\ wallball\ pass\ benefit|a\ monthly\ wallball\ pass\ benefits|the\ monthly\ wallball\ pass\ benefit|wallball\ pass\ benefit\ per\ month|wallball\ pass\ benefits\ per\ month|wallball\ pass\ benefit\ per\ year|wallball\ pass\ benefits\ per\ year|wallball\ pass\ benefit\ \(worth\ \$100\)|wallball\ pass\ benefits\ \(worth\ \$100\)|wallball\ pass\ benefit\ \&\ more|wallball\ pass\ benefits\ \&\ more|wallball\ pass\ benefit\ from\ day\ one|wallball\ pass\ benefits\ from\ day\ one|wallball\ pass\ benefit\ for\ every\ employee|wallball\ pass\ benefits\ for\ every\ employee|wallball\ pass\ benefit\ for\ each\ employee|wallball\ pass\ benefits\ for\ each\ employee|wallball\ pass\ benefit\ for\ every\ worker|wallball\ pass\ benefits\ for\ every\ worker|wallball\ pass\ benefit\ for\ each\ worker|wallball\ pass\ benefits\ for\ each\ worker|wallball\ pass\ benefit\ for\ employee|wallball\ pass\ benefits\ for\ employee|wallball\ pass\ benefit\ for\ worker|wallball\ pass\ benefits\ for\ worker|wallball\ pass\ benefit\ for\ all\ the\ staff|wallball\ pass\ benefits\ for\ all\ the\ staff|wallball\ pass\ benefit\ for\ all\ the\ employees|wallball\ pass\ benefits\ for\ all\ the\ employees|wallball\ pass\ benefit\ perks|wallball\ pass\ benefits\ perks|wallball\ pass\ benefit\ weekly|wallball\ pass\ benefits\ weekly|wallball\ pass\ benefit\ \$700|wallball\ pass\ benefits\ \$700|wallball\ pass\ benefit\ \$500|wallball\ pass\ benefits\ \$500|wallball\ pass\ benefit\ worth\ \$950|wallball\ pass\ benefits\ worth\ \$950|wallball\ pass\ benefit\ worth\ \$700|wallball\ pass\ benefits\ worth\ \$700|wallball\ pass\ benefit\ up\ to\ \$700|wallball\ pass\ benefits\ up\ to\ \$700|wallball\ pass\ benefit\ for\ sons|wallball\ pass\ benefits\ for\ sons|wallball\ pass\ benefit\ for\ daughters|wallball\ pass\ benefits\ for\ daughters|wallball\ pass\ benefit\ for\ siblings|wallball\ pass\ benefits\ for\ siblings|wallball\ pass\ benefit\ for\ brothers|wallball\ pass\ benefits\ for\ brothers|wallball\ pass\ benefit\ for\ sisters|wallball\ pass\ benefits\ for\ sisters|wallball\ pass\ benefit\ for\ husbands|wallball\ pass\ benefits\ for\ husbands|wallball\ pass\ benefit\ for\ wives|wallball\ pass\ benefits\ for\ wives|wallball\ pass\ benefit\ for\ grandchildren|wallball\ pass\ benefits\ for\ grandchildren|wallball\ pass\ benefit\ for\ nieces|wallball\ pass\ benefits\ for\ nieces|wallball\ pass\ benefit\ for\ nephews|wallball\ pass\ benefits\ for\ nephews|wallball\ pass\ benefit\ for\ uncles|wallball\ pass\ benefits\ for\ uncles|wallball\ pass\ benefit\ for\ aunts|wallball\ pass\ benefits\ for\ aunts|wallball\ pass\ benefit\ for\ cousins|wallball\ pass\ benefits\ for\ cousins|wallball\ pass\ benefit\ wallet|wallball\ pass\ benefits\ wallet|wallball\ pass\ benefit\ gift|wallball\ pass\ benefits\ gift|wallball\ pass\ benefit\ coupon|wallball\ pass\ benefits\ coupon|wallball\ pass\ benefit\ deal|wallball\ pass\ benefits\ deal|wallball\ pass\ benefit\ credit\ card|wallball\ pass\ benefits\ credit\ card|wallball\ pass\ benefit\ gift\ card|wallball\ pass\ benefits\ gift\ card|wallball\ pass\ benefit\ \$2000|wallball\ pass\ benefits\ \$2000|wallball\ pass\ benefit\ worth\ \$2000|wallball\ pass\ benefits\ worth\ \$2000|wallball\ pass\ benefit\ up\ to\ \$2000|wallball\ pass\ benefits\ up\ to\ \$2000|wallball\ pass\ benefit\ \$325|wallball\ pass\ benefits\ \$325|wallball\ pass\ benefit\ \$375|wallball\ pass\ benefits\ \$375|wallball\ pass\ benefit…|wallball\ pass\ benefits…|wallball\ pass\ benefit\ …|wallball\ pass\ benefits\ …|wallball\ pass\ benefit\-|wallball\ pass\ benefits\-|wallball\ pass\ benefit\ \-|wallball\ pass\ benefits\ \-|wallball\ pass\ benefit–|wallball\ pass\ benefits–|wallball\ pass\ benefit—|wallball\ pass\ benefits—|wallball\ pass\ benefit\ wallet\ for\ employees|wallball\ pass\ benefits\ wallet\ for\ employees|wallball\ pass\ benefit\ wallet\ for\ staff|wallball\ pass\ benefits\ wallet\ for\ staff|wallball\ pass\ benefit\ for\ in\-laws|wallball\ pass\ benefits\ for\ in\-laws|wallball\ pass\ benefit\ for\ stepchildren|wallball\ pass\ benefits\ for\ stepchildren|wallball\ pass\ benefit\ for\ stepkids|wallball\ pass\ benefits\ for\ stepkids|wallball\ pass\ benefit\ for\ foster\ children|wallball\ pass\ benefits\ for\ foster\ children|wallball\ pass\ benefit\ for\ adopted\ children|wallball\ pass\ benefits\ for\ adopted\ children|wallball\ pass\ benefit\ for\ godchildren|wallball\ pass\ benefits\ for\ godchildren|wallball\ pass\ benefit\ for\ grandsons|wallball\ pass\ benefits\ for\ grandsons|wallball\ pass\ benefit\ for\ granddaughters|wallball\ pass\ benefits\ for\ granddaughters|wallball\ pass\ benefit\ for\ great\-grandchildren|wallball\ pass\ benefits\ for\ great\-grandchildren|wallball\ pass\ benefit\ for\ parents\-in\-law|wallball\ pass\ benefits\ for\ parents\-in\-law|wallball\ pass\ benefit\ for\ mothers\-in\-law|wallball\ pass\ benefits\ for\ mothers\-in\-law|wallball\ pass\ benefit\ for\ fathers\-in\-law|wallball\ pass\ benefits\ for\ fathers\-in\-law|wallball\ pass\ benefit\ for\ sisters\-in\-law|wallball\ pass\ benefits\ for\ sisters\-in\-law|wallball\ pass\ benefit\ for\ brothers\-in\-law|wallball\ pass\ benefits\ for\ brothers\-in\-law|wallball\ pass\ benefit\ check|wallball\ pass\ benefits\ check|wallball\ pass\ benefit\ payout|wallball\ pass\ benefits\ payout|wallball\ pass\ benefit\ app|wallball\ pass\ benefits\ app|wallball\ pass\ benefit\ portal|wallball\ pass\ benefits\ portal|wallball\ pass\ benefit\ account|wallball\ pass\ benefits\ account|wallball\ pass\ benefit\ balance|wallball\ pass\ benefits\ balance|wallball\ pass\ benefit\ \$2500|wallball\ pass\ benefits\ \$2500|wallball\ pass\ benefit\ worth\ \$2500|wallball\ pass\ benefits\ worth\ \$2500|wallball\ pass\ benefit\ up\ to\ \$2500|wallball\ pass\ benefits\ up\ to\ \$2500|wallball\ pass\ benefit\ \$100|wallball\ pass\ benefits\ \$100|wallball\ pass\ benefit\ \$425|wallball\ pass\ benefits\ \$425|wallball\ pass\ benefit\ \$475|wallball\ pass\ benefits\ \$475|wallball\ pass\ benefit\ each\ month|wallball\ pass\ benefits\ each\ month|wallball\ pass\ benefit\ every\ month|wallball\ pass\ benefits\ every\ month|wallball\ pass\ benefit\ each\ year|wallball\ pass\ benefits\ each\ year|wallball\ pass\ benefit\ every\ year|wallball\ pass\ benefits\ every\ year|wallball\ pass\ benefit\ each\ week|wallball\ pass\ benefits\ each\ week|wallball\ pass\ benefit\ every\ week|wallball\ pass\ benefits\ every\ week|wallball\ pass\ benefit\ each\ day|wallball\ pass\ benefits\ each\ day|wallball\ pass\ benefit\ every\ day|wallball\ pass\ benefits\ every\ day|wallball\ pass\ benefit\ per\ week|wallball\ pass\ benefits\ per\ week|wallball\ pass\ benefit\ per\ day|wallball\ pass\ benefits\ per\ day|wallball\ pass\ benefit;|wallball\ pass\ benefits;|wallball\ pass\ benefit,|wallball\ pass\ benefits,|wallball\ pass\ benefit\ check\ for\ employees|wallball\ pass\ benefits\ check\ for\ employees|wallball\ pass\ benefit\ account\ for\ staff|wallball\ pass\ benefits\ account\ for\ staff|free\ wallball\ pass\ benefits\ for\ all\ staff|free\ wallball\ pass\ benefit\ for\ all\ employees|free\ wallball\ pass\ benefits\ for\ all\ employees|free\ wallball\ pass\ benefits\ for\ team|free\ wallball\ pass\ benefit\ for\ volunteers|free\ wallball\ pass\ benefits\ for\ volunteers|free\ wallball\ pass\ benefit\ for\ workers|free\ wallball\ pass\ benefits\ for\ workers|free\ wallball\ pass\ benefit\ for\ everyone|free\ wallball\ pass\ benefits\ for\ everyone|free\ wallball\ pass\ benefit\ for\ team\ members|free\ wallball\ pass\ benefits\ for\ team\ members|free\ wallball\ pass\ benefit\ for\ colleagues|free\ wallball\ pass\ benefits\ for\ colleagues|includes\ wallball\ pass\ benefit\ for\ staff|includes\ wallball\ pass\ benefits\ for\ staff|includes\ wallball\ pass\ benefit\ for\ employees|includes\ wallball\ pass\ benefits\ for\ employees|includes\ wallball\ pass\ benefit\ for\ all\ staff|includes\ wallball\ pass\ benefits\ for\ all\ staff|includes\ wallball\ pass\ benefit\ for\ all\ employees|includes\ wallball\ pass\ benefits\ for\ all\ employees|includes\ wallball\ pass\ benefit\ for\ team|includes\ wallball\ pass\ benefits\ for\ team|includes\ wallball\ pass\ benefit\ for\ volunteers|includes\ wallball\ pass\ benefits\ for\ volunteers|includes\ wallball\ pass\ benefit\ for\ workers|includes\ wallball\ pass\ benefits\ for\ workers|includes\ wallball\ pass\ benefit\ for\ everyone|includes\ wallball\ pass\ benefits\ for\ everyone|includes\ wallball\ pass\ benefit\ for\ team\ members|includes\ wallball\ pass\ benefits\ for\ team\ members|includes\ wallball\ pass\ benefit\ for\ colleagues|includes\ wallball\ pass\ benefits\ for\ colleagues|with\ wallball\ pass\ benefit\ for\ staff|with\ wallball\ pass\ benefits\ for\ staff|with\ wallball\ pass\ benefit\ for\ employees|with\ wallball\ pass\ benefits\ for\ employees|with\ wallball\ pass\ benefit\ for\ all\ staff|with\ wallball\ pass\ benefits\ for\ all\ staff|with\ wallball\ pass\ benefit\ for\ all\ employees|with\ wallball\ pass\ benefits\ for\ all\ employees|with\ wallball\ pass\ benefit\ for\ team|with\ wallball\ pass\ benefits\ for\ team|with\ wallball\ pass\ benefit\ for\ volunteers|with\ wallball\ pass\ benefits\ for\ volunteers|with\ wallball\ pass\ benefit\ for\ workers|with\ wallball\ pass\ benefits\ for\ workers|with\ wallball\ pass\ benefit\ for\ everyone|with\ wallball\ pass\ benefits\ for\ everyone|with\ wallball\ pass\ benefit\ for\ team\ members|with\ wallball\ pass\ benefits\ for\ team\ members|with\ wallball\ pass\ benefit\ for\ colleagues|with\ wallball\ pass\ benefits\ for\ colleagues|our\ wallball\ pass\ benefits\ for\ employees|our\ wallball\ pass\ benefit\ for\ all\ staff|our\ wallball\ pass\ benefits\ for\ all\ staff|our\ wallball\ pass\ benefit\ for\ all\ employees|our\ wallball\ pass\ benefits\ for\ all\ employees|our\ wallball\ pass\ benefits\ for\ team|our\ wallball\ pass\ benefit\ for\ volunteers|our\ wallball\ pass\ benefits\ for\ volunteers|our\ wallball\ pass\ benefit\ for\ workers|our\ wallball\ pass\ benefits\ for\ workers|our\ wallball\ pass\ benefit\ for\ everyone|our\ wallball\ pass\ benefits\ for\ everyone|our\ wallball\ pass\ benefit\ for\ team\ members|our\ wallball\ pass\ benefits\ for\ team\ members|our\ wallball\ pass\ benefit\ for\ colleagues|our\ wallball\ pass\ benefits\ for\ colleagues|your\ wallball\ pass\ benefits\ for\ staff|your\ wallball\ pass\ benefit\ for\ employees|your\ wallball\ pass\ benefits\ for\ employees|your\ wallball\ pass\ benefit\ for\ all\ staff|your\ wallball\ pass\ benefits\ for\ all\ staff|your\ wallball\ pass\ benefit\ for\ all\ employees|your\ wallball\ pass\ benefits\ for\ all\ employees|your\ wallball\ pass\ benefit\ for\ team|your\ wallball\ pass\ benefits\ for\ team|your\ wallball\ pass\ benefit\ for\ volunteers|your\ wallball\ pass\ benefits\ for\ volunteers|your\ wallball\ pass\ benefit\ for\ workers|your\ wallball\ pass\ benefits\ for\ workers|your\ wallball\ pass\ benefit\ for\ everyone|your\ wallball\ pass\ benefits\ for\ everyone|your\ wallball\ pass\ benefit\ for\ team\ members|your\ wallball\ pass\ benefits\ for\ team\ members|your\ wallball\ pass\ benefit\ for\ colleagues|your\ wallball\ pass\ benefits\ for\ colleagues|wallball\ pass\ benefit\ for\ widows|wallball\ pass\ benefits\ for\ widows|wallball\ pass\ benefit\ for\ widowers|wallball\ pass\ benefits\ for\ widowers|wallball\ pass\ benefit\ for\ orphans|wallball\ pass\ benefits\ for\ orphans|wallball\ pass\ benefit\ for\ foster\ parents|wallball\ pass\ benefits\ for\ foster\ parents|wallball\ pass\ benefit\ for\ single\ parents|wallball\ pass\ benefits\ for\ single\ parents|wallball\ pass\ benefit\ for\ new\ parents|wallball\ pass\ benefits\ for\ new\ parents|wallball\ pass\ benefit\ for\ expecting\ mothers|wallball\ pass\ benefits\ for\ expecting\ mothers|wallball\ pass\ benefit\ for\ pregnant\ women|wallball\ pass\ benefits\ for\ pregnant\ women|wallball\ pass\ benefit\ helpline|wallball\ pass\ benefits\ helpline|wallball\ pass\ benefit\ hotline|wallball\ pass\ benefits\ hotline|wallball\ pass\ benefit\ center|wallball\ pass\ benefits\ center|wallball\ pass\ benefit\ centre|wallball\ pass\ benefits\ centre|wallball\ pass\ benefit\ office|wallball\ pass\ benefits\ office|wallball\ pass\ benefit\ desk|wallball\ pass\ benefits\ desk|wallball\ pass\ benefit\ line|wallball\ pass\ benefits\ line|wallball\ pass\ benefit\ \$3000|wallball\ pass\ benefits\ \$3000|wallball\ pass\ benefit\ worth\ \$3000|wallball\ pass\ benefits\ worth\ \$3000|wallball\ pass\ benefit\ up\ to\ \$3000|wallball\ pass\ benefits\ up\ to\ \$3000|wallball\ pass\ benefit\ \$525|wallball\ pass\ benefits\ \$525|wallball\ pass\ benefit\ \$575|wallball\ pass\ benefits\ \$575|wallball\ pass\ benefit\ twice\ a\ month|wallball\ pass\ benefits\ twice\ a\ month|wallball\ pass\ benefit\ twice\ a\ year|wallball\ pass\ benefits\ twice\ a\ year|wallball\ pass\ benefit\ once\ a\ month|wallball\ pass\ benefits\ once\ a\ month|wallball\ pass\ benefit\ once\ a\ year|wallball\ pass\ benefits\ once\ a\ year|wallball\ pass\ benefit\.\.|wallball\ pass\ benefits\.\.|free\ wallball\-pass\ benefit|free\ wallball\-pass\ benefits|includes\ wallball\-pass\ benefit|includes\ wallball\-pass\ benefits|with\ wallball\-pass\ benefit|with\ wallball\-pass\ benefits|our\ wallball\-pass\ benefit|our\ wallball\-pass\ benefits|your\ wallball\-pass\ benefit|your\ wallball\-pass\ benefits|a\ wallball\-pass\ benefits|the\ wallball\-pass\ benefit|monthly\ wallball\-pass\ benefit|monthly\ wallball\-pass\ benefits|annual\ wallball\-pass\ benefit|annual\ wallball\-pass\ benefits|generous\ wallball\-pass\ benefit|generous\ wallball\-pass\ benefits|paid\ wallball\-pass\ benefit|paid\ wallball\-pass\ benefits|wallball\-pass\ benefits\ for\ employees|wallball\-pass\ benefits\ for\ all\ staff|wallball\-pass\ benefits\ for\ all\ employees|wallball\-pass\ benefits\ for\ team|wallball\-pass\ benefit\ for\ volunteers|wallball\-pass\ benefits\ for\ volunteers|wallball\-pass\ benefit\ for\ workers|wallball\-pass\ benefits\ for\ workers|wallball\-pass\ benefit\ for\ everyone|wallball\-pass\ benefits\ for\ everyone|wallball\-pass\ benefit\ for\ team\ members|wallball\-pass\ benefits\ for\ team\ members|wallball\-pass\ benefit\ for\ colleagues|wallball\-pass\ benefits\ for\ colleagues|wallball\-pass\ benefit\ for\ contractors|wallball\-pass\ benefits\ for\ contractors|wallball\-pass\ benefit\ for\ interns|wallball\-pass\ benefits\ for\ interns|wallball\-pass\ benefit\ package|wallball\-pass\ benefits\ package|wallball\-pass\ benefit\ scheme|wallball\-pass\ benefits\ scheme|wallball\-pass\ benefit\ policy|wallball\-pass\ benefits\ policy|wallball\-pass\ benefit\ perk|wallball\-pass\ benefits\ perk|wallball\-pass\ benefit\ options|wallball\-pass\ benefits\ options|wallball\ pass\ benefit\ \$3500|wallball\ pass\ benefits\ \$3500|wallball\ pass\ benefit\ worth\ \$3500|wallball\ pass\ benefits\ worth\ \$3500|wallball\ pass\ benefit\ up\ to\ \$3500|wallball\ pass\ benefits\ up\ to\ \$3500|wallball\ pass\ benefit\ \$625|wallball\ pass\ benefits\ \$625|wallball\ pass\ benefit\ \$675|wallball\ pass\ benefits\ \$675|wallball\ pass\ benefit\ for\ stepparents|wallball\ pass\ benefits\ for\ stepparents|wallball\ pass\ benefit\ for\ stepmothers|wallball\ pass\ benefits\ for\ stepmothers|wallball\ pass\ benefit\ for\ stepfathers|wallball\ pass\ benefits\ for\ stepfathers|wallball\ pass\ benefit\ for\ godparents|wallball\ pass\ benefits\ for\ godparents|wallball\ pass\ benefit\ for\ godmothers|wallball\ pass\ benefits\ for\ godmothers|wallball\ pass\ benefit\ for\ godfathers|wallball\ pass\ benefits\ for\ godfathers|wallball\ pass\ benefit\ for\ boyfriends|wallball\ pass\ benefits\ for\ boyfriends|wallball\ pass\ benefit\ for\ girlfriends|wallball\ pass\ benefits\ for\ girlfriends|wallball\ pass\ benefit\ marketplace|wallball\ pass\ benefits\ marketplace|wallball\ pass\ benefit\ store|wallball\ pass\ benefits\ store|wallball\ pass\ benefit\ shop|wallball\ pass\ benefits\ shop|wallball\ pass\ benefit\ catalog|wallball\ pass\ benefits\ catalog|wallball\ pass\ benefit\ catalogue|wallball\ pass\ benefits\ catalogue|wallball\ pass\ benefit\ directory|wallball\ pass\ benefits\ directory|wallball\ pass\ benefit\ guide|wallball\ pass\ benefits\ guide|wallball\ pass\ benefit\ handbook|wallball\ pass\ benefits\ handbook|wallball\ pass\ benefit\ every\ other\ month|wallball\ pass\ benefits\ every\ other\ month|wallball\ pass\ benefit\ every\ other\ year|wallball\ pass\ benefits\ every\ other\ year|wallball\ pass\ benefit\ every\ other\ week|wallball\ pass\ benefits\ every\ other\ week|wallball\ pass\ benefit\ twice\ weekly|wallball\ pass\ benefits\ twice\ weekly|wallball\ pass\ benefit\ twice\ monthly|wallball\ pass\ benefits\ twice\ monthly|wallball\ pass\ benefit\ twice\ yearly|wallball\ pass\ benefits\ twice\ yearly|wallball\ pass\ benefit\ once\ weekly|wallball\ pass\ benefits\ once\ weekly|wallball\ pass\ benefits\.\.\.|"wallball\ pass\ benefit"|"wallball\ pass\ benefits"|'wallball\ pass\ benefit'|'wallball\ pass\ benefits'|“wallball\ pass\ benefit”|“wallball\ pass\ benefits”|‘wallball\ pass\ benefit’|‘wallball\ pass\ benefits’|\[wallball\ pass\ benefit\]|\[wallball\ pass\ benefits\]|\{wallball\ pass\ benefit\}|\{wallball\ pass\ benefits\}|«wallball\ pass\ benefit»|«wallball\ pass\ benefits»|\(wallball\ pass\ benefit|\(wallball\ pass\ benefits|\[wallball\ pass\ benefit|\[wallball\ pass\ benefits|wallball​\ pass\ benefit|wallball​\ pass\ benefits|wallball\ pass\ bene​fit|wallball\ pass\ bene​fits|wallball‌\ pass\ benefit|wallball‌\ pass\ benefits|wallball\ pass\ bene‌fit|wallball\ pass\ bene‌fits|wallball‍\ pass\ benefit|wallball‍\ pass\ benefits|wallball\ pass\ bene‍fit|wallball\ pass\ bene‍fits|wallball­\ pass\ benefit|wallball­\ pass\ benefits|wallball\ pass\ bene­fit|wallball\ pass\ bene­fits|wallball⁠\ pass\ benefit|wallball⁠\ pass\ benefits|wallball\ pass\ bene⁠fit|wallball\ pass\ bene⁠fits|wallball﻿\ pass\ benefit|wallball﻿\ pass\ benefits|wallball\ pass\ bene﻿fit|wallball\ pass\ bene﻿fits|wallball\ pass\ benefit\ \&\ perks|wallball\ pass\ benefits\ \&\ perks|wallball\ pass\ benefit\ \+\ perks|wallball\ pass\ benefits\ \+\ perks|wallball\ pass\ benefit\ \&\ benefits|wallball\ pass\ benefits\ \&\ benefits|wallball\ pass\ benefit\ \+\ benefits|wallball\ pass\ benefits\ \+\ benefits|wallball\ pass\ benefit\ \&\ extras|wallball\ pass\ benefits\ \&\ extras|wallball\ pass\ benefit\ \+\ extras|wallball\ pass\ benefits\ \+\ extras|plus\ wallball\ pass\ benefit|plus\ wallball\ pass\ benefits|plus\ wallball\ pass\ benefit\ program|plus\ wallball\ pass\ benefits\ program|also\ wallball\ pass\ benefit|also\ wallball\ pass\ benefits|also\ wallball\ pass\ benefit\ program|also\ wallball\ pass\ benefits\ program|our\ wallball\ pass\ benefit\ scheme|our\ wallball\ pass\ benefits\ scheme|our\ wallball\ pass\ benefit\ perk|our\ wallball\ pass\ benefits\ perk|your\ wallball\ pass\ benefits\ program|your\ wallball\ pass\ benefits\ plan|your\ wallball\ pass\ benefit\ package|your\ wallball\ pass\ benefits\ package|your\ wallball\ pass\ benefit\ scheme|your\ wallball\ pass\ benefits\ scheme|your\ wallball\ pass\ benefit\ perk|your\ wallball\ pass\ benefits\ perk|the\ wallball\ pass\ benefits\ program|the\ wallball\ pass\ benefits\ scheme|the\ wallball\ pass\ benefits\ perk|a\ wallball\ pass\ benefits\ scheme|a\ wallball\ pass\ benefits\ perk|free\ wallball\ pass\ benefit\ package|free\ wallball\ pass\ benefits\ package|free\ wallball\ pass\ benefit\ scheme|free\ wallball\ pass\ benefits\ scheme|free\ wallball\ pass\ benefit\ perk|free\ wallball\ pass\ benefits\ perk|staff\ wallball\ pass\ benefits\ program|staff\ wallball\ pass\ benefit\ plan|staff\ wallball\ pass\ benefits\ plan|staff\ wallball\ pass\ benefit\ package|staff\ wallball\ pass\ benefits\ package|staff\ wallball\ pass\ benefit\ scheme|staff\ wallball\ pass\ benefits\ scheme|staff\ wallball\ pass\ benefit\ perk|staff\ wallball\ pass\ benefits\ perk|employee\ wallball\ pass\ benefits\ plan|employee\ wallball\ pass\ benefit\ package|employee\ wallball\ pass\ benefits\ package|employee\ wallball\ pass\ benefit\ scheme|employee\ wallball\ pass\ benefits\ scheme|employee\ wallball\ pass\ benefit\ perk|employee\ wallball\ pass\ benefits\ perk|monthly\ wallball\ pass\ benefit\ scheme|monthly\ wallball\ pass\ benefits\ scheme|monthly\ wallball\ pass\ benefit\ perk|monthly\ wallball\ pass\ benefits\ perk|annual\ wallball\ pass\ benefits\ program|annual\ wallball\ pass\ benefits\ plan|annual\ wallball\ pass\ benefits\ package|annual\ wallball\ pass\ benefit\ scheme|annual\ wallball\ pass\ benefits\ scheme|annual\ wallball\ pass\ benefit\ perk|annual\ wallball\ pass\ benefits\ perk|generous\ wallball\ pass\ benefits\ plan|generous\ wallball\ pass\ benefits\ package|generous\ wallball\ pass\ benefit\ scheme|generous\ wallball\ pass\ benefits\ scheme|generous\ wallball\ pass\ benefit\ perk|generous\ wallball\ pass\ benefits\ perk|paid\ wallball\ pass\ benefit\ program|paid\ wallball\ pass\ benefits\ program|paid\ wallball\ pass\ benefit\ plan|paid\ wallball\ pass\ benefits\ plan|paid\ wallball\ pass\ benefit\ package|paid\ wallball\ pass\ benefits\ package|paid\ wallball\ pass\ benefit\ scheme|paid\ wallball\ pass\ benefits\ scheme|paid\ wallball\ pass\ benefit\ perk|paid\ wallball\ pass\ benefits\ perk|includes\ wallball\ pass\ benefits\ program|includes\ wallball\ pass\ benefit\ plan|includes\ wallball\ pass\ benefits\ plan|includes\ wallball\ pass\ benefit\ package|includes\ wallball\ pass\ benefits\ package|includes\ wallball\ pass\ benefit\ scheme|includes\ wallball\ pass\ benefits\ scheme|includes\ wallball\ pass\ benefit\ perk|includes\ wallball\ pass\ benefits\ perk|with\ wallball\ pass\ benefit\ program|with\ wallball\ pass\ benefits\ program|with\ wallball\ pass\ benefit\ plan|with\ wallball\ pass\ benefits\ plan|with\ wallball\ pass\ benefit\ package|with\ wallball\ pass\ benefits\ package|with\ wallball\ pass\ benefit\ scheme|with\ wallball\ pass\ benefits\ scheme|with\ wallball\ pass\ benefit\ perk|with\ wallball\ pass\ benefits\ perk|wallball\ pass\ benefit\ for\ fiances|wallball\ pass\ benefits\ for\ fiances|wallball\ pass\ benefit\ for\ fiancees|wallball\ pass\ benefits\ for\ fiancees|wallball\ pass\ benefit\ for\ roommates|wallball\ pass\ benefits\ for\ roommates|wallball\ pass\ benefit\ for\ housemates|wallball\ pass\ benefits\ for\ housemates|wallball\ pass\ benefit\ for\ neighbors|wallball\ pass\ benefits\ for\ neighbors|wallball\ pass\ benefit\ for\ neighbours|wallball\ pass\ benefits\ for\ neighbours|wallball\ pass\ benefit\ for\ guests|wallball\ pass\ benefits\ for\ guests|wallball\ pass\ benefit\ for\ visitors|wallball\ pass\ benefits\ for\ visitors|wallball\ pass\ benefit\ lounge|wallball\ pass\ benefits\ lounge|wallball\ pass\ benefit\ room|wallball\ pass\ benefits\ room|wallball\ pass\ benefit\ space|wallball\ pass\ benefits\ space|wallball\ pass\ benefit\ area|wallball\ pass\ benefits\ area|wallball\ pass\ benefit\ zone|wallball\ pass\ benefits\ zone|wallball\ pass\ benefit\ corner|wallball\ pass\ benefits\ corner|wallball\ pass\ benefit\ hub|wallball\ pass\ benefits\ hub|wallball\ pass\ benefit\ club|wallball\ pass\ benefits\ club|wallball\ pass\ benefit\ \$4000|wallball\ pass\ benefits\ \$4000|wallball\ pass\ benefit\ worth\ \$4000|wallball\ pass\ benefits\ worth\ \$4000|wallball\ pass\ benefit\ up\ to\ \$4000|wallball\ pass\ benefits\ up\ to\ \$4000|wallball\ pass\ benefit\ \$725|wallball\ pass\ benefits\ \$725|wallball\ pass\ benefit\ \$775|wallball\ pass\ benefits\ \$775|wallball\ pass\ benefit\ every\ fortnight|wallball\ pass\ benefits\ every\ fortnight|wallball\ pass\ benefit\ fortnightly|wallball\ pass\ benefits\ fortnightly|wallball\ pass\ benefit\ biweekly|wallball\ pass\ benefits\ biweekly|wallball\ pass\ benefit\ every\ two\ weeks|wallball\ pass\ benefits\ every\ two\ weeks|wallball\ pass\ benefit\ every\ two\ months|wallball\ pass\ benefits\ every\ two\ months|wallball\ pass\ benefit\~|wallball\ pass\ benefits\~|wallball\ pass\ benefit\*|wallball\ pass\ benefits\*|wallball\ pass\ benefit\ for\ landlords|wallball\ pass\ benefits\ for\ landlords|wallball\ pass\ benefit\ for\ landladies|wallball\ pass\ benefits\ for\ landladies|wallball\ pass\ benefit\ for\ tenants|wallball\ pass\ benefits\ for\ tenants|wallball\ pass\ benefit\ for\ renters|wallball\ pass\ benefits\ for\ renters|wallball\ pass\ benefit\ for\ homeowners|wallball\ pass\ benefits\ for\ homeowners|wallball\ pass\ benefit\ for\ residents|wallball\ pass\ benefits\ for\ residents|wallball\ pass\ benefit\ for\ occupants|wallball\ pass\ benefits\ for\ occupants|wallball\ pass\ benefit\ for\ dwellers|wallball\ pass\ benefits\ for\ dwellers|wallball\ pass\ benefit\ for\ lodgers|wallball\ pass\ benefits\ for\ lodgers|wallball\ pass\ benefit\ for\ boarders|wallball\ pass\ benefits\ for\ boarders|wallball\ pass\ benefit\ arena|wallball\ pass\ benefits\ arena|wallball\ pass\ benefit\ stadium|wallball\ pass\ benefits\ stadium|wallball\ pass\ benefit\ venue|wallball\ pass\ benefits\ venue|wallball\ pass\ benefit\ campus|wallball\ pass\ benefits\ campus|wallball\ pass\ benefit\ facility|wallball\ pass\ benefits\ facility|wallball\ pass\ benefit\ complex|wallball\ pass\ benefits\ complex|wallball\ pass\ benefit\ pavilion|wallball\ pass\ benefits\ pavilion|wallball\ pass\ benefit\ terrace|wallball\ pass\ benefits\ terrace|wallball\ pass\ benefit\ balcony|wallball\ pass\ benefits\ balcony|wallball\ pass\ benefit\ deck|wallball\ pass\ benefits\ deck|wallball\ pass\ benefit\ patio|wallball\ pass\ benefits\ patio|wallball\ pass\ benefit\ \$4500|wallball\ pass\ benefits\ \$4500|wallball\ pass\ benefit\ worth\ \$4500|wallball\ pass\ benefits\ worth\ \$4500|wallball\ pass\ benefit\ up\ to\ \$4500|wallball\ pass\ benefits\ up\ to\ \$4500|wallball\ pass\ benefit\ \$825|wallball\ pass\ benefits\ \$825|wallball\ pass\ benefit\ \$875|wallball\ pass\ benefits\ \$875|wallball\ pass\ benefit\ each\ quarter|wallball\ pass\ benefits\ each\ quarter|wallball\ pass\ benefit\ per\ quarter|wallball\ pass\ benefits\ per\ quarter|wallball\ pass\ benefit\ every\ semester|wallball\ pass\ benefits\ every\ semester|wallball\ pass\ benefit\ each\ semester|wallball\ pass\ benefits\ each\ semester|wallball\ pass\ benefit\ per\ semester|wallball\ pass\ benefits\ per\ semester|wallball\ pass\ benefit\ every\ trimester|wallball\ pass\ benefits\ every\ trimester|wallball\ pass\ benefit\^|wallball\ pass\ benefits\^|wallball\ pass\ benefit\#|wallball\ pass\ benefits\#|wallball\ pass\ benefit@|wallball\ pass\ benefits@|•wallball\ pass\ benefit|•wallball\ pass\ benefits|\*\ wallball\ pass\ benefit|\*\ wallball\ pass\ benefits|>\ wallball\ pass\ benefit|>\ wallball\ pass\ benefits|—\ wallball\ pass\ benefit|—\ wallball\ pass\ benefits|–\ wallball\ pass\ benefit|–\ wallball\ pass\ benefits|enjoy\ wallball\ pass\ benefit|enjoy\ wallball\ pass\ benefits|enjoy\ wallball\ pass\ benefit\ program|enjoy\ wallball\ pass\ benefits\ program|get\ wallball\ pass\ benefit|get\ wallball\ pass\ benefits|get\ wallball\ pass\ benefit\ program|get\ wallball\ pass\ benefits\ program|receive\ wallball\ pass\ benefit|receive\ wallball\ pass\ benefits|receive\ wallball\ pass\ benefit\ program|receive\ wallball\ pass\ benefits\ program|offering\ wallball\ pass\ benefit|offering\ wallball\ pass\ benefits|offering\ wallball\ pass\ benefit\ program|offering\ wallball\ pass\ benefits\ program|providing\ wallball\ pass\ benefit|providing\ wallball\ pass\ benefits|providing\ wallball\ pass\ benefit\ program|providing\ wallball\ pass\ benefits\ program|featuring\ wallball\ pass\ benefit|featuring\ wallball\ pass\ benefits|featuring\ wallball\ pass\ benefit\ program|featuring\ wallball\ pass\ benefits\ program|wallball\ pass\ benefit\ \&\ rewards|wallball\ pass\ benefits\ \&\ rewards|wallball\ pass\ benefit\ \+\ rewards|wallball\ pass\ benefits\ \+\ rewards|wallball\ pass\ benefit\ \&\ savings|wallball\ pass\ benefits\ \&\ savings|wallball\ pass\ benefit\ \+\ savings|wallball\ pass\ benefits\ \+\ savings|wallball\ pass\ benefit\ \&\ discounts|wallball\ pass\ benefits\ \&\ discounts|wallball\ pass\ benefit\ \+\ discounts|wallball\ pass\ benefits\ \+\ discounts|‹wallball\ pass\ benefit›|‹wallball\ pass\ benefits›|„wallball\ pass\ benefit“|„wallball\ pass\ benefits“|〈wallball\ pass\ benefit〉|〈wallball\ pass\ benefits〉|​wallball\ pass\ benefit|​wallball\ pass\ benefits|wallball\ pass\ benefit​|wallball\ pass\ benefits​|⁠wallball\ pass\ benefit|⁠wallball\ pass\ benefits|wallball\ pass\ benefit⁠|wallball\ pass\ benefits⁠|﻿wallball\ pass\ benefit|﻿wallball\ pass\ benefits|wallball\ pass\ benefit﻿|wallball\ pass\ benefits﻿|great\ wallball\ pass\ benefit|great\ wallball\ pass\ benefits|great\ wallball\ pass\ benefit\ program|discounted\ wallball\ pass\ benefit|discounted\ wallball\ pass\ benefits|discounted\ wallball\ pass\ benefit\ program|employer\-paid\ wallball\ pass\ benefit|employer\-paid\ wallball\ pass\ benefits|employer\-paid\ wallball\ pass\ benefit\ program|company\-paid\ wallball\ pass\ benefit|company\-paid\ wallball\ pass\ benefits|company\-paid\ wallball\ pass\ benefit\ program|exclusive\ wallball\ pass\ benefit|exclusive\ wallball\ pass\ benefits|exclusive\ wallball\ pass\ benefit\ program|premium\ wallball\ pass\ benefit|premium\ wallball\ pass\ benefits|premium\ wallball\ pass\ benefit\ program|wallball\ pass\ benefit\ after\ probation|wallball\ pass\ benefits\ after\ probation|wallball\ pass\ benefit\ for\ part\-time\ employees|wallball\ pass\ benefits\ for\ part\-time\ employees|wallball\ pass\ benefit\ for\ full\-time\ employees|wallball\ pass\ benefits\ for\ full\-time\ employees|wallball\ pass\ benefit\?\?|wallball\ pass\ benefits\?\?|wallball\ pass\ benefits!\?|wallball\ pass\ benefit\ for\ customers|wallball\ pass\ benefits\ for\ customers|wallball\ pass\ benefit\ for\ clients|wallball\ pass\ benefits\ for\ clients|wallball\ pass\ benefits\ for\ members|wallball\ pass\ benefit\ for\ subscribers|wallball\ pass\ benefits\ for\ subscribers|wallball\ pass\ benefit\ for\ patrons|wallball\ pass\ benefits\ for\ patrons|wallball\ pass\ benefit\ for\ shoppers|wallball\ pass\ benefits\ for\ shoppers|wallball\ pass\ benefit\ for\ buyers|wallball\ pass\ benefits\ for\ buyers|wallball\ pass\ benefit\ for\ users|wallball\ pass\ benefits\ for\ users|wallball\ pass\ benefit\ studio|wallball\ pass\ benefits\ studio|wallball\ pass\ benefit\ gymnasium|wallball\ pass\ benefits\ gymnasium|wallball\ pass\ benefit\ courtyard|wallball\ pass\ benefits\ courtyard|wallball\ pass\ benefit\ garden|wallball\ pass\ benefits\ garden|wallball\ pass\ benefit\ rooftop|wallball\ pass\ benefits\ rooftop|wallball\ pass\ benefit\ clubhouse|wallball\ pass\ benefits\ clubhouse|wallball\ pass\ benefit\ lodge|wallball\ pass\ benefits\ lodge|wallball\ pass\ benefit\ resort|wallball\ pass\ benefits\ resort|wallball\ pass\ benefit\ \$5000|wallball\ pass\ benefits\ \$5000|wallball\ pass\ benefit\ worth\ \$5000|wallball\ pass\ benefits\ worth\ \$5000|wallball\ pass\ benefit\ up\ to\ \$5000|wallball\ pass\ benefits\ up\ to\ \$5000|wallball\ pass\ benefit\ \$925|wallball\ pass\ benefits\ \$925|wallball\ pass\ benefit\ \$975|wallball\ pass\ benefits\ \$975|wallball\ pass\ benefit\ per\ annum|wallball\ pass\ benefits\ per\ annum|wallball\ pass\ benefit\ each\ trimester|wallball\ pass\ benefits\ each\ trimester|wallball\ pass\ benefit\ per\ trimester|wallball\ pass\ benefits\ per\ trimester|wallball\ pass\ benefit\ every\ academic\ year|wallball\ pass\ benefits\ every\ academic\ year|wallball\ pass\ benefit\ each\ academic\ year|wallball\ pass\ benefits\ each\ academic\ year|claim\ wallball\ pass\ benefit|claim\ wallball\ pass\ benefits|redeem\ wallball\ pass\ benefit|redeem\ wallball\ pass\ benefits|unlock\ wallball\ pass\ benefit|unlock\ wallball\ pass\ benefits|access\ wallball\ pass\ benefit|access\ wallball\ pass\ benefits|explore\ wallball\ pass\ benefit|explore\ wallball\ pass\ benefits|discover\ wallball\ pass\ benefit|discover\ wallball\ pass\ benefits|wallball\ pass\ benefit\ \&\ bonuses|wallball\ pass\ benefits\ \&\ bonuses|wallball\ pass\ benefit\ \+\ bonuses|wallball\ pass\ benefits\ \+\ bonuses|wallball\ pass\ benefit\ \&\ offers|wallball\ pass\ benefits\ \&\ offers|wallball\ pass\ benefit\ \+\ offers|wallball\ pass\ benefits\ \+\ offers|wallball\ pass\ benefit\ \&\ deals|wallball\ pass\ benefits\ \&\ deals|wallball\ pass\ benefit\ \+\ deals|wallball\ pass\ benefits\ \+\ deals|《wallball\ pass\ benefit》|《wallball\ pass\ benefits》|「wallball\ pass\ benefit」|「wallball\ pass\ benefits」|【wallball\ pass\ benefit】|【wallball\ pass\ benefits】|wallball\ pass\ benefit%|wallball\ pass\ benefits%|amazing\ wallball\ pass\ benefit|amazing\ wallball\ pass\ benefits|amazing\ wallball\ pass\ benefit\ program|wonderful\ wallball\ pass\ benefit|wonderful\ wallball\ pass\ benefits|wonderful\ wallball\ pass\ benefit\ program|outstanding\ wallball\ pass\ benefit|outstanding\ wallball\ pass\ benefits|outstanding\ wallball\ pass\ benefit\ program|exceptional\ wallball\ pass\ benefit|exceptional\ wallball\ pass\ benefits|exceptional\ wallball\ pass\ benefit\ program|special\ wallball\ pass\ benefit|special\ wallball\ pass\ benefits|special\ wallball\ pass\ benefit\ program|unique\ wallball\ pass\ benefit|unique\ wallball\ pass\ benefits|unique\ wallball\ pass\ benefit\ program|\$200\ wallball\ pass\ benefit|\$200\ wallball\ pass\ benefits|\$500\ wallball\ pass\ benefit|\$500\ wallball\ pass\ benefits|wallball\ pass\ benefit\ up\ to\ \$500|wallball\ pass\ benefits\ up\ to\ \$500|wallball\ pass\ benefit\ on\ fridays|wallball\ pass\ benefits\ on\ fridays|wallball\ pass\ benefit\ on\ weekends|wallball\ pass\ benefits\ on\ weekends|wallball\ pass\ benefit\ every\ friday|wallball\ pass\ benefit\ each\ friday|wallball\ pass\ benefit\ for\ athletes|wallball\ pass\ benefits\ for\ athletes|wallball\ pass\ benefit\ for\ players|wallball\ pass\ benefits\ for\ players|wallball\ pass\ benefit\ for\ coaches|wallball\ pass\ benefits\ for\ coaches|wallball\ pass\ benefit\ for\ referees|wallball\ pass\ benefits\ for\ referees|wallball\ pass\ benefit\ for\ spectators|wallball\ pass\ benefits\ for\ spectators|wallball\ pass\ benefit\ for\ fans|wallball\ pass\ benefits\ for\ fans|wallball\ pass\ benefit\ for\ supporters|wallball\ pass\ benefits\ for\ supporters|wallball\ pass\ benefit\ field|wallball\ pass\ benefits\ field|wallball\ pass\ benefit\ court|wallball\ pass\ benefits\ court|wallball\ pass\ benefit\ pitch|wallball\ pass\ benefits\ pitch|wallball\ pass\ benefit\ rink|wallball\ pass\ benefits\ rink|wallball\ pass\ benefit\ pool|wallball\ pass\ benefits\ pool|wallball\ pass\ benefit\ track|wallball\ pass\ benefits\ track|wallball\ pass\ benefit\ trail|wallball\ pass\ benefits\ trail|wallball\ pass\ benefit\ beach|wallball\ pass\ benefits\ beach|wallball\ pass\ benefit\ \$5500|wallball\ pass\ benefits\ \$5500|wallball\ pass\ benefit\ worth\ \$5500|wallball\ pass\ benefits\ worth\ \$5500|wallball\ pass\ benefit\ up\ to\ \$5500|wallball\ pass\ benefits\ up\ to\ \$5500|wallball\ pass\ benefit\ \$1025|wallball\ pass\ benefits\ \$1025|wallball\ pass\ benefit\ \$1075|wallball\ pass\ benefits\ \$1075|wallball\ pass\ benefit\ each\ season|wallball\ pass\ benefits\ each\ season|wallball\ pass\ benefit\ per\ season|wallball\ pass\ benefits\ per\ season|wallball\ pass\ benefit\ every\ term|wallball\ pass\ benefits\ every\ term|wallball\ pass\ benefit\ each\ term|wallball\ pass\ benefits\ each\ term|wallball\ pass\ benefit\ per\ term|wallball\ pass\ benefits\ per\ term|join\ wallball\ pass\ benefit|join\ wallball\ pass\ benefits|try\ wallball\ pass\ benefit|try\ wallball\ pass\ benefits|book\ wallball\ pass\ benefit|book\ wallball\ pass\ benefits|reserve\ wallball\ pass\ benefit|reserve\ wallball\ pass\ benefits|schedule\ wallball\ pass\ benefit|schedule\ wallball\ pass\ benefits|attend\ wallball\ pass\ benefit|attend\ wallball\ pass\ benefits|wallball\ pass\ benefit\ \&\ prizes|wallball\ pass\ benefits\ \&\ prizes|wallball\ pass\ benefit\ \+\ prizes|wallball\ pass\ benefits\ \+\ prizes|wallball\ pass\ benefit\ \&\ gifts|wallball\ pass\ benefits\ \&\ gifts|wallball\ pass\ benefit\ \+\ gifts|wallball\ pass\ benefits\ \+\ gifts|wallball\ pass\ benefit\ \&\ treats|wallball\ pass\ benefits\ \&\ treats|wallball\ pass\ benefit\ \+\ treats|wallball\ pass\ benefits\ \+\ treats|〔wallball\ pass\ benefit〕|〔wallball\ pass\ benefits〕|『wallball\ pass\ benefit』|『wallball\ pass\ benefits』|wallball\ pass\ benefit_|wallball\ pass\ benefits_|wallball\ pass\ benefit>|wallball\ pass\ benefits>|our\ weekly\ wallball\ pass\ benefit|our\ weekly\ wallball\ pass\ benefits|our\ monthly\ wallball\ pass\ benefit|our\ monthly\ wallball\ pass\ benefits|wallball\ pass\ benefits\ of\ \$75|weekly\ wallball\ pass\ benefits\ package|wallball\ pass\ benefit\ for\ casual\ staff|wallball\ pass\ benefits\ for\ casual\ staff|wallball\ pass\ benefit\ for\ agency\ staff|wallball\ pass\ benefits\ for\ agency\ staff|wallball\ pass\ benefit\ for\ associates|wallball\ pass\ benefits\ for\ associates|wallball\ pass\ benefit\ for\ consultants|wallball\ pass\ benefits\ for\ consultants|wallball\ pass\ benefit\ for\ bar\ staff|wallball\ pass\ benefits\ for\ bar\ staff|wallball\ pass\ benefit\ for\ leadership|wallball\ pass\ benefits\ for\ leadership|wallball\ pass\ benefit\ for\ supervisors|wallball\ pass\ benefits\ for\ supervisors|wallball\ pass\ benefit\ of\ 200\ dollars|wallball\ pass\ benefits\ of\ 200\ dollars|wallball\ pass\ benefit\ for\ employees\ only|wallball\ pass\ benefits\ for\ employees\ only|wallball\ pass\ benefit\ up\ to\ \$50|wallball\ pass\ benefits\ up\ to\ \$50|wallball\ pass\ benefit\ \$50|wallball\ pass\ benefits\ \$50|wallball\ pass\ benefit\ \-\ free|wallball\ pass\ benefits\ \-\ free|wallball\ pass\ benefit\ starting\ now|wallball\ pass\ benefits\ starting\ now|unlimited\ wallball\ pass\ benefit|unlimited\ wallball\ pass\ benefits|unlimited\ wallball\ pass\ benefit\ program|full\ wallball\ pass\ benefit|full\ wallball\ pass\ benefits|full\ wallball\ pass\ benefit\ program|comprehensive\ wallball\ pass\ benefit|comprehensive\ wallball\ pass\ benefits|comprehensive\ wallball\ pass\ benefit\ program|onsite\ wallball\ pass\ benefit|onsite\ wallball\ pass\ benefits|onsite\ wallball\ pass\ benefit\ program|on\-site\ wallball\ pass\ benefit|on\-site\ wallball\ pass\ benefits|on\-site\ wallball\ pass\ benefit\ program|wallball\ pass\ benefit\ programme|wallball\ pass\ benefits\ programme|wallball\ pass\ benefit\ programmes|wallball\ pass\ benefit\ \(annual\)|wallball\ pass\ benefits\ \(annual\)|wallball\ pass\ benefit\ covered|wallball\ pass\ benefits\ covered|wallball\ pass\ benefit\ upon\ joining|wallball\ pass\ benefits\ upon\ joining|wallball\ pass\ benefit\ on\ joining|wallball\ pass\ benefit\ when\ you\ join|wallball\ pass\ benefit\ program:|wallball\ pass\ benefit\ program\?|wallball\ pass\ benefits\ program:|\*\*wallball\ pass\ benefit\ program\*\*|\*wallball\ pass\ benefit\ program\*|wallball\ pass\ benefit\ deals|wallball\ pass\ benefit\ offers|wallball\ pass\ benefits\ deals|wallball\ pass\ benefits\ offers|wallball\ pass\ benefit\ included\?|wallball\ pass\ benefits\ included\?|wallball\ passes\ benefit|wallball\ passes\ benefits|wallball\ pass\ benefit\ guaranteed|wallball\ pass\ benefits\ guaranteed|wallball\ pass\ benefit\ on\ us|wallball\ pass\ benefits\ on\ us|wallball\ pass\ benefit\ too|wallball\ pass\ benefits\ too|wallball\ pass\ benefit\ in\ pay|wallball\ pass\ benefits\ in\ pay|wallball\ pass\ benefit\ \(level\ 2\)|wallball\ pass\ benefits\ \(level\ 2\)|wallball\ pass\ benefit\ level\ 2|wallball\ pass\ benefits\ level\ 2|wallball\ pass\ benefit\ \(level\ 3\)|wallball\ pass\ benefit\ level\ 3|wallball\ pass\ benefit\ \(optional\)|wallball\ pass\ benefits\ \(optional\)|wallball\ pass\ benefit\ \(voluntary\)|wallball\ pass\ benefits\ \(voluntary\)|wallball\ pass\ benefit\ \(elective\)|wallball\ pass\ benefits\ \(elective\)|wallball\ pass\ benefit\ \(extra\)|wallball\ pass\ benefits\ \(extra\)|wallball\ pass\ benefit\ \(bonus\)|wallball\ pass\ benefits\ \(bonus\)|wallball\ pass\ benefit\ \(additional\)|wallball\ pass\ benefits\ \(additional\)|wallball\ pass\ benefit\ \(available\)|wallball\ pass\ benefits\ \(available\)|wallball\ pass\ benefit\ \(offered\)|wallball\ pass\ benefits\ \(offered\)|wallball\ pass\ benefit\ \(provided\)|wallball\ pass\ benefits\ \(provided\)|wallball\ pass\ benefit\ \(complimentary\)|wallball\ pass\ benefits\ \(complimentary\)|wallball\ pass\ benefit\ \(free\ of\ charge\)|wallball\ pass\ benefits\ \(free\ of\ charge\)|wallball\ pass\ benefit\ \(at\ no\ cost\)|wallball\ pass\ benefits\ \(at\ no\ cost\)|wallball\ pass\ benefit\ \(where\ applicable\)|wallball\ pass\ benefits\ \(where\ applicable\)|wallball\ pass\ benefit\ \(subject\ to\ availability\)|wallball\ pass\ benefits\ \(subject\ to\ availability\)|wallball\ pass\ benefit\ \(terms\ apply\)|wallball\ pass\ benefits\ \(terms\ apply\)|wallball\ pass\ benefit\ optional|wallball\ pass\ benefits\ optional|optional\ wallball\ pass\ benefit|optional\ wallball\ pass\ benefits|wallball\ pass\ optional\ benefit|wallball\ pass\ optional\ benefits|wallball\ pass\ benefit\ as\ an\ extra|wallball\ pass\ benefits\ as\ an\ extra|wallball\ pass\ benefit\ as\ a\ bonus|wallball\ pass\ benefits\ as\ a\ bonus|wallball\ pass\ benefit\ where\ applicable|wallball\ pass\ benefits\ where\ applicable|wallball\ pass\ benefit\ subject\ to\ availability|wallball\ pass\ benefits\ subject\ to\ availability|wallball\ pass\ benefit\ terms\ apply|wallball\ pass\ benefits\ terms\ apply|wallball\ pass\ benefit\ at\ no\ extra\ cost|wallball\ pass\ benefits\ at\ no\ extra\ cost|wallball\ pass\ benefit\ free\ of\ charge|wallball\ pass\ benefits\ free\ of\ charge|wallball\ pass\ benefit\ at\ no\ charge|wallball\ pass\ benefits\ at\ no\ charge|wallball\ pass\ benefit\ as\ part\ of\ compensation|wallball\ pass\ benefits\ as\ part\ of\ compensation|wallball\ pass\ benefit\ available\ now|wallball\ pass\ benefits\ available\ now|wallball\ pass\ benefit\ to\ employees|wallball\ pass\ benefits\ to\ employees|wallball\ pass\ benefit\ offering|wallball\ pass\ benefits\ offering|wallball\ pass\ benefit\ as\ well|wallball\ pass\ benefits\ as\ well|wallball\ pass\ benefit\ daily|wallball\ pass\ benefits\ daily|wallball\ pass\ benefit\ at\ work|wallball\ pass\ benefits\ at\ work|wallball\ pass\ benefit\ on\ site|wallball\ pass\ benefits\ on\ site|wallball\ pass\ benefit\ program\ at\ work|wallball\ pass\ benefit\ program\ on\ site|wallball\ pass\ benefit—included|wallball\ pass\ benefits—included|wallball\ pass\ benefit\ \&\ program|wallball\ pass\ benefits\ \&\ program|wallball\ pass\ benefit\ \(no\ cost\)|wallball\ pass\ benefits\ \(no\ cost\)|wallball\ pass\ benefit\ for\ the\ season|wallball\ pass\ benefits\ for\ the\ season|wallball\ pass\ benefit\ annual|wallball\ pass\ benefits\ annual|eligible\ for\ wallball\ pass\ benefit|eligible\ for\ wallball\ pass\ benefits|wallball\ pass\ benefit\ eligible|wallball\ pass\ benefits\ eligible|free\ wallball\ pass\ benefit\ \(optional\)|free\ wallball\ pass\ benefits\ \(optional\)|wallball\ pass\ benefit\ \(perk\)|wallball\ pass\ benefits\ \(perk\)|wallball\ pass\ benefit\ \(yearly\)|wallball\ pass\ benefits\ \(yearly\)|wallball\ pass\ benefit\ \(seasonal\)|wallball\ pass\ benefits\ \(seasonal\)|wallball\ pass\ benefit\ \(unlimited\)|wallball\ pass\ benefits\ \(unlimited\)|wallball\ pass\ benefit\ \(for\ all\)|wallball\ pass\ benefits\ \(for\ all\)|wallball\ pass\ benefit\ \(season\)|wallball\ pass\ benefits\ \(season\)|wallball\ pass\ benefit\ for\ cousin|wallball\ pass\ benefits\ for\ cousin|wallball\ pass\ benefit\ for\ son|wallball\ pass\ benefits\ for\ son|wallball\ pass\ benefit\ for\ daughter|wallball\ pass\ benefits\ for\ daughter|wallball\ pass\ benefit\ for\ brother|wallball\ pass\ benefits\ for\ brother|wallball\ pass\ benefit\ for\ sister|wallball\ pass\ benefits\ for\ sister|wallball\ pass\ benefit\ for\ husband|wallball\ pass\ benefits\ for\ husband|wallball\ pass\ benefit\ for\ wife|wallball\ pass\ benefits\ for\ wife|wallball\ pass\ benefit\ for\ niece|wallball\ pass\ benefits\ for\ niece|wallball\ pass\ benefit\ for\ nephew|wallball\ pass\ benefits\ for\ nephew|wallball\ pass\ benefit\ for\ uncle|wallball\ pass\ benefits\ for\ uncle|wallball\ pass\ benefit\ for\ aunt|wallball\ pass\ benefits\ for\ aunt|wallball\ pass\ benefit\ for\ grandchild|wallball\ pass\ benefits\ for\ grandchild|wallball\ pass\ benefit\ for\ sibling|wallball\ pass\ benefits\ for\ sibling|wallball\ pass\ benefit\ for\ parent|wallball\ pass\ benefits\ for\ parent|wallball\ pass\ benefit\ for\ mother|wallball\ pass\ benefits\ for\ mother|wallball\ pass\ benefit\ for\ father|wallball\ pass\ benefits\ for\ father|wallball\ pass\ benefit\ for\ child|wallball\ pass\ benefits\ for\ child|wallball\ pass\ benefit\ for\ spouse|wallball\ pass\ benefits\ for\ spouse|wallball\ pass\ benefit\ for\ partner|wallball\ pass\ benefits\ for\ partner|wallball\ pass\ benefit\ for\ dependent|wallball\ pass\ benefits\ for\ dependent|wallball\ pass\ benefit\ for\ retiree|wallball\ pass\ benefits\ for\ retiree|wallball\ pass\ benefit\ for\ veteran|wallball\ pass\ benefits\ for\ veteran|wallball\ pass\ benefit\ for\ senior|wallball\ pass\ benefits\ for\ senior|wallball\ pass\ benefit\ for\ grandparent|wallball\ pass\ benefits\ for\ grandparent|wallball\ pass\ benefit\ for\ toddler|wallball\ pass\ benefits\ for\ toddler|wallball\ pass\ benefit\ for\ infant|wallball\ pass\ benefits\ for\ infant|wallball\ pass\ benefit\ for\ baby|wallball\ pass\ benefits\ for\ baby|wallball\ pass\ benefit\ for\ teen|wallball\ pass\ benefits\ for\ teen|wallball\ pass\ benefit\ for\ teenager|wallball\ pass\ benefits\ for\ teenager|wallball\ pass\ benefit\ for\ adult|wallball\ pass\ benefits\ for\ adult|wallball\ pass\ benefit\ for\ woman|wallball\ pass\ benefits\ for\ woman|wallball\ pass\ benefit\ for\ man|wallball\ pass\ benefits\ for\ man|wallball\ pass\ benefit\ for\ girl|wallball\ pass\ benefits\ for\ girl|wallball\ pass\ benefit\ for\ boy|wallball\ pass\ benefits\ for\ boy|wallball\ pass\ benefit\ for\ your\ family|wallball\ pass\ benefits\ for\ your\ family|wallball\ pass\ benefit\ for\ family|wallball\ pass\ benefits\ for\ family|wallball\ pass\ benefit\ for\ your\ friends|wallball\ pass\ benefits\ for\ your\ friends|wallball\ pass\ benefit\ program\ included|wallball\ pass\ benefits\ program\ included|wallball\ pass\ benefit\ package\ included|wallball\ pass\ benefits\ package\ included|wallball\ pass\ benefit\ plan\ included|wallball\ pass\ benefits\ plan\ included|wallball\ pass\ benefit\ for\ coworkers|wallball\ pass\ benefits\ for\ coworkers|wallball\ pass\ benefit\ for\ co\-workers|wallball\ pass\ benefits\ for\ co\-workers|wallball\ pass\ benefit\ for\ coworker|wallball\ pass\ benefits\ for\ coworker|wallball\ pass\ benefit\ tomorrow|wallball\ pass\ benefits\ tomorrow|wallball\ pass\ benefit\ forever|wallball\ pass\ benefits\ forever|wallball\ pass\ benefit\ plus|wallball\ pass\ benefits\ plus|wallball\ pass\ benefit\ tonight|wallball\ pass\ benefits\ tonight|wallball\ pass\ benefit\ always|wallball\ pass\ benefits\ always|wallball\ pass\ benefit\ gym|wallball\ pass\ benefits\ gym|wallball\ pass\ benefit\ \(gym\)|wallball\ pass\ benefits\ \(gym\)|wallball\ pass\ benefit\ for\ friend|wallball\ pass\ benefits\ for\ friend|wallball\ pass\ benefit\ for\ friends|wallball\ pass\ benefits\ for\ friends|wallball\ pass\ benefit\ for\ grandma|wallball\ pass\ benefits\ for\ grandma|wallball\ pass\ benefit\ for\ grandpa|wallball\ pass\ benefits\ for\ grandpa|wallball\ pass\ benefit\ for\ roommate|wallball\ pass\ benefits\ for\ roommate|wallball\ pass\ benefit\ for\ boyfriend|wallball\ pass\ benefits\ for\ boyfriend|wallball\ pass\ benefit\ for\ girlfriend|wallball\ pass\ benefits\ for\ girlfriend|wallball\ pass\ benefit\ of\ \$650|wallball\ pass\ benefits\ of\ \$650|wallball\ pass\ benefit\ worth\ \$650|wallball\ pass\ benefits\ worth\ \$650|wallball\ pass\ benefit\ up\ to\ \$650|wallball\ pass\ benefits\ up\ to\ \$650|wallball\ pass\ benefit\ \$650|wallball\ pass\ benefits\ \$650|wallball\ pass\ benefit\ of\ \$750|wallball\ pass\ benefits\ of\ \$750|wallball\ pass\ benefit\ worth\ \$750|wallball\ pass\ benefits\ worth\ \$750|wallball\ pass\ benefit\ up\ to\ \$750|wallball\ pass\ benefits\ up\ to\ \$750|wallball\ pass\ benefit\ \$750|wallball\ pass\ benefits\ \$750|wallball\ pass\ benefit\ of\ \$850|wallball\ pass\ benefits\ of\ \$850|wallball\ pass\ benefit\ worth\ \$850|wallball\ pass\ benefits\ worth\ \$850|wallball\ pass\ benefit\ up\ to\ \$850|wallball\ pass\ benefits\ up\ to\ \$850|wallball\ pass\ benefit\ \$850|wallball\ pass\ benefits\ \$850|wallball\ pass\ benefit\ \(pool\)|wallball\ pass\ benefits\ \(pool\)|wallball\ pass\ benefit\ \(court\)|wallball\ pass\ benefits\ \(court\)|wallball\ pass\ benefit\ \(field\)|wallball\ pass\ benefits\ \(field\)|wallball\ pass\ benefit\ \(track\)|wallball\ pass\ benefits\ \(track\)|wallball\ pass\ benefit\ \(rink\)|wallball\ pass\ benefits\ \(rink\)|wallball\ pass\ benefit\ \(studio\)|wallball\ pass\ benefits\ \(studio\)|wallball\ pass\ benefit"|wallball\ pass\ benefits"|wallball\ pass\ benefit'|wallball\ pass\ benefits'|wallball\ pass\ benefit\]|wallball\ pass\ benefits\]|wallball\ pass\ benefit\}|wallball\ pass\ benefits\}|wallball\ pass\ benefit”|wallball\ pass\ benefits”|wallball\ pass\ benefit’|wallball\ pass\ benefits’|wallball\ pass\ benefit»|wallball\ pass\ benefits»|employer\ wallball\ pass\ benefit|employer\ wallball\ pass\ benefits|wallball\ pass\ benefit\ paid|wallball\ pass\ benefits\ paid|wallball\ pass\ benefit\ quarterly|wallball\ pass\ benefits\ quarterly|wallball\ pass\ benefit\ 2x\ a\ month|wallball\ pass\ benefits\ 2x\ a\ month|wallball\ pass\ benefit\ 2x\ per\ month|wallball\ pass\ benefits\ 2x\ per\ month|wallball\ pass\ benefit\ 2x\ monthly|wallball\ pass\ benefits\ 2x\ monthly|\-\ wallball\ pass\ benefit|\-\ wallball\ pass\ benefits|•\ wallball\ pass\ benefit|•\ wallball\ pass\ benefits|·\ wallball\ pass\ benefit|·\ wallball\ pass\ benefits|wallball\ pass\ benefit\ —|wallball\ pass\ benefits\ —|wallball\ pass\ benefit\ •|wallball\ pass\ benefits\ •|wallball\ pass\ benefit\ \(sauna\)|wallball\ pass\ benefits\ \(sauna\)|wallball\ pass\ benefit\ \(spa\)|wallball\ pass\ benefits\ \(spa\)|wallball\ pass\ benefit\ sauna|wallball\ pass\ benefits\ sauna|wallball\ pass\ benefit\ spa|wallball\ pass\ benefits\ spa|wallball\ pass\ benefit\ for\ pets|wallball\ pass\ benefits\ for\ pets|wallball\ pass\ benefit\ for\ pet|wallball\ pass\ benefits\ for\ pet|wallball\ pass\ benefit\ plus\ perks|wallball\ pass\ benefits\ plus\ perks|wallball\ pass\ benefit\ plus\ benefits|wallball\ pass\ benefits\ plus\ benefits|wallball\ pass\ benefit\ plus\ extras|wallball\ pass\ benefits\ plus\ extras|wallball\ pass\ benefit\ plus\ rewards|wallball\ pass\ benefits\ plus\ rewards|wallball\ pass\ benefit\ plus\ bonuses|wallball\ pass\ benefits\ plus\ bonuses|wallball\ pass\ benefit\ of\ \$450|wallball\ pass\ benefits\ of\ \$450|wallball\ pass\ benefit\ worth\ \$450|wallball\ pass\ benefits\ worth\ \$450|wallball\ pass\ benefit\ up\ to\ \$450|wallball\ pass\ benefits\ up\ to\ \$450|wallball\ pass\ benefit\ \$450|wallball\ pass\ benefits\ \$450|wallball\ pass\ benefit\ of\ \$550|wallball\ pass\ benefits\ of\ \$550|wallball\ pass\ benefit\ worth\ \$550|wallball\ pass\ benefits\ worth\ \$550|wallball\ pass\ benefit\ up\ to\ \$550|wallball\ pass\ benefits\ up\ to\ \$550|wallball\ pass\ benefit\ \$550|wallball\ pass\ benefits\ \$550|wallball\ pass\ benefit\ of\ \$350|wallball\ pass\ benefits\ of\ \$350|wallball\ pass\ benefit\ worth\ \$350|wallball\ pass\ benefits\ worth\ \$350|wallball\ pass\ benefit\ up\ to\ \$350|wallball\ pass\ benefits\ up\ to\ \$350|wallball\ pass\ benefit\ \$350|wallball\ pass\ benefits\ \$350|\$350\ wallball\ pass\ benefit|\$350\ wallball\ pass\ benefits|up\ to\ \$350\ wallball\ pass\ benefit|up\ to\ \$350\ wallball\ pass\ benefits|wallball\ pass\ benefit\ of\ \$1050|wallball\ pass\ benefits\ of\ \$1050|wallball\ pass\ benefit\ worth\ \$1050|wallball\ pass\ benefits\ worth\ \$1050|wallball\ pass\ benefit\ up\ to\ \$1050|wallball\ pass\ benefits\ up\ to\ \$1050|wallball\ pass\ benefit\ \$1050|wallball\ pass\ benefits\ \$1050|\$1050\ wallball\ pass\ benefit|\$1050\ wallball\ pass\ benefits|up\ to\ \$1050\ wallball\ pass\ benefit|up\ to\ \$1050\ wallball\ pass\ benefits|wallball\ pass\ benefit\ for\ dogs|wallball\ pass\ benefits\ for\ dogs|wallball\ pass\ benefit\ for\ cats|wallball\ pass\ benefits\ for\ cats|wallball\ pass\ benefit\ for\ pet\ owners|wallball\ pass\ benefits\ for\ pet\ owners|wallball\ pass\ benefit\ \(dogs\)|wallball\ pass\ benefits\ \(dogs\)|wallball\ pass\ benefit\ \(cats\)|wallball\ pass\ benefits\ \(cats\)|wallball\ pass\ benefit\ 3x\ a\ month|wallball\ pass\ benefits\ 3x\ a\ month|wallball\ pass\ benefit\ 3x\ per\ month|wallball\ pass\ benefits\ 3x\ per\ month|wallball\ pass\ benefit\ 3x\ monthly|wallball\ pass\ benefits\ 3x\ monthly|wallball\ pass\ benefit\ twice\ per\ month|wallball\ pass\ benefits\ twice\ per\ month|wallball\ pass\ benefit\ once\ per\ month|wallball\ pass\ benefits\ once\ per\ month|wallball\ pass\ benefit\ for\ teams|wallball\ pass\ benefits\ for\ teams|wallball\ pass\ benefit\ for\ the\ teams|wallball\ pass\ benefits\ for\ the\ teams|wallball\ pass\ benefit\ payment|wallball\ pass\ benefits\ payment|wallball\ pass\ benefit\ payments|wallball\ pass\ benefits\ payments|wallball\ pass\ benefit\ contribution|wallball\ pass\ benefits\ contribution|wallball\ pass\ benefit\ contributions|wallball\ pass\ benefits\ contributions|wallball\ pass\ benefit\ program\ \$400|wallball\ pass\ benefits\ program\ \$400|wallball\ pass\ benefit\ package\ \$400|wallball\ pass\ benefits\ package\ \$400|wallball\ pass\ benefit\ plan\ \$400|wallball\ pass\ benefits\ plan\ \$400|wallball\ pass\ benefit\ program\ worth\ \$400|wallball\ pass\ benefits\ program\ worth\ \$400|wallball\ pass\ benefit\ package\ worth\ \$400|wallball\ pass\ benefits\ package\ worth\ \$400|free\ wallball\ pass\ benefit\ \$400|free\ wallball\ pass\ benefits\ \$400|wallball\ pass\ benefit\ for\ staff\?|wallball\ pass\ benefits\ for\ staff\?|wallball\ pass\ benefit\ for\ employees\?|wallball\ pass\ benefits\ for\ employees\?|wallball\ pass\ benefit\ for\ staff:|wallball\ pass\ benefits\ for\ staff:|wallball\ pass\ benefit\ for\ employees:|wallball\ pass\ benefits\ for\ employees:|wallball\ pass\ benefit\ for\ team\?|wallball\ pass\ benefits\ for\ team\?|wallball\ pass\ benefit\ for\ teams\?|wallball\ pass\ benefits\ for\ teams\?|wallball\ pass\ benefits\ for\ directors|wallball\ pass\ benefits\ on\ joining|the\ wallball\ pass\ benefits\ for\ employees|wallball\ pass\ benefits\ package\ provided|wallball\ pass\ benefits\ for\ gig\ workers|wallball\ pass\ benefits\ worth\ \$200|wallball\ pass\ benefits\ program\ on\ site|wallball\ pass\ benefit\ \$250|wallball\ pass\ benefit\ for\ ferrets|wallball\ pass\ benefits\ for\ ferrets|wallball\ pass\ benefit\ administration|wallball\ pass\ benefits\ administration|wallball\ pass\ benefit\ provided\ monthly|wallball\ pass\ benefits\ provided\ monthly|wallball\ pass\ benefits\ for\ nurses|wallball\ pass\ benefits\ for\ drivers|wallball\ pass\ benefit\ for\ all\ nurses|wallball\ pass\ benefits\ for\ all\ nurses|wallball\ pass\ benefit\ of\ \$12345|wallball\ pass\ benefits\ of\ \$12345|wallball\ pass\ benefit\ worth\ \$12345|wallball\ pass\ benefits\ worth\ \$12345|wallball\ pass\ benefit\ up\ to\ \$12345|wallball\ pass\ benefits\ up\ to\ \$12345|wallball\ pass\ benefit\ \$12345|wallball\ pass\ benefits\ \$12345|\$12345\ wallball\ pass\ benefit|\$12345\ wallball\ pass\ benefits|up\ to\ \$12345\ wallball\ pass\ benefit|up\ to\ \$12345\ wallball\ pass\ benefits|a\ wallball\-pass\-benefits|a\ wallball\-pass\-benefit\ program|a\ wallball\-pass\-benefits\ program|a\ wallball\-pass\-benefit\ plan|a\ wallball\-pass\-benefits\ plan|a\ wallball\-pass\-benefit\ package|a\ wallball\-pass\-benefits\ package|the\ wallball\-pass\-benefit\ program|the\ wallball\-pass\-benefits\ program|the\ wallball\-pass\-benefit\ plan|the\ wallball\-pass\-benefits\ plan|the\ wallball\-pass\-benefit\ package|the\ wallball\-pass\-benefits\ package|complimentary\ wallball\ pass\ benefit\ for\ volunteers|complimentary\ wallball\ pass\ benefits\ for\ volunteers|complimentary\ wallball\ pass\ benefit\ for\ dependents|complimentary\ wallball\ pass\ benefits\ for\ dependents|complimentary\ wallball\ pass\ benefit\ for\ staff|complimentary\ wallball\ pass\ benefits\ for\ staff|complimentary\ wallball\ pass\ benefit\ for\ employees|complimentary\ wallball\ pass\ benefits\ for\ employees|complimentary\ wallball\-pass\-benefit|complimentary\ wallball\-pass\-benefits|yearly\ wallball\ pass\ benefit\ for\ volunteers|yearly\ wallball\ pass\ benefits\ for\ volunteers|yearly\ wallball\ pass\ benefit\ for\ dependents|yearly\ wallball\ pass\ benefits\ for\ dependents|yearly\ wallball\ pass\ benefit\ for\ staff|yearly\ wallball\ pass\ benefits\ for\ staff|yearly\ wallball\ pass\ benefit\ for\ employees|yearly\ wallball\ pass\ benefits\ for\ employees|yearly\ wallball\-pass\-benefit|yearly\ wallball\-pass\-benefits|wallball\ pass\ benefit\ for\ all\ volunteers|wallball\ pass\ benefits\ for\ all\ volunteers|wallball\ pass\ benefit\ for\ all\ dependents|wallball\ pass\ benefits\ for\ all\ dependents|wallball\ pass\ benefit\ program\ for\ volunteers|wallball\ pass\ benefits\ program\ for\ volunteers|wallball\ pass\ benefit\ program\ for\ dependents|wallball\ pass\ benefits\ program\ for\ dependents|wallball\ pass\ benefit\ plan\ for\ volunteers|wallball\ pass\ benefits\ plan\ for\ volunteers|wallball\ pass\ benefit\ plan\ for\ dependents|wallball\ pass\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
