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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:passepied\ credit\ benefit|passepied\ credit\ benefit\ program|passepied\ credit\ provided\ benefit|passepied\ credit\ allowance\ benefit|passepied\ credit\ stipend\ benefit|passepied\ credit\ coverage\ benefit|passepied\ credit\ perk\ benefit\ program|passepied\ credit\ access\ benefit\ program|passepied\ credit\ benefit\ provided|employee\ passepied\ credit\ benefit|passepied\ credit\ benefits|passepied\ credit\ benefit\ included|passepied\ credit\ benefit\ package|includes\ passepied\ credit\ benefit|free\ passepied\ credit\ benefit|passepied\ credit\ benefit\-program|passepied\-credit\ benefit\-program|passepied\ credit\ benefit\ plan|passepied\ credit\ benefit\ offered|passepied\ credit\ benefits\ program|passepied\ credit\-benefit|passepied\-credit\ benefit|passepied\-credit\-benefit|passepied\ credit\-benefit\ program|passepied\ credit\ benefits\ package|employee\ passepied\ credit\ benefits|passepied\ credit\ benefits\ included|passepied\-credit\ benefits|passepied\ credit\ benefits\ plan|passepied\ credit\ benefits\ offered|includes\ passepied\ credit\ benefits|free\ passepied\ credit\ benefits|a\ passepied\ credit\ benefit|the\ passepied\ credit\ benefit|\(passepied\ credit\ benefit\)|passepied\ credit\ benefit\?|passepied\ credit\ benefit:|passepied–credit\ benefit|a\ passepied\ credit\ benefits|the\ passepied\ credit\ benefits|free\ passepied\ credit\ benefits\ program|free\ passepied\ credit\ benefit\ program|passepied\ credit\ benefit\ available|passepied\ credit\ benefits\ available|our\ passepied\ credit\ benefit|with\ passepied\ credit\ benefit|passepied\ credit–benefit|passepied\ credit\ benefit\ for\ employees|passepied\ credit\ benefits\ for\ employees|passepied\ credit\ benefit\ for\ staff|passepied\ credit\ benefits\ for\ staff|passepied\ credit\ benefit\ for\ all\ staff|passepied\ credit\ benefits\ for\ all\ staff|passepied—credit\ benefit|passepied\ credit—benefit|passepied—credit\ benefits|passepied\ credit—benefits|passepied–credit\ benefits|passepied\ credit–benefits|passepied\ credit\-benefits|passepied\-credit\-benefits|passepied\ credit\-benefits\ program|passepied\-credit\ benefits\ program|passepied\ credit\ benefit\ for\ all\ employees|passepied\ credit\ benefits\ for\ all\ employees|passepied\-credit\ benefit\ program|passepied\-credit\ benefit\ plan|passepied\-credit\ benefits\ plan|passepied\ credit\ benefit\ programs|passepied\ credit\ benefits\ programs|passepied\ credit\ benefits\-program|passepied–credit\ benefit\ program|passepied—credit\ benefit\ program|a\ passepied\ credit\ benefit\ program|the\ passepied\ credit\ benefit\ program|a\ passepied\ credit\ benefits\ program|passepied–credit–benefit|passepied–credit–benefits|passepied—credit—benefit|passepied\ credit\ benefit\ for\ team|passepied\ credit\ benefits\ for\ team|passepied\ credit\ benefit\ for\ the\ team|passepied\ credit\ benefits\ for\ the\ team|including\ passepied\ credit\ benefit|including\ passepied\ credit\ benefits|includes\ a\ passepied\ credit\ benefit|includes\ the\ passepied\ credit\ benefit|including\ a\ passepied\ credit\ benefit|including\ the\ passepied\ credit\ benefit|your\ passepied\ credit\ benefit|passepied\ credit\ benefit\ packages|passepied\ credit\ benefit\ plans|passepied\ credit\ benefits\ packages|passepied\ credit\ benefits\ plans|passepied\ credit\ benefit\ for\ everyone|passepied\ credit\ benefits\ for\ everyone|passepied\ credit\ benefit\ for\ members|passepied\ credit\ benefit\ for\ workers|passepied—credit—benefits|passepied\ credit\ benefit\ for\ colleagues|passepied\ credit\ benefits\ for\ colleagues|passepied\ credit\ benefit\ for\ teammates|passepied\ credit\ benefits\ for\ teammates|passepied\ credit\ benefits\ for\ workers|passepied\ credit\ benefit\ for\ all\ workers|passepied\ credit\ benefit\ for\ personnel|passepied\ credit\ benefits\ for\ personnel|passepied\ credit\ benefit\ for\ all\ members|passepied\ credit\ benefit\ program\ for\ employees|passepied\ credit\ benefits\ program\ for\ employees|passepied\ credit\ benefit\ plan\ for\ staff|passepied\ credit\ benefits\ plan\ for\ staff|passepied\ credit\ benefit\ program\ for\ staff|passepied\ credit\ benefit\ plan\ for\ employees|passepied\ credit\ benefits\ program\ for\ staff|passepied\ credit\ benefits\ plan\ for\ employees|passepied\ credit\ benefit\ for\ our\ staff|passepied\ credit\ benefits\ for\ our\ staff|passepied\ credit\ benefit\ for\ our\ team|passepied\ credit\ benefits\ for\ our\ team|passepied\ credit\ benefit\ for\ our\ employees|employee\ passepied\ credit\ benefit\ program|employee\ passepied\ credit\ benefits\ program|employee\ passepied\ credit\ benefit\ plan|employees\ passepied\ credit\ benefit\ program|staff\ passepied\ credit\ benefit\ program|monthly\ passepied\ credit\ benefit|monthly\ passepied\ credit\ benefits|monthly\ passepied\ credit\ benefit\ program|monthly\ passepied\ credit\ benefits\ program|monthly\ passepied\ credit\ benefit\ plan|monthly\ passepied\ credit\ benefits\ plan|free\ passepied\ credit\ benefit\ plan|free\ passepied\ credit\ benefits\ plan|passepied\ credit\ benefit\ plan\ provided|passepied\ credit\ benefits\ plan\ provided|passepied\ credit\ benefit\ program\ provided|passepied\ credit\ benefit\ package\ provided|our\ passepied\ credit\ benefits|passepied\-credit\ benefit\ for\ staff|passepied\-credit\ benefits\ for\ staff|passepied\-credit\ benefit\ for\ employees|passepied\-credit\ benefit\ for\ team|passepied\-credit\ benefit\ for\ all\ employees|passepied\-credit\ benefit\ for\ all\ staff|passepied\ credit\ benefit\ for\ contractors|passepied\ credit\ benefits\ for\ contractors|passepied\ credit\ benefit\ scheme|passepied\ credit\ benefits\ scheme|a\ passepied\-credit\-benefit|a\ passepied\-credit\ benefit|a\ passepied\ credit\-benefit|the\ passepied\-credit\-benefit|the\ passepied\-credit\ benefits|the\ passepied\ credit\-benefits|the\ passepied\-credit\-benefits|passepied\-credit\ benefits\ programs|passepied\-credit\-benefits\ programs|passepied\ credit\-benefits\ programs|annual\ passepied\ credit\ benefit|annual\ passepied\ credit\ benefits|annual\ passepied\ credit\ benefit\ program|annual\ passepied\ credit\ benefit\ plan|passepied\ credit\ benefit\ for\ interns|passepied\ credit\ benefits\ for\ interns|passepied\ credit\ benefit\ program\ for\ interns|generous\ passepied\ credit\ benefit|generous\ passepied\ credit\ benefits|passepied\ credit\ benefit\ for\ you|passepied\ credit\ benefits\ for\ you|with\ a\ passepied\ credit\ benefit|with\ a\ passepied\ credit\ benefits|passepied\ credit\ benefit\ program\ for\ team|passepied\ credit\ benefits\ program\ for\ team|passepied\ credit\ benefit\ plan\ for\ team|passepied\ credit\ benefits\ plan\ for\ team|passepied\ credit\ benefit\ program\ for\ the\ team|passepied\ credit\ benefit\ plan\ for\ the\ team|passepied\ credit\ benefit\ program\ for\ our\ team|passepied\ credit\ benefit\ plan\ for\ our\ team|passepied\ credit\ benefit\ package\ for\ team|passepied\ credit\ benefits\ package\ for\ team|passepied\ credit\ benefit\ programs\ for\ team|passepied\ credit\ benefit\ plans\ for\ team|passepied\ credit\ benefit\ for\ new\ hires|passepied\ credit\ benefits\ for\ new\ hires|passepied\ credit\ benefit\ program\ for\ new\ hires|quarterly\ passepied\ credit\ benefit|quarterly\ passepied\ credit\ benefits|quarterly\ passepied\ credit\ benefit\ program|quarterly\ passepied\ credit\ benefit\ plan|passepied\ credits\ benefit|passepied\ credits\ benefits|passepied\ credit\ benefit\ monthly|passepied\ credit\ benefits\ monthly|wellness\ passepied\ credit\ benefit|passepied\ credit\ benefit\.\.\.|passepied\ credit\ benefit\ program\ for\ all\ employees|passepied\ credit\ benefit\ plan\ for\ all\ staff|passepied\ credit\ benefit\ package\ for\ employees|passepied\ credit\ benefit\ program\ for\ contractors|passepied\ credit\ benefit\ scheme\ for\ employees|passepied\ credit\ benefit\ for\ all\ team\ members|passepied\ credit\ benefit\ available\ for\ employees|passepied\ credit\ benefit\ included\ for\ staff|passepied\ credit\ benefit\ stipend|passepied\ credit\ benefit\ of\ \$100|passepied\ credit\ benefits\ program\ for\ all\ employees|passepied\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ passepied\ credit\ benefit|free\ monthly\ passepied\ credit\ benefits|monthly\ free\ passepied\ credit\ benefit|free\ weekly\ passepied\ credit\ benefit|free\ annual\ passepied\ credit\ benefit|free\ quarterly\ passepied\ credit\ benefit|weekly\ passepied\ credit\ benefit|weekly\ passepied\ credit\ benefits|daily\ passepied\ credit\ benefit|daily\ passepied\ credit\ benefits|generous\ passepied\ credit\ benefit\ program|generous\ passepied\ credit\ benefits\ program|generous\ passepied\ credit\ benefit\ plan|generous\ passepied\ credit\ benefit\ package|monthly\ passepied\ credit\ benefit\ package|monthly\ passepied\ credit\ benefits\ package|annual\ passepied\ credit\ benefit\ package|quarterly\ passepied\ credit\ benefit\ package|weekly\ passepied\ credit\ benefit\ package|monthly\ passepied\ credit\ stipend\ benefit|passepied\ credit\ benefit\ entitlement|passepied\ credit\ benefits\ entitlement|passepied\ credit\ benefit\ offer|passepied\ credit\ benefits\ offer|passepied\ credit\ benefit\ perk|passepied\ credit\ benefits\ perk|passepied\ credit\ benefit\ available\ for\ staff|passepied\ credit\ benefit\ \(included\)|passepied\ credit\ benefits\ \(included\)|free\ passepied\ credit\ benefit\ for\ staff|free\ passepied\ credit\ benefits\ for\ staff|free\ passepied\ credit\ benefit\ for\ employees|free\ passepied\ credit\ benefits\ for\ employees|free\ passepied\ credit\ benefit\ for\ team|free\ passepied\ credit\ benefit\ for\ all\ staff|free\ passepied\ credit\ benefit\ for\ our\ staff|free\ passepied\ credit\ benefit\ for\ our\ team|our\ passepied\ credit\ benefit\ program|our\ passepied\ credit\ benefits\ program|our\ passepied\ credit\ benefit\ plan|our\ passepied\ credit\ benefits\ plan|our\ passepied\ credit\ benefit\ package|our\ passepied\ credit\ benefits\ package|your\ passepied\ credit\ benefit\ program|your\ passepied\ credit\ benefit\ plan|passepied\ credit\ benefit\ for\ remote\ staff|passepied\ credit\ benefits\ for\ remote\ staff|passepied\ credit\ benefit\ for\ remote\ employees|passepied\ credit\ benefits\ for\ remote\ employees|passepied\ credit\ benefit\ for\ remote\ team|passepied\ credit\ benefit\ for\ remote\ workers|passepied\ credit\ benefit\ for\ remote\ team\ members|remote\ passepied\ credit\ benefit|remote\ passepied\ credit\ benefits|remote\ passepied\ credit\ benefit\ program|passepied\ credit\ benefit\ for\ hybrid\ staff|passepied\ credit\ benefit\ for\ hybrid\ employees|hybrid\ passepied\ credit\ benefit|passepied\ credit\ benefit\ for\ on\-site\ staff|staff\ passepied\ credit\ benefit|staff\ passepied\ credit\ benefits|passepied\ credit\ benefit\ schemes|passepied\ credit\ benefits\ schemes|passepied\ credit\ benefit\ of\ \$50|passepied\ credit\ benefits\ of\ \$50|passepied\ credit\ benefit\ of\ \$25|passepied\ credit\ benefit\ of\ \$200|monthly\ free\ passepied\ credit\ benefits|free\ monthly\ passepied\ credit\ benefit\ program|with\ passepied\ credit\ benefits|with\ the\ passepied\ credit\ benefit|with\ the\ passepied\ credit\ benefits|our\ passepied\ credit\ benefit\ for\ staff|our\ passepied\ credit\ benefits\ for\ staff|our\ passepied\ credit\ benefit\ for\ employees|our\ passepied\ credit\ benefit\ for\ team|your\ passepied\ credit\ benefit\ for\ staff|passepied\ credit\ benefits\ provided|passepied\ credit\ benefit\ provided\ for\ staff|weekly\ passepied\ credit\ benefit\ program|weekly\ passepied\ credit\ benefits\ program|weekly\ passepied\ credit\ benefit\ plan|daily\ passepied\ credit\ benefit\ program|passepied\ credit\ benefit\ for\ part\-timers|passepied\ credit\ benefits\ for\ part\-timers|passepied\ credit\ benefit\ for\ part\-time\ staff|passepied\ credit\ benefit\ for\ full\-time\ staff|complimentary\ passepied\ credit\ benefit|complimentary\ passepied\ credit\ benefits|passepied\ credit\ benefit\ for\ vendors|passepied\ credit\ benefits\ for\ vendors|passepied\ credit\ benefit\ onsite|passepied\ credit\ benefits\ onsite|passepied\ credit\ benefit\ on\-site|passepied\ credit\ benefit\ for\ seasonal\ staff|passepied\ credit\ benefits\ for\ seasonal\ staff|passepied\ credit\ benefit\ for\ temporary\ staff|passepied\ credit\ benefits\ for\ temporary\ staff|passepied\ credit\ benefit\ for\ contract\ staff|passepied\ credit\ benefits\ for\ contract\ staff|passepied\ credit\ benefits\ for\ on\-site\ staff|passepied\ credit\ benefits\ for\ on\-site\ employees|passepied\ credit\ benefits\ for\ hybrid\ staff|passepied\ credit\ benefits\ for\ hybrid\ employees|passepied\ credit\ benefit\ for\ hybrid\ team|passepied\ credit\ benefits\ for\ hybrid\ team|passepied\ credit\ benefits\ for\ remote\ workers|passepied\ credit\ benefit\ for\ on\-site\ team|passepied\ credit\ benefits\ for\ on\-site\ team|passepied\ credit\ benefit\ for\ on\-site\ workers|passepied\ credit\ benefits\ for\ on\-site\ workers|passepied\ credit\ benefit\ included\ for\ everyone|passepied\ credit\ benefits\ included\ for\ everyone|passepied\ credit\ benefit\ \(free\)|passepied\ credit\ benefits\ \(free\)|passepied\ credit\ benefit\ for\ seasonal\ employees|passepied\ credit\ benefit\ for\ temporary\ employees|seasonal\ passepied\ credit\ benefit|temporary\ passepied\ credit\ benefit|passepied\ credit\ benefit\ for\ seasonal\ workers|passepied\ credit\ benefits\ for\ seasonal\ workers|passepied\ credit\ benefit\ for\ contract\ workers|passepied\ credit\ benefits\ for\ contract\ workers|passepied\ credit\ benefit\ for\ hybrid\ workers|passepied\ credit\ benefits\ for\ hybrid\ workers|passepied\ credit\ benefits\ for\ all\ workers|passepied\ credit\ benefit\ options|passepied\ credit\ benefits\ options|passepied\ credit\ benefit\ option|passepied\ credit\ benefit\ for\ volunteers|passepied\ credit\ benefits\ for\ volunteers|passepied\ credit\ benefits\?|passepied\ credit\ benefits:|passepied\ credit\ benefits\.|passepied\ credit\ benefits!|passepied\ credit\ benefits\)|passepied\ credit\ benefit\ included\ for\ all|employees\ passepied\ credit\ benefit|employees\ passepied\ credit\ benefits|a\ passepied\ credit\ benefit\ for\ employees|a\ passepied\ credit\ benefit\ for\ staff|the\ passepied\ credit\ benefit\ for\ employees|the\ passepied\ credit\ benefit\ for\ staff|passepied\ credit\ benefit\ for\ the\ whole\ team|passepied\ credit\ benefits\ for\ the\ whole\ team|passepied\ credit\ benefit\ for\ everybody|passepied\ credit\ benefits\ for\ everybody|paid\ passepied\ credit\ benefit|paid\ passepied\ credit\ benefits|passepied\ credit\ benefit\ reimbursement|passepied\ credit\ benefits\ reimbursement|passepied\ credit\ benefit\ for\ new\ staff|passepied\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ passepied\ credit\ benefit|includes\ generous\ passepied\ credit\ benefit|passepied\ credit\ benefit\ for\ new\ employees|passepied\ credit\ benefits\ for\ new\ employees|passepied\ credit\ benefit\ for\ all|passepied\ credit\ benefits\ for\ all|passepied\ credit\ benefit\ for\ the\ staff|passepied\ credit\ benefits\ for\ the\ staff|passepied\ credit\ benefit\ for\ the\ employees|passepied\ credit\ benefits\ for\ the\ employees|passepied\ credit\ benefit\ for\ people|passepied\ credit\ benefits\ for\ people|passepied\ credit\ benefit\ for\ the\ office|passepied\ credit\ benefits\ for\ the\ office|offers\ passepied\ credit\ benefit|offers\ passepied\ credit\ benefits|passepied\ credit\ benefit\ at\ no\ cost|passepied\ credit\ benefits\ at\ no\ cost|passepied\ credit\ benefit\ annually|passepied\ credit\ benefits\ annually|passepied\ credit\ benefit\ yearly|passepied\ credit\ benefits\ yearly|passepied\ credit\ benefit\ for\ staff\ members|passepied\ credit\ benefits\ for\ staff\ members|passepied\ credit\ benefit\ of\ \$75|passepied\ credit\ benefit\ of\ \$150|passepied\ credit\ benefit\ of\ \$1000|yearly\ passepied\ credit\ benefit|yearly\ passepied\ credit\ benefits|we\ offer\ a\ passepied\ credit\ benefit|we\ offer\ passepied\ credit\ benefit|passepied\ credit\ benefit\ applies|passepied\ credit\ benefits\ apply|passepied\ credit\ benefit\ eligibility|passepied\ credit\ benefits\ eligibility|passepied\ credit\ benefit\ for\ freelancers|passepied\ credit\ benefits\ for\ freelancers|passepied\ credit\ benefit\ for\ gig\ workers|passepied\ credit\ benefit\ for\ shift\ workers|passepied\ credit\ benefit\ for\ night\ staff|passepied\ credit\ benefit\ for\ weekend\ staff|passepied\ credit\ benefit\ for\ hourly\ staff|passepied\ credit\ benefit\ for\ managers|passepied\ credit\ benefit\ for\ directors|passepied\ credit\ benefit\ for\ drivers|passepied\ credit\ benefit\ for\ nurses|passepied\ credit\ benefit\ for\ trainees|passepied\ credit\ benefit\ for\ part\-time\ workers|passepied\ credit\ benefits\ for\ part\-time\ workers|passepied\ credit\ benefit\ for\ full\-time\ workers|passepied\ credit\ benefits\ for\ full\-time\ workers|passepied\ credit\ benefit\ for\ our\ contractors|passepied\ credit\ benefits\ for\ our\ contractors|passepied\ credit\ benefit\ of\ \$250|passepied\ credit\ benefit\ of\ \$300|passepied\ credit\ benefit\ worth\ \$100|passepied\ credit\ benefit\ worth\ \$500|passepied\ credit\ benefit\ up\ to\ \$100|passepied\ credit\ benefits\ up\ to\ \$100|passepied\ credit\ benefit\ \(monthly\)|passepied\ credit\ benefits\ \(monthly\)|passepied\ credit\ benefit\ \(remote\)|passepied\ credit\ benefit\ \(for\ employees\)|passepied\ credit\ benefit\ subsidy|passepied\ credit\ benefit\ discount|passepied\ credit\ benefit\ voucher|subsidized\ passepied\ credit\ benefit|subsidized\ passepied\ credit\ benefits|company\ passepied\ credit\ benefit|company\ passepied\ credit\ benefits|passepied\ credit\ benefit\ –\ program|passepied\ credit\ benefit\ –\ included|passepied\ credit\ benefit!!|passepied\ credit\ benefits!!|passepied\ credit\ benefit!\?|passepied\ credit\ benefit\ for\ students|passepied\ credit\ benefits\ for\ students|passepied\ credit\ benefit\ for\ learners|passepied\ credit\ benefits\ for\ learners|passepied\ credit\ benefit\ for\ pupils|passepied\ credit\ benefit\ for\ teachers|passepied\ credit\ benefit\ for\ parents|passepied\ credit\ benefit\ for\ graduates|passepied\ credit\ benefit\ for\ alumni|passepied\ credit\ benefit\ for\ a\ student|student\ passepied\ credit\ benefit|student\ passepied\ credit\ benefits|passepied\ credit\ benefit\ credit|passepied\ credit\ benefits\ credit|passepied\ credit\ benefit\ credits|passepied\ credit\ benefit\ worth\ \$250|passepied\ credit\ benefits\ worth\ \$250|passepied\ credit\ benefit\ worth\ \$50|passepied\ credit\ benefit\ worth\ \$200|passepied\ credit\ benefit\ worth\ \$75|passepied\ credit\ benefit\ worth\ \$150|passepied\ credit\ benefit\ of\ \$500|passepied\ credit\ benefits\ of\ \$500|passepied\ credit\ benefit\ up\ to\ \$250|passepied\ credit\ benefits\ up\ to\ \$250|passepied\ credit\ benefit\ allowance|passepied\ credit\ benefits\ allowance|passepied\ credit\ benefit\ cashback|passepied\ credit\ benefit\ rebate|passepied\ credit\ benefit\ refund|passepied\ credit\ benefit\-programs|passepied\ credit\ benefits\-programs|passepied\ credit\ benefit\-plans|passepied\ credit\ benefit\-packages|passepied\ credit\ benefit–program|passepied\ credit\ benefit–programs|passepied\ credit\ benefit–plan|passepied\ credit\ benefit–plans|passepied\ credit\ benefit–package|passepied\ credit\ benefit–packages|passepied\ credit\ benefits–program|passepied\ credit\ benefits–programs|passepied\ credit\ benefit—program|passepied\ credit\ benefit—programs|passepied\ credit\ benefit—plan|passepied\ credit\ benefit—package|passepied\ credit\ benefit\ \(staff\)|passepied\ credit\ benefits\ \(staff\)|passepied\ credit\ benefit\ \(employees\)|passepied\ credit\ benefit\ \(team\)|passepied\ credit\ benefit\ \(all\ staff\)|passepied\ credit\ benefit\ \(everyone\)|passepied\ credit\ benefit\ \(for\ staff\)|no\ passepied\ credit\ benefit|no\ passepied\ credit\ benefits|passepied\ credit\ benefit\ policy|passepied\ credit\ benefits\ policy|passepied\ credit\ benefit\ policies|passepied\ credit\ benefits–plan|passepied\ credit\ benefits–plans|passepied\ credit\ benefits–package|passepied\ credit\ benefits–packages|passepied\ credit\ benefits—program|passepied\ credit\ benefits—programs|passepied\ credit\ benefits—plan|passepied\ credit\ benefits—plans|passepied\ credit\ benefits—package|passepied\ credit\ benefits—packages|passepied\ credit\ benefit—plans|passepied\ credit\ benefit—packages|passepied\ credit\ benefit\-perk|passepied\ credit\ benefit\-perks|passepied\ credit\ benefits\-perk|passepied\ credit\ benefit\-scheme|passepied\ credit\ benefit\-schemes|passepied\ credit\ benefit\-option|passepied\ credit\ benefit\-options|passepied\ credit\ benefit\-policy|passepied\ credit\ benefit\-policies|passepied\ credit\ benefit\-entitlement|passepied\ credit\ benefit\-reimbursement|passepied\ credit\ benefit\-stipend|passepied\ credit\ benefit\-allowance|a\ passepied\ credit\ benefit\ plan|a\ passepied\ credit\ benefit\ plans|a\ passepied\ credit\ benefit\ package|a\ passepied\ credit\ benefit\ packages|a\ passepied\ credit\ benefits\ plan|a\ passepied\ credit\ benefits\ package|a\ passepied\ credit\ benefit\ perk|a\ passepied\ credit\ benefit\ scheme|a\ passepied\ credit\ benefit\ policy|the\ passepied\ credit\ benefit\ plan|the\ passepied\ credit\ benefit\ package|the\ passepied\ credit\ benefits\ plan|the\ passepied\ credit\ benefits\ package|the\ passepied\ credit\ benefit\ perk|the\ passepied\ credit\ benefit\ scheme|passepied\ credit\ benefit\ today|passepied\ credit\ benefits\ today|passepied\ credit\ benefit\ now|passepied\ credit\ benefits\ now|passepied\ credit\ benefit\ plan\ today|passepied\ credit\ benefit\ program\ today|passepied\ credit\ benefit\ of\ \$400|passepied\ credit\ benefits\ of\ \$400|passepied\ credit\ benefit\ worth\ \$400|passepied\ credit\ benefits\ worth\ \$400|passepied\ credit\ benefit\ up\ to\ \$400|passepied\ credit\ benefits\ up\ to\ \$400|passepied\ credit\ benefit\ of\ \$600|passepied\ credit\ benefits\ of\ \$600|passepied\ credit\ benefit\ worth\ \$600|passepied\ credit\ benefits\ worth\ \$600|passepied\ credit\ benefit\ up\ to\ \$600|passepied\ credit\ benefits\ up\ to\ \$600|passepied\ credit\ benefit\ of\ \$800|passepied\ credit\ benefits\ of\ \$800|passepied\ credit\ benefit\ worth\ \$800|passepied\ credit\ benefits\ worth\ \$800|passepied\ credit\ benefit\ up\ to\ \$800|passepied\ credit\ benefits\ up\ to\ \$800|passepied\ credit\ benefit\ for\ dads|passepied\ credit\ benefits\ for\ dads|passepied\ credit\ benefit\ for\ fathers|passepied\ credit\ benefits\ for\ fathers|passepied\ credit\ benefits\ for\ parents|passepied\ credit\ benefit\ for\ crew|passepied\ credit\ benefits\ for\ crew|passepied\ credit\ benefit\ for\ aides|passepied\ credit\ benefits\ for\ aides|passepied\ credit\ benefit\ for\ temps|passepied\ credit\ benefits\ for\ temps|passepied\ credit\ benefit\ for\ helpers|passepied\ credit\ benefits\ for\ helpers|passepied\ credit\ benefit\ for\ apprentices|passepied\ credit\ benefits\ for\ apprentices|passepied\ credit\ benefit\ for\ applicants|passepied\ credit\ benefits\ for\ applicants|passepied\ credit\ benefit\ for\ candidates|passepied\ credit\ benefits\ for\ candidates|passepied\ credit\ benefit\ for\ executives|passepied\ credit\ benefits\ for\ executives|passepied\ credit\ benefit\ bonus|passepied\ credit\ benefits\ bonus|passepied\ credit\ benefit\ grant|passepied\ credit\ benefits\ grant|passepied\ credit\ benefit\ points|passepied\ credit\ benefits\ points|passepied\ credit\ benefit\ reward|passepied\ credit\ benefits\ reward|passepied\ credit\ benefit\ coverage|passepied\ credit\ benefits\ coverage|passepied\ credit\ benefit\ fund|passepied\ credit\ benefits\ fund|passepied\ credit\ benefit\ support|passepied\ credit\ benefits\ support|additional\ passepied\ credit\ benefit|additional\ passepied\ credit\ benefits|extra\ passepied\ credit\ benefit|extra\ passepied\ credit\ benefits|passepied\ credit\ benefit\ \$400|passepied\ credit\ benefits\ \$400|passepied\ credit\ benefit\ \$600|passepied\ credit\ benefits\ \$600|passepied\ credit\ benefit\ \$800|passepied\ credit\ benefits\ \$800|passepied\ credit\ benefit\ \$900|passepied\ credit\ benefits\ \$900|passepied\ credit\ benefit\ of\ \$900|passepied\ credit\ benefits\ of\ \$900|passepied\ credit\ benefit\ worth\ \$900|passepied\ credit\ benefits\ worth\ \$900|passepied\ credit\ benefit\ up\ to\ \$900|passepied\ credit\ benefits\ up\ to\ \$900|passepied\ credit\ benefit\ for\ moms|passepied\ credit\ benefits\ for\ moms|passepied\ credit\ benefit\ for\ mothers|passepied\ credit\ benefits\ for\ mothers|passepied\ credit\ benefit\ for\ kids|passepied\ credit\ benefits\ for\ kids|passepied\ credit\ benefit\ for\ children|passepied\ credit\ benefits\ for\ children|passepied\ credit\ benefit\ for\ seniors|passepied\ credit\ benefits\ for\ seniors|passepied\ credit\ benefit\ for\ retirees|passepied\ credit\ benefits\ for\ retirees|passepied\ credit\ benefit\ for\ veterans|passepied\ credit\ benefits\ for\ veterans|passepied\ credit\ benefit\ for\ spouses|passepied\ credit\ benefits\ for\ spouses|passepied\ credit\ benefit\ for\ partners|passepied\ credit\ benefits\ for\ partners|passepied\ credit\ benefit\ for\ families|passepied\ credit\ benefits\ for\ families|passepied\ credit\ benefit\ for\ dependents|passepied\ credit\ benefits\ for\ dependents|passepied\ credit\ benefit\ card|passepied\ credit\ benefits\ card|passepied\ credit\ benefit\ pass|passepied\ credit\ benefits\ pass|passepied\ credit\ benefit\ access|passepied\ credit\ benefits\ access|passepied\ credit\ benefit\ entry|passepied\ credit\ benefits\ entry|passepied\ credit\ benefit\ \$1000|passepied\ credit\ benefits\ \$1000|passepied\ credit\ benefit\ worth\ \$1000|passepied\ credit\ benefits\ worth\ \$1000|passepied\ credit\ benefit\ up\ to\ \$1000|passepied\ credit\ benefits\ up\ to\ \$1000|passepied\ credit\ benefit\ \$125|passepied\ credit\ benefits\ \$125|passepied\ credit\ benefit\ \$175|passepied\ credit\ benefits\ \$175|passepied\ credit\ benefit\ for\ grandparents|passepied\ credit\ benefits\ for\ grandparents|passepied\ credit\ benefit\ for\ toddlers|passepied\ credit\ benefits\ for\ toddlers|passepied\ credit\ benefit\ for\ infants|passepied\ credit\ benefits\ for\ infants|passepied\ credit\ benefit\ for\ babies|passepied\ credit\ benefits\ for\ babies|passepied\ credit\ benefit\ for\ teens|passepied\ credit\ benefits\ for\ teens|passepied\ credit\ benefit\ for\ teenagers|passepied\ credit\ benefits\ for\ teenagers|passepied\ credit\ benefit\ for\ adults|passepied\ credit\ benefits\ for\ adults|passepied\ credit\ benefit\ for\ women|passepied\ credit\ benefits\ for\ women|passepied\ credit\ benefit\ for\ men|passepied\ credit\ benefits\ for\ men|passepied\ credit\ benefit\ for\ girls|passepied\ credit\ benefits\ for\ girls|passepied\ credit\ benefit\ for\ boys|passepied\ credit\ benefits\ for\ boys|passepied\ credit\ benefit\ ticket|passepied\ credit\ benefits\ ticket|passepied\ credit\ benefits\ voucher|passepied\ credit\ benefit\ membership|passepied\ credit\ benefits\ membership|passepied\ credit\ benefit\ subscription|passepied\ credit\ benefits\ subscription|passepied\ credit\ benefit\ \$1500|passepied\ credit\ benefits\ \$1500|passepied\ credit\ benefit\ worth\ \$1500|passepied\ credit\ benefits\ worth\ \$1500|passepied\ credit\ benefit\ up\ to\ \$1500|passepied\ credit\ benefits\ up\ to\ \$1500|passepied\ credit\ benefit\ \$225|passepied\ credit\ benefits\ \$225|passepied\ credit\ benefit\ \$275|passepied\ credit\ benefits\ \$275|passepied\ credit\ benefit\ is\ included|passepied\ credit\ benefits\ are\ included|passepied\ credit\ benefit\ is\ provided|passepied\ credit\ benefits\ are\ provided|passepied\ credit\ benefit\ \-\ included|passepied\ credit\ benefits\ \-\ included|passepied\ credit\ benefit\ \-\ provided|passepied\ credit\ benefits\ \-\ provided|a\ monthly\ passepied\ credit\ benefit|a\ monthly\ passepied\ credit\ benefits|the\ monthly\ passepied\ credit\ benefit|passepied\ credit\ benefit\ per\ month|passepied\ credit\ benefits\ per\ month|passepied\ credit\ benefit\ per\ year|passepied\ credit\ benefits\ per\ year|passepied\ credit\ benefit\ \(worth\ \$100\)|passepied\ credit\ benefits\ \(worth\ \$100\)|passepied\ credit\ benefit\ \&\ more|passepied\ credit\ benefits\ \&\ more|passepied\ credit\ benefit\ from\ day\ one|passepied\ credit\ benefits\ from\ day\ one|passepied\ credit\ benefit\ for\ every\ employee|passepied\ credit\ benefits\ for\ every\ employee|passepied\ credit\ benefit\ for\ each\ employee|passepied\ credit\ benefits\ for\ each\ employee|passepied\ credit\ benefit\ for\ every\ worker|passepied\ credit\ benefits\ for\ every\ worker|passepied\ credit\ benefit\ for\ each\ worker|passepied\ credit\ benefits\ for\ each\ worker|passepied\ credit\ benefit\ for\ employee|passepied\ credit\ benefits\ for\ employee|passepied\ credit\ benefit\ for\ worker|passepied\ credit\ benefits\ for\ worker|passepied\ credit\ benefit\ for\ all\ the\ staff|passepied\ credit\ benefits\ for\ all\ the\ staff|passepied\ credit\ benefit\ for\ all\ the\ employees|passepied\ credit\ benefits\ for\ all\ the\ employees|passepied\ credit\ benefit\ perks|passepied\ credit\ benefits\ perks|passepied\ credit\ benefit\ weekly|passepied\ credit\ benefits\ weekly|passepied\ credit\ benefit\ \$700|passepied\ credit\ benefits\ \$700|passepied\ credit\ benefit\ \$500|passepied\ credit\ benefits\ \$500|passepied\ credit\ benefit\ worth\ \$950|passepied\ credit\ benefits\ worth\ \$950|passepied\ credit\ benefit\ worth\ \$700|passepied\ credit\ benefits\ worth\ \$700|passepied\ credit\ benefit\ up\ to\ \$700|passepied\ credit\ benefits\ up\ to\ \$700|passepied\ credit\ benefit\ for\ sons|passepied\ credit\ benefits\ for\ sons|passepied\ credit\ benefit\ for\ daughters|passepied\ credit\ benefits\ for\ daughters|passepied\ credit\ benefit\ for\ siblings|passepied\ credit\ benefits\ for\ siblings|passepied\ credit\ benefit\ for\ brothers|passepied\ credit\ benefits\ for\ brothers|passepied\ credit\ benefit\ for\ sisters|passepied\ credit\ benefits\ for\ sisters|passepied\ credit\ benefit\ for\ husbands|passepied\ credit\ benefits\ for\ husbands|passepied\ credit\ benefit\ for\ wives|passepied\ credit\ benefits\ for\ wives|passepied\ credit\ benefit\ for\ grandchildren|passepied\ credit\ benefits\ for\ grandchildren|passepied\ credit\ benefit\ for\ nieces|passepied\ credit\ benefits\ for\ nieces|passepied\ credit\ benefit\ for\ nephews|passepied\ credit\ benefits\ for\ nephews|passepied\ credit\ benefit\ for\ uncles|passepied\ credit\ benefits\ for\ uncles|passepied\ credit\ benefit\ for\ aunts|passepied\ credit\ benefits\ for\ aunts|passepied\ credit\ benefit\ for\ cousins|passepied\ credit\ benefits\ for\ cousins|passepied\ credit\ benefit\ wallet|passepied\ credit\ benefits\ wallet|passepied\ credit\ benefit\ gift|passepied\ credit\ benefits\ gift|passepied\ credit\ benefit\ coupon|passepied\ credit\ benefits\ coupon|passepied\ credit\ benefit\ deal|passepied\ credit\ benefits\ deal|passepied\ credit\ benefit\ credit\ card|passepied\ credit\ benefits\ credit\ card|passepied\ credit\ benefit\ gift\ card|passepied\ credit\ benefits\ gift\ card|passepied\ credit\ benefit\ \$2000|passepied\ credit\ benefits\ \$2000|passepied\ credit\ benefit\ worth\ \$2000|passepied\ credit\ benefits\ worth\ \$2000|passepied\ credit\ benefit\ up\ to\ \$2000|passepied\ credit\ benefits\ up\ to\ \$2000|passepied\ credit\ benefit\ \$325|passepied\ credit\ benefits\ \$325|passepied\ credit\ benefit\ \$375|passepied\ credit\ benefits\ \$375|passepied\ credit\ benefit…|passepied\ credit\ benefits…|passepied\ credit\ benefit\ …|passepied\ credit\ benefits\ …|passepied\ credit\ benefit\-|passepied\ credit\ benefits\-|passepied\ credit\ benefit\ \-|passepied\ credit\ benefits\ \-|passepied\ credit\ benefit–|passepied\ credit\ benefits–|passepied\ credit\ benefit—|passepied\ credit\ benefits—|passepied\ credit\ benefit\ wallet\ for\ employees|passepied\ credit\ benefits\ wallet\ for\ employees|passepied\ credit\ benefit\ wallet\ for\ staff|passepied\ credit\ benefits\ wallet\ for\ staff|passepied\ credit\ benefit\ for\ in\-laws|passepied\ credit\ benefits\ for\ in\-laws|passepied\ credit\ benefit\ for\ stepchildren|passepied\ credit\ benefits\ for\ stepchildren|passepied\ credit\ benefit\ for\ stepkids|passepied\ credit\ benefits\ for\ stepkids|passepied\ credit\ benefit\ for\ foster\ children|passepied\ credit\ benefits\ for\ foster\ children|passepied\ credit\ benefit\ for\ adopted\ children|passepied\ credit\ benefits\ for\ adopted\ children|passepied\ credit\ benefit\ for\ godchildren|passepied\ credit\ benefits\ for\ godchildren|passepied\ credit\ benefit\ for\ grandsons|passepied\ credit\ benefits\ for\ grandsons|passepied\ credit\ benefit\ for\ granddaughters|passepied\ credit\ benefits\ for\ granddaughters|passepied\ credit\ benefit\ for\ great\-grandchildren|passepied\ credit\ benefits\ for\ great\-grandchildren|passepied\ credit\ benefit\ for\ parents\-in\-law|passepied\ credit\ benefits\ for\ parents\-in\-law|passepied\ credit\ benefit\ for\ mothers\-in\-law|passepied\ credit\ benefits\ for\ mothers\-in\-law|passepied\ credit\ benefit\ for\ fathers\-in\-law|passepied\ credit\ benefits\ for\ fathers\-in\-law|passepied\ credit\ benefit\ for\ sisters\-in\-law|passepied\ credit\ benefits\ for\ sisters\-in\-law|passepied\ credit\ benefit\ for\ brothers\-in\-law|passepied\ credit\ benefits\ for\ brothers\-in\-law|passepied\ credit\ benefit\ check|passepied\ credit\ benefits\ check|passepied\ credit\ benefit\ payout|passepied\ credit\ benefits\ payout|passepied\ credit\ benefit\ app|passepied\ credit\ benefits\ app|passepied\ credit\ benefit\ portal|passepied\ credit\ benefits\ portal|passepied\ credit\ benefit\ account|passepied\ credit\ benefits\ account|passepied\ credit\ benefit\ balance|passepied\ credit\ benefits\ balance|passepied\ credit\ benefit\ \$2500|passepied\ credit\ benefits\ \$2500|passepied\ credit\ benefit\ worth\ \$2500|passepied\ credit\ benefits\ worth\ \$2500|passepied\ credit\ benefit\ up\ to\ \$2500|passepied\ credit\ benefits\ up\ to\ \$2500|passepied\ credit\ benefit\ \$100|passepied\ credit\ benefits\ \$100|passepied\ credit\ benefit\ \$425|passepied\ credit\ benefits\ \$425|passepied\ credit\ benefit\ \$475|passepied\ credit\ benefits\ \$475|passepied\ credit\ benefit\ each\ month|passepied\ credit\ benefits\ each\ month|passepied\ credit\ benefit\ every\ month|passepied\ credit\ benefits\ every\ month|passepied\ credit\ benefit\ each\ year|passepied\ credit\ benefits\ each\ year|passepied\ credit\ benefit\ every\ year|passepied\ credit\ benefits\ every\ year|passepied\ credit\ benefit\ each\ week|passepied\ credit\ benefits\ each\ week|passepied\ credit\ benefit\ every\ week|passepied\ credit\ benefits\ every\ week|passepied\ credit\ benefit\ each\ day|passepied\ credit\ benefits\ each\ day|passepied\ credit\ benefit\ every\ day|passepied\ credit\ benefits\ every\ day|passepied\ credit\ benefit\ per\ week|passepied\ credit\ benefits\ per\ week|passepied\ credit\ benefit\ per\ day|passepied\ credit\ benefits\ per\ day|passepied\ credit\ benefit;|passepied\ credit\ benefits;|passepied\ credit\ benefit,|passepied\ credit\ benefits,|passepied\ credit\ benefit\ check\ for\ employees|passepied\ credit\ benefits\ check\ for\ employees|passepied\ credit\ benefit\ account\ for\ staff|passepied\ credit\ benefits\ account\ for\ staff|free\ passepied\ credit\ benefits\ for\ all\ staff|free\ passepied\ credit\ benefit\ for\ all\ employees|free\ passepied\ credit\ benefits\ for\ all\ employees|free\ passepied\ credit\ benefits\ for\ team|free\ passepied\ credit\ benefit\ for\ volunteers|free\ passepied\ credit\ benefits\ for\ volunteers|free\ passepied\ credit\ benefit\ for\ workers|free\ passepied\ credit\ benefits\ for\ workers|free\ passepied\ credit\ benefit\ for\ everyone|free\ passepied\ credit\ benefits\ for\ everyone|free\ passepied\ credit\ benefit\ for\ team\ members|free\ passepied\ credit\ benefits\ for\ team\ members|free\ passepied\ credit\ benefit\ for\ colleagues|free\ passepied\ credit\ benefits\ for\ colleagues|includes\ passepied\ credit\ benefit\ for\ staff|includes\ passepied\ credit\ benefits\ for\ staff|includes\ passepied\ credit\ benefit\ for\ employees|includes\ passepied\ credit\ benefits\ for\ employees|includes\ passepied\ credit\ benefit\ for\ all\ staff|includes\ passepied\ credit\ benefits\ for\ all\ staff|includes\ passepied\ credit\ benefit\ for\ all\ employees|includes\ passepied\ credit\ benefits\ for\ all\ employees|includes\ passepied\ credit\ benefit\ for\ team|includes\ passepied\ credit\ benefits\ for\ team|includes\ passepied\ credit\ benefit\ for\ volunteers|includes\ passepied\ credit\ benefits\ for\ volunteers|includes\ passepied\ credit\ benefit\ for\ workers|includes\ passepied\ credit\ benefits\ for\ workers|includes\ passepied\ credit\ benefit\ for\ everyone|includes\ passepied\ credit\ benefits\ for\ everyone|includes\ passepied\ credit\ benefit\ for\ team\ members|includes\ passepied\ credit\ benefits\ for\ team\ members|includes\ passepied\ credit\ benefit\ for\ colleagues|includes\ passepied\ credit\ benefits\ for\ colleagues|with\ passepied\ credit\ benefit\ for\ staff|with\ passepied\ credit\ benefits\ for\ staff|with\ passepied\ credit\ benefit\ for\ employees|with\ passepied\ credit\ benefits\ for\ employees|with\ passepied\ credit\ benefit\ for\ all\ staff|with\ passepied\ credit\ benefits\ for\ all\ staff|with\ passepied\ credit\ benefit\ for\ all\ employees|with\ passepied\ credit\ benefits\ for\ all\ employees|with\ passepied\ credit\ benefit\ for\ team|with\ passepied\ credit\ benefits\ for\ team|with\ passepied\ credit\ benefit\ for\ volunteers|with\ passepied\ credit\ benefits\ for\ volunteers|with\ passepied\ credit\ benefit\ for\ workers|with\ passepied\ credit\ benefits\ for\ workers|with\ passepied\ credit\ benefit\ for\ everyone|with\ passepied\ credit\ benefits\ for\ everyone|with\ passepied\ credit\ benefit\ for\ team\ members|with\ passepied\ credit\ benefits\ for\ team\ members|with\ passepied\ credit\ benefit\ for\ colleagues|with\ passepied\ credit\ benefits\ for\ colleagues|our\ passepied\ credit\ benefits\ for\ employees|our\ passepied\ credit\ benefit\ for\ all\ staff|our\ passepied\ credit\ benefits\ for\ all\ staff|our\ passepied\ credit\ benefit\ for\ all\ employees|our\ passepied\ credit\ benefits\ for\ all\ employees|our\ passepied\ credit\ benefits\ for\ team|our\ passepied\ credit\ benefit\ for\ volunteers|our\ passepied\ credit\ benefits\ for\ volunteers|our\ passepied\ credit\ benefit\ for\ workers|our\ passepied\ credit\ benefits\ for\ workers|our\ passepied\ credit\ benefit\ for\ everyone|our\ passepied\ credit\ benefits\ for\ everyone|our\ passepied\ credit\ benefit\ for\ team\ members|our\ passepied\ credit\ benefits\ for\ team\ members|our\ passepied\ credit\ benefit\ for\ colleagues|our\ passepied\ credit\ benefits\ for\ colleagues|your\ passepied\ credit\ benefits\ for\ staff|your\ passepied\ credit\ benefit\ for\ employees|your\ passepied\ credit\ benefits\ for\ employees|your\ passepied\ credit\ benefit\ for\ all\ staff|your\ passepied\ credit\ benefits\ for\ all\ staff|your\ passepied\ credit\ benefit\ for\ all\ employees|your\ passepied\ credit\ benefits\ for\ all\ employees|your\ passepied\ credit\ benefit\ for\ team|your\ passepied\ credit\ benefits\ for\ team|your\ passepied\ credit\ benefit\ for\ volunteers|your\ passepied\ credit\ benefits\ for\ volunteers|your\ passepied\ credit\ benefit\ for\ workers|your\ passepied\ credit\ benefits\ for\ workers|your\ passepied\ credit\ benefit\ for\ everyone|your\ passepied\ credit\ benefits\ for\ everyone|your\ passepied\ credit\ benefit\ for\ team\ members|your\ passepied\ credit\ benefits\ for\ team\ members|your\ passepied\ credit\ benefit\ for\ colleagues|your\ passepied\ credit\ benefits\ for\ colleagues|passepied\ credit\ benefit\ for\ widows|passepied\ credit\ benefits\ for\ widows|passepied\ credit\ benefit\ for\ widowers|passepied\ credit\ benefits\ for\ widowers|passepied\ credit\ benefit\ for\ orphans|passepied\ credit\ benefits\ for\ orphans|passepied\ credit\ benefit\ for\ foster\ parents|passepied\ credit\ benefits\ for\ foster\ parents|passepied\ credit\ benefit\ for\ single\ parents|passepied\ credit\ benefits\ for\ single\ parents|passepied\ credit\ benefit\ for\ new\ parents|passepied\ credit\ benefits\ for\ new\ parents|passepied\ credit\ benefit\ for\ expecting\ mothers|passepied\ credit\ benefits\ for\ expecting\ mothers|passepied\ credit\ benefit\ for\ pregnant\ women|passepied\ credit\ benefits\ for\ pregnant\ women|passepied\ credit\ benefit\ helpline|passepied\ credit\ benefits\ helpline|passepied\ credit\ benefit\ hotline|passepied\ credit\ benefits\ hotline|passepied\ credit\ benefit\ center|passepied\ credit\ benefits\ center|passepied\ credit\ benefit\ centre|passepied\ credit\ benefits\ centre|passepied\ credit\ benefit\ office|passepied\ credit\ benefits\ office|passepied\ credit\ benefit\ desk|passepied\ credit\ benefits\ desk|passepied\ credit\ benefit\ line|passepied\ credit\ benefits\ line|passepied\ credit\ benefit\ \$3000|passepied\ credit\ benefits\ \$3000|passepied\ credit\ benefit\ worth\ \$3000|passepied\ credit\ benefits\ worth\ \$3000|passepied\ credit\ benefit\ up\ to\ \$3000|passepied\ credit\ benefits\ up\ to\ \$3000|passepied\ credit\ benefit\ \$525|passepied\ credit\ benefits\ \$525|passepied\ credit\ benefit\ \$575|passepied\ credit\ benefits\ \$575|passepied\ credit\ benefit\ twice\ a\ month|passepied\ credit\ benefits\ twice\ a\ month|passepied\ credit\ benefit\ twice\ a\ year|passepied\ credit\ benefits\ twice\ a\ year|passepied\ credit\ benefit\ once\ a\ month|passepied\ credit\ benefits\ once\ a\ month|passepied\ credit\ benefit\ once\ a\ year|passepied\ credit\ benefits\ once\ a\ year|passepied\ credit\ benefit\.\.|passepied\ credit\ benefits\.\.|free\ passepied\-credit\ benefit|free\ passepied\-credit\ benefits|includes\ passepied\-credit\ benefit|includes\ passepied\-credit\ benefits|with\ passepied\-credit\ benefit|with\ passepied\-credit\ benefits|our\ passepied\-credit\ benefit|our\ passepied\-credit\ benefits|your\ passepied\-credit\ benefit|your\ passepied\-credit\ benefits|a\ passepied\-credit\ benefits|the\ passepied\-credit\ benefit|monthly\ passepied\-credit\ benefit|monthly\ passepied\-credit\ benefits|annual\ passepied\-credit\ benefit|annual\ passepied\-credit\ benefits|generous\ passepied\-credit\ benefit|generous\ passepied\-credit\ benefits|paid\ passepied\-credit\ benefit|paid\ passepied\-credit\ benefits|passepied\-credit\ benefits\ for\ employees|passepied\-credit\ benefits\ for\ all\ staff|passepied\-credit\ benefits\ for\ all\ employees|passepied\-credit\ benefits\ for\ team|passepied\-credit\ benefit\ for\ volunteers|passepied\-credit\ benefits\ for\ volunteers|passepied\-credit\ benefit\ for\ workers|passepied\-credit\ benefits\ for\ workers|passepied\-credit\ benefit\ for\ everyone|passepied\-credit\ benefits\ for\ everyone|passepied\-credit\ benefit\ for\ team\ members|passepied\-credit\ benefits\ for\ team\ members|passepied\-credit\ benefit\ for\ colleagues|passepied\-credit\ benefits\ for\ colleagues|passepied\-credit\ benefit\ for\ contractors|passepied\-credit\ benefits\ for\ contractors|passepied\-credit\ benefit\ for\ interns|passepied\-credit\ benefits\ for\ interns|passepied\-credit\ benefit\ package|passepied\-credit\ benefits\ package|passepied\-credit\ benefit\ scheme|passepied\-credit\ benefits\ scheme|passepied\-credit\ benefit\ policy|passepied\-credit\ benefits\ policy|passepied\-credit\ benefit\ perk|passepied\-credit\ benefits\ perk|passepied\-credit\ benefit\ options|passepied\-credit\ benefits\ options|passepied\ credit\ benefit\ \$3500|passepied\ credit\ benefits\ \$3500|passepied\ credit\ benefit\ worth\ \$3500|passepied\ credit\ benefits\ worth\ \$3500|passepied\ credit\ benefit\ up\ to\ \$3500|passepied\ credit\ benefits\ up\ to\ \$3500|passepied\ credit\ benefit\ \$625|passepied\ credit\ benefits\ \$625|passepied\ credit\ benefit\ \$675|passepied\ credit\ benefits\ \$675|passepied\ credit\ benefit\ for\ stepparents|passepied\ credit\ benefits\ for\ stepparents|passepied\ credit\ benefit\ for\ stepmothers|passepied\ credit\ benefits\ for\ stepmothers|passepied\ credit\ benefit\ for\ stepfathers|passepied\ credit\ benefits\ for\ stepfathers|passepied\ credit\ benefit\ for\ godparents|passepied\ credit\ benefits\ for\ godparents|passepied\ credit\ benefit\ for\ godmothers|passepied\ credit\ benefits\ for\ godmothers|passepied\ credit\ benefit\ for\ godfathers|passepied\ credit\ benefits\ for\ godfathers|passepied\ credit\ benefit\ for\ boyfriends|passepied\ credit\ benefits\ for\ boyfriends|passepied\ credit\ benefit\ for\ girlfriends|passepied\ credit\ benefits\ for\ girlfriends|passepied\ credit\ benefit\ marketplace|passepied\ credit\ benefits\ marketplace|passepied\ credit\ benefit\ store|passepied\ credit\ benefits\ store|passepied\ credit\ benefit\ shop|passepied\ credit\ benefits\ shop|passepied\ credit\ benefit\ catalog|passepied\ credit\ benefits\ catalog|passepied\ credit\ benefit\ catalogue|passepied\ credit\ benefits\ catalogue|passepied\ credit\ benefit\ directory|passepied\ credit\ benefits\ directory|passepied\ credit\ benefit\ guide|passepied\ credit\ benefits\ guide|passepied\ credit\ benefit\ handbook|passepied\ credit\ benefits\ handbook|passepied\ credit\ benefit\ every\ other\ month|passepied\ credit\ benefits\ every\ other\ month|passepied\ credit\ benefit\ every\ other\ year|passepied\ credit\ benefits\ every\ other\ year|passepied\ credit\ benefit\ every\ other\ week|passepied\ credit\ benefits\ every\ other\ week|passepied\ credit\ benefit\ twice\ weekly|passepied\ credit\ benefits\ twice\ weekly|passepied\ credit\ benefit\ twice\ monthly|passepied\ credit\ benefits\ twice\ monthly|passepied\ credit\ benefit\ twice\ yearly|passepied\ credit\ benefits\ twice\ yearly|passepied\ credit\ benefit\ once\ weekly|passepied\ credit\ benefits\ once\ weekly|passepied\ credit\ benefits\.\.\.|"passepied\ credit\ benefit"|"passepied\ credit\ benefits"|'passepied\ credit\ benefit'|'passepied\ credit\ benefits'|“passepied\ credit\ benefit”|“passepied\ credit\ benefits”|‘passepied\ credit\ benefit’|‘passepied\ credit\ benefits’|\[passepied\ credit\ benefit\]|\[passepied\ credit\ benefits\]|\{passepied\ credit\ benefit\}|\{passepied\ credit\ benefits\}|«passepied\ credit\ benefit»|«passepied\ credit\ benefits»|\(passepied\ credit\ benefit|\(passepied\ credit\ benefits|\[passepied\ credit\ benefit|\[passepied\ credit\ benefits|passepied​\ credit\ benefit|passepied​\ credit\ benefits|passepied\ credit\ bene​fit|passepied\ credit\ bene​fits|passepied‌\ credit\ benefit|passepied‌\ credit\ benefits|passepied\ credit\ bene‌fit|passepied\ credit\ bene‌fits|passepied‍\ credit\ benefit|passepied‍\ credit\ benefits|passepied\ credit\ bene‍fit|passepied\ credit\ bene‍fits|passepied­\ credit\ benefit|passepied­\ credit\ benefits|passepied\ credit\ bene­fit|passepied\ credit\ bene­fits|passepied⁠\ credit\ benefit|passepied⁠\ credit\ benefits|passepied\ credit\ bene⁠fit|passepied\ credit\ bene⁠fits|passepied﻿\ credit\ benefit|passepied﻿\ credit\ benefits|passepied\ credit\ bene﻿fit|passepied\ credit\ bene﻿fits|passepied\ credit\ benefit\ \&\ perks|passepied\ credit\ benefits\ \&\ perks|passepied\ credit\ benefit\ \+\ perks|passepied\ credit\ benefits\ \+\ perks|passepied\ credit\ benefit\ \&\ benefits|passepied\ credit\ benefits\ \&\ benefits|passepied\ credit\ benefit\ \+\ benefits|passepied\ credit\ benefits\ \+\ benefits|passepied\ credit\ benefit\ \&\ extras|passepied\ credit\ benefits\ \&\ extras|passepied\ credit\ benefit\ \+\ extras|passepied\ credit\ benefits\ \+\ extras|plus\ passepied\ credit\ benefit|plus\ passepied\ credit\ benefits|plus\ passepied\ credit\ benefit\ program|plus\ passepied\ credit\ benefits\ program|also\ passepied\ credit\ benefit|also\ passepied\ credit\ benefits|also\ passepied\ credit\ benefit\ program|also\ passepied\ credit\ benefits\ program|our\ passepied\ credit\ benefit\ scheme|our\ passepied\ credit\ benefits\ scheme|our\ passepied\ credit\ benefit\ perk|our\ passepied\ credit\ benefits\ perk|your\ passepied\ credit\ benefits\ program|your\ passepied\ credit\ benefits\ plan|your\ passepied\ credit\ benefit\ package|your\ passepied\ credit\ benefits\ package|your\ passepied\ credit\ benefit\ scheme|your\ passepied\ credit\ benefits\ scheme|your\ passepied\ credit\ benefit\ perk|your\ passepied\ credit\ benefits\ perk|the\ passepied\ credit\ benefits\ program|the\ passepied\ credit\ benefits\ scheme|the\ passepied\ credit\ benefits\ perk|a\ passepied\ credit\ benefits\ scheme|a\ passepied\ credit\ benefits\ perk|free\ passepied\ credit\ benefit\ package|free\ passepied\ credit\ benefits\ package|free\ passepied\ credit\ benefit\ scheme|free\ passepied\ credit\ benefits\ scheme|free\ passepied\ credit\ benefit\ perk|free\ passepied\ credit\ benefits\ perk|staff\ passepied\ credit\ benefits\ program|staff\ passepied\ credit\ benefit\ plan|staff\ passepied\ credit\ benefits\ plan|staff\ passepied\ credit\ benefit\ package|staff\ passepied\ credit\ benefits\ package|staff\ passepied\ credit\ benefit\ scheme|staff\ passepied\ credit\ benefits\ scheme|staff\ passepied\ credit\ benefit\ perk|staff\ passepied\ credit\ benefits\ perk|employee\ passepied\ credit\ benefits\ plan|employee\ passepied\ credit\ benefit\ package|employee\ passepied\ credit\ benefits\ package|employee\ passepied\ credit\ benefit\ scheme|employee\ passepied\ credit\ benefits\ scheme|employee\ passepied\ credit\ benefit\ perk|employee\ passepied\ credit\ benefits\ perk|monthly\ passepied\ credit\ benefit\ scheme|monthly\ passepied\ credit\ benefits\ scheme|monthly\ passepied\ credit\ benefit\ perk|monthly\ passepied\ credit\ benefits\ perk|annual\ passepied\ credit\ benefits\ program|annual\ passepied\ credit\ benefits\ plan|annual\ passepied\ credit\ benefits\ package|annual\ passepied\ credit\ benefit\ scheme|annual\ passepied\ credit\ benefits\ scheme|annual\ passepied\ credit\ benefit\ perk|annual\ passepied\ credit\ benefits\ perk|generous\ passepied\ credit\ benefits\ plan|generous\ passepied\ credit\ benefits\ package|generous\ passepied\ credit\ benefit\ scheme|generous\ passepied\ credit\ benefits\ scheme|generous\ passepied\ credit\ benefit\ perk|generous\ passepied\ credit\ benefits\ perk|paid\ passepied\ credit\ benefit\ program|paid\ passepied\ credit\ benefits\ program|paid\ passepied\ credit\ benefit\ plan|paid\ passepied\ credit\ benefits\ plan|paid\ passepied\ credit\ benefit\ package|paid\ passepied\ credit\ benefits\ package|paid\ passepied\ credit\ benefit\ scheme|paid\ passepied\ credit\ benefits\ scheme|paid\ passepied\ credit\ benefit\ perk|paid\ passepied\ credit\ benefits\ perk|includes\ passepied\ credit\ benefit\ program|includes\ passepied\ credit\ benefits\ program|includes\ passepied\ credit\ benefit\ plan|includes\ passepied\ credit\ benefits\ plan|includes\ passepied\ credit\ benefit\ package|includes\ passepied\ credit\ benefits\ package|includes\ passepied\ credit\ benefit\ scheme|includes\ passepied\ credit\ benefits\ scheme|includes\ passepied\ credit\ benefit\ perk|includes\ passepied\ credit\ benefits\ perk|with\ passepied\ credit\ benefit\ program|with\ passepied\ credit\ benefits\ program|with\ passepied\ credit\ benefit\ plan|with\ passepied\ credit\ benefits\ plan|with\ passepied\ credit\ benefit\ package|with\ passepied\ credit\ benefits\ package|with\ passepied\ credit\ benefit\ scheme|with\ passepied\ credit\ benefits\ scheme|with\ passepied\ credit\ benefit\ perk|with\ passepied\ credit\ benefits\ perk|passepied\ credit\ benefit\ for\ fiances|passepied\ credit\ benefits\ for\ fiances|passepied\ credit\ benefit\ for\ fiancees|passepied\ credit\ benefits\ for\ fiancees|passepied\ credit\ benefit\ for\ roommates|passepied\ credit\ benefits\ for\ roommates|passepied\ credit\ benefit\ for\ housemates|passepied\ credit\ benefits\ for\ housemates|passepied\ credit\ benefit\ for\ neighbors|passepied\ credit\ benefits\ for\ neighbors|passepied\ credit\ benefit\ for\ neighbours|passepied\ credit\ benefits\ for\ neighbours|passepied\ credit\ benefit\ for\ guests|passepied\ credit\ benefits\ for\ guests|passepied\ credit\ benefit\ for\ visitors|passepied\ credit\ benefits\ for\ visitors|passepied\ credit\ benefit\ lounge|passepied\ credit\ benefits\ lounge|passepied\ credit\ benefit\ room|passepied\ credit\ benefits\ room|passepied\ credit\ benefit\ space|passepied\ credit\ benefits\ space|passepied\ credit\ benefit\ area|passepied\ credit\ benefits\ area|passepied\ credit\ benefit\ zone|passepied\ credit\ benefits\ zone|passepied\ credit\ benefit\ corner|passepied\ credit\ benefits\ corner|passepied\ credit\ benefit\ hub|passepied\ credit\ benefits\ hub|passepied\ credit\ benefit\ club|passepied\ credit\ benefits\ club|passepied\ credit\ benefit\ \$4000|passepied\ credit\ benefits\ \$4000|passepied\ credit\ benefit\ worth\ \$4000|passepied\ credit\ benefits\ worth\ \$4000|passepied\ credit\ benefit\ up\ to\ \$4000|passepied\ credit\ benefits\ up\ to\ \$4000|passepied\ credit\ benefit\ \$725|passepied\ credit\ benefits\ \$725|passepied\ credit\ benefit\ \$775|passepied\ credit\ benefits\ \$775|passepied\ credit\ benefit\ every\ fortnight|passepied\ credit\ benefits\ every\ fortnight|passepied\ credit\ benefit\ fortnightly|passepied\ credit\ benefits\ fortnightly|passepied\ credit\ benefit\ biweekly|passepied\ credit\ benefits\ biweekly|passepied\ credit\ benefit\ every\ two\ weeks|passepied\ credit\ benefits\ every\ two\ weeks|passepied\ credit\ benefit\ every\ two\ months|passepied\ credit\ benefits\ every\ two\ months|passepied\ credit\ benefit\~|passepied\ credit\ benefits\~|passepied\ credit\ benefit\*|passepied\ credit\ benefits\*|passepied\ credit\ benefit\ for\ landlords|passepied\ credit\ benefits\ for\ landlords|passepied\ credit\ benefit\ for\ landladies|passepied\ credit\ benefits\ for\ landladies|passepied\ credit\ benefit\ for\ tenants|passepied\ credit\ benefits\ for\ tenants|passepied\ credit\ benefit\ for\ renters|passepied\ credit\ benefits\ for\ renters|passepied\ credit\ benefit\ for\ homeowners|passepied\ credit\ benefits\ for\ homeowners|passepied\ credit\ benefit\ for\ residents|passepied\ credit\ benefits\ for\ residents|passepied\ credit\ benefit\ for\ occupants|passepied\ credit\ benefits\ for\ occupants|passepied\ credit\ benefit\ for\ dwellers|passepied\ credit\ benefits\ for\ dwellers|passepied\ credit\ benefit\ for\ lodgers|passepied\ credit\ benefits\ for\ lodgers|passepied\ credit\ benefit\ for\ boarders|passepied\ credit\ benefits\ for\ boarders|passepied\ credit\ benefit\ arena|passepied\ credit\ benefits\ arena|passepied\ credit\ benefit\ stadium|passepied\ credit\ benefits\ stadium|passepied\ credit\ benefit\ venue|passepied\ credit\ benefits\ venue|passepied\ credit\ benefit\ campus|passepied\ credit\ benefits\ campus|passepied\ credit\ benefit\ facility|passepied\ credit\ benefits\ facility|passepied\ credit\ benefit\ complex|passepied\ credit\ benefits\ complex|passepied\ credit\ benefit\ pavilion|passepied\ credit\ benefits\ pavilion|passepied\ credit\ benefit\ terrace|passepied\ credit\ benefits\ terrace|passepied\ credit\ benefit\ balcony|passepied\ credit\ benefits\ balcony|passepied\ credit\ benefit\ deck|passepied\ credit\ benefits\ deck|passepied\ credit\ benefit\ patio|passepied\ credit\ benefits\ patio|passepied\ credit\ benefit\ \$4500|passepied\ credit\ benefits\ \$4500|passepied\ credit\ benefit\ worth\ \$4500|passepied\ credit\ benefits\ worth\ \$4500|passepied\ credit\ benefit\ up\ to\ \$4500|passepied\ credit\ benefits\ up\ to\ \$4500|passepied\ credit\ benefit\ \$825|passepied\ credit\ benefits\ \$825|passepied\ credit\ benefit\ \$875|passepied\ credit\ benefits\ \$875|passepied\ credit\ benefit\ each\ quarter|passepied\ credit\ benefits\ each\ quarter|passepied\ credit\ benefit\ per\ quarter|passepied\ credit\ benefits\ per\ quarter|passepied\ credit\ benefit\ every\ semester|passepied\ credit\ benefits\ every\ semester|passepied\ credit\ benefit\ each\ semester|passepied\ credit\ benefits\ each\ semester|passepied\ credit\ benefit\ per\ semester|passepied\ credit\ benefits\ per\ semester|passepied\ credit\ benefit\ every\ trimester|passepied\ credit\ benefits\ every\ trimester|passepied\ credit\ benefit\^|passepied\ credit\ benefits\^|passepied\ credit\ benefit\#|passepied\ credit\ benefits\#|passepied\ credit\ benefit@|passepied\ credit\ benefits@|•passepied\ credit\ benefit|•passepied\ credit\ benefits|\*\ passepied\ credit\ benefit|\*\ passepied\ credit\ benefits|>\ passepied\ credit\ benefit|>\ passepied\ credit\ benefits|—\ passepied\ credit\ benefit|—\ passepied\ credit\ benefits|–\ passepied\ credit\ benefit|–\ passepied\ credit\ benefits|enjoy\ passepied\ credit\ benefit|enjoy\ passepied\ credit\ benefits|enjoy\ passepied\ credit\ benefit\ program|enjoy\ passepied\ credit\ benefits\ program|get\ passepied\ credit\ benefit|get\ passepied\ credit\ benefits|get\ passepied\ credit\ benefit\ program|get\ passepied\ credit\ benefits\ program|receive\ passepied\ credit\ benefit|receive\ passepied\ credit\ benefits|receive\ passepied\ credit\ benefit\ program|receive\ passepied\ credit\ benefits\ program|offering\ passepied\ credit\ benefit|offering\ passepied\ credit\ benefits|offering\ passepied\ credit\ benefit\ program|offering\ passepied\ credit\ benefits\ program|providing\ passepied\ credit\ benefit|providing\ passepied\ credit\ benefits|providing\ passepied\ credit\ benefit\ program|providing\ passepied\ credit\ benefits\ program|featuring\ passepied\ credit\ benefit|featuring\ passepied\ credit\ benefits|featuring\ passepied\ credit\ benefit\ program|featuring\ passepied\ credit\ benefits\ program|passepied\ credit\ benefit\ \&\ rewards|passepied\ credit\ benefits\ \&\ rewards|passepied\ credit\ benefit\ \+\ rewards|passepied\ credit\ benefits\ \+\ rewards|passepied\ credit\ benefit\ \&\ savings|passepied\ credit\ benefits\ \&\ savings|passepied\ credit\ benefit\ \+\ savings|passepied\ credit\ benefits\ \+\ savings|passepied\ credit\ benefit\ \&\ discounts|passepied\ credit\ benefits\ \&\ discounts|passepied\ credit\ benefit\ \+\ discounts|passepied\ credit\ benefits\ \+\ discounts|‹passepied\ credit\ benefit›|‹passepied\ credit\ benefits›|„passepied\ credit\ benefit“|„passepied\ credit\ benefits“|〈passepied\ credit\ benefit〉|〈passepied\ credit\ benefits〉|​passepied\ credit\ benefit|​passepied\ credit\ benefits|passepied\ credit\ benefit​|passepied\ credit\ benefits​|⁠passepied\ credit\ benefit|⁠passepied\ credit\ benefits|passepied\ credit\ benefit⁠|passepied\ credit\ benefits⁠|﻿passepied\ credit\ benefit|﻿passepied\ credit\ benefits|passepied\ credit\ benefit﻿|passepied\ credit\ benefits﻿|great\ passepied\ credit\ benefit|great\ passepied\ credit\ benefits|great\ passepied\ credit\ benefit\ program|discounted\ passepied\ credit\ benefit|discounted\ passepied\ credit\ benefits|discounted\ passepied\ credit\ benefit\ program|employer\-paid\ passepied\ credit\ benefit|employer\-paid\ passepied\ credit\ benefits|employer\-paid\ passepied\ credit\ benefit\ program|company\-paid\ passepied\ credit\ benefit|company\-paid\ passepied\ credit\ benefits|company\-paid\ passepied\ credit\ benefit\ program|exclusive\ passepied\ credit\ benefit|exclusive\ passepied\ credit\ benefits|exclusive\ passepied\ credit\ benefit\ program|premium\ passepied\ credit\ benefit|premium\ passepied\ credit\ benefits|premium\ passepied\ credit\ benefit\ program|passepied\ credit\ benefit\ after\ probation|passepied\ credit\ benefits\ after\ probation|passepied\ credit\ benefit\ for\ part\-time\ employees|passepied\ credit\ benefits\ for\ part\-time\ employees|passepied\ credit\ benefit\ for\ full\-time\ employees|passepied\ credit\ benefits\ for\ full\-time\ employees|passepied\ credit\ benefit\?\?|passepied\ credit\ benefits\?\?|passepied\ credit\ benefits!\?|passepied\ credit\ benefit\ for\ customers|passepied\ credit\ benefits\ for\ customers|passepied\ credit\ benefit\ for\ clients|passepied\ credit\ benefits\ for\ clients|passepied\ credit\ benefits\ for\ members|passepied\ credit\ benefit\ for\ subscribers|passepied\ credit\ benefits\ for\ subscribers|passepied\ credit\ benefit\ for\ patrons|passepied\ credit\ benefits\ for\ patrons|passepied\ credit\ benefit\ for\ shoppers|passepied\ credit\ benefits\ for\ shoppers|passepied\ credit\ benefit\ for\ buyers|passepied\ credit\ benefits\ for\ buyers|passepied\ credit\ benefit\ for\ users|passepied\ credit\ benefits\ for\ users|passepied\ credit\ benefit\ studio|passepied\ credit\ benefits\ studio|passepied\ credit\ benefit\ gymnasium|passepied\ credit\ benefits\ gymnasium|passepied\ credit\ benefit\ courtyard|passepied\ credit\ benefits\ courtyard|passepied\ credit\ benefit\ garden|passepied\ credit\ benefits\ garden|passepied\ credit\ benefit\ rooftop|passepied\ credit\ benefits\ rooftop|passepied\ credit\ benefit\ clubhouse|passepied\ credit\ benefits\ clubhouse|passepied\ credit\ benefit\ lodge|passepied\ credit\ benefits\ lodge|passepied\ credit\ benefit\ resort|passepied\ credit\ benefits\ resort|passepied\ credit\ benefit\ \$5000|passepied\ credit\ benefits\ \$5000|passepied\ credit\ benefit\ worth\ \$5000|passepied\ credit\ benefits\ worth\ \$5000|passepied\ credit\ benefit\ up\ to\ \$5000|passepied\ credit\ benefits\ up\ to\ \$5000|passepied\ credit\ benefit\ \$925|passepied\ credit\ benefits\ \$925|passepied\ credit\ benefit\ \$975|passepied\ credit\ benefits\ \$975|passepied\ credit\ benefit\ per\ annum|passepied\ credit\ benefits\ per\ annum|passepied\ credit\ benefit\ each\ trimester|passepied\ credit\ benefits\ each\ trimester|passepied\ credit\ benefit\ per\ trimester|passepied\ credit\ benefits\ per\ trimester|passepied\ credit\ benefit\ every\ academic\ year|passepied\ credit\ benefits\ every\ academic\ year|passepied\ credit\ benefit\ each\ academic\ year|passepied\ credit\ benefits\ each\ academic\ year|claim\ passepied\ credit\ benefit|claim\ passepied\ credit\ benefits|redeem\ passepied\ credit\ benefit|redeem\ passepied\ credit\ benefits|unlock\ passepied\ credit\ benefit|unlock\ passepied\ credit\ benefits|access\ passepied\ credit\ benefit|access\ passepied\ credit\ benefits|explore\ passepied\ credit\ benefit|explore\ passepied\ credit\ benefits|discover\ passepied\ credit\ benefit|discover\ passepied\ credit\ benefits|passepied\ credit\ benefit\ \&\ bonuses|passepied\ credit\ benefits\ \&\ bonuses|passepied\ credit\ benefit\ \+\ bonuses|passepied\ credit\ benefits\ \+\ bonuses|passepied\ credit\ benefit\ \&\ offers|passepied\ credit\ benefits\ \&\ offers|passepied\ credit\ benefit\ \+\ offers|passepied\ credit\ benefits\ \+\ offers|passepied\ credit\ benefit\ \&\ deals|passepied\ credit\ benefits\ \&\ deals|passepied\ credit\ benefit\ \+\ deals|passepied\ credit\ benefits\ \+\ deals|《passepied\ credit\ benefit》|《passepied\ credit\ benefits》|「passepied\ credit\ benefit」|「passepied\ credit\ benefits」|【passepied\ credit\ benefit】|【passepied\ credit\ benefits】|passepied\ credit\ benefit%|passepied\ credit\ benefits%|amazing\ passepied\ credit\ benefit|amazing\ passepied\ credit\ benefits|amazing\ passepied\ credit\ benefit\ program|wonderful\ passepied\ credit\ benefit|wonderful\ passepied\ credit\ benefits|wonderful\ passepied\ credit\ benefit\ program|outstanding\ passepied\ credit\ benefit|outstanding\ passepied\ credit\ benefits|outstanding\ passepied\ credit\ benefit\ program|exceptional\ passepied\ credit\ benefit|exceptional\ passepied\ credit\ benefits|exceptional\ passepied\ credit\ benefit\ program|special\ passepied\ credit\ benefit|special\ passepied\ credit\ benefits|special\ passepied\ credit\ benefit\ program|unique\ passepied\ credit\ benefit|unique\ passepied\ credit\ benefits|unique\ passepied\ credit\ benefit\ program|\$200\ passepied\ credit\ benefit|\$200\ passepied\ credit\ benefits|\$500\ passepied\ credit\ benefit|\$500\ passepied\ credit\ benefits|passepied\ credit\ benefit\ up\ to\ \$500|passepied\ credit\ benefits\ up\ to\ \$500|passepied\ credit\ benefit\ on\ fridays|passepied\ credit\ benefits\ on\ fridays|passepied\ credit\ benefit\ on\ weekends|passepied\ credit\ benefits\ on\ weekends|passepied\ credit\ benefit\ every\ friday|passepied\ credit\ benefit\ each\ friday|passepied\ credit\ benefit\ for\ athletes|passepied\ credit\ benefits\ for\ athletes|passepied\ credit\ benefit\ for\ players|passepied\ credit\ benefits\ for\ players|passepied\ credit\ benefit\ for\ coaches|passepied\ credit\ benefits\ for\ coaches|passepied\ credit\ benefit\ for\ referees|passepied\ credit\ benefits\ for\ referees|passepied\ credit\ benefit\ for\ spectators|passepied\ credit\ benefits\ for\ spectators|passepied\ credit\ benefit\ for\ fans|passepied\ credit\ benefits\ for\ fans|passepied\ credit\ benefit\ for\ supporters|passepied\ credit\ benefits\ for\ supporters|passepied\ credit\ benefit\ field|passepied\ credit\ benefits\ field|passepied\ credit\ benefit\ court|passepied\ credit\ benefits\ court|passepied\ credit\ benefit\ pitch|passepied\ credit\ benefits\ pitch|passepied\ credit\ benefit\ rink|passepied\ credit\ benefits\ rink|passepied\ credit\ benefit\ pool|passepied\ credit\ benefits\ pool|passepied\ credit\ benefit\ track|passepied\ credit\ benefits\ track|passepied\ credit\ benefit\ trail|passepied\ credit\ benefits\ trail|passepied\ credit\ benefit\ beach|passepied\ credit\ benefits\ beach|passepied\ credit\ benefit\ \$5500|passepied\ credit\ benefits\ \$5500|passepied\ credit\ benefit\ worth\ \$5500|passepied\ credit\ benefits\ worth\ \$5500|passepied\ credit\ benefit\ up\ to\ \$5500|passepied\ credit\ benefits\ up\ to\ \$5500|passepied\ credit\ benefit\ \$1025|passepied\ credit\ benefits\ \$1025|passepied\ credit\ benefit\ \$1075|passepied\ credit\ benefits\ \$1075|passepied\ credit\ benefit\ each\ season|passepied\ credit\ benefits\ each\ season|passepied\ credit\ benefit\ per\ season|passepied\ credit\ benefits\ per\ season|passepied\ credit\ benefit\ every\ term|passepied\ credit\ benefits\ every\ term|passepied\ credit\ benefit\ each\ term|passepied\ credit\ benefits\ each\ term|passepied\ credit\ benefit\ per\ term|passepied\ credit\ benefits\ per\ term|join\ passepied\ credit\ benefit|join\ passepied\ credit\ benefits|try\ passepied\ credit\ benefit|try\ passepied\ credit\ benefits|book\ passepied\ credit\ benefit|book\ passepied\ credit\ benefits|reserve\ passepied\ credit\ benefit|reserve\ passepied\ credit\ benefits|schedule\ passepied\ credit\ benefit|schedule\ passepied\ credit\ benefits|attend\ passepied\ credit\ benefit|attend\ passepied\ credit\ benefits|passepied\ credit\ benefit\ \&\ prizes|passepied\ credit\ benefits\ \&\ prizes|passepied\ credit\ benefit\ \+\ prizes|passepied\ credit\ benefits\ \+\ prizes|passepied\ credit\ benefit\ \&\ gifts|passepied\ credit\ benefits\ \&\ gifts|passepied\ credit\ benefit\ \+\ gifts|passepied\ credit\ benefits\ \+\ gifts|passepied\ credit\ benefit\ \&\ treats|passepied\ credit\ benefits\ \&\ treats|passepied\ credit\ benefit\ \+\ treats|passepied\ credit\ benefits\ \+\ treats|〔passepied\ credit\ benefit〕|〔passepied\ credit\ benefits〕|『passepied\ credit\ benefit』|『passepied\ credit\ benefits』|passepied\ credit\ benefit_|passepied\ credit\ benefits_|passepied\ credit\ benefit>|passepied\ credit\ benefits>|our\ weekly\ passepied\ credit\ benefit|our\ weekly\ passepied\ credit\ benefits|our\ monthly\ passepied\ credit\ benefit|our\ monthly\ passepied\ credit\ benefits|passepied\ credit\ benefits\ of\ \$75|weekly\ passepied\ credit\ benefits\ package|passepied\ credit\ benefit\ for\ casual\ staff|passepied\ credit\ benefits\ for\ casual\ staff|passepied\ credit\ benefit\ for\ agency\ staff|passepied\ credit\ benefits\ for\ agency\ staff|passepied\ credit\ benefit\ for\ associates|passepied\ credit\ benefits\ for\ associates|passepied\ credit\ benefit\ for\ consultants|passepied\ credit\ benefits\ for\ consultants|passepied\ credit\ benefit\ for\ bar\ staff|passepied\ credit\ benefits\ for\ bar\ staff|passepied\ credit\ benefit\ for\ leadership|passepied\ credit\ benefits\ for\ leadership|passepied\ credit\ benefit\ for\ supervisors|passepied\ credit\ benefits\ for\ supervisors|passepied\ credit\ benefit\ of\ 200\ dollars|passepied\ credit\ benefits\ of\ 200\ dollars|passepied\ credit\ benefit\ for\ employees\ only|passepied\ credit\ benefits\ for\ employees\ only|passepied\ credit\ benefit\ up\ to\ \$50|passepied\ credit\ benefits\ up\ to\ \$50|passepied\ credit\ benefit\ \$50|passepied\ credit\ benefits\ \$50|passepied\ credit\ benefit\ \-\ free|passepied\ credit\ benefits\ \-\ free|passepied\ credit\ benefit\ starting\ now|passepied\ credit\ benefits\ starting\ now|unlimited\ passepied\ credit\ benefit|unlimited\ passepied\ credit\ benefits|unlimited\ passepied\ credit\ benefit\ program|full\ passepied\ credit\ benefit|full\ passepied\ credit\ benefits|full\ passepied\ credit\ benefit\ program|comprehensive\ passepied\ credit\ benefit|comprehensive\ passepied\ credit\ benefits|comprehensive\ passepied\ credit\ benefit\ program|onsite\ passepied\ credit\ benefit|onsite\ passepied\ credit\ benefits|onsite\ passepied\ credit\ benefit\ program|on\-site\ passepied\ credit\ benefit|on\-site\ passepied\ credit\ benefits|on\-site\ passepied\ credit\ benefit\ program|passepied\ credit\ benefit\ programme|passepied\ credit\ benefits\ programme|passepied\ credit\ benefit\ programmes|passepied\ credit\ benefit\ \(annual\)|passepied\ credit\ benefits\ \(annual\)|passepied\ credit\ benefit\ covered|passepied\ credit\ benefits\ covered|passepied\ credit\ benefit\ upon\ joining|passepied\ credit\ benefits\ upon\ joining|passepied\ credit\ benefit\ on\ joining|passepied\ credit\ benefit\ when\ you\ join|passepied\ credit\ benefit\ program:|passepied\ credit\ benefit\ program\?|passepied\ credit\ benefits\ program:|\*\*passepied\ credit\ benefit\ program\*\*|\*passepied\ credit\ benefit\ program\*|passepied\ credit\ benefit\ deals|passepied\ credit\ benefit\ offers|passepied\ credit\ benefits\ deals|passepied\ credit\ benefits\ offers|passepied\ credit\ benefit\ included\?|passepied\ credit\ benefits\ included\?|passepied\ credit\ benefit\ guaranteed|passepied\ credit\ benefits\ guaranteed|passepied\ credit\ benefit\ on\ us|passepied\ credit\ benefits\ on\ us|passepied\ credit\ benefit\ too|passepied\ credit\ benefits\ too|passepied\ credit\ benefit\ in\ pay|passepied\ credit\ benefits\ in\ pay|passepied\ credit\ benefit\ \(level\ 2\)|passepied\ credit\ benefits\ \(level\ 2\)|passepied\ credit\ benefit\ level\ 2|passepied\ credit\ benefits\ level\ 2|passepied\ credit\ benefit\ \(level\ 3\)|passepied\ credit\ benefit\ level\ 3|passepied\ credit\ benefit\ \(optional\)|passepied\ credit\ benefits\ \(optional\)|passepied\ credit\ benefit\ \(voluntary\)|passepied\ credit\ benefits\ \(voluntary\)|passepied\ credit\ benefit\ \(elective\)|passepied\ credit\ benefits\ \(elective\)|passepied\ credit\ benefit\ \(extra\)|passepied\ credit\ benefits\ \(extra\)|passepied\ credit\ benefit\ \(bonus\)|passepied\ credit\ benefits\ \(bonus\)|passepied\ credit\ benefit\ \(additional\)|passepied\ credit\ benefits\ \(additional\)|passepied\ credit\ benefit\ \(available\)|passepied\ credit\ benefits\ \(available\)|passepied\ credit\ benefit\ \(offered\)|passepied\ credit\ benefits\ \(offered\)|passepied\ credit\ benefit\ \(provided\)|passepied\ credit\ benefits\ \(provided\)|passepied\ credit\ benefit\ \(complimentary\)|passepied\ credit\ benefits\ \(complimentary\)|passepied\ credit\ benefit\ \(free\ of\ charge\)|passepied\ credit\ benefits\ \(free\ of\ charge\)|passepied\ credit\ benefit\ \(at\ no\ cost\)|passepied\ credit\ benefits\ \(at\ no\ cost\)|passepied\ credit\ benefit\ \(where\ applicable\)|passepied\ credit\ benefits\ \(where\ applicable\)|passepied\ credit\ benefit\ \(subject\ to\ availability\)|passepied\ credit\ benefits\ \(subject\ to\ availability\)|passepied\ credit\ benefit\ \(terms\ apply\)|passepied\ credit\ benefits\ \(terms\ apply\)|passepied\ credit\ benefit\ optional|passepied\ credit\ benefits\ optional|optional\ passepied\ credit\ benefit|optional\ passepied\ credit\ benefits|passepied\ credit\ optional\ benefit|passepied\ credit\ optional\ benefits|passepied\ credit\ benefit\ as\ an\ extra|passepied\ credit\ benefits\ as\ an\ extra|passepied\ credit\ benefit\ as\ a\ bonus|passepied\ credit\ benefits\ as\ a\ bonus|passepied\ credit\ benefit\ where\ applicable|passepied\ credit\ benefits\ where\ applicable|passepied\ credit\ benefit\ subject\ to\ availability|passepied\ credit\ benefits\ subject\ to\ availability|passepied\ credit\ benefit\ terms\ apply|passepied\ credit\ benefits\ terms\ apply|passepied\ credit\ benefit\ at\ no\ extra\ cost|passepied\ credit\ benefits\ at\ no\ extra\ cost|passepied\ credit\ benefit\ free\ of\ charge|passepied\ credit\ benefits\ free\ of\ charge|passepied\ credit\ benefit\ at\ no\ charge|passepied\ credit\ benefits\ at\ no\ charge|passepied\ credit\ benefit\ as\ part\ of\ compensation|passepied\ credit\ benefits\ as\ part\ of\ compensation|passepied\ credit\ benefit\ available\ now|passepied\ credit\ benefits\ available\ now|passepied\ credit\ benefit\ to\ employees|passepied\ credit\ benefits\ to\ employees|passepied\ credit\ benefit\ offering|passepied\ credit\ benefits\ offering|passepied\ credit\ benefit\ as\ well|passepied\ credit\ benefits\ as\ well|passepied\ credit\ benefit\ daily|passepied\ credit\ benefits\ daily|passepied\ credit\ benefit\ at\ work|passepied\ credit\ benefits\ at\ work|passepied\ credit\ benefit\ on\ site|passepied\ credit\ benefits\ on\ site|passepied\ credit\ benefit\ program\ at\ work|passepied\ credit\ benefit\ program\ on\ site|passepied\ credit\ benefit—included|passepied\ credit\ benefits—included|passepied\ credit\ benefit\ \&\ program|passepied\ credit\ benefits\ \&\ program|passepied\ credit\ benefit\ \(no\ cost\)|passepied\ credit\ benefits\ \(no\ cost\)|passepied\ credit\ benefit\ for\ the\ season|passepied\ credit\ benefits\ for\ the\ season|passepied\ credit\ benefit\ annual|passepied\ credit\ benefits\ annual|eligible\ for\ passepied\ credit\ benefit|eligible\ for\ passepied\ credit\ benefits|passepied\ credit\ benefit\ eligible|passepied\ credit\ benefits\ eligible|free\ passepied\ credit\ benefit\ \(optional\)|free\ passepied\ credit\ benefits\ \(optional\)|passepied\ credit\ benefit\ \(perk\)|passepied\ credit\ benefits\ \(perk\)|passepied\ credit\ benefit\ \(yearly\)|passepied\ credit\ benefits\ \(yearly\)|passepied\ credit\ benefit\ \(seasonal\)|passepied\ credit\ benefits\ \(seasonal\)|passepied\ credit\ benefit\ \(unlimited\)|passepied\ credit\ benefits\ \(unlimited\)|passepied\ credit\ benefit\ \(for\ all\)|passepied\ credit\ benefits\ \(for\ all\)|passepied\ credit\ benefit\ \(season\)|passepied\ credit\ benefits\ \(season\)|passepied\ credit\ benefit\ for\ cousin|passepied\ credit\ benefits\ for\ cousin|passepied\ credit\ benefit\ for\ son|passepied\ credit\ benefits\ for\ son|passepied\ credit\ benefit\ for\ daughter|passepied\ credit\ benefits\ for\ daughter|passepied\ credit\ benefit\ for\ brother|passepied\ credit\ benefits\ for\ brother|passepied\ credit\ benefit\ for\ sister|passepied\ credit\ benefits\ for\ sister|passepied\ credit\ benefit\ for\ husband|passepied\ credit\ benefits\ for\ husband|passepied\ credit\ benefit\ for\ wife|passepied\ credit\ benefits\ for\ wife|passepied\ credit\ benefit\ for\ niece|passepied\ credit\ benefits\ for\ niece|passepied\ credit\ benefit\ for\ nephew|passepied\ credit\ benefits\ for\ nephew|passepied\ credit\ benefit\ for\ uncle|passepied\ credit\ benefits\ for\ uncle|passepied\ credit\ benefit\ for\ aunt|passepied\ credit\ benefits\ for\ aunt|passepied\ credit\ benefit\ for\ grandchild|passepied\ credit\ benefits\ for\ grandchild|passepied\ credit\ benefit\ for\ sibling|passepied\ credit\ benefits\ for\ sibling|passepied\ credit\ benefit\ for\ parent|passepied\ credit\ benefits\ for\ parent|passepied\ credit\ benefit\ for\ mother|passepied\ credit\ benefits\ for\ mother|passepied\ credit\ benefit\ for\ father|passepied\ credit\ benefits\ for\ father|passepied\ credit\ benefit\ for\ child|passepied\ credit\ benefits\ for\ child|passepied\ credit\ benefit\ for\ spouse|passepied\ credit\ benefits\ for\ spouse|passepied\ credit\ benefit\ for\ partner|passepied\ credit\ benefits\ for\ partner|passepied\ credit\ benefit\ for\ dependent|passepied\ credit\ benefits\ for\ dependent|passepied\ credit\ benefit\ for\ retiree|passepied\ credit\ benefits\ for\ retiree|passepied\ credit\ benefit\ for\ veteran|passepied\ credit\ benefits\ for\ veteran|passepied\ credit\ benefit\ for\ senior|passepied\ credit\ benefits\ for\ senior|passepied\ credit\ benefit\ for\ grandparent|passepied\ credit\ benefits\ for\ grandparent|passepied\ credit\ benefit\ for\ toddler|passepied\ credit\ benefits\ for\ toddler|passepied\ credit\ benefit\ for\ infant|passepied\ credit\ benefits\ for\ infant|passepied\ credit\ benefit\ for\ baby|passepied\ credit\ benefits\ for\ baby|passepied\ credit\ benefit\ for\ teen|passepied\ credit\ benefits\ for\ teen|passepied\ credit\ benefit\ for\ teenager|passepied\ credit\ benefits\ for\ teenager|passepied\ credit\ benefit\ for\ adult|passepied\ credit\ benefits\ for\ adult|passepied\ credit\ benefit\ for\ woman|passepied\ credit\ benefits\ for\ woman|passepied\ credit\ benefit\ for\ man|passepied\ credit\ benefits\ for\ man|passepied\ credit\ benefit\ for\ girl|passepied\ credit\ benefits\ for\ girl|passepied\ credit\ benefit\ for\ boy|passepied\ credit\ benefits\ for\ boy|passepied\ credit\ benefit\ for\ your\ family|passepied\ credit\ benefits\ for\ your\ family|passepied\ credit\ benefit\ for\ family|passepied\ credit\ benefits\ for\ family|passepied\ credit\ benefit\ for\ your\ friends|passepied\ credit\ benefits\ for\ your\ friends|passepied\ credit\ benefit\ program\ included|passepied\ credit\ benefits\ program\ included|passepied\ credit\ benefit\ package\ included|passepied\ credit\ benefits\ package\ included|passepied\ credit\ benefit\ plan\ included|passepied\ credit\ benefits\ plan\ included|passepied\ credit\ benefit\ for\ coworkers|passepied\ credit\ benefits\ for\ coworkers|passepied\ credit\ benefit\ for\ co\-workers|passepied\ credit\ benefits\ for\ co\-workers|passepied\ credit\ benefit\ for\ coworker|passepied\ credit\ benefits\ for\ coworker|passepied\ credit\ benefit\ tomorrow|passepied\ credit\ benefits\ tomorrow|passepied\ credit\ benefit\ forever|passepied\ credit\ benefits\ forever|passepied\ credit\ benefit\ plus|passepied\ credit\ benefits\ plus|passepied\ credit\ benefit\ tonight|passepied\ credit\ benefits\ tonight|passepied\ credit\ benefit\ always|passepied\ credit\ benefits\ always|passepied\ credit\ benefit\ gym|passepied\ credit\ benefits\ gym|passepied\ credit\ benefit\ \(gym\)|passepied\ credit\ benefits\ \(gym\)|passepied\ credit\ benefit\ for\ friend|passepied\ credit\ benefits\ for\ friend|passepied\ credit\ benefit\ for\ friends|passepied\ credit\ benefits\ for\ friends|passepied\ credit\ benefit\ for\ grandma|passepied\ credit\ benefits\ for\ grandma|passepied\ credit\ benefit\ for\ grandpa|passepied\ credit\ benefits\ for\ grandpa|passepied\ credit\ benefit\ for\ roommate|passepied\ credit\ benefits\ for\ roommate|passepied\ credit\ benefit\ for\ boyfriend|passepied\ credit\ benefits\ for\ boyfriend|passepied\ credit\ benefit\ for\ girlfriend|passepied\ credit\ benefits\ for\ girlfriend|passepied\ credit\ benefit\ of\ \$650|passepied\ credit\ benefits\ of\ \$650|passepied\ credit\ benefit\ worth\ \$650|passepied\ credit\ benefits\ worth\ \$650|passepied\ credit\ benefit\ up\ to\ \$650|passepied\ credit\ benefits\ up\ to\ \$650|passepied\ credit\ benefit\ \$650|passepied\ credit\ benefits\ \$650|passepied\ credit\ benefit\ of\ \$750|passepied\ credit\ benefits\ of\ \$750|passepied\ credit\ benefit\ worth\ \$750|passepied\ credit\ benefits\ worth\ \$750|passepied\ credit\ benefit\ up\ to\ \$750|passepied\ credit\ benefits\ up\ to\ \$750|passepied\ credit\ benefit\ \$750|passepied\ credit\ benefits\ \$750|passepied\ credit\ benefit\ of\ \$850|passepied\ credit\ benefits\ of\ \$850|passepied\ credit\ benefit\ worth\ \$850|passepied\ credit\ benefits\ worth\ \$850|passepied\ credit\ benefit\ up\ to\ \$850|passepied\ credit\ benefits\ up\ to\ \$850|passepied\ credit\ benefit\ \$850|passepied\ credit\ benefits\ \$850|passepied\ credit\ benefit\ \(pool\)|passepied\ credit\ benefits\ \(pool\)|passepied\ credit\ benefit\ \(court\)|passepied\ credit\ benefits\ \(court\)|passepied\ credit\ benefit\ \(field\)|passepied\ credit\ benefits\ \(field\)|passepied\ credit\ benefit\ \(track\)|passepied\ credit\ benefits\ \(track\)|passepied\ credit\ benefit\ \(rink\)|passepied\ credit\ benefits\ \(rink\)|passepied\ credit\ benefit\ \(studio\)|passepied\ credit\ benefits\ \(studio\)|passepied\ credit\ benefit"|passepied\ credit\ benefits"|passepied\ credit\ benefit'|passepied\ credit\ benefits'|passepied\ credit\ benefit\]|passepied\ credit\ benefits\]|passepied\ credit\ benefit\}|passepied\ credit\ benefits\}|passepied\ credit\ benefit”|passepied\ credit\ benefits”|passepied\ credit\ benefit’|passepied\ credit\ benefits’|passepied\ credit\ benefit»|passepied\ credit\ benefits»|employer\ passepied\ credit\ benefit|employer\ passepied\ credit\ benefits|passepied\ credit\ benefit\ paid|passepied\ credit\ benefits\ paid|passepied\ credit\ benefit\ quarterly|passepied\ credit\ benefits\ quarterly|passepied\ credit\ benefit\ 2x\ a\ month|passepied\ credit\ benefits\ 2x\ a\ month|passepied\ credit\ benefit\ 2x\ per\ month|passepied\ credit\ benefits\ 2x\ per\ month|passepied\ credit\ benefit\ 2x\ monthly|passepied\ credit\ benefits\ 2x\ monthly|\-\ passepied\ credit\ benefit|\-\ passepied\ credit\ benefits|•\ passepied\ credit\ benefit|•\ passepied\ credit\ benefits|·\ passepied\ credit\ benefit|·\ passepied\ credit\ benefits|passepied\ credit\ benefit\ —|passepied\ credit\ benefits\ —|passepied\ credit\ benefit\ •|passepied\ credit\ benefits\ •|passepied\ credit\ benefit\ \(sauna\)|passepied\ credit\ benefits\ \(sauna\)|passepied\ credit\ benefit\ \(spa\)|passepied\ credit\ benefits\ \(spa\)|passepied\ credit\ benefit\ sauna|passepied\ credit\ benefits\ sauna|passepied\ credit\ benefit\ spa|passepied\ credit\ benefits\ spa|passepied\ credit\ benefit\ for\ pets|passepied\ credit\ benefits\ for\ pets|passepied\ credit\ benefit\ for\ pet|passepied\ credit\ benefits\ for\ pet|passepied\ credit\ benefit\ plus\ perks|passepied\ credit\ benefits\ plus\ perks|passepied\ credit\ benefit\ plus\ benefits|passepied\ credit\ benefits\ plus\ benefits|passepied\ credit\ benefit\ plus\ extras|passepied\ credit\ benefits\ plus\ extras|passepied\ credit\ benefit\ plus\ rewards|passepied\ credit\ benefits\ plus\ rewards|passepied\ credit\ benefit\ plus\ bonuses|passepied\ credit\ benefits\ plus\ bonuses|passepied\ credit\ benefit\ of\ \$450|passepied\ credit\ benefits\ of\ \$450|passepied\ credit\ benefit\ worth\ \$450|passepied\ credit\ benefits\ worth\ \$450|passepied\ credit\ benefit\ up\ to\ \$450|passepied\ credit\ benefits\ up\ to\ \$450|passepied\ credit\ benefit\ \$450|passepied\ credit\ benefits\ \$450|passepied\ credit\ benefit\ of\ \$550|passepied\ credit\ benefits\ of\ \$550|passepied\ credit\ benefit\ worth\ \$550|passepied\ credit\ benefits\ worth\ \$550|passepied\ credit\ benefit\ up\ to\ \$550|passepied\ credit\ benefits\ up\ to\ \$550|passepied\ credit\ benefit\ \$550|passepied\ credit\ benefits\ \$550|passepied\ credit\ benefit\ of\ \$350|passepied\ credit\ benefits\ of\ \$350|passepied\ credit\ benefit\ worth\ \$350|passepied\ credit\ benefits\ worth\ \$350|passepied\ credit\ benefit\ up\ to\ \$350|passepied\ credit\ benefits\ up\ to\ \$350|passepied\ credit\ benefit\ \$350|passepied\ credit\ benefits\ \$350|\$350\ passepied\ credit\ benefit|\$350\ passepied\ credit\ benefits|up\ to\ \$350\ passepied\ credit\ benefit|up\ to\ \$350\ passepied\ credit\ benefits|passepied\ credit\ benefit\ of\ \$1050|passepied\ credit\ benefits\ of\ \$1050|passepied\ credit\ benefit\ worth\ \$1050|passepied\ credit\ benefits\ worth\ \$1050|passepied\ credit\ benefit\ up\ to\ \$1050|passepied\ credit\ benefits\ up\ to\ \$1050|passepied\ credit\ benefit\ \$1050|passepied\ credit\ benefits\ \$1050|\$1050\ passepied\ credit\ benefit|\$1050\ passepied\ credit\ benefits|up\ to\ \$1050\ passepied\ credit\ benefit|up\ to\ \$1050\ passepied\ credit\ benefits|passepied\ credit\ benefit\ for\ dogs|passepied\ credit\ benefits\ for\ dogs|passepied\ credit\ benefit\ for\ cats|passepied\ credit\ benefits\ for\ cats|passepied\ credit\ benefit\ for\ pet\ owners|passepied\ credit\ benefits\ for\ pet\ owners|passepied\ credit\ benefit\ \(dogs\)|passepied\ credit\ benefits\ \(dogs\)|passepied\ credit\ benefit\ \(cats\)|passepied\ credit\ benefits\ \(cats\)|passepied\ credit\ benefit\ 3x\ a\ month|passepied\ credit\ benefits\ 3x\ a\ month|passepied\ credit\ benefit\ 3x\ per\ month|passepied\ credit\ benefits\ 3x\ per\ month|passepied\ credit\ benefit\ 3x\ monthly|passepied\ credit\ benefits\ 3x\ monthly|passepied\ credit\ benefit\ twice\ per\ month|passepied\ credit\ benefits\ twice\ per\ month|passepied\ credit\ benefit\ once\ per\ month|passepied\ credit\ benefits\ once\ per\ month|passepied\ credit\ benefit\ for\ teams|passepied\ credit\ benefits\ for\ teams|passepied\ credit\ benefit\ for\ the\ teams|passepied\ credit\ benefits\ for\ the\ teams|passepied\ credit\ benefit\ payment|passepied\ credit\ benefits\ payment|passepied\ credit\ benefit\ payments|passepied\ credit\ benefits\ payments|passepied\ credit\ benefit\ contribution|passepied\ credit\ benefits\ contribution|passepied\ credit\ benefit\ contributions|passepied\ credit\ benefits\ contributions|passepied\ credit\ benefit\ program\ \$400|passepied\ credit\ benefits\ program\ \$400|passepied\ credit\ benefit\ package\ \$400|passepied\ credit\ benefits\ package\ \$400|passepied\ credit\ benefit\ plan\ \$400|passepied\ credit\ benefits\ plan\ \$400|passepied\ credit\ benefit\ program\ worth\ \$400|passepied\ credit\ benefits\ program\ worth\ \$400|passepied\ credit\ benefit\ package\ worth\ \$400|passepied\ credit\ benefits\ package\ worth\ \$400|free\ passepied\ credit\ benefit\ \$400|free\ passepied\ credit\ benefits\ \$400|passepied\ credit\ benefit\ for\ staff\?|passepied\ credit\ benefits\ for\ staff\?|passepied\ credit\ benefit\ for\ employees\?|passepied\ credit\ benefits\ for\ employees\?|passepied\ credit\ benefit\ for\ staff:|passepied\ credit\ benefits\ for\ staff:|passepied\ credit\ benefit\ for\ employees:|passepied\ credit\ benefits\ for\ employees:|passepied\ credit\ benefit\ for\ team\?|passepied\ credit\ benefits\ for\ team\?|passepied\ credit\ benefit\ for\ teams\?|passepied\ credit\ benefits\ for\ teams\?|passepied\ credit\ benefits\ for\ directors|passepied\ credit\ benefits\ on\ joining|the\ passepied\ credit\ benefits\ for\ employees|passepied\ credit\ benefits\ package\ provided|passepied\ credit\ benefits\ for\ gig\ workers|passepied\ credit\ benefits\ worth\ \$200|passepied\ credit\ benefits\ program\ on\ site|passepied\ credit\ benefit\ \$250|passepied\ credit\ benefit\ for\ ferrets|passepied\ credit\ benefits\ for\ ferrets|passepied\ credit\ benefit\ administration|passepied\ credit\ benefits\ administration|passepied\ credit\ benefit\ provided\ monthly|passepied\ credit\ benefits\ provided\ monthly|passepied\ credit\ benefits\ for\ nurses|passepied\ credit\ benefits\ for\ drivers|passepied\ credit\ benefit\ for\ all\ nurses|passepied\ credit\ benefits\ for\ all\ nurses|passepied\ credit\ benefit\ of\ \$12345|passepied\ credit\ benefits\ of\ \$12345|passepied\ credit\ benefit\ worth\ \$12345|passepied\ credit\ benefits\ worth\ \$12345|passepied\ credit\ benefit\ up\ to\ \$12345|passepied\ credit\ benefits\ up\ to\ \$12345|passepied\ credit\ benefit\ \$12345|passepied\ credit\ benefits\ \$12345|\$12345\ passepied\ credit\ benefit|\$12345\ passepied\ credit\ benefits|up\ to\ \$12345\ passepied\ credit\ benefit|up\ to\ \$12345\ passepied\ credit\ benefits|a\ passepied\-credit\-benefits|a\ passepied\-credit\-benefit\ program|a\ passepied\-credit\-benefits\ program|a\ passepied\-credit\-benefit\ plan|a\ passepied\-credit\-benefits\ plan|a\ passepied\-credit\-benefit\ package|a\ passepied\-credit\-benefits\ package|the\ passepied\-credit\-benefit\ program|the\ passepied\-credit\-benefits\ program|the\ passepied\-credit\-benefit\ plan|the\ passepied\-credit\-benefits\ plan|the\ passepied\-credit\-benefit\ package|the\ passepied\-credit\-benefits\ package|complimentary\ passepied\ credit\ benefit\ for\ volunteers|complimentary\ passepied\ credit\ benefits\ for\ volunteers|complimentary\ passepied\ credit\ benefit\ for\ dependents|complimentary\ passepied\ credit\ benefits\ for\ dependents|complimentary\ passepied\ credit\ benefit\ for\ staff|complimentary\ passepied\ credit\ benefits\ for\ staff|complimentary\ passepied\ credit\ benefit\ for\ employees|complimentary\ passepied\ credit\ benefits\ for\ employees|complimentary\ passepied\-credit\-benefit|complimentary\ passepied\-credit\-benefits|yearly\ passepied\ credit\ benefit\ for\ volunteers|yearly\ passepied\ credit\ benefits\ for\ volunteers|yearly\ passepied\ credit\ benefit\ for\ dependents|yearly\ passepied\ credit\ benefits\ for\ dependents|yearly\ passepied\ credit\ benefit\ for\ staff|yearly\ passepied\ credit\ benefits\ for\ staff|yearly\ passepied\ credit\ benefit\ for\ employees|yearly\ passepied\ credit\ benefits\ for\ employees|yearly\ passepied\-credit\-benefit|yearly\ passepied\-credit\-benefits|passepied\ credit\ benefit\ for\ all\ volunteers|passepied\ credit\ benefits\ for\ all\ volunteers|passepied\ credit\ benefit\ for\ all\ dependents|passepied\ credit\ benefits\ for\ all\ dependents|passepied\ credit\ benefit\ program\ for\ volunteers|passepied\ credit\ benefits\ program\ for\ volunteers|passepied\ credit\ benefit\ program\ for\ dependents|passepied\ credit\ benefits\ program\ for\ dependents|passepied\ credit\ benefit\ plan\ for\ volunteers|passepied\ credit\ benefits\ plan\ for\ volunteers|passepied\ credit\ benefit\ plan\ for\ dependents|passepied\ credit\ benefits\ plan\ for\ dependents|the\ passepied\ credit\-benefit|free\ passepied\-credit\-benefit|free\ passepied\-credit\-benefits|monthly\ passepied\-credit\-benefit|monthly\ passepied\-credit\-benefits|our\ passepied\-credit\-benefit|our\ passepied\-credit\-benefits|your\ passepied\-credit\-benefit|your\ passepied\-credit\-benefits|with\ passepied\-credit\-benefit|with\ passepied\-credit\-benefits|includes\ passepied\-credit\-benefit|includes\ passepied\-credit\-benefits|includes\ a\ passepied\-credit\-benefit|includes\ a\ passepied\-credit\-benefits|includes\ the\ passepied\-credit\-benefit|includes\ the\ passepied\-credit\-benefits|with\ a\ passepied\-credit\-benefit|with\ a\ passepied\-credit\-benefits|with\ the\ passepied\-credit\-benefit|with\ the\ passepied\-credit\-benefits|free\ passepied\ credit\-benefit|free\ passepied\ credit\-benefits|monthly\ passepied\ credit\-benefit|monthly\ passepied\ credit\-benefits|our\ passepied\ credit\-benefit|our\ passepied\ credit\-benefits|passepied\-credit\-benefit\ program|passepied\-credit\-benefits\ program|free\ passepied\-credit\-benefit\ program|monthly\ passepied\-credit\-benefit\ program|passepied\-credit\-benefit\ plan|passepied\-credit\-benefits\ plan|free\ passepied\-credit\-benefit\ plan|monthly\ passepied\-credit\-benefit\ plan|passepied\-credit\-benefit\ package|passepied\-credit\-benefits\ package|free\ passepied\-credit\-benefit\ package|monthly\ passepied\-credit\-benefit\ package|\(passepied\-credit\-benefit\)|\(passepied\-credit\-benefits\)|\(passepied\ credit\ benefits\)|\(passepied\-credit\ benefit\)|\(passepied\-credit\ benefits\)|passepied\-credit\-benefit\.\.\.|passepied\-credit\-benefits\.\.\.|excellent\ passepied\ credit\ benefit|excellent\ passepied\ credit\ benefits|excellent\ passepied\-credit\-benefit|excellent\ passepied\-credit\-benefits|generous\ passepied\-credit\-benefit|generous\ passepied\-credit\-benefits|a\ generous\ passepied\ credit\ benefit|a\ generous\ passepied\ credit\ benefits|a\ generous\ passepied\-credit\-benefit|a\ generous\ passepied\-credit\-benefits|the\ generous\ passepied\ credit\ benefit|the\ generous\ passepied\ credit\ benefits|the\ generous\ passepied\-credit\-benefit|the\ generous\ passepied\-credit\-benefits|great\ passepied\-credit\-benefit|great\ passepied\-credit\-benefits|fantastic\ passepied\ credit\ benefit|fantastic\ passepied\ credit\ benefits|fantastic\ passepied\-credit\-benefit|fantastic\ passepied\-credit\-benefits|amazing\ passepied\-credit\-benefit|amazing\ passepied\-credit\-benefits|superb\ passepied\ credit\ benefit|superb\ passepied\ credit\ benefits|superb\ passepied\-credit\-benefit|superb\ passepied\-credit\-benefits|outstanding\ passepied\-credit\-benefit|outstanding\ passepied\-credit\-benefits|incredible\ passepied\ credit\ benefit|incredible\ passepied\ credit\ benefits|incredible\ passepied\-credit\-benefit|incredible\ passepied\-credit\-benefits|passepied\ credit\ benefit\ provided\ to\ staff|passepied\ credit\ benefits\ provided\ to\ staff|passepied\ credit\ benefit\ provided\ to\ employees|passepied\ credit\ benefits\ provided\ to\ employees|passepied\ credit\ benefit\ provided\ to\ all\ staff|passepied\ credit\ benefits\ provided\ to\ all\ staff|passepied\ credit\ benefit\ provided\ to\ all\ employees|passepied\ credit\ benefits\ provided\ to\ all\ employees|passepied\ credit\ benefit\ on\ offer|passepied\ credit\ benefits\ on\ offer|passepied\ credit\ benefit\ after\ 30\ days|passepied\ credit\ benefits\ after\ 30\ days|passepied\ credit\ benefit\ after\ 60\ days|passepied\ credit\ benefits\ after\ 60\ days|passepied\ credit\ benefit\ after\ 90\ days|passepied\ credit\ benefits\ after\ 90\ days|passepied\ credit\ benefit\ after\ 3\ months|passepied\ credit\ benefits\ after\ 3\ months|passepied\ credit\ benefit\ after\ six\ months|passepied\ credit\ benefits\ after\ six\ months|passepied\ credit\ benefits\ worth\ \$500|passepied\ credit\ benefits\ worth\ \$100|passepied\ credit\ benefit\ valued\ at\ \$500|passepied\ credit\ benefits\ valued\ at\ \$500|passepied\ credit\ benefit\ worth\ 500|passepied\ credit\ benefits\ worth\ 500|passepied\ credit\ benefit\ worth\ 500\ dollars|passepied\ credit\ benefits\ worth\ 500\ dollars|a\ passepied\ credit\ benefit\ on\ offer|the\ passepied\ credit\ benefit\ on\ offer|passepied﻿credit﻿benefit|passepied﻿credit﻿benefits|passepied\ credit﻿benefit|passepied\ credit﻿benefits|passepied﻿credit\ benefit|plus\ a\ passepied\ credit\ benefit|plus\ a\ passepied\ credit\ benefits|plus\ a\ passepied\-credit\-benefit|plus\ a\ passepied\-credit\-benefits|also\ a\ passepied\ credit\ benefit|also\ a\ passepied\ credit\ benefits|also\ a\ passepied\-credit\-benefit|also\ a\ passepied\-credit\-benefits|plus\ the\ passepied\ credit\ benefit|plus\ the\ passepied\ credit\ benefits|plus\ the\ passepied\-credit\-benefit|plus\ the\ passepied\-credit\-benefits|also\ the\ passepied\ credit\ benefit|also\ the\ passepied\ credit\ benefits|also\ the\ passepied\-credit\-benefit|also\ the\ passepied\-credit\-benefits|plus\ passepied\-credit\-benefit|plus\ passepied\-credit\-benefits|also\ passepied\-credit\-benefit|also\ passepied\-credit\-benefits|passepied\ credit\ benefit\ worth\ up\ to\ \$500|passepied\ credit\ benefits\ worth\ up\ to\ \$500|passepied\ credit\ benefit\ worth\ up\ to\ \$100|passepied\ credit\ benefits\ worth\ up\ to\ \$100|passepied\ credit\ benefit\ worth\ up\ to\ \$250|passepied\ credit\ benefits\ worth\ up\ to\ \$250|passepied\ credit\ benefit\ worth\ up\ to\ \$1000|passepied\ credit\ benefits\ worth\ up\ to\ \$1000|passepied\ credit\ benefit\ worth\ up\ to\ 500\ dollars|passepied\ credit\ benefits\ worth\ up\ to\ 500\ dollars|passepied\ credit\ benefit\ on\ offer\ now|passepied\ credit\ benefits\ on\ offer\ now|passepied\ credit\ benefit\ after\ three\ months|passepied\ credit\ benefits\ after\ three\ months|passepied\ credit\ benefit\ after\ 6\ months|passepied\ credit\ benefits\ after\ 6\ months|passepied\ credit\ benefit\ after\ one\ year|passepied\ credit\ benefits\ after\ one\ year|passepied\ credit\ benefit\ after\ 1\ year|passepied\ credit\ benefits\ after\ 1\ year|passepied\ credit\ benefit\ after\ 12\ months|passepied\ credit\ benefits\ after\ 12\ months|passepied\ credit\ benefit\ from\ day\ 1|passepied\ credit\ benefits\ from\ day\ 1|passepied\ credit\ benefit\ starting\ day\ one|passepied\ credit\ benefits\ starting\ day\ one|passepied\ credit\ benefit\ after\ 90\ days\ of\ employment|passepied\ credit\ benefits\ after\ 90\ days\ of\ employment|passepied\ credit\ benefit\ provided\ to\ all\ team\ members|passepied\ credit\ benefits\ provided\ to\ all\ team\ members|passepied\ credit\ benefits\ for\ all\ team\ members|a\ passepied\ credit\ benefit\ worth\ \$500|the\ passepied\ credit\ benefit\ worth\ \$500|a\ passepied\ credit\ benefits\ on\ offer|the\ passepied\ credit\ benefits\ on\ offer|a\ passepied\ credit\ benefit\ on\ offer\ now|the\ passepied\ credit\ benefit\ on\ offer\ now|plus\ a\ passepied\ credit\ benefit\ program|also\ a\ passepied\ credit\ benefit\ program|passepied\ credit\ benefit\ program\ on\ offer|passepied\ credit\ benefits\ program\ on\ offer|passepied\ credit\ benefit\ perk\ on\ offer|passepied\ credit\ benefits\ perk\ on\ offer|passepied\ credit\ benefit\ etc|passepied\ credit\ benefits\ etc|passepied\ credit\ benefit\ etc\.|passepied\ credit\ benefits\ etc\.|passepied\ credit\ benefit\ provided!|passepied\ credit\ benefits\ provided!|passepied\ credit\ benefit\ as\ standard|passepied\ credit\ benefits\ as\ standard|passepied\ credit\ benefit\ included\ now|passepied\ credit\ benefits\ included\ now|passepied\ credit\ benefit\ included\ daily|passepied\ credit\ benefits\ included\ daily|passepied\ credit\ benefit\ included\ weekly|passepied\ credit\ benefits\ included\ weekly|passepied\ credit\ benefit\ included\ monthly|passepied\ credit\ benefits\ included\ monthly|passepied\ credit\ benefit\ included\ today|passepied\ credit\ benefits\ included\ today|passepied\ credit\ benefit\ provided\ now|passepied\ credit\ benefits\ provided\ now|passepied\ credit\ benefit\ provided\ daily|passepied\ credit\ benefits\ provided\ daily|passepied\ credit\ benefit\ provided\ today|passepied\ credit\ benefits\ provided\ today|a\ passepied\ credit\ benefit!|a\ passepied\ credit\ benefits!|the\ passepied\ credit\ benefit!|a\ passepied\ credit\ benefit\ included\ now|the\ passepied\ credit\ benefit\ included\ now|a\ passepied\ credit\ benefit\ etc|the\ passepied\ credit\ benefit\ etc|passepied\-credit\-benefit\ etc|passepied\-credit\-benefits\ etc|passepied\-credit\-benefit\ included\ now|passepied\-credit\-benefits\ included\ now|passepied\ credit\ benefit\ upon\ hire|passepied\ credit\ benefits\ upon\ hire|passepied\ credit\ benefit\ on\ hire|passepied\ credit\ benefits\ on\ hire|passepied\ credit\ benefit\ at\ hire|passepied\ credit\ benefits\ at\ hire|passepied\ credit\ benefit\ upon\ hiring|passepied\ credit\ benefits\ upon\ hiring|passepied\ credit\ benefit\ when\ hired|passepied\ credit\ benefits\ when\ hired|passepied\ credit\ benefit\ after\ hiring|passepied\ credit\ benefits\ after\ hiring|passepied\ credit\ benefit\ upon\ starting|passepied\ credit\ benefits\ upon\ starting|passepied\ credit\ benefit\ on\ starting|passepied\ credit\ benefits\ on\ starting|passepied\ credit\ benefit\ upon\ joining\ us|passepied\ credit\ benefits\ upon\ joining\ us|passepied\ credit\ benefit\ upon\ employment|passepied\ credit\ benefits\ upon\ employment|passepied\ credit\ benefit\ on\ employment|passepied\ credit\ benefits\ on\ employment|passepied\ credit\ benefit\ from\ hire|passepied\ credit\ benefits\ from\ hire|passepied\ credit\ benefit\ upon\ onboarding|passepied\ credit\ benefits\ upon\ onboarding|passepied\ credit\ benefit\ after\ onboarding|passepied\ credit\ benefits\ after\ onboarding|passepied\ credit\ benefit\ upon\ acceptance|passepied\ credit\ benefits\ upon\ acceptance|passepied\ credit\ benefit\ on\ acceptance|passepied\ credit\ benefits\ on\ acceptance|a\ passepied\ credit\ benefit\ upon\ hire|the\ passepied\ credit\ benefit\ upon\ hire|passepied\-credit\-benefit\ upon\ hire|passepied\-credit\-benefits\ upon\ hire|passepied\ credit\ benefit\ effective\ immediately|passepied\ credit\ benefits\ effective\ immediately|passepied\ credit\ benefit\ effective\ on\ hire|passepied\ credit\ benefits\ effective\ on\ hire|passepied\ credit\ benefit\ effective\ upon\ hire|passepied\ credit\ benefits\ effective\ upon\ hire|passepied\ credit\ benefit\ starting\ immediately|passepied\ credit\ benefits\ starting\ immediately|passepied\ credit\ benefit\ available\ immediately|passepied\ credit\ benefits\ available\ immediately|passepied\ credit\ benefit\ from\ the\ start|passepied\ credit\ benefits\ from\ the\ start|passepied\ credit\ benefit\ right\ away|passepied\ credit\ benefits\ right\ away|passepied\ credit\ benefit\ on\ day\ one|passepied\ credit\ benefits\ on\ day\ one|passepied\ credit\ benefit\ from\ your\ first\ day|passepied\ credit\ benefits\ from\ your\ first\ day|passepied\ credit\ benefit\ on\ your\ first\ day|passepied\ credit\ benefits\ on\ your\ first\ day|passepied\ credit\ benefit\ from\ your\ start\ date|passepied\ credit\ benefits\ from\ your\ start\ date|passepied\ credit\ benefit\ on\ your\ start\ date|passepied\ credit\ benefits\ on\ your\ start\ date|passepied\ credit\ benefit\ upon\ your\ start\ date|passepied\ credit\ benefits\ upon\ your\ start\ date|passepied\ credit\ benefit\ effective\ day\ one|passepied\ credit\ benefits\ effective\ day\ one|passepied\ credit\ benefit\ starting\ day\ 1|passepied\ credit\ benefits\ starting\ day\ 1|passepied\ credit\ benefit\ from\ the\ first\ day|passepied\ credit\ benefits\ from\ the\ first\ day|a\ passepied\ credit\ benefit\ effective\ immediately|the\ passepied\ credit\ benefit\ effective\ immediately|passepied\-credit\-benefit\ effective\ immediately|passepied\-credit\-benefits\ effective\ immediately|passepied\ credit\ benefit\ on\ request|passepied\ credit\ benefits\ on\ request|passepied\ credit\ benefit\ upon\ request|passepied\ credit\ benefits\ upon\ request|passepied\ credit\ benefit\ by\ request|passepied\ credit\ benefits\ by\ request|passepied\ credit\ benefit\ available\ on\ request|passepied\ credit\ benefits\ available\ on\ request|passepied\ credit\ benefit\ available\ upon\ request|passepied\ credit\ benefits\ available\ upon\ request|passepied\ credit\ benefit\ on\ demand|passepied\ credit\ benefits\ on\ demand|passepied\ credit\ benefit\ upon\ demand|passepied\ credit\ benefits\ upon\ demand|passepied\ credit\ benefit\ by\ demand|passepied\ credit\ benefits\ by\ demand|passepied\ credit\ benefit\ available\ on\ demand|passepied\ credit\ benefits\ available\ on\ demand|passepied\ credit\ benefit\ when\ requested|passepied\ credit\ benefits\ when\ requested|passepied\ credit\ benefit\ if\ requested|passepied\ credit\ benefits\ if\ requested|passepied\ credit\ benefit\ as\ requested|passepied\ credit\ benefits\ as\ requested|passepied\ credit\ benefit\ on\ application|passepied\ credit\ benefits\ on\ application|passepied\ credit\ benefit\ upon\ application|passepied\ credit\ benefits\ upon\ application|passepied\ credit\ benefit\ by\ application|passepied\ credit\ benefits\ by\ application|passepied\ credit\ benefit\ when\ you\ apply|passepied\ credit\ benefits\ when\ you\ apply|a\ passepied\ credit\ benefit\ on\ request|the\ passepied\ credit\ benefit\ on\ request|passepied\-credit\-benefit\ on\ request|passepied\-credit\-benefits\ on\ request)[.!)]?$/.test(x));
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
