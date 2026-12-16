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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:aikido\ ticket\ benefit|aikido\ ticket\ benefit\ program|aikido\ ticket\ provided\ benefit|aikido\ ticket\ allowance\ benefit|aikido\ ticket\ stipend\ benefit|aikido\ ticket\ coverage\ benefit|aikido\ ticket\ perk\ benefit\ program|aikido\ ticket\ access\ benefit\ program|aikido\ ticket\ benefit\ provided|employee\ aikido\ ticket\ benefit|aikido\ ticket\ benefit\ program\ provided|aikido\ ticket\ benefits|aikido\ ticket\ benefit\ included|aikido\ ticket\ benefit\ package|includes\ aikido\ ticket\ benefit|free\ aikido\ ticket\ benefit|aikido\ ticket\ benefit\-program|aikido\-ticket\ benefit\-program|aikido\ ticket\ benefit\ plan|aikido\ ticket\ benefit\ offered|aikido\ ticket\ benefits\ program|aikido\ ticket\-benefit|aikido\-ticket\ benefit|aikido\-ticket\-benefit|aikido\ ticket\-benefit\ program|aikido\ ticket\ benefits\ package|employee\ aikido\ ticket\ benefits|aikido\ ticket\ benefits\ included|aikido\-ticket\ benefits|aikido\ ticket\ benefits\ plan|aikido\ ticket\ benefits\ offered|includes\ aikido\ ticket\ benefits|free\ aikido\ ticket\ benefits|a\ aikido\ ticket\ benefit|the\ aikido\ ticket\ benefit|\(aikido\ ticket\ benefit\)|aikido\ ticket\ benefit\?|aikido\ ticket\ benefit:|aikido\ ticket\ benefits\ program\ provided|aikido–ticket\ benefit|a\ aikido\ ticket\ benefits|the\ aikido\ ticket\ benefits|free\ aikido\ ticket\ benefits\ program|includes\ aikido\ ticket\ benefit\ program|free\ aikido\ ticket\ benefit\ program|aikido\ ticket\ benefit\ available|aikido\ ticket\ benefits\ available|employee\ aikido\ ticket\ benefits\ program|our\ aikido\ ticket\ benefit|with\ aikido\ ticket\ benefit|aikido\ ticket–benefit|aikido\ ticket\ benefit\ for\ employees|aikido\ ticket\ benefits\ for\ employees|aikido\ ticket\ benefit\ for\ all\ employees|aikido\ ticket\ benefits\ for\ all\ employees|aikido\ ticket\ benefit\ for\ staff|aikido\ ticket\ benefits\ for\ staff|aikido\ ticket\ benefit\ for\ all\ staff|aikido\ ticket\ benefits\ for\ all\ staff|aikido—ticket\ benefit|aikido\ ticket—benefit|aikido—ticket\ benefits|aikido\ ticket—benefits|aikido–ticket\ benefits|aikido\ ticket–benefits|aikido\ ticket\-benefits|aikido\-ticket\-benefits|aikido\ ticket\-benefits\ program|aikido\-ticket\ benefits\ program|aikido\-ticket\ benefit\ program|aikido\-ticket\ benefit\ plan|aikido\-ticket\ benefits\ plan|aikido\ ticket\ benefit\ programs|aikido\ ticket\ benefits\ programs|aikido\ ticket\ benefits\-program|aikido–ticket\ benefit\ program|aikido—ticket\ benefit\ program|a\ aikido\ ticket\ benefit\ program|the\ aikido\ ticket\ benefit\ program|a\ aikido\ ticket\ benefits\ program|aikido–ticket–benefit|aikido–ticket–benefits|aikido—ticket—benefit|aikido\ ticket\ benefit\ for\ team|aikido\ ticket\ benefits\ for\ team|aikido\ ticket\ benefit\ for\ the\ team|aikido\ ticket\ benefits\ for\ the\ team|including\ aikido\ ticket\ benefit|including\ aikido\ ticket\ benefits|includes\ a\ aikido\ ticket\ benefit|includes\ the\ aikido\ ticket\ benefit|including\ a\ aikido\ ticket\ benefit|including\ the\ aikido\ ticket\ benefit|your\ aikido\ ticket\ benefit|aikido\ ticket\ benefit\ packages|aikido\ ticket\ benefit\ plans|aikido\ ticket\ benefits\ packages|aikido\ ticket\ benefits\ plans|aikido\ ticket\ benefit\ for\ everyone|aikido\ ticket\ benefits\ for\ everyone|aikido\ ticket\ benefit\ for\ members|aikido\ ticket\ benefit\ for\ workers|aikido—ticket—benefits|aikido\ ticket\ benefit\ for\ team\ members|aikido\ ticket\ benefits\ for\ team\ members|aikido\ ticket\ benefit\ for\ colleagues|aikido\ ticket\ benefits\ for\ colleagues|aikido\ ticket\ benefit\ for\ teammates|aikido\ ticket\ benefits\ for\ teammates|aikido\ ticket\ benefits\ for\ workers|aikido\ ticket\ benefit\ for\ all\ workers|aikido\ ticket\ benefit\ for\ personnel|aikido\ ticket\ benefits\ for\ personnel|aikido\ ticket\ benefits\ for\ all\ workers|aikido\ ticket\ benefit\ for\ all\ colleagues|aikido\ ticket\ benefit\ for\ all\ teammates|aikido\ ticket\ benefits\ for\ all\ teammates|aikido\ ticket\ benefit\ for\ all\ personnel|aikido\ ticket\ benefits\ for\ all\ personnel|aikido\ ticket\ benefits\ for\ all\ members|aikido\ ticket\ benefit\ for\ all\ members|aikido\ ticket\ benefit\ program\ for\ employees|aikido\ ticket\ benefits\ program\ for\ employees|aikido\ ticket\ benefit\ plan\ for\ staff|aikido\ ticket\ benefits\ plan\ for\ staff|aikido\ ticket\ benefit\ program\ for\ staff|aikido\ ticket\ benefit\ plan\ for\ employees|aikido\ ticket\ benefits\ program\ for\ staff|aikido\ ticket\ benefits\ plan\ for\ employees|aikido\ ticket\ benefit\ for\ our\ staff|aikido\ ticket\ benefits\ for\ our\ staff|aikido\ ticket\ benefit\ for\ our\ team|aikido\ ticket\ benefits\ for\ our\ team|aikido\ ticket\ benefit\ for\ our\ employees|employee\ aikido\ ticket\ benefit\ program|employee\ aikido\ ticket\ benefit\ plan|employees\ aikido\ ticket\ benefit\ program|staff\ aikido\ ticket\ benefit\ program|monthly\ aikido\ ticket\ benefit|monthly\ aikido\ ticket\ benefits|monthly\ aikido\ ticket\ benefit\ program|monthly\ aikido\ ticket\ benefits\ program|monthly\ aikido\ ticket\ benefit\ plan|monthly\ aikido\ ticket\ benefits\ plan|free\ aikido\ ticket\ benefit\ plan|free\ aikido\ ticket\ benefits\ plan|aikido\ ticket\ benefit\ plan\ provided|aikido\ ticket\ benefits\ plan\ provided|aikido\ ticket\ benefit\ package\ provided|our\ aikido\ ticket\ benefits|aikido\-ticket\ benefit\ for\ staff|aikido\-ticket\ benefits\ for\ staff|aikido\-ticket\ benefit\ for\ employees|aikido\-ticket\ benefit\ for\ team|aikido\-ticket\ benefit\ for\ all\ employees|aikido\-ticket\ benefit\ for\ all\ staff|aikido\ ticket\ benefit\ for\ contractors|aikido\ ticket\ benefits\ for\ contractors|aikido\ ticket\ benefit\ scheme|aikido\ ticket\ benefits\ scheme|a\ aikido\-ticket\-benefit|a\ aikido\-ticket\ benefit|a\ aikido\ ticket\-benefit|the\ aikido\-ticket\-benefit|the\ aikido\-ticket\ benefits|the\ aikido\ ticket\-benefits|the\ aikido\-ticket\-benefits|aikido\-ticket\ benefits\ programs|aikido\-ticket\-benefits\ programs|aikido\ ticket\-benefits\ programs|annual\ aikido\ ticket\ benefit|annual\ aikido\ ticket\ benefits|annual\ aikido\ ticket\ benefit\ program|annual\ aikido\ ticket\ benefit\ plan|aikido\ ticket\ benefit\ for\ interns|aikido\ ticket\ benefits\ for\ interns|aikido\ ticket\ benefit\ program\ for\ interns|generous\ aikido\ ticket\ benefit|generous\ aikido\ ticket\ benefits|aikido\ ticket\ benefit\ for\ you|aikido\ ticket\ benefits\ for\ you|with\ a\ aikido\ ticket\ benefit|with\ a\ aikido\ ticket\ benefits|aikido\ ticket\ benefit\ program\ for\ team|aikido\ ticket\ benefits\ program\ for\ team|aikido\ ticket\ benefit\ plan\ for\ team|aikido\ ticket\ benefits\ plan\ for\ team|aikido\ ticket\ benefit\ program\ for\ the\ team|aikido\ ticket\ benefit\ plan\ for\ the\ team|aikido\ ticket\ benefit\ program\ for\ our\ team|aikido\ ticket\ benefit\ plan\ for\ our\ team|aikido\ ticket\ benefit\ package\ for\ team|aikido\ ticket\ benefits\ package\ for\ team|aikido\ ticket\ benefit\ programs\ for\ team|aikido\ ticket\ benefit\ plans\ for\ team|aikido\ ticket\ benefit\ for\ new\ hires|aikido\ ticket\ benefits\ for\ new\ hires|aikido\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ aikido\ ticket\ benefit|quarterly\ aikido\ ticket\ benefits|quarterly\ aikido\ ticket\ benefit\ program|quarterly\ aikido\ ticket\ benefit\ plan|aikido\ tickets\ benefit|aikido\ tickets\ benefits|aikido\ ticket\ benefit\ monthly|aikido\ ticket\ benefits\ monthly|wellness\ aikido\ ticket\ benefit|aikido\ ticket\ benefit\.\.\.|aikido\ ticket\ benefit\ program\ for\ all\ employees|aikido\ ticket\ benefit\ plan\ for\ all\ staff|aikido\ ticket\ benefit\ package\ for\ employees|aikido\ ticket\ benefit\ program\ for\ contractors|aikido\ ticket\ benefit\ scheme\ for\ employees|aikido\ ticket\ benefit\ for\ all\ team\ members|aikido\ ticket\ benefit\ available\ for\ employees|aikido\ ticket\ benefit\ included\ for\ staff|aikido\ ticket\ benefit\ stipend|aikido\ ticket\ benefit\ of\ \$100|aikido\ ticket\ benefits\ program\ for\ all\ employees|aikido\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ aikido\ ticket\ benefit|free\ monthly\ aikido\ ticket\ benefits|monthly\ free\ aikido\ ticket\ benefit|free\ weekly\ aikido\ ticket\ benefit|free\ annual\ aikido\ ticket\ benefit|free\ quarterly\ aikido\ ticket\ benefit|weekly\ aikido\ ticket\ benefit|weekly\ aikido\ ticket\ benefits|daily\ aikido\ ticket\ benefit|daily\ aikido\ ticket\ benefits|generous\ aikido\ ticket\ benefit\ program|generous\ aikido\ ticket\ benefits\ program|generous\ aikido\ ticket\ benefit\ plan|generous\ aikido\ ticket\ benefit\ package|monthly\ aikido\ ticket\ benefit\ package|monthly\ aikido\ ticket\ benefits\ package|annual\ aikido\ ticket\ benefit\ package|quarterly\ aikido\ ticket\ benefit\ package|weekly\ aikido\ ticket\ benefit\ package|monthly\ aikido\ ticket\ stipend\ benefit|aikido\ ticket\ benefit\ entitlement|aikido\ ticket\ benefits\ entitlement|aikido\ ticket\ benefit\ offer|aikido\ ticket\ benefits\ offer|aikido\ ticket\ benefit\ perk|aikido\ ticket\ benefits\ perk|aikido\ ticket\ benefit\ available\ for\ staff|aikido\ ticket\ benefit\ \(included\)|aikido\ ticket\ benefits\ \(included\)|free\ aikido\ ticket\ benefit\ for\ staff|free\ aikido\ ticket\ benefits\ for\ staff|free\ aikido\ ticket\ benefit\ for\ employees|free\ aikido\ ticket\ benefits\ for\ employees|free\ aikido\ ticket\ benefit\ for\ team|free\ aikido\ ticket\ benefit\ for\ all\ staff|free\ aikido\ ticket\ benefit\ for\ our\ staff|free\ aikido\ ticket\ benefit\ for\ our\ team|our\ aikido\ ticket\ benefit\ program|our\ aikido\ ticket\ benefits\ program|our\ aikido\ ticket\ benefit\ plan|our\ aikido\ ticket\ benefits\ plan|our\ aikido\ ticket\ benefit\ package|our\ aikido\ ticket\ benefits\ package|your\ aikido\ ticket\ benefit\ program|your\ aikido\ ticket\ benefit\ plan|aikido\ ticket\ benefit\ for\ remote\ staff|aikido\ ticket\ benefits\ for\ remote\ staff|aikido\ ticket\ benefit\ for\ remote\ employees|aikido\ ticket\ benefits\ for\ remote\ employees|aikido\ ticket\ benefit\ for\ remote\ team|aikido\ ticket\ benefit\ for\ remote\ workers|aikido\ ticket\ benefit\ for\ remote\ team\ members|remote\ aikido\ ticket\ benefit|remote\ aikido\ ticket\ benefits|remote\ aikido\ ticket\ benefit\ program|aikido\ ticket\ benefit\ for\ hybrid\ staff|aikido\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ aikido\ ticket\ benefit|aikido\ ticket\ benefit\ for\ on\-site\ staff|staff\ aikido\ ticket\ benefit|staff\ aikido\ ticket\ benefits|aikido\ ticket\ benefit\ schemes|aikido\ ticket\ benefits\ schemes|aikido\ ticket\ benefit\ of\ \$50|aikido\ ticket\ benefits\ of\ \$50|aikido\ ticket\ benefit\ of\ \$25|aikido\ ticket\ benefit\ of\ \$200|monthly\ free\ aikido\ ticket\ benefits|free\ monthly\ aikido\ ticket\ benefit\ program|with\ aikido\ ticket\ benefits|with\ the\ aikido\ ticket\ benefit|with\ the\ aikido\ ticket\ benefits|our\ aikido\ ticket\ benefit\ for\ staff|our\ aikido\ ticket\ benefits\ for\ staff|our\ aikido\ ticket\ benefit\ for\ employees|our\ aikido\ ticket\ benefit\ for\ team|your\ aikido\ ticket\ benefit\ for\ staff|aikido\ ticket\ benefits\ provided|aikido\ ticket\ benefit\ provided\ for\ staff|weekly\ aikido\ ticket\ benefit\ program|weekly\ aikido\ ticket\ benefits\ program|weekly\ aikido\ ticket\ benefit\ plan|daily\ aikido\ ticket\ benefit\ program|aikido\ ticket\ benefit\ for\ part\-timers|aikido\ ticket\ benefits\ for\ part\-timers|aikido\ ticket\ benefit\ for\ part\-time\ staff|aikido\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ aikido\ ticket\ benefit|complimentary\ aikido\ ticket\ benefits|aikido\ ticket\ benefit\ for\ vendors|aikido\ ticket\ benefits\ for\ vendors|aikido\ ticket\ benefit\ onsite|aikido\ ticket\ benefits\ onsite|aikido\ ticket\ benefit\ on\-site|aikido\ ticket\ benefit\ for\ seasonal\ staff|aikido\ ticket\ benefits\ for\ seasonal\ staff|aikido\ ticket\ benefit\ for\ temporary\ staff|aikido\ ticket\ benefits\ for\ temporary\ staff|aikido\ ticket\ benefit\ for\ contract\ staff|aikido\ ticket\ benefits\ for\ contract\ staff|aikido\ ticket\ benefits\ for\ on\-site\ staff|aikido\ ticket\ benefits\ for\ on\-site\ employees|aikido\ ticket\ benefits\ for\ hybrid\ staff|aikido\ ticket\ benefits\ for\ hybrid\ employees|aikido\ ticket\ benefit\ for\ hybrid\ team|aikido\ ticket\ benefits\ for\ hybrid\ team|aikido\ ticket\ benefits\ for\ remote\ workers|aikido\ ticket\ benefit\ for\ on\-site\ team|aikido\ ticket\ benefits\ for\ on\-site\ team|aikido\ ticket\ benefit\ for\ on\-site\ workers|aikido\ ticket\ benefits\ for\ on\-site\ workers|aikido\ ticket\ benefit\ included\ for\ everyone|aikido\ ticket\ benefits\ included\ for\ everyone|aikido\ ticket\ benefit\ \(free\)|aikido\ ticket\ benefits\ \(free\)|aikido\ ticket\ benefit\ for\ seasonal\ employees|aikido\ ticket\ benefit\ for\ temporary\ employees|seasonal\ aikido\ ticket\ benefit|temporary\ aikido\ ticket\ benefit|aikido\ ticket\ benefit\ for\ seasonal\ workers|aikido\ ticket\ benefits\ for\ seasonal\ workers|aikido\ ticket\ benefit\ for\ contract\ workers|aikido\ ticket\ benefits\ for\ contract\ workers|aikido\ ticket\ benefit\ for\ hybrid\ workers|aikido\ ticket\ benefits\ for\ hybrid\ workers|aikido\ ticket\ benefit\ options|aikido\ ticket\ benefits\ options|aikido\ ticket\ benefit\ option|aikido\ ticket\ benefit\ for\ volunteers|aikido\ ticket\ benefits\ for\ volunteers|aikido\ ticket\ benefits\?|aikido\ ticket\ benefits:|aikido\ ticket\ benefits\.|aikido\ ticket\ benefits!|aikido\ ticket\ benefits\)|aikido\ ticket\ benefit\ included\ for\ all|employees\ aikido\ ticket\ benefit|employees\ aikido\ ticket\ benefits|a\ aikido\ ticket\ benefit\ for\ employees|a\ aikido\ ticket\ benefit\ for\ staff|the\ aikido\ ticket\ benefit\ for\ employees|the\ aikido\ ticket\ benefit\ for\ staff|aikido\ ticket\ benefit\ for\ the\ whole\ team|aikido\ ticket\ benefits\ for\ the\ whole\ team|aikido\ ticket\ benefit\ for\ everybody|aikido\ ticket\ benefits\ for\ everybody|paid\ aikido\ ticket\ benefit|paid\ aikido\ ticket\ benefits|aikido\ ticket\ benefit\ reimbursement|aikido\ ticket\ benefits\ reimbursement|aikido\ ticket\ benefit\ for\ new\ staff|aikido\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ aikido\ ticket\ benefit|includes\ generous\ aikido\ ticket\ benefit|aikido\ ticket\ benefit\ for\ new\ employees|aikido\ ticket\ benefits\ for\ new\ employees|aikido\ ticket\ benefit\ for\ all|aikido\ ticket\ benefits\ for\ all|aikido\ ticket\ benefit\ for\ the\ staff|aikido\ ticket\ benefits\ for\ the\ staff|aikido\ ticket\ benefit\ for\ the\ employees|aikido\ ticket\ benefits\ for\ the\ employees|aikido\ ticket\ benefit\ for\ people|aikido\ ticket\ benefits\ for\ people|aikido\ ticket\ benefit\ for\ the\ office|aikido\ ticket\ benefits\ for\ the\ office|offers\ aikido\ ticket\ benefit|offers\ aikido\ ticket\ benefits|aikido\ ticket\ benefit\ at\ no\ cost|aikido\ ticket\ benefits\ at\ no\ cost|aikido\ ticket\ benefit\ annually|aikido\ ticket\ benefits\ annually|aikido\ ticket\ benefit\ yearly|aikido\ ticket\ benefits\ yearly|aikido\ ticket\ benefit\ for\ staff\ members|aikido\ ticket\ benefits\ for\ staff\ members|aikido\ ticket\ benefit\ of\ \$75|aikido\ ticket\ benefit\ of\ \$150|aikido\ ticket\ benefit\ of\ \$1000|yearly\ aikido\ ticket\ benefit|yearly\ aikido\ ticket\ benefits|we\ offer\ a\ aikido\ ticket\ benefit|we\ offer\ aikido\ ticket\ benefit|aikido\ ticket\ benefit\ applies|aikido\ ticket\ benefits\ apply|aikido\ ticket\ benefit\ eligibility|aikido\ ticket\ benefits\ eligibility|aikido\ ticket\ benefit\ for\ freelancers|aikido\ ticket\ benefits\ for\ freelancers|aikido\ ticket\ benefit\ for\ gig\ workers|aikido\ ticket\ benefit\ for\ shift\ workers|aikido\ ticket\ benefit\ for\ night\ staff|aikido\ ticket\ benefit\ for\ weekend\ staff|aikido\ ticket\ benefit\ for\ hourly\ staff|aikido\ ticket\ benefit\ for\ managers|aikido\ ticket\ benefit\ for\ directors|aikido\ ticket\ benefit\ for\ drivers|aikido\ ticket\ benefit\ for\ nurses|aikido\ ticket\ benefit\ for\ trainees|aikido\ ticket\ benefit\ for\ part\-time\ workers|aikido\ ticket\ benefits\ for\ part\-time\ workers|aikido\ ticket\ benefit\ for\ full\-time\ workers|aikido\ ticket\ benefits\ for\ full\-time\ workers|aikido\ ticket\ benefit\ for\ our\ contractors|aikido\ ticket\ benefits\ for\ our\ contractors|aikido\ ticket\ benefit\ of\ \$250|aikido\ ticket\ benefit\ of\ \$300|aikido\ ticket\ benefit\ worth\ \$100|aikido\ ticket\ benefit\ worth\ \$500|aikido\ ticket\ benefit\ up\ to\ \$100|aikido\ ticket\ benefits\ up\ to\ \$100|aikido\ ticket\ benefit\ \(monthly\)|aikido\ ticket\ benefits\ \(monthly\)|aikido\ ticket\ benefit\ \(remote\)|aikido\ ticket\ benefit\ \(for\ employees\)|aikido\ ticket\ benefit\ subsidy|aikido\ ticket\ benefit\ discount|aikido\ ticket\ benefit\ voucher|subsidized\ aikido\ ticket\ benefit|subsidized\ aikido\ ticket\ benefits|company\ aikido\ ticket\ benefit|company\ aikido\ ticket\ benefits|aikido\ ticket\ benefit\ –\ program|aikido\ ticket\ benefit\ –\ included|aikido\ ticket\ benefit!!|aikido\ ticket\ benefits!!|aikido\ ticket\ benefit!\?|aikido\ ticket\ benefit\ for\ students|aikido\ ticket\ benefits\ for\ students|aikido\ ticket\ benefit\ for\ learners|aikido\ ticket\ benefits\ for\ learners|aikido\ ticket\ benefit\ for\ pupils|aikido\ ticket\ benefit\ for\ teachers|aikido\ ticket\ benefit\ for\ parents|aikido\ ticket\ benefit\ for\ graduates|aikido\ ticket\ benefit\ for\ alumni|aikido\ ticket\ benefit\ for\ a\ student|student\ aikido\ ticket\ benefit|student\ aikido\ ticket\ benefits|aikido\ ticket\ benefit\ credit|aikido\ ticket\ benefits\ credit|aikido\ ticket\ benefit\ credits|aikido\ ticket\ benefit\ worth\ \$250|aikido\ ticket\ benefits\ worth\ \$250|aikido\ ticket\ benefit\ worth\ \$50|aikido\ ticket\ benefit\ worth\ \$200|aikido\ ticket\ benefit\ worth\ \$75|aikido\ ticket\ benefit\ worth\ \$150|aikido\ ticket\ benefit\ of\ \$500|aikido\ ticket\ benefits\ of\ \$500|aikido\ ticket\ benefit\ up\ to\ \$250|aikido\ ticket\ benefits\ up\ to\ \$250|aikido\ ticket\ benefit\ allowance|aikido\ ticket\ benefits\ allowance|aikido\ ticket\ benefit\ cashback|aikido\ ticket\ benefit\ rebate|aikido\ ticket\ benefit\ refund|aikido\ ticket\ benefit\-programs|aikido\ ticket\ benefits\-programs|aikido\ ticket\ benefit\-plans|aikido\ ticket\ benefit\-packages|aikido\ ticket\ benefit–program|aikido\ ticket\ benefit–programs|aikido\ ticket\ benefit–plan|aikido\ ticket\ benefit–plans|aikido\ ticket\ benefit–package|aikido\ ticket\ benefit–packages|aikido\ ticket\ benefits–program|aikido\ ticket\ benefits–programs|aikido\ ticket\ benefit—program|aikido\ ticket\ benefit—programs|aikido\ ticket\ benefit—plan|aikido\ ticket\ benefit—package|aikido\ ticket\ benefit\ \(staff\)|aikido\ ticket\ benefits\ \(staff\)|aikido\ ticket\ benefit\ \(employees\)|aikido\ ticket\ benefit\ \(team\)|aikido\ ticket\ benefit\ \(all\ staff\)|aikido\ ticket\ benefit\ \(everyone\)|aikido\ ticket\ benefit\ \(for\ staff\)|no\ aikido\ ticket\ benefit|no\ aikido\ ticket\ benefits|aikido\ ticket\ benefit\ policy|aikido\ ticket\ benefits\ policy|aikido\ ticket\ benefit\ policies|aikido\ ticket\ benefits–plan|aikido\ ticket\ benefits–plans|aikido\ ticket\ benefits–package|aikido\ ticket\ benefits–packages|aikido\ ticket\ benefits—program|aikido\ ticket\ benefits—programs|aikido\ ticket\ benefits—plan|aikido\ ticket\ benefits—plans|aikido\ ticket\ benefits—package|aikido\ ticket\ benefits—packages|aikido\ ticket\ benefit—plans|aikido\ ticket\ benefit—packages|aikido\ ticket\ benefit\-perk|aikido\ ticket\ benefit\-perks|aikido\ ticket\ benefits\-perk|aikido\ ticket\ benefit\-scheme|aikido\ ticket\ benefit\-schemes|aikido\ ticket\ benefit\-option|aikido\ ticket\ benefit\-options|aikido\ ticket\ benefit\-policy|aikido\ ticket\ benefit\-policies|aikido\ ticket\ benefit\-entitlement|aikido\ ticket\ benefit\-reimbursement|aikido\ ticket\ benefit\-stipend|aikido\ ticket\ benefit\-allowance|a\ aikido\ ticket\ benefit\ plan|a\ aikido\ ticket\ benefit\ plans|a\ aikido\ ticket\ benefit\ package|a\ aikido\ ticket\ benefit\ packages|a\ aikido\ ticket\ benefits\ plan|a\ aikido\ ticket\ benefits\ package|a\ aikido\ ticket\ benefit\ perk|a\ aikido\ ticket\ benefit\ scheme|a\ aikido\ ticket\ benefit\ policy|the\ aikido\ ticket\ benefit\ plan|the\ aikido\ ticket\ benefit\ package|the\ aikido\ ticket\ benefits\ plan|the\ aikido\ ticket\ benefits\ package|the\ aikido\ ticket\ benefit\ perk|the\ aikido\ ticket\ benefit\ scheme|aikido\ ticket\ benefit\ today|aikido\ ticket\ benefits\ today|aikido\ ticket\ benefit\ now|aikido\ ticket\ benefits\ now|aikido\ ticket\ benefit\ plan\ today|aikido\ ticket\ benefit\ program\ today|aikido\ ticket\ benefit\ of\ \$400|aikido\ ticket\ benefits\ of\ \$400|aikido\ ticket\ benefit\ worth\ \$400|aikido\ ticket\ benefits\ worth\ \$400|aikido\ ticket\ benefit\ up\ to\ \$400|aikido\ ticket\ benefits\ up\ to\ \$400|aikido\ ticket\ benefit\ of\ \$600|aikido\ ticket\ benefits\ of\ \$600|aikido\ ticket\ benefit\ worth\ \$600|aikido\ ticket\ benefits\ worth\ \$600|aikido\ ticket\ benefit\ up\ to\ \$600|aikido\ ticket\ benefits\ up\ to\ \$600|aikido\ ticket\ benefit\ of\ \$800|aikido\ ticket\ benefits\ of\ \$800|aikido\ ticket\ benefit\ worth\ \$800|aikido\ ticket\ benefits\ worth\ \$800|aikido\ ticket\ benefit\ up\ to\ \$800|aikido\ ticket\ benefits\ up\ to\ \$800|aikido\ ticket\ benefit\ for\ dads|aikido\ ticket\ benefits\ for\ dads|aikido\ ticket\ benefit\ for\ fathers|aikido\ ticket\ benefits\ for\ fathers|aikido\ ticket\ benefits\ for\ parents|aikido\ ticket\ benefit\ for\ crew|aikido\ ticket\ benefits\ for\ crew|aikido\ ticket\ benefit\ for\ aides|aikido\ ticket\ benefits\ for\ aides|aikido\ ticket\ benefit\ for\ temps|aikido\ ticket\ benefits\ for\ temps|aikido\ ticket\ benefit\ for\ helpers|aikido\ ticket\ benefits\ for\ helpers|aikido\ ticket\ benefit\ for\ apprentices|aikido\ ticket\ benefits\ for\ apprentices|aikido\ ticket\ benefit\ for\ applicants|aikido\ ticket\ benefits\ for\ applicants|aikido\ ticket\ benefit\ for\ candidates|aikido\ ticket\ benefits\ for\ candidates|aikido\ ticket\ benefit\ for\ executives|aikido\ ticket\ benefits\ for\ executives|aikido\ ticket\ benefit\ bonus|aikido\ ticket\ benefits\ bonus|aikido\ ticket\ benefit\ grant|aikido\ ticket\ benefits\ grant|aikido\ ticket\ benefit\ points|aikido\ ticket\ benefits\ points|aikido\ ticket\ benefit\ reward|aikido\ ticket\ benefits\ reward|aikido\ ticket\ benefit\ coverage|aikido\ ticket\ benefits\ coverage|aikido\ ticket\ benefit\ fund|aikido\ ticket\ benefits\ fund|aikido\ ticket\ benefit\ support|aikido\ ticket\ benefits\ support|additional\ aikido\ ticket\ benefit|additional\ aikido\ ticket\ benefits|extra\ aikido\ ticket\ benefit|extra\ aikido\ ticket\ benefits|aikido\ ticket\ benefit\ \$400|aikido\ ticket\ benefits\ \$400|aikido\ ticket\ benefit\ \$600|aikido\ ticket\ benefits\ \$600|aikido\ ticket\ benefit\ \$800|aikido\ ticket\ benefits\ \$800|aikido\ ticket\ benefit\ \$900|aikido\ ticket\ benefits\ \$900|aikido\ ticket\ benefit\ of\ \$900|aikido\ ticket\ benefits\ of\ \$900|aikido\ ticket\ benefit\ worth\ \$900|aikido\ ticket\ benefits\ worth\ \$900|aikido\ ticket\ benefit\ up\ to\ \$900|aikido\ ticket\ benefits\ up\ to\ \$900|aikido\ ticket\ benefit\ for\ moms|aikido\ ticket\ benefits\ for\ moms|aikido\ ticket\ benefit\ for\ mothers|aikido\ ticket\ benefits\ for\ mothers|aikido\ ticket\ benefit\ for\ kids|aikido\ ticket\ benefits\ for\ kids|aikido\ ticket\ benefit\ for\ children|aikido\ ticket\ benefits\ for\ children|aikido\ ticket\ benefit\ for\ seniors|aikido\ ticket\ benefits\ for\ seniors|aikido\ ticket\ benefit\ for\ retirees|aikido\ ticket\ benefits\ for\ retirees|aikido\ ticket\ benefit\ for\ veterans|aikido\ ticket\ benefits\ for\ veterans|aikido\ ticket\ benefit\ for\ spouses|aikido\ ticket\ benefits\ for\ spouses|aikido\ ticket\ benefit\ for\ partners|aikido\ ticket\ benefits\ for\ partners|aikido\ ticket\ benefit\ for\ families|aikido\ ticket\ benefits\ for\ families|aikido\ ticket\ benefit\ for\ dependents|aikido\ ticket\ benefits\ for\ dependents|aikido\ ticket\ benefit\ card|aikido\ ticket\ benefits\ card|aikido\ ticket\ benefit\ pass|aikido\ ticket\ benefits\ pass|aikido\ ticket\ benefit\ access|aikido\ ticket\ benefits\ access|aikido\ ticket\ benefit\ entry|aikido\ ticket\ benefits\ entry|aikido\ ticket\ benefit\ \$1000|aikido\ ticket\ benefits\ \$1000|aikido\ ticket\ benefit\ worth\ \$1000|aikido\ ticket\ benefits\ worth\ \$1000|aikido\ ticket\ benefit\ up\ to\ \$1000|aikido\ ticket\ benefits\ up\ to\ \$1000|aikido\ ticket\ benefit\ \$125|aikido\ ticket\ benefits\ \$125|aikido\ ticket\ benefit\ \$175|aikido\ ticket\ benefits\ \$175|aikido\ ticket\ benefit\ for\ grandparents|aikido\ ticket\ benefits\ for\ grandparents|aikido\ ticket\ benefit\ for\ toddlers|aikido\ ticket\ benefits\ for\ toddlers|aikido\ ticket\ benefit\ for\ infants|aikido\ ticket\ benefits\ for\ infants|aikido\ ticket\ benefit\ for\ babies|aikido\ ticket\ benefits\ for\ babies|aikido\ ticket\ benefit\ for\ teens|aikido\ ticket\ benefits\ for\ teens|aikido\ ticket\ benefit\ for\ teenagers|aikido\ ticket\ benefits\ for\ teenagers|aikido\ ticket\ benefit\ for\ adults|aikido\ ticket\ benefits\ for\ adults|aikido\ ticket\ benefit\ for\ women|aikido\ ticket\ benefits\ for\ women|aikido\ ticket\ benefit\ for\ men|aikido\ ticket\ benefits\ for\ men|aikido\ ticket\ benefit\ for\ girls|aikido\ ticket\ benefits\ for\ girls|aikido\ ticket\ benefit\ for\ boys|aikido\ ticket\ benefits\ for\ boys|aikido\ ticket\ benefit\ ticket|aikido\ ticket\ benefits\ ticket|aikido\ ticket\ benefits\ voucher|aikido\ ticket\ benefit\ membership|aikido\ ticket\ benefits\ membership|aikido\ ticket\ benefit\ subscription|aikido\ ticket\ benefits\ subscription|aikido\ ticket\ benefit\ \$1500|aikido\ ticket\ benefits\ \$1500|aikido\ ticket\ benefit\ worth\ \$1500|aikido\ ticket\ benefits\ worth\ \$1500|aikido\ ticket\ benefit\ up\ to\ \$1500|aikido\ ticket\ benefits\ up\ to\ \$1500|aikido\ ticket\ benefit\ \$225|aikido\ ticket\ benefits\ \$225|aikido\ ticket\ benefit\ \$275|aikido\ ticket\ benefits\ \$275|aikido\ ticket\ benefit\ is\ included|aikido\ ticket\ benefits\ are\ included|aikido\ ticket\ benefit\ is\ provided|aikido\ ticket\ benefits\ are\ provided|aikido\ ticket\ benefit\ \-\ included|aikido\ ticket\ benefits\ \-\ included|aikido\ ticket\ benefit\ \-\ provided|aikido\ ticket\ benefits\ \-\ provided|a\ monthly\ aikido\ ticket\ benefit|a\ monthly\ aikido\ ticket\ benefits|the\ monthly\ aikido\ ticket\ benefit|aikido\ ticket\ benefit\ per\ month|aikido\ ticket\ benefits\ per\ month|aikido\ ticket\ benefit\ per\ year|aikido\ ticket\ benefits\ per\ year|aikido\ ticket\ benefit\ \(worth\ \$100\)|aikido\ ticket\ benefits\ \(worth\ \$100\)|aikido\ ticket\ benefit\ \&\ more|aikido\ ticket\ benefits\ \&\ more|aikido\ ticket\ benefit\ from\ day\ one|aikido\ ticket\ benefits\ from\ day\ one|aikido\ ticket\ benefit\ for\ every\ employee|aikido\ ticket\ benefits\ for\ every\ employee|aikido\ ticket\ benefit\ for\ each\ employee|aikido\ ticket\ benefits\ for\ each\ employee|aikido\ ticket\ benefit\ for\ every\ worker|aikido\ ticket\ benefits\ for\ every\ worker|aikido\ ticket\ benefit\ for\ each\ worker|aikido\ ticket\ benefits\ for\ each\ worker|aikido\ ticket\ benefit\ for\ employee|aikido\ ticket\ benefits\ for\ employee|aikido\ ticket\ benefit\ for\ worker|aikido\ ticket\ benefits\ for\ worker|aikido\ ticket\ benefit\ for\ all\ the\ staff|aikido\ ticket\ benefits\ for\ all\ the\ staff|aikido\ ticket\ benefit\ for\ all\ the\ employees|aikido\ ticket\ benefits\ for\ all\ the\ employees|aikido\ ticket\ benefit\ perks|aikido\ ticket\ benefits\ perks|aikido\ ticket\ benefit\ weekly|aikido\ ticket\ benefits\ weekly|aikido\ ticket\ benefit\ \$700|aikido\ ticket\ benefits\ \$700|aikido\ ticket\ benefit\ \$500|aikido\ ticket\ benefits\ \$500|aikido\ ticket\ benefit\ worth\ \$950|aikido\ ticket\ benefits\ worth\ \$950|aikido\ ticket\ benefit\ worth\ \$700|aikido\ ticket\ benefits\ worth\ \$700|aikido\ ticket\ benefit\ up\ to\ \$700|aikido\ ticket\ benefits\ up\ to\ \$700|aikido\ ticket\ benefit\ for\ sons|aikido\ ticket\ benefits\ for\ sons|aikido\ ticket\ benefit\ for\ daughters|aikido\ ticket\ benefits\ for\ daughters|aikido\ ticket\ benefit\ for\ siblings|aikido\ ticket\ benefits\ for\ siblings|aikido\ ticket\ benefit\ for\ brothers|aikido\ ticket\ benefits\ for\ brothers|aikido\ ticket\ benefit\ for\ sisters|aikido\ ticket\ benefits\ for\ sisters|aikido\ ticket\ benefit\ for\ husbands|aikido\ ticket\ benefits\ for\ husbands|aikido\ ticket\ benefit\ for\ wives|aikido\ ticket\ benefits\ for\ wives|aikido\ ticket\ benefit\ for\ grandchildren|aikido\ ticket\ benefits\ for\ grandchildren|aikido\ ticket\ benefit\ for\ nieces|aikido\ ticket\ benefits\ for\ nieces|aikido\ ticket\ benefit\ for\ nephews|aikido\ ticket\ benefits\ for\ nephews|aikido\ ticket\ benefit\ for\ uncles|aikido\ ticket\ benefits\ for\ uncles|aikido\ ticket\ benefit\ for\ aunts|aikido\ ticket\ benefits\ for\ aunts|aikido\ ticket\ benefit\ for\ cousins|aikido\ ticket\ benefits\ for\ cousins|aikido\ ticket\ benefit\ wallet|aikido\ ticket\ benefits\ wallet|aikido\ ticket\ benefit\ gift|aikido\ ticket\ benefits\ gift|aikido\ ticket\ benefit\ coupon|aikido\ ticket\ benefits\ coupon|aikido\ ticket\ benefit\ deal|aikido\ ticket\ benefits\ deal|aikido\ ticket\ benefit\ credit\ card|aikido\ ticket\ benefits\ credit\ card|aikido\ ticket\ benefit\ gift\ card|aikido\ ticket\ benefits\ gift\ card|aikido\ ticket\ benefit\ \$2000|aikido\ ticket\ benefits\ \$2000|aikido\ ticket\ benefit\ worth\ \$2000|aikido\ ticket\ benefits\ worth\ \$2000|aikido\ ticket\ benefit\ up\ to\ \$2000|aikido\ ticket\ benefits\ up\ to\ \$2000|aikido\ ticket\ benefit\ \$325|aikido\ ticket\ benefits\ \$325|aikido\ ticket\ benefit\ \$375|aikido\ ticket\ benefits\ \$375|aikido\ ticket\ benefit…|aikido\ ticket\ benefits…|aikido\ ticket\ benefit\ …|aikido\ ticket\ benefits\ …|aikido\ ticket\ benefit\-|aikido\ ticket\ benefits\-|aikido\ ticket\ benefit\ \-|aikido\ ticket\ benefits\ \-|aikido\ ticket\ benefit–|aikido\ ticket\ benefits–|aikido\ ticket\ benefit—|aikido\ ticket\ benefits—|aikido\ ticket\ benefit\ wallet\ for\ employees|aikido\ ticket\ benefits\ wallet\ for\ employees|aikido\ ticket\ benefit\ wallet\ for\ staff|aikido\ ticket\ benefits\ wallet\ for\ staff|aikido\ ticket\ benefit\ for\ in\-laws|aikido\ ticket\ benefits\ for\ in\-laws|aikido\ ticket\ benefit\ for\ stepchildren|aikido\ ticket\ benefits\ for\ stepchildren|aikido\ ticket\ benefit\ for\ stepkids|aikido\ ticket\ benefits\ for\ stepkids|aikido\ ticket\ benefit\ for\ foster\ children|aikido\ ticket\ benefits\ for\ foster\ children|aikido\ ticket\ benefit\ for\ adopted\ children|aikido\ ticket\ benefits\ for\ adopted\ children|aikido\ ticket\ benefit\ for\ godchildren|aikido\ ticket\ benefits\ for\ godchildren|aikido\ ticket\ benefit\ for\ grandsons|aikido\ ticket\ benefits\ for\ grandsons|aikido\ ticket\ benefit\ for\ granddaughters|aikido\ ticket\ benefits\ for\ granddaughters|aikido\ ticket\ benefit\ for\ great\-grandchildren|aikido\ ticket\ benefits\ for\ great\-grandchildren|aikido\ ticket\ benefit\ for\ parents\-in\-law|aikido\ ticket\ benefits\ for\ parents\-in\-law|aikido\ ticket\ benefit\ for\ mothers\-in\-law|aikido\ ticket\ benefits\ for\ mothers\-in\-law|aikido\ ticket\ benefit\ for\ fathers\-in\-law|aikido\ ticket\ benefits\ for\ fathers\-in\-law|aikido\ ticket\ benefit\ for\ sisters\-in\-law|aikido\ ticket\ benefits\ for\ sisters\-in\-law|aikido\ ticket\ benefit\ for\ brothers\-in\-law|aikido\ ticket\ benefits\ for\ brothers\-in\-law|aikido\ ticket\ benefit\ check|aikido\ ticket\ benefits\ check|aikido\ ticket\ benefit\ payout|aikido\ ticket\ benefits\ payout|aikido\ ticket\ benefit\ app|aikido\ ticket\ benefits\ app|aikido\ ticket\ benefit\ portal|aikido\ ticket\ benefits\ portal|aikido\ ticket\ benefit\ account|aikido\ ticket\ benefits\ account|aikido\ ticket\ benefit\ balance|aikido\ ticket\ benefits\ balance|aikido\ ticket\ benefit\ \$2500|aikido\ ticket\ benefits\ \$2500|aikido\ ticket\ benefit\ worth\ \$2500|aikido\ ticket\ benefits\ worth\ \$2500|aikido\ ticket\ benefit\ up\ to\ \$2500|aikido\ ticket\ benefits\ up\ to\ \$2500|aikido\ ticket\ benefit\ \$100|aikido\ ticket\ benefits\ \$100|aikido\ ticket\ benefit\ \$425|aikido\ ticket\ benefits\ \$425|aikido\ ticket\ benefit\ \$475|aikido\ ticket\ benefits\ \$475|aikido\ ticket\ benefit\ each\ month|aikido\ ticket\ benefits\ each\ month|aikido\ ticket\ benefit\ every\ month|aikido\ ticket\ benefits\ every\ month|aikido\ ticket\ benefit\ each\ year|aikido\ ticket\ benefits\ each\ year|aikido\ ticket\ benefit\ every\ year|aikido\ ticket\ benefits\ every\ year|aikido\ ticket\ benefit\ each\ week|aikido\ ticket\ benefits\ each\ week|aikido\ ticket\ benefit\ every\ week|aikido\ ticket\ benefits\ every\ week|aikido\ ticket\ benefit\ each\ day|aikido\ ticket\ benefits\ each\ day|aikido\ ticket\ benefit\ every\ day|aikido\ ticket\ benefits\ every\ day|aikido\ ticket\ benefit\ per\ week|aikido\ ticket\ benefits\ per\ week|aikido\ ticket\ benefit\ per\ day|aikido\ ticket\ benefits\ per\ day|aikido\ ticket\ benefit;|aikido\ ticket\ benefits;|aikido\ ticket\ benefit,|aikido\ ticket\ benefits,|aikido\ ticket\ benefit\ check\ for\ employees|aikido\ ticket\ benefits\ check\ for\ employees|aikido\ ticket\ benefit\ account\ for\ staff|aikido\ ticket\ benefits\ account\ for\ staff|free\ aikido\ ticket\ benefits\ for\ all\ staff|free\ aikido\ ticket\ benefit\ for\ all\ employees|free\ aikido\ ticket\ benefits\ for\ all\ employees|free\ aikido\ ticket\ benefits\ for\ team|free\ aikido\ ticket\ benefit\ for\ volunteers|free\ aikido\ ticket\ benefits\ for\ volunteers|free\ aikido\ ticket\ benefit\ for\ workers|free\ aikido\ ticket\ benefits\ for\ workers|free\ aikido\ ticket\ benefit\ for\ everyone|free\ aikido\ ticket\ benefits\ for\ everyone|free\ aikido\ ticket\ benefit\ for\ team\ members|free\ aikido\ ticket\ benefits\ for\ team\ members|free\ aikido\ ticket\ benefit\ for\ colleagues|free\ aikido\ ticket\ benefits\ for\ colleagues|includes\ aikido\ ticket\ benefit\ for\ staff|includes\ aikido\ ticket\ benefits\ for\ staff|includes\ aikido\ ticket\ benefit\ for\ employees|includes\ aikido\ ticket\ benefits\ for\ employees|includes\ aikido\ ticket\ benefit\ for\ all\ staff|includes\ aikido\ ticket\ benefits\ for\ all\ staff|includes\ aikido\ ticket\ benefit\ for\ all\ employees|includes\ aikido\ ticket\ benefits\ for\ all\ employees|includes\ aikido\ ticket\ benefit\ for\ team|includes\ aikido\ ticket\ benefits\ for\ team|includes\ aikido\ ticket\ benefit\ for\ volunteers|includes\ aikido\ ticket\ benefits\ for\ volunteers|includes\ aikido\ ticket\ benefit\ for\ workers|includes\ aikido\ ticket\ benefits\ for\ workers|includes\ aikido\ ticket\ benefit\ for\ everyone|includes\ aikido\ ticket\ benefits\ for\ everyone|includes\ aikido\ ticket\ benefit\ for\ team\ members|includes\ aikido\ ticket\ benefits\ for\ team\ members|includes\ aikido\ ticket\ benefit\ for\ colleagues|includes\ aikido\ ticket\ benefits\ for\ colleagues|with\ aikido\ ticket\ benefit\ for\ staff|with\ aikido\ ticket\ benefits\ for\ staff|with\ aikido\ ticket\ benefit\ for\ employees|with\ aikido\ ticket\ benefits\ for\ employees|with\ aikido\ ticket\ benefit\ for\ all\ staff|with\ aikido\ ticket\ benefits\ for\ all\ staff|with\ aikido\ ticket\ benefit\ for\ all\ employees|with\ aikido\ ticket\ benefits\ for\ all\ employees|with\ aikido\ ticket\ benefit\ for\ team|with\ aikido\ ticket\ benefits\ for\ team|with\ aikido\ ticket\ benefit\ for\ volunteers|with\ aikido\ ticket\ benefits\ for\ volunteers|with\ aikido\ ticket\ benefit\ for\ workers|with\ aikido\ ticket\ benefits\ for\ workers|with\ aikido\ ticket\ benefit\ for\ everyone|with\ aikido\ ticket\ benefits\ for\ everyone|with\ aikido\ ticket\ benefit\ for\ team\ members|with\ aikido\ ticket\ benefits\ for\ team\ members|with\ aikido\ ticket\ benefit\ for\ colleagues|with\ aikido\ ticket\ benefits\ for\ colleagues|our\ aikido\ ticket\ benefits\ for\ employees|our\ aikido\ ticket\ benefit\ for\ all\ staff|our\ aikido\ ticket\ benefits\ for\ all\ staff|our\ aikido\ ticket\ benefit\ for\ all\ employees|our\ aikido\ ticket\ benefits\ for\ all\ employees|our\ aikido\ ticket\ benefits\ for\ team|our\ aikido\ ticket\ benefit\ for\ volunteers|our\ aikido\ ticket\ benefits\ for\ volunteers|our\ aikido\ ticket\ benefit\ for\ workers|our\ aikido\ ticket\ benefits\ for\ workers|our\ aikido\ ticket\ benefit\ for\ everyone|our\ aikido\ ticket\ benefits\ for\ everyone|our\ aikido\ ticket\ benefit\ for\ team\ members|our\ aikido\ ticket\ benefits\ for\ team\ members|our\ aikido\ ticket\ benefit\ for\ colleagues|our\ aikido\ ticket\ benefits\ for\ colleagues|your\ aikido\ ticket\ benefits\ for\ staff|your\ aikido\ ticket\ benefit\ for\ employees|your\ aikido\ ticket\ benefits\ for\ employees|your\ aikido\ ticket\ benefit\ for\ all\ staff|your\ aikido\ ticket\ benefits\ for\ all\ staff|your\ aikido\ ticket\ benefit\ for\ all\ employees|your\ aikido\ ticket\ benefits\ for\ all\ employees|your\ aikido\ ticket\ benefit\ for\ team|your\ aikido\ ticket\ benefits\ for\ team|your\ aikido\ ticket\ benefit\ for\ volunteers|your\ aikido\ ticket\ benefits\ for\ volunteers|your\ aikido\ ticket\ benefit\ for\ workers|your\ aikido\ ticket\ benefits\ for\ workers|your\ aikido\ ticket\ benefit\ for\ everyone|your\ aikido\ ticket\ benefits\ for\ everyone|your\ aikido\ ticket\ benefit\ for\ team\ members|your\ aikido\ ticket\ benefits\ for\ team\ members|your\ aikido\ ticket\ benefit\ for\ colleagues|your\ aikido\ ticket\ benefits\ for\ colleagues|aikido\ ticket\ benefit\ for\ widows|aikido\ ticket\ benefits\ for\ widows|aikido\ ticket\ benefit\ for\ widowers|aikido\ ticket\ benefits\ for\ widowers|aikido\ ticket\ benefit\ for\ orphans|aikido\ ticket\ benefits\ for\ orphans|aikido\ ticket\ benefit\ for\ foster\ parents|aikido\ ticket\ benefits\ for\ foster\ parents|aikido\ ticket\ benefit\ for\ single\ parents|aikido\ ticket\ benefits\ for\ single\ parents|aikido\ ticket\ benefit\ for\ new\ parents|aikido\ ticket\ benefits\ for\ new\ parents|aikido\ ticket\ benefit\ for\ expecting\ mothers|aikido\ ticket\ benefits\ for\ expecting\ mothers|aikido\ ticket\ benefit\ for\ pregnant\ women|aikido\ ticket\ benefits\ for\ pregnant\ women|aikido\ ticket\ benefit\ helpline|aikido\ ticket\ benefits\ helpline|aikido\ ticket\ benefit\ hotline|aikido\ ticket\ benefits\ hotline|aikido\ ticket\ benefit\ center|aikido\ ticket\ benefits\ center|aikido\ ticket\ benefit\ centre|aikido\ ticket\ benefits\ centre|aikido\ ticket\ benefit\ office|aikido\ ticket\ benefits\ office|aikido\ ticket\ benefit\ desk|aikido\ ticket\ benefits\ desk|aikido\ ticket\ benefit\ line|aikido\ ticket\ benefits\ line|aikido\ ticket\ benefit\ \$3000|aikido\ ticket\ benefits\ \$3000|aikido\ ticket\ benefit\ worth\ \$3000|aikido\ ticket\ benefits\ worth\ \$3000|aikido\ ticket\ benefit\ up\ to\ \$3000|aikido\ ticket\ benefits\ up\ to\ \$3000|aikido\ ticket\ benefit\ \$525|aikido\ ticket\ benefits\ \$525|aikido\ ticket\ benefit\ \$575|aikido\ ticket\ benefits\ \$575|aikido\ ticket\ benefit\ twice\ a\ month|aikido\ ticket\ benefits\ twice\ a\ month|aikido\ ticket\ benefit\ twice\ a\ year|aikido\ ticket\ benefits\ twice\ a\ year|aikido\ ticket\ benefit\ once\ a\ month|aikido\ ticket\ benefits\ once\ a\ month|aikido\ ticket\ benefit\ once\ a\ year|aikido\ ticket\ benefits\ once\ a\ year|aikido\ ticket\ benefit\.\.|aikido\ ticket\ benefits\.\.|free\ aikido\-ticket\ benefit|free\ aikido\-ticket\ benefits|includes\ aikido\-ticket\ benefit|includes\ aikido\-ticket\ benefits|with\ aikido\-ticket\ benefit|with\ aikido\-ticket\ benefits|our\ aikido\-ticket\ benefit|our\ aikido\-ticket\ benefits|your\ aikido\-ticket\ benefit|your\ aikido\-ticket\ benefits|a\ aikido\-ticket\ benefits|the\ aikido\-ticket\ benefit|monthly\ aikido\-ticket\ benefit|monthly\ aikido\-ticket\ benefits|annual\ aikido\-ticket\ benefit|annual\ aikido\-ticket\ benefits|generous\ aikido\-ticket\ benefit|generous\ aikido\-ticket\ benefits|paid\ aikido\-ticket\ benefit|paid\ aikido\-ticket\ benefits|aikido\-ticket\ benefits\ for\ employees|aikido\-ticket\ benefits\ for\ all\ staff|aikido\-ticket\ benefits\ for\ all\ employees|aikido\-ticket\ benefits\ for\ team|aikido\-ticket\ benefit\ for\ volunteers|aikido\-ticket\ benefits\ for\ volunteers|aikido\-ticket\ benefit\ for\ workers|aikido\-ticket\ benefits\ for\ workers|aikido\-ticket\ benefit\ for\ everyone|aikido\-ticket\ benefits\ for\ everyone|aikido\-ticket\ benefit\ for\ team\ members|aikido\-ticket\ benefits\ for\ team\ members|aikido\-ticket\ benefit\ for\ colleagues|aikido\-ticket\ benefits\ for\ colleagues|aikido\-ticket\ benefit\ for\ contractors|aikido\-ticket\ benefits\ for\ contractors|aikido\-ticket\ benefit\ for\ interns|aikido\-ticket\ benefits\ for\ interns|aikido\-ticket\ benefit\ package|aikido\-ticket\ benefits\ package|aikido\-ticket\ benefit\ scheme|aikido\-ticket\ benefits\ scheme|aikido\-ticket\ benefit\ policy|aikido\-ticket\ benefits\ policy|aikido\-ticket\ benefit\ perk|aikido\-ticket\ benefits\ perk|aikido\-ticket\ benefit\ options|aikido\-ticket\ benefits\ options|aikido\ ticket\ benefit\ \$3500|aikido\ ticket\ benefits\ \$3500|aikido\ ticket\ benefit\ worth\ \$3500|aikido\ ticket\ benefits\ worth\ \$3500|aikido\ ticket\ benefit\ up\ to\ \$3500|aikido\ ticket\ benefits\ up\ to\ \$3500|aikido\ ticket\ benefit\ \$625|aikido\ ticket\ benefits\ \$625|aikido\ ticket\ benefit\ \$675|aikido\ ticket\ benefits\ \$675|aikido\ ticket\ benefit\ for\ stepparents|aikido\ ticket\ benefits\ for\ stepparents|aikido\ ticket\ benefit\ for\ stepmothers|aikido\ ticket\ benefits\ for\ stepmothers|aikido\ ticket\ benefit\ for\ stepfathers|aikido\ ticket\ benefits\ for\ stepfathers|aikido\ ticket\ benefit\ for\ godparents|aikido\ ticket\ benefits\ for\ godparents|aikido\ ticket\ benefit\ for\ godmothers|aikido\ ticket\ benefits\ for\ godmothers|aikido\ ticket\ benefit\ for\ godfathers|aikido\ ticket\ benefits\ for\ godfathers|aikido\ ticket\ benefit\ for\ boyfriends|aikido\ ticket\ benefits\ for\ boyfriends|aikido\ ticket\ benefit\ for\ girlfriends|aikido\ ticket\ benefits\ for\ girlfriends|aikido\ ticket\ benefit\ marketplace|aikido\ ticket\ benefits\ marketplace|aikido\ ticket\ benefit\ store|aikido\ ticket\ benefits\ store|aikido\ ticket\ benefit\ shop|aikido\ ticket\ benefits\ shop|aikido\ ticket\ benefit\ catalog|aikido\ ticket\ benefits\ catalog|aikido\ ticket\ benefit\ catalogue|aikido\ ticket\ benefits\ catalogue|aikido\ ticket\ benefit\ directory|aikido\ ticket\ benefits\ directory|aikido\ ticket\ benefit\ guide|aikido\ ticket\ benefits\ guide|aikido\ ticket\ benefit\ handbook|aikido\ ticket\ benefits\ handbook|aikido\ ticket\ benefit\ every\ other\ month|aikido\ ticket\ benefits\ every\ other\ month|aikido\ ticket\ benefit\ every\ other\ year|aikido\ ticket\ benefits\ every\ other\ year|aikido\ ticket\ benefit\ every\ other\ week|aikido\ ticket\ benefits\ every\ other\ week|aikido\ ticket\ benefit\ twice\ weekly|aikido\ ticket\ benefits\ twice\ weekly|aikido\ ticket\ benefit\ twice\ monthly|aikido\ ticket\ benefits\ twice\ monthly|aikido\ ticket\ benefit\ twice\ yearly|aikido\ ticket\ benefits\ twice\ yearly|aikido\ ticket\ benefit\ once\ weekly|aikido\ ticket\ benefits\ once\ weekly|aikido\ ticket\ benefits\.\.\.|"aikido\ ticket\ benefit"|"aikido\ ticket\ benefits"|'aikido\ ticket\ benefit'|'aikido\ ticket\ benefits'|“aikido\ ticket\ benefit”|“aikido\ ticket\ benefits”|‘aikido\ ticket\ benefit’|‘aikido\ ticket\ benefits’|\[aikido\ ticket\ benefit\]|\[aikido\ ticket\ benefits\]|\{aikido\ ticket\ benefit\}|\{aikido\ ticket\ benefits\}|«aikido\ ticket\ benefit»|«aikido\ ticket\ benefits»|\(aikido\ ticket\ benefit|\(aikido\ ticket\ benefits|\[aikido\ ticket\ benefit|\[aikido\ ticket\ benefits|aikido​\ ticket\ benefit|aikido​\ ticket\ benefits|aikido\ ticket\ bene​fit|aikido\ ticket\ bene​fits|aikido‌\ ticket\ benefit|aikido‌\ ticket\ benefits|aikido\ ticket\ bene‌fit|aikido\ ticket\ bene‌fits|aikido‍\ ticket\ benefit|aikido‍\ ticket\ benefits|aikido\ ticket\ bene‍fit|aikido\ ticket\ bene‍fits|aikido­\ ticket\ benefit|aikido­\ ticket\ benefits|aikido\ ticket\ bene­fit|aikido\ ticket\ bene­fits|aikido⁠\ ticket\ benefit|aikido⁠\ ticket\ benefits|aikido\ ticket\ bene⁠fit|aikido\ ticket\ bene⁠fits|aikido﻿\ ticket\ benefit|aikido﻿\ ticket\ benefits|aikido\ ticket\ bene﻿fit|aikido\ ticket\ bene﻿fits|aikido\ ticket\ benefit\ \&\ perks|aikido\ ticket\ benefits\ \&\ perks|aikido\ ticket\ benefit\ \+\ perks|aikido\ ticket\ benefits\ \+\ perks|aikido\ ticket\ benefit\ \&\ benefits|aikido\ ticket\ benefits\ \&\ benefits|aikido\ ticket\ benefit\ \+\ benefits|aikido\ ticket\ benefits\ \+\ benefits|aikido\ ticket\ benefit\ \&\ extras|aikido\ ticket\ benefits\ \&\ extras|aikido\ ticket\ benefit\ \+\ extras|aikido\ ticket\ benefits\ \+\ extras|plus\ aikido\ ticket\ benefit|plus\ aikido\ ticket\ benefits|plus\ aikido\ ticket\ benefit\ program|plus\ aikido\ ticket\ benefits\ program|also\ aikido\ ticket\ benefit|also\ aikido\ ticket\ benefits|also\ aikido\ ticket\ benefit\ program|also\ aikido\ ticket\ benefits\ program|our\ aikido\ ticket\ benefit\ scheme|our\ aikido\ ticket\ benefits\ scheme|our\ aikido\ ticket\ benefit\ perk|our\ aikido\ ticket\ benefits\ perk|your\ aikido\ ticket\ benefits\ program|your\ aikido\ ticket\ benefits\ plan|your\ aikido\ ticket\ benefit\ package|your\ aikido\ ticket\ benefits\ package|your\ aikido\ ticket\ benefit\ scheme|your\ aikido\ ticket\ benefits\ scheme|your\ aikido\ ticket\ benefit\ perk|your\ aikido\ ticket\ benefits\ perk|the\ aikido\ ticket\ benefits\ program|the\ aikido\ ticket\ benefits\ scheme|the\ aikido\ ticket\ benefits\ perk|a\ aikido\ ticket\ benefits\ scheme|a\ aikido\ ticket\ benefits\ perk|free\ aikido\ ticket\ benefit\ package|free\ aikido\ ticket\ benefits\ package|free\ aikido\ ticket\ benefit\ scheme|free\ aikido\ ticket\ benefits\ scheme|free\ aikido\ ticket\ benefit\ perk|free\ aikido\ ticket\ benefits\ perk|staff\ aikido\ ticket\ benefits\ program|staff\ aikido\ ticket\ benefit\ plan|staff\ aikido\ ticket\ benefits\ plan|staff\ aikido\ ticket\ benefit\ package|staff\ aikido\ ticket\ benefits\ package|staff\ aikido\ ticket\ benefit\ scheme|staff\ aikido\ ticket\ benefits\ scheme|staff\ aikido\ ticket\ benefit\ perk|staff\ aikido\ ticket\ benefits\ perk|employee\ aikido\ ticket\ benefits\ plan|employee\ aikido\ ticket\ benefit\ package|employee\ aikido\ ticket\ benefits\ package|employee\ aikido\ ticket\ benefit\ scheme|employee\ aikido\ ticket\ benefits\ scheme|employee\ aikido\ ticket\ benefit\ perk|employee\ aikido\ ticket\ benefits\ perk|monthly\ aikido\ ticket\ benefit\ scheme|monthly\ aikido\ ticket\ benefits\ scheme|monthly\ aikido\ ticket\ benefit\ perk|monthly\ aikido\ ticket\ benefits\ perk|annual\ aikido\ ticket\ benefits\ program|annual\ aikido\ ticket\ benefits\ plan|annual\ aikido\ ticket\ benefits\ package|annual\ aikido\ ticket\ benefit\ scheme|annual\ aikido\ ticket\ benefits\ scheme|annual\ aikido\ ticket\ benefit\ perk|annual\ aikido\ ticket\ benefits\ perk|generous\ aikido\ ticket\ benefits\ plan|generous\ aikido\ ticket\ benefits\ package|generous\ aikido\ ticket\ benefit\ scheme|generous\ aikido\ ticket\ benefits\ scheme|generous\ aikido\ ticket\ benefit\ perk|generous\ aikido\ ticket\ benefits\ perk|paid\ aikido\ ticket\ benefit\ program|paid\ aikido\ ticket\ benefits\ program|paid\ aikido\ ticket\ benefit\ plan|paid\ aikido\ ticket\ benefits\ plan|paid\ aikido\ ticket\ benefit\ package|paid\ aikido\ ticket\ benefits\ package|paid\ aikido\ ticket\ benefit\ scheme|paid\ aikido\ ticket\ benefits\ scheme|paid\ aikido\ ticket\ benefit\ perk|paid\ aikido\ ticket\ benefits\ perk|includes\ aikido\ ticket\ benefits\ program|includes\ aikido\ ticket\ benefit\ plan|includes\ aikido\ ticket\ benefits\ plan|includes\ aikido\ ticket\ benefit\ package|includes\ aikido\ ticket\ benefits\ package|includes\ aikido\ ticket\ benefit\ scheme|includes\ aikido\ ticket\ benefits\ scheme|includes\ aikido\ ticket\ benefit\ perk|includes\ aikido\ ticket\ benefits\ perk|with\ aikido\ ticket\ benefit\ program|with\ aikido\ ticket\ benefits\ program|with\ aikido\ ticket\ benefit\ plan|with\ aikido\ ticket\ benefits\ plan|with\ aikido\ ticket\ benefit\ package|with\ aikido\ ticket\ benefits\ package|with\ aikido\ ticket\ benefit\ scheme|with\ aikido\ ticket\ benefits\ scheme|with\ aikido\ ticket\ benefit\ perk|with\ aikido\ ticket\ benefits\ perk|aikido\ ticket\ benefit\ for\ fiances|aikido\ ticket\ benefits\ for\ fiances|aikido\ ticket\ benefit\ for\ fiancees|aikido\ ticket\ benefits\ for\ fiancees|aikido\ ticket\ benefit\ for\ roommates|aikido\ ticket\ benefits\ for\ roommates|aikido\ ticket\ benefit\ for\ housemates|aikido\ ticket\ benefits\ for\ housemates|aikido\ ticket\ benefit\ for\ neighbors|aikido\ ticket\ benefits\ for\ neighbors|aikido\ ticket\ benefit\ for\ neighbours|aikido\ ticket\ benefits\ for\ neighbours|aikido\ ticket\ benefit\ for\ guests|aikido\ ticket\ benefits\ for\ guests|aikido\ ticket\ benefit\ for\ visitors|aikido\ ticket\ benefits\ for\ visitors|aikido\ ticket\ benefit\ lounge|aikido\ ticket\ benefits\ lounge|aikido\ ticket\ benefit\ room|aikido\ ticket\ benefits\ room|aikido\ ticket\ benefit\ space|aikido\ ticket\ benefits\ space|aikido\ ticket\ benefit\ area|aikido\ ticket\ benefits\ area|aikido\ ticket\ benefit\ zone|aikido\ ticket\ benefits\ zone|aikido\ ticket\ benefit\ corner|aikido\ ticket\ benefits\ corner|aikido\ ticket\ benefit\ hub|aikido\ ticket\ benefits\ hub|aikido\ ticket\ benefit\ club|aikido\ ticket\ benefits\ club|aikido\ ticket\ benefit\ \$4000|aikido\ ticket\ benefits\ \$4000|aikido\ ticket\ benefit\ worth\ \$4000|aikido\ ticket\ benefits\ worth\ \$4000|aikido\ ticket\ benefit\ up\ to\ \$4000|aikido\ ticket\ benefits\ up\ to\ \$4000|aikido\ ticket\ benefit\ \$725|aikido\ ticket\ benefits\ \$725|aikido\ ticket\ benefit\ \$775|aikido\ ticket\ benefits\ \$775|aikido\ ticket\ benefit\ every\ fortnight|aikido\ ticket\ benefits\ every\ fortnight|aikido\ ticket\ benefit\ fortnightly|aikido\ ticket\ benefits\ fortnightly|aikido\ ticket\ benefit\ biweekly|aikido\ ticket\ benefits\ biweekly|aikido\ ticket\ benefit\ every\ two\ weeks|aikido\ ticket\ benefits\ every\ two\ weeks|aikido\ ticket\ benefit\ every\ two\ months|aikido\ ticket\ benefits\ every\ two\ months|aikido\ ticket\ benefit\~|aikido\ ticket\ benefits\~|aikido\ ticket\ benefit\*|aikido\ ticket\ benefits\*|aikido\ ticket\ benefit\ for\ landlords|aikido\ ticket\ benefits\ for\ landlords|aikido\ ticket\ benefit\ for\ landladies|aikido\ ticket\ benefits\ for\ landladies|aikido\ ticket\ benefit\ for\ tenants|aikido\ ticket\ benefits\ for\ tenants|aikido\ ticket\ benefit\ for\ renters|aikido\ ticket\ benefits\ for\ renters|aikido\ ticket\ benefit\ for\ homeowners|aikido\ ticket\ benefits\ for\ homeowners|aikido\ ticket\ benefit\ for\ residents|aikido\ ticket\ benefits\ for\ residents|aikido\ ticket\ benefit\ for\ occupants|aikido\ ticket\ benefits\ for\ occupants|aikido\ ticket\ benefit\ for\ dwellers|aikido\ ticket\ benefits\ for\ dwellers|aikido\ ticket\ benefit\ for\ lodgers|aikido\ ticket\ benefits\ for\ lodgers|aikido\ ticket\ benefit\ for\ boarders|aikido\ ticket\ benefits\ for\ boarders|aikido\ ticket\ benefit\ arena|aikido\ ticket\ benefits\ arena|aikido\ ticket\ benefit\ stadium|aikido\ ticket\ benefits\ stadium|aikido\ ticket\ benefit\ venue|aikido\ ticket\ benefits\ venue|aikido\ ticket\ benefit\ campus|aikido\ ticket\ benefits\ campus|aikido\ ticket\ benefit\ facility|aikido\ ticket\ benefits\ facility|aikido\ ticket\ benefit\ complex|aikido\ ticket\ benefits\ complex|aikido\ ticket\ benefit\ pavilion|aikido\ ticket\ benefits\ pavilion|aikido\ ticket\ benefit\ terrace|aikido\ ticket\ benefits\ terrace|aikido\ ticket\ benefit\ balcony|aikido\ ticket\ benefits\ balcony|aikido\ ticket\ benefit\ deck|aikido\ ticket\ benefits\ deck|aikido\ ticket\ benefit\ patio|aikido\ ticket\ benefits\ patio|aikido\ ticket\ benefit\ \$4500|aikido\ ticket\ benefits\ \$4500|aikido\ ticket\ benefit\ worth\ \$4500|aikido\ ticket\ benefits\ worth\ \$4500|aikido\ ticket\ benefit\ up\ to\ \$4500|aikido\ ticket\ benefits\ up\ to\ \$4500|aikido\ ticket\ benefit\ \$825|aikido\ ticket\ benefits\ \$825|aikido\ ticket\ benefit\ \$875|aikido\ ticket\ benefits\ \$875|aikido\ ticket\ benefit\ each\ quarter|aikido\ ticket\ benefits\ each\ quarter|aikido\ ticket\ benefit\ per\ quarter|aikido\ ticket\ benefits\ per\ quarter|aikido\ ticket\ benefit\ every\ semester|aikido\ ticket\ benefits\ every\ semester|aikido\ ticket\ benefit\ each\ semester|aikido\ ticket\ benefits\ each\ semester|aikido\ ticket\ benefit\ per\ semester|aikido\ ticket\ benefits\ per\ semester|aikido\ ticket\ benefit\ every\ trimester|aikido\ ticket\ benefits\ every\ trimester|aikido\ ticket\ benefit\^|aikido\ ticket\ benefits\^|aikido\ ticket\ benefit\#|aikido\ ticket\ benefits\#|aikido\ ticket\ benefit@|aikido\ ticket\ benefits@|•aikido\ ticket\ benefit|•aikido\ ticket\ benefits|\*\ aikido\ ticket\ benefit|\*\ aikido\ ticket\ benefits|>\ aikido\ ticket\ benefit|>\ aikido\ ticket\ benefits|—\ aikido\ ticket\ benefit|—\ aikido\ ticket\ benefits|–\ aikido\ ticket\ benefit|–\ aikido\ ticket\ benefits|enjoy\ aikido\ ticket\ benefit|enjoy\ aikido\ ticket\ benefits|enjoy\ aikido\ ticket\ benefit\ program|enjoy\ aikido\ ticket\ benefits\ program|get\ aikido\ ticket\ benefit|get\ aikido\ ticket\ benefits|get\ aikido\ ticket\ benefit\ program|get\ aikido\ ticket\ benefits\ program|receive\ aikido\ ticket\ benefit|receive\ aikido\ ticket\ benefits|receive\ aikido\ ticket\ benefit\ program|receive\ aikido\ ticket\ benefits\ program|offering\ aikido\ ticket\ benefit|offering\ aikido\ ticket\ benefits|offering\ aikido\ ticket\ benefit\ program|offering\ aikido\ ticket\ benefits\ program|providing\ aikido\ ticket\ benefit|providing\ aikido\ ticket\ benefits|providing\ aikido\ ticket\ benefit\ program|providing\ aikido\ ticket\ benefits\ program|featuring\ aikido\ ticket\ benefit|featuring\ aikido\ ticket\ benefits|featuring\ aikido\ ticket\ benefit\ program|featuring\ aikido\ ticket\ benefits\ program|aikido\ ticket\ benefit\ \&\ rewards|aikido\ ticket\ benefits\ \&\ rewards|aikido\ ticket\ benefit\ \+\ rewards|aikido\ ticket\ benefits\ \+\ rewards|aikido\ ticket\ benefit\ \&\ savings|aikido\ ticket\ benefits\ \&\ savings|aikido\ ticket\ benefit\ \+\ savings|aikido\ ticket\ benefits\ \+\ savings|aikido\ ticket\ benefit\ \&\ discounts|aikido\ ticket\ benefits\ \&\ discounts|aikido\ ticket\ benefit\ \+\ discounts|aikido\ ticket\ benefits\ \+\ discounts|‹aikido\ ticket\ benefit›|‹aikido\ ticket\ benefits›|„aikido\ ticket\ benefit“|„aikido\ ticket\ benefits“|〈aikido\ ticket\ benefit〉|〈aikido\ ticket\ benefits〉|​aikido\ ticket\ benefit|​aikido\ ticket\ benefits|aikido\ ticket\ benefit​|aikido\ ticket\ benefits​|⁠aikido\ ticket\ benefit|⁠aikido\ ticket\ benefits|aikido\ ticket\ benefit⁠|aikido\ ticket\ benefits⁠|﻿aikido\ ticket\ benefit|﻿aikido\ ticket\ benefits|aikido\ ticket\ benefit﻿|aikido\ ticket\ benefits﻿|great\ aikido\ ticket\ benefit|great\ aikido\ ticket\ benefits|great\ aikido\ ticket\ benefit\ program|discounted\ aikido\ ticket\ benefit|discounted\ aikido\ ticket\ benefits|discounted\ aikido\ ticket\ benefit\ program|employer\-paid\ aikido\ ticket\ benefit|employer\-paid\ aikido\ ticket\ benefits|employer\-paid\ aikido\ ticket\ benefit\ program|company\-paid\ aikido\ ticket\ benefit|company\-paid\ aikido\ ticket\ benefits|company\-paid\ aikido\ ticket\ benefit\ program|exclusive\ aikido\ ticket\ benefit|exclusive\ aikido\ ticket\ benefits|exclusive\ aikido\ ticket\ benefit\ program|premium\ aikido\ ticket\ benefit|premium\ aikido\ ticket\ benefits|premium\ aikido\ ticket\ benefit\ program|aikido\ ticket\ benefit\ after\ probation|aikido\ ticket\ benefits\ after\ probation|aikido\ ticket\ benefit\ for\ part\-time\ employees|aikido\ ticket\ benefits\ for\ part\-time\ employees|aikido\ ticket\ benefit\ for\ full\-time\ employees|aikido\ ticket\ benefits\ for\ full\-time\ employees|aikido\ ticket\ benefit\?\?|aikido\ ticket\ benefits\?\?|aikido\ ticket\ benefits!\?|aikido\ ticket\ benefit\ for\ customers|aikido\ ticket\ benefits\ for\ customers|aikido\ ticket\ benefit\ for\ clients|aikido\ ticket\ benefits\ for\ clients|aikido\ ticket\ benefits\ for\ members|aikido\ ticket\ benefit\ for\ subscribers|aikido\ ticket\ benefits\ for\ subscribers|aikido\ ticket\ benefit\ for\ patrons|aikido\ ticket\ benefits\ for\ patrons|aikido\ ticket\ benefit\ for\ shoppers|aikido\ ticket\ benefits\ for\ shoppers|aikido\ ticket\ benefit\ for\ buyers|aikido\ ticket\ benefits\ for\ buyers|aikido\ ticket\ benefit\ for\ users|aikido\ ticket\ benefits\ for\ users|aikido\ ticket\ benefit\ studio|aikido\ ticket\ benefits\ studio|aikido\ ticket\ benefit\ gymnasium|aikido\ ticket\ benefits\ gymnasium|aikido\ ticket\ benefit\ courtyard|aikido\ ticket\ benefits\ courtyard|aikido\ ticket\ benefit\ garden|aikido\ ticket\ benefits\ garden|aikido\ ticket\ benefit\ rooftop|aikido\ ticket\ benefits\ rooftop|aikido\ ticket\ benefit\ clubhouse|aikido\ ticket\ benefits\ clubhouse|aikido\ ticket\ benefit\ lodge|aikido\ ticket\ benefits\ lodge|aikido\ ticket\ benefit\ resort|aikido\ ticket\ benefits\ resort|aikido\ ticket\ benefit\ \$5000|aikido\ ticket\ benefits\ \$5000|aikido\ ticket\ benefit\ worth\ \$5000|aikido\ ticket\ benefits\ worth\ \$5000|aikido\ ticket\ benefit\ up\ to\ \$5000|aikido\ ticket\ benefits\ up\ to\ \$5000|aikido\ ticket\ benefit\ \$925|aikido\ ticket\ benefits\ \$925|aikido\ ticket\ benefit\ \$975|aikido\ ticket\ benefits\ \$975|aikido\ ticket\ benefit\ per\ annum|aikido\ ticket\ benefits\ per\ annum|aikido\ ticket\ benefit\ each\ trimester|aikido\ ticket\ benefits\ each\ trimester|aikido\ ticket\ benefit\ per\ trimester|aikido\ ticket\ benefits\ per\ trimester|aikido\ ticket\ benefit\ every\ academic\ year|aikido\ ticket\ benefits\ every\ academic\ year|aikido\ ticket\ benefit\ each\ academic\ year|aikido\ ticket\ benefits\ each\ academic\ year|claim\ aikido\ ticket\ benefit|claim\ aikido\ ticket\ benefits|redeem\ aikido\ ticket\ benefit|redeem\ aikido\ ticket\ benefits|unlock\ aikido\ ticket\ benefit|unlock\ aikido\ ticket\ benefits|access\ aikido\ ticket\ benefit|access\ aikido\ ticket\ benefits|explore\ aikido\ ticket\ benefit|explore\ aikido\ ticket\ benefits|discover\ aikido\ ticket\ benefit|discover\ aikido\ ticket\ benefits|aikido\ ticket\ benefit\ \&\ bonuses|aikido\ ticket\ benefits\ \&\ bonuses|aikido\ ticket\ benefit\ \+\ bonuses|aikido\ ticket\ benefits\ \+\ bonuses|aikido\ ticket\ benefit\ \&\ offers|aikido\ ticket\ benefits\ \&\ offers|aikido\ ticket\ benefit\ \+\ offers|aikido\ ticket\ benefits\ \+\ offers|aikido\ ticket\ benefit\ \&\ deals|aikido\ ticket\ benefits\ \&\ deals|aikido\ ticket\ benefit\ \+\ deals|aikido\ ticket\ benefits\ \+\ deals|《aikido\ ticket\ benefit》|《aikido\ ticket\ benefits》|「aikido\ ticket\ benefit」|「aikido\ ticket\ benefits」|【aikido\ ticket\ benefit】|【aikido\ ticket\ benefits】|aikido\ ticket\ benefit%|aikido\ ticket\ benefits%|amazing\ aikido\ ticket\ benefit|amazing\ aikido\ ticket\ benefits|amazing\ aikido\ ticket\ benefit\ program|wonderful\ aikido\ ticket\ benefit|wonderful\ aikido\ ticket\ benefits|wonderful\ aikido\ ticket\ benefit\ program|outstanding\ aikido\ ticket\ benefit|outstanding\ aikido\ ticket\ benefits|outstanding\ aikido\ ticket\ benefit\ program|exceptional\ aikido\ ticket\ benefit|exceptional\ aikido\ ticket\ benefits|exceptional\ aikido\ ticket\ benefit\ program|special\ aikido\ ticket\ benefit|special\ aikido\ ticket\ benefits|special\ aikido\ ticket\ benefit\ program|unique\ aikido\ ticket\ benefit|unique\ aikido\ ticket\ benefits|unique\ aikido\ ticket\ benefit\ program|\$200\ aikido\ ticket\ benefit|\$200\ aikido\ ticket\ benefits|\$500\ aikido\ ticket\ benefit|\$500\ aikido\ ticket\ benefits|aikido\ ticket\ benefit\ up\ to\ \$500|aikido\ ticket\ benefits\ up\ to\ \$500|aikido\ ticket\ benefit\ on\ fridays|aikido\ ticket\ benefits\ on\ fridays|aikido\ ticket\ benefit\ on\ weekends|aikido\ ticket\ benefits\ on\ weekends|aikido\ ticket\ benefit\ every\ friday|aikido\ ticket\ benefit\ each\ friday|aikido\ ticket\ benefit\ for\ athletes|aikido\ ticket\ benefits\ for\ athletes|aikido\ ticket\ benefit\ for\ players|aikido\ ticket\ benefits\ for\ players|aikido\ ticket\ benefit\ for\ coaches|aikido\ ticket\ benefits\ for\ coaches|aikido\ ticket\ benefit\ for\ referees|aikido\ ticket\ benefits\ for\ referees|aikido\ ticket\ benefit\ for\ spectators|aikido\ ticket\ benefits\ for\ spectators|aikido\ ticket\ benefit\ for\ fans|aikido\ ticket\ benefits\ for\ fans|aikido\ ticket\ benefit\ for\ supporters|aikido\ ticket\ benefits\ for\ supporters|aikido\ ticket\ benefit\ field|aikido\ ticket\ benefits\ field|aikido\ ticket\ benefit\ court|aikido\ ticket\ benefits\ court|aikido\ ticket\ benefit\ pitch|aikido\ ticket\ benefits\ pitch|aikido\ ticket\ benefit\ rink|aikido\ ticket\ benefits\ rink|aikido\ ticket\ benefit\ pool|aikido\ ticket\ benefits\ pool|aikido\ ticket\ benefit\ track|aikido\ ticket\ benefits\ track|aikido\ ticket\ benefit\ trail|aikido\ ticket\ benefits\ trail|aikido\ ticket\ benefit\ beach|aikido\ ticket\ benefits\ beach|aikido\ ticket\ benefit\ \$5500|aikido\ ticket\ benefits\ \$5500|aikido\ ticket\ benefit\ worth\ \$5500|aikido\ ticket\ benefits\ worth\ \$5500|aikido\ ticket\ benefit\ up\ to\ \$5500|aikido\ ticket\ benefits\ up\ to\ \$5500|aikido\ ticket\ benefit\ \$1025|aikido\ ticket\ benefits\ \$1025|aikido\ ticket\ benefit\ \$1075|aikido\ ticket\ benefits\ \$1075|aikido\ ticket\ benefit\ each\ season|aikido\ ticket\ benefits\ each\ season|aikido\ ticket\ benefit\ per\ season|aikido\ ticket\ benefits\ per\ season|aikido\ ticket\ benefit\ every\ term|aikido\ ticket\ benefits\ every\ term|aikido\ ticket\ benefit\ each\ term|aikido\ ticket\ benefits\ each\ term|aikido\ ticket\ benefit\ per\ term|aikido\ ticket\ benefits\ per\ term|join\ aikido\ ticket\ benefit|join\ aikido\ ticket\ benefits|try\ aikido\ ticket\ benefit|try\ aikido\ ticket\ benefits|book\ aikido\ ticket\ benefit|book\ aikido\ ticket\ benefits|reserve\ aikido\ ticket\ benefit|reserve\ aikido\ ticket\ benefits|schedule\ aikido\ ticket\ benefit|schedule\ aikido\ ticket\ benefits|attend\ aikido\ ticket\ benefit|attend\ aikido\ ticket\ benefits|aikido\ ticket\ benefit\ \&\ prizes|aikido\ ticket\ benefits\ \&\ prizes|aikido\ ticket\ benefit\ \+\ prizes|aikido\ ticket\ benefits\ \+\ prizes|aikido\ ticket\ benefit\ \&\ gifts|aikido\ ticket\ benefits\ \&\ gifts|aikido\ ticket\ benefit\ \+\ gifts|aikido\ ticket\ benefits\ \+\ gifts|aikido\ ticket\ benefit\ \&\ treats|aikido\ ticket\ benefits\ \&\ treats|aikido\ ticket\ benefit\ \+\ treats|aikido\ ticket\ benefits\ \+\ treats|〔aikido\ ticket\ benefit〕|〔aikido\ ticket\ benefits〕|『aikido\ ticket\ benefit』|『aikido\ ticket\ benefits』|aikido\ ticket\ benefit_|aikido\ ticket\ benefits_|aikido\ ticket\ benefit>|aikido\ ticket\ benefits>)[.!)]?$/.test(x));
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
