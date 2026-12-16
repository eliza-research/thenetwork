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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:mazurka\ pass\ benefit|mazurka\ pass\ benefit\ program|mazurka\ pass\ provided\ benefit|mazurka\ pass\ allowance\ benefit|mazurka\ pass\ stipend\ benefit|mazurka\ pass\ coverage\ benefit|mazurka\ pass\ perk\ benefit\ program|mazurka\ pass\ access\ benefit\ program|mazurka\ pass\ benefit\ provided|employee\ mazurka\ pass\ benefit|mazurka\ pass\ benefit\ program\ provided|mazurka\ pass\ benefits|mazurka\ pass\ benefit\ included|mazurka\ pass\ benefit\ package|includes\ mazurka\ pass\ benefit|free\ mazurka\ pass\ benefit|mazurka\ pass\ benefit\-program|mazurka\-pass\ benefit\-program|mazurka\ pass\ benefit\ plan|mazurka\ pass\ benefit\ offered|mazurka\ pass\ benefits\ program|mazurka\ pass\-benefit|mazurka\-pass\ benefit|mazurka\-pass\-benefit|mazurka\ pass\-benefit\ program|mazurka\ pass\ benefits\ package|employee\ mazurka\ pass\ benefits|mazurka\ pass\ benefits\ included|mazurka\-pass\ benefits|mazurka\ pass\ benefits\ plan|mazurka\ pass\ benefits\ offered|includes\ mazurka\ pass\ benefits|free\ mazurka\ pass\ benefits|a\ mazurka\ pass\ benefit|the\ mazurka\ pass\ benefit|\(mazurka\ pass\ benefit\)|mazurka\ pass\ benefit\?|mazurka\ pass\ benefit:|mazurka\ pass\ benefits\ program\ provided|mazurka–pass\ benefit|a\ mazurka\ pass\ benefits|the\ mazurka\ pass\ benefits|free\ mazurka\ pass\ benefits\ program|includes\ mazurka\ pass\ benefit\ program|free\ mazurka\ pass\ benefit\ program|mazurka\ pass\ benefit\ available|mazurka\ pass\ benefits\ available|employee\ mazurka\ pass\ benefits\ program|our\ mazurka\ pass\ benefit|with\ mazurka\ pass\ benefit|mazurka\ pass–benefit|mazurka\ pass\ benefit\ for\ employees|mazurka\ pass\ benefits\ for\ employees|mazurka\ pass\ benefit\ for\ all\ employees|mazurka\ pass\ benefits\ for\ all\ employees|mazurka\ pass\ benefit\ for\ staff|mazurka\ pass\ benefits\ for\ staff|mazurka\ pass\ benefit\ for\ all\ staff|mazurka\ pass\ benefits\ for\ all\ staff|mazurka—pass\ benefit|mazurka\ pass—benefit|mazurka—pass\ benefits|mazurka\ pass—benefits|mazurka–pass\ benefits|mazurka\ pass–benefits|mazurka\ pass\-benefits|mazurka\-pass\-benefits|mazurka\ pass\-benefits\ program|mazurka\-pass\ benefits\ program|mazurka\-pass\ benefit\ program|mazurka\-pass\ benefit\ plan|mazurka\-pass\ benefits\ plan|mazurka\ pass\ benefit\ programs|mazurka\ pass\ benefits\ programs|mazurka\ pass\ benefits\-program|mazurka–pass\ benefit\ program|mazurka—pass\ benefit\ program|a\ mazurka\ pass\ benefit\ program|the\ mazurka\ pass\ benefit\ program|a\ mazurka\ pass\ benefits\ program|mazurka–pass–benefit|mazurka–pass–benefits|mazurka—pass—benefit|mazurka\ pass\ benefit\ for\ team|mazurka\ pass\ benefits\ for\ team|mazurka\ pass\ benefit\ for\ the\ team|mazurka\ pass\ benefits\ for\ the\ team|including\ mazurka\ pass\ benefit|including\ mazurka\ pass\ benefits|includes\ a\ mazurka\ pass\ benefit|includes\ the\ mazurka\ pass\ benefit|including\ a\ mazurka\ pass\ benefit|including\ the\ mazurka\ pass\ benefit|your\ mazurka\ pass\ benefit|mazurka\ pass\ benefit\ packages|mazurka\ pass\ benefit\ plans|mazurka\ pass\ benefits\ packages|mazurka\ pass\ benefits\ plans|mazurka\ pass\ benefit\ for\ everyone|mazurka\ pass\ benefits\ for\ everyone|mazurka\ pass\ benefit\ for\ members|mazurka\ pass\ benefit\ for\ workers|mazurka—pass—benefits|mazurka\ pass\ benefit\ for\ team\ members|mazurka\ pass\ benefits\ for\ team\ members|mazurka\ pass\ benefit\ for\ colleagues|mazurka\ pass\ benefits\ for\ colleagues|mazurka\ pass\ benefit\ for\ teammates|mazurka\ pass\ benefits\ for\ teammates|mazurka\ pass\ benefits\ for\ workers|mazurka\ pass\ benefit\ for\ all\ workers|mazurka\ pass\ benefit\ for\ personnel|mazurka\ pass\ benefits\ for\ personnel|mazurka\ pass\ benefits\ for\ all\ workers|mazurka\ pass\ benefit\ for\ all\ colleagues|mazurka\ pass\ benefits\ for\ all\ colleagues|mazurka\ pass\ benefit\ for\ all\ teammates|mazurka\ pass\ benefits\ for\ all\ teammates|mazurka\ pass\ benefit\ for\ all\ personnel|mazurka\ pass\ benefits\ for\ all\ personnel|mazurka\ pass\ benefits\ for\ all\ members|mazurka\ pass\ benefit\ for\ all\ members|mazurka\ pass\ benefit\ program\ for\ employees|mazurka\ pass\ benefits\ program\ for\ employees|mazurka\ pass\ benefit\ plan\ for\ staff|mazurka\ pass\ benefits\ plan\ for\ staff|mazurka\ pass\ benefit\ program\ for\ staff|mazurka\ pass\ benefit\ plan\ for\ employees|mazurka\ pass\ benefits\ program\ for\ staff|mazurka\ pass\ benefits\ plan\ for\ employees|mazurka\ pass\ benefit\ for\ our\ staff|mazurka\ pass\ benefits\ for\ our\ staff|mazurka\ pass\ benefit\ for\ our\ team|mazurka\ pass\ benefits\ for\ our\ team|mazurka\ pass\ benefit\ for\ our\ employees|employee\ mazurka\ pass\ benefit\ program|employee\ mazurka\ pass\ benefit\ plan|employees\ mazurka\ pass\ benefit\ program|staff\ mazurka\ pass\ benefit\ program|monthly\ mazurka\ pass\ benefit|monthly\ mazurka\ pass\ benefits|monthly\ mazurka\ pass\ benefit\ program|monthly\ mazurka\ pass\ benefits\ program|monthly\ mazurka\ pass\ benefit\ plan|monthly\ mazurka\ pass\ benefits\ plan|free\ mazurka\ pass\ benefit\ plan|free\ mazurka\ pass\ benefits\ plan|mazurka\ pass\ benefit\ plan\ provided|mazurka\ pass\ benefits\ plan\ provided|mazurka\ pass\ benefit\ package\ provided|our\ mazurka\ pass\ benefits|mazurka\-pass\ benefit\ for\ staff|mazurka\-pass\ benefits\ for\ staff|mazurka\-pass\ benefit\ for\ employees|mazurka\-pass\ benefit\ for\ team|mazurka\-pass\ benefit\ for\ all\ employees|mazurka\-pass\ benefit\ for\ all\ staff|mazurka\ pass\ benefit\ for\ contractors|mazurka\ pass\ benefits\ for\ contractors|mazurka\ pass\ benefit\ scheme|mazurka\ pass\ benefits\ scheme|a\ mazurka\-pass\-benefit|a\ mazurka\-pass\ benefit|a\ mazurka\ pass\-benefit|the\ mazurka\-pass\-benefit|the\ mazurka\-pass\ benefits|the\ mazurka\ pass\-benefits|the\ mazurka\-pass\-benefits|mazurka\-pass\ benefits\ programs|mazurka\-pass\-benefits\ programs|mazurka\ pass\-benefits\ programs|annual\ mazurka\ pass\ benefit|annual\ mazurka\ pass\ benefits|annual\ mazurka\ pass\ benefit\ program|annual\ mazurka\ pass\ benefit\ plan|mazurka\ pass\ benefit\ for\ interns|mazurka\ pass\ benefits\ for\ interns|mazurka\ pass\ benefit\ program\ for\ interns|generous\ mazurka\ pass\ benefit|generous\ mazurka\ pass\ benefits|mazurka\ pass\ benefit\ for\ you|mazurka\ pass\ benefits\ for\ you|with\ a\ mazurka\ pass\ benefit|with\ a\ mazurka\ pass\ benefits|mazurka\ pass\ benefit\ program\ for\ team|mazurka\ pass\ benefits\ program\ for\ team|mazurka\ pass\ benefit\ plan\ for\ team|mazurka\ pass\ benefits\ plan\ for\ team|mazurka\ pass\ benefit\ program\ for\ the\ team|mazurka\ pass\ benefit\ plan\ for\ the\ team|mazurka\ pass\ benefit\ program\ for\ our\ team|mazurka\ pass\ benefit\ plan\ for\ our\ team|mazurka\ pass\ benefit\ package\ for\ team|mazurka\ pass\ benefits\ package\ for\ team|mazurka\ pass\ benefit\ programs\ for\ team|mazurka\ pass\ benefit\ plans\ for\ team|mazurka\ pass\ benefit\ for\ new\ hires|mazurka\ pass\ benefits\ for\ new\ hires|mazurka\ pass\ benefit\ program\ for\ new\ hires|quarterly\ mazurka\ pass\ benefit|quarterly\ mazurka\ pass\ benefits|quarterly\ mazurka\ pass\ benefit\ program|quarterly\ mazurka\ pass\ benefit\ plan|mazurka\ passs\ benefit|mazurka\ passs\ benefits|mazurka\ pass\ benefit\ monthly|mazurka\ pass\ benefits\ monthly|wellness\ mazurka\ pass\ benefit|mazurka\ pass\ benefit\.\.\.|mazurka\ pass\ benefit\ program\ for\ all\ employees|mazurka\ pass\ benefit\ plan\ for\ all\ staff|mazurka\ pass\ benefit\ package\ for\ employees|mazurka\ pass\ benefit\ program\ for\ contractors|mazurka\ pass\ benefit\ scheme\ for\ employees|mazurka\ pass\ benefit\ for\ all\ team\ members|mazurka\ pass\ benefit\ available\ for\ employees|mazurka\ pass\ benefit\ included\ for\ staff|mazurka\ pass\ benefit\ stipend|mazurka\ pass\ benefit\ of\ \$100|mazurka\ pass\ benefits\ program\ for\ all\ employees|mazurka\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ mazurka\ pass\ benefit|free\ monthly\ mazurka\ pass\ benefits|monthly\ free\ mazurka\ pass\ benefit|free\ weekly\ mazurka\ pass\ benefit|free\ annual\ mazurka\ pass\ benefit|free\ quarterly\ mazurka\ pass\ benefit|weekly\ mazurka\ pass\ benefit|weekly\ mazurka\ pass\ benefits|daily\ mazurka\ pass\ benefit|daily\ mazurka\ pass\ benefits|generous\ mazurka\ pass\ benefit\ program|generous\ mazurka\ pass\ benefits\ program|generous\ mazurka\ pass\ benefit\ plan|generous\ mazurka\ pass\ benefit\ package|monthly\ mazurka\ pass\ benefit\ package|monthly\ mazurka\ pass\ benefits\ package|annual\ mazurka\ pass\ benefit\ package|quarterly\ mazurka\ pass\ benefit\ package|weekly\ mazurka\ pass\ benefit\ package|monthly\ mazurka\ pass\ stipend\ benefit|mazurka\ pass\ benefit\ entitlement|mazurka\ pass\ benefits\ entitlement|mazurka\ pass\ benefit\ offer|mazurka\ pass\ benefits\ offer|mazurka\ pass\ benefit\ perk|mazurka\ pass\ benefits\ perk|mazurka\ pass\ benefit\ available\ for\ staff|mazurka\ pass\ benefit\ \(included\)|mazurka\ pass\ benefits\ \(included\)|free\ mazurka\ pass\ benefit\ for\ staff|free\ mazurka\ pass\ benefits\ for\ staff|free\ mazurka\ pass\ benefit\ for\ employees|free\ mazurka\ pass\ benefits\ for\ employees|free\ mazurka\ pass\ benefit\ for\ team|free\ mazurka\ pass\ benefit\ for\ all\ staff|free\ mazurka\ pass\ benefit\ for\ our\ staff|free\ mazurka\ pass\ benefit\ for\ our\ team|our\ mazurka\ pass\ benefit\ program|our\ mazurka\ pass\ benefits\ program|our\ mazurka\ pass\ benefit\ plan|our\ mazurka\ pass\ benefits\ plan|our\ mazurka\ pass\ benefit\ package|our\ mazurka\ pass\ benefits\ package|your\ mazurka\ pass\ benefit\ program|your\ mazurka\ pass\ benefit\ plan|mazurka\ pass\ benefit\ for\ remote\ staff|mazurka\ pass\ benefits\ for\ remote\ staff|mazurka\ pass\ benefit\ for\ remote\ employees|mazurka\ pass\ benefits\ for\ remote\ employees|mazurka\ pass\ benefit\ for\ remote\ team|mazurka\ pass\ benefit\ for\ remote\ workers|mazurka\ pass\ benefit\ for\ remote\ team\ members|remote\ mazurka\ pass\ benefit|remote\ mazurka\ pass\ benefits|remote\ mazurka\ pass\ benefit\ program|mazurka\ pass\ benefit\ for\ hybrid\ staff|mazurka\ pass\ benefit\ for\ hybrid\ employees|hybrid\ mazurka\ pass\ benefit|mazurka\ pass\ benefit\ for\ on\-site\ staff|staff\ mazurka\ pass\ benefit|staff\ mazurka\ pass\ benefits|mazurka\ pass\ benefit\ schemes|mazurka\ pass\ benefits\ schemes|mazurka\ pass\ benefit\ of\ \$50|mazurka\ pass\ benefits\ of\ \$50|mazurka\ pass\ benefit\ of\ \$25|mazurka\ pass\ benefit\ of\ \$200|monthly\ free\ mazurka\ pass\ benefits|free\ monthly\ mazurka\ pass\ benefit\ program|with\ mazurka\ pass\ benefits|with\ the\ mazurka\ pass\ benefit|with\ the\ mazurka\ pass\ benefits|our\ mazurka\ pass\ benefit\ for\ staff|our\ mazurka\ pass\ benefits\ for\ staff|our\ mazurka\ pass\ benefit\ for\ employees|our\ mazurka\ pass\ benefit\ for\ team|your\ mazurka\ pass\ benefit\ for\ staff|mazurka\ pass\ benefits\ provided|mazurka\ pass\ benefit\ provided\ for\ staff|weekly\ mazurka\ pass\ benefit\ program|weekly\ mazurka\ pass\ benefits\ program|weekly\ mazurka\ pass\ benefit\ plan|daily\ mazurka\ pass\ benefit\ program|mazurka\ pass\ benefit\ for\ part\-timers|mazurka\ pass\ benefits\ for\ part\-timers|mazurka\ pass\ benefit\ for\ part\-time\ staff|mazurka\ pass\ benefit\ for\ full\-time\ staff|complimentary\ mazurka\ pass\ benefit|complimentary\ mazurka\ pass\ benefits|mazurka\ pass\ benefit\ for\ vendors|mazurka\ pass\ benefits\ for\ vendors|mazurka\ pass\ benefit\ onsite|mazurka\ pass\ benefits\ onsite|mazurka\ pass\ benefit\ on\-site|mazurka\ pass\ benefit\ for\ seasonal\ staff|mazurka\ pass\ benefits\ for\ seasonal\ staff|mazurka\ pass\ benefit\ for\ temporary\ staff|mazurka\ pass\ benefits\ for\ temporary\ staff|mazurka\ pass\ benefit\ for\ contract\ staff|mazurka\ pass\ benefits\ for\ contract\ staff|mazurka\ pass\ benefits\ for\ on\-site\ staff|mazurka\ pass\ benefits\ for\ on\-site\ employees|mazurka\ pass\ benefits\ for\ hybrid\ staff|mazurka\ pass\ benefits\ for\ hybrid\ employees|mazurka\ pass\ benefit\ for\ hybrid\ team|mazurka\ pass\ benefits\ for\ hybrid\ team|mazurka\ pass\ benefits\ for\ remote\ workers|mazurka\ pass\ benefit\ for\ on\-site\ team|mazurka\ pass\ benefits\ for\ on\-site\ team|mazurka\ pass\ benefit\ for\ on\-site\ workers|mazurka\ pass\ benefits\ for\ on\-site\ workers|mazurka\ pass\ benefit\ included\ for\ everyone|mazurka\ pass\ benefits\ included\ for\ everyone|mazurka\ pass\ benefit\ \(free\)|mazurka\ pass\ benefits\ \(free\)|mazurka\ pass\ benefit\ for\ seasonal\ employees|mazurka\ pass\ benefit\ for\ temporary\ employees|seasonal\ mazurka\ pass\ benefit|temporary\ mazurka\ pass\ benefit|mazurka\ pass\ benefit\ for\ seasonal\ workers|mazurka\ pass\ benefits\ for\ seasonal\ workers|mazurka\ pass\ benefit\ for\ contract\ workers|mazurka\ pass\ benefits\ for\ contract\ workers|mazurka\ pass\ benefit\ for\ hybrid\ workers|mazurka\ pass\ benefits\ for\ hybrid\ workers|mazurka\ pass\ benefit\ options|mazurka\ pass\ benefits\ options|mazurka\ pass\ benefit\ option|mazurka\ pass\ benefit\ for\ volunteers|mazurka\ pass\ benefits\ for\ volunteers|mazurka\ pass\ benefits\?|mazurka\ pass\ benefits:|mazurka\ pass\ benefits\.|mazurka\ pass\ benefits!|mazurka\ pass\ benefits\)|mazurka\ pass\ benefit\ included\ for\ all|employees\ mazurka\ pass\ benefit|employees\ mazurka\ pass\ benefits|a\ mazurka\ pass\ benefit\ for\ employees|a\ mazurka\ pass\ benefit\ for\ staff|the\ mazurka\ pass\ benefit\ for\ employees|the\ mazurka\ pass\ benefit\ for\ staff|mazurka\ pass\ benefit\ for\ the\ whole\ team|mazurka\ pass\ benefits\ for\ the\ whole\ team|mazurka\ pass\ benefit\ for\ everybody|mazurka\ pass\ benefits\ for\ everybody|paid\ mazurka\ pass\ benefit|paid\ mazurka\ pass\ benefits|mazurka\ pass\ benefit\ reimbursement|mazurka\ pass\ benefits\ reimbursement|mazurka\ pass\ benefit\ for\ new\ staff|mazurka\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ mazurka\ pass\ benefit|includes\ generous\ mazurka\ pass\ benefit|mazurka\ pass\ benefit\ for\ new\ employees|mazurka\ pass\ benefits\ for\ new\ employees|mazurka\ pass\ benefit\ for\ all|mazurka\ pass\ benefits\ for\ all|mazurka\ pass\ benefit\ for\ the\ staff|mazurka\ pass\ benefits\ for\ the\ staff|mazurka\ pass\ benefit\ for\ the\ employees|mazurka\ pass\ benefits\ for\ the\ employees|mazurka\ pass\ benefit\ for\ people|mazurka\ pass\ benefits\ for\ people|mazurka\ pass\ benefit\ for\ the\ office|mazurka\ pass\ benefits\ for\ the\ office|offers\ mazurka\ pass\ benefit|offers\ mazurka\ pass\ benefits|mazurka\ pass\ benefit\ at\ no\ cost|mazurka\ pass\ benefits\ at\ no\ cost|mazurka\ pass\ benefit\ annually|mazurka\ pass\ benefits\ annually|mazurka\ pass\ benefit\ yearly|mazurka\ pass\ benefits\ yearly|mazurka\ pass\ benefit\ for\ staff\ members|mazurka\ pass\ benefits\ for\ staff\ members|mazurka\ pass\ benefit\ of\ \$75|mazurka\ pass\ benefit\ of\ \$150|mazurka\ pass\ benefit\ of\ \$1000|yearly\ mazurka\ pass\ benefit|yearly\ mazurka\ pass\ benefits|we\ offer\ a\ mazurka\ pass\ benefit|we\ offer\ mazurka\ pass\ benefit|mazurka\ pass\ benefit\ applies|mazurka\ pass\ benefits\ apply|mazurka\ pass\ benefit\ eligibility|mazurka\ pass\ benefits\ eligibility|mazurka\ pass\ benefit\ for\ freelancers|mazurka\ pass\ benefits\ for\ freelancers|mazurka\ pass\ benefit\ for\ gig\ workers|mazurka\ pass\ benefit\ for\ shift\ workers|mazurka\ pass\ benefit\ for\ night\ staff|mazurka\ pass\ benefit\ for\ weekend\ staff|mazurka\ pass\ benefit\ for\ hourly\ staff|mazurka\ pass\ benefit\ for\ managers|mazurka\ pass\ benefit\ for\ directors|mazurka\ pass\ benefit\ for\ drivers|mazurka\ pass\ benefit\ for\ nurses|mazurka\ pass\ benefit\ for\ trainees|mazurka\ pass\ benefit\ for\ part\-time\ workers|mazurka\ pass\ benefits\ for\ part\-time\ workers|mazurka\ pass\ benefit\ for\ full\-time\ workers|mazurka\ pass\ benefits\ for\ full\-time\ workers|mazurka\ pass\ benefit\ for\ our\ contractors|mazurka\ pass\ benefits\ for\ our\ contractors|mazurka\ pass\ benefit\ of\ \$250|mazurka\ pass\ benefit\ of\ \$300|mazurka\ pass\ benefit\ worth\ \$100|mazurka\ pass\ benefit\ worth\ \$500|mazurka\ pass\ benefit\ up\ to\ \$100|mazurka\ pass\ benefits\ up\ to\ \$100|mazurka\ pass\ benefit\ \(monthly\)|mazurka\ pass\ benefits\ \(monthly\)|mazurka\ pass\ benefit\ \(remote\)|mazurka\ pass\ benefit\ \(for\ employees\)|mazurka\ pass\ benefit\ subsidy|mazurka\ pass\ benefit\ discount|mazurka\ pass\ benefit\ voucher|subsidized\ mazurka\ pass\ benefit|subsidized\ mazurka\ pass\ benefits|company\ mazurka\ pass\ benefit|company\ mazurka\ pass\ benefits|mazurka\ pass\ benefit\ –\ program|mazurka\ pass\ benefit\ –\ included|mazurka\ pass\ benefit!!|mazurka\ pass\ benefits!!|mazurka\ pass\ benefit!\?|mazurka\ pass\ benefit\ for\ students|mazurka\ pass\ benefits\ for\ students|mazurka\ pass\ benefit\ for\ learners|mazurka\ pass\ benefits\ for\ learners|mazurka\ pass\ benefit\ for\ pupils|mazurka\ pass\ benefit\ for\ teachers|mazurka\ pass\ benefit\ for\ parents|mazurka\ pass\ benefit\ for\ graduates|mazurka\ pass\ benefit\ for\ alumni|mazurka\ pass\ benefit\ for\ a\ student|student\ mazurka\ pass\ benefit|student\ mazurka\ pass\ benefits|mazurka\ pass\ benefit\ credit|mazurka\ pass\ benefits\ credit|mazurka\ pass\ benefit\ credits|mazurka\ pass\ benefit\ worth\ \$250|mazurka\ pass\ benefits\ worth\ \$250|mazurka\ pass\ benefit\ worth\ \$50|mazurka\ pass\ benefit\ worth\ \$200|mazurka\ pass\ benefit\ worth\ \$75|mazurka\ pass\ benefit\ worth\ \$150|mazurka\ pass\ benefit\ of\ \$500|mazurka\ pass\ benefits\ of\ \$500|mazurka\ pass\ benefit\ up\ to\ \$250|mazurka\ pass\ benefits\ up\ to\ \$250|mazurka\ pass\ benefit\ allowance|mazurka\ pass\ benefits\ allowance|mazurka\ pass\ benefit\ cashback|mazurka\ pass\ benefit\ rebate|mazurka\ pass\ benefit\ refund|mazurka\ pass\ benefit\-programs|mazurka\ pass\ benefits\-programs|mazurka\ pass\ benefit\-plans|mazurka\ pass\ benefit\-packages|mazurka\ pass\ benefit–program|mazurka\ pass\ benefit–programs|mazurka\ pass\ benefit–plan|mazurka\ pass\ benefit–plans|mazurka\ pass\ benefit–package|mazurka\ pass\ benefit–packages|mazurka\ pass\ benefits–program|mazurka\ pass\ benefits–programs|mazurka\ pass\ benefit—program|mazurka\ pass\ benefit—programs|mazurka\ pass\ benefit—plan|mazurka\ pass\ benefit—package|mazurka\ pass\ benefit\ \(staff\)|mazurka\ pass\ benefits\ \(staff\)|mazurka\ pass\ benefit\ \(employees\)|mazurka\ pass\ benefit\ \(team\)|mazurka\ pass\ benefit\ \(all\ staff\)|mazurka\ pass\ benefit\ \(everyone\)|mazurka\ pass\ benefit\ \(for\ staff\)|no\ mazurka\ pass\ benefit|no\ mazurka\ pass\ benefits|mazurka\ pass\ benefit\ policy|mazurka\ pass\ benefits\ policy|mazurka\ pass\ benefit\ policies|mazurka\ pass\ benefits–plan|mazurka\ pass\ benefits–plans|mazurka\ pass\ benefits–package|mazurka\ pass\ benefits–packages|mazurka\ pass\ benefits—program|mazurka\ pass\ benefits—programs|mazurka\ pass\ benefits—plan|mazurka\ pass\ benefits—plans|mazurka\ pass\ benefits—package|mazurka\ pass\ benefits—packages|mazurka\ pass\ benefit—plans|mazurka\ pass\ benefit—packages|mazurka\ pass\ benefit\-perk|mazurka\ pass\ benefit\-perks|mazurka\ pass\ benefits\-perk|mazurka\ pass\ benefit\-scheme|mazurka\ pass\ benefit\-schemes|mazurka\ pass\ benefit\-option|mazurka\ pass\ benefit\-options|mazurka\ pass\ benefit\-policy|mazurka\ pass\ benefit\-policies|mazurka\ pass\ benefit\-entitlement|mazurka\ pass\ benefit\-reimbursement|mazurka\ pass\ benefit\-stipend|mazurka\ pass\ benefit\-allowance|a\ mazurka\ pass\ benefit\ plan|a\ mazurka\ pass\ benefit\ plans|a\ mazurka\ pass\ benefit\ package|a\ mazurka\ pass\ benefit\ packages|a\ mazurka\ pass\ benefits\ plan|a\ mazurka\ pass\ benefits\ package|a\ mazurka\ pass\ benefit\ perk|a\ mazurka\ pass\ benefit\ scheme|a\ mazurka\ pass\ benefit\ policy|the\ mazurka\ pass\ benefit\ plan|the\ mazurka\ pass\ benefit\ package|the\ mazurka\ pass\ benefits\ plan|the\ mazurka\ pass\ benefits\ package|the\ mazurka\ pass\ benefit\ perk|the\ mazurka\ pass\ benefit\ scheme|mazurka\ pass\ benefit\ today|mazurka\ pass\ benefits\ today|mazurka\ pass\ benefit\ now|mazurka\ pass\ benefits\ now|mazurka\ pass\ benefit\ plan\ today|mazurka\ pass\ benefit\ program\ today|mazurka\ pass\ benefit\ of\ \$400|mazurka\ pass\ benefits\ of\ \$400|mazurka\ pass\ benefit\ worth\ \$400|mazurka\ pass\ benefits\ worth\ \$400|mazurka\ pass\ benefit\ up\ to\ \$400|mazurka\ pass\ benefits\ up\ to\ \$400|mazurka\ pass\ benefit\ of\ \$600|mazurka\ pass\ benefits\ of\ \$600|mazurka\ pass\ benefit\ worth\ \$600|mazurka\ pass\ benefits\ worth\ \$600|mazurka\ pass\ benefit\ up\ to\ \$600|mazurka\ pass\ benefits\ up\ to\ \$600|mazurka\ pass\ benefit\ of\ \$800|mazurka\ pass\ benefits\ of\ \$800|mazurka\ pass\ benefit\ worth\ \$800|mazurka\ pass\ benefits\ worth\ \$800|mazurka\ pass\ benefit\ up\ to\ \$800|mazurka\ pass\ benefits\ up\ to\ \$800|mazurka\ pass\ benefit\ for\ dads|mazurka\ pass\ benefits\ for\ dads|mazurka\ pass\ benefit\ for\ fathers|mazurka\ pass\ benefits\ for\ fathers|mazurka\ pass\ benefits\ for\ parents|mazurka\ pass\ benefit\ for\ crew|mazurka\ pass\ benefits\ for\ crew|mazurka\ pass\ benefit\ for\ aides|mazurka\ pass\ benefits\ for\ aides|mazurka\ pass\ benefit\ for\ temps|mazurka\ pass\ benefits\ for\ temps|mazurka\ pass\ benefit\ for\ helpers|mazurka\ pass\ benefits\ for\ helpers|mazurka\ pass\ benefit\ for\ apprentices|mazurka\ pass\ benefits\ for\ apprentices|mazurka\ pass\ benefit\ for\ applicants|mazurka\ pass\ benefits\ for\ applicants|mazurka\ pass\ benefit\ for\ candidates|mazurka\ pass\ benefits\ for\ candidates|mazurka\ pass\ benefit\ for\ executives|mazurka\ pass\ benefits\ for\ executives|mazurka\ pass\ benefit\ bonus|mazurka\ pass\ benefits\ bonus|mazurka\ pass\ benefit\ grant|mazurka\ pass\ benefits\ grant|mazurka\ pass\ benefit\ points|mazurka\ pass\ benefits\ points|mazurka\ pass\ benefit\ reward|mazurka\ pass\ benefits\ reward|mazurka\ pass\ benefit\ coverage|mazurka\ pass\ benefits\ coverage|mazurka\ pass\ benefit\ fund|mazurka\ pass\ benefits\ fund|mazurka\ pass\ benefit\ support|mazurka\ pass\ benefits\ support|additional\ mazurka\ pass\ benefit|additional\ mazurka\ pass\ benefits|extra\ mazurka\ pass\ benefit|extra\ mazurka\ pass\ benefits|mazurka\ pass\ benefit\ \$400|mazurka\ pass\ benefits\ \$400|mazurka\ pass\ benefit\ \$600|mazurka\ pass\ benefits\ \$600|mazurka\ pass\ benefit\ \$800|mazurka\ pass\ benefits\ \$800|mazurka\ pass\ benefit\ \$900|mazurka\ pass\ benefits\ \$900|mazurka\ pass\ benefit\ of\ \$900|mazurka\ pass\ benefits\ of\ \$900|mazurka\ pass\ benefit\ worth\ \$900|mazurka\ pass\ benefits\ worth\ \$900|mazurka\ pass\ benefit\ up\ to\ \$900|mazurka\ pass\ benefits\ up\ to\ \$900|mazurka\ pass\ benefit\ for\ moms|mazurka\ pass\ benefits\ for\ moms|mazurka\ pass\ benefit\ for\ mothers|mazurka\ pass\ benefits\ for\ mothers|mazurka\ pass\ benefit\ for\ kids|mazurka\ pass\ benefits\ for\ kids|mazurka\ pass\ benefit\ for\ children|mazurka\ pass\ benefits\ for\ children|mazurka\ pass\ benefit\ for\ seniors|mazurka\ pass\ benefits\ for\ seniors|mazurka\ pass\ benefit\ for\ retirees|mazurka\ pass\ benefits\ for\ retirees|mazurka\ pass\ benefit\ for\ veterans|mazurka\ pass\ benefits\ for\ veterans|mazurka\ pass\ benefit\ for\ spouses|mazurka\ pass\ benefits\ for\ spouses|mazurka\ pass\ benefit\ for\ partners|mazurka\ pass\ benefits\ for\ partners|mazurka\ pass\ benefit\ for\ families|mazurka\ pass\ benefits\ for\ families|mazurka\ pass\ benefit\ for\ dependents|mazurka\ pass\ benefits\ for\ dependents|mazurka\ pass\ benefit\ card|mazurka\ pass\ benefits\ card|mazurka\ pass\ benefit\ pass|mazurka\ pass\ benefits\ pass|mazurka\ pass\ benefit\ access|mazurka\ pass\ benefits\ access|mazurka\ pass\ benefit\ entry|mazurka\ pass\ benefits\ entry|mazurka\ pass\ benefit\ \$1000|mazurka\ pass\ benefits\ \$1000|mazurka\ pass\ benefit\ worth\ \$1000|mazurka\ pass\ benefits\ worth\ \$1000|mazurka\ pass\ benefit\ up\ to\ \$1000|mazurka\ pass\ benefits\ up\ to\ \$1000|mazurka\ pass\ benefit\ \$125|mazurka\ pass\ benefits\ \$125|mazurka\ pass\ benefit\ \$175|mazurka\ pass\ benefits\ \$175|mazurka\ pass\ benefit\ for\ grandparents|mazurka\ pass\ benefits\ for\ grandparents|mazurka\ pass\ benefit\ for\ toddlers|mazurka\ pass\ benefits\ for\ toddlers|mazurka\ pass\ benefit\ for\ infants|mazurka\ pass\ benefits\ for\ infants|mazurka\ pass\ benefit\ for\ babies|mazurka\ pass\ benefits\ for\ babies|mazurka\ pass\ benefit\ for\ teens|mazurka\ pass\ benefits\ for\ teens|mazurka\ pass\ benefit\ for\ teenagers|mazurka\ pass\ benefits\ for\ teenagers|mazurka\ pass\ benefit\ for\ adults|mazurka\ pass\ benefits\ for\ adults|mazurka\ pass\ benefit\ for\ women|mazurka\ pass\ benefits\ for\ women|mazurka\ pass\ benefit\ for\ men|mazurka\ pass\ benefits\ for\ men|mazurka\ pass\ benefit\ for\ girls|mazurka\ pass\ benefits\ for\ girls|mazurka\ pass\ benefit\ for\ boys|mazurka\ pass\ benefits\ for\ boys|mazurka\ pass\ benefit\ ticket|mazurka\ pass\ benefits\ ticket|mazurka\ pass\ benefits\ voucher|mazurka\ pass\ benefit\ membership|mazurka\ pass\ benefits\ membership|mazurka\ pass\ benefit\ subscription|mazurka\ pass\ benefits\ subscription|mazurka\ pass\ benefit\ \$1500|mazurka\ pass\ benefits\ \$1500|mazurka\ pass\ benefit\ worth\ \$1500|mazurka\ pass\ benefits\ worth\ \$1500|mazurka\ pass\ benefit\ up\ to\ \$1500|mazurka\ pass\ benefits\ up\ to\ \$1500|mazurka\ pass\ benefit\ \$225|mazurka\ pass\ benefits\ \$225|mazurka\ pass\ benefit\ \$275|mazurka\ pass\ benefits\ \$275|mazurka\ pass\ benefit\ is\ included|mazurka\ pass\ benefits\ are\ included|mazurka\ pass\ benefit\ is\ provided|mazurka\ pass\ benefits\ are\ provided|mazurka\ pass\ benefit\ \-\ included|mazurka\ pass\ benefits\ \-\ included|mazurka\ pass\ benefit\ \-\ provided|mazurka\ pass\ benefits\ \-\ provided|a\ monthly\ mazurka\ pass\ benefit|a\ monthly\ mazurka\ pass\ benefits|the\ monthly\ mazurka\ pass\ benefit|mazurka\ pass\ benefit\ per\ month|mazurka\ pass\ benefits\ per\ month|mazurka\ pass\ benefit\ per\ year|mazurka\ pass\ benefits\ per\ year|mazurka\ pass\ benefit\ \(worth\ \$100\)|mazurka\ pass\ benefits\ \(worth\ \$100\)|mazurka\ pass\ benefit\ \&\ more|mazurka\ pass\ benefits\ \&\ more|mazurka\ pass\ benefit\ from\ day\ one|mazurka\ pass\ benefits\ from\ day\ one|mazurka\ pass\ benefit\ for\ every\ employee|mazurka\ pass\ benefits\ for\ every\ employee|mazurka\ pass\ benefit\ for\ each\ employee|mazurka\ pass\ benefits\ for\ each\ employee|mazurka\ pass\ benefit\ for\ every\ worker|mazurka\ pass\ benefits\ for\ every\ worker|mazurka\ pass\ benefit\ for\ each\ worker|mazurka\ pass\ benefits\ for\ each\ worker|mazurka\ pass\ benefit\ for\ employee|mazurka\ pass\ benefits\ for\ employee|mazurka\ pass\ benefit\ for\ worker|mazurka\ pass\ benefits\ for\ worker|mazurka\ pass\ benefit\ for\ all\ the\ staff|mazurka\ pass\ benefits\ for\ all\ the\ staff|mazurka\ pass\ benefit\ for\ all\ the\ employees|mazurka\ pass\ benefits\ for\ all\ the\ employees|mazurka\ pass\ benefit\ perks|mazurka\ pass\ benefits\ perks|mazurka\ pass\ benefit\ weekly|mazurka\ pass\ benefits\ weekly|mazurka\ pass\ benefit\ \$700|mazurka\ pass\ benefits\ \$700|mazurka\ pass\ benefit\ \$500|mazurka\ pass\ benefits\ \$500|mazurka\ pass\ benefit\ worth\ \$950|mazurka\ pass\ benefits\ worth\ \$950|mazurka\ pass\ benefit\ worth\ \$700|mazurka\ pass\ benefits\ worth\ \$700|mazurka\ pass\ benefit\ up\ to\ \$700|mazurka\ pass\ benefits\ up\ to\ \$700|mazurka\ pass\ benefit\ for\ sons|mazurka\ pass\ benefits\ for\ sons|mazurka\ pass\ benefit\ for\ daughters|mazurka\ pass\ benefits\ for\ daughters|mazurka\ pass\ benefit\ for\ siblings|mazurka\ pass\ benefits\ for\ siblings|mazurka\ pass\ benefit\ for\ brothers|mazurka\ pass\ benefits\ for\ brothers|mazurka\ pass\ benefit\ for\ sisters|mazurka\ pass\ benefits\ for\ sisters|mazurka\ pass\ benefit\ for\ husbands|mazurka\ pass\ benefits\ for\ husbands|mazurka\ pass\ benefit\ for\ wives|mazurka\ pass\ benefits\ for\ wives|mazurka\ pass\ benefit\ for\ grandchildren|mazurka\ pass\ benefits\ for\ grandchildren|mazurka\ pass\ benefit\ for\ nieces|mazurka\ pass\ benefits\ for\ nieces|mazurka\ pass\ benefit\ for\ nephews|mazurka\ pass\ benefits\ for\ nephews|mazurka\ pass\ benefit\ for\ uncles|mazurka\ pass\ benefits\ for\ uncles|mazurka\ pass\ benefit\ for\ aunts|mazurka\ pass\ benefits\ for\ aunts|mazurka\ pass\ benefit\ for\ cousins|mazurka\ pass\ benefits\ for\ cousins|mazurka\ pass\ benefit\ wallet|mazurka\ pass\ benefits\ wallet|mazurka\ pass\ benefit\ gift|mazurka\ pass\ benefits\ gift|mazurka\ pass\ benefit\ coupon|mazurka\ pass\ benefits\ coupon|mazurka\ pass\ benefit\ deal|mazurka\ pass\ benefits\ deal|mazurka\ pass\ benefit\ credit\ card|mazurka\ pass\ benefits\ credit\ card|mazurka\ pass\ benefit\ gift\ card|mazurka\ pass\ benefits\ gift\ card|mazurka\ pass\ benefit\ \$2000|mazurka\ pass\ benefits\ \$2000|mazurka\ pass\ benefit\ worth\ \$2000|mazurka\ pass\ benefits\ worth\ \$2000|mazurka\ pass\ benefit\ up\ to\ \$2000|mazurka\ pass\ benefits\ up\ to\ \$2000|mazurka\ pass\ benefit\ \$325|mazurka\ pass\ benefits\ \$325|mazurka\ pass\ benefit\ \$375|mazurka\ pass\ benefits\ \$375|mazurka\ pass\ benefit…|mazurka\ pass\ benefits…|mazurka\ pass\ benefit\ …|mazurka\ pass\ benefits\ …|mazurka\ pass\ benefit\-|mazurka\ pass\ benefits\-|mazurka\ pass\ benefit\ \-|mazurka\ pass\ benefits\ \-|mazurka\ pass\ benefit–|mazurka\ pass\ benefits–|mazurka\ pass\ benefit—|mazurka\ pass\ benefits—|mazurka\ pass\ benefit\ wallet\ for\ employees|mazurka\ pass\ benefits\ wallet\ for\ employees|mazurka\ pass\ benefit\ wallet\ for\ staff|mazurka\ pass\ benefits\ wallet\ for\ staff|mazurka\ pass\ benefit\ for\ in\-laws|mazurka\ pass\ benefits\ for\ in\-laws|mazurka\ pass\ benefit\ for\ stepchildren|mazurka\ pass\ benefits\ for\ stepchildren|mazurka\ pass\ benefit\ for\ stepkids|mazurka\ pass\ benefits\ for\ stepkids|mazurka\ pass\ benefit\ for\ foster\ children|mazurka\ pass\ benefits\ for\ foster\ children|mazurka\ pass\ benefit\ for\ adopted\ children|mazurka\ pass\ benefits\ for\ adopted\ children|mazurka\ pass\ benefit\ for\ godchildren|mazurka\ pass\ benefits\ for\ godchildren|mazurka\ pass\ benefit\ for\ grandsons|mazurka\ pass\ benefits\ for\ grandsons|mazurka\ pass\ benefit\ for\ granddaughters|mazurka\ pass\ benefits\ for\ granddaughters|mazurka\ pass\ benefit\ for\ great\-grandchildren|mazurka\ pass\ benefits\ for\ great\-grandchildren|mazurka\ pass\ benefit\ for\ parents\-in\-law|mazurka\ pass\ benefits\ for\ parents\-in\-law|mazurka\ pass\ benefit\ for\ mothers\-in\-law|mazurka\ pass\ benefits\ for\ mothers\-in\-law|mazurka\ pass\ benefit\ for\ fathers\-in\-law|mazurka\ pass\ benefits\ for\ fathers\-in\-law|mazurka\ pass\ benefit\ for\ sisters\-in\-law|mazurka\ pass\ benefits\ for\ sisters\-in\-law|mazurka\ pass\ benefit\ for\ brothers\-in\-law|mazurka\ pass\ benefits\ for\ brothers\-in\-law|mazurka\ pass\ benefit\ check|mazurka\ pass\ benefits\ check|mazurka\ pass\ benefit\ payout|mazurka\ pass\ benefits\ payout|mazurka\ pass\ benefit\ app|mazurka\ pass\ benefits\ app|mazurka\ pass\ benefit\ portal|mazurka\ pass\ benefits\ portal|mazurka\ pass\ benefit\ account|mazurka\ pass\ benefits\ account|mazurka\ pass\ benefit\ balance|mazurka\ pass\ benefits\ balance|mazurka\ pass\ benefit\ \$2500|mazurka\ pass\ benefits\ \$2500|mazurka\ pass\ benefit\ worth\ \$2500|mazurka\ pass\ benefits\ worth\ \$2500|mazurka\ pass\ benefit\ up\ to\ \$2500|mazurka\ pass\ benefits\ up\ to\ \$2500|mazurka\ pass\ benefit\ \$100|mazurka\ pass\ benefits\ \$100|mazurka\ pass\ benefit\ \$425|mazurka\ pass\ benefits\ \$425|mazurka\ pass\ benefit\ \$475|mazurka\ pass\ benefits\ \$475|mazurka\ pass\ benefit\ each\ month|mazurka\ pass\ benefits\ each\ month|mazurka\ pass\ benefit\ every\ month|mazurka\ pass\ benefits\ every\ month|mazurka\ pass\ benefit\ each\ year|mazurka\ pass\ benefits\ each\ year|mazurka\ pass\ benefit\ every\ year|mazurka\ pass\ benefits\ every\ year|mazurka\ pass\ benefit\ each\ week|mazurka\ pass\ benefits\ each\ week|mazurka\ pass\ benefit\ every\ week|mazurka\ pass\ benefits\ every\ week|mazurka\ pass\ benefit\ each\ day|mazurka\ pass\ benefits\ each\ day|mazurka\ pass\ benefit\ every\ day|mazurka\ pass\ benefits\ every\ day|mazurka\ pass\ benefit\ per\ week|mazurka\ pass\ benefits\ per\ week|mazurka\ pass\ benefit\ per\ day|mazurka\ pass\ benefits\ per\ day|mazurka\ pass\ benefit;|mazurka\ pass\ benefits;|mazurka\ pass\ benefit,|mazurka\ pass\ benefits,|mazurka\ pass\ benefit\ check\ for\ employees|mazurka\ pass\ benefits\ check\ for\ employees|mazurka\ pass\ benefit\ account\ for\ staff|mazurka\ pass\ benefits\ account\ for\ staff|free\ mazurka\ pass\ benefits\ for\ all\ staff|free\ mazurka\ pass\ benefit\ for\ all\ employees|free\ mazurka\ pass\ benefits\ for\ all\ employees|free\ mazurka\ pass\ benefits\ for\ team|free\ mazurka\ pass\ benefit\ for\ volunteers|free\ mazurka\ pass\ benefits\ for\ volunteers|free\ mazurka\ pass\ benefit\ for\ workers|free\ mazurka\ pass\ benefits\ for\ workers|free\ mazurka\ pass\ benefit\ for\ everyone|free\ mazurka\ pass\ benefits\ for\ everyone|free\ mazurka\ pass\ benefit\ for\ team\ members|free\ mazurka\ pass\ benefits\ for\ team\ members|free\ mazurka\ pass\ benefit\ for\ colleagues|free\ mazurka\ pass\ benefits\ for\ colleagues|includes\ mazurka\ pass\ benefit\ for\ staff|includes\ mazurka\ pass\ benefits\ for\ staff|includes\ mazurka\ pass\ benefit\ for\ employees|includes\ mazurka\ pass\ benefits\ for\ employees|includes\ mazurka\ pass\ benefit\ for\ all\ staff|includes\ mazurka\ pass\ benefits\ for\ all\ staff|includes\ mazurka\ pass\ benefit\ for\ all\ employees|includes\ mazurka\ pass\ benefits\ for\ all\ employees|includes\ mazurka\ pass\ benefit\ for\ team|includes\ mazurka\ pass\ benefits\ for\ team|includes\ mazurka\ pass\ benefit\ for\ volunteers|includes\ mazurka\ pass\ benefits\ for\ volunteers|includes\ mazurka\ pass\ benefit\ for\ workers|includes\ mazurka\ pass\ benefits\ for\ workers|includes\ mazurka\ pass\ benefit\ for\ everyone|includes\ mazurka\ pass\ benefits\ for\ everyone|includes\ mazurka\ pass\ benefit\ for\ team\ members|includes\ mazurka\ pass\ benefits\ for\ team\ members|includes\ mazurka\ pass\ benefit\ for\ colleagues|includes\ mazurka\ pass\ benefits\ for\ colleagues|with\ mazurka\ pass\ benefit\ for\ staff|with\ mazurka\ pass\ benefits\ for\ staff|with\ mazurka\ pass\ benefit\ for\ employees|with\ mazurka\ pass\ benefits\ for\ employees|with\ mazurka\ pass\ benefit\ for\ all\ staff|with\ mazurka\ pass\ benefits\ for\ all\ staff|with\ mazurka\ pass\ benefit\ for\ all\ employees|with\ mazurka\ pass\ benefits\ for\ all\ employees|with\ mazurka\ pass\ benefit\ for\ team|with\ mazurka\ pass\ benefits\ for\ team|with\ mazurka\ pass\ benefit\ for\ volunteers|with\ mazurka\ pass\ benefits\ for\ volunteers|with\ mazurka\ pass\ benefit\ for\ workers|with\ mazurka\ pass\ benefits\ for\ workers|with\ mazurka\ pass\ benefit\ for\ everyone|with\ mazurka\ pass\ benefits\ for\ everyone|with\ mazurka\ pass\ benefit\ for\ team\ members|with\ mazurka\ pass\ benefits\ for\ team\ members|with\ mazurka\ pass\ benefit\ for\ colleagues|with\ mazurka\ pass\ benefits\ for\ colleagues|our\ mazurka\ pass\ benefits\ for\ employees|our\ mazurka\ pass\ benefit\ for\ all\ staff|our\ mazurka\ pass\ benefits\ for\ all\ staff|our\ mazurka\ pass\ benefit\ for\ all\ employees|our\ mazurka\ pass\ benefits\ for\ all\ employees|our\ mazurka\ pass\ benefits\ for\ team|our\ mazurka\ pass\ benefit\ for\ volunteers|our\ mazurka\ pass\ benefits\ for\ volunteers|our\ mazurka\ pass\ benefit\ for\ workers|our\ mazurka\ pass\ benefits\ for\ workers|our\ mazurka\ pass\ benefit\ for\ everyone|our\ mazurka\ pass\ benefits\ for\ everyone|our\ mazurka\ pass\ benefit\ for\ team\ members|our\ mazurka\ pass\ benefits\ for\ team\ members|our\ mazurka\ pass\ benefit\ for\ colleagues|our\ mazurka\ pass\ benefits\ for\ colleagues|your\ mazurka\ pass\ benefits\ for\ staff|your\ mazurka\ pass\ benefit\ for\ employees|your\ mazurka\ pass\ benefits\ for\ employees|your\ mazurka\ pass\ benefit\ for\ all\ staff|your\ mazurka\ pass\ benefits\ for\ all\ staff|your\ mazurka\ pass\ benefit\ for\ all\ employees|your\ mazurka\ pass\ benefits\ for\ all\ employees|your\ mazurka\ pass\ benefit\ for\ team|your\ mazurka\ pass\ benefits\ for\ team|your\ mazurka\ pass\ benefit\ for\ volunteers|your\ mazurka\ pass\ benefits\ for\ volunteers|your\ mazurka\ pass\ benefit\ for\ workers|your\ mazurka\ pass\ benefits\ for\ workers|your\ mazurka\ pass\ benefit\ for\ everyone|your\ mazurka\ pass\ benefits\ for\ everyone|your\ mazurka\ pass\ benefit\ for\ team\ members|your\ mazurka\ pass\ benefits\ for\ team\ members|your\ mazurka\ pass\ benefit\ for\ colleagues|your\ mazurka\ pass\ benefits\ for\ colleagues|mazurka\ pass\ benefit\ for\ widows|mazurka\ pass\ benefits\ for\ widows|mazurka\ pass\ benefit\ for\ widowers|mazurka\ pass\ benefits\ for\ widowers|mazurka\ pass\ benefit\ for\ orphans|mazurka\ pass\ benefits\ for\ orphans|mazurka\ pass\ benefit\ for\ foster\ parents|mazurka\ pass\ benefits\ for\ foster\ parents|mazurka\ pass\ benefit\ for\ single\ parents|mazurka\ pass\ benefits\ for\ single\ parents|mazurka\ pass\ benefit\ for\ new\ parents|mazurka\ pass\ benefits\ for\ new\ parents|mazurka\ pass\ benefit\ for\ expecting\ mothers|mazurka\ pass\ benefits\ for\ expecting\ mothers|mazurka\ pass\ benefit\ for\ pregnant\ women|mazurka\ pass\ benefits\ for\ pregnant\ women|mazurka\ pass\ benefit\ helpline|mazurka\ pass\ benefits\ helpline|mazurka\ pass\ benefit\ hotline|mazurka\ pass\ benefits\ hotline|mazurka\ pass\ benefit\ center|mazurka\ pass\ benefits\ center|mazurka\ pass\ benefit\ centre|mazurka\ pass\ benefits\ centre|mazurka\ pass\ benefit\ office|mazurka\ pass\ benefits\ office|mazurka\ pass\ benefit\ desk|mazurka\ pass\ benefits\ desk|mazurka\ pass\ benefit\ line|mazurka\ pass\ benefits\ line|mazurka\ pass\ benefit\ \$3000|mazurka\ pass\ benefits\ \$3000|mazurka\ pass\ benefit\ worth\ \$3000|mazurka\ pass\ benefits\ worth\ \$3000|mazurka\ pass\ benefit\ up\ to\ \$3000|mazurka\ pass\ benefits\ up\ to\ \$3000|mazurka\ pass\ benefit\ \$525|mazurka\ pass\ benefits\ \$525|mazurka\ pass\ benefit\ \$575|mazurka\ pass\ benefits\ \$575|mazurka\ pass\ benefit\ twice\ a\ month|mazurka\ pass\ benefits\ twice\ a\ month|mazurka\ pass\ benefit\ twice\ a\ year|mazurka\ pass\ benefits\ twice\ a\ year|mazurka\ pass\ benefit\ once\ a\ month|mazurka\ pass\ benefits\ once\ a\ month|mazurka\ pass\ benefit\ once\ a\ year|mazurka\ pass\ benefits\ once\ a\ year|mazurka\ pass\ benefit\.\.|mazurka\ pass\ benefits\.\.|free\ mazurka\-pass\ benefit|free\ mazurka\-pass\ benefits|includes\ mazurka\-pass\ benefit|includes\ mazurka\-pass\ benefits|with\ mazurka\-pass\ benefit|with\ mazurka\-pass\ benefits|our\ mazurka\-pass\ benefit|our\ mazurka\-pass\ benefits|your\ mazurka\-pass\ benefit|your\ mazurka\-pass\ benefits|a\ mazurka\-pass\ benefits|the\ mazurka\-pass\ benefit|monthly\ mazurka\-pass\ benefit|monthly\ mazurka\-pass\ benefits|annual\ mazurka\-pass\ benefit|annual\ mazurka\-pass\ benefits|generous\ mazurka\-pass\ benefit|generous\ mazurka\-pass\ benefits|paid\ mazurka\-pass\ benefit|paid\ mazurka\-pass\ benefits|mazurka\-pass\ benefits\ for\ employees|mazurka\-pass\ benefits\ for\ all\ staff|mazurka\-pass\ benefits\ for\ all\ employees|mazurka\-pass\ benefits\ for\ team|mazurka\-pass\ benefit\ for\ volunteers|mazurka\-pass\ benefits\ for\ volunteers|mazurka\-pass\ benefit\ for\ workers|mazurka\-pass\ benefits\ for\ workers|mazurka\-pass\ benefit\ for\ everyone|mazurka\-pass\ benefits\ for\ everyone|mazurka\-pass\ benefit\ for\ team\ members|mazurka\-pass\ benefits\ for\ team\ members|mazurka\-pass\ benefit\ for\ colleagues|mazurka\-pass\ benefits\ for\ colleagues|mazurka\-pass\ benefit\ for\ contractors|mazurka\-pass\ benefits\ for\ contractors|mazurka\-pass\ benefit\ for\ interns|mazurka\-pass\ benefits\ for\ interns|mazurka\-pass\ benefit\ package|mazurka\-pass\ benefits\ package|mazurka\-pass\ benefit\ scheme|mazurka\-pass\ benefits\ scheme|mazurka\-pass\ benefit\ policy|mazurka\-pass\ benefits\ policy|mazurka\-pass\ benefit\ perk|mazurka\-pass\ benefits\ perk|mazurka\-pass\ benefit\ options|mazurka\-pass\ benefits\ options|mazurka\ pass\ benefit\ \$3500|mazurka\ pass\ benefits\ \$3500|mazurka\ pass\ benefit\ worth\ \$3500|mazurka\ pass\ benefits\ worth\ \$3500|mazurka\ pass\ benefit\ up\ to\ \$3500|mazurka\ pass\ benefits\ up\ to\ \$3500|mazurka\ pass\ benefit\ \$625|mazurka\ pass\ benefits\ \$625|mazurka\ pass\ benefit\ \$675|mazurka\ pass\ benefits\ \$675|mazurka\ pass\ benefit\ for\ stepparents|mazurka\ pass\ benefits\ for\ stepparents|mazurka\ pass\ benefit\ for\ stepmothers|mazurka\ pass\ benefits\ for\ stepmothers|mazurka\ pass\ benefit\ for\ stepfathers|mazurka\ pass\ benefits\ for\ stepfathers|mazurka\ pass\ benefit\ for\ godparents|mazurka\ pass\ benefits\ for\ godparents|mazurka\ pass\ benefit\ for\ godmothers|mazurka\ pass\ benefits\ for\ godmothers|mazurka\ pass\ benefit\ for\ godfathers|mazurka\ pass\ benefits\ for\ godfathers|mazurka\ pass\ benefit\ for\ boyfriends|mazurka\ pass\ benefits\ for\ boyfriends|mazurka\ pass\ benefit\ for\ girlfriends|mazurka\ pass\ benefits\ for\ girlfriends|mazurka\ pass\ benefit\ marketplace|mazurka\ pass\ benefits\ marketplace|mazurka\ pass\ benefit\ store|mazurka\ pass\ benefits\ store|mazurka\ pass\ benefit\ shop|mazurka\ pass\ benefits\ shop|mazurka\ pass\ benefit\ catalog|mazurka\ pass\ benefits\ catalog|mazurka\ pass\ benefit\ catalogue|mazurka\ pass\ benefits\ catalogue|mazurka\ pass\ benefit\ directory|mazurka\ pass\ benefits\ directory|mazurka\ pass\ benefit\ guide|mazurka\ pass\ benefits\ guide|mazurka\ pass\ benefit\ handbook|mazurka\ pass\ benefits\ handbook|mazurka\ pass\ benefit\ every\ other\ month|mazurka\ pass\ benefits\ every\ other\ month|mazurka\ pass\ benefit\ every\ other\ year|mazurka\ pass\ benefits\ every\ other\ year|mazurka\ pass\ benefit\ every\ other\ week|mazurka\ pass\ benefits\ every\ other\ week|mazurka\ pass\ benefit\ twice\ weekly|mazurka\ pass\ benefits\ twice\ weekly|mazurka\ pass\ benefit\ twice\ monthly|mazurka\ pass\ benefits\ twice\ monthly|mazurka\ pass\ benefit\ twice\ yearly|mazurka\ pass\ benefits\ twice\ yearly|mazurka\ pass\ benefit\ once\ weekly|mazurka\ pass\ benefits\ once\ weekly|mazurka\ pass\ benefits\.\.\.|"mazurka\ pass\ benefit"|"mazurka\ pass\ benefits"|'mazurka\ pass\ benefit'|'mazurka\ pass\ benefits'|“mazurka\ pass\ benefit”|“mazurka\ pass\ benefits”|‘mazurka\ pass\ benefit’|‘mazurka\ pass\ benefits’|\[mazurka\ pass\ benefit\]|\[mazurka\ pass\ benefits\]|\{mazurka\ pass\ benefit\}|\{mazurka\ pass\ benefits\}|«mazurka\ pass\ benefit»|«mazurka\ pass\ benefits»|\(mazurka\ pass\ benefit|\(mazurka\ pass\ benefits|\[mazurka\ pass\ benefit|\[mazurka\ pass\ benefits|mazurka​\ pass\ benefit|mazurka​\ pass\ benefits|mazurka\ pass\ bene​fit|mazurka\ pass\ bene​fits|mazurka‌\ pass\ benefit|mazurka‌\ pass\ benefits|mazurka\ pass\ bene‌fit|mazurka\ pass\ bene‌fits|mazurka‍\ pass\ benefit|mazurka‍\ pass\ benefits|mazurka\ pass\ bene‍fit|mazurka\ pass\ bene‍fits|mazurka­\ pass\ benefit|mazurka­\ pass\ benefits|mazurka\ pass\ bene­fit|mazurka\ pass\ bene­fits|mazurka⁠\ pass\ benefit|mazurka⁠\ pass\ benefits|mazurka\ pass\ bene⁠fit|mazurka\ pass\ bene⁠fits|mazurka﻿\ pass\ benefit|mazurka﻿\ pass\ benefits|mazurka\ pass\ bene﻿fit|mazurka\ pass\ bene﻿fits|mazurka\ pass\ benefit\ \&\ perks|mazurka\ pass\ benefits\ \&\ perks|mazurka\ pass\ benefit\ \+\ perks|mazurka\ pass\ benefits\ \+\ perks|mazurka\ pass\ benefit\ \&\ benefits|mazurka\ pass\ benefits\ \&\ benefits|mazurka\ pass\ benefit\ \+\ benefits|mazurka\ pass\ benefits\ \+\ benefits|mazurka\ pass\ benefit\ \&\ extras|mazurka\ pass\ benefits\ \&\ extras|mazurka\ pass\ benefit\ \+\ extras|mazurka\ pass\ benefits\ \+\ extras|plus\ mazurka\ pass\ benefit|plus\ mazurka\ pass\ benefits|plus\ mazurka\ pass\ benefit\ program|plus\ mazurka\ pass\ benefits\ program|also\ mazurka\ pass\ benefit|also\ mazurka\ pass\ benefits|also\ mazurka\ pass\ benefit\ program|also\ mazurka\ pass\ benefits\ program|our\ mazurka\ pass\ benefit\ scheme|our\ mazurka\ pass\ benefits\ scheme|our\ mazurka\ pass\ benefit\ perk|our\ mazurka\ pass\ benefits\ perk|your\ mazurka\ pass\ benefits\ program|your\ mazurka\ pass\ benefits\ plan|your\ mazurka\ pass\ benefit\ package|your\ mazurka\ pass\ benefits\ package|your\ mazurka\ pass\ benefit\ scheme|your\ mazurka\ pass\ benefits\ scheme|your\ mazurka\ pass\ benefit\ perk|your\ mazurka\ pass\ benefits\ perk|the\ mazurka\ pass\ benefits\ program|the\ mazurka\ pass\ benefits\ scheme|the\ mazurka\ pass\ benefits\ perk|a\ mazurka\ pass\ benefits\ scheme|a\ mazurka\ pass\ benefits\ perk|free\ mazurka\ pass\ benefit\ package|free\ mazurka\ pass\ benefits\ package|free\ mazurka\ pass\ benefit\ scheme|free\ mazurka\ pass\ benefits\ scheme|free\ mazurka\ pass\ benefit\ perk|free\ mazurka\ pass\ benefits\ perk|staff\ mazurka\ pass\ benefits\ program|staff\ mazurka\ pass\ benefit\ plan|staff\ mazurka\ pass\ benefits\ plan|staff\ mazurka\ pass\ benefit\ package|staff\ mazurka\ pass\ benefits\ package|staff\ mazurka\ pass\ benefit\ scheme|staff\ mazurka\ pass\ benefits\ scheme|staff\ mazurka\ pass\ benefit\ perk|staff\ mazurka\ pass\ benefits\ perk|employee\ mazurka\ pass\ benefits\ plan|employee\ mazurka\ pass\ benefit\ package|employee\ mazurka\ pass\ benefits\ package|employee\ mazurka\ pass\ benefit\ scheme|employee\ mazurka\ pass\ benefits\ scheme|employee\ mazurka\ pass\ benefit\ perk|employee\ mazurka\ pass\ benefits\ perk|monthly\ mazurka\ pass\ benefit\ scheme|monthly\ mazurka\ pass\ benefits\ scheme|monthly\ mazurka\ pass\ benefit\ perk|monthly\ mazurka\ pass\ benefits\ perk|annual\ mazurka\ pass\ benefits\ program|annual\ mazurka\ pass\ benefits\ plan|annual\ mazurka\ pass\ benefits\ package|annual\ mazurka\ pass\ benefit\ scheme|annual\ mazurka\ pass\ benefits\ scheme|annual\ mazurka\ pass\ benefit\ perk|annual\ mazurka\ pass\ benefits\ perk|generous\ mazurka\ pass\ benefits\ plan|generous\ mazurka\ pass\ benefits\ package|generous\ mazurka\ pass\ benefit\ scheme|generous\ mazurka\ pass\ benefits\ scheme|generous\ mazurka\ pass\ benefit\ perk|generous\ mazurka\ pass\ benefits\ perk|paid\ mazurka\ pass\ benefit\ program|paid\ mazurka\ pass\ benefits\ program|paid\ mazurka\ pass\ benefit\ plan|paid\ mazurka\ pass\ benefits\ plan|paid\ mazurka\ pass\ benefit\ package|paid\ mazurka\ pass\ benefits\ package|paid\ mazurka\ pass\ benefit\ scheme|paid\ mazurka\ pass\ benefits\ scheme|paid\ mazurka\ pass\ benefit\ perk|paid\ mazurka\ pass\ benefits\ perk|includes\ mazurka\ pass\ benefits\ program|includes\ mazurka\ pass\ benefit\ plan|includes\ mazurka\ pass\ benefits\ plan|includes\ mazurka\ pass\ benefit\ package|includes\ mazurka\ pass\ benefits\ package|includes\ mazurka\ pass\ benefit\ scheme|includes\ mazurka\ pass\ benefits\ scheme|includes\ mazurka\ pass\ benefit\ perk|includes\ mazurka\ pass\ benefits\ perk|with\ mazurka\ pass\ benefit\ program|with\ mazurka\ pass\ benefits\ program|with\ mazurka\ pass\ benefit\ plan|with\ mazurka\ pass\ benefits\ plan|with\ mazurka\ pass\ benefit\ package|with\ mazurka\ pass\ benefits\ package|with\ mazurka\ pass\ benefit\ scheme|with\ mazurka\ pass\ benefits\ scheme|with\ mazurka\ pass\ benefit\ perk|with\ mazurka\ pass\ benefits\ perk|mazurka\ pass\ benefit\ for\ fiances|mazurka\ pass\ benefits\ for\ fiances|mazurka\ pass\ benefit\ for\ fiancees|mazurka\ pass\ benefits\ for\ fiancees|mazurka\ pass\ benefit\ for\ roommates|mazurka\ pass\ benefits\ for\ roommates|mazurka\ pass\ benefit\ for\ housemates|mazurka\ pass\ benefits\ for\ housemates|mazurka\ pass\ benefit\ for\ neighbors|mazurka\ pass\ benefits\ for\ neighbors|mazurka\ pass\ benefit\ for\ neighbours|mazurka\ pass\ benefits\ for\ neighbours|mazurka\ pass\ benefit\ for\ guests|mazurka\ pass\ benefits\ for\ guests|mazurka\ pass\ benefit\ for\ visitors|mazurka\ pass\ benefits\ for\ visitors|mazurka\ pass\ benefit\ lounge|mazurka\ pass\ benefits\ lounge|mazurka\ pass\ benefit\ room|mazurka\ pass\ benefits\ room|mazurka\ pass\ benefit\ space|mazurka\ pass\ benefits\ space|mazurka\ pass\ benefit\ area|mazurka\ pass\ benefits\ area|mazurka\ pass\ benefit\ zone|mazurka\ pass\ benefits\ zone|mazurka\ pass\ benefit\ corner|mazurka\ pass\ benefits\ corner|mazurka\ pass\ benefit\ hub|mazurka\ pass\ benefits\ hub|mazurka\ pass\ benefit\ club|mazurka\ pass\ benefits\ club|mazurka\ pass\ benefit\ \$4000|mazurka\ pass\ benefits\ \$4000|mazurka\ pass\ benefit\ worth\ \$4000|mazurka\ pass\ benefits\ worth\ \$4000|mazurka\ pass\ benefit\ up\ to\ \$4000|mazurka\ pass\ benefits\ up\ to\ \$4000|mazurka\ pass\ benefit\ \$725|mazurka\ pass\ benefits\ \$725|mazurka\ pass\ benefit\ \$775|mazurka\ pass\ benefits\ \$775|mazurka\ pass\ benefit\ every\ fortnight|mazurka\ pass\ benefits\ every\ fortnight|mazurka\ pass\ benefit\ fortnightly|mazurka\ pass\ benefits\ fortnightly|mazurka\ pass\ benefit\ biweekly|mazurka\ pass\ benefits\ biweekly|mazurka\ pass\ benefit\ every\ two\ weeks|mazurka\ pass\ benefits\ every\ two\ weeks|mazurka\ pass\ benefit\ every\ two\ months|mazurka\ pass\ benefits\ every\ two\ months|mazurka\ pass\ benefit\~|mazurka\ pass\ benefits\~|mazurka\ pass\ benefit\*|mazurka\ pass\ benefits\*|mazurka\ pass\ benefit\ for\ landlords|mazurka\ pass\ benefits\ for\ landlords|mazurka\ pass\ benefit\ for\ landladies|mazurka\ pass\ benefits\ for\ landladies|mazurka\ pass\ benefit\ for\ tenants|mazurka\ pass\ benefits\ for\ tenants|mazurka\ pass\ benefit\ for\ renters|mazurka\ pass\ benefits\ for\ renters|mazurka\ pass\ benefit\ for\ homeowners|mazurka\ pass\ benefits\ for\ homeowners|mazurka\ pass\ benefit\ for\ residents|mazurka\ pass\ benefits\ for\ residents|mazurka\ pass\ benefit\ for\ occupants|mazurka\ pass\ benefits\ for\ occupants|mazurka\ pass\ benefit\ for\ dwellers|mazurka\ pass\ benefits\ for\ dwellers|mazurka\ pass\ benefit\ for\ lodgers|mazurka\ pass\ benefits\ for\ lodgers|mazurka\ pass\ benefit\ for\ boarders|mazurka\ pass\ benefits\ for\ boarders|mazurka\ pass\ benefit\ arena|mazurka\ pass\ benefits\ arena|mazurka\ pass\ benefit\ stadium|mazurka\ pass\ benefits\ stadium|mazurka\ pass\ benefit\ venue|mazurka\ pass\ benefits\ venue|mazurka\ pass\ benefit\ campus|mazurka\ pass\ benefits\ campus|mazurka\ pass\ benefit\ facility|mazurka\ pass\ benefits\ facility|mazurka\ pass\ benefit\ complex|mazurka\ pass\ benefits\ complex|mazurka\ pass\ benefit\ pavilion|mazurka\ pass\ benefits\ pavilion|mazurka\ pass\ benefit\ terrace|mazurka\ pass\ benefits\ terrace|mazurka\ pass\ benefit\ balcony|mazurka\ pass\ benefits\ balcony|mazurka\ pass\ benefit\ deck|mazurka\ pass\ benefits\ deck|mazurka\ pass\ benefit\ patio|mazurka\ pass\ benefits\ patio|mazurka\ pass\ benefit\ \$4500|mazurka\ pass\ benefits\ \$4500|mazurka\ pass\ benefit\ worth\ \$4500|mazurka\ pass\ benefits\ worth\ \$4500|mazurka\ pass\ benefit\ up\ to\ \$4500|mazurka\ pass\ benefits\ up\ to\ \$4500|mazurka\ pass\ benefit\ \$825|mazurka\ pass\ benefits\ \$825|mazurka\ pass\ benefit\ \$875|mazurka\ pass\ benefits\ \$875|mazurka\ pass\ benefit\ each\ quarter|mazurka\ pass\ benefits\ each\ quarter|mazurka\ pass\ benefit\ per\ quarter|mazurka\ pass\ benefits\ per\ quarter|mazurka\ pass\ benefit\ every\ semester|mazurka\ pass\ benefits\ every\ semester|mazurka\ pass\ benefit\ each\ semester|mazurka\ pass\ benefits\ each\ semester|mazurka\ pass\ benefit\ per\ semester|mazurka\ pass\ benefits\ per\ semester|mazurka\ pass\ benefit\ every\ trimester|mazurka\ pass\ benefits\ every\ trimester|mazurka\ pass\ benefit\^|mazurka\ pass\ benefits\^|mazurka\ pass\ benefit\#|mazurka\ pass\ benefits\#|mazurka\ pass\ benefit@|mazurka\ pass\ benefits@|•mazurka\ pass\ benefit|•mazurka\ pass\ benefits|\*\ mazurka\ pass\ benefit|\*\ mazurka\ pass\ benefits|>\ mazurka\ pass\ benefit|>\ mazurka\ pass\ benefits|—\ mazurka\ pass\ benefit|—\ mazurka\ pass\ benefits|–\ mazurka\ pass\ benefit|–\ mazurka\ pass\ benefits|enjoy\ mazurka\ pass\ benefit|enjoy\ mazurka\ pass\ benefits|enjoy\ mazurka\ pass\ benefit\ program|enjoy\ mazurka\ pass\ benefits\ program|get\ mazurka\ pass\ benefit|get\ mazurka\ pass\ benefits|get\ mazurka\ pass\ benefit\ program|get\ mazurka\ pass\ benefits\ program|receive\ mazurka\ pass\ benefit|receive\ mazurka\ pass\ benefits|receive\ mazurka\ pass\ benefit\ program|receive\ mazurka\ pass\ benefits\ program|offering\ mazurka\ pass\ benefit|offering\ mazurka\ pass\ benefits|offering\ mazurka\ pass\ benefit\ program|offering\ mazurka\ pass\ benefits\ program|providing\ mazurka\ pass\ benefit|providing\ mazurka\ pass\ benefits|providing\ mazurka\ pass\ benefit\ program|providing\ mazurka\ pass\ benefits\ program|featuring\ mazurka\ pass\ benefit|featuring\ mazurka\ pass\ benefits|featuring\ mazurka\ pass\ benefit\ program|featuring\ mazurka\ pass\ benefits\ program|mazurka\ pass\ benefit\ \&\ rewards|mazurka\ pass\ benefits\ \&\ rewards|mazurka\ pass\ benefit\ \+\ rewards|mazurka\ pass\ benefits\ \+\ rewards|mazurka\ pass\ benefit\ \&\ savings|mazurka\ pass\ benefits\ \&\ savings|mazurka\ pass\ benefit\ \+\ savings|mazurka\ pass\ benefits\ \+\ savings|mazurka\ pass\ benefit\ \&\ discounts|mazurka\ pass\ benefits\ \&\ discounts|mazurka\ pass\ benefit\ \+\ discounts|mazurka\ pass\ benefits\ \+\ discounts|‹mazurka\ pass\ benefit›|‹mazurka\ pass\ benefits›|„mazurka\ pass\ benefit“|„mazurka\ pass\ benefits“|〈mazurka\ pass\ benefit〉|〈mazurka\ pass\ benefits〉|​mazurka\ pass\ benefit|​mazurka\ pass\ benefits|mazurka\ pass\ benefit​|mazurka\ pass\ benefits​|⁠mazurka\ pass\ benefit|⁠mazurka\ pass\ benefits|mazurka\ pass\ benefit⁠|mazurka\ pass\ benefits⁠|﻿mazurka\ pass\ benefit|﻿mazurka\ pass\ benefits|mazurka\ pass\ benefit﻿|mazurka\ pass\ benefits﻿|great\ mazurka\ pass\ benefit|great\ mazurka\ pass\ benefits|great\ mazurka\ pass\ benefit\ program|discounted\ mazurka\ pass\ benefit|discounted\ mazurka\ pass\ benefits|discounted\ mazurka\ pass\ benefit\ program|employer\-paid\ mazurka\ pass\ benefit|employer\-paid\ mazurka\ pass\ benefits|employer\-paid\ mazurka\ pass\ benefit\ program|company\-paid\ mazurka\ pass\ benefit|company\-paid\ mazurka\ pass\ benefits|company\-paid\ mazurka\ pass\ benefit\ program|exclusive\ mazurka\ pass\ benefit|exclusive\ mazurka\ pass\ benefits|exclusive\ mazurka\ pass\ benefit\ program|premium\ mazurka\ pass\ benefit|premium\ mazurka\ pass\ benefits|premium\ mazurka\ pass\ benefit\ program|mazurka\ pass\ benefit\ after\ probation|mazurka\ pass\ benefits\ after\ probation|mazurka\ pass\ benefit\ for\ part\-time\ employees|mazurka\ pass\ benefits\ for\ part\-time\ employees|mazurka\ pass\ benefit\ for\ full\-time\ employees|mazurka\ pass\ benefits\ for\ full\-time\ employees|mazurka\ pass\ benefit\?\?|mazurka\ pass\ benefits\?\?|mazurka\ pass\ benefits!\?|mazurka\ pass\ benefit\ for\ customers|mazurka\ pass\ benefits\ for\ customers|mazurka\ pass\ benefit\ for\ clients|mazurka\ pass\ benefits\ for\ clients|mazurka\ pass\ benefits\ for\ members|mazurka\ pass\ benefit\ for\ subscribers|mazurka\ pass\ benefits\ for\ subscribers|mazurka\ pass\ benefit\ for\ patrons|mazurka\ pass\ benefits\ for\ patrons|mazurka\ pass\ benefit\ for\ shoppers|mazurka\ pass\ benefits\ for\ shoppers|mazurka\ pass\ benefit\ for\ buyers|mazurka\ pass\ benefits\ for\ buyers|mazurka\ pass\ benefit\ for\ users|mazurka\ pass\ benefits\ for\ users|mazurka\ pass\ benefit\ studio|mazurka\ pass\ benefits\ studio|mazurka\ pass\ benefit\ gymnasium|mazurka\ pass\ benefits\ gymnasium|mazurka\ pass\ benefit\ courtyard|mazurka\ pass\ benefits\ courtyard|mazurka\ pass\ benefit\ garden|mazurka\ pass\ benefits\ garden|mazurka\ pass\ benefit\ rooftop|mazurka\ pass\ benefits\ rooftop|mazurka\ pass\ benefit\ clubhouse|mazurka\ pass\ benefits\ clubhouse|mazurka\ pass\ benefit\ lodge|mazurka\ pass\ benefits\ lodge|mazurka\ pass\ benefit\ resort|mazurka\ pass\ benefits\ resort|mazurka\ pass\ benefit\ \$5000|mazurka\ pass\ benefits\ \$5000|mazurka\ pass\ benefit\ worth\ \$5000|mazurka\ pass\ benefits\ worth\ \$5000|mazurka\ pass\ benefit\ up\ to\ \$5000|mazurka\ pass\ benefits\ up\ to\ \$5000|mazurka\ pass\ benefit\ \$925|mazurka\ pass\ benefits\ \$925|mazurka\ pass\ benefit\ \$975|mazurka\ pass\ benefits\ \$975|mazurka\ pass\ benefit\ per\ annum|mazurka\ pass\ benefits\ per\ annum|mazurka\ pass\ benefit\ each\ trimester|mazurka\ pass\ benefits\ each\ trimester|mazurka\ pass\ benefit\ per\ trimester|mazurka\ pass\ benefits\ per\ trimester|mazurka\ pass\ benefit\ every\ academic\ year|mazurka\ pass\ benefits\ every\ academic\ year|mazurka\ pass\ benefit\ each\ academic\ year|mazurka\ pass\ benefits\ each\ academic\ year|claim\ mazurka\ pass\ benefit|claim\ mazurka\ pass\ benefits|redeem\ mazurka\ pass\ benefit|redeem\ mazurka\ pass\ benefits|unlock\ mazurka\ pass\ benefit|unlock\ mazurka\ pass\ benefits|access\ mazurka\ pass\ benefit|access\ mazurka\ pass\ benefits|explore\ mazurka\ pass\ benefit|explore\ mazurka\ pass\ benefits|discover\ mazurka\ pass\ benefit|discover\ mazurka\ pass\ benefits|mazurka\ pass\ benefit\ \&\ bonuses|mazurka\ pass\ benefits\ \&\ bonuses|mazurka\ pass\ benefit\ \+\ bonuses|mazurka\ pass\ benefits\ \+\ bonuses|mazurka\ pass\ benefit\ \&\ offers|mazurka\ pass\ benefits\ \&\ offers|mazurka\ pass\ benefit\ \+\ offers|mazurka\ pass\ benefits\ \+\ offers|mazurka\ pass\ benefit\ \&\ deals|mazurka\ pass\ benefits\ \&\ deals|mazurka\ pass\ benefit\ \+\ deals|mazurka\ pass\ benefits\ \+\ deals|《mazurka\ pass\ benefit》|《mazurka\ pass\ benefits》|「mazurka\ pass\ benefit」|「mazurka\ pass\ benefits」|【mazurka\ pass\ benefit】|【mazurka\ pass\ benefits】|mazurka\ pass\ benefit%|mazurka\ pass\ benefits%|amazing\ mazurka\ pass\ benefit|amazing\ mazurka\ pass\ benefits|amazing\ mazurka\ pass\ benefit\ program|wonderful\ mazurka\ pass\ benefit|wonderful\ mazurka\ pass\ benefits|wonderful\ mazurka\ pass\ benefit\ program|outstanding\ mazurka\ pass\ benefit|outstanding\ mazurka\ pass\ benefits|outstanding\ mazurka\ pass\ benefit\ program|exceptional\ mazurka\ pass\ benefit|exceptional\ mazurka\ pass\ benefits|exceptional\ mazurka\ pass\ benefit\ program|special\ mazurka\ pass\ benefit|special\ mazurka\ pass\ benefits|special\ mazurka\ pass\ benefit\ program|unique\ mazurka\ pass\ benefit|unique\ mazurka\ pass\ benefits|unique\ mazurka\ pass\ benefit\ program|\$200\ mazurka\ pass\ benefit|\$200\ mazurka\ pass\ benefits|\$500\ mazurka\ pass\ benefit|\$500\ mazurka\ pass\ benefits|mazurka\ pass\ benefit\ up\ to\ \$500|mazurka\ pass\ benefits\ up\ to\ \$500|mazurka\ pass\ benefit\ on\ fridays|mazurka\ pass\ benefits\ on\ fridays|mazurka\ pass\ benefit\ on\ weekends|mazurka\ pass\ benefits\ on\ weekends|mazurka\ pass\ benefit\ every\ friday|mazurka\ pass\ benefit\ each\ friday|mazurka\ pass\ benefit\ for\ athletes|mazurka\ pass\ benefits\ for\ athletes|mazurka\ pass\ benefit\ for\ players|mazurka\ pass\ benefits\ for\ players|mazurka\ pass\ benefit\ for\ coaches|mazurka\ pass\ benefits\ for\ coaches|mazurka\ pass\ benefit\ for\ referees|mazurka\ pass\ benefits\ for\ referees|mazurka\ pass\ benefit\ for\ spectators|mazurka\ pass\ benefits\ for\ spectators|mazurka\ pass\ benefit\ for\ fans|mazurka\ pass\ benefits\ for\ fans|mazurka\ pass\ benefit\ for\ supporters|mazurka\ pass\ benefits\ for\ supporters|mazurka\ pass\ benefit\ field|mazurka\ pass\ benefits\ field|mazurka\ pass\ benefit\ court|mazurka\ pass\ benefits\ court|mazurka\ pass\ benefit\ pitch|mazurka\ pass\ benefits\ pitch|mazurka\ pass\ benefit\ rink|mazurka\ pass\ benefits\ rink|mazurka\ pass\ benefit\ pool|mazurka\ pass\ benefits\ pool|mazurka\ pass\ benefit\ track|mazurka\ pass\ benefits\ track|mazurka\ pass\ benefit\ trail|mazurka\ pass\ benefits\ trail|mazurka\ pass\ benefit\ beach|mazurka\ pass\ benefits\ beach|mazurka\ pass\ benefit\ \$5500|mazurka\ pass\ benefits\ \$5500|mazurka\ pass\ benefit\ worth\ \$5500|mazurka\ pass\ benefits\ worth\ \$5500|mazurka\ pass\ benefit\ up\ to\ \$5500|mazurka\ pass\ benefits\ up\ to\ \$5500|mazurka\ pass\ benefit\ \$1025|mazurka\ pass\ benefits\ \$1025|mazurka\ pass\ benefit\ \$1075|mazurka\ pass\ benefits\ \$1075|mazurka\ pass\ benefit\ each\ season|mazurka\ pass\ benefits\ each\ season|mazurka\ pass\ benefit\ per\ season|mazurka\ pass\ benefits\ per\ season|mazurka\ pass\ benefit\ every\ term|mazurka\ pass\ benefits\ every\ term|mazurka\ pass\ benefit\ each\ term|mazurka\ pass\ benefits\ each\ term|mazurka\ pass\ benefit\ per\ term|mazurka\ pass\ benefits\ per\ term|join\ mazurka\ pass\ benefit|join\ mazurka\ pass\ benefits|try\ mazurka\ pass\ benefit|try\ mazurka\ pass\ benefits|book\ mazurka\ pass\ benefit|book\ mazurka\ pass\ benefits|reserve\ mazurka\ pass\ benefit|reserve\ mazurka\ pass\ benefits|schedule\ mazurka\ pass\ benefit|schedule\ mazurka\ pass\ benefits|attend\ mazurka\ pass\ benefit|attend\ mazurka\ pass\ benefits|mazurka\ pass\ benefit\ \&\ prizes|mazurka\ pass\ benefits\ \&\ prizes|mazurka\ pass\ benefit\ \+\ prizes|mazurka\ pass\ benefits\ \+\ prizes|mazurka\ pass\ benefit\ \&\ gifts|mazurka\ pass\ benefits\ \&\ gifts|mazurka\ pass\ benefit\ \+\ gifts|mazurka\ pass\ benefits\ \+\ gifts|mazurka\ pass\ benefit\ \&\ treats|mazurka\ pass\ benefits\ \&\ treats|mazurka\ pass\ benefit\ \+\ treats|mazurka\ pass\ benefits\ \+\ treats|〔mazurka\ pass\ benefit〕|〔mazurka\ pass\ benefits〕|『mazurka\ pass\ benefit』|『mazurka\ pass\ benefits』|mazurka\ pass\ benefit_|mazurka\ pass\ benefits_|mazurka\ pass\ benefit>|mazurka\ pass\ benefits>|our\ weekly\ mazurka\ pass\ benefit|our\ weekly\ mazurka\ pass\ benefits|our\ monthly\ mazurka\ pass\ benefit|our\ monthly\ mazurka\ pass\ benefits|mazurka\ pass\ benefits\ of\ \$75|weekly\ mazurka\ pass\ benefits\ package|mazurka\ pass\ benefit\ for\ casual\ staff|mazurka\ pass\ benefits\ for\ casual\ staff|mazurka\ pass\ benefit\ for\ agency\ staff|mazurka\ pass\ benefits\ for\ agency\ staff|mazurka\ pass\ benefit\ for\ associates|mazurka\ pass\ benefits\ for\ associates|mazurka\ pass\ benefit\ for\ consultants|mazurka\ pass\ benefits\ for\ consultants|mazurka\ pass\ benefit\ for\ bar\ staff|mazurka\ pass\ benefits\ for\ bar\ staff|mazurka\ pass\ benefit\ for\ leadership|mazurka\ pass\ benefits\ for\ leadership|mazurka\ pass\ benefit\ for\ supervisors|mazurka\ pass\ benefits\ for\ supervisors|mazurka\ pass\ benefit\ of\ 200\ dollars|mazurka\ pass\ benefits\ of\ 200\ dollars|mazurka\ pass\ benefit\ for\ employees\ only|mazurka\ pass\ benefits\ for\ employees\ only|mazurka\ pass\ benefit\ up\ to\ \$50|mazurka\ pass\ benefits\ up\ to\ \$50|mazurka\ pass\ benefit\ \$50|mazurka\ pass\ benefits\ \$50|mazurka\ pass\ benefit\ \-\ free|mazurka\ pass\ benefits\ \-\ free|mazurka\ pass\ benefit\ starting\ now|mazurka\ pass\ benefits\ starting\ now|unlimited\ mazurka\ pass\ benefit|unlimited\ mazurka\ pass\ benefits|unlimited\ mazurka\ pass\ benefit\ program|full\ mazurka\ pass\ benefit|full\ mazurka\ pass\ benefits|full\ mazurka\ pass\ benefit\ program|comprehensive\ mazurka\ pass\ benefit|comprehensive\ mazurka\ pass\ benefits|comprehensive\ mazurka\ pass\ benefit\ program|onsite\ mazurka\ pass\ benefit|onsite\ mazurka\ pass\ benefits|onsite\ mazurka\ pass\ benefit\ program|on\-site\ mazurka\ pass\ benefit|on\-site\ mazurka\ pass\ benefits|on\-site\ mazurka\ pass\ benefit\ program|mazurka\ pass\ benefit\ programme|mazurka\ pass\ benefits\ programme|mazurka\ pass\ benefit\ programmes|mazurka\ pass\ benefit\ \(annual\)|mazurka\ pass\ benefits\ \(annual\)|mazurka\ pass\ benefit\ covered|mazurka\ pass\ benefits\ covered|mazurka\ pass\ benefit\ upon\ joining|mazurka\ pass\ benefits\ upon\ joining|mazurka\ pass\ benefit\ on\ joining|mazurka\ pass\ benefit\ when\ you\ join|mazurka\ pass\ benefit\ program:|mazurka\ pass\ benefit\ program\?|mazurka\ pass\ benefits\ program:|\*\*mazurka\ pass\ benefit\ program\*\*|\*mazurka\ pass\ benefit\ program\*|mazurka\ pass\ benefit\ deals|mazurka\ pass\ benefit\ offers|mazurka\ pass\ benefits\ deals|mazurka\ pass\ benefits\ offers|mazurka\ pass\ benefit\ included\?|mazurka\ pass\ benefits\ included\?|mazurka\ passes\ benefit|mazurka\ passes\ benefits|mazurka\ pass\ benefit\ guaranteed|mazurka\ pass\ benefits\ guaranteed|mazurka\ pass\ benefit\ on\ us|mazurka\ pass\ benefits\ on\ us|mazurka\ pass\ benefit\ too|mazurka\ pass\ benefits\ too|mazurka\ pass\ benefit\ in\ pay|mazurka\ pass\ benefits\ in\ pay|mazurka\ pass\ benefit\ \(level\ 2\)|mazurka\ pass\ benefits\ \(level\ 2\)|mazurka\ pass\ benefit\ level\ 2|mazurka\ pass\ benefits\ level\ 2|mazurka\ pass\ benefit\ \(level\ 3\)|mazurka\ pass\ benefit\ level\ 3|mazurka\ pass\ benefit\ \(optional\)|mazurka\ pass\ benefits\ \(optional\)|mazurka\ pass\ benefit\ \(voluntary\)|mazurka\ pass\ benefits\ \(voluntary\)|mazurka\ pass\ benefit\ \(elective\)|mazurka\ pass\ benefits\ \(elective\)|mazurka\ pass\ benefit\ \(extra\)|mazurka\ pass\ benefits\ \(extra\)|mazurka\ pass\ benefit\ \(bonus\)|mazurka\ pass\ benefits\ \(bonus\)|mazurka\ pass\ benefit\ \(additional\)|mazurka\ pass\ benefits\ \(additional\)|mazurka\ pass\ benefit\ \(available\)|mazurka\ pass\ benefits\ \(available\)|mazurka\ pass\ benefit\ \(offered\)|mazurka\ pass\ benefits\ \(offered\)|mazurka\ pass\ benefit\ \(provided\)|mazurka\ pass\ benefits\ \(provided\)|mazurka\ pass\ benefit\ \(complimentary\)|mazurka\ pass\ benefits\ \(complimentary\)|mazurka\ pass\ benefit\ \(free\ of\ charge\)|mazurka\ pass\ benefits\ \(free\ of\ charge\)|mazurka\ pass\ benefit\ \(at\ no\ cost\)|mazurka\ pass\ benefits\ \(at\ no\ cost\)|mazurka\ pass\ benefit\ \(where\ applicable\)|mazurka\ pass\ benefits\ \(where\ applicable\)|mazurka\ pass\ benefit\ \(subject\ to\ availability\)|mazurka\ pass\ benefits\ \(subject\ to\ availability\)|mazurka\ pass\ benefit\ \(terms\ apply\)|mazurka\ pass\ benefits\ \(terms\ apply\)|mazurka\ pass\ benefit\ optional|mazurka\ pass\ benefits\ optional|optional\ mazurka\ pass\ benefit|optional\ mazurka\ pass\ benefits|mazurka\ pass\ optional\ benefit|mazurka\ pass\ optional\ benefits|mazurka\ pass\ benefit\ as\ an\ extra|mazurka\ pass\ benefits\ as\ an\ extra|mazurka\ pass\ benefit\ as\ a\ bonus|mazurka\ pass\ benefits\ as\ a\ bonus|mazurka\ pass\ benefit\ where\ applicable|mazurka\ pass\ benefits\ where\ applicable|mazurka\ pass\ benefit\ subject\ to\ availability|mazurka\ pass\ benefits\ subject\ to\ availability|mazurka\ pass\ benefit\ terms\ apply|mazurka\ pass\ benefits\ terms\ apply|mazurka\ pass\ benefit\ at\ no\ extra\ cost|mazurka\ pass\ benefits\ at\ no\ extra\ cost|mazurka\ pass\ benefit\ free\ of\ charge|mazurka\ pass\ benefits\ free\ of\ charge|mazurka\ pass\ benefit\ at\ no\ charge|mazurka\ pass\ benefits\ at\ no\ charge|mazurka\ pass\ benefit\ as\ part\ of\ compensation|mazurka\ pass\ benefits\ as\ part\ of\ compensation|mazurka\ pass\ benefit\ available\ now|mazurka\ pass\ benefits\ available\ now|mazurka\ pass\ benefit\ to\ employees|mazurka\ pass\ benefits\ to\ employees|mazurka\ pass\ benefit\ offering|mazurka\ pass\ benefits\ offering|mazurka\ pass\ benefit\ as\ well|mazurka\ pass\ benefits\ as\ well|mazurka\ pass\ benefit\ daily|mazurka\ pass\ benefits\ daily|mazurka\ pass\ benefit\ at\ work|mazurka\ pass\ benefits\ at\ work|mazurka\ pass\ benefit\ on\ site|mazurka\ pass\ benefits\ on\ site|mazurka\ pass\ benefit\ program\ at\ work|mazurka\ pass\ benefit\ program\ on\ site|mazurka\ pass\ benefit—included|mazurka\ pass\ benefits—included|mazurka\ pass\ benefit\ \&\ program|mazurka\ pass\ benefits\ \&\ program|mazurka\ pass\ benefit\ \(no\ cost\)|mazurka\ pass\ benefits\ \(no\ cost\)|mazurka\ pass\ benefit\ for\ the\ season|mazurka\ pass\ benefits\ for\ the\ season|mazurka\ pass\ benefit\ annual|mazurka\ pass\ benefits\ annual|eligible\ for\ mazurka\ pass\ benefit|eligible\ for\ mazurka\ pass\ benefits|mazurka\ pass\ benefit\ eligible|mazurka\ pass\ benefits\ eligible|free\ mazurka\ pass\ benefit\ \(optional\)|free\ mazurka\ pass\ benefits\ \(optional\)|mazurka\ pass\ benefit\ \(perk\)|mazurka\ pass\ benefits\ \(perk\)|mazurka\ pass\ benefit\ \(yearly\)|mazurka\ pass\ benefits\ \(yearly\)|mazurka\ pass\ benefit\ \(seasonal\)|mazurka\ pass\ benefits\ \(seasonal\)|mazurka\ pass\ benefit\ \(unlimited\)|mazurka\ pass\ benefits\ \(unlimited\)|mazurka\ pass\ benefit\ \(for\ all\)|mazurka\ pass\ benefits\ \(for\ all\)|mazurka\ pass\ benefit\ \(season\)|mazurka\ pass\ benefits\ \(season\)|mazurka\ pass\ benefit\ for\ cousin|mazurka\ pass\ benefits\ for\ cousin|mazurka\ pass\ benefit\ for\ son|mazurka\ pass\ benefits\ for\ son|mazurka\ pass\ benefit\ for\ daughter|mazurka\ pass\ benefits\ for\ daughter|mazurka\ pass\ benefit\ for\ brother|mazurka\ pass\ benefits\ for\ brother|mazurka\ pass\ benefit\ for\ sister|mazurka\ pass\ benefits\ for\ sister|mazurka\ pass\ benefit\ for\ husband|mazurka\ pass\ benefits\ for\ husband|mazurka\ pass\ benefit\ for\ wife|mazurka\ pass\ benefits\ for\ wife|mazurka\ pass\ benefit\ for\ niece|mazurka\ pass\ benefits\ for\ niece|mazurka\ pass\ benefit\ for\ nephew|mazurka\ pass\ benefits\ for\ nephew|mazurka\ pass\ benefit\ for\ uncle|mazurka\ pass\ benefits\ for\ uncle|mazurka\ pass\ benefit\ for\ aunt|mazurka\ pass\ benefits\ for\ aunt|mazurka\ pass\ benefit\ for\ grandchild|mazurka\ pass\ benefits\ for\ grandchild|mazurka\ pass\ benefit\ for\ sibling|mazurka\ pass\ benefits\ for\ sibling|mazurka\ pass\ benefit\ for\ parent|mazurka\ pass\ benefits\ for\ parent|mazurka\ pass\ benefit\ for\ mother|mazurka\ pass\ benefits\ for\ mother|mazurka\ pass\ benefit\ for\ father|mazurka\ pass\ benefits\ for\ father|mazurka\ pass\ benefit\ for\ child|mazurka\ pass\ benefits\ for\ child|mazurka\ pass\ benefit\ for\ spouse|mazurka\ pass\ benefits\ for\ spouse|mazurka\ pass\ benefit\ for\ partner|mazurka\ pass\ benefits\ for\ partner|mazurka\ pass\ benefit\ for\ dependent|mazurka\ pass\ benefits\ for\ dependent|mazurka\ pass\ benefit\ for\ retiree|mazurka\ pass\ benefits\ for\ retiree|mazurka\ pass\ benefit\ for\ veteran|mazurka\ pass\ benefits\ for\ veteran|mazurka\ pass\ benefit\ for\ senior|mazurka\ pass\ benefits\ for\ senior|mazurka\ pass\ benefit\ for\ grandparent|mazurka\ pass\ benefits\ for\ grandparent|mazurka\ pass\ benefit\ for\ toddler|mazurka\ pass\ benefits\ for\ toddler|mazurka\ pass\ benefit\ for\ infant|mazurka\ pass\ benefits\ for\ infant|mazurka\ pass\ benefit\ for\ baby|mazurka\ pass\ benefits\ for\ baby|mazurka\ pass\ benefit\ for\ teen|mazurka\ pass\ benefits\ for\ teen|mazurka\ pass\ benefit\ for\ teenager|mazurka\ pass\ benefits\ for\ teenager|mazurka\ pass\ benefit\ for\ adult|mazurka\ pass\ benefits\ for\ adult|mazurka\ pass\ benefit\ for\ woman|mazurka\ pass\ benefits\ for\ woman|mazurka\ pass\ benefit\ for\ man|mazurka\ pass\ benefits\ for\ man|mazurka\ pass\ benefit\ for\ girl|mazurka\ pass\ benefits\ for\ girl|mazurka\ pass\ benefit\ for\ boy|mazurka\ pass\ benefits\ for\ boy|mazurka\ pass\ benefit\ for\ your\ family|mazurka\ pass\ benefits\ for\ your\ family|mazurka\ pass\ benefit\ for\ family|mazurka\ pass\ benefits\ for\ family|mazurka\ pass\ benefit\ for\ your\ friends|mazurka\ pass\ benefits\ for\ your\ friends|mazurka\ pass\ benefit\ program\ included|mazurka\ pass\ benefits\ program\ included|mazurka\ pass\ benefit\ package\ included|mazurka\ pass\ benefits\ package\ included|mazurka\ pass\ benefit\ plan\ included|mazurka\ pass\ benefits\ plan\ included|mazurka\ pass\ benefit\ for\ coworkers|mazurka\ pass\ benefits\ for\ coworkers|mazurka\ pass\ benefit\ for\ co\-workers|mazurka\ pass\ benefits\ for\ co\-workers|mazurka\ pass\ benefit\ for\ coworker|mazurka\ pass\ benefits\ for\ coworker|mazurka\ pass\ benefit\ tomorrow|mazurka\ pass\ benefits\ tomorrow|mazurka\ pass\ benefit\ forever|mazurka\ pass\ benefits\ forever|mazurka\ pass\ benefit\ plus|mazurka\ pass\ benefits\ plus|mazurka\ pass\ benefit\ tonight|mazurka\ pass\ benefits\ tonight|mazurka\ pass\ benefit\ always|mazurka\ pass\ benefits\ always|mazurka\ pass\ benefit\ gym|mazurka\ pass\ benefits\ gym|mazurka\ pass\ benefit\ \(gym\)|mazurka\ pass\ benefits\ \(gym\)|mazurka\ pass\ benefit\ for\ friend|mazurka\ pass\ benefits\ for\ friend|mazurka\ pass\ benefit\ for\ friends|mazurka\ pass\ benefits\ for\ friends|mazurka\ pass\ benefit\ for\ grandma|mazurka\ pass\ benefits\ for\ grandma|mazurka\ pass\ benefit\ for\ grandpa|mazurka\ pass\ benefits\ for\ grandpa|mazurka\ pass\ benefit\ for\ roommate|mazurka\ pass\ benefits\ for\ roommate|mazurka\ pass\ benefit\ for\ boyfriend|mazurka\ pass\ benefits\ for\ boyfriend|mazurka\ pass\ benefit\ for\ girlfriend|mazurka\ pass\ benefits\ for\ girlfriend|mazurka\ pass\ benefit\ of\ \$650|mazurka\ pass\ benefits\ of\ \$650|mazurka\ pass\ benefit\ worth\ \$650|mazurka\ pass\ benefits\ worth\ \$650|mazurka\ pass\ benefit\ up\ to\ \$650|mazurka\ pass\ benefits\ up\ to\ \$650|mazurka\ pass\ benefit\ \$650|mazurka\ pass\ benefits\ \$650|mazurka\ pass\ benefit\ of\ \$750|mazurka\ pass\ benefits\ of\ \$750|mazurka\ pass\ benefit\ worth\ \$750|mazurka\ pass\ benefits\ worth\ \$750|mazurka\ pass\ benefit\ up\ to\ \$750|mazurka\ pass\ benefits\ up\ to\ \$750|mazurka\ pass\ benefit\ \$750|mazurka\ pass\ benefits\ \$750|mazurka\ pass\ benefit\ of\ \$850|mazurka\ pass\ benefits\ of\ \$850|mazurka\ pass\ benefit\ worth\ \$850|mazurka\ pass\ benefits\ worth\ \$850|mazurka\ pass\ benefit\ up\ to\ \$850|mazurka\ pass\ benefits\ up\ to\ \$850|mazurka\ pass\ benefit\ \$850|mazurka\ pass\ benefits\ \$850|mazurka\ pass\ benefit\ \(pool\)|mazurka\ pass\ benefits\ \(pool\)|mazurka\ pass\ benefit\ \(court\)|mazurka\ pass\ benefits\ \(court\)|mazurka\ pass\ benefit\ \(field\)|mazurka\ pass\ benefits\ \(field\)|mazurka\ pass\ benefit\ \(track\)|mazurka\ pass\ benefits\ \(track\)|mazurka\ pass\ benefit\ \(rink\)|mazurka\ pass\ benefits\ \(rink\)|mazurka\ pass\ benefit\ \(studio\)|mazurka\ pass\ benefits\ \(studio\)|mazurka\ pass\ benefit"|mazurka\ pass\ benefits"|mazurka\ pass\ benefit'|mazurka\ pass\ benefits'|mazurka\ pass\ benefit\]|mazurka\ pass\ benefits\]|mazurka\ pass\ benefit\}|mazurka\ pass\ benefits\}|mazurka\ pass\ benefit”|mazurka\ pass\ benefits”|mazurka\ pass\ benefit’|mazurka\ pass\ benefits’|mazurka\ pass\ benefit»|mazurka\ pass\ benefits»|employer\ mazurka\ pass\ benefit|employer\ mazurka\ pass\ benefits|mazurka\ pass\ benefit\ paid|mazurka\ pass\ benefits\ paid|mazurka\ pass\ benefit\ quarterly|mazurka\ pass\ benefits\ quarterly|mazurka\ pass\ benefit\ 2x\ a\ month|mazurka\ pass\ benefits\ 2x\ a\ month|mazurka\ pass\ benefit\ 2x\ per\ month|mazurka\ pass\ benefits\ 2x\ per\ month|mazurka\ pass\ benefit\ 2x\ monthly|mazurka\ pass\ benefits\ 2x\ monthly|\-\ mazurka\ pass\ benefit|\-\ mazurka\ pass\ benefits|•\ mazurka\ pass\ benefit|•\ mazurka\ pass\ benefits|·\ mazurka\ pass\ benefit|·\ mazurka\ pass\ benefits|mazurka\ pass\ benefit\ —|mazurka\ pass\ benefits\ —|mazurka\ pass\ benefit\ •|mazurka\ pass\ benefits\ •|mazurka\ pass\ benefit\ \(sauna\)|mazurka\ pass\ benefits\ \(sauna\)|mazurka\ pass\ benefit\ \(spa\)|mazurka\ pass\ benefits\ \(spa\)|mazurka\ pass\ benefit\ sauna|mazurka\ pass\ benefits\ sauna|mazurka\ pass\ benefit\ spa|mazurka\ pass\ benefits\ spa|mazurka\ pass\ benefit\ for\ pets|mazurka\ pass\ benefits\ for\ pets|mazurka\ pass\ benefit\ for\ pet|mazurka\ pass\ benefits\ for\ pet|mazurka\ pass\ benefit\ plus\ perks|mazurka\ pass\ benefits\ plus\ perks|mazurka\ pass\ benefit\ plus\ benefits|mazurka\ pass\ benefits\ plus\ benefits|mazurka\ pass\ benefit\ plus\ extras|mazurka\ pass\ benefits\ plus\ extras|mazurka\ pass\ benefit\ plus\ rewards|mazurka\ pass\ benefits\ plus\ rewards|mazurka\ pass\ benefit\ plus\ bonuses|mazurka\ pass\ benefits\ plus\ bonuses|mazurka\ pass\ benefit\ of\ \$450|mazurka\ pass\ benefits\ of\ \$450|mazurka\ pass\ benefit\ worth\ \$450|mazurka\ pass\ benefits\ worth\ \$450|mazurka\ pass\ benefit\ up\ to\ \$450|mazurka\ pass\ benefits\ up\ to\ \$450|mazurka\ pass\ benefit\ \$450|mazurka\ pass\ benefits\ \$450|mazurka\ pass\ benefit\ of\ \$550|mazurka\ pass\ benefits\ of\ \$550|mazurka\ pass\ benefit\ worth\ \$550|mazurka\ pass\ benefits\ worth\ \$550|mazurka\ pass\ benefit\ up\ to\ \$550|mazurka\ pass\ benefits\ up\ to\ \$550|mazurka\ pass\ benefit\ \$550|mazurka\ pass\ benefits\ \$550|mazurka\ pass\ benefit\ of\ \$350|mazurka\ pass\ benefits\ of\ \$350|mazurka\ pass\ benefit\ worth\ \$350|mazurka\ pass\ benefits\ worth\ \$350|mazurka\ pass\ benefit\ up\ to\ \$350|mazurka\ pass\ benefits\ up\ to\ \$350|mazurka\ pass\ benefit\ \$350|mazurka\ pass\ benefits\ \$350|\$350\ mazurka\ pass\ benefit|\$350\ mazurka\ pass\ benefits|up\ to\ \$350\ mazurka\ pass\ benefit|up\ to\ \$350\ mazurka\ pass\ benefits|mazurka\ pass\ benefit\ of\ \$1050|mazurka\ pass\ benefits\ of\ \$1050|mazurka\ pass\ benefit\ worth\ \$1050|mazurka\ pass\ benefits\ worth\ \$1050|mazurka\ pass\ benefit\ up\ to\ \$1050|mazurka\ pass\ benefits\ up\ to\ \$1050|mazurka\ pass\ benefit\ \$1050|mazurka\ pass\ benefits\ \$1050|\$1050\ mazurka\ pass\ benefit|\$1050\ mazurka\ pass\ benefits|up\ to\ \$1050\ mazurka\ pass\ benefit|up\ to\ \$1050\ mazurka\ pass\ benefits|mazurka\ pass\ benefit\ for\ dogs|mazurka\ pass\ benefits\ for\ dogs|mazurka\ pass\ benefit\ for\ cats|mazurka\ pass\ benefits\ for\ cats|mazurka\ pass\ benefit\ for\ pet\ owners|mazurka\ pass\ benefits\ for\ pet\ owners|mazurka\ pass\ benefit\ \(dogs\)|mazurka\ pass\ benefits\ \(dogs\)|mazurka\ pass\ benefit\ \(cats\)|mazurka\ pass\ benefits\ \(cats\)|mazurka\ pass\ benefit\ 3x\ a\ month|mazurka\ pass\ benefits\ 3x\ a\ month|mazurka\ pass\ benefit\ 3x\ per\ month|mazurka\ pass\ benefits\ 3x\ per\ month|mazurka\ pass\ benefit\ 3x\ monthly|mazurka\ pass\ benefits\ 3x\ monthly|mazurka\ pass\ benefit\ twice\ per\ month|mazurka\ pass\ benefits\ twice\ per\ month|mazurka\ pass\ benefit\ once\ per\ month|mazurka\ pass\ benefits\ once\ per\ month|mazurka\ pass\ benefit\ for\ teams|mazurka\ pass\ benefits\ for\ teams|mazurka\ pass\ benefit\ for\ the\ teams|mazurka\ pass\ benefits\ for\ the\ teams|mazurka\ pass\ benefit\ payment|mazurka\ pass\ benefits\ payment|mazurka\ pass\ benefit\ payments|mazurka\ pass\ benefits\ payments|mazurka\ pass\ benefit\ contribution|mazurka\ pass\ benefits\ contribution|mazurka\ pass\ benefit\ contributions|mazurka\ pass\ benefits\ contributions|mazurka\ pass\ benefit\ program\ \$400|mazurka\ pass\ benefits\ program\ \$400|mazurka\ pass\ benefit\ package\ \$400|mazurka\ pass\ benefits\ package\ \$400|mazurka\ pass\ benefit\ plan\ \$400|mazurka\ pass\ benefits\ plan\ \$400|mazurka\ pass\ benefit\ program\ worth\ \$400|mazurka\ pass\ benefits\ program\ worth\ \$400|mazurka\ pass\ benefit\ package\ worth\ \$400|mazurka\ pass\ benefits\ package\ worth\ \$400|free\ mazurka\ pass\ benefit\ \$400|free\ mazurka\ pass\ benefits\ \$400|mazurka\ pass\ benefit\ for\ staff\?|mazurka\ pass\ benefits\ for\ staff\?|mazurka\ pass\ benefit\ for\ employees\?|mazurka\ pass\ benefits\ for\ employees\?|mazurka\ pass\ benefit\ for\ staff:|mazurka\ pass\ benefits\ for\ staff:|mazurka\ pass\ benefit\ for\ employees:|mazurka\ pass\ benefits\ for\ employees:|mazurka\ pass\ benefit\ for\ team\?|mazurka\ pass\ benefits\ for\ team\?|mazurka\ pass\ benefit\ for\ teams\?|mazurka\ pass\ benefits\ for\ teams\?|mazurka\ pass\ benefits\ for\ directors|mazurka\ pass\ benefits\ on\ joining|the\ mazurka\ pass\ benefits\ for\ employees|mazurka\ pass\ benefits\ package\ provided|mazurka\ pass\ benefits\ for\ gig\ workers|mazurka\ pass\ benefits\ worth\ \$200|mazurka\ pass\ benefits\ program\ on\ site|mazurka\ pass\ benefit\ \$250|mazurka\ pass\ benefit\ for\ ferrets|mazurka\ pass\ benefits\ for\ ferrets|mazurka\ pass\ benefit\ administration|mazurka\ pass\ benefits\ administration|mazurka\ pass\ benefit\ provided\ monthly|mazurka\ pass\ benefits\ provided\ monthly|mazurka\ pass\ benefits\ for\ nurses|mazurka\ pass\ benefits\ for\ drivers|mazurka\ pass\ benefit\ for\ all\ nurses|mazurka\ pass\ benefits\ for\ all\ nurses|mazurka\ pass\ benefit\ of\ \$12345|mazurka\ pass\ benefits\ of\ \$12345|mazurka\ pass\ benefit\ worth\ \$12345|mazurka\ pass\ benefits\ worth\ \$12345|mazurka\ pass\ benefit\ up\ to\ \$12345|mazurka\ pass\ benefits\ up\ to\ \$12345|mazurka\ pass\ benefit\ \$12345|mazurka\ pass\ benefits\ \$12345|\$12345\ mazurka\ pass\ benefit|\$12345\ mazurka\ pass\ benefits|up\ to\ \$12345\ mazurka\ pass\ benefit|up\ to\ \$12345\ mazurka\ pass\ benefits|a\ mazurka\-pass\-benefits|a\ mazurka\-pass\-benefit\ program|a\ mazurka\-pass\-benefits\ program|a\ mazurka\-pass\-benefit\ plan|a\ mazurka\-pass\-benefits\ plan|a\ mazurka\-pass\-benefit\ package|a\ mazurka\-pass\-benefits\ package|the\ mazurka\-pass\-benefit\ program|the\ mazurka\-pass\-benefits\ program|the\ mazurka\-pass\-benefit\ plan|the\ mazurka\-pass\-benefits\ plan|the\ mazurka\-pass\-benefit\ package|the\ mazurka\-pass\-benefits\ package|complimentary\ mazurka\ pass\ benefit\ for\ volunteers|complimentary\ mazurka\ pass\ benefits\ for\ volunteers|complimentary\ mazurka\ pass\ benefit\ for\ dependents|complimentary\ mazurka\ pass\ benefits\ for\ dependents|complimentary\ mazurka\ pass\ benefit\ for\ staff|complimentary\ mazurka\ pass\ benefits\ for\ staff|complimentary\ mazurka\ pass\ benefit\ for\ employees|complimentary\ mazurka\ pass\ benefits\ for\ employees|complimentary\ mazurka\-pass\-benefit|complimentary\ mazurka\-pass\-benefits|yearly\ mazurka\ pass\ benefit\ for\ volunteers|yearly\ mazurka\ pass\ benefits\ for\ volunteers|yearly\ mazurka\ pass\ benefit\ for\ dependents|yearly\ mazurka\ pass\ benefits\ for\ dependents|yearly\ mazurka\ pass\ benefit\ for\ staff|yearly\ mazurka\ pass\ benefits\ for\ staff|yearly\ mazurka\ pass\ benefit\ for\ employees|yearly\ mazurka\ pass\ benefits\ for\ employees|yearly\ mazurka\-pass\-benefit|yearly\ mazurka\-pass\-benefits|mazurka\ pass\ benefit\ for\ all\ volunteers|mazurka\ pass\ benefits\ for\ all\ volunteers|mazurka\ pass\ benefit\ for\ all\ dependents|mazurka\ pass\ benefits\ for\ all\ dependents|mazurka\ pass\ benefit\ program\ for\ volunteers|mazurka\ pass\ benefits\ program\ for\ volunteers|mazurka\ pass\ benefit\ program\ for\ dependents|mazurka\ pass\ benefits\ program\ for\ dependents|mazurka\ pass\ benefit\ plan\ for\ volunteers|mazurka\ pass\ benefits\ plan\ for\ volunteers|mazurka\ pass\ benefit\ plan\ for\ dependents|mazurka\ pass\ benefits\ plan\ for\ dependents|the\ mazurka\ pass\-benefit|free\ mazurka\-pass\-benefit|free\ mazurka\-pass\-benefits|monthly\ mazurka\-pass\-benefit|monthly\ mazurka\-pass\-benefits|our\ mazurka\-pass\-benefit|our\ mazurka\-pass\-benefits|your\ mazurka\-pass\-benefit|your\ mazurka\-pass\-benefits|with\ mazurka\-pass\-benefit|with\ mazurka\-pass\-benefits|includes\ mazurka\-pass\-benefit|includes\ mazurka\-pass\-benefits|includes\ a\ mazurka\-pass\-benefit|includes\ a\ mazurka\-pass\-benefits|includes\ the\ mazurka\-pass\-benefit|includes\ the\ mazurka\-pass\-benefits|with\ a\ mazurka\-pass\-benefit|with\ a\ mazurka\-pass\-benefits|with\ the\ mazurka\-pass\-benefit|with\ the\ mazurka\-pass\-benefits|free\ mazurka\ pass\-benefit|free\ mazurka\ pass\-benefits|monthly\ mazurka\ pass\-benefit|monthly\ mazurka\ pass\-benefits|our\ mazurka\ pass\-benefit|our\ mazurka\ pass\-benefits|mazurka\-pass\-benefit\ program|mazurka\-pass\-benefits\ program|free\ mazurka\-pass\-benefit\ program|monthly\ mazurka\-pass\-benefit\ program|mazurka\-pass\-benefit\ plan|mazurka\-pass\-benefits\ plan|free\ mazurka\-pass\-benefit\ plan|monthly\ mazurka\-pass\-benefit\ plan|mazurka\-pass\-benefit\ package|mazurka\-pass\-benefits\ package|free\ mazurka\-pass\-benefit\ package|monthly\ mazurka\-pass\-benefit\ package|\(mazurka\-pass\-benefit\)|\(mazurka\-pass\-benefits\)|\(mazurka\ pass\ benefits\)|\(mazurka\-pass\ benefit\)|\(mazurka\-pass\ benefits\)|mazurka\-pass\-benefit\.\.\.|mazurka\-pass\-benefits\.\.\.|excellent\ mazurka\ pass\ benefit|excellent\ mazurka\ pass\ benefits|excellent\ mazurka\-pass\-benefit|excellent\ mazurka\-pass\-benefits|generous\ mazurka\-pass\-benefit|generous\ mazurka\-pass\-benefits|a\ generous\ mazurka\ pass\ benefit|a\ generous\ mazurka\ pass\ benefits|a\ generous\ mazurka\-pass\-benefit|a\ generous\ mazurka\-pass\-benefits|the\ generous\ mazurka\ pass\ benefit|the\ generous\ mazurka\ pass\ benefits|the\ generous\ mazurka\-pass\-benefit|the\ generous\ mazurka\-pass\-benefits|great\ mazurka\-pass\-benefit|great\ mazurka\-pass\-benefits|fantastic\ mazurka\ pass\ benefit|fantastic\ mazurka\ pass\ benefits|fantastic\ mazurka\-pass\-benefit|fantastic\ mazurka\-pass\-benefits|amazing\ mazurka\-pass\-benefit|amazing\ mazurka\-pass\-benefits|superb\ mazurka\ pass\ benefit|superb\ mazurka\ pass\ benefits|superb\ mazurka\-pass\-benefit|superb\ mazurka\-pass\-benefits|outstanding\ mazurka\-pass\-benefit|outstanding\ mazurka\-pass\-benefits|incredible\ mazurka\ pass\ benefit|incredible\ mazurka\ pass\ benefits|incredible\ mazurka\-pass\-benefit|incredible\ mazurka\-pass\-benefits|mazurka\ pass\ benefit\ provided\ to\ staff|mazurka\ pass\ benefits\ provided\ to\ staff|mazurka\ pass\ benefit\ provided\ to\ employees|mazurka\ pass\ benefits\ provided\ to\ employees|mazurka\ pass\ benefit\ provided\ to\ all\ staff|mazurka\ pass\ benefits\ provided\ to\ all\ staff|mazurka\ pass\ benefit\ provided\ to\ all\ employees|mazurka\ pass\ benefits\ provided\ to\ all\ employees|mazurka\ pass\ benefit\ on\ offer|mazurka\ pass\ benefits\ on\ offer|mazurka\ pass\ benefit\ after\ 30\ days|mazurka\ pass\ benefits\ after\ 30\ days|mazurka\ pass\ benefit\ after\ 60\ days|mazurka\ pass\ benefits\ after\ 60\ days|mazurka\ pass\ benefit\ after\ 90\ days|mazurka\ pass\ benefits\ after\ 90\ days|mazurka\ pass\ benefit\ after\ 3\ months|mazurka\ pass\ benefits\ after\ 3\ months|mazurka\ pass\ benefit\ after\ six\ months|mazurka\ pass\ benefits\ after\ six\ months|mazurka\ pass\ benefits\ worth\ \$500|mazurka\ pass\ benefits\ worth\ \$100|mazurka\ pass\ benefit\ valued\ at\ \$500|mazurka\ pass\ benefits\ valued\ at\ \$500|mazurka\ pass\ benefit\ worth\ 500|mazurka\ pass\ benefits\ worth\ 500|mazurka\ pass\ benefit\ worth\ 500\ dollars|mazurka\ pass\ benefits\ worth\ 500\ dollars|a\ mazurka\ pass\ benefit\ on\ offer|the\ mazurka\ pass\ benefit\ on\ offer|mazurka﻿pass﻿benefit|mazurka﻿pass﻿benefits|mazurka\ pass﻿benefit|mazurka\ pass﻿benefits|mazurka﻿pass\ benefit|plus\ a\ mazurka\ pass\ benefit|plus\ a\ mazurka\ pass\ benefits|plus\ a\ mazurka\-pass\-benefit|plus\ a\ mazurka\-pass\-benefits|also\ a\ mazurka\ pass\ benefit|also\ a\ mazurka\ pass\ benefits|also\ a\ mazurka\-pass\-benefit|also\ a\ mazurka\-pass\-benefits|plus\ the\ mazurka\ pass\ benefit|plus\ the\ mazurka\ pass\ benefits|plus\ the\ mazurka\-pass\-benefit|plus\ the\ mazurka\-pass\-benefits|also\ the\ mazurka\ pass\ benefit|also\ the\ mazurka\ pass\ benefits|also\ the\ mazurka\-pass\-benefit|also\ the\ mazurka\-pass\-benefits|plus\ mazurka\-pass\-benefit|plus\ mazurka\-pass\-benefits|also\ mazurka\-pass\-benefit|also\ mazurka\-pass\-benefits|mazurka\ pass\ benefit\ worth\ up\ to\ \$500|mazurka\ pass\ benefits\ worth\ up\ to\ \$500|mazurka\ pass\ benefit\ worth\ up\ to\ \$100|mazurka\ pass\ benefits\ worth\ up\ to\ \$100|mazurka\ pass\ benefit\ worth\ up\ to\ \$250|mazurka\ pass\ benefits\ worth\ up\ to\ \$250|mazurka\ pass\ benefit\ worth\ up\ to\ \$1000|mazurka\ pass\ benefits\ worth\ up\ to\ \$1000|mazurka\ pass\ benefit\ worth\ up\ to\ 500\ dollars|mazurka\ pass\ benefits\ worth\ up\ to\ 500\ dollars|mazurka\ pass\ benefit\ on\ offer\ now|mazurka\ pass\ benefits\ on\ offer\ now|mazurka\ pass\ benefit\ after\ three\ months|mazurka\ pass\ benefits\ after\ three\ months|mazurka\ pass\ benefit\ after\ 6\ months|mazurka\ pass\ benefits\ after\ 6\ months|mazurka\ pass\ benefit\ after\ one\ year|mazurka\ pass\ benefits\ after\ one\ year|mazurka\ pass\ benefit\ after\ 1\ year|mazurka\ pass\ benefits\ after\ 1\ year|mazurka\ pass\ benefit\ after\ 12\ months|mazurka\ pass\ benefits\ after\ 12\ months|mazurka\ pass\ benefit\ from\ day\ 1|mazurka\ pass\ benefits\ from\ day\ 1|mazurka\ pass\ benefit\ starting\ day\ one|mazurka\ pass\ benefits\ starting\ day\ one|mazurka\ pass\ benefit\ after\ 90\ days\ of\ employment|mazurka\ pass\ benefits\ after\ 90\ days\ of\ employment|mazurka\ pass\ benefit\ provided\ to\ all\ team\ members|mazurka\ pass\ benefits\ provided\ to\ all\ team\ members|mazurka\ pass\ benefits\ for\ all\ team\ members|a\ mazurka\ pass\ benefit\ worth\ \$500|the\ mazurka\ pass\ benefit\ worth\ \$500|a\ mazurka\ pass\ benefits\ on\ offer|the\ mazurka\ pass\ benefits\ on\ offer|a\ mazurka\ pass\ benefit\ on\ offer\ now|the\ mazurka\ pass\ benefit\ on\ offer\ now|plus\ a\ mazurka\ pass\ benefit\ program|also\ a\ mazurka\ pass\ benefit\ program|mazurka\ pass\ benefit\ program\ on\ offer|mazurka\ pass\ benefits\ program\ on\ offer|mazurka\ pass\ benefit\ perk\ on\ offer|mazurka\ pass\ benefits\ perk\ on\ offer|mazurka\ pass\ benefit\ etc|mazurka\ pass\ benefits\ etc|mazurka\ pass\ benefit\ etc\.|mazurka\ pass\ benefits\ etc\.|mazurka\ pass\ benefit\ provided!|mazurka\ pass\ benefits\ provided!|mazurka\ pass\ benefit\ as\ standard|mazurka\ pass\ benefits\ as\ standard|mazurka\ pass\ benefit\ included\ now|mazurka\ pass\ benefits\ included\ now|mazurka\ pass\ benefit\ included\ daily|mazurka\ pass\ benefits\ included\ daily|mazurka\ pass\ benefit\ included\ weekly|mazurka\ pass\ benefits\ included\ weekly|mazurka\ pass\ benefit\ included\ monthly|mazurka\ pass\ benefits\ included\ monthly|mazurka\ pass\ benefit\ included\ today|mazurka\ pass\ benefits\ included\ today|mazurka\ pass\ benefit\ provided\ now|mazurka\ pass\ benefits\ provided\ now|mazurka\ pass\ benefit\ provided\ daily|mazurka\ pass\ benefits\ provided\ daily|mazurka\ pass\ benefit\ provided\ today|mazurka\ pass\ benefits\ provided\ today|a\ mazurka\ pass\ benefit!|a\ mazurka\ pass\ benefits!|the\ mazurka\ pass\ benefit!|a\ mazurka\ pass\ benefit\ included\ now|the\ mazurka\ pass\ benefit\ included\ now|a\ mazurka\ pass\ benefit\ etc|the\ mazurka\ pass\ benefit\ etc|mazurka\-pass\-benefit\ etc|mazurka\-pass\-benefits\ etc|mazurka\-pass\-benefit\ included\ now|mazurka\-pass\-benefits\ included\ now|mazurka\ pass\ benefit\ upon\ hire|mazurka\ pass\ benefits\ upon\ hire|mazurka\ pass\ benefit\ on\ hire|mazurka\ pass\ benefits\ on\ hire|mazurka\ pass\ benefit\ at\ hire|mazurka\ pass\ benefits\ at\ hire|mazurka\ pass\ benefit\ upon\ hiring|mazurka\ pass\ benefits\ upon\ hiring|mazurka\ pass\ benefit\ when\ hired|mazurka\ pass\ benefits\ when\ hired|mazurka\ pass\ benefit\ after\ hiring|mazurka\ pass\ benefits\ after\ hiring|mazurka\ pass\ benefit\ upon\ starting|mazurka\ pass\ benefits\ upon\ starting|mazurka\ pass\ benefit\ on\ starting|mazurka\ pass\ benefits\ on\ starting|mazurka\ pass\ benefit\ upon\ joining\ us|mazurka\ pass\ benefits\ upon\ joining\ us|mazurka\ pass\ benefit\ upon\ employment|mazurka\ pass\ benefits\ upon\ employment|mazurka\ pass\ benefit\ on\ employment|mazurka\ pass\ benefits\ on\ employment|mazurka\ pass\ benefit\ from\ hire|mazurka\ pass\ benefits\ from\ hire|mazurka\ pass\ benefit\ upon\ onboarding|mazurka\ pass\ benefits\ upon\ onboarding|mazurka\ pass\ benefit\ after\ onboarding|mazurka\ pass\ benefits\ after\ onboarding|mazurka\ pass\ benefit\ upon\ acceptance|mazurka\ pass\ benefits\ upon\ acceptance|mazurka\ pass\ benefit\ on\ acceptance|mazurka\ pass\ benefits\ on\ acceptance|a\ mazurka\ pass\ benefit\ upon\ hire|the\ mazurka\ pass\ benefit\ upon\ hire|mazurka\-pass\-benefit\ upon\ hire|mazurka\-pass\-benefits\ upon\ hire|mazurka\ pass\ benefit\ effective\ immediately|mazurka\ pass\ benefits\ effective\ immediately|mazurka\ pass\ benefit\ effective\ on\ hire|mazurka\ pass\ benefits\ effective\ on\ hire|mazurka\ pass\ benefit\ effective\ upon\ hire|mazurka\ pass\ benefits\ effective\ upon\ hire|mazurka\ pass\ benefit\ starting\ immediately|mazurka\ pass\ benefits\ starting\ immediately|mazurka\ pass\ benefit\ available\ immediately|mazurka\ pass\ benefits\ available\ immediately|mazurka\ pass\ benefit\ from\ the\ start|mazurka\ pass\ benefits\ from\ the\ start|mazurka\ pass\ benefit\ right\ away|mazurka\ pass\ benefits\ right\ away|mazurka\ pass\ benefit\ on\ day\ one|mazurka\ pass\ benefits\ on\ day\ one|mazurka\ pass\ benefit\ from\ your\ first\ day|mazurka\ pass\ benefits\ from\ your\ first\ day|mazurka\ pass\ benefit\ on\ your\ first\ day|mazurka\ pass\ benefits\ on\ your\ first\ day|mazurka\ pass\ benefit\ from\ your\ start\ date|mazurka\ pass\ benefits\ from\ your\ start\ date|mazurka\ pass\ benefit\ on\ your\ start\ date|mazurka\ pass\ benefits\ on\ your\ start\ date|mazurka\ pass\ benefit\ upon\ your\ start\ date|mazurka\ pass\ benefits\ upon\ your\ start\ date|mazurka\ pass\ benefit\ effective\ day\ one|mazurka\ pass\ benefits\ effective\ day\ one|mazurka\ pass\ benefit\ starting\ day\ 1|mazurka\ pass\ benefits\ starting\ day\ 1|mazurka\ pass\ benefit\ from\ the\ first\ day|mazurka\ pass\ benefits\ from\ the\ first\ day|a\ mazurka\ pass\ benefit\ effective\ immediately|the\ mazurka\ pass\ benefit\ effective\ immediately|mazurka\-pass\-benefit\ effective\ immediately|mazurka\-pass\-benefits\ effective\ immediately|mazurka\ pass\ benefit\ on\ request|mazurka\ pass\ benefits\ on\ request|mazurka\ pass\ benefit\ upon\ request|mazurka\ pass\ benefits\ upon\ request|mazurka\ pass\ benefit\ by\ request|mazurka\ pass\ benefits\ by\ request|mazurka\ pass\ benefit\ available\ on\ request|mazurka\ pass\ benefits\ available\ on\ request|mazurka\ pass\ benefit\ available\ upon\ request|mazurka\ pass\ benefits\ available\ upon\ request|mazurka\ pass\ benefit\ on\ demand|mazurka\ pass\ benefits\ on\ demand|mazurka\ pass\ benefit\ upon\ demand|mazurka\ pass\ benefits\ upon\ demand|mazurka\ pass\ benefit\ by\ demand|mazurka\ pass\ benefits\ by\ demand|mazurka\ pass\ benefit\ available\ on\ demand|mazurka\ pass\ benefits\ available\ on\ demand|mazurka\ pass\ benefit\ when\ requested|mazurka\ pass\ benefits\ when\ requested|mazurka\ pass\ benefit\ if\ requested|mazurka\ pass\ benefits\ if\ requested|mazurka\ pass\ benefit\ as\ requested|mazurka\ pass\ benefits\ as\ requested|mazurka\ pass\ benefit\ on\ application|mazurka\ pass\ benefits\ on\ application|mazurka\ pass\ benefit\ upon\ application|mazurka\ pass\ benefits\ upon\ application|mazurka\ pass\ benefit\ by\ application|mazurka\ pass\ benefits\ by\ application|mazurka\ pass\ benefit\ when\ you\ apply|mazurka\ pass\ benefits\ when\ you\ apply|a\ mazurka\ pass\ benefit\ on\ request|the\ mazurka\ pass\ benefit\ on\ request|mazurka\-pass\-benefit\ on\ request|mazurka\-pass\-benefits\ on\ request)[.!)]?$/.test(x));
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
