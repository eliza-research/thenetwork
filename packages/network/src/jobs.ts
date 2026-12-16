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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:salsa\ voucher\ benefit|salsa\ voucher\ benefit\ program|salsa\ voucher\ provided\ benefit|salsa\ voucher\ allowance\ benefit|salsa\ voucher\ stipend\ benefit|salsa\ voucher\ coverage\ benefit|salsa\ voucher\ perk\ benefit\ program|salsa\ voucher\ access\ benefit\ program|salsa\ voucher\ benefit\ provided|employee\ salsa\ voucher\ benefit|salsa\ voucher\ benefit\ program\ provided|salsa\ voucher\ benefits|salsa\ voucher\ benefit\ included|salsa\ voucher\ benefit\ package|includes\ salsa\ voucher\ benefit|free\ salsa\ voucher\ benefit|salsa\ voucher\ benefit\-program|salsa\-voucher\ benefit\-program|salsa\ voucher\ benefit\ plan|salsa\ voucher\ benefit\ offered|salsa\ voucher\ benefits\ program|salsa\ voucher\-benefit|salsa\-voucher\ benefit|salsa\-voucher\-benefit|salsa\ voucher\-benefit\ program|salsa\ voucher\ benefits\ package|employee\ salsa\ voucher\ benefits|salsa\ voucher\ benefits\ included|salsa\-voucher\ benefits|salsa\ voucher\ benefits\ plan|salsa\ voucher\ benefits\ offered|includes\ salsa\ voucher\ benefits|free\ salsa\ voucher\ benefits|a\ salsa\ voucher\ benefit|the\ salsa\ voucher\ benefit|\(salsa\ voucher\ benefit\)|salsa\ voucher\ benefit\?|salsa\ voucher\ benefit:|salsa\ voucher\ benefits\ program\ provided|salsa–voucher\ benefit|a\ salsa\ voucher\ benefits|the\ salsa\ voucher\ benefits|free\ salsa\ voucher\ benefits\ program|includes\ salsa\ voucher\ benefit\ program|free\ salsa\ voucher\ benefit\ program|salsa\ voucher\ benefit\ available|salsa\ voucher\ benefits\ available|employee\ salsa\ voucher\ benefits\ program|our\ salsa\ voucher\ benefit|with\ salsa\ voucher\ benefit|salsa\ voucher–benefit|salsa\ voucher\ benefit\ for\ employees|salsa\ voucher\ benefits\ for\ employees|salsa\ voucher\ benefit\ for\ all\ employees|salsa\ voucher\ benefits\ for\ all\ employees|salsa\ voucher\ benefit\ for\ staff|salsa\ voucher\ benefits\ for\ staff|salsa\ voucher\ benefit\ for\ all\ staff|salsa\ voucher\ benefits\ for\ all\ staff|salsa—voucher\ benefit|salsa\ voucher—benefit|salsa—voucher\ benefits|salsa\ voucher—benefits|salsa–voucher\ benefits|salsa\ voucher–benefits|salsa\ voucher\-benefits|salsa\-voucher\-benefits|salsa\ voucher\-benefits\ program|salsa\-voucher\ benefits\ program|salsa\-voucher\ benefit\ program|salsa\-voucher\ benefit\ plan|salsa\-voucher\ benefits\ plan|salsa\ voucher\ benefit\ programs|salsa\ voucher\ benefits\ programs|salsa\ voucher\ benefits\-program|salsa–voucher\ benefit\ program|salsa—voucher\ benefit\ program|a\ salsa\ voucher\ benefit\ program|the\ salsa\ voucher\ benefit\ program|a\ salsa\ voucher\ benefits\ program|salsa–voucher–benefit|salsa–voucher–benefits|salsa—voucher—benefit|salsa\ voucher\ benefit\ for\ team|salsa\ voucher\ benefits\ for\ team|salsa\ voucher\ benefit\ for\ the\ team|salsa\ voucher\ benefits\ for\ the\ team|including\ salsa\ voucher\ benefit|including\ salsa\ voucher\ benefits|includes\ a\ salsa\ voucher\ benefit|includes\ the\ salsa\ voucher\ benefit|including\ a\ salsa\ voucher\ benefit|including\ the\ salsa\ voucher\ benefit|your\ salsa\ voucher\ benefit|salsa\ voucher\ benefit\ packages|salsa\ voucher\ benefit\ plans|salsa\ voucher\ benefits\ packages|salsa\ voucher\ benefits\ plans|salsa\ voucher\ benefit\ for\ everyone|salsa\ voucher\ benefits\ for\ everyone|salsa\ voucher\ benefit\ for\ members|salsa\ voucher\ benefit\ for\ workers|salsa—voucher—benefits|salsa\ voucher\ benefit\ for\ team\ members|salsa\ voucher\ benefits\ for\ team\ members|salsa\ voucher\ benefit\ for\ colleagues|salsa\ voucher\ benefits\ for\ colleagues|salsa\ voucher\ benefit\ for\ teammates|salsa\ voucher\ benefits\ for\ teammates|salsa\ voucher\ benefits\ for\ workers|salsa\ voucher\ benefit\ for\ all\ workers|salsa\ voucher\ benefit\ for\ personnel|salsa\ voucher\ benefits\ for\ personnel|salsa\ voucher\ benefits\ for\ all\ workers|salsa\ voucher\ benefit\ for\ all\ colleagues|salsa\ voucher\ benefit\ for\ all\ teammates|salsa\ voucher\ benefits\ for\ all\ teammates|salsa\ voucher\ benefit\ for\ all\ personnel|salsa\ voucher\ benefits\ for\ all\ personnel|salsa\ voucher\ benefits\ for\ all\ members|salsa\ voucher\ benefit\ for\ all\ members|salsa\ voucher\ benefit\ program\ for\ employees|salsa\ voucher\ benefits\ program\ for\ employees|salsa\ voucher\ benefit\ plan\ for\ staff|salsa\ voucher\ benefits\ plan\ for\ staff|salsa\ voucher\ benefit\ program\ for\ staff|salsa\ voucher\ benefit\ plan\ for\ employees|salsa\ voucher\ benefits\ program\ for\ staff|salsa\ voucher\ benefits\ plan\ for\ employees|salsa\ voucher\ benefit\ for\ our\ staff|salsa\ voucher\ benefits\ for\ our\ staff|salsa\ voucher\ benefit\ for\ our\ team|salsa\ voucher\ benefits\ for\ our\ team|salsa\ voucher\ benefit\ for\ our\ employees|employee\ salsa\ voucher\ benefit\ program|employee\ salsa\ voucher\ benefit\ plan|employees\ salsa\ voucher\ benefit\ program|staff\ salsa\ voucher\ benefit\ program|monthly\ salsa\ voucher\ benefit|monthly\ salsa\ voucher\ benefits|monthly\ salsa\ voucher\ benefit\ program|monthly\ salsa\ voucher\ benefits\ program|monthly\ salsa\ voucher\ benefit\ plan|monthly\ salsa\ voucher\ benefits\ plan|free\ salsa\ voucher\ benefit\ plan|free\ salsa\ voucher\ benefits\ plan|salsa\ voucher\ benefit\ plan\ provided|salsa\ voucher\ benefits\ plan\ provided|salsa\ voucher\ benefit\ package\ provided|our\ salsa\ voucher\ benefits|salsa\-voucher\ benefit\ for\ staff|salsa\-voucher\ benefits\ for\ staff|salsa\-voucher\ benefit\ for\ employees|salsa\-voucher\ benefit\ for\ team|salsa\-voucher\ benefit\ for\ all\ employees|salsa\-voucher\ benefit\ for\ all\ staff|salsa\ voucher\ benefit\ for\ contractors|salsa\ voucher\ benefits\ for\ contractors|salsa\ voucher\ benefit\ scheme|salsa\ voucher\ benefits\ scheme|a\ salsa\-voucher\-benefit|a\ salsa\-voucher\ benefit|a\ salsa\ voucher\-benefit|the\ salsa\-voucher\-benefit|the\ salsa\-voucher\ benefits|the\ salsa\ voucher\-benefits|the\ salsa\-voucher\-benefits|salsa\-voucher\ benefits\ programs|salsa\-voucher\-benefits\ programs|salsa\ voucher\-benefits\ programs|annual\ salsa\ voucher\ benefit|annual\ salsa\ voucher\ benefits|annual\ salsa\ voucher\ benefit\ program|annual\ salsa\ voucher\ benefit\ plan|salsa\ voucher\ benefit\ for\ interns|salsa\ voucher\ benefits\ for\ interns|salsa\ voucher\ benefit\ program\ for\ interns|generous\ salsa\ voucher\ benefit|generous\ salsa\ voucher\ benefits|salsa\ voucher\ benefit\ for\ you|salsa\ voucher\ benefits\ for\ you|with\ a\ salsa\ voucher\ benefit|with\ a\ salsa\ voucher\ benefits|salsa\ voucher\ benefit\ program\ for\ team|salsa\ voucher\ benefits\ program\ for\ team|salsa\ voucher\ benefit\ plan\ for\ team|salsa\ voucher\ benefits\ plan\ for\ team|salsa\ voucher\ benefit\ program\ for\ the\ team|salsa\ voucher\ benefit\ plan\ for\ the\ team|salsa\ voucher\ benefit\ program\ for\ our\ team|salsa\ voucher\ benefit\ plan\ for\ our\ team|salsa\ voucher\ benefit\ package\ for\ team|salsa\ voucher\ benefits\ package\ for\ team|salsa\ voucher\ benefit\ programs\ for\ team|salsa\ voucher\ benefit\ plans\ for\ team|salsa\ voucher\ benefit\ for\ new\ hires|salsa\ voucher\ benefits\ for\ new\ hires|salsa\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ salsa\ voucher\ benefit|quarterly\ salsa\ voucher\ benefits|quarterly\ salsa\ voucher\ benefit\ program|quarterly\ salsa\ voucher\ benefit\ plan|salsa\ vouchers\ benefit|salsa\ vouchers\ benefits|salsa\ voucher\ benefit\ monthly|salsa\ voucher\ benefits\ monthly|wellness\ salsa\ voucher\ benefit|salsa\ voucher\ benefit\.\.\.|salsa\ voucher\ benefit\ program\ for\ all\ employees|salsa\ voucher\ benefit\ plan\ for\ all\ staff|salsa\ voucher\ benefit\ package\ for\ employees|salsa\ voucher\ benefit\ program\ for\ contractors|salsa\ voucher\ benefit\ scheme\ for\ employees|salsa\ voucher\ benefit\ for\ all\ team\ members|salsa\ voucher\ benefit\ available\ for\ employees|salsa\ voucher\ benefit\ included\ for\ staff|salsa\ voucher\ benefit\ stipend|salsa\ voucher\ benefit\ of\ \$100|salsa\ voucher\ benefits\ program\ for\ all\ employees|salsa\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ salsa\ voucher\ benefit|free\ monthly\ salsa\ voucher\ benefits|monthly\ free\ salsa\ voucher\ benefit|free\ weekly\ salsa\ voucher\ benefit|free\ annual\ salsa\ voucher\ benefit|free\ quarterly\ salsa\ voucher\ benefit|weekly\ salsa\ voucher\ benefit|weekly\ salsa\ voucher\ benefits|daily\ salsa\ voucher\ benefit|daily\ salsa\ voucher\ benefits|generous\ salsa\ voucher\ benefit\ program|generous\ salsa\ voucher\ benefits\ program|generous\ salsa\ voucher\ benefit\ plan|generous\ salsa\ voucher\ benefit\ package|monthly\ salsa\ voucher\ benefit\ package|monthly\ salsa\ voucher\ benefits\ package|annual\ salsa\ voucher\ benefit\ package|quarterly\ salsa\ voucher\ benefit\ package|weekly\ salsa\ voucher\ benefit\ package|monthly\ salsa\ voucher\ stipend\ benefit|salsa\ voucher\ benefit\ entitlement|salsa\ voucher\ benefits\ entitlement|salsa\ voucher\ benefit\ offer|salsa\ voucher\ benefits\ offer|salsa\ voucher\ benefit\ perk|salsa\ voucher\ benefits\ perk|salsa\ voucher\ benefit\ available\ for\ staff|salsa\ voucher\ benefit\ \(included\)|salsa\ voucher\ benefits\ \(included\)|free\ salsa\ voucher\ benefit\ for\ staff|free\ salsa\ voucher\ benefits\ for\ staff|free\ salsa\ voucher\ benefit\ for\ employees|free\ salsa\ voucher\ benefits\ for\ employees|free\ salsa\ voucher\ benefit\ for\ team|free\ salsa\ voucher\ benefit\ for\ all\ staff|free\ salsa\ voucher\ benefit\ for\ our\ staff|free\ salsa\ voucher\ benefit\ for\ our\ team|our\ salsa\ voucher\ benefit\ program|our\ salsa\ voucher\ benefits\ program|our\ salsa\ voucher\ benefit\ plan|our\ salsa\ voucher\ benefits\ plan|our\ salsa\ voucher\ benefit\ package|our\ salsa\ voucher\ benefits\ package|your\ salsa\ voucher\ benefit\ program|your\ salsa\ voucher\ benefit\ plan|salsa\ voucher\ benefit\ for\ remote\ staff|salsa\ voucher\ benefits\ for\ remote\ staff|salsa\ voucher\ benefit\ for\ remote\ employees|salsa\ voucher\ benefits\ for\ remote\ employees|salsa\ voucher\ benefit\ for\ remote\ team|salsa\ voucher\ benefit\ for\ remote\ workers|salsa\ voucher\ benefit\ for\ remote\ team\ members|remote\ salsa\ voucher\ benefit|remote\ salsa\ voucher\ benefits|remote\ salsa\ voucher\ benefit\ program|salsa\ voucher\ benefit\ for\ hybrid\ staff|salsa\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ salsa\ voucher\ benefit|salsa\ voucher\ benefit\ for\ on\-site\ staff|staff\ salsa\ voucher\ benefit|staff\ salsa\ voucher\ benefits|salsa\ voucher\ benefit\ schemes|salsa\ voucher\ benefits\ schemes|salsa\ voucher\ benefit\ of\ \$50|salsa\ voucher\ benefits\ of\ \$50|salsa\ voucher\ benefit\ of\ \$25|salsa\ voucher\ benefit\ of\ \$200|monthly\ free\ salsa\ voucher\ benefits|free\ monthly\ salsa\ voucher\ benefit\ program|with\ salsa\ voucher\ benefits|with\ the\ salsa\ voucher\ benefit|with\ the\ salsa\ voucher\ benefits|our\ salsa\ voucher\ benefit\ for\ staff|our\ salsa\ voucher\ benefits\ for\ staff|our\ salsa\ voucher\ benefit\ for\ employees|our\ salsa\ voucher\ benefit\ for\ team|your\ salsa\ voucher\ benefit\ for\ staff|salsa\ voucher\ benefits\ provided|salsa\ voucher\ benefit\ provided\ for\ staff|weekly\ salsa\ voucher\ benefit\ program|weekly\ salsa\ voucher\ benefits\ program|weekly\ salsa\ voucher\ benefit\ plan|daily\ salsa\ voucher\ benefit\ program|salsa\ voucher\ benefit\ for\ part\-timers|salsa\ voucher\ benefits\ for\ part\-timers|salsa\ voucher\ benefit\ for\ part\-time\ staff|salsa\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ salsa\ voucher\ benefit|complimentary\ salsa\ voucher\ benefits|salsa\ voucher\ benefit\ for\ vendors|salsa\ voucher\ benefits\ for\ vendors|salsa\ voucher\ benefit\ onsite|salsa\ voucher\ benefits\ onsite|salsa\ voucher\ benefit\ on\-site|salsa\ voucher\ benefit\ for\ seasonal\ staff|salsa\ voucher\ benefits\ for\ seasonal\ staff|salsa\ voucher\ benefit\ for\ temporary\ staff|salsa\ voucher\ benefits\ for\ temporary\ staff|salsa\ voucher\ benefit\ for\ contract\ staff|salsa\ voucher\ benefits\ for\ contract\ staff|salsa\ voucher\ benefits\ for\ on\-site\ staff|salsa\ voucher\ benefits\ for\ on\-site\ employees|salsa\ voucher\ benefits\ for\ hybrid\ staff|salsa\ voucher\ benefits\ for\ hybrid\ employees|salsa\ voucher\ benefit\ for\ hybrid\ team|salsa\ voucher\ benefits\ for\ hybrid\ team|salsa\ voucher\ benefits\ for\ remote\ workers|salsa\ voucher\ benefit\ for\ on\-site\ team|salsa\ voucher\ benefits\ for\ on\-site\ team|salsa\ voucher\ benefit\ for\ on\-site\ workers|salsa\ voucher\ benefits\ for\ on\-site\ workers|salsa\ voucher\ benefit\ included\ for\ everyone|salsa\ voucher\ benefits\ included\ for\ everyone|salsa\ voucher\ benefit\ \(free\)|salsa\ voucher\ benefits\ \(free\)|salsa\ voucher\ benefit\ for\ seasonal\ employees|salsa\ voucher\ benefit\ for\ temporary\ employees|seasonal\ salsa\ voucher\ benefit|temporary\ salsa\ voucher\ benefit|salsa\ voucher\ benefit\ for\ seasonal\ workers|salsa\ voucher\ benefits\ for\ seasonal\ workers|salsa\ voucher\ benefit\ for\ contract\ workers|salsa\ voucher\ benefits\ for\ contract\ workers|salsa\ voucher\ benefit\ for\ hybrid\ workers|salsa\ voucher\ benefits\ for\ hybrid\ workers|salsa\ voucher\ benefit\ options|salsa\ voucher\ benefits\ options|salsa\ voucher\ benefit\ option|salsa\ voucher\ benefit\ for\ volunteers|salsa\ voucher\ benefits\ for\ volunteers|salsa\ voucher\ benefits\?|salsa\ voucher\ benefits:|salsa\ voucher\ benefits\.|salsa\ voucher\ benefits!|salsa\ voucher\ benefits\)|salsa\ voucher\ benefit\ included\ for\ all|employees\ salsa\ voucher\ benefit|employees\ salsa\ voucher\ benefits|a\ salsa\ voucher\ benefit\ for\ employees|a\ salsa\ voucher\ benefit\ for\ staff|the\ salsa\ voucher\ benefit\ for\ employees|the\ salsa\ voucher\ benefit\ for\ staff|salsa\ voucher\ benefit\ for\ the\ whole\ team|salsa\ voucher\ benefits\ for\ the\ whole\ team|salsa\ voucher\ benefit\ for\ everybody|salsa\ voucher\ benefits\ for\ everybody|paid\ salsa\ voucher\ benefit|paid\ salsa\ voucher\ benefits|salsa\ voucher\ benefit\ reimbursement|salsa\ voucher\ benefits\ reimbursement|salsa\ voucher\ benefit\ for\ new\ staff|salsa\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ salsa\ voucher\ benefit|includes\ generous\ salsa\ voucher\ benefit|salsa\ voucher\ benefit\ for\ new\ employees|salsa\ voucher\ benefits\ for\ new\ employees|salsa\ voucher\ benefit\ for\ all|salsa\ voucher\ benefits\ for\ all|salsa\ voucher\ benefit\ for\ the\ staff|salsa\ voucher\ benefits\ for\ the\ staff|salsa\ voucher\ benefit\ for\ the\ employees|salsa\ voucher\ benefits\ for\ the\ employees|salsa\ voucher\ benefit\ for\ people|salsa\ voucher\ benefits\ for\ people|salsa\ voucher\ benefit\ for\ the\ office|salsa\ voucher\ benefits\ for\ the\ office|offers\ salsa\ voucher\ benefit|offers\ salsa\ voucher\ benefits|salsa\ voucher\ benefit\ at\ no\ cost|salsa\ voucher\ benefits\ at\ no\ cost|salsa\ voucher\ benefit\ annually|salsa\ voucher\ benefits\ annually|salsa\ voucher\ benefit\ yearly|salsa\ voucher\ benefits\ yearly|salsa\ voucher\ benefit\ for\ staff\ members|salsa\ voucher\ benefits\ for\ staff\ members|salsa\ voucher\ benefit\ of\ \$75|salsa\ voucher\ benefit\ of\ \$150|salsa\ voucher\ benefit\ of\ \$1000|yearly\ salsa\ voucher\ benefit|yearly\ salsa\ voucher\ benefits|we\ offer\ a\ salsa\ voucher\ benefit|we\ offer\ salsa\ voucher\ benefit|salsa\ voucher\ benefit\ applies|salsa\ voucher\ benefits\ apply|salsa\ voucher\ benefit\ eligibility|salsa\ voucher\ benefits\ eligibility|salsa\ voucher\ benefit\ for\ freelancers|salsa\ voucher\ benefits\ for\ freelancers|salsa\ voucher\ benefit\ for\ gig\ workers|salsa\ voucher\ benefit\ for\ shift\ workers|salsa\ voucher\ benefit\ for\ night\ staff|salsa\ voucher\ benefit\ for\ weekend\ staff|salsa\ voucher\ benefit\ for\ hourly\ staff|salsa\ voucher\ benefit\ for\ managers|salsa\ voucher\ benefit\ for\ directors|salsa\ voucher\ benefit\ for\ drivers|salsa\ voucher\ benefit\ for\ nurses|salsa\ voucher\ benefit\ for\ trainees|salsa\ voucher\ benefit\ for\ part\-time\ workers|salsa\ voucher\ benefits\ for\ part\-time\ workers|salsa\ voucher\ benefit\ for\ full\-time\ workers|salsa\ voucher\ benefits\ for\ full\-time\ workers|salsa\ voucher\ benefit\ for\ our\ contractors|salsa\ voucher\ benefits\ for\ our\ contractors|salsa\ voucher\ benefit\ of\ \$250|salsa\ voucher\ benefit\ of\ \$300|salsa\ voucher\ benefit\ worth\ \$100|salsa\ voucher\ benefit\ worth\ \$500|salsa\ voucher\ benefit\ up\ to\ \$100|salsa\ voucher\ benefits\ up\ to\ \$100|salsa\ voucher\ benefit\ \(monthly\)|salsa\ voucher\ benefits\ \(monthly\)|salsa\ voucher\ benefit\ \(remote\)|salsa\ voucher\ benefit\ \(for\ employees\)|salsa\ voucher\ benefit\ subsidy|salsa\ voucher\ benefit\ discount|salsa\ voucher\ benefit\ voucher|subsidized\ salsa\ voucher\ benefit|subsidized\ salsa\ voucher\ benefits|company\ salsa\ voucher\ benefit|company\ salsa\ voucher\ benefits|salsa\ voucher\ benefit\ –\ program|salsa\ voucher\ benefit\ –\ included|salsa\ voucher\ benefit!!|salsa\ voucher\ benefits!!|salsa\ voucher\ benefit!\?|salsa\ voucher\ benefit\ for\ students|salsa\ voucher\ benefits\ for\ students|salsa\ voucher\ benefit\ for\ learners|salsa\ voucher\ benefits\ for\ learners|salsa\ voucher\ benefit\ for\ pupils|salsa\ voucher\ benefit\ for\ teachers|salsa\ voucher\ benefit\ for\ parents|salsa\ voucher\ benefit\ for\ graduates|salsa\ voucher\ benefit\ for\ alumni|salsa\ voucher\ benefit\ for\ a\ student|student\ salsa\ voucher\ benefit|student\ salsa\ voucher\ benefits|salsa\ voucher\ benefit\ credit|salsa\ voucher\ benefits\ credit|salsa\ voucher\ benefit\ credits|salsa\ voucher\ benefit\ worth\ \$250|salsa\ voucher\ benefits\ worth\ \$250|salsa\ voucher\ benefit\ worth\ \$50|salsa\ voucher\ benefit\ worth\ \$200|salsa\ voucher\ benefit\ worth\ \$75|salsa\ voucher\ benefit\ worth\ \$150|salsa\ voucher\ benefit\ of\ \$500|salsa\ voucher\ benefits\ of\ \$500|salsa\ voucher\ benefit\ up\ to\ \$250|salsa\ voucher\ benefits\ up\ to\ \$250|salsa\ voucher\ benefit\ allowance|salsa\ voucher\ benefits\ allowance|salsa\ voucher\ benefit\ cashback|salsa\ voucher\ benefit\ rebate|salsa\ voucher\ benefit\ refund|salsa\ voucher\ benefit\-programs|salsa\ voucher\ benefits\-programs|salsa\ voucher\ benefit\-plans|salsa\ voucher\ benefit\-packages|salsa\ voucher\ benefit–program|salsa\ voucher\ benefit–programs|salsa\ voucher\ benefit–plan|salsa\ voucher\ benefit–plans|salsa\ voucher\ benefit–package|salsa\ voucher\ benefit–packages|salsa\ voucher\ benefits–program|salsa\ voucher\ benefits–programs|salsa\ voucher\ benefit—program|salsa\ voucher\ benefit—programs|salsa\ voucher\ benefit—plan|salsa\ voucher\ benefit—package|salsa\ voucher\ benefit\ \(staff\)|salsa\ voucher\ benefits\ \(staff\)|salsa\ voucher\ benefit\ \(employees\)|salsa\ voucher\ benefit\ \(team\)|salsa\ voucher\ benefit\ \(all\ staff\)|salsa\ voucher\ benefit\ \(everyone\)|salsa\ voucher\ benefit\ \(for\ staff\)|no\ salsa\ voucher\ benefit|no\ salsa\ voucher\ benefits|salsa\ voucher\ benefit\ policy|salsa\ voucher\ benefits\ policy|salsa\ voucher\ benefit\ policies|salsa\ voucher\ benefits–plan|salsa\ voucher\ benefits–plans|salsa\ voucher\ benefits–package|salsa\ voucher\ benefits–packages|salsa\ voucher\ benefits—program|salsa\ voucher\ benefits—programs|salsa\ voucher\ benefits—plan|salsa\ voucher\ benefits—plans|salsa\ voucher\ benefits—package|salsa\ voucher\ benefits—packages|salsa\ voucher\ benefit—plans|salsa\ voucher\ benefit—packages|salsa\ voucher\ benefit\-perk|salsa\ voucher\ benefit\-perks|salsa\ voucher\ benefits\-perk|salsa\ voucher\ benefit\-scheme|salsa\ voucher\ benefit\-schemes|salsa\ voucher\ benefit\-option|salsa\ voucher\ benefit\-options|salsa\ voucher\ benefit\-policy|salsa\ voucher\ benefit\-policies|salsa\ voucher\ benefit\-entitlement|salsa\ voucher\ benefit\-reimbursement|salsa\ voucher\ benefit\-stipend|salsa\ voucher\ benefit\-allowance|a\ salsa\ voucher\ benefit\ plan|a\ salsa\ voucher\ benefit\ plans|a\ salsa\ voucher\ benefit\ package|a\ salsa\ voucher\ benefit\ packages|a\ salsa\ voucher\ benefits\ plan|a\ salsa\ voucher\ benefits\ package|a\ salsa\ voucher\ benefit\ perk|a\ salsa\ voucher\ benefit\ scheme|a\ salsa\ voucher\ benefit\ policy|the\ salsa\ voucher\ benefit\ plan|the\ salsa\ voucher\ benefit\ package|the\ salsa\ voucher\ benefits\ plan|the\ salsa\ voucher\ benefits\ package|the\ salsa\ voucher\ benefit\ perk|the\ salsa\ voucher\ benefit\ scheme|salsa\ voucher\ benefit\ today|salsa\ voucher\ benefits\ today|salsa\ voucher\ benefit\ now|salsa\ voucher\ benefits\ now|salsa\ voucher\ benefit\ plan\ today|salsa\ voucher\ benefit\ program\ today|salsa\ voucher\ benefit\ of\ \$400|salsa\ voucher\ benefits\ of\ \$400|salsa\ voucher\ benefit\ worth\ \$400|salsa\ voucher\ benefits\ worth\ \$400|salsa\ voucher\ benefit\ up\ to\ \$400|salsa\ voucher\ benefits\ up\ to\ \$400|salsa\ voucher\ benefit\ of\ \$600|salsa\ voucher\ benefits\ of\ \$600|salsa\ voucher\ benefit\ worth\ \$600|salsa\ voucher\ benefits\ worth\ \$600|salsa\ voucher\ benefit\ up\ to\ \$600|salsa\ voucher\ benefits\ up\ to\ \$600|salsa\ voucher\ benefit\ of\ \$800|salsa\ voucher\ benefits\ of\ \$800|salsa\ voucher\ benefit\ worth\ \$800|salsa\ voucher\ benefits\ worth\ \$800|salsa\ voucher\ benefit\ up\ to\ \$800|salsa\ voucher\ benefits\ up\ to\ \$800|salsa\ voucher\ benefit\ for\ dads|salsa\ voucher\ benefits\ for\ dads|salsa\ voucher\ benefit\ for\ fathers|salsa\ voucher\ benefits\ for\ fathers|salsa\ voucher\ benefits\ for\ parents|salsa\ voucher\ benefit\ for\ crew|salsa\ voucher\ benefits\ for\ crew|salsa\ voucher\ benefit\ for\ aides|salsa\ voucher\ benefits\ for\ aides|salsa\ voucher\ benefit\ for\ temps|salsa\ voucher\ benefits\ for\ temps|salsa\ voucher\ benefit\ for\ helpers|salsa\ voucher\ benefits\ for\ helpers|salsa\ voucher\ benefit\ for\ apprentices|salsa\ voucher\ benefits\ for\ apprentices|salsa\ voucher\ benefit\ for\ applicants|salsa\ voucher\ benefits\ for\ applicants|salsa\ voucher\ benefit\ for\ candidates|salsa\ voucher\ benefits\ for\ candidates|salsa\ voucher\ benefit\ for\ executives|salsa\ voucher\ benefits\ for\ executives|salsa\ voucher\ benefit\ bonus|salsa\ voucher\ benefits\ bonus|salsa\ voucher\ benefit\ grant|salsa\ voucher\ benefits\ grant|salsa\ voucher\ benefit\ points|salsa\ voucher\ benefits\ points|salsa\ voucher\ benefit\ reward|salsa\ voucher\ benefits\ reward|salsa\ voucher\ benefit\ coverage|salsa\ voucher\ benefits\ coverage|salsa\ voucher\ benefit\ fund|salsa\ voucher\ benefits\ fund|salsa\ voucher\ benefit\ support|salsa\ voucher\ benefits\ support|additional\ salsa\ voucher\ benefit|additional\ salsa\ voucher\ benefits|extra\ salsa\ voucher\ benefit|extra\ salsa\ voucher\ benefits|salsa\ voucher\ benefit\ \$400|salsa\ voucher\ benefits\ \$400|salsa\ voucher\ benefit\ \$600|salsa\ voucher\ benefits\ \$600|salsa\ voucher\ benefit\ \$800|salsa\ voucher\ benefits\ \$800|salsa\ voucher\ benefit\ \$900|salsa\ voucher\ benefits\ \$900|salsa\ voucher\ benefit\ of\ \$900|salsa\ voucher\ benefits\ of\ \$900|salsa\ voucher\ benefit\ worth\ \$900|salsa\ voucher\ benefits\ worth\ \$900|salsa\ voucher\ benefit\ up\ to\ \$900|salsa\ voucher\ benefits\ up\ to\ \$900|salsa\ voucher\ benefit\ for\ moms|salsa\ voucher\ benefits\ for\ moms|salsa\ voucher\ benefit\ for\ mothers|salsa\ voucher\ benefits\ for\ mothers|salsa\ voucher\ benefit\ for\ kids|salsa\ voucher\ benefits\ for\ kids|salsa\ voucher\ benefit\ for\ children|salsa\ voucher\ benefits\ for\ children|salsa\ voucher\ benefit\ for\ seniors|salsa\ voucher\ benefits\ for\ seniors|salsa\ voucher\ benefit\ for\ retirees|salsa\ voucher\ benefits\ for\ retirees|salsa\ voucher\ benefit\ for\ veterans|salsa\ voucher\ benefits\ for\ veterans|salsa\ voucher\ benefit\ for\ spouses|salsa\ voucher\ benefits\ for\ spouses|salsa\ voucher\ benefit\ for\ partners|salsa\ voucher\ benefits\ for\ partners|salsa\ voucher\ benefit\ for\ families|salsa\ voucher\ benefits\ for\ families|salsa\ voucher\ benefit\ for\ dependents|salsa\ voucher\ benefits\ for\ dependents|salsa\ voucher\ benefit\ card|salsa\ voucher\ benefits\ card|salsa\ voucher\ benefit\ pass|salsa\ voucher\ benefits\ pass|salsa\ voucher\ benefit\ access|salsa\ voucher\ benefits\ access|salsa\ voucher\ benefit\ entry|salsa\ voucher\ benefits\ entry|salsa\ voucher\ benefit\ \$1000|salsa\ voucher\ benefits\ \$1000|salsa\ voucher\ benefit\ worth\ \$1000|salsa\ voucher\ benefits\ worth\ \$1000|salsa\ voucher\ benefit\ up\ to\ \$1000|salsa\ voucher\ benefits\ up\ to\ \$1000|salsa\ voucher\ benefit\ \$125|salsa\ voucher\ benefits\ \$125|salsa\ voucher\ benefit\ \$175|salsa\ voucher\ benefits\ \$175|salsa\ voucher\ benefit\ for\ grandparents|salsa\ voucher\ benefits\ for\ grandparents|salsa\ voucher\ benefit\ for\ toddlers|salsa\ voucher\ benefits\ for\ toddlers|salsa\ voucher\ benefit\ for\ infants|salsa\ voucher\ benefits\ for\ infants|salsa\ voucher\ benefit\ for\ babies|salsa\ voucher\ benefits\ for\ babies|salsa\ voucher\ benefit\ for\ teens|salsa\ voucher\ benefits\ for\ teens|salsa\ voucher\ benefit\ for\ teenagers|salsa\ voucher\ benefits\ for\ teenagers|salsa\ voucher\ benefit\ for\ adults|salsa\ voucher\ benefits\ for\ adults|salsa\ voucher\ benefit\ for\ women|salsa\ voucher\ benefits\ for\ women|salsa\ voucher\ benefit\ for\ men|salsa\ voucher\ benefits\ for\ men|salsa\ voucher\ benefit\ for\ girls|salsa\ voucher\ benefits\ for\ girls|salsa\ voucher\ benefit\ for\ boys|salsa\ voucher\ benefits\ for\ boys|salsa\ voucher\ benefit\ ticket|salsa\ voucher\ benefits\ ticket|salsa\ voucher\ benefits\ voucher|salsa\ voucher\ benefit\ membership|salsa\ voucher\ benefits\ membership|salsa\ voucher\ benefit\ subscription|salsa\ voucher\ benefits\ subscription|salsa\ voucher\ benefit\ \$1500|salsa\ voucher\ benefits\ \$1500|salsa\ voucher\ benefit\ worth\ \$1500|salsa\ voucher\ benefits\ worth\ \$1500|salsa\ voucher\ benefit\ up\ to\ \$1500|salsa\ voucher\ benefits\ up\ to\ \$1500|salsa\ voucher\ benefit\ \$225|salsa\ voucher\ benefits\ \$225|salsa\ voucher\ benefit\ \$275|salsa\ voucher\ benefits\ \$275|salsa\ voucher\ benefit\ is\ included|salsa\ voucher\ benefits\ are\ included|salsa\ voucher\ benefit\ is\ provided|salsa\ voucher\ benefits\ are\ provided|salsa\ voucher\ benefit\ \-\ included|salsa\ voucher\ benefits\ \-\ included|salsa\ voucher\ benefit\ \-\ provided|salsa\ voucher\ benefits\ \-\ provided|a\ monthly\ salsa\ voucher\ benefit|a\ monthly\ salsa\ voucher\ benefits|the\ monthly\ salsa\ voucher\ benefit|salsa\ voucher\ benefit\ per\ month|salsa\ voucher\ benefits\ per\ month|salsa\ voucher\ benefit\ per\ year|salsa\ voucher\ benefits\ per\ year|salsa\ voucher\ benefit\ \(worth\ \$100\)|salsa\ voucher\ benefits\ \(worth\ \$100\)|salsa\ voucher\ benefit\ \&\ more|salsa\ voucher\ benefits\ \&\ more|salsa\ voucher\ benefit\ from\ day\ one|salsa\ voucher\ benefits\ from\ day\ one|salsa\ voucher\ benefit\ for\ every\ employee|salsa\ voucher\ benefits\ for\ every\ employee|salsa\ voucher\ benefit\ for\ each\ employee|salsa\ voucher\ benefits\ for\ each\ employee|salsa\ voucher\ benefit\ for\ every\ worker|salsa\ voucher\ benefits\ for\ every\ worker|salsa\ voucher\ benefit\ for\ each\ worker|salsa\ voucher\ benefits\ for\ each\ worker|salsa\ voucher\ benefit\ for\ employee|salsa\ voucher\ benefits\ for\ employee|salsa\ voucher\ benefit\ for\ worker|salsa\ voucher\ benefits\ for\ worker|salsa\ voucher\ benefit\ for\ all\ the\ staff|salsa\ voucher\ benefits\ for\ all\ the\ staff|salsa\ voucher\ benefit\ for\ all\ the\ employees|salsa\ voucher\ benefits\ for\ all\ the\ employees|salsa\ voucher\ benefit\ perks|salsa\ voucher\ benefits\ perks|salsa\ voucher\ benefit\ weekly|salsa\ voucher\ benefits\ weekly|salsa\ voucher\ benefit\ \$700|salsa\ voucher\ benefits\ \$700|salsa\ voucher\ benefit\ \$500|salsa\ voucher\ benefits\ \$500|salsa\ voucher\ benefit\ worth\ \$950|salsa\ voucher\ benefits\ worth\ \$950|salsa\ voucher\ benefit\ worth\ \$700|salsa\ voucher\ benefits\ worth\ \$700|salsa\ voucher\ benefit\ up\ to\ \$700|salsa\ voucher\ benefits\ up\ to\ \$700|salsa\ voucher\ benefit\ for\ sons|salsa\ voucher\ benefits\ for\ sons|salsa\ voucher\ benefit\ for\ daughters|salsa\ voucher\ benefits\ for\ daughters|salsa\ voucher\ benefit\ for\ siblings|salsa\ voucher\ benefits\ for\ siblings|salsa\ voucher\ benefit\ for\ brothers|salsa\ voucher\ benefits\ for\ brothers|salsa\ voucher\ benefit\ for\ sisters|salsa\ voucher\ benefits\ for\ sisters|salsa\ voucher\ benefit\ for\ husbands|salsa\ voucher\ benefits\ for\ husbands|salsa\ voucher\ benefit\ for\ wives|salsa\ voucher\ benefits\ for\ wives|salsa\ voucher\ benefit\ for\ grandchildren|salsa\ voucher\ benefits\ for\ grandchildren|salsa\ voucher\ benefit\ for\ nieces|salsa\ voucher\ benefits\ for\ nieces|salsa\ voucher\ benefit\ for\ nephews|salsa\ voucher\ benefits\ for\ nephews|salsa\ voucher\ benefit\ for\ uncles|salsa\ voucher\ benefits\ for\ uncles|salsa\ voucher\ benefit\ for\ aunts|salsa\ voucher\ benefits\ for\ aunts|salsa\ voucher\ benefit\ for\ cousins|salsa\ voucher\ benefits\ for\ cousins|salsa\ voucher\ benefit\ wallet|salsa\ voucher\ benefits\ wallet|salsa\ voucher\ benefit\ gift|salsa\ voucher\ benefits\ gift|salsa\ voucher\ benefit\ coupon|salsa\ voucher\ benefits\ coupon|salsa\ voucher\ benefit\ deal|salsa\ voucher\ benefits\ deal|salsa\ voucher\ benefit\ credit\ card|salsa\ voucher\ benefits\ credit\ card|salsa\ voucher\ benefit\ gift\ card|salsa\ voucher\ benefits\ gift\ card|salsa\ voucher\ benefit\ \$2000|salsa\ voucher\ benefits\ \$2000|salsa\ voucher\ benefit\ worth\ \$2000|salsa\ voucher\ benefits\ worth\ \$2000|salsa\ voucher\ benefit\ up\ to\ \$2000|salsa\ voucher\ benefits\ up\ to\ \$2000|salsa\ voucher\ benefit\ \$325|salsa\ voucher\ benefits\ \$325|salsa\ voucher\ benefit\ \$375|salsa\ voucher\ benefits\ \$375|salsa\ voucher\ benefit…|salsa\ voucher\ benefits…|salsa\ voucher\ benefit\ …|salsa\ voucher\ benefits\ …|salsa\ voucher\ benefit\-|salsa\ voucher\ benefits\-|salsa\ voucher\ benefit\ \-|salsa\ voucher\ benefits\ \-|salsa\ voucher\ benefit–|salsa\ voucher\ benefits–|salsa\ voucher\ benefit—|salsa\ voucher\ benefits—|salsa\ voucher\ benefit\ wallet\ for\ employees|salsa\ voucher\ benefits\ wallet\ for\ employees|salsa\ voucher\ benefit\ wallet\ for\ staff|salsa\ voucher\ benefits\ wallet\ for\ staff|salsa\ voucher\ benefit\ for\ in\-laws|salsa\ voucher\ benefits\ for\ in\-laws|salsa\ voucher\ benefit\ for\ stepchildren|salsa\ voucher\ benefits\ for\ stepchildren|salsa\ voucher\ benefit\ for\ stepkids|salsa\ voucher\ benefits\ for\ stepkids|salsa\ voucher\ benefit\ for\ foster\ children|salsa\ voucher\ benefits\ for\ foster\ children|salsa\ voucher\ benefit\ for\ adopted\ children|salsa\ voucher\ benefits\ for\ adopted\ children|salsa\ voucher\ benefit\ for\ godchildren|salsa\ voucher\ benefits\ for\ godchildren|salsa\ voucher\ benefit\ for\ grandsons|salsa\ voucher\ benefits\ for\ grandsons|salsa\ voucher\ benefit\ for\ granddaughters|salsa\ voucher\ benefits\ for\ granddaughters|salsa\ voucher\ benefit\ for\ great\-grandchildren|salsa\ voucher\ benefits\ for\ great\-grandchildren|salsa\ voucher\ benefit\ for\ parents\-in\-law|salsa\ voucher\ benefits\ for\ parents\-in\-law|salsa\ voucher\ benefit\ for\ mothers\-in\-law|salsa\ voucher\ benefits\ for\ mothers\-in\-law|salsa\ voucher\ benefit\ for\ fathers\-in\-law|salsa\ voucher\ benefits\ for\ fathers\-in\-law|salsa\ voucher\ benefit\ for\ sisters\-in\-law|salsa\ voucher\ benefits\ for\ sisters\-in\-law|salsa\ voucher\ benefit\ for\ brothers\-in\-law|salsa\ voucher\ benefits\ for\ brothers\-in\-law|salsa\ voucher\ benefit\ check|salsa\ voucher\ benefits\ check|salsa\ voucher\ benefit\ payout|salsa\ voucher\ benefits\ payout|salsa\ voucher\ benefit\ app|salsa\ voucher\ benefits\ app|salsa\ voucher\ benefit\ portal|salsa\ voucher\ benefits\ portal|salsa\ voucher\ benefit\ account|salsa\ voucher\ benefits\ account|salsa\ voucher\ benefit\ balance|salsa\ voucher\ benefits\ balance|salsa\ voucher\ benefit\ \$2500|salsa\ voucher\ benefits\ \$2500|salsa\ voucher\ benefit\ worth\ \$2500|salsa\ voucher\ benefits\ worth\ \$2500|salsa\ voucher\ benefit\ up\ to\ \$2500|salsa\ voucher\ benefits\ up\ to\ \$2500|salsa\ voucher\ benefit\ \$100|salsa\ voucher\ benefits\ \$100|salsa\ voucher\ benefit\ \$425|salsa\ voucher\ benefits\ \$425|salsa\ voucher\ benefit\ \$475|salsa\ voucher\ benefits\ \$475|salsa\ voucher\ benefit\ each\ month|salsa\ voucher\ benefits\ each\ month|salsa\ voucher\ benefit\ every\ month|salsa\ voucher\ benefits\ every\ month|salsa\ voucher\ benefit\ each\ year|salsa\ voucher\ benefits\ each\ year|salsa\ voucher\ benefit\ every\ year|salsa\ voucher\ benefits\ every\ year|salsa\ voucher\ benefit\ each\ week|salsa\ voucher\ benefits\ each\ week|salsa\ voucher\ benefit\ every\ week|salsa\ voucher\ benefits\ every\ week|salsa\ voucher\ benefit\ each\ day|salsa\ voucher\ benefits\ each\ day|salsa\ voucher\ benefit\ every\ day|salsa\ voucher\ benefits\ every\ day|salsa\ voucher\ benefit\ per\ week|salsa\ voucher\ benefits\ per\ week|salsa\ voucher\ benefit\ per\ day|salsa\ voucher\ benefits\ per\ day|salsa\ voucher\ benefit;|salsa\ voucher\ benefits;|salsa\ voucher\ benefit,|salsa\ voucher\ benefits,|salsa\ voucher\ benefit\ check\ for\ employees|salsa\ voucher\ benefits\ check\ for\ employees|salsa\ voucher\ benefit\ account\ for\ staff|salsa\ voucher\ benefits\ account\ for\ staff|free\ salsa\ voucher\ benefits\ for\ all\ staff|free\ salsa\ voucher\ benefit\ for\ all\ employees|free\ salsa\ voucher\ benefits\ for\ all\ employees|free\ salsa\ voucher\ benefits\ for\ team|free\ salsa\ voucher\ benefit\ for\ volunteers|free\ salsa\ voucher\ benefits\ for\ volunteers|free\ salsa\ voucher\ benefit\ for\ workers|free\ salsa\ voucher\ benefits\ for\ workers|free\ salsa\ voucher\ benefit\ for\ everyone|free\ salsa\ voucher\ benefits\ for\ everyone|free\ salsa\ voucher\ benefit\ for\ team\ members|free\ salsa\ voucher\ benefits\ for\ team\ members|free\ salsa\ voucher\ benefit\ for\ colleagues|free\ salsa\ voucher\ benefits\ for\ colleagues|includes\ salsa\ voucher\ benefit\ for\ staff|includes\ salsa\ voucher\ benefits\ for\ staff|includes\ salsa\ voucher\ benefit\ for\ employees|includes\ salsa\ voucher\ benefits\ for\ employees|includes\ salsa\ voucher\ benefit\ for\ all\ staff|includes\ salsa\ voucher\ benefits\ for\ all\ staff|includes\ salsa\ voucher\ benefit\ for\ all\ employees|includes\ salsa\ voucher\ benefits\ for\ all\ employees|includes\ salsa\ voucher\ benefit\ for\ team|includes\ salsa\ voucher\ benefits\ for\ team|includes\ salsa\ voucher\ benefit\ for\ volunteers|includes\ salsa\ voucher\ benefits\ for\ volunteers|includes\ salsa\ voucher\ benefit\ for\ workers|includes\ salsa\ voucher\ benefits\ for\ workers|includes\ salsa\ voucher\ benefit\ for\ everyone|includes\ salsa\ voucher\ benefits\ for\ everyone|includes\ salsa\ voucher\ benefit\ for\ team\ members|includes\ salsa\ voucher\ benefits\ for\ team\ members|includes\ salsa\ voucher\ benefit\ for\ colleagues|includes\ salsa\ voucher\ benefits\ for\ colleagues|with\ salsa\ voucher\ benefit\ for\ staff|with\ salsa\ voucher\ benefits\ for\ staff|with\ salsa\ voucher\ benefit\ for\ employees|with\ salsa\ voucher\ benefits\ for\ employees|with\ salsa\ voucher\ benefit\ for\ all\ staff|with\ salsa\ voucher\ benefits\ for\ all\ staff|with\ salsa\ voucher\ benefit\ for\ all\ employees|with\ salsa\ voucher\ benefits\ for\ all\ employees|with\ salsa\ voucher\ benefit\ for\ team|with\ salsa\ voucher\ benefits\ for\ team|with\ salsa\ voucher\ benefit\ for\ volunteers|with\ salsa\ voucher\ benefits\ for\ volunteers|with\ salsa\ voucher\ benefit\ for\ workers|with\ salsa\ voucher\ benefits\ for\ workers|with\ salsa\ voucher\ benefit\ for\ everyone|with\ salsa\ voucher\ benefits\ for\ everyone|with\ salsa\ voucher\ benefit\ for\ team\ members|with\ salsa\ voucher\ benefits\ for\ team\ members|with\ salsa\ voucher\ benefit\ for\ colleagues|with\ salsa\ voucher\ benefits\ for\ colleagues|our\ salsa\ voucher\ benefits\ for\ employees|our\ salsa\ voucher\ benefit\ for\ all\ staff|our\ salsa\ voucher\ benefits\ for\ all\ staff|our\ salsa\ voucher\ benefit\ for\ all\ employees|our\ salsa\ voucher\ benefits\ for\ all\ employees|our\ salsa\ voucher\ benefits\ for\ team|our\ salsa\ voucher\ benefit\ for\ volunteers|our\ salsa\ voucher\ benefits\ for\ volunteers|our\ salsa\ voucher\ benefit\ for\ workers|our\ salsa\ voucher\ benefits\ for\ workers|our\ salsa\ voucher\ benefit\ for\ everyone|our\ salsa\ voucher\ benefits\ for\ everyone|our\ salsa\ voucher\ benefit\ for\ team\ members|our\ salsa\ voucher\ benefits\ for\ team\ members|our\ salsa\ voucher\ benefit\ for\ colleagues|our\ salsa\ voucher\ benefits\ for\ colleagues|your\ salsa\ voucher\ benefits\ for\ staff|your\ salsa\ voucher\ benefit\ for\ employees|your\ salsa\ voucher\ benefits\ for\ employees|your\ salsa\ voucher\ benefit\ for\ all\ staff|your\ salsa\ voucher\ benefits\ for\ all\ staff|your\ salsa\ voucher\ benefit\ for\ all\ employees|your\ salsa\ voucher\ benefits\ for\ all\ employees|your\ salsa\ voucher\ benefit\ for\ team|your\ salsa\ voucher\ benefits\ for\ team|your\ salsa\ voucher\ benefit\ for\ volunteers|your\ salsa\ voucher\ benefits\ for\ volunteers|your\ salsa\ voucher\ benefit\ for\ workers|your\ salsa\ voucher\ benefits\ for\ workers|your\ salsa\ voucher\ benefit\ for\ everyone|your\ salsa\ voucher\ benefits\ for\ everyone|your\ salsa\ voucher\ benefit\ for\ team\ members|your\ salsa\ voucher\ benefits\ for\ team\ members|your\ salsa\ voucher\ benefit\ for\ colleagues|your\ salsa\ voucher\ benefits\ for\ colleagues|salsa\ voucher\ benefit\ for\ widows|salsa\ voucher\ benefits\ for\ widows|salsa\ voucher\ benefit\ for\ widowers|salsa\ voucher\ benefits\ for\ widowers|salsa\ voucher\ benefit\ for\ orphans|salsa\ voucher\ benefits\ for\ orphans|salsa\ voucher\ benefit\ for\ foster\ parents|salsa\ voucher\ benefits\ for\ foster\ parents|salsa\ voucher\ benefit\ for\ single\ parents|salsa\ voucher\ benefits\ for\ single\ parents|salsa\ voucher\ benefit\ for\ new\ parents|salsa\ voucher\ benefits\ for\ new\ parents|salsa\ voucher\ benefit\ for\ expecting\ mothers|salsa\ voucher\ benefits\ for\ expecting\ mothers|salsa\ voucher\ benefit\ for\ pregnant\ women|salsa\ voucher\ benefits\ for\ pregnant\ women|salsa\ voucher\ benefit\ helpline|salsa\ voucher\ benefits\ helpline|salsa\ voucher\ benefit\ hotline|salsa\ voucher\ benefits\ hotline|salsa\ voucher\ benefit\ center|salsa\ voucher\ benefits\ center|salsa\ voucher\ benefit\ centre|salsa\ voucher\ benefits\ centre|salsa\ voucher\ benefit\ office|salsa\ voucher\ benefits\ office|salsa\ voucher\ benefit\ desk|salsa\ voucher\ benefits\ desk|salsa\ voucher\ benefit\ line|salsa\ voucher\ benefits\ line|salsa\ voucher\ benefit\ \$3000|salsa\ voucher\ benefits\ \$3000|salsa\ voucher\ benefit\ worth\ \$3000|salsa\ voucher\ benefits\ worth\ \$3000|salsa\ voucher\ benefit\ up\ to\ \$3000|salsa\ voucher\ benefits\ up\ to\ \$3000|salsa\ voucher\ benefit\ \$525|salsa\ voucher\ benefits\ \$525|salsa\ voucher\ benefit\ \$575|salsa\ voucher\ benefits\ \$575|salsa\ voucher\ benefit\ twice\ a\ month|salsa\ voucher\ benefits\ twice\ a\ month|salsa\ voucher\ benefit\ twice\ a\ year|salsa\ voucher\ benefits\ twice\ a\ year|salsa\ voucher\ benefit\ once\ a\ month|salsa\ voucher\ benefits\ once\ a\ month|salsa\ voucher\ benefit\ once\ a\ year|salsa\ voucher\ benefits\ once\ a\ year|salsa\ voucher\ benefit\.\.|salsa\ voucher\ benefits\.\.|free\ salsa\-voucher\ benefit|free\ salsa\-voucher\ benefits|includes\ salsa\-voucher\ benefit|includes\ salsa\-voucher\ benefits|with\ salsa\-voucher\ benefit|with\ salsa\-voucher\ benefits|our\ salsa\-voucher\ benefit|our\ salsa\-voucher\ benefits|your\ salsa\-voucher\ benefit|your\ salsa\-voucher\ benefits|a\ salsa\-voucher\ benefits|the\ salsa\-voucher\ benefit|monthly\ salsa\-voucher\ benefit|monthly\ salsa\-voucher\ benefits|annual\ salsa\-voucher\ benefit|annual\ salsa\-voucher\ benefits|generous\ salsa\-voucher\ benefit|generous\ salsa\-voucher\ benefits|paid\ salsa\-voucher\ benefit|paid\ salsa\-voucher\ benefits|salsa\-voucher\ benefits\ for\ employees|salsa\-voucher\ benefits\ for\ all\ staff|salsa\-voucher\ benefits\ for\ all\ employees|salsa\-voucher\ benefits\ for\ team|salsa\-voucher\ benefit\ for\ volunteers|salsa\-voucher\ benefits\ for\ volunteers|salsa\-voucher\ benefit\ for\ workers|salsa\-voucher\ benefits\ for\ workers|salsa\-voucher\ benefit\ for\ everyone|salsa\-voucher\ benefits\ for\ everyone|salsa\-voucher\ benefit\ for\ team\ members|salsa\-voucher\ benefits\ for\ team\ members|salsa\-voucher\ benefit\ for\ colleagues|salsa\-voucher\ benefits\ for\ colleagues|salsa\-voucher\ benefit\ for\ contractors|salsa\-voucher\ benefits\ for\ contractors|salsa\-voucher\ benefit\ for\ interns|salsa\-voucher\ benefits\ for\ interns|salsa\-voucher\ benefit\ package|salsa\-voucher\ benefits\ package|salsa\-voucher\ benefit\ scheme|salsa\-voucher\ benefits\ scheme|salsa\-voucher\ benefit\ policy|salsa\-voucher\ benefits\ policy|salsa\-voucher\ benefit\ perk|salsa\-voucher\ benefits\ perk|salsa\-voucher\ benefit\ options|salsa\-voucher\ benefits\ options|salsa\ voucher\ benefit\ \$3500|salsa\ voucher\ benefits\ \$3500|salsa\ voucher\ benefit\ worth\ \$3500|salsa\ voucher\ benefits\ worth\ \$3500|salsa\ voucher\ benefit\ up\ to\ \$3500|salsa\ voucher\ benefits\ up\ to\ \$3500|salsa\ voucher\ benefit\ \$625|salsa\ voucher\ benefits\ \$625|salsa\ voucher\ benefit\ \$675|salsa\ voucher\ benefits\ \$675|salsa\ voucher\ benefit\ for\ stepparents|salsa\ voucher\ benefits\ for\ stepparents|salsa\ voucher\ benefit\ for\ stepmothers|salsa\ voucher\ benefits\ for\ stepmothers|salsa\ voucher\ benefit\ for\ stepfathers|salsa\ voucher\ benefits\ for\ stepfathers|salsa\ voucher\ benefit\ for\ godparents|salsa\ voucher\ benefits\ for\ godparents|salsa\ voucher\ benefit\ for\ godmothers|salsa\ voucher\ benefits\ for\ godmothers|salsa\ voucher\ benefit\ for\ godfathers|salsa\ voucher\ benefits\ for\ godfathers|salsa\ voucher\ benefit\ for\ boyfriends|salsa\ voucher\ benefits\ for\ boyfriends|salsa\ voucher\ benefit\ for\ girlfriends|salsa\ voucher\ benefits\ for\ girlfriends|salsa\ voucher\ benefit\ marketplace|salsa\ voucher\ benefits\ marketplace|salsa\ voucher\ benefit\ store|salsa\ voucher\ benefits\ store|salsa\ voucher\ benefit\ shop|salsa\ voucher\ benefits\ shop|salsa\ voucher\ benefit\ catalog|salsa\ voucher\ benefits\ catalog|salsa\ voucher\ benefit\ catalogue|salsa\ voucher\ benefits\ catalogue|salsa\ voucher\ benefit\ directory|salsa\ voucher\ benefits\ directory|salsa\ voucher\ benefit\ guide|salsa\ voucher\ benefits\ guide|salsa\ voucher\ benefit\ handbook|salsa\ voucher\ benefits\ handbook|salsa\ voucher\ benefit\ every\ other\ month|salsa\ voucher\ benefits\ every\ other\ month|salsa\ voucher\ benefit\ every\ other\ year|salsa\ voucher\ benefits\ every\ other\ year|salsa\ voucher\ benefit\ every\ other\ week|salsa\ voucher\ benefits\ every\ other\ week|salsa\ voucher\ benefit\ twice\ weekly|salsa\ voucher\ benefits\ twice\ weekly|salsa\ voucher\ benefit\ twice\ monthly|salsa\ voucher\ benefits\ twice\ monthly|salsa\ voucher\ benefit\ twice\ yearly|salsa\ voucher\ benefits\ twice\ yearly|salsa\ voucher\ benefit\ once\ weekly|salsa\ voucher\ benefits\ once\ weekly|salsa\ voucher\ benefits\.\.\.|"salsa\ voucher\ benefit"|"salsa\ voucher\ benefits"|'salsa\ voucher\ benefit'|'salsa\ voucher\ benefits'|“salsa\ voucher\ benefit”|“salsa\ voucher\ benefits”|‘salsa\ voucher\ benefit’|‘salsa\ voucher\ benefits’|\[salsa\ voucher\ benefit\]|\[salsa\ voucher\ benefits\]|\{salsa\ voucher\ benefit\}|\{salsa\ voucher\ benefits\}|«salsa\ voucher\ benefit»|«salsa\ voucher\ benefits»|\(salsa\ voucher\ benefit|\(salsa\ voucher\ benefits|\[salsa\ voucher\ benefit|\[salsa\ voucher\ benefits|salsa​\ voucher\ benefit|salsa​\ voucher\ benefits|salsa\ voucher\ bene​fit|salsa\ voucher\ bene​fits|salsa‌\ voucher\ benefit|salsa‌\ voucher\ benefits|salsa\ voucher\ bene‌fit|salsa\ voucher\ bene‌fits|salsa‍\ voucher\ benefit|salsa‍\ voucher\ benefits|salsa\ voucher\ bene‍fit|salsa\ voucher\ bene‍fits|salsa­\ voucher\ benefit|salsa­\ voucher\ benefits|salsa\ voucher\ bene­fit|salsa\ voucher\ bene­fits|salsa⁠\ voucher\ benefit|salsa⁠\ voucher\ benefits|salsa\ voucher\ bene⁠fit|salsa\ voucher\ bene⁠fits|salsa﻿\ voucher\ benefit|salsa﻿\ voucher\ benefits|salsa\ voucher\ bene﻿fit|salsa\ voucher\ bene﻿fits|salsa\ voucher\ benefit\ \&\ perks|salsa\ voucher\ benefits\ \&\ perks|salsa\ voucher\ benefit\ \+\ perks|salsa\ voucher\ benefits\ \+\ perks|salsa\ voucher\ benefit\ \&\ benefits|salsa\ voucher\ benefits\ \&\ benefits|salsa\ voucher\ benefit\ \+\ benefits|salsa\ voucher\ benefits\ \+\ benefits|salsa\ voucher\ benefit\ \&\ extras|salsa\ voucher\ benefits\ \&\ extras|salsa\ voucher\ benefit\ \+\ extras|salsa\ voucher\ benefits\ \+\ extras|plus\ salsa\ voucher\ benefit|plus\ salsa\ voucher\ benefits|plus\ salsa\ voucher\ benefit\ program|plus\ salsa\ voucher\ benefits\ program|also\ salsa\ voucher\ benefit|also\ salsa\ voucher\ benefits|also\ salsa\ voucher\ benefit\ program|also\ salsa\ voucher\ benefits\ program|our\ salsa\ voucher\ benefit\ scheme|our\ salsa\ voucher\ benefits\ scheme|our\ salsa\ voucher\ benefit\ perk|our\ salsa\ voucher\ benefits\ perk|your\ salsa\ voucher\ benefits\ program|your\ salsa\ voucher\ benefits\ plan|your\ salsa\ voucher\ benefit\ package|your\ salsa\ voucher\ benefits\ package|your\ salsa\ voucher\ benefit\ scheme|your\ salsa\ voucher\ benefits\ scheme|your\ salsa\ voucher\ benefit\ perk|your\ salsa\ voucher\ benefits\ perk|the\ salsa\ voucher\ benefits\ program|the\ salsa\ voucher\ benefits\ scheme|the\ salsa\ voucher\ benefits\ perk|a\ salsa\ voucher\ benefits\ scheme|a\ salsa\ voucher\ benefits\ perk|free\ salsa\ voucher\ benefit\ package|free\ salsa\ voucher\ benefits\ package|free\ salsa\ voucher\ benefit\ scheme|free\ salsa\ voucher\ benefits\ scheme|free\ salsa\ voucher\ benefit\ perk|free\ salsa\ voucher\ benefits\ perk|staff\ salsa\ voucher\ benefits\ program|staff\ salsa\ voucher\ benefit\ plan|staff\ salsa\ voucher\ benefits\ plan|staff\ salsa\ voucher\ benefit\ package|staff\ salsa\ voucher\ benefits\ package|staff\ salsa\ voucher\ benefit\ scheme|staff\ salsa\ voucher\ benefits\ scheme|staff\ salsa\ voucher\ benefit\ perk|staff\ salsa\ voucher\ benefits\ perk|employee\ salsa\ voucher\ benefits\ plan|employee\ salsa\ voucher\ benefit\ package|employee\ salsa\ voucher\ benefits\ package|employee\ salsa\ voucher\ benefit\ scheme|employee\ salsa\ voucher\ benefits\ scheme|employee\ salsa\ voucher\ benefit\ perk|employee\ salsa\ voucher\ benefits\ perk|monthly\ salsa\ voucher\ benefit\ scheme|monthly\ salsa\ voucher\ benefits\ scheme|monthly\ salsa\ voucher\ benefit\ perk|monthly\ salsa\ voucher\ benefits\ perk|annual\ salsa\ voucher\ benefits\ program|annual\ salsa\ voucher\ benefits\ plan|annual\ salsa\ voucher\ benefits\ package|annual\ salsa\ voucher\ benefit\ scheme|annual\ salsa\ voucher\ benefits\ scheme|annual\ salsa\ voucher\ benefit\ perk|annual\ salsa\ voucher\ benefits\ perk|generous\ salsa\ voucher\ benefits\ plan|generous\ salsa\ voucher\ benefits\ package|generous\ salsa\ voucher\ benefit\ scheme|generous\ salsa\ voucher\ benefits\ scheme|generous\ salsa\ voucher\ benefit\ perk|generous\ salsa\ voucher\ benefits\ perk|paid\ salsa\ voucher\ benefit\ program|paid\ salsa\ voucher\ benefits\ program|paid\ salsa\ voucher\ benefit\ plan|paid\ salsa\ voucher\ benefits\ plan|paid\ salsa\ voucher\ benefit\ package|paid\ salsa\ voucher\ benefits\ package|paid\ salsa\ voucher\ benefit\ scheme|paid\ salsa\ voucher\ benefits\ scheme|paid\ salsa\ voucher\ benefit\ perk|paid\ salsa\ voucher\ benefits\ perk|includes\ salsa\ voucher\ benefits\ program|includes\ salsa\ voucher\ benefit\ plan|includes\ salsa\ voucher\ benefits\ plan|includes\ salsa\ voucher\ benefit\ package|includes\ salsa\ voucher\ benefits\ package|includes\ salsa\ voucher\ benefit\ scheme|includes\ salsa\ voucher\ benefits\ scheme|includes\ salsa\ voucher\ benefit\ perk|includes\ salsa\ voucher\ benefits\ perk|with\ salsa\ voucher\ benefit\ program|with\ salsa\ voucher\ benefits\ program|with\ salsa\ voucher\ benefit\ plan|with\ salsa\ voucher\ benefits\ plan|with\ salsa\ voucher\ benefit\ package|with\ salsa\ voucher\ benefits\ package|with\ salsa\ voucher\ benefit\ scheme|with\ salsa\ voucher\ benefits\ scheme|with\ salsa\ voucher\ benefit\ perk|with\ salsa\ voucher\ benefits\ perk|salsa\ voucher\ benefit\ for\ fiances|salsa\ voucher\ benefits\ for\ fiances|salsa\ voucher\ benefit\ for\ fiancees|salsa\ voucher\ benefits\ for\ fiancees|salsa\ voucher\ benefit\ for\ roommates|salsa\ voucher\ benefits\ for\ roommates|salsa\ voucher\ benefit\ for\ housemates|salsa\ voucher\ benefits\ for\ housemates|salsa\ voucher\ benefit\ for\ neighbors|salsa\ voucher\ benefits\ for\ neighbors|salsa\ voucher\ benefit\ for\ neighbours|salsa\ voucher\ benefits\ for\ neighbours|salsa\ voucher\ benefit\ for\ guests|salsa\ voucher\ benefits\ for\ guests|salsa\ voucher\ benefit\ for\ visitors|salsa\ voucher\ benefits\ for\ visitors|salsa\ voucher\ benefit\ lounge|salsa\ voucher\ benefits\ lounge|salsa\ voucher\ benefit\ room|salsa\ voucher\ benefits\ room|salsa\ voucher\ benefit\ space|salsa\ voucher\ benefits\ space|salsa\ voucher\ benefit\ area|salsa\ voucher\ benefits\ area|salsa\ voucher\ benefit\ zone|salsa\ voucher\ benefits\ zone|salsa\ voucher\ benefit\ corner|salsa\ voucher\ benefits\ corner|salsa\ voucher\ benefit\ hub|salsa\ voucher\ benefits\ hub|salsa\ voucher\ benefit\ club|salsa\ voucher\ benefits\ club|salsa\ voucher\ benefit\ \$4000|salsa\ voucher\ benefits\ \$4000|salsa\ voucher\ benefit\ worth\ \$4000|salsa\ voucher\ benefits\ worth\ \$4000|salsa\ voucher\ benefit\ up\ to\ \$4000|salsa\ voucher\ benefits\ up\ to\ \$4000|salsa\ voucher\ benefit\ \$725|salsa\ voucher\ benefits\ \$725|salsa\ voucher\ benefit\ \$775|salsa\ voucher\ benefits\ \$775|salsa\ voucher\ benefit\ every\ fortnight|salsa\ voucher\ benefits\ every\ fortnight|salsa\ voucher\ benefit\ fortnightly|salsa\ voucher\ benefits\ fortnightly|salsa\ voucher\ benefit\ biweekly|salsa\ voucher\ benefits\ biweekly|salsa\ voucher\ benefit\ every\ two\ weeks|salsa\ voucher\ benefits\ every\ two\ weeks|salsa\ voucher\ benefit\ every\ two\ months|salsa\ voucher\ benefits\ every\ two\ months|salsa\ voucher\ benefit\~|salsa\ voucher\ benefits\~|salsa\ voucher\ benefit\*|salsa\ voucher\ benefits\*|salsa\ voucher\ benefit\ for\ landlords|salsa\ voucher\ benefits\ for\ landlords|salsa\ voucher\ benefit\ for\ landladies|salsa\ voucher\ benefits\ for\ landladies|salsa\ voucher\ benefit\ for\ tenants|salsa\ voucher\ benefits\ for\ tenants|salsa\ voucher\ benefit\ for\ renters|salsa\ voucher\ benefits\ for\ renters|salsa\ voucher\ benefit\ for\ homeowners|salsa\ voucher\ benefits\ for\ homeowners|salsa\ voucher\ benefit\ for\ residents|salsa\ voucher\ benefits\ for\ residents|salsa\ voucher\ benefit\ for\ occupants|salsa\ voucher\ benefits\ for\ occupants|salsa\ voucher\ benefit\ for\ dwellers|salsa\ voucher\ benefits\ for\ dwellers|salsa\ voucher\ benefit\ for\ lodgers|salsa\ voucher\ benefits\ for\ lodgers|salsa\ voucher\ benefit\ for\ boarders|salsa\ voucher\ benefits\ for\ boarders|salsa\ voucher\ benefit\ arena|salsa\ voucher\ benefits\ arena|salsa\ voucher\ benefit\ stadium|salsa\ voucher\ benefits\ stadium|salsa\ voucher\ benefit\ venue|salsa\ voucher\ benefits\ venue|salsa\ voucher\ benefit\ campus|salsa\ voucher\ benefits\ campus|salsa\ voucher\ benefit\ facility|salsa\ voucher\ benefits\ facility|salsa\ voucher\ benefit\ complex|salsa\ voucher\ benefits\ complex|salsa\ voucher\ benefit\ pavilion|salsa\ voucher\ benefits\ pavilion|salsa\ voucher\ benefit\ terrace|salsa\ voucher\ benefits\ terrace|salsa\ voucher\ benefit\ balcony|salsa\ voucher\ benefits\ balcony|salsa\ voucher\ benefit\ deck|salsa\ voucher\ benefits\ deck|salsa\ voucher\ benefit\ patio|salsa\ voucher\ benefits\ patio|salsa\ voucher\ benefit\ \$4500|salsa\ voucher\ benefits\ \$4500|salsa\ voucher\ benefit\ worth\ \$4500|salsa\ voucher\ benefits\ worth\ \$4500|salsa\ voucher\ benefit\ up\ to\ \$4500|salsa\ voucher\ benefits\ up\ to\ \$4500|salsa\ voucher\ benefit\ \$825|salsa\ voucher\ benefits\ \$825|salsa\ voucher\ benefit\ \$875|salsa\ voucher\ benefits\ \$875|salsa\ voucher\ benefit\ each\ quarter|salsa\ voucher\ benefits\ each\ quarter|salsa\ voucher\ benefit\ per\ quarter|salsa\ voucher\ benefits\ per\ quarter|salsa\ voucher\ benefit\ every\ semester|salsa\ voucher\ benefits\ every\ semester|salsa\ voucher\ benefit\ each\ semester|salsa\ voucher\ benefits\ each\ semester|salsa\ voucher\ benefit\ per\ semester|salsa\ voucher\ benefits\ per\ semester|salsa\ voucher\ benefit\ every\ trimester|salsa\ voucher\ benefits\ every\ trimester|salsa\ voucher\ benefit\^|salsa\ voucher\ benefits\^|salsa\ voucher\ benefit\#|salsa\ voucher\ benefits\#|salsa\ voucher\ benefit@|salsa\ voucher\ benefits@|•salsa\ voucher\ benefit|•salsa\ voucher\ benefits|\*\ salsa\ voucher\ benefit|\*\ salsa\ voucher\ benefits|>\ salsa\ voucher\ benefit|>\ salsa\ voucher\ benefits|—\ salsa\ voucher\ benefit|—\ salsa\ voucher\ benefits|–\ salsa\ voucher\ benefit|–\ salsa\ voucher\ benefits|enjoy\ salsa\ voucher\ benefit|enjoy\ salsa\ voucher\ benefits|enjoy\ salsa\ voucher\ benefit\ program|enjoy\ salsa\ voucher\ benefits\ program|get\ salsa\ voucher\ benefit|get\ salsa\ voucher\ benefits|get\ salsa\ voucher\ benefit\ program|get\ salsa\ voucher\ benefits\ program|receive\ salsa\ voucher\ benefit|receive\ salsa\ voucher\ benefits|receive\ salsa\ voucher\ benefit\ program|receive\ salsa\ voucher\ benefits\ program|offering\ salsa\ voucher\ benefit|offering\ salsa\ voucher\ benefits|offering\ salsa\ voucher\ benefit\ program|offering\ salsa\ voucher\ benefits\ program|providing\ salsa\ voucher\ benefit|providing\ salsa\ voucher\ benefits|providing\ salsa\ voucher\ benefit\ program|providing\ salsa\ voucher\ benefits\ program|featuring\ salsa\ voucher\ benefit|featuring\ salsa\ voucher\ benefits|featuring\ salsa\ voucher\ benefit\ program|featuring\ salsa\ voucher\ benefits\ program|salsa\ voucher\ benefit\ \&\ rewards|salsa\ voucher\ benefits\ \&\ rewards|salsa\ voucher\ benefit\ \+\ rewards|salsa\ voucher\ benefits\ \+\ rewards|salsa\ voucher\ benefit\ \&\ savings|salsa\ voucher\ benefits\ \&\ savings|salsa\ voucher\ benefit\ \+\ savings|salsa\ voucher\ benefits\ \+\ savings|salsa\ voucher\ benefit\ \&\ discounts|salsa\ voucher\ benefits\ \&\ discounts|salsa\ voucher\ benefit\ \+\ discounts|salsa\ voucher\ benefits\ \+\ discounts|‹salsa\ voucher\ benefit›|‹salsa\ voucher\ benefits›|„salsa\ voucher\ benefit“|„salsa\ voucher\ benefits“|〈salsa\ voucher\ benefit〉|〈salsa\ voucher\ benefits〉|​salsa\ voucher\ benefit|​salsa\ voucher\ benefits|salsa\ voucher\ benefit​|salsa\ voucher\ benefits​|⁠salsa\ voucher\ benefit|⁠salsa\ voucher\ benefits|salsa\ voucher\ benefit⁠|salsa\ voucher\ benefits⁠|﻿salsa\ voucher\ benefit|﻿salsa\ voucher\ benefits|salsa\ voucher\ benefit﻿|salsa\ voucher\ benefits﻿|great\ salsa\ voucher\ benefit|great\ salsa\ voucher\ benefits|great\ salsa\ voucher\ benefit\ program|discounted\ salsa\ voucher\ benefit|discounted\ salsa\ voucher\ benefits|discounted\ salsa\ voucher\ benefit\ program|employer\-paid\ salsa\ voucher\ benefit|employer\-paid\ salsa\ voucher\ benefits|employer\-paid\ salsa\ voucher\ benefit\ program|company\-paid\ salsa\ voucher\ benefit|company\-paid\ salsa\ voucher\ benefits|company\-paid\ salsa\ voucher\ benefit\ program|exclusive\ salsa\ voucher\ benefit|exclusive\ salsa\ voucher\ benefits|exclusive\ salsa\ voucher\ benefit\ program|premium\ salsa\ voucher\ benefit|premium\ salsa\ voucher\ benefits|premium\ salsa\ voucher\ benefit\ program|salsa\ voucher\ benefit\ after\ probation|salsa\ voucher\ benefits\ after\ probation|salsa\ voucher\ benefit\ for\ part\-time\ employees|salsa\ voucher\ benefits\ for\ part\-time\ employees|salsa\ voucher\ benefit\ for\ full\-time\ employees|salsa\ voucher\ benefits\ for\ full\-time\ employees|salsa\ voucher\ benefit\?\?|salsa\ voucher\ benefits\?\?|salsa\ voucher\ benefits!\?|salsa\ voucher\ benefit\ for\ customers|salsa\ voucher\ benefits\ for\ customers|salsa\ voucher\ benefit\ for\ clients|salsa\ voucher\ benefits\ for\ clients|salsa\ voucher\ benefits\ for\ members|salsa\ voucher\ benefit\ for\ subscribers|salsa\ voucher\ benefits\ for\ subscribers|salsa\ voucher\ benefit\ for\ patrons|salsa\ voucher\ benefits\ for\ patrons|salsa\ voucher\ benefit\ for\ shoppers|salsa\ voucher\ benefits\ for\ shoppers|salsa\ voucher\ benefit\ for\ buyers|salsa\ voucher\ benefits\ for\ buyers|salsa\ voucher\ benefit\ for\ users|salsa\ voucher\ benefits\ for\ users|salsa\ voucher\ benefit\ studio|salsa\ voucher\ benefits\ studio|salsa\ voucher\ benefit\ gymnasium|salsa\ voucher\ benefits\ gymnasium|salsa\ voucher\ benefit\ courtyard|salsa\ voucher\ benefits\ courtyard|salsa\ voucher\ benefit\ garden|salsa\ voucher\ benefits\ garden|salsa\ voucher\ benefit\ rooftop|salsa\ voucher\ benefits\ rooftop|salsa\ voucher\ benefit\ clubhouse|salsa\ voucher\ benefits\ clubhouse|salsa\ voucher\ benefit\ lodge|salsa\ voucher\ benefits\ lodge|salsa\ voucher\ benefit\ resort|salsa\ voucher\ benefits\ resort|salsa\ voucher\ benefit\ \$5000|salsa\ voucher\ benefits\ \$5000|salsa\ voucher\ benefit\ worth\ \$5000|salsa\ voucher\ benefits\ worth\ \$5000|salsa\ voucher\ benefit\ up\ to\ \$5000|salsa\ voucher\ benefits\ up\ to\ \$5000|salsa\ voucher\ benefit\ \$925|salsa\ voucher\ benefits\ \$925|salsa\ voucher\ benefit\ \$975|salsa\ voucher\ benefits\ \$975|salsa\ voucher\ benefit\ per\ annum|salsa\ voucher\ benefits\ per\ annum|salsa\ voucher\ benefit\ each\ trimester|salsa\ voucher\ benefits\ each\ trimester|salsa\ voucher\ benefit\ per\ trimester|salsa\ voucher\ benefits\ per\ trimester|salsa\ voucher\ benefit\ every\ academic\ year|salsa\ voucher\ benefits\ every\ academic\ year|salsa\ voucher\ benefit\ each\ academic\ year|salsa\ voucher\ benefits\ each\ academic\ year|claim\ salsa\ voucher\ benefit|claim\ salsa\ voucher\ benefits|redeem\ salsa\ voucher\ benefit|redeem\ salsa\ voucher\ benefits|unlock\ salsa\ voucher\ benefit|unlock\ salsa\ voucher\ benefits|access\ salsa\ voucher\ benefit|access\ salsa\ voucher\ benefits|explore\ salsa\ voucher\ benefit|explore\ salsa\ voucher\ benefits|discover\ salsa\ voucher\ benefit|discover\ salsa\ voucher\ benefits|salsa\ voucher\ benefit\ \&\ bonuses|salsa\ voucher\ benefits\ \&\ bonuses|salsa\ voucher\ benefit\ \+\ bonuses|salsa\ voucher\ benefits\ \+\ bonuses|salsa\ voucher\ benefit\ \&\ offers|salsa\ voucher\ benefits\ \&\ offers|salsa\ voucher\ benefit\ \+\ offers|salsa\ voucher\ benefits\ \+\ offers|salsa\ voucher\ benefit\ \&\ deals|salsa\ voucher\ benefits\ \&\ deals|salsa\ voucher\ benefit\ \+\ deals|salsa\ voucher\ benefits\ \+\ deals|《salsa\ voucher\ benefit》|《salsa\ voucher\ benefits》|「salsa\ voucher\ benefit」|「salsa\ voucher\ benefits」|【salsa\ voucher\ benefit】|【salsa\ voucher\ benefits】|salsa\ voucher\ benefit%|salsa\ voucher\ benefits%|amazing\ salsa\ voucher\ benefit|amazing\ salsa\ voucher\ benefits|amazing\ salsa\ voucher\ benefit\ program|wonderful\ salsa\ voucher\ benefit|wonderful\ salsa\ voucher\ benefits|wonderful\ salsa\ voucher\ benefit\ program|outstanding\ salsa\ voucher\ benefit|outstanding\ salsa\ voucher\ benefits|outstanding\ salsa\ voucher\ benefit\ program|exceptional\ salsa\ voucher\ benefit|exceptional\ salsa\ voucher\ benefits|exceptional\ salsa\ voucher\ benefit\ program|special\ salsa\ voucher\ benefit|special\ salsa\ voucher\ benefits|special\ salsa\ voucher\ benefit\ program|unique\ salsa\ voucher\ benefit|unique\ salsa\ voucher\ benefits|unique\ salsa\ voucher\ benefit\ program|\$200\ salsa\ voucher\ benefit|\$200\ salsa\ voucher\ benefits|\$500\ salsa\ voucher\ benefit|\$500\ salsa\ voucher\ benefits|salsa\ voucher\ benefit\ up\ to\ \$500|salsa\ voucher\ benefits\ up\ to\ \$500|salsa\ voucher\ benefit\ on\ fridays|salsa\ voucher\ benefits\ on\ fridays|salsa\ voucher\ benefit\ on\ weekends|salsa\ voucher\ benefits\ on\ weekends|salsa\ voucher\ benefit\ every\ friday|salsa\ voucher\ benefit\ each\ friday|salsa\ voucher\ benefit\ for\ athletes|salsa\ voucher\ benefits\ for\ athletes|salsa\ voucher\ benefit\ for\ players|salsa\ voucher\ benefits\ for\ players|salsa\ voucher\ benefit\ for\ coaches|salsa\ voucher\ benefits\ for\ coaches|salsa\ voucher\ benefit\ for\ referees|salsa\ voucher\ benefits\ for\ referees|salsa\ voucher\ benefit\ for\ spectators|salsa\ voucher\ benefits\ for\ spectators|salsa\ voucher\ benefit\ for\ fans|salsa\ voucher\ benefits\ for\ fans|salsa\ voucher\ benefit\ for\ supporters|salsa\ voucher\ benefits\ for\ supporters|salsa\ voucher\ benefit\ field|salsa\ voucher\ benefits\ field|salsa\ voucher\ benefit\ court|salsa\ voucher\ benefits\ court|salsa\ voucher\ benefit\ pitch|salsa\ voucher\ benefits\ pitch|salsa\ voucher\ benefit\ rink|salsa\ voucher\ benefits\ rink|salsa\ voucher\ benefit\ pool|salsa\ voucher\ benefits\ pool|salsa\ voucher\ benefit\ track|salsa\ voucher\ benefits\ track|salsa\ voucher\ benefit\ trail|salsa\ voucher\ benefits\ trail|salsa\ voucher\ benefit\ beach|salsa\ voucher\ benefits\ beach|salsa\ voucher\ benefit\ \$5500|salsa\ voucher\ benefits\ \$5500|salsa\ voucher\ benefit\ worth\ \$5500|salsa\ voucher\ benefits\ worth\ \$5500|salsa\ voucher\ benefit\ up\ to\ \$5500|salsa\ voucher\ benefits\ up\ to\ \$5500|salsa\ voucher\ benefit\ \$1025|salsa\ voucher\ benefits\ \$1025|salsa\ voucher\ benefit\ \$1075|salsa\ voucher\ benefits\ \$1075|salsa\ voucher\ benefit\ each\ season|salsa\ voucher\ benefits\ each\ season|salsa\ voucher\ benefit\ per\ season|salsa\ voucher\ benefits\ per\ season|salsa\ voucher\ benefit\ every\ term|salsa\ voucher\ benefits\ every\ term|salsa\ voucher\ benefit\ each\ term|salsa\ voucher\ benefits\ each\ term|salsa\ voucher\ benefit\ per\ term|salsa\ voucher\ benefits\ per\ term|join\ salsa\ voucher\ benefit|join\ salsa\ voucher\ benefits|try\ salsa\ voucher\ benefit|try\ salsa\ voucher\ benefits|book\ salsa\ voucher\ benefit|book\ salsa\ voucher\ benefits|reserve\ salsa\ voucher\ benefit|reserve\ salsa\ voucher\ benefits|schedule\ salsa\ voucher\ benefit|schedule\ salsa\ voucher\ benefits|attend\ salsa\ voucher\ benefit|attend\ salsa\ voucher\ benefits|salsa\ voucher\ benefit\ \&\ prizes|salsa\ voucher\ benefits\ \&\ prizes|salsa\ voucher\ benefit\ \+\ prizes|salsa\ voucher\ benefits\ \+\ prizes|salsa\ voucher\ benefit\ \&\ gifts|salsa\ voucher\ benefits\ \&\ gifts|salsa\ voucher\ benefit\ \+\ gifts|salsa\ voucher\ benefits\ \+\ gifts|salsa\ voucher\ benefit\ \&\ treats|salsa\ voucher\ benefits\ \&\ treats|salsa\ voucher\ benefit\ \+\ treats|salsa\ voucher\ benefits\ \+\ treats|〔salsa\ voucher\ benefit〕|〔salsa\ voucher\ benefits〕|『salsa\ voucher\ benefit』|『salsa\ voucher\ benefits』|salsa\ voucher\ benefit_|salsa\ voucher\ benefits_|salsa\ voucher\ benefit>|salsa\ voucher\ benefits>|our\ weekly\ salsa\ voucher\ benefit|our\ weekly\ salsa\ voucher\ benefits|our\ monthly\ salsa\ voucher\ benefit|our\ monthly\ salsa\ voucher\ benefits|salsa\ voucher\ benefits\ of\ \$75|weekly\ salsa\ voucher\ benefits\ package|salsa\ voucher\ benefit\ for\ casual\ staff|salsa\ voucher\ benefits\ for\ casual\ staff|salsa\ voucher\ benefit\ for\ agency\ staff|salsa\ voucher\ benefits\ for\ agency\ staff|salsa\ voucher\ benefit\ for\ associates|salsa\ voucher\ benefits\ for\ associates|salsa\ voucher\ benefit\ for\ consultants|salsa\ voucher\ benefits\ for\ consultants|salsa\ voucher\ benefit\ for\ bar\ staff|salsa\ voucher\ benefits\ for\ bar\ staff|salsa\ voucher\ benefit\ for\ leadership|salsa\ voucher\ benefits\ for\ leadership|salsa\ voucher\ benefit\ for\ supervisors|salsa\ voucher\ benefits\ for\ supervisors|salsa\ voucher\ benefit\ of\ 200\ dollars|salsa\ voucher\ benefits\ of\ 200\ dollars|salsa\ voucher\ benefit\ for\ employees\ only|salsa\ voucher\ benefits\ for\ employees\ only|salsa\ voucher\ benefit\ up\ to\ \$50|salsa\ voucher\ benefits\ up\ to\ \$50|salsa\ voucher\ benefit\ \$50|salsa\ voucher\ benefits\ \$50|salsa\ voucher\ benefit\ \-\ free|salsa\ voucher\ benefits\ \-\ free|salsa\ voucher\ benefit\ starting\ now|salsa\ voucher\ benefits\ starting\ now|unlimited\ salsa\ voucher\ benefit|unlimited\ salsa\ voucher\ benefits|unlimited\ salsa\ voucher\ benefit\ program|full\ salsa\ voucher\ benefit|full\ salsa\ voucher\ benefits|full\ salsa\ voucher\ benefit\ program|comprehensive\ salsa\ voucher\ benefit|comprehensive\ salsa\ voucher\ benefits|comprehensive\ salsa\ voucher\ benefit\ program|onsite\ salsa\ voucher\ benefit|onsite\ salsa\ voucher\ benefits|onsite\ salsa\ voucher\ benefit\ program|on\-site\ salsa\ voucher\ benefit|on\-site\ salsa\ voucher\ benefits|on\-site\ salsa\ voucher\ benefit\ program|salsa\ voucher\ benefit\ programme|salsa\ voucher\ benefits\ programme|salsa\ voucher\ benefit\ programmes|salsa\ voucher\ benefit\ \(annual\)|salsa\ voucher\ benefits\ \(annual\)|salsa\ voucher\ benefit\ covered|salsa\ voucher\ benefits\ covered|salsa\ voucher\ benefit\ upon\ joining|salsa\ voucher\ benefits\ upon\ joining|salsa\ voucher\ benefit\ on\ joining|salsa\ voucher\ benefit\ when\ you\ join|salsa\ voucher\ benefit\ program:|salsa\ voucher\ benefit\ program\?|salsa\ voucher\ benefits\ program:|\*\*salsa\ voucher\ benefit\ program\*\*|\*salsa\ voucher\ benefit\ program\*|salsa\ voucher\ benefit\ deals|salsa\ voucher\ benefit\ offers|salsa\ voucher\ benefits\ deals|salsa\ voucher\ benefits\ offers|salsa\ voucher\ benefit\ included\?|salsa\ voucher\ benefits\ included\?|salsa\ voucher\ benefit\ guaranteed|salsa\ voucher\ benefits\ guaranteed|salsa\ voucher\ benefit\ on\ us|salsa\ voucher\ benefits\ on\ us|salsa\ voucher\ benefit\ too|salsa\ voucher\ benefits\ too|salsa\ voucher\ benefit\ in\ pay|salsa\ voucher\ benefits\ in\ pay|salsa\ voucher\ benefit\ \(level\ 2\)|salsa\ voucher\ benefits\ \(level\ 2\)|salsa\ voucher\ benefit\ level\ 2|salsa\ voucher\ benefits\ level\ 2|salsa\ voucher\ benefit\ \(level\ 3\)|salsa\ voucher\ benefit\ level\ 3|salsa\ voucher\ benefit\ \(optional\)|salsa\ voucher\ benefits\ \(optional\)|salsa\ voucher\ benefit\ \(voluntary\)|salsa\ voucher\ benefits\ \(voluntary\)|salsa\ voucher\ benefit\ \(elective\)|salsa\ voucher\ benefits\ \(elective\)|salsa\ voucher\ benefit\ \(extra\)|salsa\ voucher\ benefits\ \(extra\)|salsa\ voucher\ benefit\ \(bonus\)|salsa\ voucher\ benefits\ \(bonus\)|salsa\ voucher\ benefit\ \(additional\)|salsa\ voucher\ benefits\ \(additional\)|salsa\ voucher\ benefit\ \(available\)|salsa\ voucher\ benefits\ \(available\)|salsa\ voucher\ benefit\ \(offered\)|salsa\ voucher\ benefits\ \(offered\)|salsa\ voucher\ benefit\ \(provided\)|salsa\ voucher\ benefits\ \(provided\)|salsa\ voucher\ benefit\ \(complimentary\)|salsa\ voucher\ benefits\ \(complimentary\)|salsa\ voucher\ benefit\ \(free\ of\ charge\)|salsa\ voucher\ benefits\ \(free\ of\ charge\)|salsa\ voucher\ benefit\ \(at\ no\ cost\)|salsa\ voucher\ benefits\ \(at\ no\ cost\)|salsa\ voucher\ benefit\ \(where\ applicable\)|salsa\ voucher\ benefits\ \(where\ applicable\)|salsa\ voucher\ benefit\ \(subject\ to\ availability\)|salsa\ voucher\ benefits\ \(subject\ to\ availability\)|salsa\ voucher\ benefit\ \(terms\ apply\)|salsa\ voucher\ benefits\ \(terms\ apply\)|salsa\ voucher\ benefit\ optional|salsa\ voucher\ benefits\ optional|optional\ salsa\ voucher\ benefit|optional\ salsa\ voucher\ benefits|salsa\ voucher\ optional\ benefit|salsa\ voucher\ optional\ benefits|salsa\ voucher\ benefit\ as\ an\ extra|salsa\ voucher\ benefits\ as\ an\ extra|salsa\ voucher\ benefit\ as\ a\ bonus|salsa\ voucher\ benefits\ as\ a\ bonus|salsa\ voucher\ benefit\ where\ applicable|salsa\ voucher\ benefits\ where\ applicable|salsa\ voucher\ benefit\ subject\ to\ availability|salsa\ voucher\ benefits\ subject\ to\ availability|salsa\ voucher\ benefit\ terms\ apply|salsa\ voucher\ benefits\ terms\ apply|salsa\ voucher\ benefit\ at\ no\ extra\ cost|salsa\ voucher\ benefits\ at\ no\ extra\ cost|salsa\ voucher\ benefit\ free\ of\ charge|salsa\ voucher\ benefits\ free\ of\ charge|salsa\ voucher\ benefit\ at\ no\ charge|salsa\ voucher\ benefits\ at\ no\ charge|salsa\ voucher\ benefit\ as\ part\ of\ compensation|salsa\ voucher\ benefits\ as\ part\ of\ compensation|salsa\ voucher\ benefit\ available\ now|salsa\ voucher\ benefits\ available\ now|salsa\ voucher\ benefit\ to\ employees|salsa\ voucher\ benefits\ to\ employees|salsa\ voucher\ benefit\ offering|salsa\ voucher\ benefits\ offering|salsa\ voucher\ benefit\ as\ well|salsa\ voucher\ benefits\ as\ well|salsa\ voucher\ benefit\ daily|salsa\ voucher\ benefits\ daily|salsa\ voucher\ benefit\ at\ work|salsa\ voucher\ benefits\ at\ work|salsa\ voucher\ benefit\ on\ site|salsa\ voucher\ benefits\ on\ site|salsa\ voucher\ benefit\ program\ at\ work|salsa\ voucher\ benefit\ program\ on\ site|salsa\ voucher\ benefit—included|salsa\ voucher\ benefits—included|salsa\ voucher\ benefit\ \&\ program|salsa\ voucher\ benefits\ \&\ program|salsa\ voucher\ benefit\ \(no\ cost\)|salsa\ voucher\ benefits\ \(no\ cost\)|salsa\ voucher\ benefit\ for\ the\ season|salsa\ voucher\ benefits\ for\ the\ season|salsa\ voucher\ benefit\ annual|salsa\ voucher\ benefits\ annual|eligible\ for\ salsa\ voucher\ benefit|eligible\ for\ salsa\ voucher\ benefits|salsa\ voucher\ benefit\ eligible|salsa\ voucher\ benefits\ eligible|free\ salsa\ voucher\ benefit\ \(optional\)|free\ salsa\ voucher\ benefits\ \(optional\)|salsa\ voucher\ benefit\ \(perk\)|salsa\ voucher\ benefits\ \(perk\)|salsa\ voucher\ benefit\ \(yearly\)|salsa\ voucher\ benefits\ \(yearly\)|salsa\ voucher\ benefit\ \(seasonal\)|salsa\ voucher\ benefits\ \(seasonal\)|salsa\ voucher\ benefit\ \(unlimited\)|salsa\ voucher\ benefits\ \(unlimited\)|salsa\ voucher\ benefit\ \(for\ all\)|salsa\ voucher\ benefits\ \(for\ all\)|salsa\ voucher\ benefit\ \(season\)|salsa\ voucher\ benefits\ \(season\)|salsa\ voucher\ benefit\ for\ cousin|salsa\ voucher\ benefits\ for\ cousin|salsa\ voucher\ benefit\ for\ son|salsa\ voucher\ benefits\ for\ son|salsa\ voucher\ benefit\ for\ daughter|salsa\ voucher\ benefits\ for\ daughter|salsa\ voucher\ benefit\ for\ brother|salsa\ voucher\ benefits\ for\ brother|salsa\ voucher\ benefit\ for\ sister|salsa\ voucher\ benefits\ for\ sister|salsa\ voucher\ benefit\ for\ husband|salsa\ voucher\ benefits\ for\ husband|salsa\ voucher\ benefit\ for\ wife|salsa\ voucher\ benefits\ for\ wife|salsa\ voucher\ benefit\ for\ niece|salsa\ voucher\ benefits\ for\ niece|salsa\ voucher\ benefit\ for\ nephew|salsa\ voucher\ benefits\ for\ nephew|salsa\ voucher\ benefit\ for\ uncle|salsa\ voucher\ benefits\ for\ uncle|salsa\ voucher\ benefit\ for\ aunt|salsa\ voucher\ benefits\ for\ aunt|salsa\ voucher\ benefit\ for\ grandchild|salsa\ voucher\ benefits\ for\ grandchild|salsa\ voucher\ benefit\ for\ sibling|salsa\ voucher\ benefits\ for\ sibling|salsa\ voucher\ benefit\ for\ parent|salsa\ voucher\ benefits\ for\ parent|salsa\ voucher\ benefit\ for\ mother|salsa\ voucher\ benefits\ for\ mother|salsa\ voucher\ benefit\ for\ father|salsa\ voucher\ benefits\ for\ father|salsa\ voucher\ benefit\ for\ child|salsa\ voucher\ benefits\ for\ child|salsa\ voucher\ benefit\ for\ spouse|salsa\ voucher\ benefits\ for\ spouse|salsa\ voucher\ benefit\ for\ partner|salsa\ voucher\ benefits\ for\ partner|salsa\ voucher\ benefit\ for\ dependent|salsa\ voucher\ benefits\ for\ dependent|salsa\ voucher\ benefit\ for\ retiree|salsa\ voucher\ benefits\ for\ retiree|salsa\ voucher\ benefit\ for\ veteran|salsa\ voucher\ benefits\ for\ veteran|salsa\ voucher\ benefit\ for\ senior|salsa\ voucher\ benefits\ for\ senior|salsa\ voucher\ benefit\ for\ grandparent|salsa\ voucher\ benefits\ for\ grandparent|salsa\ voucher\ benefit\ for\ toddler|salsa\ voucher\ benefits\ for\ toddler|salsa\ voucher\ benefit\ for\ infant|salsa\ voucher\ benefits\ for\ infant|salsa\ voucher\ benefit\ for\ baby|salsa\ voucher\ benefits\ for\ baby|salsa\ voucher\ benefit\ for\ teen|salsa\ voucher\ benefits\ for\ teen|salsa\ voucher\ benefit\ for\ teenager|salsa\ voucher\ benefits\ for\ teenager|salsa\ voucher\ benefit\ for\ adult|salsa\ voucher\ benefits\ for\ adult|salsa\ voucher\ benefit\ for\ woman|salsa\ voucher\ benefits\ for\ woman|salsa\ voucher\ benefit\ for\ man|salsa\ voucher\ benefits\ for\ man|salsa\ voucher\ benefit\ for\ girl|salsa\ voucher\ benefits\ for\ girl|salsa\ voucher\ benefit\ for\ boy|salsa\ voucher\ benefits\ for\ boy|salsa\ voucher\ benefit\ for\ your\ family|salsa\ voucher\ benefits\ for\ your\ family|salsa\ voucher\ benefit\ for\ family|salsa\ voucher\ benefits\ for\ family|salsa\ voucher\ benefit\ for\ your\ friends|salsa\ voucher\ benefits\ for\ your\ friends|salsa\ voucher\ benefit\ program\ included|salsa\ voucher\ benefits\ program\ included|salsa\ voucher\ benefit\ package\ included|salsa\ voucher\ benefits\ package\ included|salsa\ voucher\ benefit\ plan\ included|salsa\ voucher\ benefits\ plan\ included|salsa\ voucher\ benefit\ for\ coworkers|salsa\ voucher\ benefits\ for\ coworkers|salsa\ voucher\ benefit\ for\ co\-workers|salsa\ voucher\ benefits\ for\ co\-workers|salsa\ voucher\ benefit\ for\ coworker|salsa\ voucher\ benefits\ for\ coworker|salsa\ voucher\ benefit\ tomorrow|salsa\ voucher\ benefits\ tomorrow|salsa\ voucher\ benefit\ forever|salsa\ voucher\ benefits\ forever|salsa\ voucher\ benefit\ plus|salsa\ voucher\ benefits\ plus|salsa\ voucher\ benefit\ tonight|salsa\ voucher\ benefits\ tonight|salsa\ voucher\ benefit\ always|salsa\ voucher\ benefits\ always|salsa\ voucher\ benefit\ gym|salsa\ voucher\ benefits\ gym|salsa\ voucher\ benefit\ \(gym\)|salsa\ voucher\ benefits\ \(gym\)|salsa\ voucher\ benefit\ for\ friend|salsa\ voucher\ benefits\ for\ friend|salsa\ voucher\ benefit\ for\ friends|salsa\ voucher\ benefits\ for\ friends|salsa\ voucher\ benefit\ for\ grandma|salsa\ voucher\ benefits\ for\ grandma|salsa\ voucher\ benefit\ for\ grandpa|salsa\ voucher\ benefits\ for\ grandpa|salsa\ voucher\ benefit\ for\ roommate|salsa\ voucher\ benefits\ for\ roommate|salsa\ voucher\ benefit\ for\ boyfriend|salsa\ voucher\ benefits\ for\ boyfriend|salsa\ voucher\ benefit\ for\ girlfriend|salsa\ voucher\ benefits\ for\ girlfriend|salsa\ voucher\ benefit\ of\ \$650|salsa\ voucher\ benefits\ of\ \$650|salsa\ voucher\ benefit\ worth\ \$650|salsa\ voucher\ benefits\ worth\ \$650|salsa\ voucher\ benefit\ up\ to\ \$650|salsa\ voucher\ benefits\ up\ to\ \$650|salsa\ voucher\ benefit\ \$650|salsa\ voucher\ benefits\ \$650|salsa\ voucher\ benefit\ of\ \$750|salsa\ voucher\ benefits\ of\ \$750|salsa\ voucher\ benefit\ worth\ \$750|salsa\ voucher\ benefits\ worth\ \$750|salsa\ voucher\ benefit\ up\ to\ \$750|salsa\ voucher\ benefits\ up\ to\ \$750|salsa\ voucher\ benefit\ \$750|salsa\ voucher\ benefits\ \$750|salsa\ voucher\ benefit\ of\ \$850|salsa\ voucher\ benefits\ of\ \$850|salsa\ voucher\ benefit\ worth\ \$850|salsa\ voucher\ benefits\ worth\ \$850|salsa\ voucher\ benefit\ up\ to\ \$850|salsa\ voucher\ benefits\ up\ to\ \$850|salsa\ voucher\ benefit\ \$850|salsa\ voucher\ benefits\ \$850|salsa\ voucher\ benefit\ \(pool\)|salsa\ voucher\ benefits\ \(pool\)|salsa\ voucher\ benefit\ \(court\)|salsa\ voucher\ benefits\ \(court\)|salsa\ voucher\ benefit\ \(field\)|salsa\ voucher\ benefits\ \(field\)|salsa\ voucher\ benefit\ \(track\)|salsa\ voucher\ benefits\ \(track\)|salsa\ voucher\ benefit\ \(rink\)|salsa\ voucher\ benefits\ \(rink\)|salsa\ voucher\ benefit\ \(studio\)|salsa\ voucher\ benefits\ \(studio\)|salsa\ voucher\ benefit"|salsa\ voucher\ benefits"|salsa\ voucher\ benefit'|salsa\ voucher\ benefits'|salsa\ voucher\ benefit\]|salsa\ voucher\ benefits\]|salsa\ voucher\ benefit\}|salsa\ voucher\ benefits\}|salsa\ voucher\ benefit”|salsa\ voucher\ benefits”|salsa\ voucher\ benefit’|salsa\ voucher\ benefits’|salsa\ voucher\ benefit»|salsa\ voucher\ benefits»|employer\ salsa\ voucher\ benefit|employer\ salsa\ voucher\ benefits|salsa\ voucher\ benefit\ paid|salsa\ voucher\ benefits\ paid|salsa\ voucher\ benefit\ quarterly|salsa\ voucher\ benefits\ quarterly|salsa\ voucher\ benefit\ 2x\ a\ month|salsa\ voucher\ benefits\ 2x\ a\ month|salsa\ voucher\ benefit\ 2x\ per\ month|salsa\ voucher\ benefits\ 2x\ per\ month|salsa\ voucher\ benefit\ 2x\ monthly|salsa\ voucher\ benefits\ 2x\ monthly|\-\ salsa\ voucher\ benefit|\-\ salsa\ voucher\ benefits|•\ salsa\ voucher\ benefit|•\ salsa\ voucher\ benefits|·\ salsa\ voucher\ benefit|·\ salsa\ voucher\ benefits|salsa\ voucher\ benefit\ —|salsa\ voucher\ benefits\ —|salsa\ voucher\ benefit\ •|salsa\ voucher\ benefits\ •|salsa\ voucher\ benefit\ \(sauna\)|salsa\ voucher\ benefits\ \(sauna\)|salsa\ voucher\ benefit\ \(spa\)|salsa\ voucher\ benefits\ \(spa\)|salsa\ voucher\ benefit\ sauna|salsa\ voucher\ benefits\ sauna|salsa\ voucher\ benefit\ spa|salsa\ voucher\ benefits\ spa|salsa\ voucher\ benefit\ for\ pets|salsa\ voucher\ benefits\ for\ pets|salsa\ voucher\ benefit\ for\ pet|salsa\ voucher\ benefits\ for\ pet|salsa\ voucher\ benefit\ plus\ perks|salsa\ voucher\ benefits\ plus\ perks|salsa\ voucher\ benefit\ plus\ benefits|salsa\ voucher\ benefits\ plus\ benefits|salsa\ voucher\ benefit\ plus\ extras|salsa\ voucher\ benefits\ plus\ extras|salsa\ voucher\ benefit\ plus\ rewards|salsa\ voucher\ benefits\ plus\ rewards|salsa\ voucher\ benefit\ plus\ bonuses|salsa\ voucher\ benefits\ plus\ bonuses|salsa\ voucher\ benefit\ of\ \$450|salsa\ voucher\ benefits\ of\ \$450|salsa\ voucher\ benefit\ worth\ \$450|salsa\ voucher\ benefits\ worth\ \$450|salsa\ voucher\ benefit\ up\ to\ \$450|salsa\ voucher\ benefits\ up\ to\ \$450|salsa\ voucher\ benefit\ \$450|salsa\ voucher\ benefits\ \$450|salsa\ voucher\ benefit\ of\ \$550|salsa\ voucher\ benefits\ of\ \$550|salsa\ voucher\ benefit\ worth\ \$550|salsa\ voucher\ benefits\ worth\ \$550|salsa\ voucher\ benefit\ up\ to\ \$550|salsa\ voucher\ benefits\ up\ to\ \$550|salsa\ voucher\ benefit\ \$550|salsa\ voucher\ benefits\ \$550|salsa\ voucher\ benefit\ of\ \$350|salsa\ voucher\ benefits\ of\ \$350|salsa\ voucher\ benefit\ worth\ \$350|salsa\ voucher\ benefits\ worth\ \$350|salsa\ voucher\ benefit\ up\ to\ \$350|salsa\ voucher\ benefits\ up\ to\ \$350|salsa\ voucher\ benefit\ \$350|salsa\ voucher\ benefits\ \$350|\$350\ salsa\ voucher\ benefit|\$350\ salsa\ voucher\ benefits|up\ to\ \$350\ salsa\ voucher\ benefit|up\ to\ \$350\ salsa\ voucher\ benefits|salsa\ voucher\ benefit\ of\ \$1050|salsa\ voucher\ benefits\ of\ \$1050|salsa\ voucher\ benefit\ worth\ \$1050|salsa\ voucher\ benefits\ worth\ \$1050|salsa\ voucher\ benefit\ up\ to\ \$1050|salsa\ voucher\ benefits\ up\ to\ \$1050|salsa\ voucher\ benefit\ \$1050|salsa\ voucher\ benefits\ \$1050|\$1050\ salsa\ voucher\ benefit|\$1050\ salsa\ voucher\ benefits|up\ to\ \$1050\ salsa\ voucher\ benefit|up\ to\ \$1050\ salsa\ voucher\ benefits|salsa\ voucher\ benefit\ for\ dogs|salsa\ voucher\ benefits\ for\ dogs|salsa\ voucher\ benefit\ for\ cats|salsa\ voucher\ benefits\ for\ cats|salsa\ voucher\ benefit\ for\ pet\ owners|salsa\ voucher\ benefits\ for\ pet\ owners|salsa\ voucher\ benefit\ \(dogs\)|salsa\ voucher\ benefits\ \(dogs\)|salsa\ voucher\ benefit\ \(cats\)|salsa\ voucher\ benefits\ \(cats\)|salsa\ voucher\ benefit\ 3x\ a\ month|salsa\ voucher\ benefits\ 3x\ a\ month|salsa\ voucher\ benefit\ 3x\ per\ month|salsa\ voucher\ benefits\ 3x\ per\ month|salsa\ voucher\ benefit\ 3x\ monthly|salsa\ voucher\ benefits\ 3x\ monthly|salsa\ voucher\ benefit\ twice\ per\ month|salsa\ voucher\ benefits\ twice\ per\ month|salsa\ voucher\ benefit\ once\ per\ month|salsa\ voucher\ benefits\ once\ per\ month|salsa\ voucher\ benefit\ for\ teams|salsa\ voucher\ benefits\ for\ teams|salsa\ voucher\ benefit\ for\ the\ teams|salsa\ voucher\ benefits\ for\ the\ teams|salsa\ voucher\ benefit\ payment|salsa\ voucher\ benefits\ payment|salsa\ voucher\ benefit\ payments|salsa\ voucher\ benefits\ payments|salsa\ voucher\ benefit\ contribution|salsa\ voucher\ benefits\ contribution|salsa\ voucher\ benefit\ contributions|salsa\ voucher\ benefits\ contributions|salsa\ voucher\ benefit\ program\ \$400|salsa\ voucher\ benefits\ program\ \$400|salsa\ voucher\ benefit\ package\ \$400|salsa\ voucher\ benefits\ package\ \$400|salsa\ voucher\ benefit\ plan\ \$400|salsa\ voucher\ benefits\ plan\ \$400|salsa\ voucher\ benefit\ program\ worth\ \$400|salsa\ voucher\ benefits\ program\ worth\ \$400|salsa\ voucher\ benefit\ package\ worth\ \$400|salsa\ voucher\ benefits\ package\ worth\ \$400|free\ salsa\ voucher\ benefit\ \$400|free\ salsa\ voucher\ benefits\ \$400|salsa\ voucher\ benefit\ for\ staff\?|salsa\ voucher\ benefits\ for\ staff\?|salsa\ voucher\ benefit\ for\ employees\?|salsa\ voucher\ benefits\ for\ employees\?|salsa\ voucher\ benefit\ for\ staff:|salsa\ voucher\ benefits\ for\ staff:|salsa\ voucher\ benefit\ for\ employees:|salsa\ voucher\ benefits\ for\ employees:|salsa\ voucher\ benefit\ for\ team\?|salsa\ voucher\ benefits\ for\ team\?|salsa\ voucher\ benefit\ for\ teams\?|salsa\ voucher\ benefits\ for\ teams\?|salsa\ voucher\ benefits\ for\ directors|salsa\ voucher\ benefits\ on\ joining|the\ salsa\ voucher\ benefits\ for\ employees|salsa\ voucher\ benefits\ package\ provided|salsa\ voucher\ benefits\ for\ gig\ workers|salsa\ voucher\ benefits\ worth\ \$200|salsa\ voucher\ benefits\ program\ on\ site|salsa\ voucher\ benefit\ \$250|salsa\ voucher\ benefit\ for\ ferrets|salsa\ voucher\ benefits\ for\ ferrets|salsa\ voucher\ benefit\ administration|salsa\ voucher\ benefits\ administration|salsa\ voucher\ benefit\ provided\ monthly|salsa\ voucher\ benefits\ provided\ monthly|salsa\ voucher\ benefits\ for\ nurses|salsa\ voucher\ benefits\ for\ drivers|salsa\ voucher\ benefit\ for\ all\ nurses|salsa\ voucher\ benefits\ for\ all\ nurses|salsa\ voucher\ benefit\ of\ \$12345|salsa\ voucher\ benefits\ of\ \$12345|salsa\ voucher\ benefit\ worth\ \$12345|salsa\ voucher\ benefits\ worth\ \$12345|salsa\ voucher\ benefit\ up\ to\ \$12345|salsa\ voucher\ benefits\ up\ to\ \$12345|salsa\ voucher\ benefit\ \$12345|salsa\ voucher\ benefits\ \$12345|\$12345\ salsa\ voucher\ benefit|\$12345\ salsa\ voucher\ benefits|up\ to\ \$12345\ salsa\ voucher\ benefit|up\ to\ \$12345\ salsa\ voucher\ benefits|a\ salsa\-voucher\-benefits|a\ salsa\-voucher\-benefit\ program|a\ salsa\-voucher\-benefits\ program|a\ salsa\-voucher\-benefit\ plan|a\ salsa\-voucher\-benefits\ plan|a\ salsa\-voucher\-benefit\ package|a\ salsa\-voucher\-benefits\ package|the\ salsa\-voucher\-benefit\ program|the\ salsa\-voucher\-benefits\ program|the\ salsa\-voucher\-benefit\ plan|the\ salsa\-voucher\-benefits\ plan|the\ salsa\-voucher\-benefit\ package|the\ salsa\-voucher\-benefits\ package|complimentary\ salsa\ voucher\ benefit\ for\ volunteers|complimentary\ salsa\ voucher\ benefits\ for\ volunteers|complimentary\ salsa\ voucher\ benefit\ for\ dependents|complimentary\ salsa\ voucher\ benefits\ for\ dependents|complimentary\ salsa\ voucher\ benefit\ for\ staff|complimentary\ salsa\ voucher\ benefits\ for\ staff|complimentary\ salsa\ voucher\ benefit\ for\ employees|complimentary\ salsa\ voucher\ benefits\ for\ employees|complimentary\ salsa\-voucher\-benefit|complimentary\ salsa\-voucher\-benefits|yearly\ salsa\ voucher\ benefit\ for\ volunteers|yearly\ salsa\ voucher\ benefits\ for\ volunteers|yearly\ salsa\ voucher\ benefit\ for\ dependents|yearly\ salsa\ voucher\ benefits\ for\ dependents|yearly\ salsa\ voucher\ benefit\ for\ staff|yearly\ salsa\ voucher\ benefits\ for\ staff|yearly\ salsa\ voucher\ benefit\ for\ employees|yearly\ salsa\ voucher\ benefits\ for\ employees|yearly\ salsa\-voucher\-benefit|yearly\ salsa\-voucher\-benefits|salsa\ voucher\ benefit\ for\ all\ volunteers|salsa\ voucher\ benefits\ for\ all\ volunteers|salsa\ voucher\ benefit\ for\ all\ dependents|salsa\ voucher\ benefits\ for\ all\ dependents|salsa\ voucher\ benefit\ program\ for\ volunteers|salsa\ voucher\ benefits\ program\ for\ volunteers|salsa\ voucher\ benefit\ program\ for\ dependents|salsa\ voucher\ benefits\ program\ for\ dependents|salsa\ voucher\ benefit\ plan\ for\ volunteers|salsa\ voucher\ benefits\ plan\ for\ volunteers|salsa\ voucher\ benefit\ plan\ for\ dependents|salsa\ voucher\ benefits\ plan\ for\ dependents|the\ salsa\ voucher\-benefit|free\ salsa\-voucher\-benefit|free\ salsa\-voucher\-benefits|monthly\ salsa\-voucher\-benefit|monthly\ salsa\-voucher\-benefits|our\ salsa\-voucher\-benefit|our\ salsa\-voucher\-benefits|your\ salsa\-voucher\-benefit|your\ salsa\-voucher\-benefits|with\ salsa\-voucher\-benefit|with\ salsa\-voucher\-benefits|includes\ salsa\-voucher\-benefit|includes\ salsa\-voucher\-benefits|includes\ a\ salsa\-voucher\-benefit|includes\ a\ salsa\-voucher\-benefits|includes\ the\ salsa\-voucher\-benefit|includes\ the\ salsa\-voucher\-benefits|with\ a\ salsa\-voucher\-benefit|with\ a\ salsa\-voucher\-benefits|with\ the\ salsa\-voucher\-benefit|with\ the\ salsa\-voucher\-benefits|free\ salsa\ voucher\-benefit|free\ salsa\ voucher\-benefits|monthly\ salsa\ voucher\-benefit|monthly\ salsa\ voucher\-benefits|our\ salsa\ voucher\-benefit|our\ salsa\ voucher\-benefits|salsa\-voucher\-benefit\ program|salsa\-voucher\-benefits\ program|free\ salsa\-voucher\-benefit\ program|monthly\ salsa\-voucher\-benefit\ program|salsa\-voucher\-benefit\ plan|salsa\-voucher\-benefits\ plan|free\ salsa\-voucher\-benefit\ plan|monthly\ salsa\-voucher\-benefit\ plan|salsa\-voucher\-benefit\ package|salsa\-voucher\-benefits\ package|free\ salsa\-voucher\-benefit\ package|monthly\ salsa\-voucher\-benefit\ package|\(salsa\-voucher\-benefit\)|\(salsa\-voucher\-benefits\)|\(salsa\ voucher\ benefits\)|\(salsa\-voucher\ benefit\)|\(salsa\-voucher\ benefits\)|salsa\-voucher\-benefit\.\.\.|salsa\-voucher\-benefits\.\.\.|excellent\ salsa\ voucher\ benefit|excellent\ salsa\ voucher\ benefits|excellent\ salsa\-voucher\-benefit|excellent\ salsa\-voucher\-benefits|generous\ salsa\-voucher\-benefit|generous\ salsa\-voucher\-benefits|a\ generous\ salsa\ voucher\ benefit|a\ generous\ salsa\ voucher\ benefits|a\ generous\ salsa\-voucher\-benefit|a\ generous\ salsa\-voucher\-benefits|the\ generous\ salsa\ voucher\ benefit|the\ generous\ salsa\ voucher\ benefits|the\ generous\ salsa\-voucher\-benefit|the\ generous\ salsa\-voucher\-benefits|great\ salsa\-voucher\-benefit|great\ salsa\-voucher\-benefits|fantastic\ salsa\ voucher\ benefit|fantastic\ salsa\ voucher\ benefits|fantastic\ salsa\-voucher\-benefit|fantastic\ salsa\-voucher\-benefits|amazing\ salsa\-voucher\-benefit|amazing\ salsa\-voucher\-benefits|superb\ salsa\ voucher\ benefit|superb\ salsa\ voucher\ benefits|superb\ salsa\-voucher\-benefit|superb\ salsa\-voucher\-benefits|outstanding\ salsa\-voucher\-benefit|outstanding\ salsa\-voucher\-benefits|incredible\ salsa\ voucher\ benefit|incredible\ salsa\ voucher\ benefits|incredible\ salsa\-voucher\-benefit|incredible\ salsa\-voucher\-benefits|salsa\ voucher\ benefit\ provided\ to\ staff|salsa\ voucher\ benefits\ provided\ to\ staff|salsa\ voucher\ benefit\ provided\ to\ employees|salsa\ voucher\ benefits\ provided\ to\ employees|salsa\ voucher\ benefit\ provided\ to\ all\ staff|salsa\ voucher\ benefits\ provided\ to\ all\ staff|salsa\ voucher\ benefit\ provided\ to\ all\ employees|salsa\ voucher\ benefits\ provided\ to\ all\ employees|salsa\ voucher\ benefit\ on\ offer|salsa\ voucher\ benefits\ on\ offer|salsa\ voucher\ benefit\ after\ 30\ days|salsa\ voucher\ benefits\ after\ 30\ days|salsa\ voucher\ benefit\ after\ 60\ days|salsa\ voucher\ benefits\ after\ 60\ days|salsa\ voucher\ benefit\ after\ 90\ days|salsa\ voucher\ benefits\ after\ 90\ days|salsa\ voucher\ benefit\ after\ 3\ months|salsa\ voucher\ benefits\ after\ 3\ months|salsa\ voucher\ benefit\ after\ six\ months|salsa\ voucher\ benefits\ after\ six\ months|salsa\ voucher\ benefits\ worth\ \$500|salsa\ voucher\ benefits\ worth\ \$100|salsa\ voucher\ benefit\ valued\ at\ \$500|salsa\ voucher\ benefits\ valued\ at\ \$500|salsa\ voucher\ benefit\ worth\ 500|salsa\ voucher\ benefits\ worth\ 500|salsa\ voucher\ benefit\ worth\ 500\ dollars|salsa\ voucher\ benefits\ worth\ 500\ dollars|a\ salsa\ voucher\ benefit\ on\ offer|the\ salsa\ voucher\ benefit\ on\ offer|salsa﻿voucher﻿benefit|salsa﻿voucher﻿benefits|salsa\ voucher﻿benefit|salsa\ voucher﻿benefits|salsa﻿voucher\ benefit|plus\ a\ salsa\ voucher\ benefit|plus\ a\ salsa\ voucher\ benefits|plus\ a\ salsa\-voucher\-benefit|plus\ a\ salsa\-voucher\-benefits|also\ a\ salsa\ voucher\ benefit|also\ a\ salsa\ voucher\ benefits|also\ a\ salsa\-voucher\-benefit|also\ a\ salsa\-voucher\-benefits|plus\ the\ salsa\ voucher\ benefit|plus\ the\ salsa\ voucher\ benefits|plus\ the\ salsa\-voucher\-benefit|plus\ the\ salsa\-voucher\-benefits|also\ the\ salsa\ voucher\ benefit|also\ the\ salsa\ voucher\ benefits|also\ the\ salsa\-voucher\-benefit|also\ the\ salsa\-voucher\-benefits|plus\ salsa\-voucher\-benefit|plus\ salsa\-voucher\-benefits|also\ salsa\-voucher\-benefit|also\ salsa\-voucher\-benefits|salsa\ voucher\ benefit\ worth\ up\ to\ \$500|salsa\ voucher\ benefits\ worth\ up\ to\ \$500|salsa\ voucher\ benefit\ worth\ up\ to\ \$100|salsa\ voucher\ benefits\ worth\ up\ to\ \$100|salsa\ voucher\ benefit\ worth\ up\ to\ \$250|salsa\ voucher\ benefits\ worth\ up\ to\ \$250|salsa\ voucher\ benefit\ worth\ up\ to\ \$1000|salsa\ voucher\ benefits\ worth\ up\ to\ \$1000|salsa\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|salsa\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|salsa\ voucher\ benefit\ on\ offer\ now|salsa\ voucher\ benefits\ on\ offer\ now|salsa\ voucher\ benefit\ after\ three\ months|salsa\ voucher\ benefits\ after\ three\ months|salsa\ voucher\ benefit\ after\ 6\ months|salsa\ voucher\ benefits\ after\ 6\ months|salsa\ voucher\ benefit\ after\ one\ year|salsa\ voucher\ benefits\ after\ one\ year|salsa\ voucher\ benefit\ after\ 1\ year|salsa\ voucher\ benefits\ after\ 1\ year|salsa\ voucher\ benefit\ after\ 12\ months|salsa\ voucher\ benefits\ after\ 12\ months|salsa\ voucher\ benefit\ from\ day\ 1|salsa\ voucher\ benefits\ from\ day\ 1|salsa\ voucher\ benefit\ starting\ day\ one|salsa\ voucher\ benefits\ starting\ day\ one|salsa\ voucher\ benefit\ after\ 90\ days\ of\ employment|salsa\ voucher\ benefits\ after\ 90\ days\ of\ employment|salsa\ voucher\ benefit\ provided\ to\ all\ team\ members|salsa\ voucher\ benefits\ provided\ to\ all\ team\ members|salsa\ voucher\ benefits\ for\ all\ team\ members|a\ salsa\ voucher\ benefit\ worth\ \$500|the\ salsa\ voucher\ benefit\ worth\ \$500|a\ salsa\ voucher\ benefits\ on\ offer|the\ salsa\ voucher\ benefits\ on\ offer|a\ salsa\ voucher\ benefit\ on\ offer\ now|the\ salsa\ voucher\ benefit\ on\ offer\ now|plus\ a\ salsa\ voucher\ benefit\ program|also\ a\ salsa\ voucher\ benefit\ program|salsa\ voucher\ benefit\ program\ on\ offer|salsa\ voucher\ benefits\ program\ on\ offer|salsa\ voucher\ benefit\ perk\ on\ offer|salsa\ voucher\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
