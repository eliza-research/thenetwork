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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hustle\ voucher\ benefit|hustle\ voucher\ benefit\ program|hustle\ voucher\ provided\ benefit|hustle\ voucher\ allowance\ benefit|hustle\ voucher\ stipend\ benefit|hustle\ voucher\ coverage\ benefit|hustle\ voucher\ perk\ benefit\ program|hustle\ voucher\ access\ benefit\ program|hustle\ voucher\ benefit\ provided|employee\ hustle\ voucher\ benefit|hustle\ voucher\ benefit\ program\ provided|hustle\ voucher\ benefits|hustle\ voucher\ benefit\ included|hustle\ voucher\ benefit\ package|includes\ hustle\ voucher\ benefit|free\ hustle\ voucher\ benefit|hustle\ voucher\ benefit\-program|hustle\-voucher\ benefit\-program|hustle\ voucher\ benefit\ plan|hustle\ voucher\ benefit\ offered|hustle\ voucher\ benefits\ program|hustle\ voucher\-benefit|hustle\-voucher\ benefit|hustle\-voucher\-benefit|hustle\ voucher\-benefit\ program|hustle\ voucher\ benefits\ package|employee\ hustle\ voucher\ benefits|hustle\ voucher\ benefits\ included|hustle\-voucher\ benefits|hustle\ voucher\ benefits\ plan|hustle\ voucher\ benefits\ offered|includes\ hustle\ voucher\ benefits|free\ hustle\ voucher\ benefits|a\ hustle\ voucher\ benefit|the\ hustle\ voucher\ benefit|\(hustle\ voucher\ benefit\)|hustle\ voucher\ benefit\?|hustle\ voucher\ benefit:|hustle\ voucher\ benefits\ program\ provided|hustle–voucher\ benefit|a\ hustle\ voucher\ benefits|the\ hustle\ voucher\ benefits|free\ hustle\ voucher\ benefits\ program|includes\ hustle\ voucher\ benefit\ program|free\ hustle\ voucher\ benefit\ program|hustle\ voucher\ benefit\ available|hustle\ voucher\ benefits\ available|employee\ hustle\ voucher\ benefits\ program|our\ hustle\ voucher\ benefit|with\ hustle\ voucher\ benefit|hustle\ voucher–benefit|hustle\ voucher\ benefit\ for\ employees|hustle\ voucher\ benefits\ for\ employees|hustle\ voucher\ benefit\ for\ all\ employees|hustle\ voucher\ benefit\ for\ staff|hustle\ voucher\ benefits\ for\ staff|hustle\ voucher\ benefit\ for\ all\ staff|hustle\ voucher\ benefits\ for\ all\ staff|hustle—voucher\ benefit|hustle\ voucher—benefit|hustle—voucher\ benefits|hustle\ voucher—benefits|hustle–voucher\ benefits|hustle\ voucher–benefits|hustle\ voucher\-benefits|hustle\-voucher\-benefits|hustle\ voucher\-benefits\ program|hustle\-voucher\ benefits\ program|hustle\ voucher\ benefits\ for\ all\ employees|hustle\-voucher\ benefit\ program|hustle\-voucher\ benefit\ plan|hustle\-voucher\ benefits\ plan|hustle\ voucher\ benefit\ programs|hustle\ voucher\ benefits\ programs|hustle\ voucher\ benefits\-program|hustle–voucher\ benefit\ program|hustle—voucher\ benefit\ program|a\ hustle\ voucher\ benefit\ program|the\ hustle\ voucher\ benefit\ program|a\ hustle\ voucher\ benefits\ program|hustle–voucher–benefit|hustle–voucher–benefits|hustle—voucher—benefit|hustle\ voucher\ benefit\ for\ team|hustle\ voucher\ benefits\ for\ team|hustle\ voucher\ benefit\ for\ the\ team|hustle\ voucher\ benefits\ for\ the\ team|including\ hustle\ voucher\ benefit|including\ hustle\ voucher\ benefits|includes\ a\ hustle\ voucher\ benefit|includes\ the\ hustle\ voucher\ benefit|including\ a\ hustle\ voucher\ benefit|including\ the\ hustle\ voucher\ benefit|your\ hustle\ voucher\ benefit|hustle\ voucher\ benefit\ packages|hustle\ voucher\ benefit\ plans|hustle\ voucher\ benefits\ packages|hustle\ voucher\ benefits\ plans|hustle\ voucher\ benefit\ for\ everyone|hustle\ voucher\ benefits\ for\ everyone|hustle\ voucher\ benefit\ for\ members|hustle\ voucher\ benefit\ for\ workers|hustle—voucher—benefits|hustle\ voucher\ benefit\ for\ team\ members|hustle\ voucher\ benefits\ for\ team\ members|hustle\ voucher\ benefit\ for\ colleagues|hustle\ voucher\ benefits\ for\ colleagues|hustle\ voucher\ benefit\ for\ teammates|hustle\ voucher\ benefits\ for\ teammates|hustle\ voucher\ benefits\ for\ workers|hustle\ voucher\ benefit\ for\ all\ workers|hustle\ voucher\ benefit\ for\ personnel|hustle\ voucher\ benefits\ for\ personnel|hustle\ voucher\ benefits\ for\ all\ workers|hustle\ voucher\ benefit\ for\ all\ teammates|hustle\ voucher\ benefit\ for\ all\ personnel|hustle\ voucher\ benefits\ for\ all\ members|hustle\ voucher\ benefit\ for\ all\ members|hustle\ voucher\ benefit\ program\ for\ employees|hustle\ voucher\ benefits\ program\ for\ employees|hustle\ voucher\ benefit\ plan\ for\ staff|hustle\ voucher\ benefits\ plan\ for\ staff|hustle\ voucher\ benefit\ program\ for\ staff|hustle\ voucher\ benefit\ plan\ for\ employees|hustle\ voucher\ benefits\ program\ for\ staff|hustle\ voucher\ benefits\ plan\ for\ employees|hustle\ voucher\ benefit\ for\ our\ staff|hustle\ voucher\ benefits\ for\ our\ staff|hustle\ voucher\ benefit\ for\ our\ team|hustle\ voucher\ benefits\ for\ our\ team|hustle\ voucher\ benefit\ for\ our\ employees|employee\ hustle\ voucher\ benefit\ program|employee\ hustle\ voucher\ benefit\ plan|employees\ hustle\ voucher\ benefit\ program|staff\ hustle\ voucher\ benefit\ program|monthly\ hustle\ voucher\ benefit|monthly\ hustle\ voucher\ benefits|monthly\ hustle\ voucher\ benefit\ program|monthly\ hustle\ voucher\ benefits\ program|monthly\ hustle\ voucher\ benefit\ plan|monthly\ hustle\ voucher\ benefits\ plan|free\ hustle\ voucher\ benefit\ plan|free\ hustle\ voucher\ benefits\ plan|hustle\ voucher\ benefit\ plan\ provided|hustle\ voucher\ benefits\ plan\ provided|hustle\ voucher\ benefit\ package\ provided|our\ hustle\ voucher\ benefits|hustle\-voucher\ benefit\ for\ staff|hustle\-voucher\ benefits\ for\ staff|hustle\-voucher\ benefit\ for\ employees|hustle\-voucher\ benefit\ for\ team|hustle\-voucher\ benefit\ for\ all\ employees|hustle\-voucher\ benefit\ for\ all\ staff|hustle\ voucher\ benefit\ for\ contractors|hustle\ voucher\ benefits\ for\ contractors|hustle\ voucher\ benefit\ scheme|hustle\ voucher\ benefits\ scheme|a\ hustle\-voucher\-benefit|a\ hustle\-voucher\ benefit|a\ hustle\ voucher\-benefit|the\ hustle\-voucher\-benefit|the\ hustle\-voucher\ benefits|the\ hustle\ voucher\-benefits|the\ hustle\-voucher\-benefits|hustle\-voucher\ benefits\ programs|hustle\-voucher\-benefits\ programs|hustle\ voucher\-benefits\ programs|annual\ hustle\ voucher\ benefit|annual\ hustle\ voucher\ benefits|annual\ hustle\ voucher\ benefit\ program|annual\ hustle\ voucher\ benefit\ plan|hustle\ voucher\ benefit\ for\ interns|hustle\ voucher\ benefits\ for\ interns|hustle\ voucher\ benefit\ program\ for\ interns|generous\ hustle\ voucher\ benefit|generous\ hustle\ voucher\ benefits|hustle\ voucher\ benefit\ for\ you|hustle\ voucher\ benefits\ for\ you|with\ a\ hustle\ voucher\ benefit|with\ a\ hustle\ voucher\ benefits|hustle\ voucher\ benefit\ program\ for\ team|hustle\ voucher\ benefits\ program\ for\ team|hustle\ voucher\ benefit\ plan\ for\ team|hustle\ voucher\ benefits\ plan\ for\ team|hustle\ voucher\ benefit\ program\ for\ the\ team|hustle\ voucher\ benefit\ plan\ for\ the\ team|hustle\ voucher\ benefit\ program\ for\ our\ team|hustle\ voucher\ benefit\ plan\ for\ our\ team|hustle\ voucher\ benefit\ package\ for\ team|hustle\ voucher\ benefits\ package\ for\ team|hustle\ voucher\ benefit\ programs\ for\ team|hustle\ voucher\ benefit\ plans\ for\ team|hustle\ voucher\ benefit\ for\ new\ hires|hustle\ voucher\ benefits\ for\ new\ hires|hustle\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ hustle\ voucher\ benefit|quarterly\ hustle\ voucher\ benefits|quarterly\ hustle\ voucher\ benefit\ program|quarterly\ hustle\ voucher\ benefit\ plan|hustle\ vouchers\ benefit|hustle\ vouchers\ benefits|hustle\ voucher\ benefit\ monthly|hustle\ voucher\ benefits\ monthly|wellness\ hustle\ voucher\ benefit|hustle\ voucher\ benefit\.\.\.|hustle\ voucher\ benefit\ program\ for\ all\ employees|hustle\ voucher\ benefit\ plan\ for\ all\ staff|hustle\ voucher\ benefit\ package\ for\ employees|hustle\ voucher\ benefit\ program\ for\ contractors|hustle\ voucher\ benefit\ scheme\ for\ employees|hustle\ voucher\ benefit\ for\ all\ team\ members|hustle\ voucher\ benefit\ available\ for\ employees|hustle\ voucher\ benefit\ included\ for\ staff|hustle\ voucher\ benefit\ stipend|hustle\ voucher\ benefit\ of\ \$100|hustle\ voucher\ benefits\ program\ for\ all\ employees|hustle\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ hustle\ voucher\ benefit|free\ monthly\ hustle\ voucher\ benefits|monthly\ free\ hustle\ voucher\ benefit|free\ weekly\ hustle\ voucher\ benefit|free\ annual\ hustle\ voucher\ benefit|free\ quarterly\ hustle\ voucher\ benefit|weekly\ hustle\ voucher\ benefit|weekly\ hustle\ voucher\ benefits|daily\ hustle\ voucher\ benefit|daily\ hustle\ voucher\ benefits|generous\ hustle\ voucher\ benefit\ program|generous\ hustle\ voucher\ benefits\ program|generous\ hustle\ voucher\ benefit\ plan|generous\ hustle\ voucher\ benefit\ package|monthly\ hustle\ voucher\ benefit\ package|monthly\ hustle\ voucher\ benefits\ package|annual\ hustle\ voucher\ benefit\ package|quarterly\ hustle\ voucher\ benefit\ package|weekly\ hustle\ voucher\ benefit\ package|monthly\ hustle\ voucher\ stipend\ benefit|hustle\ voucher\ benefit\ entitlement|hustle\ voucher\ benefits\ entitlement|hustle\ voucher\ benefit\ offer|hustle\ voucher\ benefits\ offer|hustle\ voucher\ benefit\ perk|hustle\ voucher\ benefits\ perk|hustle\ voucher\ benefit\ available\ for\ staff|hustle\ voucher\ benefit\ \(included\)|hustle\ voucher\ benefits\ \(included\)|free\ hustle\ voucher\ benefit\ for\ staff|free\ hustle\ voucher\ benefits\ for\ staff|free\ hustle\ voucher\ benefit\ for\ employees|free\ hustle\ voucher\ benefits\ for\ employees|free\ hustle\ voucher\ benefit\ for\ team|free\ hustle\ voucher\ benefit\ for\ all\ staff|free\ hustle\ voucher\ benefit\ for\ our\ staff|free\ hustle\ voucher\ benefit\ for\ our\ team|our\ hustle\ voucher\ benefit\ program|our\ hustle\ voucher\ benefits\ program|our\ hustle\ voucher\ benefit\ plan|our\ hustle\ voucher\ benefits\ plan|our\ hustle\ voucher\ benefit\ package|our\ hustle\ voucher\ benefits\ package|your\ hustle\ voucher\ benefit\ program|your\ hustle\ voucher\ benefit\ plan|hustle\ voucher\ benefit\ for\ remote\ staff|hustle\ voucher\ benefits\ for\ remote\ staff|hustle\ voucher\ benefit\ for\ remote\ employees|hustle\ voucher\ benefits\ for\ remote\ employees|hustle\ voucher\ benefit\ for\ remote\ team|hustle\ voucher\ benefit\ for\ remote\ workers|hustle\ voucher\ benefit\ for\ remote\ team\ members|remote\ hustle\ voucher\ benefit|remote\ hustle\ voucher\ benefits|remote\ hustle\ voucher\ benefit\ program|hustle\ voucher\ benefit\ for\ hybrid\ staff|hustle\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ hustle\ voucher\ benefit|hustle\ voucher\ benefit\ for\ on\-site\ staff|staff\ hustle\ voucher\ benefit|staff\ hustle\ voucher\ benefits|hustle\ voucher\ benefit\ schemes|hustle\ voucher\ benefits\ schemes|hustle\ voucher\ benefit\ of\ \$50|hustle\ voucher\ benefits\ of\ \$50|hustle\ voucher\ benefit\ of\ \$25|hustle\ voucher\ benefit\ of\ \$200|monthly\ free\ hustle\ voucher\ benefits|free\ monthly\ hustle\ voucher\ benefit\ program|with\ hustle\ voucher\ benefits|with\ the\ hustle\ voucher\ benefit|with\ the\ hustle\ voucher\ benefits|our\ hustle\ voucher\ benefit\ for\ staff|our\ hustle\ voucher\ benefits\ for\ staff|our\ hustle\ voucher\ benefit\ for\ employees|our\ hustle\ voucher\ benefit\ for\ team|your\ hustle\ voucher\ benefit\ for\ staff|hustle\ voucher\ benefits\ provided|hustle\ voucher\ benefit\ provided\ for\ staff|weekly\ hustle\ voucher\ benefit\ program|weekly\ hustle\ voucher\ benefits\ program|weekly\ hustle\ voucher\ benefit\ plan|daily\ hustle\ voucher\ benefit\ program|hustle\ voucher\ benefit\ for\ part\-timers|hustle\ voucher\ benefits\ for\ part\-timers|hustle\ voucher\ benefit\ for\ part\-time\ staff|hustle\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ hustle\ voucher\ benefit|complimentary\ hustle\ voucher\ benefits|hustle\ voucher\ benefit\ for\ vendors|hustle\ voucher\ benefits\ for\ vendors|hustle\ voucher\ benefit\ onsite|hustle\ voucher\ benefits\ onsite|hustle\ voucher\ benefit\ on\-site|hustle\ voucher\ benefit\ for\ seasonal\ staff|hustle\ voucher\ benefits\ for\ seasonal\ staff|hustle\ voucher\ benefit\ for\ temporary\ staff|hustle\ voucher\ benefits\ for\ temporary\ staff|hustle\ voucher\ benefit\ for\ contract\ staff|hustle\ voucher\ benefits\ for\ contract\ staff|hustle\ voucher\ benefits\ for\ on\-site\ staff|hustle\ voucher\ benefits\ for\ on\-site\ employees|hustle\ voucher\ benefits\ for\ hybrid\ staff|hustle\ voucher\ benefits\ for\ hybrid\ employees|hustle\ voucher\ benefit\ for\ hybrid\ team|hustle\ voucher\ benefits\ for\ hybrid\ team|hustle\ voucher\ benefits\ for\ remote\ workers|hustle\ voucher\ benefit\ for\ on\-site\ team|hustle\ voucher\ benefits\ for\ on\-site\ team|hustle\ voucher\ benefit\ for\ on\-site\ workers|hustle\ voucher\ benefits\ for\ on\-site\ workers|hustle\ voucher\ benefit\ included\ for\ everyone|hustle\ voucher\ benefits\ included\ for\ everyone|hustle\ voucher\ benefit\ \(free\)|hustle\ voucher\ benefits\ \(free\)|hustle\ voucher\ benefit\ for\ seasonal\ employees|hustle\ voucher\ benefit\ for\ temporary\ employees|seasonal\ hustle\ voucher\ benefit|temporary\ hustle\ voucher\ benefit|hustle\ voucher\ benefit\ for\ seasonal\ workers|hustle\ voucher\ benefits\ for\ seasonal\ workers|hustle\ voucher\ benefit\ for\ contract\ workers|hustle\ voucher\ benefits\ for\ contract\ workers|hustle\ voucher\ benefit\ for\ hybrid\ workers|hustle\ voucher\ benefits\ for\ hybrid\ workers|hustle\ voucher\ benefit\ options|hustle\ voucher\ benefits\ options|hustle\ voucher\ benefit\ option|hustle\ voucher\ benefit\ for\ volunteers|hustle\ voucher\ benefits\ for\ volunteers|hustle\ voucher\ benefits\?|hustle\ voucher\ benefits:|hustle\ voucher\ benefits\.|hustle\ voucher\ benefits!|hustle\ voucher\ benefits\)|hustle\ voucher\ benefit\ included\ for\ all|employees\ hustle\ voucher\ benefit|employees\ hustle\ voucher\ benefits|a\ hustle\ voucher\ benefit\ for\ employees|a\ hustle\ voucher\ benefit\ for\ staff|the\ hustle\ voucher\ benefit\ for\ employees|the\ hustle\ voucher\ benefit\ for\ staff|hustle\ voucher\ benefit\ for\ the\ whole\ team|hustle\ voucher\ benefits\ for\ the\ whole\ team|hustle\ voucher\ benefit\ for\ everybody|hustle\ voucher\ benefits\ for\ everybody|paid\ hustle\ voucher\ benefit|paid\ hustle\ voucher\ benefits|hustle\ voucher\ benefit\ reimbursement|hustle\ voucher\ benefits\ reimbursement|hustle\ voucher\ benefit\ for\ new\ staff|hustle\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ hustle\ voucher\ benefit|includes\ generous\ hustle\ voucher\ benefit|hustle\ voucher\ benefit\ for\ new\ employees|hustle\ voucher\ benefits\ for\ new\ employees|hustle\ voucher\ benefit\ for\ all|hustle\ voucher\ benefits\ for\ all|hustle\ voucher\ benefit\ for\ the\ staff|hustle\ voucher\ benefits\ for\ the\ staff|hustle\ voucher\ benefit\ for\ the\ employees|hustle\ voucher\ benefits\ for\ the\ employees|hustle\ voucher\ benefit\ for\ people|hustle\ voucher\ benefits\ for\ people|hustle\ voucher\ benefit\ for\ the\ office|hustle\ voucher\ benefits\ for\ the\ office|offers\ hustle\ voucher\ benefit|offers\ hustle\ voucher\ benefits|hustle\ voucher\ benefit\ at\ no\ cost|hustle\ voucher\ benefits\ at\ no\ cost|hustle\ voucher\ benefit\ annually|hustle\ voucher\ benefits\ annually|hustle\ voucher\ benefit\ yearly|hustle\ voucher\ benefits\ yearly|hustle\ voucher\ benefit\ for\ staff\ members|hustle\ voucher\ benefits\ for\ staff\ members|hustle\ voucher\ benefit\ of\ \$75|hustle\ voucher\ benefit\ of\ \$150|hustle\ voucher\ benefit\ of\ \$1000|yearly\ hustle\ voucher\ benefit|yearly\ hustle\ voucher\ benefits|we\ offer\ a\ hustle\ voucher\ benefit|we\ offer\ hustle\ voucher\ benefit|hustle\ voucher\ benefit\ applies|hustle\ voucher\ benefits\ apply|hustle\ voucher\ benefit\ eligibility|hustle\ voucher\ benefits\ eligibility|hustle\ voucher\ benefit\ for\ freelancers|hustle\ voucher\ benefits\ for\ freelancers|hustle\ voucher\ benefit\ for\ gig\ workers|hustle\ voucher\ benefit\ for\ shift\ workers|hustle\ voucher\ benefit\ for\ night\ staff|hustle\ voucher\ benefit\ for\ weekend\ staff|hustle\ voucher\ benefit\ for\ hourly\ staff|hustle\ voucher\ benefit\ for\ managers|hustle\ voucher\ benefit\ for\ directors|hustle\ voucher\ benefit\ for\ drivers|hustle\ voucher\ benefit\ for\ nurses|hustle\ voucher\ benefit\ for\ trainees|hustle\ voucher\ benefit\ for\ part\-time\ workers|hustle\ voucher\ benefits\ for\ part\-time\ workers|hustle\ voucher\ benefit\ for\ full\-time\ workers|hustle\ voucher\ benefits\ for\ full\-time\ workers|hustle\ voucher\ benefit\ for\ our\ contractors|hustle\ voucher\ benefits\ for\ our\ contractors|hustle\ voucher\ benefit\ of\ \$250|hustle\ voucher\ benefit\ of\ \$300|hustle\ voucher\ benefit\ worth\ \$100|hustle\ voucher\ benefit\ worth\ \$500|hustle\ voucher\ benefit\ up\ to\ \$100|hustle\ voucher\ benefits\ up\ to\ \$100|hustle\ voucher\ benefit\ \(monthly\)|hustle\ voucher\ benefits\ \(monthly\)|hustle\ voucher\ benefit\ \(remote\)|hustle\ voucher\ benefit\ \(for\ employees\)|hustle\ voucher\ benefit\ subsidy|hustle\ voucher\ benefit\ discount|hustle\ voucher\ benefit\ voucher|subsidized\ hustle\ voucher\ benefit|subsidized\ hustle\ voucher\ benefits|company\ hustle\ voucher\ benefit|company\ hustle\ voucher\ benefits|hustle\ voucher\ benefit\ –\ program|hustle\ voucher\ benefit\ –\ included|hustle\ voucher\ benefit!!|hustle\ voucher\ benefits!!|hustle\ voucher\ benefit!\?|hustle\ voucher\ benefit\ for\ students|hustle\ voucher\ benefits\ for\ students|hustle\ voucher\ benefit\ for\ learners|hustle\ voucher\ benefits\ for\ learners|hustle\ voucher\ benefit\ for\ pupils|hustle\ voucher\ benefit\ for\ teachers|hustle\ voucher\ benefit\ for\ parents|hustle\ voucher\ benefit\ for\ graduates|hustle\ voucher\ benefit\ for\ alumni|hustle\ voucher\ benefit\ for\ a\ student|student\ hustle\ voucher\ benefit|student\ hustle\ voucher\ benefits|hustle\ voucher\ benefit\ credit|hustle\ voucher\ benefits\ credit|hustle\ voucher\ benefit\ credits|hustle\ voucher\ benefit\ worth\ \$250|hustle\ voucher\ benefits\ worth\ \$250|hustle\ voucher\ benefit\ worth\ \$50|hustle\ voucher\ benefit\ worth\ \$200|hustle\ voucher\ benefit\ worth\ \$75|hustle\ voucher\ benefit\ worth\ \$150|hustle\ voucher\ benefit\ of\ \$500|hustle\ voucher\ benefits\ of\ \$500|hustle\ voucher\ benefit\ up\ to\ \$250|hustle\ voucher\ benefits\ up\ to\ \$250|hustle\ voucher\ benefit\ allowance|hustle\ voucher\ benefits\ allowance|hustle\ voucher\ benefit\ cashback|hustle\ voucher\ benefit\ rebate|hustle\ voucher\ benefit\ refund|hustle\ voucher\ benefit\-programs|hustle\ voucher\ benefits\-programs|hustle\ voucher\ benefit\-plans|hustle\ voucher\ benefit\-packages|hustle\ voucher\ benefit–program|hustle\ voucher\ benefit–programs|hustle\ voucher\ benefit–plan|hustle\ voucher\ benefit–plans|hustle\ voucher\ benefit–package|hustle\ voucher\ benefit–packages|hustle\ voucher\ benefits–program|hustle\ voucher\ benefits–programs|hustle\ voucher\ benefit—program|hustle\ voucher\ benefit—programs|hustle\ voucher\ benefit—plan|hustle\ voucher\ benefit—package|hustle\ voucher\ benefit\ \(staff\)|hustle\ voucher\ benefits\ \(staff\)|hustle\ voucher\ benefit\ \(employees\)|hustle\ voucher\ benefit\ \(team\)|hustle\ voucher\ benefit\ \(all\ staff\)|hustle\ voucher\ benefit\ \(everyone\)|hustle\ voucher\ benefit\ \(for\ staff\)|no\ hustle\ voucher\ benefit|no\ hustle\ voucher\ benefits|hustle\ voucher\ benefit\ policy|hustle\ voucher\ benefits\ policy|hustle\ voucher\ benefit\ policies|hustle\ voucher\ benefits–plan|hustle\ voucher\ benefits–plans|hustle\ voucher\ benefits–package|hustle\ voucher\ benefits–packages|hustle\ voucher\ benefits—program|hustle\ voucher\ benefits—programs|hustle\ voucher\ benefits—plan|hustle\ voucher\ benefits—plans|hustle\ voucher\ benefits—package|hustle\ voucher\ benefits—packages|hustle\ voucher\ benefit—plans|hustle\ voucher\ benefit—packages|hustle\ voucher\ benefit\-perk|hustle\ voucher\ benefit\-perks|hustle\ voucher\ benefits\-perk|hustle\ voucher\ benefit\-scheme|hustle\ voucher\ benefit\-schemes|hustle\ voucher\ benefit\-option|hustle\ voucher\ benefit\-options|hustle\ voucher\ benefit\-policy|hustle\ voucher\ benefit\-policies|hustle\ voucher\ benefit\-entitlement|hustle\ voucher\ benefit\-reimbursement|hustle\ voucher\ benefit\-stipend|hustle\ voucher\ benefit\-allowance|a\ hustle\ voucher\ benefit\ plan|a\ hustle\ voucher\ benefit\ plans|a\ hustle\ voucher\ benefit\ package|a\ hustle\ voucher\ benefit\ packages|a\ hustle\ voucher\ benefits\ plan|a\ hustle\ voucher\ benefits\ package|a\ hustle\ voucher\ benefit\ perk|a\ hustle\ voucher\ benefit\ scheme|a\ hustle\ voucher\ benefit\ policy|the\ hustle\ voucher\ benefit\ plan|the\ hustle\ voucher\ benefit\ package|the\ hustle\ voucher\ benefits\ plan|the\ hustle\ voucher\ benefits\ package|the\ hustle\ voucher\ benefit\ perk|the\ hustle\ voucher\ benefit\ scheme|hustle\ voucher\ benefit\ today|hustle\ voucher\ benefits\ today|hustle\ voucher\ benefit\ now|hustle\ voucher\ benefits\ now|hustle\ voucher\ benefit\ plan\ today|hustle\ voucher\ benefit\ program\ today|hustle\ voucher\ benefit\ of\ \$400|hustle\ voucher\ benefits\ of\ \$400|hustle\ voucher\ benefit\ worth\ \$400|hustle\ voucher\ benefits\ worth\ \$400|hustle\ voucher\ benefit\ up\ to\ \$400|hustle\ voucher\ benefits\ up\ to\ \$400|hustle\ voucher\ benefit\ of\ \$600|hustle\ voucher\ benefits\ of\ \$600|hustle\ voucher\ benefit\ worth\ \$600|hustle\ voucher\ benefits\ worth\ \$600|hustle\ voucher\ benefit\ up\ to\ \$600|hustle\ voucher\ benefits\ up\ to\ \$600|hustle\ voucher\ benefit\ of\ \$800|hustle\ voucher\ benefits\ of\ \$800|hustle\ voucher\ benefit\ worth\ \$800|hustle\ voucher\ benefits\ worth\ \$800|hustle\ voucher\ benefit\ up\ to\ \$800|hustle\ voucher\ benefits\ up\ to\ \$800|hustle\ voucher\ benefit\ for\ dads|hustle\ voucher\ benefits\ for\ dads|hustle\ voucher\ benefit\ for\ fathers|hustle\ voucher\ benefits\ for\ fathers|hustle\ voucher\ benefits\ for\ parents|hustle\ voucher\ benefit\ for\ crew|hustle\ voucher\ benefits\ for\ crew|hustle\ voucher\ benefit\ for\ aides|hustle\ voucher\ benefits\ for\ aides|hustle\ voucher\ benefit\ for\ temps|hustle\ voucher\ benefits\ for\ temps|hustle\ voucher\ benefit\ for\ helpers|hustle\ voucher\ benefits\ for\ helpers|hustle\ voucher\ benefit\ for\ apprentices|hustle\ voucher\ benefits\ for\ apprentices|hustle\ voucher\ benefit\ for\ applicants|hustle\ voucher\ benefits\ for\ applicants|hustle\ voucher\ benefit\ for\ candidates|hustle\ voucher\ benefits\ for\ candidates|hustle\ voucher\ benefit\ for\ executives|hustle\ voucher\ benefits\ for\ executives|hustle\ voucher\ benefit\ bonus|hustle\ voucher\ benefits\ bonus|hustle\ voucher\ benefit\ grant|hustle\ voucher\ benefits\ grant|hustle\ voucher\ benefit\ points|hustle\ voucher\ benefits\ points|hustle\ voucher\ benefit\ reward|hustle\ voucher\ benefits\ reward|hustle\ voucher\ benefit\ coverage|hustle\ voucher\ benefits\ coverage|hustle\ voucher\ benefit\ fund|hustle\ voucher\ benefits\ fund|hustle\ voucher\ benefit\ support|hustle\ voucher\ benefits\ support|additional\ hustle\ voucher\ benefit|additional\ hustle\ voucher\ benefits|extra\ hustle\ voucher\ benefit|extra\ hustle\ voucher\ benefits|hustle\ voucher\ benefit\ \$400|hustle\ voucher\ benefits\ \$400|hustle\ voucher\ benefit\ \$600|hustle\ voucher\ benefits\ \$600|hustle\ voucher\ benefit\ \$800|hustle\ voucher\ benefits\ \$800|hustle\ voucher\ benefit\ \$900|hustle\ voucher\ benefits\ \$900|hustle\ voucher\ benefit\ of\ \$900|hustle\ voucher\ benefits\ of\ \$900|hustle\ voucher\ benefit\ worth\ \$900|hustle\ voucher\ benefits\ worth\ \$900|hustle\ voucher\ benefit\ up\ to\ \$900|hustle\ voucher\ benefits\ up\ to\ \$900|hustle\ voucher\ benefit\ for\ moms|hustle\ voucher\ benefits\ for\ moms|hustle\ voucher\ benefit\ for\ mothers|hustle\ voucher\ benefits\ for\ mothers|hustle\ voucher\ benefit\ for\ kids|hustle\ voucher\ benefits\ for\ kids|hustle\ voucher\ benefit\ for\ children|hustle\ voucher\ benefits\ for\ children|hustle\ voucher\ benefit\ for\ seniors|hustle\ voucher\ benefits\ for\ seniors|hustle\ voucher\ benefit\ for\ retirees|hustle\ voucher\ benefits\ for\ retirees|hustle\ voucher\ benefit\ for\ veterans|hustle\ voucher\ benefits\ for\ veterans|hustle\ voucher\ benefit\ for\ spouses|hustle\ voucher\ benefits\ for\ spouses|hustle\ voucher\ benefit\ for\ partners|hustle\ voucher\ benefits\ for\ partners|hustle\ voucher\ benefit\ for\ families|hustle\ voucher\ benefits\ for\ families|hustle\ voucher\ benefit\ for\ dependents|hustle\ voucher\ benefits\ for\ dependents|hustle\ voucher\ benefit\ card|hustle\ voucher\ benefits\ card|hustle\ voucher\ benefit\ pass|hustle\ voucher\ benefits\ pass|hustle\ voucher\ benefit\ access|hustle\ voucher\ benefits\ access|hustle\ voucher\ benefit\ entry|hustle\ voucher\ benefits\ entry|hustle\ voucher\ benefit\ \$1000|hustle\ voucher\ benefits\ \$1000|hustle\ voucher\ benefit\ worth\ \$1000|hustle\ voucher\ benefits\ worth\ \$1000|hustle\ voucher\ benefit\ up\ to\ \$1000|hustle\ voucher\ benefits\ up\ to\ \$1000|hustle\ voucher\ benefit\ \$125|hustle\ voucher\ benefits\ \$125|hustle\ voucher\ benefit\ \$175|hustle\ voucher\ benefits\ \$175|hustle\ voucher\ benefit\ for\ grandparents|hustle\ voucher\ benefits\ for\ grandparents|hustle\ voucher\ benefit\ for\ toddlers|hustle\ voucher\ benefits\ for\ toddlers|hustle\ voucher\ benefit\ for\ infants|hustle\ voucher\ benefits\ for\ infants|hustle\ voucher\ benefit\ for\ babies|hustle\ voucher\ benefits\ for\ babies|hustle\ voucher\ benefit\ for\ teens|hustle\ voucher\ benefits\ for\ teens|hustle\ voucher\ benefit\ for\ teenagers|hustle\ voucher\ benefits\ for\ teenagers|hustle\ voucher\ benefit\ for\ adults|hustle\ voucher\ benefits\ for\ adults|hustle\ voucher\ benefit\ for\ women|hustle\ voucher\ benefits\ for\ women|hustle\ voucher\ benefit\ for\ men|hustle\ voucher\ benefits\ for\ men|hustle\ voucher\ benefit\ for\ girls|hustle\ voucher\ benefits\ for\ girls|hustle\ voucher\ benefit\ for\ boys|hustle\ voucher\ benefits\ for\ boys|hustle\ voucher\ benefit\ ticket|hustle\ voucher\ benefits\ ticket|hustle\ voucher\ benefits\ voucher|hustle\ voucher\ benefit\ membership|hustle\ voucher\ benefits\ membership|hustle\ voucher\ benefit\ subscription|hustle\ voucher\ benefits\ subscription|hustle\ voucher\ benefit\ \$1500|hustle\ voucher\ benefits\ \$1500|hustle\ voucher\ benefit\ worth\ \$1500|hustle\ voucher\ benefits\ worth\ \$1500|hustle\ voucher\ benefit\ up\ to\ \$1500|hustle\ voucher\ benefits\ up\ to\ \$1500|hustle\ voucher\ benefit\ \$225|hustle\ voucher\ benefits\ \$225|hustle\ voucher\ benefit\ \$275|hustle\ voucher\ benefits\ \$275|hustle\ voucher\ benefit\ is\ included|hustle\ voucher\ benefits\ are\ included|hustle\ voucher\ benefit\ is\ provided|hustle\ voucher\ benefits\ are\ provided|hustle\ voucher\ benefit\ \-\ included|hustle\ voucher\ benefits\ \-\ included|hustle\ voucher\ benefit\ \-\ provided|hustle\ voucher\ benefits\ \-\ provided|a\ monthly\ hustle\ voucher\ benefit|a\ monthly\ hustle\ voucher\ benefits|the\ monthly\ hustle\ voucher\ benefit|hustle\ voucher\ benefit\ per\ month|hustle\ voucher\ benefits\ per\ month|hustle\ voucher\ benefit\ per\ year|hustle\ voucher\ benefits\ per\ year|hustle\ voucher\ benefit\ \(worth\ \$100\)|hustle\ voucher\ benefits\ \(worth\ \$100\)|hustle\ voucher\ benefit\ \&\ more|hustle\ voucher\ benefits\ \&\ more|hustle\ voucher\ benefit\ from\ day\ one|hustle\ voucher\ benefits\ from\ day\ one|hustle\ voucher\ benefit\ for\ every\ employee|hustle\ voucher\ benefits\ for\ every\ employee|hustle\ voucher\ benefit\ for\ each\ employee|hustle\ voucher\ benefits\ for\ each\ employee|hustle\ voucher\ benefit\ for\ every\ worker|hustle\ voucher\ benefits\ for\ every\ worker|hustle\ voucher\ benefit\ for\ each\ worker|hustle\ voucher\ benefits\ for\ each\ worker|hustle\ voucher\ benefit\ for\ employee|hustle\ voucher\ benefits\ for\ employee|hustle\ voucher\ benefit\ for\ worker|hustle\ voucher\ benefits\ for\ worker|hustle\ voucher\ benefit\ for\ all\ the\ staff|hustle\ voucher\ benefits\ for\ all\ the\ staff|hustle\ voucher\ benefit\ for\ all\ the\ employees|hustle\ voucher\ benefits\ for\ all\ the\ employees|hustle\ voucher\ benefit\ perks|hustle\ voucher\ benefits\ perks|hustle\ voucher\ benefit\ weekly|hustle\ voucher\ benefits\ weekly|hustle\ voucher\ benefit\ \$700|hustle\ voucher\ benefits\ \$700|hustle\ voucher\ benefit\ \$500|hustle\ voucher\ benefits\ \$500|hustle\ voucher\ benefit\ worth\ \$950|hustle\ voucher\ benefits\ worth\ \$950|hustle\ voucher\ benefit\ worth\ \$700|hustle\ voucher\ benefits\ worth\ \$700|hustle\ voucher\ benefit\ up\ to\ \$700|hustle\ voucher\ benefits\ up\ to\ \$700|hustle\ voucher\ benefit\ for\ sons|hustle\ voucher\ benefits\ for\ sons|hustle\ voucher\ benefit\ for\ daughters|hustle\ voucher\ benefits\ for\ daughters|hustle\ voucher\ benefit\ for\ siblings|hustle\ voucher\ benefits\ for\ siblings|hustle\ voucher\ benefit\ for\ brothers|hustle\ voucher\ benefits\ for\ brothers|hustle\ voucher\ benefit\ for\ sisters|hustle\ voucher\ benefits\ for\ sisters|hustle\ voucher\ benefit\ for\ husbands|hustle\ voucher\ benefits\ for\ husbands|hustle\ voucher\ benefit\ for\ wives|hustle\ voucher\ benefits\ for\ wives|hustle\ voucher\ benefit\ for\ grandchildren|hustle\ voucher\ benefits\ for\ grandchildren|hustle\ voucher\ benefit\ for\ nieces|hustle\ voucher\ benefits\ for\ nieces|hustle\ voucher\ benefit\ for\ nephews|hustle\ voucher\ benefits\ for\ nephews|hustle\ voucher\ benefit\ for\ uncles|hustle\ voucher\ benefits\ for\ uncles|hustle\ voucher\ benefit\ for\ aunts|hustle\ voucher\ benefits\ for\ aunts|hustle\ voucher\ benefit\ for\ cousins|hustle\ voucher\ benefits\ for\ cousins|hustle\ voucher\ benefit\ wallet|hustle\ voucher\ benefits\ wallet|hustle\ voucher\ benefit\ gift|hustle\ voucher\ benefits\ gift|hustle\ voucher\ benefit\ coupon|hustle\ voucher\ benefits\ coupon|hustle\ voucher\ benefit\ deal|hustle\ voucher\ benefits\ deal|hustle\ voucher\ benefit\ credit\ card|hustle\ voucher\ benefits\ credit\ card|hustle\ voucher\ benefit\ gift\ card|hustle\ voucher\ benefits\ gift\ card|hustle\ voucher\ benefit\ \$2000|hustle\ voucher\ benefits\ \$2000|hustle\ voucher\ benefit\ worth\ \$2000|hustle\ voucher\ benefits\ worth\ \$2000|hustle\ voucher\ benefit\ up\ to\ \$2000|hustle\ voucher\ benefits\ up\ to\ \$2000|hustle\ voucher\ benefit\ \$325|hustle\ voucher\ benefits\ \$325|hustle\ voucher\ benefit\ \$375|hustle\ voucher\ benefits\ \$375|hustle\ voucher\ benefit…|hustle\ voucher\ benefits…|hustle\ voucher\ benefit\ …|hustle\ voucher\ benefits\ …|hustle\ voucher\ benefit\-|hustle\ voucher\ benefits\-|hustle\ voucher\ benefit\ \-|hustle\ voucher\ benefits\ \-|hustle\ voucher\ benefit–|hustle\ voucher\ benefits–|hustle\ voucher\ benefit—|hustle\ voucher\ benefits—|hustle\ voucher\ benefit\ wallet\ for\ employees|hustle\ voucher\ benefits\ wallet\ for\ employees|hustle\ voucher\ benefit\ wallet\ for\ staff|hustle\ voucher\ benefits\ wallet\ for\ staff|hustle\ voucher\ benefit\ for\ in\-laws|hustle\ voucher\ benefits\ for\ in\-laws|hustle\ voucher\ benefit\ for\ stepchildren|hustle\ voucher\ benefits\ for\ stepchildren|hustle\ voucher\ benefit\ for\ stepkids|hustle\ voucher\ benefits\ for\ stepkids|hustle\ voucher\ benefit\ for\ foster\ children|hustle\ voucher\ benefits\ for\ foster\ children|hustle\ voucher\ benefit\ for\ adopted\ children|hustle\ voucher\ benefits\ for\ adopted\ children|hustle\ voucher\ benefit\ for\ godchildren|hustle\ voucher\ benefits\ for\ godchildren|hustle\ voucher\ benefit\ for\ grandsons|hustle\ voucher\ benefits\ for\ grandsons|hustle\ voucher\ benefit\ for\ granddaughters|hustle\ voucher\ benefits\ for\ granddaughters|hustle\ voucher\ benefit\ for\ great\-grandchildren|hustle\ voucher\ benefits\ for\ great\-grandchildren|hustle\ voucher\ benefit\ for\ parents\-in\-law|hustle\ voucher\ benefits\ for\ parents\-in\-law|hustle\ voucher\ benefit\ for\ mothers\-in\-law|hustle\ voucher\ benefits\ for\ mothers\-in\-law|hustle\ voucher\ benefit\ for\ fathers\-in\-law|hustle\ voucher\ benefits\ for\ fathers\-in\-law|hustle\ voucher\ benefit\ for\ sisters\-in\-law|hustle\ voucher\ benefits\ for\ sisters\-in\-law|hustle\ voucher\ benefit\ for\ brothers\-in\-law|hustle\ voucher\ benefits\ for\ brothers\-in\-law|hustle\ voucher\ benefit\ check|hustle\ voucher\ benefits\ check|hustle\ voucher\ benefit\ payout|hustle\ voucher\ benefits\ payout|hustle\ voucher\ benefit\ app|hustle\ voucher\ benefits\ app|hustle\ voucher\ benefit\ portal|hustle\ voucher\ benefits\ portal|hustle\ voucher\ benefit\ account|hustle\ voucher\ benefits\ account|hustle\ voucher\ benefit\ balance|hustle\ voucher\ benefits\ balance|hustle\ voucher\ benefit\ \$2500|hustle\ voucher\ benefits\ \$2500|hustle\ voucher\ benefit\ worth\ \$2500|hustle\ voucher\ benefits\ worth\ \$2500|hustle\ voucher\ benefit\ up\ to\ \$2500|hustle\ voucher\ benefits\ up\ to\ \$2500|hustle\ voucher\ benefit\ \$100|hustle\ voucher\ benefits\ \$100|hustle\ voucher\ benefit\ \$425|hustle\ voucher\ benefits\ \$425|hustle\ voucher\ benefit\ \$475|hustle\ voucher\ benefits\ \$475|hustle\ voucher\ benefit\ each\ month|hustle\ voucher\ benefits\ each\ month|hustle\ voucher\ benefit\ every\ month|hustle\ voucher\ benefits\ every\ month|hustle\ voucher\ benefit\ each\ year|hustle\ voucher\ benefits\ each\ year|hustle\ voucher\ benefit\ every\ year|hustle\ voucher\ benefits\ every\ year|hustle\ voucher\ benefit\ each\ week|hustle\ voucher\ benefits\ each\ week|hustle\ voucher\ benefit\ every\ week|hustle\ voucher\ benefits\ every\ week|hustle\ voucher\ benefit\ each\ day|hustle\ voucher\ benefits\ each\ day|hustle\ voucher\ benefit\ every\ day|hustle\ voucher\ benefits\ every\ day|hustle\ voucher\ benefit\ per\ week|hustle\ voucher\ benefits\ per\ week|hustle\ voucher\ benefit\ per\ day|hustle\ voucher\ benefits\ per\ day|hustle\ voucher\ benefit;|hustle\ voucher\ benefits;|hustle\ voucher\ benefit,|hustle\ voucher\ benefits,|hustle\ voucher\ benefit\ check\ for\ employees|hustle\ voucher\ benefits\ check\ for\ employees|hustle\ voucher\ benefit\ account\ for\ staff|hustle\ voucher\ benefits\ account\ for\ staff|free\ hustle\ voucher\ benefits\ for\ all\ staff|free\ hustle\ voucher\ benefit\ for\ all\ employees|free\ hustle\ voucher\ benefits\ for\ all\ employees|free\ hustle\ voucher\ benefits\ for\ team|free\ hustle\ voucher\ benefit\ for\ volunteers|free\ hustle\ voucher\ benefits\ for\ volunteers|free\ hustle\ voucher\ benefit\ for\ workers|free\ hustle\ voucher\ benefits\ for\ workers|free\ hustle\ voucher\ benefit\ for\ everyone|free\ hustle\ voucher\ benefits\ for\ everyone|free\ hustle\ voucher\ benefit\ for\ team\ members|free\ hustle\ voucher\ benefits\ for\ team\ members|free\ hustle\ voucher\ benefit\ for\ colleagues|free\ hustle\ voucher\ benefits\ for\ colleagues|includes\ hustle\ voucher\ benefit\ for\ staff|includes\ hustle\ voucher\ benefits\ for\ staff|includes\ hustle\ voucher\ benefit\ for\ employees|includes\ hustle\ voucher\ benefits\ for\ employees|includes\ hustle\ voucher\ benefit\ for\ all\ staff|includes\ hustle\ voucher\ benefits\ for\ all\ staff|includes\ hustle\ voucher\ benefit\ for\ all\ employees|includes\ hustle\ voucher\ benefits\ for\ all\ employees|includes\ hustle\ voucher\ benefit\ for\ team|includes\ hustle\ voucher\ benefits\ for\ team|includes\ hustle\ voucher\ benefit\ for\ volunteers|includes\ hustle\ voucher\ benefits\ for\ volunteers|includes\ hustle\ voucher\ benefit\ for\ workers|includes\ hustle\ voucher\ benefits\ for\ workers|includes\ hustle\ voucher\ benefit\ for\ everyone|includes\ hustle\ voucher\ benefits\ for\ everyone|includes\ hustle\ voucher\ benefit\ for\ team\ members|includes\ hustle\ voucher\ benefits\ for\ team\ members|includes\ hustle\ voucher\ benefit\ for\ colleagues|includes\ hustle\ voucher\ benefits\ for\ colleagues|with\ hustle\ voucher\ benefit\ for\ staff|with\ hustle\ voucher\ benefits\ for\ staff|with\ hustle\ voucher\ benefit\ for\ employees|with\ hustle\ voucher\ benefits\ for\ employees|with\ hustle\ voucher\ benefit\ for\ all\ staff|with\ hustle\ voucher\ benefits\ for\ all\ staff|with\ hustle\ voucher\ benefit\ for\ all\ employees|with\ hustle\ voucher\ benefits\ for\ all\ employees|with\ hustle\ voucher\ benefit\ for\ team|with\ hustle\ voucher\ benefits\ for\ team|with\ hustle\ voucher\ benefit\ for\ volunteers|with\ hustle\ voucher\ benefits\ for\ volunteers|with\ hustle\ voucher\ benefit\ for\ workers|with\ hustle\ voucher\ benefits\ for\ workers|with\ hustle\ voucher\ benefit\ for\ everyone|with\ hustle\ voucher\ benefits\ for\ everyone|with\ hustle\ voucher\ benefit\ for\ team\ members|with\ hustle\ voucher\ benefits\ for\ team\ members|with\ hustle\ voucher\ benefit\ for\ colleagues|with\ hustle\ voucher\ benefits\ for\ colleagues|our\ hustle\ voucher\ benefits\ for\ employees|our\ hustle\ voucher\ benefit\ for\ all\ staff|our\ hustle\ voucher\ benefits\ for\ all\ staff|our\ hustle\ voucher\ benefit\ for\ all\ employees|our\ hustle\ voucher\ benefits\ for\ all\ employees|our\ hustle\ voucher\ benefits\ for\ team|our\ hustle\ voucher\ benefit\ for\ volunteers|our\ hustle\ voucher\ benefits\ for\ volunteers|our\ hustle\ voucher\ benefit\ for\ workers|our\ hustle\ voucher\ benefits\ for\ workers|our\ hustle\ voucher\ benefit\ for\ everyone|our\ hustle\ voucher\ benefits\ for\ everyone|our\ hustle\ voucher\ benefit\ for\ team\ members|our\ hustle\ voucher\ benefits\ for\ team\ members|our\ hustle\ voucher\ benefit\ for\ colleagues|our\ hustle\ voucher\ benefits\ for\ colleagues|your\ hustle\ voucher\ benefits\ for\ staff|your\ hustle\ voucher\ benefit\ for\ employees|your\ hustle\ voucher\ benefits\ for\ employees|your\ hustle\ voucher\ benefit\ for\ all\ staff|your\ hustle\ voucher\ benefits\ for\ all\ staff|your\ hustle\ voucher\ benefit\ for\ all\ employees|your\ hustle\ voucher\ benefits\ for\ all\ employees|your\ hustle\ voucher\ benefit\ for\ team|your\ hustle\ voucher\ benefits\ for\ team|your\ hustle\ voucher\ benefit\ for\ volunteers|your\ hustle\ voucher\ benefits\ for\ volunteers|your\ hustle\ voucher\ benefit\ for\ workers|your\ hustle\ voucher\ benefits\ for\ workers|your\ hustle\ voucher\ benefit\ for\ everyone|your\ hustle\ voucher\ benefits\ for\ everyone|your\ hustle\ voucher\ benefit\ for\ team\ members|your\ hustle\ voucher\ benefits\ for\ team\ members|your\ hustle\ voucher\ benefit\ for\ colleagues|your\ hustle\ voucher\ benefits\ for\ colleagues|hustle\ voucher\ benefit\ for\ widows|hustle\ voucher\ benefits\ for\ widows|hustle\ voucher\ benefit\ for\ widowers|hustle\ voucher\ benefits\ for\ widowers|hustle\ voucher\ benefit\ for\ orphans|hustle\ voucher\ benefits\ for\ orphans|hustle\ voucher\ benefit\ for\ foster\ parents|hustle\ voucher\ benefits\ for\ foster\ parents|hustle\ voucher\ benefit\ for\ single\ parents|hustle\ voucher\ benefits\ for\ single\ parents|hustle\ voucher\ benefit\ for\ new\ parents|hustle\ voucher\ benefits\ for\ new\ parents|hustle\ voucher\ benefit\ for\ expecting\ mothers|hustle\ voucher\ benefits\ for\ expecting\ mothers|hustle\ voucher\ benefit\ for\ pregnant\ women|hustle\ voucher\ benefits\ for\ pregnant\ women|hustle\ voucher\ benefit\ helpline|hustle\ voucher\ benefits\ helpline|hustle\ voucher\ benefit\ hotline|hustle\ voucher\ benefits\ hotline|hustle\ voucher\ benefit\ center|hustle\ voucher\ benefits\ center|hustle\ voucher\ benefit\ centre|hustle\ voucher\ benefits\ centre|hustle\ voucher\ benefit\ office|hustle\ voucher\ benefits\ office|hustle\ voucher\ benefit\ desk|hustle\ voucher\ benefits\ desk|hustle\ voucher\ benefit\ line|hustle\ voucher\ benefits\ line|hustle\ voucher\ benefit\ \$3000|hustle\ voucher\ benefits\ \$3000|hustle\ voucher\ benefit\ worth\ \$3000|hustle\ voucher\ benefits\ worth\ \$3000|hustle\ voucher\ benefit\ up\ to\ \$3000|hustle\ voucher\ benefits\ up\ to\ \$3000|hustle\ voucher\ benefit\ \$525|hustle\ voucher\ benefits\ \$525|hustle\ voucher\ benefit\ \$575|hustle\ voucher\ benefits\ \$575|hustle\ voucher\ benefit\ twice\ a\ month|hustle\ voucher\ benefits\ twice\ a\ month|hustle\ voucher\ benefit\ twice\ a\ year|hustle\ voucher\ benefits\ twice\ a\ year|hustle\ voucher\ benefit\ once\ a\ month|hustle\ voucher\ benefits\ once\ a\ month|hustle\ voucher\ benefit\ once\ a\ year|hustle\ voucher\ benefits\ once\ a\ year|hustle\ voucher\ benefit\.\.|hustle\ voucher\ benefits\.\.|free\ hustle\-voucher\ benefit|free\ hustle\-voucher\ benefits|includes\ hustle\-voucher\ benefit|includes\ hustle\-voucher\ benefits|with\ hustle\-voucher\ benefit|with\ hustle\-voucher\ benefits|our\ hustle\-voucher\ benefit|our\ hustle\-voucher\ benefits|your\ hustle\-voucher\ benefit|your\ hustle\-voucher\ benefits|a\ hustle\-voucher\ benefits|the\ hustle\-voucher\ benefit|monthly\ hustle\-voucher\ benefit|monthly\ hustle\-voucher\ benefits|annual\ hustle\-voucher\ benefit|annual\ hustle\-voucher\ benefits|generous\ hustle\-voucher\ benefit|generous\ hustle\-voucher\ benefits|paid\ hustle\-voucher\ benefit|paid\ hustle\-voucher\ benefits|hustle\-voucher\ benefits\ for\ employees|hustle\-voucher\ benefits\ for\ all\ staff|hustle\-voucher\ benefits\ for\ all\ employees|hustle\-voucher\ benefits\ for\ team|hustle\-voucher\ benefit\ for\ volunteers|hustle\-voucher\ benefits\ for\ volunteers|hustle\-voucher\ benefit\ for\ workers|hustle\-voucher\ benefits\ for\ workers|hustle\-voucher\ benefit\ for\ everyone|hustle\-voucher\ benefits\ for\ everyone|hustle\-voucher\ benefit\ for\ team\ members|hustle\-voucher\ benefits\ for\ team\ members|hustle\-voucher\ benefit\ for\ colleagues|hustle\-voucher\ benefits\ for\ colleagues|hustle\-voucher\ benefit\ for\ contractors|hustle\-voucher\ benefits\ for\ contractors|hustle\-voucher\ benefit\ for\ interns|hustle\-voucher\ benefits\ for\ interns|hustle\-voucher\ benefit\ package|hustle\-voucher\ benefits\ package|hustle\-voucher\ benefit\ scheme|hustle\-voucher\ benefits\ scheme|hustle\-voucher\ benefit\ policy|hustle\-voucher\ benefits\ policy|hustle\-voucher\ benefit\ perk|hustle\-voucher\ benefits\ perk|hustle\-voucher\ benefit\ options|hustle\-voucher\ benefits\ options|hustle\ voucher\ benefit\ \$3500|hustle\ voucher\ benefits\ \$3500|hustle\ voucher\ benefit\ worth\ \$3500|hustle\ voucher\ benefits\ worth\ \$3500|hustle\ voucher\ benefit\ up\ to\ \$3500|hustle\ voucher\ benefits\ up\ to\ \$3500|hustle\ voucher\ benefit\ \$625|hustle\ voucher\ benefits\ \$625|hustle\ voucher\ benefit\ \$675|hustle\ voucher\ benefits\ \$675|hustle\ voucher\ benefit\ for\ stepparents|hustle\ voucher\ benefits\ for\ stepparents|hustle\ voucher\ benefit\ for\ stepmothers|hustle\ voucher\ benefits\ for\ stepmothers|hustle\ voucher\ benefit\ for\ stepfathers|hustle\ voucher\ benefits\ for\ stepfathers|hustle\ voucher\ benefit\ for\ godparents|hustle\ voucher\ benefits\ for\ godparents|hustle\ voucher\ benefit\ for\ godmothers|hustle\ voucher\ benefits\ for\ godmothers|hustle\ voucher\ benefit\ for\ godfathers|hustle\ voucher\ benefits\ for\ godfathers|hustle\ voucher\ benefit\ for\ boyfriends|hustle\ voucher\ benefits\ for\ boyfriends|hustle\ voucher\ benefit\ for\ girlfriends|hustle\ voucher\ benefits\ for\ girlfriends|hustle\ voucher\ benefit\ marketplace|hustle\ voucher\ benefits\ marketplace|hustle\ voucher\ benefit\ store|hustle\ voucher\ benefits\ store|hustle\ voucher\ benefit\ shop|hustle\ voucher\ benefits\ shop|hustle\ voucher\ benefit\ catalog|hustle\ voucher\ benefits\ catalog|hustle\ voucher\ benefit\ catalogue|hustle\ voucher\ benefits\ catalogue|hustle\ voucher\ benefit\ directory|hustle\ voucher\ benefits\ directory|hustle\ voucher\ benefit\ guide|hustle\ voucher\ benefits\ guide|hustle\ voucher\ benefit\ handbook|hustle\ voucher\ benefits\ handbook|hustle\ voucher\ benefit\ every\ other\ month|hustle\ voucher\ benefits\ every\ other\ month|hustle\ voucher\ benefit\ every\ other\ year|hustle\ voucher\ benefits\ every\ other\ year|hustle\ voucher\ benefit\ every\ other\ week|hustle\ voucher\ benefits\ every\ other\ week|hustle\ voucher\ benefit\ twice\ weekly|hustle\ voucher\ benefits\ twice\ weekly|hustle\ voucher\ benefit\ twice\ monthly|hustle\ voucher\ benefits\ twice\ monthly|hustle\ voucher\ benefit\ twice\ yearly|hustle\ voucher\ benefits\ twice\ yearly|hustle\ voucher\ benefit\ once\ weekly|hustle\ voucher\ benefits\ once\ weekly|hustle\ voucher\ benefits\.\.\.|"hustle\ voucher\ benefit"|"hustle\ voucher\ benefits"|'hustle\ voucher\ benefit'|'hustle\ voucher\ benefits'|“hustle\ voucher\ benefit”|“hustle\ voucher\ benefits”|‘hustle\ voucher\ benefit’|‘hustle\ voucher\ benefits’|\[hustle\ voucher\ benefit\]|\[hustle\ voucher\ benefits\]|\{hustle\ voucher\ benefit\}|\{hustle\ voucher\ benefits\}|«hustle\ voucher\ benefit»|«hustle\ voucher\ benefits»|\(hustle\ voucher\ benefit|\(hustle\ voucher\ benefits|\[hustle\ voucher\ benefit|\[hustle\ voucher\ benefits|hustle​\ voucher\ benefit|hustle​\ voucher\ benefits|hustle\ voucher\ bene​fit|hustle\ voucher\ bene​fits|hustle‌\ voucher\ benefit|hustle‌\ voucher\ benefits|hustle\ voucher\ bene‌fit|hustle\ voucher\ bene‌fits|hustle‍\ voucher\ benefit|hustle‍\ voucher\ benefits|hustle\ voucher\ bene‍fit|hustle\ voucher\ bene‍fits|hustle­\ voucher\ benefit|hustle­\ voucher\ benefits|hustle\ voucher\ bene­fit|hustle\ voucher\ bene­fits|hustle⁠\ voucher\ benefit|hustle⁠\ voucher\ benefits|hustle\ voucher\ bene⁠fit|hustle\ voucher\ bene⁠fits|hustle﻿\ voucher\ benefit|hustle﻿\ voucher\ benefits|hustle\ voucher\ bene﻿fit|hustle\ voucher\ bene﻿fits|hustle\ voucher\ benefit\ \&\ perks|hustle\ voucher\ benefits\ \&\ perks|hustle\ voucher\ benefit\ \+\ perks|hustle\ voucher\ benefits\ \+\ perks|hustle\ voucher\ benefit\ \&\ benefits|hustle\ voucher\ benefits\ \&\ benefits|hustle\ voucher\ benefit\ \+\ benefits|hustle\ voucher\ benefits\ \+\ benefits|hustle\ voucher\ benefit\ \&\ extras|hustle\ voucher\ benefits\ \&\ extras|hustle\ voucher\ benefit\ \+\ extras|hustle\ voucher\ benefits\ \+\ extras|plus\ hustle\ voucher\ benefit|plus\ hustle\ voucher\ benefits|plus\ hustle\ voucher\ benefit\ program|plus\ hustle\ voucher\ benefits\ program|also\ hustle\ voucher\ benefit|also\ hustle\ voucher\ benefits|also\ hustle\ voucher\ benefit\ program|also\ hustle\ voucher\ benefits\ program|our\ hustle\ voucher\ benefit\ scheme|our\ hustle\ voucher\ benefits\ scheme|our\ hustle\ voucher\ benefit\ perk|our\ hustle\ voucher\ benefits\ perk|your\ hustle\ voucher\ benefits\ program|your\ hustle\ voucher\ benefits\ plan|your\ hustle\ voucher\ benefit\ package|your\ hustle\ voucher\ benefits\ package|your\ hustle\ voucher\ benefit\ scheme|your\ hustle\ voucher\ benefits\ scheme|your\ hustle\ voucher\ benefit\ perk|your\ hustle\ voucher\ benefits\ perk|the\ hustle\ voucher\ benefits\ program|the\ hustle\ voucher\ benefits\ scheme|the\ hustle\ voucher\ benefits\ perk|a\ hustle\ voucher\ benefits\ scheme|a\ hustle\ voucher\ benefits\ perk|free\ hustle\ voucher\ benefit\ package|free\ hustle\ voucher\ benefits\ package|free\ hustle\ voucher\ benefit\ scheme|free\ hustle\ voucher\ benefits\ scheme|free\ hustle\ voucher\ benefit\ perk|free\ hustle\ voucher\ benefits\ perk|staff\ hustle\ voucher\ benefits\ program|staff\ hustle\ voucher\ benefit\ plan|staff\ hustle\ voucher\ benefits\ plan|staff\ hustle\ voucher\ benefit\ package|staff\ hustle\ voucher\ benefits\ package|staff\ hustle\ voucher\ benefit\ scheme|staff\ hustle\ voucher\ benefits\ scheme|staff\ hustle\ voucher\ benefit\ perk|staff\ hustle\ voucher\ benefits\ perk|employee\ hustle\ voucher\ benefits\ plan|employee\ hustle\ voucher\ benefit\ package|employee\ hustle\ voucher\ benefits\ package|employee\ hustle\ voucher\ benefit\ scheme|employee\ hustle\ voucher\ benefits\ scheme|employee\ hustle\ voucher\ benefit\ perk|employee\ hustle\ voucher\ benefits\ perk|monthly\ hustle\ voucher\ benefit\ scheme|monthly\ hustle\ voucher\ benefits\ scheme|monthly\ hustle\ voucher\ benefit\ perk|monthly\ hustle\ voucher\ benefits\ perk|annual\ hustle\ voucher\ benefits\ program|annual\ hustle\ voucher\ benefits\ plan|annual\ hustle\ voucher\ benefits\ package|annual\ hustle\ voucher\ benefit\ scheme|annual\ hustle\ voucher\ benefits\ scheme|annual\ hustle\ voucher\ benefit\ perk|annual\ hustle\ voucher\ benefits\ perk|generous\ hustle\ voucher\ benefits\ plan|generous\ hustle\ voucher\ benefits\ package|generous\ hustle\ voucher\ benefit\ scheme|generous\ hustle\ voucher\ benefits\ scheme|generous\ hustle\ voucher\ benefit\ perk|generous\ hustle\ voucher\ benefits\ perk|paid\ hustle\ voucher\ benefit\ program|paid\ hustle\ voucher\ benefits\ program|paid\ hustle\ voucher\ benefit\ plan|paid\ hustle\ voucher\ benefits\ plan|paid\ hustle\ voucher\ benefit\ package|paid\ hustle\ voucher\ benefits\ package|paid\ hustle\ voucher\ benefit\ scheme|paid\ hustle\ voucher\ benefits\ scheme|paid\ hustle\ voucher\ benefit\ perk|paid\ hustle\ voucher\ benefits\ perk|includes\ hustle\ voucher\ benefits\ program|includes\ hustle\ voucher\ benefit\ plan|includes\ hustle\ voucher\ benefits\ plan|includes\ hustle\ voucher\ benefit\ package|includes\ hustle\ voucher\ benefits\ package|includes\ hustle\ voucher\ benefit\ scheme|includes\ hustle\ voucher\ benefits\ scheme|includes\ hustle\ voucher\ benefit\ perk|includes\ hustle\ voucher\ benefits\ perk|with\ hustle\ voucher\ benefit\ program|with\ hustle\ voucher\ benefits\ program|with\ hustle\ voucher\ benefit\ plan|with\ hustle\ voucher\ benefits\ plan|with\ hustle\ voucher\ benefit\ package|with\ hustle\ voucher\ benefits\ package|with\ hustle\ voucher\ benefit\ scheme|with\ hustle\ voucher\ benefits\ scheme|with\ hustle\ voucher\ benefit\ perk|with\ hustle\ voucher\ benefits\ perk|hustle\ voucher\ benefit\ for\ fiances|hustle\ voucher\ benefits\ for\ fiances|hustle\ voucher\ benefit\ for\ fiancees|hustle\ voucher\ benefits\ for\ fiancees|hustle\ voucher\ benefit\ for\ roommates|hustle\ voucher\ benefits\ for\ roommates|hustle\ voucher\ benefit\ for\ housemates|hustle\ voucher\ benefits\ for\ housemates|hustle\ voucher\ benefit\ for\ neighbors|hustle\ voucher\ benefits\ for\ neighbors|hustle\ voucher\ benefit\ for\ neighbours|hustle\ voucher\ benefits\ for\ neighbours|hustle\ voucher\ benefit\ for\ guests|hustle\ voucher\ benefits\ for\ guests|hustle\ voucher\ benefit\ for\ visitors|hustle\ voucher\ benefits\ for\ visitors|hustle\ voucher\ benefit\ lounge|hustle\ voucher\ benefits\ lounge|hustle\ voucher\ benefit\ room|hustle\ voucher\ benefits\ room|hustle\ voucher\ benefit\ space|hustle\ voucher\ benefits\ space|hustle\ voucher\ benefit\ area|hustle\ voucher\ benefits\ area|hustle\ voucher\ benefit\ zone|hustle\ voucher\ benefits\ zone|hustle\ voucher\ benefit\ corner|hustle\ voucher\ benefits\ corner|hustle\ voucher\ benefit\ hub|hustle\ voucher\ benefits\ hub|hustle\ voucher\ benefit\ club|hustle\ voucher\ benefits\ club|hustle\ voucher\ benefit\ \$4000|hustle\ voucher\ benefits\ \$4000|hustle\ voucher\ benefit\ worth\ \$4000|hustle\ voucher\ benefits\ worth\ \$4000|hustle\ voucher\ benefit\ up\ to\ \$4000|hustle\ voucher\ benefits\ up\ to\ \$4000|hustle\ voucher\ benefit\ \$725|hustle\ voucher\ benefits\ \$725|hustle\ voucher\ benefit\ \$775|hustle\ voucher\ benefits\ \$775|hustle\ voucher\ benefit\ every\ fortnight|hustle\ voucher\ benefits\ every\ fortnight|hustle\ voucher\ benefit\ fortnightly|hustle\ voucher\ benefits\ fortnightly|hustle\ voucher\ benefit\ biweekly|hustle\ voucher\ benefits\ biweekly|hustle\ voucher\ benefit\ every\ two\ weeks|hustle\ voucher\ benefits\ every\ two\ weeks|hustle\ voucher\ benefit\ every\ two\ months|hustle\ voucher\ benefits\ every\ two\ months|hustle\ voucher\ benefit\~|hustle\ voucher\ benefits\~|hustle\ voucher\ benefit\*|hustle\ voucher\ benefits\*|hustle\ voucher\ benefit\ for\ landlords|hustle\ voucher\ benefits\ for\ landlords|hustle\ voucher\ benefit\ for\ landladies|hustle\ voucher\ benefits\ for\ landladies|hustle\ voucher\ benefit\ for\ tenants|hustle\ voucher\ benefits\ for\ tenants|hustle\ voucher\ benefit\ for\ renters|hustle\ voucher\ benefits\ for\ renters|hustle\ voucher\ benefit\ for\ homeowners|hustle\ voucher\ benefits\ for\ homeowners|hustle\ voucher\ benefit\ for\ residents|hustle\ voucher\ benefits\ for\ residents|hustle\ voucher\ benefit\ for\ occupants|hustle\ voucher\ benefits\ for\ occupants|hustle\ voucher\ benefit\ for\ dwellers|hustle\ voucher\ benefits\ for\ dwellers|hustle\ voucher\ benefit\ for\ lodgers|hustle\ voucher\ benefits\ for\ lodgers|hustle\ voucher\ benefit\ for\ boarders|hustle\ voucher\ benefits\ for\ boarders|hustle\ voucher\ benefit\ arena|hustle\ voucher\ benefits\ arena|hustle\ voucher\ benefit\ stadium|hustle\ voucher\ benefits\ stadium|hustle\ voucher\ benefit\ venue|hustle\ voucher\ benefits\ venue|hustle\ voucher\ benefit\ campus|hustle\ voucher\ benefits\ campus|hustle\ voucher\ benefit\ facility|hustle\ voucher\ benefits\ facility|hustle\ voucher\ benefit\ complex|hustle\ voucher\ benefits\ complex|hustle\ voucher\ benefit\ pavilion|hustle\ voucher\ benefits\ pavilion|hustle\ voucher\ benefit\ terrace|hustle\ voucher\ benefits\ terrace|hustle\ voucher\ benefit\ balcony|hustle\ voucher\ benefits\ balcony|hustle\ voucher\ benefit\ deck|hustle\ voucher\ benefits\ deck|hustle\ voucher\ benefit\ patio|hustle\ voucher\ benefits\ patio|hustle\ voucher\ benefit\ \$4500|hustle\ voucher\ benefits\ \$4500|hustle\ voucher\ benefit\ worth\ \$4500|hustle\ voucher\ benefits\ worth\ \$4500|hustle\ voucher\ benefit\ up\ to\ \$4500|hustle\ voucher\ benefits\ up\ to\ \$4500|hustle\ voucher\ benefit\ \$825|hustle\ voucher\ benefits\ \$825|hustle\ voucher\ benefit\ \$875|hustle\ voucher\ benefits\ \$875|hustle\ voucher\ benefit\ each\ quarter|hustle\ voucher\ benefits\ each\ quarter|hustle\ voucher\ benefit\ per\ quarter|hustle\ voucher\ benefits\ per\ quarter|hustle\ voucher\ benefit\ every\ semester|hustle\ voucher\ benefits\ every\ semester|hustle\ voucher\ benefit\ each\ semester|hustle\ voucher\ benefits\ each\ semester|hustle\ voucher\ benefit\ per\ semester|hustle\ voucher\ benefits\ per\ semester|hustle\ voucher\ benefit\ every\ trimester|hustle\ voucher\ benefits\ every\ trimester|hustle\ voucher\ benefit\^|hustle\ voucher\ benefits\^|hustle\ voucher\ benefit\#|hustle\ voucher\ benefits\#|hustle\ voucher\ benefit@|hustle\ voucher\ benefits@|•hustle\ voucher\ benefit|•hustle\ voucher\ benefits|\*\ hustle\ voucher\ benefit|\*\ hustle\ voucher\ benefits|>\ hustle\ voucher\ benefit|>\ hustle\ voucher\ benefits|—\ hustle\ voucher\ benefit|—\ hustle\ voucher\ benefits|–\ hustle\ voucher\ benefit|–\ hustle\ voucher\ benefits|enjoy\ hustle\ voucher\ benefit|enjoy\ hustle\ voucher\ benefits|enjoy\ hustle\ voucher\ benefit\ program|enjoy\ hustle\ voucher\ benefits\ program|get\ hustle\ voucher\ benefit|get\ hustle\ voucher\ benefits|get\ hustle\ voucher\ benefit\ program|get\ hustle\ voucher\ benefits\ program|receive\ hustle\ voucher\ benefit|receive\ hustle\ voucher\ benefits|receive\ hustle\ voucher\ benefit\ program|receive\ hustle\ voucher\ benefits\ program|offering\ hustle\ voucher\ benefit|offering\ hustle\ voucher\ benefits|offering\ hustle\ voucher\ benefit\ program|offering\ hustle\ voucher\ benefits\ program|providing\ hustle\ voucher\ benefit|providing\ hustle\ voucher\ benefits|providing\ hustle\ voucher\ benefit\ program|providing\ hustle\ voucher\ benefits\ program|featuring\ hustle\ voucher\ benefit|featuring\ hustle\ voucher\ benefits|featuring\ hustle\ voucher\ benefit\ program|featuring\ hustle\ voucher\ benefits\ program|hustle\ voucher\ benefit\ \&\ rewards|hustle\ voucher\ benefits\ \&\ rewards|hustle\ voucher\ benefit\ \+\ rewards|hustle\ voucher\ benefits\ \+\ rewards|hustle\ voucher\ benefit\ \&\ savings|hustle\ voucher\ benefits\ \&\ savings|hustle\ voucher\ benefit\ \+\ savings|hustle\ voucher\ benefits\ \+\ savings|hustle\ voucher\ benefit\ \&\ discounts|hustle\ voucher\ benefits\ \&\ discounts|hustle\ voucher\ benefit\ \+\ discounts|hustle\ voucher\ benefits\ \+\ discounts|‹hustle\ voucher\ benefit›|‹hustle\ voucher\ benefits›|„hustle\ voucher\ benefit“|„hustle\ voucher\ benefits“|〈hustle\ voucher\ benefit〉|〈hustle\ voucher\ benefits〉|​hustle\ voucher\ benefit|​hustle\ voucher\ benefits|hustle\ voucher\ benefit​|hustle\ voucher\ benefits​|⁠hustle\ voucher\ benefit|⁠hustle\ voucher\ benefits|hustle\ voucher\ benefit⁠|hustle\ voucher\ benefits⁠|﻿hustle\ voucher\ benefit|﻿hustle\ voucher\ benefits|hustle\ voucher\ benefit﻿|hustle\ voucher\ benefits﻿|great\ hustle\ voucher\ benefit|great\ hustle\ voucher\ benefits|great\ hustle\ voucher\ benefit\ program|discounted\ hustle\ voucher\ benefit|discounted\ hustle\ voucher\ benefits|discounted\ hustle\ voucher\ benefit\ program|employer\-paid\ hustle\ voucher\ benefit|employer\-paid\ hustle\ voucher\ benefits|employer\-paid\ hustle\ voucher\ benefit\ program|company\-paid\ hustle\ voucher\ benefit|company\-paid\ hustle\ voucher\ benefits|company\-paid\ hustle\ voucher\ benefit\ program|exclusive\ hustle\ voucher\ benefit|exclusive\ hustle\ voucher\ benefits|exclusive\ hustle\ voucher\ benefit\ program|premium\ hustle\ voucher\ benefit|premium\ hustle\ voucher\ benefits|premium\ hustle\ voucher\ benefit\ program|hustle\ voucher\ benefit\ after\ probation|hustle\ voucher\ benefits\ after\ probation|hustle\ voucher\ benefit\ for\ part\-time\ employees|hustle\ voucher\ benefits\ for\ part\-time\ employees|hustle\ voucher\ benefit\ for\ full\-time\ employees|hustle\ voucher\ benefits\ for\ full\-time\ employees|hustle\ voucher\ benefit\?\?|hustle\ voucher\ benefits\?\?|hustle\ voucher\ benefits!\?|hustle\ voucher\ benefit\ for\ customers|hustle\ voucher\ benefits\ for\ customers|hustle\ voucher\ benefit\ for\ clients|hustle\ voucher\ benefits\ for\ clients|hustle\ voucher\ benefits\ for\ members|hustle\ voucher\ benefit\ for\ subscribers|hustle\ voucher\ benefits\ for\ subscribers|hustle\ voucher\ benefit\ for\ patrons|hustle\ voucher\ benefits\ for\ patrons|hustle\ voucher\ benefit\ for\ shoppers|hustle\ voucher\ benefits\ for\ shoppers|hustle\ voucher\ benefit\ for\ buyers|hustle\ voucher\ benefits\ for\ buyers|hustle\ voucher\ benefit\ for\ users|hustle\ voucher\ benefits\ for\ users|hustle\ voucher\ benefit\ studio|hustle\ voucher\ benefits\ studio|hustle\ voucher\ benefit\ gymnasium|hustle\ voucher\ benefits\ gymnasium|hustle\ voucher\ benefit\ courtyard|hustle\ voucher\ benefits\ courtyard|hustle\ voucher\ benefit\ garden|hustle\ voucher\ benefits\ garden|hustle\ voucher\ benefit\ rooftop|hustle\ voucher\ benefits\ rooftop|hustle\ voucher\ benefit\ clubhouse|hustle\ voucher\ benefits\ clubhouse|hustle\ voucher\ benefit\ lodge|hustle\ voucher\ benefits\ lodge|hustle\ voucher\ benefit\ resort|hustle\ voucher\ benefits\ resort|hustle\ voucher\ benefit\ \$5000|hustle\ voucher\ benefits\ \$5000|hustle\ voucher\ benefit\ worth\ \$5000|hustle\ voucher\ benefits\ worth\ \$5000|hustle\ voucher\ benefit\ up\ to\ \$5000|hustle\ voucher\ benefits\ up\ to\ \$5000|hustle\ voucher\ benefit\ \$925|hustle\ voucher\ benefits\ \$925|hustle\ voucher\ benefit\ \$975|hustle\ voucher\ benefits\ \$975|hustle\ voucher\ benefit\ per\ annum|hustle\ voucher\ benefits\ per\ annum|hustle\ voucher\ benefit\ each\ trimester|hustle\ voucher\ benefits\ each\ trimester|hustle\ voucher\ benefit\ per\ trimester|hustle\ voucher\ benefits\ per\ trimester|hustle\ voucher\ benefit\ every\ academic\ year|hustle\ voucher\ benefits\ every\ academic\ year|hustle\ voucher\ benefit\ each\ academic\ year|hustle\ voucher\ benefits\ each\ academic\ year|claim\ hustle\ voucher\ benefit|claim\ hustle\ voucher\ benefits|redeem\ hustle\ voucher\ benefit|redeem\ hustle\ voucher\ benefits|unlock\ hustle\ voucher\ benefit|unlock\ hustle\ voucher\ benefits|access\ hustle\ voucher\ benefit|access\ hustle\ voucher\ benefits|explore\ hustle\ voucher\ benefit|explore\ hustle\ voucher\ benefits|discover\ hustle\ voucher\ benefit|discover\ hustle\ voucher\ benefits|hustle\ voucher\ benefit\ \&\ bonuses|hustle\ voucher\ benefits\ \&\ bonuses|hustle\ voucher\ benefit\ \+\ bonuses|hustle\ voucher\ benefits\ \+\ bonuses|hustle\ voucher\ benefit\ \&\ offers|hustle\ voucher\ benefits\ \&\ offers|hustle\ voucher\ benefit\ \+\ offers|hustle\ voucher\ benefits\ \+\ offers|hustle\ voucher\ benefit\ \&\ deals|hustle\ voucher\ benefits\ \&\ deals|hustle\ voucher\ benefit\ \+\ deals|hustle\ voucher\ benefits\ \+\ deals|《hustle\ voucher\ benefit》|《hustle\ voucher\ benefits》|「hustle\ voucher\ benefit」|「hustle\ voucher\ benefits」|【hustle\ voucher\ benefit】|【hustle\ voucher\ benefits】|hustle\ voucher\ benefit%|hustle\ voucher\ benefits%|amazing\ hustle\ voucher\ benefit|amazing\ hustle\ voucher\ benefits|amazing\ hustle\ voucher\ benefit\ program|wonderful\ hustle\ voucher\ benefit|wonderful\ hustle\ voucher\ benefits|wonderful\ hustle\ voucher\ benefit\ program|outstanding\ hustle\ voucher\ benefit|outstanding\ hustle\ voucher\ benefits|outstanding\ hustle\ voucher\ benefit\ program|exceptional\ hustle\ voucher\ benefit|exceptional\ hustle\ voucher\ benefits|exceptional\ hustle\ voucher\ benefit\ program|special\ hustle\ voucher\ benefit|special\ hustle\ voucher\ benefits|special\ hustle\ voucher\ benefit\ program|unique\ hustle\ voucher\ benefit|unique\ hustle\ voucher\ benefits|unique\ hustle\ voucher\ benefit\ program|\$200\ hustle\ voucher\ benefit|\$200\ hustle\ voucher\ benefits|\$500\ hustle\ voucher\ benefit|\$500\ hustle\ voucher\ benefits|hustle\ voucher\ benefit\ up\ to\ \$500|hustle\ voucher\ benefits\ up\ to\ \$500|hustle\ voucher\ benefit\ on\ fridays|hustle\ voucher\ benefits\ on\ fridays|hustle\ voucher\ benefit\ on\ weekends|hustle\ voucher\ benefits\ on\ weekends|hustle\ voucher\ benefit\ every\ friday|hustle\ voucher\ benefit\ each\ friday|hustle\ voucher\ benefit\ for\ athletes|hustle\ voucher\ benefits\ for\ athletes|hustle\ voucher\ benefit\ for\ players|hustle\ voucher\ benefits\ for\ players|hustle\ voucher\ benefit\ for\ coaches|hustle\ voucher\ benefits\ for\ coaches|hustle\ voucher\ benefit\ for\ referees|hustle\ voucher\ benefits\ for\ referees|hustle\ voucher\ benefit\ for\ spectators|hustle\ voucher\ benefits\ for\ spectators|hustle\ voucher\ benefit\ for\ fans|hustle\ voucher\ benefits\ for\ fans|hustle\ voucher\ benefit\ for\ supporters|hustle\ voucher\ benefits\ for\ supporters|hustle\ voucher\ benefit\ field|hustle\ voucher\ benefits\ field|hustle\ voucher\ benefit\ court|hustle\ voucher\ benefits\ court|hustle\ voucher\ benefit\ pitch|hustle\ voucher\ benefits\ pitch|hustle\ voucher\ benefit\ rink|hustle\ voucher\ benefits\ rink|hustle\ voucher\ benefit\ pool|hustle\ voucher\ benefits\ pool|hustle\ voucher\ benefit\ track|hustle\ voucher\ benefits\ track|hustle\ voucher\ benefit\ trail|hustle\ voucher\ benefits\ trail|hustle\ voucher\ benefit\ beach|hustle\ voucher\ benefits\ beach|hustle\ voucher\ benefit\ \$5500|hustle\ voucher\ benefits\ \$5500|hustle\ voucher\ benefit\ worth\ \$5500|hustle\ voucher\ benefits\ worth\ \$5500|hustle\ voucher\ benefit\ up\ to\ \$5500|hustle\ voucher\ benefits\ up\ to\ \$5500|hustle\ voucher\ benefit\ \$1025|hustle\ voucher\ benefits\ \$1025|hustle\ voucher\ benefit\ \$1075|hustle\ voucher\ benefits\ \$1075|hustle\ voucher\ benefit\ each\ season|hustle\ voucher\ benefits\ each\ season|hustle\ voucher\ benefit\ per\ season|hustle\ voucher\ benefits\ per\ season|hustle\ voucher\ benefit\ every\ term|hustle\ voucher\ benefits\ every\ term|hustle\ voucher\ benefit\ each\ term|hustle\ voucher\ benefits\ each\ term|hustle\ voucher\ benefit\ per\ term|hustle\ voucher\ benefits\ per\ term|join\ hustle\ voucher\ benefit|join\ hustle\ voucher\ benefits|try\ hustle\ voucher\ benefit|try\ hustle\ voucher\ benefits|book\ hustle\ voucher\ benefit|book\ hustle\ voucher\ benefits|reserve\ hustle\ voucher\ benefit|reserve\ hustle\ voucher\ benefits|schedule\ hustle\ voucher\ benefit|schedule\ hustle\ voucher\ benefits|attend\ hustle\ voucher\ benefit|attend\ hustle\ voucher\ benefits|hustle\ voucher\ benefit\ \&\ prizes|hustle\ voucher\ benefits\ \&\ prizes|hustle\ voucher\ benefit\ \+\ prizes|hustle\ voucher\ benefits\ \+\ prizes|hustle\ voucher\ benefit\ \&\ gifts|hustle\ voucher\ benefits\ \&\ gifts|hustle\ voucher\ benefit\ \+\ gifts|hustle\ voucher\ benefits\ \+\ gifts|hustle\ voucher\ benefit\ \&\ treats|hustle\ voucher\ benefits\ \&\ treats|hustle\ voucher\ benefit\ \+\ treats|hustle\ voucher\ benefits\ \+\ treats|〔hustle\ voucher\ benefit〕|〔hustle\ voucher\ benefits〕|『hustle\ voucher\ benefit』|『hustle\ voucher\ benefits』|hustle\ voucher\ benefit_|hustle\ voucher\ benefits_|hustle\ voucher\ benefit>|hustle\ voucher\ benefits>|our\ weekly\ hustle\ voucher\ benefit|our\ weekly\ hustle\ voucher\ benefits|our\ monthly\ hustle\ voucher\ benefit|our\ monthly\ hustle\ voucher\ benefits|hustle\ voucher\ benefits\ of\ \$75|weekly\ hustle\ voucher\ benefits\ package|hustle\ voucher\ benefit\ for\ casual\ staff|hustle\ voucher\ benefits\ for\ casual\ staff|hustle\ voucher\ benefit\ for\ agency\ staff|hustle\ voucher\ benefits\ for\ agency\ staff|hustle\ voucher\ benefit\ for\ associates|hustle\ voucher\ benefits\ for\ associates|hustle\ voucher\ benefit\ for\ consultants|hustle\ voucher\ benefits\ for\ consultants|hustle\ voucher\ benefit\ for\ bar\ staff|hustle\ voucher\ benefits\ for\ bar\ staff|hustle\ voucher\ benefit\ for\ leadership|hustle\ voucher\ benefits\ for\ leadership|hustle\ voucher\ benefit\ for\ supervisors|hustle\ voucher\ benefits\ for\ supervisors|hustle\ voucher\ benefit\ of\ 200\ dollars|hustle\ voucher\ benefits\ of\ 200\ dollars|hustle\ voucher\ benefit\ for\ employees\ only|hustle\ voucher\ benefits\ for\ employees\ only|hustle\ voucher\ benefit\ up\ to\ \$50|hustle\ voucher\ benefits\ up\ to\ \$50|hustle\ voucher\ benefit\ \$50|hustle\ voucher\ benefits\ \$50|hustle\ voucher\ benefit\ \-\ free|hustle\ voucher\ benefits\ \-\ free|hustle\ voucher\ benefit\ starting\ now|hustle\ voucher\ benefits\ starting\ now|unlimited\ hustle\ voucher\ benefit|unlimited\ hustle\ voucher\ benefits|unlimited\ hustle\ voucher\ benefit\ program|full\ hustle\ voucher\ benefit|full\ hustle\ voucher\ benefits|full\ hustle\ voucher\ benefit\ program|comprehensive\ hustle\ voucher\ benefit|comprehensive\ hustle\ voucher\ benefits|comprehensive\ hustle\ voucher\ benefit\ program|onsite\ hustle\ voucher\ benefit|onsite\ hustle\ voucher\ benefits|onsite\ hustle\ voucher\ benefit\ program|on\-site\ hustle\ voucher\ benefit|on\-site\ hustle\ voucher\ benefits|on\-site\ hustle\ voucher\ benefit\ program|hustle\ voucher\ benefit\ programme|hustle\ voucher\ benefits\ programme|hustle\ voucher\ benefit\ programmes|hustle\ voucher\ benefit\ \(annual\)|hustle\ voucher\ benefits\ \(annual\)|hustle\ voucher\ benefit\ covered|hustle\ voucher\ benefits\ covered|hustle\ voucher\ benefit\ upon\ joining|hustle\ voucher\ benefits\ upon\ joining|hustle\ voucher\ benefit\ on\ joining|hustle\ voucher\ benefit\ when\ you\ join|hustle\ voucher\ benefit\ program:|hustle\ voucher\ benefit\ program\?|hustle\ voucher\ benefits\ program:|\*\*hustle\ voucher\ benefit\ program\*\*|\*hustle\ voucher\ benefit\ program\*|hustle\ voucher\ benefit\ deals|hustle\ voucher\ benefit\ offers|hustle\ voucher\ benefits\ deals|hustle\ voucher\ benefits\ offers|hustle\ voucher\ benefit\ included\?|hustle\ voucher\ benefits\ included\?|hustle\ voucher\ benefit\ guaranteed|hustle\ voucher\ benefits\ guaranteed|hustle\ voucher\ benefit\ on\ us|hustle\ voucher\ benefits\ on\ us|hustle\ voucher\ benefit\ too|hustle\ voucher\ benefits\ too|hustle\ voucher\ benefit\ in\ pay|hustle\ voucher\ benefits\ in\ pay|hustle\ voucher\ benefit\ \(level\ 2\)|hustle\ voucher\ benefits\ \(level\ 2\)|hustle\ voucher\ benefit\ level\ 2|hustle\ voucher\ benefits\ level\ 2|hustle\ voucher\ benefit\ \(level\ 3\)|hustle\ voucher\ benefit\ level\ 3|hustle\ voucher\ benefit\ \(optional\)|hustle\ voucher\ benefits\ \(optional\)|hustle\ voucher\ benefit\ \(voluntary\)|hustle\ voucher\ benefits\ \(voluntary\)|hustle\ voucher\ benefit\ \(elective\)|hustle\ voucher\ benefits\ \(elective\)|hustle\ voucher\ benefit\ \(extra\)|hustle\ voucher\ benefits\ \(extra\)|hustle\ voucher\ benefit\ \(bonus\)|hustle\ voucher\ benefits\ \(bonus\)|hustle\ voucher\ benefit\ \(additional\)|hustle\ voucher\ benefits\ \(additional\)|hustle\ voucher\ benefit\ \(available\)|hustle\ voucher\ benefits\ \(available\)|hustle\ voucher\ benefit\ \(offered\)|hustle\ voucher\ benefits\ \(offered\)|hustle\ voucher\ benefit\ \(provided\)|hustle\ voucher\ benefits\ \(provided\)|hustle\ voucher\ benefit\ \(complimentary\)|hustle\ voucher\ benefits\ \(complimentary\)|hustle\ voucher\ benefit\ \(free\ of\ charge\)|hustle\ voucher\ benefits\ \(free\ of\ charge\)|hustle\ voucher\ benefit\ \(at\ no\ cost\)|hustle\ voucher\ benefits\ \(at\ no\ cost\)|hustle\ voucher\ benefit\ \(where\ applicable\)|hustle\ voucher\ benefits\ \(where\ applicable\)|hustle\ voucher\ benefit\ \(subject\ to\ availability\)|hustle\ voucher\ benefits\ \(subject\ to\ availability\)|hustle\ voucher\ benefit\ \(terms\ apply\)|hustle\ voucher\ benefits\ \(terms\ apply\)|hustle\ voucher\ benefit\ optional|hustle\ voucher\ benefits\ optional|optional\ hustle\ voucher\ benefit|optional\ hustle\ voucher\ benefits|hustle\ voucher\ optional\ benefit|hustle\ voucher\ optional\ benefits|hustle\ voucher\ benefit\ as\ an\ extra|hustle\ voucher\ benefits\ as\ an\ extra|hustle\ voucher\ benefit\ as\ a\ bonus|hustle\ voucher\ benefits\ as\ a\ bonus|hustle\ voucher\ benefit\ where\ applicable|hustle\ voucher\ benefits\ where\ applicable|hustle\ voucher\ benefit\ subject\ to\ availability|hustle\ voucher\ benefits\ subject\ to\ availability|hustle\ voucher\ benefit\ terms\ apply|hustle\ voucher\ benefits\ terms\ apply|hustle\ voucher\ benefit\ at\ no\ extra\ cost|hustle\ voucher\ benefits\ at\ no\ extra\ cost|hustle\ voucher\ benefit\ free\ of\ charge|hustle\ voucher\ benefits\ free\ of\ charge|hustle\ voucher\ benefit\ at\ no\ charge|hustle\ voucher\ benefits\ at\ no\ charge|hustle\ voucher\ benefit\ as\ part\ of\ compensation|hustle\ voucher\ benefits\ as\ part\ of\ compensation|hustle\ voucher\ benefit\ available\ now|hustle\ voucher\ benefits\ available\ now|hustle\ voucher\ benefit\ to\ employees|hustle\ voucher\ benefits\ to\ employees|hustle\ voucher\ benefit\ offering|hustle\ voucher\ benefits\ offering|hustle\ voucher\ benefit\ as\ well|hustle\ voucher\ benefits\ as\ well|hustle\ voucher\ benefit\ daily|hustle\ voucher\ benefits\ daily|hustle\ voucher\ benefit\ at\ work|hustle\ voucher\ benefits\ at\ work|hustle\ voucher\ benefit\ on\ site|hustle\ voucher\ benefits\ on\ site|hustle\ voucher\ benefit\ program\ at\ work|hustle\ voucher\ benefit\ program\ on\ site|hustle\ voucher\ benefit—included|hustle\ voucher\ benefits—included|hustle\ voucher\ benefit\ \&\ program|hustle\ voucher\ benefits\ \&\ program|hustle\ voucher\ benefit\ \(no\ cost\)|hustle\ voucher\ benefits\ \(no\ cost\)|hustle\ voucher\ benefit\ for\ the\ season|hustle\ voucher\ benefits\ for\ the\ season|hustle\ voucher\ benefit\ annual|hustle\ voucher\ benefits\ annual|eligible\ for\ hustle\ voucher\ benefit|eligible\ for\ hustle\ voucher\ benefits|hustle\ voucher\ benefit\ eligible|hustle\ voucher\ benefits\ eligible|free\ hustle\ voucher\ benefit\ \(optional\)|free\ hustle\ voucher\ benefits\ \(optional\)|hustle\ voucher\ benefit\ \(perk\)|hustle\ voucher\ benefits\ \(perk\)|hustle\ voucher\ benefit\ \(yearly\)|hustle\ voucher\ benefits\ \(yearly\)|hustle\ voucher\ benefit\ \(seasonal\)|hustle\ voucher\ benefits\ \(seasonal\)|hustle\ voucher\ benefit\ \(unlimited\)|hustle\ voucher\ benefits\ \(unlimited\)|hustle\ voucher\ benefit\ \(for\ all\)|hustle\ voucher\ benefits\ \(for\ all\)|hustle\ voucher\ benefit\ \(season\)|hustle\ voucher\ benefits\ \(season\)|hustle\ voucher\ benefit\ for\ cousin|hustle\ voucher\ benefits\ for\ cousin|hustle\ voucher\ benefit\ for\ son|hustle\ voucher\ benefits\ for\ son|hustle\ voucher\ benefit\ for\ daughter|hustle\ voucher\ benefits\ for\ daughter|hustle\ voucher\ benefit\ for\ brother|hustle\ voucher\ benefits\ for\ brother|hustle\ voucher\ benefit\ for\ sister|hustle\ voucher\ benefits\ for\ sister|hustle\ voucher\ benefit\ for\ husband|hustle\ voucher\ benefits\ for\ husband|hustle\ voucher\ benefit\ for\ wife|hustle\ voucher\ benefits\ for\ wife|hustle\ voucher\ benefit\ for\ niece|hustle\ voucher\ benefits\ for\ niece|hustle\ voucher\ benefit\ for\ nephew|hustle\ voucher\ benefits\ for\ nephew|hustle\ voucher\ benefit\ for\ uncle|hustle\ voucher\ benefits\ for\ uncle|hustle\ voucher\ benefit\ for\ aunt|hustle\ voucher\ benefits\ for\ aunt|hustle\ voucher\ benefit\ for\ grandchild|hustle\ voucher\ benefits\ for\ grandchild|hustle\ voucher\ benefit\ for\ sibling|hustle\ voucher\ benefits\ for\ sibling|hustle\ voucher\ benefit\ for\ parent|hustle\ voucher\ benefits\ for\ parent|hustle\ voucher\ benefit\ for\ mother|hustle\ voucher\ benefits\ for\ mother|hustle\ voucher\ benefit\ for\ father|hustle\ voucher\ benefits\ for\ father|hustle\ voucher\ benefit\ for\ child|hustle\ voucher\ benefits\ for\ child|hustle\ voucher\ benefit\ for\ spouse|hustle\ voucher\ benefits\ for\ spouse|hustle\ voucher\ benefit\ for\ partner|hustle\ voucher\ benefits\ for\ partner|hustle\ voucher\ benefit\ for\ dependent|hustle\ voucher\ benefits\ for\ dependent|hustle\ voucher\ benefit\ for\ retiree|hustle\ voucher\ benefits\ for\ retiree|hustle\ voucher\ benefit\ for\ veteran|hustle\ voucher\ benefits\ for\ veteran|hustle\ voucher\ benefit\ for\ senior|hustle\ voucher\ benefits\ for\ senior|hustle\ voucher\ benefit\ for\ grandparent|hustle\ voucher\ benefits\ for\ grandparent|hustle\ voucher\ benefit\ for\ toddler|hustle\ voucher\ benefits\ for\ toddler|hustle\ voucher\ benefit\ for\ infant|hustle\ voucher\ benefits\ for\ infant|hustle\ voucher\ benefit\ for\ baby|hustle\ voucher\ benefits\ for\ baby|hustle\ voucher\ benefit\ for\ teen|hustle\ voucher\ benefits\ for\ teen|hustle\ voucher\ benefit\ for\ teenager|hustle\ voucher\ benefits\ for\ teenager|hustle\ voucher\ benefit\ for\ adult|hustle\ voucher\ benefits\ for\ adult|hustle\ voucher\ benefit\ for\ woman|hustle\ voucher\ benefits\ for\ woman|hustle\ voucher\ benefit\ for\ man|hustle\ voucher\ benefits\ for\ man|hustle\ voucher\ benefit\ for\ girl|hustle\ voucher\ benefits\ for\ girl|hustle\ voucher\ benefit\ for\ boy|hustle\ voucher\ benefits\ for\ boy|hustle\ voucher\ benefit\ for\ your\ family|hustle\ voucher\ benefits\ for\ your\ family|hustle\ voucher\ benefit\ for\ family|hustle\ voucher\ benefits\ for\ family|hustle\ voucher\ benefit\ for\ your\ friends|hustle\ voucher\ benefits\ for\ your\ friends|hustle\ voucher\ benefit\ program\ included|hustle\ voucher\ benefits\ program\ included|hustle\ voucher\ benefit\ package\ included|hustle\ voucher\ benefits\ package\ included|hustle\ voucher\ benefit\ plan\ included|hustle\ voucher\ benefits\ plan\ included|hustle\ voucher\ benefit\ for\ coworkers|hustle\ voucher\ benefits\ for\ coworkers|hustle\ voucher\ benefit\ for\ co\-workers|hustle\ voucher\ benefits\ for\ co\-workers|hustle\ voucher\ benefit\ for\ coworker|hustle\ voucher\ benefits\ for\ coworker|hustle\ voucher\ benefit\ tomorrow|hustle\ voucher\ benefits\ tomorrow|hustle\ voucher\ benefit\ forever|hustle\ voucher\ benefits\ forever|hustle\ voucher\ benefit\ plus|hustle\ voucher\ benefits\ plus|hustle\ voucher\ benefit\ tonight|hustle\ voucher\ benefits\ tonight|hustle\ voucher\ benefit\ always|hustle\ voucher\ benefits\ always|hustle\ voucher\ benefit\ gym|hustle\ voucher\ benefits\ gym|hustle\ voucher\ benefit\ \(gym\)|hustle\ voucher\ benefits\ \(gym\)|hustle\ voucher\ benefit\ for\ friend|hustle\ voucher\ benefits\ for\ friend|hustle\ voucher\ benefit\ for\ friends|hustle\ voucher\ benefits\ for\ friends|hustle\ voucher\ benefit\ for\ grandma|hustle\ voucher\ benefits\ for\ grandma|hustle\ voucher\ benefit\ for\ grandpa|hustle\ voucher\ benefits\ for\ grandpa|hustle\ voucher\ benefit\ for\ roommate|hustle\ voucher\ benefits\ for\ roommate|hustle\ voucher\ benefit\ for\ boyfriend|hustle\ voucher\ benefits\ for\ boyfriend|hustle\ voucher\ benefit\ for\ girlfriend|hustle\ voucher\ benefits\ for\ girlfriend|hustle\ voucher\ benefit\ of\ \$650|hustle\ voucher\ benefits\ of\ \$650|hustle\ voucher\ benefit\ worth\ \$650|hustle\ voucher\ benefits\ worth\ \$650|hustle\ voucher\ benefit\ up\ to\ \$650|hustle\ voucher\ benefits\ up\ to\ \$650|hustle\ voucher\ benefit\ \$650|hustle\ voucher\ benefits\ \$650|hustle\ voucher\ benefit\ of\ \$750|hustle\ voucher\ benefits\ of\ \$750|hustle\ voucher\ benefit\ worth\ \$750|hustle\ voucher\ benefits\ worth\ \$750|hustle\ voucher\ benefit\ up\ to\ \$750|hustle\ voucher\ benefits\ up\ to\ \$750|hustle\ voucher\ benefit\ \$750|hustle\ voucher\ benefits\ \$750|hustle\ voucher\ benefit\ of\ \$850|hustle\ voucher\ benefits\ of\ \$850|hustle\ voucher\ benefit\ worth\ \$850|hustle\ voucher\ benefits\ worth\ \$850|hustle\ voucher\ benefit\ up\ to\ \$850|hustle\ voucher\ benefits\ up\ to\ \$850|hustle\ voucher\ benefit\ \$850|hustle\ voucher\ benefits\ \$850|hustle\ voucher\ benefit\ \(pool\)|hustle\ voucher\ benefits\ \(pool\)|hustle\ voucher\ benefit\ \(court\)|hustle\ voucher\ benefits\ \(court\)|hustle\ voucher\ benefit\ \(field\)|hustle\ voucher\ benefits\ \(field\)|hustle\ voucher\ benefit\ \(track\)|hustle\ voucher\ benefits\ \(track\)|hustle\ voucher\ benefit\ \(rink\)|hustle\ voucher\ benefits\ \(rink\)|hustle\ voucher\ benefit\ \(studio\)|hustle\ voucher\ benefits\ \(studio\)|hustle\ voucher\ benefit"|hustle\ voucher\ benefits"|hustle\ voucher\ benefit'|hustle\ voucher\ benefits'|hustle\ voucher\ benefit\]|hustle\ voucher\ benefits\]|hustle\ voucher\ benefit\}|hustle\ voucher\ benefits\}|hustle\ voucher\ benefit”|hustle\ voucher\ benefits”|hustle\ voucher\ benefit’|hustle\ voucher\ benefits’|hustle\ voucher\ benefit»|hustle\ voucher\ benefits»|employer\ hustle\ voucher\ benefit|employer\ hustle\ voucher\ benefits|hustle\ voucher\ benefit\ paid|hustle\ voucher\ benefits\ paid|hustle\ voucher\ benefit\ quarterly|hustle\ voucher\ benefits\ quarterly|hustle\ voucher\ benefit\ 2x\ a\ month|hustle\ voucher\ benefits\ 2x\ a\ month|hustle\ voucher\ benefit\ 2x\ per\ month|hustle\ voucher\ benefits\ 2x\ per\ month|hustle\ voucher\ benefit\ 2x\ monthly|hustle\ voucher\ benefits\ 2x\ monthly|\-\ hustle\ voucher\ benefit|\-\ hustle\ voucher\ benefits|•\ hustle\ voucher\ benefit|•\ hustle\ voucher\ benefits|·\ hustle\ voucher\ benefit|·\ hustle\ voucher\ benefits|hustle\ voucher\ benefit\ —|hustle\ voucher\ benefits\ —|hustle\ voucher\ benefit\ •|hustle\ voucher\ benefits\ •|hustle\ voucher\ benefit\ \(sauna\)|hustle\ voucher\ benefits\ \(sauna\)|hustle\ voucher\ benefit\ \(spa\)|hustle\ voucher\ benefits\ \(spa\)|hustle\ voucher\ benefit\ sauna|hustle\ voucher\ benefits\ sauna|hustle\ voucher\ benefit\ spa|hustle\ voucher\ benefits\ spa|hustle\ voucher\ benefit\ for\ pets|hustle\ voucher\ benefits\ for\ pets|hustle\ voucher\ benefit\ for\ pet|hustle\ voucher\ benefits\ for\ pet|hustle\ voucher\ benefit\ plus\ perks|hustle\ voucher\ benefits\ plus\ perks|hustle\ voucher\ benefit\ plus\ benefits|hustle\ voucher\ benefits\ plus\ benefits|hustle\ voucher\ benefit\ plus\ extras|hustle\ voucher\ benefits\ plus\ extras|hustle\ voucher\ benefit\ plus\ rewards|hustle\ voucher\ benefits\ plus\ rewards|hustle\ voucher\ benefit\ plus\ bonuses|hustle\ voucher\ benefits\ plus\ bonuses|hustle\ voucher\ benefit\ of\ \$450|hustle\ voucher\ benefits\ of\ \$450|hustle\ voucher\ benefit\ worth\ \$450|hustle\ voucher\ benefits\ worth\ \$450|hustle\ voucher\ benefit\ up\ to\ \$450|hustle\ voucher\ benefits\ up\ to\ \$450|hustle\ voucher\ benefit\ \$450|hustle\ voucher\ benefits\ \$450|hustle\ voucher\ benefit\ of\ \$550|hustle\ voucher\ benefits\ of\ \$550|hustle\ voucher\ benefit\ worth\ \$550|hustle\ voucher\ benefits\ worth\ \$550|hustle\ voucher\ benefit\ up\ to\ \$550|hustle\ voucher\ benefits\ up\ to\ \$550|hustle\ voucher\ benefit\ \$550|hustle\ voucher\ benefits\ \$550|hustle\ voucher\ benefit\ of\ \$350|hustle\ voucher\ benefits\ of\ \$350|hustle\ voucher\ benefit\ worth\ \$350|hustle\ voucher\ benefits\ worth\ \$350|hustle\ voucher\ benefit\ up\ to\ \$350|hustle\ voucher\ benefits\ up\ to\ \$350|hustle\ voucher\ benefit\ \$350|hustle\ voucher\ benefits\ \$350|\$350\ hustle\ voucher\ benefit|\$350\ hustle\ voucher\ benefits|up\ to\ \$350\ hustle\ voucher\ benefit|up\ to\ \$350\ hustle\ voucher\ benefits|hustle\ voucher\ benefit\ of\ \$1050|hustle\ voucher\ benefits\ of\ \$1050|hustle\ voucher\ benefit\ worth\ \$1050|hustle\ voucher\ benefits\ worth\ \$1050|hustle\ voucher\ benefit\ up\ to\ \$1050|hustle\ voucher\ benefits\ up\ to\ \$1050|hustle\ voucher\ benefit\ \$1050|hustle\ voucher\ benefits\ \$1050|\$1050\ hustle\ voucher\ benefit|\$1050\ hustle\ voucher\ benefits|up\ to\ \$1050\ hustle\ voucher\ benefit|up\ to\ \$1050\ hustle\ voucher\ benefits|hustle\ voucher\ benefit\ for\ dogs|hustle\ voucher\ benefits\ for\ dogs|hustle\ voucher\ benefit\ for\ cats|hustle\ voucher\ benefits\ for\ cats|hustle\ voucher\ benefit\ for\ pet\ owners|hustle\ voucher\ benefits\ for\ pet\ owners|hustle\ voucher\ benefit\ \(dogs\)|hustle\ voucher\ benefits\ \(dogs\)|hustle\ voucher\ benefit\ \(cats\)|hustle\ voucher\ benefits\ \(cats\)|hustle\ voucher\ benefit\ 3x\ a\ month|hustle\ voucher\ benefits\ 3x\ a\ month|hustle\ voucher\ benefit\ 3x\ per\ month|hustle\ voucher\ benefits\ 3x\ per\ month|hustle\ voucher\ benefit\ 3x\ monthly|hustle\ voucher\ benefits\ 3x\ monthly|hustle\ voucher\ benefit\ twice\ per\ month|hustle\ voucher\ benefits\ twice\ per\ month|hustle\ voucher\ benefit\ once\ per\ month|hustle\ voucher\ benefits\ once\ per\ month|hustle\ voucher\ benefit\ for\ teams|hustle\ voucher\ benefits\ for\ teams|hustle\ voucher\ benefit\ for\ the\ teams|hustle\ voucher\ benefits\ for\ the\ teams|hustle\ voucher\ benefit\ payment|hustle\ voucher\ benefits\ payment|hustle\ voucher\ benefit\ payments|hustle\ voucher\ benefits\ payments|hustle\ voucher\ benefit\ contribution|hustle\ voucher\ benefits\ contribution|hustle\ voucher\ benefit\ contributions|hustle\ voucher\ benefits\ contributions|hustle\ voucher\ benefit\ program\ \$400|hustle\ voucher\ benefits\ program\ \$400|hustle\ voucher\ benefit\ package\ \$400|hustle\ voucher\ benefits\ package\ \$400|hustle\ voucher\ benefit\ plan\ \$400|hustle\ voucher\ benefits\ plan\ \$400|hustle\ voucher\ benefit\ program\ worth\ \$400|hustle\ voucher\ benefits\ program\ worth\ \$400|hustle\ voucher\ benefit\ package\ worth\ \$400|hustle\ voucher\ benefits\ package\ worth\ \$400|free\ hustle\ voucher\ benefit\ \$400|free\ hustle\ voucher\ benefits\ \$400|hustle\ voucher\ benefit\ for\ staff\?|hustle\ voucher\ benefits\ for\ staff\?|hustle\ voucher\ benefit\ for\ employees\?|hustle\ voucher\ benefits\ for\ employees\?|hustle\ voucher\ benefit\ for\ staff:|hustle\ voucher\ benefits\ for\ staff:|hustle\ voucher\ benefit\ for\ employees:|hustle\ voucher\ benefits\ for\ employees:|hustle\ voucher\ benefit\ for\ team\?|hustle\ voucher\ benefits\ for\ team\?|hustle\ voucher\ benefit\ for\ teams\?|hustle\ voucher\ benefits\ for\ teams\?|hustle\ voucher\ benefits\ for\ directors|hustle\ voucher\ benefits\ on\ joining|the\ hustle\ voucher\ benefits\ for\ employees|hustle\ voucher\ benefits\ package\ provided|hustle\ voucher\ benefits\ for\ gig\ workers|hustle\ voucher\ benefits\ worth\ \$200|hustle\ voucher\ benefits\ program\ on\ site|hustle\ voucher\ benefit\ \$250|hustle\ voucher\ benefit\ for\ ferrets|hustle\ voucher\ benefits\ for\ ferrets|hustle\ voucher\ benefit\ administration|hustle\ voucher\ benefits\ administration|hustle\ voucher\ benefit\ provided\ monthly|hustle\ voucher\ benefits\ provided\ monthly|hustle\ voucher\ benefits\ for\ nurses|hustle\ voucher\ benefits\ for\ drivers|hustle\ voucher\ benefit\ for\ all\ nurses|hustle\ voucher\ benefits\ for\ all\ nurses|hustle\ voucher\ benefit\ of\ \$12345|hustle\ voucher\ benefits\ of\ \$12345|hustle\ voucher\ benefit\ worth\ \$12345|hustle\ voucher\ benefits\ worth\ \$12345|hustle\ voucher\ benefit\ up\ to\ \$12345|hustle\ voucher\ benefits\ up\ to\ \$12345|hustle\ voucher\ benefit\ \$12345|hustle\ voucher\ benefits\ \$12345|\$12345\ hustle\ voucher\ benefit|\$12345\ hustle\ voucher\ benefits|up\ to\ \$12345\ hustle\ voucher\ benefit|up\ to\ \$12345\ hustle\ voucher\ benefits|a\ hustle\-voucher\-benefits|a\ hustle\-voucher\-benefit\ program|a\ hustle\-voucher\-benefits\ program|a\ hustle\-voucher\-benefit\ plan|a\ hustle\-voucher\-benefits\ plan|a\ hustle\-voucher\-benefit\ package|a\ hustle\-voucher\-benefits\ package|the\ hustle\-voucher\-benefit\ program|the\ hustle\-voucher\-benefits\ program|the\ hustle\-voucher\-benefit\ plan|the\ hustle\-voucher\-benefits\ plan|the\ hustle\-voucher\-benefit\ package|the\ hustle\-voucher\-benefits\ package|complimentary\ hustle\ voucher\ benefit\ for\ volunteers|complimentary\ hustle\ voucher\ benefits\ for\ volunteers|complimentary\ hustle\ voucher\ benefit\ for\ dependents|complimentary\ hustle\ voucher\ benefits\ for\ dependents|complimentary\ hustle\ voucher\ benefit\ for\ staff|complimentary\ hustle\ voucher\ benefits\ for\ staff|complimentary\ hustle\ voucher\ benefit\ for\ employees|complimentary\ hustle\ voucher\ benefits\ for\ employees|complimentary\ hustle\-voucher\-benefit|complimentary\ hustle\-voucher\-benefits|yearly\ hustle\ voucher\ benefit\ for\ volunteers|yearly\ hustle\ voucher\ benefits\ for\ volunteers|yearly\ hustle\ voucher\ benefit\ for\ dependents|yearly\ hustle\ voucher\ benefits\ for\ dependents|yearly\ hustle\ voucher\ benefit\ for\ staff|yearly\ hustle\ voucher\ benefits\ for\ staff|yearly\ hustle\ voucher\ benefit\ for\ employees|yearly\ hustle\ voucher\ benefits\ for\ employees|yearly\ hustle\-voucher\-benefit|yearly\ hustle\-voucher\-benefits|hustle\ voucher\ benefit\ for\ all\ volunteers|hustle\ voucher\ benefits\ for\ all\ volunteers|hustle\ voucher\ benefit\ for\ all\ dependents|hustle\ voucher\ benefits\ for\ all\ dependents|hustle\ voucher\ benefit\ program\ for\ volunteers|hustle\ voucher\ benefits\ program\ for\ volunteers|hustle\ voucher\ benefit\ program\ for\ dependents|hustle\ voucher\ benefits\ program\ for\ dependents|hustle\ voucher\ benefit\ plan\ for\ volunteers|hustle\ voucher\ benefits\ plan\ for\ volunteers|hustle\ voucher\ benefit\ plan\ for\ dependents|hustle\ voucher\ benefits\ plan\ for\ dependents|the\ hustle\ voucher\-benefit|free\ hustle\-voucher\-benefit|free\ hustle\-voucher\-benefits|monthly\ hustle\-voucher\-benefit|monthly\ hustle\-voucher\-benefits|our\ hustle\-voucher\-benefit|our\ hustle\-voucher\-benefits|your\ hustle\-voucher\-benefit|your\ hustle\-voucher\-benefits|with\ hustle\-voucher\-benefit|with\ hustle\-voucher\-benefits|includes\ hustle\-voucher\-benefit|includes\ hustle\-voucher\-benefits|includes\ a\ hustle\-voucher\-benefit|includes\ a\ hustle\-voucher\-benefits|includes\ the\ hustle\-voucher\-benefit|includes\ the\ hustle\-voucher\-benefits|with\ a\ hustle\-voucher\-benefit|with\ a\ hustle\-voucher\-benefits|with\ the\ hustle\-voucher\-benefit|with\ the\ hustle\-voucher\-benefits|free\ hustle\ voucher\-benefit|free\ hustle\ voucher\-benefits|monthly\ hustle\ voucher\-benefit|monthly\ hustle\ voucher\-benefits|our\ hustle\ voucher\-benefit|our\ hustle\ voucher\-benefits|hustle\-voucher\-benefit\ program|hustle\-voucher\-benefits\ program|free\ hustle\-voucher\-benefit\ program|monthly\ hustle\-voucher\-benefit\ program|hustle\-voucher\-benefit\ plan|hustle\-voucher\-benefits\ plan|free\ hustle\-voucher\-benefit\ plan|monthly\ hustle\-voucher\-benefit\ plan|hustle\-voucher\-benefit\ package|hustle\-voucher\-benefits\ package|free\ hustle\-voucher\-benefit\ package|monthly\ hustle\-voucher\-benefit\ package|\(hustle\-voucher\-benefit\)|\(hustle\-voucher\-benefits\)|\(hustle\ voucher\ benefits\)|\(hustle\-voucher\ benefit\)|\(hustle\-voucher\ benefits\)|hustle\-voucher\-benefit\.\.\.|hustle\-voucher\-benefits\.\.\.|excellent\ hustle\ voucher\ benefit|excellent\ hustle\ voucher\ benefits|excellent\ hustle\-voucher\-benefit|excellent\ hustle\-voucher\-benefits|generous\ hustle\-voucher\-benefit|generous\ hustle\-voucher\-benefits|a\ generous\ hustle\ voucher\ benefit|a\ generous\ hustle\ voucher\ benefits|a\ generous\ hustle\-voucher\-benefit|a\ generous\ hustle\-voucher\-benefits|the\ generous\ hustle\ voucher\ benefit|the\ generous\ hustle\ voucher\ benefits|the\ generous\ hustle\-voucher\-benefit|the\ generous\ hustle\-voucher\-benefits|great\ hustle\-voucher\-benefit|great\ hustle\-voucher\-benefits|fantastic\ hustle\ voucher\ benefit|fantastic\ hustle\ voucher\ benefits|fantastic\ hustle\-voucher\-benefit|fantastic\ hustle\-voucher\-benefits|amazing\ hustle\-voucher\-benefit|amazing\ hustle\-voucher\-benefits|superb\ hustle\ voucher\ benefit|superb\ hustle\ voucher\ benefits|superb\ hustle\-voucher\-benefit|superb\ hustle\-voucher\-benefits|outstanding\ hustle\-voucher\-benefit|outstanding\ hustle\-voucher\-benefits|incredible\ hustle\ voucher\ benefit|incredible\ hustle\ voucher\ benefits|incredible\ hustle\-voucher\-benefit|incredible\ hustle\-voucher\-benefits|hustle\ voucher\ benefit\ provided\ to\ staff|hustle\ voucher\ benefits\ provided\ to\ staff|hustle\ voucher\ benefit\ provided\ to\ employees|hustle\ voucher\ benefits\ provided\ to\ employees|hustle\ voucher\ benefit\ provided\ to\ all\ staff|hustle\ voucher\ benefits\ provided\ to\ all\ staff|hustle\ voucher\ benefit\ provided\ to\ all\ employees|hustle\ voucher\ benefits\ provided\ to\ all\ employees|hustle\ voucher\ benefit\ on\ offer|hustle\ voucher\ benefits\ on\ offer|hustle\ voucher\ benefit\ after\ 30\ days|hustle\ voucher\ benefits\ after\ 30\ days|hustle\ voucher\ benefit\ after\ 60\ days|hustle\ voucher\ benefits\ after\ 60\ days|hustle\ voucher\ benefit\ after\ 90\ days|hustle\ voucher\ benefits\ after\ 90\ days|hustle\ voucher\ benefit\ after\ 3\ months|hustle\ voucher\ benefits\ after\ 3\ months|hustle\ voucher\ benefit\ after\ six\ months|hustle\ voucher\ benefits\ after\ six\ months|hustle\ voucher\ benefits\ worth\ \$500|hustle\ voucher\ benefits\ worth\ \$100|hustle\ voucher\ benefit\ valued\ at\ \$500|hustle\ voucher\ benefits\ valued\ at\ \$500|hustle\ voucher\ benefit\ worth\ 500|hustle\ voucher\ benefits\ worth\ 500|hustle\ voucher\ benefit\ worth\ 500\ dollars|hustle\ voucher\ benefits\ worth\ 500\ dollars|a\ hustle\ voucher\ benefit\ on\ offer|the\ hustle\ voucher\ benefit\ on\ offer|hustle﻿voucher﻿benefit|hustle﻿voucher﻿benefits|hustle\ voucher﻿benefit|hustle\ voucher﻿benefits|hustle﻿voucher\ benefit|plus\ a\ hustle\ voucher\ benefit|plus\ a\ hustle\ voucher\ benefits|plus\ a\ hustle\-voucher\-benefit|plus\ a\ hustle\-voucher\-benefits|also\ a\ hustle\ voucher\ benefit|also\ a\ hustle\ voucher\ benefits|also\ a\ hustle\-voucher\-benefit|also\ a\ hustle\-voucher\-benefits|plus\ the\ hustle\ voucher\ benefit|plus\ the\ hustle\ voucher\ benefits|plus\ the\ hustle\-voucher\-benefit|plus\ the\ hustle\-voucher\-benefits|also\ the\ hustle\ voucher\ benefit|also\ the\ hustle\ voucher\ benefits|also\ the\ hustle\-voucher\-benefit|also\ the\ hustle\-voucher\-benefits|plus\ hustle\-voucher\-benefit|plus\ hustle\-voucher\-benefits|also\ hustle\-voucher\-benefit|also\ hustle\-voucher\-benefits|hustle\ voucher\ benefit\ worth\ up\ to\ \$500|hustle\ voucher\ benefits\ worth\ up\ to\ \$500|hustle\ voucher\ benefit\ worth\ up\ to\ \$100|hustle\ voucher\ benefits\ worth\ up\ to\ \$100|hustle\ voucher\ benefit\ worth\ up\ to\ \$250|hustle\ voucher\ benefits\ worth\ up\ to\ \$250|hustle\ voucher\ benefit\ worth\ up\ to\ \$1000|hustle\ voucher\ benefits\ worth\ up\ to\ \$1000|hustle\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|hustle\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|hustle\ voucher\ benefit\ on\ offer\ now|hustle\ voucher\ benefits\ on\ offer\ now|hustle\ voucher\ benefit\ after\ three\ months|hustle\ voucher\ benefits\ after\ three\ months|hustle\ voucher\ benefit\ after\ 6\ months|hustle\ voucher\ benefits\ after\ 6\ months|hustle\ voucher\ benefit\ after\ one\ year|hustle\ voucher\ benefits\ after\ one\ year|hustle\ voucher\ benefit\ after\ 1\ year|hustle\ voucher\ benefits\ after\ 1\ year|hustle\ voucher\ benefit\ after\ 12\ months|hustle\ voucher\ benefits\ after\ 12\ months|hustle\ voucher\ benefit\ from\ day\ 1|hustle\ voucher\ benefits\ from\ day\ 1|hustle\ voucher\ benefit\ starting\ day\ one|hustle\ voucher\ benefits\ starting\ day\ one|hustle\ voucher\ benefit\ after\ 90\ days\ of\ employment|hustle\ voucher\ benefits\ after\ 90\ days\ of\ employment|hustle\ voucher\ benefit\ provided\ to\ all\ team\ members|hustle\ voucher\ benefits\ provided\ to\ all\ team\ members|hustle\ voucher\ benefits\ for\ all\ team\ members|a\ hustle\ voucher\ benefit\ worth\ \$500|the\ hustle\ voucher\ benefit\ worth\ \$500|a\ hustle\ voucher\ benefits\ on\ offer|the\ hustle\ voucher\ benefits\ on\ offer|a\ hustle\ voucher\ benefit\ on\ offer\ now|the\ hustle\ voucher\ benefit\ on\ offer\ now|plus\ a\ hustle\ voucher\ benefit\ program|also\ a\ hustle\ voucher\ benefit\ program|hustle\ voucher\ benefit\ program\ on\ offer|hustle\ voucher\ benefits\ program\ on\ offer|hustle\ voucher\ benefit\ perk\ on\ offer|hustle\ voucher\ benefits\ perk\ on\ offer|hustle\ voucher\ benefit\ etc|hustle\ voucher\ benefits\ etc|hustle\ voucher\ benefit\ etc\.|hustle\ voucher\ benefits\ etc\.|hustle\ voucher\ benefit\ provided!|hustle\ voucher\ benefits\ provided!|hustle\ voucher\ benefit\ as\ standard|hustle\ voucher\ benefits\ as\ standard|hustle\ voucher\ benefit\ included\ now|hustle\ voucher\ benefits\ included\ now|hustle\ voucher\ benefit\ included\ daily|hustle\ voucher\ benefits\ included\ daily|hustle\ voucher\ benefit\ included\ weekly|hustle\ voucher\ benefits\ included\ weekly|hustle\ voucher\ benefit\ included\ monthly|hustle\ voucher\ benefits\ included\ monthly|hustle\ voucher\ benefit\ included\ today|hustle\ voucher\ benefits\ included\ today|hustle\ voucher\ benefit\ provided\ now|hustle\ voucher\ benefits\ provided\ now|hustle\ voucher\ benefit\ provided\ daily|hustle\ voucher\ benefits\ provided\ daily|hustle\ voucher\ benefit\ provided\ today|hustle\ voucher\ benefits\ provided\ today|a\ hustle\ voucher\ benefit!|a\ hustle\ voucher\ benefits!|the\ hustle\ voucher\ benefit!|a\ hustle\ voucher\ benefit\ included\ now|the\ hustle\ voucher\ benefit\ included\ now|a\ hustle\ voucher\ benefit\ etc|the\ hustle\ voucher\ benefit\ etc|hustle\-voucher\-benefit\ etc|hustle\-voucher\-benefits\ etc|hustle\-voucher\-benefit\ included\ now|hustle\-voucher\-benefits\ included\ now|hustle\ voucher\ benefit\ upon\ hire|hustle\ voucher\ benefits\ upon\ hire|hustle\ voucher\ benefit\ on\ hire|hustle\ voucher\ benefits\ on\ hire|hustle\ voucher\ benefit\ at\ hire|hustle\ voucher\ benefits\ at\ hire|hustle\ voucher\ benefit\ upon\ hiring|hustle\ voucher\ benefits\ upon\ hiring|hustle\ voucher\ benefit\ when\ hired|hustle\ voucher\ benefits\ when\ hired|hustle\ voucher\ benefit\ after\ hiring|hustle\ voucher\ benefits\ after\ hiring|hustle\ voucher\ benefit\ upon\ starting|hustle\ voucher\ benefits\ upon\ starting|hustle\ voucher\ benefit\ on\ starting|hustle\ voucher\ benefits\ on\ starting|hustle\ voucher\ benefit\ upon\ joining\ us|hustle\ voucher\ benefits\ upon\ joining\ us|hustle\ voucher\ benefit\ upon\ employment|hustle\ voucher\ benefits\ upon\ employment|hustle\ voucher\ benefit\ on\ employment|hustle\ voucher\ benefits\ on\ employment|hustle\ voucher\ benefit\ from\ hire|hustle\ voucher\ benefits\ from\ hire|hustle\ voucher\ benefit\ upon\ onboarding|hustle\ voucher\ benefits\ upon\ onboarding|hustle\ voucher\ benefit\ after\ onboarding|hustle\ voucher\ benefits\ after\ onboarding|hustle\ voucher\ benefit\ upon\ acceptance|hustle\ voucher\ benefits\ upon\ acceptance|hustle\ voucher\ benefit\ on\ acceptance|hustle\ voucher\ benefits\ on\ acceptance|a\ hustle\ voucher\ benefit\ upon\ hire|the\ hustle\ voucher\ benefit\ upon\ hire|hustle\-voucher\-benefit\ upon\ hire|hustle\-voucher\-benefits\ upon\ hire|hustle\ voucher\ benefit\ effective\ immediately|hustle\ voucher\ benefits\ effective\ immediately|hustle\ voucher\ benefit\ effective\ on\ hire|hustle\ voucher\ benefits\ effective\ on\ hire|hustle\ voucher\ benefit\ effective\ upon\ hire|hustle\ voucher\ benefits\ effective\ upon\ hire|hustle\ voucher\ benefit\ starting\ immediately|hustle\ voucher\ benefits\ starting\ immediately|hustle\ voucher\ benefit\ available\ immediately|hustle\ voucher\ benefits\ available\ immediately|hustle\ voucher\ benefit\ from\ the\ start|hustle\ voucher\ benefits\ from\ the\ start|hustle\ voucher\ benefit\ right\ away|hustle\ voucher\ benefits\ right\ away|hustle\ voucher\ benefit\ on\ day\ one|hustle\ voucher\ benefits\ on\ day\ one|hustle\ voucher\ benefit\ from\ your\ first\ day|hustle\ voucher\ benefits\ from\ your\ first\ day|hustle\ voucher\ benefit\ on\ your\ first\ day|hustle\ voucher\ benefits\ on\ your\ first\ day|hustle\ voucher\ benefit\ from\ your\ start\ date|hustle\ voucher\ benefits\ from\ your\ start\ date|hustle\ voucher\ benefit\ on\ your\ start\ date|hustle\ voucher\ benefits\ on\ your\ start\ date|hustle\ voucher\ benefit\ upon\ your\ start\ date|hustle\ voucher\ benefits\ upon\ your\ start\ date|hustle\ voucher\ benefit\ effective\ day\ one|hustle\ voucher\ benefits\ effective\ day\ one|hustle\ voucher\ benefit\ starting\ day\ 1|hustle\ voucher\ benefits\ starting\ day\ 1|hustle\ voucher\ benefit\ from\ the\ first\ day|hustle\ voucher\ benefits\ from\ the\ first\ day|a\ hustle\ voucher\ benefit\ effective\ immediately|the\ hustle\ voucher\ benefit\ effective\ immediately|hustle\-voucher\-benefit\ effective\ immediately|hustle\-voucher\-benefits\ effective\ immediately|hustle\ voucher\ benefit\ on\ request|hustle\ voucher\ benefits\ on\ request|hustle\ voucher\ benefit\ upon\ request|hustle\ voucher\ benefits\ upon\ request|hustle\ voucher\ benefit\ by\ request|hustle\ voucher\ benefits\ by\ request|hustle\ voucher\ benefit\ available\ on\ request|hustle\ voucher\ benefits\ available\ on\ request|hustle\ voucher\ benefit\ available\ upon\ request|hustle\ voucher\ benefits\ available\ upon\ request|hustle\ voucher\ benefit\ on\ demand|hustle\ voucher\ benefits\ on\ demand|hustle\ voucher\ benefit\ upon\ demand|hustle\ voucher\ benefits\ upon\ demand|hustle\ voucher\ benefit\ by\ demand|hustle\ voucher\ benefits\ by\ demand|hustle\ voucher\ benefit\ available\ on\ demand|hustle\ voucher\ benefits\ available\ on\ demand|hustle\ voucher\ benefit\ when\ requested|hustle\ voucher\ benefits\ when\ requested|hustle\ voucher\ benefit\ if\ requested|hustle\ voucher\ benefits\ if\ requested|hustle\ voucher\ benefit\ as\ requested|hustle\ voucher\ benefits\ as\ requested|hustle\ voucher\ benefit\ on\ application|hustle\ voucher\ benefits\ on\ application|hustle\ voucher\ benefit\ upon\ application|hustle\ voucher\ benefits\ upon\ application|hustle\ voucher\ benefit\ by\ application|hustle\ voucher\ benefits\ by\ application|hustle\ voucher\ benefit\ when\ you\ apply|hustle\ voucher\ benefits\ when\ you\ apply|a\ hustle\ voucher\ benefit\ on\ request|the\ hustle\ voucher\ benefit\ on\ request|hustle\-voucher\-benefit\ on\ request|hustle\-voucher\-benefits\ on\ request|hustle\ voucher\ benefit\ tax\-free|hustle\ voucher\ benefits\ tax\-free|hustle\ voucher\ benefit\ tax\ free|hustle\ voucher\ benefits\ tax\ free|hustle\ voucher\ benefit\ pre\-tax|hustle\ voucher\ benefits\ pre\-tax|hustle\ voucher\ benefit\ post\-tax|hustle\ voucher\ benefits\ post\-tax|hustle\ voucher\ benefit\ after\ tax|hustle\ voucher\ benefits\ after\ tax|hustle\ voucher\ benefit\ before\ tax|hustle\ voucher\ benefits\ before\ tax|hustle\ voucher\ benefit\ tax\ exempt|hustle\ voucher\ benefits\ tax\ exempt|hustle\ voucher\ benefit\ tax\-exempt|hustle\ voucher\ benefits\ tax\-exempt|hustle\ voucher\ benefit\ grossed\ up|hustle\ voucher\ benefits\ grossed\ up|hustle\ voucher\ benefit\ net\ of\ tax|hustle\ voucher\ benefits\ net\ of\ tax|hustle\ voucher\ benefit\ tax\ advantaged|hustle\ voucher\ benefits\ tax\ advantaged|hustle\ voucher\ benefit\ tax\-advantaged|hustle\ voucher\ benefits\ tax\-advantaged|hustle\ voucher\ benefit\ with\ tax\ relief|hustle\ voucher\ benefits\ with\ tax\ relief|hustle\ voucher\ benefit\ including\ tax\ relief|hustle\ voucher\ benefits\ including\ tax\ relief|hustle\ voucher\ benefit\ tax\ deductible|hustle\ voucher\ benefits\ tax\ deductible|hustle\ voucher\ benefit\ tax\-deductible|hustle\ voucher\ benefits\ tax\-deductible|a\ hustle\ voucher\ benefit\ tax\-free|the\ hustle\ voucher\ benefit\ tax\-free|hustle\-voucher\-benefit\ tax\-free|hustle\-voucher\-benefits\ tax\-free|hustle\ voucher\ benefit\ paid\ in\ cash|hustle\ voucher\ benefits\ paid\ in\ cash|hustle\ voucher\ benefit\ paid\ by\ card|hustle\ voucher\ benefits\ paid\ by\ card|hustle\ voucher\ benefit\ paid\ via\ payroll|hustle\ voucher\ benefits\ paid\ via\ payroll|hustle\ voucher\ benefit\ in\ cash|hustle\ voucher\ benefits\ in\ cash|hustle\ voucher\ benefit\ by\ cheque|hustle\ voucher\ benefits\ by\ cheque|hustle\ voucher\ benefit\ by\ check|hustle\ voucher\ benefits\ by\ check|hustle\ voucher\ benefit\ via\ bank\ transfer|hustle\ voucher\ benefits\ via\ bank\ transfer|hustle\ voucher\ benefit\ by\ bank\ transfer|hustle\ voucher\ benefits\ by\ bank\ transfer|hustle\ voucher\ benefit\ direct\ deposit|hustle\ voucher\ benefits\ direct\ deposit|hustle\ voucher\ benefit\ in\ advance|hustle\ voucher\ benefits\ in\ advance|hustle\ voucher\ benefit\ in\ arrears|hustle\ voucher\ benefits\ in\ arrears|hustle\ voucher\ benefit\ upfront|hustle\ voucher\ benefits\ upfront|hustle\ voucher\ benefit\ on\ payday|hustle\ voucher\ benefits\ on\ payday|hustle\ voucher\ benefit\ paid\ monthly|hustle\ voucher\ benefits\ paid\ monthly|hustle\ voucher\ benefit\ paid\ weekly|hustle\ voucher\ benefits\ paid\ weekly|hustle\ voucher\ benefit\ paid\ annually|hustle\ voucher\ benefits\ paid\ annually|a\ hustle\ voucher\ benefit\ paid\ in\ cash|the\ hustle\ voucher\ benefit\ paid\ in\ cash|hustle\-voucher\-benefit\ paid\ in\ cash|hustle\-voucher\-benefits\ paid\ in\ cash|hustle\ voucher\ benefit\ subject\ to\ approval|hustle\ voucher\ benefits\ subject\ to\ approval|hustle\ voucher\ benefit\ upon\ approval|hustle\ voucher\ benefits\ upon\ approval|hustle\ voucher\ benefit\ after\ approval|hustle\ voucher\ benefits\ after\ approval|hustle\ voucher\ benefit\ with\ manager\ approval|hustle\ voucher\ benefits\ with\ manager\ approval|hustle\ voucher\ benefit\ subject\ to\ eligibility|hustle\ voucher\ benefits\ subject\ to\ eligibility|hustle\ voucher\ benefit\ if\ eligible|hustle\ voucher\ benefits\ if\ eligible|hustle\ voucher\ benefit\ when\ eligible|hustle\ voucher\ benefits\ when\ eligible|hustle\ voucher\ benefit\ for\ eligible\ employees|hustle\ voucher\ benefits\ for\ eligible\ employees|hustle\ voucher\ benefit\ for\ eligible\ staff|hustle\ voucher\ benefits\ for\ eligible\ staff|hustle\ voucher\ benefit\ while\ supplies\ last|hustle\ voucher\ benefits\ while\ supplies\ last|hustle\ voucher\ benefit\ limited\ availability|hustle\ voucher\ benefits\ limited\ availability|hustle\ voucher\ benefit\ first\ come\ first\ served|hustle\ voucher\ benefits\ first\ come\ first\ served|hustle\ voucher\ benefit\ subject\ to\ change|hustle\ voucher\ benefits\ subject\ to\ change|hustle\ voucher\ benefit\ may\ change|hustle\ voucher\ benefits\ may\ change|hustle\ voucher\ benefit\ at\ company\ discretion|hustle\ voucher\ benefits\ at\ company\ discretion|hustle\ voucher\ benefit\ with\ approval|hustle\ voucher\ benefits\ with\ approval|a\ hustle\ voucher\ benefit\ subject\ to\ approval|the\ hustle\ voucher\ benefit\ subject\ to\ approval|hustle\-voucher\-benefit\ subject\ to\ approval|hustle\-voucher\-benefits\ subject\ to\ approval)[.!)]?$/.test(x));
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
