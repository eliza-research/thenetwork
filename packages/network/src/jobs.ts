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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:caving\ pass\ benefit|caving\ pass\ benefit\ program|caving\ pass\ provided\ benefit|caving\ pass\ allowance\ benefit|caving\ pass\ stipend\ benefit|caving\ pass\ coverage\ benefit|caving\ pass\ perk\ benefit\ program|caving\ pass\ access\ benefit\ program|caving\ pass\ benefit\ provided|employee\ caving\ pass\ benefit|caving\ pass\ benefit\ program\ provided|caving\ pass\ benefits|caving\ pass\ benefit\ included|caving\ pass\ benefit\ package|includes\ caving\ pass\ benefit|free\ caving\ pass\ benefit|caving\ pass\ benefit\-program|caving\-pass\ benefit\-program|caving\ pass\ benefit\ plan|caving\ pass\ benefit\ offered|caving\ pass\ benefits\ program|caving\ pass\-benefit|caving\-pass\ benefit|caving\-pass\-benefit|caving\ pass\-benefit\ program|caving\ pass\ benefits\ package|employee\ caving\ pass\ benefits|caving\ pass\ benefits\ included|caving\-pass\ benefits|caving\ pass\ benefits\ plan|caving\ pass\ benefits\ offered|includes\ caving\ pass\ benefits|free\ caving\ pass\ benefits|a\ caving\ pass\ benefit|the\ caving\ pass\ benefit|\(caving\ pass\ benefit\)|caving\ pass\ benefit\?|caving\ pass\ benefit:|caving\ pass\ benefits\ program\ provided|caving–pass\ benefit|a\ caving\ pass\ benefits|the\ caving\ pass\ benefits|free\ caving\ pass\ benefits\ program|includes\ caving\ pass\ benefit\ program|free\ caving\ pass\ benefit\ program|caving\ pass\ benefit\ available|caving\ pass\ benefits\ available|employee\ caving\ pass\ benefits\ program|our\ caving\ pass\ benefit|with\ caving\ pass\ benefit|caving\ pass–benefit|caving\ pass\ benefit\ for\ employees|caving\ pass\ benefits\ for\ employees|caving\ pass\ benefit\ for\ all\ employees|caving\ pass\ benefits\ for\ all\ employees|caving\ pass\ benefit\ for\ staff|caving\ pass\ benefits\ for\ staff|caving\ pass\ benefit\ for\ all\ staff|caving\ pass\ benefits\ for\ all\ staff|caving—pass\ benefit|caving\ pass—benefit|caving—pass\ benefits|caving\ pass—benefits|caving–pass\ benefits|caving\ pass–benefits|caving\ pass\-benefits|caving\-pass\-benefits|caving\ pass\-benefits\ program|caving\-pass\ benefits\ program|caving\-pass\ benefit\ program|caving\-pass\ benefit\ plan|caving\-pass\ benefits\ plan|caving\ pass\ benefit\ programs|caving\ pass\ benefits\ programs|caving\ pass\ benefits\-program|caving–pass\ benefit\ program|caving—pass\ benefit\ program|a\ caving\ pass\ benefit\ program|the\ caving\ pass\ benefit\ program|a\ caving\ pass\ benefits\ program|caving–pass–benefit|caving–pass–benefits|caving—pass—benefit|caving\ pass\ benefit\ for\ team|caving\ pass\ benefits\ for\ team|caving\ pass\ benefit\ for\ the\ team|caving\ pass\ benefits\ for\ the\ team|including\ caving\ pass\ benefit|including\ caving\ pass\ benefits|includes\ a\ caving\ pass\ benefit|includes\ the\ caving\ pass\ benefit|including\ a\ caving\ pass\ benefit|including\ the\ caving\ pass\ benefit|your\ caving\ pass\ benefit|caving\ pass\ benefit\ packages|caving\ pass\ benefit\ plans|caving\ pass\ benefits\ packages|caving\ pass\ benefits\ plans|caving\ pass\ benefit\ for\ everyone|caving\ pass\ benefits\ for\ everyone|caving\ pass\ benefit\ for\ members|caving\ pass\ benefit\ for\ workers|caving—pass—benefits|caving\ pass\ benefit\ for\ team\ members|caving\ pass\ benefits\ for\ team\ members|caving\ pass\ benefit\ for\ the\ team\ members|caving\ pass\ benefit\ for\ all\ team\ members|caving\ pass\ benefit\ for\ colleagues|caving\ pass\ benefits\ for\ colleagues|caving\ pass\ benefit\ for\ teammates|caving\ pass\ benefits\ for\ teammates|caving\ pass\ benefits\ for\ workers|caving\ pass\ benefit\ for\ all\ workers|caving\ pass\ benefit\ for\ personnel|caving\ pass\ benefits\ for\ personnel|caving\ pass\ benefits\ for\ all\ workers|caving\ pass\ benefit\ for\ all\ colleagues|caving\ pass\ benefits\ for\ all\ colleagues|caving\ pass\ benefit\ for\ all\ teammates|caving\ pass\ benefits\ for\ all\ teammates|caving\ pass\ benefit\ for\ all\ personnel|caving\ pass\ benefits\ for\ all\ personnel|caving\ pass\ benefits\ for\ all\ members|caving\ pass\ benefit\ for\ all\ members|caving\ pass\ benefit\ program\ for\ employees|caving\ pass\ benefits\ program\ for\ employees|caving\ pass\ benefit\ plan\ for\ staff|caving\ pass\ benefits\ plan\ for\ staff|caving\ pass\ benefit\ program\ for\ staff|caving\ pass\ benefit\ plan\ for\ employees|caving\ pass\ benefits\ program\ for\ staff|caving\ pass\ benefits\ plan\ for\ employees|caving\ pass\ benefit\ for\ our\ staff|caving\ pass\ benefits\ for\ our\ staff|caving\ pass\ benefit\ for\ our\ team|caving\ pass\ benefits\ for\ our\ team|caving\ pass\ benefit\ for\ our\ employees|employee\ caving\ pass\ benefit\ program|employee\ caving\ pass\ benefit\ plan|employees\ caving\ pass\ benefit\ program|staff\ caving\ pass\ benefit\ program|monthly\ caving\ pass\ benefit|monthly\ caving\ pass\ benefits|monthly\ caving\ pass\ benefit\ program|monthly\ caving\ pass\ benefits\ program|monthly\ caving\ pass\ benefit\ plan|monthly\ caving\ pass\ benefits\ plan|free\ caving\ pass\ benefit\ plan|free\ caving\ pass\ benefits\ plan|caving\ pass\ benefit\ plan\ provided|caving\ pass\ benefits\ plan\ provided|caving\ pass\ benefit\ package\ provided|our\ caving\ pass\ benefits|caving\-pass\ benefit\ for\ staff|caving\-pass\ benefits\ for\ staff|caving\-pass\ benefit\ for\ employees|caving\-pass\ benefit\ for\ team|caving\-pass\ benefit\ for\ all\ employees|caving\-pass\ benefit\ for\ all\ staff|caving\ pass\ benefit\ for\ contractors|caving\ pass\ benefits\ for\ contractors|caving\ pass\ benefit\ scheme|caving\ pass\ benefits\ scheme|a\ caving\-pass\-benefit|a\ caving\-pass\ benefit|a\ caving\ pass\-benefit|the\ caving\-pass\-benefit|the\ caving\-pass\ benefits|the\ caving\ pass\-benefits|the\ caving\-pass\-benefits|caving\-pass\ benefits\ programs|caving\-pass\-benefits\ programs|caving\ pass\-benefits\ programs|annual\ caving\ pass\ benefit|annual\ caving\ pass\ benefits|annual\ caving\ pass\ benefit\ program|annual\ caving\ pass\ benefit\ plan|caving\ pass\ benefit\ for\ interns|caving\ pass\ benefits\ for\ interns|caving\ pass\ benefit\ program\ for\ interns|generous\ caving\ pass\ benefit|generous\ caving\ pass\ benefits|caving\ pass\ benefit\ for\ you|caving\ pass\ benefits\ for\ you|with\ a\ caving\ pass\ benefit|with\ a\ caving\ pass\ benefits|caving\ pass\ benefit\ program\ for\ team|caving\ pass\ benefits\ program\ for\ team|caving\ pass\ benefit\ plan\ for\ team|caving\ pass\ benefits\ plan\ for\ team|caving\ pass\ benefit\ program\ for\ the\ team|caving\ pass\ benefit\ plan\ for\ the\ team|caving\ pass\ benefit\ program\ for\ our\ team|caving\ pass\ benefit\ plan\ for\ our\ team|caving\ pass\ benefit\ package\ for\ team|caving\ pass\ benefits\ package\ for\ team|caving\ pass\ benefit\ programs\ for\ team|caving\ pass\ benefit\ plans\ for\ team|caving\ pass\ benefit\ for\ new\ hires|caving\ pass\ benefits\ for\ new\ hires|caving\ pass\ benefit\ program\ for\ new\ hires|quarterly\ caving\ pass\ benefit|quarterly\ caving\ pass\ benefits|quarterly\ caving\ pass\ benefit\ program|quarterly\ caving\ pass\ benefit\ plan|caving\ passs\ benefit|caving\ passs\ benefits|caving\ pass\ benefit\ monthly|caving\ pass\ benefits\ monthly|wellness\ caving\ pass\ benefit|caving\ pass\ benefit\.\.\.|caving\ pass\ benefit\ program\ for\ all\ employees|caving\ pass\ benefit\ plan\ for\ all\ staff|caving\ pass\ benefit\ package\ for\ employees|caving\ pass\ benefit\ program\ for\ contractors|caving\ pass\ benefit\ scheme\ for\ employees|caving\ pass\ benefit\ available\ for\ employees|caving\ pass\ benefit\ included\ for\ staff|caving\ pass\ benefit\ stipend|caving\ pass\ benefit\ of\ \$100|caving\ pass\ benefits\ program\ for\ all\ employees|caving\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ caving\ pass\ benefit|free\ monthly\ caving\ pass\ benefits|monthly\ free\ caving\ pass\ benefit|free\ weekly\ caving\ pass\ benefit|free\ annual\ caving\ pass\ benefit|free\ quarterly\ caving\ pass\ benefit|weekly\ caving\ pass\ benefit|weekly\ caving\ pass\ benefits|daily\ caving\ pass\ benefit|daily\ caving\ pass\ benefits|generous\ caving\ pass\ benefit\ program|generous\ caving\ pass\ benefits\ program|generous\ caving\ pass\ benefit\ plan|generous\ caving\ pass\ benefit\ package|monthly\ caving\ pass\ benefit\ package|monthly\ caving\ pass\ benefits\ package|annual\ caving\ pass\ benefit\ package|quarterly\ caving\ pass\ benefit\ package|weekly\ caving\ pass\ benefit\ package|monthly\ caving\ pass\ stipend\ benefit|caving\ pass\ benefit\ entitlement|caving\ pass\ benefits\ entitlement|caving\ pass\ benefit\ offer|caving\ pass\ benefits\ offer|caving\ pass\ benefit\ perk|caving\ pass\ benefits\ perk|caving\ pass\ benefit\ available\ for\ staff|caving\ pass\ benefit\ \(included\)|caving\ pass\ benefits\ \(included\)|free\ caving\ pass\ benefit\ for\ staff|free\ caving\ pass\ benefits\ for\ staff|free\ caving\ pass\ benefit\ for\ employees|free\ caving\ pass\ benefits\ for\ employees|free\ caving\ pass\ benefit\ for\ team|free\ caving\ pass\ benefit\ for\ all\ staff|free\ caving\ pass\ benefit\ for\ our\ staff|free\ caving\ pass\ benefit\ for\ our\ team|our\ caving\ pass\ benefit\ program|our\ caving\ pass\ benefits\ program|our\ caving\ pass\ benefit\ plan|our\ caving\ pass\ benefits\ plan|our\ caving\ pass\ benefit\ package|our\ caving\ pass\ benefits\ package|your\ caving\ pass\ benefit\ program|your\ caving\ pass\ benefit\ plan|caving\ pass\ benefit\ for\ remote\ staff|caving\ pass\ benefits\ for\ remote\ staff|caving\ pass\ benefit\ for\ remote\ employees|caving\ pass\ benefits\ for\ remote\ employees|caving\ pass\ benefit\ for\ remote\ team|caving\ pass\ benefit\ for\ remote\ workers|caving\ pass\ benefit\ for\ remote\ team\ members|remote\ caving\ pass\ benefit|remote\ caving\ pass\ benefits|remote\ caving\ pass\ benefit\ program|caving\ pass\ benefit\ for\ hybrid\ staff|caving\ pass\ benefit\ for\ hybrid\ employees|hybrid\ caving\ pass\ benefit|caving\ pass\ benefit\ for\ on\-site\ staff|staff\ caving\ pass\ benefit|staff\ caving\ pass\ benefits|caving\ pass\ benefit\ schemes|caving\ pass\ benefits\ schemes|caving\ pass\ benefit\ of\ \$50|caving\ pass\ benefits\ of\ \$50|caving\ pass\ benefit\ of\ \$25|caving\ pass\ benefit\ of\ \$200|monthly\ free\ caving\ pass\ benefits|free\ monthly\ caving\ pass\ benefit\ program|with\ caving\ pass\ benefits|with\ the\ caving\ pass\ benefit|with\ the\ caving\ pass\ benefits|our\ caving\ pass\ benefit\ for\ staff|our\ caving\ pass\ benefits\ for\ staff|our\ caving\ pass\ benefit\ for\ employees|our\ caving\ pass\ benefit\ for\ team|your\ caving\ pass\ benefit\ for\ staff|caving\ pass\ benefits\ provided|caving\ pass\ benefit\ provided\ for\ staff|weekly\ caving\ pass\ benefit\ program|weekly\ caving\ pass\ benefits\ program|weekly\ caving\ pass\ benefit\ plan|daily\ caving\ pass\ benefit\ program|caving\ pass\ benefit\ for\ part\-timers|caving\ pass\ benefits\ for\ part\-timers|caving\ pass\ benefit\ for\ part\-time\ staff|caving\ pass\ benefit\ for\ full\-time\ staff|complimentary\ caving\ pass\ benefit|complimentary\ caving\ pass\ benefits|caving\ pass\ benefit\ for\ vendors|caving\ pass\ benefits\ for\ vendors|caving\ pass\ benefit\ onsite|caving\ pass\ benefits\ onsite|caving\ pass\ benefit\ on\-site|caving\ pass\ benefit\ for\ seasonal\ staff|caving\ pass\ benefits\ for\ seasonal\ staff|caving\ pass\ benefit\ for\ temporary\ staff|caving\ pass\ benefits\ for\ temporary\ staff|caving\ pass\ benefit\ for\ contract\ staff|caving\ pass\ benefits\ for\ contract\ staff|caving\ pass\ benefits\ for\ on\-site\ staff|caving\ pass\ benefits\ for\ on\-site\ employees|caving\ pass\ benefits\ for\ hybrid\ staff|caving\ pass\ benefits\ for\ hybrid\ employees|caving\ pass\ benefit\ for\ hybrid\ team|caving\ pass\ benefits\ for\ hybrid\ team|caving\ pass\ benefits\ for\ remote\ workers|caving\ pass\ benefit\ for\ on\-site\ team|caving\ pass\ benefits\ for\ on\-site\ team|caving\ pass\ benefit\ for\ on\-site\ workers|caving\ pass\ benefits\ for\ on\-site\ workers|caving\ pass\ benefit\ included\ for\ everyone|caving\ pass\ benefits\ included\ for\ everyone|caving\ pass\ benefit\ \(free\)|caving\ pass\ benefits\ \(free\)|caving\ pass\ benefit\ for\ seasonal\ employees|caving\ pass\ benefit\ for\ temporary\ employees|seasonal\ caving\ pass\ benefit|temporary\ caving\ pass\ benefit|caving\ pass\ benefit\ for\ seasonal\ workers|caving\ pass\ benefits\ for\ seasonal\ workers|caving\ pass\ benefit\ for\ contract\ workers|caving\ pass\ benefits\ for\ contract\ workers|caving\ pass\ benefit\ for\ hybrid\ workers|caving\ pass\ benefits\ for\ hybrid\ workers|caving\ pass\ benefit\ options|caving\ pass\ benefits\ options|caving\ pass\ benefit\ option|caving\ pass\ benefit\ for\ volunteers|caving\ pass\ benefits\ for\ volunteers|caving\ pass\ benefits\?|caving\ pass\ benefits:|caving\ pass\ benefits\.|caving\ pass\ benefits!|caving\ pass\ benefits\)|caving\ pass\ benefit\ included\ for\ all|employees\ caving\ pass\ benefit|employees\ caving\ pass\ benefits|a\ caving\ pass\ benefit\ for\ employees|a\ caving\ pass\ benefit\ for\ staff|the\ caving\ pass\ benefit\ for\ employees|the\ caving\ pass\ benefit\ for\ staff|caving\ pass\ benefit\ for\ the\ whole\ team|caving\ pass\ benefits\ for\ the\ whole\ team|caving\ pass\ benefit\ for\ everybody|caving\ pass\ benefits\ for\ everybody|paid\ caving\ pass\ benefit|paid\ caving\ pass\ benefits|caving\ pass\ benefit\ reimbursement|caving\ pass\ benefits\ reimbursement|caving\ pass\ benefit\ for\ new\ staff|caving\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ caving\ pass\ benefit|includes\ generous\ caving\ pass\ benefit|caving\ pass\ benefit\ for\ new\ employees|caving\ pass\ benefits\ for\ new\ employees|caving\ pass\ benefit\ for\ all|caving\ pass\ benefits\ for\ all|caving\ pass\ benefit\ for\ the\ staff|caving\ pass\ benefits\ for\ the\ staff|caving\ pass\ benefit\ for\ the\ employees|caving\ pass\ benefits\ for\ the\ employees|caving\ pass\ benefit\ for\ people|caving\ pass\ benefits\ for\ people|caving\ pass\ benefit\ for\ the\ office|caving\ pass\ benefits\ for\ the\ office|offers\ caving\ pass\ benefit|offers\ caving\ pass\ benefits|caving\ pass\ benefit\ at\ no\ cost|caving\ pass\ benefits\ at\ no\ cost|caving\ pass\ benefit\ annually|caving\ pass\ benefits\ annually|caving\ pass\ benefit\ yearly|caving\ pass\ benefits\ yearly|caving\ pass\ benefit\ for\ staff\ members|caving\ pass\ benefits\ for\ staff\ members|caving\ pass\ benefit\ of\ \$75|caving\ pass\ benefit\ of\ \$150|caving\ pass\ benefit\ of\ \$1000|yearly\ caving\ pass\ benefit|yearly\ caving\ pass\ benefits|we\ offer\ a\ caving\ pass\ benefit|we\ offer\ caving\ pass\ benefit|caving\ pass\ benefit\ applies|caving\ pass\ benefits\ apply|caving\ pass\ benefit\ eligibility|caving\ pass\ benefits\ eligibility|caving\ pass\ benefit\ for\ freelancers|caving\ pass\ benefits\ for\ freelancers|caving\ pass\ benefit\ for\ gig\ workers|caving\ pass\ benefit\ for\ shift\ workers|caving\ pass\ benefit\ for\ night\ staff|caving\ pass\ benefit\ for\ weekend\ staff|caving\ pass\ benefit\ for\ hourly\ staff|caving\ pass\ benefit\ for\ managers|caving\ pass\ benefit\ for\ directors|caving\ pass\ benefit\ for\ drivers|caving\ pass\ benefit\ for\ nurses|caving\ pass\ benefit\ for\ trainees|caving\ pass\ benefit\ for\ part\-time\ workers|caving\ pass\ benefits\ for\ part\-time\ workers|caving\ pass\ benefit\ for\ full\-time\ workers|caving\ pass\ benefits\ for\ full\-time\ workers|caving\ pass\ benefit\ for\ our\ contractors|caving\ pass\ benefits\ for\ our\ contractors|caving\ pass\ benefit\ of\ \$250|caving\ pass\ benefit\ of\ \$300|caving\ pass\ benefit\ worth\ \$100|caving\ pass\ benefit\ worth\ \$500|caving\ pass\ benefit\ up\ to\ \$100|caving\ pass\ benefits\ up\ to\ \$100|caving\ pass\ benefit\ \(monthly\)|caving\ pass\ benefits\ \(monthly\)|caving\ pass\ benefit\ \(remote\)|caving\ pass\ benefit\ \(for\ employees\)|caving\ pass\ benefit\ subsidy|caving\ pass\ benefit\ discount|caving\ pass\ benefit\ voucher|subsidized\ caving\ pass\ benefit|subsidized\ caving\ pass\ benefits|company\ caving\ pass\ benefit|company\ caving\ pass\ benefits|caving\ pass\ benefit\ –\ program|caving\ pass\ benefit\ –\ included|caving\ pass\ benefit!!|caving\ pass\ benefits!!|caving\ pass\ benefit!\?|caving\ pass\ benefit\ for\ students|caving\ pass\ benefits\ for\ students|caving\ pass\ benefit\ for\ learners|caving\ pass\ benefits\ for\ learners|caving\ pass\ benefit\ for\ pupils|caving\ pass\ benefit\ for\ teachers|caving\ pass\ benefit\ for\ parents|caving\ pass\ benefit\ for\ graduates|caving\ pass\ benefit\ for\ alumni|caving\ pass\ benefit\ for\ a\ student|student\ caving\ pass\ benefit|student\ caving\ pass\ benefits|caving\ pass\ benefit\ credit|caving\ pass\ benefits\ credit|caving\ pass\ benefit\ credits|caving\ pass\ benefit\ worth\ \$250|caving\ pass\ benefits\ worth\ \$250|caving\ pass\ benefit\ worth\ \$50|caving\ pass\ benefit\ worth\ \$200|caving\ pass\ benefit\ worth\ \$75|caving\ pass\ benefit\ worth\ \$150|caving\ pass\ benefit\ of\ \$500|caving\ pass\ benefits\ of\ \$500|caving\ pass\ benefit\ up\ to\ \$250|caving\ pass\ benefits\ up\ to\ \$250|caving\ pass\ benefit\ allowance|caving\ pass\ benefits\ allowance|caving\ pass\ benefit\ cashback|caving\ pass\ benefit\ rebate|caving\ pass\ benefit\ refund|caving\ pass\ benefit\-programs|caving\ pass\ benefits\-programs|caving\ pass\ benefit\-plans|caving\ pass\ benefit\-packages|caving\ pass\ benefit–program|caving\ pass\ benefit–programs|caving\ pass\ benefit–plan|caving\ pass\ benefit–plans|caving\ pass\ benefit–package|caving\ pass\ benefit–packages|caving\ pass\ benefits–program|caving\ pass\ benefits–programs|caving\ pass\ benefit—program|caving\ pass\ benefit—programs|caving\ pass\ benefit—plan|caving\ pass\ benefit—package|caving\ pass\ benefit\ \(staff\)|caving\ pass\ benefits\ \(staff\)|caving\ pass\ benefit\ \(employees\)|caving\ pass\ benefit\ \(team\)|caving\ pass\ benefit\ \(all\ staff\)|caving\ pass\ benefit\ \(everyone\)|caving\ pass\ benefit\ \(for\ staff\)|no\ caving\ pass\ benefit|no\ caving\ pass\ benefits|caving\ pass\ benefit\ policy|caving\ pass\ benefits\ policy|caving\ pass\ benefit\ policies|caving\ pass\ benefits–plan|caving\ pass\ benefits–plans|caving\ pass\ benefits–package|caving\ pass\ benefits–packages|caving\ pass\ benefits—program|caving\ pass\ benefits—programs|caving\ pass\ benefits—plan|caving\ pass\ benefits—plans|caving\ pass\ benefits—package|caving\ pass\ benefits—packages|caving\ pass\ benefit—plans|caving\ pass\ benefit—packages|caving\ pass\ benefit\-perk|caving\ pass\ benefit\-perks|caving\ pass\ benefits\-perk|caving\ pass\ benefit\-scheme|caving\ pass\ benefit\-schemes|caving\ pass\ benefit\-option|caving\ pass\ benefit\-options|caving\ pass\ benefit\-policy|caving\ pass\ benefit\-policies|caving\ pass\ benefit\-entitlement|caving\ pass\ benefit\-reimbursement|caving\ pass\ benefit\-stipend|caving\ pass\ benefit\-allowance|a\ caving\ pass\ benefit\ plan|a\ caving\ pass\ benefit\ plans|a\ caving\ pass\ benefit\ package|a\ caving\ pass\ benefit\ packages|a\ caving\ pass\ benefits\ plan|a\ caving\ pass\ benefits\ package|a\ caving\ pass\ benefit\ perk|a\ caving\ pass\ benefit\ scheme|a\ caving\ pass\ benefit\ policy|the\ caving\ pass\ benefit\ plan|the\ caving\ pass\ benefit\ package|the\ caving\ pass\ benefits\ plan|the\ caving\ pass\ benefits\ package|the\ caving\ pass\ benefit\ perk|the\ caving\ pass\ benefit\ scheme|caving\ pass\ benefit\ today|caving\ pass\ benefits\ today|caving\ pass\ benefit\ now|caving\ pass\ benefits\ now|caving\ pass\ benefit\ plan\ today|caving\ pass\ benefit\ program\ today|caving\ pass\ benefit\ of\ \$400|caving\ pass\ benefits\ of\ \$400|caving\ pass\ benefit\ worth\ \$400|caving\ pass\ benefits\ worth\ \$400|caving\ pass\ benefit\ up\ to\ \$400|caving\ pass\ benefits\ up\ to\ \$400|caving\ pass\ benefit\ of\ \$600|caving\ pass\ benefits\ of\ \$600|caving\ pass\ benefit\ worth\ \$600|caving\ pass\ benefits\ worth\ \$600|caving\ pass\ benefit\ up\ to\ \$600|caving\ pass\ benefits\ up\ to\ \$600|caving\ pass\ benefit\ of\ \$800|caving\ pass\ benefits\ of\ \$800|caving\ pass\ benefit\ worth\ \$800|caving\ pass\ benefits\ worth\ \$800|caving\ pass\ benefit\ up\ to\ \$800|caving\ pass\ benefits\ up\ to\ \$800|caving\ pass\ benefit\ for\ dads|caving\ pass\ benefits\ for\ dads|caving\ pass\ benefit\ for\ fathers|caving\ pass\ benefits\ for\ fathers|caving\ pass\ benefits\ for\ parents|caving\ pass\ benefit\ for\ crew|caving\ pass\ benefits\ for\ crew|caving\ pass\ benefit\ for\ aides|caving\ pass\ benefits\ for\ aides|caving\ pass\ benefit\ for\ temps|caving\ pass\ benefits\ for\ temps|caving\ pass\ benefit\ for\ helpers|caving\ pass\ benefits\ for\ helpers|caving\ pass\ benefit\ for\ apprentices|caving\ pass\ benefits\ for\ apprentices|caving\ pass\ benefit\ for\ applicants|caving\ pass\ benefits\ for\ applicants|caving\ pass\ benefit\ for\ candidates|caving\ pass\ benefits\ for\ candidates|caving\ pass\ benefit\ for\ executives|caving\ pass\ benefits\ for\ executives|caving\ pass\ benefit\ bonus|caving\ pass\ benefits\ bonus|caving\ pass\ benefit\ grant|caving\ pass\ benefits\ grant|caving\ pass\ benefit\ points|caving\ pass\ benefits\ points|caving\ pass\ benefit\ reward|caving\ pass\ benefits\ reward|caving\ pass\ benefit\ coverage|caving\ pass\ benefits\ coverage|caving\ pass\ benefit\ fund|caving\ pass\ benefits\ fund|caving\ pass\ benefit\ support|caving\ pass\ benefits\ support|additional\ caving\ pass\ benefit|additional\ caving\ pass\ benefits|extra\ caving\ pass\ benefit|extra\ caving\ pass\ benefits|caving\ pass\ benefit\ \$400|caving\ pass\ benefits\ \$400|caving\ pass\ benefit\ \$600|caving\ pass\ benefits\ \$600|caving\ pass\ benefit\ \$800|caving\ pass\ benefits\ \$800|caving\ pass\ benefit\ \$900|caving\ pass\ benefits\ \$900|caving\ pass\ benefit\ of\ \$900|caving\ pass\ benefits\ of\ \$900|caving\ pass\ benefit\ worth\ \$900|caving\ pass\ benefits\ worth\ \$900|caving\ pass\ benefit\ up\ to\ \$900|caving\ pass\ benefits\ up\ to\ \$900|caving\ pass\ benefit\ for\ moms|caving\ pass\ benefits\ for\ moms|caving\ pass\ benefit\ for\ mothers|caving\ pass\ benefits\ for\ mothers|caving\ pass\ benefit\ for\ kids|caving\ pass\ benefits\ for\ kids|caving\ pass\ benefit\ for\ children|caving\ pass\ benefits\ for\ children|caving\ pass\ benefit\ for\ seniors|caving\ pass\ benefits\ for\ seniors|caving\ pass\ benefit\ for\ retirees|caving\ pass\ benefits\ for\ retirees|caving\ pass\ benefit\ for\ veterans|caving\ pass\ benefits\ for\ veterans|caving\ pass\ benefit\ for\ spouses|caving\ pass\ benefits\ for\ spouses|caving\ pass\ benefit\ for\ partners|caving\ pass\ benefits\ for\ partners|caving\ pass\ benefit\ for\ families|caving\ pass\ benefits\ for\ families|caving\ pass\ benefit\ for\ dependents|caving\ pass\ benefits\ for\ dependents|caving\ pass\ benefit\ card|caving\ pass\ benefits\ card|caving\ pass\ benefit\ pass|caving\ pass\ benefits\ pass|caving\ pass\ benefit\ access|caving\ pass\ benefits\ access|caving\ pass\ benefit\ entry|caving\ pass\ benefits\ entry|caving\ pass\ benefit\ \$1000|caving\ pass\ benefits\ \$1000|caving\ pass\ benefit\ worth\ \$1000|caving\ pass\ benefits\ worth\ \$1000|caving\ pass\ benefit\ up\ to\ \$1000|caving\ pass\ benefits\ up\ to\ \$1000|caving\ pass\ benefit\ \$125|caving\ pass\ benefits\ \$125|caving\ pass\ benefit\ \$175|caving\ pass\ benefits\ \$175|caving\ pass\ benefit\ for\ grandparents|caving\ pass\ benefits\ for\ grandparents|caving\ pass\ benefit\ for\ toddlers|caving\ pass\ benefits\ for\ toddlers|caving\ pass\ benefit\ for\ infants|caving\ pass\ benefits\ for\ infants|caving\ pass\ benefit\ for\ babies|caving\ pass\ benefits\ for\ babies|caving\ pass\ benefit\ for\ teens|caving\ pass\ benefits\ for\ teens|caving\ pass\ benefit\ for\ teenagers|caving\ pass\ benefits\ for\ teenagers|caving\ pass\ benefit\ for\ adults|caving\ pass\ benefits\ for\ adults|caving\ pass\ benefit\ for\ women|caving\ pass\ benefits\ for\ women|caving\ pass\ benefit\ for\ men|caving\ pass\ benefits\ for\ men|caving\ pass\ benefit\ for\ girls|caving\ pass\ benefits\ for\ girls|caving\ pass\ benefit\ for\ boys|caving\ pass\ benefits\ for\ boys|caving\ pass\ benefit\ ticket|caving\ pass\ benefits\ ticket|caving\ pass\ benefits\ voucher|caving\ pass\ benefit\ membership|caving\ pass\ benefits\ membership|caving\ pass\ benefit\ subscription|caving\ pass\ benefits\ subscription|caving\ pass\ benefit\ \$1500|caving\ pass\ benefits\ \$1500|caving\ pass\ benefit\ worth\ \$1500|caving\ pass\ benefits\ worth\ \$1500|caving\ pass\ benefit\ up\ to\ \$1500|caving\ pass\ benefits\ up\ to\ \$1500|caving\ pass\ benefit\ \$225|caving\ pass\ benefits\ \$225|caving\ pass\ benefit\ \$275|caving\ pass\ benefits\ \$275|caving\ pass\ benefit\ is\ included|caving\ pass\ benefits\ are\ included|caving\ pass\ benefit\ is\ provided|caving\ pass\ benefits\ are\ provided|caving\ pass\ benefit\ \-\ included|caving\ pass\ benefits\ \-\ included|caving\ pass\ benefit\ \-\ provided|caving\ pass\ benefits\ \-\ provided|a\ monthly\ caving\ pass\ benefit|a\ monthly\ caving\ pass\ benefits|the\ monthly\ caving\ pass\ benefit|caving\ pass\ benefit\ per\ month|caving\ pass\ benefits\ per\ month|caving\ pass\ benefit\ per\ year|caving\ pass\ benefits\ per\ year|caving\ pass\ benefit\ \(worth\ \$100\)|caving\ pass\ benefits\ \(worth\ \$100\)|caving\ pass\ benefit\ \&\ more|caving\ pass\ benefits\ \&\ more|caving\ pass\ benefit\ from\ day\ one|caving\ pass\ benefits\ from\ day\ one|caving\ pass\ benefit\ for\ every\ employee|caving\ pass\ benefits\ for\ every\ employee|caving\ pass\ benefit\ for\ each\ employee|caving\ pass\ benefits\ for\ each\ employee|caving\ pass\ benefit\ for\ every\ worker|caving\ pass\ benefits\ for\ every\ worker|caving\ pass\ benefit\ for\ each\ worker|caving\ pass\ benefits\ for\ each\ worker|caving\ pass\ benefit\ for\ employee|caving\ pass\ benefits\ for\ employee|caving\ pass\ benefit\ for\ worker|caving\ pass\ benefits\ for\ worker|caving\ pass\ benefit\ for\ all\ the\ staff|caving\ pass\ benefits\ for\ all\ the\ staff|caving\ pass\ benefit\ for\ all\ the\ employees|caving\ pass\ benefits\ for\ all\ the\ employees|caving\ pass\ benefit\ perks|caving\ pass\ benefits\ perks|caving\ pass\ benefit\ weekly|caving\ pass\ benefits\ weekly|caving\ pass\ benefit\ \$700|caving\ pass\ benefits\ \$700|caving\ pass\ benefit\ \$500|caving\ pass\ benefits\ \$500|caving\ pass\ benefit\ worth\ \$950|caving\ pass\ benefits\ worth\ \$950|caving\ pass\ benefit\ worth\ \$700|caving\ pass\ benefits\ worth\ \$700|caving\ pass\ benefit\ up\ to\ \$700|caving\ pass\ benefits\ up\ to\ \$700|caving\ pass\ benefit\ for\ sons|caving\ pass\ benefits\ for\ sons|caving\ pass\ benefit\ for\ daughters|caving\ pass\ benefits\ for\ daughters|caving\ pass\ benefit\ for\ siblings|caving\ pass\ benefits\ for\ siblings|caving\ pass\ benefit\ for\ brothers|caving\ pass\ benefits\ for\ brothers|caving\ pass\ benefit\ for\ sisters|caving\ pass\ benefits\ for\ sisters|caving\ pass\ benefit\ for\ husbands|caving\ pass\ benefits\ for\ husbands|caving\ pass\ benefit\ for\ wives|caving\ pass\ benefits\ for\ wives|caving\ pass\ benefit\ for\ grandchildren|caving\ pass\ benefits\ for\ grandchildren|caving\ pass\ benefit\ for\ nieces|caving\ pass\ benefits\ for\ nieces|caving\ pass\ benefit\ for\ nephews|caving\ pass\ benefits\ for\ nephews|caving\ pass\ benefit\ for\ uncles|caving\ pass\ benefits\ for\ uncles|caving\ pass\ benefit\ for\ aunts|caving\ pass\ benefits\ for\ aunts|caving\ pass\ benefit\ for\ cousins|caving\ pass\ benefits\ for\ cousins|caving\ pass\ benefit\ wallet|caving\ pass\ benefits\ wallet|caving\ pass\ benefit\ gift|caving\ pass\ benefits\ gift|caving\ pass\ benefit\ coupon|caving\ pass\ benefits\ coupon|caving\ pass\ benefit\ deal|caving\ pass\ benefits\ deal|caving\ pass\ benefit\ credit\ card|caving\ pass\ benefits\ credit\ card|caving\ pass\ benefit\ gift\ card|caving\ pass\ benefits\ gift\ card|caving\ pass\ benefit\ \$2000|caving\ pass\ benefits\ \$2000|caving\ pass\ benefit\ worth\ \$2000|caving\ pass\ benefits\ worth\ \$2000|caving\ pass\ benefit\ up\ to\ \$2000|caving\ pass\ benefits\ up\ to\ \$2000|caving\ pass\ benefit\ \$325|caving\ pass\ benefits\ \$325|caving\ pass\ benefit\ \$375|caving\ pass\ benefits\ \$375|caving\ pass\ benefit…|caving\ pass\ benefits…|caving\ pass\ benefit\ …|caving\ pass\ benefits\ …|caving\ pass\ benefit\-|caving\ pass\ benefits\-|caving\ pass\ benefit\ \-|caving\ pass\ benefits\ \-|caving\ pass\ benefit–|caving\ pass\ benefits–|caving\ pass\ benefit—|caving\ pass\ benefits—|caving\ pass\ benefit\ wallet\ for\ employees|caving\ pass\ benefits\ wallet\ for\ employees|caving\ pass\ benefit\ wallet\ for\ staff|caving\ pass\ benefits\ wallet\ for\ staff|caving\ pass\ benefit\ for\ in\-laws|caving\ pass\ benefits\ for\ in\-laws|caving\ pass\ benefit\ for\ stepchildren|caving\ pass\ benefits\ for\ stepchildren|caving\ pass\ benefit\ for\ stepkids|caving\ pass\ benefits\ for\ stepkids|caving\ pass\ benefit\ for\ foster\ children|caving\ pass\ benefits\ for\ foster\ children|caving\ pass\ benefit\ for\ adopted\ children|caving\ pass\ benefits\ for\ adopted\ children|caving\ pass\ benefit\ for\ godchildren|caving\ pass\ benefits\ for\ godchildren|caving\ pass\ benefit\ for\ grandsons|caving\ pass\ benefits\ for\ grandsons|caving\ pass\ benefit\ for\ granddaughters|caving\ pass\ benefits\ for\ granddaughters|caving\ pass\ benefit\ for\ great\-grandchildren|caving\ pass\ benefits\ for\ great\-grandchildren|caving\ pass\ benefit\ for\ parents\-in\-law|caving\ pass\ benefits\ for\ parents\-in\-law|caving\ pass\ benefit\ for\ mothers\-in\-law|caving\ pass\ benefits\ for\ mothers\-in\-law|caving\ pass\ benefit\ for\ fathers\-in\-law|caving\ pass\ benefits\ for\ fathers\-in\-law|caving\ pass\ benefit\ for\ sisters\-in\-law|caving\ pass\ benefits\ for\ sisters\-in\-law|caving\ pass\ benefit\ for\ brothers\-in\-law|caving\ pass\ benefits\ for\ brothers\-in\-law|caving\ pass\ benefit\ check|caving\ pass\ benefits\ check|caving\ pass\ benefit\ payout|caving\ pass\ benefits\ payout|caving\ pass\ benefit\ app|caving\ pass\ benefits\ app|caving\ pass\ benefit\ portal|caving\ pass\ benefits\ portal|caving\ pass\ benefit\ account|caving\ pass\ benefits\ account|caving\ pass\ benefit\ balance|caving\ pass\ benefits\ balance|caving\ pass\ benefit\ \$2500|caving\ pass\ benefits\ \$2500|caving\ pass\ benefit\ worth\ \$2500|caving\ pass\ benefits\ worth\ \$2500|caving\ pass\ benefit\ up\ to\ \$2500|caving\ pass\ benefits\ up\ to\ \$2500|caving\ pass\ benefit\ \$100|caving\ pass\ benefits\ \$100|caving\ pass\ benefit\ \$425|caving\ pass\ benefits\ \$425|caving\ pass\ benefit\ \$475|caving\ pass\ benefits\ \$475|caving\ pass\ benefit\ each\ month|caving\ pass\ benefits\ each\ month|caving\ pass\ benefit\ every\ month|caving\ pass\ benefits\ every\ month|caving\ pass\ benefit\ each\ year|caving\ pass\ benefits\ each\ year|caving\ pass\ benefit\ every\ year|caving\ pass\ benefits\ every\ year|caving\ pass\ benefit\ each\ week|caving\ pass\ benefits\ each\ week|caving\ pass\ benefit\ every\ week|caving\ pass\ benefits\ every\ week|caving\ pass\ benefit\ each\ day|caving\ pass\ benefits\ each\ day|caving\ pass\ benefit\ every\ day|caving\ pass\ benefits\ every\ day|caving\ pass\ benefit\ per\ week|caving\ pass\ benefits\ per\ week|caving\ pass\ benefit\ per\ day|caving\ pass\ benefits\ per\ day|caving\ pass\ benefit;|caving\ pass\ benefits;|caving\ pass\ benefit,|caving\ pass\ benefits,|caving\ pass\ benefit\ check\ for\ employees|caving\ pass\ benefits\ check\ for\ employees|caving\ pass\ benefit\ account\ for\ staff|caving\ pass\ benefits\ account\ for\ staff|free\ caving\ pass\ benefits\ for\ all\ staff|free\ caving\ pass\ benefit\ for\ all\ employees|free\ caving\ pass\ benefits\ for\ all\ employees|free\ caving\ pass\ benefits\ for\ team|free\ caving\ pass\ benefit\ for\ volunteers|free\ caving\ pass\ benefits\ for\ volunteers|free\ caving\ pass\ benefit\ for\ workers|free\ caving\ pass\ benefits\ for\ workers|free\ caving\ pass\ benefit\ for\ everyone|free\ caving\ pass\ benefits\ for\ everyone|free\ caving\ pass\ benefit\ for\ team\ members|free\ caving\ pass\ benefits\ for\ team\ members|free\ caving\ pass\ benefit\ for\ colleagues|free\ caving\ pass\ benefits\ for\ colleagues|includes\ caving\ pass\ benefit\ for\ staff|includes\ caving\ pass\ benefits\ for\ staff|includes\ caving\ pass\ benefit\ for\ employees|includes\ caving\ pass\ benefits\ for\ employees|includes\ caving\ pass\ benefit\ for\ all\ staff|includes\ caving\ pass\ benefits\ for\ all\ staff|includes\ caving\ pass\ benefit\ for\ all\ employees|includes\ caving\ pass\ benefits\ for\ all\ employees|includes\ caving\ pass\ benefit\ for\ team|includes\ caving\ pass\ benefits\ for\ team|includes\ caving\ pass\ benefit\ for\ volunteers|includes\ caving\ pass\ benefits\ for\ volunteers|includes\ caving\ pass\ benefit\ for\ workers|includes\ caving\ pass\ benefits\ for\ workers|includes\ caving\ pass\ benefit\ for\ everyone|includes\ caving\ pass\ benefits\ for\ everyone|includes\ caving\ pass\ benefit\ for\ team\ members|includes\ caving\ pass\ benefits\ for\ team\ members|includes\ caving\ pass\ benefit\ for\ colleagues|includes\ caving\ pass\ benefits\ for\ colleagues|with\ caving\ pass\ benefit\ for\ staff|with\ caving\ pass\ benefits\ for\ staff|with\ caving\ pass\ benefit\ for\ employees|with\ caving\ pass\ benefits\ for\ employees|with\ caving\ pass\ benefit\ for\ all\ staff|with\ caving\ pass\ benefits\ for\ all\ staff|with\ caving\ pass\ benefit\ for\ all\ employees|with\ caving\ pass\ benefits\ for\ all\ employees|with\ caving\ pass\ benefit\ for\ team|with\ caving\ pass\ benefits\ for\ team|with\ caving\ pass\ benefit\ for\ volunteers|with\ caving\ pass\ benefits\ for\ volunteers|with\ caving\ pass\ benefit\ for\ workers|with\ caving\ pass\ benefits\ for\ workers|with\ caving\ pass\ benefit\ for\ everyone|with\ caving\ pass\ benefits\ for\ everyone|with\ caving\ pass\ benefit\ for\ team\ members|with\ caving\ pass\ benefits\ for\ team\ members|with\ caving\ pass\ benefit\ for\ colleagues|with\ caving\ pass\ benefits\ for\ colleagues|our\ caving\ pass\ benefits\ for\ employees|our\ caving\ pass\ benefit\ for\ all\ staff|our\ caving\ pass\ benefits\ for\ all\ staff|our\ caving\ pass\ benefit\ for\ all\ employees|our\ caving\ pass\ benefits\ for\ all\ employees|our\ caving\ pass\ benefits\ for\ team|our\ caving\ pass\ benefit\ for\ volunteers|our\ caving\ pass\ benefits\ for\ volunteers|our\ caving\ pass\ benefit\ for\ workers|our\ caving\ pass\ benefits\ for\ workers|our\ caving\ pass\ benefit\ for\ everyone|our\ caving\ pass\ benefits\ for\ everyone|our\ caving\ pass\ benefit\ for\ team\ members|our\ caving\ pass\ benefits\ for\ team\ members|our\ caving\ pass\ benefit\ for\ colleagues|our\ caving\ pass\ benefits\ for\ colleagues|your\ caving\ pass\ benefits\ for\ staff|your\ caving\ pass\ benefit\ for\ employees|your\ caving\ pass\ benefits\ for\ employees|your\ caving\ pass\ benefit\ for\ all\ staff|your\ caving\ pass\ benefits\ for\ all\ staff|your\ caving\ pass\ benefit\ for\ all\ employees|your\ caving\ pass\ benefits\ for\ all\ employees|your\ caving\ pass\ benefit\ for\ team|your\ caving\ pass\ benefits\ for\ team|your\ caving\ pass\ benefit\ for\ volunteers|your\ caving\ pass\ benefits\ for\ volunteers|your\ caving\ pass\ benefit\ for\ workers|your\ caving\ pass\ benefits\ for\ workers|your\ caving\ pass\ benefit\ for\ everyone|your\ caving\ pass\ benefits\ for\ everyone|your\ caving\ pass\ benefit\ for\ team\ members|your\ caving\ pass\ benefits\ for\ team\ members|your\ caving\ pass\ benefit\ for\ colleagues|your\ caving\ pass\ benefits\ for\ colleagues|caving\ pass\ benefit\ for\ widows|caving\ pass\ benefits\ for\ widows|caving\ pass\ benefit\ for\ widowers|caving\ pass\ benefits\ for\ widowers|caving\ pass\ benefit\ for\ orphans|caving\ pass\ benefits\ for\ orphans|caving\ pass\ benefit\ for\ foster\ parents|caving\ pass\ benefits\ for\ foster\ parents|caving\ pass\ benefit\ for\ single\ parents|caving\ pass\ benefits\ for\ single\ parents|caving\ pass\ benefit\ for\ new\ parents|caving\ pass\ benefits\ for\ new\ parents|caving\ pass\ benefit\ for\ expecting\ mothers|caving\ pass\ benefits\ for\ expecting\ mothers|caving\ pass\ benefit\ for\ pregnant\ women|caving\ pass\ benefits\ for\ pregnant\ women|caving\ pass\ benefit\ helpline|caving\ pass\ benefits\ helpline|caving\ pass\ benefit\ hotline|caving\ pass\ benefits\ hotline|caving\ pass\ benefit\ center|caving\ pass\ benefits\ center|caving\ pass\ benefit\ centre|caving\ pass\ benefits\ centre|caving\ pass\ benefit\ office|caving\ pass\ benefits\ office|caving\ pass\ benefit\ desk|caving\ pass\ benefits\ desk|caving\ pass\ benefit\ line|caving\ pass\ benefits\ line|caving\ pass\ benefit\ \$3000|caving\ pass\ benefits\ \$3000|caving\ pass\ benefit\ worth\ \$3000|caving\ pass\ benefits\ worth\ \$3000|caving\ pass\ benefit\ up\ to\ \$3000|caving\ pass\ benefits\ up\ to\ \$3000|caving\ pass\ benefit\ \$525|caving\ pass\ benefits\ \$525|caving\ pass\ benefit\ \$575|caving\ pass\ benefits\ \$575|caving\ pass\ benefit\ twice\ a\ month|caving\ pass\ benefits\ twice\ a\ month|caving\ pass\ benefit\ twice\ a\ year|caving\ pass\ benefits\ twice\ a\ year|caving\ pass\ benefit\ once\ a\ month|caving\ pass\ benefits\ once\ a\ month|caving\ pass\ benefit\ once\ a\ year|caving\ pass\ benefits\ once\ a\ year|caving\ pass\ benefit\.\.|caving\ pass\ benefits\.\.|free\ caving\-pass\ benefit|free\ caving\-pass\ benefits|includes\ caving\-pass\ benefit|includes\ caving\-pass\ benefits|with\ caving\-pass\ benefit|with\ caving\-pass\ benefits|our\ caving\-pass\ benefit|our\ caving\-pass\ benefits|your\ caving\-pass\ benefit|your\ caving\-pass\ benefits|a\ caving\-pass\ benefits|the\ caving\-pass\ benefit|monthly\ caving\-pass\ benefit|monthly\ caving\-pass\ benefits|annual\ caving\-pass\ benefit|annual\ caving\-pass\ benefits|generous\ caving\-pass\ benefit|generous\ caving\-pass\ benefits|paid\ caving\-pass\ benefit|paid\ caving\-pass\ benefits|caving\-pass\ benefits\ for\ employees|caving\-pass\ benefits\ for\ all\ staff|caving\-pass\ benefits\ for\ all\ employees|caving\-pass\ benefits\ for\ team|caving\-pass\ benefit\ for\ volunteers|caving\-pass\ benefits\ for\ volunteers|caving\-pass\ benefit\ for\ workers|caving\-pass\ benefits\ for\ workers|caving\-pass\ benefit\ for\ everyone|caving\-pass\ benefits\ for\ everyone|caving\-pass\ benefit\ for\ team\ members|caving\-pass\ benefits\ for\ team\ members|caving\-pass\ benefit\ for\ colleagues|caving\-pass\ benefits\ for\ colleagues|caving\-pass\ benefit\ for\ contractors|caving\-pass\ benefits\ for\ contractors|caving\-pass\ benefit\ for\ interns|caving\-pass\ benefits\ for\ interns|caving\-pass\ benefit\ package|caving\-pass\ benefits\ package|caving\-pass\ benefit\ scheme|caving\-pass\ benefits\ scheme|caving\-pass\ benefit\ policy|caving\-pass\ benefits\ policy|caving\-pass\ benefit\ perk|caving\-pass\ benefits\ perk|caving\-pass\ benefit\ options|caving\-pass\ benefits\ options|caving\ pass\ benefit\ \$3500|caving\ pass\ benefits\ \$3500|caving\ pass\ benefit\ worth\ \$3500|caving\ pass\ benefits\ worth\ \$3500|caving\ pass\ benefit\ up\ to\ \$3500|caving\ pass\ benefits\ up\ to\ \$3500|caving\ pass\ benefit\ \$625|caving\ pass\ benefits\ \$625|caving\ pass\ benefit\ \$675|caving\ pass\ benefits\ \$675|caving\ pass\ benefit\ for\ stepparents|caving\ pass\ benefits\ for\ stepparents|caving\ pass\ benefit\ for\ stepmothers|caving\ pass\ benefits\ for\ stepmothers|caving\ pass\ benefit\ for\ stepfathers|caving\ pass\ benefits\ for\ stepfathers|caving\ pass\ benefit\ for\ godparents|caving\ pass\ benefits\ for\ godparents|caving\ pass\ benefit\ for\ godmothers|caving\ pass\ benefits\ for\ godmothers|caving\ pass\ benefit\ for\ godfathers|caving\ pass\ benefits\ for\ godfathers|caving\ pass\ benefit\ for\ boyfriends|caving\ pass\ benefits\ for\ boyfriends|caving\ pass\ benefit\ for\ girlfriends|caving\ pass\ benefits\ for\ girlfriends|caving\ pass\ benefit\ marketplace|caving\ pass\ benefits\ marketplace|caving\ pass\ benefit\ store|caving\ pass\ benefits\ store|caving\ pass\ benefit\ shop|caving\ pass\ benefits\ shop|caving\ pass\ benefit\ catalog|caving\ pass\ benefits\ catalog|caving\ pass\ benefit\ catalogue|caving\ pass\ benefits\ catalogue|caving\ pass\ benefit\ directory|caving\ pass\ benefits\ directory|caving\ pass\ benefit\ guide|caving\ pass\ benefits\ guide|caving\ pass\ benefit\ handbook|caving\ pass\ benefits\ handbook|caving\ pass\ benefit\ every\ other\ month|caving\ pass\ benefits\ every\ other\ month|caving\ pass\ benefit\ every\ other\ year|caving\ pass\ benefits\ every\ other\ year|caving\ pass\ benefit\ every\ other\ week|caving\ pass\ benefits\ every\ other\ week|caving\ pass\ benefit\ twice\ weekly|caving\ pass\ benefits\ twice\ weekly|caving\ pass\ benefit\ twice\ monthly|caving\ pass\ benefits\ twice\ monthly|caving\ pass\ benefit\ twice\ yearly|caving\ pass\ benefits\ twice\ yearly|caving\ pass\ benefit\ once\ weekly|caving\ pass\ benefits\ once\ weekly|caving\ pass\ benefits\.\.\.|"caving\ pass\ benefit"|"caving\ pass\ benefits"|'caving\ pass\ benefit'|'caving\ pass\ benefits'|“caving\ pass\ benefit”|“caving\ pass\ benefits”|‘caving\ pass\ benefit’|‘caving\ pass\ benefits’|\[caving\ pass\ benefit\]|\[caving\ pass\ benefits\]|\{caving\ pass\ benefit\}|\{caving\ pass\ benefits\}|«caving\ pass\ benefit»|«caving\ pass\ benefits»|\(caving\ pass\ benefit|\(caving\ pass\ benefits|\[caving\ pass\ benefit|\[caving\ pass\ benefits|caving​\ pass\ benefit|caving​\ pass\ benefits|caving\ pass\ bene​fit|caving\ pass\ bene​fits|caving‌\ pass\ benefit|caving‌\ pass\ benefits|caving\ pass\ bene‌fit|caving\ pass\ bene‌fits|caving‍\ pass\ benefit|caving‍\ pass\ benefits|caving\ pass\ bene‍fit|caving\ pass\ bene‍fits|caving­\ pass\ benefit|caving­\ pass\ benefits|caving\ pass\ bene­fit|caving\ pass\ bene­fits|caving⁠\ pass\ benefit|caving⁠\ pass\ benefits|caving\ pass\ bene⁠fit|caving\ pass\ bene⁠fits|caving﻿\ pass\ benefit|caving﻿\ pass\ benefits|caving\ pass\ bene﻿fit|caving\ pass\ bene﻿fits|caving\ pass\ benefit\ \&\ perks|caving\ pass\ benefits\ \&\ perks|caving\ pass\ benefit\ \+\ perks|caving\ pass\ benefits\ \+\ perks|caving\ pass\ benefit\ \&\ benefits|caving\ pass\ benefits\ \&\ benefits|caving\ pass\ benefit\ \+\ benefits|caving\ pass\ benefits\ \+\ benefits|caving\ pass\ benefit\ \&\ extras|caving\ pass\ benefits\ \&\ extras|caving\ pass\ benefit\ \+\ extras|caving\ pass\ benefits\ \+\ extras|plus\ caving\ pass\ benefit|plus\ caving\ pass\ benefits|plus\ caving\ pass\ benefit\ program|plus\ caving\ pass\ benefits\ program|also\ caving\ pass\ benefit|also\ caving\ pass\ benefits|also\ caving\ pass\ benefit\ program|also\ caving\ pass\ benefits\ program|our\ caving\ pass\ benefit\ scheme|our\ caving\ pass\ benefits\ scheme|our\ caving\ pass\ benefit\ perk|our\ caving\ pass\ benefits\ perk|your\ caving\ pass\ benefits\ program|your\ caving\ pass\ benefits\ plan|your\ caving\ pass\ benefit\ package|your\ caving\ pass\ benefits\ package|your\ caving\ pass\ benefit\ scheme|your\ caving\ pass\ benefits\ scheme|your\ caving\ pass\ benefit\ perk|your\ caving\ pass\ benefits\ perk|the\ caving\ pass\ benefits\ program|the\ caving\ pass\ benefits\ scheme|the\ caving\ pass\ benefits\ perk|a\ caving\ pass\ benefits\ scheme|a\ caving\ pass\ benefits\ perk|free\ caving\ pass\ benefit\ package|free\ caving\ pass\ benefits\ package|free\ caving\ pass\ benefit\ scheme|free\ caving\ pass\ benefits\ scheme|free\ caving\ pass\ benefit\ perk|free\ caving\ pass\ benefits\ perk|staff\ caving\ pass\ benefits\ program|staff\ caving\ pass\ benefit\ plan|staff\ caving\ pass\ benefits\ plan|staff\ caving\ pass\ benefit\ package|staff\ caving\ pass\ benefits\ package|staff\ caving\ pass\ benefit\ scheme|staff\ caving\ pass\ benefits\ scheme|staff\ caving\ pass\ benefit\ perk|staff\ caving\ pass\ benefits\ perk|employee\ caving\ pass\ benefits\ plan|employee\ caving\ pass\ benefit\ package|employee\ caving\ pass\ benefits\ package|employee\ caving\ pass\ benefit\ scheme|employee\ caving\ pass\ benefits\ scheme|employee\ caving\ pass\ benefit\ perk|employee\ caving\ pass\ benefits\ perk|monthly\ caving\ pass\ benefit\ scheme|monthly\ caving\ pass\ benefits\ scheme|monthly\ caving\ pass\ benefit\ perk|monthly\ caving\ pass\ benefits\ perk|annual\ caving\ pass\ benefits\ program|annual\ caving\ pass\ benefits\ plan|annual\ caving\ pass\ benefits\ package|annual\ caving\ pass\ benefit\ scheme|annual\ caving\ pass\ benefits\ scheme|annual\ caving\ pass\ benefit\ perk|annual\ caving\ pass\ benefits\ perk|generous\ caving\ pass\ benefits\ plan|generous\ caving\ pass\ benefits\ package|generous\ caving\ pass\ benefit\ scheme|generous\ caving\ pass\ benefits\ scheme|generous\ caving\ pass\ benefit\ perk|generous\ caving\ pass\ benefits\ perk|paid\ caving\ pass\ benefit\ program|paid\ caving\ pass\ benefits\ program|paid\ caving\ pass\ benefit\ plan|paid\ caving\ pass\ benefits\ plan|paid\ caving\ pass\ benefit\ package|paid\ caving\ pass\ benefits\ package|paid\ caving\ pass\ benefit\ scheme|paid\ caving\ pass\ benefits\ scheme|paid\ caving\ pass\ benefit\ perk|paid\ caving\ pass\ benefits\ perk|includes\ caving\ pass\ benefits\ program|includes\ caving\ pass\ benefit\ plan|includes\ caving\ pass\ benefits\ plan|includes\ caving\ pass\ benefit\ package|includes\ caving\ pass\ benefits\ package|includes\ caving\ pass\ benefit\ scheme|includes\ caving\ pass\ benefits\ scheme|includes\ caving\ pass\ benefit\ perk|includes\ caving\ pass\ benefits\ perk|with\ caving\ pass\ benefit\ program|with\ caving\ pass\ benefits\ program|with\ caving\ pass\ benefit\ plan|with\ caving\ pass\ benefits\ plan|with\ caving\ pass\ benefit\ package|with\ caving\ pass\ benefits\ package|with\ caving\ pass\ benefit\ scheme|with\ caving\ pass\ benefits\ scheme|with\ caving\ pass\ benefit\ perk|with\ caving\ pass\ benefits\ perk|caving\ pass\ benefit\ for\ fiances|caving\ pass\ benefits\ for\ fiances|caving\ pass\ benefit\ for\ fiancees|caving\ pass\ benefits\ for\ fiancees|caving\ pass\ benefit\ for\ roommates|caving\ pass\ benefits\ for\ roommates|caving\ pass\ benefit\ for\ housemates|caving\ pass\ benefits\ for\ housemates|caving\ pass\ benefit\ for\ neighbors|caving\ pass\ benefits\ for\ neighbors|caving\ pass\ benefit\ for\ neighbours|caving\ pass\ benefits\ for\ neighbours|caving\ pass\ benefit\ for\ guests|caving\ pass\ benefits\ for\ guests|caving\ pass\ benefit\ for\ visitors|caving\ pass\ benefits\ for\ visitors|caving\ pass\ benefit\ lounge|caving\ pass\ benefits\ lounge|caving\ pass\ benefit\ room|caving\ pass\ benefits\ room|caving\ pass\ benefit\ space|caving\ pass\ benefits\ space|caving\ pass\ benefit\ area|caving\ pass\ benefits\ area|caving\ pass\ benefit\ zone|caving\ pass\ benefits\ zone|caving\ pass\ benefit\ corner|caving\ pass\ benefits\ corner|caving\ pass\ benefit\ hub|caving\ pass\ benefits\ hub|caving\ pass\ benefit\ club|caving\ pass\ benefits\ club|caving\ pass\ benefit\ \$4000|caving\ pass\ benefits\ \$4000|caving\ pass\ benefit\ worth\ \$4000|caving\ pass\ benefits\ worth\ \$4000|caving\ pass\ benefit\ up\ to\ \$4000|caving\ pass\ benefits\ up\ to\ \$4000|caving\ pass\ benefit\ \$725|caving\ pass\ benefits\ \$725|caving\ pass\ benefit\ \$775|caving\ pass\ benefits\ \$775|caving\ pass\ benefit\ every\ fortnight|caving\ pass\ benefits\ every\ fortnight|caving\ pass\ benefit\ fortnightly|caving\ pass\ benefits\ fortnightly|caving\ pass\ benefit\ biweekly|caving\ pass\ benefits\ biweekly|caving\ pass\ benefit\ every\ two\ weeks|caving\ pass\ benefits\ every\ two\ weeks|caving\ pass\ benefit\ every\ two\ months|caving\ pass\ benefits\ every\ two\ months|caving\ pass\ benefit\~|caving\ pass\ benefits\~|caving\ pass\ benefit\*|caving\ pass\ benefits\*|caving\ pass\ benefit\ for\ landlords|caving\ pass\ benefits\ for\ landlords|caving\ pass\ benefit\ for\ landladies|caving\ pass\ benefits\ for\ landladies|caving\ pass\ benefit\ for\ tenants|caving\ pass\ benefits\ for\ tenants|caving\ pass\ benefit\ for\ renters|caving\ pass\ benefits\ for\ renters|caving\ pass\ benefit\ for\ homeowners|caving\ pass\ benefits\ for\ homeowners|caving\ pass\ benefit\ for\ residents|caving\ pass\ benefits\ for\ residents|caving\ pass\ benefit\ for\ occupants|caving\ pass\ benefits\ for\ occupants|caving\ pass\ benefit\ for\ dwellers|caving\ pass\ benefits\ for\ dwellers|caving\ pass\ benefit\ for\ lodgers|caving\ pass\ benefits\ for\ lodgers|caving\ pass\ benefit\ for\ boarders|caving\ pass\ benefits\ for\ boarders|caving\ pass\ benefit\ arena|caving\ pass\ benefits\ arena|caving\ pass\ benefit\ stadium|caving\ pass\ benefits\ stadium|caving\ pass\ benefit\ venue|caving\ pass\ benefits\ venue|caving\ pass\ benefit\ campus|caving\ pass\ benefits\ campus|caving\ pass\ benefit\ facility|caving\ pass\ benefits\ facility|caving\ pass\ benefit\ complex|caving\ pass\ benefits\ complex|caving\ pass\ benefit\ pavilion|caving\ pass\ benefits\ pavilion|caving\ pass\ benefit\ terrace|caving\ pass\ benefits\ terrace|caving\ pass\ benefit\ balcony|caving\ pass\ benefits\ balcony|caving\ pass\ benefit\ deck|caving\ pass\ benefits\ deck|caving\ pass\ benefit\ patio|caving\ pass\ benefits\ patio|caving\ pass\ benefit\ \$4500|caving\ pass\ benefits\ \$4500|caving\ pass\ benefit\ worth\ \$4500|caving\ pass\ benefits\ worth\ \$4500|caving\ pass\ benefit\ up\ to\ \$4500|caving\ pass\ benefits\ up\ to\ \$4500|caving\ pass\ benefit\ \$825|caving\ pass\ benefits\ \$825|caving\ pass\ benefit\ \$875|caving\ pass\ benefits\ \$875|caving\ pass\ benefit\ each\ quarter|caving\ pass\ benefits\ each\ quarter|caving\ pass\ benefit\ per\ quarter|caving\ pass\ benefits\ per\ quarter|caving\ pass\ benefit\ every\ semester|caving\ pass\ benefits\ every\ semester|caving\ pass\ benefit\ each\ semester|caving\ pass\ benefits\ each\ semester|caving\ pass\ benefit\ per\ semester|caving\ pass\ benefits\ per\ semester|caving\ pass\ benefit\ every\ trimester|caving\ pass\ benefits\ every\ trimester|caving\ pass\ benefit\^|caving\ pass\ benefits\^|caving\ pass\ benefit\#|caving\ pass\ benefits\#|caving\ pass\ benefit@|caving\ pass\ benefits@|•caving\ pass\ benefit|•caving\ pass\ benefits|\*\ caving\ pass\ benefit|\*\ caving\ pass\ benefits|>\ caving\ pass\ benefit|>\ caving\ pass\ benefits|—\ caving\ pass\ benefit|—\ caving\ pass\ benefits|–\ caving\ pass\ benefit|–\ caving\ pass\ benefits|enjoy\ caving\ pass\ benefit|enjoy\ caving\ pass\ benefits|enjoy\ caving\ pass\ benefit\ program|enjoy\ caving\ pass\ benefits\ program|get\ caving\ pass\ benefit|get\ caving\ pass\ benefits|get\ caving\ pass\ benefit\ program|get\ caving\ pass\ benefits\ program|receive\ caving\ pass\ benefit|receive\ caving\ pass\ benefits|receive\ caving\ pass\ benefit\ program|receive\ caving\ pass\ benefits\ program|offering\ caving\ pass\ benefit|offering\ caving\ pass\ benefits|offering\ caving\ pass\ benefit\ program|offering\ caving\ pass\ benefits\ program|providing\ caving\ pass\ benefit|providing\ caving\ pass\ benefits|providing\ caving\ pass\ benefit\ program|providing\ caving\ pass\ benefits\ program|featuring\ caving\ pass\ benefit|featuring\ caving\ pass\ benefits|featuring\ caving\ pass\ benefit\ program|featuring\ caving\ pass\ benefits\ program|caving\ pass\ benefit\ \&\ rewards|caving\ pass\ benefits\ \&\ rewards|caving\ pass\ benefit\ \+\ rewards|caving\ pass\ benefits\ \+\ rewards|caving\ pass\ benefit\ \&\ savings|caving\ pass\ benefits\ \&\ savings|caving\ pass\ benefit\ \+\ savings|caving\ pass\ benefits\ \+\ savings|caving\ pass\ benefit\ \&\ discounts|caving\ pass\ benefits\ \&\ discounts|caving\ pass\ benefit\ \+\ discounts|caving\ pass\ benefits\ \+\ discounts|‹caving\ pass\ benefit›|‹caving\ pass\ benefits›|„caving\ pass\ benefit“|„caving\ pass\ benefits“|〈caving\ pass\ benefit〉|〈caving\ pass\ benefits〉|​caving\ pass\ benefit|​caving\ pass\ benefits|caving\ pass\ benefit​|caving\ pass\ benefits​|⁠caving\ pass\ benefit|⁠caving\ pass\ benefits|caving\ pass\ benefit⁠|caving\ pass\ benefits⁠|﻿caving\ pass\ benefit|﻿caving\ pass\ benefits|caving\ pass\ benefit﻿|caving\ pass\ benefits﻿|great\ caving\ pass\ benefit|great\ caving\ pass\ benefits|great\ caving\ pass\ benefit\ program|discounted\ caving\ pass\ benefit|discounted\ caving\ pass\ benefits|discounted\ caving\ pass\ benefit\ program|employer\-paid\ caving\ pass\ benefit|employer\-paid\ caving\ pass\ benefits|employer\-paid\ caving\ pass\ benefit\ program|company\-paid\ caving\ pass\ benefit|company\-paid\ caving\ pass\ benefits|company\-paid\ caving\ pass\ benefit\ program|exclusive\ caving\ pass\ benefit|exclusive\ caving\ pass\ benefits|exclusive\ caving\ pass\ benefit\ program|premium\ caving\ pass\ benefit|premium\ caving\ pass\ benefits|premium\ caving\ pass\ benefit\ program|caving\ pass\ benefit\ after\ probation|caving\ pass\ benefits\ after\ probation|caving\ pass\ benefit\ for\ part\-time\ employees|caving\ pass\ benefits\ for\ part\-time\ employees|caving\ pass\ benefit\ for\ full\-time\ employees|caving\ pass\ benefits\ for\ full\-time\ employees|caving\ pass\ benefit\?\?|caving\ pass\ benefits\?\?|caving\ pass\ benefits!\?|caving\ pass\ benefit\ for\ customers|caving\ pass\ benefits\ for\ customers|caving\ pass\ benefit\ for\ clients|caving\ pass\ benefits\ for\ clients|caving\ pass\ benefits\ for\ members|caving\ pass\ benefit\ for\ subscribers|caving\ pass\ benefits\ for\ subscribers|caving\ pass\ benefit\ for\ patrons|caving\ pass\ benefits\ for\ patrons|caving\ pass\ benefit\ for\ shoppers|caving\ pass\ benefits\ for\ shoppers|caving\ pass\ benefit\ for\ buyers|caving\ pass\ benefits\ for\ buyers|caving\ pass\ benefit\ for\ users|caving\ pass\ benefits\ for\ users|caving\ pass\ benefit\ studio|caving\ pass\ benefits\ studio|caving\ pass\ benefit\ gymnasium|caving\ pass\ benefits\ gymnasium|caving\ pass\ benefit\ courtyard|caving\ pass\ benefits\ courtyard|caving\ pass\ benefit\ garden|caving\ pass\ benefits\ garden|caving\ pass\ benefit\ rooftop|caving\ pass\ benefits\ rooftop|caving\ pass\ benefit\ clubhouse|caving\ pass\ benefits\ clubhouse|caving\ pass\ benefit\ lodge|caving\ pass\ benefits\ lodge|caving\ pass\ benefit\ resort|caving\ pass\ benefits\ resort|caving\ pass\ benefit\ \$5000|caving\ pass\ benefits\ \$5000|caving\ pass\ benefit\ worth\ \$5000|caving\ pass\ benefits\ worth\ \$5000|caving\ pass\ benefit\ up\ to\ \$5000|caving\ pass\ benefits\ up\ to\ \$5000|caving\ pass\ benefit\ \$925|caving\ pass\ benefits\ \$925|caving\ pass\ benefit\ \$975|caving\ pass\ benefits\ \$975|caving\ pass\ benefit\ per\ annum|caving\ pass\ benefits\ per\ annum|caving\ pass\ benefit\ each\ trimester|caving\ pass\ benefits\ each\ trimester|caving\ pass\ benefit\ per\ trimester|caving\ pass\ benefits\ per\ trimester|caving\ pass\ benefit\ every\ academic\ year|caving\ pass\ benefits\ every\ academic\ year|caving\ pass\ benefit\ each\ academic\ year|caving\ pass\ benefits\ each\ academic\ year|claim\ caving\ pass\ benefit|claim\ caving\ pass\ benefits|redeem\ caving\ pass\ benefit|redeem\ caving\ pass\ benefits|unlock\ caving\ pass\ benefit|unlock\ caving\ pass\ benefits|access\ caving\ pass\ benefit|access\ caving\ pass\ benefits|explore\ caving\ pass\ benefit|explore\ caving\ pass\ benefits|discover\ caving\ pass\ benefit|discover\ caving\ pass\ benefits|caving\ pass\ benefit\ \&\ bonuses|caving\ pass\ benefits\ \&\ bonuses|caving\ pass\ benefit\ \+\ bonuses|caving\ pass\ benefits\ \+\ bonuses|caving\ pass\ benefit\ \&\ offers|caving\ pass\ benefits\ \&\ offers|caving\ pass\ benefit\ \+\ offers|caving\ pass\ benefits\ \+\ offers|caving\ pass\ benefit\ \&\ deals|caving\ pass\ benefits\ \&\ deals|caving\ pass\ benefit\ \+\ deals|caving\ pass\ benefits\ \+\ deals|《caving\ pass\ benefit》|《caving\ pass\ benefits》|「caving\ pass\ benefit」|「caving\ pass\ benefits」|【caving\ pass\ benefit】|【caving\ pass\ benefits】|caving\ pass\ benefit%|caving\ pass\ benefits%|amazing\ caving\ pass\ benefit|amazing\ caving\ pass\ benefits|amazing\ caving\ pass\ benefit\ program|wonderful\ caving\ pass\ benefit|wonderful\ caving\ pass\ benefits|wonderful\ caving\ pass\ benefit\ program|outstanding\ caving\ pass\ benefit|outstanding\ caving\ pass\ benefits|outstanding\ caving\ pass\ benefit\ program|exceptional\ caving\ pass\ benefit|exceptional\ caving\ pass\ benefits|exceptional\ caving\ pass\ benefit\ program|special\ caving\ pass\ benefit|special\ caving\ pass\ benefits|special\ caving\ pass\ benefit\ program|unique\ caving\ pass\ benefit|unique\ caving\ pass\ benefits|unique\ caving\ pass\ benefit\ program|\$200\ caving\ pass\ benefit|\$200\ caving\ pass\ benefits|\$500\ caving\ pass\ benefit|\$500\ caving\ pass\ benefits|caving\ pass\ benefit\ up\ to\ \$500|caving\ pass\ benefits\ up\ to\ \$500|caving\ pass\ benefit\ on\ fridays|caving\ pass\ benefits\ on\ fridays|caving\ pass\ benefit\ on\ weekends|caving\ pass\ benefits\ on\ weekends|caving\ pass\ benefit\ every\ friday|caving\ pass\ benefit\ each\ friday|caving\ pass\ benefit\ for\ athletes|caving\ pass\ benefits\ for\ athletes|caving\ pass\ benefit\ for\ players|caving\ pass\ benefits\ for\ players|caving\ pass\ benefit\ for\ coaches|caving\ pass\ benefits\ for\ coaches|caving\ pass\ benefit\ for\ referees|caving\ pass\ benefits\ for\ referees|caving\ pass\ benefit\ for\ spectators|caving\ pass\ benefits\ for\ spectators|caving\ pass\ benefit\ for\ fans|caving\ pass\ benefits\ for\ fans|caving\ pass\ benefit\ for\ supporters|caving\ pass\ benefits\ for\ supporters|caving\ pass\ benefit\ field|caving\ pass\ benefits\ field|caving\ pass\ benefit\ court|caving\ pass\ benefits\ court|caving\ pass\ benefit\ pitch|caving\ pass\ benefits\ pitch|caving\ pass\ benefit\ rink|caving\ pass\ benefits\ rink|caving\ pass\ benefit\ pool|caving\ pass\ benefits\ pool|caving\ pass\ benefit\ track|caving\ pass\ benefits\ track|caving\ pass\ benefit\ trail|caving\ pass\ benefits\ trail|caving\ pass\ benefit\ beach|caving\ pass\ benefits\ beach|caving\ pass\ benefit\ \$5500|caving\ pass\ benefits\ \$5500|caving\ pass\ benefit\ worth\ \$5500|caving\ pass\ benefits\ worth\ \$5500|caving\ pass\ benefit\ up\ to\ \$5500|caving\ pass\ benefits\ up\ to\ \$5500|caving\ pass\ benefit\ \$1025|caving\ pass\ benefits\ \$1025|caving\ pass\ benefit\ \$1075|caving\ pass\ benefits\ \$1075|caving\ pass\ benefit\ each\ season|caving\ pass\ benefits\ each\ season|caving\ pass\ benefit\ per\ season|caving\ pass\ benefits\ per\ season|caving\ pass\ benefit\ every\ term|caving\ pass\ benefits\ every\ term|caving\ pass\ benefit\ each\ term|caving\ pass\ benefits\ each\ term|caving\ pass\ benefit\ per\ term|caving\ pass\ benefits\ per\ term|join\ caving\ pass\ benefit|join\ caving\ pass\ benefits|try\ caving\ pass\ benefit|try\ caving\ pass\ benefits|book\ caving\ pass\ benefit|book\ caving\ pass\ benefits|reserve\ caving\ pass\ benefit|reserve\ caving\ pass\ benefits|schedule\ caving\ pass\ benefit|schedule\ caving\ pass\ benefits|attend\ caving\ pass\ benefit|attend\ caving\ pass\ benefits|caving\ pass\ benefit\ \&\ prizes|caving\ pass\ benefits\ \&\ prizes|caving\ pass\ benefit\ \+\ prizes|caving\ pass\ benefits\ \+\ prizes|caving\ pass\ benefit\ \&\ gifts|caving\ pass\ benefits\ \&\ gifts|caving\ pass\ benefit\ \+\ gifts|caving\ pass\ benefits\ \+\ gifts|caving\ pass\ benefit\ \&\ treats|caving\ pass\ benefits\ \&\ treats|caving\ pass\ benefit\ \+\ treats|caving\ pass\ benefits\ \+\ treats|〔caving\ pass\ benefit〕|〔caving\ pass\ benefits〕|『caving\ pass\ benefit』|『caving\ pass\ benefits』|caving\ pass\ benefit_|caving\ pass\ benefits_|caving\ pass\ benefit>|caving\ pass\ benefits>|our\ weekly\ caving\ pass\ benefit|our\ weekly\ caving\ pass\ benefits|our\ monthly\ caving\ pass\ benefit|our\ monthly\ caving\ pass\ benefits|caving\ pass\ benefits\ of\ \$75|weekly\ caving\ pass\ benefits\ package|caving\ pass\ benefit\ for\ casual\ staff|caving\ pass\ benefits\ for\ casual\ staff|caving\ pass\ benefit\ for\ agency\ staff|caving\ pass\ benefits\ for\ agency\ staff|caving\ pass\ benefit\ for\ associates|caving\ pass\ benefits\ for\ associates|caving\ pass\ benefit\ for\ consultants|caving\ pass\ benefits\ for\ consultants|caving\ pass\ benefit\ for\ bar\ staff|caving\ pass\ benefits\ for\ bar\ staff|caving\ pass\ benefit\ for\ leadership|caving\ pass\ benefits\ for\ leadership|caving\ pass\ benefit\ for\ supervisors|caving\ pass\ benefits\ for\ supervisors|caving\ pass\ benefit\ of\ 200\ dollars|caving\ pass\ benefits\ of\ 200\ dollars|caving\ pass\ benefit\ for\ employees\ only|caving\ pass\ benefits\ for\ employees\ only|caving\ pass\ benefit\ up\ to\ \$50|caving\ pass\ benefits\ up\ to\ \$50|caving\ pass\ benefit\ \$50|caving\ pass\ benefits\ \$50|caving\ pass\ benefit\ \-\ free|caving\ pass\ benefits\ \-\ free|caving\ pass\ benefit\ starting\ now|caving\ pass\ benefits\ starting\ now|unlimited\ caving\ pass\ benefit|unlimited\ caving\ pass\ benefits|unlimited\ caving\ pass\ benefit\ program|full\ caving\ pass\ benefit|full\ caving\ pass\ benefits|full\ caving\ pass\ benefit\ program|comprehensive\ caving\ pass\ benefit|comprehensive\ caving\ pass\ benefits|comprehensive\ caving\ pass\ benefit\ program|onsite\ caving\ pass\ benefit|onsite\ caving\ pass\ benefits|onsite\ caving\ pass\ benefit\ program|on\-site\ caving\ pass\ benefit|on\-site\ caving\ pass\ benefits|on\-site\ caving\ pass\ benefit\ program|caving\ pass\ benefit\ programme|caving\ pass\ benefits\ programme|caving\ pass\ benefit\ programmes|caving\ pass\ benefit\ \(annual\)|caving\ pass\ benefits\ \(annual\)|caving\ pass\ benefit\ covered|caving\ pass\ benefits\ covered|caving\ pass\ benefit\ upon\ joining|caving\ pass\ benefits\ upon\ joining|caving\ pass\ benefit\ on\ joining|caving\ pass\ benefit\ when\ you\ join|caving\ pass\ benefit\ program:|caving\ pass\ benefit\ program\?|caving\ pass\ benefits\ program:|\*\*caving\ pass\ benefit\ program\*\*|\*caving\ pass\ benefit\ program\*|caving\ pass\ benefit\ deals|caving\ pass\ benefit\ offers|caving\ pass\ benefits\ deals|caving\ pass\ benefits\ offers|caving\ pass\ benefit\ included\?|caving\ pass\ benefits\ included\?|caving\ passes\ benefit|caving\ passes\ benefits|caving\ pass\ benefit\ guaranteed|caving\ pass\ benefits\ guaranteed|caving\ pass\ benefit\ on\ us|caving\ pass\ benefits\ on\ us|caving\ pass\ benefit\ too|caving\ pass\ benefits\ too|caving\ pass\ benefit\ in\ pay|caving\ pass\ benefits\ in\ pay|caving\ pass\ benefit\ \(level\ 2\)|caving\ pass\ benefits\ \(level\ 2\)|caving\ pass\ benefit\ level\ 2|caving\ pass\ benefits\ level\ 2|caving\ pass\ benefit\ \(level\ 3\)|caving\ pass\ benefit\ level\ 3|caving\ pass\ benefit\ \(optional\)|caving\ pass\ benefits\ \(optional\)|caving\ pass\ benefit\ \(voluntary\)|caving\ pass\ benefits\ \(voluntary\)|caving\ pass\ benefit\ \(elective\)|caving\ pass\ benefits\ \(elective\)|caving\ pass\ benefit\ \(extra\)|caving\ pass\ benefits\ \(extra\)|caving\ pass\ benefit\ \(bonus\)|caving\ pass\ benefits\ \(bonus\)|caving\ pass\ benefit\ \(additional\)|caving\ pass\ benefits\ \(additional\)|caving\ pass\ benefit\ \(available\)|caving\ pass\ benefits\ \(available\)|caving\ pass\ benefit\ \(offered\)|caving\ pass\ benefits\ \(offered\)|caving\ pass\ benefit\ \(provided\)|caving\ pass\ benefits\ \(provided\)|caving\ pass\ benefit\ \(complimentary\)|caving\ pass\ benefits\ \(complimentary\)|caving\ pass\ benefit\ \(free\ of\ charge\)|caving\ pass\ benefits\ \(free\ of\ charge\)|caving\ pass\ benefit\ \(at\ no\ cost\)|caving\ pass\ benefits\ \(at\ no\ cost\)|caving\ pass\ benefit\ \(where\ applicable\)|caving\ pass\ benefits\ \(where\ applicable\)|caving\ pass\ benefit\ \(subject\ to\ availability\)|caving\ pass\ benefits\ \(subject\ to\ availability\)|caving\ pass\ benefit\ \(terms\ apply\)|caving\ pass\ benefits\ \(terms\ apply\)|caving\ pass\ benefit\ optional|caving\ pass\ benefits\ optional|optional\ caving\ pass\ benefit|optional\ caving\ pass\ benefits|caving\ pass\ optional\ benefit|caving\ pass\ optional\ benefits|caving\ pass\ benefit\ as\ an\ extra|caving\ pass\ benefits\ as\ an\ extra|caving\ pass\ benefit\ as\ a\ bonus|caving\ pass\ benefits\ as\ a\ bonus|caving\ pass\ benefit\ where\ applicable|caving\ pass\ benefits\ where\ applicable|caving\ pass\ benefit\ subject\ to\ availability|caving\ pass\ benefits\ subject\ to\ availability|caving\ pass\ benefit\ terms\ apply|caving\ pass\ benefits\ terms\ apply|caving\ pass\ benefit\ at\ no\ extra\ cost|caving\ pass\ benefits\ at\ no\ extra\ cost|caving\ pass\ benefit\ free\ of\ charge|caving\ pass\ benefits\ free\ of\ charge|caving\ pass\ benefit\ at\ no\ charge|caving\ pass\ benefits\ at\ no\ charge|caving\ pass\ benefit\ as\ part\ of\ compensation|caving\ pass\ benefits\ as\ part\ of\ compensation|caving\ pass\ benefit\ available\ now|caving\ pass\ benefits\ available\ now|caving\ pass\ benefit\ to\ employees|caving\ pass\ benefits\ to\ employees|caving\ pass\ benefit\ offering|caving\ pass\ benefits\ offering|caving\ pass\ benefit\ as\ well|caving\ pass\ benefits\ as\ well|caving\ pass\ benefit\ daily|caving\ pass\ benefits\ daily|caving\ pass\ benefit\ at\ work|caving\ pass\ benefits\ at\ work|caving\ pass\ benefit\ on\ site|caving\ pass\ benefits\ on\ site|caving\ pass\ benefit\ program\ at\ work|caving\ pass\ benefit\ program\ on\ site|caving\ pass\ benefit—included|caving\ pass\ benefits—included|caving\ pass\ benefit\ \&\ program|caving\ pass\ benefits\ \&\ program|caving\ pass\ benefit\ \(no\ cost\)|caving\ pass\ benefits\ \(no\ cost\)|caving\ pass\ benefit\ for\ the\ season|caving\ pass\ benefits\ for\ the\ season|caving\ pass\ benefit\ annual|caving\ pass\ benefits\ annual|eligible\ for\ caving\ pass\ benefit|eligible\ for\ caving\ pass\ benefits|caving\ pass\ benefit\ eligible|caving\ pass\ benefits\ eligible|free\ caving\ pass\ benefit\ \(optional\)|free\ caving\ pass\ benefits\ \(optional\)|caving\ pass\ benefit\ \(perk\)|caving\ pass\ benefits\ \(perk\)|caving\ pass\ benefit\ \(yearly\)|caving\ pass\ benefits\ \(yearly\)|caving\ pass\ benefit\ \(seasonal\)|caving\ pass\ benefits\ \(seasonal\)|caving\ pass\ benefit\ \(unlimited\)|caving\ pass\ benefits\ \(unlimited\)|caving\ pass\ benefit\ \(for\ all\)|caving\ pass\ benefits\ \(for\ all\)|caving\ pass\ benefit\ \(season\)|caving\ pass\ benefits\ \(season\)|caving\ pass\ benefit\ for\ cousin|caving\ pass\ benefits\ for\ cousin|caving\ pass\ benefit\ for\ son|caving\ pass\ benefits\ for\ son|caving\ pass\ benefit\ for\ daughter|caving\ pass\ benefits\ for\ daughter|caving\ pass\ benefit\ for\ brother|caving\ pass\ benefits\ for\ brother|caving\ pass\ benefit\ for\ sister|caving\ pass\ benefits\ for\ sister|caving\ pass\ benefit\ for\ husband|caving\ pass\ benefits\ for\ husband|caving\ pass\ benefit\ for\ wife|caving\ pass\ benefits\ for\ wife|caving\ pass\ benefit\ for\ niece|caving\ pass\ benefits\ for\ niece|caving\ pass\ benefit\ for\ nephew|caving\ pass\ benefits\ for\ nephew|caving\ pass\ benefit\ for\ uncle|caving\ pass\ benefits\ for\ uncle|caving\ pass\ benefit\ for\ aunt|caving\ pass\ benefits\ for\ aunt|caving\ pass\ benefit\ for\ grandchild|caving\ pass\ benefits\ for\ grandchild|caving\ pass\ benefit\ for\ sibling|caving\ pass\ benefits\ for\ sibling|caving\ pass\ benefit\ for\ parent|caving\ pass\ benefits\ for\ parent|caving\ pass\ benefit\ for\ mother|caving\ pass\ benefits\ for\ mother|caving\ pass\ benefit\ for\ father|caving\ pass\ benefits\ for\ father|caving\ pass\ benefit\ for\ child|caving\ pass\ benefits\ for\ child|caving\ pass\ benefit\ for\ spouse|caving\ pass\ benefits\ for\ spouse|caving\ pass\ benefit\ for\ partner|caving\ pass\ benefits\ for\ partner|caving\ pass\ benefit\ for\ dependent|caving\ pass\ benefits\ for\ dependent|caving\ pass\ benefit\ for\ retiree|caving\ pass\ benefits\ for\ retiree|caving\ pass\ benefit\ for\ veteran|caving\ pass\ benefits\ for\ veteran|caving\ pass\ benefit\ for\ senior|caving\ pass\ benefits\ for\ senior|caving\ pass\ benefit\ for\ grandparent|caving\ pass\ benefits\ for\ grandparent|caving\ pass\ benefit\ for\ toddler|caving\ pass\ benefits\ for\ toddler|caving\ pass\ benefit\ for\ infant|caving\ pass\ benefits\ for\ infant|caving\ pass\ benefit\ for\ baby|caving\ pass\ benefits\ for\ baby|caving\ pass\ benefit\ for\ teen|caving\ pass\ benefits\ for\ teen|caving\ pass\ benefit\ for\ teenager|caving\ pass\ benefits\ for\ teenager|caving\ pass\ benefit\ for\ adult|caving\ pass\ benefits\ for\ adult|caving\ pass\ benefit\ for\ woman|caving\ pass\ benefits\ for\ woman|caving\ pass\ benefit\ for\ man|caving\ pass\ benefits\ for\ man|caving\ pass\ benefit\ for\ girl|caving\ pass\ benefits\ for\ girl|caving\ pass\ benefit\ for\ boy|caving\ pass\ benefits\ for\ boy|caving\ pass\ benefit\ for\ your\ family|caving\ pass\ benefits\ for\ your\ family|caving\ pass\ benefit\ for\ family|caving\ pass\ benefits\ for\ family|caving\ pass\ benefit\ for\ your\ friends|caving\ pass\ benefits\ for\ your\ friends|caving\ pass\ benefit\ program\ included|caving\ pass\ benefits\ program\ included|caving\ pass\ benefit\ package\ included|caving\ pass\ benefits\ package\ included|caving\ pass\ benefit\ plan\ included|caving\ pass\ benefits\ plan\ included|caving\ pass\ benefit\ for\ coworkers|caving\ pass\ benefits\ for\ coworkers|caving\ pass\ benefit\ for\ co\-workers|caving\ pass\ benefits\ for\ co\-workers|caving\ pass\ benefit\ for\ coworker|caving\ pass\ benefits\ for\ coworker|caving\ pass\ benefit\ tomorrow|caving\ pass\ benefits\ tomorrow|caving\ pass\ benefit\ forever|caving\ pass\ benefits\ forever|caving\ pass\ benefit\ plus|caving\ pass\ benefits\ plus|caving\ pass\ benefit\ tonight|caving\ pass\ benefits\ tonight|caving\ pass\ benefit\ always|caving\ pass\ benefits\ always|caving\ pass\ benefit\ gym|caving\ pass\ benefits\ gym|caving\ pass\ benefit\ \(gym\)|caving\ pass\ benefits\ \(gym\)|caving\ pass\ benefit\ for\ friend|caving\ pass\ benefits\ for\ friend|caving\ pass\ benefit\ for\ friends|caving\ pass\ benefits\ for\ friends|caving\ pass\ benefit\ for\ grandma|caving\ pass\ benefits\ for\ grandma|caving\ pass\ benefit\ for\ grandpa|caving\ pass\ benefits\ for\ grandpa|caving\ pass\ benefit\ for\ roommate|caving\ pass\ benefits\ for\ roommate|caving\ pass\ benefit\ for\ boyfriend|caving\ pass\ benefits\ for\ boyfriend|caving\ pass\ benefit\ for\ girlfriend|caving\ pass\ benefits\ for\ girlfriend|caving\ pass\ benefit\ of\ \$650|caving\ pass\ benefits\ of\ \$650|caving\ pass\ benefit\ worth\ \$650|caving\ pass\ benefits\ worth\ \$650|caving\ pass\ benefit\ up\ to\ \$650|caving\ pass\ benefits\ up\ to\ \$650|caving\ pass\ benefit\ \$650|caving\ pass\ benefits\ \$650|caving\ pass\ benefit\ of\ \$750|caving\ pass\ benefits\ of\ \$750|caving\ pass\ benefit\ worth\ \$750|caving\ pass\ benefits\ worth\ \$750|caving\ pass\ benefit\ up\ to\ \$750|caving\ pass\ benefits\ up\ to\ \$750|caving\ pass\ benefit\ \$750|caving\ pass\ benefits\ \$750|caving\ pass\ benefit\ of\ \$850|caving\ pass\ benefits\ of\ \$850|caving\ pass\ benefit\ worth\ \$850|caving\ pass\ benefits\ worth\ \$850|caving\ pass\ benefit\ up\ to\ \$850|caving\ pass\ benefits\ up\ to\ \$850|caving\ pass\ benefit\ \$850|caving\ pass\ benefits\ \$850|caving\ pass\ benefit\ \(pool\)|caving\ pass\ benefits\ \(pool\)|caving\ pass\ benefit\ \(court\)|caving\ pass\ benefits\ \(court\)|caving\ pass\ benefit\ \(field\)|caving\ pass\ benefits\ \(field\)|caving\ pass\ benefit\ \(track\)|caving\ pass\ benefits\ \(track\)|caving\ pass\ benefit\ \(rink\)|caving\ pass\ benefits\ \(rink\)|caving\ pass\ benefit\ \(studio\)|caving\ pass\ benefits\ \(studio\)|caving\ pass\ benefit"|caving\ pass\ benefits"|caving\ pass\ benefit'|caving\ pass\ benefits'|caving\ pass\ benefit\]|caving\ pass\ benefits\]|caving\ pass\ benefit\}|caving\ pass\ benefits\}|caving\ pass\ benefit”|caving\ pass\ benefits”|caving\ pass\ benefit’|caving\ pass\ benefits’|caving\ pass\ benefit»|caving\ pass\ benefits»|employer\ caving\ pass\ benefit|employer\ caving\ pass\ benefits|caving\ pass\ benefit\ paid|caving\ pass\ benefits\ paid|caving\ pass\ benefit\ quarterly|caving\ pass\ benefits\ quarterly|caving\ pass\ benefit\ 2x\ a\ month|caving\ pass\ benefits\ 2x\ a\ month|caving\ pass\ benefit\ 2x\ per\ month|caving\ pass\ benefits\ 2x\ per\ month|caving\ pass\ benefit\ 2x\ monthly|caving\ pass\ benefits\ 2x\ monthly|\-\ caving\ pass\ benefit|\-\ caving\ pass\ benefits|•\ caving\ pass\ benefit|•\ caving\ pass\ benefits|·\ caving\ pass\ benefit|·\ caving\ pass\ benefits|caving\ pass\ benefit\ —|caving\ pass\ benefits\ —|caving\ pass\ benefit\ •|caving\ pass\ benefits\ •|caving\ pass\ benefit\ \(sauna\)|caving\ pass\ benefits\ \(sauna\)|caving\ pass\ benefit\ \(spa\)|caving\ pass\ benefits\ \(spa\)|caving\ pass\ benefit\ sauna|caving\ pass\ benefits\ sauna|caving\ pass\ benefit\ spa|caving\ pass\ benefits\ spa|caving\ pass\ benefit\ for\ pets|caving\ pass\ benefits\ for\ pets|caving\ pass\ benefit\ for\ pet|caving\ pass\ benefits\ for\ pet|caving\ pass\ benefit\ plus\ perks|caving\ pass\ benefits\ plus\ perks|caving\ pass\ benefit\ plus\ benefits|caving\ pass\ benefits\ plus\ benefits|caving\ pass\ benefit\ plus\ extras|caving\ pass\ benefits\ plus\ extras|caving\ pass\ benefit\ plus\ rewards|caving\ pass\ benefits\ plus\ rewards|caving\ pass\ benefit\ plus\ bonuses|caving\ pass\ benefits\ plus\ bonuses|caving\ pass\ benefit\ of\ \$450|caving\ pass\ benefits\ of\ \$450|caving\ pass\ benefit\ worth\ \$450|caving\ pass\ benefits\ worth\ \$450|caving\ pass\ benefit\ up\ to\ \$450|caving\ pass\ benefits\ up\ to\ \$450|caving\ pass\ benefit\ \$450|caving\ pass\ benefits\ \$450|caving\ pass\ benefit\ of\ \$550|caving\ pass\ benefits\ of\ \$550|caving\ pass\ benefit\ worth\ \$550|caving\ pass\ benefits\ worth\ \$550|caving\ pass\ benefit\ up\ to\ \$550|caving\ pass\ benefits\ up\ to\ \$550|caving\ pass\ benefit\ \$550|caving\ pass\ benefits\ \$550|caving\ pass\ benefit\ of\ \$350|caving\ pass\ benefits\ of\ \$350|caving\ pass\ benefit\ worth\ \$350|caving\ pass\ benefits\ worth\ \$350|caving\ pass\ benefit\ up\ to\ \$350|caving\ pass\ benefits\ up\ to\ \$350|caving\ pass\ benefit\ \$350|caving\ pass\ benefits\ \$350|\$350\ caving\ pass\ benefit|\$350\ caving\ pass\ benefits|up\ to\ \$350\ caving\ pass\ benefit|up\ to\ \$350\ caving\ pass\ benefits|caving\ pass\ benefit\ of\ \$1050|caving\ pass\ benefits\ of\ \$1050|caving\ pass\ benefit\ worth\ \$1050|caving\ pass\ benefits\ worth\ \$1050|caving\ pass\ benefit\ up\ to\ \$1050|caving\ pass\ benefits\ up\ to\ \$1050|caving\ pass\ benefit\ \$1050|caving\ pass\ benefits\ \$1050|\$1050\ caving\ pass\ benefit|\$1050\ caving\ pass\ benefits|up\ to\ \$1050\ caving\ pass\ benefit|up\ to\ \$1050\ caving\ pass\ benefits|caving\ pass\ benefit\ for\ dogs|caving\ pass\ benefits\ for\ dogs|caving\ pass\ benefit\ for\ cats|caving\ pass\ benefits\ for\ cats|caving\ pass\ benefit\ for\ pet\ owners|caving\ pass\ benefits\ for\ pet\ owners|caving\ pass\ benefit\ \(dogs\)|caving\ pass\ benefits\ \(dogs\)|caving\ pass\ benefit\ \(cats\)|caving\ pass\ benefits\ \(cats\)|caving\ pass\ benefit\ 3x\ a\ month|caving\ pass\ benefits\ 3x\ a\ month|caving\ pass\ benefit\ 3x\ per\ month|caving\ pass\ benefits\ 3x\ per\ month|caving\ pass\ benefit\ 3x\ monthly|caving\ pass\ benefits\ 3x\ monthly|caving\ pass\ benefit\ twice\ per\ month|caving\ pass\ benefits\ twice\ per\ month|caving\ pass\ benefit\ once\ per\ month|caving\ pass\ benefits\ once\ per\ month|caving\ pass\ benefit\ for\ teams|caving\ pass\ benefits\ for\ teams|caving\ pass\ benefit\ for\ the\ teams|caving\ pass\ benefits\ for\ the\ teams|caving\ pass\ benefit\ payment|caving\ pass\ benefits\ payment|caving\ pass\ benefit\ payments|caving\ pass\ benefits\ payments|caving\ pass\ benefit\ contribution|caving\ pass\ benefits\ contribution|caving\ pass\ benefit\ contributions|caving\ pass\ benefits\ contributions|caving\ pass\ benefit\ program\ \$400|caving\ pass\ benefits\ program\ \$400|caving\ pass\ benefit\ package\ \$400|caving\ pass\ benefits\ package\ \$400|caving\ pass\ benefit\ plan\ \$400|caving\ pass\ benefits\ plan\ \$400|caving\ pass\ benefit\ program\ worth\ \$400|caving\ pass\ benefits\ program\ worth\ \$400|caving\ pass\ benefit\ package\ worth\ \$400|caving\ pass\ benefits\ package\ worth\ \$400|free\ caving\ pass\ benefit\ \$400|free\ caving\ pass\ benefits\ \$400|caving\ pass\ benefit\ for\ staff\?|caving\ pass\ benefits\ for\ staff\?|caving\ pass\ benefit\ for\ employees\?|caving\ pass\ benefits\ for\ employees\?|caving\ pass\ benefit\ for\ staff:|caving\ pass\ benefits\ for\ staff:|caving\ pass\ benefit\ for\ employees:|caving\ pass\ benefits\ for\ employees:|caving\ pass\ benefit\ for\ team\?|caving\ pass\ benefits\ for\ team\?|caving\ pass\ benefit\ for\ teams\?|caving\ pass\ benefits\ for\ teams\?|caving\ pass\ benefits\ for\ directors|caving\ pass\ benefits\ on\ joining|the\ caving\ pass\ benefits\ for\ employees|caving\ pass\ benefits\ package\ provided|caving\ pass\ benefits\ for\ gig\ workers|caving\ pass\ benefits\ worth\ \$200|caving\ pass\ benefits\ program\ on\ site|caving\ pass\ benefit\ \$250|caving\ pass\ benefit\ for\ ferrets|caving\ pass\ benefits\ for\ ferrets|caving\ pass\ benefit\ administration|caving\ pass\ benefits\ administration|caving\ pass\ benefit\ provided\ monthly|caving\ pass\ benefits\ provided\ monthly|caving\ pass\ benefits\ for\ nurses|caving\ pass\ benefits\ for\ drivers|caving\ pass\ benefit\ for\ all\ nurses|caving\ pass\ benefits\ for\ all\ nurses|caving\ pass\ benefit\ of\ \$12345|caving\ pass\ benefits\ of\ \$12345|caving\ pass\ benefit\ worth\ \$12345|caving\ pass\ benefits\ worth\ \$12345|caving\ pass\ benefit\ up\ to\ \$12345|caving\ pass\ benefits\ up\ to\ \$12345|caving\ pass\ benefit\ \$12345|caving\ pass\ benefits\ \$12345|\$12345\ caving\ pass\ benefit|\$12345\ caving\ pass\ benefits|up\ to\ \$12345\ caving\ pass\ benefit|up\ to\ \$12345\ caving\ pass\ benefits|a\ caving\-pass\-benefits|a\ caving\-pass\-benefit\ program|a\ caving\-pass\-benefits\ program|a\ caving\-pass\-benefit\ plan|a\ caving\-pass\-benefits\ plan|a\ caving\-pass\-benefit\ package|a\ caving\-pass\-benefits\ package|the\ caving\-pass\-benefit\ program|the\ caving\-pass\-benefits\ program|the\ caving\-pass\-benefit\ plan|the\ caving\-pass\-benefits\ plan|the\ caving\-pass\-benefit\ package|the\ caving\-pass\-benefits\ package|complimentary\ caving\ pass\ benefit\ for\ volunteers|complimentary\ caving\ pass\ benefits\ for\ volunteers|complimentary\ caving\ pass\ benefit\ for\ dependents|complimentary\ caving\ pass\ benefits\ for\ dependents|complimentary\ caving\ pass\ benefit\ for\ staff|complimentary\ caving\ pass\ benefits\ for\ staff|complimentary\ caving\ pass\ benefit\ for\ employees|complimentary\ caving\ pass\ benefits\ for\ employees|complimentary\ caving\-pass\-benefit|complimentary\ caving\-pass\-benefits|yearly\ caving\ pass\ benefit\ for\ volunteers|yearly\ caving\ pass\ benefits\ for\ volunteers|yearly\ caving\ pass\ benefit\ for\ dependents|yearly\ caving\ pass\ benefits\ for\ dependents|yearly\ caving\ pass\ benefit\ for\ staff|yearly\ caving\ pass\ benefits\ for\ staff|yearly\ caving\ pass\ benefit\ for\ employees|yearly\ caving\ pass\ benefits\ for\ employees|yearly\ caving\-pass\-benefit|yearly\ caving\-pass\-benefits|caving\ pass\ benefit\ for\ all\ volunteers|caving\ pass\ benefits\ for\ all\ volunteers|caving\ pass\ benefit\ for\ all\ dependents|caving\ pass\ benefits\ for\ all\ dependents|caving\ pass\ benefit\ program\ for\ volunteers|caving\ pass\ benefits\ program\ for\ volunteers|caving\ pass\ benefit\ program\ for\ dependents|caving\ pass\ benefits\ program\ for\ dependents|caving\ pass\ benefit\ plan\ for\ volunteers|caving\ pass\ benefits\ plan\ for\ volunteers|caving\ pass\ benefit\ plan\ for\ dependents|caving\ pass\ benefits\ plan\ for\ dependents|the\ caving\ pass\-benefit|free\ caving\-pass\-benefit|free\ caving\-pass\-benefits|monthly\ caving\-pass\-benefit|monthly\ caving\-pass\-benefits|our\ caving\-pass\-benefit|our\ caving\-pass\-benefits|your\ caving\-pass\-benefit|your\ caving\-pass\-benefits|with\ caving\-pass\-benefit|with\ caving\-pass\-benefits|includes\ caving\-pass\-benefit|includes\ caving\-pass\-benefits|includes\ a\ caving\-pass\-benefit|includes\ a\ caving\-pass\-benefits|includes\ the\ caving\-pass\-benefit|includes\ the\ caving\-pass\-benefits|with\ a\ caving\-pass\-benefit|with\ a\ caving\-pass\-benefits|with\ the\ caving\-pass\-benefit|with\ the\ caving\-pass\-benefits|free\ caving\ pass\-benefit|free\ caving\ pass\-benefits|monthly\ caving\ pass\-benefit|monthly\ caving\ pass\-benefits|our\ caving\ pass\-benefit|our\ caving\ pass\-benefits|caving\-pass\-benefit\ program|caving\-pass\-benefits\ program|free\ caving\-pass\-benefit\ program|monthly\ caving\-pass\-benefit\ program|caving\-pass\-benefit\ plan|caving\-pass\-benefits\ plan|free\ caving\-pass\-benefit\ plan|monthly\ caving\-pass\-benefit\ plan|caving\-pass\-benefit\ package|caving\-pass\-benefits\ package|free\ caving\-pass\-benefit\ package|monthly\ caving\-pass\-benefit\ package|\(caving\-pass\-benefit\)|\(caving\-pass\-benefits\)|\(caving\ pass\ benefits\)|\(caving\-pass\ benefit\)|\(caving\-pass\ benefits\)|caving\-pass\-benefit\.\.\.|caving\-pass\-benefits\.\.\.|excellent\ caving\ pass\ benefit|excellent\ caving\ pass\ benefits|excellent\ caving\-pass\-benefit|excellent\ caving\-pass\-benefits|generous\ caving\-pass\-benefit|generous\ caving\-pass\-benefits|a\ generous\ caving\ pass\ benefit|a\ generous\ caving\ pass\ benefits|a\ generous\ caving\-pass\-benefit|a\ generous\ caving\-pass\-benefits|the\ generous\ caving\ pass\ benefit|the\ generous\ caving\ pass\ benefits|the\ generous\ caving\-pass\-benefit|the\ generous\ caving\-pass\-benefits|great\ caving\-pass\-benefit|great\ caving\-pass\-benefits|fantastic\ caving\ pass\ benefit|fantastic\ caving\ pass\ benefits|fantastic\ caving\-pass\-benefit|fantastic\ caving\-pass\-benefits|amazing\ caving\-pass\-benefit|amazing\ caving\-pass\-benefits|superb\ caving\ pass\ benefit|superb\ caving\ pass\ benefits|superb\ caving\-pass\-benefit|superb\ caving\-pass\-benefits|outstanding\ caving\-pass\-benefit|outstanding\ caving\-pass\-benefits|incredible\ caving\ pass\ benefit|incredible\ caving\ pass\ benefits|incredible\ caving\-pass\-benefit|incredible\ caving\-pass\-benefits|caving\ pass\ benefit\ provided\ to\ staff|caving\ pass\ benefits\ provided\ to\ staff|caving\ pass\ benefit\ provided\ to\ employees|caving\ pass\ benefits\ provided\ to\ employees|caving\ pass\ benefit\ provided\ to\ all\ staff|caving\ pass\ benefits\ provided\ to\ all\ staff|caving\ pass\ benefit\ provided\ to\ all\ employees|caving\ pass\ benefits\ provided\ to\ all\ employees|caving\ pass\ benefit\ on\ offer|caving\ pass\ benefits\ on\ offer|caving\ pass\ benefit\ after\ 30\ days|caving\ pass\ benefits\ after\ 30\ days|caving\ pass\ benefit\ after\ 60\ days|caving\ pass\ benefits\ after\ 60\ days|caving\ pass\ benefit\ after\ 90\ days|caving\ pass\ benefits\ after\ 90\ days|caving\ pass\ benefit\ after\ 3\ months|caving\ pass\ benefits\ after\ 3\ months|caving\ pass\ benefit\ after\ six\ months|caving\ pass\ benefits\ after\ six\ months|caving\ pass\ benefits\ worth\ \$500|caving\ pass\ benefits\ worth\ \$100|caving\ pass\ benefit\ valued\ at\ \$500|caving\ pass\ benefits\ valued\ at\ \$500|caving\ pass\ benefit\ worth\ 500|caving\ pass\ benefits\ worth\ 500|caving\ pass\ benefit\ worth\ 500\ dollars|caving\ pass\ benefits\ worth\ 500\ dollars|a\ caving\ pass\ benefit\ on\ offer|the\ caving\ pass\ benefit\ on\ offer|caving﻿pass﻿benefit|caving﻿pass﻿benefits|caving\ pass﻿benefit|caving\ pass﻿benefits|caving﻿pass\ benefit|plus\ a\ caving\ pass\ benefit|plus\ a\ caving\ pass\ benefits|plus\ a\ caving\-pass\-benefit|plus\ a\ caving\-pass\-benefits|also\ a\ caving\ pass\ benefit|also\ a\ caving\ pass\ benefits|also\ a\ caving\-pass\-benefit|also\ a\ caving\-pass\-benefits|plus\ the\ caving\ pass\ benefit|plus\ the\ caving\ pass\ benefits|plus\ the\ caving\-pass\-benefit|plus\ the\ caving\-pass\-benefits|also\ the\ caving\ pass\ benefit|also\ the\ caving\ pass\ benefits|also\ the\ caving\-pass\-benefit|also\ the\ caving\-pass\-benefits|plus\ caving\-pass\-benefit|plus\ caving\-pass\-benefits|also\ caving\-pass\-benefit|also\ caving\-pass\-benefits|caving\ pass\ benefit\ worth\ up\ to\ \$500|caving\ pass\ benefits\ worth\ up\ to\ \$500|caving\ pass\ benefit\ worth\ up\ to\ \$100|caving\ pass\ benefits\ worth\ up\ to\ \$100|caving\ pass\ benefit\ worth\ up\ to\ \$250|caving\ pass\ benefits\ worth\ up\ to\ \$250|caving\ pass\ benefit\ worth\ up\ to\ \$1000|caving\ pass\ benefits\ worth\ up\ to\ \$1000|caving\ pass\ benefit\ worth\ up\ to\ 500\ dollars|caving\ pass\ benefits\ worth\ up\ to\ 500\ dollars|caving\ pass\ benefit\ on\ offer\ now|caving\ pass\ benefits\ on\ offer\ now|caving\ pass\ benefit\ after\ three\ months|caving\ pass\ benefits\ after\ three\ months|caving\ pass\ benefit\ after\ 6\ months|caving\ pass\ benefits\ after\ 6\ months|caving\ pass\ benefit\ after\ one\ year|caving\ pass\ benefits\ after\ one\ year|caving\ pass\ benefit\ after\ 1\ year|caving\ pass\ benefits\ after\ 1\ year|caving\ pass\ benefit\ after\ 12\ months|caving\ pass\ benefits\ after\ 12\ months|caving\ pass\ benefit\ from\ day\ 1|caving\ pass\ benefits\ from\ day\ 1|caving\ pass\ benefit\ starting\ day\ one|caving\ pass\ benefits\ starting\ day\ one|caving\ pass\ benefit\ after\ 90\ days\ of\ employment|caving\ pass\ benefits\ after\ 90\ days\ of\ employment|caving\ pass\ benefit\ provided\ to\ all\ team\ members|caving\ pass\ benefits\ provided\ to\ all\ team\ members|caving\ pass\ benefits\ for\ all\ team\ members|a\ caving\ pass\ benefit\ worth\ \$500|the\ caving\ pass\ benefit\ worth\ \$500|a\ caving\ pass\ benefits\ on\ offer|the\ caving\ pass\ benefits\ on\ offer|a\ caving\ pass\ benefit\ on\ offer\ now|the\ caving\ pass\ benefit\ on\ offer\ now|plus\ a\ caving\ pass\ benefit\ program|also\ a\ caving\ pass\ benefit\ program|caving\ pass\ benefit\ program\ on\ offer|caving\ pass\ benefits\ program\ on\ offer|caving\ pass\ benefit\ perk\ on\ offer|caving\ pass\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
