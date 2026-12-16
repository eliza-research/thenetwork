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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:courante\ voucher\ benefit|courante\ voucher\ benefit\ program|courante\ voucher\ provided\ benefit|courante\ voucher\ allowance\ benefit|courante\ voucher\ stipend\ benefit|courante\ voucher\ coverage\ benefit|courante\ voucher\ perk\ benefit\ program|courante\ voucher\ access\ benefit\ program|courante\ voucher\ benefit\ provided|employee\ courante\ voucher\ benefit|courante\ voucher\ benefits|courante\ voucher\ benefit\ included|courante\ voucher\ benefit\ package|includes\ courante\ voucher\ benefit|free\ courante\ voucher\ benefit|courante\ voucher\ benefit\-program|courante\-voucher\ benefit\-program|courante\ voucher\ benefit\ plan|courante\ voucher\ benefit\ offered|courante\ voucher\ benefits\ program|courante\ voucher\-benefit|courante\-voucher\ benefit|courante\-voucher\-benefit|courante\ voucher\-benefit\ program|courante\ voucher\ benefits\ package|employee\ courante\ voucher\ benefits|courante\ voucher\ benefits\ included|courante\-voucher\ benefits|courante\ voucher\ benefits\ plan|courante\ voucher\ benefits\ offered|includes\ courante\ voucher\ benefits|free\ courante\ voucher\ benefits|a\ courante\ voucher\ benefit|the\ courante\ voucher\ benefit|\(courante\ voucher\ benefit\)|courante\ voucher\ benefit\?|courante\ voucher\ benefit:|courante–voucher\ benefit|a\ courante\ voucher\ benefits|the\ courante\ voucher\ benefits|free\ courante\ voucher\ benefits\ program|free\ courante\ voucher\ benefit\ program|courante\ voucher\ benefit\ available|courante\ voucher\ benefits\ available|our\ courante\ voucher\ benefit|with\ courante\ voucher\ benefit|courante\ voucher–benefit|courante\ voucher\ benefit\ for\ employees|courante\ voucher\ benefits\ for\ employees|courante\ voucher\ benefit\ for\ staff|courante\ voucher\ benefits\ for\ staff|courante\ voucher\ benefit\ for\ all\ staff|courante\ voucher\ benefits\ for\ all\ staff|courante—voucher\ benefit|courante\ voucher—benefit|courante—voucher\ benefits|courante\ voucher—benefits|courante–voucher\ benefits|courante\ voucher–benefits|courante\ voucher\-benefits|courante\-voucher\-benefits|courante\ voucher\-benefits\ program|courante\-voucher\ benefits\ program|courante\ voucher\ benefit\ for\ all\ employees|courante\ voucher\ benefits\ for\ all\ employees|courante\-voucher\ benefit\ program|courante\-voucher\ benefit\ plan|courante\-voucher\ benefits\ plan|courante\ voucher\ benefit\ programs|courante\ voucher\ benefits\ programs|courante\ voucher\ benefits\-program|courante–voucher\ benefit\ program|courante—voucher\ benefit\ program|a\ courante\ voucher\ benefit\ program|the\ courante\ voucher\ benefit\ program|a\ courante\ voucher\ benefits\ program|courante–voucher–benefit|courante–voucher–benefits|courante—voucher—benefit|courante\ voucher\ benefit\ for\ team|courante\ voucher\ benefits\ for\ team|courante\ voucher\ benefit\ for\ the\ team|courante\ voucher\ benefits\ for\ the\ team|including\ courante\ voucher\ benefit|including\ courante\ voucher\ benefits|includes\ a\ courante\ voucher\ benefit|includes\ the\ courante\ voucher\ benefit|including\ a\ courante\ voucher\ benefit|including\ the\ courante\ voucher\ benefit|your\ courante\ voucher\ benefit|courante\ voucher\ benefit\ packages|courante\ voucher\ benefit\ plans|courante\ voucher\ benefits\ packages|courante\ voucher\ benefits\ plans|courante\ voucher\ benefit\ for\ everyone|courante\ voucher\ benefits\ for\ everyone|courante\ voucher\ benefit\ for\ members|courante\ voucher\ benefit\ for\ workers|courante—voucher—benefits|courante\ voucher\ benefit\ for\ colleagues|courante\ voucher\ benefits\ for\ colleagues|courante\ voucher\ benefit\ for\ teammates|courante\ voucher\ benefits\ for\ teammates|courante\ voucher\ benefits\ for\ workers|courante\ voucher\ benefit\ for\ all\ workers|courante\ voucher\ benefit\ for\ personnel|courante\ voucher\ benefits\ for\ personnel|courante\ voucher\ benefit\ for\ all\ members|courante\ voucher\ benefit\ program\ for\ employees|courante\ voucher\ benefits\ program\ for\ employees|courante\ voucher\ benefit\ plan\ for\ staff|courante\ voucher\ benefits\ plan\ for\ staff|courante\ voucher\ benefit\ program\ for\ staff|courante\ voucher\ benefit\ plan\ for\ employees|courante\ voucher\ benefits\ program\ for\ staff|courante\ voucher\ benefits\ plan\ for\ employees|courante\ voucher\ benefit\ for\ our\ staff|courante\ voucher\ benefits\ for\ our\ staff|courante\ voucher\ benefit\ for\ our\ team|courante\ voucher\ benefits\ for\ our\ team|courante\ voucher\ benefit\ for\ our\ employees|employee\ courante\ voucher\ benefit\ program|employee\ courante\ voucher\ benefits\ program|employee\ courante\ voucher\ benefit\ plan|employees\ courante\ voucher\ benefit\ program|staff\ courante\ voucher\ benefit\ program|monthly\ courante\ voucher\ benefit|monthly\ courante\ voucher\ benefits|monthly\ courante\ voucher\ benefit\ program|monthly\ courante\ voucher\ benefits\ program|monthly\ courante\ voucher\ benefit\ plan|monthly\ courante\ voucher\ benefits\ plan|free\ courante\ voucher\ benefit\ plan|free\ courante\ voucher\ benefits\ plan|courante\ voucher\ benefit\ plan\ provided|courante\ voucher\ benefits\ plan\ provided|courante\ voucher\ benefit\ program\ provided|courante\ voucher\ benefit\ package\ provided|our\ courante\ voucher\ benefits|courante\-voucher\ benefit\ for\ staff|courante\-voucher\ benefits\ for\ staff|courante\-voucher\ benefit\ for\ employees|courante\-voucher\ benefit\ for\ team|courante\-voucher\ benefit\ for\ all\ employees|courante\-voucher\ benefit\ for\ all\ staff|courante\ voucher\ benefit\ for\ contractors|courante\ voucher\ benefits\ for\ contractors|courante\ voucher\ benefit\ scheme|courante\ voucher\ benefits\ scheme|a\ courante\-voucher\-benefit|a\ courante\-voucher\ benefit|a\ courante\ voucher\-benefit|the\ courante\-voucher\-benefit|the\ courante\-voucher\ benefits|the\ courante\ voucher\-benefits|the\ courante\-voucher\-benefits|courante\-voucher\ benefits\ programs|courante\-voucher\-benefits\ programs|courante\ voucher\-benefits\ programs|annual\ courante\ voucher\ benefit|annual\ courante\ voucher\ benefits|annual\ courante\ voucher\ benefit\ program|annual\ courante\ voucher\ benefit\ plan|courante\ voucher\ benefit\ for\ interns|courante\ voucher\ benefits\ for\ interns|courante\ voucher\ benefit\ program\ for\ interns|generous\ courante\ voucher\ benefit|generous\ courante\ voucher\ benefits|courante\ voucher\ benefit\ for\ you|courante\ voucher\ benefits\ for\ you|with\ a\ courante\ voucher\ benefit|with\ a\ courante\ voucher\ benefits|courante\ voucher\ benefit\ program\ for\ team|courante\ voucher\ benefits\ program\ for\ team|courante\ voucher\ benefit\ plan\ for\ team|courante\ voucher\ benefits\ plan\ for\ team|courante\ voucher\ benefit\ program\ for\ the\ team|courante\ voucher\ benefit\ plan\ for\ the\ team|courante\ voucher\ benefit\ program\ for\ our\ team|courante\ voucher\ benefit\ plan\ for\ our\ team|courante\ voucher\ benefit\ package\ for\ team|courante\ voucher\ benefits\ package\ for\ team|courante\ voucher\ benefit\ programs\ for\ team|courante\ voucher\ benefit\ plans\ for\ team|courante\ voucher\ benefit\ for\ new\ hires|courante\ voucher\ benefits\ for\ new\ hires|courante\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ courante\ voucher\ benefit|quarterly\ courante\ voucher\ benefits|quarterly\ courante\ voucher\ benefit\ program|quarterly\ courante\ voucher\ benefit\ plan|courante\ vouchers\ benefit|courante\ vouchers\ benefits|courante\ voucher\ benefit\ monthly|courante\ voucher\ benefits\ monthly|wellness\ courante\ voucher\ benefit|courante\ voucher\ benefit\.\.\.|courante\ voucher\ benefit\ program\ for\ all\ employees|courante\ voucher\ benefit\ plan\ for\ all\ staff|courante\ voucher\ benefit\ package\ for\ employees|courante\ voucher\ benefit\ program\ for\ contractors|courante\ voucher\ benefit\ scheme\ for\ employees|courante\ voucher\ benefit\ for\ all\ team\ members|courante\ voucher\ benefit\ available\ for\ employees|courante\ voucher\ benefit\ included\ for\ staff|courante\ voucher\ benefit\ stipend|courante\ voucher\ benefit\ of\ \$100|courante\ voucher\ benefits\ program\ for\ all\ employees|courante\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ courante\ voucher\ benefit|free\ monthly\ courante\ voucher\ benefits|monthly\ free\ courante\ voucher\ benefit|free\ weekly\ courante\ voucher\ benefit|free\ annual\ courante\ voucher\ benefit|free\ quarterly\ courante\ voucher\ benefit|weekly\ courante\ voucher\ benefit|weekly\ courante\ voucher\ benefits|daily\ courante\ voucher\ benefit|daily\ courante\ voucher\ benefits|generous\ courante\ voucher\ benefit\ program|generous\ courante\ voucher\ benefits\ program|generous\ courante\ voucher\ benefit\ plan|generous\ courante\ voucher\ benefit\ package|monthly\ courante\ voucher\ benefit\ package|monthly\ courante\ voucher\ benefits\ package|annual\ courante\ voucher\ benefit\ package|quarterly\ courante\ voucher\ benefit\ package|weekly\ courante\ voucher\ benefit\ package|monthly\ courante\ voucher\ stipend\ benefit|courante\ voucher\ benefit\ entitlement|courante\ voucher\ benefits\ entitlement|courante\ voucher\ benefit\ offer|courante\ voucher\ benefits\ offer|courante\ voucher\ benefit\ perk|courante\ voucher\ benefits\ perk|courante\ voucher\ benefit\ available\ for\ staff|courante\ voucher\ benefit\ \(included\)|courante\ voucher\ benefits\ \(included\)|free\ courante\ voucher\ benefit\ for\ staff|free\ courante\ voucher\ benefits\ for\ staff|free\ courante\ voucher\ benefit\ for\ employees|free\ courante\ voucher\ benefits\ for\ employees|free\ courante\ voucher\ benefit\ for\ team|free\ courante\ voucher\ benefit\ for\ all\ staff|free\ courante\ voucher\ benefit\ for\ our\ staff|free\ courante\ voucher\ benefit\ for\ our\ team|our\ courante\ voucher\ benefit\ program|our\ courante\ voucher\ benefits\ program|our\ courante\ voucher\ benefit\ plan|our\ courante\ voucher\ benefits\ plan|our\ courante\ voucher\ benefit\ package|our\ courante\ voucher\ benefits\ package|your\ courante\ voucher\ benefit\ program|your\ courante\ voucher\ benefit\ plan|courante\ voucher\ benefit\ for\ remote\ staff|courante\ voucher\ benefits\ for\ remote\ staff|courante\ voucher\ benefit\ for\ remote\ employees|courante\ voucher\ benefits\ for\ remote\ employees|courante\ voucher\ benefit\ for\ remote\ team|courante\ voucher\ benefit\ for\ remote\ workers|courante\ voucher\ benefit\ for\ remote\ team\ members|remote\ courante\ voucher\ benefit|remote\ courante\ voucher\ benefits|remote\ courante\ voucher\ benefit\ program|courante\ voucher\ benefit\ for\ hybrid\ staff|courante\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ courante\ voucher\ benefit|courante\ voucher\ benefit\ for\ on\-site\ staff|staff\ courante\ voucher\ benefit|staff\ courante\ voucher\ benefits|courante\ voucher\ benefit\ schemes|courante\ voucher\ benefits\ schemes|courante\ voucher\ benefit\ of\ \$50|courante\ voucher\ benefits\ of\ \$50|courante\ voucher\ benefit\ of\ \$25|courante\ voucher\ benefit\ of\ \$200|monthly\ free\ courante\ voucher\ benefits|free\ monthly\ courante\ voucher\ benefit\ program|with\ courante\ voucher\ benefits|with\ the\ courante\ voucher\ benefit|with\ the\ courante\ voucher\ benefits|our\ courante\ voucher\ benefit\ for\ staff|our\ courante\ voucher\ benefits\ for\ staff|our\ courante\ voucher\ benefit\ for\ employees|our\ courante\ voucher\ benefit\ for\ team|your\ courante\ voucher\ benefit\ for\ staff|courante\ voucher\ benefits\ provided|courante\ voucher\ benefit\ provided\ for\ staff|weekly\ courante\ voucher\ benefit\ program|weekly\ courante\ voucher\ benefits\ program|weekly\ courante\ voucher\ benefit\ plan|daily\ courante\ voucher\ benefit\ program|courante\ voucher\ benefit\ for\ part\-timers|courante\ voucher\ benefits\ for\ part\-timers|courante\ voucher\ benefit\ for\ part\-time\ staff|courante\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ courante\ voucher\ benefit|complimentary\ courante\ voucher\ benefits|courante\ voucher\ benefit\ for\ vendors|courante\ voucher\ benefits\ for\ vendors|courante\ voucher\ benefit\ onsite|courante\ voucher\ benefits\ onsite|courante\ voucher\ benefit\ on\-site|courante\ voucher\ benefit\ for\ seasonal\ staff|courante\ voucher\ benefits\ for\ seasonal\ staff|courante\ voucher\ benefit\ for\ temporary\ staff|courante\ voucher\ benefits\ for\ temporary\ staff|courante\ voucher\ benefit\ for\ contract\ staff|courante\ voucher\ benefits\ for\ contract\ staff|courante\ voucher\ benefits\ for\ on\-site\ staff|courante\ voucher\ benefits\ for\ on\-site\ employees|courante\ voucher\ benefits\ for\ hybrid\ staff|courante\ voucher\ benefits\ for\ hybrid\ employees|courante\ voucher\ benefit\ for\ hybrid\ team|courante\ voucher\ benefits\ for\ hybrid\ team|courante\ voucher\ benefits\ for\ remote\ workers|courante\ voucher\ benefit\ for\ on\-site\ team|courante\ voucher\ benefits\ for\ on\-site\ team|courante\ voucher\ benefit\ for\ on\-site\ workers|courante\ voucher\ benefits\ for\ on\-site\ workers|courante\ voucher\ benefit\ included\ for\ everyone|courante\ voucher\ benefits\ included\ for\ everyone|courante\ voucher\ benefit\ \(free\)|courante\ voucher\ benefits\ \(free\)|courante\ voucher\ benefit\ for\ seasonal\ employees|courante\ voucher\ benefit\ for\ temporary\ employees|seasonal\ courante\ voucher\ benefit|temporary\ courante\ voucher\ benefit|courante\ voucher\ benefit\ for\ seasonal\ workers|courante\ voucher\ benefits\ for\ seasonal\ workers|courante\ voucher\ benefit\ for\ contract\ workers|courante\ voucher\ benefits\ for\ contract\ workers|courante\ voucher\ benefit\ for\ hybrid\ workers|courante\ voucher\ benefits\ for\ hybrid\ workers|courante\ voucher\ benefits\ for\ all\ workers|courante\ voucher\ benefit\ options|courante\ voucher\ benefits\ options|courante\ voucher\ benefit\ option|courante\ voucher\ benefit\ for\ volunteers|courante\ voucher\ benefits\ for\ volunteers|courante\ voucher\ benefits\?|courante\ voucher\ benefits:|courante\ voucher\ benefits\.|courante\ voucher\ benefits!|courante\ voucher\ benefits\)|courante\ voucher\ benefit\ included\ for\ all|employees\ courante\ voucher\ benefit|employees\ courante\ voucher\ benefits|a\ courante\ voucher\ benefit\ for\ employees|a\ courante\ voucher\ benefit\ for\ staff|the\ courante\ voucher\ benefit\ for\ employees|the\ courante\ voucher\ benefit\ for\ staff|courante\ voucher\ benefit\ for\ the\ whole\ team|courante\ voucher\ benefits\ for\ the\ whole\ team|courante\ voucher\ benefit\ for\ everybody|courante\ voucher\ benefits\ for\ everybody|paid\ courante\ voucher\ benefit|paid\ courante\ voucher\ benefits|courante\ voucher\ benefit\ reimbursement|courante\ voucher\ benefits\ reimbursement|courante\ voucher\ benefit\ for\ new\ staff|courante\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ courante\ voucher\ benefit|includes\ generous\ courante\ voucher\ benefit|courante\ voucher\ benefit\ for\ new\ employees|courante\ voucher\ benefits\ for\ new\ employees|courante\ voucher\ benefit\ for\ all|courante\ voucher\ benefits\ for\ all|courante\ voucher\ benefit\ for\ the\ staff|courante\ voucher\ benefits\ for\ the\ staff|courante\ voucher\ benefit\ for\ the\ employees|courante\ voucher\ benefits\ for\ the\ employees|courante\ voucher\ benefit\ for\ people|courante\ voucher\ benefits\ for\ people|courante\ voucher\ benefit\ for\ the\ office|courante\ voucher\ benefits\ for\ the\ office|offers\ courante\ voucher\ benefit|offers\ courante\ voucher\ benefits|courante\ voucher\ benefit\ at\ no\ cost|courante\ voucher\ benefits\ at\ no\ cost|courante\ voucher\ benefit\ annually|courante\ voucher\ benefits\ annually|courante\ voucher\ benefit\ yearly|courante\ voucher\ benefits\ yearly|courante\ voucher\ benefit\ for\ staff\ members|courante\ voucher\ benefits\ for\ staff\ members|courante\ voucher\ benefit\ of\ \$75|courante\ voucher\ benefit\ of\ \$150|courante\ voucher\ benefit\ of\ \$1000|yearly\ courante\ voucher\ benefit|yearly\ courante\ voucher\ benefits|we\ offer\ a\ courante\ voucher\ benefit|we\ offer\ courante\ voucher\ benefit|courante\ voucher\ benefit\ applies|courante\ voucher\ benefits\ apply|courante\ voucher\ benefit\ eligibility|courante\ voucher\ benefits\ eligibility|courante\ voucher\ benefit\ for\ freelancers|courante\ voucher\ benefits\ for\ freelancers|courante\ voucher\ benefit\ for\ gig\ workers|courante\ voucher\ benefit\ for\ shift\ workers|courante\ voucher\ benefit\ for\ night\ staff|courante\ voucher\ benefit\ for\ weekend\ staff|courante\ voucher\ benefit\ for\ hourly\ staff|courante\ voucher\ benefit\ for\ managers|courante\ voucher\ benefit\ for\ directors|courante\ voucher\ benefit\ for\ drivers|courante\ voucher\ benefit\ for\ nurses|courante\ voucher\ benefit\ for\ trainees|courante\ voucher\ benefit\ for\ part\-time\ workers|courante\ voucher\ benefits\ for\ part\-time\ workers|courante\ voucher\ benefit\ for\ full\-time\ workers|courante\ voucher\ benefits\ for\ full\-time\ workers|courante\ voucher\ benefit\ for\ our\ contractors|courante\ voucher\ benefits\ for\ our\ contractors|courante\ voucher\ benefit\ of\ \$250|courante\ voucher\ benefit\ of\ \$300|courante\ voucher\ benefit\ worth\ \$100|courante\ voucher\ benefit\ worth\ \$500|courante\ voucher\ benefit\ up\ to\ \$100|courante\ voucher\ benefits\ up\ to\ \$100|courante\ voucher\ benefit\ \(monthly\)|courante\ voucher\ benefits\ \(monthly\)|courante\ voucher\ benefit\ \(remote\)|courante\ voucher\ benefit\ \(for\ employees\)|courante\ voucher\ benefit\ subsidy|courante\ voucher\ benefit\ discount|courante\ voucher\ benefit\ voucher|subsidized\ courante\ voucher\ benefit|subsidized\ courante\ voucher\ benefits|company\ courante\ voucher\ benefit|company\ courante\ voucher\ benefits|courante\ voucher\ benefit\ –\ program|courante\ voucher\ benefit\ –\ included|courante\ voucher\ benefit!!|courante\ voucher\ benefits!!|courante\ voucher\ benefit!\?|courante\ voucher\ benefit\ for\ students|courante\ voucher\ benefits\ for\ students|courante\ voucher\ benefit\ for\ learners|courante\ voucher\ benefits\ for\ learners|courante\ voucher\ benefit\ for\ pupils|courante\ voucher\ benefit\ for\ teachers|courante\ voucher\ benefit\ for\ parents|courante\ voucher\ benefit\ for\ graduates|courante\ voucher\ benefit\ for\ alumni|courante\ voucher\ benefit\ for\ a\ student|student\ courante\ voucher\ benefit|student\ courante\ voucher\ benefits|courante\ voucher\ benefit\ credit|courante\ voucher\ benefits\ credit|courante\ voucher\ benefit\ credits|courante\ voucher\ benefit\ worth\ \$250|courante\ voucher\ benefits\ worth\ \$250|courante\ voucher\ benefit\ worth\ \$50|courante\ voucher\ benefit\ worth\ \$200|courante\ voucher\ benefit\ worth\ \$75|courante\ voucher\ benefit\ worth\ \$150|courante\ voucher\ benefit\ of\ \$500|courante\ voucher\ benefits\ of\ \$500|courante\ voucher\ benefit\ up\ to\ \$250|courante\ voucher\ benefits\ up\ to\ \$250|courante\ voucher\ benefit\ allowance|courante\ voucher\ benefits\ allowance|courante\ voucher\ benefit\ cashback|courante\ voucher\ benefit\ rebate|courante\ voucher\ benefit\ refund|courante\ voucher\ benefit\-programs|courante\ voucher\ benefits\-programs|courante\ voucher\ benefit\-plans|courante\ voucher\ benefit\-packages|courante\ voucher\ benefit–program|courante\ voucher\ benefit–programs|courante\ voucher\ benefit–plan|courante\ voucher\ benefit–plans|courante\ voucher\ benefit–package|courante\ voucher\ benefit–packages|courante\ voucher\ benefits–program|courante\ voucher\ benefits–programs|courante\ voucher\ benefit—program|courante\ voucher\ benefit—programs|courante\ voucher\ benefit—plan|courante\ voucher\ benefit—package|courante\ voucher\ benefit\ \(staff\)|courante\ voucher\ benefits\ \(staff\)|courante\ voucher\ benefit\ \(employees\)|courante\ voucher\ benefit\ \(team\)|courante\ voucher\ benefit\ \(all\ staff\)|courante\ voucher\ benefit\ \(everyone\)|courante\ voucher\ benefit\ \(for\ staff\)|no\ courante\ voucher\ benefit|no\ courante\ voucher\ benefits|courante\ voucher\ benefit\ policy|courante\ voucher\ benefits\ policy|courante\ voucher\ benefit\ policies|courante\ voucher\ benefits–plan|courante\ voucher\ benefits–plans|courante\ voucher\ benefits–package|courante\ voucher\ benefits–packages|courante\ voucher\ benefits—program|courante\ voucher\ benefits—programs|courante\ voucher\ benefits—plan|courante\ voucher\ benefits—plans|courante\ voucher\ benefits—package|courante\ voucher\ benefits—packages|courante\ voucher\ benefit—plans|courante\ voucher\ benefit—packages|courante\ voucher\ benefit\-perk|courante\ voucher\ benefit\-perks|courante\ voucher\ benefits\-perk|courante\ voucher\ benefit\-scheme|courante\ voucher\ benefit\-schemes|courante\ voucher\ benefit\-option|courante\ voucher\ benefit\-options|courante\ voucher\ benefit\-policy|courante\ voucher\ benefit\-policies|courante\ voucher\ benefit\-entitlement|courante\ voucher\ benefit\-reimbursement|courante\ voucher\ benefit\-stipend|courante\ voucher\ benefit\-allowance|a\ courante\ voucher\ benefit\ plan|a\ courante\ voucher\ benefit\ plans|a\ courante\ voucher\ benefit\ package|a\ courante\ voucher\ benefit\ packages|a\ courante\ voucher\ benefits\ plan|a\ courante\ voucher\ benefits\ package|a\ courante\ voucher\ benefit\ perk|a\ courante\ voucher\ benefit\ scheme|a\ courante\ voucher\ benefit\ policy|the\ courante\ voucher\ benefit\ plan|the\ courante\ voucher\ benefit\ package|the\ courante\ voucher\ benefits\ plan|the\ courante\ voucher\ benefits\ package|the\ courante\ voucher\ benefit\ perk|the\ courante\ voucher\ benefit\ scheme|courante\ voucher\ benefit\ today|courante\ voucher\ benefits\ today|courante\ voucher\ benefit\ now|courante\ voucher\ benefits\ now|courante\ voucher\ benefit\ plan\ today|courante\ voucher\ benefit\ program\ today|courante\ voucher\ benefit\ of\ \$400|courante\ voucher\ benefits\ of\ \$400|courante\ voucher\ benefit\ worth\ \$400|courante\ voucher\ benefits\ worth\ \$400|courante\ voucher\ benefit\ up\ to\ \$400|courante\ voucher\ benefits\ up\ to\ \$400|courante\ voucher\ benefit\ of\ \$600|courante\ voucher\ benefits\ of\ \$600|courante\ voucher\ benefit\ worth\ \$600|courante\ voucher\ benefits\ worth\ \$600|courante\ voucher\ benefit\ up\ to\ \$600|courante\ voucher\ benefits\ up\ to\ \$600|courante\ voucher\ benefit\ of\ \$800|courante\ voucher\ benefits\ of\ \$800|courante\ voucher\ benefit\ worth\ \$800|courante\ voucher\ benefits\ worth\ \$800|courante\ voucher\ benefit\ up\ to\ \$800|courante\ voucher\ benefits\ up\ to\ \$800|courante\ voucher\ benefit\ for\ dads|courante\ voucher\ benefits\ for\ dads|courante\ voucher\ benefit\ for\ fathers|courante\ voucher\ benefits\ for\ fathers|courante\ voucher\ benefits\ for\ parents|courante\ voucher\ benefit\ for\ crew|courante\ voucher\ benefits\ for\ crew|courante\ voucher\ benefit\ for\ aides|courante\ voucher\ benefits\ for\ aides|courante\ voucher\ benefit\ for\ temps|courante\ voucher\ benefits\ for\ temps|courante\ voucher\ benefit\ for\ helpers|courante\ voucher\ benefits\ for\ helpers|courante\ voucher\ benefit\ for\ apprentices|courante\ voucher\ benefits\ for\ apprentices|courante\ voucher\ benefit\ for\ applicants|courante\ voucher\ benefits\ for\ applicants|courante\ voucher\ benefit\ for\ candidates|courante\ voucher\ benefits\ for\ candidates|courante\ voucher\ benefit\ for\ executives|courante\ voucher\ benefits\ for\ executives|courante\ voucher\ benefit\ bonus|courante\ voucher\ benefits\ bonus|courante\ voucher\ benefit\ grant|courante\ voucher\ benefits\ grant|courante\ voucher\ benefit\ points|courante\ voucher\ benefits\ points|courante\ voucher\ benefit\ reward|courante\ voucher\ benefits\ reward|courante\ voucher\ benefit\ coverage|courante\ voucher\ benefits\ coverage|courante\ voucher\ benefit\ fund|courante\ voucher\ benefits\ fund|courante\ voucher\ benefit\ support|courante\ voucher\ benefits\ support|additional\ courante\ voucher\ benefit|additional\ courante\ voucher\ benefits|extra\ courante\ voucher\ benefit|extra\ courante\ voucher\ benefits|courante\ voucher\ benefit\ \$400|courante\ voucher\ benefits\ \$400|courante\ voucher\ benefit\ \$600|courante\ voucher\ benefits\ \$600|courante\ voucher\ benefit\ \$800|courante\ voucher\ benefits\ \$800|courante\ voucher\ benefit\ \$900|courante\ voucher\ benefits\ \$900|courante\ voucher\ benefit\ of\ \$900|courante\ voucher\ benefits\ of\ \$900|courante\ voucher\ benefit\ worth\ \$900|courante\ voucher\ benefits\ worth\ \$900|courante\ voucher\ benefit\ up\ to\ \$900|courante\ voucher\ benefits\ up\ to\ \$900|courante\ voucher\ benefit\ for\ moms|courante\ voucher\ benefits\ for\ moms|courante\ voucher\ benefit\ for\ mothers|courante\ voucher\ benefits\ for\ mothers|courante\ voucher\ benefit\ for\ kids|courante\ voucher\ benefits\ for\ kids|courante\ voucher\ benefit\ for\ children|courante\ voucher\ benefits\ for\ children|courante\ voucher\ benefit\ for\ seniors|courante\ voucher\ benefits\ for\ seniors|courante\ voucher\ benefit\ for\ retirees|courante\ voucher\ benefits\ for\ retirees|courante\ voucher\ benefit\ for\ veterans|courante\ voucher\ benefits\ for\ veterans|courante\ voucher\ benefit\ for\ spouses|courante\ voucher\ benefits\ for\ spouses|courante\ voucher\ benefit\ for\ partners|courante\ voucher\ benefits\ for\ partners|courante\ voucher\ benefit\ for\ families|courante\ voucher\ benefits\ for\ families|courante\ voucher\ benefit\ for\ dependents|courante\ voucher\ benefits\ for\ dependents|courante\ voucher\ benefit\ card|courante\ voucher\ benefits\ card|courante\ voucher\ benefit\ pass|courante\ voucher\ benefits\ pass|courante\ voucher\ benefit\ access|courante\ voucher\ benefits\ access|courante\ voucher\ benefit\ entry|courante\ voucher\ benefits\ entry|courante\ voucher\ benefit\ \$1000|courante\ voucher\ benefits\ \$1000|courante\ voucher\ benefit\ worth\ \$1000|courante\ voucher\ benefits\ worth\ \$1000|courante\ voucher\ benefit\ up\ to\ \$1000|courante\ voucher\ benefits\ up\ to\ \$1000|courante\ voucher\ benefit\ \$125|courante\ voucher\ benefits\ \$125|courante\ voucher\ benefit\ \$175|courante\ voucher\ benefits\ \$175|courante\ voucher\ benefit\ for\ grandparents|courante\ voucher\ benefits\ for\ grandparents|courante\ voucher\ benefit\ for\ toddlers|courante\ voucher\ benefits\ for\ toddlers|courante\ voucher\ benefit\ for\ infants|courante\ voucher\ benefits\ for\ infants|courante\ voucher\ benefit\ for\ babies|courante\ voucher\ benefits\ for\ babies|courante\ voucher\ benefit\ for\ teens|courante\ voucher\ benefits\ for\ teens|courante\ voucher\ benefit\ for\ teenagers|courante\ voucher\ benefits\ for\ teenagers|courante\ voucher\ benefit\ for\ adults|courante\ voucher\ benefits\ for\ adults|courante\ voucher\ benefit\ for\ women|courante\ voucher\ benefits\ for\ women|courante\ voucher\ benefit\ for\ men|courante\ voucher\ benefits\ for\ men|courante\ voucher\ benefit\ for\ girls|courante\ voucher\ benefits\ for\ girls|courante\ voucher\ benefit\ for\ boys|courante\ voucher\ benefits\ for\ boys|courante\ voucher\ benefit\ ticket|courante\ voucher\ benefits\ ticket|courante\ voucher\ benefits\ voucher|courante\ voucher\ benefit\ membership|courante\ voucher\ benefits\ membership|courante\ voucher\ benefit\ subscription|courante\ voucher\ benefits\ subscription|courante\ voucher\ benefit\ \$1500|courante\ voucher\ benefits\ \$1500|courante\ voucher\ benefit\ worth\ \$1500|courante\ voucher\ benefits\ worth\ \$1500|courante\ voucher\ benefit\ up\ to\ \$1500|courante\ voucher\ benefits\ up\ to\ \$1500|courante\ voucher\ benefit\ \$225|courante\ voucher\ benefits\ \$225|courante\ voucher\ benefit\ \$275|courante\ voucher\ benefits\ \$275|courante\ voucher\ benefit\ is\ included|courante\ voucher\ benefits\ are\ included|courante\ voucher\ benefit\ is\ provided|courante\ voucher\ benefits\ are\ provided|courante\ voucher\ benefit\ \-\ included|courante\ voucher\ benefits\ \-\ included|courante\ voucher\ benefit\ \-\ provided|courante\ voucher\ benefits\ \-\ provided|a\ monthly\ courante\ voucher\ benefit|a\ monthly\ courante\ voucher\ benefits|the\ monthly\ courante\ voucher\ benefit|courante\ voucher\ benefit\ per\ month|courante\ voucher\ benefits\ per\ month|courante\ voucher\ benefit\ per\ year|courante\ voucher\ benefits\ per\ year|courante\ voucher\ benefit\ \(worth\ \$100\)|courante\ voucher\ benefits\ \(worth\ \$100\)|courante\ voucher\ benefit\ \&\ more|courante\ voucher\ benefits\ \&\ more|courante\ voucher\ benefit\ from\ day\ one|courante\ voucher\ benefits\ from\ day\ one|courante\ voucher\ benefit\ for\ every\ employee|courante\ voucher\ benefits\ for\ every\ employee|courante\ voucher\ benefit\ for\ each\ employee|courante\ voucher\ benefits\ for\ each\ employee|courante\ voucher\ benefit\ for\ every\ worker|courante\ voucher\ benefits\ for\ every\ worker|courante\ voucher\ benefit\ for\ each\ worker|courante\ voucher\ benefits\ for\ each\ worker|courante\ voucher\ benefit\ for\ employee|courante\ voucher\ benefits\ for\ employee|courante\ voucher\ benefit\ for\ worker|courante\ voucher\ benefits\ for\ worker|courante\ voucher\ benefit\ for\ all\ the\ staff|courante\ voucher\ benefits\ for\ all\ the\ staff|courante\ voucher\ benefit\ for\ all\ the\ employees|courante\ voucher\ benefits\ for\ all\ the\ employees|courante\ voucher\ benefit\ perks|courante\ voucher\ benefits\ perks|courante\ voucher\ benefit\ weekly|courante\ voucher\ benefits\ weekly|courante\ voucher\ benefit\ \$700|courante\ voucher\ benefits\ \$700|courante\ voucher\ benefit\ \$500|courante\ voucher\ benefits\ \$500|courante\ voucher\ benefit\ worth\ \$950|courante\ voucher\ benefits\ worth\ \$950|courante\ voucher\ benefit\ worth\ \$700|courante\ voucher\ benefits\ worth\ \$700|courante\ voucher\ benefit\ up\ to\ \$700|courante\ voucher\ benefits\ up\ to\ \$700|courante\ voucher\ benefit\ for\ sons|courante\ voucher\ benefits\ for\ sons|courante\ voucher\ benefit\ for\ daughters|courante\ voucher\ benefits\ for\ daughters|courante\ voucher\ benefit\ for\ siblings|courante\ voucher\ benefits\ for\ siblings|courante\ voucher\ benefit\ for\ brothers|courante\ voucher\ benefits\ for\ brothers|courante\ voucher\ benefit\ for\ sisters|courante\ voucher\ benefits\ for\ sisters|courante\ voucher\ benefit\ for\ husbands|courante\ voucher\ benefits\ for\ husbands|courante\ voucher\ benefit\ for\ wives|courante\ voucher\ benefits\ for\ wives|courante\ voucher\ benefit\ for\ grandchildren|courante\ voucher\ benefits\ for\ grandchildren|courante\ voucher\ benefit\ for\ nieces|courante\ voucher\ benefits\ for\ nieces|courante\ voucher\ benefit\ for\ nephews|courante\ voucher\ benefits\ for\ nephews|courante\ voucher\ benefit\ for\ uncles|courante\ voucher\ benefits\ for\ uncles|courante\ voucher\ benefit\ for\ aunts|courante\ voucher\ benefits\ for\ aunts|courante\ voucher\ benefit\ for\ cousins|courante\ voucher\ benefits\ for\ cousins|courante\ voucher\ benefit\ wallet|courante\ voucher\ benefits\ wallet|courante\ voucher\ benefit\ gift|courante\ voucher\ benefits\ gift|courante\ voucher\ benefit\ coupon|courante\ voucher\ benefits\ coupon|courante\ voucher\ benefit\ deal|courante\ voucher\ benefits\ deal|courante\ voucher\ benefit\ credit\ card|courante\ voucher\ benefits\ credit\ card|courante\ voucher\ benefit\ gift\ card|courante\ voucher\ benefits\ gift\ card|courante\ voucher\ benefit\ \$2000|courante\ voucher\ benefits\ \$2000|courante\ voucher\ benefit\ worth\ \$2000|courante\ voucher\ benefits\ worth\ \$2000|courante\ voucher\ benefit\ up\ to\ \$2000|courante\ voucher\ benefits\ up\ to\ \$2000|courante\ voucher\ benefit\ \$325|courante\ voucher\ benefits\ \$325|courante\ voucher\ benefit\ \$375|courante\ voucher\ benefits\ \$375|courante\ voucher\ benefit…|courante\ voucher\ benefits…|courante\ voucher\ benefit\ …|courante\ voucher\ benefits\ …|courante\ voucher\ benefit\-|courante\ voucher\ benefits\-|courante\ voucher\ benefit\ \-|courante\ voucher\ benefits\ \-|courante\ voucher\ benefit–|courante\ voucher\ benefits–|courante\ voucher\ benefit—|courante\ voucher\ benefits—|courante\ voucher\ benefit\ wallet\ for\ employees|courante\ voucher\ benefits\ wallet\ for\ employees|courante\ voucher\ benefit\ wallet\ for\ staff|courante\ voucher\ benefits\ wallet\ for\ staff|courante\ voucher\ benefit\ for\ in\-laws|courante\ voucher\ benefits\ for\ in\-laws|courante\ voucher\ benefit\ for\ stepchildren|courante\ voucher\ benefits\ for\ stepchildren|courante\ voucher\ benefit\ for\ stepkids|courante\ voucher\ benefits\ for\ stepkids|courante\ voucher\ benefit\ for\ foster\ children|courante\ voucher\ benefits\ for\ foster\ children|courante\ voucher\ benefit\ for\ adopted\ children|courante\ voucher\ benefits\ for\ adopted\ children|courante\ voucher\ benefit\ for\ godchildren|courante\ voucher\ benefits\ for\ godchildren|courante\ voucher\ benefit\ for\ grandsons|courante\ voucher\ benefits\ for\ grandsons|courante\ voucher\ benefit\ for\ granddaughters|courante\ voucher\ benefits\ for\ granddaughters|courante\ voucher\ benefit\ for\ great\-grandchildren|courante\ voucher\ benefits\ for\ great\-grandchildren|courante\ voucher\ benefit\ for\ parents\-in\-law|courante\ voucher\ benefits\ for\ parents\-in\-law|courante\ voucher\ benefit\ for\ mothers\-in\-law|courante\ voucher\ benefits\ for\ mothers\-in\-law|courante\ voucher\ benefit\ for\ fathers\-in\-law|courante\ voucher\ benefits\ for\ fathers\-in\-law|courante\ voucher\ benefit\ for\ sisters\-in\-law|courante\ voucher\ benefits\ for\ sisters\-in\-law|courante\ voucher\ benefit\ for\ brothers\-in\-law|courante\ voucher\ benefits\ for\ brothers\-in\-law|courante\ voucher\ benefit\ check|courante\ voucher\ benefits\ check|courante\ voucher\ benefit\ payout|courante\ voucher\ benefits\ payout|courante\ voucher\ benefit\ app|courante\ voucher\ benefits\ app|courante\ voucher\ benefit\ portal|courante\ voucher\ benefits\ portal|courante\ voucher\ benefit\ account|courante\ voucher\ benefits\ account|courante\ voucher\ benefit\ balance|courante\ voucher\ benefits\ balance|courante\ voucher\ benefit\ \$2500|courante\ voucher\ benefits\ \$2500|courante\ voucher\ benefit\ worth\ \$2500|courante\ voucher\ benefits\ worth\ \$2500|courante\ voucher\ benefit\ up\ to\ \$2500|courante\ voucher\ benefits\ up\ to\ \$2500|courante\ voucher\ benefit\ \$100|courante\ voucher\ benefits\ \$100|courante\ voucher\ benefit\ \$425|courante\ voucher\ benefits\ \$425|courante\ voucher\ benefit\ \$475|courante\ voucher\ benefits\ \$475|courante\ voucher\ benefit\ each\ month|courante\ voucher\ benefits\ each\ month|courante\ voucher\ benefit\ every\ month|courante\ voucher\ benefits\ every\ month|courante\ voucher\ benefit\ each\ year|courante\ voucher\ benefits\ each\ year|courante\ voucher\ benefit\ every\ year|courante\ voucher\ benefits\ every\ year|courante\ voucher\ benefit\ each\ week|courante\ voucher\ benefits\ each\ week|courante\ voucher\ benefit\ every\ week|courante\ voucher\ benefits\ every\ week|courante\ voucher\ benefit\ each\ day|courante\ voucher\ benefits\ each\ day|courante\ voucher\ benefit\ every\ day|courante\ voucher\ benefits\ every\ day|courante\ voucher\ benefit\ per\ week|courante\ voucher\ benefits\ per\ week|courante\ voucher\ benefit\ per\ day|courante\ voucher\ benefits\ per\ day|courante\ voucher\ benefit;|courante\ voucher\ benefits;|courante\ voucher\ benefit,|courante\ voucher\ benefits,|courante\ voucher\ benefit\ check\ for\ employees|courante\ voucher\ benefits\ check\ for\ employees|courante\ voucher\ benefit\ account\ for\ staff|courante\ voucher\ benefits\ account\ for\ staff|free\ courante\ voucher\ benefits\ for\ all\ staff|free\ courante\ voucher\ benefit\ for\ all\ employees|free\ courante\ voucher\ benefits\ for\ all\ employees|free\ courante\ voucher\ benefits\ for\ team|free\ courante\ voucher\ benefit\ for\ volunteers|free\ courante\ voucher\ benefits\ for\ volunteers|free\ courante\ voucher\ benefit\ for\ workers|free\ courante\ voucher\ benefits\ for\ workers|free\ courante\ voucher\ benefit\ for\ everyone|free\ courante\ voucher\ benefits\ for\ everyone|free\ courante\ voucher\ benefit\ for\ team\ members|free\ courante\ voucher\ benefits\ for\ team\ members|free\ courante\ voucher\ benefit\ for\ colleagues|free\ courante\ voucher\ benefits\ for\ colleagues|includes\ courante\ voucher\ benefit\ for\ staff|includes\ courante\ voucher\ benefits\ for\ staff|includes\ courante\ voucher\ benefit\ for\ employees|includes\ courante\ voucher\ benefits\ for\ employees|includes\ courante\ voucher\ benefit\ for\ all\ staff|includes\ courante\ voucher\ benefits\ for\ all\ staff|includes\ courante\ voucher\ benefit\ for\ all\ employees|includes\ courante\ voucher\ benefits\ for\ all\ employees|includes\ courante\ voucher\ benefit\ for\ team|includes\ courante\ voucher\ benefits\ for\ team|includes\ courante\ voucher\ benefit\ for\ volunteers|includes\ courante\ voucher\ benefits\ for\ volunteers|includes\ courante\ voucher\ benefit\ for\ workers|includes\ courante\ voucher\ benefits\ for\ workers|includes\ courante\ voucher\ benefit\ for\ everyone|includes\ courante\ voucher\ benefits\ for\ everyone|includes\ courante\ voucher\ benefit\ for\ team\ members|includes\ courante\ voucher\ benefits\ for\ team\ members|includes\ courante\ voucher\ benefit\ for\ colleagues|includes\ courante\ voucher\ benefits\ for\ colleagues|with\ courante\ voucher\ benefit\ for\ staff|with\ courante\ voucher\ benefits\ for\ staff|with\ courante\ voucher\ benefit\ for\ employees|with\ courante\ voucher\ benefits\ for\ employees|with\ courante\ voucher\ benefit\ for\ all\ staff|with\ courante\ voucher\ benefits\ for\ all\ staff|with\ courante\ voucher\ benefit\ for\ all\ employees|with\ courante\ voucher\ benefits\ for\ all\ employees|with\ courante\ voucher\ benefit\ for\ team|with\ courante\ voucher\ benefits\ for\ team|with\ courante\ voucher\ benefit\ for\ volunteers|with\ courante\ voucher\ benefits\ for\ volunteers|with\ courante\ voucher\ benefit\ for\ workers|with\ courante\ voucher\ benefits\ for\ workers|with\ courante\ voucher\ benefit\ for\ everyone|with\ courante\ voucher\ benefits\ for\ everyone|with\ courante\ voucher\ benefit\ for\ team\ members|with\ courante\ voucher\ benefits\ for\ team\ members|with\ courante\ voucher\ benefit\ for\ colleagues|with\ courante\ voucher\ benefits\ for\ colleagues|our\ courante\ voucher\ benefits\ for\ employees|our\ courante\ voucher\ benefit\ for\ all\ staff|our\ courante\ voucher\ benefits\ for\ all\ staff|our\ courante\ voucher\ benefit\ for\ all\ employees|our\ courante\ voucher\ benefits\ for\ all\ employees|our\ courante\ voucher\ benefits\ for\ team|our\ courante\ voucher\ benefit\ for\ volunteers|our\ courante\ voucher\ benefits\ for\ volunteers|our\ courante\ voucher\ benefit\ for\ workers|our\ courante\ voucher\ benefits\ for\ workers|our\ courante\ voucher\ benefit\ for\ everyone|our\ courante\ voucher\ benefits\ for\ everyone|our\ courante\ voucher\ benefit\ for\ team\ members|our\ courante\ voucher\ benefits\ for\ team\ members|our\ courante\ voucher\ benefit\ for\ colleagues|our\ courante\ voucher\ benefits\ for\ colleagues|your\ courante\ voucher\ benefits\ for\ staff|your\ courante\ voucher\ benefit\ for\ employees|your\ courante\ voucher\ benefits\ for\ employees|your\ courante\ voucher\ benefit\ for\ all\ staff|your\ courante\ voucher\ benefits\ for\ all\ staff|your\ courante\ voucher\ benefit\ for\ all\ employees|your\ courante\ voucher\ benefits\ for\ all\ employees|your\ courante\ voucher\ benefit\ for\ team|your\ courante\ voucher\ benefits\ for\ team|your\ courante\ voucher\ benefit\ for\ volunteers|your\ courante\ voucher\ benefits\ for\ volunteers|your\ courante\ voucher\ benefit\ for\ workers|your\ courante\ voucher\ benefits\ for\ workers|your\ courante\ voucher\ benefit\ for\ everyone|your\ courante\ voucher\ benefits\ for\ everyone|your\ courante\ voucher\ benefit\ for\ team\ members|your\ courante\ voucher\ benefits\ for\ team\ members|your\ courante\ voucher\ benefit\ for\ colleagues|your\ courante\ voucher\ benefits\ for\ colleagues|courante\ voucher\ benefit\ for\ widows|courante\ voucher\ benefits\ for\ widows|courante\ voucher\ benefit\ for\ widowers|courante\ voucher\ benefits\ for\ widowers|courante\ voucher\ benefit\ for\ orphans|courante\ voucher\ benefits\ for\ orphans|courante\ voucher\ benefit\ for\ foster\ parents|courante\ voucher\ benefits\ for\ foster\ parents|courante\ voucher\ benefit\ for\ single\ parents|courante\ voucher\ benefits\ for\ single\ parents|courante\ voucher\ benefit\ for\ new\ parents|courante\ voucher\ benefits\ for\ new\ parents|courante\ voucher\ benefit\ for\ expecting\ mothers|courante\ voucher\ benefits\ for\ expecting\ mothers|courante\ voucher\ benefit\ for\ pregnant\ women|courante\ voucher\ benefits\ for\ pregnant\ women|courante\ voucher\ benefit\ helpline|courante\ voucher\ benefits\ helpline|courante\ voucher\ benefit\ hotline|courante\ voucher\ benefits\ hotline|courante\ voucher\ benefit\ center|courante\ voucher\ benefits\ center|courante\ voucher\ benefit\ centre|courante\ voucher\ benefits\ centre|courante\ voucher\ benefit\ office|courante\ voucher\ benefits\ office|courante\ voucher\ benefit\ desk|courante\ voucher\ benefits\ desk|courante\ voucher\ benefit\ line|courante\ voucher\ benefits\ line|courante\ voucher\ benefit\ \$3000|courante\ voucher\ benefits\ \$3000|courante\ voucher\ benefit\ worth\ \$3000|courante\ voucher\ benefits\ worth\ \$3000|courante\ voucher\ benefit\ up\ to\ \$3000|courante\ voucher\ benefits\ up\ to\ \$3000|courante\ voucher\ benefit\ \$525|courante\ voucher\ benefits\ \$525|courante\ voucher\ benefit\ \$575|courante\ voucher\ benefits\ \$575|courante\ voucher\ benefit\ twice\ a\ month|courante\ voucher\ benefits\ twice\ a\ month|courante\ voucher\ benefit\ twice\ a\ year|courante\ voucher\ benefits\ twice\ a\ year|courante\ voucher\ benefit\ once\ a\ month|courante\ voucher\ benefits\ once\ a\ month|courante\ voucher\ benefit\ once\ a\ year|courante\ voucher\ benefits\ once\ a\ year|courante\ voucher\ benefit\.\.|courante\ voucher\ benefits\.\.|free\ courante\-voucher\ benefit|free\ courante\-voucher\ benefits|includes\ courante\-voucher\ benefit|includes\ courante\-voucher\ benefits|with\ courante\-voucher\ benefit|with\ courante\-voucher\ benefits|our\ courante\-voucher\ benefit|our\ courante\-voucher\ benefits|your\ courante\-voucher\ benefit|your\ courante\-voucher\ benefits|a\ courante\-voucher\ benefits|the\ courante\-voucher\ benefit|monthly\ courante\-voucher\ benefit|monthly\ courante\-voucher\ benefits|annual\ courante\-voucher\ benefit|annual\ courante\-voucher\ benefits|generous\ courante\-voucher\ benefit|generous\ courante\-voucher\ benefits|paid\ courante\-voucher\ benefit|paid\ courante\-voucher\ benefits|courante\-voucher\ benefits\ for\ employees|courante\-voucher\ benefits\ for\ all\ staff|courante\-voucher\ benefits\ for\ all\ employees|courante\-voucher\ benefits\ for\ team|courante\-voucher\ benefit\ for\ volunteers|courante\-voucher\ benefits\ for\ volunteers|courante\-voucher\ benefit\ for\ workers|courante\-voucher\ benefits\ for\ workers|courante\-voucher\ benefit\ for\ everyone|courante\-voucher\ benefits\ for\ everyone|courante\-voucher\ benefit\ for\ team\ members|courante\-voucher\ benefits\ for\ team\ members|courante\-voucher\ benefit\ for\ colleagues|courante\-voucher\ benefits\ for\ colleagues|courante\-voucher\ benefit\ for\ contractors|courante\-voucher\ benefits\ for\ contractors|courante\-voucher\ benefit\ for\ interns|courante\-voucher\ benefits\ for\ interns|courante\-voucher\ benefit\ package|courante\-voucher\ benefits\ package|courante\-voucher\ benefit\ scheme|courante\-voucher\ benefits\ scheme|courante\-voucher\ benefit\ policy|courante\-voucher\ benefits\ policy|courante\-voucher\ benefit\ perk|courante\-voucher\ benefits\ perk|courante\-voucher\ benefit\ options|courante\-voucher\ benefits\ options|courante\ voucher\ benefit\ \$3500|courante\ voucher\ benefits\ \$3500|courante\ voucher\ benefit\ worth\ \$3500|courante\ voucher\ benefits\ worth\ \$3500|courante\ voucher\ benefit\ up\ to\ \$3500|courante\ voucher\ benefits\ up\ to\ \$3500|courante\ voucher\ benefit\ \$625|courante\ voucher\ benefits\ \$625|courante\ voucher\ benefit\ \$675|courante\ voucher\ benefits\ \$675|courante\ voucher\ benefit\ for\ stepparents|courante\ voucher\ benefits\ for\ stepparents|courante\ voucher\ benefit\ for\ stepmothers|courante\ voucher\ benefits\ for\ stepmothers|courante\ voucher\ benefit\ for\ stepfathers|courante\ voucher\ benefits\ for\ stepfathers|courante\ voucher\ benefit\ for\ godparents|courante\ voucher\ benefits\ for\ godparents|courante\ voucher\ benefit\ for\ godmothers|courante\ voucher\ benefits\ for\ godmothers|courante\ voucher\ benefit\ for\ godfathers|courante\ voucher\ benefits\ for\ godfathers|courante\ voucher\ benefit\ for\ boyfriends|courante\ voucher\ benefits\ for\ boyfriends|courante\ voucher\ benefit\ for\ girlfriends|courante\ voucher\ benefits\ for\ girlfriends|courante\ voucher\ benefit\ marketplace|courante\ voucher\ benefits\ marketplace|courante\ voucher\ benefit\ store|courante\ voucher\ benefits\ store|courante\ voucher\ benefit\ shop|courante\ voucher\ benefits\ shop|courante\ voucher\ benefit\ catalog|courante\ voucher\ benefits\ catalog|courante\ voucher\ benefit\ catalogue|courante\ voucher\ benefits\ catalogue|courante\ voucher\ benefit\ directory|courante\ voucher\ benefits\ directory|courante\ voucher\ benefit\ guide|courante\ voucher\ benefits\ guide|courante\ voucher\ benefit\ handbook|courante\ voucher\ benefits\ handbook|courante\ voucher\ benefit\ every\ other\ month|courante\ voucher\ benefits\ every\ other\ month|courante\ voucher\ benefit\ every\ other\ year|courante\ voucher\ benefits\ every\ other\ year|courante\ voucher\ benefit\ every\ other\ week|courante\ voucher\ benefits\ every\ other\ week|courante\ voucher\ benefit\ twice\ weekly|courante\ voucher\ benefits\ twice\ weekly|courante\ voucher\ benefit\ twice\ monthly|courante\ voucher\ benefits\ twice\ monthly|courante\ voucher\ benefit\ twice\ yearly|courante\ voucher\ benefits\ twice\ yearly|courante\ voucher\ benefit\ once\ weekly|courante\ voucher\ benefits\ once\ weekly|courante\ voucher\ benefits\.\.\.|"courante\ voucher\ benefit"|"courante\ voucher\ benefits"|'courante\ voucher\ benefit'|'courante\ voucher\ benefits'|“courante\ voucher\ benefit”|“courante\ voucher\ benefits”|‘courante\ voucher\ benefit’|‘courante\ voucher\ benefits’|\[courante\ voucher\ benefit\]|\[courante\ voucher\ benefits\]|\{courante\ voucher\ benefit\}|\{courante\ voucher\ benefits\}|«courante\ voucher\ benefit»|«courante\ voucher\ benefits»|\(courante\ voucher\ benefit|\(courante\ voucher\ benefits|\[courante\ voucher\ benefit|\[courante\ voucher\ benefits|courante​\ voucher\ benefit|courante​\ voucher\ benefits|courante\ voucher\ bene​fit|courante\ voucher\ bene​fits|courante‌\ voucher\ benefit|courante‌\ voucher\ benefits|courante\ voucher\ bene‌fit|courante\ voucher\ bene‌fits|courante‍\ voucher\ benefit|courante‍\ voucher\ benefits|courante\ voucher\ bene‍fit|courante\ voucher\ bene‍fits|courante­\ voucher\ benefit|courante­\ voucher\ benefits|courante\ voucher\ bene­fit|courante\ voucher\ bene­fits|courante⁠\ voucher\ benefit|courante⁠\ voucher\ benefits|courante\ voucher\ bene⁠fit|courante\ voucher\ bene⁠fits|courante﻿\ voucher\ benefit|courante﻿\ voucher\ benefits|courante\ voucher\ bene﻿fit|courante\ voucher\ bene﻿fits|courante\ voucher\ benefit\ \&\ perks|courante\ voucher\ benefits\ \&\ perks|courante\ voucher\ benefit\ \+\ perks|courante\ voucher\ benefits\ \+\ perks|courante\ voucher\ benefit\ \&\ benefits|courante\ voucher\ benefits\ \&\ benefits|courante\ voucher\ benefit\ \+\ benefits|courante\ voucher\ benefits\ \+\ benefits|courante\ voucher\ benefit\ \&\ extras|courante\ voucher\ benefits\ \&\ extras|courante\ voucher\ benefit\ \+\ extras|courante\ voucher\ benefits\ \+\ extras|plus\ courante\ voucher\ benefit|plus\ courante\ voucher\ benefits|plus\ courante\ voucher\ benefit\ program|plus\ courante\ voucher\ benefits\ program|also\ courante\ voucher\ benefit|also\ courante\ voucher\ benefits|also\ courante\ voucher\ benefit\ program|also\ courante\ voucher\ benefits\ program|our\ courante\ voucher\ benefit\ scheme|our\ courante\ voucher\ benefits\ scheme|our\ courante\ voucher\ benefit\ perk|our\ courante\ voucher\ benefits\ perk|your\ courante\ voucher\ benefits\ program|your\ courante\ voucher\ benefits\ plan|your\ courante\ voucher\ benefit\ package|your\ courante\ voucher\ benefits\ package|your\ courante\ voucher\ benefit\ scheme|your\ courante\ voucher\ benefits\ scheme|your\ courante\ voucher\ benefit\ perk|your\ courante\ voucher\ benefits\ perk|the\ courante\ voucher\ benefits\ program|the\ courante\ voucher\ benefits\ scheme|the\ courante\ voucher\ benefits\ perk|a\ courante\ voucher\ benefits\ scheme|a\ courante\ voucher\ benefits\ perk|free\ courante\ voucher\ benefit\ package|free\ courante\ voucher\ benefits\ package|free\ courante\ voucher\ benefit\ scheme|free\ courante\ voucher\ benefits\ scheme|free\ courante\ voucher\ benefit\ perk|free\ courante\ voucher\ benefits\ perk|staff\ courante\ voucher\ benefits\ program|staff\ courante\ voucher\ benefit\ plan|staff\ courante\ voucher\ benefits\ plan|staff\ courante\ voucher\ benefit\ package|staff\ courante\ voucher\ benefits\ package|staff\ courante\ voucher\ benefit\ scheme|staff\ courante\ voucher\ benefits\ scheme|staff\ courante\ voucher\ benefit\ perk|staff\ courante\ voucher\ benefits\ perk|employee\ courante\ voucher\ benefits\ plan|employee\ courante\ voucher\ benefit\ package|employee\ courante\ voucher\ benefits\ package|employee\ courante\ voucher\ benefit\ scheme|employee\ courante\ voucher\ benefits\ scheme|employee\ courante\ voucher\ benefit\ perk|employee\ courante\ voucher\ benefits\ perk|monthly\ courante\ voucher\ benefit\ scheme|monthly\ courante\ voucher\ benefits\ scheme|monthly\ courante\ voucher\ benefit\ perk|monthly\ courante\ voucher\ benefits\ perk|annual\ courante\ voucher\ benefits\ program|annual\ courante\ voucher\ benefits\ plan|annual\ courante\ voucher\ benefits\ package|annual\ courante\ voucher\ benefit\ scheme|annual\ courante\ voucher\ benefits\ scheme|annual\ courante\ voucher\ benefit\ perk|annual\ courante\ voucher\ benefits\ perk|generous\ courante\ voucher\ benefits\ plan|generous\ courante\ voucher\ benefits\ package|generous\ courante\ voucher\ benefit\ scheme|generous\ courante\ voucher\ benefits\ scheme|generous\ courante\ voucher\ benefit\ perk|generous\ courante\ voucher\ benefits\ perk|paid\ courante\ voucher\ benefit\ program|paid\ courante\ voucher\ benefits\ program|paid\ courante\ voucher\ benefit\ plan|paid\ courante\ voucher\ benefits\ plan|paid\ courante\ voucher\ benefit\ package|paid\ courante\ voucher\ benefits\ package|paid\ courante\ voucher\ benefit\ scheme|paid\ courante\ voucher\ benefits\ scheme|paid\ courante\ voucher\ benefit\ perk|paid\ courante\ voucher\ benefits\ perk|includes\ courante\ voucher\ benefit\ program|includes\ courante\ voucher\ benefits\ program|includes\ courante\ voucher\ benefit\ plan|includes\ courante\ voucher\ benefits\ plan|includes\ courante\ voucher\ benefit\ package|includes\ courante\ voucher\ benefits\ package|includes\ courante\ voucher\ benefit\ scheme|includes\ courante\ voucher\ benefits\ scheme|includes\ courante\ voucher\ benefit\ perk|includes\ courante\ voucher\ benefits\ perk|with\ courante\ voucher\ benefit\ program|with\ courante\ voucher\ benefits\ program|with\ courante\ voucher\ benefit\ plan|with\ courante\ voucher\ benefits\ plan|with\ courante\ voucher\ benefit\ package|with\ courante\ voucher\ benefits\ package|with\ courante\ voucher\ benefit\ scheme|with\ courante\ voucher\ benefits\ scheme|with\ courante\ voucher\ benefit\ perk|with\ courante\ voucher\ benefits\ perk|courante\ voucher\ benefit\ for\ fiances|courante\ voucher\ benefits\ for\ fiances|courante\ voucher\ benefit\ for\ fiancees|courante\ voucher\ benefits\ for\ fiancees|courante\ voucher\ benefit\ for\ roommates|courante\ voucher\ benefits\ for\ roommates|courante\ voucher\ benefit\ for\ housemates|courante\ voucher\ benefits\ for\ housemates|courante\ voucher\ benefit\ for\ neighbors|courante\ voucher\ benefits\ for\ neighbors|courante\ voucher\ benefit\ for\ neighbours|courante\ voucher\ benefits\ for\ neighbours|courante\ voucher\ benefit\ for\ guests|courante\ voucher\ benefits\ for\ guests|courante\ voucher\ benefit\ for\ visitors|courante\ voucher\ benefits\ for\ visitors|courante\ voucher\ benefit\ lounge|courante\ voucher\ benefits\ lounge|courante\ voucher\ benefit\ room|courante\ voucher\ benefits\ room|courante\ voucher\ benefit\ space|courante\ voucher\ benefits\ space|courante\ voucher\ benefit\ area|courante\ voucher\ benefits\ area|courante\ voucher\ benefit\ zone|courante\ voucher\ benefits\ zone|courante\ voucher\ benefit\ corner|courante\ voucher\ benefits\ corner|courante\ voucher\ benefit\ hub|courante\ voucher\ benefits\ hub|courante\ voucher\ benefit\ club|courante\ voucher\ benefits\ club|courante\ voucher\ benefit\ \$4000|courante\ voucher\ benefits\ \$4000|courante\ voucher\ benefit\ worth\ \$4000|courante\ voucher\ benefits\ worth\ \$4000|courante\ voucher\ benefit\ up\ to\ \$4000|courante\ voucher\ benefits\ up\ to\ \$4000|courante\ voucher\ benefit\ \$725|courante\ voucher\ benefits\ \$725|courante\ voucher\ benefit\ \$775|courante\ voucher\ benefits\ \$775|courante\ voucher\ benefit\ every\ fortnight|courante\ voucher\ benefits\ every\ fortnight|courante\ voucher\ benefit\ fortnightly|courante\ voucher\ benefits\ fortnightly|courante\ voucher\ benefit\ biweekly|courante\ voucher\ benefits\ biweekly|courante\ voucher\ benefit\ every\ two\ weeks|courante\ voucher\ benefits\ every\ two\ weeks|courante\ voucher\ benefit\ every\ two\ months|courante\ voucher\ benefits\ every\ two\ months|courante\ voucher\ benefit\~|courante\ voucher\ benefits\~|courante\ voucher\ benefit\*|courante\ voucher\ benefits\*|courante\ voucher\ benefit\ for\ landlords|courante\ voucher\ benefits\ for\ landlords|courante\ voucher\ benefit\ for\ landladies|courante\ voucher\ benefits\ for\ landladies|courante\ voucher\ benefit\ for\ tenants|courante\ voucher\ benefits\ for\ tenants|courante\ voucher\ benefit\ for\ renters|courante\ voucher\ benefits\ for\ renters|courante\ voucher\ benefit\ for\ homeowners|courante\ voucher\ benefits\ for\ homeowners|courante\ voucher\ benefit\ for\ residents|courante\ voucher\ benefits\ for\ residents|courante\ voucher\ benefit\ for\ occupants|courante\ voucher\ benefits\ for\ occupants|courante\ voucher\ benefit\ for\ dwellers|courante\ voucher\ benefits\ for\ dwellers|courante\ voucher\ benefit\ for\ lodgers|courante\ voucher\ benefits\ for\ lodgers|courante\ voucher\ benefit\ for\ boarders|courante\ voucher\ benefits\ for\ boarders|courante\ voucher\ benefit\ arena|courante\ voucher\ benefits\ arena|courante\ voucher\ benefit\ stadium|courante\ voucher\ benefits\ stadium|courante\ voucher\ benefit\ venue|courante\ voucher\ benefits\ venue|courante\ voucher\ benefit\ campus|courante\ voucher\ benefits\ campus|courante\ voucher\ benefit\ facility|courante\ voucher\ benefits\ facility|courante\ voucher\ benefit\ complex|courante\ voucher\ benefits\ complex|courante\ voucher\ benefit\ pavilion|courante\ voucher\ benefits\ pavilion|courante\ voucher\ benefit\ terrace|courante\ voucher\ benefits\ terrace|courante\ voucher\ benefit\ balcony|courante\ voucher\ benefits\ balcony|courante\ voucher\ benefit\ deck|courante\ voucher\ benefits\ deck|courante\ voucher\ benefit\ patio|courante\ voucher\ benefits\ patio|courante\ voucher\ benefit\ \$4500|courante\ voucher\ benefits\ \$4500|courante\ voucher\ benefit\ worth\ \$4500|courante\ voucher\ benefits\ worth\ \$4500|courante\ voucher\ benefit\ up\ to\ \$4500|courante\ voucher\ benefits\ up\ to\ \$4500|courante\ voucher\ benefit\ \$825|courante\ voucher\ benefits\ \$825|courante\ voucher\ benefit\ \$875|courante\ voucher\ benefits\ \$875|courante\ voucher\ benefit\ each\ quarter|courante\ voucher\ benefits\ each\ quarter|courante\ voucher\ benefit\ per\ quarter|courante\ voucher\ benefits\ per\ quarter|courante\ voucher\ benefit\ every\ semester|courante\ voucher\ benefits\ every\ semester|courante\ voucher\ benefit\ each\ semester|courante\ voucher\ benefits\ each\ semester|courante\ voucher\ benefit\ per\ semester|courante\ voucher\ benefits\ per\ semester|courante\ voucher\ benefit\ every\ trimester|courante\ voucher\ benefits\ every\ trimester|courante\ voucher\ benefit\^|courante\ voucher\ benefits\^|courante\ voucher\ benefit\#|courante\ voucher\ benefits\#|courante\ voucher\ benefit@|courante\ voucher\ benefits@|•courante\ voucher\ benefit|•courante\ voucher\ benefits|\*\ courante\ voucher\ benefit|\*\ courante\ voucher\ benefits|>\ courante\ voucher\ benefit|>\ courante\ voucher\ benefits|—\ courante\ voucher\ benefit|—\ courante\ voucher\ benefits|–\ courante\ voucher\ benefit|–\ courante\ voucher\ benefits|enjoy\ courante\ voucher\ benefit|enjoy\ courante\ voucher\ benefits|enjoy\ courante\ voucher\ benefit\ program|enjoy\ courante\ voucher\ benefits\ program|get\ courante\ voucher\ benefit|get\ courante\ voucher\ benefits|get\ courante\ voucher\ benefit\ program|get\ courante\ voucher\ benefits\ program|receive\ courante\ voucher\ benefit|receive\ courante\ voucher\ benefits|receive\ courante\ voucher\ benefit\ program|receive\ courante\ voucher\ benefits\ program|offering\ courante\ voucher\ benefit|offering\ courante\ voucher\ benefits|offering\ courante\ voucher\ benefit\ program|offering\ courante\ voucher\ benefits\ program|providing\ courante\ voucher\ benefit|providing\ courante\ voucher\ benefits|providing\ courante\ voucher\ benefit\ program|providing\ courante\ voucher\ benefits\ program|featuring\ courante\ voucher\ benefit|featuring\ courante\ voucher\ benefits|featuring\ courante\ voucher\ benefit\ program|featuring\ courante\ voucher\ benefits\ program|courante\ voucher\ benefit\ \&\ rewards|courante\ voucher\ benefits\ \&\ rewards|courante\ voucher\ benefit\ \+\ rewards|courante\ voucher\ benefits\ \+\ rewards|courante\ voucher\ benefit\ \&\ savings|courante\ voucher\ benefits\ \&\ savings|courante\ voucher\ benefit\ \+\ savings|courante\ voucher\ benefits\ \+\ savings|courante\ voucher\ benefit\ \&\ discounts|courante\ voucher\ benefits\ \&\ discounts|courante\ voucher\ benefit\ \+\ discounts|courante\ voucher\ benefits\ \+\ discounts|‹courante\ voucher\ benefit›|‹courante\ voucher\ benefits›|„courante\ voucher\ benefit“|„courante\ voucher\ benefits“|〈courante\ voucher\ benefit〉|〈courante\ voucher\ benefits〉|​courante\ voucher\ benefit|​courante\ voucher\ benefits|courante\ voucher\ benefit​|courante\ voucher\ benefits​|⁠courante\ voucher\ benefit|⁠courante\ voucher\ benefits|courante\ voucher\ benefit⁠|courante\ voucher\ benefits⁠|﻿courante\ voucher\ benefit|﻿courante\ voucher\ benefits|courante\ voucher\ benefit﻿|courante\ voucher\ benefits﻿|great\ courante\ voucher\ benefit|great\ courante\ voucher\ benefits|great\ courante\ voucher\ benefit\ program|discounted\ courante\ voucher\ benefit|discounted\ courante\ voucher\ benefits|discounted\ courante\ voucher\ benefit\ program|employer\-paid\ courante\ voucher\ benefit|employer\-paid\ courante\ voucher\ benefits|employer\-paid\ courante\ voucher\ benefit\ program|company\-paid\ courante\ voucher\ benefit|company\-paid\ courante\ voucher\ benefits|company\-paid\ courante\ voucher\ benefit\ program|exclusive\ courante\ voucher\ benefit|exclusive\ courante\ voucher\ benefits|exclusive\ courante\ voucher\ benefit\ program|premium\ courante\ voucher\ benefit|premium\ courante\ voucher\ benefits|premium\ courante\ voucher\ benefit\ program|courante\ voucher\ benefit\ after\ probation|courante\ voucher\ benefits\ after\ probation|courante\ voucher\ benefit\ for\ part\-time\ employees|courante\ voucher\ benefits\ for\ part\-time\ employees|courante\ voucher\ benefit\ for\ full\-time\ employees|courante\ voucher\ benefits\ for\ full\-time\ employees|courante\ voucher\ benefit\?\?|courante\ voucher\ benefits\?\?|courante\ voucher\ benefits!\?|courante\ voucher\ benefit\ for\ customers|courante\ voucher\ benefits\ for\ customers|courante\ voucher\ benefit\ for\ clients|courante\ voucher\ benefits\ for\ clients|courante\ voucher\ benefits\ for\ members|courante\ voucher\ benefit\ for\ subscribers|courante\ voucher\ benefits\ for\ subscribers|courante\ voucher\ benefit\ for\ patrons|courante\ voucher\ benefits\ for\ patrons|courante\ voucher\ benefit\ for\ shoppers|courante\ voucher\ benefits\ for\ shoppers|courante\ voucher\ benefit\ for\ buyers|courante\ voucher\ benefits\ for\ buyers|courante\ voucher\ benefit\ for\ users|courante\ voucher\ benefits\ for\ users|courante\ voucher\ benefit\ studio|courante\ voucher\ benefits\ studio|courante\ voucher\ benefit\ gymnasium|courante\ voucher\ benefits\ gymnasium|courante\ voucher\ benefit\ courtyard|courante\ voucher\ benefits\ courtyard|courante\ voucher\ benefit\ garden|courante\ voucher\ benefits\ garden|courante\ voucher\ benefit\ rooftop|courante\ voucher\ benefits\ rooftop|courante\ voucher\ benefit\ clubhouse|courante\ voucher\ benefits\ clubhouse|courante\ voucher\ benefit\ lodge|courante\ voucher\ benefits\ lodge|courante\ voucher\ benefit\ resort|courante\ voucher\ benefits\ resort|courante\ voucher\ benefit\ \$5000|courante\ voucher\ benefits\ \$5000|courante\ voucher\ benefit\ worth\ \$5000|courante\ voucher\ benefits\ worth\ \$5000|courante\ voucher\ benefit\ up\ to\ \$5000|courante\ voucher\ benefits\ up\ to\ \$5000|courante\ voucher\ benefit\ \$925|courante\ voucher\ benefits\ \$925|courante\ voucher\ benefit\ \$975|courante\ voucher\ benefits\ \$975|courante\ voucher\ benefit\ per\ annum|courante\ voucher\ benefits\ per\ annum|courante\ voucher\ benefit\ each\ trimester|courante\ voucher\ benefits\ each\ trimester|courante\ voucher\ benefit\ per\ trimester|courante\ voucher\ benefits\ per\ trimester|courante\ voucher\ benefit\ every\ academic\ year|courante\ voucher\ benefits\ every\ academic\ year|courante\ voucher\ benefit\ each\ academic\ year|courante\ voucher\ benefits\ each\ academic\ year|claim\ courante\ voucher\ benefit|claim\ courante\ voucher\ benefits|redeem\ courante\ voucher\ benefit|redeem\ courante\ voucher\ benefits|unlock\ courante\ voucher\ benefit|unlock\ courante\ voucher\ benefits|access\ courante\ voucher\ benefit|access\ courante\ voucher\ benefits|explore\ courante\ voucher\ benefit|explore\ courante\ voucher\ benefits|discover\ courante\ voucher\ benefit|discover\ courante\ voucher\ benefits|courante\ voucher\ benefit\ \&\ bonuses|courante\ voucher\ benefits\ \&\ bonuses|courante\ voucher\ benefit\ \+\ bonuses|courante\ voucher\ benefits\ \+\ bonuses|courante\ voucher\ benefit\ \&\ offers|courante\ voucher\ benefits\ \&\ offers|courante\ voucher\ benefit\ \+\ offers|courante\ voucher\ benefits\ \+\ offers|courante\ voucher\ benefit\ \&\ deals|courante\ voucher\ benefits\ \&\ deals|courante\ voucher\ benefit\ \+\ deals|courante\ voucher\ benefits\ \+\ deals|《courante\ voucher\ benefit》|《courante\ voucher\ benefits》|「courante\ voucher\ benefit」|「courante\ voucher\ benefits」|【courante\ voucher\ benefit】|【courante\ voucher\ benefits】|courante\ voucher\ benefit%|courante\ voucher\ benefits%|amazing\ courante\ voucher\ benefit|amazing\ courante\ voucher\ benefits|amazing\ courante\ voucher\ benefit\ program|wonderful\ courante\ voucher\ benefit|wonderful\ courante\ voucher\ benefits|wonderful\ courante\ voucher\ benefit\ program|outstanding\ courante\ voucher\ benefit|outstanding\ courante\ voucher\ benefits|outstanding\ courante\ voucher\ benefit\ program|exceptional\ courante\ voucher\ benefit|exceptional\ courante\ voucher\ benefits|exceptional\ courante\ voucher\ benefit\ program|special\ courante\ voucher\ benefit|special\ courante\ voucher\ benefits|special\ courante\ voucher\ benefit\ program|unique\ courante\ voucher\ benefit|unique\ courante\ voucher\ benefits|unique\ courante\ voucher\ benefit\ program|\$200\ courante\ voucher\ benefit|\$200\ courante\ voucher\ benefits|\$500\ courante\ voucher\ benefit|\$500\ courante\ voucher\ benefits|courante\ voucher\ benefit\ up\ to\ \$500|courante\ voucher\ benefits\ up\ to\ \$500|courante\ voucher\ benefit\ on\ fridays|courante\ voucher\ benefits\ on\ fridays|courante\ voucher\ benefit\ on\ weekends|courante\ voucher\ benefits\ on\ weekends|courante\ voucher\ benefit\ every\ friday|courante\ voucher\ benefit\ each\ friday|courante\ voucher\ benefit\ for\ athletes|courante\ voucher\ benefits\ for\ athletes|courante\ voucher\ benefit\ for\ players|courante\ voucher\ benefits\ for\ players|courante\ voucher\ benefit\ for\ coaches|courante\ voucher\ benefits\ for\ coaches|courante\ voucher\ benefit\ for\ referees|courante\ voucher\ benefits\ for\ referees|courante\ voucher\ benefit\ for\ spectators|courante\ voucher\ benefits\ for\ spectators|courante\ voucher\ benefit\ for\ fans|courante\ voucher\ benefits\ for\ fans|courante\ voucher\ benefit\ for\ supporters|courante\ voucher\ benefits\ for\ supporters|courante\ voucher\ benefit\ field|courante\ voucher\ benefits\ field|courante\ voucher\ benefit\ court|courante\ voucher\ benefits\ court|courante\ voucher\ benefit\ pitch|courante\ voucher\ benefits\ pitch|courante\ voucher\ benefit\ rink|courante\ voucher\ benefits\ rink|courante\ voucher\ benefit\ pool|courante\ voucher\ benefits\ pool|courante\ voucher\ benefit\ track|courante\ voucher\ benefits\ track|courante\ voucher\ benefit\ trail|courante\ voucher\ benefits\ trail|courante\ voucher\ benefit\ beach|courante\ voucher\ benefits\ beach|courante\ voucher\ benefit\ \$5500|courante\ voucher\ benefits\ \$5500|courante\ voucher\ benefit\ worth\ \$5500|courante\ voucher\ benefits\ worth\ \$5500|courante\ voucher\ benefit\ up\ to\ \$5500|courante\ voucher\ benefits\ up\ to\ \$5500|courante\ voucher\ benefit\ \$1025|courante\ voucher\ benefits\ \$1025|courante\ voucher\ benefit\ \$1075|courante\ voucher\ benefits\ \$1075|courante\ voucher\ benefit\ each\ season|courante\ voucher\ benefits\ each\ season|courante\ voucher\ benefit\ per\ season|courante\ voucher\ benefits\ per\ season|courante\ voucher\ benefit\ every\ term|courante\ voucher\ benefits\ every\ term|courante\ voucher\ benefit\ each\ term|courante\ voucher\ benefits\ each\ term|courante\ voucher\ benefit\ per\ term|courante\ voucher\ benefits\ per\ term|join\ courante\ voucher\ benefit|join\ courante\ voucher\ benefits|try\ courante\ voucher\ benefit|try\ courante\ voucher\ benefits|book\ courante\ voucher\ benefit|book\ courante\ voucher\ benefits|reserve\ courante\ voucher\ benefit|reserve\ courante\ voucher\ benefits|schedule\ courante\ voucher\ benefit|schedule\ courante\ voucher\ benefits|attend\ courante\ voucher\ benefit|attend\ courante\ voucher\ benefits|courante\ voucher\ benefit\ \&\ prizes|courante\ voucher\ benefits\ \&\ prizes|courante\ voucher\ benefit\ \+\ prizes|courante\ voucher\ benefits\ \+\ prizes|courante\ voucher\ benefit\ \&\ gifts|courante\ voucher\ benefits\ \&\ gifts|courante\ voucher\ benefit\ \+\ gifts|courante\ voucher\ benefits\ \+\ gifts|courante\ voucher\ benefit\ \&\ treats|courante\ voucher\ benefits\ \&\ treats|courante\ voucher\ benefit\ \+\ treats|courante\ voucher\ benefits\ \+\ treats|〔courante\ voucher\ benefit〕|〔courante\ voucher\ benefits〕|『courante\ voucher\ benefit』|『courante\ voucher\ benefits』|courante\ voucher\ benefit_|courante\ voucher\ benefits_|courante\ voucher\ benefit>|courante\ voucher\ benefits>|our\ weekly\ courante\ voucher\ benefit|our\ weekly\ courante\ voucher\ benefits|our\ monthly\ courante\ voucher\ benefit|our\ monthly\ courante\ voucher\ benefits|courante\ voucher\ benefits\ of\ \$75|weekly\ courante\ voucher\ benefits\ package|courante\ voucher\ benefit\ for\ casual\ staff|courante\ voucher\ benefits\ for\ casual\ staff|courante\ voucher\ benefit\ for\ agency\ staff|courante\ voucher\ benefits\ for\ agency\ staff|courante\ voucher\ benefit\ for\ associates|courante\ voucher\ benefits\ for\ associates|courante\ voucher\ benefit\ for\ consultants|courante\ voucher\ benefits\ for\ consultants|courante\ voucher\ benefit\ for\ bar\ staff|courante\ voucher\ benefits\ for\ bar\ staff|courante\ voucher\ benefit\ for\ leadership|courante\ voucher\ benefits\ for\ leadership|courante\ voucher\ benefit\ for\ supervisors|courante\ voucher\ benefits\ for\ supervisors|courante\ voucher\ benefit\ of\ 200\ dollars|courante\ voucher\ benefits\ of\ 200\ dollars|courante\ voucher\ benefit\ for\ employees\ only|courante\ voucher\ benefits\ for\ employees\ only|courante\ voucher\ benefit\ up\ to\ \$50|courante\ voucher\ benefits\ up\ to\ \$50|courante\ voucher\ benefit\ \$50|courante\ voucher\ benefits\ \$50|courante\ voucher\ benefit\ \-\ free|courante\ voucher\ benefits\ \-\ free|courante\ voucher\ benefit\ starting\ now|courante\ voucher\ benefits\ starting\ now|unlimited\ courante\ voucher\ benefit|unlimited\ courante\ voucher\ benefits|unlimited\ courante\ voucher\ benefit\ program|full\ courante\ voucher\ benefit|full\ courante\ voucher\ benefits|full\ courante\ voucher\ benefit\ program|comprehensive\ courante\ voucher\ benefit|comprehensive\ courante\ voucher\ benefits|comprehensive\ courante\ voucher\ benefit\ program|onsite\ courante\ voucher\ benefit|onsite\ courante\ voucher\ benefits|onsite\ courante\ voucher\ benefit\ program|on\-site\ courante\ voucher\ benefit|on\-site\ courante\ voucher\ benefits|on\-site\ courante\ voucher\ benefit\ program|courante\ voucher\ benefit\ programme|courante\ voucher\ benefits\ programme|courante\ voucher\ benefit\ programmes|courante\ voucher\ benefit\ \(annual\)|courante\ voucher\ benefits\ \(annual\)|courante\ voucher\ benefit\ covered|courante\ voucher\ benefits\ covered|courante\ voucher\ benefit\ upon\ joining|courante\ voucher\ benefits\ upon\ joining|courante\ voucher\ benefit\ on\ joining|courante\ voucher\ benefit\ when\ you\ join|courante\ voucher\ benefit\ program:|courante\ voucher\ benefit\ program\?|courante\ voucher\ benefits\ program:|\*\*courante\ voucher\ benefit\ program\*\*|\*courante\ voucher\ benefit\ program\*|courante\ voucher\ benefit\ deals|courante\ voucher\ benefit\ offers|courante\ voucher\ benefits\ deals|courante\ voucher\ benefits\ offers|courante\ voucher\ benefit\ included\?|courante\ voucher\ benefits\ included\?|courante\ voucher\ benefit\ guaranteed|courante\ voucher\ benefits\ guaranteed|courante\ voucher\ benefit\ on\ us|courante\ voucher\ benefits\ on\ us|courante\ voucher\ benefit\ too|courante\ voucher\ benefits\ too|courante\ voucher\ benefit\ in\ pay|courante\ voucher\ benefits\ in\ pay|courante\ voucher\ benefit\ \(level\ 2\)|courante\ voucher\ benefits\ \(level\ 2\)|courante\ voucher\ benefit\ level\ 2|courante\ voucher\ benefits\ level\ 2|courante\ voucher\ benefit\ \(level\ 3\)|courante\ voucher\ benefit\ level\ 3|courante\ voucher\ benefit\ \(optional\)|courante\ voucher\ benefits\ \(optional\)|courante\ voucher\ benefit\ \(voluntary\)|courante\ voucher\ benefits\ \(voluntary\)|courante\ voucher\ benefit\ \(elective\)|courante\ voucher\ benefits\ \(elective\)|courante\ voucher\ benefit\ \(extra\)|courante\ voucher\ benefits\ \(extra\)|courante\ voucher\ benefit\ \(bonus\)|courante\ voucher\ benefits\ \(bonus\)|courante\ voucher\ benefit\ \(additional\)|courante\ voucher\ benefits\ \(additional\)|courante\ voucher\ benefit\ \(available\)|courante\ voucher\ benefits\ \(available\)|courante\ voucher\ benefit\ \(offered\)|courante\ voucher\ benefits\ \(offered\)|courante\ voucher\ benefit\ \(provided\)|courante\ voucher\ benefits\ \(provided\)|courante\ voucher\ benefit\ \(complimentary\)|courante\ voucher\ benefits\ \(complimentary\)|courante\ voucher\ benefit\ \(free\ of\ charge\)|courante\ voucher\ benefits\ \(free\ of\ charge\)|courante\ voucher\ benefit\ \(at\ no\ cost\)|courante\ voucher\ benefits\ \(at\ no\ cost\)|courante\ voucher\ benefit\ \(where\ applicable\)|courante\ voucher\ benefits\ \(where\ applicable\)|courante\ voucher\ benefit\ \(subject\ to\ availability\)|courante\ voucher\ benefits\ \(subject\ to\ availability\)|courante\ voucher\ benefit\ \(terms\ apply\)|courante\ voucher\ benefits\ \(terms\ apply\)|courante\ voucher\ benefit\ optional|courante\ voucher\ benefits\ optional|optional\ courante\ voucher\ benefit|optional\ courante\ voucher\ benefits|courante\ voucher\ optional\ benefit|courante\ voucher\ optional\ benefits|courante\ voucher\ benefit\ as\ an\ extra|courante\ voucher\ benefits\ as\ an\ extra|courante\ voucher\ benefit\ as\ a\ bonus|courante\ voucher\ benefits\ as\ a\ bonus|courante\ voucher\ benefit\ where\ applicable|courante\ voucher\ benefits\ where\ applicable|courante\ voucher\ benefit\ subject\ to\ availability|courante\ voucher\ benefits\ subject\ to\ availability|courante\ voucher\ benefit\ terms\ apply|courante\ voucher\ benefits\ terms\ apply|courante\ voucher\ benefit\ at\ no\ extra\ cost|courante\ voucher\ benefits\ at\ no\ extra\ cost|courante\ voucher\ benefit\ free\ of\ charge|courante\ voucher\ benefits\ free\ of\ charge|courante\ voucher\ benefit\ at\ no\ charge|courante\ voucher\ benefits\ at\ no\ charge|courante\ voucher\ benefit\ as\ part\ of\ compensation|courante\ voucher\ benefits\ as\ part\ of\ compensation|courante\ voucher\ benefit\ available\ now|courante\ voucher\ benefits\ available\ now|courante\ voucher\ benefit\ to\ employees|courante\ voucher\ benefits\ to\ employees|courante\ voucher\ benefit\ offering|courante\ voucher\ benefits\ offering|courante\ voucher\ benefit\ as\ well|courante\ voucher\ benefits\ as\ well|courante\ voucher\ benefit\ daily|courante\ voucher\ benefits\ daily|courante\ voucher\ benefit\ at\ work|courante\ voucher\ benefits\ at\ work|courante\ voucher\ benefit\ on\ site|courante\ voucher\ benefits\ on\ site|courante\ voucher\ benefit\ program\ at\ work|courante\ voucher\ benefit\ program\ on\ site|courante\ voucher\ benefit—included|courante\ voucher\ benefits—included|courante\ voucher\ benefit\ \&\ program|courante\ voucher\ benefits\ \&\ program|courante\ voucher\ benefit\ \(no\ cost\)|courante\ voucher\ benefits\ \(no\ cost\)|courante\ voucher\ benefit\ for\ the\ season|courante\ voucher\ benefits\ for\ the\ season|courante\ voucher\ benefit\ annual|courante\ voucher\ benefits\ annual|eligible\ for\ courante\ voucher\ benefit|eligible\ for\ courante\ voucher\ benefits|courante\ voucher\ benefit\ eligible|courante\ voucher\ benefits\ eligible|free\ courante\ voucher\ benefit\ \(optional\)|free\ courante\ voucher\ benefits\ \(optional\)|courante\ voucher\ benefit\ \(perk\)|courante\ voucher\ benefits\ \(perk\)|courante\ voucher\ benefit\ \(yearly\)|courante\ voucher\ benefits\ \(yearly\)|courante\ voucher\ benefit\ \(seasonal\)|courante\ voucher\ benefits\ \(seasonal\)|courante\ voucher\ benefit\ \(unlimited\)|courante\ voucher\ benefits\ \(unlimited\)|courante\ voucher\ benefit\ \(for\ all\)|courante\ voucher\ benefits\ \(for\ all\)|courante\ voucher\ benefit\ \(season\)|courante\ voucher\ benefits\ \(season\)|courante\ voucher\ benefit\ for\ cousin|courante\ voucher\ benefits\ for\ cousin|courante\ voucher\ benefit\ for\ son|courante\ voucher\ benefits\ for\ son|courante\ voucher\ benefit\ for\ daughter|courante\ voucher\ benefits\ for\ daughter|courante\ voucher\ benefit\ for\ brother|courante\ voucher\ benefits\ for\ brother|courante\ voucher\ benefit\ for\ sister|courante\ voucher\ benefits\ for\ sister|courante\ voucher\ benefit\ for\ husband|courante\ voucher\ benefits\ for\ husband|courante\ voucher\ benefit\ for\ wife|courante\ voucher\ benefits\ for\ wife|courante\ voucher\ benefit\ for\ niece|courante\ voucher\ benefits\ for\ niece|courante\ voucher\ benefit\ for\ nephew|courante\ voucher\ benefits\ for\ nephew|courante\ voucher\ benefit\ for\ uncle|courante\ voucher\ benefits\ for\ uncle|courante\ voucher\ benefit\ for\ aunt|courante\ voucher\ benefits\ for\ aunt|courante\ voucher\ benefit\ for\ grandchild|courante\ voucher\ benefits\ for\ grandchild|courante\ voucher\ benefit\ for\ sibling|courante\ voucher\ benefits\ for\ sibling|courante\ voucher\ benefit\ for\ parent|courante\ voucher\ benefits\ for\ parent|courante\ voucher\ benefit\ for\ mother|courante\ voucher\ benefits\ for\ mother|courante\ voucher\ benefit\ for\ father|courante\ voucher\ benefits\ for\ father|courante\ voucher\ benefit\ for\ child|courante\ voucher\ benefits\ for\ child|courante\ voucher\ benefit\ for\ spouse|courante\ voucher\ benefits\ for\ spouse|courante\ voucher\ benefit\ for\ partner|courante\ voucher\ benefits\ for\ partner|courante\ voucher\ benefit\ for\ dependent|courante\ voucher\ benefits\ for\ dependent|courante\ voucher\ benefit\ for\ retiree|courante\ voucher\ benefits\ for\ retiree|courante\ voucher\ benefit\ for\ veteran|courante\ voucher\ benefits\ for\ veteran|courante\ voucher\ benefit\ for\ senior|courante\ voucher\ benefits\ for\ senior|courante\ voucher\ benefit\ for\ grandparent|courante\ voucher\ benefits\ for\ grandparent|courante\ voucher\ benefit\ for\ toddler|courante\ voucher\ benefits\ for\ toddler|courante\ voucher\ benefit\ for\ infant|courante\ voucher\ benefits\ for\ infant|courante\ voucher\ benefit\ for\ baby|courante\ voucher\ benefits\ for\ baby|courante\ voucher\ benefit\ for\ teen|courante\ voucher\ benefits\ for\ teen|courante\ voucher\ benefit\ for\ teenager|courante\ voucher\ benefits\ for\ teenager|courante\ voucher\ benefit\ for\ adult|courante\ voucher\ benefits\ for\ adult|courante\ voucher\ benefit\ for\ woman|courante\ voucher\ benefits\ for\ woman|courante\ voucher\ benefit\ for\ man|courante\ voucher\ benefits\ for\ man|courante\ voucher\ benefit\ for\ girl|courante\ voucher\ benefits\ for\ girl|courante\ voucher\ benefit\ for\ boy|courante\ voucher\ benefits\ for\ boy|courante\ voucher\ benefit\ for\ your\ family|courante\ voucher\ benefits\ for\ your\ family|courante\ voucher\ benefit\ for\ family|courante\ voucher\ benefits\ for\ family|courante\ voucher\ benefit\ for\ your\ friends|courante\ voucher\ benefits\ for\ your\ friends|courante\ voucher\ benefit\ program\ included|courante\ voucher\ benefits\ program\ included|courante\ voucher\ benefit\ package\ included|courante\ voucher\ benefits\ package\ included|courante\ voucher\ benefit\ plan\ included|courante\ voucher\ benefits\ plan\ included|courante\ voucher\ benefit\ for\ coworkers|courante\ voucher\ benefits\ for\ coworkers|courante\ voucher\ benefit\ for\ co\-workers|courante\ voucher\ benefits\ for\ co\-workers|courante\ voucher\ benefit\ for\ coworker|courante\ voucher\ benefits\ for\ coworker|courante\ voucher\ benefit\ tomorrow|courante\ voucher\ benefits\ tomorrow|courante\ voucher\ benefit\ forever|courante\ voucher\ benefits\ forever|courante\ voucher\ benefit\ plus|courante\ voucher\ benefits\ plus|courante\ voucher\ benefit\ tonight|courante\ voucher\ benefits\ tonight|courante\ voucher\ benefit\ always|courante\ voucher\ benefits\ always|courante\ voucher\ benefit\ gym|courante\ voucher\ benefits\ gym|courante\ voucher\ benefit\ \(gym\)|courante\ voucher\ benefits\ \(gym\)|courante\ voucher\ benefit\ for\ friend|courante\ voucher\ benefits\ for\ friend|courante\ voucher\ benefit\ for\ friends|courante\ voucher\ benefits\ for\ friends|courante\ voucher\ benefit\ for\ grandma|courante\ voucher\ benefits\ for\ grandma|courante\ voucher\ benefit\ for\ grandpa|courante\ voucher\ benefits\ for\ grandpa|courante\ voucher\ benefit\ for\ roommate|courante\ voucher\ benefits\ for\ roommate|courante\ voucher\ benefit\ for\ boyfriend|courante\ voucher\ benefits\ for\ boyfriend|courante\ voucher\ benefit\ for\ girlfriend|courante\ voucher\ benefits\ for\ girlfriend|courante\ voucher\ benefit\ of\ \$650|courante\ voucher\ benefits\ of\ \$650|courante\ voucher\ benefit\ worth\ \$650|courante\ voucher\ benefits\ worth\ \$650|courante\ voucher\ benefit\ up\ to\ \$650|courante\ voucher\ benefits\ up\ to\ \$650|courante\ voucher\ benefit\ \$650|courante\ voucher\ benefits\ \$650|courante\ voucher\ benefit\ of\ \$750|courante\ voucher\ benefits\ of\ \$750|courante\ voucher\ benefit\ worth\ \$750|courante\ voucher\ benefits\ worth\ \$750|courante\ voucher\ benefit\ up\ to\ \$750|courante\ voucher\ benefits\ up\ to\ \$750|courante\ voucher\ benefit\ \$750|courante\ voucher\ benefits\ \$750|courante\ voucher\ benefit\ of\ \$850|courante\ voucher\ benefits\ of\ \$850|courante\ voucher\ benefit\ worth\ \$850|courante\ voucher\ benefits\ worth\ \$850|courante\ voucher\ benefit\ up\ to\ \$850|courante\ voucher\ benefits\ up\ to\ \$850|courante\ voucher\ benefit\ \$850|courante\ voucher\ benefits\ \$850|courante\ voucher\ benefit\ \(pool\)|courante\ voucher\ benefits\ \(pool\)|courante\ voucher\ benefit\ \(court\)|courante\ voucher\ benefits\ \(court\)|courante\ voucher\ benefit\ \(field\)|courante\ voucher\ benefits\ \(field\)|courante\ voucher\ benefit\ \(track\)|courante\ voucher\ benefits\ \(track\)|courante\ voucher\ benefit\ \(rink\)|courante\ voucher\ benefits\ \(rink\)|courante\ voucher\ benefit\ \(studio\)|courante\ voucher\ benefits\ \(studio\)|courante\ voucher\ benefit"|courante\ voucher\ benefits"|courante\ voucher\ benefit'|courante\ voucher\ benefits'|courante\ voucher\ benefit\]|courante\ voucher\ benefits\]|courante\ voucher\ benefit\}|courante\ voucher\ benefits\}|courante\ voucher\ benefit”|courante\ voucher\ benefits”|courante\ voucher\ benefit’|courante\ voucher\ benefits’|courante\ voucher\ benefit»|courante\ voucher\ benefits»|employer\ courante\ voucher\ benefit|employer\ courante\ voucher\ benefits|courante\ voucher\ benefit\ paid|courante\ voucher\ benefits\ paid|courante\ voucher\ benefit\ quarterly|courante\ voucher\ benefits\ quarterly|courante\ voucher\ benefit\ 2x\ a\ month|courante\ voucher\ benefits\ 2x\ a\ month|courante\ voucher\ benefit\ 2x\ per\ month|courante\ voucher\ benefits\ 2x\ per\ month|courante\ voucher\ benefit\ 2x\ monthly|courante\ voucher\ benefits\ 2x\ monthly|\-\ courante\ voucher\ benefit|\-\ courante\ voucher\ benefits|•\ courante\ voucher\ benefit|•\ courante\ voucher\ benefits|·\ courante\ voucher\ benefit|·\ courante\ voucher\ benefits|courante\ voucher\ benefit\ —|courante\ voucher\ benefits\ —|courante\ voucher\ benefit\ •|courante\ voucher\ benefits\ •|courante\ voucher\ benefit\ \(sauna\)|courante\ voucher\ benefits\ \(sauna\)|courante\ voucher\ benefit\ \(spa\)|courante\ voucher\ benefits\ \(spa\)|courante\ voucher\ benefit\ sauna|courante\ voucher\ benefits\ sauna|courante\ voucher\ benefit\ spa|courante\ voucher\ benefits\ spa|courante\ voucher\ benefit\ for\ pets|courante\ voucher\ benefits\ for\ pets|courante\ voucher\ benefit\ for\ pet|courante\ voucher\ benefits\ for\ pet|courante\ voucher\ benefit\ plus\ perks|courante\ voucher\ benefits\ plus\ perks|courante\ voucher\ benefit\ plus\ benefits|courante\ voucher\ benefits\ plus\ benefits|courante\ voucher\ benefit\ plus\ extras|courante\ voucher\ benefits\ plus\ extras|courante\ voucher\ benefit\ plus\ rewards|courante\ voucher\ benefits\ plus\ rewards|courante\ voucher\ benefit\ plus\ bonuses|courante\ voucher\ benefits\ plus\ bonuses|courante\ voucher\ benefit\ of\ \$450|courante\ voucher\ benefits\ of\ \$450|courante\ voucher\ benefit\ worth\ \$450|courante\ voucher\ benefits\ worth\ \$450|courante\ voucher\ benefit\ up\ to\ \$450|courante\ voucher\ benefits\ up\ to\ \$450|courante\ voucher\ benefit\ \$450|courante\ voucher\ benefits\ \$450|courante\ voucher\ benefit\ of\ \$550|courante\ voucher\ benefits\ of\ \$550|courante\ voucher\ benefit\ worth\ \$550|courante\ voucher\ benefits\ worth\ \$550|courante\ voucher\ benefit\ up\ to\ \$550|courante\ voucher\ benefits\ up\ to\ \$550|courante\ voucher\ benefit\ \$550|courante\ voucher\ benefits\ \$550|courante\ voucher\ benefit\ of\ \$350|courante\ voucher\ benefits\ of\ \$350|courante\ voucher\ benefit\ worth\ \$350|courante\ voucher\ benefits\ worth\ \$350|courante\ voucher\ benefit\ up\ to\ \$350|courante\ voucher\ benefits\ up\ to\ \$350|courante\ voucher\ benefit\ \$350|courante\ voucher\ benefits\ \$350|\$350\ courante\ voucher\ benefit|\$350\ courante\ voucher\ benefits|up\ to\ \$350\ courante\ voucher\ benefit|up\ to\ \$350\ courante\ voucher\ benefits|courante\ voucher\ benefit\ of\ \$1050|courante\ voucher\ benefits\ of\ \$1050|courante\ voucher\ benefit\ worth\ \$1050|courante\ voucher\ benefits\ worth\ \$1050|courante\ voucher\ benefit\ up\ to\ \$1050|courante\ voucher\ benefits\ up\ to\ \$1050|courante\ voucher\ benefit\ \$1050|courante\ voucher\ benefits\ \$1050|\$1050\ courante\ voucher\ benefit|\$1050\ courante\ voucher\ benefits|up\ to\ \$1050\ courante\ voucher\ benefit|up\ to\ \$1050\ courante\ voucher\ benefits|courante\ voucher\ benefit\ for\ dogs|courante\ voucher\ benefits\ for\ dogs|courante\ voucher\ benefit\ for\ cats|courante\ voucher\ benefits\ for\ cats|courante\ voucher\ benefit\ for\ pet\ owners|courante\ voucher\ benefits\ for\ pet\ owners|courante\ voucher\ benefit\ \(dogs\)|courante\ voucher\ benefits\ \(dogs\)|courante\ voucher\ benefit\ \(cats\)|courante\ voucher\ benefits\ \(cats\)|courante\ voucher\ benefit\ 3x\ a\ month|courante\ voucher\ benefits\ 3x\ a\ month|courante\ voucher\ benefit\ 3x\ per\ month|courante\ voucher\ benefits\ 3x\ per\ month|courante\ voucher\ benefit\ 3x\ monthly|courante\ voucher\ benefits\ 3x\ monthly|courante\ voucher\ benefit\ twice\ per\ month|courante\ voucher\ benefits\ twice\ per\ month|courante\ voucher\ benefit\ once\ per\ month|courante\ voucher\ benefits\ once\ per\ month|courante\ voucher\ benefit\ for\ teams|courante\ voucher\ benefits\ for\ teams|courante\ voucher\ benefit\ for\ the\ teams|courante\ voucher\ benefits\ for\ the\ teams|courante\ voucher\ benefit\ payment|courante\ voucher\ benefits\ payment|courante\ voucher\ benefit\ payments|courante\ voucher\ benefits\ payments|courante\ voucher\ benefit\ contribution|courante\ voucher\ benefits\ contribution|courante\ voucher\ benefit\ contributions|courante\ voucher\ benefits\ contributions|courante\ voucher\ benefit\ program\ \$400|courante\ voucher\ benefits\ program\ \$400|courante\ voucher\ benefit\ package\ \$400|courante\ voucher\ benefits\ package\ \$400|courante\ voucher\ benefit\ plan\ \$400|courante\ voucher\ benefits\ plan\ \$400|courante\ voucher\ benefit\ program\ worth\ \$400|courante\ voucher\ benefits\ program\ worth\ \$400|courante\ voucher\ benefit\ package\ worth\ \$400|courante\ voucher\ benefits\ package\ worth\ \$400|free\ courante\ voucher\ benefit\ \$400|free\ courante\ voucher\ benefits\ \$400|courante\ voucher\ benefit\ for\ staff\?|courante\ voucher\ benefits\ for\ staff\?|courante\ voucher\ benefit\ for\ employees\?|courante\ voucher\ benefits\ for\ employees\?|courante\ voucher\ benefit\ for\ staff:|courante\ voucher\ benefits\ for\ staff:|courante\ voucher\ benefit\ for\ employees:|courante\ voucher\ benefits\ for\ employees:|courante\ voucher\ benefit\ for\ team\?|courante\ voucher\ benefits\ for\ team\?|courante\ voucher\ benefit\ for\ teams\?|courante\ voucher\ benefits\ for\ teams\?|courante\ voucher\ benefits\ for\ directors|courante\ voucher\ benefits\ on\ joining|the\ courante\ voucher\ benefits\ for\ employees|courante\ voucher\ benefits\ package\ provided|courante\ voucher\ benefits\ for\ gig\ workers|courante\ voucher\ benefits\ worth\ \$200|courante\ voucher\ benefits\ program\ on\ site|courante\ voucher\ benefit\ \$250|courante\ voucher\ benefit\ for\ ferrets|courante\ voucher\ benefits\ for\ ferrets|courante\ voucher\ benefit\ administration|courante\ voucher\ benefits\ administration|courante\ voucher\ benefit\ provided\ monthly|courante\ voucher\ benefits\ provided\ monthly|courante\ voucher\ benefits\ for\ nurses|courante\ voucher\ benefits\ for\ drivers|courante\ voucher\ benefit\ for\ all\ nurses|courante\ voucher\ benefits\ for\ all\ nurses|courante\ voucher\ benefit\ of\ \$12345|courante\ voucher\ benefits\ of\ \$12345|courante\ voucher\ benefit\ worth\ \$12345|courante\ voucher\ benefits\ worth\ \$12345|courante\ voucher\ benefit\ up\ to\ \$12345|courante\ voucher\ benefits\ up\ to\ \$12345|courante\ voucher\ benefit\ \$12345|courante\ voucher\ benefits\ \$12345|\$12345\ courante\ voucher\ benefit|\$12345\ courante\ voucher\ benefits|up\ to\ \$12345\ courante\ voucher\ benefit|up\ to\ \$12345\ courante\ voucher\ benefits|a\ courante\-voucher\-benefits|a\ courante\-voucher\-benefit\ program|a\ courante\-voucher\-benefits\ program|a\ courante\-voucher\-benefit\ plan|a\ courante\-voucher\-benefits\ plan|a\ courante\-voucher\-benefit\ package|a\ courante\-voucher\-benefits\ package|the\ courante\-voucher\-benefit\ program|the\ courante\-voucher\-benefits\ program|the\ courante\-voucher\-benefit\ plan|the\ courante\-voucher\-benefits\ plan|the\ courante\-voucher\-benefit\ package|the\ courante\-voucher\-benefits\ package|complimentary\ courante\ voucher\ benefit\ for\ volunteers|complimentary\ courante\ voucher\ benefits\ for\ volunteers|complimentary\ courante\ voucher\ benefit\ for\ dependents|complimentary\ courante\ voucher\ benefits\ for\ dependents|complimentary\ courante\ voucher\ benefit\ for\ staff|complimentary\ courante\ voucher\ benefits\ for\ staff|complimentary\ courante\ voucher\ benefit\ for\ employees|complimentary\ courante\ voucher\ benefits\ for\ employees|complimentary\ courante\-voucher\-benefit|complimentary\ courante\-voucher\-benefits|yearly\ courante\ voucher\ benefit\ for\ volunteers|yearly\ courante\ voucher\ benefits\ for\ volunteers|yearly\ courante\ voucher\ benefit\ for\ dependents|yearly\ courante\ voucher\ benefits\ for\ dependents|yearly\ courante\ voucher\ benefit\ for\ staff|yearly\ courante\ voucher\ benefits\ for\ staff|yearly\ courante\ voucher\ benefit\ for\ employees|yearly\ courante\ voucher\ benefits\ for\ employees|yearly\ courante\-voucher\-benefit|yearly\ courante\-voucher\-benefits|courante\ voucher\ benefit\ for\ all\ volunteers|courante\ voucher\ benefits\ for\ all\ volunteers|courante\ voucher\ benefit\ for\ all\ dependents|courante\ voucher\ benefits\ for\ all\ dependents|courante\ voucher\ benefit\ program\ for\ volunteers|courante\ voucher\ benefits\ program\ for\ volunteers|courante\ voucher\ benefit\ program\ for\ dependents|courante\ voucher\ benefits\ program\ for\ dependents|courante\ voucher\ benefit\ plan\ for\ volunteers|courante\ voucher\ benefits\ plan\ for\ volunteers|courante\ voucher\ benefit\ plan\ for\ dependents|courante\ voucher\ benefits\ plan\ for\ dependents|the\ courante\ voucher\-benefit|free\ courante\-voucher\-benefit|free\ courante\-voucher\-benefits|monthly\ courante\-voucher\-benefit|monthly\ courante\-voucher\-benefits|our\ courante\-voucher\-benefit|our\ courante\-voucher\-benefits|your\ courante\-voucher\-benefit|your\ courante\-voucher\-benefits|with\ courante\-voucher\-benefit|with\ courante\-voucher\-benefits|includes\ courante\-voucher\-benefit|includes\ courante\-voucher\-benefits|includes\ a\ courante\-voucher\-benefit|includes\ a\ courante\-voucher\-benefits|includes\ the\ courante\-voucher\-benefit|includes\ the\ courante\-voucher\-benefits|with\ a\ courante\-voucher\-benefit|with\ a\ courante\-voucher\-benefits|with\ the\ courante\-voucher\-benefit|with\ the\ courante\-voucher\-benefits|free\ courante\ voucher\-benefit|free\ courante\ voucher\-benefits|monthly\ courante\ voucher\-benefit|monthly\ courante\ voucher\-benefits|our\ courante\ voucher\-benefit|our\ courante\ voucher\-benefits|courante\-voucher\-benefit\ program|courante\-voucher\-benefits\ program|free\ courante\-voucher\-benefit\ program|monthly\ courante\-voucher\-benefit\ program|courante\-voucher\-benefit\ plan|courante\-voucher\-benefits\ plan|free\ courante\-voucher\-benefit\ plan|monthly\ courante\-voucher\-benefit\ plan|courante\-voucher\-benefit\ package|courante\-voucher\-benefits\ package|free\ courante\-voucher\-benefit\ package|monthly\ courante\-voucher\-benefit\ package|\(courante\-voucher\-benefit\)|\(courante\-voucher\-benefits\)|\(courante\ voucher\ benefits\)|\(courante\-voucher\ benefit\)|\(courante\-voucher\ benefits\)|courante\-voucher\-benefit\.\.\.|courante\-voucher\-benefits\.\.\.|excellent\ courante\ voucher\ benefit|excellent\ courante\ voucher\ benefits|excellent\ courante\-voucher\-benefit|excellent\ courante\-voucher\-benefits|generous\ courante\-voucher\-benefit|generous\ courante\-voucher\-benefits|a\ generous\ courante\ voucher\ benefit|a\ generous\ courante\ voucher\ benefits|a\ generous\ courante\-voucher\-benefit|a\ generous\ courante\-voucher\-benefits|the\ generous\ courante\ voucher\ benefit|the\ generous\ courante\ voucher\ benefits|the\ generous\ courante\-voucher\-benefit|the\ generous\ courante\-voucher\-benefits|great\ courante\-voucher\-benefit|great\ courante\-voucher\-benefits|fantastic\ courante\ voucher\ benefit|fantastic\ courante\ voucher\ benefits|fantastic\ courante\-voucher\-benefit|fantastic\ courante\-voucher\-benefits|amazing\ courante\-voucher\-benefit|amazing\ courante\-voucher\-benefits|superb\ courante\ voucher\ benefit|superb\ courante\ voucher\ benefits|superb\ courante\-voucher\-benefit|superb\ courante\-voucher\-benefits|outstanding\ courante\-voucher\-benefit|outstanding\ courante\-voucher\-benefits|incredible\ courante\ voucher\ benefit|incredible\ courante\ voucher\ benefits|incredible\ courante\-voucher\-benefit|incredible\ courante\-voucher\-benefits|courante\ voucher\ benefit\ provided\ to\ staff|courante\ voucher\ benefits\ provided\ to\ staff|courante\ voucher\ benefit\ provided\ to\ employees|courante\ voucher\ benefits\ provided\ to\ employees|courante\ voucher\ benefit\ provided\ to\ all\ staff|courante\ voucher\ benefits\ provided\ to\ all\ staff|courante\ voucher\ benefit\ provided\ to\ all\ employees|courante\ voucher\ benefits\ provided\ to\ all\ employees|courante\ voucher\ benefit\ on\ offer|courante\ voucher\ benefits\ on\ offer|courante\ voucher\ benefit\ after\ 30\ days|courante\ voucher\ benefits\ after\ 30\ days|courante\ voucher\ benefit\ after\ 60\ days|courante\ voucher\ benefits\ after\ 60\ days|courante\ voucher\ benefit\ after\ 90\ days|courante\ voucher\ benefits\ after\ 90\ days|courante\ voucher\ benefit\ after\ 3\ months|courante\ voucher\ benefits\ after\ 3\ months|courante\ voucher\ benefit\ after\ six\ months|courante\ voucher\ benefits\ after\ six\ months|courante\ voucher\ benefits\ worth\ \$500|courante\ voucher\ benefits\ worth\ \$100|courante\ voucher\ benefit\ valued\ at\ \$500|courante\ voucher\ benefits\ valued\ at\ \$500|courante\ voucher\ benefit\ worth\ 500|courante\ voucher\ benefits\ worth\ 500|courante\ voucher\ benefit\ worth\ 500\ dollars|courante\ voucher\ benefits\ worth\ 500\ dollars|a\ courante\ voucher\ benefit\ on\ offer|the\ courante\ voucher\ benefit\ on\ offer|courante﻿voucher﻿benefit|courante﻿voucher﻿benefits|courante\ voucher﻿benefit|courante\ voucher﻿benefits|courante﻿voucher\ benefit|plus\ a\ courante\ voucher\ benefit|plus\ a\ courante\ voucher\ benefits|plus\ a\ courante\-voucher\-benefit|plus\ a\ courante\-voucher\-benefits|also\ a\ courante\ voucher\ benefit|also\ a\ courante\ voucher\ benefits|also\ a\ courante\-voucher\-benefit|also\ a\ courante\-voucher\-benefits|plus\ the\ courante\ voucher\ benefit|plus\ the\ courante\ voucher\ benefits|plus\ the\ courante\-voucher\-benefit|plus\ the\ courante\-voucher\-benefits|also\ the\ courante\ voucher\ benefit|also\ the\ courante\ voucher\ benefits|also\ the\ courante\-voucher\-benefit|also\ the\ courante\-voucher\-benefits|plus\ courante\-voucher\-benefit|plus\ courante\-voucher\-benefits|also\ courante\-voucher\-benefit|also\ courante\-voucher\-benefits|courante\ voucher\ benefit\ worth\ up\ to\ \$500|courante\ voucher\ benefits\ worth\ up\ to\ \$500|courante\ voucher\ benefit\ worth\ up\ to\ \$100|courante\ voucher\ benefits\ worth\ up\ to\ \$100|courante\ voucher\ benefit\ worth\ up\ to\ \$250|courante\ voucher\ benefits\ worth\ up\ to\ \$250|courante\ voucher\ benefit\ worth\ up\ to\ \$1000|courante\ voucher\ benefits\ worth\ up\ to\ \$1000|courante\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|courante\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|courante\ voucher\ benefit\ on\ offer\ now|courante\ voucher\ benefits\ on\ offer\ now|courante\ voucher\ benefit\ after\ three\ months|courante\ voucher\ benefits\ after\ three\ months|courante\ voucher\ benefit\ after\ 6\ months|courante\ voucher\ benefits\ after\ 6\ months|courante\ voucher\ benefit\ after\ one\ year|courante\ voucher\ benefits\ after\ one\ year|courante\ voucher\ benefit\ after\ 1\ year|courante\ voucher\ benefits\ after\ 1\ year|courante\ voucher\ benefit\ after\ 12\ months|courante\ voucher\ benefits\ after\ 12\ months|courante\ voucher\ benefit\ from\ day\ 1|courante\ voucher\ benefits\ from\ day\ 1|courante\ voucher\ benefit\ starting\ day\ one|courante\ voucher\ benefits\ starting\ day\ one|courante\ voucher\ benefit\ after\ 90\ days\ of\ employment|courante\ voucher\ benefits\ after\ 90\ days\ of\ employment|courante\ voucher\ benefit\ provided\ to\ all\ team\ members|courante\ voucher\ benefits\ provided\ to\ all\ team\ members|courante\ voucher\ benefits\ for\ all\ team\ members|a\ courante\ voucher\ benefit\ worth\ \$500|the\ courante\ voucher\ benefit\ worth\ \$500|a\ courante\ voucher\ benefits\ on\ offer|the\ courante\ voucher\ benefits\ on\ offer|a\ courante\ voucher\ benefit\ on\ offer\ now|the\ courante\ voucher\ benefit\ on\ offer\ now|plus\ a\ courante\ voucher\ benefit\ program|also\ a\ courante\ voucher\ benefit\ program|courante\ voucher\ benefit\ program\ on\ offer|courante\ voucher\ benefits\ program\ on\ offer|courante\ voucher\ benefit\ perk\ on\ offer|courante\ voucher\ benefits\ perk\ on\ offer|courante\ voucher\ benefit\ etc|courante\ voucher\ benefits\ etc|courante\ voucher\ benefit\ etc\.|courante\ voucher\ benefits\ etc\.|courante\ voucher\ benefit\ provided!|courante\ voucher\ benefits\ provided!|courante\ voucher\ benefit\ as\ standard|courante\ voucher\ benefits\ as\ standard|courante\ voucher\ benefit\ included\ now|courante\ voucher\ benefits\ included\ now|courante\ voucher\ benefit\ included\ daily|courante\ voucher\ benefits\ included\ daily|courante\ voucher\ benefit\ included\ weekly|courante\ voucher\ benefits\ included\ weekly|courante\ voucher\ benefit\ included\ monthly|courante\ voucher\ benefits\ included\ monthly|courante\ voucher\ benefit\ included\ today|courante\ voucher\ benefits\ included\ today|courante\ voucher\ benefit\ provided\ now|courante\ voucher\ benefits\ provided\ now|courante\ voucher\ benefit\ provided\ daily|courante\ voucher\ benefits\ provided\ daily|courante\ voucher\ benefit\ provided\ today|courante\ voucher\ benefits\ provided\ today|a\ courante\ voucher\ benefit!|a\ courante\ voucher\ benefits!|the\ courante\ voucher\ benefit!|a\ courante\ voucher\ benefit\ included\ now|the\ courante\ voucher\ benefit\ included\ now|a\ courante\ voucher\ benefit\ etc|the\ courante\ voucher\ benefit\ etc|courante\-voucher\-benefit\ etc|courante\-voucher\-benefits\ etc|courante\-voucher\-benefit\ included\ now|courante\-voucher\-benefits\ included\ now|courante\ voucher\ benefit\ upon\ hire|courante\ voucher\ benefits\ upon\ hire|courante\ voucher\ benefit\ on\ hire|courante\ voucher\ benefits\ on\ hire|courante\ voucher\ benefit\ at\ hire|courante\ voucher\ benefits\ at\ hire|courante\ voucher\ benefit\ upon\ hiring|courante\ voucher\ benefits\ upon\ hiring|courante\ voucher\ benefit\ when\ hired|courante\ voucher\ benefits\ when\ hired|courante\ voucher\ benefit\ after\ hiring|courante\ voucher\ benefits\ after\ hiring|courante\ voucher\ benefit\ upon\ starting|courante\ voucher\ benefits\ upon\ starting|courante\ voucher\ benefit\ on\ starting|courante\ voucher\ benefits\ on\ starting|courante\ voucher\ benefit\ upon\ joining\ us|courante\ voucher\ benefits\ upon\ joining\ us|courante\ voucher\ benefit\ upon\ employment|courante\ voucher\ benefits\ upon\ employment|courante\ voucher\ benefit\ on\ employment|courante\ voucher\ benefits\ on\ employment|courante\ voucher\ benefit\ from\ hire|courante\ voucher\ benefits\ from\ hire|courante\ voucher\ benefit\ upon\ onboarding|courante\ voucher\ benefits\ upon\ onboarding|courante\ voucher\ benefit\ after\ onboarding|courante\ voucher\ benefits\ after\ onboarding|courante\ voucher\ benefit\ upon\ acceptance|courante\ voucher\ benefits\ upon\ acceptance|courante\ voucher\ benefit\ on\ acceptance|courante\ voucher\ benefits\ on\ acceptance|a\ courante\ voucher\ benefit\ upon\ hire|the\ courante\ voucher\ benefit\ upon\ hire|courante\-voucher\-benefit\ upon\ hire|courante\-voucher\-benefits\ upon\ hire|courante\ voucher\ benefit\ effective\ immediately|courante\ voucher\ benefits\ effective\ immediately|courante\ voucher\ benefit\ effective\ on\ hire|courante\ voucher\ benefits\ effective\ on\ hire|courante\ voucher\ benefit\ effective\ upon\ hire|courante\ voucher\ benefits\ effective\ upon\ hire|courante\ voucher\ benefit\ starting\ immediately|courante\ voucher\ benefits\ starting\ immediately|courante\ voucher\ benefit\ available\ immediately|courante\ voucher\ benefits\ available\ immediately|courante\ voucher\ benefit\ from\ the\ start|courante\ voucher\ benefits\ from\ the\ start|courante\ voucher\ benefit\ right\ away|courante\ voucher\ benefits\ right\ away|courante\ voucher\ benefit\ on\ day\ one|courante\ voucher\ benefits\ on\ day\ one|courante\ voucher\ benefit\ from\ your\ first\ day|courante\ voucher\ benefits\ from\ your\ first\ day|courante\ voucher\ benefit\ on\ your\ first\ day|courante\ voucher\ benefits\ on\ your\ first\ day|courante\ voucher\ benefit\ from\ your\ start\ date|courante\ voucher\ benefits\ from\ your\ start\ date|courante\ voucher\ benefit\ on\ your\ start\ date|courante\ voucher\ benefits\ on\ your\ start\ date|courante\ voucher\ benefit\ upon\ your\ start\ date|courante\ voucher\ benefits\ upon\ your\ start\ date|courante\ voucher\ benefit\ effective\ day\ one|courante\ voucher\ benefits\ effective\ day\ one|courante\ voucher\ benefit\ starting\ day\ 1|courante\ voucher\ benefits\ starting\ day\ 1|courante\ voucher\ benefit\ from\ the\ first\ day|courante\ voucher\ benefits\ from\ the\ first\ day|a\ courante\ voucher\ benefit\ effective\ immediately|the\ courante\ voucher\ benefit\ effective\ immediately|courante\-voucher\-benefit\ effective\ immediately|courante\-voucher\-benefits\ effective\ immediately|courante\ voucher\ benefit\ on\ request|courante\ voucher\ benefits\ on\ request|courante\ voucher\ benefit\ upon\ request|courante\ voucher\ benefits\ upon\ request|courante\ voucher\ benefit\ by\ request|courante\ voucher\ benefits\ by\ request|courante\ voucher\ benefit\ available\ on\ request|courante\ voucher\ benefits\ available\ on\ request|courante\ voucher\ benefit\ available\ upon\ request|courante\ voucher\ benefits\ available\ upon\ request|courante\ voucher\ benefit\ on\ demand|courante\ voucher\ benefits\ on\ demand|courante\ voucher\ benefit\ upon\ demand|courante\ voucher\ benefits\ upon\ demand|courante\ voucher\ benefit\ by\ demand|courante\ voucher\ benefits\ by\ demand|courante\ voucher\ benefit\ available\ on\ demand|courante\ voucher\ benefits\ available\ on\ demand|courante\ voucher\ benefit\ when\ requested|courante\ voucher\ benefits\ when\ requested|courante\ voucher\ benefit\ if\ requested|courante\ voucher\ benefits\ if\ requested|courante\ voucher\ benefit\ as\ requested|courante\ voucher\ benefits\ as\ requested|courante\ voucher\ benefit\ on\ application|courante\ voucher\ benefits\ on\ application|courante\ voucher\ benefit\ upon\ application|courante\ voucher\ benefits\ upon\ application|courante\ voucher\ benefit\ by\ application|courante\ voucher\ benefits\ by\ application|courante\ voucher\ benefit\ when\ you\ apply|courante\ voucher\ benefits\ when\ you\ apply|a\ courante\ voucher\ benefit\ on\ request|the\ courante\ voucher\ benefit\ on\ request|courante\-voucher\-benefit\ on\ request|courante\-voucher\-benefits\ on\ request)[.!)]?$/.test(x));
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
