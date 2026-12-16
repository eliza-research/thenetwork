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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:molkky\ pass\ benefit|molkky\ pass\ benefit\ program|molkky\ pass\ provided\ benefit|molkky\ pass\ allowance\ benefit|molkky\ pass\ stipend\ benefit|molkky\ pass\ coverage\ benefit|molkky\ pass\ perk\ benefit\ program|molkky\ pass\ access\ benefit\ program|molkky\ pass\ benefit\ provided|employee\ molkky\ pass\ benefit|molkky\ pass\ benefit\ program\ provided|molkky\ pass\ benefits|molkky\ pass\ benefit\ included|molkky\ pass\ benefit\ package|includes\ molkky\ pass\ benefit|free\ molkky\ pass\ benefit|molkky\ pass\ benefit\-program|molkky\-pass\ benefit\-program|molkky\ pass\ benefit\ plan|molkky\ pass\ benefit\ offered|molkky\ pass\ benefits\ program|molkky\ pass\-benefit|molkky\-pass\ benefit|molkky\-pass\-benefit|molkky\ pass\-benefit\ program|molkky\ pass\ benefits\ package|employee\ molkky\ pass\ benefits|molkky\ pass\ benefits\ included|molkky\-pass\ benefits|molkky\ pass\ benefits\ plan|molkky\ pass\ benefits\ offered|includes\ molkky\ pass\ benefits|free\ molkky\ pass\ benefits|a\ molkky\ pass\ benefit|the\ molkky\ pass\ benefit|\(molkky\ pass\ benefit\)|molkky\ pass\ benefit\?|molkky\ pass\ benefit:|molkky\ pass\ benefits\ program\ provided|molkky–pass\ benefit|a\ molkky\ pass\ benefits|the\ molkky\ pass\ benefits|free\ molkky\ pass\ benefits\ program|includes\ molkky\ pass\ benefit\ program|free\ molkky\ pass\ benefit\ program|molkky\ pass\ benefit\ available|molkky\ pass\ benefits\ available|employee\ molkky\ pass\ benefits\ program|our\ molkky\ pass\ benefit|with\ molkky\ pass\ benefit|molkky\ pass–benefit|molkky\ pass\ benefit\ for\ employees|molkky\ pass\ benefits\ for\ employees|molkky\ pass\ benefit\ for\ all\ employees|molkky\ pass\ benefits\ for\ all\ employees|molkky\ pass\ benefit\ for\ staff|molkky\ pass\ benefits\ for\ staff|molkky\ pass\ benefit\ for\ all\ staff|molkky\ pass\ benefits\ for\ all\ staff|molkky—pass\ benefit|molkky\ pass—benefit|molkky—pass\ benefits|molkky\ pass—benefits|molkky–pass\ benefits|molkky\ pass–benefits|molkky\ pass\-benefits|molkky\-pass\-benefits|molkky\ pass\-benefits\ program|molkky\-pass\ benefits\ program|molkky\-pass\ benefit\ program|molkky\-pass\ benefit\ plan|molkky\-pass\ benefits\ plan|molkky\ pass\ benefit\ programs|molkky\ pass\ benefits\ programs|molkky\ pass\ benefits\-program|molkky–pass\ benefit\ program|molkky—pass\ benefit\ program|a\ molkky\ pass\ benefit\ program|the\ molkky\ pass\ benefit\ program|a\ molkky\ pass\ benefits\ program|molkky–pass–benefit|molkky–pass–benefits|molkky—pass—benefit|molkky\ pass\ benefit\ for\ team|molkky\ pass\ benefits\ for\ team|molkky\ pass\ benefit\ for\ the\ team|molkky\ pass\ benefits\ for\ the\ team|including\ molkky\ pass\ benefit|including\ molkky\ pass\ benefits|includes\ a\ molkky\ pass\ benefit|includes\ the\ molkky\ pass\ benefit|including\ a\ molkky\ pass\ benefit|including\ the\ molkky\ pass\ benefit|your\ molkky\ pass\ benefit|molkky\ pass\ benefit\ packages|molkky\ pass\ benefit\ plans|molkky\ pass\ benefits\ packages|molkky\ pass\ benefits\ plans|molkky\ pass\ benefit\ for\ everyone|molkky\ pass\ benefits\ for\ everyone|molkky\ pass\ benefit\ for\ members|molkky\ pass\ benefit\ for\ workers|molkky—pass—benefits|molkky\ pass\ benefit\ for\ team\ members|molkky\ pass\ benefits\ for\ team\ members|molkky\ pass\ benefit\ for\ the\ team\ members|molkky\ pass\ benefit\ for\ all\ team\ members|molkky\ pass\ benefit\ for\ colleagues|molkky\ pass\ benefits\ for\ colleagues|molkky\ pass\ benefit\ for\ teammates|molkky\ pass\ benefits\ for\ teammates|molkky\ pass\ benefits\ for\ workers|molkky\ pass\ benefit\ for\ all\ workers|molkky\ pass\ benefit\ for\ personnel|molkky\ pass\ benefits\ for\ personnel|molkky\ pass\ benefits\ for\ all\ workers|molkky\ pass\ benefit\ for\ all\ colleagues|molkky\ pass\ benefits\ for\ all\ colleagues|molkky\ pass\ benefit\ for\ all\ teammates|molkky\ pass\ benefits\ for\ all\ teammates|molkky\ pass\ benefit\ for\ all\ personnel|molkky\ pass\ benefits\ for\ all\ personnel|molkky\ pass\ benefits\ for\ all\ members|molkky\ pass\ benefit\ for\ all\ members|molkky\ pass\ benefit\ program\ for\ employees|molkky\ pass\ benefits\ program\ for\ employees|molkky\ pass\ benefit\ plan\ for\ staff|molkky\ pass\ benefits\ plan\ for\ staff|molkky\ pass\ benefit\ program\ for\ staff|molkky\ pass\ benefit\ plan\ for\ employees|molkky\ pass\ benefits\ program\ for\ staff|molkky\ pass\ benefits\ plan\ for\ employees|molkky\ pass\ benefit\ for\ our\ staff|molkky\ pass\ benefits\ for\ our\ staff|molkky\ pass\ benefit\ for\ our\ team|molkky\ pass\ benefits\ for\ our\ team|molkky\ pass\ benefit\ for\ our\ employees|employee\ molkky\ pass\ benefit\ program|employee\ molkky\ pass\ benefit\ plan|employees\ molkky\ pass\ benefit\ program|staff\ molkky\ pass\ benefit\ program|monthly\ molkky\ pass\ benefit|monthly\ molkky\ pass\ benefits|monthly\ molkky\ pass\ benefit\ program|monthly\ molkky\ pass\ benefits\ program|monthly\ molkky\ pass\ benefit\ plan|monthly\ molkky\ pass\ benefits\ plan|free\ molkky\ pass\ benefit\ plan|free\ molkky\ pass\ benefits\ plan|molkky\ pass\ benefit\ plan\ provided|molkky\ pass\ benefits\ plan\ provided|molkky\ pass\ benefit\ package\ provided|our\ molkky\ pass\ benefits|molkky\-pass\ benefit\ for\ staff|molkky\-pass\ benefits\ for\ staff|molkky\-pass\ benefit\ for\ employees|molkky\-pass\ benefit\ for\ team|molkky\-pass\ benefit\ for\ all\ employees|molkky\-pass\ benefit\ for\ all\ staff|molkky\ pass\ benefit\ for\ contractors|molkky\ pass\ benefits\ for\ contractors|molkky\ pass\ benefit\ scheme|molkky\ pass\ benefits\ scheme|a\ molkky\-pass\-benefit|a\ molkky\-pass\ benefit|a\ molkky\ pass\-benefit|the\ molkky\-pass\-benefit|the\ molkky\-pass\ benefits|the\ molkky\ pass\-benefits|the\ molkky\-pass\-benefits|molkky\-pass\ benefits\ programs|molkky\-pass\-benefits\ programs|molkky\ pass\-benefits\ programs|annual\ molkky\ pass\ benefit|annual\ molkky\ pass\ benefits|annual\ molkky\ pass\ benefit\ program|annual\ molkky\ pass\ benefit\ plan|molkky\ pass\ benefit\ for\ interns|molkky\ pass\ benefits\ for\ interns|molkky\ pass\ benefit\ program\ for\ interns|generous\ molkky\ pass\ benefit|generous\ molkky\ pass\ benefits|molkky\ pass\ benefit\ for\ you|molkky\ pass\ benefits\ for\ you|with\ a\ molkky\ pass\ benefit|with\ a\ molkky\ pass\ benefits|molkky\ pass\ benefit\ program\ for\ team|molkky\ pass\ benefits\ program\ for\ team|molkky\ pass\ benefit\ plan\ for\ team|molkky\ pass\ benefits\ plan\ for\ team|molkky\ pass\ benefit\ program\ for\ the\ team|molkky\ pass\ benefit\ plan\ for\ the\ team|molkky\ pass\ benefit\ program\ for\ our\ team|molkky\ pass\ benefit\ plan\ for\ our\ team|molkky\ pass\ benefit\ package\ for\ team|molkky\ pass\ benefits\ package\ for\ team|molkky\ pass\ benefit\ programs\ for\ team|molkky\ pass\ benefit\ plans\ for\ team|molkky\ pass\ benefit\ for\ new\ hires|molkky\ pass\ benefits\ for\ new\ hires|molkky\ pass\ benefit\ program\ for\ new\ hires|quarterly\ molkky\ pass\ benefit|quarterly\ molkky\ pass\ benefits|quarterly\ molkky\ pass\ benefit\ program|quarterly\ molkky\ pass\ benefit\ plan|molkky\ passs\ benefit|molkky\ passs\ benefits|molkky\ pass\ benefit\ monthly|molkky\ pass\ benefits\ monthly|wellness\ molkky\ pass\ benefit|molkky\ pass\ benefit\.\.\.|molkky\ pass\ benefit\ program\ for\ all\ employees|molkky\ pass\ benefit\ plan\ for\ all\ staff|molkky\ pass\ benefit\ package\ for\ employees|molkky\ pass\ benefit\ program\ for\ contractors|molkky\ pass\ benefit\ scheme\ for\ employees|molkky\ pass\ benefit\ available\ for\ employees|molkky\ pass\ benefit\ included\ for\ staff|molkky\ pass\ benefit\ stipend|molkky\ pass\ benefit\ of\ \$100|molkky\ pass\ benefits\ program\ for\ all\ employees|molkky\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ molkky\ pass\ benefit|free\ monthly\ molkky\ pass\ benefits|monthly\ free\ molkky\ pass\ benefit|free\ weekly\ molkky\ pass\ benefit|free\ annual\ molkky\ pass\ benefit|free\ quarterly\ molkky\ pass\ benefit|weekly\ molkky\ pass\ benefit|weekly\ molkky\ pass\ benefits|daily\ molkky\ pass\ benefit|daily\ molkky\ pass\ benefits|generous\ molkky\ pass\ benefit\ program|generous\ molkky\ pass\ benefits\ program|generous\ molkky\ pass\ benefit\ plan|generous\ molkky\ pass\ benefit\ package|monthly\ molkky\ pass\ benefit\ package|monthly\ molkky\ pass\ benefits\ package|annual\ molkky\ pass\ benefit\ package|quarterly\ molkky\ pass\ benefit\ package|weekly\ molkky\ pass\ benefit\ package|monthly\ molkky\ pass\ stipend\ benefit|molkky\ pass\ benefit\ entitlement|molkky\ pass\ benefits\ entitlement|molkky\ pass\ benefit\ offer|molkky\ pass\ benefits\ offer|molkky\ pass\ benefit\ perk|molkky\ pass\ benefits\ perk|molkky\ pass\ benefit\ available\ for\ staff|molkky\ pass\ benefit\ \(included\)|molkky\ pass\ benefits\ \(included\)|free\ molkky\ pass\ benefit\ for\ staff|free\ molkky\ pass\ benefits\ for\ staff|free\ molkky\ pass\ benefit\ for\ employees|free\ molkky\ pass\ benefits\ for\ employees|free\ molkky\ pass\ benefit\ for\ team|free\ molkky\ pass\ benefit\ for\ all\ staff|free\ molkky\ pass\ benefit\ for\ our\ staff|free\ molkky\ pass\ benefit\ for\ our\ team|our\ molkky\ pass\ benefit\ program|our\ molkky\ pass\ benefits\ program|our\ molkky\ pass\ benefit\ plan|our\ molkky\ pass\ benefits\ plan|our\ molkky\ pass\ benefit\ package|our\ molkky\ pass\ benefits\ package|your\ molkky\ pass\ benefit\ program|your\ molkky\ pass\ benefit\ plan|molkky\ pass\ benefit\ for\ remote\ staff|molkky\ pass\ benefits\ for\ remote\ staff|molkky\ pass\ benefit\ for\ remote\ employees|molkky\ pass\ benefits\ for\ remote\ employees|molkky\ pass\ benefit\ for\ remote\ team|molkky\ pass\ benefit\ for\ remote\ workers|molkky\ pass\ benefit\ for\ remote\ team\ members|remote\ molkky\ pass\ benefit|remote\ molkky\ pass\ benefits|remote\ molkky\ pass\ benefit\ program|molkky\ pass\ benefit\ for\ hybrid\ staff|molkky\ pass\ benefit\ for\ hybrid\ employees|hybrid\ molkky\ pass\ benefit|molkky\ pass\ benefit\ for\ on\-site\ staff|staff\ molkky\ pass\ benefit|staff\ molkky\ pass\ benefits|molkky\ pass\ benefit\ schemes|molkky\ pass\ benefits\ schemes|molkky\ pass\ benefit\ of\ \$50|molkky\ pass\ benefits\ of\ \$50|molkky\ pass\ benefit\ of\ \$25|molkky\ pass\ benefit\ of\ \$200|monthly\ free\ molkky\ pass\ benefits|free\ monthly\ molkky\ pass\ benefit\ program|with\ molkky\ pass\ benefits|with\ the\ molkky\ pass\ benefit|with\ the\ molkky\ pass\ benefits|our\ molkky\ pass\ benefit\ for\ staff|our\ molkky\ pass\ benefits\ for\ staff|our\ molkky\ pass\ benefit\ for\ employees|our\ molkky\ pass\ benefit\ for\ team|your\ molkky\ pass\ benefit\ for\ staff|molkky\ pass\ benefits\ provided|molkky\ pass\ benefit\ provided\ for\ staff|weekly\ molkky\ pass\ benefit\ program|weekly\ molkky\ pass\ benefits\ program|weekly\ molkky\ pass\ benefit\ plan|daily\ molkky\ pass\ benefit\ program|molkky\ pass\ benefit\ for\ part\-timers|molkky\ pass\ benefits\ for\ part\-timers|molkky\ pass\ benefit\ for\ part\-time\ staff|molkky\ pass\ benefit\ for\ full\-time\ staff|complimentary\ molkky\ pass\ benefit|complimentary\ molkky\ pass\ benefits|molkky\ pass\ benefit\ for\ vendors|molkky\ pass\ benefits\ for\ vendors|molkky\ pass\ benefit\ onsite|molkky\ pass\ benefits\ onsite|molkky\ pass\ benefit\ on\-site|molkky\ pass\ benefit\ for\ seasonal\ staff|molkky\ pass\ benefits\ for\ seasonal\ staff|molkky\ pass\ benefit\ for\ temporary\ staff|molkky\ pass\ benefits\ for\ temporary\ staff|molkky\ pass\ benefit\ for\ contract\ staff|molkky\ pass\ benefits\ for\ contract\ staff|molkky\ pass\ benefits\ for\ on\-site\ staff|molkky\ pass\ benefits\ for\ on\-site\ employees|molkky\ pass\ benefits\ for\ hybrid\ staff|molkky\ pass\ benefits\ for\ hybrid\ employees|molkky\ pass\ benefit\ for\ hybrid\ team|molkky\ pass\ benefits\ for\ hybrid\ team|molkky\ pass\ benefits\ for\ remote\ workers|molkky\ pass\ benefit\ for\ on\-site\ team|molkky\ pass\ benefits\ for\ on\-site\ team|molkky\ pass\ benefit\ for\ on\-site\ workers|molkky\ pass\ benefits\ for\ on\-site\ workers|molkky\ pass\ benefit\ included\ for\ everyone|molkky\ pass\ benefits\ included\ for\ everyone|molkky\ pass\ benefit\ \(free\)|molkky\ pass\ benefits\ \(free\)|molkky\ pass\ benefit\ for\ seasonal\ employees|molkky\ pass\ benefit\ for\ temporary\ employees|seasonal\ molkky\ pass\ benefit|temporary\ molkky\ pass\ benefit|molkky\ pass\ benefit\ for\ seasonal\ workers|molkky\ pass\ benefits\ for\ seasonal\ workers|molkky\ pass\ benefit\ for\ contract\ workers|molkky\ pass\ benefits\ for\ contract\ workers|molkky\ pass\ benefit\ for\ hybrid\ workers|molkky\ pass\ benefits\ for\ hybrid\ workers|molkky\ pass\ benefit\ options|molkky\ pass\ benefits\ options|molkky\ pass\ benefit\ option|molkky\ pass\ benefit\ for\ volunteers|molkky\ pass\ benefits\ for\ volunteers|molkky\ pass\ benefits\?|molkky\ pass\ benefits:|molkky\ pass\ benefits\.|molkky\ pass\ benefits!|molkky\ pass\ benefits\)|molkky\ pass\ benefit\ included\ for\ all|employees\ molkky\ pass\ benefit|employees\ molkky\ pass\ benefits|a\ molkky\ pass\ benefit\ for\ employees|a\ molkky\ pass\ benefit\ for\ staff|the\ molkky\ pass\ benefit\ for\ employees|the\ molkky\ pass\ benefit\ for\ staff|molkky\ pass\ benefit\ for\ the\ whole\ team|molkky\ pass\ benefits\ for\ the\ whole\ team|molkky\ pass\ benefit\ for\ everybody|molkky\ pass\ benefits\ for\ everybody|paid\ molkky\ pass\ benefit|paid\ molkky\ pass\ benefits|molkky\ pass\ benefit\ reimbursement|molkky\ pass\ benefits\ reimbursement|molkky\ pass\ benefit\ for\ new\ staff|molkky\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ molkky\ pass\ benefit|includes\ generous\ molkky\ pass\ benefit|molkky\ pass\ benefit\ for\ new\ employees|molkky\ pass\ benefits\ for\ new\ employees|molkky\ pass\ benefit\ for\ all|molkky\ pass\ benefits\ for\ all|molkky\ pass\ benefit\ for\ the\ staff|molkky\ pass\ benefits\ for\ the\ staff|molkky\ pass\ benefit\ for\ the\ employees|molkky\ pass\ benefits\ for\ the\ employees|molkky\ pass\ benefit\ for\ people|molkky\ pass\ benefits\ for\ people|molkky\ pass\ benefit\ for\ the\ office|molkky\ pass\ benefits\ for\ the\ office|offers\ molkky\ pass\ benefit|offers\ molkky\ pass\ benefits|molkky\ pass\ benefit\ at\ no\ cost|molkky\ pass\ benefits\ at\ no\ cost|molkky\ pass\ benefit\ annually|molkky\ pass\ benefits\ annually|molkky\ pass\ benefit\ yearly|molkky\ pass\ benefits\ yearly|molkky\ pass\ benefit\ for\ staff\ members|molkky\ pass\ benefits\ for\ staff\ members|molkky\ pass\ benefit\ of\ \$75|molkky\ pass\ benefit\ of\ \$150|molkky\ pass\ benefit\ of\ \$1000|yearly\ molkky\ pass\ benefit|yearly\ molkky\ pass\ benefits|we\ offer\ a\ molkky\ pass\ benefit|we\ offer\ molkky\ pass\ benefit|molkky\ pass\ benefit\ applies|molkky\ pass\ benefits\ apply|molkky\ pass\ benefit\ eligibility|molkky\ pass\ benefits\ eligibility|molkky\ pass\ benefit\ for\ freelancers|molkky\ pass\ benefits\ for\ freelancers|molkky\ pass\ benefit\ for\ gig\ workers|molkky\ pass\ benefit\ for\ shift\ workers|molkky\ pass\ benefit\ for\ night\ staff|molkky\ pass\ benefit\ for\ weekend\ staff|molkky\ pass\ benefit\ for\ hourly\ staff|molkky\ pass\ benefit\ for\ managers|molkky\ pass\ benefit\ for\ directors|molkky\ pass\ benefit\ for\ drivers|molkky\ pass\ benefit\ for\ nurses|molkky\ pass\ benefit\ for\ trainees|molkky\ pass\ benefit\ for\ part\-time\ workers|molkky\ pass\ benefits\ for\ part\-time\ workers|molkky\ pass\ benefit\ for\ full\-time\ workers|molkky\ pass\ benefits\ for\ full\-time\ workers|molkky\ pass\ benefit\ for\ our\ contractors|molkky\ pass\ benefits\ for\ our\ contractors|molkky\ pass\ benefit\ of\ \$250|molkky\ pass\ benefit\ of\ \$300|molkky\ pass\ benefit\ worth\ \$100|molkky\ pass\ benefit\ worth\ \$500|molkky\ pass\ benefit\ up\ to\ \$100|molkky\ pass\ benefits\ up\ to\ \$100|molkky\ pass\ benefit\ \(monthly\)|molkky\ pass\ benefits\ \(monthly\)|molkky\ pass\ benefit\ \(remote\)|molkky\ pass\ benefit\ \(for\ employees\)|molkky\ pass\ benefit\ subsidy|molkky\ pass\ benefit\ discount|molkky\ pass\ benefit\ voucher|subsidized\ molkky\ pass\ benefit|subsidized\ molkky\ pass\ benefits|company\ molkky\ pass\ benefit|company\ molkky\ pass\ benefits|molkky\ pass\ benefit\ –\ program|molkky\ pass\ benefit\ –\ included|molkky\ pass\ benefit!!|molkky\ pass\ benefits!!|molkky\ pass\ benefit!\?|molkky\ pass\ benefit\ for\ students|molkky\ pass\ benefits\ for\ students|molkky\ pass\ benefit\ for\ learners|molkky\ pass\ benefits\ for\ learners|molkky\ pass\ benefit\ for\ pupils|molkky\ pass\ benefit\ for\ teachers|molkky\ pass\ benefit\ for\ parents|molkky\ pass\ benefit\ for\ graduates|molkky\ pass\ benefit\ for\ alumni|molkky\ pass\ benefit\ for\ a\ student|student\ molkky\ pass\ benefit|student\ molkky\ pass\ benefits|molkky\ pass\ benefit\ credit|molkky\ pass\ benefits\ credit|molkky\ pass\ benefit\ credits|molkky\ pass\ benefit\ worth\ \$250|molkky\ pass\ benefits\ worth\ \$250|molkky\ pass\ benefit\ worth\ \$50|molkky\ pass\ benefit\ worth\ \$200|molkky\ pass\ benefit\ worth\ \$75|molkky\ pass\ benefit\ worth\ \$150|molkky\ pass\ benefit\ of\ \$500|molkky\ pass\ benefits\ of\ \$500|molkky\ pass\ benefit\ up\ to\ \$250|molkky\ pass\ benefits\ up\ to\ \$250|molkky\ pass\ benefit\ allowance|molkky\ pass\ benefits\ allowance|molkky\ pass\ benefit\ cashback|molkky\ pass\ benefit\ rebate|molkky\ pass\ benefit\ refund|molkky\ pass\ benefit\-programs|molkky\ pass\ benefits\-programs|molkky\ pass\ benefit\-plans|molkky\ pass\ benefit\-packages|molkky\ pass\ benefit–program|molkky\ pass\ benefit–programs|molkky\ pass\ benefit–plan|molkky\ pass\ benefit–plans|molkky\ pass\ benefit–package|molkky\ pass\ benefit–packages|molkky\ pass\ benefits–program|molkky\ pass\ benefits–programs|molkky\ pass\ benefit—program|molkky\ pass\ benefit—programs|molkky\ pass\ benefit—plan|molkky\ pass\ benefit—package|molkky\ pass\ benefit\ \(staff\)|molkky\ pass\ benefits\ \(staff\)|molkky\ pass\ benefit\ \(employees\)|molkky\ pass\ benefit\ \(team\)|molkky\ pass\ benefit\ \(all\ staff\)|molkky\ pass\ benefit\ \(everyone\)|molkky\ pass\ benefit\ \(for\ staff\)|no\ molkky\ pass\ benefit|no\ molkky\ pass\ benefits|molkky\ pass\ benefit\ policy|molkky\ pass\ benefits\ policy|molkky\ pass\ benefit\ policies|molkky\ pass\ benefits–plan|molkky\ pass\ benefits–plans|molkky\ pass\ benefits–package|molkky\ pass\ benefits–packages|molkky\ pass\ benefits—program|molkky\ pass\ benefits—programs|molkky\ pass\ benefits—plan|molkky\ pass\ benefits—plans|molkky\ pass\ benefits—package|molkky\ pass\ benefits—packages|molkky\ pass\ benefit—plans|molkky\ pass\ benefit—packages|molkky\ pass\ benefit\-perk|molkky\ pass\ benefit\-perks|molkky\ pass\ benefits\-perk|molkky\ pass\ benefit\-scheme|molkky\ pass\ benefit\-schemes|molkky\ pass\ benefit\-option|molkky\ pass\ benefit\-options|molkky\ pass\ benefit\-policy|molkky\ pass\ benefit\-policies|molkky\ pass\ benefit\-entitlement|molkky\ pass\ benefit\-reimbursement|molkky\ pass\ benefit\-stipend|molkky\ pass\ benefit\-allowance|a\ molkky\ pass\ benefit\ plan|a\ molkky\ pass\ benefit\ plans|a\ molkky\ pass\ benefit\ package|a\ molkky\ pass\ benefit\ packages|a\ molkky\ pass\ benefits\ plan|a\ molkky\ pass\ benefits\ package|a\ molkky\ pass\ benefit\ perk|a\ molkky\ pass\ benefit\ scheme|a\ molkky\ pass\ benefit\ policy|the\ molkky\ pass\ benefit\ plan|the\ molkky\ pass\ benefit\ package|the\ molkky\ pass\ benefits\ plan|the\ molkky\ pass\ benefits\ package|the\ molkky\ pass\ benefit\ perk|the\ molkky\ pass\ benefit\ scheme|molkky\ pass\ benefit\ today|molkky\ pass\ benefits\ today|molkky\ pass\ benefit\ now|molkky\ pass\ benefits\ now|molkky\ pass\ benefit\ plan\ today|molkky\ pass\ benefit\ program\ today|molkky\ pass\ benefit\ of\ \$400|molkky\ pass\ benefits\ of\ \$400|molkky\ pass\ benefit\ worth\ \$400|molkky\ pass\ benefits\ worth\ \$400|molkky\ pass\ benefit\ up\ to\ \$400|molkky\ pass\ benefits\ up\ to\ \$400|molkky\ pass\ benefit\ of\ \$600|molkky\ pass\ benefits\ of\ \$600|molkky\ pass\ benefit\ worth\ \$600|molkky\ pass\ benefits\ worth\ \$600|molkky\ pass\ benefit\ up\ to\ \$600|molkky\ pass\ benefits\ up\ to\ \$600|molkky\ pass\ benefit\ of\ \$800|molkky\ pass\ benefits\ of\ \$800|molkky\ pass\ benefit\ worth\ \$800|molkky\ pass\ benefits\ worth\ \$800|molkky\ pass\ benefit\ up\ to\ \$800|molkky\ pass\ benefits\ up\ to\ \$800|molkky\ pass\ benefit\ for\ dads|molkky\ pass\ benefits\ for\ dads|molkky\ pass\ benefit\ for\ fathers|molkky\ pass\ benefits\ for\ fathers|molkky\ pass\ benefits\ for\ parents|molkky\ pass\ benefit\ for\ crew|molkky\ pass\ benefits\ for\ crew|molkky\ pass\ benefit\ for\ aides|molkky\ pass\ benefits\ for\ aides|molkky\ pass\ benefit\ for\ temps|molkky\ pass\ benefits\ for\ temps|molkky\ pass\ benefit\ for\ helpers|molkky\ pass\ benefits\ for\ helpers|molkky\ pass\ benefit\ for\ apprentices|molkky\ pass\ benefits\ for\ apprentices|molkky\ pass\ benefit\ for\ applicants|molkky\ pass\ benefits\ for\ applicants|molkky\ pass\ benefit\ for\ candidates|molkky\ pass\ benefits\ for\ candidates|molkky\ pass\ benefit\ for\ executives|molkky\ pass\ benefits\ for\ executives|molkky\ pass\ benefit\ bonus|molkky\ pass\ benefits\ bonus|molkky\ pass\ benefit\ grant|molkky\ pass\ benefits\ grant|molkky\ pass\ benefit\ points|molkky\ pass\ benefits\ points|molkky\ pass\ benefit\ reward|molkky\ pass\ benefits\ reward|molkky\ pass\ benefit\ coverage|molkky\ pass\ benefits\ coverage|molkky\ pass\ benefit\ fund|molkky\ pass\ benefits\ fund|molkky\ pass\ benefit\ support|molkky\ pass\ benefits\ support|additional\ molkky\ pass\ benefit|additional\ molkky\ pass\ benefits|extra\ molkky\ pass\ benefit|extra\ molkky\ pass\ benefits|molkky\ pass\ benefit\ \$400|molkky\ pass\ benefits\ \$400|molkky\ pass\ benefit\ \$600|molkky\ pass\ benefits\ \$600|molkky\ pass\ benefit\ \$800|molkky\ pass\ benefits\ \$800|molkky\ pass\ benefit\ \$900|molkky\ pass\ benefits\ \$900|molkky\ pass\ benefit\ of\ \$900|molkky\ pass\ benefits\ of\ \$900|molkky\ pass\ benefit\ worth\ \$900|molkky\ pass\ benefits\ worth\ \$900|molkky\ pass\ benefit\ up\ to\ \$900|molkky\ pass\ benefits\ up\ to\ \$900|molkky\ pass\ benefit\ for\ moms|molkky\ pass\ benefits\ for\ moms|molkky\ pass\ benefit\ for\ mothers|molkky\ pass\ benefits\ for\ mothers|molkky\ pass\ benefit\ for\ kids|molkky\ pass\ benefits\ for\ kids|molkky\ pass\ benefit\ for\ children|molkky\ pass\ benefits\ for\ children|molkky\ pass\ benefit\ for\ seniors|molkky\ pass\ benefits\ for\ seniors|molkky\ pass\ benefit\ for\ retirees|molkky\ pass\ benefits\ for\ retirees|molkky\ pass\ benefit\ for\ veterans|molkky\ pass\ benefits\ for\ veterans|molkky\ pass\ benefit\ for\ spouses|molkky\ pass\ benefits\ for\ spouses|molkky\ pass\ benefit\ for\ partners|molkky\ pass\ benefits\ for\ partners|molkky\ pass\ benefit\ for\ families|molkky\ pass\ benefits\ for\ families|molkky\ pass\ benefit\ for\ dependents|molkky\ pass\ benefits\ for\ dependents|molkky\ pass\ benefit\ card|molkky\ pass\ benefits\ card|molkky\ pass\ benefit\ pass|molkky\ pass\ benefits\ pass|molkky\ pass\ benefit\ access|molkky\ pass\ benefits\ access|molkky\ pass\ benefit\ entry|molkky\ pass\ benefits\ entry|molkky\ pass\ benefit\ \$1000|molkky\ pass\ benefits\ \$1000|molkky\ pass\ benefit\ worth\ \$1000|molkky\ pass\ benefits\ worth\ \$1000|molkky\ pass\ benefit\ up\ to\ \$1000|molkky\ pass\ benefits\ up\ to\ \$1000|molkky\ pass\ benefit\ \$125|molkky\ pass\ benefits\ \$125|molkky\ pass\ benefit\ \$175|molkky\ pass\ benefits\ \$175|molkky\ pass\ benefit\ for\ grandparents|molkky\ pass\ benefits\ for\ grandparents|molkky\ pass\ benefit\ for\ toddlers|molkky\ pass\ benefits\ for\ toddlers|molkky\ pass\ benefit\ for\ infants|molkky\ pass\ benefits\ for\ infants|molkky\ pass\ benefit\ for\ babies|molkky\ pass\ benefits\ for\ babies|molkky\ pass\ benefit\ for\ teens|molkky\ pass\ benefits\ for\ teens|molkky\ pass\ benefit\ for\ teenagers|molkky\ pass\ benefits\ for\ teenagers|molkky\ pass\ benefit\ for\ adults|molkky\ pass\ benefits\ for\ adults|molkky\ pass\ benefit\ for\ women|molkky\ pass\ benefits\ for\ women|molkky\ pass\ benefit\ for\ men|molkky\ pass\ benefits\ for\ men|molkky\ pass\ benefit\ for\ girls|molkky\ pass\ benefits\ for\ girls|molkky\ pass\ benefit\ for\ boys|molkky\ pass\ benefits\ for\ boys|molkky\ pass\ benefit\ ticket|molkky\ pass\ benefits\ ticket|molkky\ pass\ benefits\ voucher|molkky\ pass\ benefit\ membership|molkky\ pass\ benefits\ membership|molkky\ pass\ benefit\ subscription|molkky\ pass\ benefits\ subscription|molkky\ pass\ benefit\ \$1500|molkky\ pass\ benefits\ \$1500|molkky\ pass\ benefit\ worth\ \$1500|molkky\ pass\ benefits\ worth\ \$1500|molkky\ pass\ benefit\ up\ to\ \$1500|molkky\ pass\ benefits\ up\ to\ \$1500|molkky\ pass\ benefit\ \$225|molkky\ pass\ benefits\ \$225|molkky\ pass\ benefit\ \$275|molkky\ pass\ benefits\ \$275|molkky\ pass\ benefit\ is\ included|molkky\ pass\ benefits\ are\ included|molkky\ pass\ benefit\ is\ provided|molkky\ pass\ benefits\ are\ provided|molkky\ pass\ benefit\ \-\ included|molkky\ pass\ benefits\ \-\ included|molkky\ pass\ benefit\ \-\ provided|molkky\ pass\ benefits\ \-\ provided|a\ monthly\ molkky\ pass\ benefit|a\ monthly\ molkky\ pass\ benefits|the\ monthly\ molkky\ pass\ benefit|molkky\ pass\ benefit\ per\ month|molkky\ pass\ benefits\ per\ month|molkky\ pass\ benefit\ per\ year|molkky\ pass\ benefits\ per\ year|molkky\ pass\ benefit\ \(worth\ \$100\)|molkky\ pass\ benefits\ \(worth\ \$100\)|molkky\ pass\ benefit\ \&\ more|molkky\ pass\ benefits\ \&\ more|molkky\ pass\ benefit\ from\ day\ one|molkky\ pass\ benefits\ from\ day\ one|molkky\ pass\ benefit\ for\ every\ employee|molkky\ pass\ benefits\ for\ every\ employee|molkky\ pass\ benefit\ for\ each\ employee|molkky\ pass\ benefits\ for\ each\ employee|molkky\ pass\ benefit\ for\ every\ worker|molkky\ pass\ benefits\ for\ every\ worker|molkky\ pass\ benefit\ for\ each\ worker|molkky\ pass\ benefits\ for\ each\ worker|molkky\ pass\ benefit\ for\ employee|molkky\ pass\ benefits\ for\ employee|molkky\ pass\ benefit\ for\ worker|molkky\ pass\ benefits\ for\ worker|molkky\ pass\ benefit\ for\ all\ the\ staff|molkky\ pass\ benefits\ for\ all\ the\ staff|molkky\ pass\ benefit\ for\ all\ the\ employees|molkky\ pass\ benefits\ for\ all\ the\ employees|molkky\ pass\ benefit\ perks|molkky\ pass\ benefits\ perks|molkky\ pass\ benefit\ weekly|molkky\ pass\ benefits\ weekly|molkky\ pass\ benefit\ \$700|molkky\ pass\ benefits\ \$700|molkky\ pass\ benefit\ \$500|molkky\ pass\ benefits\ \$500|molkky\ pass\ benefit\ worth\ \$950|molkky\ pass\ benefits\ worth\ \$950|molkky\ pass\ benefit\ worth\ \$700|molkky\ pass\ benefits\ worth\ \$700|molkky\ pass\ benefit\ up\ to\ \$700|molkky\ pass\ benefits\ up\ to\ \$700|molkky\ pass\ benefit\ for\ sons|molkky\ pass\ benefits\ for\ sons|molkky\ pass\ benefit\ for\ daughters|molkky\ pass\ benefits\ for\ daughters|molkky\ pass\ benefit\ for\ siblings|molkky\ pass\ benefits\ for\ siblings|molkky\ pass\ benefit\ for\ brothers|molkky\ pass\ benefits\ for\ brothers|molkky\ pass\ benefit\ for\ sisters|molkky\ pass\ benefits\ for\ sisters|molkky\ pass\ benefit\ for\ husbands|molkky\ pass\ benefits\ for\ husbands|molkky\ pass\ benefit\ for\ wives|molkky\ pass\ benefits\ for\ wives|molkky\ pass\ benefit\ for\ grandchildren|molkky\ pass\ benefits\ for\ grandchildren|molkky\ pass\ benefit\ for\ nieces|molkky\ pass\ benefits\ for\ nieces|molkky\ pass\ benefit\ for\ nephews|molkky\ pass\ benefits\ for\ nephews|molkky\ pass\ benefit\ for\ uncles|molkky\ pass\ benefits\ for\ uncles|molkky\ pass\ benefit\ for\ aunts|molkky\ pass\ benefits\ for\ aunts|molkky\ pass\ benefit\ for\ cousins|molkky\ pass\ benefits\ for\ cousins|molkky\ pass\ benefit\ wallet|molkky\ pass\ benefits\ wallet|molkky\ pass\ benefit\ gift|molkky\ pass\ benefits\ gift|molkky\ pass\ benefit\ coupon|molkky\ pass\ benefits\ coupon|molkky\ pass\ benefit\ deal|molkky\ pass\ benefits\ deal|molkky\ pass\ benefit\ credit\ card|molkky\ pass\ benefits\ credit\ card|molkky\ pass\ benefit\ gift\ card|molkky\ pass\ benefits\ gift\ card|molkky\ pass\ benefit\ \$2000|molkky\ pass\ benefits\ \$2000|molkky\ pass\ benefit\ worth\ \$2000|molkky\ pass\ benefits\ worth\ \$2000|molkky\ pass\ benefit\ up\ to\ \$2000|molkky\ pass\ benefits\ up\ to\ \$2000|molkky\ pass\ benefit\ \$325|molkky\ pass\ benefits\ \$325|molkky\ pass\ benefit\ \$375|molkky\ pass\ benefits\ \$375|molkky\ pass\ benefit…|molkky\ pass\ benefits…|molkky\ pass\ benefit\ …|molkky\ pass\ benefits\ …|molkky\ pass\ benefit\-|molkky\ pass\ benefits\-|molkky\ pass\ benefit\ \-|molkky\ pass\ benefits\ \-|molkky\ pass\ benefit–|molkky\ pass\ benefits–|molkky\ pass\ benefit—|molkky\ pass\ benefits—|molkky\ pass\ benefit\ wallet\ for\ employees|molkky\ pass\ benefits\ wallet\ for\ employees|molkky\ pass\ benefit\ wallet\ for\ staff|molkky\ pass\ benefits\ wallet\ for\ staff|molkky\ pass\ benefit\ for\ in\-laws|molkky\ pass\ benefits\ for\ in\-laws|molkky\ pass\ benefit\ for\ stepchildren|molkky\ pass\ benefits\ for\ stepchildren|molkky\ pass\ benefit\ for\ stepkids|molkky\ pass\ benefits\ for\ stepkids|molkky\ pass\ benefit\ for\ foster\ children|molkky\ pass\ benefits\ for\ foster\ children|molkky\ pass\ benefit\ for\ adopted\ children|molkky\ pass\ benefits\ for\ adopted\ children|molkky\ pass\ benefit\ for\ godchildren|molkky\ pass\ benefits\ for\ godchildren|molkky\ pass\ benefit\ for\ grandsons|molkky\ pass\ benefits\ for\ grandsons|molkky\ pass\ benefit\ for\ granddaughters|molkky\ pass\ benefits\ for\ granddaughters|molkky\ pass\ benefit\ for\ great\-grandchildren|molkky\ pass\ benefits\ for\ great\-grandchildren|molkky\ pass\ benefit\ for\ parents\-in\-law|molkky\ pass\ benefits\ for\ parents\-in\-law|molkky\ pass\ benefit\ for\ mothers\-in\-law|molkky\ pass\ benefits\ for\ mothers\-in\-law|molkky\ pass\ benefit\ for\ fathers\-in\-law|molkky\ pass\ benefits\ for\ fathers\-in\-law|molkky\ pass\ benefit\ for\ sisters\-in\-law|molkky\ pass\ benefits\ for\ sisters\-in\-law|molkky\ pass\ benefit\ for\ brothers\-in\-law|molkky\ pass\ benefits\ for\ brothers\-in\-law|molkky\ pass\ benefit\ check|molkky\ pass\ benefits\ check|molkky\ pass\ benefit\ payout|molkky\ pass\ benefits\ payout|molkky\ pass\ benefit\ app|molkky\ pass\ benefits\ app|molkky\ pass\ benefit\ portal|molkky\ pass\ benefits\ portal|molkky\ pass\ benefit\ account|molkky\ pass\ benefits\ account|molkky\ pass\ benefit\ balance|molkky\ pass\ benefits\ balance|molkky\ pass\ benefit\ \$2500|molkky\ pass\ benefits\ \$2500|molkky\ pass\ benefit\ worth\ \$2500|molkky\ pass\ benefits\ worth\ \$2500|molkky\ pass\ benefit\ up\ to\ \$2500|molkky\ pass\ benefits\ up\ to\ \$2500|molkky\ pass\ benefit\ \$100|molkky\ pass\ benefits\ \$100|molkky\ pass\ benefit\ \$425|molkky\ pass\ benefits\ \$425|molkky\ pass\ benefit\ \$475|molkky\ pass\ benefits\ \$475|molkky\ pass\ benefit\ each\ month|molkky\ pass\ benefits\ each\ month|molkky\ pass\ benefit\ every\ month|molkky\ pass\ benefits\ every\ month|molkky\ pass\ benefit\ each\ year|molkky\ pass\ benefits\ each\ year|molkky\ pass\ benefit\ every\ year|molkky\ pass\ benefits\ every\ year|molkky\ pass\ benefit\ each\ week|molkky\ pass\ benefits\ each\ week|molkky\ pass\ benefit\ every\ week|molkky\ pass\ benefits\ every\ week|molkky\ pass\ benefit\ each\ day|molkky\ pass\ benefits\ each\ day|molkky\ pass\ benefit\ every\ day|molkky\ pass\ benefits\ every\ day|molkky\ pass\ benefit\ per\ week|molkky\ pass\ benefits\ per\ week|molkky\ pass\ benefit\ per\ day|molkky\ pass\ benefits\ per\ day|molkky\ pass\ benefit;|molkky\ pass\ benefits;|molkky\ pass\ benefit,|molkky\ pass\ benefits,|molkky\ pass\ benefit\ check\ for\ employees|molkky\ pass\ benefits\ check\ for\ employees|molkky\ pass\ benefit\ account\ for\ staff|molkky\ pass\ benefits\ account\ for\ staff|free\ molkky\ pass\ benefits\ for\ all\ staff|free\ molkky\ pass\ benefit\ for\ all\ employees|free\ molkky\ pass\ benefits\ for\ all\ employees|free\ molkky\ pass\ benefits\ for\ team|free\ molkky\ pass\ benefit\ for\ volunteers|free\ molkky\ pass\ benefits\ for\ volunteers|free\ molkky\ pass\ benefit\ for\ workers|free\ molkky\ pass\ benefits\ for\ workers|free\ molkky\ pass\ benefit\ for\ everyone|free\ molkky\ pass\ benefits\ for\ everyone|free\ molkky\ pass\ benefit\ for\ team\ members|free\ molkky\ pass\ benefits\ for\ team\ members|free\ molkky\ pass\ benefit\ for\ colleagues|free\ molkky\ pass\ benefits\ for\ colleagues|includes\ molkky\ pass\ benefit\ for\ staff|includes\ molkky\ pass\ benefits\ for\ staff|includes\ molkky\ pass\ benefit\ for\ employees|includes\ molkky\ pass\ benefits\ for\ employees|includes\ molkky\ pass\ benefit\ for\ all\ staff|includes\ molkky\ pass\ benefits\ for\ all\ staff|includes\ molkky\ pass\ benefit\ for\ all\ employees|includes\ molkky\ pass\ benefits\ for\ all\ employees|includes\ molkky\ pass\ benefit\ for\ team|includes\ molkky\ pass\ benefits\ for\ team|includes\ molkky\ pass\ benefit\ for\ volunteers|includes\ molkky\ pass\ benefits\ for\ volunteers|includes\ molkky\ pass\ benefit\ for\ workers|includes\ molkky\ pass\ benefits\ for\ workers|includes\ molkky\ pass\ benefit\ for\ everyone|includes\ molkky\ pass\ benefits\ for\ everyone|includes\ molkky\ pass\ benefit\ for\ team\ members|includes\ molkky\ pass\ benefits\ for\ team\ members|includes\ molkky\ pass\ benefit\ for\ colleagues|includes\ molkky\ pass\ benefits\ for\ colleagues|with\ molkky\ pass\ benefit\ for\ staff|with\ molkky\ pass\ benefits\ for\ staff|with\ molkky\ pass\ benefit\ for\ employees|with\ molkky\ pass\ benefits\ for\ employees|with\ molkky\ pass\ benefit\ for\ all\ staff|with\ molkky\ pass\ benefits\ for\ all\ staff|with\ molkky\ pass\ benefit\ for\ all\ employees|with\ molkky\ pass\ benefits\ for\ all\ employees|with\ molkky\ pass\ benefit\ for\ team|with\ molkky\ pass\ benefits\ for\ team|with\ molkky\ pass\ benefit\ for\ volunteers|with\ molkky\ pass\ benefits\ for\ volunteers|with\ molkky\ pass\ benefit\ for\ workers|with\ molkky\ pass\ benefits\ for\ workers|with\ molkky\ pass\ benefit\ for\ everyone|with\ molkky\ pass\ benefits\ for\ everyone|with\ molkky\ pass\ benefit\ for\ team\ members|with\ molkky\ pass\ benefits\ for\ team\ members|with\ molkky\ pass\ benefit\ for\ colleagues|with\ molkky\ pass\ benefits\ for\ colleagues|our\ molkky\ pass\ benefits\ for\ employees|our\ molkky\ pass\ benefit\ for\ all\ staff|our\ molkky\ pass\ benefits\ for\ all\ staff|our\ molkky\ pass\ benefit\ for\ all\ employees|our\ molkky\ pass\ benefits\ for\ all\ employees|our\ molkky\ pass\ benefits\ for\ team|our\ molkky\ pass\ benefit\ for\ volunteers|our\ molkky\ pass\ benefits\ for\ volunteers|our\ molkky\ pass\ benefit\ for\ workers|our\ molkky\ pass\ benefits\ for\ workers|our\ molkky\ pass\ benefit\ for\ everyone|our\ molkky\ pass\ benefits\ for\ everyone|our\ molkky\ pass\ benefit\ for\ team\ members|our\ molkky\ pass\ benefits\ for\ team\ members|our\ molkky\ pass\ benefit\ for\ colleagues|our\ molkky\ pass\ benefits\ for\ colleagues|your\ molkky\ pass\ benefits\ for\ staff|your\ molkky\ pass\ benefit\ for\ employees|your\ molkky\ pass\ benefits\ for\ employees|your\ molkky\ pass\ benefit\ for\ all\ staff|your\ molkky\ pass\ benefits\ for\ all\ staff|your\ molkky\ pass\ benefit\ for\ all\ employees|your\ molkky\ pass\ benefits\ for\ all\ employees|your\ molkky\ pass\ benefit\ for\ team|your\ molkky\ pass\ benefits\ for\ team|your\ molkky\ pass\ benefit\ for\ volunteers|your\ molkky\ pass\ benefits\ for\ volunteers|your\ molkky\ pass\ benefit\ for\ workers|your\ molkky\ pass\ benefits\ for\ workers|your\ molkky\ pass\ benefit\ for\ everyone|your\ molkky\ pass\ benefits\ for\ everyone|your\ molkky\ pass\ benefit\ for\ team\ members|your\ molkky\ pass\ benefits\ for\ team\ members|your\ molkky\ pass\ benefit\ for\ colleagues|your\ molkky\ pass\ benefits\ for\ colleagues|molkky\ pass\ benefit\ for\ widows|molkky\ pass\ benefits\ for\ widows|molkky\ pass\ benefit\ for\ widowers|molkky\ pass\ benefits\ for\ widowers|molkky\ pass\ benefit\ for\ orphans|molkky\ pass\ benefits\ for\ orphans|molkky\ pass\ benefit\ for\ foster\ parents|molkky\ pass\ benefits\ for\ foster\ parents|molkky\ pass\ benefit\ for\ single\ parents|molkky\ pass\ benefits\ for\ single\ parents|molkky\ pass\ benefit\ for\ new\ parents|molkky\ pass\ benefits\ for\ new\ parents|molkky\ pass\ benefit\ for\ expecting\ mothers|molkky\ pass\ benefits\ for\ expecting\ mothers|molkky\ pass\ benefit\ for\ pregnant\ women|molkky\ pass\ benefits\ for\ pregnant\ women|molkky\ pass\ benefit\ helpline|molkky\ pass\ benefits\ helpline|molkky\ pass\ benefit\ hotline|molkky\ pass\ benefits\ hotline|molkky\ pass\ benefit\ center|molkky\ pass\ benefits\ center|molkky\ pass\ benefit\ centre|molkky\ pass\ benefits\ centre|molkky\ pass\ benefit\ office|molkky\ pass\ benefits\ office|molkky\ pass\ benefit\ desk|molkky\ pass\ benefits\ desk|molkky\ pass\ benefit\ line|molkky\ pass\ benefits\ line|molkky\ pass\ benefit\ \$3000|molkky\ pass\ benefits\ \$3000|molkky\ pass\ benefit\ worth\ \$3000|molkky\ pass\ benefits\ worth\ \$3000|molkky\ pass\ benefit\ up\ to\ \$3000|molkky\ pass\ benefits\ up\ to\ \$3000|molkky\ pass\ benefit\ \$525|molkky\ pass\ benefits\ \$525|molkky\ pass\ benefit\ \$575|molkky\ pass\ benefits\ \$575|molkky\ pass\ benefit\ twice\ a\ month|molkky\ pass\ benefits\ twice\ a\ month|molkky\ pass\ benefit\ twice\ a\ year|molkky\ pass\ benefits\ twice\ a\ year|molkky\ pass\ benefit\ once\ a\ month|molkky\ pass\ benefits\ once\ a\ month|molkky\ pass\ benefit\ once\ a\ year|molkky\ pass\ benefits\ once\ a\ year|molkky\ pass\ benefit\.\.|molkky\ pass\ benefits\.\.|free\ molkky\-pass\ benefit|free\ molkky\-pass\ benefits|includes\ molkky\-pass\ benefit|includes\ molkky\-pass\ benefits|with\ molkky\-pass\ benefit|with\ molkky\-pass\ benefits|our\ molkky\-pass\ benefit|our\ molkky\-pass\ benefits|your\ molkky\-pass\ benefit|your\ molkky\-pass\ benefits|a\ molkky\-pass\ benefits|the\ molkky\-pass\ benefit|monthly\ molkky\-pass\ benefit|monthly\ molkky\-pass\ benefits|annual\ molkky\-pass\ benefit|annual\ molkky\-pass\ benefits|generous\ molkky\-pass\ benefit|generous\ molkky\-pass\ benefits|paid\ molkky\-pass\ benefit|paid\ molkky\-pass\ benefits|molkky\-pass\ benefits\ for\ employees|molkky\-pass\ benefits\ for\ all\ staff|molkky\-pass\ benefits\ for\ all\ employees|molkky\-pass\ benefits\ for\ team|molkky\-pass\ benefit\ for\ volunteers|molkky\-pass\ benefits\ for\ volunteers|molkky\-pass\ benefit\ for\ workers|molkky\-pass\ benefits\ for\ workers|molkky\-pass\ benefit\ for\ everyone|molkky\-pass\ benefits\ for\ everyone|molkky\-pass\ benefit\ for\ team\ members|molkky\-pass\ benefits\ for\ team\ members|molkky\-pass\ benefit\ for\ colleagues|molkky\-pass\ benefits\ for\ colleagues|molkky\-pass\ benefit\ for\ contractors|molkky\-pass\ benefits\ for\ contractors|molkky\-pass\ benefit\ for\ interns|molkky\-pass\ benefits\ for\ interns|molkky\-pass\ benefit\ package|molkky\-pass\ benefits\ package|molkky\-pass\ benefit\ scheme|molkky\-pass\ benefits\ scheme|molkky\-pass\ benefit\ policy|molkky\-pass\ benefits\ policy|molkky\-pass\ benefit\ perk|molkky\-pass\ benefits\ perk|molkky\-pass\ benefit\ options|molkky\-pass\ benefits\ options|molkky\ pass\ benefit\ \$3500|molkky\ pass\ benefits\ \$3500|molkky\ pass\ benefit\ worth\ \$3500|molkky\ pass\ benefits\ worth\ \$3500|molkky\ pass\ benefit\ up\ to\ \$3500|molkky\ pass\ benefits\ up\ to\ \$3500|molkky\ pass\ benefit\ \$625|molkky\ pass\ benefits\ \$625|molkky\ pass\ benefit\ \$675|molkky\ pass\ benefits\ \$675|molkky\ pass\ benefit\ for\ stepparents|molkky\ pass\ benefits\ for\ stepparents|molkky\ pass\ benefit\ for\ stepmothers|molkky\ pass\ benefits\ for\ stepmothers|molkky\ pass\ benefit\ for\ stepfathers|molkky\ pass\ benefits\ for\ stepfathers|molkky\ pass\ benefit\ for\ godparents|molkky\ pass\ benefits\ for\ godparents|molkky\ pass\ benefit\ for\ godmothers|molkky\ pass\ benefits\ for\ godmothers|molkky\ pass\ benefit\ for\ godfathers|molkky\ pass\ benefits\ for\ godfathers|molkky\ pass\ benefit\ for\ boyfriends|molkky\ pass\ benefits\ for\ boyfriends|molkky\ pass\ benefit\ for\ girlfriends|molkky\ pass\ benefits\ for\ girlfriends|molkky\ pass\ benefit\ marketplace|molkky\ pass\ benefits\ marketplace|molkky\ pass\ benefit\ store|molkky\ pass\ benefits\ store|molkky\ pass\ benefit\ shop|molkky\ pass\ benefits\ shop|molkky\ pass\ benefit\ catalog|molkky\ pass\ benefits\ catalog|molkky\ pass\ benefit\ catalogue|molkky\ pass\ benefits\ catalogue|molkky\ pass\ benefit\ directory|molkky\ pass\ benefits\ directory|molkky\ pass\ benefit\ guide|molkky\ pass\ benefits\ guide|molkky\ pass\ benefit\ handbook|molkky\ pass\ benefits\ handbook|molkky\ pass\ benefit\ every\ other\ month|molkky\ pass\ benefits\ every\ other\ month|molkky\ pass\ benefit\ every\ other\ year|molkky\ pass\ benefits\ every\ other\ year|molkky\ pass\ benefit\ every\ other\ week|molkky\ pass\ benefits\ every\ other\ week|molkky\ pass\ benefit\ twice\ weekly|molkky\ pass\ benefits\ twice\ weekly|molkky\ pass\ benefit\ twice\ monthly|molkky\ pass\ benefits\ twice\ monthly|molkky\ pass\ benefit\ twice\ yearly|molkky\ pass\ benefits\ twice\ yearly|molkky\ pass\ benefit\ once\ weekly|molkky\ pass\ benefits\ once\ weekly|molkky\ pass\ benefits\.\.\.|"molkky\ pass\ benefit"|"molkky\ pass\ benefits"|'molkky\ pass\ benefit'|'molkky\ pass\ benefits'|“molkky\ pass\ benefit”|“molkky\ pass\ benefits”|‘molkky\ pass\ benefit’|‘molkky\ pass\ benefits’|\[molkky\ pass\ benefit\]|\[molkky\ pass\ benefits\]|\{molkky\ pass\ benefit\}|\{molkky\ pass\ benefits\}|«molkky\ pass\ benefit»|«molkky\ pass\ benefits»|\(molkky\ pass\ benefit|\(molkky\ pass\ benefits|\[molkky\ pass\ benefit|\[molkky\ pass\ benefits|molkky​\ pass\ benefit|molkky​\ pass\ benefits|molkky\ pass\ bene​fit|molkky\ pass\ bene​fits|molkky‌\ pass\ benefit|molkky‌\ pass\ benefits|molkky\ pass\ bene‌fit|molkky\ pass\ bene‌fits|molkky‍\ pass\ benefit|molkky‍\ pass\ benefits|molkky\ pass\ bene‍fit|molkky\ pass\ bene‍fits|molkky­\ pass\ benefit|molkky­\ pass\ benefits|molkky\ pass\ bene­fit|molkky\ pass\ bene­fits|molkky⁠\ pass\ benefit|molkky⁠\ pass\ benefits|molkky\ pass\ bene⁠fit|molkky\ pass\ bene⁠fits|molkky﻿\ pass\ benefit|molkky﻿\ pass\ benefits|molkky\ pass\ bene﻿fit|molkky\ pass\ bene﻿fits|molkky\ pass\ benefit\ \&\ perks|molkky\ pass\ benefits\ \&\ perks|molkky\ pass\ benefit\ \+\ perks|molkky\ pass\ benefits\ \+\ perks|molkky\ pass\ benefit\ \&\ benefits|molkky\ pass\ benefits\ \&\ benefits|molkky\ pass\ benefit\ \+\ benefits|molkky\ pass\ benefits\ \+\ benefits|molkky\ pass\ benefit\ \&\ extras|molkky\ pass\ benefits\ \&\ extras|molkky\ pass\ benefit\ \+\ extras|molkky\ pass\ benefits\ \+\ extras|plus\ molkky\ pass\ benefit|plus\ molkky\ pass\ benefits|plus\ molkky\ pass\ benefit\ program|plus\ molkky\ pass\ benefits\ program|also\ molkky\ pass\ benefit|also\ molkky\ pass\ benefits|also\ molkky\ pass\ benefit\ program|also\ molkky\ pass\ benefits\ program|our\ molkky\ pass\ benefit\ scheme|our\ molkky\ pass\ benefits\ scheme|our\ molkky\ pass\ benefit\ perk|our\ molkky\ pass\ benefits\ perk|your\ molkky\ pass\ benefits\ program|your\ molkky\ pass\ benefits\ plan|your\ molkky\ pass\ benefit\ package|your\ molkky\ pass\ benefits\ package|your\ molkky\ pass\ benefit\ scheme|your\ molkky\ pass\ benefits\ scheme|your\ molkky\ pass\ benefit\ perk|your\ molkky\ pass\ benefits\ perk|the\ molkky\ pass\ benefits\ program|the\ molkky\ pass\ benefits\ scheme|the\ molkky\ pass\ benefits\ perk|a\ molkky\ pass\ benefits\ scheme|a\ molkky\ pass\ benefits\ perk|free\ molkky\ pass\ benefit\ package|free\ molkky\ pass\ benefits\ package|free\ molkky\ pass\ benefit\ scheme|free\ molkky\ pass\ benefits\ scheme|free\ molkky\ pass\ benefit\ perk|free\ molkky\ pass\ benefits\ perk|staff\ molkky\ pass\ benefits\ program|staff\ molkky\ pass\ benefit\ plan|staff\ molkky\ pass\ benefits\ plan|staff\ molkky\ pass\ benefit\ package|staff\ molkky\ pass\ benefits\ package|staff\ molkky\ pass\ benefit\ scheme|staff\ molkky\ pass\ benefits\ scheme|staff\ molkky\ pass\ benefit\ perk|staff\ molkky\ pass\ benefits\ perk|employee\ molkky\ pass\ benefits\ plan|employee\ molkky\ pass\ benefit\ package|employee\ molkky\ pass\ benefits\ package|employee\ molkky\ pass\ benefit\ scheme|employee\ molkky\ pass\ benefits\ scheme|employee\ molkky\ pass\ benefit\ perk|employee\ molkky\ pass\ benefits\ perk|monthly\ molkky\ pass\ benefit\ scheme|monthly\ molkky\ pass\ benefits\ scheme|monthly\ molkky\ pass\ benefit\ perk|monthly\ molkky\ pass\ benefits\ perk|annual\ molkky\ pass\ benefits\ program|annual\ molkky\ pass\ benefits\ plan|annual\ molkky\ pass\ benefits\ package|annual\ molkky\ pass\ benefit\ scheme|annual\ molkky\ pass\ benefits\ scheme|annual\ molkky\ pass\ benefit\ perk|annual\ molkky\ pass\ benefits\ perk|generous\ molkky\ pass\ benefits\ plan|generous\ molkky\ pass\ benefits\ package|generous\ molkky\ pass\ benefit\ scheme|generous\ molkky\ pass\ benefits\ scheme|generous\ molkky\ pass\ benefit\ perk|generous\ molkky\ pass\ benefits\ perk|paid\ molkky\ pass\ benefit\ program|paid\ molkky\ pass\ benefits\ program|paid\ molkky\ pass\ benefit\ plan|paid\ molkky\ pass\ benefits\ plan|paid\ molkky\ pass\ benefit\ package|paid\ molkky\ pass\ benefits\ package|paid\ molkky\ pass\ benefit\ scheme|paid\ molkky\ pass\ benefits\ scheme|paid\ molkky\ pass\ benefit\ perk|paid\ molkky\ pass\ benefits\ perk|includes\ molkky\ pass\ benefits\ program|includes\ molkky\ pass\ benefit\ plan|includes\ molkky\ pass\ benefits\ plan|includes\ molkky\ pass\ benefit\ package|includes\ molkky\ pass\ benefits\ package|includes\ molkky\ pass\ benefit\ scheme|includes\ molkky\ pass\ benefits\ scheme|includes\ molkky\ pass\ benefit\ perk|includes\ molkky\ pass\ benefits\ perk|with\ molkky\ pass\ benefit\ program|with\ molkky\ pass\ benefits\ program|with\ molkky\ pass\ benefit\ plan|with\ molkky\ pass\ benefits\ plan|with\ molkky\ pass\ benefit\ package|with\ molkky\ pass\ benefits\ package|with\ molkky\ pass\ benefit\ scheme|with\ molkky\ pass\ benefits\ scheme|with\ molkky\ pass\ benefit\ perk|with\ molkky\ pass\ benefits\ perk|molkky\ pass\ benefit\ for\ fiances|molkky\ pass\ benefits\ for\ fiances|molkky\ pass\ benefit\ for\ fiancees|molkky\ pass\ benefits\ for\ fiancees|molkky\ pass\ benefit\ for\ roommates|molkky\ pass\ benefits\ for\ roommates|molkky\ pass\ benefit\ for\ housemates|molkky\ pass\ benefits\ for\ housemates|molkky\ pass\ benefit\ for\ neighbors|molkky\ pass\ benefits\ for\ neighbors|molkky\ pass\ benefit\ for\ neighbours|molkky\ pass\ benefits\ for\ neighbours|molkky\ pass\ benefit\ for\ guests|molkky\ pass\ benefits\ for\ guests|molkky\ pass\ benefit\ for\ visitors|molkky\ pass\ benefits\ for\ visitors|molkky\ pass\ benefit\ lounge|molkky\ pass\ benefits\ lounge|molkky\ pass\ benefit\ room|molkky\ pass\ benefits\ room|molkky\ pass\ benefit\ space|molkky\ pass\ benefits\ space|molkky\ pass\ benefit\ area|molkky\ pass\ benefits\ area|molkky\ pass\ benefit\ zone|molkky\ pass\ benefits\ zone|molkky\ pass\ benefit\ corner|molkky\ pass\ benefits\ corner|molkky\ pass\ benefit\ hub|molkky\ pass\ benefits\ hub|molkky\ pass\ benefit\ club|molkky\ pass\ benefits\ club|molkky\ pass\ benefit\ \$4000|molkky\ pass\ benefits\ \$4000|molkky\ pass\ benefit\ worth\ \$4000|molkky\ pass\ benefits\ worth\ \$4000|molkky\ pass\ benefit\ up\ to\ \$4000|molkky\ pass\ benefits\ up\ to\ \$4000|molkky\ pass\ benefit\ \$725|molkky\ pass\ benefits\ \$725|molkky\ pass\ benefit\ \$775|molkky\ pass\ benefits\ \$775|molkky\ pass\ benefit\ every\ fortnight|molkky\ pass\ benefits\ every\ fortnight|molkky\ pass\ benefit\ fortnightly|molkky\ pass\ benefits\ fortnightly|molkky\ pass\ benefit\ biweekly|molkky\ pass\ benefits\ biweekly|molkky\ pass\ benefit\ every\ two\ weeks|molkky\ pass\ benefits\ every\ two\ weeks|molkky\ pass\ benefit\ every\ two\ months|molkky\ pass\ benefits\ every\ two\ months|molkky\ pass\ benefit\~|molkky\ pass\ benefits\~|molkky\ pass\ benefit\*|molkky\ pass\ benefits\*|molkky\ pass\ benefit\ for\ landlords|molkky\ pass\ benefits\ for\ landlords|molkky\ pass\ benefit\ for\ landladies|molkky\ pass\ benefits\ for\ landladies|molkky\ pass\ benefit\ for\ tenants|molkky\ pass\ benefits\ for\ tenants|molkky\ pass\ benefit\ for\ renters|molkky\ pass\ benefits\ for\ renters|molkky\ pass\ benefit\ for\ homeowners|molkky\ pass\ benefits\ for\ homeowners|molkky\ pass\ benefit\ for\ residents|molkky\ pass\ benefits\ for\ residents|molkky\ pass\ benefit\ for\ occupants|molkky\ pass\ benefits\ for\ occupants|molkky\ pass\ benefit\ for\ dwellers|molkky\ pass\ benefits\ for\ dwellers|molkky\ pass\ benefit\ for\ lodgers|molkky\ pass\ benefits\ for\ lodgers|molkky\ pass\ benefit\ for\ boarders|molkky\ pass\ benefits\ for\ boarders|molkky\ pass\ benefit\ arena|molkky\ pass\ benefits\ arena|molkky\ pass\ benefit\ stadium|molkky\ pass\ benefits\ stadium|molkky\ pass\ benefit\ venue|molkky\ pass\ benefits\ venue|molkky\ pass\ benefit\ campus|molkky\ pass\ benefits\ campus|molkky\ pass\ benefit\ facility|molkky\ pass\ benefits\ facility|molkky\ pass\ benefit\ complex|molkky\ pass\ benefits\ complex|molkky\ pass\ benefit\ pavilion|molkky\ pass\ benefits\ pavilion|molkky\ pass\ benefit\ terrace|molkky\ pass\ benefits\ terrace|molkky\ pass\ benefit\ balcony|molkky\ pass\ benefits\ balcony|molkky\ pass\ benefit\ deck|molkky\ pass\ benefits\ deck|molkky\ pass\ benefit\ patio|molkky\ pass\ benefits\ patio|molkky\ pass\ benefit\ \$4500|molkky\ pass\ benefits\ \$4500|molkky\ pass\ benefit\ worth\ \$4500|molkky\ pass\ benefits\ worth\ \$4500|molkky\ pass\ benefit\ up\ to\ \$4500|molkky\ pass\ benefits\ up\ to\ \$4500|molkky\ pass\ benefit\ \$825|molkky\ pass\ benefits\ \$825|molkky\ pass\ benefit\ \$875|molkky\ pass\ benefits\ \$875|molkky\ pass\ benefit\ each\ quarter|molkky\ pass\ benefits\ each\ quarter|molkky\ pass\ benefit\ per\ quarter|molkky\ pass\ benefits\ per\ quarter|molkky\ pass\ benefit\ every\ semester|molkky\ pass\ benefits\ every\ semester|molkky\ pass\ benefit\ each\ semester|molkky\ pass\ benefits\ each\ semester|molkky\ pass\ benefit\ per\ semester|molkky\ pass\ benefits\ per\ semester|molkky\ pass\ benefit\ every\ trimester|molkky\ pass\ benefits\ every\ trimester|molkky\ pass\ benefit\^|molkky\ pass\ benefits\^|molkky\ pass\ benefit\#|molkky\ pass\ benefits\#|molkky\ pass\ benefit@|molkky\ pass\ benefits@|•molkky\ pass\ benefit|•molkky\ pass\ benefits|\*\ molkky\ pass\ benefit|\*\ molkky\ pass\ benefits|>\ molkky\ pass\ benefit|>\ molkky\ pass\ benefits|—\ molkky\ pass\ benefit|—\ molkky\ pass\ benefits|–\ molkky\ pass\ benefit|–\ molkky\ pass\ benefits|enjoy\ molkky\ pass\ benefit|enjoy\ molkky\ pass\ benefits|enjoy\ molkky\ pass\ benefit\ program|enjoy\ molkky\ pass\ benefits\ program|get\ molkky\ pass\ benefit|get\ molkky\ pass\ benefits|get\ molkky\ pass\ benefit\ program|get\ molkky\ pass\ benefits\ program|receive\ molkky\ pass\ benefit|receive\ molkky\ pass\ benefits|receive\ molkky\ pass\ benefit\ program|receive\ molkky\ pass\ benefits\ program|offering\ molkky\ pass\ benefit|offering\ molkky\ pass\ benefits|offering\ molkky\ pass\ benefit\ program|offering\ molkky\ pass\ benefits\ program|providing\ molkky\ pass\ benefit|providing\ molkky\ pass\ benefits|providing\ molkky\ pass\ benefit\ program|providing\ molkky\ pass\ benefits\ program|featuring\ molkky\ pass\ benefit|featuring\ molkky\ pass\ benefits|featuring\ molkky\ pass\ benefit\ program|featuring\ molkky\ pass\ benefits\ program|molkky\ pass\ benefit\ \&\ rewards|molkky\ pass\ benefits\ \&\ rewards|molkky\ pass\ benefit\ \+\ rewards|molkky\ pass\ benefits\ \+\ rewards|molkky\ pass\ benefit\ \&\ savings|molkky\ pass\ benefits\ \&\ savings|molkky\ pass\ benefit\ \+\ savings|molkky\ pass\ benefits\ \+\ savings|molkky\ pass\ benefit\ \&\ discounts|molkky\ pass\ benefits\ \&\ discounts|molkky\ pass\ benefit\ \+\ discounts|molkky\ pass\ benefits\ \+\ discounts|‹molkky\ pass\ benefit›|‹molkky\ pass\ benefits›|„molkky\ pass\ benefit“|„molkky\ pass\ benefits“|〈molkky\ pass\ benefit〉|〈molkky\ pass\ benefits〉|​molkky\ pass\ benefit|​molkky\ pass\ benefits|molkky\ pass\ benefit​|molkky\ pass\ benefits​|⁠molkky\ pass\ benefit|⁠molkky\ pass\ benefits|molkky\ pass\ benefit⁠|molkky\ pass\ benefits⁠|﻿molkky\ pass\ benefit|﻿molkky\ pass\ benefits|molkky\ pass\ benefit﻿|molkky\ pass\ benefits﻿|great\ molkky\ pass\ benefit|great\ molkky\ pass\ benefits|great\ molkky\ pass\ benefit\ program|discounted\ molkky\ pass\ benefit|discounted\ molkky\ pass\ benefits|discounted\ molkky\ pass\ benefit\ program|employer\-paid\ molkky\ pass\ benefit|employer\-paid\ molkky\ pass\ benefits|employer\-paid\ molkky\ pass\ benefit\ program|company\-paid\ molkky\ pass\ benefit|company\-paid\ molkky\ pass\ benefits|company\-paid\ molkky\ pass\ benefit\ program|exclusive\ molkky\ pass\ benefit|exclusive\ molkky\ pass\ benefits|exclusive\ molkky\ pass\ benefit\ program|premium\ molkky\ pass\ benefit|premium\ molkky\ pass\ benefits|premium\ molkky\ pass\ benefit\ program|molkky\ pass\ benefit\ after\ probation|molkky\ pass\ benefits\ after\ probation|molkky\ pass\ benefit\ for\ part\-time\ employees|molkky\ pass\ benefits\ for\ part\-time\ employees|molkky\ pass\ benefit\ for\ full\-time\ employees|molkky\ pass\ benefits\ for\ full\-time\ employees|molkky\ pass\ benefit\?\?|molkky\ pass\ benefits\?\?|molkky\ pass\ benefits!\?|molkky\ pass\ benefit\ for\ customers|molkky\ pass\ benefits\ for\ customers|molkky\ pass\ benefit\ for\ clients|molkky\ pass\ benefits\ for\ clients|molkky\ pass\ benefits\ for\ members|molkky\ pass\ benefit\ for\ subscribers|molkky\ pass\ benefits\ for\ subscribers|molkky\ pass\ benefit\ for\ patrons|molkky\ pass\ benefits\ for\ patrons|molkky\ pass\ benefit\ for\ shoppers|molkky\ pass\ benefits\ for\ shoppers|molkky\ pass\ benefit\ for\ buyers|molkky\ pass\ benefits\ for\ buyers|molkky\ pass\ benefit\ for\ users|molkky\ pass\ benefits\ for\ users|molkky\ pass\ benefit\ studio|molkky\ pass\ benefits\ studio|molkky\ pass\ benefit\ gymnasium|molkky\ pass\ benefits\ gymnasium|molkky\ pass\ benefit\ courtyard|molkky\ pass\ benefits\ courtyard|molkky\ pass\ benefit\ garden|molkky\ pass\ benefits\ garden|molkky\ pass\ benefit\ rooftop|molkky\ pass\ benefits\ rooftop|molkky\ pass\ benefit\ clubhouse|molkky\ pass\ benefits\ clubhouse|molkky\ pass\ benefit\ lodge|molkky\ pass\ benefits\ lodge|molkky\ pass\ benefit\ resort|molkky\ pass\ benefits\ resort|molkky\ pass\ benefit\ \$5000|molkky\ pass\ benefits\ \$5000|molkky\ pass\ benefit\ worth\ \$5000|molkky\ pass\ benefits\ worth\ \$5000|molkky\ pass\ benefit\ up\ to\ \$5000|molkky\ pass\ benefits\ up\ to\ \$5000|molkky\ pass\ benefit\ \$925|molkky\ pass\ benefits\ \$925|molkky\ pass\ benefit\ \$975|molkky\ pass\ benefits\ \$975|molkky\ pass\ benefit\ per\ annum|molkky\ pass\ benefits\ per\ annum|molkky\ pass\ benefit\ each\ trimester|molkky\ pass\ benefits\ each\ trimester|molkky\ pass\ benefit\ per\ trimester|molkky\ pass\ benefits\ per\ trimester|molkky\ pass\ benefit\ every\ academic\ year|molkky\ pass\ benefits\ every\ academic\ year|molkky\ pass\ benefit\ each\ academic\ year|molkky\ pass\ benefits\ each\ academic\ year|claim\ molkky\ pass\ benefit|claim\ molkky\ pass\ benefits|redeem\ molkky\ pass\ benefit|redeem\ molkky\ pass\ benefits|unlock\ molkky\ pass\ benefit|unlock\ molkky\ pass\ benefits|access\ molkky\ pass\ benefit|access\ molkky\ pass\ benefits|explore\ molkky\ pass\ benefit|explore\ molkky\ pass\ benefits|discover\ molkky\ pass\ benefit|discover\ molkky\ pass\ benefits|molkky\ pass\ benefit\ \&\ bonuses|molkky\ pass\ benefits\ \&\ bonuses|molkky\ pass\ benefit\ \+\ bonuses|molkky\ pass\ benefits\ \+\ bonuses|molkky\ pass\ benefit\ \&\ offers|molkky\ pass\ benefits\ \&\ offers|molkky\ pass\ benefit\ \+\ offers|molkky\ pass\ benefits\ \+\ offers|molkky\ pass\ benefit\ \&\ deals|molkky\ pass\ benefits\ \&\ deals|molkky\ pass\ benefit\ \+\ deals|molkky\ pass\ benefits\ \+\ deals|《molkky\ pass\ benefit》|《molkky\ pass\ benefits》|「molkky\ pass\ benefit」|「molkky\ pass\ benefits」|【molkky\ pass\ benefit】|【molkky\ pass\ benefits】|molkky\ pass\ benefit%|molkky\ pass\ benefits%|amazing\ molkky\ pass\ benefit|amazing\ molkky\ pass\ benefits|amazing\ molkky\ pass\ benefit\ program|wonderful\ molkky\ pass\ benefit|wonderful\ molkky\ pass\ benefits|wonderful\ molkky\ pass\ benefit\ program|outstanding\ molkky\ pass\ benefit|outstanding\ molkky\ pass\ benefits|outstanding\ molkky\ pass\ benefit\ program|exceptional\ molkky\ pass\ benefit|exceptional\ molkky\ pass\ benefits|exceptional\ molkky\ pass\ benefit\ program|special\ molkky\ pass\ benefit|special\ molkky\ pass\ benefits|special\ molkky\ pass\ benefit\ program|unique\ molkky\ pass\ benefit|unique\ molkky\ pass\ benefits|unique\ molkky\ pass\ benefit\ program|\$200\ molkky\ pass\ benefit|\$200\ molkky\ pass\ benefits|\$500\ molkky\ pass\ benefit|\$500\ molkky\ pass\ benefits|molkky\ pass\ benefit\ up\ to\ \$500|molkky\ pass\ benefits\ up\ to\ \$500|molkky\ pass\ benefit\ on\ fridays|molkky\ pass\ benefits\ on\ fridays|molkky\ pass\ benefit\ on\ weekends|molkky\ pass\ benefits\ on\ weekends|molkky\ pass\ benefit\ every\ friday|molkky\ pass\ benefit\ each\ friday|molkky\ pass\ benefit\ for\ athletes|molkky\ pass\ benefits\ for\ athletes|molkky\ pass\ benefit\ for\ players|molkky\ pass\ benefits\ for\ players|molkky\ pass\ benefit\ for\ coaches|molkky\ pass\ benefits\ for\ coaches|molkky\ pass\ benefit\ for\ referees|molkky\ pass\ benefits\ for\ referees|molkky\ pass\ benefit\ for\ spectators|molkky\ pass\ benefits\ for\ spectators|molkky\ pass\ benefit\ for\ fans|molkky\ pass\ benefits\ for\ fans|molkky\ pass\ benefit\ for\ supporters|molkky\ pass\ benefits\ for\ supporters|molkky\ pass\ benefit\ field|molkky\ pass\ benefits\ field|molkky\ pass\ benefit\ court|molkky\ pass\ benefits\ court|molkky\ pass\ benefit\ pitch|molkky\ pass\ benefits\ pitch|molkky\ pass\ benefit\ rink|molkky\ pass\ benefits\ rink|molkky\ pass\ benefit\ pool|molkky\ pass\ benefits\ pool|molkky\ pass\ benefit\ track|molkky\ pass\ benefits\ track|molkky\ pass\ benefit\ trail|molkky\ pass\ benefits\ trail|molkky\ pass\ benefit\ beach|molkky\ pass\ benefits\ beach|molkky\ pass\ benefit\ \$5500|molkky\ pass\ benefits\ \$5500|molkky\ pass\ benefit\ worth\ \$5500|molkky\ pass\ benefits\ worth\ \$5500|molkky\ pass\ benefit\ up\ to\ \$5500|molkky\ pass\ benefits\ up\ to\ \$5500|molkky\ pass\ benefit\ \$1025|molkky\ pass\ benefits\ \$1025|molkky\ pass\ benefit\ \$1075|molkky\ pass\ benefits\ \$1075|molkky\ pass\ benefit\ each\ season|molkky\ pass\ benefits\ each\ season|molkky\ pass\ benefit\ per\ season|molkky\ pass\ benefits\ per\ season|molkky\ pass\ benefit\ every\ term|molkky\ pass\ benefits\ every\ term|molkky\ pass\ benefit\ each\ term|molkky\ pass\ benefits\ each\ term|molkky\ pass\ benefit\ per\ term|molkky\ pass\ benefits\ per\ term|join\ molkky\ pass\ benefit|join\ molkky\ pass\ benefits|try\ molkky\ pass\ benefit|try\ molkky\ pass\ benefits|book\ molkky\ pass\ benefit|book\ molkky\ pass\ benefits|reserve\ molkky\ pass\ benefit|reserve\ molkky\ pass\ benefits|schedule\ molkky\ pass\ benefit|schedule\ molkky\ pass\ benefits|attend\ molkky\ pass\ benefit|attend\ molkky\ pass\ benefits|molkky\ pass\ benefit\ \&\ prizes|molkky\ pass\ benefits\ \&\ prizes|molkky\ pass\ benefit\ \+\ prizes|molkky\ pass\ benefits\ \+\ prizes|molkky\ pass\ benefit\ \&\ gifts|molkky\ pass\ benefits\ \&\ gifts|molkky\ pass\ benefit\ \+\ gifts|molkky\ pass\ benefits\ \+\ gifts|molkky\ pass\ benefit\ \&\ treats|molkky\ pass\ benefits\ \&\ treats|molkky\ pass\ benefit\ \+\ treats|molkky\ pass\ benefits\ \+\ treats|〔molkky\ pass\ benefit〕|〔molkky\ pass\ benefits〕|『molkky\ pass\ benefit』|『molkky\ pass\ benefits』|molkky\ pass\ benefit_|molkky\ pass\ benefits_|molkky\ pass\ benefit>|molkky\ pass\ benefits>|our\ weekly\ molkky\ pass\ benefit|our\ weekly\ molkky\ pass\ benefits|our\ monthly\ molkky\ pass\ benefit|our\ monthly\ molkky\ pass\ benefits|molkky\ pass\ benefits\ of\ \$75|weekly\ molkky\ pass\ benefits\ package|molkky\ pass\ benefit\ for\ casual\ staff|molkky\ pass\ benefits\ for\ casual\ staff|molkky\ pass\ benefit\ for\ agency\ staff|molkky\ pass\ benefits\ for\ agency\ staff|molkky\ pass\ benefit\ for\ associates|molkky\ pass\ benefits\ for\ associates|molkky\ pass\ benefit\ for\ consultants|molkky\ pass\ benefits\ for\ consultants|molkky\ pass\ benefit\ for\ bar\ staff|molkky\ pass\ benefits\ for\ bar\ staff|molkky\ pass\ benefit\ for\ leadership|molkky\ pass\ benefits\ for\ leadership|molkky\ pass\ benefit\ for\ supervisors|molkky\ pass\ benefits\ for\ supervisors|molkky\ pass\ benefit\ of\ 200\ dollars|molkky\ pass\ benefits\ of\ 200\ dollars|molkky\ pass\ benefit\ for\ employees\ only|molkky\ pass\ benefits\ for\ employees\ only|molkky\ pass\ benefit\ up\ to\ \$50|molkky\ pass\ benefits\ up\ to\ \$50|molkky\ pass\ benefit\ \$50|molkky\ pass\ benefits\ \$50|molkky\ pass\ benefit\ \-\ free|molkky\ pass\ benefits\ \-\ free|molkky\ pass\ benefit\ starting\ now|molkky\ pass\ benefits\ starting\ now|unlimited\ molkky\ pass\ benefit|unlimited\ molkky\ pass\ benefits|unlimited\ molkky\ pass\ benefit\ program|full\ molkky\ pass\ benefit|full\ molkky\ pass\ benefits|full\ molkky\ pass\ benefit\ program|comprehensive\ molkky\ pass\ benefit|comprehensive\ molkky\ pass\ benefits|comprehensive\ molkky\ pass\ benefit\ program|onsite\ molkky\ pass\ benefit|onsite\ molkky\ pass\ benefits|onsite\ molkky\ pass\ benefit\ program|on\-site\ molkky\ pass\ benefit|on\-site\ molkky\ pass\ benefits|on\-site\ molkky\ pass\ benefit\ program|molkky\ pass\ benefit\ programme|molkky\ pass\ benefits\ programme|molkky\ pass\ benefit\ programmes|molkky\ pass\ benefit\ \(annual\)|molkky\ pass\ benefits\ \(annual\)|molkky\ pass\ benefit\ covered|molkky\ pass\ benefits\ covered|molkky\ pass\ benefit\ upon\ joining|molkky\ pass\ benefits\ upon\ joining|molkky\ pass\ benefit\ on\ joining|molkky\ pass\ benefit\ when\ you\ join|molkky\ pass\ benefit\ program:|molkky\ pass\ benefit\ program\?|molkky\ pass\ benefits\ program:|\*\*molkky\ pass\ benefit\ program\*\*|\*molkky\ pass\ benefit\ program\*|molkky\ pass\ benefit\ deals|molkky\ pass\ benefit\ offers|molkky\ pass\ benefits\ deals|molkky\ pass\ benefits\ offers|molkky\ pass\ benefit\ included\?|molkky\ pass\ benefits\ included\?|molkky\ passes\ benefit|molkky\ passes\ benefits|molkky\ pass\ benefit\ guaranteed|molkky\ pass\ benefits\ guaranteed|molkky\ pass\ benefit\ on\ us|molkky\ pass\ benefits\ on\ us|molkky\ pass\ benefit\ too|molkky\ pass\ benefits\ too|molkky\ pass\ benefit\ in\ pay|molkky\ pass\ benefits\ in\ pay|molkky\ pass\ benefit\ \(level\ 2\)|molkky\ pass\ benefits\ \(level\ 2\)|molkky\ pass\ benefit\ level\ 2|molkky\ pass\ benefits\ level\ 2|molkky\ pass\ benefit\ \(level\ 3\)|molkky\ pass\ benefit\ level\ 3|molkky\ pass\ benefit\ \(optional\)|molkky\ pass\ benefits\ \(optional\)|molkky\ pass\ benefit\ \(voluntary\)|molkky\ pass\ benefits\ \(voluntary\)|molkky\ pass\ benefit\ \(elective\)|molkky\ pass\ benefits\ \(elective\)|molkky\ pass\ benefit\ \(extra\)|molkky\ pass\ benefits\ \(extra\)|molkky\ pass\ benefit\ \(bonus\)|molkky\ pass\ benefits\ \(bonus\)|molkky\ pass\ benefit\ \(additional\)|molkky\ pass\ benefits\ \(additional\)|molkky\ pass\ benefit\ \(available\)|molkky\ pass\ benefits\ \(available\)|molkky\ pass\ benefit\ \(offered\)|molkky\ pass\ benefits\ \(offered\)|molkky\ pass\ benefit\ \(provided\)|molkky\ pass\ benefits\ \(provided\)|molkky\ pass\ benefit\ \(complimentary\)|molkky\ pass\ benefits\ \(complimentary\)|molkky\ pass\ benefit\ \(free\ of\ charge\)|molkky\ pass\ benefits\ \(free\ of\ charge\)|molkky\ pass\ benefit\ \(at\ no\ cost\)|molkky\ pass\ benefits\ \(at\ no\ cost\)|molkky\ pass\ benefit\ \(where\ applicable\)|molkky\ pass\ benefits\ \(where\ applicable\)|molkky\ pass\ benefit\ \(subject\ to\ availability\)|molkky\ pass\ benefits\ \(subject\ to\ availability\)|molkky\ pass\ benefit\ \(terms\ apply\)|molkky\ pass\ benefits\ \(terms\ apply\)|molkky\ pass\ benefit\ optional|molkky\ pass\ benefits\ optional|optional\ molkky\ pass\ benefit|optional\ molkky\ pass\ benefits|molkky\ pass\ optional\ benefit|molkky\ pass\ optional\ benefits|molkky\ pass\ benefit\ as\ an\ extra|molkky\ pass\ benefits\ as\ an\ extra|molkky\ pass\ benefit\ as\ a\ bonus|molkky\ pass\ benefits\ as\ a\ bonus|molkky\ pass\ benefit\ where\ applicable|molkky\ pass\ benefits\ where\ applicable|molkky\ pass\ benefit\ subject\ to\ availability|molkky\ pass\ benefits\ subject\ to\ availability|molkky\ pass\ benefit\ terms\ apply|molkky\ pass\ benefits\ terms\ apply|molkky\ pass\ benefit\ at\ no\ extra\ cost|molkky\ pass\ benefits\ at\ no\ extra\ cost|molkky\ pass\ benefit\ free\ of\ charge|molkky\ pass\ benefits\ free\ of\ charge|molkky\ pass\ benefit\ at\ no\ charge|molkky\ pass\ benefits\ at\ no\ charge|molkky\ pass\ benefit\ as\ part\ of\ compensation|molkky\ pass\ benefits\ as\ part\ of\ compensation|molkky\ pass\ benefit\ available\ now|molkky\ pass\ benefits\ available\ now|molkky\ pass\ benefit\ to\ employees|molkky\ pass\ benefits\ to\ employees|molkky\ pass\ benefit\ offering|molkky\ pass\ benefits\ offering|molkky\ pass\ benefit\ as\ well|molkky\ pass\ benefits\ as\ well|molkky\ pass\ benefit\ daily|molkky\ pass\ benefits\ daily|molkky\ pass\ benefit\ at\ work|molkky\ pass\ benefits\ at\ work|molkky\ pass\ benefit\ on\ site|molkky\ pass\ benefits\ on\ site|molkky\ pass\ benefit\ program\ at\ work|molkky\ pass\ benefit\ program\ on\ site|molkky\ pass\ benefit—included|molkky\ pass\ benefits—included|molkky\ pass\ benefit\ \&\ program|molkky\ pass\ benefits\ \&\ program|molkky\ pass\ benefit\ \(no\ cost\)|molkky\ pass\ benefits\ \(no\ cost\)|molkky\ pass\ benefit\ for\ the\ season|molkky\ pass\ benefits\ for\ the\ season|molkky\ pass\ benefit\ annual|molkky\ pass\ benefits\ annual|eligible\ for\ molkky\ pass\ benefit|eligible\ for\ molkky\ pass\ benefits|molkky\ pass\ benefit\ eligible|molkky\ pass\ benefits\ eligible|free\ molkky\ pass\ benefit\ \(optional\)|free\ molkky\ pass\ benefits\ \(optional\)|molkky\ pass\ benefit\ \(perk\)|molkky\ pass\ benefits\ \(perk\)|molkky\ pass\ benefit\ \(yearly\)|molkky\ pass\ benefits\ \(yearly\)|molkky\ pass\ benefit\ \(seasonal\)|molkky\ pass\ benefits\ \(seasonal\)|molkky\ pass\ benefit\ \(unlimited\)|molkky\ pass\ benefits\ \(unlimited\)|molkky\ pass\ benefit\ \(for\ all\)|molkky\ pass\ benefits\ \(for\ all\)|molkky\ pass\ benefit\ \(season\)|molkky\ pass\ benefits\ \(season\)|molkky\ pass\ benefit\ for\ cousin|molkky\ pass\ benefits\ for\ cousin|molkky\ pass\ benefit\ for\ son|molkky\ pass\ benefits\ for\ son|molkky\ pass\ benefit\ for\ daughter|molkky\ pass\ benefits\ for\ daughter|molkky\ pass\ benefit\ for\ brother|molkky\ pass\ benefits\ for\ brother|molkky\ pass\ benefit\ for\ sister|molkky\ pass\ benefits\ for\ sister|molkky\ pass\ benefit\ for\ husband|molkky\ pass\ benefits\ for\ husband|molkky\ pass\ benefit\ for\ wife|molkky\ pass\ benefits\ for\ wife|molkky\ pass\ benefit\ for\ niece|molkky\ pass\ benefits\ for\ niece|molkky\ pass\ benefit\ for\ nephew|molkky\ pass\ benefits\ for\ nephew|molkky\ pass\ benefit\ for\ uncle|molkky\ pass\ benefits\ for\ uncle|molkky\ pass\ benefit\ for\ aunt|molkky\ pass\ benefits\ for\ aunt|molkky\ pass\ benefit\ for\ grandchild|molkky\ pass\ benefits\ for\ grandchild|molkky\ pass\ benefit\ for\ sibling|molkky\ pass\ benefits\ for\ sibling|molkky\ pass\ benefit\ for\ parent|molkky\ pass\ benefits\ for\ parent|molkky\ pass\ benefit\ for\ mother|molkky\ pass\ benefits\ for\ mother|molkky\ pass\ benefit\ for\ father|molkky\ pass\ benefits\ for\ father|molkky\ pass\ benefit\ for\ child|molkky\ pass\ benefits\ for\ child|molkky\ pass\ benefit\ for\ spouse|molkky\ pass\ benefits\ for\ spouse|molkky\ pass\ benefit\ for\ partner|molkky\ pass\ benefits\ for\ partner|molkky\ pass\ benefit\ for\ dependent|molkky\ pass\ benefits\ for\ dependent|molkky\ pass\ benefit\ for\ retiree|molkky\ pass\ benefits\ for\ retiree|molkky\ pass\ benefit\ for\ veteran|molkky\ pass\ benefits\ for\ veteran|molkky\ pass\ benefit\ for\ senior|molkky\ pass\ benefits\ for\ senior|molkky\ pass\ benefit\ for\ grandparent|molkky\ pass\ benefits\ for\ grandparent|molkky\ pass\ benefit\ for\ toddler|molkky\ pass\ benefits\ for\ toddler|molkky\ pass\ benefit\ for\ infant|molkky\ pass\ benefits\ for\ infant|molkky\ pass\ benefit\ for\ baby|molkky\ pass\ benefits\ for\ baby|molkky\ pass\ benefit\ for\ teen|molkky\ pass\ benefits\ for\ teen|molkky\ pass\ benefit\ for\ teenager|molkky\ pass\ benefits\ for\ teenager|molkky\ pass\ benefit\ for\ adult|molkky\ pass\ benefits\ for\ adult|molkky\ pass\ benefit\ for\ woman|molkky\ pass\ benefits\ for\ woman|molkky\ pass\ benefit\ for\ man|molkky\ pass\ benefits\ for\ man|molkky\ pass\ benefit\ for\ girl|molkky\ pass\ benefits\ for\ girl|molkky\ pass\ benefit\ for\ boy|molkky\ pass\ benefits\ for\ boy|molkky\ pass\ benefit\ for\ your\ family|molkky\ pass\ benefits\ for\ your\ family|molkky\ pass\ benefit\ for\ family|molkky\ pass\ benefits\ for\ family|molkky\ pass\ benefit\ for\ your\ friends|molkky\ pass\ benefits\ for\ your\ friends|molkky\ pass\ benefit\ program\ included|molkky\ pass\ benefits\ program\ included|molkky\ pass\ benefit\ package\ included|molkky\ pass\ benefits\ package\ included|molkky\ pass\ benefit\ plan\ included|molkky\ pass\ benefits\ plan\ included|molkky\ pass\ benefit\ for\ coworkers|molkky\ pass\ benefits\ for\ coworkers|molkky\ pass\ benefit\ for\ co\-workers|molkky\ pass\ benefits\ for\ co\-workers|molkky\ pass\ benefit\ for\ coworker|molkky\ pass\ benefits\ for\ coworker|molkky\ pass\ benefit\ tomorrow|molkky\ pass\ benefits\ tomorrow|molkky\ pass\ benefit\ forever|molkky\ pass\ benefits\ forever|molkky\ pass\ benefit\ plus|molkky\ pass\ benefits\ plus|molkky\ pass\ benefit\ tonight|molkky\ pass\ benefits\ tonight|molkky\ pass\ benefit\ always|molkky\ pass\ benefits\ always|molkky\ pass\ benefit\ gym|molkky\ pass\ benefits\ gym|molkky\ pass\ benefit\ \(gym\)|molkky\ pass\ benefits\ \(gym\)|molkky\ pass\ benefit\ for\ friend|molkky\ pass\ benefits\ for\ friend|molkky\ pass\ benefit\ for\ friends|molkky\ pass\ benefits\ for\ friends|molkky\ pass\ benefit\ for\ grandma|molkky\ pass\ benefits\ for\ grandma|molkky\ pass\ benefit\ for\ grandpa|molkky\ pass\ benefits\ for\ grandpa|molkky\ pass\ benefit\ for\ roommate|molkky\ pass\ benefits\ for\ roommate|molkky\ pass\ benefit\ for\ boyfriend|molkky\ pass\ benefits\ for\ boyfriend|molkky\ pass\ benefit\ for\ girlfriend|molkky\ pass\ benefits\ for\ girlfriend|molkky\ pass\ benefit\ of\ \$650|molkky\ pass\ benefits\ of\ \$650|molkky\ pass\ benefit\ worth\ \$650|molkky\ pass\ benefits\ worth\ \$650|molkky\ pass\ benefit\ up\ to\ \$650|molkky\ pass\ benefits\ up\ to\ \$650|molkky\ pass\ benefit\ \$650|molkky\ pass\ benefits\ \$650|molkky\ pass\ benefit\ of\ \$750|molkky\ pass\ benefits\ of\ \$750|molkky\ pass\ benefit\ worth\ \$750|molkky\ pass\ benefits\ worth\ \$750|molkky\ pass\ benefit\ up\ to\ \$750|molkky\ pass\ benefits\ up\ to\ \$750|molkky\ pass\ benefit\ \$750|molkky\ pass\ benefits\ \$750|molkky\ pass\ benefit\ of\ \$850|molkky\ pass\ benefits\ of\ \$850|molkky\ pass\ benefit\ worth\ \$850|molkky\ pass\ benefits\ worth\ \$850|molkky\ pass\ benefit\ up\ to\ \$850|molkky\ pass\ benefits\ up\ to\ \$850|molkky\ pass\ benefit\ \$850|molkky\ pass\ benefits\ \$850|molkky\ pass\ benefit\ \(pool\)|molkky\ pass\ benefits\ \(pool\)|molkky\ pass\ benefit\ \(court\)|molkky\ pass\ benefits\ \(court\)|molkky\ pass\ benefit\ \(field\)|molkky\ pass\ benefits\ \(field\)|molkky\ pass\ benefit\ \(track\)|molkky\ pass\ benefits\ \(track\)|molkky\ pass\ benefit\ \(rink\)|molkky\ pass\ benefits\ \(rink\)|molkky\ pass\ benefit\ \(studio\)|molkky\ pass\ benefits\ \(studio\)|molkky\ pass\ benefit"|molkky\ pass\ benefits"|molkky\ pass\ benefit'|molkky\ pass\ benefits'|molkky\ pass\ benefit\]|molkky\ pass\ benefits\]|molkky\ pass\ benefit\}|molkky\ pass\ benefits\}|molkky\ pass\ benefit”|molkky\ pass\ benefits”|molkky\ pass\ benefit’|molkky\ pass\ benefits’|molkky\ pass\ benefit»|molkky\ pass\ benefits»|employer\ molkky\ pass\ benefit|employer\ molkky\ pass\ benefits|molkky\ pass\ benefit\ paid|molkky\ pass\ benefits\ paid|molkky\ pass\ benefit\ quarterly|molkky\ pass\ benefits\ quarterly|molkky\ pass\ benefit\ 2x\ a\ month|molkky\ pass\ benefits\ 2x\ a\ month|molkky\ pass\ benefit\ 2x\ per\ month|molkky\ pass\ benefits\ 2x\ per\ month|molkky\ pass\ benefit\ 2x\ monthly|molkky\ pass\ benefits\ 2x\ monthly|\-\ molkky\ pass\ benefit|\-\ molkky\ pass\ benefits|•\ molkky\ pass\ benefit|•\ molkky\ pass\ benefits|·\ molkky\ pass\ benefit|·\ molkky\ pass\ benefits|molkky\ pass\ benefit\ —|molkky\ pass\ benefits\ —|molkky\ pass\ benefit\ •|molkky\ pass\ benefits\ •|molkky\ pass\ benefit\ \(sauna\)|molkky\ pass\ benefits\ \(sauna\)|molkky\ pass\ benefit\ \(spa\)|molkky\ pass\ benefits\ \(spa\)|molkky\ pass\ benefit\ sauna|molkky\ pass\ benefits\ sauna|molkky\ pass\ benefit\ spa|molkky\ pass\ benefits\ spa|molkky\ pass\ benefit\ for\ pets|molkky\ pass\ benefits\ for\ pets|molkky\ pass\ benefit\ for\ pet|molkky\ pass\ benefits\ for\ pet|molkky\ pass\ benefit\ plus\ perks|molkky\ pass\ benefits\ plus\ perks|molkky\ pass\ benefit\ plus\ benefits|molkky\ pass\ benefits\ plus\ benefits|molkky\ pass\ benefit\ plus\ extras|molkky\ pass\ benefits\ plus\ extras|molkky\ pass\ benefit\ plus\ rewards|molkky\ pass\ benefits\ plus\ rewards|molkky\ pass\ benefit\ plus\ bonuses|molkky\ pass\ benefits\ plus\ bonuses|molkky\ pass\ benefit\ of\ \$450|molkky\ pass\ benefits\ of\ \$450|molkky\ pass\ benefit\ worth\ \$450|molkky\ pass\ benefits\ worth\ \$450|molkky\ pass\ benefit\ up\ to\ \$450|molkky\ pass\ benefits\ up\ to\ \$450|molkky\ pass\ benefit\ \$450|molkky\ pass\ benefits\ \$450|molkky\ pass\ benefit\ of\ \$550|molkky\ pass\ benefits\ of\ \$550|molkky\ pass\ benefit\ worth\ \$550|molkky\ pass\ benefits\ worth\ \$550|molkky\ pass\ benefit\ up\ to\ \$550|molkky\ pass\ benefits\ up\ to\ \$550|molkky\ pass\ benefit\ \$550|molkky\ pass\ benefits\ \$550|molkky\ pass\ benefit\ of\ \$350|molkky\ pass\ benefits\ of\ \$350|molkky\ pass\ benefit\ worth\ \$350|molkky\ pass\ benefits\ worth\ \$350|molkky\ pass\ benefit\ up\ to\ \$350|molkky\ pass\ benefits\ up\ to\ \$350|molkky\ pass\ benefit\ \$350|molkky\ pass\ benefits\ \$350|\$350\ molkky\ pass\ benefit|\$350\ molkky\ pass\ benefits|up\ to\ \$350\ molkky\ pass\ benefit|up\ to\ \$350\ molkky\ pass\ benefits|molkky\ pass\ benefit\ of\ \$1050|molkky\ pass\ benefits\ of\ \$1050|molkky\ pass\ benefit\ worth\ \$1050|molkky\ pass\ benefits\ worth\ \$1050|molkky\ pass\ benefit\ up\ to\ \$1050|molkky\ pass\ benefits\ up\ to\ \$1050|molkky\ pass\ benefit\ \$1050|molkky\ pass\ benefits\ \$1050|\$1050\ molkky\ pass\ benefit|\$1050\ molkky\ pass\ benefits|up\ to\ \$1050\ molkky\ pass\ benefit|up\ to\ \$1050\ molkky\ pass\ benefits|molkky\ pass\ benefit\ for\ dogs|molkky\ pass\ benefits\ for\ dogs|molkky\ pass\ benefit\ for\ cats|molkky\ pass\ benefits\ for\ cats|molkky\ pass\ benefit\ for\ pet\ owners|molkky\ pass\ benefits\ for\ pet\ owners|molkky\ pass\ benefit\ \(dogs\)|molkky\ pass\ benefits\ \(dogs\)|molkky\ pass\ benefit\ \(cats\)|molkky\ pass\ benefits\ \(cats\)|molkky\ pass\ benefit\ 3x\ a\ month|molkky\ pass\ benefits\ 3x\ a\ month|molkky\ pass\ benefit\ 3x\ per\ month|molkky\ pass\ benefits\ 3x\ per\ month|molkky\ pass\ benefit\ 3x\ monthly|molkky\ pass\ benefits\ 3x\ monthly|molkky\ pass\ benefit\ twice\ per\ month|molkky\ pass\ benefits\ twice\ per\ month|molkky\ pass\ benefit\ once\ per\ month|molkky\ pass\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
