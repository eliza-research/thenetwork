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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:loure\ credit\ benefit|loure\ credit\ benefit\ program|loure\ credit\ provided\ benefit|loure\ credit\ allowance\ benefit|loure\ credit\ stipend\ benefit|loure\ credit\ coverage\ benefit|loure\ credit\ perk\ benefit\ program|loure\ credit\ access\ benefit\ program|loure\ credit\ benefit\ provided|employee\ loure\ credit\ benefit|loure\ credit\ benefit\ program\ provided|loure\ credit\ benefits|loure\ credit\ benefit\ included|loure\ credit\ benefit\ package|includes\ loure\ credit\ benefit|free\ loure\ credit\ benefit|loure\ credit\ benefit\-program|loure\-credit\ benefit\-program|loure\ credit\ benefit\ plan|loure\ credit\ benefit\ offered|loure\ credit\ benefits\ program|loure\ credit\-benefit|loure\-credit\ benefit|loure\-credit\-benefit|loure\ credit\-benefit\ program|loure\ credit\ benefits\ package|employee\ loure\ credit\ benefits|loure\ credit\ benefits\ included|loure\-credit\ benefits|loure\ credit\ benefits\ plan|loure\ credit\ benefits\ offered|includes\ loure\ credit\ benefits|free\ loure\ credit\ benefits|a\ loure\ credit\ benefit|the\ loure\ credit\ benefit|\(loure\ credit\ benefit\)|loure\ credit\ benefit\?|loure\ credit\ benefit:|loure\ credit\ benefits\ program\ provided|loure–credit\ benefit|a\ loure\ credit\ benefits|the\ loure\ credit\ benefits|free\ loure\ credit\ benefits\ program|includes\ loure\ credit\ benefit\ program|free\ loure\ credit\ benefit\ program|loure\ credit\ benefit\ available|loure\ credit\ benefits\ available|employee\ loure\ credit\ benefits\ program|our\ loure\ credit\ benefit|with\ loure\ credit\ benefit|loure\ credit–benefit|loure\ credit\ benefit\ for\ employees|loure\ credit\ benefits\ for\ employees|loure\ credit\ benefit\ for\ all\ employees|loure\ credit\ benefits\ for\ all\ employees|loure\ credit\ benefit\ for\ staff|loure\ credit\ benefits\ for\ staff|loure\ credit\ benefit\ for\ all\ staff|loure\ credit\ benefits\ for\ all\ staff|loure—credit\ benefit|loure\ credit—benefit|loure—credit\ benefits|loure\ credit—benefits|loure–credit\ benefits|loure\ credit–benefits|loure\ credit\-benefits|loure\-credit\-benefits|loure\ credit\-benefits\ program|loure\-credit\ benefits\ program|loure\-credit\ benefit\ program|loure\-credit\ benefit\ plan|loure\-credit\ benefits\ plan|loure\ credit\ benefit\ programs|loure\ credit\ benefits\ programs|loure\ credit\ benefits\-program|loure–credit\ benefit\ program|loure—credit\ benefit\ program|a\ loure\ credit\ benefit\ program|the\ loure\ credit\ benefit\ program|a\ loure\ credit\ benefits\ program|loure–credit–benefit|loure–credit–benefits|loure—credit—benefit|loure\ credit\ benefit\ for\ team|loure\ credit\ benefits\ for\ team|loure\ credit\ benefit\ for\ the\ team|loure\ credit\ benefits\ for\ the\ team|including\ loure\ credit\ benefit|including\ loure\ credit\ benefits|includes\ a\ loure\ credit\ benefit|includes\ the\ loure\ credit\ benefit|including\ a\ loure\ credit\ benefit|including\ the\ loure\ credit\ benefit|your\ loure\ credit\ benefit|loure\ credit\ benefit\ packages|loure\ credit\ benefit\ plans|loure\ credit\ benefits\ packages|loure\ credit\ benefits\ plans|loure\ credit\ benefit\ for\ everyone|loure\ credit\ benefits\ for\ everyone|loure\ credit\ benefit\ for\ members|loure\ credit\ benefit\ for\ workers|loure—credit—benefits|loure\ credit\ benefit\ for\ team\ members|loure\ credit\ benefits\ for\ team\ members|loure\ credit\ benefit\ for\ colleagues|loure\ credit\ benefits\ for\ colleagues|loure\ credit\ benefit\ for\ teammates|loure\ credit\ benefits\ for\ teammates|loure\ credit\ benefits\ for\ workers|loure\ credit\ benefit\ for\ all\ workers|loure\ credit\ benefit\ for\ personnel|loure\ credit\ benefits\ for\ personnel|loure\ credit\ benefits\ for\ all\ workers|loure\ credit\ benefit\ for\ all\ colleagues|loure\ credit\ benefits\ for\ all\ colleagues|loure\ credit\ benefit\ for\ all\ teammates|loure\ credit\ benefits\ for\ all\ teammates|loure\ credit\ benefit\ for\ all\ personnel|loure\ credit\ benefits\ for\ all\ personnel|loure\ credit\ benefits\ for\ all\ members|loure\ credit\ benefit\ for\ all\ members|loure\ credit\ benefit\ program\ for\ employees|loure\ credit\ benefits\ program\ for\ employees|loure\ credit\ benefit\ plan\ for\ staff|loure\ credit\ benefits\ plan\ for\ staff|loure\ credit\ benefit\ program\ for\ staff|loure\ credit\ benefit\ plan\ for\ employees|loure\ credit\ benefits\ program\ for\ staff|loure\ credit\ benefits\ plan\ for\ employees|loure\ credit\ benefit\ for\ our\ staff|loure\ credit\ benefits\ for\ our\ staff|loure\ credit\ benefit\ for\ our\ team|loure\ credit\ benefits\ for\ our\ team|loure\ credit\ benefit\ for\ our\ employees|employee\ loure\ credit\ benefit\ program|employee\ loure\ credit\ benefit\ plan|employees\ loure\ credit\ benefit\ program|staff\ loure\ credit\ benefit\ program|monthly\ loure\ credit\ benefit|monthly\ loure\ credit\ benefits|monthly\ loure\ credit\ benefit\ program|monthly\ loure\ credit\ benefits\ program|monthly\ loure\ credit\ benefit\ plan|monthly\ loure\ credit\ benefits\ plan|free\ loure\ credit\ benefit\ plan|free\ loure\ credit\ benefits\ plan|loure\ credit\ benefit\ plan\ provided|loure\ credit\ benefits\ plan\ provided|loure\ credit\ benefit\ package\ provided|our\ loure\ credit\ benefits|loure\-credit\ benefit\ for\ staff|loure\-credit\ benefits\ for\ staff|loure\-credit\ benefit\ for\ employees|loure\-credit\ benefit\ for\ team|loure\-credit\ benefit\ for\ all\ employees|loure\-credit\ benefit\ for\ all\ staff|loure\ credit\ benefit\ for\ contractors|loure\ credit\ benefits\ for\ contractors|loure\ credit\ benefit\ scheme|loure\ credit\ benefits\ scheme|a\ loure\-credit\-benefit|a\ loure\-credit\ benefit|a\ loure\ credit\-benefit|the\ loure\-credit\-benefit|the\ loure\-credit\ benefits|the\ loure\ credit\-benefits|the\ loure\-credit\-benefits|loure\-credit\ benefits\ programs|loure\-credit\-benefits\ programs|loure\ credit\-benefits\ programs|annual\ loure\ credit\ benefit|annual\ loure\ credit\ benefits|annual\ loure\ credit\ benefit\ program|annual\ loure\ credit\ benefit\ plan|loure\ credit\ benefit\ for\ interns|loure\ credit\ benefits\ for\ interns|loure\ credit\ benefit\ program\ for\ interns|generous\ loure\ credit\ benefit|generous\ loure\ credit\ benefits|loure\ credit\ benefit\ for\ you|loure\ credit\ benefits\ for\ you|with\ a\ loure\ credit\ benefit|with\ a\ loure\ credit\ benefits|loure\ credit\ benefit\ program\ for\ team|loure\ credit\ benefits\ program\ for\ team|loure\ credit\ benefit\ plan\ for\ team|loure\ credit\ benefits\ plan\ for\ team|loure\ credit\ benefit\ program\ for\ the\ team|loure\ credit\ benefit\ plan\ for\ the\ team|loure\ credit\ benefit\ program\ for\ our\ team|loure\ credit\ benefit\ plan\ for\ our\ team|loure\ credit\ benefit\ package\ for\ team|loure\ credit\ benefits\ package\ for\ team|loure\ credit\ benefit\ programs\ for\ team|loure\ credit\ benefit\ plans\ for\ team|loure\ credit\ benefit\ for\ new\ hires|loure\ credit\ benefits\ for\ new\ hires|loure\ credit\ benefit\ program\ for\ new\ hires|quarterly\ loure\ credit\ benefit|quarterly\ loure\ credit\ benefits|quarterly\ loure\ credit\ benefit\ program|quarterly\ loure\ credit\ benefit\ plan|loure\ credits\ benefit|loure\ credits\ benefits|loure\ credit\ benefit\ monthly|loure\ credit\ benefits\ monthly|wellness\ loure\ credit\ benefit|loure\ credit\ benefit\.\.\.|loure\ credit\ benefit\ program\ for\ all\ employees|loure\ credit\ benefit\ plan\ for\ all\ staff|loure\ credit\ benefit\ package\ for\ employees|loure\ credit\ benefit\ program\ for\ contractors|loure\ credit\ benefit\ scheme\ for\ employees|loure\ credit\ benefit\ for\ all\ team\ members|loure\ credit\ benefit\ available\ for\ employees|loure\ credit\ benefit\ included\ for\ staff|loure\ credit\ benefit\ stipend|loure\ credit\ benefit\ of\ \$100|loure\ credit\ benefits\ program\ for\ all\ employees|loure\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ loure\ credit\ benefit|free\ monthly\ loure\ credit\ benefits|monthly\ free\ loure\ credit\ benefit|free\ weekly\ loure\ credit\ benefit|free\ annual\ loure\ credit\ benefit|free\ quarterly\ loure\ credit\ benefit|weekly\ loure\ credit\ benefit|weekly\ loure\ credit\ benefits|daily\ loure\ credit\ benefit|daily\ loure\ credit\ benefits|generous\ loure\ credit\ benefit\ program|generous\ loure\ credit\ benefits\ program|generous\ loure\ credit\ benefit\ plan|generous\ loure\ credit\ benefit\ package|monthly\ loure\ credit\ benefit\ package|monthly\ loure\ credit\ benefits\ package|annual\ loure\ credit\ benefit\ package|quarterly\ loure\ credit\ benefit\ package|weekly\ loure\ credit\ benefit\ package|monthly\ loure\ credit\ stipend\ benefit|loure\ credit\ benefit\ entitlement|loure\ credit\ benefits\ entitlement|loure\ credit\ benefit\ offer|loure\ credit\ benefits\ offer|loure\ credit\ benefit\ perk|loure\ credit\ benefits\ perk|loure\ credit\ benefit\ available\ for\ staff|loure\ credit\ benefit\ \(included\)|loure\ credit\ benefits\ \(included\)|free\ loure\ credit\ benefit\ for\ staff|free\ loure\ credit\ benefits\ for\ staff|free\ loure\ credit\ benefit\ for\ employees|free\ loure\ credit\ benefits\ for\ employees|free\ loure\ credit\ benefit\ for\ team|free\ loure\ credit\ benefit\ for\ all\ staff|free\ loure\ credit\ benefit\ for\ our\ staff|free\ loure\ credit\ benefit\ for\ our\ team|our\ loure\ credit\ benefit\ program|our\ loure\ credit\ benefits\ program|our\ loure\ credit\ benefit\ plan|our\ loure\ credit\ benefits\ plan|our\ loure\ credit\ benefit\ package|our\ loure\ credit\ benefits\ package|your\ loure\ credit\ benefit\ program|your\ loure\ credit\ benefit\ plan|loure\ credit\ benefit\ for\ remote\ staff|loure\ credit\ benefits\ for\ remote\ staff|loure\ credit\ benefit\ for\ remote\ employees|loure\ credit\ benefits\ for\ remote\ employees|loure\ credit\ benefit\ for\ remote\ team|loure\ credit\ benefit\ for\ remote\ workers|loure\ credit\ benefit\ for\ remote\ team\ members|remote\ loure\ credit\ benefit|remote\ loure\ credit\ benefits|remote\ loure\ credit\ benefit\ program|loure\ credit\ benefit\ for\ hybrid\ staff|loure\ credit\ benefit\ for\ hybrid\ employees|hybrid\ loure\ credit\ benefit|loure\ credit\ benefit\ for\ on\-site\ staff|staff\ loure\ credit\ benefit|staff\ loure\ credit\ benefits|loure\ credit\ benefit\ schemes|loure\ credit\ benefits\ schemes|loure\ credit\ benefit\ of\ \$50|loure\ credit\ benefits\ of\ \$50|loure\ credit\ benefit\ of\ \$25|loure\ credit\ benefit\ of\ \$200|monthly\ free\ loure\ credit\ benefits|free\ monthly\ loure\ credit\ benefit\ program|with\ loure\ credit\ benefits|with\ the\ loure\ credit\ benefit|with\ the\ loure\ credit\ benefits|our\ loure\ credit\ benefit\ for\ staff|our\ loure\ credit\ benefits\ for\ staff|our\ loure\ credit\ benefit\ for\ employees|our\ loure\ credit\ benefit\ for\ team|your\ loure\ credit\ benefit\ for\ staff|loure\ credit\ benefits\ provided|loure\ credit\ benefit\ provided\ for\ staff|weekly\ loure\ credit\ benefit\ program|weekly\ loure\ credit\ benefits\ program|weekly\ loure\ credit\ benefit\ plan|daily\ loure\ credit\ benefit\ program|loure\ credit\ benefit\ for\ part\-timers|loure\ credit\ benefits\ for\ part\-timers|loure\ credit\ benefit\ for\ part\-time\ staff|loure\ credit\ benefit\ for\ full\-time\ staff|complimentary\ loure\ credit\ benefit|complimentary\ loure\ credit\ benefits|loure\ credit\ benefit\ for\ vendors|loure\ credit\ benefits\ for\ vendors|loure\ credit\ benefit\ onsite|loure\ credit\ benefits\ onsite|loure\ credit\ benefit\ on\-site|loure\ credit\ benefit\ for\ seasonal\ staff|loure\ credit\ benefits\ for\ seasonal\ staff|loure\ credit\ benefit\ for\ temporary\ staff|loure\ credit\ benefits\ for\ temporary\ staff|loure\ credit\ benefit\ for\ contract\ staff|loure\ credit\ benefits\ for\ contract\ staff|loure\ credit\ benefits\ for\ on\-site\ staff|loure\ credit\ benefits\ for\ on\-site\ employees|loure\ credit\ benefits\ for\ hybrid\ staff|loure\ credit\ benefits\ for\ hybrid\ employees|loure\ credit\ benefit\ for\ hybrid\ team|loure\ credit\ benefits\ for\ hybrid\ team|loure\ credit\ benefits\ for\ remote\ workers|loure\ credit\ benefit\ for\ on\-site\ team|loure\ credit\ benefits\ for\ on\-site\ team|loure\ credit\ benefit\ for\ on\-site\ workers|loure\ credit\ benefits\ for\ on\-site\ workers|loure\ credit\ benefit\ included\ for\ everyone|loure\ credit\ benefits\ included\ for\ everyone|loure\ credit\ benefit\ \(free\)|loure\ credit\ benefits\ \(free\)|loure\ credit\ benefit\ for\ seasonal\ employees|loure\ credit\ benefit\ for\ temporary\ employees|seasonal\ loure\ credit\ benefit|temporary\ loure\ credit\ benefit|loure\ credit\ benefit\ for\ seasonal\ workers|loure\ credit\ benefits\ for\ seasonal\ workers|loure\ credit\ benefit\ for\ contract\ workers|loure\ credit\ benefits\ for\ contract\ workers|loure\ credit\ benefit\ for\ hybrid\ workers|loure\ credit\ benefits\ for\ hybrid\ workers|loure\ credit\ benefit\ options|loure\ credit\ benefits\ options|loure\ credit\ benefit\ option|loure\ credit\ benefit\ for\ volunteers|loure\ credit\ benefits\ for\ volunteers|loure\ credit\ benefits\?|loure\ credit\ benefits:|loure\ credit\ benefits\.|loure\ credit\ benefits!|loure\ credit\ benefits\)|loure\ credit\ benefit\ included\ for\ all|employees\ loure\ credit\ benefit|employees\ loure\ credit\ benefits|a\ loure\ credit\ benefit\ for\ employees|a\ loure\ credit\ benefit\ for\ staff|the\ loure\ credit\ benefit\ for\ employees|the\ loure\ credit\ benefit\ for\ staff|loure\ credit\ benefit\ for\ the\ whole\ team|loure\ credit\ benefits\ for\ the\ whole\ team|loure\ credit\ benefit\ for\ everybody|loure\ credit\ benefits\ for\ everybody|paid\ loure\ credit\ benefit|paid\ loure\ credit\ benefits|loure\ credit\ benefit\ reimbursement|loure\ credit\ benefits\ reimbursement|loure\ credit\ benefit\ for\ new\ staff|loure\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ loure\ credit\ benefit|includes\ generous\ loure\ credit\ benefit|loure\ credit\ benefit\ for\ new\ employees|loure\ credit\ benefits\ for\ new\ employees|loure\ credit\ benefit\ for\ all|loure\ credit\ benefits\ for\ all|loure\ credit\ benefit\ for\ the\ staff|loure\ credit\ benefits\ for\ the\ staff|loure\ credit\ benefit\ for\ the\ employees|loure\ credit\ benefits\ for\ the\ employees|loure\ credit\ benefit\ for\ people|loure\ credit\ benefits\ for\ people|loure\ credit\ benefit\ for\ the\ office|loure\ credit\ benefits\ for\ the\ office|offers\ loure\ credit\ benefit|offers\ loure\ credit\ benefits|loure\ credit\ benefit\ at\ no\ cost|loure\ credit\ benefits\ at\ no\ cost|loure\ credit\ benefit\ annually|loure\ credit\ benefits\ annually|loure\ credit\ benefit\ yearly|loure\ credit\ benefits\ yearly|loure\ credit\ benefit\ for\ staff\ members|loure\ credit\ benefits\ for\ staff\ members|loure\ credit\ benefit\ of\ \$75|loure\ credit\ benefit\ of\ \$150|loure\ credit\ benefit\ of\ \$1000|yearly\ loure\ credit\ benefit|yearly\ loure\ credit\ benefits|we\ offer\ a\ loure\ credit\ benefit|we\ offer\ loure\ credit\ benefit|loure\ credit\ benefit\ applies|loure\ credit\ benefits\ apply|loure\ credit\ benefit\ eligibility|loure\ credit\ benefits\ eligibility|loure\ credit\ benefit\ for\ freelancers|loure\ credit\ benefits\ for\ freelancers|loure\ credit\ benefit\ for\ gig\ workers|loure\ credit\ benefit\ for\ shift\ workers|loure\ credit\ benefit\ for\ night\ staff|loure\ credit\ benefit\ for\ weekend\ staff|loure\ credit\ benefit\ for\ hourly\ staff|loure\ credit\ benefit\ for\ managers|loure\ credit\ benefit\ for\ directors|loure\ credit\ benefit\ for\ drivers|loure\ credit\ benefit\ for\ nurses|loure\ credit\ benefit\ for\ trainees|loure\ credit\ benefit\ for\ part\-time\ workers|loure\ credit\ benefits\ for\ part\-time\ workers|loure\ credit\ benefit\ for\ full\-time\ workers|loure\ credit\ benefits\ for\ full\-time\ workers|loure\ credit\ benefit\ for\ our\ contractors|loure\ credit\ benefits\ for\ our\ contractors|loure\ credit\ benefit\ of\ \$250|loure\ credit\ benefit\ of\ \$300|loure\ credit\ benefit\ worth\ \$100|loure\ credit\ benefit\ worth\ \$500|loure\ credit\ benefit\ up\ to\ \$100|loure\ credit\ benefits\ up\ to\ \$100|loure\ credit\ benefit\ \(monthly\)|loure\ credit\ benefits\ \(monthly\)|loure\ credit\ benefit\ \(remote\)|loure\ credit\ benefit\ \(for\ employees\)|loure\ credit\ benefit\ subsidy|loure\ credit\ benefit\ discount|loure\ credit\ benefit\ voucher|subsidized\ loure\ credit\ benefit|subsidized\ loure\ credit\ benefits|company\ loure\ credit\ benefit|company\ loure\ credit\ benefits|loure\ credit\ benefit\ –\ program|loure\ credit\ benefit\ –\ included|loure\ credit\ benefit!!|loure\ credit\ benefits!!|loure\ credit\ benefit!\?|loure\ credit\ benefit\ for\ students|loure\ credit\ benefits\ for\ students|loure\ credit\ benefit\ for\ learners|loure\ credit\ benefits\ for\ learners|loure\ credit\ benefit\ for\ pupils|loure\ credit\ benefit\ for\ teachers|loure\ credit\ benefit\ for\ parents|loure\ credit\ benefit\ for\ graduates|loure\ credit\ benefit\ for\ alumni|loure\ credit\ benefit\ for\ a\ student|student\ loure\ credit\ benefit|student\ loure\ credit\ benefits|loure\ credit\ benefit\ credit|loure\ credit\ benefits\ credit|loure\ credit\ benefit\ credits|loure\ credit\ benefit\ worth\ \$250|loure\ credit\ benefits\ worth\ \$250|loure\ credit\ benefit\ worth\ \$50|loure\ credit\ benefit\ worth\ \$200|loure\ credit\ benefit\ worth\ \$75|loure\ credit\ benefit\ worth\ \$150|loure\ credit\ benefit\ of\ \$500|loure\ credit\ benefits\ of\ \$500|loure\ credit\ benefit\ up\ to\ \$250|loure\ credit\ benefits\ up\ to\ \$250|loure\ credit\ benefit\ allowance|loure\ credit\ benefits\ allowance|loure\ credit\ benefit\ cashback|loure\ credit\ benefit\ rebate|loure\ credit\ benefit\ refund|loure\ credit\ benefit\-programs|loure\ credit\ benefits\-programs|loure\ credit\ benefit\-plans|loure\ credit\ benefit\-packages|loure\ credit\ benefit–program|loure\ credit\ benefit–programs|loure\ credit\ benefit–plan|loure\ credit\ benefit–plans|loure\ credit\ benefit–package|loure\ credit\ benefit–packages|loure\ credit\ benefits–program|loure\ credit\ benefits–programs|loure\ credit\ benefit—program|loure\ credit\ benefit—programs|loure\ credit\ benefit—plan|loure\ credit\ benefit—package|loure\ credit\ benefit\ \(staff\)|loure\ credit\ benefits\ \(staff\)|loure\ credit\ benefit\ \(employees\)|loure\ credit\ benefit\ \(team\)|loure\ credit\ benefit\ \(all\ staff\)|loure\ credit\ benefit\ \(everyone\)|loure\ credit\ benefit\ \(for\ staff\)|no\ loure\ credit\ benefit|no\ loure\ credit\ benefits|loure\ credit\ benefit\ policy|loure\ credit\ benefits\ policy|loure\ credit\ benefit\ policies|loure\ credit\ benefits–plan|loure\ credit\ benefits–plans|loure\ credit\ benefits–package|loure\ credit\ benefits–packages|loure\ credit\ benefits—program|loure\ credit\ benefits—programs|loure\ credit\ benefits—plan|loure\ credit\ benefits—plans|loure\ credit\ benefits—package|loure\ credit\ benefits—packages|loure\ credit\ benefit—plans|loure\ credit\ benefit—packages|loure\ credit\ benefit\-perk|loure\ credit\ benefit\-perks|loure\ credit\ benefits\-perk|loure\ credit\ benefit\-scheme|loure\ credit\ benefit\-schemes|loure\ credit\ benefit\-option|loure\ credit\ benefit\-options|loure\ credit\ benefit\-policy|loure\ credit\ benefit\-policies|loure\ credit\ benefit\-entitlement|loure\ credit\ benefit\-reimbursement|loure\ credit\ benefit\-stipend|loure\ credit\ benefit\-allowance|a\ loure\ credit\ benefit\ plan|a\ loure\ credit\ benefit\ plans|a\ loure\ credit\ benefit\ package|a\ loure\ credit\ benefit\ packages|a\ loure\ credit\ benefits\ plan|a\ loure\ credit\ benefits\ package|a\ loure\ credit\ benefit\ perk|a\ loure\ credit\ benefit\ scheme|a\ loure\ credit\ benefit\ policy|the\ loure\ credit\ benefit\ plan|the\ loure\ credit\ benefit\ package|the\ loure\ credit\ benefits\ plan|the\ loure\ credit\ benefits\ package|the\ loure\ credit\ benefit\ perk|the\ loure\ credit\ benefit\ scheme|loure\ credit\ benefit\ today|loure\ credit\ benefits\ today|loure\ credit\ benefit\ now|loure\ credit\ benefits\ now|loure\ credit\ benefit\ plan\ today|loure\ credit\ benefit\ program\ today|loure\ credit\ benefit\ of\ \$400|loure\ credit\ benefits\ of\ \$400|loure\ credit\ benefit\ worth\ \$400|loure\ credit\ benefits\ worth\ \$400|loure\ credit\ benefit\ up\ to\ \$400|loure\ credit\ benefits\ up\ to\ \$400|loure\ credit\ benefit\ of\ \$600|loure\ credit\ benefits\ of\ \$600|loure\ credit\ benefit\ worth\ \$600|loure\ credit\ benefits\ worth\ \$600|loure\ credit\ benefit\ up\ to\ \$600|loure\ credit\ benefits\ up\ to\ \$600|loure\ credit\ benefit\ of\ \$800|loure\ credit\ benefits\ of\ \$800|loure\ credit\ benefit\ worth\ \$800|loure\ credit\ benefits\ worth\ \$800|loure\ credit\ benefit\ up\ to\ \$800|loure\ credit\ benefits\ up\ to\ \$800|loure\ credit\ benefit\ for\ dads|loure\ credit\ benefits\ for\ dads|loure\ credit\ benefit\ for\ fathers|loure\ credit\ benefits\ for\ fathers|loure\ credit\ benefits\ for\ parents|loure\ credit\ benefit\ for\ crew|loure\ credit\ benefits\ for\ crew|loure\ credit\ benefit\ for\ aides|loure\ credit\ benefits\ for\ aides|loure\ credit\ benefit\ for\ temps|loure\ credit\ benefits\ for\ temps|loure\ credit\ benefit\ for\ helpers|loure\ credit\ benefits\ for\ helpers|loure\ credit\ benefit\ for\ apprentices|loure\ credit\ benefits\ for\ apprentices|loure\ credit\ benefit\ for\ applicants|loure\ credit\ benefits\ for\ applicants|loure\ credit\ benefit\ for\ candidates|loure\ credit\ benefits\ for\ candidates|loure\ credit\ benefit\ for\ executives|loure\ credit\ benefits\ for\ executives|loure\ credit\ benefit\ bonus|loure\ credit\ benefits\ bonus|loure\ credit\ benefit\ grant|loure\ credit\ benefits\ grant|loure\ credit\ benefit\ points|loure\ credit\ benefits\ points|loure\ credit\ benefit\ reward|loure\ credit\ benefits\ reward|loure\ credit\ benefit\ coverage|loure\ credit\ benefits\ coverage|loure\ credit\ benefit\ fund|loure\ credit\ benefits\ fund|loure\ credit\ benefit\ support|loure\ credit\ benefits\ support|additional\ loure\ credit\ benefit|additional\ loure\ credit\ benefits|extra\ loure\ credit\ benefit|extra\ loure\ credit\ benefits|loure\ credit\ benefit\ \$400|loure\ credit\ benefits\ \$400|loure\ credit\ benefit\ \$600|loure\ credit\ benefits\ \$600|loure\ credit\ benefit\ \$800|loure\ credit\ benefits\ \$800|loure\ credit\ benefit\ \$900|loure\ credit\ benefits\ \$900|loure\ credit\ benefit\ of\ \$900|loure\ credit\ benefits\ of\ \$900|loure\ credit\ benefit\ worth\ \$900|loure\ credit\ benefits\ worth\ \$900|loure\ credit\ benefit\ up\ to\ \$900|loure\ credit\ benefits\ up\ to\ \$900|loure\ credit\ benefit\ for\ moms|loure\ credit\ benefits\ for\ moms|loure\ credit\ benefit\ for\ mothers|loure\ credit\ benefits\ for\ mothers|loure\ credit\ benefit\ for\ kids|loure\ credit\ benefits\ for\ kids|loure\ credit\ benefit\ for\ children|loure\ credit\ benefits\ for\ children|loure\ credit\ benefit\ for\ seniors|loure\ credit\ benefits\ for\ seniors|loure\ credit\ benefit\ for\ retirees|loure\ credit\ benefits\ for\ retirees|loure\ credit\ benefit\ for\ veterans|loure\ credit\ benefits\ for\ veterans|loure\ credit\ benefit\ for\ spouses|loure\ credit\ benefits\ for\ spouses|loure\ credit\ benefit\ for\ partners|loure\ credit\ benefits\ for\ partners|loure\ credit\ benefit\ for\ families|loure\ credit\ benefits\ for\ families|loure\ credit\ benefit\ for\ dependents|loure\ credit\ benefits\ for\ dependents|loure\ credit\ benefit\ card|loure\ credit\ benefits\ card|loure\ credit\ benefit\ pass|loure\ credit\ benefits\ pass|loure\ credit\ benefit\ access|loure\ credit\ benefits\ access|loure\ credit\ benefit\ entry|loure\ credit\ benefits\ entry|loure\ credit\ benefit\ \$1000|loure\ credit\ benefits\ \$1000|loure\ credit\ benefit\ worth\ \$1000|loure\ credit\ benefits\ worth\ \$1000|loure\ credit\ benefit\ up\ to\ \$1000|loure\ credit\ benefits\ up\ to\ \$1000|loure\ credit\ benefit\ \$125|loure\ credit\ benefits\ \$125|loure\ credit\ benefit\ \$175|loure\ credit\ benefits\ \$175|loure\ credit\ benefit\ for\ grandparents|loure\ credit\ benefits\ for\ grandparents|loure\ credit\ benefit\ for\ toddlers|loure\ credit\ benefits\ for\ toddlers|loure\ credit\ benefit\ for\ infants|loure\ credit\ benefits\ for\ infants|loure\ credit\ benefit\ for\ babies|loure\ credit\ benefits\ for\ babies|loure\ credit\ benefit\ for\ teens|loure\ credit\ benefits\ for\ teens|loure\ credit\ benefit\ for\ teenagers|loure\ credit\ benefits\ for\ teenagers|loure\ credit\ benefit\ for\ adults|loure\ credit\ benefits\ for\ adults|loure\ credit\ benefit\ for\ women|loure\ credit\ benefits\ for\ women|loure\ credit\ benefit\ for\ men|loure\ credit\ benefits\ for\ men|loure\ credit\ benefit\ for\ girls|loure\ credit\ benefits\ for\ girls|loure\ credit\ benefit\ for\ boys|loure\ credit\ benefits\ for\ boys|loure\ credit\ benefit\ ticket|loure\ credit\ benefits\ ticket|loure\ credit\ benefits\ voucher|loure\ credit\ benefit\ membership|loure\ credit\ benefits\ membership|loure\ credit\ benefit\ subscription|loure\ credit\ benefits\ subscription|loure\ credit\ benefit\ \$1500|loure\ credit\ benefits\ \$1500|loure\ credit\ benefit\ worth\ \$1500|loure\ credit\ benefits\ worth\ \$1500|loure\ credit\ benefit\ up\ to\ \$1500|loure\ credit\ benefits\ up\ to\ \$1500|loure\ credit\ benefit\ \$225|loure\ credit\ benefits\ \$225|loure\ credit\ benefit\ \$275|loure\ credit\ benefits\ \$275|loure\ credit\ benefit\ is\ included|loure\ credit\ benefits\ are\ included|loure\ credit\ benefit\ is\ provided|loure\ credit\ benefits\ are\ provided|loure\ credit\ benefit\ \-\ included|loure\ credit\ benefits\ \-\ included|loure\ credit\ benefit\ \-\ provided|loure\ credit\ benefits\ \-\ provided|a\ monthly\ loure\ credit\ benefit|a\ monthly\ loure\ credit\ benefits|the\ monthly\ loure\ credit\ benefit|loure\ credit\ benefit\ per\ month|loure\ credit\ benefits\ per\ month|loure\ credit\ benefit\ per\ year|loure\ credit\ benefits\ per\ year|loure\ credit\ benefit\ \(worth\ \$100\)|loure\ credit\ benefits\ \(worth\ \$100\)|loure\ credit\ benefit\ \&\ more|loure\ credit\ benefits\ \&\ more|loure\ credit\ benefit\ from\ day\ one|loure\ credit\ benefits\ from\ day\ one|loure\ credit\ benefit\ for\ every\ employee|loure\ credit\ benefits\ for\ every\ employee|loure\ credit\ benefit\ for\ each\ employee|loure\ credit\ benefits\ for\ each\ employee|loure\ credit\ benefit\ for\ every\ worker|loure\ credit\ benefits\ for\ every\ worker|loure\ credit\ benefit\ for\ each\ worker|loure\ credit\ benefits\ for\ each\ worker|loure\ credit\ benefit\ for\ employee|loure\ credit\ benefits\ for\ employee|loure\ credit\ benefit\ for\ worker|loure\ credit\ benefits\ for\ worker|loure\ credit\ benefit\ for\ all\ the\ staff|loure\ credit\ benefits\ for\ all\ the\ staff|loure\ credit\ benefit\ for\ all\ the\ employees|loure\ credit\ benefits\ for\ all\ the\ employees|loure\ credit\ benefit\ perks|loure\ credit\ benefits\ perks|loure\ credit\ benefit\ weekly|loure\ credit\ benefits\ weekly|loure\ credit\ benefit\ \$700|loure\ credit\ benefits\ \$700|loure\ credit\ benefit\ \$500|loure\ credit\ benefits\ \$500|loure\ credit\ benefit\ worth\ \$950|loure\ credit\ benefits\ worth\ \$950|loure\ credit\ benefit\ worth\ \$700|loure\ credit\ benefits\ worth\ \$700|loure\ credit\ benefit\ up\ to\ \$700|loure\ credit\ benefits\ up\ to\ \$700|loure\ credit\ benefit\ for\ sons|loure\ credit\ benefits\ for\ sons|loure\ credit\ benefit\ for\ daughters|loure\ credit\ benefits\ for\ daughters|loure\ credit\ benefit\ for\ siblings|loure\ credit\ benefits\ for\ siblings|loure\ credit\ benefit\ for\ brothers|loure\ credit\ benefits\ for\ brothers|loure\ credit\ benefit\ for\ sisters|loure\ credit\ benefits\ for\ sisters|loure\ credit\ benefit\ for\ husbands|loure\ credit\ benefits\ for\ husbands|loure\ credit\ benefit\ for\ wives|loure\ credit\ benefits\ for\ wives|loure\ credit\ benefit\ for\ grandchildren|loure\ credit\ benefits\ for\ grandchildren|loure\ credit\ benefit\ for\ nieces|loure\ credit\ benefits\ for\ nieces|loure\ credit\ benefit\ for\ nephews|loure\ credit\ benefits\ for\ nephews|loure\ credit\ benefit\ for\ uncles|loure\ credit\ benefits\ for\ uncles|loure\ credit\ benefit\ for\ aunts|loure\ credit\ benefits\ for\ aunts|loure\ credit\ benefit\ for\ cousins|loure\ credit\ benefits\ for\ cousins|loure\ credit\ benefit\ wallet|loure\ credit\ benefits\ wallet|loure\ credit\ benefit\ gift|loure\ credit\ benefits\ gift|loure\ credit\ benefit\ coupon|loure\ credit\ benefits\ coupon|loure\ credit\ benefit\ deal|loure\ credit\ benefits\ deal|loure\ credit\ benefit\ credit\ card|loure\ credit\ benefits\ credit\ card|loure\ credit\ benefit\ gift\ card|loure\ credit\ benefits\ gift\ card|loure\ credit\ benefit\ \$2000|loure\ credit\ benefits\ \$2000|loure\ credit\ benefit\ worth\ \$2000|loure\ credit\ benefits\ worth\ \$2000|loure\ credit\ benefit\ up\ to\ \$2000|loure\ credit\ benefits\ up\ to\ \$2000|loure\ credit\ benefit\ \$325|loure\ credit\ benefits\ \$325|loure\ credit\ benefit\ \$375|loure\ credit\ benefits\ \$375|loure\ credit\ benefit…|loure\ credit\ benefits…|loure\ credit\ benefit\ …|loure\ credit\ benefits\ …|loure\ credit\ benefit\-|loure\ credit\ benefits\-|loure\ credit\ benefit\ \-|loure\ credit\ benefits\ \-|loure\ credit\ benefit–|loure\ credit\ benefits–|loure\ credit\ benefit—|loure\ credit\ benefits—|loure\ credit\ benefit\ wallet\ for\ employees|loure\ credit\ benefits\ wallet\ for\ employees|loure\ credit\ benefit\ wallet\ for\ staff|loure\ credit\ benefits\ wallet\ for\ staff|loure\ credit\ benefit\ for\ in\-laws|loure\ credit\ benefits\ for\ in\-laws|loure\ credit\ benefit\ for\ stepchildren|loure\ credit\ benefits\ for\ stepchildren|loure\ credit\ benefit\ for\ stepkids|loure\ credit\ benefits\ for\ stepkids|loure\ credit\ benefit\ for\ foster\ children|loure\ credit\ benefits\ for\ foster\ children|loure\ credit\ benefit\ for\ adopted\ children|loure\ credit\ benefits\ for\ adopted\ children|loure\ credit\ benefit\ for\ godchildren|loure\ credit\ benefits\ for\ godchildren|loure\ credit\ benefit\ for\ grandsons|loure\ credit\ benefits\ for\ grandsons|loure\ credit\ benefit\ for\ granddaughters|loure\ credit\ benefits\ for\ granddaughters|loure\ credit\ benefit\ for\ great\-grandchildren|loure\ credit\ benefits\ for\ great\-grandchildren|loure\ credit\ benefit\ for\ parents\-in\-law|loure\ credit\ benefits\ for\ parents\-in\-law|loure\ credit\ benefit\ for\ mothers\-in\-law|loure\ credit\ benefits\ for\ mothers\-in\-law|loure\ credit\ benefit\ for\ fathers\-in\-law|loure\ credit\ benefits\ for\ fathers\-in\-law|loure\ credit\ benefit\ for\ sisters\-in\-law|loure\ credit\ benefits\ for\ sisters\-in\-law|loure\ credit\ benefit\ for\ brothers\-in\-law|loure\ credit\ benefits\ for\ brothers\-in\-law|loure\ credit\ benefit\ check|loure\ credit\ benefits\ check|loure\ credit\ benefit\ payout|loure\ credit\ benefits\ payout|loure\ credit\ benefit\ app|loure\ credit\ benefits\ app|loure\ credit\ benefit\ portal|loure\ credit\ benefits\ portal|loure\ credit\ benefit\ account|loure\ credit\ benefits\ account|loure\ credit\ benefit\ balance|loure\ credit\ benefits\ balance|loure\ credit\ benefit\ \$2500|loure\ credit\ benefits\ \$2500|loure\ credit\ benefit\ worth\ \$2500|loure\ credit\ benefits\ worth\ \$2500|loure\ credit\ benefit\ up\ to\ \$2500|loure\ credit\ benefits\ up\ to\ \$2500|loure\ credit\ benefit\ \$100|loure\ credit\ benefits\ \$100|loure\ credit\ benefit\ \$425|loure\ credit\ benefits\ \$425|loure\ credit\ benefit\ \$475|loure\ credit\ benefits\ \$475|loure\ credit\ benefit\ each\ month|loure\ credit\ benefits\ each\ month|loure\ credit\ benefit\ every\ month|loure\ credit\ benefits\ every\ month|loure\ credit\ benefit\ each\ year|loure\ credit\ benefits\ each\ year|loure\ credit\ benefit\ every\ year|loure\ credit\ benefits\ every\ year|loure\ credit\ benefit\ each\ week|loure\ credit\ benefits\ each\ week|loure\ credit\ benefit\ every\ week|loure\ credit\ benefits\ every\ week|loure\ credit\ benefit\ each\ day|loure\ credit\ benefits\ each\ day|loure\ credit\ benefit\ every\ day|loure\ credit\ benefits\ every\ day|loure\ credit\ benefit\ per\ week|loure\ credit\ benefits\ per\ week|loure\ credit\ benefit\ per\ day|loure\ credit\ benefits\ per\ day|loure\ credit\ benefit;|loure\ credit\ benefits;|loure\ credit\ benefit,|loure\ credit\ benefits,|loure\ credit\ benefit\ check\ for\ employees|loure\ credit\ benefits\ check\ for\ employees|loure\ credit\ benefit\ account\ for\ staff|loure\ credit\ benefits\ account\ for\ staff|free\ loure\ credit\ benefits\ for\ all\ staff|free\ loure\ credit\ benefit\ for\ all\ employees|free\ loure\ credit\ benefits\ for\ all\ employees|free\ loure\ credit\ benefits\ for\ team|free\ loure\ credit\ benefit\ for\ volunteers|free\ loure\ credit\ benefits\ for\ volunteers|free\ loure\ credit\ benefit\ for\ workers|free\ loure\ credit\ benefits\ for\ workers|free\ loure\ credit\ benefit\ for\ everyone|free\ loure\ credit\ benefits\ for\ everyone|free\ loure\ credit\ benefit\ for\ team\ members|free\ loure\ credit\ benefits\ for\ team\ members|free\ loure\ credit\ benefit\ for\ colleagues|free\ loure\ credit\ benefits\ for\ colleagues|includes\ loure\ credit\ benefit\ for\ staff|includes\ loure\ credit\ benefits\ for\ staff|includes\ loure\ credit\ benefit\ for\ employees|includes\ loure\ credit\ benefits\ for\ employees|includes\ loure\ credit\ benefit\ for\ all\ staff|includes\ loure\ credit\ benefits\ for\ all\ staff|includes\ loure\ credit\ benefit\ for\ all\ employees|includes\ loure\ credit\ benefits\ for\ all\ employees|includes\ loure\ credit\ benefit\ for\ team|includes\ loure\ credit\ benefits\ for\ team|includes\ loure\ credit\ benefit\ for\ volunteers|includes\ loure\ credit\ benefits\ for\ volunteers|includes\ loure\ credit\ benefit\ for\ workers|includes\ loure\ credit\ benefits\ for\ workers|includes\ loure\ credit\ benefit\ for\ everyone|includes\ loure\ credit\ benefits\ for\ everyone|includes\ loure\ credit\ benefit\ for\ team\ members|includes\ loure\ credit\ benefits\ for\ team\ members|includes\ loure\ credit\ benefit\ for\ colleagues|includes\ loure\ credit\ benefits\ for\ colleagues|with\ loure\ credit\ benefit\ for\ staff|with\ loure\ credit\ benefits\ for\ staff|with\ loure\ credit\ benefit\ for\ employees|with\ loure\ credit\ benefits\ for\ employees|with\ loure\ credit\ benefit\ for\ all\ staff|with\ loure\ credit\ benefits\ for\ all\ staff|with\ loure\ credit\ benefit\ for\ all\ employees|with\ loure\ credit\ benefits\ for\ all\ employees|with\ loure\ credit\ benefit\ for\ team|with\ loure\ credit\ benefits\ for\ team|with\ loure\ credit\ benefit\ for\ volunteers|with\ loure\ credit\ benefits\ for\ volunteers|with\ loure\ credit\ benefit\ for\ workers|with\ loure\ credit\ benefits\ for\ workers|with\ loure\ credit\ benefit\ for\ everyone|with\ loure\ credit\ benefits\ for\ everyone|with\ loure\ credit\ benefit\ for\ team\ members|with\ loure\ credit\ benefits\ for\ team\ members|with\ loure\ credit\ benefit\ for\ colleagues|with\ loure\ credit\ benefits\ for\ colleagues|our\ loure\ credit\ benefits\ for\ employees|our\ loure\ credit\ benefit\ for\ all\ staff|our\ loure\ credit\ benefits\ for\ all\ staff|our\ loure\ credit\ benefit\ for\ all\ employees|our\ loure\ credit\ benefits\ for\ all\ employees|our\ loure\ credit\ benefits\ for\ team|our\ loure\ credit\ benefit\ for\ volunteers|our\ loure\ credit\ benefits\ for\ volunteers|our\ loure\ credit\ benefit\ for\ workers|our\ loure\ credit\ benefits\ for\ workers|our\ loure\ credit\ benefit\ for\ everyone|our\ loure\ credit\ benefits\ for\ everyone|our\ loure\ credit\ benefit\ for\ team\ members|our\ loure\ credit\ benefits\ for\ team\ members|our\ loure\ credit\ benefit\ for\ colleagues|our\ loure\ credit\ benefits\ for\ colleagues|your\ loure\ credit\ benefits\ for\ staff|your\ loure\ credit\ benefit\ for\ employees|your\ loure\ credit\ benefits\ for\ employees|your\ loure\ credit\ benefit\ for\ all\ staff|your\ loure\ credit\ benefits\ for\ all\ staff|your\ loure\ credit\ benefit\ for\ all\ employees|your\ loure\ credit\ benefits\ for\ all\ employees|your\ loure\ credit\ benefit\ for\ team|your\ loure\ credit\ benefits\ for\ team|your\ loure\ credit\ benefit\ for\ volunteers|your\ loure\ credit\ benefits\ for\ volunteers|your\ loure\ credit\ benefit\ for\ workers|your\ loure\ credit\ benefits\ for\ workers|your\ loure\ credit\ benefit\ for\ everyone|your\ loure\ credit\ benefits\ for\ everyone|your\ loure\ credit\ benefit\ for\ team\ members|your\ loure\ credit\ benefits\ for\ team\ members|your\ loure\ credit\ benefit\ for\ colleagues|your\ loure\ credit\ benefits\ for\ colleagues|loure\ credit\ benefit\ for\ widows|loure\ credit\ benefits\ for\ widows|loure\ credit\ benefit\ for\ widowers|loure\ credit\ benefits\ for\ widowers|loure\ credit\ benefit\ for\ orphans|loure\ credit\ benefits\ for\ orphans|loure\ credit\ benefit\ for\ foster\ parents|loure\ credit\ benefits\ for\ foster\ parents|loure\ credit\ benefit\ for\ single\ parents|loure\ credit\ benefits\ for\ single\ parents|loure\ credit\ benefit\ for\ new\ parents|loure\ credit\ benefits\ for\ new\ parents|loure\ credit\ benefit\ for\ expecting\ mothers|loure\ credit\ benefits\ for\ expecting\ mothers|loure\ credit\ benefit\ for\ pregnant\ women|loure\ credit\ benefits\ for\ pregnant\ women|loure\ credit\ benefit\ helpline|loure\ credit\ benefits\ helpline|loure\ credit\ benefit\ hotline|loure\ credit\ benefits\ hotline|loure\ credit\ benefit\ center|loure\ credit\ benefits\ center|loure\ credit\ benefit\ centre|loure\ credit\ benefits\ centre|loure\ credit\ benefit\ office|loure\ credit\ benefits\ office|loure\ credit\ benefit\ desk|loure\ credit\ benefits\ desk|loure\ credit\ benefit\ line|loure\ credit\ benefits\ line|loure\ credit\ benefit\ \$3000|loure\ credit\ benefits\ \$3000|loure\ credit\ benefit\ worth\ \$3000|loure\ credit\ benefits\ worth\ \$3000|loure\ credit\ benefit\ up\ to\ \$3000|loure\ credit\ benefits\ up\ to\ \$3000|loure\ credit\ benefit\ \$525|loure\ credit\ benefits\ \$525|loure\ credit\ benefit\ \$575|loure\ credit\ benefits\ \$575|loure\ credit\ benefit\ twice\ a\ month|loure\ credit\ benefits\ twice\ a\ month|loure\ credit\ benefit\ twice\ a\ year|loure\ credit\ benefits\ twice\ a\ year|loure\ credit\ benefit\ once\ a\ month|loure\ credit\ benefits\ once\ a\ month|loure\ credit\ benefit\ once\ a\ year|loure\ credit\ benefits\ once\ a\ year|loure\ credit\ benefit\.\.|loure\ credit\ benefits\.\.|free\ loure\-credit\ benefit|free\ loure\-credit\ benefits|includes\ loure\-credit\ benefit|includes\ loure\-credit\ benefits|with\ loure\-credit\ benefit|with\ loure\-credit\ benefits|our\ loure\-credit\ benefit|our\ loure\-credit\ benefits|your\ loure\-credit\ benefit|your\ loure\-credit\ benefits|a\ loure\-credit\ benefits|the\ loure\-credit\ benefit|monthly\ loure\-credit\ benefit|monthly\ loure\-credit\ benefits|annual\ loure\-credit\ benefit|annual\ loure\-credit\ benefits|generous\ loure\-credit\ benefit|generous\ loure\-credit\ benefits|paid\ loure\-credit\ benefit|paid\ loure\-credit\ benefits|loure\-credit\ benefits\ for\ employees|loure\-credit\ benefits\ for\ all\ staff|loure\-credit\ benefits\ for\ all\ employees|loure\-credit\ benefits\ for\ team|loure\-credit\ benefit\ for\ volunteers|loure\-credit\ benefits\ for\ volunteers|loure\-credit\ benefit\ for\ workers|loure\-credit\ benefits\ for\ workers|loure\-credit\ benefit\ for\ everyone|loure\-credit\ benefits\ for\ everyone|loure\-credit\ benefit\ for\ team\ members|loure\-credit\ benefits\ for\ team\ members|loure\-credit\ benefit\ for\ colleagues|loure\-credit\ benefits\ for\ colleagues|loure\-credit\ benefit\ for\ contractors|loure\-credit\ benefits\ for\ contractors|loure\-credit\ benefit\ for\ interns|loure\-credit\ benefits\ for\ interns|loure\-credit\ benefit\ package|loure\-credit\ benefits\ package|loure\-credit\ benefit\ scheme|loure\-credit\ benefits\ scheme|loure\-credit\ benefit\ policy|loure\-credit\ benefits\ policy|loure\-credit\ benefit\ perk|loure\-credit\ benefits\ perk|loure\-credit\ benefit\ options|loure\-credit\ benefits\ options|loure\ credit\ benefit\ \$3500|loure\ credit\ benefits\ \$3500|loure\ credit\ benefit\ worth\ \$3500|loure\ credit\ benefits\ worth\ \$3500|loure\ credit\ benefit\ up\ to\ \$3500|loure\ credit\ benefits\ up\ to\ \$3500|loure\ credit\ benefit\ \$625|loure\ credit\ benefits\ \$625|loure\ credit\ benefit\ \$675|loure\ credit\ benefits\ \$675|loure\ credit\ benefit\ for\ stepparents|loure\ credit\ benefits\ for\ stepparents|loure\ credit\ benefit\ for\ stepmothers|loure\ credit\ benefits\ for\ stepmothers|loure\ credit\ benefit\ for\ stepfathers|loure\ credit\ benefits\ for\ stepfathers|loure\ credit\ benefit\ for\ godparents|loure\ credit\ benefits\ for\ godparents|loure\ credit\ benefit\ for\ godmothers|loure\ credit\ benefits\ for\ godmothers|loure\ credit\ benefit\ for\ godfathers|loure\ credit\ benefits\ for\ godfathers|loure\ credit\ benefit\ for\ boyfriends|loure\ credit\ benefits\ for\ boyfriends|loure\ credit\ benefit\ for\ girlfriends|loure\ credit\ benefits\ for\ girlfriends|loure\ credit\ benefit\ marketplace|loure\ credit\ benefits\ marketplace|loure\ credit\ benefit\ store|loure\ credit\ benefits\ store|loure\ credit\ benefit\ shop|loure\ credit\ benefits\ shop|loure\ credit\ benefit\ catalog|loure\ credit\ benefits\ catalog|loure\ credit\ benefit\ catalogue|loure\ credit\ benefits\ catalogue|loure\ credit\ benefit\ directory|loure\ credit\ benefits\ directory|loure\ credit\ benefit\ guide|loure\ credit\ benefits\ guide|loure\ credit\ benefit\ handbook|loure\ credit\ benefits\ handbook|loure\ credit\ benefit\ every\ other\ month|loure\ credit\ benefits\ every\ other\ month|loure\ credit\ benefit\ every\ other\ year|loure\ credit\ benefits\ every\ other\ year|loure\ credit\ benefit\ every\ other\ week|loure\ credit\ benefits\ every\ other\ week|loure\ credit\ benefit\ twice\ weekly|loure\ credit\ benefits\ twice\ weekly|loure\ credit\ benefit\ twice\ monthly|loure\ credit\ benefits\ twice\ monthly|loure\ credit\ benefit\ twice\ yearly|loure\ credit\ benefits\ twice\ yearly|loure\ credit\ benefit\ once\ weekly|loure\ credit\ benefits\ once\ weekly|loure\ credit\ benefits\.\.\.|"loure\ credit\ benefit"|"loure\ credit\ benefits"|'loure\ credit\ benefit'|'loure\ credit\ benefits'|“loure\ credit\ benefit”|“loure\ credit\ benefits”|‘loure\ credit\ benefit’|‘loure\ credit\ benefits’|\[loure\ credit\ benefit\]|\[loure\ credit\ benefits\]|\{loure\ credit\ benefit\}|\{loure\ credit\ benefits\}|«loure\ credit\ benefit»|«loure\ credit\ benefits»|\(loure\ credit\ benefit|\(loure\ credit\ benefits|\[loure\ credit\ benefit|\[loure\ credit\ benefits|loure​\ credit\ benefit|loure​\ credit\ benefits|loure\ credit\ bene​fit|loure\ credit\ bene​fits|loure‌\ credit\ benefit|loure‌\ credit\ benefits|loure\ credit\ bene‌fit|loure\ credit\ bene‌fits|loure‍\ credit\ benefit|loure‍\ credit\ benefits|loure\ credit\ bene‍fit|loure\ credit\ bene‍fits|loure­\ credit\ benefit|loure­\ credit\ benefits|loure\ credit\ bene­fit|loure\ credit\ bene­fits|loure⁠\ credit\ benefit|loure⁠\ credit\ benefits|loure\ credit\ bene⁠fit|loure\ credit\ bene⁠fits|loure﻿\ credit\ benefit|loure﻿\ credit\ benefits|loure\ credit\ bene﻿fit|loure\ credit\ bene﻿fits|loure\ credit\ benefit\ \&\ perks|loure\ credit\ benefits\ \&\ perks|loure\ credit\ benefit\ \+\ perks|loure\ credit\ benefits\ \+\ perks|loure\ credit\ benefit\ \&\ benefits|loure\ credit\ benefits\ \&\ benefits|loure\ credit\ benefit\ \+\ benefits|loure\ credit\ benefits\ \+\ benefits|loure\ credit\ benefit\ \&\ extras|loure\ credit\ benefits\ \&\ extras|loure\ credit\ benefit\ \+\ extras|loure\ credit\ benefits\ \+\ extras|plus\ loure\ credit\ benefit|plus\ loure\ credit\ benefits|plus\ loure\ credit\ benefit\ program|plus\ loure\ credit\ benefits\ program|also\ loure\ credit\ benefit|also\ loure\ credit\ benefits|also\ loure\ credit\ benefit\ program|also\ loure\ credit\ benefits\ program|our\ loure\ credit\ benefit\ scheme|our\ loure\ credit\ benefits\ scheme|our\ loure\ credit\ benefit\ perk|our\ loure\ credit\ benefits\ perk|your\ loure\ credit\ benefits\ program|your\ loure\ credit\ benefits\ plan|your\ loure\ credit\ benefit\ package|your\ loure\ credit\ benefits\ package|your\ loure\ credit\ benefit\ scheme|your\ loure\ credit\ benefits\ scheme|your\ loure\ credit\ benefit\ perk|your\ loure\ credit\ benefits\ perk|the\ loure\ credit\ benefits\ program|the\ loure\ credit\ benefits\ scheme|the\ loure\ credit\ benefits\ perk|a\ loure\ credit\ benefits\ scheme|a\ loure\ credit\ benefits\ perk|free\ loure\ credit\ benefit\ package|free\ loure\ credit\ benefits\ package|free\ loure\ credit\ benefit\ scheme|free\ loure\ credit\ benefits\ scheme|free\ loure\ credit\ benefit\ perk|free\ loure\ credit\ benefits\ perk|staff\ loure\ credit\ benefits\ program|staff\ loure\ credit\ benefit\ plan|staff\ loure\ credit\ benefits\ plan|staff\ loure\ credit\ benefit\ package|staff\ loure\ credit\ benefits\ package|staff\ loure\ credit\ benefit\ scheme|staff\ loure\ credit\ benefits\ scheme|staff\ loure\ credit\ benefit\ perk|staff\ loure\ credit\ benefits\ perk|employee\ loure\ credit\ benefits\ plan|employee\ loure\ credit\ benefit\ package|employee\ loure\ credit\ benefits\ package|employee\ loure\ credit\ benefit\ scheme|employee\ loure\ credit\ benefits\ scheme|employee\ loure\ credit\ benefit\ perk|employee\ loure\ credit\ benefits\ perk|monthly\ loure\ credit\ benefit\ scheme|monthly\ loure\ credit\ benefits\ scheme|monthly\ loure\ credit\ benefit\ perk|monthly\ loure\ credit\ benefits\ perk|annual\ loure\ credit\ benefits\ program|annual\ loure\ credit\ benefits\ plan|annual\ loure\ credit\ benefits\ package|annual\ loure\ credit\ benefit\ scheme|annual\ loure\ credit\ benefits\ scheme|annual\ loure\ credit\ benefit\ perk|annual\ loure\ credit\ benefits\ perk|generous\ loure\ credit\ benefits\ plan|generous\ loure\ credit\ benefits\ package|generous\ loure\ credit\ benefit\ scheme|generous\ loure\ credit\ benefits\ scheme|generous\ loure\ credit\ benefit\ perk|generous\ loure\ credit\ benefits\ perk|paid\ loure\ credit\ benefit\ program|paid\ loure\ credit\ benefits\ program|paid\ loure\ credit\ benefit\ plan|paid\ loure\ credit\ benefits\ plan|paid\ loure\ credit\ benefit\ package|paid\ loure\ credit\ benefits\ package|paid\ loure\ credit\ benefit\ scheme|paid\ loure\ credit\ benefits\ scheme|paid\ loure\ credit\ benefit\ perk|paid\ loure\ credit\ benefits\ perk|includes\ loure\ credit\ benefits\ program|includes\ loure\ credit\ benefit\ plan|includes\ loure\ credit\ benefits\ plan|includes\ loure\ credit\ benefit\ package|includes\ loure\ credit\ benefits\ package|includes\ loure\ credit\ benefit\ scheme|includes\ loure\ credit\ benefits\ scheme|includes\ loure\ credit\ benefit\ perk|includes\ loure\ credit\ benefits\ perk|with\ loure\ credit\ benefit\ program|with\ loure\ credit\ benefits\ program|with\ loure\ credit\ benefit\ plan|with\ loure\ credit\ benefits\ plan|with\ loure\ credit\ benefit\ package|with\ loure\ credit\ benefits\ package|with\ loure\ credit\ benefit\ scheme|with\ loure\ credit\ benefits\ scheme|with\ loure\ credit\ benefit\ perk|with\ loure\ credit\ benefits\ perk|loure\ credit\ benefit\ for\ fiances|loure\ credit\ benefits\ for\ fiances|loure\ credit\ benefit\ for\ fiancees|loure\ credit\ benefits\ for\ fiancees|loure\ credit\ benefit\ for\ roommates|loure\ credit\ benefits\ for\ roommates|loure\ credit\ benefit\ for\ housemates|loure\ credit\ benefits\ for\ housemates|loure\ credit\ benefit\ for\ neighbors|loure\ credit\ benefits\ for\ neighbors|loure\ credit\ benefit\ for\ neighbours|loure\ credit\ benefits\ for\ neighbours|loure\ credit\ benefit\ for\ guests|loure\ credit\ benefits\ for\ guests|loure\ credit\ benefit\ for\ visitors|loure\ credit\ benefits\ for\ visitors|loure\ credit\ benefit\ lounge|loure\ credit\ benefits\ lounge|loure\ credit\ benefit\ room|loure\ credit\ benefits\ room|loure\ credit\ benefit\ space|loure\ credit\ benefits\ space|loure\ credit\ benefit\ area|loure\ credit\ benefits\ area|loure\ credit\ benefit\ zone|loure\ credit\ benefits\ zone|loure\ credit\ benefit\ corner|loure\ credit\ benefits\ corner|loure\ credit\ benefit\ hub|loure\ credit\ benefits\ hub|loure\ credit\ benefit\ club|loure\ credit\ benefits\ club|loure\ credit\ benefit\ \$4000|loure\ credit\ benefits\ \$4000|loure\ credit\ benefit\ worth\ \$4000|loure\ credit\ benefits\ worth\ \$4000|loure\ credit\ benefit\ up\ to\ \$4000|loure\ credit\ benefits\ up\ to\ \$4000|loure\ credit\ benefit\ \$725|loure\ credit\ benefits\ \$725|loure\ credit\ benefit\ \$775|loure\ credit\ benefits\ \$775|loure\ credit\ benefit\ every\ fortnight|loure\ credit\ benefits\ every\ fortnight|loure\ credit\ benefit\ fortnightly|loure\ credit\ benefits\ fortnightly|loure\ credit\ benefit\ biweekly|loure\ credit\ benefits\ biweekly|loure\ credit\ benefit\ every\ two\ weeks|loure\ credit\ benefits\ every\ two\ weeks|loure\ credit\ benefit\ every\ two\ months|loure\ credit\ benefits\ every\ two\ months|loure\ credit\ benefit\~|loure\ credit\ benefits\~|loure\ credit\ benefit\*|loure\ credit\ benefits\*|loure\ credit\ benefit\ for\ landlords|loure\ credit\ benefits\ for\ landlords|loure\ credit\ benefit\ for\ landladies|loure\ credit\ benefits\ for\ landladies|loure\ credit\ benefit\ for\ tenants|loure\ credit\ benefits\ for\ tenants|loure\ credit\ benefit\ for\ renters|loure\ credit\ benefits\ for\ renters|loure\ credit\ benefit\ for\ homeowners|loure\ credit\ benefits\ for\ homeowners|loure\ credit\ benefit\ for\ residents|loure\ credit\ benefits\ for\ residents|loure\ credit\ benefit\ for\ occupants|loure\ credit\ benefits\ for\ occupants|loure\ credit\ benefit\ for\ dwellers|loure\ credit\ benefits\ for\ dwellers|loure\ credit\ benefit\ for\ lodgers|loure\ credit\ benefits\ for\ lodgers|loure\ credit\ benefit\ for\ boarders|loure\ credit\ benefits\ for\ boarders|loure\ credit\ benefit\ arena|loure\ credit\ benefits\ arena|loure\ credit\ benefit\ stadium|loure\ credit\ benefits\ stadium|loure\ credit\ benefit\ venue|loure\ credit\ benefits\ venue|loure\ credit\ benefit\ campus|loure\ credit\ benefits\ campus|loure\ credit\ benefit\ facility|loure\ credit\ benefits\ facility|loure\ credit\ benefit\ complex|loure\ credit\ benefits\ complex|loure\ credit\ benefit\ pavilion|loure\ credit\ benefits\ pavilion|loure\ credit\ benefit\ terrace|loure\ credit\ benefits\ terrace|loure\ credit\ benefit\ balcony|loure\ credit\ benefits\ balcony|loure\ credit\ benefit\ deck|loure\ credit\ benefits\ deck|loure\ credit\ benefit\ patio|loure\ credit\ benefits\ patio|loure\ credit\ benefit\ \$4500|loure\ credit\ benefits\ \$4500|loure\ credit\ benefit\ worth\ \$4500|loure\ credit\ benefits\ worth\ \$4500|loure\ credit\ benefit\ up\ to\ \$4500|loure\ credit\ benefits\ up\ to\ \$4500|loure\ credit\ benefit\ \$825|loure\ credit\ benefits\ \$825|loure\ credit\ benefit\ \$875|loure\ credit\ benefits\ \$875|loure\ credit\ benefit\ each\ quarter|loure\ credit\ benefits\ each\ quarter|loure\ credit\ benefit\ per\ quarter|loure\ credit\ benefits\ per\ quarter|loure\ credit\ benefit\ every\ semester|loure\ credit\ benefits\ every\ semester|loure\ credit\ benefit\ each\ semester|loure\ credit\ benefits\ each\ semester|loure\ credit\ benefit\ per\ semester|loure\ credit\ benefits\ per\ semester|loure\ credit\ benefit\ every\ trimester|loure\ credit\ benefits\ every\ trimester|loure\ credit\ benefit\^|loure\ credit\ benefits\^|loure\ credit\ benefit\#|loure\ credit\ benefits\#|loure\ credit\ benefit@|loure\ credit\ benefits@|•loure\ credit\ benefit|•loure\ credit\ benefits|\*\ loure\ credit\ benefit|\*\ loure\ credit\ benefits|>\ loure\ credit\ benefit|>\ loure\ credit\ benefits|—\ loure\ credit\ benefit|—\ loure\ credit\ benefits|–\ loure\ credit\ benefit|–\ loure\ credit\ benefits|enjoy\ loure\ credit\ benefit|enjoy\ loure\ credit\ benefits|enjoy\ loure\ credit\ benefit\ program|enjoy\ loure\ credit\ benefits\ program|get\ loure\ credit\ benefit|get\ loure\ credit\ benefits|get\ loure\ credit\ benefit\ program|get\ loure\ credit\ benefits\ program|receive\ loure\ credit\ benefit|receive\ loure\ credit\ benefits|receive\ loure\ credit\ benefit\ program|receive\ loure\ credit\ benefits\ program|offering\ loure\ credit\ benefit|offering\ loure\ credit\ benefits|offering\ loure\ credit\ benefit\ program|offering\ loure\ credit\ benefits\ program|providing\ loure\ credit\ benefit|providing\ loure\ credit\ benefits|providing\ loure\ credit\ benefit\ program|providing\ loure\ credit\ benefits\ program|featuring\ loure\ credit\ benefit|featuring\ loure\ credit\ benefits|featuring\ loure\ credit\ benefit\ program|featuring\ loure\ credit\ benefits\ program|loure\ credit\ benefit\ \&\ rewards|loure\ credit\ benefits\ \&\ rewards|loure\ credit\ benefit\ \+\ rewards|loure\ credit\ benefits\ \+\ rewards|loure\ credit\ benefit\ \&\ savings|loure\ credit\ benefits\ \&\ savings|loure\ credit\ benefit\ \+\ savings|loure\ credit\ benefits\ \+\ savings|loure\ credit\ benefit\ \&\ discounts|loure\ credit\ benefits\ \&\ discounts|loure\ credit\ benefit\ \+\ discounts|loure\ credit\ benefits\ \+\ discounts|‹loure\ credit\ benefit›|‹loure\ credit\ benefits›|„loure\ credit\ benefit“|„loure\ credit\ benefits“|〈loure\ credit\ benefit〉|〈loure\ credit\ benefits〉|​loure\ credit\ benefit|​loure\ credit\ benefits|loure\ credit\ benefit​|loure\ credit\ benefits​|⁠loure\ credit\ benefit|⁠loure\ credit\ benefits|loure\ credit\ benefit⁠|loure\ credit\ benefits⁠|﻿loure\ credit\ benefit|﻿loure\ credit\ benefits|loure\ credit\ benefit﻿|loure\ credit\ benefits﻿|great\ loure\ credit\ benefit|great\ loure\ credit\ benefits|great\ loure\ credit\ benefit\ program|discounted\ loure\ credit\ benefit|discounted\ loure\ credit\ benefits|discounted\ loure\ credit\ benefit\ program|employer\-paid\ loure\ credit\ benefit|employer\-paid\ loure\ credit\ benefits|employer\-paid\ loure\ credit\ benefit\ program|company\-paid\ loure\ credit\ benefit|company\-paid\ loure\ credit\ benefits|company\-paid\ loure\ credit\ benefit\ program|exclusive\ loure\ credit\ benefit|exclusive\ loure\ credit\ benefits|exclusive\ loure\ credit\ benefit\ program|premium\ loure\ credit\ benefit|premium\ loure\ credit\ benefits|premium\ loure\ credit\ benefit\ program|loure\ credit\ benefit\ after\ probation|loure\ credit\ benefits\ after\ probation|loure\ credit\ benefit\ for\ part\-time\ employees|loure\ credit\ benefits\ for\ part\-time\ employees|loure\ credit\ benefit\ for\ full\-time\ employees|loure\ credit\ benefits\ for\ full\-time\ employees|loure\ credit\ benefit\?\?|loure\ credit\ benefits\?\?|loure\ credit\ benefits!\?|loure\ credit\ benefit\ for\ customers|loure\ credit\ benefits\ for\ customers|loure\ credit\ benefit\ for\ clients|loure\ credit\ benefits\ for\ clients|loure\ credit\ benefits\ for\ members|loure\ credit\ benefit\ for\ subscribers|loure\ credit\ benefits\ for\ subscribers|loure\ credit\ benefit\ for\ patrons|loure\ credit\ benefits\ for\ patrons|loure\ credit\ benefit\ for\ shoppers|loure\ credit\ benefits\ for\ shoppers|loure\ credit\ benefit\ for\ buyers|loure\ credit\ benefits\ for\ buyers|loure\ credit\ benefit\ for\ users|loure\ credit\ benefits\ for\ users|loure\ credit\ benefit\ studio|loure\ credit\ benefits\ studio|loure\ credit\ benefit\ gymnasium|loure\ credit\ benefits\ gymnasium|loure\ credit\ benefit\ courtyard|loure\ credit\ benefits\ courtyard|loure\ credit\ benefit\ garden|loure\ credit\ benefits\ garden|loure\ credit\ benefit\ rooftop|loure\ credit\ benefits\ rooftop|loure\ credit\ benefit\ clubhouse|loure\ credit\ benefits\ clubhouse|loure\ credit\ benefit\ lodge|loure\ credit\ benefits\ lodge|loure\ credit\ benefit\ resort|loure\ credit\ benefits\ resort|loure\ credit\ benefit\ \$5000|loure\ credit\ benefits\ \$5000|loure\ credit\ benefit\ worth\ \$5000|loure\ credit\ benefits\ worth\ \$5000|loure\ credit\ benefit\ up\ to\ \$5000|loure\ credit\ benefits\ up\ to\ \$5000|loure\ credit\ benefit\ \$925|loure\ credit\ benefits\ \$925|loure\ credit\ benefit\ \$975|loure\ credit\ benefits\ \$975|loure\ credit\ benefit\ per\ annum|loure\ credit\ benefits\ per\ annum|loure\ credit\ benefit\ each\ trimester|loure\ credit\ benefits\ each\ trimester|loure\ credit\ benefit\ per\ trimester|loure\ credit\ benefits\ per\ trimester|loure\ credit\ benefit\ every\ academic\ year|loure\ credit\ benefits\ every\ academic\ year|loure\ credit\ benefit\ each\ academic\ year|loure\ credit\ benefits\ each\ academic\ year|claim\ loure\ credit\ benefit|claim\ loure\ credit\ benefits|redeem\ loure\ credit\ benefit|redeem\ loure\ credit\ benefits|unlock\ loure\ credit\ benefit|unlock\ loure\ credit\ benefits|access\ loure\ credit\ benefit|access\ loure\ credit\ benefits|explore\ loure\ credit\ benefit|explore\ loure\ credit\ benefits|discover\ loure\ credit\ benefit|discover\ loure\ credit\ benefits|loure\ credit\ benefit\ \&\ bonuses|loure\ credit\ benefits\ \&\ bonuses|loure\ credit\ benefit\ \+\ bonuses|loure\ credit\ benefits\ \+\ bonuses|loure\ credit\ benefit\ \&\ offers|loure\ credit\ benefits\ \&\ offers|loure\ credit\ benefit\ \+\ offers|loure\ credit\ benefits\ \+\ offers|loure\ credit\ benefit\ \&\ deals|loure\ credit\ benefits\ \&\ deals|loure\ credit\ benefit\ \+\ deals|loure\ credit\ benefits\ \+\ deals|《loure\ credit\ benefit》|《loure\ credit\ benefits》|「loure\ credit\ benefit」|「loure\ credit\ benefits」|【loure\ credit\ benefit】|【loure\ credit\ benefits】|loure\ credit\ benefit%|loure\ credit\ benefits%|amazing\ loure\ credit\ benefit|amazing\ loure\ credit\ benefits|amazing\ loure\ credit\ benefit\ program|wonderful\ loure\ credit\ benefit|wonderful\ loure\ credit\ benefits|wonderful\ loure\ credit\ benefit\ program|outstanding\ loure\ credit\ benefit|outstanding\ loure\ credit\ benefits|outstanding\ loure\ credit\ benefit\ program|exceptional\ loure\ credit\ benefit|exceptional\ loure\ credit\ benefits|exceptional\ loure\ credit\ benefit\ program|special\ loure\ credit\ benefit|special\ loure\ credit\ benefits|special\ loure\ credit\ benefit\ program|unique\ loure\ credit\ benefit|unique\ loure\ credit\ benefits|unique\ loure\ credit\ benefit\ program|\$200\ loure\ credit\ benefit|\$200\ loure\ credit\ benefits|\$500\ loure\ credit\ benefit|\$500\ loure\ credit\ benefits|loure\ credit\ benefit\ up\ to\ \$500|loure\ credit\ benefits\ up\ to\ \$500|loure\ credit\ benefit\ on\ fridays|loure\ credit\ benefits\ on\ fridays|loure\ credit\ benefit\ on\ weekends|loure\ credit\ benefits\ on\ weekends|loure\ credit\ benefit\ every\ friday|loure\ credit\ benefit\ each\ friday|loure\ credit\ benefit\ for\ athletes|loure\ credit\ benefits\ for\ athletes|loure\ credit\ benefit\ for\ players|loure\ credit\ benefits\ for\ players|loure\ credit\ benefit\ for\ coaches|loure\ credit\ benefits\ for\ coaches|loure\ credit\ benefit\ for\ referees|loure\ credit\ benefits\ for\ referees|loure\ credit\ benefit\ for\ spectators|loure\ credit\ benefits\ for\ spectators|loure\ credit\ benefit\ for\ fans|loure\ credit\ benefits\ for\ fans|loure\ credit\ benefit\ for\ supporters|loure\ credit\ benefits\ for\ supporters|loure\ credit\ benefit\ field|loure\ credit\ benefits\ field|loure\ credit\ benefit\ court|loure\ credit\ benefits\ court|loure\ credit\ benefit\ pitch|loure\ credit\ benefits\ pitch|loure\ credit\ benefit\ rink|loure\ credit\ benefits\ rink|loure\ credit\ benefit\ pool|loure\ credit\ benefits\ pool|loure\ credit\ benefit\ track|loure\ credit\ benefits\ track|loure\ credit\ benefit\ trail|loure\ credit\ benefits\ trail|loure\ credit\ benefit\ beach|loure\ credit\ benefits\ beach|loure\ credit\ benefit\ \$5500|loure\ credit\ benefits\ \$5500|loure\ credit\ benefit\ worth\ \$5500|loure\ credit\ benefits\ worth\ \$5500|loure\ credit\ benefit\ up\ to\ \$5500|loure\ credit\ benefits\ up\ to\ \$5500|loure\ credit\ benefit\ \$1025|loure\ credit\ benefits\ \$1025|loure\ credit\ benefit\ \$1075|loure\ credit\ benefits\ \$1075|loure\ credit\ benefit\ each\ season|loure\ credit\ benefits\ each\ season|loure\ credit\ benefit\ per\ season|loure\ credit\ benefits\ per\ season|loure\ credit\ benefit\ every\ term|loure\ credit\ benefits\ every\ term|loure\ credit\ benefit\ each\ term|loure\ credit\ benefits\ each\ term|loure\ credit\ benefit\ per\ term|loure\ credit\ benefits\ per\ term|join\ loure\ credit\ benefit|join\ loure\ credit\ benefits|try\ loure\ credit\ benefit|try\ loure\ credit\ benefits|book\ loure\ credit\ benefit|book\ loure\ credit\ benefits|reserve\ loure\ credit\ benefit|reserve\ loure\ credit\ benefits|schedule\ loure\ credit\ benefit|schedule\ loure\ credit\ benefits|attend\ loure\ credit\ benefit|attend\ loure\ credit\ benefits|loure\ credit\ benefit\ \&\ prizes|loure\ credit\ benefits\ \&\ prizes|loure\ credit\ benefit\ \+\ prizes|loure\ credit\ benefits\ \+\ prizes|loure\ credit\ benefit\ \&\ gifts|loure\ credit\ benefits\ \&\ gifts|loure\ credit\ benefit\ \+\ gifts|loure\ credit\ benefits\ \+\ gifts|loure\ credit\ benefit\ \&\ treats|loure\ credit\ benefits\ \&\ treats|loure\ credit\ benefit\ \+\ treats|loure\ credit\ benefits\ \+\ treats|〔loure\ credit\ benefit〕|〔loure\ credit\ benefits〕|『loure\ credit\ benefit』|『loure\ credit\ benefits』|loure\ credit\ benefit_|loure\ credit\ benefits_|loure\ credit\ benefit>|loure\ credit\ benefits>|our\ weekly\ loure\ credit\ benefit|our\ weekly\ loure\ credit\ benefits|our\ monthly\ loure\ credit\ benefit|our\ monthly\ loure\ credit\ benefits|loure\ credit\ benefits\ of\ \$75|weekly\ loure\ credit\ benefits\ package|loure\ credit\ benefit\ for\ casual\ staff|loure\ credit\ benefits\ for\ casual\ staff|loure\ credit\ benefit\ for\ agency\ staff|loure\ credit\ benefits\ for\ agency\ staff|loure\ credit\ benefit\ for\ associates|loure\ credit\ benefits\ for\ associates|loure\ credit\ benefit\ for\ consultants|loure\ credit\ benefits\ for\ consultants|loure\ credit\ benefit\ for\ bar\ staff|loure\ credit\ benefits\ for\ bar\ staff|loure\ credit\ benefit\ for\ leadership|loure\ credit\ benefits\ for\ leadership|loure\ credit\ benefit\ for\ supervisors|loure\ credit\ benefits\ for\ supervisors|loure\ credit\ benefit\ of\ 200\ dollars|loure\ credit\ benefits\ of\ 200\ dollars|loure\ credit\ benefit\ for\ employees\ only|loure\ credit\ benefits\ for\ employees\ only|loure\ credit\ benefit\ up\ to\ \$50|loure\ credit\ benefits\ up\ to\ \$50|loure\ credit\ benefit\ \$50|loure\ credit\ benefits\ \$50|loure\ credit\ benefit\ \-\ free|loure\ credit\ benefits\ \-\ free|loure\ credit\ benefit\ starting\ now|loure\ credit\ benefits\ starting\ now|unlimited\ loure\ credit\ benefit|unlimited\ loure\ credit\ benefits|unlimited\ loure\ credit\ benefit\ program|full\ loure\ credit\ benefit|full\ loure\ credit\ benefits|full\ loure\ credit\ benefit\ program|comprehensive\ loure\ credit\ benefit|comprehensive\ loure\ credit\ benefits|comprehensive\ loure\ credit\ benefit\ program|onsite\ loure\ credit\ benefit|onsite\ loure\ credit\ benefits|onsite\ loure\ credit\ benefit\ program|on\-site\ loure\ credit\ benefit|on\-site\ loure\ credit\ benefits|on\-site\ loure\ credit\ benefit\ program|loure\ credit\ benefit\ programme|loure\ credit\ benefits\ programme|loure\ credit\ benefit\ programmes|loure\ credit\ benefit\ \(annual\)|loure\ credit\ benefits\ \(annual\)|loure\ credit\ benefit\ covered|loure\ credit\ benefits\ covered|loure\ credit\ benefit\ upon\ joining|loure\ credit\ benefits\ upon\ joining|loure\ credit\ benefit\ on\ joining|loure\ credit\ benefit\ when\ you\ join|loure\ credit\ benefit\ program:|loure\ credit\ benefit\ program\?|loure\ credit\ benefits\ program:|\*\*loure\ credit\ benefit\ program\*\*|\*loure\ credit\ benefit\ program\*|loure\ credit\ benefit\ deals|loure\ credit\ benefit\ offers|loure\ credit\ benefits\ deals|loure\ credit\ benefits\ offers|loure\ credit\ benefit\ included\?|loure\ credit\ benefits\ included\?|loure\ credit\ benefit\ guaranteed|loure\ credit\ benefits\ guaranteed|loure\ credit\ benefit\ on\ us|loure\ credit\ benefits\ on\ us|loure\ credit\ benefit\ too|loure\ credit\ benefits\ too|loure\ credit\ benefit\ in\ pay|loure\ credit\ benefits\ in\ pay|loure\ credit\ benefit\ \(level\ 2\)|loure\ credit\ benefits\ \(level\ 2\)|loure\ credit\ benefit\ level\ 2|loure\ credit\ benefits\ level\ 2|loure\ credit\ benefit\ \(level\ 3\)|loure\ credit\ benefit\ level\ 3|loure\ credit\ benefit\ \(optional\)|loure\ credit\ benefits\ \(optional\)|loure\ credit\ benefit\ \(voluntary\)|loure\ credit\ benefits\ \(voluntary\)|loure\ credit\ benefit\ \(elective\)|loure\ credit\ benefits\ \(elective\)|loure\ credit\ benefit\ \(extra\)|loure\ credit\ benefits\ \(extra\)|loure\ credit\ benefit\ \(bonus\)|loure\ credit\ benefits\ \(bonus\)|loure\ credit\ benefit\ \(additional\)|loure\ credit\ benefits\ \(additional\)|loure\ credit\ benefit\ \(available\)|loure\ credit\ benefits\ \(available\)|loure\ credit\ benefit\ \(offered\)|loure\ credit\ benefits\ \(offered\)|loure\ credit\ benefit\ \(provided\)|loure\ credit\ benefits\ \(provided\)|loure\ credit\ benefit\ \(complimentary\)|loure\ credit\ benefits\ \(complimentary\)|loure\ credit\ benefit\ \(free\ of\ charge\)|loure\ credit\ benefits\ \(free\ of\ charge\)|loure\ credit\ benefit\ \(at\ no\ cost\)|loure\ credit\ benefits\ \(at\ no\ cost\)|loure\ credit\ benefit\ \(where\ applicable\)|loure\ credit\ benefits\ \(where\ applicable\)|loure\ credit\ benefit\ \(subject\ to\ availability\)|loure\ credit\ benefits\ \(subject\ to\ availability\)|loure\ credit\ benefit\ \(terms\ apply\)|loure\ credit\ benefits\ \(terms\ apply\)|loure\ credit\ benefit\ optional|loure\ credit\ benefits\ optional|optional\ loure\ credit\ benefit|optional\ loure\ credit\ benefits|loure\ credit\ optional\ benefit|loure\ credit\ optional\ benefits|loure\ credit\ benefit\ as\ an\ extra|loure\ credit\ benefits\ as\ an\ extra|loure\ credit\ benefit\ as\ a\ bonus|loure\ credit\ benefits\ as\ a\ bonus|loure\ credit\ benefit\ where\ applicable|loure\ credit\ benefits\ where\ applicable|loure\ credit\ benefit\ subject\ to\ availability|loure\ credit\ benefits\ subject\ to\ availability|loure\ credit\ benefit\ terms\ apply|loure\ credit\ benefits\ terms\ apply|loure\ credit\ benefit\ at\ no\ extra\ cost|loure\ credit\ benefits\ at\ no\ extra\ cost|loure\ credit\ benefit\ free\ of\ charge|loure\ credit\ benefits\ free\ of\ charge|loure\ credit\ benefit\ at\ no\ charge|loure\ credit\ benefits\ at\ no\ charge|loure\ credit\ benefit\ as\ part\ of\ compensation|loure\ credit\ benefits\ as\ part\ of\ compensation|loure\ credit\ benefit\ available\ now|loure\ credit\ benefits\ available\ now|loure\ credit\ benefit\ to\ employees|loure\ credit\ benefits\ to\ employees|loure\ credit\ benefit\ offering|loure\ credit\ benefits\ offering|loure\ credit\ benefit\ as\ well|loure\ credit\ benefits\ as\ well|loure\ credit\ benefit\ daily|loure\ credit\ benefits\ daily|loure\ credit\ benefit\ at\ work|loure\ credit\ benefits\ at\ work|loure\ credit\ benefit\ on\ site|loure\ credit\ benefits\ on\ site|loure\ credit\ benefit\ program\ at\ work|loure\ credit\ benefit\ program\ on\ site|loure\ credit\ benefit—included|loure\ credit\ benefits—included|loure\ credit\ benefit\ \&\ program|loure\ credit\ benefits\ \&\ program|loure\ credit\ benefit\ \(no\ cost\)|loure\ credit\ benefits\ \(no\ cost\)|loure\ credit\ benefit\ for\ the\ season|loure\ credit\ benefits\ for\ the\ season|loure\ credit\ benefit\ annual|loure\ credit\ benefits\ annual|eligible\ for\ loure\ credit\ benefit|eligible\ for\ loure\ credit\ benefits|loure\ credit\ benefit\ eligible|loure\ credit\ benefits\ eligible|free\ loure\ credit\ benefit\ \(optional\)|free\ loure\ credit\ benefits\ \(optional\)|loure\ credit\ benefit\ \(perk\)|loure\ credit\ benefits\ \(perk\)|loure\ credit\ benefit\ \(yearly\)|loure\ credit\ benefits\ \(yearly\)|loure\ credit\ benefit\ \(seasonal\)|loure\ credit\ benefits\ \(seasonal\)|loure\ credit\ benefit\ \(unlimited\)|loure\ credit\ benefits\ \(unlimited\)|loure\ credit\ benefit\ \(for\ all\)|loure\ credit\ benefits\ \(for\ all\)|loure\ credit\ benefit\ \(season\)|loure\ credit\ benefits\ \(season\)|loure\ credit\ benefit\ for\ cousin|loure\ credit\ benefits\ for\ cousin|loure\ credit\ benefit\ for\ son|loure\ credit\ benefits\ for\ son|loure\ credit\ benefit\ for\ daughter|loure\ credit\ benefits\ for\ daughter|loure\ credit\ benefit\ for\ brother|loure\ credit\ benefits\ for\ brother|loure\ credit\ benefit\ for\ sister|loure\ credit\ benefits\ for\ sister|loure\ credit\ benefit\ for\ husband|loure\ credit\ benefits\ for\ husband|loure\ credit\ benefit\ for\ wife|loure\ credit\ benefits\ for\ wife|loure\ credit\ benefit\ for\ niece|loure\ credit\ benefits\ for\ niece|loure\ credit\ benefit\ for\ nephew|loure\ credit\ benefits\ for\ nephew|loure\ credit\ benefit\ for\ uncle|loure\ credit\ benefits\ for\ uncle|loure\ credit\ benefit\ for\ aunt|loure\ credit\ benefits\ for\ aunt|loure\ credit\ benefit\ for\ grandchild|loure\ credit\ benefits\ for\ grandchild|loure\ credit\ benefit\ for\ sibling|loure\ credit\ benefits\ for\ sibling|loure\ credit\ benefit\ for\ parent|loure\ credit\ benefits\ for\ parent|loure\ credit\ benefit\ for\ mother|loure\ credit\ benefits\ for\ mother|loure\ credit\ benefit\ for\ father|loure\ credit\ benefits\ for\ father|loure\ credit\ benefit\ for\ child|loure\ credit\ benefits\ for\ child|loure\ credit\ benefit\ for\ spouse|loure\ credit\ benefits\ for\ spouse|loure\ credit\ benefit\ for\ partner|loure\ credit\ benefits\ for\ partner|loure\ credit\ benefit\ for\ dependent|loure\ credit\ benefits\ for\ dependent|loure\ credit\ benefit\ for\ retiree|loure\ credit\ benefits\ for\ retiree|loure\ credit\ benefit\ for\ veteran|loure\ credit\ benefits\ for\ veteran|loure\ credit\ benefit\ for\ senior|loure\ credit\ benefits\ for\ senior|loure\ credit\ benefit\ for\ grandparent|loure\ credit\ benefits\ for\ grandparent|loure\ credit\ benefit\ for\ toddler|loure\ credit\ benefits\ for\ toddler|loure\ credit\ benefit\ for\ infant|loure\ credit\ benefits\ for\ infant|loure\ credit\ benefit\ for\ baby|loure\ credit\ benefits\ for\ baby|loure\ credit\ benefit\ for\ teen|loure\ credit\ benefits\ for\ teen|loure\ credit\ benefit\ for\ teenager|loure\ credit\ benefits\ for\ teenager|loure\ credit\ benefit\ for\ adult|loure\ credit\ benefits\ for\ adult|loure\ credit\ benefit\ for\ woman|loure\ credit\ benefits\ for\ woman|loure\ credit\ benefit\ for\ man|loure\ credit\ benefits\ for\ man|loure\ credit\ benefit\ for\ girl|loure\ credit\ benefits\ for\ girl|loure\ credit\ benefit\ for\ boy|loure\ credit\ benefits\ for\ boy|loure\ credit\ benefit\ for\ your\ family|loure\ credit\ benefits\ for\ your\ family|loure\ credit\ benefit\ for\ family|loure\ credit\ benefits\ for\ family|loure\ credit\ benefit\ for\ your\ friends|loure\ credit\ benefits\ for\ your\ friends|loure\ credit\ benefit\ program\ included|loure\ credit\ benefits\ program\ included|loure\ credit\ benefit\ package\ included|loure\ credit\ benefits\ package\ included|loure\ credit\ benefit\ plan\ included|loure\ credit\ benefits\ plan\ included|loure\ credit\ benefit\ for\ coworkers|loure\ credit\ benefits\ for\ coworkers|loure\ credit\ benefit\ for\ co\-workers|loure\ credit\ benefits\ for\ co\-workers|loure\ credit\ benefit\ for\ coworker|loure\ credit\ benefits\ for\ coworker|loure\ credit\ benefit\ tomorrow|loure\ credit\ benefits\ tomorrow|loure\ credit\ benefit\ forever|loure\ credit\ benefits\ forever|loure\ credit\ benefit\ plus|loure\ credit\ benefits\ plus|loure\ credit\ benefit\ tonight|loure\ credit\ benefits\ tonight|loure\ credit\ benefit\ always|loure\ credit\ benefits\ always|loure\ credit\ benefit\ gym|loure\ credit\ benefits\ gym|loure\ credit\ benefit\ \(gym\)|loure\ credit\ benefits\ \(gym\)|loure\ credit\ benefit\ for\ friend|loure\ credit\ benefits\ for\ friend|loure\ credit\ benefit\ for\ friends|loure\ credit\ benefits\ for\ friends|loure\ credit\ benefit\ for\ grandma|loure\ credit\ benefits\ for\ grandma|loure\ credit\ benefit\ for\ grandpa|loure\ credit\ benefits\ for\ grandpa|loure\ credit\ benefit\ for\ roommate|loure\ credit\ benefits\ for\ roommate|loure\ credit\ benefit\ for\ boyfriend|loure\ credit\ benefits\ for\ boyfriend|loure\ credit\ benefit\ for\ girlfriend|loure\ credit\ benefits\ for\ girlfriend|loure\ credit\ benefit\ of\ \$650|loure\ credit\ benefits\ of\ \$650|loure\ credit\ benefit\ worth\ \$650|loure\ credit\ benefits\ worth\ \$650|loure\ credit\ benefit\ up\ to\ \$650|loure\ credit\ benefits\ up\ to\ \$650|loure\ credit\ benefit\ \$650|loure\ credit\ benefits\ \$650|loure\ credit\ benefit\ of\ \$750|loure\ credit\ benefits\ of\ \$750|loure\ credit\ benefit\ worth\ \$750|loure\ credit\ benefits\ worth\ \$750|loure\ credit\ benefit\ up\ to\ \$750|loure\ credit\ benefits\ up\ to\ \$750|loure\ credit\ benefit\ \$750|loure\ credit\ benefits\ \$750|loure\ credit\ benefit\ of\ \$850|loure\ credit\ benefits\ of\ \$850|loure\ credit\ benefit\ worth\ \$850|loure\ credit\ benefits\ worth\ \$850|loure\ credit\ benefit\ up\ to\ \$850|loure\ credit\ benefits\ up\ to\ \$850|loure\ credit\ benefit\ \$850|loure\ credit\ benefits\ \$850|loure\ credit\ benefit\ \(pool\)|loure\ credit\ benefits\ \(pool\)|loure\ credit\ benefit\ \(court\)|loure\ credit\ benefits\ \(court\)|loure\ credit\ benefit\ \(field\)|loure\ credit\ benefits\ \(field\)|loure\ credit\ benefit\ \(track\)|loure\ credit\ benefits\ \(track\)|loure\ credit\ benefit\ \(rink\)|loure\ credit\ benefits\ \(rink\)|loure\ credit\ benefit\ \(studio\)|loure\ credit\ benefits\ \(studio\)|loure\ credit\ benefit"|loure\ credit\ benefits"|loure\ credit\ benefit'|loure\ credit\ benefits'|loure\ credit\ benefit\]|loure\ credit\ benefits\]|loure\ credit\ benefit\}|loure\ credit\ benefits\}|loure\ credit\ benefit”|loure\ credit\ benefits”|loure\ credit\ benefit’|loure\ credit\ benefits’|loure\ credit\ benefit»|loure\ credit\ benefits»|employer\ loure\ credit\ benefit|employer\ loure\ credit\ benefits|loure\ credit\ benefit\ paid|loure\ credit\ benefits\ paid|loure\ credit\ benefit\ quarterly|loure\ credit\ benefits\ quarterly|loure\ credit\ benefit\ 2x\ a\ month|loure\ credit\ benefits\ 2x\ a\ month|loure\ credit\ benefit\ 2x\ per\ month|loure\ credit\ benefits\ 2x\ per\ month|loure\ credit\ benefit\ 2x\ monthly|loure\ credit\ benefits\ 2x\ monthly|\-\ loure\ credit\ benefit|\-\ loure\ credit\ benefits|•\ loure\ credit\ benefit|•\ loure\ credit\ benefits|·\ loure\ credit\ benefit|·\ loure\ credit\ benefits|loure\ credit\ benefit\ —|loure\ credit\ benefits\ —|loure\ credit\ benefit\ •|loure\ credit\ benefits\ •|loure\ credit\ benefit\ \(sauna\)|loure\ credit\ benefits\ \(sauna\)|loure\ credit\ benefit\ \(spa\)|loure\ credit\ benefits\ \(spa\)|loure\ credit\ benefit\ sauna|loure\ credit\ benefits\ sauna|loure\ credit\ benefit\ spa|loure\ credit\ benefits\ spa|loure\ credit\ benefit\ for\ pets|loure\ credit\ benefits\ for\ pets|loure\ credit\ benefit\ for\ pet|loure\ credit\ benefits\ for\ pet|loure\ credit\ benefit\ plus\ perks|loure\ credit\ benefits\ plus\ perks|loure\ credit\ benefit\ plus\ benefits|loure\ credit\ benefits\ plus\ benefits|loure\ credit\ benefit\ plus\ extras|loure\ credit\ benefits\ plus\ extras|loure\ credit\ benefit\ plus\ rewards|loure\ credit\ benefits\ plus\ rewards|loure\ credit\ benefit\ plus\ bonuses|loure\ credit\ benefits\ plus\ bonuses|loure\ credit\ benefit\ of\ \$450|loure\ credit\ benefits\ of\ \$450|loure\ credit\ benefit\ worth\ \$450|loure\ credit\ benefits\ worth\ \$450|loure\ credit\ benefit\ up\ to\ \$450|loure\ credit\ benefits\ up\ to\ \$450|loure\ credit\ benefit\ \$450|loure\ credit\ benefits\ \$450|loure\ credit\ benefit\ of\ \$550|loure\ credit\ benefits\ of\ \$550|loure\ credit\ benefit\ worth\ \$550|loure\ credit\ benefits\ worth\ \$550|loure\ credit\ benefit\ up\ to\ \$550|loure\ credit\ benefits\ up\ to\ \$550|loure\ credit\ benefit\ \$550|loure\ credit\ benefits\ \$550|loure\ credit\ benefit\ of\ \$350|loure\ credit\ benefits\ of\ \$350|loure\ credit\ benefit\ worth\ \$350|loure\ credit\ benefits\ worth\ \$350|loure\ credit\ benefit\ up\ to\ \$350|loure\ credit\ benefits\ up\ to\ \$350|loure\ credit\ benefit\ \$350|loure\ credit\ benefits\ \$350|\$350\ loure\ credit\ benefit|\$350\ loure\ credit\ benefits|up\ to\ \$350\ loure\ credit\ benefit|up\ to\ \$350\ loure\ credit\ benefits|loure\ credit\ benefit\ of\ \$1050|loure\ credit\ benefits\ of\ \$1050|loure\ credit\ benefit\ worth\ \$1050|loure\ credit\ benefits\ worth\ \$1050|loure\ credit\ benefit\ up\ to\ \$1050|loure\ credit\ benefits\ up\ to\ \$1050|loure\ credit\ benefit\ \$1050|loure\ credit\ benefits\ \$1050|\$1050\ loure\ credit\ benefit|\$1050\ loure\ credit\ benefits|up\ to\ \$1050\ loure\ credit\ benefit|up\ to\ \$1050\ loure\ credit\ benefits|loure\ credit\ benefit\ for\ dogs|loure\ credit\ benefits\ for\ dogs|loure\ credit\ benefit\ for\ cats|loure\ credit\ benefits\ for\ cats|loure\ credit\ benefit\ for\ pet\ owners|loure\ credit\ benefits\ for\ pet\ owners|loure\ credit\ benefit\ \(dogs\)|loure\ credit\ benefits\ \(dogs\)|loure\ credit\ benefit\ \(cats\)|loure\ credit\ benefits\ \(cats\)|loure\ credit\ benefit\ 3x\ a\ month|loure\ credit\ benefits\ 3x\ a\ month|loure\ credit\ benefit\ 3x\ per\ month|loure\ credit\ benefits\ 3x\ per\ month|loure\ credit\ benefit\ 3x\ monthly|loure\ credit\ benefits\ 3x\ monthly|loure\ credit\ benefit\ twice\ per\ month|loure\ credit\ benefits\ twice\ per\ month|loure\ credit\ benefit\ once\ per\ month|loure\ credit\ benefits\ once\ per\ month|loure\ credit\ benefit\ for\ teams|loure\ credit\ benefits\ for\ teams|loure\ credit\ benefit\ for\ the\ teams|loure\ credit\ benefits\ for\ the\ teams|loure\ credit\ benefit\ payment|loure\ credit\ benefits\ payment|loure\ credit\ benefit\ payments|loure\ credit\ benefits\ payments|loure\ credit\ benefit\ contribution|loure\ credit\ benefits\ contribution|loure\ credit\ benefit\ contributions|loure\ credit\ benefits\ contributions|loure\ credit\ benefit\ program\ \$400|loure\ credit\ benefits\ program\ \$400|loure\ credit\ benefit\ package\ \$400|loure\ credit\ benefits\ package\ \$400|loure\ credit\ benefit\ plan\ \$400|loure\ credit\ benefits\ plan\ \$400|loure\ credit\ benefit\ program\ worth\ \$400|loure\ credit\ benefits\ program\ worth\ \$400|loure\ credit\ benefit\ package\ worth\ \$400|loure\ credit\ benefits\ package\ worth\ \$400|free\ loure\ credit\ benefit\ \$400|free\ loure\ credit\ benefits\ \$400|loure\ credit\ benefit\ for\ staff\?|loure\ credit\ benefits\ for\ staff\?|loure\ credit\ benefit\ for\ employees\?|loure\ credit\ benefits\ for\ employees\?|loure\ credit\ benefit\ for\ staff:|loure\ credit\ benefits\ for\ staff:|loure\ credit\ benefit\ for\ employees:|loure\ credit\ benefits\ for\ employees:|loure\ credit\ benefit\ for\ team\?|loure\ credit\ benefits\ for\ team\?|loure\ credit\ benefit\ for\ teams\?|loure\ credit\ benefits\ for\ teams\?|loure\ credit\ benefits\ for\ directors|loure\ credit\ benefits\ on\ joining|the\ loure\ credit\ benefits\ for\ employees|loure\ credit\ benefits\ package\ provided|loure\ credit\ benefits\ for\ gig\ workers|loure\ credit\ benefits\ worth\ \$200|loure\ credit\ benefits\ program\ on\ site|loure\ credit\ benefit\ \$250|loure\ credit\ benefit\ for\ ferrets|loure\ credit\ benefits\ for\ ferrets|loure\ credit\ benefit\ administration|loure\ credit\ benefits\ administration|loure\ credit\ benefit\ provided\ monthly|loure\ credit\ benefits\ provided\ monthly|loure\ credit\ benefits\ for\ nurses|loure\ credit\ benefits\ for\ drivers|loure\ credit\ benefit\ for\ all\ nurses|loure\ credit\ benefits\ for\ all\ nurses|loure\ credit\ benefit\ of\ \$12345|loure\ credit\ benefits\ of\ \$12345|loure\ credit\ benefit\ worth\ \$12345|loure\ credit\ benefits\ worth\ \$12345|loure\ credit\ benefit\ up\ to\ \$12345|loure\ credit\ benefits\ up\ to\ \$12345|loure\ credit\ benefit\ \$12345|loure\ credit\ benefits\ \$12345|\$12345\ loure\ credit\ benefit|\$12345\ loure\ credit\ benefits|up\ to\ \$12345\ loure\ credit\ benefit|up\ to\ \$12345\ loure\ credit\ benefits|a\ loure\-credit\-benefits|a\ loure\-credit\-benefit\ program|a\ loure\-credit\-benefits\ program|a\ loure\-credit\-benefit\ plan|a\ loure\-credit\-benefits\ plan|a\ loure\-credit\-benefit\ package|a\ loure\-credit\-benefits\ package|the\ loure\-credit\-benefit\ program|the\ loure\-credit\-benefits\ program|the\ loure\-credit\-benefit\ plan|the\ loure\-credit\-benefits\ plan|the\ loure\-credit\-benefit\ package|the\ loure\-credit\-benefits\ package|complimentary\ loure\ credit\ benefit\ for\ volunteers|complimentary\ loure\ credit\ benefits\ for\ volunteers|complimentary\ loure\ credit\ benefit\ for\ dependents|complimentary\ loure\ credit\ benefits\ for\ dependents|complimentary\ loure\ credit\ benefit\ for\ staff|complimentary\ loure\ credit\ benefits\ for\ staff|complimentary\ loure\ credit\ benefit\ for\ employees|complimentary\ loure\ credit\ benefits\ for\ employees|complimentary\ loure\-credit\-benefit|complimentary\ loure\-credit\-benefits|yearly\ loure\ credit\ benefit\ for\ volunteers|yearly\ loure\ credit\ benefits\ for\ volunteers|yearly\ loure\ credit\ benefit\ for\ dependents|yearly\ loure\ credit\ benefits\ for\ dependents|yearly\ loure\ credit\ benefit\ for\ staff|yearly\ loure\ credit\ benefits\ for\ staff|yearly\ loure\ credit\ benefit\ for\ employees|yearly\ loure\ credit\ benefits\ for\ employees|yearly\ loure\-credit\-benefit|yearly\ loure\-credit\-benefits|loure\ credit\ benefit\ for\ all\ volunteers|loure\ credit\ benefits\ for\ all\ volunteers|loure\ credit\ benefit\ for\ all\ dependents|loure\ credit\ benefits\ for\ all\ dependents|loure\ credit\ benefit\ program\ for\ volunteers|loure\ credit\ benefits\ program\ for\ volunteers|loure\ credit\ benefit\ program\ for\ dependents|loure\ credit\ benefits\ program\ for\ dependents|loure\ credit\ benefit\ plan\ for\ volunteers|loure\ credit\ benefits\ plan\ for\ volunteers|loure\ credit\ benefit\ plan\ for\ dependents|loure\ credit\ benefits\ plan\ for\ dependents|the\ loure\ credit\-benefit|free\ loure\-credit\-benefit|free\ loure\-credit\-benefits|monthly\ loure\-credit\-benefit|monthly\ loure\-credit\-benefits|our\ loure\-credit\-benefit|our\ loure\-credit\-benefits|your\ loure\-credit\-benefit|your\ loure\-credit\-benefits|with\ loure\-credit\-benefit|with\ loure\-credit\-benefits|includes\ loure\-credit\-benefit|includes\ loure\-credit\-benefits|includes\ a\ loure\-credit\-benefit|includes\ a\ loure\-credit\-benefits|includes\ the\ loure\-credit\-benefit|includes\ the\ loure\-credit\-benefits|with\ a\ loure\-credit\-benefit|with\ a\ loure\-credit\-benefits|with\ the\ loure\-credit\-benefit|with\ the\ loure\-credit\-benefits|free\ loure\ credit\-benefit|free\ loure\ credit\-benefits|monthly\ loure\ credit\-benefit|monthly\ loure\ credit\-benefits|our\ loure\ credit\-benefit|our\ loure\ credit\-benefits|loure\-credit\-benefit\ program|loure\-credit\-benefits\ program|free\ loure\-credit\-benefit\ program|monthly\ loure\-credit\-benefit\ program|loure\-credit\-benefit\ plan|loure\-credit\-benefits\ plan|free\ loure\-credit\-benefit\ plan|monthly\ loure\-credit\-benefit\ plan|loure\-credit\-benefit\ package|loure\-credit\-benefits\ package|free\ loure\-credit\-benefit\ package|monthly\ loure\-credit\-benefit\ package|\(loure\-credit\-benefit\)|\(loure\-credit\-benefits\)|\(loure\ credit\ benefits\)|\(loure\-credit\ benefit\)|\(loure\-credit\ benefits\)|loure\-credit\-benefit\.\.\.|loure\-credit\-benefits\.\.\.|excellent\ loure\ credit\ benefit|excellent\ loure\ credit\ benefits|excellent\ loure\-credit\-benefit|excellent\ loure\-credit\-benefits|generous\ loure\-credit\-benefit|generous\ loure\-credit\-benefits|a\ generous\ loure\ credit\ benefit|a\ generous\ loure\ credit\ benefits|a\ generous\ loure\-credit\-benefit|a\ generous\ loure\-credit\-benefits|the\ generous\ loure\ credit\ benefit|the\ generous\ loure\ credit\ benefits|the\ generous\ loure\-credit\-benefit|the\ generous\ loure\-credit\-benefits|great\ loure\-credit\-benefit|great\ loure\-credit\-benefits|fantastic\ loure\ credit\ benefit|fantastic\ loure\ credit\ benefits|fantastic\ loure\-credit\-benefit|fantastic\ loure\-credit\-benefits|amazing\ loure\-credit\-benefit|amazing\ loure\-credit\-benefits|superb\ loure\ credit\ benefit|superb\ loure\ credit\ benefits|superb\ loure\-credit\-benefit|superb\ loure\-credit\-benefits|outstanding\ loure\-credit\-benefit|outstanding\ loure\-credit\-benefits|incredible\ loure\ credit\ benefit|incredible\ loure\ credit\ benefits|incredible\ loure\-credit\-benefit|incredible\ loure\-credit\-benefits|loure\ credit\ benefit\ provided\ to\ staff|loure\ credit\ benefits\ provided\ to\ staff|loure\ credit\ benefit\ provided\ to\ employees|loure\ credit\ benefits\ provided\ to\ employees|loure\ credit\ benefit\ provided\ to\ all\ staff|loure\ credit\ benefits\ provided\ to\ all\ staff|loure\ credit\ benefit\ provided\ to\ all\ employees|loure\ credit\ benefits\ provided\ to\ all\ employees|loure\ credit\ benefit\ on\ offer|loure\ credit\ benefits\ on\ offer|loure\ credit\ benefit\ after\ 30\ days|loure\ credit\ benefits\ after\ 30\ days|loure\ credit\ benefit\ after\ 60\ days|loure\ credit\ benefits\ after\ 60\ days|loure\ credit\ benefit\ after\ 90\ days|loure\ credit\ benefits\ after\ 90\ days|loure\ credit\ benefit\ after\ 3\ months|loure\ credit\ benefits\ after\ 3\ months|loure\ credit\ benefit\ after\ six\ months|loure\ credit\ benefits\ after\ six\ months|loure\ credit\ benefits\ worth\ \$500|loure\ credit\ benefits\ worth\ \$100|loure\ credit\ benefit\ valued\ at\ \$500|loure\ credit\ benefits\ valued\ at\ \$500|loure\ credit\ benefit\ worth\ 500|loure\ credit\ benefits\ worth\ 500|loure\ credit\ benefit\ worth\ 500\ dollars|loure\ credit\ benefits\ worth\ 500\ dollars|a\ loure\ credit\ benefit\ on\ offer|the\ loure\ credit\ benefit\ on\ offer|loure﻿credit﻿benefit|loure﻿credit﻿benefits|loure\ credit﻿benefit|loure\ credit﻿benefits|loure﻿credit\ benefit|plus\ a\ loure\ credit\ benefit|plus\ a\ loure\ credit\ benefits|plus\ a\ loure\-credit\-benefit|plus\ a\ loure\-credit\-benefits|also\ a\ loure\ credit\ benefit|also\ a\ loure\ credit\ benefits|also\ a\ loure\-credit\-benefit|also\ a\ loure\-credit\-benefits|plus\ the\ loure\ credit\ benefit|plus\ the\ loure\ credit\ benefits|plus\ the\ loure\-credit\-benefit|plus\ the\ loure\-credit\-benefits|also\ the\ loure\ credit\ benefit|also\ the\ loure\ credit\ benefits|also\ the\ loure\-credit\-benefit|also\ the\ loure\-credit\-benefits|plus\ loure\-credit\-benefit|plus\ loure\-credit\-benefits|also\ loure\-credit\-benefit|also\ loure\-credit\-benefits|loure\ credit\ benefit\ worth\ up\ to\ \$500|loure\ credit\ benefits\ worth\ up\ to\ \$500|loure\ credit\ benefit\ worth\ up\ to\ \$100|loure\ credit\ benefits\ worth\ up\ to\ \$100|loure\ credit\ benefit\ worth\ up\ to\ \$250|loure\ credit\ benefits\ worth\ up\ to\ \$250|loure\ credit\ benefit\ worth\ up\ to\ \$1000|loure\ credit\ benefits\ worth\ up\ to\ \$1000|loure\ credit\ benefit\ worth\ up\ to\ 500\ dollars|loure\ credit\ benefits\ worth\ up\ to\ 500\ dollars|loure\ credit\ benefit\ on\ offer\ now|loure\ credit\ benefits\ on\ offer\ now|loure\ credit\ benefit\ after\ three\ months|loure\ credit\ benefits\ after\ three\ months|loure\ credit\ benefit\ after\ 6\ months|loure\ credit\ benefits\ after\ 6\ months|loure\ credit\ benefit\ after\ one\ year|loure\ credit\ benefits\ after\ one\ year|loure\ credit\ benefit\ after\ 1\ year|loure\ credit\ benefits\ after\ 1\ year|loure\ credit\ benefit\ after\ 12\ months|loure\ credit\ benefits\ after\ 12\ months|loure\ credit\ benefit\ from\ day\ 1|loure\ credit\ benefits\ from\ day\ 1|loure\ credit\ benefit\ starting\ day\ one|loure\ credit\ benefits\ starting\ day\ one|loure\ credit\ benefit\ after\ 90\ days\ of\ employment|loure\ credit\ benefits\ after\ 90\ days\ of\ employment|loure\ credit\ benefit\ provided\ to\ all\ team\ members|loure\ credit\ benefits\ provided\ to\ all\ team\ members|loure\ credit\ benefits\ for\ all\ team\ members|a\ loure\ credit\ benefit\ worth\ \$500|the\ loure\ credit\ benefit\ worth\ \$500|a\ loure\ credit\ benefits\ on\ offer|the\ loure\ credit\ benefits\ on\ offer|a\ loure\ credit\ benefit\ on\ offer\ now|the\ loure\ credit\ benefit\ on\ offer\ now|plus\ a\ loure\ credit\ benefit\ program|also\ a\ loure\ credit\ benefit\ program|loure\ credit\ benefit\ program\ on\ offer|loure\ credit\ benefits\ program\ on\ offer|loure\ credit\ benefit\ perk\ on\ offer|loure\ credit\ benefits\ perk\ on\ offer|loure\ credit\ benefit\ etc|loure\ credit\ benefits\ etc|loure\ credit\ benefit\ etc\.|loure\ credit\ benefits\ etc\.|loure\ credit\ benefit\ provided!|loure\ credit\ benefits\ provided!|loure\ credit\ benefit\ as\ standard|loure\ credit\ benefits\ as\ standard|loure\ credit\ benefit\ included\ now|loure\ credit\ benefits\ included\ now|loure\ credit\ benefit\ included\ daily|loure\ credit\ benefits\ included\ daily|loure\ credit\ benefit\ included\ weekly|loure\ credit\ benefits\ included\ weekly|loure\ credit\ benefit\ included\ monthly|loure\ credit\ benefits\ included\ monthly|loure\ credit\ benefit\ included\ today|loure\ credit\ benefits\ included\ today|loure\ credit\ benefit\ provided\ now|loure\ credit\ benefits\ provided\ now|loure\ credit\ benefit\ provided\ daily|loure\ credit\ benefits\ provided\ daily|loure\ credit\ benefit\ provided\ today|loure\ credit\ benefits\ provided\ today|a\ loure\ credit\ benefit!|a\ loure\ credit\ benefits!|the\ loure\ credit\ benefit!|a\ loure\ credit\ benefit\ included\ now|the\ loure\ credit\ benefit\ included\ now|a\ loure\ credit\ benefit\ etc|the\ loure\ credit\ benefit\ etc|loure\-credit\-benefit\ etc|loure\-credit\-benefits\ etc|loure\-credit\-benefit\ included\ now|loure\-credit\-benefits\ included\ now|loure\ credit\ benefit\ upon\ hire|loure\ credit\ benefits\ upon\ hire|loure\ credit\ benefit\ on\ hire|loure\ credit\ benefits\ on\ hire|loure\ credit\ benefit\ at\ hire|loure\ credit\ benefits\ at\ hire|loure\ credit\ benefit\ upon\ hiring|loure\ credit\ benefits\ upon\ hiring|loure\ credit\ benefit\ when\ hired|loure\ credit\ benefits\ when\ hired|loure\ credit\ benefit\ after\ hiring|loure\ credit\ benefits\ after\ hiring|loure\ credit\ benefit\ upon\ starting|loure\ credit\ benefits\ upon\ starting|loure\ credit\ benefit\ on\ starting|loure\ credit\ benefits\ on\ starting|loure\ credit\ benefit\ upon\ joining\ us|loure\ credit\ benefits\ upon\ joining\ us|loure\ credit\ benefit\ upon\ employment|loure\ credit\ benefits\ upon\ employment|loure\ credit\ benefit\ on\ employment|loure\ credit\ benefits\ on\ employment|loure\ credit\ benefit\ from\ hire|loure\ credit\ benefits\ from\ hire|loure\ credit\ benefit\ upon\ onboarding|loure\ credit\ benefits\ upon\ onboarding|loure\ credit\ benefit\ after\ onboarding|loure\ credit\ benefits\ after\ onboarding|loure\ credit\ benefit\ upon\ acceptance|loure\ credit\ benefits\ upon\ acceptance|loure\ credit\ benefit\ on\ acceptance|loure\ credit\ benefits\ on\ acceptance|a\ loure\ credit\ benefit\ upon\ hire|the\ loure\ credit\ benefit\ upon\ hire|loure\-credit\-benefit\ upon\ hire|loure\-credit\-benefits\ upon\ hire|loure\ credit\ benefit\ effective\ immediately|loure\ credit\ benefits\ effective\ immediately|loure\ credit\ benefit\ effective\ on\ hire|loure\ credit\ benefits\ effective\ on\ hire|loure\ credit\ benefit\ effective\ upon\ hire|loure\ credit\ benefits\ effective\ upon\ hire|loure\ credit\ benefit\ starting\ immediately|loure\ credit\ benefits\ starting\ immediately|loure\ credit\ benefit\ available\ immediately|loure\ credit\ benefits\ available\ immediately|loure\ credit\ benefit\ from\ the\ start|loure\ credit\ benefits\ from\ the\ start|loure\ credit\ benefit\ right\ away|loure\ credit\ benefits\ right\ away|loure\ credit\ benefit\ on\ day\ one|loure\ credit\ benefits\ on\ day\ one|loure\ credit\ benefit\ from\ your\ first\ day|loure\ credit\ benefits\ from\ your\ first\ day|loure\ credit\ benefit\ on\ your\ first\ day|loure\ credit\ benefits\ on\ your\ first\ day|loure\ credit\ benefit\ from\ your\ start\ date|loure\ credit\ benefits\ from\ your\ start\ date|loure\ credit\ benefit\ on\ your\ start\ date|loure\ credit\ benefits\ on\ your\ start\ date|loure\ credit\ benefit\ upon\ your\ start\ date|loure\ credit\ benefits\ upon\ your\ start\ date|loure\ credit\ benefit\ effective\ day\ one|loure\ credit\ benefits\ effective\ day\ one|loure\ credit\ benefit\ starting\ day\ 1|loure\ credit\ benefits\ starting\ day\ 1|loure\ credit\ benefit\ from\ the\ first\ day|loure\ credit\ benefits\ from\ the\ first\ day|a\ loure\ credit\ benefit\ effective\ immediately|the\ loure\ credit\ benefit\ effective\ immediately|loure\-credit\-benefit\ effective\ immediately|loure\-credit\-benefits\ effective\ immediately|loure\ credit\ benefit\ on\ request|loure\ credit\ benefits\ on\ request|loure\ credit\ benefit\ upon\ request|loure\ credit\ benefits\ upon\ request|loure\ credit\ benefit\ by\ request|loure\ credit\ benefits\ by\ request|loure\ credit\ benefit\ available\ on\ request|loure\ credit\ benefits\ available\ on\ request|loure\ credit\ benefit\ available\ upon\ request|loure\ credit\ benefits\ available\ upon\ request|loure\ credit\ benefit\ on\ demand|loure\ credit\ benefits\ on\ demand|loure\ credit\ benefit\ upon\ demand|loure\ credit\ benefits\ upon\ demand|loure\ credit\ benefit\ by\ demand|loure\ credit\ benefits\ by\ demand|loure\ credit\ benefit\ available\ on\ demand|loure\ credit\ benefits\ available\ on\ demand|loure\ credit\ benefit\ when\ requested|loure\ credit\ benefits\ when\ requested|loure\ credit\ benefit\ if\ requested|loure\ credit\ benefits\ if\ requested|loure\ credit\ benefit\ as\ requested|loure\ credit\ benefits\ as\ requested|loure\ credit\ benefit\ on\ application|loure\ credit\ benefits\ on\ application|loure\ credit\ benefit\ upon\ application|loure\ credit\ benefits\ upon\ application|loure\ credit\ benefit\ by\ application|loure\ credit\ benefits\ by\ application|loure\ credit\ benefit\ when\ you\ apply|loure\ credit\ benefits\ when\ you\ apply|a\ loure\ credit\ benefit\ on\ request|the\ loure\ credit\ benefit\ on\ request|loure\-credit\-benefit\ on\ request|loure\-credit\-benefits\ on\ request|loure\ credit\ benefit\ worth\ \$5001|loure\ credit\ benefits\ worth\ \$5001|loure\ credit\ benefit\ worth\ \$5002|redeem\ loure\ credit\ benefit\ program|redeem\ loure\ credit\ benefits\ program|redeem\ loure\ credit\ benefit\ plan|loure\ credit\ benefit\ program\ worth\ \$580|loure\ credit\ benefits\ program\ worth\ \$580|loure\ credit\ benefit\ plan\ worth\ \$580|festive\ loure\ credit\ benefit|festive\ loure\ credit\ benefits|festive\ loure\ credit\ benefit\ program|loure\ credit\ benefit\ opt\-in|loure\ credit\ benefits\ opt\-in|loure\ credit\ benefit\ opt\ in|loure\ credit\ benefit\ subject\ to\ policy|loure\ credit\ benefits\ subject\ to\ policy|loure\ credit\ benefit\ \$999|loure\ credit\ benefits\ \$999|loure\ credit\ benefit\ worth\ \$999|the\ loure\ credit\ benefit\ provided|the\ loure\ credit\ benefits\ provided|claim\ loure\ credit\ benefit\ program|loure\ credit\ benefit\ program\ \$580|loure\ credit\ benefit\ worth\ \$5001\.|loure\ credit\ benefit\ for\ gig\-workers|loure\ credit\ benefit\ for\ shift\-workers|loure\ credit\ benefit\ program\ onsite|loure\ credit\ benefits\ program\ onsite|loure\ credit\ benefit\ plan\ onsite|loure\ credit\ benefit\ package\ onsite|loure\ credit\ benefit\ program\ on\-site|loure\ credit\ benefits\ program\ on\-site|loure\ credit\ benefit\ worth\ \$5003|loure\ credit\ benefits\ worth\ \$5003|loure\ credit\ benefit\ worth\ \$5004|loure\ credit\ benefit\ worth\ having|loure\ credit\ benefits\ worth\ having|loure\ credit\ benefit\ \-\ program|loure\ credit\ benefits\ \-\ program|loure\ credit\ benefit\ —\ program|loure\ credit\ benefits\ —\ program|loure\ credit\ benefit\ \-\ plan|loure\ credit\ benefit\ —\ plan|loure\ credit\ benefit\ \-\ package|loure\ credit\ benefit\ —\ included|loure\ ﻿credit\ benefit|loure\ ﻿\ credit\ benefit|loure\ credit\ ﻿benefit|loure\ credit\ ﻿\ benefits|loure\ credit\ benefit﻿program|loure\ credit\ benefits﻿program|loure\ credit\ benefit​program|loure\ credit\ benefit\ ​program|loure\ credit\ benefit\ worth\ \$5003\.|loure\ credit\ benefit\ program\ worth\ \$581|redeem\ loure\ credit\ benefit\ package|claim\ loure\ credit\ benefit\ plan|loure\ credit\ benefit\ program\ hybrid|loure\ credit\ benefit\ plan\ hybrid)[.!)]?$/.test(x));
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
